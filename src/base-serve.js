import { makeSwarm } from './sync.js';
import { ownCore } from './own-core.js';

// A base offers its three own logs on the swarm and nothing else (step 15.7b, D174 Q4; D170 (3) stays for the room).
// The three cores (identity, collection, partners) are opened from the base's own store, joined as a server on their
// own topics, and attached to each connection one by one with core.replicate(connection). Never a whole store: a
// Corestore would answer for any core on disk (LIBRARIES.md fact 4a). This module knows nothing of the room, which
// stays a plain local socket (R1, T5; guards: test/guard-room-local.test.js and test/guard-base-replicate.test.js).
// Anyone who knows a log's key can read it from here: the stack has no reader permission (checked in source,
// ~/angx/review/probe-pi-network.md item 3); these three logs are public in the halls.

const NAMES = ['base/identity', 'base/collection', 'base/partners'];

// `bootstrap` is the DHT list; without one the public network is used only with publicNetwork: true (makeSwarm refuses
// otherwise).
export async function serveBase(base, { bootstrap, publicNetwork = false } = {}) {
  const cores = [];
  for (const name of NAMES) {
    const core = ownCore(base.corestore, name);
    await core.ready();
    cores.push(core);
  }
  const swarm = makeSwarm(bootstrap, { serving: true, publicNetwork });
  swarm.on('connection', (conn) => {
    conn.on('error', () => {});
    for (const core of cores) core.replicate(conn);
  });
  for (const core of cores) swarm.join(core.discoveryKey, { server: true, client: false });
  await swarm.flush();
  return {
    swarm,
    async close() {
      // not forced: a forced destroy leaves the ten-minute lookup timers of the joined topics running
      await swarm.destroy().catch(() => {});
      for (const core of cores) await core.close().catch(() => {});
    },
  };
}
