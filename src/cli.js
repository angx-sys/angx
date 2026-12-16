import { existsSync, readdirSync, statSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, POINTER_SENTENCES } from './store.js';
import { Base, LOGS_NOT_HERE } from './base.js';
import { seedsMatch } from './crypto.js';
import { checkIn, logsToLeave } from './checkin.js';
import { RoomError } from './room-wire.js';
import { witnessAct } from './witness-act.js';
import { afterCopy, afterWitnessCopy, onCheckIn, refreshHeldHall } from './steward-checkin.js';
import { createRoomBrowser } from './room-browse.js';
import { lineCommand, handOverJoined } from './line-commands.js';
import {
  baseLimits, baseHall, baseRetire, decideOnline, startOnline, roomNotices, ROOM_SEES, ONLINE_NOTE, ONLINE_STOPPED,
  startRoomKeepingPort,
} from './base-commands.js';
import { SENTENCES as WITNESS_SENTENCES } from './witness-proof.js';
import { readSlips, addSlip, forgetSlips, SlipsFileError } from './slips-file.js';
import { readCopies } from './copies-file.js';
import { exportAll, importLog } from './transfer.js';
import { checkRegisterField, checkSignalField, checkBaseField, SchemaError, NODE_TYPES } from './schema.js';
import { attachFile, attachDesignFile, readAttachmentFile, AttachmentError } from './attachment-write.js';
import { scanAttachment, cleanAttachment } from './attachment-scan.js';
import {
  S1, S2, S3_ASK, S4, TEXT_FILE, S11, S12, S13, FILE_UNREADABLE, NOT_ATTACHED, STORED_NO_SIGNAL,
  HIDDEN_REFUSED, isTextFile, S6, S7, S8, DESIGN_FETCH_SENTENCES,
} from './attach-sentences.js';
import { checkAttachmentLink } from './attachment-fetch.js';
import {
  COULD_NOT_DO, FOLDER_HELD, MOVED_OR_COPIED_CLI, PATH_UNDER_FILE_CLI, isFolderHeld, isMovedOrCopied, isNotAboutFolder, isPathUnderFile,
} from './folder-problems.js';
import { REPLICATE_BAD_KEY, REPLICATE_OWN_KEY, isLogKey, writeReplicated } from './replicated.js';
import { LIBRARY_BUSY, LIBRARY_DAMAGED_SHOWN, NOTHING_CHANGED, readLibrarySettings } from './library-settings.js';
import { BAD_KEY } from './library.js';
import { loadHeld, findBase } from './held-view.js';
import { readHeldBase, heldBaseIds, copyHeld } from './held-logs.js';
import { citationOf, LogsTooLong, TOO_LONG_READ } from './partners-facts.js';
import { createReader, answerBase, answerNode, walkFrom } from './resolver.js';
import { FORK_NODE, meaningOf } from './answer-lines.js';
import { baseViewLines } from './base-view.js';
import { NOTICE_TITLE, NOTICE_GROUPS, BASE_NETWORK_LINES } from './privacy-notice.js';
import { parseAddress, isPrivateHost, privateAddresses } from './private-address.js';
import {
  BASE_SEED_LINES, BASE_PUBLIC_WARNING, BASE_PROMPTS, BASE_CHECK_HEADER, BASE_RETYPE_WRONG,
  BASE_FORM_KEYS, BASE_REQUIRED_SENTENCE, baseTooLong, SEED_REFUSAL, looksLikeSeed,
} from './base-setup.js';
import {
  QUERY_HELP, QUERY_NOTHING, parseQuery, queryNodes, queryOwn, queryReplicated, queryRowLines, walkLines,
  answerLines, plain,
} from './query.js';

// The user's sentences for a log missing from a series ((b)). `name` is the missing log, for example op/2.
const gapWarning = (name) => `Warning: ${name} is missing, but later logs hold entries. Logs after the gap are still shown.\n`;
const backupGapWarning = (name) => `BACKUP HAS A GAP: ${name} is missing. This backup cannot be fully restored as it is.\n`;

export const COMMANDS = ['init', 'restore', 'status', 'register', 'nodes', 'signal', 'witness', 'show', 'fetch', 'verify', 'export', 'import', 'demo', 'sync', 'library', 'base', 'checkin', 'slips', 'design', 'pointer', 'line', 'query', 'privacy'];

const USAGE = `Usage: angx [--data <folder>] <command> [options]

Commands:
  ${COMMANDS.join('\n  ')}

Global option:
  --data <folder>   the data folder to use`;

// Pull the global --data option out of the arguments, wherever it appears.
function parseGlobal(args) {
  const rest = [];
  let data = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--data') {
      if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error('--data needs a folder');
      data = args[++i];
    } else {
      rest.push(args[i]);
    }
  }
  return { data, rest };
}

// Pull "--name value" out of a command's own arguments.
function takeOption(args, name) {
  const i = args.indexOf(name);
  if (i === -1) return { value: null, rest: args };
  if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error(`${name} needs a value`);
  return { value: args[i + 1], rest: [...args.slice(0, i), ...args.slice(i + 2)] };
}

// The steward `init` retype (A35, W1, W2; the line under the header is).
const STEWARD_CHECK_HEADER = 'CHECK YOUR SEED';
const STEWARD_RETYPE_PROMPT = 'Type the whole seed from the paper, or type show to see it again.';
const STEWARD_RETYPE_WRONG = 'That is not the same as your seed. Check the paper and type it again.';
const STEWARD_ENTER = 'Press Enter when you have written the seed down.';
const STEWARD_READY = 'Your identity is ready.';

async function init(dir, args, io) {
  let clientType;
  try {
    clientType = takeOption(args, '--client-type').value;
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  // no first-run question; an identity made without --client-type carries no type.
  if (clientType === null) clientType = undefined;
  // The folder and the client type are checked before any seed is shown (14A.2).
  try {
    Store.checkInit(dir, clientType, { clientTypeOptional: true });
  } catch (e) {
    return initRefused(e, dir, io);
  }
  // The seed is made here, shown once and typed back before anything is written (OPEN).
  const seed = Base.newSeed();
  const seedHex = seed.toString('hex');
  const identity = Store.identityFor(seed);
  const inputEnded = () => typeof io.inputEnded !== 'function' || io.inputEnded() === true;
  await showSeedScreen(io, seedHex, identity, clientType);
  let afterWrong = false;
  for (;;) {
    io.out(`${afterWrong ? '\n' : ''}${STEWARD_CHECK_HEADER}\n\n${BASE_NOTHING_SHOWS}\n`);
    afterWrong = false;
    // An empty line just asks again. Only the end of input ends the setup.
    let typed = '';
    do {
      typed = (await io.askSecret(`${STEWARD_RETYPE_PROMPT} `)).trim();
    } while (typed === '' && !inputEnded());
    if (typed === '') {
      io.err(`Error: ${BASE_NO_SEED_TYPED}\n`);
      return 1;
    }
    if (typed.toLowerCase() === 'show') {
      await showSeedScreen(io, seedHex, identity, clientType);
      continue;
    }
    if (seedsMatch(seedHex, typed)) break;
    io.err(`${STEWARD_RETYPE_WRONG}\n`);
    afterWrong = true;
  }
  let created;
  try {
    created = await Store.init(dir, clientType, { seed, clientTypeOptional: true });
  } catch (e) {
    return initRefused(e, dir, io);
  }
  await created.store.close();
  io.out(`${STEWARD_READY}\n`);
  return 0;
}

// What init says when the folder or the client type is refused (the same sentences as before step 14A.2).
function initRefused(e, dir, io) {
  if (e instanceof SchemaError || e.code === 'ENOTEMPTY' || e.code === 'ENOTAFOLDER') {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  if (e.code === 'EEXIST') {
    io.err(`Error: ${dir} already has an identity (a seed file is there). init will not overwrite it.\n`);
    return 1;
  }
  throw e;
}

// The seed screen of `init`: the lines init always printed, then W1; on a terminal the screen is cleared after Enter.
async function showSeedScreen(io, seedHex, identity, clientType) {
  io.out(`Seed: ${seedHex}\n`
    + `Identity: ${identity}\n`
    + `${clientType === undefined ? '' : `Client type: ${clientType}\n`}\n`
    + 'Write the seed down now and keep it private. Anyone with it controls this identity.\n'
    + 'It is shown here once. It is also kept inside the data folder: never share, sync or commit that folder.\n');
  await io.ask(`${STEWARD_ENTER} `);
  if (io.isTerminal === true) io.clearScreen();
}

// Open an existing data folder, or say to run init. Never creates anything.
async function openStore(dir, io) {
  // Step M: the client's search hands in the store the app already holds open (sync's, or a check-in's). It is
  // used as it is, and `close` leaves it open; the data folder is not opened a second time.
  if (io.useStore !== undefined && io.useStore !== null) {
    const held = io.useStore;
    return new Proxy(held, {
      get(target, key) {
        if (key === 'close') return async () => {};
        const value = target[key];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }
  try {
    return await Store.open(dir);
  } catch (e) {
    if (e.code === 'ENOENT') {
      io.err(`Error: no identity found in ${dir}. Run init first.\n`);
      return null;
    }
    throw e;
  }
}

async function status(dir, args, io) {
  const showSeed = args.includes('--show-seed');
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    if (showSeed) {
      const answer = await io.ask('This prints your seed on screen. Anyone who sees it controls this identity.\nType YES (capital letters) to continue: ');
      if (answer !== 'YES') {
        io.err('Seed not shown.\n');
        return 1;
      }
    }
    const st = await store.status();
    // a seed with no identity entry. The core's message is shown as it is; there is no log check to report.
    if (st.state === 'incomplete') {
      io.out(`Identity: ${st.identity}\nStatus: incomplete: ${st.message}\n`);
      if (showSeed) io.out(`Seed: ${store.seed.toString('hex')}\n`);
      return 1;
    }
    // W6: the line only for an identity that has a type; a damaged identity still says unknown.
    const typeLine = st.clientType !== null ? `Client type: ${st.clientType}\n`
      : (st.identityValid ? '' : 'Client type: unknown\n');
    io.out(`Identity: ${st.identity}\n`
      + typeLine
      + `Nodes: ${st.nodeCount}\n`
      + `Identity log check: ${st.identityValid ? 'PASS' : 'FAILED'}\n`);
    if (showSeed) io.out(`Seed: ${store.seed.toString('hex')}\n`);
    for (const missing of await store.seriesGaps()) io.err(gapWarning(missing));
    return st.identityValid ? 0 : 1;
  } finally {
    await store.close();
  }
}

// Read "--name value" pairs. Anything not in `names` is refused, so a typo never turns into a prompt.
function parseOptions(args, names) {
  const values = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) throw new Error(`Unexpected argument: ${a}`);
    if (!names.includes(a)) throw new Error(`Unknown option: ${a}`);
    if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error(`${a} needs a value`);
    values[a] = args[++i];
  }
  return values;
}

const REGISTER_PROMPTS = {
  log: () => 'Log (operational or commons): ',
  // W3 of: the list is the schema's own, so the prompt and the client's dropdown cannot differ.
  node_type: () => `Node type (${NODE_TYPES.operational.join(', ')}; commons also allows knowledge): `,
  description: () => 'Description (1 to 120 characters): ',
  // N1 of (user 2026-11-16, exact).
  location: () => 'Location (optional, press Enter to leave empty; region or locality, not an exact address; '
    + 'up to 64 characters): ',
  contact: () => 'Contact (optional, press Enter to leave empty; public, so give a contact made only for this, '
    + 'such as Signal, Session, Telegram or secure email): ',
  curation: () => 'Curation (open or consent-required; it cannot be changed yet): ',
};

// The user's sentences of step 9.9, exactly. The warning is printed once before the first question, and before
// writing when every answer came from flags.
const PUBLIC_WARNING = 'Location and contact are public and can never be removed.';
const REGISTER_LIBRARY_QUESTION = 'Add this node to your library? Type yes or no: ';
const SAY_WHETHER = 'Say whether this node goes in the library: --library yes or --library no.';
const ADDED_OFF = 'This node is now in your library. It is listed only while the library is on.';
const ADDED_ON = 'This node is now in your library.';
const NOT_ADDED = 'This node was registered but not added to your library.';
// (W5, W8, W10, W11, W12; user 2026-11-15, exact). W5 is also the hint under the node type field of the client.
const NODE_TYPE_RULE = 'A water pump is water, sanitation is health.';
const REGISTER_SUMMARY_HEAD = 'You are about to register this node:';
// F1: with `--post yes` no question comes after the summary, so it does not say "about to"
const REGISTER_SUMMARY_HEAD_POSTING = 'You are registering this node:';
const REGISTER_QUESTION = 'Register this node? Type yes or no: ';
const NOT_REGISTERED = 'Nothing was registered.';
const SAY_WHETHER_POST = 'Say whether to register this node: --post yes or --post no.';

// A yes or no question: the answer must be exactly yes or no. Anything else (an empty answer included) is asked
// again, at most three times in all, so that a closed input can never loop. Returns true, false, or null when no
// valid answer came.
async function askYesNo(io, question) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const answer = (await io.ask(question)).trim();
    if (answer === 'yes') return true;
    if (answer === 'no') return false;
  }
  return null;
}

// Asks the core whether one register answer is acceptable. Prints the core's exact message if not.
function acceptAnswer(key, value, fields, io) {
  const result = checkRegisterField(key, value, fields);
  if (result.ok) return true;
  io.err(`Error: could not register: ${result.message}\n`);
  return false;
}

