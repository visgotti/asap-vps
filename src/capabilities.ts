// What a provider can do, as interfaces: one per capability. A provider class
// implements exactly the capabilities its platform has and declares them in
// its `capabilities` descriptor, whose keys name them and whose values say how
// each behaves there. The compiler holds the two together (ProviderCapabilities):
// a declared capability whose methods are missing does not compile, and a
// method a platform lacks is not on its class at all, so `lambda.stopServer`
// is a type error rather than a NotSupportedError at run time. Code that works
// on any provider asks `supports(p, 'power')`, which narrows `p` to one that has
// stopServer and startServer.
//
// Every call that names a record takes the record or its id (Ref), and one of
// another provider's is refused. Every delete is idempotent: what is gone
// already is deleted.
//
// Adding a capability (object storage, firewalls, ...): its
// interface here, its traits in CapabilityTraits, its interface in
// CapabilityInterfaces and its methods in CAPABILITY_METHODS; then the
// providers whose platforms have it implement it and declare it.

import { NotSupportedError } from './errors';
import type {
    CostEstimate, CreateEndpointOptions, CreateServerOptions, CreateVolumeOptions, DiskImageFormat, Endpoint, EndpointRequestInit, ImportImageOptions, LogOptions, Offer,
    OfferQuery, PlatformTypes, Ref, RegionChoice, Server, ServerImage, ServerListOptions, SSHKey, Volume, WaitOptions,
} from './types';

// ── the capabilities ─────────────────────────────────────────────────────

/**
 * Servers: what can be rented (offers), and servers created, read, listed,
 * waited for and deleted. A VPS and a GPU server are both servers: an offer's
 * GPU fields say which it is.
 */
export interface ICompute<T extends PlatformTypes = PlatformTypes> {
    /** The provider's id: what its offers, servers and errors report. */
    readonly id: T['id'];
    /** What can be rented, with price and where it can be created now. Cheapest first. */
    listOffers(query?: OfferQuery): Promise<Offer<T>[]>;
    /**
     * Asks the provider for a server and returns at once, usually `pending`
     * (waitUntilRunning waits). Throws CapacityError when this offer or region
     * has no stock right now: try another. What the provider cannot do is
     * refused (NotSupportedError) before anything is rented, never dropped.
     */
    createServer(options: CreateServerOptions<T>): Promise<Server<T>>;
    /** The server as it is now; null when the provider has no such server. */
    getServer(server: Ref<Server<T>>): Promise<Server<T> | null>;
    /** The account's servers, every one of them (other people's included): pick yours by name or tag. */
    listServers(options?: ServerListOptions): Promise<Server<T>[]>;
    /**
     * Deletes the server, and returns once the provider says it is gone, what it
     * held let go of (its volumes can be mounted again); a server that is gone
     * already is deleted. One that is still there when the wait ends (default 5
     * min) is a ProviderError with code 'timeout': it may still bill.
     */
    deleteServer(server: Ref<Server<T>>, o?: WaitOptions): Promise<void>;
    /** Polls getServer until `done` accepts what it read (a server, or null once it is gone). */
    waitForServer(server: Ref<Server<T>>, done: (s: Server<T> | null) => boolean, o?: WaitOptions): Promise<Server<T> | null>;
    /** Until the server is running and says where it is reached (its address, its SSH endpoint, its ports); throws when it errors or disappears instead. */
    waitUntilRunning(server: Ref<Server<T>>, o?: WaitOptions): Promise<Server<T>>;
    /** What the server's current run has cost so far, from its rate and billing start; null when the provider reports neither. */
    getServerCost(server: Ref<Server<T>>, at?: number): Promise<CostEstimate | null>;
}

/**
 * Power a server off and on again, keeping it. Both wait, for at most
 * `o.timeoutMs` (the provider's own default without one), reading every
 * `o.intervalMs`: a wait that runs out throws a ProviderError with code
 * 'timeout', which says what the server still was and how long the whole
 * wait was. An option that is no number of milliseconds from 0 up is refused
 * before the platform is asked for anything; one given as `undefined` is the
 * default. A server the provider does not have is a NotFoundError.
 */
