// What the steward's client says and asks after a copy was left (step 15A.2): the consent screen (block C of
// ~/angx/review/15A.2-decisions.md, OD2 A) and the home hall (block A, OD3 A). The wire (src/checkin.js, src/room.js)
// and the writer (Store.home) have their own tests; this module only decides what is shown and asked, with the
// connection, the node's names and the signature handed in by the caller. A signature is made only after a typed
// yes; an input that ends is never a yes.

import { plain } from './query.js';

// Step 17.5d.2a: a name that comes from someone else's log (a node's description, a base's name) is shown
// through `plain`, the one rule of src/query.js, so that it cannot flip, hide or end a line. Only what is drawn on
// the screen goes through it: the offer, the citations and the signature are never changed.

// The sentences are WORDING.md and W19 to W25 (the lines of `consentText` in src/collection.js).
export const TEXT = Object.freeze({
  C1: 'This base needs your signature to add your node.',
  C1facts: 'Two witnesses said "real" about your node.',
  C1once: 'Your signature is good for this one addition only.',
  C1permanent: 'Signing is permanent.',
  C1leaves: 'The node leaves this hall only when those witnesses change their word.',
  C2: 'Sign this? Type view <number> to look at a witness in full, or yes or no: ',
  C3: 'Your signature was sent to the base.',
  C4: 'You did not sign. Your node stays out of this hall.',
  A2: "The home hall is written in your node's log. It is public and can never be removed.",
  A5: 'Type the number: ',
  A6: 'Type one of the numbers shown.',
  A7: 'No home hall was recorded. You are asked again at the next check-in.',
});

const ended = (io) => typeof io.inputEnded === 'function' && io.inputEnded() === true;

// `view <number>` as the lists of this step take it (the word was "see" before 17.7): the number, or null when
// it is not one.
export const seeNumber = (answer) => {
  const m = /^view\s+(\d{1,4})$/.exec(answer);
  return m === null ? null : Number(m[1]);
};

// The consent screen. ctx: { io, conn, nodeName, baseId, baseName?, witnessLine(citation),
// witnessFull(citation) -> lines, sign(offer) -> hex signature }. Resolves { offered: false } when the base asks for
// nothing, else { offered: true, signed }.
export async function consentStep(ctx) {
  const { io, conn } = ctx;
  const offer = await conn.consentOffer();
  if (offer === null) return { offered: false };
  if (typeof ctx.prepare === 'function') await ctx.prepare(offer); // names are looked up before the screen is drawn
  const cited = [offer.real_1, offer.real_2];
  // W10: the base by its name; a name this device does not hold shows as the first 8 characters of the Base ID,
  // never the whole id (the Base ID shows only after `see`, W13).
  const baseShown = typeof ctx.baseName === 'string' && ctx.baseName !== '' ? ctx.baseName : ctx.baseId.slice(0, 8);
  io.out([TEXT.C1, `Node: ${plain(ctx.nodeName)}`, `Base: ${plain(baseShown)}`, TEXT.C1facts,
    ...cited.map((c, i) => `${i + 1}  ${plain(ctx.witnessLine(c))}`), TEXT.C1once, TEXT.C1permanent, TEXT.C1leaves]
    .join('\n') + '\n');
  for (;;) {
    const answer = String(await io.ask(TEXT.C2)).trim().toLowerCase();
    if (answer === 'yes') break;
    if (answer === 'no' || (answer === '' && ended(io))) {
      io.out(`${TEXT.C4}\n`);
      return { offered: true, signed: false };
    }
    const n = seeNumber(answer);
    if (n !== null) {
      if (n >= 1 && n <= cited.length) io.out(`${ctx.witnessFull(cited[n - 1]).map(plain).join('\n')}\n`);
      else io.out(`${TEXT.A6}\n`);
    }
  }
  try {
    await conn.consent({ ...offer, sig: ctx.sign(offer) });
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return { offered: true, signed: false };
  }
  io.out(`${TEXT.C3}\n`);
  return { offered: true, signed: true };
}

// The home hall. ctx: { io, nodeName, home(choice) -> Store.home's answer, baseName(baseId), currentBaseId? }.
// Resolves { recorded: <Base ID> } or { recorded: null }. A home hall that exists, or a node that is not in a hall
// yet, is not said (a visit asks again each time); the writer's other refusals are shown with their own sentence.
export async function homeStep(ctx) {
  const { io } = ctx;
  const attempt = async (choice) => {
    try {
      return await ctx.home(choice);
    } catch (e) {
      if (e.code === 'home-exists' || e.code === 'not-added-here') return null;
      if (typeof e.code === 'string' && ['node-retired', 'no-copy', 'log-failed'].includes(e.code)) {
        io.err(`Error: ${e.message}\n`);
        return null;
      }
      throw e;
    }
  };
  const record = (hall, chosen) => {
    // A1: "This base's hall" when the hall is the base this check-in is at; a hall picked from another base
    // is named by that base (a sentence the user has not seen yet: it is in the packet's WORDING DECISION)
    const here = ctx.currentBaseId === undefined ? !chosen : hall === ctx.currentBaseId;
    const whose = here ? "This base's" : `${plain(ctx.baseName(hall))}'s`;
    // screens step: a description that ends with a full stop gets no second one before "This is permanent"
    const called = plain(ctx.nodeName).replace(/\.$/, '');
    io.out(`${whose} hall is now the home hall of ${called}. This is permanent and cannot be changed.\n`
      + `${TEXT.A2}\n`);
    return { recorded: hall };
  };
  const first = await attempt(undefined);
  if (first === null) return { recorded: null };
  if (first.written !== undefined) return record(first.hall, false);
  const halls = first.choose;
  io.out(`${plain(ctx.nodeName)} sits in the halls of these bases, where you left a copy. Which one is its home hall? `
    + 'It cannot be changed later.\n'
    + `${halls.map((id, i) => `${i + 1}  ${plain(ctx.baseName(id))}`).join('\n')}\n`);
  for (;;) {
    const answer = String(await io.ask(TEXT.A5)).trim();
    if (answer === '' && ended(io)) {
      io.out(`${TEXT.A7}\n`);
      return { recorded: null };
    }
    const n = /^\d{1,4}$/.test(answer) ? Number(answer) : 0;
    if (n >= 1 && n <= halls.length) {
      const done = await attempt(halls[n - 1]);
      return done === null ? { recorded: null } : record(done.hall, true);
    }
    io.out(`${TEXT.A6}\n`);
  }
}
