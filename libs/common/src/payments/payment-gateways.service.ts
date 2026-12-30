import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '@lib/prisma';
import { decryptSecret, encryptSecret } from '../crypto';

export const PAYMENT_PROVIDERS = ['razorpay', 'stripe'] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];

/** One merchant account money can be paid into. Holds secrets: never return it to a client. */
export interface GatewayAccount {
  gatewayId: string;
  /** The reseller the money goes to; null when it goes to the platform. */
  collectorId: string | null;
  provider: PaymentProvider;
  /** Razorpay's public key id. Stripe's hosted checkout does not need one. */
  keyId: string | null;
  secret: string;
  webhookSecret: string | null;
}

type Credentials = Pick<GatewayAccount, 'provider' | 'keyId' | 'secret'>;

export interface GatewayInput {
  keyId?: string | null;
  secret?: string | null;
  webhookSecret?: string | null;
  isActive?: boolean;
}

export function isPaymentProvider(value: unknown): value is PaymentProvider {
  return PAYMENT_PROVIDERS.includes(value as PaymentProvider);
}

function sameSignature(expected: string, given: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Whose Razorpay or Stripe account a payment goes into, and every call made to it.
 *
 * A client of a white-label reseller pays the reseller. Everyone else pays the platform.
 * A reseller who has not connected an account takes no online payments: their client is
 * never quietly charged by the platform instead.
 */
@Injectable()
export class PaymentGatewaysService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Choosing the account ────────────────────────────────────────────────────

  /** The white-label reseller this account pays, or null when it pays the platform. */
  async collectorFor(tenantId: string): Promise<string | null> {
    const tenant = await this.prisma.tenant.findUnique({
      where:  { id: tenantId },
      select: { parent: { select: { id: true, accountType: true, resellerType: true } } },
    });
    const parent = tenant?.parent;
    return parent?.accountType === 'RESELLER' && parent.resellerType === 'WHITE_LABEL' ? parent.id : null;
  }

  /** The platform's gateways sit on its own account, where the super admin manages them. */
  async platformId(): Promise<string> {
    const platform = await this.prisma.tenant.findFirst({ where: { accountType: 'PLATFORM' }, select: { id: true } });
    if (!platform) throw new NotFoundException('The platform account is missing.');
    return platform.id;
  }

  async accountsFor(tenantId: string): Promise<GatewayAccount[]> {
    const ownerId = (await this.collectorFor(tenantId)) ?? (await this.platformId());
    const rows = await this.prisma.paymentGateway.findMany({
      where:   { tenantId: ownerId, isActive: true },
      include: { tenant: { select: { accountType: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => this.toAccount(r)).filter((a): a is GatewayAccount => a !== null);
  }

  /** The ways this account can pay, safe to send to the browser. */
  async methodsFor(tenantId: string): Promise<PaymentProvider[]> {
    return (await this.accountsFor(tenantId)).map((a) => a.provider);
  }

  async accountFor(tenantId: string, provider?: string): Promise<GatewayAccount> {
    const accounts = await this.accountsFor(tenantId);
    if (!accounts.length) throw new BadRequestException(await this.unavailableReason(tenantId));
    if (!provider) return accounts[0];
    const account = accounts.find((a) => a.provider === provider);
    if (!account) throw new BadRequestException('That payment method is not available. Choose another one.');
    return account;
  }

  async unavailableReason(tenantId: string): Promise<string> {
    return (await this.collectorFor(tenantId))
      ? 'Your provider has not set up online payments yet. Contact them to pay.'
      : 'Online payment is not configured yet.';
  }

  /**
   * The account an existing order was created on. Read from the order, not from today's
   * settings: a payment already under way must be checked where it was made, even if the
   * reseller has switched that gateway off since.
   */
  async accountForOrder(order: { gatewayId: string | null }): Promise<GatewayAccount> {
    const account = order.gatewayId ? await this.accountById(order.gatewayId) : null;
    if (!account) throw new BadRequestException('The payment account this was paid into is no longer connected.');
    return account;
  }

  async accountById(gatewayId: string): Promise<GatewayAccount | null> {
    const row = await this.prisma.paymentGateway.findUnique({
      where: { id: gatewayId }, include: { tenant: { select: { accountType: true } } },
    });
    return row ? this.toAccount(row) : null;
  }

  private toAccount(row: {
    id: string; tenantId: string; provider: string; keyId: string | null; secret: string; webhookSecret: string | null;
    tenant: { accountType: string };
  }): GatewayAccount | null {
    const secret = decryptSecret(row.secret);
    if (!secret || !isPaymentProvider(row.provider)) return null;
    return {
      gatewayId: row.id, collectorId: row.tenant.accountType === 'PLATFORM' ? null : row.tenantId, provider: row.provider,
      keyId: row.keyId, secret, webhookSecret: decryptSecret(row.webhookSecret),
    };
  }

  // ── Settings: a reseller's, or the platform's ───────────────────────────────────────────────────

  /** Both providers, connected or not. Secrets are reported as present, never returned. */
  async listSettings(ownerId: string) {
    const rows = await this.prisma.paymentGateway.findMany({ where: { tenantId: ownerId } });
    return PAYMENT_PROVIDERS.map((provider) => {
      const row = rows.find((r) => r.provider === provider);
      const secret = row ? decryptSecret(row.secret) : null;
      return {
        provider,
        connected:        Boolean(row),
        isActive:         row?.isActive ?? false,
        keyId:            row?.keyId ?? null,
        hasWebhookSecret: Boolean(row?.webhookSecret),
        testMode:         /^(sk|rk)_test_/.test(secret ?? '') || /^rzp_test_/.test(row?.keyId ?? ''),
        /** Relative to the API's own address. */
        webhookPath:      row ? `/webhook/pay/${row.id}` : null,
      };
    });
  }

  async saveSettings(ownerId: string, provider: string, input: GatewayInput) {
    if (!isPaymentProvider(provider)) throw new BadRequestException('Unknown payment provider.');
    const existing = await this.prisma.paymentGateway.findUnique({
      where: { tenantId_provider: { tenantId: ownerId, provider } },
    });

    const secret = input.secret?.trim() || (existing ? decryptSecret(existing.secret) : null);
    const keyId = provider === 'razorpay' ? input.keyId?.trim() || existing?.keyId || null : null;
    const webhookSecret = input.webhookSecret?.trim() || null;

    if (!secret) throw new BadRequestException('Enter the secret key.');
    if (provider === 'razorpay' && !/^rzp_(test|live)_\w+$/.test(keyId ?? '')) {
      throw new BadRequestException('Enter the Razorpay Key ID. It starts with rzp_live_ or rzp_test_.');
    }
    if (provider === 'stripe' && !/^(sk|rk)_(test|live)_\w+$/.test(secret)) {
      throw new BadRequestException('Enter the Stripe secret key. It starts with sk_live_ or sk_test_, not pk_.');
    }
    if (provider === 'stripe' && webhookSecret && !webhookSecret.startsWith('whsec_')) {
      throw new BadRequestException('The Stripe webhook signing secret starts with whsec_.');
    }
    // A new key id belongs with a new secret; the stored one would only be refused later.
    if (existing && provider === 'razorpay' && keyId !== existing.keyId && !input.secret?.trim()) {
      throw new BadRequestException('Enter the Key Secret that goes with this new Key ID.');
    }

    if (input.secret?.trim() || !existing) {
      await this.checkCredentials({ provider, keyId, secret });
    }

    const data = {
      keyId,
      ...(input.secret?.trim() ? { secret: this.seal(secret) } : {}),
      ...(webhookSecret ? { webhookSecret: this.seal(webhookSecret) } : {}),
      ...(input.isActive !== undefined ? { isActive: Boolean(input.isActive) } : {}),
    };
    // One gateway is on at a time: connecting one, or switching it on, switches the other
    // off. Its keys stay, so a payment already under way there still counts.
    const turnsOn = existing ? input.isActive === true : input.isActive !== false;
    await this.prisma.$transaction(async (tx) => {
      if (turnsOn) {
        await tx.paymentGateway.updateMany({
          where: { tenantId: ownerId, provider: { not: provider } }, data: { isActive: false },
        });
      }
      if (existing) await tx.paymentGateway.update({ where: { id: existing.id }, data });
      else await tx.paymentGateway.create({ data: { tenantId: ownerId, provider, ...data, secret: this.seal(secret) } });
    });
  }

  async removeSettings(ownerId: string, provider: string) {
    const { count } = await this.prisma.paymentGateway.deleteMany({ where: { tenantId: ownerId, provider } });
    if (!count) throw new NotFoundException('That gateway is not connected.');
  }

  /** Somebody's payment keys are never stored readable, even where nothing else is encrypted. */
  private seal(value: string): string {
    const sealed = encryptSecret(value);
    if (!sealed.startsWith('enc:')) throw new BadRequestException('Payment keys cannot be saved: encryption is not set up on this server.');
    return sealed;
  }

  private async checkCredentials(account: Credentials) {
    if (account.provider === 'razorpay') await this.razorpay(account, '/orders?count=1');
    else await this.stripe(account, '/checkout/sessions?limit=1');
  }

  // ── Talking to the providers ────────────────────────────────────────────────

  /** Start a payment. The result is what the browser needs to show the payment window. */
  async createOrder(account: GatewayAccount, input: {
    reference: string; amountMinor: number; description: string; returnUrl: string;
  }): Promise<{ providerOrderId: string; url: string | null }> {
    if (account.provider === 'razorpay') {
      const order = await this.razorpay(account, '/orders', {
        amount: input.amountMinor, currency: 'INR',
        receipt: input.reference, // Razorpay refuses a receipt over 40 characters
        notes:   { reference: input.reference },
      });
      return { providerOrderId: order.id, url: null };
    }
    const session = await this.stripe(account, '/checkout/sessions', {
      mode: 'payment',
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': 'inr',
      'line_items[0][price_data][unit_amount]': String(input.amountMinor),
      'line_items[0][price_data][product_data][name]': input.description,
      client_reference_id: input.reference,
      'metadata[reference]': input.reference,
      success_url: `${input.returnUrl}?stripe_session={CHECKOUT_SESSION_ID}`,
      cancel_url:  input.returnUrl,
    });
    return { providerOrderId: session.id, url: session.url };
  }

  /**
   * Ask the provider whether an order was really paid, in full. Returns the payment id.
   * A signature proves a message was not altered; only this proves the money arrived.
   */
  async confirmPaid(
    account: GatewayAccount,
    order: { providerOrderId: string; amountMinor: number },
    paymentId?: string,
  ): Promise<string> {
    if (account.provider === 'stripe') {
      const session = await this.stripe(account, `/checkout/sessions/${encodeURIComponent(order.providerOrderId)}`);
      if (session.payment_status !== 'paid' || session.amount_total !== order.amountMinor || session.currency !== 'inr') {
        throw new BadRequestException('Stripe has not confirmed this payment yet.');
      }
      return typeof session.payment_intent === 'string' ? session.payment_intent : session.id;
    }

    if (!paymentId) throw new BadRequestException('The payment id is missing.');
    const path = `/payments/${encodeURIComponent(paymentId)}`;
    let payment = await this.razorpay(account, path);
    if (payment.order_id !== order.providerOrderId || payment.amount !== order.amountMinor || payment.currency !== 'INR') {
      throw new BadRequestException('This payment does not match the order.');
    }
    // An account without auto-capture only reserves the money, and hands it back days later.
    if (payment.status === 'authorized') {
      // The browser and the webhook can both get here; the second capture is refused, and
      // the payment read back says it went through.
      payment = await this.razorpay(account, `${path}/capture`, { amount: order.amountMinor, currency: 'INR' })
        .catch(() => this.razorpay(account, path));
    }
    if (payment.status !== 'captured') throw new BadRequestException('Razorpay has not confirmed this payment yet.');
    return payment.id;
  }

  /** The signature Razorpay's payment window returns to the browser. */
  checkRazorpayCheckout(account: GatewayAccount, orderId: string, paymentId: string, signature: string) {
    const expected = createHmac('sha256', account.secret).update(`${orderId}|${paymentId}`).digest('hex');
    if (!sameSignature(expected, signature)) throw new BadRequestException('Invalid payment signature');
  }

  /** Verify a webhook and say which order it is about. Null: a genuine event we don't act on. */
  readWebhook(account: GatewayAccount, rawBody: string, signature: string): { providerOrderId: string; paymentId?: string } | null {
    // An empty secret still produces a valid-looking HMAC that anyone can compute.
    if (!account.webhookSecret) throw new BadRequestException('No webhook secret is set for this gateway.');

    if (account.provider === 'razorpay') {
      const expected = createHmac('sha256', account.webhookSecret).update(rawBody).digest('hex');
      if (!sameSignature(expected, signature)) throw new BadRequestException('Invalid webhook signature');
      const event = JSON.parse(rawBody);
      const payment = event.payload?.payment?.entity;
      return ['payment.authorized', 'payment.captured', 'order.paid'].includes(event.event) && payment?.order_id
        ? { providerOrderId: payment.order_id, paymentId: payment.id }
        : null;
    }

    const parts = signature.split(',').map((p) => p.split('='));
    const timestamp = parts.find(([k]) => k === 't')?.[1] ?? '';
    const expected = createHmac('sha256', account.webhookSecret).update(`${timestamp}.${rawBody}`).digest('hex');
    const genuine = parts.some(([k, v]) => k === 'v1' && sameSignature(expected, v ?? ''));
    if (!genuine || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
      throw new BadRequestException('Invalid webhook signature');
    }
    const event = JSON.parse(rawBody);
    const session = event.data?.object;
    return ['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type)
      && session?.payment_status === 'paid'
      ? { providerOrderId: session.id }
      : null;
  }

  private razorpay(account: Credentials, path: string, body?: unknown) {
    return this.call('Razorpay', `https://api.razorpay.com/v1${path}`, {
      Authorization: `Basic ${Buffer.from(`${account.keyId}:${account.secret}`).toString('base64')}`,
      'Content-Type': 'application/json',
    }, body === undefined ? undefined : JSON.stringify(body));
  }

  private stripe(account: Credentials, path: string, body?: Record<string, string>) {
    return this.call('Stripe', `https://api.stripe.com/v1${path}`, {
      Authorization: `Bearer ${account.secret}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }, body === undefined ? undefined : new URLSearchParams(body).toString());
  }

  private async call(name: string, url: string, headers: Record<string, string>, body?: string): Promise<any> {
    let res: Response;
    try {
      res = await fetch(url, { method: body === undefined ? 'GET' : 'POST', headers, body, signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new BadRequestException(`Could not reach ${name}. Try again in a moment.`);
    }
    const json: any = await res.json().catch(() => null);
    if (res.ok && json) return json;
    // Stripe repeats part of the key in this message, so it is not passed on.
    if (res.status === 401) throw new BadRequestException(`${name} did not accept these keys. Check them and try again.`);
    throw new BadRequestException(`${name}: ${json?.error?.description ?? json?.error?.message ?? 'the request failed'}`);
  }
}
