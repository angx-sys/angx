// One refresh of the replicated nodes, for the client (step 17.3b.3, D217; owner decision 1 A of
// 2026-11-29). The client reaches the network only when the steward presses "replicate" or "refresh",
// never by itself: this is the one thing that press runs. It asks, once and for a bounded time, for the
// log of each node on the list to replicate and for the saved halls of the steward's places
// (src/hall-refresh.js, within its allowed set), serves nothing of the steward's own (`fetchOnly`: no
// log, no drive, no library), and stops. What arrives is checked before it is kept (src/store.js,
// src/held-logs.js); nothing here trusts a peer.
// `bootstrap` is a list of { host, port } of the test network, or empty with `publicNetwork: true` for
// the real one; the tests use only the first. With no node on the list the saved halls are still refreshed
// (step 17.5b); with no node and no saved base no swarm is made and nothing is asked.
// Resolves { complete, of }: how many of the replicated logs were whole and checked, of how many were
// asked for.

import { heldBaseIds } from './held-logs.js';

export async function refreshReplicated(
  store, { bootstrap, publicNetwork = false, waitMs = 30000, refresh = {} } = {},
) {
  const of = (await store.replicated()).length;
  // step 17.5b (owner decision 1 A): the saved halls are refreshed also when no node is on the list; with none to wait
  // for, the press ends when the pass ends. With no node and no saved base there is nothing to ask: no swarm is made.
  if (of === 0 && heldBaseIds(store.dir).length === 0) return { complete: 0, of: 0 };
  const { startSync } = await import('./sync.js'); // the network libraries load only when a refresh is asked for
  let complete = 0;
  let allDone;
  const all = new Promise((resolve) => { allDone = resolve; });
  // D241: a pass that stopped because the logs are over the model's limit (D240) is told to the caller
  let tooLong = false;
  const onPass = (result) => {
    if (result?.tooLong === true) tooLong = true;
    refresh.onPass?.(result);
  };
  const sync = await startSync(store, {
    bootstrap, publicNetwork, fetchOnly: true, refresh: { ...refresh, onPass },
    onComplete: (counts) => { complete = counts.complete; if (counts.complete >= of) allDone(); },
  });
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(resolve, waitMs); });
  try {
    await Promise.race([Promise.all(of === 0 ? [sync.refreshHalls()] : [all, sync.refreshHalls()]), deadline]);
  } finally {
    clearTimeout(timer);
    await sync.stop();
  }
  return tooLong ? { complete, of, tooLong } : { complete, of };
}