export interface IPower<T extends PlatformTypes = PlatformTypes> {
    /**
     * Stops the server and returns once it is stopped (at once when it already
     * is). Throws when it is gone, or errors or is deleted instead of stopping.
     */
    stopServer(server: Ref<Server<T>>, o?: WaitOptions): Promise<void>;
    /**
     * Starts a stopped server and returns once it is running (at once, and
     * with nothing asked of the platform, when it already is); a VM's public
     * address is waitUntilRunning's to wait for. Throws CapacityError when
     * there is no stock for it to come back to: it is then left stopped.
     */
    startServer(server: Ref<Server<T>>, o?: WaitOptions): Promise<void>;
}

/** Reboot a server. */
export interface IRestart<T extends PlatformTypes = PlatformTypes> {
    /**
     * Reboots a server that runs, and returns once it runs again, for at most
     * `o.timeoutMs` (wait options as IPower's). It is back once it was seen
     * not to run and runs again; one whose status never shows the reboot is
     * taken to be back after reading as running a few times in a row
     * (BaseProvider.RESTART_SETTLE_READS: thirty seconds at the default
     * pace), which is how long a platform is given to show it. A status can
     * lag a reboot by longer than that: where it matters that the machine has
     * really booted again, ask the machine (its boot id over SSH, a mark in
     * its log). A server that is stopped is refused (start it); one that is
     * gone, errors, stops or is deleted instead of coming back is thrown.
     */
    restartServer(server: Ref<Server<T>>, o?: WaitOptions): Promise<void>;
}

/** A container server's recent output. */
export interface ILogs<T extends PlatformTypes = PlatformTypes> {
    getServerLogs(server: Ref<Server<T>>, o?: LogOptions): Promise<string>;
}

/** SSH keys registered with the account, to authorize on servers (CreateServerOptions.sshKeys). */
export interface ISSHKeys<T extends PlatformTypes = PlatformTypes> {
    listSSHKeys(): Promise<SSHKey<T>[]>;
    /**
     * Register a public key with the account, or return the account's existing
     * registration of the same key (matched by fingerprint, whatever its name):
     * safe to call on every run.
     */
    addSSHKey(publicKey: string, name: string): Promise<SSHKey<T>>;
    /** Takes the key off the account; a server it was authorized on goes on taking it, but for `capabilities.sshKeys.scope` 'account'. */
    deleteSSHKey(key: Ref<SSHKey<T>>): Promise<void>;
}

/** Images of a server's disk, to boot new servers from (CreateServerOptions.image). */
export interface IImages<T extends PlatformTypes = PlatformTypes> {
    /**
     * The account's own images (snapshots, captured disks), every one of them:
     * the account may hold images that are not yours to boot or delete, so pick
     * yours by name.
     */
    listImages(): Promise<ServerImage<T>[]>;
    /** The image as it is now; null when the provider has no such image. */
    getImage(image: Ref<ServerImage<T>>): Promise<ServerImage<T> | null>;
    /**
     * Capture a server's disk as a bootable image, and wait until it is
     * available (minutes for tens of GB). The server keeps its state: stop it
     * first when the image must be consistent. With `capabilities.images.scope`
     * 'region' the image boots only in the server's region (until IImageCopy adds more).
     */
    createImage(server: Ref<Server<T>>, o: { name: string } & WaitOptions): Promise<ServerImage<T>>;
    /** Deletes the image, and what it is stored in: it no longer bills. */
    deleteImage(image: Ref<ServerImage<T>>): Promise<void>;
}

/**
 * Import a disk image file as an image of the account's own (IImages: listed,
 * booted and deleted like a captured one): a machine image built elsewhere
 * (Packer, a distribution's cloud image), from a URL.
 */
export interface IImageImport<T extends PlatformTypes = PlatformTypes> {
    /**
     * The image made from the file at `url`, in `region`, once it can boot a
     * server (minutes to an hour: the platform fetches and converts it; default
     * wait 1 h). A file the platform cannot read is an error, and so is a wait
     * that runs out: either way the import is deleted, and nothing is left billing.
     */
    importImage(options: ImportImageOptions<T>): Promise<ServerImage<T>>;
}

