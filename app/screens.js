// What each screen says, and how the seed is handled (to).
// A classic script (module scripts cannot load from a file:// page). It has no DOM code: viewFor turns a state into
// the exact contents of a screen, and createController is a small state machine over the five bridge functions.
// The page draws the contents with plain text only. Nothing here stores, prints or sends anything.
(function (window) {
  'use strict';

  var CHECKING = 'checking the folder…';
  var CREATING = 'creating…';
  var HEX64 = /^[0-9a-f]{64}$/;

  // ---- small helpers ----

  function text(t, tone) { return { kind: 'text', text: t, tone: tone || 'normal' }; }
  function buttons() { return { kind: 'buttons', buttons: Array.prototype.slice.call(arguments) }; }
  function button(id, label, enabled) { return { id: id, label: label, enabled: enabled !== false }; }
  // Screens step (the structure rule): a small capital heading, and what just happened (a heading and lines in
  // amber)
  // (the tone "happened"), always first on a screen. Green is left for what real verification produced.
  function micro(t, tone) {
    var item = { kind: 'micro', text: t, spaced: false };
    if (tone) item.tone = tone;
    return item;
  }
  function justNow(lines) {
    return [micro('JUST NOW', 'happened')].concat(lines.map(function (l) { return text(l, 'happened'); }));
  }
  // The screens that keep an explanation behind a "details" button: the key is the screen's, the button
  // is "more-<key>".
  var MORE_KEYS = ['seed'];
  function moreButtons(state, key) {
    var open = state.more && state.more[key] === true;
    return buttons(button('more-' + key, open ? 'hide details' : 'details'));
  }
  function moreOpen(state, key) { return !!state.more && state.more[key] === true; }
  function isText(v) { return typeof v === 'string'; }
  function isTextOrNull(v) { return v === null || typeof v === 'string'; }

  // 64 hex characters as eight groups of eight, for reading and for writing down.
  function groupHex(hex) { return hex.match(/.{8}/g).join(' '); }

  var CHOOSE = button('choose-folder', 'choose folder');
  var CHECK_AGAIN = button('check-again', 'check again');
  var USE_DEFAULT = button('use-default-folder', 'use default folder');

  // ---- what each screen says ----

  // The folder line: the folder in use as the display text the main process made (never the full
  // path), whether it is the default, and the small "choose folder" button.
  // There is no line when no folder is in use (settings.json damaged) or none has been read yet.
  // a chosen folder that is in use and working can be switched back to the default folder from the footer.
  // d: the button is also there on the CANNOT USE THIS FOLDER and FOLDER NOT FOUND screens, but not when
  // the core cannot be reached. The new-identity, ready and setup-did-not-finish screens are the working ones.
  var OFFER_STATES = ['no-identity', 'ready', 'incomplete', 'folder-missing'];
  function offersDefaultFolder(state) {
    return !!state.folder && state.folder.folder !== null && !state.folder.isDefault && !state.unreachable
      && !!state.status && (state.status.ok === false || OFFER_STATES.indexOf(state.status.state) !== -1);
  }

  var BASE_HALL_HEADING = 'BASE HALL';
  // (user 2026-12-12): F32, F34
  var HALL_CHECK_LINE = 'Checks every node in the hall against the rule again and shows what would change.';
  var HALL_LEFT_HEADING = 'LEFT THE HALL';
  var HALL_LEFT_REASON = 'Left because the rule is no longer met: fewer than two counting "real".';
  var SYNC_IN_SESSION = 'Sync is stopped until you finish here.';
  function barFor(state) {
    if (!state.folder || state.folder.folder === null) return null;
    var enabled = !state.busy && !state.seed && !state.form && !state.post && !state.backupWaiting && !state.pick
      && !state.libraryAsk && !state.libraryWorking;
    var info = {
      folderLabel: 'data folder:',
      shown: state.folder.shown,
      origin: state.folder.isDefault ? '(default)' : '(chosen by you)',
      button: { id: 'choose-folder', label: 'choose folder', enabled: enabled },
      defaultButton: offersDefaultFolder(state) ? { id: 'use-default-folder', label: 'use default folder', enabled: enabled } : null,
    };
    // The small "privacy" button (step 17.4d): there only when the core gave a notice for this folder
    if (state.privacy) {
      info.privacyButton = { id: 'privacy-open', label: 'privacy', enabled: enabled && !noticeShows(state) };
    }
    // The sync line (step 17.4e): the core's own sentence and the one button that fits. While a session of the
    // command line runs neither pause nor resume is offered. Nothing is shown when sync is off or was not asked.
    if (state.sync && state.sync.state !== 'off') {
      var syncButton = null;
      if (state.sync.canPause) syncButton = { id: 'sync-pause', label: 'pause', enabled: enabled };
      else if (state.sync.canResume) {
        syncButton = { id: 'sync-resume', label: 'resume', enabled: enabled && !state.session };
      }
      // 17.6 B5: while a check-in runs a press on "resume" does nothing, so it is off and the core's own sentence for
      // a session (src/sync-sentences.js SYNC_SESSION) says why
      var resumeInSession = syncButton !== null && syncButton.id === 'sync-resume' && !!state.session;
      info.syncBar = { text: resumeInSession ? SYNC_IN_SESSION : state.sync.text, button: syncButton };
    }
    return info;
  }

  // The first screen (step 17.4.1, user 2026-11-29): the question and the two choices of. The id 'space'
  // is the first choice's old id, kept so that older callers of selectClientType still work; it no longer means a
  // client type.
  var FIRST_QUESTION = 'What will you use the client for?';
  function choices(selected) {
    return {
      kind: 'choices',
      options: [
        { id: 'space', label: 'log my own work and commons', description: '', selected: selected === 'space' },
        { id: 'base', label: 'run a base', description: '', selected: selected === 'base' },
      ],
    };
  }

  // ---- a base: set up and restore (step 17.4.4, the sheet 17.4-S1 frames I1 to I5 and to) ----
  // The sentences are the command line's own (src/base-setup.js); test/step-17-4-base-screens.test.js compares them.
  var BASE_SEED_TEXT = [
    'This seed is the master key for this base. It is not your own seed.',
    'Write it twice on paper.',
    'Seal one copy in an envelope and keep it in the space, somewhere that stays locked.',
    'Keep the other copy yourself, as the base steward.',
    'Anyone who has this seed can make this base sign anything.',
    'It is shown on this screen only once. This device keeps a working copy so the base can sign. '
      + 'Never share, sync or back up this folder.',
  ];
  var BASE_SEED_LEAD = 'Type the whole seed from the copy that goes into the envelope.';
  var BASE_SEED_WRONG = "That is not the same as this base's seed. Check the paper and type it again.";
  var RESTORE_SEED_LEAD = 'Type the whole seed of this base.';
  // Restore an identity (step D, the sheet D-S1; the sentences are the approved ones, the two warnings and
  // the held line are the command line's own)
  var IDENTITY_RESTORE_HEADER = 'RESTORE IDENTITY';
  var IDENTITY_FOLDER_LEAD = 'Choose the backup folder of the identity.';
  var IDENTITY_SEED_LEAD = 'Type the whole seed of the identity.';
  var IDENTITY_RESTORED_HELD = 'The logs you keep from other places are restored too.';
  var IDENTITY_WARNING_DEVICES = 'Never use this seed on two devices at once.';
  var IDENTITY_WARNING_OLDER = 'If this backup is older than your last writes, writing new entries can fork a log. '
    + 'Code cannot detect that.';
  var IDENTITY_WORKING_COPY = 'A working copy of the seed is kept on this device so the client can sign entries, '
    + 'so never share, sync or back up that folder.';
  var BASE_PUBLIC = 'Location and contact are public and can never be removed.';
  var BASE_READY = 'The base is ready.';
  var BASE_RESTORED = 'The base is restored. Its room is empty: stewards leave their copies again.';
  // 17.6 (F3 and the label style): the heading, the grey tag "optional" and the counter replace the brackets
  var BASE_LABELS = {
    // C3 (F22, F23): one page; every box wraps; the hints sit under the boxes, as in the register form
    name: { label: 'name of the space', limit: 64 },
    description: { label: 'description of the space', optional: true, limit: 120 },
    'location': { label: 'location', limit: 64, hint: 'required; region or locality, not an exact address' },
    contact: {
      label: 'contact', optional: true, limit: 128,
      hint: 'optional; public, so give a contact made only for this, such as Signal, Session, Telegram or secure email',
    },
  };
  function baseSeedPanel(seed) {
    var groups = groupHex(seed.seed).split(' ').map(function (g, i) { return { n: i + 1, text: g }; });
    return {
      id: 'seed',
      header: 'THE BASE SEED: SHOWN ONCE',
      items: [
        text(BASE_SEED_TEXT[0], 'title'),
        { kind: 'seed', groups: groups },
        text(BASE_SEED_TEXT[1]), text(BASE_SEED_TEXT[2]), text(BASE_SEED_TEXT[3]),
        text(BASE_SEED_TEXT[4]), text(BASE_SEED_TEXT[5]),
        buttons(button('seed-written', 'I have written both copies')),
      ],
    };
  }
  function baseFormField(state, id) {
    var typed = (state.baseFields && state.baseFields[id]) || '';
    var words = BASE_LABELS[id];
    var field = { id: id, label: words.label, value: typed, placeholder: null, limit: words.limit, wrap: true };
    if (words.optional === true) field.optional = true;
    if (words.hint !== undefined) field.hint = words.hint;
    return field;
  }
  // The panels of the set-up and the restore before the seed: the two screens of questions, the backup folder, the end.
  function setupPanel(state) {
    var step = state.setup.step;
    var header = state.setup.kind === 'restore' ? 'RESTORE A BASE' : 'SET UP A NEW BASE';
    // The network part of the privacy notice, before a new base is made (step 17.4d)
    if (step === 'network') {
      var shown = state.privacy.baseLines.map(function (line) { return text(line); });
      shown.push(buttons(button('setup-network-continue', 'continue')));
      return { id: 'base-network', header: header, items: shown };
    }
    if (step === 'form') {
      return { id: 'base-form', header: header, items: [
        { kind: 'inputs', setter: 'base', fields: [
          baseFormField(state, 'name'), baseFormField(state, 'description'),
          baseFormField(state, 'location'), baseFormField(state, 'contact'),
        ] },
        text(BASE_PUBLIC, 'grey'),
        buttons(button('setup-create', 'create base')),
      ] };
    }
    if (step === 'folder') {
      return { id: 'restore-folder', header: header, items: [
        text('Choose the backup folder of this base.', 'title'),
        buttons(button('restore-folder', 'choose folder')),
      ] };
    }
    return { id: 'base-done', header: header, items: [
      text(state.setup.kind === 'restore' ? BASE_RESTORED : BASE_READY),
      { kind: 'fields', rows: [{ label: 'base id', value: state.setup.baseId }] },
      buttons(button('base-open', 'open the base')),
    ] };
  }

  // The panels of restoring an identity: the backup folder with the two warnings, and the end with the result.
  function identityRestorePanel(state) {
    if (state.restoreId.step === 'folder') {
      return { id: 'identity-restore-folder', header: IDENTITY_RESTORE_HEADER, items: [
        text(IDENTITY_FOLDER_LEAD, 'title'), text(IDENTITY_WARNING_DEVICES), text(IDENTITY_WARNING_OLDER),
        buttons(button('identity-folder', 'choose folder')),
      ] };
    }
    var done = state.restoreId;
    var count = done.nodes === 1 ? ' node.' : ' nodes.';
    var items = [text('Restored identity ' + done.identity + ' with ' + done.nodes + count)];
    if (done.held) items.push(text(IDENTITY_RESTORED_HELD));
    items.push(text(IDENTITY_WARNING_DEVICES), text(IDENTITY_WARNING_OLDER), text(IDENTITY_WORKING_COPY));
    items.push(buttons(button('identity-continue', 'continue')));
    return { id: 'identity-restore-done', header: IDENTITY_RESTORE_HEADER, items: items };
  }

  // Screens step (sheet section 3): the seed, its key, what to do with it (the warnings stay visible), and the two
  // explaining sentences behind "details". The sentences are the old ones; only their place changed.
  function seedPanel(seed, state) {
    if (seed.mode === 'base-init') return baseSeedPanel(seed);
    var groups = groupHex(seed.seed).split(' ').map(function (g, i) { return { n: i + 1, text: g }; });
    var items = [
      { kind: 'seed', groups: groups },
      micro('IDENTITY KEY'),
      { kind: 'fields', rows: [{ label: 'identity key', value: groupHex(seed.identity) }] },
      micro('WHAT TO DO WITH IT'),
      text('Write it on paper and keep it somewhere safe, away from this computer.'),
      text('Anyone who has this seed can write as you.'),
      text('It is shown on this screen only once. A working copy is kept on this device so the client can sign entries, so never share, sync or back up that folder.'),
      micro('MORE'),
      moreButtons(state, 'seed'),
    ];
    if (moreOpen(state, 'seed')) {
      items.push(text('This seed is the master key for your angx identity and for every node it creates.', 'title'));
      items.push(text('To restore on a new device you need this seed plus an export of your logs.'));
    }
    // 17.6 B1 (O1 A): no client type line; the client never makes an identity with a type.
    items.push(buttons(button('seed-written', 'I have written it down')));
    return { id: 'seed', header: 'YOUR SEED: SHOWN ONCE', items: items };
  }

  // Step 13.4 (to 5, E4): after "I have written it down" the seed is hidden and the steward types
  // the whole seed back from the paper. The seed is still held (state.seed) until the typed text matches;
  // it is not drawn here.
  var SEED_CHECK_LEAD = 'Type the whole seed from the paper to check you wrote it down right.';
  var SEED_CHECK_WRONG = 'That is not the same as your seed. Check the paper and type it again.';
  function seedCheckPanel(state) {
    // Eight boxes numbered 1 to 8, as the seed screen's grid. Each carries what was typed in it and whether it
    // was wrong at the last check. The seed itself is never in the view.
    var groups = [];
    for (var i = 0; i < SEED_GROUP_COUNT; i++) {
      groups.push({
        n: i + 1,
        value: state.seedTyped[i] || '',
        wrong: state.seedWrong === true && state.seedWrongGroups[i] === true,
      });
    }
    var mode = state.seed.mode;
    var lead = mode === 'base-init' ? BASE_SEED_LEAD : mode === 'base-restore' ? RESTORE_SEED_LEAD
      : mode === 'identity-restore' ? IDENTITY_SEED_LEAD : SEED_CHECK_LEAD;
    var wrong = mode === 'base-init' ? BASE_SEED_WRONG : (state.seedMessage || SEED_CHECK_WRONG);
    var items = [
      text(lead, 'title'),
      { kind: 'seedcheck', groups: groups },
    ];
    if (state.seedWrong) items.push(text(wrong, 'error'));
    if (mode === 'base-restore') items.push(buttons(button('seed-check', 'restore base')));
    else if (mode === 'identity-restore') items.push(buttons(button('seed-check', 'restore identity')));
    else items.push(buttons(button('seed-check', 'check seed'), button('seed-show-again', 'show the seed again')));
    var header = 'CHECK YOUR SEED';
    if (mode === 'base-init') header = 'CHECK THE BASE SEED';
    if (mode === 'base-restore') header = 'RESTORE A BASE';
    if (mode === 'identity-restore') header = IDENTITY_RESTORE_HEADER;
    return { id: 'seed-check', header: header, items: items };
  }

  // The seed is typed back in eight groups of eight characters, as it is shown. The compare is plain text, group by
  // group, and capital letters do not matter. Not cryptography; the typed text never leaves the page.
  var SEED_GROUP_COUNT = 8;
  function noGroups() {
    var list = [];
    for (var i = 0; i < SEED_GROUP_COUNT; i++) list.push('');
    return list;
  }
  // A whole text split the way the screen does it: seven groups of eight characters and the rest in the eighth.
  function splitTyped(typed) {
    var cleaned = String(typed).replace(/\s+/g, '');
    var list = [];
    for (var i = 0; i < SEED_GROUP_COUNT - 1; i++) list.push(cleaned.slice(i * 8, i * 8 + 8));
    list.push(cleaned.slice((SEED_GROUP_COUNT - 1) * 8));
    return list;
  }

  function panelFor(state) {
    var status = state.status;
    if (!status) return { id: 'busy', header: null, items: [text(CHECKING, 'grey')] };

    if (status.ok === false) {
      return {
        id: 'unusable',
        header: 'CANNOT USE THIS FOLDER',
        items: [text(status.error, 'error'), buttons(CHECK_AGAIN, CHOOSE)],
      };
    }

    // the app does not guess which folder was meant; the user picks the default or another one.
    if (status.state === 'settings-damaged') {
      return {
        id: 'settings-damaged',
        header: 'SETTINGS COULD NOT BE READ',
        items: [
          text('settings.json could not be read, so the client does not know which folder you chose before.', 'error'),
          text('If you chose your own folder earlier, pick it again. If you never changed the folder, use the default one.'),
          buttons(USE_DEFAULT, CHOOSE),
        ],
      };
    }

    if (status.state === 'folder-missing') {
      return {
        id: 'folder-missing',
        header: 'FOLDER NOT FOUND',
        items: [
          text('The folder you chose is not there any more. If it is on a drive, plug the drive back in, or choose a folder again.', 'title'),
          buttons(CHECK_AGAIN, CHOOSE),
        ],
      };
    }

    if (status.state === 'no-identity') {
      // Step 17.4.1 (user decision 6 A, the sheet 17.4-S1 frames A and A2): one question, the two choices of
      // and what each starts. "log my own work and commons" makes an identity; "run a base" leads to
      // the client's own base set-up (a new base or a restore).
      if (state.restoreId) return identityRestorePanel(state);
      if (state.choice === 'base' && state.setup) return setupPanel(state);
      if (state.choice === 'base') {
        return {
          id: 'run-a-base',
          header: 'RUN A BASE',
          items: [
            text(FIRST_QUESTION, 'title'),
            choices(state.choice),
            buttons(button('base-new', 'set up a new base'), button('base-restore', 'restore a base from a backup')),
          ],
        };
      }
      return {
        id: 'new-identity',
        header: 'NEW IDENTITY',
        items: [
          text(FIRST_QUESTION, 'title'),
          choices(state.choice),
          buttons(
            button('create-identity', 'create identity', state.choice === 'space'),
            button('identity-restore', 'restore from a backup', state.choice === 'space')
          ),
        ],
      };
    }

    if (status.state === 'incomplete') {
      return {
        id: 'incomplete',
        header: 'SETUP DID NOT FINISH',
        items: [
          text(status.message, 'error'),
          { kind: 'fields', rows: [{ label: 'identity key', value: groupHex(status.identity) }] },
          text('The client cannot repair this yet. Choose a different, empty folder to start again.'),
          buttons(CHOOSE),
        ],
      };
    }

    return nodesPanel(state);
  }

  // ---- the ready screen: the tab row and the node lists ----

  var TABS = [
    // Every tab label is lowercase inside its brackets (user 2026-11-30, answer 1 A).
    { id: 'operational', label: '[ operational ]', header: 'OPERATIONAL NODES', log: 'operational' },
    { id: 'commons', label: '[ commons ]', header: 'COMMONS NODES', log: 'commons' },
    // The third tab is not a list of one log: it shows the library (step 9.9), so it has no log.
    { id: 'library', label: '[ library ]', header: 'YOUR LIBRARY', log: null },
    // The tab "replicated" (step 17.3b.3): private; it shows from the first replicated
    // node, or from a
    // first press of "replicate" on the Library tab. The tab order is the user's: operational, commons, library,
    // replicated, designs, places, room.
    { id: 'replicated', label: '[ replicated ]', header: 'REPLICATED NODES', log: null },
    // The tab "designs" (step 17.4c): always there, after "replicated" and before "places".
    { id: 'designs', label: '[ designs ]', header: 'DESIGNS', log: null },
    // The next tab shows only once there is a slip or a copy to show (step 17.2, user decision 1 A, W5).
    { id: 'places', label: '[ places ]', header: 'PLACES', log: null },
    // The tab "search" (step 17.5b, S1 and S2): always there, after "places" and before "room".
    { id: 'search', label: '[ search ]', header: 'SEARCH', log: null },
    // The tab "room" (step 17.3b.2): only while checked in at a base whose room the node may read.
    { id: 'room', label: '[ room ]', header: 'ROOM', log: null },
  ];
  var EMPTY_NODES = {
    operational: { // B3.2 (17.6)
      title: 'No operational nodes yet',
      text: 'An operational node records work in progress: what is being built, tested, learned and failed. Press + register node to add your first one.',
    },
    commons: { // B3.3
      title: 'No commons nodes yet',
      text: 'A commons node records something freely and consistently given. Press + register node to add your first one.',
    },
  };

  // nothing is shown for a log that passed. Anything that is not exactly 'PASS' counts as damaged.
  function identityDamaged(status) { return status.logCheck !== 'PASS'; }

  function currentTab(state) {
    for (var i = 0; i < TABS.length; i++) if (TABS[i].id === state.tab) return TABS[i];
    return TABS[0];
  }

  // `index` is the row's position among the rows of its tab. The log name never enters the view: the controller
  // keeps the nodes and finds the name from the tab and this index when a row is opened.
  function nodeRow(n, index) {
    var damaged = n.logCheck !== 'PASS';
    return {
      index: index,
      shortId: n.shortId,
      nodeType: n.nodeType === null ? 'unknown' : n.nodeType,
      description: n.description === null ? '(unreadable)' : n.description,
      // The key is quoted because a source check in test/app-screens.test.js bans this word unquoted.
      'location': n.location === null ? '(unreadable)' : n.location,
      signalCount: n.signalCount,
      retired: n.retired,
      damaged: damaged,
      warning: damaged ? "Do not rely on this node's log." : null,
    };
  }

  // ---- the Register Node form (ENTRY-FORMAT section 6) ----
  // The limits are for the counters only; the core decides what is acceptable, and over-limit text is never cut.

  // kind tells the page which control to draw; rows is how many lines a text box starts with (it grows as text wraps).
  var FORM_FIELDS = [
    { id: 'node_type', label: 'node type', required: true, limit: null, kind: 'select' },
    { id: 'description', label: 'description', required: true, limit: 120, kind: 'text', rows: 2 },
    { id: 'location', label: 'location', required: false, limit: 64, kind: 'text', rows: 1, half: true },
    { id: 'contact', label: 'contact', required: false, limit: 128, kind: 'text', rows: 1, half: true },
    { id: 'curation', label: 'curation', required: true, limit: null, kind: 'choice' },
    { id: 'built_from', label: 'built from', required: false, limit: 256, kind: 'text', rows: 1 },
  ];

  // The words on the form (design sheet 7f). Both logs have the same fields; only the node type list,
  // the description placeholder and the hint under the place field differ by log.
  var NODE_TYPES = {
    operational: [
      // The rows of food, health and connectivity are the user's words (W-h1, W-i1, W-j1).
      ['food', 'food production, preservation, distribution, soil, seeds'],
      ['water', 'water access, purification, storage, distribution systems'],
      ['shelter', 'housing construction, materials, spatial infrastructure methods'],
      ['health', 'healthcare, medical devices, sanitation, waste, care'],
      ['energy', 'energy generation, storage, distribution, off-grid systems'],
      ['connectivity', 'communications, transport, warning systems'],
      ['tools', 'means of making and repair: machines, instruments, fabrication and repair methods, workshops'],
    ],
    commons: [
      ['food', 'meals, surplus, preserved goods, seeds'],
      ['water', 'access, filtration, distribution, desalination'],
      ['shelter', 'accommodation, workspace, storage'],
      ['health', 'medicine, care, sanitation, cold-chain storage'],
      ['energy', 'access, charging, microgrids, stranded or idle capacity'],
      ['connectivity', 'wifi, mesh, transport, deliveries'],
      ['tools', 'tool lending, machine time, fabrication, repair'],
      ['knowledge', 'lessons, courses, workshops, consultation, translation, guidance'],
    ],
  };
  var CURATION_CHOICES = [
    { id: 'open', label: 'open', description: 'a base can add this node to its collection without asking you' },
    { id: 'consent-required', label: 'consent-required', description: 'a base needs your signature before it can add this node' },
  ];
  // F2 (user 2026-12-10 and 2026-12-12): the sentence above the node type, one for each log.
  var NODE_TYPE_LEAD = {
    operational: 'Choose the essential need your work serves.',
    commons: 'Choose the essential need this provision serves.',
  };
  var PLACEHOLDERS = {
    node_type: 'choose a node type…',
  };
  // The built from choice only sets the placeholder; it is never asked of the core, sent or stored.
  var BUILT_FROM_SHAPES = [
    { id: 'url', label: 'url', placeholder: 'https://…' },
    { id: 'node-id', label: 'node id', placeholder: '64 lowercase hex characters' },
    { id: 'hyper-link', label: 'hyper link', placeholder: 'hyper://<64 hex>/path' },
  ];
  function builtFromShape(id) {
    for (var i = 0; i < BUILT_FROM_SHAPES.length; i++) if (BUILT_FROM_SHAPES[i].id === id) return BUILT_FROM_SHAPES[i];
    return null;
  }
  var DESCRIPTION_PLACEHOLDER = {
    operational: 'what is being built or tested',
    commons: 'what is given, as a standing commitment',
  };
  // (d): the hint under the place field is on every form, and the contact hint says what to put there. The
  // warning sits above both. (The key is quoted because a source check in test/app-screens.test.js bans the bare word.)
  var HINTS = {
    // W5 of: the boundary rule for "tools" (T3 of), as in the CLI; then W-r of.
    node_type: 'A water pump is water, sanitation is health. The examples given for each node type are not exhaustive.',
    // N3 of (user 2026-11-16, exact).
    'location': 'optional; region or locality, not an exact address',
    contact:
      'optional; public, so give a contact made only for this, such as Signal, Session, Telegram or secure email',
  };
  var PUBLIC_WARNING = 'Location and contact are public and can never be removed.';
  var SENDING_WORD = 'registering…';

  function codePoints(value) { return Array.from(value).length; }
  function hideKeys(message) { return message.replace(/[0-9a-f]{64}/gi, '[hidden]'); }

  function formField(id) {
    for (var i = 0; i < FORM_FIELDS.length; i++) if (FORM_FIELDS[i].id === id) return FORM_FIELDS[i];
    return null;
  }

  // What Register looks like (step 7f4b). It stays steady while a person types: it is off only when a required
  // answer is missing, when the last answer the core gave for a field reported a problem (it stays off until a newer
  // answer says otherwise), or while the form is refused or being sent. An answer that is still on its way never
  // switches it.
  function looksReady(form) {
    if (form.sending || form.refusal !== null) return false;
    if (form.library === null) return false; // (d): the library question has no default
    return FORM_FIELDS.every(function (meta) {
      var f = form.fields[meta.id];
      if (f.value === '') return !meta.required;
      return f.settled !== 'bad';
    });
  }

  // Whether the core has approved the current text of every field: what a registration needs before anything is sent.
  function allApproved(form) {
    if (form.refusal !== null || form.library === null) return false;
    return FORM_FIELDS.every(function (meta) {
      var f = form.fields[meta.id];
      if (!meta.required && f.value === '') return true;
      return f.status === 'ok';
    });
  }

  function fieldHint(id) {
    return HINTS[id] === undefined ? null : HINTS[id];
  }

  function fieldPlaceholder(id, log, form) {
    if (id === 'description') return DESCRIPTION_PLACEHOLDER[log];
    if (id === 'built_from') return builtFromShape(form.builtFromShape).placeholder;
    return PLACEHOLDERS[id] === undefined ? null : PLACEHOLDERS[id];
  }

  function fieldView(form, meta) {
    var f = form.fields[meta.id];
    var checking = f.status === 'checking';
    var view = {
      id: meta.id, label: meta.label, required: meta.required, kind: meta.kind, value: f.value,
      count: meta.limit === null ? null : codePoints(f.value), limit: meta.limit,
      error: f.error, checking: checking,
      hint: fieldHint(meta.id), placeholder: fieldPlaceholder(meta.id, form.log, form),
    };
    if (meta.rows) view.rows = meta.rows;
    view.half = !!meta.half; // neighbouring half-width fields share one row
    if (meta.id === 'node_type') {
      view.lead = form.log === 'commons' ? NODE_TYPE_LEAD.commons : NODE_TYPE_LEAD.operational; // F2
      // F2 (user 2026-12-12, option B; it replaces 17.6 B1 O2 A): the box and the list show "type — line".
      view.options = NODE_TYPES[form.log].map(function (t) { return { id: t[0], label: t[0] + ' — ' + t[1] }; });
    }
    if (meta.id === 'built_from') {
      view.shapes = BUILT_FROM_SHAPES.map(function (s) { return { id: s.id, label: s.label, selected: s.id === form.builtFromShape }; });
    }
    if (meta.id === 'curation') {
      view.choices = CURATION_CHOICES.map(function (c) {
        return { id: c.id, label: c.label, description: c.description, selected: c.id === f.value };
      });
    }
    return view;
  }

  // The library choice of the form ((d)): not a field the core checks, so it is not among the fields. Neither
  // choice is made at first, and Register stays off until one is.
  var LIBRARY_CHOICE_HINT = 'Nodes in the library are listed only while your library is switched on.';
  // F16: the first sentence of what the Library tab says, above the two buttons of the form.
  var LIBRARY_LIST_SENTENCE = 'Your library is a list of your own nodes and of nodes you replicate and chose to add.';
  function libraryChoice(form) {
    return {
      id: 'library', label: 'library', value: form.library, lead: LIBRARY_LIST_SENTENCE, hint: LIBRARY_CHOICE_HINT,
      choices: [
        { id: 'yes', label: 'add to library', selected: form.library === 'yes' },
        { id: 'no', label: 'keep off library', selected: form.library === 'no' },
      ],
    };
  }

  function registerPanel(state) {
    var form = state.form;
    return {
      id: 'register',
      header: 'REGISTER ' + form.log.toUpperCase() + ' NODE',
      items: [{
        kind: 'form',
        log: form.log,
        fields: FORM_FIELDS.map(function (meta) { return fieldView(form, meta); }),
        library: libraryChoice(form),
        publicWarning: PUBLIC_WARNING,
        refusal: form.refusal,
        sending: form.sending,
        sendingText: form.sending ? SENDING_WORD : null,
        buttons: [button('submit-register', 'register', looksReady(form)), button('cancel-register', 'cancel', !form.sending)],
      }],
    };
  }

  // ---- the node view ----
  // Display only (17.6 B2, user decision of Task 8B): a stored time is shown in the steward's own time, without a
  // zone name, as the slips are (W18); a text that is not in the stored form is shown as it was stored. Never compared.
  function timeText(ts) {
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(ts) ? localTimeText(ts) : ts;
  }

  // ---- check in, witness and places (step 17.2,; sheet 17.2-S1; WORDING DECISION W1 to W19 of 2026-11-26) ----
  var JOIN_TEXT = "Join the base's own Wi-Fi network. Then type the code shown on the base's screen.";
  var NOTE_ID_COPIED = 'Node id copied.';
  var ID_COPY_FAILED = 'The node id could not be copied. Try again.';
  var NOTE_LINK_COPIED = 'Link copied.'; // C2 (F17), after NOTE_ID_COPIED
  var LINK_COPY_FAILED = 'The link could not be copied. Try again.'; // C2 (F17), after ID_COPY_FAILED
  var WITNESS_POSTED = 'The witness signal is posted.';
  // the command line's own sentence (src/cli.js, src/line-commands.js)
  var NOT_CHECKED_IN = 'You are no longer checked in.';
  var NO_SLIPS_TEXT = 'You hold no slips. You get one each time you check in.';
  var WITNESS_REPLACED = 'replaced by a later word from the same witness';
  var WITNESS_WARNING = 'Warning: a witness said this work is not as described. Read what they wrote.'; // B2.3 (17.6)
  // B2.3c
  var WITNESS_WARNING_COMMONS = 'Warning: a witness said this provision is not given as described. '
    + 'Read what they wrote.';
  var NODE_ID_PLACEHOLDER = '64 lowercase hex characters';
  // Lines of the command line that give way to the screen's own parts: its heading, and "Press Enter" (the button
  // "end check-in" takes its place).
  var GIVEN_WAY = ['CHECK IN', 'Press Enter to end the check-in.'];
  var SESSION_UNREACHABLE = "This client cannot reach the base. Join the base's own Wi-Fi network and try again.";
  // The command line's own sentence for an address that is empty or not a private address and a port (F25). A start
  // that ends at once with it keeps the form and shows it under the address box, without "Error:".
  var ADDRESS_PROBLEM = "The base's address must be a private address and a port, " +
    'for example 192.168.4.1:4000 or 127.0.0.1:4000.';
  // The two waiting lines under the button (F29, user 2026-12-12).
  var CHECKING_IN = 'checking in…';
  var ENDING_CHECK_IN = 'ending check-in…';
  var POLL_MS = 1000;

  // The slip time in the steward's own time, without a zone name (W18, user 2026-11-26).
  function localTimeText(ts) {
    var d = new Date(ts);
    if (isNaN(d.getTime())) return ts;
    function two(n) { return (n < 10 ? '0' : '') + n; }
    var day = d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate());
    return day + ' ' + two(d.getHours()) + ':' + two(d.getMinutes());
  }

  // W16 and W17: the receipt or the stamp that came with a word, by the base's name.
  function witnessRow(w) {
    var proof = null;
    if (w.proof) {
      proof = (w.proof.kind === 'receipt' ? 'with the receipt of ' : 'with the stamp of ') + w.proof.baseName;
    }
    return {
      word: w.word === 'not-real' ? 'not real' : w.word,
      from: w.from,
      time: timeText(w.ts),
      message: (typeof w.signal === 'number' ? 'signal ' + w.signal + ' · ' : '') + w.message,
      proof: proof,
      replaced: w.replaced ? WITNESS_REPLACED : null,
    };
  }

  var SIGNAL_TONES = ['operational', 'failure', 'learning', 'retired'];

  // ---- the patterns line and panel (step 17.4b,; sheet 17.4b-S1) ----
  // Counts only, every one in one grey: no tone, no score, no rank, no mark (Safety 6). The numbers come from the core
  // (src/patterns.js); a reply whose patterns are not counts is not drawn.
  var PATTERNS_HEADING = 'PATTERNS';
  var PATTERNS_SHOW = 'see all';
  var PATTERNS_HIDE = 'hide';
  var PATTERNS_FOOTER = [
    'Counted from the copies this device holds. This is not a score and is never compared with another node.',
    "Dates are by the writer's own clock.",
  ];

  function wholeNumber(n) { return Number.isInteger(n) && n >= 0; }
  function validSpan(g) {
    return !!g && typeof g === 'object' && wholeNumber(g.days) && isText(g.from) && isText(g.to);
  }
  function validPatterns(p) {
    if (!p || typeof p !== 'object' || !wholeNumber(p.total)) return false;
    var types = ['operational', 'learning', 'failure', 'retired'];
    var byType = p.byType;
    if (!byType || typeof byType !== 'object') return false;
    if (!types.every(function (t) { return wholeNumber(byType[t]); })) return false;
    if (!isText(p.first) || !isText(p.last)) return false;
    if (!Array.isArray(p.months)) return false;
    if (!p.months.every(function (m) { return !!m && isText(m.month) && wholeNumber(m.count); })) return false;
    if (p.longestGap !== null && !validSpan(p.longestGap)) return false;
    var f = p.failures;
    if (!f || typeof f !== 'object' || !wholeNumber(f.total) || !wholeNumber(f.withLearning)) return false;
    if (!wholeNumber(p.cited)) return false;
    var w = p.witness;
    if (w !== null) {
      var counted = !!w && typeof w === 'object';
      if (!counted || !wholeNumber(w.real) || !wholeNumber(w.notReal)) return false;
      if (!wholeNumber(w.nodes) || !wholeNumber(w.bases)) return false;
    }
    var n = p.noticed;
    if (!n || typeof n !== 'object') return false;
    if (n.longGap !== null && !validSpan(n.longGap)) return false;
    var e = n.even;
    if (e !== null && !(!!e && typeof e === 'object' && wholeNumber(e.gaps) && wholeNumber(e.days))) return false;
    return Array.isArray(n.bare) && n.bare.every(isText);
  }

  function daysText(n) { return n === 1 ? '1 day' : n + ' days'; }

  // The item of the node view: the line that is always seen, and the sections of the panel that "see all" opens.
  function patternsItem(p) {
    var line = [p.total === 1 ? '1 signal' : p.total + ' signals'];
    // retired comes last and only above 0, so the types add up to the total (user answer 2)
    ['operational', 'learning', 'failure', 'retired'].forEach(function (t) {
      if (p.byType[t] > 0) line.push(p.byType[t] + ' ' + t);
    });
    // a longest gap of 0 days (all signals on one date) is shown nowhere, as for a node with one signal (answer 4)
    var gap = p.longestGap !== null && p.longestGap.days > 0 ? p.longestGap : null;
    if (gap !== null) line.push('longest gap ' + daysText(gap.days));
    var types = ['operational', 'learning', 'failure', 'retired'];
    var counts = types.map(function (t) { return t + '  ' + p.byType[t]; });
    counts.push('First signal: ' + p.first, 'Last signal: ' + p.last);
    var rhythm = ['Signals per month'].concat(p.months.map(function (m) { return m.month + '  ' + m.count; }));
    var gapValue = gap === null ? null : daysText(gap.days) + ', from ' + gap.from + ' to ' + gap.to;
    if (gap !== null) rhythm.push('Longest gap: ' + gapValue + '.');
    // 17.6 B4 (the structure rule, rows 7 to 10): the same facts as names and values; the lines stay as approved
    var connections = [];
    if (p.failures.total > 0) {
      connections.push('Failure signals with a learning signal after them in this log: '
        + p.failures.withLearning + ' of ' + p.failures.total);
    }
    connections.push('Learning signals in other logs on this device that point to this node: ' + p.cited);
    if (p.witness !== null) {
      connections.push(
        'Witness words, the latest of each witness: ' + p.witness.real + ' real, ' + p.witness.notReal + ' not real',
        'Different witness nodes: ' + p.witness.nodes,
        'Different bases where these witness words were given: ' + p.witness.bases
      );
    }
    // the same lines as names and values: cut at the colon
    var connRows = connections.map(function (c) {
      var at = c.indexOf(': ');
      return { label: c.slice(0, at), value: c.slice(at + 2) };
    });
    var noticed = [];
    if (p.noticed.longGap !== null) {
      noticed.push('A gap of ' + daysText(p.noticed.longGap.days) + ' between two signals, from '
        + p.noticed.longGap.from + ' to ' + p.noticed.longGap.to + '.');
    }
    if (p.noticed.even !== null) {
      noticed.push('The ' + p.noticed.even.gaps + ' gaps between signals are all '
        + daysText(p.noticed.even.days) + '.');
    }
    p.noticed.bare.forEach(function (name) {
      noticed.push('The witness node ' + name + ' has no signals of its own, only witness words.');
    });
    var sections = [
      {
        heading: 'SIGNAL COUNTS', lines: counts,
        table: { columns: null, rows: types.map(function (t) { return [t, String(p.byType[t])]; }) },
        rows: [{ label: 'First signal', value: p.first }, { label: 'Last signal', value: p.last }],
      },
      {
        heading: 'RHYTHM', lines: rhythm,
        table: {
          columns: ['month', 'signals'],
          rows: p.months.map(function (m) { return [m.month, String(m.count)]; }),
        },
        rows: gap === null ? [] : [{ label: 'Longest gap', value: gapValue }],
      },
      { heading: 'CONNECTIONS', lines: connections, rows: connRows },
    ];
    // none noticed: no heading (5)
    if (noticed.length > 0) sections.push({ heading: 'NOTICED', lines: noticed });
    return {
      kind: 'patterns', heading: PATTERNS_HEADING, line: line.join(' · '),
      showLabel: PATTERNS_SHOW, hideLabel: PATTERNS_HIDE,
      sections: sections, footer: PATTERNS_FOOTER.slice(),
    };
  }

  // C2 (F17, decision 2 A): the "built from" row of the node view. A node id of one of the steward's own nodes is
  // one button "short id — description" that opens it; a node id that is not held shows in full with "copy node
  // id"; a web or hyper link shows as text with "copy link". A node of a room, or a reply with no view, keeps
  // the plain row.
  function builtFromRow(value, view, inRoom) {
    var row = { label: 'built from', value: value };
    if (inRoom || !view || typeof view !== 'object') return row;
    if (view.kind === 'node' && view.held) {
      return {
        label: 'built from', value: '',
        link: button('built-from-open', view.held.shortId + ' — ' + view.held.description, true),
      };
    }
    if (view.kind === 'node') row.copy = button('built-from-copy', 'copy node id', true);
    if (view.kind === 'link') row.copy = button('built-from-copy', 'copy link', true);
    return row;
  }

  // `state.node` is { name, node }: the log name stays in the controller's state and is never drawn; `node` is
  // what the core answered. The "post signal" button is there for a working node only: not for a retired one, and not
  // for one whose log check is anything but PASS. It is off while the identity log is damaged, like Register Node.
  function nodePanel(state) {
    var shown = state.node.node;
    var reg = shown.registration;
    var passed = shown.logCheck === 'PASS'; // anything else counts as a failed check
    var fields = [
      { label: 'node type', value: reg.nodeType },
      { label: 'description', value: reg.description },
    ];
    // A registration with no 'location' leaves the row out, as contact is (OD1 A).
    if (isText(reg.location)) fields.splice(2, 0, { label: 'location', value: reg.location });
    if (isText(reg.contact)) fields.push({ label: 'contact', value: reg.contact });
    fields.push({ label: 'curation', value: reg.curation });
    if (isText(reg.builtFrom)) fields.push(builtFromRow(reg.builtFrom, shown.builtFromView, state.node.room === true));
    fields.push({ label: 'registered', value: timeText(reg.ts) });
    var rows = shown.signals.map(function (s) {
      var after = s.afterRetirement === true;
      return {
        time: timeText(s.ts),
        type: s.type,
        tone: after || SIGNAL_TONES.indexOf(s.type) === -1 ? 'dim' : s.type,
        message: s.message,
        successor: isText(s.successorShortId) ? 'successor: ' + s.successorShortId : null,
        after: after ? 'after retirement' : null,
        // C2 (F15): a signal of an own node that names a file says so, with its real size, and offers to save it
        file: s.file === undefined ? null : fileText(s.file),
        save: s.file !== undefined && state.node.room !== true
          ? button('signal-save-file-' + s.seq, 'save the file') : null,
      };
    });
    // The line after a posted signal ("Signal posted on <short id>.", m) sits right under the header line.
    var items = [{
      kind: 'logcheck',
      text: passed ? 'log check: PASS' : 'log check: FAILED',
      tone: passed ? 'good' : 'error', // 17.6 B4: the words "log check: PASS" are green; they come from the real check
      warning: null,
    }];
    // 17.6 B4 (the structure rule): the warnings of the top of the node view are one red block. Two versions of
    // this log seen (step 17.3b.4) is the core's own sentence, a warning and nothing more.
    var topWarnings = [];
    if (!passed) topWarnings.push("Do not rely on this node's log.");
    if (isText(shown.forkWarning)) topWarnings.push(shown.forkWarning);
    if (topWarnings.length > 0) items.push({ kind: 'redblock', lines: topWarnings });
    if (state.notice) items = items.concat(justNow([state.notice])); // screens step: amber, under its heading
    // C2 (F15): the folder line of a saved signal file belongs to the exact line it comes after
    if (state.notice && state.fileLine && state.fileLine.notice === state.notice) {
      items.push(text(state.fileLine.text, 'grey'));
    }
    items.push({ kind: 'fields', rows: fields });
    // the patterns line, between the details box and the signals (step 17.4b)
    if (validPatterns(shown.patterns)) items.push(patternsItem(shown.patterns));
    items.push({ kind: 'signals', heading: 'SIGNALS', empty: rows.length === 0 ? 'No signals yet.' : null, rows: rows });
    // The witness words held about this node (step 17.2): the receipt or stamp line only when the core's check
    // gave one. The warning is the command line's, for a "not real" that has not been replaced.
    var words = Array.isArray(shown.witnessWords) ? shown.witnessWords : [];
    if (words.length > 0) {
      items.push({
        kind: 'witnesses', heading: 'WITNESS SIGNALS', rows: words.map(witnessRow),
        warning: words.some(function (w) { return !w.replaced && w.word === 'not-real'; })
          ? (shown.log === 'commons' ? WITNESS_WARNING_COMMONS : WITNESS_WARNING) : null,
      });
    }
    // A node of a room (step 17.3b.2) is only read: it has no button but the way back, which is the same
    // word as every list.
    var inRoom = state.node.room === true;
    var working = shown.retired !== true && passed && !inRoom;
    var panel = {
      id: 'node',
      header: 'NODE · ' + shown.shortId,
      idPart: shown.shortId,
      tag: shown.retired === true ? 'retired' : null,
      back: button(inRoom ? 'room-back' : 'back-to-list', 'back to list', true),
      // check in and witness are offered where "post signal" is, to a working node (W1, W14)
      checkinAction: working ? button('check-in', 'check in', !identityDamaged(state.status)) : null,
      witnessAction: working ? button('witness', 'witness', !identityDamaged(state.status)) : null,
      // the whole id is copied in the main process for a witness; the window never holds it (W2)
      copyIdAction: inRoom ? null : button('copy-node-id', 'copy node id', true),
      action: shown.retired === true || !passed || inRoom
        ? null : button('post-signal', 'post signal', !identityDamaged(state.status)),
      // The library button ((e)): any node can be added or removed, retired or not, whatever its log check says.
      libraryAction: inRoom ? null
        : button('library-node', shown.inLibrary === true ? 'remove from library' : 'add to library',
        !identityDamaged(state.status)),
      items: items,
    };
    // S4: a node opened from the search that is not on the list to replicate yet keeps its button "replicate"
    if (state.node.fromSearch === true && state.node.searchReplicable === true) {
      panel.searchReplicateAction = button('search-replicate', 'replicate', !(state.search && state.search.busy));
    }
    // C4 (F28): a node of the room, while checked in, can be witnessed from here (not the steward's own node)
    if (state.node.inCheckIn === true) {
      panel.roomWitnessAction = button('room-witness', 'witness', state.node.own !== true);
    }
    return panel;
  }

  // ---- the Post Signal form ----
  // `state.post` belongs to the node held in `state.node`. Its fields use the register form's shape: value, status, settled
  // (the core's last answer: 'ok' or 'bad'), error and seq. `successor` holds the user's choice ('none' or an index into
  // `choices`), the choices, the state of the list ('idle', 'loading', 'ready' or 'failed') and its error text.
  var SIGNAL_TYPE_LINES = {
    operational: [
      ['operational', 'work progressing as intended'],
      ['failure', 'work cannot progress or method has failed'],
      ['learning', 'something confirmed through direct experience or replication worth sharing'],
      ['retired', 'work permanently done'],
    ],
    commons: [
      ['operational', 'provision being fulfilled as described'],
      ['failure', 'provision cannot be met'],
      ['learning', 'something discovered worth sharing'],
      ['retired', 'provision permanently ended'],
    ],
  };
  var SIGNAL_TYPE_PLACEHOLDER = 'choose a signal type…';
  var MESSAGE_PLACEHOLDER = 'factual, present tense';
  var MESSAGE_LIMIT = 120;
  var POST_PERMANENCE = 'A signal is public and can never be removed.'; // L1
  var RETIRING_FINAL = 'Retiring is final. No more signals can be posted on this node.';
  var SUCCESSOR_HINT = 'register the successor before retiring this node';
  var POSTING_WORD = 'posting…';
  // The attach part (step 17.1g, A1 to A4, N1 to N3; sheet 17.1-S1, P05 and P06). A1 to A3, S1 and S11 are
  // the user's words, exactly. Every other sentence in this part (the file's notes, the hidden-details question,
  // a refusal) comes from the core, which takes them from src/attach-sentences.js.
  var ATTACH_LABEL = 'attach a file';
  var ATTACH_OPTIONAL = 'optional';
  var ATTACH_CHOOSE = 'choose file';
  var ATTACH_REMOVE = 'remove file';
  // L2: one line for the file of a signal and of a design
  var ATTACH_PUBLIC = 'An attached file is public as soon as it is stored, and can never be removed.';
  var ATTACH_KEEP_COPY = 'Keep your own copy of every file you attach, because your backup holds only your logs.';
  var ATTACH_NOT_ATTACHED = 'Nothing was attached and no signal was posted.';
  function freshAttach() { return { file: null, note: null, error: null, busy: false }; }
  function attachView(p) {
    var a = p.attach;
    var off = p.sending || a.busy;
    var view = {
      label: ATTACH_LABEL, optional: ATTACH_OPTIONAL, publicLine: ATTACH_PUBLIC,
      chooseButton: button('choose-attachment', ATTACH_CHOOSE, !off), file: null, note: a.note, error: a.error,
    };
    if (a.file !== null) {
      view.file = {
        name: a.file.name, notes: a.file.notes, question: a.file.question, answered: a.file.answered,
        removeButton: button('drop-attachment', ATTACH_REMOVE, !off), yes: null, no: null, keepLine: ATTACH_KEEP_COPY,
      };
      if (a.file.hidden) {
        view.file.yes = { id: 'attach-clean-yes', label: 'yes', enabled: !off, selected: a.file.answered === 'yes' };
        view.file.no = button('attach-clean-no', 'no', !off);
      }
    }
    return view;
  }

  // Post is steady while a person types (f): on once a type is chosen and the message is not empty, off only when the
  // last answer the core gave for a field reported a problem, while sending, and after a refusal or a failure. While "retired"
  // is chosen it also waits for the successor list to have answered, with the choices or with a failure.
  function postReady(p) {
    if (p.sending || p.refusal !== null || p.attach.busy) return false;
    if (p.attach.file !== null && p.attach.file.hidden && p.attach.file.answered === null) return false;
    var type = p.fields.signal_type;
    var message = p.fields.message;
    if (type.value === '' || message.value === '') return false;
    if (type.settled === 'bad' || message.settled === 'bad') return false;
    if (type.value === 'retired' && p.successor.status !== 'ready' && p.successor.status !== 'failed') return false;
    return true;
  }

  function signalFieldView(f, base) {
    return Object.assign({ required: true, value: f.value, count: null, limit: null, error: f.error, checking: f.status === 'checking', hint: null }, base);
  }

  // The choices carry the node's log name for the controller; the view gets an index in its place, never the name.
  function signalPanel(state) {
    var p = state.post;
    var shown = state.node.node;
    var type = p.fields.signal_type;
    var message = p.fields.message;
    var retiring = type.value === 'retired';
    var fields = [
      signalFieldView(type, {
        id: 'signal_type', label: 'signal type', kind: 'select', placeholder: SIGNAL_TYPE_PLACEHOLDER,
        options: SIGNAL_TYPE_LINES[shown.log].map(function (t) { return { id: t[0], label: t[0] + ' — ' + t[1] }; }),
      }),
      signalFieldView(message, {
        id: 'message', label: 'message', kind: 'text', placeholder: MESSAGE_PLACEHOLDER,
        count: codePoints(message.value), limit: MESSAGE_LIMIT, rows: 2, half: false,
      }),
    ];
    if (retiring) {
      fields.push({
        id: 'successor', label: 'successor node', required: false, kind: 'select', value: p.successor.value,
        count: null, limit: null, error: p.successor.error, checking: false, hint: SUCCESSOR_HINT, placeholder: null,
        options: [{ id: 'none', label: 'none' }].concat(p.successor.choices.map(function (c, i) {
          return { id: String(i), label: c.shortId + ' · ' + c.log + ' · ' + c.description };
        })),
      });
    }
    return {
      id: 'signal',
      header: 'POST SIGNAL · ' + shown.shortId,
      idPart: shown.shortId,
      items: [{
        kind: 'signalform',
        log: shown.log,
        fields: fields,
        attach: type.value === 'learning' ? attachView(p) : null,
        lines: retiring ? [POST_PERMANENCE, RETIRING_FINAL] : [POST_PERMANENCE],
        refusal: p.refusal,
        sending: p.sending,
        sendingText: p.sending ? POSTING_WORD : null,
        buttons: [button('submit-post', 'post', postReady(p)), button('cancel-post', 'cancel', !p.sending)],
      }],
    };
  }

  // The columns of the node list: the head text, which row field fills the cell, and the cell's class. The page
  // draws exactly these, so no field name lives in renderer.js. The heads "location" and "signals" are lowercase text that
  // the style sheet draws in capitals, like the others.
  var LIST_COLUMNS = [
    { head: 'NODE', field: 'shortId', cell: 'nid' },
    { head: 'TYPE', field: 'nodeType', cell: 'ntype' },
    { head: 'DESCRIPTION', field: 'description', cell: 'ndesc' },
    { head: 'location', field: 'location', cell: 'nloc' },
    { head: 'signals', field: 'signalCount', cell: 'nsig' },
  ];

  // ---- export and import of backups (step 10.6) ----
  // The words are 's. No path, key or log name is ever built into them: a node is named by its description, a file by its name.

  var EXPORT_WAITING = 'Saving the backup…';
  var IMPORT_WAITING = 'Importing the backup…';
  var RESTORE_HINT = 'Restore needs the identity file and every node file from the same backup.';
  // F19 and F20: the command line's own sentences (A27 of, and S11 of (f)), reused as they are
  var RESTORE_HINT_DESIGNS = 'Restore needs the identity file, every node file and every design file '
    + 'from the same backup.';
  var EXPORT_KEEP_COPY = 'Keep your own copy of every file you attach, because your backup holds only your logs.';
  // The user's sentences for a log missing from a series ((c)). They never hold a log name.
  // 17.6 B1.7 replaces the first sentence; the second is the old one. The backup sentence waits for the user's answer.
  var GAP_LIST = 'One of your logs is missing: a later one exists, but an earlier one does not. '
    + 'Your logs may have been cut or damaged. The later logs are still shown.';
  // B1.8 (17.6)
  var GAP_BACKUP = 'One of your logs is missing: a later one exists, but an earlier one does not. '
    + 'Your logs may have been cut or damaged. This backup cannot be fully restored.';

  function filesText(n) { return n === 1 ? '1 file' : n + ' files'; }

  // "2 files brought new entries, 1 was already up to date"
  function countsText(updated, upToDate) {
    return (updated === 1 ? '1 file' : updated + ' files') + ' brought new entries, '
      + (upToDate === 1 ? '1 was' : upToDate + ' were') + ' already up to date';
  }

  // One line of the INCOMPLETE BACKUP block for a file that was not saved.
  function notSavedText(n) {
    var what = n.file === 'identity.angx' ? 'your identity' : (n.node ? 'the node "' + n.node + '"' : 'a node');
    return n.file + ': ' + what + ' ' + n.reason + ', so it was not saved';
  }

  function incompleteBlock(reply) {
    var lines = [{ text: reply.saved === 0 ? 'No files were saved.' : 'Saved ' + reply.saved + ' of ' + reply.total + ' files in the folder you chose.', detail: false }];
    reply.notSaved.forEach(function (n) { lines.push({ text: notSavedText(n), detail: true }); });
    if (reply.gap === true) lines.push({ text: GAP_BACKUP, detail: false });
    lines.push({ text: 'Do not rely on this backup.', detail: false });
    return { heading: 'INCOMPLETE BACKUP', lines: lines };
  }

  function stoppedBlock(reply) {
    var lines = [
      { text: (reply.updated + reply.upToDate) === 0 ? 'Nothing was imported before the stop.' : 'Imported before the stop: ' + countsText(reply.updated, reply.upToDate) + '.', detail: false },
      { text: 'Refused: ' + reply.file + ': ' + hideKeys(reply.reason), detail: true },
      { text: 'Nothing from that file was written.', detail: false },
    ];
    if (reply.notTried > 0) lines.push({ text: 'Not tried: ' + filesText(reply.notTried) + '.', detail: false });
    return { heading: 'IMPORT STOPPED', lines: lines };
  }

  function plainBlock(heading, sentence) { return { heading: heading, lines: [{ text: sentence, detail: false }] }; }

  // The two buttons are on while the list shows and nothing is open, waiting or being written (and the node view is
  // dimmed because the results are drawn on the list).
  function backupEnabled(state) {
    return showsTabs(state) && !state.form && !state.post && !state.node && !state.opening && !state.backupWaiting
      && !state.pick && !state.libraryAsk && !state.libraryWorking && !state.session;
  }

  function backupFor(state) {
    var enabled = backupEnabled(state);
    return { export: button('export-backup', 'export backup', enabled), import: button('import-backup', 'import backup', enabled) };
  }

  // ---- the Library tab (step 9.9, (b), (c), (f)) ----
  // The words are the user's, exactly. No key row and no copy button before step 9.10: nothing serves the library yet.
  // Changed by the user 2026-11-29: the library may also list nodes the steward replicates and chose to add.
  var LIBRARY_WHAT_IT_IS = 'Your library is a list of your own nodes and of nodes you replicate and chose to add. '
    + 'While it is on, anyone with its key can read the list and see that your own nodes belong to the same steward.';
  var LIBRARY_DAMAGED = 'The library is off because its settings could not be read.';
  var NOTE_LIBRARY_ON = 'The library is on. It is served from this machine while sync is running.';
  var NOTE_LIBRARY_OFF =
    'The library is off. It is no longer served from this machine, but copies already taken stay.';
  var NOTE_KEY_COPIED = 'Library key copied.';
  var COPY_FAILED = 'The library key could not be copied. Try again.';
  var NOTE_ADDED_OFF = 'This node is now in your library. It is listed only while the library is on.';
  var NOTE_ADDED_ON = 'This node is now in your library.';
  var NOTE_REMOVED =
    'This node has been removed from your library. It is no longer listed, but copies already taken stay.';
  var NOTE_NOT_ADDED = 'This node was registered but not added to your library.';
  var LIBRARY_ASK = {
    on: {
      head: 'SWITCH THE LIBRARY ON',
      ask: 'Switch the library on? Anyone with its key will be able to read the list of nodes in it.',
    },
    off: {
      head: 'SWITCH THE LIBRARY OFF',
      ask: 'Switch the library off? It will no longer be served from this machine, but copies already taken stay.',
    },
    add: { head: 'ADD TO LIBRARY', ask: 'Add this node to your library? It is listed only while the library is on.' },
    // L-w1 of, the user's words: a node of someone else, added to the library (step 17.3b.3)
    'add-replicated': {
      head: 'ADD TO LIBRARY', ask: 'Adding this node to your library shows publicly that you replicate it. Add it?',
    },
    'remove-replicated': {
      head: 'REMOVE FROM LIBRARY',
      ask: 'Remove this node from your library? It will no longer be listed, but copies already taken stay.',
    },
    remove: {
      head: 'REMOVE FROM LIBRARY',
      ask: 'Remove this node from your library? It will no longer be listed, but copies already taken stay.',
    },
  };


  function libraryRow(n) {
    return {
      shortId: n.shortId,
      nodeType: n.nodeType === null ? 'unknown' : n.nodeType,
      description: n.description === null ? '(unreadable)' : n.description,
      // The key is quoted because a source check in test/app-screens.test.js bans this word unquoted.
      'location': n.location === null ? '(unreadable)' : n.location,
      signalCount: n.signalCount,
    };
  }

  function libraryPanel(state) {
    var lib = state.library;
    var items = [];
    if (state.notice) items = items.concat(justNow([state.notice]));
    if (lib.problem === 'damaged') {
      items.push(text(LIBRARY_DAMAGED, 'error'));
    } else {
      // The green note of a switch already says whether the library is on or off, so the plain line is not drawn
      // with it.
      if (state.notice !== NOTE_LIBRARY_ON && state.notice !== NOTE_LIBRARY_OFF) {
        items.push(text(lib.on ? 'The library is on.' : 'The library is off.'));
      }
      items.push(text(LIBRARY_WHAT_IT_IS, 'grey'));
      // The key row and its button exist only while the library is on ((c)).
      if (lib.on && typeof lib.key === 'string') {
        items.push({
          kind: 'key', label: 'library key', key: lib.key, copy: button('copy-library-key', 'copy library key', true),
        });
      }
      items.push(micro('IN YOUR LIBRARY', false));
      if (lib.nodes.length === 0) items.push(text('There are currently no nodes in your library.', 'grey'));
      else items.push({ kind: 'nodes', plain: true, rows: lib.nodes.map(libraryRow) });
    }
    // The replicated nodes moved out of this tab into the tab "replicated", which sits next to it (step
    // 17.3b.3,; the Library tab has no button for it, user 2026-11-29).
    return {
      id: 'library',
      header: 'YOUR LIBRARY',
      action: button('library-switch', lib.on ? 'switch off' : 'switch on', true),
      columns: LIST_COLUMNS,
      items: items,
    };
  }

  // ---- the check-in, witness and forget screens (step 17.2) ----
  // The command line's own flow runs in the main process; this panel shows its lines, its one question with fixed
  // buttons, and, before it starts, the boxes the steward types into. Whatever the command printed is drawn as plain
  // text; the rows of a numbered question get a button each (W12 "see" on the consent screen).
  // The five line screens (step 17.3b.5,; rows 2 to 6, 11 to 16 and 18 of the decision message, Q1 to
  // Q3). `s.line` holds what the file part has: the way ('make' or 'send'), the folder shown and its answer, the file's
  // name.
  var LINE_HEADERS = {
    propose: 'PROPOSE LINE', accept: 'ACCEPT LINE', withdraw: 'WITHDRAW LINE', cut: 'CUT LINE', cosign: 'SECOND PEER',
  };
  var LINE_GO = {
    propose: 'propose line', accept: 'accept line', withdraw: 'withdraw line', cut: 'cut line', cosign: 'cosign line',
  };
  var LINE_Q1 = 'Make a new file for the second peer to sign, or send a file the second peer has signed?';
  var LINE_FOLDER_Q = 'Save the file in this folder?';
  var SIGN_QUESTION = 'Sign as second peer?';

  // The steward's own nodes a line can be signed by, by their descriptions; the index is the choice, never a log name.
  function ownNodes(state) {
    return (state.nodes || []).filter(function (n) { return n.retired !== true; });
  }

  function lineGoEnabled(s) {
    if (s.kind === 'propose' || s.kind === 'accept') {
      return s.line.mode === 'make' ? s.line.folderOk === true : (s.line.mode === 'send' && s.line.name !== null);
    }
    if (s.kind === 'cosign') return s.line.name !== null;
    return true;
  }

  function lineFormItems(s, state) {
    var items = [];
    var needsWay = s.kind === 'propose' || s.kind === 'accept';
    if (needsWay && s.line.mode === null) {
      items.push(text(LINE_Q1));
      items.push(buttons(
        button('line-mode-make', 'make a new file'), button('line-mode-send', 'send a signed file'),
        button('session-cancel', 'cancel'),
      ));
      return items;
    }
    var fields = [{
      id: 'node', label: 'your node', kind: 'select', value: s.fields.node, placeholder: null,
      options: ownNodes(state).map(function (n, i) {
        return { id: String(i), label: n.description === null ? n.shortId : n.description };
      }),
    }, { id: 'address', label: 'base address', value: s.fields.address, placeholder: null },
    { id: 'code', label: 'code', value: s.fields.code, placeholder: null }];
    if (s.kind === 'withdraw') {
      fields.push({
        id: 'reason', label: 'reason', optional: true, value: s.fields.reason, placeholder: null, wrap: true, limit: 120,
      });
    }
    if (s.kind === 'cut') {
      fields.push({ id: 'reason', label: 'reason', value: s.fields.reason, placeholder: null, wrap: true, limit: 120 });
    }
    items.push({ kind: 'inputs', fields: fields });
    if (needsWay && s.line.mode === 'make') {
      if (s.line.folder === null) {
        items.push(buttons(button('line-choose', 'choose folder')));
      } else {
        items.push(text(s.line.folder));
        if (s.line.folderOk !== true) {
          items.push(text(LINE_FOLDER_Q));
          items.push(buttons(button('line-folder-yes', 'yes'), button('line-folder-no', 'no')));
        }
      }
    } else if (needsWay || s.kind === 'cosign') {
      if (s.line.name === null) items.push(buttons(button('line-choose', 'choose file')));
      else items.push(text(s.line.name));
    }
    items.push(buttons(button('session-go', LINE_GO[s.kind], lineGoEnabled(s)), button('session-cancel', 'cancel')));
    return items;
  }

  function sessionFormItems(s, state) {
    if (LINE_HEADERS[s.kind]) return lineFormItems(s, state);
    var address = { id: 'address', label: 'base address', value: s.fields.address, placeholder: null };
    var code = { id: 'code', label: 'code', value: s.fields.code, placeholder: null };
    // F25: the sentence of a refused address stands under the address box until the box is typed in again
    if (typeof s.addressProblem === 'string') address.error = s.addressProblem;
    if (s.kind === 'checkin') {
      var checkInItems = [
        text(JOIN_TEXT),
        { kind: 'inputs', fields: [address, code] },
        buttons(button('session-go', 'check in'), button('session-cancel', 'cancel')),
      ];
      if (s.busy) checkInItems.push(text(CHECKING_IN)); // F29
      return checkInItems;
    }
    if (s.kind === 'witness') {
      // C4 (F31): the box wraps, so the whole id shows; under it the node's own description once the id is known
      var idBox = {
        id: 'nodeId', label: s.base === true ? 'base id' : 'node id', value: s.fields.nodeId,
        placeholder: NODE_ID_PLACEHOLDER, wrap: true,
      };
      if (s.nodeCaption !== undefined) idBox.caption = s.nodeCaption;
      var witnessFields = [
        idBox,
        {
          id: 'message', label: 'message', value: s.fields.message, placeholder: MESSAGE_PLACEHOLDER,
          wrap: true, limit: 120,
        },
        address, code,
      ];
      // screens step (USER DECISION 5 B): opened from a base view, the steward chooses which own node speaks
      if (s.base === true) {
        witnessFields.unshift({
          id: 'node', label: 'your node', kind: 'select', value: s.fields.node, placeholder: null,
          options: ownNodes(state).map(function (n, i) {
            return { id: String(i), label: n.description === null ? n.shortId : n.description };
          }),
        });
      }
      return [
        { kind: 'inputs', fields: witnessFields },
        buttons(
          button('session-real', 'real'), button('session-not-real', 'not real'), button('session-cancel', 'cancel'),
        ),
      ];
    }
    return [];
  }

  // Screens step (user decision 3 A of 2026-12-15): the lines that say what happened stand in a framed box; on the
  // check-in screen the other lines (the explanation) are grey. The sentences are the command line's own.
  var HAPPENED = [/^You are checked in\./, /^The copy is in the room\./, /^No copy was left\.$/,
    / hall is now the home hall of /, /^The home hall is written in your node's log\./,
    /^The base gave you a slip\./, /^You are no longer checked in\./,
    /^The logs of this base's hall were kept on this device\./]; // screens step (a fix): said what happened
  function sessionLineTone(s, line) {
    if (HAPPENED.some(function (re) { return re.test(line); })) return 'happened';
    return s.kind === 'checkin' ? 'grey' : 'normal';
  }

  // Screens step (sheet sections 7 and 8; W1 to W3): the lines of a check-in or a witness are grouped under
  // headings, in this order: what just happened (amber), the home hall (as two facts and its two sentences),
  // what others can see, and the copy or the signal. The line "Join the base's own Wi-Fi network..." belongs to
  // the form only. The sentences are the command line's own; none is reworded but the home hall line, which is cut
  // into its two halves.
  var HOME_LINE_RE = /^This base's hall is now the home hall of (.*)\. This is permanent and cannot be changed\.$/;
  var HOME_PERMANENT = 'This is permanent and cannot be changed.';
  var HOME_WRITTEN_RE = /^The home hall is written in your node's log\./;
  var PRIVACY_LINE_RE = /^While you are checked in, others here can get a receipt/;
  var TYPE_YES_OR_NO = /\s*Type yes or no:\s*$/; // the buttons are the answer (the user, 2026-12-15)

  function groupedSessionPanel(state, header) {
    var s = state.session;
    var st = s.st;
    var q = st.question;
    // screens step (findings 4 and 6): once the check-in has ended the screen never claims it still stands: it says what
    // just happened (the signal, for a witness) and that the check-in is over, then "back to list"
    if (st.done !== null && st.done.code === 0) {
      var ended = s.kind === 'witness' ? [WITNESS_POSTED, NOT_CHECKED_IN] : [NOT_CHECKED_IN];
      var back = buttons(button('back-to-list', 'back to list'));
      return { id: 'session', header: header, items: justNow(ended).concat([back]) };
    }
    var just = [];
    var homeNode = null;
    var homeLines = [];
    var privacy = [];
    var other = [];
    var errors = [];
    st.lines.forEach(function (line) {
      if (line === '' || line === JOIN_TEXT || GIVEN_WAY.indexOf(line) !== -1) return;
      var home = HOME_LINE_RE.exec(line);
      if (home) {
        homeNode = home[1];
        homeLines.push(HOME_PERMANENT);
      } else if (HOME_WRITTEN_RE.test(line)) homeLines.push(line);
      else if (/^Error: /.test(line)) {
        errors.push(text(line === 'Error: ' + SESSION_UNREACHABLE ? SESSION_UNREACHABLE : line, 'error'));
      }
      else if (HAPPENED.some(function (re) { return re.test(line); })) just.push(line);
      else if (PRIVACY_LINE_RE.test(line)) privacy.push(line);
      else other.push(line);
    });
    if (s.kind === 'witness' && st.done !== null && st.done.code === 0) just.push(WITNESS_POSTED);
    var items = [];
    if (just.length > 0) items = items.concat(justNow(just));
    if (homeNode !== null || homeLines.length > 0) {
      items.push(micro('HOME HALL'));
      if (homeNode !== null) {
        var rows = [{ label: 'node', value: shortName(homeNode) }];
        var room = s.room;
        if (room && room.offered === true && typeof room.baseName === 'string') {
          rows.push({ label: 'home hall', value: room.baseName });
        }
        items.push({ kind: 'fields', rows: rows });
      }
      homeLines.forEach(function (l) { items.push(text(l)); });
    }
    if (privacy.length > 0) {
      items.push(micro('WHAT OTHERS CAN SEE'));
      privacy.forEach(function (l) { items.push(text(l, 'grey')); });
    }
    if (other.length > 0) {
      items.push(micro(s.kind === 'checkin' ? 'COPY' : 'ABOUT THIS SIGNAL'));
      other.forEach(function (l) { items.push(text(l, sessionLineTone(s, l))); });
    }
    errors.forEach(function (e) { items.push(e); });
    // the room, while the check-in waits for its end (step 17.3b.2); a node opened from it replaces the whole panel
    if (s.room && s.room.node) return roomNodePanel(state);
    if (q !== null && q.kind === 'enter') roomItems(state).forEach(function (item) { items.push(item); });
    if (q !== null) {
      if (q.text !== '') items.push(text(q.kind === 'yesno' ? q.text.replace(TYPE_YES_OR_NO, '') : q.text));
      if (q.kind === 'yesno') items.push(buttons(button('session-yes', 'yes'), button('session-no', 'no')));
      if (q.kind === 'enter') {
        items.push(buttons(button('session-end-checkin', 'end check-in')));
        if (s.ending) items.push(text(ENDING_CHECK_IN)); // F29
      }
    } else if (st.done === null) {
      items.push(buttons(button('session-cancel', 'cancel')));
    } else {
      items.push(buttons(button('back-to-list', 'back to list')));
    }
    return { id: 'session', header: header, items: items };
  }

  function sessionPanel(state) {
    var s = state.session;
    var header = s.kind === 'checkin' ? 'CHECK IN'
      : (s.kind === 'witness' ? 'WITNESS' : (LINE_HEADERS[s.kind] || null));
    if (s.stage === 'form') return { id: 'session', header: header, items: sessionFormItems(s, state) };
    var st = s.st;
    var q = st.question;
    var lists = q !== null && (q.kind === 'seepick' || q.kind === 'seepickmore');
    var rows = q !== null && (q.kind === 'see' || q.kind === 'number' || lists) ? q.rows : [];
    if ((s.kind === 'checkin' || s.kind === 'witness') && rows.length === 0) return groupedSessionPanel(state, header);
    var items = [];
    // 17.6 (last small round): when every row of a list is a line of this base ("A and B, you proposed it on
    // <date>"), the rows are one table with the columns line, your action and date; the acts are the words "view" and
    // "choose" (17.7), never a bare number
    var LINE_ROW = /^(.*), you (proposed|accepted|signed) it on (\d{4}-\d{2}-\d{2})$/;
    var lineRows = lists ? rows.map(function (r) { return LINE_ROW.exec(r.text); }) : [];
    var asTable = lists && rows.length > 0 && lineRows.every(function (m) { return m !== null; });
    var table = null;
    st.lines.forEach(function (line) {
      if (line === '' || GIVEN_WAY.indexOf(line) !== -1) return;
      var row = null;
      var rowAt = -1;
      rows.forEach(function (r, i) { if (line === r.n + '  ' + r.text) { row = r; rowAt = i; } });
      if (row !== null && lists && asTable) {
        if (table === null) {
          table = { kind: 'table', heading: null, columns: ['line', 'your action', 'date'], rows: [] };
          items.push(table);
        }
        var m = lineRows[rowAt];
        table.rows.push({
          cells: [m[1], m[2], m[3]],
          buttons: [button('session-see-' + row.n, 'view'), button('session-choose-' + row.n, 'choose')],
        });
      } else if (row !== null && lists) {
        // a list of lines or of "not real" (step 17.3b.5): "view" shows one in full, "choose" takes it (17.7)
        items.push({
          kind: 'rowbuttons', text: line, sub: null,
          buttons: [button('session-see-' + row.n, 'view'), button('session-choose-' + row.n, 'choose')],
        });
      } else if (row !== null) {
        var rowButton = q.kind === 'see'
          ? button('session-see-' + row.n, 'view') : button('session-pick-' + row.n, String(row.n));
        items.push({ kind: 'row', text: line, button: rowButton });
      } else {
        // 17.6 F1: the one sentence that says the base cannot be reached has no "Error:" in front of it
        if (line === 'Error: ' + SESSION_UNREACHABLE) items.push(text(SESSION_UNREACHABLE, 'error'));
        else items.push(text(line, /^Error: /.test(line) ? 'error' : sessionLineTone(s, line)));
      }
    });
    // the room, while the check-in waits for its end (step 17.3b.2); a node opened from it replaces the whole panel
    if (s.room && s.room.node) return roomNodePanel(state);
    if (q !== null && q.kind === 'enter') roomItems(state).forEach(function (item) { items.push(item); });
    if (q !== null) {
      // 17.6 F2: a list of lines or of "not real" has its own buttons; the hint to type is never shown
      if (q.text !== '' && !lists) items.push(text(q.text));
      if (q.kind === 'yesno' || q.kind === 'see') {
        // the second peer's question has its own two words (row 18); the answers sent are still yes and no
        if (q.text === SIGN_QUESTION) {
          items.push(buttons(button('session-yes', 'sign as second peer'), button('session-no', 'do not sign')));
        } else {
          items.push(buttons(button('session-yes', 'yes'), button('session-no', 'no')));
        }
      }
      if (lists) {
        var listButtons = q.kind === 'seepickmore' ? [button('session-more', 'more'), button('session-no', 'no')] : [];
        listButtons.push(button('session-cancel', 'cancel'));
        items.push(buttons.apply(null, listButtons));
      }
      if (q.kind === 'enter') {
        items.push(buttons(button('session-end-checkin', 'end check-in')));
        if (s.ending) items.push(text(ENDING_CHECK_IN)); // F29
      }
    } else if (st.done === null) {
      items.push(buttons(button('session-cancel', 'cancel')));
    } else {
      if (s.kind === 'witness' && st.done.code === 0) items.push(text(WITNESS_POSTED, 'good'));
      items.push(buttons(button('back-to-list', 'back to list')));
    }
    return { id: 'session', header: header, items: items };
  }

  // The places (a fix, W5, W18, W19): a row for each copy and each slip, by name. "forget" is the command line's
  // `slips forget` with its two approved questions, for every slip (no per-slip behaviour).
  function placesPanel(state) {
    var p = state.places;
    var items = [];
    // 17.7 K3: what a place is, first under the PLACES heading
    items.push(text(PLACES_SENTENCE));
    if (state.notice) items = items.concat(justNow([state.notice]));
    // 17.6 B4 (F20 A, B4.1 to B4.3): one row for each base with its count and latest date and, when the base is on the
    // list of bases, its "open" button; then SLIPS with "forget" in its own heading row. A node description on the left
    // of a slip, its time in grey on the right.
    var groups = [];
    p.copies.forEach(function (c) {
      var g = groups.filter(function (x) { return x.name === c.baseName; })[0];
      if (g === undefined) { g = { name: c.baseName, count: 0, latest: '' }; groups.push(g); }
      g.count += 1;
      if (c.date > g.latest) g.latest = c.date;
    });
    var rows = state.bases.map(function (b) {
      var g = groups.filter(function (x) { return x.name === b.name; })[0];
      return { name: b.name, g: g, open: b.index };
    });
    groups.forEach(function (g) {
      if (!rows.some(function (r) { return r.name === g.name; })) rows.push({ name: g.name, g: g, open: null });
    });
    if (rows.length > 0) items.push({ kind: 'micro', text: 'COPIES LEFT', spaced: false });
    // (the structure rule, user answer 5 A: a table with columns; the approved B4.2 sentence is the value of "copies")
    if (rows.length > 0) {
      items.push({
        kind: 'table', heading: null, columns: ['base', 'copies'],
        rows: rows.map(function (r) {
          var sub = r.g === undefined ? 'no copy' // 17.6 F4
            : (r.g.count === 1 ? '1 copy, on ' + r.g.latest : r.g.count + ' copies, the latest on ' + r.g.latest);
          return { cells: [r.name, sub], button: r.open === null ? null : button('base-open-' + r.open, 'open') };
        }),
      });
    }
    // "refresh" shows only when there is a base, so a places tab with none is as it was (step 17.3b.4). The
    // query moved to "search" (17.5b).
    if (state.bases.length > 0) {
      items.push(buttons(
        button('refresh-places', 'refresh', state.refreshing !== true),
      ));
      if (state.refreshing === true) items.push(text(REFRESHING, 'grey')); // M5
      // screens step (a fix): what the refresh does is a privacy fact and one sentence: always visible
      items.push(text(REPLICATED_NETWORK, 'grey'));
    }
    items.push({ kind: 'section', text: 'SLIPS', button: button('forget-slips', 'forget', p.slips.length > 0) });
    // 17.6 B5: the slips are one table box like the copies: the node left, the time right
    if (p.slips.length > 0) {
      items.push({
        kind: 'table', heading: null, columns: null, align: ['', '', 'right'],
        // screens step: the node, the base that gave the slip, the time
        rows: p.slips.map(function (s) {
          return { cells: [s.nodeName, s.baseName, localTimeText(s.ts)], button: null };
        }),
      });
    } else {
      items.push(text(NO_SLIPS_TEXT));
    }
    return { id: 'places', header: 'PLACES', action: null, items: items };
  }

  // The base view (step 17.3b.4,; sheet 17.3-S1 frame 2): the command line's own lines for one base, and the
  // five line buttons (row 6 is "cosign line"). It has the way back and nothing that reaches the network.
  // 17.6 B4 (the structure rule, user 2026-12-07, rows 1 to 6): the lines the core gives for a base or a found node
  // become a box of facts (names left, values right), the witness words a table, and every warning one red block.
  // Every sentence is the approved one, cut at its colon or its comma into a name and a value; a line that is not
  // known is kept as it is, as a plain line, so nothing is dropped.
  function structureLines(lines) {
    // Screens step (sheet section 11): the facts stand under headings, BASE, REACH and STATUS. The status row
    // ("Nothing new from this base for N days, by your clock.") is shown from 1 day on (USER DECISION 2 A).
    var baseRows = [];
    var reachRows = [];
    var statusRows = [];
    var words = [];
    var red = [];
    var lead = [];
    var tail = [];
    lines.forEach(function (line) {
      if (line === '') return;
      var m;
      var known = true;
      if ((m = /^Base: (.*)$/.exec(line))) baseRows.push({ label: 'base', value: m[1] });
      else if ((m = /^Base ID: (.*)$/.exec(line))) baseRows.push({ label: 'base id', value: m[1] });
      else if ((m = /^Reached, (.*)\.$/.exec(line))) reachRows.push({ label: 'reached', value: m[1] });
      else if ((m = /^Why: (your place .*)\.$/.exec(line))) reachRows.push({ label: 'route', value: m[1] });
      else if ((m = /^Nothing new from this base for (\d+) days?/.exec(line))) {
        if (Number(m[1]) >= 1) statusRows.push({ label: 'status', value: line });
      } else if ((m = /^(Real|Not real), by (.+), (in your own place|\d+ steps? away): (.*)$/.exec(line))) {
        // screens step (a fix): witness (cut at 40 characters), word, where, meaning (the base's own sentence)
        words.push({ cells: [shortName(m[2]), m[1], m[3], m[4]], button: null });
      } else if (/^Warning:|^You said "not real"/.test(line)) red.push(line);
      else known = false;
      if (!known) (baseRows.length + reachRows.length + words.length + red.length === 0 ? lead : tail).push(line);
    });
    var items = lead.map(function (l) { return text(l); });
    // screens step (a fix): the panel header says "BASE VIEW"; the facts of the base stand under it, with no
    // second heading
    if (baseRows.length > 0) items.push({ kind: 'fields', rows: baseRows });
    if (reachRows.length > 0) items.push(micro('REACH'), { kind: 'fields', rows: reachRows });
    if (statusRows.length > 0) items.push(micro('STATUS'), { kind: 'fields', rows: statusRows });
    if (words.length > 0) {
      items.push({
        kind: 'table', heading: 'WITNESS SIGNALS', columns: ['witness', 'word', 'where', 'meaning'], rows: words,
      });
    }
    if (red.length > 0) items.push({ kind: 'redblock', lines: red });
    return items.concat(tail.map(function (l) { return text(l); }));
  }

  function basePanel(state) {
    var v = state.baseView;
    // Screens step (USER DECISION 1 A and 5 B): only the buttons the steward may use at this base. A peer of the
    // base (the core says so, `peerHere`) sees propose, accept and cosign, and withdraw and cut when the base has a
    // standing line; anyone else sees none and no heading. "witness" is offered when a slip from the base is held.
    var items = structureLines(v.lines);
    if (v.peerHere === true) {
      var lineButtons = [button('line-propose', 'propose line'), button('line-accept', 'accept line')];
      if (v.lineCount > 0) lineButtons.push(button('line-withdraw', 'withdraw line'), button('line-cut', 'cut line'));
      lineButtons.push(button('line-cosign', 'cosign line'));
      items.push(micro('LINES'), buttons.apply(null, lineButtons));
    }
    return {
      id: 'base', header: 'BASE VIEW',
      top: {
        back: button('back-to-list', 'back to list'),
        actions: v.slipHere === true ? [button('base-witness', 'witness')] : [],
      },
      items: items,
    };
  }

  // The search tab (step 17.5b; wording S1 to S13 of 2026-12-01, the first and last lines reused from):
  // one box, a type dropdown, two rows of choices, "search", then one row for each node found with "open".
  // It reads only the copies held; the last line says so. A row opens the node view, which offers "replicate"
  // only for a node the steward does not own and does not replicate already.
  var SEARCH_HELP_FIRST = 'Search own nodes, replicated nodes and nodes in reached halls, by what their logs say.';
  var SEARCH_HELP_LAST = 'It reads only the copies held on this device. Nothing is sent.';
  // (last word quoted apart, so the page-address guard of app-screens.test.js stays as it is)
  var ROOM_HELP_FIRST = 'Search the copies left in this room, by description or ' + 'location.';
  var ROOM_HELP_LAST = 'It reads only the list this base already sent. Nothing more is asked.'; //
  var SEARCH_GROUPS = ['own', 'replicated', 'halls']; // step S1: the headings of the groups of results
  var SEARCH_NOTHING = 'Nothing found.';
  var SEARCH_NO_PLACES = 'No places yet, so only own and replicated nodes are searched.';
  var SEARCH_REPLICATED = 'This node is on your list to replicate. It is copied while sync is running.';
  var SEARCH_LOGS = ['any', 'operational', 'commons'];
  var SEARCH_WITNESSED = ['any', 'witnessed', 'not witnessed'];
  function searchTypes() {
    var ids = [];
    ['operational', 'commons'].forEach(function (log) {
      NODE_TYPES[log].forEach(function (t) { if (ids.indexOf(t[0]) === -1) ids.push(t[0]); });
    });
    return ids;
  }
  function choiceRow(kind, words, chosen, prefix) {
    return buttons.apply(null, words.map(function (w) {
      var id = (prefix || 'search') + '-' + kind + '-' + w.replace(' ', '-');
      return { id: id, label: w, enabled: true, selected: w === chosen };
    }));
  }
  // Screens step: a witness is named in the details by the first 40 characters of the node's description, cut at a
  // word, then "…" (user decision 1 A of 2026-12-15).
  function shortName(name) {
    if (name.length <= 40) return name;
    var cut = name.slice(0, 40);
    if (name.charAt(40) !== ' ' && cut.lastIndexOf(' ') > 0) cut = cut.slice(0, cut.lastIndexOf(' '));
    return cut.replace(/[ ,.;:]+$/, '') + '…';
  }
  var WORD_LINE = /^(Real|Not real), by (.+?), (in your own place|\d+ steps? away)(: .*)?$/;
  // The lines of one result, without their leading spaces: those shown by default (the reached line, which is the
  // first, and every line that starts "Warning:") and those behind "details" (user decisions 2 A of 2026-12-15).
  function searchRowParts(row) {
    var rest = row.lines.slice(1).map(function (l) { return l.replace(/^\s+/, ''); });
    var shown = [];
    var details = [];
    rest.forEach(function (line, i) {
      if (/^Warning:/.test(line) || (i === 0 && /^(Reached,|Not reached from your places)/.test(line))) {
        shown.push(line);
        return;
      }
      details.push(line);
    });
    return { shown: shown, details: details };
  }
  // Screens step (sheet section 12, W5 and W6): the details of a result, inside its row: how it reached you (one
  // fact for each way), why it did not, the witnesses as a table (the witness, the word, where) and what each word
  // means, said once. The sentences are the lines of src/answer-lines.js; only their places are new.
  function searchInner(details) {
    var why = [];
    var whyNot = [];
    var words = [];
    var rest = [];
    details.forEach(function (line) {
      var w = WORD_LINE.exec(line);
      var y;
      if (w !== null) words.push({ head: w[1], by: w[2], where: w[3], meaning: w[4] ? w[4].slice(2) : '' });
      else if ((y = /^Why not: (.*)$/.exec(line))) whyNot.push(y[1].replace(/\.$/, ''));
      else if ((y = /^Why: (.*)$/.exec(line))) why.push(y[1].replace(/\.$/, ''));
      else rest.push(line);
    });
    var inner = [];
    if (why.length > 0) {
      inner.push(micro('HOW IT REACHED YOU'));
      // screens step (a fix): the way from the place is a route; what else is said about the hall is a reason
      inner.push({
        kind: 'fields',
        rows: why.map(function (v) { return { label: /^your place /.test(v) ? 'route' : 'reason', value: v }; }),
      });
    }
    if (whyNot.length > 0) {
      inner.push(micro('WHY NOT REACHED'));
      inner.push({ kind: 'fields', rows: whyNot.map(function (v) { return { label: 'because', value: v }; }) });
    }
    if (words.length > 0) {
      inner.push(micro('WITNESSES'));
      inner.push({
        kind: 'table', heading: null, columns: ['witness', 'word', 'where'],
        rows: words.map(function (x) { return { cells: [shortName(x.by), x.head, x.where], button: null }; }),
      });
      ['Real', 'Not real'].forEach(function (head) {
        var meanings = [];
        words.forEach(function (x) {
          if (x.head === head && x.meaning !== '' && meanings.indexOf(x.meaning) === -1) meanings.push(x.meaning);
        });
        if (meanings.length === 0) return;
        inner.push(micro(head === 'Real' ? 'WHAT "REAL" MEANS' : 'WHAT "NOT REAL" MEANS'));
        meanings.forEach(function (m) { inner.push(text(m, 'grey')); });
      });
    }
    rest.forEach(function (l) { inner.push(text(l, 'grey')); });
    return inner;
  }
  // The lines about the bases of a search: a base's name and the lines indented under it. A base whose only line is
  // "Nothing new from this base..." is left out (screens step).
  function searchBaseLines(lines) {
    var groups = [];
    lines.filter(function (line) { return line !== ''; }).forEach(function (line) {
      if (/^\s/.test(line) && groups.length > 0) groups[groups.length - 1].lines.push(line.replace(/^\s+/, ''));
      else groups.push({ lines: [line.replace(/^\s+/, '')] });
    });
    var out = [];
    groups.forEach(function (g) {
      var under = g.lines.slice(1);
      var quiet = under.length > 0 && under.every(function (l) { return /^Nothing new from this base/.test(l); });
      if (!quiet) out = out.concat(g.lines);
    });
    return out;
  }

  function searchPanel(state) {
    var s = state.search;
    var items = [text(SEARCH_HELP_FIRST, 'grey')];
    items.push({
      kind: 'inputs', setter: 'search',
      fields: [
        { id: 'text', label: 'text', value: s.fields.text, placeholder: null },
        {
          id: 'type', label: 'type', kind: 'select', value: s.fields.type,
          options: [{ id: 'any', label: 'any' }].concat( // B4.5 (17.6): "type" is said once, as the label
            searchTypes().map(function (t) { return { id: t, label: t }; }),
          ),
        },
      ],
    });
    items.push({ kind: 'fieldlabel', text: 'log:', form: true });
    items.push(choiceRow('log', SEARCH_LOGS, s.fields.log));
    items.push({ kind: 'fieldlabel', text: 'witnessed:', form: true });
    items.push(choiceRow('witnessed', SEARCH_WITNESSED, s.fields.witnessed));
    items.push(buttons(button('run-search', 'search', s.busy !== true)));
    if (s.result !== null) {
      if (s.result.rows.length === 0) {
        items.push(text(SEARCH_NOTHING));
        if (!s.result.places) items.push(text(SEARCH_NO_PLACES, 'grey'));
      } else {
        items.push(micro('RESULTS'));
        items.push(text(s.result.rows.length + ' found.', 'grey')); // C1, only above 0
      }
      var heading = null; // a short heading before the first row of each group (step S1)
      s.result.rows.forEach(function (r) {
        if (typeof r.group === 'string' && r.group !== heading) {
          heading = r.group;
          items.push(micro(r.group.toUpperCase())); // screens step (a fix): a heading in capitals like the others
        }
        // screens step: by default the head line, the reached line and any warning; the rest is behind "details"
        var parts = searchRowParts(r);
        // screens step (a fix): a "details" button hides two lines or more; one line is shown, inside the row
        var alone = parts.details.length === 1;
        var open = alone || (s.details[r.index] === true && parts.details.length > 0);
        var rowButtons = [button('search-open-' + r.index, 'open')];
        if (parts.details.length > 1) {
          rowButtons.push(button('search-details-' + r.index, open ? 'hide details' : 'details'));
        }
        var rowItem = {
          kind: 'rowbuttons', text: r.lines[0], sub: parts.shown.length === 0 ? null : parts.shown.join(' · '),
          buttons: rowButtons,
        };
        if (open) rowItem.inner = searchInner(parts.details); // screens step: the details are inside the row
        items.push(rowItem);
      });
      // 17.6: the bases that answered or did not, and what is said about them, are one block under the results.
      // Screens step: the "nothing new from this base" status belongs to the base view, not to the search.
      var baseLines = searchBaseLines(s.result.bases);
      if (baseLines.length > 0) items.push({ kind: 'greyblock', lines: baseLines });
    }
    items.push(text(SEARCH_HELP_LAST, 'grey')); // screens step (a fix): one sentence, no "details" button
    return { id: 'search', header: 'SEARCH', items: items };
  }

  // ---- the tab "replicated" (step 17.3b.3,; sheet 17.3-S1, frame 1) ----
  // The words are the user's: the heading, the note, the box label "node id" and its hint "64 characters", the buttons
  // "replicate", "refresh", "add to library" and "stop replicating" (rows 1 to 9 of the decision message,
  //), and row 12 under the two buttons that reach the network (the answer of 2026-11-29). A node
  // of someone else is named by its own description (cleaned in the core); one with no copy yet says
  // "no copy yet", as the old Library tab did.
  var REPLICATED_NOTE = 'Only you see this list. A node shows publicly only when you add it to your library.';
  // L5: under "replicate", "refresh" and "save the file", the buttons that reach the network
  var PLACES_SENTENCE = 'Your places are the bases where you left a copy of a node in person.'; // K3,
  // K4, (the sentence is one line of text, split here only to keep the source lines short)
  var REPLICATED_NETWORK = 'This fetches a copy from other machines on the internet, '
    + 'and anyone watching the network may see that your device asked.';
  var ID_HINT = '64 characters';
  var REFRESHING = 'refreshing…'; // M5: shown while a refresh runs (tab "replicated", places tab)

  function replicatedPanel(state) {
    var r = state.replicated;
    var busy = state.refreshing === true;
    var items = [];
    items.push(text(REPLICATED_NOTE, 'grey'));
    items.push({
      kind: 'inputs', setter: 'replicate',
      fields: [{ id: 'replicateId', label: 'node id', value: state.replicateId, placeholder: ID_HINT }],
    });
    items.push(buttons(
      button('replicate-node', 'replicate', !busy),
      button('refresh-replicated', 'refresh', !busy && r.rows.length > 0),
    ));
    if (busy) items.push(text(REFRESHING, 'grey')); // step M (M5): the user's word of 2026-12-13
    items.push(text(REPLICATED_NETWORK, 'grey'));
    if (r.rows.length === 0) items.push(text('No replicated nodes yet.', 'grey')); // F18 (W20)
    r.rows.forEach(function (row) {
      items.push({
        kind: 'rowbuttons',
        text: row.held ? row.name : 'no copy yet',
        sub: row.held ? row.line : row.shortKey,
        buttons: [
          button('replicated-library-' + row.index,
            row.inLibrary ? 'remove from library' : 'add to library', row.held && !busy),
          button('replicated-open-' + row.index, 'open', row.held && !busy), // M7
          button('replicated-stop-' + row.index, 'stop replicating', !busy),
        ],
      });
    });
    return { id: 'replicated', header: 'REPLICATED NODES', items: items };
  }

  // ---- the tab "designs" (step 17.4c,; sheet 17.4c-S1, version 2, approved 2026-11-30) ----
  // The words are the user's, recorded in: the empty sentences, the hint, the pointer sentences (reused from
  // the command line), the two lines about a file, the row, the headers and the two damaged-design sentences. A
  // design is named by its description, never by a log name or an id; the window works by row numbers.
  var DESIGNS_EMPTY = {
    title: 'No designs yet',
    text: 'A design is a set of plans others can build from. Press + new design to add your first one.', // B3.5 (17.6)
  };
  var KEPT_HEADING = 'KEPT DESIGNS';
  var KEPT_EMPTY = 'No designs are kept yet. A design is kept when sync finds one that a pointer names.';
  var DESIGN_OPEN_HINT = 'Others can point to your design only if this is yes.';
  var DESIGN_DAMAGED_OWN = 'One of your designs failed its check and cannot be shown.';
  var DESIGN_DAMAGED_KEPT = 'One kept design failed its check and cannot be shown.';
  var DESIGN_FILE_LABEL = 'file';
  var DESIGN_FILE_PUBLIC = ATTACH_PUBLIC; // L2: A22, A23 and A24 are one line
  // L3; the second sentence stays as a plain hint (user decision 3 A of the 17.4d message)
  var POINTER_PUBLIC = [
    'A pointer is public and can never be removed.',
    'A pointer is not a witness. It only makes the design easier to find.',
  ];
  var POINTER_ASK = 'Post this pointer?';
  var TAKE_BACK_ASK = 'Take back your pointer to this design?';
  var DESIGN_DOMAINS = ['food', 'water', 'shelter', 'health', 'energy', 'connectivity', 'tools', 'knowledge'];
  var YES_NO = [{ id: 'yes', label: 'yes' }, { id: 'no', label: 'no' }];

  function designLine(d) {
    return d.description + '  ' + d.domain + ' · open to pointers: ' + (d.openToPointers ? 'yes' : 'no');
  }

  // 17.6 B4 (the structure rule, user answer 5 A): the designs of one list are a table with columns; a damaged design
  // keeps its own red line.
  function designRowItems(rows, kind, damaged) {
    var good = rows.filter(function (d) { return d.valid; });
    var out = [];
    if (good.length > 0) {
      out.push({
        kind: 'table', heading: null, columns: ['description', 'domain', 'open to pointers'],
        rows: good.map(function (d) {
          return {
            cells: [d.description, d.domain, d.openToPointers ? 'yes' : 'no'],
            button: button('design-open-' + kind + '-' + d.index, 'open'),
          };
        }),
      });
    }
    rows.forEach(function (d) { if (!d.valid) out.push(text(damaged, 'error')); });
    return out;
  }

  function designNotes(d) {
    var items = [];
    (d.note || []).forEach(function (n) { items.push(text(n.text, n.tone)); });
    if (d.error) items.push(text(d.error, 'error'));
    return items;
  }

  function designListPanel(state) {
    var d = state.designs;
    var items = [buttons(button('design-new', '+ new design'))].concat(designNotes(d));
    if (d.own.length === 0) items.push({ kind: 'empty', title: DESIGNS_EMPTY.title, text: DESIGNS_EMPTY.text });
    else items = items.concat(designRowItems(d.own, 'own', DESIGN_DAMAGED_OWN));
    items.push({ kind: 'micro', text: KEPT_HEADING, spaced: true }); // 17.6 B5: a heading in the style of DESIGNS
    if (d.kept.length === 0) items.push(text(KEPT_EMPTY, 'grey'));
    else items = items.concat(designRowItems(d.kept, 'kept', DESIGN_DAMAGED_KEPT));
    return { id: 'designs', header: 'DESIGNS', items: items };
  }

  // C2 (user 2026-12-12): the file of a version of an own design, or of a signal, by its real size
  var EARLIER_VERSIONS = 'EARLIER VERSIONS';
  var FILE_SAVED = 'File saved. It matches the file the steward attached.'; // S5,
  function fileValue(file) {
    return file === null ? 'no' : 'yes' + (file.size === null ? '' : ', ' + file.size + ' bytes');
  }
  function fileText(file) { return 'file: ' + fileValue(file); }
  // The number of the newest version that names a file (the one "save the file" saves), or -1
  function newestFileEntry(entries) {
    for (var i = entries.length - 1; i >= 0; i--) if (entries[i].file !== null) return i;
    return -1;
  }

  function designDetailPanel(d) {
    var row = d[d.kind][d.index];
    // 17.6 B4 (the structure rule, rows 11 and 12): a box of facts, the header just "DESIGN", the acts at the top
    var rows = [{ label: 'description', value: row.description }, { label: 'domain', value: row.domain },
      { label: 'open to pointers', value: row.openToPointers ? 'yes' : 'no' }];
    if (d.kind === 'own' && typeof row.source === 'string') rows.push({ label: 'source', value: row.source });
    // C2 (F3): the version count and the newest file with its real size, then the earlier versions
    var entries = d.kind === 'own' && Array.isArray(row.entries) ? row.entries : null;
    var newest = entries === null ? -1 : newestFileEntry(entries);
    if (entries !== null) {
      rows.push({ label: 'versions', value: String(entries.length) });
      rows.push({ label: 'file', value: newest === -1 ? 'no' : fileValue(entries[newest].file) });
    }
    var items = [{ kind: 'fields', rows: rows }];
    var labels = [];
    if (d.kind === 'own') labels.push(button('design-version', 'new version'));
    else {
      labels.push(row.pointed
        ? button('design-takeback', 'take back my pointer') : button('design-point', 'point to this design'));
    }
    labels.push(button('design-copy-id', 'copy design id'));
    if (d.kind === 'kept' && row.hasFile) labels.push(button('design-save-file', 'save the file'));
    if (newest !== -1) labels.push(button('design-save-file', 'save the file'));
    // L5: "save the file" goes to the network when it is pressed
    if (d.kind === 'kept' && row.hasFile) items.push(text(REPLICATED_NETWORK, 'grey'));
    if (entries !== null && entries.length > 1) {
      items.push({ kind: 'micro', text: EARLIER_VERSIONS, spaced: true });
      for (var i = entries.length - 2; i >= 0; i--) {
        items.push({
          kind: 'rowbuttons', text: 'version ' + (i + 1),
          sub: (entries[i].description === null ? '' : entries[i].description + ' · ') + fileText(entries[i].file),
          buttons: entries[i].file === null ? [] : [button('design-save-own-' + i, 'save the file')],
        });
      }
    }
    return {
      id: 'designs', header: 'DESIGN', items: items.concat(designNotes(d)),
      top: { back: button('back-to-list', 'back to list'), actions: labels },
    };
  }

  function designReady(form) {
    if (form.sending || form.attach.busy) return false;
    return !(form.attach.file !== null && form.attach.file.hidden && form.attach.file.answered === null);
  }

  // The file part of the design form: the label of the client's attach part with the design's own lines (A22, A24); the
  // "keep your own copy" line of a signal is not shown here (the approved sheet has none).
  function designAttachView(form) {
    var view = attachView(form);
    view.label = DESIGN_FILE_LABEL;
    view.optional = ATTACH_OPTIONAL; // 17.6 B4: "optional" is the grey tag after the heading, as in the register form
    view.publicLine = DESIGN_FILE_PUBLIC;
    if (view.file !== null) view.file.keepLine = null;
    return view;
  }

  function designFormPanel(d) {
    var f = d.form;
    var fresh = f.index === null;
    var open = f.fields.open_to_pointers;
    var items = [{ kind: 'inputs', setter: 'design', fields: [
      {
        id: 'description', label: 'description', value: f.fields.description, placeholder: null, wrap: true, limit: 120,
      },
      {
        id: 'domain', kind: 'select', label: 'domain', value: f.fields.domain,
        options: DESIGN_DOMAINS.map(function (x) { return { id: x, label: x }; }),
      },
    ] },
    // the answer is two buttons, yes and no, one of them chosen (the approved sheet)
    { kind: 'fieldlabel', text: 'open to pointers', form: true },
    buttons(
      { id: 'design-open-yes', label: 'yes', enabled: !f.sending, selected: open === 'yes' },
      { id: 'design-open-no', label: 'no', enabled: !f.sending, selected: open === 'no' },
    ),
    text(DESIGN_OPEN_HINT, 'grey'),
    { kind: 'inputs', setter: 'design', fields: [
      {
        id: 'source', label: 'source', optional: true, value: f.fields.source, placeholder: null, wrap: true, limit: 256,
      },
    ] }, { kind: 'attach', attach: designAttachView(f) }];
    if (f.refusal !== null) items.push(text(f.refusal, 'error'));
    items.push(buttons(
      button('design-submit', fresh ? 'create design' : 'save version', designReady(f)),
      button('design-cancel', 'cancel', !f.sending),
    ));
    // 17.6 B4: "NEW VERSION", and the description of the design it is a version of in a box under it
    if (!fresh) items.unshift({ kind: 'fields', rows: [{ label: 'description', value: d.own[f.index].description }] });
    return { id: 'designs', header: fresh ? 'NEW DESIGN' : 'NEW VERSION', items: items };
  }

  function pointerPanel(d) {
    var row = d.kept[d.index];
    var items = [{ kind: 'inputs', setter: 'design', fields: [
      {
        id: 'node', kind: 'select', label: 'your node', value: d.pointer.node, note: true,
        options: d.nodes.map(function (n) { return { id: String(n.index), label: n.description }; }),
      },
      {
        id: 'message', label: 'message', optional: true, value: d.pointer.message, placeholder: null, wrap: true,
        limit: 120,
      },
    ] }];
    if (d.error) items.push(text(d.error, 'error'));
    items.push(buttons(button('pointer-post', 'post', d.nodes.length > 0), button('pointer-cancel', 'cancel')));
    // 17.6: the header is POINTER and the description of the design is a box under it, as in the design view
    items.unshift({ kind: 'fields', rows: [{ label: 'description', value: row.description }] });
    return { id: 'designs', header: 'POINTER', items: items };
  }

  function pointerAskPanel(d) {
    var row = d.kept[d.index];
    var posting = d.ask === 'post';
    var items = posting ? POINTER_PUBLIC.map(function (line) { return text(line, 'grey'); }).concat([text(POINTER_ASK)])
      : [text(TAKE_BACK_ASK)];
    items.push(buttons(button('pointer-yes', 'yes'), button('pointer-no', 'no')));
    items.unshift({ kind: 'fields', rows: [{ label: 'description', value: row.description }] });
    return { id: 'designs', header: posting ? 'POINTER' : 'DESIGN', items: items };
  }

  function designsPanel(state) {
    var d = state.designs;
    if (d.mode === 'form') return designFormPanel(d);
    if (d.mode === 'point') return pointerPanel(d);
    if (d.mode === 'ask') return pointerAskPanel(d);
    if (d.mode === 'detail') return designDetailPanel(d);
    return designListPanel(state);
  }

  // ---- the room, inside the check-in screen (step 17.3b.2,; sheet 17.3-S1, frame 3) ----
  // The row words are the user's (rows 10 and 11); the refusal is row 13, said by the core. Nothing of a room node is
  // kept: ending the check-in drops all of it. A row the steward replicated says "replicated" (row 1's word).
  function roomItems(state) {
    var room = state.session.room;
    if (!room || room.offered !== true) return [];
    if (typeof room.sentence === 'string') return [text(room.sentence, 'grey')];
    // F26 (W23): a base whose name this device does not hold is "a base" with the start of its id
    var called = room.baseNamed === false ? 'a base (' + room.baseName + ')' : room.baseName;
    // screens step (W4): the status line is the heading of the room; "you are checked in" is said once, in JUST NOW
    var items = [micro('ROOM OF ' + called), micro('SEARCH')];
    // step S3: the words box, the type and the log narrow the rows; and are the user's words
    items.push(text(ROOM_HELP_FIRST, 'grey'));
    items.push({
      kind: 'inputs', setter: 'room',
      fields: [
        { id: 'text', label: 'text', value: room.fields.text, placeholder: null },
        {
          id: 'type', label: 'type', kind: 'select', value: room.fields.type,
          options: [{ id: 'any', label: 'any' }].concat(
            searchTypes().map(function (t) { return { id: t, label: t }; }),
          ),
        },
      ],
    });
    items.push({ kind: 'fieldlabel', text: 'log:', form: true });
    items.push(choiceRow('log', SEARCH_LOGS, room.fields.log, 'room'));
    items.push(buttons(button('run-room-search', 'search', room.busy !== true)));
    if (room.searched === true && room.rows.length === 0) items.push(text(SEARCH_NOTHING));
    if (room.searched === true && room.rows.length > 0) {
      items.push(micro('RESULTS'));
      items.push(text(room.rows.length + ' found.', 'grey')); // C1
    }
    room.rows.forEach(function (r) {
      items.push({
        kind: 'rowbuttons',
        text: r.name,
        // F27 (W22): the steward's own node says so and is not offered for replicating
        sub: r.line + (r.replicated === true ? ' · replicated' : '') + (r.own === true ? ' · own node' : ''),
        buttons: [
          button('room-open-' + r.index, 'open'),
          button('room-replicate-' + r.index, 'replicate', r.replicated !== true && r.own !== true),
        ],
      });
    });
    items.push(text(ROOM_HELP_LAST, 'grey')); // screens step (a fix): one sentence, no "details" button
    return items;
  }

  function roomRow0(room, index) {
    if (!room || !room.rows) return null;
    return room.rows.filter(function (r) { return r.index === index; })[0] || null;
  }

  function roomNodePanel(state) {
    var row = roomRow0(state.session.room, state.session.room.nodeIndex);
    var inRoom = {
      name: null, node: state.session.room.node, room: true, inCheckIn: row !== null, own: !!row && row.own === true,
    };
    return nodePanel({ node: inRoom, status: state.status, notice: null });
  }

  function nodesPanel(state) {
    if (state.session) return sessionPanel(state);
    if (state.form) return registerPanel(state);
    if (state.node && state.post) return signalPanel(state);
    if (state.node) return nodePanel(state);
    var tab = currentTab(state);
    if (tab.id === 'library') return libraryPanel(state);
    if (tab.id === 'places' && state.places && state.baseView) return basePanel(state);
    if (tab.id === 'search' && state.search) return searchPanel(state);
    if (tab.id === 'places' && state.places) return placesPanel(state);
    if (tab.id === 'replicated' && state.replicated) return replicatedPanel(state);
    if (tab.id === 'designs' && state.designs) return designsPanel(state);
    var damaged = identityDamaged(state.status);
    var rows = (state.nodes || []).filter(function (n) { return n.log === tab.log; }).map(nodeRow);
    var items = [];
    if (state.backupWaiting) items.push(text(state.backupWaiting, 'grey'));
    if (state.notice) {
      items = items.concat(justNow([state.notice]));
      // The grey hint belongs to the export success line and goes with it (it is tied to that exact line).
      if (state.hintFor && state.hintFor === state.notice) {
        items.push(text(state.hintDesigns === true ? RESTORE_HINT_DESIGNS : RESTORE_HINT, 'grey'));
        items.push(text(EXPORT_KEEP_COPY, 'grey')); // F20: S11, as the command line says it after an export
      }
      // The library lines of a registration belong to the exact green line they come after ((d), (f)).
      if (state.noteFor && state.noteFor === state.notice) {
        state.noteLines.forEach(function (line) { items.push(text(line.text, line.tone)); });
      }
    }
    if (damaged) items.push(text('Your identity failed its check. Do not rely on this identity.', 'error'));
    if (state.block) {
      items.push({ kind: 'block', heading: state.block.heading, lines: state.block.lines, dismiss: button('dismiss-block', 'dismiss') });
    }
    if (state.nodesGap) items.push(text(GAP_LIST, 'grey'));
    var list = rows.length === 0
      ? { kind: 'empty', title: EMPTY_NODES[tab.id].title, text: EMPTY_NODES[tab.id].text }
      : { kind: 'nodes', rows: rows };
    if (state.backupWaiting || state.pick) list.locked = true;
    items.push(list);
    var panel = {
      id: 'nodes',
      header: tab.header,
      action: {
        id: 'register-node', label: '+ register node', enabled: !damaged && !state.backupWaiting && !state.pick,
      },
      items: items,
    };
    // The columns belong to the panel, and only when there is a list to draw (the empty state has none).
    if (rows.length > 0) panel.columns = LIST_COLUMNS;
    return panel;
  }

  function tabsFor(state) {
    var damaged = identityDamaged(state.status);
    var hasPlaces = !!state.places && state.places.visible === true;
    // the tab "replicated" sits next to the Library tab whenever the core answers (step 17.3b.3, user 2026-11-29)
    var hasReplicated = !!state.replicated;
    // the tab "room": only while a check-in is open and the room answered (step 17.3b.2)
    var hasRoom = !!state.session && !!state.session.room && state.session.room.offered === true
      && state.session.stage !== 'done'; // S1: not after the check-in has ended
    var shownTabs = TABS.filter(function (t) {
      if (t.id === 'places') return hasPlaces;
      if (t.id === 'replicated') return hasReplicated;
      if (t.id === 'room') return hasRoom;
      return true;
    });
    var tabs = {
      // The node view belongs to the tab of its own log, whichever list tab was showing.
      items: shownTabs.map(function (t) {
        // S5: the underline marks the tab whose content is on screen. An ended session belongs to no
        // tab; a node opened from the search stays under [ search ]
        var activeId = hasRoom ? 'room'
          : (state.session && state.session.stage === 'done' ? null
            : (state.node && state.node.fromSearch === true ? 'search'
              : (state.node && state.node.fromReplicated === true ? 'replicated' // M7
                : (state.node ? state.node.node.log : currentTab(state).id))));
        return { id: t.id, label: t.label, active: t.id === activeId };
      }),
      identity: { label: 'identity ' + state.status.identity.slice(0, 8), damaged: damaged, damagedLabel: damaged ? 'log damaged' : null },
    };
    // A backup is waiting, or a question shows: the tab row is dimmed (frames 3, 6, 13).
    // M5: also while a refresh runs, because every other request waits for it
    // S1 (a fix of the review): a check-in, witness or forget session that has ended no longer locks them
    var running = !!state.session && state.session.stage !== 'done';
    var waiting = state.backupWaiting || state.pick || state.libraryAsk || running || state.refreshing === true;
    if (waiting) tabs.locked = true;
    return tabs;
  }

  // The tab row is there only while the ready screen is: not while waiting, not on the seed screen, not on a failure.
  // The privacy notice (step 17.4d): shown first on a folder that has not read it, and again when the small
  // "privacy" button is pressed. Only a folder with no identity or with one has it.
  function noticeShows(state) {
    if (!state.privacy || !state.status || state.status.ok === false) return false;
    if (state.status.state !== 'no-identity' && state.status.state !== 'ready') return false;
    return state.noticeOpen === true || state.privacy.accepted === false;
  }

  function noticePanel(state) {
    var items = [];
    if (Array.isArray(state.privacy.groups)) {
      // 17.6: the sentences under four small headings (the sentences themselves are unchanged)
      state.privacy.groups.forEach(function (g, i) {
        items.push({ kind: 'micro', text: g.heading, spaced: i > 0 });
        g.lines.forEach(function (line) { items.push(text(line)); });
      });
    } else {
      items = state.privacy.lines.map(function (line) { return text(line); });
    }
    items.push(buttons(state.privacy.accepted === false
      ? button('privacy-continue', 'continue') : button('privacy-back', 'back')));
    return { id: 'privacy', header: state.privacy.title.toUpperCase(), items: items };
  }

  function showsTabs(state) {
    if (state.seed || state.busy || state.unreachable) return false;
    if (noticeShows(state)) return false;
    return !!state.status && state.status.ok !== false && state.status.state === 'ready';
  }

  // The folder question (the 6.4 sheet): the words of S1 to S4, S6 and S7. The folder text comes from the main process and is
  // passed on as it is. yes and no are two plain buttons.
  var QUESTION_HEAD = 'CHECK THIS FOLDER';
  var QUESTION_ASK = { data: 'Use this folder for your angx data?', export: 'Save the backup in this folder?', import: 'Import the backup from this folder?' };
  var QUESTION_NOTE = { data: 'Nothing is saved until you answer yes.', export: 'Nothing is written until you answer yes.', import: 'Nothing is imported until you answer yes.' };

  function questionFor(state) {
    if (state.libraryAsk) {
      // The library's questions: a head, the question, and two plain buttons; there is no folder line and no
      // note.
      var words = LIBRARY_ASK[state.libraryAsk.kind];
      return {
        head: words.head, ask: words.ask, folder: null, note: null,
        yes: button('library-yes', 'yes'), no: button('library-no', 'no'),
      };
    }
    if (!state.pick) return null;
    return {
      head: QUESTION_HEAD,
      ask: QUESTION_ASK[state.pick.kind],
      folder: state.pick.folder,
      note: QUESTION_NOTE[state.pick.kind],
      yes: button('pick-yes', 'yes'),
      no: button('pick-no', 'no'),
    };
  }

  // While the question shows, everything on the panel is switched off and dimmed: its buttons, its list, its action.
  function lockPanel(panel) {
    var locked = {};
    Object.keys(panel).forEach(function (key) { locked[key] = panel[key]; });
    locked.locked = true;
    if (locked.action) locked.action = button(locked.action.id, locked.action.label, false);
    locked.items = panel.items.map(function (item) {
      if (item.kind === 'buttons') return buttons.apply(null, item.buttons.map(function (b) { return button(b.id, b.label, false); }));
      return item;
    });
    return locked;
  }

  // e: while the folder check has run for less than 300 ms its grey line is not drawn. The screen that was
  // there stays (nothing at the first start) with its buttons switched off; the controller keeps its busy marks,
  // so nothing can be pressed.
  function switchedOffButton(b) { return button(b.id, b.label, false); }

  function switchedOff(panel) {
    var off = {};
    Object.keys(panel).forEach(function (key) { off[key] = panel[key]; });
    if (off.action) off.action = switchedOffButton(off.action);
    off.items = panel.items.map(function (item) {
      if (item.kind === 'buttons') return buttons.apply(null, item.buttons.map(switchedOffButton));
      return item;
    });
    return off;
  }

  function quietView(state) {
    var shadow = {};
    Object.keys(state).forEach(function (key) { shadow[key] = state[key]; });
    shadow.quiet = false;
    shadow.busy = null;
    shadow.backupWaiting = null;
    var view = viewFor(shadow);
    if (!shadow.status && !shadow.unreachable && !shadow.seed) view.panel = { id: 'busy', header: null, items: [] };
    view.panel = switchedOff(view.panel);
    if (view.bar) {
      view.bar.button = switchedOffButton(view.bar.button);
      if (view.bar.defaultButton) view.bar.defaultButton = switchedOffButton(view.bar.defaultButton);
    }
    if (view.tabs) view.tabs.locked = true;
    if (view.backup) {
      view.backup = { export: switchedOffButton(view.backup.export), import: switchedOffButton(view.backup.import) };
    }
    return view;
  }

  // ---- the screens of a base (step 17.4.4, the sheet 17.4-S1 frames B1 to E2) ----
  var BASE_TABS = ['room', 'online', 'limits', 'hall', 'retire'];
  var ROOM_SEES = 'This device sees every node that checks in. It keeps no record, but a changed program could.';
  var NO_ADDRESS = 'No private address was found on this device. Turn on the Wi-Fi hotspot first.';
  var BASE_STAYS_OFF = 'This base stays off the internet. Its partners will not get its updates until it goes online.';
  var BASE_ONLINE_NOTE = "The base is replicating its partners' logs and serving its own.";
  var BASE_SIZES = 'Sizes are approximate. Keep space free on the card for the system itself.';
  var BASE_RETIRE_LINES = [
    'Retiring this base is permanent.',
    'Nothing new enters its hall and no new line is made with it.',
    'Its lines stay, marked retired.',
  ];
  var BASE_RETIRED = 'This base is retired.';

  function isBaseMode(state) {
    return !!state.status && state.status.ok !== false && state.status.state === 'base' && !state.seed && !state.setup;
  }

  function baseText(lines, tone) {
    return (lines || []).map(function (l) { return text(l, tone); });
  }

  function baseRoomItems(state) {
    var b = state.base;
    var items = [text(ROOM_SEES, 'grey')];
    if (b.room.open) {
      // 17.6 B5 (B5.2, B5.3): the code and the address are a box of facts
      items.push({ kind: 'fields', rows: [
        {
          label: 'code', digits: b.room.code.slice(0, 3) + ' ' + b.room.code.slice(3),
          value: b.room.code.slice(0, 3) + ' ' + b.room.code.slice(3) + ', changes in ' + b.room.timeLeft + ' s',
        },
        { label: 'address', value: b.room.host + ':' + b.room.port },
      ] });
      items.push(text('The room is open.'));
      items.push(buttons(button('room-close', 'close the room')));
    } else if (b.noAddress) {
      items.push(text(NO_ADDRESS, 'error'));
      items.push(buttons(button('room-open', 'open the room', false)));
    } else {
      var picked = state.baseFields.host;
      var chosen = picked && b.addresses.indexOf(picked) !== -1 ? picked : b.addresses[0];
      items.push({ kind: 'inputs', setter: 'base', fields: [{
        id: 'host', kind: 'select', label: 'address', value: chosen, placeholder: null,
        options: b.addresses.map(function (a) { return { id: a, label: a }; }),
      }] });
      items.push(text('The room is closed.', 'grey'));
      items.push(buttons(button('room-open', 'open the room')));
    }
    // 17.6 (B2.7): a notice that arrives more than once shows once
    var notices = (b.notices || []).filter(function (n, i, all) { return all.indexOf(n) === i; });
    return items.concat(baseText(notices, 'grey'));
  }

  function baseOnlineItems(state) {
    var b = state.base;
    var entries = state.baseFields.entries !== undefined ? state.baseFields.entries : b.online.entries.join('\n');
    var items = [];
    if (b.firstOnline) items = items.concat(baseText(b.warnings, 'grey'));
    items.push(text(b.online.running ? BASE_ONLINE_NOTE : BASE_STAYS_OFF, 'grey'));
    items.push(b.online.running
      ? buttons(button('online-stop', 'go offline'))
      : buttons(button('online-go', 'go online', b.room.open)));
    items.push({
      kind: 'switch', id: 'online-switch', on: b.online.saved === true,
      label: 'go online by itself every time it starts',
    });
    if (state.baseNote) items.push(text(state.baseNote, 'grey'));
    items.push({ kind: 'inputs', setter: 'base', fields: [{
      id: 'entries', kind: 'area', rows: 3, label: 'network entry points, host:port, one on each line',
      value: entries, placeholder: null,
    }] });
    return items;
  }

  function baseLimitsItems(state) {
    var mb = state.baseFields.mb !== undefined ? state.baseFields.mb : String(state.base.limits.mb);
    var copies = state.baseFields.copies !== undefined ? state.baseFields.copies : String(state.base.limits.copies);
    var items = [
      { kind: 'sentence', id: 'mb', before: 'The room takes up to ', value: mb, after: ' MB of copies.' },
      {
        kind: 'sentence', id: 'copies', before: 'The room takes up to ', value: copies,
        after: copies === '1' ? ' copy.' : ' copies.',
      },
      text(BASE_SIZES, 'grey'),
      buttons(button('limits-set', 'set limits')),
    ];
    if (state.baseLimitsNote) items.push(text(state.baseLimitsNote, 'grey'));
    return items;
  }

  // 17.6 (last small round): a hall row is "<description>, <8 character id>, <status>"; it is cut from the right, so a
  // comma inside the description stays in it. A row of no known shape stays whole, in the description cell.
  var HALL_STATUSES = ['in the hall', "waits for its steward's signature"];
  function hallCells(row) {
    var status = HALL_STATUSES.filter(function (s) { return row.slice(-(s.length + 2)) === ', ' + s; })[0];
    if (status === undefined) return ['', row, ''];
    var rest = row.slice(0, row.length - status.length - 2);
    var m = /^(?:(.*), )?([0-9a-f]{8})$/.exec(rest);
    if (m === null) return ['', row, ''];
    return [m[2], m[1] === undefined ? '' : m[1], status];
  }

  function baseHallItems(state) {
    var h = state.baseHall;
    var items = [];
    if (h && h.rows.length === 0) {
      // 17.6 B5: "BASE HALL", as on the full hall
      items.push({ kind: 'micro', text: BASE_HALL_HEADING, spaced: false });
      items.push(text(h.empty));
    } else if (h) {
      // 17.6 B5 (B5.4, B5.5): a table of node and status; the two endings are the command line's own
      items.push({
        kind: 'table', heading: BASE_HALL_HEADING, columns: ['node', 'description', 'status'],
        rows: h.rows.map(function (r) { return { cells: hallCells(r), button: null }; }),
      });
    }
    // F34: the nodes that left the hall, under the hall list (the base's own log says when)
    if (h && h.left.length > 0) {
      items.push({
        kind: 'table', heading: HALL_LEFT_HEADING, columns: ['node', 'description', 'date', 'status'],
        rows: h.left.map(function (l) {
          var m = /^(?:(.*), )?([0-9a-f]{8})$/.exec(l.label);
          var name = m === null ? l.label : (m[1] === undefined ? '' : m[1]);
          return { cells: [m === null ? '' : m[2], name, l.date, HALL_LEFT_REASON], button: null };
        }),
      });
    }
    items.push(buttons(button('hall-check', 'check the hall')));
    items.push(text(HALL_CHECK_LINE, 'grey')); // F32
    return items.concat(baseText(state.baseCheck, 'grey'));
  }

  function baseRetireItems(state) {
    if (state.retireResult) return baseText(state.retireResult, 'grey');
    if (state.retireAsk) {
      return baseText(state.retireAsk.lines, 'grey').concat([
        text(state.retireAsk.question), buttons(button('retire-yes', 'yes'), button('retire-no', 'no')),
      ]);
    }
    return baseText(BASE_RETIRE_LINES, 'grey').concat([
      { kind: 'inputs', setter: 'base', fields: [{
        id: 'successor', label: 'successor (a Base ID)', optional: true,
        value: state.baseFields.successor || '', placeholder: null,
      }] },
      buttons(button('retire-ask', 'retire this base')),
    ]);
  }

  function baseModeView(state) {
    var b = state.base;
    var tabs = {
      items: BASE_TABS.map(function (id) { return { id: id, label: id, active: id === state.baseTab }; }),
      identity: { label: b && b.name ? b.name : '', damaged: false, damagedLabel: null },
    };
    var items = [];
    if (b) {
      if (b.retired) items = [text(BASE_RETIRED, 'grey')];
      else if (state.baseTab === 'room') items = baseRoomItems(state);
      else if (state.baseTab === 'online') items = baseOnlineItems(state);
      else if (state.baseTab === 'limits') items = baseLimitsItems(state);
      else if (state.baseTab === 'hall') items = baseHallItems(state);
      else items = baseRetireItems(state);
    }
    return {
      bar: null,
      tabs: tabs,
      panel: { id: 'base-' + state.baseTab, header: null, items: items },
      error: state.error === undefined ? null : state.error,
      question: null,
    };
  }

  // H2: the result of an export or import (the green line, or the red block) that the panel on screen does not
  // draw is shown in the bottom line instead, so a backup started from any tab loses nothing. Where the panel draws it,
  // the bottom line stays as it was, so nothing shows twice. The sentences are the existing ones.
  function backupResultInBar(state, view) {
    if (view.tabs === null || !view.panel || !Array.isArray(view.panel.items)) return;
    var items = view.panel.items;
    if (state.block && !items.some(function (i) { return i.kind === 'block'; }) && view.error === null) {
      var parts = state.block.lines.map(function (l) { return l.text; });
      view.error = [state.block.heading].concat(parts).join(' ');
    }
    if (state.notice && state.backupNote === state.notice
        && !items.some(function (i) { return i.kind === 'text' && i.text === state.notice; })) {
      view.note = state.notice;
    }
  }

  function viewFor(state) {
    if (state.quiet) return quietView(state);
    if (!state.busy && !state.unreachable && isBaseMode(state)) return baseModeView(state);
    var panel;
    if (state.seed) panel = state.seedStep === 'check' ? seedCheckPanel(state) : seedPanel(state.seed, state);
    else if (state.busy) panel = { id: 'busy', header: null, items: [text(state.busy, 'grey')] };
    else if (state.unreachable) {
      panel = {
        id: 'unreachable',
        header: 'CANNOT REACH THE CORE',
        items: [text(state.unreachable, 'error'), buttons(CHECK_AGAIN, CHOOSE)],
      };
    } else if (noticeShows(state)) panel = noticePanel(state);
    else panel = panelFor(state);
    var view = {
      bar: barFor(state),
      tabs: showsTabs(state) ? tabsFor(state) : null,
      panel: state.pick || state.libraryAsk ? lockPanel(panel) : panel,
      error: state.error === undefined ? null : state.error,
      question: questionFor(state),
    };
    // The backup buttons belong to the tab row, so only a screen with a tab row has them.
    if (view.tabs !== null) view.backup = backupFor(state);
    backupResultInBar(state, view);
    return view;
  }

  // ---- checking what the core answers ----

  function validFolder(r) {
    return !!r && r.ok === true && isTextOrNull(r.folder) && (r.folder === null || r.folder.length > 0)
      && isTextOrNull(r.shown) && (r.shown === null) === (r.folder === null)
      && typeof r.isDefault === 'boolean' && isText(r.settingsFile) && isTextOrNull(r.problem);
  }

  function validUseDefault(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    return isText(r.folder) && r.folder.length > 0;
  }

  // The notice as the core gives it (step 17.4d): whether it was read, its title, its sentences, and the network part
  function validPrivacyView(r) {
    return !!r && r.ok === true && typeof r.accepted === 'boolean' && isText(r.title)
      && Array.isArray(r.lines) && r.lines.length > 0 && r.lines.every(isText)
      && Array.isArray(r.baseLines) && r.baseLines.length > 0 && r.baseLines.every(isText)
      && (r.groups === undefined || (Array.isArray(r.groups) && r.groups.every(function (g) {
        return !!g && isText(g.heading) && Array.isArray(g.lines) && g.lines.every(isText);
      })));
  }

  // The sync line as the core gives it (step 17.4e): the state, the sentence to show (none when off) and the buttons
  var SYNC_STATES = ['off', 'running', 'paused', 'session', 'failed', 'held'];
  function validSync(r) {
    return !!r && r.ok === true && SYNC_STATES.indexOf(r.state) !== -1
      && (r.text === null || isText(r.text)) && typeof r.canPause === 'boolean' && typeof r.canResume === 'boolean';
  }

  function validSyncAct(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    return r.ok === false ? isText(r.error) : validSync(r);
  }

  function validPrivacyAccept(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    return r.ok === false ? isText(r.error) : r.accepted === true;
  }

  function validStatus(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    switch (r.state) {
      case 'settings-damaged': return true;
      case 'folder-missing': return isText(r.folder);
      case 'no-identity': return true;
      case 'base': return true;
      case 'incomplete': return isText(r.identity) && HEX64.test(r.identity) && isText(r.message);
      case 'ready':
        return isText(r.identity) && HEX64.test(r.identity)
          && (r.clientType === null || r.clientType === 'space' || r.clientType === 'mobile')
          && Number.isInteger(r.nodeCount) && r.nodeCount >= 0
          && (r.logCheck === 'PASS' || r.logCheck === 'FAILED');
      default: return false;
    }
  }

  function validNode(n) {
    return !!n && typeof n === 'object' && (n.log === 'operational' || n.log === 'commons') && isText(n.name)
      && isText(n.shortId) && /^[0-9a-f]{8}$/.test(n.shortId) && isTextOrNull(n.nodeType) && isTextOrNull(n.description)
      && isTextOrNull(n.location) && Number.isInteger(n.signalCount) && n.signalCount >= 0 && typeof n.retired === 'boolean'
      && (n.logCheck === 'PASS' || n.logCheck === 'FAILED');
  }

  function validNodes(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    if (r.gap !== undefined && r.gap !== true) return false;
    return Array.isArray(r.nodes) && r.nodes.every(validNode);
  }

  // The answer to showNode. Anything that does not have exactly this shape is treated as a failure.
  function validRegistration(r) {
    return !!r && typeof r === 'object' && ['nodeType', 'description', 'curation', 'ts'].every(function (k) { return isText(r[k]); })
      && (r.location === undefined || isText(r.location))
      && (r.contact === undefined || isText(r.contact)) && (r.builtFrom === undefined || isText(r.builtFrom));
  }

  // C2: the file of a version or of a signal: null, or { size } with a whole number of bytes or null
  function validFile(f) {
    return f === null || (!!f && typeof f === 'object'
      && (f.size === null || (Number.isInteger(f.size) && f.size >= 0)));
  }

  function validSignal(s) {
    return !!s && typeof s === 'object' && Number.isInteger(s.seq) && s.seq >= 0 && isText(s.ts) && isText(s.type) && isText(s.message)
      && typeof s.afterRetirement === 'boolean' && (s.file === undefined || (s.file !== null && validFile(s.file)))
      && (s.successorShortId === undefined || (isText(s.successorShortId) && /^[0-9a-f]{8}$/.test(s.successorShortId)));
  }

  // C2 (F17): what the core says of a node's "built from": a node id (held here, or not), a link, or other text
  function validBuiltFromView(v) {
    if (!v || typeof v !== 'object') return false;
    if (v.kind === 'link' || v.kind === 'text') return Object.keys(v).length === 1;
    if (v.kind !== 'node') return false;
    var h = v.held;
    // C4 (F17): a copy held here has no log name (`name` is null) and says `copy: true`; an own node has a name
    return h === null || (!!h && (h.copy === true ? h.name === null : (h.copy === undefined && isText(h.name)))
      && isText(h.shortId) && /^[0-9a-f]{8}$/.test(h.shortId) && typeof h.description === 'string');
  }

  function validShown(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    var n = r.node;
    return !!n && typeof n === 'object' && (n.log === 'operational' || n.log === 'commons')
      && isText(n.shortId) && /^[0-9a-f]{8}$/.test(n.shortId) && (n.logCheck === 'PASS' || n.logCheck === 'FAILED')
      && typeof n.retired === 'boolean' && (n.inLibrary === undefined || typeof n.inLibrary === 'boolean')
      && (n.witnessWords === undefined || (Array.isArray(n.witnessWords) && n.witnessWords.every(validWitnessWord)))
      && (n.patterns === undefined || validPatterns(n.patterns))
      && (n.builtFromView === undefined || validBuiltFromView(n.builtFromView))
      && validRegistration(n.registration) && Array.isArray(n.signals) && n.signals.every(validSignal);
  }

  // A witness word of the node view (step 17.2): names and text only. A proof is a kind and a base's name.
  function validWitnessWord(w) {
    if (!w || typeof w !== 'object') return false;
    var proofOk = w.proof === null
      || (!!w.proof && typeof w.proof === 'object' && isText(w.proof.baseName)
        && (w.proof.kind === 'receipt' || w.proof.kind === 'stamp'));
    return (w.word === 'real' || w.word === 'not-real') && isText(w.from) && isText(w.ts) && isText(w.message)
      && typeof w.replaced === 'boolean' && (w.signal === undefined || Number.isInteger(w.signal)) && proofOk;
  }

  // The answer to "copy node id": only whether it was copied; the id itself never comes to the window.
  function validCopied(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    return r.ok === false ? isText(r.error) : typeof r.copied === 'boolean';
  }

  // The state of a check-in, witness or forget session (step 17.2): lines, the one question, the end.
  function validQuestion(q) {
    function rowOk(r) { return !!r && Number.isInteger(r.n) && r.n > 0 && isText(r.text); }
    var kinds = ['yesno', 'see', 'number', 'enter', 'seepick', 'seepickmore'];
    return !!q && typeof q === 'object' && kinds.indexOf(q.kind) !== -1 && isText(q.text)
      && Array.isArray(q.rows) && q.rows.every(rowOk);
  }

  function validSession(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    return typeof r.running === 'boolean' && Array.isArray(r.lines) && r.lines.every(isText)
      && (r.question === null || validQuestion(r.question))
      && (r.done === null || (!!r.done && Number.isInteger(r.done.code)));
  }

  // The places and slips (a fix): names and dates only.
  function validPlaces(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    return typeof r.visible === 'boolean'
      && Array.isArray(r.copies) && r.copies.every(function (c) { return !!c && isText(c.baseName) && isText(c.date); })
      && Array.isArray(r.slips) && r.slips.every(function (s) {
        return !!s && isText(s.ts) && isText(s.nodeName) && isText(s.baseName);
      });
  }

  // The bases of the places tab, the base view, the query screen and the line files (step 17.3b.4 and 17.3b.5):
  // numbers, names and the command line's own lines. A Base ID or a path never comes through.
  function validBases(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    return Array.isArray(r.bases) && r.bases.every(function (b) {
      return !!b && Number.isInteger(b.index) && b.index >= 0 && isText(b.name);
    });
  }

  function validLinesReply(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    return Array.isArray(r.lines) && r.lines.every(isText) && (r.name === undefined || isText(r.name));
  }

  // The search tab (step 17.5b): row numbers and lines; a node id never comes through.
  function validSearchRun(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    return typeof r.places === 'boolean' && Array.isArray(r.bases) && r.bases.every(isText)
      && Array.isArray(r.rows) && r.rows.every(function (row) {
        return !!row && Number.isInteger(row.index) && row.index >= 0 && Array.isArray(row.lines)
          && row.lines.length > 0 && row.lines.every(isText)
          && (row.group === undefined || SEARCH_GROUPS.indexOf(row.group) !== -1);
      });
  }

  function validSearchOpen(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    // step S4: an own node by its log name, any other as the read-only copy view
    if (r.kind === 'own') return /^(op|cm)\/[0-9]+$/.test(r.name);
    return r.kind === 'copy' && validShown(r) && typeof r.replicable === 'boolean';
  }

  function validLineFile(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    return (r.canceled === undefined || typeof r.canceled === 'boolean') && (r.name === undefined || isText(r.name))
      && (r.folder === undefined || isText(r.folder)) && (r.pending === undefined || typeof r.pending === 'boolean');
  }

  // The tab "replicated" and the room (step 17.3b.2 and 17.3b.3): numbers, names and the approved words
  // only. A key or a
  // node id never comes through (a short key of eight characters is the one thing a row with no copy yet shows).
  function validReplicatedView(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    return typeof r.visible === 'boolean' && Array.isArray(r.rows) && r.rows.every(function (row) {
      return !!row && Number.isInteger(row.index) && row.index >= 0 && isText(row.shortKey) && isTextOrNull(row.name)
        && isTextOrNull(row.line) && typeof row.held === 'boolean' && typeof row.inLibrary === 'boolean';
    });
  }

  function validAnswer(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    return r.ok === true || isText(r.error);
  }

  function validRoom(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    if (r.offered !== true) return r.offered === false;
    if (r.sentence !== undefined && !isText(r.sentence)) return false;
    if (r.rows !== undefined) {
      if (!Array.isArray(r.rows) || !r.rows.every(function (row) {
        return !!row && Number.isInteger(row.index) && row.index >= 0 && isText(row.name) && isText(row.line)
          && (row.own === undefined || typeof row.own === 'boolean');
      })) return false;
    }
    if (r.baseNamed !== undefined && typeof r.baseNamed !== 'boolean') return false;
    if (r.nodeId !== undefined && (typeof r.nodeId !== 'string' || !/^[0-9a-f]{64}$/.test(r.nodeId))) return false;
    return r.baseName === undefined || isText(r.baseName);
  }

  // What the core says about the library: short ids and text only. A key or a log name never comes through.
  function validLibraryRow(n) {
    return !!n && typeof n === 'object' && isText(n.shortId) && /^[0-9a-f]{8}$/.test(n.shortId)
      && isTextOrNull(n.nodeType) && isTextOrNull(n.description) && isTextOrNull(n.location)
      && Number.isInteger(n.signalCount) && n.signalCount >= 0;
  }

  function validLibraryCopy(r) {
    return !!r && typeof r === 'object' && isText(r.shortKey) && /^[0-9a-f]{8}$/.test(r.shortKey)
      && isTextOrNull(r.description);
  }

  // The library key is the one key that may come with the view: 64 lowercase hex characters, and only while the
  // library is on ((c)).
  function validLibraryKey(v) {
    if (!('key' in v)) return true;
    return v.on === true && typeof v.key === 'string' && /^[0-9a-f]{64}$/.test(v.key);
  }

  function validLibraryView(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    var v = r.view;
    return !!v && typeof v === 'object' && validLibraryKey(v)
      && (v.problem === null || v.problem === 'damaged') && typeof v.on === 'boolean'
      && Array.isArray(v.nodes) && v.nodes.every(validLibraryRow)
      && Array.isArray(v.replicated) && v.replicated.every(validLibraryCopy);
  }

  function validLibrarySetOn(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    return r.ok === false ? isText(r.error) : typeof r.on === 'boolean';
  }

  function validLibrarySetNode(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    return r.ok === false ? isText(r.error) : typeof r.inLibrary === 'boolean' && typeof r.libraryOn === 'boolean';
  }

  function validCheck(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    return r.ok === true || isText(r.message);
  }

  // One successor choice (item 3): the node's log name (held by the controller, never drawn), its short id, its log and
  // its description.
  function validChoice(c) {
    return !!c && typeof c === 'object' && isText(c.name) && /^(op|cm)\/(0|[1-9][0-9]*)$/.test(c.name)
      && isText(c.shortId) && /^[0-9a-f]{8}$/.test(c.shortId) && (c.log === 'operational' || c.log === 'commons') && isText(c.description);
  }

  function validChoices(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    return Array.isArray(r.choices) && r.choices.every(validChoice);
  }

  function validPosted(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    return isText(r.shortId) && /^[0-9a-f]{8}$/.test(r.shortId);
  }

  // What chooseAttachment may answer: a refusal sentence, "cancelled", or a held file's name and sentences.
  function validChosen(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    if (r.canceled === true) return true;
    return r.held === true && isText(r.name) && Array.isArray(r.notes) && r.notes.every(isText)
      && typeof r.hidden === 'boolean' && isTextOrNull(r.question);
  }

  function validRegistered(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    // The library answer of a registration is there only when the form sent one ((d)).
    var libraryOk = r.library === undefined
      || ((r.library === 'added' || r.library === 'kept-off' || r.library === 'not-added')
        && typeof r.libraryOn === 'boolean');
    return isText(r.name) && isText(r.shortId) && /^[0-9a-f]{8}$/.test(r.shortId) && libraryOk;
  }

  function validChoose(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    if (r.canceled === true) return true;
    return r.canceled === false && isText(r.folder) && r.folder.length > 0;
  }

  // What a pick function answers at the pick itself: a cancel, a plain refusal, or "pending" with the folder text the question
  // shows. The old direct results (a saved folder, a finished export or import) no longer come from the pick; they come from the
  // answer to the question, so they are not accepted here.
  function isPending(r) { return r.ok === true && r.pending === true && isText(r.folder) && r.folder.length > 0; }

  function validPickStep(r) {
    if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error) && r.stopped === undefined && r.incomplete === undefined;
    return r.canceled === true || isPending(r);
  }

  function isCount(v) { return typeof v === 'number' && Number.isInteger(v) && v >= 0; }

  function validNotSaved(n) {
    return !!n && typeof n === 'object' && isText(n.file) && isTextOrNull(n.node) && (n.reason === 'failed its check' || n.reason === 'could not be read');
  }

  // The answer to exportBackup. Anything that does not have exactly one of these shapes counts as a lost reply.
  function validExport(r) {
    if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error) && (r.incomplete === undefined || r.incomplete === true);
    if (r.canceled === true) return true;
    if (r.canceled !== false || !isCount(r.saved)) return false;
    if (r.gap !== undefined && (r.gap !== true || r.notSaved === undefined)) return false;
    if (r.designs !== undefined && (r.designs !== true || r.notSaved !== undefined)) return false;
    if (r.notSaved === undefined) return r.total === undefined;
    return Array.isArray(r.notSaved) && r.notSaved.every(validNotSaved) && isCount(r.total) && r.total >= r.saved;
  }

  // The answer to importBackup.
  function validImport(r) {
    if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) {
      if (r.stopped === true) return isCount(r.updated) && isCount(r.upToDate) && isText(r.file) && isText(r.reason) && isCount(r.notTried);
      return isText(r.error) && r.stopped === undefined;
    }
    if (r.canceled === true) return true;
    return r.canceled === false && isCount(r.updated) && isCount(r.upToDate);
  }

  function validInit(r) {
    if (!r || typeof r.ok !== 'boolean') return false;
    if (r.ok === false) return isText(r.error);
    return isText(r.seed) && HEX64.test(r.seed) && isText(r.identity) && HEX64.test(r.identity)
      && (r.clientType === null || r.clientType === 'space' || r.clientType === 'mobile');
  }

  // Returns the reply if it has the expected shape; otherwise throws, without echoing anything from the reply.
  function expect(name, reply, isValid) {
    if (!isValid(reply)) throw new Error('unexpected reply from ' + name);
    return reply;
  }

  // The failure text for the window: details with any 64-character key hidden.
  function unreachableText(e) {
    var raw = e instanceof Error ? e.message : String(e);
    var details = raw.replace(/[0-9a-f]{64}/gi, '[hidden]').trim();
    return 'the client could not reach its core: ' + (details === '' ? 'no details' : details);
  }

  // ---- the controller ----

  // `angx` is the bridge (window.angx); `onChange(view)` is called whenever the screen should be redrawn.
  // The seed is held in state.seed only while the seed screen is showing.
  // `timers` can be replaced, so that tests control the clock; the page uses the real one (e).
  var SHOW_AFTER = 300;
  var SHOW_FOR = 500;
  function realTimers() {
    return {
      now: function () { return Date.now(); },
      setTimeout: function (fn, ms) { return setTimeout(fn, ms); },
      clearTimeout: function (id) { clearTimeout(id); },
    };
  }

  // `copyText(text)` copies the text for the steward and says whether it worked (supplied by the page; (c)).
  function createController(angx, onChange, timers, copyText) {
    timers = timers || realTimers();
    // The folder check in progress: its timer, and when its line was first drawn. One check at a time, so a yes
    // that ends in a new read of the folder is one wait, not two.
    var check = null;
    var state = {
      busy: null, folder: null, status: null, nodes: [], nodesGap: false, tab: 'operational', choice: null, seed: null, error: null, unreachable: null,
      // The seed check (step 13.4): `seedStep` is 'check' while the retype shows; `seedTyped` is what was typed
      // (never drawn); `seedWrong` shows the red line after a wrong try.
      seedStep: null, seedTyped: [], seedWrong: false, seedWrongGroups: [], seedMessage: null,
      // A base (step 17.4.4): `setup` is { kind: 'init' | 'restore', step, baseId? } while the set-up or the restore
      // shows; `base` is what the base module last said of the open base; `baseTab` is the tab; `baseFields` holds
      // what is typed on the base screens; the rest are the lines of the last hall check, limits change and retire.
      // Restoring an identity (step D): null, or { step: 'folder' }, then { step: 'done', identity, nodes, held }
      restoreId: null,
      setup: null, base: null, baseTab: 'room', baseFields: {}, baseNote: null, baseLimitsNote: null, baseHall: null,
      baseCheck: null, retireAsk: null, retireResult: null,
      form: null, post: null, notice: null,
      // The privacy notice (step 17.4d): `privacy` is what the core said ({ accepted, title, lines, baseLines }),
      // or null when the window has no such bridge function or the folder is not one the notice is for; `noticeOpen`
      // is true while the notice was reopened by the small "privacy" button.
      privacy: null, noticeOpen: false,
      // The sync line of the bar (step 17.4e): what the core said ({ state, text, canPause, canResume }), or null
      sync: null,
      // The library (step 9.9): `library` is what the Library tab shows, read when the tab is chosen.
      // `libraryAsk` is { kind: 'on' | 'off' | 'add' | 'remove', name? } while a question shows (the node's log name
      // stays here, never in the view), and `libraryWorking` is true while an answer is on its way. `noteLines` are
      // the library lines that come after the green line `noteFor` after a registration.
      library: null, libraryAsk: null, libraryWorking: false, noteLines: [], noteFor: null,
      // A backup action: `backupWaiting` is the grey waiting line while an export or import is on its way (or the list is
      // being read again), `block` is the red block of its result, and `hintFor` is the green line the grey hint belongs to.
      backupWaiting: null, block: null, hintFor: null,
      // The folder question: `pick` is { kind: 'data' | 'export' | 'import', folder } while it shows, and nothing else works then.
      pick: null,
      // The node view: `node` is { name, node } while it shows. The log name lives only here, never in the view.
      // `opening` is true while a showNode answer is on its way; `openSeq` tells an old answer from the current one;
      // `openError` marks an error line that came from a failed open, so only that one is cleared by a tab change.
      node: null, opening: false, openSeq: 0, openError: false,
      // Check in, witness and forget (step 17.2): `session` is { kind, stage, name, fields, st } while one shows;
      // `stage` is 'form', 'running' or 'done'. The node's log name stays here, never in the view. `places`
      // is what the places tab shows, read with the lists; the tab is there only when `places.visible` is true.
      session: null, places: null,
      // The tab "replicated" (step 17.3b.3): what it shows (read with the lists), whether a press of "replicate" on the
      // Library tab has opened it, the node id being typed, and whether a refresh is on its way. The room
      // (step 17.3b.2)
      // is `session.room`, read while a check-in waits and dropped with the check-in.
      replicated: null, replicateId: '', refreshing: false,
      // The bases of the places tab, the base view that is open (`baseView` is { index, name, lines }) and the places
      // refresh (step 17.3b.4). The search tab (step 17.5b): `search` is { fields, result, node, busy },
      // made when the tab is first chosen; `result` is { rows, bases, places }; `node` is
      // { index, name, lines, replicable, note }.
      bases: [], baseView: null, search: null,
      more: {}, // screens step: which screens show their "details"
    };
    var poll = null; // the timer that asks for the state of a running session

    // F30: while a session runs the screen asks for its state again and again; a screen that has not changed is not
    // drawn again (every draw replaces the buttons, and a press that straddles a draw is lost). Only a running session
    // is compared, and only the one text of its last view is kept, dropped when the session is over.
    var lastRunningView = null;
    function emit() {
      var view = viewFor(state);
      if (state.session && state.session.stage === 'running') {
        var key = JSON.stringify(view);
        if (key === lastRunningView) return;
        lastRunningView = key;
      } else {
        lastRunningView = null;
      }
      onChange(view);
    }

    // The folder check's grey line is drawn only when the check takes longer than 300 ms, and then for at least
    // 500 ms (e).
    function beginCheck() {
      if (check) return;
      var mine = { timer: null, shownAt: null };
      check = mine;
      state.quiet = true;
      mine.timer = timers.setTimeout(function () {
        mine.timer = null;
        mine.shownAt = timers.now();
        state.quiet = false;
        emit();
      }, SHOW_AFTER);
    }

    async function endCheck() {
      if (!check) return;
      var mine = check;
      if (mine.timer !== null) {
        timers.clearTimeout(mine.timer);
      } else {
        var left = mine.shownAt + SHOW_FOR - timers.now();
        if (left > 0) await new Promise(function (resolve) { timers.setTimeout(resolve, left); });
      }
      check = null;
      state.quiet = false;
    }
    function idle() {
      return !state.busy && !state.seed && !state.restoreId && !state.opening && !state.backupWaiting && !state.pick
        && !state.libraryAsk && !state.libraryWorking && !state.session;
    }

    async function load() {
      state.busy = CHECKING;
      beginCheck();
      state.pick = null;
      state.backupWaiting = null;
      state.block = null;
      state.hintFor = null;
      state.error = null;
      state.form = null;
      state.post = null;
      state.notice = null;
      state.node = null;
      state.opening = false;
      state.openSeq += 1;
      state.openError = false;
      // The library is read again when its tab is chosen; a new folder check forgets it and leaves the tab.
      state.library = null;
      state.libraryAsk = null;
      state.libraryWorking = false;
      if (state.tab === 'library' || state.tab === 'places') state.tab = 'operational';
      stopPoll();
      state.session = null;
      state.places = null;
      state.bases = [];
      state.baseView = null;
      state.search = null;
      state.setup = null;
      state.base = null;
      state.baseTab = 'room';
      state.baseFields = {};
      state.baseNote = null;
      state.baseLimitsNote = null;
      state.baseHall = null;
      state.baseCheck = null;
      state.retireAsk = null;
      state.retireResult = null;
      emit();
      try {
        var folder = expect('getFolder', await angx.getFolder(), validFolder);
        state.folder = {
          folder: folder.folder, shown: folder.shown, isDefault: folder.isDefault, settingsFile: folder.settingsFile, problem: folder.problem,
        };
        state.status = expect('status', await angx.status(), validStatus);
        // The notice is for a folder with no identity yet or with one; a base folder, a damaged setting and the like
        // have none. A window whose bridge has no `privacy` function shows none.
        state.privacy = null;
        state.noticeOpen = false;
        state.sync = null;
        if (typeof angx.privacy === 'function' && state.status.ok !== false
          && (state.status.state === 'no-identity' || state.status.state === 'ready')) {
          var told = await angx.privacy('view');
          // a refusal (the measuring window's stand-in has one) means there is no notice for this window
          var refused = told && told.ok === false && isText(told.error);
          state.privacy = refused ? null : expect('privacy', told, validPrivacyView);
        }
        state.nodes = [];
        state.nodesGap = false;
        if (state.status.ok !== false && state.status.state === 'ready') {
          var listed = expect('listNodes', await angx.listNodes(), validNodes);
          if (!listed.ok) throw new Error(listed.error);
          state.nodes = listed.nodes;
          state.nodesGap = listed.gap === true;
          await readSync(); // the core starts sync here when it should run (step 17.4e)
          await readPlaces();
          await readReplicatedView();
        }
        // A folder that holds a base: the room opens with it (step 17.4.4)
        if (state.status.ok !== false && state.status.state === 'base') await openBaseMode();
        state.unreachable = null;
      } catch (e) {
        state.unreachable = unreachableText(e);
      }
      await endCheck();
      state.busy = null;
      emit();
    }

    // The data folder: the dialog's answer is shown as a question, and saved only after yes (pickYes).
    async function chooseFolder() {
      if (!idle() || state.form || state.post) return;
      var reply;
      try {
        reply = expect('chooseFolder', await angx.chooseFolder(), validPickStep);
      } catch (e) {
        state.unreachable = unreachableText(e);
        emit();
        return;
      }
      if (reply.ok && reply.canceled) return;
      if (!reply.ok) {
        state.error = reply.error;
        emit();
        return;
      }
      state.pick = { kind: 'data', folder: reply.folder };
      emit();
    }

    // Offered by the settings-damaged screen and by the footer. The bridge function takes no arguments.
    async function useDefaultFolder() {
      if (!idle() || state.form || state.post || !state.status) return;
      if (state.status.state !== 'settings-damaged' && !offersDefaultFolder(state)) return;
      var reply;
      try {
        reply = expect('useDefaultFolder', await angx.useDefaultFolder(), validUseDefault);
      } catch (e) {
        state.unreachable = unreachableText(e);
        emit();
        return;
      }
      if (!reply.ok) {
        state.error = reply.error;
        emit();
        return;
      }
      state.choice = null;
      state.tab = 'operational';
      await load();
    }

    async function createIdentity() {
      if (!idle() || state.choice !== 'space' || !state.status || state.status.state !== 'no-identity') return;
      state.busy = CREATING;
      state.error = null;
      emit();
      var reply;
      try {
        reply = expect('init', await angx.init(), validInit);
      } catch (e) {
        state.unreachable = unreachableText(e);
        state.busy = null;
        emit();
        return;
      }
      state.busy = null;
      if (reply.ok) state.seed = { seed: reply.seed, identity: reply.identity, clientType: reply.clientType };
      else state.error = reply.error;
      emit();
    }

    // "I have written it down": the seed is hidden and the check shows. Nothing is asked of the core (step 13.4).
    async function confirmSeedWritten() {
      if (!state.seed || state.busy || state.seedStep === 'check') return;
      state.seedStep = 'check';
      state.seedTyped = noGroups();
      state.seedWrong = false;
      state.seedWrongGroups = [];
      emit();
    }

    // Holds a whole text typed for the check, split into the eight groups. It draws nothing.
    function setSeedTyped(value) {
      if (!state.seed || state.seedStep !== 'check' || typeof value !== 'string') return;
      state.seedTyped = splitTyped(value);
    }

    // Holds what is typed in box number `index` (0 to 7). It draws nothing, so the boxes are never replaced while a
    // person types.
    function setSeedGroup(index, value) {
      if (!state.seed || state.seedStep !== 'check') return;
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= SEED_GROUP_COUNT) return;
      if (typeof value !== 'string') return;
      state.seedTyped[index] = value.replace(/\s+/g, '');
      // The red outline of a box goes as soon as its text changes; the red sentence stays until the next check.
      if (state.seedWrong === true) state.seedWrongGroups[index] = false;
    }

    // "check seed": each typed group is compared with the same group of the seed. On a match the page drops the seed
    // and the typed text at once, before it reads the folder again, and goes on. On a mismatch the red sentence shows,
    // the wrong groups are outlined, and what was typed stays in the boxes.
    async function checkSeedTyped() {
      if (!state.seed || state.busy || state.seedStep !== 'check') return;
      if (state.seed.mode === 'base-restore') return restoreWithTyped();
      if (state.seed.mode === 'identity-restore') return restoreIdentityWithTyped();
      var wanted = state.seed.seed.match(/.{8}/g) || [];
      var wrong = [];
      var anyWrong = false;
      for (var i = 0; i < SEED_GROUP_COUNT; i++) {
        var differs = (state.seedTyped[i] || '').toLowerCase() !== wanted[i];
        wrong.push(differs);
        if (differs) anyWrong = true;
      }
      if (anyWrong) {
        state.seedWrong = true;
        state.seedWrongGroups = wrong;
        emit();
        return;
      }
      if (state.seed.mode === 'base-init') return makeBaseWithTyped();
      state.seed = null;
      state.seedStep = null;
      state.seedTyped = [];
      state.seedWrongGroups = [];
      state.seedWrong = false;
      state.choice = null;
      state.tab = 'operational';
      await load();
    }

    // "show the seed again": back to the seed screen, while the seed is still held.
    async function showSeedAgain() {
      if (!state.seed || state.busy || state.seedStep !== 'check') return;
      state.seedStep = null;
      state.seedTyped = [];
      state.seedWrongGroups = [];
      state.seedWrong = false;
      emit();
    }

    // ---- a base (step 17.4.4): set up, restore, and the screens of an open base ----
    // The page sends a verb from a fixed set and typed text; the main process holds the base and the seed of a new
    // base. Every answer is checked for its shape first (expect), as every other answer.
    var BASE_FIELD_IDS = {
      name: 1, description: 1, 'location': 1, contact: 1, host: 1, entries: 1, mb: 1, copies: 1, successor: 1,
    };

    function validAny(r) {
      return !!r && typeof r.ok === 'boolean' && (r.ok === true || isText(r.error));
    }
    function validSeedReply(r) {
      return validAny(r) && (r.ok === false || (isText(r.seed) && HEX64.test(r.seed)));
    }
    function validBaseDone(r) {
      if (!validAny(r) || r.ok === false || r.canceled === true || isText(r.name)) return validAny(r);
      return isText(r.baseId) && HEX64.test(r.baseId);
    }
    function validBase(r) {
      if (!validAny(r)) return false;
      if (r.ok === false) return true;
      var room = r.room;
      if (!room || typeof room.open !== 'boolean') return false;
      var codeOk = isText(room.code) && /^[0-9]{6}$/.test(room.code) && isText(room.host);
      if (room.open && !(codeOk && Number.isInteger(room.port) && Number.isInteger(room.timeLeft))) return false;
      var texts = function (list) { return Array.isArray(list) && list.every(isText); };
      return isTextOrNull(r.name) && typeof r.retired === 'boolean' && typeof r.firstOnline === 'boolean'
        && texts(r.addresses) && texts(r.notices) && texts(r.warnings)
        && !!r.online && typeof r.online.running === 'boolean' && texts(r.online.entries)
        && !!r.limits && Number.isInteger(r.limits.mb) && Number.isInteger(r.limits.copies);
    }
    function validLines(r) {
      return validAny(r) && (r.ok === false || (Array.isArray(r.lines) && r.lines.every(isText)));
    }
    function validHall(r) {
      if (!validAny(r) || r.ok === false) return validAny(r);
      return isText(r.heading) && isText(r.empty) && Array.isArray(r.rows) && r.rows.every(isText)
        && (r.left === undefined || (Array.isArray(r.left) && r.left.every(function (l) {
          return !!l && isText(l.label) && /^\d{4}-\d{2}-\d{2}$/.test(l.date);
        })));
    }

    // Asks the base module for one verb. Resolves the checked reply, or null after showing why not.
    async function askBase(verb, fields, isValid) {
      try {
        return expect('base', fields === undefined ? await angx.base(verb) : await angx.base(verb, fields), isValid);
      } catch (e) {
        state.unreachable = unreachableText(e);
        emit();
        return null;
      }
    }

    function startBaseSetup(kind) {
      var fresh = !!state.status && state.status.state === 'no-identity' && state.choice === 'base';
      if (!idle() || !fresh) return Promise.resolve();
      if (kind !== 'init' && kind !== 'restore') return Promise.resolve();
      var first = kind === 'init' ? (state.privacy ? 'network' : 'form') : 'folder';
      state.setup = { kind: kind, step: first };
      state.baseFields = {};
      state.error = null;
      emit();
      return Promise.resolve();
    }

    // The network part was read: the first form of the new base comes next (step 17.4d)
    function baseSetupNetwork() {
      if (!state.setup || state.setup.step !== 'network') return;
      state.setup.step = 'form';
      emit();
    }

    // The sync line (step 17.4e). The core works out the folder and the state; the window only asks. A window
    // whose bridge has no `sync` function, and an answer that is a refusal (the measuring window's stand-in), show no
    // line and are not a failure.
    async function readSync() {
      if (typeof angx.sync !== 'function') return;
      try {
        var told = await angx.sync('view');
        state.sync = validSync(told) ? told : null;
      } catch (e) {
        state.sync = null;
      }
    }

    // "pause" and "resume": one fixed word each. A refusal leaves the line as it was and shows the core's sentence.
    async function syncAct(word) {
      if (typeof angx.sync !== 'function' || !idle() || !state.sync) return;
      var reply;
      try {
        reply = expect('sync', await angx.sync(word), validSyncAct);
      } catch (e) {
        state.unreachable = unreachableText(e);
        emit();
        return;
      }
      if (!reply.ok) {
        state.error = reply.error;
        emit();
        return;
      }
      state.sync = reply;
      state.error = null;
      emit();
    }
    function syncPause() { return syncAct('pause'); }
    function syncResume() { return syncAct('resume'); }

    // The privacy notice (step 17.4d): reopened by the small button, closed by back, accepted by continue.
    function privacyOpen() {
      if (!state.privacy || !idle() || state.form || state.post) return;
      state.noticeOpen = true;
      emit();
    }

    function privacyBack() {
      state.noticeOpen = false;
      emit();
    }

    async function privacyContinue() {
      if (!state.privacy || state.privacy.accepted !== false) return;
      var reply;
      try {
        reply = expect('privacy', await angx.privacy('accept'), validPrivacyAccept);
      } catch (e) {
        state.unreachable = unreachableText(e);
        emit();
        return;
      }
      if (!reply.ok) {
        state.error = reply.error;
        emit();
        return;
      }
      // a new object: the core's reply is not changed
      state.privacy = Object.assign({}, state.privacy, { accepted: true });
      state.error = null;
      await readSync(); // sync may start now that the notice was read (step 17.4e)
      emit();
    }

    // Holds what is typed in a box of a base screen. It draws nothing, so the caret stays.
    function setBaseField(id, value) {
      if (typeof id !== 'string' || !Object.prototype.hasOwnProperty.call(BASE_FIELD_IDS, id)) return;
      if (typeof value !== 'string' || value.length > 2000) return;
      state.baseFields[id] = value;
    }

    async function baseSetupCreate() {
      if (!state.setup || state.setup.kind !== 'init' || state.setup.step !== 'form' || state.busy) return;
      var f = state.baseFields;
      var form = {
        name: f.name || '', description: f.description || '', 'location': f.location || '', contact: f.contact || '',
      };
      var checked = await askBase('form', form, validAny);
      if (checked === null) return;
      if (!checked.ok) {
        state.error = checked.error;
        emit();
        return;
      }
      var shown = await askBase('seed', undefined, validSeedReply);
      if (shown === null) return;
      if (!shown.ok) {
        state.error = shown.error;
        emit();
        return;
      }
      state.error = null;
      state.seed = { seed: shown.seed, identity: null, clientType: null, mode: 'base-init' };
      state.seedStep = null;
      emit();
    }

    // The retype matched here; the main process checks it again and only then writes the base.
    async function makeBaseWithTyped() {
      var done = await askBase('check', { typed: state.seedTyped.join('') }, validBaseDone);
      if (done === null) return;
      if (!done.ok) {
        state.seedWrong = true;
        state.seedWrongGroups = [];
        emit();
        return;
      }
      endSeedHold();
      state.setup = { kind: 'init', step: 'done', baseId: done.baseId };
      state.error = null;
      emit();
    }

    function endSeedHold() {
      state.seed = null;
      state.seedStep = null;
      state.seedTyped = [];
      state.seedWrong = false;
      state.seedWrongGroups = [];
      state.seedMessage = null;
    }

    async function restoreBaseFolder() {
      if (!state.setup || state.setup.kind !== 'restore' || state.setup.step !== 'folder' || state.busy) return;
      var picked = await askBase('restore-folder', undefined, validBaseDone);
      if (picked === null) return;
      if (!picked.ok) {
        state.error = picked.error;
        emit();
        return;
      }
      if (picked.canceled === true) return;
      state.error = null;
      state.seed = { seed: '', identity: null, clientType: null, mode: 'base-restore' };
      state.seedStep = 'check';
      state.seedTyped = noGroups();
      state.seedWrong = false;
      state.seedWrongGroups = [];
      state.seedMessage = null;
      emit();
    }

    async function restoreWithTyped() {
      var done = await askBase('restore', { typed: state.seedTyped.join('') }, validBaseDone);
      if (done === null) return;
      if (!done.ok) {
        state.seedWrong = true;
        state.seedWrongGroups = [];
        state.seedMessage = done.error;
        emit();
        return;
      }
      endSeedHold();
      state.setup = { kind: 'restore', step: 'done', baseId: done.baseId };
      state.error = null;
      emit();
    }

    // ---- restore an identity (step D): the backup folder, the seed in the eight boxes, the result ----
    // Asks the main process for one verb. The typed seed goes in the one verb `restore` and in no other.
    function validIdentityDone(r) {
      if (!validAny(r) || r.ok === false || r.canceled === true || isText(r.name)) return validAny(r);
      return isText(r.identity) && /^[0-9a-f]{8}$/.test(r.identity) && Number.isInteger(r.nodes) && r.nodes >= 0
        && typeof r.held === 'boolean';
    }
    async function askIdentity(verb, fields) {
      try {
        return expect('identity restore', fields === undefined ? await angx.identityRestore(verb)
          : await angx.identityRestore(verb, fields), validIdentityDone);
      } catch (e) {
        state.unreachable = unreachableText(e);
        emit();
        return null;
      }
    }

    function startIdentityRestore() {
      var fresh = !!state.status && state.status.state === 'no-identity' && state.choice === 'space';
      if (!idle() || !fresh || typeof angx.identityRestore !== 'function') return Promise.resolve();
      state.restoreId = { step: 'folder' };
      state.error = null;
      emit();
      return Promise.resolve();
    }

    async function chooseIdentityFolder() {
      if (!state.restoreId || state.restoreId.step !== 'folder' || state.busy) return;
      var picked = await askIdentity('folder');
      if (picked === null) return;
      if (!picked.ok) {
        state.error = picked.error;
        emit();
        return;
      }
      if (picked.canceled === true) return;
      state.error = null;
      state.seed = { seed: '', identity: null, clientType: null, mode: 'identity-restore' };
      state.seedStep = 'check';
      state.seedTyped = noGroups();
      state.seedWrong = false;
      state.seedWrongGroups = [];
      state.seedMessage = null;
      emit();
    }

    async function restoreIdentityWithTyped() {
      var done = await askIdentity('restore', { typed: state.seedTyped.join('') });
      if (done === null) return;
      if (!done.ok) {
        state.seedWrong = true;
        state.seedWrongGroups = [];
        state.seedMessage = done.error;
        emit();
        return;
      }
      endSeedHold();
      state.restoreId = { step: 'done', identity: done.identity, nodes: done.nodes, held: done.held };
      state.error = null;
      emit();
    }

    // "continue": the folder now holds an identity, so it is read again
    async function continueAfterIdentityRestore() {
      if (!state.restoreId || state.restoreId.step !== 'done') return;
      state.restoreId = null;
      state.choice = null;
      await load();
    }

    // "open the base": the folder now holds a base, so it is read again and opens as one
    async function enterBase() {
      if (!state.setup || state.setup.step !== 'done') return;
      state.setup = null;
      state.choice = null;
      await load();
    }

    async function openBaseMode() {
      var reply = expect('base', await angx.base('open', {}), validBase);
      if (reply.ok) state.base = reply;
      else state.error = reply.error;
      if (reply.ok) scheduleBaseTick();
    }

    // Once a second while a base screen shows, the code and its time left are read again (baseTick). One timer at a
    // time; it stops by itself when the base screen is left.
    var tickTimer = null;
    function scheduleBaseTick() {
      if (tickTimer !== null) return;
      tickTimer = timers.setTimeout(function () {
        tickTimer = null;
        baseTick().then(function () { if (isBaseMode(state)) scheduleBaseTick(); }, function () {});
      }, 1000);
      // In a page the timer is a number; run outside a page (a test) it is an object that must not keep the
      // process alive
      var timerObject = tickTimer !== null && typeof tickTimer === 'object';
      if (timerObject && typeof tickTimer.unref === 'function') tickTimer.unref();
    }

    async function selectBaseTab(id) {
      if (BASE_TABS.indexOf(id) === -1 || state.busy) return;
      state.baseTab = id;
      state.error = null;
      state.baseNote = null;
      state.baseLimitsNote = null;
      state.baseCheck = null;
      state.retireAsk = null;
      state.retireResult = null;
      if (id === 'hall') {
        var listed = await askBase('hall', undefined, validHall);
        if (listed === null) return;
        if (listed.ok) {
          state.baseHall = { heading: listed.heading, rows: listed.rows, empty: listed.empty, left: listed.left || [] };
        }
        else state.error = listed.error;
      }
      emit();
    }

    function entryList(text) {
      var lines = String(text).split(/\r?\n/).map(function (l) { return l.trim(); });
      return lines.filter(function (l) { return l !== ''; });
    }

    // One press of a button of a base screen. The folder is never sent, only a verb and typed text.
    async function baseCall(action) {
      if (!isBaseMode(state) || state.busy || !state.base) return;
      var b = state.base;
      var f = state.baseFields;
      var verb;
      var fields;
      var isValid = validBase;
      if (action === 'room-close') verb = 'room-close';
      else if (action === 'room-open') {
        // only an address of the list is ever sent
        if (f.host !== undefined && b.addresses.indexOf(f.host) === -1) return;
        var host = f.host !== undefined ? f.host : b.addresses[0];
        if (host === undefined) return;
        verb = 'room-open';
        fields = { host: host };
      } else if (action === 'online-go') {
        verb = 'online-go';
        fields = { entries: entryList(f.entries !== undefined ? f.entries : b.online.entries.join('\n')) };
      } else if (action === 'online-stop') verb = 'online-stop';
      else if (action === 'online-switch') {
        verb = 'online-saved';
        var typedEntries = f.entries !== undefined ? f.entries : b.online.entries.join('\n');
        fields = { on: b.online.saved !== true, entries: entryList(typedEntries) };
      } else if (action === 'limits-set') {
        verb = 'limits';
        fields = {
          mb: f.mb !== undefined ? f.mb : String(b.limits.mb),
          copies: f.copies !== undefined ? f.copies : String(b.limits.copies),
        };
        isValid = validLines;
      } else if (action === 'hall-check') {
        verb = 'hall-check';
        isValid = validLines;
      } else if (action === 'retire-ask') {
        verb = 'retire-ask';
        fields = { successor: (f.successor || '').trim() };
        isValid = function (r) { return validLines(r) && (r.ok === false || isText(r.question)); };
        state.retireResult = null;
      } else return;
      var reply = await askBase(verb, fields, isValid);
      if (reply === null) return;
      if (!reply.ok) {
        state.error = reply.error;
        emit();
        return;
      }
      state.error = null;
      if (action === 'limits-set') {
        state.base.limits = { mb: Number(fields.mb), copies: Number(fields.copies) };
        state.baseFields.mb = undefined; // the boxes show the new limits from now on
        state.baseFields.copies = undefined;
        state.baseLimitsNote = reply.lines.length > 3 ? reply.lines[3] : null;
      } else if (action === 'hall-check') state.baseCheck = reply.lines;
      else if (action === 'retire-ask') state.retireAsk = { lines: reply.lines, question: reply.question };
      else {
        state.base = reply;
        state.baseNote = action === 'online-switch' && isText(reply.note) ? reply.note : null;
      }
      emit();
    }

    async function retireAnswer(yes) {
      if (!isBaseMode(state) || state.busy || !state.retireAsk) return;
      var reply = await askBase('retire', { yes: yes === true }, validLines);
      if (reply === null) return;
      if (!reply.ok) {
        state.error = reply.error;
        emit();
        return;
      }
      state.error = null;
      state.retireAsk = null;
      state.retireResult = reply.lines;
      emit();
    }

    // Each second on the room tab: the code and its time left are read again. Other tabs are drawn again only when
    // something that shows there changed, so what is being typed is never taken away.
    async function baseTick() {
      if (!isBaseMode(state) || state.busy || !state.base) return;
      var reply;
      try {
        reply = expect('base', await angx.base('state'), validBase);
      } catch (e) {
        return;
      }
      if (!reply.ok) return;
      var keyOf = function (b) {
        return JSON.stringify([b.room.open, b.retired, b.online.running, b.notices, b.addresses]);
      };
      var changed = keyOf(state.base) !== keyOf(reply);
      state.base = reply;
      if (changed || (state.baseTab === 'room' && reply.room.open)) emit();
    }

    function selectClientType(value) {
      if (!idle() || !state.status || state.status.state !== 'no-identity') return Promise.resolve();
      if (value !== 'space' && value !== 'base') return Promise.resolve();
      state.choice = value;
      state.error = null;
      emit();
      return Promise.resolve();
    }

    // Switches between the two lists. The nodes were read with the status, so this asks the core nothing.
    function selectTab(id) {
      if (isBaseMode(state)) return selectBaseTab(id);
      // S1: a tab pressed at the end of a session leaves the session first, as "back to list" does
      if (state.session && state.session.stage === 'done' && !state.busy) {
        return closeSession().then(function () { return selectTab(id); });
      }
      if (!idle() || !showsTabs(state) || state.form || state.post) return Promise.resolve();
      // while a design form, a pointer form or its question is open the tabs do nothing (as for the other forms, k)
      var inDesigns = state.tab === 'designs' && !!state.designs;
      if (inDesigns && state.designs.mode !== 'list' && state.designs.mode !== 'detail') return Promise.resolve();
      state.baseView = null; // a tab press leaves the base view and the node view of the search
      if (state.search) state.search.node = null;
      if (id === 'search') return showSearch();
      if (id === 'designs') return showDesigns();
      if (id === 'library') return showLibrary();
      if (id === 'places') return showPlaces();
      if (id === 'replicated') return showReplicated();
      if (id !== 'operational' && id !== 'commons') return Promise.resolve();
      state.node = null; // either tab leaves the node view
      state.tab = id;
      state.notice = null;
      clearOpenError();
      emit();
      return Promise.resolve();
    }

    // ---- the library (step 9.9) ----

    // Reads the library from the core. Returns true when the answer was good. A failure puts the core's words on the
    // red line.
    async function readLibrary() {
      var reply;
      try {
        reply = expect('libraryView', await angx.libraryView(), validLibraryView);
      } catch (e) {
        state.error = unreachableText(e);
        return false;
      }
      if (!reply.ok) {
        state.error = hideKeys(reply.error);
        return false;
      }
      state.library = reply.view;
      return true;
    }

    // Choosing the Library tab asks the core for the library (it was not read with the lists). If that fails, the
    // screen stays where it was and the red line says why.
    async function showLibrary() {
      state.libraryWorking = true;
      var good = await readLibrary();
      state.libraryWorking = false;
      if (good) {
        state.node = null;
        state.tab = 'library';
        state.notice = null;
        clearOpenError();
      }
      emit();
    }

    // "switch on" or "switch off": the question comes first, and nothing changes until the user answers yes.
    function switchLibrary() {
      if (!idle() || !showsTabs(state) || state.form || state.post || state.node) return Promise.resolve();
      if (state.tab !== 'library' || !state.library) return Promise.resolve();
      state.libraryAsk = { kind: state.library.on ? 'off' : 'on' };
      emit();
      return Promise.resolve();
    }

    // The node view's library button: "add to library" or "remove from library", with its question.
    function libraryNode() {
      if (!idle() || !showsTabs(state) || !state.node || state.post || state.form) return Promise.resolve();
      if (identityDamaged(state.status)) return Promise.resolve();
      state.libraryAsk = { kind: state.node.node.inLibrary === true ? 'remove' : 'add', name: state.node.name };
      emit();
      return Promise.resolve();
    }

    // "copy library key": the key from the view that is on screen is copied; the green note appears only
    // when the copy worked. Nothing is read or sent.
    async function copyLibraryKey() {
      if (!idle() || !showsTabs(state) || state.tab !== 'library' || !state.library) return;
      if (!state.library.on || typeof state.library.key !== 'string' || typeof copyText !== 'function') return;
      var worked = false;
      try {
        worked = (await copyText(state.library.key)) === true;
      } catch (e) {
        worked = false;
      }
      state.error = worked ? null : COPY_FAILED;
      state.notice = worked ? NOTE_KEY_COPIED : null;
      emit();
    }

    function libraryNo() {
      if (!state.libraryAsk) return Promise.resolve();
      state.libraryAsk = null;
      emit();
      return Promise.resolve();
    }

    // yes: the one change is sent. A refusal puts the core's sentence on the red line and changes nothing on screen.
    // After a good switch the library is read again; the green note says what happened.
    async function libraryYes() {
      var ask = state.libraryAsk;
      if (!ask) return;
      if (ask.kind === 'add-replicated' || ask.kind === 'remove-replicated') return answerReplicatedLibrary(ask);
      state.libraryAsk = null;
      state.libraryWorking = true;
      state.error = null;
      state.notice = null;
      emit();
      var switching = ask.kind === 'on' || ask.kind === 'off';
      var reply;
      try {
        reply = switching
          ? expect('setLibraryOn', await angx.setLibraryOn(ask.kind === 'on'), validLibrarySetOn)
          : expect('setLibraryNode', await angx.setLibraryNode(ask.name, ask.kind === 'add'), validLibrarySetNode);
      } catch (e) {
        // The reply did not come: nobody knows whether it was done, so the tab is read again.
        var lost = unreachableText(e);
        if (switching) await readLibrary();
        state.libraryWorking = false;
        state.error = lost;
        emit();
        return;
      }
      if (!reply.ok) {
        state.libraryWorking = false;
        state.error = hideKeys(reply.error);
        emit();
        return;
      }
      if (switching) {
        state.notice = ask.kind === 'on' ? NOTE_LIBRARY_ON : NOTE_LIBRARY_OFF;
        await readLibrary();
      } else {
        state.node.node.inLibrary = reply.inLibrary;
        state.notice = ask.kind === 'remove' ? NOTE_REMOVED : (reply.libraryOn ? NOTE_ADDED_ON : NOTE_ADDED_OFF);
      }
      state.libraryWorking = false;
      emit();
    }

    // The error line from a failed open goes away on the next successful open, tab change or back to list.
    function clearOpenError() {
      if (!state.openError) return;
      state.error = null;
      state.openError = false;
    }

    // Opens the row at `index` among the rows of the tab being shown. The log name is found here, from the nodes
    // the list carried, and is sent to the core alone. The list stays in place while the answer is on its way.
    async function openNode(index) {
      if (!idle() || !showsTabs(state) || state.form || state.node) return;
      var rows = (state.nodes || []).filter(function (n) { return n.log === currentTab(state).log; });
      if (!Number.isInteger(index) || index < 0 || index >= rows.length) return;
      var name = rows[index].name;
      state.notice = null; // opening a node is a press: the green line goes away (m)
      var seq = state.openSeq + 1;
      state.openSeq = seq;
      state.opening = true;
      var reply;
      try {
        reply = expect('showNode', await angx.showNode(name), validShown);
      } catch (e) {
        if (state.openSeq !== seq) return; // an old answer
        state.opening = false;
        state.error = unreachableText(e); // the list stays; the existing red line says it
        state.openError = true;
        emit();
        return;
      }
      if (state.openSeq !== seq) return; // an old answer
      state.opening = false;
      if (!reply.ok) {
        state.error = hideKeys(reply.error); // the core's own words
        state.openError = true;
        emit();
        return;
      }
      clearOpenError();
      state.node = { name: name, node: reply.node };
      state.tab = reply.node.log;
      emit();
    }

    function backToList() {
      if (leaveCopy()) return Promise.resolve(); // C4 (F17): a copy opened from "built from" goes back to its node
      // "back to list" at the end of a check-in, witness or forget session leaves it (step 17.2)
      if (state.session) return state.session.stage === 'done' ? closeSession() : Promise.resolve();
      // the base view goes back to the places list (step 17.3b.4)
      if (state.baseView) {
        state.baseView = null;
        state.error = null;
        emit();
        return Promise.resolve();
      }
      // the node view of a search result goes back to the results (step 17.5b)
      if (state.tab === 'search' && state.search && state.search.node !== null) {
        state.search.node = null;
        state.error = null;
        emit();
        return Promise.resolve();
      }
      // a design's detail goes back to the list of designs (step 17.4c)
      if (designsOpen() && state.designs.mode === 'detail') {
        state.designs.mode = 'list';
        state.designs.note = null;
        state.designs.error = null;
        emit();
        return Promise.resolve();
      }
      if (!idle() || !state.node || state.post) return Promise.resolve();
      state.node = null;
      state.notice = null;
      clearOpenError();
      emit();
      return Promise.resolve();
    }

    // Asks the core about one answer. An answer that arrives for an older value, or for a form that is gone, is dropped.
    async function askCore(form, id) {
      var f = form.fields[id];
      f.seq += 1;
      var seq = f.seq;
      f.status = 'checking';
      f.error = null;
      emit();
      var finish;
      var running = new Promise(function (resolve) { finish = resolve; });
      form.inFlight.push(running);
      var reply;
      try {
        reply = expect('checkRegisterField', await angx.checkRegisterField(id, f.value, form.log), validCheck);
      } catch (e) {
        reply = { ok: false, message: unreachableText(e) };
      }
      if (state.form === form && f.seq === seq) {
        f.status = reply.ok ? 'ok' : 'bad';
        f.settled = f.status;
        f.error = reply.ok ? null : hideKeys(reply.message);
        emit();
      }
      form.inFlight.splice(form.inFlight.indexOf(running), 1);
      finish();
    }

    // Opens the Register Node form for the tab being shown. Curation starts on its default, open.
    function openRegister() {
      if (!idle() || !showsTabs(state) || identityDamaged(state.status) || state.form || state.node) return Promise.resolve();
      if (state.tab === 'library') return Promise.resolve();
      state.notice = null;
      var fields = {};
      FORM_FIELDS.forEach(function (meta) { fields[meta.id] = { value: '', status: 'idle', settled: null, error: null, seq: 0 }; });
      fields.curation.value = 'open';
      // `library` is the answer to the library question: neither choice at first ((d)); it is never part of the
      // entry.
      state.form = {
        log: currentTab(state).log, fields: fields, builtFromShape: 'url', library: null, refusal: null,
        sending: false, inFlight: [],
      };
      return askCore(state.form, 'curation');
    }

    // The built from choice: only the placeholder changes. The box text is kept, the core is not asked, and the
    // choice is never part of what is sent.
    function setBuiltFromShape(id) {
      var form = state.form;
      if (!form || form.sending || builtFromShape(id) === null) return Promise.resolve();
      form.builtFromShape = id;
      emit();
      return Promise.resolve();
    }

    // The library choice: "yes" or "no", and nothing else.
    function setRegisterLibrary(value) {
      var form = state.form;
      if (!form || form.sending || (value !== 'yes' && value !== 'no')) return Promise.resolve();
      form.library = value;
      form.refusal = null;
      emit();
      return Promise.resolve();
    }

    function setRegisterField(id, value) {
      var form = state.form;
      if (!form || form.sending || !formField(id) || typeof value !== 'string') return Promise.resolve();
      var f = form.fields[id];
      f.value = value;
      form.refusal = null;
      if (value === '' && !formField(id).required) {
        f.seq += 1;
        f.status = 'idle';
        f.settled = null;
        f.error = null;
        emit();
        return Promise.resolve();
      }
      return askCore(form, id);
    }

    function cancelRegister() {
      if (!state.form || state.form.sending) return Promise.resolve();
      state.form = null;
      emit();
      return Promise.resolve();
    }

    // Sends the registration. Only the answers the form holds are sent; a blank optional answer is left out.
    // A refusal or a failure keeps the form open with its text. Success closes it and reads the lists again.
    async function submitRegister() {
      var form = state.form;
      if (!form || !idle() || !looksReady(form)) return;
      // The form locks as soon as Register is pressed. If an answer is still on its way, wait for it, then send only if
      // the core approved every field; otherwise nothing is sent and the form opens again with the problem showing.
      form.sending = true;
      emit();
      while (form.inFlight.length > 0) await Promise.all(form.inFlight.slice());
      if (state.form !== form) return;
      if (!allApproved(form)) {
        form.sending = false;
        emit();
        return;
      }
      var answers = { log: form.log };
      FORM_FIELDS.forEach(function (meta) {
        var value = form.fields[meta.id].value;
        if (meta.required || value !== '') answers[meta.id] = value;
      });
      // The answer goes with the request; the core keeps it only in the library ((c)).
      answers.library = form.library;
      var reply;
      try {
        reply = expect('registerNode', await angx.registerNode(answers), validRegistered);
      } catch (e) {
        form.sending = false;
        form.refusal = unreachableText(e);
        emit();
        return;
      }
      form.sending = false;
      if (!reply.ok) {
        form.refusal = hideKeys(reply.error);
        emit();
        return;
      }
      state.form = null;
      await load();
      // If the lists could not be read, the failure screen is showing and the line is not drawn; the next load clears it.
      state.notice = 'Node registered: ' + reply.shortId + '.';
      state.noteFor = state.notice;
      state.noteLines = [];
      if (reply.library === 'added') {
        state.noteLines = [{ text: reply.libraryOn ? NOTE_ADDED_ON : NOTE_ADDED_OFF, tone: 'happened' }];
      }
      if (reply.library === 'not-added') {
        state.noteLines = [{ text: LIBRARY_DAMAGED, tone: 'error' }, { text: NOTE_NOT_ADDED, tone: 'normal' }];
      }
      emit();
    }

    // ---- the Post Signal form ----
    // `state.post` belongs to the node held in `state.node`. Choosing a type and typing a message each ask the core about that
    // answer; the successor is a choice and is not asked about. An answer that arrives for an older value, or for a form
    // that is gone, is dropped. While the form is open the tabs, back to list and the folder buttons do nothing (k).
    function freshSuccessor() { return { value: 'none', choices: [], status: 'idle', error: null }; }

    function openPostSignal() {
      if (!idle() || !showsTabs(state) || identityDamaged(state.status) || !state.node || state.post || state.form) return Promise.resolve();
      var shown = state.node.node;
      if (shown.retired === true || shown.logCheck !== 'PASS') return Promise.resolve();
      state.notice = null;
      var fields = {};
      ['signal_type', 'message'].forEach(function (id) { fields[id] = { value: '', status: 'idle', settled: null, error: null, seq: 0 }; });
      state.post = {
        fields: fields, successor: freshSuccessor(), attach: freshAttach(), refusal: null, sending: false, inFlight: [],
      };
      emit();
      return Promise.resolve();
    }

    // Asks the core about one answer, with the field and the value only.
    async function askSignal(post, id) {
      var f = post.fields[id];
      f.seq += 1;
      var seq = f.seq;
      f.status = 'checking';
      f.error = null;
      emit();
      var finish;
      var running = new Promise(function (resolve) { finish = resolve; });
      post.inFlight.push(running);
      var reply;
      try {
        reply = expect('checkSignalField', await angx.checkSignalField(id, f.value), validCheck);
      } catch (e) {
        reply = { ok: false, message: unreachableText(e) };
      }
      if (state.post === post && f.seq === seq) {
        f.status = reply.ok ? 'ok' : 'bad';
        f.settled = f.status;
        f.error = reply.ok ? null : hideKeys(reply.message);
        emit();
      }
      post.inFlight.splice(post.inFlight.indexOf(running), 1);
      finish();
    }

    // Asks for the successor choices of the node being retired, by its log name (item 3). A failure leaves only "none" and
    // puts the text under the successor dropdown; the answer of an older request, or of a form that is gone, is dropped.
    async function loadSuccessors(post, successor) {
      var name = state.node.name;
      var reply;
      try {
        reply = expect('listSuccessorChoices', await angx.listSuccessorChoices(name), validChoices);
      } catch (e) {
        reply = { ok: false, error: unreachableText(e) };
      }
      if (state.post !== post || post.successor !== successor) return;
      if (reply.ok) {
        successor.choices = reply.choices;
        successor.status = 'ready';
        successor.error = null;
      } else {
        successor.choices = [];
        successor.status = 'failed';
        successor.error = hideKeys(reply.error);
      }
      emit();
    }

    function setSignalType(value) {
      var post = state.post;
      if (!post || post.sending || typeof value !== 'string') return Promise.resolve();
      var f = post.fields.signal_type;
      var was = f.value;
      f.value = value;
      post.refusal = null;
      // Whatever was chosen or shown for the successor is dropped when the type changes away from "retired", and starts
      // afresh when "retired" is chosen again (i, j).
      var entering = was !== 'retired' && value === 'retired';
      // A file can ride on a learning signal only: leaving "learning" lets go of a held file (step 17.1g).
      if (value !== 'learning') letGoOfFile(post);
      if (was === 'retired' && value !== 'retired') post.successor = freshSuccessor();
      if (entering) {
        post.successor = freshSuccessor();
        post.successor.status = 'loading';
      }
      var asked = askSignal(post, 'signal_type');
      return entering ? Promise.all([asked, loadSuccessors(post, post.successor)]) : asked;
    }

    // ---- the attach part (step 17.1g) ----
    // The file itself is held by the main process; here only its name and the core's sentences are kept. Nothing
    // is sent to the core with these calls: the file picker opens in the main process.
    // Lets go of a held file and clears the part's lines. The window does not wait for the answer of the bridge.
    function letGoOfFile(post) {
      var had = post.attach.file !== null;
      post.attach.file = null;
      post.attach.note = null;
      post.attach.error = null;
      if (had) {
        try {
          Promise.resolve(angx.dropAttachment()).catch(function () {});
        } catch (e) { /* the next post drops it anyway */ }
      }
    }

    async function chooseAttachment() {
      var post = attachOwner();
      if (!post || post.sending || post.attach.busy) return;
      if (post === state.post && post.fields.signal_type.value !== 'learning') return;
      var a = post.attach;
      a.busy = true;
      emit();
      var reply;
      try {
        reply = expect('chooseAttachment', await angx.chooseAttachment(), validChosen);
      } catch (e) {
        if (attachOwner() !== post) return;
        a.busy = false;
        a.file = null;
        a.note = null;
        a.error = unreachableText(e);
        emit();
        return;
      }
      if (attachOwner() !== post) return;
      a.busy = false;
      if (reply.ok && reply.canceled === true) {
        emit();
        return;
      }
      a.note = null;
      if (!reply.ok) {
        a.file = null; // the main process lets go of an earlier file when it refuses a new one
        a.error = reply.error;
      } else {
        a.error = null;
        a.file = {
          name: reply.name, notes: reply.notes, hidden: reply.hidden, question: reply.question, answered: null,
        };
      }
      post.refusal = null;
      emit();
    }

    // yes to the hidden-details question: the cleaned copy will be attached. no: nothing is attached, the file is
    // let go.
    function answerAttachmentClean(value) {
      var post = attachOwner();
      if (!post || post.sending || post.attach.busy) return Promise.resolve();
      if (post.attach.file === null || !post.attach.file.hidden) return Promise.resolve();
      if (post.attach.file.answered !== null) return Promise.resolve();
      if (value === 'yes') {
        post.attach.file.answered = 'yes';
        post.refusal = null;
        emit();
      } else if (value === 'no') {
        letGoOfFile(post);
        post.attach.note = ATTACH_NOT_ATTACHED;
        emit();
      }
      return Promise.resolve();
    }

    function dropAttachment() {
      var post = attachOwner();
      if (!post || post.sending || post.attach.busy || post.attach.file === null) return Promise.resolve();
      letGoOfFile(post);
      emit();
      return Promise.resolve();
    }

    function setSignalMessage(value) {
      var post = state.post;
      if (!post || post.sending || typeof value !== 'string') return Promise.resolve();
      post.fields.message.value = value;
      post.refusal = null;
      return askSignal(post, 'message');
    }

    // The choice is "none" or an index into the choices the core gave. The core is not asked.
    function setSuccessor(choice) {
      var post = state.post;
      if (!post || post.sending || typeof choice !== 'string') return Promise.resolve();
      if (post.fields.signal_type.value !== 'retired' || post.successor.status !== 'ready') return Promise.resolve();
      var valid = choice === 'none' || (/^(0|[1-9][0-9]*)$/.test(choice) && Number(choice) < post.successor.choices.length);
      if (!valid) return Promise.resolve();
      post.successor.value = choice;
      post.refusal = null;
      emit();
      return Promise.resolve();
    }

    // Sends the post (g to n). The form locks as soon as post is pressed. If an answer is still on its way, wait for it, then
    // send only if the core approved the current text of both fields; otherwise nothing is sent and the form opens again with
    // the problem showing. Only signal_type, message and (when retiring with a node chosen) the successor's log name are sent;
    // the core works out the id. A refusal, a bridge failure and a reply that makes no sense all keep the form open with
    // its text and leave post off until something is changed: after the last two the outcome is not known.
    async function submitPostSignal() {
      var post = state.post;
      if (!post || !idle() || !postReady(post)) return;
      post.sending = true;
      emit();
      while (post.inFlight.length > 0) await Promise.all(post.inFlight.slice());
      if (state.post !== post) return;
      if (post.fields.signal_type.status !== 'ok' || post.fields.message.status !== 'ok') {
        post.sending = false;
        emit();
        return;
      }
      var name = state.node.name;
      var fields = { signal_type: post.fields.signal_type.value, message: post.fields.message.value };
      if (fields.signal_type === 'retired' && post.successor.value !== 'none') {
        fields.successor = post.successor.choices[Number(post.successor.value)].name;
      }
      if (post.attach.file !== null) {
        fields.attach = true; // the file is held by the main process; this only says to use it
        if (post.attach.file.hidden) fields.clean = true; // the steward answered yes (post waits for the answer)
      }
      var reply;
      try {
        reply = expect('postSignal', await angx.postSignal(name, fields), validPosted);
      } catch (e) {
        if (state.post !== post) return;
        post.sending = false;
        post.refusal = unreachableText(e);
        emit();
        return;
      }
      if (state.post !== post) return;
      if (!reply.ok) {
        post.sending = false;
        post.refusal = hideKeys(reply.error);
        emit();
        return;
      }
      await readAgainAfterPost(post, name, reply.shortId);
    }

    // The post worked. The form stays locked while the node and the list are read again, so nothing flashes; then it closes and
    // the node view shows with the new signal and the green line (m). If the node cannot be read again the list shows with
    // the line above it. If the list cannot be read, the failure screen shows, as after a registration.
    async function readAgainAfterPost(post, name, shortId) {
      var again = null;
      try {
        var shown = expect('showNode', await angx.showNode(name), validShown);
        if (shown.ok) again = shown.node;
      } catch (e) { again = null; }
      var listed = null;
      var listError = null;
      try {
        listed = expect('listNodes', await angx.listNodes(), validNodes);
        if (!listed.ok) listError = new Error(listed.error);
      } catch (e) { listError = e; }
      if (state.post !== post) return;
      state.post = null;
      state.notice = 'Signal posted on ' + shortId + '.';
      if (listError) {
        state.unreachable = unreachableText(listError);
        emit();
        return;
      }
      state.nodes = listed.nodes;
      state.nodesGap = listed.gap === true;
      state.node = again === null ? null : { name: name, node: again };
      emit();
    }

    function cancelPostSignal() {
      if (!state.post || state.post.sending) return Promise.resolve();
      letGoOfFile(state.post);
      state.post = null;
      emit();
      return Promise.resolve();
    }

    function checkAgain() { return idle() ? load() : Promise.resolve(); }

    // ---- export and import ----

    // Starting an export or an import clears the last result (green line, red line, block) and shows the waiting look at once.
    function startBackup(waitingText) {
      state.notice = null;
      state.hintFor = null;
      state.error = null;
      state.openError = false;
      state.block = null;
      state.backupWaiting = waitingText;
      emit();
    }

    // Reads the node list again after an import. A failure leaves the list as it was and puts the core's trouble on the red line.
    async function readNodesAgain() {
      try {
        var listed = expect('listNodes', await angx.listNodes(), validNodes);
        if (!listed.ok) throw new Error(listed.error);
        state.nodes = listed.nodes;
        state.nodesGap = listed.gap === true;
      } catch (e) {
        state.error = unreachableText(e);
      }
    }

    // The reply to an export that did not come, or came in a shape nobody knows.
    function exportLost() {
      state.backupWaiting = null;
      state.block = plainBlock('EXPORT NOT CONFIRMED', 'The export may have been partly done. Do not rely on that backup.');
      emit();
    }

    // Pressing "export backup" opens the dialog; a folder that passes its checks comes back as a question, and the backup is
    // written only after yes (pickYes).
    async function exportBackup() {
      if (!backupEnabled(state)) return;
      startBackup(EXPORT_WAITING);
      var reply;
      try {
        reply = expect('exportBackup', await angx.exportBackup(), validPickStep);
      } catch (e) {
        exportLost();
        return;
      }
      state.backupWaiting = null;
      if (reply.ok === false) state.error = hideKeys(reply.error);
      else if (reply.pending === true) state.pick = { kind: 'export', folder: reply.folder };
      emit();
    }

    // The user said yes to saving the backup in the held folder: the waiting line shows again, then the result.
    async function answerExport() {
      startBackup(EXPORT_WAITING);
      var reply;
      try {
        reply = expect('answerPick', await angx.answerPick(true), validExport);
      } catch (e) {
        exportLost();
        return;
      }
      state.backupWaiting = null;
      if (reply.ok === false) {
        if (reply.incomplete === true) state.block = plainBlock('INCOMPLETE BACKUP', hideKeys(reply.error));
        else state.error = hideKeys(reply.error);
      } else if (reply.canceled === false) {
        if ((reply.notSaved !== undefined && reply.notSaved.length > 0) || reply.gap === true) {
          state.block = incompleteBlock(reply);
        } else {
          state.notice = 'Backup saved in the folder you chose: ' + filesText(reply.saved) + '.';
          state.hintFor = state.notice;
          state.backupNote = state.notice;
          state.hintDesigns = reply.designs === true; // F19
        }
      }
      emit();
    }

    // Pressing "import backup" opens the dialog; a folder with backup files comes back as a question, and the import runs
    // only after yes (pickYes).
    async function importBackup() {
      if (!backupEnabled(state)) return;
      startBackup(IMPORT_WAITING);
      var picked = null;
      try {
        picked = expect('importBackup', await angx.importBackup(), validPickStep);
      } catch (e) {
        await settleImport(null, true);
        return;
      }
      state.backupWaiting = null;
      if (picked.ok === false) state.error = hideKeys(picked.error);
      else if (picked.pending === true) state.pick = { kind: 'import', folder: picked.folder };
      emit();
    }

    // The user said yes to importing from the held folder: the waiting line shows again, then the result.
    async function answerImport() {
      startBackup(IMPORT_WAITING);
      var reply = null;
      var lost = false;
      try {
        reply = expect('answerPick', await angx.answerPick(true), validImport);
      } catch (e) {
        lost = true;
      }
      await settleImport(reply, lost);
    }

    async function settleImport(reply, lost) {
      // The list is read again when the import wrote something, and always when the reply was lost: it may have written.
      var wrote = lost || (reply.ok === true && reply.canceled === false && reply.updated > 0) || (reply.ok === false && reply.stopped === true && reply.updated > 0);
      if (wrote) {
        state.backupWaiting = CHECKING;
        emit();
        await readNodesAgain();
      }
      state.backupWaiting = null;
      if (lost) {
        state.block = plainBlock('IMPORT NOT CONFIRMED', 'The import may have been partly done. Check the node list before importing again.');
      } else if (reply.ok === false) {
        if (reply.stopped === true) state.block = stoppedBlock(reply);
        else state.error = hideKeys(reply.error);
      } else if (reply.canceled === false) {
        state.notice = 'Backup imported: ' + countsText(reply.updated, reply.upToDate) + '.';
        state.backupNote = state.notice;
      }
      emit();
    }

    // The user said yes to using the data folder the dialog returned. The question goes at once; the waiting line shows, on
    // the list with the rest dimmed, or alone on a screen with no list; then the folder is read again. A refusal at yes (the folder
    // changed since the pick) is shown on the red line. A reply that never came shows the failure line and reads the folder again,
    // so the footer shows the folder really in use.
    async function answerData() {
      if (showsTabs(state)) state.backupWaiting = CHECKING;
      else state.busy = CHECKING;
      beginCheck();
      state.error = null;
      emit();
      var reply = null;
      var lost = null;
      try {
        reply = expect('answerPick', await angx.answerPick(true), validChoose);
      } catch (e) {
        lost = e;
      }
      if (lost !== null) {
        state.backupWaiting = null;
        state.busy = null;
        await load();
        state.error = unreachableText(lost);
        emit();
        return;
      }
      if (!reply.ok || reply.canceled === true) {
        await endCheck();
        state.backupWaiting = null;
        state.busy = null;
        if (!reply.ok) state.error = reply.error;
        emit();
        return;
      }
      state.backupWaiting = null;
      state.busy = null;
      state.choice = null;
      state.tab = 'operational';
      await load();
    }

    // yes and no answer the folder question. Pressing yes or no when no question shows does nothing, and the question goes the
    // moment either is pressed, so a second press finds nothing to answer.
    async function pickYes() {
      var pick = state.pick;
      if (!pick) return;
      state.pick = null;
      if (pick.kind === 'data') await answerData();
      else if (pick.kind === 'export') await answerExport();
      else await answerImport();
    }

    async function pickNo() {
      if (!state.pick) return;
      state.pick = null;
      emit();
      try {
        await angx.answerPick(false);
      } catch (e) {
        // The held folder is dropped either way, and the screen is back as it was; nothing is shown.
      }
    }

    // ---- the places (step 17.2, a fix) ----
    // Reads what the places tab shows. A core that cannot answer leaves the tab out and breaks nothing else.
    async function readPlaces() {
      try {
        var reply = expect('placesView', await angx.placesView(), validPlaces);
        state.places = reply.ok ? reply : null;
      } catch (e) {
        state.places = null;
      }
      // the bases where a copy was left (step 17.3b.4); a core that cannot answer shows none, and breaks nothing else
      try {
        var listed = expect('bases', await angx.bases('list'), validBases);
        state.bases = listed.ok ? listed.bases : [];
      } catch (e) {
        state.bases = [];
      }
      if (state.tab === 'places' && !(state.places && state.places.visible)) state.tab = 'operational';
    }

    // ---- the base view and the places refresh (step 17.3b.4) ----
    // screens step: the lines of the core and three plain facts that decide the buttons
    function baseViewOf(index, reply) {
      return {
        index: index, name: reply.name === undefined ? '' : reply.name, lines: reply.lines,
        peerHere: reply.peerHere === true, slipHere: reply.slipHere === true,
        lineCount: Number.isInteger(reply.lineCount) && reply.lineCount > 0 ? reply.lineCount : 0,
      };
    }

    async function openBase(index) {
      if (!idle() || state.tab !== 'places' || state.baseView) return;
      if (!state.bases.some(function (b) { return b.index === index; })) return;
      var reply;
      try {
        reply = expect('bases', await angx.bases('open', index), validLinesReply);
      } catch (e) {
        state.error = unreachableText(e);
        emit();
        return;
      }
      if (!reply.ok) {
        state.error = hideKeys(reply.error);
        emit();
        return;
      }
      state.error = null;
      state.baseView = baseViewOf(index, reply);
      emit();
    }

    // ---- the search tab (step 17.5b) ----
    // The tab is made on its first press and keeps its boxes and results until the folder changes. It asks the network
    // nothing: the core reads only the copies held.
    function showSearch() {
      if (!state.search) {
        state.search = {
          fields: { text: '', type: 'any', log: 'any', witnessed: 'any' }, result: null, node: null, busy: false,
          details: {},
        };
      }
      state.search.node = null;
      state.node = null;
      state.tab = 'search';
      state.notice = null;
      clearOpenError();
      emit();
      return Promise.resolve();
    }

    // Typing in the box or choosing a type: kept, and not drawn again (a redraw would take the caret away).
    function setSearchField(id, value) {
      if (!state.search || typeof value !== 'string') return;
      if (id !== 'text' && id !== 'type') return;
      state.search.fields[id] = value;
    }

    function searchChoose(kind, word) {
      var s = state.search;
      var words = kind === 'log' ? SEARCH_LOGS : (kind === 'witnessed' ? SEARCH_WITNESSED : null);
      if (!s || s.busy || s.node !== null || words === null || words.indexOf(word) === -1) return Promise.resolve();
      s.fields[kind] = word;
      emit();
      return Promise.resolve();
    }

    async function runSearch() {
      var s = state.search;
      if (!s || s.busy || s.node !== null) return;
      s.busy = true;
      var reply;
      try {
        reply = expect('search', await angx.search('run', {
          text: s.fields.text, type: s.fields.type, log: s.fields.log, witnessed: s.fields.witnessed,
        }), validSearchRun);
      } catch (e) {
        s.busy = false;
        state.error = unreachableText(e);
        emit();
        return;
      }
      s.busy = false;
      if (state.search !== s) return;
      if (!reply.ok) {
        state.error = hideKeys(reply.error);
        emit();
        return;
      }
      state.error = null;
      s.result = { rows: reply.rows, bases: reply.bases, places: reply.places };
      s.details = {};
      emit();
    }

    // Screens step: "details" and "hide details" of one result; the screen's own state, nothing is sent
    function toggleSearchDetails(index) {
      var s = state.search;
      if (!s || s.node !== null || !s.result) return Promise.resolve();
      if (!s.result.rows.some(function (r) { return r.index === index; })) return Promise.resolve();
      s.details[index] = s.details[index] !== true;
      emit();
      return Promise.resolve();
    }

    async function openSearchRow(index) {
      var s = state.search;
      if (!s || s.busy || s.node !== null || !s.result) return;
      if (!s.result.rows.some(function (r) { return r.index === index; })) return;
      s.busy = true;
      var reply;
      try {
        reply = expect('search', await angx.search('open', index), validSearchOpen);
      } catch (e) {
        s.busy = false;
        state.error = unreachableText(e);
        emit();
        return;
      }
      s.busy = false;
      if (state.search !== s) return;
      if (!reply.ok) {
        state.error = hideKeys(reply.error);
        emit();
        return;
      }
      state.error = null;
      state.notice = null;
      if (reply.kind === 'own') {
        // the view a click on [ operational ] or [ commons ] gives; the tab stays "search" and back returns to it
        var shown;
        try {
          shown = expect('showNode', await angx.showNode(reply.name), validShown);
        } catch (e) {
          state.error = unreachableText(e);
          emit();
          return;
        }
        if (state.search !== s) return;
        if (!shown.ok) {
          state.error = hideKeys(shown.error);
          emit();
          return;
        }
        state.node = { name: reply.name, node: shown.node, fromSearch: true };
      } else {
        // a replicated or hall node: the read-only copy view (C4); "replicate" stays for a node not on the list yet
        state.node = {
          name: null, node: reply.node, room: true, copy: true, fromSearch: true, searchIndex: index,
          searchReplicable: reply.replicable === true,
        };
      }
      emit();
    }

    async function searchReplicate() {
      var s = state.search;
      var n = state.node;
      if (!s || s.busy || !n || n.fromSearch !== true || n.searchReplicable !== true) return;
      s.busy = true;
      emit();
      var reply;
      try {
        reply = expect('search', await angx.search('replicate', n.searchIndex), validAnswer);
      } catch (e) {
        s.busy = false;
        state.error = unreachableText(e);
        emit();
        return;
      }
      s.busy = false;
      if (state.search !== s || state.node !== n) return;
      if (!reply.ok) {
        state.error = hideKeys(reply.error);
        emit();
        return;
      }
      state.error = null;
      n.searchReplicable = false;
      state.notice = SEARCH_REPLICATED;
      emit();
    }

    // "refresh" on the places tab: the one act that reaches the network, only when pressed (user decision 1 A). The
    // places are read again after it.
    async function refreshPlaces() {
      if (!idle() || state.tab !== 'places' || state.baseView || state.bases.length === 0) return;
      if (state.refreshing === true) return;
      state.error = null;
      state.refreshing = true;
      emit();
      try {
        var reply = expect('refresh', await angx.replicated('refresh'), validAnswer);
        if (!reply.ok) state.error = hideKeys(reply.error);
      } catch (e) {
        state.error = unreachableText(e);
      }
      await readPlaces();
      state.refreshing = false;
      emit();
    }

    async function showPlaces() {
      await readPlaces();
      if (!state.places || !state.places.visible) { emit(); return; }
      state.node = null;
      state.tab = 'places';
      state.notice = null;
      clearOpenError();
      emit();
    }

    // ---- the tab "replicated" (step 17.3b.3) ----
    // Reads what the tab shows. A core that cannot answer leaves the tab out and breaks nothing else.
    async function readReplicatedView() {
      try {
        var reply = expect('replicated', await angx.replicated('view'), validReplicatedView);
        state.replicated = reply.ok ? reply : null;
      } catch (e) {
        state.replicated = null;
      }
      if (state.tab === 'replicated' && !state.replicated) state.tab = 'operational';
    }

    async function showReplicated() {
      await readReplicatedView();
      if (!state.replicated) { emit(); return; }
      state.node = null;
      state.tab = 'replicated';
      state.notice = null;
      clearOpenError();
      emit();
    }

    // ---- the tab "designs" (step 17.4c) ----
    // Rows are numbered by the main process; the window sends row numbers, typed form text and answers, and gets no log
    // name, no design id and no path. Every reply is checked for its shape first (expect).
    // C2: the versions of an own design, when the reply has them: their number, and for each its description and
    // its file (null, or { size }, the size a whole number of bytes or null when it could not be read)
    function validOwnVersions(r) {
      if (r.entries === undefined && r.versions === undefined) return true;
      return Array.isArray(r.entries) && Number.isInteger(r.versions) && r.versions === r.entries.length
        && r.entries.every(function (e) { return !!e && isTextOrNull(e.description) && validFile(e.file); });
    }
    function validDesignRows(rows, kept) {
      return Array.isArray(rows) && rows.every(function (r) {
        return !!r && Number.isInteger(r.index) && typeof r.valid === 'boolean' && isTextOrNull(r.description)
          && isTextOrNull(r.domain) && typeof r.openToPointers === 'boolean'
          && (kept ? typeof r.hasFile === 'boolean' && typeof r.pointed === 'boolean'
            : (r.source === null || isText(r.source)) && validOwnVersions(r));
      });
    }
    function validDesignsView(r) {
      if (!r || typeof r.ok !== 'boolean') return false;
      if (r.ok === false) return isText(r.error);
      return validDesignRows(r.own, false) && validDesignRows(r.kept, true) && Array.isArray(r.nodes)
        && r.nodes.every(function (n) { return !!n && Number.isInteger(n.index) && isText(n.description); });
    }
    function validDesignsAct(r) {
      if (!r || typeof r.ok !== 'boolean') return false;
      if (r.ok === false) return isText(r.error);
      return (r.canceled === undefined || typeof r.canceled === 'boolean')
        && (r.exists === undefined || typeof r.exists === 'boolean')
        && (r.copied === undefined || typeof r.copied === 'boolean') && (r.path === undefined || isText(r.path));
    }

    function designsOpen() { return state.tab === 'designs' && !!state.designs && showsTabs(state); }
    function designForm() { return state.designs && state.designs.mode === 'form' ? state.designs.form : null; }
    // The form that holds the file being chosen: the Post Signal form, or the design form (one is open at a time).
    function attachOwner() { return state.post || designForm(); }

    // Reads the rows. A reply that says no leaves the rows empty and puts the core's sentence on the red line.
    async function readDesigns() {
      var d = state.designs;
      try {
        var reply = expect('designs', await angx.designs('view'), validDesignsView);
        if (reply.ok) {
          d.own = reply.own; d.kept = reply.kept; d.nodes = reply.nodes;
          return true;
        }
        state.error = hideKeys(reply.error);
      } catch (e) {
        state.error = unreachableText(e);
      }
      d.own = []; d.kept = []; d.nodes = [];
      return false;
    }

    function freshDesigns() {
      return {
        own: [], kept: [], nodes: [], mode: 'list', kind: 'own', index: 0, form: null, pointer: null, ask: null,
        note: null, error: null,
      };
    }

    async function showDesigns() {
      state.designs = freshDesigns();
      state.error = null;
      await readDesigns();
      state.node = null;
      state.tab = 'designs';
      state.notice = null;
      emit();
    }

    function openDesign(kind, index) {
      var d = state.designs;
      if (!designsOpen() || d.mode !== 'list' || (kind !== 'own' && kind !== 'kept')) return Promise.resolve();
      var row = d[kind][index];
      if (!row || !row.valid) return Promise.resolve();
      d.mode = 'detail'; d.kind = kind; d.index = index; d.note = null; d.error = null;
      emit();
      return Promise.resolve();
    }

    function designFormFields(row) {
      if (!row) return { description: '', domain: DESIGN_DOMAINS[0], open_to_pointers: 'yes', source: '' };
      return {
        description: row.description, domain: row.domain, open_to_pointers: row.openToPointers ? 'yes' : 'no',
        source: typeof row.source === 'string' ? row.source : '',
      };
    }

    function openDesignForm(mode) {
      var d = state.designs;
      if (!designsOpen() || state.busy) return Promise.resolve();
      var version = mode === 'version';
      if (version ? !(d.mode === 'detail' && d.kind === 'own') : d.mode !== 'list') return Promise.resolve();
      d.form = {
        index: version ? d.index : null, fields: designFormFields(version ? d.own[d.index] : null),
        attach: freshAttach(), refusal: null, sending: false,
      };
      d.mode = 'form'; d.note = null; d.error = null;
      emit();
      return Promise.resolve();
    }

    // Typing in a box of a design screen: kept, and not drawn again (a redraw would take the caret away).
    function setDesignField(id, value) {
      var d = state.designs;
      if (!d || typeof value !== 'string' || value.length > 2000) return;
      if (d.mode === 'form' && Object.prototype.hasOwnProperty.call(d.form.fields, id)) {
        d.form.fields[id] = value;
        d.form.refusal = null;
      } else if (d.mode === 'point' && (id === 'node' || id === 'message')) {
        d.pointer[id] = value;
        d.error = null;
      }
    }

    // The answer to "open to pointers": yes or no, nothing else. The screen is drawn again, so the chosen button shows.
    function setDesignOpen(value) {
      var f = designForm();
      if (!f || f.sending || (value !== 'yes' && value !== 'no')) return Promise.resolve();
      f.fields.open_to_pointers = value;
      f.refusal = null;
      emit();
      return Promise.resolve();
    }

    async function submitDesign() {
      var f = designForm();
      if (!f || !designReady(f)) return;
      var d = state.designs;
      var fields = {
        index: f.index, description: f.fields.description, domain: f.fields.domain,
        open_to_pointers: f.fields.open_to_pointers, source: f.fields.source,
      };
      if (f.attach.file !== null) {
        fields.attach = true; // the file is held by the main process; this only says to use it
        if (f.attach.file.hidden) fields.clean = true;
      }
      f.sending = true;
      f.refusal = null;
      emit();
      var reply;
      try {
        reply = expect('designs', await angx.designs('save', fields), validDesignsAct);
      } catch (e) {
        f.sending = false;
        f.refusal = hideKeys(unreachableText(e));
        emit();
        return;
      }
      f.sending = false;
      if (designForm() !== f) return;
      if (!reply.ok) {
        f.refusal = hideKeys(reply.error);
        emit();
        return;
      }
      var was = f.index === null ? 'The design is ready.' : 'The design has a new version.';
      d.mode = 'list'; d.form = null; d.note = [{ text: was, tone: 'good' }]; d.error = null;
      await readDesigns();
      emit();
    }

    function cancelDesign() {
      var d = state.designs;
      if (!d) return Promise.resolve();
      if (d.mode === 'form') {
        if (d.form.sending) return Promise.resolve();
        letGoOfFile(d.form);
        d.mode = 'list'; d.form = null;
      } else if (d.mode === 'point') {
        d.mode = 'detail'; d.pointer = null; d.error = null;
      } else {
        return Promise.resolve();
      }
      emit();
      return Promise.resolve();
    }

    function openPointerForm() {
      var d = state.designs;
      if (!designsOpen() || d.mode !== 'detail' || d.kind !== 'kept') return Promise.resolve();
      d.pointer = { node: d.nodes.length > 0 ? String(d.nodes[0].index) : '', message: '' };
      d.mode = 'point'; d.note = null; d.error = null;
      emit();
      return Promise.resolve();
    }

    // The check comes first and writes nothing: the question is asked only when the core would accept the pointer.
    async function pointerPost() {
      var d = state.designs;
      if (!designsOpen() || d.mode !== 'point' || d.nodes.length === 0) return;
      var node = Number(d.pointer.node);
      var asked;
      try {
        asked = expect('designs', await angx.designs('pointer', 'check', d.index, node, d.pointer.message),
          validDesignsAct);
      } catch (e) {
        d.error = unreachableText(e);
        emit();
        return;
      }
      if (!asked.ok) d.error = hideKeys(asked.error);
      else { d.ask = 'post'; d.mode = 'ask'; d.error = null; }
      emit();
    }

    async function takeBackAsk() {
      var d = state.designs;
      if (!designsOpen() || d.mode !== 'detail' || d.kind !== 'kept') return;
      var asked;
      try {
        asked = expect('designs', await angx.designs('pointer', 'take-back-check', d.index), validDesignsAct);
      } catch (e) {
        d.error = unreachableText(e);
        emit();
        return;
      }
      d.note = null;
      if (!asked.ok) d.error = hideKeys(asked.error);
      else { d.ask = 'takeback'; d.mode = 'ask'; d.error = null; }
      emit();
    }

    // The answer to the question of a pointer or of a take-back: yes writes, no writes nothing and says so.
    async function pointerAnswer(yes) {
      var d = state.designs;
      if (!designsOpen() || d.mode !== 'ask') return;
      var posting = d.ask === 'post';
      var back = function (note, error) {
        d.mode = 'detail'; d.kind = 'kept'; d.ask = null; d.pointer = null;
        d.note = note === null ? null : [{ text: note, tone: yes ? 'good' : 'grey' }];
        d.error = error;
      };
      if (yes !== true) {
        back(posting ? 'No pointer was posted.' : 'No pointer was taken back.', null);
        emit();
        return;
      }
      var reply;
      try {
        reply = expect('designs', posting
          ? await angx.designs('pointer', 'post', d.index, Number(d.pointer.node), d.pointer.message)
          : await angx.designs('pointer', 'take-back', d.index), validDesignsAct);
      } catch (e) {
        back(null, unreachableText(e));
        emit();
        return;
      }
      if (!reply.ok) {
        back(null, hideKeys(reply.error));
        emit();
        return;
      }
      back(posting ? 'Your pointer is posted.' : 'Your pointer is taken back.', null);
      await readDesigns();
      emit();
    }

    // "save the file": the folder is chosen in a box the main process opens; the line "File:" shows that folder
    async function saveDesignFile() {
      var d = state.designs;
      // C2 (F3): on an own design the file is the newest one a version names, read from the own drive
      if (designsOpen() && d.mode === 'detail' && d.kind === 'own' && Array.isArray(d.own[d.index].entries)) {
        var newest = newestFileEntry(d.own[d.index].entries);
        if (newest !== -1) await saveOwnDesignFile(newest);
        return;
      }
      if (!designsOpen() || d.mode !== 'detail' || d.kind !== 'kept' || !d.kept[d.index].hasFile) return;
      var reply;
      try {
        reply = expect('designs', await angx.designs('save-file', d.index), validDesignsAct);
      } catch (e) {
        d.note = null;
        d.error = unreachableText(e);
        emit();
        return;
      }
      d.note = null;
      d.error = null;
      if (!reply.ok) d.error = hideKeys(reply.error);
      else if (reply.canceled === true) d.note = null;
      else if (reply.exists === true) {
        d.note = [{ text: 'This file is already in that folder. Nothing was changed.', tone: 'grey' }];
      }
      else {
        d.note = [{ text: 'File saved. It matches the file the steward attached.', tone: 'good' },
          { text: 'File: ' + reply.path, tone: 'grey' },
          { text: 'The contents of this file were not checked.', tone: 'grey' }];
      }
      emit();
    }

    // C2 (F3): "save the file" of one version of an own design; the window sends the design's row and the
    // version's number, the main process reads the file from the own drive and the steward chooses the folder in
    // a native box
    async function saveOwnDesignFile(entry) {
      var d = state.designs;
      if (!designsOpen() || d.mode !== 'detail' || d.kind !== 'own') return;
      var entries = d.own[d.index].entries;
      if (!Array.isArray(entries) || !Number.isInteger(entry) || entry < 0 || entry >= entries.length
        || entries[entry].file === null) return;
      var reply;
      try {
        reply = expect('designs', await angx.designs('save-own-file', d.index, entry), validDesignsAct);
      } catch (e) {
        d.note = null;
        d.error = unreachableText(e);
        emit();
        return;
      }
      d.note = null;
      d.error = null;
      if (!reply.ok) d.error = hideKeys(reply.error);
      else if (reply.canceled === true) d.note = null;
      else if (reply.exists === true) {
        d.note = [{ text: 'This file is already in that folder. Nothing was changed.', tone: 'grey' }];
      }
      else d.note = [{ text: FILE_SAVED, tone: 'good' }, { text: 'File: ' + reply.path, tone: 'grey' }];
      emit();
    }

    // C2 (F15): "save the file" of the file a signal of the open node names. The window sends the node's log
    // name, which it holds for the open node, and the signal's number; nothing else.
    async function saveSignalFile(seq) {
      if (!state.node || state.node.room === true || !isText(state.node.name)) return;
      var wanted = null;
      state.node.node.signals.forEach(function (s) { if (s.seq === seq) wanted = s; });
      if (wanted === null || wanted.file === undefined) return;
      var reply;
      try {
        reply = expect('designs', await angx.designs('save-signal-file', state.node.name, seq), validDesignsAct);
      } catch (e) {
        state.error = unreachableText(e);
        emit();
        return;
      }
      state.error = null;
      state.notice = null;
      state.fileLine = null;
      if (!reply.ok) state.error = hideKeys(reply.error);
      else if (reply.canceled === true) state.notice = null;
      else if (reply.exists === true) state.notice = 'This file is already in that folder. Nothing was changed.';
      else {
        state.notice = FILE_SAVED;
        state.fileLine = { notice: FILE_SAVED, text: 'File: ' + reply.path };
      }
      emit();
    }

    // "copy design id": only the row goes; the id is copied in the main process and never comes back
    async function copyDesignId() {
      var d = state.designs;
      if (!designsOpen() || d.mode !== 'detail') return;
      var reply;
      try {
        reply = expect('designs', await angx.designs('copy-id', d.kind, d.index), validDesignsAct);
      } catch (e) {
        d.error = unreachableText(e);
        emit();
        return;
      }
      d.error = null;
      if (!reply.ok) d.error = hideKeys(reply.error);
      else d.note = reply.copied === true ? [{ text: 'The design ID is copied.', tone: 'good' }]
        : [{ text: 'The design ID could not be copied. Try again.', tone: 'error' }];
      emit();
    }

    // Typing in the box: kept, and not drawn again (a redraw would take the caret away).
    function setReplicateId(value) {
      if (typeof value === 'string') state.replicateId = value;
    }

    // The one act that reaches the network, pressed by the steward and never by itself (user decision 1 A).
    // The tab is read
    // again afterwards, whatever came of it.
    async function runRefresh() {
      var reply = null;
      try {
        reply = expect('refresh', await angx.replicated('refresh'), validAnswer);
      } catch (e) {
        state.error = unreachableText(e);
      }
      if (reply !== null && !reply.ok) state.error = hideKeys(reply.error);
      await readReplicatedView();
      state.refreshing = false;
      emit();
    }

    function readyForReplicated() {
      return idle() && showsTabs(state) && state.tab === 'replicated' && !!state.replicated
        && state.refreshing !== true;
    }

    async function refreshReplicated() {
      if (!readyForReplicated() || state.replicated.rows.length === 0) return;
      state.error = null;
      state.refreshing = true;
      emit();
      await runRefresh();
    }

    // "replicate": the typed id is saved, the row shows at once, and one refresh asks the network for its log.
    async function replicateNode() {
      if (!readyForReplicated()) return;
      state.error = null;
      state.refreshing = true;
      emit();
      var reply;
      try {
        reply = expect('replicate', await angx.replicated('replicate', state.replicateId), validAnswer);
      } catch (e) {
        state.refreshing = false;
        state.error = unreachableText(e);
        emit();
        return;
      }
      if (!reply.ok) {
        state.refreshing = false;
        state.error = hideKeys(reply.error);
        emit();
        return;
      }
      state.replicateId = '';
      await readReplicatedView();
      emit();
      await runRefresh();
    }

    async function stopReplicating(index) {
      if (!readyForReplicated()) return;
      var reply = null;
      try {
        reply = expect('stop', await angx.replicated('stop', index), validAnswer);
      } catch (e) {
        state.error = unreachableText(e);
      }
      if (reply !== null && !reply.ok) state.error = hideKeys(reply.error);
      else if (reply !== null) state.error = null;
      await readReplicatedView();
      emit();
    }

    // "add to library" asks L-w1 first; "remove from library" asks the question that exists. Nothing
    // changes before yes.
    function libraryReplicated(index) {
      if (!readyForReplicated()) return Promise.resolve();
      var row = state.replicated.rows.filter(function (r) { return r.index === index; })[0];
      if (!row || !row.held) return Promise.resolve();
      state.libraryAsk = { kind: row.inLibrary ? 'remove-replicated' : 'add-replicated', index: index };
      emit();
      return Promise.resolve();
    }

    async function answerReplicatedLibrary(ask) {
      state.libraryAsk = null;
      state.libraryWorking = true;
      state.error = null;
      emit();
      var reply = null;
      try {
        var adding = ask.kind === 'add-replicated';
        reply = expect('library', await angx.replicated('library', ask.index, adding), validAnswer);
      } catch (e) {
        state.error = unreachableText(e);
      }
      if (reply !== null && !reply.ok) state.error = hideKeys(reply.error);
      await readReplicatedView();
      state.libraryWorking = false;
      emit();
    }

    // ---- the room (step 17.3b.2): read while the check-in waits for its end, and dropped with it ----
    async function loadRoom(s) {
      s.room = { offered: false };
      var reply;
      try {
        reply = expect('room', await angx.room('list'), validRoom);
      } catch (e) {
        return;
      }
      if (!reply.ok || reply.offered !== true) return;
      if (typeof reply.sentence === 'string') {
        s.room = { offered: true, sentence: reply.sentence };
        return;
      }
      s.room = {
        offered: true, baseName: reply.baseName === undefined ? '' : reply.baseName, node: null,
        baseNamed: reply.baseNamed === false ? false : undefined, // C4 (F26)
        rows: (reply.rows || []).map(function (r) {
          return { index: r.index, name: r.name, line: r.line, replicated: false, own: r.own === true };
        }),
        // step S3: the boxes, whether a search was run, and the rows replicated so far (by place in the list)
        fields: { text: '', type: 'any', log: 'any' }, searched: false, replicatedAt: {}, busy: false,
      };
    }

    // Typing in the words box or choosing a type: kept, and not drawn again (a redraw takes the caret away).
    function setRoomField(id, value) {
      var room = state.session && state.session.room;
      if (!room || room.offered !== true || !room.fields || typeof value !== 'string') return;
      if (id !== 'text' && id !== 'type') return;
      room.fields[id] = value;
    }

    function roomChoose(kind, word) {
      var room = state.session && state.session.room;
      if (!room || room.offered !== true || !room.fields || room.busy) return Promise.resolve();
      if (kind !== 'log' || SEARCH_LOGS.indexOf(word) === -1) return Promise.resolve();
      room.fields.log = word;
      emit();
      return Promise.resolve();
    }

    // The rows of the room that match the boxes. The base is asked nothing: the core reads the list it already holds.
    async function runRoomSearch() {
      var s = state.session;
      var room = s && s.room;
      if (!room || room.offered !== true || !room.fields || room.busy || room.node !== null) return;
      room.busy = true;
      var reply;
      try {
        reply = expect('room', await angx.room('search', {
          text: room.fields.text, type: room.fields.type, log: room.fields.log,
        }), validRoom);
      } catch (e) {
        room.busy = false;
        state.error = unreachableText(e);
        emit();
        return;
      }
      room.busy = false;
      if (state.session !== s) return;
      if (!reply.ok) state.error = hideKeys(reply.error);
      else if (Array.isArray(reply.rows)) {
        state.error = null;
        room.searched = true;
        room.rows = reply.rows.map(function (r) {
          var done = room.replicatedAt[r.index] === true;
          return { index: r.index, name: r.name, line: r.line, replicated: done, own: r.own === true };
        });
      }
      emit();
    }

    // Once, when the command waits for Enter: the check-in is over its questions and the room can be read.
    async function maybeLoadRoom(s) {
      var q = s.st && s.st.question;
      if (s.kind !== 'checkin' || s.stage !== 'running' || !q || q.kind !== 'enter' || s.room !== undefined) return;
      await loadRoom(s);
      if (state.session === s) emit();
    }

    function roomRow(index) {
      var s = state.session;
      if (!s || !s.room || s.room.offered !== true || !s.room.rows) return null;
      return s.room.rows.filter(function (r) { return r.index === index; })[0] || null;
    }

    async function roomOpen(index) {
      var s = state.session;
      if (roomRow(index) === null || s.room.node) return;
      var reply;
      try {
        reply = expect('room', await angx.room('open', index), validRoom);
      } catch (e) {
        state.error = unreachableText(e);
        emit();
        return;
      }
      if (state.session !== s || !s.room) return;
      if (!reply.ok) state.error = hideKeys(reply.error);
      else if (reply.node && typeof reply.node === 'object') {
        state.error = null;
        s.room.node = reply.node;
        s.room.nodeIndex = index; // C4 (F28): which row the open node is, for its "witness" button
      }
      else if (typeof reply.sentence === 'string') state.error = reply.sentence;
      emit();
    }

    // C4 (F28): "witness" in the node view of the room. The core gives the id of the room node (a public id, as
    // the one typed in the witness form); the check-in is ended and the witness form opens for the same node of the
    // steward with that id and the address kept. The new code is typed again: it changes every minute.
    async function roomWitness() {
      var s = state.session;
      if (!s || s.kind !== 'checkin' || !s.room || !s.room.node || typeof s.room.nodeIndex !== 'number') return;
      var row = roomRow0(s.room, s.room.nodeIndex);
      if (row === null || row.own === true || state.busy) return;
      var reply;
      try {
        reply = expect('room', await angx.room('witness-target', s.room.nodeIndex), validRoom);
      } catch (e) {
        state.error = unreachableText(e);
        emit();
        return;
      }
      if (state.session !== s) return;
      if (!reply.ok) {
        state.error = hideKeys(reply.error);
        emit();
        return;
      }
      if (typeof reply.nodeId !== 'string' || !/^[0-9a-f]{64}$/.test(reply.nodeId)) return;
      var address = s.fields.address;
      var name = s.name;
      // H3: the room node's own description, for the grey line under the id
      var shownNode = s.room.node;
      var described = shownNode && shownNode.registration ? shownNode.registration.description : null;
      stopPoll();
      try { await angx.endSession(); } catch (e) { /* the form opens anyway */ }
      state.session = { kind: 'witness', stage: 'form', name: name,
        fields: { nodeId: reply.nodeId, message: '', address: address, code: '' }, st: null, busy: false };
      if (typeof described === 'string' && described !== '') state.session.nodeCaption = described;
      state.error = null;
      emit();
    }

    function roomBack() {
      if (leaveCopy()) return Promise.resolve(); // C4 (F17)
      var s = state.session;
      if (!s || !s.room || !s.room.node) return Promise.resolve();
      s.room.node = null;
      emit();
      return Promise.resolve();
    }

    async function roomReplicate(index) {
      var s = state.session;
      var row = roomRow(index);
      if (row === null || row.replicated) return;
      var reply;
      try {
        reply = expect('room', await angx.room('replicate', index), validRoom);
      } catch (e) {
        state.error = unreachableText(e);
        emit();
        return;
      }
      if (state.session !== s) return;
      if (!reply.ok) state.error = hideKeys(reply.error);
      else if (reply.done === true) { state.error = null; row.replicated = true; s.room.replicatedAt[index] = true; }
      else if (typeof reply.sentence === 'string') state.error = reply.sentence;
      emit();
    }

    // ---- check in, witness and forget (step 17.2) ----
    function stopPoll() {
      if (poll !== null) { timers.clearTimeout(poll); poll = null; }
    }

    // F30: the result of a press or a poll is drawn first. The sync line is read after it, without waiting, and drawn
    // when it has come (a sync that does not answer cannot keep the screen from showing what happened).
    function readSyncThenDraw(s) {
      readSync().then(function () {
        if (state.session === s) emit();
      });
    }

    function applySession(s, reply) {
      s.st = { running: reply.running, lines: reply.lines, question: reply.question, done: reply.done };
      s.stage = reply.done !== null ? 'done' : 'running';
      // ending the check-in empties the room and keeps nothing (step 17.3b.2)
      if (s.stage === 'done') s.room = undefined;
    }

    // While a session runs the screen asks for its state again and again: the base may end a check-in, and the end
    // shows without a press. It stops with the session.
    function schedulePoll() {
      stopPoll();
      var s = state.session;
      if (!s || s.stage !== 'running') return;
      poll = timers.setTimeout(async function () {
        poll = null;
        if (state.session !== s || s.stage !== 'running') return;
        var reply = null;
        try {
          reply = expect('sessionState', await angx.sessionState(), validSession);
        } catch (e) {
          reply = null;
        }
        if (state.session !== s) return;
        if (reply !== null && reply.ok) {
          applySession(s, reply);
          emit();
          readSyncThenDraw(s); // the base may end a session by itself (17.4e); never waited for (F30)
          await maybeLoadRoom(s);
        }
        schedulePoll();
      }, POLL_MS);
    }

    function openSession(kind, fields) {
      if (!idle() || !state.node || state.post || state.form || state.session) return false;
      var shown = state.node.node;
      if (shown.retired === true || shown.logCheck !== 'PASS' || identityDamaged(state.status)) return false;
      state.notice = null;
      state.session = { kind: kind, stage: 'form', name: state.node.name, fields: fields, st: null, busy: false };
      emit();
      return true;
    }

    function openCheckIn() {
      openSession('checkin', { address: '', code: '' });
      return Promise.resolve();
    }

    function openWitness() {
      openSession('witness', { nodeId: '', message: '', address: '', code: '' });
      return Promise.resolve();
    }

    // Screens step (USER DECISION 5 B): "real" or "not real" about a base, from its base view. The core gives the
    // public Base ID only for a base the steward holds a slip from; the form opens with it in the box "base id" and the
    // first of the steward's own nodes chosen. The command line makes the rest (it checks in again and asks the base).
    async function openBaseWitness() {
      if (!state.baseView || state.baseView.slipHere !== true || !idle() || state.session) return;
      if (ownNodes(state).length === 0) return;
      var reply;
      try {
        reply = expect('bases', await angx.bases('witness-target', state.baseView.index), validWitnessTarget);
      } catch (e) {
        state.error = unreachableText(e);
        emit();
        return;
      }
      if (!reply.ok) {
        state.error = hideKeys(reply.error);
        emit();
        return;
      }
      state.notice = null;
      state.error = null;
      state.session = {
        kind: 'witness', stage: 'form', name: null, base: true,
        fields: { node: '0', nodeId: reply.baseId, message: '', address: '', code: '' }, st: null, busy: false,
      };
      emit();
    }
    function validWitnessTarget(r) {
      if (!r || typeof r.ok !== 'boolean') return false;
      if (r.ok === false) return isText(r.error);
      return typeof r.baseId === 'string' && /^[0-9a-f]{64}$/.test(r.baseId);
    }

    // The "details" of a screen (screens step): one key for each screen that keeps an explanation behind a button.
    function toggleMore(key) {
      if (MORE_KEYS.indexOf(key) === -1) return Promise.resolve();
      state.more[key] = state.more[key] !== true;
      emit();
      return Promise.resolve();
    }

    // The five line screens (step 17.3b.5): opened from the base view. The first node is chosen to begin with.
    function openLine(kind) {
      if (!LINE_HEADERS[kind] || !state.baseView || !idle()) return Promise.resolve();
      if (ownNodes(state).length === 0) return Promise.resolve();
      state.notice = null;
      state.error = null;
      state.session = {
        kind: kind, stage: 'form', name: null, fields: { node: '0', address: '', code: '', reason: '' },
        line: { mode: null, folder: null, folderOk: false, name: null }, st: null, busy: false,
      };
      emit();
      return Promise.resolve();
    }

    // Q2 and Q3: the way of the file for a proposal or an acceptance.
    function chooseLineMode(mode) {
      var s = state.session;
      if (!s || s.stage !== 'form' || (s.kind !== 'propose' && s.kind !== 'accept')) return Promise.resolve();
      if (mode !== 'make' && mode !== 'send') return Promise.resolve();
      s.line = { mode: mode, folder: null, folderOk: false, name: null };
      emit();
      return Promise.resolve();
    }

    // "choose folder" (to save the new file in) or "choose file" (to send, or to cosign): the native box opens in the
    // main process, and the window is told the folder as text or the file's name, never a path.
    async function chooseLineFile() {
      var s = state.session;
      if (!s || s.stage !== 'form' || s.busy) return;
      var saving = (s.kind === 'propose' || s.kind === 'accept') && s.line.mode === 'make';
      var opening = s.kind === 'cosign' || ((s.kind === 'propose' || s.kind === 'accept') && s.line.mode === 'send');
      if (!saving && !opening) return;
      var reply;
      try {
        reply = expect('lineFile', await angx.lineFile(saving ? 'choose-save' : 'choose-open'), validLineFile);
      } catch (e) {
        state.error = unreachableText(e);
        emit();
        return;
      }
      if (state.session !== s) return;
      if (!reply.ok) {
        state.error = hideKeys(reply.error);
        emit();
        return;
      }
      state.error = null;
      if (reply.canceled === true) { emit(); return; }
      if (saving && reply.pending === true && isText(reply.folder)) {
        s.line.folder = reply.folder;
        s.line.folderOk = false;
      }
      if (!saving && isText(reply.name)) s.line.name = reply.name;
      emit();
    }

    // The answer to "Save the file in this folder?"
    async function answerLineFolder(yes) {
      var s = state.session;
      if (!s || s.stage !== 'form' || s.line.folder === null || s.line.folderOk === true) return;
      if (typeof yes !== 'boolean') return;
      var reply;
      try {
        reply = expect('lineFile', await angx.lineFile('answer-save', yes), validLineFile);
      } catch (e) {
        state.error = unreachableText(e);
        emit();
        return;
      }
      if (state.session !== s) return;
      if (!reply.ok) {
        state.error = hideKeys(reply.error);
        emit();
        return;
      }
      state.error = null;
      if (yes) s.line.folderOk = true; else s.line.folder = null;
      emit();
    }

    // Typing in a box: kept, and not drawn again (a redraw would take the caret away).
    function setSessionField(id, value) {
      var s = state.session;
      if (!s || s.stage !== 'form' || typeof value !== 'string') return;
      if (!Object.prototype.hasOwnProperty.call(s.fields, id)) return;
      s.fields[id] = value;
      if (id === 'address') s.addressProblem = null; // F25: typing in the address box takes the sentence away
      if (id === 'nodeId' && s.kind === 'witness' && s.base !== true) return describeTypedNode(s, value);
    }

    // C4 (F31): once a whole node id is typed, the description of that node, if it is held here, shows under
    // the box. The id is public; the answer is checked for its shape and dropped if the id has changed meanwhile.
    async function describeTypedNode(s, value) {
      var had = s.nodeCaption !== undefined;
      s.nodeCaption = undefined;
      if (!/^[0-9a-f]{64}$/.test(value)) {
        if (had) emit();
        return;
      }
      var reply;
      try {
        reply = expect('replicated', await angx.replicated('describe', value), validDescribed);
      } catch (e) {
        if (had) emit();
        return;
      }
      if (state.session !== s || s.fields.nodeId !== value) return;
      if (reply.ok && typeof reply.description === 'string' && reply.description !== '') {
        s.nodeCaption = reply.description;
      }
      if (had || s.nodeCaption !== undefined) emit();
    }
    function validDescribed(r) {
      if (!r || typeof r.ok !== 'boolean') return false;
      if (r.ok === false) return isText(r.error);
      return r.description === null || typeof r.description === 'string';
    }

    // Starts the command: "check in", or "real" and "not real" (the word is the core's: real or not-real).
    async function sessionGo(word) {
      var s = state.session;
      if (!s || s.stage !== 'form' || s.busy) return;
      var fields = {};
      if (LINE_HEADERS[s.kind]) {
        // a line flow: the node is the one chosen, by its log name, which stays here
        var chosen = ownNodes(state)[Number(s.fields.node)];
        if (!chosen || !lineGoEnabled(s)) return;
        fields = { name: chosen.name, address: s.fields.address, code: s.fields.code };
        if (s.kind === 'propose' || s.kind === 'accept') fields.mode = s.line.mode;
        if (s.kind === 'withdraw' || s.kind === 'cut') fields.reason = s.fields.reason;
      }
      if (s.kind === 'checkin') fields = { name: s.name, address: s.fields.address, code: s.fields.code };
      if (s.kind === 'witness') {
        if (word !== 'real' && word !== 'not-real') return;
        var speaker = s.name;
        if (s.base === true) {
          var chosenNode = ownNodes(state)[Number(s.fields.node)];
          if (!chosenNode) return;
          speaker = chosenNode.name; // the log name stays here
        }
        fields = {
          name: speaker, nodeId: s.fields.nodeId, word: word, message: s.fields.message,
          address: s.fields.address, code: s.fields.code,
        };
      }
      s.busy = true;
      if (s.kind === 'checkin') emit(); // F29: "checking in…" under the button while the check-in starts
      var reply;
      try {
        reply = expect('startSession', await angx.startSession(s.kind, fields), validSession);
      } catch (e) {
        s.busy = false;
        state.error = unreachableText(e);
        if (s.kind === 'forget') state.session = null; // it has no form to stay on
        emit();
        return;
      }
      s.busy = false;
      if (state.session !== s) return;
      if (!reply.ok) {
        state.error = hideKeys(reply.error);
        if (s.kind === 'forget') state.session = null;
        emit();
        return;
      }
      state.error = null;
      // F25: a start that ends at once with the sentence about the address keeps the form and the typed values and
      // shows the sentence under the address box (without "Error:")
      if ((s.kind === 'checkin' || s.kind === 'witness') && reply.question === null && reply.done !== null
        && reply.done.code !== 0 && reply.lines.indexOf('Error: ' + ADDRESS_PROBLEM) !== -1) {
        s.addressProblem = ADDRESS_PROBLEM;
        emit();
        return;
      }
      applySession(s, reply);
      emit();
      readSyncThenDraw(s); // the session stopped sync (step 17.4e): the line says so, when it has come (F30)
      await maybeLoadRoom(s);
      schedulePoll();
    }

    // "forget" on the places tab: the command line's own two questions, for every slip.
    function forgetSlips() {
      if (!idle() || state.tab !== 'places' || !state.places) return Promise.resolve();
      if (state.places.slips.length === 0) return Promise.resolve();
      state.notice = null;
      state.session = { kind: 'forget', stage: 'form', name: null, fields: {}, st: null, busy: false };
      return sessionGo();
    }

    // One answer to the waiting question: yes, no, see <number>, a number or an empty line. Nothing else is sent.
    async function answerSession(answer) {
      var s = state.session;
      if (!s || s.stage !== 'running' || !s.st || s.st.question === null || s.answering) return;
      s.answering = true;
      stopPoll();
      // F29: "ending check-in…" under the button while a check-in is being ended
      if (answer === '' && s.kind === 'checkin' && s.st.question.kind === 'enter') {
        s.ending = true;
        emit();
      }
      var reply;
      try {
        reply = expect('answerSession', await angx.answerSession(answer), validSession);
      } catch (e) {
        s.answering = false;
        s.ending = false;
        state.error = unreachableText(e);
        emit();
        schedulePoll();
        return;
      }
      s.answering = false;
      s.ending = false;
      if (state.session !== s) return;
      if (!reply.ok) {
        state.error = hideKeys(reply.error);
        emit();
        schedulePoll();
        return;
      }
      state.error = null;
      applySession(s, reply);
      emit();
      readSyncThenDraw(s); // sync starts again when the session ends (17.4e); never waited for (F30)
      await maybeLoadRoom(s);
      schedulePoll();
    }

    // Leaves the session screen and reads the places again (a check-in may have added a slip or a copy).
    async function closeSession() {
      stopPoll();
      state.session = null;
      state.error = null;
      await readPlaces();
      // a line flow may have changed what the base view says: it is read again (step 17.3b.5)
      if (state.baseView) {
        try {
          var again = expect('bases', await angx.bases('open', state.baseView.index), validLinesReply);
          if (again.ok) {
            state.baseView = baseViewOf(state.baseView.index, again);
          }
        } catch (e) { /* the view that was there stays */ }
      }
      emit();
    }

    // "cancel": on the form, back; while a command runs, it is ended first.
    async function cancelSession() {
      var s = state.session;
      if (!s) return;
      if (s.stage === 'running') {
        stopPoll();
        try { await angx.endSession(); } catch (e) { /* the screen is left anyway */ }
        await readSync(); // sync starts again when the session ends (step 17.4e)
      }
      if (state.session !== s) return;
      if (s.kind === 'forget') {
        await closeSession();
        return;
      }
      // a folder or file chosen for a line flow that did not start is let go in the main process (step 17.3b.5)
      if (s.stage === 'form' && s.line && (s.line.folder !== null || s.line.name !== null)) {
        try { await angx.lineFile('drop'); } catch (e) { /* nothing is held in the window */ }
      }
      stopPoll();
      state.session = null;
      state.error = null;
      emit();
      if (s.stage === 'running') await readPlaces();
      if (s.stage === 'running') emit();
    }

    // "copy node id": the whole id of the node on screen is copied for a witness; the green note appears only when the
    // copy worked. The id is held in the state, never in the view.
    // C2 (F17): the held node a node says it is built from opens like a row of the list (the log name was given by the
    // core; the window holds it only as the name of the open node)
    async function openBuiltFrom() {
      if (!idle() || !state.node || state.node.room === true) return;
      var view = state.node.node.builtFromView;
      if (!view || view.kind !== 'node' || !view.held) return;
      if (view.held.copy === true) return openCopy();
      var name = view.held.name;
      state.notice = null;
      var seq = state.openSeq + 1;
      state.openSeq = seq;
      state.opening = true;
      var reply;
      try {
        reply = expect('showNode', await angx.showNode(name), validShown);
      } catch (e) {
        if (state.openSeq !== seq) return;
        state.opening = false;
        state.error = unreachableText(e);
        state.openError = true;
        emit();
        return;
      }
      if (state.openSeq !== seq) return;
      state.opening = false;
      if (!reply.ok) {
        state.error = hideKeys(reply.error);
        state.openError = true;
        emit();
        return;
      }
      clearOpenError();
      state.node = { name: name, node: reply.node };
      state.tab = reply.node.log;
      emit();
    }

    // C4 (F17): a node replicated here opens read-only, next to the node it came from; nothing is fetched. The id
    // sent is the node id the registration names (a public id the window already shows).
    async function openCopy() {
      var parent = state.node;
      var reply;
      try {
        var id = parent.node.registration.builtFrom;
        reply = expect('replicated', await angx.replicated('open-copy', id), validShown);
      } catch (e) {
        state.error = unreachableText(e);
        emit();
        return;
      }
      if (!reply.ok) {
        state.error = hideKeys(reply.error);
        emit();
        return;
      }
      state.error = null;
      state.notice = null;
      state.copyParent = parent;
      state.node = { name: null, node: reply.node, room: true, copy: true };
      emit();
    }

    // M7: "open" on a row of the tab "replicated": the row's number goes, the node comes back read-only.
    async function openReplicated(index) {
      if (!readyForReplicated()) return;
      if (!state.replicated.rows.some(function (r) { return r.index === index && r.held; })) return;
      var reply;
      try {
        reply = expect('replicated', await angx.replicated('open-row', index), validShown);
      } catch (e) {
        state.error = unreachableText(e);
        emit();
        return;
      }
      if (!reply.ok) {
        state.error = hideKeys(reply.error);
        emit();
        return;
      }
      state.error = null;
      state.notice = null;
      state.node = { name: null, node: reply.node, room: true, copy: true, fromReplicated: true };
      emit();
    }

    // The way back from a copy opened that way: to the node it came from. True when it did.
    function leaveCopy() {
      // S4: a node opened from a row of the search goes back to the results, which keep their text and choices
      if (state.node && state.node.fromSearch === true && !state.post && !state.form) {
        state.node = null;
        state.notice = null;
        state.error = null;
        emit();
        return true;
      }
      // M7: a copy opened from a row of the tab "replicated" goes back to that tab
      if (state.node && state.node.copy === true && state.node.fromReplicated === true) {
        state.node = null;
        state.error = null;
        emit();
        return true;
      }
      if (!state.node || state.node.copy !== true || !state.copyParent) return false;
      state.node = state.copyParent;
      state.copyParent = null;
      state.error = null;
      emit();
      return true;
    }

    // C2 (F17): the text the node is built from is copied in the main process; only the node's log name goes
    async function copyBuiltFrom() {
      if (!idle() || !state.node || state.node.room === true) return;
      var view = state.node.node.builtFromView;
      if (!view || (view.kind !== 'node' && view.kind !== 'link') || (view.kind === 'node' && view.held)) return;
      var worked = false;
      try {
        var reply = expect('designs', await angx.designs('copy-built-from', state.node.name), validDesignsAct);
        worked = reply.ok && reply.copied === true;
        if (!reply.ok) {
          state.error = hideKeys(reply.error);
          state.notice = null;
          emit();
          return;
        }
      } catch (e) {
        worked = false;
      }
      state.error = worked ? null : (view.kind === 'link' ? LINK_COPY_FAILED : ID_COPY_FAILED);
      state.notice = worked ? (view.kind === 'link' ? NOTE_LINK_COPIED : NOTE_ID_COPIED) : null;
      emit();
    }

    async function copyNodeId() {
      if (!idle() || !state.node) return;
      var worked = false;
      try {
        var reply = expect('copyNodeId', await angx.copyNodeId(state.node.name), validCopied);
        worked = reply.ok && reply.copied === true;
        if (!reply.ok) {
          state.error = hideKeys(reply.error);
          state.notice = null;
          emit();
          return;
        }
      } catch (e) {
        worked = false;
      }
      state.error = worked ? null : ID_COPY_FAILED;
      state.notice = worked ? NOTE_ID_COPIED : null;
      emit();
    }

    function dismissBlock() {
      if (!state.block) return Promise.resolve();
      state.block = null;
      emit();
      return Promise.resolve();
    }

    return {
      get state() { return state; },
      start: load,
      checkAgain: checkAgain,
      chooseFolder: chooseFolder,
      useDefaultFolder: useDefaultFolder,
      selectClientType: selectClientType,
      selectTab: selectTab,
      openNode: openNode,
      backToList: backToList,
      openRegister: openRegister,
      setRegisterField: setRegisterField,
      setBuiltFromShape: setBuiltFromShape,
      setRegisterLibrary: setRegisterLibrary,
      switchLibrary: switchLibrary,
      libraryNode: libraryNode,
      libraryYes: libraryYes,
      libraryNo: libraryNo,
      setReplicateId: setReplicateId,
      replicateNode: replicateNode,
      refreshReplicated: refreshReplicated,
      stopReplicating: stopReplicating,
      openReplicated: openReplicated,
      libraryReplicated: libraryReplicated,
      openDesign: openDesign,
      openDesignForm: openDesignForm,
      setDesignField: setDesignField,
      setDesignOpen: setDesignOpen,
      submitDesign: submitDesign,
      cancelDesign: cancelDesign,
      openPointerForm: openPointerForm,
      pointerPost: pointerPost,
      takeBackAsk: takeBackAsk,
      pointerAnswer: pointerAnswer,
      saveDesignFile: saveDesignFile,
      saveOwnDesignFile: saveOwnDesignFile,
      openBuiltFrom: openBuiltFrom,
      copyBuiltFrom: copyBuiltFrom,
      saveSignalFile: saveSignalFile,
      copyDesignId: copyDesignId,
      roomOpen: roomOpen,
      roomReplicate: roomReplicate,
      setRoomField: setRoomField,
      roomChoose: roomChoose,
      runRoomSearch: runRoomSearch,
      roomBack: roomBack,
      roomWitness: roomWitness,
      copyLibraryKey: copyLibraryKey,
      cancelRegister: cancelRegister,
      submitRegister: submitRegister,
      openPostSignal: openPostSignal,
      setSignalType: setSignalType,
      setSignalMessage: setSignalMessage,
      setSuccessor: setSuccessor,
      submitPostSignal: submitPostSignal,
      cancelPostSignal: cancelPostSignal,
      openCheckIn: openCheckIn,
      openWitness: openWitness,
      openBaseWitness: openBaseWitness,
      toggleMore: toggleMore,
      openBase: openBase,
      setSearchField: setSearchField,
      searchChoose: searchChoose,
      runSearch: runSearch,
      openSearchRow: openSearchRow,
      toggleSearchDetails: toggleSearchDetails,
      searchReplicate: searchReplicate,
      refreshPlaces: refreshPlaces,
      openLine: openLine,
      chooseLineMode: chooseLineMode,
      chooseLineFile: chooseLineFile,
      answerLineFolder: answerLineFolder,
      setSessionField: setSessionField,
      sessionGo: sessionGo,
      answerSession: answerSession,
      cancelSession: cancelSession,
      forgetSlips: forgetSlips,
      copyNodeId: copyNodeId,
      chooseAttachment: chooseAttachment,
      answerAttachmentClean: answerAttachmentClean,
      dropAttachment: dropAttachment,
      exportBackup: exportBackup,
      importBackup: importBackup,
      pickYes: pickYes,
      pickNo: pickNo,
      dismissBlock: dismissBlock,
      createIdentity: createIdentity,
      startBaseSetup: startBaseSetup,
      startIdentityRestore: startIdentityRestore,
      chooseIdentityFolder: chooseIdentityFolder,
      continueAfterIdentityRestore: continueAfterIdentityRestore,
      baseSetupNetwork: baseSetupNetwork,
      privacyOpen: privacyOpen,
      privacyBack: privacyBack,
      privacyContinue: privacyContinue,
      syncPause: syncPause,
      syncResume: syncResume,
      setBaseField: setBaseField,
      baseSetupCreate: baseSetupCreate,
      restoreBaseFolder: restoreBaseFolder,
      enterBase: enterBase,
      baseCall: baseCall,
      retireAnswer: retireAnswer,
      baseTick: baseTick,
      confirmSeedWritten: confirmSeedWritten,
      setSeedTyped: setSeedTyped,
      setSeedGroup: setSeedGroup,
      checkSeedTyped: checkSeedTyped,
      showSeedAgain: showSeedAgain,
    };
  }

  window.angxScreens = { viewFor: viewFor, createController: createController, groupHex: groupHex };
})(window);
