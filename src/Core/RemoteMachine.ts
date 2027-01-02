// A machine behind SSH, whichever provider rented it: one way to get a
// session on any server (`RemoteMachine.connect(server, { privateKey })`, the
// server's `ssh` endpoint being where and as whom), and the same few things to
// do there: run a command as the login or as root, read and write files, make
// a user and give it keys, and log in as that user. A VM and a container, a
// root login and a sudoer's (Lambda's `ubuntu`), read alike. The session
// itself (`ssh`, node-ssh's) is there for what this has no word for.

import { randomBytes } from 'crypto';
import { stat } from 'fs/promises';
import type { NodeSSH } from 'node-ssh';
import { posix } from 'path';
import { RemoteCommandError } from '../errors';
import type { Server, SSHEndpoint, SSHHostKey, SSHRetryOptions } from '../types';
import { openSession } from './session';
import { addUserScript, authorizeKeysScript, checkLoginName, RemoteUser, shellQuote } from './utils';

/** What a login needs besides where to: the private key of a key the machine takes. */
export type RemoteLogin = {
    privateKey: string,
    /** Whom to log in as (default: the endpoint's own login, `server.ssh.username`: root, or ubuntu on Lambda). */
    username?: string,
    /**
     * The host key the machine must show: as `machine.hostKey` gave it in an
     * earlier session, or by its SHA256 fingerprint ('SHA256:...', as
     * `ssh-keygen -lf` prints it) or its public key line ('ssh-ed25519
     * AAAA...'). A machine that shows another is refused with a HostKeyError,
     * before any login and without another try. Without one, whoever answers at
     * the address is trusted with what is sent: read `machine.hostKey`, keep
     * it, and name it from then on.
     *
     * A machine keeps its host key through a restart, and through a stop and a
     * start where its disk is kept. A container whose disk a stop wipes
     * (`capabilities.power.disk` 'wiped', RunPod) makes a new one each time it
     * starts, and a new server has a new one.
     */
    hostKey?: SSHHostKey | string,
    /**
     * How often to try, and how long apart: a machine that has just come up
     * may not take logins yet. Default for a server (RemoteMachine.FIRST_LOGIN):
     * 36 tries, 5 s apart, three minutes in all, since a container may still be
     * installing its SSH server when it reads as running. For an endpoint given
     * as it is: 10 tries, 5 s apart.
     */
    retry?: SSHRetryOptions,
};

/** How a command is run. */
export type RunOptions = {
    /** The directory it runs in. */
    cwd?: string,
    /** Environment variables for it (names of letters, digits and underscores). */
    env?: Record<string, string>,
    /** What it reads on its standard input. */
    stdin?: string,
    /** false: a command that does not exit 0 is returned, not thrown (default true: it throws RemoteCommandError). */
    check?: boolean,
};

/** How a command ended, and what it wrote (trailing line breaks trimmed). */
export type RunResult = {
    stdout: string,
    stderr: string,
    /** Its exit status; null when a signal ended it, or the session dropped before it ended. */
    code: number | null,
};

/** How a file or a directory is made on the machine (writeFile, upload, mkdir). */
export type RemoteFileOptions = {
    /**
     * Its mode, as chmod takes it ('600', 'u=rw,go='). With one, it is closed
     * to everyone but its writer before anything goes in and gets its mode
     * after, so its contents are never open to others: a mode that adds to
     * what is there ('g+r') adds to that.
     */
    mode?: string,
    /** Its owner, as chown takes it ('deploy', 'deploy:www-data'): needs root. */
    owner?: string,
    /** Made as root (default: when `owner` is given, or the login is root). */
    sudo?: boolean,
};

/** What a machine runs, as its /etc/os-release says. */
export type RemoteOS = {
    /** 'ubuntu', 'debian', 'rocky', 'almalinux', 'fedora', 'alpine', ... */
    id: string,
    /** '24.04', '12', '9.5'; '' for a system that has none (a rolling release). */
    version: string,
    /** Whose packages and tools it has: Debian's (apt, ufw), Red Hat's (dnf or yum, firewalld), or neither. */
    family: 'debian' | 'rhel' | 'other',
};

/** A machine as `connect` returns it: one whose host key was seen. */
export type ConnectedMachine = RemoteMachine & { readonly hostKey: Readonly<SSHHostKey> };

/** Where a machine is: a server of any provider, or its address, with sshd's port (default 22) and the login (default root). */
export type RemoteTarget = Server<any> | (Pick<SSHEndpoint, 'host'> & Partial<SSHEndpoint>);

