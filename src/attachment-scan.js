// The scan for hidden details in an attached picture (D122 (h), ENTRY-FORMAT section 12). A plain walk through the
// segments or chunks of the file, no library. The kind of file is decided by its first bytes, never by its name.
// scanAttachment(bytes) returns { kind, verdict }:
//   kind     'jpeg', 'png', 'webp', 'heif' (HEIC, HEIF or AVIF) or 'other'
//   verdict  'unsupported' a HEIC, HEIF or AVIF picture: refused, it cannot be cleaned here (step 10.4b)
//            'hidden'      the file carries Exif, XMP or an APP13 segment (JPEG), eXIf, tEXt, iTXt or zTXt (PNG),
//                          EXIF or XMP (WebP)
//            'unreadable'  the file starts like one of the three kinds but cannot be read to its end (fails closed)
//            'clean'       one of the three kinds, read to its end, nothing from the list found
//            'not-checked' any other kind of file; nothing was looked at
// cleanAttachment(bytes) copies a JPEG, PNG or WebP without exactly the blocks the scan finds as hidden (step 10.4b).
// 'hidden' is only said after the whole file was read to its end, so a file with hidden data and bytes after its end is
// 'unreadable' (S12), never 'hidden' (10.5b, M2).
// Only the kinds and markers of D122 (h) and D123 (c) are looked for. Other hidden data is not checked.
// The end of the picture is the end of the file: any byte after the JPEG end marker, the PNG IEND chunk or the WebP
// size (and its one padding byte) makes the file 'unreadable', because a second picture could hide there.

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_HIDDEN = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt']);
const WEBP_HIDDEN = new Set(['EXIF', 'XMP ']);
const JPEG_EXIF = Buffer.from('Exif\0\0', 'latin1');
const JPEG_XMP = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');
const JPEG_XMP_EXTENSION = Buffer.from('http://ns.adobe.com/xmp/extension/\0', 'latin1');

// HEIC, HEIF and AVIF are ISO boxes: a first box "ftyp" with a major brand and a list of compatible brands. A file is
// this kind when the major brand or any compatible brand is one of these (ISO/IEC 23008-12 and the AV1 image format).
const HEIF_BRANDS = new Set([
  'heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1', 'avif', 'avis',
]);

function isHeif(b) {
  if (b.length < 12 || b.toString('latin1', 4, 8) !== 'ftyp') return false;
  const size = b.readUInt32BE(0);
  const end = size >= 16 && size <= b.length ? size : b.length; // a size that is wrong or 64-bit: look at what is there
  if (HEIF_BRANDS.has(b.toString('latin1', 8, 12))) return true;
  for (let at = 16; at + 4 <= end; at += 4) if (HEIF_BRANDS.has(b.toString('latin1', at, at + 4))) return true;
  return false;
}

const kindOf = (b) => {
  if (isHeif(b)) return 'heif';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return 'other';
};

function startsWith(b, at, prefix) {
  return b.length - at >= prefix.length && b.subarray(at, at + prefix.length).equals(prefix);
}

// JPEG: markers are FF and a code. Most carry a two-byte length (counting itself) and that many bytes. After a start
// of scan (FFDA) the picture data comes next, up to the next real marker, so the walk goes on to the end marker
// (FFD9): a segment after the first scan is looked at too. The file must reach FFD9.
function scanJpeg(b, cuts) {
  let pos = 2; // after FFD8
  for (;;) {
    if (pos >= b.length || b[pos] !== 0xff) return 'unreadable';
    while (pos < b.length && b[pos] === 0xff) pos++; // fill bytes
    if (pos >= b.length) return 'unreadable';
    const code = b[pos++];
    if (code === 0xd9) return pos === b.length ? (cuts.length > 0 ? 'hidden' : 'clean') : 'unreadable';
    if (code === 0x00) return 'unreadable';
    if (code === 0x01 || (code >= 0xd0 && code <= 0xd8)) continue; // markers without a length
    if (pos + 2 > b.length) return 'unreadable';
    const length = b.readUInt16BE(pos);
    if (length < 2 || pos + length > b.length) return 'unreadable';
    const app1Hidden = code === 0xe1
      && [JPEG_EXIF, JPEG_XMP, JPEG_XMP_EXTENSION].some((prefix) => startsWith(b, pos + 2, prefix));
    // the marker, the length and the data; any APP13 (FF ED) counts
    if (app1Hidden || code === 0xed) cuts.push([pos - 2, pos + length]);
    pos += length;
    if (code === 0xda) {
      // picture data: skip to the next marker that is not a stuffed byte (FF00), a restart (FFD0 to FFD7) or fill
      for (;;) {
        if (pos + 1 >= b.length) return 'unreadable';
        const next = b[pos + 1];
        if (b[pos] === 0xff && next !== 0x00 && next !== 0xff && !(next >= 0xd0 && next <= 0xd7)) break;
        pos++;
      }
    }
  }
}