async function register(dir, args, io) {
  const flags = [
    '--log', '--node-type', '--description', '--location', '--curation', '--contact', '--built-from', '--library',
    '--post',
  ];
  let opts;
  try {
    opts = parseOptions(args, flags);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  // (d): the flag must be exactly yes or no. Nothing is opened or written before it is.
  if (opts['--library'] !== undefined && opts['--library'] !== 'yes' && opts['--library'] !== 'no') {
    io.err(`${SAY_WHETHER}\n`);
    return 1;
  }
  // (OD2 A): --post is exactly yes or no. Nothing is opened, asked or written before it is. No writes nothing.
  if (opts['--post'] !== undefined && opts['--post'] !== 'yes' && opts['--post'] !== 'no') {
    io.err(`${SAY_WHETHER_POST}\n`);
    return 1;
  }
  if (opts['--post'] === 'no') {
    io.out(`${NOT_REGISTERED}\n`);
    return 1;
  }
  let store;
  try {
    store = await openStore(dir, io);
  } catch (e) {
    // (i): with --library yes the folder being held is refused with the library sentence.
    if (opts['--library'] === 'yes' && isFolderHeld(e)) {
      io.err(`${LIBRARY_BUSY}\n`);
      return 1;
    }
    throw e;
  }
  if (store === null) return 1;
  try {
    const fields = {
      log: opts['--log'],
      node_type: opts['--node-type'],
      description: opts['--description'],
      curation: opts['--curation'],
    };
    if (opts['--location'] !== undefined) fields.location = opts['--location'];
    if (opts['--contact'] !== undefined) fields.contact = opts['--contact'];
    if (opts['--built-from'] !== undefined) fields.built_from = opts['--built-from'];

    // every answer is checked as soon as it is given. Flags first, before any question is asked.
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined && !acceptAnswer(key, value, fields, io)) return 1;
    }
    // (d): the warning is printed once, before the first question, and before writing when every answer came
    // from flags.
    io.out(`${PUBLIC_WARNING}\n`);
    // Ask only for the required fields that were not given, checking each answer right after it is typed. The
    // location and contact are optional: an empty answer leaves them out.
    for (const key of Object.keys(REGISTER_PROMPTS)) {
      if (fields[key] === undefined) {
        if (key === 'node_type') io.out(`${NODE_TYPE_RULE}\n`); // W5 of, once, before the question
        const answer = (await io.ask(REGISTER_PROMPTS[key](fields))).trim();
        if ((key === 'contact' || key === 'location') && answer === '') continue;
        fields[key] = answer;
      }
      if (!acceptAnswer(key, fields[key], fields, io)) return 1;
    }
    // (W8 to W12): what will be public is shown, as it will be written, and nothing is written before a yes. Only
    // `--post yes` skips the question. The library question comes after it.
    const head = opts['--post'] === 'yes' ? REGISTER_SUMMARY_HEAD_POSTING : REGISTER_SUMMARY_HEAD;
    io.out(`${head}\nLog: ${fields.log}\nType: ${fields.node_type}\n`
      + `Description: ${fields.description}\n`
      + `Location: ${fields.location ?? 'none'}\nContact: ${fields.contact ?? 'none'}\nCuration: ${fields.curation}\n`);
    if (opts['--post'] !== 'yes') {
      const post = await askYesNo(io, REGISTER_QUESTION);
      if (post === null) {
        io.err(`${SAY_WHETHER_POST}\n`);
        return 1;
      }
      if (!post) {
        io.out(`${NOT_REGISTERED}\n`);
        return 1;
      }
    }
    // (d): the library question has no default and comes last, before anything is written.
    let inLibrary = opts['--library'] === 'yes';
    if (opts['--library'] === undefined) inLibrary = await askYesNo(io, REGISTER_LIBRARY_QUESTION);
    if (inLibrary === null) {
      io.err(`${SAY_WHETHER}\n`);
      return 1;
    }

    let result;
    try {
      result = await store.register(fields);
    } catch (e) {
      io.err(`Error: could not register: ${e.message}\n`);
      return 1;
    }
    io.out(`Registered ${result.name}\n`
      + `Node id: ${result.nodeId.slice(0, 8)}\n`
      + `Log: ${fields.log}\n`);
    if (inLibrary) {
      try {
        await store.setLibraryNode(result.name, true);
        io.out(`${readLibrarySettings(dir).on ? ADDED_ON : ADDED_OFF}\n`);
      } catch (e) {
        if (e.code !== 'LIBRARY_DAMAGED') throw e;
        io.err(`${LIBRARY_DAMAGED_SHOWN}\n${NOT_ADDED}\n`);
      }
    }
    return 0;
  } finally {
    await store.close();
  }
}

// Read on/off switches such as --full. Anything not in `names` is refused.
function parseSwitches(args, names) {
  const on = new Set();
  for (const a of args) {
    if (!a.startsWith('--')) throw new Error(`Unexpected argument: ${a}`);
    if (!names.includes(a)) throw new Error(`Unknown option: ${a}`);
    on.add(a);
  }
  return on;
}

// One line describing a node: name, node id (short unless full), type, entry count, real check result, description.
function formatNodeRow(n, full) {
  const id = full ? n.nodeId : n.nodeId.slice(0, 8);
  const count = `${n.entries} ${n.entries === 1 ? 'entry' : 'entries'}`;
  return `${n.name.padEnd(6)}  ${id}  ${(n.nodeType ?? '?').padEnd(13)}  ${count.padEnd(10)}  ${(n.valid ? 'PASS' : 'FAILED').padEnd(6)}  ${n.description ?? ''}`;
}

async function nodes(dir, args, io) {
  let switches;
  try {
    switches = parseSwitches(args, ['--full']);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    const items = await store.list();
    if (items.length === 0) {
      io.out('No nodes yet. Use register.\n');
      return 0;
    }
    for (const n of items) io.out(`${formatNodeRow(n, switches.has('--full'))}\n`);
    // a gap in a series is reported, and the logs after it are listed above, never hidden.
    for (const missing of await store.seriesGaps()) io.err(gapWarning(missing));
    return items.every((n) => n.valid) ? 0 : 1;
  } finally {
    await store.close();
  }
}

const SIGNAL_PROMPTS = {
  signal_type: 'Signal type (operational, failure, learning or retired): ',
  message: 'Message (1 to 120 characters): ',
};

// Attaching a file. The sentences are the user's, exactly (go message of 2026-10-28).
const ATTACH_REFUSAL = 'Error: could not post signal: --attachment is not used any more. '
  + 'To attach a file, use --file <path>.';
// S1 to S4, TEXT_FILE, S11 to S13, FILE_UNREADABLE, NOT_ATTACHED, STORED_NO_SIGNAL, HIDDEN_REFUSED and isTextFile now
// live in src/attach-sentences.js (step 17.1g), so the app shows the same words; the text is unchanged.
const S3 = `${S3_ASK} Type yes or no: `;
const S5 = 'File saved. It matches the file the steward attached.';
const S9 = 'File not fetched. This signal has no fingerprint to confirm the file.';
const S10 = 'This client cannot fetch this signal link.';
const ATTACH_QUESTION = 'Attach this file? Type yes or no: ';
// Stand-in values for the three attachment fields, valid in form, used only to check the rest of a signal
// before a file is put.
const STAND_IN_ATTACHMENT = {
  attachment: `hyper://${'0'.repeat(64)}/${'0'.repeat(64)}`, attachment_version: 1, attachment_hash: '0'.repeat(64),
};

// The approved sentence for a refusal of the attachment writer (an AttachmentError code), never its internal text.
export function attachmentRefusal(code) {
  if (code === 'too-big') return S2;
  if (code === 'hidden') return HIDDEN_REFUSED;
  if (code === 'unreadable') return S12;
  if (code === 'unsupported') return S13;
  return `could not post signal: ${FILE_UNREADABLE}`;
}

// Reads, checks and puts one file for a learning signal. Returns the three signed fields, or null after saying why not.
// A design's file goes through the same reading, scan and questions (OD5 A); only three sentences and the writer
// differ. W13 and W20 are the user's, exactly; W19 is FILE_UNREADABLE (k) without the "could not post signal"
// lead.
const DESIGN_NOT_ATTACHED = 'Nothing was attached and no design was written.';
const SIGNAL_FILE_KIND = {
  publicLine: S1, notAttached: NOT_ATTACHED, put: attachFile, refusal: attachmentRefusal,
};
const DESIGN_FILE_KIND = {
  publicLine: S1, // L2: the same line for a signal and a design
  notAttached: DESIGN_NOT_ATTACHED,
  put: attachDesignFile,
  refusal: (code) => (code === 'file' ? FILE_UNREADABLE : attachmentRefusal(code)),
};

async function attachFromFile(store, node, filePath, io, kind = SIGNAL_FILE_KIND) {
  let bytes;
  try {
    bytes = readAttachmentFile(filePath);
  } catch (e) {
    if (!(e instanceof AttachmentError)) throw e;
    io.err(`Error: ${kind.refusal(e.code)}\n`);
    return null;
  }
  const { verdict } = scanAttachment(bytes);
  if (verdict === 'unreadable' || verdict === 'unsupported') {
    io.err(`Error: ${verdict === 'unreadable' ? S12 : S13}\n`);
    return null;
  }
  io.out(`${kind.publicLine}\n`);
  if (verdict === 'not-checked') io.out(`${isTextFile(bytes) ? TEXT_FILE : S4}\n`);
  if (verdict === 'hidden') {
    if ((await askYesNo(io, S3)) !== true) {
      io.out(`${kind.notAttached}\n`);
      return null;
    }
    try {
      bytes = cleanAttachment(bytes); // a copy in memory; the steward's file is not touched
    } catch {
      io.err(`Error: ${S12}\n`); // any failure of the cleaning: the picture could not be fully read
      return null;
    }
  }
  if ((await askYesNo(io, ATTACH_QUESTION)) !== true) {
    io.out(`${kind.notAttached}\n`);
    return null;
  }
  try {
    return await kind.put(store, node, bytes);
  } catch (e) {
    if (!(e instanceof AttachmentError)) throw e;
    io.err(`Error: ${kind.refusal(e.code)}\n`);
    return null;
  }
}

// ---- the witness command (Task 11): one word, "real" or "not real", about another node ----
// `witness <own node> <observed node id> --real|--not-real --message "..." [--signal <number>]`.
// Sentences: and ~/angx/review/11.3.md (W-a to W-h, P1 to P9). Every refusal comes before the question and
// writes nothing.
const WITNESS_USAGE = 'witness needs your node and an observed node id, '
  + 'for example: witness op/1 <node id> --real --address 127.0.0.1:4000 --message "Filter running."';
const WITNESS_CHOOSE_ONE = 'Choose exactly one of --real and --not-real.';
const WITNESS_NEEDS_MESSAGE = 'A witness signal needs a message, '
  + 'for example: --message "Filter running, flow rate seen."';
// N1, N2, W7 and W8: what each word means. The sentence is src/answer-lines.js `meaningOf`: for a
// node it depends on the log of the observed node, for a base (the observed id being the Base ID of the base
// checked in at) it is W7 or W8. With no known log of the node there is no sentence.
export const WITNESS_QUESTION = 'Post this witness signal? Type yes or no: ';
// W12 (USER DECISION 12 option C): a "real" is posted together with the copy, because the base
// needs the witness's log to count it. A "not real" asks the check-in copy question on its own after
// the yes (COPY_QUESTION).
export const WITNESS_REAL_QUESTION ='Post this witness signal and leave a copy of your node\'s log here? '
  + 'The base needs the copy to count your "real". Type yes or no: ';
const WITNESS_DECLINED = 'No witness signal was posted.';
// Step 14A.3 ((7); to 11, 25 to 27). A proof is needed: a receipt for a "real", a slip for a
// "not real"; `--take-back` is local.
const WITNESS_GIVE_ONE = 'Give --address or --base, not both.';
const WITNESS_TAKE_BACK_ALONE = '--take-back stands alone. Only --message can go with it.';
const WITNESS_GETTING_RECEIPT = 'Getting the receipt from the base.';
// W3 and W4 replace.
const WITNESS_REAL_PUBLIC = 'This signal shows publicly, and forever, that your node met the node you are witnessing, '
  + 'and at which base.';
// (user 2026-11-21): replaces for a "not real", and for a "real" about a base
const WITNESS_NOT_REAL_PUBLIC = 'This signal shows publicly, and forever, that your node was at the base that '
  + 'stamped it.';
// W12b (user 2026-11-21): the one question for a word about a base; a yes posts it and leaves the copy
const WITNESS_BASE_QUESTION = "Post this witness signal and leave a copy of your node's log here? Type yes or no: ";
const TAKE_BACK_SENTENCES = {
  real: {
    question: 'Take back your "real" about this node? Type yes or no: ',
    stays: 'Your earlier "real" stays in your log, marked as replaced.',
    done: 'Your "real" is taken back.',
  },
  'not-real': {
    question: 'Take back your "not real" about this node? Type yes or no: ',
    stays: 'Your earlier "not real" stays in your log, marked as replaced.',
    done: 'Your "not real" is taken back.',
  },
};
const SIGNAL_NUMBER_BELOW_ONE = 'The signal number must be 1 or more, for example 3.';

// --real and --not-real take no value; --message and --signal do. Anything else is refused as signal does.
function parseWitnessOptions(args) {
  const out = { real: false, notReal: false, takeBack: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) throw new Error(`Unexpected argument: ${a}`);
    if (a === '--real') out.real = true;
    else if (a === '--not-real') out.notReal = true;
    else if (a === '--take-back') out.takeBack = true;
    else if (a === '--message' || a === '--signal' || a === '--address' || a === '--base') {
      if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error(`${a} needs a value`);
      out[a.slice(2)] = args[++i];
    } else throw new Error(`Unknown option: ${a}`);
  }
  return out;
}

