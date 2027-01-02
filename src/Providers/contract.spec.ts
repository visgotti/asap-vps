// ONE scenario, every provider: each runs against a fake of its platform's
// REST API (src/testing/fakes, written from that platform's spec; the list is
// src/testing/subjects.ts) and must pass the same contract, for each
// capability it declares. The calls are the same for all of them, options and
// all, as they are for a caller who has not chosen one yet: a provider that
// maps a status word wrongly, reads "no stock" as a generic failure, drops an
// option or means another thing by it, or has a method its capabilities do not
// declare fails here, not on a rented GPU.

import { CAPABILITY_METHODS, CapabilityName, requireCapability, supports } from '../capabilities';
import { RemoteMachine } from '../Core/RemoteMachine';
import { canonicalGpu, sshKeyFingerprint } from '../Core/utils';
import { COUNTRY_TYPES, CUDA_TYPES, MACHINE_TYPES, REGION_COUNTRIES, REGION_TYPES } from '../constants';
import { AuthError, CapacityError, NotSupportedError, ProviderError } from '../errors';
import { commandLine, dockerStart, handedOver, testPublicKey } from '../testing/fakes/util';
import { fakeSSH } from '../testing/ssh';
import { CONTRACT_SUBJECTS, ContractSubject } from '../testing/subjects';
import type { VolumeKindTraits } from '../capabilities';
import type { ComputeKind, ContainerSpec, CreateServerOptions, GpuVendor, Offer, OfferQuery, Server } from '../types';
import type { Provider } from './registry';

const fast = { intervalMs: 0, timeoutMs: 5000 };
/** The contract rents GPUs: what each provider is first of all asked for. */
const GPU = { kind: 'gpu' } as const;
/** The key every server here is created with. */
const KEY = testPublicKey('contract');

/** The one create every provider takes: a name, an offer (or its id), a key that logs in, and what the test asks besides. */
async function rent(p: Provider, offer: Offer | string, o: Partial<CreateServerOptions> = {}): Promise<Server> {
    const key = await requireCapability(p, 'sshKeys').addSSHKey(KEY, 'contract');
    return p.createServer({ name: 'contract', offer, sshKeys: [key], ...o });
}

/** An image with a start of its own (its ENTRYPOINT and CMD), which a container of it keeps or replaces. */
const OWN_START = { image: 'ghcr.io/acme/app:1', entrypoint: ['/entry.sh', '--strict'], args: ['--help'] };
/** The ways to say what such a container runs, and the command line each comes to: the same on every platform, for a server's container and an endpoint's workers. */
const ENTRYPOINTS: Array<{ container: Pick<ContainerSpec, 'entrypoint' | 'command'>, runs: string[] }> = [
    { container: { entrypoint: ['python', '-u'], command: ['serve.py', '--port', '8000'] }, runs: ['python', '-u', 'serve.py', '--port', '8000'] },
    // The image's default command goes with its entrypoint: nothing of it is left.
    { container: { entrypoint: ['/start.sh'] }, runs: ['/start.sh'] },
    // No entrypoint at all: the command is the whole command line.
    { container: { entrypoint: [], command: ['serve', '--port', '8000'] }, runs: ['serve', '--port', '8000'] },
];
/** Entrypoints that name no program, and how each is refused. */
const NO_ENTRYPOINTS = [
    { entrypoint: [], refusal: 'container.entrypoint [] is no entrypoint at all, which leaves container.command to run: pass one' },
    { entrypoint: ['', 'serve'], refusal: 'container.entrypoint: the first word of what runs is the program, and it is empty (no entrypoint at all is [])' },
];

/** Where the servers that mount a volume of `kind` go: the subject's place for it, else the cheapest GPU offer, in its first region. */
async function volumePlace(subject: ContractSubject, p: Provider, kind: 'block' | 'shared'): Promise<{ offer: Offer, region: string }> {
    const placed = await subject.volumePlace?.(p, kind);
    if (placed) return placed;
    const [offer] = await p.listOffers(GPU);
    return { offer, region: offer.regions[0] };
}

/** `rent`, and the server once it runs. */
async function run(p: Provider, offer: Offer | string, o?: Partial<CreateServerOptions>): Promise<Server> {
    return p.waitUntilRunning(await rent(p, offer, o), fast);
}

