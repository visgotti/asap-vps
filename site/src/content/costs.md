# What a server costs

Every offer and server carries its rate, `pricePerHour` (USD for the whole machine), and `billing`: how its provider counts time, in steps of `incrementSeconds`, never less than `minimumSeconds`, never less than `minimumUsd` where the provider has a minimum charge, and no more of a calendar month than `monthlyCapSeconds` where it has a cap. A server also says when its current run began billing, so its cost is the time since then, counted the provider's way.

```ts run on="compute" title="The bill so far, and in three hours"
import { createProvider } from "asap-vps";

const cloud = createProvider("digitalocean");
const key = await cloud.addSSHKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKd0 laptop", "laptop");
const [offer] = await cloud.listOffers({ kind: "gpu" });
console.log(`$${offer.pricePerHour.toFixed(2)} an hour, counted`, offer.billing);

const server = await cloud.waitUntilRunning(await cloud.createServer({ name: "batch-1", offer, sshKeys: [key] }));
console.log(await cloud.getServerCost(server)); // { usd, pricePerHour, from, to, billedSeconds }
console.log(await cloud.getServerCost(server, Date.now() + 3 * 3_600_000));

await cloud.deleteServer(server);
console.log("deleted:", await cloud.getServerCost(server)); // null: nothing bills
await cloud.deleteSSHKey(key);
```

| Provider | Counted | A run bills from | While stopped |
|---|---|---|---|
| DigitalOcean | per second, at least 60 s or $0.01; of a bundled CPU plan, at most 672 hours of a calendar month | its creation, until it is deleted | the run goes on: a stopped droplet bills in full |
| Scaleway | per minute with a GPU (RENDER-S per hour), per hour without | its last change of state (an edit moves it too) | `null`: only volumes and addresses bill |
| RunPod | per second | the pod's last start | `null`: only its volumes bill |
| Vast.ai | per second | the rental's start, which a stop and start does not move: after one, the estimate is an upper bound | `null`: only the disk bills |
| Lambda | per minute | its first passed health check | (no stop) |

`capabilities.power.stoppedBilling` says the last column in code: `'full'` or `'storage'`.

## Before renting

`estimateCost` counts any span at any rate the same way, so a job can be priced on an offer before renting it. A 90-second job is billed 90 s on DigitalOcean and two minutes on Lambda:

```ts run title="What a 90 second job costs on each provider's cheapest GPU"
import { estimateCost, providersFromEnv } from "asap-vps";

for (const cloud of providersFromEnv()) {
  const [offer] = await cloud.listOffers({ kind: "gpu" });
  const job = estimateCost(offer.pricePerHour, 0, 90_000, offer.billing); // from 0 to 90 s
  console.log(cloud.id.padEnd(13), `$${offer.pricePerHour.toFixed(2)}/h`.padEnd(9), `billed ${job.billedSeconds} s`.padEnd(14), `= $${job.usd.toFixed(4)}`);
}
```

An estimate is the rate applied to the time: disks, bandwidth and addresses bill on top, and the provider's invoice is the truth. In the sandbox the clock runs ahead while the library waits, so a run shows more than the real seconds it took.

## A month at a time

DigitalOcean bills a bundled CPU plan for at most 672 hours (28 days) of a calendar month, and a GPU droplet, or a v5 one (`g5-`, `s5-`), for all of them. An estimate applies the cap month by month, in UTC. So when a run starts matters as well as how long it is: price a job of weeks from the day it starts, not from 0.

```ts run title="January on a CPU droplet, and on a GPU one"
import { createProvider, estimateCost } from "asap-vps";

const cloud = createProvider("digitalocean");
const from = Date.UTC(2027, 0, 1);
const to = Date.UTC(2027, 1, 1); // 744 hours later

for (const kind of ["cpu", "gpu"] as const) {
  const [offer] = await cloud.listOffers({ kind });
  const january = estimateCost(offer.pricePerHour, from, to, offer.billing);
  console.log(offer.id, january.billedSeconds / 3600, "hours, USD", january.usd.toFixed(2)); // 672 hours, then 744
}
```
