# Volumes

Storage of your own that outlives the servers that mount it: where model weights and data stay between servers, instead of being baked into every image. All five providers have it, and the calls are the same: make a volume where the server will be, name it in `mounts`, and it is there at its path when the server starts.

```ts run on="volumes" title="Data that outlives the server"
import { createProvider } from "asap-vps";

const cloud = createProvider("runpod");
const key = await cloud.addSSHKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKd0 laptop", "laptop");
const [offer] = await cloud.listOffers({ kind: "gpu" });

const weights = await cloud.createVolume({ name: "weights", region: offer.regions[0], sizeGb: 50 });
console.log(weights.name, "in", weights.region, "| shared:", weights.shared, "| mounted at", weights.mountPath);

const trainer = await cloud.createServer({ name: "trainer", offer, sshKeys: [key], mounts: [{ volume: weights, path: "/data/weights" }] });
console.log((await cloud.waitUntilRunning(trainer)).mounts);

await cloud.deleteServer(trainer); // the volume stays
console.log((await cloud.getVolume(weights))?.status);
await cloud.deleteVolume(weights); // until this, it bills
await cloud.deleteSSHKey(key);
```

- **A volume is in one place** (a region, a zone, a data center, a machine), and a server is placed where its volumes are. One somewhere else is refused before anything is rented.
- **It is mounted from the first boot on**, at the mount's `path`, or at the volume's own `mountPath` when there is none. A new block volume is formatted ext4 first. The library sees to it where the platform only attaches a disk.
- `listVolumes()` returns every volume of the account: pick yours by name.

## Two kinds

A volume is a **block device** one server holds at a time, or a **filesystem** many servers mount at once. Its `shared` says which, and `capabilities.volumes` says which kinds a platform makes and in what sizes:

```ts run title="What each provider makes"
import { providersFromEnv } from "asap-vps";

for (const cloud of providersFromEnv()) {
  const { block, shared } = cloud.capabilities.volumes ?? {};
  if (block) console.log(cloud.id.padEnd(13), "block ", block);
  if (shared) console.log(cloud.id.padEnd(13), "shared", shared);
}
```

Where a platform makes both (DigitalOcean, Scaleway), `shared: true` asks for the filesystem, and a block device is the default. Where it makes one, there is nothing to say; asking for the other is refused.

| Provider | Block | Shared |
|---|---|---|
| DigitalOcean | Block Storage | NFS, in `nyc2`, `ams3`, `atl1`, `ric1`, `mkc1` and `mem1` |
| Scaleway | Block Storage | File Storage, in Paris, on the types that mount one |
| Lambda | | a filesystem, mounted under `/home`, `/lambda/nfs` or `/data` |
| RunPod | | a network volume, up to 4 a pod |
| Vast.ai | storage on one machine, one volume an instance | |

## On a server that runs

DigitalOcean and Scaleway also attach a volume to a running server, and detach it. A block volume shows up as a disk, which is the server's to mount:

```ts run on="volumeAttach" title="A disk for a server that runs"
import { createProvider } from "asap-vps";

const cloud = createProvider("scaleway");
const [offer] = await cloud.listOffers({ kind: "cpu" });
const server = await cloud.waitUntilRunning(await cloud.createServer({ name: "db-1", offer }));
const disk = await cloud.createVolume({ name: "pgdata", region: server.region!, sizeGb: 50 });

await cloud.attachVolume(disk, server); // returns once it is attached
console.log((await cloud.getVolume(disk))?.status);
await cloud.detachVolume(disk, server);
console.log((await cloud.getVolume(disk))?.status);

await cloud.deleteServer(server);
await cloud.deleteVolume(disk);
```

Scaleway attaches a shared volume the same way. A share of DigitalOcean's is attached to no droplet: any droplet of its VPC mounts it over the network, and `attachVolume` refuses it. `capabilities.volumeAttach` says which kinds can be attached, before you offer it:

```ts run title="Which volumes a running server can be given"
import { providersFromEnv, supports } from "asap-vps";

for (const cloud of providersFromEnv()) {
  if (!supports(cloud, "volumeAttach")) continue;
  const { block, shared } = cloud.capabilities.volumeAttach;
  console.log(cloud.id.padEnd(13), "block:", block, "shared:", shared);
}
```

`deleteServer` returns once the server's volumes are free again: some platforms let go of them a while after the server is gone.
