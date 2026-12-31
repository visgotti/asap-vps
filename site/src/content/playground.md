# Playground

A blank file with the library's real types behind it, and the sandbox's fakes of all five providers behind `fetch`. Write anything, press **Run** (or `Ctrl+Enter`), and open the **Requests** tab to see the exact HTTP calls the library made. Press `Ctrl+Space` for completions.

`process.env` holds a key every fake accepts, under the names `createProvider` reads. Nothing here rents anything, and nothing leaves the page.

```ts run on="compute" title="Your code"
import { createProvider } from "asap-vps";

// Start here. Ideas:
//   - rent something and look at `server.raw` (the platform's own record, typed)
//   - make a volume, mount it, delete the server, and see that the volume is still there
//   - ask a provider for something it cannot do, and read the error
//   - pick another provider above and run the same code again

const cloud = createProvider("digitalocean");
for (const offer of (await cloud.listOffers()).slice(0, 5)) {
  console.log(offer.id.padEnd(28), `$${offer.pricePerHour.toFixed(3)}/h`, offer.regions.join(", "));
}
```
