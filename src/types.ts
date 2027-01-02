import { COMPUTE_KINDS, COUNTRY_TYPES, CUDA_TYPES, GPU_VENDORS, MACHINE_TYPES, REGION_TYPES } from "./constants";
import type { RemoteMachine, RunResult } from './Core/RemoteMachine';
import type { Sleep } from './Core/utils/async';
import type { GpuName } from './Core/utils/gpus';
import type { FetchImpl } from './Core/utils/http';

// ── SSH ──────────────────────────────────────────────────────────────────

/** A key pair (createSSHKeyPair): its OpenSSH public key line, and its private key in PEM. */
export type SSHKeyPair = {
    publicKey: string,
    privateKey: string,
}

/** How often RemoteMachine.connect tries before it gives up, and how long it waits between tries (ms). */
export type SSHRetryOptions = { maxRetries: number, retryTimeout: number };

/** Where a server's sshd listens, and as whom to log in: what RemoteMachine.connect reads from a server. A container's is its host's address and the port mapped to its 22. */
export type SSHEndpoint = {
    host: string,
    port: number,
    /** 'root' on most images; 'ubuntu' on Lambda's. */
    username: string,
}

/**
 * A machine's host key: its sshd's own key, by which it says who it is before
 * anyone says so to it. What a session was shown (`machine.hostKey`), and what
 * the next one is held to (RemoteLogin.hostKey).
 */
export type SSHHostKey = {
    /** 'ssh-ed25519', 'ecdsa-sha2-nistp256', 'ssh-rsa', ...: a machine commonly has one of each, and shows its Ed25519 key unless another's type is asked for. */
    type: string,
    /** OpenSSH's `SHA256:...`, as `ssh-keygen -lf` prints it. */
    fingerprint: string,
    /** Its OpenSSH public key line, `<type> <base64>`. */
    publicKey: string,
}

// ── setup over SSH (SetupPipeline, ServerProvisioner) ────────────────────

/** One port of configureFirewall's: opened, unless `allow` is false. */
export type FirewallRule = {
    port: number,
    /** Default 'tcp'. */
    protocol?: 'tcp' | 'udp',
    /** false: a port to close that was open (default true). */
    allow?: boolean,
}

/** installCertificate's: the PEM texts, and the files they go in ('/etc/ssl/example.com/cert.pem'). */
export type TLSCertificate = {
    /** The certificate, with the chain that comes with it. */
    cert: string,
    key: string,
    certPath: string,
    keyPath: string,
}

/**
 * One step of a SetupPipeline: anything done to the machine. It fails by
 * throwing, as every method of the machine does when a command does not exit
 * 0. What it returns is its result's `output`: a text, or a command's result,
 * of which it is what the command wrote (`(m) => m.sudo('nvidia-smi -L')`).
 */
export type SetupStep = (machine: RemoteMachine) => Promise<string | RunResult | void>;

/** What a step came to. */
export type SetupStepResult = {
    step: string,
    success: boolean,
    /** What the step returned. */
    output?: string,
    /** Why it failed: for a command that did not exit 0 a RemoteCommandError, with all it wrote. */
    error?: Error,
}

export type SetupPipelineOptions = {
    /** Skip the steps after one that failed (default true). */
    stopOnFailure?: boolean,
    onStepStart?: (step: string) => void,
    onStepComplete?: (result: SetupStepResult) => void,
}

// ── providers ────────────────────────────────────────────────────────────

/** What every provider is built from: its API key, or these (each provider adds its own settings: ScalewayParams, RunPodParams, ...). */
export type ProviderParams = {
    apiKey: string,
    /** Another endpoint for the same API (a proxy, a test double). */
    baseUrl?: string,
    /** The fetch every API call goes through (default: the global fetch). */
    fetchImpl?: FetchImpl,
    /** How waits and retries wait (default: real time). */
    sleep?: Sleep,
}

/**
 * One platform, as types: its own records, the part it has of what the
 * library names, and the options that are its alone. Each provider has one
 * (DigitalOceanTypes, RunPodTypes, ...), and every record and option type
 * below takes it, so on DigitalOcean `server.raw` is a droplet, `region`
 * offers its datacenters and `image` its Ubuntus, with no cast. Code written
 * for any provider leaves it out: every record's `raw` is then `unknown`,
 * every name of the library's is offered, and a provider refuses at run time
 * (NotSupportedError) one it does not have.
 */
