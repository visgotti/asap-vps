// What every provider shares: its id, its capabilities, the platform's API
// client they are built on, and the one reading of what a caller asks for: a
// record or its id, an offer, a region and an image by the library's names or
// the platform's own, a container and how it starts, mounts, a volume's kind
// and size, an endpoint's port and workers. A provider extends this with its
// platform's types (PlatformTypes) and its API client, and implements the calls
// only its API can make (listOffers, createServer, getServer, listServers, and
// removeServer, the delete deleteServer waits on; the account's SSH keys), then
// the methods of each other capability its platform has.

import type { CapabilityDescriptor, Capable, ComputeTraits, ICompute, ISSHKeys, SSHKeyTraits, VolumeKindTraits } from '../capabilities';
import { MACHINE_TYPES, REGION_TYPES } from '../constants';
import { CapacityError, isRetriable, NotFoundError, NotSupportedError, ProviderError } from '../errors';
import type {
    ContainerSpec, CostEstimate, CreateServerOptions, EndpointRequestInit, ImageChoice, ImageSpec, Offer, OfferQuery, PlatformTypes, PortProtocol, Ref, ResolvedContainer,
    Server, ServerListOptions, ServerStatus, SSHKey, Volume, VolumeMount, VolumeOptions, WaitOptions,
} from '../types';
import {
    ApiClient, cloudInitParts, containerBootScript, cudaVersion, Deadline, estimateServerCost, imageSpecOf, launchOf, NoSuchImageError, parsePort, pollUntil, resolveContainer,
    restartWatch, Sleep, sshdBootScript, timeLeft, userDataScript, waitOf,
} from './utils';

/** What a create rents, read from its `offer`: the offer's id, the offer itself where the caller passed it, and a way to have it either way. */
export type AskedOffer<T extends PlatformTypes = PlatformTypes> = {
    id: string,
    offer?: Offer<T>,
    /** The offer: as it was passed, or looked up by its id (once). */
    read(): Promise<Offer<T>>,
};

/** One of a create's `mounts`, read: the volume's id, the volume itself where the caller passed it, and the path asked for. */
export type AskedMount<T extends PlatformTypes = PlatformTypes> = {
    id: string,
    volume?: Volume<T>,
    path?: string,
};

/**
 * How the library's enums read on a platform: the REGION_TYPES and
 * MACHINE_TYPES members it has, by its own names. A member it does not map is
 * refused (NotSupportedError), never sent as it is.
 */
export type EnumTranslations = {
    regions?: Readonly<Partial<Record<REGION_TYPES, string>>>,
    /** Its plain OS image of each MACHINE_TYPES member. */
    machines?: Readonly<Partial<Record<MACHINE_TYPES, string>>>,
    /** Its GPU image of each (the one with the NVIDIA driver installed): what an image asked for with `cuda` boots. */
    cudaMachines?: Readonly<Partial<Record<MACHINE_TYPES, string>>>,
};

/**
 * EnumTranslations, held to a platform's types: a name for each region and each
 * Ubuntu its options offer, and for no other. The types name its Ubuntus
 * themselves, rather than take them from its table's keys: a declaration file
 * writes an enum's key in a table as a string, and what a package user compiles
 * against would then be no MACHINE_TYPES at all.
 */
export type EnumsOf<T extends PlatformTypes> = {
    regions?: Readonly<Record<T['region'], string>>,
    machines?: Readonly<Record<T['machine'], string>>,
    cudaMachines?: Readonly<Record<T['cudaMachine'], string>>,
};

const REGION_MEMBERS = new Set<string>(Object.values(REGION_TYPES));

export abstract class BaseProvider<T extends PlatformTypes = PlatformTypes, TApi extends ApiClient = ApiClient> implements Capable, ICompute<T>, ISSHKeys<T> {
    /** How far apart a poll's reads are unless its options say. */
    static readonly POLL_INTERVAL_MS = 10_000;
    /**
     * How long a platform's status is given to show the reboot it was asked
     * for: a server never seen other than running that long is taken to be
     * back (restartWatch).
     */
    static readonly RESTART_SETTLE_MS = 30_000;
    /** The fewest reads in a row as running that take a restart for done, however far apart they are. */
    static readonly RESTART_SETTLE_READS = 4;

