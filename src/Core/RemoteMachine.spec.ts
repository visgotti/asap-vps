// A machine behind SSH: where and as whom RemoteMachine logs in, and what each
// of its methods sends over the session. What it sends is run for real where
// that harms nothing: by a shell of this machine, in a directory of the
// test's, with a stand-in `sudo` (so a command that is quoted wrongly fails
// here, not on someone's server). What makes users is checked as the script
// it sends, which sshd.spec runs for real on a stand-in machine.

import { spawnSync } from 'child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import type { Socket } from 'net';
import { NodeSSH } from 'node-ssh';
import { tmpdir } from 'os';
import { join } from 'path';
import { utils } from 'ssh2';
import { HostKeyError, RemoteCommandError } from '../errors';
import { testPublicKey } from '../testing/fakes/util';
import { Asked, asNodeSSH, FAKE_HOST_KEY, fakeSSH, lineTo, sshServer } from '../testing/ssh';
import type { Server, SSHEndpoint } from '../types';
import { RemoteMachine, RemoteOS } from './RemoteMachine';
import { addUserScript, authorizeKeysScript, createSSHKeyPair } from './utils';

const DIR = mkdtempSync(join(tmpdir(), 'asap-vps-remote-'));
const BIN = join(DIR, 'bin');
const SUDO_LOG = join(DIR, 'sudo.log');
mkdirSync(BIN);
// sudo, as far as this goes: says it ran (and as whom it was asked to), then runs the rest.
writeFileSync(join(BIN, 'sudo'), `#!/bin/sh\necho "sudo $1" >> '${SUDO_LOG}'\n[ "$1" = -n ] && shift\nexec "$@"\n`);
chmodSync(join(BIN, 'sudo'), 0o755);
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** A command, and the input it was sent with. */
type Sent = { command: string, options: { stdin?: string } };

/** A session whose commands are run by this machine's sh in DIR, as node-ssh returns them. */
function localSession() {
    const sent: Sent[] = [];
    const ssh = {
        execCommand: jest.fn(async (command: string, { encoding, noTrim, ...options }: Asked = {}) => {
            sent.push({ command, options });
            const r = spawnSync('/bin/sh', ['-c', command], { cwd: DIR, input: options.stdin ?? '', encoding: 'utf8', env: { PATH: `${BIN}:/bin:/usr/bin`, HOME: DIR } });
            return asNodeSSH({ stdout: r.stdout, stderr: r.stderr, code: r.status, signal: r.signal }, { encoding, noTrim });
        }),
        dispose: jest.fn(),
    };
    return { ssh: ssh as unknown as NodeSSH, mock: ssh, sent };
}

/** A session that answers what it is told to, and keeps what it was sent. */
function scriptedSession(answer: { stdout?: string, stderr?: string, code?: number | null, signal?: string | null } = {}) {
    const sent: Sent[] = [];
    const ssh = {
        execCommand: jest.fn(async (command: string, { encoding, noTrim, ...options }: Asked = {}) => {
            sent.push({ command, options });
            return asNodeSSH({ stdout: '', stderr: '', code: 0, signal: null, ...answer }, { encoding, noTrim });
        }),
        dispose: jest.fn(),
    };
    return { ssh: ssh as unknown as NodeSSH, mock: ssh, sent };
}

