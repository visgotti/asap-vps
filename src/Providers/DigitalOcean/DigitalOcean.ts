// DigitalOcean Droplets over API v2 (https://docs.digitalocean.com/reference/api/,
// spec DigitalOcean-public.v2.yaml checked 2026-09-29): a VPS and a GPU Droplet
// are both droplets, of a plain size or a GPU size (one with `gpu_info`). A
// size's `regions` list where it can be created right now, and GPU stock comes
// and goes within the hour. The plain droplet list holds only droplets WITHOUT
// GPUs: GPU droplets are listed with `?type=gpus`. A droplet action (power,
// snapshot) locks the droplet until it completes, so every action here waits
// for it. A powered-off droplet bills in full. Images are droplet snapshots:
// region-bound (a transfer adds a region, at no extra charge), stored at
// $0.06/GB-month, bootable on any size whose disk holds them; a GPU size's
// scratch disk is not part of them. Volumes are Block Storage, in one region
// and attached to one droplet at a time, or Network File Storage shares that
// many mount (`shared`): the library mounts either from a droplet's first
// boot, and both are kept when it is deleted. DigitalOcean's tags take no
// slash or space, so what a droplet mounts where is a tag of it, in hex.

import type { CapabilityDescriptor, ProviderCapabilities } from '../../capabilities';
import { MACHINE_TYPES } from '../../constants';
import { BaseProvider } from '../../Core/BaseProvider';
import {
    computeKind, Deadline, filterOffers, findSSHKey, mountScript, pickSSHKeys, pollUntil, readOfferQuery, sshKeyFingerprint, timeLeft, waitOf,
} from '../../Core/utils';
import { CapacityError, falseIfNotFound, NotFoundError, NotSupportedError, nullIfNotFound, ProviderError, QuotaError, quotedMessage } from '../../errors';
import type {
    CreateServerOptions, CreateVolumeOptions, ImportImageOptions, Offer, OfferQuery, ProviderParams, Ref, RegionChoice, Server, ServerImage, ServerListOptions, SSHKey,
    Volume, VolumeMount, WaitOptions,
} from '../../types';
import { DigitalOceanApi, sshKeyRef } from './api';
import {
    BLOCK_TAG, blockMount, BUNDLED_BILLING, DIGITALOCEAN_BILLING, DIGITALOCEAN_ENUMS, DIGITALOCEAN_ID, mountTag, NFS_TAG, shareMount, toImage, toNfsVolume, toOffer, toServer, toVolume,
} from './mappers';
import type {
    DigitalOceanAction, DigitalOceanCreateNfsParams, DigitalOceanDropletData, DigitalOceanImageData, DigitalOceanNfsShare, DigitalOceanSizeData, DigitalOceanTypes,
    DigitalOceanVolumeData, DigitalOceanVpc,
} from './types';

/** What DigitalOcean can do, and how: every capability asap-vps has. */
export const DIGITALOCEAN_CAPABILITIES = {
    compute: { kind: 'vm', gpu: true, cpu: true },
    // A powered-off droplet still bills in full.
    power: { stoppedBilling: 'full', disk: 'kept' },
    restart: {},
    sshKeys: { scope: 'server' },
    // Snapshots boot in the regions they are in; a transfer adds one.
    images: { scope: 'region' },
    imageCopy: {},
    // A custom image from a file at a URL (docs.digitalocean.com/products/custom-images/details/limits, 2026-07-13).
    imageImport: { formats: ['raw', 'qcow2', 'vhdx', 'vdi', 'vmdk'], compressions: ['gzip', 'bzip2'], maxGb: 100 },
    // Block Storage: one droplet at a time. Network File Storage (shared): NFS shares many droplets of its VPC mount (nyc2, ams3, atl1, ric1, mkc1, mem1).
    volumes: { block: { size: 'fixed', minGb: 1, maxGb: 16384 }, shared: { size: 'fixed', minGb: 50, maxGb: 32768 } },
    // A Block Storage volume is attached to, and detached from, a droplet that runs, by a volume action. A share is attached to none: a droplet of its VPC mounts it over the network.
    volumeAttach: { block: true, shared: false },
} as const satisfies CapabilityDescriptor;

type Caps = typeof DIGITALOCEAN_CAPABILITIES;

export class DigitalOcean extends BaseProvider<DigitalOceanTypes, DigitalOceanApi> implements ProviderCapabilities<DigitalOceanTypes, Caps> {
    static readonly capabilities: Caps = DIGITALOCEAN_CAPABILITIES;
    readonly id = DIGITALOCEAN_ID;
    readonly capabilities: Caps = DIGITALOCEAN_CAPABILITIES;
    protected readonly enums = DIGITALOCEAN_ENUMS;