describe.each(CONTRACT_SUBJECTS)('contract: $name', (subject) => {
    it('has exactly the methods its capabilities declare: every one of a declared capability, none of any other', () => {
        const { provider } = subject.make();
        const methods = provider as unknown as Record<string, unknown>;
        for (const c of Object.keys(CAPABILITY_METHODS) as CapabilityName[]) {
            for (const m of CAPABILITY_METHODS[c]) expect([c, m, typeof methods[m]]).toEqual([c, m, supports(provider, c) ? 'function' : 'undefined']);
        }
        expect(provider.capabilities.compute.gpu).toBe(true);
    });

    it('offers are well-formed, cheapest first, in stock by default', async () => {
        const { provider } = subject.make();
        const offers = await provider.listOffers(GPU);
        expect(offers.length).toBeGreaterThan(0);
        // The cheapest, field by field, as the fake's catalog record has it (subjects.ts says what each value comes from).
        const { raw: _raw, ...cheapest } = offers[0];
        expect(cheapest).toEqual(subject.cheapestGpuOffer);
        // Each offer once.
        expect(new Set(offers.map((o) => o.id)).size).toBe(offers.length);
        for (const o of offers) {
            expect(o.provider).toBe(provider.id);
            expect(o.id).toMatch(/\S/);
            expect(o.gpu).toMatch(/\S/);
            expect(['nvidia', 'amd']).toContain(o.vendor);
            expect(o.gpuCount).toBeGreaterThanOrEqual(1);
            expect(o.vramGb).toBeGreaterThan(0);
            expect(o.pricePerHour).toBeGreaterThan(0);
            expect(o.regions.length).toBeGreaterThan(0);
            expect(o.interruptible ?? false).toBe(false);
            expect(o.billing?.incrementSeconds).toBeGreaterThanOrEqual(1);
            expect(o.billing?.minimumSeconds).toBeGreaterThanOrEqual(0);
        }
        for (let i = 1; i < offers.length; i++) expect(offers[i - 1].pricePerHour).toBeLessThanOrEqual(offers[i].pricePerHour);
        const all = await provider.listOffers({ ...GPU, includeUnavailable: true });
        expect(all.length).toBeGreaterThan(offers.length);
        // A model asap-vps knows goes by its one name (a MIG slice's: the name and its profile) and its maker, whatever the platform calls it.
        for (const o of all) {
            const known = canonicalGpu(o.gpu);
            if (known) expect([o.id, o.gpu.replace(/ MIG \S+$/, ''), o.vendor]).toEqual([o.id, known.name, known.vendor]);
        }
    });

    it('offer filters mean the same on every provider: each keeps exactly the offers it should', async () => {
        const { provider } = subject.make();
        const all = await provider.listOffers({ ...GPU, includeUnavailable: true });
        const ids = (offers: Offer[]) => offers.map((o) => o.id).sort();
        /** The query lists exactly the offers of `all` that `keep` keeps. */
        const exactly = async (q: OfferQuery, keep: (o: Offer) => boolean) => {
            expect([q, ids(await provider.listOffers({ ...GPU, ...q, includeUnavailable: true }))]).toEqual([q, ids(all.filter(keep))]);
        };
        /** A threshold in the middle of what is listed: it keeps some offers and leaves some, so neither ignoring it nor dropping too many passes. */
        const middle = (values: number[]) => {
            const v = [...new Set(values)].sort((a, b) => a - b);
            expect(v.length).toBeGreaterThan(1);
            return v[Math.floor((v.length - 1) / 2)];
        };
        const minVramGb = middle(all.map((o) => o.vramGb));
        await exactly({ minVramGb }, (o) => o.vramGb >= minVramGb);
        const maxPricePerHour = middle(all.map((o) => o.pricePerHour));
        await exactly({ maxPricePerHour }, (o) => o.pricePerHour <= maxPricePerHour);
        // At least so many vCPUs, or so much memory: an offer that does not say is not one that has them.
        const [vcpus, memory] = [all.flatMap((o) => o.vcpus ?? []), all.flatMap((o) => o.memoryGb ?? [])];
        const minVcpus = vcpus.length ? middle(vcpus) + 1 : 1;
        await exactly({ minVcpus }, (o) => o.vcpus !== undefined && o.vcpus >= minVcpus);
        const minMemoryGb = memory.length ? middle(memory) + 1 : 1;
        await exactly({ minMemoryGb }, (o) => o.memoryGb !== undefined && o.memoryGb >= minMemoryGb);
        const models = [...new Set(all.map((o) => o.gpu))];
        expect(models.length).toBeGreaterThan(2);
        await exactly({ gpus: [models[0]] }, (o) => o.gpu === models[0]);
        await exactly({ gpus: models.slice(1, 3) }, (o) => models.slice(1, 3).includes(o.gpu));
        // Where every offer is NVIDIA's, asking for AMD lists none.
        await exactly({ vendor: 'nvidia' }, (o) => o.vendor === 'nvidia');
        await exactly({ vendor: 'amd' }, (o) => o.vendor === 'amd');
    });

    it('a create where there is no stock is a CapacityError, however the offer is named, and makes nothing', async () => {
        const { provider, fake } = subject.make();
        const empty = (await provider.listOffers({ ...GPU, includeUnavailable: true })).find((o) => o.regions.length === 0);
        expect(empty).toBeDefined();
        const before = fake.liveServers();
        // In a region asked for; and with none, so a "next offer on CapacityError" loop moves on rather than stopping.
        await expect(rent(provider, empty!.id, { region: subject.anyRegion })).rejects.toBeInstanceOf(CapacityError);
        await expect(rent(provider, empty!)).rejects.toBeInstanceOf(CapacityError);
        await expect(rent(provider, empty!.id)).rejects.toBeInstanceOf(CapacityError);
        expect(fake.liveServers()).toBe(before);
    });

    it('create -> running -> listed -> deleted and verified gone; delete is idempotent', async () => {
        const { provider, fake } = subject.make();
        const [offer] = await provider.listOffers(GPU);
        const before = fake.liveServers();
        const createdAfter = Date.now();
        const tags = ['contract', 'team-a'];
        const created = await rent(provider, offer, { tags });
        expect(created).toMatchObject({ provider: provider.id, name: 'contract', tags });
        expect(created.id).toMatch(/\S/);
        expect(['pending', 'running']).toContain(created.status);
        expect(fake.liveServers()).toBe(before + 1);

        const running = await provider.waitUntilRunning(created, fast);
        expect(running).toMatchObject({ id: created.id, status: 'running', gpu: offer.gpu, gpuCount: offer.gpuCount, region: offer.regions[0], tags });
        // Where its sshd is, and as whom to log in: the same three facts whatever rents it.
        expect(running.ssh).toEqual({ host: expect.stringMatching(/^\d{1,3}(\.\d{1,3}){3}$/), port: expect.any(Number), username: subject.sshUser });
        if (provider.capabilities.compute.kind === 'vm') expect([running.ip, running.ssh!.port]).toEqual([running.ssh!.host, 22]);
        expect((await provider.getServer(created.id))?.status).toBe('running');
        expect((await provider.listServers()).find((s) => s.id === created.id)).toMatchObject({ status: 'running', name: 'contract', tags });

        // What it costs: the offer's rate, billed as the offer said, from the start of the run (not before the create); an hour of it is an hour's price.
        expect(running.pricePerHour).toBeCloseTo(offer.pricePerHour, 9);
        expect(running.billing).toEqual(offer.billing);
        const billedFrom = running.billingStartedAt as number;
        expect(billedFrom).toBeGreaterThanOrEqual(createdAfter);
        expect(billedFrom).toBeLessThanOrEqual(Date.now() + 60_000);
        const hour = await provider.getServerCost(created, billedFrom + 3_600_000);
        expect(hour).toMatchObject({ pricePerHour: running.pricePerHour, from: billedFrom, to: billedFrom + 3_600_000, billedSeconds: 3600 });
        expect(hour?.usd).toBeCloseTo(running.pricePerHour as number, 6);

        await expect(provider.deleteServer(created, fast)).resolves.toBeUndefined();
        expect(await provider.getServer(created)).toBeNull();
        expect(await provider.getServerCost(created)).toBeNull();
        expect((await provider.listServers()).map((s) => s.id)).not.toContain(created.id);
        await expect(provider.deleteServer(created.id, fast)).resolves.toBeUndefined();
        expect(fake.liveServers()).toBe(before);
    });

    it('an offer is all in its id: the id alone rents that machine, every GPU of it, where the offer has stock', async () => {
        const { provider, fake } = subject.make();
        const before = fake.liveServers();
        const offers = await provider.listOffers(GPU);
        const several = offers.find((o) => o.gpuCount > 1) ?? (await provider.listOffers({ ...GPU, gpuCount: 2 }))[0];
        expect(several.gpuCount).toBeGreaterThan(1);
        for (const offer of [offers[0], several]) {
            const s = await run(provider, offer.id);
            expect([offer.id, s.gpu, s.gpuCount]).toEqual([offer.id, offer.gpu, offer.gpuCount]);
            expect(offer.regions).toContain(s.region);
            expect(s.pricePerHour).toBeCloseTo(offer.pricePerHour, 9);
            // What a server says it was rented as is what rents another.
            expect([undefined, offer.id]).toContain(s.offerId);
            await provider.deleteServer(s, fast);
        }
        expect(fake.liveServers()).toBe(before);
    });

    it('a server no provider has is null to read, and deleted already', async () => {
        const { provider, fake } = subject.make();
        const before = fake.liveServers();
        await expect(provider.getServer(subject.unknownId)).resolves.toBeNull();
        await expect(provider.deleteServer(subject.unknownId, fast)).resolves.toBeUndefined();
        expect(fake.liveServers()).toBe(before);
    });

    it('every call that names a record refuses another provider\'s, and one that names nothing, before anything is asked', async () => {
        const { provider, fake } = subject.make();
        const methods = provider as unknown as Record<string, ((...args: unknown[]) => Promise<unknown>) | undefined>;
        const naming = {
            server: ['getServer', 'deleteServer', 'waitForServer', 'waitUntilRunning', 'getServerCost', 'stopServer', 'startServer', 'restartServer', 'getServerLogs', 'createImage'],
            'SSH key': ['deleteSSHKey'],
            image: ['getImage', 'deleteImage', 'copyImage'],
            volume: ['getVolume', 'deleteVolume', 'attachVolume', 'detachVolume'],
            endpoint: ['getEndpoint', 'deleteEndpoint', 'requestEndpoint'],
        };
        for (const [what, names] of Object.entries(naming)) {
            for (const m of names.filter((n) => methods[n])) {
                await expect(methods[m]!({ provider: 'elsewhere', id: 'x' }, [])).rejects.toMatchObject({ name: 'ProviderError', message: `${provider.id}: ${what} x is elsewhere's, not ${provider.id}'s` });
                await expect(methods[m]!(' ', [])).rejects.toMatchObject({ name: 'ProviderError', message: `${provider.id}: no ${what} is named: pass one of ${provider.id}'s, or its id` });
            }
        }
        expect(fake.calls).toEqual([]);
        const [offer] = await provider.listOffers(GPU);
        const [before, asked] = [fake.liveServers(), fake.calls.length];
        const theirs = { provider: 'elsewhere', id: 'x' };
        await expect(provider.createServer({ name: 'x', offer: { ...offer, provider: 'elsewhere' }, sshKeys: ['k'] })).rejects.toThrow(/^\w+: offer .+ is elsewhere's, not /);
        await expect(provider.createServer({ name: 'x', offer, sshKeys: ['k'], image: theirs as never })).rejects.toThrow(/^\w+: image x is elsewhere's, not /);
        await expect(provider.createServer({ name: 'x', offer, sshKeys: ['k'], mounts: [{ volume: theirs as never }] })).rejects.toThrow(/^\w+: volume x is elsewhere's, not /);
        expect(fake.calls).toHaveLength(asked);
        await expect(provider.createServer({ name: 'x', offer, sshKeys: [theirs as never] })).rejects.toThrow(/^\w+: SSH key x is elsewhere's, not /);
        expect(fake.liveServers()).toBe(before);
    });

    it('stops and starts where it can', async () => {
        const made = subject.make().provider;
        if (!supports(made, 'power')) {
            expect(() => requireCapability(made, 'power')).toThrow(NotSupportedError);
            return;
        }
        const provider = made;
        const [offer] = await provider.listOffers(GPU);
        const s = await run(provider, offer);
        // A stop returns with the server stopped: nothing is left to wait for.
        await expect(provider.stopServer(s, fast)).resolves.toBeUndefined();
        expect((await provider.getServer(s))?.status).toBe('stopped');
        // Stopped already: it stays so.
        await expect(provider.stopServer(s.id, fast)).resolves.toBeUndefined();
        expect((await provider.getServer(s))?.status).toBe('stopped');
        // Stopped, it bills only its disk: no run bills at its rate. Where a stopped server bills in full, its run goes on.
        const whileStopped = await provider.getServerCost(s);
        if (provider.capabilities.power.stoppedBilling === 'full') expect(whileStopped?.pricePerHour).toBeCloseTo(offer.pricePerHour, 9);
        else expect(whileStopped).toBeNull();
        // And a start, with it running.
        await expect(provider.startServer(s, fast)).resolves.toBeUndefined();
        expect((await provider.getServer(s))?.status).toBe('running');
        expect((await provider.waitUntilRunning(s, fast)).status).toBe('running');
        // Without wait options each waits by its own defaults, to the same end.
        await provider.stopServer(s);
        expect((await provider.getServer(s))?.status).toBe('stopped');
        await provider.startServer(s.id);
        expect((await provider.getServer(s))?.status).toBe('running');
        // Running again, it bills at its rate again.
        expect((await provider.getServerCost(s))?.pricePerHour).toBeCloseTo(offer.pricePerHour, 9);
        // A start of a server that runs already returns at once, and leaves it running.
        await expect(provider.startServer(s, fast)).resolves.toBeUndefined();
        expect((await provider.getServer(s))?.status).toBe('running');
        // A stop or a start of a server the provider does not have is refused: nothing is taken for done.
        await expect(provider.stopServer(subject.unknownId, fast)).rejects.toBeInstanceOf(ProviderError);
        await expect(provider.startServer(subject.unknownId, fast)).rejects.toBeInstanceOf(ProviderError);
        await provider.deleteServer(s, fast);
    });

    it('a wait option that is no number of milliseconds is refused, and one given as undefined is the default: never a wait without end', async () => {
        const made = subject.make().provider;
        const [offer] = await made.listOffers(GPU);
        const s = await run(made, offer);
        // Refused before anything is asked of the platform: the server runs on.
        await expect(made.deleteServer(s, { timeoutMs: NaN })).rejects.toThrow('asap-vps: bad timeoutMs NaN: use a number of milliseconds, 0 or more');
        if (supports(made, 'restart')) await expect(made.restartServer(s, { timeoutMs: NaN })).rejects.toThrow('asap-vps: bad timeoutMs NaN: use a number of milliseconds, 0 or more');
        if (supports(made, 'power')) {
            await expect(made.stopServer(s, { timeoutMs: NaN })).rejects.toThrow('asap-vps: bad timeoutMs NaN: use a number of milliseconds, 0 or more');
            await expect(made.stopServer(s, { intervalMs: -1 })).rejects.toThrow('asap-vps: bad intervalMs -1: use a number of milliseconds, 0 or more');
            await expect(made.startServer(s, { timeoutMs: -1 })).rejects.toThrow('asap-vps: bad timeoutMs -1: use a number of milliseconds, 0 or more');
            expect((await made.getServer(s))?.status).toBe('running');
            await expect(made.stopServer(s, { timeoutMs: undefined, intervalMs: undefined })).resolves.toBeUndefined();
            expect((await made.getServer(s))?.status).toBe('stopped');
            await expect(made.startServer(s, { timeoutMs: undefined, intervalMs: undefined })).resolves.toBeUndefined();
        }
        expect((await made.getServer(s))?.status).toBe('running');
        await expect(made.deleteServer(s, { timeoutMs: undefined, intervalMs: undefined })).resolves.toBeUndefined();
    });

    it('restarts where it can', async () => {
        const provider = requireCapability(subject.make().provider, 'restart');
        const [offer] = await provider.listOffers(GPU);
        const s = await run(provider, offer);
        // A restart returns with the server running, with wait options and without.
        await expect(provider.restartServer(s, fast)).resolves.toBeUndefined();
        expect((await provider.getServer(s))?.status).toBe('running');
        await expect(provider.restartServer(s.id)).resolves.toBeUndefined();
        expect((await provider.getServer(s))?.status).toBe('running');
        // A restart is of a server that runs: one that is stopped is refused at once, and stays stopped (start it).
        if (supports(provider, 'power')) {
            await provider.stopServer(s, fast);
            const refusal = await provider.restartServer(s, fast).catch((e) => e);
            expect(refusal).toBeInstanceOf(ProviderError);
            expect(refusal.code).not.toBe('timeout');
            expect((await provider.getServer(s))?.status).toBe('stopped');
        }
        await expect(provider.restartServer(subject.unknownId, fast)).rejects.toBeInstanceOf(ProviderError);
        await provider.deleteServer(s, fast);
    });

    it('the keys named at a create, each by its record, id, name, fingerprint or public key, log in to the server: those alone, or with the account\'s others where it says so (sshKeys.scope)', async () => {
        const { provider: made, fake } = subject.make();
        const provider = requireCapability(made, 'sshKeys');
        const fingerprints = (keys: string[]) => keys.map((k) => sshKeyFingerprint(k)).sort();
        const [offer] = await provider.listOffers(GPU);
        const lines = ['a', 'b', 'c', 'd', 'e'].map((x) => testPublicKey(x));
        const other = testPublicKey('other');
        const [a, b, c, d, e] = await Promise.all(lines.map((line, i) => provider.addSSHKey(line, `contract-${i}`)));
        await provider.addSSHKey(other, 'contract-other');
        // A key the account does not hold is refused, and nothing is rented.
        const before = fake.liveServers();
        await expect(rent(provider, offer, { sshKeys: ['no-such-key-of-this-account'] })).rejects.toBeInstanceOf(ProviderError);
        expect(fake.liveServers()).toBe(before);
        const s = await run(provider, offer, { sshKeys: [a, b.id, c.name, d.fingerprint, e.publicKey] });
        // Something answers there, and takes every key named.
        const taken = fingerprints(fake.machine!(s.ssh!.host, s.ssh!.port)!.keys);
        expect(taken).toEqual(expect.arrayContaining(fingerprints(lines)));
        if (provider.capabilities.sshKeys.scope === 'server') expect(taken).toEqual(fingerprints(lines));
        else expect(taken).toContain(sshKeyFingerprint(other));
        // The session is the same thing on every provider: where it is and who it is, from the server alone.
        const ssh = fakeSSH({ answer: () => ({ stdout: 'ok' }) });
        try {
            const machine = await RemoteMachine.connect(s, { privateKey: 'PRIVATE' });
            expect([machine.endpoint, (await machine.run('true')).stdout]).toEqual([s.ssh, 'ok']);
            expect(ssh.dialed).toEqual([{ ...s.ssh, privateKey: 'PRIVATE' }]);
        } finally {
            jest.restoreAllMocks();
        }
        await provider.deleteServer(s, fast);
    });

    it('userData is a script every server runs at its first start, a VM or a container', async () => {
        const { provider, fake } = subject.make();
        const [offer] = await provider.listOffers(GPU);
        const s = await run(provider, offer, { userData: '#!/bin/sh\necho ready > /root/ready\n' });
        expect(subject.startOf(fake)).toContain('#!/bin/sh\necho ready > /root/ready\n');
        expect(fake.machine!(s.ssh!.host, s.ssh!.port)!.files).toEqual({ '/root/ready': 'ready' });
        await provider.deleteServer(s, fast);
    });

    it('diskGb is the least disk a server has: an offer whose disk is less is no capacity for it, a size that is none is refused, and nothing is rented', async () => {
        const { provider, fake } = subject.make();
        const [offer] = await provider.listOffers(GPU);
        const before = fake.liveServers();
        const s = await run(provider, offer, { diskGb: 60 });
        await provider.deleteServer(s, fast);
        for (const [diskGb, shown] of [[0, '0'], [-5, '-5'], [NaN, 'NaN'], [Infinity, 'Infinity']] as const) {
            await expect(rent(provider, offer, { diskGb })).rejects.toMatchObject({ name: 'ProviderError', message: `${provider.id}: diskGb is a size in GB above 0, not ${shown}` });
        }
        if (offer.diskGb !== undefined) {
            const refusal = { name: 'CapacityError', message: `${provider.id}: offer ${offer.id} has a ${offer.diskGb} GB disk, less than the ${offer.diskGb + 1} GB asked for (diskGb): pick one with more` };
            await expect(rent(provider, offer, { diskGb: offer.diskGb + 1 })).rejects.toMatchObject(refusal);
            await expect(rent(provider, offer.id, { diskGb: offer.diskGb + 1 })).rejects.toMatchObject(refusal);
        }
        expect(fake.liveServers()).toBe(before);
    });

    it('a question by country means the same everywhere: the offers with stock there, their regions narrowed to it, and a server rented from one is in it', async () => {
        const { provider } = subject.make();
        const all = await provider.listOffers(GPU);
        // Every place of every offer says its country, in the provider's own way of naming places: one ISO gives a code.
        expect(all.flatMap((o) => o.locations ?? []).filter((l) => !Object.values<string>(COUNTRY_TYPES).includes(l.country ?? ''))).toEqual([]);
        for (const o of all) expect(o.locations?.map((l) => l.region)).toEqual(o.regions);
        const country = all[0].locations![0].country!;
        // In lower case, as a caller the compiler does not check (JavaScript, a flag) may write it.
        const there = await provider.listOffers({ ...GPU, countries: [country.toLowerCase() as COUNTRY_TYPES] });
        expect(there.length).toBeGreaterThan(0);
        expect(there.flatMap((o) => o.locations!.map((l) => l.country))).toEqual(there.flatMap((o) => o.regions.map(() => country)));
        expect(there.map((o) => o.id)).toEqual(all.filter((o) => o.locations!.some((l) => l.country === country)).map((o) => o.id));
        // Nowhere it has machines: nothing, and no error. A country that is no code is refused.
        expect(await provider.listOffers({ ...GPU, countries: ['AQ'] })).toEqual([]);
        // @ts-expect-error: a name, not a code
        await expect(provider.listOffers({ ...GPU, countries: ['Antarctica'] })).rejects.toThrow('asap-vps: bad country "Antarctica": use an ISO 3166-1 alpha-2 code, e.g. US');
        // @ts-expect-error: ISO gives no country 'UK' (the United Kingdom's is GB)
        await expect(provider.listOffers({ ...GPU, countries: ['UK'] })).rejects.toThrow('asap-vps: bad country "UK": ISO 3166-1 gives no country that code (COUNTRY_TYPES has every one it does)');
        const s = await run(provider, there[0]);
        expect(s.country).toBe(country);
        await provider.deleteServer(s, fast);
    });

    it('a query that is not well formed is refused whatever else it asks: a part of it that alone lists nothing hides no other that is none', async () => {
        const { provider } = subject.make();
        const country = { name: 'ProviderError', message: 'asap-vps: bad country "Antarctica": use an ISO 3166-1 alpha-2 code, e.g. US' };
        const cuda = { name: 'ProviderError', message: 'asap-vps: bad CUDA version "latest": use major.minor, e.g. 12.8' };
        // Machines without GPUs, which a provider that rents none has nothing to look up for: the rest is read all the same.
        await expect(provider.listOffers({ kind: 'cpu', countries: ['Antarctica' as COUNTRY_TYPES] })).rejects.toMatchObject(country);
        await expect(provider.listOffers({ gpuCount: 0, countries: ['Antarctica' as COUNTRY_TYPES] })).rejects.toMatchObject(country);
        await expect(provider.listOffers({ kind: 'cpu', minCudaVersion: 'latest' })).rejects.toMatchObject(cuda);
        // No country allowed, which lists nothing anywhere.
        await expect(provider.listOffers({ countries: [], minCudaVersion: 'latest' })).rejects.toMatchObject(cuda);
    });

    it('a region by the library\'s names is the same call everywhere: one the provider has is the place its table names, in the country the library says; one it has not is refused before anything is asked', async () => {
        const { provider, fake } = subject.make();
        const [offer] = await provider.listOffers(GPU);
        const mine = Object.entries(subject.regions) as Array<[REGION_TYPES, string]>;
        const others = Object.values(REGION_TYPES).filter((r) => !(r in subject.regions));
        // Every member is one or the other: none is passed through as a name of the platform's own.
        expect(mine.length + others.length).toBe(Object.values(REGION_TYPES).length);
        // A volume as the platform makes them by default, sized where it sizes them: a place to ask for that needs no stock.
        const volumes = supports(provider, 'volumes') ? provider : undefined;
        const volume = (region: string) => ({ name: subject.volumeName?.('contract-region') ?? 'contract-region', region, sizeGb: 25 });
        const [servers, asked] = [fake.liveServers(), fake.calls.length];
        for (const region of others) {
            const refusal = { name: 'NotSupportedError', message: `${provider.id}: region "${region}" (${provider.id} has no place there) is not supported` };
            await expect(provider.createServer({ name: 'contract-region', offer: offer.id, region, sshKeys: ['k'] })).rejects.toMatchObject(refusal);
            if (volumes) await expect(volumes.createVolume(volume(region))).rejects.toMatchObject(refusal);
        }
        expect(fake.calls).toHaveLength(asked);
        // One it has: the platform is asked for the place its table names (Scaleway: a zone of a region it names), where it may
        // have no room or make no such volume: that is the platform's answer to the place asked, no refusal of the name.
        for (const [region, own] of volumes ? mine : []) {
            const at = subject.placedIn?.(own) ?? own;
            const made = await volumes!.createVolume(volume(region)).catch((e) => {
                if (e instanceof ProviderError && !(e instanceof NotSupportedError)) return null;
                throw e;
            });
            expect([region, subject.volumeAskedIn!(fake)]).toEqual([region, at]);
            if (!made) continue;
            expect([region, made.region]).toEqual([region, at]);
            await volumes!.deleteVolume(made);
        }
        // And a server rented there is where the library says the place is: in the provider's place for it (a region's zone with
        // stock, on Scaleway), in the library's country for it. By the offer's id too, which says nothing of where it has stock.
        const placed = (own: string) => subject.placedIn?.(own, offer.regions) ?? own;
        const inStock = mine.filter(([, own]) => offer.regions.includes(placed(own)));
        expect(inStock.length > 0).toBe(mine.length > 0);
        for (const [region, own] of inStock) {
            for (const what of [offer, offer.id]) {
                const s = await run(provider, what, { region });
                expect([region, s.region, s.country]).toEqual([region, placed(own), REGION_COUNTRIES[region]]);
                await provider.deleteServer(s, fast);
            }
        }
        expect(fake.liveServers()).toBe(servers);
    });

    it('an image by the library\'s names is the same call everywhere: Ubuntu 24.04, plain or ready for CUDA, boots on its GPU offer; what no image exists for is not supported, and what is no name of the library\'s is refused with what it may have meant', async () => {
        const { provider, fake } = subject.make();
        const cuda = CUDA_TYPES.CUDA_12_8;
        const [offer] = await provider.listOffers({ ...GPU, minCudaVersion: cuda });
        const container = provider.capabilities.compute.kind === 'container';
        for (const [image, runs] of [[MACHINE_TYPES.UBUNTU_24, 'ubuntu:24.04'], [{ os: MACHINE_TYPES.UBUNTU_24, cuda }, 'nvidia/cuda:12.8.2-base-ubuntu24.04'], [undefined, 'ubuntu:24.04']] as const) {
            const s = await run(provider, offer, { image });
            // A container platform runs Docker Hub's image for it, kept up as a VM is; a VM boots its own.
            if (container) expect(subject.runOf!(fake)).toEqual({ image: runs, command: ['sleep', 'infinity'], env: {}, ports: [] });
            await provider.deleteServer(s, fast);
        }
        const [before, created] = [fake.liveServers(), fake.calls.filter((c) => c.method !== 'GET').length];
        const refused = (image: unknown) => provider.createServer({ name: 'contract-no-image', offer, sshKeys: ['k'], image: image as MACHINE_TYPES }).catch((e) => e);
        const none = await refused({ os: MACHINE_TYPES.UBUNTU_20, cuda: CUDA_TYPES.CUDA_13_0 });
        expect([none.name, none.provider]).toEqual(['NotSupportedError', provider.id]);
        const typo = await refused({ os: 'ubuntu24', cuda: '12.7' });
        expect([typo.name, typo.message]).toEqual(['ProviderError', expect.stringMatching(new RegExp(`^${provider.id}: bad image cuda "12\\.7": use a CUDA_TYPES member`))]);
        expect(await refused('acme/app:1')).toMatchObject({
            name: 'ProviderError',
            message: `${provider.id}: image "acme/app:1" is no name of the library's (MACHINE_TYPES): a name of ${provider.id}'s own is { id: "acme/app:1" }, and a registry image runs as container: { image: "acme/app:1" }`,
        });
        expect([fake.liveServers(), fake.calls.filter((c) => c.method !== 'GET').length]).toEqual([before, created]);
    });

    it('what needs CUDA is refused on a machine without a GPU, as the server\'s image or a container on it, before anything is created', async () => {
        const { provider, fake } = subject.make();
        const [offer] = await provider.listOffers({ kind: 'cpu' });
        expect(offer !== undefined).toBe(provider.capabilities.compute.cpu);
        if (!offer) return;
        const image = { os: MACHINE_TYPES.UBUNTU_24, cuda: CUDA_TYPES.CUDA_12_8 };
        const changes = () => fake.calls.filter((c) => c.method !== 'GET').length;
        const before = changes();
        const refused = (o: Partial<CreateServerOptions>) => provider.createServer({ name: 'contract-cpu-cuda', offer, ...o }).catch((e) => e);
        const boots = await refused({ image });
        expect([boots.name, boots.provider]).toEqual(['NotSupportedError', provider.id]);
        for (const container of [{ image }, { image: 'acme/app:1', command: ['run'], minCudaVersion: '12.8' }]) {
            expect(await refused({ container })).toMatchObject({
                name: 'NotSupportedError', message: `${provider.id}: a container that needs CUDA 12.8 on a machine without an NVIDIA GPU is not supported`,
            });
        }
        expect(changes()).toBe(before);
        // The same Ubuntu without CUDA runs there.
        await provider.deleteServer(await run(provider, offer, { container: { image: MACHINE_TYPES.UBUNTU_24 } }), fast);
    });

    it('a container\'s minCudaVersion that is no version is refused, the same everywhere: a typo is not read as no floor', async () => {
        const { provider, fake } = subject.make();
        const [offer] = await provider.listOffers(GPU);
        const servers = fake.liveServers();
        await expect(rent(provider, offer, { container: { image: 'acme/app:1', command: ['run'], minCudaVersion: 'twelve' } }))
            .rejects.toMatchObject({ name: 'ProviderError', message: 'asap-vps: bad CUDA version "twelve": use major.minor, e.g. 12.8' });
        expect(fake.liveServers()).toBe(servers);
    });

    it('manages SSH keys where it can', async () => {
        const provider = requireCapability(subject.make().provider, 'sshKeys');
        const pub = testPublicKey('contract');
        const key = await provider.addSSHKey(pub, 'contract-key');
        expect(key).toMatchObject({ provider: provider.id, id: expect.stringMatching(/^\S+$/), fingerprint: sshKeyFingerprint(pub) });
        expect((await provider.listSSHKeys()).map((k) => k.id)).toContain(key.id);
        // Idempotent: the same key again is the same registration, whatever it is called.
        expect((await provider.addSSHKey(pub, 'contract-key-again')).id).toBe(key.id);
        expect((await provider.listSSHKeys()).filter((k) => k.fingerprint === key.fingerprint)).toHaveLength(1);
        await expect(provider.deleteSSHKey(key)).resolves.toBeUndefined();
        expect((await provider.listSSHKeys()).map((k) => k.id)).not.toContain(key.id);
        // Already gone: deleted.
        await expect(provider.deleteSSHKey(key.id)).resolves.toBeUndefined();
    });

    it('reads a container\'s logs where it can', async () => {
        const made = subject.make().provider;
        if (!supports(made, 'logs')) {
            expect(made.capabilities.compute.kind).toBe('vm');
            return;
        }
        const provider = made;
        const [offer] = await provider.listOffers({ ...GPU, minCudaVersion: '12.8' });
        const s = await run(provider, offer, { container: { image: { os: 'ubuntu24', cuda: '12.8' }, command: ['nvidia-smi', '-L'] } });
        expect(await provider.getServerLogs(s)).toMatch(/^GPU 0: NVIDIA /m);
        await provider.deleteServer(s, fast);
    });

    it('a wrong API key is an AuthError', async () => {
        const { provider } = subject.make({ apiKey: 'wrong-key' });
        await expect(provider.listOffers()).rejects.toBeInstanceOf(AuthError);
    });
});

describe('machines without GPUs: offered where the platform rents them, and asked for by kind', () => {
    for (const subject of CONTRACT_SUBJECTS) {
        it(`${subject.name}: kind 'cpu' is what capabilities.compute.cpu says; 'any' is both`, async () => {
            const { provider } = subject.make();
            const cpu = await provider.listOffers({ kind: 'cpu', includeUnavailable: true });
            const gpu = await provider.listOffers({ kind: 'gpu', includeUnavailable: true });
            const any = await provider.listOffers({ includeUnavailable: true });
            expect(gpu.length).toBeGreaterThan(0);
            expect(gpu.every((o) => o.gpuCount > 0 && o.vendor !== null)).toBe(true);
            expect(cpu.every((o) => o.gpuCount === 0 && o.vendor === null && o.gpu === '' && o.vramGb === 0)).toBe(true);
            expect(cpu.length > 0).toBe(provider.capabilities.compute.cpu);
            expect(any.map((o) => o.id).sort()).toEqual([...cpu, ...gpu].map((o) => o.id).sort());
            // A GPU filter is a question about GPUs: no machine without them answers it.
            expect((await provider.listOffers({ vendor: 'nvidia', includeUnavailable: true })).every((o) => o.gpuCount > 0)).toBe(true);
        });

        it(`${subject.name}: a kind is one of the library's three, and 'any' is none given; anything else is refused by every list that takes one, never read as a kind`, async () => {
            const { provider, fake } = subject.make();
            const ids = (xs: Array<{ id: string }>) => xs.map((x) => x.id).sort();
            const [offers, servers] = [ids(await provider.listOffers({ includeUnavailable: true })), ids(await provider.listServers())];
            expect(offers.length).toBeGreaterThan(0);
            expect(ids(await provider.listOffers({ kind: 'any', includeUnavailable: true }))).toEqual(offers);
            expect(ids(await provider.listOffers({ kind: undefined, includeUnavailable: true }))).toEqual(offers);
            expect(ids(await provider.listServers({ kind: 'any' }))).toEqual(servers);
            expect(ids(await provider.listServers({ kind: undefined }))).toEqual(servers);
            // A kind the compiler did not see (a flag, a config value, JavaScript): another case, a typo, a platform's own word, null.
            // Nothing is asked of the platform first: the refusal does not depend on its catalog, its stock, the account's servers or its key.
            const before = fake.calls.length;
            for (const [bad, shown] of [['GPU', '"GPU"'], ['cpuu', '"cpuu"'], ['vps', '"vps"'], [null, 'null']] as const) {
                const kind = bad as unknown as ComputeKind;
                const refusal = { name: 'ProviderError', message: `asap-vps: bad kind ${shown}: use one of gpu, cpu, any` };
                // Whatever else the query says, a part that alone would list nothing included.
                for (const q of [{}, { includeUnavailable: true }, { gpuCount: 0 }, { countries: [] }, { maxPricePerHour: 0 }, { minCudaVersion: 'latest' }] as OfferQuery[]) {
                    await expect(provider.listOffers({ ...q, kind })).rejects.toMatchObject(refusal);
                    if (supports(provider, 'serverless')) await expect(provider.listEndpointOffers({ ...q, kind })).rejects.toMatchObject(refusal);
                }
                await expect(provider.listServers({ kind })).rejects.toMatchObject(refusal);
            }
            // A vendor is one of the library's two, read as strictly: one the compiler did not see is refused, not read as a vendor no offer has.
            for (const [bad, shown] of [['NVIDIA', '"NVIDIA"'], ['intel', '"intel"'], [0, '0']] as const) {
                const refusal = { name: 'ProviderError', message: `asap-vps: bad vendor ${shown}: use one of nvidia, amd` };
                await expect(provider.listOffers({ vendor: bad as unknown as GpuVendor })).rejects.toMatchObject(refusal);
                if (supports(provider, 'serverless')) await expect(provider.listEndpointOffers({ vendor: bad as unknown as GpuVendor })).rejects.toMatchObject(refusal);
            }
            expect(fake.calls).toHaveLength(before);
            // No country allowed is no offer, with nothing asked either.
            expect(await provider.listOffers({ countries: [] })).toEqual([]);
            expect(fake.calls).toHaveLength(before);
        });
    }

    for (const subject of CONTRACT_SUBJECTS.filter((x) => x.make().provider.capabilities.compute.cpu)) {
        it(`${subject.name}: a server without GPUs is created, listed by kind, and deleted like any other`, async () => {
            const { provider, fake } = subject.make();
            const [offer] = await provider.listOffers({ kind: 'cpu' });
            const before = fake.liveServers();
            const running = await run(provider, offer);
            expect(running).toMatchObject({ status: 'running', offerId: offer.id, region: offer.regions[0] });
            expect(running.gpu).toBeUndefined();
            expect((await provider.listServers({ kind: 'cpu' })).map((s) => s.id)).toContain(running.id);
            expect((await provider.listServers({ kind: 'gpu' })).map((s) => s.id)).not.toContain(running.id);
            await provider.deleteServer(running, fast);
            expect(fake.liveServers()).toBe(before);
        });
    }
});

describe('images where the platform has them', () => {
    for (const subject of CONTRACT_SUBJECTS) {
        it(`${subject.name}: capabilities.images matches the image calls`, async () => {
            const made = subject.make().provider;
            if (!supports(made, 'images')) {
                expect(() => requireCapability(made, 'images')).toThrow(/the "images" capability/);
                expect(supports(made, 'imageCopy')).toBe(false);
                return;
            }
            // Each image listed is the provider's, with a status of the library's and the places it boots.
            for (const i of await made.listImages()) {
                expect([i.provider, ['pending', 'available', 'error', 'unknown'].includes(i.status), Array.isArray(i.regions)]).toEqual([made.id, true, true]);
            }
            expect(['region', 'global']).toContain(made.capabilities.images.scope);
        });
    }
});

describe('serverless endpoints where the platform has them', () => {
    for (const subject of CONTRACT_SUBJECTS) {
        const { provider } = subject.make();
        if (!supports(provider, 'serverless')) {
            it(`${subject.name}: has no serverless`, () => {
                expect(() => requireCapability(subject.make().provider, 'serverless')).toThrow(/the "serverless" capability/);
            });
            continue;
        }
        for (const kind of (['cpu', 'gpu'] as const).filter((k) => provider.capabilities.serverless[k])) {
            it(`${subject.name} (${kind}): an endpoint of an image serving plain HTTP: made, requested (its cold start waited out), read, listed, deleted, idempotently`, async () => {
                const p = requireCapability(subject.make().provider, 'serverless');
                const offers = await p.listEndpointOffers();
                expect(offers.length).toBeGreaterThan(0);
                expect(offers.map((o) => o.pricePerHour)).toEqual([...offers.map((o) => o.pricePerHour)].sort((a, b) => a - b));
                // A kind lists exactly its offers: one that listed none would leave createEndpoint to pick its own.
                const kinded = await p.listEndpointOffers({ kind });
                expect(kinded.map((o) => o.id).sort()).toEqual(offers.filter((o) => (o.gpuCount > 0) === (kind === 'gpu')).map((o) => o.id).sort());
                // Not the cheapest, which createEndpoint picks when given no offer: the endpoint runs on the one it was given.
                const offer = kinded[kinded.length - 1];
                expect(offer.id).not.toBe(offers[0].id);
                const e = await p.createEndpoint({ name: 'contract-endpoint', container: { image: 'traefik/whoami:v1.12.0', env: { MODE: 'probe' } }, offer, ...fast });
                expect(e).toMatchObject({ provider: p.id, name: 'contract-endpoint', status: 'ready', image: 'traefik/whoami:v1.12.0', port: 80, minWorkers: 0, maxWorkers: 1, offerId: offer.id });
                expect(e.url).toMatch(/^https:\/\/[^/]+$/);
                expect((await p.requestEndpoint(e, '/hello', { intervalMs: 0 })).status).toBe(200);
                expect(await p.getEndpoint(e)).toMatchObject({ id: e.id, offerId: offer.id });
                expect((await p.listEndpoints()).map((x) => x.id)).toContain(e.id);
                await expect(p.deleteEndpoint(e)).resolves.toBeUndefined();
                expect(await p.getEndpoint(e.id)).toBeNull();
                await expect(p.deleteEndpoint(e.id)).resolves.toBeUndefined();
            });
        }

        it(`${subject.name}: a port or workers out of range, and an env that contradicts the port, are refused before anything is made`, async () => {
            const { provider: made, fake } = subject.make();
            const p = requireCapability(made, 'serverless');
            const o = { name: 'contract-endpoint', container: { image: 'traefik/whoami:v1.12.0' }, ...fast };
            await expect(p.createEndpoint({ ...o, port: 70000 })).rejects.toThrow(`${p.id}: bad port 70000: a number from 1 to 65535`);
            await expect(p.createEndpoint({ ...o, minWorkers: 2, maxWorkers: 1 })).rejects.toThrow(/workers: 0 <= minWorkers.* <= maxWorkers.*, not 2 and 1$/);
            await expect(p.createEndpoint({ ...o, maxWorkers: 0 })).rejects.toThrow(/maxWorkers >= 1, not 0 and 0$/);
            await expect(p.createEndpoint({ ...o, port: 8000, container: { ...o.container, env: { PORT: '80' } } })).rejects.toThrow(`${p.id}: env.PORT is the endpoint's port: pass port (80), not env.PORT`);
            await expect(p.createEndpoint({ ...o, container: { image: '' } })).rejects.toThrow(`${p.id}: a container needs an image`);
            for (const { entrypoint, refusal } of NO_ENTRYPOINTS) {
                await expect(p.createEndpoint({ ...o, container: { ...o.container, entrypoint } })).rejects.toMatchObject({ name: 'ProviderError', message: `${p.id}: ${refusal}` });
            }
            // An image named by the library is not kept up here: it would serve nothing.
            await expect(p.createEndpoint({ ...o, container: { image: 'ubuntu24', entrypoint: [] } })).rejects.toThrow(`${p.id}: ${NO_ENTRYPOINTS[0].refusal}`);
            expect(fake.calls.filter((c) => c.method !== 'GET')).toEqual([]);
        });

        it(`${subject.name}: an entrypoint takes the place of the image's, and of its default command, in every worker, as it does in a server's container`, async () => {
            const { provider: made, fake } = subject.make();
            const p = requireCapability(made, 'serverless');
            for (const { container, runs } of [...ENTRYPOINTS, { container: { command: ['serve'] }, runs: [...OWN_START.entrypoint, 'serve'] }, { container: {}, runs: [...OWN_START.entrypoint, ...OWN_START.args] }]) {
                const e = await p.createEndpoint({ name: 'contract-start', container: { image: OWN_START.image, ...container }, ...fast });
                expect([container, commandLine(OWN_START, subject.workersToldOf!(fake))]).toEqual([container, runs]);
                await p.deleteEndpoint(e);
            }
        });
    }
});

describe('image import where the platform has it', () => {
    for (const subject of CONTRACT_SUBJECTS) {
        if (!supports(subject.make().provider, 'imageImport')) {
            it(`${subject.name}: has no imageImport`, () => {
                expect(() => requireCapability(subject.make().provider, 'imageImport')).toThrow(/the "imageImport" capability/);
            });
            continue;
        }
        it(`${subject.name}: imports a disk image file from a URL as an image of its own: listed, booted where it is, deleted like any other`, async () => {
            const { provider: made, fake } = subject.make();
            // An imported image is one of the account's images.
            const p = requireCapability(requireCapability(made, 'imageImport'), 'images');
            expect(p.capabilities.imageImport.formats).toContain('qcow2');
            const [offer] = await p.listOffers({ kind: 'cpu' });
            const region = offer.regions[offer.regions.length - 1];
            const img = await p.importImage({ name: 'contract-imported', url: 'https://images.example.com/noble-server-cloudimg-amd64.qcow2', region, ...fast });
            expect(img).toMatchObject({ provider: p.id, name: 'contract-imported', status: 'available' });
            if (p.capabilities.images.scope === 'region') expect(img.regions).toEqual([region]);
            expect((await p.listImages()).map((i) => i.id)).toContain(img.id);
            const before = fake.liveServers();
            // With no region named, the server is where its image is.
            const s = await run(p, offer, { image: img });
            expect(s.region).toBe(region);
            await p.deleteServer(s, fast);
            // By its id too, in the region it is in.
            const again = await run(p, offer, { image: { id: img.id }, region });
            await p.deleteServer(again, fast);
            expect(fake.liveServers()).toBe(before);
            await expect(p.deleteImage(img)).resolves.toBeUndefined();
            expect(await p.getImage(img)).toBeNull();
            await expect(p.deleteImage(img.id)).resolves.toBeUndefined();
        });
    }
});

describe('volumes where the platform has them, each kind it makes', () => {
    /** An id no volume has, in a form every platform reads (a UUID). */
    const UNKNOWN_VOLUME = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

    for (const subject of CONTRACT_SUBJECTS) {
        const kinds = requireCapability(subject.make().provider, 'volumes').capabilities.volumes;
        /** A test volume's name, as the platform takes names. */
        const named = (name: string) => subject.volumeName?.(name) ?? name;
        for (const kind of ['block', 'shared'] as const) {
            const traits: VolumeKindTraits | undefined = kinds[kind];
            const shared = kind === 'shared';
            const label = `${subject.name} (${kind})`;
            if (!traits) {
                it(`${label}: a kind it does not make is refused, not made as the other`, async () => {
                    const { provider: made, fake } = subject.make();
                    const provider = requireCapability(made, 'volumes');
                    await expect(provider.createVolume({ name: named('contract-kind'), region: subject.anyRegion, sizeGb: 60, shared })).rejects.toMatchObject({
                        name: 'NotSupportedError', message: expect.stringMatching(new RegExp(`^${provider.id}: createVolume option "shared"${shared ? '' : ' false'} \\(it makes `)),
                    });
                    expect(fake.calls).toEqual([]);
                });
                continue;
            }
            const place = (provider: Provider) => volumePlace(subject, provider, kind);
            // The same options everywhere: a size, which a filesystem that grows as it fills needs none of, and the kind.
            const options = { sizeGb: Math.max(60, traits.minGb ?? 0), shared };

            it(`${label}: made, read and listed; mounted by a new server, which goes where it is, at the path asked for or its own; outlives it; deleted, idempotently`, async () => {
                const { provider: made, fake } = subject.make();
                const provider = requireCapability(made, 'volumes');
                const { offer, region } = await place(provider);
                const before = fake.liveServers();
                await expect(provider.getVolume(UNKNOWN_VOLUME)).resolves.toBeNull();

                const vol = await provider.createVolume({ name: named('contract-vol'), region, ...options });
                expect(vol).toMatchObject({ provider: provider.id, name: named('contract-vol'), shared, status: 'available', mountPath: expect.stringMatching(/^\/\S+$/) });
                // Where the server is: its region, or the region its zone is in (a regional volume).
                expect(region === vol.region || region.startsWith(`${vol.region}-`)).toBe(true);
                expect(vol.sizeGb).toBe(traits.size === 'fixed' ? options.sizeGb : undefined);
                expect((await provider.getVolume(vol))?.id).toBe(vol.id);
                expect((await provider.listVolumes()).map((v) => v.id)).toContain(vol.id);

                for (const [mount, path] of [[{ volume: vol }, vol.mountPath], [{ volume: vol.id, path: '/data/contract' }, '/data/contract']] as const) {
                    const running = await run(provider, offer, { mounts: [mount] });
                    expect(running.region === vol.region || running.region!.startsWith(`${vol.region}-`)).toBe(true);
                    expect(running.mounts).toEqual([{ volumeId: vol.id, path }]);
                    // The library's own notes of it are no tags of the server's.
                    expect(running.tags).toEqual([]);
                    if (!shared) expect((await provider.getVolume(vol))?.status).toBe('attached');
                    await provider.deleteServer(running, fast);
                    // The server is gone; its volume is not, and is free to mount again.
                    expect((await provider.getVolume(vol))?.status).toBe('available');
                }
                await expect(provider.deleteVolume(vol)).resolves.toBeUndefined();
                expect(await provider.getVolume(vol)).toBeNull();
                expect((await provider.listVolumes()).map((v) => v.id)).not.toContain(vol.id);
                await expect(provider.deleteVolume(vol.id)).resolves.toBeUndefined();
                expect(fake.liveServers()).toBe(before);
            });

            it(`${label}: a container a server runs sees the volume at the same path`, async () => {
                const { provider: made, fake } = subject.make();
                const provider = requireCapability(made, 'volumes');
                const { offer, region } = await place(provider);
                const vol = await provider.createVolume({ name: named('contract-vol'), region, ...options });
                const s = await run(provider, offer, { mounts: [{ volume: vol, path: '/data/contract' }], container: { image: 'ghcr.io/acme/app:1', command: ['serve'] } });
                expect(s.mounts).toEqual([{ volumeId: vol.id, path: '/data/contract' }]);
                // Docker's, on a VM: it is given the directory the volume is mounted at.
                if (provider.capabilities.compute.kind === 'vm') expect(subject.startOf(fake)).toContain(`'--mount' 'type=bind,source=/data/contract,target=/data/contract' $GPUS 'ghcr.io/acme/app:1' 'serve'\n`);
                await provider.deleteServer(s, fast);
            });

            it(`${label}: a volume in another region than the server is refused before anything is rented`, async () => {
                const { provider: made, fake } = subject.make();
                const provider = requireCapability(made, 'volumes');
                const { offer, region } = await place(provider);
                const elsewhere = subject.elsewhere!(region, kind);
                // A kind made in one region only has nowhere else to be: asked for in another, it is refused, and nothing is made.
                if (elsewhere === undefined) {
                    const only = subject.oneRegion?.[kind];
                    if (!only) throw new Error(`${subject.name}: no other region for a ${kind} volume, and no oneRegion entry saying how one is refused`);
                    const volumes = (await provider.listVolumes()).length;
                    await expect(provider.createVolume({ name: named('contract-far'), region: only.other, ...options })).rejects.toThrow(only.refusal);
                    expect((await provider.listVolumes()).length).toBe(volumes);
                    return;
                }
                const far = await provider.createVolume({ name: named('contract-far'), region: elsewhere, ...options });
                expect(far.region).not.toBe(region);
                const before = fake.liveServers();
                // By its record, and by its id: the provider reads where it is.
                for (const volume of [far, far.id]) await expect(rent(provider, offer, { region, mounts: [{ volume }] })).rejects.toThrow(far.region);
                expect(fake.liveServers()).toBe(before);
                await provider.deleteVolume(far);
            });

            it(`${label}: ${shared ? 'two servers mount one volume at once' : 'a volume one server holds is mounted by no other: refused before anything is rented'}`, async () => {
                const { provider: made, fake } = subject.make();
                const provider = requireCapability(made, 'volumes');
                const { offer, region } = await place(provider);
                const before = fake.liveServers();
                const vol = await provider.createVolume({ name: named('contract-shared'), region, ...options });
                const first = await run(provider, offer, { region, mounts: [{ volume: vol }] });
                if (shared) {
                    const second = await run(provider, offer, { region, mounts: [{ volume: vol }] });
                    expect(second.mounts).toEqual(first.mounts);
                    await provider.deleteServer(second, fast);
                } else {
                    await expect(rent(provider, offer, { region, mounts: [{ volume: vol }] })).rejects.toThrow(/attached|in_use/);
                    expect(fake.liveServers()).toBe(before + 1);
                }
                await provider.deleteServer(first, fast);
                await provider.deleteVolume(vol);
                expect(fake.liveServers()).toBe(before);
            });

            if (traits.size === 'fixed') {
                it(`${label}: a size it does not make one in, and none at all, are refused before anything is made`, async () => {
                    const { provider: made, fake } = subject.make();
                    const provider = requireCapability(made, 'volumes');
                    const { minGb = 1, maxGb } = traits;
                    const bounds = maxGb === undefined ? `at least ${minGb}` : `${minGb}-${maxGb}`;
                    for (const sizeGb of [minGb - 1, undefined, NaN, ...(maxGb === undefined ? [] : [maxGb + 1])]) {
                        await expect(provider.createVolume({ name: named('contract-size'), region: subject.anyRegion, ...options, sizeGb })).rejects.toMatchObject({
                            name: 'ProviderError', message: `${provider.id}: a ${shared ? 'shared ' : ''}volume is ${bounds} GB (sizeGb), not ${sizeGb}`,
                        });
                    }
                    expect(fake.calls).toEqual([]);
                });
            }
        }

        it(`${subject.name}: the same volume twice, two at one path, and a path that is none are refused before anything is asked`, async () => {
            const { provider, fake } = subject.make();
            const [offer] = await provider.listOffers(GPU);
            const asked = fake.calls.length;
            const create = (mounts: CreateServerOptions['mounts']) => provider.createServer({ name: 'x', offer, sshKeys: ['k'], mounts });
            await expect(create([{ volume: 'v' }, { volume: 'v' }])).rejects.toThrow(`${provider.id}: volume v is mounted twice`);
            await expect(create([{ volume: 'v', path: '/data' }, { volume: 'w', path: '/data' }])).rejects.toThrow(`${provider.id}: two volumes are mounted at /data: give each a path of its own`);
            for (const path of ['data', '', '/my data', '/data\n/etc']) {
                await expect(create([{ volume: 'v', path }])).rejects.toThrow(`${provider.id}: mount path "${path}": an absolute path, without spaces`);
            }
            expect(fake.calls).toHaveLength(asked);
        });
    }
});

describe('container: one image to run, the same option on every platform', () => {
    const auth = { username: 'puller', password: 'ghp_pullOnly0', server: 'ghcr.io' };
    const spec: ContainerSpec = { image: 'ghcr.io/acme/app:1', env: { MODE: 'serve' }, command: ['serve', '--port', '8000'], ports: ['8000/tcp'] };

    for (const subject of CONTRACT_SUBJECTS) {
        const { capabilities } = subject.make().provider;
        const vm = capabilities.compute.kind === 'vm';

        it(`${subject.name}: ${vm ? 'a VM runs it with Docker from its first boot (its GPUs passed through, its login used on the machine), after the server\'s user data'
            : 'the platform runs it as its own container, pulled with its login, its command after the server\'s user data'}`, async () => {
            const { provider, fake } = subject.make();
            const [offer] = await provider.listOffers(GPU);
            const before = fake.liveServers();
            const userData = '#!/bin/sh\necho ready > /root/ready\n';
            const s = await run(provider, offer, { userData, container: { ...spec, registryAuth: auth } });
            const start = subject.startOf(fake) ?? '';
            expect(start.split(userData)).toHaveLength(2);
            if (vm) {
                // The caller's user data and the container's script, as one cloud-init document, the caller's first.
                expect(start).toMatch(/^Content-Type: multipart\/mixed; boundary="/);
                expect(start.indexOf(userData)).toBeLessThan(start.indexOf('# asap-vps: the server\'s container'));
                expect(start).toContain(`'--env-file' '/etc/asap-vps/container.env' '-p' '8000:8000/tcp' $GPUS 'ghcr.io/acme/app:1' 'serve' '--port' '8000'`);
                expect(start).toContain('\nMODE=serve\n');
                expect(start).toContain('GPUS="--gpus all"');
                expect(start).toContain(`printf '%s' 'ghp_pullOnly0' | docker login -u 'puller' --password-stdin 'ghcr.io'`);
            } else {
                expect(start).toMatch(/\nexec "\$@"$/);
                expect(subject.runOf!(fake)).toEqual(spec);
                expect(subject.loginOf!(fake)).toMatchObject({ username: auth.username, password: auth.password });
            }
            await provider.deleteServer(s, fast);
            expect(fake.liveServers()).toBe(before);
        });

        it(`${subject.name}: an entrypoint takes the place of the image's, and of its default command, whatever else the server is given${vm ? '' : '; with none named, the image\'s is kept unless the library starts something first'}`, async () => {
            const { provider, fake } = subject.make();
            const [offer] = await provider.listOffers(GPU);
            const userData = '#!/bin/sh\necho ready > /root/ready\n';
            // A key and a script, each of which the library starts first in a container of its own. Every VM here has the key (Lambda's must).
            const given: Array<Partial<CreateServerOptions>> = [...(vm ? [] : [{ sshKeys: undefined }, { sshKeys: undefined, userData }]), {}, { userData }];
            /** What a container runs on a server given each of those, in turn. */
            const lines = async (container: Pick<ContainerSpec, 'entrypoint' | 'command'>) => {
                const out: string[][] = [];
                for (const o of given) {
                    const s = await rent(provider, offer, { ...o, container: { image: OWN_START.image, ...container } });
                    out.push(handedOver(commandLine(OWN_START, vm ? dockerStart(subject.startOf(fake), OWN_START.image) : subject.toldOf!(fake))).command);
                    await provider.deleteServer(s, fast);
                }
                return out;
            };
            for (const { container, runs } of ENTRYPOINTS) expect([container, await lines(container)]).toEqual([container, given.map(() => runs)]);
            // The image's own entrypoint cannot be read from here, so what the library starts first takes its place: the command is then the whole command line.
            const kept = [...OWN_START.entrypoint, 'serve'];
            expect(await lines({ command: ['serve'] })).toEqual(vm ? [kept, kept] : [kept, ['serve'], ['serve'], ['serve']]);
        });

        if (vm && capabilities.compute.cpu) {
            it(`${subject.name}: a VM without GPUs runs it with no GPU set-up, and the container's script alone without user data of its own`, async () => {
                const { provider, fake } = subject.make();
                const [offer] = await provider.listOffers({ kind: 'cpu' });
                const s = await rent(provider, offer, { container: { image: 'busybox:1.36' } });
                const start = subject.startOf(fake) ?? '';
                expect(start).toMatch(/^#!\/bin\/bash\n/);
                expect(start).not.toContain('nvidia');
                expect(start).toContain(`$GPUS 'busybox:1.36'\n`);
                await provider.deleteServer(s, fast);
            });
        }

        it(`${subject.name}: a container that cannot run as asked is refused before anything is rented, stored or uploaded`, async () => {
            const { provider, fake } = subject.make();
            const [offer] = await provider.listOffers(GPU);
            await requireCapability(provider, 'sshKeys').addSSHKey(KEY, 'contract');
            /** What was asked of the platform that changes something (Vast searches with a POST). */
            const written = () => fake.calls.filter((c) => c.method !== 'GET' && !c.path.startsWith('/api/v0/bundles/')).length;
            const before = written();
            const create = (o: Partial<CreateServerOptions>) => rent(provider, offer, o);
            await expect(create({ container: { image: '' } })).rejects.toThrow(`${provider.id}: a container needs an image`);
            await expect(create({ container: { ...spec, ports: ['80:8080'] } })).rejects.toThrow(/bad port "80:8080": use <port>\/<tcp\|udp\|http>, the port from 1 to 65535$/);
            await expect(create({ container: { ...spec, image: { os: 'ubuntu20', cuda: '13.0' }, registryAuth: auth } })).rejects.toBeInstanceOf(NotSupportedError);
            for (const { entrypoint, refusal } of NO_ENTRYPOINTS) {
                await expect(create({ container: { image: spec.image, entrypoint } })).rejects.toMatchObject({ name: 'ProviderError', message: `${provider.id}: ${refusal}` });
            }
            if (vm) {
                await expect(create({ container: { ...spec, env: { 'NOT-A-NAME': '1' } } })).rejects.toThrow(/container: bad env name "NOT-A-NAME"/);
            } else {
                await expect(create({ container: spec, image: 'ubuntu24' })).rejects.toThrow(/pass "container" or "image", not both/);
                // An image of the caller's own has a start of its own, which the SSH server and the script would replace by nothing.
                await expect(create({ container: { image: spec.image } })).rejects.toMatchObject({ name: 'NotSupportedError', message: expect.stringContaining('option "sshKeys" without "container.command"') });
                await expect(create({ sshKeys: undefined, userData: 'true', container: { image: spec.image } })).rejects.toMatchObject({ name: 'NotSupportedError', message: expect.stringContaining('option "userData" without "container.command"') });
                await expect(create({ userData: '#cloud-config\npackages: [git]\n' })).rejects.toMatchObject({ name: 'NotSupportedError', message: expect.stringContaining('"userData" as cloud-config') });
            }
            expect(written()).toBe(before);
        });
    }
});

describe('attaching a volume to a server that runs, where the platform can', () => {
    const withAttach = CONTRACT_SUBJECTS.filter((x) => supports(x.make().provider, 'volumeAttach'));

    for (const subject of CONTRACT_SUBJECTS.filter((x) => !withAttach.includes(x))) {
        it(`${subject.name}: has no volumeAttach (its volumes are mounted when a server is created)`, () => {
            expect(() => requireCapability(subject.make().provider, 'volumeAttach')).toThrow(/the "volumeAttach" capability/);
        });
    }

    for (const subject of withAttach) {
        it(`${subject.name}: a volume of each kind it makes is attached and detached where capabilities.volumeAttach says so, and refused by both calls where it does not, with nothing changed`, async () => {
            const { provider: made, fake } = subject.make();
            const provider = requireCapability(requireCapability(made, 'volumes'), 'volumeAttach');
            const { volumes, volumeAttach } = provider.capabilities;
            const kinds = (['block', 'shared'] as const).filter((kind) => volumes[kind]);
            // One it does not make it does not attach, and one that attached none would not have the capability.
            expect(Object.entries(volumeAttach).filter(([kind, can]) => can && !kinds.includes(kind as 'block' | 'shared'))).toEqual([]);
            expect(kinds.some((kind) => volumeAttach[kind])).toBe(true);
            for (const kind of kinds) {
                const { offer, region } = await volumePlace(subject, provider, kind);
                const vol = await provider.createVolume({ name: `contract-${kind}`, region, sizeGb: Math.max(60, volumes[kind]!.minGb ?? 0), shared: kind === 'shared' });
                const s = await run(provider, offer, { region });
                const mounts = async () => (await provider.getServer(s))?.mounts;
                if (volumeAttach[kind]) {
                    await provider.attachVolume(vol, s, fast);
                    expect([kind, await mounts()]).toEqual([kind, [{ volumeId: vol.id }]]);
                    await provider.detachVolume(vol, s, fast);
                } else {
                    const asked = fake.calls.length;
                    await expect(provider.attachVolume(vol, s, fast)).rejects.toBeInstanceOf(NotSupportedError);
                    await expect(provider.detachVolume(vol, s, fast)).rejects.toBeInstanceOf(NotSupportedError);
                    expect(fake.calls.slice(asked).filter((c) => c.method !== 'GET')).toEqual([]);
                }
                expect([kind, await mounts(), (await provider.getVolume(vol))?.status]).toEqual([kind, undefined, 'available']);
                await provider.deleteServer(s, fast);
                await provider.deleteVolume(vol, fast);
            }
        });

        it(`${subject.name}: attach and detach while it runs, both idempotent; an attached volume is the server's to mount, and outlives it`, async () => {
            const { provider: made, fake } = subject.make();
            const provider = requireCapability(requireCapability(made, 'volumes'), 'volumeAttach');
            const [offer] = await provider.listOffers(GPU);
            const region = offer.regions[0];
            const before = fake.liveServers();
            const vol = await provider.createVolume({ name: 'contract-hot', region, sizeGb: 10 });
            const s = await run(provider, offer);
            await provider.attachVolume(vol, s, fast);
            expect(await provider.getVolume(vol)).toMatchObject({ status: 'attached', serverIds: [s.id] });
            // No path: the library mounts only what a create names.
            expect((await provider.getServer(s))?.mounts).toEqual([{ volumeId: vol.id }]);
            await expect(provider.attachVolume(vol.id, s.id, fast)).resolves.toBeUndefined();
            await provider.detachVolume(vol, s, fast);
            expect(await provider.getVolume(vol)).toMatchObject({ status: 'available', serverIds: [] });
            expect((await provider.getServer(s))?.mounts).toBeUndefined();
            await expect(provider.detachVolume(vol.id, s.id, fast)).resolves.toBeUndefined();
            // Attached again, it is kept when the server is deleted.
            await provider.attachVolume(vol, s, fast);
            await provider.deleteServer(s, fast);
            expect(await provider.getVolume(vol)).toMatchObject({ status: 'available' });
            await provider.deleteVolume(vol);
            expect(fake.liveServers()).toBe(before);
        });

        it(`${subject.name}: a volume elsewhere, or one another server holds, is refused`, async () => {
            const provider = requireCapability(requireCapability(subject.make().provider, 'volumes'), 'volumeAttach');
            const [offer] = await provider.listOffers(GPU);
            const region = offer.regions[0];
            const far = await provider.createVolume({ name: 'contract-far', region: subject.elsewhere!(region, 'block')!, sizeGb: 10 });
            const vol = await provider.createVolume({ name: 'contract-held', region, sizeGb: 10 });
            const a = await run(provider, offer, { mounts: [{ volume: vol }] });
            const b = await run(provider, offer);
            await expect(provider.attachVolume(far, b, fast)).rejects.toThrow(far.region);
            await expect(provider.attachVolume(vol, b, fast)).rejects.toThrow(/attached|in_use/);
            expect(await provider.getVolume(vol)).toMatchObject({ serverIds: [a.id] });
        });

        it(`${subject.name}: a volume the server was created with keeps its path when it is attached again, and loses it with the server's hold on it`, async () => {
            const provider = requireCapability(requireCapability(subject.make().provider, 'volumes'), 'volumeAttach');
            const [offer] = await provider.listOffers(GPU);
            const vol = await provider.createVolume({ name: 'contract-mounted', region: offer.regions[0], sizeGb: 10 });
            const s = await run(provider, offer, { mounts: [{ volume: vol, path: '/data' }] });
            await provider.attachVolume(vol, s, fast);
            expect((await provider.getServer(s))?.mounts).toEqual([{ volumeId: vol.id, path: '/data' }]);
            await provider.detachVolume(vol, s, fast);
            expect((await provider.getServer(s))?.mounts).toBeUndefined();
        });
    }
});