export interface PlatformTypes {
    /** Its provider's `id`, which its records carry as `provider`. */
    id: string;

    // Its records, as its API sends them: what the library's carry as `raw`; `never` for what it does not have.
    /** A server (a droplet, a pod, an instance). */
    server: unknown;
    /** What one offer is made from (a size, a GPU type, a marketplace ask). */
    offer: unknown;
    /** An image of the account's own. */
    image: unknown;
    /** A volume of the account's own (a network volume, a filesystem, a block volume). */
    volume: unknown;
    /** A serverless endpoint. */
    endpoint: unknown;
    /** What one serverless offer is made from (a GPU type of a pool, a CPU flavor, a container size). */
    endpointOffer: unknown;

    // Its pick of what the library names: a member it does not have is a compile error in its options.
    /** The REGION_TYPES members it has a place for (EnumTranslations.regions), which its `region` options take; `never` where it has none. */
    region: REGION_TYPES;
    /**
     * Its own names for its places: what its records say (an offer's `regions`,
     * a server's `region`), and what its `region` options take besides. A list
     * where its places are known (Scaleway's zones), else a pattern of them
     * (Vast's `machine:18060`): never one a name of the library's matches.
     */
    regionName: string;
    /** The COUNTRY_TYPES members it has places in. A query's `countries` is a question, and takes any country on every platform. */
    country: COUNTRY_TYPES;
    /** The MACHINE_TYPES members a server of its boots (EnumTranslations.machines). */
    machine: MACHINE_TYPES;
    /** The ones it has with CUDA (`image: { os, cuda }`): its GPU images. */
    cudaMachine: MACHINE_TYPES;

    // What is its alone.
    /** The createServer options it cannot do without (Lambda's launch takes an SSH key); `never` where a name and an offer are enough. */
    needs: unknown;
    /** The body of its server create, which createServer's `providerOptions` adds fields to. */
    serverBody: object;
    /** The body of its image import, which importImage's adds to. */
    importBody: object;
    /** What its createVolume takes besides a name and a region: the size it makes them in, the kinds it makes, fields of its own request. */
    volumeOptions: VolumeOptions;
    /** What its createEndpoint takes besides what every platform's does: an idle time, fields of its own request. */
    endpointOptions: EndpointOptions;
    /** The fields of a ContainerSpec its endpoints cannot honor (Scaleway's: a registry login, a CUDA version). */
    endpointLacks: unknown;
}

/** A record, or its `id`: every call that names one takes either. A record of another provider's is refused. */
export type Ref<R extends { id: string }> = R | string;

/** A member of one of the library's enums, or the string it stands for: `REGION_TYPES.FRANCE_PARIS` or `'france_paris'`. */
type Named<E extends string> = E | `${E}`;

/**
 * Where, as a platform's `region` options take it: a region of the library's
 * that the platform has (a REGION_TYPES member or its value, translated into
 * the platform's own name), or the platform's own name for a place (what an
 * offer's `regions` lists, a server's `region` says). Nothing else: a library
 * region the platform does not have is a compile error, and so is a name of no
 * place of its (a string read from a flag is checked first, or asked through
 * code typed for any provider). Code typed for any provider takes every
 * library region and any string, and a platform refuses at run time
 * (NotSupportedError) a library region it does not have, before anything is made.
 */
export type RegionChoice<T extends PlatformTypes = PlatformTypes> = Named<T['region']> | OwnRegionName<T>;

/** A platform's own names for its places, as an option takes them; for code typed for any provider, any string. */
type OwnRegionName<T extends PlatformTypes> = string extends T['regionName'] ? AnyString : T['regionName'];

/** Any string, which an editor still offers the library's names beside (plain `string` would swallow them; this must stay its own alias). */
type AnyString = string & {};

// ── compute: offers, servers, images ─────────────────────────────────────
// The shapes every compute provider (ICompute) maps its platform's API onto,
// so offers are compared, and servers created, read, stopped and deleted, the
// same way on every provider, whatever they rent: a VPS is a server whose
// offer has no GPU.

/** Who makes a machine's GPUs: one of GPU_VENDORS. */
export type GpuVendor = (typeof GPU_VENDORS)[number];

/**
 * Which offers or servers: those with GPUs, those without, or both (the
 * default). One of COMPUTE_KINDS, the same on every provider; anything else is
 * a compile error, and refused at run time where the compiler did not see it.
 */
export type ComputeKind = (typeof COMPUTE_KINDS)[number];

