// The providers the contract suite (src/Providers/contract.spec.ts) runs, each
// against a fake of its platform's REST API. Adding a provider = its class in
// src/Providers/<Platform>, a fake in ./fakes, and one entry here; the contract
// then holds it to the same scenario, for each capability it declares.

import type { REGION_TYPES } from '../constants';
import { DigitalOcean } from '../Providers/DigitalOcean/DigitalOcean';
import { DIGITALOCEAN_ENUMS } from '../Providers/DigitalOcean/mappers';
import { LAMBDA_ENUMS } from '../Providers/LambdaCloud/mappers';
import { RUNPOD_ENUMS } from '../Providers/RunPod/mappers';
import { LambdaCloud } from '../Providers/LambdaCloud/LambdaCloud';
import type { Provider } from '../Providers/registry';
import { RunPod } from '../Providers/RunPod/RunPod';
import { SCALEWAY_ENUMS } from '../Providers/Scaleway/mappers';
import { Scaleway } from '../Providers/Scaleway/Scaleway';
import { VastAI } from '../Providers/VastAI/VastAI';
import { CONTAINER_TAGS_ENV } from '../Core/utils';
import type { ContainerSpec, Offer, RegistryAuth } from '../types';
import { SCALEWAY_REGIONS, SCALEWAY_ZONES } from '../Providers/Scaleway/types';
import type { ScalewayOfferRaw } from '../Providers/Scaleway/types';
import { fakeDigitalOcean } from './fakes/digitalocean';
import { fakeLambda } from './fakes/lambda';
import { fakeRunPod } from './fakes/runpod';
import { FAKE_SCALEWAY_PROJECT, fakeScaleway } from './fakes/scaleway';
import type { ContainerStart, FakeApi } from './fakes/util';
import { FAKE_SNAPSHOTS, fakeVast } from './fakes/vast';

/** The body of the last request `fake` was sent for `method` `path` (a pattern). */
const lastBody = (fake: FakeApi, method: string, path: RegExp) => [...fake.calls].reverse().find((c) => c.method === method && path.test(c.path))?.body;

/** A container's environment without what the library adds to it: the keys that log in, the server's tags. */
const ownEnv = (env: Record<string, string> | undefined) => Object.fromEntries(Object.entries(env ?? {}).filter(([k]) => ![CONTAINER_TAGS_ENV, 'PUBLIC_KEY'].includes(k)));

/**
 * What the contract cannot ask of every provider alike: what its fake holds,
 * and where that fake keeps what it was sent. Nothing here changes a call:
 * the provider is a Provider, as code typed for any of them has it, and every
 * test makes the same calls of each. What each provider's own types take is
 * typing.spec.ts's.
 */
export type ContractSubject = {
    name: string,
    make(o?: { apiKey?: string }): { provider: Provider, fake: FakeApi },
    /**
     * Its cheapest GPU offer in stock, field by field as listOffers gives it
     * (raw aside), each value checked against the fake's catalog record: what
     * the provider makes of its platform's units, prices and places.
     */
    cheapestGpuOffer: Omit<Offer, 'raw'>,
    /** Whom a server's ssh endpoint logs in as. */
    sshUser: string,
    /** A region to try an out-of-stock offer in. */
    anyRegion: string,
    /** Its pick of the library's regions, by its own names for them (its translation table); none where it has no place the library names. */
    regions: Readonly<Partial<Record<REGION_TYPES, string>>>,
    /** The place the platform was last asked to make a volume in (providers with a pick of the library's regions): where a create went, whether or not the platform had room there. */
    volumeAskedIn?: (fake: FakeApi) => string | undefined,
    /** Where the platform is asked for a place of its own a table names, given the zones an offer has stock in (default: that place itself): Scaleway puts a region's resources in a zone of it. */
    placedIn?: (own: string, stock?: readonly string[]) => string,
    /** An id no server has. */
    unknownId: string,
    /** A region other than `region` where a volume of `kind` can be made (providers with volumes): a server in `region` cannot mount it; undefined where the kind is in one region only. */
    elsewhere?: (region: string, kind: 'block' | 'shared') => string | undefined,
    /** For a kind made in one region only (elsewhere gives none): another region to ask for, and how the provider refuses it. */
    oneRegion?: Partial<Record<'block' | 'shared', { other: string, refusal: RegExp }>>,
    /** Where the servers that mount a volume of `kind` go, where the cheapest GPU offer is no place for it (default: that offer, in its first region). */
    volumePlace?: (provider: Provider, kind: 'block' | 'shared') => Promise<{ offer: Offer, region: string } | undefined>,
    /** A volume's name as the platform takes it, where it takes fewer characters than a test name has (default: as it is). */
    volumeName?: (name: string) => string,
    /** The registry login the platform was given with its last server create (container providers): what it will pull with. */
    loginOf?: (fake: FakeApi) => Partial<RegistryAuth> | undefined,
    /** What the server last asked for runs before anything else: a VM's user data, a container's start. */
    startOf: (fake: FakeApi) => string | undefined,
    /** What the platform was told to run with its last server create (container providers), in the library's terms, sshd's port left out. */
    runOf?: (fake: FakeApi) => Omit<ContainerSpec, 'registryAuth'> | undefined,
    /** What the platform was told the container of its last server create starts with (container providers; on a VM, Docker is told by the user data: startOf). */
    toldOf?: (fake: FakeApi) => ContainerStart,
    /** The same of the workers of its last endpoint create (providers with serverless). */
    workersToldOf?: (fake: FakeApi) => ContainerStart,
};

