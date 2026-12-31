// Lambda Cloud over its REST API (https://cloud.lambda.ai/api/v1, spec
// /api/v1/openapi.json read 2026-09-29). VMs that boot with the NVIDIA stack
// installed (Lambda Stack); every instance type lists the regions with capacity
// right now. There is no stop: an instance runs until it is terminated, so
// LambdaCloud has no power capability, and no images. What outlives an
// instance is a filesystem: shared storage in one region, mounted at launch by
// any number of instances there. The API allows about one request per second,
// and one launch per 12 s.

import type { CapabilityDescriptor, ProviderCapabilities } from '../../capabilities';
import { BaseProvider } from '../../Core/BaseProvider';
import { authorizeKeysScript, computeKind, filterOffers, findSSHKey, isKind, pickSSHKeys, readOfferQuery, timeLeft, waitOf } from '../../Core/utils';
import { falseIfNotFound, NotFoundError, nullIfNotFound, ProviderError } from '../../errors';
import type {
    CreateServerOptions, CreateVolumeOptions, Offer, OfferQuery, ProviderParams, Ref, Server, ServerListOptions, SSHKey, Volume, VolumeMount, WaitOptions,
} from '../../types';
import { LambdaApi } from './api';
import { LAMBDA_BILLING, LAMBDA_ENUMS, LAMBDA_ID, LAMBDA_MOUNT_PATH, LAMBDA_SSH_USER, toOffer, toServer, toSSHKey, toVolume } from './mappers';
import type { LambdaFilesystem, LambdaInstance, LambdaInstanceTypes, LambdaSSHKeyData, LambdaTag, LambdaTypes } from './types';

/** What Lambda can do, and how: no stop, and no images of a server. */
export const LAMBDA_CAPABILITIES = {
    compute: { kind: 'vm', gpu: true, cpu: false },
    restart: {},
    sshKeys: { scope: 'server' },
    // Filesystems: any number of instances in its region mount one, at launch; it grows as it fills.
    volumes: { shared: { size: 'elastic' } },
} as const satisfies CapabilityDescriptor;

type Caps = typeof LAMBDA_CAPABILITIES;

export class LambdaCloud extends BaseProvider<LambdaTypes, LambdaApi> implements ProviderCapabilities<LambdaTypes, Caps> {
    static readonly capabilities: Caps = LAMBDA_CAPABILITIES;
    readonly id = LAMBDA_ID;
    readonly capabilities: Caps = LAMBDA_CAPABILITIES;
    protected readonly enums = LAMBDA_ENUMS;

    /** Lambda's limits on a launch (spec 1.10.0): names, and tag keys and values. */
    static readonly MAX_NAME = 64;
    static readonly TAG_KEY = /^[a-z][a-z0-9-:]{1,54}$/;
    /** Billed in one-minute steps from the first passed health check to termination. */
    static readonly BILLING = LAMBDA_BILLING;

    constructor(params: ProviderParams | string) {
        super(new LambdaApi(params));
    }

    public async listOffers(query: OfferQuery = {}): Promise<Offer<LambdaTypes>[]> {
        // Every instance type it rents has GPUs: a question about machines without them, or no country allowed, has no answer here.
        const read = readOfferQuery(query);
        if (read.matchesNone || read.kind === 'cpu' || query.gpuCount === 0) return [];
        const { data } = await this.api.call<{ data: LambdaInstanceTypes }>('GET', '/api/v1/instance-types');
        return filterOffers(Object.values(data ?? {}).filter((t) => t.instance_type?.specs?.gpus > 0).map(toOffer), query);
    }

