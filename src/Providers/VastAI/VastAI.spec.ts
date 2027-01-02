// VastAI against the fake of Vast.ai's API (src/testing/fakes/vast.ts): what is
// particular to it beyond the shared contract (../contract.spec.ts). From
// docs.vast.ai/api-reference, the create guide and the official CLI (checked
// 2026-09-29): at most 64 offers per search, usable (not nominal) VRAM,
// containers that crash or go silent never reach running, and each offer is one
// machine, whose driver's CUDA version is read before it is rented.

import { COUNTRY_TYPES, CUDA_TYPES, MACHINE_TYPES } from '../../constants';
import { RegistryClient, sshdBootScript, userDataScript } from '../../Core/utils';
import { CapacityError, isRetriable, NotFoundError, NotSupportedError, ProviderError } from '../../errors';
import { json, testPublicKey, waitingClock } from '../../testing/fakes/util';
import { FAKE_SNAPSHOTS, fakeVast } from '../../testing/fakes/vast';
import type { ComputeKind, ContainerSpec, CreateServerOptions } from '../../types';
import type { VastTypes } from './types';
import { VastAI } from './VastAI';

const noSleep = async () => {};
const fast = { intervalMs: 0, timeoutMs: 5000 };
const last = <T>(a: T[]): T | undefined => a[a.length - 1];

/** The fake, but for the requests `answer` answers itself: an answer Vast may give that the fake does not. */
const answering = (fake: ReturnType<typeof fakeVast>, answer: (method: string, path: string) => Response | undefined) =>
    (async (url: string, init?: RequestInit) => answer(init?.method ?? 'GET', new URL(url).pathname) ?? fake.fetchImpl(url, init)) as typeof fetch;

