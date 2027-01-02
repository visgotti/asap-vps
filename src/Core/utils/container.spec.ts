// The first-boot script that runs a container on a VM, read as text and run
// for real: bash, with stand-ins for docker, apt-get and systemctl (and
// nvidia-smi and nvidia-ctk) on a PATH that holds nothing else, so what each
// was called with is exactly what a machine would run.

import { execFileSync, spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ContainerSpec } from '../../types';
import {
    cloudInitParts, CONTAINER_KEEP_ALIVE, containerBootScript, launchOf, parsePort, resolveContainer, shellQuote, tagsEnv, tagsOfEnv, userDataScript, VM_CONTAINER_ENV_FILE,
    VM_CONTAINER_NAME,
} from './container';

const ENV_DIR = VM_CONTAINER_ENV_FILE.replace(/\/[^/]+$/, '');
/** Where systemd reads what is added to Docker's unit. */
const DOCKER_UNIT_DIR = '/etc/systemd/system/docker.service.d';

type Machine = {
    /** Docker is installed already (else apt-get "installs" it). */
    docker?: boolean,
    /** An NVIDIA driver (nvidia-smi), and the container toolkit (nvidia-ctk). */
    nvidia?: 'driver' | 'driver+toolkit',
    /** The docker subcommand that fails (exit 1). */
    failing?: string,
};

/**
 * Runs `script` on a stand-in machine: each command it calls, one line each
 * (`docker [run] [-d] ...`, a login's stdin as `stdin [...]`), the env file it
 * wrote (with its mode), what it added to Docker's unit, and its exit status
 * and stderr.
 */
