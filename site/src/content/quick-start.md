# Quick start

## Install

```bash
npm install asap-vps      # Node 22 or newer
```

The library runs on Node (it uses the global `fetch`) and has one runtime dependency, `node-ssh`, for logging into the servers it rents.

## Keys

`createProvider(id)` reads a provider's API key from the environment. Set the ones you have.

| Provider | Id | Environment variable | Where to make the key |
|---|---|---|---|
| DigitalOcean | `digitalocean` | `DIGITAL_OCEAN_API_KEY` | API → Tokens → Generate New Token (Full Access) |
| Scaleway | `scaleway` | `SCW_SECRET_KEY`, `SCW_DEFAULT_PROJECT_ID`, and `SCW_ACCESS_KEY` for image copy and import | IAM → API keys |
| Lambda | `lambda` | `LAMBDA_API_KEY` | API keys → Generate API key |
| RunPod | `runpod` | `RUNPOD_API_KEY` | Settings → API Keys (All) |
| Vast.ai | `vast` | `VAST_API_KEY` | Account → API Keys |

A key kept elsewhere is passed in: `createProvider("runpod", key)`. Each provider is a class too (`new RunPod(key)`), which is what `createProvider("runpod")` returns.

In the sandbox on this site, `process.env` already holds a key each fake accepts.

## Your first server

From rent to delete, with what most servers are given:

```ts run on="compute" title="Rent a GPU, use it, delete it"
import { createProvider } from "asap-vps";

const cloud = createProvider("runpod");
const key = await cloud.addSSHKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKd0 laptop", "laptop"); // the same key again returns this one

// what can be rented right now, cheapest first
const [offer] = await cloud.listOffers({ vendor: "nvidia", minVramGb: 24, maxPricePerHour: 3, minCudaVersion: "12.8" });

const created = await cloud.createServer({
  name: "worker-1",
  offer, // what to rent, and where it is in stock
  image: { os: "ubuntu24", cuda: "12.8" },
  sshKeys: [key], // who logs in
  userData: "#!/bin/sh\nnvidia-smi -L > /root/gpus\n", // run once, as root, at its first start
  tags: ["demo"],
});
const server = await cloud.waitUntilRunning(created);
console.log(server.id, server.status, "in", server.region);
console.log("log in at", server.ssh);
console.log("so far:", await cloud.getServerCost(server));

await cloud.deleteServer(server); // returns once it is gone
await cloud.deleteSSHKey(key);
```

A server without a GPU is the same call: `listOffers({ kind: "cpu" })`, on the providers that rent them.

## What a server may be given

The options are the same on every provider, and mean the same there, whether the platform does it or the library does. What a provider cannot do for the server you ask for is refused before anything is rented.

