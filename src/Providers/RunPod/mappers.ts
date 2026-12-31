// How RunPod's records read as asap-vps's: a GPU type of the catalog as an
// offer, a pod as a server, a network volume as a volume, a line of the
// account's key list as a key, its status words, its billing, and its log
// stream's events as lines. Pure functions of the raw records, typed by RunPodTypes.

import type { EnumTranslations } from '../../Core/BaseProvider';
import type { COUNTRY_TYPES } from '../../constants';
import {
    asCountry, canonicalGpu, compareCudaVersions, cudaVersion, gpuName, located, parseSSHPublicKey, regionTable, sshKeyFingerprint, tagsOfEnv,
} from '../../Core/utils';
import type { Billing, Endpoint, Offer, Server, ServerStatus, SSHKey, Volume } from '../../types';
import { RUNPOD_DATA_CENTERS } from './places';
import type {
    RunPodCloud, RunPodCpuOffer, RunPodCpuType, RunPodEndpoint, RunPodGpuType, RunPodNetworkVolume, RunPodPod, RunPodPodStatus, RunPodRegionName, RunPodTypes,
} from './types';

export const RUNPOD_ID = 'runpod' as const;

/** Where a pod mounts a network volume unless a mount says otherwise: where RunPod's own pods do. */
export const RUNPOD_MOUNT_PATH = '/workspace';

/** The library's regions by RunPod's names: its data centers' (RUNPOD_DATA_CENTERS), each by its own, and a state, city or country by its first data center there. */
export const RUNPOD_ENUMS = Object.freeze({
    regions: regionTable(RUNPOD_DATA_CENTERS, (d) => d.id),
} as const satisfies EnumTranslations);

const DATA_CENTER_COUNTRIES = new Map<string, COUNTRY_TYPES>(RUNPOD_DATA_CENTERS.map((d) => [d.id, d.country]));

/**
 * The country a data center is in: as its reference data has it, else from its
 * id, whose shape says it (a data center the list does not have yet): the
 * United States' and Canada's begin with the country ('US-TX-3', 'CA-MTL-1'),
 * the others with their part of the world and then the country ('EU-RO-1',
 * 'EUR-IS-2', 'AP-JP-1', 'OC-AU-1'). undefined for an id of another shape,
 * or of a code ISO gives no country ('EU-UK-1').
 */
export function countryOf(dataCenter: string | null | undefined): COUNTRY_TYPES | undefined {
    const known = DATA_CENTER_COUNTRIES.get(dataCenter ?? '');
    if (known) return known;
    const [first, second] = (dataCenter ?? '').split('-');
    if (first === 'US' || first === 'CA') return asCountry(first);
    return /^(EU|EUR|AP|OC)$/.test(first) ? asCountry(second) : undefined;
}

export const POD_STATUS: Readonly<Record<RunPodPodStatus, ServerStatus>> = {
    PROVISIONING: 'pending',
    STARTING: 'pending',
    RUNNING: 'running',
    EXITED: 'stopped',
    ERROR: 'error',
    TERMINATED: 'terminated',
};

/** Pods bill per second while they run (docs.runpod.io/pods/pricing, 2026-10-02); a stopped pod bills only its volume. */
export const RUNPOD_BILLING: Billing = Object.freeze({ incrementSeconds: 1, minimumSeconds: 0 });

const IN_STOCK = new Set(['LOW', 'MEDIUM', 'HIGH']);

/**
 * The canonical model name, except for a MIG slice ("NVIDIA RTX PRO 6000 ...
 * MIG 1g.24gb"): a fraction of a card, named card + profile ("RTX PRO 6000
 * MIG 1g.24gb") so that asking for the card never rents a slice of it. Read from
 * the GPU type id, which offers and pods both carry.
 */
export function runPodGpuName(id: string): string {
    const mig = /^(.*?)\s*\bMIG\s+(\S+)/i.exec(id);
    return mig ? `${gpuName(mig[1])} MIG ${mig[2]}` : gpuName(id);
}

