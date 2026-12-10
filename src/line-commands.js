import { readCopies } from './copies-file.js';
import { readHeldLogs, saveHeldBase } from './held-logs.js';
import { onCheckIn, baseLogsOf, copiesOrAsk, baseCopyLength } from './steward-checkin.js';
import {
  makeProposal, signAcceptance, signProposalSecond, signAcceptanceSecond, signWithdrawal, signCut, PartnerRefusal,
  SENTENCES,
} from './partners.js';
import { readLineFile, writeLineFile, SECOND_PROPOSAL, SECOND_ACCEPTANCE } from './line-file.js';
import { readSlips } from './slips-file.js';
import { RoomError } from './room-wire.js';
import { blockHash } from './partners-facts.js';
import { judgeCandidate } from './resolver.js';
import { blockFromBytes, verifyEntries } from './log.js';
import { logKeyFromNodeId } from './derivation.js';
import { checkWitnessProofs } from './witness-proof.js';
import { seeNumber } from './steward-flow.js';
import { plain } from './query.js';

// Step 17.5d.2a (D234): every name and message that comes from another steward's log or from a base is shown
// through `plain`, the one rule of src/query.js, so that it cannot flip, hide or end a line on the screens that
// ask for a yes. Only what is drawn goes through it: ids, citations, signatures, and every value that is
// compared, signed or written are never changed.

// The `line` commands of a steward (step 15A.2; D184 OD1 A and OD4 A, D185 S2 A): propose a line at the base
// the steward is checked in at, and see who waits there. One check-in. What the proposal rests on (the logs of
// both bases and of the nodes it cites) comes from what this device already holds: the home base's logs from
// the visit that wrote the home hall, the logs of this base's hall from the check-in itself
// (src/steward-checkin.js, src/held-logs.js). The client picks the set that the rules accept, shows it with
// names, and asks once for the whole bundle (OD4 A). The sentences are
// WORDING.md D184 (block D) and D185; the writer's refusals are D169 and D170, printed as the library gives them.

const LINE_NEEDS = 'line needs propose, pending, accept, cosign, withdraw or cut.'; // U13 (D214, owner 2026-11-26)
// U1 to U8 (D214, owner 2026-11-26, as written): the sentences of the file flow of the two peers per side
const LINE_PROPOSE_USAGE = "line propose needs your node, the base's address and --out <file> or --send <file>, "
  + 'for example: line propose op/1 --address 127.0.0.1:4000 --out proposal.json'; // U1
const LINE_ACCEPT_USAGE = "line accept needs your node, the base's address and --out <file> or --send <file>, "
  + 'for example: line accept op/1 --address 127.0.0.1:4000 --out acceptance.json'; // U2
const LINE_COSIGN_USAGE = "line cosign needs your node, a file and the base's address, "
  + 'for example: line cosign op/1 proposal.json --address 127.0.0.1:4000'; // U3
const FILE_UNUSABLE = 'That file cannot be used. Nothing was written.'; // U4
const PROPOSAL_NOT_SIGNED_YET = 'The second peer has not signed this file yet. Nothing was sent.'; // U5
const ACCEPTANCE_NOT_SIGNED_YET = 'The second peer has not signed this file yet. Nothing was written.'; // U6
const ACCEPTANCE_SECOND_SAVED = 'The second signature is saved. '
  + 'The first accepter writes the line with this file.'; // U7
const ALREADY_SIGNED = 'This file already has a second signature. Nothing was changed.'; // U8
// Step 16.7 (finding 16, OWNER DECISION 2): a line counts for a reader only when the home base holds the proposer's
// log with the "real" the line rests on, and a copy left earlier is older than the log now. Wording approved by the
// owner (2026-11-23).
// W-a
const OLDER_COPY_HERE = 'Leave a new copy here so that the line counts. '
  + "This base holds an older copy of your node's log.";
const olderCopyAtHome = (homeName) => `Check in at ${homeName} and leave a new copy of this node's log there, `
  + 'so that the line counts.'; // W-b
const ownLength = async (store, name) => (await store.readNode(name)).blocks.length;
const NO_HOME = 'Your node has no home hall yet. A line is proposed from your home base. Nothing was written.';
const HOME_SIDE_MISSING = 'This device does not hold the logs this line rests on. '
  + 'Check in at your home base again, then try again. Nothing was written.';
const HERE_SIDE_MISSING = 'This device does not hold the logs this line rests on. '
  + 'Leave a copy at this base first, then try again. Nothing was written.';
const SUMMARY = 'You are about to propose a line between these two bases:';
const QUESTION = 'Propose this line? Type view <number> to look at a proof in full, or yes or no: ';
const NOT_PROPOSED = 'No line was proposed.';
// D213 (1), owner 2026-11-26: C1 to C4, C6 and C7 (C6 as the owner changed it); C5 is SENTENCES.S19 (src/partners.js)
// C1
const PROPOSAL_SAVED = 'The proposal is signed and saved. A second peer of your base must sign it at your home base.';
// C2
const SECOND_PROPOSAL_EXPLAINED = "A proposal needs two peers of the proposer's base. "
  + 'The second signs here, in person.';
// C3
const SECOND_QUESTION = 'Sign as second peer? Type yes or no: ';
// C4
const NOT_SIGNED = 'Nothing was signed.';
// C6
const SECOND_SAVED = 'The second signature is saved. '
  + 'The proposer takes this file to the other base and proposes the line there.';
// C7
const SECOND_ACCEPTANCE_EXPLAINED = 'An acceptance needs two peers of this base. The second signs here, in person.';
const SENT = 'Your proposal is sent. Waiting for a peer of this base to accept it. Press Enter to stop waiting.';
const WRITTEN = 'The line is written.';
const STOPPED = 'You stopped waiting. The proposal is gone. Send it again when you can stay checked in.';
const WAITING_HEADING = 'These stewards are waiting here:';
const NOBODY = 'No one is waiting here.';
const WRONG_NUMBER = 'Type one of the numbers shown.';
const NOT_CHECKED_IN = 'You are no longer checked in.';
const MAX_TRIES = 300;

const short = (id) => id.slice(0, 8);
const day = (ts) => String(ts).slice(0, 10);
const ended = (io) => typeof io.inputEnded === 'function' && io.inputEnded() === true;

// A base this device holds, read back from the store the visit fetched it into and checked again: { id, name,
// collectionId, collection, partners } or null when any of its logs is not there or does not check.
export async function readHeldBase(store, baseId) {
  const readLog = async (id, kind) => {
    const core = store.corestore.get({ key: Buffer.from(logKeyFromNodeId(id), 'hex'), writable: false });
    try {
      await core.ready();
      const blocks = [];
      for (let n = 0; n < core.length; n++) {
        blocks.push(blockFromBytes(Buffer.from(await core.get(n, { wait: false }))));
      }
      if (blocks.length === 0) return kind === 'base' ? null : [];
      return verifyEntries(id, blocks, kind) ? blocks : null;
    } catch {
      return null;
    } finally {
      await core.close().catch(() => {});
    }
  };
  const identity = await readLog(baseId, 'base');
  if (identity === null) return null;
  const named = identity[0].body;
  const collection = await readLog(named.collection_node_id, 'collection');
  const partners = await readLog(named.partners_node_id, 'partners');
  if (collection === null || partners === null) return null;
  return {
    id: baseId, name: named.name, collectionId: named.collection_node_id, partnersId: named.partners_node_id,
    collection, partners,
  };
}

// The nodes a base's hall holds now, in the order of its log, each with its citation.
function standing(base) {
  const state = new Map();
  base.collection.forEach((block, index) => {
    if (block.body?.action === 'added') state.set(block.body.target_node_id, { index, block });
    else if (block.body?.action === 'removed') state.delete(block.body.target_node_id);
  });
  return [...state].map(([id, e]) => ({
    id, index: e.index, ts: e.block.body.ts, citation: `${base.collectionId}:${e.index}:${blockHash(e.block.bytes)}`,
  }));
}

const registerOf = (blocks) => blocks?.find((b) => b.body?.type === 'register')?.body;

