// How a VM mounts its volumes (CreateServerOptions.mounts) where its platform
// only attaches them: one first-boot script for every platform and kind of
// volume, a block device, an NFS share or a virtiofs filesystem, each at the
// path its mount asks for, at once and, by a line of /etc/fstab, at every boot.

import { shellQuote } from './container';

/** A volume as the machine mounts it. */
export type VolumeMountSource = {
    /**
     * What it is mounted from: a block device (`/dev/...`, waited for, as it may
     * come up after the machine does; a `*` in it stands for what the library
     * does not know of its name), an NFS export (`host:/path`), a virtiofs tag.
     */
    source: string,
    path: string,
    /** As mount takes it: 'nfs', 'virtiofs'; 'auto' for what a block device holds. */
    type: string,
    /** As /etc/fstab takes them. */
    options: string,
    /** Give it an ext4 filesystem first where it holds nothing at all: a volume the library made, and nobody has used. */
    format?: boolean,
};

/** The script (bash, as root, from cloud-init) that mounts them; undefined when there is nothing to mount. */
export function mountScript(mounts: readonly VolumeMountSource[]): string | undefined {
    if (!mounts.length) return undefined;
    return [
        '#!/bin/bash',
        '# asap-vps: mounts the server\'s volumes (CreateServerOptions.mounts), now and at every boot.',
        'mount_volume() { # <source> <path> <type> <options> [format]',
        '  source=$1',
        '  case $source in /dev/*)',
        // Unquoted, so that a pattern is the device it matches; a source has no space.
        '    for i in $(seq 1 60); do source=$(ls -d $1 2>/dev/null | head -n 1); [ -n "$source" ] && break; sleep 2; done',
        '    [ -n "$source" ] || { echo "asap-vps: no volume came up at $1" >&2; return 1; }',
        // blkid exits 2 where it finds nothing on the device: only then is there nothing to lose.
        '    if [ "${5:-}" = format ]; then blkid -p "$source" >/dev/null 2>&1; [ $? -eq 2 ] && mkfs.ext4 -q "$source"; fi',
        '  esac',
        '  mkdir -p "$2"',
        '  grep -qsF " $2 " /etc/fstab || echo "$source $2 $3 $4 0 0" >> /etc/fstab',
        '  for i in $(seq 1 30); do findmnt -n "$2" >/dev/null && return 0; mount "$2" && return 0; sleep 5; done',
        '  echo "asap-vps: $source was not mounted at $2" >&2',
        '  return 1',
        '}',
        ...(mounts.some((m) => m.type === 'nfs') ? [
            'export DEBIAN_FRONTEND=noninteractive',
            // A fresh machine's own apt run holds the lock for minutes: waited out.
            'apt_get() { for i in $(seq 1 60); do apt-get -o DPkg::Lock::Timeout=60 "$@" && return 0; sleep 10; done; return 1; }',
            'command -v mount.nfs >/dev/null 2>&1 || { apt_get update -y; apt_get install -y nfs-common; }',
        ] : []),
        ...mounts.map((m) => `mount_volume ${[m.source, m.path, m.type, m.options, ...(m.format ? ['format'] : [])].map(shellQuote).join(' ')}`),
        '',
    ].join('\n');
}
