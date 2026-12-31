// Scaleway as a VPS host against the live API: its Instance types without
// GPUs and the Project's SSH keys, then one small Instance
// (STARDUST1-S, about EUR 0.0006 an hour) created with a key, logged into over
// SSH both ways, and deleted, verified, its Block Storage volume with it. Runs
// only when asked, with the secret key and the Project in .env.test (or
// ~/.config/asap-vps/credentials.env):
//   npm run test:live -- scaleway-vps ScalewayVps
// What the run creates is named after it, deleted at the end, and watched by
// the watchdog (src/testing/live.ts) in case the run dies.

import { writeFileSync } from 'fs';
import { MACHINE_TYPES, REGION_TYPES } from '../../constants';
import { RemoteMachine } from '../../Core/RemoteMachine';
import { createSSHKeyPair, sshKeyFingerprint } from '../../Core/utils';
import { AuthError } from '../../errors';
import { deleteRunKeys, liveOptions, liveRequested, loadCredentials, newRunName, runMatcher, sshRun, startWatchdog, sweepLeftovers, teardown, trackSSHKeys } from '../../testing/live';
import type { SSHKeyPair } from '../../types';
import { SCALEWAY_ENUMS } from './mappers';
import { Scaleway } from './Scaleway';
import type { ScalewayZone } from './types';

const requested = liveRequested('scaleway-vps');
const { freeOnly } = liveOptions();
const paid = freeOnly ? it.skip : it;
/** The smallest Instance type, and the zones to look for stock of it in. */
const SIZE = 'STARDUST1-S';
const ZONES: ScalewayZone[] = ['fr-par-1', 'nl-ams-1', 'pl-waw-2'];
const SSH_RETRY = { maxRetries: 30, retryTimeout: 10_000 };

