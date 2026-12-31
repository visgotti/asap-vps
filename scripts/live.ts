#!/usr/bin/env node
// Runs the live suites (*.live.spec.ts) against the real provider APIs, with
// the keys in .env.test or ~/.config/asap-vps/credentials.env. They rent real
// servers (billed), so a suite runs only when its target is named:
//
//   npm run test:live -- runpod vast                 every suite of those targets
//   npm run test:live -- runpod RunPodVolumes        one of a target's suites, by its file's name
//   npm run test:live -- all --free                  only what costs nothing: no server, no image
//   npm run test:live -- lambda --max-price 2        the most a rented GPU may cost, USD per hour (default 1)
//   npm run test:live -- scaleway --no-images        without the image phase (tens of minutes)
//
// Each becomes the setting the suites read (src/testing/live.ts), which the
// workflows set themselves (.github/workflows/live.yml).

import { spawnSync } from 'child_process';
import { readdirSync } from 'fs';
import { basename, join } from 'path';
import { LIVE_TARGETS } from '../src/testing/live';

const ROOT = join(__dirname, '..');
const USAGE = 'usage: npm run test:live -- <target...> [suite...] [--free] [--max-price <USD per hour>] [--no-images]';

/** Every live suite, by its file's name ('RunPodVolumes'). */
export const LIVE_SUITES = readdirSync(join(ROOT, 'src', 'Providers'), { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.live.spec.ts')).map((f) => basename(f, '.live.spec.ts')).sort();

/** What a command line asks for: the settings the suites read, and the files to run (jest's path patterns; none is every file). */
export function liveRun(args: readonly string[]): { env: Record<string, string>, patterns: string[] } {
    const targets: string[] = [];
    const patterns: string[] = [];
    const env: Record<string, string> = {};
    const rest = [...args];
    for (let a = rest.shift(); a !== undefined; a = rest.shift()) {
        if (a === '--free') env.ASAP_VPS_LIVE_FREE = '1';
        else if (a === '--no-images') env.ASAP_VPS_LIVE_IMAGES = '0';
        else if (a === '--max-price') {
            const price = rest.shift();
            if (!(Number(price) > 0)) throw new Error(`--max-price takes a price in USD per hour, e.g. 1.5\n${USAGE}`);
            env.ASAP_VPS_LIVE_MAX_PRICE = price!;
        } else if (a === 'all' || LIVE_TARGETS.includes(a)) targets.push(a);
        else if (LIVE_SUITES.includes(a)) patterns.push(`/${a}\\.live\\.spec\\.ts$`);
        else throw new Error(`"${a}" is no target, suite or option\n${USAGE}\ntargets: ${LIVE_TARGETS.join(', ')}, all\nsuites: ${LIVE_SUITES.join(', ')}`);
    }
    if (!targets.length) throw new Error(`name what may rent\n${USAGE}\ntargets: ${LIVE_TARGETS.join(', ')}, all`);
    return { env: { ASAP_VPS_LIVE: targets.join(','), ...env }, patterns };
}

if (require.main === module) {
    try {
        const { env, patterns } = liveRun(process.argv.slice(2));
        const jest = [require.resolve('jest/bin/jest'), '--config', 'jest.live.config.js', ...patterns];
        process.exitCode = spawnSync(process.execPath, jest, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, ...env } }).status ?? 1;
    } catch (e) {
        console.error((e as Error).message);
        process.exitCode = 2;
    }
}
