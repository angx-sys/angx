import { mkdirSync, realpathSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import Corestore from 'corestore';
import Hyperdrive from 'hyperdrive';
import { attachmentHash } from './attachment-hash.js';
import { ATTACHMENT_MAX } from './attachment-write.js';

// Fetching one attached file (D122 (d), (i); ENTRY-FORMAT section 12 "Fetching"). Only when the steward asks for one
// file.
//
// checkAttachmentLink(body) says whether a signal's body has a link this client fetches: the form our writer writes,
// and both extra fields. fetchAttachment() then does the network part:
//  - a Corestore of its own in a new run folder of the data folder (the library read's guarded folder), removed when
//    the run ends, so nothing that was fetched stays on this computer except the file the caller saves;
//  - one swarm, made with the caller's bootstrap list (none given and the real network not asked for with
//    publicNetwork: true: refused at once);
//  - the drive's two topics (its index core and its blobs core) are joined only for this run, and each core is
//    attached to each connection with core.replicate(conn), one core at a time. Corestore.replicate is never used: it
//    would attach every core of the store (checked in source). The blobs core can be opened only after the index is
//    held, so its topic is joined when it opens;
//  - the file's length is read from the index first; above 10,000,000 bytes nothing is downloaded;
//  - the bytes are read at the signed version, held in memory, hashed, and given back only when the hash is equal.
// The result is { status: 'ok', bytes } or { status } with 'mismatch', 'too-big' or 'unreachable'. Nothing is saved
// here.

const noop = () => {};
const LINK = /^hyper:\/\/([0-9a-f]{64})\/([0-9a-f]{64})$/;
const HEX64 = /^[0-9a-f]{64}$/;

export function checkAttachmentLink(body) {
  if (typeof body?.attachment !== 'string') return { ok: false, reason: 'no-attachment' };
  const hasVersion = body.attachment_version !== undefined;
  const hasHash = body.attachment_hash !== undefined;
  if (!hasVersion && !hasHash) return { ok: false, reason: 'no-fingerprint' };
  const form = LINK.exec(body.attachment);
  const version = body.attachment_version;
  if (!hasVersion || !hasHash || form === null || typeof body.attachment_hash !== 'string'
    || !HEX64.test(body.attachment_hash) || form[2] !== body.attachment_hash
    || !Number.isSafeInteger(version) || version < 1) {
    return { ok: false, reason: 'bad-link' };
  }
  return { ok: true, key: form[1], hash: form[2], version };
}

// Step 17.4c (D223): a fetch needs a list of test-network entries, or the real network asked for with exactly `true`
// (the client's "save the file" reaches the network the way its "refresh" does). Neither is no choice.
export function checkNetworkChoice({ bootstrap, publicNetwork } = {}) {
  if (Array.isArray(bootstrap) && bootstrap.length > 0) return { ok: true };
  if (publicNetwork === true) return { ok: true };
  return { ok: false };
}

export async function fetchAttachment({
  dataDir, key, hash, version, bootstrap, publicNetwork = false, timeoutMs = 30000,
}) {
  if (!checkNetworkChoice({ bootstrap, publicNetwork }).ok) {
    throw new Error('fetchAttachment: a bootstrap list is required; '
      + 'the public network is used only when publicNetwork: true is passed');
  }
  // the network libraries load only when a file is fetched
  const { makeSwarm } = await import('./sync.js');
  // The run folder is made, and removed, by the guarded code of the library read (src/library-read.js): inside
  // <data folder>/library-read/, named run- and 32 hex, never through a link, and leftovers of a killed run are removed
  // by the next run. This file adds no removal of its own.
  const { runRoot, removeRunFolder, cleanLeftovers, RUN_PRIMARY_KEY } = await import('./library-read.js');
  const realDir = realpathSync(dataDir);
  await cleanLeftovers(realDir);
  mkdirSync(runRoot(realDir), { recursive: true, mode: 0o700 });
  const folder = path.join(runRoot(realDir), `run-${randomBytes(16).toString('hex')}`);
  mkdirSync(folder, { mode: 0o700 });
  let store = null;
  let drive = null;
  let view = null;
  let swarm = null;
  let timer = null;
  try {
    store = new Corestore(folder, { primaryKey: RUN_PRIMARY_KEY, unsafe: true });
    drive = new Hyperdrive(store, Buffer.from(key, 'hex'));
    await drive.ready();
    swarm = makeSwarm(bootstrap, { publicNetwork });
    const connections = [];
    let blobsCore = null;
    swarm.on('connection', (conn) => {
      conn.on('error', noop);
      connections.push(conn);
      drive.core.replicate(conn);
      if (blobsCore !== null) blobsCore.replicate(conn);
    });
    swarm.join(drive.core.discoveryKey, { client: true, server: false });

    const work = (async () => {
      await swarm.flush();
      // The drive's version is not known yet (checked by probe: update() gave false and version 1 while the signed
      // version 2 was still readable); the checkout below waits for the entries it needs, and the time limit ends it.
      const blobs = await drive.getBlobs(); // opens once the index is held
      blobsCore = blobs.core;
      for (const conn of connections) blobsCore.replicate(conn);
      swarm.join(blobsCore.discoveryKey, { client: true, server: false });
      view = drive.checkout(version);
      const entry = await view.entry(`/${hash}`);
      if (entry === null) return { status: 'unreachable' };
      if (entry.value.blob.byteLength > ATTACHMENT_MAX) return { status: 'too-big' };
      const bytes = await view.get(`/${hash}`);
      if (bytes === null) return { status: 'unreachable' };
      if (attachmentHash(bytes) !== hash) return { status: 'mismatch' };
      return { status: 'ok', bytes: Buffer.from(bytes) };
    })().catch(() => ({ status: 'unreachable' }));
    const limit = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ status: 'unreachable' }), timeoutMs);
    });
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
    if (swarm !== null) await swarm.destroy().catch(noop);
    if (view !== null) await view.close().catch(noop);
    if (drive !== null) await drive.close().catch(noop);
    if (store !== null) await store.close().catch(noop);
    removeRunFolder(realDir, folder);
  }
}