/**
 * How a provider bills a server's time, from its docs: the time is counted in
 * steps of `incrementSeconds` (1 per second, 60 per minute, 3600 per hour),
 * never less than `minimumSeconds`, and no more of any one month than
 * `monthlyCapSeconds`.
 */
export type Billing = {
    incrementSeconds: number,
    minimumSeconds: number,
    /** A run never costs less than `minimumUsd` (DigitalOcean: 60 s or $0.01, whichever is higher). */
    minimumUsd?: number,
    /**
     * The most that is billed of each calendar month (UTC), where the provider
     * stops counting there: 2419200, which is 672 hours or 28 days, for a
     * bundled CPU droplet of DigitalOcean's. Absent: every hour of it bills.
     */
    monthlyCapSeconds?: number,
};

/**
 * What a server's time came to, estimated from its rate and how long it was
 * billed (estimateCost, ICompute.getServerCost). The provider's invoice is the
 * truth: disks, bandwidth and addresses bill on top of this.
 */
export type CostEstimate = {
    usd: number,
    /** The rate applied, USD per hour. */
    pricePerHour: number,
    /** The billed run, epoch ms: from when it began billing to the moment estimated. */
    from: number,
    to: number,
    /** The elapsed time rounded up to the billing increment, never under its minimum, less what any month has over its cap. */
    billedSeconds: number,
};

/**
 * Something you can rent: a machine type (its GPUs, if any), its price, and
 * where it can be created now. createServer takes it, or its `id`. A serverless
 * offer (IServerless) is what each worker runs on, and `raw` what that is made from.
 */
export type Offer<T extends PlatformTypes = PlatformTypes, TRaw = T['offer']> = {
    /** The provider's `id`. */
    provider: T['id'],
    /**
     * The provider's key for it: a size slug, an instance type, a marketplace
     * ask, a GPU type and how many of it ('2x NVIDIA RTX A5000'). All of what is
     * rented is in it: its GPU count, an interruptible offer's bid.
     */
    id: string,
    /** Canonical GPU model name (Core/utils/gpus.ts): 'L4', 'RTX 4000 Ada', 'H100'; '' for a machine without GPUs. */
    gpu: string,
    /** null for a machine without GPUs. */
    vendor: GpuVendor | null,
    /** 0 for a machine without GPUs. */
    gpuCount: number,
    /** Per GPU; 0 for a machine without GPUs. */
    vramGb: number,
    /** USD per hour for the whole offer (all its GPUs). */
    pricePerHour: number,
    /** How a server of this offer is billed by time. */
    billing?: Billing,
    /**
     * Where it can be created right now, by the provider's own names for its
     * places, the first being where createServer puts it unless told; [] = no
     * stock anywhere. What every `region` option takes, a volume's too: one made
     * in `regions[0]` is where the offer's server can mount it.
     */
    regions: T['regionName'][],
    /** `regions`, each with the country it is in where the provider says: what OfferQuery.countries narrows by, the same on every provider. */
    locations?: Array<Location<T['regionName']>>,
    interruptible?: boolean,
    vcpus?: number,
    memoryGb?: number,
    /** The disk that comes with it; undefined where a disk is sized by the create (CreateServerOptions.diskGb). */
    diskGb?: number,
    /**
     * The newest CUDA version, as 'major.minor', that the host's driver runs,
     * where the provider reports one (container providers: the driver is the
     * host's). A VM boots the driver its image carries, so VM offers have none.
     */
    cudaVersion?: string,
    /** The platform's own record. */
    raw: TRaw,
};