    /**
     * The reads in a row as running, `intervalMs` apart, that a restart takes
     * for done: as many as span RESTART_SETTLE_MS, and RESTART_SETTLE_READS at
     * least. A time, not a count: read every second, a count of four would be
     * three seconds, less than a reboot takes to begin.
     */
    static settleReads(intervalMs: number): number {
        return Math.max(BaseProvider.RESTART_SETTLE_READS, intervalMs > 0 ? Math.ceil(BaseProvider.RESTART_SETTLE_MS / intervalMs) + 1 : 0);
    }

    /** The provider's id: what its records and errors report. */
    abstract readonly id: T['id'];
    /** What it can do and how (src/capabilities.ts): each key a capability whose interface the class implements. Every provider has `compute` and `sshKeys`: servers, and the keys that log in to them. */
    abstract readonly capabilities: CapabilityDescriptor & { readonly compute: Readonly<ComputeTraits>, readonly sshKeys: Readonly<SSHKeyTraits> };
    /**
     * The platform's REST API, for an endpoint the capabilities do not cover:
     * `api.request('GET', '/path')` sends the key and returns the raw answer.
     */
    readonly api: TApi;
    /** The platform's names for the library's enums (CreateServerOptions.region and .image). */
    protected readonly enums: EnumTranslations;

    constructor(api: TApi) {
        this.api = api;
        this.enums = {};
    }

    protected get sleep(): Sleep {
        return this.api.sleep;
    }

    /**
     * Read until `done` accepts what was read. A failed read that may be
     * transient is polled through; any other throws. On timeout the error says
     * what was last seen.
     */
    protected async poll<V>(read: () => Promise<V>, done: (v: V) => boolean,
        o: Deadline & { what: string, describe?: (v: V) => string }): Promise<V> {
        // Fifteen minutes, read every ten seconds, unless `o` says; of a longer wait under one deadline, the timeout reports the whole.
        const { timeoutMs, intervalMs, budgetMs = timeoutMs } = waitOf(o, { timeoutMs: 15 * 60_000, intervalMs: BaseProvider.POLL_INTERVAL_MS });
        return pollUntil(read, done, {
            timeoutMs,
            intervalMs,
            sleep: this.sleep,
            retryOn: isRetriable,
            timeoutError: (last) => new ProviderError(this.id, `timed out after ${Math.round(budgetMs / 1000)} s waiting for ${o.what}: ${
                !last.seen ? 'never read' : o.describe ? o.describe(last.value) : String(last.value)}`, { code: 'timeout' }),
        });
    }

    public abstract listOffers(query?: OfferQuery): Promise<Offer<T>[]>;
    public abstract createServer(options: CreateServerOptions<T>): Promise<Server<T>>;
    public abstract getServer(server: Ref<Server<T>>): Promise<Server<T> | null>;
    public abstract listServers(options?: ServerListOptions): Promise<Server<T>[]>;
    /** Asks the platform to delete a server, within `o`; one it does not have is no error. deleteServer asks, and sees that it is gone. */
    protected abstract removeServer(id: string, o: WaitOptions): Promise<void>;
    public abstract listSSHKeys(): Promise<SSHKey<T>[]>;
    public abstract addSSHKey(publicKey: string, name: string): Promise<SSHKey<T>>;
    public abstract deleteSSHKey(key: Ref<SSHKey<T>>): Promise<void>;

    /**
     * Polls getServer until `done` accepts what it read (a server, or null once
     * it is gone). A failed read that may be transient is polled through.
     */
    public async waitForServer(server: Ref<Server<T>>, done: (s: Server<T> | null) => boolean, o: WaitOptions = {}): Promise<Server<T> | null> {
        const id = this.idOf(server, 'server');
        return this.poll(() => this.getServer(id), done, {
            ...o,
            what: `server ${id}`,
            describe: (s) => (s ? `${s.status} (${s.providerStatus})` : 'gone'),
        });
    }