    /** DigitalOcean's AI/ML-ready image with the NVIDIA driver and CUDA, for single-GPU sizes. */
    static readonly NVIDIA_IMAGE = 'gpu-h100x1-base';
    /** Its 8-GPU counterpart (Fabric Manager, NVLink), for every x8 NVIDIA size. */
    static readonly NVIDIA_8GPU_IMAGE = 'gpu-h100x8-base';
    /** The AMD counterpart, with ROCm. */
    static readonly AMD_IMAGE = 'gpu-amd-base';
    /** A size with AMD GPUs, by its slug ('gpu-mi300x8-1536gb'). */
    static readonly AMD_SIZE = /^gpu-mi\d/;
    /** A size with eight GPUs, by its slug ('gpu-h100x8-640gb'). */
    static readonly X8_SIZE = /^gpu-[a-z0-9]+x8-/;
    /** The longest a clean shutdown is given before the power is cut. */
    static readonly SHUTDOWN_MS = 3 * 60_000;
    /** The longest an action of a droplet's (a power-off, a power-on, a reboot, a volume's attach) is waited for. */
    static readonly ACTION_MS = 10 * 60_000;
    /** What a size without GPUs boots by default: Ubuntu 24.04. */
    static readonly CPU_IMAGE = 'ubuntu-24-04-x64';
    /** How a droplet is billed: per second, at least 60 s or $0.01, powered off or not. A GPU droplet and a v5 one are billed so for every hour. */
    static readonly BILLING = DIGITALOCEAN_BILLING;
    /** How one of a bundled CPU plan is: the same, for 672 hours of a calendar month at the most. Each offer and server says which it is (`billing`). */
    static readonly BUNDLED_BILLING = BUNDLED_BILLING;
    /**
     * How long a key added lately may be unknown to DigitalOcean (its key list, its
     * duplicate check and its droplet create lag the write: ~45 s seen live
     * 2026-10-05): how long a key this provider registered is taken as the
     * account's though the list does not show it yet, and how long createServer
     * asks again when the create refuses a key it was given as unknown.
     */
    static readonly KEY_LAG_MS = 120_000;

    /**
     * The keys this provider registered lately, by fingerprint. For seconds
     * after a key is added, DigitalOcean's key list does not show it and its
     * own duplicate check lets the same key in again (seen live 2026-10-05: 201
     * twice, two registrations): so the same key added again by this provider
     * meanwhile returns the registration it made. Another process has no such
     * memory: during that window it may register the key a second time.
     */
    private readonly recentKeys = new Map<string, { key: SSHKey<DigitalOceanTypes>, at: number }>();

    constructor(params: ProviderParams | string) {
        super(new DigitalOceanApi(params));
    }

    /** Every size, with its GPUs where it has them (`kind: 'gpu'` for those only, `'cpu'` for plain droplets). */
    public async listOffers(query: OfferQuery = {}): Promise<Offer<DigitalOceanTypes>[]> {
        if (readOfferQuery(query).matchesNone) return [];
        return filterOffers((await this.api.all<DigitalOceanSizeData>('/v2/sizes', 'sizes')).map(toOffer), query);
    }

    /**
     * A droplet of the offer's size. Its default image is DigitalOcean's GPU
     * image for a GPU size's vendor and GPU count, and Ubuntu 24.04 for any
     * other; `{ os, cuda }` is its NVIDIA image for the size (Ubuntu 24.04
     * only), refused on a size with no NVIDIA GPU. A key named by its id or by
     * DigitalOcean's (MD5) fingerprint goes to DigitalOcean as it is, which
     * refuses one the account does not hold; any other name for one is looked up first.
     */
    public async createServer(o: CreateServerOptions<DigitalOceanTypes>): Promise<Server<DigitalOceanTypes>> {
        const rented = this.offerOf(o);
        const size = rented.id;
        const gpu = rented.offer ? rented.offer.gpuCount > 0 : size.startsWith('gpu-');
        const asked = this.regionName(o.region);
        const named = this.keysOf(o);
        const { own, spec } = this.imageOf(o.image);
        if (spec?.cuda !== undefined && DigitalOcean.AMD_SIZE.test(size)) {
            throw new NotSupportedError(this.id, `image with cuda on ${size} (an AMD GPU: its image, the default, has ROCm)`);
        }
        if (spec?.cuda !== undefined && !gpu) {
            throw new NotSupportedError(this.id, `image with cuda on ${size} (it has no GPU: DigitalOcean's NVIDIA images boot its GPU sizes only)`);
        }
        const image = own ?? (spec ? this.imageName(spec.os, spec.cuda !== undefined, DigitalOcean.cudaImages(size)) : DigitalOcean.defaultImage(size, gpu));
        await this.checkFixedDisk(o, rented.read);
        const { blocks, shares } = await this.mountable(o.mounts);
        const region = await this.placeOf(asked, rented, [...blocks, ...shares].slice(0, 1).map((v) => v.region), this.regionsOf(o.image));
        const away = [...blocks, ...shares].find((v) => v.region !== region);
        if (away) throw new ProviderError(this.id, `volume ${away.name} is in ${away.region}: a droplet in ${region} cannot mount it`);
        const vpc = this.shareVpc(shares.map((v) => v.raw), o.providerOptions?.vpc_uuid);
        const userData = this.userDataWith(o, {
            gpu: gpu && !DigitalOcean.AMD_SIZE.test(size),
            own: [mountScript([...blocks.map((v) => blockMount(v, v.mountPath)), ...shares.map((v) => shareMount(v.raw, v.mountPath))])],
            paths: [...blocks, ...shares].map((v) => v.mountPath),
        });
        const tags = [...(o.tags ?? []), ...blocks.map((v) => mountTag(BLOCK_TAG, v.id, v.mountPath)), ...shares.map((v) => mountTag(NFS_TAG, v.id, v.mountPath))];
        const long = tags.find((t) => t.length > 255);
        if (long) throw new ProviderError(this.id, `tag "${long.slice(0, 40)}...": a tag is at most 255 characters (a mount path, which is kept in one, about 100)`);
        const keys = await this.keyRefs(named);
        const body = {
            name: o.name,
            region,
            size,
            image: /^\d+$/.test(image) ? Number(image) : image,
            ...(keys.length ? { ssh_keys: keys } : {}),
            ...(userData ? { user_data: userData } : {}),
            ...(tags.length ? { tags } : {}),
            ...(blocks.length ? { volumes: blocks.map((v) => v.id) } : {}),
            ...(vpc ? { vpc_uuid: vpc } : {}),
            ...o.providerOptions,
        };
        // A key added moments ago may be unknown to the droplet create too: it refuses the droplet (422 "... are invalid
        // key identifiers", nothing made), so the same create is asked again while DigitalOcean catches up, for up to
        // KEY_LAG_MS. Any other refusal (no stock, the droplet limit) is thrown at once.
        for (let waited = 0; ;) {
            try {
                const { droplet } = await this.api.call<{ droplet: DigitalOceanDropletData }>('POST', '/v2/droplets', body);
                return toServer(droplet);
            } catch (e) {
                const keyNotKnownYet = keys.length > 0 && e instanceof ProviderError && !(e instanceof CapacityError) && !(e instanceof QuotaError)
                    && e.status === 422 && /invalid key identifiers/i.test(e.message);
                if (!keyNotKnownYet || waited >= DigitalOcean.KEY_LAG_MS) throw e;
                const pause = Math.min(10_000, DigitalOcean.KEY_LAG_MS - waited);
                await this.sleep(pause);
                waited += pause;
            }
        }
    }