function runOn(script: string, m: Machine = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'asap-vps-boot-'));
    try {
        const bin = join(dir, 'bin');
        const log = join(dir, 'calls.log');
        mkdirSync(bin);
        writeFileSync(log, '');
        // The tools the script uses that are not bash builtins, from this machine; nothing else is on the PATH.
        for (const tool of ['cat', 'cp', 'seq', 'mkdir', 'sleep', 'ls']) {
            symlinkSync(execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim(), join(bin, tool));
        }
        const stub = (name: string, body = '') => {
            writeFileSync(join(bin, name), `#!/bin/bash\n{ printf '%s' ${name}; for a in "$@"; do printf ' [%s]' "$a"; done; echo; } >> ${shellQuote(log)}\n${body}\n`);
            chmodSync(join(bin, name), 0o755);
        };
        const docker = `if [ "$1" = login ]; then printf 'stdin [%s]\\n' "$(cat)" >> ${shellQuote(log)}; fi\n`
            + `if [ "$1" = ${shellQuote(m.failing ?? 'none')} ]; then echo "docker $1 failed" >&2; exit 1; fi`;
        if (m.docker !== false) stub('docker', docker);
        // Installing docker.io puts docker on the PATH.
        writeFileSync(join(dir, 'docker.stub'), '');
        stub('apt-get', `case " $* " in *" docker.io "*) cp ${shellQuote(join(dir, 'docker.stub'))} ${shellQuote(join(bin, 'docker'))};; esac`);
        if (m.docker === false) {
            writeFileSync(join(dir, 'docker.stub'), `#!/bin/bash\n{ printf '%s' docker; for a in "$@"; do printf ' [%s]' "$a"; done; echo; } >> ${shellQuote(log)}\n${docker}\n`);
            chmodSync(join(dir, 'docker.stub'), 0o755);
        }
        stub('systemctl');
        // As systemd-escape names the mount unit of each path: no leading slash, a dash as \x2d, a slash as a dash.
        writeFileSync(join(bin, 'systemd-escape'), `#!/bin/bash\nshift 2\nout=()\nfor p in "$@"; do p=\${p#/}; p=\${p//-/\\\\x2d}; out+=("\${p//\\//-}.mount"); done\necho "\${out[*]}"\n`);
        chmodSync(join(bin, 'systemd-escape'), 0o755);
        if (m.nvidia) stub('nvidia-smi');
        if (m.nvidia === 'driver+toolkit') stub('nvidia-ctk');
        const envDir = join(dir, 'etc-asap-vps');
        const path = join(dir, 'boot.sh');
        const unitDir = join(dir, 'docker.service.d');
        writeFileSync(path, script.split(ENV_DIR).join(envDir).split(DOCKER_UNIT_DIR).join(unitDir));
        let status = 0;
        let stderr = '';
        try {
            execFileSync('/bin/bash', [path], { env: { PATH: bin }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) {
            status = (e as { status: number }).status;
            stderr = String((e as { stderr: string }).stderr);
        }
        const envFile = join(envDir, VM_CONTAINER_ENV_FILE.slice(ENV_DIR.length + 1));
        let env: { text: string, mode: number } | undefined;
        try {
            env = { text: readFileSync(envFile, 'utf8'), mode: statSync(envFile).mode & 0o777 };
        } catch {
            env = undefined;
        }
        const unit = existsSync(unitDir) ? readdirSync(unitDir).map((f) => [f, readFileSync(join(unitDir, f), 'utf8')]) : [];
        return { calls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean), env, envFile, unit, status, stderr };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

/** How an entrypoint that names no program is refused. */
const NOTHING_LEFT = new Error('container.entrypoint [] is no entrypoint at all, which leaves container.command to run: pass one');
const NO_PROGRAM = new Error('container.entrypoint: the first word of what runs is the program, and it is empty (no entrypoint at all is [])');

describe('resolveContainer: a container as it runs', () => {
    it('an image named by the library\'s enums is its registry reference, kept up when it is given no command', () => {
        expect(CONTAINER_KEEP_ALIVE).toEqual(['sleep', 'infinity']);
        expect(resolveContainer({ image: 'ubuntu24' })).toEqual({ image: 'ubuntu:24.04', command: ['sleep', 'infinity'] });
        expect(resolveContainer({ image: { os: 'ubuntu22', cuda: '12.8' }, command: [], env: { A: 'b' } }))
            .toEqual({ image: 'nvidia/cuda:12.8.2-base-ubuntu22.04', command: ['sleep', 'infinity'], env: { A: 'b' }, minCudaVersion: '12.8' });
        // The CUDA version asked for is the least its host must run, unless another is said.
        expect(resolveContainer({ image: { os: 'ubuntu24', cuda: '13.0' }, minCudaVersion: '12.8' }).minCudaVersion).toBe('12.8');
        expect(resolveContainer({ image: 'ubuntu24', minCudaVersion: '12.8' }).minCudaVersion).toBe('12.8');
        // The command is its own each time: nothing a caller changes reaches the next container.
        expect(resolveContainer({ image: 'ubuntu24' }).command).not.toBe(resolveContainer({ image: 'ubuntu24' }).command);
        expect(Object.isFrozen(CONTAINER_KEEP_ALIVE)).toBe(true);
    });

    it('its own command is kept; an image of the caller\'s own is as it is, command or none', () => {
        expect(resolveContainer({ image: { os: 'ubuntu24' }, command: ['nvidia-smi'], ports: ['80/tcp'] })).toEqual({ image: 'ubuntu:24.04', command: ['nvidia-smi'], ports: ['80/tcp'] });
        const own = { image: 'ghcr.io/acme/app:1' };
        expect(resolveContainer(own)).toBe(own);
        // Resolved once, it is as it is: its reference is no name of the library's.
        const once = resolveContainer({ image: 'ubuntu24', command: ['true'] });
        expect(resolveContainer(once)).toBe(once);
    });

    it('an entrypoint of its own says what runs, so nothing keeps it up; with none of any kind and no command, an image named by the library\'s enums still is', () => {
        expect(resolveContainer({ image: 'ubuntu24', entrypoint: ['python3', '-m', 'http.server'] })).toEqual({ image: 'ubuntu:24.04', entrypoint: ['python3', '-m', 'http.server'] });
        expect(resolveContainer({ image: 'ubuntu24', entrypoint: [] })).toEqual({ image: 'ubuntu:24.04', entrypoint: [], command: ['sleep', 'infinity'] });
        const own = { image: 'ghcr.io/acme/app:1', entrypoint: [], command: ['serve'] };
        expect(resolveContainer(own)).toBe(own);
        // One that leaves nothing to run is no container that runs.
        expect(() => resolveContainer({ image: 'ghcr.io/acme/app:1', entrypoint: [] })).toThrow(NOTHING_LEFT);
        expect(() => resolveContainer({ image: 'ubuntu24', entrypoint: [''] })).toThrow(NO_PROGRAM);
    });
});

describe('launchOf: what a container starts with, as Docker and the platforms take it', () => {
    it('with no entrypoint named the image\'s own is kept, and given the command where there is one', () => {
        expect(launchOf({ command: ['serve', '--port', '8000'] })).toEqual({ args: ['serve', '--port', '8000'] });
        expect([launchOf({}), launchOf({ command: [] })]).toEqual([{ args: [] }, { args: [] }]);
    });

    it('one that is named takes its place, given the command; [] is none at all, so the command\'s first word is the program', () => {
        expect(launchOf({ entrypoint: ['python', '-u'], command: ['serve.py'] })).toEqual({ entrypoint: ['python', '-u'], args: ['serve.py'] });
        expect(launchOf({ entrypoint: ['/start.sh'] })).toEqual({ entrypoint: ['/start.sh'], args: [] });
        expect(launchOf({ entrypoint: [], command: ['serve', '--port', '8000'] })).toEqual({ entrypoint: ['serve'], args: ['--port', '8000'] });
    });

    it('one that names no program is refused, and says what it lacks', () => {
        for (const command of [undefined, []]) expect(() => launchOf({ entrypoint: [], command })).toThrow(NOTHING_LEFT);
        for (const c of [{ entrypoint: [''] }, { entrypoint: ['', 'serve'], command: ['--port'] }, { entrypoint: [], command: ['', 'x'] }]) expect(() => launchOf(c)).toThrow(NO_PROGRAM);
    });
});

describe('parsePort: a port as `ports` writes one', () => {
    it('is its number and protocol, tcp when none is named, in either case', () => {
        expect(['8000/tcp', '53/udp', '8888/http', '8000', ' 22/TCP ', '1', '65535/Udp'].map(parsePort)).toEqual([
            { port: 8000, protocol: 'tcp' }, { port: 53, protocol: 'udp' }, { port: 8888, protocol: 'http' }, { port: 8000, protocol: 'tcp' }, { port: 22, protocol: 'tcp' },
            { port: 1, protocol: 'tcp' }, { port: 65535, protocol: 'udp' },
        ]);
    });

    it('anything else is refused, and a port outside 1-65535', () => {
        for (const bad of ['80:8080', '80/sctp', 'http', '', '0', '65536', '0/tcp', '70000/tcp', '-1', '8000/', '80/tcp/udp', '8e3']) {
            expect(() => parsePort(bad)).toThrow(new Error(`bad port "${bad}": use <port>/<tcp|udp|http>, the port from 1 to 65535`));
        }
    });
});

describe('shellQuote: one word of a POSIX shell command', () => {
    it.each([
        ['plain', `'plain'`],
        ['two words', `'two words'`],
        [`it's`, `'it'\\''s'`],
        ['$HOME `id` "x"', `'$HOME \`id\` "x"'`],
        ['', `''`],
    ])('%j -> %s', (s, quoted) => {
        expect(shellQuote(s)).toBe(quoted);
    });

    it('reaches a command as the very same word', () => {
        for (const s of [`it's`, '$HOME `id` "x" \\ ;|&', '  spaced  ', '']) {
            expect(execFileSync('/bin/sh', ['-c', `printf '%s' ${shellQuote(s)}`], { encoding: 'utf8' })).toBe(s);
        }
    });
});

describe('containerBootScript: a container on a VM, run at the first boot', () => {
    const spec: ContainerSpec = {
        image: 'ghcr.io/acme/app:1',
        env: { MODE: 'serve', QUOTED: `it's "x" $HOME`, EMPTY: '' },
        command: ['sh', '-c', `echo "it's $MODE"`],
        ports: ['8000/tcp', '9000/udp', '7860/http', '22'],
    };

    it('runs the image as the container asap-vps, restarted with the machine: its command, ports and env, each value one word', () => {
        const r = runOn(containerBootScript(spec, { gpu: false }));
        expect(r.status).toBe(0);
        expect(r.calls).toEqual([
            'systemctl [enable] [--now] [docker]',
            'docker [pull] [ghcr.io/acme/app:1]',
            `docker [rm] [-f] [${VM_CONTAINER_NAME}]`,
            `docker [run] [-d] [--name] [asap-vps] [--restart] [unless-stopped] [--env-file] [${r.envFile}] `
            + '[-p] [8000:8000/tcp] [-p] [9000:9000/udp] [-p] [7860:7860/tcp] [-p] [22:22/tcp] '
            + `[ghcr.io/acme/app:1] [sh] [-c] [echo "it's $MODE"]`,
        ]);
        // Docker reads an env file as it is: no quotes, no expansion.
        expect(r.env).toEqual({ text: `MODE=serve\nQUOTED=it's "x" $HOME\nEMPTY=\n`, mode: 0o600 });
    });

    it('an entrypoint of its own takes the place of the image\'s: docker is given its program by --entrypoint, and the rest of it before the command', () => {
        /** What docker is given after the env file, as it is called. */
        const given = (c: Partial<ContainerSpec>, gpu = false) => {
            const r = runOn(containerBootScript({ image: 'ghcr.io/acme/app:1', ...c }, { gpu }), gpu ? { nvidia: 'driver+toolkit' } : {});
            expect(r.status).toBe(0);
            return r.calls.at(-1)!.split(`[--env-file] [${r.envFile}] `)[1];
        };
        expect(given({ entrypoint: ['/bin/sh', '-c'], command: [`echo "it's $MODE"`] })).toBe(`[--entrypoint] [/bin/sh] [ghcr.io/acme/app:1] [-c] [echo "it's $MODE"]`);
        expect(given({ entrypoint: ['/opt/my app/start'], ports: ['80'] })).toBe('[-p] [80:80/tcp] [--entrypoint] [/opt/my app/start] [ghcr.io/acme/app:1]');
        expect(given({ entrypoint: ['nvidia-smi'], command: ['-L'] }, true)).toBe('[--entrypoint] [nvidia-smi] [--gpus] [all] [ghcr.io/acme/app:1] [-L]');
        // None at all: the command is the whole command line.
        expect(given({ entrypoint: [], command: ['serve', '--port', '8000'] })).toBe('[--entrypoint] [serve] [ghcr.io/acme/app:1] [--port] [8000]');
        expect(given({ image: 'ubuntu24', entrypoint: [] })).toBe('[--entrypoint] [sleep] [ubuntu:24.04] [infinity]');
        expect(() => containerBootScript({ image: 'ghcr.io/acme/app:1', entrypoint: [] }, { gpu: false })).toThrow(NOTHING_LEFT);
    });

    it('logs in with the password on stdin only, pulls, and logs out again', () => {
        const auth = { username: 'nologin', password: `s3cret 'pass' $X`, server: 'rg.fr-par.scw.cloud' };
        const r = runOn(containerBootScript({ image: 'rg.fr-par.scw.cloud/ns/app:1', registryAuth: auth }, { gpu: false }));
        expect(r.status).toBe(0);
        expect(r.calls.slice(1, 5)).toEqual([
            'docker [login] [-u] [nologin] [--password-stdin] [rg.fr-par.scw.cloud]',
            `stdin [s3cret 'pass' $X]`,
            'docker [pull] [rg.fr-par.scw.cloud/ns/app:1]',
            'docker [logout] [rg.fr-par.scw.cloud]',
        ]);
        // No command line holds it.
        expect(r.calls.filter((c) => !c.startsWith('stdin')).join('\n')).not.toContain('s3cret');
    });

    it('an image named by the library\'s enums is pulled and run as the registry reference it stands for', () => {
        const byName = containerBootScript({ image: { os: 'ubuntu24', cuda: '12.8' }, command: ['nvidia-smi'] }, { gpu: true });
        expect(byName).toBe(containerBootScript({ image: 'nvidia/cuda:12.8.2-base-ubuntu24.04', command: ['nvidia-smi'] }, { gpu: true }));
        expect(byName).toContain("docker pull 'nvidia/cuda:12.8.2-base-ubuntu24.04'\n");
        expect(byName).toMatch(/ \$GPUS 'nvidia\/cuda:12\.8\.2-base-ubuntu24\.04' 'nvidia-smi'\n$/);
        // Given no command, it is kept up: a bare Ubuntu's own command, a shell, would exit at once.
        expect(containerBootScript({ image: 'ubuntu24' }, { gpu: false })).toMatch(/ \$GPUS 'ubuntu:24\.04' 'sleep' 'infinity'\n$/);
        expect(containerBootScript({ image: 'ubuntu:24.04' }, { gpu: false })).toMatch(/ \$GPUS 'ubuntu:24\.04'\n$/);
        // Docker Hub's, whatever the login: the registry logged in to is the one the reference names.
        expect(containerBootScript({ image: { os: 'ubuntu22' }, registryAuth: { username: 'u', password: 'p' } }, { gpu: false })).toContain(" --password-stdin 'docker.io'\ndocker pull 'ubuntu:22.04'\n");
    });

    it('logs in to the image\'s registry when the login names none', () => {
        const r = runOn(containerBootScript({ image: 'acme/private:2', registryAuth: { username: 'bot', password: 'p' } }, { gpu: false }));
        expect(r.calls[1]).toBe('docker [login] [-u] [bot] [--password-stdin] [docker.io]');
        expect(r.calls[4]).toBe('docker [logout] [docker.io]');
    });

    it('installs Docker where the image has none, and writes an empty env file for an image without env', () => {
        const r = runOn(containerBootScript({ image: 'busybox' }, { gpu: false }), { docker: false });
        expect(r.status).toBe(0);
        expect(r.calls.slice(0, 3)).toEqual([
            'apt-get [-o] [DPkg::Lock::Timeout=60] [update] [-y]',
            'apt-get [-o] [DPkg::Lock::Timeout=60] [install] [-y] [docker.io]',
            'systemctl [enable] [--now] [docker]',
        ]);
        expect(r.calls.at(-1)).toMatch(/^docker \[run\] .* \[busybox\]$/);
        expect(r.env).toEqual({ text: '', mode: 0o600 });
    });

    it('a GPU machine passes its GPUs through, with the toolkit configured for Docker; installed first where missing', () => {
        const withToolkit = runOn(containerBootScript({ image: 'nvidia/cuda:12.8.1-base-ubuntu24.04', command: ['nvidia-smi'] }, { gpu: true }), { nvidia: 'driver+toolkit' });
        expect(withToolkit.status).toBe(0);
        expect(withToolkit.calls).toContain('nvidia-ctk [runtime] [configure] [--runtime=docker]');
        expect(withToolkit.calls).toContain('systemctl [restart] [docker]');
        expect(withToolkit.calls.at(-1)).toMatch(/\[--gpus\] \[all\] \[nvidia\/cuda:12\.8\.1-base-ubuntu24\.04\] \[nvidia-smi\]$/);
        // The toolkit's install writes to the system's apt sources, so it is read here, not run.
        const script = containerBootScript({ image: 'nvidia/cuda:12.8.1-base-ubuntu24.04' }, { gpu: true });
        expect(script).toMatch(/if ! command -v nvidia-ctk[^\n]*\n[^]*apt_get install -y nvidia-container-toolkit\n {2}fi/);
        expect(script).toContain('https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list');
    });

    it('a GPU machine without a driver, or a CPU one, passes none', () => {
        const noDriver = runOn(containerBootScript({ image: 'busybox' }, { gpu: true }));
        expect(noDriver.calls.at(-1)).not.toContain('--gpus');
        expect(noDriver.calls.join('\n')).not.toContain('nvidia');
        expect(containerBootScript({ image: 'busybox' }, { gpu: false })).not.toContain('nvidia');
    });

    it('gives the container the server\'s volumes where the server has them, and Docker starts after they are mounted at every boot', () => {
        const r = runOn(containerBootScript({ image: 'busybox' }, { gpu: false, paths: ['/srv/models-v2', '/data'] }));
        expect(r.status).toBe(0);
        expect(r.calls).toEqual([
            'systemctl [enable] [--now] [docker]', 'systemctl [daemon-reload]', 'docker [pull] [busybox]', 'docker [rm] [-f] [asap-vps]',
            `docker [run] [-d] [--name] [asap-vps] [--restart] [unless-stopped] [--env-file] [${r.envFile}] `
            + '[--mount] [type=bind,source=/srv/models-v2,target=/srv/models-v2] [--mount] [type=bind,source=/data,target=/data] [busybox]',
        ]);
        expect(r.unit).toEqual([['asap-vps-mounts.conf', '[Unit]\nAfter=srv-models\\x2dv2.mount data.mount\n']]);
        // With none to give, Docker's unit is left as it is.
        expect(runOn(containerBootScript({ image: 'busybox' }, { gpu: false, paths: [] })).unit).toEqual([]);
    });

    it('stops at the first failure: a pull that fails runs nothing', () => {
        const r = runOn(containerBootScript({ image: 'busybox' }, { gpu: false }), { failing: 'pull' });
        expect(r.status).not.toBe(0);
        expect(r.stderr).toContain('docker pull failed');
        expect(r.calls.some((c) => c.startsWith('docker [run]'))).toBe(false);
    });

    it('refuses an env name a shell or Docker cannot take, a value with a line break, and a port it cannot publish', () => {
        expect(() => containerBootScript({ image: 'x', env: { 'BAD-NAME': '1' } }, { gpu: false })).toThrow(/bad env name "BAD-NAME"/);
        expect(() => containerBootScript({ image: 'x', env: { '1ST': '1' } }, { gpu: false })).toThrow(/bad env name/);
        expect(() => containerBootScript({ image: 'x', env: { A: 'one\nASAP_VPS_ENV\nB=2' } }, { gpu: false })).toThrow(/line break/);
        expect(() => containerBootScript({ image: 'x', env: { A: 'one\r' } }, { gpu: false })).toThrow(/line break/);
        for (const port of ['80:8080', 'http', '8000/sctp', '']) {
            expect(() => containerBootScript({ image: 'x', ports: [port] }, { gpu: false })).toThrow(/bad port/);
        }
    });

    it('is a bash script cloud-init runs as it is', () => {
        const script = containerBootScript(spec, { gpu: true });
        expect(script.startsWith('#!/bin/bash\n')).toBe(true);
        expect(() => execFileSync('/bin/bash', ['-n'], { input: script })).not.toThrow();
    });
});

describe('userDataScript: a server\'s userData in a container, which has no cloud-init', () => {
    const LIB = '/var/lib/asap-vps';
    let root: string;
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'asap-vps-userdata-'));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));
    /** Starts a container of the disk `root` as the library does: the script, then its command, by the image's sh. */
    const start = (userData: string, hostname: string | undefined = 'c0ffee') => {
        const script = `${userDataScript(userData).split(LIB).join(join(root, 'lib'))}exec "$@"`;
        const env: Record<string, string> = { PATH: process.env.PATH!, OUT: join(root, 'out'), ...(hostname ? { HOSTNAME: hostname } : {}) };
        const r = spawnSync('/bin/sh', ['-c', script, 'asap-vps', 'echo', 'command ran'], { env, encoding: 'utf8' });
        return { status: r.status, stdout: r.stdout, stderr: r.stderr, out: existsSync(join(root, 'out')) ? readFileSync(join(root, 'out'), 'utf8') : '' };
    };

    it('runs it before the command, by what its #! line names, or by sh', () => {
        // Bash's own words, which sh need not have.
        expect(start('#!/bin/bash\na=(one two); echo "${a[1]} $0" | sed "s#.*/##" >> "$OUT"')).toEqual({ status: 0, stdout: 'command ran\n', stderr: '', out: 'user-data\n' });
        expect(start('#!/usr/bin/env python3\nimport os\nopen(os.environ["OUT"], "a").write("python\\n")', 'other').out).toBe('user-data\npython\n');
        expect(start('echo "it\'s $HOSTNAME" >> "$OUT"', 'third').out).toBe('user-data\npython\nit\'s third\n');
    });

    it('runs it once on a disk, as cloud-init does: a container started again does not, one made of an image of it does', () => {
        const script = '#!/bin/sh\necho ran >> "$OUT"';
        expect([start(script).out, start(script).out, start(script, 'another').out, start(script, 'another').out]).toEqual(['ran\n', 'ran\n', 'ran\nran\n', 'ran\nran\n']);
        // It is kept for root alone, as it was given.
        const kept = join(root, 'lib', 'c0ffee');
        expect([statSync(kept).mode & 0o777, statSync(join(kept, 'user-data')).mode & 0o777, readFileSync(join(kept, 'user-data'), 'utf8')]).toEqual([0o700, 0o700, `${script}\n`]);
    });

    it('one that fails is said so in the log, and the command runs all the same', () => {
        expect(start('#!/bin/sh\necho half >> "$OUT"\nexit 7')).toEqual({ status: 0, stdout: 'command ran\n', stderr: 'asap-vps: the server\'s userData failed (exit 7)\n', out: 'half\n' });
        // Not tried again on that disk: what it left half done is there.
        expect(start('#!/bin/sh\necho half >> "$OUT"\nexit 7')).toEqual({ status: 0, stdout: 'command ran\n', stderr: '', out: 'half\n' });
    });

    it('a container that is told no host name runs it all the same, and once', () => {
        // By the name its shell has for the host (bash's own HOSTNAME), or none.
        expect([start('echo ran >> "$OUT"', '').out, start('echo ran >> "$OUT"', '').out]).toEqual(['ran\n', 'ran\n']);
        expect(readdirSync(join(root, 'lib'))).toHaveLength(1);
    });
});