    /**
     * Until the server is running and says where it is reached: a VM its
     * public address, and a server whose platform names them only after it
     * reads as running (`comingUp`) its SSH endpoint and its ports. So the
     * server this returns is one RemoteMachine.connect can take.
     * Throws when it errors, or disappears (NotFoundError) instead.
     */
    public async waitUntilRunning(server: Ref<Server<T>>, o: WaitOptions = {}): Promise<Server<T>> {
        return this.untilRunning(this.idOf(server, 'server'), o, this.capabilities.compute.kind === 'vm');
    }

    /** waitUntilRunning; without `address`, a VM that runs is running before it has its public address. */
    protected async untilRunning(id: string, o: WaitOptions, address: boolean): Promise<Server<T>> {
        const s = await this.poll(() => this.getServer(id), (x) => !x || ['error', 'terminating', 'terminated'].includes(x.status)
            || (x.status === 'running' && (!address || !!x.ip) && !this.comingUp(x)), {
            ...o,
            what: `server ${id}`,
            // A wait that runs out on a server that runs says what it was still waiting for.
            describe: (x) => (x ? `${x.status} (${x.providerStatus})${x.status === 'running' && this.comingUp(x) ? ', which has not said where it is reached yet (its SSH endpoint, its ports)' : ''}` : 'gone'),
        });
        if (!s) throw new NotFoundError(this.id, `server ${id} disappeared before it was running`);
        if (s.status !== 'running') throw new ProviderError(this.id, `server ${id} is ${s.status} (${s.providerStatus})`);
        return s;
    }

    /**
     * Whether a server that reads as running has still to say where it is
     * reached: its `ssh` endpoint, the public ports of the ports it exposes.
     * False wherever those are known as soon as the server runs; a platform
     * that names them later (it maps a container's ports only after the
     * container reads as running) says so here, and waitUntilRunning waits.
     */
    protected comingUp(_server: Server<T>): boolean {
        return false;
    }

    /**
     * What a stop waits on: until the server is stopped, for ten minutes, read
     * every five seconds, unless `o` says. Throws when it is gone
     * (NotFoundError), or errors or is deleted instead of stopping.
     */
    protected async waitUntilStopped(id: string, o: WaitOptions = {}): Promise<Server<T>> {
        const s = await this.waitForServer(id, (x) => !x || ['stopped', 'error', 'terminating', 'terminated'].includes(x.status),
            waitOf(o, { timeoutMs: 10 * 60_000, intervalMs: 5000 }));
        if (!s) throw new NotFoundError(this.id, `server ${id} disappeared while it was stopping`);
        if (s.status !== 'stopped') throw new ProviderError(this.id, `server ${id} is ${s.status} (${s.providerStatus}): it did not stop`);
        return s;
    }

    /**
     * What a restart waits on: until the server is running again, having been
     * seen not to be, or, where its status never shows the reboot, having read
     * as running for RESTART_SETTLE_MS (settleReads, restartWatch). One that is gone
     * (NotFoundError), errors, stops or is deleted instead did not restart,
     * and is thrown at once, but for a status in `passing`: one the platform
     * shows of a server that is rebooting (a Lambda instance reads as
     * unhealthy, a RunPod pod as stopped), which is waited through.
     */
    protected async waitUntilRestarted(id: string, o: WaitOptions = {}, passing: readonly ServerStatus[] = []): Promise<Server<T>> {
        const back = restartWatch(BaseProvider.settleReads(waitOf(o, { intervalMs: BaseProvider.POLL_INTERVAL_MS }).intervalMs));
        const failed = (['error', 'stopped', 'terminating', 'terminated'] as const).filter((x) => !passing.includes(x));
        const s = await this.waitForServer(id, (x) => !x || (failed as readonly ServerStatus[]).includes(x.status) || back(x.status === 'running'), o);
        if (!s) throw new NotFoundError(this.id, `server ${id} disappeared while it was restarting`);
        if (s.status !== 'running') throw new ProviderError(this.id, `server ${id} is ${s.status} (${s.providerStatus}): it did not restart`);
        return s;
    }

    /** The refusal of a restart of a server that does not run: the same on every provider that reads it first. */
    protected notRunning(id: string, status: ServerStatus): ProviderError {
        return new ProviderError(this.id, `server ${id} is ${status}: only a server that runs is restarted (start it)`, { code: 'not_running' });
    }

