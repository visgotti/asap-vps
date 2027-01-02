// Scaleway Instances over the Instance API v1
// (https://www.scaleway.com/en/developers/api/instance/v1, spec read 2026-10-01;
// every endpoint called is in endpoints.ts with its reference page): every
// Instance type, a VPS ('DEV1-S', 'PLAY2-MICRO') and a GPU type ('L4-1-24G',
// 'H100-SXM-8-80G', RENDER-S) alike, listed per zone with its price in EUR and
// its live stock (`available`, `scarce`, `shortage`); one offer here is one
// type, whose `regions` are the zones that are not in shortage. A server is
// named by its zone and id (`fr-par-2/<uuid>`) because every call is zonal. It
// is created powered off, so createServer sets its cloud-init user data and
// starts it. A GPU type boots from Block Storage (a root `sbs_volume`, sized by
// `diskGb`), which `terminate` only detaches, so deleting a server deletes its
// volumes too. `poweroff` releases the hypervisor slot (the GPU) and ends
// compute billing (only volumes and IPs bill), and `poweron` needs stock again.
// Images (`backup`) are zone-bound, made of snapshots, and the API has no copy
// to another zone: copyImage exports the root's snapshot as a QCOW2 to Object
// Storage and imports it there. A Project's SSH keys are applied at every boot
// to every server created in it.
// Volumes are Block Storage, zonal and attached to one server at a time, or
// File Storage filesystems, regional and attached to many (`shared`). Scaleway
// only attaches either: a script of the library's mounts them from the server's
// first boot on. They are the caller's: a server's tags name the ones it was
// created with, which its deletion and its images leave alone.

import type { CapabilityDescriptor, ProviderCapabilities } from '../../capabilities';
import { AskedMount, AskedOffer, BaseProvider } from '../../Core/BaseProvider';
import { randomBytes } from 'crypto';
import {
    computeKind, filterOffers, findSSHKey, isKind, mountScript, pickSSHKeys, readOfferQuery, restartWatch, S3Client, stageDownload, timeLeft, urlSource, waitOf,
} from '../../Core/utils';
import { CapacityError, NotFoundError, NotSupportedError, ProviderError, quotedMessage } from '../../errors';
import type {
    CreateEndpointOptions, CreateServerOptions, CreateVolumeOptions, Endpoint, EndpointRequestInit, ImportImageOptions, Offer, OfferQuery, Ref, RegionChoice, Server,
    ServerImage, ServerListOptions, SSHKey, Volume, WaitOptions,
} from '../../types';
import { ScalewayApi } from './api';
import {
    BILLING_PER_HOUR, BILLING_PER_MINUTE, BLOCK_TAG, blockMount, CONTAINER_SIZES, CONTAINER_TRANSIENT, containerSizeId, copyTag, ENDPOINT_TAG, endpointUrl, epochMs,
    FILE_REGIONS, FILE_TAG, fileSystemMount, GB, gpuOf, isCopyOf, isScalewayZone, mountedVolumeIds, mountTag, parseContainerSizeId, parseRegionalId, parseZonedId, regionOfZone,
    SCALEWAY_CPU_IMAGE, SCALEWAY_ENUMS, SCALEWAY_GPU_IMAGE, SCALEWAY_ID, SCALEWAY_SSH_USER, TMP_BUCKET_PREFIX, toContainerOffer, toEndpoint, toFileSystemVolume, toImage,
    toImageWithCopies, toOffer, toServer, toVolume, VOLUME_TAG, zonedId,
} from './mappers';
import { SCALEWAY_REGIONS } from './types';
import type {
    ScalewayBlockVolume, ScalewayContainer, ScalewayContainerSize, ScalewayCreateBlockVolumeBody, ScalewayCreateServerBody, ScalewayFileSystem, ScalewayImage,
    ScalewayOfferRaw, ScalewayParams, ScalewayRegion, ScalewayRegionName, ScalewayServer, ScalewayServerType, ScalewayTypes, ScalewayVolumeTemplate, ScalewayZone,
} from './types';

/** What Scaleway can do, and how. */
export const SCALEWAY_CAPABILITIES = {
    compute: { kind: 'vm', gpu: true, cpu: true },
    // poweroff releases the hypervisor slot: only the volumes and IPs bill, and startServer needs stock.
    power: { stoppedBilling: 'storage', disk: 'kept' },
    restart: {},
    // A Project's keys are read at each boot (checked live 2026-10-02): a key deleted from the Project is gone from the server at its next reboot.
    sshKeys: { scope: 'account' },
    // An image boots in its own zone only: a copy to another is made through Object Storage (export, import, image).
    images: { scope: 'region' },
    imageCopy: {},
    // A QCOW2 from a URL, through a bucket of the run's own (Object Storage), imported as a Block snapshot, imaged (UEFI boot).
    imageImport: { formats: ['qcow2'], compressions: [], maxGb: 1000 },
    // Block Storage: one server at a time. File Storage (shared): filesystems many Instances of its region (Paris) attach at once (types with max_file_systems).
    volumes: { block: { size: 'fixed', minGb: 1 }, shared: { size: 'fixed', minGb: 25, maxGb: 50000 } },
    // A volume of either kind is attached to, and detached from, a server that runs (a filesystem, one whose type takes it).
    volumeAttach: { block: true, shared: true },
    // Serverless Containers: CPU only; a public image (any registry) or the Project's own registry's, no other login.
    serverless: { gpu: false, cpu: true, registryAuth: false },
} as const satisfies CapabilityDescriptor;

type Caps = typeof SCALEWAY_CAPABILITIES;

/** An image's creation time, for ordering: one with no date is oldest. */
const createdAt = (i: ScalewayImage) => epochMs(i.creation_date) ?? 0;

export class Scaleway extends BaseProvider<ScalewayTypes, ScalewayApi> implements ProviderCapabilities<ScalewayTypes, Caps> {
    static readonly capabilities: Caps = SCALEWAY_CAPABILITIES;
    readonly id = SCALEWAY_ID;
    readonly capabilities: Caps = SCALEWAY_CAPABILITIES;
    protected readonly enums = SCALEWAY_ENUMS;

    /** Scaleway's GPU OS image (Marketplace label): Ubuntu 24.04 with the NVIDIA driver, and Docker with NVIDIA's runtime to run CUDA containers in; it boots every GPU type. */
    static readonly GPU_IMAGE = SCALEWAY_GPU_IMAGE;
    /** The plain Ubuntu 24.04 a type without GPUs boots by default (the GPU image is for GPU types). */
    static readonly CPU_IMAGE = SCALEWAY_CPU_IMAGE;
    /** Scaleway's images log in as root. */
    static readonly SSH_USER = SCALEWAY_SSH_USER;
    /** How a GPU Instance is billed: by the minute. CPU Instances and RENDER-S bill by the hour. */
    static readonly BILLING_PER_MINUTE = BILLING_PER_MINUTE;
    static readonly BILLING_PER_HOUR = BILLING_PER_HOUR;

    constructor(params: ScalewayParams | string) {
        super(new ScalewayApi(params));
    }

    /**
     * Instance types, one offer per type: the price per hour in USD (Scaleway
     * bills in EUR: `eurToUsd`), the GPU memory per GPU, and the zones with
     * stock now. Every GPU type, and the x86 types without GPUs (an Arm image
     * cannot boot on a GPU type, so an image prepared on one could not move to a
     * GPU); an Arm type is created by its id.
     */
    public async listOffers(query: OfferQuery = {}): Promise<Offer<ScalewayTypes>[]> {
        if (readOfferQuery(query).matchesNone) return [];
        const zones = await this.api.forZones(async (zone) => {
            const [types, stock] = await Promise.all([this.api.serverTypes(zone), this.api.availability(zone)]);
            return { zone, types, stock };
        });
        const offered = new Map<string, { raw: ScalewayOfferRaw, regions: ScalewayZone[] }>();
        for (const { zone, types, stock } of zones) {
            for (const [name, type] of Object.entries(types)) {
                if (type.end_of_service || !(gpuOf(type) || type.arch === 'x86_64')) continue;
                const entry = offered.get(name) ?? { raw: { serverType: type, availability: {} }, regions: [] };
                const availability = stock[name];
                if (availability) entry.raw.availability[zone] = availability;
                if (availability === 'available' || availability === 'scarce') entry.regions.push(zone);
                offered.set(name, entry);
            }
        }
        return filterOffers([...offered].map(([name, e]) => toOffer(name, e.raw, e.regions, this.api.eurToUsd)), query);
    }

