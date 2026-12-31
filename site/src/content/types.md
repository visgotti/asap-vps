# Types and completion

Each provider's types say what its platform has: its capabilities as methods, its places, its images, and what a platform's own record holds. So the editor offers only what works there, and the rest does not compile. Every block on this page is a live editor: that is the point.

## Try it

Click into the editor, put the cursor on a new line after `cloud.` and press `Ctrl+Space`. Then pick another provider above, and compare the two lists. Hover over any name for its documentation; press `Ctrl+Shift+Space` inside a call for its parameters.

```ts on="compute" title="What each provider offers"
import { createProvider } from "asap-vps";

const cloud = createProvider("digitalocean"); // typed by the id: a DigitalOcean

// Type `cloud.` here:

```

`stopServer` is there on DigitalOcean and not on Lambda, which cannot stop an instance. `getServerLogs` is there on RunPod and Vast, whose servers are containers. `copyImage` is there on DigitalOcean and Scaleway.

## The compiler says it before you run it

```ts error title="Lambda has no stop"
import { createProvider } from "asap-vps";

const lambda = createProvider("lambda");
await lambda.stopServer("instance-id");
```

Options are the same everywhere, and typed by the platform where it has less of one, or needs one:

```ts error title="Lambda's launch takes an SSH key: it must be named"
import { createProvider } from "asap-vps";

const lambda = createProvider("lambda");
const [offer] = await lambda.listOffers();
await lambda.createServer({ name: "worker-1", offer });
```

```ts error title="DigitalOcean has no place in Paris"
import { createProvider, REGION_TYPES } from "asap-vps";

const digitalOcean = createProvider("digitalocean");
await digitalOcean.createVolume({ name: "models", sizeGb: 50, region: REGION_TYPES.FRANCE_PARIS });
```

```ts error title="RunPod's volumes are shared: there is no block device to ask for"
import { createProvider } from "asap-vps";

const runpod = createProvider("runpod");
await runpod.createVolume({ name: "models", region: "US-TX-3", sizeGb: 50, shared: false });
```

`providerOptions` are the fields of the platform's own create request, typed by it and open to fields its type does not list yet. They are where what only one provider has goes:

```ts error title="DigitalOcean's `backups` is a boolean"
import { createProvider } from "asap-vps";

const digitalOcean = createProvider("digitalocean");
const [offer] = await digitalOcean.listOffers({ kind: "cpu" });
await digitalOcean.createServer({ name: "web-1", offer, providerOptions: { backups: "yes" } });
```

Records are typed per platform too. `raw` is what the platform itself returned, with no cast:

```ts run title="raw is the platform's own record"
import { createProvider } from "asap-vps";

const digitalOcean = createProvider("digitalocean");
const [offer] = await digitalOcean.listOffers({ kind: "cpu" });
const server = await digitalOcean.waitUntilRunning(await digitalOcean.createServer({ name: "web-1", offer }));

// server.raw is a DigitalOceanDropletData: hover it, and complete `server.raw.`
console.log(server.raw.size_slug, server.raw.region?.slug, server.raw.status);
await digitalOcean.deleteServer(server);
```

## Values that mean the same everywhere

A value that means the same thing on every provider is declared once, in the library, and every provider takes that same type: a query's `kind` (`"gpu"`, `"cpu"`, `"any"`), its `vendor`, the GPU models in `gpus`, its `countries`, an image's `os` and `cuda`. Below, delete `cpu` or `L4` (keep the quotes) and press `Ctrl+Space`: the list is the same on every provider.

```ts on="compute" title="The library's own words"
import { createProvider } from "asap-vps";

const cloud = createProvider("runpod");
await cloud.listOffers({ kind: "cpu" });
await cloud.listOffers({ gpus: ["L4"], countries: ["US"] });
```

A value the compiler never saw (a flag, a config file) is refused at run time, with the same message on every provider, rather than read as something else:

```ts run title="A kind that is none of the library's"
import { providersFromEnv } from "asap-vps";
import type { ComputeKind } from "asap-vps";

const asked = "GPU"; // read from a flag: the kinds are "gpu", "cpu" and "any"
for (const cloud of providersFromEnv()) {
  await cloud.listOffers({ kind: asked as ComputeKind }).catch((e: Error) => console.log(e.message));
}
```

