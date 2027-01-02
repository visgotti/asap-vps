// RunPod Pods over REST v2 (https://api.runpod.io, spec /v2/openapi.json read
// 2026-09-29; the v1 API at rest.runpod.io retires 2026-11-15). A pod is a
// container on a GPU host: RunPod pulls the image and runs it on the host's
// driver. Stock is per GPU type and data center (the catalog), and a MIG slice
// is a GPU type of its own. Pods take no UDP ports. A stopped pod bills only
// its volume; it restarts on the same host, which may have rented its GPU out
// meanwhile ("you may be allocated zero GPUs", docs.runpod.io/pods/manage-pods).
// A network volume is the account's storage in one data center: any number of
// pods there mount it, and it outlives them. A private image is pulled with a
// registry login RunPod stores (`/v2/registries`). RunPod gives a container no
// SSH server, no cloud-init and no tags: the library's start of it runs the
// first two, and its tags are in its environment.

import type { CapabilityDescriptor, ProviderCapabilities } from '../../capabilities';
import { BaseProvider } from '../../Core/BaseProvider';
import {
    asksForGpu, computeKind, cudaVersion, filterOffers, findSSHKey, gpuVendor, isKind, parsePort, parseSSHPublicKey, pickSSHKeys, readOfferQuery, registryAuthName, registryOf,
    tagsEnv, waitOf,
} from '../../Core/utils';
import { CapacityError, falseIfNotFound, NotFoundError, NotSupportedError, nullIfNotFound, ProviderError, TransportError } from '../../errors';
import type {
    CreateEndpointOptions, CreateServerOptions, CreateVolumeOptions, Endpoint, EndpointRequestInit, LogOptions, Offer, OfferQuery, Ref, RegistryAuth, ResolvedContainer,
    Server, ServerListOptions, SSHKey, Volume, VolumeMount, WaitOptions,
} from '../../types';
import { RunPodApi } from './api';
import {
    ENDPOINT_OFFER_ENV, parseCpuOfferId, parseGpuOfferId, RUNPOD_BILLING, RUNPOD_ENUMS, RUNPOD_ID, RUNPOD_SERVERLESS_HOST, sseLogLines, toCpuOffer, toEndpoint, toOffer,
    toServer, toServerlessCpuOffer, toServerlessGpuOffer, toSSHKey, toVolume, vcpuCounts,
} from './mappers';
import type {
    RunPodCloud, RunPodCpuOffer, RunPodCpuType, RunPodCreateEndpointBody, RunPodEndpoint, RunPodGpuType, RunPodMounts, RunPodNetworkVolume, RunPodParams, RunPodPod,
    RunPodRegistry, RunPodTypes,
} from './types';

/** What RunPod can do, and how. */
export const RUNPOD_CAPABILITIES = {
    // Pods boot registry images on the host's driver: GPU pods, and CPU pods (a flavor at a vCPU count).
    compute: { kind: 'container', gpu: true, cpu: true },
    // A stopped pod bills only its volume, and its container's disk is "lost on stop/restart" (docs.runpod.io/pods/storage/types).
    power: { stoppedBilling: 'storage', disk: 'wiped' },
    restart: {},
    logs: {},
    sshKeys: { scope: 'server' },
    // Network volumes: any number of pods in its data center mount one.
    volumes: { shared: { size: 'fixed', minGb: 10, maxGb: 4096 } },
    // Load-balancing endpoints: workers serve plain HTTP, no RunPod SDK in the image; on GPU pools or CPU flavors.
    serverless: { gpu: true, cpu: true, registryAuth: true },
} as const satisfies CapabilityDescriptor;

type Caps = typeof RUNPOD_CAPABILITIES;

/** RunPod's own fields for what a container starts with: ContainerSpec's `entrypoint` and `command` in one or in two. */
const START_FIELDS = ['entrypoint', 'cmd', 'args'];

export class RunPod extends BaseProvider<RunPodTypes, RunPodApi> implements ProviderCapabilities<RunPodTypes, Caps> {
    static readonly capabilities: Caps = RUNPOD_CAPABILITIES;
    protected readonly enums = RUNPOD_ENUMS;
    readonly id = RUNPOD_ID;
    readonly capabilities: Caps = RUNPOD_CAPABILITIES;
    readonly cloud: RunPodCloud;
    /** The changes to the account's key list this client has under way: each waits for the one before (changeKeys). */
    private keyChanges: Promise<unknown> = Promise.resolve();

