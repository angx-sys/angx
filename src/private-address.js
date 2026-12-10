import { networkInterfaces } from 'node:os';

// Step 17.4.2 (D219 (2), D213 (6), ENTRY-FORMAT 14.4): the base's own Wi-Fi. The room listens on, and a check-in
// connects to, only a private address: 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16 (RFC 1918), or exactly 127.0.0.1
// (for tests). Never the any-address, never a public address, never a name. An address is four decimal numbers from 0
// to 255 with no leading zero, written exactly so: no space, no sign, nothing around it.

const OCTET = /^(0|[1-9][0-9]{0,2})$/;

function octets(host) {
  if (typeof host !== 'string') return null;
  const parts = host.split('.');
  if (parts.length !== 4 || !parts.every((p) => OCTET.test(p))) return null;
  const numbers = parts.map(Number);
  return numbers.every((n) => n <= 255) ? numbers : null;
}

export function isPrivateHost(host) {
  const n = octets(host);
  if (n === null) return false;
  if (n[0] === 10) return true;
  if (n[0] === 172 && n[1] >= 16 && n[1] <= 31) return true;
  if (n[0] === 192 && n[1] === 168) return true;
  return n[0] === 127 && n[1] === 0 && n[2] === 0 && n[3] === 1;
}

// "host:port" with a private host and a port from 1 to 65535, or null.
export function parseAddress(text) {
  if (typeof text !== 'string') return null;
  const match = /^([0-9.]+):([0-9]{1,5})$/.exec(text);
  if (match === null || !isPrivateHost(match[1])) return null;
  const port = Number(match[2]);
  return port >= 1 && port <= 65535 ? { host: match[1], port } : null;
}

// The private IPv4 addresses of this device for the room to pick from: those of its network interfaces, the wireless
// ones first (a hotspot is one), each group in numeric order, then 127.0.0.1. `interfaces` is os.networkInterfaces()
// by default.
export function privateAddresses(interfaces = networkInterfaces()) {
  const wireless = new Set();
  const wired = new Set();
  for (const [name, list] of Object.entries(interfaces)) {
    for (const entry of list ?? []) {
      if (entry.family === 'IPv4' && entry.internal !== true && entry.address !== '127.0.0.1'
        && isPrivateHost(entry.address)) (/^(wl|ap)/i.test(name) ? wireless : wired).add(entry.address);
    }
  }
  const key = (a) => a.split('.').map((p) => String(Number(p)).padStart(3, '0')).join('.');
  const sorted = (set) => [...set].sort((a, b) => key(a).localeCompare(key(b)));
  return [...sorted(wireless), ...sorted(wired), '127.0.0.1'];
}