    /**
     * Deletes the server, and keeps asking (and deleting again) until the
     * provider says it is gone and what it held is let go of (`letGo`): for five
     * minutes, read every five seconds, unless `o` says. A wait that runs out is
     * a ProviderError with code 'timeout', the provider's last refusal as its
     * cause where it kept refusing. A server that is gone after a delete that
     * failed for good (not isRetriable: what it deletes with the server, such as
     * Scaleway's volumes, is left) throws that failure.
     */
    public async deleteServer(server: Ref<Server<T>>, o: WaitOptions = {}): Promise<void> {
        const id = this.idOf(server, 'server');
        const wait = waitOf(o, { timeoutMs: 5 * 60_000, intervalMs: 5000 });
        const left = timeLeft(wait);
        const letGo = await this.letGo(id);
        let refused: unknown;
        for (;;) {
            try {
                // The time left is the delete's too: a provider whose delete waits waits no longer.
                await this.removeServer(id, { timeoutMs: left().timeoutMs, ...(o.intervalMs !== undefined ? { intervalMs: o.intervalMs } : {}) });
                refused = undefined;
            } catch (e) {
                // Only the read below may say gone: a failed delete is retried, and remembered.
                refused = e;
            }
            let now: Server<T> | null | undefined;
            try {
                now = await this.getServer(id);
            } catch (e) {
                if (!isRetriable(e)) throw e;
            }
            if (now === null || now?.status === 'terminated') {
                // Gone, but the delete failed for good at what it does besides (the volumes Scaleway deletes with
                // the server): not a verified delete. A failure that may be transient is one the server outlived.
                if (refused !== undefined && !isRetriable(refused)) throw refused;
                return letGo(left());
            }
            if (left().timeoutMs === 0) {
                const why = refused === undefined ? `still ${now ? `${now.status} (${now.providerStatus})` : 'there'} after its delete was accepted` : `the delete kept failing: ${(refused as Error).message}`;
                throw new ProviderError(this.id, `server ${id} is not deleted after ${Math.round(wait.timeoutMs / 1000)} s (${why}): it may still bill`, { code: 'timeout', cause: refused });
            }
            await this.sleep(wait.intervalMs);
        }
    }

    /**
     * Read before a delete: what the server holds that outlives it (its
     * volumes), as a wait until the platform has let go of it, run once the
     * server is gone. Nothing, on a platform that lets go at once.
     */
    protected async letGo(_id: string): Promise<(o: WaitOptions) => Promise<void>> {
        return async () => {};
    }

    /**
     * What the server has cost so far in its current run, from the rate and the
     * start its provider reports (Core/utils/cost.ts): an estimate, as disks,
     * bandwidth and addresses bill on top. null when the server is gone, or its
     * provider reports no rate or start for it (a stopped server that bills only
     * its disk has no current run).
     */
    public async getServerCost(server: Ref<Server<T>>, at = Date.now()): Promise<CostEstimate | null> {
        const s = await this.getServer(server);
        return s ? estimateServerCost(s, at) : null;
    }

    // ── reading what a caller asks for ───────────────────────────────────

    /** The id `ref` names, itself or its record's; `what` it is a reference to. A record of another provider's, and an empty id, are refused. */
    protected idOf(ref: Ref<{ id: string, provider?: string }>, what: string): string {
        if (typeof ref === 'object' && ref?.provider !== undefined && ref.provider !== this.id) {
            throw new ProviderError(this.id, `${what} ${ref.id} is ${ref.provider}'s, not ${this.id}'s`);
        }
        const id = typeof ref === 'object' ? ref?.id : ref;
        if (typeof id !== 'string' || !id.trim()) throw new ProviderError(this.id, `no ${what} is named: pass one of ${this.id}'s, or its id`);
        return id;
    }

    /** The offer a create names. An id is looked up only when something asks for what the offer says (`read`). */
    protected offerOf(o: { offer: Ref<Offer<T>> }): AskedOffer<T> {
        const id = this.idOf(o.offer, 'offer');
        if (typeof o.offer === 'object') return { id, offer: o.offer, read: async () => o.offer as Offer<T> };
        let found: Promise<Offer<T>> | undefined;
        return {
            id,
            read: () => found ??= this.listOffers({ includeUnavailable: true, includeInterruptible: true }).then((all) => {
                const offer = all.find((x) => x.id === id);
                if (!offer) throw new NotFoundError(this.id, `no offer "${id}" (listOffers lists them)`);
                return offer;
            }),
        };
    }