/**
 * Serverless endpoints: an image the platform runs on demand behind one HTTPS
 * URL, from zero workers (nothing billed while idle) to a cap. The image
 * serves plain HTTP on its port: no platform SDK in it.
 */
export interface IServerless<T extends PlatformTypes = PlatformTypes> {
    /** What a worker can run on, priced per hour while it runs (the serverless price), cheapest first; in stock unless the query says otherwise. */
    listEndpointOffers(query?: OfferQuery): Promise<Offer<T, T['endpointOffer']>[]>;
    /** The account's endpoints. */
    listEndpoints(): Promise<Endpoint<T>[]>;
    /** The endpoint as it is now; null when the account has no such endpoint. */
    getEndpoint(endpoint: Ref<Endpoint<T>>): Promise<Endpoint<T> | null>;
    /** The endpoint, once it takes requests ('ready'): a request starts a worker where none runs. */
    createEndpoint(options: CreateEndpointOptions<T>): Promise<Endpoint<T>>;
    /** Deletes it and stops its workers, and waits until it is gone where the platform deletes it in the background. */
    deleteEndpoint(endpoint: Ref<Endpoint<T>>, o?: WaitOptions): Promise<void>;
    /**
     * A request to `path` under its URL, with the auth it takes (sent to the
     * platform's own host only: a redirect is not followed, its answer is
     * returned). A cold start is waited out: while no worker answers yet, the
     * request is sent again, until `timeoutMs` (default 5 min).
     */
    requestEndpoint(endpoint: Ref<Endpoint<T>>, path: string, init?: EndpointRequestInit): Promise<Response>;
}

/** Make a region-bound image bootable in more regions. */
export interface IImageCopy<T extends PlatformTypes = PlatformTypes> {
    /** Copies the image to every region it is not in yet (each a RegionChoice: the platform's own name, or a library region it has), and waits until it is in all of them. */
    copyImage(image: Ref<ServerImage<T>>, regions: Array<RegionChoice<T>>, o?: WaitOptions): Promise<ServerImage<T>>;
}

/**
 * Volumes: storage of the account's own that outlives the servers that mount it
 * (a network volume, a shared filesystem, a block volume), where model weights
 * and data stay between servers. A server mounts them when it is created
 * (CreateServerOptions.mounts), and deleteServer leaves them.
 */
export interface IVolumes<T extends PlatformTypes = PlatformTypes> {
    /**
     * The account's volumes, every one of them: the account may hold volumes
     * that are not yours to mount or delete, so pick yours by name.
     */
    listVolumes(): Promise<Volume<T>[]>;
    /** The volume as it is now; null when the provider has no such volume. */
    getVolume(volume: Ref<Volume<T>>): Promise<Volume<T> | null>;
    /** An empty volume in `region`, once it can be mounted. It bills until deleteVolume, mounted or not. */
    createVolume(options: CreateVolumeOptions<T>): Promise<Volume<T>>;
    /**
     * Deletes the volume and its data, and waits until it is gone where the
     * platform deletes it in the background. One a server still holds is
     * refused: delete the server first.
     */
    deleteVolume(volume: Ref<Volume<T>>, o?: WaitOptions): Promise<void>;
}

/**
 * Attach a volume (IVolumes) to a server that runs, and detach it again,
 * without recreating the server: a volume of a kind that
 * `capabilities.volumeAttach` says can be. Both calls refuse one of any other
 * kind (NotSupportedError).
 */
export interface IVolumeAttach<T extends PlatformTypes = PlatformTypes> {
    /**
     * Attaches the volume, which must be in the server's region and, where it
     * is a block device, held by no other server; waits until it is attached.
     * Attaching a volume the server holds already succeeds. It is the server's
     * disk from then on, and the server's to mount: only a volume named at the
     * create (`mounts`) is mounted for it. It outlives the server all the same.
     */
    attachVolume(volume: Ref<Volume<T>>, server: Ref<Server<T>>, o?: WaitOptions): Promise<void>;
    /** Detaches it, and waits until it is free. Idempotent: a volume the server does not hold is left as it is. */
    detachVolume(volume: Ref<Volume<T>>, server: Ref<Server<T>>, o?: WaitOptions): Promise<void>;
}

