import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@lib/prisma';
import { NotificationsService, TenantScope, moveWallet, recordAudit } from '@lib/common';

export interface PayTo { method?: string; name?: string; upiId?: string; accountNumber?: string; ifsc?: string }

const MIN_MINOR = 10_000;
const inr = (minor: number) => `₹${(minor / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

/**
 * Commission leaving a reseller's wallet.
 *
 * The money is taken out of the wallet when it is asked for, so it cannot be spent while
 * the request waits, and put back if the request is refused. The bank transfer itself is
 * made by a person.
 */
@Injectable()
export class WithdrawalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  /** What was earned and not yet taken out, or the balance if some of it has been spent. */
  private async withdrawable(db: Pick<PrismaService, 'wallet' | 'resellerCommission' | 'withdrawal'>, tenantId: string) {
    const [wallet, earned, taken] = await Promise.all([
      db.wallet.findUnique({ where: { tenantId }, select: { balanceMinor: true } }),
      db.resellerCommission.aggregate({ where: { resellerId: tenantId, status: 'PAID' }, _sum: { amountMinor: true } }),
      db.withdrawal.aggregate({ where: { tenantId, status: { not: 'REJECTED' } }, _sum: { amountMinor: true } }),
    ]);
    const balanceMinor = Math.max(0, wallet?.balanceMinor ?? 0);
    const left = (earned._sum.amountMinor ?? 0) - (taken._sum.amountMinor ?? 0);
    return { balanceMinor, withdrawableMinor: Math.max(0, Math.min(balanceMinor, left)) };
  }

  async overview(scope: TenantScope) {
    const [money, withdrawals] = await Promise.all([
      this.withdrawable(this.prisma, scope.tenantId),
      this.prisma.withdrawal.findMany({
        where: { tenantId: scope.tenantId }, orderBy: { createdAt: 'desc' }, take: 50,
        select: { id: true, amountMinor: true, payTo: true, status: true, reference: true, note: true, createdAt: true, decidedAt: true },
      }),
    ]);
    return { ...money, minimumMinor: MIN_MINOR, withdrawals };
  }

  async request(scope: TenantScope, body: { amountMinor?: number; payTo?: PayTo }) {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: scope.tenantId }, select: { name: true, accountType: true } });
    if (tenant?.accountType !== 'RESELLER') throw new ForbiddenException('Reseller account only');

    const amountMinor = Number(body.amountMinor);
    if (!Number.isInteger(amountMinor) || amountMinor < MIN_MINOR) throw new BadRequestException(`The smallest withdrawal is ${inr(MIN_MINOR)}.`);
    const payTo = this.cleanPayTo(body.payTo ?? {});

    const row = await this.prisma.$transaction(async (tx) => {
      // Held until commit, so two requests cannot both be measured against the same money.
      await tx.$queryRaw`SELECT "id" FROM "wallets" WHERE "tenantId" = ${scope.tenantId} FOR UPDATE`;
      const { withdrawableMinor } = await this.withdrawable(tx as unknown as PrismaService, scope.tenantId);
      if (amountMinor > withdrawableMinor) throw new BadRequestException(`You can withdraw up to ${inr(withdrawableMinor)}.`);
      const created = await tx.withdrawal.create({
        data: { tenantId: scope.tenantId, amountMinor, payTo, requestedById: scope.userId },
      });
      await moveWallet(tx, scope.tenantId, -amountMinor, {
        type: 'DEBIT', description: 'Withdrawal requested', referenceType: 'withdrawal', referenceId: created.id,
      });
      return created;
    }, { timeout: 15_000 });

    recordAudit(this.prisma, scope, { action: 'CREATE', resource: 'withdrawal', resourceId: row.id, metadata: { amountMinor } });
    const platform = await this.prisma.tenant.findFirst({ where: { accountType: 'PLATFORM' }, select: { id: true } });
    if (platform) this.tell(platform.id, ['SUPER_ADMIN'], `${tenant.name} asked to withdraw ${inr(amountMinor)}`, '/admin/withdrawals');
    return { id: row.id, status: row.status };
  }

  private cleanPayTo(input: PayTo): Record<string, string> {
    const name = String(input.name ?? '').trim();
    if (!name) throw new BadRequestException('Enter the name on the account.');
    if (input.method === 'upi') {
      const upiId = String(input.upiId ?? '').trim();
      if (!/^[\w.-]{2,}@[A-Za-z][\w.-]+$/.test(upiId)) throw new BadRequestException('Enter a valid UPI ID, such as name@bank.');
      return { method: 'upi', name, upiId };
    }
    const accountNumber = String(input.accountNumber ?? '').replace(/\s/g, '');
    const ifsc = String(input.ifsc ?? '').trim().toUpperCase();
    if (!/^\d{6,20}$/.test(accountNumber)) throw new BadRequestException('Enter a valid bank account number.');
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw new BadRequestException('Enter a valid IFSC code.');
    return { method: 'bank', name, accountNumber, ifsc };
  }

  // ── The platform's side ─────────────────────────────────────────────────────

  async list(query: { status?: string; page?: number; limit?: number }) {
    const page  = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 20));
    const where = query.status ? { status: query.status } : {};
    const [withdrawals, total] = await Promise.all([
      this.prisma.withdrawal.findMany({
        where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit,
        include: { tenant: { select: { id: true, name: true } } },
      }),
      this.prisma.withdrawal.count({ where }),
    ]);
    return { withdrawals, total, page, limit };
  }

  async decide(scope: TenantScope, id: string, body: { status?: string; reference?: string; note?: string }) {
    const { status } = body;
    if (status !== 'PAID' && status !== 'REJECTED') throw new BadRequestException('Mark it paid or reject it.');
    const reference = body.reference?.trim() || null;
    const note = body.note?.trim() || null;
    if (status === 'PAID' && !reference) throw new BadRequestException('Enter the transaction reference (UTR).');
    if (status === 'REJECTED' && !note) throw new BadRequestException('Say why it is rejected. The reseller sees this.');

    const row = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.withdrawal.updateMany({
        where: { id, status: 'REQUESTED' },
        data:  { status, reference, note, decidedById: scope.userId, decidedAt: new Date() },
      });
      if (!claimed.count) throw new NotFoundException('That request is not waiting for a decision.');
      const w = await tx.withdrawal.findUniqueOrThrow({ where: { id } });
      if (status === 'REJECTED') {
        await moveWallet(tx, w.tenantId, w.amountMinor, {
          type: 'REFUND', description: 'Withdrawal rejected, money returned', referenceType: 'withdrawal', referenceId: id,
        });
      }
      return w;
    }, { timeout: 15_000 });

    recordAudit(this.prisma, scope, {
      action: 'UPDATE', resource: 'withdrawal', resourceId: id, metadata: { status, amountMinor: row.amountMinor, reference },
    });
    this.tell(row.tenantId, ['TENANT_OWNER', 'ADMIN'],
      status === 'PAID' ? `Your withdrawal of ${inr(row.amountMinor)} was paid` : `Your withdrawal of ${inr(row.amountMinor)} was rejected`,
      '/reseller/commissions', note ?? reference);
    return { id, status };
  }

  /** A notification that fails must not undo money that has already moved. */
  private tell(tenantId: string, roles: string[], title: string, href: string, body?: string | null) {
    void this.notifications.notify({ tenantId, recipients: { roles }, type: 'SYSTEM', title, body, href }).catch(() => undefined);
  }
}