    /**
     * Creates the server, sets its user data and powers it on; returns it
     * `pending`. An `image` by Scaleway's own name is a Marketplace label, or an
     * image id (`fr-par-2/<uuid>`), which boots in its zone or in one it was
     * copied to (copyImage). A GPU type boots Scaleway's GPU OS images only (the
     * NVIDIA driver, and Docker with its runtime), so an Ubuntu asked for there
     * is that one, and `{ os, cuda }` on a type without GPUs is refused. `region`
     * is a zone, or a region (the offer's first zone there with stock).
     *
     * The Project's SSH keys are all authorized: `sshKeys` checks that it has
     * the ones named. Needs the Project (`projectId`). A zone with no stock for
     * the type, at the create or at the power-on, is a CapacityError, and a
     * server that could not be started is deleted again.
     */
    public async createServer(o: CreateServerOptions<ScalewayTypes>): Promise<Server<ScalewayTypes>> {
        const rented = this.offerOf(o);
        const asked = this.regionName(o.region);
        const keys = this.keysOf(o);
        const { own, spec } = this.imageOf(o.image);
        const image = own === undefined ? null : parseZonedId(own);
        const disk = this.diskOf(o);
        const { blocks, files } = await this.mountable(o.mounts);
        const zone = await this.zoneFor(asked, rented,
            blocks.slice(0, 1).flatMap((m) => m.zone ?? []),
            files.slice(0, 1).flatMap((m) => this.api.zones.filter((z) => regionOfZone(z) === m.fs.region)),
            this.regionsOf(o.image) ?? (image?.zone ? [image.zone] : []));
        const booted = image && await this.imageIn(zone, image);
        const type = await this.typeOf(zone, rented.id, rented.offer);
        const gpu = !!gpuOf(type);
        if (spec?.cuda !== undefined && !gpu) throw new NotSupportedError(this.id, `image with cuda on ${rented.id} (it has no GPU: Scaleway's GPU OS images boot its GPU types only)`);
        const label = booted ?? own ?? (spec ? this.imageName(spec.os, gpu) : gpu ? Scaleway.GPU_IMAGE : Scaleway.CPU_IMAGE);
        this.checkFileSystems(zone, type, rented.id, files.map((m) => m.fs));
        if (keys.length) pickSSHKeys(await this.api.listSSHKeys(), keys, this.id);
        const held = await this.attachable(zone, blocks, files.map((m) => m.path));
        // Keyed after the image's own volumes ('1'..'n' are an account image's extra ones).
        const extra = booted && held.length ? Object.keys((await this.api.getImage(zone, booted))?.extra_volumes ?? {}).length : 0;
        const volumes: Record<string, ScalewayVolumeTemplate> = {
            // A multiple of 512 bytes; Block Storage where the type has it (every GPU type), else a local SSD.
            ...(disk !== undefined ? { 0: { volume_type: type.capabilities?.block_storage ? 'sbs_volume' : 'l_ssd', size: Math.round((disk * GB) / 512) * 512 } } : {}),
            ...Object.fromEntries(held.map((v, i) => [String(extra + 1 + i), { id: v.raw.id, volume_type: 'sbs_volume' } satisfies ScalewayVolumeTemplate])),
        };
        // The server's tags name what it holds but does not own: what its deletion and its images leave alone.
        // providerOptions may add tags and name volumes, never drop that bookkeeping.
        const { tags: rawTags, volumes: rawVolumes, ...raw } = o.providerOptions ?? {};
        if (rawVolumes !== undefined && Object.keys(volumes).length) {
            throw new NotSupportedError(this.id, 'providerOptions.volumes with diskGb or mounts (both set the server\'s volumes: pass one)');
        }
        const allVolumes: Record<string, ScalewayVolumeTemplate> = rawVolumes ?? volumes;
        const tags = [...new Set([
            ...(o.tags ?? []), ...(rawTags ?? []),
            ...held.map((v) => mountTag(BLOCK_TAG, v.raw.id, v.mountPath)),
            // A volume named by id exists already: it is the caller's, as a mount is, however it was named.
            ...Object.values(rawVolumes ?? {}).flatMap((v) => (v.id ? [mountTag(BLOCK_TAG, v.id)] : [])),
            ...files.map((m) => mountTag(FILE_TAG, m.fs.id, m.path)),
        ])];
        const body: ScalewayCreateServerBody = {
            name: o.name,
            commercial_type: rented.id,
            image: label,
            project: this.api.requireProject('create a server'),
            dynamic_ip_required: true,
            boot_type: 'local',
            protected: false,
            ...raw,
            ...(Object.keys(allVolumes).length ? { volumes: allVolumes } : {}),
            ...(tags.length ? { tags } : {}),
        };
        const userData = this.userDataWith(o, {
            gpu,
            own: [mountScript([...held.map((v) => blockMount(v.raw, v.mountPath)), ...files.map((m) => fileSystemMount(m.fs, m.path))])],
            paths: [...held.map((v) => v.mountPath), ...files.map((m) => m.path)],
        });
        return toServer(await this.api.launchServer(zone, body, { userData, filesystems: files.map((m) => m.fs.id) }), type, this.api.eurToUsd);
    }

    public async getServer(ref: Ref<Server<ScalewayTypes>>): Promise<Server<ScalewayTypes> | null> {
        const server = await this.api.findServer(this.idOf(ref, 'server'));
        return server ? toServer(server, (await this.catalog(server.zone))[server.commercial_type], this.api.eurToUsd) : null;
    }

    /**
     * Every server of the zones' Projects the key can read, other people's
     * included: pick yours by name. `kind` keeps those with GPUs or without; a
     * server of a type no longer in the catalog is always listed.
     */
    public async listServers(options: ServerListOptions = {}): Promise<Server<ScalewayTypes>[]> {
        const kind = computeKind(options.kind);
        const perZone = await this.api.forZones(async (zone) => {
            const [servers, types] = await Promise.all([this.api.listServers(zone), this.catalog(zone)]);
            return servers
                .filter((s) => !types[s.commercial_type] || isKind(gpuOf(types[s.commercial_type])?.count ?? 0, kind))
                .map((s) => toServer(s, types[s.commercial_type], this.api.eurToUsd));
        });
        return perZone.flat();
    }

    /**
     * Terminates the server and deletes its own volumes, which Scaleway would
     * leave. One it could not delete is a ProviderError (`left_behind`) naming
     * it: it bills until deleted, and nothing finds it once the server is gone.
     */
    protected async removeServer(id: string, o: WaitOptions): Promise<void> {
        const r = parseZonedId(id);
        if (!r) return;
        const server = r.zone ? { zone: r.zone, id: r.id } : await this.api.findServer(id);
        if (server) await this.api.deleteServer(server.zone, server.id, o);
    }

    // ── power, restart ───────────────────────────────────────────────────

    /**
     * `poweroff`, and waits until it is stopped: the hypervisor slot (a GPU) is
     * released and only the volumes and IPs bill. startServer needs stock again.
     * A server in standby (`stopped in place`, which keeps its slot and bills as
     * running, though it reads as stopped) is powered off too. It waits for up
     * to ten minutes, unless `o.timeoutMs` says.
     */
    public async stopServer(server: Ref<Server<ScalewayTypes>>, o: WaitOptions = {}): Promise<void> {
        const id = this.idOf(server, 'server');
        const wait = waitOf(o, {});
        const s = await this.need(id);
        // Standby (`stopped in place`) keeps the slot and bills as running: it is powered off too.
        if (s.state === 'stopped') return;
        if (s.state !== 'stopping') await this.api.serverAction(s.zone, s.id, { action: 'poweroff' }, true);
        const stopped = await this.waitFor(s, 'to stop', (x) => x.state === 'stopped' || x.state === 'locked', wait);
        if (!stopped) throw new NotFoundError(this.id, `server ${id} disappeared while it was stopping`);
        if (stopped.state === 'locked') throw new ProviderError(this.id, `server ${id} is locked (${stopped.state_detail || 'no detail'}): it did not stop`);
    }