// What every `line` command does first: the node and the address, the store, the check-in. Resolves
// { store, conn, name, home, homeBase } or null after printing why (nothing half-done). `needHome` commands look
// at the home hall before the code is asked.
async function open(dir, args, io, env, { needHome }) {
  const at = args.indexOf('--address');
  const given = at !== -1 && at + 1 < args.length && !args[at + 1].startsWith('--');
  const rest = given ? [...args.slice(0, at), ...args.slice(at + 2)] : args;
  if (!given || rest.length !== 1 || rest[0].startsWith('--')) {
    io.err(`Error: ${env.usage}\n`);
    return null;
  }
  const address = env.parseAddress(args[at + 1]);
  if (address === null) {
    io.err(`Error: ${env.addressBad}\n`);
    return null;
  }
  const [name] = rest;
  const store = await env.openStore(dir, io);
  if (store === null) return null;
  const fail = async (message) => {
    io.err(`Error: ${message}\n`);
    await store.close();
    return null;
  };
  let home = null;
  let homeBase = null;
  if (needHome) {
    let blocks;
    try {
      blocks = (await store.readNode(name)).blocks;
    } catch (e) {
      return fail(e.message);
    }
    home = blocks.find((b) => b.body?.type === 'home')?.body ?? null;
    if (home === null) return fail(NO_HOME);
    homeBase = await readHeldBase(store, home.hall_base_id);
    if (homeBase === null) return fail(HOME_SIDE_MISSING);
  }
  const conn = await env.checkInAt(store, dir, name, address, io);
  if (conn === null) {
    await store.close();
    return null;
  }
  return { store, conn, name, home, homeBase };
}

// The end of every command: the connection and the store are closed.
async function close({ store, conn }) {
  await conn.close();
  await store.close();
}

// ---- propose ----
// `--out <file>` or `--send <file>` (step 17.3a, D213 (1)): exactly one of the two names, once, and a file after it.
function takeFileMode(args, names) {
  const at = args.map((a, i) => [a, i]).filter(([a]) => names.includes(a));
  if (at.length !== 1) return null;
  const [option, i] = at[0];
  const file = args[i + 1];
  if (file === undefined || file.startsWith('--')) return null;
  return { mode: option.slice(2), file, rest: [...args.slice(0, i), ...args.slice(i + 2)] };
}

// The second peer's two parts are written together: either all six fields are in the file, or none.
const hasSecond = (part, fields) => fields.every((k) => k in part);

async function linePropose(dir, args, io, env) {
  const given = takeFileMode(args, ['--out', '--send']);
  if (given === null) {
    io.err(`Error: ${LINE_PROPOSE_USAGE}\n`);
    return 1;
  }
  const loaded = given.mode === 'send' ? readLineFile(given.file) : null;
  if (given.mode === 'send' && (loaded === null || loaded.kind !== 'proposal')) {
    io.err(`Error: ${FILE_UNUSABLE}\n`);
    return 1;
  }
  const ctx = await open(dir, given.rest, io, env, { needHome: true });
  if (ctx === null) return 1;
  const { store, conn, name, homeBase } = ctx;
  try {
    const here = conn.slip.body.base_id;
    const copies = await copiesOrAsk(dir, io, { date: new Date().toISOString().slice(0, 10) });
    if (copies === null) return 1;
    if (!copies.some((c) => c.node === name && c.base_id === here)) {
      io.err(`Error: ${HERE_SIDE_MISSING}\n`);
      return 1;
    }
    await onCheckIn({ store, dir, conn, name, io });
    let fetched;
    try {
      fetched = await baseLogsOf(conn, store);
    } catch {
      io.err(`Error: ${HERE_SIDE_MISSING}\n`);
      return 1;
    }
    if (given.mode === 'send') {
      // the proposal the second peer signed, sent by the one who made it, while he is checked in here; the file must
      // be for this base, as `acceptSend` checks for an acceptance (A6)
      if (loaded.proposal.proposer_node_id !== store.nodeId(name) || loaded.to_base_id !== here) {
        io.err(`Error: ${FILE_UNUSABLE}\n`);
        return 1;
      }
      if (!hasSecond(loaded.proposal, SECOND_PROPOSAL)) {
        io.err(`Error: ${PROPOSAL_NOT_SIGNED_YET}\n`);
        return 1;
      }
      return await proposeAndWait({ dir, conn, store, name, homeBase, fetched, proposal: loaded.proposal, io });
    }
    const thisBase = {
      id: here, name: fetched.identity.blocks[0].body.name, collectionId: fetched.collection.id,
      partnersId: fetched.partners.id, collection: fetched.collection.blocks, partners: fetched.partners.blocks,
    };
    const own = await store.list();
    const ownIds = own.map((n) => n.nodeId);
    const nodes = new Map();
    for (const n of own) nodes.set(n.nodeId, (await store.readNode(n.name)).blocks);
    for (const [id, blocks] of readHeldLogs(dir)) if (!nodes.has(id)) nodes.set(id, blocks);
    const me = nodes.get(store.nodeId(name));
    const myId = store.nodeId(name);
    const nameOf = (id) => plain(registerOf(nodes.get(id))?.description ?? short(id)); // only shown
    // only shown (the "Home base:" line)
    const baseNames = new Map([[here, plain(thisBase.name)], [homeBase.id, plain(homeBase.name)]]);

    // the set the rules accept: two nodes of this base's hall that are not the steward's own, two of the home hall, and
    // the steward's own "real" on one of the first two
    const cited = standing(thisBase).filter((e) => !ownIds.includes(e.id) && nodes.has(e.id));
    const ownHall = standing(homeBase).filter((e) => nodes.has(e.id));
    if (cited.length < 2) { io.err(`Error: ${HERE_SIDE_MISSING}\n`); return 1; }
    if (ownHall.length < 2) { io.err(`Error: ${HOME_SIDE_MISSING}\n`); return 1; }
    const homeEntry = me.findIndex((b) => b.body?.type === 'home');
    const reals = me.map((b, seq) => ({ b, seq }))
      .filter(({ b }) => b.body?.type === 'witness' && b.body.word === 'real' && b.body.receipt_id !== undefined);
    const keyPair = store.nodeKeyPair(name);
    const held = {
      bases: [homeBase, thisBase].map((b) => ({
        id: b.id, collectionId: b.collectionId, partnersId: b.partnersId,
        collection: b.collection, partners: b.partners,
      })),
      nodes: [...nodes.values()], stewards: Object.fromEntries(ownIds.map((id) => [id, 'self'])),
      checkins: [{ session: conn.session, base: here, node: myId }], copies: [],
    };
    let proposal = null;
    let chosen = null;
    let last = null;
    let tries = 0;
    search: for (let i = 0; i < cited.length; i++) {
      for (let j = i + 1; j < cited.length; j++) {
        for (const { b, seq } of reals) {
          if (![cited[i].id, cited[j].id].includes(b.body.observed_node_id)) continue;
          for (let k = 0; k < ownHall.length; k++) {
            for (let l = k + 1; l < ownHall.length; l++) {
              if (++tries > MAX_TRIES) break search;
              try {
                proposal = makeProposal({
                  held, seedHex: Buffer.from(keyPair.secretKey).subarray(0, 32).toString('hex'), proposerNodeId: myId,
                  ownNodeIds: ownIds, fromBase: homeBase.id, toBase: here,
                  cited: [cited[i].citation, cited[j].citation],
                  ownCited: [ownHall[k].citation, ownHall[l].citation],
                  proposerHome: `${myId}:${homeEntry}:${blockHash(me[homeEntry].bytes)}`,
                  proposerReal: `${myId}:${seq}:${blockHash(b.bytes)}`, session: conn.session,
                });
                chosen = { cited: [cited[i], cited[j]], own: [ownHall[k], ownHall[l]], real: { b, seq } };
                break search;
              } catch (e) {
                if (!(e instanceof PartnerRefusal)) throw e;
                last = e;
              }
            }
          }
        }
      }
    }
    if (proposal === null) {
      io.err(`Error: ${last === null ? HERE_SIDE_MISSING : last.message}\n`);
      return 1;
    }

    // the summary and the question (D1 to D4); "see <number>" shows one proof in full
    const rows = [
      ...chosen.cited.map((e) => ({ kind: 'hall', e, base: thisBase })),
      ...chosen.own.map((e) => ({ kind: 'hall', e, base: homeBase })),
      { kind: 'real', b: chosen.real.b },
    ];
    const hallRow = (r, n) => `${n}  ${nameOf(r.e.id)}, in the hall since ${day(r.e.ts)}`;
    const realRow = (r, n) => `${n}  "real" on ${nameOf(r.b.body.observed_node_id)}, ${day(r.b.body.ts)}`;
    const text = (r, n) => (r.kind === 'hall' ? hallRow(r, n) : realRow(r, n));
    io.out([SUMMARY, `Your base: ${plain(homeBase.name)}, ${homeBase.id}`,
      `This base: ${plain(thisBase.name)}, ${here}`,
      `Your node: ${nameOf(myId)}`, "Proof from this base's hall:", text(rows[0], 1), text(rows[1], 2),
      'Proof from your own hall:', text(rows[2], 3), text(rows[3], 4),
      'Your own "real" at this base:', text(rows[4], 5),
      `This line shows publicly, and forever, that ${plain(homeBase.name)} and ${plain(thisBase.name)} are joined, `
      + `and that your node ${nameOf(myId)} signed it.`].join('\n') + '\n');
    const full = (r) => {
      if (r.kind === 'real') {
        const id = r.b.body.observed_node_id;
        return [`"real" on ${nameOf(id)}`, `Node id: ${id}`, `Date: ${r.b.body.ts}`,
          `Message: ${plain(r.b.body.message)}`,
          `Receipt check: ${checkWitnessProofs(r.b.body).ok ? 'PASS' : 'FAILED'}`];
      }
      const blocks = nodes.get(r.e.id);
      const type = registerOf(blocks)?.node_type;
      const homeOf = blocks.find((b) => b.body?.type === 'home')?.body;
      return [`Node: ${nameOf(r.e.id)}`, `Node id: ${r.e.id}`, ...(type === undefined ? [] : [`Node type: ${type}`]),
        ...(homeOf === undefined ? []
          : [`Home base: ${baseNames.get(homeOf.hall_base_id) ?? short(homeOf.hall_base_id)}`]),
        `Hall: ${plain(r.base.name)}, entry ${r.e.index}`, `In the hall since: ${day(r.e.ts)}`,
        `Log check: ${verifyEntries(r.e.id, blocks, 'node') ? 'PASS' : 'FAILED'}`];
    };
    for (;;) {
      const answer = String(await io.ask(QUESTION)).trim().toLowerCase();
      if (answer === 'yes') break;
      if (answer === 'no' || (answer === '' && ended(io))) {
        io.out(`${NOT_PROPOSED}\n`);
        return 0;
      }
      const n = seeNumber(answer);
      if (n !== null) io.out(`${n >= 1 && n <= rows.length ? full(rows[n - 1]).join('\n') : WRONG_NUMBER}\n`);
    }
    // D213 (1): the first peer's proposal waits in a file for its second peer, who signs it at the home base
    if (!writeLineFile(given.file, { kind: 'proposal', to_base_id: here, proposal }, { replace: false })) {
      io.err(`Error: ${FILE_UNUSABLE}\n`);
      return 1;
    }
    io.out(`${PROPOSAL_SAVED}\n`);
    return 0;
  } finally {
    await close(ctx);
  }
}