export class RemoteMachine {
    /**
     * How long a server's first login is tried for unless `retry` says: three
     * minutes. A VM's sshd comes up after its address does, and a container
     * that keys log in to starts its SSH server itself, installing OpenSSH
     * first where its image has none (seen live 2026-10-12: Vast instances
     * took their first login 14 s and 25 s after they read as running).
     */
    static readonly FIRST_LOGIN: Readonly<SSHRetryOptions> = Object.freeze({ maxRetries: 36, retryTimeout: 5000 });

    /** Where the session is, and whom it is logged in as. */
    readonly endpoint: Readonly<SSHEndpoint>;
    /**
     * The host key the machine showed when the session was opened, which it has
     * proven its own: what to keep, and to name as `hostKey` the next time, so
     * that no other machine passes for this one. Undefined for a session
     * someone else opened and did not say it of.
     */
    readonly hostKey?: Readonly<SSHHostKey>;
    private release?: Promise<RemoteOS>;

    /**
     * A session someone else opened, as a RemoteMachine: `ssh` is node-ssh's,
     * `endpoint` where it is and whom it is logged in as, `hostKey` the key the
     * machine showed, where that is known.
     */
    constructor(readonly ssh: NodeSSH, endpoint: SSHEndpoint, hostKey?: SSHHostKey) {
        this.endpoint = Object.freeze({ ...endpoint });
        if (hostKey) this.hostKey = Object.freeze({ ...hostKey });
    }

    /**
     * Logs in to a server of any provider (its `ssh` endpoint: it must run,
     * and have been created with a key this is the private half of), or to an
     * endpoint given as it is. As the endpoint's own login unless
     * `login.username` names another (a user made with addUser, or any login
     * the machine has). `login.hostKey` says which machine it must be: one that
     * shows another host key is sent nothing (HostKeyError).
     */
    static async connect(target: RemoteTarget, login: RemoteLogin): Promise<ConnectedMachine> {
        const at = 'host' in target ? target : target.ssh;
        if (!at) {
            const server = target as Server<any>;
            throw new Error(`${server.provider}: server ${server.id} reports no ssh endpoint: wait until it runs (waitUntilRunning), and create it with sshKeys`);
        }
        const to: SSHEndpoint = { host: at.host, port: at.port ?? 22, username: checkLoginName(login.username ?? at.username ?? 'root') };
        // A server may have come up this moment: its first login is given the time its SSH server takes to (FIRST_LOGIN).
        const retry = login.retry ?? ('host' in target ? { maxRetries: 10, retryTimeout: 5000 } : RemoteMachine.FIRST_LOGIN);
        const { ssh, hostKey } = await openSession(to, login.privateKey, retry, login.hostKey);
        return new RemoteMachine(ssh, to, hostKey) as ConnectedMachine;
    }

    /** Whom the session is logged in as. */
    get username(): string {
        return this.endpoint.username;
    }

    /** `<user>@<host>`, as errors name the session. */
    get login(): string {
        return `${this.endpoint.username}@${this.endpoint.host}`;
    }

    /** What it runs (its /etc/os-release), read the first time it is asked for. */
    os(): Promise<RemoteOS> {
        this.release ??= this.readFile('/etc/os-release').then(parseOSRelease).catch((e) => {
            // Asked for again, it is read again: the session may have dropped, not the file.
            this.release = undefined;
            throw e;
        });
        return this.release;
    }

    /**
     * Runs a shell command as the login, and returns what it wrote. One that
     * does not exit 0 throws RemoteCommandError (with its output), unless
     * `check` is false.
     */
    async run(command: string, o: RunOptions = {}): Promise<RunResult> {
        return this.exec(command, RemoteMachine.scripted(command, o), o);
    }

    /**
     * Runs a shell command as root: as it is where the login is root, through
     * passwordless sudo where it is not (a login that may not is refused by
     * sudo, which the error says).
     */
    async sudo(command: string, o: RunOptions = {}): Promise<RunResult> {
        const script = RemoteMachine.scripted(command, o);
        return this.exec(command, this.endpoint.username === 'root' ? script : rootCommand(script), o);
    }

    /** A text file's contents, read as the login (or as root with `sudo`). One that cannot be read throws. */
    async readFile(path: string, o: { sudo?: boolean } = {}): Promise<string> {
        const read = `cat -- ${shellQuote(path)}`;
        // As it is, to its last line break: nothing of the file is trimmed.
        return this.checked(read, await this.talk(o.sudo && this.endpoint.username !== 'root' ? rootCommand(read) : read), true).stdout;
    }

    /**
     * Writes a text file, replacing what is there (its directory must exist),
     * with a mode and an owner where given. The text goes over the session's
     * input, never into a command line: any text is written as it is. With a
     * mode, the text is at no time in a file open to others: the file is made
     * (or, one that is there, narrowed to) its writer's alone first, written,
     * and given its owner and its mode last; where either of those fails, it
     * stays closed.
     */
    async writeFile(path: string, content: string, o: RemoteFileOptions = {}): Promise<void> {
        const file = shellQuote(path);
        await this.make(fill(file, `cat > ${file}`, o), o, content);
    }