/** An offer's id, of a GPU type and how many of it: the type's own for one, `2x NVIDIA RTX A5000` for more, so that an id rents what its offer does. */
export function gpuOfferId(type: string, count: number): string {
    return count === 1 ? type : `${count}x ${type}`;
}

/** A GPU offer's id read back (no GPU type's own begins with a count). */
export function parseGpuOfferId(id: string): { type: string, count: number } {
    const m = /^(\d+)x (.+)$/.exec(id);
    return m ? { type: m[2], count: Number(m[1]) } : { type: id, count: 1 };
}

/**
 * A GPU type as an offer of `count` GPUs on `cloud`; null when that cloud does
 * not sell it (the catalog's own flag: a price alone is not), or has no price for it.
 */
export function toOffer(g: RunPodGpuType, count: number, cloud: RunPodCloud): Offer<RunPodTypes, RunPodGpuType> | null {
    if (!(cloud === 'COMMUNITY' ? g.community : g.secure)) return null;
    const price = cloud === 'COMMUNITY' ? g.price?.community : g.price?.secure;
    if (!(Number(price) > 0)) return null;
    const cuda = newestCuda((g.cudaVersions ?? []).filter((c) => c.available).map((c) => c.version));
    return {
        provider: RUNPOD_ID,
        id: gpuOfferId(g.id, count),
        gpu: runPodGpuName(g.id),
        vendor: g.manufacturer === 'AMD' ? 'amd' : 'nvidia',
        gpuCount: count,
        // Per GPU, as the catalog states it (a MIG slice has its slice's memory).
        vramGb: Number(g.memory ?? canonicalGpu(g.id)?.vramGb ?? 0),
        pricePerHour: Number(price) * count,
        billing: RUNPOD_BILLING,
        ...located((g.dataCenters ?? []).filter((d) => IN_STOCK.has(d.availability)).map((d) => d.id as RunPodRegionName), countryOf),
        ...(cuda ? { cudaVersion: cuda } : {}),
        raw: g,
    };
}

/** A CPU offer's id: the flavor and its vCPU count, `cpu5c:4` (no GPU type id has a colon). */
export function cpuOfferId(flavor: string, vcpuCount: number): string {
    return `${flavor}:${vcpuCount}`;
}

/** A CPU offer's id read back; null for a GPU type's id. */
export function parseCpuOfferId(id: string): { flavor: string, vcpuCount: number } | null {
    const m = /^([^:\s]+):(\d+)$/.exec(id);
    return m ? { flavor: m[1], vcpuCount: Number(m[2]) } : null;
}

/** The vCPU counts a flavor is rented in: the powers of two from its minimum to its maximum. */
export function vcpuCounts(cpu: Pick<RunPodCpuType, 'vcpu'>): number[] {
    const out: number[] = [];
    for (let n = 2; n <= cpu.vcpu.max; n *= 2) if (n >= cpu.vcpu.min) out.push(n);
    return out;
}

/**
 * A CPU flavor at `vcpuCount` vCPUs as an offer (a machine without GPUs),
 * priced per vCPU on the secure cloud; null when it has no price. Its regions
 * are the data centers with stock of it at that count.
 */
export function toCpuOffer(cpu: RunPodCpuType, vcpuCount: number): Offer<RunPodTypes, RunPodCpuOffer> | null {
    if (!(Number(cpu.price?.securePerVcpu) > 0)) return null;
    return {
        provider: RUNPOD_ID,
        id: cpuOfferId(cpu.id, vcpuCount),
        gpu: '',
        vendor: null,
        gpuCount: 0,
        vramGb: 0,
        pricePerHour: Number(cpu.price.securePerVcpu) * vcpuCount,
        billing: RUNPOD_BILLING,
        ...located((cpu.dataCenters ?? []).filter((d) => IN_STOCK.has(d.availability)).map((d) => d.id as RunPodRegionName), countryOf),
        vcpus: vcpuCount,
        memoryGb: Number(cpu.ramGbPerVcpu) * vcpuCount,
        raw: { cpu, vcpuCount },
    };
}

