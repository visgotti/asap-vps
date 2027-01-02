// What a fresh machine is commonly given, each as a function of the machine:
// packages, Docker, Node, a firewall, a certificate. Called as it is
// (`await installDocker(machine)`) or as a step of a SetupPipeline
// (`addStep('docker', installDocker)`). Each works as root whoever the login
// is, on a Debian or a Red Hat family system, and throws when any of its
// commands fails: nothing is reported done that was not.

import { posix } from 'path';
import type { FirewallRule, TLSCertificate } from '../types';
import type { RemoteMachine } from './RemoteMachine';

/**
 * Installs packages with the manager the machine has (`sh -s -- <package>...`).
 * A machine that has just booted runs updates of its own, which hold apt's
 * locks for minutes: they are waited for (dnf and yum wait by themselves).
 * Nothing it runs reads its input, which is this script.
 */
const INSTALL_PACKAGES = `set -u
export DEBIAN_FRONTEND=noninteractive LC_ALL=C
if command -v apt-get >/dev/null 2>&1; then
    tries=0
    until said=$(apt-get update -y </dev/null 2>&1); do
        code=$? tries=$((tries + 1))
        case $said in *lock*) [ "$tries" -lt 60 ] ;; *) false ;; esac || { printf '%s\\n' "$said" >&2; exit "$code"; }
        sleep 10
    done
    exec apt-get -o DPkg::Lock::Timeout=600 install -y "$@" </dev/null
elif command -v dnf >/dev/null 2>&1; then exec dnf install -y "$@" </dev/null
elif command -v yum >/dev/null 2>&1; then exec yum install -y "$@" </dev/null
elif command -v apk >/dev/null 2>&1; then exec apk add --no-cache "$@" </dev/null
fi
echo "asap-vps: no package manager this knows (apt-get, dnf, yum, apk)" >&2
exit 1
`;

/** Installs packages, by the names the machine's own package manager (apt, dnf, yum or apk) has for them. */
export async function installPackages(machine: RemoteMachine, packages: string[]): Promise<void> {
    for (const name of packages) {
        if (!/^[A-Za-z0-9][A-Za-z0-9+._:=~/-]*$/.test(name)) throw new Error(`bad package name ${JSON.stringify(name)}`);
    }
    if (packages.length) await machine.sudo(`sh -s -- ${packages.join(' ')}`, { stdin: INSTALL_PACKAGES });
}

/**
 * Installs the package `name` where the machine does not have its `program`.
 * One that has it is asked for nothing of its package sources, which may be
 * locked for minutes or out of reach.
 */
async function ensure(machine: RemoteMachine, program: string, name: string): Promise<void> {
    if ((await machine.sudo(`command -v ${program}`, { check: false })).code !== 0) await installPackages(machine, [name]);
}

/**
 * Installs Docker, starts it and has it start with the machine; a machine
 * that has it already is left as it is. Returns its version, as it says it.
 */
export async function installDocker(machine: RemoteMachine): Promise<string> {
    const version = () => machine.sudo('docker --version', { check: false });
    const has = await version();
    if (has.code === 0) return has.stdout;
    if (await familyOf(machine, 'Docker') === 'debian') {
        await installPackages(machine, ['docker.io']);
    } else {
        // Red Hat's own repositories have podman in its place: Docker's have it, Fedora's apart from the others'.
        const distribution = (await machine.os()).id === 'fedora' ? 'fedora' : 'centos';
        await machine.sudo(`curl -fsSL https://download.docker.com/linux/${distribution}/docker-ce.repo -o /etc/yum.repos.d/docker-ce.repo`);
        await installPackages(machine, ['docker-ce', 'docker-ce-cli', 'containerd.io']);
    }
    await machine.sudo('systemctl enable --now docker');
    return (await machine.sudo('docker --version')).stdout;
}

/**
 * Installs Node.js for every user of the machine (`node`, `npm` and `npx` in
 * /usr/local/bin): the official build for its architecture, checked against
 * the checksum published with it. Run as `sh -s -- <version>`.
 */
const INSTALL_NODE = `set -eu
want=$1
case $(uname -m) in
    x86_64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) echo "asap-vps: no Node.js build for $(uname -m)" >&2; exit 1 ;;
esac
index=$(curl -fsSL https://nodejs.org/dist/index.tab)
version=$(printf '%s\\n' "$index" | awk -F '\\t' -v want="$want" 'NR > 1 && $1 !~ /-/ && (want == "lts" ? $10 != "-" : index($1 ".", "v" want ".") == 1) { print $1; exit }')
[ -n "$version" ] || { echo "asap-vps: there is no Node.js $want" >&2; exit 1; }
build=node-$version-linux-$arch.tar.gz
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -fsSL -o "$work/$build" "https://nodejs.org/dist/$version/$build"
curl -fsSL -o "$work/sums" "https://nodejs.org/dist/$version/SHASUMS256.txt"
grep " $build\\$" "$work/sums" > "$work/sum"
(cd "$work" && sha256sum -c sum >/dev/null) || { echo "asap-vps: $build is not the one nodejs.org published" >&2; exit 1; }
tar -xzf "$work/$build" -C /usr/local --strip-components=1 --no-same-owner
/usr/local/bin/node --version
`;