    /**
     * `poweron`, and waits until it is running: ten minutes for the whole of
     * it, unless `o.timeoutMs` says, the wait for a stop in progress included.
     * CapacityError when the slot it released has no stock to come back to.
     */
    public async startServer(server: Ref<Server<ScalewayTypes>>, o: WaitOptions = {}): Promise<void> {
        const id = this.idOf(server, 'server');
        const left = timeLeft(waitOf(o, { timeoutMs: 10 * 60_000, intervalMs: 5000 }));
        let s = await this.need(id);
        if (s.state === 'stopping') {
            // Powered on only once it has stopped, as it is then: one deleted meanwhile is gone.
            const stopped = await this.waitFor(s, 'to finish stopping', (x) => x.state !== 'stopping', left());
            if (!stopped) throw new NotFoundError(this.id, `server ${id} disappeared while it was stopping`);
            s = stopped;
        }
        if (s.state === 'running') return;
        if (s.state !== 'starting') await this.api.serverAction(s.zone, s.id, { action: 'poweron' }, true);
        await this.waitUntilUp(s, id, 'start', left());
    }

    /**
     * The `reboot` action, and waits until it runs again (up to ten minutes,
     * unless `o.timeoutMs` says): once it was seen not to run, or read as
     * running long enough to say that Scaleway shows no more of the reboot
     * (restartWatch). A bare id is asked of every zone; a server that is
     * stopped is refused by Scaleway.
     */
    public async restartServer(server: Ref<Server<ScalewayTypes>>, o: WaitOptions = {}): Promise<void> {
        const id = this.idOf(server, 'server');
        const wait = waitOf(o, {});
        const s = await this.need(id);
        await this.api.serverAction(s.zone, s.id, { action: 'reboot' });
        await this.waitUntilUp(s, id, 'restart', wait);
    }

    // ── SSH keys ─────────────────────────────────────────────────────────

    /** The Project's SSH keys. */
    public async listSSHKeys(): Promise<SSHKey<ScalewayTypes>[]> {
        return this.api.listSSHKeys();
    }

    /**
     * Adds the key to the Project, where Scaleway applies it to every server at
     * every boot, or returns the Project's existing registration of the same key:
     * Scaleway accepts a key twice, so this looks first.
     */
    public async addSSHKey(publicKey: string, name: string): Promise<SSHKey<ScalewayTypes>> {
        return findSSHKey(await this.listSSHKeys(), publicKey) ?? this.api.registerSSHKey(publicKey.trim(), name);
    }

    public async deleteSSHKey(key: Ref<SSHKey<ScalewayTypes>>): Promise<void> {
        await this.api.deleteSSHKey(this.idOf(key, 'SSH key'));
    }

    // ── images ───────────────────────────────────────────────────────────

    /**
     * The Project's own images, in every zone: pick yours by name. Each with the
     * regions getImage gives it: its zone, and those of its copies (copyImage),
     * which are images of their zone and listed too.
     */
    public async listImages(): Promise<ServerImage<ScalewayTypes>[]> {
        const all = (await this.api.forZones((zone) => this.api.listImages(zone))).flat();
        return all.map((image) => toImageWithCopies(image, all));
    }

    /** By `fr-par-2/<uuid>`, or a bare id asked of every zone; its regions: its zone and those of its copies (copyImage). */
    public async getImage(image: Ref<ServerImage<ScalewayTypes>>): Promise<ServerImage<ScalewayTypes> | null> {
        const now = await this.findImage(this.idOf(image, 'image'));
        return now ? toImageWithCopies(now, await this.copiesOf(now)) : null;
    }

    /**
     * The `backup` action: an image of the server's volumes (made of snapshots;
     * a `scratch` volume is left out, and so are the volumes it mounts from
     * `mounts`, the caller's), waited for until it is available. Stop the
     * server first for a consistent disk. The image boots in the server's zone only.
     *
     * With a mount, the request names the server's own volumes, each by id with
     * an empty template (its own type, as the API's spec says): the image is then
     * of the root alone. Checked live 2026-10-06: a server with a mounted volume
     * made an image with a `sbs_volume` root's `sbs_snapshot` and no extra volume.
     * The same backup without the volumes named (a raw call, not this method's)
     * answered `500 internal_server_error` once: seen once, not retried, but one
     * more reason the request always names them when there is a mount.
     */
    public async createImage(server: Ref<Server<ScalewayTypes>>, o: { name: string } & WaitOptions): Promise<ServerImage<ScalewayTypes>> {
        const serverId = this.idOf(server, 'server');
        const s = await this.need(serverId);
        const mounted = new Set(mountedVolumeIds(s));
        // Its own volumes by id, each snapshot of its own type; named only when a mount has to be left out.
        const own = Object.values(s.volumes).filter((v) => v.volume_type !== 'scratch' && !mounted.has(v.id));
        const task = await this.api.serverAction(s.zone, s.id, {
            action: 'backup', name: o.name, ...(mounted.size ? { volumes: Object.fromEntries(own.map((v) => [v.id, {}])) } : {}),
        });
        // The action names the image it makes: `/images/<uuid>`.
        const id = /(?:^|\/)images\/([0-9a-f-]{36})/i.exec(task?.href_result ?? '')?.[1]
            ?? (await this.api.listImages(s.zone)).filter((i) => i.name === o.name && i.from_server === s.id)
                .sort((a, b) => createdAt(b) - createdAt(a))[0]?.id;
        if (!id) throw new ProviderError(this.id, `the backup of server ${serverId} did not say which image it makes`);
        try {
            const image = await this.poll(() => this.api.getImage(s.zone, id), (i) => !i || i.state !== 'creating', {
                ...waitOf(o, { timeoutMs: 60 * 60_000, intervalMs: 15_000 }), what: `image ${zonedId(s.zone, id)}`, describe: (i) => String(i?.state),
            });
            if (!image) throw new NotFoundError(this.id, `image ${zonedId(s.zone, id)} disappeared while it was made`);
            if (image.state === 'error') throw new ProviderError(this.id, `image ${zonedId(s.zone, id)} of server ${serverId} ended in an error`);
            return toImage(image);
        } catch (e) {
            // An error or a timeout leaves nothing billing: the image goes, its snapshots with it.
            return this.unmade(e, `image ${zonedId(s.zone, id)}`, () => this.api.deleteImage(s.zone, id));
        }
    }

    /**
     * An image from the QCOW2 at `url`, in a zone of this provider's
     * (`region`): put in a bucket made for it in the zone's region (Object
     * Storage: needs `accessKey`), imported as a Block snapshot, imaged, the
     * bucket deleted. A server that serves ranges of the file has them streamed
     * into the bucket's upload, several at a time, nothing kept here; any other
     * is downloaded to a temporary file first. It boots where it has UEFI boot and cloud-init
     * (Scaleway boots no legacy BIOS). A file Scaleway cannot read is an error,
     * and leaves nothing behind. Default wait 1 h. Needs the Project.
     */
    public async importImage(o: ImportImageOptions<ScalewayTypes>): Promise<ServerImage<ScalewayTypes>> {
        if (!/^https?:\/\/[^/]+\/./i.test(o.url)) throw new ProviderError(this.id, `an image is imported from an http(s) URL of a file, not "${o.url}"`);
        const zone = this.zoneOf(this.regionName(o.region));
        const project = this.api.requireProject('import an image');
        const s3 = this.api.objectStorage(regionOfZone(zone), 'importImage');
        const wait = waitOf(o, { timeoutMs: 60 * 60_000, intervalMs: 10_000 });
        const bucket = `${TMP_BUCKET_PREFIX}${randomBytes(6).toString('hex')}`;
        await s3.createBucket(bucket);
        try {
            const source = await urlSource(o.url, this.api.fetchImpl);
            if (source) await s3.upload(bucket, 'image.qcow2', source);
            else {
                const file = await stageDownload(o.url, this.api.fetchImpl);
                try {
                    await s3.putFile(bucket, 'image.qcow2', file);
                } finally {
                    await file.remove();
                }
            }
            return await this.imageFromObject(zone, { bucket, key: 'image.qcow2', name: o.name, project }, wait, o.providerOptions);
        } finally {
            await s3.emptyAndDeleteBucket(bucket).catch(() => undefined);
        }
    }

