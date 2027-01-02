# Logging in and setting up

Every provider's servers are logged in to the same way, a VM or a container. Name the account's keys in `sshKeys`, wait until the server runs, and the server itself says where its sshd is, on which port, and whom to log in as:

```ts run on="compute" title="Where to log in, and as whom"
import { createProvider } from "asap-vps";

const cloud = createProvider("vast");
const key = await cloud.addSSHKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKd0 laptop", "laptop"); // the same key again returns this one
const [offer] = await cloud.listOffers({ kind: "gpu" });

const server = await cloud.waitUntilRunning(await cloud.createServer({ name: "worker-1", offer, sshKeys: [key] }));
console.log(server.ssh); // { host, port, username }

await cloud.deleteServer(server);
await cloud.deleteSSHKey(key);
```

A key is named by its record, or by its id, name, fingerprint or public key. One the account does not hold is refused before anything is rented.

## Working on a machine

`RemoteMachine.connect` takes that server and the private key. It needs Node (sockets and key generation), so the blocks from here on are type-checked on every build but not run in the sandbox:

```ts on="compute" title="Commands, files, and a user of its own"
import { createProvider, createSSHKeyPair, RemoteMachine } from "asap-vps";

const cloud = createProvider("digitalocean");
const { publicKey, privateKey } = await createSSHKeyPair(); // in process: nothing is written to disk
const key = await cloud.addSSHKey(publicKey, "worker");
const [offer] = await cloud.listOffers({ kind: "gpu" });
const server = await cloud.waitUntilRunning(await cloud.createServer({ name: "worker-1", offer, sshKeys: [key] }));

const machine = await RemoteMachine.connect(server, { privateKey });
console.log((await machine.run("nvidia-smi -L")).stdout); // as the login: an exit other than 0 throws RemoteCommandError
await machine.sudo("apt-get update"); // as root: as it is for a root login, through sudo for any other
await machine.writeFile("/etc/app.env", "PORT=8080\n", { mode: "600" });

// not only root: a user, its keys, and sudo if you say so
const deployKeys = await createSSHKeyPair();
await machine.addUser("deploy", { publicKeys: [deployKeys.publicKey], sudo: true });
const deploy = await machine.as("deploy", { privateKey: deployKeys.privateKey });
console.log((await deploy.run("whoami")).stdout); // deploy

await deploy.close();
await machine.close();
```

