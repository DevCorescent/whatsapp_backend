import { Processor, Process } from '@nestjs/bull';
import { Logger } from '@nestjs/common';
import { Job } from 'bull';
import { PrismaService } from '@lib/prisma';
import {
  WebhookDispatchService, NotificationsService, MessageRatesService, WalletService, MANAGER_ROLES, decryptSecret,
  buildSendComponents, toSpec, RedisService, SuppressionService, CampaignHaltService,
  classifySendError, describeSendError, parseSendError, type ParsedSendError,
  normalizePhone, withCountryCode,
} from '@lib/common';
import { QUEUE_CAMPAIGN_SEND, CampaignSendJob } from '@lib/queue';
import { CampaignProgressService } from '../campaign-progress.service';

const WA_API_VERSION = process.env.WHATSAPP_API_VERSION ?? 'v20.0';

/**
 * How long to let WhatsApp's delivery outcomes settle before announcing how a campaign
 * went. Status webhooks for a message Meta has accepted arrive within a second or two;
 * this leaves room for a slow one without making anyone wait to hear.
 */
const COMPLETION_SETTLE_MS = 20_000;

// Shape cached per campaign — only immutable fields (template, integration credentials)
interface CampaignData {
  id:                   string;
  status:               string;
  tenantId:             string;
  totalCount:           number;
  metadata:             any;
  /** Everything the payload builder needs; loosely typed because the Json columns are. */
  template:             Record<string, any> | null;
  whatsappIntegration:  { phoneNumberId: string; accessToken: string | null } | null;
  businessId:           string;
}

@Processor(QUEUE_CAMPAIGN_SEND)
export class CampaignSendProcessor {
  private readonly logger = new Logger(CampaignSendProcessor.name);

  // Fix #1: Cache campaign + template + integration per run.
  // The same row is fetched on every recipient job — cache it for 30 min.
  private readonly campaignCache = new Map<string, { data: CampaignData; expiresAt: number }>();
  private readonly CACHE_TTL_MS = 30 * 60 * 1_000;

  constructor(
    private readonly prisma:    PrismaService,
    private readonly webhooks:  WebhookDispatchService,
    private readonly progress:  CampaignProgressService,
    private readonly notifications: NotificationsService,
    private readonly rates:     MessageRatesService,
    private readonly wallet:    WalletService,
    private readonly suppression: SuppressionService,
    private readonly redis:     RedisService,
    private readonly halt:      CampaignHaltService,
  ) {}

  private async getCampaignData(campaignId: string): Promise<CampaignData | null> {
    const cached = this.campaignCache.get(campaignId);
    if (cached && cached.expiresAt > Date.now()) return cached.data;

    const campaign = await this.prisma.campaign.findUnique({
      where:   { id: campaignId },
      select: {
        id: true, status: true, tenantId: true, totalCount: true, businessId: true,
        metadata: true,
        template: true,
        whatsappIntegration: {
          select: { phoneNumberId: true, accessToken: true },
        },
      },
    });
    if (!campaign) return null;

    this.campaignCache.set(campaignId, { data: campaign as CampaignData, expiresAt: Date.now() + this.CACHE_TTL_MS });
    return campaign as CampaignData;
  }