    /** Deletes the image and its snapshots (which would otherwise stay, billed), and its copies (copyImage) with theirs. Idempotent. */
    public async deleteImage(image: Ref<ServerImage<ScalewayTypes>>): Promise<void> {
        const now = await this.findImage(this.idOf(image, 'image'));
        if (!now) return;
        for (const copy of await this.copiesOf(now)) await this.api.deleteImage(copy.zone, copy.id);
        await this.api.deleteImage(now.zone, now.id);
    }

    /**
     * Copies the image to every zone of `regions` it is not in yet (zones of
     * this provider's), and waits until each copy is available (default up to
     * 2 h): its root disk's snapshot exported as a QCOW2 to a bucket of its
     * region (Object Storage: needs `accessKey`), moved to a bucket of the
     * other region where the zone is in another (streamed through this machine,
     * a range a part: nothing is kept here), imported
     * there as a Block snapshot, imaged; the buckets deleted. A copy is an image
     * of its zone (the same name, tagged COPY_TAG<source>): createServer boots it
     * for the source's id in that zone, and deleteImage deletes it with the
     * source. The result is the source, its regions every zone it or a copy is
     * in. Only the root disk comes: an image with more volumes is refused.
     */
    public async copyImage(image: Ref<ServerImage<ScalewayTypes>>, regions: Array<RegionChoice<ScalewayTypes>>, o: WaitOptions = {}): Promise<ServerImage<ScalewayTypes>> {
        const id = this.idOf(image, 'image');
        // Where, read first: a region of the library's Scaleway has none of, or no zone of this provider's, is refused before the image is read.
        const zones = [...new Set(regions.map((r) => this.zoneOf(this.regionName(r))))];
        const source = await this.findImage(id);
        if (!source) throw new NotFoundError(this.id, `no image ${id}`);
        if (source.state !== 'available') throw new ProviderError(this.id, `image ${zonedId(source.zone, source.id)} is ${source.state}: it is copied once available`);
        const root = source.root_volume;
        if (!root) throw new ProviderError(this.id, `image ${zonedId(source.zone, source.id)} has no root volume to copy`);
        if (Object.keys(source.extra_volumes).length) throw new NotSupportedError(this.id, 'copying an image with more than its root volume (only the root disk would come)');
        const have = new Set<ScalewayZone>([source.zone, ...(await this.copiesOf(source)).map((c) => c.zone)]);
        const targets = zones.filter((z) => !have.has(z));
        if (!targets.length) return { ...toImage(source), regions: [...have] };
        const project = this.api.requireProject('copy an image');
        const wait = waitOf(o, { timeoutMs: 2 * 60 * 60_000, intervalMs: 15_000 });
        const key = `${source.id}.qcow2`;
        const buckets = new Map<ScalewayRegion, { s3: S3Client, bucket: string }>();
        const bucketIn = async (region: ScalewayRegion) => {
            const s3 = this.api.objectStorage(region, 'copyImage');
            const bucket = `${TMP_BUCKET_PREFIX}${randomBytes(6).toString('hex')}`;
            await s3.createBucket(bucket);
            buckets.set(region, { s3, bucket });
            return { s3, bucket };
        };
        try {
            const from = await bucketIn(regionOfZone(source.zone));
            await this.exportRoot(source.zone, root, from, key, wait);
            for (const zone of targets) {
                const region = regionOfZone(zone);
                let to = buckets.get(region);
                if (!to) {
                    // Another region: Object Storage copies no object across regions, so the QCOW2 goes through this machine,
                    // streamed a range a part (its time the slower of the download and the upload, not their sum; nothing kept here).
                    to = await bucketIn(region);
                    const source = await from.s3.objectSource(from.bucket, key);
                    if (!source) throw new ProviderError(this.id, `the export ${from.bucket}/${key} went before it was copied to ${region}`);
                    await to.s3.upload(to.bucket, key, source);
                }
                await this.imageFromObject(zone, { bucket: to.bucket, key, name: source.name, project }, wait, { arch: source.arch, tags: [copyTag(source.id)] });
                have.add(zone);
            }
        } finally {
            for (const { s3, bucket } of buckets.values()) await s3.emptyAndDeleteBucket(bucket).catch(() => undefined);
        }
        return { ...toImage(source), regions: [...have] };
    }

    // ── volumes ──────────────────────────────────────────────────────────

    /**
     * The Project's Block Storage volumes (every one the key can read without a
     * Project) in every zone, named `fr-par-2/<uuid>`, and its File Storage
     * filesystems (`shared`) in the regions of the zones, named `fr-par/<uuid>`.
     */
    public async listVolumes(): Promise<Volume<ScalewayTypes>[]> {
        const [blocks, files] = await Promise.all([
            this.api.forZones((zone) => this.api.listBlockVolumes(zone)),
            Promise.all(this.fileRegions().map((r) => this.api.listFileSystems(r))),
        ]);
        return [...blocks.flat().map(toVolume), ...files.flat().map(toFileSystemVolume)];
    }

    /** A Block Storage volume by `fr-par-2/<uuid>`, a filesystem by `fr-par/<uuid>`, or either by a bare id asked of every zone and region. */
    public async getVolume(volume: Ref<Volume<ScalewayTypes>>): Promise<Volume<ScalewayTypes> | null> {
        const id = this.idOf(volume, 'volume');
        if (parseRegionalId(id)?.region) {
            const f = await this.findFileSystem(id);
            return f ? toFileSystemVolume(f) : null;
        }
        const v = await this.findVolume(id);
        if (v) return toVolume(v);
        const f = await this.findFileSystem(id);
        return f ? toFileSystemVolume(f) : null;
    }

    /**
     * A Block Storage volume (5000 IOPS) in a zone of this provider's, once it
     * is `available` (default: up to 5 min), or with `shared` a File Storage
     * filesystem (createFileSystem). The server that first mounts the volume gives
     * it a filesystem. Needs the Project (`projectId`).
     */
    public async createVolume(o: CreateVolumeOptions<ScalewayTypes> & { shared: true }): Promise<Volume<ScalewayTypes, ScalewayFileSystem>>;
    public async createVolume(o: CreateVolumeOptions<ScalewayTypes> & { shared?: false }): Promise<Volume<ScalewayTypes, ScalewayBlockVolume>>;
    public async createVolume(o: CreateVolumeOptions<ScalewayTypes>): Promise<Volume<ScalewayTypes>>;
    public async createVolume(o: CreateVolumeOptions<ScalewayTypes>): Promise<Volume<ScalewayTypes>> {
        const sizeGb = this.volumeOf(o).sizeGb!;
        if (o.shared) return this.createFileSystem(o, sizeGb);
        const zone = this.zoneOf(this.regionName(o.region));
        const { tags = [], ...raw }: Partial<ScalewayCreateBlockVolumeBody> = o.providerOptions ?? {};
        const made = await this.api.createBlockVolume(zone, {
            name: o.name, perf_iops: 5000, project_id: this.api.requireProject('create a volume'), from_empty: { size: sizeGb * GB }, ...raw,
            // Made here, and empty: one a server may give a filesystem (blockMount).
            tags: [VOLUME_TAG, ...tags],
        });
        const wait = waitOf(o, { timeoutMs: 5 * 60_000, intervalMs: 2000 });
        try {
            const v = await this.poll(() => this.api.getBlockVolume(zone, made.id), (x) => !x || x.status !== 'creating', {
                ...wait, what: `volume ${zonedId(zone, made.id)}`, describe: (x) => String(x?.status),
            });
            if (!v) throw new NotFoundError(this.id, `volume ${zonedId(zone, made.id)} disappeared while it was made`);
            if (v.status !== 'available') throw new ProviderError(this.id, `volume ${zonedId(zone, made.id)} is ${v.status}, not available`);
            return toVolume(v);
        } catch (e) {
            // Deleted once it is no longer being made, waited for as long as the create was.
            return this.unmade(e, `volume ${zonedId(zone, made.id)}`, () => this.api.deleteBlockVolume(zone, made.id, wait));
        }
    }

