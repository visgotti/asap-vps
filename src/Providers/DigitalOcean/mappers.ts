// How DigitalOcean's records read as asap-vps's: a size as an offer (with its
// GPUs, if any), a droplet as a server, a snapshot as an image, a Block Storage
// volume as a volume, an account key as a key, its status words, its billing,
// and the library's region and OS enums by DigitalOcean's names. Pure functions
// of the raw records, typed by DigitalOceanTypes.

import type { EnumsOf } from '../../Core/BaseProvider';
import { canonicalGpu, gpuName, located, regionTable, sshKeyFingerprint, VolumeMountSource } from '../../Core/utils';
import { COUNTRY_TYPES, MACHINE_TYPES } from '../../constants';
import { DIGITALOCEAN_DATACENTERS } from './places';
import type { Billing, ImageStatus, Offer, Server, ServerImage, ServerMount, ServerStatus, SSHKey, Volume, VolumeStatus } from '../../types';
import type {
    DigitalOceanDropletData, DigitalOceanDropletStatus, DigitalOceanGpuInfo, DigitalOceanImageData, DigitalOceanNetworkData, DigitalOceanNfsShare, DigitalOceanRegionName,
    DigitalOceanSizeData, DigitalOceanSSHData, DigitalOceanTypes, DigitalOceanVolumeData,
} from './types';

export const DIGITALOCEAN_ID = 'digitalocean' as const;

export const DROPLET_STATUS: Readonly<Record<DigitalOceanDropletStatus, ServerStatus>> = { new: 'pending', active: 'running', off: 'stopped', archive: 'terminated' };

/**
 * How DigitalOcean bills a droplet: per second, at least 60 seconds or $0.01,
 * from creation to deletion, powered off or not
 * (docs.digitalocean.com/products/droplets/details/pricing, 2027-01-01).
 */
export const DIGITALOCEAN_BILLING: Billing = Object.freeze({ incrementSeconds: 1, minimumSeconds: 60, minimumUsd: 0.01 });
/** How it bills one of a bundled CPU plan: the same, and no more than 672 hours (28 days) of a calendar month (same page; its invoices' months are UTC's). */
export const BUNDLED_BILLING: Billing = Object.freeze({ ...DIGITALOCEAN_BILLING, monthlyCapSeconds: 672 * 3600 });

/**
 * The billing of a size, by its slug: a bundled CPU plan's, but for a GPU size
 * and a v5 one (`g5-`, `s5-`: a family's letters and a 5), which have no monthly
 * cap (docs.digitalocean.com/products/droplets/concepts/choosing-a-plan,
 * 2027-01-01). A droplet that does not say its size is billed without: an
 * estimate that is wrong is then too high, never too low.
 */
function billingOf(slug: string | undefined): Billing {
    return slug && !/^(gpu|[a-z]+5)-/.test(slug) ? BUNDLED_BILLING : DIGITALOCEAN_BILLING;
}

/**
 * The library's enums by DigitalOcean's names: its regions and its Ubuntu
 * images (GET /v2/images?type=distribution, 2026-12-30: none of 20.04 any
 * more), its GPU image of an Ubuntu depending on the size (DigitalOcean.cudaImages).
 * The regions are its datacenters' (DIGITALOCEAN_DATACENTERS): each open one by
 * its own region, and a city by its first open datacenter (New York: nyc1, San
 * Francisco: sfo2, Amsterdam: ams3). The legacy ams2 and sfo1 have none.
 */
export const DIGITALOCEAN_ENUMS = Object.freeze({
    regions: regionTable(DIGITALOCEAN_DATACENTERS, (d) => d.slug),
    machines: {
        [MACHINE_TYPES.UBUNTU_26]: 'ubuntu-26-04-x64',
        [MACHINE_TYPES.UBUNTU_24]: 'ubuntu-24-04-x64',
        [MACHINE_TYPES.UBUNTU_22]: 'ubuntu-22-04-x64',
    },
} as const satisfies EnumsOf<DigitalOceanTypes>);

/** Each datacenter's country, by its slug, and by its city's letters (the slug's): a datacenter the list does not have yet is in its city's country. */
const DATACENTER_COUNTRIES = new Map<string, COUNTRY_TYPES>(DIGITALOCEAN_DATACENTERS.flatMap((d) => [[d.slug, d.country], [d.slug.replace(/\d+$/, ''), d.country]]));

/** The country a region is in ('tor1': 'CA', and 'tor2' were there one); undefined for a city this does not know. */
export function countryOf(region: string | undefined): COUNTRY_TYPES | undefined {
    return DATACENTER_COUNTRIES.get(region ?? '') ?? DATACENTER_COUNTRIES.get(/^[a-z]+/.exec(region ?? '')?.[0] ?? '');
}

/** A GPU model as DigitalOcean writes it ('nvidia_rtx_4000_ada_generation'), by its canonical name. */
function modelOf(model: string, slug?: string) {
    return canonicalGpu(model.replace(/^(nvidia|amd)_/i, '').replace(/_/g, ' ')) ?? canonicalGpu(slug);
}