    public async getServer(server: Ref<Server<DigitalOceanTypes>>): Promise<Server<DigitalOceanTypes> | null> {
        const droplet = await this.api.getDroplet(this.idOf(server, 'server'));
        return droplet ? toServer(droplet) : null;
    }

    /**
     * The account's droplets, every one of them: pick yours by name.
     * DigitalOcean lists GPU droplets only with `?type=gpus` (its plain list
     * is the others), so `kind` decides which lists are read.
     */
    public async listServers(options: ServerListOptions = {}): Promise<Server<DigitalOceanTypes>[]> {
        const kind = computeKind(options.kind);
        const gpus = kind === 'cpu' ? [] : await this.api.all<DigitalOceanDropletData>('/v2/droplets?type=gpus', 'droplets');
        const plain = kind === 'gpu' ? [] : await this.api.all<DigitalOceanDropletData>('/v2/droplets', 'droplets');
        const seen = new Set<number>();
        return [...gpus, ...plain].filter((d) => !seen.has(d.id) && !!seen.add(d.id)).map(toServer);
    }

    protected async removeServer(id: string): Promise<void> {
        await this.api.deleteDroplet(id);
    }

    /** The volumes a droplet holds read as attached to it for a while after it is gone (seen live 2026-10-06), and no other can take them till then. */
    protected override async letGo(id: string): Promise<(o: WaitOptions) => Promise<void>> {
        const held = (await this.api.getDroplet(id).catch(() => null))?.volume_ids ?? [];
        return async (o) => {
            const left = timeLeft(o);
            for (const volumeId of held) {
                const v = await this.api.getVolume(volumeId);
                if (v) await this.releasedByGone(v, left());
            }
        };
    }

    /** DigitalOcean's recommended image: AMD (ROCm), 8-GPU NVIDIA, single-GPU NVIDIA, or plain Ubuntu for a size without GPUs. */
    static defaultImage(sizeSlug: string, gpu: boolean): string {
        if (!gpu) return DigitalOcean.CPU_IMAGE;
        if (DigitalOcean.AMD_SIZE.test(sizeSlug)) return DigitalOcean.AMD_IMAGE;
        if (DigitalOcean.X8_SIZE.test(sizeSlug)) return DigitalOcean.NVIDIA_8GPU_IMAGE;
        return DigitalOcean.NVIDIA_IMAGE;
    }

    /**
     * DigitalOcean's images with the NVIDIA driver and CUDA for a size, by the
     * Ubuntu they are: the 8-GPU image for an x8 size, the single-GPU one for
     * any other, both Ubuntu 24.04; none for an AMD size, whose image has
     * ROCm, and none for a size without GPUs, which boots no GPU image.
     */
    static cudaImages(sizeSlug: string): Readonly<Partial<Record<MACHINE_TYPES, string>>> {
        if (DigitalOcean.AMD_SIZE.test(sizeSlug) || !sizeSlug.startsWith('gpu-')) return {};
        return { [MACHINE_TYPES.UBUNTU_24]: DigitalOcean.X8_SIZE.test(sizeSlug) ? DigitalOcean.NVIDIA_8GPU_IMAGE : DigitalOcean.NVIDIA_IMAGE };
    }

    // ── power, restart ───────────────────────────────────────────────────

