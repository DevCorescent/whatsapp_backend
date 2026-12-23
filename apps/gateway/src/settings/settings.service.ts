import {
  Injectable, NotFoundException, ForbiddenException, ConflictException, BadRequestException, Logger,
} from '@nestjs/common';
import { PrismaService } from '@lib/prisma';
import {
  TenantScope, decryptSecret, encryptSecret, sanitizeWhatsAppToken, isMetaAccessToken,
  MessageRatesService, PermissionsService, PERMISSIONS, INVITABLE_ROLES, TEAM_ADMIN_ROLES,
  MailService, tenantBaseUrl,
  accountCeiling, resolvePermission, isInvitableRole,
  parseSendError, classifySendError, isKnownSendError,
} from '@lib/common';

/** The role names a person would recognise, rather than the stored value. */
const ROLE_LABELS: Record<string, string> = {
  ADMIN:          'Administrator',
  MANAGER:        'Manager',
  MARKETING_USER: 'Marketing',
  AGENT:          'Agent',
};

/**
 * The note sent when somebody is added to a workspace.
 *
 * It carries no password and no link that grants anything: the recipient already has an
 * account, and this only tells them where the new workspace appears.
 */
function inviteEmail(d: {
  name: string; workspace: string; role: string; rejoined: boolean; appUrl: string;
}): string {
  const action = d.rejoined ? 'been given access again to' : 'been added to';
  const button = d.appUrl
    ? `<p style="margin:26px 0"><a href="${d.appUrl}/login" style="background:#0B6E4F;color:#fff;padding:11px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block">Open ${d.workspace}</a></p>`
    : '';
  return `
<div style="font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#1A2B32;max-width:560px">
  <p>Hi ${escapeHtml(d.name)},</p>
  <p>You have ${action} <strong>${escapeHtml(d.workspace)}</strong> as <strong>${escapeHtml(d.role)}</strong>.</p>
  <p>Sign in with the password you already use. ${escapeHtml(d.workspace)} will appear in the
     workspace switcher at the bottom of the sidebar, alongside any others you belong to.</p>
  ${button}
  <p style="color:#5B6B73;font-size:13px">If you were not expecting this, you can ignore this message &mdash;
     nothing about your existing access has changed.</p>
</div>`.trim();
}

