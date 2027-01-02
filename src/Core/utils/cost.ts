// What time on a server costs: its rate per hour, applied to how long it was
// billed, counted the way its provider counts (per second, per minute, per
// hour, with a minimum, and a cap on a month). An estimate: the provider's
// invoice is the truth, and disks, bandwidth and addresses bill on top of a
// server's rate.

import type { Billing, CostEstimate, Server } from '../../types';

/** Per second with no minimum: what an estimate counts when a provider states nothing. */
export const PER_SECOND: Billing = Object.freeze({ incrementSeconds: 1, minimumSeconds: 0 });

/** How much of `seconds` from `from` (epoch ms) is over `cap` in a calendar month (UTC), all its months together. */
function overMonthlyCap(from: number, seconds: number, cap: number): number {
    const end = from + seconds * 1000;
    let over = 0;
    for (let at = from; at < end;) {
        const d = new Date(at);
        const next = Math.min(end, Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1));
        over += Math.max(0, next - at - cap * 1000);
        at = next;
    }
    return over / 1000;
}

/**
 * What `pricePerHour` comes to from `from` to `to` (epoch ms): the time between
 * them rounded up to the billing increment, never under its minimum time or
 * minimum charge, and no more of any calendar month than its monthly cap. With
 * a cap, when it runs matters as well as how long: 30 days from the 1st can be
 * over it, and the same 30 days from the 17th are not.
 */
export function estimateCost(pricePerHour: number, from: number, to: number, billing: Billing = PER_SECOND): CostEstimate {
    if (!(pricePerHour >= 0)) throw new Error(`a price per hour is a number of USD, not ${pricePerHour}`);
    // A moment beyond what a Date holds is in no month.
    if ([from, to].some((t) => Number.isNaN(new Date(t).getTime()))) throw new Error('a cost is estimated between two epoch-ms times');
    const step = Math.max(1, billing.incrementSeconds);
    const elapsed = Math.max(0, (to - from) / 1000);
    const counted = Math.max(billing.minimumSeconds, Math.ceil(elapsed / step) * step);
    const billedSeconds = counted - overMonthlyCap(from, counted, billing.monthlyCapSeconds ?? Infinity);
    return { usd: Math.max(billing.minimumUsd ?? 0, (pricePerHour * billedSeconds) / 3600), pricePerHour, from, to, billedSeconds };
}

/**
 * What a server's current run has cost by `at` (default now): its
 * `pricePerHour` from its `billingStartedAt`, counted by its `billing`. null
 * when its provider reports no rate or no start for it, or it is terminated (a
 * stopped server that bills only its disk has no current run, and a deleted one
 * none at all).
 */
export function estimateServerCost(server: Server, at = Date.now()): CostEstimate | null {
    if (server.status === 'terminated' || server.pricePerHour === undefined || server.billingStartedAt === undefined) return null;
    return estimateCost(server.pricePerHour, server.billingStartedAt, at, server.billing);
}
