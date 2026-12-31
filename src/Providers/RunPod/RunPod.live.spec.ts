// RunPod against the live API, every method of the abstraction: rents one GPU
// pod (billed while it exists), takes it through the lifecycle in
// src/testing/lifecycle.ts and deletes it, verified. Runs only when asked, with
// the key in .env.test:
//   npm run test:live -- runpod RunPod

import { describeGpuLifecycle, liveLifecycle } from '../../testing/lifecycle';

describeGpuLifecycle(liveLifecycle('runpod'));