export type OfferQuery = {
    /**
     * Machines with GPUs, without, or both (default 'any'). A GPU filter below
     * (vendor, gpus, minVramGb, gpuCount, minCudaVersion) matches no machine
     * without GPUs, so asking for one is asking for GPUs.
     */
    kind?: ComputeKind,
    vendor?: GpuVendor,
    /**
     * Canonical model names to keep, e.g. ['L4', 'L40S']: the names asap-vps
     * has (GpuName), the same on every provider. A model it has no name for
     * goes by the provider's own, as its offers' `gpu` says.
     */
    gpus?: Array<GpuName | (string & {})>,
    minVramGb?: number,
    /** Exactly this many GPUs. */
    gpuCount?: number,
    maxPricePerHour?: number,
    /** At least this many vCPUs. An offer that does not say how many it has (a RunPod GPU type) is left out. */
    minVcpus?: number,
    /** At least this much memory, in GB. An offer that does not say is left out. */
    minMemoryGb?: number,
    /**
     * Only offers with stock in one of these countries, their `regions`
     * narrowed to the ones there: the same on every provider, whatever it
     * calls its places. A country is its ISO 3166-1 alpha-2 code, and
     * COUNTRY_TYPES has every code ISO gives a country: nothing else passes
     * ('UK' is no country's: the United Kingdom's is GB). An offer in stock
     * nowhere is in no country. The list is the places allowed:
     * an empty one allows none (no offer), and only leaving it out allows any.
     * A question, fair to ask of any provider: one with no place in a country
     * lists nothing, and that is no error (PlatformTypes.country says where
     * each has places).
     */
    countries?: Array<Named<COUNTRY_TYPES>>,
    /** Also return offers with no stock right now (default false). */
    includeUnavailable?: boolean,
    /** Also return interruptible (spot / bid) offers (default false). */
    includeInterruptible?: boolean,
    /**
     * Only hosts whose driver runs at least this CUDA version, as 'major.minor'
     * (e.g. '12.8'): what a CUDA image needs of a machine it does not install
     * the driver on. Applies on container providers (`capabilities.compute.kind`
     * 'container'), whose hosts come with their driver; a VM runs the driver of
     * the image it boots, so VM offers are not filtered by it. AMD offers are
     * left out either way.
     */
    minCudaVersion?: string,
};

export type ServerListOptions = {
    /** Servers with GPUs, without, or both (default 'any'). */
    kind?: ComputeKind,
};

/**
 * A place a provider has machines in: its own name for it (a region, a zone,
 * a data center; what `region` takes), and the country it is in (ISO 3166-1
 * alpha-2: 'US', 'FR'), where the provider's name or record says.
 */
export type Location<TRegion extends string = string> = {
    region: TRegion,
    /** The country it is in, where the provider says: one ISO 3166-1 gives a code (COUNTRY_TYPES). */
    country?: Named<COUNTRY_TYPES>,
};

export type ServerStatus = 'pending' | 'running' | 'stopping' | 'stopped' | 'terminating' | 'terminated' | 'error' | 'unknown';

/** How a port is exposed: 'http' is a container platform's proxied port (RunPod), plain TCP anywhere else. */
export type PortProtocol = 'tcp' | 'udp' | 'http';

export type ServerPort = {
    privatePort: number,
    publicPort?: number,
    ip?: string,
    /** A PortProtocol, or the platform's own word where it reports another. */
    protocol: PortProtocol | (string & {}),
};

export type Server<T extends PlatformTypes = PlatformTypes> = {
    /** The provider's `id`. */
    provider: T['id'],
    id: string,
    name: string,
    status: ServerStatus,
    /** The platform's own status word(s). */
    providerStatus: string,
    offerId?: string,
    /** Canonical GPU model name; undefined for a server without GPUs. */
    gpu?: string,
    gpuCount?: number,
    /** Where it is, by the platform's own name: a volume made there is one it could have mounted. */
    region?: T['regionName'],
    /** The country `region` is in, where the provider says: one ISO 3166-1 gives a code (COUNTRY_TYPES). */
    country?: Named<COUNTRY_TYPES>,
    ip?: string,
    ipv6?: string,
    privateIp?: string,
    ports?: ServerPort[],
    /** USD per hour while it runs (all its GPUs), when the provider reports it. */
    pricePerHour?: number,
    /**
     * Epoch ms when its provider began billing the current run at
     * `pricePerHour`, when the provider reports it: what a cost estimate counts
     * from. DigitalOcean bills a droplet from creation to deletion, stopped or
     * not; RunPod from the pod's last start; Lambda from when the instance first
     * passed its health checks; Scaleway from its last change of state (an edit
     * moves it too, so it may be later than the power-on). Vast reports only the
     * rental's start, which a stop and start does not move: after one, an
     * estimate from it is an upper bound. Undefined while nothing bills at that
     * rate (a stopped pod or instance bills only its disk).
     */
    billingStartedAt?: number,
    /** How its time is billed. */
    billing?: Billing,
    /** Its sshd, once it has one: RemoteMachine.connect(server, { privateKey }) logs in there. */
    ssh?: SSHEndpoint,
    /** The volumes mounted on it (CreateServerOptions.mounts), where the platform reports them. */
    mounts?: ServerMount[],
    /** The tags it was created with (CreateServerOptions.tags). */
    tags: string[],
    /** Epoch ms. */
    createdAt?: number,
    /** The platform's own record. */
    raw: T['server'],
};