/** A size's GPU as DigitalOcean says it: its `gpu_info` model, else its slug. */
const rawModel = (info: DigitalOceanGpuInfo, slug: string | undefined) => String(info.model ?? slug ?? '');

/** The name a size's GPU goes by, on its offer and on its droplets alike: the canonical one, else DigitalOcean's own for a model asap-vps does not know. */
function gpuOf(info: DigitalOceanGpuInfo, slug: string | undefined): string {
    const model = rawModel(info, slug);
    return modelOf(model, slug)?.name ?? gpuName(model);
}

/** A size: its GPUs where it has `gpu_info`, else a machine without GPUs. */
export function toOffer(s: DigitalOceanSizeData): Offer<DigitalOceanTypes> {
    const base = {
        provider: DIGITALOCEAN_ID,
        id: s.slug,
        pricePerHour: Number(s.price_hourly),
        billing: billingOf(s.slug),
        ...located((s.available ? s.regions ?? [] : []) as DigitalOceanRegionName[], countryOf),
        vcpus: s.vcpus,
        memoryGb: s.memory / 1024,
        diskGb: s.disk,
        raw: s,
    };
    const info = s.gpu_info;
    if (!info) return { ...base, gpu: '', vendor: null, gpuCount: 0, vramGb: 0 };
    const model = rawModel(info, s.slug);
    const canon = modelOf(model, s.slug);
    const count = Number(info.count) || 1;
    return {
        ...base,
        gpu: gpuOf(info, s.slug),
        vendor: /^amd/i.test(model) || canon?.vendor === 'amd' ? 'amd' : 'nvidia',
        gpuCount: count,
        vramGb: info.vram?.amount ? Number(info.vram.amount) / count : canon?.vramGb ?? 0,
        interruptible: /spot/.test(s.slug),
    };
}

export function toServer(d: DigitalOceanDropletData): Server<DigitalOceanTypes> {
    const ip = (list: DigitalOceanNetworkData[] | undefined, type: string) => list?.find((n) => n.type === type)?.ip_address;
    const info = d.gpu_info ?? d.size?.gpu_info;
    const size = d.size_slug ?? d.size?.slug;
    const publicIp = ip(d.networks?.v4, 'public');
    const mounts = mountsOf(d);
    return {
        provider: DIGITALOCEAN_ID,
        id: String(d.id),
        name: d.name,
        status: DROPLET_STATUS[d.status] ?? 'unknown',
        providerStatus: d.status,
        offerId: size,
        gpu: info ? gpuOf(info, size) || undefined : undefined,
        gpuCount: info?.count,
        region: d.region?.slug as DigitalOceanRegionName | undefined,
        ...(countryOf(d.region?.slug) ? { country: countryOf(d.region?.slug) } : {}),
        ip: publicIp,
        ipv6: ip(d.networks?.v6, 'public'),
        privateIp: ip(d.networks?.v4, 'private'),
        ...(publicIp ? { ssh: { host: publicIp, port: 22, username: 'root' } } : {}),
        pricePerHour: d.size?.price_hourly,
        // Billed from creation to deletion, stopped or not.
        billingStartedAt: Date.parse(d.created_at) || undefined,
        billing: billingOf(size),
        ...(mounts.length ? { mounts } : {}),
        tags: (d.tags ?? []).filter((t) => !MOUNT_TAGS.some((mark) => t.startsWith(mark))),
        createdAt: Date.parse(d.created_at) || undefined,
        raw: d,
    };
}

/**
 * Where DigitalOcean itself mounts a volume: /mnt/<name>, each dash an
 * underscore, as systemd names its mount units ('models-v2' ->
 * /mnt/models_v2; docs.digitalocean.com/products/volumes/how-to/create,
 * 2026-10-06, and seen live).
 */
export function volumeMountPath(name: string): string {
    return `/mnt/${name.replace(/-/g, '_')}`;
}

/** The tag a droplet carries for each volume it was created to mount: `<mark><volume id>:<path, hex>` (a tag takes no slash), marked by the volume's kind. */
export const BLOCK_TAG = 'asap-vps-mount:';
export const NFS_TAG = 'asap-vps-nfs:';
const MOUNT_TAGS = [BLOCK_TAG, NFS_TAG];

export function mountTag(mark: typeof BLOCK_TAG | typeof NFS_TAG, volumeId: string, path: string): string {
    return `${mark}${volumeId}:${Buffer.from(path, 'utf8').toString('hex')}`;
}

/** The volumes `mark`'s tags say a droplet was created to mount, with their paths. */
function tagged(tags: readonly string[] | null | undefined, mark: string): Array<Required<ServerMount>> {
    return (tags ?? []).flatMap((t) => {
        const m = t.startsWith(mark) ? /^([0-9a-f-]{36}):((?:[0-9a-f]{2})+)$/.exec(t.slice(mark.length)) : null;
        return m ? [{ volumeId: m[1], path: Buffer.from(m[2], 'hex').toString('utf8') }] : [];
    });
}

