import * as crypto from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bull';
import type { Queue } from 'bull';
import { PrismaService } from '@lib/prisma';
import {
  WebhookDispatchService, MessageEventsService, StorageService, NotificationsService, AGENT_ROLES, decryptSecret,
  SuppressionService, RedisService, aiAnswersByDefault,
} from '@lib/common';
import { QUEUE_MEDIA_FETCH } from '@lib/queue';
import { StatusBufferService } from './status-buffer.service';
import { InboundPipelineService } from './inbound-pipeline.service';
import { mediaOf, type WAChangeValue, type WAMessage, type WAStatus, type WAContact } from './webhook.types';
import type { MediaFetchJob } from '../media/media-fetch.processor';

interface IntegrationRow {
  id:       string;
  tenantId: string;
  businessId: string;
  appSecret:  string | null;
  business:   { whatsappAppSecret: string | null } | null;
}

/**
 * WhatsApp's message type to one `MessageType` can hold.
 *
 * `button` and `reaction` used to map to BUTTON and REACTION, which are not values of
 * that enum — so the insert threw, the catch rethrew anything but a duplicate, and the
 * message was lost. Meta then retried and lost it again. Every time a customer tapped a
 * template's quick-reply button or reacted with an emoji, the reply never arrived and
 * nothing said so.
 *
 * They map to what the chat already expects to read: a button tap is an interactive
 * reply. A reaction never becomes a row — it is written onto the message it names.
 *
 * `contacts` and `order` were missing outright and fell through to TEXT with no content,
 * so a shared contact card and a placed order both read "Unsupported message".
 */
const TYPE_MAP: Record<string, string> = {
  text: 'TEXT', image: 'IMAGE', audio: 'AUDIO', video: 'VIDEO',
  document: 'DOCUMENT', sticker: 'STICKER', location: 'LOCATION',
  interactive: 'INTERACTIVE', button: 'INTERACTIVE', reaction: 'TEXT',
  contacts: 'TEXT', order: 'TEXT', system: 'SYSTEM',
};

/**
 * The customer's answer to "may we call you?", in words.
 *
 * Meta delivers it as an ordinary interactive reply, so without this it was stored with
 * no title at all and showed in the thread as "💬 Interactive" — the one event that
 * decides whether the agent can call, rendered as nothing.
 */
function callPermissionCaption(message: WAMessage): string | null {
  const reply = (message as any).interactive?.call_permission_reply;
  if (!reply) return null;
  if (reply.response !== 'accept') return '🚫 Declined calls from this number';
  if (reply.is_permanent) return '✅ Allowed calls from this number';
  const until = Number(reply.expiration_timestamp);
  return Number.isFinite(until) && until > 0
    ? `✅ Allowed calls until ${new Date(until * 1000).toLocaleString('en-IN')}`
    : '✅ Allowed calls from this number';
}

/**
 * What the customer filled into an address form, as one readable line.
 *
 * `response_json` is a JSON *string* of the submitted fields, so it is parsed and
 * flattened rather than stored raw — an agent opening the thread should see the address,
 * not a brace. A form we cannot parse still gets its own name rather than nothing.
 */
function nfmReplySummary(message: WAMessage): string | null {
  const reply = message.interactive?.nfm_reply;
  if (!reply) return null;

  try {
    const parsed = JSON.parse(reply.response_json ?? '{}') as Record<string, unknown>;
    const values = Object.values(parsed)
      .flatMap((v) => (v && typeof v === 'object' ? Object.values(v as Record<string, unknown>) : [v]))
      .filter((v) => typeof v === 'string' && v.trim())
      .map((v) => (v as string).trim());
    if (values.length) return `📋 ${values.join(', ')}`;
  } catch { /* not JSON, or not the shape we expect — fall through to the name */ }

  return `📋 ${reply.name ?? reply.body ?? 'Form response'}`;
}