/** A volume a server has mounted: its id, and where the server sees it when the platform says. */
export type ServerMount = { volumeId: string, path?: string };

/**
 * What a server may be given besides its name and what to rent: the same on
 * every provider, and meaning the same there, whether the platform does it or
 * the library (each option says where the difference shows). What a provider
 * cannot do for the server asked for is refused before anything is rented.
 */
export type ServerChoices<T extends PlatformTypes = PlatformTypes> = {
    /**
     * Where: one of the offer's `regions`, or a REGION_TYPES member the provider
     * has (RegionChoice). Default: where its volumes and its image are, else the
     * offer's first region with stock.
     */
    region?: RegionChoice<T>,
    /**
     * What it boots: a MACHINE_TYPES member (that Ubuntu), `{ os, cuda }` (that
     * Ubuntu, for a machine that runs CUDA software: ImageSpec), an image of the
     * account's (listImages), or `{ id }`, the platform's own name for one (a
     * slug, a label; on a container platform a registry reference). Default: on
     * a VM the provider's GPU image for a GPU and Ubuntu 24.04 otherwise, in a
     * container Ubuntu 24.04, kept up.
     */
    image?: ImageChoice<T>,
    /**
     * A container to run: the server itself on a container platform (then there
     * is no `image` under it to choose), and on a VM one that Docker runs, from
     * the first boot on, as `asap-vps` (`docker logs asap-vps`), its GPUs passed
     * through.
     */
    container?: ContainerSpec,
    /**
     * The keys that log in to it, at the endpoint it reports once it runs
     * (`server.ssh`: RemoteMachine.connect): keys of the account, each as
     * listSSHKeys gives it, or by its id, name, fingerprint or public key. One
     * the account does not hold is refused (addSSHKey adds one). A container is
     * given an SSH server by the library, started before what it runs, which a
     * container of your own image must therefore name (its `entrypoint`, its
     * `command`). Where the account's other keys log in besides,
     * `capabilities.sshKeys.scope` says 'account'.
     */
    sshKeys?: Array<Ref<SSHKey<T>>>,
    /**
     * A script run once, as root, at the server's first start: with a `#!` line,
     * by what that names. On a VM cloud-init runs it, which reads its other
     * formats too (`#cloud-config`); in a container, which has no cloud-init,
     * the library does, before what the container runs (which one of your own
     * image must therefore name: its `entrypoint`, its `command`), and again
     * wherever a stop wiped the disk it did its work on
     * (`capabilities.power.disk` 'wiped').
     */
    userData?: string,
    /** The disk it has at the least, in GB: made that size where the platform sizes a server's disk, and what the offer must have where its disk is fixed (`offer.diskGb`; CapacityError when it is less). */
    diskGb?: number,
    /**
     * Volumes of the account (IVolumes) to mount: each must be in the server's
     * region, and one a block device holds (a volume whose `shared` is false)
     * must not be mounted elsewhere. They outlive the server: deleteServer leaves them.
     */
    mounts?: Array<VolumeMount<T>>,
    /** Words to find it by (`server.tags`), each as the platform takes one: letters, digits, `-`, `_` and `:` are taken everywhere but on Lambda, which has no `_` and wants a letter first (its `key=value` is taken there alone). */
    tags?: string[],
};

/** The choices `T` cannot do without (PlatformTypes.needs); none for the default. */
type Needed<T extends PlatformTypes> = Extract<T['needs'], keyof ServerChoices>;

/**
 * What createServer takes: a name, what to rent, the choices every provider
 * takes, and fields of the platform's own create request.
 */
export type CreateServerOptions<T extends PlatformTypes = PlatformTypes> = {
    name: string,
    /** What to rent: an offer of this provider's listOffers, or its `id`. */
    offer: Ref<Offer<T>>,
    /**
     * Fields merged into the platform's create request, as its API names them:
     * typed by the platform's request body (autocompleted per provider), and open
     * to fields its type does not list yet. What only this provider has goes here.
     */
    providerOptions?: Partial<T['serverBody']> & Record<string, unknown>,
} & ServerChoices<T> & Required<Pick<ServerChoices<T>, Needed<T>>>;

/**
 * A container to run on a server (CreateServerOptions.container), or as the
 * workers of an endpoint (CreateEndpointOptions.container).
 */