/**
 * Installs Node.js, for every user and every command (in /usr/local):
 * 'lts' (the default), a major version ('22') or an exact one ('22.11.0').
 * Returns the version it installed ('v22.11.0').
 */
export async function installNode(machine: RemoteMachine, version: string = 'lts'): Promise<string> {
    if (!/^(lts|\d+(\.\d+){0,2})$/.test(version)) throw new Error(`bad Node.js version ${JSON.stringify(version)}: 'lts', '22' or '22.11.0'`);
    if ((await machine.run('command -v curl', { check: false })).code !== 0) await installPackages(machine, ['curl', 'ca-certificates']);
    return (await machine.sudo(`sh -s -- ${version}`, { stdin: INSTALL_NODE })).stdout;
}

/**
 * Turns the machine's firewall on (ufw on a Debian family system, firewalld on
 * a Red Hat one): what `rules` opens gets in, and nothing else does. The port
 * this session came in by always stays open, whatever the rules say: one that
 * closes it is refused before anything is changed. The firewall is installed
 * where the machine has none, and only there: a port can be opened at any time.
 * Returns the firewall's own account of itself.
 */
export async function configureFirewall(machine: RemoteMachine, rules: FirewallRule[]): Promise<string> {
    for (const { port, protocol = 'tcp' } of rules) {
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`bad port ${JSON.stringify(port)}: a number from 1 to 65535`);
        if (protocol !== 'tcp' && protocol !== 'udp') throw new Error(`bad protocol ${JSON.stringify(protocol)}: 'tcp' or 'udp'`);
    }
    // sshd says which port of the machine's a session is on, which is not the one dialed where that is mapped to it.
    const ssh = Number((await machine.run('echo "${SSH_CONNECTION##* }"')).stdout) || machine.endpoint.port;
    if (rules.some((r) => r.allow === false && r.port === ssh && (r.protocol ?? 'tcp') === 'tcp')) {
        throw new Error(`a rule closes port ${ssh}, which ${machine.login} is logged in through: nobody could log in again`);
    }
    const login = `${ssh}/tcp`;
    const others = rules.map((r) => ({ allow: r.allow !== false, port: `${r.port}/${r.protocol ?? 'tcp'}` })).filter((r) => r.port !== login);
    if (await familyOf(machine, 'a firewall') === 'debian') {
        await ensure(machine, 'ufw', 'ufw');
        // The way in first: a firewall that is on already takes each of these as it comes.
        await machine.sudo(`ufw allow ${login}`);
        await machine.sudo('ufw default deny incoming');
        await machine.sudo('ufw default allow outgoing');
        for (const r of others) await machine.sudo(`ufw ${r.allow ? 'allow' : 'deny'} ${r.port}`);
        await machine.sudo('ufw --force enable');
        return (await machine.sudo('ufw status')).stdout;
    }
    await ensure(machine, 'firewall-cmd', 'firewalld');
    // One that is not running yet is told of the SSH port before it starts: it lets in port 22 by itself, and no other.
    if ((await machine.sudo('firewall-cmd --state', { check: false })).code !== 0) {
        await machine.sudo(`firewall-offline-cmd --add-port=${login}`);
        await machine.sudo('systemctl enable --now firewalld');
    }
    await machine.sudo(`firewall-cmd --permanent --add-port=${login}`);
    for (const r of others) await machine.sudo(`firewall-cmd --permanent --${r.allow ? 'add' : 'remove'}-port=${r.port}`);
    await machine.sudo('firewall-cmd --reload');
    return (await machine.sudo('firewall-cmd --list-all')).stdout;
}

/** Writes a certificate (readable by all) and its key (by root alone, at every moment), making the directories they go in. */
export async function installCertificate(machine: RemoteMachine, o: TLSCertificate): Promise<void> {
    const text = (pem: string) => `${pem.trimEnd()}\n`;
    for (const [path, pem, mode] of [[o.certPath, o.cert, '644'], [o.keyPath, o.key, '600']] as const) {
        await machine.mkdir(posix.dirname(path), { sudo: true });
        await machine.writeFile(path, text(pem), { mode, sudo: true });
    }
}

/** The machine's family of systems, or the error that says this knows how to set `what` up on neither. */
async function familyOf(machine: RemoteMachine, what: string): Promise<'debian' | 'rhel'> {
    const os = await machine.os();
    if (os.family === 'other') throw new Error(`${machine.login} runs ${os.id} ${os.version}`.trimEnd() + `: this sets up ${what} on Debian and Red Hat family systems`);
    return os.family;
}
