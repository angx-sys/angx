import { buildFacts, blockHash } from './partners-facts.js';
import { scopeHeld } from './collection.js';

// The resolver of Task 16 (step 16.1). It reads what a client holds (the real logs of bases and nodes, as
// src/partners-facts.js describes `held`) and asks the rules model (src/rules-model.js); it has no rules of its own, so
// a writer and a reader cannot drift apart (rule 27). It shows no trust indicator (Safety 6): it only answers
// what the model answers. A log that does not check is not held; a witness log that is not held does not count yet
// (B.6.2), which the model shows as a citation that resolves to nothing.
//
// `resolve` reads everything held. `resolveScoped` reads only what a question about one node needs (scopeHeld: the
// node, the witnesses who spoke about it, and the logs the lines and the hall entries rest on): the model is slow on a
// whole room, a little over the square of the number of nodes (probe of step 15.6), and a judgment equals the judgment
// on its own past alone (P-2).

export function resolve(held, options) {
  return buildFacts(held, options);
}

export function resolveScoped(held, node) {
  const scoped = scopeHeld(held, node);
  // scopeHeld is made for a writer and keeps only the target's own copies; a reader also needs the copies of every
  // steward whose node a line rests on (a line is judged by the places of its signers, by steward), and the check-ins
  // those copies stand on
  const stewardOf = (id) => held.stewards?.[id] ?? id;
  const needed = new Set(scoped.nodes.map((blocks) => stewardOf(blocks[0].body.node_id)));
  const copies = (held.copies ?? []).filter((c) => needed.has(stewardOf(c.node)));
  const sessions = new Set(copies.map((c) => c.session));
  return buildFacts({
    ...scoped,
    copies,
    checkins: (held.checkins ?? []).filter((c) => sessions.has(c.session) || scoped.checkins.includes(c)),
    stewards: Object.fromEntries(
      Object.entries(held.stewards ?? {}).filter(([, steward]) => needed.has(steward)),
    ),
  });
}

// What the reader's places say about one node: how near it is, which "real" and warnings show next to it. `reader` is
// the list of the reader's places (base ids).
export function answerAbout(held, reader, node) {
  const { model } = resolveScoped(held, node);
  return {
    status: model.nodeStatus(reader, node),
    shown: model.shownNextTo(reader, node),
    warnings: model.warnings(reader, node),
  };
}

// ---- step 16.2, B (reviewer, technical) ----

// What state the held logs are in: the length and the last block of every log, and the plain lists beside them. Two
// held states with the same fingerprint give the same model, so a model is built once per refresh of the held logs.
function fingerprint(held) {
  const tip = (blocks) => {
    if (blocks.length === 0) return '0';
    const last = blocks.at(-1);
    return `${blocks.length}:${last.bytes === null ? '' : blockHash(last.bytes)}`;
  };
  return JSON.stringify([
    (held.bases ?? []).map((b) => [b.id, b.collectionId, b.partnersId, tip(b.collection), tip(b.partners)]),
    (held.nodes ?? []).map((blocks) => [blocks[0]?.body?.node_id, tip(blocks)]),
    held.stewards ?? {}, held.checkins ?? [], held.copies ?? [],
  ]);
}

// One model per refresh: `model(held)` builds when the held logs changed since the last call and gives the same model
// back otherwise. `builds` counts the builds, so a test (and the packet) can see how often the model was asked for.
export function createReader() {
  let last = null;
  const reader = {
    builds: 0,
    model(held) {
      const key = fingerprint(held);
      if (last === null || last.key !== key) {
        reader.builds += 1;
        last = { key, built: buildFacts(held) };
      }
      return last.built;
    },
  };
  return reader;
}

// A candidate entry judged on its own past (P-2): only the node logs that `targets` and what the lines rest on lead to
// are given to the model, which is slow on a whole room. `targets` are the nodes the candidate cites or concerns (for a
// cut: the two nodes its evidence is about and the cutter). The answer is what the full model says about the same
// candidate; `logsHeld` is how many node logs were read.
export function judgeCandidate(held, candidate, targets) {
  const need = new Set();
  for (const target of targets) {
    for (const blocks of scopeHeld(held, target).nodes) need.add(blocks[0].body.node_id);
  }
  const nodes = (held.nodes ?? []).filter((blocks) => need.has(blocks[0]?.body?.node_id));
  // as resolveScoped: a line is judged by the places of its signers, by steward, so the copies of every steward whose
  // node is needed come with the check-ins those copies stand on
  const stewardOf = (id) => held.stewards?.[id] ?? id;
  const stewardsNeeded = new Set([...need].map(stewardOf));
  const copies = (held.copies ?? []).filter((c) => stewardsNeeded.has(stewardOf(c.node)));
  const sessions = new Set(copies.map((c) => c.session));
  const scoped = {
    ...held,
    nodes,
    copies,
    checkins: (held.checkins ?? []).filter((c) => {
      return need.has(c.node) || sessions.has(c.session) || c.session === candidate.session;
    }),
    stewards: Object.fromEntries(
      Object.entries(held.stewards ?? {}).filter(([, steward]) => stewardsNeeded.has(steward)),
    ),
  };
  const m = buildFacts(scoped, { candidate });
  const seq = m.candidateSeqs[candidate.body.action === 'cut' ? 'cut' : candidate.body.action];
  return { verdict: seq === undefined ? null : m.model.judgment(seq), logsHeld: nodes.length };
}

// ---- step 16.2, D: the walk and the answers, as data. The sentences come in step 16.3. ----

const DAY = 24 * 3600 * 1000;

const builtOf = (held, reader) => (reader === undefined || reader === null ? resolve(held) : reader.model(held));
const modelOf = (held, reader) => builtOf(held, reader).model;

