// What each provider's types promise, held by the compiler: ts-jest type-checks
// this file, so a `@ts-expect-error` line whose error goes away (an option a
// platform cannot honor, back in its type) fails the suite, as does a line
// below that stops compiling. Every provider's createServer takes the same
// options; an `image` and a `region` are each provider's pick of the library's
// names; createVolume and createEndpoint take what the platform makes; every
// call that names a record takes the record or its id; every record's `raw` is
// the platform's own; and a query's shared values (its kinds, GPU vendors and
// GPU names) are the library's on every provider: all without a cast.

import type { DigitalOcean } from './DigitalOcean/DigitalOcean';
import type { DigitalOceanNfsShare, DigitalOceanRegionName, DigitalOceanTypes, DigitalOceanVolumeData } from './DigitalOcean/types';
import type { LambdaCloud } from './LambdaCloud/LambdaCloud';
import type { LambdaRegionName, LambdaTypes } from './LambdaCloud/types';
import type { Provider, ProviderId, ProviderOf } from './registry';
import type { RunPod } from './RunPod/RunPod';
import type { RunPodRegionName, RunPodTypes } from './RunPod/types';
import type { Scaleway } from './Scaleway/Scaleway';
import type { ScalewayBlockVolume, ScalewayCountry, ScalewayFileSystem, ScalewayRegion, ScalewayRegionName, ScalewayTypes, ScalewayZone } from './Scaleway/types';
import type { VastRegionName, VastTypes } from './VastAI/types';
import type { DIGITALOCEAN_DATACENTERS } from './DigitalOcean/places';
import type { LAMBDA_REGIONS } from './LambdaCloud/places';
import type { RUNPOD_DATA_CENTERS } from './RunPod/places';
import type { VastAI } from './VastAI/VastAI';
import { supports } from '../capabilities';
import type { CapabilityDescriptor, TypesOf } from '../capabilities';
import { COMPUTE_KINDS, COUNTRY_TYPES, CUDA_TYPES, MACHINE_TYPES, REGION_COUNTRIES, REGION_TYPES } from '../constants';
import { ServerProvisioner } from '../Core/ServerProvisioner';
import type { GpuName } from '../Core/utils';
import type {
    ComputeKind, CreateEndpointOptions, CreateServerOptions, CreateVolumeOptions, Endpoint, ImageSpec, Offer, OfferQuery, PlatformTypes, RegionChoice, Server, ServerImage,
    ServerListOptions, SSHKey, Volume,
} from '../types';

/** Every provider's class, as a union: a check on it is made of each. */
type Each = { [K in ProviderId]: ProviderOf<K> }[ProviderId];
type ServerOptions<P extends { createServer(o: never): unknown }> = Parameters<P['createServer']>[0];
type VolumeOptions<P extends { createVolume(o: never): unknown }> = Parameters<P['createVolume']>[0];
/** Whether A and B are the same type (not just assignable either way). */
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
/** Whether a call that takes `Q` takes all the library's `Shared` does: what it takes besides is its own. */
type Takes<Q, Shared> = Shared extends NonNullable<Q> ? true : false;
/**
 * Whether a provider takes at least the library's query wherever it takes one:
 * listOffers, listServers, and listEndpointOffers where it has serverless. A
 * union is read provider by provider: one that takes less makes it `boolean`.
 */
type TakesSharedQueries<P> = P extends { listOffers(q?: infer Q): unknown, listServers(o?: infer S): unknown }
    ? [Takes<Q, OfferQuery>, Takes<S, ServerListOptions>, P extends { listEndpointOffers(q?: infer E): unknown } ? Takes<E, OfferQuery> : true] extends [true, true, true] ? true : false
    : false;
/** A member of one of the library's enums, or the string it stands for. */
type Named<E extends string> = E | `${E}`;
/** What an editor offers of a type that takes any string: its members that are names. */
type Offered<U> = U extends string ? (string extends U ? never : U) : never;
/**
 * Whether every region of the library's that a platform has is in a country it
 * says it has places in (REGION_COUNTRIES). A union is read platform by
 * platform: one whose region is elsewhere makes it `boolean`.
 */
/** The library's names, of regions a platform has not, that its own names would take: none, for every platform. */
type Leaks<T> = T extends PlatformTypes ? Extract<Named<Exclude<REGION_TYPES, T['region']>>, T['regionName']> : never;
type RegionsAreInItsCountries<T> = T extends PlatformTypes ? ([T['region']] extends [never] ? true : (typeof REGION_COUNTRIES)[T['region']] extends T['country'] ? true : false) : false;

/** Takes what the type takes: a literal that does not fit is a compile error here. */
const accepts = <T>(_: T): void => undefined;
const isTrue = <T extends true>(): void => undefined;

const base = { name: 'n', offer: 'o' };

