# asap-vps

Servers on any cloud, through one API: rent a VPS or a GPU server, log in over SSH, set it up, give it a volume, capture it as an image, delete it. The same code does it on every provider, and what a provider cannot do is not on its type.

```ts run on="compute" title="One program, any provider"
import { createProvider } from "asap-vps";

const cloud = createProvider("digitalocean"); // its key comes from the environment

const key = await cloud.addSSHKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKd0 laptop", "laptop");
const [offer] = await cloud.listOffers({ kind: "gpu", minVramGb: 16 }); // in stock now, cheapest first
console.log(`${offer.gpu}, ${offer.vramGb} GB: $${offer.pricePerHour.toFixed(2)} an hour in ${offer.regions[0]}`);

const created = await cloud.createServer({ name: "worker-1", offer, sshKeys: [key] });
const server = await cloud.waitUntilRunning(created);
console.log(server.status, server.ssh); // where to log in, and as whom

await cloud.deleteServer(server); // returns once the provider says it is gone
await cloud.deleteSSHKey(key);
```

Pick another provider above the code and press **Run** again: the id is all that changes.

Every code block on this site is a real editor with the library's real types. Click into one and press `Ctrl+Space`: the completions, hover documentation and errors are the ones your editor gives you. The blocks marked **Simulated** have a **Run** button: they execute the library's actual code in your browser against in-memory fakes of each provider's API (nothing is rented, nothing leaves the page), on a clock that runs ahead so a ten-minute boot takes a moment. [How the sandbox works](#/sandbox) says exactly what is real and what is not.

## What each provider can do

```capabilities
```

What a provider can do is a set of capabilities, each an interface. A class implements exactly the ones its platform has, so its type tells you: Lambda has no stop, and `createProvider("lambda")` has no `stopServer` to call. [Types and completion](#/types) shows that, and [What differs](#/providers) has the rest of what is not the same from one provider to the next.

The table is generated from the code every time the site is built.

## Where to go next

- [Quick start](#/quick-start): install, set the keys, and rent your first server.
- The guides: [logging in and setting up](#/ssh), [containers](#/containers), [images](#/images), [volumes](#/volumes), [serverless](#/serverless), [costs](#/costs), [errors](#/errors), and [types and completion](#/types).
- [What differs between providers](#/providers), on one page.
- The [playground](#/playground): a blank file with every provider's fake behind it.
