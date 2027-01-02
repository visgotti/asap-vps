// One provisioner for every provider that can rent a server and register a
// key: a VPS, a GPU VM and a container set up the same way, against each
// provider's fake.

import { createPublicKey } from 'crypto';
import { MACHINE_TYPES } from '../constants';
import { CapacityError, HostKeyError, NotSupportedError, ProviderError, RemoteCommandError } from '../errors';
import { DigitalOcean } from '../Providers/DigitalOcean/DigitalOcean';
import { LambdaCloud } from '../Providers/LambdaCloud/LambdaCloud';
import { RunPod } from '../Providers/RunPod/RunPod';
import { fakeDigitalOcean } from '../testing/fakes/digitalocean';
import { fakeLambda } from '../testing/fakes/lambda';
import { fakeRunPod } from '../testing/fakes/runpod';
import { testPublicKey } from '../testing/fakes/util';
import { fakeVast } from '../testing/fakes/vast';
import { VastAI } from '../Providers/VastAI/VastAI';
import { FAKE_SCALEWAY_PROJECT, fakeScaleway } from '../testing/fakes/scaleway';
import { Scaleway } from '../Providers/Scaleway/Scaleway';
import { Answer, FAKE_HOST_KEY, FakeSSH, fakeSSH } from '../testing/ssh';
import { ProvisionError, ProvisionTarget, ServerProvisioner } from './ServerProvisioner';
import type { SetupPipeline } from './SetupPipeline';
import { sshKeyFingerprint, toOpenSSHPublicKey } from './utils';

const noSleep = async () => {};
const fast = { intervalMs: 0, timeoutMs: 5000 };
const quick = { wait: fast, sshRetry: { maxRetries: 1, retryTimeout: 0 } };

/** The fingerprint of the key a private key logs in with. */
const fingerprintOf = (privateKey: string) => sshKeyFingerprint(toOpenSSHPublicKey(createPublicKey(privateKey)));

/** How a command becomes root's on a login that is not root: through passwordless sudo, by bash where the machine has it, else sh. */
const AS_ROOT = `sudo -n sh -c 'exec "$(command -v bash || command -v sh)" -c "$1"' asap-vps`;

