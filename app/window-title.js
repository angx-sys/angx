// The title of a window (screens step, user decision 1 A, 2026-12-15): every window says whose it is, so that
// several windows on one laptop can be told apart. Pure functions; main.js sets the title, nothing here touches
// a window.
// steward window with a label from the launch line: angx · <label>
// steward window without a label: angx · steward <first 8 characters of the identity id>
// base window: angx · base <the base's own name>
// nothing known yet: angx
// The label is typed on the launch line (--window-label). It is shown only in the title: it is never stored, never sent
// to the page and never written into a log.
export const BASE_TITLE = 'angx';
const MAX = 60;

// Control characters out, runs of spaces folded to one, at most MAX characters; nothing left means no label.
export function cleanLabel(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\t\n\r]/g, ' ').replace(/\p{C}/gu, '').replace(/\s+/g, ' ').trim();
  const cut = [...text].slice(0, MAX).join('').trim();
  return cut === '' ? null : cut;
}

const text = (v) => (typeof v === 'string' ? cleanLabel(v) : null);

// A base shows its own name, never a label; a label wins over the identity.
export function titleFor({ label = null, identity = null, baseName = null } = {}) {
  const base = text(baseName);
  if (base !== null) return `${BASE_TITLE} · base ${base}`;
  const named = text(label);
  if (named !== null) return `${BASE_TITLE} · ${named}`;
  if (typeof identity === 'string' && identity !== '') return `${BASE_TITLE} · steward ${identity.slice(0, 8)}`;
  return BASE_TITLE;
}