async function witness(dir, args, io) {
  const [node, observed, ...rest] = args;
  if (node === undefined || node.startsWith('--') || observed === undefined || observed.startsWith('--')) {
    io.err(`Error: ${WITNESS_USAGE}\n`);
    return 1;
  }
  if (!/^[0-9a-f]{64}$/.test(observed)) {
    io.err(`Error: ${NOT_A_NODE_ID}\n`);
    return 1;
  }
  let opts;
  try {
    opts = parseWitnessOptions(rest);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  if (opts.takeBack) {
    const others = [opts.real, opts.notReal, opts.signal !== undefined,
      opts.address !== undefined, opts.base !== undefined];
    if (others.some(Boolean)) {
      io.err(`Error: ${WITNESS_TAKE_BACK_ALONE}\n`);
      return 1;
    }
    return witnessTakeBack(dir, node, observed, opts, io);
  }
  if (opts.address !== undefined && opts.base !== undefined) {
    io.err(`Error: ${WITNESS_GIVE_ONE}\n`);
    return 1;
  }
  if (opts.real === opts.notReal) {
    io.err(`Error: ${WITNESS_CHOOSE_ONE}\n`);
    return 1;
  }
  if (opts.message === undefined) {
    io.err(`Error: ${WITNESS_NEEDS_MESSAGE}\n`);
    return 1;
  }
  const fields = { observed_node_id: observed, word: opts.real ? 'real' : 'not-real', message: opts.message };
  if (opts.signal !== undefined) {
    if (!/^[0-9]+$/.test(opts.signal)) {
      io.err(`Error: ${FETCH_BAD_SEQ}\n`);
      return 1;
    }
    if (Number(opts.signal) < 1) {
      io.err(`Error: ${SIGNAL_NUMBER_BELOW_ONE}\n`);
      return 1;
    }
    fields.signal = `${observed}:${Number(opts.signal)}`;
  }
  let address = null;
  if (opts.address !== undefined) {
    address = parseAddress(opts.address);
    if (address === null) {
      io.err(`Error: ${ADDRESS_BAD}\n`);
      return 1;
    }
  }
  const store = await openStore(dir, io);
  if (store === null) return 1;
  let conn = null;
  try {
    // Every refusal that needs only this folder comes first; then the proof refusal.
    try {
      await store.checkWitnessProven(node, fields, { proofLater: true });
    } catch (e) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    // a "not real", and a word about a base, are stamped by a base while the witness is connected to
    // it. A slip held from an earlier visit is no longer enough, but it still tells which ids are bases (S16,
    // S17a, S17b). The slips file is looked at before any socket is opened: a bad file stops the command.
    let slipBases;
    try {
      slipBases = new Set(readSlips(dir).map((s) => s.body.base_id));
    } catch (e) {
      if (e instanceof SlipsFileError) {
        io.err(`Error: ${e.message}\n`);
        return 1;
      }
      throw e;
    }
    // an id is a base when it is the --base given, a base a slip is held from, or a base whose logs this device keeps
    // (step 16.8b, part 6 a fix: `slips forget` must not make a held base look like a node)
    const heldBases = new Set(heldBaseIds(dir));
    const knownBase = (id) => id === opts.base || slipBases.has(id) || heldBases.has(id);
    const needsStamp = (id) => {
      if (knownBase(id)) return opts.real ? WITNESS_SENTENCES.noStampRealBase : WITNESS_SENTENCES.noStampNotRealBase;
      return opts.real ? null : WITNESS_SENTENCES.noStamp;
    };
    if (address === null) {
      io.err(`Error: ${needsStamp(observed) ?? WITNESS_SENTENCES.noReceipt}\n`);
      return 1;
    }
    let receipt;
    // The fingerprint of the entry is computed BEFORE connecting, so that the one stamp request of the check-in is the
    // first frame after the slip, the same for any word (a "real" about a node does not use the stamp it gets).
    // A "not real" about a node cites that node's hall entry at the base that stamps it (step 16.8b, a fix), so
    // for an id that is not known to be a base, the entry and its fingerprint are made when the slip arrives and the
    // base is known, from the logs of that base this device holds, still before the one stamp request. A "real", and
    // a word about a base, need no hall entry and are made before connecting, as before.
    let asked = null;
    let noHall = false;
    let stampFor;
    if (opts.real || knownBase(observed)) {
      asked = await store.witnessStampFingerprint(node, fields);
      stampFor = asked.fingerprint;
    } else {
      stampFor = async (baseId) => {
        if (observed !== baseId) {
          const cited = hallEntryOf(dir, baseId, observed);
          if (cited === null) noHall = true;
          else fields.hall_entry = cited;
        }
        asked = await store.witnessStampFingerprint(node, fields);
        return asked.fingerprint;
      };
    }
    const typed = {};
    conn = await checkInAt(store, dir, node, address, io, { stampFor, typed });
    if (conn === null) return 1;
    if (noHall) {
      // C4 (F33): a node that entered the hall after this device last visited is not in the logs it holds. The
      // witness's own check-in keeps the hall's logs now, as `checkin` does; the stamp covers the entry, and a base
      // stamps once for a connection, so the check-in is made once more with the logs just kept.
      await refreshHeldHall({ store, dir, conn, io });
      if (hallEntryOf(dir, conn.slip.body.base_id, observed) !== null) {
        await conn.close();
        conn = null;
        noHall = false;
        conn = await checkInAt(store, dir, node, address, io, { stampFor, typed });
        if (conn === null) return 1;
      }
    }
    if (noHall) { // this device holds no hall of this base that holds the node: nothing is asked and nothing is written
      io.err(`Error: ${WITNESS_SENTENCES.noStamp}\n`);
      return 1;
    }
    const here = conn.slip.body.base_id;
    // a word about another base than the one checked in at: the stamp must come from that base (S17a, S17b)
    if (observed !== here && knownBase(observed)) {
      io.err(`Error: ${needsStamp(observed)}\n`);
      return 1;
    }
    const aboutBase = observed === here;
    if (opts.real && !aboutBase) {
      // The receipt is asked BEFORE the question (user, 2026-11-09): line 6 is only true with a receipt in hand.
      io.out(`${WITNESS_GETTING_RECEIPT}\n`);
      try {
        receipt = await conn.requestReceipt(observed);
      } catch (e) {
        if (!(e instanceof RoomError)) throw e;
        io.err(`Error: ${e.message}\n`);
        return 1;
      }
    }
    // the log of the observed node, from the register this device holds of it (null when none is held)
    const observedLog = aboutBase ? null : (await loadHeld(dir, store)).nodeLog(observed);
    const means = meaningOf(aboutBase ? 'base' : 'node', opts.real ? 'real' : 'not-real', observedLog);
    const publicLine = opts.real && !aboutBase ? WITNESS_REAL_PUBLIC : WITNESS_NOT_REAL_PUBLIC;
    const shown = [...(means === null ? [] : [means]), publicLine]; // the general "is public" line is gone
    // a "real" also leaves the witness's own log in the room, so its copy lines come first; for a "not real" the copy
    // is its own question, and its lines come right before that question (step 16.7, a fix)
    if (opts.real) shown.push(...COPY_LINES);
    io.out(`${shown.join('\n')}\n`);
    // W12b: the one question of a "real" about a base (user decision A, 2026-11-21); a "real" about a node keeps W12
    let question = WITNESS_QUESTION;
    if (opts.real) question = aboutBase ? WITNESS_BASE_QUESTION : WITNESS_REAL_QUESTION;
    if ((await askYesNo(io, question)) !== true) {
      io.out(`${WITNESS_DECLINED}\n`); // exit 1, as after no to the signal --file question
      return 1;
    }
    // A "not real", about a node or about a base: the copy is its own question, as at check-in. No posts the signal and
    // leaves no copy (nobody is made to leave a log in the room of a base they accuse). The answer is asked after the
    // yes, so a steward who declines the signal is not asked about a copy.
    let leaveCopy = true;
    if (!opts.real) {
      io.out(`${COPY_LINES.join('\n')}\n`);
      leaveCopy = (await askYesNo(io, COPY_QUESTION)) === true;
    }
    let result;
    try {
      result = await witnessAct({
        store, name: node, connection: conn, fields, receipt, leaveCopy, stampTs: asked?.ts,
      });
    } catch (e) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    io.out(`${result.name} entry ${result.seq}\n`);
    if (result.copy === null) {
      if (conn !== null) io.out(`${NO_COPY}\n`);
    } else {
      if (result.copy.ok) {
        // the sentence is chosen before the copy is recorded, as at check-in (step 16.7, a fix)
        const sentence = copyLeftSentence(dir, conn.slip.body.base_id, node);
        await afterWitnessCopy({ store, dir, conn, name: node, io });
        io.out(`${sentence}\n`);
      } else {
        io.out(`${result.copy.message}\n`);
      }
    }
    return 0;
  } finally {
    if (conn !== null) await conn.close();
    await store.close();
  }
}

// `witness <own node> <observed node id> --take-back [--message "..."]`: local, no base is asked. The question names
// the word that is taken back; nothing is written before a yes.
async function witnessTakeBack(dir, node, observed, opts, io) {
  const fields = { observed_node_id: observed, word: 'taken-back' };
  if (opts.message !== undefined) fields.message = opts.message;
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    try {
      await store.checkWitnessProven(node, fields);
    } catch (e) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    const own = store.nodeId(node);
    const mine = (await store.witnessWords(observed)).filter((w) => w.witnessNodeId === own && !w.replaced);
    const sentences = TAKE_BACK_SENTENCES[mine[0]?.word];
    if (sentences === undefined) {
      io.err(`Error: ${WITNESS_SENTENCES.nothingToTakeBack}\n`);
      return 1;
    }
    io.out(`${sentences.stays}\n`);
    if ((await askYesNo(io, sentences.question)) !== true) {
      io.out(`${WITNESS_DECLINED}\n`);
      return 1;
    }
    let result;
    try {
      result = await witnessAct({ store, name: node, fields });
    } catch (e) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    io.out(`${sentences.done}\n${result.name} entry ${result.seq}\n`);
    return 0;
  } finally {
    await store.close();
  }
}

// L1 (user 2026-11-30; built in 17.4f): the client's own sentence, printed once the signal is written.
const SIGNAL_PUBLIC = 'A signal is public and can never be removed.';

async function signal(dir, args, io) {
  const [node, ...rest] = args;
  if (node === undefined || node.startsWith('--')) {
    io.err('Error: signal needs a node name, for example: signal op/0 --type operational --message "..."\n');
    return 1;
  }
  let opts;
  try {
    opts = parseOptions(rest, ['--type', '--message', '--file', '--attachment', '--resolved-via', '--successor']);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  if (opts['--attachment'] !== undefined) {
    io.err(`${ATTACH_REFUSAL}\n`);
    return 1;
  }
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    // Refuse a node that cannot take a signal before asking anything.
    try {
      await store.canSignal(node);
    } catch (e) {
      io.err(`Error: could not post signal: ${e.message}\n`);
      return 1;
    }
    const fields = { signal_type: opts['--type'], message: opts['--message'] };
    // Ask only for the required fields that were not given.
    for (const key of Object.keys(SIGNAL_PROMPTS)) {
      if (fields[key] === undefined) fields[key] = (await io.ask(SIGNAL_PROMPTS[key])).trim();
    }
    if (opts['--resolved-via'] !== undefined) fields.resolved_via = opts['--resolved-via'];
    if (opts['--successor'] !== undefined) fields.successor_node_id = opts['--successor'];
    let attached = null;
    if (opts['--file'] !== undefined) {
      // Only a learning signal may carry a file; the schema's own sentences say so for the others.
      if (fields.signal_type !== 'learning') {
        const typeBad = checkSignalField('signal_type', fields.signal_type);
        const bad = typeBad.ok ? checkSignalField('attachment', 'hyper://x', fields) : typeBad;
        io.err(`Error: could not post signal: ${bad.message}\n`);
        return 1;
      }
      // Before the file is looked at: the core's own check of the whole signal (Store.checkSignal, which runs
      // validateBody as Log.append does), with stand-in values for the attachment fields. The file is put last.
      try {
        await store.checkSignal(node, { ...fields, ...STAND_IN_ATTACHMENT });
      } catch (e) {
        io.err(`Error: could not post signal: ${e.message}\n`);
        return 1;
      }
      attached = await attachFromFile(store, node, opts['--file'], io);
      if (attached === null) return 1;
      Object.assign(fields, attached);
    }

    let result;
    try {
      result = await store.signal(node, fields);
    } catch (e) {
      io.err(`Error: could not post signal: ${e.message}\n`);
      if (attached !== null) io.err(`${STORED_NO_SIGNAL}\n`); // the file is in the drive already
      return 1;
    }
    io.out(`${SIGNAL_PUBLIC}\n${result.name} entry ${result.seq}\n`);
    return 0;
  } finally {
    await store.close();
  }
}

// The witness words on screen are "real" and "not real"; the stored "not-real" is never printed.
const witnessWord = (word) => (word === 'not-real' ? 'not real' : word);
const short8 = (id) => id.slice(0, 8);
const WITNESS_REPLACED = 'replaced by a later word from the same witness';
// B2.3 (17.6)
const WITNESS_NOT_REAL_WARNING = 'Warning: a witness said this work is not as described. Read what they wrote.';
// B2.3c: under the witness signals of a commons node
const WITNESS_NOT_REAL_WARNING_COMMONS = 'Warning: a witness said this provision is not given as described. '
  + 'Read what they wrote.';

// The witness words held about the node being shown. Nothing is printed when there are none. Nothing is
// counted, scored or ranked (Safety 6). `log` is the log of that node.
function printWitnessWords(io, words, full, log) {
  if (words.length === 0) return;
  io.out('\nWitness signals\n');
  for (const w of words) {
    const text = w.signal === undefined ? w.message : `signal ${w.signal.split(':')[1]} · ${w.message}`;
    const who = full ? w.witnessNodeId : short8(w.witnessNodeId);
    const replaced = w.replaced ? `  ← ${WITNESS_REPLACED}` : '';
    // 17.5d.2a: the message was written by another steward; it is shown through `plain`
    io.out(`${witnessWord(w.word).padEnd(8)}  from ${who}  ${w.ts}  ${plain(text)}${replaced}\n`);
  }
  if (words.some((w) => !w.replaced && w.word === 'not-real')) {
    io.out(`${log === 'commons' ? WITNESS_NOT_REAL_WARNING_COMMONS : WITNESS_NOT_REAL_WARNING}\n`);
  }
}

// One readable line for an entry body (null when the stored bytes could not be read).
// The citation of the `added` entry that seats a node in the hall of a base, from the collection log of that base this
// device keeps (held/bases), or null when the node is in no hall held for that base (step 16.8b, part 6 a fix).
function hallEntryOf(dir, baseId, nodeId) {
  const held = readHeldBase(dir, baseId);
  if (held === null) return null;
  let at = -1;
  held.collection.forEach((block, i) => {
    if (block.body?.target_node_id !== nodeId) return;
    if (block.body.action === 'added') at = i;
    else if (block.body.action === 'removed') at = -1;
  });
  return at < 0 ? null : citationOf(held.collectionId, at, held.collection[at]);
}

// The name of a base this device holds the identity of (from its kept logs), or null (step 16.7, a fix)
function heldBaseName(dir, baseId) {
  try { return readHeldBase(dir, baseId)?.identity?.[0]?.body?.name ?? null; } catch { return null; }
}
function describeEntry(body, full, notHeld = false, baseName = () => null) {
  if (body === null) return { label: '?', text: 'unreadable entry' };
  const shortId = (id) => (full ? id : id.slice(0, 8));
  if (body.type === 'identity') {
    return { label: 'identity', text: body.client_type === undefined ? '' : `client type: ${body.client_type}` };
  }
  if (body.type === 'register') {
    const parts = [body.node_type, body.description];
    if (body.location !== undefined) parts.push(body.location);
    parts.push(body.curation);
    if (body.contact !== undefined) parts.push(`contact: ${body.contact}`);
    if (body.built_from !== undefined) parts.push(`built from: ${body.built_from}`);
    return { label: 'register', text: parts.join(' · ') };
  }
  if (body.type === 'witness') {
    const signalPart = body.signal === undefined ? '' : `signal ${body.signal.split(':')[1]} · `;
    const on = shortId(body.observed_node_id);
    return { label: 'witness', text: `${witnessWord(body.word)} · on ${on} · ${signalPart}${body.message}` };
  }
  if (body.type === 'home') { // step 16.7, a fix: the hall the node names, and the entry that let it in
    // W-c: the base's name, or the first 8 characters of its Base ID when this device does not hold the name
    return { label: 'home', text: `home hall: ${baseName(body.hall_base_id) ?? body.hall_base_id.slice(0, 8)}` };
  }
  const parts = [body.message];
  if (body.attachment !== undefined) parts.push(`attachment: ${body.attachment}`);
  if (body.resolved_via !== undefined) parts.push(`resolved via: ${body.resolved_via}${notHeld ? ' (not held)' : ''}`);
  if (body.successor_node_id !== undefined) parts.push(`successor: ${shortId(body.successor_node_id)}`);
  return { label: body.signal_type ?? '?', text: parts.join(' · ') };
}

// ---- step 16.3: what the walk finds in the copies held (user decisions 1 A to 3 A) ----
// `show base`, `show node` and `query` read the copies this folder holds, never the network. The sentences are
// src/answer-lines.js; whether anything is "reached" is the answer of src/resolver.js and nothing else.
const SHOW_BASE_NEEDS = 'show base needs the name or Base ID of a base you hold a copy of.';
const SHOW_NODE_NEEDS = 'show node needs the id of a node you hold a copy of.';
const SHOW_BASE_MANY = 'Two or more bases you hold copies of have that name. Use the Base ID.';

// The names the answer lines use, and the nodes of which two versions were seen (step 16.4).
const namesOf = (view) => ({
  nameOfNode: view.nodeName, nameOfBase: (b) => plain(view.baseName(b)), forkedNodes: view.forks,
  replicatedIds: view.replicatedIds,
});

// Row 2 of the decision message of 2026-11-29 (17.3b.1,; the user's own wording): under `show node` of a node the
// steward replicates.
const REPLICATED_NODE = 'You replicate this node. Your copy carries no weight and does not make it reached.';

async function withView(dir, io, use) {
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    return await use(await loadHeld(dir, store));
  } finally {
    await store.close();
  }
}

async function showBase(dir, args, io) {
  const typed = args.join(' ').trim();
  if (typed === '') {
    io.err(`Error: ${SHOW_BASE_NEEDS}\n`);
    return 1;
  }
  return withView(dir, io, async (view) => {
    const found = findBase(view, typed);
    if (found.many) {
      io.err(`Error: ${SHOW_BASE_MANY}\n`);
      return 1;
    }
    if (found.none) {
      io.err(`Error: ${SHOW_BASE_NEEDS}\n`);
      return 1;
    }
    const now = Date.now();
    const reader = createReader();
    const answer = answerBase(view.held, 'self', found.id, { reader });
    // step 17.3b.4: the lines are src/base-view.js, which the client's base view prints too
    const lines = baseViewLines({ view, id: found.id, answer, now });
    io.out(`${lines.join('\n')}\n`);
    return 0;
  });
}