/** The volumes a droplet has: the Block Storage attached to it, each where its tag says it is mounted, and the NFS shares its tags alone name. */
function mountsOf(d: DigitalOceanDropletData): ServerMount[] {
    const told = tagged(d.tags, BLOCK_TAG);
    return [...(d.volume_ids ?? []).map((volumeId) => told.find((m) => m.volumeId === volumeId) ?? { volumeId }), ...tagged(d.tags, NFS_TAG)];
}

/** A Block Storage volume as a droplet mounts it (docs.digitalocean.com/products/volumes/how-to/mount). DigitalOcean mounts one by itself on the first droplet it is ever attached to, and on no other (seen live 2026-10-06). */
export function blockMount(v: Pick<DigitalOceanVolumeData, 'name'>, path: string): VolumeMountSource {
    return { source: `/dev/disk/by-id/scsi-0DO_Volume_${v.name}`, path, type: 'auto', options: 'defaults,nofail,discard,noatime' };
}

/** An NFS share as a droplet of one of its VPCs mounts it. */
export function shareMount(s: Pick<DigitalOceanNfsShare, 'host' | 'mount_path'>, path: string): VolumeMountSource {
    return { source: `${s.host}:${s.mount_path}`, path, type: 'nfs', options: '_netdev,nofail,nconnect=8,vers=4.1' };
}

/** A Block Storage volume as a volume, mounted unless told otherwise where DigitalOcean's own first mount of one is. */
export function toVolume(v: DigitalOceanVolumeData): Volume<DigitalOceanTypes, DigitalOceanVolumeData> {
    const droplets = (v.droplet_ids ?? []).map(String);
    return {
        provider: DIGITALOCEAN_ID,
        id: v.id,
        name: v.name,
        region: v.region?.slug as DigitalOceanRegionName,
        sizeGb: v.size_gigabytes,
        status: droplets.length ? 'attached' : 'available',
        providerStatus: droplets.length ? 'attached' : 'detached',
        shared: false,
        serverIds: droplets,
        mountPath: volumeMountPath(v.name),
        createdAt: Date.parse(v.created_at) || undefined,
        raw: v,
    };
}

export function toImage(i: DigitalOceanImageData): ServerImage<DigitalOceanTypes> {
    // A droplet's snapshot list carries no status: a listed snapshot is ready.
    const word = i.status ?? 'available';
    const status: ImageStatus = word === 'available' ? 'available'
        : word === 'NEW' || word === 'pending' ? 'pending'
        : i.error_message ? 'error' : 'unknown';
    return {
        provider: DIGITALOCEAN_ID,
        id: String(i.id),
        name: i.name,
        status,
        providerStatus: word,
        regions: [...(i.regions ?? [])] as DigitalOceanRegionName[],
        // The spec has it nullable: no size known is no size, never null.
        sizeGb: i.size_gigabytes ?? undefined,
        createdAt: Date.parse(i.created_at) || undefined,
        raw: i,
    };
}

/** A key as asap-vps reports it, with its SHA256 fingerprint. */
export function toSSHKey(k: DigitalOceanSSHData): SSHKey<DigitalOceanTypes> {
    let fingerprint = k.fingerprint;
    try {
        fingerprint = sshKeyFingerprint(k.public_key);
    } catch {
        // Keep DigitalOcean's own (MD5) fingerprint for a key this parser does not read.
    }
    return { provider: DIGITALOCEAN_ID, id: String(k.id), name: k.name, publicKey: k.public_key, fingerprint };
}

// ── Network File Storage (shared volumes) ────────────────────────────────

/**
 * A share's status as a volume's. INACTIVE is no failure: "the share exists but
 * is not attached to any VPC", so nothing can mount it yet. No unified word
 * says that, so it reads 'unknown', with DigitalOcean's own word beside it.
 */
export const NFS_STATUS: Readonly<Record<string, VolumeStatus>> = Object.freeze({ CREATING: 'pending', ACTIVE: 'available', INACTIVE: 'unknown', FAILED: 'error', DELETED: 'deleting' });

/** A Network File Storage share as a volume. DigitalOcean does not say which droplets mount it. */
export function toNfsVolume(s: DigitalOceanNfsShare): Volume<DigitalOceanTypes, DigitalOceanNfsShare> {
    return {
        provider: DIGITALOCEAN_ID,
        id: s.id,
        name: s.name,
        region: s.region as DigitalOceanRegionName,
        shared: true,
        sizeGb: s.size_gib,
        status: NFS_STATUS[s.status] ?? 'unknown',
        providerStatus: s.status,
        mountPath: `/mnt/${s.name}`,
        createdAt: Date.parse(s.created_at) || undefined,
        raw: s,
    };
}