describe('types: each provider offers what its platform honors', () => {
    it('createServer: the same options on every provider; what one platform alone has is in its providerOptions, typed', () => {
        const all = {
            ...base, sshKeys: ['k'], userData: '#!/bin/sh\necho hi', diskGb: 40, tags: ['t'], mounts: [{ volume: 'v', path: '/models' }],
            container: {
                image: 'ghcr.io/acme/app:1', entrypoint: ['python'], command: ['serve'], env: { A: 'b' }, ports: ['8888/http'], registryAuth: { username: 'u', password: 'p' },
                minCudaVersion: '12.8',
            },
        };
        accepts<ServerOptions<DigitalOcean>>(all);
        accepts<ServerOptions<RunPod>>(all);
        accepts<ServerOptions<VastAI>>(all);
        accepts<ServerOptions<LambdaCloud>>(all);
        accepts<ServerOptions<Scaleway>>(all);
        // Not one of them is missing from a provider's type, and none has an option of its own beside them.
        type Missing<P> = P extends { createServer(o: infer O): unknown } ? Exclude<keyof CreateServerOptions, keyof O> : never;
        type Own<P> = P extends { createServer(o: infer O): unknown } ? Exclude<keyof O, keyof CreateServerOptions> : never;
        isTrue<Equal<[Missing<Each>, Own<Each>], [never, never]>>();
        // A name and an offer are enough, but where the platform cannot do without another.
        accepts<ServerOptions<DigitalOcean>>(base);
        accepts<ServerOptions<RunPod>>(base);
        accepts<ServerOptions<VastAI>>(base);
        accepts<ServerOptions<Scaleway>>(base);
        // @ts-expect-error Lambda's launch takes an SSH key
        accepts<ServerOptions<LambdaCloud>>(base);
        // @ts-expect-error how a container runs is said in `container`
        accepts<ServerOptions<RunPod>>({ ...base, env: { A: 'b' } });
        // @ts-expect-error how many GPUs is the offer's to say
        accepts<ServerOptions<RunPod>>({ ...base, gpuCount: 2 });

        accepts<ServerOptions<DigitalOcean>>({ ...base, providerOptions: { monitoring: true, a_field_of_tomorrow: 1 } });
        // @ts-expect-error a flag of the platform's own request, typed
        accepts<ServerOptions<DigitalOcean>>({ ...base, providerOptions: { monitoring: 'yes' } });
    });

    it('image: the library\'s names, as enum members or as their values, the ones the platform has; its own name for one is an { id }', () => {
        const spec = { os: MACHINE_TYPES.UBUNTU_24, cuda: CUDA_TYPES.CUDA_12_8 } as const;
        const lambda = { ...base, sshKeys: ['k'] };
        accepts<ServerOptions<RunPod>>({ ...base, image: spec });
        accepts<ServerOptions<VastAI>>({ ...base, image: MACHINE_TYPES.UBUNTU_20 });
        accepts<ServerOptions<DigitalOcean>>({ ...base, image: { os: 'ubuntu24', cuda: '12.8' } });
        accepts<ServerOptions<Scaleway>>({ ...base, image: { os: 'ubuntu22' }, container: { image: spec } });
        accepts<ServerOptions<LambdaCloud>>({ ...lambda, image: 'ubuntu22', container: { image: MACHINE_TYPES.UBUNTU_26 } });
        accepts<CreateServerOptions>({ ...base, image: spec });
        accepts<Parameters<RunPod['createEndpoint']>[0]>({ name: 'e', container: { image: spec } });
        // An image of the account's, as its record or its id; the platform's own name for one.
        const own = (image: ServerImage<DigitalOceanTypes>) => [accepts<ServerOptions<DigitalOcean>>({ ...base, image }), accepts<ServerOptions<DigitalOcean>>({ ...base, image: { id: image.id } })];
        expect(typeof own).toBe('function');
        accepts<ServerOptions<LambdaCloud>>({ ...lambda, image: { id: 'lambda-stack-24-04' } });

        // @ts-expect-error a platform's own name is not one of the library's: { id: 'lambda-stack-24-04' }
        accepts<ServerOptions<LambdaCloud>>({ ...lambda, image: 'lambda-stack-24-04' });
        // @ts-expect-error nor is a registry's: container: { image: 'ghcr.io/acme/app:1' }
        accepts<ServerOptions<RunPod>>({ ...base, image: 'ghcr.io/acme/app:1' });
        // @ts-expect-error DigitalOcean has no Ubuntu 20.04 any more
        accepts<ServerOptions<DigitalOcean>>({ ...base, image: MACHINE_TYPES.UBUNTU_20 });
        // @ts-expect-error its NVIDIA images are Ubuntu 24.04
        accepts<ServerOptions<DigitalOcean>>({ ...base, image: { os: 'ubuntu22', cuda: '12.8' } });
        // @ts-expect-error Scaleway has no GPU OS image of Ubuntu 20.04, though it has a plain one
        accepts<ServerOptions<Scaleway>>({ ...base, image: { os: 'ubuntu20', cuda: '12.8' } });
        accepts<ServerOptions<Scaleway>>({ ...base, image: { os: 'ubuntu20' } });
        // @ts-expect-error there is no CUDA 12.7
        accepts<ImageSpec>({ os: 'ubuntu24', cuda: '12.7' });
        // @ts-expect-error not an Ubuntu the library names
        accepts<ImageSpec>({ os: 'ubuntu25' });
        // @ts-expect-error a spec names its Ubuntu
        accepts<ImageSpec>({ cuda: '12.8' });
        // @ts-expect-error cuda is a version, not a flag
        accepts<ServerOptions<RunPod>>({ ...base, image: { os: 'ubuntu24', cuda: true } });
    });

    it('container: one shape on every platform, its login inside it', () => {
        // @ts-expect-error a container names its image
        accepts<ServerOptions<DigitalOcean>>({ ...base, container: { env: { A: 'b' } } });
        // @ts-expect-error an env value is a string
        accepts<ServerOptions<Scaleway>>({ ...base, container: { image: 'x', env: { A: 1 } } });
        // @ts-expect-error a command is its words, not one string
        accepts<ServerOptions<LambdaCloud>>({ ...base, sshKeys: ['k'], container: { image: 'x', command: 'serve --port 8000' } });
        // @ts-expect-error and so is an entrypoint
        accepts<ServerOptions<VastAI>>({ ...base, container: { image: 'x', entrypoint: '/start.sh' } });
    });

    it('createEndpoint: only where the platform has serverless, with what it honors, its own fields typed', () => {
        type Create<P> = P extends { createEndpoint(o: infer O): unknown } ? O : never;
        const login = { image: 'ghcr.io/acme/app:1', registryAuth: { username: 'u', password: 'p' } };
        accepts<Create<RunPod>>({ name: 'e', container: { image: 'traefik/whoami' }, port: 80, offer: 'cpu3c:2', providerOptions: { flashboot: 'FLASHBOOT' } });
        accepts<Create<RunPod>>({ name: 'e', container: { ...login, minCudaVersion: '12.8' }, idleTimeoutSeconds: 60 });
        accepts<Create<Scaleway>>({ name: 'e', container: { image: 'traefik/whoami', env: { A: 'b' }, entrypoint: ['/whoami'], command: ['serve'] }, port: 80, minWorkers: 0, maxWorkers: 3 });
        accepts<Create<RunPod>>({ name: 'e', container: { image: 'traefik/whoami', entrypoint: ['/whoami'], command: ['--port', '80'] } });
        // Code typed for any provider is offered all of it, and refused at run time what the platform cannot honor.
        accepts<CreateEndpointOptions>({ name: 'e', container: { ...login, minCudaVersion: '12.8' }, idleTimeoutSeconds: 60 });
        // @ts-expect-error Scaleway pulls a public image, or one of the Project's own registry: no login
        accepts<Create<Scaleway>>({ name: 'e', container: { image: 'x', registryAuth: { username: 'u', password: 'p' } } });
        // @ts-expect-error its workers have no GPU to have CUDA on
        accepts<Create<Scaleway>>({ name: 'e', container: { image: 'x', minCudaVersion: '12.8' } });
        // @ts-expect-error it stops an idle worker after 15 minutes, always
        accepts<Create<Scaleway>>({ name: 'e', container: { image: 'x' }, idleTimeoutSeconds: 60 });
        // @ts-expect-error RunPod names its FlashBoot modes
        accepts<Create<RunPod>>({ name: 'e', container: { image: 'traefik/whoami' }, providerOptions: { flashboot: 'ON' } });
        // @ts-expect-error an endpoint serves one port: `port`, not the container's `ports`
        accepts<Create<RunPod>>({ name: 'e', container: { image: 'traefik/whoami', ports: ['80/http'] } });
        isTrue<Create<DigitalOcean> extends never ? true : false>();
        isTrue<Create<LambdaCloud> extends never ? true : false>();
        isTrue<Create<VastAI> extends never ? true : false>();
    });

    it('volumeAttach: a provider says of each kind of volume whether it can be attached, and code typed for any provider asks of the one it has', () => {
        isTrue<Equal<DigitalOcean['capabilities']['volumeAttach'], { readonly block: true, readonly shared: false }>>();
        isTrue<Equal<Scaleway['capabilities']['volumeAttach'], { readonly block: true, readonly shared: true }>>();
        accepts<CapabilityDescriptor>({ volumeAttach: { block: true, shared: false } });
        // @ts-expect-error that it attaches volumes does not say which
        accepts<CapabilityDescriptor>({ volumeAttach: {} });
        // @ts-expect-error nor does one kind say anything of the other
        accepts<CapabilityDescriptor>({ volumeAttach: { block: true } });
        const attachable = (p: Provider, v: Volume) => supports(p, 'volumeAttach') && p.capabilities.volumeAttach[v.shared ? 'shared' : 'block'];
        isTrue<Equal<ReturnType<typeof attachable>, boolean>>();
    });

    it('a call that names a record takes the record or its id, and no other platform\'s', () => {
        const p = {} as RunPod;
        const calls = [
            (s: Server<RunPodTypes>) => [p.getServer(s), p.getServer(s.id), p.stopServer(s), p.startServer(s.id), p.getServerLogs(s), p.waitUntilRunning(s), p.deleteServer(s)],
            (offer: Offer<RunPodTypes>, key: SSHKey<RunPodTypes>, volume: Volume<RunPodTypes>) => p.createServer({ name: 'n', offer, sshKeys: [key, 'laptop'], mounts: [{ volume }, { volume: volume.id }] }),
            (e: Endpoint<RunPodTypes>) => [p.requestEndpoint(e, '/'), p.requestEndpoint(e.id, '/'), p.deleteEndpoint(e)],
            // @ts-expect-error a Vast instance is none of RunPod's
            (s: Server<VastTypes>) => p.getServer(s),
            // @ts-expect-error nor is an offer of its
            (offer: Offer<VastTypes>) => p.createServer({ name: 'n', offer }),
            // @ts-expect-error a serverless offer is not one an Instance is rented by
            (offer: Awaited<ReturnType<Scaleway['listEndpointOffers']>>[number]) => ({} as Scaleway).createServer({ name: 'n', offer }),
        ];
        expect(calls.map((f) => typeof f)).toEqual(Array(6).fill('function'));
    });

    it('images: each platform\'s own record, Vast\'s a snapshot in a registry of yours', () => {
        isTrue<Equal<Awaited<ReturnType<VastAI['createImage']>>, ServerImage<VastTypes>>>();
        isTrue<Equal<Awaited<ReturnType<VastAI['listImages']>>, ServerImage<VastTypes>[]>>();
        // Where snapshots go is the provider's to know: a repository and a login that can push.
        type Params = ConstructorParameters<typeof VastAI>[0];
        accepts<Params>({ apiKey: 'k', snapshots: { server: 'ghcr.io', repository: 'acme/snaps', username: 'u', password: 'p' } });
        // @ts-expect-error the repository is part of where snapshots go
        accepts<Params>({ apiKey: 'k', snapshots: { server: 'ghcr.io', username: 'u', password: 'p' } });
    });

    it('importImage: only where the platform imports a file, its own fields typed', () => {
        type Import<P> = P extends { importImage(o: infer O): unknown } ? O : never;
        accepts<Import<DigitalOcean>>({ name: 'n', url: 'https://x/disk.qcow2', region: 'tor1', providerOptions: { distribution: 'Ubuntu' } });
        // @ts-expect-error DigitalOcean names its distributions
        accepts<Import<DigitalOcean>>({ name: 'n', url: 'https://x/disk.qcow2', region: 'tor1', providerOptions: { distribution: 'Ubuntoo' } });
        isTrue<Import<RunPod> extends never ? true : false>();
        isTrue<Import<LambdaCloud> extends never ? true : false>();
        isTrue<Import<VastAI> extends never ? true : false>();
    });

    it('mounts: a volume, or its id, at its own path or the one asked for, on every provider', () => {
        const mounts = [{ volume: 'vol_1', path: '/models' }, { volume: 'vol_2' }];
        accepts<ServerOptions<RunPod>>({ ...base, mounts });
        accepts<ServerOptions<LambdaCloud>>({ ...base, sshKeys: ['k'], mounts });
        accepts<ServerOptions<DigitalOcean>>({ ...base, mounts });
        accepts<ServerOptions<Scaleway>>({ ...base, mounts });
        accepts<ServerOptions<VastAI>>({ ...base, mounts });
        // @ts-expect-error a mount's path is a path
        accepts<ServerOptions<VastAI>>({ ...base, mounts: [{ volume: '54535314', path: 5 }] });
        // @ts-expect-error a mount names its volume
        accepts<ServerOptions<RunPod>>({ ...base, mounts: [{ path: '/models' }] });
    });

    it('createVolume: the kinds the platform makes, sized where it sizes them, its own fields typed', () => {
        accepts<VolumeOptions<RunPod>>({ name: 'v', region: 'US-TX-3', sizeGb: 50 });
        accepts<VolumeOptions<DigitalOcean>>({ name: 'v', region: 'tor1', sizeGb: 50, providerOptions: { filesystem_type: 'xfs' } });
        // Where a platform makes both kinds, `shared` picks, and the kind's own request fields come with it.
        accepts<VolumeOptions<DigitalOcean>>({ name: 'v', region: 'atl1', sizeGb: 50, shared: true, providerOptions: { performance_tier: 'standard' } });
        accepts<VolumeOptions<Scaleway>>({ name: 'v', region: 'fr-par', sizeGb: 25, shared: true, providerOptions: { tags: ['team-a'] } });
        accepts<VolumeOptions<Scaleway>>({ name: 'v', region: 'fr-par-2', sizeGb: 50 });
        // Where it makes one, that one may be named: the same call then asks for the same thing anywhere it is made.
        accepts<VolumeOptions<RunPod>>({ name: 'v', region: 'US-TX-3', sizeGb: 50, shared: true });
        accepts<VolumeOptions<VastAI>>({ name: 'weights', region: 'machine:18060', sizeGb: 20, shared: false });
        // A filesystem that grows as it fills holds any size: it takes one, and needs none.
        accepts<VolumeOptions<LambdaCloud>>({ name: 'v', region: 'us-east-1' });
        accepts<VolumeOptions<LambdaCloud>>({ name: 'v', region: 'us-east-1', sizeGb: 50, shared: true });
        accepts<CreateVolumeOptions>({ name: 'v', region: 'anywhere', sizeGb: 50, shared: true });

        // @ts-expect-error a network volume is sized when it is made
        accepts<VolumeOptions<RunPod>>({ name: 'v', region: 'US-TX-3' });
        // @ts-expect-error a Vast volume is too
        accepts<VolumeOptions<VastAI>>({ name: 'weights', region: 'machine:18060' });
        // @ts-expect-error RunPod makes no block device
        accepts<VolumeOptions<RunPod>>({ name: 'v', region: 'US-TX-3', sizeGb: 50, shared: false });
        // @ts-expect-error nor Lambda
        accepts<VolumeOptions<LambdaCloud>>({ name: 'v', region: 'us-east-1', shared: false });
        // @ts-expect-error Vast makes no volume many servers mount
        accepts<VolumeOptions<VastAI>>({ name: 'weights', region: 'machine:18060', sizeGb: 20, shared: true });
        // @ts-expect-error providerOptions are the platform's own request fields, typed
        accepts<VolumeOptions<DigitalOcean>>({ name: 'v', region: 'tor1', sizeGb: 50, providerOptions: { filesystem_type: 'zfs' } });
        // @ts-expect-error a filesystem's tags are strings
        accepts<VolumeOptions<Scaleway>>({ name: 'v', region: 'fr-par', sizeGb: 25, shared: true, providerOptions: { tags: [1] } });
        // @ts-expect-error an NFS share's tiers are 'standard' and 'high'
        accepts<VolumeOptions<DigitalOcean>>({ name: 'v', region: 'atl1', sizeGb: 50, shared: true, providerOptions: { performance_tier: 'ultra' } });
    });

    it('records: each is the platform\'s (`provider`), its `raw` the platform\'s own, a place its own name for it, an id a string', () => {
        isTrue<Equal<Awaited<ReturnType<RunPod['createVolume']>>, Volume<RunPodTypes>>>();
        isTrue<Equal<Awaited<ReturnType<LambdaCloud['getVolume']>>, Volume<LambdaTypes> | null>>();
        isTrue<Equal<Awaited<ReturnType<VastAI['getServer']>>, Server<VastTypes> | null>>();
        isTrue<Equal<Awaited<ReturnType<DigitalOcean['listVolumes']>>, Volume<DigitalOceanTypes>[]>>();
        isTrue<Equal<Volume<DigitalOceanTypes>['raw'], DigitalOceanVolumeData | DigitalOceanNfsShare>>();
        isTrue<Equal<[Server<RunPodTypes>['provider'], Server<RunPodTypes>['region']], ['runpod', RunPodRegionName | undefined]>>();
        isTrue<Equal<[Server['id'], SSHKey<DigitalOceanTypes>['id'], Volume['mountPath'], Server['tags']], [string, string, string, string[]]>>();
        // Where a platform makes both kinds, the kind asked for is the record's: inferred at the call.
        const p = {} as DigitalOcean;
        const share = () => p.createVolume({ name: 'v', region: 'atl1', sizeGb: 50, shared: true });
        const block = () => p.createVolume({ name: 'v', region: 'tor1', sizeGb: 50 });
        isTrue<Equal<Awaited<ReturnType<typeof share>>, Volume<DigitalOceanTypes, DigitalOceanNfsShare>>>();
        isTrue<Equal<Awaited<ReturnType<typeof block>>, Volume<DigitalOceanTypes, DigitalOceanVolumeData>>>();
        const scw = {} as Scaleway;
        const disk = () => scw.createVolume({ name: 'v', region: 'fr-par-2', sizeGb: 50 });
        const files = () => scw.createVolume({ name: 'v', region: 'fr-par', sizeGb: 25, shared: true });
        isTrue<Equal<Awaited<ReturnType<typeof disk>>['raw'], ScalewayBlockVolume>>();
        isTrue<Equal<Awaited<ReturnType<typeof files>>['raw'], ScalewayFileSystem>>();
    });

    it('queries: the library\'s kinds, vendors and GPU names on every provider; a provider may take more of its own, never fewer', () => {
        type Query<P> = P extends { listOffers(q?: infer Q): unknown } ? NonNullable<Q> : never;
        type Listing<P> = P extends { listServers(o?: infer S): unknown } ? NonNullable<S> : never;
        // The kinds are one list, which the type is made from: a kind added to it is a kind everywhere.
        isTrue<Equal<ComputeKind, (typeof COMPUTE_KINDS)[number]>>();
        isTrue<Equal<ComputeKind, 'gpu' | 'cpu' | 'any'>>();
        expect([...COMPUTE_KINDS]).toEqual(['gpu', 'cpu', 'any']);
        // Every provider registered takes them, and the rest of the library's query, in each call that takes one.
        isTrue<TakesSharedQueries<Each>>();
        for (const kind of COMPUTE_KINDS) {
            accepts<Query<DigitalOcean>>({ kind });
            accepts<Query<RunPod>>({ kind });
            accepts<Query<VastAI>>({ kind });
            accepts<Query<LambdaCloud>>({ kind });
            accepts<Query<Scaleway>>({ kind });
            accepts<Listing<Each>>({ kind });
            accepts<Parameters<RunPod['listEndpointOffers']>[0]>({ kind });
            accepts<Parameters<Scaleway['listEndpointOffers']>[0]>({ kind });
        }
        // @ts-expect-error a platform's own word for a machine is not a kind
        accepts<Query<DigitalOcean>>({ kind: 'droplet' });
        // @ts-expect-error a kind is spelled as COMPUTE_KINDS spells it
        accepts<Listing<RunPod>>({ kind: 'GPU' });
        // @ts-expect-error a serverless query's kinds are the same three
        accepts<Parameters<Scaleway['listEndpointOffers']>[0]>({ kind: 'container' });
        // @ts-expect-error the vendors are the library's two
        accepts<Query<VastAI>>({ vendor: 'intel' });
        // A GPU model goes by the library's name for it, which the type knows; one it has no name for, by the provider's own.
        accepts<Query<Scaleway>>({ gpus: ['L4', 'H100', 'RTX 4000 Ada'] });
        accepts<Query<VastAI>>({ gpus: ['Q RTX 8000'] });
        isTrue<Equal<NonNullable<Query<Each>['gpus']>[number], GpuName | (string & {})>>();
        isTrue<'L40S' | 'RTX 5090' | 'MI300X' extends GpuName ? true : false>();
        isTrue<Equal<'l40s' extends GpuName ? true : false, false>>();
        // @ts-expect-error a model is named, not numbered
        accepts<Query<LambdaCloud>>({ gpus: [4090] });
        // What a provider takes besides is its own to add: a kind of its own next to the library's is still a provider's query...
        type Wider = { listOffers(q?: Omit<OfferQuery, 'kind'> & { kind?: ComputeKind | 'spot' }): unknown, listServers(o?: ServerListOptions): unknown };
        isTrue<TakesSharedQueries<Wider>>();
        // ...and one that takes fewer kinds than the library has is not, alone or among the others.
        type Narrower = { listOffers(q?: OfferQuery): unknown, listServers(o?: { kind?: 'gpu' }): unknown };
        // @ts-expect-error it lists no servers by 'cpu' or 'any'
        isTrue<TakesSharedQueries<Narrower>>();
        // @ts-expect-error one provider that takes fewer is found among those that take all
        isTrue<TakesSharedQueries<Each | Narrower>>();
        // @ts-expect-error and so is one whose serverless query alone takes fewer
        isTrue<TakesSharedQueries<Wider & { listEndpointOffers(q?: { kind?: 'cpu' }): unknown }>>();
    });

    it('region: each provider takes its pick of the library\'s places and its own names for them, and nothing else', () => {
        // Its pick is its reference data's: each open place's region and each area's (places.ts), as members or as their values.
        isTrue<Equal<`${DigitalOceanTypes['region']}`,
            'us_new_york' | 'us_new_york_1' | 'us_new_york_2' | 'us_new_york_3' | 'us_san_francisco' | 'us_san_francisco_2' | 'us_san_francisco_3' | 'netherlands_amsterdam'
            | 'netherlands_amsterdam_3' | 'singapore' | 'singapore_1' | 'uk_london' | 'uk_london_1' | 'germany_frankfurt' | 'germany_frankfurt_1' | 'canada_toronto'
            | 'canada_toronto_1' | 'india_bangalore' | 'india_bangalore_1' | 'australia_sydney' | 'australia_sydney_1' | 'us_atlanta' | 'us_atlanta_1' | 'us_richmond'
            | 'us_richmond_1' | 'us_kansas_city' | 'us_kansas_city_1' | 'us_memphis' | 'us_memphis_1'>>();
        isTrue<Equal<`${ScalewayTypes['region']}`,
            'france_paris' | 'france_paris_1' | 'france_paris_2' | 'france_paris_3' | 'netherlands_amsterdam' | 'netherlands_amsterdam_1' | 'netherlands_amsterdam_2'
            | 'netherlands_amsterdam_3' | 'poland_warsaw' | 'poland_warsaw_1' | 'poland_warsaw_2' | 'poland_warsaw_3' | 'italy_milan' | 'italy_milan_1'>>();
        isTrue<REGION_TYPES.US_TEXAS_3 | REGION_TYPES.CANADA_MONTREAL_4 | REGION_TYPES.ICELAND_5 | REGION_TYPES.US_WASHINGTON extends RunPodTypes['region'] ? true : false>();
        isTrue<REGION_TYPES.US_WASHINGTON_DC_3 | REGION_TYPES.US_NORTH_TEXAS_2 | REGION_TYPES.JAPAN_TOKYO | REGION_TYPES.ISRAEL_1 extends LambdaTypes['region'] ? true : false>();
        isTrue<Equal<VastTypes['region'], never>>();
        // A legacy datacenter is a place of DigitalOcean's, but none of the library's regions.
        isTrue<Equal<'sfo1' | 'ams2' extends DigitalOceanRegionName ? true : false, true>>();
        isTrue<Equal<Extract<`${DigitalOceanTypes['region']}`, `${string}_1` & `us_san_francisco${string}`>, never>>();
        // A `region` takes the pick and the platform's own names for its places, the lists its data has: nothing else.
        isTrue<Equal<RegionChoice<DigitalOceanTypes>, Named<DigitalOceanTypes['region']> | DigitalOceanRegionName>>();
        isTrue<Equal<RegionChoice<ScalewayTypes>, Named<ScalewayTypes['region']> | ScalewayZone | ScalewayRegion>>();
        isTrue<Equal<RegionChoice<RunPodTypes>, Named<RunPodTypes['region']> | RunPodRegionName>>();
        isTrue<Equal<RegionChoice<LambdaTypes>, Named<LambdaTypes['region']> | LambdaRegionName>>();
        isTrue<Equal<RegionChoice<VastTypes>, VastRegionName>>();
        isTrue<Equal<DigitalOceanRegionName, (typeof DIGITALOCEAN_DATACENTERS)[number]['slug']>>();
        isTrue<Equal<RunPodRegionName, (typeof RUNPOD_DATA_CENTERS)[number]['id']>>();
        isTrue<Equal<LambdaRegionName, (typeof LAMBDA_REGIONS)[number]['name']>>();
        // No name of the library's is a platform's own: a region it has not cannot pass for one of its places.
        isTrue<Equal<Leaks<TypesOf<Each>>, never>>();
        // @ts-expect-error a platform whose own names were any string would let them all pass
        isTrue<Equal<Leaks<Omit<RunPodTypes, 'regionName'> & { regionName: string }>, never>>();
        // Code typed for any provider takes every one of the library's, and any string: a platform refuses at run time one it has not.
        isTrue<Equal<Offered<RegionChoice>, Named<REGION_TYPES>>>();
        isTrue<Equal<PlatformTypes['region'], REGION_TYPES>>();
        accepts<RegionChoice>(String(base.offer));
        // Every call that takes a place takes it so.
        isTrue<Equal<Exclude<ServerOptions<DigitalOcean>['region'], undefined>, RegionChoice<DigitalOceanTypes>>>();
        isTrue<Equal<VolumeOptions<Scaleway>['region'], RegionChoice<ScalewayTypes>>>();
        isTrue<Equal<Parameters<DigitalOcean['importImage']>[0]['region'], RegionChoice<DigitalOceanTypes>>>();
        isTrue<Equal<Parameters<Scaleway['copyImage']>[1], Array<RegionChoice<ScalewayTypes>>>>();
        isTrue<Equal<Exclude<Parameters<Scaleway['createEndpoint']>[0]['region'], undefined>, RegionChoice<ScalewayTypes>>>();
        isTrue<Equal<Exclude<Parameters<RunPod['createEndpoint']>[0]['region'], undefined>, RegionChoice<RunPodTypes>>>();
        isTrue<Equal<Parameters<VastAI['offersOn']>[0], RegionChoice<VastTypes>>>();
        accepts<ServerOptions<DigitalOcean>>({ ...base, region: REGION_TYPES.CANADA_TORONTO });
        accepts<ServerOptions<DigitalOcean>>({ ...base, region: 'canada_toronto' });
        accepts<ServerOptions<DigitalOcean>>({ ...base, region: 'tor1' });
        // A datacenter of a city the library has no member for, by its own name.
        accepts<ServerOptions<DigitalOcean>>({ ...base, region: 'sgp1' });
        accepts<ServerOptions<RunPod>>({ ...base, region: REGION_TYPES.US_TEXAS_3 });
        accepts<VolumeOptions<LambdaCloud>>({ name: 'v', region: REGION_TYPES.JAPAN_OSAKA });
        accepts<ServerOptions<Scaleway>>({ ...base, region: 'pl-waw-2' });
        accepts<ServerOptions<RunPod>>({ ...base, region: 'US-TX-3' });
        accepts<VolumeOptions<LambdaCloud>>({ name: 'v', region: 'us-east-1' });
        accepts<ServerOptions<VastAI>>({ ...base, region: 'machine:18060' });
        accepts<VolumeOptions<Scaleway>>({ name: 'v', sizeGb: 10, region: REGION_TYPES.FRANCE_PARIS_2 });
        accepts<Parameters<Scaleway['copyImage']>[1]>([REGION_TYPES.NETHERLANDS_AMSTERDAM, 'pl-waw-2']);
        // A place read from the platform's records goes back in as it is: its own name, typed so.
        type OfferOf<P extends { listOffers(): Promise<unknown[]> }> = Awaited<ReturnType<P['listOffers']>>[number];
        const back = [
            (offer: OfferOf<DigitalOcean>) => accepts<ServerOptions<DigitalOcean>>({ ...base, offer, region: offer.regions[0] }),
            (offer: OfferOf<DigitalOcean>) => accepts<ServerOptions<DigitalOcean>>({ ...base, offer, region: offer.locations![0].region }),
            (server: NonNullable<Awaited<ReturnType<Scaleway['getServer']>>>) => accepts<VolumeOptions<Scaleway>>({ name: 'v', sizeGb: 10, region: server.region! }),
            (volume: Awaited<ReturnType<RunPod['createVolume']>>) => accepts<ServerOptions<RunPod>>({ ...base, region: volume.region }),
        ];
        expect(back.map((f) => typeof f)).toEqual(['function', 'function', 'function', 'function']);
        // @ts-expect-error DigitalOcean has no Paris
        accepts<ServerOptions<DigitalOcean>>({ ...base, region: REGION_TYPES.FRANCE_PARIS });
        // @ts-expect-error nor by its value
        accepts<ServerOptions<DigitalOcean>>({ ...base, region: 'france_paris' });
        // @ts-expect-error Scaleway has no New York
        accepts<VolumeOptions<Scaleway>>({ name: 'v', sizeGb: 10, region: REGION_TYPES.US_NEW_YORK_1 });
        // @ts-expect-error RunPod has no Toronto (its Canada is Montreal)
        accepts<ServerOptions<RunPod>>({ ...base, region: REGION_TYPES.CANADA_TORONTO });
        // @ts-expect-error nor has Lambda Paris
        accepts<VolumeOptions<LambdaCloud>>({ name: 'v', region: 'france_paris_1' });
        // @ts-expect-error a datacenter DigitalOcean does not have: its own names are a list, not a pattern
        accepts<ServerOptions<DigitalOcean>>({ ...base, region: 'nyc9' });
        // @ts-expect-error a name of Lambda's is none of RunPod's
        accepts<ServerOptions<RunPod>>({ ...base, region: 'us-east-1' });
        // @ts-expect-error nor one of RunPod's Lambda's
        accepts<VolumeOptions<LambdaCloud>>({ name: 'v', region: 'US-TX-3' });
        // @ts-expect-error Vast writes a country's code in capitals
        accepts<ServerOptions<VastAI>>({ ...base, region: 'Texas, us' });
        // @ts-expect-error nor Vast
        accepts<ServerOptions<VastAI>>({ ...base, region: REGION_TYPES.POLAND_WARSAW });
        // @ts-expect-error a name of no place of the platform's
        accepts<ServerOptions<Scaleway>>({ ...base, region: 'fr-par-9' });
        // @ts-expect-error an image is copied to places the platform has
        accepts<Parameters<DigitalOcean['copyImage']>[1]>([REGION_TYPES.ITALY_MILAN]);
        // @ts-expect-error an endpoint runs in one
        accepts<Parameters<Scaleway['createEndpoint']>[0]>({ name: 'e', container: { image: 'x' }, region: REGION_TYPES.CANADA_TORONTO });
        // @ts-expect-error a string read from a flag is checked before it is a place
        accepts<ServerOptions<DigitalOcean>>({ ...base, region: String(base.offer) });
        // @ts-expect-error a place is named
        accepts<ServerOptions<DigitalOcean>>({ ...base, region: 1 });
    });

    it('places: a provider says which of the library\'s regions and countries it has, and its regions are in countries it has', () => {
        // @ts-expect-error a platform says which of the library's regions it has, if only that it has none
        accepts<CreateServerOptions<Omit<RunPodTypes, 'region'>>>(base);
        // @ts-expect-error and which countries it has places in
        accepts<CreateServerOptions<Omit<ScalewayTypes, 'country'>>>(base);
        // @ts-expect-error a region it has is one of the library's: a name of its own is no pick of them
        accepts<CreateServerOptions<Omit<RunPodTypes, 'region'> & { region: 'US-TX-3' }>>(base);
        // Its pick of the library's countries: where its own names for its places say it is.
        isTrue<Equal<`${DigitalOceanTypes['country']}`, 'US' | 'CA' | 'GB' | 'NL' | 'DE' | 'SG' | 'IN' | 'AU'>>();
        isTrue<Equal<ScalewayCountry, COUNTRY_TYPES.FR | COUNTRY_TYPES.NL | COUNTRY_TYPES.PL | COUNTRY_TYPES.IT>>();
        isTrue<Equal<ScalewayTypes['country'], ScalewayCountry>>();
        isTrue<Equal<`${LambdaTypes['country']}`, 'US' | 'JP' | 'IN' | 'AU' | 'DE' | 'IL'>>();
        isTrue<Equal<`${RunPodTypes['country']}`, 'US' | 'CA' | 'IN' | 'JP' | 'CZ' | 'FR' | 'NL' | 'RO' | 'SE' | 'IS' | 'NO' | 'AU'>>();
        // Where a place says its own country (a marketplace's machine), it may be any of them.
        isTrue<Equal<VastTypes['country'], COUNTRY_TYPES>>();
        // Each region of the library's is in one country (REGION_COUNTRIES), and every provider registered that has it has places there.
        isTrue<Equal<(typeof REGION_COUNTRIES)[REGION_TYPES.CANADA_TORONTO], COUNTRY_TYPES.CA>>();
        isTrue<RegionsAreInItsCountries<TypesOf<Each>>>();
        isTrue<Equal<TypesOf<DigitalOcean>, DigitalOceanTypes>>();
        // @ts-expect-error Paris is in France: a platform that has it has a place there
        isTrue<RegionsAreInItsCountries<Omit<ScalewayTypes, 'country'> & { country: COUNTRY_TYPES.NL }>>();
        // @ts-expect-error one such platform among the others is found
        isTrue<RegionsAreInItsCountries<TypesOf<Each> | (Omit<ScalewayTypes, 'country'> & { country: COUNTRY_TYPES.NL })>>();
        // `countries` is a question, fair to ask anywhere: the library's whole list on every provider, which is every
        // code ISO gives a country, and nothing else.
        accepts<Parameters<Scaleway['listOffers']>[0]>({ countries: [COUNTRY_TYPES.US, 'JP', 'BR'] });
        isTrue<Equal<Offered<NonNullable<OfferQuery['countries']>[number]>, Named<COUNTRY_TYPES>>>();
        isTrue<Equal<NonNullable<OfferQuery['countries']>[number], Named<COUNTRY_TYPES>>>();
        // @ts-expect-error ISO gives no country 'UK': the United Kingdom's code is GB
        accepts<Parameters<RunPod['listOffers']>[0]>({ countries: ['UK'] });
        // @ts-expect-error a code is written as ISO writes it
        accepts<OfferQuery>({ countries: ['us'] });
        // A record's country is one of them too.
        isTrue<Equal<NonNullable<NonNullable<Awaited<ReturnType<VastAI['listOffers']>>[number]['locations']>[number]['country']>, Named<COUNTRY_TYPES>>>();
        expect(REGION_COUNTRIES[REGION_TYPES.CANADA_TORONTO]).toBe(COUNTRY_TYPES.CA);
    });

    it('code typed for any provider takes every one, is offered every name of the library\'s, and is refused at run time what a platform cannot honor', () => {
        const container = { image: 'x', command: ['serve'], env: { A: 'b' }, registryAuth: { username: 'u', password: 'p' } };
        const create = (p: Provider) => p.createServer({ ...base, region: REGION_TYPES.POLAND_WARSAW, container, sshKeys: ['k'], userData: '#!/bin/sh', mounts: [{ volume: 'v', path: '/x' }] });
        const list = (p: Provider) => [p.listOffers({ kind: 'cpu', vendor: 'nvidia', gpus: ['L4'], countries: ['US'] }), p.listServers({ kind: 'gpu' })];
        // Its own records go back in; another provider's are refused at run time.
        const round = async (p: Provider) => {
            const [offer] = await p.listOffers();
            const server = await p.createServer({ ...base, offer, region: offer.regions[0], image: MACHINE_TYPES.UBUNTU_24 });
            await p.deleteServer(await p.waitUntilRunning(server));
        };
        // Every provider has the keys that log in, so any is set up in one go, as any provider or by its class; what only some have is asked for.
        const keys = async (p: Provider) => p.createServer({ ...base, sshKeys: [await p.addSSHKey('ssh-ed25519 AAAA', 'laptop')] });
        const provision = (p: Provider, d: LambdaCloud) => [
            new ServerProvisioner(p).provision({ serverOptions: { ...base, image: { os: 'ubuntu24', cuda: '12.8' } } }, () => undefined),
            new ServerProvisioner(d).provision({ serverOptions: base }, () => undefined).then((r) => r.server.raw.hostname),
        ];
        // @ts-expect-error not every provider stops a server
        const stop = (p: Provider) => p.stopServer('id');
        // Narrowed by a capability, it has that capability's calls and traits, as wide as the rest.
        const copies = (p: Provider) => (supports(p, 'imageCopy') ? p.copyImage('id', [REGION_TYPES.US_NEW_YORK_1]) : undefined);
        const volume = (p: Provider) => (supports(p, 'volumes') ? p.createVolume({ name: 'v', region: 'anywhere', sizeGb: 10 }) : undefined);
        // Every class is such a provider, and so is one by an id that may be any of several.
        const classes = (a: DigitalOcean, b: RunPod, c: VastAI, d: LambdaCloud, e: Scaleway, any: ProviderOf<ProviderId>): Provider[] => [a, b, c, d, e, any];
        isTrue<Equal<ProviderOf<'runpod' | 'vast'>, Provider>>();
        isTrue<Equal<ProviderOf<'runpod'>, RunPod>>();
        // A union of classes takes only the places all of them have: narrow it, by its id, to the one that has it.
        // @ts-expect-error DigitalOcean, of the two, has no Warsaw
        const union = (p: DigitalOcean | Scaleway) => p.createServer({ ...base, region: REGION_TYPES.POLAND_WARSAW });
        const narrowed = (p: DigitalOcean | Scaleway) => (p.id === 'scaleway' ? p.createServer({ ...base, region: REGION_TYPES.POLAND_WARSAW }) : undefined);
        // So does a union narrowed by a capability: each of its providers keeps its own types.
        const both = (p: DigitalOcean | Scaleway) => {
            // @ts-expect-error Scaleway, of the two, has no New York
            return supports(p, 'imageCopy') ? p.copyImage('id', [REGION_TYPES.US_NEW_YORK_1]) : undefined;
        };
        expect([create, list, round, keys, provision, stop, copies, volume, classes, union, narrowed, both].map((f) => typeof f)).toEqual(Array(12).fill('function'));
    });
});