// The walk of one viewer (`steward`): from the places that are still starts along the standing lines, the
// shortest way, each base once, the way taken shown. `answering` are the bases that answered this time; `heard` maps
// a base to the time (milliseconds, the viewer's own clock) of the last answer from it. A base that did not answer is
// read from the last copy of its logs the viewer holds ("last-copy", with the days since, or none if never heard
// from). A base that the held logs name, and of which no copy is held, is "not reached yet": the line to it cannot be
// judged without its logs, so the walk stops there. `hidden` are the viewer's places that are not starts, so the
// client can say so (Q9).
export function walkFrom(held, steward, { answering = [], heard = {}, now = Date.now(), reader = null } = {}) {
  const model = modelOf(held, reader);
  const starts = model.startingPlaces(steward);
  const heldIds = new Set((held.bases ?? []).map((b) => b.id));
  const answered = new Set(answering);
  const rows = [...model.walk(starts)].map(([base, { steps, via }]) => {
    let state = { kind: 'no-copy' };
    if (heldIds.has(base)) {
      const days = heard[base] === undefined ? null : Math.max(0, Math.floor((now - heard[base]) / DAY));
      state = answered.has(base) ? { kind: 'answered' } : { kind: 'last-copy', daysAgo: days };
    }
    return { base, steps, via, state };
  }).sort((x, y) => x.steps - y.steps || (x.base < y.base ? -1 : 1));
  // only bases on lines that still stand: a line a held withdrawal or cut names (`line`) has ended, and a base named
  // only by it is not listed
  const ended = new Set();
  for (const b of held.bases ?? []) {
    for (const block of b.partners) {
      const body = block.body;
      const ends = body?.action === 'withdrawn' || body?.action === 'cut';
      if (ends && typeof body.line === 'string') ended.add(body.line);
    }
  }
  const notReachedYet = [];
  for (const b of held.bases ?? []) {
    b.partners.forEach((block, seq) => {
      const named = block.body?.action === 'accepted' ? block.body.from_base_id : undefined;
      if (typeof named !== 'string' || heldIds.has(named) || notReachedYet.some((x) => x.base === named)) return;
      if (ended.has(`${b.partnersId}:${seq}:${blockHash(block.bytes)}`)) return;
      notReachedYet.push({ base: named, namedBy: b.id });
    });
  }
  return {
    starts, rows, notReachedYet, hidden: model.placesOf(steward).filter((base) => !starts.includes(base)),
  };
}

// One answer about one node: one result per node: the nearest hall of the walk that holds it, the steps and
// the way, why it sits there (H1 to H5b as data), the "real" that count for the viewer and every warning from reached
// critics.
export function answerNode(held, steward, node, options = {}) {
  const built = builtOf(held, options.reader);
  const { model } = built;
  const starts = model.startingPlaces(steward);
  const status = model.nodeStatus(starts, node);
  const shown = model.shownNextTo(starts, node);
  const warnings = model.warnings(starts, node);
  // step 16.3: who said what, and how far from the viewer: the "real" that count for the viewer and the "not real" of
  // critics in halls the viewer reaches (Q4, Q5); the model gives the entry numbers, the facts say who wrote them
  const speakers = [...shown.witnesses, ...warnings.filter((w) => w.type === 'not-real').map((w) => w.seq)];
  // a witness whose distance is not known (no hall of theirs on the walk) is left out: no word is said for them
  const words = speakers.map((seq) => built.facts.find((f) => f.seq === seq)).filter(Boolean)
    .map((f) => ({
      seq: f.seq, witness: f.witness, word: f.word, steps: model.nodeStatus(starts, f.witness).steps,
    }))
    .filter((w) => Number.isInteger(w.steps));
  if (!status.reached) {
    // the hall that holds the node, so "why not" (H4 to H5b) can be said: its home hall, else a hall that seats it
    const seating = (held.bases ?? []).map((b) => b.id).find((id) => model.sitsInHall(node, id));
    const hall = model.homeHall(node) ?? seating ?? null;
    return {
      reached: false, shown, warnings, words, whyBase: hall, why: hall === null ? null : model.whyHall(node, hall),
    };
  }
  const way = model.walk(starts).get(status.base);
  const why = model.whyHall(node, status.base);
  return { reached: true, base: status.base, steps: status.steps, via: way.via, why, shown, warnings, words };
}

// Screens step (USER DECISION 1 A): what the base view of the client needs to know about the steward at one base.
// `peerHere`: one of the steward's own nodes has this base as its home hall and sits in its hall now (the word "peer",
// W1; the model decides, nothing new is judged here). `lineCount`: the standing lines this
// base has. A pure reading.
export function baseFacts(held, base, options = {}) {
  const model = modelOf(held, options.reader);
  const own = Object.entries(held.stewards ?? {}).filter(([, who]) => who === 'self').map(([id]) => id);
  const peerHere = own.some((id) => model.homeHall(id) === base && model.sitsInHall(id, base));
  let lineCount = 0;
  for (const way of model.walk([base]).values()) if (way.steps === 1) lineCount += 1;
  return { peerHere, lineCount };
}

// One answer about one base: where it is on the walk, the words about it from halls the viewer reaches (decision
// 2), every warning, and whether the viewer's own "not real" made it no longer a start (Q9).
export function answerBase(held, steward, base, options = {}) {
  const model = modelOf(held, options.reader);
  const starts = model.startingPlaces(steward);
  const way = model.walk(starts).get(base);
  return {
    reached: way !== undefined, steps: way?.steps ?? null, via: way?.via ?? null,
    words: model.wordsAboutBase(starts, base), warnings: model.warnings(starts, base),
    notAStart: model.placesOf(steward).includes(base) && !starts.includes(base),
  };
}