    /** Makes a directory, and those it is in, where they are not there yet; its mode and owner are the directory's own. */
    async mkdir(path: string, o: RemoteFileOptions = {}): Promise<void> {
        const dir = shellQuote(path);
        await this.make([`mkdir -p -- ${dir}`, ...own(dir, o)], o);
    }

    /**
     * Copies a local file, or a directory with all that is in it, to the
     * machine (over SFTP), making the directory it goes in where that is not
     * there and replacing the files that are. As the login unless `o` says
     * otherwise. With a mode, an owner or `sudo` it goes by way of a directory
     * of the login's, closed to others: what a directory holds gets its mode and
     * owner too (in a mode, `X` is the `x` a directory needs: 'u=rwX,go=rX').
     */
    async upload(localPath: string, remotePath: string, o: RemoteFileOptions = {}): Promise<void> {
        const directory = (await stat(localPath)).isDirectory();
        const asIs = o.mode === undefined && o.owner === undefined && (!o.sudo || this.endpoint.username === 'root');
        if (asIs) return this.send(localPath, remotePath, directory);
        const staging = `.asap-vps-upload-${randomBytes(8).toString('hex')}`;
        const [from, to] = [shellQuote(`${staging}/it`), shellQuote(remotePath)];
        await this.run(`mkdir -m 700 -- ${staging}${directory ? ` ${from}` : ''}`);
        try {
            await this.send(localPath, `${staging}/it`, directory);
            await this.make(directory
                ? [`mkdir -p -- ${to}`, ...fill(to, `cp -R -- ${from}/. ${to}`, o, { all: true })]
                : [`mkdir -p -- ${shellQuote(posix.dirname(remotePath))}`, ...fill(to, `cat -- ${from} > ${to}`, o)], o);
        } finally {
            await this.run(`rm -rf -- ${staging}`, { check: false }).catch(() => undefined);
        }
    }

    /** Copies a file of the machine to a local path, as the login (over SFTP). */
    async download(remotePath: string, localPath: string): Promise<void> {
        await this.ssh.getFile(localPath, remotePath);
    }

    /**
     * Makes a user (or brings one that exists to what is asked): the keys that
     * log in as it, and with `sudo` the right to run anything as root with no
     * password. Needs root (the login's, or its sudo). The same on every image
     * family, a VM or a container, and done again changes nothing: log in as
     * the user with `as(name, ...)`.
     */
    async addUser(name: string, o: RemoteUser = {}): Promise<void> {
        await this.sudo('sh -s', { stdin: addUserScript(name, o) });
    }

    /**
     * Adds keys (OpenSSH public key lines) to the ones that log in as `user`
     * (default: the login itself), each once. Another user's need root.
     */
    async authorizeKeys(publicKeys: string[], user: string = this.endpoint.username): Promise<void> {
        const script = authorizeKeysScript(publicKeys, user);
        await (user === this.endpoint.username ? this.run('sh -s', { stdin: script }) : this.sudo('sh -s', { stdin: script }));
    }

    /** A second session to the same machine as another user (one of its keys' private half), this one left open. The same machine is one that shows the same host key, unless `login` names another. */
    as(username: string, login: Omit<RemoteLogin, 'username'>): Promise<ConnectedMachine> {
        return RemoteMachine.connect(this.endpoint, { ...login, hostKey: login.hostKey ?? this.hostKey, username });
    }

    /** Ends the session, and with it what still runs on it: at once, also where the machine is gone and never says that it let go. */
    async close(): Promise<void> {
        // Ahead of node-ssh's own goodbye: ssh2 waits for the machine's answer to that, and lets nobody end the connection meanwhile.
        this.ssh.connection?.destroy();
        await this.ssh.dispose();
    }