| Call | What it does |
|---|---|
| `RemoteMachine.connect(server, { privateKey, username?, hostKey?, retry? })` | A session to a running server, or to an `{ host, port?, username? }` given as it is. As the server's own login unless `username` names another. `hostKey` says which machine it must be (below). A server's first login is tried for three minutes, since its SSH server may still be coming up. |
| `run(command, { cwd?, env?, stdin?, check? })` | The command as the login: `{ stdout, stderr, code }`. One that does not exit 0 throws `RemoteCommandError` (who ran what where, its status, all it wrote) unless `check` is false. |
| `sudo(command, o?)` | The command as root: as it is where the login is root, through passwordless `sudo` where it is not. |
| `os()` | What it runs: `{ id, version, family }`, from its `/etc/os-release`. |
| `readFile(path, { sudo? })`, `writeFile(path, text, { mode?, owner?, sudo? })`, `mkdir(path, ...)` | A text file, as it is. The text goes over the session's input, never into a command line. |
| `upload(local, remote, { mode?, owner?, sudo? })`, `download(remote, local)` | A file or a directory over SFTP. |
| `addUser(name, { publicKeys?, sudo?, shell? })` | Makes a user, or brings one that exists to what is asked. |
| `authorizeKeys(publicKeys, user?)` | Adds keys to the ones that log in as `user` (default: the login itself), each once. |
| `as(name, { privateKey })` | A second session to the same machine, as another user. |
| `hostKey` | The host key the machine showed: `{ type, fingerprint, publicKey }`. |
| `ssh` | The session itself (node-ssh's), for what this has no word for. |

A session finds out by itself that its machine is gone: switched off, deleted, or out of reach since this computer slept or changed networks. After eighty seconds without an answer it ends, and the command on it throws `RemoteCommandError` with `code` null and no `signal`, since nobody heard how it ended.

`addUser` makes an ordinary user: a home, no password, the keys that log in as it, and with `sudo: true` the right to run anything as root (`sudo: false` takes it back). It is the same call on a Debian, an Alpine or a Red Hat family image, a VM or a container, and done again it changes nothing. To have the user from a server's first start, with no login at all, pass the same script as user data: `userData: "#!/bin/sh\n" + addUserScript("deploy", { publicKeys, sudo: true })`.

## The machine's host key

A machine says who it is by its host key, before anyone logs in. A session with none named trusts whoever answers at the address: your commands, your files and your environment go there. So keep the key the machine showed the first time, and name it from then on. A machine that shows another is refused with a `HostKeyError`, before any login and without another try:

```ts on="compute" title="The same machine as last time, or nobody"
import { createProvider, HostKeyError, RemoteMachine } from "asap-vps";

const cloud = createProvider("lambda");
const login = { privateKey: process.env.PRIVATE_KEY! };
const server = await cloud.waitUntilRunning("the-id-of-the-server");

const machine = await RemoteMachine.connect(server, login);
const { hostKey } = machine; // { type: "ssh-ed25519", fingerprint: "SHA256:...", publicKey: "ssh-ed25519 AAAA..." }: keep it beside the server's id
await machine.close();

try {
  const same = await RemoteMachine.connect(server, { ...login, hostKey }); // or its fingerprint, or its public key line
  await same.close();
} catch (e) {
  if (!(e instanceof HostKeyError)) throw e;
  console.error(`expected ${e.expected}, seen ${e.seen.fingerprint}`); // it was sent nothing
}
```

- **A server keeps its host key as long as it keeps its disk**: through a restart, and through a stop and a start. Where a stop wipes the disk (`capabilities.power.disk` is `'wiped'`: RunPod, whose restarts wipe it too), the container makes a new one each time it starts: connect with none named then, and keep the new one.
- **A machine commonly has a host key of each type**, and shows its Ed25519 one. Any of them can be named by its public key, whose type the session then asks for. A fingerprint does not say its type, so it must be that of the key shown: `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` prints it on the machine.
- **The first login can be held to a key too**, where you give the machine one you know: cloud-init's [`ssh_keys`](https://docs.cloud-init.io/en/latest/reference/modules.html#ssh) in a VM's `userData`, which the account and the server can read.
- **An image with host keys in it** gives them to every container made from it, so they say which image a container is of, and not which container it is. A VM's image does not: cloud-init makes new ones on each server.

`as()` holds its session to the host key of the first, and `ServerProvisioner` returns the one it saw, as `hostKey`.

## Setting a machine up

What a fresh machine is commonly given is a function each, on Debian and Red Hat family systems. Every one throws when any of its commands fails, so nothing is reported done that was not:

```ts title="What most servers need"
import { configureFirewall, installCertificate, installDocker, installNode, installPackages, RemoteMachine } from "asap-vps";

const machine = await RemoteMachine.connect({ host: "203.0.113.7" }, { privateKey: process.env.PRIVATE_KEY! });

await installPackages(machine, ["git", "nginx"]); // waits for the updates a fresh machine runs by itself
await installDocker(machine);
await installNode(machine, "22"); // or "lts", or an exact version
await installCertificate(machine, {
  cert: process.env.TLS_CERT!, key: process.env.TLS_KEY!,
  certPath: "/etc/ssl/example.com/cert.pem", keyPath: "/etc/ssl/example.com/key.pem",
});
// what the rules open gets in, and nothing else; the port you came in by always stays open
console.log(await configureFirewall(machine, [{ port: 80 }, { port: 443 }]));
await machine.close();
```

Each can be called again: `configureFirewall` opens a port more on a machine that runs already, and asks for its package only where the machine has none.

A firewall and an init system are a machine's, so `installDocker` and `configureFirewall` are for VMs: a container (RunPod, Vast) has neither.

## Rent, log in and set up in one call

`ServerProvisioner` does the whole run, on any provider. It makes a fresh key, rents the offer, waits for the server, logs in, runs your steps in order, and **deletes the server again if any of it fails**, so nothing a failed provision made goes on billing.

```ts on="compute" title="A server, ready"
import { createProvider, installNode, ServerProvisioner } from "asap-vps";

const cloud = createProvider("lambda");
const [offer] = await cloud.listOffers({ kind: "gpu" });

const { server, sshKeyData, setupResults } = await new ServerProvisioner(cloud).provision(
  { serverOptions: { name: "worker-1", offer, tags: ["web"] } }, // what createServer takes, but the key
  (pipeline) => {
    pipeline
      .addStep("node", (machine) => installNode(machine, "22"))
      .addStep("gpu", (machine) => machine.run("nvidia-smi -L"))
      .addStep("app", async (machine) => {
        await machine.upload("./dist", "/srv/app", { sudo: true });
        await machine.addUser("deploy", { publicKeys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKd0 deploy@laptop"] });
      });
  },
);
console.log(server.ssh, setupResults.map((r) => `${r.step}: ${r.output ?? "done"}`));
console.log(sshKeyData.privateKey.length > 0); // logs in to it from now on
```

A step is a name and a function of the machine. What it returns is its result's `output`, and it fails by throwing. `deleteOnFailure: false` keeps a server that failed, to look into: the `ProvisionError` it throws has the server and the key that logs in to it.

The key it registers is deleted from the account at the end. Where the account's keys are read at every boot (Scaleway), that would lock the server out, so it is kept there and returned as `providerKey`, for you to delete once the server is gone.

## How the keys get in

| Provider | Login | Where (`server.ssh`) | How |
|---|---|---|---|
| DigitalOcean | `root` | the droplet's address, port 22 | DigitalOcean, at the create |
| Scaleway | `root` | the Instance's address, port 22 | Scaleway, at every boot: every key of the Project besides the ones named |
| Lambda | `ubuntu`, which has sudo | the instance's address, port 22 | Lambda takes the first; the library adds the others at the first boot |
| RunPod | `root` | the pod's public address and the port mapped to its 22 | an SSH server the library starts in the container, before its command |
| Vast.ai | `root` | the machine's address and the port mapped to the container's 22 | the same SSH server, started the same way |

A container platform gives a container no SSH server, so `sshKeys` there starts one: OpenSSH, taking exactly the keys named and no password, with the container's own `PATH` and `LD_LIBRARY_PATH` in a session. It runs before what the container runs and then hands over to it, as `userData` does. Two things follow:

- **What the container runs must be known.** An image named by the library (`"ubuntu24"`, `{ os, cuda }`) is kept up. With an image of your own, name its `entrypoint`, or a `command` that is the whole command line (`["python", "serve.py"]`, not arguments to the image's entrypoint). With neither the create is refused before anything is rented.
- **The image must start as root**, and have either `sshd` or a package manager to install it with (an install adds some seconds to the first boot). Where neither holds, the container does not start, and its log says why.

```ts run title="An image of your own needs something to hand over to"
import { createProvider, NotSupportedError } from "asap-vps";

const runpod = createProvider("runpod");
const key = await runpod.addSSHKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKd0 laptop", "laptop");
const [offer] = await runpod.listOffers();
const image = "ghcr.io/acme/model:latest";

try {
  await runpod.createServer({ name: "pod-1", offer, container: { image }, sshKeys: [key] }); // refused before anything is rented
} catch (e) {
  console.log(e instanceof NotSupportedError, (e as Error).message);
}

// say what the container runs, and it is rented with its SSH server ahead of that
const pod = await runpod.createServer({ name: "pod-1", offer, container: { image, command: ["python", "serve.py"] }, sshKeys: [key] });
console.log((await runpod.waitUntilRunning(pod)).ssh);
await runpod.deleteServer(pod);
await runpod.deleteSSHKey(key);
```
