// The setup functions, each run for real by a shell on a machine whose
// programs are stand-ins (testing/ssh.ts): which commands a Debian and a Red
// Hat family system is given, as whom, and that one that fails is never
// reported as done.

import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RemoteCommandError } from '../errors';
import { standInMachine, StandInMachine } from '../testing/ssh';
import { configureFirewall, installCertificate, installDocker, installNode, installPackages } from './setup';

const ROCKY = 'NAME="Rocky Linux"\nVERSION="9.6 (Blue Onyx)"\nID="rocky"\nID_LIKE="rhel centos fedora"\nVERSION_ID="9.6"\n';
const FEDORA = 'NAME="Fedora Linux"\nVERSION="43 (Cloud Edition)"\nID=fedora\nVERSION_ID=43\n';
const ALPINE = 'NAME="Alpine Linux"\nID=alpine\nVERSION_ID=3.22.1\n';

const boxes: StandInMachine[] = [];
const box = (o: Parameters<typeof standInMachine>[0]) => {
    boxes.push(standInMachine(o));
    return boxes[boxes.length - 1];
};
afterEach(() => {
    for (const b of boxes.splice(0)) b.remove();
});

describe('installPackages', () => {
    it('installs with the manager the machine has, as root whoever the login is', async () => {
        for (const [tools, install] of [
            [['apt-get'], ['root: apt-get update -y', 'root: apt-get -o DPkg::Lock::Timeout=600 install -y nginx libstdc++6']],
            [['dnf', 'yum'], ['root: dnf install -y nginx libstdc++6']],
            [['yum'], ['root: yum install -y nginx libstdc++6']],
            [['apk'], ['root: apk add --no-cache nginx libstdc++6']],
        ] as const) {
            for (const username of ['root', 'ubuntu']) {
                const b = box({ username, tools: Object.fromEntries(tools.map((t) => [t, ''])) });
                await installPackages(b.machine, ['nginx', 'libstdc++6']);
                expect(b.calls()).toEqual(install);
            }
        }
    });

    it('waits for the lock a machine that has just booted holds on apt, and only for that', async () => {
        const locked = '[ "$1" = update ] || exit 0\n[ "$(grep -c update "$CALLS")" -gt 2 ] && exit 0\necho "E: Could not get lock /var/lib/apt/lists/lock. It is held by process 812 (apt-get)" >&2; exit 100';
        const booting = box({ tools: { 'apt-get': locked } });
        await installPackages(booting.machine, ['git']);
        expect(booting.calls()).toEqual([
            'root: apt-get update -y', 'root: sleep 10', 'root: apt-get update -y', 'root: sleep 10', 'root: apt-get update -y', 'root: apt-get -o DPkg::Lock::Timeout=600 install -y git',
        ]);
        // Any other failure is told at once, in apt's own words.
        const broken = box({ tools: { 'apt-get': 'echo "E: The repository \'http://example.com stable Release\' does not have a Release file." >&2; exit 100' } });
        const e: RemoteCommandError = await installPackages(broken.machine, ['git']).catch((x) => x);
        expect([e.code, e.stderr]).toEqual([100, "E: The repository 'http://example.com stable Release' does not have a Release file."]);
        expect(broken.calls()).toEqual(['root: apt-get update -y']);
        // A lock never let go of is not waited for forever: ten minutes.
        const stuck = box({ tools: { 'apt-get': 'echo "E: Unable to lock directory /var/lib/apt/lists/" >&2; exit 100' } });
        await expect(installPackages(stuck.machine, ['git'])).rejects.toThrow(/exited 100: E: Unable to lock directory/);
        expect(stuck.calls().filter((c) => c === 'root: sleep 10')).toHaveLength(59);
    });

    it('a package that cannot be installed is an error, with what the manager said', async () => {
        const b = box({ tools: { 'apt-get': 'case "$*" in *install*) echo "E: Unable to locate package nope" >&2; exit 100;; esac' } });
        await expect(installPackages(b.machine, ['nope'])).rejects.toThrow('root@198.51.100.7: `sh -s -- nope` exited 100: E: Unable to locate package nope');
    });

    it('a machine with no manager this knows is an error; a name that is none is refused, and nothing is run', async () => {
        await expect(installPackages(box({}).machine, ['git'])).rejects.toThrow(/no package manager this knows/);
        const b = box({ tools: { 'apt-get': '' } });
        for (const bad of ['--allow-unauthenticated', 'git; id', '', 'a b', '$(id)']) {
            await expect(installPackages(b.machine, ['git', bad])).rejects.toThrow(new Error(`bad package name ${JSON.stringify(bad)}`));
        }
        await installPackages(b.machine, []);
        expect(b.calls()).toEqual([]);
    });
});