    /**
     * `command` with its directory and environment, as one shell script: each
     * on a line of its own that ends the script if it fails, and the command
     * after them. Not `cd <dir> && <command>`: of a command that is several
     * (`a; b`, or lines), that skips only the first where the directory is not
     * there, and the rest runs in the login's home.
     */
    private static scripted(command: string, o: RunOptions): string {
        const env = Object.entries(o.env ?? {}).map(([k, v]) => {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`bad environment variable name ${JSON.stringify(k)}`);
            return `export ${k}=${shellQuote(String(v))}`;
        });
        return [...[...(o.cwd !== undefined ? [`cd -- ${shellQuote(o.cwd)}`] : []), ...env].map((line) => `${line} || exit`), command].join('\n');
    }

    /** Runs the commands that make a file or a directory, each only if the one before it did its work, as whom `o` says. */
    private async make(commands: string[], o: RemoteFileOptions, stdin?: string): Promise<void> {
        const command = commands.join(' && ');
        const asRoot = o.sudo ?? o.owner !== undefined;
        await this[asRoot ? 'sudo' : 'run'](command, stdin === undefined ? {} : { stdin });
    }

    /** Copies a file or a directory over SFTP, as the login; one file of a directory that cannot be copied is an error. */
    private async send(localPath: string, remotePath: string, directory: boolean): Promise<void> {
        if (!directory) return this.ssh.putFile(localPath, remotePath);
        const failed: string[] = [];
        await this.ssh.putDirectory(localPath, remotePath, {
            recursive: true,
            // Everything in it: node-ssh leaves out what begins with a dot unless told.
            validate: () => true,
            tick: (_local, remote, error) => void (error && failed.push(`${remote}: ${error.message}`)),
        });
        if (failed.length) throw new Error(`${this.login}: ${failed.length} of the files of ${localPath} were not copied: ${failed.slice(0, 3).join('; ')}`);
    }

    private async exec(command: string, script: string, o: RunOptions): Promise<RunResult> {
        const r = await this.talk(script, o.stdin);
        return this.checked(command, { ...r, stdout: r.stdout.trim(), stderr: r.stderr.trim() }, o.check !== false);
    }

    /**
     * Sends a script, and returns what it wrote as it is. node-ssh makes text
     * of each piece that arrives, and a letter whose bytes lie across two of
     * them is lost that way: so it is asked for the bytes (latin1: a character
     * each), and they are read as text here, where all of them are there.
     */
    private async talk(script: string, stdin?: string) {
        const r = await this.ssh.execCommand(script, { encoding: 'latin1', noTrim: true, ...(stdin !== undefined ? { stdin } : {}) });
        const text = (bytes: string) => Buffer.from(bytes, 'latin1').toString('utf8');
        return { ...r, stdout: text(r.stdout), stderr: text(r.stderr) };
    }

    /** What a command returned, or the error of one that did not exit 0. */
    private checked(command: string, r: { stdout: string, stderr: string, code: number | null, signal?: string | null }, check: boolean): RunResult {
        if (check && r.code !== 0) throw new RemoteCommandError(this.login, command, r);
        return { stdout: r.stdout, stderr: r.stderr, code: r.code };
    }
}

/** The commands that give what is at `path` (a shell word) its owner and mode; `all`: and everything in it. */
function own(path: string, o: RemoteFileOptions, all = false): string[] {
    // `--` before the mode and the owner: where every chmod and chown takes it (BSD's and busybox's as GNU's).
    const flags = all ? '-R --' : '--';
    return [
        ...(o.owner !== undefined ? [`chown ${flags} ${shellQuote(o.owner)} ${path}`] : []),
        ...(o.mode !== undefined ? [`chmod ${flags} ${shellQuote(o.mode)} ${path}`] : []),
    ];
}

/** The commands that fill the file (or, with `all`, the directory) at `path` by `command`, then give it its owner and mode: closed to others from before it is filled, where it has a mode. */
function fill(path: string, command: string, o: RemoteFileOptions, { all = false } = {}): string[] {
    return [
        // A new file is made 600 (the umask), one that is there is brought to it: before the text, not after.
        ...(o.mode === undefined ? [] : all ? ['umask 077', `chmod -- 700 ${path}`] : ['umask 077', `: >> ${path}`, `chmod -- 600 ${path}`]),
        command,
        ...own(path, o, all),
    ];
}

/** `script` as one command a login that is not root runs it as root with: through passwordless sudo, by bash where the machine has it, and by sh where it has none (an Alpine image). */
function rootCommand(script: string): string {
    return `sudo -n sh -c 'exec "$(command -v bash || command -v sh)" -c "$1"' asap-vps ${shellQuote(script)}`;
}

/** What an os-release file (os-release(5): shell assignments, a value quoted or not) says a machine runs. */
function parseOSRelease(text: string): RemoteOS {
    const fields = new Map(text.split('\n').flatMap((line) => {
        const m = /^([A-Z_]+)=(["']?)(.*)\2\s*$/.exec(line);
        return m ? [[m[1], m[3]] as const] : [];
    }));
    const id = fields.get('ID') ?? 'linux';
    const kin = [id, ...(fields.get('ID_LIKE') ?? '').split(' ')];
    const family = kin.some((k) => k === 'debian' || k === 'ubuntu') ? 'debian' : kin.some((k) => k === 'rhel' || k === 'fedora' || k === 'centos') ? 'rhel' : 'other';
    return { id, version: fields.get('VERSION_ID') ?? '', family };
}