async function showNode(dir, args, io) {
  const typed = args.length === 1 ? args[0].toLowerCase() : '';
  if (!/^[0-9a-f]{4,64}$/.test(typed)) {
    io.err(`Error: ${SHOW_NODE_NEEDS}\n`);
    return 1;
  }
  return withView(dir, io, async (view) => {
    const held = [...view.held.nodes, ...view.replicated.values()]
      .filter((blocks) => String(blocks[0]?.body?.node_id).startsWith(typed));
    if (held.length !== 1) {
      io.err(`Error: ${SHOW_NODE_NEEDS}\n`);
      return 1;
    }
    const blocks = held[0];
    const id = blocks[0].body.node_id;
    const reader = createReader();
    const answer = answerNode(view.held, 'self', id, { reader });
    const out = [`Node: ${plain(view.nodeName(id))}`, `Node id: ${id.slice(0, 8)}`,
      `Log: ${blocks[0].body?.log ?? 'unknown'}`, ''];
    blocks.forEach((b, i) => {
      const { label, text } = describeEntry(b.body, false, false, (id) => heldBaseName(dir, id));
      out.push(plain(`${i}  ${b.body?.ts ?? '?'}  ${label.padEnd(11)}  ${text}`));
    });
    const shown = answerLines(answer, namesOf(view), blocks[0].body?.log ?? null);
    if (view.forks.has(id)) shown.push(FORK_NODE); // step 16.4, Q14
    if (view.replicatedIds.has(id)) shown.push(REPLICATED_NODE); // step 17.3b.1, row 2
    out.push('', ...shown);
    io.out(`${out.join('\n')}\n`);
    return 0;
  });
}

async function queryCommand(dir, args, io) {
  const parsed = parseQuery(args);
  if (parsed.help) {
    io.out(`${QUERY_HELP}\n`);
    return 0;
  }
  if (parsed.bad) {
    io.err(`${QUERY_HELP}\n`);
    return 1;
  }
  return withView(dir, io, async (view) => {
    const reader = createReader();
    const now = Date.now();
    const names = namesOf(view);
    // own nodes first, whether or not a hall reaches them (step S1); then the replicated ones; then the nodes
    // of the reached halls (group order own, replicated, halls: reviewer, rule 38, replacing "after the reached ones")
    const ownIds = new Set(view.ownIds);
    const rows = [
      ...queryOwn(view.held, 'self', ownIds, parsed.filters, { reader }),
      ...queryReplicated(view.held, 'self', view.replicated, parsed.filters, { reader }),
      ...queryNodes(view.held, 'self', parsed.filters, { reader }).filter((row) => !ownIds.has(row.id)),
    ];
    // step 17.5b (decision 1): the client may give the bases that answered in its latest refresh pass
    // (`io.answering`); the command line gives none, so it says only how long since each base was heard from (Q13)
    const answering = Array.isArray(io.answering) ? io.answering : null;
    const walk = walkFrom(view.held, 'self', { answering: answering ?? [], heard: view.heard, now, reader });
    const out = rows.length === 0 ? [QUERY_NOTHING] : rows.flatMap((row) => queryRowLines(row, names));
    const bases = walkLines(walk, { answering, nameOfBase: names.nameOfBase });
    // step 17.5b: the client's search tab is told the rows themselves, so it keeps the ids and gives the window numbers
    if (typeof io.onRows === 'function') {
      const own = new Set(view.ownIds);
      io.onRows(rows.map((row) => ({
        id: row.id, name: plain(row.facts.name ?? row.id.slice(0, 8)), lines: queryRowLines(row, names),
        own: own.has(row.id), listed: view.replicatedIds.has(row.id),
        group: own.has(row.id) ? 'own' : (row.replicated === true ? 'replicated' : 'halls'),
      })), bases);
    }
    if (bases.length > 0) out.push('', ...bases);
    io.out(`${out.join('\n')}\n`);
    return 0;
  });
}

async function show(dir, args, io) {
  if (args[0] === 'base') return showBase(dir, args.slice(1), io);
  if (args[0] === 'node') return showNode(dir, args.slice(1), io);
  const [node, ...rest] = args;
  if (node === undefined || node.startsWith('--')) {
    io.err('Error: show needs a node name, for example: show op/0\n');
    return 1;
  }
  let switches;
  try {
    switches = parseSwitches(rest, ['--full']);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  const full = switches.has('--full');
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    let nodeId;
    try {
      nodeId = store.nodeId(node);
    } catch (e) {
      io.err(`Error: could not show: ${e.message}\n`);
      return 1;
    }
    // A read that throws is not caught here: run reports the data folder as damaged.
    const { blocks, valid } = await store.readNode(node);
    if (blocks.length === 0) {
      io.err(`Error: could not show: ${node} holds no entries\n`);
      return 1;
    }
    io.out(`Node: ${node}\n`
      + `Node id: ${full ? nodeId : nodeId.slice(0, 8)}\n`
      + `Log: ${node === 'identity' ? 'identity' : (blocks[0].body?.log ?? 'unknown')}\n`
      + `Log check: ${valid ? 'PASS' : 'FAILED'}\n\n`);
    // A reader flags every signal after a retired one; the log still verifies (ENTRY-FORMAT section 7).
    const retiredAt = blocks.findIndex((b) => b.body?.signal_type === 'retired');
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      // A resolved_via whose copy this folder does not hold is marked.
      let notHeld = false;
      if (typeof b.body?.resolved_via === 'string') {
        const [cited, number] = b.body.resolved_via.split(':');
        notHeld = !(await store.holdsSignal(cited, Number(number)));
      }
      const { label, text } = describeEntry(b.body, full, notHeld, (id) => heldBaseName(dir, id));
      const flagged = (b.body?.type === 'signal' || b.body?.type === 'witness') && retiredAt !== -1 && i > retiredAt;
      const flag = flagged ? '  ← after retirement' : '';
      io.out(`${i}  ${b.body?.ts ?? '?'}  ${label.padEnd(11)}  ${plain(text)}${flag}\n`);
      if (full && b.body?.type === 'signal') io.out(`     signal id: ${nodeId}:${i}\n`);
    }
    if (node !== 'identity') printWitnessWords(io, await store.witnessWords(nodeId), full, blocks[0].body?.log ?? null);
    return valid ? 0 : 1;
  } finally {
    await store.close();
  }
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

async function verify(dir, args, io) {
  try {
    parseSwitches(args, []);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    let names = ['identity'];
    let storageError = null; // the first read that threw: storage damage, not a failed log check
    try {
      names = ['identity', ...(await store.list()).map((n) => n.name)];
    } catch (e) {
      storageError = e;
    }
    let failed = 0;
    for (const name of names) {
      try {
        const { blocks, valid } = await store.readNode(name);
        if (!valid) failed++;
        io.out(`${valid ? 'PASS' : 'FAILED'}  ${name}  (${plural(blocks.length, 'entry', 'entries')})\n`);
      } catch (e) {
        storageError ??= e;
      }
    }
    if (storageError !== null) {
      io.out(`FAILED  storage damaged, cannot tell which log  (${storageError.message})\n`);
      io.out('\nResult: FAILED (storage damaged, cannot tell which log)\n');
      return 1;
    }
    io.out(failed === 0
      ? `\nResult: PASS (${plural(names.length, 'log', 'logs')})\n`
      : `\nResult: FAILED (${failed} of ${plural(names.length, 'log', 'logs')} failed)\n`);
    return failed === 0 ? 0 : 1;
  } finally {
    await store.close();
  }
}

const EXPORT_NOTE_HELD = 'The backup also holds the logs you keep from other places.'; // row 4, 17.3b.1
const RESTORE_NOTE_HELD = 'The logs you keep from other places are restored too.'; // row 5, 17.3b.1
const EXPORT_NOTE_DESIGNS = 'Restore needs the identity file, every node file and every design file '
  + 'from the same backup.';

// Back up every log into a folder. There is no single-log export: partial backups invite forks.
async function exportBackup(dir, args, io) {
  const [destination, ...rest] = args;
  if (destination === undefined || destination.startsWith('--')) {
    io.err('Error: export needs a destination folder, for example: export ./backup\n');
    return 1;
  }
  try {
    parseSwitches(rest, []);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    let result;
    try {
      result = await exportAll(store, destination);
    } catch (e) {
      io.err(`Error: could not export: ${e.message}\n`);
      return 1;
    }
    for (const w of result.written) io.out(`Exported ${w.name} to ${w.file}\n`);
    if (result.written.length > 0) {
      // A27: the line names designs only when the backup holds a design file.
      io.out(result.written.some((w) => w.name.startsWith('ds/')) ? `${EXPORT_NOTE_DESIGNS}\n`
        : 'Restore needs the identity file and every node file from the same backup.\n');
      io.out(`${S11}\n`); // (f): a backup holds the logs only, not the attached files
      // step 17.3b.1, row 4: the logs kept from other places go into the backup too; said only when some were written
      try {
        const kept = copyHeld(dir, destination);
        if (kept.logs + kept.bases + kept.forks > 0) io.out(`${EXPORT_NOTE_HELD}\n`);
      } catch { /* rebuilt at the next visit: the backup of the identity and nodes stands without them */ }
    }
    for (const f of result.failed) {
      const reason = f.reason.replace(/^could not be read: (.*)$/s, 'could not be read ($1)');
      io.err(`INCOMPLETE BACKUP: ${f.name} ${reason} and was not exported\n`);
    }
    // a gap in a series means the backup cannot be fully restored; the logs that exist were still written.
    const gaps = await store.seriesGaps();
    for (const missing of gaps) io.err(backupGapWarning(missing));
    return result.failed.length === 0 && gaps.length === 0 ? 0 : 1;
  } finally {
    await store.close();
  }
}

// Import one export file. It is checked completely before anything is written.
async function importFile(dir, args, io) {
  const [file, ...rest] = args;
  if (file === undefined || file.startsWith('--')) {
    io.err('Error: import needs a file, for example: import ./backup/op-0.angx\n');
    return 1;
  }
  try {
    parseSwitches(rest, []);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    let result;
    try {
      result = await importLog(store, file);
    } catch (e) {
      io.err(`Error: could not import: ${e.message}\n`);
      return 1;
    }
    io.out(result.added === 0
      ? `${result.name}: already up to date\n`
      : `${result.name}: added ${plural(result.added, 'entry', 'entries')}\n`);
    return 0;
  } finally {
    await store.close();
  }
}

const SEED_QUESTION = 'Seed (64 hexadecimal characters; typing is hidden on a terminal): ';
// SEED_REFUSAL (user 2026-11-29) and looksLikeSeed are in src/base-setup.js, shared with the client

// Rebuild a new data folder from a seed (typed at a hidden prompt) and a backup folder made by export.
async function restore(dir, args, io) {
  if (args.some((a) => a === '--seed' || a.startsWith('--seed=') || looksLikeSeed(a))) {
    io.err('Error: the seed is never taken from the command line (it would stay in your shell history). Run restore without it and type the seed when asked.\n');
    return 1;
  }
  const [backup, ...rest] = args;
  if (backup === undefined || backup.startsWith('--')) {
    io.err('Error: restore needs a backup folder, for example: restore ./backup\n');
    return 1;
  }
  try {
    parseSwitches(rest, []);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  // Check the backup folder before asking for the seed. Only files ending in.angx are used.
  if (!existsSync(backup)) {
    io.err(`Error: backup folder ${backup} not found.\n`);
    return 1;
  }
  if (!statSync(backup).isDirectory()) {
    io.err(`Error: ${backup} is not a folder.\n`);
    return 1;
  }
  const files = readdirSync(backup).sort().filter((n) => n.endsWith('.angx'))
    .map((n) => path.join(backup, n)).filter((f) => statSync(f).isFile());
  if (files.length === 0) {
    io.err(`Error: no .angx files found in ${backup}.\n`);
    return 1;
  }
  const typed = (await io.askSecret(SEED_QUESTION)).trim();
  if (!looksLikeSeed(typed)) {
    io.err(`Error: ${SEED_REFUSAL}\n`);
    return 1;
  }
  let store;
  try {
    store = await Store.restore(dir, Buffer.from(typed, 'hex'), files);
  } catch (e) {
    io.err(`Error: could not restore: ${e.message}\n`);
    return 1;
  }
  try {
    const st = await store.status();
    const items = await store.list();
    // W7: no bracket for an identity with no type; a damaged identity still says unknown.
    const unknownType = st.identityValid ? '' : ' (client type unknown)';
    const typed = st.clientType !== null ? ` (client type ${st.clientType})` : unknownType;
    io.out(`Restored identity ${st.identity.slice(0, 8)}${typed} with ${plural(items.length, 'node', 'nodes')}.\n`);
    for (const n of items) io.out(`${formatNodeRow(n, false)}\n`);
    // step 17.3b.1, row 5: said only when the backup held logs kept from other places and they were put back
    try {
      const kept = copyHeld(backup, dir);
      if (kept.logs + kept.bases + kept.forks > 0) io.out(`${RESTORE_NOTE_HELD}\n`);
    } catch { /* they are rebuilt at the next visit */ }
    io.out('\nNever use this seed on two devices at once.\n'
      + 'If this backup is older than your last writes, writing new entries can fork a log. Code cannot detect that.\n');
    return st.identityValid && items.every((n) => n.valid) ? 0 : 1;
  } finally {
    await store.close();
  }
}

// True when `inner` is `outer` or lies inside it. Both are resolved through symlinks when they exist.
function isInside(inner, outer) {
  const real = (p) => (existsSync(p) ? realpathSync(p) : path.resolve(p));
  const a = real(inner);
  const b = real(outer);
  return a === b || a.startsWith(b + path.sep);
}

// A worked example in a brand-new temporary folder with a throwaway seed. It never uses --data, never reuses a folder,
// never writes inside ~/angx-private, and never deletes anything.
async function demo(dir, args, io) {
  if (dir !== null) {
    io.err('Error: demo does not use --data. It always makes its own new temporary folder.\n');
    return 1;
  }
  try {
    parseSwitches(args, []);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  const base = os.tmpdir();
  if (isInside(base, path.join(os.homedir(), 'angx-private'))) {
    io.err(`Error: demo will not run: the temporary folder ${base} is inside ~/angx-private.\n`);
    return 1;
  }
  const folder = mkdtempSync(path.join(base, 'angx-demo-'));
  io.out('Demo: a throwaway identity in a new temporary folder.\n'
    + 'This seed exists only for this demo. Never use it for real data.\n\n');
  let code = 0;
  try {
    const { store } = await Store.init(folder, 'space');
    try {
      const st = await store.status();
      io.out(`init      identity ${st.identity.slice(0, 8)} (client type ${st.clientType})\n`);
      const reg = await store.register({ log: 'operational', node_type: 'water', description: 'Demo well', location: 'Demo hill', curation: 'open' });
      io.out(`register  ${reg.name} water: Demo well\n`);
      for (const message of ['Filter running', 'Flow rate normal']) {
        const sig = await store.signal(reg.name, { signal_type: 'operational', message });
        io.out(`signal    ${sig.name} entry ${sig.seq}: ${message}\n`);
      }
      // The real check, on what was just written.
      const names = ['identity', ...(await store.list()).map((n) => n.name)];
      let failed = 0;
      let first = true;
      for (const name of names) {
        const { blocks, valid } = await store.readNode(name);
        if (!valid) failed++;
        io.out(`${first ? 'verify    ' : '          '}${valid ? 'PASS' : 'FAILED'}  ${name}  (${plural(blocks.length, 'entry', 'entries')})\n`);
        first = false;
      }
      io.out(failed === 0
        ? `          Result: PASS (${plural(names.length, 'log', 'logs')})\n`
        : `          Result: FAILED (${failed} of ${plural(names.length, 'log', 'logs')} failed)\n`);
      if (failed > 0) code = 1;
    } finally {
      await store.close();
    }
  } catch (e) {
    io.err(`Error: demo failed: ${e.message}\n`);
    code = 1;
  }
  io.out(`\nDemo folder: ${folder}\n`
    + `Try: angx --data ${folder} nodes\n`
    + `     angx --data ${folder} show op/0\n`
    + `     angx --data ${folder} verify\n`);
  return code;
}

// ---- sync (step 8.13): the one command that stays running ----
// It holds the data folder open until Ctrl+C or SIGTERM. It writes no entry. Nothing starts until every argument has
// been checked, so a refusal leaves the replicated list as it was.
// A36 (approved 2026-11-09) and N5 (approved 2026-11-09): a replicated log over the limit.
const SYNC_TOO_LARGE = 'That log is too large to replicate here. Nothing was replicated.';
const SYNC_TOO_LARGE_KEY = 'Log key:';
const SYNC_NO_BOOTSTRAP = 'Nothing started. Sync needs at least one --bootstrap host:port.';
const SYNC_BAD_BOOTSTRAP = 'Nothing started. A bootstrap address looks like host:port.';
// (c): printed when any bootstrap host is not 127.0.0.1, before sync starts or a library is read, and after the
// note of `library on`.
const ADDRESS_WARNING = "Sync shows this machine's internet address to every machine it contacts.";

// "host:port": a host with no spaces, a port from 1 to 65535.
function isBootstrapAddress(text) {
  const i = text.lastIndexOf(':');
  if (i < 1) return false;
  const host = text.slice(0, i);
  const port = text.slice(i + 1);
  return !/\s/.test(host) && /^[0-9]+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
}

// --bootstrap and --replicate may each be given any number of times.
function parseSyncArgs(args) {
  const bootstrap = [];
  const replicate = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) throw new Error('Unexpected argument.');
    if (a !== '--bootstrap' && a !== '--replicate') throw new Error(`Unknown option: ${a}`);
    if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error(`${a} needs a value`);
    (a === '--bootstrap' ? bootstrap : replicate).push(args[++i]);
  }
  return { bootstrap, replicate };
}

