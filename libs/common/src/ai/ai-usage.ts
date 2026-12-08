import type { LlmUsage } from './llm.service';

/**
 * Where a model call came from, so a bill can be read back by cause.
 *
 * ANSWER_CHECK is the cheap, frequent one: a few dozen tokens per customer reply, which
 * adds up differently from one long auto-reply and is worth telling apart.
 */
export type AiPurpose = 'AUTO_REPLY' | 'FLOW_AI' | 'ANSWER_CHECK' | 'QUALIFY' | 'MANUAL';

export interface AiUsageContext {
  tenantId: string;
  businessId: string;
  purpose: AiPurpose;
  conversationId?: string | null;
  leadId?: string | null;
  flowId?: string | null;
}

/** The slice of Prisma this needs, so callers are not forced to pass the whole client. */
export interface AiUsageWriter {
  aiUsage: { create(args: { data: Record<string, unknown> }): Promise<unknown> };
  subscription: { updateMany(args: any): Promise<unknown> };
}

/**
 * An `onUsage` callback that files the reading against a tenant.
 *
 * Returns void and swallows its own failures on purpose. This is a meter attached to work
 * already done and paid for; a write that fails must not turn a delivered reply into an
 * error, and must not be awaited in the path the customer is waiting on.
 *
 * ```ts
 * await this.llm.complete(messages, {
 *   onUsage: recordAiUsage(this.prisma, { tenantId, businessId, purpose: 'AUTO_REPLY' }),
 * });
 * ```
 */
export function recordAiUsage(
  prisma: AiUsageWriter,
  ctx: AiUsageContext,
): (usage: LlmUsage) => void {
  return (usage) => {
    void prisma.aiUsage
      .create({
        data: {
          tenantId:         ctx.tenantId,
          businessId:       ctx.businessId,
          purpose:          ctx.purpose,
          model:            usage.model,
          promptTokens:     usage.promptTokens,
          completionTokens: usage.completionTokens,
          totalTokens:      usage.totalTokens,
          conversationId:   ctx.conversationId ?? null,
          leadId:           ctx.leadId ?? null,
          flowId:           ctx.flowId ?? null,
        },
      })
      .catch(() => undefined);

    // The period counter the token limit is read against. Kept on the subscription
    // rather than summed from the log on every message: the log is append-only and
    // grows for ever, and this is read before every single AI call.
    void prisma.subscription
      .updateMany({
        where: { tenantId: ctx.tenantId },
        data:  { aiTokensUsed: { increment: usage.totalTokens } },
      })
      .catch(() => undefined);
  };
}

/**
 * What a thousand tokens costs, in paise, per model family.
 *
 * Blended per family — the prompt dominates this workload, so one rate per family is
 * closer than it looks — and rounded up from published list prices at roughly ₹88 to the
 * dollar, read off the provider's own model list rather than from memory. Prices move and
 * differ by provider, so this is a stated estimate rather than a
 * billing source of truth, and every figure built on it is labelled as an estimate where
 * it is shown. Rounded up rather than down on purpose: a cost that turns out lower than
 * quoted is a pleasant surprise, and the reverse is not.
 *
 * Change these here; nothing else holds a price.
 */
const PAISE_PER_1K: { match: RegExp; paise: number }[] = [
  // Most specific first: a Haiku generation can be ten times cheaper than the one
  // before it, so matching the family alone would be wrong by an order of magnitude.
  { match: /claude-haiku-5/i,            paise: 2 },
  { match: /claude.*haiku/i,             paise: 20 },
  { match: /claude-sonnet-5/i,           paise: 40 },
  { match: /claude.*sonnet/i,            paise: 55 },
  { match: /claude.*opus/i,              paise: 90 },
  { match: /gpt-4o-mini|4o-mini/i,       paise: 3 },
  { match: /gpt-4o|gpt-4\.1|gpt-5/i,     paise: 40 },
  { match: /gemini.*flash/i,             paise: 2 },
  { match: /gemini/i,                    paise: 15 },
  { match: /llama.*70b|llama-3\.3/i,     paise: 6 },
  { match: /llama.*8b|gemma|mistral/i,   paise: 1 },
];

/** A blended fallback for a model nobody has priced yet. */
const DEFAULT_PAISE_PER_1K = 5;

/** Estimated rupees for a token count on a given model. */
export function estimateRupees(totalTokens: number, model: string): number {
  const row = PAISE_PER_1K.find((r) => r.match.test(model));
  const paise = (row?.paise ?? DEFAULT_PAISE_PER_1K) * (totalTokens / 1000);
  return paise / 100;
}
