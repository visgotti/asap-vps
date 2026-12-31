// RunPod's records as asap-vps reads them, where they are sparse or say
// something unexpected: a field RunPod leaves out is left out (or a stated
// default), never NaN or a crash, and a status word it adds later reads as
// 'unknown'.

import { countryOf, gpuOfferId, parseGpuOfferId, toCpuOffer, toEndpoint, toOffer, toServer, toServerlessCpuOffer, toServerlessGpuOffer, toSSHKey } from './mappers';
import type { RunPodCpuType, RunPodEndpoint, RunPodGpuType, RunPodPod } from './types';

const gpu = (o: Partial<RunPodGpuType> = {}) => ({ id: 'NVIDIA L4', secure: true, community: true, price: { secure: 0.4, community: 0.3, serverless: 0.5 }, ...o }) as RunPodGpuType;
const cpu = (o: Partial<RunPodCpuType> = {}) => ({ id: 'cpu3c', vcpu: { min: 2, max: 8 }, ramGbPerVcpu: 2, price: { securePerVcpu: 0.02, serverlessPerVcpu: 0.03 }, ...o }) as RunPodCpuType;
const pod = (o: Partial<RunPodPod> = {}) => ({ id: 'pod_1', name: 'p', status: 'RUNNING', ...o }) as RunPodPod;
const endpoint = (o: Partial<RunPodEndpoint> = {}) => ({ id: 'ep1', name: 'e', ...o }) as RunPodEndpoint;

describe('RunPod places', () => {
    it('the country of each data center the catalog lists (2026-10-12), from its id; none for an id of another shape', () => {
        const live: Array<[string, string]> = [
            ['AP-IN-1', 'IN'], ['AP-JP-1', 'JP'], ['CA-MTL-1', 'CA'], ['CA-MTL-3', 'CA'], ['EU-CZ-1', 'CZ'], ['EU-FR-1', 'FR'], ['EU-NL-1', 'NL'], ['EU-RO-1', 'RO'], ['EU-SE-1', 'SE'],
            ['EUR-IS-1', 'IS'], ['EUR-IS-5', 'IS'], ['EUR-NO-2', 'NO'], ['OC-AU-1', 'AU'], ['US-CA-2', 'US'], ['US-CO-1', 'US'], ['US-GA-2', 'US'], ['US-IL-1', 'US'], ['US-KS-2', 'US'],
            ['US-MD-1', 'US'], ['US-MO-1', 'US'], ['US-NC-2', 'US'], ['US-NE-1', 'US'], ['US-PA-1', 'US'], ['US-TX-3', 'US'], ['US-TX-4', 'US'], ['US-WA-2', 'US'],
        ];
        expect(live.map(([id]) => countryOf(id))).toEqual(live.map(([, country]) => country));
        // A state of the United States is no country: California is not Canada.
        expect(countryOf('US-CA-2')).toBe('US');
        expect(['', null, undefined, 'XX-RO-1', 'EU-ROM-1', 'EU', 'eu-ro-1', 'EU-ro-1'].map(countryOf)).toEqual(Array(8).fill(undefined));
    });
});

