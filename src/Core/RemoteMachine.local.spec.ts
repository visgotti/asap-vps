// The SSH layer end to end, with nothing rented: a real session (node-ssh)
// to a real sshd, this machine's own, started for the test with a host key, a
// key list and a port of its own, on 127.0.0.1 only, and stopped after it. It
// costs nothing and touches no account, but it starts a program, so it runs
// only when asked for:
//   npm run test:ssh        (ASAP_VPS_LOCAL=sshd jest RemoteMachine.local)
// It logs in as whoever runs the test, so it proves what needs no root:
// logins, the host key a session is held to, commands, their input and
// failures, files, SFTP. What needs root (users, sudo, a container's SSH
// server) is run for real against stand-in tools in utils/sshd.spec.ts, and on
// rented machines by the *Ssh.live suites.

import { ChildProcess, execFileSync, spawn } from 'child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { createServer } from 'net';
import { tmpdir, userInfo } from 'os';
import { join } from 'path';
import { HostKeyError, RemoteCommandError } from '../errors';
import type { SSHEndpoint, SSHHostKey, SSHKeyPair } from '../types';
import { ConnectedMachine, RemoteMachine } from './RemoteMachine';
import { createSSHKeyPair } from './utils';

const wanted = (process.env.ASAP_VPS_LOCAL ?? '').split(',').map((s) => s.trim()).includes('sshd');