// PNG: after the 8-byte signature, chunks of length (4, big end), type (4), data, checksum (4), up to IEND.
function scanPng(b, cuts) {
  let pos = 8;
  for (;;) {
    if (pos + 8 > b.length) return 'unreadable';
    const length = b.readUInt32BE(pos);
    const type = b.toString('latin1', pos + 4, pos + 8);
    if (pos + 12 + length > b.length) return 'unreadable';
    if (PNG_HIDDEN.has(type)) cuts.push([pos, pos + 12 + length]); // length, type, data and checksum
    pos += 12 + length;
    if (type === 'IEND') return pos === b.length ? (cuts.length > 0 ? 'hidden' : 'clean') : 'unreadable';
  }
}

// WebP: RIFF, a size (4, little end) that counts everything after it, "WEBP", then chunks of type (4), size (4, little
// end), data, padded to an even length. The whole size the file claims must be present.
function scanWebp(b, cuts) {
  const riff = b.readUInt32LE(4);
  const end = 8 + riff;
  // a file may carry the one padding byte after an odd size, and nothing more
  const last = riff % 2 === 1 ? end + 1 : end;
  if (riff < 4 || end > b.length || b.length > last) return 'unreadable';
  let pos = 12;
  while (pos < end) {
    if (pos + 8 > end) return 'unreadable';
    const type = b.toString('latin1', pos, pos + 4);
    const size = b.readUInt32LE(pos + 4);
    if (pos + 8 + size > end) return 'unreadable';
    if (WEBP_HIDDEN.has(type)) {
      cuts.push([pos, Math.min(pos + 8 + size + (size & 1), b.length)]); // type, size, data and the padding byte
    }
    pos += 8 + size + (size & 1);
  }
  return cuts.length > 0 ? 'hidden' : 'clean';
}

export function scanAttachment(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('the scan of an attachment reads bytes');
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kind = kindOf(b);
  if (kind === 'other') return { kind, verdict: 'not-checked' };
  if (kind === 'heif') return { kind, verdict: 'unsupported' };
  const cuts = [];
  const verdict = kind === 'jpeg' ? scanJpeg(b, cuts) : kind === 'png' ? scanPng(b, cuts) : scanWebp(b, cuts);
  return { kind, verdict };
}

// A copy of a JPEG, PNG or WebP without the blocks scanAttachment calls hidden, byte for byte otherwise, so the picture
// itself is not touched (no new compression). The original is not changed. The copy is scanned again and must be clean.
// A WebP gets its RIFF size corrected and the Exif and XMP flags of its VP8X header cleared. A cleaned photo may show
// sideways, because some phones store which way is up in the Exif.
export function cleanAttachment(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('the cleaning of an attachment reads bytes');
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kind = kindOf(b);
  if (kind === 'other' || kind === 'heif') {
    throw new Error('this file cannot be cleaned: it is not a JPEG, PNG or WebP picture');
  }
  const cuts = [];
  const verdict = kind === 'jpeg' ? scanJpeg(b, cuts) : kind === 'png' ? scanPng(b, cuts) : scanWebp(b, cuts);
  if (verdict === 'unreadable') throw new Error('this file cannot be cleaned: it could not be read to its end');
  if (verdict === 'clean') throw new Error('there is nothing to clean in this file');
  const parts = [];
  let from = 0;
  for (const [start, end] of cuts) {
    parts.push(b.subarray(from, start));
    from = end;
  }
  parts.push(b.subarray(from));
  const out = Buffer.concat(parts);
  if (kind === 'webp') {
    out.writeUInt32LE(out.length - 8, 4);
    if (out.length >= 21 && out.toString('latin1', 12, 16) === 'VP8X') out[20] &= ~0x0c;
  }
  if (scanAttachment(out).verdict !== 'clean') throw new Error('this file cannot be cleaned: the copy was not clean');
  return out;
}
