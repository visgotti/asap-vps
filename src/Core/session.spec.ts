// How a session is opened, over a client whose far end is a stand-in: what is
// dialed, how often, what a login that never succeeds says, and what becomes
// of a connection that drops once it is up. And which machine it is opened to:
// the host key it is held to, over real handshakes with an SSH server in this
// process (RemoteMachine.local.spec asks the same of this machine's own sshd).

import { EventEmitter } from 'events';
import { NodeSSH } from 'node-ssh';
import { ParsedKey, utils } from 'ssh2';
import { HostKeyError } from '../errors';
import { FAKE_HOST_KEY, SSHServer, sshServer } from '../testing/ssh';
import type { SSHHostKey } from '../types';
import { openSession } from './session';
import { createSSHKeyPair, sshKeyFingerprint } from './utils';

const TO = { host: '203.0.113.7', port: 40022, username: 'ubuntu' };

describe('openSession', () => {
    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    /** node-ssh's client as it is once its connection is up: nobody listens for that connection's errors. */
    function connecting() {
        const connections: Array<EventEmitter & { ended: number }> = [];
        const connect = jest.spyOn(NodeSSH.prototype, 'connect').mockImplementation(async function (this: NodeSSH, config) {
            (config.hostVerifier as (key: Buffer) => boolean)(Buffer.from(FAKE_HOST_KEY.split(' ')[1], 'base64'));
            const c = Object.assign(new EventEmitter(), { ended: 0, end: () => void c.ended++ });
            connections.push(c);
            this.connection = c as unknown as NodeSSH['connection'];
            return this;
        });
        return { connect, connections };
    }

    it('dials the login with its key, and answers an sshd that asks for more with nothing: the key is the only way in', async () => {
        const { connect } = connecting();
        const { ssh } = await openSession(TO, 'PEM', { maxRetries: 1, retryTimeout: 0 });
        expect([ssh instanceof NodeSSH, ssh.isConnected(), connect.mock.calls.length]).toEqual([true, true, 1]);
        const [config] = connect.mock.calls[0];
        expect(config).toEqual({ ...TO, privateKey: 'PEM', keepaliveInterval: 20_000, keepaliveCountMax: 3, tryKeyboard: true, onKeyboardInteractive: expect.any(Function), hostVerifier: expect.any(Function) });
        const answers: string[][] = [];
        config.onKeyboardInteractive!('', '', '', [{ prompt: 'Password: ', echo: false }], (a) => void answers.push(a));
        expect(answers).toEqual([[]]);
    });

    it('tries as often as it is told, that far apart, and is up with the first try that is taken', async () => {
        jest.useFakeTimers();
        const { connect } = connecting();
        connect.mockRejectedValueOnce(new Error('connect ECONNREFUSED')).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
        let up = false;
        const session = openSession(TO, 'PEM', { maxRetries: 5, retryTimeout: 10_000 }).then(({ ssh }) => { up = ssh.isConnected(); });
        await jest.advanceTimersByTimeAsync(9_999);
        expect(connect).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1);
        expect([connect.mock.calls.length, up]).toEqual([2, false]);
        await jest.advanceTimersByTimeAsync(10_000);
        await session;
        expect([connect.mock.calls.length, up]).toEqual([3, true]);
    });

    it('gives up at once after its last try: the error says which login, why and how often, and carries what the client threw', async () => {
        jest.useFakeTimers();
        const refused = new Error('All configured authentication methods failed');
        const connect = jest.spyOn(NodeSSH.prototype, 'connect').mockRejectedValue(refused);
        const once = await openSession(TO, 'PEM', { maxRetries: 1, retryTimeout: 10_000 }).catch((e) => e);
        expect([once.message, once.cause]).toEqual(['ubuntu@203.0.113.7:40022: All configured authentication methods failed (tried once)', refused]);
        const thrice = openSession(TO, 'PEM', { maxRetries: 3, retryTimeout: 10_000 }).catch((e) => e);
        // Two waits, not three.
        await jest.advanceTimersByTimeAsync(20_000);
        expect((await thrice).message).toBe('ubuntu@203.0.113.7:40022: All configured authentication methods failed (tried 3 times)');
        expect(connect).toHaveBeenCalledTimes(4);
    });

    it('a connection that drops once it is up ends the session: never an uncaught error that ends the process', async () => {
        const { connections } = connecting();
        const { ssh } = await openSession(TO, 'PEM', { maxRetries: 1, retryTimeout: 0 });
        const [c] = connections;
        expect(() => c.emit('error', Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }))).not.toThrow();
        expect([c.ended, ssh.isConnected()]).toEqual([1, false]);
        // Once more, after it was ended: still nothing thrown, nothing ended twice.
        expect(() => c.emit('error', new Error('read ECONNRESET'))).not.toThrow();
        expect(c.ended).toBe(1);
    });

    it('a late error of a connection the session has since replaced leaves the new one up', async () => {
        const { connections } = connecting();
        const { ssh } = await openSession(TO, 'PEM', { maxRetries: 1, retryTimeout: 0 });
        await ssh.connect({ host: TO.host, username: 'root', privateKey: 'PEM', hostVerifier: () => true });
        connections[0].emit('error', new Error('read ECONNRESET'));
        expect([connections.map((c) => c.ended), ssh.isConnected()]).toEqual([[0, 0], true]);
    });
});