describe('installDocker', () => {
    /** Docker, once something installed it: its program answers from then on. */
    const docker = '[ -f "$HOME/docker" ] || { echo "docker: not found" >&2; exit 127; }\necho "Docker version 29.1.3, build f52814d"';
    const installs = 'case "$*" in *docker*) touch "$HOME/docker";; esac';

    it('a machine that has it is left as it is', async () => {
        const b = box({ username: 'ubuntu', tools: { docker: 'echo "Docker version 27.5.1, build 9f9e405"' } });
        expect(await installDocker(b.machine)).toBe('Docker version 27.5.1, build 9f9e405');
        expect(b.calls()).toEqual(['root: docker --version']);
    });

    it('installs, enables and starts it: from the distribution on a Debian family system, from Docker\'s repository for it on a Red Hat one', async () => {
        const ubuntu = box({ tools: { docker, 'apt-get': installs, systemctl: '' } });
        expect(await installDocker(ubuntu.machine)).toBe('Docker version 29.1.3, build f52814d');
        expect(ubuntu.calls()).toEqual([
            'root: docker --version', 'root: apt-get update -y', 'root: apt-get -o DPkg::Lock::Timeout=600 install -y docker.io',
            'root: systemctl enable --now docker', 'root: docker --version',
        ]);
        for (const [release, distribution] of [[ROCKY, 'centos'], [FEDORA, 'fedora']]) {
            const b = box({ release, username: 'cloud-user', tools: { docker, dnf: installs, curl: '', systemctl: '' } });
            expect(await installDocker(b.machine)).toBe('Docker version 29.1.3, build f52814d');
            expect(b.calls()).toEqual([
                'root: docker --version',
                `root: curl -fsSL https://download.docker.com/linux/${distribution}/docker-ce.repo -o /etc/yum.repos.d/docker-ce.repo`,
                'root: dnf install -y docker-ce docker-ce-cli containerd.io',
                'root: systemctl enable --now docker', 'root: docker --version',
            ]);
        }
    });

    it('any command of it that fails is its failure, though the ones around it do their work', async () => {
        // Installed, but it does not start (a container has no init system): a machine with no Docker running is not one that has it.
        const noInit = box({ tools: { docker, 'apt-get': installs, systemctl: 'echo "System has not been booted with systemd as init system" >&2; exit 1' } });
        await expect(installDocker(noInit.machine)).rejects.toThrow('root@198.51.100.7: `systemctl enable --now docker` exited 1: System has not been booted with systemd as init system');
        // Its repository cannot be read: nothing is installed from whatever else is there.
        const offline = box({ release: ROCKY, tools: { docker, dnf: installs, curl: 'exit 6', systemctl: '' } });
        await expect(installDocker(offline.machine)).rejects.toMatchObject({ code: 6 });
        expect(offline.calls().filter((c) => /dnf|systemctl/.test(c))).toEqual([]);
    });

    it('a system of neither family is refused by name, before anything is installed', async () => {
        const b = box({ release: ALPINE, tools: { docker, apk: '' } });
        await expect(installDocker(b.machine)).rejects.toThrow('root@198.51.100.7 runs alpine 3.22.1: this sets up Docker on Debian and Red Hat family systems');
        expect(b.calls()).toEqual(['root: docker --version']);
    });
});