/** "Ravi Verma" or "Ravi Verma and 2 others" — a shared contact card, in one line. */
function contactsSummary(message: WAMessage): string | null {
  const names = (message.contacts ?? [])
    .map((c: any) => c?.name?.formatted_name?.trim() || c?.name?.first_name?.trim())
    .filter(Boolean) as string[];
  if (!names.length) return null;
  return names.length === 1
    ? `👤 ${names[0]}`
    : `👤 ${names[0]} and ${names.length - 1} other${names.length === 2 ? '' : 's'}`;
}

/** What the customer put in their cart, totalled. */
function orderSummary(message: WAMessage): string | null {
  const items = (message as any).order?.product_items ?? [];
  if (!Array.isArray(items) || !items.length) return '🛒 Order';
  const count = items.reduce((n: number, i: any) => n + (Number(i?.quantity) || 0), 0);
  const total = items.reduce(
    (sum: number, i: any) => sum + (Number(i?.item_price) || 0) * (Number(i?.quantity) || 0),
    0,
  );
  const currency = items[0]?.currency ?? '';
  return `🛒 ${count} item${count === 1 ? '' : 's'}${total ? ` · ${currency} ${total.toFixed(2)}` : ''}`;
}

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);

  private readonly integrationCache = new Map<string, { data: IntegrationRow; expiresAt: number }>();
  private readonly INTEGRATION_TTL_MS = 5 * 60 * 1_000;

  constructor(
    private readonly prisma:       PrismaService,
    private readonly webhooks:     WebhookDispatchService,
    private readonly statusBuffer: StatusBufferService,
    private readonly pipeline:     InboundPipelineService,
    private readonly events:       MessageEventsService,
    private readonly storage:      StorageService,
    private readonly notifications: NotificationsService,
    private readonly suppression:  SuppressionService,
    private readonly cfg:          ConfigService,
    private readonly redis:        RedisService,
    @InjectQueue(QUEUE_MEDIA_FETCH) private readonly mediaQueue: Queue<MediaFetchJob>,
  ) {}

  // ── Integration cache — one DB read per phone number per 5 min ───────────

  private async getIntegration(phoneNumberId: string): Promise<IntegrationRow | null> {
    const cached = this.integrationCache.get(phoneNumberId);
    if (cached && cached.expiresAt > Date.now()) return cached.data;

    const row = await this.prisma.whatsAppIntegration.findUnique({
      where:  { phoneNumberId },
      select: {
        id: true, tenantId: true, businessId: true, appSecret: true,
        business: { select: { whatsappAppSecret: true } },
      },
    }).catch(() => null);

    if (!row) return null;
    this.integrationCache.set(phoneNumberId, { data: row, expiresAt: Date.now() + this.INTEGRATION_TTL_MS });
    return row;
  }

  // ── Signature verification ────────────────────────────────────────────────

  verifySignature(rawBody: Buffer, signature: string | null, appSecret: string): boolean {
    if (!signature) return false;
    const parts = signature.split('=');
    if (parts[0] !== 'sha256' || !parts[1]) return false;
    const expected = crypto
      .createHmac('sha256', appSecret)
      .update(rawBody)
      .digest('hex');
    try {
      return crypto.timingSafeEqual(
        Buffer.from(parts[1], 'hex'),
        Buffer.from(expected, 'hex'),
      );
    } catch {
      return false;
    }
  }

  extractPhoneNumberId(rawBody: string): string | null {
    try {
      const quick = JSON.parse(rawBody);
      return quick?.entry?.[0]?.changes?.[0]?.value?.metadata?.phone_number_id ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Every secret this account's webhooks could legitimately be signed with.
   *
   * It used to return one — the number's own, if it had one — and a wrong value there
   * meant every webhook Meta sent was thrown away with a 403. That is exactly what
   * happened: somebody pasted an App *ID* into a field labelled App *secret*, and from
   * that moment the account received nothing at all. No inbound messages, no delivery
   * receipts, and nothing on any screen to say why; sending went on working, because
   * sending is a plain API call and never checks a signature.
   *
   * The platform's own secret is now always offered as well. A number connected to the
   * platform app — which is nearly all of them — then keeps working whatever is in that
   * field, and a number on its own Meta app is still verified against its own.
   */
  async resolveAppSecrets(phoneNumberId: string | null): Promise<string[]> {
    const candidates: string[] = [];
    const add = (value?: string | null) => {
      const plain = value ? decryptSecret(value) : null;
      if (plain && !candidates.includes(plain)) candidates.push(plain);
    };

    if (phoneNumberId) {
      const integration = await this.getIntegration(phoneNumberId);
      add(integration?.appSecret);
      add(integration?.business?.whatsappAppSecret);
    }
    add(this.cfg.get<string>('WHATSAPP_APP_SECRET', ''));

    return candidates;
  }

  /** Kept for callers that only want one; prefer resolveAppSecrets. */
  async resolveAppSecret(phoneNumberId: string | null): Promise<string> {
    const [first] = await this.resolveAppSecrets(phoneNumberId);
    return first ?? '';
  }

  /** Whether this body was signed with any secret this account could be using. */
  async verifyWithAnySecret(
    rawBody: Buffer,
    signature: string | null,
    phoneNumberId: string | null,
  ): Promise<{ ok: boolean; usedFallback: boolean }> {
    const candidates = await this.resolveAppSecrets(phoneNumberId);
    for (const [i, secret] of candidates.entries()) {
      if (this.verifySignature(rawBody, signature, secret)) {
        return { ok: true, usedFallback: i > 0 };
      }
    }
    return { ok: false, usedFallback: false };
  }

  // ── Tenant resolution ─────────────────────────────────────────────────────

  async resolveTenant(phoneNumberId: string) {
    const integration = await this.getIntegration(phoneNumberId);
    if (integration) {
      this.logger.log(`resolveTenant: via WhatsAppIntegration tenantId=${integration.tenantId}`);
      return {
        tenantId:              integration.tenantId,
        businessId:            integration.businessId,
        whatsappIntegrationId: integration.id,
        phoneNumberId,
      };
    }

    const biz = await this.prisma.business.findFirst({
      where:  { whatsappPhoneNumberId: phoneNumberId },
      select: { id: true, tenantId: true },
    }).catch(() => null);

    if (biz) {
      this.logger.log(`resolveTenant: via Business fallback tenantId=${biz.tenantId}`);
      return {
        tenantId:              biz.tenantId,
        businessId:            biz.id,
        whatsappIntegrationId: null as string | null,
        phoneNumberId,
      };
    }

    this.logger.warn(`resolveTenant: no record for phoneNumberId=${phoneNumberId}`);
    return null;
  }

  // ── Change value processing ───────────────────────────────────────────────

  async processChangeValue(value: WAChangeValue): Promise<void> {
    const phoneNumberId = value.metadata?.phone_number_id;
    if (!phoneNumberId) return;

    this.logger.log(
      `Webhook change: phoneNumberId=${phoneNumberId} msgs=${value.messages?.length ?? 0} statuses=${value.statuses?.length ?? 0}`,
    );

    const identity = await this.resolveTenant(phoneNumberId);
    if (!identity) {
      this.logger.warn(`No tenant for phone_number_id=${phoneNumberId}`);
      return;
    }

    const contacts = value.contacts ?? [];

    for (const message of value.messages ?? []) {
      await this.saveInboundMessage(identity, message, contacts).catch(err =>
        this.logger.error(`Failed to save inbound message ${message.id}`, err),
      );
    }

    for (const status of value.statuses ?? []) {
      if (status.type === 'call') continue; // call statuses belong to the Calling API flow
      this.processStatus(identity.tenantId, status);
    }
  }

  // ── Marketing preferences ─────────────────────────────────────────────────

  /**
   * The `user_preferences` webhook: a WhatsApp user has stopped or resumed marketing
   * messages from this business.
   *
   * Worth handling even though error 131050 already catches an opt-out at send time,
   * because this arrives when they make the choice. Acting on it means the next campaign
   * never counts them as a recipient, instead of sending, being refused, and recording a
   * failure against the number's reputation.
   */
  /**
   * Meta's review result for a template. This is the only place a template becomes
   * Rejected: the event names a template that already exists. A create that failed
   * with "Invalid parameter" never arrives here, because Meta did not create it.
   */
  async processTemplateStatus(wabaId: string, value: any): Promise<void> {
    const event = (value?.event ?? '').toUpperCase();
    const status = ({
      APPROVED: 'APPROVED',
      REJECTED: 'REJECTED',
      PENDING: 'PENDING',
      PENDING_DELETION: 'PENDING',
      PAUSED: 'DISABLED',
      DISABLED: 'DISABLED',
      FLAGGED: 'PENDING',
      REINSTATED: 'APPROVED',
    } as Record<string, string>)[event];
    if (!status) return;

    const waTemplateId = value.message_template_id != null ? String(value.message_template_id) : null;
    const reason = value.reason && value.reason !== 'NONE' ? value.reason : null;
    const data = {
      status,
      rejectionReason: status === 'REJECTED' ? (reason ?? 'Rejected by Meta') : null,
      lastSyncedAt: new Date(),
      ...(waTemplateId ? { waTemplateId } : {}),
    };

    const byId = waTemplateId
      ? await this.prisma.messageTemplate.updateMany({ where: { waTemplateId }, data })
      : { count: 0 };
    if (byId.count > 0 || !value.message_template_name) return;

    await this.prisma.messageTemplate.updateMany({
      where: {
        name: value.message_template_name,
        ...(value.message_template_language ? { language: value.message_template_language } : {}),
        ...(wabaId ? { wabaId } : {}),
      },
      data,
    });
  }

  async processUserPreferences(value: WAChangeValue): Promise<void> {
    const phoneNumberId = value.metadata?.phone_number_id;
    const preferences = value.user_preferences ?? [];
    if (!phoneNumberId || !preferences.length) return;

    const identity = await this.resolveTenant(phoneNumberId);
    if (!identity) {
      this.logger.warn(`No tenant for phone_number_id=${phoneNumberId} on a preference change`);
      return;
    }

    for (const pref of preferences) {
      if (pref.category !== 'marketing_messages' || !pref.wa_id) continue;

      if (pref.value === 'stop') {
        await this.suppression.suppress({
          tenantId:   identity.tenantId,
          businessId: identity.businessId,
          phone:      pref.wa_id,
          reason:     pref.detail ?? 'They turned off marketing messages from your business on WhatsApp.',
        });
      } else if (pref.value === 'resume') {
        await this.suppression.resume(identity.tenantId, pref.wa_id);
      }
      this.logger.log(`Marketing preference ${pref.value} for ${pref.wa_id} (tenant ${identity.tenantId})`);
    }
  }

  /** Shared with the Calling API: the contact row and open thread for a WhatsApp user. */
  async resolveContactAndConversation(
    identity: { tenantId: string; businessId: string; whatsappIntegrationId: string | null },
    phone: string,
    profile?: { name?: string | null; waId?: string | null },
  ) {
    const existingContact = await this.prisma.contact.findUnique({
      where: { phone_businessId: { phone, businessId: identity.businessId } },
      select: { id: true },
    });
    const contact = await this.prisma.contact.upsert({
      where:  { phone_businessId: { phone, businessId: identity.businessId } },
      create: {
        tenantId:   identity.tenantId,
        businessId: identity.businessId,
        phone,
        waId:       profile?.waId ?? phone,
        name:       profile?.name ?? '',
      },
      update: {
        ...(profile?.name ? { name: profile.name } : {}),
        ...(profile?.waId ? { waId: profile.waId } : {}),
      },
    });

    // Someone who writes to two of the workspace's numbers is having two separate
    // conversations, and every reply goes back out through the number it arrived on. So
    // the thread is found per number: folding them together would answer from whichever
    // number happened to be on the older thread.
    const threads = await this.prisma.conversation.findMany({
      where:   { tenantId: identity.tenantId, businessId: identity.businessId, contactId: contact.id },
      orderBy: { createdAt: 'desc' },
    });

    let conversation =
      threads.find((t) => t.whatsappIntegrationId === identity.whatsappIntegrationId) ??
      // A thread from before the number was recorded belongs to whoever answers it first.
      threads.find((t) => t.whatsappIntegrationId === null);

    if (!conversation) {
      conversation = await this.prisma.conversation.create({
        data: {
          tenantId:              identity.tenantId,
          businessId:            identity.businessId,
          contactId:             contact.id,
          whatsappIntegrationId: identity.whatsappIntegrationId,
          // Was hard-coded false, which switched the assistant off for every customer who
          // ever wrote in — so a workspace with AI auto-reply on answered nobody until an
          // agent opened the chat and turned it back on by hand.
          isAiActive:            await aiAnswersByDefault(this.prisma, identity.tenantId, identity.businessId),
          status:                'OPEN',
        },
      });
    } else if (!conversation.whatsappIntegrationId && identity.whatsappIntegrationId) {
      conversation = await this.prisma.conversation.update({
        where: { id: conversation.id },
        data:  { whatsappIntegrationId: identity.whatsappIntegrationId },
      });
    }
    return { contact, conversation, contactCreated: !existingContact };
  }

  // ── Inbound message — direct DB write, no queue ───────────────────────────

  private async saveInboundMessage(
    identity: { tenantId: string; businessId: string; phoneNumberId: string; whatsappIntegrationId: string | null },
    message: WAMessage,
    contacts: WAContact[],
  ): Promise<void> {
    // A reaction is not a message. Meta names the message it belongs to; storing it as
    // its own row is what put a lone emoji in the thread, detached from that message.
    if (message.type === 'reaction') {
      await this.applyReaction(identity, message);
      return;
    }

    const contact    = contacts.find(c => c.wa_id === message.from) ?? contacts[0];
    const contactName = contact?.profile?.name;
    const contactWaId = contact?.bsuid ?? contact?.username ?? contact?.wa_id ?? message.from;
    const phone       = message.from;
    const content     = this.extractCaption(message);
    const preview     = this.extractPreview(message);
    const media       = mediaOf(message);

    // 1–2. Contact row + open thread
    const { contact: contactRow, conversation, contactCreated } = await this.resolveContactAndConversation(
      identity, phone, { name: contactName, waId: contactWaId },
    );

    // Swipe-to-reply: WhatsApp names the quoted message in `context.id`. We were
    // dropping it, so a customer answering one of several questions arrived as a bare
    // "Ji" with nothing to say which question it answered — the thread already knows how
    // to draw a quote, it was never given one for an inbound message.
    const quotedId = (message as any).context?.id as string | undefined;
    const replyToId = quotedId
      ? (await this.prisma.message.findFirst({
          where:  { waMessageId: quotedId, tenantId: identity.tenantId },
          select: { id: true },
        }).catch(() => null))?.id ?? null
      : null;

    // 3. Save message + update conversation (idempotent via waMessageId unique)
    let savedId: string;
    try {
      const [saved] = await this.prisma.$transaction([
        this.prisma.message.create({
          data: {
            tenantId:       identity.tenantId,
            businessId:     identity.businessId,
            conversationId: conversation.id,
            waMessageId:    message.id,
            direction:      'INBOUND',
            status:         'DELIVERED',
            type:           (TYPE_MAP[message.type] ?? 'TEXT') as any,
            content,
            replyToId,
            mediaType:      media ? message.type : null,
            mediaMimeType:  media?.mimeType ?? null,
            metadata:       {
              ...message,
              ...(media ? { mediaId: media.mediaId, filename: media.filename } : {}),
            } as any,
          },
        }),
        this.prisma.conversation.update({
          where: { id: conversation.id },
          data: {
            status:             'OPEN',
            lastMessageAt:      new Date(),
            lastMessagePreview: preview.slice(0, 100),
            unreadCount:        { increment: 1 },
          },
        }),
      ]);
      savedId = saved.id;
      this.logger.log(`Saved inbound ${message.id} → conversation ${conversation.id}`);
    } catch (err: any) {
      if (err?.code === 'P2002') {
        this.logger.debug(`Duplicate inbound ${message.id}, skipping`);
        return;
      }
      throw err;
    }

    // 4. Fire outbound webhook event — fire-and-forget
    this.webhooks.dispatchEvent(identity.tenantId, 'message.received', {
      waMessageId:   message.id,
      from:          message.from,
      contactName,
      type:          message.type,
      content,
      businessId:    identity.businessId,
      phoneNumberId: identity.phoneNumberId,
    });

    // 5. Real-time push to every agent in this business, plus a notification
    //    (toast/bell when the app is open, OS notification when it is not)
    void this.events.messageNew(savedId);
    void this.notifications.notify({
      tenantId:   identity.tenantId,
      businessId: identity.businessId,
      recipients: conversation.assignedToId ? { userIds: [conversation.assignedToId] } : { roles: AGENT_ROLES },
      type:       'NEW_MESSAGE',
      title:      contactName || contactRow.name || phone,
      body:       preview.slice(0, 140),
      href:       `/inbox?c=${conversation.id}`,
      data:       { conversationId: conversation.id, contactId: contactRow.id },
      dedupeKey:  `conversation:${conversation.id}`,
    });

    // 6. Copy media into our storage before Meta's URL expires (bubble streams from Meta meanwhile)
    if (media && this.storage.isConfigured()) {
      this.mediaQueue.add(
        {
          messageId: savedId, tenantId: identity.tenantId, businessId: identity.businessId,
          integrationId: identity.whatsappIntegrationId, mediaId: media.mediaId,
          mimeType: media.mimeType, filename: media.filename,
        },
        { attempts: 3, backoff: { type: 'exponential', delay: 2_000 }, removeOnComplete: true, removeOnFail: 50 },
      ).catch(err => this.logger.warn(`media-fetch enqueue failed for ${savedId}: ${err?.message ?? err}`));
    }

    // The one reply that changes what the agent may do next: drop the cached verdict so
    // the chat's call button reflects it on the next look rather than a minute later.
    if ((message as any).interactive?.call_permission_reply) {
      this.redis.client
        .del(`callability:${identity.businessId}:${contactRow.id}`)
        .catch(() => undefined);
    }

    // 6. Chatbot flow + AI auto-reply pipeline — fire-and-forget
    this.pipeline.process({
      tenantId:           identity.tenantId,
      businessId:         identity.businessId,
      conversationId:     conversation.id,
      contactId:          contactRow.id,
      content:            content ?? '',
      interactiveReplyId: (message as any).interactive?.list_reply?.id
                       ?? (message as any).interactive?.button_reply?.id
                       ?? null,
      contactCreated,
    }).catch((err) => this.logger.error(`InboundPipeline failed conv=${conversation.id}`, err?.message ?? err));
  }

  /**
   * Puts a customer's emoji on the message they reacted to.
   *
   * An empty emoji is how WhatsApp says the reaction was taken off. The same person
   * only has one reaction on a message, so a new one replaces theirs.
   */
  private async applyReaction(
    identity: { tenantId: string; businessId: string },
    message: WAMessage,
  ): Promise<void> {
    const targetWaId = message.reaction?.message_id;
    const emoji = (message.reaction?.emoji ?? '').trim();
    if (!targetWaId) return;

    const target = await this.prisma.message.findFirst({
      where:  { waMessageId: targetWaId, tenantId: identity.tenantId },
      select: { id: true, conversationId: true, metadata: true },
    });
    if (!target) {
      this.logger.warn(`Reaction ${message.id} names a message we do not have (${targetWaId})`);
      return;
    }

    const meta = (target.metadata && typeof target.metadata === 'object' && !Array.isArray(target.metadata))
      ? { ...(target.metadata as Record<string, unknown>) }
      : {};
    const existing = Array.isArray(meta.reactions)
      ? (meta.reactions as { from?: string; emoji?: string }[])
      : [];
    const next = existing.filter((r) => r?.from !== message.from);
    if (emoji) next.push({ from: message.from, emoji, at: new Date().toISOString() });
    meta.reactions = next;

    await this.prisma.message.update({
      where: { id: target.id },
      data:  { metadata: meta as any },
    });
    await this.prisma.conversation.update({
      where: { id: target.conversationId },
      data:  {
        lastMessageAt:      new Date(),
        lastMessagePreview: (emoji ? `Reacted ${emoji}` : 'Removed a reaction').slice(0, 100),
      },
    });

    void this.events.messageUpdated(target.id, { metadata: meta });
    void this.events.conversationUpdated(target.conversationId);
    this.logger.log(`Reaction ${emoji || '(removed)'} on ${targetWaId}`);
  }

  /** Text stored as message.content — caption only, null for uncaptioned media. */
  private extractCaption(message: WAMessage): string | null {
    switch (message.type) {
      case 'text':        return message.text?.body || null;
      case 'image':       return message.image?.caption?.trim()    || null;
      case 'video':       return message.video?.caption?.trim()    || null;
      case 'document':    return message.document?.caption?.trim() || null;
      case 'location':    return `📍 ${message.location?.name ?? 'Location'}`;
      case 'interactive': return callPermissionCaption(message)
                              ?? message.interactive?.button_reply?.title
                              ?? message.interactive?.list_reply?.title
                              // An address form, and anything else built on Meta's native
                              // flows, answers as nfm_reply: a body of JSON plus the name
                              // of the form. Without this the thread showed the customer's
                              // submitted address as an empty message.
                              ?? nfmReplySummary(message)
                              ?? null;
      case 'button':      return message.button?.text ?? null;
      case 'reaction':    return `${message.reaction?.emoji ?? '👍'} Reaction`;
      case 'contacts':    return contactsSummary(message);
      case 'order':       return orderSummary(message);
      default:            return null;
    }
  }

  /** Short label for the conversation list preview — always non-empty. */
  private extractPreview(message: WAMessage): string {
    const caption = this.extractCaption(message);
    switch (message.type) {
      case 'text':        return caption ?? '';
      case 'image':       return caption ?? '📷';
      case 'video':       return caption ?? '🎥';
      case 'audio':       return '🎵 Voice message';
      case 'document':    return caption ?? message.document?.filename ?? '📄';
      case 'sticker':     return '😊 Sticker';
      case 'location':    return caption ?? '📍 Location';
      case 'interactive': return caption ?? '💬 Interactive';
      case 'button':      return caption ?? '🔘 Button reply';
      case 'reaction':    return caption ?? '👍';
      case 'contacts':    return caption ?? '👤 Contact card';
      case 'order':       return caption ?? '🛒 Order';
      // Meta's own 'unsupported': the customer sent something the Cloud API will not pass
      // on to a business at all. Calling it an attachment implied there was a file to
      // open, and there is nothing — not even the type they sent.
      case 'unsupported': return '⚠️ Message WhatsApp could not deliver';
      default:            return '📎 Attachment';
    }
  }

  // ── Status processing — buffered, flushed in bulk every 5 s ─────────────

  private processStatus(tenantId: string, status: WAStatus): void {
    const err = status.errors?.[0];
    // Meta's own words are kept alongside the code. They are what Meta support asks to
    // see, and our wording — written to tell someone what to do — is not evidence of
    // what WhatsApp actually said.
    const extras = status.status === 'failed' && err
      ? {
          errorCode:   err.code,
          errorTitle:  err.title,
          errorDetail: err.error_data?.details ?? err.message ?? null,
        }
      : undefined;
    this.statusBuffer.buffer(tenantId, status.id, status.status, extras);
  }
}
