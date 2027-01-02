// A container on a VM: what CreateServerOptions.container becomes where the
// platform rents VMs (DigitalOcean, Scaleway, Lambda): a script cloud-init
// runs once, at the first boot, as root. It installs Docker where the image
// has none (and, on a machine with an NVIDIA GPU, the NVIDIA container toolkit
// where it is missing), logs in to the image's registry, and runs the image as
// the container `asap-vps` (restarted with the machine), with its environment
// from a root-only env file, its ports published on the host's, the server's
// volumes at the paths they are mounted at, and the GPUs passed through. The
// caller's own user data still runs: both go to cloud-init as one multipart document.

import type { ContainerSpec, PortProtocol, ResolvedContainer } from '../../types';
import { containerImageOf, imageSpecOf } from './images';
import { registryOf } from './registry';

/** The container's name on the VM: `docker logs asap-vps`. */
export const VM_CONTAINER_NAME = 'asap-vps';
/** Where its environment is written (root only). */
export const VM_CONTAINER_ENV_FILE = '/etc/asap-vps/container.env';

/** `s` as one word of a POSIX shell command: single-quoted, a single quote spelled out. */
export function shellQuote(s: string): string {
    return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * What a container named by the library's enums runs when it is given nothing
 * to run: it stays up, as a VM does (the command of Docker Hub's `ubuntu`
 * and `nvidia/cuda`, a shell, exits at once with no terminal).
 */
export const CONTAINER_KEEP_ALIVE: readonly string[] = Object.freeze(['sleep', 'infinity']);

/**
 * What a container starts with, as Docker and every platform that runs images
 * take it: an `entrypoint` of its own, in place of the image's, and the `args`
 * it is given; where it names none, no `entrypoint`, and the image's is kept.
 * With one, nothing of the image's start is left: Docker clears the image's
 * default command (CMD) along with its entrypoint, so the two together are the
 * whole command line. An entrypoint of `[]` is none at all, which no platform
 * is told in the same way (Docker takes an empty string for it, RunPod takes an
 * empty list for the image's own): the command's first word is the program
 * then, and so the entrypoint. One that leaves no program to run is refused.
 */
export function launchOf({ entrypoint, command = [] }: Pick<ContainerSpec, 'entrypoint' | 'command'>): { entrypoint?: string[], args: string[] } {
    if (!entrypoint) return { args: command };
    const line = [...entrypoint, ...command];
    if (!line.length) throw new Error('container.entrypoint [] is no entrypoint at all, which leaves container.command to run: pass one');
    if (!line[0]) throw new Error('container.entrypoint: the first word of what runs is the program, and it is empty (no entrypoint at all is [])');
    const own = entrypoint.length || 1;
    return { entrypoint: line.slice(0, own), args: line.slice(own) };
}

/**
 * A container as it runs: its image as a registry reference (one named by
 * the library's enums is Docker Hub's image for it: containerImageOf), and,
 * for such an image, the command that keeps it up where it is given nothing to
 * run (CONTAINER_KEEP_ALIVE) and the CUDA version it was asked for by as the
 * one its host must run (NVIDIA's CUDA image does not start on an older
 * driver). One whose image is the caller's own is as it is. One whose
 * entrypoint names no program is refused (launchOf).
 */
export function resolveContainer(c: ContainerSpec): ResolvedContainer {
    const spec = imageSpecOf(c.image);
    const minCudaVersion = c.minCudaVersion ?? spec?.cuda;
    const resolved = !spec ? c as ResolvedContainer : {
        ...c, image: containerImageOf(spec), ...(c.entrypoint?.length || c.command?.length ? {} : { command: [...CONTAINER_KEEP_ALIVE] }), ...(minCudaVersion !== undefined ? { minCudaVersion } : {}),
    };
    launchOf(resolved);
    return resolved;
}

/**
 * The shell that runs a server's userData in a container, which has no
 * cloud-init to: as root, by what its `#!` line names (sh where it has none),
 * and once, as cloud-init does. What it did is on the container's own disk, and
 * so is the mark that it ran: a disk that a stop wipes has neither, and a new
 * container from an image of this one is another (its HOSTNAME). A script
 * that fails is said so in the log, and the container starts all the same.
 */
export function userDataScript(userData: string): string {
    return [
        '# asap-vps: the server\'s userData (CreateServerOptions.userData), run once.',
        'asap_vps_user_data() (',
        '    set -u',
        '    dir=/var/lib/asap-vps/$1',
        '    [ ! -e "$dir" ] || exit 0',
        // For root alone before the script, which may hold a secret, is in it.
        '    mkdir -p "$dir" && chmod 700 "$dir" || exit 1',
        `    printf '%s\\n' ${shellQuote(userData)} > "$dir/user-data" || exit 1`,
        '    chmod 700 "$dir/user-data" || exit 1',
        userData.startsWith('#!') ? '    "$dir/user-data"' : '    sh "$dir/user-data"',
        ')',
        'asap_vps_user_data "${HOSTNAME:-server}" || echo "asap-vps: the server\'s userData failed (exit $?)" >&2',
        '',
    ].join('\n');
}

/** Where a container's tags are kept on a platform that has no tags of its own: an environment variable of it. */
export const CONTAINER_TAGS_ENV = 'ASAP_VPS_TAGS';

/** Tags as CONTAINER_TAGS_ENV holds them: each URI-encoded (no space, comma or quote is left), comma-separated. */
export function tagsEnv(tags: readonly string[] | undefined): Record<string, string> {
    return tags?.length ? { [CONTAINER_TAGS_ENV]: tags.map((t) => encodeURIComponent(t).replace(/'/g, '%27')).join(',') } : {};
}

/** tagsEnv's tags, read back from a container's environment; [] where it has none of the library's. */
export function tagsOfEnv(env: Readonly<Record<string, unknown>> | null | undefined): string[] {
    const value = env?.[CONTAINER_TAGS_ENV];
    if (typeof value !== 'string' || !value) return [];
    return value.split(',').map((t) => {
        try {
            return decodeURIComponent(t);
        } catch {
            // Set by hand: as it is.
            return t;
        }
    });
}

/**
 * A port as `ports` writes one, read: '8000/tcp', '53/udp', '8888/http', in
 * either case; a bare '8000' is tcp. Throws for anything else, and for a
 * port outside 1-65535, the same on every provider.
 */
export function parsePort(port: string): { port: number, protocol: PortProtocol } {
    const m = /^(\d{1,5})(?:\/(tcp|udp|http))?$/i.exec(String(port).trim());
    const n = m ? Number(m[1]) : 0;
    if (!m || n < 1 || n > 65535) throw new Error(`bad port "${port}": use <port>/<tcp|udp|http>, the port from 1 to 65535`);
    return { port: n, protocol: (m[2]?.toLowerCase() ?? 'tcp') as PortProtocol };
}

/** A port as Docker publishes it: '8000/tcp' -> '8000:8000/tcp' (udp kept; http, a container platform's word, is tcp). */
function publish(port: string): string {
    const p = parsePort(port);
    return `${p.port}:${p.port}/${p.protocol === 'udp' ? 'udp' : 'tcp'}`;
}

/**
 * The first-boot script that runs a container on a VM (bash, as root), `gpu`
 * passing its NVIDIA GPUs through, and each of `paths` (where the server's
 * volumes are mounted) the container's too, so that it sees them where it would
 * as the server itself; Docker starts after them at every boot, or it would
 * give the container the empty directory under one. An image named by the library's enums is
 * the registry reference it stands for, kept up when it is given nothing to run
 * (resolveContainer). Env values are written to a root-only file, one per
 * line (so a value cannot hold a line break); a registry login goes to
 * `docker login --password-stdin` and is then removed from the machine's
 * Docker config. The login also rides in the server's user data, which the
 * account and the server itself can read: give a token that can only pull.
 */
export function containerBootScript(container: ContainerSpec, o: { gpu: boolean, paths?: readonly string[] }): string {
    const c = resolveContainer(container);
    for (const [k, v] of Object.entries(c.env ?? {})) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`bad env name "${k}"`);
        if (/[\r\n]/.test(v)) throw new Error(`env ${k}: a value cannot hold a line break`);
    }
    const env = Object.entries(c.env ?? {}).map(([k, v]) => `${k}=${v}`).join('\n');
    const { image } = c;
    const login = c.registryAuth ? { host: registryOf(c.registryAuth, image), ...c.registryAuth } : undefined;
    const paths = o.paths ?? [];
    // Docker's --entrypoint is one word, the program: the rest of an entrypoint goes before what it is given.
    const { entrypoint: [program, ...first] = [], args } = launchOf(c);
    const run = ['docker', 'run', '-d', '--name', VM_CONTAINER_NAME, '--restart', 'unless-stopped', '--env-file', VM_CONTAINER_ENV_FILE,
        ...(c.ports ?? []).flatMap((p) => ['-p', publish(p)]), ...paths.flatMap((p) => ['--mount', `type=bind,source=${p},target=${p}`]),
        ...(program ? ['--entrypoint', program] : [])].map(shellQuote).join(' ');
    const tail = [image, ...first, ...args].map(shellQuote).join(' ');
    return [
        '#!/bin/bash',
        '# asap-vps: the server\'s container (CreateServerOptions.container), run once at the first boot.',
        'set -euo pipefail',
        'export DEBIAN_FRONTEND=noninteractive',
        // A fresh machine's own apt run (unattended-upgrades) can hold the lock for minutes: wait it out.
        'apt_get() { for i in $(seq 1 60); do apt-get -o DPkg::Lock::Timeout=60 "$@" && return 0; sleep 10; done; return 1; }',
        'if ! command -v docker >/dev/null 2>&1; then',
        '  apt_get update -y',
        '  apt_get install -y docker.io',
        'fi',
        'systemctl enable --now docker',
        ...(paths.length ? [
            'mkdir -p /etc/systemd/system/docker.service.d',
            `printf '[Unit]\\nAfter=%s\\n' "$(systemd-escape -p --suffix=mount ${paths.map(shellQuote).join(' ')})" > /etc/systemd/system/docker.service.d/asap-vps-mounts.conf`,
            'systemctl daemon-reload',
        ] : []),
        'GPUS=""',
        ...(o.gpu ? [
            'if command -v nvidia-smi >/dev/null 2>&1; then',
            '  if ! command -v nvidia-ctk >/dev/null 2>&1; then',
            '    apt_get install -y curl gpg',
            '    curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | gpg --dearmor --yes -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg',
            "    curl -fsSL https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' > /etc/apt/sources.list.d/nvidia-container-toolkit.list",
            '    apt_get update -y',
            '    apt_get install -y nvidia-container-toolkit',
            '  fi',
            '  nvidia-ctk runtime configure --runtime=docker && systemctl restart docker',
            '  GPUS="--gpus all"',
            'fi',
        ] : []),
        `mkdir -p ${shellQuote(VM_CONTAINER_ENV_FILE.replace(/\/[^/]+$/, ''))} && umask 077`,
        `cat > ${shellQuote(VM_CONTAINER_ENV_FILE)} <<'ASAP_VPS_ENV'`,
        ...(env ? [env] : []),
        'ASAP_VPS_ENV',
        ...(login ? [
            `printf '%s' ${shellQuote(login.password)} | docker login -u ${shellQuote(login.username)} --password-stdin ${shellQuote(login.host)}`,
            `docker pull ${shellQuote(image)}`,
            `docker logout ${shellQuote(login.host)} || true`,
        ] : [`docker pull ${shellQuote(image)}`]),
        `docker rm -f ${VM_CONTAINER_NAME} >/dev/null 2>&1 || true`,
        `${run} $GPUS ${tail}`,
        '',
    ].join('\n');
}

/**
 * cloud-init's user-data formats by how a part begins, as cloud-init itself
 * tells them apart (its INCLUSION_TYPES_MAP: case and leading space ignored,
 * the longest prefix first, so a `#cloud-config-archive` is not taken for a
 * `#cloud-config`): https://cloudinit.readthedocs.io/en/latest/explanation/format.html
 */
const CLOUD_INIT_TYPES: ReadonlyArray<readonly [string, string]> = [
    ['#cloud-config-archive', 'text/cloud-config-archive'],
    ['#cloud-config-jsonp', 'text/cloud-config-jsonp'],
    ['## template: jinja', 'text/jinja2'],
    ['#cloud-boothook', 'text/cloud-boothook'],
    ['#part-handler', 'text/part-handler'],
    ['#include-once', 'text/x-include-once-url'],
    ['#cloud-config', 'text/cloud-config'],
    ['#include', 'text/x-include-url'],
    ['#!', 'text/x-shellscript'],
];

/** A part's MIME type: its cloud-init format's, a shell script's for anything else. */
function cloudInitType(part: string): string {
    const head = part.trimStart().toLowerCase();
    return CLOUD_INIT_TYPES.find(([prefix]) => head.startsWith(prefix))?.[1] ?? 'text/x-shellscript';
}

/** Whether user data is a MIME document already (what `cloud-init devel make-mime` writes): it begins with its headers. */
const isMime = (part: string) => /^(From [^\n]*\n)?(content-type|mime-version):/i.test(part.trimStart());

/**
 * User data made of several parts, run by cloud-init in this order: one
 * multipart document, or the part itself when there is one; undefined when
 * there is none. Each part is typed as cloud-init types it (a shell script, a
 * cloud-config, a cloud-config archive, a boothook, an include, ...). A part
 * that is a MIME document already goes in whole, as a nested multipart with
 * its own headers and parts: cloud-init walks into it.
 */
export function cloudInitParts(parts: Array<string | undefined>): string | undefined {
    const bodies = parts.filter((p): p is string => !!p);
    if (bodies.length <= 1) return bodies[0];
    // A boundary no part contains (a nested document may be one of ours).
    let boundary = '==asap-vps-container==';
    for (let n = 2; bodies.some((b) => b.includes(boundary)); n++) boundary = `==asap-vps-container-${n}==`;
    const part = (body: string) => (isMime(body)
        ? [`--${boundary}`, body.trimStart().replace(/^From [^\n]*\n/, '').replace(/\n*$/, '')].join('\n')
        : [`--${boundary}`, `Content-Type: ${cloudInitType(body)}; charset="utf-8"`, 'MIME-Version: 1.0', '', body].join('\n'));
    return [`Content-Type: multipart/mixed; boundary="${boundary}"`, 'MIME-Version: 1.0', '', ...bodies.map(part), `--${boundary}--`, ''].join('\n');
}
