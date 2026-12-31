// A platform's places as the library reads them: each one's own name, the
// regions of the library's (REGION_TYPES) that stand for it, and the country it
// is in (one of COUNTRY_TYPES, never a code ISO gives none: asCountry). Each
// provider's reference data (src/Providers/<Platform>/places.ts) is a list of
// these, and its translation table and its type of the regions it has are made
// from that list, so the three cannot disagree.

import { COUNTRY_TYPES, REGION_TYPES } from '../../constants';

/**
 * One of a platform's places, as the library reads it: the country it is in,
 * its own region of the library's (`place`), and the area it is in (`area`: its
 * city, state or country), where it has them: a place no new resource can be
 * made in has none.
 */
export type Place = { readonly country: COUNTRY_TYPES, readonly place?: REGION_TYPES, readonly area?: REGION_TYPES };

const COUNTRIES = new Set<string>(Object.values(COUNTRY_TYPES));

/** `code` as a country of the library's, where ISO 3166-1 alpha-2 gives a country that code ('US'); undefined for any other ('UK', 'EU', 'us'). */
export function asCountry(code: string | null | undefined): COUNTRY_TYPES | undefined {
    return COUNTRIES.has(code ?? '') ? code as COUNTRY_TYPES : undefined;
}

/** The regions of the library's that a platform has: every place's own and every area's. */
export type RegionPick<P extends Place> = (P extends { readonly place: infer M extends REGION_TYPES } ? M : never) | (P extends { readonly area: infer A extends REGION_TYPES } ? A : never);

/**
 * A platform's translation of the library's regions, made from its places: a
 * place's own region is that place, and an area's region is the area's first
 * place in the list (which lists them in the platform's own order).
 */
export function regionTable<P extends Place, O extends string>(places: readonly P[], own: (p: P) => O): Readonly<Record<RegionPick<P>, O>> {
    const table: Partial<Record<REGION_TYPES, O>> = {};
    for (const p of places) {
        if (p.place !== undefined) table[p.place] = own(p);
        if (p.area !== undefined && table[p.area] === undefined) table[p.area] = own(p);
    }
    return Object.freeze(table) as Readonly<Record<RegionPick<P>, O>>;
}