describe('ServerProvisioner', () => {
    /** The far end of every session: what each test has it refuse, or answer a command with. */
    let ssh: FakeSSH;
    let refuse: string | undefined;
    let answers: Record<string, Answer>;

    beforeEach(() => {
        [refuse, answers] = [undefined, {}];
        ssh = fakeSSH({ login: () => { if (refuse) throw new Error(refuse); }, answer: (command) => answers[command] });
    });
    afterEach(() => jest.restoreAllMocks());

    /** A sleep that moves the clock, which nothing else does: a wait gives up after as many reads as it is asked for, however slow the machine that runs this. */
    const ticking = () => {
        let now = Date.now();
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        return async (ms: number) => { now += ms; };
    };

    const digitalOcean = () => {
        const fake = fakeDigitalOcean();
        return { fake, p: new DigitalOcean({ apiKey: 'do-test', fetchImpl: fake.fetchImpl, sleep: noSleep }) };
    };

    it('rents the offer, waits for it, and runs the pipeline over its ssh endpoint; the generated key is used once, then removed', async () => {
        const { p, fake } = digitalOcean();
        const [offer] = await p.listOffers({ kind: 'gpu' });
        answers['nvidia-smi -L'] = { stdout: 'GPU 0: NVIDIA RTX 4000 Ada' };
        const r = await new ServerProvisioner(p).provision({ serverOptions: { name: 'gpu-setup', offer }, ...quick },
            (pipeline) => void pipeline.addStep('check-gpu', (m) => m.sudo('nvidia-smi -L')));
        expect(r.server).toMatchObject({ status: 'running', region: offer.regions[0], ssh: { port: 22, username: 'root' } });
        expect(r.setupResults).toEqual([{ step: 'check-gpu', success: true, output: 'GPU 0: NVIDIA RTX 4000 Ada' }]);
        expect(ssh).toEqual({ dialed: [{ host: r.server.ip, port: 22, username: 'root', privateKey: r.sshKeyData.privateKey }], sent: ['nvidia-smi -L'], closed: 1 });
        // What the droplet takes is the pair that comes back, both halves of it.
        expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/v2/droplets')?.body.ssh_keys).toHaveLength(1);
        expect(fake.machine!(r.server.ip!)?.keys.map((k) => sshKeyFingerprint(k))).toEqual([fingerprintOf(r.sshKeyData.privateKey)]);
        expect(await p.listSSHKeys()).toEqual([]);
    });

    it('sets a VPS up the same way: an offer without GPUs, its plain Ubuntu, the same steps', async () => {
        const { p, fake } = digitalOcean();
        const [offer] = await p.listOffers({ kind: 'cpu' });
        expect(offer.gpuCount).toBe(0);
        const r = await new ServerProvisioner(p).provision({ serverOptions: { name: 'web-1', offer }, ...quick },
            (pipeline) => void pipeline.addStep('uptime', (m) => m.sudo('uptime')));
        expect(r.server).toMatchObject({ status: 'running', offerId: offer.id, ssh: { username: 'root' } });
        expect(r.server.gpu).toBeUndefined();
        expect(r.setupResults).toEqual([{ step: 'uptime', success: true }]);
        expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/v2/droplets')?.body).toMatchObject({ size: offer.id, image: DigitalOcean.CPU_IMAGE });
        expect(await p.listSSHKeys()).toEqual([]);
    });

    it('the host key the server showed comes back with it, to be named at the next login: with one that is kept after a failure too, where it was logged in to', async () => {
        const { p } = digitalOcean();
        const [offer] = await p.listOffers({ kind: 'cpu' });
        // FAKE_HOST_KEY, as ssh-keygen prints it (recorded).
        const shown = { type: 'ssh-ed25519', fingerprint: 'SHA256:RwFhXYP0Izk5bjP4Tmcsp4o/mryr8SkNFyKzssPmnQI', publicKey: FAKE_HOST_KEY };
        const r = await new ServerProvisioner(p).provision({ serverOptions: { name: 'web-1', offer }, ...quick }, () => {});
        expect(r.hostKey).toEqual(shown);
        const keep = (configure: (pipeline: SetupPipeline) => void) => new ServerProvisioner(p).provision({ serverOptions: { name: 'web-2', offer }, deleteOnFailure: false, ...quick }, configure)
            .then(() => undefined as never, (e: ProvisionError) => e);
        expect((await keep((pipeline) => void pipeline.addStep('bad', async () => { throw new Error('no'); }))).hostKey).toEqual(shown);
        refuse = 'connect ECONNREFUSED';
        expect('hostKey' in await keep(() => {})).toBe(false);
    });

    it('a server that does not show the host key it was given is logged in to by nobody and runs no step: it is deleted, and the HostKeyError is thrown as it is', async () => {
        const { p, fake } = digitalOcean();
        const before = fake.liveServers();
        const [offer] = await p.listOffers({ kind: 'cpu' });
        const named = sshKeyFingerprint(testPublicKey('the one its user data gave it'));
        const provision = (hostKey: string) => new ServerProvisioner(p).provision({ serverOptions: { name: 'web-1', offer }, hostKey, ...quick, sshRetry: { maxRetries: 3, retryTimeout: 0 } },
            (pipeline) => void pipeline.addStep('secret', (m) => m.writeFile('/etc/app.env', 'TOKEN=secret')));
        const e: HostKeyError = await provision(named).then(() => undefined as never, (x) => x);
        expect([e instanceof HostKeyError, e.expected, e.seen.publicKey]).toEqual([true, named, FAKE_HOST_KEY]);
        expect([ssh.dialed.length, ssh.sent, fake.liveServers(), await p.listSSHKeys()]).toEqual([1, [], before, []]);
        // Shown the one it was given, it is set up.
        expect((await provision(FAKE_HOST_KEY)).setupResults).toEqual([{ step: 'secret', success: true }]);
    });

    it('cleanupProviderKey false keeps the key on a provider that would delete it by default, and it comes back', async () => {
        const { p } = digitalOcean();
        const [offer] = await p.listOffers({ kind: 'cpu' });
        const r = await new ServerProvisioner(p).provision({ serverOptions: { name: 'web-2', offer }, cleanupProviderKey: false, ...quick }, () => {});
        const keys = await p.listSSHKeys();
        expect(keys).toHaveLength(1);
        expect(r.providerKey).toEqual(keys[0]);
    });

    it('runs the steps as root through sudo when the image\'s login is not root (Lambda\'s ubuntu)', async () => {
        const fake = fakeLambda();
        const p = new LambdaCloud({ apiKey: 'lambda-test', fetchImpl: fake.fetchImpl, sleep: noSleep });
        await new ServerProvisioner(p).provision({ serverOptions: { name: 'gpu-setup', offer: 'gpu_1x_a10', region: 'us-east-1' }, ...quick },
            (pipeline) => void pipeline.addStep('motd', (m) => m.sudo("echo 'hi' > /etc/motd")));
        expect(ssh.dialed.map((d) => [d.port, d.username])).toEqual([[22, 'ubuntu']]);
        expect(ssh.sent).toEqual([`${AS_ROOT} 'echo '\\''hi'\\'' > /etc/motd'`]);
    });

    it('a failed step deletes the server (verified) and says which step, even where its command failed without a word', async () => {
        const { p, fake } = digitalOcean();
        const before = fake.liveServers();
        const [offer] = await p.listOffers({ kind: 'gpu' });
        answers['dkms autoinstall'] = { code: 10 };
        const e = await new ServerProvisioner(p).provision({ serverOptions: { name: 'gpu-setup', offer }, ...quick }, (pipeline) => void pipeline
            .addStep('install-driver', (m) => m.sudo('dkms autoinstall'))
            .addStep('never', (m) => m.sudo('reboot'))).catch((x) => x);
        expect(e).toBeInstanceOf(ProviderError);
        expect(e.message).toMatch(/^digitalocean: setup step "install-driver" failed: root@[\d.]+: `dkms autoinstall` exited 10$/);
        expect([e.cause instanceof RemoteCommandError, e.cause.code]).toEqual([true, 10]);
        expect([ssh.sent, ssh.closed]).toEqual([['dkms autoinstall'], 1]);
        expect(fake.liveServers()).toBe(before);
        expect(await p.listSSHKeys()).toEqual([]);
    });

    it('a server its cleanup could not delete is reported, not left billing unseen: a ProvisionError names it, with the key that logs in', async () => {
        const fake = fakeDigitalOcean();
        // The droplet's DELETE fails for as long as the provision tries.
        const failing = (async (url: string, init?: RequestInit) => ((init?.method === 'DELETE' && /\/v2\/droplets\/\d+$/.test(new URL(url).pathname))
            ? new Response(JSON.stringify({ id: 'server_error', message: 'cannot delete now' }), { status: 500, headers: { 'content-type': 'application/json' } })
            : fake.fetchImpl(url, init))) as typeof fetch;
        const p = new DigitalOcean({ apiKey: 'do-test', fetchImpl: failing, sleep: ticking() });
        const before = fake.liveServers();
        const [offer] = await p.listOffers({ kind: 'cpu' });
        const e = await new ServerProvisioner(p).provision({ serverOptions: { name: 'web-1', offer }, ...quick, wait: { intervalMs: 10, timeoutMs: 50 } },
            (pipeline) => void pipeline.addStep('bad', async () => { throw new Error('no'); })).catch((x) => x);
        expect(e).toBeInstanceOf(ProvisionError);
        expect(e).toMatchObject({ kept: false, sshKeyData: { privateKey: ssh.dialed[0].privateKey }, cause: { message: 'digitalocean: setup step "bad" failed: no' } });
        expect(e.message).toMatch(new RegExp(`server ${e.server.id} is not verified deleted .*it may still bill`));
        expect(fake.liveServers()).toBe(before + 1);
        expect((await p.getServer(e.server.id))?.status).toBe('running');
    });

    it('a server still there when the wait for its delete ends is reported as such, after the step that failed', async () => {
        const fake = fakeDigitalOcean();
        // DigitalOcean takes the delete, and the droplet stays.
        const lingering = (async (url: string, init?: RequestInit) => (init?.method === 'DELETE' && /\/v2\/droplets\/\d+$/.test(new URL(url).pathname)
            ? new Response(null, { status: 204 }) : fake.fetchImpl(url, init))) as typeof fetch;
        const p = new DigitalOcean({ apiKey: 'do-test', fetchImpl: lingering, sleep: ticking() });
        const [offer] = await p.listOffers({ kind: 'cpu' });
        const e = await new ServerProvisioner(p).provision({ serverOptions: { name: 'slow', offer }, ...quick, wait: { intervalMs: 10, timeoutMs: 50 } },
            (pipeline) => void pipeline.addStep('bad', async () => { throw new Error('no'); })).catch((x) => x);
        expect(e).toBeInstanceOf(ProvisionError);
        const gone = `digitalocean: server ${e.server.id} is not deleted after 0 s (still running (active) after its delete was accepted): it may still bill`;
        expect(e.message).toBe(`digitalocean: setup step "bad" failed: no; and server ${e.server.id} is not verified deleted (${gone}): it may still bill`);
        expect([e.kept, e.cleanupError.code, e.cleanupError.message]).toEqual([false, 'timeout', gone]);
    });

    it('a running server that reports no ssh endpoint is never dialled: it is deleted, and the provision says why', async () => {
        const { p, fake } = digitalOcean();
        const before = fake.liveServers();
        const [offer] = await p.listOffers({ kind: 'cpu' });
        const running = p.waitUntilRunning.bind(p);
        let id = '';
        jest.spyOn(p, 'waitUntilRunning').mockImplementation(async (server, o) => {
            const s = await running(server, o);
            id = s.id;
            return { ...s, ssh: undefined };
        });
        const e = await new ServerProvisioner(p).provision({ serverOptions: { name: 'no-ssh', offer }, ...quick }, () => {}).catch((x) => x);
        // Verified deleted: the failure is thrown as it is.
        expect(e).not.toBeInstanceOf(ProvisionError);
        expect(e.message).toMatch(new RegExp(`^digitalocean: server ${id} reports no ssh endpoint`));
        expect(ssh.dialed).toEqual([]);
        expect(fake.liveServers()).toBe(before);
        expect(await p.listSSHKeys()).toEqual([]);
    });

    it('a failed setup that keeps its server (deleteOnFailure false) says so, with the server and the key pair to log in with', async () => {
        const { p, fake } = digitalOcean();
        const before = fake.liveServers();
        const [offer] = await p.listOffers({ kind: 'cpu' });
        refuse = 'connect ECONNREFUSED';
        const e = await new ServerProvisioner(p).provision({ serverOptions: { name: 'kept', offer }, deleteOnFailure: false, ...quick }, () => {}).catch((x) => x);
        expect(e).toBeInstanceOf(ProvisionError);
        expect(e).toMatchObject({ kept: true, setupResults: [], sshKeyData: { privateKey: ssh.dialed[0].privateKey }, cause: { message: `root@${e.server.ip}:22: connect ECONNREFUSED (tried once)` } });
        expect(e.message).toMatch(/connect ECONNREFUSED \(tried once\) \(server .* is kept, as deleteOnFailure is false/);
        expect((await p.getServer(e.server.id))?.status).toBe('running');
        expect(fake.liveServers()).toBe(before + 1);
        // DigitalOcean applies a key at creation only: the provider key goes, the server keeps it.
        expect(e.providerKey).toBeUndefined();
        expect(await p.listSSHKeys()).toEqual([]);
    });

    it('a failure that leaves nothing is thrown as it is: a CapacityError stays one, for the next offer to be tried', async () => {
        const { p } = digitalOcean();
        const soldOut = (await p.listOffers({ includeUnavailable: true })).find((o) => !o.regions.length)!;
        const e = await new ServerProvisioner(p).provision({ serverOptions: { name: 'x', offer: soldOut }, ...quick }, () => {}).catch((x) => x);
        expect(e).toBeInstanceOf(CapacityError);
        expect(e.message).toBe(`digitalocean: offer ${soldOut.id} has no stock anywhere right now: pick an offer with regions, or ask for a region`);
        expect(await p.listSSHKeys()).toEqual([]);
    });

    it('a server it cannot reach is deleted too', async () => {
        const { p, fake } = digitalOcean();
        const before = fake.liveServers();
        const [offer] = await p.listOffers({ kind: 'gpu' });
        refuse = 'connect ECONNREFUSED';
        await expect(new ServerProvisioner(p).provision({ serverOptions: { name: 'gpu-setup', offer }, ...quick }, () => {})).rejects.toThrow(/connect ECONNREFUSED/);
        expect(fake.liveServers()).toBe(before);
        expect(await p.listSSHKeys()).toEqual([]);
    });

    it('a failed step is never a provision that worked: with deleteOnFailure false the server is kept, and the error has it and what each step came to', async () => {
        const { p } = digitalOcean();
        const [offer] = await p.listOffers({ kind: 'cpu' });
        answers['systemctl start app'] = { code: 5 };
        const e: ProvisionError = await new ServerProvisioner(p).provision({ serverOptions: { name: 'gpu-keep', offer }, deleteOnFailure: false, ...quick }, (pipeline) => void pipeline
            .addStep('write', async () => 'written')
            .addStep('start', (m) => m.sudo('systemctl start app'))
            .addStep('after', async () => 'never')).catch((x) => x);
        expect(e).toBeInstanceOf(ProvisionError);
        expect([e.kept, e.setupResults.map((r) => [r.step, r.success, r.output])]).toEqual([true, [['write', true, 'written'], ['start', false, undefined]]]);
        expect(e.setupResults[1].error).toBeInstanceOf(RemoteCommandError);
        expect((await p.getServer(e.server.id))?.status).toBe('running');
        // The same where the caller has every step run whatever becomes of the ones before it.
        const all: ProvisionError = await new ServerProvisioner(p).provision({
            serverOptions: { name: 'gpu-keep', offer }, deleteOnFailure: false, pipelineOptions: { stopOnFailure: false }, ...quick,
        }, (pipeline) => void pipeline.addStep('start', (m) => m.sudo('systemctl start app')).addStep('after', async () => 'ran')).catch((x) => x);
        expect(all.setupResults.map((r) => [r.step, r.success])).toEqual([['start', false], ['after', true]]);
    });

    describe('where the provider applies its keys at every boot (Scaleway)', () => {
        const scaleway = () => {
            const fake = fakeScaleway();
            return { fake, p: new Scaleway({ apiKey: 'scw-test', projectId: FAKE_SCALEWAY_PROJECT, fetchImpl: fake.fetchImpl, sleep: noSleep }) };
        };
        const keys = async (p: Scaleway) => (await p.listSSHKeys()).filter((k) => k.name === 'provisioned');

        it('keeps the key it registered, and says which: deleting it would lock the server out at its next boot', async () => {
            const { p } = scaleway();
            expect(p.capabilities.sshKeys.scope).toBe('account');
            const r = await new ServerProvisioner(p).provision({ serverOptions: { name: 'kept', offer: 'L4-1-24G', region: 'pl-waw-2' }, sshKeyName: 'provisioned', ...quick }, () => {});
            expect(await keys(p)).toHaveLength(1);
            expect(r.providerKey).toEqual((await keys(p))[0]);
            // The caller deletes the key once it has deleted the server.
            await p.deleteServer(r.server, fast);
            await p.deleteSSHKey(r.providerKey!);
            expect(await keys(p)).toEqual([]);
        });

        it('an explicit cleanupProviderKey wins: true deletes it as it always did, false keeps it', async () => {
            const { p } = scaleway();
            const deleted = await new ServerProvisioner(p).provision({ serverOptions: { name: 'a', offer: 'L4-1-24G', region: 'pl-waw-2' }, sshKeyName: 'provisioned', cleanupProviderKey: true, ...quick }, () => {});
            expect(deleted.providerKey).toBeUndefined();
            expect(await keys(p)).toEqual([]);
            const kept = await new ServerProvisioner(p).provision({ serverOptions: { name: 'b', offer: 'L4-1-24G', region: 'pl-waw-2' }, sshKeyName: 'provisioned', cleanupProviderKey: false, ...quick }, () => {});
            // Kept: the provider holds exactly that key, the one named in the result.
            expect(await keys(p)).toEqual([kept.providerKey]);
        });

        it('a server kept after a failure keeps its key too, as one it boots with: the error says which key to delete later', async () => {
            const { p } = scaleway();
            refuse = 'connect ECONNREFUSED';
            const e = await new ServerProvisioner(p).provision({ serverOptions: { name: 'kept', offer: 'L4-1-24G', region: 'pl-waw-2' }, sshKeyName: 'provisioned', deleteOnFailure: false, ...quick }, () => {}).catch((x) => x);
            expect(e).toBeInstanceOf(ProvisionError);
            expect(e.providerKey).toEqual((await keys(p))[0]);
        });

        it('a provision that throws returns no key, so its key goes with its server', async () => {
            const { p, fake } = scaleway();
            const before = fake.liveServers();
            await expect(new ServerProvisioner(p).provision({ serverOptions: { name: 'failed', offer: 'L4-1-24G', region: 'pl-waw-2' }, sshKeyName: 'provisioned', ...quick }, (pipeline) => void pipeline
                .addStep('bad', async () => { throw new Error('no'); }))).rejects.toThrow(/setup step "bad" failed: no$/);
            expect(fake.liveServers()).toBe(before);
            expect(await keys(p)).toEqual([]);
        });
    });

    it('a container is set up the same way: its SSH server is the library\'s, started for the run\'s key before the command that keeps it up', async () => {
        for (const make of [
            () => { const fake = fakeRunPod(); return { fake, p: new RunPod({ apiKey: 'rp-test', fetchImpl: fake.fetchImpl, sleep: noSleep }), offer: 'NVIDIA RTX A5000' }; },
            () => { const fake = fakeVast(); return { fake, p: new VastAI({ apiKey: 'vast-test', fetchImpl: fake.fetchImpl, sleep: noSleep }), offer: '101' }; },
        ]) {
            const { fake, p, offer } = make();
            const r = await new ServerProvisioner(p as ProvisionTarget).provision({ serverOptions: { name: 'setup', offer, image: MACHINE_TYPES.UBUNTU_24 }, ...quick },
                (pipeline) => void pipeline.addStep('check-gpu', (m) => m.sudo('nvidia-smi -L')));
            expect(r.server).toMatchObject({ status: 'running', ssh: { host: r.server.ip, username: 'root' } });
            // What answers at its endpoint takes the run's key, and that alone.
            expect(fake.machine!(r.server.ssh!.host, r.server.ssh!.port)?.keys.map((k) => sshKeyFingerprint(k))).toEqual([sshKeyFingerprint(r.sshKeyData.publicKey)]);
            expect(ssh.dialed.pop()).toEqual({ ...r.server.ssh, privateKey: r.sshKeyData.privateKey });
            expect(r.setupResults).toEqual([{ step: 'check-gpu', success: true }]);
            // The run's key is gone from the account again: its copy on the server is what logs in.
            expect((await p.listSSHKeys()).map((k) => k.fingerprint)).not.toContain(sshKeyFingerprint(r.sshKeyData.publicKey));
        }
    });

    it('an image of the caller\'s own with no command cannot be given an SSH server: refused before anything is rented, and the run\'s key removed', async () => {
        const fake = fakeRunPod();
        const p = new RunPod({ apiKey: 'rp-test', fetchImpl: fake.fetchImpl, sleep: noSleep });
        const [before, keys] = [fake.liveServers(), (await p.listSSHKeys()).length];
        await expect(new ServerProvisioner(p).provision({ serverOptions: { name: 'x', offer: 'NVIDIA RTX A5000', container: { image: 'img' } }, ...quick }, () => {}))
            .rejects.toBeInstanceOf(NotSupportedError);
        expect(fake.liveServers()).toBe(before);
        expect(await p.listSSHKeys()).toHaveLength(keys);
        expect(ssh.dialed).toEqual([]);
    });

    describe('what every run keeps, whatever the provider', () => {
        it('a create that fails leaves no key behind', async () => {
            const { p } = digitalOcean();
            await expect(new ServerProvisioner(p).provision({ serverOptions: { name: 'x', offer: 's-1vcpu-1gb' }, ...quick }, () => {}))
                .rejects.toThrow('digitalocean: no offer "s-1vcpu-1gb" (listOffers lists them)');
            expect(await p.listSSHKeys()).toEqual([]);
            expect(ssh.dialed).toEqual([]);
        });

        it('steps that cannot be put together end the session, and the server and key go', async () => {
            const { p, fake } = digitalOcean();
            const before = fake.liveServers();
            const [offer] = await p.listOffers({ kind: 'cpu' });
            await expect(new ServerProvisioner(p).provision({ serverOptions: { name: 'x', offer }, ...quick }, async () => { throw new Error('no such app'); })).rejects.toThrow('no such app');
            expect(ssh.closed).toBe(1);
            expect(fake.liveServers()).toBe(before);
            expect(await p.listSSHKeys()).toEqual([]);
        });

        it('logs in as often as it is told to try, 10 s apart and 12 times unless it is told', async () => {
            const { p } = digitalOcean();
            const [offer] = await p.listOffers({ kind: 'cpu' });
            refuse = 'connect ECONNREFUSED';
            await expect(new ServerProvisioner(p).provision({ serverOptions: { name: 'x', offer }, wait: fast, sshRetry: { maxRetries: 5, retryTimeout: 0 } }, () => {})).rejects.toThrow(/\(tried 5 times\)$/);
            const waits: number[] = [];
            jest.spyOn(global, 'setTimeout').mockImplementation(((done: () => void, ms: number) => {
                waits.push(ms);
                setImmediate(done);
            }) as unknown as typeof setTimeout);
            await expect(new ServerProvisioner(p).provision({ serverOptions: { name: 'y', offer }, wait: fast }, () => {})).rejects.toThrow(/\(tried 12 times\)$/);
            expect(waits).toEqual(Array(11).fill(10_000));
        });
    });
});
