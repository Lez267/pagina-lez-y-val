import { galleryToday, validGalleryDate } from './gallery';

export type PhotoDateSource = 'exif' | 'xmp' | 'video' | 'filename' | 'file';

export type PhotoGps = {
  latitude: number;
  longitude: number;
};

export type PhotoMetadata = {
  date?: string;
  dateSource?: PhotoDateSource;
  location?: string;
  gps?: PhotoGps;
  title?: string;
  description?: string;
};

const DATE_PRIORITY: Record<PhotoDateSource, number> = {
  exif: 5,
  xmp: 4,
  video: 3,
  filename: 2,
  file: 1,
};

const CAMERA_JUNK_PATTERN = /^(?:olympus digital camera|sony dsc|samsung|nikon|canon|fujifilm|panasonic|kodak|dcf\s*\d|exif|default|untitled|img[_-]?\d+|dsc[_-]?\d+|pxl[_-]?\d+)$/i;

function cleanEmbeddedText(raw: string | undefined, maxLength: number): string | undefined {
  if (!raw) return undefined;
  const normalized = raw.replace(/\0+/g, '').replace(/\s+/g, ' ').trim();
  if (normalized.length < 2 || normalized.length > maxLength) return undefined;
  if (CAMERA_JUNK_PATTERN.test(normalized)) return undefined;
  return normalized;
}

export function parseExifDateString(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const match = /(\d{4})[:/-](\d{2})[:/-](\d{2})/.exec(raw.trim());
  if (!match) return undefined;
  const year = Number(match[1]);
  if (year < 1990 || year > 2099) return undefined;
  const candidate = `${match[1]}-${match[2]}-${match[3]}`;
  return validGalleryDate(candidate) ? candidate : undefined;
}