    /** The log endpoint's backfill limit (spec: `tail` maximum). */
    static readonly MAX_LOG_TAIL = 5000;
    /** Pods bill per second while they run; a stopped pod bills only its volume. */
    static readonly BILLING = RUNPOD_BILLING;
    /**
     * The container disk a pod gets when createServer names none (GB). RunPod
     * refuses a pod without one once it has found it a machine, with "You must
     * either provide a template id or pod configuration parameters" (observed
     * 2026-10-01); its spec calls the field optional.
     */
    static readonly DEFAULT_DISK_GB = 20;
    /** The network volumes one pod can mount (spec 2.0.0: PodMounts.network). */
    static readonly MAX_VOLUMES = 4;

    constructor(params: RunPodParams | string) {
        super(new RunPodApi(params));
        this.cloud = (typeof params === 'object' && params.cloud) || 'SECURE';
    }

    /**
     * One offer per GPU type, priced for `gpuCount` GPUs (default 1), and one per
     * CPU flavor at each vCPU count it is rented in (`<flavor>:<vcpus>`, a
     * machine without GPUs, on the secure cloud); regions are data centers with
     * stock. `minCudaVersion` scopes the GPU stock to hosts that run it.
     */
    public async listOffers(query: OfferQuery = {}): Promise<Offer<RunPodTypes>[]> {
        if (readOfferQuery(query).matchesNone) return [];
        const [gpus, cpus] = await Promise.all([this.gpuOffers(query), this.cpuOffers(query)]);
        return filterOffers<Offer<RunPodTypes>>([...gpus, ...cpus], query);
    }

    /**
     * A pod of the offer's GPU type and count, or of its CPU flavor.
     *
     * A key that logs in, and userData, are the library's to see to (RunPod
     * gives a container no SSH server and no cloud-init): the pod's start runs
     * them first and then what its container runs (containerStart), which must
     * therefore be known. An image that starts sshd itself from PUBLIC_KEY, as
     * RunPod's own do, takes `env: { PUBLIC_KEY }`, `ports: ['22/tcp']` and
     * `providerOptions: { startSsh: true }` instead. A pod with `sshKeys` also
     * exposes 22/tcp: without it, it has only RunPod's proxy, a shell with no
     * scp, sftp or port forwarding.
     *
     * An offer rents in its first data center with stock, as everywhere; where
     * that one cannot place the pod (CapacityError: none free of what was asked,
     * no host that runs the CUDA asked for), its next is tried, and the last
     * one's refusal is the create's. A `region`, or a network volume, pins it;
     * an offer's id alone names no place, and RunPod picks one.
     *
     * A registry login is stored on the account once (named
     * `asap-vps:<user>@<host>:<hash>`, reused by every pod with the same login)
     * and the pod pulls its image with it. A disk of the pod's own that survives
     * a stop, unlike its container's, is `providerOptions: { mounts: {
     * persistent: { size, path } } }`, which a pod has in place of network volumes.
     */
    public async createServer(o: CreateServerOptions<RunPodTypes>): Promise<Server<RunPodTypes>> {
        const rented = this.offerOf(o);
        const cpu = parseCpuOfferId(rented.id);
        const gpu = parseGpuOfferId(rented.id);
        const asked = this.regionName(o.region);
        const c = this.containerOf(o);
        const minCuda = this.cudaOf(c, !cpu && gpuVendor(gpu.type) === 'nvidia');
        const ports = this.portsOf(c.ports);
        if (ports.some((p) => p.protocol === 'udp')) throw new NotSupportedError(this.id, 'createServer option "container.ports" with udp');
        const named = this.keysOf(o);
        const ssh = named.length > 0;
        this.checkStart(c, { sshKeys: ssh, userData: o.userData });
        if (ssh && c.env?.PUBLIC_KEY !== undefined) throw new ProviderError(this.id, 'pass sshKeys or container.env.PUBLIC_KEY, not both');
        if (ssh && !ports.some((p) => p.port === 22 && p.protocol === 'tcp')) ports.push({ port: 22, protocol: 'tcp' });
        if (c.registryAuth && o.providerOptions?.registry !== undefined) throw new ProviderError(this.id, 'pass container.registryAuth or providerOptions.registry, not both');
        this.checkOneStart(c, o.providerOptions, START_FIELDS);
        if (o.mounts?.length && o.providerOptions?.mounts !== undefined) throw new ProviderError(this.id, 'pass mounts or providerOptions.mounts, not both (a pod has network volumes or a disk of its own)');
        const disk = Math.ceil(this.diskOf(o) ?? RunPod.DEFAULT_DISK_GB);
        const volumes = await this.networkMounts(o.mounts);
        const pinned = asked ?? volumes[0]?.dataCenter;
        const away = volumes.find((v) => v.dataCenter !== pinned);
        if (away) throw new ProviderError(this.id, `network volume ${away.volumeId} is in ${away.dataCenter}: a pod that mounts it is placed there, not in ${pinned}`);
        // Refused here where it has no stock: an offer with no region is no capacity, as on every provider.
        if (!pinned && rented.offer) await this.placeOf(undefined, rented);
        const dataCenters: Array<string | undefined> = pinned || o.providerOptions?.dataCenterIds || !rented.offer ? [pinned] : rented.offer.regions;
        const keys = ssh ? pickSSHKeys(await this.listSSHKeys(), named, this.id).map((k) => k.publicKey) : [];
        const { entrypoint, args } = this.launched(c, this.containerStart(c, keys, o.userData));
        const env = {
            ...c.env,
            // Named for RunPod too, which would otherwise hand the container every key of the account (startSsh).
            ...(ssh ? { PUBLIC_KEY: keys.join('\n') } : {}),
            ...tagsEnv(o.tags),
        };
        // Stored last, once nothing of the request is left to refuse: a create that is refused leaves no login on the account.
        const registry = c.registryAuth ? await this.registryId(c.registryAuth, c.image) : undefined;
        const body = (dataCenter: string | undefined) => ({
            name: o.name,
            image: c.image,
            ...(cpu ? { cpu: { id: cpu.flavor, vcpuCount: cpu.vcpuCount } } : { gpu: { id: gpu.type, count: gpu.count, ...(minCuda ? { minCudaVersion: minCuda } : {}) } }),
            // CPU pods are on the secure cloud only.
            cloud: cpu ? 'SECURE' : this.cloud,
            ...(dataCenter ? { dataCenterIds: [dataCenter] } : {}),
            ...(Object.keys(env).length ? { env } : {}),
            ...(ports.length ? { ports: ports.map((p) => `${p.port}/${p.protocol}`) } : {}),
            ...(entrypoint ? { entrypoint } : {}),
            ...(args.length ? { cmd: args } : {}),
            // Always set (RunPod needs one: DEFAULT_DISK_GB), in whole GB (the API takes integers).
            disk,
            ...(volumes.length ? { mounts: { network: volumes.map(({ volumeId, path }) => ({ volumeId, path })) } satisfies RunPodMounts } : {}),
            ...(registry ? { registry } : {}),
            ...(ssh ? { startSsh: true } : {}),
            ...o.providerOptions,
        });
        const rent = async (dataCenter: string | undefined) => toServer(await this.api.call<RunPodPod>('POST', '/v2/pods', body(dataCenter)));
        // A data center with no room for it rents nothing: the next is asked, and the last one's answer is the create's.
        for (const dataCenter of dataCenters.slice(0, -1)) {
            try {
                return await rent(dataCenter);
            } catch (e) {
                if (!(e instanceof CapacityError)) throw e;
            }
        }
        return rent(dataCenters[dataCenters.length - 1]);
    }

