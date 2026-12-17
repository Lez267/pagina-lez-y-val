import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractGalleryBatchMetadata,
  extractPhotoMetadata,
  parseExifTiff,
  parseFilenameDate,
  parseJpegMetadata,
  parsePngMetadata,
  parseVideoMvhdDate,
  parseWebpMetadata,
  parseXmpText,
} from '../src/lib/photo-metadata';

const encoder = new TextEncoder();

function buildMinimalTiff(options: {
  littleEndian?: boolean;
  dateTime?: string;
  dateOriginal?: string;
  description?: string;
  gps?: { lat: [number, number, number]; latRef: string; lng: [number, number, number]; lngRef: string };
}): Uint8Array {
  const le = options.littleEndian ?? true;
  const buf = new Uint8Array(1024);
  const view = new DataView(buf.buffer);
  buf[0] = le ? 0x49 : 0x4d;
  buf[1] = le ? 0x49 : 0x4d;
  view.setUint16(2, 42, le);
  view.setUint32(4, 8, le);

  let dataCursor = 400;
  const writeString = (text: string) => {
    const encoded = encoder.encode(`${text}\0`);
    const offset = dataCursor;
    buf.set(encoded, offset);
    dataCursor += encoded.length + (encoded.length % 2);
    return { offset, count: encoded.length };
  };
  const writeRationals = (values: [number, number, number]) => {
    const offset = dataCursor;
    for (let i = 0; i < 3; i++) {
      view.setUint32(dataCursor, Math.round(values[i] * 100), le);
      view.setUint32(dataCursor + 4, 100, le);
      dataCursor += 8;
    }
    return offset;
  };

  const ifd0Entries: Array<{ tag: number; type: number; count: number; value: number }> = [];
  if (options.dateTime) {
    const { offset, count } = writeString(options.dateTime);
    ifd0Entries.push({ tag: 0x0132, type: 2, count, value: offset });
  }
  if (options.description) {
    const { offset, count } = writeString(options.description);
    ifd0Entries.push({ tag: 0x010e, type: 2, count, value: offset });
  }

  let exifOffset = 0;
  if (options.dateOriginal) {
    exifOffset = 200;
    const { offset, count } = writeString(options.dateOriginal);
    view.setUint16(exifOffset, 1, le);
    view.setUint16(exifOffset + 2, 0x9003, le);
    view.setUint16(exifOffset + 4, 2, le);
    view.setUint32(exifOffset + 6, count, le);
    view.setUint32(exifOffset + 10, offset, le);
    ifd0Entries.push({ tag: 0x8769, type: 4, count: 1, value: exifOffset });
  }

  if (options.gps) {
    const gpsOffset = 260;
    const latOffset = writeRationals(options.gps.lat);
    const lngOffset = writeRationals(options.gps.lng);
    view.setUint16(gpsOffset, 4, le);
    const writeGpsEntry = (index: number, tag: number, type: number, count: number, valueOrChar: number | string) => {
      const pos = gpsOffset + 2 + index * 12;
      view.setUint16(pos, tag, le);
      view.setUint16(pos + 2, type, le);
      view.setUint32(pos + 4, count, le);
      if (typeof valueOrChar === 'string') {
        buf[pos + 8] = valueOrChar.charCodeAt(0);
        buf[pos + 9] = 0;
      } else {
        view.setUint32(pos + 8, valueOrChar, le);
      }
    };
    writeGpsEntry(0, 0x0001, 2, 2, options.gps.latRef);
    writeGpsEntry(1, 0x0002, 5, 3, latOffset);
    writeGpsEntry(2, 0x0003, 2, 2, options.gps.lngRef);
    writeGpsEntry(3, 0x0004, 5, 3, lngOffset);
    ifd0Entries.push({ tag: 0x8825, type: 4, count: 1, value: gpsOffset });
  }

  view.setUint16(8, ifd0Entries.length, le);
  ifd0Entries.forEach((entry, index) => {
    const pos = 10 + index * 12;
    view.setUint16(pos, entry.tag, le);
    view.setUint16(pos + 2, entry.type, le);
    view.setUint32(pos + 4, entry.count, le);
    view.setUint32(pos + 8, entry.value, le);
  });

  return buf.subarray(0, dataCursor);
}

