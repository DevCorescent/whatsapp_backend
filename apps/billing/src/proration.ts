import type { BillingCycle } from './renewal-period';

const CYCLE_DAYS: Record<BillingCycle, number> = { MONTHLY: 30, ANNUAL: 365 };
const DAY_MS = 86_400_000;

type Priced = { priceMonthly: number; priceAnnual: number };
interface Period { cycle: BillingCycle; periodStart: Date; periodEnd: Date; now: Date }

/** What a plan costs per cycle, in paise. */
export function planPriceMinor(plan: Priced, cycle: BillingCycle): number {
  return Math.round(Number(cycle === 'ANNUAL' ? plan.priceAnnual : plan.priceMonthly) * 100);
}

function unusedFraction({ periodStart, periodEnd, now }: Period): number {
  const total = periodEnd.getTime() - periodStart.getTime();
  if (total <= 0) return 0;
  return Math.min(1, Math.max(0, (periodEnd.getTime() - now.getTime()) / total));
}

/** Money turned into time on a plan, starting now. */
export function periodBoughtBy(valueMinor: number, plan: Priced, cycle: BillingCycle, now: Date) {
  const days = Math.max(1, Math.round((valueMinor / planPriceMinor(plan, cycle)) * CYCLE_DAYS[cycle]));
  return { days, periodEnd: new Date(now.getTime() + days * DAY_MS) };
}

export function unusedValueMinor(plan: Priced, period: Period): number {
  return Math.round(planPriceMinor(plan, period.cycle) * unusedFraction(period));
}

/**
 * Moving between paid plans part-way through a period.
 *
 * Up: pay the difference for the unused time; the renewal date stays. Down: nothing to
 * pay, and what was already paid buys more days at the cheaper rate.
 */
export function quoteChange(current: Priced, target: Priced, period: Period) {
  const creditMinor = unusedValueMinor(current, period);
  if (planPriceMinor(target, period.cycle) >= planPriceMinor(current, period.cycle)) {
    return {
      kind: 'UPGRADE' as const,
      creditMinor,
      amountDueMinor: Math.max(0, unusedValueMinor(target, period) - creditMinor),
      periodStart: period.periodStart, periodEnd: period.periodEnd, grantedDays: null,
    };
  }
  const bought = periodBoughtBy(creditMinor, target, period.cycle, period.now);
  return {
    kind: 'DOWNGRADE' as const,
    creditMinor,
    amountDueMinor: 0,
    periodStart: period.now, periodEnd: bought.periodEnd, grantedDays: bought.days,
  };
}