async function sync(dir, args, io) {
  let parsed;
  try {
    parsed = parseSyncArgs(args);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  const bootstrap = [...new Set(parsed.bootstrap)];
  if (bootstrap.length === 0) {
    io.err(`${SYNC_NO_BOOTSTRAP}\n`);
    return 1;
  }
  if (!bootstrap.every(isBootstrapAddress)) {
    io.err(`${SYNC_BAD_BOOTSTRAP}\n`);
    return 1;
  }
  if (!parsed.replicate.every(isLogKey)) {
    io.err(`${REPLICATE_BAD_KEY}\n`);
    return 1;
  }
  const store = await openStore(dir, io);
  if (store === null) return 1;
  let closed = false;
  try {
    // Save the keys. If the store refuses one (it is one of the user's own logs), the list goes back to what it was.
    const before = await store.replicated();
    try {
      for (const key of parsed.replicate) await store.addReplicated(key);
    } catch (e) {
      if (e.message !== REPLICATE_OWN_KEY && e.message !== REPLICATE_BAD_KEY) throw e;
      if ((await store.replicated()).length !== before.length) writeReplicated(dir, before);
      io.err(`${e.message}\n`);
      return 1;
    }

    let requestStop;
    const stopRequested = new Promise((resolve) => { requestStop = resolve; });
    process.once('SIGINT', requestStop);
    process.once('SIGTERM', requestStop);
    let running = null;
    // with nothing to share and nothing to copy no swarm is made, and nothing else keeps the process open.
    const keepOpen = setInterval(() => {}, 60000);
    try {
      // the network libraries load only for this command
      const { startSync, needsAddressWarning } = await import('./sync.js');
      if (needsAddressWarning(bootstrap)) io.out(`${ADDRESS_WARNING}\n`);
      // one line when a replicated log's copy is complete. A copy finished in an earlier run is reported at once,
      // so such a line is held back until the start line has been printed.
      const say = ({ complete, total }) => io.out(`Copy complete (${complete} of ${total} logs).\n`);
      const early = [];
      const earlyLarge = [];
      let started = false;
      const sayLarge = ({ key }) => io.out(`${SYNC_TOO_LARGE}\n${SYNC_TOO_LARGE_KEY} ${key}\n`);
      // io.syncOptions.nodeLimits is for tests (a lower limit, as the injected clock of `base room`). bin/angx.js builds
      // io without it and no argument sets it, so a run from the command line uses 10000 entries and 64 MiB.
      // W9 to W11 and W13: what happened to a cited design, held back until the start line is printed.
      const earlyDesign = [];
      const sayDesign = ({ id, status }) => {
        const line = DESIGN_LINES.get(status);
        if (line !== undefined) io.out(`${line(id)}\n`);
      };
      // step 17.3b.1, row 3: one line for each hall of the places that was refreshed, held back until the start line is
      // printed. The name comes from a log of someone else, so it is cleaned.
      const earlyHalls = [];
      const sayHall = ({ name }) => io.out(`The hall of ${plain(name)} is refreshed.\n`);
      // designLimits and designTimeoutMs are for tests only, as nodeLimits is.
      running = await startSync(store, {
        // `io.syncOptions.refresh` holds shorter waits for tests, as nodeLimits does
        refresh: { ...io.syncOptions?.refresh, onHall: (found) => (started ? sayHall(found) : earlyHalls.push(found)) },
        nodeLimits: io.syncOptions?.nodeLimits,
        designLimits: io.syncOptions?.designLimits,
        designTimeoutMs: io.syncOptions?.designTimeoutMs,
        bootstrap,
        onComplete: (counts) => (started ? say(counts) : early.push(counts)),
        onTooLarge: (found) => (started ? sayLarge(found) : earlyLarge.push(found)),
        onDesign: (found) => (started ? sayDesign(found) : earlyDesign.push(found)),
      });
      const shared = (await store.servedLogs()).length;
      const sharedDesigns = (await store.servedDesigns()).length;
      const replicating = (await store.replicated()).length;
      const logsText = plural(shared, 'log', 'logs');
      const designsText = plural(sharedDesigns, 'design', 'designs');
      io.out(`Sync is running. Sharing ${logsText} and ${designsText}, `
        + `replicating ${replicating}. Press Ctrl+C to stop.\n`); // W8
      started = true;
      early.forEach(say);
      earlyLarge.forEach(sayLarge);
      earlyDesign.forEach(sayDesign);
      earlyHalls.forEach(sayHall);
      await stopRequested;
    } finally {
      clearInterval(keepOpen);
      process.off('SIGINT', requestStop);
      process.off('SIGTERM', requestStop);
      await running?.stop();
    }
    await store.close();
    closed = true;
    io.out('Sync stopped.\n');
    return 0;
  } finally {
    if (!closed) await store.close();
  }
}

// ---- the fetch command (step 10.4b, (i)): one attached file, taken on request ----
// `fetch <node id> <seq> --to <file> --bootstrap host:port` reads the signal from the copy of that node's log in this
// data folder (copied by `sync --replicate`), checks the link, and gets the file over the bootstrap network. It saves
// the file only when its hash matches, and never over a file that is already there. Sentences: (k).
const FETCH_USAGE = 'fetch needs a node id, a signal number, --to <file> and --bootstrap host:port, '
  + 'for example: fetch <node id> 3 --to ./file --bootstrap 127.0.0.1:49737';
const FETCH_NO_BOOTSTRAP = 'Nothing started. Fetching a file needs at least one --bootstrap host:port.';
// the existing sentence for a node id, repeated here because this file may not take it from the key code
const NOT_A_NODE_ID = 'not a valid node id: it must be exactly 64 lowercase hex characters';
const FETCH_BAD_SEQ = 'The signal number must be a whole number, for example 3.';
const FETCH_EXISTS = 'That file already exists, so nothing was fetched. Choose a file name that is not in use.';
// W9, W10, W11 and W13, by the status sync reports.
const DESIGN_LINES = new Map([
  ['kept', (id) => `Design kept: ${id}`],
  ['left-out', (id) => `Design left out: ${id}. It did not pass its checks.`],
  ['timeout', (id) => `Design not arrived yet: ${id}. It will be tried again.`],
  ['updated', (id) => `Design updated: ${id}`],
]);
const FETCH_NO_LOG = "This folder holds no copy of that node's log. Copy it first with sync --replicate.";
const FETCH_NO_FILE = 'That signal does not exist or has no attached file.';
const FETCH_NOT_WRITTEN = 'The file could not be written there. Choose another file name.';

function parseFetchArgs(args) {
  const bootstrap = [];
  let to = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a !== '--to' && a !== '--bootstrap') throw new Error(FETCH_USAGE);
    if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error(FETCH_USAGE);
    if (a === '--bootstrap') bootstrap.push(args[++i]);
    else if (to === null) to = args[++i];
    else throw new Error(FETCH_USAGE);
  }
  return { bootstrap, to };
}

async function fetchCommand(dir, args, io) {
  const [nodeId, seqText, ...rest] = args;
  if (nodeId === undefined || seqText === undefined || nodeId.startsWith('--') || seqText.startsWith('--')) {
    io.err(`Error: ${FETCH_USAGE}\n`);
    return 1;
  }
  let parsed;
  try {
    parsed = parseFetchArgs(rest);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  if (!/^[0-9a-f]{64}$/.test(nodeId)) {
    io.err(`Error: ${NOT_A_NODE_ID}\n`);
    return 1;
  }
  if (!/^(0|[1-9][0-9]*)$/.test(seqText) || !Number.isSafeInteger(Number(seqText))) {
    io.err(`Error: ${FETCH_BAD_SEQ}\n`);
    return 1;
  }
  if (parsed.to === null) {
    io.err(`Error: ${FETCH_USAGE}\n`);
    return 1;
  }
  const bootstrap = [...new Set(parsed.bootstrap)];
  if (bootstrap.length === 0) {
    io.err(`${FETCH_NO_BOOTSTRAP}\n`);
    return 1;
  }
  if (!bootstrap.every(isBootstrapAddress)) {
    io.err(`${SYNC_BAD_BOOTSTRAP}\n`);
    return 1;
  }
  if (existsSync(parsed.to)) {
    io.err(`Error: ${FETCH_EXISTS}\n`);
    return 1;
  }
  const store = await openStore(dir, io);
  if (store === null) return 1;
  let body;
  try {
    const copy = await store.readReceivedByNodeId(nodeId).catch(() => ({ ok: false }));
    if (!copy.ok) {
      io.err(`Error: ${FETCH_NO_LOG}\n`);
      return 1;
    }
    body = copy.blocks[Number(seqText)]?.body;
  } finally {
    await store.close();
  }
  const link = checkAttachmentLink(body);
  if (!link.ok) {
    const sentence = { 'no-attachment': FETCH_NO_FILE, 'no-fingerprint': S9, 'bad-link': S10 }[link.reason];
    io.err(`Error: ${sentence}\n`);
    return 1;
  }
  const { needsAddressWarning } = await import('./sync.js'); // the network libraries load only for this command
  if (needsAddressWarning(bootstrap)) io.out(`${ADDRESS_WARNING}\n`);
  // io.fetchAttachment is the tests' stand-in for the network fetch; the program never sets it.
  const fetchFile = io.fetchAttachment ?? (await import('./attachment-fetch.js')).fetchAttachment;
  const result = await fetchFile({
    dataDir: dir, key: link.key, hash: link.hash, version: link.version, bootstrap,
    timeoutMs: io.attachmentFetchTimeoutMs,
  });
  if (result.status !== 'ok') {
    const sentence = { mismatch: S6, 'too-big': S8, unreachable: S7 }[result.status] ?? S7;
    io.err(`Error: ${sentence}\n`);
    return 1;
  }
  try {
    writeFileSync(parsed.to, result.bytes, { flag: 'wx' }); // never over a file that is there
  } catch (e) {
    io.err(`Error: ${e.code === 'EEXIST' ? FETCH_EXISTS : FETCH_NOT_WRITTEN}\n`);
    return 1;
  }
  io.out(`${S5}\n`);
  return 0;
}

// ---- library (step 9.9): the state, the switch, and which nodes are in it ----
// The key is not given out before step 9.10 (nothing serves the library yet). Every change is one question, answered
// yes or no, and is refused with one sentence while another angx program holds the data folder ((i)).
// The user's sentence of 2026-11-29, the same as the client's Library tab.
const WHAT_IT_IS = 'Your library is a list of your own nodes and of nodes you replicate and chose to add. '
  + 'While it is on, anyone with its key can read the list and see that your own nodes belong to the same steward.';
const KEY_OFF = 'No key can be given out because the library is off. Switch it on first.';
const LIBRARY_ON_QUESTION = 'Switch the library on? Anyone with its key will be able to read the list of nodes in it. '
  + 'Type yes or no: ';
const LIBRARY_OFF_QUESTION = 'Switch the library off? It will no longer be served from this machine, but copies '
  + 'already taken stay. Type yes or no: ';
const LIBRARY_ON_NOTE = 'The library is on. It is served from this machine while angx sync is running.';
const LIBRARY_OFF_NOTE = 'The library is off. It is no longer served from this machine, but copies already taken stay.';
const ADD_QUESTION = 'Add this node to your library? It is listed only while the library is on. Type yes or no: ';
const REMOVE_QUESTION = 'Remove this node from your library? It will no longer be listed, but copies already taken '
  + 'stay. Type yes or no: ';
const REMOVED = 'This node has been removed from your library. It is no longer listed, but copies already taken stay.';
const LIBRARY_WORDS = 'use key, on, off, add, remove or read';
const REPLICATED_NOTE = 'Only you see this list. A node shows publicly only when you add it to your library.';

// Text that came from a peer, or from a log, is shown without control characters: `plain` of src/query.js, the one rule
// (step 16.8b, part 6 a fix).

function libraryState(view, full) {
  const lines = [];
  if (view.problem !== null) {
    lines.push(LIBRARY_DAMAGED_SHOWN);
  } else {
    lines.push(view.on ? 'The library is on.' : 'The library is off.', WHAT_IT_IS, '', 'In your library');
    if (view.nodes.length === 0) lines.push('There are currently no nodes in your library.');
    for (const n of view.nodes) {
      const id = full ? n.nodeId : n.nodeId.slice(0, 8);
      lines.push(`${n.name.padEnd(6)}  ${id}  ${(n.nodeType ?? '?').padEnd(13)}  ${plain(n.description ?? '')}`);
    }
  }
  lines.push('', 'Replicated nodes',
    REPLICATED_NOTE); // L6: the client's own sentence
  if (view.replicated.length === 0) lines.push('You are currently not replicating any nodes.');
  for (const r of view.replicated) {
    const shown = r.description === null ? 'no copy yet' : plain(r.description);
    lines.push(`${full ? r.key : r.key.slice(0, 8)}  ${shown}`);
  }
  return `${lines.join('\n')}\n`;
}

// Opens the data folder for a change. A folder held by another angx program gets the library sentence, not the
// general one.
async function openForLibraryChange(dir, io) {
  try {
    return await openStore(dir, io);
  } catch (e) {
    if (!isFolderHeld(e)) throw e;
    io.err(`${LIBRARY_BUSY}\n`);
    return null;
  }
}

// One change: the settings must be readable, the question is asked, and only a yes changes anything.
async function askAndChange(store, io, question, change, note) {
  if ((await store.libraryView()).problem !== null) {
    io.err(`${LIBRARY_DAMAGED_SHOWN} ${NOTHING_CHANGED}\n`);
    return 1;
  }
  const yes = await askYesNo(io, question);
  if (yes === null) {
    io.err(`${NOTHING_CHANGED}\n`);
    return 1;
  }
  if (!yes) {
    io.out(`${NOTHING_CHANGED}\n`);
    return 0;
  }
  try {
    await change();
  } catch (e) {
    if (e.code !== 'LIBRARY_DAMAGED') throw e;
    io.err(`${LIBRARY_DAMAGED_SHOWN} ${NOTHING_CHANGED}\n`);
    return 1;
  }
  io.out(`${await note()}\n`);
  return 0;
}

// ---- library read (step 9.10, (g), (h)): another steward's library, by its key ----
const READ_NO_BOOTSTRAP = 'Nothing started. Reading a library needs at least one --bootstrap host:port.';
const READ_HEADING = 'Nodes in this library:';
const READ_EMPTY = 'There are currently no nodes in this library.';
const READ_PROBLEMS = {
  'too-large': 'This library is too large, so it was not downloaded.',
  unreadable: 'This library could not be read, so nothing from it is shown.',
  'not-available': 'Nobody served this library just now. It may be switched off, or its owner may not be online. '
    + 'Nothing is shown.',
  incomplete: 'The download of this library did not finish in time, so nothing from it is shown. '
    + 'You can try again.',
  'no-lines-checkable': 'This library has no lines that could be checked.',
};

// The key comes first, then --bootstrap host:port any number of times.
function parseReadArgs(args) {
  const bootstrap = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) throw new Error(`Unexpected argument: ${a}`);
    if (a !== '--bootstrap') throw new Error(`Unknown option: ${a}`);
    if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error(`${a} needs a value`);
    bootstrap.push(args[++i]);
  }
  return bootstrap;
}