// ── how each capability behaves on a platform ────────────────────────────

export type ComputeTraits = {
    /** What a server is: a VM boots an OS image; a container runs a registry image on the host's driver, and has no init system, firewall or kernel of its own. */
    kind: 'vm' | 'container',
    /** It rents machines with GPUs. */
    gpu: boolean,
    /** It rents machines without GPUs (a VPS). */
    cpu: boolean,
};

export type PowerTraits = {
    /** What a stopped server bills: its disk only, or as if running. */
    stoppedBilling: 'storage' | 'full',
    /** What a stop does to the server's own disk: it is there at the next start, or the server starts from its image again (RunPod), its volumes alone kept. */
    disk: 'kept' | 'wiped',
};

export type SSHKeyTraits = {
    /**
     * What a registered key opens. The keys createServer names (`sshKeys`)
     * always log in, on every platform; what differs, and cannot be made the
     * same, is what else a key does:
     * - 'server': nothing. A server takes the keys it was created with and no
     *   other, and deleting one from the account changes nothing on it.
     * - 'account': every server of the account (Scaleway: of the Project), which
     *   reads the account's keys at each boot. Naming keys at a create only
     *   checks that the account holds them, and one deleted from the account is
     *   gone from its servers at their next boot, the login with it: so
     *   ServerProvisioner keeps the key it registered there, for the caller to
     *   delete once the server is.
     */
    scope: 'server' | 'account',
};

export type ImageTraits = {
    /** 'region': an image boots only in the regions it is in; 'global': anywhere. */
    scope: 'region' | 'global',
};

export type ServerlessTraits = {
    /** Workers with GPUs can be asked for (an offer with a GPU). */
    gpu: boolean,
    /** Workers without GPUs can be asked for. */
    cpu: boolean,
    /** It takes `container.registryAuth` for a private image. */
    registryAuth: boolean,
};

export type ImageImportTraits = {
    /** The file formats it reads. */
    formats: readonly DiskImageFormat[],
    /** Compressions it reads the file in, besides none. */
    compressions: readonly ('gzip' | 'bzip2')[],
    /** The largest file it takes, uncompressed (GB). */
    maxGb: number,
};

/** The sizes of one kind of volume on a platform. */
export type VolumeKindTraits = {
    /** 'fixed': sized when it is made (CreateVolumeOptions.sizeGb, within minGb-maxGb); 'elastic': it grows as it fills. */
    size: 'fixed' | 'elastic',
    /** The smallest it is made, where it is sized (GB). */
    minGb?: number,
    /** The largest it is made, where the platform says (GB). */
    maxGb?: number,
};

/**
 * The volumes a platform makes, by kind: `block`, a block device one server
 * holds at a time; `shared`, a filesystem many servers mount at once. Where it
 * makes both, createVolume's `shared` picks (default: block).
 */
export type VolumeTraits =
    | { block: VolumeKindTraits, shared?: VolumeKindTraits }
    | { block?: VolumeKindTraits, shared: VolumeKindTraits };

/**
 * Which kinds of its volumes a platform attaches to a server that runs, and
 * detaches from it. A volume of a kind it does not (false) reaches a server
 * another way: named at the create (CreateServerOptions.mounts), or mounted over
 * the network by the server itself, as a share of DigitalOcean's is.
 */
export type VolumeAttachTraits = {
    /** A block device, which one server holds at a time. */
    block: boolean,
    /** A filesystem many servers mount at once. */
    shared: boolean,
};

/** Each capability's facts on a platform: what its `capabilities` descriptor holds under that capability's name. */
export type CapabilityTraits = {
    compute: ComputeTraits,
    power: PowerTraits,
    restart: {},
    logs: {},
    sshKeys: SSHKeyTraits,
    images: ImageTraits,
    imageCopy: {},
    imageImport: ImageImportTraits,
    volumes: VolumeTraits,
    volumeAttach: VolumeAttachTraits,
    serverless: ServerlessTraits,
};

export type CapabilityName = keyof CapabilityTraits;

/** What a provider can do (its keys) and how (its values): a provider's `capabilities`. */
export type CapabilityDescriptor = { readonly [K in CapabilityName]?: Readonly<CapabilityTraits[K]> };

