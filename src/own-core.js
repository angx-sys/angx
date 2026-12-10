// Opens a core the client WRITES: a log named by `name`, whose key comes from this client's own seed. Step 16.4 (D199;
// D161 (3), probe P5 of ~/angx/review/15.0-S4-probe.cjs, checked again by ~/angx/review/16.4-probe-allowfork.cjs): by
// default Hypercore takes any higher fork that a peer shows for a key, and the key's real owner took a second holder's
// version of its own log. With `allowFork: false` the replicator never asks for or applies a higher fork (hypercore
// lib/replicator.js 2409 to 2410 and 2983 to 2985), so a core the client writes stays on the client's own version, and
// the client can still append to it. Corestore passes the option to the core it opens (corestore index.js 742); the
// first open of a key decides it for the core while it stays open, so every open of an own core goes through here.
// Cores of other people's logs are opened as before (a log the client reads, never writes: `{ key, writable: false }`).
export function ownCore(corestore, name) {
  return corestore.get({ name, allowFork: false });
}

// The Corestore session an own Hyperdrive is made with (step 16.8b, finding 3). A Hyperdrive opens its index core and
// its blobs core with `corestore.get` and gives no `allowFork` (hyperdrive 13.3.4 index.js, makeBee and
// _openBlobsFromHeader), and Corestore takes a higher fork unless `allowFork` is false. So the session's `get` adds the
// option to every core the drive opens. The session stays a real Corestore session: close, replicate and the rest are
// the session's own.
export function ownDriveStore(corestore, namespace) {
  const session = corestore.namespace(namespace);
  const get = session.get.bind(session);
  session.get = (options) => get(options !== null && typeof options === 'object' && !ArrayBuffer.isView(options)
    ? { ...options, allowFork: false } : options);
  return session;
}