export type ContainerSpec = {
    /** The image: a registry reference, or one Docker Hub has by the library's names (a MACHINE_TYPES member: `ubuntu`; `{ os, cuda }`: `nvidia/cuda`). */
    image: AnyString | Named<MACHINE_TYPES> | ImageSpec,
    env?: Record<string, string>,
    /**
     * What runs in place of the image's ENTRYPOINT: the program and any first
     * arguments, `command` after them. As with `docker run --entrypoint`, the
     * image's own default command (its CMD) goes too: what runs is `entrypoint`
     * and `command`, word for word, and nothing of the image's. `[]` is no
     * entrypoint at all (Docker's `--entrypoint ""`): `command` is then the whole
     * command line, and must be given. It is the same command line on a VM, on a
     * container platform and in an endpoint's workers, whatever the library
     * starts first. Default: the image's own.
     */
    entrypoint?: string[],
    /**
     * What the entrypoint is given, in place of the image's default command
     * (Docker's CMD). With no `entrypoint` named, the image's own takes it, unless
     * the library starts something first (`sshKeys`, `userData`) on a container
     * platform: that takes the place of the image's entrypoint, which cannot be
     * read from here, and then runs the command, which is therefore the whole
     * command line there. Name `entrypoint` for one that runs the same either way.
     */
    command?: string[],
    /** Ports to publish, as '<port>/<tcp|udp|http>' (a bare port is tcp; 'http' is a proxied port on RunPod, plain TCP elsewhere), 1-65535. */
    ports?: string[],
    /** The login for the image's private registry. */
    registryAuth?: RegistryAuth,
    /**
     * The least CUDA version ('major.minor') the driver it runs on must have:
     * default, the version its image is asked for by (`{ os, cuda }`). On a
     * container platform it is placed only on a host whose driver runs it. A VM
     * runs its image's driver, which is as new as the provider keeps it: there is
     * nothing to place by, and it is not checked. A machine without an NVIDIA GPU
     * has no such driver: a container that needs one is refused there.
     */
    minCudaVersion?: string,
};

/**
 * An image by the library's names, the same on every provider: an Ubuntu,
 * and with `cuda`, that Ubuntu for a machine that runs CUDA software.
 *
 * A container runs Docker Hub's `ubuntu:<release>`, or NVIDIA's
 * `nvidia/cuda:<version>-base-ubuntu<release>` (the newest patch of that
 * CUDA version), on a host whose driver runs that version (minCudaVersion
 * defaults to it). Given nothing to run (no entrypoint, no command) it runs
 * `sleep infinity`, so it stays up as a VM does: those images' own command, a
 * shell, exits at once.
 *
 * A VM boots the provider's plain image of that Ubuntu, or, with `cuda`, its
 * GPU image of it: the one with the NVIDIA driver, which is what CUDA
 * software needs of the machine. What else that image carries is the
 * provider's (DigitalOcean's the CUDA toolkit, Lambda's CUDA and the
 * frameworks, Scaleway's Docker with NVIDIA's runtime, CUDA coming in the
 * containers it runs), and so is its driver: the version asked for picks
 * nothing there, and is not checked. Scaleway's GPU types boot nothing but its
 * GPU images: the Ubuntu asked for there is that one, with `cuda` or without.
 *
 * What no image exists for is refused (NotSupportedError), never sent as it
 * is: a CUDA version NVIDIA does not publish for that Ubuntu, an Ubuntu a
 * provider has no image of. So is `cuda` on a machine without an NVIDIA GPU. A
 * spec that is not well formed (a typo) is a ProviderError.
 */
export type ImageSpec<T extends PlatformTypes = PlatformTypes> =
    | { os: Named<T['machine']>, cuda?: undefined }
    | { os: Named<T['cudaMachine']>, cuda: Named<CUDA_TYPES> };

/** What a server's `image` may be: the library's name for one, an image of the account's, or the platform's own name for one. */
export type ImageChoice<T extends PlatformTypes = PlatformTypes> = Named<T['machine']> | ImageSpec<T> | ServerImage<T> | { id: string };

/** A container as it runs: its image as a registry reference (resolveContainer). */
export type ResolvedContainer = Omit<ContainerSpec, 'image'> & { image: string };

/** The login for a private container registry, as `docker login` takes it (ContainerSpec.registryAuth). */
export type RegistryAuth = {
    username: string,
    /** A password or an access token; a token that can only pull is enough. */
    password: string,
    /** The registry's host, e.g. 'ghcr.io' (default: the host the image reference names, else Docker Hub). */
    server?: string,
};