describe('configureFirewall', () => {
    const WEB = [{ port: 80 }, { port: 443, protocol: 'tcp' as const }, { port: 51820, protocol: 'udp' as const }];

    it('with ufw: SSH is let in first, everything else is closed but what the rules open, and it is turned on last', async () => {
        const b = box({ username: 'ubuntu', tools: { ufw: '[ "$1" != status ] || echo "Status: active"' } });
        expect(await configureFirewall(b.machine, [...WEB, { port: 8080, allow: false }])).toBe('Status: active');
        expect(b.calls()).toEqual([
            'root: ufw allow 22/tcp', 'root: ufw default deny incoming', 'root: ufw default allow outgoing',
            'root: ufw allow 80/tcp', 'root: ufw allow 443/tcp', 'root: ufw allow 51820/udp', 'root: ufw deny 8080/tcp',
            'root: ufw --force enable', 'root: ufw status',
        ]);
    });

    it('with firewalld: one that is not running is told of the SSH port before it starts, one that is running is changed as it is', async () => {
        const started = '[ "$1" != --state ] || [ -f "$HOME/on" ]\ncode=$?\n[ "$1" != --list-all ] || echo "public (active)"\nexit $code';
        const rules = ['--add-port=2222/tcp', '--add-port=80/tcp', '--add-port=443/tcp', '--add-port=51820/udp', '--remove-port=9090/tcp'].map((r) => `root: firewall-cmd --permanent ${r}`);
        const b = box({ release: ROCKY, port: 2222, tools: { systemctl: 'touch "$HOME/on"', 'firewall-cmd': started, 'firewall-offline-cmd': '' } });
        expect(await configureFirewall(b.machine, [...WEB, { port: 9090, allow: false }])).toBe('public (active)');
        expect(b.calls()).toEqual([
            'root: firewall-cmd --state', 'root: firewall-offline-cmd --add-port=2222/tcp', 'root: systemctl enable --now firewalld',
            ...rules, 'root: firewall-cmd --reload', 'root: firewall-cmd --list-all',
        ]);
        const before = b.calls().length;
        await configureFirewall(b.machine, [...WEB, { port: 9090, allow: false }]);
        expect(b.calls().slice(before)).toEqual(['root: firewall-cmd --state', ...rules, 'root: firewall-cmd --reload', 'root: firewall-cmd --list-all']);
    });

    it('a machine that has no firewall is given one; one that has it is asked for no packages, which may be locked or out of reach', async () => {
        /** A package manager that puts `program` there: another stand-in, which does what `body` says. */
        const puts = (program: string, body: string) => `case "$*" in *install*) printf '%s\\n' '${body}' > "$DOES/${program}"; cp "$PATH/sudo" "$PATH/${program}"; chmod 755 "$PATH/${program}" ;; esac`;
        const debian = box({ tools: { 'apt-get': puts('ufw', '[ "$1" != status ] || echo "Status: active"') } });
        expect(await configureFirewall(debian.machine, [{ port: 80 }])).toBe('Status: active');
        expect(debian.calls().slice(0, 3)).toEqual(['root: apt-get update -y', 'root: apt-get -o DPkg::Lock::Timeout=600 install -y ufw', 'root: ufw allow 22/tcp']);
        const before = debian.calls().length;
        await configureFirewall(debian.machine, [{ port: 80 }, { port: 443 }]);
        expect(debian.calls().slice(before)).toEqual(['root: ufw allow 22/tcp', 'root: ufw default deny incoming', 'root: ufw default allow outgoing', 'root: ufw allow 80/tcp', 'root: ufw allow 443/tcp', 'root: ufw --force enable', 'root: ufw status']);

        const rocky = box({ release: ROCKY, tools: { dnf: puts('firewall-cmd', ':') } });
        await configureFirewall(rocky.machine, []);
        expect(rocky.calls().slice(0, 2)).toEqual(['root: dnf install -y firewalld', 'root: firewall-cmd --state']);
        const offline = box({ tools: { 'apt-get': 'echo "E: Could not resolve host" >&2; exit 100' } });
        await expect(configureFirewall(offline.machine, [{ port: 80 }])).rejects.toMatchObject({ name: 'RemoteCommandError', command: 'sh -s -- ufw', code: 100 });
    });

    it('the port the session came in by is the machine\'s own, not the one dialed; a rule that closes it is refused, and nothing is changed', async () => {
        const b = box({ port: 2222, tools: { 'apt-get': '', ufw: '' } });
        await expect(configureFirewall(b.machine, [{ port: 80 }, { port: 2222, allow: false }])).rejects.toThrow(
            'a rule closes port 2222, which root@198.51.100.7 is logged in through: nobody could log in again');
        expect(b.calls()).toEqual([]);
        // UDP of that number is another port, and a rule that opens it says nothing new.
        await configureFirewall(b.machine, [{ port: 2222, protocol: 'udp', allow: false }, { port: 2222 }]);
        expect(b.calls().filter((c) => c.includes('2222'))).toEqual(['root: ufw allow 2222/tcp', 'root: ufw deny 2222/udp']);
    });

    it('a command of it that fails is its failure: a machine whose firewall could not be turned on is not reported as closed', async () => {
        const b = box({ tools: { 'apt-get': '', ufw: '[ "$2" != enable ] || { echo "ERROR: problem running ufw-init" >&2; exit 1; }' } });
        await expect(configureFirewall(b.machine, [{ port: 80 }])).rejects.toThrow('root@198.51.100.7: `ufw --force enable` exited 1: ERROR: problem running ufw-init');
        const silent = box({ release: ROCKY, tools: { dnf: '', systemctl: '', 'firewall-offline-cmd': '', 'firewall-cmd': '[ "$1" != --reload ]' } });
        await expect(configureFirewall(silent.machine, [{ port: 80 }])).rejects.toMatchObject({ command: 'firewall-cmd --reload', code: 1 });
    });

    it('a port or a protocol that is none is refused, and a system of neither family by name', async () => {
        const b = box({ tools: { 'apt-get': '', ufw: '' } });
        for (const port of [0, 65536, 22.5, NaN, '80' as unknown as number]) await expect(configureFirewall(b.machine, [{ port }])).rejects.toThrow(/^bad port /);
        await expect(configureFirewall(b.machine, [{ port: 80, protocol: 'http' as 'tcp' }])).rejects.toThrow(`bad protocol "http": 'tcp' or 'udp'`);
        expect(b.calls()).toEqual([]);
        await expect(configureFirewall(box({ release: ALPINE, tools: { apk: '' } }).machine, [])).rejects.toThrow(/runs alpine 3\.22\.1: this sets up a firewall on/);
    });
});

