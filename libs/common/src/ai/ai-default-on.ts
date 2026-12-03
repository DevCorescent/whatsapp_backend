/**
 * Does a new conversation start with the assistant answering?
 *
 * Three switches gate an AI reply: the workspace's `aiEnabled`, its `autoReply`, and the
 * per-chat `isAiActive` toggle an agent uses to take one conversation off the bot. Every
 * place that creates a conversation hard-coded that third one to `false` — so a workspace
 * with AI auto-reply switched on still answered nobody, because every thread arrived with
 * the bot already turned off and somebody had to open the chat and flip it by hand.
 *
 * The per-chat toggle is for taking over a conversation, not for being the default state
 * of every conversation. So it now starts as whatever the workspace says, and an agent
 * switching it off still wins for that one chat.
 *
 * Read from both levels because that is how the reply path reads it: a setting on the
 * business, or on the tenant, turns it on.
 */

export interface AiDefaultReader {
  business: { findUnique(args: any): Promise<{ aiEnabled: boolean; autoReply: boolean } | null> };
  tenantSettings: { findUnique(args: any): Promise<{ aiEnabled: boolean; autoReply: boolean } | null> };
}

export async function aiAnswersByDefault(
  prisma: AiDefaultReader,
  tenantId: string,
  businessId: string,
): Promise<boolean> {
  try {
    const [business, tenant] = await Promise.all([
      prisma.business.findUnique({
        where:  { id: businessId },
        select: { aiEnabled: true, autoReply: true },
      }),
      prisma.tenantSettings.findUnique({
        where:  { tenantId },
        select: { aiEnabled: true, autoReply: true },
      }),
    ]);

    const aiEnabled = Boolean(business?.aiEnabled || tenant?.aiEnabled);
    const autoReply = Boolean(business?.autoReply || tenant?.autoReply);
    return aiEnabled && autoReply;
  } catch {
    // A conversation must still be created if this lookup fails; off is the safe answer,
    // because a bot that stays quiet is recoverable and one that should not have spoken
    // is not.
    return false;
  }
}