/** The interface each capability name stands for, on a platform's types. */
export interface CapabilityInterfaces<T extends PlatformTypes = PlatformTypes> {
    compute: ICompute<T>;
    power: IPower<T>;
    restart: IRestart<T>;
    logs: ILogs<T>;
    sshKeys: ISSHKeys<T>;
    images: IImages<T>;
    imageCopy: IImageCopy<T>;
    imageImport: IImageImport<T>;
    volumes: IVolumes<T>;
    volumeAttach: IVolumeAttach<T>;
    serverless: IServerless<T>;
}

/** The methods each capability adds: a provider declaring it has them all, one not declaring it has none. */
export const CAPABILITY_METHODS = Object.freeze({
    compute: ['listOffers', 'createServer', 'getServer', 'listServers', 'deleteServer', 'waitForServer', 'waitUntilRunning', 'getServerCost'],
    power: ['stopServer', 'startServer'],
    restart: ['restartServer'],
    logs: ['getServerLogs'],
    sshKeys: ['listSSHKeys', 'addSSHKey', 'deleteSSHKey'],
    images: ['listImages', 'getImage', 'createImage', 'deleteImage'],
    imageCopy: ['copyImage'],
    imageImport: ['importImage'],
    volumes: ['listVolumes', 'getVolume', 'createVolume', 'deleteVolume'],
    volumeAttach: ['attachVolume', 'detachVolume'],
    serverless: ['listEndpointOffers', 'listEndpoints', 'getEndpoint', 'createEndpoint', 'deleteEndpoint', 'requestEndpoint'],
} as const satisfies { readonly [K in CapabilityName]: ReadonlyArray<keyof CapabilityInterfaces[K]> });

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;

/**
 * Every interface a descriptor declares, as one type: what a provider class
 * `implements`, so that declaring a capability without its methods does not compile.
 *
 *     const CAPABILITIES = { compute: {...}, sshKeys: {...}, power: {...} } as const satisfies CapabilityDescriptor;
 *     class Acme extends BaseProvider<AcmeTypes> implements ProviderCapabilities<AcmeTypes, typeof CAPABILITIES> { ... }
 */
export type ProviderCapabilities<T extends PlatformTypes, D extends CapabilityDescriptor> =
    UnionToIntersection<{ [K in keyof D & CapabilityName]: CapabilityInterfaces<T>[K] }[keyof D & CapabilityName]>;

/** Anything that says what it can do: every provider. */
export interface Capable {
    readonly id: string;
    readonly capabilities: CapabilityDescriptor;
}

/** The platform types a provider was written for (its ICompute's), else the defaults. */
export type TypesOf<P> = P extends ICompute<infer T> ? T : PlatformTypes;

/**
 * `P`, known to have capability `C`: its methods, and its traits in
 * `capabilities`. A union of providers is narrowed provider by provider, each
 * with its own platform's types: a call on it takes what every one of them
 * takes (a region all of them have, which is seldom one), as a union's
 * createServer does. Narrow it to one (by `id`) to use that one's.
 */
export type With<P, C extends CapabilityName> = P extends unknown
    ? P & CapabilityInterfaces<TypesOf<P>>[C] & { readonly capabilities: { readonly [K in C]: Readonly<CapabilityTraits[K]> } }
    : never;

/** Whether `p` has capability `c`; when it does, `p` is typed with that capability's methods and traits. */
export function supports<P extends Capable, C extends CapabilityName>(p: P, c: C): p is With<P, C> {
    return p.capabilities[c] !== undefined;
}

/** `p` with capability `c`, or NotSupportedError naming what it lacks. */
export function requireCapability<P extends Capable, C extends CapabilityName>(p: P, c: C): With<P, C> {
    if (!supports(p, c)) throw new NotSupportedError(p.id, `the "${c}" capability (${CAPABILITY_METHODS[c].join(', ')})`);
    return p;
}

/** The capability names a descriptor declares, in CAPABILITY_METHODS order. */
export function capabilityNames(d: CapabilityDescriptor): CapabilityName[] {
    return (Object.keys(CAPABILITY_METHODS) as CapabilityName[]).filter((c) => d[c] !== undefined);
}