    /**
     * Deletes the volume and its data. A Block Storage volume a server holds is
     * refused (precondition_failed): detach it, or delete the server; so is a
     * filesystem an Instance has attached. A filesystem is waited for until gone. Idempotent.
     */
    public async deleteVolume(volume: Ref<Volume<ScalewayTypes>>, o: WaitOptions = {}): Promise<void> {
        const id = this.idOf(volume, 'volume');
        const v = parseRegionalId(id)?.region ? null : await this.findVolume(id);
        if (v) return void await this.api.deleteBlockVolumeNow(v.zone, v.id);
        const f = await this.findFileSystem(id);
        if (!f) return;
        const region = f.region as ScalewayRegion;
        await this.api.deleteFileSystem(region, f.id);
        await this.poll(() => this.api.getFileSystem(region, f.id), (x) => !x,
            { ...waitOf(o, { timeoutMs: 5 * 60_000, intervalMs: 2000 }), what: `delete of filesystem ${f.name}`, describe: (x) => String(x?.status) });
    }

    /**
     * Attaches the volume, tags the server with it (so its deletion and its
     * images leave it, as one it was created with), and waits until it is
     * attached: a Block Storage volume is then the server's next disk
     * (/dev/disk/by-id/scsi-0SCW_sbs_volume-<uuid>), and a filesystem one it can
     * mount (`mount -t virtiofs <uuid> <path>`).
     */
    public async attachVolume(volume: Ref<Volume<ScalewayTypes>>, server: Ref<Server<ScalewayTypes>>, o: WaitOptions = {}): Promise<void> {
        const [volumeId, serverId] = [this.idOf(volume, 'volume'), this.idOf(server, 'server')];
        const s = await this.need(serverId);
        const f = await this.fileSystemOf(volumeId);
        if (f) {
            // One the server holds already is no further one: it is not counted against what its type takes.
            if (!s.filesystems?.some((x) => x.filesystem_id === f.id)) {
                this.checkFileSystems(s.zone, await this.typeOf(s.zone, s.commercial_type), s.commercial_type, [f], s.filesystems?.length ?? 0);
                await this.api.attachServerFileSystem(s.zone, s.id, f.id);
            }
            await this.api.fileSystemState(s.zone, s.id, f.id, 'available', o);
            return this.tagServer(s, mountTag(FILE_TAG, f.id), true);
        }
        const v = await this.volumeFor(s, volumeId);
        const held = Object.values(s.volumes).some((x) => x.id === v.id);
        if (!held && v.status !== 'available') throw new ProviderError(this.id, `volume ${zonedId(s.zone, v.id)} is ${v.status}: a volume attached to a server is attached to no other`);
        if (!held) await this.api.attachServerVolume(s.zone, s.id, v.id);
        await this.tagServer(s, mountTag(BLOCK_TAG, v.id), true);
        await this.volumeStatus(s.zone, v.id, 'in_use', o);
    }

    /** Detaches the volume, drops its tag, and waits until it is `available`; a volume the server does not hold is left as it is. */
    public async detachVolume(volume: Ref<Volume<ScalewayTypes>>, server: Ref<Server<ScalewayTypes>>, o: WaitOptions = {}): Promise<void> {
        const [volumeId, serverId] = [this.idOf(volume, 'volume'), this.idOf(server, 'server')];
        const s = await this.api.findServer(serverId);
        if (!s) return;
        const f = await this.fileSystemOf(volumeId);
        if (f) {
            if (s.filesystems?.some((x) => x.filesystem_id === f.id)) {
                await this.api.detachServerFileSystem(s.zone, s.id, f.id);
                await this.api.fileSystemState(s.zone, s.id, f.id, 'gone', o);
            }
            return this.tagServer(s, mountTag(FILE_TAG, f.id), false);
        }
        const ref = parseZonedId(volumeId);
        if (!ref) return;
        const held = Object.values(s.volumes).some((x) => x.id === ref.id);
        if (held) await this.api.detachServerVolume(s.zone, s.id, ref.id);
        await this.tagServer(s, mountTag(BLOCK_TAG, ref.id), false);
        if (held) await this.volumeStatus(s.zone, ref.id, 'available', o);
    }

    // ── serverless: Serverless Containers ────────────────────────────────

    /** Container sizes (CPU in proportion to memory), priced per second while an instance runs, in every region; cheapest first. No GPUs. */
    public async listEndpointOffers(query: OfferQuery = {}): Promise<Offer<ScalewayTypes, ScalewayContainerSize>[]> {
        return filterOffers(CONTAINER_SIZES.map((s) => toContainerOffer(s, this.api.eurToUsd)), query);
    }

    /** The Project's serverless containers in the regions of this provider's zones, named `fr-par/<uuid>`. */
    public async listEndpoints(): Promise<Endpoint<ScalewayTypes>[]> {
        return (await Promise.all(this.regions().map((r) => this.api.listContainers(r)))).flat().map(toEndpoint);
    }

    /** By `fr-par/<uuid>`, or a bare id asked of each region. */
    public async getEndpoint(endpoint: Ref<Endpoint<ScalewayTypes>>): Promise<Endpoint<ScalewayTypes> | null> {
        const c = await this.findContainer(this.idOf(endpoint, 'endpoint'));
        return c ? toEndpoint(c) : null;
    }

    /**
     * A serverless container in a namespace made for it (deleted with it),
     * private (a request carries the account's key as X-Auth-Token), once
     * Scaleway has deployed it ('ready'; default wait up to 10 min). Its
     * instances serve HTTP on `port` (given to them as PORT), from
     * `minWorkers` (0-10, default 0) to `maxWorkers` (1-200, default 1); an
     * idle one stops after 15 min. Its name: 2-34 lowercase letters, digits
     * and dashes. Needs the Project (`projectId`). A deploy that fails is
     * thrown with Scaleway's message, and leaves nothing behind.
     */
    public async createEndpoint(o: CreateEndpointOptions<ScalewayTypes>): Promise<Endpoint<ScalewayTypes>> {
        // Not in its types; code typed for any provider may still pass them.
        const { container: { registryAuth }, idleTimeoutSeconds }: CreateEndpointOptions = o;
        if (registryAuth) throw new NotSupportedError(this.id, 'createEndpoint option "container.registryAuth" (Scaleway pulls a public image, or one of the Project\'s own registry)');
        if (idleTimeoutSeconds !== undefined) throw new NotSupportedError(this.id, 'createEndpoint option "idleTimeoutSeconds" (Scaleway stops an idle instance after 15 minutes)');
        if (!/^[a-z][a-z0-9-]{0,32}[a-z0-9]$/.test(o.name)) throw new ProviderError(this.id, `endpoint name "${o.name}": 2-34 lowercase letters, digits and dashes, a letter first, no dash last`);
        const c = this.resolved(o.container);
        this.cudaOf(c, false);
        this.checkOneStart(c, o.providerOptions, ['command', 'args']);
        // The container's own environment, and what it was given to run: Scaleway sets PORT itself, and an image named by the library's enums serves nothing kept up.
        const { env } = o.container;
        const { entrypoint, args } = this.launched(o.container);
        const { port, min, max } = this.endpointOf(o, { min: 10, max: 200 });
        const size = this.containerSize(o.offer);
        const region = this.providerRegion(o.region);
        const project = this.api.requireProject('create an endpoint');
        const wait = waitOf(o, { timeoutMs: 10 * 60_000, intervalMs: 3000 });
        const ns = await this.api.createContainerNamespace(region, { project_id: project, name: o.name, tags: [ENDPOINT_TAG] });
        try {
            await this.settled(`namespace ${ns.name}`, () => this.api.getContainerNamespace(region, ns.id), wait);
            const made = await this.api.createContainer(region, {
                namespace_id: ns.id, name: o.name, image: c.image, port, min_scale: min, max_scale: max, mvcpu_limit: size.mvcpu, memory_limit_bytes: size.memoryBytes,
                privacy: 'private', ...(env ? { environment_variables: env } : {}), ...(entrypoint ? { command: entrypoint } : {}), ...(args.length ? { args } : {}),
                tags: [ENDPOINT_TAG],
                ...o.providerOptions,
            });
            return toEndpoint(await this.settled(`endpoint ${o.name}`, () => this.api.getContainer(region, made.id), wait));
        } catch (e) {
            // Nothing half-made is left: the namespace goes, and its container with it, waited for.
            return this.unmade(e, `namespace ${ns.name} (${region}/${ns.id}, with its container)`, () => this.deleteNamespaceAndWait(region, ns.id, ns.name, wait));
        }
    }