| Option | What it is |
|---|---|
| `offer` | What to rent: an offer from `listOffers`, or its id. |
| `region` | Where: one of the offer's `regions`, or a `REGION_TYPES` member the provider has. By default, where its volumes and its image are, else the offer's first region with stock. |
| `image` | What it boots. See [below](#/quick-start/one-name-for-an-image). |
| `container` | A container to run: the server itself on RunPod and Vast, run by Docker on a VM. See [Containers](#/containers). |
| `sshKeys` | The account's keys that log in. See [Logging in and setting up](#/ssh). |
| `userData` | A script run once, as root, at the first start. |
| `diskGb` | The disk it has at the least. |
| `mounts` | Volumes to mount, each at a path. See [Volumes](#/volumes). |
| `tags` | Words to find it by. |
| `providerOptions` | Fields of the platform's own create request, typed: what only that provider has. |

Every call that names something takes its record or its id: `deleteServer(server)` and `deleteServer("123")` are the same.

## One name for an image

`image` takes the library's names, and each provider sends its own for them: a `MACHINE_TYPES` member (`"ubuntu24"`) is that Ubuntu, and `{ os, cuda }` is that Ubuntu for a machine that runs CUDA software.

| `image` | RunPod, Vast, and any `container` | DigitalOcean | Scaleway | Lambda |
|---|---|---|---|---|
| `"ubuntu24"` | `ubuntu:24.04` | `ubuntu-24-04-x64` | `ubuntu_noble` (its GPU OS on a GPU type) | `ubuntu-24-04` |
| `{ os: "ubuntu24", cuda: "12.8" }` | `nvidia/cuda:12.8.2-base-ubuntu24.04` | `gpu-h100x1-base` (`gpu-h100x8-base` on an x8 size) | `ubuntu_noble_gpu_os_13_nvidia` | `lambda-stack-24-04` |

- **A container** gets NVIDIA's `base` image of that CUDA version's newest patch, on a host whose driver runs it. Given nothing to run, it runs `sleep infinity`, so it stays up as a VM does.
- **A VM** gets the provider's GPU image of that Ubuntu: the one with the NVIDIA driver. What else it carries is the provider's, and the CUDA version asked for picks nothing there.
- **An image of your own** is passed as its record (`listImages`, `createImage`), or as `{ id }`: any name the platform itself has for one.
- **What no image exists for** is refused with `NotSupportedError` before anything is sent: a CUDA version NVIDIA does not publish for that Ubuntu, or an Ubuntu a provider has no image of.

## The same question to every provider

Code that does not care which cloud it is on asks each configured provider the same thing, and the answers compare: an offer has the same fields everywhere.

```ts run title="The cheapest 24 GB GPU, across every provider with a key"
import { providersFromEnv } from "asap-vps";

const rows = [];
for (const cloud of providersFromEnv()) {
  const [cheapest] = await cloud.listOffers({ kind: "gpu", minVramGb: 24 });
  if (cheapest) rows.push({ provider: cloud.id, gpu: cheapest.gpu, vramGb: cheapest.vramGb, usdPerHour: Math.round(cheapest.pricePerHour * 100) / 100 });
}
rows.sort((a, b) => a.usdPerHour - b.usdPerHour);
console.log(rows);
```

Where a machine is reads the same everywhere too. Each provider names its places its own way (`tor1`, `fr-par-2`, `us-east-1`, `EU-RO-1`, `machine:18060`), so every offer carries `locations`, its regions with the country each is in, and `countries` narrows a question to them:

```ts run title="GPUs in the United States or Canada, on every provider"
import { providersFromEnv } from "asap-vps";

for (const cloud of providersFromEnv()) {
  const [cheapest] = await cloud.listOffers({ kind: "gpu", countries: ["US", "CA"] });
  // its regions are only the ones in those countries: pass the offer to createServer and it is rented there
  if (cheapest) console.log(cloud.id, cheapest.gpu, cheapest.locations);
}
```

## Logging in

A server says where its sshd is and whom to log in as (`root`, or `ubuntu` on Lambda), a VM or a container, so the login is the same everywhere. This needs Node (sockets and key generation), so it is checked here but not run:

```ts on="compute" title="A key of its own, and a command over SSH"
import { createProvider, createSSHKeyPair, RemoteMachine } from "asap-vps";

const cloud = createProvider("lambda");
const { publicKey, privateKey } = await createSSHKeyPair(); // in process: nothing is written to disk
const key = await cloud.addSSHKey(publicKey, "worker");

const [offer] = await cloud.listOffers({ kind: "gpu" });
const server = await cloud.waitUntilRunning(await cloud.createServer({ name: "worker-1", offer, sshKeys: [key] }));

const machine = await RemoteMachine.connect(server, { privateKey });
console.log((await machine.run("nvidia-smi -L")).stdout);
await machine.close();
```

What a `RemoteMachine` does once you are in (commands as the login or as root, files, a user of its own with its keys), and how to rent, log in and run a whole setup in one call, is under [Logging in and setting up](#/ssh).