describe('installNode', () => {
    /** nodejs.org, as far as the script reads it: its index, and the builds and checksums of the versions in it. */
    const site = mkdtempSync(join(tmpdir(), 'asap-vps-nodejs-'));
    const INDEX = [
        ['version', 'lts'], ['v26.0.0-alpha.0.1.0', '-'], ['v25.4.0', '-'], ['v24.12.0', 'Krypton'], ['v24.9.0', '-'], ['v22.24.0', 'Jod'], ['v22.11.0', 'Jod'], ['v2.5.0', '-'],
    ].map(([version, lts]) => [version, '2026-12-01', 'linux-arm64,linux-x64', '11', '14', '1', '1', '3', '137', lts, 'false'].join('\t')).join('\n');
    const curl = [
        'for url in "$@"; do :; done',
        'out=; while [ $# -gt 0 ]; do [ "$1" != -o ] || out=$2; shift; done',
        `file="${site}/\${url#https://nodejs.org/dist/}"`,
        '[ -f "$file" ] || { echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; }',
        'if [ -n "$out" ]; then cat "$file" > "$out"; else cat "$file"; fi',
    ].join('\n');

    beforeAll(() => {
        writeFileSync(join(site, 'index.tab'), `${INDEX}\n`);
        for (const [version, arch] of [['v24.12.0', 'x64'], ['v24.12.0', 'arm64'], ['v22.24.0', 'x64'], ['v22.11.0', 'x64']]) {
            const build = `node-${version}-linux-${arch}`;
            mkdirSync(join(site, version, build, 'bin'), { recursive: true });
            // What `node --version` says, and what the build was made for.
            writeFileSync(join(site, version, build, 'bin/node'), `#!/bin/sh\necho ${version}\n# ${arch}\n`);
            chmodSync(join(site, version, build, 'bin/node'), 0o755);
            const sum = spawnSync('/bin/sh', ['-c', `tar -czf ${build}.tar.gz ${build} && openssl dgst -sha256 -r ${build}.tar.gz | cut -d' ' -f1`], { cwd: join(site, version), encoding: 'utf8' }).stdout.trim();
            expect(sum).toMatch(/^[0-9a-f]{64}$/);
            writeFileSync(join(site, version, 'SHASUMS256.txt'), `${'0'.repeat(64)}  ${build}.tar.xz\n${sum}  ${build}.tar.gz\n`, { flag: 'a' });
        }
    });
    afterAll(() => rmSync(site, { recursive: true, force: true }));

    const installed = (b: StandInMachine) => readFileSync(b.at('/usr/local/bin/node'), 'utf8');

    it('installs the newest long-term release for every user: the build of the machine\'s architecture, in /usr/local', async () => {
        for (const [machine, arch] of [['x86_64', 'x64'], ['aarch64', 'arm64']]) {
            const b = box({ username: 'ubuntu', tools: { curl, uname: `echo ${machine}` } });
            expect(await installNode(b.machine)).toBe('v24.12.0');
            expect(installed(b)).toBe(`#!/bin/sh\necho v24.12.0\n# ${arch}\n`);
            expect((statSync(b.at('/usr/local/bin/node')).mode & 0o111).toString(8)).toBe('111');
            expect(b.calls().filter((c) => c.startsWith('root: curl')).map((c) => c.split('/').pop())).toEqual(['index.tab', `node-v24.12.0-linux-${arch}.tar.gz`, 'SHASUMS256.txt']);
        }
    });

    it('or the version asked for: a major\'s newest release, or exactly the one named; one there is none of is an error', async () => {
        const b = box({ tools: { curl, uname: 'echo x86_64' } });
        expect([await installNode(b.machine, '22'), installed(b)]).toEqual(['v22.24.0', '#!/bin/sh\necho v22.24.0\n# x64\n']);
        expect(await installNode(b.machine, '22.11.0')).toBe('v22.11.0');
        // '2' is Node 2, not the first release that begins with a 2; and a pre-release is not a release.
        await expect(installNode(b.machine, '26')).rejects.toThrow(/asap-vps: there is no Node\.js 26$/);
        await expect(installNode(b.machine, '2')).rejects.toThrow(/404/);
        for (const bad of ['--lts', 'v22', 'latest', '22; id', '']) await expect(installNode(b.machine, bad)).rejects.toThrow(/^bad Node\.js version/);
        // What was there stays: a failed install changes nothing.
        expect(installed(b)).toBe('#!/bin/sh\necho v22.11.0\n# x64\n');
    });

    it('a build that is not the one published is not installed, and nothing of the download is left', async () => {
        const tampered = `${curl}\ncase "$url" in *.tar.gz) echo tampered >> "$out";; esac`;
        const b = box({ tools: { curl: tampered, uname: 'echo x86_64' } });
        await expect(installNode(b.machine)).rejects.toThrow(/asap-vps: node-v24\.12\.0-linux-x64\.tar\.gz is not the one nodejs\.org published$/);
        expect(existsSync(b.at('/usr/local/bin'))).toBe(false);
        expect((await b.machine.run('ls -A "$TMPDIR" 2>/dev/null || echo *', { check: false })).stdout).not.toMatch(/node-v/);
        await expect(installNode(box({ tools: { curl, uname: 'echo riscv64' } }).machine)).rejects.toThrow(/asap-vps: no Node\.js build for riscv64$/);
    });

    it('a machine without curl is given it first', async () => {
        const b = box({ tools: { uname: 'echo x86_64', 'apt-get': '' } });
        // The stand-in for apt installs nothing, so the download then fails: as an error, not as a Node that is not there.
        await expect(installNode(b.machine)).rejects.toBeInstanceOf(RemoteCommandError);
        expect(b.calls()).toContain('root: apt-get -o DPkg::Lock::Timeout=600 install -y curl ca-certificates');
    });
});