(requested ? describe : describe.skip)(`Scaleway as a VPS host: every method, against the live API${
    requested ? '' : ' (npm run test:live -- scaleway-vps runs it: it creates a real Instance)'}`, () => {
    const runName = newRunName();
    const run = runMatcher(runName);
    let vps: Scaleway;
    /** The same account through Scaleway, which lists and deletes every Instance: the teardown. */
    let account: Scaleway;
    let watchdog: { doneFile: string } | undefined;
    let keys: SSHKeyPair;
    /** Every key the run registers through `vps`: deleted by id at the end, and checked gone (a Project's keys reach every server it boots). */
    let keyIds = new Set<string>();
    /** The key was refused before anything ran: nothing to tear down. */
    let refused = false;

    beforeAll(async () => {
        loadCredentials();
        const apiKey = process.env.SCW_SECRET_KEY?.trim();
        const projectId = process.env.SCW_DEFAULT_PROJECT_ID?.trim();
        if (!apiKey) throw new Error('ASAP_VPS_LIVE asks for scaleway-vps, but SCW_SECRET_KEY is not set');
        if (!projectId) throw new Error('ASAP_VPS_LIVE asks for scaleway-vps, but SCW_DEFAULT_PROJECT_ID is not set (the Project the Instance is created in)');
        const params = { apiKey, projectId, zones: process.env.SCW_ZONES?.trim() || undefined };
        vps = new Scaleway(params);
        account = new Scaleway(params);
        keyIds = trackSSHKeys(vps);
        try {
            await account.listServers();
        } catch (e) {
            if (!(e instanceof AuthError)) throw e;
            refused = true;
            throw new Error(`SCW_SECRET_KEY is refused by Scaleway, so nothing was tried: ${e.message}`);
        }
        if (!freeOnly) {
            expect(await sweepLeftovers(account)).toEqual([]);
            watchdog = await startWatchdog('scaleway', runName, Date.now() + 60 * 60_000);
        }
    }, 10 * 60_000);

    afterAll(async () => {
        if (!account || refused) return;
        const left = await teardown(account, run);
        const keyLeft = await deleteRunKeys(account, run, { ids: keyIds, rounds: 10 });
        if (watchdog && !left.length && !keyLeft.length) writeFileSync(watchdog.doneFile, 'done\n');
        expect({ servers: left, keys: keyLeft }).toEqual({ servers: [], keys: [] });
    }, 15 * 60_000);

    it('offers its Instance types without GPUs, lists the Project\'s keys, and maps the library\'s enums onto zones and Marketplace labels Scaleway has', async () => {
        const offers = await vps.listOffers({ kind: 'cpu', includeUnavailable: true });
        expect(offers.find((o) => o.id === SIZE)).toMatchObject({ gpuCount: 0, vendor: null });
        for (const k of await vps.listSSHKeys()) expect(k).toEqual({ provider: 'scaleway', id: expect.any(String), name: expect.any(String), publicKey: expect.any(String), fingerprint: expect.stringMatching(/^SHA256:/) });
        // The zones REGION_TYPES maps onto are zones the account reads.
        for (const r of [REGION_TYPES.FRANCE_PARIS_1, REGION_TYPES.NETHERLANDS_AMSTERDAM, REGION_TYPES.POLAND_WARSAW_2, REGION_TYPES.ITALY_MILAN] as const) {
            expect(vps.api.zones).toContain(SCALEWAY_ENUMS.regions[r]);
        }
        // The labels MACHINE_TYPES maps onto are Marketplace's own.
        const labels = (await vps.api.listMarketplaceImages()).map((i) => i.label);
        for (const t of [MACHINE_TYPES.UBUNTU_24, MACHINE_TYPES.UBUNTU_22, MACHINE_TYPES.UBUNTU_20] as const) expect(labels).toContain(SCALEWAY_ENUMS.machines[t]);
        for (const t of [MACHINE_TYPES.UBUNTU_24, MACHINE_TYPES.UBUNTU_22] as const) expect(labels).toContain(SCALEWAY_ENUMS.cudaMachines[t]);
    }, 5 * 60_000);

    it('addSSHKey registers a key once and returns that registration for the same key again; deleteSSHKey removes it', async () => {
        keys = await createSSHKeyPair();
        const before = (await vps.api.listSSHKeys()).map((k) => k.id).sort();
        const key = await vps.addSSHKey(keys.publicKey, runName);
        expect(key).toMatchObject({ name: runName, publicKey: keys.publicKey.trim(), fingerprint: sshKeyFingerprint(keys.publicKey) });
        expect((await vps.addSSHKey(keys.publicKey, `${runName}-again`)).id).toBe(key.id);
        expect((await vps.listSSHKeys()).filter((s) => s.id === key.id)).toHaveLength(1);
        await vps.deleteSSHKey(key);
        // Gone already is deleted, by its id as by its record.
        await expect(vps.deleteSSHKey(key.id)).resolves.toBeUndefined();
        expect((await vps.api.listSSHKeys()).map((k) => k.id).sort()).toEqual(before);
    }, 5 * 60_000);

    paid('createServer: an Instance with the Project\'s key, its IP waited for; SSH logs in as root, by the server and by its address; restartServer boots it again; deleteServer is idempotent and leaves no volume', async () => {
        const stock = await Promise.all(ZONES.filter((z) => vps.api.zones.includes(z)).map(async (z) => ({ z, a: (await vps.api.availability(z))[SIZE] })));
        const zone = stock.find((s) => s.a === 'available' || s.a === 'scarce')?.z;
        if (!zone) throw new Error(`${SIZE} is not in stock in ${ZONES.join(', ')} right now`);
        const key = await vps.addSSHKey(keys.publicKey, runName);
        const pending = await vps.createServer({ name: runName, offer: SIZE, image: MACHINE_TYPES.UBUNTU_24, region: zone, sshKeys: [key] });
        const created = await vps.waitUntilRunning(pending, { intervalMs: 5000, timeoutMs: 10 * 60_000 });
        expect(created).toMatchObject({ id: expect.stringMatching(new RegExp(`^${zone}/`)), ip: expect.stringMatching(/^\d+\.\d+\.\d+\.\d+$/) });
        // Its Block Storage volumes, which terminate only detaches: they must be gone at the end.
        const held = Object.values((await account.getServer(created.id))!.raw.volumes).filter((v) => v.volume_type === 'sbs_volume').map((v) => v.id);
        expect(held.length).toBeGreaterThan(0);
        const BOOT_ID = 'cat /proc/sys/kernel/random/boot_id';
        const [uid, bootId] = (await sshRun(created, keys.privateKey, `id -u; ${BOOT_ID}`, SSH_RETRY)).split('\n');
        expect(uid).toBe('0');
        expect(bootId).toMatch(/^[0-9a-f-]{36}$/);
        // A running server it reads as it is (a repeat of what waitUntilRunning waited for).
        expect(await vps.waitUntilRunning(created.id)).toMatchObject({ status: 'running', raw: { state: 'running' } });
        // restartServer is the reboot action: the machine comes up again with another boot id (a bare id names it as well).
        await vps.restartServer(created.id.split('/')[1]);
        const end = Date.now() + 10 * 60_000;
        let again = bootId;
        while (again === bootId && Date.now() < end) {
            await new Promise((r) => setTimeout(r, 10_000));
            again = await sshRun(created, keys.privateKey, BOOT_ID, { maxRetries: 3, retryTimeout: 10_000 }).catch(() => bootId);
        }
        expect(again).not.toBe(bootId);
        expect(await vps.waitUntilRunning(created.id, { intervalMs: 5000, timeoutMs: 5 * 60_000 })).toMatchObject({ status: 'running' });
        const machine = await RemoteMachine.connect({ host: created.ip as string }, { privateKey: keys.privateKey, retry: SSH_RETRY });
        try {
            expect((await machine.run('echo ok')).stdout).toBe('ok');
        } finally {
            await machine.close();
        }
        await vps.deleteServer(created);
        const gone = await account.getServer(created.id);
        expect(gone).toBeNull();
        await expect(vps.deleteServer(created.id)).resolves.toBeUndefined();
        // terminate only detaches Block Storage volumes: none of this Instance's may be left billing.
        for (const id of held) expect(await vps.api.getBlockVolume(zone, id)).toBeNull();
        await vps.deleteSSHKey(key);
    }, 30 * 60_000);
});