/** A volume of the account (IVolumes) to mount on a server being created. */
export type VolumeMount<T extends PlatformTypes = PlatformTypes> = {
    /** A volume from listVolumes or createVolume, or its id. */
    volume: Ref<Volume<T>>,
    /** Where the server sees it: an absolute path (default: the volume's own `mountPath`). */
    path?: string,
};

export type ImageStatus = 'pending' | 'available' | 'error' | 'unknown';

/** A bootable image of this account's own: createServer boots it as its `image`. */
export type ServerImage<T extends PlatformTypes = PlatformTypes> = {
    /** The provider's `id`. */
    provider: T['id'],
    id: string,
    name: string,
    status: ImageStatus,
    /** The platform's own status word(s). */
    providerStatus: string,
    /** Where createServer can boot it; [] = anywhere (a global image). */
    regions: T['regionName'][],
    sizeGb?: number,
    /** Epoch ms. */
    createdAt?: number,
    /** The platform's own record. */
    raw: T['image'],
};

/** A disk image file's format, as an image import reads it. */
export type DiskImageFormat = 'raw' | 'qcow2' | 'vhdx' | 'vdi' | 'vmdk';

/**
 * An image imported from a disk image file (IImageImport): the file at `url`
 * made bootable in `region`. It bills as the account's images do, until deleteImage.
 */
export type ImportImageOptions<T extends PlatformTypes = PlatformTypes> = {
    name: string,
    /** Where the file is: an http(s) URL anyone can read (no login), ending in the file's extension. */
    url: string,
    /** Where it boots: one region (IImageCopy adds more where the platform has it). */
    region: RegionChoice<T>,
    /** Fields merged into the platform's import request, as its API names them (DigitalOcean: distribution, description, tags). */
    providerOptions?: Partial<T['importBody']> & Record<string, unknown>,
} & WaitOptions;

// ── SSH keys ─────────────────────────────────────────────────────────────

/** An SSH key registered with a provider's account: what createServer's `sshKeys` names. */
export type SSHKey<T extends PlatformTypes = PlatformTypes> = {
    /** The provider's `id`. */
    provider: T['id'],
    id: string,
    name: string,
    /** Its OpenSSH public key line. */
    publicKey: string,
    /** OpenSSH's `SHA256:...`; for a key in a format asap-vps does not read, the provider's own fingerprint, or ''. */
    fingerprint: string,
};

// ── serverless ───────────────────────────────────────────────────────────

/** 'deploying': not taking requests yet; 'ready': taking them (a worker starts on demand); 'error': it cannot run. */
export type EndpointStatus = 'deploying' | 'ready' | 'deleting' | 'error' | 'unknown';

/**
 * A serverless endpoint (IServerless): one image the platform runs on demand
 * behind an HTTPS URL, from `minWorkers` copies (0: none, and no bill, while
 * it is idle) to `maxWorkers`, each billed while it runs. The image serves
 * plain HTTP on `port`: no platform SDK in it.
 */
export type Endpoint<T extends PlatformTypes = PlatformTypes> = {
    /** The provider's `id`. */
    provider: T['id'],
    id: string,
    name: string,
    /** Where requests go, `${url}<path>`: requestEndpoint adds the auth it takes. */
    url: string,
    status: EndpointStatus,
    /** The platform's own status word(s). */
    providerStatus: string,
    image: string,
    /** The port the image serves HTTP on (given to it as PORT). */
    port: number,
    /** What each worker runs on: an offer of listEndpointOffers. */
    offerId?: string,
    /** Where its workers run, where the platform pins them. */
    region?: T['regionName'],
    minWorkers: number,
    maxWorkers: number,
    /** Seconds an idle worker is kept before it is stopped, where the platform says. */
    idleTimeoutSeconds?: number,
    /** Requests need the account's auth (requestEndpoint adds it), or anyone may call it. */
    private: boolean,
    /** Epoch ms. */
    createdAt?: number,
    /** The platform's own record. */
    raw: T['endpoint'],
};

/** The fields of an endpoint's container `T` cannot honor (PlatformTypes.endpointLacks); none for the default. */
type EndpointLacks<T extends PlatformTypes> = Extract<T['endpointLacks'], keyof ContainerSpec>;