describe('tagsEnv and tagsOfEnv: a server\'s tags in a container\'s environment', () => {
    it('come back as they were given, whatever is in them, from a value with no space, comma or quote of its own', () => {
        const tags = ['prod', 'team:infra', 'a b', 'x,y', `it's "100%"`, 'naïve/ü'];
        const env = tagsEnv(tags);
        expect(env).toEqual({ ASAP_VPS_TAGS: `prod,team%3Ainfra,a%20b,x%2Cy,it%27s%20%22100%25%22,na%C3%AFve%2F%C3%BC` });
        expect(tagsOfEnv(env)).toEqual(tags);
    });

    it('none is no variable, and no variable is none; one set by hand is read as it is', () => {
        expect([tagsEnv(undefined), tagsEnv([])]).toEqual([{}, {}]);
        expect([undefined, null, {}, { ASAP_VPS_TAGS: '' }, { ASAP_VPS_TAGS: 5 }].map((env) => tagsOfEnv(env))).toEqual([[], [], [], [], []]);
        expect(tagsOfEnv({ ASAP_VPS_TAGS: '100%,web' })).toEqual(['100%', 'web']);
    });
});

describe('cloudInitParts: the caller\'s user data beside a script of the library\'s, as one cloud-init document', () => {
    const script = containerBootScript({ image: 'busybox' }, { gpu: false });
    /** The caller's, then the library's. */
    const both = (userData: string) => cloudInitParts([userData, script])!;

    /** The parts of a multipart document: each part's headers and body. */
    const parts = (doc: string) => {
        const boundary = /boundary="([^"]+)"/.exec(doc)![1];
        expect(doc.trimEnd().endsWith(`--${boundary}--`)).toBe(true);
        return doc.split(`--${boundary}`).slice(1, -1).map((p) => {
            const [head, ...body] = p.replace(/^\n/, '').split('\n\n');
            return { type: /Content-Type: ([^;\n]+)/.exec(head)![1], body: body.join('\n\n').replace(/\n$/, '') };
        });
    };

    it('the caller\'s script first, then the container\'s, each a shell script', () => {
        const doc = both('#!/bin/bash\necho mine\n');
        expect(doc).toMatch(/^Content-Type: multipart\/mixed; boundary="[^"]+"\nMIME-Version: 1\.0\n\n/);
        expect(parts(doc)).toEqual([
            { type: 'text/x-shellscript', body: '#!/bin/bash\necho mine\n' },
            { type: 'text/x-shellscript', body: script },
        ]);
    });

    it('a cloud-config stays a cloud-config, leading space or not', () => {
        expect(parts(both('#cloud-config\npackages: [htop]\n'))[0].type).toBe('text/cloud-config');
        expect(parts(both('\n  #cloud-config\nruncmd: []\n'))[0].type).toBe('text/cloud-config');
    });

    /** The leaf parts of a MIME document, nested multiparts walked as cloud-init walks them: each one's type and body. */
    const leaves = (doc: string): Array<{ type: string, body: string }> => {
        const [head, ...rest] = doc.split('\n\n');
        const body = rest.join('\n\n');
        const type = /^content-type:\s*([^;\n]+)/im.exec(head)![1].trim();
        const boundary = /boundary="([^"]+)"/i.exec(head)?.[1];
        if (!type.startsWith('multipart/') || !boundary) return [{ type, body }];
        const pieces: string[][] = [];
        let open = false;
        for (const line of body.split('\n')) {
            if (line === `--${boundary}--`) open = false;
            else if (line === `--${boundary}`) open = !!pieces.push([]);
            else if (open) pieces[pieces.length - 1].push(line);
        }
        return pieces.flatMap((lines) => leaves(lines.join('\n')));
    };

    it('each part is typed as cloud-init types it, by how it begins: an archive is not a cloud-config, a boothook not a script', () => {
        const formats: Array<[string, string]> = [
            ['#!/bin/sh\necho hi', 'text/x-shellscript'],
            ['#cloud-config\nruncmd: []', 'text/cloud-config'],
            ['#cloud-config-archive\n- type: text/cloud-config\n  content: "runcmd: []"', 'text/cloud-config-archive'],
            ['#cloud-config-jsonp\n[{"op": "add", "path": "/runcmd", "value": []}]', 'text/cloud-config-jsonp'],
            ['#cloud-boothook\n#!/bin/sh\necho early', 'text/cloud-boothook'],
            ['#include\nhttps://example.com/user-data', 'text/x-include-url'],
            ['#include-once\nhttps://example.com/once', 'text/x-include-once-url'],
            ['#part-handler\ndef list_types(): return []', 'text/part-handler'],
            ['## template: jinja\n#cloud-config\nruncmd: []', 'text/jinja2'],
            ['  #CLOUD-CONFIG\nruncmd: []', 'text/cloud-config'],
            // Anything else runs as a script, as it did.
            ['echo no shebang', 'text/x-shellscript'],
        ];
        for (const [body, type] of formats) expect([body, leaves(both(body))[0]]).toEqual([body, { type, body }]);
    });

    it('a MIME document of the caller\'s goes in whole, nested: its parts keep their own types, and the container\'s script follows', () => {
        const theirs = [
            'Content-Type: multipart/mixed; boundary="===============123=="', 'MIME-Version: 1.0', '',
            '--===============123==', 'Content-Type: text/cloud-config; charset="us-ascii"', 'MIME-Version: 1.0', '', '#cloud-config\npackages: [htop]',
            '--===============123==', 'Content-Type: text/x-shellscript-per-boot; charset="us-ascii"', 'MIME-Version: 1.0', '', '#!/bin/sh\necho every boot',
            '--===============123==--', '',
        ].join('\n');
        const expected = [
            { type: 'text/cloud-config', body: '#cloud-config\npackages: [htop]' },
            { type: 'text/x-shellscript-per-boot', body: '#!/bin/sh\necho every boot' },
            { type: 'text/x-shellscript', body: script },
        ];
        expect(leaves(both(theirs))).toEqual(expected);
        // As a mailbox writes it too (a "From " line first).
        expect(leaves(both(`From nobody Wed Oct  7 2026\n${theirs}`))).toEqual(expected);
    });

    it('its boundary is one no part contains: a document of its own nests in another', () => {
        const inner = cloudInitParts(['#cloud-config\nruncmd: []', '#!/bin/sh\necho a'])!;
        const outer = cloudInitParts([inner, '#!/bin/sh\necho b'])!;
        const boundary = (doc: string) => /boundary="([^"]+)"/.exec(doc)![1];
        expect(boundary(outer)).not.toBe(boundary(inner));
        expect(leaves(outer)).toEqual([
            { type: 'text/cloud-config', body: '#cloud-config\nruncmd: []' },
            { type: 'text/x-shellscript', body: '#!/bin/sh\necho a' },
            { type: 'text/x-shellscript', body: '#!/bin/sh\necho b' },
        ]);
    });
});

