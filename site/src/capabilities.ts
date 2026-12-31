// What each provider declares it can do, read from the code: the capability table, and which providers a block can be switched to, are generated
// from this at build time, so they cannot drift.
import { PROVIDERS } from '../../src/Providers/registry';

export default Object.fromEntries(Object.entries(PROVIDERS).map(([id, p]) => [id, { name: p.name, capabilities: p.capabilities }]));
