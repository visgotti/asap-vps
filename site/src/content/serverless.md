# Serverless endpoints

An endpoint runs one image on demand behind an HTTPS URL, from zero workers (nothing billed while idle) to a cap. The image serves plain HTTP on its port (given to it as `PORT`): no platform SDK goes in it. RunPod and Scaleway have this, and the calls are the same:

```ts run on="serverless" title="An endpoint from zero workers"
import { createProvider } from "asap-vps";

const cloud = createProvider("runpod");
const [offer] = await cloud.listEndpointOffers({ kind: "cpu" }); // priced per hour while a worker runs

const endpoint = await cloud.createEndpoint({
  name: "whoami",
  container: { image: "traefik/whoami" },
  port: 80,
  offer, // default: the cheapest in stock
  minWorkers: 0,
  maxWorkers: 2,
});
console.log(endpoint.url, endpoint.status);

const response = await cloud.requestEndpoint(endpoint, "/api"); // the account's key added, a cold start waited out
console.log(response.status, await response.json());

await cloud.deleteEndpoint(endpoint); // its workers stop with it
```

`container` is what it is on a server: `entrypoint` and `command` say [what each worker runs](#/containers), and its `env` reaches it.

`requestEndpoint` sends the account's key only to the platform's own host, and never follows a redirect: its answer is returned, since `fetch` would otherwise send the key on to wherever it points. It waits out a cold start for up to `timeoutMs`, five minutes by default.

| | RunPod | Scaleway |
|---|---|---|
| What it is | a load-balancing endpoint (`https://<id>.api.runpod.ai`) | a Serverless Container, in a namespace made for it |
| Workers | a GPU type of a serverless pool, or a CPU flavor of 2 vCPUs or more | CPU only |
| A private image | `container.registryAuth` | the Project's own registry; `registryAuth` does not compile |
| How long an idle worker is kept | `idleTimeoutSeconds`, though one was seen to stay for fifteen minutes with it set to 5 | fifteen minutes, which is not yours to set |

Vast's serverless needs its Python agent in the worker, and DigitalOcean and Lambda have none.
