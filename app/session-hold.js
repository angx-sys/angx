// A command of the command line run in the main process for the window (step 17.2). The client does not have a
// second copy of the check-in, witness and slips flows: it runs the command line's own flow, `run`, with an io of its
// own, so the sentences and the order of the steps are the command line's. What the command prints becomes lines; what
// it asks becomes one question of a fixed kind that the window can answer with a fixed set of answers. The window never
// sees the arguments (they hold the data folder), never types free text into a question, and never gets a prompt that
// tells it to type. The code of a check-in is the one text it gives, once, when the session starts: it answers the
// command's first "Code: " prompt.

// The one approved sentence for a command that failed in a way nobody planned for (as in src/cli.js, app/service.js).
const DATA_FOLDER_UNUSABLE = 'Could not use the data folder (it may be damaged or unreadable).';
const CODE_PROMPT = 'Code: ';
const NUMBERED_ROW = /^(\d{1,4}) {2}(.*)$/;
// The prompts of src/line-commands.js (LINE_PROMPT, EVIDENCE_PROMPT) and the start of its two reason prompts.
const LINE_LIST_PROMPT = 'Type view <number> to look at a line in full, or choose <number>: ';
const EVIDENCE_LIST_PROMPT = 'Type view <number> to look at one in full, choose <number>, more, or no: ';
const REASON_PREFIX = 'Reason (';

// What a prompt of the command line means for the window: the kind of answer it takes, and the question without the
// hint to type. 'unknown' is a prompt this window cannot answer.
export function promptView(prompt) {
  if (prompt === '') return { kind: 'enter', text: '' };
  if (prompt === 'Type the number: ') return { kind: 'number', text: '' };
  // step 17.3b.5: the lists of the line commands. A list of lines takes view and choose; a list of "not real"
  // takes view, choose, more and no (17.7). A reason is never a question of the window: it is typed on the form
  // first (REASON_PREFIX).
  if (prompt === LINE_LIST_PROMPT) return { kind: 'seepick', text: '' };
  if (prompt === EVIDENCE_LIST_PROMPT) return { kind: 'seepickmore', text: '' };
  if (/yes or no: ?$/.test(prompt)) {
    const text = prompt.replace(/\s*Type view <number>[\s\S]*$/, '').replace(/\s*Type yes or no:\s*$/, '').trim();
    return { kind: /Type view <number>/.test(prompt) ? 'see' : 'yesno', text };
  }
  return { kind: 'unknown', text: '' };
}

// Whether `text` is an answer the question takes.
function takes(question, text) {
  const shown = (n) => question.rows.some((r) => r.n === n);
  switch (question.kind) {
    case 'yesno': return text === 'yes' || text === 'no';
    case 'see': {
      if (text === 'yes' || text === 'no') return true;
      const m = /^view ([1-9][0-9]{0,3})$/.exec(text);
      return m !== null && shown(Number(m[1]));
    }
    case 'number': return /^[1-9][0-9]{0,3}$/.test(text) && shown(Number(text));
    case 'seepick':
    case 'seepickmore': {
      if (question.kind === 'seepickmore' && (text === 'more' || text === 'no')) return true;
      const m = /^(view|choose) ([1-9][0-9]{0,3})$/.exec(text);
      return m !== null && shown(Number(m[2]));
    }
    case 'enter': return text === '';
    default: return false;
  }
}