    public async getServer(server: Ref<Server<RunPodTypes>>): Promise<Server<RunPodTypes> | null> {
        const pod = await this.api.getPod(this.idOf(server, 'server'));
        return pod ? toServer(pod) : null;
    }

    /** The account's pods, GPU and CPU alike unless `kind` says which. */
    public async listServers(options: ServerListOptions = {}): Promise<Server<RunPodTypes>[]> {
        const kind = computeKind(options.kind);
        const out: Server<RunPodTypes>[] = [];
        let cursor = '';
        for (let page = 0; page < 200; page++) {
            const body = await this.api.call<{ pods: RunPodPod[], pagination?: { nextCursor?: string | null, hasNextPage?: boolean } }>(
                'GET', `/v2/pods?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
            out.push(...(body.pods ?? []).filter((p) => isKind(p.gpu?.count, kind)).map(toServer));
            if (!body.pagination?.hasNextPage || !body.pagination.nextCursor) return out;
            cursor = body.pagination.nextCursor;
        }
        throw new ProviderError(this.id, 'the pod list has more than 200 pages');
    }

    protected async removeServer(id: string): Promise<void> {
        await falseIfNotFound(this.api.call('DELETE', `/v2/pods/${encodeURIComponent(id)}`));
    }

    // ── power, restart, logs ─────────────────────────────────────────────

    /** Releases the GPU and keeps the pod's volume, and waits until the pod is stopped (default: 10 minutes); a pod that is already stopped stays so. */
    public async stopServer(server: Ref<Server<RunPodTypes>>, o: WaitOptions = {}): Promise<void> {
        const id = this.idOf(server, 'server');
        const wait = waitOf(o, {});
        const pod = await this.action(id, 'stop', ['EXITED']);
        if (pod?.status !== 'EXITED') await this.waitUntilStopped(id, wait);
    }

    /**
     * A pod reads as RUNNING before RunPod has published its ports: with no
     * port mappings and no direct SSH endpoint, then all of them together
     * (seen live 2026-10-12: RUNNING 2 s after the create, its ports and its
     * endpoint within the next 40 s; RunPod's reference: `direct` is "absent
     * while the pod is provisioning"). Until each port the pod was made to
     * expose has its public one, and a pod made to be logged in to (22/tcp
     * among them) its endpoint, there is nowhere to reach it yet.
     */
    protected override comingUp(server: Server<RunPodTypes>): boolean {
        // What it was made to expose, read as the library reads a port ('8888/HTTP' and '8888/http' are one, a bare '22' is
        // tcp): RunPod's spec makes it any string. One that is no port names nothing to wait for.
        const asked = (server.raw.ports ?? []).flatMap((x) => {
            try {
                return [parsePort(x)];
            } catch {
                return [];
            }
        });
        // A tcp port is published once it has its public one. An http port is reached through RunPod's proxy by its own
        // number, so it is published once RunPod lists it: the spec lets its `public` be null.
        const published = (a: { port: number, protocol: string }) => (server.ports ?? []).some((p) => p.privatePort === a.port
            && p.protocol === a.protocol && (a.protocol === 'http' || p.publicPort != null));
        return asked.some((a) => !published(a)) || (asked.some((a) => a.port === 22 && a.protocol === 'tcp') && !server.ssh);
    }

    /**
     * Boots the pod on its host again, and waits until it is running. A host
     * that rented the GPU out meanwhile either refuses the start or resumes the
     * pod with none (that pod is stopped again): either way this throws
     * CapacityError, and the pod stays stopped (create a new pod elsewhere instead).
     */
    public async startServer(server: Ref<Server<RunPodTypes>>, o: WaitOptions = {}): Promise<void> {
        const id = this.idOf(server, 'server');
        const wait = waitOf(o, {});
        const before = await this.api.getPod(id);
        if (!before) throw new NotFoundError(this.id, `pod ${id} not found`);
        const pod = await this.action(id, 'start', ['RUNNING', 'STARTING', 'PROVISIONING']);
        if ((before.gpu?.count ?? 0) >= 1 && !((pod?.gpu?.count ?? 0) >= 1)) {
            await this.action(id, 'stop', ['EXITED']).catch(() => undefined);
            throw new CapacityError(this.id, `pod ${id} resumed without a GPU (its host has none free now): stopped it again`);
        }
        if (pod?.status !== 'RUNNING') await this.waitUntilRunning(id, wait);
    }

    /**
     * Runs the pod's container again, and waits until the pod runs again
     * (waitUntilRestarted: RunPod's answer to the restart reads the pod as it
     * was, so it says nothing of it; a pod RunPod stops on its way reads as
     * stopped meanwhile). A pod that is stopped is refused by RunPod (409).
     */
    public async restartServer(server: Ref<Server<RunPodTypes>>, o: WaitOptions = {}): Promise<void> {
        const id = this.idOf(server, 'server');
        const wait = waitOf(o, {});
        await this.action(id, 'restart');
        await this.waitUntilRestarted(id, wait, ['stopped']);
    }

    /** The pod's recent container output: the log stream's backfill, read for `windowMs` (default 3 s). */
    public async getServerLogs(server: Ref<Server<RunPodTypes>>, o: LogOptions & { windowMs?: number } = {}): Promise<string> {
        const id = this.idOf(server, 'server');
        const tail = Math.min(RunPod.MAX_LOG_TAIL, Math.max(0, Math.floor(o.tail ?? 1000)));
        return sseLogLines(await this.api.logEvents(id, tail, o.windowMs ?? 3000)).join('\n');
    }

    // ── volumes ──────────────────────────────────────────────────────────

    /** The account's network volumes, in every data center. */
    public async listVolumes(): Promise<Volume<RunPodTypes>[]> {
        const { networkVolumes } = await this.api.call<{ networkVolumes?: RunPodNetworkVolume[] }>('GET', '/v2/network-volumes');
        return (networkVolumes ?? []).map(toVolume);
    }

    public async getVolume(volume: Ref<Volume<RunPodTypes>>): Promise<Volume<RunPodTypes> | null> {
        const v = await this.api.getNetworkVolume(this.idOf(volume, 'volume'));
        return v ? toVolume(v) : null;
    }

    /** A network volume, mountable at once; it can grow later, never shrink. */
    public async createVolume(o: CreateVolumeOptions<RunPodTypes>): Promise<Volume<RunPodTypes>> {
        const { sizeGb: size } = this.volumeOf(o);
        return toVolume(await this.api.call<RunPodNetworkVolume>('POST', '/v2/network-volumes', {
            name: o.name, size, dataCenter: this.regionName(o.region), ...o.providerOptions,
        }));
    }

    public async deleteVolume(volume: Ref<Volume<RunPodTypes>>): Promise<void> {
        await falseIfNotFound(this.api.call('DELETE', `/v2/network-volumes/${encodeURIComponent(this.idOf(volume, 'volume'))}`));
    }

    // ── serverless: load-balancing endpoints ─────────────────────────────

    /**
     * What a worker can run on, at serverless prices: each GPU type of a
     * serverless pool (a GPU a worker, at the pool's flex price) and each CPU
     * flavor at each vCPU count from 2, billed per second while a worker runs;
     * cheapest first, in stock unless the query says otherwise.
     */
    public async listEndpointOffers(query: OfferQuery = {}): Promise<Offer<RunPodTypes>[]> {
        if (readOfferQuery(query).matchesNone) return [];
        const [gpus, cpus] = await Promise.all([
            query.kind === 'cpu' ? [] : this.serverlessGpus().then((g) => g.map(toServerlessGpuOffer)),
            asksForGpu(query) ? [] : this.serverlessCpuOffers(),
        ]);
        return filterOffers([...gpus, ...cpus].filter((o): o is Offer<RunPodTypes, RunPodGpuType> | Offer<RunPodTypes, RunPodCpuOffer> => o !== null), query);
    }

    /** The account's endpoints, load-balancing and queue ones alike. */
    public async listEndpoints(): Promise<Endpoint<RunPodTypes>[]> {
        const out: Endpoint<RunPodTypes>[] = [];
        let cursor = '';
        for (let page = 0; page < 200; page++) {
            const body = await this.api.call<{ endpoints: RunPodEndpoint[], pagination?: { nextCursor?: string | null, hasNextPage?: boolean } }>(
                'GET', `/v2/serverless?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
            out.push(...(body.endpoints ?? []).map(toEndpoint));
            if (!body.pagination?.hasNextPage || !body.pagination.nextCursor) return out;
            cursor = body.pagination.nextCursor;
        }
        throw new ProviderError(this.id, 'the endpoint list has more than 200 pages');
    }

    public async getEndpoint(endpoint: Ref<Endpoint<RunPodTypes>>): Promise<Endpoint<RunPodTypes> | null> {
        const e = await nullIfNotFound(this.api.call<RunPodEndpoint>('GET', `/v2/serverless/${encodeURIComponent(this.idOf(endpoint, 'endpoint'))}`));
        return e ? toEndpoint(e) : null;
    }

    /**
     * A load-balancing endpoint: workers of the image serve plain HTTP on
     * `port` (default 80, given to them as PORT and PORT_HEALTH: its /ping
     * answers 200 once a worker is ready, 204 while it starts), behind
     * https://<id>.api.runpod.ai, scaling on requests in flight from
     * `minWorkers` (default 0) to `maxWorkers` (default 1). A GPU offer pins
     * a worker to that GPU type (its pool, the pool's other types left out); a
     * CPU offer is a flavor at a power-of-two vCPU count from 2. RunPod gives
     * an endpoint no status: it takes requests once it is made.
     */
    public async createEndpoint(o: CreateEndpointOptions<RunPodTypes>): Promise<Endpoint<RunPodTypes>> {
        const c = this.resolved(o.container);
        const { port, min, max, env } = this.endpointOf(o, { min: Infinity, max: Infinity }, ['PORT_HEALTH']);
        const idle = o.idleTimeoutSeconds;
        if (idle !== undefined && !(Number.isInteger(idle) && idle >= 1 && idle <= 3600)) throw new ProviderError(this.id, `idleTimeoutSeconds is 1-3600, not ${idle}`);
        // Where, read before the catalog is: a region of the library's RunPod has no data center for is refused before anything is asked.
        const region = this.regionName(o.region);
        if (c.registryAuth && o.providerOptions?.registry !== undefined) throw new ProviderError(this.id, 'pass container.registryAuth or providerOptions.registry, not both');
        this.checkOneStart(c, o.providerOptions, START_FIELDS);
        // What the container was given to run: an image named by the library's enums serves nothing by itself, kept up or not.
        const { entrypoint, args } = this.launched(o.container);
        const { offerId, ...compute } = await this.endpointCompute(o.offer, c);
        // Stored last, as for a pod: a create that is refused leaves no login on the account.
        const registry = c.registryAuth ? await this.registryId(c.registryAuth, c.image) : undefined;
        const body: RunPodCreateEndpointBody = {
            name: o.name,
            type: 'LOAD_BALANCER',
            scaling: { type: 'REQUEST_COUNT', requestCount: 1 },
            image: c.image,
            ...compute,
            workers: { min, max, ...(idle !== undefined ? { idleTimeout: idle } : {}) },
            // A CPU worker's flavor is on the endpoint's record; a GPU worker's type is only what its pool's others are left out of.
            env: { ...env, ...(compute.gpu ? { [ENDPOINT_OFFER_ENV]: offerId } : {}) },
            ports: [`${port}/http`],
            ...(entrypoint ? { entrypoint } : {}),
            ...(args.length ? { cmd: args } : {}),
            ...(registry ? { registry } : {}),
            ...(region ? { dataCenterIds: [region] } : {}),
        };
        return toEndpoint(await this.api.call<RunPodEndpoint>('POST', '/v2/serverless', { ...body, ...o.providerOptions }));
    }

    /** Scaled to no workers first (RunPod's GraphQL API asks that of a delete; the REST one does no harm by it), then deleted; one gone already is no error. */
    public async deleteEndpoint(endpoint: Ref<Endpoint<RunPodTypes>>): Promise<void> {
        const path = `/v2/serverless/${encodeURIComponent(this.idOf(endpoint, 'endpoint'))}`;
        if (!(await falseIfNotFound(this.api.call('PATCH', path, { workers: { min: 0, max: 0 } })))) return;
        await falseIfNotFound(this.api.call('DELETE', path));
    }

    /**
     * A request to the endpoint, with the account's key: to
     * https://<id>.api.runpod.ai (made from the id, so the key goes nowhere
     * else). A cold start is waited out: the load balancer holds a request up
     * to 2 min while a worker boots, then answers that no worker is available
     * (or a worker not yet up answers 502-504); the request is sent again until
     * `timeoutMs` (default 5 min). A body that is a stream is sent once.
     */
    public async requestEndpoint(endpoint: Ref<Endpoint<RunPodTypes>>, path: string, init: EndpointRequestInit = {}): Promise<Response> {
        const id = this.idOf(endpoint, 'endpoint');
        if (!/^[a-z0-9]+$/i.test(id)) throw new ProviderError(this.id, `bad endpoint id "${id}"`);
        const url = `https://${id}.${RUNPOD_SERVERLESS_HOST}${path.startsWith('/') ? path : `/${path}`}`;
        return this.requestWarm(url, init, { authorization: `Bearer ${this.api.apiKey}` },
            async (r) => [502, 503, 504].includes(r.status) || (r.status === 400 && /no workers available/i.test(await r.clone().text().catch(() => ''))));
    }

    // ── SSH keys ─────────────────────────────────────────────────────────

    /** The account's keys (RunPod keeps them as one list; a key's id is its SHA256 fingerprint). */
    public async listSSHKeys(): Promise<SSHKey<RunPodTypes>[]> {
        // A line this parser cannot read has no id to address it by: it is left out, never dropped.
        return (await this.api.keyLines()).map(toSSHKey).filter((k): k is SSHKey<RunPodTypes> => k !== null);
    }

    /** RunPod replaces the whole key list: read it, add, write it back (with every line it had). */
    public async addSSHKey(publicKey: string, name: string): Promise<SSHKey<RunPodTypes>> {
        const k = parseSSHPublicKey(publicKey);
        const line = `${k.type} ${k.blob}${name ? ` ${name}` : ''}`;
        let existing: SSHKey<RunPodTypes> | undefined;
        await this.changeKeys((lines) => {
            existing = findSSHKey(lines.map(toSSHKey).filter((x): x is SSHKey<RunPodTypes> => x !== null), publicKey);
            return existing ? null : [...lines, line];
        });
        return existing ?? (toSSHKey(line) as SSHKey<RunPodTypes>);
    }

    public async deleteSSHKey(key: Ref<SSHKey<RunPodTypes>>): Promise<void> {
        const id = this.idOf(key, 'SSH key');
        await this.changeKeys((lines) => {
            const rest = lines.filter((x) => toSSHKey(x)?.id !== id);
            return rest.length === lines.length ? null : rest;
        });
    }

    /**
     * One change to the account's key list: read, changed by `change` (null:
     * nothing to change), written back.
     *
     * RunPod replaces the whole list, so two changes that read it together would
     * each write back a list without the other's: this client makes one at a
     * time. And a write whose answer was lost, or was a server error, is not
     * sent again as it was: after a pause the list is read again and changed
     * anew (three tries in all), which finds a write that did take, and keeps
     * what another client changed meanwhile. Another client or process can
     * still write between a read and its write: RunPod's API has no way to rule
     * that out.
     */
    private changeKeys(change: (lines: string[]) => string[] | null): Promise<void> {
        const run = async (): Promise<void> => {
            for (let attempt = 1; ; attempt++) {
                const next = change(await this.api.keyLines());
                if (!next) return;
                try {
                    return await this.api.setKeyLines(next);
                } catch (e) {
                    const unsure = e instanceof TransportError || (e instanceof ProviderError && (e.status ?? 0) >= 500);
                    if (!unsure || attempt >= 3) throw e;
                    await this.api.sleep(1000 * 2 ** (attempt - 1));
                }
            }
        };
        // After the one before, whether that took or failed.
        const changed = this.keyChanges.then(run, run);
        this.keyChanges = changed;
        return changed;
    }

    // ── helpers ──────────────────────────────────────────────────────────

    /** The GPU types of the catalog with their serverless pool and price, and stock for serverless workers. */
    private async serverlessGpus(): Promise<RunPodGpuType[]> {
        return (await this.api.call<{ gpus: RunPodGpuType[] }>('GET', '/v2/catalog/gpus?include=AVAILABILITY&product=SERVERLESS')).gpus ?? [];
    }

    /** The CPU flavors as serverless offers: one per vCPU count from 2, with the stock for that count. */
    private async serverlessCpuOffers(): Promise<Offer<RunPodTypes, RunPodCpuOffer>[]> {
        const read = (count: number) => this.api.call<{ cpus: RunPodCpuType[] }>('GET', `/v2/catalog/cpus?include=AVAILABILITY&product=SERVERLESS&vcpuCount=${count}`);
        const counts = [...new Set(((await this.api.call<{ cpus: RunPodCpuType[] }>('GET', '/v2/catalog/cpus')).cpus ?? []).flatMap(vcpuCounts))].filter((n) => n >= 2).sort((a, b) => a - b);
        const perCount = await Promise.all(counts.map(async (n) => ({ n, cpus: (await read(n)).cpus ?? [] })));
        return perCount.flatMap(({ n, cpus }) => cpus.filter((c) => vcpuCounts(c).includes(n)).map((c) => toServerlessCpuOffer(c, n)))
            .filter((x): x is Offer<RunPodTypes, RunPodCpuOffer> => x !== null);
    }

    /** What an endpoint's workers run on, as its create takes it: a GPU type pinned within its pool, or a CPU flavor; when no offer is named, the cheapest in stock that runs the CUDA `c` needs, if it needs any. */
    private async endpointCompute(offer: Ref<Offer<RunPodTypes>> | undefined, c: ResolvedContainer): Promise<Pick<RunPodCreateEndpointBody, 'gpu' | 'cpu'> & { offerId: string }> {
        let id = offer === undefined ? undefined : this.idOf(offer, 'offer');
        // Where no offer is named, one that runs it is picked.
        const minCuda = this.cudaOf(c, id === undefined || (!parseCpuOfferId(id) && gpuVendor(id) === 'nvidia'));
        if (id === undefined) {
            const [cheapest] = await this.listEndpointOffers(minCuda !== undefined ? { minCudaVersion: minCuda } : {});
            if (!cheapest) throw new CapacityError(this.id, `no serverless worker ${minCuda !== undefined ? `that runs CUDA ${minCuda}` : 'of any kind'} is in stock right now`);
            id = cheapest.id;
        }
        const cpu = parseCpuOfferId(id);
        if (cpu) {
            if (cpu.vcpuCount < 2 || (cpu.vcpuCount & (cpu.vcpuCount - 1)) !== 0) throw new ProviderError(this.id, `a serverless CPU worker has a power-of-two vCPU count from 2, not ${cpu.vcpuCount}`);
            return { offerId: id, cpu: [{ id: cpu.flavor, vcpuCount: cpu.vcpuCount }] };
        }
        const gpus = await this.serverlessGpus();
        const type = gpus.find((g) => g.id === id);
        if (!type) throw new NotFoundError(this.id, `no GPU type "${id}"`);
        if (!type.pool) throw new ProviderError(this.id, `GPU type "${id}" is in no serverless pool`);
        const others = gpus.filter((g) => g.pool === type.pool && g.id !== type.id).map((g) => g.id);
        return { offerId: id, gpu: { pools: [type.pool], ...(others.length ? { excludedTypes: others } : {}), count: 1, ...(minCuda ? { minCudaVersion: minCuda } : {}) } };
    }

    /** The GPU types as offers: none for a question about machines without GPUs. */
    private async gpuOffers(query: OfferQuery): Promise<Offer<RunPodTypes, RunPodGpuType>[]> {
        const count = query.gpuCount ?? 1;
        if (count < 1 || query.kind === 'cpu') return [];
        const minCuda = query.minCudaVersion !== undefined ? cudaVersion(query.minCudaVersion) : undefined;
        const { gpus } = await this.api.call<{ gpus: RunPodGpuType[] }>('GET',
            `/v2/catalog/gpus?include=AVAILABILITY&product=POD&cloud=${this.cloud}&count=${count}${minCuda ? `&minCudaVersion=${minCuda}` : ''}`);
        return (gpus ?? []).map((g) => toOffer(g, count, this.cloud)).filter((o): o is Offer<RunPodTypes, RunPodGpuType> => o !== null);
    }

    /**
     * The CPU flavors as offers, one per vCPU count each is rented in, with the
     * stock for that count (the catalog reads stock per count): none for a
     * question about GPUs.
     */
    private async cpuOffers(query: OfferQuery): Promise<Offer<RunPodTypes, RunPodCpuOffer>[]> {
        if (asksForGpu(query)) return [];
        const read = (count: number) => this.api.call<{ cpus: RunPodCpuType[] }>('GET', `/v2/catalog/cpus?include=AVAILABILITY&product=POD&vcpuCount=${count}`);
        const counts = [...new Set(((await this.api.call<{ cpus: RunPodCpuType[] }>('GET', '/v2/catalog/cpus')).cpus ?? []).flatMap(vcpuCounts))].sort((a, b) => a - b);
        const perCount = await Promise.all(counts.map(async (n) => ({ n, cpus: (await read(n)).cpus ?? [] })));
        return perCount.flatMap(({ n, cpus }) => cpus.filter((c) => vcpuCounts(c).includes(n)).map((c) => toCpuOffer(c, n)))
            .filter((x): x is Offer<RunPodTypes, RunPodCpuOffer> => x !== null);
    }

    /** The network volumes a create mounts, each with its data center (a volume's record is taken at its word, an id is looked up) and the path it is mounted at. */
    private async networkMounts(asked: Array<VolumeMount<RunPodTypes>> | undefined): Promise<Array<{ volumeId: string, path: string, dataCenter: string }>> {
        const mounts = this.mountsOf(asked);
        if (mounts.length > RunPod.MAX_VOLUMES) throw new NotSupportedError(this.id, `createServer option "mounts" with ${mounts.length} volumes (a pod mounts ${RunPod.MAX_VOLUMES} at most)`);
        const out: Array<{ volumeId: string, path: string, dataCenter: string }> = [];
        for (const m of mounts) {
            const raw = m.volume?.raw ?? await this.api.getNetworkVolume(m.id);
            if (!raw) throw new NotFoundError(this.id, `no network volume ${m.id}`);
            const path = m.path ?? toVolume(raw).mountPath;
            this.checkFreePath(path, out);
            out.push({ volumeId: raw.id, path, dataCenter: raw.dataCenter });
        }
        return out;
    }

    /**
     * The stored login a pod pulls `image` with: the one this account already
     * holds under the login's name (registryAuthName), else a new one. RunPod has
     * no update for a stored login, so a changed password is a new name, and a new one.
     */
    private async registryId(auth: RegistryAuth, image: string): Promise<string> {
        if (!auth.username || !auth.password) throw new ProviderError(this.id, 'registryAuth needs a username and a password');
        const name = registryAuthName(auth, registryOf(auth, image), this.api.apiKey);
        const stored = async () => ((await this.api.call<{ registries?: RunPodRegistry[] }>('GET', '/v2/registries')).registries ?? []).find((r) => r.name === name);
        const found = await stored();
        if (found) return found.id;
        try {
            return (await this.api.call<RunPodRegistry>('POST', '/v2/registries', { name, username: auth.username, password: auth.password })).id;
        } catch (e) {
            // Another create with the same login stored it meanwhile: that one serves.
            const made = e instanceof ProviderError && (e.status === 400 || e.status === 409) ? await stored() : undefined;
            if (made) return made.id;
            throw e;
        }
    }

    /**
     * POST .../action: 200 with the updated pod, 409 when the status does not
     * allow it. `already` lists the statuses in which the action's work is
     * done: a 409 there is success (a retried stop, a start of a running pod).
     */
    private async action(id: string, action: 'start' | 'stop' | 'restart', already: RunPodPod['status'][] = []): Promise<RunPodPod | null> {
        try {
            return await this.api.call<RunPodPod>('POST', `/v2/pods/${encodeURIComponent(id)}/action`, { action });
        } catch (e) {
            if (!(e instanceof ProviderError) || e.status !== 409 || !already.length) throw e;
            const pod = await this.api.getPod(id);
            if (pod && already.includes(pod.status)) return pod;
            throw e;
        }
    }
}