async function libraryRead(dir, args, io) {
  const [key, ...rest] = args;
  if (key === undefined || key.startsWith('--')) {
    io.err('Error: read needs a library key, for example: library read <64 hex>\n');
    return 1;
  }
  if (!/^[0-9a-f]{64}$/.test(key)) {
    io.err(`Error: ${BAD_KEY}\n`);
    return 1;
  }
  let listed;
  try {
    listed = parseReadArgs(rest);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  const bootstrap = [...new Set(listed)];
  if (bootstrap.length === 0) {
    io.err(`${READ_NO_BOOTSTRAP}\n`);
    return 1;
  }
  if (!bootstrap.every(isBootstrapAddress)) {
    io.err(`${SYNC_BAD_BOOTSTRAP}\n`);
    return 1;
  }
  if (!existsSync(path.join(dir, 'seed'))) {
    io.err(`Error: no identity found in ${dir}. Run init first.\n`);
    return 1;
  }
  const { needsAddressWarning } = await import('./sync.js'); // the network libraries load only for this command
  if (needsAddressWarning(bootstrap)) io.out(`${ADDRESS_WARNING}\n`);
  // io.readLibrary is the tests' stand-in for the network read; the program never sets it.
  const read = io.readLibrary ?? (await import('./library-read.js')).readLibraryByKey;
  const timeoutMs = io.libraryReadTimeoutMs;
  // Ctrl+C or a kill ends the read the way every other ending does, with the run folder removed (review 9.12, L2).
  let requestStop;
  const stopRequested = new Promise((resolve) => { requestStop = resolve; });
  process.once('SIGINT', requestStop);
  process.once('SIGTERM', requestStop);
  let answer;
  try {
    answer = await read({ dataDir: dir, keyHex: key, bootstrap, timeoutMs, stop: stopRequested });
  } finally {
    process.off('SIGINT', requestStop);
    process.off('SIGTERM', requestStop);
  }
  const { lines, skipped, problem } = answer;
  if (problem === 'stopped') return 130;
  if (problem === 'empty') {
    io.out(`${READ_EMPTY}\n`);
    return 0;
  }
  if (problem !== null) {
    io.err(`${READ_PROBLEMS[problem] ?? READ_PROBLEMS.unreadable}\n`);
    return 1;
  }
  if (lines.length === 0) {
    io.out(`${READ_EMPTY}\n`);
    return 0;
  }
  // step 17.3b.3 (user decision 3 A): a node the library only replicates is marked, never shown as
  // its steward's own
  const nodeLines = lines.map((l) => `${plain(l.nodeId)}${l.replicates === true ? '  replicates' : ''}`);
  io.out(`${READ_HEADING}\n${nodeLines.join('\n')}\n`);
  if (skipped === 1) io.out('1 line of this library was skipped because its claim did not check.\n');
  else if (skipped > 1) io.out(`${skipped} lines of this library were skipped because their claims did not check.\n`);
  return 0;
}

async function library(dir, args, io) {
  const [word, ...rest] = args;
  if (word === undefined || word.startsWith('--')) {
    let switches;
    try {
      switches = parseSwitches(args, ['--full']);
    } catch (e) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    const store = await openStore(dir, io);
    if (store === null) return 1;
    try {
      io.out(libraryState(await store.libraryView(), switches.has('--full')));
      return 0;
    } finally {
      await store.close();
    }
  }
  if (word === 'key') {
    if (rest.length > 0) {
      io.err(`Error: Unexpected argument: ${rest[0]}\n`);
      return 1;
    }
    const store = await openStore(dir, io);
    if (store === null) return 1;
    try {
      const view = await store.libraryView();
      io.out(`${view.problem === null && view.on ? view.key : KEY_OFF}\n`);
      return 0;
    } finally {
      await store.close();
    }
  }
  if (word === 'read') return await libraryRead(dir, rest, io);
  if (word === 'on' || word === 'off') {
    if (rest.length > 0) {
      io.err(`Error: Unexpected argument: ${rest[0]}\n`);
      return 1;
    }
    const store = await openForLibraryChange(dir, io);
    if (store === null) return 1;
    try {
      const on = word === 'on';
      return await askAndChange(store, io, on ? LIBRARY_ON_QUESTION : LIBRARY_OFF_QUESTION,
        () => store.setLibraryOn(on), () => (on ? `${LIBRARY_ON_NOTE}\n${ADDRESS_WARNING}` : LIBRARY_OFF_NOTE));
    } finally {
      await store.close();
    }
  }
  if (word === 'add' || word === 'remove') {
    const name = rest[0];
    if (name === undefined || name.startsWith('--')) {
      io.err(`Error: ${word} needs a node name, for example: library ${word} op/0\n`);
      return 1;
    }
    if (rest.length > 1) {
      io.err(`Error: Unexpected argument: ${rest[1]}\n`);
      return 1;
    }
    const store = await openForLibraryChange(dir, io);
    if (store === null) return 1;
    try {
      if (!(await store.list()).some((n) => n.name === name)) {
        io.err('Error: node: is not registered\n');
        return 1;
      }
      if (word === 'add') {
        return await askAndChange(store, io, ADD_QUESTION, () => store.setLibraryNode(name, true),
          () => (readLibrarySettings(dir).on ? ADDED_ON : ADDED_OFF));
      }
      return await askAndChange(store, io, REMOVE_QUESTION, () => store.setLibraryNode(name, false), () => REMOVED);
    } finally {
      await store.close();
    }
  }
  io.err(`Error: unknown library command; ${LIBRARY_WORDS}\n`);
  return 1;
}

// ---- base (step 13.4): a base is made and restored from the command line ----

// What clears the screen and its scroll history: ESC [ 2 J erases the display, ESC [ 3 J erases the scroll-back
// where the terminal supports it, ESC [ H moves the cursor home. bin/angx.js writes it to a terminal.
export const CLEAR_SCREEN_AND_HISTORY = '\u001b[2J\u001b[3J\u001b[H';

// The sentences of (lines 7 to 17) and the user's answers of 2026-11-06 (N1, N2, N4, N6 to N8, N10, and the
// not-a-terminal sentence). The CLI adds "Error: " to a refusal.
// BASE_SEED_LINES, BASE_PUBLIC_WARNING, BASE_PROMPTS, BASE_CHECK_HEADER, BASE_RETYPE_WRONG, BASE_READY, BASE_RESTORED,
// BASE_FORM_KEYS, BASE_REQUIRED_SENTENCE and baseTooLong are in src/base-setup.js, shared with the client
// (step 17.4.4).
const BASE_ENTER = 'Press Enter when both copies are written.';
// One prompt (user, 2026-11-06; replaces and N4 as the CLI prompt).
const BASE_RETYPE_PROMPT = 'Type the whole seed from the copy that goes into the envelope, '
  + 'or type show to see it again.';
// New, approved by the user on 2026-11-06 (a fix): one line under the header, before the hidden prompt.
const BASE_NOTHING_SHOWS = 'Nothing shows while you type.';
const BASE_NO_SEED_TYPED = 'No seed was typed. Nothing was written.';
const BASE_NOT_A_TERMINAL = 'This output is not a terminal, so the seed could end up saved in a file. '
  + 'Run base init in a terminal.';
// The two end sentences stay written here too (the guides check the sentences they quote against this file); the client
// has them from src/base-setup.js, and test/step-17-4-base-screens.test.js compares the two copies.
const BASE_READY = 'The base is ready.';
const BASE_RESTORED = 'The base is restored. Its room is empty: stewards leave their copies again.';
const BASE_NEEDS = 'base needs init, restore or room.';

// The seed as it shows on screen: one string of 64 characters, as `init` shows the steward seed (step 16.7, a fix,
// user 2026-11-23; had eight groups of eight). The retype still accepts the groups (seedsMatch).
function seedGrid(seedHex) {
  return `${seedHex}\n`;
}

async function showBaseSeed(io, seedHex) {
  io.out(`\n${BASE_SEED_LINES[0]}\n\n${BASE_SEED_LINES[1]}\n\n${seedGrid(seedHex)}\n`);
  io.out(`${BASE_SEED_LINES.slice(2).join('\n')}\n\n`);
  await io.ask(`${BASE_ENTER} `);
  io.clearScreen();
}

async function baseInit(dir, io) {
  // The seed would stay on screen and in the scroll history, and could be saved in a file, unless this is a terminal.
  if (io.isTerminal !== true) {
    io.err(`Error: ${BASE_NOT_A_TERMINAL}\n`);
    return 1;
  }
  try {
    Base.checkFolder(dir);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  // The end of input (Ctrl+D, a closed input): asking again would loop for ever. An io that cannot say is
  // treated as ended.
  const inputEnded = () => typeof io.inputEnded !== 'function' || io.inputEnded() === true;
  // The network part of the notice comes before the base is made (step 17.4d); no pause.
  io.out(`${NOTICE_TITLE}\n${BASE_NETWORK_LINES.join('\n')}\n\n`);
  io.out(`${BASE_PUBLIC_WARNING}\n\n`);
  const form = {};
  for (const key of BASE_FORM_KEYS) {
    for (;;) {
      const answer = (await io.ask(BASE_PROMPTS[key])).trim();
      if (answer === '') {
        if (BASE_REQUIRED_SENTENCE[key] === undefined) break; // an optional answer left out
        if (inputEnded()) {
          io.err(`Error: ${BASE_REQUIRED_SENTENCE[key]}\n`);
          return 1;
        }
        io.err(`${BASE_REQUIRED_SENTENCE[key]}\n`);
        continue;
      }
      const checked = checkBaseField(key, answer);
      if (checked.ok) {
        form[key] = answer;
        break;
      }
      io.err(`${checked.rule === 'too-long' ? baseTooLong(checked.max) : checked.message}\n`);
    }
  }
  try {
    Base.checkForm(form);
  } catch (e) {
    if (e instanceof SchemaError) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    throw e;
  }
  // The seed is made here, shown once and typed back before anything is written (E4). No input supplies it.
  const seed = Base.newSeed();
  const seedHex = seed.toString('hex');
  await showBaseSeed(io, seedHex);
  let afterWrong = false;
  for (;;) {
    // After a wrong try a blank line comes between the wrong-seed sentence and the header again (a fix).
    io.out(`${afterWrong ? '\n' : ''}${BASE_CHECK_HEADER}\n\n${BASE_NOTHING_SHOWS}\n`);
    afterWrong = false;
    // An empty line just asks again. Only the end of input ends the setup.
    let typed = '';
    do {
      typed = (await io.askSecret(`${BASE_RETYPE_PROMPT} `)).trim();
    } while (typed === '' && !inputEnded());
    if (typed === '') {
      io.err(`Error: ${BASE_NO_SEED_TYPED}\n`);
      return 1;
    }
    if (typed.toLowerCase() === 'show') {
      await showBaseSeed(io, seedHex);
      continue;
    }
    if (seedsMatch(seedHex, typed)) break;
    io.err(`${BASE_RETYPE_WRONG}\n`);
    afterWrong = true;
  }
  const { base } = await Base.init(dir, form, { seed });
  try {
    io.out(`${BASE_READY}\nBase ID: ${base.baseId}\n`);
  } finally {
    await base.close();
  }
  return 0;
}

async function baseRestore(dir, args, io) {
  const [backup, ...rest] = args;
  if (args.some((a) => a === '--seed' || a.startsWith('--seed=') || looksLikeSeed(a))) {
    io.err('Error: the seed is never taken from the command line (it would stay in your shell history). '
      + 'Run restore without it and type the seed when asked.\n');
    return 1;
  }
  if (backup === undefined || backup.startsWith('--') || rest.length > 0) {
    io.err(`Error: ${BASE_NEEDS}\n`);
    return 1;
  }
  if (!existsSync(backup)) {
    io.err(`Error: backup folder ${backup} not found.\n`);
    return 1;
  }
  if (!statSync(backup).isDirectory()) {
    io.err(`Error: ${backup} is not a folder.\n`);
    return 1;
  }
  const files = readdirSync(backup).sort().filter((n) => n.endsWith('.angx'))
    .map((n) => path.join(backup, n)).filter((f) => statSync(f).isFile());
  if (files.length === 0) {
    io.err(`Error: ${LOGS_NOT_HERE}\n`);
    return 1;
  }
  const typed = (await io.askSecret(SEED_QUESTION)).trim();
  if (!looksLikeSeed(typed)) {
    io.err(`Error: ${SEED_REFUSAL}\n`);
    return 1;
  }
  let base;
  try {
    base = await Base.restore(dir, Buffer.from(typed, 'hex'), files);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  try {
    io.out(`${BASE_RESTORED}\nBase ID: ${base.baseId}\n`);
  } finally {
    await base.close();
  }
  return 0;
}

// `base init` and `base restore <folder>`. The word after base decides; anything else says what base needs.
async function baseCommand(dir, args, io) {
  const [sub, ...rest] = args;
  if (sub === 'init' && rest.length === 0) return baseInit(dir, io);
  if (sub === 'restore') return baseRestore(dir, rest, io);
  if (sub === 'room') return baseRoom(dir, rest, io);
  if (sub === 'hall') return baseHall(dir, rest, io);
  if (sub === 'retire') return baseRetire(dir, rest, io);
  io.err(`Error: ${BASE_NEEDS}\n`);
  return 1;
}


// ---- the room and the check-in (step 14A.2, A1 to A15, A37; to 35) ----
export const ROOM_OPEN = 'The room is open. Type close and press Enter to close it.'; // W12, replaces A2
const ROOM_CLOSED = 'The room is closed.';
const PORT_BAD = 'The port must be a whole number from 1 to 65535, for example 4000.';
const PORT_BUSY = 'That port is already in use. Pick another, or leave --port out.';
// C1 and C2 (17.4f, user 2026-11-30): the two refusals of `base room --address`; C2 ends with the list.
const ROOM_ADDRESS_BAD = 'The address must be a private address of this device, for example 192.168.4.1.';
const ROOM_ADDRESS_NOT_HERE = 'This device has no such address. Its private addresses are:';
const CHECKIN_USAGE = "checkin needs your node and the base's address, "
  + 'for example: checkin op/1 --address 127.0.0.1:4000';
// Row 2 of the 17.4 decision message (user 2026-11-29): replaces "must be 127.0.0.1 and a port".
const ADDRESS_BAD = "The base's address must be a private address and a port, "
  + 'for example 192.168.4.1:4000 or 127.0.0.1:4000.';
const CHECKIN_HEADER = 'CHECK IN';
const CHECKIN_JOIN = "Join the base's own Wi-Fi network. Then type the code shown on the base's screen.";
const CODE_PROMPT = 'Code: ';
const CHECKED_IN = ['You are checked in. You stay checked in while you are connected to this base.',
  'The base gave you a slip. Nothing about you stays here unless you leave a copy.']; // F9
const RECEIPT_NOTICE = 'While you are checked in, others here can get a receipt that shows they met your node. '
  + 'If they post a "real", that meeting is public.';
// W1 and W2 replace; line 32 is unchanged.
// L4 (user 2026-11-30): one line replaces the four copy lines of B1 and S7; what a copy carries
// and who sees it now stands in the notice (N9, N10).
const COPY_LINES = ["A copy of this node's log and every witness log you hold about it stays in this base's room, "
  + 'where others who left a copy can read it.'];
const COPY_QUESTION = "Leave a copy of this node's log in this base's room? Type yes or no: ";
const NO_COPY = 'No copy was left.';
const END_CHECKIN = 'Press Enter to end the check-in.';
const COPY_LEFT = 'The copy is in the room. This base is now a place of yours.';
// F26: the same node at a base that is already in its copies list (node and base together)
const COPY_LEFT_AGAIN = 'The copy is in the room.';
// the sentence for a copy just left, chosen BEFORE the copy is recorded (a copies file that cannot be read counts as a
// first visit; the recording step says why it cannot be read)
function copyLeftSentence(dir, baseId, node) {
  try {
    return readCopies(dir).some((c) => c.base_id === baseId && c.node === node) ? COPY_LEFT_AGAIN : COPY_LEFT;
  } catch {
    return COPY_LEFT;
  }
}
const NOT_CHECKED_IN = 'You are no longer checked in.';
const NO_SLIPS = 'You hold no slips. You get one each time you check in.'; // W7, replaces A15

const portOf = (text) => {
  const ok = /^[0-9]{1,5}$/.test(text) && Number(text) >= 1 && Number(text) <= 65535;
  return ok ? Number(text) : null;
};
const groupCode = (code) => `${code.slice(0, 3)} ${code.slice(3)}`;

// `base room [--port <number>] [--address <private address>]`: the room on 127.0.0.1, or on the private address given,
// the address and the code on screen, `close` closes it.
async function baseRoom(dir, args, io) {
  let port = 0;
  // `--port <n>` opens the room; `--max-size <MB>` and/or `--max-copies <n>` set the two limits and open nothing
  // `--sync on|off` and `--bootstrap host:port` (any number) are about going online (S4)
  const given = { bootstrap: [] };
  for (let i = 0; i < args.length; i += 2) {
    const key = {
      '--port': 'port', '--max-size': 'size', '--max-copies': 'copies', '--sync': 'sync', '--bootstrap': 'bootstrap',
      '--address': 'address',
    }[args[i]];
    if (key === undefined || i + 1 >= args.length || (args[i + 1].startsWith('--') && args[i + 1] !== '')
      || (key !== 'bootstrap' && key in given) || (key === 'sync' && !['on', 'off'].includes(args[i + 1]))) {
      io.err(`Error: ${BASE_NEEDS}\n`);
      return 1;
    }
    if (key === 'bootstrap') given.bootstrap.push(args[i + 1]);
    else given[key] = args[i + 1];
  }
  if ('size' in given || 'copies' in given) {
    if ('port' in given || 'sync' in given || 'address' in given || given.bootstrap.length > 0) {
      io.err(`Error: ${BASE_NEEDS}\n`);
      return 1;
    }
    return baseLimits(dir, given, io);
  }
  // Step 17.4f: `--address <private address>` picks the address the room listens on, one of this device's own
  // private addresses (127.0.0.1 included), as the client does. No option: 127.0.0.1. Checked before anything is
  // opened.
  let host;
  if ('address' in given) {
    if (!isPrivateHost(given.address)) {
      io.err(`Error: ${ROOM_ADDRESS_BAD}\n`);
      return 1;
    }
    const mine = privateAddresses(io.interfaces);
    if (!mine.includes(given.address)) {
      io.err(`Error: ${ROOM_ADDRESS_NOT_HERE} ${mine.join(', ')}.\n`);
      return 1;
    }
    host = given.address;
  }
  if ('port' in given) {
    port = portOf(given.port);
    if (port === null) {
      io.err(`Error: ${PORT_BAD}\n`);
      return 1;
    }
  }
  let base;
  try {
    base = await Base.open(dir);
  } catch (e) {
    if (e.code === 'ESTEWARDFOLDER' || e.code === 'EUNFINISHED') {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    if (e.code === 'ENOBASE') {
      io.err(`Error: ${BASE_NEEDS}\n`);
      return 1;
    }
    throw e;
  }
  // Going online (S4): asked once, kept in the base's settings; the room's own module never touches the
  // swarm, this program starts the replicator and the serving swarm beside it.
  const wish = await decideOnline({ base, given, io });
  if (wish === null) {
    await base.close();
    return 1;
  }
  let room;
  try {
    room = await startRoomKeepingPort(base, {
      ...('port' in given ? { port } : {}), ...(host === undefined ? {} : { host }),
      ...(typeof io.now === 'function' ? { now: io.now } : {}),
    });
  } catch (e) {
    await base.close();
    if (e.code === 'EADDRINUSE') {
      io.err(`Error: ${PORT_BUSY}\n`);
      return 1;
    }
    throw e;
  }
  let online = null;
  if (wish.online) {
    try {
      online = await startOnline(base, room, wish.bootstrap);
    } catch (e) {
      await room.close();
      await base.close();
      throw e;
    }
  }
  const terminal = io.isTerminal === true;
  // Step 17.4.3 ((3)): "Code: 123 456, changes in 42 s", the approved row 1; the sentence "This code changes
  // every minute." is not printed where this line shows the time left.
  const codeLine = () => `Code: ${groupCode(room.code())}, changes in ${room.codeTimeLeft()} s`;
  let shown = room.code();
  let shownLine = codeLine();
  io.out(`${ROOM_SEES}\nAddress: ${room.address().host}:${room.address().port}\n${ROOM_OPEN}\n`
    + `${online === null ? '' : `${ONLINE_NOTE}\n`}${shownLine}${terminal ? '' : '\n'}`);
  // The line is looked at often. On a terminal it is rewritten in place every time the seconds change; piped, a new
  // line is written only when the code itself changes. The room's own screen also says when the room is full and when
  // its hall could not be updated (step 15A.2).
  const notices = roomNotices(room);
  const timer = setInterval(() => {
    for (const line of notices()) io.out(terminal ? `\n${line}\n${shownLine}` : `${line}\n`);
    const now = room.code();
    const line = codeLine();
    if (terminal) {
      if (line === shownLine) return;
      shownLine = line;
      io.out(`\r\u001b[K${line}`);
      return;
    }
    if (now === shown) return;
    shown = now;
    shownLine = line;
    io.out(`${line}\n`);
  }, typeof io.pollMs === 'number' ? io.pollMs : 1000);
  try {
    // the room closes only on the word close; any other line, a pasted line break included, is ignored. An
    // ended input closes it too, so this never loops.
    for (;;) {
      const line = await io.ask('');
      if (String(line).trim() === 'close') break;
      if (typeof io.inputEnded === 'function' && io.inputEnded()) break;
    }
  } finally {
    clearInterval(timer);
    if (online !== null) await online.stop();
    await room.close();
    await base.close();
  }
  io.out(`${terminal ? '\n' : ''}${online === null ? '' : `${ONLINE_STOPPED}\n`}${ROOM_CLOSED}\n`);
  return 0;
}

// The check-in shared by `checkin` and `witness --address` (step 14A.3): the node and the slips file are
// looked at before any socket is opened, the code is asked, the slip is kept, and A10 and A37 are shown. Resolves with
// the open connection, or with null after printing why (nothing half-done; a connection that could not keep its slip
// is closed).
// `stampFor` (step B): the fingerprint of the entry the check-in is for, when there is one; see checkIn.
// `typed` (C4, F33): an object that keeps the code the steward typed, so a second check-in at the same base in the same
// command does not ask for it again (the code is good for a minute).
async function checkInAt(store, dir, name, address, io, { stampFor, typed } = {}) {
  let keyPair;
  try {
    keyPair = store.nodeKeyPair(name);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return null;
  }
  if (!(await store.list()).some((n) => n.name === name && n.valid)) {
    io.err(`Error: ${name} is not a valid node of this folder\n`);
    return null;
  }
  // The slips file is looked at before any socket is opened: a bad file stops the command, nothing half-done.
  try {
    readSlips(dir);
  } catch (e) {
    if (e instanceof SlipsFileError) {
      io.err(`Error: ${e.message}\n`);
      return null;
    }
    throw e;
  }
  let code = typed?.code;
  if (code === undefined) {
    io.out(`${CHECKIN_HEADER}\n\n${CHECKIN_JOIN}\n\n`);
    code = (await io.ask(CODE_PROMPT)).replace(/\s+/g, '');
    if (typed !== undefined) typed.code = code;
  }
  let conn;
  try {
    conn = await checkIn({ host: address.host, port: address.port, keyPair, code, stampFor });
  } catch (e) {
    if (e instanceof RoomError) {
      io.err(`Error: ${e.message}\n`);
      return null;
    }
    throw e;
  }
  try {
    addSlip(dir, conn.slip);
  } catch (e) {
    await conn.close();
    if (e instanceof SlipsFileError) {
      io.err(`Error: ${e.message}\n`);
      return null;
    }
    throw e;
  }
  io.out(`${CHECKED_IN.join('\n')}\n${RECEIPT_NOTICE}\n`);
  return conn;
}

// `checkin <own node> --address 127.0.0.1:<port>`: checks in, keeps the slip, offers to leave a copy, and stays
// checked in until Enter or until the base ends the connection.
async function checkinCommand(dir, args, io) {
  const at = args.indexOf('--address');
  const given = at !== -1 && at + 1 < args.length && !args[at + 1].startsWith('--');
  const rest = given ? [...args.slice(0, at), ...args.slice(at + 2)] : args;
  if (!given || rest.length !== 1 || rest[0].startsWith('--')) {
    io.err(`Error: ${CHECKIN_USAGE}\n`);
    return 1;
  }
  const address = parseAddress(args[at + 1]);
  if (address === null) {
    io.err(`Error: ${ADDRESS_BAD}\n`);
    return 1;
  }
  const [name] = rest;
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    const conn = await checkInAt(store, dir, name, address, io);
    if (conn === null) return 1;
    let ended = false;
    conn.closed.then(() => { ended = true; });
    await onCheckIn({ store, dir, conn, name, io });
    await handOverJoined({ store, dir, conn, name, io });
    io.out(`\n${COPY_LINES.join('\n')}\n`);
    while (!ended) {
      if ((await askYesNo(io, COPY_QUESTION)) !== true) {
        io.out(`${NO_COPY}\n`);
        break;
      }
      const logs = await logsToLeave(store, name);
      try {
        await conn.leaveCopy(logs);
        io.out(`${copyLeftSentence(dir, conn.slip.body.base_id, name)}\n`);
        await afterCopy({ store, dir, conn, name, io });
        break;
      } catch (e) {
        if (!(e instanceof RoomError)) throw e;
        io.err(`Error: ${e.message}\n`);
      } finally {
        await logs.close();
      }
    }
    if (!ended) {
      io.out(`${END_CHECKIN}\n`);
      // step 17.3b.2: only a window gives `io.room`; it reads the room through this browser while the check-in
      // lasts and is told when it is over. A terminal has none and the command is as it was.
      if (io.room !== undefined) io.room.offer(createRoomBrowser({ store, dir, conn }));
      try {
        await Promise.race([io.ask(''), conn.closed]);
      } finally {
        if (io.room !== undefined) await io.room.withdraw();
      }
    }
    io.out(`${NOT_CHECKED_IN}\n`);
    await conn.close();
    return 0;
  } finally {
    await store.close();
  }
}

// `slips forget [--base <Base ID>]` (step 14A.6,; F1 to F7 approved 2026-11-09, F6 is NO_SLIPS): asks, and only a
// yes forgets. Only slips.json changes; a slip already inside a "not real" stays in that entry.
// S18, S19 and S20 (the user's sentences of 2026-11-21) replace F1, F2 and F3: a slip is no longer used for a
// "not real", so the questions no longer say so.
const FORGET_ALL_QUESTION = 'Forget every slip you hold? Type yes or no: ';
// W6: the first 8 characters of the Base ID name the base.
const forgetBaseQuestion = (baseId) => `Forget your slips from base ${baseId.slice(0, 8)}? Type yes or no: `;
const FORGOTTEN = 'Your slips are forgotten.';
const NOT_FORGOTTEN = 'No slip was forgotten.';
const NO_SLIP_FROM_BASE = 'You hold no slip from that base.';
const isHex64 = (text) => typeof text === 'string' && /^[0-9a-f]{64}$/.test(text);
const FORGET_USAGE = 'slips forget takes only --base <Base ID>, for example: slips forget --base <Base ID>';

async function slipsForget(dir, rest, io) {
  const given = rest.length === 2 && rest[0] === '--base' && isHex64(rest[1]) ? rest[1] : null;
  if (rest.length > 0 && given === null) {
    io.err(`Error: ${FORGET_USAGE}\n`);
    return 1;
  }
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    const held = readSlips(dir);
    if (held.length === 0) {
      io.out(`${NO_SLIPS}\n`);
      return 0;
    }
    if (given !== null && !held.some((s) => s.body.base_id === given)) {
      io.out(`${NO_SLIP_FROM_BASE}\n`);
      return 0;
    }
    const yes = await askYesNo(io, given === null ? FORGET_ALL_QUESTION : forgetBaseQuestion(given));
    if (yes !== true) {
      io.out(`${NOT_FORGOTTEN}\n`);
      return 1;
    }
    forgetSlips(dir, { baseId: given });
    io.out(`${FORGOTTEN}\n`);
    return 0;
  } catch (e) {
    if (e instanceof SlipsFileError) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    throw e;
  } finally {
    await store.close();
  }
}

// `slips`: the slips this folder holds, oldest first, one line each.
async function slipsCommand(dir, args, io) {
  if (args[0] === 'forget') return slipsForget(dir, args.slice(1), io);
  try {
    parseSwitches(args, []);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    const held = readSlips(dir);
    if (held.length === 0) {
      io.out(`${NO_SLIPS}\n`);
      return 0;
    }
    for (const { body } of held) {
      const when = `${body.ts.slice(0, 10)} ${body.ts.slice(11, 16)} UTC`;
      io.out(`${when}  Base ID: ${body.base_id}  Node ID: ${body.node_id}\n`);
    }
    return 0;
  } catch (e) {
    if (e instanceof SlipsFileError) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    throw e;
  } finally {
    await store.close();
  }
}

// ---- designs and pointers (step 14A.4; A17 to A34, (8) and (9); N1 to N4 approved 2026-11-09) ----
// Flags only, no prompts. Nothing goes into a drive (C11): there is no --drive, so it is an unknown option.
const DESIGN_NEEDS = 'design needs new, version, list, show or fetch.'; // W22 of
const DESIGN_NEW_USAGE = 'design new needs --description, --domain and --open-to-pointers (yes or no), for example: '
  + 'design new --description "Water filter plan" --domain water --open-to-pointers yes';
const DESIGN_VERSION_USAGE = 'design version needs a design name such as ds/0 and the whole set again: '
  + '--description, --domain and --open-to-pointers (yes or no).';
const DESIGN_SHOW_USAGE = 'design show needs a design name such as ds/0.';
const DESIGN_READY = 'The design is ready.';
const DESIGN_NEW_VERSION = 'The design has a new version.';
const NO_DESIGNS = 'This folder has no designs yet.';
const designNotHere = (name) => `${name} is not a design of this folder`;
const designDamaged = (name) => `${name} failed its check and cannot be shown.`;
const DESIGN_FLAGS = ['--description', '--domain', '--open-to-pointers', '--source', '--file'];
// Stand-in values for the three file fields, valid in form, used only to check the rest of a design entry before the
// file is put (as STAND_IN_ATTACHMENT does for a signal).
const STAND_IN_DESIGN_FILE = { drive: `hyper://${'0'.repeat(64)}`, drive_version: 1, file_hash: '0'.repeat(64) };

// The fields of a design entry from the flags. `null` when one of the three required flags is missing.
function designFieldsOf(opts) {
  if (opts['--description'] === undefined || opts['--domain'] === undefined
    || opts['--open-to-pointers'] === undefined) return null;
  const fields = {
    description: opts['--description'], domain: opts['--domain'], open_to_pointers: opts['--open-to-pointers'],
  };
  if (opts['--source'] !== undefined) fields.source = opts['--source'];
  return fields;
}

async function designNew(dir, args, io) {
  let opts;
  try {
    opts = parseOptions(args, DESIGN_FLAGS);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  const fields = designFieldsOf(opts);
  if (fields === null) {
    io.err(`Error: ${DESIGN_NEW_USAGE}\n`);
    return 1;
  }
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    // (OD5 A): with --file the core checks the rest of the entry first, then the file goes into the design's
    // drive, and the entry that names it is written last.
    let attached = null;
    if (opts['--file'] !== undefined) {
      try {
        await store.checkDesign(null, { ...fields, ...STAND_IN_DESIGN_FILE });
      } catch (e) {
        io.err(`Error: ${e.message}\n`);
        return 1;
      }
      attached = await attachFromFile(store, await store.nextDesignName(), opts['--file'], io, DESIGN_FILE_KIND);
      if (attached === null) return 1;
    }
    let made;
    try {
      made = await store.createDesign({ ...fields, ...attached });
    } catch (e) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    io.out(`${DESIGN_READY}\nDesign ID: ${made.designId}\n`);
    if (attached !== null) io.out(`${S11}\n`);
    return 0;
  } finally {
    await store.close();
  }
}

async function designVersion(dir, args, io) {
  const [name, ...rest] = args;
  if (name === undefined || name.startsWith('--')) {
    io.err(`Error: ${DESIGN_VERSION_USAGE}\n`);
    return 1;
  }
  let opts;
  try {
    opts = parseOptions(rest, DESIGN_FLAGS);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  const fields = designFieldsOf(opts);
  if (fields === null) {
    io.err(`Error: ${DESIGN_VERSION_USAGE}\n`);
    return 1;
  }
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    let attached = null;
    if (opts['--file'] !== undefined) {
      try {
        await store.checkDesign(name, { ...fields, ...STAND_IN_DESIGN_FILE });
      } catch (e) {
        io.err(`Error: ${e.message}\n`);
        return 1;
      }
      attached = await attachFromFile(store, name, opts['--file'], io, DESIGN_FILE_KIND);
      if (attached === null) return 1;
    }
    try {
      await store.addDesignVersion(name, { ...fields, ...attached });
    } catch (e) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    io.out(`${DESIGN_NEW_VERSION}\n`);
    if (attached !== null) io.out(`${S11}\n`);
    return 0;
  } finally {
    await store.close();
  }
}

async function designList(dir, args, io) {
  try {
    parseSwitches(args, []);
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    const all = await store.designs();
    if (all.length === 0) {
      io.out(`${NO_DESIGNS}\n`);
      return 0;
    }
    let damaged = false;
    for (const d of all) {
      // A damaged design is shown with N4, never skipped and never printed (user, 2026-11-09, Q1).
      if (!d.valid) {
        damaged = true;
        io.out(`${designDamaged(d.name)}\n`);
      } else {
        io.out(`${d.name}  ${d.designId}  open to pointers: ${d.openToPointers ? 'yes' : 'no'}  ${d.description}\n`);
      }
    }
    return damaged ? 1 : 0;
  } finally {
    await store.close();
  }
}

async function designShow(dir, args, io) {
  const [name, ...rest] = args;
  if (name === undefined || name.startsWith('--')) {
    io.err(`Error: ${DESIGN_SHOW_USAGE}\n`);
    return 1;
  }
  if (rest.length > 0) {
    io.err(`Error: Unexpected argument: ${rest[0]}\n`);
    return 1;
  }
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    // The store refuses a name that is not ds/<number> with the approved sentence; this file never
    // touches key derivation.
    try {
      await store.readDesign(name);
    } catch (e) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    const d = (await store.designs()).find((x) => x.name === name);
    if (d === undefined) {
      io.err(`Error: ${designNotHere(name)}\n`);
      return 1;
    }
    if (!d.valid) {
      io.err(`Error: ${designDamaged(name)}\n`);
      return 1;
    }
    const lines = [`Design: ${d.name}`, `Design ID: ${d.designId}`, `Description: ${d.description}`,
      `Domain: ${d.domain}`, `Open to pointers: ${d.openToPointers ? 'yes' : 'no'}`];
    if (d.source !== null) lines.push(`Source: ${d.source}`);
    lines.push(`Versions: ${d.versions}`);
    io.out(`${lines.join('\n')}\n`);
    return 0;
  } finally {
    await store.close();
  }
}

// `design fetch <design id or ds/n> --to <folder> --bootstrap host:port [--version <n>]` (OD4 A). Only a design
// this folder keeps; the newest version that has a file unless a version is named. The sentences W23 to W39 are the
// user's, exactly; W23 is S5, W28 is S6, W29 is S8, W30 is S7 and W36 is designDamaged. A design name of this folder
// is the steward's own design: its file is already here, so nothing is fetched. FETCH_NO_BOOTSTRAP and
// SYNC_BAD_BOOTSTRAP are the sentences of `fetch`, reused.
// W39 of, as changed by the user 2026-11-15.
const DESIGN_FETCH_USAGE = 'design fetch needs a design ID and --to <folder>.';
const DESIGN_FILE_SAVED_PATH = (file) => `File: ${file}`;
const DESIGN_FILE_NOT_CHECKED = 'The contents of this file were not checked.';
// DESIGN_FETCH_SENTENCES, S6, S7 and S8 now live in src/attach-sentences.js (step 17.4c), shared with the client.
const DESIGN_FILE_EXISTS = 'This file is already in that folder. Nothing was changed.';

function parseDesignFetchArgs(args) {
  const bootstrap = [];
  let to = null;
  let version = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!['--to', '--version', '--bootstrap'].includes(a)) return null;
    if (i + 1 >= args.length || args[i + 1].startsWith('--')) return null;
    const value = args[++i];
    if (a === '--bootstrap') bootstrap.push(value);
    else if (a === '--to' && to === null) to = value;
    else if (a === '--version' && version === null) {
      if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) return null;
      version = Number(value);
    } else return null;
  }
  return to === null ? null : { bootstrap, to, version };
}

