// The base class's own behaviour, on a scripted provider: waits through
// transient failures, verified deletes, and the one reading of what a caller
// asks for that every provider shares: a record or its id, an offer and where
// it goes, the library's enums in a platform's names, a container and how it
// starts, mounts, a volume's kind and size.

import { CapabilityDescriptor, requireCapability, supports } from '../capabilities';
import { CUDA_TYPES, MACHINE_TYPES, REGION_TYPES } from '../constants';
import { NotFoundError, NotSupportedError, ProviderError, TransportError } from '../errors';
import { testPublicKey } from '../testing/fakes/util';
import type { ComputeTraits, SSHKeyTraits, VolumeTraits } from '../capabilities';
import type { ContainerSpec, CreateServerOptions, ImageChoice, Offer, OfferQuery, Server, ServerImage, ServerStatus, SSHKey, Volume, WaitOptions } from '../types';
import { BaseProvider, EnumTranslations } from './BaseProvider';
import { ApiClient, containerBootScript, sshdBootScript, userDataScript } from './utils';

const offer: Offer = { provider: 'scripted', id: 'o', gpu: 'L4', vendor: 'nvidia', gpuCount: 1, vramGb: 24, pricePerHour: 1, regions: ['par-1', 'par-2'], diskGb: 100, raw: {} };

/** A provider whose getServer answers from a script, and whose readings of a caller's options are open to the tests. */
class ScriptedProvider extends BaseProvider {
    readonly id = 'scripted';
    readonly capabilities: CapabilityDescriptor & { readonly compute: Readonly<ComputeTraits>, readonly sshKeys: Readonly<SSHKeyTraits>, readonly volumes?: Readonly<VolumeTraits> } = { compute: { kind: 'vm', gpu: true, cpu: false }, sshKeys: { scope: 'server' } };
    protected readonly enums: EnumTranslations = {
        regions: { [REGION_TYPES.FRANCE_PARIS]: 'par-1' }, machines: { [MACHINE_TYPES.UBUNTU_24]: 'noble' }, cudaMachines: { [MACHINE_TYPES.UBUNTU_24]: 'noble-gpu' },
    };
    reads = 0;
    /** The queries listOffers was asked. */
    readonly queries: OfferQuery[] = [];
    offers: Offer[] = [offer];
    /** The wait options each delete was given. */
    readonly deletes: WaitOptions[] = [];
    /** What a delete does besides: nothing, or it throws. */
    removes: () => void = () => {};

    constructor(private readonly script: Array<Partial<Server> | null | Error> = [], sleep: (ms: number) => Promise<unknown> = async () => {}) {
        super(new ApiClient({ apiKey: 'k', sleep }, 'https://api.example.com', 'scripted'));
    }

    async listOffers(query: OfferQuery = {}): Promise<Offer[]> {
        this.queries.push(query);
        return this.offers;
    }

    async createServer(o: CreateServerOptions): Promise<Server> {
        return this.server({ name: o.name });
    }

    async getServer(): Promise<Server | null> {
        const next = this.script[Math.min(this.reads++, this.script.length - 1)];
        if (next instanceof Error) throw next;
        return next ? this.server(next) : null;
    }

    async listServers(): Promise<Server[]> {
        return [];
    }

    async listSSHKeys(): Promise<SSHKey[]> {
        return [];
    }

    async addSSHKey(publicKey: string, name: string): Promise<SSHKey> {
        return { provider: this.id, id: name, name, publicKey, fingerprint: '' };
    }

    async deleteSSHKey(): Promise<void> {}

    protected async removeServer(_id: string, o: WaitOptions): Promise<void> {
        this.deletes.push(o);
        this.removes();
    }

    callApi(path: string) {
        return this.api.request('GET', path);
    }

    stopped(o?: WaitOptions) {
        return this.waitUntilStopped('s1', o);
    }

    started(o: WaitOptions = {}) {
        return this.untilRunning('s1', o, false);
    }

    restarted(o?: WaitOptions, passing?: ServerStatus[]) {
        return this.waitUntilRestarted('s1', o, passing);
    }

    refusal(status: ServerStatus) {
        return this.notRunning('s1', status);
    }

    /** Where a create goes, by its offer, its region and what else says where. */
    async place(o: Pick<CreateServerOptions, 'offer' | 'region'>, ...bound: string[][]) {
        return this.placeOf(this.regionName(o.region), this.offerOf(o), ...bound);
    }

    rented(o: Pick<CreateServerOptions, 'offer'>) {
        return this.offerOf(o);
    }

    keys(o: Pick<CreateServerOptions, 'sshKeys'>) {
        return this.keysOf(o);
    }

    async fixedDisk(o: Pick<CreateServerOptions, 'offer' | 'diskGb'>) {
        return this.checkFixedDisk(o, this.offerOf(o).read);
    }

    image(image?: ImageChoice) {
        return this.imageOf(image);
    }

    imageRegions(image?: ImageChoice) {
        return this.regionsOf(image);
    }

    vmImage(os: string, gpu: boolean, gpuImages?: EnumTranslations['cudaMachines']) {
        return gpuImages ? this.imageName(os, gpu, gpuImages) : this.imageName(os, gpu);
    }

    container(o: Pick<CreateServerOptions, 'image' | 'container'>) {
        return this.containerOf(o);
    }

    start(o: Pick<CreateServerOptions, 'image' | 'container'>, keys: string[], userData?: string) {
        return this.containerStart(this.containerOf(o), keys, userData);
    }

    launch(c: Pick<ContainerSpec, 'entrypoint' | 'command'>, start?: string) {
        return this.launched(c, start);
    }

    oneStart(c: Pick<ContainerSpec, 'entrypoint'>, own: Record<string, unknown> | undefined, fields: string[]) {
        return this.checkOneStart(c, own, fields);
    }

    userData(o: { userData?: string, container?: ContainerSpec }, more: { gpu?: boolean, own?: Array<string | undefined>, paths?: string[] } = {}) {
        return this.userDataWith(o, { gpu: false, ...more });
    }

