// Every provider asap-vps ships, by id: what configuration-driven code (a CLI
// flag, a config file, an orchestrator reading its environment) needs to turn
// "runpod" into a working provider without importing each class by name, and
// to know what each can do before building one. An id written in the code is
// typed: createProvider('lambda') is a LambdaCloud, with no stopServer to call.
// One that is only known at run time gives a Provider, which does what every
// one of them does (servers, and the keys that log in to them);
// `supports(p, 'power')` narrows it to what this one has besides.

import type { CapabilityName } from '../capabilities';
import type { BaseProvider } from '../Core/BaseProvider';
import type { PlatformTypes, ProviderParams } from '../types';
import { DigitalOcean } from './DigitalOcean/DigitalOcean';
import { LambdaCloud } from './LambdaCloud/LambdaCloud';
import { RunPod } from './RunPod/RunPod';
import type { RunPodParams } from './RunPod/types';
import { Scaleway } from './Scaleway/Scaleway';
import type { ScalewayParams } from './Scaleway/types';
import type { VastAIParams } from './VastAI/types';
import { VastAI } from './VastAI/VastAI';

/** Any provider: what code written for all of them takes, with what they all have, servers and SSH keys. Each provider's class is one. */
export type Provider<T extends PlatformTypes = PlatformTypes> = BaseProvider<T>;

export type ProviderInfo<P extends Provider = Provider, A extends ProviderParams = ProviderParams> = {
    /** The provider's `id`, as its records report it. */
    id: P['id'],
    name: string,
    /** What it can do and how: the class's `capabilities`, readable without building one. */
    capabilities: P['capabilities'],
    /** The environment variable each of its settings is read from (createProvider, providersFromEnv): its API key, and what else it takes (Scaleway's Project and zones). */
    env: Readonly<{ apiKey: string } & Partial<Record<keyof A, string>>>,
    /** A provider from its settings (the key and what else this provider takes: `A`), or from its key alone. */
    create(params: A | string): P,
};

const info = <P extends Provider, A extends ProviderParams>(i: ProviderInfo<P, A>) => Object.freeze(i);

export const PROVIDERS = Object.freeze({
    digitalocean: info({ id: 'digitalocean', name: 'DigitalOcean', capabilities: DigitalOcean.capabilities, env: { apiKey: 'DIGITAL_OCEAN_API_KEY' }, create: (p: ProviderParams | string) => new DigitalOcean(p) }),
    runpod: info({ id: 'runpod', name: 'RunPod', capabilities: RunPod.capabilities, env: { apiKey: 'RUNPOD_API_KEY' }, create: (p: RunPodParams | string) => new RunPod(p) }),
    vast: info({ id: 'vast', name: 'Vast.ai', capabilities: VastAI.capabilities, env: { apiKey: 'VAST_API_KEY' }, create: (p: VastAIParams | string) => new VastAI(p) }),
    lambda: info({ id: 'lambda', name: 'Lambda', capabilities: LambdaCloud.capabilities, env: { apiKey: 'LAMBDA_API_KEY' }, create: (p: ProviderParams | string) => new LambdaCloud(p) }),
    // The secret key (X-Auth-Token); the Project is where servers and SSH keys are created.
    scaleway: info({
        id: 'scaleway', name: 'Scaleway', capabilities: Scaleway.capabilities,
        env: { apiKey: 'SCW_SECRET_KEY', projectId: 'SCW_DEFAULT_PROJECT_ID', zones: 'SCW_ZONES', accessKey: 'SCW_ACCESS_KEY' },
        create: (p: ScalewayParams | string) => new Scaleway(p),
    }),
});

export type ProviderId = keyof typeof PROVIDERS;

/** What `createProvider(id)` builds: RunPod for 'runpod', and for an id that may be any of several, a Provider. */
export type ProviderOf<K extends ProviderId> = OneOf<K> extends true ? ReturnType<(typeof PROVIDERS)[K]['create']> : Provider;

/** Whether `K` is one id, not several. */
type OneOf<K, All = K> = K extends unknown ? ([All] extends [K] ? true : false) : never;

/** What `createProvider(id, ...)` takes besides a bare key: the provider's own settings (ScalewayParams for 'scaleway', with its Project and zones, ...). */
export type ProviderParamsOf<K extends ProviderId> = Exclude<Parameters<(typeof PROVIDERS)[K]['create']>[0], string>;

/** The environment as `process.env` has it. */
type Env = Readonly<Record<string, string | undefined>>;

export function isProviderId(id: string): id is ProviderId {
    return Object.prototype.hasOwnProperty.call(PROVIDERS, id);
}

/** A registered provider's entry. Only the registry's own ids: "constructor" or "toString" are not providers. */
export function providerInfo<K extends ProviderId>(id: K): (typeof PROVIDERS)[K];
export function providerInfo(id: string): ProviderInfo;
export function providerInfo(id: string): ProviderInfo {
    if (!isProviderId(id)) throw new Error(`unknown provider "${id}" (asap-vps has ${Object.keys(PROVIDERS).join(', ')})`);
    return PROVIDERS[id] as ProviderInfo;
}

/**
 * What provider `id` is built from, out of `env`: its key and each other
 * setting that is set (ProviderInfo.env names the variables); undefined when
 * the key is not (a provider without a key is not configured).
 */
export function providerParams<K extends ProviderId>(id: K, env?: Env): ProviderParamsOf<K> | undefined;
export function providerParams(id: string, env?: Env): ProviderParams | undefined;
export function providerParams(id: string, env: Env = process.env): ProviderParams | undefined {
    const set = Object.entries(providerInfo(id).env).map(([field, name]) => [field, env[name!]?.trim()]).filter(([, value]) => value);
    const params = Object.fromEntries(set);
    return params.apiKey ? params : undefined;
}

/**
 * A provider by id, from its settings or its key alone, and from the
 * environment (providerParams) when neither is given: createProvider('runpod')
 * is a RunPod with the key RUNPOD_API_KEY holds. Its settings are typed by the
 * id too: createProvider('scaleway', { apiKey, projectId }) takes Scaleway's,
 * and no other provider's.
 */
export function createProvider<K extends ProviderId>(id: K, params?: ProviderParamsOf<K> | string): ProviderOf<K>;
export function createProvider(id: string, params?: ProviderParams | string): Provider;
export function createProvider(id: string, params: ProviderParams | string | undefined = providerParams(id)): Provider {
    const i = providerInfo(id);
    if (params === undefined) throw new Error(`no API key for ${i.name}: set ${i.env.apiKey}, or pass it to createProvider`);
    return i.create(params);
}

/**
 * The providers whose API key is set in `env` (by default every registered
 * one, else just `ids`), each built with its key and the other settings `env`
 * has for it (providerParams). A listed id without a key is skipped, never an
 * error: a deployment configures the providers it has accounts on.
 */
export function providersFromEnv(env: Env = process.env, ids: readonly string[] = Object.keys(PROVIDERS)): Provider[] {
    return ids.flatMap((id) => {
        const params = providerParams(id, env);
        return params ? [providerInfo(id).create(params)] : [];
    });
}

/** The registered providers that have every one of `capabilities` (by their descriptors: nothing is built). */
export function providersWith(...capabilities: CapabilityName[]): ProviderId[] {
    return (Object.keys(PROVIDERS) as ProviderId[]).filter((id) => capabilities.every((c) => providerInfo(id as string).capabilities[c] !== undefined));
}
