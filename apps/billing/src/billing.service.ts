import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '@lib/prisma';
import {
  TenantScope, MessageRatesService, AI_CREDIT_PACKS, aiCreditPack, PaymentGatewaysService,
  tenantBaseUrl, brandHostWhere, normalizeHost, earnCommission,
} from '@lib/common';
import type { PaymentOrder, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { nextRenewalPeriod, type BillingCycle } from './renewal-period';
import { periodBoughtBy, planPriceMinor, quoteChange, unusedValueMinor } from './proration';

export type PaymentPurpose = 'plan' | 'renewal' | 'plan_change' | 'wallet_topup' | 'ai_credits';

/** How somebody chose to pay, and the address they are on so Stripe can send them back. */
export interface PayWith { provider?: string; origin?: string }

export interface PaymentResult {
  razorpay_order_id?:   string;
  razorpay_payment_id?: string;
  razorpay_signature?:  string;
  stripe_session?:      string;
}

interface OrderDetails {
  planId?: string; billingCycle?: BillingCycle; planChangeId?: string; packId?: string; credits?: number;
}

/** Where Stripe returns the customer to after each kind of payment. */
const RETURN_PATH: Record<PaymentPurpose, string> = {
  plan: '/billing/plans', renewal: '/billing/plans', plan_change: '/billing/plans',
  wallet_topup: '/wallet', ai_credits: '/billing',
};

type Tx = Prisma.TransactionClient;
type PaidOrder = Pick<PaymentOrder, 'id' | 'tenantId' | 'provider' | 'purpose' | 'amountMinor'>;

/** The reseller's wallet cannot cover what their client just bought. */
class ResellerWalletShort extends Error {}

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly rates:  MessageRatesService,
    private readonly gateways: PaymentGatewaysService,
  ) {}

  // ── Plans ──────────────────────────────────────────────────────────────────

  async getPublicPlans(resellerId?: string) {
    if (resellerId) {
      const own = await this.prisma.plan.findMany({
        where:   { resellerId, isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { priceMonthly: 'asc' }],
        take:    4,
      });
      if (own.length) {
        const platform = await this.prisma.tenant.findFirst({
          where:  { accountType: 'PLATFORM' },
          select: { settings: { select: { walletEnabled: true } } },
        });
        return { success: true, data: { plans: own, walletEnabled: platform?.settings?.walletEnabled === true } };
      }
    }
    const plans = await this.prisma.plan.findMany({
      where:   { visibility: 'PUBLIC', isActive: true, resellerId: null },
      orderBy: [{ sortOrder: 'asc' }, { priceMonthly: 'asc' }],
      take:    4,
    });
    const platform = await this.prisma.tenant.findFirst({
      where:  { accountType: 'PLATFORM' },
      select: { settings: { select: { walletEnabled: true } } },
    });
    return { success: true, data: { plans, walletEnabled: platform?.settings?.walletEnabled === true } };
  }

  /**
   * The plans one account may be put on: the platform's public plans, their own
   * reseller's plans if they have one, and any plan priced for them alone.
   *
   * Two things were wrong without this. An account on a custom plan saw a billing page
   * that did not list the plan they were on and offered to "upgrade" them to something
   * smaller; and because a reseller's plans are PUBLIC rows too, every account saw every
   * reseller's plans, including resellers they have nothing to do with.
   */
  private async availablePlans(tenantId: string) {
    const tenant = await this.prisma.tenant.findUnique({
      where:  { id: tenantId },
      select: { parentId: true, parent: { select: { resellerType: true } } },
    });
    return {
      isActive: true,
      OR: [
        { visibility: 'PUBLIC' as const, resellerId: null },
        // An ordinary reseller sells the platform's plans; only a white-label one has its own.
        ...(tenant?.parentId && tenant.parent?.resellerType === 'WHITE_LABEL' ? [{ resellerId: tenant.parentId }] : []),
        { ownerTenantId: tenantId },
      ],
    };
  }

  /** One plan, only if this account may be put on it. */
  private async planFor(tenantId: string, planId: string) {
    const plan = await this.prisma.plan.findFirst({
      where: { id: planId, ...(await this.availablePlans(tenantId)) },
    });
    if (!plan) throw new NotFoundException('Plan not found');
    return plan;
  }

  async getPlans(scope: TenantScope) {
    const plans = await this.prisma.plan.findMany({
      where:   await this.availablePlans(scope.tenantId),
      orderBy: { sortOrder: 'asc' },
    });

    const [methods, sub] = await Promise.all([
      this.gateways.methodsFor(scope.tenantId),
      this.prisma.subscription.findUnique({
        where:  { tenantId: scope.tenantId },
        select: { planId: true, status: true, currentPeriodEnd: true },
      }),
    ]);

    return {
      success: true,
      data: {
        plans,
        currentPlanId: sub?.planId ?? null,
        status:        sub?.status ?? 'FREE',
        /** The period is over, so the current plan can be bought again. */
        lapsed:        sub ? !this.isRunning(sub) : false,
        billingEnabled: methods.length > 0,
        paymentsNote:   methods.length ? null : await this.gateways.unavailableReason(scope.tenantId),
      },
    };
  }

  /**
   * How long a lapsed plan keeps working, and how much of that is left.
   *
   * The platform decides the length — it is a rule about the product, not a preference
   * of the account being refused — and the guard has been enforcing it all along. What
   * was missing is anyone being told: an account's period ended, everything carried on
   * for a week, and then features started refusing with no warning that a clock had
   * been running. The dates decide rather than the stored status, because nothing
   * sweeps lapsed rows the moment they lapse.
   */
  private async graceStatus(periodEnd: Date | null, status: string) {
    const platform = await this.prisma.tenant.findFirst({
      where:  { accountType: 'PLATFORM' },
      select: { settings: { select: { planEndBehaviour: true, planEndGraceDays: true } } },
    });
    const behaviour = platform?.settings?.planEndBehaviour ?? 'GRACE';
    const graceDays = platform?.settings?.planEndGraceDays ?? 7;

    const unpaid = ['EXPIRED', 'PAST_DUE', 'CANCELLED'].includes(status);
    const ended  = periodEnd != null && periodEnd.getTime() <= Date.now();
    if (!unpaid && !ended) {
      return { lapsed: false, inGrace: false, graceDays, behaviour, endsAt: null, daysLeft: null };
    }

    // BLOCK stops the moment the period ends; everything else runs the clock. Nothing is
    // cut off at the end of a grace period but the paid features — signing in, the
    // existing chats and the ability to pay all keep working.
    const endsAt = periodEnd && behaviour !== 'BLOCK'
      ? new Date(periodEnd.getTime() + graceDays * 86_400_000)
      : periodEnd;
    const msLeft = endsAt ? endsAt.getTime() - Date.now() : 0;

    return {
      lapsed:   true,
      inGrace:  behaviour !== 'BLOCK' && msLeft > 0,
      graceDays,
      behaviour,
      endsAt:   endsAt ? endsAt.toISOString() : null,
      // Rounded up, so the last few hours read as "1 day left" rather than "0".
      daysLeft: msLeft > 0 ? Math.ceil(msLeft / 86_400_000) : 0,
    };
  }

  async getPlanById(id: string) {
    const plan = await this.prisma.plan.findUnique({ where: { id } });
    if (!plan) throw new NotFoundException('Plan not found');
    return plan;
  }

  // ── Billing status (matches Next.js /api/billing GET shape) ──────────────

  async getBillingStatus(scope: TenantScope) {
    const sub = await this.prisma.subscription.findUnique({
      where:   { tenantId: scope.tenantId },
      include: { plan: true },
    });
    if (!sub) {
      // A reseller has no subscription of their own. Throwing here made the billing
      // page say the plan was missing and that invoices had failed to load.
      return {
        success: true,
        planId: null,
        planName: null,
        priceMonthly: 0,
        status: null,
        renewsAt: null,
        cancelAtPeriodEnd: false,
        trialEndsAt: null,
        hasStripe: false,
        hasRazorpay: false,
        invoices: [],
        grace: null,
        usage: {
          contacts:  { label: 'Contacts', used: 0, limit: 0 },
          agents:    { label: 'Agents', used: 0, limit: 0 },
          messages:  { label: 'Messages sent this period', used: 0, limit: 0 },
          campaigns: { label: 'Campaigns this period', used: 0, limit: 0 },
          storage:   { label: 'Storage (MB)', used: 0, limit: 0 },
          ai:        { label: 'AI credits', used: 0, limit: 0, extra: 0 },
        },
      };
    }

    // Messages, campaigns, storage and AI credits were all reported as a flat zero —
    // not "we don't track this" but the number 0 next to a real allowance, so every
    // workspace's billing page said they had sent nothing all month however busy they
    // had been. Counted over the subscription's own period, because that is when the
    // allowance resets.
    const periodStart = sub.currentPeriodStart;
    const [contacts, users, messages, campaigns, storage, payments] = await Promise.all([
      this.prisma.contact.count({ where: { tenantId: scope.tenantId } }),
      this.prisma.user.count({ where: { tenantId: scope.tenantId, removedAt: null } }),
      // What they sent. A message arriving is not something they spend an allowance on,
      // and nor is an internal note, which never leaves the building.
      this.prisma.message.count({
        where: {
          tenantId: scope.tenantId,
          direction: 'OUTBOUND',
          isNote: false,
          createdAt: { gte: periodStart },
        },
      }),
      this.prisma.campaign.count({
        where: { tenantId: scope.tenantId, createdAt: { gte: periodStart } },
      }),
      this.prisma.message.aggregate({
        where: { tenantId: scope.tenantId, mediaSize: { not: null } },
        _sum: { mediaSize: true },
      }),
      // Every payment this workspace has made. The page has a whole invoice table and
      // was handed an empty array, so an account that had paid was told "no invoices
      // yet — invoices appear here after your first payment", after their first payment.
      this.prisma.payment.findMany({
        where:   { tenantId: scope.tenantId },
        orderBy: { createdAt: 'desc' },
        take:    50,
        select:  { id: true, providerPaymentId: true, amountMinor: true, currency: true, purpose: true, createdAt: true },
      }),
    ]);

    const plan = (sub as any).plan;
    const storageMb = Math.round((storage._sum.mediaSize ?? 0) / (1024 * 1024));
    const grace = await this.graceStatus(sub.currentPeriodEnd, sub.status);
    // Return flat shape matching Next.js /api/billing (no data wrapper).
    // The TransformInterceptor skips objects that already have a `success` key.
    return {
      success:            true,
      planId:             plan?.id          ?? null,
      planName:           plan?.displayName ?? plan?.name ?? 'Free',
      priceMonthly:       plan?.priceMonthly ?? 0,
      status:             sub.status,
      renewsAt:           sub.currentPeriodEnd,
      cancelAtPeriodEnd:  sub.cancelAtPeriodEnd,
      trialEndsAt:        (sub as any).trialEndsAt ?? null,
      hasStripe:          !!(sub as any).stripeSubId,
      hasRazorpay:        !!(sub as any).razorpaySubId,
      // A payment that reached us is a paid one; there is no pending state to show.
      invoices: payments.map((p) => ({
        id:     p.id,
        number: p.providerPaymentId,
        date:   p.createdAt.toISOString(),
        amount: p.amountMinor / 100,
        status: 'PAID',
        // No provider-hosted receipt is stored, and a dead "PDF" button is worse than
        // none — the table already shows a dash when there is nothing to download.
        url:    null,
        pdf:    null,
      })),
      // What happens next, and when. The grace period was enforced and never mentioned:
      // the guard let a lapsed account keep working for N days and then stopped it, and
      // nothing anywhere told them a clock was running.
      grace,
      usage: {
        contacts: { label: 'Contacts', used: contacts, limit: plan?.maxContacts ?? 0 },
        agents:   { label: 'Agents',   used: users,    limit: plan?.maxAgents   ?? 0 },
        // "This period", not "this month": the allowance resets when the subscription
        // renews, which for an annual plan is nothing like the first of the month.
        messages: { label: 'Messages sent this period', used: messages, limit: plan?.maxMsgPerMonth ?? 0 },
        campaigns:{ label: 'Campaigns this period', used: campaigns, limit: plan?.maxCampaigns ?? 0 },
        storage:  { label: 'Storage (MB)', used: storageMb, limit: plan?.maxStorageMb ?? 0 },
        // Two pools, reported as two numbers. The plan's allowance is what resets each
        // period; bought credits are a balance that does not, so folding them into one
        // bar would say neither thing clearly.
        ai: {
          label: 'AI credits',
          used:  sub.aiCreditsUsed ?? 0,
          limit: plan?.aiCredits ?? 0,
          extra: (sub as any).aiCreditsExtra ?? 0,
        },
      },
    };
  }

  // ── Unified checkout ───────────────────────────────────────────────────────

  async checkout(scope: TenantScope, planId: string, pay: PayWith = {}) {
    // Only a plan this account may be on. A plan id is guessable, and a plan priced for
    // one customer — possibly at nothing — must not be reachable by anyone else.
    const plan = await this.planFor(scope.tenantId, planId);
    const price = (plan as any).priceMonthly ?? 0;

    if (price <= 0) {
      // Free plan — assign directly
      await this.prisma.subscription.upsert({
        where:  { tenantId: scope.tenantId },
        create: {
          tenantId:          scope.tenantId,
          planId,
          status:            'ACTIVE',
          currentPeriodStart: new Date(),
          currentPeriodEnd:  new Date(Date.now() + 30 * 86400000),
        },
        update: {
          planId,
          status:            'ACTIVE',
          cancelAtPeriodEnd: false,
          cancelledAt:       null,
        },
      });
      return { orderId: null, assigned: true };
    }

    return this.startPayment(scope, {
      purpose: 'plan', amountMinor: planPriceMinor(plan, 'MONTHLY'),
      description: plan.displayName ?? plan.name,
      details: { planId, billingCycle: 'MONTHLY' },
    }, pay);
  }

  async createRenewalOrder(scope: TenantScope, pay: PayWith = {}) {
    const sub = await this.prisma.subscription.findUnique({
      where: { tenantId: scope.tenantId },
      include: { plan: true },
    });
    if (!sub?.plan) throw new NotFoundException('Subscription not found');
    if (!this.isRunning(sub)) {
      throw new BadRequestException('This plan has expired. Choose a plan to subscribe again.');
    }

    const amountMinor = planPriceMinor(sub.plan, sub.billingCycle);
    if (amountMinor <= 0) throw new BadRequestException('Free plans do not need an early renewal');

    return this.startPayment(scope, {
      purpose: 'renewal', amountMinor,
      description: sub.plan.displayName ?? sub.plan.name,
      details: { planId: sub.planId, billingCycle: sub.billingCycle },
    }, pay);
  }

  private isRunning(sub: { status: string; currentPeriodEnd: Date }): boolean {
    return ['ACTIVE', 'TRIALING'].includes(sub.status) && sub.currentPeriodEnd > new Date();
  }

  // ── Taking a payment ───────────────────────────────────────────────────────

  /** The ways this account can pay. */
  async paymentMethods(scope: TenantScope) {
    const methods = await this.gateways.methodsFor(scope.tenantId);
    return { methods, note: methods.length ? null : await this.gateways.unavailableReason(scope.tenantId) };
  }

  private async startPayment(
    scope: TenantScope,
    buy: { purpose: PaymentPurpose; amountMinor: number; description: string; details: OrderDetails },
    pay: PayWith,
  ) {
    const account = await this.gateways.accountFor(scope.tenantId, pay.provider);
    const id = randomUUID();
    const order = await this.gateways.createOrder(account, {
      reference:   id,
      amountMinor: buy.amountMinor,
      description: buy.description,
      returnUrl:   `${await this.returnOrigin(scope.tenantId, pay.origin)}${RETURN_PATH[buy.purpose]}`,
    });
    await this.prisma.paymentOrder.create({
      data: {
        id, tenantId: scope.tenantId, collectorId: account.collectorId, gatewayId: account.gatewayId,
        provider: account.provider, providerOrderId: order.providerOrderId,
        purpose: buy.purpose, amountMinor: buy.amountMinor, details: buy.details as object,
      },
    });
    return {
      provider: account.provider,
      orderId:  order.providerOrderId,
      amount:   buy.amountMinor,
      currency: 'INR',
      /** Public by design. The secret stays on this side. */
      keyId:    account.keyId,
      url:      order.url,
      description: buy.description,
    };
  }

  /**
   * Stripe has to return people to the address they signed in on, or they land signed
   * out. The browser says which, and it is believed only if it is one of ours.
   */
  private async returnOrigin(tenantId: string, origin?: string): Promise<string> {
    const own = await tenantBaseUrl(this.prisma, tenantId);
    if (!origin) return own;
    let url: URL;
    try { url = new URL(origin); } catch { return own; }
    if (url.origin === new URL(own).origin) return own;
    const where = url.protocol === 'https:'
      ? brandHostWhere(normalizeHost(url.hostname), process.env['PLATFORM_ROOT_DOMAIN'])
      : null;
    const owners = [tenantId, await this.gateways.collectorFor(tenantId)].filter((id): id is string => Boolean(id));
    const brand = where && await this.prisma.whiteLabelConfig.findFirst({
      where: { ...where, tenantId: { in: owners } }, select: { id: true },
    });
    return brand ? url.origin : own;
  }

  /** The customer is back from paying: check with the provider, then hand over what was bought. */
  async confirmPayment(scope: TenantScope, body: PaymentResult) {
    const providerOrderId = body.stripe_session ?? body.razorpay_order_id;
    if (!providerOrderId) throw new BadRequestException('Nothing to confirm.');
    const order = await this.prisma.paymentOrder.findFirst({
      where: { providerOrderId: String(providerOrderId), tenantId: scope.tenantId },
    });
    if (!order) throw new NotFoundException('That payment was not started from this account.');

    if (order.status === 'CREATED') {
      const account = await this.gateways.accountForOrder(order);
      if (account.provider === 'razorpay') {
        this.gateways.checkRazorpayCheckout(
          account, order.providerOrderId, String(body.razorpay_payment_id ?? ''), String(body.razorpay_signature ?? ''),
        );
      }
      const paymentId = await this.gateways.confirmPaid(account, order, body.razorpay_payment_id);
      await this.fulfil(order.id, paymentId);
    }

    const done = await this.prisma.paymentOrder.findUniqueOrThrow({ where: { id: order.id }, select: { status: true } });
    return { purpose: order.purpose, held: done.status === 'HELD', amountMinor: order.amountMinor };
  }

  /**
   * The same work, started by the provider, for when the browser was closed too soon.
   */
  async handlePaymentWebhook(gatewayId: string, rawBody: string, signature: string) {
    const account = await this.gateways.accountById(gatewayId);
    if (!account) throw new NotFoundException('Unknown payment gateway');

    const event = this.gateways.readWebhook(account, rawBody, signature);
    if (!event) return { ok: true };

    // The same Razorpay or Stripe account may sell other things too, and those are none
    // of our business.
    const order = await this.prisma.paymentOrder.findFirst({
      where: { providerOrderId: event.providerOrderId, gatewayId },
    });
    if (order?.status === 'CREATED') {
      await this.fulfil(order.id, await this.gateways.confirmPaid(account, order, event.paymentId));
    }
    return { ok: true };
  }

  /** Hand over a paid order, at most once however many times it is confirmed. */
  private async fulfil(orderId: string, paymentId: string): Promise<void> {
    try {
      await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.paymentOrder.updateMany({
          where: { id: orderId, status: { in: ['CREATED', 'HELD'] } },
          data:  { status: 'PAID', providerPaymentId: paymentId, paidAt: new Date() },
        });
        if (!claimed.count) return;

        const order = await tx.paymentOrder.findUniqueOrThrow({ where: { id: orderId } });
        const details = order.details as OrderDetails;

        if (order.purpose === 'wallet_topup' || order.purpose === 'ai_credits') {
          if (order.collectorId) await this.chargeReseller(tx, { ...order, collectorId: order.collectorId });
          if (order.purpose === 'wallet_topup') await this.creditWallet(tx, order, paymentId);
          else {
            await tx.subscription.update({
              where: { tenantId: order.tenantId },
              data:  { aiCreditsExtra: { increment: details.credits ?? 0 } },
            });
          }
        } else {
          await this.applyPlanPayment(tx, order, details);
        }

        const payment = await tx.payment.create({
          data: {
            tenantId: order.tenantId, provider: order.provider, providerPaymentId: paymentId,
            orderId: order.providerOrderId, amountMinor: order.amountMinor, currency: order.currency,
            purpose: order.purpose, planId: details.planId ?? null, collectorId: order.collectorId,
          },
        });
        if (!order.collectorId) await earnCommission(tx, payment);
      }, { timeout: 15_000 });
    } catch (err) {
      if (!(err instanceof ResellerWalletShort)) throw err;
      // The client has paid the reseller. Kept where the reseller can see it and release it.
      await this.prisma.paymentOrder.updateMany({
        where: { id: orderId, status: { in: ['CREATED', 'HELD'] } },
        data:  { status: 'HELD', providerPaymentId: paymentId, paidAt: new Date() },
      });
      this.logger.warn(`Payment order ${orderId} held: the reseller's wallet cannot cover it`);
    }
  }

  /**
   * Message credit and AI credits cost the platform money, and a client who paid the
   * reseller has paid the platform nothing. So they come out of the reseller's wallet,
   * exactly as when a reseller transfers credit to a client by hand.
   */
  private async chargeReseller(tx: Tx, order: PaidOrder & { collectorId: string }) {
    const taken = await tx.wallet.updateMany({
      where: { tenantId: order.collectorId, balanceMinor: { gte: order.amountMinor } },
      data:  { balanceMinor: { decrement: order.amountMinor } },
    });
    if (!taken.count) throw new ResellerWalletShort();
    const [wallet, client] = await Promise.all([
      tx.wallet.findUniqueOrThrow({ where: { tenantId: order.collectorId }, select: { balanceMinor: true } }),
      tx.tenant.findUniqueOrThrow({ where: { id: order.tenantId }, select: { name: true } }),
    ]);
    await tx.walletTransaction.create({
      data: {
        tenantId: order.collectorId, type: 'TRANSFER_OUT', amountMinor: -order.amountMinor,
        balanceAfterMinor: wallet.balanceMinor,
        description: `${order.purpose === 'ai_credits' ? 'AI credits' : 'Wallet top-up'} bought by ${client.name}`,
        referenceType: 'client_payment', referenceId: order.id, idempotencyKey: `client-payment:${order.id}`,
      },
    });
  }

  private async creditWallet(tx: Tx, order: PaidOrder, paymentId: string) {
    const wallet = await tx.wallet.upsert({
      where:  { tenantId: order.tenantId },
      create: { tenantId: order.tenantId, balanceMinor: order.amountMinor },
      update: { balanceMinor: { increment: order.amountMinor } },
    });
    await tx.walletTransaction.create({
      data: {
        tenantId: order.tenantId, type: 'TOPUP', amountMinor: order.amountMinor,
        balanceAfterMinor: wallet.balanceMinor,
        description: `${order.provider === 'stripe' ? 'Stripe' : 'Razorpay'} payment ${paymentId}`,
        referenceType: `${order.provider}_payment`, referenceId: paymentId,
        idempotencyKey: `${order.provider}:${paymentId}`,
      },
    });
  }

  private async applyPlanPayment(tx: Tx, order: PaidOrder, details: OrderDetails) {
    await tx.$queryRaw`SELECT "tenantId" FROM "subscriptions" WHERE "tenantId" = ${order.tenantId} FOR UPDATE`;
    const now = new Date();
    const sub = await tx.subscription.findUnique({ where: { tenantId: order.tenantId }, include: { plan: true } });
    const running = sub ? this.isRunning(sub) : false;
    const cycle = details.billingCycle ?? sub?.billingCycle ?? 'MONTHLY';
    const paidFor = { status: 'ACTIVE' as const, cancelAtPeriodEnd: false, cancelledAt: null, trialEndsAt: null };

    const change = order.purpose === 'plan_change' && details.planChangeId
      ? await tx.planChange.findFirst({ where: { id: details.planChangeId, tenantId: order.tenantId } })
      : null;
    if (change) await tx.planChange.update({ where: { id: change.id }, data: { status: 'APPLIED', appliedAt: now } });

    const targetId = change?.toPlanId ?? details.planId;
    if (!targetId) throw new BadRequestException('This payment does not name a plan.');

    if (sub && change && running && sub.planId === change.fromPlanId
        && sub.currentPeriodEnd.getTime() === change.resultPeriodEnd.getTime()) {
      await tx.subscription.update({ where: { tenantId: order.tenantId }, data: { ...paidFor, planId: targetId } });
      return;
    }

    // More of the plan they are already on: the time goes on the end.
    if (sub && !change && running && sub.planId === targetId && sub.billingCycle === cycle) {
      const { endsAt } = nextRenewalPeriod(sub.currentPeriodEnd, cycle, now);
      await tx.subscription.update({ where: { tenantId: order.tenantId }, data: { ...paidFor, currentPeriodEnd: endsAt } });
      return;
    }

    // Priced against a subscription that has since moved on. Granting it as quoted would
    // let a cheap order, paid late, buy an expensive plan; so what they paid, plus what
    // was still unused, buys time at the plan's real rate. A late renewal keeps the plan
    // they are on now.
    if (sub && order.purpose !== 'plan') {
      const target = order.purpose === 'renewal' && running
        ? sub.plan
        : await tx.plan.findUniqueOrThrow({ where: { id: targetId } });
      if (planPriceMinor(target, sub.billingCycle) > 0) {
        const unused = running && sub.status === 'ACTIVE'
          ? unusedValueMinor(sub.plan, { cycle: sub.billingCycle, periodStart: sub.currentPeriodStart, periodEnd: sub.currentPeriodEnd, now })
          : 0;
        const { periodEnd } = periodBoughtBy(order.amountMinor + unused, target, sub.billingCycle, now);
        await tx.subscription.update({
          where: { tenantId: order.tenantId },
          data:  { ...paidFor, planId: target.id, currentPeriodStart: now, currentPeriodEnd: periodEnd },
        });
        return;
      }
    }

    const fresh = {
      ...paidFor, planId: targetId, billingCycle: cycle, currentPeriodStart: now,
      currentPeriodEnd: nextRenewalPeriod(now, cycle, now).endsAt, aiCreditsUsed: 0, aiTokensUsed: 0,
    };
    await tx.subscription.upsert({
      where:  { tenantId: order.tenantId },
      create: { tenantId: order.tenantId, ...fresh },
      update: fresh,
    });
  }

  // ── What a reseller's clients have paid them ───────────────────────────────

  async receivedPayments(resellerId: string, query: { page?: number; limit?: number }) {
    const page  = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 20));
    const where = { collectorId: resellerId, status: { in: ['PAID', 'HELD'] } };
    const [rows, total] = await Promise.all([
      this.prisma.paymentOrder.findMany({
        where, orderBy: { paidAt: 'desc' }, skip: (page - 1) * limit, take: limit,
        select: {
          id: true, provider: true, providerPaymentId: true, purpose: true, amountMinor: true,
          status: true, paidAt: true, tenant: { select: { id: true, name: true } },
        },
      }),
      this.prisma.paymentOrder.count({ where }),
    ]);
    return { payments: rows, total, page, limit };
  }

  /** Try a held payment again, once the reseller has added credit. */
  async releaseHeldPayment(resellerId: string, orderId: string) {
    const order = await this.prisma.paymentOrder.findFirst({
      where: { id: orderId, collectorId: resellerId, status: 'HELD' },
    });
    if (!order?.providerPaymentId) throw new NotFoundException('That payment is not waiting to be released.');
    await this.fulfil(order.id, order.providerPaymentId);
    const after = await this.prisma.paymentOrder.findUniqueOrThrow({ where: { id: order.id }, select: { status: true } });
    if (after.status === 'HELD') {
      throw new BadRequestException(`Your wallet needs at least ₹${(order.amountMinor / 100).toFixed(2)} to release this payment.`);
    }
    return { ok: true };
  }

  // ── Subscription ───────────────────────────────────────────────────────────

  async getSubscription(scope: TenantScope) {
    const sub = await this.prisma.subscription.findUnique({
      where:   { tenantId: scope.tenantId },
      include: { plan: true },
    });
    if (!sub) throw new NotFoundException('Subscription not found');
    return sub;
  }

  async cancelSubscription(scope: TenantScope, reason?: string) {
    const sub = await this.prisma.subscription.findUnique({
      where: { tenantId: scope.tenantId },
    });
    if (!sub) throw new NotFoundException('Subscription not found');

    const now = new Date();

    if (sub.stripeSubId) {
      const stripeSecretKey = process.env['STRIPE_SECRET_KEY'];
      if (!stripeSecretKey) throw new BadRequestException('Stripe not configured');

      const res = await fetch(
        `https://api.stripe.com/v1/subscriptions/${sub.stripeSubId}`,
        {
          method:  'DELETE',
          headers: {
            Authorization:  `Bearer ${stripeSecretKey}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({ cancel_at_period_end: 'true' }).toString(),
        },
      );

      if (!res.ok) {
        const err = await res.text();
        throw new BadRequestException(`Stripe error: ${err}`);
      }
    }

    return this.prisma.subscription.update({
      where: { tenantId: scope.tenantId },
      data:  { cancelAtPeriodEnd: true, cancelledAt: now },
    });
  }

  async resumeSubscription(scope: TenantScope) {
    const sub = await this.prisma.subscription.findUnique({
      where: { tenantId: scope.tenantId },
    });
    if (!sub) throw new NotFoundException('Subscription not found');
    if (!sub.cancelAtPeriodEnd) {
      throw new BadRequestException('Subscription is not scheduled for cancellation');
    }

    if (sub.stripeSubId) {
      const stripeSecretKey = process.env['STRIPE_SECRET_KEY'];
      if (!stripeSecretKey) throw new BadRequestException('Stripe not configured');

      const res = await fetch(
        `https://api.stripe.com/v1/subscriptions/${sub.stripeSubId}`,
        {
          method:  'POST',
          headers: {
            Authorization:  `Bearer ${stripeSecretKey}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({ cancel_at_period_end: 'false' }).toString(),
        },
      );

      if (!res.ok) {
        const err = await res.text();
        throw new BadRequestException(`Stripe error: ${err}`);
      }
    }

    return this.prisma.subscription.update({
      where: { tenantId: scope.tenantId },
      data:  { cancelAtPeriodEnd: false, cancelledAt: null },
    });
  }

  /** Price a change of plan. Changes nothing. */
  private async priceChange(tenantId: string, toPlanId: string) {
    const sub = await this.prisma.subscription.findUnique({ where: { tenantId }, include: { plan: true } });
    // Nothing has been paid for that could be credited: the plan is simply bought.
    const refuse = (refusalReason: string, message: string) => new BadRequestException({ message, refusalReason });
    if (!sub) throw refuse('no-subscription', 'There is no subscription to change.');
    if (sub.currentPeriodEnd <= new Date()) throw refuse('expired', 'The current period has ended.');
    if (sub.status !== 'ACTIVE') throw refuse('not-active', 'The current plan is not active.');

    const target = await this.planFor(tenantId, toPlanId);
    if (target.id === sub.planId) throw new BadRequestException('You are already on this plan.');
    if (planPriceMinor(target, sub.billingCycle) <= 0) throw new BadRequestException('Choose the free plan directly.');
    const quote = quoteChange(sub.plan, target, {
      cycle: sub.billingCycle, periodStart: sub.currentPeriodStart, periodEnd: sub.currentPeriodEnd, now: new Date(),
    });
    return { sub, target, quote };
  }

  async getPlanChangeQuote(scope: TenantScope, toPlanId: string) {
    const { sub, target, quote } = await this.priceChange(scope.tenantId, toPlanId);
    return {
      kind:           quote.kind,
      currentPlan:    { id: sub.planId, displayName: sub.plan.displayName ?? sub.plan.name },
      targetPlan:     { id: target.id,  displayName: target.displayName ?? target.name },
      amountDueMinor: quote.amountDueMinor,
      amountDue:      quote.amountDueMinor / 100,
      creditMinor:    quote.creditMinor,
      credit:         quote.creditMinor / 100,
      currency:       'inr',
      periodStart:    quote.periodStart.toISOString(),
      periodEnd:      quote.periodEnd.toISOString(),
      grantedDays:    quote.grantedDays,
      requiresPayment: quote.amountDueMinor > 0,
    };
  }

  /** Change plan: at once when nothing is due, otherwise after payment. Priced again here. */
  async changePlan(scope: TenantScope, toPlanId: string, pay: PayWith = {}) {
    const { sub, target, quote } = await this.priceChange(scope.tenantId, toPlanId);
    const free = quote.amountDueMinor === 0;
    const row = {
      tenantId: scope.tenantId, fromPlanId: sub.planId, toPlanId: target.id, kind: quote.kind,
      amountDueMinor: quote.amountDueMinor, resultPeriodStart: quote.periodStart, resultPeriodEnd: quote.periodEnd,
    };

    if (free) {
      await this.prisma.$transaction([
        this.prisma.planChange.create({ data: { ...row, status: 'APPLIED', appliedAt: new Date() } }),
        this.prisma.subscription.update({
          where: { tenantId: scope.tenantId },
          data:  { planId: target.id, currentPeriodStart: quote.periodStart, currentPeriodEnd: quote.periodEnd },
        }),
      ]);
      return { applied: true, kind: quote.kind, grantedDays: quote.grantedDays, periodEnd: quote.periodEnd };
    }

    const change = await this.prisma.planChange.create({ data: row });
    return this.startPayment(scope, {
      purpose: 'plan_change', amountMinor: quote.amountDueMinor,
      description: target.displayName ?? target.name,
      details: { planChangeId: change.id, planId: target.id, billingCycle: sub.billingCycle },
    }, pay);
  }

  async getBillingPortal(scope: TenantScope) {
    const sub = await this.prisma.subscription.findUnique({
      where: { tenantId: scope.tenantId },
    });
    if (!sub) throw new NotFoundException('Subscription not found');
    if (!sub.stripeCustomerId) {
      throw new BadRequestException('No Stripe customer');
    }

    const stripeSecretKey = process.env['STRIPE_SECRET_KEY'];
    if (!stripeSecretKey) throw new BadRequestException('Stripe not configured');
    const appUrl = process.env['APP_URL'] ?? 'http://localhost:3000';

    const res = await fetch('https://api.stripe.com/v1/billing_portal/sessions', {
      method:  'POST',
      headers: {
        Authorization:  `Bearer ${stripeSecretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        customer:   sub.stripeCustomerId,
        return_url: `${appUrl}/billing`,
      }).toString(),
    });

    if (!res.ok) {
      const err = await res.text();
      throw new BadRequestException(`Stripe error: ${err}`);
    }

    const session = await res.json() as any;
    return { url: session.url };
  }

  // ── Wallet ─────────────────────────────────────────────────────────────────

  /**
   * Everything the wallet screen renders: balance, the prices this account is charged per
   * message, and the first page of the statement.
   *
   * It used to return the bare wallet row, so `rates`, `canTopUp` and `transactions` were
   * all undefined on the client and the page threw on the first `.map`.
   */
  /**
   * Whether this account may top up its own wallet, and why not when it may not.
   *
   * Three things have to line up and they fail for different reasons, so each is named:
   * the platform's master switch (off while payment is still being set up), the plan
   * (a commercial decision per tier), and payment keys actually being configured.
   */
  async walletAccess(tenantId: string): Promise<{ enabled: boolean; reason: string | null }> {
    const [platform, sub] = await Promise.all([
      this.prisma.tenant.findFirst({
        where:  { accountType: 'PLATFORM' },
        select: { settings: { select: { walletEnabled: true } } },
      }),
      this.prisma.subscription.findUnique({
        where:  { tenantId },
        select: { plan: { select: { walletEnabled: true, displayName: true } } },
      }),
    ]);

    if (!platform?.settings?.walletEnabled) {
      return { enabled: false, reason: 'Wallet top-ups are not switched on for this platform yet.' };
    }
    if (!sub?.plan?.walletEnabled) {
      return {
        enabled: false,
        reason: `Your ${sub?.plan?.displayName ?? 'current'} plan does not include a wallet. Change plan to add one.`,
      };
    }
    if (!(await this.gateways.methodsFor(tenantId)).length) {
      return { enabled: false, reason: await this.gateways.unavailableReason(tenantId) };
    }
    return { enabled: true, reason: null };
  }

  async getWallet(scope: TenantScope, query: { page?: number; limit?: number } = {}) {
    const page  = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(200, Number(query.limit) || 20);

    const [wallet, rates, access] = await Promise.all([
      this.prisma.wallet.findUnique({ where: { tenantId: scope.tenantId } }),
      this.rates.resolveAll(scope.tenantId),
      this.walletAccess(scope.tenantId),
    ]);
    if (!wallet) throw new NotFoundException('Wallet not found');

    const [transactions, total] = await Promise.all([
      this.prisma.walletTransaction.findMany({
        where:   { tenantId: scope.tenantId },
        skip:    (page - 1) * limit,
        take:    limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.walletTransaction.count({ where: { tenantId: scope.tenantId } }),
    ]);

    const described = await this.nameCampaignRows(transactions);

    return {
      success: true,
      data: {
        // A balance is never negative (DB CHECK + WalletService); clamped here so even a
        // legacy row from before that invariant can't render as debt.
        balanceMinor:             Math.max(0, wallet.balanceMinor),
        lowBalanceThresholdMinor: wallet.lowBalanceThresholdMinor,
        currency:                 (wallet as { currency?: string }).currency ?? 'INR',
        canTopUp:                 access.enabled,
        // Named rather than merely false, so the screen can say which switch is off
        // instead of leaving someone to guess why the button is missing.
        topUpBlockedReason:       access.reason,
        rates: rates.map(r => ({
          category:   r.category,
          priceMinor: r.source === 'unpriced' ? null : r.priceMinor,
          source:     r.source,
        })),
        transactions: described,
      },
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  /**
   * Where the wallet money went.
   *
   * The ledger already records every debit, but one row per message means a campaign of
   * ten thousand is ten thousand lines and no answer to "what did that campaign cost".
   * This groups the same rows the statement shows, so the two always agree — a separate
   * tally would drift the first time a send was retried.
   *
   * Campaign spend is joined back through the recipient row rather than read from
   * Campaign.costMinor, for the same reason: one source, not two.
   */
  /**
   * Replaces "Campaign message: cmv…" with the campaign's name.
   *
   * The ledger stores an id because a name can change and the debit must still point at
   * the right thing; the statement shows the name because an id tells a person nothing.
   * Looked up per page, so a campaign renamed later reads correctly here too.
   */
  private async nameCampaignRows<T extends { referenceType: string | null; referenceId: string | null; description: string | null }>(
    rows: T[],
  ): Promise<T[]> {
    const recipientIds = rows
      .filter((r) => r.referenceType === 'campaign_message' && r.referenceId)
      .map((r) => r.referenceId!);
    if (!recipientIds.length) return rows;

    const recipients = await this.prisma.campaignContact.findMany({
      where:  { id: { in: recipientIds } },
      select: { id: true, campaign: { select: { name: true } } },
    });
    const nameById = new Map(recipients.map((r) => [r.id, r.campaign?.name]));

    return rows.map((r) => {
      const name = r.referenceId ? nameById.get(r.referenceId) : undefined;
      return name ? { ...r, description: `Campaign message · ${name}` } : r;
    });
  }

  async getWalletSpend(scope: TenantScope, query: { from?: string; to?: string } = {}) {
    const from = query.from ? new Date(query.from) : new Date(Date.now() - 30 * 86_400_000);
    const to   = query.to   ? new Date(query.to)   : new Date();

    const where = {
      tenantId:  scope.tenantId,
      createdAt: { gte: from, lte: to },
    };

    // Totals by what the money was for. Credits and debits are kept apart because
    // netting them hides both — "spent 5,000, topped up 5,000" is not "spent nothing".
    const grouped = await this.prisma.walletTransaction.groupBy({
      by:     ['referenceType'],
      where,
      _sum:   { amountMinor: true },
      _count: { _all: true },
    });

    const byReason = grouped.map((g) => ({
      reason: g.referenceType ?? 'other',
      count:  g._count._all,
      // Debits are stored negative; reported as a positive amount spent.
      amountMinor: Math.abs(g._sum.amountMinor ?? 0),
      direction: (g._sum.amountMinor ?? 0) < 0 ? ('debit' as const) : ('credit' as const),
    }));

    const spentMinor  = byReason.filter((r) => r.direction === 'debit').reduce((a, r) => a + r.amountMinor, 0);
    const toppedUpMinor = byReason.filter((r) => r.direction === 'credit').reduce((a, r) => a + r.amountMinor, 0);

    // Per campaign, through the recipient rows the debits point at.
    const byCampaign = await this.prisma.$queryRaw<Array<{
      campaignId: string; name: string; messages: number; spentMinor: number; lastSentAt: Date | null;
    }>>`
      SELECT c.id                               AS "campaignId",
             c.name                             AS name,
             COUNT(*)::int                      AS messages,
             SUM(ABS(wt."amountMinor"))::int    AS "spentMinor",
             MAX(wt."createdAt")                AS "lastSentAt"
        FROM wallet_transactions wt
        JOIN campaign_contacts cc ON cc.id = wt."referenceId"
        JOIN campaigns c          ON c.id  = cc."campaignId"
       WHERE wt."tenantId" = ${scope.tenantId}
         AND wt."referenceType" = 'campaign_message'
         AND wt."createdAt" BETWEEN ${from} AND ${to}
       GROUP BY c.id, c.name
       ORDER BY SUM(ABS(wt."amountMinor")) DESC
       LIMIT 100`;

    const wallet = await this.prisma.wallet.findUnique({ where: { tenantId: scope.tenantId } });

    return {
      from, to,
      balanceMinor: Math.max(0, wallet?.balanceMinor ?? 0),
      spentMinor,
      toppedUpMinor,
      byReason,
      byCampaign,
    };
  }

  async getWalletTransactions(scope: TenantScope, query: { page?: number; limit?: number }) {
    const page  = Math.max(1, query.page ?? 1);
    const limit = Math.min(200, query.limit ?? 20);
    const skip  = (page - 1) * limit;

    const [transactions, total] = await Promise.all([
      this.prisma.walletTransaction.findMany({
        where:   { tenantId: scope.tenantId },
        skip, take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.walletTransaction.count({ where: { tenantId: scope.tenantId } }),
    ]);

    return { transactions, total, page, limit };
  }

  async updateWalletThreshold(scope: TenantScope, thresholdMinor: number) {
    return this.prisma.wallet.update({
      where: { tenantId: scope.tenantId },
      data:  { lowBalanceThresholdMinor: thresholdMinor },
    });
  }

  // ── Buying credit ──────────────────────────────────────────────────────────

  /**
   * A top-up order, refused with the specific reason when the wallet is not available.
   *
   * Guarded here rather than only in the interface: the button being hidden is a
   * courtesy, not a control.
   */
  async createWalletTopUpOrder(scope: TenantScope, amountMinor: number, pay: PayWith = {}) {
    const access = await this.walletAccess(scope.tenantId);
    if (!access.enabled) throw new BadRequestException(access.reason ?? 'Wallet top-ups are unavailable.');
    if (!Number.isInteger(amountMinor) || amountMinor < 10_000 || amountMinor > 50_000_000) {
      throw new BadRequestException('Enter an amount between ₹100 and ₹5,00,000.');
    }
    await this.assertResellerCanCover(scope.tenantId, amountMinor);
    return this.startPayment(scope, { purpose: 'wallet_topup', amountMinor, description: 'Wallet top-up', details: {} }, pay);
  }

  /** Better to refuse before the client pays than to hold their money after. */
  private async assertResellerCanCover(tenantId: string, amountMinor: number) {
    const collectorId = await this.gateways.collectorFor(tenantId);
    if (!collectorId) return;
    const wallet = await this.prisma.wallet.findUnique({ where: { tenantId: collectorId }, select: { balanceMinor: true } });
    if ((wallet?.balanceMinor ?? 0) < amountMinor) {
      throw new BadRequestException('Your provider cannot take this top-up right now. Contact them, or try a smaller amount.');
    }
  }

  /**
   * The packs on offer.
   *
   * From the database, because a price is a commercial decision rather than a deployment.
   * The constant is only a fallback for an installation whose table has never been
   * filled in — without it the billing screen would offer nothing at all and look broken
   * rather than unconfigured.
   */
  private async packsOnOffer() {
    const rows = await this.prisma.aiCreditPack.findMany({
      where:   { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { credits: 'asc' }],
      select:  { id: true, credits: true, priceMinor: true },
    });
    return rows.length > 0 ? rows : AI_CREDIT_PACKS;
  }

  /** One pack by id, wherever it is defined. */
  private async packById(id: string) {
    const row = await this.prisma.aiCreditPack.findUnique({
      where:  { id },
      select: { id: true, credits: true, priceMinor: true, isActive: true },
    });
    if (row) return row.isActive ? row : null;
    return aiCreditPack(id) ?? null;
  }

  /** What this account has left, and what it can buy. */
  async aiCredits(scope: TenantScope) {
    const [sub, packs] = await Promise.all([
      this.prisma.subscription.findUnique({
        where:   { tenantId: scope.tenantId },
        include: { plan: { select: { aiCredits: true, aiEnabled: true } } },
      }),
      this.packsOnOffer(),
    ]);
    const included = sub?.plan?.aiCredits ?? 0;
    const used     = sub?.aiCreditsUsed ?? 0;
    const extra    = (sub as any)?.aiCreditsExtra ?? 0;

    // Zero is the unlimited sentinel on every plan cap, this one included. Treating it
    // as "no allowance" would tell a customer on an unlimited plan that they had run out.
    const unlimited = included <= 0;

    return {
      packs,
      aiEnabled: Boolean(sub?.plan?.aiEnabled),
      unlimited,
      included,
      used,
      extra,
      remaining: unlimited ? null : Math.max(0, included - used) + extra,
    };
  }

  /**
   * An order for one pack of extra credits.
   *
   * Priced from the pack list on this side, never from the request: a price that arrives
   * with the order is a price the buyer can choose.
   */
  async createAiCreditOrder(scope: TenantScope, packId: string, pay: PayWith = {}) {
    const pack = await this.packById(packId);
    if (!pack) throw new BadRequestException('That credit pack is not on sale.');

    const sub = await this.prisma.subscription.findUnique({
      where:   { tenantId: scope.tenantId },
      include: { plan: { select: { aiEnabled: true } } },
    });
    if (!sub?.plan?.aiEnabled) {
      throw new BadRequestException('This plan has no AI, so extra credits would do nothing. Upgrade first.');
    }

    await this.assertResellerCanCover(scope.tenantId, pack.priceMinor);
    return this.startPayment(scope, {
      purpose: 'ai_credits', amountMinor: pack.priceMinor,
      description: `${pack.credits.toLocaleString('en-IN')} AI replies`,
      details: { packId: pack.id, credits: pack.credits },
    }, pay);
  }
}
