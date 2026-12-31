# Errors and retries

Failures are typed, all but one extending `ProviderError`, so code can tell "try another offer" from "your key is wrong" without reading messages:

| Error | Means | Usually |
|---|---|---|
| `CapacityError` | this offer or region has no stock right now | try another offer |
| `QuotaError` | an account limit or balance | raise it, or pay |
| `AuthError` | the key is wrong or may not do this | fix the key |
| `NotFoundError` | there is no such thing | check the id |
| `NotSupportedError` | the platform cannot do this | pick another provider |
| `TransportError` | no answer at all, or one cut off | retry (a read) or find the server by name (a create) |

A wait that runs out is a `ProviderError` whose `code` is `'timeout'`, and its message says what the server still was.

## When an offer is gone

Marketplaces and GPU clouds sell out in seconds. The idiom is a loop over offers that moves on when one is gone:

```ts run on="compute" title="Rent the first offer that is still there"
import { CapacityError, createProvider } from "asap-vps";

const cloud = createProvider("vast");
const key = await cloud.addSSHKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKd0 laptop", "laptop");

// with what is sold out, to see the loop move on: leave includeUnavailable out in real code
const offers = await cloud.listOffers({ kind: "gpu", includeUnavailable: true });
for (const offer of offers) {
  try {
    const server = await cloud.waitUntilRunning(await cloud.createServer({ name: "worker-1", offer, sshKeys: [key] }));
    console.log("rented", offer.id, "->", server.status);
    await cloud.deleteServer(server);
    break;
  } catch (e) {
    if (!(e instanceof CapacityError)) throw e; // only "no stock" moves on
    console.log(e.message);
  }
}
await cloud.deleteSSHKey(key);
```

## What a provider cannot do

An option a provider cannot honor is refused with `NotSupportedError` before anything is rented, never dropped. Where the types know it, it does not compile either.

```ts run title="A wrong key, and a missing capability"
import { AuthError, createProvider, NotSupportedError, requireCapability } from "asap-vps";

try {
  await createProvider("digitalocean", "not-a-real-key").listServers();
} catch (e) {
  console.log(e instanceof AuthError, "-", (e as Error).message);
}
try {
  requireCapability(createProvider("runpod"), "images");
} catch (e) {
  console.log(e instanceof NotSupportedError, "-", (e as Error).message);
}
```

## Retries

`isRetriable(e)` says whether a failure is safe to try again as it is: a read, or an idempotent request, that got no answer or a temporary error, or a refusal such as a rate limit. A **create is never retried** after a server error or a lost answer, because it may already have made a billed machine: find it by its name instead.

## What is left behind

- **A create that fails** once it has made something deletes what it made. Where that delete fails too, the error has the code `left_behind` and names what is left: it bills until you delete it, and nothing else would find it.
- **`deleteServer`** returns once the provider says the server is gone. One that is still there when the wait ends (five minutes unless you say) is an error with the code `timeout`: it may still bill.
- **`deleteServer` and `deleteImage` on Scaleway** delete the server's own volumes and the image's snapshots too, and report one they could not delete as `left_behind`.