/** What createEndpoint takes. */
export type CreateEndpointOptions<T extends PlatformTypes = PlatformTypes> = {
    name: string,
    /** The image and how it runs, as on a server. It serves HTTP on `port`. */
    container: Omit<ContainerSpec, 'ports' | EndpointLacks<T>>,
    /** The port it serves HTTP on: given to it as PORT. Default 80. */
    port?: number,
    /** What each worker runs on: an offer of listEndpointOffers, or its id. Default: the cheapest in stock, with an NVIDIA GPU where the container needs CUDA. */
    offer?: Ref<Offer<T, T['endpointOffer']>>,
    /** Where its workers run (a region, a data center), where the platform pins them. */
    region?: RegionChoice<T>,
    /** Workers kept running when idle: default 0, none, and nothing billed. */
    minWorkers?: number,
    /** The most workers at once: default 1. */
    maxWorkers?: number,
} & T['endpointOptions'] & WaitOptions;

/** What createEndpoint takes where the platform has it (PlatformTypes.endpointOptions). */
export type EndpointOptions = {
    /** Seconds an idle worker is kept before it is stopped (the platform's default when absent). */
    idleTimeoutSeconds?: number,
    /** Fields merged into the platform's own create request, as its API names them. */
    providerOptions?: Record<string, unknown>,
};

/** What requestEndpoint sends, and how long it waits out a cold start. A redirect is never followed (its answer is returned), so `redirect` is not one of them. */
export type EndpointRequestInit = Omit<RequestInit, 'redirect'> & WaitOptions;

// ── volumes ──────────────────────────────────────────────────────────────

/** 'available': it can be mounted; 'attached': a server has it (a block device is then mounted nowhere else). */
export type VolumeStatus = 'pending' | 'available' | 'attached' | 'deleting' | 'error' | 'unknown';

/**
 * Storage of the account's own that outlives the servers that mount it (a
 * network volume, a shared filesystem, a block volume): where model weights
 * and data stay between servers. A server mounts it when it is created
 * (CreateServerOptions.mounts).
 */
export type Volume<T extends PlatformTypes = PlatformTypes, TRaw = T['volume']> = {
    /** The provider's `id`. */
    provider: T['id'],
    id: string,
    name: string,
    /** Where it is: only a server in this region (zone, data center, machine) can mount it. */
    region: T['regionName'],
    /** A filesystem many servers mount at once (true), or a block device one server holds at a time. */
    shared: boolean,
    /** GB; undefined where it grows as it fills (Lambda's filesystems). */
    sizeGb?: number,
    status: VolumeStatus,
    /** The platform's own status word(s). */
    providerStatus: string,
    /** The servers it is attached to, where the platform says. */
    serverIds?: string[],
    /** Where a server sees it unless its mount says otherwise ('/mnt/<name>', '/workspace'). */
    mountPath: string,
    /** Epoch ms. */
    createdAt?: number,
    /** The platform's own record. */
    raw: TRaw,
};

/**
 * What createVolume takes: a name, where, what the platform lets a volume be
 * (VolumeOptions, as far as it has them), and how long to wait for it where
 * the platform makes it in the background.
 */
export type CreateVolumeOptions<T extends PlatformTypes = PlatformTypes> = {
    name: string,
    /** Where the servers that mount it will be: a region of an offer's `regions`, or a REGION_TYPES member the provider has. */
    region: RegionChoice<T>,
} & T['volumeOptions'] & WaitOptions;

/** What a volume may be, where the platform has it (PlatformTypes.volumeOptions; `capabilities.volumes` has each kind's sizes). */
export type VolumeOptions = {
    /** Whole GB, within the platform's own bounds (`capabilities.volumes.<kind>` minGb and maxGb). A filesystem that grows as it fills (Lambda's) holds any size: it takes this, and needs none. */
    sizeGb?: number,
    /**
     * true: a filesystem many servers mount at once; false: a block device one
     * server holds at a time. A kind the platform does not make is refused.
     * Default: the one it makes; a block device where it makes both.
     */
    shared?: boolean,
    /** Fields merged into the platform's volume create request, as its API names them. */
    providerOptions?: Record<string, unknown>,
};

/** VolumeOptions' size, on a platform that sizes a volume when it is made. */
export type VolumeSize = Required<Pick<VolumeOptions, 'sizeGb'>>;

export type WaitOptions = {
    /** Default 15 min. */
    timeoutMs?: number,
    /** Default 10 s. */
    intervalMs?: number,
};

/** What getServerLogs reads: the last `tail` lines (each provider caps it). */
export type LogOptions = {
    tail?: number,
};
