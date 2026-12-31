// The code blocks of a docs page. A ```ts block is an editor; its info string says how it behaves:
//
//   ```ts run title="Rent a droplet"   an editor with a Run button: executed in the sandbox (and by `npm run check`)
//   ```ts                              an editor with completions; type-checked by `npm run check`
//   ```ts error                        an editor that must have a type error: what the compiler refuses (checked: it does fail)
//   ```ts static                       highlighted only: pseudo-code, or a fragment that is not a program
//   ```ts run on="volumes"             one program for every provider with that capability (several names: with all of them; "compute": every
//                                      provider). The page has a picker that changes the id its createProvider("...") names, and the check
//                                      compiles, and runs, it for each.
//   ```bash / ```json / ...            highlighted only
//
// Shared by the site (which renders them) and by the check (which compiles and runs them), so what the page shows is what was verified.

export type Fence = {
    /** `<page>#<n>`, n counting the page's blocks from 1. */
    id: string,
    lang: string,
    flags: Set<string>,
    attrs: Record<string, string>,
    code: string,
};

/** What a ts block's flags make of it. */
export type SnippetKind = 'run' | 'edit' | 'error' | 'static';

export function parseInfo(info: string): { lang: string, flags: Set<string>, attrs: Record<string, string> } {
    const attrs: Record<string, string> = {};
    const rest = info.replace(/(\w+)="([^"]*)"/g, (_m, k: string, v: string) => {
        attrs[k] = v;
        return '';
    });
    const [lang = '', ...flags] = rest.trim().split(/\s+/).filter(Boolean);
    return { lang, flags: new Set(flags), attrs };
}

export function kindOf(f: Pick<Fence, 'lang' | 'flags'>): SnippetKind {
    if (f.lang !== 'ts' && f.lang !== 'typescript') return 'static';
    if (f.flags.has('static')) return 'static';
    if (f.flags.has('error')) return 'error';
    if (f.flags.has('run')) return 'run';
    return 'edit';
}

/** What each provider declares (capabilities.json): its name, and its capabilities by theirs. */
export type Providers = Record<string, { name: string, capabilities: Record<string, any> }>;

/** The ids of the providers an `on="..."` block is for: the ones with every capability it names; none for a block that is not one program for several. */
export function providersOf(f: Pick<Fence, 'attrs'>, providers: Providers): string[] {
    const names = f.attrs.on?.split(/\s+/).filter(Boolean);
    return names?.length ? Object.keys(providers).filter((id) => names.every((c) => providers[id].capabilities[c] !== undefined)) : [];
}

/** The provider `code` makes: the id its createProvider("...") names. */
const PROVIDER_ID = /(?<=\bcreateProvider\(")[a-z]+(?=")/g;

/** `code` as it is for provider `id`: the same program, but for the id. */
export function onProvider(code: string, id: string): string {
    return code.replace(PROVIDER_ID, id);
}

/** Whether `code` names the provider it runs on, for the picker to change. */
export const namesProvider = (code: string): boolean => new RegExp(PROVIDER_ID.source).test(code);

/** Every fenced block of a markdown source, in order. */
export function fencesOf(page: string, markdown: string): Fence[] {
    const out: Fence[] = [];
    const re = /^```([^\n]*)\n([\s\S]*?)^```[ \t]*$/gm;
    for (let m = re.exec(markdown); m; m = re.exec(markdown)) {
        out.push({ id: `${page}#${out.length + 1}`, ...parseInfo(m[1]), code: m[2].replace(/\n$/, '') });
    }
    return out;
}
