# asap-vps

Servers on any cloud, through one API: rent a VPS or a GPU server, log in over SSH, set it up, give it a volume, capture it as an image, delete it. The same code does it on every provider, and what a provider cannot do is not on its type.

```ts on="compute"
import { createProvider, createSSHKeyPair, RemoteMachine } from "asap-vps";

const cloud = createProvider("digitalocean"); // or "scaleway", "lambda", "runpod", "vast": the rest is the same

const { publicKey, privateKey } = await createSSHKeyPair();
const key = await cloud.addSSHKey(publicKey, "worker");

const [offer] = await cloud.listOffers({ vendor: "nvidia", minVramGb: 16, minCudaVersion: "12.8" }); // in stock now, cheapest first
const weights = await cloud.createVolume({ name: "weights", region: offer.regions[0], sizeGb: 50 });

const created = await cloud.createServer({
  name: "worker-1",
  offer,
  image: { os: "ubuntu24", cuda: "12.8" },
  sshKeys: [key],
  mounts: [{ volume: weights, path: "/data/weights" }],
  tags: ["demo"],
});
const server = await cloud.waitUntilRunning(created);

const machine = await RemoteMachine.connect(server, { privateKey }); // the server says where, and as whom
console.log((await machine.run("nvidia-smi -L")).stdout);
await machine.close();

await cloud.deleteServer(server); // returns once it is gone; the volume stays
```