    /**
     * The region a create goes to: the one asked for (as regionName read it),
     * else one its volumes, or else its image, are in (`bound`, the first that
     * says any; the offer's own first with stock where they leave a choice).
     * An offer with no stock, and nothing else to say where, is no capacity, on
     * every provider.
     */
    protected async placeOf(asked: T['regionName'] | undefined, rented: AskedOffer<T>, ...bound: Array<readonly T['regionName'][] | undefined>): Promise<T['regionName']> {
        if (asked) return asked;
        const among = bound.find((x) => x?.length);
        if (among?.length === 1) return among[0];
        const { regions } = await rented.read();
        const first = among ? regions.find((r) => among.includes(r)) ?? among[0] : regions[0];
        if (!first) throw new CapacityError(this.id, `offer ${rented.id} has no stock anywhere right now: pick an offer with regions, or ask for a region`);
        return first;
    }

    /** Where an image passed as its record boots; undefined for any other `image`, which does not say. */
    protected regionsOf(image: ImageChoice<T> | undefined): readonly T['regionName'][] | undefined {
        return typeof image === 'object' && 'regions' in image ? image.regions : undefined;
    }

    /** `region` as the platform names it: a REGION_TYPES member it maps, or its own name for a place; undefined where none is asked for. */
    protected regionName(region: string): T['regionName'];
    protected regionName(region: string | undefined): T['regionName'] | undefined;
    protected regionName(region: string | undefined): T['regionName'] | undefined {
        if (region === undefined || !REGION_MEMBERS.has(region)) return region;
        const mapped = this.enums.regions?.[region as REGION_TYPES];
        if (!mapped) throw new NotSupportedError(this.id, `region "${region}" (${this.id} has no place there)`);
        return mapped;
    }

    /** The keys a create names, each as pickSSHKeys takes one: its id, its name, its fingerprint or its public key. */
    protected keysOf(o: { sshKeys?: Array<Ref<SSHKey<T>>> }): string[] {
        return (o.sshKeys ?? []).map((k) => this.idOf(k, 'SSH key'));
    }

    /** The least disk a create asks for, in GB; one that is no size is refused. */
    protected diskOf(o: { diskGb?: number }): number | undefined {
        if (o.diskGb !== undefined && !(o.diskGb > 0 && o.diskGb < Infinity)) throw new ProviderError(this.id, `diskGb is a size in GB above 0, not ${o.diskGb}`);
        return o.diskGb;
    }

    /** For a platform whose servers have the disk their offer says: refuses an offer with less than the create asks for. */
    protected async checkFixedDisk(o: { diskGb?: number }, read: () => Promise<Offer<T>>): Promise<void> {
        const least = this.diskOf(o);
        if (least === undefined) return;
        const { id, diskGb = 0 } = await read();
        if (diskGb < least) throw new CapacityError(this.id, `offer ${id} has a ${diskGb} GB disk, less than the ${least} GB asked for (diskGb): pick one with more`);
    }

    /**
     * What a server's `image` names: `spec`, by the library's names
     * (imageSpecOf); `own`, by the platform's, a record of the account's or
     * `{ id }`; neither, when it names none. A string that is no name of the
     * library's is refused, with how to say what it may have meant.
     */
    protected imageOf(image: ImageChoice<T> | undefined): { spec?: ImageSpec, own?: string } {
        if (image === undefined) return {};
        if (typeof image === 'object' && 'id' in image) return { own: this.idOf(image, 'image') };
        const spec = this.checked(() => imageSpecOf(image as string | ImageSpec));
        if (spec) return { spec };
        throw new ProviderError(this.id, `image ${JSON.stringify(image)} is no name of the library's (MACHINE_TYPES): a name of ${this.id}'s own is { id: ${JSON.stringify(image)} }, and a registry image runs as container: { image: ${JSON.stringify(image)} }`);
    }