    /**
     * A clean shutdown (a consistent disk, e.g. before createImage), else a hard
     * power-off, as DigitalOcean recommends; waits until the droplet is off. A
     * shutdown that completes was issued, not obeyed ("this action guarantees
     * that the command is issued, not that it succeeds"): the droplet is read,
     * and powered off if it is still on. A stopped droplet still bills in full.
     * The whole of it has thirteen minutes, or `o.timeoutMs`: the shutdown
     * three of them and never more than half, the power-off the rest. A
     * power-off DigitalOcean refuses or does not finish is no failure when the
     * droplet is off all the same (a slow shutdown finished meanwhile).
     */
    public async stopServer(server: Ref<Server<DigitalOceanTypes>>, o: WaitOptions = {}): Promise<void> {
        const id = this.idOf(server, 'server');
        const wait = waitOf(o, { timeoutMs: DigitalOcean.SHUTDOWN_MS + DigitalOcean.ACTION_MS });
        const left = timeLeft(wait);
        const s = await this.getServer(id);
        if (!s) throw new NotFoundError(this.id, `no droplet ${id}`);
        if (s.status === 'stopped') return;
        try {
            await this.action(id, 'shutdown', { ...left(), timeoutMs: Math.min(DigitalOcean.SHUTDOWN_MS, wait.timeoutMs / 2) });
            if (await this.power(id) === 'off') return;
        } catch (e) {
            if (e instanceof NotFoundError) throw e;
        }
        try {
            await this.action(id, 'power_off', left());
        } catch (e) {
            if (e instanceof NotFoundError || await this.power(id) !== 'off') throw e;
        }
    }

    /**
     * `power_on`, waited for (ten minutes unless `o.timeoutMs` says); a droplet
     * that is on already is left as it is, and one DigitalOcean refuses to
     * power on because it is on by now (another start got there first) is
     * started all the same.
     */
    public async startServer(server: Ref<Server<DigitalOceanTypes>>, o: WaitOptions = {}): Promise<void> {
        const id = this.idOf(server, 'server');
        const left = timeLeft(waitOf(o, { timeoutMs: DigitalOcean.ACTION_MS }));
        if (await this.power(id, `no droplet ${id}`) === 'active') return;
        try {
            await this.action(id, 'power_on', left());
        } catch (e) {
            if (!(e instanceof ProviderError) || e.status !== 422 || await this.power(id) !== 'active') throw e;
        }
        await this.active(id, left());
    }

    /**
     * `reboot`, waited for (ten minutes unless `o.timeoutMs` says): the action
     * completes once the droplet has booted again. A droplet that is off is
     * refused: a restart is of a server that runs.
     */
    public async restartServer(server: Ref<Server<DigitalOceanTypes>>, o: WaitOptions = {}): Promise<void> {
        const id = this.idOf(server, 'server');
        const left = timeLeft(waitOf(o, { timeoutMs: DigitalOcean.ACTION_MS }));
        if (await this.power(id, `no droplet ${id}`) === 'off') throw this.notRunning(id, 'stopped');
        await this.action(id, 'reboot', left());
        await this.active(id, left());
    }

    /** Whether the droplet is on (`active`), `off`, or still `new`; one DigitalOcean no longer has is a NotFoundError that says `gone`. */
    private async power(id: string, gone = `droplet ${id} is gone`): Promise<DigitalOceanDropletData['status']> {
        const droplet = await this.api.getDroplet(id);
        if (!droplet) throw new NotFoundError(this.id, gone);
        return droplet.status;
    }

    /** After an action that leaves a droplet on: it is read as on (one deleted meanwhile is gone), and waited for if DigitalOcean does not say so yet. */
    private async active(id: string, o: Deadline): Promise<void> {
        if (await this.power(id) !== 'active') await this.untilRunning(id, o, false);
    }

    // ── SSH keys ─────────────────────────────────────────────────────────

    public async listSSHKeys(): Promise<SSHKey<DigitalOceanTypes>[]> {
        return this.api.listSSHKeys();
    }

    /**
     * The account's registration of this key, or a new one. A key this provider
     * registered in the last KEY_LAG_MS is its registration even when the
     * account's list does not show it yet (recentKeys): idempotent within one
     * provider, best-effort across processes for those seconds.
     */
    public async addSSHKey(publicKey: string, name: string): Promise<SSHKey<DigitalOceanTypes>> {
        const listed = findSSHKey(await this.listSSHKeys(), publicKey);
        if (listed) return listed;
        const fingerprint = sshKeyFingerprint(publicKey);
        const recent = this.recentKeys.get(fingerprint);
        if (recent && Date.now() - recent.at < DigitalOcean.KEY_LAG_MS) return recent.key;
        const key = await this.api.registerSSHKey(publicKey.trim(), name);
        this.recentKeys.set(fingerprint, { key, at: Date.now() });
        return key;
    }

    public async deleteSSHKey(key: Ref<SSHKey<DigitalOceanTypes>>): Promise<void> {
        const id = this.idOf(key, 'SSH key');
        for (const [fingerprint, r] of this.recentKeys) if (r.key.id === id) this.recentKeys.delete(fingerprint);
        await this.api.deleteSSHKey(id);
    }

    // ── images ───────────────────────────────────────────────────────────

    /** Every private image of the account: snapshots, backups and custom images alike. */
    public async listImages(): Promise<ServerImage<DigitalOceanTypes>[]> {
        return (await this.api.all<DigitalOceanImageData>('/v2/images?private=true', 'images')).filter((i) => i.status !== 'deleted').map(toImage);
    }