async function designFetch(dir, args, io) {
  const [design, ...rest] = args;
  const parsed = design === undefined || design.startsWith('--') ? null : parseDesignFetchArgs(rest);
  if (parsed === null) {
    io.err(`Error: ${DESIGN_FETCH_USAGE}\n`);
    return 1;
  }
  const byName = /^ds\/(0|[1-9][0-9]*)$/.test(design);
  if (!byName && !/^[0-9a-f]{64}$/.test(design)) {
    io.err(`Error: ${DESIGN_ID_BAD}\n`);
    return 1;
  }
  const bootstrap = [...new Set(parsed.bootstrap)];
  if (bootstrap.length === 0) {
    io.err(`${FETCH_NO_BOOTSTRAP}\n`);
    return 1;
  }
  if (!bootstrap.every(isBootstrapAddress)) {
    io.err(`${SYNC_BAD_BOOTSTRAP}\n`);
    return 1;
  }
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    if (byName) {
      const own = (await store.designs()).find((d) => d.name === design);
      const sentence = own === undefined ? designNotHere(design)
        : own.valid ? DESIGN_FETCH_SENTENCES.own : designDamaged(design);
      io.err(`Error: ${sentence}\n`);
      return 1;
    }
    const { needsAddressWarning } = await import('./sync.js'); // the network libraries load only for this command
    if (needsAddressWarning(bootstrap)) io.out(`${ADDRESS_WARNING}\n`);
    // io.fetchDesignFile is the tests' stand-in for the network fetch; the program never sets it.
    const fetchFile = io.fetchDesignFile ?? (await import('./design-file.js')).fetchDesignFile;
    const result = await fetchFile(store, design, {
      saveTo: parsed.to, bootstrap, version: parsed.version, timeoutMs: io.attachmentFetchTimeoutMs,
    });
    if (result.status === 'ok') {
      io.out(`${S5}\n${DESIGN_FILE_SAVED_PATH(result.path)}\n${DESIGN_FILE_NOT_CHECKED}\n`);
      return 0;
    }
    if (result.status === 'exists') {
      io.out(`${DESIGN_FILE_EXISTS}\n`);
      return 0;
    }
    const sentence = {
      ...DESIGN_FETCH_SENTENCES,
      'no-such-version': `This design has no version ${parsed.version}.`,
      damaged: designDamaged(design),
      'bad-folder': `${parsed.to} is not a folder.`,
    }[result.status] ?? S7;
    io.err(`Error: ${sentence}\n`);
    return 1;
  } finally {
    await store.close();
  }
}

