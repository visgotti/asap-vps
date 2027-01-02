# Containers

`container` runs an image the same way on every provider: `{ image, env?, entrypoint?, command?, ports?, registryAuth?, minCudaVersion? }`. On RunPod and Vast it is the server itself. On a VM (DigitalOcean, Scaleway, Lambda) Docker runs it from the first boot on, its GPUs passed through.

```ts run on="compute" title="One container, any provider"
import { createProvider } from "asap-vps";

const cloud = createProvider("lambda");
const key = await cloud.addSSHKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKd0 laptop", "laptop");
const [offer] = await cloud.listOffers({ vendor: "nvidia" });

const server = await cloud.createServer({
  name: "inference",
  offer,
  sshKeys: [key],
  container: {
    image: "ghcr.io/acme/worker:1",
    env: { MODEL: "llama-3-8b" },
    command: ["serve", "--port", "8000"],
    ports: ["8000/tcp"],
    registryAuth: { username: "bot", password: "a-token-that-can-only-pull" }, // never your own password
  },
});
const running = await cloud.waitUntilRunning(server);
console.log(running.status, running.ssh);
console.log("ports:", running.ports ?? "the machine's own");

await cloud.deleteServer(server);
await cloud.deleteSSHKey(key);
```

- **`image`** is a registry reference, or one of the library's names: `"ubuntu24"` is Docker Hub's `ubuntu:24.04`, and `{ os: "ubuntu24", cuda: "12.8" }` is NVIDIA's `nvidia/cuda` of that version.
- **`command`** is what the image's entrypoint is given, in place of the image's default command.
- **`entrypoint`** takes the place of the image's. As with `docker run --entrypoint`, the image's default command goes with it: what runs is `entrypoint` and then `command`, and nothing of the image's. `[]` is no entrypoint at all, so `command` is the whole command line.
- **`ports`** are `<port>/<tcp|udp|http>`; a bare port is tcp. A container platform maps each to a public port (`server.ports`); on a VM it is the machine's own.
- **`minCudaVersion`** is the least CUDA the host's driver must run. It defaults to the version of `{ os, cuda }`. It places a container on RunPod and Vast; a VM runs its own image's driver, and the version is not checked. A machine without an NVIDIA GPU has no such driver: a container that needs one is refused there.

With `entrypoint` named, the same command line runs on every provider, whatever else the server is given. With `command` alone one thing differs: on RunPod and Vast, `sshKeys` and `userData` have the library start something first, which takes the place of the image's entrypoint (the library cannot read it), so `command` is the whole command line there. With neither, an image named by the library is kept up.

```ts run on="compute" title="An image whose entrypoint is not the one you want"
import { createProvider } from "asap-vps";

const cloud = createProvider("runpod");
const key = await cloud.addSSHKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKd0 laptop", "laptop");
const [offer] = await cloud.listOffers({ vendor: "nvidia" });

const server = await cloud.createServer({
  name: "batch",
  offer,
  sshKeys: [key],
  container: {
    image: "ghcr.io/acme/worker:1",
    entrypoint: ["python", "-u"], // not the image's own, which would start its server
    command: ["batch.py", "--all"],
  },
});
console.log((await cloud.waitUntilRunning(server)).status); // it runs `python -u batch.py --all`

await cloud.deleteServer(server);
await cloud.deleteSSHKey(key);
```

Mounted volumes, `sshKeys` and `userData` belong to the server, beside `container`, and reach into it: a container on a VM sees the server's volumes at the same paths.

## What a VM runs

For a VM the library writes the script. Docker is installed where the image has none, the image is pulled (logged in with `registryAuth`, the password on stdin, and logged out again), and it runs as the container `asap-vps`, so `docker logs asap-vps` reads it. It restarts with the machine, its ports are published on the host's, and its environment is in a root-only file. On a machine with an NVIDIA GPU, the NVIDIA container toolkit is installed where the image lacks it. See exactly what it is:

```ts run title="The boot script a VM gets"
import { containerBootScript } from "asap-vps";

const script = containerBootScript({
  image: "ghcr.io/acme/worker:1",
  env: { MODEL: "llama-3-8b" },
  command: ["serve", "--port", "8000"],
  ports: ["8000/tcp"],
}, { gpu: true });
console.log(script.split("\n").filter((l) => /docker (run|login|pull)|--gpus|--restart/.test(l)).join("\n"));
```

Your own `userData` runs before it. An env name a shell cannot take, a value with a line break, a port Docker cannot publish, or an entrypoint that names no program is refused before anything is rented.

> On a VM the registry login rides in the server's user data, which the account and the server can read. RunPod keeps it on the account, and Vast is sent it with the rental. Give a token that can only pull.