    /**
     * An instance of the offer's type. Lambda's launch takes exactly one SSH
     * key: the first of `sshKeys`, the others being added for the same login
     * (ubuntu) by cloud-init at the first boot. Its default image is the latest
     * Lambda Stack, and `{ os, cuda }` Lambda Stack on that Ubuntu; an `image` by
     * Lambda's own name is an image id or an image family. A tag is `key` or
     * `key=value`, in Lambda's format. A filesystem is mounted under /home,
     * /lambda/nfs or /data, and nowhere else.
     */
    public async createServer(o: CreateServerOptions<LambdaTypes>): Promise<Server<LambdaTypes>> {
        const rented = this.offerOf(o);
        const type = rented.id;
        const asked = this.regionName(o.region);
        const keys = this.keysOf(o);
        // The compiler asks for one; code typed for any provider may still leave it out.
        if (!keys.length) throw new ProviderError(this.id, 'Lambda requires an SSH key (sshKeys): its launch takes exactly one');
        if (o.name.length > LambdaCloud.MAX_NAME) throw new ProviderError(this.id, `an instance name is at most ${LambdaCloud.MAX_NAME} characters`);
        const tags = (o.tags ?? []).map((t) => this.tagOf(t));
        const { own, spec } = this.imageOf(o.image);
        const ref = own ?? (spec && this.imageName(spec.os, spec.cuda !== undefined));
        const image = ref ? (/^([0-9a-f]{32}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(ref) ? { id: ref } : { family: ref }) : undefined;
        await this.checkFixedDisk(o, rented.read);
        const mounts = await this.filesystemMounts(o.mounts);
        const region = await this.placeOf(asked, rented, mounts.slice(0, 1).map((m) => m.region));
        const away = mounts.find((m) => m.region !== region);
        if (away) throw new ProviderError(this.id, `filesystem ${away.name} is in ${away.region}: an instance in ${region} cannot mount it`);
        const [first, ...others] = pickSSHKeys(await this.listSSHKeys(), keys, this.id);
        const userData = this.userDataWith(o, {
            gpu: rented.offer ? rented.offer.gpuCount > 0 : type.startsWith('gpu_'),
            own: [others.length ? `#!/bin/sh\n${authorizeKeysScript(others.map((k) => k.publicKey), LAMBDA_SSH_USER)}` : undefined],
            paths: mounts.map((m) => m.path),
        });
        const { data } = await this.api.call<{ data: { instance_ids: string[] } }>('POST', '/api/v1/instance-operations/launch', {
            region_name: region,
            instance_type_name: type,
            // By name: Lambda takes no id there.
            ssh_key_names: [first.name],
            name: o.name,
            ...(image ? { image } : {}),
            ...(userData ? { user_data: userData } : {}),
            ...(tags.length ? { tags } : {}),
            ...(mounts.length ? { file_system_mounts: mounts.map((m) => ({ file_system_id: m.id, mount_point: m.path })) } : {}),
            ...o.providerOptions,
        });
        const id = data?.instance_ids?.[0];
        if (!id) throw new ProviderError(this.id, 'the launch returned no instance id');
        // Not listed yet: what the launch said, as the instance it is.
        const launched = { id, name: o.name, status: 'booting', ssh_key_names: [first.name], region: { name: region, description: '' }, tags } as LambdaInstance;
        return (await this.getServer(id).catch(() => null)) ?? { ...toServer(launched), offerId: type };
    }

    public async getServer(server: Ref<Server<LambdaTypes>>): Promise<Server<LambdaTypes> | null> {
        const found = await nullIfNotFound(this.api.call<{ data: LambdaInstance }>('GET', `/api/v1/instances/${encodeURIComponent(this.idOf(server, 'server'))}`));
        return found ? toServer(found.data) : null;
    }

    /** The account's instances, with GPUs or without unless `kind` says which. */
    public async listServers(options: ServerListOptions = {}): Promise<Server<LambdaTypes>[]> {
        const kind = computeKind(options.kind);
        const { data } = await this.api.call<{ data: LambdaInstance[] }>('GET', '/api/v1/instances');
        // An instance whose type is not reported is kept as one with GPUs: Lambda's are.
        return (data ?? []).filter((i) => isKind(i.instance_type?.specs?.gpus ?? 1, kind)).map(toServer);
    }

    protected async removeServer(id: string): Promise<void> {
        // Terminating twice is harmless, so this POST may be retried.
        await falseIfNotFound(this.api.call('POST', '/api/v1/instance-operations/terminate', { instance_ids: [id] }, true));
    }

    /** A filesystem reads as in use for a while after the instance that mounted it is gone (seen live), and deleteVolume is refused till then. */
    protected override async letGo(id: string): Promise<(o: WaitOptions) => Promise<void>> {
        const mounted = ((await this.getServer(id).catch(() => null))?.mounts ?? []).map((m) => m.volumeId);
        return async (o) => {
            if (mounted.length) await this.released(mounted, o, id);
        };
    }

    /**
     * Restarts the instance, and waits until it runs again (waitUntilRestarted):
     * its health checks may fail while it reboots (`unhealthy`, which reads as
     * an error), which is waited through.
     */
    public async restartServer(server: Ref<Server<LambdaTypes>>, o: WaitOptions = {}): Promise<void> {
        const id = this.idOf(server, 'server');
        const wait = waitOf(o, {});
        await this.api.call('POST', '/api/v1/instance-operations/restart', { instance_ids: [id] });
        await this.waitUntilRestarted(id, wait, ['error']);
    }

    // ── volumes ──────────────────────────────────────────────────────────

    /** The account's filesystems, in every region. */
    public async listVolumes(): Promise<Volume<LambdaTypes>[]> {
        return (await this.filesystems()).map(toVolume);
    }

    /** Lambda reads filesystems only as a list: this is a lookup in it. */
    public async getVolume(volume: Ref<Volume<LambdaTypes>>): Promise<Volume<LambdaTypes> | null> {
        const id = this.idOf(volume, 'volume');
        const f = (await this.filesystems()).find((x) => x.id === id);
        return f ? toVolume(f) : null;
    }

    /**
     * A filesystem in `region`, mounted at /lambda/nfs/<name> unless a mount
     * says otherwise. It has no size: it grows as it fills, and bills for what
     * it holds until deleteVolume. Its name is 1-60 characters (a letter, then
     * letters, digits and dashes), unique in the account.
     */
    public async createVolume(o: CreateVolumeOptions<LambdaTypes>): Promise<Volume<LambdaTypes>> {
        this.volumeOf(o);
        if (!/^[a-zA-Z][0-9a-zA-Z-]{0,59}$/.test(o.name)) throw new ProviderError(this.id, `filesystem name "${o.name}": 1-60 characters, a letter then letters, digits and dashes`);
        const { data } = await this.api.call<{ data: LambdaFilesystem }>('POST', '/api/v1/filesystems', { name: o.name, region: this.regionName(o.region), ...o.providerOptions });
        return toVolume(data);
    }

    /**
     * One a live instance mounts is refused (filesystems/filesystem-in-use):
     * terminate the instance first. One that reads as in use with no live
     * instance mounting it (Lambda lets go of a filesystem a while after its
     * instance is gone) is waited for, up to `o.timeoutMs`, then deleted.
     */
    public async deleteVolume(volume: Ref<Volume<LambdaTypes>>, o: WaitOptions = {}): Promise<void> {
        const id = this.idOf(volume, 'volume');
        const remove = () => falseIfNotFound(this.api.call('DELETE', `/api/v1/filesystems/${encodeURIComponent(id)}`));
        try {
            await remove();
        } catch (e) {
            if (!(e instanceof ProviderError) || e.code !== 'filesystems/filesystem-in-use' || (await this.liveMounts()).has(id)) throw e;
            await this.released([id], o);
            await remove();
        }
    }

    // ── SSH keys ─────────────────────────────────────────────────────────

    public async listSSHKeys(): Promise<SSHKey<LambdaTypes>[]> {
        const { data } = await this.api.call<{ data: LambdaSSHKeyData[] }>('GET', '/api/v1/ssh-keys');
        return (data ?? []).map(toSSHKey);
    }

    public async addSSHKey(publicKey: string, name: string): Promise<SSHKey<LambdaTypes>> {
        const existing = findSSHKey(await this.listSSHKeys(), publicKey);
        if (existing) return existing;
        if (!name || name.length > LambdaCloud.MAX_NAME) throw new ProviderError(this.id, `an SSH key name is 1-${LambdaCloud.MAX_NAME} characters`);
        const { data } = await this.api.call<{ data: LambdaSSHKeyData }>('POST', '/api/v1/ssh-keys', { name, public_key: publicKey.trim() });
        return toSSHKey(data);
    }

    public async deleteSSHKey(key: Ref<SSHKey<LambdaTypes>>): Promise<void> {
        await falseIfNotFound(this.api.call('DELETE', `/api/v1/ssh-keys/${encodeURIComponent(this.idOf(key, 'SSH key'))}`));
    }

    // ── helpers ──────────────────────────────────────────────────────────

    /** A tag as Lambda takes one, `key` or `key=value`; one it does not take is refused here, by name. */
    private tagOf(tag: string): LambdaTag {
        const [key, ...value] = tag.split('=');
        const t = { key, value: value.join('=') };
        if (!LambdaCloud.TAG_KEY.test(key) || key.startsWith('lambda-ai-') || t.value.length > 128) {
            throw new ProviderError(this.id, `tag "${tag}": a key is 2-55 of a-z 0-9 - : starting with a letter (not lambda-ai-), a value at most 128 characters`);
        }
        return t;
    }

    /** Until none of `ids` reads as in use but by a live instance that mounts it. */
    private async released(ids: string[], o: WaitOptions, by?: string): Promise<void> {
        await this.poll(async () => {
            const [all, held] = await Promise.all([this.filesystems(), this.liveMounts()]);
            return all.filter((f) => ids.includes(f.id) && f.is_in_use && !held.has(f.id)).map((f) => f.name);
        }, (stuck) => stuck.length === 0, {
            ...waitOf(o, { timeoutMs: 5 * 60_000, intervalMs: 10_000 }),
            what: `filesystem(s) to be let go${by ? ` by instance ${by}` : ''}`, describe: (stuck) => `${stuck.join(', ')} in use, by no live instance`,
        });
    }

    /** The filesystems the account's live instances mount. */
    private async liveMounts(): Promise<Set<string>> {
        const live = (await this.listServers()).filter((s) => s.status !== 'terminated');
        return new Set(live.flatMap((s) => (s.mounts ?? []).map((m) => m.volumeId)));
    }

    private async filesystems(): Promise<LambdaFilesystem[]> {
        return (await this.api.call<{ data: LambdaFilesystem[] }>('GET', '/api/v1/filesystems')).data ?? [];
    }

    /** The filesystems a launch mounts (a volume's record is taken at its word, an id is looked up), each at the path asked for or at its own mount point; a path Lambda does not mount at is refused. */
    private async filesystemMounts(asked: Array<VolumeMount<LambdaTypes>> | undefined): Promise<Array<{ id: string, name: string, region: Volume<LambdaTypes>['region'], path: string }>> {
        const mounts = this.mountsOf(asked);
        const known = mounts.every((m) => m.volume) ? [] : await this.filesystems();
        const out: Array<{ id: string, name: string, region: Volume<LambdaTypes>['region'], path: string }> = [];
        for (const m of mounts) {
            const f = m.volume?.raw ?? known.find((x) => x.id === m.id);
            if (!f) throw new NotFoundError(this.id, `no filesystem ${m.id}`);
            const { id, name, region, mountPath } = toVolume(f);
            const path = m.path ?? mountPath;
            if (path.length > 256 || !LAMBDA_MOUNT_PATH.test(path)) throw new ProviderError(this.id, `mount path "${path}": Lambda mounts a filesystem under /home, /lambda/nfs or /data`);
            this.checkFreePath(path, out);
            out.push({ id, name, region, path });
        }
        return out;
    }
}