async function designCommand(dir, args, io) {
  const [sub, ...rest] = args;
  if (sub === 'fetch') return designFetch(dir, rest, io);
  if (sub === 'new') return designNew(dir, rest, io);
  if (sub === 'version') return designVersion(dir, rest, io);
  if (sub === 'list') return designList(dir, rest, io);
  if (sub === 'show') return designShow(dir, rest, io);
  io.err(`Error: ${DESIGN_NEEDS}\n`);
  return 1;
}

const POINTER_USAGE = 'pointer needs your node and a design ID, '
  + 'for example: pointer op/1 <design id> --message "Worth a look."';
const DESIGN_ID_BAD = 'A design ID is exactly 64 lowercase hex characters.';
const POINTER_QUESTION = 'Post this pointer? Type yes or no: ';
const POINTER_DECLINED = 'No pointer was posted.';
const POINTER_POSTED = 'Your pointer is posted.';
const POINTER_TAKE_BACK_QUESTION = 'Take back your pointer to this design? Type yes or no: ';
const POINTER_TAKEN_BACK = 'Your pointer is taken back.';
const POINTER_NOT_TAKEN_BACK = 'No pointer was taken back.';

// `pointer <own node> <design id> [--message <text>] [--take-back]`. Every refusal of the store comes before the
// privacy lines and the question; nothing is written before a yes. No socket is opened.
async function pointerCommand(dir, args, io) {
  const [node, designId, ...rest] = args;
  if (node === undefined || node.startsWith('--') || designId === undefined || designId.startsWith('--')) {
    io.err(`Error: ${POINTER_USAGE}\n`);
    return 1;
  }
  if (!/^[0-9a-f]{64}$/.test(designId)) {
    io.err(`Error: ${DESIGN_ID_BAD}\n`);
    return 1;
  }
  let takeBack = false;
  let message;
  try {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (!a.startsWith('--')) throw new Error(`Unexpected argument: ${a}`);
      if (a === '--take-back') takeBack = true;
      else if (a === '--message') {
        if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) throw new Error(`${a} needs a value`);
        message = rest[++i];
      } else throw new Error(`Unknown option: ${a}`);
    }
  } catch (e) {
    io.err(`Error: ${e.message}\n`);
    return 1;
  }
  const fields = { design_id: designId, stance: takeBack ? 'taken-back' : 'worth-seeing' };
  if (message !== undefined) fields.message = message;
  const store = await openStore(dir, io);
  if (store === null) return 1;
  try {
    try {
      await store.checkPointer(node, fields);
    } catch (e) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    if (!takeBack) io.out(`${POINTER_SENTENCES.public}\n${POINTER_SENTENCES.notWitness}\n`);
    const question = takeBack ? POINTER_TAKE_BACK_QUESTION : POINTER_QUESTION;
    if ((await askYesNo(io, question)) !== true) {
      io.out(`${takeBack ? POINTER_NOT_TAKEN_BACK : POINTER_DECLINED}\n`);
      return 1;
    }
    let result;
    try {
      result = await store.pointer(node, fields);
    } catch (e) {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    io.out(`${takeBack ? POINTER_TAKEN_BACK : POINTER_POSTED}\n${result.name} entry ${result.seq}\n`);
    return 0;
  } finally {
    await store.close();
  }
}

const HANDLERS = { init, status, register, nodes, signal, witness, show, fetch: fetchCommand, verify, export: exportBackup, import: importFile, restore, demo, sync, library, base: baseCommand, checkin: checkinCommand, slips: slipsCommand, design: designCommand, pointer: pointerCommand, line: lineHandler, query: queryCommand, privacy: privacyCommand };

// `privacy` (step 17.4d): prints the notice "What others can see". It reads and writes no folder, so it needs no
// --data.
async function privacyCommand(dir, args, io) {
  // 17.6: the same sentences under the four small headings of the client
  io.out(`${NOTICE_TITLE}\n\n${NOTICE_GROUPS.map((g) => `${g.heading}\n${g.lines.join('\n')}`).join('\n\n')}\n`);
  return 0;
}

// `line` (step 15A.2): what the line commands need from this file is handed in, so that src/line-commands.js
// imports nothing of the command line.
function lineHandler(dir, args, io) {
  return lineCommand(dir, args, io, {
    openStore, checkInAt, parseAddress, usage: CHECKIN_USAGE, addressBad: ADDRESS_BAD,
  });
}

// Runs one command. io.out and io.err print text; io.ask(question) returns the typed answer. Returns the exit code.
export async function run(args, io) {
  let parsed;
  try {
    parsed = parseGlobal(args);
  } catch (e) {
    io.err(`Error: ${e.message}\n\n${USAGE}\n`);
    return 1;
  }
  const [command, ...commandArgs] = parsed.rest;
  // Usage was asked for (or nothing was typed): print it as normal output and succeed.
  if (command === undefined || command === '--help') {
    io.out(`${USAGE}\n`);
    return 0;
  }
  if (!COMMANDS.includes(command)) {
    // the word that was typed is not repeated.
    io.err(`Error: unknown command; the commands are listed below\n\n${USAGE}\n`);
    return 1;
  }
  if (command !== 'demo' && command !== 'privacy' && parsed.data === null) {
    io.err(`Error: ${command} requires --data <folder>. There is no default data folder.\n`);
    return 1;
  }
  if (!HANDLERS[command]) {
    io.err(`Error: ${command} is not built yet.\n`);
    return 1;
  }
  try {
    return await HANDLERS[command](parsed.data, commandArgs, io);
  } catch (e) {
    // a log over the model's limit reaches every reader here; the approved read sentence alone, never the
    // data-folder sentence and never "Error:".
    if (e instanceof LogsTooLong) {
      io.err(`${TOO_LONG_READ}\n`);
      return 1;
    }
    if (e.code === 'EBASEFOLDER' || e.code === 'ESTEWARDFOLDER') {
      io.err(`Error: ${e.message}\n`);
      return 1;
    }
    if (isMovedOrCopied(e)) {
      io.err(`${MOVED_OR_COPIED_CLI.join('\n')}\n`);
      return 1;
    }
    if (isPathUnderFile(e)) {
      io.err(`${PATH_UNDER_FILE_CLI.join('\n')}\n`);
      return 1;
    }
    if (isFolderHeld(e)) {
      io.err(`${FOLDER_HELD}\n`);
      return 1;
    }
    // An error that is not about the data folder (a programming error, a network error): W2 (E1 of), no detail
    // that could hold a path.
    if (isNotAboutFolder(e)) {
      io.err(`${COULD_NOT_DO}\n`);
      return 1;
    }
    // An error from opening, reading or closing the data folder (a failed checksum, a disk error): one clear line.
    io.err(`Could not use the data folder (it may be damaged or unreadable): ${e.message}\n`);
    return 1;
  }
}