    /** A deleted image (DigitalOcean still answers for a custom one, as 'deleted') is null: it is gone. */
    public async getImage(image: Ref<ServerImage<DigitalOceanTypes>>): Promise<ServerImage<DigitalOceanTypes> | null> {
        const id = this.idOf(image, 'image');
        const found = await nullIfNotFound(this.api.call<{ image: DigitalOceanImageData }>('GET', `/v2/images/${encodeURIComponent(id)}`));
        return found && found.image.status !== 'deleted' ? toImage(found.image) : null;
    }

    /**
     * A custom image from the file at `url` (raw, qcow2, vhdx, vdi or vmdk, gzip
     * or bzip2 too; under 100 GB uncompressed), fetched by DigitalOcean: the host
     * must answer HEAD, and the URL end in the file's extension. It boots in
     * `region` (copyImage adds more) where it has cloud-init 0.7.7 or later
     * (ConfigDrive before NoCloud), ext3 or ext4, sshd and BIOS boot; a droplet
     * made from it needs an SSH key, and has no IPv6. DigitalOcean ends an import
     * it cannot read 'deleted', with its message: thrown here.
     */
    public async importImage(o: ImportImageOptions<DigitalOceanTypes>): Promise<ServerImage<DigitalOceanTypes>> {
        if (!/^(https?|ftp):\/\/[^/]+\/./i.test(o.url)) throw new ProviderError(this.id, `an image is imported from an http(s) or ftp URL of a file, not "${o.url}"`);
        const { image } = await this.api.call<{ image: DigitalOceanImageData }>('POST', '/v2/images', {
            name: o.name, url: o.url, region: this.regionName(o.region), ...o.providerOptions,
        });
        const read = async () => (await this.api.call<{ image: DigitalOceanImageData }>('GET', `/v2/images/${image.id}`)).image;
        let done: DigitalOceanImageData;
        try {
            done = await this.poll(read, (i) => i.status === 'available' || i.status === 'deleted',
                { ...waitOf(o, { timeoutMs: 60 * 60_000, intervalMs: 15_000 }), what: `import of ${o.name}`, describe: (i) => i.status ?? '?' });
        } catch (e) {
            // Still importing when the wait ran out: deleted, so it is not left to bill.
            await this.deleteImage(toImage(image)).catch(() => undefined);
            throw new ProviderError(this.id, `import of ${o.name} from ${o.url}: ${quotedMessage(e, this.id)} (the import was deleted)`, { cause: e });
        }
        if (done.status !== 'available') throw new ProviderError(this.id, `import of ${o.name} from ${o.url} failed: ${done.error_message || done.status}`);
        return toImage(done);
    }

    /**
     * A droplet snapshot. DigitalOcean snapshots a running droplet too; power it
     * off first (stopServer) for a consistent disk. Resolves once the snapshot is
     * listed, in the droplet's region only.
     */
    public async createImage(server: Ref<Server<DigitalOceanTypes>>, o: { name: string } & WaitOptions): Promise<ServerImage<DigitalOceanTypes>> {
        const serverId = this.idOf(server, 'server');
        const path = `/v2/droplets/${encodeURIComponent(serverId)}`;
        await this.act(`${path}/actions`, { type: 'snapshot', name: o.name }, waitOf(o, { timeoutMs: 30 * 60_000 }));
        // The action names no image: the droplet's newest snapshot of that name is it.
        const snaps = (await this.api.all<DigitalOceanImageData>(`${path}/snapshots`, 'snapshots'))
            .filter((s) => s.name === o.name)
            .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
        if (!snaps.length) throw new ProviderError(this.id, `snapshot "${o.name}" of droplet ${serverId} completed but is not listed`);
        return toImage(snaps[0]);
    }

    /** One deleted already is no error: DigitalOcean answers that delete with a 422 ("already deleted", seen live), not a 404. */
    public async deleteImage(image: Ref<ServerImage<DigitalOceanTypes>>): Promise<void> {
        const id = this.idOf(image, 'image');
        await falseIfNotFound(this.api.call('DELETE', `/v2/images/${encodeURIComponent(id)}`).catch((e) => {
            if (e instanceof ProviderError && e.status === 422 && /already deleted/i.test(e.message)) return;
            throw e;
        }));
    }

    /** One transfer per missing region, side by side (DigitalOcean charges nothing extra for more regions). A region is a slug, or a REGION_TYPES member. */
    public async copyImage(image: Ref<ServerImage<DigitalOceanTypes>>, regions: Array<RegionChoice<DigitalOceanTypes>>, o: WaitOptions = {}): Promise<ServerImage<DigitalOceanTypes>> {
        const id = this.idOf(image, 'image');
        // Where, read first: a region of the library's DigitalOcean has none of is refused before the image is read.
        const wanted = [...new Set(regions.map((r) => this.regionName(r)))];
        const now = await this.getImage(id);
        if (!now) throw new NotFoundError(this.id, `no image ${id}`);
        const missing = wanted.filter((r) => !now.regions.includes(r));
        const started = await Promise.all(missing.map((region) =>
            this.api.call<{ action: DigitalOceanAction }>('POST', `/v2/images/${encodeURIComponent(id)}/actions`, { type: 'transfer', region })));
        await Promise.all(started.map(({ action }) => this.waitForAction(action.id, o)));
        const after = await this.getImage(id);
        if (!after) throw new NotFoundError(this.id, `image ${id} disappeared while it was copied`);
        return after;
    }

