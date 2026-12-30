import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

/** Change a wallet inside a transaction, with its statement line. A debit takes what is there. */
export async function moveWallet(
  tx: Tx, tenantId: string, signedMinor: number,
  line: { type: 'TOPUP' | 'REFUND' | 'DEBIT' | 'ADJUSTMENT'; description: string; referenceType: string; referenceId: string },
) {
  await tx.wallet.upsert({ where: { tenantId }, create: { tenantId, balanceMinor: 0 }, update: {} });
  await tx.$queryRaw`SELECT "id" FROM "wallets" WHERE "tenantId" = ${tenantId} FOR UPDATE`;
  const { balanceMinor } = await tx.wallet.findUniqueOrThrow({ where: { tenantId }, select: { balanceMinor: true } });
  const amountMinor = Math.max(signedMinor, -Math.max(0, balanceMinor));
  const after = balanceMinor + amountMinor;
  await tx.wallet.update({ where: { tenantId }, data: { balanceMinor: after } });
  await tx.walletTransaction.create({ data: { tenantId, amountMinor, balanceAfterMinor: after, ...line } });
}

/**
 * A reseller's share of a payment made to the platform, put straight into their wallet.
 * Nothing is earned when the money went to a white-label reseller's own account.
 */
export async function earnCommission(
  tx: Tx, payment: { id: string; tenantId: string; amountMinor: number; currency: string },
) {
  const client = await tx.tenant.findUnique({
    where:  { id: payment.tenantId },
    select: { accountType: true, referredBy: { select: { id: true, accountType: true, commissionRate: true } } },
  });
  const reseller = client?.referredBy;
  if (client?.accountType !== 'CLIENT' || reseller?.accountType !== 'RESELLER') return;

  const rate = Math.min(100, Math.max(0, reseller.commissionRate ?? 0));
  const amountMinor = Math.round((payment.amountMinor * rate) / 100);
  if (amountMinor <= 0) return;

  const row = await tx.resellerCommission.create({
    data: {
      resellerId: reseller.id, clientId: payment.tenantId, paymentId: payment.id,
      baseMinor: payment.amountMinor, amountMinor, rate, currency: payment.currency,
    },
  });
  await setCommissionStatus(tx, row.id, 'PAID');
}

/** PAID means "in the reseller's wallet", so the wallet moves with the status. */
export async function setCommissionStatus(tx: Tx, id: string, status: 'PAID' | 'CANCELLED', note?: string) {
  const row = await tx.resellerCommission.findUnique({ where: { id }, include: { client: { select: { name: true } } } });
  if (!row) throw new NotFoundException('Commission not found');
  if (row.status === status) return row;

  const claimed = await tx.resellerCommission.updateMany({
    where: { id, status: row.status },
    data:  { status, paidAt: status === 'PAID' ? new Date() : null, ...(note ? { note } : {}) },
  });
  if (!claimed.count) throw new BadRequestException('This commission was changed a moment ago. Refresh and try again.');

  const ref = { referenceType: 'commission', referenceId: id };
  if (status === 'PAID') {
    await moveWallet(tx, row.resellerId, row.amountMinor, { type: 'TOPUP', description: `Commission from ${row.client.name}`, ...ref });
  } else if (row.status === 'PAID') {
    await moveWallet(tx, row.resellerId, -row.amountMinor, { type: 'ADJUSTMENT', description: `Commission from ${row.client.name} cancelled`, ...ref });
  }
  return tx.resellerCommission.findUniqueOrThrow({ where: { id } });
}
