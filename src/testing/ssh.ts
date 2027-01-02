// The far end of an SSH session, for tests: a stand-in for the server that
// node-ssh talks to (fakeSSH), an SSH server in this process for what only a
// real handshake shows (sshServer), and a machine to set up that changes
// nothing (standInMachine). What the library does up to that edge is all its
// own: how it logs in, the commands it makes, how it reads what comes back.

import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { AddressInfo, connect, createServer, Socket } from 'net';
import { NodeSSH } from 'node-ssh';
import { tmpdir } from 'os';
import { join } from 'path';
import { Connection, Server, ServerConfig, utils } from 'ssh2';
import { RemoteMachine } from '../Core/RemoteMachine';

/** A login, as it was dialed. */
export type Dialed = { host: string, port: number, username: string, privateKey: string };
export type Answer = { stdout?: string, stderr?: string, code?: number | null, signal?: string | null };

/** What node-ssh is asked for besides the command. */
export type Asked = { stdin?: string, noTrim?: boolean, encoding?: BufferEncoding };

/** What a command wrote, as node-ssh returns it: read by the encoding it is asked for, and trimmed unless told not to. */
export function asNodeSSH<R extends { stdout: string, stderr: string }>(r: R, { encoding = 'utf8', noTrim }: Asked = {}): R {
    const read = (text: string) => {
        const s = Buffer.from(text, 'utf8').toString(encoding);
        return noTrim ? s : s.trim();
    };
    return { ...r, stdout: read(r.stdout), stderr: read(r.stderr) };
}

export type FakeSSH = {
    /** Every login tried, in order. */
    dialed: Dialed[],
    /** Every command sent, in order, whichever session it went over. */
    sent: string[],
    /** How many sessions were closed. */
    closed: number,
};

/** The host key a machine of fakeSSH's shows unless the test says: its public key line. */
export const FAKE_HOST_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPEPwpQvVjIMk2kYphXbAGhiiMOd3ezqSuAodiu1C6Eq';

/**
 * Answers every session the library opens, until jest.restoreAllMocks():
 * `hostKey` says which key the machine dialed shows (FAKE_HOST_KEY by
 * default), which the library may refuse, as node-ssh then says; `login` may
 * refuse one (by throwing), `answer` says what a command wrote and how it
 * ended (by default nothing, and 0).
 */
export function fakeSSH(o: { hostKey?(to: Dialed): string, login?(to: Dialed): void, answer?(command: string, to: Dialed): Answer | void } = {}): FakeSSH {
    const seen: FakeSSH = { dialed: [], sent: [], closed: 0 };
    const at = new WeakMap<NodeSSH, Dialed>();
    jest.spyOn(NodeSSH.prototype, 'connect').mockImplementation(async function (this: NodeSSH, c) {
        const to: Dialed = { host: c.host!, port: c.port!, username: c.username!, privateKey: c.privateKey as string };
        seen.dialed.push(to);
        const shown = Buffer.from((o.hostKey?.(to) ?? FAKE_HOST_KEY).split(' ')[1], 'base64');
        if ((c.hostVerifier as ((key: Buffer) => boolean) | undefined)?.(shown) === false) throw new Error('Host denied (verification failed)');
        o.login?.(to);
        at.set(this, to);
        return this;
    });
    jest.spyOn(NodeSSH.prototype, 'execCommand').mockImplementation(async function (this: NodeSSH, command: string, options?: object) {
        seen.sent.push(command);
        return asNodeSSH({ stdout: '', stderr: '', code: 0, signal: null, ...o.answer?.(command, at.get(this)!) }, options);
    });
    jest.spyOn(NodeSSH.prototype, 'dispose').mockImplementation(() => void seen.closed++);
    return seen;
}

export type SSHServer = {
    port: number,
    /** Every connection made to it, in order: whom it asked to log in as, each time it asked. */
    connections: string[][],
    close(): Promise<void>,
};

/**
 * An SSH server in this process, on 127.0.0.1, whose own keys are `hostKeys`
 * (private keys, as ssh-keygen writes them). It lets every login in, and runs
 * nothing: what is real is the handshake, where a client is shown a host key
 * and has yet to say who it is, and how what a command writes travels: each of
 * the pieces `writes` has for it arrives by itself. A command it has none for
 * is never answered.
 */
export async function sshServer(hostKeys: ServerConfig['hostKeys'], writes: (command: string) => Buffer[] | void = () => undefined): Promise<SSHServer> {
    const connections: string[][] = [];
    const open = new Set<Connection>();
    const server = new Server({ hostKeys }, (client) => {
        const logins: string[] = [];
        connections.push(logins);
        open.add(client);
        client.on('authentication', (ctx) => {
            logins.push(ctx.username);
            ctx.accept();
        });
        client.on('session', (accept) => accept().on('exec', (run, _refuse, { command }) => {
            const channel = run();
            const pieces = writes(command);
            if (!pieces) return;
            for (const piece of pieces) channel.write(piece);
            channel.exit(0);
            channel.end();
        }));
        // A client that leaves in the middle of a handshake is an error here, and is the point of the test.
        client.on('error', () => undefined).on('close', () => void open.delete(client));
    });
    await new Promise<void>((resolve) => void server.listen(0, '127.0.0.1', resolve));
    return {
        port: (server.address() as AddressInfo).port,
        connections,
        close: () => new Promise((resolve) => {
            server.close(() => resolve());
            for (const client of open) client.end();
        }),
    };
}