    // ── volumes ──────────────────────────────────────────────────────────

    /** The account's Block Storage volumes and Network File Storage shares (`shared`), in every region. */
    public async listVolumes(): Promise<Volume<DigitalOceanTypes>[]> {
        const [blocks, shares] = await Promise.all([this.api.all<DigitalOceanVolumeData>('/v2/volumes', 'volumes'), this.shares()]);
        return [...blocks.map(toVolume), ...shares.map(toNfsVolume)];
    }

    /** A Block Storage volume or an NFS share. */
    public async getVolume(volume: Ref<Volume<DigitalOceanTypes>>): Promise<Volume<DigitalOceanTypes> | null> {
        const id = this.idOf(volume, 'volume');
        const v = await this.api.getVolume(id);
        if (v) return toVolume(v);
        const share = await this.findShare(id);
        return share ? toNfsVolume(share) : null;
    }

    /**
     * A Block Storage volume, formatted ext4 (`providerOptions.filesystem_type`
     * says another), or with `shared` an NFS share (createShare). Its name is
     * lowercase letters, digits and dashes, starting with a letter (at most 64).
     */
    public async createVolume(o: CreateVolumeOptions<DigitalOceanTypes> & { shared: true }): Promise<Volume<DigitalOceanTypes, DigitalOceanNfsShare>>;
    public async createVolume(o: CreateVolumeOptions<DigitalOceanTypes> & { shared?: false }): Promise<Volume<DigitalOceanTypes, DigitalOceanVolumeData>>;
    public async createVolume(o: CreateVolumeOptions<DigitalOceanTypes>): Promise<Volume<DigitalOceanTypes>>;
    public async createVolume(o: CreateVolumeOptions<DigitalOceanTypes>): Promise<Volume<DigitalOceanTypes>> {
        if (!/^[a-z][a-z0-9-]{0,63}$/.test(o.name)) throw new ProviderError(this.id, `volume name "${o.name}": lowercase letters, digits and dashes, starting with a letter (at most 64)`);
        const { sizeGb } = this.volumeOf(o);
        if (o.shared) return this.createShare(o, sizeGb!);
        // Named but unset is not named: a volume with no filesystem is one no droplet could mount.
        const { filesystem_type = 'ext4', ...rest } = o.providerOptions ?? {};
        const { volume } = await this.api.call<{ volume: DigitalOceanVolumeData }>('POST', '/v2/volumes', {
            name: o.name, size_gigabytes: sizeGb, region: this.regionName(o.region), filesystem_type, ...rest,
        });
        return toVolume(volume);
    }

    /** A Block Storage volume one droplet holds is refused: detach it, or delete the droplet (that detaches it). An NFS share is waited for until gone. */
    public async deleteVolume(volume: Ref<Volume<DigitalOceanTypes>>, o: WaitOptions = {}): Promise<void> {
        const id = this.idOf(volume, 'volume');
        if (await falseIfNotFound(this.api.call('DELETE', `/v2/volumes/${encodeURIComponent(id)}`))) return;
        const share = await this.findShare(id);
        if (share) await this.deleteShare(share, o);
    }

    /** The `attach` volume action, waited for: the droplet then has it as /dev/disk/by-id/scsi-0DO_Volume_<name>, to mount. */
    public async attachVolume(volume: Ref<Volume<DigitalOceanTypes>>, server: Ref<Server<DigitalOceanTypes>>, o: WaitOptions = {}): Promise<void> {
        const [volumeId, serverId] = [this.idOf(volume, 'volume'), this.idOf(server, 'server')];
        const read = await this.api.getVolume(volumeId);
        if (!read && await this.findShare(volumeId)) {
            throw new NotSupportedError(this.id, 'attaching a shared volume (an NFS share) to a droplet that runs: it is mounted over the network, by any droplet of its VPC (mount host:mount_path of its raw), or at a create (mounts)');
        }
        if (!read) throw new NotFoundError(this.id, `no volume ${volumeId}`);
        const v = await this.releasedByGone(read, o);
        if (v.droplet_ids?.includes(Number(serverId))) return;
        const droplet = await this.api.getDroplet(serverId);
        if (!droplet) throw new NotFoundError(this.id, `no droplet ${serverId}`);
        if (v.region?.slug !== droplet.region?.slug) throw new ProviderError(this.id, `volume ${v.name} is in ${v.region?.slug}: droplet ${serverId} in ${droplet.region?.slug} cannot attach it`);
        if (v.droplet_ids?.length) throw new ProviderError(this.id, `volume ${v.name} is attached to droplet ${v.droplet_ids.join(', ')}: a volume is attached to one droplet at a time`);
        await this.volumeAction(v, 'attach', serverId, o);
    }

