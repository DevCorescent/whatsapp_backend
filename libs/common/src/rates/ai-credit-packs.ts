/**
 * What extra AI credits cost, when a plan's monthly allowance runs out.
 *
 * A plan includes a number of AI replies per period and stops at it. Until now that was
 * the end of the matter: the account simply could not use AI again until the period
 * rolled over, with nothing to buy and no way to ask.
 *
 * Bought credits do not expire with the period. They are spent only after the plan's own
 * allowance is used up, and whatever is left carries into the next month — somebody who
 * paid for a thousand replies has a thousand replies, not a thousand replies before
 * Tuesday.
 *
 * Prices are in paise and are the platform's, not a reseller's. A reseller selling these
 * on at their own rate is a separate thing and does not exist yet.
 */

export interface AiCreditPack {
  id: string;
  /** Replies this pack adds. */
  credits: number;
  /** Price in paise. */
  priceMinor: number;
}

export const AI_CREDIT_PACKS: AiCreditPack[] = [
  { id: 'ai-500',   credits: 500,   priceMinor: 49_900 },
  { id: 'ai-2000',  credits: 2_000, priceMinor: 169_900 },
  { id: 'ai-10000', credits: 10_000, priceMinor: 749_900 },
];

export function aiCreditPack(id: string): AiCreditPack | undefined {
  return AI_CREDIT_PACKS.find((p) => p.id === id);
}