  @Process({ concurrency: 10 })
  async handle(job: Job<CampaignSendJob>) {
    const { campaignId, recipientId, tenantId, businessId } = job.data;

    this.logger.log(`Processing job id=${job.id} campaign=${campaignId} recipient=${recipientId}`);

    // The campaign may have stopped itself since this job was queued — a restricted
    // account or a disabled template fails identically for every recipient. One Redis
    // read is worth it to avoid working through the rest of the list.
    if (await this.isHalted(campaignId)) {
      this.logger.debug(`Campaign ${campaignId} is halted — leaving ${recipientId} pending`);
      return;
    }

    // Claim the recipient row atomically (prevent double-send)
    const claimed = await this.prisma.campaignContact.updateMany({
      where:  { id: recipientId, status: 'PENDING', claimedAt: null },
      data:   { status: 'SENDING', claimedAt: new Date() },
    });
    if (claimed.count === 0) {
      this.logger.debug(`Recipient ${recipientId} already claimed — skipping`);
      return;
    }

    try {
      // Fix #1: use cached campaign data — one DB read per campaign, not one per job
      const campaign = await this.getCampaignData(campaignId);
      if (!campaign || campaign.status === 'CANCELLED') {
        await this.prisma.campaignContact.update({
          where: { id: recipientId },
          data:  { status: 'CANCELLED' },
        });
        return;
      }

      const template = campaign.template;
      if (!template) throw new Error('Campaign has no template');

      const integration = campaign.whatsappIntegration
        // Falls back to the default number, not whichever row comes back first: a
        // workspace with a second, lapsed number would otherwise send from that one.
        ?? await this.prisma.whatsAppIntegration.findFirst({
            where:   { businessId, isActive: true },
            orderBy: { isDefault: 'desc' },
            select:  { phoneNumberId: true, accessToken: true },
          });
      if (!integration?.accessToken) throw new Error('No active WhatsApp integration');
      const accessToken = decryptSecret(integration.accessToken);
      if (!accessToken) throw new Error('WhatsApp integration token could not be decrypted');

      const recipient = await this.prisma.campaignContact.findUnique({
        where: { id: recipientId },
      });
      if (!recipient) throw new Error('Recipient not found');

      // A person can opt out while the campaign is running — the webhook arrives in the
      // middle of a long send. Launch already filtered the list, so this catches only
      // those who changed their mind since, which is exactly the case worth catching.
      // Both spellings, because the table holds both: a number blocked as ten digits
      // never matched a recipient stored with its country code, so the last check before
      // a send let it through.
      const blocked = await this.prisma.blacklistEntry.findFirst({
        where:  {
          phone: { in: [...new Set([
            recipient.phone,
            withCountryCode(recipient.phone),
            normalizePhone(recipient.phone).slice(-10),
          ])].filter(Boolean) },
          OR: [{ tenantId }, { tenantId: null }],
        },
        select: { source: true },
      });
      if (blocked) {
        await this.skipRecipient(
          campaignId, recipientId, tenantId,
          blocked.source === 'OPT_OUT'
            ? 'Not sent: they turned off marketing messages before this reached them.'
            : 'Not sent: this number is on your do-not-contact list.',
        );
        return;
      }

      const variables = (recipient.variables as Record<string, string>) ?? {};

      const meta: Record<string, any> = (campaign.metadata as any) ?? {};

      // One builder for every template shape — carousel cards, dynamic URL buttons,
      // copy-code buttons and offer countdowns included.
      const components = buildSendComponents(toSpec(template), {
        variables,
        headerMediaId:  meta.headerMediaId  ?? variables['header_media_id']  ?? null,
        headerMediaUrl: meta.headerMediaUrl ?? variables['header_media_url'] ?? null,
        cardMedia:      Array.isArray(meta.cardMedia) ? meta.cardMedia : null,
        offerExpirationMs: meta.offerExpirationMs ? Number(meta.offerExpirationMs) : null,
        couponCode:     meta.couponCode ?? variables['coupon_code'] ?? null,
        location:       meta.location ?? null,
      });

      const ttlSeconds: number | undefined = meta.ttlSeconds ? Number(meta.ttlSeconds) : undefined;

      const msgBody: Record<string, unknown> = {
        messaging_product: 'whatsapp',
        to:                recipient.phone,
        type:              'template',
        ...(ttlSeconds && ttlSeconds > 0 && { validity_period: ttlSeconds }),
        template: {
          name:       template.name,
          language:   { code: template.language },
          components: components.length ? components : undefined,
        },
      };

      this.logger.log(`Meta API send → campaign=${campaignId} phone=${recipient.phone} template=${template.name}`);

      const res = await fetch(
        `https://graph.facebook.com/${WA_API_VERSION}/${integration.phoneNumberId}/messages`,
        {
          method:  'POST',
          headers: {
            Authorization:  `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(msgBody),
        },
      );

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        await this.handleSendFailure({
          job, campaignId, recipientId, tenantId, businessId,
          phone: recipient.phone,
          parsed: parseSendError(res.status, body),
        });
        return;
      }

      const json = await res.json() as any;
      const waMessageId: string | undefined = json?.messages?.[0]?.id;

      await this.prisma.campaignContact.update({
        where: { id: recipientId },
        data:  { status: 'SENT', waMessageId, sentAt: new Date() },
      });

      await this.prisma.campaign.update({
        where: { id: campaignId },
        data:  { sentCount: { increment: 1 } },
      });

      // Charge the wallet for the message just sent — failure is non-fatal (logged, not
      // re-thrown): the message is already with Meta, so a billing problem must not retry
      // the send. The price is this customer's own, falling back to its reseller's and
      // then the platform's (MessageRatesService).
      try {
        const priceMinor = await this.rates.priceFor(campaign.tenantId, campaign.template?.category);
        if (priceMinor > 0) {
          const movement = await this.wallet.debit(campaign.tenantId, priceMinor, {
            description:    `Campaign message: ${campaignId}`,
            referenceType: 'campaign_message',
            referenceId:   recipientId,
            idempotencyKey: `campaign-debit:${recipientId}`,
          });
          const charged = Math.abs(movement.appliedMinor);
          if (charged > 0) {
            await this.prisma.$transaction([
              this.prisma.campaignContact.update({ where: { id: recipientId }, data: { costMinor: charged } }),
              this.prisma.campaign.update({ where: { id: campaignId }, data: { costMinor: { increment: charged } } }),
            ]);
          }
          if (movement.shortfallMinor > 0) {
            this.logger.warn(
              `Wallet short by ${movement.shortfallMinor} paise for ${recipientId} (campaign ${campaignId}) — charged ${charged}`,
            );
          }
        }
      } catch (walletErr: any) {
        this.logger.warn(`Wallet debit skipped for ${recipientId}: ${walletErr.message}`);
      }

      this.logger.log(`Sent campaign=${campaignId} phone=${recipient.phone} waMessageId=${waMessageId}`);
      await this.recordInThread({
        campaign, campaignId, tenantId, businessId,
        phone: recipient.phone, waMessageId, variables,
      });
      const completed = await this.tryComplete(campaignId, tenantId);
      if (completed) await this.progress.emitNow(campaignId); else this.progress.touch(campaignId);

    } catch (err: any) {
      // Something other than a rejection from Meta: a network blip, a missing
      // integration, a bug. Retryable until the queue gives up.
      this.logger.error(`Campaign send failed for recipient ${recipientId}: ${err.message}`);
      await this.failRecipient({
        campaignId, recipientId, tenantId,
        reason: String(err.message).slice(0, 500),
        errorCode: null, errorTitle: null,
        counter: 'failedCount',
        retryable: true, job,
      });
      if (this.hasAttemptsLeft(job)) throw err;
    }
  }

  // ── Failures from Meta ─────────────────────────────────────────────────────

  /**
   * One rejection from Meta, acted on according to what the code means.
   *
   * The old behaviour was to throw for everything, so the queue retried three times and
   * the recipient was counted failed on each attempt. That meant three more attempts at
   * someone who had opted out, and three attempts per recipient across the whole list
   * when the template itself was the problem.
   */
  private async handleSendFailure(ctx: {
    job: Job<CampaignSendJob>;
    campaignId: string;
    recipientId: string;
    tenantId: string;
    businessId: string;
    phone: string;
    parsed: ParsedSendError;
  }): Promise<void> {
    const { job, campaignId, recipientId, tenantId, businessId, phone, parsed } = ctx;
    const rule = classifySendError(parsed.code, parsed.subcode);
    const reason = describeSendError(parsed, rule);

    this.logger.warn(
      `Meta rejected campaign=${campaignId} recipient=${recipientId} ` +
      `code=${parsed.code ?? 'none'} http=${parsed.httpStatus} action=${rule.action} ` +
      // Meta support asks for this reference, and an account-level rejection is exactly
      // the kind that ends up with them rather than being fixable here.
      `fbtrace=${parsed.fbtraceId ?? 'none'}: ${parsed.message ?? ''}`,
    );

    if (rule.action === 'SUPPRESS') {
      // They have told WhatsApp to stop. Record it so no campaign targets them again.
      await this.suppression.suppress({ tenantId, businessId, phone, errorCode: parsed.code, reason: rule.reason });
    }

    if (rule.action === 'ABORT') {
      // Every remaining recipient would fail the same way.
      await this.haltCampaign(campaignId, tenantId, businessId, reason, parsed.code);
    }

    // 131049 is WhatsApp's own per-person marketing cap. The recipient did nothing
    // wrong and the send was never attempted, so it is a skip, not a failure.
    const isSkip = rule.action === 'SUPPRESS' || parsed.code === 131049;

    await this.failRecipient({
      campaignId, recipientId, tenantId,
      reason,
      errorCode: parsed.code,
      errorTitle: parsed.title,
      counter: isSkip ? 'skippedCount' : 'failedCount',
      retryable: rule.action === 'RETRY',
      job,
    });

    // Only a transient error goes back to the queue. Throwing is what triggers a retry.
    if (rule.action === 'RETRY' && this.hasAttemptsLeft(job)) {
      throw new Error(`${reason} — retrying`);
    }
  }

  /** Deliberately not sent to. Counted apart from a delivery that went wrong. */
  private async skipRecipient(
    campaignId: string, recipientId: string, tenantId: string, reason: string,
  ): Promise<void> {
    await this.prisma.campaignContact.update({
      where: { id: recipientId },
      data:  { status: 'FAILED', failedAt: new Date(), failedReason: reason },
    }).catch((err) => this.logger.error(`Could not skip ${recipientId}: ${err.message}`));

    await this.prisma.campaign.update({
      where: { id: campaignId },
      data:  { skippedCount: { increment: 1 } },
    }).catch((err) => this.logger.error(`Could not count a skip on ${campaignId}: ${err.message}`));

    const completed = await this.tryComplete(campaignId, tenantId);
    if (completed) await this.progress.emitNow(campaignId); else this.progress.touch(campaignId);
  }

  /** Bull retries while attempts remain; the last one has to settle the row. */
  private hasAttemptsLeft(job: Job<CampaignSendJob>): boolean {
    const attempts = job.opts?.attempts ?? 1;
    return job.attemptsMade < attempts - 1;
  }

  /**
   * Settle the recipient row and move the campaign's counters once.
   *
   * A retryable failure leaves the row claimable again and touches no counter, so a
   * recipient that succeeds on the second attempt is never counted as failed. Only the
   * final attempt, or a verdict of no-retry, writes the terminal state.
   */
  private async failRecipient(args: {
    campaignId: string;
    recipientId: string;
    tenantId: string;
    reason: string;
    errorCode: number | null;
    errorTitle: string | null;
    counter: 'failedCount' | 'skippedCount';
    retryable: boolean;
    job: Job<CampaignSendJob>;
  }): Promise<void> {
    const { campaignId, recipientId, tenantId, reason, errorCode, errorTitle, counter, retryable, job } = args;

    if (retryable && this.hasAttemptsLeft(job)) {
      // Put it back so the retry can claim it, and record why it is being retried.
      await this.prisma.campaignContact.update({
        where: { id: recipientId },
        data:  { status: 'PENDING', claimedAt: null, failedReason: reason, errorCode, errorTitle },
      }).catch((err) => this.logger.error(`Could not release ${recipientId}: ${err.message}`));
      return;
    }

    await this.prisma.campaignContact.update({
      where: { id: recipientId },
      data:  { status: 'FAILED', failedAt: new Date(), failedReason: reason, errorCode, errorTitle },
    }).catch((err) => this.logger.error(`Could not fail ${recipientId}: ${err.message}`));

    await this.prisma.campaign.update({
      where: { id: campaignId },
      data:  { [counter]: { increment: 1 }, lastError: reason.slice(0, 500) },
    }).catch((err) => this.logger.error(`Could not count ${counter} on ${campaignId}: ${err.message}`));

    const completed = await this.tryComplete(campaignId, tenantId);
    if (completed) await this.progress.emitNow(campaignId); else this.progress.touch(campaignId);
  }

  // ── Halting ────────────────────────────────────────────────────────────────

  /**
   * Stop the campaign where it stands, and drop this worker's cached copy of the row so
   * it does not keep sending from a stale status.
   *
   * The halt itself is shared with the status webhook, which is where most of these
   * errors actually arrive — Meta accepts the message here and reports the failure there.
   */
  private async haltCampaign(
    campaignId: string, tenantId: string, businessId: string,
    reason: string, errorCode: number | null,
  ): Promise<void> {
    await this.halt.halt({ campaignId, tenantId, businessId, reason, errorCode });
    this.campaignCache.delete(campaignId);
  }

  private isHalted(campaignId: string): Promise<boolean> {
    return this.halt.isHalted(campaignId);
  }

  // Fix #2: single atomic conditional UPDATE eliminates:
  //   - the extra findUnique on every job (was 1 lakh reads)
  //   - the race condition (concurrent workers both seeing "done" and firing the webhook twice)
  // Postgres guarantees only ONE concurrent UPDATE matches the WHERE clause
  // on the transition from RUNNING → COMPLETED, so the webhook fires exactly once.
  /**
   * A campaign send used to update the campaign counters and never the inbox, so a
   * delivered message was on the report and missing from the chat it was sent in.
   */
  private async recordInThread(input: {
    campaign: CampaignData;
    campaignId: string;
    tenantId: string;
    businessId: string;
    phone: string;
    waMessageId?: string;
    variables: Record<string, string>;
  }): Promise<void> {
    try {
      const tail = input.phone.replace(/\D/g, '').slice(-10);
      if (!tail) return;
      const contact = await this.prisma.contact.findFirst({
        where: {
          tenantId: input.tenantId,
          businessId: input.businessId,
          OR: [{ phone: input.phone }, { phone: { endsWith: tail } }],
        },
        select: { id: true },
      });
      if (!contact) return;

      let conversation = await this.prisma.conversation.findFirst({
        where: { tenantId: input.tenantId, businessId: input.businessId, contactId: contact.id },
        orderBy: { lastMessageAt: 'desc' },
        select: { id: true },
      });
      if (!conversation) {
        conversation = await this.prisma.conversation.create({
          data: {
            tenantId: input.tenantId,
            businessId: input.businessId,
            contactId: contact.id,
            status: 'OPEN',
            channel: 'WHATSAPP',
          },
          select: { id: true },
        });
      }

      const template = input.campaign.template;
      const raw = String(template?.body ?? template?.name ?? 'Campaign message');
      const content = raw.replace(/\{\{\s*(\w+)\s*\}\}/g, (whole, key) => input.variables[key] ?? whole);
      await this.prisma.message.create({
        data: {
          tenantId: input.tenantId,
          businessId: input.businessId,
          conversationId: conversation.id,
          waMessageId: input.waMessageId,
          direction: 'OUTBOUND',
          type: 'TEMPLATE',
          content,
          status: 'SENT',
          metadata: { templateName: template?.name ?? null, campaignId: input.campaignId },
        },
      });
      await this.prisma.conversation.update({
        where: { id: conversation.id },
        data: { lastMessageAt: new Date(), lastMessagePreview: content.slice(0, 100) },
      });
    } catch (err: any) {
      this.logger.warn(`Campaign ${input.campaignId} was sent but not added to the thread: ${err?.message ?? err}`);
    }
  }

  private async tryComplete(campaignId: string, tenantId: string): Promise<boolean> {
    // Prisma maps camelCase fields to quoted camelCase columns in Postgres (confirmed by migration SQL).
    // Skipped recipients count towards being done: they were deliberately not sent to,
    // so a campaign full of opt-outs still finishes instead of hanging at RUNNING.
    const rows = await this.prisma.$queryRaw<Array<{
      tenantId: string; businessId: string; name: string; sentCount: bigint; failedCount: bigint;
      skippedCount: bigint; deliveredCount: bigint; readCount: bigint; totalCount: bigint;
      completedAt: Date;
    }>>`
      UPDATE campaigns
      SET    status = 'COMPLETED', "completedAt" = NOW()
      WHERE  id     = ${campaignId}
        AND  status = 'RUNNING'
        AND  "sentCount" + "failedCount" + "skippedCount" >= "totalCount"
      RETURNING "tenantId", "businessId", "name", "sentCount", "failedCount", "skippedCount", "deliveredCount", "readCount", "totalCount", "completedAt"
    `;

    if (!rows.length) return false;

    this.campaignCache.delete(campaignId);

    const c = rows[0];

    // The counts at this instant are provisional. "Sent" here means Meta accepted the
    // message; whether it will actually send arrives on the status webhook a second or
    // two later. Announcing immediately put "2 sent · 0 failed" directly above "stopped
    // by WhatsApp — nothing was sent", from the same campaign, seconds apart.
    //
    // So the figures are re-read once the outcomes have had time to land, and nothing is
    // announced at all if the campaign stopped being complete in the meantime — the halt
    // sends its own notice, and two contradicting ones are worse than one.
    setTimeout(() => {
      void this.announceCompletion(campaignId, tenantId);
    }, COMPLETION_SETTLE_MS).unref?.();
    void this.prisma.auditLog.create({
      data: {
        tenantId:   c.tenantId ?? tenantId,
        action:     'CAMPAIGN',
        resource:   'campaign',
        resourceId: campaignId,
        metadata:   { name: c.name, sent: Number(c.sentCount), failed: Number(c.failedCount) },
      },
    }).catch(() => undefined);
    this.webhooks.dispatchEvent(c.tenantId ?? tenantId, 'campaign.completed', {
      campaignId,
      sentCount:      Number(c.sentCount),
      failedCount:    Number(c.failedCount),
      deliveredCount: Number(c.deliveredCount),
      readCount:      Number(c.readCount),
      totalCount:     Number(c.totalCount),
      completedAt:    c.completedAt?.toISOString(),
    });
    return true;
  }

  /**
   * Tells the managers how a campaign finished, once the delivery outcomes have settled.
   *
   * Skipped entirely when the campaign is no longer COMPLETED, which is what a halt leaves
   * behind: it has already explained itself, and following that with a cheerful summary
   * built from counts that have since been corrected only confuses whoever reads both.
   */
  private async announceCompletion(campaignId: string, tenantId: string): Promise<void> {
    const c = await this.prisma.campaign.findUnique({
      where:  { id: campaignId },
      select: {
        tenantId: true, businessId: true, name: true, status: true,
        sentCount: true, failedCount: true, skippedCount: true, totalCount: true,
      },
    }).catch(() => null);

    if (!c || c.status !== 'COMPLETED') return;

    void this.notifications.notify({
      tenantId:   c.tenantId ?? tenantId,
      businessId: c.businessId,
      recipients: { roles: MANAGER_ROLES },
      type:       'CAMPAIGN_COMPLETED',
      title:      `Campaign "${c.name}" finished`,
      body:       [
        `${c.sentCount.toLocaleString()} sent`,
        `${c.failedCount.toLocaleString()} failed`,
        ...(c.skippedCount > 0 ? [`${c.skippedCount.toLocaleString()} skipped`] : []),
        `of ${c.totalCount.toLocaleString()}`,
      ].join(' · '),
      href:       `/campaigns/${campaignId}`,
      data:       { campaignId },
    });
  }
}