    /** Deletes the container, and the namespace made for it, and waits until both are gone (default up to 5 min each); one gone already is no error. */
    public async deleteEndpoint(endpoint: Ref<Endpoint<ScalewayTypes>>, o: WaitOptions = {}): Promise<void> {
        const c = await this.findContainer(this.idOf(endpoint, 'endpoint'));
        if (!c) return;
        const region = c.region as ScalewayRegion;
        const gone = waitOf(o, { timeoutMs: 5 * 60_000, intervalMs: 2000 });
        await this.api.deleteContainer(region, c.id);
        const ns = await this.api.getContainerNamespace(region, c.namespace_id);
        await this.poll(() => this.api.getContainer(region, c.id), (x) => !x, { ...gone, what: `delete of endpoint ${c.name}`, describe: (x) => String(x?.status) });
        // The namespace made for it goes too; one of the caller's own stays.
        if (ns?.tags.includes(ENDPOINT_TAG)) await this.deleteNamespaceAndWait(region, ns.id, ns.name, gone);
    }

    /**
     * A request to the container's public endpoint, with the account's key
     * (X-Auth-Token) where it is private. Its URL is read from the container
     * itself, and must be Scaleway's (*.scw.cloud): the key goes nowhere else.
     * A cold start is waited out: 502-504 while no instance answers yet is
     * sent again until `timeoutMs` (default 5 min).
     */
    public async requestEndpoint(endpoint: Ref<Endpoint<ScalewayTypes>>, path: string, init: EndpointRequestInit = {}): Promise<Response> {
        const ref = this.idOf(endpoint, 'endpoint');
        const c = await this.findContainer(ref);
        if (!c) throw new NotFoundError(this.id, `no endpoint ${ref}`);
        const base = new URL(endpointUrl(c));
        if (!/\.scw\.cloud$/.test(base.hostname)) throw new ProviderError(this.id, `endpoint ${c.name} answers on ${base.hostname}, not on a Scaleway host: no key is sent there`);
        return this.requestWarm(`${base.origin}${path.startsWith('/') ? path : `/${path}`}`, init,
            c.privacy === 'public' ? {} : { 'x-auth-token': this.api.apiKey }, async (r) => [502, 503, 504].includes(r.status));
    }

    // ── helpers ──────────────────────────────────────────────────────────

    /** The regions of this provider's zones that have File Storage. */
    private fileRegions(): ScalewayRegion[] {
        return this.regions().filter((r) => FILE_REGIONS.includes(r));
    }

    /** A filesystem by `fr-par/<uuid>`, or a bare id asked of each region with File Storage; null when there is none. */
    private async findFileSystem(ref: string): Promise<ScalewayFileSystem | null> {
        const r = parseRegionalId(ref);
        if (!r) return null;
        for (const region of (r.region ? [r.region] : this.fileRegions()).filter((x) => FILE_REGIONS.includes(x))) {
            const f = await this.api.getFileSystem(region, r.id);
            if (f) return f;
        }
        return null;
    }

    /** The filesystem a volume id names (a regional id, or a bare id no Block Storage volume has); null for a Block Storage volume. */
    private async fileSystemOf(id: string): Promise<ScalewayFileSystem | null> {
        if (parseRegionalId(id)?.region) {
            const f = await this.findFileSystem(id);
            if (!f) throw new NotFoundError(this.id, `no filesystem ${id}`);
            return f;
        }
        return parseZonedId(id)?.zone || await this.findVolume(id) ? null : this.findFileSystem(id);
    }

    /**
     * A create's mounts, by kind: filesystems (a shared volume, or a regional
     * id `fr-par/<uuid>`), each read now, available, with its path; and Block
     * Storage volumes, each with the zone its id says, to be read there once the
     * server's is known (attachable).
     */
    private async mountable(asked: CreateServerOptions<ScalewayTypes>['mounts']) {
        const blocks: Array<AskedMount<ScalewayTypes> & { zone?: ScalewayZone }> = [];
        const files: Array<{ fs: ScalewayFileSystem, path: string }> = [];
        for (const m of this.mountsOf(asked)) {
            if (!m.volume?.shared && !parseRegionalId(m.id)?.region) {
                const ref = parseZonedId(m.id);
                if (!ref) throw new ProviderError(this.id, `"${m.id}" is not a volume id (a UUID, or fr-par-2/<uuid>)`);
                blocks.push({ ...m, ...ref });
                continue;
            }
            const fs = await this.findFileSystem(m.id);
            if (!fs) throw new NotFoundError(this.id, `no filesystem ${m.id}`);
            if (fs.status !== 'available') throw new ProviderError(this.id, `filesystem ${fs.name} is ${fs.status}: it is attached once available`);
            const path = m.path ?? toFileSystemVolume(fs).mountPath;
            this.checkFreePath(path, files);
            files.push({ fs, path });
        }
        return { blocks, files };
    }

    /** Refuses filesystems a server in `zone` of `type` (named `name`) cannot attach: of another region, or more than its type takes (`has` it holds already). */
    private checkFileSystems(zone: ScalewayZone, type: ScalewayServerType, name: string, files: ScalewayFileSystem[], has = 0): void {
        if (!files.length) return;
        const away = files.find((f) => f.region !== regionOfZone(zone));
        if (away) throw new ProviderError(this.id, `filesystem ${away.name} is in ${away.region}: an Instance in ${zone} cannot attach it`);
        const most = type.capabilities?.max_file_systems ?? 0;
        if (files.length + has > most) {
            throw new NotSupportedError(this.id, `${files.length + has} filesystems on ${name} (it attaches ${most}: types with max_file_systems, e.g. POP2, L4, L40S, H100)`);
        }
    }

    /**
     * A File Storage filesystem in a region of this provider's that has it
     * (Paris), once available. One that fails is deleted, and its failure
     * thrown. Needs the Project.
     */
    private async createFileSystem(o: CreateVolumeOptions<ScalewayTypes> & { shared: true }, size: number): Promise<Volume<ScalewayTypes, ScalewayFileSystem>> {
        const region = this.providerRegion(o.region);
        if (!FILE_REGIONS.includes(region)) throw new ProviderError(this.id, `File Storage is in ${FILE_REGIONS.join(', ')}, not ${region}`);
        const made = await this.api.createFileSystem(region, { name: o.name, project_id: this.api.requireProject('create a filesystem'), size: size * GB, ...o.providerOptions });
        try {
            const f = await this.poll(() => this.api.getFileSystem(region, made.id), (x) => !x || x.status !== 'creating',
                { ...waitOf(o, { timeoutMs: 10 * 60_000, intervalMs: 3000 }), what: `filesystem ${o.name}`, describe: (x) => String(x?.status) });
            if (!f) throw new NotFoundError(this.id, `filesystem ${o.name} disappeared while it was made`);
            if (f.status !== 'available') throw new ProviderError(this.id, `filesystem ${o.name} is ${f.status}, not available`);
            return toFileSystemVolume(f);
        } catch (e) {
            return this.unmade(e, `filesystem ${o.name} (${region}/${made.id})`, () => this.api.deleteFileSystem(region, made.id));
        }
    }

    /** The copies of an image (copyImage), in every zone of this provider's. */
    private async copiesOf(image: ScalewayImage): Promise<ScalewayImage[]> {
        return (await this.api.forZones((z) => this.api.listImages(z))).flat().filter((i) => isCopyOf(i, image.id));
    }