describe('RunPod GPU and CPU offers', () => {
    it('a type its cloud sells but has no price for is no offer', () => {
        expect(toOffer(gpu({ price: { secure: 0, community: 0.3 } } as Partial<RunPodGpuType>), 1, 'SECURE')).toBeNull();
        expect(toOffer(gpu({ price: undefined } as Partial<RunPodGpuType>), 1, 'COMMUNITY')).toBeNull();
    });

    it('memory the catalog does not state is the model\'s known size, else 0; no data centers is no stock', () => {
        expect(toOffer(gpu(), 2, 'SECURE')).toMatchObject({ id: '2x NVIDIA L4', vramGb: 24, gpuCount: 2, pricePerHour: 0.8, regions: [] });
        expect(toOffer(gpu({ id: 'Acme Z9' }), 1, 'SECURE')).toMatchObject({ gpu: 'Acme Z9', vramGb: 0 });
    });

    it('an offer\'s id says how many GPUs it has, but for one; a pod\'s says the same', () => {
        expect([gpuOfferId('NVIDIA L4', 1), gpuOfferId('NVIDIA L4', 8)]).toEqual(['NVIDIA L4', '8x NVIDIA L4']);
        expect(['NVIDIA L4', '8x NVIDIA L4', '12x AMD Instinct MI300X OAM', 'NVIDIA RTX PRO 6000 Blackwell Server Edition MIG 1g.24gb'].map(parseGpuOfferId)).toEqual([
            { type: 'NVIDIA L4', count: 1 }, { type: 'NVIDIA L4', count: 8 }, { type: 'AMD Instinct MI300X OAM', count: 12 }, { type: 'NVIDIA RTX PRO 6000 Blackwell Server Edition MIG 1g.24gb', count: 1 },
        ]);
        expect(toServer(pod({ gpu: { id: 'NVIDIA L4', count: 4 } } as Partial<RunPodPod>))).toMatchObject({ offerId: '4x NVIDIA L4', gpu: 'L4', gpuCount: 4 });
    });

    it('an offer\'s CUDA version is the newest its type has free, by number, whatever order the catalog lists them in', () => {
        const cudaVersions = [{ version: '12.4', available: true }, { version: '12.10', available: true }, { version: '13.0', available: false },
            { version: 'twelve', available: true }, { version: '12.9', available: true }];
        expect(toOffer(gpu({ cudaVersions }), 1, 'SECURE')?.cudaVersion).toBe('12.10');
    });

    it('a CPU flavor with no secure price is no offer; with no data centers, no stock', () => {
        expect(toCpuOffer(cpu({ price: { securePerVcpu: 0 } } as Partial<RunPodCpuType>), 4)).toBeNull();
        expect(toCpuOffer(cpu(), 4)).toMatchObject({ id: 'cpu3c:4', pricePerHour: 0.08, memoryGb: 8, regions: [] });
    });

    it('serverless: an AMD type is an AMD offer; a type in no pool, or with no serverless price, is none; a CPU flavor needs 2 vCPUs and a price', () => {
        expect(toServerlessGpuOffer(gpu({ id: 'AMD Instinct MI300X OAM', manufacturer: 'AMD', pool: 'AMD_192', memory: 192 }))).toMatchObject({ vendor: 'amd', vramGb: 192, pricePerHour: 0.5, regions: [] });
        expect(toServerlessGpuOffer(gpu({ pool: 'ADA_24' }))).toMatchObject({ vendor: 'nvidia', vramGb: 24 });
        expect(toServerlessGpuOffer(gpu({ id: 'Acme Z9', pool: 'X' }))?.vramGb).toBe(0);
        expect(toServerlessGpuOffer(gpu())).toBeNull();
        expect(toServerlessGpuOffer(gpu({ pool: 'ADA_24', price: { secure: 1, community: 1 } } as Partial<RunPodGpuType>))).toBeNull();
        expect(toServerlessCpuOffer(cpu(), 1)).toBeNull();
        expect(toServerlessCpuOffer(cpu({ price: { securePerVcpu: 0.02 } } as Partial<RunPodCpuType>), 4)).toBeNull();
        expect(toServerlessCpuOffer(cpu(), 4)).toMatchObject({ pricePerHour: 0.12, raw: { vcpuCount: 4 } });
    });

    it('serverless: a GPU type is offered in the data centers with stock only, at a price above 0; no price at all is none', () => {
        const pooled = (o: Partial<RunPodGpuType>) => toServerlessGpuOffer(gpu({ pool: 'ADA_24', ...o }));
        expect(pooled({ dataCenters: [{ id: 'US-TX-3', availability: 'HIGH' }, { id: 'EU-RO-1', availability: 'NONE' }] })?.regions).toEqual(['US-TX-3']);
        expect(pooled({ price: { secure: 0.4, community: 0.3, serverless: 0 } })).toBeNull();
        expect(pooled({ price: undefined } as Partial<RunPodGpuType>)).toBeNull();
        expect(toServerlessCpuOffer(cpu({ price: undefined } as Partial<RunPodCpuType>), 4)).toBeNull();
    });
});