    /**
     * The platform's name for its image of an Ubuntu: its plain one, or (`gpu`)
     * the one with the NVIDIA driver, `gpuImages` where which that is depends on
     * what is rented. One it has none of is refused.
     */
    protected imageName(os: string, gpu: boolean, gpuImages: EnumTranslations['cudaMachines'] = this.enums.cudaMachines): string {
        const mapped = (gpu ? gpuImages : this.enums.machines)?.[os as MACHINE_TYPES];
        if (!mapped) throw new NotSupportedError(this.id, `image "${os}" (${this.id} has no ${gpu ? 'GPU ' : ''}image of that Ubuntu)`);
        return mapped;
    }

    /**
     * What `read` makes of a caller's option (an image named by the library's
     * enums, a port, a container), its errors as this provider's: an image no
     * such combination exists of is not supported (NotSupportedError); anything
     * not well formed is a ProviderError, `what` saying whose it is.
     */
    private checked<R>(read: () => R, what = ''): R {
        try {
            return read();
        } catch (e) {
            if (e instanceof NoSuchImageError) throw new NotSupportedError(this.id, `${what}image ${e.message}`);
            throw new ProviderError(this.id, `${what}${(e as Error).message}`);
        }
    }

    /** A container as it runs (resolveContainer): its image a registry reference, one named by the library's enums kept up when it is given nothing to run. */
    protected resolved(c: ContainerSpec): ResolvedContainer {
        if (!c.image) throw new ProviderError(this.id, 'a container needs an image');
        return this.checked(() => resolveContainer(c));
    }

    /** What a server of a container platform runs: its `container`, else its `image`, by default Ubuntu 24.04. */
    protected containerOf(o: { image?: ImageChoice<T>, container?: ContainerSpec }): ResolvedContainer {
        if (o.container && o.image !== undefined) throw new ProviderError(this.id, 'pass "container" or "image", not both (the container is the server here: no image boots under it)');
        const { own, spec = { os: MACHINE_TYPES.UBUNTU_24 } } = this.imageOf(o.image);
        return this.resolved(o.container ?? { image: own ?? spec });
    }

    /**
     * What a container's start runs before what the container runs, where the
     * platform gives it no SSH server and no cloud-init: a server that takes
     * `publicKeys` as root's, then `userData`, then `exec` of the command line
     * (`sh -c '<this>' asap-vps <command line...>`: launched); undefined where
     * it needs neither. The command line must be known to be handed over to: a
     * container named by the library's enums has one (it is kept up), an image
     * of the caller's own is given one (an entrypoint, a command) or refused, as
     * its own start cannot be read from here and would be replaced by nothing.
     */
    protected containerStart(c: ResolvedContainer, publicKeys: readonly string[], userData?: string): string | undefined {
        this.checkStart(c, { sshKeys: publicKeys.length > 0, userData });
        if (!publicKeys.length && !userData) return undefined;
        return `${publicKeys.length ? this.checked(() => sshdBootScript(publicKeys)) : ''}${userData ? userDataScript(userData) : ''}exec "$@"`;
    }

    /** containerStart's refusals, for a provider to make before it asks its platform anything. */
    protected checkStart(c: ResolvedContainer, o: { sshKeys: boolean, userData?: string }): void {
        if (o.userData && /^\s*#cloud-config/.test(o.userData)) {
            throw new NotSupportedError(this.id, 'createServer option "userData" as cloud-config (a container runs no cloud-init: pass a script)');
        }
        const first = o.sshKeys ? 'sshKeys' : o.userData ? 'userData' : undefined;
        if (first && !c.entrypoint?.length && !c.command?.length) {
            throw new NotSupportedError(this.id, `createServer option "${first}" without "container.command" on an image of your own (${first === 'sshKeys' ? 'an SSH server is started' : 'the script is run'} before the command, which replaces the image's own start: say what it runs)`);
        }
    }

    /**
     * What a platform that runs containers is told one starts with: its own
     * `entrypoint` and the `args` it is given (launchOf: no `entrypoint` where
     * the image's is kept), or, where the library starts something first
     * (`start`: containerStart), that, given the container's whole command line.
     */
    protected launched(c: Pick<ContainerSpec, 'entrypoint' | 'command'>, start?: string): { entrypoint?: string[], args: string[] } {
        const own = this.checked(() => launchOf(c));
        return start ? { entrypoint: ['sh', '-c', start, 'asap-vps'], args: [...(own.entrypoint ?? []), ...own.args] } : own;
    }