    /**
     * An image's root snapshot, exported as a QCOW2 to bucket/key (of its
     * region): by the Block API (`sbs_snapshot`) or the Instance API (a local
     * volume's); waited for until the snapshot is no longer exporting and the
     * object is there.
     */
    private async exportRoot(zone: ScalewayZone, root: { id: string, volume_type: string }, to: { s3: S3Client, bucket: string }, key: string, wait: Required<WaitOptions>): Promise<void> {
        const block = root.volume_type === 'sbs_snapshot';
        if (block) await this.api.exportBlockSnapshot(zone, root.id, { bucket: to.bucket, key });
        else await this.api.exportInstanceSnapshot(zone, root.id, { bucket: to.bucket, key });
        const read = async () => {
            const state = block ? (await this.api.getBlockSnapshot(zone, root.id))?.status : (await this.api.getInstanceSnapshot(zone, root.id))?.state;
            return { state, there: state !== 'exporting' && !!(await to.s3.headObject(to.bucket, key)) };
        };
        const last = await this.poll(read, (x) => x.there || !x.state || x.state === 'error', { ...wait, what: `export of snapshot ${zonedId(zone, root.id)}`, describe: (x) => String(x.state) });
        if (!last.there) throw new ProviderError(this.id, `the export of snapshot ${zonedId(zone, root.id)} is ${last.state ?? 'gone'}`);
    }

    /**
     * An image of the QCOW2 at bucket/key (of the zone's region): imported as a
     * Block snapshot, once available, then imaged, once available. What fails
     * on the way is deleted (the snapshot, the image), and the failure thrown.
     */
    private async imageFromObject(zone: ScalewayZone, from: { bucket: string, key: string, name: string, project: string }, wait: Required<WaitOptions>,
        extra?: Partial<ScalewayTypes['importBody']>): Promise<ServerImage<ScalewayTypes>> {
        const made = await this.api.importBlockSnapshot(zone, { bucket: from.bucket, key: from.key, name: from.name, project_id: from.project });
        let image: ScalewayImage | undefined;
        try {
            const snap = await this.poll(() => this.api.getBlockSnapshot(zone, made.id), (x) => !x || x.status !== 'creating', { ...wait, what: `import of ${from.name}`, describe: (x) => String(x?.status) });
            if (!snap) throw new NotFoundError(this.id, `the snapshot of ${from.name} disappeared while it was imported`);
            if (snap.status !== 'available') throw new ProviderError(this.id, `the import of ${from.name} is ${snap.status}: Scaleway could not read the file (a QCOW2, unencrypted, no backing file, at most 1 TB)`);
            image = await this.api.createImage(zone, { name: from.name, root_volume: snap.id, arch: 'x86_64', project: from.project, ...extra });
            const id = image.id;
            const done = await this.poll(() => this.api.getImage(zone, id), (i) => !i || i.state !== 'creating', { ...wait, what: `image ${zonedId(zone, id)}`, describe: (i) => String(i?.state) });
            if (!done || done.state !== 'available') throw new ProviderError(this.id, `image ${zonedId(zone, id)} of ${from.name} is ${done?.state ?? 'gone'}, not available`);
            return toImage(done);
        } catch (e) {
            // An error or a timeout leaves nothing billing: the image (its snapshot with it), then the snapshot, should the image be gone already.
            const imageId = image?.id;
            return this.unmade(e, imageId ? `image ${zonedId(zone, imageId)} and snapshot ${zonedId(zone, made.id)}` : `snapshot ${zonedId(zone, made.id)}`, async () => {
                if (imageId) await this.api.deleteImage(zone, imageId);
                await this.api.deleteBlockSnapshot(zone, made.id);
            });
        }
    }

    /**
     * A create's failure `e`, thrown once `cleanup` has deleted what the
     * create made. Where that delete fails too, a `left_behind` error naming
     * `what`, which then stays (and bills) until deleted and which nothing else
     * would find; `e` is its cause.
     */
    private async unmade(e: unknown, what: string, cleanup: () => Promise<unknown>): Promise<never> {
        try {
            await cleanup();
        } catch (failed) {
            throw new ProviderError(this.id, `${quotedMessage(e, this.id)}; and ${what}, made for it, is not deleted (${quotedMessage(failed, this.id)}): it stays, and bills, until deleted`,
                { code: 'left_behind', cause: e });
        }
        throw e;
    }

    /** Deletes a namespace (and its containers), and waits until it is gone. */
    private async deleteNamespaceAndWait(region: ScalewayRegion, id: string, name: string, o: Required<WaitOptions>): Promise<void> {
        await this.api.deleteContainerNamespace(region, id);
        await this.poll(() => this.api.getContainerNamespace(region, id), (x) => !x, { ...o, what: `delete of namespace ${name}`, describe: (x) => String(x?.status) });
    }

    /** The regions of this provider's zones: where its endpoints are (Serverless Containers is regional). */
    private regions(): ScalewayRegion[] {
        return [...new Set(this.api.zones.map(regionOfZone))];
    }

    /**
     * The region an endpoint goes to: the one named (a region, a zone of it, a
     * REGION_TYPES member), else that of this provider's first zone. It must be
     * one of this provider's (its zones'): its endpoints are listed and read there.
     */
    private providerRegion(region: string | undefined): ScalewayRegion {
        const mine = this.regions();
        if (region === undefined) return mine[0];
        const name = this.regionName(region);
        const r = (SCALEWAY_REGIONS as readonly string[]).includes(name) ? name as ScalewayRegion : isScalewayZone(name) ? regionOfZone(name) : undefined;
        if (!r) throw new ProviderError(this.id, `"${region}" is no Scaleway region (${SCALEWAY_REGIONS.join(', ')}) nor zone`);
        if (!mine.includes(r)) throw new ProviderError(this.id, `region ${r} is outside this provider's zones (${this.api.zones.join(', ')})`);
        return r;
    }

    /** An endpoint instance's size: an offer of listEndpointOffers, or its id; the smallest when none is named. */
    private containerSize(offer: Ref<Offer<ScalewayTypes, ScalewayContainerSize>> | undefined): ScalewayContainerSize {
        if (offer === undefined) return CONTAINER_SIZES[0];
        const id = this.idOf(offer, 'offer');
        const size = parseContainerSizeId(id);
        if (!size) throw new ProviderError(this.id, `bad container size "${id}": an offer of listEndpointOffers, e.g. ${containerSizeId(CONTAINER_SIZES[4])}`);
        return size;
    }

    /** The container `ref` names (`fr-par/<uuid>`, or a bare id asked of each region); null when there is none. */
    private async findContainer(ref: string): Promise<ScalewayContainer | null> {
        const r = parseRegionalId(ref);
        if (!r) return null;
        for (const region of r.region ? [r.region] : this.regions()) {
            const c = await this.api.getContainer(region, r.id);
            if (c) return c;
        }
        return null;
    }

    /** What `read` reads once it is not on its way somewhere (creating, updating...): it, ready; anything else is thrown, with Scaleway's message. */
    private async settled<T extends { status: string, error_message: string | null }>(what: string, read: () => Promise<T | null>, o: WaitOptions): Promise<T> {
        const x = await this.poll(read, (v) => !v || !CONTAINER_TRANSIENT.has(v.status), { ...o, what, describe: (v) => String(v?.status) });
        if (!x) throw new NotFoundError(this.id, `${what} disappeared while it was made`);
        if (x.status !== 'ready') throw new ProviderError(this.id, `${what} is ${x.status}${x.error_message ? `: ${x.error_message}` : ''}`);
        return x;
    }

    /**
     * The zone a create goes to (placeOf): one of this provider's. A region
     * stands for the offer's first zone there with stock; an Arm type, which is
     * rented by its id and listed as no offer, has none to go by.
     */
    private async zoneFor(asked: ScalewayRegionName | undefined, rented: AskedOffer<ScalewayTypes>, ...bound: Array<readonly ScalewayRegionName[]>): Promise<ScalewayZone> {
        const place = await this.placeOf(asked, rented, ...bound);
        if (isScalewayZone(place)) return this.zoneOf(place);
        return this.zoneOf(place, await rented.read().then((x) => x.regions, (e): ScalewayRegionName[] => {
            if (e instanceof NotFoundError) return [];
            throw e;
        }));
    }