/**
 * A new Ed25519 host key for sshServer: its private half as ssh-keygen writes
 * it, and its public key line. ssh2 makes it, and before 2.0.0 leaves out the
 * zeros a public key begins with: one key in 256 comes out too short for ssh2
 * itself to read, and another is made in its place. (Ten like that in a row are
 * some other fault: sshServer then says what is wrong with the last.)
 */
export function ed25519HostKey(): { private: string, public: string } {
    let pair = utils.generateKeyPairSync('ed25519');
    for (let more = 9; more > 0 && utils.parseKey(pair.private) instanceof Error; more--) pair = utils.generateKeyPairSync('ed25519');
    return pair;
}

export type Line = { port: number, goQuiet(): void, close(): Promise<void> };

/**
 * A way to the server on `port` of this machine, on a port of its own, that
 * can go quiet, as the one to a machine that was switched off does: nothing
 * comes through any more, and nobody hears of it, or of who hangs up.
 */
export async function lineTo(port: number): Promise<Line> {
    let quiet = false;
    const ends = new Set<Socket>();
    const line = createServer({ allowHalfOpen: true }, (near) => {
        const far = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
        for (const [from, to] of [[near, far], [far, near]]) {
            ends.add(from);
            from.on('data', (d) => void (quiet || to.write(d))).on('end', () => void (quiet || to.end())).on('error', () => undefined).on('close', () => void (quiet || to.destroy()));
        }
    });
    await new Promise<void>((resolve) => void line.listen(0, '127.0.0.1', resolve));
    return {
        port: (line.address() as AddressInfo).port,
        goQuiet: () => void (quiet = true),
        close: () => new Promise((resolve) => {
            line.close(() => resolve());
            for (const end of ends) end.destroy();
        }),
    };
}

export type StandInMachine = {
    machine: RemoteMachine,
    /** Every stand-in called, in order, as whom: `root: ufw allow 22/tcp`. */
    calls(): string[],
    /** A file or a directory of the machine's, on this one: `at('/etc/ssl')`. */
    at(path: string): string,
    remove(): void,
};

export const UBUNTU_24_RELEASE = 'PRETTY_NAME="Ubuntu 24.04.3 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\nID_LIKE=debian\n';

/** The plain programs a script may use as they are: they change nothing but the files they are given. */
const PLAIN = ['sh', 'bash', 'awk', 'grep', 'sed', 'cut', 'tr', 'cat', 'cp', 'mkdir', 'rm', 'chmod', 'touch', 'dirname', 'basename', 'mktemp', 'tar', 'gzip', 'sha256sum'];

/**
 * A machine whose commands this one's shell runs for real, in a directory
 * that is all of its disk, with nothing on its PATH but the plain tools and
 * `tools`: stand-ins for the programs that change a system. Each is written
 * down when it is called, then does what the test says (lines of sh, `$@` its
 * arguments): a machine is set up, and nothing of this one's is touched.
 */
export function standInMachine(o: { username?: string, port?: number, release?: string, tools?: Record<string, string> } = {}): StandInMachine {
    const dir = mkdtempSync(join(tmpdir(), 'asap-vps-machine-'));
    const [bin, does, root, log] = ['bin', 'does', 'root', 'calls.log'].map((d) => join(dir, d));
    for (const d of [bin, does, join(root, 'etc'), join(root, 'home'), join(root, 'tmp'), join(root, 'usr/local')]) mkdirSync(d, { recursive: true });
    writeFileSync(log, '');
    writeFileSync(join(root, 'etc/os-release'), o.release ?? UBUNTU_24_RELEASE);
    // One program stands in for all of them (this machine checks each new one it is asked to run, which takes a moment): what it does is read by its name.
    const stub = join(dir, 'stand-in');
    writeFileSync(stub, '#!/bin/sh\nname=${0##*/}\n[ "$name" = sudo ] || echo "$WHO: $name $*" >> "$CALLS"\n. "$DOES/$name"\n');
    chmodSync(stub, 0o755);
    const tools: Record<string, string> = { sleep: '', sudo: '[ "$1" = -n ] && shift\nexport WHO=root\nexec "$@"', ...o.tools };
    for (const [name, body] of Object.entries(tools)) {
        writeFileSync(join(does, name), `${body}\n`);
        symlinkSync(stub, join(bin, name));
    }
    for (const name of PLAIN) {
        const real = ['/bin', '/usr/bin', '/sbin'].map((d) => join(d, name)).find((at) => existsSync(at));
        if (real && !(name in tools)) symlinkSync(real, join(bin, name));
    }
    const username = o.username ?? 'root';
    // The machine's own directories, wherever a command or a script names them.
    const here = (text: string) => text.replace(/(?<![\w./-])\/(etc|usr\/local)(?=[/\s'"]|$)/g, `${root}/$1`);
    const ssh = {
        execCommand: async (command: string, options: Asked = {}) => {
            const r = spawnSync('/bin/sh', ['-c', here(command)], {
                cwd: join(root, 'home'), encoding: 'utf8', input: here(options.stdin ?? ''),
                env: { PATH: bin, HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), DOES: does, CALLS: log, WHO: username, SSH_CONNECTION: `203.0.113.9 50022 10.0.0.2 ${o.port ?? 22}` },
            });
            return asNodeSSH({ stdout: r.stdout, stderr: r.stderr, code: r.status, signal: r.signal }, options);
        },
        dispose: () => undefined,
    } as unknown as NodeSSH;
    return {
        machine: new RemoteMachine(ssh, { host: '198.51.100.7', port: 22, username }),
        calls: () => readFileSync(log, 'utf8').split(root).join('').split('\n').filter(Boolean),
        at: (path) => join(root, path),
        remove: () => rmSync(dir, { recursive: true, force: true }),
    };
}