describe('RunPod pods', () => {
    it('a status RunPod adds later is unknown; a pod with no GPU or CPU, no data center and no dates says none of them', () => {
        const s = toServer(pod({ status: 'MIGRATING' as RunPodPod['status'] }));
        expect(s).toMatchObject({ status: 'unknown', providerStatus: 'MIGRATING', ports: [] });
        for (const k of ['offerId', 'gpu', 'gpuCount', 'region', 'ip', 'pricePerHour', 'billingStartedAt', 'createdAt'] as const) expect(s[k]).toBeUndefined();
    });

    it('a CPU pod\'s offer is its flavor at its vCPU count', () => {
        expect(toServer(pod({ cpu: { id: 'cpu5c', vcpuCount: 4 } } as Partial<RunPodPod>)).offerId).toBe('cpu5c:4');
    });

    it('a port RunPod has not mapped yet has no public port or address; one with no type is tcp', () => {
        const s = toServer(pod({ runtime: { ports: [{ private: 8888 }, { private: 22, public: 40022, ip: '194.68.245.10', type: 'tcp' }] } } as Partial<RunPodPod>));
        expect(s.ports).toEqual([{ privatePort: 8888, protocol: 'tcp' }, { privatePort: 22, publicPort: 40022, ip: '194.68.245.10', protocol: 'tcp' }]);
        expect(s.ip).toBe('194.68.245.10');
        // Not even as a key without a value.
        expect(s.ports?.[0]).toStrictEqual({ privatePort: 8888, protocol: 'tcp' });
        // A tcp port with an address but no public port yet is no address of the server's.
        expect(toServer(pod({ runtime: { ports: [{ private: 22, public: null, ip: '194.68.245.10', type: 'tcp' }] } } as Partial<RunPodPod>)).ip).toBeUndefined();
    });

    it('billed from its last start while it is not stopped; a date RunPod garbles is no date', () => {
        const at = '2026-10-01T00:00:00Z';
        expect(toServer(pod({ startedAt: at, createdAt: at })).billingStartedAt).toBe(Date.parse(at));
        expect(toServer(pod({ status: 'EXITED', startedAt: at })).billingStartedAt).toBeUndefined();
        expect(toServer(pod({ startedAt: 'soon', createdAt: 'yesterday' }))).toMatchObject({ billingStartedAt: undefined, createdAt: undefined });
    });
});

describe('RunPod keys', () => {
    it('a line of the key list this parser cannot read is no key (null): nothing addresses it', () => {
        expect(toSSHKey('ssh-ed25519 not-base64! old-laptop')).toBeNull();
    });
});

describe('RunPod serverless endpoints', () => {
    it('its URL: the one RunPod gives, else the load balancer\'s host or the queue API\'s path', () => {
        expect(toEndpoint(endpoint({ requestUrls: { base: 'https://ep1.api.runpod.ai/' } } as Partial<RunPodEndpoint>)).url).toBe('https://ep1.api.runpod.ai');
        expect(toEndpoint(endpoint({ type: 'LOAD_BALANCER' })).url).toBe('https://ep1.api.runpod.ai');
        expect(toEndpoint(endpoint()).url).toBe('https://api.runpod.ai/v2/ep1');
    });

    it('its port: PORT, else its first http port, else 80', () => {
        expect(toEndpoint(endpoint({ env: { PORT: '8000' }, ports: ['9000/http'] })).port).toBe(8000);
        expect(toEndpoint(endpoint({ ports: ['9000/http'] })).port).toBe(9000);
        expect(toEndpoint(endpoint({ ports: ['22/tcp'] })).port).toBe(80);
        expect(toEndpoint(endpoint()).port).toBe(80);
    });

    it('a GPU endpoint\'s offer is the type the library noted in its environment; one it did not make says none', () => {
        const pool = { gpu: { pools: ['ADA_24'], count: 1 } } as Partial<RunPodEndpoint>;
        expect(toEndpoint(endpoint({ ...pool, env: { ASAP_VPS_OFFER: 'NVIDIA GeForce RTX 4090' } })).offerId).toBe('NVIDIA GeForce RTX 4090');
        expect(toEndpoint(endpoint(pool)).offerId).toBeUndefined();
    });

    it('what RunPod leaves out: a queue endpoint, no image, no workers, no region unless it names exactly one, no date', () => {
        const e = toEndpoint(endpoint({ createdAt: 'later' }));
        expect(e).toMatchObject({ providerStatus: 'QUEUE', image: '', minWorkers: 0, maxWorkers: 0, status: 'ready', createdAt: undefined });
        for (const k of ['offerId', 'region', 'idleTimeoutSeconds'] as const) expect(e[k]).toBeUndefined();
        expect(toEndpoint(endpoint({ dataCenterIds: ['EU-RO-1', 'US-TX-3'] })).region).toBeUndefined();
        expect(toEndpoint(endpoint({ dataCenterIds: ['EU-RO-1'], workers: { min: 1, max: 3, idleTimeout: 5 }, cpu: [{ id: 'cpu3c', vcpuCount: 2 }] } as Partial<RunPodEndpoint>)))
            .toMatchObject({ region: 'EU-RO-1', minWorkers: 1, maxWorkers: 3, idleTimeoutSeconds: 5, offerId: 'cpu3c:2' });
    });
});