export function toServer(p: RunPodPod): Server<RunPodTypes> {
    const ports = (p.runtime?.ports ?? []).map((x) => ({
        privatePort: x.private,
        ...(x.public != null ? { publicPort: x.public } : {}),
        ...(x.ip ? { ip: x.ip } : {}),
        // As the library writes a protocol, whatever case RunPod lists it in (its spec: any string).
        protocol: String(x.type ?? 'tcp').toLowerCase(),
    }));
    return {
        provider: RUNPOD_ID,
        id: p.id,
        name: p.name,
        status: POD_STATUS[p.status] ?? 'unknown',
        providerStatus: p.status,
        offerId: p.gpu ? gpuOfferId(p.gpu.id, p.gpu.count) : p.cpu ? cpuOfferId(p.cpu.id, p.cpu.vcpuCount) : undefined,
        gpu: p.gpu ? runPodGpuName(p.gpu.id) : undefined,
        gpuCount: p.gpu?.count,
        region: (p.dataCenterId ?? undefined) as RunPodRegionName | undefined,
        ...(countryOf(p.dataCenterId) ? { country: countryOf(p.dataCenterId) } : {}),
        // The host's public address: sshd's direct endpoint, else a mapped tcp port.
        // An http port's ip is RunPod's proxy network, not the host.
        ip: p.ssh?.direct?.host ?? ports.find((x) => x.protocol === 'tcp' && x.ip && x.publicPort != null)?.ip,
        ports,
        // The direct endpoint (full ssh); RunPod's proxy carries an interactive shell only.
        ...(p.ssh?.direct ? { ssh: { host: p.ssh.direct.host, port: p.ssh.direct.port, username: p.ssh.direct.username } } : {}),
        ...(p.mounts?.network?.length ? { mounts: p.mounts.network.map((m) => ({ volumeId: m.volumeId, path: m.path })) } : {}),
        tags: tagsOfEnv(p.env),
        // RunPod states the rate only while the pod runs: a stopped pod's cost reads 0 (it bills only its volume then).
        pricePerHour: p.cost ? p.cost : undefined,
        // Billed from the pod's last start, while it is not stopped.
        billingStartedAt: p.startedAt && !['EXITED', 'TERMINATED'].includes(p.status) ? Date.parse(p.startedAt) || undefined : undefined,
        billing: RUNPOD_BILLING,
        createdAt: p.createdAt ? Date.parse(p.createdAt) || undefined : undefined,
        raw: p,
    };
}

/**
 * A network volume as a volume. RunPod reports no state for one, nor what
 * mounts it: one that is listed can be mounted, by any number of pods in its data center.
 */
export function toVolume(v: RunPodNetworkVolume): Volume<RunPodTypes> {
    return {
        provider: RUNPOD_ID,
        id: v.id,
        name: v.name,
        region: v.dataCenter as RunPodRegionName,
        sizeGb: v.size,
        shared: true,
        status: 'available',
        providerStatus: '',
        mountPath: RUNPOD_MOUNT_PATH,
        raw: v,
    };
}

/** A line of the account's key list as a key: its id is its SHA256 fingerprint. null for a line this parser does not read. */
export function toSSHKey(line: string): SSHKey<RunPodTypes> | null {
    try {
        const fingerprint = sshKeyFingerprint(line);
        return { provider: RUNPOD_ID, id: fingerprint, name: parseSSHPublicKey(line).comment, publicKey: line, fingerprint };
    } catch {
        return null;
    }
}

/** The newest of these 'major.minor' versions, or undefined. */
export function newestCuda(versions: string[]): string | undefined {
    let best: string | undefined;
    for (const v of versions) {
        try {
            if (best === undefined || compareCudaVersions(v, best) > 0) best = cudaVersion(v);
        } catch {
            // A version this reader does not parse is not a version to promise.
        }
    }
    return best;
}