    /** Refuses a container's own entrypoint beside a field of the platform's own request (`fields`, in `providerOptions`) that says what runs too: one of the two would be lost. */
    protected checkOneStart(c: Pick<ContainerSpec, 'entrypoint'>, providerOptions: Readonly<Record<string, unknown>> | undefined, fields: readonly string[]): void {
        const other = c.entrypoint && fields.find((f) => providerOptions?.[f] !== undefined);
        if (other) throw new ProviderError(this.id, `pass container.entrypoint or providerOptions.${other}, not both`);
    }

    /**
     * The CUDA version ('major.minor') the driver under a container must run, as
     * its `minCudaVersion` says (asked for, or what its image is named by);
     * undefined where it needs none. Refused: one that is no version, and any on
     * a machine without an NVIDIA GPU (`nvidia`), which has no such driver.
     */
    protected cudaOf(c: ResolvedContainer, nvidia: boolean): string | undefined {
        if (c.minCudaVersion === undefined) return undefined;
        const version = cudaVersion(c.minCudaVersion);
        if (!nvidia) throw new NotSupportedError(this.id, `a container that needs CUDA ${version} on a machine without an NVIDIA GPU`);
        return version;
    }

    /** `ports` as each is read (parsePort): its number and protocol, the same on every provider; one that is not a port is refused. */
    protected portsOf(ports: readonly string[] | undefined): Array<{ port: number, protocol: PortProtocol }> {
        return (ports ?? []).map((p) => this.checked(() => parsePort(p)));
    }

    /**
     * A VM's user data, one cloud-init document whose parts run in this order:
     * what the platform leaves to the library (`own`: a second key, the mounts
     * of its volumes), so that a login and the data are there for what follows;
     * the caller's; and for a `container` the script that runs it with Docker
     * (containerBootScript), with its NVIDIA GPUs (`gpu`) and the volumes mounted at `paths`.
     */
    protected userDataWith(o: { userData?: string, container?: ContainerSpec }, { gpu, own = [], paths = [] }: { gpu: boolean, own?: Array<string | undefined>, paths?: string[] }): string | undefined {
        const c = o.container && this.resolved(o.container);
        if (c) this.cudaOf(c, gpu);
        return cloudInitParts([...own, o.userData, c ? this.checked(() => containerBootScript(c, { gpu, paths }), 'container: ') : undefined]);
    }

    /**
     * A create's `mounts`, read: each volume's id and the path asked for, an
     * absolute one; the same volume twice, and two at one path, are refused.
     * Where a volume is and whether it is free are the platform's to check.
     */
    protected mountsOf(mounts: ReadonlyArray<VolumeMount<T>> | undefined): Array<AskedMount<T>> {
        const out: Array<AskedMount<T>> = [];
        for (const { volume, path } of mounts ?? []) {
            const id = this.idOf(volume, 'volume');
            if (out.some((x) => x.id === id)) throw new ProviderError(this.id, `volume ${id} is mounted twice`);
            if (path !== undefined && !/^\/\S*$/.test(path)) throw new ProviderError(this.id, `mount path "${path}": an absolute path, without spaces`);
            if (path !== undefined) this.checkFreePath(path, out);
            out.push({ id, ...(typeof volume === 'object' ? { volume } : {}), ...(path !== undefined ? { path } : {}) });
        }
        return out;
    }

    /** Refuses a path something else is mounted at already. */
    protected checkFreePath(path: string, taken: ReadonlyArray<{ path?: string }>): void {
        if (taken.some((x) => x.path === path)) throw new ProviderError(this.id, `two volumes are mounted at ${path}: give each a path of its own`);
    }