    /** The id an image boots by in `zone`: its own there, or its copy's (copyImage); one that is in another zone alone is refused. */
    private async imageIn(zone: ScalewayZone, image: { zone?: ScalewayZone, id: string }): Promise<string> {
        if (image.zone === zone) return image.id;
        const copy = (await this.api.listImages(zone)).find((i) => isCopyOf(i, image.id));
        if (!copy && image.zone) {
            throw new ProviderError(this.id, `image ${zonedId(image.zone, image.id)} is in ${image.zone}, not ${zone}: a Scaleway image boots in its own zone only (copyImage copies it to another)`);
        }
        return copy?.id ?? image.id;
    }

    /**
     * `zone` as one of this provider's zones, or why it is not one. A region
     * (fr-par, which REGION_TYPES.FRANCE_PARIS is) stands for a zone of it:
     * the first of `stock` (an offer's zones with stock) there, else this
     * provider's first zone there.
     */
    private zoneOf(zone: string, stock: readonly string[] = []): ScalewayZone {
        if ((SCALEWAY_REGIONS as readonly string[]).includes(zone)) {
            const mine = this.api.zones.filter((z) => regionOfZone(z) === zone);
            const picked = mine.find((z) => stock.includes(z)) ?? mine[0];
            if (!picked) throw new ProviderError(this.id, `region ${zone} has none of this provider's zones (${this.api.zones.join(', ')})`);
            return picked;
        }
        if (!isScalewayZone(zone)) throw new ProviderError(this.id, `unknown Scaleway zone "${zone}" (zones: ${this.api.zones.join(', ')})`);
        if (!this.api.zones.includes(zone)) {
            throw new ProviderError(this.id, `zone ${zone} is not one of this provider's zones (${this.api.zones.join(', ')}): a server there would not be listed`);
        }
        return zone;
    }

    /** The Block Storage volumes a create attaches, each read now, with the path it is mounted at as its mountPath (`taken`: the filesystems' paths): one of another zone, or attached to a server, is refused. */
    private async attachable(zone: ScalewayZone, mounts: Array<AskedMount<ScalewayTypes> & { zone?: ScalewayZone }>, taken: string[]): Promise<Array<Volume<ScalewayTypes, ScalewayBlockVolume>>> {
        const out: Array<Volume<ScalewayTypes, ScalewayBlockVolume>> = [];
        for (const m of mounts) {
            if (m.zone && m.zone !== zone) throw new ProviderError(this.id, `volume ${zonedId(m.zone, m.id)} is in ${m.zone}, not ${zone}: a Block Storage volume is attached in its own zone only`);
            const v = await this.api.getBlockVolume(zone, m.id);
            if (!v) throw new NotFoundError(this.id, `no volume ${m.id} in ${zone}`);
            if (v.status !== 'available') throw new ProviderError(this.id, `volume ${zonedId(zone, v.id)} is ${v.status}: a volume attached to a server is attached to no other`);
            const volume = toVolume(v);
            const mountPath = m.path ?? volume.mountPath;
            this.checkFreePath(mountPath, [...taken, ...out.map((x) => x.mountPath)].map((path) => ({ path })));
            out.push({ ...volume, mountPath });
        }
        return out;
    }

    /** Has the server's tags name a volume it holds (`tag`: mountTag without a path), or no more; one it was created with is named already, with its path. */
    private async tagServer(s: ScalewayServer, tag: string, holds: boolean): Promise<void> {
        const others = s.tags.filter((t) => t !== tag && !t.startsWith(`${tag}=`));
        if (holds === (others.length < s.tags.length)) return;
        await this.api.setServerTags(s.zone, s.id, holds ? [...s.tags, tag] : others);
    }

    /** The volume an id names, in the server's zone: a zoned id of another zone, or one the zone does not have, is refused. */
    private async volumeFor(s: ScalewayServer, volumeId: string): Promise<ScalewayBlockVolume> {
        const ref = parseZonedId(volumeId);
        if (!ref) throw new ProviderError(this.id, `"${volumeId}" is not a volume id (a UUID, or fr-par-2/<uuid>)`);
        if (ref.zone && ref.zone !== s.zone) throw new ProviderError(this.id, `volume ${volumeId} is in ${ref.zone}, not ${s.zone}: a Block Storage volume is attached in its own zone only`);
        const v = await this.api.getBlockVolume(s.zone, ref.id);
        if (!v) throw new NotFoundError(this.id, `no volume ${ref.id} in ${s.zone}`);
        return v;
    }

    /** Reads the volume until it is `status` (an attach or a detach settles in seconds). */
    private async volumeStatus(zone: ScalewayZone, id: string, status: ScalewayBlockVolume['status'], o: WaitOptions): Promise<void> {
        const v = await this.poll(() => this.api.getBlockVolume(zone, id), (x) => !x || x.status === status, {
            ...waitOf(o, { timeoutMs: 5 * 60_000, intervalMs: 2000 }), what: `volume ${zonedId(zone, id)} to be ${status}`, describe: (x) => String(x?.status),
        });
        if (!v) throw new NotFoundError(this.id, `volume ${zonedId(zone, id)} disappeared`);
    }

    /** A Block Storage volume by `fr-par-2/<uuid>`, or by a bare id asked of every zone. */
    private async findVolume(id: string): Promise<ScalewayBlockVolume | null> {
        const r = parseZonedId(id);
        if (!r) return null;
        if (r.zone) return this.api.getBlockVolume(r.zone, r.id);
        return (await this.api.forZones((z) => this.api.getBlockVolume(z, r.id))).find((v) => v !== null) ?? null;
    }

    /** The type's record: the offer's own, or the zone's table. A type the zone does not offer is a place with no stock for it. */
    private async typeOf(zone: ScalewayZone, name: string, offer?: Offer<ScalewayTypes>): Promise<ScalewayServerType> {
        const type = offer?.raw.serverType ?? (await this.api.serverTypes(zone))[name];
        if (!type) throw new CapacityError(this.id, `${name} is not offered in ${zone}`);
        return type;
    }

    /** The zone's types for display (a server's GPU and price): none when the catalog cannot be read, so a server stays readable. */
    private catalog(zone: ScalewayZone): Promise<Record<string, ScalewayServerType>> {
        return this.api.serverTypes(zone).catch((): Record<string, ScalewayServerType> => ({}));
    }

    /** Reads the server until `done` accepts it, or it is gone (null), for up to ten minutes unless `o` says: what a stop, a start and a restart wait on. */
    private waitFor(s: ScalewayServer, what: string, done: (x: ScalewayServer) => boolean, o: WaitOptions): Promise<ScalewayServer | null> {
        return this.poll(() => this.api.getServer(s.zone, s.id), (x) => !x || done(x),
            { ...waitOf(o, { timeoutMs: 10 * 60_000, intervalMs: 5000 }), what: `server ${zonedId(s.zone, s.id)} ${what}`, describe: (x) => String(x?.state) });
    }

    /** Waits until the server asked to `start` or `restart` is running (a restart: running again, as restartWatch tells it): one that is gone, or locked, did not. */
    private async waitUntilUp(s: ScalewayServer, id: string, asked: 'start' | 'restart', o: WaitOptions): Promise<void> {
        // The pace this is read at is waitFor's: the reboot is given the same time to show as on every provider.
        const back = asked === 'restart' ? restartWatch(Scaleway.settleReads(waitOf(o, { intervalMs: 5000 }).intervalMs)) : (running: boolean) => running;
        const up = await this.waitFor(s, `to ${asked}`, (x) => x.state === 'locked' || back(x.state === 'running'), o);
        if (!up) throw new NotFoundError(this.id, `server ${id} disappeared while it was ${asked}ing`);
        if (up.state === 'locked') throw new ProviderError(this.id, `server ${id} is locked (${up.state_detail || 'no detail'}): it did not ${asked}`);
    }

    private async need(id: string): Promise<ScalewayServer> {
        const s = await this.api.findServer(id);
        if (!s) throw new NotFoundError(this.id, `no server ${id}`);
        return s;
    }

    /** An image by `fr-par-2/<uuid>`, or by a bare id asked of every zone. */
    private async findImage(id: string): Promise<ScalewayImage | null> {
        const r = parseZonedId(id);
        if (!r) return null;
        if (r.zone) return this.api.getImage(r.zone, r.id);
        return (await this.api.forZones((z) => this.api.getImage(z, r.id))).find((i) => i !== null) ?? null;
    }
}