/** `data: {"source":"container","line":"...","ts":"..."}` events -> the lines. */
export function sseLogLines(text: string): string[] {
    const out: string[] = [];
    for (const raw of text.split('\n')) {
        if (!raw.startsWith('data:')) continue;
        try {
            const d = JSON.parse(raw.slice(5).trim());
            if (typeof d.line === 'string') out.push(d.line);
        } catch {
            // A partial event at the window's edge.
        }
    }
    return out;
}

/** The host a load-balancing endpoint answers on: `<id>.api.runpod.ai`. */
export const RUNPOD_SERVERLESS_HOST = 'api.runpod.ai';

/**
 * A GPU type of a serverless pool as an endpoint offer: one GPU per worker, at
 * the pool's flex price (per second while a worker runs); null for a type in
 * no pool, or with no serverless price. Its regions: the data centers with stock.
 */
export function toServerlessGpuOffer(g: RunPodGpuType): Offer<RunPodTypes, RunPodGpuType> | null {
    const price = Number(g.price?.serverless);
    if (!g.pool || !(price > 0)) return null;
    return {
        provider: RUNPOD_ID,
        id: g.id,
        gpu: runPodGpuName(g.id),
        vendor: g.manufacturer === 'AMD' ? 'amd' : 'nvidia',
        gpuCount: 1,
        vramGb: Number(g.memory ?? canonicalGpu(g.id)?.vramGb ?? 0),
        pricePerHour: price,
        billing: RUNPOD_BILLING,
        ...located((g.dataCenters ?? []).filter((d) => IN_STOCK.has(d.availability)).map((d) => d.id as RunPodRegionName), countryOf),
        raw: g,
    };
}

/** A CPU flavor at `vcpuCount` (2 or more) as an endpoint offer, at its serverless price; null when it has none. */
export function toServerlessCpuOffer(cpu: RunPodCpuType, vcpuCount: number): Offer<RunPodTypes, RunPodCpuOffer> | null {
    if (vcpuCount < 2 || !(Number(cpu.price?.serverlessPerVcpu) > 0)) return null;
    const offer = toCpuOffer({ ...cpu, price: { ...cpu.price, securePerVcpu: cpu.price.serverlessPerVcpu } }, vcpuCount);
    return offer && { ...offer, raw: { cpu, vcpuCount } };
}

/** Where an endpoint the library made says which GPU type its workers are of: RunPod itself says only the pool, and the types of it left out. */
export const ENDPOINT_OFFER_ENV = 'ASAP_VPS_OFFER';

/** A serverless endpoint as asap-vps reports it. RunPod gives an endpoint no status: one that exists takes requests. */
export function toEndpoint(e: RunPodEndpoint): Endpoint<RunPodTypes> {
    const urls = e.requestUrls;
    const base = urls && 'base' in urls ? urls.base : `https://${e.type === 'LOAD_BALANCER' ? `${e.id}.${RUNPOD_SERVERLESS_HOST}` : `${RUNPOD_SERVERLESS_HOST}/v2/${e.id}`}`;
    const port = Number(e.env?.PORT ?? /^(\d+)\/http$/.exec(e.ports?.[0] ?? '')?.[1] ?? 80);
    const cpu = e.cpu?.[0];
    const offerId = cpu ? cpuOfferId(cpu.id, cpu.vcpuCount) : e.env?.[ENDPOINT_OFFER_ENV];
    return {
        provider: RUNPOD_ID,
        id: e.id,
        name: e.name,
        url: base.replace(/\/$/, ''),
        status: 'ready',
        providerStatus: e.type ?? 'QUEUE',
        image: e.image ?? '',
        port,
        ...(offerId ? { offerId } : {}),
        ...(e.dataCenterIds?.length === 1 ? { region: e.dataCenterIds[0] as RunPodRegionName } : {}),
        minWorkers: e.workers?.min ?? 0,
        maxWorkers: e.workers?.max ?? 0,
        ...(e.workers?.idleTimeout !== undefined ? { idleTimeoutSeconds: e.workers.idleTimeout } : {}),
        private: true,
        createdAt: Date.parse(e.createdAt) || undefined,
        raw: e,
    };
}
