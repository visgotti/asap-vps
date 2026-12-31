// What `npm run test:live -- ...` runs: the settings the suites read
// (src/testing/live.ts) and the files jest is given. A name it does not know is
// refused before anything runs: a typo must neither rent nor pass for a run.

import { spawnSync } from 'child_process';
import { readdirSync } from 'fs';
import { join } from 'path';
import { LIVE_SUITES, liveRun } from './live';
import { LIVE_TARGETS } from '../src/testing/live';

const ROOT = join(__dirname, '..');
/** Every live suite there is, as jest sees it: its absolute path. */
const FILES = ['DigitalOcean', 'LambdaCloud', 'RunPod', 'Scaleway', 'VastAI'].map((folder) => join(ROOT, 'src', 'Providers', folder))
    .flatMap((dir) => readdirSync(dir).filter((f) => f.endsWith('.live.spec.ts')).map((f) => join(dir, f)));

describe('npm run test:live', () => {
    it('targets run every suite of theirs; the options are the settings the suites read', () => {
        expect(liveRun(['runpod', 'vast'])).toEqual({ env: { ASAP_VPS_LIVE: 'runpod,vast' }, patterns: [] });
        expect(liveRun(['all', '--free'])).toEqual({ env: { ASAP_VPS_LIVE: 'all', ASAP_VPS_LIVE_FREE: '1' }, patterns: [] });
        expect(liveRun(['--max-price', '1.5', 'scaleway', '--no-images'])).toEqual({ env: { ASAP_VPS_LIVE: 'scaleway', ASAP_VPS_LIVE_MAX_PRICE: '1.5', ASAP_VPS_LIVE_IMAGES: '0' }, patterns: [] });
    });

    it('a suite named with its target runs alone: its pattern is its own file, not one whose name begins the same', () => {
        expect(FILES.length).toBeGreaterThanOrEqual(30);
        expect(LIVE_SUITES).toHaveLength(FILES.length);
        for (const suite of LIVE_SUITES) {
            const { env, patterns } = liveRun(['digitalocean-cpu', suite]);
            expect(env).toEqual({ ASAP_VPS_LIVE: 'digitalocean-cpu' });
            expect(FILES.filter((f) => new RegExp(patterns[0], 'i').test(f)).map((f) => f.split('/').pop())).toEqual([`${suite}.live.spec.ts`]);
        }
        expect(liveRun(['digitalocean-cpu', 'DigitalOceanVolumes', 'DigitalOceanShares']).patterns).toEqual(['/DigitalOceanVolumes\\.live\\.spec\\.ts$', '/DigitalOceanShares\\.live\\.spec\\.ts$']);
    });

    it('refuses a name it does not know, a suite without its target, and a price that is none', () => {
        expect(() => liveRun(['runpd'])).toThrow(/^"runpd" is no target, suite or option\n/);
        expect(() => liveRun(['runpod', 'RunPodVolume'])).toThrow(/^"RunPodVolume" is no target, suite or option\n/);
        expect(() => liveRun(['runpod', '--fre'])).toThrow(/^"--fre" is no target, suite or option\n/);
        expect(() => liveRun([])).toThrow(/^name what may rent\n/);
        expect(() => liveRun(['RunPodVolumes'])).toThrow(/^name what may rent\n/);
        for (const price of [[], ['cheap'], ['0'], ['--free']]) expect(() => liveRun(['runpod', '--max-price', ...price])).toThrow(/^--max-price takes a price in USD per hour/);
    });

    it('as a command, a refusal names every target there is and runs nothing', () => {
        const run = spawnSync(process.execPath, [require.resolve('ts-node/dist/bin.js'), '--transpile-only', 'scripts/live.ts', 'runpd'], { cwd: ROOT, encoding: 'utf8' });
        expect([run.status, run.stdout]).toEqual([2, '']);
        expect(run.stderr).toContain(`targets: ${LIVE_TARGETS.join(', ')}, all\n`);
    });
});