(wanted ? describe : describe.skip)(`RemoteMachine over a real session: a throwaway sshd of this machine${wanted ? '' : ' (npm run test:ssh runs it)'}`, () => {
    // Made when the suite runs, not when it is declared: jest runs this body for a skipped suite too, whose afterAll never comes.
    let dir: string;
    let sshd: ChildProcess;
    let endpoint: SSHEndpoint;
    let key: SSHKeyPair;
    let machine: ConnectedMachine;
    const log: string[] = [];
    const SOON = { maxRetries: 40, retryTimeout: 250 };

    /** A host key of `type` for the machine, made by ssh-keygen: what ssh-keygen says of it. */
    const hostKeyOf = (name: string, type: string): SSHHostKey => {
        if (!existsSync(join(dir, name))) execFileSync('ssh-keygen', ['-q', '-t', type, '-N', '', '-f', join(dir, name)]);
        const publicKey = readFileSync(join(dir, `${name}.pub`), 'utf8').trim().split(' ').slice(0, 2).join(' ');
        const [, fingerprint] = execFileSync('ssh-keygen', ['-lf', join(dir, `${name}.pub`)], { encoding: 'utf8' }).split(' ');
        return { type: publicKey.split(' ')[0], fingerprint, publicKey };
    };

    /** Starts the machine's sshd, on the same port each time, with these of its host keys: as a boot does, or a container's start. */
    const boot = (...hostKeys: string[]) => {
        // Its own host keys, its own list of keys, this machine's loopback alone, and nothing but keys: nobody else's way in. Its log says who asked to log in, too.
        writeFileSync(join(dir, 'sshd_config'), [
            `Port ${endpoint.port}`, 'ListenAddress 127.0.0.1', ...hostKeys.map((name) => `HostKey ${join(dir, name)}`), `PidFile ${join(dir, 'sshd.pid')}`, 'LogLevel VERBOSE',
            `AuthorizedKeysFile ${join(dir, 'authorized_keys')}`, 'PubkeyAuthentication yes', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no',
            'UsePAM no', 'StrictModes no', 'Subsystem sftp internal-sftp', '',
        ].join('\n'));
        sshd = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', join(dir, 'sshd_config')], { stdio: ['ignore', 'ignore', 'pipe'] });
        sshd.stderr!.on('data', (d) => log.push(String(d)));
    };
    /** Ends it, and starts it again with these host keys: nobody new gets in meanwhile. */
    const reboot = async (...hostKeys: string[]) => {
        const gone = new Promise((resolve) => sshd.once('exit', resolve));
        sshd.kill();
        await gone;
        boot(...hostKeys);
    };

    beforeAll(async () => {
        dir = mkdtempSync(join(tmpdir(), 'asap-vps-local-sshd-'));
        key = await createSSHKeyPair('asap-vps-local');
        const port = await new Promise<number>((resolve) => {
            const probe = createServer().listen(0, '127.0.0.1', () => {
                const { port: free } = probe.address() as { port: number };
                probe.close(() => resolve(free));
            });
        });
        writeFileSync(join(dir, 'authorized_keys'), `${key.publicKey}\n`, { mode: 0o600 });
        endpoint = { host: '127.0.0.1', port, username: userInfo().username };
        hostKeyOf('host_key', 'ed25519');
        boot('host_key');
        machine = await RemoteMachine.connect(endpoint, { privateKey: key.privateKey, retry: SOON }).catch((e) => {
            throw new Error(`no session to the local sshd: ${e.message}\n${log.join('')}`);
        });
    }, 120_000);

    afterAll(async () => {
        await machine?.close();
        sshd?.kill();
        if (dir) rmSync(dir, { recursive: true, force: true });
    });

    it('logs in as the endpoint says, and runs a command in a directory, with an environment and an input, whatever is in them', async () => {
        expect([machine.endpoint, machine.login]).toEqual([endpoint, `${endpoint.username}@127.0.0.1`]);
        expect((await machine.run('id -un')).stdout).toBe(endpoint.username);
        const env = { GREETING: "it's $HOME; `id` \"quoted\"", EMPTY: '' };
        const r = await machine.run('pwd -P; printf "%s|%s|" "$GREETING" "$EMPTY"; cat; echo to-stderr >&2', { cwd: dir, env, stdin: 'from stdin' });
        expect(r).toEqual({ stdout: `${execFileSync('/bin/sh', ['-c', 'cd "$1" && pwd -P', 'sh', dir], { encoding: 'utf8' }).trim()}\nit's $HOME; \`id\` "quoted"||from stdin`, stderr: 'to-stderr', code: 0 });
    });

    it('a directory that is not there ends the whole command over a real session too: the half after a `;` does not run', async () => {
        // The second half names its file in full, so it would be written wherever the shell stood: it must not be written at all.
        const mark = join(dir, 'ran-anyway');
        const failed: RemoteCommandError = await machine.run(`echo first; touch '${mark}'`, { cwd: join(dir, 'no-such-dir'), env: { A: 'b' } }).catch((e) => e);
        expect([failed instanceof RemoteCommandError, failed.stdout, existsSync(mark)]).toEqual([true, '', false]);
        expect(failed.code).toBeGreaterThan(0);
        expect(failed.stderr).toMatch(/no-such-dir/);
        // A secret written with a mode is never open to others, and reads back as it was written.
        const secret = join(dir, 'app.env');
        writeFileSync(secret, 'old');
        chmodSync(secret, 0o644);
        await machine.writeFile(secret, 'TOKEN=secret\n', { mode: '600' });
        expect([(statSync(secret).mode & 0o777).toString(8), await machine.readFile(secret)]).toEqual(['600', 'TOKEN=secret\n']);
    });

    it('a command that fails throws what it wrote and how it ended; one a signal ended has no status', async () => {
        const failed: RemoteCommandError = await machine.run('echo out; echo "why it failed" >&2; exit 42').catch((e) => e);
        expect(failed).toBeInstanceOf(RemoteCommandError);
        expect([failed.code, failed.stdout, failed.stderr, failed.message]).toEqual([42, 'out', 'why it failed', `${machine.login}: \`echo out; echo "why it failed" >&2; exit 42\` exited 42: why it failed`]);
        expect(await machine.run('exit 7', { check: false })).toEqual({ stdout: '', stderr: '', code: 7 });
        const killed: RemoteCommandError = await machine.run('kill -9 $$').catch((e) => e);
        expect([killed instanceof RemoteCommandError, killed.code, killed.signal]).toEqual([true, null, expect.stringMatching(/KILL/)]);
        expect(killed.message).toMatch(/was ended by (SIG)?KILL$/);
    });

    it('writes any text to a file as it is, with its mode, and reads it back to its last line break', async () => {
        const text = `KEY='it''s'\n$HOME \`id\` "x" \\n \ttab\n\n  spaced  \n\n`;
        const path = join(dir, "written file's.env");
        await machine.writeFile(path, text, { mode: '640' });
        expect([readFileSync(path, 'utf8'), (statSync(path).mode & 0o777).toString(8), await machine.readFile(path)]).toEqual([text, '640', text]);
        await machine.writeFile(path, '');
        expect(await machine.readFile(path)).toBe('');
        // A text of many packets, whose letters are of several bytes: none is lost where one packet ends and the next begins.
        const long = `x${'жук '.repeat(60_000)}`;
        await machine.writeFile(path, long);
        expect([(await machine.readFile(path)) === long, (await machine.run(`cat '${path.replace(/'/g, `'\\''`)}'`)).stdout === long.trim()]).toEqual([true, true]);
        await expect(machine.readFile(join(dir, 'no such file'))).rejects.toBeInstanceOf(RemoteCommandError);
        await expect(machine.writeFile(join(dir, 'no-such-dir', 'x'), 'text')).rejects.toBeInstanceOf(RemoteCommandError);
    });

    it('copies a file up and down over the same session', async () => {
        const [local, remote, back] = [join(dir, 'local.bin'), join(dir, 'remote.bin'), join(dir, 'back.bin')];
        const bytes = Buffer.from(Array.from({ length: 70_000 }, (_, i) => i % 251));
        writeFileSync(local, bytes);
        await machine.upload(local, remote);
        await machine.download(remote, back);
        expect([readFileSync(remote).equals(bytes), readFileSync(back).equals(bytes)]).toEqual([true, true]);
    });

    it('a second session as a user of the machine is a session of its own; a key the machine does not take is refused', async () => {
        const second = await machine.as(endpoint.username, { privateKey: key.privateKey, retry: { maxRetries: 2, retryTimeout: 100 } });
        try {
            expect([(await second.run('echo second')).stdout, second.ssh === machine.ssh]).toEqual(['second', false]);
        } finally {
            await second.close();
        }
        expect((await machine.run('echo still-open')).stdout).toBe('still-open');
        const stranger = await createSSHKeyPair('stranger');
        await expect(RemoteMachine.connect(endpoint, { privateKey: stranger.privateKey, retry: { maxRetries: 1, retryTimeout: 0 } })).rejects.toThrow();
    });

    it('says which host key the machine showed, as ssh-keygen prints it; kept, and named the next time by any of its forms, it lets the session open', async () => {
        const shown = hostKeyOf('host_key', 'ed25519');
        expect([machine.hostKey, shown.type]).toEqual([shown, 'ssh-ed25519']);
        for (const hostKey of [machine.hostKey, shown.fingerprint, shown.publicKey, `${shown.publicKey} root@web-1`]) {
            const again = await RemoteMachine.connect(endpoint, { privateKey: key.privateKey, hostKey, retry: { maxRetries: 1, retryTimeout: 0 } });
            try {
                expect([(await again.run('echo in')).stdout, again.hostKey]).toEqual(['in', shown]);
            } finally {
                await again.close();
            }
        }
    });

    it('a machine that shows another host key than the one named is refused at once, before any login: the error says which was expected and which was seen', async () => {
        const [shown, other] = [hostKeyOf('host_key', 'ed25519'), hostKeyOf('other_host_key', 'ed25519')];
        for (const [hostKey, said] of [[other.fingerprint, other.fingerprint], [other.publicKey, `${other.fingerprint} (ssh-ed25519)`]]) {
            const before = log.join('').length;
            // Tried once: another try would come in a minute, long after this test's time is up.
            const refused: HostKeyError = await RemoteMachine.connect(endpoint, { privateKey: key.privateKey, hostKey, retry: { maxRetries: 5, retryTimeout: 60_000 } }).catch((e) => e);
            expect(refused).toBeInstanceOf(HostKeyError);
            expect([refused.login, refused.expected, refused.seen]).toEqual([`${machine.login}:${endpoint.port}`, other.fingerprint, shown]);
            expect(refused.message).toBe(`${machine.login}:${endpoint.port}: its host key is ${shown.fingerprint} (ssh-ed25519), not ${said}, the one expected: another machine answers there, or this one has a new key (no login was tried)`);
            // sshd's own word for it: someone connected and left, and nobody asked to log in (it writes that down, as the next session shows).
            const known = await RemoteMachine.connect(endpoint, { privateKey: key.privateKey, hostKey: shown, retry: { maxRetries: 1, retryTimeout: 0 } });
            await known.close();
            const since = () => log.join('').slice(before);
            while (!/^Accepted publickey for/m.test(since())) await new Promise((r) => setTimeout(r, 20));
            const [stranger, friend] = [...since().matchAll(/^Connection from 127\.0\.0\.1 port (\d+) /gm)].map((m) => since().split('\n').filter((l) => l.includes(`port ${m[1]}`) && /\bfor\b|authenticating/.test(l)));
            expect([stranger, friend.some((l) => l.startsWith(`Accepted publickey for ${endpoint.username} `))]).toEqual([[], true]);
        }
    });

    it('a machine that boots again has the key it had, and is logged in to by it; one that comes back with another (a container whose disk was wiped, someone else at its address) is refused, until its new key is the one named', async () => {
        const [kept, made] = [hostKeyOf('host_key', 'ed25519'), hostKeyOf('host_key_made_anew', 'ed25519')];
        const login = (hostKey?: SSHHostKey) => RemoteMachine.connect(endpoint, { privateKey: key.privateKey, hostKey, retry: SOON });
        try {
            await reboot('host_key');
            const again = await login(kept);
            expect([(await again.run('echo back')).stdout, again.hostKey]).toEqual(['back', kept]);
            await again.close();
            await reboot('host_key_made_anew');
            expect(await login(kept).catch((e) => e)).toMatchObject({ name: 'HostKeyError', expected: kept.fingerprint, seen: made });
            // A second session to the same machine is held to the key the first one saw, with nothing named.
            expect(await again.as(endpoint.username, { privateKey: key.privateKey, retry: SOON }).catch((e) => e)).toMatchObject({ name: 'HostKeyError', expected: kept.fingerprint, seen: made });
            // Named by none, whoever answers is logged in to, and its key read: the one to name from now on.
            const first = await login();
            expect(first.hostKey).toEqual(made);
            await first.close();
            const next = await login(first.hostKey);
            expect((await next.run('echo known again')).stdout).toBe('known again');
            await next.close();
        } finally {
            await reboot('host_key');
        }
    });

    it('a machine has a host key of each type, and shows the type of the one named by its public key; a fingerprint does not say its type, so it must be of the key shown by itself', async () => {
        const [ed25519, ecdsa, rsa] = [hostKeyOf('host_key', 'ed25519'), hostKeyOf('host_key_ecdsa', 'ecdsa'), hostKeyOf('host_key_rsa', 'rsa')];
        expect([ecdsa.type, rsa.type]).toEqual(['ecdsa-sha2-nistp256', 'ssh-rsa']);
        const login = async (hostKey?: SSHHostKey | string) => {
            const m = await RemoteMachine.connect(endpoint, { privateKey: key.privateKey, hostKey, retry: SOON });
            await m.close();
            return m.hostKey;
        };
        try {
            await reboot('host_key_rsa', 'host_key_ecdsa', 'host_key');
            expect([await login(), await login(ecdsa), await login(rsa.publicKey), await login(ed25519.fingerprint)]).toEqual([ed25519, ecdsa, rsa, ed25519]);
            expect(await login(rsa.fingerprint).catch((e) => e)).toMatchObject({ name: 'HostKeyError', expected: rsa.fingerprint, seen: ed25519 });
            // One that has no key of that type any more shows another: refused, and both are said.
            await reboot('host_key_rsa');
            expect(await login(ecdsa).catch((e) => e)).toMatchObject({ name: 'HostKeyError', expected: ecdsa.fingerprint, seen: rsa });
        } finally {
            await reboot('host_key');
        }
    });
});