function escapeHtml(v: string): string {
  return v.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

/** The triggers the assistant understands; anything else is treated as INBOUND. */
const AI_TRIGGERS = ['INBOUND', 'FIRST_MESSAGE', 'KEYWORD'];

@Injectable()
export class SettingsService {
  private readonly logger = new Logger(SettingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly rates:  MessageRatesService,
    private readonly mail: MailService,
    private readonly permissions: PermissionsService,
  ) {}

  // ── Opt-out / Opt-in Manager ──────────────────────────────────────────────────

  async getOptOutConfig(scope: TenantScope) {
    const biz = await this.prisma.business.findFirst({
      where:  { id: scope.businessId },
      select: { aiInstructions: true },
    });
    const cfg = ((biz?.aiInstructions as any)?.optOutConfig ?? {}) as Record<string, any>;
    return {
      optOutKeywords: cfg.optOutKeywords ?? ['STOP', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPTOUT'],
      optInKeywords:  cfg.optInKeywords  ?? ['START', 'SUBSCRIBE', 'YES'],
      optOutReply:    cfg.optOutReply    ?? 'You have been unsubscribed and will no longer receive marketing messages from us. Reply START to re-subscribe.',
      optInReply:     cfg.optInReply     ?? 'You have been re-subscribed and will receive messages from us again. Reply STOP to unsubscribe.',
    };
  }

  async updateOptOutConfig(scope: TenantScope, data: {
    optOutKeywords?: string[];
    optInKeywords?:  string[];
    optOutReply?:    string;
    optInReply?:     string;
  }) {
    const biz = await this.prisma.business.findFirst({
      where:  { id: scope.businessId },
      select: { aiInstructions: true },
    });
    const existing = ((biz?.aiInstructions as any) ?? {}) as Record<string, unknown>;
    await this.prisma.business.update({
      where: { id: scope.businessId },
      data:  { aiInstructions: { ...existing, optOutConfig: data } },
    });
    return { success: true };
  }

  // ── Combined settings (matches Next.js /api/settings GET/PATCH) ──────────────

  async getSettings(scope: TenantScope) {
    const tenant = await this.prisma.tenant.findUnique({
      where:  { id: scope.tenantId },
      select: { name: true, slug: true, domain: true, logo: true },
    });
    const biz = await this.prisma.business.findFirst({
      where:   { tenantId: scope.tenantId, ...(scope.businessId ? { id: scope.businessId } : {}) },
      orderBy: { createdAt: 'asc' },
    });
    const [ts] = await Promise.all([
      this.prisma.tenantSettings.findUnique({
        where:  { tenantId: scope.tenantId },
        select: {
          timezone: true, businessHoursStart: true, businessHoursEnd: true, businessDays: true,
          smtpHost: true, smtpPort: true, smtpUser: true, smtpFrom: true, smtpPass: true,
        },
      }),
    ]);

    // Social links are stored inside aiInstructions under a socialLinks key
    // (no dedicated metadata field exists on Business or TenantSettings).
    const aiInstr = (biz as any)?.aiInstructions as Record<string, unknown> | null | undefined;
    const sl      = (aiInstr?.socialLinks ?? {}) as Record<string, string>;

    return {
      // The form reads tenant.name. A missing wrapper left the field blank even
      // when the account already had a name, so it showed the placeholder instead.
      name:               biz?.name || tenant?.name || '',
      tenant: {
        name:   tenant?.name || biz?.name || '',
        slug:   tenant?.slug ?? '',
        domain: tenant?.domain ?? '',
        logo:   tenant?.logo ?? biz?.logo ?? undefined,
      },
      timezone:           (ts as any)?.timezone ?? (biz as any)?.timezone,
      businessHoursStart: (ts as any)?.businessHoursStart ?? null,
      businessHoursEnd:   (ts as any)?.businessHoursEnd ?? null,
      businessDays:       (ts as any)?.businessDays ?? null,
      smtpHost:           (ts as any)?.smtpHost ?? null,
      smtpPort:           (ts as any)?.smtpPort ?? null,
      smtpUser:           (ts as any)?.smtpUser ?? null,
      smtpFrom:           (ts as any)?.smtpFrom ?? null,
      // The password itself never comes back; the form only needs to know one is stored
      // so it can leave the field blank without clearing what is saved.
      smtpPassSet:        Boolean((ts as any)?.smtpPass),
      logo:               (biz as any)?.logoUrl,
      autoReply:          (biz as any)?.autoReply,
      autoReplyDelay:     (biz as any)?.autoReplyDelay,
      offHoursMessage:    (biz as any)?.offHoursMessage,
      aiEnabled:          (biz as any)?.aiEnabled,
      aiModel:            (biz as any)?.aiModel,
      aiSystemPrompt:     (biz as any)?.aiSystemPrompt,
      aiPersonality:      (biz as any)?.aiPersonality,
      aiResponseTone:     (biz as any)?.aiResponseTone,
      aiTemperature:      (biz as any)?.aiTemperature,
      aiMaxTokens:        (biz as any)?.aiMaxTokens,
      socialLinks: {
        facebook:  sl.facebook  ?? '',
        instagram: sl.instagram ?? '',
        twitter:   sl.twitter   ?? '',
        linkedin:  sl.linkedin  ?? '',
        website:   sl.website   ?? '',
      },
    };
  }

  async updateSettings(scope: TenantScope, data: Record<string, unknown>) {
    await this.getBusiness(scope);

    // Route each field to the correct table:
    // - businessHoursStart/End/Days, timezone, wa*, smtp* → tenant_settings
    // - tenantName, logo, domain → tenant
    // - socialLinks → business.aiInstructions (stored under socialLinks key)
    // - everything else → business
    const {
      businessHoursStart, businessHoursEnd, businessDays, timezone,
      waPhoneNumberId, waBusinessAccountId, waApiKey, waAppSecret, waWebhookVerifyToken,
      smtpHost, smtpPort, smtpUser, smtpPass, smtpFrom,
      tenantName, logo, domain,
      socialLinks,
      ...bizData
    } = data as any;

    // If socialLinks is provided, merge it into the existing aiInstructions JSON.
    // This must happen before the parallel writes so we can read the current value.
    if (socialLinks !== undefined) {
      const current = await this.prisma.business.findUnique({
        where:  { id: scope.businessId },
        select: { aiInstructions: true },
      });
      const existing = (current?.aiInstructions as Record<string, unknown>) ?? {};
      bizData.aiInstructions = { ...existing, socialLinks };
    }

    const writes: Promise<unknown>[] = [];

    // Business fields (offHoursMessage, autoReply, aiInstructions with socialLinks, etc.)
    if (Object.keys(bizData).length > 0) {
      writes.push(this.prisma.business.update({ where: { id: scope.businessId }, data: bizData }));
    }

    // TenantSettings fields
    const tsData: Record<string, unknown> = {};
    if (businessHoursStart !== undefined) tsData.businessHoursStart = businessHoursStart;
    if (businessHoursEnd   !== undefined) tsData.businessHoursEnd   = businessHoursEnd;
    if (businessDays        !== undefined) tsData.businessDays        = businessDays;
    if (timezone            !== undefined) tsData.timezone            = timezone;

    // WhatsApp credentials — blank values mean "leave as-is", not "erase"
    if (waPhoneNumberId    !== undefined) tsData.waPhoneNumberId    = waPhoneNumberId;
    if (waBusinessAccountId !== undefined) tsData.waBusinessAccountId = waBusinessAccountId;
    if (waWebhookVerifyToken && (waWebhookVerifyToken as string).trim()) {
      tsData.waWebhookVerifyToken = encryptSecret((waWebhookVerifyToken as string).trim());
    }
    if (waApiKey && (waApiKey as string).trim()) {
      const cleaned = sanitizeWhatsAppToken(waApiKey as string);
      if (cleaned && isMetaAccessToken(cleaned)) {
        tsData.waApiKey = encryptSecret(cleaned);
      }
    }
    if (waAppSecret && (waAppSecret as string).trim()) {
      tsData.waAppSecret = encryptSecret((waAppSecret as string).trim());
    }

    // SMTP credentials
    if (smtpHost !== undefined) tsData.smtpHost = smtpHost;
    if (smtpPort !== undefined) tsData.smtpPort = smtpPort;
    if (smtpUser !== undefined) tsData.smtpUser = smtpUser;
    if (smtpFrom !== undefined) tsData.smtpFrom = smtpFrom;
    if (smtpPass && (smtpPass as string).trim()) {
      tsData.smtpPass = encryptSecret((smtpPass as string).trim());
    }

    if (Object.keys(tsData).length > 0) {
      writes.push(
        this.prisma.tenantSettings.upsert({
          where:  { tenantId: scope.tenantId },
          create: { tenantId: scope.tenantId, ...tsData },
          update: tsData,
        }),
      );
    }

    // Tenant-level fields (name, logo, custom domain)
    if (tenantName || logo || domain) {
      const tenantData: Record<string, unknown> = {};
      if (tenantName) tenantData.name   = String(tenantName);
      if (logo)       tenantData.logo   = String(logo);
      if (domain)     tenantData.domain = String(domain);
      writes.push(this.prisma.tenant.update({ where: { id: scope.tenantId }, data: tenantData }));
    }

    const [result] = await Promise.all(writes);
    return result ?? {};
  }

  // ── Message Rates ──────────────────────────────────────────────────────────

  /**
   * What this workspace is charged per message, and where each price comes from.
   *
   * Read-only on purpose. This used to return the platform rows and let any tenant admin
   * write them, which meant a customer could set its own message price — including to
   * zero. Platform pricing now lives behind the super-admin screens only.
   */
  async getMessageRates(scope: TenantScope) {
    const rates = await this.rates.resolveAll(scope.tenantId);
    return rates.map(r => ({
      category:      r.category,
      priceMinor:    r.priceMinor,
      source:        r.source,
      platformMinor: r.platformMinor,
      resellerMinor: r.resellerMinor,
      customerMinor: r.customerMinor,
    }));
  }

  /** Only the platform owner may change prices; everyone else sees them read-only. */
  async updateMessageRates(
    scope: TenantScope,
    rates: Array<{ category: string; priceMinor: number }>,
  ) {
    if (scope.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Message prices are set by the platform. Contact your account manager to change them.');
    }
    for (const rate of rates) {
      await this.rates.setPlatform(rate.category, rate.priceMinor);
    }
    return this.rates.listPlatform();
  }

  // ── Business / AI settings ─────────────────────────────────────────────────

  async getBusiness(scope: TenantScope) {
    const biz = await this.prisma.business.findFirst({
      where: { id: scope.businessId, tenantId: scope.tenantId },
    });
    if (!biz) throw new NotFoundException('Business not found');
    return biz;
  }

  async getAiSettings(scope: TenantScope) {
    const { tenantId, businessId } = scope;
    const [settings, business] = await Promise.all([
      this.prisma.tenantSettings.upsert({
        where:  { tenantId },
        create: { tenantId },
        update: {},
        select: { aiEnabled: true, aiModel: true, autoReply: true, autoReplyDelay: true, aiPersonality: true },
      }),
      this.prisma.business.findUnique({
        where:  { id: businessId },
        select: { aiTemperature: true, aiMaxTokens: true, aiSystemPrompt: true, aiInstructions: true, aiResponseTone: true, offHoursMessage: true, aiMemoryMinutes: true, aiTrigger: true, aiTriggerKeywords: true, aiOffHoursOnly: true, aiModelError: true, aiModelErrorAt: true, name: true },
      }),
    ]);
    const { name: businessName, ...businessSettings } = business ?? { name: null };
    const useOpenRouter = !!(process.env.OPENROUTER_API_KEY);
    const provider = useOpenRouter ? 'openrouter' : 'groq';
    const defaultModel = useOpenRouter
      ? (process.env.OPENROUTER_MODEL ?? 'meta-llama/llama-3.3-70b-instruct')
      : (process.env.GROQ_MODEL ?? 'llama-3.3-70b-versatile');
    return { ...settings, ...businessSettings, businessName, provider, defaultModel };
  }

  async updateAiSettings(scope: TenantScope, data: {
    aiEnabled?: boolean; aiModel?: string; aiSystemPrompt?: string;
    aiInstructions?: unknown; aiPersonality?: string; aiResponseTone?: string;
    aiTemperature?: number; aiMaxTokens?: number; aiMemoryMinutes?: number;
    autoReply?: boolean; autoReplyDelay?: number; offHoursMessage?: string;
    aiTrigger?: string; aiTriggerKeywords?: string[]; aiOffHoursOnly?: boolean;
  }) {
    await this.getBusiness(scope); // 404 guard

    // Split writes to match the Next.js schema split:
    // TenantSettings: aiEnabled, aiModel, autoReply, autoReplyDelay, aiPersonality
    // Business:       aiSystemPrompt, aiInstructions, aiResponseTone, aiTemperature, aiMaxTokens, offHoursMessage
    const tenantData: Record<string, unknown> = {};
    if (data.aiEnabled      !== undefined) tenantData.aiEnabled      = data.aiEnabled;
    if (data.aiModel        !== undefined) tenantData.aiModel        = data.aiModel;
    if (data.autoReply      !== undefined) tenantData.autoReply      = data.autoReply;
    if (data.autoReplyDelay !== undefined) tenantData.autoReplyDelay = data.autoReplyDelay;
    if (data.aiPersonality  !== undefined) tenantData.aiPersonality  = data.aiPersonality;

    const bizData: Record<string, unknown> = {};
    if (data.aiSystemPrompt  !== undefined) bizData.aiSystemPrompt  = data.aiSystemPrompt;
    if (data.aiInstructions  !== undefined) bizData.aiInstructions  = data.aiInstructions;
    if (data.aiResponseTone  !== undefined) bizData.aiResponseTone  = data.aiResponseTone;
    if (data.aiTemperature   !== undefined) bizData.aiTemperature   = data.aiTemperature;
    if (data.aiMaxTokens     !== undefined) bizData.aiMaxTokens     = data.aiMaxTokens;
    if (data.aiMemoryMinutes !== undefined) bizData.aiMemoryMinutes = Math.max(0, Math.trunc(data.aiMemoryMinutes));
    if (data.offHoursMessage !== undefined) bizData.offHoursMessage = data.offHoursMessage;
    // Picking a model is how somebody fixes a broken one, so saving one clears the
    // warning. Without this, choosing "Workspace default" — which is exactly what the
    // banner tells them to do — left the red banner up for ever, because the default
    // model is not a chosen model and so nothing ever reports on it.
    if (data.aiModel !== undefined) {
      bizData.aiModelError = null;
      bizData.aiModelErrorAt = null;
    }
    if (data.aiOffHoursOnly  !== undefined) bizData.aiOffHoursOnly  = data.aiOffHoursOnly;
    // An unrecognised trigger would quietly stop the assistant answering anybody, so an
    // unknown value falls back to the one that answers everything.
    if (data.aiTrigger !== undefined) {
      bizData.aiTrigger = AI_TRIGGERS.includes(data.aiTrigger) ? data.aiTrigger : 'INBOUND';
    }
    if (data.aiTriggerKeywords !== undefined) {
      bizData.aiTriggerKeywords = data.aiTriggerKeywords
        .map((k) => k.trim())
        .filter(Boolean)
        .slice(0, 50);
    }

    const [settings, business] = await Promise.all([
      Object.keys(tenantData).length > 0
        ? this.prisma.tenantSettings.upsert({
            where:  { tenantId: scope.tenantId },
            create: { tenantId: scope.tenantId, ...tenantData },
            update: tenantData,
            select: { aiEnabled: true, aiModel: true, autoReply: true, autoReplyDelay: true, aiPersonality: true },
          })
        : this.prisma.tenantSettings.findUnique({
            where:  { tenantId: scope.tenantId },
            select: { aiEnabled: true, aiModel: true, autoReply: true, autoReplyDelay: true, aiPersonality: true },
          }),
      Object.keys(bizData).length > 0
        ? this.prisma.business.update({
            where:  { id: scope.businessId },
            data:   bizData,
            select: { aiSystemPrompt: true, aiInstructions: true, aiResponseTone: true, aiTemperature: true, aiMaxTokens: true, offHoursMessage: true, aiMemoryMinutes: true, aiTrigger: true, aiTriggerKeywords: true, aiOffHoursOnly: true, aiModelError: true, aiModelErrorAt: true },
          })
        : this.prisma.business.findUnique({
            where:  { id: scope.businessId },
            select: { aiSystemPrompt: true, aiInstructions: true, aiResponseTone: true, aiTemperature: true, aiMaxTokens: true, offHoursMessage: true, aiMemoryMinutes: true, aiTrigger: true, aiTriggerKeywords: true, aiOffHoursOnly: true, aiModelError: true, aiModelErrorAt: true },
          }),
    ]);

    return { ...(settings ?? {}), ...(business ?? {}) };
  }

  // ── WhatsApp integrations ──────────────────────────────────────────────────

  async listIntegrations(scope: TenantScope, businessId?: string) {
    const bizId = businessId ?? scope.businessId;

    // This is the page someone opens to check their numbers, so a dropped pooled socket
    // here reads as "my numbers are gone". Worth the retry.
    const [business, integrations] = await this.prisma.withRetry(() => Promise.all([
      this.prisma.business.findFirst({
        where: { id: bizId, tenantId: scope.tenantId },
        select: { id: true, name: true, whatsappPhoneNumberId: true, whatsappAccessToken: true },
      }),
      this.prisma.whatsAppIntegration.findMany({
        where: { tenantId: scope.tenantId, businessId: bizId },
        orderBy: [{ isActive: 'desc' }, { isDefault: 'desc' }, { createdAt: 'asc' }],
      }),
    ]), 'listIntegrations');

    if (!business) throw new NotFoundException('Business not found');

    const hasLegacyCredentials =
      Boolean(business.whatsappPhoneNumberId && business.whatsappAccessToken) &&
      !integrations.some((i) => i.phoneNumberId === business.whatsappPhoneNumberId);

    // Strip sensitive credential fields before returning to the client
    const safeIntegrations = integrations.map(({ accessToken: _a, appSecret: _s, verifyToken: _v, ...rest }) => rest);

    return {
      business: { id: business.id, name: business.name },
      integrations: safeIntegrations,
      hasLegacyCredentials,
    };
  }

  async getIntegration(scope: TenantScope, id: string) {
    const int = await this.prisma.whatsAppIntegration.findFirst({
      where: { id, tenantId: scope.tenantId, businessId: scope.businessId },
    });
    if (!int) throw new NotFoundException('WhatsApp integration not found');
    return int;
  }

  async createIntegration(scope: TenantScope, data: {
    displayName?: string; phoneNumber?: string; phoneNumberId: string;
    whatsappBusinessId: string; accessToken: string; verifyToken?: string;
    appSecret?: string;
  }) {
    return this.prisma.whatsAppIntegration.create({
      data: {
        tenantId:           scope.tenantId,
        businessId:         scope.businessId,
        displayName:        data.displayName,
        phoneNumber:        data.phoneNumber,
        phoneNumberId:      data.phoneNumberId,
        whatsappBusinessId: data.whatsappBusinessId,
        accessToken:        data.accessToken,
        verifyToken:        data.verifyToken,
        appSecret:          data.appSecret,
      },
    });
  }

  async updateIntegration(scope: TenantScope, id: string, data: {
    displayName?: string; accessToken?: string; verifyToken?: string;
    appSecret?: string; isActive?: boolean; isDefault?: boolean;
  }) {
    const existing = await this.getIntegration(scope, id); // 404 guard

    // A business has exactly one default number, enforced by a partial unique index.
    // Promoting one therefore has to demote the other in the same transaction, or the
    // insert collides and the whole request fails.
    if (data.isDefault === true) {
      return this.prisma.$transaction(async (tx) => {
        await tx.whatsAppIntegration.updateMany({
          where: { businessId: existing.businessId, isDefault: true, id: { not: id } },
          data:  { isDefault: false },
        });
        return tx.whatsAppIntegration.update({ where: { id }, data });
      });
    }

    // Removing the last default would leave the business with none, and every path that
    // looks one up — template import, status refresh — would start failing.
    if (data.isDefault === false && existing.isDefault) {
      throw new BadRequestException(
        'Make another number the default instead. A workspace always needs one.',
      );
    }

    // Switching off the number that is currently the default has the same effect.
    if (data.isActive === false && existing.isDefault) {
      const replacement = await this.prisma.whatsAppIntegration.findFirst({
        where:  { businessId: existing.businessId, isActive: true, id: { not: id } },
        select: { id: true },
      });
      if (!replacement) {
        throw new BadRequestException(
          'This is the only active number. Connect another before switching it off.',
        );
      }
      return this.prisma.$transaction(async (tx) => {
        await tx.whatsAppIntegration.update({ where: { id }, data: { ...data, isDefault: false } });
        await tx.whatsAppIntegration.update({ where: { id: replacement.id }, data: { isDefault: true } });
        return tx.whatsAppIntegration.findUnique({ where: { id } });
      });
    }

    return this.prisma.whatsAppIntegration.update({ where: { id }, data });
  }

  async deleteIntegration(scope: TenantScope, id: string) {
    await this.getIntegration(scope, id);
    await this.prisma.whatsAppIntegration.delete({ where: { id } });
    return { deleted: true };
  }

  // ── WhatsApp Embedded Signup / connection flows ────────────────────────────

  getWhatsAppConfig(_scope: TenantScope) {
    const REQUIRED_VARS = ['WHATSAPP_APP_ID', 'WHATSAPP_APP_SECRET', 'WHATSAPP_ES_CONFIG_ID'] as const;
    const missing = REQUIRED_VARS.filter(k => !process.env[k]?.trim());
    const appId    = process.env.WHATSAPP_APP_ID?.trim();
    const configId = process.env.WHATSAPP_ES_CONFIG_ID?.trim();
    const graphVersion = process.env.WHATSAPP_API_VERSION ?? 'v19.0';

    if (!appId || !configId || missing.length > 0) {
      return { enabled: false, missing };
    }
    return { enabled: true, appId, configId, graphVersion, missing: [] as string[] };
  }

  async connectEmbeddedSignup(scope: TenantScope, data: {
    code?: string; token?: string; phoneNumberId: string; wabaId: string;
  }) {
    const appId     = process.env.WHATSAPP_APP_ID;
    const appSecret = process.env.WHATSAPP_APP_SECRET;

    /**
     * Meta's one-time authorization code, under either name.
     *
     * The browser has always sent it as `token` and this read `data.code`, so every
     * Embedded Signup put `code=undefined` on the exchange URL and Meta answered
     * "Invalid verification code format" — which nobody saw, because the failure was
     * swallowed and a tokenless number was written instead. `token` is the wrong word
     * for it and the caller now sends `code`; both are accepted so an older client
     * still works.
     */
    const code = (data.code ?? data.token ?? '').trim();
    if (!code) {
      throw new BadRequestException(
        'Meta did not return an authorization code. Run the connection again without closing its window.',
      );
    }

    /**
     * Exchange Meta's one-time code for the number's access token.
     *
     * This used to swallow the result: a failed exchange left `accessToken` as an empty
     * string, the row below was created anyway, and the screen showed a connected number
     * that said "No access token is stored" — while Meta's explanation for the refusal
     * was discarded unread. Deleting the row did not help either, because the next
     * attempt recreated it the same way.
     *
     * Nothing is written now unless there is a token, and whatever Meta said comes back
     * to the person who pressed the button.
     */
    const version = process.env.WHATSAPP_API_VERSION ?? 'v21.0';
    let accessToken = '';
    try {
      const url = `https://graph.facebook.com/${version}/oauth/access_token`
        + `?client_id=${encodeURIComponent(appId ?? '')}`
        + `&client_secret=${encodeURIComponent(appSecret ?? '')}`
        + `&code=${encodeURIComponent(code)}`;
      const res  = await fetch(url);
      const json: any = await res.json().catch(() => null);
      accessToken = json?.access_token ?? '';

      if (!res.ok || !accessToken) {
        const reason = json?.error?.message ?? `Meta answered ${res.status}`;
        this.logger.error(
          `Embedded Signup token exchange failed — waba=${data.wabaId} phoneNumberId=${data.phoneNumberId} ` +
          `status=${res.status} code=${json?.error?.code ?? '-'} ${reason}`,
        );
        throw new BadRequestException(
          `WhatsApp connected at Meta, but the access token could not be collected: ${reason}`,
        );
      }
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      this.logger.error(`Embedded Signup token exchange could not reach Meta: ${(err as Error).message}`);
      throw new BadRequestException('Could not reach Meta to finish connecting this number. Try again.');
    }

    const details = await this.fetchNumberDetails(data.phoneNumberId, accessToken);
    await this.subscribeWebhook(data.wabaId, accessToken);

    const existing = await this.prisma.whatsAppIntegration.findUnique({
      where: { phoneNumberId: data.phoneNumberId }, select: { id: true },
    });

    const row = await this.prisma.whatsAppIntegration.upsert({
      where:  { phoneNumberId: data.phoneNumberId },
      create: {
        tenantId:           scope.tenantId,
        businessId:         scope.businessId,
        phoneNumberId:      data.phoneNumberId,
        whatsappBusinessId: data.wabaId,
        accessToken,
        isActive:           true,
        ...details,
      },
      update: {
        whatsappBusinessId: data.wabaId,
        accessToken,
        isActive:           true,
        ...details,
      },
    });

    return this.connected(row, !existing);
  }

  /**
   * What Meta calls this number, asked of Meta.
   *
   * Connecting stored the ids and the token and nothing else, so a freshly connected
   * number showed as "Number unavailable" with no name and no rating — the one moment a
   * person is looking at the screen to check it worked. The comment at the top of the
   * connect card has always claimed this happens ("re-derives the ids from Meta rather
   * than believing the ones this component forwarded"); now it does.
   *
   * Best effort on purpose: the number is connected either way, and failing the whole
   * connection because a label could not be read would throw away a working token.
   */
  /**
   * The shape both connect screens read back.
   *
   * They have always read `integration` and `created` off the response; both paths
   * returned the bare row instead, so `result.data.integration` was undefined and
   * reading a phone number off it threw inside the success handler — which is why a
   * connection that worked never said so on screen. The credentials are stripped on the
   * way out, the same way the numbers list strips them.
   */
  private connected(row: Record<string, any>, created: boolean) {
    const { accessToken: _a, appSecret: _s, verifyToken: _v, ...integration } = row;
    return { integration, created };
  }

  /**
   * A Meta app secret, or nothing — never something that merely looks like an id.
   *
   * The field sits directly under "WhatsApp Business Account ID", and somebody pasted a
   * sixteen-digit App *ID* into it. It was stored without a murmur, and because the
   * signature check used it in preference to the platform's, every webhook Meta sent was
   * refused: no inbound messages, no delivery receipts, and nothing on any screen saying
   * so. Sending carried on working, which made it look like the product had broken.
   *
   * An app secret is thirty-two hexadecimal characters and always has letters in it. A
   * run of digits is an id, and saying so beats storing it.
   */
  private cleanAppSecret(raw?: string | null): string | null {
    const value = (raw ?? '').trim();
    if (!value) return null;

    if (/^\d+$/.test(value)) {
      throw new BadRequestException(
        'That looks like an App ID, not an App secret. The secret is 32 characters with ' +
        'letters in it — Meta app → Settings → Basic → App Secret. Leave it empty unless ' +
        'this number is on your own Meta app.',
      );
    }
    if (!/^[0-9a-f]{32}$/i.test(value)) {
      throw new BadRequestException(
        'An App secret is 32 hexadecimal characters. Check it, or leave the field empty ' +
        'to use the platform app.',
      );
    }
    return value;
  }

  /**
   * Tell Meta to send this account's messages to our webhook.
   *
   * Without it Meta accepts the number, lets it send, reports it healthy — and delivers
   * nothing inbound, because a WhatsApp Business Account only posts to apps that have
   * subscribed to it. Nothing in this codebase has ever called it: the one number that
   * worked had been subscribed by Embedded Signup itself, so every number connected with
   * a hand-entered token could send and never receive, with no error anywhere to say so.
   *
   * Safe to repeat — Meta treats a second subscribe as a no-op — so it runs on every
   * connect and reconnect rather than only on the first.
   */
  private async subscribeWebhook(wabaId: string, accessToken: string): Promise<void> {
    const version = process.env.WHATSAPP_API_VERSION ?? 'v21.0';
    try {
      const res = await fetch(`https://graph.facebook.com/${version}/${wabaId}/subscribed_apps`, {
        method:  'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const json: any = await res.json().catch(() => null);
      if (!res.ok || json?.success === false) {
        this.logger.error(
          `Connected ${wabaId} but could not subscribe it to the webhook — it will send but never receive: ` +
          `${json?.error?.message ?? res.status}`,
        );
        return;
      }
      this.logger.log(`Subscribed WABA ${wabaId} to this app's webhook`);
    } catch (err) {
      this.logger.error(`Could not reach Meta to subscribe WABA ${wabaId}: ${(err as Error).message}`);
    }
  }

  private async fetchNumberDetails(phoneNumberId: string, accessToken: string): Promise<{
    phoneNumber?: string; displayName?: string;
    qualityRating?: string; codeVerificationStatus?: string;
  }> {
    const version = process.env.WHATSAPP_API_VERSION ?? 'v21.0';
    try {
      const res = await fetch(
        `https://graph.facebook.com/${version}/${phoneNumberId}` +
        `?fields=display_phone_number,verified_name,quality_rating,code_verification_status`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      const json: any = await res.json().catch(() => null);
      if (!res.ok) {
        this.logger.warn(
          `Connected ${phoneNumberId} but could not read its details: ${json?.error?.message ?? res.status}`,
        );
        return {};
      }
      return {
        ...(json?.display_phone_number     ? { phoneNumber:            json.display_phone_number } : {}),
        ...(json?.verified_name            ? { displayName:            json.verified_name } : {}),
        ...(json?.quality_rating           ? { qualityRating:          json.quality_rating } : {}),
        ...(json?.code_verification_status ? { codeVerificationStatus: json.code_verification_status } : {}),
      };
    } catch (err) {
      this.logger.warn(`Connected ${phoneNumberId} but could not reach Meta for its details: ${(err as Error).message}`);
      return {};
    }
  }

  /**
   * Connect a number from credentials typed by hand.
   *
   * Three things were wrong here, and each of them was silent:
   *
   * The form posts the account id as `wabaId`; this read `whatsappBusinessId`, which is
   * a required column — so connecting a number that did not already exist failed on a
   * missing field, and reconnecting an existing one quietly left the old account id in
   * place.
   *
   * The App Secret field was added to the form and then ignored, so a number connected
   * this way had no secret to verify Meta's webhook signatures with.
   *
   * And nothing subscribed the account to this app's webhook, which Embedded Signup does
   * for itself — so a hand-connected number could send, test clean, and never receive.
   */
  async connectManual(scope: TenantScope, data: {
    phoneNumberId: string; whatsappBusinessId?: string; wabaId?: string;
    accessToken: string; appSecret?: string;
    phoneNumber?: string; displayName?: string;
  }) {
    const wabaId = (data.whatsappBusinessId ?? data.wabaId ?? '').trim();
    const phoneNumberId = (data.phoneNumberId ?? '').trim();
    if (!phoneNumberId) throw new BadRequestException('The phone number ID is required.');
    if (!wabaId) throw new BadRequestException('The WhatsApp Business Account ID is required.');

    const token = sanitizeWhatsAppToken(data.accessToken ?? '');
    if (!token) throw new BadRequestException('An access token is required.');
    if (!isMetaAccessToken(token)) {
      throw new BadRequestException('That does not look like a Meta access token — it should start with "EAA".');
    }

    // Checked before anything is written: a token that Meta will not answer for is worth
    // refusing now rather than storing and discovering on the first send.
    const secret = this.cleanAppSecret(data.appSecret);

    const details = await this.fetchNumberDetails(phoneNumberId, token);
    await this.subscribeWebhook(wabaId, token);
    const existing = await this.prisma.whatsAppIntegration.findUnique({
      where: { phoneNumberId }, select: { id: true },
    });

    const row = await this.prisma.whatsAppIntegration.upsert({
      where:  { phoneNumberId },
      create: {
        tenantId:           scope.tenantId,
        businessId:         scope.businessId,
        phoneNumberId,
        whatsappBusinessId: wabaId,
        accessToken:        encryptSecret(token),
        ...(secret ? { appSecret: encryptSecret(secret) } : {}),
        phoneNumber:        data.phoneNumber,
        displayName:        data.displayName,
        isActive:           true,
        ...details,
      },
      update: {
        whatsappBusinessId: wabaId,
        accessToken:        encryptSecret(token),
        ...(secret ? { appSecret: encryptSecret(secret) } : {}),
        phoneNumber:        data.phoneNumber,
        displayName:        data.displayName,
        isActive:           true,
        ...details,
      },
    });

    // Connecting a number decides whether a business can be reached at all, and until
    // now it left no trace: when one stopped receiving, there was no way to find out when
    // it had last been touched or by whom.
    await this.recordNumberChange(scope, existing ? 'WHATSAPP_NUMBER_RECONNECTED' : 'WHATSAPP_NUMBER_CONNECTED', {
      phoneNumberId, wabaId, phoneNumber: data.phoneNumber ?? null,
      ownAppSecret: Boolean(secret),
    });

    return this.connected(row, !existing);
  }

  /** An audit row for anything that changes how a number is reached. */
  private async recordNumberChange(
    scope: TenantScope,
    action: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    // Never the secret or the token themselves — only that one was given.
    await this.prisma.auditLog.create({
      data: {
        tenantId:   scope.tenantId,
        userId:     scope.userId,
        action,
        resource:   'whatsapp_integration',
        resourceId: String(data.phoneNumberId ?? ''),
        metadata:   data as any,
      },
    }).catch((err) => {
      this.logger.warn(`Could not record ${action}: ${(err as Error).message}`);
    });
  }

  async disconnectIntegration(scope: TenantScope, id: string) {
    const integration = await this.getIntegration(scope, id);
    const row = await this.prisma.whatsAppIntegration.update({
      where: { id },
      data:  { accessToken: null, isActive: false },
    });
    await this.recordNumberChange(scope, 'WHATSAPP_NUMBER_DISCONNECTED', {
      phoneNumberId: integration.phoneNumberId, phoneNumber: integration.phoneNumber ?? null,
    });
    return row;
  }

  async testIntegration(scope: TenantScope, id: string) {
    this.logger.log(`testIntegration start — id=${id} tenantId=${scope.tenantId} businessId=${scope.businessId}`);
    const integration = await this.getIntegration(scope, id);
    this.logger.log(`testIntegration found — phoneNumberId=${integration.phoneNumberId} hasToken=${!!integration.accessToken} isActive=${integration.isActive}`);
    const apiVersion  = process.env.WHATSAPP_API_VERSION ?? 'v20.0';

    const accessToken = decryptSecret(integration.accessToken);
    this.logger.log(`testIntegration decryptSecret — tokenPresent=${!!accessToken} tokenPrefix=${accessToken ? accessToken.slice(0, 6) + '...' : 'null'}`);
    if (!accessToken) {
      return { ok: false, error: 'No access token stored for this integration', phoneNumber: null, qualityRating: null };
    }

    try {
      const url = `https://graph.facebook.com/${apiVersion}/${integration.phoneNumberId}`;
      this.logger.log(`testIntegration → Meta GET ${url}`);
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      const json: any = await res.json();
      this.logger.log(`testIntegration ← Meta ${res.status}: ${JSON.stringify(json).slice(0, 300)}`);

      if (!res.ok) {
        // Same rules the send path uses, so a number that fails here fails there with
        // the same sentence rather than two different descriptions of one problem.
        const parsed = parseSendError(res.status, json);
        const rule   = classifySendError(parsed.code, parsed.subcode);
        const errMsg = isKnownSendError(parsed.code, parsed.subcode)
          ? rule.reason
          : (json?.error?.message ?? `Meta ${res.status}`);
        this.logger.warn(`testIntegration Meta error — code=${parsed.code} subcode=${parsed.subcode} msg=${errMsg}`);
        return { ok: false, error: errMsg, phoneNumber: null, qualityRating: null };
      }

      // Refresh snapshot so the settings card shows current Meta data
      await this.prisma.whatsAppIntegration.update({
        where: { id },
        data: {
          ...(json.display_phone_number     && { phoneNumber:            json.display_phone_number }),
          ...(json.verified_name            && { displayName:            json.verified_name }),
          ...(json.quality_rating           && { qualityRating:          json.quality_rating }),
          ...(json.code_verification_status && { codeVerificationStatus: json.code_verification_status }),
        },
      });

      return {
        ok:                     true,
        integrationId:          id,
        phoneNumberId:          integration.phoneNumberId,
        wabaId:                 integration.whatsappBusinessId,
        displayPhoneNumber:     json.display_phone_number          ?? integration.phoneNumber,
        verifiedName:           json.verified_name                 ?? integration.displayName,
        qualityRating:          json.quality_rating                ?? null,
        codeVerificationStatus: json.code_verification_status      ?? null,
      };
    } catch {
      return { ok: false, error: 'Could not reach Meta API', phoneNumber: null, qualityRating: null };
    }
  }

  /**
   * Quality and verification for every active number, asked of Meta now.
   *
   * The access token is stored encrypted. This used to put the column straight into the
   * Authorization header, so Meta was handed ciphertext and answered 401 for every number
   * on every workspace — the settings card said "Meta refused the credentials" about
   * numbers that were sending and receiving perfectly well. `decryptSecret` is what the
   * send path and `testIntegration` have always used.
   *
   * A failure now carries Meta's own reason instead of a bare ERROR, worded by the same
   * rules the send path uses so one problem does not get two descriptions.
   */
  async getWhatsAppHealth(scope: TenantScope) {
    const integrations = await this.prisma.withRetry(
      () => this.prisma.whatsAppIntegration.findMany({
        where: { tenantId: scope.tenantId, businessId: scope.businessId, isActive: true },
      }),
      'getWhatsAppHealth',
    );

    const apiVersion = process.env.WHATSAPP_API_VERSION ?? 'v20.0';

    return Promise.all(
      integrations.map(async (integration) => {
        const base = {
          integrationId: integration.id,
          phoneNumber:   integration.phoneNumber,
          qualityRating: null as string | null,
          status:        null as string | null,
        };

        const accessToken = decryptSecret(integration.accessToken);
        if (!accessToken) {
          return { ...base, error: 'No access token is stored for this number. Reconnect it.' };
        }

        try {
          const url = `https://graph.facebook.com/${apiVersion}/${integration.phoneNumberId}`;
          const res  = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
          const json: any = await res.json().catch(() => ({}));

          if (!res.ok) {
            const parsed = parseSendError(res.status, json);
            const rule   = classifySendError(parsed.code, parsed.subcode);
            const error  = isKnownSendError(parsed.code, parsed.subcode)
              ? rule.reason
              : (json?.error?.message ?? `Meta answered ${res.status}`);
            this.logger.warn(
              `whatsapp-health ${integration.phoneNumberId} — code=${parsed.code} subcode=${parsed.subcode} ${error}`,
            );
            return { ...base, error };
          }

          return {
            integrationId: integration.id,
            phoneNumber:   json.display_phone_number ?? integration.phoneNumber,
            qualityRating: json.quality_rating ?? null,
            status:        json.code_verification_status ?? null,
            error:         null as string | null,
          };
        } catch {
          return { ...base, error: 'Could not reach Meta to check this number.' };
        }
      }),
    );
  }

  // ── Team management ────────────────────────────────────────────────────────

  async listTeam(scope: TenantScope) {
    return this.prisma.user.findMany({
      where:   { tenantId: scope.tenantId, role: { not: 'SUPER_ADMIN' as any }, removedAt: null },
      select:  {
        id:           true,
        name:         true,
        email:        true,
        role:         true,
        avatar:       true,
        phone:        true,
        isActive:     true,
        lastLoginAt:  true,
        createdAt:    true,
        aiCreditLimit: true,
        aiCreditsUsed: true,
        _count: { select: { assignedConvs: true, assignedTickets: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  /**
   * Add someone who already has an account to this workspace.
   *
   * Membership is a User row per workspace, so joining means creating one here — reusing
   * the person's existing password hash, never a fresh temp password. That is what makes
   * one login work everywhere: they sign in with the credentials they already have and
   * pick this workspace from the switcher.
   *
   * They must be registered first. Minting an account here is what produced the old
   * two-passwords-per-person problem, where `/auth/workspaces` had to try each one.
   */
  async inviteTeamMember(scope: TenantScope, data: { name?: string; email: string; role?: string }) {
    if (!(TEAM_ADMIN_ROLES as readonly string[]).includes(scope.role)) {
      throw new ForbiddenException('Only the workspace owner or an admin can add team members');
    }

    const email = (data.email ?? '').trim().toLowerCase();
    if (!email) throw new BadRequestException('An email address is required');

    // Refused rather than quietly downgraded. Asking for a role that cannot be handed
    // out used to produce an AGENT, so an owner who meant to add an administrator added
    // an agent instead and had no way of knowing.
    const requested = (data.role ?? 'AGENT').trim().toUpperCase();
    if (!isInvitableRole(requested)) {
      throw new BadRequestException(
        requested === 'SUPER_ADMIN'
          ? 'A super admin runs the platform and cannot be added to a workspace.'
          : requested === 'TENANT_OWNER'
            ? 'A workspace has exactly one owner, so that role cannot be given out.'
            : `"${requested}" is not a role you can assign. Choose one of: ${INVITABLE_ROLES.join(', ')}.`,
      );
    }
    const role = requested;

    // Their account anywhere on the platform — the identity we attach to this workspace.
    const identity = await this.prisma.user.findFirst({
      where:   { email, removedAt: null },
      orderBy: { createdAt: 'asc' },
      select:  { id: true, name: true, password: true, avatar: true, emailVerified: true, tenantId: true },
    });
    if (!identity) {
      const appUrl = await tenantBaseUrl(this.prisma, scope.tenantId);
      throw new ConflictException(
        `No account found for ${email}. Ask them to sign up${appUrl ? ` at ${appUrl}/sign-up` : ''} first, then add them here — they'll use their own password and find this workspace in their workspace switcher.`,
      );
    }

    const existing = await this.prisma.user.findFirst({
      where:  { tenantId: scope.tenantId, email },
      select: { id: true, removedAt: true },
    });

    if (existing && !existing.removedAt) {
      throw new ConflictException('That person is already in this workspace');
    }

    // Re-joining restores the row (and with it their previous permission overrides).
    const member = existing
      ? await this.prisma.user.update({
          where:  { id: existing.id },
          data:   { removedAt: null, isActive: true, role: role as any, ...(data.name ? { name: data.name } : {}) },
          select: { id: true, name: true, email: true, role: true },
        })
      : await this.prisma.user.create({
          data: {
            tenantId:      scope.tenantId,
            name:          data.name?.trim() || identity.name,
            email,
            password:      identity.password,
            avatar:        identity.avatar,
            emailVerified: identity.emailVerified,
            role:          role as any,
          },
          select: { id: true, name: true, email: true, role: true },
        });

    this.permissions.invalidate(member.id);

    // Told, not just added. The address is already a platform account, so this says where
    // to find the new workspace rather than carrying any credential.
    const workspace = await this.prisma.tenant.findUnique({
      where:  { id: scope.tenantId },
      select: { name: true },
    });
    const emailed = await this.mail.send(scope.tenantId, {
      to:      email,
      subject: `You have been added to ${workspace?.name ?? 'a workspace'}`,
      html: inviteEmail({
        name:      member.name ?? email,
        workspace: workspace?.name ?? 'a workspace',
        role:      ROLE_LABELS[role] ?? role,
        rejoined:  Boolean(existing),
        // Their brand's address, not the platform's. A comma-separated FRONTEND_URL
        // also used to produce a link that was not a URL.
        appUrl:    await tenantBaseUrl(this.prisma, scope.tenantId),
      }),
    });

    return { ...member, rejoined: Boolean(existing), usesExistingPassword: true, emailed };
  }

  async updateTeamMember(scope: TenantScope, userId: string, data: {
    name?: string; role?: string; isActive?: boolean; aiCreditLimit?: number | null;
  }) {
    if (!(TEAM_ADMIN_ROLES as readonly string[]).includes(scope.role)) {
      throw new ForbiddenException('Only the workspace owner or an admin can update team members');
    }
    const user = await this.prisma.user.findFirst({
      where:  { id: userId, tenantId: scope.tenantId, removedAt: null },
      select: { id: true, role: true },
    });
    if (!user) throw new NotFoundException('User not found');

    // An account has exactly one owner. Without this an admin could PATCH themselves —
    // or anyone — to TENANT_OWNER and take over the workspace.
    if (user.role === 'TENANT_OWNER' && data.role && data.role !== 'TENANT_OWNER') {
      throw new ForbiddenException('The workspace owner\'s role cannot be changed');
    }
    if (data.role !== undefined && !isInvitableRole(data.role)) {
      throw new BadRequestException(`Role must be one of: ${INVITABLE_ROLES.join(', ')}`);
    }
    if (user.role === 'TENANT_OWNER' && data.isActive === false) {
      throw new ForbiddenException('The workspace owner cannot be deactivated');
    }

    const updated = await this.prisma.user.update({
      where:  { id: userId },
      data:   {
        name:     data.name,
        role:     data.role as any,
        isActive: data.isActive,
        ...(data.aiCreditLimit !== undefined ? { aiCreditLimit: data.aiCreditLimit } : {}),
      },
      select: { id: true, name: true, email: true, role: true, isActive: true },
    });
    this.permissions.invalidate(userId);
    return updated;
  }

  /**
   * Revoke someone's membership of this workspace. The row is stamped rather than deleted:
   * `Message.sentById` is nullable, so deleting it would blank "sent by" across every
   * message they ever sent here. They keep their own account and other workspaces.
   */
  async removeTeamMember(scope: TenantScope, userId: string) {
    if (scope.userId === userId) throw new ForbiddenException('You cannot remove yourself');
    if (!(TEAM_ADMIN_ROLES as readonly string[]).includes(scope.role)) {
      throw new ForbiddenException('Only the workspace owner or an admin can remove team members');
    }
    const user = await this.prisma.user.findFirst({
      where:  { id: userId, tenantId: scope.tenantId, removedAt: null },
      select: { id: true, role: true },
    });
    if (!user) throw new NotFoundException('User not found');
    if (user.role === 'TENANT_OWNER') throw new ForbiddenException('The workspace owner cannot be removed');

    await this.prisma.user.update({
      where: { id: userId },
      data:  { removedAt: new Date(), isActive: false },
    });
    this.permissions.invalidate(userId);
    return { removed: true };
  }

  // ── Team permissions ───────────────────────────────────────────────────────

  /**
   * The permission matrix for one member: the role default, any override, and what is
   * actually in effect.
   *
   * The ceiling comes from the workspace's own account type, read from the database. It
   * used to be read off `scope`, where neither `accountType` nor `resellerType` exists —
   * both were `undefined`, so the ceiling silently fell back to CLIENT and a reseller's
   * team member could never be granted a single reseller permission.
   */
  async getTeamPermissions(scope: TenantScope, memberId: string) {
    if (!(TEAM_ADMIN_ROLES as readonly string[]).includes(scope.role)) {
      throw new ForbiddenException('Only the workspace owner or an admin can view member permissions');
    }
    const member = await this.prisma.user.findFirst({
      where:  { id: memberId, tenantId: scope.tenantId, role: { not: 'SUPER_ADMIN' as any }, removedAt: null },
      select: { id: true, role: true, userPermissions: { select: { permission: true, allowed: true } } },
    });
    if (!member) throw new NotFoundException('Member not found');

    const { accountType, resellerType } = await this.accountKind(scope.tenantId);
    const userOverrides = new Map(member.userPermissions.map(p => [p.permission, p.allowed]));
    const roleOverrides = await this.permissions.overridesFor(accountType, member.role, scope.tenantId);
    const ceiling = accountCeiling(accountType, resellerType) as readonly string[];
    const principal = { role: member.role, accountType, resellerType };

    const result: Record<string, { roleDefault: boolean; override: boolean | null; effective: boolean }> = {};
    for (const p of PERMISSIONS) {
      if (!ceiling.includes(p)) continue; // outside the ceiling it is not grantable at all
      result[p] = {
        roleDefault: resolvePermission(principal, p, roleOverrides, new Map()),
        override:    userOverrides.has(p) ? userOverrides.get(p)! : null,
        effective:   resolvePermission(principal, p, roleOverrides, userOverrides),
      };
    }
    return result;
  }

  async updateTeamPermissions(scope: TenantScope, memberId: string, overrides: Record<string, boolean | null>) {
    if (!(TEAM_ADMIN_ROLES as readonly string[]).includes(scope.role)) {
      throw new ForbiddenException('Only the workspace owner or an admin can edit member permissions');
    }
    const member = await this.prisma.user.findFirst({
      where:  { id: memberId, tenantId: scope.tenantId, role: { not: 'SUPER_ADMIN' as any }, removedAt: null },
      select: { id: true, role: true },
    });
    if (!member) throw new NotFoundException('Member not found');
    if (member.role === 'TENANT_OWNER') {
      throw new ForbiddenException('The workspace owner always has every permission');
    }

    const { accountType, resellerType } = await this.accountKind(scope.tenantId);
    const validPerms = new Set<string>(PERMISSIONS);
    const ceiling = accountCeiling(accountType, resellerType) as readonly string[];

    await this.prisma.$transaction(async (tx) => {
      for (const [perm, value] of Object.entries(overrides)) {
        if (!validPerms.has(perm)) continue;
        if (value === null) {
          await tx.userPermission.deleteMany({ where: { userId: member.id, permission: perm } });
        } else {
          if (!ceiling.includes(perm)) continue;
          await tx.userPermission.upsert({
            where:  { userId_permission: { userId: member.id, permission: perm } },
            create: { userId: member.id, permission: perm, allowed: value },
            update: { allowed: value },
          });
        }
      }
    });

    // So the change bites on the member's very next request rather than after the cache TTL.
    this.permissions.invalidate(member.id);
    return { success: true };
  }

  /**
   * What each role in this workspace can do, the same grid the platform shows,
   * limited to this account. The owner is not in it: an account always has one, and
   * they keep every permission so they cannot lock themselves out.
   */
  async getWorkspaceRolePermissions(scope: TenantScope) {
    const { accountType, resellerType } = await this.accountKind(scope.tenantId);
    const ceiling = accountCeiling(accountType, resellerType);
    const roles = ['ADMIN', 'MANAGER', 'MARKETING_USER', 'AGENT'] as const;
    const settings = await this.prisma.tenantSettings.findUnique({
      where:  { tenantId: scope.tenantId },
      select: { roleOverrides: true },
    });
    const stored = (settings?.roleOverrides as Record<string, Record<string, boolean>> | null) ?? {};

    const matrix = [];
    for (const role of roles) {
      const platformOnly = await this.platformRoleOverrides(accountType, role);
      const principal = { role, accountType, resellerType };
      matrix.push({
        role,
        permissions: ceiling.map((permission) => ({
          permission,
          byDefault: resolvePermission(principal, permission, platformOnly, new Map()),
          override:  typeof stored[role]?.[permission] === 'boolean' ? stored[role][permission] : null,
        })),
      });
    }
    return { permissions: ceiling, matrix };
  }

  async setWorkspaceRolePermissions(
    scope: TenantScope,
    changes: { role: string; permission: string; allowed: boolean | null }[],
  ) {
    if (!Array.isArray(changes) || !changes.length) return { success: true, updated: 0 };
    if (changes.length > 300) throw new BadRequestException('Too many changes at once');

    const { accountType, resellerType } = await this.accountKind(scope.tenantId);
    const ceiling = new Set<string>(accountCeiling(accountType, resellerType));
    const roles = new Set(['ADMIN', 'MANAGER', 'MARKETING_USER', 'AGENT']);

    const settings = await this.prisma.tenantSettings.findUnique({
      where:  { tenantId: scope.tenantId },
      select: { roleOverrides: true },
    });
    const next: Record<string, Record<string, boolean>> = {
      ...((settings?.roleOverrides as Record<string, Record<string, boolean>> | null) ?? {}),
    };

    for (const change of changes) {
      if (!roles.has(change.role) || !ceiling.has(change.permission)) {
        throw new BadRequestException('That permission cannot be set for this account');
      }
      if (change.allowed !== true && change.allowed !== false && change.allowed !== null) {
        throw new BadRequestException('Each change must be allowed, denied, or default');
      }
      const bucket = { ...(next[change.role] ?? {}) };
      if (change.allowed === null) delete bucket[change.permission];
      else bucket[change.permission] = change.allowed;
      if (Object.keys(bucket).length) next[change.role] = bucket;
      else delete next[change.role];
    }

    await this.prisma.tenantSettings.upsert({
      where:  { tenantId: scope.tenantId },
      create: { tenantId: scope.tenantId, roleOverrides: next as object },
      update: { roleOverrides: next as object },
    });
    this.permissions.invalidate();
    return { success: true, updated: changes.length };
  }

  /** Platform role rows only, so the grid can show "default" as what the platform set. */
  private async platformRoleOverrides(accountType: string, role: string) {
    const rows = await this.prisma.rolePermission.findMany({
      where:  { accountType: accountType as any, role: role as any },
      select: { accountType: true, role: true, permission: true, allowed: true },
    }).catch(() => []);
    return new Map(rows.map(r => [`${r.accountType}:${r.role}:${r.permission}`, r.allowed]));
  }

  /** The workspace's account kind, which sets the permission ceiling. */
  private async accountKind(tenantId: string) {
    const tenant = await this.prisma.tenant.findUnique({
      where:  { id: tenantId },
      select: { accountType: true, resellerType: true },
    });
    return {
      accountType:  (tenant?.accountType as string | undefined) ?? 'CLIENT',
      resellerType: (tenant?.resellerType as string | null | undefined) ?? null,
    };
  }

}
