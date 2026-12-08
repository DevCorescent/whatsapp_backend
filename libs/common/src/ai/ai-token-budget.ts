/**
 * Whether this account may spend any more AI tokens, and why not when it may not.
 *
 * AI used to be capped in "credits", meaning one per request — which is not a unit of
 * anything. One auto-reply with the knowledge base attached costs ten times what an
 * answer check does, and a plan priced in requests charges the same for both. There was
 * also no way to say "unlimited for this account", nothing to stop one conversation
 * spending a whole month's allowance, and no way to hand somebody tokens for free.
 *
 * Three things are checked, cheapest first:
 *   1. the per-account exemption a super-admin can set
 *   2. the plan's period limit, plus any tokens granted on top
 *   3. the plan's per-conversation ceiling
 *
 * Fails open, and says so. A budget lookup that throws must not silence a business's
 * assistant — being unable to read a limit is our problem, not theirs. But failing open
 * *silently* is worse than having no cap at all, because the cap then looks like it is
 * working and nobody finds out until the bill: so the verdict carries the error and the
 * caller logs it.
 */

export interface AiTokenBudgetReader {
  subscription: { findUnique(args: any): Promise<any | null> };
  // Loosely typed on purpose: Prisma's own aggregate return type is generic over the
  // argument, and pinning it here makes the real client fail to satisfy the interface.
  aiUsage: { aggregate(args: any): Promise<any> };
}

export interface AiTokenVerdict {
  allowed: boolean;
  /** Said plainly, for the log and for the screen that shows why nothing was sent. */
  reason?: string;
  /** What is left in the period, or null when the account is unlimited. */
  remaining: number | null;
  /** Set when the limit could not be read, so the "allowed" above is a guess. */
  error?: string;
  /** How the verdict was reached, for the log when something looks wrong. */
  how?: string;
}

const UNLIMITED: AiTokenVerdict = { allowed: true, remaining: null };

export async function aiTokenBudget(
  prisma: AiTokenBudgetReader,
  tenantId: string,
  conversationId?: string | null,
): Promise<AiTokenVerdict> {
  try {
    const sub = await prisma.subscription.findUnique({
      where: { tenantId },
      select: {
        aiTokensUsed: true,
        aiTokensGranted: true,
        aiTokensUnlimited: true,
        aiCreditsPeriodStart: true,
        plan: { select: { aiTokenLimit: true, aiTokensPerChat: true } },
      },
    });

    // No subscription row at all is not a reason to stop answering customers.
    if (!sub) return { ...UNLIMITED, how: 'no subscription row' };
    if (sub.aiTokensUnlimited) return { ...UNLIMITED, how: 'account set to unlimited' };

    const limit = sub.plan?.aiTokenLimit ?? 0;
    const perChat = sub.plan?.aiTokensPerChat ?? 0;

    // ── the period allowance ────────────────────────────────────────────────
    // 0 is the sentinel every other cap in this schema uses for "unlimited", and it is
    // also the default, so a plan nobody has configured does not suddenly go quiet.
    let remaining: number | null = null;
    if (limit > 0) {
      const allowance = limit + (sub.aiTokensGranted ?? 0);
      remaining = allowance - (sub.aiTokensUsed ?? 0);
      if (remaining <= 0) {
        return {
          allowed: false,
          remaining: 0,
          reason:
            `AI tokens for this period are used up (${sub.aiTokensUsed} of ${allowance}). ` +
            `Buy more, or raise the limit on the plan.`,
        };
      }
    }

    // ── the per-conversation ceiling ────────────────────────────────────────
    if (perChat > 0 && conversationId) {
      const spent = await prisma.aiUsage.aggregate({
        where: { conversationId },
        _sum: { totalTokens: true },
      });
      const used = Number(spent?._sum?.totalTokens ?? 0) || 0;
      if (used >= perChat) {
        return {
          allowed: false,
          remaining,
          reason:
            `This chat has used its AI allowance (${used} of ${perChat} tokens). ` +
            `An agent can carry on with it by hand.`,
        };
      }
    }

    return {
      allowed: true,
      remaining,
      how: `limit=${limit} perChat=${perChat} used=${sub.aiTokensUsed} granted=${sub.aiTokensGranted}`,
    };
  } catch (err) {
    return { ...UNLIMITED, error: (err as Error)?.message ?? String(err) };
  }
}
