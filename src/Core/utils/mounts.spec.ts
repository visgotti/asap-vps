// The script that mounts a VM's volumes, run for real: bash, on a stand-in
// machine whose devices, /etc/fstab and mounts are files of a directory of its
// own, with stand-ins for the commands that touch a real one (mount, findmnt,
// blkid, mkfs.ext4, apt-get), so what is formatted, written and mounted is what
// a machine would do.

import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { shellQuote } from './container';
import { mountScript, VolumeMountSource } from './mounts';

const boxes: string[] = [];
afterEach(() => {
    for (const b of boxes.splice(0)) rmSync(b, { recursive: true, force: true });
});

/** A machine: `devices` by their path, each with what blkid says of it (0: it holds something; 2: nothing; another: it cannot tell). */
function machine(o: { devices?: Record<string, number>, nfs?: boolean, mountFailures?: number, deviceAfter?: number } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'asap-vps-mounts-'));
    boxes.push(dir);
    const bin = join(dir, 'bin');
    const [log, fstab, mounted] = ['calls', 'fstab', 'mounted'].map((f) => join(dir, f));
    mkdirSync(bin);
    for (const f of [log, fstab, mounted]) writeFileSync(f, '');
    for (const tool of ['seq', 'ls', 'head', 'mkdir', 'grep', 'cat', 'wc', 'touch', 'dirname']) {
        symlinkSync(spawnSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim(), join(bin, tool));
    }
    const stub = (name: string, body: string) => {
        writeFileSync(join(bin, name), `#!/bin/bash\n{ printf '%s' ${name}; for a in "$@"; do printf ' %s' "$a"; done; echo; } >> ${shellQuote(log)}\n${body}\n`);
        chmodSync(join(bin, name), 0o755);
    };
    const at = (path: string) => join(dir, path);
    const plug = Object.entries(o.devices ?? {}).map(([path, blkid]) => `mkdir -p "$(dirname ${shellQuote(at(path))})"; echo ${blkid} > ${shellQuote(at(path))}`).join('\n');
    // The devices are there from the start, or come up after so many waits.
    if (o.deviceAfter === undefined) spawnSync('/bin/sh', ['-c', plug]);
    stub('sleep', `[ "$(grep -c ^sleep ${shellQuote(log)})" -eq ${o.deviceAfter ?? -1} ] && { ${plug || ':'}\n}\nexit 0`);
    stub('blkid', 'exit "$(cat "$2")"');
    stub('mkfs.ext4', 'echo 0 > "$2"');
    stub('findmnt', `grep -qxF "$2" ${shellQuote(mounted)}`);
    // mount <path>: what /etc/fstab says of it.
    stub('mount', [
        `[ "$(grep -c ^mount ${shellQuote(log)})" -gt ${o.mountFailures ?? 0} ] || exit 32`,
        `grep -qF " $1 " ${shellQuote(fstab)} || exit 32`,
        `echo "$1" >> ${shellQuote(mounted)}`,
    ].join('\n'));
    stub('apt-get', ':');
    if (o.nfs) stub('mount.nfs', ':');
    return {
        run(mounts: VolumeMountSource[]) {
            const script = mountScript(mounts)!
                .replace(/\/dev\/(?!null)/g, `${dir}/dev/`)
                .split('/etc/fstab').join(fstab)
                // Where the machine would make the mount points.
                .replace('mkdir -p "$2"', `mkdir -p "${dir}/root$2"`);
            const r = spawnSync('/bin/bash', ['-c', script], { env: { PATH: bin }, encoding: 'utf8' });
            const read = (f: string) => readFileSync(f, 'utf8').split(`${dir}/dev/`).join('/dev/').trim().split('\n').filter(Boolean);
            return { status: r.status, stderr: r.stderr.split(`${dir}/dev/`).join('/dev/'), calls: read(log), fstab: read(fstab), mounted: read(mounted), made: (path: string) => existsSync(join(dir, 'root', path)) };
        },
        /** What `calls` is counted from again. */
        forget: () => writeFileSync(log, ''),
    };
}

const DISK = '/dev/disk/by-id/scsi-0DO_Volume_models';
const disk = (o: Partial<VolumeMountSource> = {}): VolumeMountSource => ({ source: DISK, path: '/mnt/models', type: 'auto', options: 'defaults,nofail', ...o });
const share: VolumeMountSource = { source: '10.10.0.5:/2559851/abc', path: '/data', type: 'nfs', options: '_netdev,nofail,vers=4.1' };

