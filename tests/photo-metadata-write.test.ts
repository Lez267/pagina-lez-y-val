import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildExifTiffBlock,
  ensureImageMemoryMetadata,
  ensureJpegMemoryMetadata,
  ensurePngMemoryMetadata,
  ensureWebpMemoryMetadata,
} from '../src/lib/photo-metadata-write';
import {
  parseExifTiff,
  parseJpegMetadata,
  parsePngMetadata,
  parseWebpMetadata,
} from '../src/lib/photo-metadata';
import { buildStoreZip, encodeZipDosDateTime } from '../src/lib/gallery-backup';

const encoder = new TextEncoder();

function buildMinimalJfifJpeg(): Uint8Array<ArrayBuffer> {
  // SOI + APP0 (JFIF) + SOS + dummy image data + EOI
  const app0 = new Uint8Array([
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00, // "JFIF\0"
    0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);
  const sosAndPixels = new Uint8Array([0xff, 0xda, 0x00, 0x04, 0x11, 0x22, 0xaa, 0xbb, 0xff, 0xd9]);
  const out = new Uint8Array(2 + app0.length + sosAndPixels.length);
  out[0] = 0xff;
  out[1] = 0xd8;
  out.set(app0, 2);
  out.set(sosAndPixels, 2 + app0.length);
  return out;
}

function buildMinimalVp8Webp(width = 320, height = 240): Uint8Array<ArrayBuffer> {
  // Simple lossy VP8 chunk: 3-byte frame tag + sync code 9D 01 2A + 2-byte width + 2-byte height + payload
  const vp8Payload = new Uint8Array(12);
  vp8Payload[3] = 0x9d;
  vp8Payload[4] = 0x01;
  vp8Payload[5] = 0x2a;
  new DataView(vp8Payload.buffer).setUint16(6, width, true);
  new DataView(vp8Payload.buffer).setUint16(8, height, true);

  const out = new Uint8Array(12 + 8 + vp8Payload.length);
  out.set(encoder.encode('RIFF'), 0);
  new DataView(out.buffer).setUint32(4, 4 + 8 + vp8Payload.length, true);
  out.set(encoder.encode('WEBP'), 8);
  out.set(encoder.encode('VP8 '), 12);
  new DataView(out.buffer).setUint32(16, vp8Payload.length, true);
  out.set(vp8Payload, 20);
  return out;
}

function buildMinimalPng(): Uint8Array<ArrayBuffer> {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(12 + 13);
  new DataView(ihdr.buffer).setUint32(0, 13, false);
  ihdr.set(encoder.encode('IHDR'), 4);
  new DataView(ihdr.buffer).setUint32(8, 1, false);
  new DataView(ihdr.buffer).setUint32(12, 1, false);
  const iend = new Uint8Array(12);
  iend.set(encoder.encode('IEND'), 4);
  const out = new Uint8Array(sig.length + ihdr.length + iend.length);
  out.set(sig, 0);
  out.set(ihdr, sig.length);
  out.set(iend, sig.length + ihdr.length);
  return out;
}

test('embeds lossless EXIF and UTF-8 XMP metadata into a stripped JPEG while keeping JFIF APP0 first and image bytes intact', () => {
  const original = buildMinimalJfifJpeg();
  assert.equal(parseJpegMetadata(original).date, undefined);

  const enriched = ensureJpegMemoryMetadata(original, {
    date: '2025-10-17',
    title: 'Café en la lluvia',
    description: 'Un día inolvidable juntos ♡',
    location: 'Xalapa, Veracruz',
  });
  assert.equal(enriched.modified, true);

  // JFIF APP0 must remain immediately after SOI (offset 2)
  assert.equal(enriched.bytes[0], 0xff);
  assert.equal(enriched.bytes[1], 0xd8);
  assert.equal(enriched.bytes[2], 0xff);
  assert.equal(enriched.bytes[3], 0xe0);

  // SOS + pixel scan bytes at tail must be byte-for-byte identical (lossless)
  const originalTail = original.subarray(original.length - 10);
  const enrichedTail = enriched.bytes.subarray(enriched.bytes.length - 10);
  assert.deepEqual(enrichedTail, originalTail);

  // Round-trip read confirms EXIF date + UTF-8 Spanish XMP metadata
  const parsed = parseJpegMetadata(enriched.bytes);
  assert.equal(parsed.date, '2025-10-17');
  assert.equal(parsed.dateSource, 'exif');
  assert.equal(parsed.location, 'Xalapa, Veracruz');
  assert.equal(parsed.title, 'Café en la lluvia');
  assert.ok(parsed.description?.includes('Cafe en la lluvia') || parsed.description?.includes('inolvidable'));

  // Re-running on an image that already has an EXIF date leaves it untouched
  const secondPass = ensureJpegMemoryMetadata(enriched.bytes, { date: '2026-01-01', title: 'Other' });
  assert.equal(secondPass.modified, false);
  assert.deepEqual(secondPass.bytes, enriched.bytes);
});

test('embeds lossless EXIF + XMP into simple VP8 WebP by upgrading to VP8X and preserves dimensions', () => {
  const original = buildMinimalVp8Webp(640, 480);
  assert.equal(parseWebpMetadata(original).date, undefined);

  const enriched = ensureWebpMemoryMetadata(original, {
    date: '2024-02-29',
    title: 'Nuestro año bisiesto',
    location: 'Parque Juárez',
  });
  assert.equal(enriched.modified, true);

  // Verify valid RIFF length header and VP8X dimensions (width-1 = 639, height-1 = 479)
  const view = new DataView(enriched.bytes.buffer, enriched.bytes.byteOffset, enriched.bytes.byteLength);
  assert.equal(view.getUint32(4, true), enriched.bytes.byteLength - 8);
  assert.equal(String.fromCharCode(...enriched.bytes.subarray(12, 16)), 'VP8X');
  const flags = enriched.bytes[20];
  assert.equal((flags & 0x08) !== 0, true); // EXIF flag
  assert.equal((flags & 0x04) !== 0, true); // XMP flag
  const widthMinus1 = enriched.bytes[24] | (enriched.bytes[25] << 8) | (enriched.bytes[26] << 16);
  const heightMinus1 = enriched.bytes[27] | (enriched.bytes[28] << 8) | (enriched.bytes[29] << 16);
  assert.equal(widthMinus1 + 1, 640);
  assert.equal(heightMinus1 + 1, 480);

  const parsed = parseWebpMetadata(enriched.bytes);
  assert.equal(parsed.date, '2024-02-29');
  assert.equal(parsed.dateSource, 'exif');
  assert.equal(parsed.title, 'Nuestro año bisiesto');
  assert.equal(parsed.location, 'Parque Juárez');

  // Re-running leaves it untouched
  const secondPass = ensureWebpMemoryMetadata(enriched.bytes, { date: '2026-05-05' });
  assert.equal(secondPass.modified, false);
});

test('embeds lossless eXIf + XMP chunks before IEND in PNG', () => {
  const original = buildMinimalPng();
  const enriched = ensurePngMemoryMetadata(original, {
    date: '2025-08-14',
    title: 'Foto PNG',
    location: 'Veracruz',
  });
  assert.equal(enriched.modified, true);

  const parsed = parsePngMetadata(enriched.bytes);
  assert.equal(parsed.date, '2025-08-14');
  assert.equal(parsed.dateSource, 'exif');
  assert.equal(parsed.location, 'Veracruz');

  // IEND remains at the very end
  assert.equal(String.fromCharCode(...enriched.bytes.subarray(enriched.bytes.length - 8, enriched.bytes.length - 4)), 'IEND');
});

test('buildExifTiffBlock produces parseable TIFF and ensureImageMemoryMetadata ignores videos or invalid dates', () => {
  const tiff = buildExifTiffBlock({ date: '2025-11-02', title: 'Día de Muertos' });
  assert.ok(tiff);
  assert.equal(parseExifTiff(tiff).date, '2025-11-02');

  const fakeVideo = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
  assert.equal(ensureImageMemoryMetadata(fakeVideo, { date: '2025-11-02' }).modified, false);
  assert.equal(ensureImageMemoryMetadata(buildMinimalJfifJpeg(), { date: '2025-02-30' }).modified, false);
});

test('buildStoreZip encodes real MS-DOS modification dates in local and central headers', () => {
  const dos = encodeZipDosDateTime('2025-10-17');
  assert.equal(dos.time, 12 << 11);
  assert.equal(((dos.date >>> 9) & 0x7f) + 1980, 2025);
  assert.equal((dos.date >>> 5) & 0x0f, 10);
  assert.equal(dos.date & 0x1f, 17);

  const payload = encoder.encode('hola ale y val');
  const zip = buildStoreZip([{ name: 'archivos/2025-10-17_00001.jpg', bytes: payload, date: '2025-10-17' }]);
  const view = new DataView(zip.buffer);
  // Local header time (+10) & date (+12)
  assert.equal(view.getUint16(10, true), dos.time);
  assert.equal(view.getUint16(12, true), dos.date);

  // Locate central directory header signature 0x02014b50
  const centralOffset = 30 + encoder.encode('archivos/2025-10-17_00001.jpg').length + payload.length;
  assert.equal(view.getUint32(centralOffset, true), 0x02014b50);
  assert.equal(view.getUint16(centralOffset + 12, true), dos.time);
  assert.equal(view.getUint16(centralOffset + 14, true), dos.date);
});
