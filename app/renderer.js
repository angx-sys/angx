// Runs in the page, after screens.js. Draws what screens.js says onto the page, as plain text only (never as HTML),
// and passes clicks on to the controller. Each redraw replaces everything, so the seed leaves the page as soon as the
// next screen is drawn. Nothing is stored, printed or sent anywhere, and no copy of a view is kept.
(function () {
  'use strict';

  var panel = document.getElementById('panel');
  var bar = document.getElementById('bar');
  var errorLine = document.getElementById('error');

  // In a group of buttons only the first of these is the amber main button; "use default folder" never is.
  var MAIN_CANDIDATES = ['check-again', 'choose-folder', 'create-identity', 'seed-written', 'seed-check',
    'identity-folder', 'identity-continue',
    // a base (step 17.4.4)
    'base-new', 'setup-create', 'restore-folder', 'base-open', 'room-open', 'online-go', 'limits-set',
    'hall-check', 'retire-ask',
    // the designs (step 17.4c)
    'design-new', 'design-submit', 'pointer-post',
    // the privacy notice (step 17.4d)
    'privacy-continue', 'setup-network-continue'];

  var controller = null;

  // The Register Node form while it is on the page: its elements, so a redraw can update them in place. Typing,
  // the caret and a half-composed accent live in the boxes themselves, so the boxes must never be replaced or rewritten
  // while a person types. It is null whenever any other screen is drawn.
  var form = null;

  function make(tag, className, text) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function onClick(el, action) { el.addEventListener('click', action); }

  // What each button id does. None of them passes anything to the controller.
  function press(id) {
    switch (id) {
      case 'built-from-open': return controller.openBuiltFrom();
      case 'built-from-copy': return controller.copyBuiltFrom();
      case 'choose-folder': return controller.chooseFolder();
      case 'check-again': return controller.checkAgain();
      case 'use-default-folder': return controller.useDefaultFolder();
      case 'create-identity': return controller.createIdentity();
      case 'seed-written': return controller.confirmSeedWritten();
      case 'seed-check': return controller.checkSeedTyped();
      case 'seed-show-again': return controller.showSeedAgain();
      case 'register-node': return controller.openRegister();
      case 'submit-register': return controller.submitRegister();
      case 'cancel-register': return controller.cancelRegister();
      case 'back-to-list': return controller.backToList();
      case 'post-signal': return controller.openPostSignal();
      case 'submit-post': return controller.submitPostSignal();
      case 'cancel-post': return controller.cancelPostSignal();
      case 'choose-attachment': return controller.chooseAttachment();
      case 'drop-attachment': return controller.dropAttachment();
      case 'attach-clean-yes': return controller.answerAttachmentClean('yes');
      case 'attach-clean-no': return controller.answerAttachmentClean('no');
      case 'export-backup': return controller.exportBackup();
      case 'import-backup': return controller.importBackup();
      case 'dismiss-block': return controller.dismissBlock();
      case 'pick-yes': return controller.pickYes();
      case 'pick-no': return controller.pickNo();
      case 'library-switch': return controller.switchLibrary();
      case 'library-node': return controller.libraryNode();
      case 'library-yes': return controller.libraryYes();
      case 'library-no': return controller.libraryNo();
      // check in, witness, places (step 17.2): fixed answers only, never a typed one
      case 'check-in': return controller.openCheckIn();
      case 'witness': return controller.openWitness();
      // screens step: "real" about a base from its base view; the "details" of a screen, by its own key
      case 'base-witness': return controller.openBaseWitness();
      case 'more-seed': return controller.toggleMore('seed');
      case 'copy-node-id': return controller.copyNodeId();
      case 'forget-slips': return controller.forgetSlips();
      case 'session-go': return controller.sessionGo();
      case 'session-real': return controller.sessionGo('real');
      case 'session-not-real': return controller.sessionGo('not-real');
      case 'session-cancel': return controller.cancelSession();
      case 'session-yes': return controller.answerSession('yes');
      case 'session-no': return controller.answerSession('no');
      case 'session-end-checkin': return controller.answerSession('');
      case 'session-more': return controller.answerSession('more');
      // the base view, the query screen and the line screens (step 17.3b.4 and 17.3b.5): fixed answers only
      // the search tab (step 17.5b)
      case 'run-search': return controller.runSearch();
      // the room search of a check-in (step S3)
      case 'run-room-search': return controller.runRoomSearch();
      case 'room-log-any': return controller.roomChoose('log', 'any');
      case 'room-log-operational': return controller.roomChoose('log', 'operational');
      case 'room-log-commons': return controller.roomChoose('log', 'commons');
      case 'search-replicate': return controller.searchReplicate();
      case 'search-log-any': return controller.searchChoose('log', 'any');
      case 'search-log-operational': return controller.searchChoose('log', 'operational');
      case 'search-log-commons': return controller.searchChoose('log', 'commons');
      case 'search-witnessed-any': return controller.searchChoose('witnessed', 'any');
      case 'search-witnessed-witnessed': return controller.searchChoose('witnessed', 'witnessed');
      case 'search-witnessed-not-witnessed': return controller.searchChoose('witnessed', 'not witnessed');
      case 'refresh-places': return controller.refreshPlaces();
      case 'line-propose': return controller.openLine('propose');
      case 'line-accept': return controller.openLine('accept');
      case 'line-withdraw': return controller.openLine('withdraw');
      case 'line-cut': return controller.openLine('cut');
      case 'line-cosign': return controller.openLine('cosign');
      case 'line-mode-make': return controller.chooseLineMode('make');
      case 'line-mode-send': return controller.chooseLineMode('send');
      case 'line-choose': return controller.chooseLineFile();
      case 'line-folder-yes': return controller.answerLineFolder(true);
      case 'line-folder-no': return controller.answerLineFolder(false);
      // the tab "replicated" and the room (step 17.3b.2 and 17.3b.3)
      case 'replicate-node': return controller.replicateNode();
      case 'refresh-replicated': return controller.refreshReplicated();
      case 'room-back': return controller.roomBack();
      case 'room-witness': return controller.roomWitness();
      // a base: set it up or restore it, and the screens of an open base (step 17.4.4)
      case 'base-new': return controller.startBaseSetup('init');
      case 'base-restore': return controller.startBaseSetup('restore');
      case 'privacy-open': return controller.privacyOpen();
      case 'privacy-back': return controller.privacyBack();
      case 'privacy-continue': return controller.privacyContinue();
      case 'sync-pause': return controller.syncPause();
      case 'sync-resume': return controller.syncResume();
      case 'setup-network-continue': return controller.baseSetupNetwork();
      case 'setup-create': return controller.baseSetupCreate();
      case 'restore-folder': return controller.restoreBaseFolder();
      // restore an identity from a backup (step D)
      case 'identity-restore': return controller.startIdentityRestore();
      case 'identity-folder': return controller.chooseIdentityFolder();
      case 'identity-continue': return controller.continueAfterIdentityRestore();
      case 'base-open': return controller.enterBase();
      case 'room-close': return controller.baseCall('room-close');
      case 'room-open': return controller.baseCall('room-open');
      case 'online-go': return controller.baseCall('online-go');
      case 'online-stop': return controller.baseCall('online-stop');
      case 'online-switch': return controller.baseCall('online-switch');
      case 'limits-set': return controller.baseCall('limits-set');
      case 'hall-check': return controller.baseCall('hall-check');
      case 'retire-ask': return controller.baseCall('retire-ask');
      case 'retire-yes': return controller.retireAnswer(true);
      case 'retire-no': return controller.retireAnswer(false);
      // the designs (step 17.4c)
      case 'design-new': return controller.openDesignForm('create');
      case 'design-version': return controller.openDesignForm('version');
      case 'design-copy-id': return controller.copyDesignId();
      case 'design-point': return controller.openPointerForm();
      case 'design-takeback': return controller.takeBackAsk();
      case 'design-save-file': return controller.saveDesignFile();
      case 'design-open-yes': return controller.setDesignOpen('yes');
      case 'design-open-no': return controller.setDesignOpen('no');
      case 'design-submit': return controller.submitDesign();
      case 'design-cancel': return controller.cancelDesign();
      case 'pointer-post': return controller.pointerPost();
      case 'pointer-cancel': return controller.cancelDesign();
      case 'pointer-yes': return controller.pointerAnswer(true);
      case 'pointer-no': return controller.pointerAnswer(false);
      default: return pressNumbered(id);
    }
  }

  // The buttons of a row of the room or of the tab "replicated": the row's number comes from the screen
  // logic's own ids.
  function pressRow(id) {
    var m = new RegExp('^(room-open|room-replicate|replicated-library|replicated-open|replicated-stop|base-open'
      + '|design-open-own|design-open-kept|search-open|search-details|design-save-own|signal-save-file)'
      + '-([0-9]{1,4})$').exec(id);
    if (m === null) return undefined;
    var n = Number(m[2]);
    switch (m[1]) {
      case 'design-save-own': return controller.saveOwnDesignFile(n);
      case 'signal-save-file': return controller.saveSignalFile(n);
      case 'search-open': return controller.openSearchRow(n);
      case 'search-details': return controller.toggleSearchDetails(n);
      case 'design-open-own': return controller.openDesign('own', n);
      case 'design-open-kept': return controller.openDesign('kept', n);
      case 'base-open': return controller.openBase(n);
      case 'room-open': return controller.roomOpen(n);
      case 'room-replicate': return controller.roomReplicate(n);
      case 'replicated-library': return controller.libraryReplicated(n);
      case 'replicated-open': return controller.openReplicated(n);
      default: return controller.stopReplicating(n);
    }
  }

  // The buttons of a numbered question: "session-see-<n>" answers "view <n>", "session-pick-<n>" answers "<n>".
  function pressNumbered(id) {
    var see = /^session-see-([1-9][0-9]{0,3})$/.exec(id);
    if (see !== null) return controller.answerSession('view ' + see[1]);
    var pick = /^session-pick-([1-9][0-9]{0,3})$/.exec(id);
    if (pick !== null) return controller.answerSession(pick[1]);
    // a list of lines or of "not real" (step 17.3b.5): the command line's own word "choose" (17.7)
    var choose = /^session-choose-([1-9][0-9]{0,3})$/.exec(id);
    if (choose !== null) return controller.answerSession('choose ' + choose[1]);
    return pressRow(id);
  }

  function drawButtons(item) {
    var group = make('div', 'buttons');
    var mainTaken = false;
    item.buttons.forEach(function (b) {
      var isMain = !mainTaken && MAIN_CANDIDATES.indexOf(b.id) !== -1;
      if (isMain) mainTaken = true;
      var el = make('button', b.selected === true ? 'chosen' : (isMain ? '' : 'plain'), b.label);
      el.setAttribute('type', 'button');
      el.disabled = !b.enabled;
      onClick(el, function () { press(b.id); });
      group.append(el);
    });
    return group;
  }

  // The folder question (the 6.4 sheet): the header, the question, the folder as text, the note, and yes and no as two plain
  // buttons. Nothing here takes focus, and no key is listened for: a key press answers nothing until a button is reached with Tab.
  function drawQuestion(q) {
    var box = make('div', 'pickq');
    box.append(make('p', 'pqhead', q.head), make('p', 'pqask', q.ask));
    // The library's questions have no folder line and no note; the folder question has both.
    if (q.folder !== null) box.append(make('p', 'pqfolder', q.folder));
    if (q.note !== null) box.append(make('p', 'pqnote', q.note));
    box.append(drawButtons({ buttons: [q.yes, q.no] }));
    return box;
  }

  // While the question shows the rest of the screen is dimmed: its parts go into one dimmed box.
  function appendDimmed(kids, panelInfo, parts) {
    if (panelInfo.locked !== true) {
      parts.forEach(function (part) { kids.push(part); });
      return;
    }
    var box = make('div', 'locked');
    parts.forEach(function (part) { box.append(part); });
    kids.push(box);
  }

  function drawChoices(item, locked) {
    var group = make('div', 'choices');
    group.setAttribute('role', 'radiogroup');
    item.options.forEach(function (o) {
      var el = make('button', o.selected ? 'choice selected' : 'choice');
      el.disabled = locked === true;
      el.setAttribute('type', 'button');
      el.setAttribute('role', 'radio');
      el.setAttribute('aria-checked', o.selected ? 'true' : 'false');
      el.append(make('span', 'name', o.label), make('span', 'grey', o.description));
      onClick(el, function () { controller.selectClientType(o.id); });
      group.append(el);
    });
    return group;
  }

  // Paste and drop into the seed check boxes are silently blocked: the steward types the seed from the paper
  // (user, 2026-11-06). The kinds of input that come from a paste or a drop are cancelled as they start; typing
  // and deleting are not.
  function stop(e) { e.preventDefault(); }
  function stopPasteAndDrop(e) {
    var kind = typeof e.inputType === 'string' ? e.inputType : '';
    if (kind.indexOf('insertFromP') === 0 || kind.indexOf('insertFromD') === 0) e.preventDefault();
  }

  // The box that takes the cursor once the screen is on the page (a detached box cannot take it).
  var pendingFocus = null;

  // The seed check (step 13.4): eight boxes numbered 1 to 8 in the grid of the seed screen. Typing goes to the
  // controller and draws nothing, so the boxes stay; the cursor jumps on after eight characters; Tab moves in the order
  // of the boxes; Enter checks. A wrong group is outlined in red, and the cursor goes to the first wrong box.
  function drawSeedCheck(item) {
    var grid = make('div', 'seed');
    var boxes = [];
    item.groups.forEach(function (g, i) {
      var cell = make('div', g.wrong ? 'group wrong' : 'group');
      var box = make('input', 'digits');
      box.setAttribute('type', 'text');
      box.setAttribute('maxlength', '8');
      box.setAttribute('spellcheck', 'false');
      box.setAttribute('autocomplete', 'off');
      box.setAttribute('aria-label', String(g.n));
      box.value = g.value;
      box.addEventListener('paste', stop);
      box.addEventListener('drop', stop);
      box.addEventListener('beforeinput', stopPasteAndDrop);
      box.addEventListener('input', function () {
        var text = box.value.replace(/\s+/g, '').slice(0, 8);
        if (text !== box.value) box.value = text;
        controller.setSeedGroup(i, text);
        cell.className = 'group'; // the outline of this box goes now (the other boxes keep theirs)
        var next = i < boxes.length - 1 ? boxes[i + 1] : null;
        if (text.length === 8 && next !== null && typeof next.focus === 'function') next.focus();
      });
      box.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); controller.checkSeedTyped(); }
      });
      cell.append(make('span', 'n', String(g.n)), box);
      grid.append(cell);
      boxes.push(box);
      if (g.wrong && pendingFocus === null) pendingFocus = box;
    });
    return grid;
  }

  function drawSeed(item) {
    var grid = make('div', 'seed');
    item.groups.forEach(function (g) {
      var cell = make('div', 'group');
      cell.append(make('span', 'n', String(g.n)), make('span', 'digits', g.text));
      grid.append(cell);
    });
    // The seed cannot be selected, dragged or copied from this screen (: print-only). The style says so too.
    grid.addEventListener('copy', stop);
    grid.addEventListener('cut', stop);
    grid.addEventListener('selectstart', stop);
    grid.addEventListener('dragstart', stop);
    return grid;
  }

  // The empty list: what a node is on this tab, and what to press.
  function drawEmpty(item) {
    var box = make('div', item.locked ? 'empty locked' : 'empty');
    box.append(make('p', 'title', item.title), make('p', 'grey', item.text));
    return box;
  }

  // The node list: the columns come from the view. A passing log shows nothing; a retired node has the
  // quiet tag; a damaged one is marked. Every row is a real button, and pressing it opens that node by its place in the
  // list (the log name is never here).
  function drawNodes(item, columns) {
    var list = make('div', item.locked ? 'nodelist locked' : 'nodelist'); // dimmed while a backup action waits
    var head = make('div', 'listhead');
    columns.forEach(function (col) { head.append(make('span', '', col.head)); });
    head.append(make('span', ''));
    list.append(head);
    item.rows.forEach(function (r) {
      if (item.plain === true) {
        // The nodes of the library are only listed: a plain row, nothing to press ((b)).
        var plainRow = make('div', 'noderow');
        columns.forEach(function (col) { plainRow.append(make('span', col.cell, String(r[col.field]))); });
        plainRow.append(make('span', ''));
        list.append(plainRow);
        return;
      }
      var row = make('button', 'noderow openrow');
      row.setAttribute('type', 'button');
      onClick(row, function () { controller.openNode(r.index); });
      columns.forEach(function (col) { row.append(make('span', col.cell, String(r[col.field]))); });
      var group = make('span', 'rowright');
      if (r.retired) group.append(make('span', 'qtag', 'retired'));
      if (r.damaged) group.append(make('span', 'fail', 'log damaged'));
      group.append(make('span', 'chev', '›'));
      row.append(group);
      if (r.damaged) row.append(make('span', 'rowwarn error', r.warning));
      list.append(row);
    });
    return list;
  }

  // The library key row ((c)): the label, the key in full as text, and the button "copy library key".
  function drawKeyRow(item) {
    var row = make('div', 'keyrow');
    var small = make('button', 'small', item.copy.label);
    small.setAttribute('type', 'button');
    small.disabled = !item.copy.enabled;
    onClick(small, function () { controller.copyLibraryKey(); });
    row.append(make('span', 'keylabel', item.label), make('span', 'keytext', item.key), small);
    return row;
  }

  // The replicated nodes ((b)): the short key, then the description or "no copy yet" in grey. Plain rows.
  function drawReplicated(item) {
    var list = make('div', 'nodelist');
    item.rows.forEach(function (r) {
      var row = make('div', 'noderow repl');
      row.append(make('span', 'nid', r.shortKey), make('span', r.held ? 'ndesc' : 'ndesc grey', r.text));
      list.append(row);
    });
    return list;
  }

  // A red block with a heading, its lines and a dismiss button (: INCOMPLETE BACKUP, IMPORT STOPPED, NOT CONFIRMED). The lines
  // marked as detail (a file, a node) are drawn in the normal text colour. Everything is text, never HTML.
  function drawBlock(item) {
    var box = make('div', 'bblock');
    box.append(make('p', 'bhead', item.heading));
    item.lines.forEach(function (line) { box.append(make('p', line.detail ? 'bfile' : '', line.text)); });
    var dismiss = make('button', 'small', item.dismiss.label);
    dismiss.setAttribute('type', 'button');
    dismiss.disabled = !item.dismiss.enabled;
    onClick(dismiss, function () { press(item.dismiss.id); });
    box.append(dismiss);
    return box;
  }

  // ---- the Register Node form (design sheet 7f) ----

  function boxClass(f, bad) { return 'area rows' + f.rows + (bad ? ' bad' : ''); }
  function selectClass(bad) { return bad ? 'select bad' : 'select'; }
  function counterText(f) { return f.count + ' / ' + f.limit; }
  function counterClass(f) { return f.count > f.limit ? 'counter over' : 'counter'; }

  // Where a form's answers go: the Register Node form or the Post Signal form. The controller is looked up
  // when an answer is given, never earlier.
  function setterFor(item) {
    if (item.kind !== 'signalform') return function (id, value) { controller.setRegisterField(id, value); };
    return function (id, value) {
      if (id === 'signal_type') controller.setSignalType(value);
      else if (id === 'message') controller.setSignalMessage(value);
      else controller.setSuccessor(value);
    };
  }

  // A box takes its text from the person. A pasted line break becomes a space, and Enter does nothing.
  function typed(set, id, box) {
    var value = box.value;
    if (/[\r\n]/.test(value)) {
      value = value.replace(/[\r\n]+/g, ' ');
      box.value = value;
    }
    set(id, value);
  }

  // The options of a dropdown: the placeholder first and switched off when the field has one, then one option per choice.
  function optionEls(f) {
    var list = [];
    if (f.placeholder !== null) {
      var first = make('option', '', f.placeholder);
      first.value = '';
      first.disabled = true;
      list.push(first);
    }
    f.options.forEach(function (o) {
      var option = make('option', '', o.label);
      option.value = o.id;
      list.push(option);
    });
    return list;
  }

  function optionsKey(f) {
    return f.options.map(function (o) { return o.id + '\u0000' + o.label; }).join('\u0001');
  }

  // H1: a menu the client draws, so a long option wraps and the whole text can be read. It is a button
  // that opens a list of options with the roles of a list box. The native dropdown stays in the page, hidden, as
  // the holder of the value (and of the field's class), so everything that reads or sets it keeps working.
  // Keyboard: Arrow keys, Home, End, Enter, Space, Escape and a typed letter.
  // `sync` brings it level with the field after each redraw.
  function makeMenu(f, item, select, set) {
    var wrap = make('div', 'menu');
    var button = make('button', 'menubtn');
    button.setAttribute('type', 'button');
    button.setAttribute('aria-haspopup', 'listbox');
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-label', f.label);
    var list = make('ul', 'menulist');
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', f.label);
    list.hidden = true;
    var field = f;
    var optKey = null;
    var items = [];
    var open = false;
    var active = -1;

    function count() { return field.options.length; }
    // the id of an option's element, made from the field and the option's place (never read back from the element)
    function itemId(i) { return f.id + '-option-' + i; }
    function chosenIndex() {
      for (var i = 0; i < count(); i++) if (field.options[i].id === select.value) return i;
      return -1;
    }
    function mark() {
      var chosen = chosenIndex();
      items.forEach(function (li, i) {
        li.setAttribute('aria-selected', i === chosen ? 'true' : 'false');
        li.className = i === active ? 'active' : '';
      });
      var empty = chosen < 0;
      button.textContent = empty ? (field.placeholder === null ? '' : field.placeholder) : field.options[chosen].label;
      var bad = select.className.indexOf('bad') !== -1;
      button.className = 'menubtn' + (empty ? ' empty' : '') + (bad ? ' bad' : '');
      button.setAttribute('aria-activedescendant', open && active >= 0 ? itemId(active) : '');
    }
    function build() {
      var key = optionsKey(field);
      if (key === optKey) return;
      optKey = key;
      items = field.options.map(function (o, i) {
        var li = make('li', '', o.label);
        li.setAttribute('role', 'option');
        li.setAttribute('id', itemId(i));
        li.setAttribute('data-id', o.id);
        // mousedown, not click: the button keeps the focus, so it does not close the list before the choice is made
        li.addEventListener('mousedown', function (e) { e.preventDefault(); choose(i); });
        return li;
      });
      list.replaceChildren.apply(list, items);
    }
    function setOpen(on) {
      open = on;
      list.hidden = !on;
      button.setAttribute('aria-expanded', on ? 'true' : 'false');
      if (on) active = Math.max(chosenIndex(), 0);
      mark();
    }
    function choose(i) {
      if (i < 0 || i >= count()) return;
      select.value = field.options[i].id;
      setOpen(false);
      set(f.id, select.value);
    }
    function move(to) { if (count() > 0) { active = Math.max(0, Math.min(count() - 1, to)); mark(); } }

    button.addEventListener('click', function () { setOpen(!open); });
    button.addEventListener('blur', function () { if (open) setOpen(false); });
    list.addEventListener('mousedown', function (e) { e.preventDefault(); });
    button.addEventListener('keydown', function (e) {
      var k = e.key;
      if (k === 'ArrowDown' || k === 'ArrowUp') {
        e.preventDefault();
        if (!open) setOpen(true); else move(active + (k === 'ArrowDown' ? 1 : -1));
      } else if (k === 'Home' || k === 'End') {
        e.preventDefault();
        if (!open) setOpen(true);
        move(k === 'Home' ? 0 : count() - 1);
      } else if (k === 'Enter' || k === ' ') {
        e.preventDefault();
        if (open) choose(active); else setOpen(true);
      } else if (k === 'Escape') {
        if (open) { e.preventDefault(); setOpen(false); }
      } else if (typeof k === 'string' && k.length === 1) {
        var from = open ? active : chosenIndex();
        for (var step = 1; step <= count(); step++) {
          var at = (from + step) % count();
          if (field.options[at].label.charAt(0).toLowerCase() === k.toLowerCase()) {
            if (!open) setOpen(true);
            move(at);
            break;
          }
        }
      }
    });

    select.hidden = true;
    select.setAttribute('tabindex', '-1');
    select.setAttribute('aria-hidden', 'true');
    wrap.append(select, button, list);
    build();
    mark();
    return {
      el: wrap,
      sync: function (nextField, nextItem) {
        field = nextField;
        build();
        button.disabled = nextItem.sending;
        if (open && (active >= count() || nextItem.sending)) setOpen(false);
        mark();
      },
      disable: function (off) { button.disabled = off; },
    };
  }

  function drawFieldControl(f, item, refs) {
    var set = setterFor(item);
    if (f.kind === 'select') {
      var select = make('select', selectClass(f.error !== null));
      select.setAttribute('aria-label', f.label);
      optionEls(f).forEach(function (option) { select.append(option); });
      refs.optionKey = optionsKey(f);
      select.value = f.value;
      select.disabled = item.sending;
      select.addEventListener('change', function () { set(f.id, select.value); });
      refs.control = select;
      refs.menu = makeMenu(f, item, select, set);
      refs.menu.disable(item.sending);
      return refs.menu.el;
    }
    if (f.kind === 'choice') {
      var group = make('div', 'cards');
      group.setAttribute('role', 'radiogroup');
      refs.cards = f.choices.map(function (c) {
        var card = make('button', c.selected ? 'card selected' : 'card');
        card.setAttribute('type', 'button');
        card.setAttribute('role', 'radio');
        card.setAttribute('aria-checked', c.selected ? 'true' : 'false');
        card.disabled = item.sending;
        card.append(make('span', 'nm', c.label), make('span', 'ds', c.description));
        onClick(card, function () { set(f.id, c.id); });
        group.append(card);
        return card;
      });
      return group;
    }
    var box = make('textarea', boxClass(f, f.error !== null));
    box.setAttribute('aria-label', f.label);
    box.setAttribute('rows', String(f.rows));
    box.setAttribute('spellcheck', 'false'); // no spell checker, so no dictionary is ever fetched
    if (f.placeholder !== null) box.setAttribute('placeholder', f.placeholder);
    box.value = f.value;
    box.disabled = item.sending;
    box.addEventListener('keydown', function (e) { if (e.key === 'Enter') e.preventDefault(); });
    box.addEventListener('input', function () { typed(set, f.id, box); });
    refs.control = box;
    if (f.shapes) return withShapes(f, item, refs, box);
    return box;
  }

  // The built from choice: a native dropdown beside the box. It only sets the box's placeholder; the screen logic
  // keeps the text. It is named by the field's own visible label (see drawField), so no new words are added.
  function withShapes(f, item, refs, box) {
    var row = make('div', 'rfpair');
    var select = make('select', 'select shape');
    select.setAttribute('aria-labelledby', 'rflabel-' + f.id);
    f.shapes.forEach(function (s) {
      var option = make('option', '', s.label);
      option.value = s.id;
      select.append(option);
    });
    select.value = selectedShape(f);
    select.disabled = item.sending;
    select.addEventListener('change', function () { controller.setBuiltFromShape(select.value); });
    refs.shape = select;
    row.append(select, box);
    return row;
  }

  function selectedShape(f) {
    return f.shapes.filter(function (s) { return s.selected; })[0].id;
  }

  function drawField(f, item, refs) {
    var block = make('div', 'rf');
    var head = make('div', 'rfhead');
    var label = make('span', 'rflabel', f.label);
    if (f.shapes) label.setAttribute('id', 'rflabel-' + f.id);
    if (!f.required) label.append(make('span', 'rfopt', 'optional'));
    head.append(label);
    if (f.limit !== null) {
      refs.counter = make('span', counterClass(f), counterText(f));
      head.append(refs.counter);
    }
    refs.err = make('div', 'rferr', f.error === null ? '' : f.error);
    refs.err.hidden = f.error === null;
    block.append(head);
    if (f.lead !== undefined) block.append(make('div', 'rflead', f.lead)); // F2: the sentence above the control
    block.append(drawFieldControl(f, item, refs), refs.err);
    if (f.hint !== null) block.append(make('div', 'rfhint', f.hint));
    return block;
  }

  // The library choice of the register form ((d)): a heading, two cards, and the line under them.
  function drawLibraryChoice(item, refs) {
    var choice = item.library;
    var block = make('div', 'rf');
    refs.library = { cards: [] };
    var head = make('div', 'rfhead');
    head.append(make('span', 'rflabel', choice.label));
    var group = make('div', 'cards');
    group.setAttribute('role', 'radiogroup');
    choice.choices.forEach(function (c) {
      var card = make('button', c.selected ? 'card selected' : 'card');
      card.setAttribute('type', 'button');
      card.setAttribute('role', 'radio');
      card.setAttribute('aria-checked', c.selected ? 'true' : 'false');
      card.disabled = item.sending;
      card.append(make('span', 'nm', c.label));
      onClick(card, function () { controller.setRegisterLibrary(c.id); });
      group.append(card);
      refs.library.cards.push(card);
    });
    block.replaceChildren(head, make('div', 'rflead', choice.lead), group, make('div', 'rfhint', choice.hint));
    return block;
  }

  function drawForm(item) {
    var signal = item.kind === 'signalform';
    var refs = { kind: item.kind, log: item.log, fields: {} };
    var root = make('div', signal ? 'regform postform' : 'regform');
    refs.fieldsBox = make('div', item.sending ? 'locked' : '');
    var row = null;
    var successorBlock = null;
    item.fields.forEach(function (f) {
      var fieldRefs = {};
      var block = drawField(f, item, fieldRefs);
      refs.fields[f.id] = fieldRefs;
      if (signal && f.id === 'successor') {
        successorBlock = block; // it lives in its own slot, so it can come and go without touching the other fields
      } else if (f.half) {
        if (row === null) {
          // The warning is always visible above Location and Contact ((d)).
          if (item.publicWarning) refs.fieldsBox.append(make('p', 'title', item.publicWarning));
          row = make('div', 'row2');
          refs.fieldsBox.append(row);
        }
        row.append(block);
      } else {
        row = null;
        refs.fieldsBox.append(block);
        // The library choice comes right after curation ((d), the approved sheet).
        if (f.id === 'curation' && item.library) refs.fieldsBox.append(drawLibraryChoice(item, refs));
      }
    });
    if (signal) {
      refs.slot = make('div', '');
      if (successorBlock !== null) refs.slot.append(successorBlock);
      refs.fieldsBox.append(refs.slot);
      // The attach part (step 17.1g) lives in its own slot below the fields; it is drawn again when its content
      // changes.
      refs.attachSlot = make('div', '');
      refs.attachKey = null;
      refs.fieldsBox.append(refs.attachSlot);
      syncAttach(item, refs);
    }
    refs.refusal = make('div', 'refusal', item.refusal === null ? '' : item.refusal);
    refs.refusal.hidden = item.refusal === null;
    var group = make('div', item.sending ? 'buttons sending' : 'buttons');
    refs.buttons = {};
    item.buttons.forEach(function (b, i) {
      var el = make('button', i === 0 ? '' : 'plain', b.label);
      el.setAttribute('type', 'button');
      el.disabled = !b.enabled;
      onClick(el, function () { press(b.id); });
      refs.buttons[b.id] = el;
      group.append(el);
    });
    refs.sendline = make('span', 'sendline', item.sendingText === null ? '' : item.sendingText);
    refs.sendline.hidden = item.sendingText === null;
    group.append(refs.sendline);
    refs.group = group;
    if (signal) {
      // The lines above the buttons: the second one comes and goes with "retired", so they sit in a box of their own.
      refs.linesBox = make('div', '');
      refs.lineKey = item.lines.join('\n');
      item.lines.forEach(function (line) { refs.linesBox.append(make('p', 'permanence', line)); });
      root.append(refs.fieldsBox, refs.refusal, refs.linesBox, group);
    } else {
      root.append(refs.fieldsBox, refs.refusal, group); // 17.4d: the register form has no permanence line
    }
    form = refs;
    return root;
  }

  function attachButton(b, cls) {
    var el = make('button', cls, b.label);
    el.setAttribute('type', 'button');
    el.disabled = !b.enabled;
    onClick(el, function () { press(b.id); });
    return el;
  }

  // The attach part (step 17.1g, sheet 17.1-S1 P05 and P06): label with "optional", then the choose button, or the
  // file's name with the remove button; the public line; the file's notes, the hidden-details question with yes
  // and no, and the keep-a-copy line; a note or a red line at the end. Every sentence comes from the screen logic.
  function drawAttach(a) {
    var part = make('div', 'attachpart');
    var head = make('div', 'attachhead');
    // the tag comes right after the label, as in the register form (17.6)
    var attachLabel = make('span', 'attachlabel', a.label);
    attachLabel.append(make('span', 'rfopt', a.optional));
    head.append(attachLabel);
    part.append(head);
    if (a.file === null) {
      part.append(attachButton(a.chooseButton, ''));
      part.append(make('p', 'attachhint', a.publicLine));
    } else {
      part.append(make('p', 'attachname', a.file.name));
      part.append(attachButton(a.file.removeButton, ''));
      part.append(make('p', 'attachhint', a.publicLine));
      a.file.notes.forEach(function (line) { part.append(make('p', 'attachnote', line)); });
      if (a.file.question !== null) {
        part.append(make('p', 'attachquestion', a.file.question));
        var row = make('div', 'attachrow');
        row.append(
          attachButton(a.file.yes, a.file.yes.selected ? 'chosen' : 'plain'),
          attachButton(a.file.no, 'plain'),
        );
        part.append(row);
      }
      if (a.file.keepLine !== null) part.append(make('p', 'attachhint', a.file.keepLine));
    }
    if (a.note !== null) part.append(make('p', 'attachnote', a.note));
    if (a.error !== null) part.append(make('div', 'rferr', a.error));
    return part;
  }

  function syncAttach(item, refs) {
    var key = JSON.stringify(item.attach);
    if (refs.attachKey === key) return;
    refs.attachKey = key;
    refs.attachSlot.replaceChildren.apply(refs.attachSlot, item.attach === null ? [] : [drawAttach(item.attach)]);
  }

  // The successor block comes and goes inside its slot, and its dropdown is rebuilt in place when its choices change.
  // Nothing else in the form is touched.
  function syncSuccessor(item) {
    var f = item.fields.filter(function (x) { return x.id === 'successor'; })[0];
    if (f === undefined) {
      if (form.fields.successor) {
        form.slot.replaceChildren();
        delete form.fields.successor;
      }
      return;
    }
    if (!form.fields.successor) {
      var fresh = {};
      var block = drawField(f, item, fresh);
      form.fields.successor = fresh;
      form.slot.replaceChildren(block);
    }
  }

  // A redraw while the form is showing changes only what changed. A box's text is written only if the screen logic holds
  // different text from the box (it never does while someone types), so the caret and any half-typed letter are left alone.
  function updateForm(item) {
    if (form.kind === 'signalform') {
      syncSuccessor(item);
      syncAttach(item, form);
    }
    item.fields.forEach(function (f) {
      var refs = form.fields[f.id];
      if (refs.counter) {
        refs.counter.className = counterClass(f);
        refs.counter.textContent = counterText(f);
      }
      // clause (m): while this field's answer is on its way, the error line (and the red mark) keep what they showed,
      // so nothing below them jumps on every keystroke. They change only when the answer arrives.
      var held = f.checking && f.error === null;
      if (!held) {
        refs.err.textContent = f.error === null ? '' : f.error;
        refs.err.hidden = f.error === null;
      }
      var bad = !refs.err.hidden;
      if (f.kind === 'choice') {
        f.choices.forEach(function (c, i) {
          var card = refs.cards[i];
          card.className = c.selected ? 'card selected' : 'card';
          card.setAttribute('aria-checked', c.selected ? 'true' : 'false');
          card.disabled = item.sending;
        });
      } else {
        refs.control.className = f.kind === 'select' ? selectClass(bad) : boxClass(f, bad);
        if (f.kind === 'select' && refs.optionKey !== optionsKey(f)) {
          // The choices changed under the dropdown: rebuild its options and set the chosen one again.
          refs.optionKey = optionsKey(f);
          refs.control.replaceChildren.apply(refs.control, optionEls(f));
          refs.control.value = f.value;
        }
        if (refs.control.value !== f.value) refs.control.value = f.value;
        refs.control.disabled = item.sending;
        if (refs.menu) refs.menu.sync(f, item);
        if (f.kind === 'text' && f.placeholder !== null) refs.control.setAttribute('placeholder', f.placeholder);
        if (refs.shape) {
          refs.shape.value = selectedShape(f);
          refs.shape.disabled = item.sending;
        }
      }
    });
    if (item.library && form.library) {
      item.library.choices.forEach(function (c, i) {
        var card = form.library.cards[i];
        card.className = c.selected ? 'card selected' : 'card';
        card.setAttribute('aria-checked', c.selected ? 'true' : 'false');
        card.disabled = item.sending;
      });
    }
    form.fieldsBox.className = item.sending ? 'locked' : '';
    if (form.linesBox && item.lines.join('\n') !== form.lineKey) {
      form.lineKey = item.lines.join('\n');
      form.linesBox.replaceChildren.apply(form.linesBox, item.lines.map(function (line) { return make('p', 'permanence', line); }));
    }
    form.refusal.textContent = item.refusal === null ? '' : item.refusal;
    form.refusal.hidden = item.refusal === null;
    form.group.className = item.sending ? 'buttons sending' : 'buttons';
    item.buttons.forEach(function (b) { form.buttons[b.id].disabled = !b.enabled; });
    form.sendline.textContent = item.sendingText === null ? '' : item.sendingText;
    form.sendline.hidden = item.sendingText === null;
  }

  function drawItem(item, panelInfo) {
    switch (item.kind) {
      case 'form': return drawForm(item);
      case 'signalform': return drawForm(item);
      case 'text': return make('p', item.tone === 'normal' ? '' : item.tone, item.text);
      case 'buttons': return drawButtons(item);
      case 'choices': return drawChoices(item, panelInfo.locked === true);
      case 'seed': return drawSeed(item);
      case 'seedcheck': return drawSeedCheck(item);
      case 'empty': return drawEmpty(item);
      case 'nodes': return drawNodes(item, panelInfo.columns);
      case 'block': return drawBlock(item);
      case 'micro': {
        // screens step: a heading; the heading of what just happened is amber
        var microClass = (item.spaced ? 'micro spaced' : 'micro') + (item.tone === 'happened' ? ' happened' : '');
        return make('p', microClass, item.text);
      }
      case 'replicated': return drawReplicated(item);
      case 'key': return drawKeyRow(item);
      case 'inputs': return drawInputs(item);
      case 'attach': return drawAttach(item.attach); // the file part of the design form (step 17.4c)
      case 'code': return drawCode(item);
      case 'switch': return drawSwitch(item);
      case 'sentence': return drawSentence(item);
      case 'row': return drawRow(item);
      case 'rowbuttons': return drawRowButtons(item);
      case 'fields': return drawFields(item);
      case 'table': return drawTable(item);
      case 'redblock': return drawRedBlock(item);
      case 'section': return drawSection(item);
      case 'slip': return drawSlip(item);
      case 'greyblock': return drawGreyBlock(item);
      case 'fieldlabel': return make('div', item.form ? 'rflabel fl' : 'slabel fl', item.text);
      default: return make('p', '');
    }
  }

  // The boxes of the check-in and witness forms (step 17.2): a label and a one-line box each. Typing is passed to the
  // screen logic and nothing is drawn again, so the caret stays.
  // The code of a base's room in large type, with the time it has left (step 17.4.4, frame B1 of the sheet 17.4-S1)
  function drawCode(item) {
    var line = make('div', 'basecode');
    line.append(make('span', 'codelabel', item.label), make('span', 'codedigits', item.digits));
    line.append(make('span', 'codeafter', item.after));
    return line;
  }

  // An on/off switch of a base screen (step 17.4.4): one button that says "on" or "off" and is read as a switch
  function drawSwitch(item) {
    var row = make('div', 'switchrow');
    var el = make('button', item.on ? 'switch on' : 'switch', item.on ? 'on' : 'off');
    el.setAttribute('type', 'button');
    el.setAttribute('role', 'switch');
    el.setAttribute('aria-checked', item.on ? 'true' : 'false');
    el.setAttribute('aria-label', item.label);
    onClick(el, function () { press(item.id); });
    row.append(make('span', '', item.label), el);
    return row;
  }

  // A sentence with a box in it, as the room's limits are said by the command line (step 17.4.4)
  function drawSentence(item) {
    var row = make('div', 'sentence');
    var input = make('input', 'sbox sentbox');
    input.setAttribute('type', 'text');
    input.setAttribute('aria-label', item.before + item.after);
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('spellcheck', 'false');
    input.value = item.value;
    input.addEventListener('input', function () { controller.setBaseField(item.id, input.value); });
    row.append(make('span', '', item.before), input, make('span', '', item.after));
    return row;
  }

  // 17.6 B4: the design and pointer forms draw their labels as the register form does: a small capital heading, and
  // the grey tag "optional" after it where the field is optional. Other screens keep the plain label.
  function inputLabel(item, f) {
    var label = make('span', 'rflabel', f.label);
    if (f.optional === true) label.append(make('span', 'rfopt', 'optional'));
    return label;
  }

  function drawInputs(item) {
    var wrap = make('div', 'sfields');
    item.fields.forEach(function (f) {
      var box = make('div', 'sfield');
      if (f.kind === 'select') {
        // a choice among the steward's own nodes by description (step 17.3b.5); the value is a number. On a base
        // screen it is one address of the list the main process gave (step 17.4.4).
        var select = make('select', 'sbox');
        select.setAttribute('aria-label', f.label);
        f.options.forEach(function (o) {
          var option = make('option', '', o.label);
          option.value = o.id;
          select.append(option);
        });
        select.value = f.value;
        // 17.6 B3 (F18): a dropdown cannot wrap its text, so the whole chosen text is also drawn under it
        var note = null;
        function chosenLabel() {
          for (var i = 0; i < f.options.length; i++) if (f.options[i].id === select.value) return f.options[i].label;
          return '';
        }
        if (f.note === true) {
          note = make('div', 'sfnote', chosenLabel());
          note.hidden = note.text === '';
        }
        select.addEventListener('change', function () {
          if (item.setter === 'base') controller.setBaseField(f.id, select.value);
          else if (item.setter === 'search') controller.setSearchField(f.id, select.value);
          else if (item.setter === 'room') controller.setRoomField(f.id, select.value);
          else if (item.setter === 'design') controller.setDesignField(f.id, select.value);
          else controller.setSessionField(f.id, select.value);
          if (note !== null) { note.textContent = chosenLabel(); note.hidden = note.text === ''; }
        });
        box.append(inputLabel(item, f), select);
        if (note !== null) box.append(note);
        wrap.append(box);
        return;
      }
      if (f.kind === 'area') {
        // a box of several lines, one entry to a line (step 17.4.4)
        var area = make('textarea', 'sbox sarea');
        area.setAttribute('aria-label', f.label);
        area.setAttribute('rows', String(f.rows));
        area.setAttribute('spellcheck', 'false');
        area.value = f.value;
        area.addEventListener('input', function () { controller.setBaseField(f.id, area.value); });
        box.append(make('label', 'slabel', f.label), area);
        wrap.append(box);
        return;
      }
      // 17.6 B3 (F17, F18): a field with `wrap` is a box that grows and wraps (it never cuts a text), and shows
      // its limit
      var input = make(f.wrap === true ? 'textarea' : 'input', f.wrap === true ? 'area rows1' : 'sbox');
      if (f.wrap === true) input.setAttribute('rows', '1'); else input.setAttribute('type', 'text');
      input.setAttribute('aria-label', f.label);
      input.setAttribute('autocomplete', 'off');
      input.setAttribute('spellcheck', 'false');
      if (f.placeholder !== null) input.setAttribute('placeholder', f.placeholder);
      input.value = f.value;
      var counter = null;
      if (typeof f.limit === 'number') {
        counter = make('span', 'counter', Array.from(f.value).length + ' / ' + f.limit);
      }
      input.addEventListener('input', function () {
        var value = input.value;
        if (f.wrap === true && /[\r\n]/.test(value)) { value = value.replace(/[\r\n]+/g, ' '); input.value = value; }
        if (counter !== null) {
          var count = Array.from(value).length;
          counter.textContent = count + ' / ' + f.limit;
          counter.className = count > f.limit ? 'counter over' : 'counter';
        }
        if (item.setter === 'replicate') controller.setReplicateId(value);
        else if (item.setter === 'search') controller.setSearchField(f.id, value);
        else if (item.setter === 'room') controller.setRoomField(f.id, value);
        else if (item.setter === 'base') controller.setBaseField(f.id, value);
        else if (item.setter === 'design') controller.setDesignField(f.id, value);
        else controller.setSessionField(f.id, value);
      });
      if (counter !== null) {
        var head = make('div', 'rfhead');
        head.append(inputLabel(item, f), counter);
        box.append(head, input);
      } else {
        box.append(inputLabel(item, f), input);
      }
      // F25: a sentence about this box, under it (as the register form does)
      if (typeof f.error === 'string' && f.error !== '') box.append(make('div', 'rferr', f.error));
      // C4 (F31): what is known of the typed value, in grey under the box, with no label
      if (typeof f.caption === 'string' && f.caption !== '') box.append(make('div', 'sfnote', f.caption));
      // C3 (F23): the hint of a box sits under it, in the small line of the register form
      if (typeof f.hint === 'string' && f.hint !== '') box.append(make('div', 'rfhint', f.hint));
      wrap.append(box);
    });
    return wrap;
  }

  // A row with its buttons inside it, aligned right (step 17.3b.2 and 17.3b.3;: "the sheet's
  // floats spilled over,
  // fixed in the build"): the name, a quiet line under it, and a small button for each act of the row.
  function drawRowButtons(item) {
    var row = make('div', 'srow');
    var label = make('span', '');
    label.append(make('div', '', item.text));
    if (item.sub !== null && item.sub !== undefined) label.append(make('div', 'sigsub', item.sub));
    row.append(label);
    var group = make('span', 'rowbuttons');
    item.buttons.forEach(function (b) {
      var el = make('button', 'small', b.label);
      el.setAttribute('type', 'button');
      el.disabled = !b.enabled;
      onClick(el, function () { press(b.id); });
      group.append(el);
    });
    row.append(group);
    if (!Array.isArray(item.inner)) return row;
    // screens step (sheet section 12): the details stand inside the row, indented under it
    var wrap = make('div', 'srowwrap');
    var inner = make('div', 'srowinner');
    item.inner.forEach(function (child) { inner.append(drawItem(child, { columns: null })); });
    wrap.append(row, inner);
    return wrap;
  }

  // 17.6 B4 (F20 A): a small capital heading with its button at the right edge of the rows, and a slip row with the
  // node on the left and its time, in grey, on the right.
  // 17.6 B4 (the structure rule, user 2026-12-07): a table with columns for the lists of one kind, a red block for the
  // warnings of one screen, and the top row (the way back at the left, the acts at the right).
  function drawTable(item) {
    var box = make('div', 'dtbox');
    if (item.heading) box.append(make('p', 'micro sigs', item.heading));
    var nodes = item.columns && item.columns[0] === 'node'; // a node id is a name, never a number: not right-aligned
    var table = make('table', item.columns && item.columns[0] === 'description' ? 'dtable dtdesign'
      : (item.columns && item.columns[0] === 'who' ? 'dtable dtwitness'
        : (item.columns && item.columns[0] === 'witness' ? 'dtable dtwit' : (nodes ? 'dtable dtnodes' : 'dtable'))));
    var numeric = item.rows.length > 0 && !nodes ? item.rows[0].cells.map(function (c, i) {
      return item.rows.every(function (r) { return /^\d+$/.test(r.cells[i]); });
    }) : [];
    // a row has one act (button) or several (buttons), drawn in one cell at the end of the row
    var acts = function (r) { return r.buttons ? r.buttons : (r.button ? [r.button] : []); };
    var anyAct = item.rows.some(function (r) { return acts(r).length > 0; });
    if (item.columns) {
      var head = make('tr', '');
      item.columns.forEach(function (c, i) { head.append(make('th', numeric[i] ? 'n' : '', c)); });
      if (anyAct) head.append(make('th', '', ''));
      table.append(head);
    }
    item.rows.forEach(function (r) {
      var tr = make('tr', '');
      r.cells.forEach(function (c, i) {
        tr.append(make('td', item.align && item.align[i] === 'right' ? 'r' : (numeric[i] ? 'n' : ''), c));
      });
      if (acts(r).length > 0) {
        var cell = make('td', 'dact');
        acts(r).forEach(function (b) {
          var el = make('button', 'small', b.label);
          el.setAttribute('type', 'button');
          el.disabled = !b.enabled;
          onClick(el, function () { press(b.id); });
          cell.append(el);
        });
        tr.append(cell);
      } else if (anyAct) tr.append(make('td', '', ''));
      table.append(tr);
    });
    box.append(table);
    return box;
  }

  // A grey block of sentences that belong together (17.6: the bases a search heard or did not hear)
  function drawGreyBlock(item) {
    var block = make('div', 'greyblock');
    item.lines.forEach(function (line) { block.append(make('p', '', line)); });
    return block;
  }

  function drawRedBlock(item) {
    var block = make('div', 'redblock');
    item.lines.forEach(function (line) { block.append(make('p', '', line)); });
    return block;
  }

  function drawTopRow(top) {
    var row = make('div', 'viewhead');
    var back = make('button', 'back', top.back.label);
    back.setAttribute('type', 'button');
    back.disabled = !top.back.enabled;
    onClick(back, function () { press(top.back.id); });
    row.append(back);
    if (top.actions.length > 0) {
      var actions = make('span', 'actions');
      top.actions.forEach(function (a) {
        var el = make('button', '', a.label);
        el.setAttribute('type', 'button');
        el.disabled = !a.enabled;
        onClick(el, function () { press(a.id); });
        actions.append(el);
      });
      row.append(actions);
    }
    return row;
  }

  function drawSection(item) {
    var row = make('div', 'sechead');
    row.append(make('span', 'micro', item.text));
    var el = make('button', 'small', item.button.label);
    el.setAttribute('type', 'button');
    el.disabled = !item.button.enabled;
    onClick(el, function () { press(item.button.id); });
    row.append(el);
    return row;
  }
  function drawSlip(item) {
    var row = make('div', 'srow sliprow');
    row.append(make('span', '', item.text), make('span', 'sliptime', item.right));
    return row;
  }

  // A numbered line of a question with its own small button ("see" on the consent screen).
  function drawRow(item) {
    var row = make('div', 'srow');
    row.append(make('span', '', item.text));
    var el = make('button', 'small', item.button.label);
    el.setAttribute('type', 'button');
    el.disabled = !item.button.enabled;
    onClick(el, function () { press(item.button.id); });
    row.append(el);
    return row;
  }

  // The witness words of the node view (step 17.2): the word, who said it and when, what they wrote, and below it the
  // receipt or stamp line and the note of a replaced word, when there are any.
  function drawWitnesses(item) {
    var kids = [make('p', 'micro sigs', item.heading)];
    item.rows.forEach(function (r) {
      var row = make('div', 'sigrow');
      var message = make('span', 'sigmsg');
      message.append(make('div', '', r.message), make('div', 'sigsub', 'from ' + r.from));
      if (r.proof !== null) message.append(make('div', 'sigsub', r.proof));
      if (r.replaced !== null) message.append(make('div', 'sigsub', r.replaced));
      row.append(make('span', 'sigts', r.time), make('span', 'sigtype', r.word), message);
      kids.push(row);
    });
    if (item.warning !== null) kids.push(make('p', 'error', item.warning));
    return kids;
  }

  // The bracket tab row: the two tabs; on the right the two backup buttons, then the first 8 characters of the
  // identity key and, if its log did not pass, the red label. It is drawn as the first thing in the panel.
  function drawTabs(info, locked, backup) {
    var nav = make('nav', 'tabs');
    var row = make('span', 'tabrow');
    info.items.forEach(function (t) {
      var tab = make('button', t.active ? 'tab active' : 'tab', t.label);
      tab.setAttribute('type', 'button');
      tab.disabled = locked;
      onClick(tab, function () { controller.selectTab(t.id); });
      row.append(tab);
    });
    var right = make('span', 'tabright');
    if (backup) {
      [backup.export, backup.import].forEach(function (b) {
        var el = make('button', 'small', b.label);
        el.setAttribute('type', 'button');
        el.disabled = !b.enabled;
        onClick(el, function () { press(b.id); });
        right.append(el);
      });
    }
    var who = make('span', 'idshort', info.identity.label);
    if (info.identity.damaged) who.append(make('span', 'fail', info.identity.damagedLabel));
    right.append(who);
    nav.append(row, right);
    return nav;
  }

  // ---- the node view ----
  // Everything comes from the view and is drawn as text. The log name is never here.
  var TONES = ['operational', 'failure', 'learning', 'retired', 'dim'];

  function drawFields(item) {
    var grid = make('div', 'kvgrid');
    item.rows.forEach(function (r) {
      var value = make('span', 'kvv', typeof r.digits === 'string' ? '' : r.value);
      // the room's code: its digits in the large type, the rest of the value after them
      if (typeof r.digits === 'string') {
        var digitsSpan = make('span', 'codedigits', r.digits);
        var afterSpan = make('span', 'codeafter', r.value.slice(r.digits.length));
        value.append(digitsSpan, afterSpan);
        drawnCode = { digits: digitsSpan, after: afterSpan };
      }
      // C2 (F17): a row can hold one button, the node it names (opens it) or a copy button after its text
      var act = r.link || r.copy;
      if (act) {
        var b = make('button', 'small', act.label);
        b.setAttribute('type', 'button');
        b.disabled = !act.enabled;
        onClick(b, function () { press(act.id); });
        value.append(b);
      }
      grid.append(make('span', 'kvl', r.label), value);
    });
    return grid;
  }

  function drawSignals(item) {
    var kids = [make('p', 'micro sigs', item.heading)];
    if (item.empty !== null) kids.push(make('p', 'grey', item.empty));
    item.rows.forEach(function (r) {
      var row = make('div', r.after === null ? 'sigrow' : 'sigrow after');
      var tone = TONES.indexOf(r.tone) === -1 ? 'dim' : r.tone;
      var message = make('span', 'sigmsg', r.message);
      if (r.successor !== null) message.append(make('div', 'sigsub', r.successor));
      if (r.after !== null) message.append(make('div', 'sigsub', r.after));
      // C2 (F15): the file a signal names, with its real size, and the button that saves it
      if (r.file !== null && r.file !== undefined) {
        message.append(make('div', 'sigsub', r.file));
        if (r.save !== null && r.save !== undefined) {
          var save = make('button', 'small', r.save.label);
          save.setAttribute('type', 'button');
          save.disabled = !r.save.enabled;
          onClick(save, function () { press(r.save.id); });
          message.append(save);
        }
      }
      row.append(make('span', 'sigts', r.time), make('span', 'sigtype t-' + tone, r.type), message);
      kids.push(row);
    });
    return kids;
  }

  // The patterns line of the node view (step 17.4b): the heading and the line are always seen;
  // "see all" opens the panel in place and the same button, reading "hide", closes it.
  // Plain text only; nothing is sent to the core.
  function drawPatterns(item) {
    var box = make('div', 'pat');
    var row = make('div', 'patrow');
    var toggle = make('button', 'patbtn', item.showLabel);
    toggle.setAttribute('type', 'button');
    // 17.6 B3 (S4.12): "see all" ends the line, as in the approved line, not a line of its own
    row.append(make('p', 'micro patname', item.heading), make('p', 'patline', item.line), toggle);
    var panel = make('div', 'patpanel');
    panel.hidden = true;
    // 17.6 B4 (the structure rule): signal counts and rhythm side by side, then connections and what is noticed, each
    // as a box of its own, full width
    function patternBox(section, extra) {
      var b = make('div', 'patbox' + extra);
      b.append(make('p', 'mhead', section.heading));
      if (section.table) {
        var tableRows = section.table.rows.map(function (cells) { return { cells: cells, button: null }; });
        b.append(drawTable({ heading: null, columns: section.table.columns, rows: tableRows }));
      }
      if (section.rows && section.rows.length > 0) {
        var cv = make('div', 'cv');
        section.rows.forEach(function (r) { cv.append(make('span', '', r.label), make('span', '', r.value)); });
        b.append(cv);
      } else if (!section.table) {
        section.lines.forEach(function (line) { b.append(make('p', 'patl', line)); });
      }
      return b;
    }
    var grid = make('div', 'patgrid');
    item.sections.slice(0, 2).forEach(function (section) { grid.append(patternBox(section, '')); });
    panel.append(grid);
    item.sections.slice(2).forEach(function (section) { panel.append(patternBox(section, ' patfull')); });
    item.footer.forEach(function (line) { panel.append(make('p', 'patfoot', line)); });
    onClick(toggle, function () {
      var opening = panel.hidden;
      panel.hidden = !opening;
      toggle.textContent = opening ? item.hideLabel : item.showLabel;
    });
    box.append(row, panel);
    return box;
  }

  // A heading with the short id in its own element (amber): "NODE · <id>" and "POST SIGNAL · <id>".
  function titleFor(p) {
    var lead = p.header.endsWith(p.idPart) ? p.header.slice(0, p.header.length - p.idPart.length) : p.header;
    var title = make('p', 'micro', lead);
    if (lead !== p.header) title.append(make('span', 'title', p.idPart));
    return title;
  }

  function drawNode(p) {
    var wrap = make('div', 'nv');
    var back = make('button', 'back', p.back.label);
    back.setAttribute('type', 'button');
    back.disabled = !p.back.enabled;
    onClick(back, function () { press(p.back.id); });
    var top = make('div', 'viewhead');
    top.append(back);
    // The buttons at the right of the top row: the library button ((e)) and "post signal", only when the view offers it
    //. They are two separate buttons in one group, with the gap that "register" and "cancel" have.
    var actions = make('span', 'actions');
    [
      p.libraryAction, p.copyIdAction, p.witnessAction, p.roomWitnessAction, p.searchReplicateAction, p.checkinAction,
      p.action,
    ].forEach(function (a) {
      if (!a) return;
      var el = make('button', '', a.label);
      el.setAttribute('type', 'button');
      el.disabled = !a.enabled;
      onClick(el, function () { press(a.id); });
      actions.append(el);
    });
    if (actions.children.length > 0) top.append(actions);
    wrap.append(top);

    // The title with the short id in its own element, then the quiet tag if the node is retired.
    var title = titleFor(p);
    if (p.tag !== null) title.append(make('span', 'qtag', p.tag));

    var check = null;
    p.items.forEach(function (item) { if (item.kind === 'logcheck') check = item; });
    var line = make('div', 'headline');
    line.append(title);
    if (check !== null) {
      var checkClass = check.tone === 'error' ? 'chk bad' : (check.tone === 'good' ? 'chk good' : 'chk');
      line.append(make('span', checkClass, check.text));
    }
    wrap.append(line);
    if (check !== null && check.warning !== null) wrap.append(make('p', 'error', check.warning));

    p.items.forEach(function (item) {
      // the line after a posted signal (m), under its JUST NOW heading
      if (item.kind === 'text' || item.kind === 'micro') wrap.append(drawItem(item, p));
      else if (item.kind === 'fields') wrap.append(drawFields(item));
      else if (item.kind === 'redblock') wrap.append(drawRedBlock(item));
      else if (item.kind === 'patterns') wrap.append(drawPatterns(item));
      else if (item.kind === 'signals') wrap.append.apply(wrap, drawSignals(item));
      else if (item.kind === 'witnesses') wrap.append.apply(wrap, drawWitnesses(item));
    });
    return wrap;
  }

  // The header with its action button on one row. The register button does nothing yet (the form comes in step 7e/7f).
  function drawHead(p) {
    var head = make('div', 'viewhead');
    var action = make('button', '', p.action.label);
    action.setAttribute('type', 'button');
    action.disabled = !p.action.enabled;
    onClick(action, function () { press(p.action.id); });
    head.append(make('span', 'micro', p.header), action);
    return head;
  }

  function drawBar(info) {
    if (!info) {
      bar.replaceChildren();
      bar.hidden = true;
      return;
    }
    var change = make('button', 'small', info.button.label);
    change.setAttribute('type', 'button');
    change.disabled = !info.button.enabled;
    onClick(change, function () { press(info.button.id); });
    var kids = [make('span', 'faint', info.folderLabel), make('span', 'path', info.shown), make('span', 'faint', info.origin), change];
    if (info.defaultButton) {
      var back = make('button', 'small', info.defaultButton.label);
      back.setAttribute('type', 'button');
      back.disabled = !info.defaultButton.enabled;
      onClick(back, function () { press(info.defaultButton.id); });
      kids.push(back);
    }
    if (info.privacyButton) {
      var link = make('button', 'small', info.privacyButton.label);
      link.setAttribute('type', 'button');
      link.disabled = !info.privacyButton.enabled;
      onClick(link, function () { press(info.privacyButton.id); });
      kids.push(link);
    }
    // The sync line (step 17.4e): the core's sentence, and one button when the core offers one
    if (info.syncBar) {
      kids.push(make('span', 'faint', info.syncBar.text));
      if (info.syncBar.button) {
        var syncButton = make('button', 'small', info.syncBar.button.label);
        syncButton.setAttribute('type', 'button');
        syncButton.disabled = !info.syncBar.button.enabled;
        onClick(syncButton, function () { press(info.syncBar.button.id); });
        kids.push(syncButton);
      }
    }
    bar.replaceChildren.apply(bar, kids);
    bar.hidden = false;
  }

  // H2: the line at the bottom shows the red message; when there is none it shows the green result of a backup
  // (`note`) in its green look. A red message always wins.
  function showError(message, note) {
    var green = message === null && typeof note === 'string' && note !== '';
    var line = green ? note : message;
    errorLine.textContent = line === null ? '' : line;
    errorLine.className = green ? 'errorline note' : 'errorline';
    errorLine.hidden = line === null;
  }

  // Step M1: the room tab is read again every second. A read that changes nothing but the code row (its
  // digits and its countdown) changes only the text of those two spans, so a selection made in the address row
  // stays; any other change draws the screen again as before. `lastRoomDraw` is { key, digits, after } of the last
  // full draw of a room tab that had a code row, where `key` is the whole view with the code row's text taken out.
  // This text of the last room tab is the one copy of a view kept, to see what changed (otherwise hold).
  var lastRoomDraw = null;
  var drawnCode = null; // the two spans drawFields made last for a code row
  function codeRowOf(view) {
    if (view.panel.id !== 'base-room') return null;
    for (var i = 0; i < view.panel.items.length; i++) {
      var item = view.panel.items[i];
      if (item.kind !== 'fields') continue;
      for (var j = 0; j < item.rows.length; j++) {
        if (typeof item.rows[j].digits === 'string') return { item: item, at: j };
      }
    }
    return null;
  }
  function roomKey(view, found) {
    var row = found.item.rows[found.at];
    var saved = { digits: row.digits, value: row.value };
    row.digits = '';
    row.value = '';
    var key = JSON.stringify(view);
    row.digits = saved.digits;
    row.value = saved.value;
    return key;
  }

  // Step S4 (a fix of the review): a check-in screen is read again every second, and a search screen is
  // drawn again after each press; a person typing in a box there lost the focus (and keystrokes) at each redraw. On
  // these two screens only: a view that is the same as the one drawn last is not drawn again, and a view that changed
  // is drawn as before and then gives the focus, and the caret or selection, back to the same box. The text of the
  // last such view is the one more copy kept (as for the room code, step M1); no screen with a seed is among them.
  var KEEP_FOCUS = { session: true, search: true };
  var lastKeptDraw = null;
  var BOXES = 'input, textarea, select';
  function focusedBox() {
    var active = document.activeElement;
    if (!active || typeof panel.querySelectorAll !== 'function') return null;
    var boxes = Array.prototype.slice.call(panel.querySelectorAll(BOXES));
    var at = boxes.indexOf(active);
    if (at === -1) return null;
    var saved = { at: at, label: active.getAttribute('aria-label'), start: null, end: null };
    try {
      saved.start = active.selectionStart;
      saved.end = active.selectionEnd;
    } catch (e) { /* a box with no caret */ }
    return saved;
  }
  function giveFocusBack(saved) {
    var boxes = Array.prototype.slice.call(panel.querySelectorAll(BOXES));
    var box = boxes[saved.at];
    if (!box || box.getAttribute('aria-label') !== saved.label || typeof box.focus !== 'function') return;
    box.focus();
    if (saved.start !== null && typeof box.setSelectionRange === 'function') {
      try { box.setSelectionRange(saved.start, saved.end); } catch (e) { /* a box with no caret */ }
    }
  }

  function render(view) {
    var keep = KEEP_FOCUS[view.panel.id] === true;
    var keptKey = keep ? JSON.stringify(view) : null;
    if (keptKey !== null && keptKey === lastKeptDraw) return;
    var focused = keep ? focusedBox() : null;
    lastKeptDraw = null;
    drawView(view);
    if (focused !== null) giveFocusBack(focused);
    lastKeptDraw = keptKey;
  }

  function drawView(view) {
    var codeRow = codeRowOf(view);
    var key = codeRow === null ? null : roomKey(view, codeRow);
    if (key !== null && lastRoomDraw !== null && lastRoomDraw.key === key) {
      var row = codeRow.item.rows[codeRow.at];
      lastRoomDraw.digits.textContent = row.digits;
      lastRoomDraw.after.textContent = row.value.slice(row.digits.length);
      return;
    }
    lastRoomDraw = null;
    drawnCode = null;
    // A base screen has larger type (step 17.4.4); every other screen is drawn as it was
    var isBaseScreen = view.panel.id.indexOf('base-') === 0 && view.panel.id !== 'base-open' && view.tabs;
    // the seed screen has its own class so that a short window (the base's 800 x 480 screen) can tighten it (17.6)
    panel.className = isBaseScreen ? 'basemode' : (view.panel.id === 'seed' ? 'seedscreen' : '');
    var open = view.panel.id === 'register' || view.panel.id === 'signal' ? view.panel.items[0] : null;
    if (open !== null && form !== null && form.kind === open.kind && form.log === open.log) {
      updateForm(open);
      drawBar(view.bar);
      showError(view.error, view.note);
      return;
    }
    form = null;
    var kids = [];
    var question = view.question ? drawQuestion(view.question) : null;
    if (view.tabs) kids.push(drawTabs(view.tabs, open !== null || view.tabs.locked === true, view.backup));
    if (view.panel.id === 'node') {
      // The folder question comes before the screen's own content, which is dimmed while it shows (the 6.4 sheet).
      if (question) kids.push(question);
      appendDimmed(kids, view.panel, [drawNode(view.panel)]);
    } else if (view.panel.top) {
      // 17.6 B4: the way back at the left and the acts at the right, then the header, then the facts
      if (question) kids.push(question);
      var topInner = [drawTopRow(view.panel.top), make('p', 'micro', view.panel.header)];
      view.panel.items.forEach(function (item) { topInner.push(drawItem(item, view.panel)); });
      appendDimmed(kids, view.panel, topInner);
    } else if (view.panel.id !== 'signal' && view.panel.action) {
      // On the lists the question sits under the head row and above the list.
      kids.push(drawHead(view.panel));
      if (question) kids.push(question);
      view.panel.items.forEach(function (item) { kids.push(drawItem(item, view.panel)); });
    } else {
      if (question) kids.push(question);
      var inner = [];
      if (view.panel.id === 'signal') inner.push(titleFor(view.panel));
      else if (view.panel.header) inner.push(make('p', 'micro', view.panel.header));
      view.panel.items.forEach(function (item) { inner.push(drawItem(item, view.panel)); });
      appendDimmed(kids, view.panel, inner);
    }
    panel.replaceChildren.apply(panel, kids);
    if (pendingFocus !== null) {
      var toFocus = pendingFocus;
      pendingFocus = null;
      if (typeof toFocus.focus === 'function') toFocus.focus();
    }
    drawBar(view.bar);
    showError(view.error, view.note);
    if (key !== null && drawnCode !== null) {
      lastRoomDraw = { key: key, digits: drawnCode.digits, after: drawnCode.after };
    }
  }

  // Copies text for the steward from a button press and says whether it worked. A short-lived hidden field is selected
  // and copied, then removed; nothing is stored and no permission is asked for. The only text it is given is the
  // library key, and only while the library is on.
  function copyText(value) {
    var field = document.createElement('textarea');
    field.value = value;
    field.setAttribute('readonly', '');
    field.setAttribute('spellcheck', 'false');
    field.className = 'offscreen';
    document.body.append(field);
    field.select();
    var worked = false;
    try {
      worked = document.execCommand('copy') === true;
    } catch (e) {
      worked = false;
    }
    field.remove();
    return worked;
  }

  controller = window.angxScreens.createController(window.angx, render, undefined, copyText);
  controller.start();
})();