    /**
     * The `detach` volume action, waited for; a volume the droplet does not hold
     * is left as it is. A share is refused, as its attach is: it was never
     * attached, and a droplet that mounts it goes on mounting it.
     */
    public async detachVolume(volume: Ref<Volume<DigitalOceanTypes>>, server: Ref<Server<DigitalOceanTypes>>, o: WaitOptions = {}): Promise<void> {
        const [volumeId, serverId] = [this.idOf(volume, 'volume'), this.idOf(server, 'server')];
        const v = await this.api.getVolume(volumeId);
        if (!v && await this.findShare(volumeId)) {
            throw new NotSupportedError(this.id, 'detaching a shared volume (an NFS share): it is mounted over the network, not attached, so unmount it on the droplet');
        }
        if (!v || !v.droplet_ids?.includes(Number(serverId))) return;
        await this.volumeAction(v, 'detach', serverId, o);
    }

    // ── helpers ──────────────────────────────────────────────────────────

    /**
     * `v` once the droplets it reads as attached to, all gone, have let go of
     * it (DigitalOcean releases a deleted droplet's volumes a while after it is
     * gone); as it is when it is free, or held by a droplet that exists.
     */
    private async releasedByGone(v: DigitalOceanVolumeData, o: WaitOptions = {}): Promise<DigitalOceanVolumeData> {
        const holders = v.droplet_ids ?? [];
        if (!holders.length) return v;
        const exist = await Promise.all(holders.map(async (d) => (await this.api.getDroplet(d)) !== null));
        if (exist.some(Boolean)) return v;
        const after = await this.poll(() => this.api.getVolume(v.id), (x) => !x || !x.droplet_ids?.some((d) => holders.includes(d)),
            { ...waitOf(o, { timeoutMs: 5 * 60_000 }), what: `volume ${v.name}`, describe: (x) => `attached to droplet ${x?.droplet_ids?.join(', ')}, which is gone` });
        if (!after) throw new NotFoundError(this.id, `no volume ${v.id}`);
        return after;
    }

    /** The volumes a create mounts, each read now, with the path it is mounted at as its mountPath: one a droplet holds, and a share not up yet, are refused. */
    private async mountable(mounts: Array<VolumeMount<DigitalOceanTypes>> | undefined) {
        const blocks: Array<Volume<DigitalOceanTypes, DigitalOceanVolumeData>> = [];
        const shares: Array<Volume<DigitalOceanTypes, DigitalOceanNfsShare>> = [];
        for (const m of this.mountsOf(mounts)) {
            const read = m.volume?.shared ? null : await this.api.getVolume(m.id);
            const block = read && toVolume(await this.releasedByGone(read));
            const share = block ? null : await this.findShare(m.id);
            if (block?.serverIds?.length) throw new ProviderError(this.id, `volume ${block.name} is attached to droplet ${block.serverIds.join(', ')}: a volume is attached to one droplet at a time`);
            if (share && (share.status !== 'ACTIVE' || !share.host || !share.mount_path)) throw new ProviderError(this.id, `share ${share.name} is ${share.status}: it is mounted once ACTIVE`);
            const at = (own: string) => {
                const mountPath = m.path ?? own;
                this.checkFreePath(mountPath, [...blocks, ...shares].map((v) => ({ path: v.mountPath })));
                return { mountPath };
            };
            if (block) blocks.push({ ...block, ...at(block.mountPath) });
            else if (share) shares.push({ ...toNfsVolume(share), ...at(toNfsVolume(share).mountPath) });
            else throw new NotFoundError(this.id, `no volume ${m.id}`);
        }
        return { blocks, shares };
    }

    /**
     * The VPC a droplet that mounts these shares joins: one every share is
     * attached to (the one asked for, `vpc_uuid`, when it is one); none to
     * pick when it mounts no share.
     */
    private shareVpc(shares: DigitalOceanNfsShare[], asked: string | undefined): string | undefined {
        if (!shares.length) return undefined;
        const common = shares.map((s) => s.vpc_ids).reduce((a, b) => a.filter((x) => b.includes(x)));
        if (asked !== undefined && !common.includes(asked)) throw new ProviderError(this.id, `vpc_uuid ${asked} is not a VPC of every share the droplet mounts (${common.join(', ') || 'they share none'})`);
        if (!common.length) throw new ProviderError(this.id, `the shares ${shares.map((s) => s.name).join(', ')} have no VPC in common: a droplet is in one VPC`);
        return asked ?? common[0];
    }

    /** The account's NFS shares, in every region (a deleted one is gone). */
    private async shares(): Promise<DigitalOceanNfsShare[]> {
        return (await this.api.all<DigitalOceanNfsShare>('/v2/nfs', 'shares')).filter((s) => s.status !== 'DELETED');
    }

    private async findShare(id: string): Promise<DigitalOceanNfsShare | null> {
        return (await this.shares()).find((s) => s.id === id) ?? null;
    }