    /**
     * The volume a create asks for, by what the platform makes
     * (`capabilities.volumes`): the kind asked for, else a block device where it
     * makes one, and its size in whole GB, undefined where a volume grows as it
     * fills. A kind it does not make, and a size it does not make it in, are refused.
     */
    protected volumeOf(o: Pick<VolumeOptions, 'sizeGb' | 'shared'>): { shared: boolean, sizeGb?: number } {
        const kinds: Partial<Record<'block' | 'shared', Readonly<VolumeKindTraits>>> = this.capabilities.volumes ?? {};
        const shared = o.shared ?? !kinds.block;
        const kind = shared ? kinds.shared : kinds.block;
        if (!kind) {
            throw new NotSupportedError(this.id, shared ? 'createVolume option "shared" (it makes block devices, each held by one server at a time)'
                : 'createVolume option "shared" false (it makes filesystems that many servers mount at once)');
        }
        if (kind.size === 'elastic') return { shared };
        const { minGb = 1, maxGb = Infinity } = kind;
        const sizeGb = Math.ceil(o.sizeGb ?? NaN);
        if (!(sizeGb >= minGb && sizeGb <= maxGb && sizeGb < Infinity)) {
            throw new ProviderError(this.id, `a ${shared ? 'shared ' : ''}volume is ${maxGb < Infinity ? `${minGb}-${maxGb}` : `at least ${minGb}`} GB (sizeGb), not ${o.sizeGb}`);
        }
        return { shared, sizeGb };
    }

    /**
     * An endpoint's port, its workers and its environment as asked, the port in
     * it as PORT (and by the platform's other names for it, `alsoAs`): what is
     * out of range, of the platform's too (`most`), is refused.
     */
    protected endpointOf(o: { port?: number, minWorkers?: number, maxWorkers?: number, container: { env?: Record<string, string> } }, most: { min: number, max: number }, alsoAs: string[] = []) {
        const { port = 80, minWorkers: min = 0, maxWorkers: max = 1, container: { env = {} } } = o;
        if (!(Number.isInteger(port) && port > 0 && port < 65536)) throw new ProviderError(this.id, `bad port ${port}: a number from 1 to 65535`);
        const names = ['PORT', ...alsoAs];
        for (const k of names) {
            if (env[k] !== undefined && env[k] !== String(port)) throw new ProviderError(this.id, `env.${k} is the endpoint's port: pass port (${env[k]}), not env.${k}`);
        }
        const whole = Number.isInteger(min) && Number.isInteger(max);
        if (!(whole && min >= 0 && min <= max && max >= 1 && min <= most.min && max <= most.max)) {
            const up = (n: number) => (n < Infinity ? ` (at most ${n})` : '');
            throw new ProviderError(this.id, `workers: 0 <= minWorkers${up(most.min)} <= maxWorkers${up(most.max)}, maxWorkers >= 1, not ${min} and ${max}`);
        }
        return { port, min, max, env: { ...env, ...Object.fromEntries(names.map((k) => [k, String(port)])) } };
    }

    /**
     * A request to a serverless endpoint's `url`, with `auth`'s headers on top
     * of the caller's, sent again while the endpoint answers that it is cold
     * (`cold` says so of an answer: no worker up yet), or cannot be reached
     * yet (a fresh endpoint's host name resolves a while after it is deployed:
     * seen live), until `timeoutMs` (default 5 min), `intervalMs` apart
     * (default 5 s). A body that is a stream is sent once. The answer as it
     * comes, the last one (or the network's error) when the wait runs out.
     */
    protected async requestWarm(url: string, init: EndpointRequestInit, auth: Record<string, string>, cold: (r: Response) => Promise<boolean>): Promise<Response> {
        const { timeoutMs = 5 * 60_000, intervalMs = 5000, ...req } = init;
        const headers = { ...Object.fromEntries(new Headers(req.headers).entries()), ...auth };
        const send = this.api.fetchImpl ?? fetch;
        const once = req.body instanceof ReadableStream;
        const end = Date.now() + timeoutMs;
        for (;;) {
            let r: Response;
            try {
                // A redirect is answered, never followed: fetch would send the auth on to wherever it points
                // (it strips only Authorization and cookies across origins, not a key in a header of the platform's own).
                r = await send(url, { ...req, headers, redirect: 'manual' });
            } catch (e) {
                if (once || Date.now() >= end) throw e;
                await this.api.sleep(intervalMs);
                continue;
            }
            if (once || Date.now() >= end || !(await cold(r))) return r;
            await r.body?.cancel().catch(() => undefined);
            await this.api.sleep(intervalMs);
        }
    }
}
