import path from 'node:path';
import { appDir, webPreferences, onWillNavigate, windowOpenHandler } from './window-options.js';

// Step 17.1d (D208 (3), D209): the window's height is not a typed number. Before the real window is shown, a second
// hidden window loads the app's own page with a stand-in bridge (measure-preload.cjs: canned answers, no disk, no
// network, no real data), fills the Register Node form to its limits, makes the form show a one-line refusal, and
// reads how tall the whole page is. The real window's page area is then set to that height, never taller than the
// free area of the screen. The width is 1280 (D200).

export const WINDOW_WIDTH = 1280;
const SMALLEST = 100; // a height outside this range cannot be a real answer
const LARGEST = 20000;
const MEASURING_HEIGHT = 1400; // tall, so nothing inside scrolls; the answer does not depend on it

// This function runs inside the measuring page (it is sent as text, so it uses nothing from this file). It does what
// a steward does: opens Register Node, chooses a type, fills every box to its limit (ENTRY-FORMAT section 6:
// description 120, location 64, contact 64, built from 256), chooses the library, presses register and waits for the
// refusal line, then returns the whole page height: header, content of the working area down to its last box, its
// bottom padding, footer and error line.
export async function driveRegisterForm() {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (what, find) => {
    for (let i = 0; i < 150; i++) {
      const found = find();
      if (found) return found;
      await sleep(20);
    }
    throw new Error('the page did not show ' + what);
  };
  const panel = document.getElementById('panel');
  const all = (selector) => Array.from(panel.querySelectorAll(selector));
  const button = (text) => all('button').find((b) => b.textContent.trim().toLowerCase() === text);
  const say = (el, type) => el.dispatchEvent(new Event(type, { bubbles: true }));
  const filled = (n) => 'x'.repeat(n);

  (await until('the register button', () => button('+ register node'))).click();
  const type = await until('the node type box', () => all('select')[0]);
  const options = Array.from(type.querySelectorAll('option'));
  type.value = options[options.length - 1].value;
  say(type, 'change');
  const boxes = await until('the text boxes', () => (all('textarea').length === 4 ? all('textarea') : null));
  [120, 64, 64, 256].forEach((limit, i) => {
    boxes[i].value = filled(limit);
    say(boxes[i], 'input');
  });
  all('.cards')[1].querySelectorAll('.card')[0].click(); // the library: add
  const submit = await until('an enabled register button', () => {
    const b = button('register');
    return b && !b.disabled ? b : null;
  });
  submit.click();
  await until('the refusal line', () => {
    const r = all('.refusal')[0];
    return r && !r.hidden && r.textContent !== '' ? r : null;
  });
  const box = (el) => (el && !el.hidden ? el.getBoundingClientRect().height : 0);
  const last = panel.children[panel.children.length - 1];
  const contentBottom = last.getBoundingClientRect().bottom - panel.getBoundingClientRect().top + panel.scrollTop;
  const padding = parseFloat(getComputedStyle(panel).paddingBottom);
  return Math.ceil(
    box(document.querySelector('header')) + contentBottom + padding
    + box(document.getElementById('bar')) + box(document.getElementById('error')),
  );
}

// Opens the hidden measuring window, asks the page for the height, closes the window. Any failure answers null.
async function measureHeight(BrowserWindow) {
  const measuring = new BrowserWindow({
    width: WINDOW_WIDTH,
    height: MEASURING_HEIGHT,
    useContentSize: true,
    show: false,
    webPreferences: { ...webPreferences, preload: path.join(appDir, 'measure-preload.cjs') },
  });
  // The same guards as the real window (main.js): the page never navigates away and opens no other window.
  measuring.webContents.on('will-navigate', onWillNavigate);
  measuring.webContents.on('will-redirect', onWillNavigate);
  measuring.webContents.setWindowOpenHandler(windowOpenHandler);
  try {
    await measuring.loadFile(path.join(appDir, 'index.html'));
    return await measuring.webContents.executeJavaScript(`(${driveRegisterForm.toString()})()`);
  } catch {
    return null;
  } finally {
    measuring.destroy();
  }
}

// `win` is the still hidden real window, `screen` is Electron's screen module, `BrowserWindow` makes the measuring
// window. Throws one sentence when no sensible height comes back.
export async function fitWindow(win, screen, BrowserWindow) {
  const needed = await measureHeight(BrowserWindow);
  if (!Number.isInteger(needed) || needed < SMALLEST || needed > LARGEST) {
    throw new Error('could not work out the window height');
  }
  // The title bar is part of the window but not of the page area, so it is taken from the free area.
  const frame = win.getSize()[1] - win.getContentSize()[1];
  const area = screen.getPrimaryDisplay().workAreaSize;
  // Step 17.4.4: never wider than the screen (a 7-inch screen is 800 wide); on every other screen it is 1280
  win.setContentSize(Math.min(WINDOW_WIDTH, area.width), Math.min(needed, area.height - frame));
}