const noSleep = async () => {};

export const CONTRACT_SUBJECTS: ContractSubject[] = [
    {
        name: 'digitalocean',
        // Size gpu-4000adax1-20gb: price_hourly 0.76, in tor1 only, 8 vCPUs, 32768 MB, 500 GB, one nvidia_rtx4000_ada of 20 GiB.
        cheapestGpuOffer: { provider: 'digitalocean', id: 'gpu-4000adax1-20gb', gpu: 'RTX 4000 Ada', vendor: 'nvidia', gpuCount: 1, vramGb: 20, pricePerHour: 0.76,
            billing: { incrementSeconds: 1, minimumSeconds: 60, minimumUsd: 0.01 }, regions: ['tor1'], locations: [{ region: 'tor1', country: 'CA' }], vcpus: 8, memoryGb: 32, diskGb: 500, interruptible: false },
        sshUser: 'root',
        make(o = {}) {
            const fake = fakeDigitalOcean();
            return { fake, provider: new DigitalOcean({ apiKey: o.apiKey ?? 'do-test', fetchImpl: fake.fetchImpl, sleep: noSleep }) };
        },
        anyRegion: 'tor1',
        regions: DIGITALOCEAN_ENUMS.regions,
        volumeAskedIn: (fake) => lastBody(fake, 'POST', /^\/v2\/volumes$/)?.region,
        unknownId: '424242',
        // Network File Storage is in a few regions only (none of them the cheapest GPU's): NYC2 and ATL1 among them.
        elsewhere: (region, kind) => (kind === 'shared' ? (region === 'nyc2' ? 'atl1' : 'nyc2') : region === 'nyc1' ? 'tor1' : 'nyc1'),
        volumePlace: async (p, kind) => {
            if (kind !== 'shared') return undefined;
            const offer = (await p.listOffers({ kind: 'gpu' })).find((o) => (o.regions as readonly string[]).includes('nyc2'));
            return offer && { offer, region: 'nyc2' };
        },
        startOf: (fake) => lastBody(fake, 'POST', /^\/v2\/droplets$/)?.user_data,
    },
    {
        name: 'runpod',
        // NVIDIA RTX A5000 on the secure cloud: 0.27 a GPU, 24 GB, stock in US-TX-3 only (EU-RO-1 has none), CUDA 12.8 free (12.4 not).
        cheapestGpuOffer: { provider: 'runpod', id: 'NVIDIA RTX A5000', gpu: 'RTX A5000', vendor: 'nvidia', gpuCount: 1, vramGb: 24, pricePerHour: 0.27,
            billing: { incrementSeconds: 1, minimumSeconds: 0 }, regions: ['US-TX-3'], locations: [{ region: 'US-TX-3', country: 'US' }], cudaVersion: '12.8' },
        sshUser: 'root',
        make(o = {}) {
            const fake = fakeRunPod();
            return { fake, provider: new RunPod({ apiKey: o.apiKey ?? 'rp-test', fetchImpl: fake.fetchImpl, sleep: noSleep }) };
        },
        anyRegion: 'US-TX-3',
        regions: RUNPOD_ENUMS.regions,
        volumeAskedIn: (fake) => lastBody(fake, 'POST', /^\/v2\/network-volumes$/)?.dataCenter,
        unknownId: 'pod_missing',
        elsewhere: (region) => (region === 'EU-RO-1' ? 'US-TX-3' : 'EU-RO-1'),
        // The pod names a stored login: what RunPod holds under it (RunPod reads the host from the image).
        loginOf: (fake) => {
            const id = lastBody(fake, 'POST', /^\/v2\/pods$/)?.registry;
            const stored = id ? (fake as ReturnType<typeof fakeRunPod>).state.registries.get(id) : undefined;
            return stored ? { username: stored.username, password: stored.password } : undefined;
        },
        startOf: (fake) => lastBody(fake, 'POST', /^\/v2\/pods$/)?.entrypoint?.[2],
        runOf: (fake) => {
            const b = lastBody(fake, 'POST', /^\/v2\/pods$/);
            return b && { image: b.image, env: ownEnv(b.env), command: b.cmd, ports: b.ports.filter((p: string) => p !== '22/tcp') };
        },
        toldOf: (fake) => {
            const b = lastBody(fake, 'POST', /^\/v2\/pods$/);
            return { entrypoint: b.entrypoint, args: b.cmd };
        },
        workersToldOf: (fake) => {
            const b = lastBody(fake, 'POST', /^\/v2\/serverless$/);
            return { entrypoint: b.entrypoint, args: b.cmd };
        },
    },
    {
        name: 'vast',
        // Ask 104: a Tesla T4 with 15360 MB usable (a 16 GB card), dph_total 0.1, in Ohio on machine 14, 4 cores, 16384 MB, 100 GB, CUDA 12.2.
        cheapestGpuOffer: { provider: 'vast', id: '104', gpu: 'T4', vendor: 'nvidia', gpuCount: 1, vramGb: 16, pricePerHour: 0.1, billing: { incrementSeconds: 1, minimumSeconds: 0 },
            regions: ['machine:14', 'Ohio, US'], locations: [{ region: 'machine:14', country: 'US' }, { region: 'Ohio, US', country: 'US' }], interruptible: false, vcpus: 4, memoryGb: 16, diskGb: 100, cudaVersion: '12.2' },
        sshUser: 'root',
        make(o = {}) {
            const fake = fakeVast();
            // Snapshots go to a registry of the account's.
            return { fake, provider: new VastAI({ apiKey: o.apiKey ?? 'vast-test', fetchImpl: fake.fetchImpl, sleep: noSleep, snapshots: FAKE_SNAPSHOTS }) };
        },
        anyRegion: 'Sweden, SE',
        regions: {},
        unknownId: '1',
        // A volume is on one machine; another machine is elsewhere.
        elsewhere: (region) => (region === 'machine:11' ? 'machine:12' : 'machine:11'),
        // Vast names a volume with letters, digits and underscores only.
        volumeName: (name) => name.replace(/-/g, '_'),
        // The rental carries the login as docker login arguments.
        loginOf: (fake) => {
            const m = /^-u (\S+) -p (\S+) (\S+)$/.exec(lastBody(fake, 'PUT', /^\/api\/v0\/asks\/\d+\/$/)?.image_login ?? '');
            return m ? { username: m[1], password: m[2], server: m[3] } : undefined;
        },
        // The start is the entrypoint (onstart), given its script and then the command.
        startOf: (fake) => {
            const b = lastBody(fake, 'PUT', /^\/api\/v0\/asks\/\d+\/$/);
            return b?.onstart ? b.args?.[1] : undefined;
        },
        // Ports ride in the env as "-p" keys.
        runOf: (fake) => {
            const b = lastBody(fake, 'PUT', /^\/api\/v0\/asks\/\d+\/$/);
            if (!b) return undefined;
            const entries = Object.entries((b.env ?? {}) as Record<string, string>);
            const ports = entries.flatMap(([k]) => {
                const p = /^-p (\d+):\d+(\/udp)?$/.exec(k);
                return p && p[1] !== '22' ? [`${p[1]}/${p[2] ? 'udp' : 'tcp'}`] : [];
            });
            return { image: b.image, env: ownEnv(Object.fromEntries(entries.filter(([k]) => !k.startsWith('-p ')))), command: b.onstart ? b.args?.slice(3) : b.args, ports };
        },
        // `docker run --entrypoint <onstart> <image> <args>`.
        toldOf: (fake) => {
            const b = lastBody(fake, 'PUT', /^\/api\/v0\/asks\/\d+\/$/);
            return { entrypoint: b.onstart ? [b.onstart] : undefined, args: b.args };
        },
    },
    {
        name: 'lambda',
        // gpu_1x_a10: 75 cents an hour, 'A10 (24 GB PCIe)', capacity in us-east-1, 30 vCPUs, 200 GiB, 1400 GiB.
        cheapestGpuOffer: { provider: 'lambda', id: 'gpu_1x_a10', gpu: 'A10', vendor: 'nvidia', gpuCount: 1, vramGb: 24, pricePerHour: 0.75,
            billing: { incrementSeconds: 60, minimumSeconds: 0 }, regions: ['us-east-1'], locations: [{ region: 'us-east-1', country: 'US' }], vcpus: 30, memoryGb: 200, diskGb: 1400 },
        sshUser: 'ubuntu',
        make(o = {}) {
            const fake = fakeLambda();
            return { fake, provider: new LambdaCloud({ apiKey: o.apiKey ?? 'lambda-test', fetchImpl: fake.fetchImpl, sleep: noSleep }) };
        },
        anyRegion: 'us-east-1',
        regions: LAMBDA_ENUMS.regions,
        volumeAskedIn: (fake) => lastBody(fake, 'POST', /^\/api\/v1\/filesystems$/)?.region,
        unknownId: 'f'.repeat(32),
        elsewhere: (region) => (region === 'us-west-1' ? 'us-east-1' : 'us-west-1'),
        startOf: (fake) => lastBody(fake, 'POST', /\/instance-operations\/launch$/)?.user_data,
    },
    {
        name: 'scaleway',
        // L4-1-24G: 0.7875 EUR an hour (USD at 1.15), stock in pl-waw-2, 8 vCPUs, 48 GiB, one L4 of 24 GiB.
        cheapestGpuOffer: { provider: 'scaleway', id: 'L4-1-24G', gpu: 'L4', vendor: 'nvidia', gpuCount: 1, vramGb: 24, pricePerHour: 0.7875 * 1.15,
            billing: { incrementSeconds: 60, minimumSeconds: 0 }, regions: ['pl-waw-2'], locations: [{ region: 'pl-waw-2', country: 'PL' }], vcpus: 8, memoryGb: 48 },
        sshUser: 'root',
        make(o = {}) {
            const fake = fakeScaleway();
            return { fake, provider: new Scaleway({ apiKey: o.apiKey ?? 'scw-test', projectId: FAKE_SCALEWAY_PROJECT, accessKey: 'SCWFAKEACCESSKEY0000', fetchImpl: fake.fetchImpl, sleep: noSleep }) };
        },
        // Where the fake's H100 has no stock: the type exists there, and a create is refused for want of it.
        anyRegion: 'fr-par-2',
        regions: SCALEWAY_ENUMS.regions,
        // A region stands for a zone of it: the offer's first there with stock, else the first (this provider reads every zone).
        placedIn: (own, stock = []) => ((SCALEWAY_REGIONS as readonly string[]).includes(own)
            ? SCALEWAY_ZONES.filter((z) => z.startsWith(`${own}-`)).find((z) => stock.includes(z)) ?? SCALEWAY_ZONES.find((z) => z.startsWith(`${own}-`))!
            : own),
        // A volume is made in the zone its path names.
        volumeAskedIn: (fake) => /\/zones\/([^/]+)\/volumes$/.exec([...fake.calls].reverse().find((c) => c.method === 'POST' && /^\/block\/v1\/zones\/[^/]+\/volumes$/.test(c.path))?.path ?? '')?.[1],
        // A server id is a UUID, asked of every zone.
        unknownId: '00000000-0000-4000-8000-ffffffffffff',
        // File Storage is in Paris only: no other region to make one in.
        elsewhere: (zone, kind) => (kind === 'shared' ? undefined : zone === 'fr-par-2' ? 'pl-waw-2' : 'fr-par-2'),
        // File Storage is in Paris only.
        oneRegion: { shared: { other: 'nl-ams-1', refusal: /File Storage is in fr-par, not nl-ams/ } },
        // A filesystem: a GPU type that attaches one, in a Paris zone.
        volumePlace: async (p, kind) => {
            if (kind !== 'shared') return undefined;
            const offer = (await p.listOffers({ kind: 'gpu' })).find((o) => ((o.raw as ScalewayOfferRaw).serverType.capabilities?.max_file_systems ?? 0) > 0 && o.regions.some((r) => r.startsWith('fr-par')));
            return offer && { offer, region: offer.regions.find((r) => r.startsWith('fr-par'))! };
        },
        // Set after the create, as the server's cloud-init user data.
        startOf: (fake) => lastBody(fake, 'PATCH', /\/user_data\/cloud-init$/),
        // Scaleway's words for them: `command` replaces the image's ENTRYPOINT, `args` its CMD.
        workersToldOf: (fake) => {
            const b = lastBody(fake, 'POST', /^\/containers\/v1\/regions\/[^/]+\/containers$/);
            return { entrypoint: b.command, args: b.args };
        },
    },
];
