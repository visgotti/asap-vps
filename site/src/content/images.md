# Images

A server set up once can be captured as an image, so the next one boots with everything already installed. An image is a record like any other: `createImage` returns it, `listImages` lists the account's, and `createServer({ image })` boots it.

| Provider | An image is | Boots | Copy it elsewhere | Import a disk file |
|---|---|---|---|---|
| DigitalOcean | a snapshot | in the regions it is in | `copyImage` | raw, qcow2, vhdx, vdi or vmdk, up to 100 GB |
| Scaleway | a snapshot | in the zones it is in | `copyImage`, through Object Storage | a QCOW2, up to 1 TB, through Object Storage |
| Vast.ai | a snapshot pushed to a registry of yours | on any machine | not needed | not needed |

Lambda has no image API, and a RunPod pod is not committed: build the image in CI and push it. `providersWith("images")` says who has them, and `capabilities.images.scope` where one boots: `'region'` or `'global'`.

## Capture, copy, boot

```ts run on="imageCopy" title="Set up once, boot anywhere"
import { createProvider } from "asap-vps";

const cloud = createProvider("digitalocean");
const [offer] = await cloud.listOffers({ kind: "cpu" });
const [here, there] = offer.regions;

const golden = await cloud.createServer({ name: "golden", offer, region: here });
await cloud.waitUntilRunning(golden);
// ... set it up over SSH, then stop it: a consistent disk
await cloud.stopServer(golden);
const image = await cloud.createImage(golden, { name: "golden-v1" }); // waits until it can boot
console.log(image.name, "boots in", image.regions);

const copied = await cloud.copyImage(image, [there]); // waits until it is there too
console.log("and now in", copied.regions);

const next = await cloud.createServer({ name: "web-1", offer, region: there, image: copied });
console.log((await cloud.waitUntilRunning(next)).region);

await cloud.deleteServer(next);
await cloud.deleteServer(golden);
await cloud.deleteImage(image); // and its copies, and what it is stored in
```

`listImages()` returns every image of the account, not just yours: pick yours by name before booting or deleting one.

## Import one built elsewhere

A machine image built with Packer, or a distribution's cloud image, comes in from its URL, and is then one of the account's images like any other:

```ts on="imageImport" title="Ubuntu's minimal cloud image"
import { createProvider } from "asap-vps";

const cloud = createProvider("digitalocean");
const [offer] = await cloud.listOffers({ kind: "cpu" });
const noble = await cloud.importImage({
  name: "noble-min",
  region: offer.regions[0], // where servers will boot it
  url: "https://cloud-images.ubuntu.com/minimal/releases/noble/release/ubuntu-24.04-minimal-cloudimg-amd64.img",
}); // waits until it can boot (an hour at most, unless you say)
console.log(noble.id, noble.regions);
```

- An import that cannot be read, or outlasts its wait, is deleted, and its failure thrown.
- DigitalOcean fetches the file itself, from a host that answers HEAD. The image needs cloud-init and BIOS boot; `providerOptions: { distribution: "Ubuntu" }` says what it is.
- Scaleway takes it through a bucket made for the occasion, streamed in parts where the file's server serves ranges. The image needs cloud-init and UEFI boot. That, and `copyImage`, need the API key's access key (`SCW_ACCESS_KEY`).
- An Ubuntu cloud image lets no key log in as root: on Scaleway, boot it with `userData: "#cloud-config\ndisable_root: false"`.

## Vast: a registry keeps the images

Vast keeps no images: it commits an instance's container and pushes it to a registry. Give `createProvider("vast")` a repository of yours, and its tags are the account's images. They boot on any machine.

```ts run title="Snapshot an instance, boot it on another machine"
import { createProvider } from "asap-vps";

const vast = createProvider("vast", {
  apiKey: process.env.VAST_API_KEY!,
  snapshots: { server: "registry.fake", repository: "acme/snapshots", username: "pusher", password: "push-secret" }, // ghcr.io, in real code
});
const [first, second] = await vast.listOffers();

const golden = await vast.waitUntilRunning(await vast.createServer({ name: "golden", offer: first }));
const image = await vast.createImage(golden, { name: "trained-v1" }); // waits until it is pushed
console.log(image.id, "boots anywhere:", image.regions.length === 0);

const next = await vast.createServer({ name: "next", offer: second, image }); // pulled with the same login
console.log((await vast.waitUntilRunning(next)).status);

await vast.deleteServer(next);
await vast.deleteServer(golden);
await vast.deleteImage(image);
```

`deleteImage` deletes through the registry's API. Docker Hub and ghcr.io do not let it, and the error says so; a Scaleway registry is deleted through Scaleway's own API.