describe('cloudInitParts: several parts, run by cloud-init in order', () => {
    it('none is undefined; one is itself; more are one multipart document, each part typed', () => {
        expect(cloudInitParts([])).toBeUndefined();
        expect(cloudInitParts([undefined, ''])).toBeUndefined();
        expect(cloudInitParts([undefined, '#!/bin/bash\necho one\n'])).toBe('#!/bin/bash\necho one\n');
        const doc = cloudInitParts(['#cloud-config\nruncmd: []\n', undefined, '#!/bin/bash\necho two\n', '#!/bin/bash\necho three\n'])!;
        expect(doc).toMatch(/^Content-Type: multipart\/mixed; boundary="==asap-vps-container=="/);
        expect([...doc.matchAll(/Content-Type: (text\/[a-z-]+);/g)].map((m) => m[1])).toEqual(['text/cloud-config', 'text/x-shellscript', 'text/x-shellscript']);
        expect(doc.indexOf('echo two')).toBeLessThan(doc.indexOf('echo three'));
    });

    it('a part is a MIME document only when it begins with its headers: a script that prints one is a script', () => {
        const script = '#!/bin/sh\necho "Content-Type: text/plain"\n';
        expect(cloudInitParts([script, '#!/bin/sh\necho b'])).toBe([
            'Content-Type: multipart/mixed; boundary="==asap-vps-container=="', 'MIME-Version: 1.0', '',
            '--==asap-vps-container==', 'Content-Type: text/x-shellscript; charset="utf-8"', 'MIME-Version: 1.0', '', script,
            '--==asap-vps-container==', 'Content-Type: text/x-shellscript; charset="utf-8"', 'MIME-Version: 1.0', '', '#!/bin/sh\necho b',
            '--==asap-vps-container==--', '',
        ].join('\n'));
    });

    it('a MIME document goes in without the "From " line a mailbox puts first: its headers begin the part', () => {
        const theirs = 'Content-Type: multipart/mixed; boundary="b1"\nMIME-Version: 1.0\n\n--b1\nContent-Type: text/cloud-config\n\n#cloud-config\nruncmd: []\n--b1--\n';
        expect(cloudInitParts([`From nobody Wed Oct  7 2026\n${theirs}`, '#!/bin/sh\necho b'])).toBe([
            'Content-Type: multipart/mixed; boundary="==asap-vps-container=="', 'MIME-Version: 1.0', '',
            '--==asap-vps-container==', theirs.replace(/\n+$/, ''),
            '--==asap-vps-container==', 'Content-Type: text/x-shellscript; charset="utf-8"', 'MIME-Version: 1.0', '', '#!/bin/sh\necho b',
            '--==asap-vps-container==--', '',
        ].join('\n'));
    });

    it('its boundary is the first of ==asap-vps-container==, then -2, -3, ... that no part contains', () => {
        const boundary = (doc: string) => /boundary="([^"]+)"/.exec(doc)![1];
        const one = cloudInitParts(['#!/bin/sh\necho a', '#!/bin/sh\necho b'])!;
        const two = cloudInitParts([one, '#!/bin/sh\necho c'])!;
        const three = cloudInitParts([two, '#!/bin/sh\necho d'])!;
        expect([boundary(one), boundary(two), boundary(three)]).toEqual(['==asap-vps-container==', '==asap-vps-container-2==', '==asap-vps-container-3==']);
    });
});
