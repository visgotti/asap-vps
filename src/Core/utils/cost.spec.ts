import type { Server } from '../../types';
import { estimateCost, estimateServerCost, PER_SECOND } from './cost';

const T0 = Date.parse('2026-10-02T12:00:00Z');
const at = (seconds: number) => T0 + seconds * 1000;

describe('estimateCost', () => {
    it('rate times billed time, counted per second by default', () => {
        expect(estimateCost(3.6, T0, at(90))).toEqual({ usd: 0.09, pricePerHour: 3.6, from: T0, to: at(90), billedSeconds: 90 });
        expect(estimateCost(1, T0, at(3600)).usd).toBeCloseTo(1, 12);
        // A moment before its start bills nothing (clocks differ).
        expect(estimateCost(1, T0, at(-5))).toMatchObject({ usd: 0, billedSeconds: 0 });
    });

    it('rounds up to the increment, and never bills under the minimum time or charge', () => {
        const perMinute = { incrementSeconds: 60, minimumSeconds: 0 };
        expect(estimateCost(1.2, T0, at(61), perMinute)).toMatchObject({ billedSeconds: 120, usd: 0.04 });
        expect(estimateCost(1.2, T0, at(120), perMinute).billedSeconds).toBe(120);
        const perHour = { incrementSeconds: 3600, minimumSeconds: 0 };
        expect(estimateCost(0.5, T0, at(1), perHour)).toMatchObject({ billedSeconds: 3600, usd: 0.5 });
        // DigitalOcean: per second, at least 60 s or $0.01.
        const droplet = { incrementSeconds: 1, minimumSeconds: 60, minimumUsd: 0.01 };
        expect(estimateCost(0.76, T0, at(10), droplet).billedSeconds).toBe(60);
        expect(estimateCost(0.009, T0, at(600), droplet).usd).toBe(0.01);
        expect(PER_SECOND).toEqual({ incrementSeconds: 1, minimumSeconds: 0 });
    });

    it('refuses what is not a price or a time', () => {
        expect(() => estimateCost(-1, T0, at(1))).toThrow(/price per hour/);
        expect(() => estimateCost(Number.NaN, T0, at(1))).toThrow(/price per hour/);
        // Nanoseconds, say: a moment no calendar has, and so no month of.
        for (const t of [Number.NaN, Infinity, T0 * 1e6]) {
            expect(() => estimateCost(1, t, at(1))).toThrow('a cost is estimated between two epoch-ms times');
            expect(() => estimateCost(1, T0, t)).toThrow('a cost is estimated between two epoch-ms times');
        }
    });
});