// One running command. `run(args, io)` is the command line's entry; `args` are its arguments (never shown); `answers`
// are the texts for its "Code: " prompt, used in order; `settleMs` is how long `settle` waits for a question or an
// end.
// `onEnd` is told once, when the command has ended in any way (done, cancelled, refused or failed), so the client can
// start sync again (step 17.4e).
export function createSession({ run, args, answers = [], reason, settleMs = 5000, onEnd = () => {} }) {
  const lines = [];
  let partial = '';
  let question = null; // { kind, text, rows, resolve }
  let done = null;
  let ended = false;
  let mark = 0; // how many lines there were when the last question was made
  const preset = [...answers];
  // the reason typed on the form, given once to the command's reason prompt
  let reasonLeft = typeof reason === 'string';
  let listMark = null; // where the list of lines or "not real" being shown began (step 17.3b.5)
  let waiters = [];

  const notify = () => {
    const now = waiters;
    waiters = [];
    for (const w of now) w();
  };
  const flush = () => {
    if (partial !== '') lines.push(partial);
    partial = '';
  };
  const put = (text) => {
    partial += String(text);
    const parts = partial.split('\n');
    partial = parts.pop();
    for (const p of parts) lines.push(p);
    notify();
  };
  const rowsSince = (from) => lines.slice(from).flatMap((l) => {
    const m = NUMBERED_ROW.exec(l);
    return m === null ? [] : [{ n: Number(m[1]), text: m[2] }];
  });
  // The rows of one list that goes on over several questions (see, more): every page shown, and a later row with the
  // same number takes the place of an earlier one.
  const rowsOfList = (from) => {
    const byNumber = new Map();
    for (const row of rowsSince(from)) byNumber.set(row.n, row);
    return [...byNumber.values()].sort((a, b) => a.n - b.n);
  };

  // step 17.3b.2: the check-in command offers the room's browser here while the check-in lasts and takes it back
  // when it ends. Only a window has this; nothing of it is kept after.
  let browser = null;
  // Step M4: the jobs that read through the check-in's store (the client's search). The command waits for them
  // in `withdraw` before it closes the store, so the store is never closed under a search.
  const leases = new Set();
  const io = {
    out: put,
    err: put,
    isTerminal: false,
    room: {
      offer: (b) => { browser = b; },
      withdraw: async () => {
        browser = null;
        await Promise.allSettled([...leases]);
      },
    },
    inputEnded: () => ended,
    ask(prompt) {
      const asked = String(prompt);
      if (asked === CODE_PROMPT && preset.length > 0) return Promise.resolve(preset.shift());
      if (asked.startsWith(REASON_PREFIX) && reasonLeft && !ended) {
        reasonLeft = false;
        return Promise.resolve(reason);
      }
      if (ended) return Promise.resolve('');
      const view = promptView(asked);
      if (view.kind === 'unknown') {
        ended = true;
        return Promise.resolve('');
      }
      flush();
      let rows = [];
      if (view.kind === 'see' || view.kind === 'number') rows = rowsSince(mark);
      if (view.kind === 'seepick' || view.kind === 'seepickmore') {
        if (listMark === null) listMark = mark;
        rows = rowsOfList(listMark);
      }
      mark = lines.length;
      return new Promise((resolve) => {
        question = { ...view, rows, resolve };
        notify();
      });
    },
  };

  const shownQuestion = () => (question === null ? null : {
    kind: question.kind, text: question.text, rows: question.rows.map((r) => ({ ...r })),
  });
  const state = () => ({
    running: done === null,
    lines: [...lines],
    question: shownQuestion(),
    done: done === null ? null : { ...done },
  });

  (async () => {
    let code = 1;
    try {
      const result = await run(args, io);
      code = Number.isInteger(result) ? result : 1;
    } catch {
      flush();
      lines.push(DATA_FOLDER_UNUSABLE);
    }
    flush();
    browser = null; // however the command ended, the room is no longer offered
    if (question !== null) {
      const stale = question;
      question = null;
      stale.resolve('');
    }
    done = { code };
    notify();
    try { onEnd(); } catch { /* nothing a session's end may break */ }
  })();

  return {
    state,
    // The browser of the room the command offered, or null (step 17.3b.2).
    browser: () => browser,
    // Runs `job(store)` through the store of the check-in while it is offered, and answers { used: true, result }; with
    // no check-in store offered it runs nothing and answers { used: false } (step M4).
    async withStore(job) {
      const offered = browser;
      if (offered === null || offered.store === undefined) return { used: false };
      const running = Promise.resolve().then(() => job(offered.store));
      leases.add(running);
      try {
        return { used: true, result: await running };
      } finally {
        leases.delete(running);
      }
    },
    // Gives the state when a question waits or the command has ended, or at the time limit, whichever is first.
    settle() {
      return new Promise((resolve) => {
        const ready = () => question !== null || done !== null;
        if (ready()) { resolve(state()); return; }
        const timer = setTimeout(() => { resolve(state()); }, settleMs);
        const waiter = () => {
          if (ready()) { clearTimeout(timer); resolve(state()); } else waiters.push(waiter);
        };
        waiters.push(waiter);
      });
    },
    // Answers the waiting question, if the answer is one it takes.
    answer(text) {
      if (question === null || typeof text !== 'string' || !takes(question, text)) return { ok: false };
      const asked = question;
      question = null;
      if (text.startsWith('choose ')) listMark = null; // a choice ends the list; the next list has its own numbers
      asked.resolve(text);
      return { ok: true };
    },
    // The window leaves: a waiting question is answered as an ended input (which the command line reads as no), and
    // nothing is asked after.
    stop() {
      ended = true;
      if (question !== null) {
        const asked = question;
        question = null;
        asked.resolve('');
      }
      notify();
    },
  };
}