    ports(ports?: string[]) {
        return this.portsOf(ports);
    }

    mounts(m?: CreateServerOptions['mounts']) {
        return this.mountsOf(m);
    }

    volume(o: { sizeGb?: number, shared?: boolean }) {
        return this.volumeOf(o);
    }

    private server(o: Partial<Server>): Server {
        return { provider: this.id, id: 's1', name: 'n', status: 'pending', providerStatus: 'x', tags: [], raw: {}, ...o };
    }
}

describe('BaseProvider', () => {
    const fast = { intervalMs: 0, timeoutMs: 1000 };

    it('waits through transient failures until running with an address', async () => {
        const p = new ScriptedProvider([{ status: 'pending' }, new TransportError('reset'), new ProviderError('scripted', '502', { retriable: true }),
            { status: 'running' }, { status: 'running', ip: '192.0.2.1' }]);
        expect(await p.waitUntilRunning('s1', fast)).toMatchObject({ status: 'running', ip: '192.0.2.1' });
        expect(p.reads).toBe(5);
    });

    it('stops waiting at once when the server errors, disappears, or a read fails for good', async () => {
        await expect(new ScriptedProvider([{ status: 'pending' }, { status: 'error', providerStatus: 'unhealthy' }]).waitUntilRunning('s1', fast))
            .rejects.toThrow(/is error \(unhealthy\)/);
        await expect(new ScriptedProvider([null]).waitUntilRunning('s1', fast)).rejects.toThrow(/disappeared/);
        await expect(new ScriptedProvider([new ProviderError('scripted', 'bad key')]).waitUntilRunning('s1', fast)).rejects.toThrow(/bad key/);
    });

    it('times out with the last state it saw', async () => {
        await expect(new ScriptedProvider([{ status: 'pending', providerStatus: 'booting' }]).waitForServer('s1', () => false, { intervalMs: 0, timeoutMs: 20 }))
            .rejects.toThrow(/timed out .* pending \(booting\)/);
    });

    it('times out saying the server was gone at the last read, or that no read got an answer', async () => {
        const now = { intervalMs: 0, timeoutMs: 0 };
        await expect(new ScriptedProvider([null]).waitForServer('s1', () => false, now))
            .rejects.toMatchObject({ code: 'timeout', message: 'scripted: timed out after 0 s waiting for server s1: gone' });
        await expect(new ScriptedProvider([new TransportError('reset')]).waitForServer('s1', () => true, now))
            .rejects.toMatchObject({ code: 'timeout', message: 'scripted: timed out after 0 s waiting for server s1: never read' });
    });

    it('deletes again until the server is verified gone, and throws when it never is: it may still bill', async () => {
        const p = new ScriptedProvider([{ status: 'running' }, { status: 'stopping' }, null]);
        await expect(p.deleteServer('s1', fast)).resolves.toBeUndefined();
        expect([p.deletes.length, p.reads]).toEqual([3, 3]);
        await expect(new ScriptedProvider([{ status: 'terminated' }]).deleteServer('s1', fast)).resolves.toBeUndefined();
        const stuck = new ScriptedProvider([{ status: 'running', providerStatus: 'active' }]);
        await expect(stuck.deleteServer('s1', { intervalMs: 0, timeoutMs: 0 })).rejects.toMatchObject({
            name: 'ProviderError', code: 'timeout', message: 'scripted: server s1 is not deleted after 0 s (still running (active) after its delete was accepted): it may still bill',
        });
    });

    it('a delete the provider keeps refusing is the reason the wait gives up: thrown, with the refusal as its cause', async () => {
        const refusal = new ProviderError('scripted', 'precondition_failed: the server must be stopped first', { status: 400 });
        const p = new ScriptedProvider([{ status: 'running' }]);
        p.removes = () => { throw refusal; };
        await expect(p.deleteServer('s1', { intervalMs: 0, timeoutMs: 0 })).rejects.toMatchObject({
            name: 'ProviderError', code: 'timeout', cause: refusal,
            message: 'scripted: server s1 is not deleted after 0 s (the delete kept failing: scripted: precondition_failed: the server must be stopped first): it may still bill',
        });
    });

    it('a server gone after a delete that failed for good is no verified delete: what it deleted besides is left, and that is thrown', async () => {
        // A lasting failure (Scaleway: its Block volume refused deletion) while the server itself went.
        const lasting = new ProviderError('scripted', 'server s1 is deleted, but its block volume v1 is not', { code: 'left_behind' });
        const p = new ScriptedProvider([{ status: 'running' }, null]);
        p.removes = () => { throw lasting; };
        await expect(p.deleteServer('s1', fast)).rejects.toBe(lasting);
        // A failure that may be transient is one the server outlived or not: its being gone decides.
        const q = new ScriptedProvider([null]);
        q.removes = () => { throw new ProviderError('scripted', '502', { retriable: true }); };
        await expect(q.deleteServer('s1', fast)).resolves.toBeUndefined();
    });

    it('a read that fails while it deletes is read again when it may be transient; any other failure is thrown', async () => {
        const blip = new ScriptedProvider([new TransportError('reset'), null]);
        await expect(blip.deleteServer('s1', fast)).resolves.toBeUndefined();
        expect([blip.deletes.length, blip.reads]).toEqual([2, 2]);
        const badKey = new ProviderError('scripted', 'bad key', { status: 401 });
        const denied = new ScriptedProvider([badKey, null]);
        await expect(denied.deleteServer('s1', fast)).rejects.toBe(badKey);
        expect([denied.deletes.length, denied.reads]).toEqual([1, 1]);
    });

    it('without a timeout of its own, deletes for five minutes, 5 s apart, each delete given the time left; the timeout says how long it tried', async () => {
        // A clock that moves only when the provider sleeps.
        let now = Date.parse('2026-10-09T12:00:00Z');
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        try {
            const refusal = new ProviderError('scripted', 'locked', { status: 409 });
            const p = new ScriptedProvider([{ status: 'running' }], async (ms) => { now += ms; });
            p.removes = () => { throw refusal; };
            await expect(p.deleteServer('s1')).rejects.toMatchObject({
                code: 'timeout', cause: refusal, message: 'scripted: server s1 is not deleted after 300 s (the delete kept failing: scripted: locked): it may still bill',
            });
            expect(p.deletes).toEqual(Array.from({ length: 61 }, (_, i) => ({ timeoutMs: 300_000 - i * 5000 })));
        } finally {
            jest.restoreAllMocks();
        }
    });

    it('gives each delete the time left, so a provider whose delete waits waits no longer than the caller allows', async () => {
        const p = new ScriptedProvider([{ status: 'running' }, null]);
        await p.deleteServer('s1', { timeoutMs: 60_000, intervalMs: 0 });
        expect(p.deletes).toHaveLength(2);
        for (const o of p.deletes) {
            expect(o.timeoutMs).toBeGreaterThan(55_000);
            expect(o.timeoutMs).toBeLessThanOrEqual(60_000);
            expect(o.intervalMs).toBe(0);
        }
        // Without an interval of its own, the provider keeps its own.
        const q = new ScriptedProvider([null]);
        await q.deleteServer('s1', { timeoutMs: 1000 });
        expect(q.deletes[0]).not.toHaveProperty('intervalMs');
    });

    it('returns once what the server held is let go of too, read before the delete and waited for in the time left', async () => {
        const told: string[] = [];
        class Holding extends ScriptedProvider {
            protected override async letGo(id: string) {
                told.push(`held by ${id} after ${this.deletes.length} deletes`);
                return async (o: WaitOptions) => {
                    told.push(`let go after ${this.deletes.length} deletes, within ${o.timeoutMs! > 50_000 && o.timeoutMs! <= 60_000} ${o.intervalMs}`);
                };
            }
        }
        await new Holding([{ status: 'stopping' }, null]).deleteServer('s1', { timeoutMs: 60_000, intervalMs: 0 });
        expect(told).toEqual(['held by s1 after 0 deletes', 'let go after 2 deletes, within true 0']);
    });

    it('getServerCost: the current run, from the rate and start the provider reports; null when it reports none, or the server is gone', async () => {
        const start = Date.parse('2026-10-02T12:00:00Z');
        const running = { status: 'running' as const, pricePerHour: 1.8, billingStartedAt: start, billing: { incrementSeconds: 60, minimumSeconds: 0 } };
        expect(await new ScriptedProvider([running]).getServerCost('s1', start + 90_000)).toEqual({ usd: 0.06, pricePerHour: 1.8, from: start, to: start + 90_000, billedSeconds: 120 });
        expect(await new ScriptedProvider([{ status: 'stopped', pricePerHour: 1.8 }]).getServerCost('s1')).toBeNull();
        expect(await new ScriptedProvider([null]).getServerCost('s1')).toBeNull();
    });

    it('a record or its id names it; another provider\'s record, and what names nothing, are refused', async () => {
        const p = new ScriptedProvider([{ status: 'running', ip: '192.0.2.1' }]);
        const [record, theirs] = [{ provider: 'scripted', id: 's1' } as Server, { provider: 'other', id: 's1' } as Server];
        expect((await p.waitUntilRunning(record, fast)).id).toBe('s1');
        await expect(p.waitUntilRunning(theirs, fast)).rejects.toMatchObject({ name: 'ProviderError', message: "scripted: server s1 is other's, not scripted's" });
        for (const nothing of ['', '  ', undefined, null, {}, { id: '' }, 42]) {
            await expect(p.deleteServer(nothing as unknown as Server)).rejects.toMatchObject({ name: 'ProviderError', message: "scripted: no server is named: pass one of scripted's, or its id" });
        }
        expect(p.deletes).toEqual([]);
        const key = { provider: 'scripted', id: 'k1' } as SSHKey;
        expect(p.keys({ sshKeys: [key, 'my-laptop'] })).toEqual(['k1', 'my-laptop']);
        expect(p.keys({})).toEqual([]);
        expect(() => p.keys({ sshKeys: [{ ...key, provider: 'other' }] })).toThrow("scripted: SSH key k1 is other's, not scripted's");
        expect(() => p.rented({ offer: { ...offer, provider: 'other' } })).toThrow("scripted: offer o is other's, not scripted's");
        expect(() => p.rented({ offer: undefined as unknown as string })).toThrow("scripted: no offer is named: pass one of scripted's, or its id");
    });

    it('an offer is read as it was passed, or looked up by its id, once, whatever its stock; an id that is none is not found', async () => {
        const p = new ScriptedProvider();
        const passed = p.rented({ offer });
        expect([passed.id, passed.offer, await passed.read()]).toEqual(['o', offer, offer]);
        expect(p.queries).toEqual([]);
        const named = p.rented({ offer: 'o' });
        expect([named.id, named.offer]).toEqual(['o', undefined]);
        expect([await named.read(), await named.read()]).toEqual([offer, offer]);
        expect(p.queries).toEqual([{ includeUnavailable: true, includeInterruptible: true }]);
        await expect(p.rented({ offer: 'x' }).read()).rejects.toEqual(new NotFoundError('scripted', 'no offer "x" (listOffers lists them)'));
    });

    it('a create goes to the region asked for, else where its volumes or its image are, else to the offer\'s first with stock', async () => {
        const p = new ScriptedProvider();
        // Asked for, by the library's name or the platform's own: nothing is looked up.
        expect(await p.place({ offer: 'o', region: REGION_TYPES.FRANCE_PARIS })).toBe('par-1');
        expect(await p.place({ offer: 'o', region: 'par-9' }, ['par-2'])).toBe('par-9');
        await expect(p.place({ offer: 'o', region: REGION_TYPES.US_NEW_YORK })).rejects.toMatchObject({
            name: 'NotSupportedError', message: `scripted: region "${REGION_TYPES.US_NEW_YORK}" (scripted has no place there) is not supported`,
        });
        // In one place only: there. In several: the offer's first of them with stock, else the first. What says nothing is passed over.
        expect(await p.place({ offer: 'o' }, ['par-3'])).toBe('par-3');
        expect(await p.place({ offer: 'o' }, [], ['par-3'])).toBe('par-3');
        expect(p.queries).toEqual([]);
        expect(await p.place({ offer }, ['par-3', 'par-2'])).toBe('par-2');
        expect(await p.place({ offer }, ['par-3', 'par-4'])).toBe('par-3');
        expect(await p.place({ offer }, ['par-2'], ['par-1'])).toBe('par-2');
        // Nothing says: the offer does, an id's looked up. An offer's own region is the platform's already, never read as an enum.
        expect([await p.place({ offer }), await p.place({ offer: 'o' })]).toEqual(['par-1', 'par-1']);
        expect(await p.place({ offer: { ...offer, regions: [REGION_TYPES.US_NEW_YORK] } })).toBe(REGION_TYPES.US_NEW_YORK);
        const none = { name: 'CapacityError', message: 'scripted: offer o has no stock anywhere right now: pick an offer with regions, or ask for a region' };
        await expect(p.place({ offer: { ...offer, regions: [] } })).rejects.toMatchObject(none);
        p.offers = [{ ...offer, regions: [] }];
        await expect(p.place({ offer: 'o' })).rejects.toMatchObject(none);
    });

    it('where the disk comes with the offer, one with less than is asked is no capacity; a size that is none is refused', async () => {
        const p = new ScriptedProvider();
        await expect(p.fixedDisk({ offer: 'o' })).resolves.toBeUndefined();
        expect(p.queries).toEqual([]);
        await expect(p.fixedDisk({ offer: 'o', diskGb: 100 })).resolves.toBeUndefined();
        for (const o of ['o', offer]) {
            await expect(p.fixedDisk({ offer: o, diskGb: 100.5 })).rejects.toMatchObject({
                name: 'CapacityError', message: 'scripted: offer o has a 100 GB disk, less than the 100.5 GB asked for (diskGb): pick one with more',
            });
        }
        await expect(p.fixedDisk({ offer, diskGb: 0 })).rejects.toMatchObject({ name: 'ProviderError', message: 'scripted: diskGb is a size in GB above 0, not 0' });
    });

    it('an image is one of the library\'s names, a record of the account\'s or the platform\'s own name; anything else is refused, with what it may have meant', () => {
        const p = new ScriptedProvider();
        expect(p.image()).toEqual({});
        expect(p.image(MACHINE_TYPES.UBUNTU_24)).toEqual({ spec: { os: 'ubuntu24' } });
        expect(p.image({ os: 'ubuntu24', cuda: CUDA_TYPES.CUDA_12_8 })).toEqual({ spec: { os: 'ubuntu24', cuda: '12.8' } });
        expect(p.image({ id: 'my-image' })).toEqual({ own: 'my-image' });
        const record: ServerImage = { provider: 'scripted', id: 'i1', name: 'golden', status: 'available', providerStatus: 'x', regions: ['par-2'], raw: {} };
        expect(p.image(record)).toEqual({ own: 'i1' });
        expect(() => p.image({ ...record, provider: 'other' })).toThrow("scripted: image i1 is other's, not scripted's");
        expect(() => p.image({ id: '' })).toThrow("scripted: no image is named: pass one of scripted's, or its id");
        expect(() => p.image('my-image' as MACHINE_TYPES)).toThrow(expect.objectContaining({
            name: 'ProviderError', provider: 'scripted',
            message: 'scripted: image "my-image" is no name of the library\'s (MACHINE_TYPES): a name of scripted\'s own is { id: "my-image" }, and a registry image runs as container: { image: "my-image" }',
        }));
        expect(() => p.image({ os: 'ubuntu24', cuda: '12.7' as '12.8' })).toThrow(expect.objectContaining({
            name: 'ProviderError', message: expect.stringMatching(/^scripted: bad image cuda "12\.7": use a CUDA_TYPES member \(11\.8, /),
        }));
        // Where a record of one boots is said by it alone.
        expect([p.imageRegions(record), p.imageRegions({ id: 'i1' }), p.imageRegions('ubuntu24'), p.imageRegions()]).toEqual([['par-2'], undefined, undefined, undefined]);
    });

    it('a VM boots the platform\'s image of an Ubuntu, or its GPU image of it, the one the caller has for what is rented; one it has none of is refused', () => {
        const p = new ScriptedProvider();
        expect([p.vmImage('ubuntu24', false), p.vmImage('ubuntu24', true)]).toEqual(['noble', 'noble-gpu']);
        const eight = { [MACHINE_TYPES.UBUNTU_24]: 'noble-8gpu' };
        expect([p.vmImage('ubuntu24', true, eight), p.vmImage('ubuntu24', false, eight)]).toEqual(['noble-8gpu', 'noble']);
        expect(() => p.vmImage('ubuntu22', false)).toThrow(new NotSupportedError('scripted', 'image "ubuntu22" (scripted has no image of that Ubuntu)'));
        expect(() => p.vmImage('ubuntu22', true)).toThrow(new NotSupportedError('scripted', 'image "ubuntu22" (scripted has no GPU image of that Ubuntu)'));
        expect(() => p.vmImage('ubuntu24', true, {})).toThrow(NotSupportedError);
        class NoGpuImages extends ScriptedProvider {
            protected readonly enums: EnumTranslations = { machines: { [MACHINE_TYPES.UBUNTU_24]: 'noble' } };
        }
        expect(() => new NoGpuImages().vmImage('ubuntu24', true)).toThrow(NotSupportedError);
    });

    it('a container platform runs `container`, else `image`, else Ubuntu 24.04: Docker Hub\'s images by the library\'s names, kept up where no command is given, on a host that runs the CUDA asked for', () => {
        const p = new ScriptedProvider();
        const up = ['sleep', 'infinity'];
        expect(p.container({})).toEqual({ image: 'ubuntu:24.04', command: up });
        expect(p.container({ image: { os: 'ubuntu22' } })).toEqual({ image: 'ubuntu:22.04', command: up });
        expect(p.container({ image: { os: 'ubuntu24', cuda: '12.8' } })).toEqual({ image: 'nvidia/cuda:12.8.2-base-ubuntu24.04', command: up, minCudaVersion: '12.8' });
        expect(p.container({ image: { id: 'ghcr.io/acme/app:1' } })).toEqual({ image: 'ghcr.io/acme/app:1' });
        const spec = { image: 'busybox', env: { A: 'b' }, command: ['run'], ports: ['80/tcp'], registryAuth: { username: 'u', password: 'p' } };
        expect(p.container({ container: spec })).toEqual(spec);
        expect(p.container({ container: { image: { os: 'ubuntu22', cuda: '13.1' }, command: ['run'], minCudaVersion: '13.0' } }))
            .toEqual({ image: 'nvidia/cuda:13.1.2-base-ubuntu22.04', command: ['run'], minCudaVersion: '13.0' });
        expect(() => p.container({ container: { image: '' } })).toThrow('scripted: a container needs an image');
        expect(() => p.container({ image: 'ubuntu24', container: { image: 'busybox' } })).toThrow('scripted: pass "container" or "image", not both (the container is the server here: no image boots under it)');
        // What no image exists for is not supported, as on a VM: one error class for it, whatever the platform runs.
        expect(() => p.container({ image: { os: 'ubuntu24', cuda: '12.4' } })).toThrow(expect.objectContaining({
            name: 'NotSupportedError', message: 'scripted: image "ubuntu24" with cuda "12.4" (NVIDIA publishes no CUDA 12.4 image of Ubuntu 24.04: it has 20.04, 22.04) is not supported',
        }));
    });

    it('a container starts its SSH server, then the user\'s script, then its command; with neither it is left to start as it does', () => {
        const p = new ScriptedProvider();
        const [key, script] = [testPublicKey(), '#!/bin/sh\ntrue\n'];
        expect(p.start({}, [])).toBeUndefined();
        expect(p.start({}, [key])).toBe(`${sshdBootScript([key])}exec "$@"`);
        expect(p.start({}, [], script)).toBe(`${userDataScript(script)}exec "$@"`);
        expect(p.start({}, [key], script)).toBe(`${sshdBootScript([key])}${userDataScript(script)}exec "$@"`);
        // An image of the caller's own says nothing of what it runs: it must be told, or it would run nothing.
        const own: Pick<CreateServerOptions, 'container'> = { container: { image: 'busybox' } };
        expect(p.start(own, [])).toBeUndefined();
        expect(() => p.start(own, [key])).toThrow(new NotSupportedError('scripted', 'createServer option "sshKeys" without "container.command" on an image of your own (an SSH server is started before the command, which replaces the image\'s own start: say what it runs)'));
        expect(() => p.start(own, [], script)).toThrow(new NotSupportedError('scripted', 'createServer option "userData" without "container.command" on an image of your own (the script is run before the command, which replaces the image\'s own start: say what it runs)'));
        expect(p.start({ container: { image: 'busybox', command: ['top'] } }, [key])).toBe(`${sshdBootScript([key])}exec "$@"`);
        expect(() => p.start({}, [], ' #cloud-config\npackages: [git]\n')).toThrow(new NotSupportedError('scripted', 'createServer option "userData" as cloud-config (a container runs no cloud-init: pass a script)'));
        expect(() => p.start({}, ['not a key'])).toThrow(expect.objectContaining({ name: 'ProviderError', message: expect.stringMatching(/^scripted: bad public key "not a key"/) }));
        // An entrypoint of the container's own says what runs as well as a command does.
        expect(p.start({ container: { image: 'busybox', entrypoint: ['/start.sh'] } }, [key])).toBe(`${sshdBootScript([key])}exec "$@"`);
    });

    it('a container platform is told what runs: the container\'s entrypoint and command, or a start of the library\'s, which is given the whole of both', () => {
        const p = new ScriptedProvider();
        const [own, command] = [{ entrypoint: ['python', '-u'], command: ['serve.py'] }, { command: ['serve', '--port', '8000'] }];
        expect(p.launch(own)).toEqual({ entrypoint: ['python', '-u'], args: ['serve.py'] });
        expect(p.launch(own, 'START')).toEqual({ entrypoint: ['sh', '-c', 'START', 'asap-vps'], args: ['python', '-u', 'serve.py'] });
        expect(p.launch({ entrypoint: [], ...command }, 'START')).toEqual({ entrypoint: ['sh', '-c', 'START', 'asap-vps'], args: ['serve', '--port', '8000'] });
        // With none named the image's is kept, but where the library's start takes its place.
        expect(p.launch(command)).toEqual({ args: ['serve', '--port', '8000'] });
        expect(p.launch(command, 'START')).toEqual({ entrypoint: ['sh', '-c', 'START', 'asap-vps'], args: ['serve', '--port', '8000'] });
        expect(p.launch({})).toEqual({ args: [] });
        expect(() => p.launch({ entrypoint: [] })).toThrow(expect.objectContaining({
            name: 'ProviderError', message: 'scripted: container.entrypoint [] is no entrypoint at all, which leaves container.command to run: pass one',
        }));
    });

    it('a container\'s own entrypoint beside a field of the platform\'s that says what runs is refused: one of the two would be lost', () => {
        const p = new ScriptedProvider();
        const [own, fields] = [{ entrypoint: ['/start.sh'] }, ['entrypoint', 'cmd']];
        expect(() => p.oneStart(own, { disk: 5, cmd: [] }, fields)).toThrow(new ProviderError('scripted', 'pass container.entrypoint or providerOptions.cmd, not both'));
        for (const [c, providerOptions] of [[own, { disk: 5 }], [own, undefined], [{}, { entrypoint: ['/start.sh'] }]] as Array<[{ entrypoint?: string[] }, Record<string, unknown> | undefined]>) {
            expect([c, providerOptions, p.oneStart(c, providerOptions, fields)]).toEqual([c, providerOptions, undefined]);
        }
    });

    it('ports are read the same way for every provider: a number and a protocol, or this provider\'s refusal', () => {
        const p = new ScriptedProvider();
        expect(p.ports(['8000/tcp', '53/UDP', '8888/http', '22'])).toEqual([
            { port: 8000, protocol: 'tcp' }, { port: 53, protocol: 'udp' }, { port: 8888, protocol: 'http' }, { port: 22, protocol: 'tcp' },
        ]);
        expect(p.ports(undefined)).toEqual([]);
        expect(() => p.ports(['80/tcp', '80:8080'])).toThrow(expect.objectContaining({ name: 'ProviderError', message: 'scripted: bad port "80:8080": use <port>/<tcp|udp|http>, the port from 1 to 65535' }));
    });

    it('a VM\'s first boot does what the platform leaves to the library, then the caller\'s user data, then the container, which is given the volumes\' paths', () => {
        const p = new ScriptedProvider();
        const [mounts, script] = ['#!/bin/bash\nmount /data\n', '#!/bin/sh\ntrue\n'];
        const container: ContainerSpec = { image: { os: 'ubuntu24', cuda: '12.8' } };
        const boot = containerBootScript({ image: 'nvidia/cuda:12.8.2-base-ubuntu24.04', command: ['sleep', 'infinity'] }, { gpu: true, paths: ['/data'] });
        expect(p.userData({})).toBeUndefined();
        // One part is itself; several are one document, in the order they run.
        expect(p.userData({ userData: script }, { own: [undefined] })).toBe(script);
        expect(p.userData({ container }, { gpu: true, paths: ['/data'] })).toBe(boot);
        const all = p.userData({ userData: script, container }, { gpu: true, own: [mounts], paths: ['/data'] })!;
        expect(all).toMatch(/^Content-Type: multipart\/mixed; /);
        expect(all.split('charset="utf-8"\nMIME-Version: 1.0\n\n').slice(1).map((part) => part.split('\n--==asap-vps')[0])).toEqual([mounts, script, boot]);
        expect(() => p.userData({ container: { image: { os: 'ubuntu20', cuda: '13.0' } } })).toThrow(expect.objectContaining({
            name: 'NotSupportedError', message: 'scripted: image "ubuntu20" with cuda "13.0" (NVIDIA publishes no CUDA 13.0 image of Ubuntu 20.04: it has 22.04, 24.04) is not supported',
        }));
        expect(() => p.userData({ container: { image: { os: 'ubuntu18' } as never } })).toThrow(expect.objectContaining({ name: 'ProviderError', message: expect.stringMatching(/^scripted: bad image os "ubuntu18"/) }));
        expect(() => p.userData({ container: { image: 'busybox', ports: ['80:8080'] } })).toThrow('scripted: container: bad port "80:8080": use <port>/<tcp|udp|http>, the port from 1 to 65535');
        expect(() => p.userData({ container: { image: '' } })).toThrow('scripted: a container needs an image');
        // One that needs CUDA has no driver on a machine without an NVIDIA GPU.
        const cuda = { image: 'acme/app:1', minCudaVersion: '12.8' };
        expect(() => p.userData({ container: cuda })).toThrow(new NotSupportedError('scripted', 'a container that needs CUDA 12.8 on a machine without an NVIDIA GPU'));
        expect(p.userData({ container: cuda }, { gpu: true })).toContain('GPUS="--gpus all"');
    });

    describe('what a stop, a start and a restart wait on', () => {
        const fast = { intervalMs: 0, timeoutMs: 1000 };
        const once = { intervalMs: 0, timeoutMs: 0 };

        it('a stop: until the server is stopped; one that is gone, errors or is deleted instead did not stop', async () => {
            const p = new ScriptedProvider([{ status: 'running' }, { status: 'stopping' }, { status: 'stopped', providerStatus: 'off' }]);
            expect(await p.stopped(fast)).toMatchObject({ id: 's1', status: 'stopped', providerStatus: 'off' });
            expect(p.reads).toBe(3);
            await expect(new ScriptedProvider([{ status: 'stopping' }, null]).stopped(fast))
                .rejects.toMatchObject({ name: 'NotFoundError', message: 'scripted: server s1 disappeared while it was stopping' });
            for (const status of ['error', 'terminating', 'terminated'] as const) {
                await expect(new ScriptedProvider([{ status }]).stopped(fast)).rejects.toMatchObject({ name: 'ProviderError', message: `scripted: server s1 is ${status} (x): it did not stop` });
            }
            // Anything else is not stopped yet: read until the wait runs out, which says what it read last.
            for (const status of ['running', 'pending', 'stopping', 'unknown'] as const) {
                await expect(new ScriptedProvider([{ status }]).stopped(once)).rejects.toMatchObject({ code: 'timeout', message: `scripted: timed out after 0 s waiting for server s1: ${status} (x)` });
            }
        });

        it('a start: until the server runs, with a public address or without (waitUntilRunning waits for a VM\'s); one that errors or disappears did not start', async () => {
            const p = new ScriptedProvider([{ status: 'stopped' }, { status: 'pending' }, { status: 'running' }]);
            const up = await p.started(fast);
            expect([up.status, up.ip, p.reads]).toEqual(['running', undefined, 3]);
            // The same server, to waitUntilRunning: a VM, still without its address.
            await expect(new ScriptedProvider([{ status: 'running' }]).waitUntilRunning('s1', once)).rejects.toMatchObject({ code: 'timeout' });
            await expect(new ScriptedProvider([{ status: 'error' }]).started(fast)).rejects.toThrow('scripted: server s1 is error (x)');
            // Gone is not found, to a start as to a stop and a restart.
            await expect(new ScriptedProvider([null]).started(fast)).rejects.toMatchObject({ name: 'NotFoundError', message: 'scripted: server s1 disappeared before it was running' });
            await expect(new ScriptedProvider([null]).waitUntilRunning('s1', fast)).rejects.toMatchObject({ name: 'NotFoundError', message: 'scripted: server s1 disappeared before it was running' });
            await expect(new ScriptedProvider([{ status: 'stopped' }]).started(once)).rejects.toMatchObject({ code: 'timeout', message: 'scripted: timed out after 0 s waiting for server s1: stopped (x)' });
        });

        it('a restart: until the server runs again after it was seen not to; the status of before the reboot, read first, is not its end', async () => {
            // Still reported as it was (running) for two reads, then down, then up.
            const p = new ScriptedProvider([{ status: 'running' }, { status: 'running' }, { status: 'pending' }, { status: 'stopping' }, { status: 'unknown' }, { status: 'running', providerStatus: 'up' }]);
            expect(await p.restarted(fast)).toMatchObject({ status: 'running', providerStatus: 'up' });
            expect(p.reads).toBe(6);
            // Seen down at once, it is back the first time it runs.
            const quick = new ScriptedProvider([{ status: 'pending' }, { status: 'running' }]);
            await quick.restarted(fast);
            expect(quick.reads).toBe(2);
        });

        it('a restart of a server whose status shows no reboot is over once it has read as running four times: the time a platform is given to show one', async () => {
            expect(BaseProvider.RESTART_SETTLE_READS).toBe(4);
            const slept: number[] = [];
            const steady = new ScriptedProvider([{ status: 'running' }], async (ms) => { slept.push(ms); });
            await steady.restarted();
            expect(steady.reads).toBe(4);
            // At the default pace, thirty seconds.
            expect(slept).toEqual([10_000, 10_000, 10_000]);
        });

        it('the reboot is given thirty seconds to show at whatever pace the server is read: read every second that is thirty-one reads, not four (three seconds, before a reboot has begun)', async () => {
            expect(BaseProvider.RESTART_SETTLE_MS).toBe(30_000);
            // The reads in a row as running that span thirty seconds, and four at least.
            expect([10_000, 5000, 1000, 250, 7000, 30_000, 60_000, 0].map((intervalMs) => BaseProvider.settleReads(intervalMs))).toEqual([4, 7, 31, 121, 6, 4, 4, 4]);
            for (const [intervalMs, reads] of [[1000, 31], [5000, 7], [250, 121], [20_000, 4]] as const) {
                const slept: number[] = [];
                const steady = new ScriptedProvider([{ status: 'running' }], async (ms) => { slept.push(ms); });
                await steady.restarted({ intervalMs });
                expect([intervalMs, steady.reads, slept.length, slept.every((ms) => ms === intervalMs)]).toEqual([intervalMs, reads, reads - 1, true]);
                // Thirty seconds or more went by before it was taken to be back, never less.
                expect(slept.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(30_000);
            }
            // A reboot the status does show ends the wait as soon as the server is back, at any pace.
            const shown = new ScriptedProvider([{ status: 'running' }, { status: 'pending' }, { status: 'running' }]);
            await shown.restarted({ intervalMs: 1000 });
            expect(shown.reads).toBe(3);
        });

        it('a restart whose server is gone, errors, stops or is deleted instead did not restart, and says so at once; a status the platform shows of a reboot is waited through', async () => {
            await expect(new ScriptedProvider([{ status: 'pending' }, null]).restarted(fast))
                .rejects.toMatchObject({ name: 'NotFoundError', message: 'scripted: server s1 disappeared while it was restarting' });
            for (const status of ['error', 'stopped', 'terminating', 'terminated'] as const) {
                const p = new ScriptedProvider([{ status: 'running' }, { status }]);
                await expect(p.restarted(fast)).rejects.toMatchObject({ name: 'ProviderError', message: `scripted: server s1 is ${status} (x): it did not restart` });
                expect(p.reads).toBe(2);
            }
            // A platform whose rebooting server reads as an error, or as stopped, says which: that one is no failure, the others still are.
            const unhealthy = new ScriptedProvider([{ status: 'error' }, { status: 'error' }, { status: 'running' }]);
            expect((await unhealthy.restarted(fast, ['error'])).status).toBe('running');
            expect(unhealthy.reads).toBe(3);
            await expect(new ScriptedProvider([{ status: 'stopped' }]).restarted(fast, ['error'])).rejects.toThrow('scripted: server s1 is stopped (x): it did not restart');
            const stopStart = new ScriptedProvider([{ status: 'stopped' }, { status: 'pending' }, { status: 'running' }]);
            expect((await stopStart.restarted(fast, ['stopped'])).status).toBe('running');
            await expect(new ScriptedProvider([{ status: 'error' }]).restarted(fast, ['stopped'])).rejects.toThrow('scripted: server s1 is error (x): it did not restart');
            // One that never comes back is the timeout, which says what it read last.
            await expect(new ScriptedProvider([{ status: 'error' }]).restarted(once, ['error'])).rejects.toMatchObject({ code: 'timeout', message: 'scripted: timed out after 0 s waiting for server s1: error (x)' });
            await expect(new ScriptedProvider([{ status: 'pending' }]).restarted(once)).rejects.toMatchObject({ code: 'timeout', message: 'scripted: timed out after 0 s waiting for server s1: pending (x)' });
        });

        it('the refusal of a restart of a server that does not run says what it is, and what to do', () => {
            const e = new ScriptedProvider().refusal('stopped');
            expect(e).toMatchObject({ name: 'ProviderError', provider: 'scripted', code: 'not_running', message: 'scripted: server s1 is stopped: only a server that runs is restarted (start it)' });
        });

        it('a stop and a start need no options: a server that is there already is read once, and a stop waits ten minutes, read every five seconds', async () => {
            const [off, on] = [new ScriptedProvider([{ status: 'stopped' }]), new ScriptedProvider([{ status: 'running', ip: '203.0.113.7' }])];
            expect([(await off.stopped()).status, (await on.started()).status]).toEqual(['stopped', 'running']);
            expect([off.reads, on.reads]).toEqual([1, 1]);
            const slept: number[] = [];
            const never = new ScriptedProvider([{ status: 'running' }], async (ms) => { slept.push(ms); });
            await expect(never.stopped()).rejects.toMatchObject({ code: 'timeout', message: 'scripted: timed out after 600 s waiting for server s1: running (x)' });
            expect(slept).toEqual(Array(120).fill(5000));
            // An option given as undefined is the default, not a wait without end.
            slept.length = 0;
            await expect(new ScriptedProvider([{ status: 'running' }], async (ms) => { slept.push(ms); }).stopped({ timeoutMs: undefined, intervalMs: undefined }))
                .rejects.toMatchObject({ code: 'timeout', message: 'scripted: timed out after 600 s waiting for server s1: running (x)' });
            expect(slept).toEqual(Array(120).fill(5000));
            await expect(new ScriptedProvider([{ status: 'running' }]).stopped({ timeoutMs: NaN })).rejects.toThrow('asap-vps: bad timeoutMs NaN: use a number of milliseconds, 0 or more');
        });

        it('each waits as long as it is told, and as often', async () => {
            for (const wait of ['stopped', 'started', 'restarted'] as const) {
                const slept: number[] = [];
                const p = new ScriptedProvider([{ status: 'pending' }, { status: 'pending' }, { status: wait === 'stopped' ? 'stopped' : 'running' }], async (ms) => { slept.push(ms); });
                await p[wait]({ intervalMs: 7, timeoutMs: 60_000 });
                expect(slept).toEqual([7, 7]);
            }
        });
    });

    it('a provider with no names for the library\'s enums refuses every member of them', async () => {
        class Unmapped extends ScriptedProvider {
            protected readonly enums: EnumTranslations = {};
        }
        const p = new Unmapped();
        expect(() => p.vmImage('ubuntu24', false)).toThrow(NotSupportedError);
        await expect(p.place({ offer, region: REGION_TYPES.FRANCE_PARIS })).rejects.toMatchObject({ name: 'NotSupportedError' });
    });

    it('reads mounts: each volume\'s id, the volume when one was passed, and its path; a volume or a path twice, and a path that is none, are refused', () => {
        const p = new ScriptedProvider();
        const volume: Volume = { provider: 'scripted', id: 'v2', name: 'data', region: 'par-1', shared: false, status: 'available', providerStatus: 'available', mountPath: '/mnt/data', raw: {} };
        expect(p.mounts()).toEqual([]);
        expect(p.mounts([{ volume: 'v1' }, { volume, path: '/data' }])).toEqual([{ id: 'v1' }, { id: 'v2', volume, path: '/data' }]);
        expect(() => p.mounts([{ volume: '' }])).toThrow("scripted: no volume is named: pass one of scripted's, or its id");
        expect(() => p.mounts([{ volume: { ...volume, provider: 'other' } }])).toThrow("scripted: volume v2 is other's, not scripted's");
        expect(() => p.mounts([{ volume: 'v2' }, { volume }])).toThrow('scripted: volume v2 is mounted twice');
        expect(() => p.mounts([{ volume: 'v1', path: '/data' }, { volume, path: '/data' }])).toThrow('scripted: two volumes are mounted at /data: give each a path of its own');
        for (const path of ['data', '', '/my data']) expect(() => p.mounts([{ volume: 'v1', path }])).toThrow(`scripted: mount path "${path}": an absolute path, without spaces`);
    });

    it('a volume is of a kind the platform makes and a size it makes it in, in whole GB; the kind it makes when none is asked for, a block device where it makes both', () => {
        const making = (volumes?: VolumeTraits) => {
            class Storing extends ScriptedProvider {
                readonly capabilities = { compute: { kind: 'vm', gpu: true, cpu: false }, sshKeys: { scope: 'server' }, ...(volumes ? { volumes } : {}) } as const;
            }
            return new Storing();
        };
        const both = making({ block: { size: 'fixed' }, shared: { size: 'fixed', minGb: 25, maxGb: 50 } });
        expect([both.volume({ sizeGb: 0.5 }), both.volume({ sizeGb: 30.2, shared: false }), both.volume({ sizeGb: 30.2, shared: true })])
            .toEqual([{ shared: false, sizeGb: 1 }, { shared: false, sizeGb: 31 }, { shared: true, sizeGb: 31 }]);
        expect(() => both.volume({ sizeGb: 0 })).toThrow('scripted: a volume is at least 1 GB (sizeGb), not 0');
        expect(() => both.volume({ sizeGb: Infinity })).toThrow('scripted: a volume is at least 1 GB (sizeGb), not Infinity');
        for (const sizeGb of [24, 50.1, NaN, undefined]) expect(() => both.volume({ sizeGb, shared: true })).toThrow(`scripted: a shared volume is 25-50 GB (sizeGb), not ${sizeGb}`);
        const elastic = making({ shared: { size: 'elastic' } });
        expect([elastic.volume({}), elastic.volume({ sizeGb: 100, shared: true })]).toEqual([{ shared: true }, { shared: true }]);
        expect(() => elastic.volume({ shared: false })).toThrow(new NotSupportedError('scripted', 'createVolume option "shared" false (it makes filesystems that many servers mount at once)'));
        expect(() => making({ block: { size: 'fixed' } }).volume({ sizeGb: 10, shared: true })).toThrow(new NotSupportedError('scripted', 'createVolume option "shared" (it makes block devices, each held by one server at a time)'));
    });

    it('says what it can do: supports() narrows to a declared capability, requireCapability() names one it lacks', () => {
        const p = new ScriptedProvider();
        expect([supports(p, 'compute'), supports(p, 'power')]).toEqual([true, false]);
        expect(requireCapability(p, 'compute')).toBe(p);
        expect(() => requireCapability(p, 'power')).toThrow(new NotSupportedError('scripted', 'the "power" capability (stopServer, startServer)'));
    });

    it('sends its key only to its own API', () => {
        expect(() => new ScriptedProvider().callApi('https://elsewhere.example.com/x')).toThrow(/not an API path/);
    });
});