// Sends a proposal that both its peers signed and waits for a peer of this base to accept it (end of `line propose`).
async function proposeAndWait({ dir, conn, store, name, homeBase, fetched, proposal, io }) {
  try {
    await conn.propose(proposal);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  io.out(`${SENT}\n`);
  // The proposal lives only while this connection does. It is taken off the list when a peer accepts it; Enter first
  // ends the wait, and the connection with it.
  const accepted = conn.whenAccepted().then((line) => (line === null ? 'closed' : 'accepted'));
  const first = await Promise.race([io.ask('').then(() => 'enter'), accepted]);
  if (first === 'accepted') {
    // Step 15A.2c (D187 (1)): still checked in, the device asks the base for its partner log again, so it holds the
    // acceptance now and the `joined` hand-over at the home base needs no second visit. Step 16.6 (D201): and it
    // keeps the base's logs with that log in the kept file the view reads. Never fails the command: what cannot be
    // taken now is taken at the next visit here.
    await keepAfterAct(dir, conn, fetched);
    io.out(`${WRITTEN}\n`);
    // W-b: the copy kept from the home base is shorter than this device's log
    let kept = 0;
    try { kept = readHeldLogs(dir).get(store.nodeId(name))?.length ?? 0; } catch { kept = 0; }
    if (kept < await ownLength(store, name)) io.out(`${olderCopyAtHome(plain(homeBase.name))}\n`);
  } else if (first === 'closed') io.out(`${NOT_CHECKED_IN}\n`);
  else io.out(`${STOPPED}\n`);
  return 0;
}

// ---- what accept, withdraw and cut share ----

// Step 16.6 (D201): after an act written at this base, the device asks the base for its partner log again, as
// `line propose` does (D187 (1)), and keeps the base's logs with that grown partner log in the kept file that `show`
// and `query` read (src/held-logs.js), so its own view shows the act at once. Never fails the command: what cannot
// be taken now is taken at the next visit here, and the kept copy stays as it was (a log is taken only whole and
// checked; the file is written whole or not at all).
async function keepAfterAct(dir, conn, fetched) {
  try {
    const grown = await conn.refetchBaseLog({ which: 'partners', held: fetched.partners });
    saveHeldBase(dir, fetched.baseId, fetched.identity.blocks, fetched.collection.blocks, {
      partners: grown.blocks, answered: true, // the base itself just answered
    });
  } catch { /* the next visit */ }
}

// The node logs this device holds (its own nodes and the kept hall logs) and the steward's own node ids.
async function knownNodes(store, dir) {
  const own = await store.list();
  const nodes = new Map();
  for (const n of own) nodes.set(n.nodeId, (await store.readNode(n.name)).blocks);
  for (const [id, blocks] of readHeldLogs(dir)) if (!nodes.has(id)) nodes.set(id, blocks);
  return { nodes, ownIds: own.map((n) => n.nodeId) };
}

const nameIn = (nodes, id) => plain(registerOf(nodes.get(id))?.description ?? short(id)); // only shown, never compared
const idOfCitation = (citation) => String(citation).split(':')[0];
const seqOfCitation = (citation) => Number(String(citation).split(':')[1]);

// The three logs of a base as open cores of this device's store, in the order a bring names them. close() ends them.
async function baseCores(store, base) {
  const logs = [];
  const open = async (id, kind) => {
    const core = store.corestore.get({ key: Buffer.from(logKeyFromNodeId(id), 'hex'), writable: false });
    await core.ready();
    logs.push({ kind, id, core });
  };
  await open(base.id, 'identity');
  await open(base.collectionId, 'collection');
  await open(base.partnersId, 'partners');
  return { logs, close: async () => { for (const l of logs) await l.core.close().catch(() => {}); } };
}

// The node logs behind some entries of a base's hall, as far as this device holds them: the witnesses their `added`
// entries cite first, then the nodes they are about; at most 8 (what one bring takes). A Map of node id -> blocks.
function evidenceFor(base, nodes, citations) {
  const picked = new Map();
  for (const id of neededFor(base, citations)) {
    if (picked.size < 8 && nodes.has(id)) picked.set(id, nodes.get(id));
  }
  return picked;
}

// The node ids behind some entries of a base's hall, held or not: the witnesses their `added` entries cite first,
// then the nodes they are about (each once).
function neededFor(base, citations) {
  const witnesses = [];
  const targets = [];
  for (const c of citations) {
    const body = base.collection[seqOfCitation(c)]?.body;
    if (!body) continue;
    targets.push(body.target_node_id);
    for (const w of [body.real_1, body.real_2]) if (typeof w === 'string') witnesses.push(idOfCitation(w));
  }
  return [...new Set([...witnesses, ...targets])];
}

// Step 15A.3b (F37, OWNER DECISION 3 C2): the base judges a line together with every earlier line between the same
// two bases (a remade line names the one it remakes), so a withdrawal brings the logs behind the other base's side of
// ALL of them, the line acted on first, then the newest earlier ones; at most `limit` logs (what one bring takes).
// `missing` lists the logs that are needed and that this device does not hold.
// { bring: Map of node id -> blocks, missing: [node id] }.
const BRING_LIMIT = 24;
function pairEvidence(thisBase, other, nodes, current, limit = BRING_LIMIT) {
  const earlier = [];
  for (const b of [thisBase, other]) {
    for (const block of b.partners) {
      const e = block.body;
      const ofPair = [e?.from_base_id, e?.base_id].every((x) => [thisBase.id, other.id].includes(x));
      if (e?.action === 'accepted' && e !== current && ofPair) earlier.push(e);
    }
  }
  const needed = [];
  for (const e of [current, ...earlier.reverse()]) {
    const cited = other.id === e.from_base_id ? [e.own_cited_1, e.own_cited_2] : [e.cited_1, e.cited_2];
    for (const id of neededFor(other, cited)) if (!needed.includes(id)) needed.push(id);
    // D213 (S9): the base judges both second peers of the line too, so their node logs are needed as well
    for (const id of [e.proposer2_node_id, e.accepter2_node_id]) {
      if (id !== undefined && !needed.includes(id)) needed.push(id);
    }
  }
  const bring = new Map();
  for (const id of needed) if (bring.size < limit && nodes.has(id)) bring.set(id, nodes.get(id));
  return { bring, missing: needed.filter((id) => !nodes.has(id)) };
}

const MISSING_PROPOSER_BASE = "This device does not hold the logs of the proposer's base. "
  + 'Leave a copy there first, then try again. Nothing was written.';
const ACCEPT_SUMMARY = 'You are about to accept this line:';
const ACCEPT_QUESTION = 'Accept this line? Type view <number> to look at a proof in full, or yes or no: ';
const NOT_WRITTEN = 'No line was written.';
const PICK_NUMBER = 'Type the number: ';

// ---- accept ----
// D213 (1): the first accepter signs and saves the acceptance (`--out`); a second peer of this base signs it
// (`line cosign`); the first accepter writes the line (`--send`).
async function lineAccept(dir, args, io, env) {
  const given = takeFileMode(args, ['--out', '--send']);
  if (given === null) {
    io.err(`Error: ${LINE_ACCEPT_USAGE}\n`);
    return 1;
  }
  const loaded = given.mode === 'send' ? readLineFile(given.file) : null;
  if (given.mode === 'send' && (loaded === null || loaded.kind !== 'acceptance')) {
    io.err(`Error: ${FILE_UNUSABLE}\n`);
    return 1;
  }
  const ctx = await open(dir, given.rest, io, env, { needHome: false });
  if (ctx === null) return 1;
  const { store, conn, name } = ctx;
  try {
    const here = conn.slip.body.base_id;
    await onCheckIn({ store, dir, conn, name, io });
    if (given.mode === 'send') return await acceptSend({ dir, store, conn, io, env, name, loaded });
    let ids;
    try {
      ids = await conn.pendingProposers();
    } catch (e) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    if (ids.length === 0) {
      io.out(`${NOBODY}\n`);
      return 0;
    }
    const { nodes, ownIds } = await knownNodes(store, dir);
    const myId = store.nodeId(name);
    const myBlocks = nodes.get(myId);
    const homeIndex = myBlocks.findIndex((b) => b.body?.type === 'home');
    if (homeIndex < 0) {
      io.err(`Error: ${NO_HOME}\n`);
      return 1;
    }
    let fetched;
    try {
      fetched = await baseLogsOf(conn, store);
    } catch (e) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    const thisBase = {
      id: here, name: fetched.identity.blocks[0].body.name, collectionId: fetched.collection.id,
      partnersId: fetched.partners.id, collection: fetched.collection.blocks, partners: fetched.partners.blocks,
    };
    // which proposal: the only one, or the one the steward picks from the list
    const proposals = [];
    for (const id of ids) {
      try {
        proposals.push({ id, proposal: await conn.pendingProposal(id) });
      } catch (e) {
        io.err(`Error: ${e.message}\n`);
        return 1;
      }
    }
    const fromBases = new Map();
    for (const { proposal } of proposals) {
      if (!fromBases.has(proposal.from_base_id)) {
        fromBases.set(proposal.from_base_id, await readHeldBase(store, proposal.from_base_id));
      }
    }
    let chosen = proposals[0];
    if (proposals.length > 1) {
      const row = (p, i) => {
        const base = plain(fromBases.get(p.proposal.from_base_id)?.name ?? short(p.proposal.from_base_id));
        return `${i + 1}  ${nameIn(nodes, p.id)}, home base ${base}`;
      };
      io.out(`${[WAITING_HEADING, ...proposals.map(row)].join('\n')}\n`);
      for (;;) {
        const answer = String(await io.ask(PICK_NUMBER)).trim();
        if (answer === '' && ended(io)) {
          io.out(`${NOT_WRITTEN}\n`);
          return 0;
        }
        const n = /^\d{1,4}$/.test(answer) ? Number(answer) : 0;
        if (n >= 1 && n <= proposals.length) { chosen = proposals[n - 1]; break; }
        io.out(`${WRONG_NUMBER}\n`);
      }
    }
    const { proposal } = chosen;
    const fromBase = fromBases.get(proposal.from_base_id);
    if (fromBase === null || fromBase === undefined) {
      io.err(`Error: ${MISSING_PROPOSER_BASE}\n`);
      return 1;
    }

    // the summary (D12, D13, D14); "see <number>" shows one proof in full
    const hallRow = (base, citation) => {
      const entry = base.collection[seqOfCitation(citation)];
      const id = entry?.body?.target_node_id;
      return { kind: 'hall', base, id, index: seqOfCitation(citation), ts: entry?.body?.ts };
    };
    const realBlock = nodes.get(proposal.proposer_node_id)?.[seqOfCitation(proposal.proposer_real)];
    const rows = [hallRow(thisBase, proposal.cited_1), hallRow(thisBase, proposal.cited_2),
      hallRow(fromBase, proposal.own_cited_1), hallRow(fromBase, proposal.own_cited_2), { kind: 'real', b: realBlock }];
    const text = (r, n) => {
      if (r.kind === 'real') {
        if (r.b === undefined) {
          return `${n}  "real", entry ${seqOfCitation(proposal.proposer_real)} of ${short(proposal.proposer_node_id)}`;
        }
        return `${n}  "real" on ${nameIn(nodes, r.b.body.observed_node_id)}, ${day(r.b.body.ts)}`;
      }
      return `${n}  ${nameIn(nodes, r.id)}, in the hall since ${day(r.ts)}`;
    };
    const theirName = nameIn(nodes, proposal.proposer_node_id);
    io.out([ACCEPT_SUMMARY, `Their base: ${plain(fromBase.name)}, ${fromBase.id}`,
      `This base: ${plain(thisBase.name)}, ${here}`,
      `Their node: ${theirName}`, "Proof from this base's hall:", text(rows[0], 1), text(rows[1], 2),
      'Proof from their hall:', text(rows[2], 3), text(rows[3], 4), 'Their "real" at this base:', text(rows[4], 5),
      `This line shows publicly, and forever, that ${plain(fromBase.name)} and ${plain(thisBase.name)} are joined, `
      + `and that ${theirName} and your node ${nameIn(nodes, myId)} signed it.`].join('\n') + '\n');
    const full = (r) => {
      if (r.kind === 'real') {
        if (r.b === undefined) return ['This device does not hold that entry.'];
        const id = r.b.body.observed_node_id;
        return [`"real" on ${nameIn(nodes, id)}`, `Node id: ${id}`, `Date: ${r.b.body.ts}`,
          `Message: ${plain(r.b.body.message)}`,
          `Receipt check: ${checkWitnessProofs(r.b.body).ok ? 'PASS' : 'FAILED'}`];
      }
      const blocks = nodes.get(r.id);
      if (blocks === undefined) return [`Node id: ${r.id}`, `Hall: ${plain(r.base.name)}, entry ${r.index}`];
      const type = registerOf(blocks)?.node_type;
      return [`Node: ${nameIn(nodes, r.id)}`, `Node id: ${r.id}`, ...(type === undefined ? [] : [`Node type: ${type}`]),
        `Hall: ${plain(r.base.name)}, entry ${r.index}`, `In the hall since: ${day(r.ts)}`,
        `Log check: ${verifyEntries(r.id, blocks, 'node') ? 'PASS' : 'FAILED'}`];
    };
    for (;;) {
      const answer = String(await io.ask(ACCEPT_QUESTION)).trim().toLowerCase();
      if (answer === 'yes') break;
      if (answer === 'no' || (answer === '' && ended(io))) {
        io.out(`${NOT_WRITTEN}\n`);
        return 0;
      }
      const n = seeNumber(answer);
      if (n !== null) io.out(`${n >= 1 && n <= rows.length ? full(rows[n - 1]).join('\n') : WRONG_NUMBER}\n`);
    }

    // sign: the receipt of this base for the proposer, the slip of the proposer's base, the copies left
    const keyPair = store.nodeKeyPair(name);
    let signed;
    try {
      const receipt = await conn.requestReceipt(proposal.proposer_node_id);
      const slips = readSlips(dir).filter((s) => s.body.base_id === proposal.from_base_id && s.body.node_id === myId);
      const copies = await copiesOrAsk(dir, io, { date: new Date().toISOString().slice(0, 10) });
      if (copies === null) return 1;
      signed = signAcceptance({
        seedHex: Buffer.from(keyPair.secretKey).subarray(0, 32).toString('hex'), accepterNodeId: myId,
        ownNodeIds: ownIds, toBase: here, proposal,
        accepterHome: `${myId}:${homeIndex}:${blockHash(myBlocks[homeIndex].bytes)}`,
        receipt: { receipt_id: receipt.id, receipt_sig: receipt.sig, observed_sig: receipt.observed_sig },
        slip: slips.at(-1) ?? {}, copiesLeft: copies.filter((c) => c.node === name).map((c) => c.base_id),
      });
    } catch (e) {
      if (e instanceof PartnerRefusal || e instanceof RoomError) {
        io.err(`Error: ${e.message}\n`);
        return 1;
      }
      throw e;
    }
    // D213 (1): the signed acceptance waits in a file for the second peer of this base
    const file = { kind: 'acceptance', proposer: chosen.id, to_base_id: here, proposal, acceptance: signed };
    if (!writeLineFile(given.file, file, { replace: false })) {
      io.err(`Error: ${FILE_UNUSABLE}\n`);
      return 1;
    }
    io.out(`${SECOND_ACCEPTANCE_EXPLAINED}\n`);
    return 0;
  } finally {
    await close(ctx);
  }
}

// The end of `line accept --send`: the acceptance both peers of this base signed, brought to the base with the logs it
// rests on (the proposer's base, and the node logs of the second peers), and written there.
async function acceptSend({ dir, store, conn, io, env, name, loaded }) {
  const { proposal, acceptance } = loaded;
  if (acceptance.accepter_node_id !== store.nodeId(name) || loaded.to_base_id !== conn.slip.body.base_id) {
    io.err(`Error: ${FILE_UNUSABLE}\n`);
    return 1;
  }
  if (!hasSecond(acceptance, SECOND_ACCEPTANCE)) {
    io.err(`Error: ${ACCEPTANCE_NOT_SIGNED_YET}\n`);
    return 1;
  }
  let fetched;
  try {
    fetched = await baseLogsOf(conn, store);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  const fromBase = await readHeldBase(store, proposal.from_base_id);
  if (fromBase === null) {
    io.err(`Error: ${MISSING_PROPOSER_BASE}\n`);
    return 1;
  }
  const { nodes } = await knownNodes(store, dir);
  // hand the proposer's base to the base: its three logs as cores, the node logs behind its hall as frames (D186 (1))
  const cores = await baseCores(store, fromBase);
  try {
    const bring = evidenceFor(fromBase, nodes, [proposal.own_cited_1, proposal.own_cited_2]);
    // the base judges both second peers too, so their logs come along when this device holds them
    for (const id of [proposal.proposer2_node_id, acceptance.accepter2_node_id]) {
      if (nodes.has(id) && !bring.has(id)) bring.set(id, nodes.get(id));
    }
    await conn.bring({ base: fromBase.id, logs: cores.logs, nodes: bring });
    await conn.accept({ proposer: loaded.proposer, acceptance: { ...acceptance } });
  } catch (e) {
    if (!(e instanceof RoomError)) throw e;
    io.err(`Error: ${e.message}\n`);
    return 1;
  } finally {
    await cores.close();
  }
  await keepAfterAct(dir, conn, fetched);
  io.out(`${WRITTEN}\n`);
  return 0;
}

// ---- cosign: the second peer of a side (D213 (1), S9) ----
// `line cosign <node> <file> --address host:port`. The file is a proposal (made by `line propose --out`) that a
// second peer of the proposer's base signs, checked in at that base; or an acceptance (made by `line accept --out`)
// that a second peer of the receiving base signs, checked in there. Nothing is written to any log; the file gets
// the six fields.
async function lineCosign(dir, args, io, env) {
  const positional = [];
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    // `--address` as the last word has no value: it is left out, so the count below is short and the usage is said
    if (args[i] !== '--address') {
      positional.push(args[i]);
    } else {
      if (i + 1 < args.length) rest.push(args[i], args[i + 1]);
      i++;
    }
  }
  if (positional.length !== 2 || rest.length !== 2) {
    io.err(`Error: ${LINE_COSIGN_USAGE}\n`);
    return 1;
  }
  const [node, file] = positional;
  const data = readLineFile(file);
  const isAcceptance = data !== null && data.kind === 'acceptance';
  const second = data === null ? null : (isAcceptance ? SECOND_ACCEPTANCE : SECOND_PROPOSAL);
  const part = data === null ? null : (isAcceptance ? data.acceptance : data.proposal);
  if (data === null) {
    io.err(`Error: ${FILE_UNUSABLE}\n`);
    return 1;
  }
  if (hasSecond(part, second)) {
    io.err(`Error: ${ALREADY_SIGNED}\n`);
    return 1;
  }
  const ctx = await open(dir, [node, ...rest], io, env, { needHome: false });
  if (ctx === null) return 1;
  const { store, conn, name } = ctx;
  try {
    const here = conn.slip.body.base_id;
    // the second peer is a peer of the base they sign at, and are checked in at it: the proposer's base for a
    // proposal, this (the receiving) base for an acceptance
    const signAt = isAcceptance ? data.to_base_id : data.proposal.from_base_id;
    const { nodes, ownIds } = await knownNodes(store, dir);
    const myId = store.nodeId(name);
    const myBlocks = nodes.get(myId);
    const homeIndex = myBlocks.findIndex((b) => b.body?.type === 'home');
    if (here !== signAt || homeIndex < 0 || myBlocks[homeIndex].body.hall_base_id !== signAt) {
      io.err(`Error: ${SENTENCES.W5}\n`);
      return 1;
    }
    if (ownIds.includes(data.proposal.proposer_node_id)) {
      io.err(`Error: ${SENTENCES.S19}\n`);
      return 1;
    }
    io.out(`${isAcceptance ? SECOND_ACCEPTANCE_EXPLAINED : SECOND_PROPOSAL_EXPLAINED}\n`);
    const answer = String(await io.ask(SECOND_QUESTION)).trim().toLowerCase();
    if (answer !== 'yes') {
      io.out(`${NOT_SIGNED}\n`);
      return 0;
    }
    const keyPair = store.nodeKeyPair(name);
    const seedHex = Buffer.from(keyPair.secretKey).subarray(0, 32).toString('hex');
    const secondHome = `${myId}:${homeIndex}:${blockHash(myBlocks[homeIndex].bytes)}`;
    let added;
    try {
      added = isAcceptance
        ? signAcceptanceSecond({
          seedHex, secondNodeId: myId, ownNodeIds: ownIds, toBase: here, proposal: data.proposal,
          acceptance: data.acceptance, secondHome, slip: conn.slip,
        })
        : signProposalSecond({
          seedHex, secondNodeId: myId, ownNodeIds: ownIds, toBase: data.to_base_id, proposal: data.proposal, secondHome,
          slip: conn.slip,
        });
    } catch (e) {
      if (!(e instanceof PartnerRefusal)) throw e;
      // a first signature that does not check: the file cannot be used (A19, U4)
      io.err(`Error: ${e.code === 'first-signature' ? FILE_UNUSABLE : e.message}\n`);
      return 1;
    }
    const next = isAcceptance
      ? { ...data, acceptance: { ...data.acceptance, ...added } }
      : { ...data, proposal: { ...data.proposal, ...added } };
    if (!writeLineFile(file, next, { replace: true })) {
      io.err(`Error: ${FILE_UNUSABLE}\n`);
      return 1;
    }
    io.out(`${isAcceptance ? ACCEPTANCE_SECOND_SAVED : SECOND_SAVED}\n`);
    return 0;
  } finally {
    await close(ctx);
  }
}

// ---- withdraw ----
const WITHDRAW_HEADING = 'Lines you may withdraw at this base:';
const LINE_PROMPT = 'Type view <number> to look at a line in full, or choose <number>: ';
const WITHDRAW_REASON = 'Reason (optional, press Enter to leave empty, up to 120 characters): ';
const WITHDRAW_QUESTION = 'Withdraw this line? Type yes or no: ';
const WITHDRAWN = 'The line is withdrawn.';
const NOT_WITHDRAWN = 'No line was withdrawn.';
const NO_LINE_TO_WITHDRAW = 'You have no line to withdraw at this base.';

// `choose <number>` as the lists take it (the word was "pick" before 17.7, D239): the number, or null when it is
// not one.
const pickNumber = (answer) => {
  const m = /^choose\s+(\d{1,4})$/.exec(answer);
  return m === null ? null : Number(m[1]);
};

// The lines in the partner logs of the bases this device holds that the steward's node signed (proposed or
// accepted) and that no withdrawal or cut ends: { citation, body, role }.
function signedLines(bases, myId) {
  const ended = new Set();
  for (const b of bases) {
    for (const block of b.partners) {
      if ((block.body?.action === 'withdrawn' || block.body?.action === 'cut') && typeof block.body.line === 'string') {
        ended.add(block.body.line);
      }
    }
  }
  const found = [];
  for (const b of bases) {
    b.partners.forEach((block, seq) => {
      const body = block.body;
      // D214 (8): the second peers of each side may withdraw too (their row says "signed", L1)
      const first = body?.proposer_node_id === myId || body?.accepter_node_id === myId;
      const second = body?.proposer2_node_id === myId || body?.accepter2_node_id === myId;
      if (body?.action !== 'accepted' || (!first && !second)) return;
      const citation = `${b.partnersId}:${seq}:${blockHash(block.bytes)}`;
      const role = !first ? 'signed' : body.proposer_node_id === myId ? 'proposed' : 'accepted';
      if (!ended.has(citation)) found.push({ citation, body, role });
    });
  }
  return found;
}

// The home base's name and logs of this device for every base of copies.json other than this one (read back, checked).
async function otherBases(store, copies, here, name) {
  const held = new Map();
  for (const c of copies.filter((x) => x.node === name && x.base_id !== here)) {
    if (!held.has(c.base_id)) held.set(c.base_id, await readHeldBase(store, c.base_id));
  }
  return [...held.values()].filter((b) => b !== null);
}

async function lineWithdraw(dir, args, io, env) {
  const ctx = await open(dir, args, io, env, { needHome: false });
  if (ctx === null) return 1;
  const { store, conn, name } = ctx;
  try {
    const here = conn.slip.body.base_id;
    await onCheckIn({ store, dir, conn, name, io });
    let fetched;
    try {
      fetched = await baseLogsOf(conn, store);
    } catch (e) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    const thisBase = {
      id: here, name: fetched.identity.blocks[0].body.name, collectionId: fetched.collection.id,
      partnersId: fetched.partners.id, collection: fetched.collection.blocks, partners: fetched.partners.blocks,
    };
    const copies = await copiesOrAsk(dir, io, { date: new Date().toISOString().slice(0, 10) });
    if (copies === null) return 1;
    const others = await otherBases(store, copies, here, name);
    const { nodes } = await knownNodes(store, dir);
    const myId = store.nodeId(name);
    const myBlocks = nodes.get(myId);
    const homeIndex = myBlocks.findIndex((b) => b.body?.type === 'home');
    if (homeIndex < 0) {
      io.err(`Error: ${NO_HOME}\n`);
      return 1;
    }
    const baseName = (id) => plain([thisBase, ...others].find((b) => b.id === id)?.name ?? short(id)); // only shown
    const lines = signedLines([thisBase, ...others], myId);
    if (lines.length === 0) {
      io.out(`${NO_LINE_TO_WITHDRAW}\n`);
      return 0;
    }
    const between = (l) => `${baseName(l.body.from_base_id)} and ${baseName(l.body.base_id)}`;
    const row = (l, i) => `${i + 1}  ${between(l)}, you ${l.role} it on ${day(l.body.ts)}`;
    io.out(`${[WITHDRAW_HEADING, ...lines.map(row)].join('\n')}\n`);
    const full = (l) => [`Between: ${baseName(l.body.from_base_id)} and ${baseName(l.body.base_id)}`,
      `Proposed by: ${nameIn(nodes, l.body.proposer_node_id)}`, `Node id: ${l.body.proposer_node_id}`,
      `Accepted by: ${nameIn(nodes, l.body.accepter_node_id)}`, `Node id: ${l.body.accepter_node_id}`,
      `Written: ${day(l.body.ts)}`];
    let line = null;
    while (line === null) {
      const answer = String(await io.ask(LINE_PROMPT)).trim().toLowerCase();
      if (answer === '' && ended(io)) {
        io.out(`${NOT_WITHDRAWN}\n`);
        return 0;
      }
      const see = seeNumber(answer);
      const pick = pickNumber(answer);
      const n = see ?? pick;
      if (n === null) continue;
      if (n < 1 || n > lines.length) io.out(`${WRONG_NUMBER}\n`);
      else if (see !== null) io.out(`${full(lines[n - 1]).join('\n')}\n`);
      else line = lines[n - 1];
    }
    const reason = String(await io.ask(WITHDRAW_REASON)).trim();
    io.out(`This shows publicly, and forever, that you withdrew the line between ${between(line)}, `
      + `that your node ${nameIn(nodes, myId)} signed it, and your reason if you gave one.\n`);
    for (;;) {
      const answer = String(await io.ask(WITHDRAW_QUESTION)).trim().toLowerCase();
      if (answer === 'yes') break;
      if (answer === 'no' || (answer === '' && ended(io))) {
        io.out(`${NOT_WITHDRAWN}\n`);
        return 0;
      }
    }
    const keyPair = store.nodeKeyPair(name);
    const otherId = line.body.from_base_id === here ? line.body.base_id : line.body.from_base_id;
    const other = others.find((b) => b.id === otherId);
    if (other === undefined) {
      // N24 (D186): named by the base whose logs are missing (its name is not held either, so its short id)
      io.err(`Error: This device does not hold the logs of ${baseName(otherId)}. `
        + 'Check in there again, then try again. Nothing was written.\n');
      return 1;
    }
    // the logs behind every earlier line of the pair on the other base's side; one this device lacks is said, not left
    // for the base to find as "This line does not stand" (OWNER DECISION 3: S-W2b, the missing log is on the other
    // base's side)
    const evidence = pairEvidence(thisBase, other, nodes, line.body);
    if (evidence.missing.length > 0) {
      io.err(`Error: ${HERE_SIDE_MISSING}\n`);
      return 1;
    }
    let signed;
    try {
      signed = signWithdrawal({
        seedHex: Buffer.from(keyPair.secretKey).subarray(0, 32).toString('hex'), byNodeId: myId, line: line.citation,
        byHome: `${myId}:${homeIndex}:${blockHash(myBlocks[homeIndex].bytes)}`,
        reason: reason === '' ? undefined : reason,
      });
    } catch (e) {
      if (!(e instanceof PartnerRefusal)) throw e;
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    const cores = await baseCores(store, other);
    try {
      await conn.bring({ base: other.id, logs: cores.logs, nodes: evidence.bring });
      await conn.withdraw(signed);
    } catch (e) {
      if (!(e instanceof RoomError)) throw e;
      io.err(`Error: ${e.message}\n`);
      return 1;
    } finally {
      await cores.close();
    }
    await keepAfterAct(dir, conn, fetched);
    io.out(`${WITHDRAWN}\n`);
    return 0;
  } finally {
    await close(ctx);
  }
}

// ---- joined, handed over at the home check-in (D186 (2), OWNER DECISION 2 A) ----
// At a check-in where a copy is held, for each line this steward's node proposed from this base that a base this
// device holds has accepted and that this base's partner log does not yet point at, the acceptance is handed to
// this base and the base writes `joined` itself (the existing writer checks it). No question: nothing here is the
// steward's to decide, and nothing is signed. What this device holds of the accepting base is what it saw at its
// last visit there. Never throws: what cannot
// be done now is tried again at the next visit.
export async function handOverJoined({ store, dir, conn, name, io }) {
  try {
    const here = conn.slip.body.base_id;
    const copies = readCopies(dir);
    if (!copies.some((c) => c.node === name && c.base_id === here)) return;
    const fetched = await baseLogsOf(conn, store);
    const myId = store.nodeId(name);
    const pointed = new Set(fetched.partners.blocks.filter((b) => b.body?.action === 'joined').map((b) => b.body.line));
    let recorded = false;
    for (const other of await otherBases(store, copies, here, name)) {
      const endedHere = new Set(other.partners.filter((b) => b.body?.action === 'withdrawn' || b.body?.action === 'cut')
        .map((b) => b.body.line));
      const todo = [];
      other.partners.forEach((block, seq) => {
        const body = block.body;
        if (body?.action !== 'accepted' || body.from_base_id !== here || body.proposer_node_id !== myId) return;
        const citation = `${other.partnersId}:${seq}:${blockHash(block.bytes)}`;
        if (!pointed.has(citation) && !endedHere.has(citation)) todo.push(citation);
      });
      for (const citation of todo.slice(0, 5)) {
        const cores = await baseCores(store, other);
        try {
          await conn.bring({ base: other.id, logs: cores.logs });
          await conn.joined(citation);
          io.out(`The line with ${plain(other.name)} was recorded at this base.\n`);
          recorded = true;
        } catch { /* tried again at the next visit */ } finally {
          await cores.close();
        }
      }
    }
    // W-a: the copy this base holds of the node's log is shorter than the log on this device
    if (recorded && baseCopyLength(conn, myId) < await ownLength(store, name)) io.out(`${OLDER_COPY_HERE}\n`);
  } catch { /* tried again at the next visit */ }
}

// ---- pending ----
async function linePending(dir, args, io, env) {
  const ctx = await open(dir, args, io, env, { needHome: false });
  if (ctx === null) return 1;
  const { store, conn } = ctx;
  try {
    let ids;
    try {
      ids = await conn.pendingProposers();
    } catch (e) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    if (ids.length === 0) {
      io.out(`${NOBODY}\n`);
      return 0;
    }
    const held = readHeldLogs(dir);
    const own = await store.list();
    const known = new Map();
    for (const n of own) known.set(n.nodeId, (await store.readNode(n.name)).blocks);
    for (const [id, blocks] of held) if (!known.has(id)) known.set(id, blocks);
    const lines = [WAITING_HEADING];
    for (let i = 0; i < ids.length; i++) {
      let proposal;
      try {
        proposal = await conn.pendingProposal(ids[i]);
      } catch (e) {
        io.err(`Error: ${e.message}\n`);
        return 1;
      }
      const base = await readHeldBase(store, proposal.from_base_id);
      const who = plain(registerOf(known.get(ids[i]))?.description ?? short(ids[i]));
      lines.push(`${i + 1}  ${who}, home base ${plain(base?.name ?? short(proposal.from_base_id))}`);
    }
    io.out(`${lines.join('\n')}\n`);
    return 0;
  } finally {
    await close(ctx);
  }
}

// ---- cut (step 15A.2c; D184 block E and OD5 as amended, D187) ----
const CUT_HEADING = 'Lines you may cut at this base:';
const NO_LINE_TO_CUT = 'You have no line to cut at this base.'; // C1
const CUT_NEEDS = 'A cut needs two "not real" about this line, one of them your own.'; // E10
const OWN_ONE = 'Your own "not real" (required):'; // E10a
const OWN_MANY = 'Your own "not real" (choose one):'; // E10a
const PICK_ONE_MORE = 'Choose one more (this list has its own numbers):'; // E10b, F33 (D192)
const EVIDENCE_PROMPT = 'Type view <number> to look at one in full, choose <number>, more, or no: '; // E12
const NO_OWN_NOT_REAL = 'You have no "not real" about these bases. Nothing was written.'; // C2
const NO_OTHER_NOT_REAL = 'No other "not real" fits this line. Nothing was written.'; // C3
const NO_MORE = 'There are no more "not real" to show.'; // C4
const CUT_REASON = 'Reason (up to 120 characters): '; // E5
const CUT_QUESTION = 'Cut this line? Type yes or no: '; // E13
const CUT_DONE = 'The line is cut.'; // E14
const NOT_CUT = 'No line was cut.'; // E14
const PAGE = 10;
const MAX_SECONDS = 40; // the newest "not real" of other stewards the model is asked about
const MAX_OWN = 10;

// Every node log this device holds: the latest word of each witness on each observed id, when it is "not real":
// { witness, seq, block, citation }.
function notRealsOf(nodes) {
  const found = [];
  for (const [id, blocks] of nodes) {
    const latest = new Map();
    blocks.forEach((block, seq) => {
      if (block.body?.type === 'witness' && typeof block.body.observed_node_id === 'string') {
        latest.set(block.body.observed_node_id, { block, seq });
      }
    });
    for (const { block, seq } of latest.values()) {
      if (block.body.word !== 'not-real') continue;
      found.push({ witness: id, seq, block, citation: `${id}:${seq}:${blockHash(block.bytes)}` });
    }
  }
  return found;
}

// The rules model asked about a cut that is not written yet (rule 27: the client refuses what the model judges
// invalid). Nothing is signed: the fields are only what the model reads.
// Step 16.2, B: judged on its own past (P-2) by src/resolver.js, which reads only the logs the evidence and the cutter
// lead to, not the whole room; `targets` are the nodes the two "not real" are about and the cutter.
function modelAcceptsCut({ held, here, word, fields, targets }) {
  try {
    const body = { type: 'partner', action: 'cut', base_id: here, ...word, ts: new Date().toISOString(), ...fields };
    const { verdict } = judgeCandidate(held, { baseId: here, body, session: held.checkins[0].session }, targets);
    return verdict !== null && verdict.ok === true;
  } catch {
    return false;
  }
}

async function lineCut(dir, args, io, env) {
  const ctx = await open(dir, args, io, env, { needHome: false });
  if (ctx === null) return 1;
  const { store, conn, name } = ctx;
  try {
    const here = conn.slip.body.base_id;
    await onCheckIn({ store, dir, conn, name, io });
    let fetched;
    try {
      fetched = await baseLogsOf(conn, store);
    } catch (e) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    const thisBase = {
      id: here, name: fetched.identity.blocks[0].body.name, collectionId: fetched.collection.id,
      partnersId: fetched.partners.id, collection: fetched.collection.blocks, partners: fetched.partners.blocks,
    };
    const copies = await copiesOrAsk(dir, io, { date: new Date().toISOString().slice(0, 10) });
    if (copies === null) return 1;
    const others = await otherBases(store, copies, here, name);
    const { nodes, ownIds } = await knownNodes(store, dir);
    const myId = store.nodeId(name);
    const myBlocks = nodes.get(myId);
    const homeIndex = myBlocks.findIndex((b) => b.body?.type === 'home');
    if (homeIndex < 0) {
      io.err(`Error: ${NO_HOME}\n`);
      return 1;
    }
    const homeBaseId = myBlocks[homeIndex].body.hall_base_id;
    // S21 (D195 (5)): a cut is made while the cutter is checked in at his own home base, like a withdrawal;
    // W6 as it stands
    if (here !== homeBaseId) {
      io.err(`Error: ${SENTENCES.W6}\n`);
      return 1;
    }
    const bases = [thisBase, ...others];
    const baseName = (id) => plain(bases.find((b) => b.id === id)?.name ?? short(id)); // only shown
    const between = (l) => `${baseName(l.body.from_base_id)} and ${baseName(l.body.base_id)}`;

    // the lines that stand, with this base at one end and the steward's home base at one end
    const endedLines = new Set();
    for (const b of bases) {
      for (const { body } of b.partners) {
        if ((body?.action === 'withdrawn' || body?.action === 'cut') && typeof body.line === 'string') {
          endedLines.add(body.line);
        }
      }
    }
    const standingLines = [];
    for (const b of bases) {
      b.partners.forEach((block, seq) => {
        if (block.body?.action !== 'accepted') return;
        const citation = `${b.partnersId}:${seq}:${blockHash(block.bytes)}`;
        if (!endedLines.has(citation)) standingLines.push({ citation, body: block.body, base: b.id });
      });
    }
    const ends = (l) => [l.body.from_base_id, l.body.base_id];
    const lines = standingLines.filter((l) => ends(l).includes(here) && ends(l).includes(homeBaseId));
    if (lines.length === 0) {
      io.out(`${NO_LINE_TO_CUT}\n`);
      return 0;
    }
    io.out(`${[CUT_HEADING, ...lines.map((l, i) => `${i + 1}  ${between(l)}`)].join('\n')}\n`);
    const fullLine = (l) => [`Between: ${between(l)}`, `Proposed by: ${nameIn(nodes, l.body.proposer_node_id)}`,
      `Node id: ${l.body.proposer_node_id}`, `Accepted by: ${nameIn(nodes, l.body.accepter_node_id)}`,
      `Node id: ${l.body.accepter_node_id}`, `Written: ${day(l.body.ts)}`];
    let line = null;
    while (line === null) {
      const answer = String(await io.ask(LINE_PROMPT)).trim().toLowerCase();
      if (answer === '' && ended(io)) {
        io.out(`${NOT_CUT}\n`);
        return 0;
      }
      const see = seeNumber(answer);
      const pick = pickNumber(answer);
      const n = see ?? pick;
      if (n === null) continue;
      if (n < 1 || n > lines.length) io.out(`${WRONG_NUMBER}\n`);
      else if (see !== null) io.out(`${fullLine(lines[n - 1]).join('\n')}\n`);
      else line = lines[n - 1];
    }

    // what the model accepts, asked on this device (OD1 A): a pair is listed only if the model would let it count
    const word = { collection_length: thisBase.collection.length };
    if (thisBase.collection.length > 0) word.collection_head = blockHash(thisBase.collection.at(-1).bytes);
    const held = {
      bases: bases.map((b) => ({
        id: b.id, collectionId: b.collectionId, partnersId: b.partnersId,
        collection: b.collection, partners: b.partners,
      })),
      nodes: [...nodes.values()], stewards: Object.fromEntries(ownIds.map((id) => [id, 'self'])),
      checkins: [{ session: conn.session, base: here, node: myId }], copies: [],
    };
    const byHome = `${myId}:${homeIndex}:${blockHash(myBlocks[homeIndex].bytes)}`;
    const reachLines = standingLines.filter((l) => l.citation !== line.citation
      && [here, otherOf(line, here)].some((x) => ends(l).includes(x)));
    const accepts = (own, second, reach) => modelAcceptsCut({
      held, here, word, targets: [own.block.body.observed_node_id, second.block.body.observed_node_id, myId],
      fields: {
        line: line.citation, by_node_id: myId, by_home: byHome, reason: 'x', evidence_1: own.citation,
        evidence_2: second.citation, ...(reach === undefined ? {} : { reach }),
      },
    });
    const all = notRealsOf(nodes);
    const newest = (x, y) => String(y.block.body.ts).localeCompare(String(x.block.body.ts)) || y.seq - x.seq;
    // her own "not real" about this line's bases (or about a node with a hall entry cited)
    const onTopic = (n) => ends(line).includes(n.block.body.observed_node_id)
      || typeof n.block.body.hall_entry === 'string';
    const owns = all.filter((n) => ownIds.includes(n.witness) && onTopic(n)).sort(newest).slice(0, MAX_OWN);
    const seconds = all.filter((n) => !ownIds.includes(n.witness)).sort(newest).slice(0, MAX_SECONDS);
    const pairs = new Map(); // own citation -> [{ second, reach }]
    for (const own of owns) {
      const fit = [];
      for (const second of seconds) {
        if (accepts(own, second, undefined)) { fit.push({ second, reach: undefined }); continue; }
        const via = reachLines.find((l) => accepts(own, second, l.citation));
        if (via !== undefined) fit.push({ second, reach: via.citation });
      }
      if (fit.length > 0) pairs.set(own.citation, fit);
    }
    const withPair = owns.filter((o) => pairs.has(o.citation));
    const fitting = withPair.length > 0 ? withPair : owns; // with none that pairs, the first shown leads to C3
    io.out(`${CUT_NEEDS}\n`);
    if (fitting.length === 0) {
      io.err(`Error: ${NO_OWN_NOT_REAL}\n`);
      return 1;
    }

    const whoRow = (n, entry, via) => {
      const home = registerHome(nodes.get(entry.witness));
      const homeName = home === undefined ? '' : `, home base ${baseName(home)}`;
      const reach = via === undefined ? '' : `, via the line ${between(standingLines.find((l) => l.citation === via))}`;
      const said = `${day(entry.block.body.ts)}: "${plain(entry.block.body.message)}"`;
      return `${n}  ${nameIn(nodes, entry.witness)}${homeName}, ${said}${reach}`;
    };
    const fullEntry = (entry) => {
      const body = entry.block.body;
      const aboutBase = bases.find((b) => b.id === body.observed_node_id);
      const target = aboutBase === undefined ? nameIn(nodes, body.observed_node_id) : plain(aboutBase.name);
      // F34 (D192): the label says what the id is
      const idLabel = aboutBase === undefined ? 'Node id' : 'Base ID';
      return [`"not real" on ${target}`, `${idLabel}: ${body.observed_node_id}`, `Date: ${body.ts}`,
        `Message: ${plain(body.message)}`, `Stamp check: ${checkWitnessProofs(body).ok ? 'PASS' : 'FAILED'}`];
    };
    // a numbered list the steward looks through: see, pick, more, no. Resolves the picked row, or null on "no"/end.
    const choose = async (rows, render, { paged }) => {
      let shown = Math.min(PAGE, rows.length);
      io.out(`${rows.slice(0, shown).map((r, i) => render(i + 1, r)).join('\n')}\n`);
      for (;;) {
        const answer = String(await io.ask(EVIDENCE_PROMPT)).trim().toLowerCase();
        if (answer === 'no' || (answer === '' && ended(io))) return null;
        if (answer === 'more' && paged) {
          if (shown >= rows.length) { io.out(`${NO_MORE}\n`); continue; }
          const next = Math.min(shown + PAGE, rows.length);
          io.out(`${rows.slice(shown, next).map((r, i) => render(shown + i + 1, r)).join('\n')}\n`);
          shown = next;
          continue;
        }
        const see = seeNumber(answer);
        const pick = pickNumber(answer);
        const n = see ?? pick;
        if (n === null) continue;
        if (n < 1 || n > shown) io.out(`${WRONG_NUMBER}\n`);
        else if (see !== null) io.out(`${fullEntry(rows[n - 1].entry).join('\n')}\n`);
        else return rows[n - 1];
      }
    };

    // her own "not real": the only one that fits, or the one she picks (E10a)
    let own = fitting[0];
    if (fitting.length > 1) {
      io.out(`${OWN_MANY}\n`);
      const picked = await choose(fitting.map((e) => ({ entry: e })), (n, r) => whoRow(n, r.entry), { paged: false });
      if (picked === null) {
        io.out(`${NOT_CUT}\n`);
        return 0;
      }
      own = picked.entry;
    } else {
      io.out(`${OWN_ONE}\n${whoRow(1, own)}\n`);
    }
    const fit = pairs.get(own.citation) ?? [];
    if (fit.length === 0) {
      io.err(`Error: ${NO_OTHER_NOT_REAL}\n`);
      return 1;
    }
    io.out(`${PICK_ONE_MORE}\n`);
    const second = await choose(
      fit.map((f) => ({ entry: f.second, reach: f.reach })), (n, r) => whoRow(n, r.entry, r.reach), { paged: true },
    );
    if (second === null) {
      io.out(`${NOT_CUT}\n`);
      return 0;
    }

    let reason = '';
    while (reason === '') {
      reason = String(await io.ask(CUT_REASON)).trim();
      if (reason === '' && ended(io)) {
        io.out(`${NOT_CUT}\n`);
        return 0;
      }
    }
    io.out(`This shows publicly, and forever, that you cut the line between ${between(line)}, `
      + `that your node ${nameIn(nodes, myId)} signed it, whose "not real" you used, and your reason.\n`);
    for (;;) {
      const answer = String(await io.ask(CUT_QUESTION)).trim().toLowerCase();
      if (answer === 'yes') break;
      if (answer === 'no' || (answer === '' && ended(io))) {
        io.out(`${NOT_CUT}\n`);
        return 0;
      }
    }
    const otherId = otherOf(line, here);
    const other = others.find((b) => b.id === otherId);
    if (other === undefined) {
      io.err(`Error: This device does not hold the logs of ${baseName(otherId)}. `
        + 'Check in there again, then try again. Nothing was written.\n');
      return 1;
    }
    let signed;
    try {
      signed = signCut({
        seedHex: Buffer.from(store.nodeKeyPair(name).secretKey).subarray(0, 32).toString('hex'), byNodeId: myId,
        ownNodeIds: ownIds, line: line.citation, byHome, reason, evidence1: own.citation,
        evidence2: second.entry.citation, ...(second.reach === undefined ? {} : { reach: second.reach }),
      });
    } catch (e) {
      if (!(e instanceof PartnerRefusal)) throw e;
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    // what the base needs to judge it: the logs of the other base, the node logs of the two witnesses first, then those
    // behind the other end of the line (at most 8 node logs)
    const cited = otherId === line.body.from_base_id ? [line.body.own_cited_1, line.body.own_cited_2]
      : [line.body.cited_1, line.body.cited_2];
    const bring = new Map();
    for (const id of [myId, second.entry.witness]) bring.set(id, nodes.get(id));
    for (const [id, blocks] of evidenceFor(other, nodes, cited)) if (bring.size < 8) bring.set(id, blocks);
    const cores = await baseCores(store, other);
    try {
      await conn.bring({ base: other.id, logs: cores.logs, nodes: bring });
      await conn.cut(signed);
    } catch (e) {
      if (!(e instanceof RoomError)) throw e;
      io.err(`Error: ${e.message}\n`);
      return 1;
    } finally {
      await cores.close();
    }
    await keepAfterAct(dir, conn, fetched);
    io.out(`${CUT_DONE}\n`);
    return 0;
  } finally {
    await close(ctx);
  }
}

// the base at the other end of a line
const otherOf = (line, here) => (line.body.from_base_id === here ? line.body.base_id : line.body.from_base_id);
// the home base a node log names, if any
const registerHome = (blocks) => blocks?.find((b) => b.body?.type === 'home')?.body?.hall_base_id;

// `line <propose|pending|accept|withdraw|cut> <node> --address 127.0.0.1:<port>`. `env` hands in what cli.js owns:
// the store opener, the shared check-in, the port reader and the usage sentences of `checkin`.
export async function lineCommand(dir, args, io, env) {
  const [sub, ...rest] = args;
  if (sub === 'propose') return linePropose(dir, rest, io, env);
  if (sub === 'pending') return linePending(dir, rest, io, env);
  if (sub === 'accept') return lineAccept(dir, rest, io, env);
  if (sub === 'cosign') return lineCosign(dir, rest, io, env);
  if (sub === 'withdraw') return lineWithdraw(dir, rest, io, env);
  if (sub === 'cut') return lineCut(dir, rest, io, env);
  io.err(`Error: ${LINE_NEEDS}\n`);
  return 1;
}