function wrapInJpeg(exifTiff: Uint8Array): Uint8Array<ArrayBuffer> {
  const app1Payload = new Uint8Array(6 + exifTiff.length);
  app1Payload.set(encoder.encode('Exif\0\0'), 0);
  app1Payload.set(exifTiff, 6);
  const jpeg = new Uint8Array(2 + 4 + app1Payload.length + 2);
  jpeg[0] = 0xff;
  jpeg[1] = 0xd8;
  jpeg[2] = 0xff;
  jpeg[3] = 0xe1;
  new DataView(jpeg.buffer).setUint16(4, app1Payload.length + 2, false);
  jpeg.set(app1Payload, 6);
  jpeg[jpeg.length - 2] = 0xff;
  jpeg[jpeg.length - 1] = 0xd9;
  return jpeg;
}

function wrapInWebp(exifTiff: Uint8Array, xmpXml?: string): Uint8Array {
  const chunks: Uint8Array[] = [];
  const pushChunk = (fourcc: string, payload: Uint8Array) => {
    const padded = payload.length + (payload.length % 2);
    const out = new Uint8Array(8 + padded);
    out.set(encoder.encode(fourcc), 0);
    new DataView(out.buffer).setUint32(4, payload.length, true);
    out.set(payload, 8);
    chunks.push(out);
  };
  pushChunk('EXIF', exifTiff);
  if (xmpXml) pushChunk('XMP ', encoder.encode(xmpXml));
  const bodyLen = chunks.reduce((sum, item) => sum + item.length, 0);
  const riff = new Uint8Array(12 + bodyLen);
  riff.set(encoder.encode('RIFF'), 0);
  new DataView(riff.buffer).setUint32(4, 4 + bodyLen, true);
  riff.set(encoder.encode('WEBP'), 8);
  let pos = 12;
  for (const chunk of chunks) {
    riff.set(chunk, pos);
    pos += chunk.length;
  }
  return riff;
}

function wrapInPng(exifTiff: Uint8Array): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const out = new Uint8Array(sig.length + 12 + exifTiff.length + 12);
  out.set(sig, 0);
  const view = new DataView(out.buffer);
  view.setUint32(8, exifTiff.length, false);
  out.set(encoder.encode('eXIf'), 12);
  out.set(exifTiff, 16);
  const iendPos = 16 + exifTiff.length + 4;
  view.setUint32(iendPos, 0, false);
  out.set(encoder.encode('IEND'), iendPos + 4);
  return out;
}

test('parses JPEG EXIF DateTimeOriginal, GPS coordinates and clean descriptions in both endiannesses', () => {
  for (const littleEndian of [true, false]) {
    const tiff = buildMinimalTiff({
      littleEndian,
      dateTime: '2026:12:16 10:00:00',
      dateOriginal: '2025:10:17 18:45:12',
      description: 'Atardecer bonito juntos',
      gps: { lat: [19, 32, 15], latRef: 'N', lng: [96, 54, 36], lngRef: 'W' },
    });
    const result = parseJpegMetadata(wrapInJpeg(tiff));
    assert.equal(result.date, '2025-10-17');
    assert.equal(result.dateSource, 'exif');
    assert.equal(result.description, 'Atardecer bonito juntos');
    assert.ok(result.gps);
    assert.ok(Math.abs(result.gps.latitude - 19.5375) < 0.001);
    assert.ok(Math.abs(result.gps.longitude - -96.91) < 0.001);
  }
});

test('ignores generic camera default descriptions in EXIF', () => {
  const tiff = buildMinimalTiff({
    dateOriginal: '2025:05:10 12:00:00',
    description: 'OLYMPUS DIGITAL CAMERA',
  });
  const result = parseExifTiff(tiff);
  assert.equal(result.date, '2025-05-10');
  assert.equal(result.description, undefined);
});

