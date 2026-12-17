import { validGalleryDate } from './gallery';
import { parseJpegMetadata, parsePngMetadata, parseWebpMetadata } from './photo-metadata';

export type EmbeddableMemoryMetadata = {
  date?: string;
  title?: string;
  description?: string;
  location?: string;
};

export type EmbedMetadataResult = {
  bytes: Uint8Array<ArrayBuffer>;
  modified: boolean;
};

const encoder = new TextEncoder();

const crcTable = Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) {
    crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return crc >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  const end = Math.min(bytes.length, offset + length);
  let out = '';
  for (let i = offset; i < end; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

function toExifDateString(date: string): string {
  return `${date.slice(0, 4)}:${date.slice(5, 7)}:${date.slice(8, 10)} 12:00:00`;
}

function toAsciiClean(text: string | undefined, maxLength: number): string | undefined {
  if (!text) return undefined;
  const cleaned = text
    .normalize('NFC')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxLength);
}

function escapeXml(text: string): string {
  return text
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Build a compact, spec-compliant little-endian TIFF/EXIF 2.31 payload. */
export function buildExifTiffBlock(meta: EmbeddableMemoryMetadata): Uint8Array<ArrayBuffer> | null {
  if (!meta.date || !validGalleryDate(meta.date)) return null;

  const exifDate = toExifDateString(meta.date);
  const offsetTime = '-06:00'; // America/Mexico_City
  const asciiDesc = toAsciiClean(
    meta.title && meta.description
      ? `${meta.title} - ${meta.description}`
      : meta.title || meta.description,
    500,
  );

  type RawEntry = { tag: number; type: number; count: number; inlineValue?: number; bytes?: Uint8Array };
  const makeAscii = (tag: number, value: string): RawEntry => {
    const bytes = encoder.encode(`${value}\0`);
    return { tag, type: 2, count: bytes.length, bytes };
  };

  const exifEntries: RawEntry[] = [
    makeAscii(0x9003, exifDate), // DateTimeOriginal
    makeAscii(0x9004, exifDate), // DateTimeDigitized
    makeAscii(0x9010, offsetTime), // OffsetTime
    makeAscii(0x9011, offsetTime), // OffsetTimeOriginal
    makeAscii(0x9012, offsetTime), // OffsetTimeDigitized
  ];
  exifEntries.sort((a, b) => a.tag - b.tag);

  // Reserve slot for ExifIFDPointer (0x8769)
  const ifd0Entries: RawEntry[] = [];
  if (asciiDesc) ifd0Entries.push(makeAscii(0x010e, asciiDesc)); // ImageDescription
  ifd0Entries.push(makeAscii(0x0132, exifDate)); // DateTime
  ifd0Entries.push({ tag: 0x8769, type: 4, count: 1, inlineValue: 0 }); // ExifIFDPointer
  ifd0Entries.sort((a, b) => a.tag - b.tag);

  // Layout:
  // [0..7] TIFF header (II, 42, IFD0 offset = 8)
  // [8..] IFD0 (2 + 12*N + 4 nextIFD=0)
  // [..] IFD0 overflow data
  // [..] ExifIFD (2 + 12*M + 4 nextIFD=0)
  // [..] ExifIFD overflow data
  const ifd0Offset = 8;
  const ifd0Size = 2 + ifd0Entries.length * 12 + 4;
  let cursor = ifd0Offset + ifd0Size;

  const ifd0DataOffsets = new Map<RawEntry, number>();
  for (const entry of ifd0Entries) {
    if (entry.bytes && entry.bytes.length > 4) {
      ifd0DataOffsets.set(entry, cursor);
      cursor += entry.bytes.length + (entry.bytes.length % 2);
    }
  }

  const exifIfdOffset = cursor;
  const exifPointerEntry = ifd0Entries.find(e => e.tag === 0x8769)!;
  exifPointerEntry.inlineValue = exifIfdOffset;

  const exifIfdSize = 2 + exifEntries.length * 12 + 4;
  cursor = exifIfdOffset + exifIfdSize;

  const exifDataOffsets = new Map<RawEntry, number>();
  for (const entry of exifEntries) {
    if (entry.bytes && entry.bytes.length > 4) {
      exifDataOffsets.set(entry, cursor);
      cursor += entry.bytes.length + (entry.bytes.length % 2);
    }
  }

  const out = new Uint8Array(cursor);
  const view = new DataView(out.buffer);
  out[0] = 0x49; // 'I'
  out[1] = 0x49; // 'I'
  view.setUint16(2, 42, true);
  view.setUint32(4, ifd0Offset, true);

  const writeIfd = (start: number, entries: RawEntry[], dataOffsets: Map<RawEntry, number>) => {
    view.setUint16(start, entries.length, true);
    entries.forEach((entry, index) => {
      const pos = start + 2 + index * 12;
      view.setUint16(pos, entry.tag, true);
      view.setUint16(pos + 2, entry.type, true);
      view.setUint32(pos + 4, entry.count, true);
      if (entry.bytes) {
        if (entry.bytes.length <= 4) {
          out.set(entry.bytes, pos + 8);
        } else {
          const dataPos = dataOffsets.get(entry)!;
          view.setUint32(pos + 8, dataPos, true);
          out.set(entry.bytes, dataPos);
        }
      } else {
        view.setUint32(pos + 8, entry.inlineValue ?? 0, true);
      }
    });
    view.setUint32(start + 2 + entries.length * 12, 0, true);
  };

  writeIfd(ifd0Offset, ifd0Entries, ifd0DataOffsets);
  writeIfd(exifIfdOffset, exifEntries, exifDataOffsets);
  return out;
}

/** Build a compact UTF-8 XMP packet preserving full Spanish titles, descriptions, location and date. */
export function buildXmpPacket(meta: EmbeddableMemoryMetadata): Uint8Array<ArrayBuffer> | null {
  const hasDate = Boolean(meta.date && validGalleryDate(meta.date));
  const title = meta.title?.trim().slice(0, 160);
  const description = meta.description?.trim().slice(0, 4000);
  const location = meta.location?.trim().slice(0, 200);
  if (!hasDate && !title && !description && !location) return null;

  const isoDate = hasDate ? `${meta.date}T12:00:00-06:00` : null;
  const attrs: string[] = [
    'rdf:about=""',
    'xmlns:xmp="http://ns.adobe.com/xap/1.0/"',
    'xmlns:exif="http://ns.adobe.com/exif/1.0/"',
    'xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"',
    'xmlns:dc="http://purl.org/dc/elements/1.1/"',
    'xmlns:Iptc4xmpCore="http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/"',
  ];
  if (isoDate) {
    attrs.push(`exif:DateTimeOriginal="${isoDate}"`);
    attrs.push(`photoshop:DateCreated="${meta.date}"`);
    attrs.push(`xmp:CreateDate="${isoDate}"`);
  }
  if (location) {
    attrs.push(`Iptc4xmpCore:Location="${escapeXml(location)}"`);
  }

  const children: string[] = [];
  if (title) {
    children.push(`<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${escapeXml(title)}</rdf:li></rdf:Alt></dc:title>`);
  }
  if (description) {
    children.push(`<dc:description><rdf:Alt><rdf:li xml:lang="x-default">${escapeXml(description)}</rdf:li></rdf:Alt></dc:description>`);
  }

  const xml =
    `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>` +
    `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">` +
    `<rdf:Description ${attrs.join(' ')}>${children.join('')}</rdf:Description>` +
    `</rdf:RDF></x:xmpmeta><?xpacket end="r"?>`;

  return new Uint8Array(encoder.encode(xml));
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

function makeJpegApp1(prefix: string, payload: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const prefixBytes = encoder.encode(prefix);
  const segmentLen = 2 + prefixBytes.byteLength + payload.byteLength;
  if (segmentLen > 0xffff) return null;
  const out = new Uint8Array(2 + segmentLen);
  out[0] = 0xff;
  out[1] = 0xe1;
  new DataView(out.buffer).setUint16(2, segmentLen, false);
  out.set(prefixBytes, 4);
  out.set(payload, 4 + prefixBytes.byteLength);
  return out;
}

/**
 * Losslessly insert EXIF/XMP metadata into a JPEG when it does not already carry an EXIF/XMP date.
 * Never re-encodes pixels and never overwrites an existing EXIF segment.
 */
export function ensureJpegMemoryMetadata(
  bytes: Uint8Array<ArrayBuffer>,
  meta: EmbeddableMemoryMetadata,
): EmbedMetadataResult {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return { bytes, modified: false };
  if (!meta.date || !validGalleryDate(meta.date)) return { bytes, modified: false };

  const existing = parseJpegMetadata(bytes);
  if (existing.date) return { bytes, modified: false };

  // Scan leading headers to detect existing APP1 Exif / XMP and find safe insertion point after APP0
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  let insertOffset = 2;
  let hasExifSegment = false;
  let hasXmpSegment = false;

  while (offset + 4 <= bytes.length) {
    const markerStart = offset;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.length) return { bytes, modified: false };
    const length = view.getUint16(offset, false);
    if (length < 2 || offset + length > bytes.length) return { bytes, modified: false };
    const payloadStart = offset + 2;
    const payloadEnd = offset + length;

    if (marker === 0xe0 && markerStart === 2) {
      // Keep JFIF APP0 immediately after SOI per JFIF specification
      insertOffset = payloadEnd;
    } else if (marker === 0xe1) {
      if (readAscii(bytes, payloadStart, 6) === 'Exif\0\0') hasExifSegment = true;
      if (readAscii(bytes, payloadStart, 29) === 'http://ns.adobe.com/xap/1.0/\0') hasXmpSegment = true;
    }
    offset = payloadEnd;
  }

  const additions: Uint8Array[] = [];
  if (!hasExifSegment) {
    const tiff = buildExifTiffBlock(meta);
    if (tiff) {
      const exifApp1 = makeJpegApp1('Exif\0\0', tiff);
      if (exifApp1) additions.push(exifApp1);
    }
  }
  const hasRichUtf8 = Boolean(meta.title?.trim() || meta.description?.trim() || meta.location?.trim());
  if (!hasXmpSegment && (hasExifSegment || hasRichUtf8)) {
    const xmp = buildXmpPacket(meta);
    if (xmp) {
      const xmpApp1 = makeJpegApp1('http://ns.adobe.com/xap/1.0/\0', xmp);
      if (xmpApp1) additions.push(xmpApp1);
    }
  }

  if (!additions.length) return { bytes, modified: false };
  const merged = concatBytes([bytes.subarray(0, insertOffset), ...additions, bytes.subarray(insertOffset)]);
  return { bytes: merged, modified: true };
}

function makeRiffChunk(fourcc: string, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const padded = payload.byteLength + (payload.byteLength % 2);
  const out = new Uint8Array(8 + padded);
  out.set(encoder.encode(fourcc), 0);
  new DataView(out.buffer).setUint32(4, payload.byteLength, true);
  out.set(payload, 8);
  return out;
}

function writeUint24Le(target: Uint8Array, offset: number, value: number) {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
}

/**
 * Losslessly append EXIF (and optional XMP) chunks to a WebP container when it lacks an EXIF/XMP date.
 * Upgrades simple VP8/VP8L WebP to VP8X per WebP container spec; fails closed on animated or malformed files.
 */
export function ensureWebpMemoryMetadata(
  bytes: Uint8Array<ArrayBuffer>,
  meta: EmbeddableMemoryMetadata,
): EmbedMetadataResult {
  if (bytes.length < 20 || readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 4) !== 'WEBP') {
    return { bytes, modified: false };
  }
  if (!meta.date || !validGalleryDate(meta.date)) return { bytes, modified: false };

  const existing = parseWebpMetadata(bytes);
  if (existing.date) return { bytes, modified: false };

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let hasVp8x = false;
  let vp8xOffset = -1;
  let hasExif = false;
  let hasXmp = false;
  let hasAnim = false;
  let firstChunkType = '';
  let canvasWidth = 0;
  let canvasHeight = 0;
  let hasAlpha = false;

  while (offset + 8 <= bytes.length) {
    const fourcc = readAscii(bytes, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const payloadStart = offset + 8;
    const paddedSize = size + (size % 2);
    if (payloadStart + size > bytes.length) return { bytes, modified: false };
    if (!firstChunkType) firstChunkType = fourcc;

    if (fourcc === 'VP8X') {
      if (size !== 10) return { bytes, modified: false };
      hasVp8x = true;
      vp8xOffset = payloadStart;
      if ((bytes[payloadStart] & 0x02) !== 0) hasAnim = true;
    } else if (fourcc === 'EXIF') {
      hasExif = true;
    } else if (fourcc === 'XMP ') {
      hasXmp = true;
    } else if (fourcc === 'ANIM') {
      hasAnim = true;
    } else if (fourcc === 'VP8 ' && !hasVp8x) {
      if (size < 10 || bytes[payloadStart + 3] !== 0x9d || bytes[payloadStart + 4] !== 0x01 || bytes[payloadStart + 5] !== 0x2a) {
        return { bytes, modified: false };
      }
      canvasWidth = view.getUint16(payloadStart + 6, true) & 0x3fff;
      canvasHeight = view.getUint16(payloadStart + 8, true) & 0x3fff;
    } else if (fourcc === 'VP8L' && !hasVp8x) {
      if (size < 5 || bytes[payloadStart] !== 0x2f) return { bytes, modified: false };
      const bits = view.getUint32(payloadStart + 1, true);
      canvasWidth = (bits & 0x3fff) + 1;
      canvasHeight = ((bits >>> 14) & 0x3fff) + 1;
      hasAlpha = ((bits >>> 28) & 1) === 1;
    }

    offset = payloadStart + paddedSize;
  }

  if (hasAnim) return { bytes, modified: false };

  const appendedChunks: Uint8Array[] = [];
  let addExifFlag = false;
  let addXmpFlag = false;

  if (!hasExif) {
    const tiff = buildExifTiffBlock(meta);
    if (tiff) {
      appendedChunks.push(makeRiffChunk('EXIF', tiff));
      addExifFlag = true;
    }
  }
  const hasRichUtf8 = Boolean(meta.title?.trim() || meta.description?.trim() || meta.location?.trim());
  if (!hasXmp && (hasExif || hasRichUtf8)) {
    const xmp = buildXmpPacket(meta);
    if (xmp) {
      appendedChunks.push(makeRiffChunk('XMP ', xmp));
      addXmpFlag = true;
    }
  }

  if (!appendedChunks.length) return { bytes, modified: false };

  if (hasVp8x && vp8xOffset >= 0) {
    const copy = new Uint8Array(bytes.subarray(12));
    const flagIndex = vp8xOffset - 12;
    if (addExifFlag) copy[flagIndex] |= 0x08;
    if (addXmpFlag) copy[flagIndex] |= 0x04;
    const body = concatBytes([copy, ...appendedChunks]);
    const header = new Uint8Array(12);
    header.set(encoder.encode('RIFF'), 0);
    new DataView(header.buffer).setUint32(4, 4 + body.byteLength, true);
    header.set(encoder.encode('WEBP'), 8);
    return { bytes: concatBytes([header, body]), modified: true };
  }

  if ((firstChunkType === 'VP8 ' || firstChunkType === 'VP8L') && canvasWidth > 0 && canvasHeight > 0 && canvasWidth <= 0x1000000 && canvasHeight <= 0x1000000) {
    const vp8xPayload = new Uint8Array(10);
    let flags = 0;
    if (hasAlpha) flags |= 0x10;
    if (addExifFlag) flags |= 0x08;
    if (addXmpFlag) flags |= 0x04;
    vp8xPayload[0] = flags;
    writeUint24Le(vp8xPayload, 4, canvasWidth - 1);
    writeUint24Le(vp8xPayload, 7, canvasHeight - 1);
    const vp8xChunk = makeRiffChunk('VP8X', vp8xPayload);
    const body = concatBytes([vp8xChunk, bytes.subarray(12), ...appendedChunks]);
    const header = new Uint8Array(12);
    header.set(encoder.encode('RIFF'), 0);
    new DataView(header.buffer).setUint32(4, 4 + body.byteLength, true);
    header.set(encoder.encode('WEBP'), 8);
    return { bytes: concatBytes([header, body]), modified: true };
  }

  return { bytes, modified: false };
}

function makePngChunk(type: string, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(12 + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, payload.byteLength, false);
  out.set(encoder.encode(type), 4);
  out.set(payload, 8);
  const crc = crc32(out.subarray(4, 8 + payload.byteLength));
  view.setUint32(8 + payload.byteLength, crc, false);
  return out;
}

/**
 * Losslessly insert a PNG eXIf chunk (and optional iTXt XMP chunk) before IEND
 * when the PNG does not already carry an EXIF/XMP date.
 */
export function ensurePngMemoryMetadata(
  bytes: Uint8Array<ArrayBuffer>,
  meta: EmbeddableMemoryMetadata,
): EmbedMetadataResult {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 20 || sig.some((byte, index) => bytes[index] !== byte)) {
    return { bytes, modified: false };
  }
  if (!meta.date || !validGalleryDate(meta.date)) return { bytes, modified: false };

  const existing = parsePngMetadata(bytes);
  if (existing.date) return { bytes, modified: false };

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let iendOffset = -1;
  let hasExif = false;

  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const type = readAscii(bytes, offset + 4, 4);
    const nextOffset = offset + 12 + length;
    if (nextOffset > bytes.length) return { bytes, modified: false };
    if (type === 'eXIf') hasExif = true;
    if (type === 'IEND') {
      iendOffset = offset;
      break;
    }
    offset = nextOffset;
  }

  if (iendOffset < 8) return { bytes, modified: false };

  const chunks: Uint8Array[] = [];
  if (!hasExif) {
    const tiff = buildExifTiffBlock(meta);
    if (tiff) chunks.push(makePngChunk('eXIf', tiff));
  }
  const hasRichUtf8 = Boolean(meta.title?.trim() || meta.description?.trim() || meta.location?.trim());
  if (hasExif || hasRichUtf8) {
    const xmp = buildXmpPacket(meta);
    if (xmp) {
      // iTXt: keyword ("XML:com.adobe.xmp\0"), compFlag=0, compMethod=0, langTag="\0", translatedKeyword="\0", text
      const header = encoder.encode('XML:com.adobe.xmp\0\0\0\0\0');
      chunks.push(makePngChunk('iTXt', concatBytes([header, xmp])));
    }
  }

  if (!chunks.length) return { bytes, modified: false };
  const merged = concatBytes([bytes.subarray(0, iendOffset), ...chunks, bytes.subarray(iendOffset)]);
  return { bytes: merged, modified: true };
}

/**
 * Losslessly embed memory metadata into JPEG, WebP, or PNG images when they lack an EXIF/XMP date.
 * Never re-encodes pixels and returns the original bytes untouched for videos, GIFs, AVIFs, or images that already have EXIF/XMP dates.
 */
export function ensureImageMemoryMetadata(
  bytes: Uint8Array<ArrayBuffer>,
  meta: EmbeddableMemoryMetadata,
): EmbedMetadataResult {
  try {
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      return ensureJpegMemoryMetadata(bytes, meta);
    }
    if (bytes.length >= 12 && readAscii(bytes, 0, 4) === 'RIFF' && readAscii(bytes, 8, 4) === 'WEBP') {
      return ensureWebpMemoryMetadata(bytes, meta);
    }
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return ensurePngMemoryMetadata(bytes, meta);
    }
  } catch {
    // Fail safe: never lose or corrupt an image file
  }
  return { bytes, modified: false };
}