describe('estimateCost where a month has a cap', () => {
    /** A bundled CPU droplet of DigitalOcean's: at most 672 hours (28 days) of a calendar month. */
    const plan = { incrementSeconds: 1, minimumSeconds: 60, minimumUsd: 0.01, monthlyCapSeconds: 672 * 3600 };
    /** What comes of a run from one moment to another at $1 an hour: the hours billed, in USD. */
    const hours = (from: string, to: string) => estimateCost(1, Date.parse(from), Date.parse(to), plan).usd;

    it('a whole month of 31 or 30 days, or of 29, is billed as 28; one of 28 is billed as it is', () => {
        expect(hours('2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z')).toBe(672);
        expect(hours('2027-04-01T00:00:00Z', '2027-05-01T00:00:00Z')).toBe(672);
        expect(hours('2028-02-01T00:00:00Z', '2028-03-01T00:00:00Z')).toBe(672);
        expect(hours('2027-02-01T00:00:00Z', '2027-03-01T00:00:00Z')).toBe(672);
        // The cap is reached at the end of the month's 28th day, and not before.
        expect([hours('2027-01-01T00:00:00Z', '2027-01-28T23:00:00Z'), hours('2027-01-01T00:00:00Z', '2027-01-29T00:00:00Z'), hours('2027-01-01T00:00:00Z', '2027-01-29T01:00:00Z')]).toEqual([671, 672, 672]);
    });

    it('a run that crosses a month\'s end is capped in each month by itself, and begins to bill again with the next', () => {
        // 744 hours of January come to 672, and one day of February to its 24.
        expect(hours('2027-01-01T00:00:00Z', '2027-02-02T00:00:00Z')).toBe(672 + 24);
        // 17 days of December, all of January, 14 days of February.
        expect(hours('2026-12-15T00:00:00Z', '2027-02-15T00:00:00Z')).toBe(17 * 24 + 672 + 14 * 24);
        // 29 and a half days of January are over it; 27 and a quarter of February are not.
        expect(hours('2027-01-02T12:00:00Z', '2027-02-28T06:00:00Z')).toBe(672 + 27.25 * 24);
        // A year: eleven months of more than 28 days, and February.
        expect(hours('2027-01-01T00:00:00Z', '2028-01-01T00:00:00Z')).toBe(12 * 672);
    });

    it('thirty days with a month\'s end in the middle are billed in full: it is a calendar month that has the cap, in UTC, not any thirty days', () => {
        expect(hours('2027-01-17T00:00:00Z', '2027-02-16T00:00:00Z')).toBe(720);
        // An hour before January by UTC is December's, whatever the clock says where it is asked: January is over its cap without it.
        expect(hours('2026-12-31T23:00:00Z', '2027-02-01T00:00:00Z')).toBe(1 + 672);
        expect(hours('2027-01-01T01:00:00+02:00', '2027-02-01T00:00:00Z')).toBe(1 + 672);
    });

    it('the amount is that of the hours billed: a $6 a month droplet costs $6 in January, where its 744 hours would be $6.64', () => {
        const [from, to] = [Date.parse('2027-01-01T00:00:00Z'), Date.parse('2027-02-01T00:00:00Z')];
        const { monthlyCapSeconds: _cap, ...uncapped } = plan;
        const e = estimateCost(0.00893, from, to, plan);
        expect(e).toEqual({ usd: expect.closeTo(6.00096, 10), pricePerHour: 0.00893, from, to, billedSeconds: 2_419_200 });
        expect(estimateCost(0.00893, from, to, uncapped).usd).toBeCloseTo(6.64392, 10);
    });

    it('with no month over it nothing changes: the increment and the minimums count as they do without one, across a month\'s end too', () => {
        const { monthlyCapSeconds: _cap, ...uncapped } = plan;
        const end = Date.parse('2027-02-01T00:00:00Z');
        for (const [from, to] of [[T0, at(0)], [T0, at(90)], [T0, at(90.4)], [end - 5000, end + 5000], [end - 1234, end + 86_400_567], [T0, at(-5)]]) {
            expect(estimateCost(0.5, from, to, plan)).toEqual(estimateCost(0.5, from, to, uncapped));
        }
        expect(estimateCost(0.5, end - 5000, end + 5000, plan)).toMatchObject({ billedSeconds: 60, usd: 0.01 });
        // Hours that are counted whole are capped in what they come to: 30 started hours of a month that bills 24 at most.
        expect(estimateCost(1, end, end + 29.5 * 3_600_000, { incrementSeconds: 3600, minimumSeconds: 0, monthlyCapSeconds: 86_400 })).toMatchObject({ billedSeconds: 86_400, usd: 24 });
    });
});

describe('estimateServerCost', () => {
    const server = (o: Partial<Server>): Server => ({ provider: 'p', id: 's', name: 'n', status: 'running', providerStatus: 'x', tags: [], raw: {}, ...o });

    it('the current run: from when its billing started, at its rate, counted its provider\'s way', () => {
        const s = server({ pricePerHour: 2.4, billingStartedAt: T0, billing: { incrementSeconds: 60, minimumSeconds: 0 } });
        expect(estimateServerCost(s, at(30))).toEqual({ usd: 0.04, pricePerHour: 2.4, from: T0, to: at(30), billedSeconds: 60 });
    });

    it('a run of months is capped in each of them, where its provider caps one', () => {
        const s = server({ pricePerHour: 2, billingStartedAt: Date.parse('2027-01-01T00:00:00Z'), billing: { incrementSeconds: 1, minimumSeconds: 60, monthlyCapSeconds: 672 * 3600 } });
        expect(estimateServerCost(s, Date.parse('2027-02-02T00:00:00Z'))).toMatchObject({ usd: 2 * (672 + 24), billedSeconds: 696 * 3600 });
    });

    it('null when the provider reports no rate or no start (a stopped server billing only its disk has no run)', () => {
        expect(estimateServerCost(server({ pricePerHour: 1 }), at(10))).toBeNull();
        expect(estimateServerCost(server({ billingStartedAt: T0 }), at(10))).toBeNull();
        // A deleted server bills nothing, whatever start it still reports (Lambda lists terminated instances a while).
        expect(estimateServerCost(server({ status: 'terminated', pricePerHour: 1, billingStartedAt: T0 }), at(10))).toBeNull();
    });
});