describe('VastAI', () => {
    const make = () => {
        const fake = fakeVast();
        return { fake, p: new VastAI({ apiKey: 'vast-test', fetchImpl: fake.fetchImpl, sleep: noSleep }) };
    };

    it('offers each machine once, filters unreliable hosts, and marks bid offers interruptible', async () => {
        const { p } = make();
        const offers = await p.listOffers();
        expect(offers.map((o) => o.id)).toEqual(['104', '101', '102', '106', '107']);
        // The machine it is (where a volume its server mounts is), and where that is.
        expect(offers[1]).toMatchObject({ gpu: 'RTX 4000 Ada', vramGb: 20, regions: ['machine:11', 'Texas, US'] });
        const withBids = await p.listOffers({ includeInterruptible: true });
        expect(withBids.filter((o) => o.interruptible).map((o) => o.pricePerHour)).toEqual([0.05, 0.12, 0.14, 0.3, 0.6]);
    });

    it('renting is never retried: a lost answer must not rent a second machine', async () => {
        const { p, fake } = make();
        fake.state.failNextRentWith = 503;
        await expect(p.createServer({ name: 'x', offer: '101', container: { image: 'img' } })).rejects.toBeInstanceOf(ProviderError);
        expect(fake.calls.filter((c) => c.method === 'PUT' && c.path.startsWith('/api/v0/asks/'))).toHaveLength(1);
    });

    it('passes env as a JSON object with ports as "-p" keys (a flags string is not applied), and reports the random public ports', async () => {
        // docs.vast.ai create guide, Common Pitfalls: "the env field must be a JSON object (dict), not a Docker flag string";
        // the official CLI (vast.py) sends parse_env(...), a dict.
        const { p, fake } = make();
        const s = await p.createServer({ name: 'x', offer: '101', container: { image: 'img', env: { A: '1', B: 'x=y' }, ports: ['8080/tcp', '9000/udp'], command: ['sleep', 'infinity'] } });
        expect(fake.calls.find((c) => c.path === '/api/v0/asks/101/')?.body).toMatchObject({
            env: { A: '1', B: 'x=y', '-p 8080:8080': '1', '-p 9000:9000/udp': '1' }, runtype: 'args', args: ['sleep', 'infinity'], label: 'x', cancel_unavail: true });
        const read = await p.getServer(s.id);
        expect(read?.ports?.map((x) => [x.privatePort, x.protocol, typeof x.publicPort])).toEqual([[8080, 'tcp', 'number'], [9000, 'udp', 'number']]);
        expect(read?.ports?.every((x) => x.publicPort !== x.privatePort)).toBe(true);
        await expect(p.createServer({ name: 'y', offer: '102', container: { image: 'img', env: { A: 'has space' } } })).rejects.toThrow(/spaces or quotes/);
    });

    it('rents an interruptible offer with its bid, never at the on-demand price', async () => {
        const { p, fake } = make();
        const bid = (await p.listOffers({ includeInterruptible: true })).find((o) => o.interruptible && o.id.startsWith('101:'));
        expect(bid).toMatchObject({ id: '101:bid:0.12', pricePerHour: 0.12 });
        await p.createServer({ name: 'cheap', offer: bid!.id, container: { image: 'img' } });
        expect(fake.calls.find((c) => c.method === 'PUT' && c.path === '/api/v0/asks/101/')?.body).toMatchObject({ price: 0.12 });
    });

    it('follows keyset pages to list every instance', async () => {
        const { p, fake } = make();
        const s = await p.createServer({ name: 'x', offer: '101', container: { image: 'img' } });
        const all = await p.listServers();
        expect(all).toHaveLength(fake.liveServers());
        expect(all.length).toBeGreaterThan(25);
        expect(all.map((x) => x.id)).toContain(s.id);
    });

    it('fetches the uploaded log, as many last lines as asked, without sending the API key to the upload host', async () => {
        const { p, fake } = make();
        const s = await p.createServer({ name: 'logs', offer: '101', container: { image: 'img', command: ['sh', '-c', 'nvidia-smi -L; echo "one"; echo "two"; echo "three"'] } });
        // Only what the command printed.
        expect(await p.getServerLogs(s.id)).toBe('GPU 0: NVIDIA RTX 4000Ada (UUID: GPU-9a8b7c6d-0)\none\ntwo\nthree\n');
        expect(await p.getServerLogs(s.id, { tail: 2 })).toBe('two\nthree\n');
        const upload = fake.calls.filter((c) => c.host === 'logs.fake');
        expect(upload.length).toBeGreaterThan(1);
        expect(upload.every((c) => c.auth === undefined)).toBe(true);
    });

    it('a log Vast hands no address for is empty; one never uploaded is an error worth retrying, after 10 fetches', async () => {
        const { p, fake } = make();
        const s = await p.createServer({ name: 'logs', offer: '101', container: { image: 'img', command: ['sh', '-c', 'echo "one"'] } });
        fake.state.logs.get(s.id)!.fetchesBeforeReady = 1e9;
        const e = await p.getServerLogs(s.id).catch((x) => x);
        expect([e.constructor.name, e.message, isRetriable(e)]).toEqual(['ProviderError', `vast: the log of instance ${s.id} was not uploaded in time`, true]);
        expect(fake.calls.filter((c) => c.host === 'logs.fake')).toHaveLength(10);
        const unsent = new VastAI({ apiKey: 'vast-test', sleep: noSleep,
            fetchImpl: answering(fake, (_, path) => (path.startsWith('/api/v0/instances/request_logs/') ? json(200, { success: true }) : undefined)) });
        expect(await unsent.getServerLogs(s.id)).toBe('');
    });

    it('refuses before anything is rented: an offer id that names no ask, a port of no protocol Vast maps, an env name no shell takes', async () => {
        const { p, fake } = make();
        const o = { name: 'x', offer: '101', container: { image: 'img' } };
        await expect(p.createServer({ ...o, offer: 'gpu-x' })).rejects.toThrow('bad offer id "gpu-x"');
        await expect(p.createServer({ ...o, container: { ...o.container, ports: ['80/sctp'] } })).rejects.toThrow('bad port "80/sctp": use <port>/<tcp|udp|http>');
        await expect(p.createServer({ ...o, container: { ...o.container, env: { '1BAD': 'x' } } })).rejects.toThrow('bad env name "1BAD"');
        expect(fake.calls).toEqual([]);
    });

    it('rents the disk asked for in whole GB, rounded up', async () => {
        const { p, fake } = make();
        await p.createServer({ name: 'x', offer: '101', container: { image: 'img' }, diskGb: 20.5 });
        expect(fake.calls.find((c) => c.method === 'PUT' && c.path === '/api/v0/asks/101/')?.body.disk).toBe(21);
        // More than the machine has is not asked of it: this one has 400 GB. An offer named by its id is read first.
        await expect(p.createServer({ name: 'y', offer: '102', container: { image: 'img' }, diskGb: 401 })).rejects.toMatchObject({
            name: 'CapacityError', message: 'vast: offer 102 has a 400 GB disk, less than the 401 GB asked for (diskGb): pick one with more',
        });
        expect(fake.calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
    });

    it('tags ride in the instance\'s environment, which its record gives back, each as it was given', async () => {
        const { p, fake } = make();
        const tags = ['prod', 'team:a b', "it's 100%", 'x,y'];
        const s = await p.createServer({ name: 'tagged', offer: '101', container: { image: 'img', env: { MODE: 'serve' } }, tags });
        // No space or quote is left in it: Vast makes docker flags of the environment.
        expect(fake.calls.find((c) => c.method === 'PUT' && c.path === '/api/v0/asks/101/')?.body.env).toEqual({ MODE: 'serve', ASAP_VPS_TAGS: 'prod,team%3Aa%20b,it%27s%20100%25,x%2Cy' });
        expect([s.tags, (await p.getServer(s))?.tags]).toEqual([tags, tags]);
        const listed = await p.listServers();
        expect(listed.filter((x) => x.tags.length).map((x) => [x.id, x.tags])).toEqual([[s.id, tags]]);
    });

    it('a rental that answers no instance id is an error; an instance not listed yet is what the rental said of it', async () => {
        const fake = fakeVast();
        const none = new VastAI({ apiKey: 'vast-test', sleep: noSleep,
            fetchImpl: answering(fake, (method, path) => (method === 'PUT' && path === '/api/v0/asks/101/' ? json(200, { success: true }) : undefined)) });
        await expect(none.createServer({ name: 'x', offer: '101', container: { image: 'img' } })).rejects.toThrow('vast: the rental returned no instance id (new_contract)');
        // Rented, but neither the list nor the single read has it yet.
        const p = new VastAI({ apiKey: 'vast-test', sleep: noSleep, fetchImpl: answering(fake, (method, path) => {
            if (method === 'GET' && path === '/api/v1/instances/') return json(200, { success: true, instances: [], next_token: null });
            return method === 'GET' && /^\/api\/v0\/instances\/\d+\/$/.test(path) ? json(200, { instances: null }) : undefined;
        }) });
        const s = await p.createServer({ name: 'x', offer: '101', container: { image: 'img' } });
        const id = Math.max(...[...fake.state.instances.values()].map((i) => i.id));
        expect(s).toEqual({
            provider: 'vast', id: String(id), name: 'x', status: 'pending', providerStatus: 'created/?', offerId: '101', billing: VastAI.BILLING, tags: [],
            raw: { id, label: 'x', actual_status: 'created' },
        });
    });

    it('stops reading an instance list that never ends after 400 pages', async () => {
        const fake = fakeVast();
        let pages = 0;
        const p = new VastAI({ apiKey: 'vast-test', sleep: noSleep, fetchImpl: answering(fake, (_, path) => {
            if (path !== '/api/v1/instances/') return undefined;
            pages++;
            return json(200, { success: true, instances: [], next_token: 'more' });
        }) });
        await expect(p.listServers()).rejects.toThrow('vast: the instance list has more than 400 pages');
        expect(pages).toBe(400);
    });
});

describe('Vast.ai API facts', () => {
    const make = () => {
        const fake = fakeVast();
        return { fake, p: new VastAI({ apiKey: 'vast-test', fetchImpl: fake.fetchImpl, sleep: noSleep }) };
    };

    const cheapCards = (fake: ReturnType<typeof fakeVast>, n = 600) => {
        for (let i = 0; i < n; i++) {
            fake.state.asks.push({ id: 2000 + i, gpu_name: 'RTX 3060', num_gpus: 1, gpu_ram: 12288, dph_total: 0.05 + i * 0.001, min_bid: 0.03,
                geolocation: 'Ohio, US', rentable: true, verified: true, reliability: 0.99, cuda_max_good: 12.8, machine_id: 3000 + i } as any);
        }
    };
    const searches = (fake: ReturnType<typeof fakeVast>) => fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/bundles/');

    it('what is not there, as Vast answers it: an instance (200, none), an offer (a 404 that says no_such_ask only in its message, or a 410), a key (400 no_ssh_key)', async () => {
        const { p, fake } = make();
        const answered = async (method: string, path: string, body?: unknown) => {
            const r = await fake.fetchImpl(`https://console.vast.ai${path}`, { method, headers: { authorization: 'Bearer vast-test' }, ...(body ? { body: JSON.stringify(body) } : {}) });
            return [r.status, await r.json()];
        };
        // An instance Vast does not have: its read answers 200 with none (seen live 2026-10-07), not a 404. No server, and deleting it is no error.
        expect(await answered('GET', '/api/v0/instances/424242/')).toEqual([200, { instances: null }]);
        expect(await p.getServer('424242')).toBeNull();
        expect(await answered('DELETE', '/api/v0/instances/424242/')).toEqual([404, { success: false, error: 'not_found', msg: 'Instance not found' }]);
        await expect(p.deleteServer('424242')).resolves.toBeUndefined();
        // An offer Vast does not have: no stock, like one rented since it was listed.
        const unknown = await p.createServer({ name: 'x', offer: '999', container: { image: 'img' } }).catch((e) => e);
        expect(unknown).toBeInstanceOf(CapacityError);
        expect(unknown).toMatchObject({ status: 404, code: 'invalid_args', message: expect.stringMatching(/error 404\/3603: no_such_ask Instance type by id 999 is not available/) });
        fake.state.asks.find((a) => a.id === 101)!.rentable = false;
        const taken = await p.createServer({ name: 'x', offer: '101', container: { image: 'img' } }).catch((e) => e);
        expect(taken).toBeInstanceOf(CapacityError);
        expect(taken).toMatchObject({ status: 410, code: 'no_such_ask' });
        // A key that is not there: nothing to delete.
        expect(await answered('DELETE', '/api/v0/ssh/1/')).toEqual([400, { success: false, error: 'no_ssh_key', msg: 'No ssh key provided' }]);
        await expect(p.deleteSSHKey('1')).resolves.toBeUndefined();
    });

    it('asks Vast for the model and vendor it wants: a data-center card behind 600 cheap ones is one search away', async () => {
        const { p, fake } = make();
        cheapCards(fake);
        fake.state.asks.push({ id: 4100, gpu_name: 'H100 SXM', num_gpus: 1, gpu_ram: 81559, dph_total: 2.2, min_bid: 1.1,
            geolocation: 'Texas, US', rentable: true, verified: true, reliability: 0.99, cuda_max_good: 12.9, machine_id: 5100 } as any);
        const h100 = await p.listOffers({ gpus: ['H100'], vendor: 'nvidia' });
        expect(h100.map((o) => [o.id, o.gpu, o.vramGb])).toEqual([['4100', 'H100', 80]]);
        expect(searches(fake)).toHaveLength(1);
        expect(searches(fake)[0].body).toMatchObject({ compute_cap: { in: [900] }, gpu_arch: { eq: 'nvidia' } });
        // A model the table does not know is matched on the client alone: nothing is filtered away unseen.
        await p.listOffers({ gpus: ['Some Future GPU'] });
        expect(searches(fake).at(-1)?.body.compute_cap).toBeUndefined();
    });

    it('pages past the 64-offer cap when nothing narrows the search, cheapest first, each machine once', async () => {
        const { p, fake } = make();
        cheapCards(fake, 150);
        fake.state.asks.push({ id: 4000, gpu_name: 'L4', num_gpus: 1, gpu_ram: 23034, dph_total: 0.4, min_bid: 0.2,
            geolocation: 'Iowa, US', rentable: true, verified: true, reliability: 0.99, cuda_max_good: 12.8, machine_id: 5000 } as any);
        const offers = await p.listOffers({ maxPricePerHour: 1 });
        expect(offers.map((o) => o.id)).toContain('4000');
        expect(searches(fake).length).toBeGreaterThan(1);
        const all = await p.listOffers({ includeUnavailable: true });
        expect(new Set(all.map((o) => o.id)).size).toBe(all.length);
    });

    it('reports a card at its nominal VRAM when Vast lists slightly less usable memory', async () => {
        const { p, fake } = make();
        fake.state.asks.push({ id: 4001, gpu_name: 'L4', num_gpus: 1, gpu_ram: 23034, dph_total: 0.41, min_bid: 0.2,
            geolocation: 'Iowa, US', rentable: true, verified: true, reliability: 0.99, cuda_max_good: 12.8, machine_id: 5001 } as any);
        const offer = (await p.listOffers({ minVramGb: 24 })).find((o) => o.id === '4001');
        expect(offer?.vramGb).toBe(24);
    });

    it('a container that crashed, went silent or went offline is an error, not pending forever', async () => {
        const { p, fake } = make();
        const s = await p.createServer({ name: 'probe', offer: '101', container: { image: 'img', command: ['nvidia-smi', '-L'] } });
        const inst = fake.state.instances.get(s.id);
        for (const actual of ['exited', 'unknown', 'offline']) {
            Object.assign(inst, { actual_status: actual, cur_state: 'running', intended_status: 'running', reads: 99 });
            expect((await p.getServer(s.id))?.status).toBe('error');
        }
        // Stopped on purpose, or on its way to stopped:
        Object.assign(inst, { actual_status: 'exited', cur_state: 'stopped', intended_status: 'stopped' });
        expect((await p.getServer(s.id))?.status).toBe('stopped');
        Object.assign(inst, { actual_status: 'running', cur_state: 'running', intended_status: 'stopped' });
        expect((await p.getServer(s.id))?.status).toBe('stopping');
    });

    it('more offers at one price than a page holds do not end the search: it goes on above that price, and no dearer machine is lost', async () => {
        const { p, fake } = make();
        const dearer = (await p.listOffers()).map((o) => o.id);
        const before = searches(fake).length;
        // 70 machines at one price, cheaper than the rest: more than a page (64), which Vast cannot page through by price.
        for (let i = 0; i < 70; i++) {
            fake.state.asks.push({ id: 3000 + i, gpu_name: 'RTX 3060', num_gpus: 1, gpu_ram: 12288, dph_total: 0.05, min_bid: 0.03,
                geolocation: 'Ohio, US', rentable: true, verified: true, reliability: 0.99, cuda_max_good: 12.8, machine_id: 4000 + i } as any);
        }
        const ids = (await p.listOffers()).map((o) => o.id);
        // A page of them, then every machine listed before: the next page starts above their price once a page at it adds nothing.
        expect(ids).toEqual([...Array.from({ length: 64 }, (_, i) => String(3000 + i)), ...dearer]);
        expect(searches(fake).slice(before).map((c) => c.body.dph_total)).toEqual([undefined, { gte: 0.05 }, { gt: 0.05 }]);
    });

    it('a question by country is put to Vast itself, as a model is: offers there that the cheapest pages do not reach are found (filtered out of those pages afterwards, they were missed)', async () => {
        const fake = fakeVast();
        // One page of the cheapest is all this reads: Vast's search gives a part of the market, never the whole of it.
        const p = new VastAI({ apiKey: 'vast-test', fetchImpl: fake.fetchImpl, sleep: noSleep, offerPages: 1 });
        const ask = (id: number, dph_total: number, geolocation: string) => ({ id, gpu_name: 'RTX 3060', num_gpus: 1, gpu_ram: 12288, dph_total, min_bid: 0.03,
            geolocation, rentable: true, verified: true, reliability: 0.99, cuda_max_good: 12.8, machine_id: 1000 + id }) as any;
        // More than a page of machines in Ohio, every one cheaper than the two in Japan and the one in Brazil.
        for (let i = 0; i < 70; i++) fake.state.asks.push(ask(3000 + i, 0.05 + i / 10_000, 'Ohio, US'));
        fake.state.asks.push(ask(3900, 0.9, 'Tokyo, JP'), ask(3901, 0.8, 'Osaka, JP'), ask(3902, 0.7, 'Sao Paulo, BR'));
        const before = searches(fake).length;
        // The page of the cheapest holds none of them.
        expect((await p.listOffers()).some((o) => ['3900', '3901', '3902'].includes(o.id))).toBe(false);
        // In lower case too, as a caller the compiler does not check may write a code.
        const japan = await p.listOffers({ countries: ['jp' as COUNTRY_TYPES] });
        expect(japan.map((o) => [o.id, o.pricePerHour, o.regions])).toEqual([['3901', 0.8, ['machine:4901', 'Osaka, JP']], ['3900', 0.9, ['machine:4900', 'Tokyo, JP']]]);
        expect((await p.listOffers({ countries: ['BR', 'jp' as COUNTRY_TYPES, 'BR'] })).map((o) => o.id)).toEqual(['3902', '3901', '3900']);
        // What the search was asked: nothing of countries where none was named, the codes as ISO writes them (each once) where some were.
        expect(searches(fake).slice(before).map((c) => c.body.geolocation)).toEqual([undefined, { in: ['JP'] }, { in: ['BR', 'JP'] }]);
        // An interruptible search is asked the same.
        const bids = searches(fake).length;
        await p.listOffers({ countries: ['JP'], includeInterruptible: true });
        expect(searches(fake).slice(bids).map((c) => [c.body.type, c.body.geolocation])).toEqual([['ondemand', { in: ['JP'] }], ['bid', { in: ['JP'] }]]);
    });

    it('an empty list of countries is no offer and no search; a code that is none is refused before Vast is asked anything', async () => {
        const { p, fake } = make();
        const before = fake.calls.length;
        expect(await p.listOffers({ countries: [] })).toEqual([]);
        // @ts-expect-error: a name, not a code
        await expect(p.listOffers({ countries: ['Japan'] })).rejects.toMatchObject({ name: 'ProviderError', message: 'asap-vps: bad country "Japan": use an ISO 3166-1 alpha-2 code, e.g. US' });
        await expect(p.listOffers({ countries: [] as COUNTRY_TYPES[], kind: 'gpu', gpus: ['RTX 4090'] })).resolves.toEqual([]);
        expect(fake.calls).toHaveLength(before);
    });

    it('a question about machines without GPUs is no offer and no search; a query that is not well formed is refused all the same, a kind that is none before Vast is asked anything', async () => {
        const { p, fake } = make();
        const before = fake.calls.length;
        expect([await p.listOffers({ kind: 'cpu' }), await p.listOffers({ gpuCount: 0 }), await p.listOffers({ kind: 'cpu', countries: ['JP'], minCudaVersion: '12.8' })]).toEqual([[], [], []]);
        const kind = { name: 'ProviderError', message: 'asap-vps: bad kind "GPU": use one of gpu, cpu, any' };
        await expect(p.listOffers({ kind: 'GPU' as ComputeKind })).rejects.toMatchObject(kind);
        await expect(p.listOffers({ kind: 'GPU' as ComputeKind, gpus: ['RTX 4090'], maxPricePerHour: 1 })).rejects.toMatchObject(kind);
        // What lists nothing here hides no part of the query that is none.
        await expect(p.listOffers({ kind: 'cpu', countries: ['Japan' as COUNTRY_TYPES] })).rejects.toMatchObject({ name: 'ProviderError', message: 'asap-vps: bad country "Japan": use an ISO 3166-1 alpha-2 code, e.g. US' });
        await expect(p.listOffers({ gpuCount: 0, minCudaVersion: 'latest' })).rejects.toMatchObject({ name: 'ProviderError', message: 'asap-vps: bad CUDA version "latest": use major.minor, e.g. 12.8' });
        await expect(p.listOffers({ countries: [], minCudaVersion: 'latest' })).rejects.toMatchObject({ name: 'ProviderError', message: 'asap-vps: bad CUDA version "latest": use major.minor, e.g. 12.8' });
        expect(fake.calls).toHaveLength(before);
    });

    it('answers that leave out their list read as nothing: no instances, offers or volumes', async () => {
        const fake = fakeVast();
        // Each answer as the fake gives it, less its list.
        const p = new VastAI({ apiKey: 'vast-test', sleep: noSleep, fetchImpl: (async (url: string, init?: RequestInit) => {
            const body = await (await fake.fetchImpl(url, init)).json();
            for (const k of ['instances', 'offers', 'volumes']) delete body[k];
            return json(200, body);
        }) as typeof fetch });
        expect([await p.listServers(), await p.listOffers(), await p.offersOn('machine:14'), await p.listVolumes()]).toEqual([[], [], [], []]);
    });

    it('a 429 is an error worth retrying that keeps its status and code; sent again first, as nothing was done', async () => {
        const fake = fakeVast();
        let sent = 0;
        const p = new VastAI({ apiKey: 'vast-test', sleep: noSleep, fetchImpl: answering(fake, (method, path) => {
            if (method !== 'PUT' || path !== '/api/v0/asks/101/') return undefined;
            sent++;
            return json(429, { success: false, error: 'rate_limited', msg: 'Too many requests' });
        }) });
        const e = await p.createServer({ name: 'x', offer: '101', container: { image: 'img' } }).catch((x) => x);
        expect([e.constructor.name, e.status, e.code, isRetriable(e)]).toEqual(['ProviderError', 429, 'rate_limited', true]);
        expect(sent).toBe(4);
    });

    it('a daily search quota spent (seen 2026-10-14) is a QuotaError, which nothing retries: only the HTTP layer\'s few tries of any 429 are spent on it', async () => {
        const fake = fakeVast();
        let sent = 0;
        const p = new VastAI({ apiKey: 'vast-test', sleep: noSleep, fetchImpl: answering(fake, (method, path) => {
            if (method !== 'POST' || path !== '/api/v0/bundles/') return undefined;
            sent++;
            return json(429, { success: false, msg: 'Daily search row quota exhausted' });
        }) });
        const e = await p.listOffers().catch((x) => x);
        expect([e.constructor.name, e.status, e.message, isRetriable(e)]).toEqual(['QuotaError', 429, 'vast: POST /api/v0/bundles/ -> 429 Daily search row quota exhausted', false]);
        // The first search's tries, as for any 429 (http reads no body before it tries again); then no other search.
        expect(sent).toBe(4);
    });

    it('a key added with no name goes as the bare key', async () => {
        const { p, fake } = make();
        const line = testPublicKey('ignored');
        const bare = line.split(' ').slice(0, 2).join(' ');
        expect(await p.addSSHKey(line, '')).toMatchObject({ name: '', publicKey: bare });
        expect(last(fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/ssh/'))?.body).toEqual({ ssh_key: bare });
    });
});

describe('minCudaVersion on Vast: every offer is one machine, read before it is rented', () => {
    const make = (minCudaVersion?: number) => {
        const fake = fakeVast();
        return { fake, p: new VastAI({ apiKey: 'vast-test', fetchImpl: fake.fetchImpl, sleep: noSleep, minCudaVersion }) };
    };
    const rents = (fake: ReturnType<typeof fakeVast>) => fake.calls.filter((c) => c.method === 'PUT' && /^\/api\/v0\/asks\//.test(c.path));

    it('searches by the driver\'s CUDA, a query\'s floor over the provider\'s default', async () => {
        const { p, fake } = make(12.9);
        expect((await p.listOffers()).map((o) => o.id)).toEqual(['101']);
        const offers = await p.listOffers({ minCudaVersion: '12.2' });
        expect(last(fake.calls)?.body.cuda_max_good).toEqual({ gte: 12.2 });
        expect(offers.map((o) => [o.id, o.cudaVersion])).toEqual([['104', '12.2'], ['101', '12.9'], ['102', '12.8'], ['106', '12.8'], ['107', '12.8']]);
    });

    it('a machine whose driver is older is not rented; a newer one is, on demand or by bid', async () => {
        const { p, fake } = make();
        await expect(p.createServer({ name: 't4', offer: '104', container: { image: 'img', minCudaVersion: '12.8' } })).rejects.toThrow(/runs CUDA 12\.2, below 12\.8/);
        expect(rents(fake)).toHaveLength(0);
        await expect(p.createServer({ name: 'ada', offer: '101:bid:0.12', container: { image: 'img', minCudaVersion: '12.8' } })).resolves.toMatchObject({ name: 'ada' });
        await expect(p.createServer({ name: 'a5000', offer: '102', container: { image: 'img', minCudaVersion: '12.8' } })).resolves.toMatchObject({ name: 'a5000' });
        expect(rents(fake)).toHaveLength(2);
        // The machine is read by ask_contract_id: Vast's search matches no offer by `id` (observed live).
        const reads = fake.calls.filter((c) => c.path === '/api/v0/bundles/' && c.body?.limit === 1);
        expect(reads.map((c) => c.body.ask_contract_id)).toEqual([{ eq: 104 }, { eq: 101 }, { eq: 102 }]);
        expect(reads.every((c) => c.body.id === undefined)).toBe(true);
    });

    it('a machine whose driver Vast does not report is not rented with a floor', async () => {
        const { p, fake } = make();
        delete (fake.state.asks.find((a) => a.id === 101) as { cuda_max_good?: number }).cuda_max_good;
        const e = await p.createServer({ name: 'x', offer: '101', container: { image: 'img', minCudaVersion: '12.0' } }).catch((x) => x);
        expect([e.constructor.name, e.message]).toEqual(['CapacityError', 'vast: offer 101: its host\'s driver runs CUDA (unknown), below 12.0']);
        expect(rents(fake)).toHaveLength(0);
    });

    it('an image by the library\'s names is Docker Hub\'s: an Ubuntu is rented unread; with cuda, only a machine whose driver runs that version', async () => {
        const { p, fake } = make();
        await p.createServer({ name: 'plain', offer: '106', container: { image: MACHINE_TYPES.UBUNTU_24, command: ['nvidia-smi', '-L'] } });
        expect(rents(fake).pop()?.body).toMatchObject({ image: 'ubuntu:24.04', args: ['nvidia-smi', '-L'] });
        // Nothing to check the machine for: it is not read.
        expect(fake.calls.filter((c) => c.path === '/api/v0/bundles/' && c.body?.limit === 1)).toHaveLength(0);
        const image = { os: MACHINE_TYPES.UBUNTU_24, cuda: CUDA_TYPES.CUDA_12_8 };
        await expect(p.createServer({ name: 't4', offer: '104', container: { image } })).rejects.toMatchObject({ name: 'CapacityError', message: expect.stringMatching(/runs CUDA 12\.2, below 12\.8$/) });
        expect(rents(fake)).toHaveLength(1);
        // Given no command it is kept up: the command of NVIDIA's image, as of a bare Ubuntu, exits at once.
        await p.createServer({ name: 'a5000', offer: '102', container: { image } });
        expect(rents(fake).pop()?.body).toMatchObject({ image: 'nvidia/cuda:12.8.2-base-ubuntu24.04', args: ['sleep', 'infinity'] });
        // minCudaVersion, where given, is the floor: this machine runs 12.2.
        await p.createServer({ name: 'low', offer: '104', container: { image: { os: 'ubuntu22', cuda: '12.8' }, minCudaVersion: '12.2' } });
        expect(rents(fake).pop()?.body.image).toBe('nvidia/cuda:12.8.2-base-ubuntu22.04');
        await expect(p.createServer({ name: 'x', offer: '101', image: { os: 'ubuntu20', cuda: '13.0' } })).rejects.toMatchObject({
            name: 'NotSupportedError', message: 'vast: image "ubuntu20" with cuda "13.0" (NVIDIA publishes no CUDA 13.0 image of Ubuntu 20.04: it has 22.04, 24.04) is not supported',
        });
        expect(rents(fake)).toHaveLength(3);
        // An image of the caller's own runs its own command: none is added.
        await p.createServer({ name: 'own', offer: '101', container: { image: 'ubuntu:24.04' } });
        expect(rents(fake).pop()?.body.args).toBeUndefined();
    });
});

describe('Vast stop and start, as the live API answers them (observed 2026-10-02)', () => {
    const make = (o: Parameters<typeof fakeVast>[0] = {}, onSleep: (ms: number) => void = () => undefined) => {
        const fake = fakeVast(o);
        const slept: number[] = [];
        return { fake, slept, p: new VastAI({ apiKey: 'vast-test', fetchImpl: fake.fetchImpl, sleep: async (ms) => { slept.push(ms); onSleep(ms); } }) };
    };
    const running = async (p: VastAI) => {
        const [offer] = await p.listOffers();
        const s = await p.createServer({ name: 'cycle', offer, container: { image: 'img', command: ['sleep', 'infinity'] } });
        return p.waitUntilRunning(s.id, fast);
    };
    /** What `p` reads of its servers from here on: each status, and how Vast worded it. */
    const reading = (p: VastAI) => {
        const seen: string[] = [];
        const read = p.getServer.bind(p);
        jest.spyOn(p, 'getServer').mockImplementation(async (id) => {
            const s = await read(id);
            seen.push(s ? `${s.status} (${s.providerStatus})` : 'gone');
            return s;
        });
        return seen;
    };
    afterEach(() => jest.restoreAllMocks());

    it('a stop returns once the container has exited: the instance reads as stopping until then, every 5 s unless told', async () => {
        for (const [o, interval] of [[undefined, 5000], [{ intervalMs: 7, timeoutMs: 60_000 }, 7]] as const) {
            const { p, fake, slept } = make();
            const s = await running(p);
            const seen = reading(p);
            slept.length = 0;
            await p.stopServer(s.id, o);
            // What was asked is on record at once; the container runs on for a read, then exits.
            expect(seen).toEqual(['stopping (running/running)', 'stopped (exited/stopped)']);
            expect(slept).toEqual([interval]);
            const inst = fake.state.instances.get(s.id);
            expect([inst.actual_status, inst.cur_state, inst.intended_status]).toEqual(['exited', 'stopped', 'stopped']);
            // Stopped already: asked again, read once, done.
            seen.length = 0;
            await p.stopServer(s.id, o);
            expect(seen).toEqual(['stopped (exited/stopped)']);
            jest.restoreAllMocks();
        }
    });

    it('a container that does not stop is reported as what it still is, after 10 minutes or the time given; an instance deleted meanwhile is gone', async () => {
        // A clock the waits advance: the minutes pass at once.
        const clock = waitingClock();
        try {
            for (const [o, seconds, pauses] of [[undefined, 600, 120], [{ timeoutMs: 30_000 }, 30, 6], [{ timeoutMs: 30_000, intervalMs: 10_000 }, 30, 3]] as const) {
                const { p, slept } = make({ stopReads: 1_000_000 }, (ms) => void clock.sleep(ms));
                const s = await running(p);
                slept.length = 0;
                await expect(p.stopServer(s.id, o)).rejects.toMatchObject({ name: 'ProviderError', code: 'timeout', message: `vast: timed out after ${seconds} s waiting for server ${s.id}: stopping (running/running)` });
                expect(slept).toHaveLength(pauses);
            }
        } finally {
            clock.restore();
        }
        const { p, fake } = make({ stopReads: 1_000_000 });
        const s = await running(p);
        const stop = p.stopServer(s.id, fast);
        fake.state.instances.delete(s.id);
        await expect(stop).rejects.toMatchObject({ name: 'NotFoundError', message: `vast: server ${s.id} disappeared while it was stopping` });
    });

    it('a start returns once the container runs: it reads as starting while Vast still reports it as it was left (exited), then as it loads', async () => {
        const { p, fake } = make();
        const s = await running(p);
        await p.stopServer(s.id);
        const seen = reading(p);
        await p.startServer(s.id, fast);
        // Read first (stopped: it is started), then as it starts.
        expect(seen).toEqual(['stopped (exited/stopped)', 'pending (exited/running)', 'pending (loading/running)', 'pending (loading/running)', 'running (running/running)']);
        const inst = fake.state.instances.get(s.id);
        expect([inst.actual_status, inst.cur_state, inst.intended_status]).toEqual(['running', 'running', 'running']);
        // Reported as it was left again (exited): to the provider that started it, still starting; to one that started nothing, a crash.
        Object.assign(inst, { actual_status: 'exited' });
        expect((await p.getServer(s.id))?.status).toBe('pending');
        const other = new VastAI({ apiKey: 'vast-test', fetchImpl: fake.fetchImpl, sleep: noSleep });
        expect((await other.getServer(s.id))?.status).toBe('error');
    });

    it('a start whose container never comes up is reported as what it still is when the wait runs out', async () => {
        // A clock the waits advance: a wait longer than it was told ends at once too, and says how long it was.
        const clock = waitingClock();
        try {
            const { p, slept } = make({ bootReads: 1_000_000 }, (ms) => void clock.sleep(ms));
            const [offer] = await p.listOffers();
            const s = await p.createServer({ name: 'cycle', offer, container: { image: 'img', command: ['sleep', 'infinity'] } });
            await p.stopServer(s.id, fast);
            slept.length = 0;
            await expect(p.startServer(s.id, { intervalMs: 10_000, timeoutMs: 30_000 })).rejects.toMatchObject({ code: 'timeout', message: `vast: timed out after 30 s waiting for server ${s.id}: pending (loading/running)` });
            expect(slept).toEqual([10_000, 10_000, 10_000]);
        } finally {
            clock.restore();
        }
    });

    const states = (fake: ReturnType<typeof fakeVast>, id: string) => fake.calls.filter((c) => c.method === 'PUT' && c.path === `/api/v0/instances/${id}/`).map((c) => c.body.state);
    const reboots = (fake: ReturnType<typeof fakeVast>, id: string) => fake.calls.filter((c) => c.method === 'PUT' && c.path === `/api/v0/instances/reboot/${id}/`).length;

    it('a start of an instance that runs already is left as it is: read once, nothing asked of Vast, and no start of its own to make allowances for', async () => {
        const { p, fake } = make();
        const s = await running(p);
        const seen = reading(p);
        await p.startServer(s.id);
        expect(seen).toEqual(['running (running/running)']);
        expect(states(fake, s.id)).toEqual([]);
        // It started nothing: a container that exits now has crashed, to it as to anyone.
        Object.assign(fake.state.instances.get(s.id), { actual_status: 'exited' });
        expect((await p.getServer(s.id))?.status).toBe('error');
        await expect(p.startServer('424242')).rejects.toMatchObject({ name: 'NotFoundError', message: 'vast: no instance 424242' });
    });

    it('a restart returns once the container runs again: read first, then as it restarts; an instance deleted meanwhile is gone', async () => {
        const { p, fake } = make();
        const s = await running(p);
        const seen = reading(p);
        await p.restartServer(s.id, fast);
        expect(seen).toEqual(['running (running/running)', 'pending (exited/running)', 'pending (loading/running)', 'pending (loading/running)', 'running (running/running)']);
        expect(reboots(fake, s.id)).toBe(1);
        jest.restoreAllMocks();
        // Gone between the reboot and the next read.
        const read = p.getServer.bind(p);
        let reads = 0;
        jest.spyOn(p, 'getServer').mockImplementation(async (id) => {
            if (++reads === 2) fake.state.instances.delete(s.id);
            return read(id);
        });
        await expect(p.restartServer(s.id, fast)).rejects.toMatchObject({ name: 'NotFoundError', message: `vast: server ${s.id} disappeared while it was restarting` });
        expect(reboots(fake, s.id)).toBe(2);
        await expect(p.restartServer(s.id, fast)).rejects.toMatchObject({ name: 'NotFoundError', message: `vast: no instance ${s.id}` });
        expect(reboots(fake, s.id)).toBe(2);
    });

    it('a restart Vast still reports as it was left (running) is not over at the first read: it is, once the container was seen down and runs again', async () => {
        const { p, fake } = make();
        const s = await running(p);
        const inst = fake.state.instances.get(s.id);
        // The reboot is accepted, and the instance reads as before it for two more reads.
        const read = p.getServer.bind(p);
        let stale = 0;
        const seen: string[] = [];
        jest.spyOn(p, 'getServer').mockImplementation(async (id) => {
            const before = { ...inst };
            const lagging = reboots(fake, s.id) === 1 && stale++ < 2;
            if (lagging) Object.assign(inst, { actual_status: 'running' });
            const got = await read(id);
            if (lagging) Object.assign(inst, { actual_status: before.actual_status, relaunching: before.relaunching, reads: before.reads });
            seen.push(got ? got.status : 'gone');
            return got;
        });
        await p.restartServer(s.id, fast);
        expect(seen).toEqual(['running', 'running', 'running', 'pending', 'pending', 'pending', 'running']);
    });

    it('a restart whose host goes silent, or whose container exits for good, did not restart: said at once, not at the end of the wait', async () => {
        for (const [gone, word] of [[{ actual_status: 'offline' }, 'offline/running'], [{ actual_status: 'unknown' }, 'unknown/running']] as const) {
            const { p, fake } = make();
            const s = await running(p);
            const read = p.getServer.bind(p);
            let reads = 0;
            jest.spyOn(p, 'getServer').mockImplementation(async (id) => {
                if (++reads === 2) Object.assign(fake.state.instances.get(s.id), gone, { relaunching: false });
                return read(id);
            });
            await expect(p.restartServer(s.id, fast)).rejects.toMatchObject({ name: 'ProviderError', message: `vast: server ${s.id} is error (${word}): it did not restart` });
            expect(reads).toBe(2);
            jest.restoreAllMocks();
        }
    });

    it('a restart of an instance that is stopped, or stopping, is refused before Vast is asked: its reboot is of a container that runs', async () => {
        const { p, fake } = make({ stopReads: 5 });
        const s = await running(p);
        await p.api.call('PUT', `/api/v0/instances/${s.id}/`, { state: 'stopped' });
        await expect(p.restartServer(s.id)).rejects.toMatchObject({
            name: 'ProviderError', code: 'not_running', message: `vast: server ${s.id} is stopping: only a server that runs is restarted (start it)`,
        });
        await p.stopServer(s.id, fast);
        await expect(p.restartServer(s.id)).rejects.toMatchObject({
            name: 'ProviderError', code: 'not_running', message: `vast: server ${s.id} is stopped: only a server that runs is restarted (start it)`,
        });
        expect(reboots(fake, s.id)).toBe(0);
        expect((await p.getServer(s.id))?.status).toBe('stopped');
    });

    it('a stopped instance bills no run, even before Vast\'s cur_state says so; a running one bills from the rental\'s start', async () => {
        const { p, fake } = make();
        const s = await running(p);
        const inst = fake.state.instances.get(s.id);
        expect((await p.getServerCost(s.id))?.from).toBe(Math.round(inst.start_date * 1000));
        // The container exited on its way to stopped, and cur_state has not caught up.
        Object.assign(inst, { actual_status: 'exited', cur_state: 'running', intended_status: 'stopped' });
        const stopped = await p.getServer(s.id);
        expect(stopped?.status).toBe('stopped');
        expect(stopped?.billingStartedAt).toBeUndefined();
        expect(await p.getServerCost(s.id)).toBeNull();
    });

    it('a start Vast can only queue (its machine\'s GPU is taken) is cancelled: the instance stays stopped, and startServer throws CapacityError', async () => {
        const { p, fake } = make();
        const s = await running(p);
        await p.stopServer(s.id);
        fake.state.queueNextStart = true;
        const e = await p.startServer(s.id).catch((x) => x);
        expect(e).toBeInstanceOf(CapacityError);
        expect(e.message).toMatch(/queued start was cancelled/);
        const states = fake.calls.filter((c) => c.method === 'PUT' && c.path === `/api/v0/instances/${s.id}/`).map((c) => c.body.state);
        expect(states).toEqual(['stopped', 'running', 'stopped']);
        expect((await p.getServer(s.id))?.status).toBe('stopped');
    });
});

describe('Vast private registry login', () => {
    const make = () => {
        const fake = fakeVast();
        return { fake, p: new VastAI({ apiKey: 'vast-test', fetchImpl: fake.fetchImpl, sleep: async () => {} }) };
    };
    const rentals = (fake: ReturnType<typeof fakeVast>) => fake.calls.filter((c) => c.method === 'PUT' && /^\/api\/v0\/asks\/\d+\/$/.test(c.path)).map((c) => c.body);

    it('goes with the rental as docker login arguments, for the host the login names, else the image\'s, else Docker Hub', async () => {
        const { fake, p } = make();
        const offers = await p.listOffers();
        await p.createServer({ name: 'a', offer: offers[0], container: { image: 'ghcr.io/acme/worker:1', registryAuth: { username: 'puller', password: 'ghp_x' } } });
        await p.createServer({ name: 'b', offer: offers[1], container: { image: 'acme/worker:1', registryAuth: { username: 'puller', password: 'dckr_x' } } });
        await p.createServer({ name: 'c', offer: offers[2], container: { image: 'acme/worker:1', registryAuth: { username: 'puller', password: 'x', server: 'registry.example.com:5000' } } });
        await p.createServer({ name: 'd', offer: offers[3], container: { image: 'acme/public:1' } });
        expect(rentals(fake).map((b) => b.image_login)).toEqual(['-u puller -p ghp_x ghcr.io', '-u puller -p dckr_x docker.io', '-u puller -p x registry.example.com:5000', undefined]);
    });

    it('a login part with a space or a quote would split the string: refused before anything is rented; so is a second login in providerOptions', async () => {
        const { fake, p } = make();
        const [offer] = await p.listOffers();
        const o = { name: 'a', offer, container: { image: 'ghcr.io/acme/worker:1' } };
        await expect(p.createServer({ ...o, container: { ...o.container, registryAuth: { username: 'pull er', password: 'p' } } })).rejects.toThrow(/registryAuth username/);
        await expect(p.createServer({ ...o, container: { ...o.container, registryAuth: { username: 'u', password: 'p"q' } } })).rejects.toThrow(/registryAuth password/);
        await expect(p.createServer({ ...o, container: { ...o.container, registryAuth: { username: 'u', password: '' } } })).rejects.toThrow(/registryAuth password/);
        await expect(p.createServer({ ...o, container: { ...o.container, registryAuth: { username: 'u', password: 'p', server: 'ghcr .io' } } })).rejects.toThrow(/registryAuth server/);
        await expect(p.createServer({ ...o, container: { ...o.container, registryAuth: { username: 'u', password: 'p' } }, providerOptions: { image_login: '-u a -p b ghcr.io' } })).rejects.toThrow(/not both/);
        expect(rentals(fake)).toEqual([]);
        await expect(p.createServer(o)).resolves.toMatchObject({ name: 'a' });
    });
});

describe('Vast userData and sshKeys: what the container\'s start runs before its command', () => {
    const make = () => {
        const fake = fakeVast();
        return { fake, p: new VastAI({ apiKey: 'vast-test', fetchImpl: fake.fetchImpl, sleep: async () => {} }) };
    };
    const rentals = (fake: ReturnType<typeof fakeVast>) => fake.calls.filter((c) => c.method === 'PUT' && /^\/api\/v0\/asks\/\d+\/$/.test(c.path)).map((c) => c.body);

    it('keys that log in start an SSH server before the command, in the same entrypoint: sshd first, then a script of the caller\'s, then the command; its port 22 is mapped for it', async () => {
        const { fake, p } = make();
        const [first, second] = await p.listOffers({ minCudaVersion: '12.8' });
        const [a, b] = [await p.addSSHKey(testPublicKey('a'), 'a'), await p.addSSHKey(testPublicKey('b'), 'b')];
        const s = await p.createServer({ name: 'ssh', offer: first, container: { image: 'ghcr.io/acme/app:1', command: ['python', 'serve.py'], ports: ['8000/tcp'] }, sshKeys: [a.id, b.id] });
        expect(rentals(fake).pop()).toMatchObject({
            runtype: 'args', onstart: 'sh', args: ['-c', `${sshdBootScript([a.publicKey, b.publicKey])}exec "$@"`, 'asap-vps', 'python', 'serve.py'],
            env: { '-p 8000:8000': '1', '-p 22:22': '1' },
        });
        // Its endpoint is the public port its port 22 is mapped to, on the machine's address: not Vast's proxy, which nothing listens behind.
        const running = await p.waitUntilRunning(s.id, fast);
        const mapped = running.ports!.find((x) => x.privatePort === 22)!;
        expect(running.ssh).toEqual({ host: running.ip, port: mapped.publicPort, username: 'root' });
        expect(running.ssh!.host).not.toBe('ssh5.vast.ai');
        expect(fake.machine!(running.ssh!.host, running.ssh!.port)?.keys).toEqual([a.publicKey, b.publicKey]);
        // With a script of the caller's own: after the SSH server, before the command.
        const script = '#!/bin/bash\necho "asap-vps-boot=ok" > /tmp/booted';
        await p.createServer({ name: 'both', offer: second, container: { image: MACHINE_TYPES.UBUNTU_24, command: ['sleep', '60'] }, userData: script, sshKeys: [a.id] });
        expect(rentals(fake).pop().args).toEqual(['-c', `${sshdBootScript([a.publicKey])}${userDataScript(script)}exec "$@"`, 'asap-vps', 'sleep', '60']);
    });

    it('an instance that runs is returned by waitUntilRunning once each port it was launched to expose is mapped, its port 22 among them: a read that says running before then is not one to log in from', async () => {
        const fake = fakeVast();
        // Vast as the fake has it, but for the first reads that say running: those come without the port mappings, as a platform
        // that maps a container's ports a moment after it reads as running gives them (the live rentals of 2026-10-12 did not; this is not theirs to promise).
        let withoutPorts = 3;
        const reads: string[] = [];
        const p = new VastAI({ apiKey: 'vast-test', sleep: noSleep, fetchImpl: (async (url: string, init?: RequestInit) => {
            const answer = await fake.fetchImpl(url, init);
            if ((init?.method ?? 'GET') !== 'GET' || !/\/instances\//.test(new URL(url).pathname)) return answer;
            const body = await answer.json();
            for (const i of ([] as any[]).concat(body.instances ?? [])) {
                if (i?.actual_status !== 'running') continue;
                if (withoutPorts > 0) i.ports = {};
                reads.push(Object.keys(i.ports ?? {}).length ? 'mapped' : 'running, no ports');
            }
            if (reads.length) withoutPorts--;
            return json(200, body);
        }) as typeof fetch });
        const [offer] = await p.listOffers();
        const key = await p.addSSHKey(testPublicKey('k'), 'k');
        const s = await p.createServer({ name: 'ssh', offer, container: { image: 'ghcr.io/acme/app:1', command: ['serve'], ports: ['8000/tcp', '53/udp'] }, sshKeys: [key.id] });
        const running = await p.waitUntilRunning(s.id, fast);
        // Not returned at the reads that said running with nothing mapped: at the first that names where it is reached.
        expect(reads.slice(0, 3)).toEqual(['running, no ports', 'running, no ports', 'running, no ports']);
        expect(reads[reads.length - 1]).toBe('mapped');
        expect(running.ports!.map((x) => `${x.privatePort}/${x.protocol}`).sort()).toEqual(['22/tcp', '53/udp', '8000/tcp']);
        expect(running.ssh).toEqual({ host: running.ip, port: running.ports!.find((x) => x.privatePort === 22)!.publicPort, username: 'root' });
        // One that asked for no port is returned as soon as it runs, mapped or not.
        withoutPorts = 3;
        const plain = await p.createServer({ name: 'plain', offer: (await p.listOffers())[0], container: { image: 'ghcr.io/acme/app:1', command: ['serve'] } });
        const before = reads.length;
        expect((await p.waitUntilRunning(plain.id, fast)).status).toBe('running');
        expect(reads.slice(before)).toEqual(['running, no ports']);
    });

    it('one whose ports are never mapped is not returned as if it could be reached: the wait runs out, and says what it was waiting for', async () => {
        const fake = fakeVast();
        const clock = waitingClock();
        const p = new VastAI({ apiKey: 'vast-test', sleep: clock.sleep, fetchImpl: (async (url: string, init?: RequestInit) => {
            const answer = await fake.fetchImpl(url, init);
            if ((init?.method ?? 'GET') !== 'GET' || !/\/instances\//.test(new URL(url).pathname)) return answer;
            const body = await answer.json();
            for (const i of ([] as any[]).concat(body.instances ?? [])) if (i) i.ports = null;
            return json(200, body);
        }) as typeof fetch });
        const key = await p.addSSHKey(testPublicKey('k'), 'k');
        const s = await p.createServer({ name: 'ssh', offer: (await p.listOffers())[0], image: MACHINE_TYPES.UBUNTU_24, sshKeys: [key.id] });
        try {
            await expect(p.waitUntilRunning(s.id, { timeoutMs: 60_000, intervalMs: 10_000 })).rejects.toMatchObject({
                name: 'ProviderError', code: 'timeout',
                message: expect.stringMatching(/^vast: timed out after 60 s waiting for server \d+: running \(running\/running\), which has not said where it is reached yet \(its SSH endpoint, its ports\)$/),
            });
        } finally {
            clock.restore();
        }
    });

    it('an image named by the library\'s enums is logged in to as it is, kept up; one of the caller\'s own with no command is refused before anything is read or rented, and Vast\'s own ssh launch mode is another thing', async () => {
        const { fake, p } = make();
        const [offer] = await p.listOffers();
        const key = await p.addSSHKey(testPublicKey('k'), 'k');
        await p.createServer({ name: 'ubuntu', offer, image: MACHINE_TYPES.UBUNTU_22, sshKeys: [key.id] });
        expect(rentals(fake).pop()).toMatchObject({ image: 'ubuntu:22.04', onstart: 'sh', args: ['-c', `${sshdBootScript([key.publicKey])}exec "$@"`, 'asap-vps', 'sleep', 'infinity'] });
        const asked = fake.calls.length;
        await expect(p.createServer({ name: 'own', offer: '101', container: { image: 'ghcr.io/acme/app:1' }, sshKeys: [key.id] })).rejects.toMatchObject({
            name: 'NotSupportedError',
            message: 'vast: createServer option "sshKeys" without "container.command" on an image of your own (an SSH server is started before the command, which replaces the image\'s own start: say what it runs) is not supported',
        });
        await expect(p.createServer({ name: 'mode', offer: '101', container: { image: 'ghcr.io/acme/app:1', command: ['serve'] }, sshKeys: [key.id], providerOptions: { runtype: 'ssh' } }))
            .rejects.toMatchObject({ name: 'ProviderError', message: 'vast: pass sshKeys or providerOptions.runtype, not both' });
        expect(fake.calls).toHaveLength(asked);
        // A key the account does not hold is refused, and nothing is rented.
        const rented = rentals(fake).length;
        await expect(p.createServer({ name: 'none', offer: '101', container: { image: 'ghcr.io/acme/app:1', command: ['serve'] }, sshKeys: ['no-such-key'] })).rejects.toBeInstanceOf(NotFoundError);
        expect(rentals(fake)).toHaveLength(rented);
        // An instance rented without keys maps no port 22 and starts no SSH server: nothing answers for it.
        const plain = await p.waitUntilRunning((await p.createServer({ name: 'plain', offer: '101', container: { image: 'ghcr.io/acme/app:1', command: ['serve'] } })).id, fast);
        expect(rentals(fake).pop().env).toBeUndefined();
        expect(plain.ports?.some((x) => x.privatePort === 22) ?? false).toBe(false);
        expect(fake.machine!(plain.ip!, 22)).toBeUndefined();
    });

    it('userData is run by the entrypoint, `sh -c <start>`, which then hands over to the command; without one, args are the command', async () => {
        const { fake, p } = make();
        const offers = await p.listOffers();
        const script = '#!/bin/bash\necho "asap-vps-boot=ok" > /tmp/booted';
        await p.createServer({ name: 'a', offer: offers[0], container: { image: 'nvidia/cuda:12.8.1-base-ubuntu24.04', command: ['bash', '-c', 'echo "asap-vps-cmd=ran"; sleep 1'] }, userData: script });
        await p.createServer({ name: 'b', offer: offers[1], container: { image: 'nvidia/cuda:12.8.1-base-ubuntu24.04', command: ['nvidia-smi', '-L'] } });
        const [withScript, plain] = rentals(fake);
        expect(withScript).toMatchObject({ runtype: 'args', onstart: 'sh', args: ['-c', `${userDataScript(script)}exec "$@"`, 'asap-vps', 'bash', '-c', 'echo "asap-vps-cmd=ran"; sleep 1'] });
        expect(plain).toMatchObject({ runtype: 'args', args: ['nvidia-smi', '-L'] });
        expect(plain.onstart).toBeUndefined();
    });

    it('a container\'s own entrypoint is `onstart`, which is one word: the program; the rest of it, and the command, are its args', async () => {
        const { fake, p } = make();
        const offers = await p.listOffers();
        const start = async (container: Pick<ContainerSpec, 'entrypoint' | 'command'>, o: Partial<CreateServerOptions<VastTypes>> = {}) => {
            await p.createServer({ name: 'e', offer: offers[rentals(fake).length], container: { image: 'ghcr.io/acme/app:1', ...container }, ...o });
            const { runtype, onstart, args } = rentals(fake).pop();
            return { runtype, onstart, args };
        };
        expect(await start({ entrypoint: ['python', '-u'], command: ['serve.py'] })).toEqual({ runtype: 'args', onstart: 'python', args: ['-u', 'serve.py'] });
        expect(await start({ entrypoint: ['/start.sh'] })).toEqual({ runtype: 'args', onstart: '/start.sh' });
        expect(await start({ entrypoint: [], command: ['serve', '--port', '8000'] })).toEqual({ runtype: 'args', onstart: 'serve', args: ['--port', '8000'] });
        // Where the library starts something first, `sh` is the program, and the whole command line what it hands over to: one with no command says what runs all the same.
        const script = '#!/bin/sh\ntrue\n';
        expect(await start({ entrypoint: ['/opt/my app/start', '--fast'] }, { userData: script })).toEqual({
            runtype: 'args', onstart: 'sh', args: ['-c', `${userDataScript(script)}exec "$@"`, 'asap-vps', '/opt/my app/start', '--fast'],
        });
    });

    it('an entrypoint Vast cannot be told is refused before anything is rented: a program with a space or a quote in its name, and one beside Vast\'s own fields for it', async () => {
        const { fake, p } = make();
        const [offer] = await p.listOffers();
        const create = (entrypoint: string[], providerOptions: Record<string, unknown> = {}) => p.createServer({ name: 'e', offer, container: { image: 'ghcr.io/acme/app:1', entrypoint }, providerOptions });
        for (const program of ['/opt/my app/start', "/it's", '/a"b', 'C:\\start']) {
            await expect(create([program, '--fast'])).rejects.toMatchObject({
                name: 'NotSupportedError',
                message: `vast: createServer option "container.entrypoint" with a space, a quote or a backslash in its program, ${JSON.stringify(program)} (Vast takes the program as a docker flag: have a shell run it, ["sh", "-c", ...]) is not supported`,
            });
        }
        for (const [field, value] of [['runtype', 'ssh'], ['onstart', 'echo hi'], ['args', []], ['args_str', 'serve']] as const) {
            await expect(create(['/start.sh'], { [field]: value })).rejects.toMatchObject({ name: 'ProviderError', message: `vast: pass container.entrypoint or providerOptions.${field}, not both` });
        }
        expect(rentals(fake)).toEqual([]);
    });

    it('a cloud-config, or a script with no command to hand over to, is refused before anything is rented', async () => {
        const { fake, p } = make();
        const [offer] = await p.listOffers();
        await expect(p.createServer({ name: 'a', offer, container: { image: 'busybox', command: ['true'] }, userData: '#cloud-config\nruncmd: [true]' })).rejects.toThrow(NotSupportedError);
        await expect(p.createServer({ name: 'a', offer, container: { image: 'busybox' }, userData: 'echo hi' })).rejects.toThrow(/without "container\.command"/);
        expect(rentals(fake)).toEqual([]);
    });

    it('cloud-config is told by how it starts, blank space before it and all; a script that only mentions it is a script', async () => {
        const { fake, p } = make();
        const [offer] = await p.listOffers();
        await expect(p.createServer({ name: 'a', offer, container: { image: 'busybox', command: ['true'] }, userData: '\n  #cloud-config\nruncmd: [true]' }))
            .rejects.toThrow('createServer option "userData" as cloud-config (a container runs no cloud-init: pass a script) is not supported');
        expect(rentals(fake)).toEqual([]);
        const script = '#!/bin/sh\necho "not #cloud-config" > /tmp/note';
        await p.createServer({ name: 'b', offer, container: { image: 'busybox', command: ['true'] }, userData: script });
        expect(rentals(fake)).toMatchObject([{ onstart: 'sh', args: ['-c', `${userDataScript(script)}exec "$@"`, 'asap-vps', 'true'] }]);
    });
});

describe('Vast volumes: storage on one machine, mounted by an instance rented there (observed 2026-10-06)', () => {
    const make = (o: Parameters<typeof fakeVast>[0] = {}) => {
        const fake = fakeVast(o);
        return { fake, p: new VastAI({ apiKey: 'vast-test', fetchImpl: fake.fetchImpl, sleep: noSleep }) };
    };
    const IMAGE = { container: { image: 'nvidia/cuda:12.8.1-base-ubuntu24.04', command: ['sleep', 'infinity'] } };
    const rentals = (fake: ReturnType<typeof fakeVast>) => fake.calls.filter((c) => c.method === 'PUT' && /^\/api\/v0\/asks\/\d+\/$/.test(c.path)).map((c) => c.body);

    it('an offer names its machine among its regions; offersOn finds the offers on a machine, interruptible ones when asked', async () => {
        const { p } = make();
        const [offer] = await p.listOffers({ kind: 'gpu' });
        expect(offer.regions).toEqual(['machine:14', 'Ohio, US']);
        expect((await p.offersOn('machine:14')).map((o) => o.id)).toEqual(['104']);
        expect((await p.offersOn('machine:14', { includeInterruptible: true })).map((o) => o.id)).toEqual(['104:bid:0.05', '104']);
        expect(await p.offersOn('machine:999')).toEqual([]);
        await expect(p.offersOn('Ohio, US')).rejects.toThrow(/names no machine/);
        // The query means what it means in listOffers: a kind that is none is refused, not read as one.
        expect((await p.offersOn('machine:14', { kind: 'gpu' })).map((o) => o.id)).toEqual(['104']);
        expect(await p.offersOn('machine:14', { kind: 'cpu' })).toEqual([]);
        await expect(p.offersOn('machine:14', { kind: 'GPU' as ComputeKind })).rejects.toMatchObject({ name: 'ProviderError', message: 'asap-vps: bad kind "GPU": use one of gpu, cpu, any' });
    });

    it('createVolume rents the machine\'s storage, named as Vast takes names; read, listed (a withdrawn network volume is not), deleted, idempotently', async () => {
        const { p, fake } = make();
        const vol = await p.createVolume({ name: 'weights_1', region: 'machine:14', sizeGb: 20, ...fast });
        expect(vol).toMatchObject({ provider: 'vast', name: 'weights_1', region: 'machine:14', shared: false, sizeGb: 20, status: 'available', providerStatus: 'created',
            serverIds: [], mountPath: '/data' });
        expect(vol.createdAt).toBe(Math.round(vol.raw.start_date! * 1000));
        // Rented for 30 days, at the machine's storage price (0.2 a GB a month) for 20 GB, charged by the hour over 720.
        expect(vol.raw).toMatchObject({ type: 'machine', machine_id: 14, storage_total_cost: (20 * 0.2) / 720 });
        // (To the second: the two dates are two readings of the clock.)
        expect(vol.raw.end_date! - vol.raw.start_date!).toBeCloseTo(30 * 86_400, 0);
        expect(last(fake.calls.filter((c) => c.method === 'PUT' && c.path === '/api/v0/volumes/'))?.body).toEqual({ id: 5014, size: 20, name: 'weights_1' });
        // Rented from the machine's storage offers with room for it, cheapest first.
        const search = last(fake.calls.filter((c) => c.path === '/api/v0/volumes/search/'));
        expect([search?.method, search?.body]).toEqual(['POST', { machine_id: { eq: 14 }, disk_space: { gte: 20 }, order: [['storage_cost', 'asc']], limit: 64, allocated_storage: 20 }]);
        expect(await p.getVolume(vol.id)).toMatchObject({ id: vol.id });
        expect((await p.listVolumes()).map((v) => v.name)).toEqual(['weights_1']);
        await p.deleteVolume(vol.id, fast);
        expect(await p.getVolume(vol.id)).toBeNull();
        await expect(p.deleteVolume(vol.id)).resolves.toBeUndefined();
        // Deleted by someone else between the read and the delete: still no error.
        const other = await p.createVolume({ name: 'race', region: 'machine:14', sizeGb: 1, ...fast });
        fake.state.volumes.delete(other.id);
        await expect(p.deleteVolume(other.id, fast)).resolves.toBeUndefined();
    });

    it('refuses before anything is made: a name Vast does not take, a size that is none, a region that is no machine; a machine with no room is a CapacityError', async () => {
        const { p, fake } = make();
        for (const name of ['asap-vps-vol', 'a b', 'x'.repeat(65), '']) {
            await expect(p.createVolume({ name, region: 'machine:14', sizeGb: 1 })).rejects.toThrow(/letters, digits and underscores only, at most 64/);
        }
        for (const sizeGb of [0, -2, NaN]) await expect(p.createVolume({ name: 'v', region: 'machine:14', sizeGb })).rejects.toThrow(`vast: a volume is at least 1 GB (sizeGb), not ${sizeGb}`);
        await expect(p.createVolume({ name: 'v', region: 'Ohio, US', sizeGb: 1 })).rejects.toThrow(/on one machine: region "Ohio, US" names none/);
        expect(fake.calls).toEqual([]);
        await expect(p.createVolume({ name: 'v', region: 'machine:14', sizeGb: 401 })).rejects.toBeInstanceOf(CapacityError);
        await expect(p.createVolume({ name: 'v', region: 'machine:14', sizeGb: 401 })).rejects.toThrow('machine 14 has no room for a volume of 401 GB now');
        expect(fake.state.volumes.size).toBe(1);
    });

    it('takes the id from the volume\'s name where the answer has no volume_id, and says so where it has neither', async () => {
        const { fake } = make();
        const real = fake.fetchImpl;
        let answer: unknown = { success: true, volume_name: 'V.%ID%' };
        const wrapped = (async (url: string, init?: RequestInit) => {
            const r = await real(url, init);
            if (init?.method !== 'PUT' || !String(url).endsWith('/api/v0/volumes/')) return r;
            const id = ((await r.json()) as { volume_id: number }).volume_id;
            return new Response(JSON.stringify(answer).replace('%ID%', String(id)), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as unknown as typeof fetch;
        const q = new VastAI({ apiKey: 'vast-test', fetchImpl: wrapped, sleep: noSleep });
        expect((await q.createVolume({ name: 'by_name', region: 'machine:14', sizeGb: 1, ...fast })).name).toBe('by_name');
        answer = { success: true };
        await expect(q.createVolume({ name: 'no_id', region: 'machine:14', sizeGb: 1, ...fast })).rejects.toThrow(/returned no volume id/);
    });

    it('an instance rented on its machine mounts it, at /data or the mount\'s path; it is attached till the instance is gone, then free again', async () => {
        const { p, fake } = make({ volumeReleaseReads: 2 });
        const [offer] = await p.listOffers({ kind: 'gpu' });
        const vol = await p.createVolume({ name: 'data', region: 'machine:14', sizeGb: 10, ...fast });
        const s = await p.createServer({ name: 'with-volume', offer, ...IMAGE, mounts: [{ volume: vol }] });
        expect(last(rentals(fake))?.volume_info).toEqual({ create_new: false, volume_id: Number(vol.id), mount_path: '/data' });
        const running = await p.waitUntilRunning(s.id, fast);
        expect(running.mounts).toEqual([{ volumeId: vol.id, path: '/data' }]);
        expect(await p.getVolume(vol.id)).toMatchObject({ status: 'attached', serverIds: [s.id] });
        await expect(p.deleteVolume(vol.id)).rejects.toThrow(`volume ${vol.id} is attached to instance ${s.id}: delete the instance first`);
        // Deleted: verified gone, and the volume no longer lists it (Vast lets go a read or two later).
        await p.deleteServer(s.id, fast);
        expect(await p.getVolume(vol.id)).toMatchObject({ status: 'available', serverIds: [] });
        // Mounted again, by id, at a path of its own, by an offer given as its id (its machine read from Vast).
        fake.state.asks.find((a) => a.id === 104)!.rentable = true;
        const again = await p.createServer({ name: 'again', offer: '104', ...IMAGE, mounts: [{ volume: vol.id, path: '/models' }] });
        expect((await p.waitUntilRunning(again.id, fast)).mounts).toEqual([{ volumeId: vol.id, path: '/models' }]);
        await p.deleteServer(again.id, fast);
        await p.deleteVolume(vol.id, fast);
    });

    it('refuses before anything is rented: two volumes, a volume that is not there, one on another machine, one another instance mounts', async () => {
        const { p, fake } = make();
        const [offer] = await p.listOffers({ kind: 'gpu' });
        const vol = await p.createVolume({ name: 'here', region: 'machine:14', sizeGb: 10, ...fast });
        const far = await p.createVolume({ name: 'far', region: 'machine:11', sizeGb: 10, ...fast });
        const base = { name: 'x', offer, ...IMAGE };
        await expect(p.createServer({ ...base, mounts: [{ volume: vol }, { volume: far }] })).rejects.toBeInstanceOf(NotSupportedError);
        await expect(p.createServer({ ...base, mounts: [{ volume: '424242' }] })).rejects.toThrow(/no volume 424242/);
        await expect(p.createServer({ ...base, mounts: [{ volume: far.id }] })).rejects.toThrow(`volume ${far.id} is on machine:11: only an instance rented there mounts it, and offer 104 is on machine:14`);
        await expect(p.createServer({ ...base, offer: '104', mounts: [{ volume: far.id }] })).rejects.toThrow(/is on machine:11/);
        expect(rentals(fake)).toEqual([]);
        const holder = await p.createServer({ ...base, name: 'holder', mounts: [{ volume: vol.id }] });
        const other = (await p.listOffers({ kind: 'gpu' }))[0];
        fake.state.asks.find((a) => a.id === Number(other.id))!.machine_id = 14;
        await expect(p.createServer({ ...base, offer: other.id, mounts: [{ volume: vol.id }] })).rejects.toThrow(`volume ${vol.id} is attached to instance ${holder.id}: one instance mounts it at a time`);
        // Vast lists a volume's instances: every one is named.
        fake.state.volumes.get(vol.id).instances.push(424242);
        await expect(p.createServer({ ...base, offer: other.id, mounts: [{ volume: vol.id }] })).rejects.toThrow(`volume ${vol.id} is attached to instance ${holder.id}, 424242: one instance mounts it at a time`);
        // An offer whose machine Vast does not say is not where any volume is.
        delete (fake.state.asks.find((a) => a.id === 102) as { machine_id?: number }).machine_id;
        await expect(p.createServer({ ...base, offer: '102', mounts: [{ volume: far.id }] }))
            .rejects.toThrow(`volume ${far.id} is on machine:11: only an instance rented there mounts it, and offer 102 is on (an unknown machine)`);
        expect(rentals(fake)).toHaveLength(1);
    });

    it('reads an instance\'s volumes from its volume_info, each at the path its env\'s docker flag gives the volume\'s name; a volume in use is attached', async () => {
        const { instanceMounts, toVolume } = jest.requireActual('./mappers') as typeof import('./mappers');
        // As Vast's instance list has them (observed 2026-10-06): the env as pairs, the mount's flag among them.
        expect(instanceMounts({ id: 1, extra_env: [['-v data_1:/models/x', '1'], ['CONTAINER_RUNTIME', 'gvisor']],
            volume_info: [{ id: 7, label: 'data_1', type: 'machine' }, { id: 8, label: 'unflagged' }, { label: 'no_id' }] })).toEqual([{ volumeId: '7', path: '/models/x' }, { volumeId: '8' }]);
        // The env as an object (as a rental sends it), a volume without a name, no volumes.
        expect(instanceMounts({ id: 1, extra_env: { '-v data_1:/d': '1' }, volume_info: [{ id: 7, label: 'data_1' }] })).toEqual([{ volumeId: '7', path: '/d' }]);
        expect(instanceMounts({ id: 1, volume_info: [{ id: 7, label: null }] })).toEqual([{ volumeId: '7' }]);
        expect(instanceMounts({ id: 1 })).toEqual([]);
        expect(toVolume({ id: 5, machine_id: 3, instances: [{ id: 9 }, { id: null }], status: 'in-use' })).toMatchObject({
            name: '', status: 'attached', providerStatus: 'in-use', serverIds: ['9'], region: 'machine:3',
        });
        // In use a moment after its instance is gone, then created again; a status Vast has not shown is unknown.
        expect(toVolume({ id: 5, machine_id: 3, instances: [], status: 'in-use' }).status).toBe('attached');
        expect(toVolume({ id: 5, machine_id: 3, status: 'weird' })).toMatchObject({ status: 'unknown', serverIds: [] });
        expect(toVolume({ id: 5, machine_id: 3 }).sizeGb).toBeUndefined();
    });

    it('a volume Vast lists without a type is one of a machine\'s', async () => {
        const { p, fake } = make();
        const vol = await p.createVolume({ name: 'untyped', region: 'machine:14', sizeGb: 1, ...fast });
        delete fake.state.volumes.get(vol.id).type;
        expect((await p.listVolumes()).map((v) => [v.id, v.region])).toEqual([[vol.id, 'machine:14']]);
    });

    it('the storage search is a read, sent again on a server error; all of a machine\'s room can be taken', async () => {
        const fake = fakeVast();
        let searched = 0;
        const p = new VastAI({ apiKey: 'vast-test', sleep: noSleep, fetchImpl: answering(fake, (_, path) => {
            if (path !== '/api/v0/volumes/search/') return undefined;
            return searched++ === 0 ? json(503, { success: false, error: 'server_error', msg: 'upstream timeout' }) : undefined;
        }) });
        // The machine has 400 GB of room.
        expect(await p.createVolume({ name: 'all_of_it', region: 'machine:14', sizeGb: 400, ...fast })).toMatchObject({ region: 'machine:14', sizeGb: 400, status: 'available' });
        expect(searched).toBe(2);
    });

    it('rents from a storage offer of that machine with room for the size, whatever else the search answers', async () => {
        const fake = fakeVast();
        // Another machine's offer with room, this machine's with too little, then the one to take.
        const offers = [{ id: 5011, machine_id: 11, disk_space: 400, storage_cost: 0.1 }, { id: 5099, machine_id: 14, disk_space: 5, storage_cost: 0.15 },
            { id: 5014, machine_id: 14, disk_space: 400, storage_cost: 0.2 }];
        const p = new VastAI({ apiKey: 'vast-test', sleep: noSleep, fetchImpl: answering(fake, (_, path) => (path === '/api/v0/volumes/search/' ? json(200, { offers }) : undefined)) });
        expect(await p.createVolume({ name: 'here', region: 'machine:14', sizeGb: 20, ...fast })).toMatchObject({ region: 'machine:14', sizeGb: 20 });
        expect(fake.calls.filter((c) => c.method === 'PUT' && c.path === '/api/v0/volumes/').map((c) => c.body.id)).toEqual([5014]);
    });

    it('createVolume and deleteVolume time out saying what Vast last showed: the volume not listed yet, or still listed as it was', async () => {
        const fake = fakeVast();
        let unlisted = false;
        let kept = false;
        const p = new VastAI({ apiKey: 'vast-test', sleep: noSleep, fetchImpl: answering(fake, (method, path) => {
            if (unlisted && method === 'GET' && path === '/api/v0/volumes') return json(200, { volumes: [] });
            return kept && method === 'DELETE' && path === '/api/v0/volumes/' ? json(200, { success: true }) : undefined;
        }) });
        unlisted = true;
        const e = await p.createVolume({ name: 'unlisted', region: 'machine:14', sizeGb: 1, timeoutMs: 0 }).catch((x) => x);
        const id = Math.max(...[...fake.state.volumes.values()].map((v) => v.id));
        expect(e.message).toBe(`vast: timed out after 0 s waiting for volume ${id}: not listed`);
        unlisted = false;
        kept = true;
        await expect(p.deleteVolume(String(id), { timeoutMs: 0 })).rejects.toThrow(`timed out after 0 s waiting for delete of volume ${id}: created`);
    });

    it('a delete that times out says what is left: the instance, which may still bill, or a volume Vast never lets go of', async () => {
        const fake = fakeVast({ volumeReleaseReads: 1e9 });
        let kept = false;
        const p = new VastAI({ apiKey: 'vast-test', sleep: noSleep, fetchImpl: answering(fake, (method, path) => (kept && method === 'DELETE' && /^\/api\/v0\/instances\/\d+\/$/.test(path)
            ? json(200, { success: true, msg: 'destroying instance' }) : undefined)) });
        const vol = await p.createVolume({ name: 'data', region: 'machine:14', sizeGb: 10, ...fast });
        const s = await p.waitUntilRunning(await p.createServer({ name: 'x', offer: '104', ...IMAGE, mounts: [{ volume: vol }] }), fast);
        // The delete is taken, but the instance stays.
        kept = true;
        await expect(p.deleteServer(s, { timeoutMs: 0 })).rejects.toMatchObject({
            code: 'timeout', message: `vast: server ${s.id} is not deleted after 0 s (still running (running/running) after its delete was accepted): it may still bill`,
        });
        kept = false;
        await expect(p.deleteServer(s, { timeoutMs: 0 })).rejects.toThrow(`timed out after 0 s waiting for volume ${vol.id} to let go of instance ${s.id}: still in use by instance ${s.id}, which is gone`);
        expect(await p.getServer(s.id)).toBeNull();
    });
});

describe('Vast images: snapshots an instance pushes to a registry of yours (observed 2026-10-06)', () => {
    const make = (o: Parameters<typeof fakeVast>[0] = {}, snapshots: typeof FAKE_SNAPSHOTS | undefined = FAKE_SNAPSHOTS) => {
        const fake = fakeVast(o);
        return { fake, p: new VastAI({ apiKey: 'vast-test', fetchImpl: fake.fetchImpl, sleep: noSleep, snapshots }) };
    };
    const IMAGE = { container: { image: 'nvidia/cuda:12.8.1-base-ubuntu24.04', command: ['sleep', 'infinity'] } };
    const rentals = (fake: ReturnType<typeof fakeVast>) => fake.calls.filter((c) => c.method === 'PUT' && /^\/api\/v0\/asks\/\d+\/$/.test(c.path)).map((c) => c.body);
    const running = async (p: VastAI, offer = '104') => p.waitUntilRunning((await p.createServer({ name: 'source', offer, ...IMAGE })).id, fast);

    it('createImage has Vast push a snapshot (the repository with its registry and no tag, the instance in the URL only), waits for its tag, and names it', async () => {
        const { p, fake } = make();
        const s = await running(p);
        const image = await p.createImage(s.id, { name: 'trained-v1', ...fast });
        expect(last(fake.calls.filter((c) => c.path.startsWith('/api/v0/instances/take_snapshot/')))).toMatchObject({
            method: 'POST', path: `/api/v0/instances/take_snapshot/${s.id}/`,
            body: { container_registry: 'registry.fake', personal_repo: 'registry.fake/acme/snapshots', docker_login_user: 'pusher', docker_login_pass: 'push-secret', pause: 'true' },
        });
        expect(image).toMatchObject({ provider: 'vast', id: 'registry.fake/acme/snapshots:trained-v1', name: 'trained-v1', status: 'available', providerStatus: 'pushed', regions: [] });
        expect(image.raw).toMatchObject({ reference: image.id, tag: 'trained-v1', digest: expect.stringMatching(/^sha256:/) });
        // Its layers as the registry stores them, in GB (1e9 bytes): read back through the Registry API, not from the provider.
        const stored = await new RegistryClient('registry.fake', { username: 'pusher', password: 'push-secret' }, fake.fetchImpl).manifest('acme/snapshots', 'trained-v1');
        expect(image.sizeGb).toBe(stored!.json.layers.reduce((n: number, l: { size: number }) => n + l.size, 0) / 1e9);
        // Vast's own tag and the name are one image: listed once, under its name.
        const tags = fake.registry.tags.get('acme/snapshots')!;
        expect([...tags.keys()].sort()).toEqual([expect.stringMatching(new RegExp(`^instance_${s.id}_at_October_6th_2026_at_\\d+-\\d\\d-\\d\\d_[AP]M_UTC$`)), 'trained-v1'].sort());
        expect(new Set(tags.values()).size).toBe(1);
        expect((await p.listImages()).map((i) => [i.name, i.raw.digest])).toEqual([['trained-v1', image.raw.digest]]);
        expect(await p.getImage(image.id)).toMatchObject({ id: image.id, name: 'trained-v1', raw: { digest: image.raw.digest } });
        // A snapshot taken elsewhere (no name): listed under Vast's tag; a stopped instance can be snapshotted too.
        await p.stopServer(s.id);
        const again = await p.createImage(s.id, { name: 'stopped-v2', ...fast });
        expect(again.name).toBe('stopped-v2');
        fake.registry.push('acme/snapshots', 'instance_1_at_October_1st_2026_at_1-00-00_AM_UTC', 'console');
        expect((await p.listImages()).map((i) => i.name).sort()).toEqual(['instance_1_at_October_1st_2026_at_1-00-00_AM_UTC', 'stopped-v2', 'trained-v1']);
    });

    it('boots on any machine, pulled with the snapshot login unless the create gives one; deleted with every tag of it, idempotently', async () => {
        const { p, fake } = make();
        const image = await p.createImage((await running(p)).id, { name: 'boot-me', ...fast });
        await p.createServer({ name: 'from-snapshot', offer: '101', container: { image: image.id, command: ['nvidia-smi'] } });
        expect(last(rentals(fake))).toMatchObject({ image: image.id, image_login: '-u pusher -p push-secret registry.fake' });
        await p.createServer({ name: 'own-login', offer: '102', container: { image: image.id, command: ['nvidia-smi'], registryAuth: { username: 'other', password: 'pw' } } });
        expect(last(rentals(fake))?.image_login).toBe('-u other -p pw registry.fake');
        // Another repository's image (or Docker Hub's) goes with no login.
        await p.createServer({ name: 'public', offer: '106', container: { image: 'registry.fake/acme/other:1', command: ['nvidia-smi'] } });
        expect(last(rentals(fake))?.image_login).toBeUndefined();
        await p.deleteImage(image.id);
        expect(await p.getImage(image.id)).toBeNull();
        expect(fake.registry.tags.get('acme/snapshots')!.size).toBe(0);
        await expect(p.deleteImage(image.id)).resolves.toBeUndefined();
    });

    it('refuses before anything is asked: no snapshot repository, a name that is no tag, a name the repository has; another repository\'s image is none of its', async () => {
        const { p, fake } = make();
        const s = await running(p);
        const bare = new VastAI({ apiKey: 'vast-test', fetchImpl: fake.fetchImpl, sleep: noSleep });
        await expect(bare.createImage(s.id, { name: 'x' })).rejects.toThrow(/Vast keeps no images: createImage pushes a snapshot to a registry of yours, so pass `snapshots`/);
        expect(await bare.listImages()).toEqual([]);
        expect(await bare.getImage('registry.fake/acme/snapshots:x')).toBeNull();
        await expect(bare.deleteImage('registry.fake/acme/snapshots:x')).resolves.toBeUndefined();
        for (const name of ['-starts-with-dash', 'has space', 'x'.repeat(129), '']) await expect(p.createImage(s.id, { name })).rejects.toThrow(/it is the image's tag/);
        fake.registry.push('acme/snapshots', 'taken');
        await expect(p.createImage(s.id, { name: 'taken' })).rejects.toThrow('image registry.fake/acme/snapshots:taken exists already: delete it, or pick another name');
        expect(fake.calls.filter((c) => c.path.startsWith('/api/v0/instances/take_snapshot/'))).toEqual([]);
        // Not its repository: no image of its, nothing deleted.
        fake.registry.push('acme/other', 'v1');
        expect(await p.getImage('registry.fake/acme/other:v1')).toBeNull();
        await p.deleteImage('registry.fake/acme/other:v1');
        expect(fake.registry.tags.get('acme/other')!.size).toBe(1);
        expect(await p.getImage('ubuntu:24.04')).toBeNull();
    });

    it('a snapshot that never comes times out saying so; another instance\'s snapshot is not taken for it', async () => {
        const { p, fake } = make({ snapshotReads: 1e9 });
        const s = await running(p);
        fake.registry.push('acme/snapshots', 'instance_999_at_October_6th_2026_at_1-00-00_AM_UTC', 'another');
        await expect(p.createImage(s.id, { name: 'never', intervalMs: 0, timeoutMs: 20 })).rejects.toThrow(/timed out after 0 s waiting for the snapshot of instance \d+ in registry.fake\/acme\/snapshots: not pushed yet/);
        expect(fake.registry.tags.get('acme/snapshots')!.has('never')).toBe(false);
    });

    it('createImage waits up to an hour by default, reading the repository every 30 s', async () => {
        const { p, fake } = make({ snapshotReads: 1e9 });
        const s = await running(p);
        // The clock moves only as the provider sleeps.
        let now = Date.now();
        const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
        try {
            let listed = 0;
            const counting = (async (url: string, init?: RequestInit) => {
                const r = await fake.fetchImpl(url, init);
                // Each read of the tags (its login's challenge aside).
                if (new URL(url).pathname === '/v2/acme/snapshots/tags/list' && r.status === 200) listed++;
                return r;
            }) as typeof fetch;
            const q = new VastAI({ apiKey: 'vast-test', fetchImpl: counting, sleep: async (ms) => { now += ms; }, snapshots: FAKE_SNAPSHOTS });
            await expect(q.createImage(s.id, { name: 'never' })).rejects.toThrow(`timed out after 3600 s waiting for the snapshot of instance ${s.id} in registry.fake/acme/snapshots: not pushed yet`);
            // The tags before, then at 0 s, 30 s, ... 3600 s.
            expect(listed).toBe(1 + 121);
        } finally {
            clock.mockRestore();
        }
    });

    it('a snapshot gone before it could be named is an error saying so', async () => {
        const fake = fakeVast();
        // Its manifest is gone by the time it is read.
        const p = new VastAI({ apiKey: 'vast-test', sleep: noSleep, snapshots: FAKE_SNAPSHOTS,
            fetchImpl: answering(fake, (method, path) => (method === 'GET' && path.startsWith('/v2/acme/snapshots/manifests/instance_') ? new Response(null, { status: 404 }) : undefined)) });
        const s = await running(p);
        const e = await p.createImage(s.id, { name: 'named', ...fast }).catch((x) => x);
        const [tag] = [...fake.registry.tags.get('acme/snapshots')!.keys()];
        expect([e.constructor.name, e.message]).toEqual(['ProviderError', `vast: the snapshot registry.fake/acme/snapshots:${tag} went before it could be named named`]);
        expect(fake.registry.tags.get('acme/snapshots')!.has('named')).toBe(false);
    });

    it('a Docker Hub repository is read as Docker Hub names it: its short names are its images too', async () => {
        const { p, fake } = make({}, { server: 'docker.io', repository: 'acme/snaps', username: 'hubber', password: 'hub-token' });
        await p.createServer({ name: 'short', offer: '104', container: { image: 'acme/snaps:v1', command: ['nvidia-smi'] } });
        expect(last(rentals(fake))?.image_login).toBe('-u hubber -p hub-token docker.io');
        await p.createServer({ name: 'library', offer: '101', container: { image: 'ubuntu:24.04', command: ['nvidia-smi'] } });
        expect(last(rentals(fake))?.image_login).toBeUndefined();
    });
});

describe('Vast regions: an offer is one machine, rented where it is', () => {
    const make = () => {
        const fake = fakeVast();
        return { fake, p: new VastAI({ apiKey: 'vast-test', fetchImpl: fake.fetchImpl, sleep: noSleep }) };
    };
    const IMAGE = { container: { image: 'nvidia/cuda:12.8.1-base-ubuntu24.04', command: ['nvidia-smi', '-L'] } };
    const rentals = (fake: ReturnType<typeof fakeVast>) => fake.calls.filter((c) => c.method === 'PUT' && /^\/api\/v0\/asks\/\d+\/$/.test(c.path));

    it('a region that is the offer\'s (its location, or its machine) rents it; an offer given by its id is looked up first', async () => {
        const { p, fake } = make();
        const [offer] = await p.listOffers({ kind: 'gpu' });
        expect(offer.regions).toEqual(['machine:14', 'Ohio, US']);
        await p.createServer({ name: 'by-location', offer, region: 'Ohio, US', ...IMAGE });
        fake.state.asks.find((a) => a.id === 104)!.rentable = true;
        await p.createServer({ name: 'by-machine', offer, region: 'machine:14', ...IMAGE });
        fake.state.asks.find((a) => a.id === 104)!.rentable = true;
        const lookups = () => fake.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/bundles/' && c.body?.ask_contract_id).length;
        const before = lookups();
        await p.createServer({ name: 'by-id', offer: '104', region: 'machine:14', ...IMAGE });
        expect([lookups() - before, rentals(fake).length]).toEqual([1, 3]);
        // No region asked: no lookup, and rented where it is, as before.
        await p.createServer({ name: 'anywhere', offer: '101', ...IMAGE });
        expect([lookups() - before, rentals(fake).length]).toEqual([1, 4]);
    });

    it('a region that is not the offer\'s is refused before anything is rented; an offer with no stock anywhere is a CapacityError', async () => {
        const { p, fake } = make();
        const [offer] = await p.listOffers({ kind: 'gpu' });
        await expect(p.createServer({ name: 'x', offer, region: 'Texas, US', ...IMAGE })).rejects.toThrow('offer 104 is in machine:14, Ohio, US, not in Texas, US: a Vast offer is one machine, rented where it is');
        await expect(p.createServer({ name: 'x', offer: '104', region: 'machine:11', ...IMAGE })).rejects.toThrow(/offer 104 is in machine:14, Ohio, US, not in machine:11/);
        // The 4090 in Sweden is rented out: no stock anywhere, whatever is asked.
        const taken = (await p.listOffers({ kind: 'gpu', includeUnavailable: true })).find((o) => o.id === '103')!;
        await expect(p.createServer({ name: 'x', offer: taken, region: 'Sweden, SE', ...IMAGE })).rejects.toBeInstanceOf(CapacityError);
        await expect(p.createServer({ name: 'x', offer: '103', region: 'Sweden, SE', ...IMAGE })).rejects.toThrow(/offer 103 has no stock anywhere right now/);
        expect(rentals(fake)).toEqual([]);
    });

    it('an offer id Vast no longer has, with a region asked for, is a CapacityError saying so before anything is rented', async () => {
        const { p, fake } = make();
        const e = await p.createServer({ name: 'x', offer: '999', region: 'Texas, US', ...IMAGE }).catch((x) => x);
        expect([e.constructor.name, e.message]).toEqual(['CapacityError', 'vast: offer 999 is no longer offered']);
        expect(rentals(fake)).toEqual([]);
    });
});