**[Documentation, with a live sandbox](https://visgotti.github.io/asap-vps/)**: every example is one program with a picker of providers, in an editor with the library's real types. The runnable ones execute against in-memory fakes of each provider's API. Nothing is rented.

```sh
npm install asap-vps    # Node 22 or newer
```

[Providers](#providers) · [What each can do](#what-each-provider-can-do) · [Creating a server](#creating-a-server) · [SSH](#logging-in-and-working-on-a-server) · [Host keys](#host-keys) · [Setup](#setting-a-server-up) · [Containers](#containers) · [Images](#images) · [Volumes](#volumes) · [Serverless](#serverless-endpoints) · [Cost](#cost) · [Errors](#errors) · [Types](#types) · [Platform notes](#platform-notes) · [Development](#development) · [Tests](#tests)

## Providers

| | Id | Environment | A server is | Stopped, it bills | Images | Volumes | Serverless |
|---|---|---|---|---|---|---|---|
| DigitalOcean | `digitalocean` | `DIGITAL_OCEAN_API_KEY` | a VM, with GPUs or without | in full | snapshots: copy, import | block; shared (NFS) | |
| Scaleway | `scaleway` | `SCW_SECRET_KEY`, `SCW_DEFAULT_PROJECT_ID` | a VM, with GPUs or without | its volumes and addresses | snapshots: copy, import | block; shared (in Paris) | CPU |
| Lambda | `lambda` | `LAMBDA_API_KEY` | a VM with GPUs | (no stop) | | shared | |
| RunPod | `runpod` | `RUNPOD_API_KEY` | a container, with GPUs or without | its volumes | | shared | GPU and CPU |
| Vast.ai | `vast` | `VAST_API_KEY` | a container with GPUs, on a marketplace | its disk | snapshots, in your registry | block, on one machine | |

`createProvider(id)` reads the key from the environment, and `createProvider(id, key)` takes it. It is typed by the id: `createProvider("lambda")` is a `LambdaCloud`, the class you can also make yourself (`new LambdaCloud(key)`). An id only known at run time gives a `Provider`, which has what they all have: servers, and the SSH keys that log in to them. For the rest, [ask](#what-each-provider-can-do).

```ts static
providersFromEnv();                      // every provider whose key is set
providersWith("images", "imageCopy");    // ['digitalocean', 'scaleway']: read from what each declares, nothing built
providersWith("volumes");                // ['digitalocean', 'runpod', 'vast', 'lambda', 'scaleway']
```

## What each provider can do

What a provider can do is a set of capabilities, each an interface. A class implements exactly the ones its platform has:

| Capability | Methods | Who has it |
|---|---|---|
| `compute` | `listOffers`, `createServer`, `getServer`, `listServers`, `deleteServer`, `waitForServer`, `waitUntilRunning`, `getServerCost` | all |
| `sshKeys` | `listSSHKeys`, `addSSHKey`, `deleteSSHKey` | all |
| `volumes` | `listVolumes`, `getVolume`, `createVolume`, `deleteVolume` | all |
| `restart` | `restartServer` | all |
| `power` | `stopServer`, `startServer` | all but Lambda |
| `logs` | `getServerLogs` | RunPod, Vast |
| `images` | `listImages`, `getImage`, `createImage`, `deleteImage` | DigitalOcean, Scaleway, Vast |
| `imageCopy`, `imageImport` | `copyImage`, `importImage` | DigitalOcean, Scaleway |
| `volumeAttach` | `attachVolume`, `detachVolume` | DigitalOcean (block volumes), Scaleway (block and shared) |
| `serverless` | `listEndpointOffers`, `listEndpoints`, `getEndpoint`, `createEndpoint`, `deleteEndpoint`, `requestEndpoint` | RunPod, Scaleway |

Each capability's facts are in `capabilities`, readable without building a provider (`PROVIDERS.runpod.capabilities`): what a server is, what a stop bills and does to the disk, which kinds of volume there are, in what sizes, and which of them can be attached to a server that runs. Code for any provider asks, and is typed by the answer:

```ts run
import { providersFromEnv, supports } from "asap-vps";

for (const cloud of providersFromEnv()) {
  if (!supports(cloud, "power")) continue;
  // typed: `cloud` has stopServer and startServer here
  console.log(cloud.id, "bills a stopped server's", cloud.capabilities.power.stoppedBilling);
}
```

`requireCapability(cloud, "images")` returns it or throws a `NotSupportedError` naming what is missing.

- Every call that names a record takes the record or its id: `deleteServer(server)`, `deleteServer("123")`. One of another provider's is refused.
- Every delete is idempotent: what is gone already is deleted.
- Every call that waits takes `{ timeoutMs?, intervalMs? }`, and one that runs out throws a `ProviderError` with the code `timeout`.
- Every record carries the platform's own as `raw`, typed per provider.

## Creating a server

A VPS and a GPU server are both servers: an offer's GPU fields say which. The options are the same on every provider, and mean the same there, whether the platform does it or the library does. What a provider cannot do for the server asked for is refused (`NotSupportedError`) before anything is rented, never dropped.

| Option | What it is |
|---|---|
| `offer` | What to rent: an offer of `listOffers`, or its id. |
| `region` | Where: one of the offer's `regions`, or a [`REGION_TYPES`](#regions) member the provider has. Default: where its volumes and its image are, else the offer's first region with stock. |
| `image` | What it boots: `"ubuntu24"`, `{ os: "ubuntu24", cuda: "12.8" }`, an image of the account's, or `{ id }`, the platform's own name for one. See [below](#images-by-the-librarys-names). Default: the provider's GPU image for a GPU, else Ubuntu 24.04. |
| `container` | A container to run. See [Containers](#containers). |
| `sshKeys` | The account's keys that log in, each as its record, or by its id, name, fingerprint or public key. One the account does not hold is refused. |
| `userData` | A script run once, as root, at the first start, by what its `#!` line names. On a VM cloud-init runs it, and takes its other formats too (`#cloud-config`); in a container the library does, before the command. |
| `diskGb` | The disk it has at the least: made that size, or, where an offer's disk is fixed, what the offer must have. |
| `mounts` | Volumes to mount, each at a path. See [Volumes](#volumes). |
| `tags` | Words to find it by (`server.tags`). |
| `providerOptions` | Fields of the platform's own create request, typed by it: what only that provider has. |

`createServer` returns at once, usually `pending`. `waitUntilRunning` waits until it runs and says where it is reached. `deleteServer` returns once the provider says it is gone and has let go of its volumes; one still there when the wait ends (5 minutes unless you say) is an error, since it may still bill.

### Offers

```ts static
await cloud.listOffers();                   // everything in stock, cheapest first
await cloud.listOffers({ kind: "cpu" });    // machines without GPUs
await cloud.listOffers({ gpus: ["H100"], gpuCount: 8, countries: ["US", "CA"] });
```

A query means the same on every provider: `kind`, `vendor`, `gpus`, `gpuCount`, `minVramGb`, `minVcpus`, `minMemoryGb`, `maxPricePerHour`, `countries`, `minCudaVersion`, `includeUnavailable`, `includeInterruptible`. Its values are the library's own, so the editor offers them, and anything else doesn't compile and is refused at run time.

- `gpus` takes the library's names (`"L4"`, `"H100"`, `"RTX 4090"`). A model it has no name for goes by the provider's own.
- `minCudaVersion` narrows to hosts whose driver runs that version, on the container platforms. A VM runs its image's driver, so VM offers aren't filtered.
- `countries` narrows each offer's `regions` to the ones there, so it is rented there. A country is an ISO 3166-1 alpha-2 code (`COUNTRY_TYPES`): `"GB"`, not `"UK"`. The list is the places allowed: an empty one allows none.

### Regions

Each provider names its places its own way (`tor1`, `fr-par-2`, `us-east-1`, `US-TX-3`). `REGION_TYPES` names them the same way everywhere: the country, the place in it as finely as the provider's own data says, and a number (`FRANCE_PARIS_2`, `CANADA_TORONTO_1`, `US_TEXAS_3`). Each provider translates the members it has, and its `region` options take only those and its own names:

| Provider | Its places | e.g. |
|---|---|---|
| DigitalOcean | its 16 open datacenters, and their 13 cities | `US_NEW_YORK_1` is `nyc1`; `US_NEW_YORK` is its first datacenter there |
| Scaleway | its 4 regions and their 10 zones | `FRANCE_PARIS_2` is `fr-par-2`; `FRANCE_PARIS` is the region `fr-par` (a server goes to its first zone with stock) |
| RunPod | its 34 data centers, by US state, by Montreal, else by country | `US_TEXAS_3` is `US-TX-3`; `ROMANIA_1` is `EU-RO-1` |
| Lambda | its 18 regions, by city or state, else by country | `US_VIRGINIA_1` is `us-east-1`; `JAPAN_OSAKA_1` is `asia-northeast-1` |
| Vast | none: each offer is one machine | say where by country, or by the offer's own `regions` |

- A region the provider doesn't have is a compile error, and so is a name of no place of its. Code typed for any provider takes any region, and the provider refuses one it lacks before anything is asked of the platform.
- What a record says of its place goes back in as it is: `offer.regions[0]`, `server.region`, `volume.region`.
- Each provider's places are listed in its `places.ts`, as its own API lists them, and its region types, countries and translation table are made from that list. `npm run places:check` compares it with what the provider says now.

### Images by the library's names

| `image` | RunPod, Vast, and any `container` | DigitalOcean | Scaleway | Lambda |
|---|---|---|---|---|
| `"ubuntu24"` | `ubuntu:24.04` | `ubuntu-24-04-x64` | `ubuntu_noble` (its GPU OS on a GPU type) | `ubuntu-24-04` |
| `{ os: "ubuntu24", cuda: "12.8" }` | `nvidia/cuda:12.8.2-base-ubuntu24.04` | `gpu-h100x1-base` (`gpu-h100x8-base` on an x8 size) | `ubuntu_noble_gpu_os_13_nvidia` | `lambda-stack-24-04` |

- **A container** gets NVIDIA's `base` image of that CUDA version's newest patch, on a host whose driver runs it (`minCudaVersion` defaults to it). Given nothing to run, it runs `sleep infinity`, so it stays up as a VM does.
- **A VM** gets the provider's GPU image of that Ubuntu: the one with the NVIDIA driver. What else it carries is the provider's, and the CUDA version asked for picks nothing there.
- **What no image exists for** is refused before anything is sent: a CUDA version NVIDIA does not publish for that Ubuntu, an Ubuntu the provider has no image of (DigitalOcean's NVIDIA image is 24.04 only), `cuda` on a machine without an NVIDIA GPU.
- `MACHINE_TYPES` and `CUDA_TYPES` are the same names as enums.

### Stop, start and restart

`stopServer`, `startServer` and `restartServer` return once it is done, the same on every provider that has them.

- `stopServer` returns once the server is stopped, `startServer` once it runs again; either is a no-op where it already is so. No stock to come back to is a `CapacityError`, and the server stays stopped.
- `restartServer` returns once the server was seen not to run and runs again. Where the status never shows the reboot (a Lambda instance reads as active throughout), that is once it has read as running for thirty seconds. When it matters that the machine really booted again, ask the machine.
- What a stop does to the server's own disk is `capabilities.power.disk`: `'kept'`, or `'wiped'` on RunPod, where what must stay goes on a volume.

## Logging in and working on a server

A server created with `sshKeys` says where its sshd is, and whom to log in as (`server.ssh`), a VM or a container. `RemoteMachine.connect` takes the server and the private key:

```ts on="compute"
import { createProvider, createSSHKeyPair, RemoteMachine } from "asap-vps";

const cloud = createProvider("runpod");
const { publicKey, privateKey } = await createSSHKeyPair(); // RSA 2048, in memory: nothing is written to disk
const key = await cloud.addSSHKey(publicKey, "worker"); // the same key again returns this registration
const [offer] = await cloud.listOffers({ kind: "gpu" });
const server = await cloud.waitUntilRunning(await cloud.createServer({ name: "worker-1", offer, sshKeys: [key] }));

const machine = await RemoteMachine.connect(server, { privateKey });
console.log((await machine.run("nvidia-smi -L")).stdout); // as the login; an exit other than 0 throws RemoteCommandError
await machine.sudo("apt-get update"); // as root: as it is for a root login, through sudo for any other
await machine.writeFile("/etc/app.env", "PORT=8080\n", { mode: "600" });

// not only root: a user of its own, its keys, and sudo if you say so
const deployKeys = await createSSHKeyPair();
await machine.addUser("deploy", { publicKeys: [deployKeys.publicKey], sudo: true });
const deploy = await machine.as("deploy", { privateKey: deployKeys.privateKey });
console.log((await deploy.run("whoami")).stdout); // deploy
await deploy.close();
await machine.close();
```

| Method | What it does |
|---|---|
| `RemoteMachine.connect(server, { privateKey, username?, hostKey?, retry? })` | A session to a running server, or to an `{ host, port?, username? }` given as it is, as the server's own login unless `username` names another. `hostKey` says [which machine it must be](#host-keys). A server's first login is tried for three minutes, since its SSH server may still be coming up. |
| `run(command, { cwd?, env?, stdin?, check? })` | The command as the login: `{ stdout, stderr, code }`. An exit other than 0 throws `RemoteCommandError` unless `check` is false. A `cwd` that is not there ends the whole command. |
| `sudo(command, o?)` | The command as root: as it is where the login is root, through passwordless `sudo` where it is not. |
| `os()` | What it runs: `{ id, version, family }`. |
| `readFile`, `writeFile`, `mkdir` | A text file, as it is, with `{ mode?, owner?, sudo? }`. The text goes over the session's input, never into a command line. With a `mode`, the file is closed to everyone but its writer before the text goes in. |
| `upload(local, remote, o?)`, `download(remote, local)` | A file or a directory over SFTP. |
| `addUser(name, { publicKeys?, sudo?, shell? })` | Makes a user, or brings an existing one to what is asked: a home, no password, the keys that log in as it, and with `sudo: true` passwordless root (`sudo: false` takes it back). Done again, it changes nothing. |
| `authorizeKeys(publicKeys, user?)` | Adds keys to the ones that log in as `user` (default: the login itself), each once. |
| `as(name, { privateKey })` | A second session to the same machine as another user. |
| `hostKey` | The host key the machine showed: `{ type, fingerprint, publicKey }`. |
| `ssh` | The session itself (node-ssh's `NodeSSH`), for what this has no word for. |

A session finds out by itself that its machine is gone: switched off, deleted, or out of reach since this computer slept or changed networks. After eighty seconds without an answer it ends, and the command on it throws `RemoteCommandError` with `code` null and no `signal`, since nobody heard how it ended.

### Host keys

A machine says who it is by its host key. A session with none named trusts whoever answers at the address with your commands, files and environment. So keep the key the machine showed the first time, and name it from then on:

```ts on="compute"
import { createProvider, HostKeyError, RemoteMachine } from "asap-vps";

const cloud = createProvider("digitalocean");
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
  console.error(`expected ${e.expected}, seen ${e.seen.fingerprint}`); // refused before any login, and not tried again
}
```

- **When it changes.** A server keeps its host key as long as it keeps its disk: through a restart, and through a stop and a start. Where a stop wipes the disk (`capabilities.power.disk` is `'wiped'`: RunPod, whose restarts wipe it too), the container makes a new one each time it starts, so connect with none named then, and keep the new one.
- **Which one it is.** A machine commonly has a host key of each type, and shows its Ed25519 one. Any of them can be named by its public key, whose type the session then asks for. A fingerprint does not say its type, so it must be that of the key shown: `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` prints it on the machine.
- **The first login** can be held to a key too, where you give the machine one you know: cloud-init's [`ssh_keys`](https://docs.cloud-init.io/en/latest/reference/modules.html#ssh) in a VM's `userData`.
- **An image with host keys in it** gives them to every container made from it, so they say which image a container is of, and not which container it is. A VM's image does not: cloud-init makes new ones on each server.
- `as()` holds its session to the host key of the first. `ServerProvisioner` takes a `hostKey` too, and returns the one it saw.

### How the login keys get in

That is the platform's business, and the library's where it has none:

| Provider | Login | Where | How |
|---|---|---|---|
| DigitalOcean | `root` | port 22 | DigitalOcean, at the create |
| Scaleway | `root` | port 22 | Scaleway, at every boot: every key of the Project besides the ones named (`capabilities.sshKeys.scope` is `'account'`) |
| Lambda | `ubuntu`, which has sudo | port 22 | Lambda takes the first; the library adds the others at the first boot. At least one must be named |
| RunPod, Vast | `root` | the public port mapped to its 22 | an SSH server the library starts in the container, before its command: OpenSSH, exactly the keys named, no password |

On RunPod and Vast, that SSH server hands over to what the container runs, which must be known. An image named by the library is kept up. With an image of your own, name its `entrypoint`, or a `command` that is the whole command line ([Containers](#containers)); with neither the create is refused before anything is rented. The image must start as root, and have `sshd` or a package manager to install it with; where neither holds, the container does not start, and its log says why.

## Setting a server up

What a fresh machine is commonly given is a function each, on Debian and Red Hat family systems. Every one throws when any of its commands fails:

```ts
import { configureFirewall, installCertificate, installDocker, installNode, installPackages, RemoteMachine } from "asap-vps";

const machine = await RemoteMachine.connect({ host: "203.0.113.7" }, { privateKey: process.env.PRIVATE_KEY! });
await installPackages(machine, ["git", "nginx"]); // waits for the updates a fresh machine runs by itself
await installDocker(machine);
await installNode(machine, "22"); // or "lts", or an exact version: the official build, its checksum checked
await installCertificate(machine, { cert: "...", key: "...", certPath: "/etc/ssl/app/cert.pem", keyPath: "/etc/ssl/app/key.pem" });
await configureFirewall(machine, [{ port: 80 }, { port: 443 }]); // nothing else gets in, but the port you came in by
await machine.close();
```

`ServerProvisioner` does the whole run on any provider: a fresh key, the server, the login, your steps in order. If anything fails, it deletes the server again:

```ts on="compute"
import { createProvider, installNode, ServerProvisioner } from "asap-vps";

const cloud = createProvider("lambda");
const [offer] = await cloud.listOffers({ kind: "gpu" });
const { server, sshKeyData, setupResults } = await new ServerProvisioner(cloud).provision({ serverOptions: { name: "worker-1", offer } }, (pipeline) => {
  pipeline
    .addStep("node", (machine) => installNode(machine, "22"))
    .addStep("gpu", (machine) => machine.run("nvidia-smi -L"));
});
console.log(server.ssh, sshKeyData.publicKey, setupResults);
```

- A step is a name and a function of the machine. It fails by throwing; what it returns is its result's `output`.
- The result's `hostKey` is the key the server showed: name it when you log in to it again ([Host keys](#host-keys)).
- `deleteOnFailure: false` keeps a server whose setup failed. It comes back in the `ProvisionError`, with the key that logs in to it, and so does one that could not be verified deleted.
- The key it registers is deleted from the account at the end, but on Scaleway, where that would lock the server out at its next boot: it is kept and returned as `providerKey`, for you to delete once the server is gone.

## Containers

`container` runs one image the same way on every provider. On RunPod and Vast it is the server itself; on a VM, Docker runs it from the first boot on, its GPUs passed through.

```ts static
await cloud.createServer({
  name: "inference", offer, sshKeys: [key],
  container: {
    image: "ghcr.io/acme/worker:1",         // or a name of the library's: { os: "ubuntu24", cuda: "12.8" }
    env: { MODEL: "llama-3-8b" },
    entrypoint: ["/opt/worker/start"],      // in place of the image's own (default: the image's)
    command: ["serve", "--port", "8000"],   // what the entrypoint is given
    ports: ["8000/tcp"],                    // <port>/<tcp|udp|http>: a bare port is tcp
    registryAuth: { username: "bot", password: process.env.GHCR_PULL_TOKEN! }, // a token that can only pull
    minCudaVersion: "12.8",                 // the least the host's driver must run, on RunPod and Vast
  },
});
```

What it runs:

- `command` is what the image's entrypoint is given, in place of the image's default command.
- `entrypoint` takes the place of the image's. As with `docker run --entrypoint`, the image's default command goes with it: what runs is `entrypoint` and then `command`, and nothing of the image's. `[]` is no entrypoint at all, so `command` is the whole command line.
- With `entrypoint` named, that is the same command line on every provider, whatever else the server is given. With `command` alone one thing differs: on RunPod and Vast, `sshKeys` and `userData` have the library start something first, which takes the place of the image's entrypoint (the library cannot read it), so `command` is the whole command line there.
- With neither, an image named by the library is kept up.

On a VM:

- Docker is installed where the image has none (with an NVIDIA GPU, the NVIDIA container toolkit too).
- It runs as the container `asap-vps` (`docker logs asap-vps`), restarts with the machine, publishes its ports on the host, sees the server's volumes at the same paths, and keeps its environment in a root-only file.
- The registry login is in the server's user data, which the account and the server can read: use a pull-only token.
- Your own `userData` still runs, first.

Refused before anything is rented: an env name a shell cannot take, a value with a line break, a port that is none, an entrypoint that names no program.

## Images

Capture a set-up server, so the next one boots with everything installed:

```ts run on="imageCopy"
import { createProvider } from "asap-vps";

const cloud = createProvider("scaleway");
const [offer] = await cloud.listOffers({ kind: "cpu" });
const [here, there] = offer.regions;

const golden = await cloud.createServer({ name: "golden", offer, region: here });
await cloud.waitUntilRunning(golden);
await cloud.stopServer(golden); // for a consistent disk
const image = await cloud.createImage(golden, { name: "golden-v1" }); // waits until it can boot
const copied = await cloud.copyImage(image, [there]); // a snapshot boots only where it is
const next = await cloud.createServer({ name: "web-1", offer, region: there, image: copied });

await cloud.deleteServer(next);
await cloud.deleteServer(golden);
await cloud.deleteImage(image); // and its copies
```

- `importImage({ name, url, region })` brings in a disk image built elsewhere (Packer, a distribution's cloud image). One that can't be read, or outlasts its wait, is deleted and its failure thrown.
- `listImages()` returns every image of the account, not just yours: pick yours by name.
- **DigitalOcean** copies natively, and fetches an import itself: raw, qcow2, vhdx, vdi or vmdk (gzip or bzip2 too), under 100 GB, from a host that answers HEAD. It needs cloud-init and BIOS boot.
- **Scaleway** has no copy of its own, so both go through Object Storage, which needs the API key's access key (`SCW_ACCESS_KEY`). A copy is an image of its zone, tagged with its source: `createServer` boots it for the source's id, and `deleteImage` deletes it with the source. Only a root disk is copied. An import is a QCOW2 (unencrypted, no backing file, at most 1 TB) with cloud-init and UEFI boot; an Ubuntu cloud image lets no key log in as root, so boot it with the user data `#cloud-config\ndisable_root: false`.
- **Vast** keeps no images: give it a registry (`createProvider("vast", { apiKey, snapshots: { server, repository, username, password } })`) and its snapshots go there, boot on any machine, and are pulled with the same login. `deleteImage` deletes through the registry's API, which Docker Hub and ghcr.io don't allow; a Scaleway registry is deleted through Scaleway's own.

## Volumes

Storage that outlives the servers that mount it. Make it where the server will be, and name it in `mounts`: it is at its path when the server starts. `deleteServer` leaves it, and it bills until `deleteVolume`.

```ts run on="volumes"
import { createProvider } from "asap-vps";

const cloud = createProvider("vast");
const key = await cloud.addSSHKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKd0 laptop", "laptop");
const [offer] = await cloud.listOffers({ kind: "gpu" });

const weights = await cloud.createVolume({ name: "weights", region: offer.regions[0], sizeGb: 50 });
const trainer = await cloud.createServer({ name: "trainer", offer, sshKeys: [key], mounts: [{ volume: weights, path: "/data/weights" }] });
await cloud.deleteServer(trainer);
await cloud.deleteVolume(weights);
```

A volume is in one place, and a server is placed where its volumes are. It is either a block device one server holds, or a filesystem many servers mount at once: its `shared` says which. Where a platform makes both, `shared: true` asks for the filesystem.

| Provider | A volume is | Kind | Default path | Size |
|---|---|---|---|---|
| DigitalOcean | Block Storage | block | `/mnt/<name>`, dashes as underscores | 1-16384 GB |
| DigitalOcean | a Network File Storage share (nyc2, ams3, atl1, ric1, mkc1, mem1), in the region's default VPC | shared | `/mnt/<name>` | 50-32768 GB |
| Scaleway | Block Storage | block | `/mnt/<name>` | from 1 GB |
| Scaleway | a File Storage filesystem (Paris), on types that mount one (POP2, L4, L40S, H100, ...) | shared | `/mnt/<name>` | 25-50000 GB |
| Lambda | a filesystem, mounted under /home, /lambda/nfs or /data | shared | `/lambda/nfs/<name>` | grows as it fills |
| RunPod | a network volume, up to 4 a pod | shared | `/workspace` | 10-4096 GB |
| Vast | storage on one machine (`machine:<id>`), one volume an instance | block | `/data` | from 1 GB |

- Where the platform only attaches a disk, the library mounts it from the first boot on, and formats a new one ext4.
- DigitalOcean and Scaleway also attach a volume to a server that runs (`attachVolume`, `detachVolume`), which is then the server's to mount: a block volume on both, a shared one on Scaleway alone. `capabilities.volumeAttach` says it, as `{ block, shared }`. A share of DigitalOcean's is refused: any droplet of its VPC mounts it over the network.
- `vast.offersOn(volume.region)` finds what a volume's machine offers, to rent there again.

## Serverless endpoints

An endpoint runs one image behind an HTTPS URL, from zero workers (nothing billed while idle) up to a cap. The image serves plain HTTP on `PORT`; it needs no platform SDK.

```ts run on="serverless"
import { createProvider } from "asap-vps";

const cloud = createProvider("runpod");
const [offer] = await cloud.listEndpointOffers({ kind: "cpu" }); // priced per hour while a worker runs
const endpoint = await cloud.createEndpoint({ name: "whoami", container: { image: "traefik/whoami" }, port: 80, offer, maxWorkers: 2 });
const response = await cloud.requestEndpoint(endpoint, "/api"); // the account's key added, a cold start waited out
console.log(response.status);
await cloud.deleteEndpoint(endpoint); // its workers stop with it
```

- `requestEndpoint` sends your key only to the platform's own host and never follows a redirect. It waits out a cold start up to `timeoutMs` (default 5 min).
- **RunPod**: load-balancing endpoints on a GPU type of a serverless pool, or a CPU flavor of 2 or more vCPUs. The worker answers the health check (`/ping`) on `PORT`. Seen live: an idle endpoint kept its worker for 15 minutes despite `idleTimeoutSeconds: 5`; `deleteEndpoint` is what stops it.
- **Scaleway**: Serverless Containers, CPU only, each in a namespace made for it and deleted with it. Images come from any public registry or the Project's own. An idle instance stops after 15 minutes.

## Cost

Every offer and server has `pricePerHour` (USD, for the whole machine) and `billing`: how its provider counts time. A server's cost is the time since its current run began billing, counted the provider's way:

```ts static
await cloud.getServerCost(server);                       // { usd, pricePerHour, from, to, billedSeconds }: the run so far
await cloud.getServerCost(server, Date.now() + 3.6e6);   // or up to a given time
estimateCost(offer.pricePerHour, 0, 90_000, offer.billing); // a 90 s job, before renting: billed 90 s on DigitalOcean, 2 min on Lambda
```

| Provider | Counted | A run bills from | While stopped |
|---|---|---|---|
| DigitalOcean | per second, at least 60 s or $0.01; of a bundled CPU plan, at most 672 hours of a calendar month | its creation, until deleted | the run goes on (bills in full) |
| Scaleway | per minute with a GPU (RENDER-S per hour), per hour without | its last change of state | `null` (only volumes and addresses bill) |
| RunPod | per second | its last start | `null` (only its volumes bill) |
| Vast.ai | per second | the rental's start; a stop and start doesn't move it, so the estimate is then an upper bound | `null` (only the disk bills) |
| Lambda | per minute | its first passed health check | no stop |

- DigitalOcean caps the month of its bundled CPU plans alone: a GPU droplet and a v5 one (`g5-`, `s5-`) bill every hour. An offer with the cap has it as `billing.monthlyCapSeconds`.
- The cap is a calendar month's (UTC), and an estimate applies it month by month. So price a job of weeks from the day it starts, not from 0.
- Estimates cover the server's rate only. Disks, bandwidth and addresses bill on top, and the invoice is the truth.

## Errors

| Error | Means |
|---|---|
| `CapacityError` | No stock for this offer or region right now: try another. |
| `QuotaError` | An account limit or balance. |
| `AuthError` | The key was refused. |
| `NotFoundError` | There is no such thing. |
| `NotSupportedError` | The provider can't do this. It is refused before anything is rented. |
| `TransportError` | No answer at all, or one cut off. |

- All but `TransportError` extend `ProviderError`, whose message starts with the provider's id.
- A create that fails after making something deletes what it made. If that delete fails too, the error's `code` is `left_behind`, and it names what is left: that bills until you delete it.
- A wait that runs out has the code `timeout`, and says what the server still was.
- `isRetriable(e)` says whether a failure is safe to try again as it is: a read or an idempotent request that got no answer or a temporary error, or a rate limit.
- A create is never retriable after a server error or a lost answer, because it may already have made a billed machine: look for it by its name.

## Types

The options and records are the same shapes everywhere, each typed by the platform it is used on (`CreateServerOptions<RunPodTypes>`), so what a platform does not have does not compile:

```ts error
import { createProvider } from "asap-vps";

const lambda = createProvider("lambda");
lambda.stopServer("id"); // Lambda has no stop
await lambda.createServer({ name: "worker-1", offer: "gpu_1x_a10" }); // and its launch takes an SSH key
await createProvider("digitalocean").createVolume({ name: "models", region: "france_paris", sizeGb: 50 }); // DigitalOcean has no place in Paris
await createProvider("runpod").createVolume({ name: "models", region: "US-TX-3", sizeGb: 50, shared: false }); // RunPod makes shared volumes alone
```

Code typed for any provider (`Provider`, `ICompute`) sees every option and every name, and each provider refuses at run time what it does not have. `src/Providers/typing.spec.ts` holds these types to the compiler.

## Platform notes

The behaviors that shape the primitives. Each is a test in `src/Providers/<Platform>/*.spec.ts`, checked against the provider's API reference (2026-09-29).

<details>
<summary><b>DigitalOcean</b></summary>

- GPU droplets are listed only with `?type=gpus`, so `listServers` reads whichever lists `kind` asks for.
- For seconds after a key is added, the key list doesn't show it, and the duplicate check lets it in again (seen live):
  - `createServer` sends key ids and MD5 fingerprints without looking them up.
  - `addSSHKey` remembers its own registrations for a minute. Another process may still register the same key twice in that window.
- A droplet takes one action at a time, its create included. An action asked for meanwhile gets a 422 "pending event" and is asked again until the wait ends.
- `stopServer` shuts the droplet down cleanly, and powers it off only if that fails:
  - The whole of it has thirteen minutes: the shutdown three of them, and never more than half the time you give it.
  - A power-off DigitalOcean refuses because a slow shutdown finished meanwhile is no failure.
- `startServer` and `restartServer` read the droplet first, and again once their action is done: one that is on is not powered on again, and one that is off is not rebooted.
- 8-GPU sizes boot the 8-GPU image.
- Volumes:
  - A droplet attaches volumes of its region that no droplet holds.
  - `createVolume` formats them ext4. DigitalOcean mounts one by itself on the first droplet it is ever attached to, and on no other (seen live), so the library mounts it, at its mount's path or at `/mnt/<name>` with dashes as underscores (`models-v2` is `/mnt/models_v2`, the volume's `mountPath`).
  - Deleting a droplet detaches its volumes a while after it is gone: `deleteServer` waits for that.
  - An attached volume can't be deleted. The volume list lags a create by seconds; `getVolume` doesn't.
- A droplet's tags take no slash or space, so what it mounts where is kept in one as hex.

</details>

<details>
<summary><b>Scaleway</b></summary>

- Instance API v1.
- `SCALEWAY_ENDPOINTS` lists every endpoint called, with its page of [the API reference](https://www.scaleway.com/en/developers/api/instance/v1).
- `npm run scaleway:spec` holds them to Scaleway's OpenAPI specs.
- Every call is zonal: a server and an image are named `zone/<uuid>` (`zonedId`, `parseZonedId`).
- A server is created powered off. `createServer` sets its user data (a `PATCH` of the `cloud-init` key, as `text/plain`), then powers it on.
- A type in `shortage` is refused as a `CapacityError`, and the server made for it is deleted.
- A GPU type boots from Block Storage (`sbs_volume`, sized by `diskGb`):
  - `terminate` only detaches that volume, which bills until deleted, so `deleteServer` deletes it once detached.
  - A stopped server has no `terminate`, so it is deleted directly, volumes included.
- `poweroff` releases the slot, so `startServer` needs stock again.
- Stock is `available`, `scarce` or `shortage` per type and zone; `shortage` leaves the zone out of an offer's `regions`.
- Prices are in euros, converted by `eurToUsd` (default 1.15); the euro price stays in an offer's `raw`.
- SSH keys belong to a Project, and Scaleway applies every key of the Project to every server at every boot. `sshKeys` must be keys of the Project, and can't exclude the others.
- Creating anything needs the Project (`projectId`, `SCW_DEFAULT_PROJECT_ID`): the library never guesses one.
- Images are zone-bound snapshots, and `deleteImage` deletes the snapshots too.
- Volumes are Block Storage, named `zone/<uuid>`:
  - A server is created with them attached after its image's own volumes, and carries a tag for each (`asap-vps-volume:<uuid>=<path>`). Scaleway only attaches a volume: the library's first-boot script mounts it, and formats one nobody has used.
  - `deleteServer` keeps them, and `createImage` leaves them out.
  - A zoned volume id fixes the zone of a create that names none.
- GPU quota starts at 0: `QuotaError` until the account's identity is verified, or support lifts it.

</details>

<details>
<summary><b>RunPod</b></summary>

- MIG slices are GPU types of their own, named card and profile (`RTX PRO 6000 MIG 1g.24gb`), so asking for a card never rents a slice.
- Pods take no UDP.
- SSH:
  - RunPod's own SSH setup authorizes every key on the account, and works only in images built for it.
  - So `sshKeys` starts the library's SSH server instead (as the pod's entrypoint, ahead of its command), with exactly the keys named, and exposes `22/tcp`.
  - `server.ssh` is the pod's public address and the port mapped to it.
  - The keys are sent as `PUBLIC_KEY` too, so `container.env.PUBLIC_KEY` can't be given with `sshKeys`.
  - To use an image's own SSH setup instead, leave `sshKeys` out: `providerOptions: { startSsh: true }`, with `env: { PUBLIC_KEY }` and `ports: ["22/tcp"]` in the container.
- A pod reads as running before RunPod has published its ports (seen live: running 2 s after the create with no port mappings; its ports and its SSH endpoint together within the next 40 s):
  - `waitUntilRunning` returns a pod only once every port it exposes has its public one and, where it is to be logged in to, its SSH endpoint. What it returns is what `RemoteMachine.connect` takes.
  - An `http` port counts once RunPod lists it: it is reached through RunPod's proxy by its own number, and may have no public port.
  - `getServer` and `listServers` show the pod as RunPod does, ports or not.
- A stopped pod can resume without its GPU: `startServer` then stops it again and throws `CapacityError`.
- A pod rented by an offer goes to the offer's first data center with stock, as on every provider:
  - Where that one can't place it (nothing free of what was asked, no host that runs the CUDA asked for), the offer's next is tried before the create fails.
  - A `region`, or a network volume, pins it.
- A pod mounts up to 4 network volumes, or a disk of its own that a stop keeps (`providerOptions: { mounts: { persistent: { size, path } } }`), never both. Its container's disk is wiped by a stop.
- RunPod has no tags: a pod's are kept in its environment (`ASAP_VPS_TAGS`).
- A registry login's username and password are write-only, with no update: a new password is stored as a new login.

</details>

<details>
<summary><b>Vast.ai</b></summary>

- Offers:
  - A search returns at most 64 offers, so `listOffers` asks Vast for the vendor, the models' compute capability and the countries, then pages by price.
  - Vast's search returns a part of the market, not all of it (seen live 2026-10-12: 243 offers worldwide read to the end, 3 of them in Japan; a search of Japan alone gave 25). So what you ask for is searched for, not filtered out of that part afterwards.
  - Paging is by price alone: past 64 offers at one exact price, the rest at that price are skipped, but no dearer offer is. A model filter avoids such a tie.
  - Each offer is one machine, whose `regions` are its `machine:<id>` and its location. A `region` asked for must be one of the offer's.
  - An interruptible offer's id carries its bid.
- Ports are mapped to random public ports: read them from the server's `ports`.
- SSH:
  - `sshKeys` starts the library's SSH server in the container (as its entrypoint, ahead of a `userData` script and its command) and maps its port 22.
  - `server.ssh` is the machine's address and that port. `waitUntilRunning` returns an instance once each port it was launched to expose is mapped.
  - An instance launched in Vast's own `ssh` mode reports Vast's proxy instead; one launched with `sshKeys` has none (seen live), and is never given one.
  - `providerOptions.runtype` is Vast's own launch mode, and can't be given with `sshKeys`.
- Vast has no tags: an instance's are kept in its environment (`ASAP_VPS_TAGS`).
- Price:
  - An offer's `pricePerHour` counts 8 GB of disk; an interruptible offer's is its minimum bid, with no disk.
  - The disk (`diskGb`) bills on top, at the machine's `raw.storage_cost` (USD per GB per month, billed hourly over 720 hours).
  - 100 GB at $0.20 is about $0.028 an hour: as much as a cheap GPU.
  - A server's own `pricePerHour` includes its disk.
- A container's `env` values can't contain spaces or quotes, nor can a `registryAuth`'s parts: Vast takes the login as one string of `docker login` arguments.
- A bad key is answered 404, not 401.
- Volumes:
  - Storage on one machine, rented from that machine's storage offer.
  - Names hold only letters, digits and underscores, at most 64.
  - One per instance, set when it is rented. A volume on another machine, or held by another instance, is refused before anything is rented.
  - It lives until deleted, or until its host's listing ends (`raw.end_date`).
  - A deleted instance keeps its volume `in-use` for about 30 s; `deleteServer` waits for that.
  - Vast's single read of an instance doesn't show its volume, so `getServer` reads it from the instance list.
  - Network volumes, withdrawn in July 2026, are left out of `listVolumes`.
- Snapshots (`snapshots`):
  - The instance goes in the call's URL only (an `id` in the body too is a 400).
  - The repository needs its registry's host (without it, Vast pushes to Docker Hub) and no tag: Vast appends its own (`instance_<id>_at_<time>`).
  - The image keeps the instance's command.
  - Scaleway's registry refuses every manifest DELETE through the Registry API (checked 2026-10-07).

</details>

<details>
<summary><b>Lambda Cloud</b></summary>

- Exactly one SSH key at launch: the first of `sshKeys`. The library adds the others to `ubuntu` at the first boot, through cloud-init.
- Names are at most 64 characters; tag keys are 2-55 characters (`a-z 0-9 - :`, starting with a letter).
- Filesystems are mounted at launch only, never on a running instance, by any number of instances of their region. One in use can't be deleted, and Lambda clears it a while after its instances are gone: `deleteServer` waits for that.
- Lambda reads filesystems only as a list, so `getVolume` looks one up in it.

</details>

## Development

```
src/types.ts                    the shared shapes: offers, servers, images, volumes, create options, SSH, and PlatformTypes, one platform as types
src/capabilities.ts             the capability interfaces, their traits, supports() / requireCapability()
src/errors.ts, constants.ts     the typed errors; the enums (MACHINE_TYPES, CUDA_TYPES, COUNTRY_TYPES, REGION_TYPES)
src/Core/BaseProvider.ts        what every provider shares: waits, verified deletes, cost, and the one reading of what a caller asks for (a record or its id, an offer, a region, an image, a container and how it starts, mounts, a volume's kind and size)
src/Core/RemoteMachine.ts       a machine behind SSH, whichever provider rented it: commands, files, users
src/Core/setup.ts               what a fresh machine is commonly given: packages, Docker, Node, a firewall, a certificate
src/Core/SetupPipeline.ts       named steps on a machine; ServerProvisioner.ts rents one, logs in and runs them
src/Core/utils/                 pure helpers: http (ApiClient), offers, gpus, cost, images, container (a VM's, a container's start), mounts, ssh (key formats), sshd (a container's SSH server, users), async
src/Providers/<Platform>/       one folder per platform:
    <Platform>.ts                 the provider class: its capabilities, implemented from the two below
    api.ts                        its API client: auth, what counts as success, its errors as typed errors (toError)
    mappers.ts                    its records as asap-vps's (toServer, toOffer, ...), status words, billing, enum names
    types.ts                      its wire format, its params, and <Platform>Types: the platform as types
    endpoints.ts                  every endpoint it calls, with its operation and reference page
    places.ts                     its places as its own API lists them: what its region types and translation table are made from
src/Providers/registry.ts       every provider by id, typed
src/testing/                    fakes of each platform's REST API, the contract and lifecycle suites, live-run safety
```

Specs sit next to the code they test.

**Adding a provider**

1. Make a folder `src/Providers/<Platform>/` with the files above.
2. Describe it in a `<Platform>Types` bundle (`PlatformTypes`): its own records (what each record's `raw` is), the regions and images it has of the ones the library names, the create options it cannot do without, and what its volumes and endpoints take.
3. List its places in `places.ts`, as its API lists them, each with its country and its `REGION_TYPES` members (adding members it needs). Its bundle's `region`, `regionName` and `country` come from that list (`RegionPick`), and so does its translation table (`regionTable`), which `satisfies EnumsOf<<Platform>Types>`: a name for every region and image its options offer, and no other. Add a reader of the same listing to [scripts/places-check.ts](scripts/places-check.ts).
4. Extend `BaseProvider<<Platform>Types, <Platform>Api>` and declare its capabilities as a `const` descriptor: `compute` and `sshKeys`, which every provider has, and what else its platform does. The base reads what a caller asks for (`offerOf`, `placeOf`, `imageOf`, `containerOf`, `mountsOf`, `volumeOf`, ...), so an option means the same there as everywhere.
5. `implements ProviderCapabilities<<Platform>Types, typeof CAPABILITIES>`: the compiler then asks for every method of every capability declared.
6. Write a fake of its API in `src/testing/fakes`, and add it to `src/testing/subjects.ts` and `PROVIDERS`. The docs' examples then run on it too.

The contract suite (`src/Providers/contract.spec.ts`) and the lifecycle suite then hold it to the same behavior as every other provider.

**Adding a capability** (object storage, firewalls, ...)

1. Add an interface in `src/capabilities.ts`, its traits in `CapabilityTraits`, an entry in `CapabilityInterfaces`, and its methods in `CAPABILITY_METHODS`.
2. Implement and declare it on the providers whose platforms have it.

## Documentation site

- [`site/`](site) holds the documentation: markdown pages in [`site/src/content`](site/src/content), built with [esbuild](https://esbuild.github.io).
- Every push to `master` publishes it to [GitHub Pages](https://visgotti.github.io/asap-vps/).

- Every `ts` block is a [Monaco](https://microsoft.github.io/monaco-editor/) editor with the library's real declarations: completions, hovers and errors as in your own editor.
- A block's info string says what it is:

| Info string | What it does |
|---|---|
| `ts run` | A **Run** button executes it in a Web Worker, against the fakes, on a virtual clock. Nothing leaves the page. |
| `ts run on="volumes"` | One program for every provider with that capability (`compute`: every provider). A picker changes the id its `createProvider("...")` names, and the check compiles and runs it on each. |
| `ts` | Type-checked. |
| `ts error` | Must fail to compile: it shows what the types refuse. |
| `ts static` | Highlighted only. |

```
npm run docs:install   # once: the site has its own dependencies
npm run docs:dev       # build, serve on http://localhost:8765, rebuild on change
npm run docs:build     # site/dist
npm run docs:check     # type-check every block of every page and of this README; run each `run`; require each `error` to fail
```

- `docs:check` is the docs' test suite; `site/scripts/e2e.mjs` repeats it in headless Chrome against the built site.
- [.github/workflows/docs.yml](.github/workflows/docs.yml) runs the check and the build on pull requests that touch `site/` or `src/`, and deploys `master`.

## Tests

| Command | What it does |
|---|---|
| `npm test` | Every spec, against fakes of the providers' APIs: no account, no key, nothing rented. |
| `npm run test:coverage` | The same with coverage of the library. Fails below 90% of statements, branches, functions or lines, or below 100% on any Scaleway file. |
| `npm run test:ssh` | Holds `RemoteMachine` to a real session: logins, host keys, commands, files, SFTP. It starts this machine's own `sshd` on 127.0.0.1 with a host key, a key list and a port of its own, then stops it. Costs nothing. |
| `npm run api:spec` | Holds each provider's endpoint table to the live OpenAPI specs and reference pages ([scripts/api-spec-check.ts](scripts/api-spec-check.ts)). |
| `npm run scaleway:spec` | Holds the Scaleway provider to Scaleway's OpenAPI specs: endpoints, enums, fields and reference pages (`-- --live` also reads the public catalog). |
| `npm run places:check` | Holds each provider's `places.ts`, and `COUNTRY_TYPES`, to their sources now ([scripts/places-check.ts](scripts/places-check.ts)): DigitalOcean's, RunPod's and Lambda's own listings, Scaleway's own list (its Go SDK's), a new sample of Vast's offers, and ISO's list. Read-only, and it rents nothing. A place added, gone or changed fails; what the data leaves out is listed. A provider without its key is skipped (`-- runpod lambda` checks those only). |

- CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs a type-check, the build and `test:coverage` on Node 22 and 24 for every pull request. `master` takes only pull requests whose runs all passed.
- CI runs on GitHub's runners, or on the self-hosted ones the repository variable `CI_RUNS_ON` names. A fork's pull request never runs on those.
- [.github/workflows/places.yml](.github/workflows/places.yml) runs `places:check` every Monday, by hand, and on a pull request that changes what it compares. A failed scheduled run is mailed by GitHub, and the report is on the run's page.
- The shell scripts the library sends to a machine (a container's SSH server, a user and its keys) are run for real in `npm test`, under `sh` and `dash`.
  - They run against stand-ins for the tools that would change a system ([sshd.spec.ts](src/Core/utils/sshd.spec.ts)).
- Each provider's API client refuses a request its endpoint table (`endpoints.ts`) doesn't describe, before sending it, so every test that drives a provider holds it to the table.
- A call that departs from the spec is sent as the platform's own CLI sends it, or as seen live, and its entry says which.

### Live tests

The `*.live.spec.ts` suites take every method of each provider through the real API. They rent real servers, so each runs only when asked, one suite at a time.

- Keys come from `.env.test` (copy `.env.template`), falling back to `~/.config/asap-vps/credentials.env`.
- [docs/GPU_PROVIDER_SETUP.md](docs/GPU_PROVIDER_SETUP.md) says where each key comes from.

```sh
npm run test:live -- all --free                          # every check that rents nothing, on every provider
npm run test:live -- runpod vast                         # every suite of two providers
npm run test:live -- scaleway-cpu ScalewayCpu            # one suite: Scaleway's whole lifecycle on a STARDUST1-S Instance (cents)
npm run test:live -- digitalocean-vps DigitalOceanVps    # DigitalOcean as a VPS host: one s-1vcpu-1gb droplet (cents)
npm run test:live -- lambda LambdaCloud --max-price 1.5  # a dearer GPU than $1 an hour
```

| Argument | What it does |
|---|---|
| a target | Which suites run. `digitalocean`, `runpod`, `vast`, `lambda` or `scaleway`: the provider's lifecycle on a GPU, and its other suites that need one. `digitalocean-cpu`, `scaleway-cpu`: the same lifecycle on the cheapest CPU server, every code path but the GPU's, for cents. `digitalocean-vps`, `scaleway-vps`: each as a VPS host. Or `all`. |
| a suite, by its file's name | Only that one of the target's suites (`RunPodVolumes` is `RunPodVolumes.live.spec.ts`). |
| `--free` | Only what rents nothing: the key, offers and their filters, listings, ids nothing has, SSH keys (one is added and deleted), and every refusal. |
| `--max-price <USD>` | The most a rented GPU may cost, per hour (default 1). |
| `--no-images` | Skip the image phase of DigitalOcean and Scaleway (tens of minutes). |

Scaleway needs `SCW_SECRET_KEY` and `SCW_DEFAULT_PROJECT_ID`.

#### From GitHub Actions

The live suites also run from GitHub, one click each and nothing to fill in: **Actions**, the workflow, **Run workflow**. They are started by hand and by nothing else, never by a push or a pull request.

| Workflow | What a click runs | What it rents |
|---|---|---|
| **Live: RunPod** | every RunPod suite | the cheapest GPU at or under $1/h, minutes each: well under a dollar |
| **Live: Vast** | every Vast suite | the cheapest machines at or under $1/h: cents |
| **Live: Lambda** | every Lambda suite | a GPU VM for each (Lambda rents nothing else), at or under $1.50/h: a dollar or two |
| **Live: DigitalOcean** | every DigitalOcean suite but the GPU lifecycle | the smallest droplets: cents |
| **Live: Scaleway** | every Scaleway suite but the GPU lifecycle | STARDUST1-S Instances: cents |
| **Live: DigitalOcean GPU** | the lifecycle on a GPU droplet, images too | the cheapest GPU at or under $1/h for an hour or more: dollars |
| **Live: Scaleway GPU** | the lifecycle on a GPU Instance | the cheapest GPU at or under $1/h: dollars (an account's GPU quota starts at 0) |

- Each suite is a job of its own, one after another, and one that fails does not stop the rest: the run shows which failed, and **Re-run failed jobs** runs those alone.
- Where nothing is in stock under the price, or the account may not rent it, the suite rents nothing and fails saying so.
- Runs on one provider's account wait for each other, since each suite first deletes what earlier runs left there. Start none while a run on that provider goes from a laptop.
- Each job ends by sweeping the provider's account for leftovers, whatever happened to it: a job that is cancelled takes the run's own teardown and its watchdog down with it.
- The keys are the repository's secrets, under the names `.env.template` has; `SCW_ZONES`, which is no key, is a variable (unset: every zone). From a filled `.env.test`:

  ```sh
  gh secret set -f <(grep -v '^SCW_ZONES=' .env.test)
  gh variable set SCW_ZONES --body fr-par-1,fr-par-2            # only to narrow the zones
  ```

- The logs are public, as the repository is. GitHub masks the secrets in them and the suites print no key, but a run's log does show what it rented and where.
- [live.yml](.github/workflows/live.yml) is the one job they all call, once for each suite, and [liveWorkflows.spec.ts](src/testing/liveWorkflows.spec.ts) holds them to the suites there are: a suite no workflow runs fails `npm test`.

A lifecycle run ([src/testing/lifecycle.ts](src/testing/lifecycle.ts)) rents the cheapest single NVIDIA GPU in stock under the price cap and checks:

- create, get, list and both waits, and the cost: a run begins no earlier than the create, none bills while stopped, and a new one starts after a start
- a container's log shows its GPU and environment; on a VM, an SSH login checks the GPU, the cloud-init user data and root (through sudo on Lambda)
- restart (a VM must really boot again: its boot id changes), stop and start
- images where the provider has them: create, get, list, copy, boot from it, delete
- a delete verified by fresh lists

- The same lifecycle runs against every fake in `npm test` ([lifecycle.spec.ts](src/Providers/lifecycle.spec.ts)): a broken step shows up before any money is spent.
- Volumes, registry logins and containers have their own live suites: `*Volumes.live`, `*Registry.live`, `*Container.live`, `ScalewayDisks.live`.

Nothing is left behind. Everything a run creates is named `asap-vps-smoke-<run>` ([src/testing/live.ts](src/testing/live.ts)):

- The run first deletes what earlier runs left. A DigitalOcean run also checks the account has room for a droplet.
- A detached watchdog is armed before anything is rented. It deletes the run's servers, keys, volumes and images if the run dies or overruns.
- At the end, the run deletes everything of its name and everything it recorded by id. It then checks with fresh lists that all of it is gone: a leftover of any kind fails the run.
- `npm run gpu:smoke -- <provider> --sweep` deletes leftovers by hand.

## Todo

- Normalize size strings with enums, the same way as regions and images
- More machine (image) type enums
- More region type enums
- Linode and AWS providers
- An object storage capability (DigitalOcean Spaces, Scaleway Object Storage)
- Setup scripts for ubuntu/git, debian/node, debian/forever and debian/git