describe('mountScript', () => {
    it('is none where there is nothing to mount; else a bash script cloud-init runs as it is', () => {
        expect(mountScript([])).toBeUndefined();
        const script = mountScript([disk({ format: true }), share])!;
        expect(script.startsWith('#!/bin/bash\n')).toBe(true);
        expect(spawnSync('/bin/bash', ['-n'], { input: script }).status).toBe(0);
    });

    it('mounts each volume at its path, now and, by a line of /etc/fstab, at every boot', () => {
        const m = machine({ devices: { [DISK]: 0 }, nfs: true });
        const r = m.run([disk(), share, { source: 'a1b2-uuid', path: '/srv/shared', type: 'virtiofs', options: 'defaults,nofail' }]);
        expect([r.status, r.stderr]).toEqual([0, '']);
        expect(r.fstab).toEqual([
            `${DISK} /mnt/models auto defaults,nofail 0 0`,
            '10.10.0.5:/2559851/abc /data nfs _netdev,nofail,vers=4.1 0 0',
            'a1b2-uuid /srv/shared virtiofs defaults,nofail 0 0',
        ]);
        expect(r.mounted).toEqual(['/mnt/models', '/data', '/srv/shared']);
        expect(['/mnt/models', '/data', '/srv/shared'].map((p) => r.made(p))).toEqual([true, true, true]);
        // Asked for no filesystem, the volume is not looked at for one.
        expect(r.calls.filter((c) => /^(blkid|mkfs)/.test(c))).toEqual([]);
    });

    it('run again, it changes nothing: one line of fstab each, and nothing mounted twice', () => {
        const m = machine({ devices: { [DISK]: 0 } });
        const first = m.run([disk()]);
        m.forget();
        const again = m.run([disk()]);
        expect([again.status, again.fstab, again.mounted]).toEqual([0, first.fstab, ['/mnt/models']]);
        expect(again.calls).toEqual(['findmnt -n /mnt/models']);
    });

    it('formats a volume it is told it may only where there is nothing at all on it', () => {
        const blank = machine({ devices: { [DISK]: 2 } }).run([disk({ format: true })]);
        expect(blank.calls.slice(0, 2)).toEqual([`blkid -p ${DISK}`, `mkfs.ext4 -q ${DISK}`]);
        expect(blank.mounted).toEqual(['/mnt/models']);
        // It holds a filesystem, or blkid cannot tell (4: usage, 8: ambivalent): what is there is left.
        for (const answer of [0, 4, 8, 1]) {
            const used = machine({ devices: { [DISK]: answer } }).run([disk({ format: true })]);
            expect([answer, used.calls.filter((c) => c.startsWith('mkfs')), used.mounted]).toEqual([answer, [], ['/mnt/models']]);
        }
        // Not told so: never, whatever is on it.
        expect(machine({ devices: { [DISK]: 2 } }).run([disk()]).calls.filter((c) => /^(blkid|mkfs)/.test(c))).toEqual([]);
        expect(machine({ devices: { [DISK]: 2 } }).run([disk({ format: false })]).calls.filter((c) => /^(blkid|mkfs)/.test(c))).toEqual([]);
    });

    it('finds a device by a pattern of its name, and mounts it by the name it has', () => {
        const real = '/dev/disk/by-id/scsi-0SCW_sbs_volume-0b4c5b1e-6a0e';
        const r = machine({ devices: { [real]: 2, '/dev/disk/by-id/scsi-0SCW_sbs_volume-ffff-ffff': 0 } }).run([disk({ source: '/dev/disk/by-id/scsi-0SCW_*-0b4c5b1e-6a0e', format: true })]);
        expect(r.fstab).toEqual([`${real} /mnt/models auto defaults,nofail 0 0`]);
        expect(r.calls).toEqual([`blkid -p ${real}`, `mkfs.ext4 -q ${real}`, 'findmnt -n /mnt/models', 'mount /mnt/models']);
    });

    it('waits for a device that comes up after the machine does', () => {
        const r = machine({ devices: { [DISK]: 0 }, deviceAfter: 3 }).run([disk()]);
        expect(r.calls).toEqual(['sleep 2', 'sleep 2', 'sleep 2', 'findmnt -n /mnt/models', 'mount /mnt/models']);
        expect([r.status, r.mounted]).toEqual([0, ['/mnt/models']]);
    });

    it('a device that never comes up is said so after two minutes, and the other volumes are mounted all the same', () => {
        const r = machine({ nfs: true }).run([disk(), share]);
        expect(r.stderr).toBe(`asap-vps: no volume came up at ${DISK}\n`);
        expect(r.calls.filter((c) => c === 'sleep 2')).toHaveLength(60);
        expect([r.fstab, r.mounted]).toEqual([['10.10.0.5:/2559851/abc /data nfs _netdev,nofail,vers=4.1 0 0'], ['/data']]);
        const alone = machine().run([disk()]);
        expect([alone.status, alone.fstab, alone.mounted]).toEqual([1, [], []]);
    });

    it('a mount refused at first (a share whose network is not up yet) is tried again; one always refused is said so', () => {
        const late = machine({ nfs: true, mountFailures: 2 }).run([share]);
        expect(late.calls.filter((c) => /^(mount|sleep)/.test(c))).toEqual(['mount /data', 'sleep 5', 'mount /data', 'sleep 5', 'mount /data']);
        expect([late.status, late.stderr, late.mounted]).toEqual([0, '', ['/data']]);
        const never = machine({ nfs: true, mountFailures: 1e6 }).run([share]);
        expect([never.status, never.stderr]).toEqual([1, 'asap-vps: 10.10.0.5:/2559851/abc was not mounted at /data\n']);
        expect(never.calls.filter((c) => c === 'mount /data')).toHaveLength(30);
    });

    it('installs what mounts an NFS share where the machine has none, and only for one', () => {
        expect(machine().run([share]).calls.filter((c) => c.startsWith('apt-get'))).toEqual([
            'apt-get -o DPkg::Lock::Timeout=60 update -y', 'apt-get -o DPkg::Lock::Timeout=60 install -y nfs-common',
        ]);
        expect(machine({ nfs: true }).run([share]).calls.filter((c) => c.startsWith('apt-get'))).toEqual([]);
        expect(machine({ devices: { [DISK]: 0 } }).run([disk()]).calls.filter((c) => c.startsWith('apt-get'))).toEqual([]);
    });

    it('a path is one word whatever is in it', () => {
        const r = machine({ devices: { [DISK]: 0 } }).run([disk({ path: `/mnt/it's$(id)` })]);
        expect([r.fstab, r.mounted]).toEqual([[`${DISK} /mnt/it's$(id) auto defaults,nofail 0 0`], [`/mnt/it's$(id)`]]);
    });
});
