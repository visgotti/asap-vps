// The provider registry: every shipped provider by id, built from its settings
// or its key, and the environment variables asap-vps reads those from.

import { readFileSync } from 'fs';
import { join } from 'path';
import { supports } from '../capabilities';
import type { CreateServerOptions, Server } from '../types';
import { BaseProvider } from '../Core/BaseProvider';
import { LambdaCloud } from './LambdaCloud/LambdaCloud';
import { createProvider, isProviderId, PROVIDERS, providerParams, providersFromEnv, providersWith } from './registry';
import type { Provider, ProviderParamsOf } from './registry';
import { Scaleway } from './Scaleway/Scaleway';

describe('provider registry', () => {
    it('builds every registered provider by id, and each reports that id', () => {
        expect(Object.keys(PROVIDERS).sort()).toEqual(['digitalocean', 'lambda', 'runpod', 'scaleway', 'vast']);
        for (const [id, info] of Object.entries(PROVIDERS)) {
            const p = createProvider(id, `${id}-key`);
            expect(p).toBeInstanceOf(BaseProvider);
            expect([p.id, info.id, p.api.apiKey]).toEqual([id, id, `${id}-key`]);
            // What it can do is known without building one, and is what the class says.
            expect(info.capabilities).toBe(p.capabilities);
        }
    });

    it('is typed per id: the class it builds, with exactly its capabilities', () => {
        const lambda = createProvider('lambda', 'k');
        expect(lambda).toBeInstanceOf(LambdaCloud);
        // @ts-expect-error Lambda has no stop: its class has no stopServer to call.
        expect(lambda.stopServer).toBeUndefined();
        const any = createProvider(String('runpod'), 'k');
        // @ts-expect-error A provider by a name only known at run time is any provider: narrow it first.
        expect(typeof any.stopServer).toBe('function');
        if (supports(any, 'power')) expect(any.capabilities.power.stoppedBilling).toBe('storage');
        expect(isProviderId('runpod')).toBe(true);
        expect(isProviderId('toString')).toBe(false);
    });

    it('takes each provider\'s own settings, typed by its id: Scaleway\'s Project, RunPod\'s cloud, Vast\'s floors; another provider\'s are not its', () => {
        const scaleway = createProvider('scaleway', { apiKey: 'k', projectId: '11111111-1111-4111-8111-111111111111', zones: ['fr-par-2'] });
        expect([scaleway.api.projectId, scaleway.api.zones]).toEqual(['11111111-1111-4111-8111-111111111111', ['fr-par-2']]);
        expect(createProvider('runpod', { apiKey: 'k', cloud: 'COMMUNITY' }).cloud).toBe('COMMUNITY');
        expect(createProvider('vast', { apiKey: 'k', verifiedOnly: false, minReliability: 0.5 })).toMatchObject({ verifiedOnly: false, minReliability: 0.5 });
        expect(createProvider('lambda', { apiKey: 'k' }).api.apiKey).toBe('k');
        // @ts-expect-error Lambda has no Project: that is Scaleway's setting.
        createProvider('lambda', { apiKey: 'k', projectId: 'p' });
        // @ts-expect-error RunPod's clouds are SECURE and COMMUNITY.
        createProvider('runpod', { apiKey: 'k', cloud: 'PUBLIC' });
        const settings: ProviderParamsOf<'scaleway'> = { apiKey: 'k', accessKey: 'SCW123' };
        expect(createProvider('scaleway', settings)).toBeInstanceOf(Scaleway);
        // A provider by a name only known at run time takes what every provider does.
        expect(createProvider(String('scaleway'), { apiKey: 'k' }).api.apiKey).toBe('k');
    });

    it('an id that may be any of several builds a provider as code written for all of them takes one', () => {
        const id = (['lambda', 'runpod'] as const)[Number('0')];
        const p = createProvider(id, 'k');
        const any: Provider = p;
        expect(any.id).toBe('lambda');
        // @ts-expect-error which one it is is not known: narrow it first (supports)
        expect(p.stopServer).toBeUndefined();
        // What every one of them takes, it takes.
        const create: (o: CreateServerOptions) => Promise<Server> = p.createServer.bind(p);
        expect(typeof create).toBe('function');
    });

    describe('with no settings given, createProvider reads them from the environment', () => {
        const before = { ...process.env };
        afterEach(() => {
            process.env = { ...before };
        });

        it('its key, and each other setting it takes; a setting given is all there is', () => {
            Object.assign(process.env, { SCW_SECRET_KEY: 'scw-key', SCW_DEFAULT_PROJECT_ID: '11111111-1111-4111-8111-111111111111', SCW_ZONES: 'fr-par-2', RUNPOD_API_KEY: 'rp' });
            const scaleway = createProvider('scaleway');
            expect([scaleway.api.apiKey, scaleway.api.projectId, scaleway.api.zones]).toEqual(['scw-key', '11111111-1111-4111-8111-111111111111', ['fr-par-2']]);
            expect(createProvider(String('runpod')).api.apiKey).toBe('rp');
            // A key given is the key: the environment's settings are not mixed into it.
            expect(createProvider('scaleway', 'other').api.projectId).toBeUndefined();
        });

        it('says which variable holds the key where it is not set', () => {
            delete process.env.RUNPOD_API_KEY;
            process.env.SCW_SECRET_KEY = ' ';
            expect(() => createProvider('runpod')).toThrow(new Error('no API key for RunPod: set RUNPOD_API_KEY, or pass it to createProvider'));
            expect(() => createProvider('scaleway')).toThrow(new Error('no API key for Scaleway: set SCW_SECRET_KEY, or pass it to createProvider'));
            // An id it does not know is what is wrong, not its key.
            expect(() => createProvider('fly')).toThrow(/^unknown provider "fly"/);
        });
    });

    it('finds the providers that have every capability asked for, from their descriptors', () => {
        expect(providersWith('images').sort()).toEqual(['digitalocean', 'scaleway', 'vast']);
        expect(providersWith('images', 'imageCopy').sort()).toEqual(['digitalocean', 'scaleway']);
        expect(providersWith('logs').sort()).toEqual(['runpod', 'vast']);
        expect(providersWith('power').sort()).toEqual(['digitalocean', 'runpod', 'scaleway', 'vast']);
        expect(providersWith('compute', 'sshKeys', 'restart')).toHaveLength(5);
        // Every platform with storage that outlives its servers (Vast's on one machine).
        expect(providersWith('volumes')).toEqual(['digitalocean', 'runpod', 'vast', 'lambda', 'scaleway']);
        expect(providersWith('volumes', 'images').sort()).toEqual(['digitalocean', 'scaleway', 'vast']);
    });

    it('the README\'s examples of providersWith say what it answers', () => {
        const readme = readFileSync(join(__dirname, '../../README.md'), 'utf8');
        // providersWith("images", "imageCopy");   // ['digitalocean', 'scaleway']: ...
        const examples = [...readme.matchAll(/^providersWith\(([^)]*)\);\s*\/\/ (\[[^\]]*\])/gm)];
        expect(examples.length).toBeGreaterThanOrEqual(2);
        for (const [, asked, said] of examples) {
            expect([asked, JSON.parse(said.replace(/'/g, '"'))]).toEqual([asked, providersWith(...JSON.parse(`[${asked}]`) as Parameters<typeof providersWith>)]);
        }
    });

    it('refuses an id it does not know, naming the ones it does', () => {
        expect(() => createProvider('fly', 'k')).toThrow(/unknown provider "fly" \(asap-vps has digitalocean, runpod, vast, lambda, scaleway\)/);
        // Names every object has are not providers.
        for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
            expect(() => createProvider(id, 'k')).toThrow(/unknown provider/);
            expect(() => providersFromEnv({ undefined: 'k' }, [id])).toThrow(/unknown provider/);
        }
    });

    it('builds from an environment only the providers with a key set', () => {
        const ps = providersFromEnv({ RUNPOD_API_KEY: 'rp', DIGITAL_OCEAN_API_KEY: '  ', VAST_API_KEY: 'va' });
        expect(ps.map((p) => [p.id, p.api.apiKey])).toEqual([['runpod', 'rp'], ['vast', 'va']]);
        expect(providersFromEnv({ RUNPOD_API_KEY: 'rp', VAST_API_KEY: 'va' }, ['vast']).map((p) => p.id)).toEqual(['vast']);
        expect(() => providersFromEnv({}, ['nope'])).toThrow(/unknown provider "nope"/);
    });

    it('names the key variables .env.template lists, one per provider, and the other settings its providers read', () => {
        const template = readFileSync(join(__dirname, '..', '..', '.env.template'), 'utf8');
        for (const info of Object.values(PROVIDERS)) {
            for (const variable of Object.values(info.env)) expect(template).toMatch(new RegExp(`^${variable}=`, 'm'));
        }
        expect(Object.fromEntries(Object.values(PROVIDERS).map((i) => [i.id, i.env]))).toEqual({
            digitalocean: { apiKey: 'DIGITAL_OCEAN_API_KEY' }, runpod: { apiKey: 'RUNPOD_API_KEY' }, vast: { apiKey: 'VAST_API_KEY' }, lambda: { apiKey: 'LAMBDA_API_KEY' },
            scaleway: { apiKey: 'SCW_SECRET_KEY', projectId: 'SCW_DEFAULT_PROJECT_ID', zones: 'SCW_ZONES', accessKey: 'SCW_ACCESS_KEY' },
        });
    });

    it('hands a provider the other settings the environment has for it, and only with its key', () => {
        const env = { SCW_SECRET_KEY: ' scw-key ', SCW_DEFAULT_PROJECT_ID: '11111111-1111-4111-8111-111111111111', SCW_ZONES: 'fr-par-2, pl-waw' };
        const [scaleway] = providersFromEnv(env, ['scaleway']) as Scaleway[];
        expect([scaleway.api.apiKey, scaleway.api.projectId, scaleway.api.zones]).toEqual(['scw-key', env.SCW_DEFAULT_PROJECT_ID, ['fr-par-2', 'pl-waw-1', 'pl-waw-2', 'pl-waw-3']]);
        // A setting without its key configures nothing; a setting that is empty is left out.
        expect(providersFromEnv({ SCW_DEFAULT_PROJECT_ID: env.SCW_DEFAULT_PROJECT_ID }, ['scaleway'])).toEqual([]);
        expect(providerParams('scaleway', { SCW_SECRET_KEY: 'k', SCW_DEFAULT_PROJECT_ID: '  ', SCW_ZONES: '' })).toEqual({ apiKey: 'k' });
        // A provider with no extra settings takes the key alone.
        expect(providerParams('runpod', { RUNPOD_API_KEY: 'rp', SCW_DEFAULT_PROJECT_ID: 'x' })).toEqual({ apiKey: 'rp' });
        // None at all without the key.
        expect(providerParams('scaleway', { SCW_DEFAULT_PROJECT_ID: 'x' })).toBeUndefined();
        expect(() => providerParams('fly', {})).toThrow(/^unknown provider "fly"/);
    });
});