    /**
     * An NFS share (standard tier) in `region`'s default VPC, or the VPCs
     * providerOptions.vpc_ids names, once ACTIVE. One that fails is deleted, and
     * its failure thrown.
     */
    private async createShare(o: CreateVolumeOptions<DigitalOceanTypes> & { shared: true }, size: number): Promise<Volume<DigitalOceanTypes, DigitalOceanNfsShare>> {
        const region = this.regionName(o.region);
        const asked = o.providerOptions?.vpc_ids;
        const vpc = asked?.length ? undefined : (await this.api.all<DigitalOceanVpc>('/v2/vpcs', 'vpcs')).find((v) => v.default && v.region === region);
        if (!asked?.length && !vpc) throw new ProviderError(this.id, `region ${region} has no default VPC yet (a droplet made there makes one): name a VPC in providerOptions.vpc_ids`);
        const body: DigitalOceanCreateNfsParams = { name: o.name, size_gib: size, region, vpc_ids: asked?.length ? asked : [vpc!.id], performance_tier: 'standard' };
        const { share } = await this.api.call<{ share: DigitalOceanNfsShare }>('POST', '/v2/nfs', { ...body, ...o.providerOptions });
        try {
            const ready = await this.poll(() => this.findShare(share.id), (x) => !x || x.status !== 'CREATING',
                { ...waitOf(o, { timeoutMs: 10 * 60_000, intervalMs: 5000 }), what: `share ${o.name}`, describe: (x) => String(x?.status) });
            if (!ready) throw new NotFoundError(this.id, `share ${o.name} disappeared while it was made`);
            if (ready.status !== 'ACTIVE') throw new ProviderError(this.id, `share ${o.name} is ${ready.status}, not ACTIVE`);
            return toNfsVolume(ready);
        } catch (e) {
            await this.deleteShare(share).catch(() => undefined);
            throw e;
        }
    }

    /** Deletes a share, and waits until it is gone. */
    private async deleteShare(s: DigitalOceanNfsShare, o: WaitOptions = {}): Promise<void> {
        await falseIfNotFound(this.api.call('DELETE', `/v2/nfs/${encodeURIComponent(s.id)}?region=${encodeURIComponent(s.region)}`));
        await this.poll(() => this.findShare(s.id), (x) => !x,
            { ...waitOf(o, { timeoutMs: 5 * 60_000, intervalMs: 3000 }), what: `delete of share ${s.name}`, describe: (x) => String(x?.status) });
    }

    /**
     * The keys `refs` name, as a droplet create takes them. An id or an MD5
     * fingerprint is what DigitalOcean takes itself: sent as it is, unread, as
     * the account's key list lags its writes by seconds (checked live
     * 2026-10-05: a key added just before a create was not listed yet). Any
     * other reference is looked up in that list.
     */
    private async keyRefs(refs: string[]): Promise<Array<string | number>> {
        const own = (r: string) => /^\d+$/.test(r) || /^([0-9a-f]{2}:){15}[0-9a-f]{2}$/i.test(r);
        const named = refs.filter((r) => !own(r));
        const listed = named.length ? pickSSHKeys(await this.listSSHKeys(), named, this.id) : [];
        return refs.map((r) => sshKeyRef(own(r) ? r : listed[named.indexOf(r)].id));
    }

    /** A volume action on a droplet, waited for (actions of a volume are actions like a droplet's). */
    private async volumeAction(v: DigitalOceanVolumeData, type: 'attach' | 'detach', serverId: string, o: WaitOptions): Promise<void> {
        await this.act(`/v2/volumes/${encodeURIComponent(v.id)}/actions`, { type, droplet_id: Number(serverId), region: v.region.slug }, waitOf(o, { timeoutMs: DigitalOcean.ACTION_MS }));
    }

    /** A droplet action, waited for: the droplet takes no other action until it completes. */
    private async action(id: string, type: string, o: Deadline): Promise<void> {
        await this.act(`/v2/droplets/${encodeURIComponent(id)}/actions`, { type }, waitOf(o, { timeoutMs: DigitalOcean.ACTION_MS }));
    }

    /**
     * Asks for an action on a droplet (its own, or a volume's on it) and waits
     * until it is done, all within `o.timeoutMs` (of a longer wait, a timeout
     * reports the whole: `o.budgetMs`). A droplet takes one action at a time:
     * while one is in progress (its create too, until it is active)
     * DigitalOcean refuses another with a 422 "Droplet already has a pending
     * event", and starts nothing, so it is asked again until the wait ends.
     */
    private async act(path: string, body: object, o: Deadline & { timeoutMs: number }): Promise<void> {
        const left = timeLeft(o);
        const { timeoutMs } = o;
        const { intervalMs, budgetMs = timeoutMs } = waitOf(o, { intervalMs: 5000 });
        const { action } = await pollUntil(() => this.api.call<{ action: DigitalOceanAction }>('POST', path, body), () => true, {
            timeoutMs,
            intervalMs,
            sleep: this.sleep,
            retryOn: (e) => e instanceof ProviderError && e.status === 422 && /pending event/i.test(e.message),
            timeoutError: () => new ProviderError(this.id, `timed out after ${Math.round(budgetMs / 1000)} s waiting for the droplet's pending event to end, to ask for ${JSON.stringify(body)}`, { code: 'timeout' }),
        });
        await this.waitForAction(action.id, left());
    }

    /** Poll an action until it completes; an errored action throws. */
    private async waitForAction(actionId: number, o: Deadline): Promise<void> {
        const action = await this.poll(
            async () => (await this.api.call<{ action: DigitalOceanAction }>('GET', `/v2/actions/${actionId}`)).action,
            (a) => a.status !== 'in-progress',
            { ...waitOf(o, { timeoutMs: 30 * 60_000 }), what: `action ${actionId}`, describe: (a) => `${a.type} ${a.status}` });
        if (action.status === 'errored') throw new ProviderError(this.id, `action ${actionId} (${action.type}) errored`);
    }
}