describe('installCertificate', () => {
    const CERT = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
    const KEY = "-----BEGIN PRIVATE KEY-----\n$HOME `id` it's\n-----END PRIVATE KEY-----\n\n";

    it('writes both as they are, ending in one line break, the key for root\'s eyes alone, wherever each goes', async () => {
        const b = box({ username: 'ubuntu' });
        await installCertificate(b.machine, { cert: CERT, key: KEY, certPath: '/etc/ssl/example.com/cert.pem', keyPath: '/etc/ssl/private/example.com/key.pem' });
        const file = (path: string) => [readFileSync(b.at(path), 'utf8'), (statSync(b.at(path)).mode & 0o777).toString(8)];
        expect(file('/etc/ssl/example.com/cert.pem')).toEqual([`${CERT}\n`, '644']);
        expect(file('/etc/ssl/private/example.com/key.pem')).toEqual([`${KEY.trimEnd()}\n`, '600']);
    });

    it('a file that cannot be written is an error', async () => {
        const b = box({});
        writeFileSync(b.at('/etc/ssl'), 'a file where the directory goes');
        await expect(installCertificate(b.machine, { cert: CERT, key: KEY, certPath: '/etc/ssl/cert.pem', keyPath: '/etc/ssl/key.pem' })).rejects.toBeInstanceOf(RemoteCommandError);
    });
});
