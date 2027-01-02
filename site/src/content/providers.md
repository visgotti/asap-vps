# What differs between providers

The calls, the options and what they mean are the same everywhere. This page is what is not: what each platform rents, what it cannot do, and the few settings that are its own. The [capability table](#/overview) says which calls each one has.

| | DigitalOcean | Scaleway | Lambda | RunPod | Vast.ai |
|---|---|---|---|---|---|
| A server is | a droplet (a VM) | an Instance (a VM) | an instance (a VM) | a pod (a container) | a container on a host's machine |
| An offer is | a size | an Instance type | an instance type | a GPU type and how many, or a CPU flavor | one machine: rented once, it is gone |
| It is somewhere like | `nyc1` | `fr-par-2`, a zone | `us-east-1` | `US-TX-3`, a data center | `machine:18060`, the machine itself |
| You log in as | `root` | `root` | `ubuntu`, which has sudo | `root` | `root` |
| Its keys | the ones named | every key of the Project | the ones named (at least one) | the ones named | the ones named |
| Its disk | the size's | sized by `diskGb` | the type's | sized by `diskGb`; wiped by a stop | sized by `diskGb` |
| Stopped, it bills | in full | its volumes and addresses | (no stop) | its volumes | its disk |
| Its time is counted | per second, at least 60 s or $0.01; 672 hours of a month at most on a bundled CPU plan | per minute with a GPU, per hour without | per minute | per second | per second |
| Its images | snapshots, by region | snapshots, by zone | none | none | snapshots, in a registry of yours |
| Its volumes | block, and shared over NFS | block, and shared (in Paris) | shared, growing as they fill | shared | block, on one machine |

Each platform's own create fields go in `providerOptions`, typed by its API, and every record carries the platform's own as `raw`, typed too.

## DigitalOcean

- **A stopped droplet bills in full**: its CPU and memory stay reserved. Delete it to stop paying; an [image](#/images) keeps its disk.
- **A bundled CPU plan has a monthly cap**: 672 hours of a calendar month. A GPU droplet and a v5 one (`g5-`, `s5-`) have none. See [what a server costs](#/costs).
- `{ os, cuda }` is its NVIDIA image, which exists for Ubuntu 24.04 alone. An AMD size boots its ROCm image by default, and refuses `cuda`.
- Shared volumes (NFS) exist in `nyc2`, `ams3`, `atl1`, `ric1`, `mkc1` and `mem1`. Droplets of the region's default VPC mount one.

## Scaleway

It takes the **secret key** of an API key and your **Project**, where servers and keys are made. The **access key** is needed only to copy or import images, which go through Object Storage. `zones` keeps it to some zones: every call is zonal, so fewer zones are fewer calls.

```ts title="Scaleway's settings, passed instead of read from the environment"
import { createProvider } from "asap-vps";

const scaleway = createProvider("scaleway", {
  apiKey: process.env.SCW_SECRET_KEY!,
  projectId: process.env.SCW_DEFAULT_PROJECT_ID,
  accessKey: process.env.SCW_ACCESS_KEY,
  zones: ["fr-par", "nl-ams-1"], // a region stands for its zones
});
```

- **Every key of the Project logs in to every server**, which reads them at each boot. `sshKeys` checks that the Project has the ones you name; a key deleted from the Project is gone from its servers at their next boot (`capabilities.sshKeys.scope` is `'account'`).
- **A stopped server gives its place up**, so starting it needs stock again: `startServer` throws `CapacityError` where there is none.
- **A GPU quota starts at 0** until the account's identity is verified (`QuotaError`).
- Servers, images and block volumes are named by their zone: `fr-par-2/<uuid>`.
- Prices are in euros, converted at `eurToUsd` (1.15 unless you say). The price in euros is in the offer's `raw`.
- Shared volumes (File Storage) are in Paris, and only some types mount one: POP2, L4, L40S and H100 among them (`offer.raw.serverType.capabilities?.max_file_systems`).

## Lambda

- **There is no stop**, no image, and no machine without a GPU.
- **A key must be named**: `sshKeys` is required by its type. Lambda installs the first; the library adds the others at the first boot.
- A filesystem grows as it fills, so it needs no `sizeGb`. It is mounted when the instance is created, never later, under `/home`, `/lambda/nfs` or `/data`.
- A tag is 2 to 55 of `a-z`, `0-9`, `-` and `:`, starting with a letter, and may have a value (`team=research`). A name is at most 64 characters.

## RunPod

- **How many GPUs is part of the offer**: `listOffers({ gpuCount: 2 })` gives offers of two, with ids like `2x NVIDIA RTX A5000`.
- **A stop wipes the container's disk**: what must stay goes on a volume. A disk of the pod's own that a stop keeps is `providerOptions: { mounts: { persistent: { size: 50, path: "/workspace" } } }`, in place of volumes.
- A stopped pod comes back to the host it was on, which may have rented its GPU out: `startServer` then leaves it stopped and throws `CapacityError`.
- A pod mounts up to 4 volumes, all in the data center it is placed in. It takes no UDP port; an `http` port is reached through RunPod's proxy.
- To use the SSH setup of an image built for RunPod, leave `sshKeys` out and pass `providerOptions: { startSsh: true }` with `env: { PUBLIC_KEY }` and `ports: ["22/tcp"]` in the container.

## Vast.ai

A marketplace: every offer is one machine, listed by its host, and offers come and go in seconds. Rent [in a loop](#/errors) that moves on when one is gone.

- **A volume is on one machine**, the first of an offer's `regions`, and only an instance on that machine mounts it, one at a time. `offersOn(volume.region)` finds what that machine offers, to rent there again later.
- **It keeps no images**: `createImage` pushes a snapshot to a registry you give it, whose tags are then its images. See [Images](#/images).
- Ports are mapped to random public ones: read them from `server.ports`.
- `listOffers({ includeInterruptible: true })` adds the machines rented by a bid, which the offer's id carries. Another bidder can take one.
- A volume's name is letters, digits and underscores. A value in a container's `env` holds no spaces or quotes.

```ts run title="A volume, and a second instance on the same machine"
import { createProvider } from "asap-vps";

const vast = createProvider("vast");
const [offer] = await vast.listOffers();
const weights = await vast.createVolume({ name: "weights", region: offer.regions[0], sizeGb: 50 });
console.log(weights.name, "is on", weights.region);

const first = await vast.createServer({ name: "first", offer, mounts: [{ volume: weights }] });
await vast.waitUntilRunning(first);
await vast.deleteServer(first); // returns once the volume is free again

const [again] = await vast.offersOn(weights.region); // [] while someone else rents that machine
const second = await vast.createServer({ name: "second", offer: again, mounts: [{ volume: weights }] });
console.log((await vast.waitUntilRunning(second)).mounts);

await vast.deleteServer(second);
await vast.deleteVolume(weights);
```

## What a provider's class is made of

Every provider is a `BaseProvider`, and most of what you call is written there once. Pick one to see its chain of classes, the interfaces it implements, and which methods it writes itself. All of it is generated from the source when the site is built.

```heritage
```