export function parseFilenameDate(fileName: string): string | undefined {
  const base = fileName.replace(/\.[^.]+$/, '');
  const separated = /(?:^|[^\d])((?:199\d|20\d{2}))[-_.](\d{2})[-_.](\d{2})(?:[^\d]|$)/.exec(base);
  if (separated) {
    const candidate = `${separated[1]}-${separated[2]}-${separated[3]}`;
    if (validGalleryDate(candidate)) return candidate;
  }
  const compact = /(?:^|[^\d])((?:199\d|20\d{2}))(\d{2})(\d{2})(?:[^\d]|$)/.exec(base);
  if (compact) {
    const candidate = `${compact[1]}-${compact[2]}-${compact[3]}`;
    if (validGalleryDate(candidate)) return candidate;
  }
  return undefined;
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  const end = Math.min(bytes.length, offset + length);
  let out = '';
  for (let i = offset; i < end; i++) {
    const code = bytes[i];
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out;
}

function readUtf16Le(bytes: Uint8Array, offset: number, length: number): string {
  const end = Math.min(bytes.length, offset + length);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let out = '';
  for (let i = offset; i + 1 < end; i += 2) {
    const code = view.getUint16(i, true);
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out;
}

function readRational(view: DataView, offset: number, littleEndian: boolean): number | null {
  if (offset < 0 || offset + 8 > view.byteLength) return null;
  const numerator = view.getUint32(offset, littleEndian);
  const denominator = view.getUint32(offset + 4, littleEndian);
  if (denominator === 0) return null;
  return numerator / denominator;
}

function readExifStringValue(
  bytes: Uint8Array,
  view: DataView,
  entryOffset: number,
  tiffStart: number,
  count: number,
  littleEndian: boolean,
): string | undefined {
  if (count <= 0 || count > 4096) return undefined;
  const valueOffset = count <= 4 ? entryOffset + 8 : tiffStart + view.getUint32(entryOffset + 8, littleEndian);
  if (valueOffset < tiffStart || valueOffset + count > bytes.length) return undefined;
  return readAscii(bytes, valueOffset, count);
}

function readIfdEntries(
  view: DataView,
  tiffStart: number,
  ifdOffset: number,
  littleEndian: boolean,
  onEntry: (tag: number, type: number, count: number, entryOffset: number) => void,
) {
  const start = tiffStart + ifdOffset;
  if (ifdOffset <= 0 || start + 2 > view.byteLength) return;
  const count = Math.min(256, view.getUint16(start, littleEndian));
  for (let index = 0; index < count; index++) {
    const entryOffset = start + 2 + index * 12;
    if (entryOffset + 12 > view.byteLength) break;
    const tag = view.getUint16(entryOffset, littleEndian);
    const type = view.getUint16(entryOffset + 2, littleEndian);
    const valueCount = view.getUint32(entryOffset + 4, littleEndian);
    onEntry(tag, type, valueCount, entryOffset);
  }
}

function dmsToDecimal(values: [number, number, number], ref: string, maxAbs: number): number | undefined {
  const [deg, min, sec] = values;
  if (![deg, min, sec].every(Number.isFinite) || deg < 0 || min < 0 || sec < 0) return undefined;
  const decimal = deg + min / 60 + sec / 3600;
  if (!Number.isFinite(decimal) || decimal > maxAbs) return undefined;
  const upper = ref.trim().toUpperCase();
  const signed = upper === 'S' || upper === 'W' ? -decimal : decimal;
  return Math.round(signed * 1e6) / 1e6;
}

/** Parse a raw TIFF / EXIF block (with or without the leading "Exif\\0\\0" header). */
export function parseExifTiff(bytes: Uint8Array): PhotoMetadata {
  if (bytes.length < 12) return {};
  let tiffStart = 0;
  if (
    bytes[0] === 0x45 && bytes[1] === 0x78 && bytes[2] === 0x69 &&
    bytes[3] === 0x66 && bytes[4] === 0x00 && bytes[5] === 0x00
  ) {
    tiffStart = 6;
  }
  if (tiffStart + 8 > bytes.length) return {};

  const littleEndian = bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49;
  const bigEndian = bytes[tiffStart] === 0x4d && bytes[tiffStart + 1] === 0x4d;
  if (!littleEndian && !bigEndian) return {};

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(tiffStart + 2, littleEndian) !== 42) return {};
  const firstIfdOffset = view.getUint32(tiffStart + 4, littleEndian);

  let dateOriginal: string | undefined;
  let dateDigitized: string | undefined;
  let dateModified: string | undefined;
  let description: string | undefined;
  let title: string | undefined;
  let exifIfdOffset = 0;
  let gpsIfdOffset = 0;

  readIfdEntries(view, tiffStart, firstIfdOffset, littleEndian, (tag, type, count, entryOffset) => {
    if (tag === 0x0132 && type === 2) {
      dateModified = parseExifDateString(readExifStringValue(bytes, view, entryOffset, tiffStart, count, littleEndian));
    } else if (tag === 0x010e && type === 2) {
      description = cleanEmbeddedText(readExifStringValue(bytes, view, entryOffset, tiffStart, count, littleEndian), 4000);
    } else if (tag === 0x9c9b && type === 1 && count >= 4 && count <= 512) {
      const offset = tiffStart + view.getUint32(entryOffset + 8, littleEndian);
      if (offset >= tiffStart && offset + count <= bytes.length) {
        title = cleanEmbeddedText(readUtf16Le(bytes, offset, count), 160);
      }
    } else if (tag === 0x8769 && (type === 4 || type === 3)) {
      exifIfdOffset = type === 3 ? view.getUint16(entryOffset + 8, littleEndian) : view.getUint32(entryOffset + 8, littleEndian);
    } else if (tag === 0x8825 && (type === 4 || type === 3)) {
      gpsIfdOffset = type === 3 ? view.getUint16(entryOffset + 8, littleEndian) : view.getUint32(entryOffset + 8, littleEndian);
    }
  });

  if (exifIfdOffset > 0) {
    readIfdEntries(view, tiffStart, exifIfdOffset, littleEndian, (tag, type, count, entryOffset) => {
      if (tag === 0x9003 && type === 2) {
        dateOriginal = parseExifDateString(readExifStringValue(bytes, view, entryOffset, tiffStart, count, littleEndian));
      } else if (tag === 0x9004 && type === 2) {
        dateDigitized = parseExifDateString(readExifStringValue(bytes, view, entryOffset, tiffStart, count, littleEndian));
      }
    });
  }

  let gps: PhotoGps | undefined;
  if (gpsIfdOffset > 0) {
    let latRef = 'N';
    let lngRef = 'E';
    let latValues: [number, number, number] | undefined;
    let lngValues: [number, number, number] | undefined;

    readIfdEntries(view, tiffStart, gpsIfdOffset, littleEndian, (tag, type, count, entryOffset) => {
      if (tag === 0x0001 && type === 2) {
        latRef = readExifStringValue(bytes, view, entryOffset, tiffStart, count, littleEndian) || 'N';
      } else if (tag === 0x0003 && type === 2) {
        lngRef = readExifStringValue(bytes, view, entryOffset, tiffStart, count, littleEndian) || 'E';
      } else if ((tag === 0x0002 || tag === 0x0004) && type === 5 && count === 3) {
        const valueOffset = tiffStart + view.getUint32(entryOffset + 8, littleEndian);
        const d = readRational(view, valueOffset, littleEndian);
        const m = readRational(view, valueOffset + 8, littleEndian);
        const s = readRational(view, valueOffset + 16, littleEndian);
        if (d !== null && m !== null && s !== null) {
          if (tag === 0x0002) latValues = [d, m, s];
          else lngValues = [d, m, s];
        }
      }
    });

    if (latValues && lngValues) {
      const latitude = dmsToDecimal(latValues, latRef, 90);
      const longitude = dmsToDecimal(lngValues, lngRef, 180);
      if (latitude !== undefined && longitude !== undefined && (Math.abs(latitude) > 0.0001 || Math.abs(longitude) > 0.0001)) {
        gps = { latitude, longitude };
      }
    }
  }

  const date = dateOriginal ?? dateDigitized ?? dateModified;
  return {
    ...(date ? { date, dateSource: 'exif' as const } : {}),
    ...(gps ? { gps } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
  };
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function extractXmpField(xml: string, tagName: string): string | undefined {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const attrMatch = new RegExp(`${escaped}="([^"]+)"`, 'i').exec(xml);
  if (attrMatch?.[1]) return decodeXmlEntities(attrMatch[1]);
  const elemMatch = new RegExp(`<${escaped}[^>]*>([\\s\\S]*?)</${escaped}>`, 'i').exec(xml);
  if (!elemMatch?.[1]) return undefined;
  const liMatch = /<rdf:li[^>]*>([^<]+)<\/rdf:li>/i.exec(elemMatch[1]);
  return decodeXmlEntities((liMatch?.[1] ?? elemMatch[1]).replace(/<[^>]+>/g, ''));
}

export function parseXmpText(xml: string): PhotoMetadata {
  if (!xml || xml.length > 512 * 1024) return {};
  const date =
    parseExifDateString(extractXmpField(xml, 'exif:DateTimeOriginal')) ??
    parseExifDateString(extractXmpField(xml, 'photoshop:DateCreated')) ??
    parseExifDateString(extractXmpField(xml, 'xmp:CreateDate'));

  const locationParts = [
    extractXmpField(xml, 'Iptc4xmpCore:Location'),
    extractXmpField(xml, 'photoshop:City'),
    extractXmpField(xml, 'photoshop:State'),
    extractXmpField(xml, 'photoshop:Country'),
  ]
    .map(part => cleanEmbeddedText(part, 80))
    .filter((part): part is string => Boolean(part));

  const uniqueLocation: string[] = [];
  for (const part of locationParts) {
    if (!uniqueLocation.some(existing => existing.toLocaleLowerCase('es') === part.toLocaleLowerCase('es'))) {
      uniqueLocation.push(part);
    }
  }
  const location = uniqueLocation.length ? uniqueLocation.join(', ').slice(0, 200) : undefined;
  const title = cleanEmbeddedText(extractXmpField(xml, 'dc:title'), 160);
  const description = cleanEmbeddedText(extractXmpField(xml, 'dc:description'), 4000);

  return {
    ...(date ? { date, dateSource: 'xmp' as const } : {}),
    ...(location ? { location } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
  };
}

export function mergePhotoMetadata(base: PhotoMetadata, incoming: PhotoMetadata): PhotoMetadata {
  const result: PhotoMetadata = { ...base };
  if (incoming.date && incoming.dateSource) {
    const currentPriority = result.dateSource ? DATE_PRIORITY[result.dateSource] : 0;
    if (DATE_PRIORITY[incoming.dateSource] > currentPriority) {
      result.date = incoming.date;
      result.dateSource = incoming.dateSource;
    }
  }
  if (!result.location && incoming.location) result.location = incoming.location;
  if (!result.gps && incoming.gps) result.gps = incoming.gps;
  if (!result.title && incoming.title) result.title = incoming.title;
  if (!result.description && incoming.description) result.description = incoming.description;
  return result;
}

export function parseJpegMetadata(bytes: Uint8Array): PhotoMetadata {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return {};
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let offset = 2;
  let merged: PhotoMetadata = {};

  while (offset + 4 <= bytes.length) {
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS (start of image scan)
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.length) break;
    const length = view.getUint16(offset, false);
    if (length < 2 || offset + length > bytes.length) break;
    const payloadStart = offset + 2;
    const payloadEnd = offset + length;

    if (marker === 0xe1) {
      const header6 = readAscii(bytes, payloadStart, 6);
      if (header6 === 'Exif') {
        merged = mergePhotoMetadata(merged, parseExifTiff(bytes.subarray(payloadStart, payloadEnd)));
      } else {
        const xmpPrefix = 'http://ns.adobe.com/xap/1.0/';
        if (payloadStart + xmpPrefix.length < payloadEnd && readAscii(bytes, payloadStart, xmpPrefix.length + 1) === xmpPrefix) {
          const xml = decoder.decode(bytes.subarray(payloadStart + xmpPrefix.length + 1, payloadEnd));
          merged = mergePhotoMetadata(merged, parseXmpText(xml));
        }
      }
    }
    offset = payloadEnd;
  }
  return merged;
}

export function parseWebpMetadata(bytes: Uint8Array): PhotoMetadata {
  if (bytes.length < 16 || readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 4) !== 'WEBP') return {};
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let offset = 12;
  let merged: PhotoMetadata = {};

  while (offset + 8 <= bytes.length) {
    const fourcc = readAscii(bytes, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const payloadStart = offset + 8;
    const payloadEnd = Math.min(bytes.length, payloadStart + size);
    if (fourcc === 'EXIF' && size >= 12) {
      merged = mergePhotoMetadata(merged, parseExifTiff(bytes.subarray(payloadStart, payloadEnd)));
    } else if (fourcc === 'XMP ' && size > 0 && size <= 512 * 1024) {
      merged = mergePhotoMetadata(merged, parseXmpText(decoder.decode(bytes.subarray(payloadStart, payloadEnd))));
    }
    const paddedSize = size + (size % 2);
    if (paddedSize <= 0 && size !== 0) break;
    offset = payloadStart + paddedSize;
  }
  return merged;
}

export function parsePngMetadata(bytes: Uint8Array): PhotoMetadata {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 16 || sig.some((byte, index) => bytes[index] !== byte)) return {};
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let offset = 8;
  let merged: PhotoMetadata = {};

  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const type = readAscii(bytes, offset + 4, 4);
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + length;
    if (payloadEnd + 4 > bytes.length) break;

    if (type === 'eXIf' && length >= 12) {
      merged = mergePhotoMetadata(merged, parseExifTiff(bytes.subarray(payloadStart, payloadEnd)));
    } else if ((type === 'iTXt' || type === 'tEXt') && length > 0 && length <= 512 * 1024) {
      const text = decoder.decode(bytes.subarray(payloadStart, payloadEnd));
      if (text.startsWith('XML:com.adobe.xmp')) {
        merged = mergePhotoMetadata(merged, parseXmpText(text));
      } else if (text.startsWith('Creation Time\0')) {
        const parsed = Date.parse(text.slice('Creation Time\0'.length).trim());
        if (Number.isFinite(parsed)) {
          const date = galleryToday(new Date(parsed));
          if (validGalleryDate(date)) merged = mergePhotoMetadata(merged, { date, dateSource: 'xmp' });
        }
      }
    }
    offset = payloadEnd + 4;
    if (type === 'IEND') break;
  }
  return merged;
}

/** Parse creation_time from an MP4 / QuickTime MOV mvhd atom. */
export function parseVideoMvhdDate(bytes: Uint8Array): PhotoMetadata {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Seconds between 1904-01-01 and 1970-01-01
  const EPOCH_OFFSET_SECONDS = 2082844800;

  for (let i = 4; i + 20 <= bytes.length; i++) {
    if (bytes[i] === 0x6d && bytes[i + 1] === 0x76 && bytes[i + 2] === 0x68 && bytes[i + 3] === 0x64) {
      const version = bytes[i + 4];
      let creationSeconds = 0;
      if (version === 0 && i + 12 <= bytes.length) {
        creationSeconds = view.getUint32(i + 8, false);
      } else if (version === 1 && i + 16 <= bytes.length) {
        const high = view.getUint32(i + 8, false);
        const low = view.getUint32(i + 12, false);
        creationSeconds = high * 0x100000000 + low;
      } else {
        continue;
      }
      if (creationSeconds <= EPOCH_OFFSET_SECONDS) continue;
      const unixMs = (creationSeconds - EPOCH_OFFSET_SECONDS) * 1000;
      const year = new Date(unixMs).getUTCFullYear();
      if (year >= 1990 && year <= 2099) {
        const date = galleryToday(new Date(unixMs));
        if (validGalleryDate(date)) return { date, dateSource: 'video' };
      }
    }
  }
  return {};
}

export function parseImageBytesMetadata(bytes: Uint8Array, mimeType = ''): PhotoMetadata {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return parseJpegMetadata(bytes);
  if (bytes.length >= 12 && readAscii(bytes, 0, 4) === 'RIFF' && readAscii(bytes, 8, 4) === 'WEBP') return parseWebpMetadata(bytes);
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return parsePngMetadata(bytes);
  if (mimeType.startsWith('video/')) return parseVideoMvhdDate(bytes);
  return {};
}

async function readSliceBytes(file: Pick<Blob, 'slice'>, start: number, end: number): Promise<Uint8Array> {
  const buffer = await file.slice(start, end).arrayBuffer();
  return new Uint8Array(buffer);
}

export async function extractPhotoMetadata(file: Pick<File, 'name' | 'type' | 'size' | 'lastModified' | 'slice'>): Promise<PhotoMetadata> {
  let metadata: PhotoMetadata = {};

  try {
    if (file.type === 'image/jpeg' || file.name.toLowerCase().endsWith('.jpg') || file.name.toLowerCase().endsWith('.jpeg')) {
      // EXIF & XMP live in the leading APP segments; cap at 512 KB for speed
      const head = await readSliceBytes(file, 0, Math.min(file.size, 512 * 1024));
      metadata = mergePhotoMetadata(metadata, parseJpegMetadata(head));
    } else if (file.type === 'image/webp' || file.type === 'image/png' || file.name.toLowerCase().endsWith('.webp') || file.name.toLowerCase().endsWith('.png')) {
      // EXIF/XMP chunks in WebP/PNG may sit after image data; photos are capped at 20 MB
      const bytes = await readSliceBytes(file, 0, Math.min(file.size, 20 * 1024 * 1024));
      metadata = mergePhotoMetadata(metadata, parseImageBytesMetadata(bytes, file.type));
    } else if (file.type.startsWith('video/')) {
      const sliceSize = 128 * 1024;
      const head = await readSliceBytes(file, 0, Math.min(file.size, sliceSize));
      metadata = mergePhotoMetadata(metadata, parseVideoMvhdDate(head));
      if (!metadata.date && file.size > sliceSize) {
        const tail = await readSliceBytes(file, Math.max(0, file.size - sliceSize), file.size);
        metadata = mergePhotoMetadata(metadata, parseVideoMvhdDate(tail));
      }
    }
  } catch {
    // Corrupted or unsupported metadata never blocks uploading
  }

  const fromName = parseFilenameDate(file.name);
  if (fromName) {
    metadata = mergePhotoMetadata(metadata, { date: fromName, dateSource: 'filename' });
  }

  if (!metadata.date && Number.isFinite(file.lastModified) && file.lastModified > 0) {
    const year = new Date(file.lastModified).getUTCFullYear();
    if (year >= 1990 && year <= 2099) {
      const fallback = galleryToday(new Date(file.lastModified));
      if (validGalleryDate(fallback)) {
        metadata = mergePhotoMetadata(metadata, { date: fallback, dateSource: 'file' });
      }
    }
  }

  return metadata;
}

export async function extractGalleryBatchMetadata(
  files: readonly Pick<File, 'name' | 'type' | 'size' | 'lastModified' | 'slice'>[],
  preferredIndex = 0,
): Promise<PhotoMetadata> {
  if (!files.length) return {};
  const ordered = [
    ...(files[preferredIndex] ? [files[preferredIndex]] : []),
    ...files.filter((_, index) => index !== preferredIndex),
  ];
  let merged: PhotoMetadata = {};
  for (const file of ordered) {
    const item = await extractPhotoMetadata(file);
    merged = mergePhotoMetadata(merged, item);
    if (merged.dateSource === 'exif' && (merged.location || merged.gps)) break;
  }
  return merged;
}

export function metadataDateSourceLabel(source?: PhotoDateSource): string {
  switch (source) {
    case 'exif': return 'EXIF de la foto';
    case 'xmp': return 'metadatos de la imagen';
    case 'video': return 'metadatos del video';
    case 'filename': return 'nombre del archivo';
    case 'file': return 'fecha del archivo';
    default: return 'archivo';
  }
}

/** Optional reverse geocoding triggered only on explicit user action. */
export async function resolveGpsLocation(gps: PhotoGps, signal?: AbortSignal): Promise<string | null> {
  const lat = Math.round(gps.latitude * 10000) / 10000;
  const lng = Math.round(gps.longitude * 10000) / 10000;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const endpoint = `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${encodeURIComponent(String(lat))}&longitude=${encodeURIComponent(String(lng))}&localityLanguage=es`;
  const combinedSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000);
  const response = await fetch(endpoint, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: combinedSignal });
  if (!response.ok) return null;
  const data = (await response.json()) as Record<string, unknown>;
  const rawParts = [data.locality, data.city, data.principalSubdivision, data.countryName]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map(value => value.trim());
  const unique: string[] = [];
  for (const part of rawParts) {
    if (!unique.some(existing => existing.toLocaleLowerCase('es') === part.toLocaleLowerCase('es'))) {
      unique.push(part);
    }
  }
  if (!unique.length) return null;
  return unique.slice(0, 3).join(', ').slice(0, 200);
}
