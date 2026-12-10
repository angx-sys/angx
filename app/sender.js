import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { appDir } from './window-options.js';

// Electron security guide, item 17: validate the sender of ALL IPC messages.
// The guide compares frame.origin. Our page is a file:// page, whose origin is the string "null" (so is every
// sandboxed or file page), which tells us nothing. So we compare the frame's exact URL, and require the top frame.

export const APP_PAGE_URL = pathToFileURL(path.join(appDir, 'index.html')).href;

export const REFUSED = { ok: false, error: 'refused: this request did not come from the app page' };

// `frame` is event.senderFrame, which is null if the frame has navigated or gone away.
export function isAppFrame(frame) {
  try {
    if (!frame || frame.parent !== null) return false;
    return new URL(frame.url).href === APP_PAGE_URL;
  } catch {
    return false;
  }
}

// Wraps a handler so it only runs for requests from the app page. The handler never sees the event.
export function guard(handler) {
  return (event, ...args) => (isAppFrame(event?.senderFrame) ? handler(...args) : { ...REFUSED });
}