test('parses WebP EXIF + XMP location and PNG eXIf chunks', () => {
  const tiff = buildMinimalTiff({ dateOriginal: '2025:07:22 15:00:00' });
  const xmp = `<x:xmpmeta><rdf:RDF><rdf:Description photoshop:City="Xalapa" photoshop:State="Veracruz" photoshop:Country="México"><dc:title><rdf:Alt><rdf:li xml:lang="x-default">Café de la tarde</rdf:li></rdf:Alt></dc:title></rdf:Description></rdf:RDF></x:xmpmeta>`;
  const webpMeta = parseWebpMetadata(wrapInWebp(tiff, xmp));
  assert.equal(webpMeta.date, '2025-07-22');
  assert.equal(webpMeta.dateSource, 'exif');
  assert.equal(webpMeta.location, 'Xalapa, Veracruz, México');
  assert.equal(webpMeta.title, 'Café de la tarde');

  const pngMeta = parsePngMetadata(wrapInPng(tiff));
  assert.equal(pngMeta.date, '2025-07-22');
  assert.equal(pngMeta.dateSource, 'exif');
});

test('parses MP4/MOV mvhd creation_time and ignores zeroed 1904 epochs', () => {
  // 2025-10-17T18:00:00Z -> unix 1760724000 -> + 2082844800 = 3843568800
  const mvhd = new Uint8Array(32);
  mvhd.set(encoder.encode('mvhd'), 4);
  mvhd[8] = 0; // version 0
  new DataView(mvhd.buffer).setUint32(12, 1760724000 + 2082844800, false);
  const parsed = parseVideoMvhdDate(mvhd);
  assert.equal(parsed.date, '2025-10-17');
  assert.equal(parsed.dateSource, 'video');

  const zeroed = new Uint8Array(32);
  zeroed.set(encoder.encode('mvhd'), 4);
  assert.deepEqual(parseVideoMvhdDate(zeroed), {});
});

test('extracts valid dates from common WhatsApp, Pixel and screenshot filenames', () => {
  assert.equal(parseFilenameDate('IMG-20251017-WA0012.jpg'), '2025-10-17');
  assert.equal(parseFilenameDate('VID-20240229-WA0003.mp4'), '2024-02-29');
  assert.equal(parseFilenameDate('PXL_20251103_201500123.jpg'), '2025-11-03');
  assert.equal(parseFilenameDate('Screenshot_2026-01-05-14-30-22.png'), '2026-01-05');
  assert.equal(parseFilenameDate('WhatsApp Image 2025-08-14 at 20.11.02.jpeg'), '2025-08-14');
  assert.equal(parseFilenameDate('IMG-20250230-WA0001.jpg'), undefined);
  assert.equal(parseFilenameDate('photo_12345678.jpg'), undefined);
});

test('extracts batch metadata preferring EXIF over filename and file lastModified, failing closed on corrupt bytes', async () => {
  const corrupt = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x02])], 'IMG-20250901-WA0001.jpg', {
    type: 'image/jpeg',
    lastModified: Date.UTC(2026, 11, 16, 18, 0, 0),
  });
  const corruptMeta = await extractPhotoMetadata(corrupt);
  assert.equal(corruptMeta.date, '2025-09-01');
  assert.equal(corruptMeta.dateSource, 'filename');

  const exifFile = new File([wrapInJpeg(buildMinimalTiff({ dateOriginal: '2024:12:25 14:00:00' }))], 'foto.jpg', {
    type: 'image/jpeg',
    lastModified: Date.UTC(2026, 11, 16, 18, 0, 0),
  });
  const batchMeta = await extractGalleryBatchMetadata([corrupt, exifFile], 0);
  assert.equal(batchMeta.date, '2024-12-25');
  assert.equal(batchMeta.dateSource, 'exif');

  const plainFile = new File([new Uint8Array([1, 2, 3, 4])], 'recuerdo.png', {
    type: 'image/png',
    lastModified: Date.UTC(2025, 3, 14, 18, 0, 0),
  });
  const fallbackMeta = await extractPhotoMetadata(plainFile);
  assert.equal(fallbackMeta.date, '2025-04-14');
  assert.equal(fallbackMeta.dateSource, 'file');

  assert.equal(parseXmpText('').date, undefined);
});