/** One shell word, as the code must quote it: written here on its own, so the pin does not follow the code. */
const word = (x: string) => `'${x.split("'").join(`'\\''`)}'`;
/** A script as the one command a login that is not root runs it as root with: by bash where the machine has it, else sh. */
const asRootOf = (script: string) => `sudo -n sh -c 'exec "$(command -v bash || command -v sh)" -c "$1"' asap-vps ${word(script)}`;

const ROOT: SSHEndpoint = { host: '203.0.113.7', port: 22, username: 'root' };
const UBUNTU: SSHEndpoint = { host: '198.51.100.9', port: 22, username: 'ubuntu' };
const CONTAINER: SSHEndpoint = { host: '192.0.2.44', port: 41022, username: 'root' };
const server = (provider: string, ssh?: SSHEndpoint) => ({ id: 's-1', provider, name: 'box', status: 'running', ssh } as unknown as Server);
const sudoLog = () => { try { return readFileSync(SUDO_LOG, 'utf8'); } catch { return ''; } };

/** A session to a server in this process, over a line that can go quiet, and a command on it that has begun and does not end by itself. */
async function training() {
    const server = await sshServer([utils.generateKeyPairSync('ed25519').private], (command) => (command === 'train' ? undefined : []));
    const line = await lineTo(server.port);
    const { privateKey } = await createSSHKeyPair();
    const machine = await RemoteMachine.connect({ host: '127.0.0.1', port: line.port, username: 'deploy' }, { privateKey, retry: { maxRetries: 1, retryTimeout: 0 } });
    const running = machine.run('train');
    // Answers come in order: once this one is there, the machine has said that it runs the other.
    await machine.run('true');
    return { machine, running, line, end: () => Promise.all([server.close(), line.close()]) };
}

describe('RemoteMachine', () => {
    beforeEach(() => rmSync(SUDO_LOG, { force: true }));
    afterEach(() => jest.restoreAllMocks());

    describe('connect: one way in, whichever provider rented the machine', () => {
        const PRIVATE = { privateKey: 'PRIVATE' };

        it('logs in where the server says and as whom it says: a VM as root, Lambda as ubuntu, a container at its mapped port', async () => {
            const { dialed } = fakeSSH();
            for (const [provider, endpoint] of [['digitalocean', ROOT], ['lambda', UBUNTU], ['runpod', CONTAINER]] as const) {
                const m = await RemoteMachine.connect(server(provider, endpoint), PRIVATE);
                expect(dialed.pop()).toEqual({ ...endpoint, privateKey: 'PRIVATE' });
                expect([m.endpoint, m.username, m.login, m.ssh instanceof NodeSSH]).toEqual([endpoint, endpoint.username, `${endpoint.username}@${endpoint.host}`, true]);
            }
            expect(dialed).toEqual([]);
        });

        it('takes an address as it is: root on port 22 where it does not say', async () => {
            const { dialed } = fakeSSH();
            expect((await RemoteMachine.connect({ host: 'example.com' }, PRIVATE)).endpoint).toEqual({ host: 'example.com', port: 22, username: 'root' });
            expect((await RemoteMachine.connect({ host: 'example.com', port: 2222 }, PRIVATE)).endpoint).toEqual({ host: 'example.com', port: 2222, username: 'root' });
            expect((await RemoteMachine.connect(CONTAINER, PRIVATE)).endpoint).toEqual(CONTAINER);
            expect(dialed.map((d) => [d.host, d.port, d.username])).toEqual([['example.com', 22, 'root'], ['example.com', 2222, 'root'], [CONTAINER.host, CONTAINER.port, 'root']]);
        });

        it('a server\'s first login is given three minutes, since its SSH server may still be coming up; an address, 45 seconds; what the caller says, always', async () => {
            jest.useFakeTimers();
            try {
                const { dialed } = fakeSSH({ login: () => { throw new Error('connect ECONNREFUSED'); } });
                expect([RemoteMachine.FIRST_LOGIN, Object.isFrozen(RemoteMachine.FIRST_LOGIN)]).toEqual([{ maxRetries: 36, retryTimeout: 5000 }, true]);
                for (const [target, login, tries, waited] of [
                    [server('vast', CONTAINER), PRIVATE, 36, 35 * 5000],
                    [CONTAINER, PRIVATE, 10, 9 * 5000],
                    [server('vast', CONTAINER), { ...PRIVATE, retry: { maxRetries: 2, retryTimeout: 700 } }, 2, 700],
                ] as const) {
                    dialed.length = 0;
                    const failed = RemoteMachine.connect(target, login).catch((e) => e);
                    await jest.advanceTimersByTimeAsync(waited - 1);
                    expect(dialed).toHaveLength(tries - 1);
                    await jest.advanceTimersByTimeAsync(1);
                    expect([dialed.length, (await failed).message]).toEqual([tries, `root@192.0.2.44:41022: connect ECONNREFUSED (tried ${tries} times)`]);
                }
            } finally {
                jest.useRealTimers();
            }
        });

        it('as another user when one is named: the same host and port, that login; a name that is no login name is refused before anything is dialed', async () => {
            const { dialed } = fakeSSH();
            const m = await RemoteMachine.connect(server('vast', CONTAINER), { ...PRIVATE, username: 'deploy' });
            expect(dialed).toEqual([{ host: CONTAINER.host, port: CONTAINER.port, username: 'deploy', privateKey: 'PRIVATE' }]);
            expect([m.username, m.login, m.endpoint]).toEqual(['deploy', `deploy@${CONTAINER.host}`, { ...CONTAINER, username: 'deploy' }]);
            for (const bad of ['de ploy; id', '-oProxyCommand=id', '.hidden', '', 'a/b', 'back\\slash', 'new\nline']) {
                await expect(RemoteMachine.connect(CONTAINER, { ...PRIVATE, username: bad })).rejects.toThrow(
                    new Error(`bad login name ${JSON.stringify(bad)}: letters, digits, underscores, dots, dashes and at signs, not beginning with a dash or a dot`));
            }
            expect(dialed).toHaveLength(1);
        });

        it('a login the machine names its own way is one to log in as: capitals, dots, a directory\'s name@domain (a user this makes is named more narrowly)', async () => {
            const { dialed } = fakeSSH();
            for (const username of ['john.doe', 'Admin', 'jdoe@example.com', 'svc_backup-2', '9front']) {
                const m = await RemoteMachine.connect(CONTAINER, { ...PRIVATE, username });
                expect([m.username, dialed.pop()]).toEqual([username, { host: CONTAINER.host, port: CONTAINER.port, username, privateKey: 'PRIVATE' }]);
            }
            // Making one is another matter: every image family must take the name, and sudo skips a sudoers file with a dot in its name.
            await expect(new RemoteMachine(scriptedSession().ssh, ROOT).addUser('john.doe')).rejects.toThrow(/^bad user name "john.doe"/);
        });

        it('a server with no ssh endpoint (not running yet, or created with no key) says so, by provider and id, and dials nothing', async () => {
            const { dialed } = fakeSSH();
            await expect(RemoteMachine.connect(server('runpod'), PRIVATE)).rejects.toThrow(
                new Error('runpod: server s-1 reports no ssh endpoint: wait until it runs (waitUntilRunning), and create it with sshKeys'));
            expect(dialed).toEqual([]);
        });

        it('says which host key the machine showed, and is held to the one it is given: a machine that shows another is refused before any login, and at once', async () => {
            const logins: string[] = [];
            const { dialed } = fakeSSH({ login: (to) => void logins.push(to.username) });
            const m = await RemoteMachine.connect(server('vast', CONTAINER), PRIVATE);
            // FAKE_HOST_KEY, as ssh-keygen prints it (recorded).
            expect(m.hostKey).toEqual({ type: 'ssh-ed25519', fingerprint: 'SHA256:RwFhXYP0Izk5bjP4Tmcsp4o/mryr8SkNFyKzssPmnQI', publicKey: FAKE_HOST_KEY });
            expect([Object.isFrozen(m.hostKey), (await RemoteMachine.connect(CONTAINER, { ...PRIVATE, hostKey: m.hostKey })).hostKey]).toEqual([true, m.hostKey]);
            const other = testPublicKey('other');
            dialed.length = logins.length = 0;
            // A server's first login is given three minutes of tries: this is no machine that is not up yet.
            const e: HostKeyError = await RemoteMachine.connect(server('vast', CONTAINER), { ...PRIVATE, hostKey: other }).then(() => undefined as never, (x) => x);
            expect([e.name, e.login, e.seen, dialed.length, logins]).toEqual(['HostKeyError', 'root@192.0.2.44:41022', m.hostKey, 1, []]);
            await expect(RemoteMachine.connect(CONTAINER, { ...PRIVATE, hostKey: 'web-1' })).rejects.toThrow(/^bad host key "web-1": /);
            expect(dialed).toHaveLength(1);
        });

        it('wraps a session someone else opened, and keeps its own copy of where it is, and of its host key where that is known', () => {
            const { ssh } = scriptedSession();
            const endpoint = { ...UBUNTU };
            const m = new RemoteMachine(ssh, endpoint);
            endpoint.username = 'changed';
            expect([m.ssh, m.endpoint, Object.isFrozen(m.endpoint), m.hostKey]).toEqual([ssh, UBUNTU, true, undefined]);
            const hostKey = { type: 'ssh-ed25519', fingerprint: 'SHA256:RwFhXYP0Izk5bjP4Tmcsp4o/mryr8SkNFyKzssPmnQI', publicKey: FAKE_HOST_KEY };
            const known = new RemoteMachine(ssh, UBUNTU, hostKey);
            expect([known.hostKey, known.hostKey !== hostKey]).toEqual([hostKey, true]);
        });
    });

    describe('os: what it runs', () => {
        /** A machine whose os-release is `text`, and how often it was read. */
        const running = (text: string) => {
            const { ssh, sent } = scriptedSession({ stdout: text });
            return { m: new RemoteMachine(ssh, UBUNTU), sent };
        };

        it('reads its os-release, whatever its quoting: the system, its version, and whose family it is of', async () => {
            const cases: Array<[string, RemoteOS]> = [
                ['PRETTY_NAME="Ubuntu 24.04.3 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\nID_LIKE=debian\n', { id: 'ubuntu', version: '24.04', family: 'debian' }],
                // 26.04 is Ubuntu 26, not whatever was the newest when this was written.
                ['NAME="Ubuntu"\nVERSION_ID="26.04"\nID=ubuntu\n', { id: 'ubuntu', version: '26.04', family: 'debian' }],
                ['PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\nVERSION_ID="13"\nID=debian\n', { id: 'debian', version: '13', family: 'debian' }],
                ['PRETTY_NAME="Debian GNU/Linux forky/sid"\nID=debian\n', { id: 'debian', version: '', family: 'debian' }],
                ["NAME='Raspbian'\nID=raspbian\nID_LIKE='debian'\nVERSION_ID='12'", { id: 'raspbian', version: '12', family: 'debian' }],
                ['NAME="Rocky Linux"\nID="rocky"\nID_LIKE="rhel centos fedora"\nVERSION_ID="9.6"\n', { id: 'rocky', version: '9.6', family: 'rhel' }],
                ['NAME="AlmaLinux"\nID="almalinux"\nID_LIKE="rhel centos fedora"\nVERSION_ID="10.1"\n', { id: 'almalinux', version: '10.1', family: 'rhel' }],
                ['NAME="CentOS Stream"\nID="centos"\nID_LIKE="rhel fedora"\nVERSION_ID="9"\n', { id: 'centos', version: '9', family: 'rhel' }],
                ['NAME="Fedora Linux"\nID=fedora\nVERSION_ID=43\n', { id: 'fedora', version: '43', family: 'rhel' }],
                // Of neither family: said so, never taken for the most common one.
                ['NAME="Alpine Linux"\nID=alpine\nVERSION_ID=3.22.1\n', { id: 'alpine', version: '3.22.1', family: 'other' }],
                ['NAME="openSUSE Leap"\nID="opensuse-leap"\nID_LIKE="suse opensuse"\nVERSION_ID="15.6"\n', { id: 'opensuse-leap', version: '15.6', family: 'other' }],
                ['# nothing said\n', { id: 'linux', version: '', family: 'other' }],
            ];
            for (const [text, os] of cases) expect(await running(text).m.os()).toEqual(os);
        });

        it('is read once, however often it is asked for; a read that failed is tried again', async () => {
            const { m, sent } = running('ID=debian\nVERSION_ID="12"\n');
            expect(await Promise.all([m.os(), m.os()])).toEqual([{ id: 'debian', version: '12', family: 'debian' }, { id: 'debian', version: '12', family: 'debian' }]);
            await m.os();
            expect(sent).toEqual([{ command: `cat -- '/etc/os-release'`, options: {} }]);
            const { ssh, mock } = scriptedSession({ stdout: 'ID=fedora\n' });
            mock.execCommand.mockRejectedValueOnce(new Error('Not connected to server'));
            const dropped = new RemoteMachine(ssh, ROOT);
            await expect(dropped.os()).rejects.toThrow('Not connected to server');
            expect(await dropped.os()).toEqual({ id: 'fedora', version: '', family: 'rhel' });
            const none = scriptedSession({ code: 1, stderr: 'cat: /etc/os-release: No such file or directory' });
            await expect(new RemoteMachine(none.ssh, ROOT).os()).rejects.toBeInstanceOf(RemoteCommandError);
        });
    });

    describe('run: a command as the login', () => {
        it('returns what it wrote and how it ended, sent as it is', async () => {
            const { ssh, sent } = localSession();
            const r = await new RemoteMachine(ssh, ROOT).run('printf "out\\n\\n"; echo err >&2');
            expect(r).toEqual({ stdout: 'out', stderr: 'err', code: 0 });
            expect(sent).toEqual([{ command: 'printf "out\\n\\n"; echo err >&2', options: {} }]);
        });

        it('in the directory, with the environment and on the input it is given: each value one shell word, whatever is in it', async () => {
            const { ssh, sent } = localSession();
            mkdirSync(join(DIR, "it's a dir"), { recursive: true });
            const env = { GREETING: "it's $HOME; `id` \"quoted\"", EMPTY: '', _N1: '42' };
            const r = await new RemoteMachine(ssh, ROOT).run('pwd; printf "%s|%s|%s|" "$GREETING" "$EMPTY" "$_N1"; cat', { cwd: "it's a dir", env, stdin: 'from stdin\n' });
            expect(r.stdout.split('\n')).toEqual([expect.stringMatching(/\/it's a dir$/), 'it\'s $HOME; `id` "quoted"||42|from stdin']);
            // Each on a line of its own that ends the script if it fails, then the command as it was given.
            expect(sent).toEqual([{
                command: [
                    `cd -- ${word("it's a dir")} || exit`,
                    `export GREETING=${word('it\'s $HOME; `id` "quoted"')} || exit`,
                    `export EMPTY='' || exit`,
                    `export _N1='42' || exit`,
                    'pwd; printf "%s|%s|%s|" "$GREETING" "$EMPTY" "$_N1"; cat',
                ].join('\n'),
                options: { stdin: 'from stdin\n' },
            }]);
        });

        it('a directory that is not there stops the command: nothing runs anywhere else', async () => {
            const { ssh } = localSession();
            const e = await new RemoteMachine(ssh, ROOT).run('touch ran-anyway', { cwd: 'no-such-dir' }).catch((x) => x);
            expect(e).toBeInstanceOf(RemoteCommandError);
            expect(() => statSync(join(DIR, 'ran-anyway'))).toThrow(/ENOENT/);
        });

        it('a directory that is not there stops ALL of the command, whatever it is made of: `a; b`, lines, `a || b` (none of it runs in the login\'s home instead)', async () => {
            // The session's home is DIR: a statement that ran "anywhere else" would leave its mark there.
            const commands = ['echo first; touch ran-after-semicolon', 'echo first\ntouch ran-on-next-line', 'false || touch ran-after-or', 'echo first & touch ran-in-background; wait'];
            for (const [login, how] of [[ROOT, 'run'], [UBUNTU, 'sudo'], [CONTAINER, 'sudo']] as const) {
                for (const command of commands) {
                    const { ssh } = localSession();
                    const e: RemoteCommandError = await new RemoteMachine(ssh, login)[how](command, { cwd: 'no-such-dir', env: { A: 'b' } }).catch((x) => x);
                    expect([how, command, e instanceof RemoteCommandError]).toEqual([how, command, true]);
                    // The directory's own failure is the command's: its status, and what the shell said of it.
                    expect(e.code).toBeGreaterThan(0);
                    expect([e.stdout, e.stderr]).toEqual(['', expect.stringMatching(/no-such-dir/)]);
                }
            }
            expect(readdirSync(DIR).filter((f) => f.startsWith('ran-'))).toEqual([]);
            // With the directory there, the same commands run, in it.
            mkdirSync(join(DIR, 'there'), { recursive: true });
            const { ssh } = localSession();
            const ok = await new RemoteMachine(ssh, ROOT).run('echo first; touch ran-after-semicolon', { cwd: 'there' });
            expect([ok, readdirSync(join(DIR, 'there'))]).toEqual([{ stdout: 'first', stderr: '', code: 0 }, ['ran-after-semicolon']]);
        });

        it('one that does not exit 0 throws RemoteCommandError: who ran what where, its status and all it wrote; its message ends on the command\'s own last lines', async () => {
            const { ssh } = localSession();
            const m = new RemoteMachine(ssh, UBUNTU);
            const e: RemoteCommandError = await m.run('echo partial; printf "a\\nb\\nc\\nd\\n" >&2; exit 3', { env: { TOKEN: 'hunter2' }, stdin: 'secret input' }).catch((x) => x);
            expect(e).toBeInstanceOf(RemoteCommandError);
            expect([e.name, e.login, e.command, e.code, e.signal, e.stdout, e.stderr]).toEqual([
                'RemoteCommandError', 'ubuntu@198.51.100.9', 'echo partial; printf "a\\nb\\nc\\nd\\n" >&2; exit 3', 3, undefined, 'partial', 'a\nb\nc\nd']);
            expect(e.message).toBe('ubuntu@198.51.100.9: `echo partial; printf "a\\nb\\nc\\nd\\n" >&2; exit 3` exited 3: b\nc\nd');
            // Neither the environment nor the input is in the error: they may hold secrets.
            expect(JSON.stringify([e.message, e.command])).not.toMatch(/hunter2|secret input/);
        });

        it('what it wrote arrives whole, a letter whose bytes lie across two packets too: of a command, as the login or as root, and of a file', async () => {
            const text = 'Straße, жук, 虫 \u00a0';
            const bytes = Buffer.from(`${text}\n`);
            // A cut after the first byte of ß, of ж, of 虫, and of the last one, a space whose second byte alone reads as a space too.
            const cuts = ['ß', 'ж', '虫', '\u00a0'].map((letter) => bytes.indexOf(letter) + 1);
            const server = await sshServer([utils.generateKeyPairSync('ed25519').private], () => [0, ...cuts].map((from, i) => bytes.subarray(from, cuts[i])));
            const { privateKey } = await createSSHKeyPair();
            try {
                const at = { host: '127.0.0.1', port: server.port };
                const [root, deploy] = [await RemoteMachine.connect(at, { privateKey }), await RemoteMachine.connect(at, { privateKey, username: 'deploy' })];
                expect([(await root.run('cat motd')).stdout, (await deploy.sudo('cat motd')).stdout, await root.readFile('motd')]).toEqual(['Straße, жук, 虫', 'Straße, жук, 虫', `${text}\n`]);
                await Promise.all([root.close(), deploy.close()]);
            } finally {
                await server.close();
            }
        });

        it('with check false it is returned as it ended, not thrown', async () => {
            const { ssh } = localSession();
            expect(await new RemoteMachine(ssh, ROOT).run('echo no; exit 7', { check: false })).toEqual({ stdout: 'no', stderr: '', code: 7 });
        });

        it('one a signal ended has no status: thrown all the same, and returned as null with check false', async () => {
            const killed = scriptedSession({ code: null, signal: 'SIGKILL', stderr: 'Killed' });
            const m = new RemoteMachine(killed.ssh, ROOT);
            const e: RemoteCommandError = await m.run('stress').catch((x) => x);
            expect([e.message, e.code, e.signal]).toEqual(['root@203.0.113.7: `stress` was ended by SIGKILL: Killed', null, 'SIGKILL']);
            expect(await m.run('stress', { check: false })).toEqual({ stdout: '', stderr: 'Killed', code: null });
        });

        it('one on a machine that is gone fails, eighty seconds after the machine was last heard; one that takes long on a machine that answers is waited for', async () => {
            jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
            const { machine, running, line, end } = await training();
            try {
                let failed: RemoteCommandError | undefined;
                const over = running.catch((e) => void (failed = e));
                // Ten times it is asked whether it is there, and says so. Its answer can arrive in pieces: it is there once ssh2 waits for none.
                const { _sock: socket, _callbacks: unanswered } = machine.ssh.connection as unknown as { _sock: Socket, _callbacks: unknown[] };
                for (let asked = 0; asked < 10; asked++) {
                    const answering = new Promise<void>((resolve) => void socket.once('data', () => resolve()));
                    await jest.advanceTimersByTimeAsync(20_000);
                    await answering;
                    while (unanswered.length) await new Promise((resolve) => setImmediate(resolve));
                }
                expect([failed, machine.ssh.isConnected()]).toEqual([undefined, true]);

                // Three questions without an answer are borne, and the fourth is the end.
                line.goQuiet();
                await jest.advanceTimersByTimeAsync(79_000);
                expect([failed, machine.ssh.isConnected()]).toEqual([undefined, true]);
                await jest.advanceTimersByTimeAsync(1_000);
                await over;
                expect([failed!.message, failed!.code, 'signal' in failed!, machine.ssh.isConnected()]).toEqual(['deploy@127.0.0.1: `train` had not ended when the session did', null, false, false]);
            } finally {
                jest.useRealTimers();
                await end();
            }
        });

        it('an environment variable whose name is not one is refused, and nothing is sent', async () => {
            const { ssh, sent } = scriptedSession();
            const m = new RemoteMachine(ssh, ROOT);
            for (const name of ['A B', '1A', 'A;id', 'A-B', '']) {
                await expect(m.run('true', { env: { [name]: 'x' } })).rejects.toThrow(new Error(`bad environment variable name ${JSON.stringify(name)}`));
                await expect(m.sudo('true', { env: { [name]: 'x' } })).rejects.toThrow(new Error(`bad environment variable name ${JSON.stringify(name)}`));
            }
            expect(sent).toEqual([]);
        });
    });

    describe('sudo: a command as root, whoever the login is', () => {
        it('a root login runs it as it is: no sudo, which a container may not have', async () => {
            const { ssh, sent } = localSession();
            const r = await new RemoteMachine(ssh, CONTAINER).sudo('echo "as root"', { env: { A: 'b' } });
            expect([r, sent, sudoLog()]).toEqual([{ stdout: 'as root', stderr: '', code: 0 }, [{ command: `export A='b' || exit\necho "as root"`, options: {} }], '']);
        });

        it('any other login goes through passwordless sudo: the whole command, its directory and environment with it, as one script root runs', async () => {
            const { ssh, sent } = localSession();
            mkdirSync(join(DIR, 'app'), { recursive: true });
            const r = await new RemoteMachine(ssh, UBUNTU).sudo('pwd; echo "$WHO says it\'s $1"; cat', { cwd: 'app', env: { WHO: "o'brien" }, stdin: 'piped' });
            expect(r.stdout.split('\n')).toEqual([expect.stringMatching(/\/app$/), "o'brien says it's ", 'piped']);
            expect(sudoLog()).toBe('sudo -n\n');
            expect(sent).toEqual([{
                command: asRootOf(`cd -- 'app' || exit\nexport WHO=${word("o'brien")} || exit\npwd; echo "$WHO says it's $1"; cat`),
                options: { stdin: 'piped' },
            }]);
            // Written out once in full, so the helper above is pinned too.
            expect(asRootOf("echo 'hi'")).toBe(`sudo -n sh -c 'exec "$(command -v bash || command -v sh)" -c "$1"' asap-vps 'echo '\\''hi'\\'''`);
        });

        it('root\'s shell is bash where the machine has it and sh where it has none (an Alpine image): the command runs either way', async () => {
            // A machine with no bash at all: its PATH holds sh, the stand-in sudo and the plain tools, nothing else.
            const bare = join(DIR, 'no-bash-bin');
            mkdirSync(bare);
            for (const tool of ['sh', 'cat', 'echo']) symlinkSync(['/bin', '/usr/bin'].map((d) => join(d, tool)).find((at) => existsSync(at))!, join(bare, tool));
            symlinkSync(join(BIN, 'sudo'), join(bare, 'sudo'));
            const on = (path: string) => {
                const ssh = { execCommand: async (command: string, options: Asked = {}) => {
                    const r = spawnSync('/bin/sh', ['-c', command], { cwd: DIR, input: options.stdin ?? '', encoding: 'utf8', env: { PATH: path, HOME: DIR } });
                    return asNodeSSH({ stdout: r.stdout, stderr: r.stderr, code: r.status, signal: r.signal }, options);
                } };
                return new RemoteMachine(ssh as unknown as NodeSSH, UBUNTU);
            };
            expect(spawnSync('/bin/sh', ['-c', 'command -v bash'], { env: { PATH: bare }, encoding: 'utf8' }).status).not.toBe(0);
            expect(await on(bare).sudo('echo "ran: $(cat)"', { stdin: 'piped in' })).toEqual({ stdout: 'ran: piped in', stderr: '', code: 0 });
            // Where bash is there it is bash that runs it: what a script written for bash needs.
            expect(await on(`${BIN}:/bin:/usr/bin`).sudo('[[ a == a ]] && echo "a bash test"')).toEqual({ stdout: 'a bash test', stderr: '', code: 0 });
        });

        it('a login that may not sudo gets sudo\'s own refusal, as the error of the command it asked for', async () => {
            const refused = scriptedSession({ code: 1, stderr: 'sudo: a password is required' });
            const e: RemoteCommandError = await new RemoteMachine(refused.ssh, { ...ROOT, username: 'deploy' }).sudo('systemctl restart app').catch((x) => x);
            expect([e.message, e.command]).toEqual(['deploy@203.0.113.7: `systemctl restart app` exited 1: sudo: a password is required', 'systemctl restart app']);
            expect(await new RemoteMachine(refused.ssh, { ...ROOT, username: 'deploy' }).sudo('id', { check: false })).toEqual({ stdout: '', stderr: 'sudo: a password is required', code: 1 });
        });
    });

    describe('files', () => {
        it('writeFile writes any text as it is, over the session\'s input, and readFile reads it back to its last line break', async () => {
            const { ssh, sent } = localSession();
            const m = new RemoteMachine(ssh, ROOT);
            const text = `KEY='it''s'\n$HOME \`id\` "x" \\n \ttab\n\n  spaced  \n\n`;
            await m.writeFile("conf dir's/app.env", text).catch((e) => expect(e).toBeInstanceOf(RemoteCommandError));
            mkdirSync(join(DIR, "conf dir's"), { recursive: true });
            await m.writeFile("conf dir's/app.env", text);
            expect(readFileSync(join(DIR, "conf dir's/app.env"), 'utf8')).toBe(text);
            expect(await m.readFile("conf dir's/app.env")).toBe(text);
            expect(sent.slice(1)).toEqual([
                { command: `cat > 'conf dir'\\''s/app.env'`, options: { stdin: text } },
                { command: `cat -- 'conf dir'\\''s/app.env'`, options: {} },
            ]);
            // Replaced, not added to; and an empty file is one.
            await m.writeFile("conf dir's/app.env", '');
            // No text is still a text: sent as the input, which ends at once.
            expect(sent[sent.length - 1]).toEqual({ command: `cat > 'conf dir'\\''s/app.env'`, options: { stdin: '' } });
            expect([readFileSync(join(DIR, "conf dir's/app.env"), 'utf8'), await m.readFile("conf dir's/app.env")]).toEqual(['', '']);
        });

        it('writeFile sets the mode it is given, as the login; a file whose name begins with a dash is a file, not an option', async () => {
            const { ssh, sent } = localSession();
            await new RemoteMachine(ssh, UBUNTU).writeFile('-secret', 'k', { mode: '600' });
            expect([(statSync(join(DIR, '-secret')).mode & 0o777).toString(8), sudoLog()]).toEqual(['600', '']);
            // Closed to everyone but its writer first, written, and given its mode last.
            expect(sent).toEqual([{ command: `umask 077 && : >> '-secret' && chmod -- 600 '-secret' && cat > '-secret' && chmod -- '600' '-secret'`, options: { stdin: 'k' } }]);
            expect(await new RemoteMachine(ssh, UBUNTU).readFile('-secret')).toBe('k');
        });

        it('with a mode the text is at no time in a file open to others: one that is there is narrowed before it is written, and stays closed when its mode or its owner cannot be set', async () => {
            const { ssh } = localSession();
            const m = new RemoteMachine(ssh, UBUNTU);
            const mode = (file: string) => (statSync(join(DIR, file)).mode & 0o777).toString(8);
            // A file that is there, open to all: the secret replaces what it held, under 600.
            writeFileSync(join(DIR, 'open.env'), 'old');
            chmodSync(join(DIR, 'open.env'), 0o644);
            await m.writeFile('open.env', 'TOKEN=secret', { mode: '600' });
            expect([readFileSync(join(DIR, 'open.env'), 'utf8'), mode('open.env')]).toEqual(['TOKEN=secret', '600']);
            // A mode chmod does not take: the write is thrown, and the text it left is no one else's to read (it was 644 before this was fixed).
            await expect(m.writeFile('new.env', 'TOKEN=secret', { mode: 'not-a-mode' })).rejects.toBeInstanceOf(RemoteCommandError);
            expect(mode('new.env')).toBe('600');
            chmodSync(join(DIR, 'open.env'), 0o644);
            await expect(m.writeFile('open.env', 'TOKEN=other', { mode: 'not-a-mode' })).rejects.toBeInstanceOf(RemoteCommandError);
            expect(mode('open.env')).toBe('600');
            // An owner that cannot be given (no such user): thrown, and the file is still closed.
            await expect(m.writeFile('owned.env', 'TOKEN=secret', { mode: '644', owner: 'no-such-user-of-this-machine' })).rejects.toBeInstanceOf(RemoteCommandError);
            expect(mode('owned.env')).toBe('600');
            // A wider mode is given all the same, once the text is in: 644 is 644.
            await m.writeFile('public.txt', 'hello', { mode: '644' });
            expect([readFileSync(join(DIR, 'public.txt'), 'utf8'), mode('public.txt')]).toEqual(['hello', '644']);
            // With no mode, nothing of this: the file is written as the login's umask makes it, as before.
            const plain = scriptedSession();
            await new RemoteMachine(plain.ssh, ROOT).writeFile('/etc/motd', 'hi\n');
            expect(plain.sent).toEqual([{ command: `cat > '/etc/motd'`, options: { stdin: 'hi\n' } }]);
        });

        it('writeFile with an owner, or with sudo, writes as root (through sudo for a login that is not root); with sudo false the login writes it even so', async () => {
            const owned = scriptedSession();
            await new RemoteMachine(owned.ssh, UBUNTU).writeFile('/etc/app/app.conf', 'a=1\n', { mode: '640', owner: 'app:www-data' });
            await new RemoteMachine(owned.ssh, UBUNTU).writeFile('/etc/motd', 'hi\n', { sudo: true });
            await new RemoteMachine(owned.ssh, UBUNTU).writeFile('mine', 'x', { owner: 'ubuntu', sudo: false });
            await new RemoteMachine(owned.ssh, ROOT).writeFile('/etc/app/app.conf', 'a=1\n', { owner: 'app' });
            await new RemoteMachine(owned.ssh, ROOT).writeFile('/etc/motd', 'hi\n', { sudo: true });
            expect(owned.sent).toEqual([
                // Its owner, then its mode: both once the text is in a file that is its writer's alone.
                { command: asRootOf(`umask 077 && : >> '/etc/app/app.conf' && chmod -- 600 '/etc/app/app.conf' && cat > '/etc/app/app.conf' && chown -- 'app:www-data' '/etc/app/app.conf' && chmod -- '640' '/etc/app/app.conf'`), options: { stdin: 'a=1\n' } },
                { command: asRootOf(`cat > '/etc/motd'`), options: { stdin: 'hi\n' } },
                { command: `cat > 'mine' && chown -- 'ubuntu' 'mine'`, options: { stdin: 'x' } },
                { command: `cat > '/etc/app/app.conf' && chown -- 'app' '/etc/app/app.conf'`, options: { stdin: 'a=1\n' } },
                { command: `cat > '/etc/motd'`, options: { stdin: 'hi\n' } },
            ]);
            // Through the stand-in sudo, the text arrives as root wrote it.
            const { ssh } = localSession();
            await new RemoteMachine(ssh, UBUNTU).writeFile('by-root', 'piped through sudo\n', { sudo: true, mode: '644' });
            expect([readFileSync(join(DIR, 'by-root'), 'utf8'), sudoLog()]).toEqual(['piped through sudo\n', 'sudo -n\n']);
        });

        it('a write that fails throws, naming the write and not the text', async () => {
            const { ssh } = localSession();
            const e: RemoteCommandError = await new RemoteMachine(ssh, ROOT).writeFile('no-such-dir/file', 'the secret text').catch((x) => x);
            expect(e).toBeInstanceOf(RemoteCommandError);
            expect(e.command).toBe(`cat > 'no-such-dir/file'`);
            expect(e.message).not.toContain('the secret text');
        });

        it('readFile throws for a file that cannot be read, and reads as root with sudo where the login is not root', async () => {
            const { ssh, sent } = localSession();
            const e: RemoteCommandError = await new RemoteMachine(ssh, ROOT).readFile('no such file').catch((x) => x);
            expect([e instanceof RemoteCommandError, e.command, e.code]).toEqual([true, `cat -- 'no such file'`, 1]);
            writeFileSync(join(DIR, 'shadow'), 'root:*:1::\n');
            expect(await new RemoteMachine(ssh, UBUNTU).readFile('shadow', { sudo: true })).toBe('root:*:1::\n');
            expect(await new RemoteMachine(ssh, ROOT).readFile('shadow', { sudo: true })).toBe('root:*:1::\n');
            expect(await new RemoteMachine(ssh, UBUNTU).readFile('shadow')).toBe('root:*:1::\n');
            expect(sent.slice(1).map((s) => s.command)).toEqual([asRootOf(`cat -- 'shadow'`), `cat -- 'shadow'`, `cat -- 'shadow'`]);
            expect(sudoLog()).toBe('sudo -n\n');
        });

        it('mkdir makes a directory and those it is in, as the login or as root, with a mode and an owner of its own; one that is there stays', async () => {
            const { ssh, sent } = localSession();
            const m = new RemoteMachine(ssh, UBUNTU);
            await m.mkdir("srv/it's an app/data", { mode: '750' });
            writeFileSync(join(DIR, "srv/it's an app/data/kept"), 'x');
            await m.mkdir("srv/it's an app/data");
            expect([(statSync(join(DIR, "srv/it's an app/data")).mode & 0o777).toString(8), readdirSync(join(DIR, "srv/it's an app/data")), sudoLog()]).toEqual(['750', ['kept'], '']);
            expect(sent.map((x) => x.command)).toEqual([`mkdir -p -- ${word("srv/it's an app/data")} && chmod -- '750' ${word("srv/it's an app/data")}`, `mkdir -p -- ${word("srv/it's an app/data")}`]);
            const owned = scriptedSession();
            await new RemoteMachine(owned.ssh, UBUNTU).mkdir('/srv/app', { owner: 'deploy:deploy', mode: '755' });
            expect(owned.sent).toEqual([{ command: asRootOf(`mkdir -p -- '/srv/app' && chown -- 'deploy:deploy' '/srv/app' && chmod -- '755' '/srv/app'`), options: {} }]);
            writeFileSync(join(DIR, 'a-file'), '');
            await expect(m.mkdir('a-file/dir')).rejects.toBeInstanceOf(RemoteCommandError);
        });

        describe('upload and download', () => {
            const local = join(DIR, 'local');
            const mode = (file: string) => (statSync(join(DIR, file)).mode & 0o777).toString(8);
            const left = () => readdirSync(DIR).filter((f) => f.startsWith('.asap-vps-upload-'));
            beforeAll(() => {
                mkdirSync(join(local, 'site/conf.d'), { recursive: true });
                writeFileSync(join(local, 'app.conf'), 'a=1\n');
                writeFileSync(join(local, 'site/index.html'), '<p>hi</p>');
                writeFileSync(join(local, 'site/.env'), 'TOKEN=secret');
                writeFileSync(join(local, 'site/conf.d/b.conf'), 'b');
            });

            /** node-ssh's own client, its SFTP a stand-in that writes in DIR as sshd would in the login's home, its commands run there. */
            function sftpSession(o: { refuse?: RegExp } = {}) {
                const { ssh: shell, sent } = localSession();
                const ssh = new NodeSSH();
                const at = (path: string) => (path.startsWith('/') ? path : join(DIR, path));
                const answer = (done: (e: Error | null, v?: unknown) => void, work: () => unknown) => {
                    try {
                        const v = work();
                        done(null, v);
                    } catch (e) {
                        done(new Error((e as { code?: string }).code === 'ENOENT' ? 'No such file' : (e as Error).message));
                    }
                };
                const sftp = {
                    fastPut: (from: string, to: string, _o: unknown, done: (e: Error | null) => void) => answer(done, () => {
                        if (o.refuse?.test(to)) throw new Error('Permission denied');
                        copyFileSync(from, at(to));
                    }),
                    fastGet: (from: string, to: string, _o: unknown, done: (e: Error | null) => void) => answer(done, () => copyFileSync(at(from), to)),
                    stat: (path: string, done: (e: Error | null, v?: unknown) => void) => answer(done, () => statSync(at(path))),
                    mkdir: (path: string, done: (e: Error | null) => void) => answer(done, () => mkdirSync(at(path))),
                    end: () => undefined,
                };
                ssh.execCommand = shell.execCommand.bind(shell);
                ssh.requestSFTP = (async () => sftp) as unknown as NodeSSH['requestSFTP'];
                return { ssh, sent };
            }

            it('a file goes where it is told as the login, its directory made; download brings one back', async () => {
                const { ssh, sent } = sftpSession();
                const m = new RemoteMachine(ssh, UBUNTU);
                await m.upload(join(local, 'app.conf'), 'up/here/app.conf');
                await m.download('up/here/app.conf', join(DIR, 'back.conf'));
                expect([readFileSync(join(DIR, 'up/here/app.conf'), 'utf8'), readFileSync(join(DIR, 'back.conf'), 'utf8')]).toEqual(['a=1\n', 'a=1\n']);
                // Over SFTP alone: no command is run for it, and none as root where the login is root already.
                await new RemoteMachine(ssh, ROOT).upload(join(local, 'app.conf'), 'up/root.conf', { sudo: true });
                expect([existsSync(join(DIR, 'up/root.conf')), sent]).toEqual([true, []]);
            });

            it('a directory goes with all that is in it, what begins with a dot too; a file of it that cannot be copied is an error that names it', async () => {
                const m = new RemoteMachine(sftpSession().ssh, ROOT);
                await m.upload(join(local, 'site'), 'www');
                expect(['index.html', '.env', 'conf.d/b.conf'].map((f) => readFileSync(join(DIR, 'www', f), 'utf8'))).toEqual(['<p>hi</p>', 'TOKEN=secret', 'b']);
                await expect(new RemoteMachine(sftpSession({ refuse: /b\.conf$/ }).ssh, ROOT).upload(join(local, 'site'), 'www2'))
                    .rejects.toThrow(`root@203.0.113.7: 1 of the files of ${join(local, 'site')} were not copied: www2/conf.d/b.conf: Permission denied`);
                await expect(m.upload(join(local, 'nothing-here'), 'www3')).rejects.toThrow(/ENOENT/);
            });

            it('with a mode or as root it goes by way of a directory closed to others, which is gone after: the file is at no time open', async () => {
                const { ssh, sent } = sftpSession();
                await new RemoteMachine(ssh, UBUNTU).upload(join(local, 'app.conf'), 'etc/app/app.conf', { sudo: true, mode: '640' });
                expect([readFileSync(join(DIR, 'etc/app/app.conf'), 'utf8'), mode('etc/app/app.conf'), sudoLog(), left()]).toEqual(['a=1\n', '640', 'sudo -n\n', []]);
                const staging = /^mkdir -m 700 -- (\.asap-vps-upload-[0-9a-f]{16})$/.exec(sent[0].command)![1];
                expect(sent.slice(1).map((x) => x.command)).toEqual([
                    asRootOf(`mkdir -p -- 'etc/app' && umask 077 && : >> 'etc/app/app.conf' && chmod -- 600 'etc/app/app.conf' && cat -- '${staging}/it' > 'etc/app/app.conf' && chmod -- '640' 'etc/app/app.conf'`),
                    `rm -rf -- ${staging}`,
                ]);
            });

            it('a directory\'s mode is given to all of it, a directory\'s `x` by X', async () => {
                const m = new RemoteMachine(sftpSession().ssh, UBUNTU);
                await m.upload(join(local, 'site'), 'srv/www', { mode: 'u=rwX,go=rX' });
                expect(['srv/www', 'srv/www/conf.d', 'srv/www/.env', 'srv/www/conf.d/b.conf'].map(mode)).toEqual(['755', '755', '644', '644']);
                await m.upload(join(local, 'site'), 'srv/closed', { mode: 'u=rwX,go=' });
                expect(['srv/closed', 'srv/closed/conf.d', 'srv/closed/.env'].map(mode)).toEqual(['700', '700', '600']);
                expect(left()).toEqual([]);
            });

            it('one that cannot be given its owner is an error: what was put there stays closed, and nothing is left behind', async () => {
                const { ssh } = sftpSession();
                await expect(new RemoteMachine(ssh, UBUNTU).upload(join(local, 'app.conf'), 'owned.conf', { mode: '644', owner: 'no-such-user-of-this-machine' })).rejects.toBeInstanceOf(RemoteCommandError);
                expect([mode('owned.conf'), left()]).toEqual(['600', []]);
                await expect(new RemoteMachine(sftpSession({ refuse: /it$/ }).ssh, UBUNTU).upload(join(local, 'app.conf'), 'x.conf', { sudo: true })).rejects.toThrow('Permission denied');
                expect([existsSync(join(DIR, 'x.conf')), left()]).toEqual([false, []]);
            });
        });
    });

    describe('users: not only root logs in', () => {
        const KEY = testPublicKey("deploy's laptop");

        it('addUser sends the script that makes the user, on the input of a shell root runs: as it is for a root login, through sudo for any other', async () => {
            for (const [endpoint, command] of [[CONTAINER, 'sh -s'], [UBUNTU, asRootOf('sh -s')]] as const) {
                const { ssh, sent } = scriptedSession();
                await new RemoteMachine(ssh, endpoint).addUser('deploy', { publicKeys: [KEY], sudo: true, shell: '/bin/bash' });
                expect(sent).toEqual([{ command, options: { stdin: addUserScript('deploy', { publicKeys: [KEY], sudo: true, shell: '/bin/bash' }) } }]);
            }
            const bare = scriptedSession();
            await new RemoteMachine(bare.ssh, ROOT).addUser('svc');
            expect(bare.sent).toEqual([{ command: 'sh -s', options: { stdin: addUserScript('svc') } }]);
        });

        it('addUser refuses a name or a key that is not one before anything is sent, and throws what the machine said when it cannot make the user', async () => {
            const { ssh, sent } = scriptedSession();
            const m = new RemoteMachine(ssh, ROOT);
            await expect(m.addUser('Deploy; rm -rf /')).rejects.toThrow(/^bad user name "Deploy; rm -rf \/"/);
            await expect(m.addUser('deploy', { publicKeys: ['not a key'] })).rejects.toThrow(/^bad public key "not a key"/);
            expect(sent).toEqual([]);
            const failing = scriptedSession({ code: 1, stderr: 'asap-vps: this machine has neither useradd nor adduser' });
            await expect(new RemoteMachine(failing.ssh, ROOT).addUser('deploy')).rejects.toThrow(
                new Error('root@203.0.113.7: `sh -s` exited 1: asap-vps: this machine has neither useradd nor adduser'));
        });

        it('authorizeKeys adds keys to the login\'s own with no root at all, and to another user\'s as root', async () => {
            const own = scriptedSession();
            await new RemoteMachine(own.ssh, UBUNTU).authorizeKeys([KEY]);
            await new RemoteMachine(own.ssh, UBUNTU).authorizeKeys([KEY], 'ubuntu');
            await new RemoteMachine(own.ssh, UBUNTU).authorizeKeys([KEY], 'deploy');
            await new RemoteMachine(own.ssh, ROOT).authorizeKeys([KEY], 'deploy');
            expect(own.sent).toEqual([
                { command: 'sh -s', options: { stdin: authorizeKeysScript([KEY], 'ubuntu') } },
                { command: 'sh -s', options: { stdin: authorizeKeysScript([KEY], 'ubuntu') } },
                { command: asRootOf('sh -s'), options: { stdin: authorizeKeysScript([KEY], 'deploy') } },
                { command: 'sh -s', options: { stdin: authorizeKeysScript([KEY], 'deploy') } },
            ]);
            await expect(new RemoteMachine(own.ssh, ROOT).authorizeKeys(['nope'])).rejects.toThrow(/^bad public key "nope"/);
            expect(own.sent).toHaveLength(4);
        });

        it('as() logs in to the same machine as another user, on a session of its own: the first stays open', async () => {
            const far = fakeSSH();
            const first = scriptedSession();
            const root = new RemoteMachine(first.ssh, CONTAINER);
            const deploy = await root.as('deploy', { privateKey: 'DEPLOY-PRIVATE' });
            expect(far.dialed).toEqual([{ host: CONTAINER.host, port: CONTAINER.port, username: 'deploy', privateKey: 'DEPLOY-PRIVATE' }]);
            expect([deploy.login, root.login]).toEqual([`deploy@${CONTAINER.host}`, `root@${CONTAINER.host}`]);
            // The new user's root goes through its sudo; the first session is sent nothing, and stays open.
            await deploy.sudo('id -u');
            expect([far.sent, first.sent, first.mock.dispose.mock.calls.length]).toEqual([[asRootOf('id -u')], [], 0]);
        });

        it('as() holds the second session to the host key the first one was shown, unless it is given another; a first session that knows none takes what it is shown', async () => {
            let shown = FAKE_HOST_KEY;
            fakeSSH({ hostKey: () => shown });
            const root = await RemoteMachine.connect(CONTAINER, { privateKey: 'PRIVATE' });
            expect((await root.as('deploy', { privateKey: 'PRIVATE' })).hostKey).toEqual(root.hostKey);
            // The address answers with another key from now on: not the machine the first session is on, and nobody said that it has a new one.
            shown = testPublicKey('made anew').split(' ').slice(0, 2).join(' ');
            for (const hostKey of [undefined, root.hostKey]) {
                await expect(root.as('deploy', { privateKey: 'PRIVATE', hostKey })).rejects.toMatchObject({ name: 'HostKeyError', expected: root.hostKey.fingerprint, seen: { publicKey: shown } });
            }
            expect((await root.as('deploy', { privateKey: 'PRIVATE', hostKey: shown })).hostKey.publicKey).toBe(shown);
            expect((await new RemoteMachine(scriptedSession().ssh, CONTAINER).as('deploy', { privateKey: 'PRIVATE' })).hostKey.publicKey).toBe(shown);
        });
    });

    it('close ends the session, and only this one', async () => {
        const { ssh, mock } = scriptedSession();
        await new RemoteMachine(ssh, ROOT).close();
        expect(mock.dispose).toHaveBeenCalledTimes(1);
    });

    it('close ends what still runs on the session at once, also on a machine that is gone and never says that it let go', async () => {
        for (const gone of [false, true]) {
            const { machine, running, line, end } = await training();
            try {
                if (gone) line.goQuiet();
                const failed = running.catch((e) => e);
                await machine.close();
                expect([gone, (await failed).message, machine.ssh.isConnected()]).toEqual([gone, 'deploy@127.0.0.1: `train` had not ended when the session did', false]);
            } finally {
                await end();
            }
        }
    });
});
