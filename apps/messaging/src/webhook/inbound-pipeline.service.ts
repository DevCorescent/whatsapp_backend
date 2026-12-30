/**
 * Inbound message pipeline: chatbot flow execution + AI auto-reply.
 *
 * Called fire-and-forget from WebhookService after a new inbound message is saved.
 * Mirrors lib/inbound.ts in the Next.js app.
 */
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '@lib/prisma';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import {
  decryptSecret, MessageEventsService, HandoverService, LeadQualificationService, LlmService,
  NotificationsService, MANAGER_ROLES,
  normalizePhone, assertOutboundUrl, flattenJson, variableNameFor, aiAnswersByDefault,
  recordAiUsage, aiTokenBudget,
  relevantPassages, faqScore, keywordsOf, recordAudit,
} from '@lib/common';
import { runFlowStep } from './chatbot/engine';
import { toFlowDocument } from './chatbot/types';
import type { FlowVariables } from './chatbot/engine';

const DEFAULT_OPT_OUT = ['STOP', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPTOUT'];
const DEFAULT_OPT_IN  = ['START', 'SUBSCRIBE', 'YES', 'HELLO', 'HELP'];
const AI_HISTORY_LIMIT = 20;

/** How long a part-finished flow stays resumable when its Start step does not say. */
const DEFAULT_RESUME_MINUTES = 1440;

/** How far back the assistant reads, when the workspace does not say. */
const DEFAULT_AI_MEMORY_MINUTES = 720;

/** How often the account is told that its chosen model is broken. */
const MODEL_ALERT_EVERY_MS = 6 * 60 * 60 * 1000;
const WA_API_VERSION = 'v20.0';

interface WACreds { phoneNumberId: string; apiKey: string }

/**
 * Variables the engine seeds itself, which belong to nobody's answer.
 *
 * They are excluded when the collected answers are written onto an enquiry: the contact's
 * own name and number are already on the contact, and leadId is our own bookkeeping.
 */
const RUNTIME_VARS = new Set(['contactId', 'contactName', 'contactPhone', 'leadId']);

/**
 * What every flow knows about the customer before it asks them anything.
 *
 * The name falls back to the number: a flow that greets somebody by name reads worse with
 * a gap than with a number in it, and a visible number tells the author this contact has
 * no name — where a blank just looks like their own typo.
 */
function builtInVariables(contact: { id: string; name?: string | null; phone: string }): FlowVariables {
  return {
    contactId:    contact.id,
    contactName:  (contact.name ?? '').trim() || contact.phone,
    contactPhone: contact.phone,
  };
}

/** "neetScore" → "Neet score", so an enquiry reads like a note somebody wrote. */
function labelForVariable(name: string): string {
  const words = name
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// ─────────────────────────────────────────────────────────────────────────────
// System-prompt builder (mirrors lib/aiInstructions.ts).
// Full structured-instructions compilation is not ported — we use the free-text
// prompt or personality when available, and fall back to a sensible default.
// ─────────────────────────────────────────────────────────────────────────────

function buildSystemPromptSimple(params: {
  aiSystemPrompt?: string | null;
  aiPersonality?:  string | null;
  aiInstructions?: unknown;
  businessName?:   string | null;
  isFirstReply?:   boolean;
}): string {
  const instr = params.aiInstructions as Record<string, string> | null | undefined;

  if (instr && typeof instr === 'object' && instr.role) {
    const parts: string[] = [];
    parts.push(`# ROLE\n${instr.role}`);
    if (params.businessName) parts.push(`You represent "${params.businessName}" and always speak as that business.`);
    if (instr.mode) parts.push(`# MODE\n${instr.mode}`);
    if (instr.greeting) {
      const greet = params.isFirstReply === true
        ? `Open with "${instr.greeting}", then answer.`
        : params.isFirstReply === false
          ? 'Do not greet — you have already greeted this customer.'
          : `Open the first reply only with "${instr.greeting}".`;
      parts.push(`# GREETING\n${greet}`);
    }
    if (instr.fallback) parts.push(`# WHEN UNKNOWN\n${instr.fallback}`);
    if (params.aiSystemPrompt?.trim()) parts.push(`# ADDITIONAL\n${params.aiSystemPrompt.trim()}`);
    return parts.join('\n\n');
  }

  const base = params.aiSystemPrompt?.trim() || params.aiPersonality?.trim();
  if (base) return base;

  return params.businessName
    ? `You are the WhatsApp assistant for "${params.businessName}". Answer customer questions helpfully and concisely.`
    : 'You are a helpful WhatsApp CRM assistant. Answer concisely.';
}

@Injectable()
export class InboundPipelineService {
  private readonly logger = new Logger(InboundPipelineService.name);

  constructor(
    private readonly prisma:  PrismaService,
    private readonly config:  ConfigService,
    private readonly events:  MessageEventsService,
    private readonly handover: HandoverService,
    private readonly qualification: LeadQualificationService,
    private readonly llm: LlmService,
    private readonly notifications: NotificationsService,
  ) {}

  // ── Entry point ─────────────────────────────────────────────────────────────

  async process(opts: {
    tenantId:               string;
    businessId:             string;
    conversationId:         string;
    contactId:              string;
    content:                string;
    interactiveReplyId:     string | null;
    contactCreated?:        boolean;
  }): Promise<void> {
    const [conversation, contact] = await Promise.all([
      this.prisma.conversation.findUnique({ where: { id: opts.conversationId } }),
      this.prisma.contact.findUnique({ where: { id: opts.contactId } }),
    ]);
    if (!conversation || !contact) return;

    // Credentials belong to the conversation's own WA number (not the routed tenant's).
    const creds = await this.resolveWACreds(
      conversation.businessId,
      (conversation as any).whatsappIntegrationId ?? null,
    );

    // ── 1. Opt-out / opt-in ─────────────────────────────────────────────────
    // Load tenant-specific keywords (falls back to defaults if not configured)
    const bizData = await this.prisma.business.findFirst({
      where:  { id: opts.businessId },
      select: { aiInstructions: true },
    });
    const optCfg   = ((bizData?.aiInstructions as any)?.optOutConfig ?? {}) as Record<string, any>;
    const normalize = (arr: string[]) => arr.map(k => k.trim().toUpperCase().replace(/[^A-Z]/g, ''));
    const OPT_OUT  = new Set([...normalize(DEFAULT_OPT_OUT), ...normalize(optCfg.optOutKeywords ?? [])]);
    const OPT_IN   = new Set([...normalize(DEFAULT_OPT_IN),  ...normalize(optCfg.optInKeywords  ?? [])]);
    const optOutReply = optCfg.optOutReply ?? 'You have been unsubscribed and will no longer receive messages from us. Reply START to re-subscribe.';
    const optInReply  = optCfg.optInReply  ?? 'You have been re-subscribed and will receive messages from us again. Reply STOP to unsubscribe.';

    const keyword = opts.content.trim().toUpperCase().replace(/[^A-Z]/g, '');

    if (OPT_OUT.has(keyword)) {
      await this.prisma.contact.update({ where: { id: contact.id }, data: { optedOut: true } });
      if (creds) await this.sendText(creds, contact.phone, optOutReply).catch(() => {});
      return;
    }

    if (contact.optedOut) {
      if (OPT_IN.has(keyword)) {
        await this.prisma.contact.update({ where: { id: contact.id }, data: { optedOut: false } });
        if (creds) await this.sendText(creds, contact.phone, optInReply).catch(() => {});
      }
      return;
    }

    if (opts.contactCreated) {
      const triggered = await this.triggerFlowForEvent({
        tenantId: opts.tenantId,
        businessId: opts.businessId,
        contactId: contact.id,
        conversationId: conversation.id,
        trigger: 'CONTACT_CREATED',
        variables: { contactName: contact.name, contactPhone: contact.phone },
      });
      if (triggered.triggered) return;
    }

    this.logger.log(`Pipeline start conv=${opts.conversationId} creds=${creds ? 'ok' : 'null'}`);

    // ── 1b. Does this message need a person? ─────────────────────────────────
    // Checked before the flow and the AI, because someone who has asked for a human
    // should not be answered by a robot first.
    if (await this.checkHandoverTriggers(opts, conversation, contact, creds)) return;

    // ── 2. Chatbot flow ──────────────────────────────────────────────────────
    const flowHandled = await this.executeFlow(
      opts.tenantId,
      opts.businessId,
      conversation,
      contact,
      opts.content,
      opts.interactiveReplyId,
      creds,
    );

    // ── 3. AI auto-reply fallback ────────────────────────────────────────────
    this.logger.log(`Pipeline flowHandled=${flowHandled} conv=${opts.conversationId}`);
    if (!flowHandled && creds) {
      const cfg = await this.resolveAutoReplyConfig(opts.tenantId, opts.businessId);
      this.logger.log(`AutoReply cfg: aiEnabled=${cfg.aiEnabled} autoReply=${cfg.autoReply} conv=${opts.conversationId}`);
      if (!cfg.aiEnabled || !cfg.autoReply) return;

      // Re-read per-thread AI toggle.
      const live = await this.prisma.conversation.findUnique({
        where:  { id: conversation.id },
        select: { isAiActive: true },
      });
      this.logger.log(`AutoReply isAiActive=${live?.isAiActive} conv=${opts.conversationId}`);
      if (!live?.isAiActive) return;

      const why = await this.aiTriggerBlocks(cfg, opts, conversation);
      if (why) {
        this.logger.log(`AutoReply skipped (${why}) conv=${opts.conversationId}`);
        return;
      }

      // What the account has left to spend. The message still lands in the inbox for a
      // person either way — running out of tokens stops the bot, not the business.
      const budget = await aiTokenBudget(this.prisma, opts.tenantId, conversation.id);
      // A cap that cannot be read is let through, but never quietly: it would otherwise
      // look like it was working.
      if (budget.error) {
        this.logger.error(`Could not read the AI token budget (${budget.error}) — allowing the reply`);
      } else {
        this.logger.log(`AI budget: ${budget.how} conv=${opts.conversationId}`);
      }
      if (!budget.allowed) {
        this.logger.warn(`AutoReply skipped — ${budget.reason} conv=${opts.conversationId}`);
        return;
      }

      const delayMs = (cfg.autoReplyDelay ?? 0) * 1000;
      const run = () => this.handleAutoReply(cfg, conversation, contact, creds).catch((err) =>
        this.logger.error(`handleAutoReply failed conv=${opts.conversationId}`, err?.message ?? err),
      );
      if (delayMs > 0) setTimeout(run, delayMs); else await run();
    }

    // ── 4. Score the conversation as a lead ──────────────────────────────────
    // Last, and never blocking the reply: the customer should not wait on a model that
    // is only writing to our own pipeline.
    void this.maybeQualify(opts.conversationId, 'AFTER_MESSAGES');
  }

  // ── Handing over to a person ────────────────────────────────────────────────

  /**
   * The triggers a business can switch on, in the order they are worth checking.
   *
   * Returns true when the conversation now belongs to a person, which stops the flow and
   * the auto-reply from running over the top of them.
   */
  private async checkHandoverTriggers(
    opts: { tenantId: string; businessId: string; conversationId: string; content: string },
    conversation: any,
    contact: any,
    creds: WACreds | null,
  ): Promise<boolean> {
    const config = await this.handover.configFor(opts.businessId).catch(() => null);
    if (config && !config.enabled) return false;

    // Already with a person and the AI is off: nothing more to decide.
    if (conversation.assignedToId && conversation.isAiActive === false) return false;

    let reason: 'CUSTOMER_REQUEST' | 'AFTER_REPLIES' | 'OFF_HOURS' | 'AI_UNSURE' | 'NEGATIVE_SENTIMENT' | null = null;
    let trigger: string | null = null;

    if (config?.onCustomerRequest !== false) {
      const matched = this.handover.asksForHuman(opts.content, config);
      if (matched) { reason = 'CUSTOMER_REQUEST'; trigger = opts.content.slice(0, 500); }
    }

    if (!reason && config?.afterAiReplies && config.afterAiReplies > 0) {
      // Consecutive AI replies since the last time a person said anything.
      const lastHuman = await this.prisma.message.findFirst({
        where:   { conversationId: opts.conversationId, direction: 'OUTBOUND', sentById: { not: null } },
        orderBy: { createdAt: 'desc' },
        select:  { createdAt: true },
      });
      const aiReplies = await this.prisma.message.count({
        where: {
          conversationId: opts.conversationId,
          direction:      'OUTBOUND',
          sentById:       null,
          ...(lastHuman ? { createdAt: { gt: lastHuman.createdAt } } : {}),
        },
      });
      if (aiReplies >= config.afterAiReplies) {
        reason = 'AFTER_REPLIES';
        trigger = `${aiReplies} AI replies with no human involved`;
      }
    }

    if (!reason && config?.offHours && !(await this.withinBusinessHours(opts.tenantId, opts.businessId))) {
      reason = 'OFF_HOURS';
    }

    // Both of these need the model's read of the message, so they share one call and it
    // only happens for a business that asked for it.
    if (!reason && (config?.onAiUnsure || config?.onNegativeSentiment)) {
      const assessment = await this.handover.assess(opts.content);
      if (assessment) {
        if (config.onAiUnsure && (assessment.needsHuman || assessment.confidence < config.aiUnsureThreshold)) {
          reason = 'AI_UNSURE';
          trigger = assessment.needsHuman
            ? 'The model judged this as needing a person'
            : `The model was only ${assessment.confidence}% confident it could answer`;
        } else if (config.onNegativeSentiment && assessment.sentiment === 'negative') {
          reason = 'NEGATIVE_SENTIMENT';
          trigger = opts.content.slice(0, 500);
        }
      }
    }

    if (!reason) return false;

    const outcome = await this.handover.request({
      conversationId: opts.conversationId,
      reason,
      trigger,
    }).catch((err: any) => {
      this.logger.error(`Handover failed for ${opts.conversationId}: ${err?.message ?? err}`);
      return null;
    });
    if (!outcome) return false;

    // Tell the customer somebody is coming, if the business wrote a line for it.
    const message = config?.customerMessage?.trim();
    if (message && creds) {
      await this.sendText(creds, contact.phone, message).catch(() => {});
    }

    void this.events.conversationUpdated(opts.conversationId);
    // A handover is also a good moment to judge the lead, if that is the chosen trigger.
    void this.maybeQualify(opts.conversationId, 'ON_HANDOVER');
    return true;
  }

  /**
   * Why this message is not one the assistant answers, or null when it is.
   *
   * "Auto-reply on" used to mean every message a flow did not handle. That is right for
   * a business running the bot as its front door and wrong for one whose agents want the
   * first word, so the trigger is now a choice — the same choice a flow's Start step has
   * had all along.
   */
  private async aiTriggerBlocks(
    cfg: { aiTrigger: string; aiTriggerKeywords: string[]; aiOffHoursOnly: boolean },
    opts: { tenantId: string; businessId: string; conversationId: string; content: string },
    conversation: { id: string },
  ): Promise<string | null> {
    if (cfg.aiOffHoursOnly && await this.withinBusinessHours(opts.tenantId, opts.businessId)) {
      return 'inside business hours';
    }

    if (cfg.aiTrigger === 'FIRST_MESSAGE') {
      // Their first ever, not the first of this thread: a returning customer is someone
      // the business has already met, and answering them is an agent's job by this choice.
      const earlier = await this.prisma.message.count({
        where: { conversationId: conversation.id, direction: 'INBOUND' },
      });
      if (earlier > 1) return 'not their first message';
      return null;
    }

    if (cfg.aiTrigger === 'KEYWORD') {
      const words = (cfg.aiTriggerKeywords ?? []).map((k) => k.trim().toLowerCase()).filter(Boolean);
      // No keywords listed would silence the assistant completely, which nobody means by
      // choosing this. Treated as "answer everything" until a word is added.
      if (!words.length) return null;
      const text = (opts.content ?? '').toLowerCase();
      if (!words.some((w) => text.includes(w))) return 'no keyword matched';
      return null;
    }

    return null;
  }

  /**
   * Tell the people who own the account that their chosen model has stopped working.
   *
   * We found out that a provider had withdrawn a model from our own server log. The
   * business whose customers were getting silence had no way to know at all — their
   * settings screen showed the model they picked, the replies simply never arrived.
   *
   * Written to the business so the settings screen can say it, and notified once rather
   * than on every inbound message: a broken model fails on all of them, and burying the
   * one useful warning under four hundred copies of itself is its own kind of silence.
   */
  private async noteModelStatus(
    tenantId: string,
    businessId: string,
    issue: string | null,
  ): Promise<void> {
    try {
      const current = await this.prisma.business.findUnique({
        where:  { id: businessId },
        select: { aiModelError: true, aiModelErrorAt: true },
      });

      // Working again: clear it, so a fixed setting stops shouting.
      if (!issue) {
        if (current?.aiModelError) {
          await this.prisma.business.update({
            where: { id: businessId },
            data:  { aiModelError: null, aiModelErrorAt: null },
          });
          this.logger.log(`AI model is working again for business ${businessId}`);
        }
        return;
      }

      const sameAsBefore = current?.aiModelError === issue;
      const toldRecently =
        current?.aiModelErrorAt != null &&
        Date.now() - current.aiModelErrorAt.getTime() < MODEL_ALERT_EVERY_MS;

      await this.prisma.business.update({
        where: { id: businessId },
        // The timestamp is the "last told" marker, so it only moves when we tell them.
        data:  { aiModelError: issue, ...(sameAsBefore && toldRecently ? {} : { aiModelErrorAt: new Date() }) },
      });

      if (sameAsBefore && toldRecently) return;

      await this.notifications.notify({
        tenantId,
        businessId,
        recipients: { roles: ['TENANT_OWNER', 'ADMIN'] },
        type:       'SYSTEM',
        title:      'AI replies are failing',
        body:
          `${issue} Replies are going out on the workspace default model for now. ` +
          `Open AI settings and choose a model that is still available.`,
        href:       '/ai-settings',
        dedupeKey:  `ai-model-error:${businessId}`,
      });
      this.logger.warn(`Told ${tenantId} that their AI model is broken: ${issue}`);
    } catch (err) {
      // Reporting a problem must never become a second problem.
      this.logger.warn(`Could not record the AI model status: ${(err as Error)?.message ?? err}`);
    }
  }

  /** Whether now is inside the business hours set in general settings. */
  private async withinBusinessHours(tenantId: string, businessId: string): Promise<boolean> {
    const settings = await this.prisma.tenantSettings.findFirst({
      where:  { tenantId },
      select: { businessHoursStart: true, businessHoursEnd: true, businessDays: true },
    }).catch(() => null);
    const business = await this.prisma.business.findUnique({
      where: { id: businessId }, select: { timezone: true },
    }).catch(() => null);

    // Nothing configured means always open, which is how the rest of the app reads it.
    if (!settings?.businessHoursStart || !settings?.businessHoursEnd) return true;

    const zone = business?.timezone || 'Asia/Kolkata';
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false,
    }).formatToParts(now);
    const hour   = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
    const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
    const weekday = parts.find((p) => p.type === 'weekday')?.value ?? '';

    const dayIndex = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekday);
    const days = Array.isArray(settings.businessDays) ? (settings.businessDays as number[]) : null;
    if (days?.length && dayIndex >= 0 && !days.includes(dayIndex)) return false;

    const toMinutes = (hhmm: string) => {
      const [h, m] = hhmm.split(':').map(Number);
      return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
    };
    const nowMinutes = hour * 60 + minute;
    const start = toMinutes(settings.businessHoursStart);
    const end   = toMinutes(settings.businessHoursEnd);
    // An end before the start means the window runs past midnight.
    return end >= start
      ? nowMinutes >= start && nowMinutes <= end
      : nowMinutes >= start || nowMinutes <= end;
  }

  /** Score the conversation when the business's trigger says to, never blocking a reply. */
  /** The people in a named department, for a flow's notify node. */
  private async departmentMemberIds(businessId: string, name?: string): Promise<string[]> {
    const wanted = name?.trim();
    const department = await this.prisma.department.findFirst({
      where: wanted
        ? { businessId, enabled: true, name: { equals: wanted, mode: 'insensitive' } }
        : { businessId, enabled: true, isDefault: true },
      select: { members: { select: { userId: true } } },
    });
    return department?.members.map((m) => m.userId) ?? [];
  }

  private async maybeQualify(conversationId: string, trigger: 'AFTER_MESSAGES' | 'ON_HANDOVER' | 'ON_CLOSE'): Promise<void> {
    try {
      if (!(await this.qualification.isDue(conversationId, trigger))) return;
      const result = await this.qualification.qualify(conversationId);
      if (result.status === 'created' || result.status === 'updated') {
        this.logger.log(`Lead ${result.status} from ${conversationId}: ${result.score} (${result.label})`);
      }
    } catch (err: any) {
      this.logger.warn(`Lead qualification failed for ${conversationId}: ${err?.message ?? err}`);
    }
  }

  async triggerFlowForEvent(opts: {
    tenantId: string;
    businessId: string;
    contactId: string;
    conversationId?: string;
    trigger: 'CONTACT_CREATED' | 'LEAD_CREATED' | 'LEAD_STATUS_CHANGED' | 'LEAD_CLOSED';
    variables?: FlowVariables;
  }) {
    const flow = await this.prisma.chatbotFlow.findFirst({
      where: {
        tenantId: opts.tenantId,
        businessId: opts.businessId,
        trigger: opts.trigger,
        isActive: true,
      },
      orderBy: { createdAt: 'asc' },
    });
    if (!flow) return { triggered: false };

    const contact = await this.prisma.contact.findFirst({
      where: { id: opts.contactId, tenantId: opts.tenantId, businessId: opts.businessId },
    });
    if (!contact) throw new NotFoundException('Contact not found for flow trigger');

    const conversation = opts.conversationId
      ? await this.prisma.conversation.findFirst({
          where: {
            id: opts.conversationId,
            tenantId: opts.tenantId,
            businessId: opts.businessId,
            contactId: opts.contactId,
          },
        })
      : undefined;
    if (opts.conversationId && !conversation) return { triggered: false };

    return this.startTriggeredFlow(flow, contact, opts.variables ?? {}, conversation);
  }

  async triggerWebhookFlow(
    token: string,
    body: { contactId?: string; phone?: string; name?: string; variables?: Record<string, unknown> },
  ) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new NotFoundException('Webhook not found');
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('A JSON request body is required');
    }
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const flow = await this.prisma.chatbotFlow.findUnique({ where: { webhookTokenHash: tokenHash } });
    if (!flow || !flow.isActive || flow.trigger !== 'WEBHOOK') {
      throw new NotFoundException('Webhook not found');
    }

    const contactId = typeof body?.contactId === 'string' ? body.contactId.trim() : '';
    const raw = typeof body?.phone === 'string' ? body.phone.trim() : '';
    if (!contactId && !raw) {
      throw new BadRequestException('contactId or phone is required');
    }
    if (raw && !/^\+?[0-9][0-9\s().-]{4,30}$/.test(raw)) {
      throw new BadRequestException('phone must be a valid phone number');
    }
    // Whoever calls this webhook formats the number their own way, and the contact it has
    // to find or create is keyed on bare digits.
    const phone = normalizePhone(raw);

    let contact = contactId
      ? await this.prisma.contact.findFirst({
          where: { id: contactId, tenantId: flow.tenantId, businessId: flow.businessId },
        })
      : null;

    if (!contact && phone) {
      contact = await this.prisma.contact.upsert({
        where: { phone_businessId: { phone, businessId: flow.businessId } },
        create: {
          tenantId: flow.tenantId,
          businessId: flow.businessId,
          phone,
          name: typeof body.name === 'string' && body.name.trim()
            ? body.name.trim().slice(0, 120)
            : phone,
          source: 'WEBHOOK',
        },
        update: {},
      });
    }
    if (!contact) throw new NotFoundException('Contact not found for this flow');

    const variables: FlowVariables = {};
    if (body.variables && typeof body.variables === 'object' && !Array.isArray(body.variables)) {
      for (const [key, value] of Object.entries(body.variables).slice(0, 40)) {
        if (!/^[A-Za-z][A-Za-z0-9_]{0,49}$/.test(key) || key.startsWith('__')) continue;
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
          variables[key] = String(value).slice(0, 1000);
        }
      }
    }

    return this.startTriggeredFlow(flow, contact, variables);
  }

  private async startTriggeredFlow(
    flow: { id: string; tenantId: string; businessId: string; name: string },
    contact: { id: string; name: string; phone: string },
    variables: FlowVariables,
    existingConversation?: any,
  ) {
    let conversation = existingConversation ?? await this.prisma.conversation.findFirst({
      where: { tenantId: flow.tenantId, businessId: flow.businessId, contactId: contact.id },
      orderBy: { createdAt: 'desc' },
    });
    if (!conversation) {
      conversation = await this.prisma.conversation.create({
        data: {
          tenantId: flow.tenantId,
          businessId: flow.businessId,
          contactId: contact.id,
          isAiActive: await aiAnswersByDefault(this.prisma, flow.tenantId, flow.businessId),
          status: 'OPEN',
        },
      });
    } else if (conversation.status === 'CLOSED') {
      conversation = await this.prisma.conversation.update({
        where: { id: conversation.id },
        data: { status: 'OPEN' },
      });
    }
    if (conversation.activeFlowId) {
      throw new ConflictException('This contact already has an active flow');
    }

    const creds = await this.resolveWACreds(
      conversation.businessId,
      conversation.whatsappIntegrationId ?? null,
    );
    const initialVariables: FlowVariables = { ...variables, ...builtInVariables(contact) };
    await this.executeFlow(
      flow.tenantId,
      flow.businessId,
      conversation,
      contact,
      '',
      null,
      creds,
      flow.id,
      initialVariables,
    );
    return { triggered: true, flowId: flow.id, conversationId: conversation.id };
  }

  /** One dot path out of a JSON body, as a string. Undefined when it is not there. */
  private readPathFrom(text: string, path: string): string | undefined {
    let value: unknown;
    try { value = JSON.parse(text); } catch { return undefined; }
    for (const part of path.split('.')) {
      if (value === null || typeof value !== 'object') return undefined;
      value = (value as Record<string, unknown>)[part];
    }
    if (value === undefined || value === null) return undefined;
    return typeof value === 'string' ? value : JSON.stringify(value);
  }

  /**
   * Whether this flow exists to take an enquiry, which decides one Start default.
   *
   * Two signals: it files a lead, or it asks the customer questions. A flow that only
   * sends a message or offers a menu is navigation, and re-offering a menu to somebody
   * who already has an enquiry open is harmless; asking them their name again is not.
   */
  private flowTakesAnEnquiry(nodes: unknown): boolean {
    const list = Array.isArray(nodes) ? nodes as any[] : [];
    return list.some((n) =>
      n?.type === 'create_lead' || n?.type === 'qualify_lead' || n?.type === 'question',
    );
  }

  /** The Start step's own settings, read off the saved canvas. */
  private startSettings(nodes: unknown): {
    rerun?: string; rerunAfterMinutes?: number; resumeWithinMinutes?: number;
    skipWithOpenLead?: boolean;
  } {
    const list  = Array.isArray(nodes) ? nodes as any[] : [];
    const start = list.find((n) => n?.type === 'start');
    return (start?.data ?? {}) as {
      rerun?: string; rerunAfterMinutes?: number; resumeWithinMinutes?: number;
      skipWithOpenLead?: boolean;
    };
  }

  /**
   * Whether this contact may set this flow running again.
   *
   * "always" is the old behaviour and still the default, because a flow that greets
   * every inbound message is the common case. "once" suits onboarding. "after" is for an
   * enquiry bot: a gap of silence counts as a fresh enquiry and anything sooner is the
   * same one still going, so a customer coming back a week later starts over and one
   * sending four messages in a row does not.
   */
  private async canStartAgain(
    flowId: string,
    nodes: unknown,
    contactId: string,
    businessId: string,
  ): Promise<boolean> {
    const { rerun, rerunAfterMinutes, skipWithOpenLead } = this.startSettings(nodes);

    // Somebody whose enquiry is already open is not a stranger, and a flow that collects
    // a name and a city has nothing to ask them. Re-running it reads as a bot that has
    // forgotten the conversation it had yesterday — which is exactly what it did.
    //
    // Unset means on for any flow that takes an enquiry: that is the behaviour everybody
    // expects, and flows built before this setting existed never got the chance to tick
    // it. A flow that genuinely wants to re-run on open enquiries sets it to false.
    if (skipWithOpenLead ?? this.flowTakesAnEnquiry(nodes)) {
      const open = await this.prisma.lead.findFirst({
        where:  { contactId, businessId, stage: { outcome: 'OPEN' } },
        select: { id: true },
      });
      if (open) {
        this.logger.log(`Flow ${flowId} skipped for ${contactId}: they already have an open enquiry`);
        return false;
      }
    }

    if ((rerun ?? 'always') === 'always') return true;

    const last = await this.prisma.flowRun.findFirst({
      where:   { flowId, contactId },
      orderBy: { startedAt: 'desc' },
      select:  { startedAt: true, endedAt: true, updatedAt: true },
    });
    if (!last) return true;
    if (rerun === 'once') return false;

    const gapMs      = Math.max(1, rerunAfterMinutes ?? 1440) * 60_000;
    const quietSince = (last.endedAt ?? last.updatedAt ?? last.startedAt).getTime();
    return Date.now() - quietSince >= gapMs;
  }

  /**
   * Whether a part-finished run has sat too long to be worth continuing.
   *
   * Measured from the last thing that actually happened in the run, not from the
   * conversation, because the message being handled right now has already been saved and
   * would make every conversation look fresh.
   */
  private async resumeHasExpired(flowId: string, conversationId: string): Promise<boolean> {
    const flow = await this.prisma.chatbotFlow.findUnique({
      where: { id: flowId }, select: { nodes: true },
    });
    const minutes = this.startSettings(flow?.nodes).resumeWithinMinutes ?? DEFAULT_RESUME_MINUTES;
    if (minutes <= 0) return false;

    const run = await this.prisma.flowRun.findFirst({
      where:   { conversationId, flowId, status: 'IN_PROGRESS' },
      orderBy: { startedAt: 'desc' },
      select:  { updatedAt: true },
    });

    // Conversations that were already mid-flow before runs were recorded have no row to
    // read, so fall back to when the flow last said anything.
    const lastActivity = run?.updatedAt ?? (await this.prisma.message.findFirst({
      where:   { conversationId, direction: 'OUTBOUND', isNote: false },
      orderBy: { createdAt: 'desc' },
      select:  { createdAt: true },
    }))?.createdAt;
    if (!lastActivity) return false;

    return Date.now() - lastActivity.getTime() > minutes * 60_000;
  }

  /**
   * Close a run the customer stopped answering.
   *
   * Ended at its last activity rather than now, because that is when they actually went
   * quiet — and the "run again after a gap" clock is measured from it.
   */
  private async abandonRun(flowId: string, conversationId: string): Promise<void> {
    const run = await this.prisma.flowRun.findFirst({
      where:   { conversationId, flowId, status: 'IN_PROGRESS' },
      orderBy: { startedAt: 'desc' },
      select:  { id: true, updatedAt: true },
    });
    if (!run) return;
    await this.prisma.flowRun.update({
      where: { id: run.id },
      data:  { status: 'ABANDONED', endedAt: run.updatedAt },
    }).catch((err: any) => this.logger.error(`Could not close abandoned run ${run.id}: ${err?.message ?? err}`));
  }

  /** What the customer answered and where they got to, kept against this run. */
  private async recordRun(
    runId:  string,
    doc:    ReturnType<typeof toFlowDocument>,
    result: Awaited<ReturnType<typeof runFlowStep>>,
    path:   any[],
  ): Promise<void> {
    const labelOf = (id?: string | null) =>
      ((doc.nodes.find((n) => n.id === id)?.data ?? {}) as { label?: string }).label?.trim() || null;

    const next = [...path];
    if (result.menuChoice) {
      next.push({ nodeId: result.menuChoice.nodeId, label: result.menuChoice.nodeLabel, chose: result.menuChoice.label });
    }
    for (const action of result.actions) {
      if (action.effect?.summary) {
        next.push({ nodeId: action.nodeId, label: labelOf(action.nodeId), chose: action.effect.summary });
      }
    }

    const finished = result.status !== 'awaiting_input';
    await this.prisma.flowRun.update({
      where: { id: runId },
      data: {
        variables:     result.variables as any,
        path:          next as any,
        lastNodeId:    result.stoppedAtNodeId,
        lastNodeLabel: labelOf(result.stoppedAtNodeId),
        ...(finished ? { status: result.handoff ? 'HANDOFF' : 'COMPLETED', endedAt: new Date() } : {}),
      },
    }).catch((err: any) => this.logger.error(`Could not record flow run ${runId}: ${err?.message ?? err}`));
  }

  // ── Chatbot flow execution ──────────────────────────────────────────────────

  private async executeFlow(
    tenantId:          string,
    businessId:        string,
    conversation:      any,
    contact:           any,
    inboundText:       string,
    inboundReplyId:    string | null,
    creds:             WACreds | null,
    forcedFlowId?:     string,
    initialVariables:  FlowVariables = {},
  ): Promise<boolean> {
    if (!creds && !forcedFlowId) return false;

    let flowId: string | null = forcedFlowId ?? (conversation as any).activeFlowId ?? null;
    let fromNodeId: string | undefined = (conversation as any).activeNodeId ?? undefined;
    let vars: FlowVariables = ((conversation as any).flowVars as FlowVariables | null) ?? {};
    let isResuming = !forcedFlowId && Boolean(flowId && fromNodeId);

    // A half-answered flow was picked up from wherever it stopped, however long ago that
    // was — so someone who gave up on a form on Monday and said "hi" the next Saturday
    // was handed question four of a conversation they had forgotten. Past the window the
    // flow allows, the run is closed and this message starts it over.
    if (isResuming && await this.resumeHasExpired(flowId!, conversation.id)) {
      await this.abandonRun(flowId!, conversation.id);
      await this.prisma.conversation.update({
        where: { id: conversation.id },
        data:  { activeFlowId: null, activeNodeId: null, flowVars: Prisma.JsonNull },
      });
      this.logger.log(`Flow ${flowId} had gone stale on conversation ${conversation.id} — starting over`);
      flowId = null; fromNodeId = undefined; vars = {}; isResuming = false;
    }

    if (!isResuming) {
      if (forcedFlowId) {
        fromNodeId = undefined;
        vars = initialVariables;
      } else {
        if (!inboundText) return false;
        const normalised = inboundText.toLowerCase().trim();
        const tokens = normalised.split(/[^a-z0-9]+/).filter(Boolean);

        const activeFlows = await this.prisma.chatbotFlow.findMany({
          where:  { tenantId, businessId, isActive: true },
          select: { id: true, trigger: true, keywords: true, nodes: true, edges: true },
        });

        // Someone sending three messages in a row must not restart the greeting three
        // times, and the same person enquiring again next week must get the flow afresh.
        // Which of those this flow wants is set on its Start step.
        const candidates: typeof activeFlows = [];
        for (const f of activeFlows) {
          if (await this.canStartAgain(f.id, f.nodes, contact.id, businessId)) candidates.push(f);
        }

        // Priority 1: KEYWORD
        let matched: typeof activeFlows[0] | undefined = candidates.find(
          (f) => f.trigger === 'KEYWORD' &&
            (f.keywords as string[]).some((kw: string) => {
              const k = kw.toLowerCase().trim();
              if (!k) return false;
              if (normalised === k) return true;
              if (k.includes(' ')) return normalised.includes(k);
              return tokens.includes(k);
            }),
        );

        // Priority 2: FIRST_MESSAGE
        if (!matched) {
          const firstMsgFlow = candidates.find((f) => f.trigger === 'FIRST_MESSAGE');
          if (firstMsgFlow) {
            const msgCount = await this.prisma.message.count({ where: { conversationId: conversation.id } });
            if (msgCount <= 1) matched = firstMsgFlow;
          }
        }

        // Priority 3: INBOUND catch-all
        if (!matched) matched = candidates.find((f) => f.trigger === 'INBOUND');
        if (!matched) return false;

        flowId     = matched.id;
        fromNodeId = undefined;
        // The customer's own details, which a keyword-started flow never got.
        //
        // Only an event-triggered flow seeded these, so every flow started by a keyword
        // or an inbound message rendered {{contactName}} as nothing at all — the client's
        // own greeting went out as "Hello , Whats your NEET Score?" to every customer.
        vars       = builtInVariables(contact);
      }
    }

    const flow = await this.prisma.chatbotFlow.findFirst({
      where: { id: flowId!, tenantId },
    });
    if (!flow) {
      await this.prisma.conversation.update({
        where: { id: conversation.id },
        data:  { activeFlowId: null, activeNodeId: null, flowVars: Prisma.JsonNull },
      });
      return false;
    }

    const doc    = toFlowDocument(flow.nodes, flow.edges);

    // One row per journey through the flow, and the only place a customer's answers
    // survive: the conversation columns cannot keep them, because activeNodeId is
    // overwritten at every step and flowVars is cleared the moment the flow ends.
    // Nothing had ever written one, which is why Export responses had nothing in it.
    const openRun = isResuming
      ? await this.prisma.flowRun.findFirst({
          where:   { conversationId: conversation.id, flowId: flow.id, status: 'IN_PROGRESS' },
          orderBy: { startedAt: 'desc' },
          select:  { id: true, path: true },
        })
      : null;
    const runId = openRun?.id ?? (await this.prisma.flowRun.create({
      data: {
        tenantId, businessId,
        contactId:      contact.id,
        conversationId: conversation.id,
        flowId:         flow.id,
        flowName:       flow.name,
        variables:      vars as any,
      },
      select: { id: true },
    })).id;

    const result = await runFlowStep(doc, {
      fromNodeId,
      input:     isResuming ? (inboundText ?? '') : undefined,
      replyId:   inboundReplyId,
      variables: vars,
      executors: {
        /**
         * The API Call step, which until now called nothing.
         *
         * The node has had a method, a URL, headers, a body and a variable to save the
         * answer under since it was written, and the engine asked for an executor that was
         * never supplied — so the step rendered on the canvas, validated, published, and
         * did absolutely nothing at runtime. A flow built around it looked correct and
         * silently skipped its one integration.
         */
        callApi: async (node, nodeVars) => {
          const render = (t?: string) =>
            (t ?? '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, k) => nodeVars[k] ?? '');

          const url = render(node.url).trim();
          if (!url) throw new Error('no URL is set on this step');
          // The URL comes from whoever built the flow and the call is made by this server,
          // so a flow could otherwise be pointed at the cloud metadata service or at this
          // API on loopback.
          assertOutboundUrl(url);

          const method = (node.method ?? 'GET').toUpperCase();
          const headers: Record<string, string> = {};
          for (const h of node.headers ?? []) {
            const key = h?.key?.trim();
            if (key) headers[key] = render(h.value);
          }

          const body = render(node.body).trim();
          const sendsBody = method !== 'GET' && method !== 'HEAD' && body.length > 0;
          if (sendsBody && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
            headers['Content-Type'] = 'application/json';
          }

          // A step that hangs holds up the whole conversation, so it is given a clock.
          const seconds = Math.min(30, Math.max(1, node.timeout ?? 15));
          const abort = AbortSignal.timeout(seconds * 1000);

          const res = await fetch(url, {
            method,
            headers,
            ...(sendsBody ? { body } : {}),
            signal: abort,
          });
          const text = await res.text();
          if (!res.ok) {
            throw new Error(`${res.status} from ${new URL(url).host}: ${text.slice(0, 120)}`);
          }

          // How much of the answer to keep. Default is all of it, under the API's own
          // key names — a response of {"token":"CB-1","status":"queued"} gives the steps
          // below {{token}} and {{status}} with nobody having named either by hand.
          const mode = node.capture ?? (node.pick?.trim() ? 'one' : 'all');

          if (mode === 'one') {
            const path = node.pick?.trim();
            if (!path) return text.trim().slice(0, 2000);
            const value = this.readPathFrom(text, path);
            if (value === undefined) throw new Error(`the response has no "${path}" in it`);
            return value;
          }

          let parsed: unknown;
          try { parsed = JSON.parse(text); }
          catch {
            // A plain-text answer has no fields to spread, so it is kept whole under the
            // step's own name rather than thrown away.
            if (node.saveAs?.trim()) return text.trim().slice(0, 2000);
            throw new Error('the response was not JSON, so there are no fields to keep');
          }

          const leaves = flattenJson(parsed);
          const wanted = mode === 'some'
            ? new Set((node.fields ?? []).map((f) => f.trim()).filter(Boolean))
            : null;

          const out: Record<string, string> = {};
          for (const leaf of leaves) {
            if (wanted && !wanted.has(leaf.path)) continue;
            const name = variableNameFor(leaf.path, node.saveAs);
            if (name) out[name] = leaf.value.slice(0, 2000);
          }
          return out;
        },

        callAi: async (node, nodeVars) => {
          const prompt = node.prompt ?? 'Answer the customer message helpfully.';
          const budget = await aiTokenBudget(this.prisma, conversation.tenantId, conversation.id);
          if (!budget.allowed) {
            this.logger.warn(`Flow AI step skipped — ${budget.reason} flow=${flow.id}`);
            return '';
          }
          return this.callAi(prompt, nodeVars, node.model, node.temperature, {
            tenantId:       conversation.tenantId,
            businessId:     conversation.businessId,
            conversationId: conversation.id,
            flowId:         flow.id,
            purpose:        'FLOW_AI',
          });
        },

        // Graded here rather than after the run, so the score is in the variables by the
        // time a condition node downstream asks about it. `force` because the author put
        // the node there deliberately — the usual every-N-messages throttle would make a
        // flow silently skip its own step.
        qualifyLead: async () => {
          const graded = await this.qualification.qualify(conversation.id, { force: true });
          return graded.score != null && graded.label
            ? { score: graded.score, label: graded.label }
            : null;
        },

        // Scoring, tagging and moving a lead all need a lead to exist, and nothing in a
        // flow could ever make one — so a chatbot that collected a name, a stream and a
        // city left all of it in the thread and the pipeline stayed empty.
        createLead: async (node, nodeVars) => {
          const render = (t?: string) =>
            (t ?? '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, k) => nodeVars[k] ?? '').trim();

          if (node.skipIfOpen) {
            const open = await this.prisma.lead.findFirst({
              where:  { contactId: contact.id, businessId: conversation.businessId, stage: { outcome: 'OPEN' } },
              select: { id: true },
            });
            if (open) return 'They already had an open enquiry, so none was opened';
          }

          // A lead has to sit in a stage, and stages belong to the workspace rather than
          // to one of its numbers.
          const stage = node.stageName?.trim()
            ? await this.prisma.pipelineStage.findFirst({
                where:  { tenantId: conversation.tenantId, name: { equals: node.stageName.trim(), mode: 'insensitive' } },
                select: { id: true, name: true },
              })
            : await this.prisma.pipelineStage.findFirst({
                where:   { tenantId: conversation.tenantId, enabled: true },
                orderBy: [{ isDefault: 'desc' }, { order: 'asc' }],
                select:  { id: true, name: true },
              });
          if (!stage) {
            this.logger.warn(`Flow ${flow.id} wanted to open an enquiry but this workspace has no pipeline stage`);
            return 'This workspace has no pipeline stage yet, so no enquiry was opened';
          }

          // Everything the flow asked for, written onto the enquiry itself.
          //
          // The answers were being kept only in the run's variables, which the leads
          // screen does not read and an export does not include — so a flow could ask a
          // customer four questions and the enquiry that came out of it carried a title
          // and nothing else. Whoever picks the lead up needs the answers.
          const notes = Object.entries(nodeVars)
            .filter(([k, v]) =>
              // Anything the engine keeps for itself is prefixed, and "Menu attempts: 0"
              // on somebody's enquiry is noise the person reading it has to look past.
              !k.startsWith('__') &&
              !RUNTIME_VARS.has(k) && v !== undefined && v !== null && String(v).trim() !== '',
            )
            .map(([k, v]) => `${labelForVariable(k)}: ${String(v).trim()}`)
            .join('\n');

          const lead = await this.prisma.lead.create({
            data: {
              tenantId:    conversation.tenantId,
              businessId:  conversation.businessId,
              contactId:   contact.id,
              stageId:     stage.id,
              title:       render(node.title) || `${contact.name || contact.phone} — ${flow.name}`,
              qualifiedBy: 'CHATBOT',
              ...(notes ? { notes } : {}),
            },
            select: { id: true },
          });
          // Left in the variables so a later step can refer to the enquiry it just opened.
          nodeVars.leadId = lead.id;
          recordAudit(this.prisma, { tenantId: conversation.tenantId }, {
            action: 'CREATE', resource: 'lead', resourceId: lead.id, metadata: { by: 'CHATBOT', flow: flow.name },
          });
          return `Opened an enquiry in ${stage.name}`;
        },

        tagContact: async (node) => {
          const names = (node.tags ?? []).map((t) => t.trim()).filter(Boolean);
          if (!names.length) return;

          if (node.action === 'remove') {
            await this.prisma.contactTag.deleteMany({
              where: { contactId: contact.id, tag: { name: { in: names } } },
            });
            return;
          }

          // Labels are a closed set kept on the Labels screen, so a flow applies them and
          // never invents them. A flow that names one which has since been renamed or
          // deleted would otherwise quietly recreate it on every inbound message, and
          // nobody would connect the growing list to a chatbot running in the background.
          const existing = await this.prisma.tag.findMany({
            where:  { businessId: conversation.businessId },
            select: { id: true, name: true },
          });
          const byName = new Map(existing.map((t) => [t.name.trim().toLowerCase(), t]));

          for (const name of names) {
            const tag = byName.get(name.trim().toLowerCase());
            if (!tag) {
              this.logger.warn(
                `Flow tried to apply label "${name}", which does not exist in this department — skipped`,
              );
              continue;
            }
            await this.prisma.contactTag.upsert({
              where:  { contactId_tagId: { contactId: contact.id, tagId: tag.id } },
              create: { contactId: contact.id, tagId: tag.id },
              update: {},
            });
          }
        },

        setLeadStage: async (node) => {
          const name = node.stageName?.trim();
          if (!name) return;
          // Stages belong to the workspace, not to one of its numbers — PipelineStage
          // has no businessId at all. Asking for one made Prisma reject the query, and
          // the engine's catch around this executor swallowed it, so a "move to stage"
          // step in a flow has always done nothing at all and said nothing about it.
          const stage = await this.prisma.pipelineStage.findFirst({
            where:  { tenantId: conversation.tenantId, name: { equals: name, mode: 'insensitive' } },
            select: { id: true },
          });
          if (!stage) {
            this.logger.warn(`Flow stage "${name}" does not exist in business ${conversation.businessId}`);
            return;
          }
          const lead = await this.prisma.lead.findFirst({
            where:   { contactId: contact.id, businessId: conversation.businessId },
            orderBy: { createdAt: 'desc' },
            select:  { id: true },
          });
          if (!lead) return;
          await this.prisma.lead.update({ where: { id: lead.id }, data: { stageId: stage.id } });
        },

        notifyTeam: async (node, nodeVars) => {
          const who = contact.name || contact.phone;
          const render = (t?: string) =>
            (t ?? '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, k) => nodeVars[k] ?? '');

          let recipients: { roles: typeof MANAGER_ROLES } | { userIds: string[] };
          if (node.target === 'managers') {
            recipients = { roles: MANAGER_ROLES };
          } else {
            const userIds = node.target === 'department'
              ? await this.departmentMemberIds(conversation.businessId, node.departmentName)
              : conversation.assignedToId ? [conversation.assignedToId] : [];
            // Nobody to tell is not an error, but it is not a notification either.
            if (userIds.length === 0) return;
            recipients = { userIds };
          }

          await this.notifications.notify({
            tenantId:   conversation.tenantId,
            businessId: conversation.businessId,
            recipients,
            type:       'SYSTEM',
            title:      render(node.title) || `${who} needs attention`,
            body:       render(node.body) || null,
            href:       `/inbox?c=${conversation.id}`,
            data:       { conversationId: conversation.id, flowId: flow.id },
          });
        },

        checkAnswer: (ask) =>
          this.checkAnswerWithAi(ask, {
            tenantId:       conversation.tenantId,
            businessId:     conversation.businessId,
            conversationId: conversation.id,
            flowId:         flow.id,
          }),
      },
    });

    // Send every outbound action to the customer and keep a copy in the thread.
    let sentCount = 0;
    for (const action of result.actions) {
      if (action.type === 'typing' || action.type === 'delay') {
        const seconds = Math.min(30, Math.max(0, Number(action.seconds) || 0));
        if (seconds > 0) await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
        continue;
      }
      if (creds && action.type === 'menu' && action.menu) {
        try {
          const sent = await this.sendInteractive(creds, contact.phone, action.menu.interactive);
          await this.persistBotMessage(conversation, {
            type: 'INTERACTIVE', content: action.menu.text, waMessageId: sent?.messages?.[0]?.id ?? null,
            metadata: { interactive: action.menu.interactive, flowId: flow.id },
          });
          sentCount += 1;
        } catch (err: any) {
          this.logger.warn(`Flow ${flow.id} menu send failed, falling back to text: ${err?.message ?? err}`);
          try {
            const sent = await this.sendText(creds, contact.phone, action.menu.text);
            await this.persistBotMessage(conversation, {
              type: 'TEXT', content: action.menu.text, waMessageId: sent?.messages?.[0]?.id ?? null,
              metadata: { flowId: flow.id },
            });
            sentCount += 1;
          } catch (err2: any) {
            this.logger.error(`Flow ${flow.id} could not send its menu at all: ${err2?.message ?? err2}`);
          }
        }
        continue;
      }
      if (creds && action.type === 'message' && action.media?.url) {
        try {
          const sent = await this.sendMedia(creds, contact.phone, action.media.kind, action.media.url, action.text);
          await this.persistBotMessage(conversation, {
            type: action.media.kind.toUpperCase(),
            content: action.text || null,
            mediaUrl: action.media.url,
            waMessageId: sent?.messages?.[0]?.id ?? null,
            metadata: { flowId: flow.id },
          });
          sentCount += 1;
        } catch (err: any) {
          this.logger.error(
            `Flow ${flow.id} failed to send media from node ${action.nodeId}: ${err?.message ?? err}`,
          );
          if (action.text) {
            try {
              const sent = await this.sendText(creds, contact.phone, action.text);
              await this.persistBotMessage(conversation, {
                type: 'TEXT', content: action.text, waMessageId: sent?.messages?.[0]?.id ?? null,
                metadata: { flowId: flow.id },
              });
              sentCount += 1;
            } catch (err2: any) {
              this.logger.error(`Flow ${flow.id} failed to send the caption too: ${err2?.message ?? err2}`);
            }
          }
        }
        continue;
      }
      if (creds && (action.type === 'message' || action.type === 'ai') && action.text) {
        try {
          const sent = await this.sendText(creds, contact.phone, action.text);
          await this.persistBotMessage(conversation, {
            type: 'TEXT', content: action.text, waMessageId: sent?.messages?.[0]?.id ?? null,
            metadata: { flowId: flow.id },
          });
          sentCount += 1;
        } catch (err: any) {
          // Swallowed until now, which is how a flow came to "match but send nothing"
          // and hand the conversation to the AI with no trace of why.
          this.logger.error(
            `Flow ${flow.id} failed to send from node ${action.nodeId}: ${err?.message ?? err}`,
          );
        }
      }
    }

    await this.recordRun(runId, doc, result, Array.isArray(openRun?.path) ? openRun.path as any[] : []);

    // Persist / clear session state.
    if (creds && result.status === 'awaiting_input' && result.awaitingQuestionId) {
      await this.prisma.conversation.update({
        where: { id: conversation.id },
        data:  {
          activeFlowId: flow.id,
          activeNodeId: result.awaitingQuestionId,
          flowVars:     result.variables as any,
        },
      });
      return true;
    }

    await this.prisma.conversation.update({
      where: { id: conversation.id },
      data:  { activeFlowId: null, activeNodeId: null, flowVars: Prisma.JsonNull },
    });

    // Handoff: the node's own department, team or note decides where it goes. These were
    // collected by the builder and then ignored; the handover service honours them.
    if (result.handoff) {
      const target = result.actions.find((a) => a.type === 'handoff')?.handoff;
      await this.handover.request({
        conversationId: conversation.id,
        reason:         'FLOW_NODE',
        note:           target?.note ?? null,
        departmentName: target?.department ?? target?.team ?? target?.queue ?? null,
      }).catch((err: any) => this.logger.error(`Flow handover failed for ${conversation.id}: ${err?.message ?? err}`));
      void this.events.conversationUpdated(conversation.id);
      void this.maybeQualify(conversation.id, 'ON_HANDOVER');
      return true;
    }

    if (sentCount === 0) {
      this.logger.warn(`Flow ${flow.id} matched but sent nothing — falling through to AI`);
      return false;
    }
    return true;
  }

  // ── AI auto-reply ───────────────────────────────────────────────────────────

  private async searchKnowledgeBase(businessId: string, query: string): Promise<string> {
    if (!query.trim()) return '';
    try {
      const trimmed = query.trim();
      const isShortQuery = trimmed.split(/\s+/).length <= 3;
      const keywords = keywordsOf(trimmed);

      // A document with no text cannot answer anything, and taking only three means an
      // empty one keeps a real one out. Older uploads were stored with `content = NULL`
      // and `isIndexed = true`, so this workspace's three usable documents were being
      // crowded out by four blank PDFs and the AI answered from the prompt alone.
      const readable = { businessId, isIndexed: true, content: { not: null } } as const;

      // For short/greeting messages ("Hi", "Hello", "test") there's nothing to ILIKE-match,
      // so we load all indexed docs to give the AI business context regardless.
      // For longer messages we try a content match first, then fall back to all docs.
      // The old filter was `content contains <the whole sentence>`, which is true of
      // almost nothing: nobody's brochure contains the string "Hello, mujhe AACCC ka
      // eligibility jaanna hai". So it never hit, always fell through to the same three
      // documents, and the filter was doing nothing but cost. The documents are picked up
      // whole and the matching happens on passages below, where it can actually work.
      const docs = await this.prisma.knowledgeDoc.findMany({
        where:  readable,
        take:   3,
        select: { name: true, content: true, metadata: true },
      });

      this.logger.log(`KB search businessId=${businessId} query="${trimmed.slice(0, 40)}" found=${docs.length} docs isShort=${isShortQuery}`);

      if (!docs.length) return '';

      const snippets: string[] = [];
      const faqHits: { score: number; text: string }[] = [];

      for (const doc of docs) {
        const content = doc.content ?? '';

        // A question somebody wrote and checked beats a passage the model has to read, so
        // the FAQs are gathered across every document and the best go in first.
        const meta = doc.metadata as {
          faqs?: { question: string; answer: string; off?: boolean }[];
        } | null;
        for (const faq of meta?.faqs ?? []) {
          // Switched off in the editor means kept for its author and never used with a
          // customer — including as context the model answers from.
          if (faq.off || !faq.answer?.trim()) continue;
          const score = faqScore(faq.question, trimmed);
          if (score >= 0.4) faqHits.push({ score, text: `Q: ${faq.question}\nA: ${faq.answer}` });
        }

        if (!content) continue;

        if (isShortQuery || keywords.length === 0) {
          // "Hi" has nothing to search for, so the opening of each document is the best
          // available answer to "what is this business about".
          snippets.push(`[${doc.name}]\n${content.slice(0, 900)}`);
          continue;
        }

        // The part of the document that mentions what was asked about, rather than its
        // cover page. On a 148,000-character brochure those are never the same thing.
        const passages = relevantPassages(content, trimmed, { windowChars: 900, limit: 2 });
        if (passages.length) {
          for (const p of passages) snippets.push(`[${doc.name}]\n${p.text}`);
        } else {
          snippets.push(`[${doc.name}]\n${content.slice(0, 600)}`);
        }
      }

      faqHits.sort((a, b) => b.score - a.score);
      const best = faqHits.slice(0, 3).map((f) => f.text);

      this.logger.log(
        `KB context: ${best.length} FAQ(s), ${snippets.length} passage(s) for "${trimmed.slice(0, 40)}"`,
      );
      return [...best, ...snippets].join('\n\n');
    } catch {
      return '';
    }
  }

  private async handleAutoReply(
    cfg:          Awaited<ReturnType<typeof this.resolveAutoReplyConfig>>,
    conversation: any,
    contact:      any,
    creds:        WACreds,
  ): Promise<void> {
    // Two things were wrong with this read. Ordering ascending and taking twenty gave the
    // assistant the twenty *oldest* messages in the thread, forever — so past message
    // twenty it could no longer see the question it was being asked. And there was no
    // window at all, so a customer returning days later was answered in the context of
    // whatever they had been discussing before.
    const memoryMinutes = cfg.aiMemoryMinutes ?? DEFAULT_AI_MEMORY_MINUTES;
    const since = memoryMinutes > 0 ? new Date(Date.now() - memoryMinutes * 60_000) : null;
    const messages = (await this.prisma.message.findMany({
      where:   {
        conversationId: conversation.id,
        isNote: false,
        ...(since ? { createdAt: { gte: since } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take:    AI_HISTORY_LIMIT,
    })).reverse();

    const history = messages
      .filter((m: any) => m.content?.trim())
      .map((m: any) => ({
        role:    (m.direction === 'INBOUND' ? 'user' : 'assistant') as 'user' | 'assistant',
        content: (m.content ?? '') as string,
      }));

    if (!history.length) return;

    const priorOutbound = await this.prisma.message.count({
      where: { conversationId: conversation.id, direction: 'OUTBOUND', isNote: false },
    });
    const isFirstReply = priorOutbound === 0;

    // ── First reply: always send the KB FAQ menu instead of an AI response ──────
    if (isFirstReply) {
      const faqs = await this.getKnowledgeBaseFaqs(conversation.businessId);
      if (faqs.length > 0) {
        this.logger.log(`AutoReply first-reply FAQ menu: ${faqs.length} FAQs conv=${conversation.id}`);
        const greeting = this.buildFaqGreeting(cfg.businessName, faqs);
        await this.sendAndPersistReply(greeting, conversation, contact, creds);
        return;
      }
      // No FAQs in KB → fall through to AI with context
    }

    // ── Subsequent replies (or first reply with no FAQs): AI with KB context ────
    const lastUserMsg = [...history].reverse().find(m => m.role === 'user')?.content ?? '';
    const kbContext   = await this.searchKnowledgeBase(conversation.businessId, lastUserMsg);

    const basePrompt  = buildSystemPromptSimple({
      aiSystemPrompt: cfg.aiSystemPrompt,
      aiPersonality:  cfg.aiPersonality,
      aiInstructions: cfg.aiInstructions,
      businessName:   cfg.businessName,
      isFirstReply,
    });
    const systemPrompt = kbContext
      ? `${basePrompt}\n\n# KNOWLEDGE BASE\nUse the following information to answer the customer. Only use facts from this section — do not invent details.\n\n${kbContext}`
      : basePrompt;

    const reply = await this.generateReply(
      history,
      systemPrompt,
      cfg.aiModel ?? undefined,
      cfg.aiTemperature ?? undefined,
      cfg.aiMaxTokens ?? undefined,
      {
        tenantId:       conversation.tenantId,
        businessId:     conversation.businessId,
        conversationId: conversation.id,
        purpose:        'AUTO_REPLY',
      },
    );
    if (!reply?.trim()) return;

    await this.sendAndPersistReply(reply, conversation, contact, creds);
  }

  private async sendAndPersistReply(
    text:         string,
    conversation: any,
    contact:      any,
    creds:        WACreds,
  ): Promise<void> {
    let waMessageId: string | null = null;
    try {
      const sent = await this.sendText(creds, contact.phone, text);
      waMessageId = sent?.messages?.[0]?.id ?? null;
    } catch (err) {
      this.logger.error(`Failed to send reply to ${contact.phone}`, err);
      return;
    }

    await this.persistBotMessage(conversation, { type: 'TEXT', content: text, waMessageId });
  }

  /** Saves an automated outbound (AI or flow) into the thread and pushes it to agents. */
  private async persistBotMessage(
    conversation: { id: string; tenantId: string; businessId: string },
    msg: {
      type: 'TEXT' | 'INTERACTIVE' | 'IMAGE' | 'VIDEO' | 'AUDIO' | 'DOCUMENT';
      content: string | null;
      mediaUrl?: string | null;
      waMessageId: string | null;
      metadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    const saved = await this.prisma.message.create({
      data: {
        tenantId:       conversation.tenantId,
        businessId:     conversation.businessId,
        conversationId: conversation.id,
        direction:      'OUTBOUND',
        status:         'SENT',
        type:           msg.type,
        content:        msg.content,
        mediaUrl:       msg.mediaUrl ?? null,
        waMessageId:    msg.waMessageId,
        metadata:       msg.metadata as any,
        isAiGenerated:  true,
        isNote:         false,
      },
    });
    await this.prisma.conversation.update({
      where: { id: conversation.id },
      data:  { lastMessageAt: new Date(), lastMessagePreview: msg.content.slice(0, 100) },
    });
    void this.events.messageNew(saved.id);
  }

  private async getKnowledgeBaseFaqs(businessId: string): Promise<{ question: string; answer: string }[]> {
    try {
      const docs = await this.prisma.knowledgeDoc.findMany({
        where:  { businessId, isIndexed: true },
        take:   5,
        select: { metadata: true },
      });
      const faqs: { question: string; answer: string }[] = [];
      for (const doc of docs) {
        const meta = doc.metadata as { faqs?: { question: string; answer: string; off?: boolean }[] } | null;
        if (meta?.faqs?.length) faqs.push(...meta.faqs.filter((f) => !f.off));
      }
      return faqs.slice(0, 8); // max 8 to keep message readable
    } catch {
      return [];
    }
  }

  private buildFaqGreeting(businessName: string | null, faqs: { question: string; answer: string }[]): string {
    const name = businessName ?? 'us';
    const nums = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣'];
    const lines = faqs.map((f, i) => `${nums[i] ?? `${i + 1}.`} ${f.question}`).join('\n');
    return `Hello! 👋 Welcome to ${name}.\n\nHere are some topics I can help you with:\n\n${lines}\n\nReply with a number or type your question!`;
  }

  // ── Config resolution ───────────────────────────────────────────────────────

  private async resolveAutoReplyConfig(tenantId: string, businessId: string) {
    const [business, tenant] = await Promise.all([
      this.prisma.business.findUnique({
        where:  { id: businessId },
        select: {
          aiEnabled: true, autoReply: true, autoReplyDelay: true,
          aiModel: true, aiPersonality: true, aiSystemPrompt: true,
          aiInstructions: true, aiTemperature: true, aiMaxTokens: true, name: true,
          aiMemoryMinutes: true,
          aiTrigger: true, aiTriggerKeywords: true, aiOffHoursOnly: true,
        },
      }),
      this.prisma.tenantSettings.findUnique({
        where:  { tenantId },
        select: { aiEnabled: true, autoReply: true, autoReplyDelay: true, aiModel: true, aiPersonality: true },
      }),
    ]);

    const aiEnabled  = Boolean((business as any)?.aiEnabled  || (tenant as any)?.aiEnabled);
    const autoReply  = Boolean((business as any)?.autoReply  || (tenant as any)?.autoReply);

    return {
      aiEnabled,
      autoReply,
      aiTrigger:         (business as any)?.aiTrigger ?? 'INBOUND',
      aiTriggerKeywords: ((business as any)?.aiTriggerKeywords ?? []) as string[],
      aiOffHoursOnly:    Boolean((business as any)?.aiOffHoursOnly),
      autoReplyDelay: (business as any)?.autoReplyDelay ?? (tenant as any)?.autoReplyDelay ?? 0,
      aiModel:        (tenant as any)?.aiModel        || (business as any)?.aiModel,
      aiPersonality:  (tenant as any)?.aiPersonality  || (business as any)?.aiPersonality,
      aiSystemPrompt: (business as any)?.aiSystemPrompt ?? null,
      aiInstructions: (business as any)?.aiInstructions ?? null,
      aiTemperature:  (business as any)?.aiTemperature  ?? null,
      aiMaxTokens:    (business as any)?.aiMaxTokens    ?? null,
      aiMemoryMinutes: (business as any)?.aiMemoryMinutes ?? null,
      businessName:   (business as any)?.name ?? null,
    };
  }

  // ── WhatsApp credential resolution ─────────────────────────────────────────

  private async resolveWACreds(businessId: string, integrationId: string | null): Promise<WACreds | null> {
    if (integrationId) {
      const row = await this.prisma.whatsAppIntegration.findUnique({
        where:  { id: integrationId },
        select: { phoneNumberId: true, accessToken: true, isActive: true, businessId: true },
      });
      if (row?.isActive && row.businessId === businessId && row.accessToken) {
        const token = decryptSecret(row.accessToken);
        if (token && row.phoneNumberId) return { phoneNumberId: row.phoneNumberId, apiKey: token };
      }
    }

    // Fall back to the business's default active integration.
    const integration = await this.prisma.whatsAppIntegration.findFirst({
      where:   { businessId, isActive: true, isDefault: true },
      select:  { phoneNumberId: true, accessToken: true },
      orderBy: { createdAt: 'asc' },
    }) ?? await this.prisma.whatsAppIntegration.findFirst({
      where:   { businessId, isActive: true },
      select:  { phoneNumberId: true, accessToken: true },
      orderBy: { createdAt: 'asc' },
    });

    if (integration?.accessToken && integration.phoneNumberId) {
      const token = decryptSecret(integration.accessToken);
      if (token) return { phoneNumberId: integration.phoneNumberId, apiKey: token };
    }

    // Legacy business-level credential.
    const biz = await this.prisma.business.findUnique({
      where:  { id: businessId },
      select: { whatsappPhoneNumberId: true, whatsappAccessToken: true },
    });
    if (biz?.whatsappPhoneNumberId && biz.whatsappAccessToken) {
      const token = decryptSecret(biz.whatsappAccessToken);
      if (token) return { phoneNumberId: biz.whatsappPhoneNumberId, apiKey: token };
    }

    return null;
  }

  // ── Meta API helpers ────────────────────────────────────────────────────────

  private async sendText(creds: WACreds, to: string, text: string): Promise<any> {
    const res = await fetch(
      `https://graph.facebook.com/${WA_API_VERSION}/${creds.phoneNumberId}/messages`,
      {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${creds.apiKey}` },
        body:    JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text } }),
      },
    );
    if (!res.ok) throw new Error(`Meta ${res.status}: ${await res.text()}`);
    return res.json();
  }

  private async sendMedia(
    creds: WACreds,
    to: string,
    kind: 'image' | 'video' | 'document' | 'audio',
    link: string,
    caption?: string,
  ): Promise<any> {
    const body: Record<string, string> = { link };
    if (caption && kind !== 'audio') body.caption = caption;
    const res = await fetch(
      `https://graph.facebook.com/${WA_API_VERSION}/${creds.phoneNumberId}/messages`,
      {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${creds.apiKey}` },
        body:    JSON.stringify({ messaging_product: 'whatsapp', to, type: kind, [kind]: body }),
      },
    );
    if (!res.ok) throw new Error(`Meta ${res.status}: ${await res.text()}`);
    return res.json();
  }

  private async sendInteractive(creds: WACreds, to: string, interactive: Record<string, unknown>): Promise<any> {
    const res = await fetch(
      `https://graph.facebook.com/${WA_API_VERSION}/${creds.phoneNumberId}/messages`,
      {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${creds.apiKey}` },
        body:    JSON.stringify({ messaging_product: 'whatsapp', to, type: 'interactive', interactive }),
      },
    );
    if (!res.ok) throw new Error(`Meta ${res.status}: ${await res.text()}`);
    return res.json();
  }

  // ── AI helpers ──────────────────────────────────────────────────────────────

  private async generateReply(
    history:       { role: 'user' | 'assistant'; content: string }[],
    systemPrompt:  string,
    model?:        string,
    temperature?:  number | null,
    maxTokens?:    number | null,
    meter?:        Parameters<typeof recordAiUsage>[1],
  ): Promise<string | null> {
    // Provider selection, model rules and failure handling all live in LlmService, which
    // lead qualification uses as well. Keeping two copies meant the next provider change
    // had to be made twice.
    this.logger.log(`generateReply model=${model ?? 'default'} msgs=${history.length}`);
    return this.llm.complete(
      [{ role: 'system', content: systemPrompt }, ...history],
      {
        model, temperature, maxTokens,
        ...(meter ? { onUsage: recordAiUsage(this.prisma, meter) } : {}),
        ...(meter
          ? {
              onModelStatus: (issue: string | null) =>
                void this.noteModelStatus(meter.tenantId, meter.businessId, issue),
            }
          : {}),
      },
    );
  }

  /**
   * Does this answer answer the question?
   *
   * Asked of the model as a yes/no with a line to send back, not as a free conversation:
   * the customer is mid-form and the only two useful outcomes are "accepted" and "here is
   * what to send instead". Kept deliberately generous — a form taken over WhatsApp
   * collects short, misspelled, Hinglish and mixed-script answers, and bouncing a real
   * answer is far worse than letting an odd one through.
   *
   * Returns null on anything unexpected, which means the answer is accepted. A model
   * that is slow, unreachable or confused must never be what stops a customer answering.
   */
  private async checkAnswerWithAi(
    ask: { question: string; expect?: string; answer: string },
    ctx: { tenantId: string; businessId: string; conversationId: string; flowId: string },
  ): Promise<string | null> {
    const answer = (ask.answer ?? '').trim();
    if (!answer) return null;

    // Out of tokens means the answer is taken as given, exactly as an unreachable model
    // is: the check is an improvement on accepting everything, never a gate in front of
    // the customer.
    const budget = await aiTokenBudget(this.prisma, ctx.tenantId, ctx.conversationId);
    if (!budget.allowed) {
      this.logger.warn(`Answer check skipped — ${budget.reason} conv=${ctx.conversationId}`);
      return null;
    }

    const verdict = await this.llm.completeJson<{ ok?: boolean; say?: string }>(
      [
        {
          role: 'system',
          content: [
            'You check one answer in a short form a customer is filling in over WhatsApp.',
            'Be generous. Accept short, misspelled, lower-case, Hinglish and mixed-script',
            'answers, and accept anything that plausibly answers the question. Reject only',
            'what clearly is not an answer at all — filler, a question back, or a value of',
            'the wrong kind entirely.',
            '',
            'Reply with JSON only:',
            '{"ok": true}  — the answer stands.',
            '{"ok": false, "say": "<one short line>"} — ask them again. Write "say" in the',
            'same language and script the customer used, politely, and name what you need.',
          ].join('\n'),
        },
        {
          role: 'user',
          content: [
            `Question: ${ask.question || '(not given)'}`,
            ask.expect ? `A good answer is: ${ask.expect}` : null,
            `Customer answered: ${answer}`,
          ].filter(Boolean).join('\n'),
        },
      ],
      {
        maxTokens: 120,
        temperature: 0,
        onUsage: recordAiUsage(this.prisma, { ...ctx, purpose: 'ANSWER_CHECK' }),
      },
    );

    if (!verdict || verdict.ok !== false) return null;
    const say = (verdict.say ?? '').trim();
    return say || 'Sorry, that does not look right. Could you send it again?';
  }

  private async callAi(
    prompt:      string,
    vars:        FlowVariables,
    model?:      string,
    temperature?: number,
    meter?:      Parameters<typeof recordAiUsage>[1],
  ): Promise<string> {
    const rendered = prompt.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? '');
    const reply = await this.generateReply(
      [{ role: 'user', content: rendered }],
      'You are a helpful assistant.',
      model,
      temperature,
      undefined,
      meter,
    );
    return reply ?? '';
  }

}