A country is one of ISO 3166-1's codes, and nothing else compiles:

```ts error title="ISO gives no country UK: the United Kingdom's code is GB"
import { createProvider } from "asap-vps";

await createProvider("runpod").listOffers({ countries: ["GB", "UK"] });
```

## A place is what each provider picks

Places are named two ways in the library. A **country** is a question any provider can answer: `listOffers({ countries })` narrows each offer's `regions` to the ones there, and a server rented from such an offer is in that country. A **region** (`REGION_TYPES`: the country, the place in it as finely as the provider's own data says, and a number, as in `FRANCE_PARIS_2` or `US_TEXAS_3`) is a place only some providers have. Each one translates the members it has into its own names, and its `region` options take those members and its own names for its places, and nothing else.

Delete `france_paris_2` below (keep the quotes) and press `Ctrl+Space`, then do the same with the others. Vast is offered none: each of its offers is one machine, and a region there is the offer's own.

```ts title="Each provider's own places"
import { createProvider, REGION_TYPES } from "asap-vps";

const scaleway = createProvider("scaleway");
// The same zone three ways: the enum's member, its value, or Scaleway's own name
await scaleway.createVolume({ name: "models", sizeGb: 50, region: REGION_TYPES.FRANCE_PARIS_2 });
await scaleway.createVolume({ name: "models", sizeGb: 50, region: "france_paris_2" });
await scaleway.createVolume({ name: "models", sizeGb: 50, region: "fr-par-2" });

await createProvider("digitalocean").createVolume({ name: "models", sizeGb: 50, region: "canada_toronto" });
await createProvider("runpod").createVolume({ name: "models", sizeGb: 50, region: "us_texas_3" });
await createProvider("lambda").createVolume({ name: "models", region: "japan_osaka" });
```

What a record says of its place goes back in as it is: `offer.regions[0]`, `server.region` and `volume.region` are typed as that provider's own names.

Each provider's places are listed in its `places.ts`, as its own API lists them, and its region types, its countries and its translation table are all made from that one list. `npm run places:check` compares the list with what the provider says now.

## Code for any provider

An id that is only known at run time gives a `Provider`, which has what every provider has: servers, and the SSH keys that log in to them. To use more, ask: `supports` narrows it to what this one has, and `requireCapability` returns it, or throws a `NotSupportedError` naming what is missing.

```ts run title="supports narrows the type"
import { providersFromEnv, supports } from "asap-vps";

for (const cloud of providersFromEnv()) {
  if (supports(cloud, "power")) {
    // here `cloud` has stopServer, and its capability says what a stopped server bills
    console.log(cloud.id.padEnd(12), "can stop; stopped, it bills", cloud.capabilities.power.stoppedBilling);
  } else {
    console.log(cloud.id.padEnd(12), "cannot stop");
  }
}
```

```ts error title="Without asking, a provider may not have it"
import { providersFromEnv } from "asap-vps";

for (const cloud of providersFromEnv()) await cloud.stopServer("id");
```

Such code is offered every option, region and image the library names. A provider refuses at run time what it does not have (`NotSupportedError`), before anything is asked of the platform:

```ts run title="One region by the library's name, asked of every provider"
import { NotSupportedError, providersFromEnv, REGION_TYPES } from "asap-vps";

for (const cloud of providersFromEnv()) {
  const key = await cloud.addSSHKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKd0 laptop", "laptop");
  const [offer] = await cloud.listOffers({ kind: "gpu" });
  try {
    const server = await cloud.createServer({ name: "probe", offer: offer.id, region: REGION_TYPES.POLAND_WARSAW_2, sshKeys: [key] });
    console.log(cloud.id.padEnd(12), "rented in", server.region);
    await cloud.deleteServer(server);
  } catch (e) {
    if (!(e instanceof NotSupportedError)) throw e;
    console.log(cloud.id.padEnd(12), "refused:", e.message);
  }
}
```

`providersWith` answers from the capability descriptors, without building anything:

```ts run title="Which providers have what"
import { providersWith } from "asap-vps";

console.log("have images:", providersWith("images"));
console.log("copy them:", providersWith("images", "imageCopy"));
console.log("run serverless endpoints:", providersWith("serverless"));
```