describe('openSession: the host key the machine is held to', () => {
    /** A host key for a server: its private half as ssh-keygen writes it, and what a client is to read of it. */
    const made = (type: 'ed25519' | 'ecdsa' | 'rsa'): { pem: string, key: SSHHostKey } => {
        const pair = type === 'rsa' ? utils.generateKeyPairSync('rsa', { bits: 2048 }) : type === 'ecdsa' ? utils.generateKeyPairSync('ecdsa', { bits: 256 }) : utils.generateKeyPairSync('ed25519');
        const publicKey = pair.public.trim();
        return { pem: pair.private, key: { type: publicKey.split(' ')[0], fingerprint: sshKeyFingerprint(publicKey), publicKey } };
    };
    const ONCE = { maxRetries: 1, retryTimeout: 0 };
    const [ed25519, ecdsa, rsa, other] = [made('ed25519'), made('ecdsa'), made('rsa'), made('ed25519')];
    let privateKey: string;
    let server: SSHServer | undefined;
    beforeAll(async () => {
        ({ privateKey } = await createSSHKeyPair());
    });
    afterEach(async () => {
        await server?.close();
        server = undefined;
    });
    /** A server with these host keys, and a way to log in to it with one named, which says what the session was shown. */
    const serving = async (...keys: Array<{ pem: string }>) => {
        const s = server = await sshServer(keys.map((k) => k.pem));
        const login = async (named?: SSHHostKey | string, retry = ONCE) => {
            const { ssh, hostKey } = await openSession({ host: '127.0.0.1', port: s.port, username: 'deploy' }, privateKey, retry, named);
            ssh.dispose();
            return hostKey;
        };
        return { s, login };
    };

    it('with none named the session opens, and says which key it was shown', async () => {
        const { s, login } = await serving(ed25519);
        expect([await login(), ed25519.key.type, s.connections]).toEqual([ed25519.key, 'ssh-ed25519', [['deploy']]]);
    });

    it('with the machine\'s own named the session opens: as an earlier one reported it, by its fingerprint, or by its public key line', async () => {
        const { s, login } = await serving(ed25519);
        const { fingerprint, publicKey } = ed25519.key;
        for (const named of [ed25519.key, fingerprint, publicKey, `${publicKey} root@web-1`]) expect([named, await login(named)]).toEqual([named, ed25519.key]);
        expect(s.connections).toEqual([['deploy'], ['deploy'], ['deploy'], ['deploy']]);
    });

    it('with another named it is refused before any login, and not tried again: the error says which login, which key was expected and which was seen', async () => {
        const { s, login } = await serving(ed25519);
        for (const [named, said] of [[other.key, `${other.key.fingerprint} (ssh-ed25519)`], [other.key.fingerprint, other.key.fingerprint]] as const) {
            s.connections.length = 0;
            // Another try would come a minute later, long after this test's time is up.
            const e: HostKeyError = await login(named, { maxRetries: 5, retryTimeout: 60_000 }).then(() => undefined as never, (x) => x);
            expect(e).toBeInstanceOf(HostKeyError);
            expect([e.name, e.login, e.expected, e.seen]).toEqual(['HostKeyError', `deploy@127.0.0.1:${s.port}`, other.key.fingerprint, ed25519.key]);
            expect(e.message).toBe(`deploy@127.0.0.1:${s.port}: its host key is ${ed25519.key.fingerprint} (ssh-ed25519), not ${said}, the one expected: another machine answers there, or this one has a new key (no login was tried)`);
            // One connection, on which nobody asked to log in.
            expect(s.connections).toEqual([[]]);
        }
    });

    it('a machine with a key of each type is asked for the type of the public key named; its fingerprint alone says no type, and must be of the key it shows by itself', async () => {
        const { login } = await serving(rsa, ecdsa, ed25519);
        expect([await login(), await login(rsa.key), await login(ecdsa.key.publicKey), await login(ed25519.key)]).toEqual([ed25519.key, rsa.key, ecdsa.key, ed25519.key]);
        await expect(login(rsa.key.fingerprint)).rejects.toMatchObject({ name: 'HostKeyError', expected: rsa.key.fingerprint, seen: ed25519.key });
    });

    it('a machine that has no key of that type shows another, and is refused as one that shows another is', async () => {
        const { s, login } = await serving(rsa);
        await expect(login(ecdsa.key)).rejects.toMatchObject({ name: 'HostKeyError', expected: ecdsa.key.fingerprint, seen: rsa.key });
        expect(s.connections).toEqual([[]]);
    });

    it('a machine that shows the key named and cannot prove that it is its own gets no login either: the public half of a host key is anyone\'s to show', async () => {
        const impostor = utils.parseKey(other.pem) as ParsedKey;
        impostor.getPublicSSH = () => Buffer.from(ed25519.key.publicKey.split(' ')[1], 'base64');
        const s = server = await sshServer([{ key: impostor }]);
        const to = { host: '127.0.0.1', port: s.port, username: 'deploy' };
        for (const named of [ed25519.key, undefined]) {
            await expect(openSession(to, privateKey, ONCE, named)).rejects.toThrow(`deploy@127.0.0.1:${s.port}: Handshake failed: signature verification failed (tried once)`);
        }
        expect(s.connections).toEqual([[], []]);
    });

    it('a machine that is not up yet is waited for as ever, and then held to its key', async () => {
        const { port, close } = await sshServer([ed25519.pem]);
        await close();
        const to = { host: '127.0.0.1', port, username: 'deploy' };
        await expect(openSession(to, privateKey, { maxRetries: 2, retryTimeout: 0 }, ed25519.key)).rejects.toThrow(new Error(`deploy@127.0.0.1:${port}: connect ECONNREFUSED 127.0.0.1:${port} (tried 2 times)`));
    });

    it('what names no host key is refused before anything is dialed, never read as none named', async () => {
        const { s, login } = await serving(ed25519);
        await expect(login('')).rejects.toThrow(new Error('bad host key "": name it by its SHA256 fingerprint (SHA256:...) or its public key line (ssh-ed25519 AAAA...)'));
        await expect(login(null as never)).rejects.toThrow(/^bad host key null: /);
        expect(s.connections).toEqual([]);
    });
});
