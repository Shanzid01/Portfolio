const MARKER_PREFIX = 0xff;
const MARKER_STUFFED_ZERO = 0x00;
const MARKER_TEM = 0x01;
const MARKER_RST_START = 0xd0;
const MARKER_RST_END = 0xd7;
const MARKER_SOI = 0xd8;
const MARKER_EOI = 0xd9;
const MARKER_SOS = 0xda;
const MARKER_APP0 = 0xe0;
const MARKER_APP1 = 0xe1;
const MARKER_APP2 = 0xe2;
const MARKER_APP3 = 0xe3;
const MARKER_APP14 = 0xee;
const MARKER_APP15 = 0xef;
const MARKER_COM = 0xfe;

const TIFF_LITTLE_ENDIAN_BYTE = 0x49;
const TIFF_BIG_ENDIAN_BYTE = 0x4d;
const TIFF_MAGIC = 0x002a;
const TIFF_TAG_ORIENTATION = 0x0112;
const TIFF_TYPE_SHORT = 3;
const ADOBE_APP14_PAYLOAD_LENGTH = 12;

function ascii(text: string): number[] {
  return Array.from(text, (ch) => ch.charCodeAt(0));
}

const JFIF_PREFIX = ascii('JFIF\0');
const ICC_PROFILE_PREFIX = ascii('ICC_PROFILE\0');
const ADOBE_PREFIX = ascii('Adobe');
const EXIF_PREFIX = ascii('Exif\0\0');
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const RIFF_MAGIC = ascii('RIFF');
const WEBP_MAGIC = ascii('WEBP');
const FTYP_MAGIC = ascii('ftyp');
const AVIF_BRANDS = [ascii('avif'), ascii('avis')];
const MP4_BRANDS = [
  ascii('mp41'),
  ascii('mp42'),
  ascii('isom'),
  ascii('iso2'),
  ascii('iso5'),
  ascii('iso6'),
  ascii('avc1'),
  ascii('M4V '),
  ascii('qt  '),
];
const FREE_TYPE = ascii('free');
const MP4_STRIP_BOXES = new Set(['udta', 'meta', 'uuid', 'meco']);
const MP4_KEEP_HANDLERS = new Set(['vide']);
const PNG_KEEP_CHUNKS = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND',
  'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'pHYs', 'bKGD', 'sBIT',
]);
const MAX_MP4_BOX_DEPTH = 12;
const MAX_MP4_MDAT_BOXES = 64;

function startsWithBytes(
  bytes: Uint8Array,
  offset: number,
  len: number,
  prefix: readonly number[],
): boolean {
  if (len < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[offset + i] !== prefix[i]) return false;
  }
  return true;
}

function readU16(bytes: Uint8Array, offset: number, littleEndian: boolean): number {
  return littleEndian
    ? bytes[offset]! | (bytes[offset + 1]! << 8)
    : (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readU32(bytes: Uint8Array, offset: number, littleEndian: boolean): number {
  return littleEndian
    ? (bytes[offset]! |
        (bytes[offset + 1]! << 8) |
        (bytes[offset + 2]! << 16) |
        (bytes[offset + 3]! << 24)) >>>
        0
    : ((bytes[offset]! << 24) |
        (bytes[offset + 1]! << 16) |
        (bytes[offset + 2]! << 8) |
        bytes[offset + 3]!) >>>
        0;
}

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

function parseExifOrientation(
  bytes: Uint8Array,
  payloadOffset: number,
  payloadLen: number,
): number | null {
  if (!startsWithBytes(bytes, payloadOffset, payloadLen, EXIF_PREFIX)) return null;
  const tiffStart = payloadOffset + EXIF_PREFIX.length;
  const tiffLen = payloadLen - EXIF_PREFIX.length;
  if (tiffLen < 8) return null;

  const b0 = bytes[tiffStart]!;
  const b1 = bytes[tiffStart + 1]!;
  const littleEndian = b0 === TIFF_LITTLE_ENDIAN_BYTE && b1 === TIFF_LITTLE_ENDIAN_BYTE;
  const bigEndian = b0 === TIFF_BIG_ENDIAN_BYTE && b1 === TIFF_BIG_ENDIAN_BYTE;
  if (!littleEndian && !bigEndian) return null;
  if (readU16(bytes, tiffStart + 2, littleEndian) !== TIFF_MAGIC) return null;

  const ifd0Offset = readU32(bytes, tiffStart + 4, littleEndian);
  if (ifd0Offset + 2 > tiffLen) return null;

  const entryCount = readU16(bytes, tiffStart + ifd0Offset, littleEndian);
  const entriesStart = tiffStart + ifd0Offset + 2;
  const tiffEnd = tiffStart + tiffLen;

  for (let i = 0; i < entryCount; i++) {
    const entryPos = entriesStart + i * 12;
    if (entryPos + 12 > tiffEnd) break;
    const tag = readU16(bytes, entryPos, littleEndian);
    if (tag === TIFF_TAG_ORIENTATION) {
      const type = readU16(bytes, entryPos + 2, littleEndian);
      const count = readU32(bytes, entryPos + 4, littleEndian);
      if (type === TIFF_TYPE_SHORT && count === 1) {
        const value = readU16(bytes, entryPos + 8, littleEndian);
        return value >= 1 && value <= 8 ? value : null;
      }
      return null;
    }
  }
  return null;
}

function buildOrientationApp1(orientation: number): Uint8Array {
  const payload = [
    ...EXIF_PREFIX,
    TIFF_BIG_ENDIAN_BYTE, TIFF_BIG_ENDIAN_BYTE,
    0x00, 0x2a,
    0x00, 0x00, 0x00, 0x08,
    0x00, 0x01,
    0x01, 0x12,
    0x00, TIFF_TYPE_SHORT,
    0x00, 0x00, 0x00, 0x01,
    0x00, orientation & 0xff, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ];
  const segmentLength = payload.length + 2;
  return new Uint8Array([
    MARKER_PREFIX,
    MARKER_APP1,
    (segmentLength >> 8) & 0xff,
    segmentLength & 0xff,
    ...payload,
  ]);
}

function isRestartOrStandaloneMarker(marker: number): boolean {
  return (marker >= MARKER_RST_START && marker <= MARKER_RST_END) || marker === MARKER_TEM;
}

function findNextMarkerAfterEntropyScan(input: Uint8Array, startPos: number): number {
  let scanPos = startPos;
  while (scanPos < input.length) {
    const ffPos = input.indexOf(MARKER_PREFIX, scanPos);
    if (ffPos < 0) return -1;
    let cursor = ffPos + 1;
    while (cursor < input.length && input[cursor] === MARKER_PREFIX) cursor++;
    if (cursor >= input.length) return -1;
    const code = input[cursor]!;
    if (code === MARKER_STUFFED_ZERO || (code >= MARKER_RST_START && code <= MARKER_RST_END)) {
      scanPos = cursor + 1;
      continue;
    }
    return ffPos;
  }
  return -1;
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let totalLen = 0;
  for (const chunk of chunks) totalLen += chunk.length;
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function isJpegBytes(input: Uint8Array): boolean {
  return input.length >= 2 && input[0] === MARKER_PREFIX && input[1] === MARKER_SOI;
}

export function stripJpegMetadata(input: Uint8Array): Uint8Array | null {
  if (!isJpegBytes(input)) return input;
  if (input.length < 4) return null;

  const kept: Uint8Array[] = [input.subarray(0, 2)];
  let pos = 2;
  let sawOrientation = false;
  let sawEoi = false;

  while (pos < input.length) {
    if (input[pos] !== MARKER_PREFIX) return null;
    const markerStart = pos;
    while (pos < input.length && input[pos] === MARKER_PREFIX) pos++;
    if (pos >= input.length) return null;

    const marker = input[pos]!;
    pos++;

    if (marker === MARKER_STUFFED_ZERO) return null;

    if (marker === MARKER_EOI) {
      kept.push(input.subarray(markerStart, pos));
      sawEoi = true;
      break;
    }

    if (isRestartOrStandaloneMarker(marker)) {
      kept.push(input.subarray(markerStart, pos));
      continue;
    }

    if (pos + 2 > input.length) return null;

    const segLen = (input[pos]! << 8) | input[pos + 1]!;
    const segEnd = pos + segLen;
    if (segLen < 2 || segEnd > input.length) return null;

    if (marker === MARKER_SOS) {
      const nextMarkerStart = findNextMarkerAfterEntropyScan(input, segEnd);
      if (nextMarkerStart < 0) return null;
      kept.push(input.subarray(markerStart, nextMarkerStart));
      pos = nextMarkerStart;
      continue;
    }

    const payloadOffset = pos + 2;
    const payloadLen = segLen - 2;

    if (marker === MARKER_APP1) {
      if (!sawOrientation) {
        const parsed = parseExifOrientation(input, payloadOffset, payloadLen);
        if (parsed !== null) {
          sawOrientation = true;
          if (parsed >= 2 && parsed <= 8) kept.push(buildOrientationApp1(parsed));
        }
      }
      pos = segEnd;
      continue;
    }

    if (marker === MARKER_APP0) {
      if (startsWithBytes(input, payloadOffset, payloadLen, JFIF_PREFIX) && payloadLen >= 14) {
        if (payloadLen === 14 && input[payloadOffset + 12] === 0 && input[payloadOffset + 13] === 0) {
          kept.push(input.subarray(markerStart, segEnd));
        } else {
          const cleanApp0 = new Uint8Array(18);
          cleanApp0[0] = 0xff;
          cleanApp0[1] = MARKER_APP0;
          cleanApp0[2] = 0x00;
          cleanApp0[3] = 0x10;
          cleanApp0.set(input.subarray(payloadOffset, payloadOffset + 12), 4);
          kept.push(cleanApp0);
        }
      }
      pos = segEnd;
      continue;
    }

    const isNonIccApp2 =
      marker === MARKER_APP2 && !startsWithBytes(input, payloadOffset, payloadLen, ICC_PROFILE_PREFIX);
    const isAdobeApp14 =
      marker === MARKER_APP14 &&
      payloadLen === ADOBE_APP14_PAYLOAD_LENGTH &&
      startsWithBytes(input, payloadOffset, payloadLen, ADOBE_PREFIX);
    const isOtherApp = marker >= MARKER_APP3 && marker <= MARKER_APP15 && !isAdobeApp14;
    const isReserved = marker >= 0xf0 && marker <= 0xfd;
    const isComment = marker === MARKER_COM;

    if (!isNonIccApp2 && !isOtherApp && !isReserved && !isComment) {
      kept.push(input.subarray(markerStart, segEnd));
    }

    pos = segEnd;
  }

  return sawEoi ? concatChunks(kept) : null;
}

export function stripPngMetadata(input: Uint8Array): Uint8Array | null {
  if (!startsWithBytes(input, 0, input.length, PNG_MAGIC)) return null;
  const kept: Uint8Array[] = [input.subarray(0, 8)];
  let pos = 8;
  let sawIhdr = false;
  let sawIend = false;

  while (pos < input.length) {
    if (pos + 12 > input.length) return null;
    const dataLen = readU32(input, pos, false);
    if (dataLen > 0x7fffffff || pos + 12 + dataLen > input.length) return null;

    const chunkType = readFourCC(input, pos + 4);
    const chunkEnd = pos + 12 + dataLen;
    if (!sawIhdr) {
      if (chunkType !== 'IHDR' || dataLen !== 13) return null;
      sawIhdr = true;
    }

    if (chunkType === 'IEND' && dataLen !== 0) return null;

    if (PNG_KEEP_CHUNKS.has(chunkType)) {
      kept.push(input.subarray(pos, chunkEnd));
    }

    pos = chunkEnd;
    if (chunkType === 'IEND') {
      sawIend = true;
      break;
    }
  }

  return sawIhdr && sawIend ? concatChunks(kept) : null;
}

const ALLOWED_ICLOUD_SUFFIXES = [
  '.icloud-content.com',
  '.apple-cloudkit.com',
  '.cdn-apple.com',
];

export function isAllowedMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.port !== '' || parsed.username !== '' || parsed.password !== '') return false;
    const host = parsed.hostname.toLowerCase();
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)) return false;
    return ALLOWED_ICLOUD_SUFFIXES.some(
      (suffix) => host.length > suffix.length && host.endsWith(suffix),
    );
  } catch {
    return false;
  }
}

export function detectRasterMime(
  bytes: Uint8Array,
): 'image/jpeg' | 'image/png' | 'image/webp' | 'image/avif' | null {
  if (isJpegBytes(bytes)) return 'image/jpeg';
  if (startsWithBytes(bytes, 0, bytes.length, PNG_MAGIC)) return 'image/png';
  if (
    bytes.length >= 12 &&
    startsWithBytes(bytes, 0, 4, RIFF_MAGIC) &&
    startsWithBytes(bytes, 8, 4, WEBP_MAGIC)
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 12 &&
    startsWithBytes(bytes, 4, 4, FTYP_MAGIC) &&
    AVIF_BRANDS.some((brand) => startsWithBytes(bytes, 8, 4, brand))
  ) {
    return 'image/avif';
  }
  return null;
}

export function isMp4Bytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    startsWithBytes(bytes, 4, 4, FTYP_MAGIC) &&
    MP4_BRANDS.some((brand) => startsWithBytes(bytes, 8, 4, brand))
  );
}

interface Mp4Box {
  start: number;
  headerSize: number;
  end: number;
  type: string;
}

type ChildBoxLookup = { status: 'found'; box: Mp4Box } | { status: 'missing' } | { status: 'corrupt' };

function readMp4Box(bytes: Uint8Array, pos: number, limit: number): Mp4Box | null {
  if (pos + 8 > limit) return null;
  let size = readU32(bytes, pos, false);
  const type = readFourCC(bytes, pos + 4);
  let headerSize = 8;
  if (size === 1) {
    if (pos + 16 > limit) return null;
    const hi = readU32(bytes, pos + 8, false);
    const lo = readU32(bytes, pos + 12, false);
    if (hi > 0x001fffff) return null;
    size = hi * 0x100000000 + lo;
    headerSize = 16;
  } else if (size === 0) {
    size = limit - pos;
  }
  if (size < headerSize || pos + size > limit) return null;
  return { start: pos, headerSize, end: pos + size, type };
}

function findChildBox(bytes: Uint8Array, start: number, end: number, targetType: string): ChildBoxLookup {
  let pos = start;
  while (pos < end) {
    const box = readMp4Box(bytes, pos, end);
    if (!box) return { status: 'corrupt' };
    if (box.type === targetType) return { status: 'found', box };
    pos = box.end;
  }
  return pos === end ? { status: 'missing' } : { status: 'corrupt' };
}

function wipeMp4BoxToFree(out: Uint8Array, box: Mp4Box): void {
  out.set(FREE_TYPE, box.start + 4);
  out.fill(0, box.start + box.headerSize, box.end);
}

function readTrackHandler(bytes: Uint8Array, trak: Mp4Box): { status: 'ok'; handler: string } | { status: 'missing' } | { status: 'corrupt' } {
  const mdia = findChildBox(bytes, trak.start + trak.headerSize, trak.end, 'mdia');
  if (mdia.status !== 'found') return mdia;
  const hdlr = findChildBox(bytes, mdia.box.start + mdia.box.headerSize, mdia.box.end, 'hdlr');
  if (hdlr.status !== 'found') return hdlr;
  if (hdlr.box.end - (hdlr.box.start + hdlr.box.headerSize) < 12) return { status: 'corrupt' };
  return { status: 'ok', handler: readFourCC(bytes, hdlr.box.start + hdlr.box.headerSize + 8) };
}

function fillIfInsideMdat(
  out: Uint8Array,
  start: number,
  end: number,
  mdatRanges: readonly { start: number; end: number }[],
  budget: { remaining: number },
): boolean {
  if (end <= start) return true;
  if (start < 0 || end > out.length) return false;
  const len = end - start;
  if (len > budget.remaining) return false;
  for (const mdat of mdatRanges) {
    if (start >= mdat.start && end <= mdat.end) {
      out.fill(0, start, end);
      budget.remaining -= len;
      return true;
    }
  }
  return false;
}

function wipeTrackSamplesInMdat(
  out: Uint8Array,
  trak: Mp4Box,
  mdatRanges: readonly { start: number; end: number }[],
  handler: string | null,
  budget: { remaining: number },
): boolean {
  const mdia = findChildBox(out, trak.start + trak.headerSize, trak.end, 'mdia');
  if (mdia.status === 'corrupt') return false;
  if (mdia.status === 'missing') return true;
  const minf = findChildBox(out, mdia.box.start + mdia.box.headerSize, mdia.box.end, 'minf');
  if (minf.status === 'corrupt') return false;
  if (minf.status === 'missing') return true;
  const stbl = findChildBox(out, minf.box.start + minf.box.headerSize, minf.box.end, 'stbl');
  if (stbl.status === 'corrupt') return false;
  if (stbl.status === 'missing') return true;

  const stblStart = stbl.box.start + stbl.box.headerSize;
  const stz2 = findChildBox(out, stblStart, stbl.box.end, 'stz2');
  if (stz2.status !== 'missing') return false;

  const stsz = findChildBox(out, stblStart, stbl.box.end, 'stsz');
  const stsc = findChildBox(out, stblStart, stbl.box.end, 'stsc');
  const stco = findChildBox(out, stblStart, stbl.box.end, 'stco');
  const co64 = stco.status === 'missing' ? findChildBox(out, stblStart, stbl.box.end, 'co64') : { status: 'missing' as const };
  if (stsz.status === 'corrupt' || stsc.status === 'corrupt' || stco.status === 'corrupt' || co64.status === 'corrupt') {
    return false;
  }
  if (stsz.status === 'missing') return stco.status === 'missing' && co64.status === 'missing';

  const stszBody = stsz.box.start + stsz.box.headerSize;
  if (stszBody + 12 > stsz.box.end) return false;
  const uniformSize = readU32(out, stszBody + 4, false);
  const declaredSamples = readU32(out, stszBody + 8, false);
  if (declaredSamples === 0) return true;
  if (handler === 'soun' && uniformSize > 0) return false;

  const availableEntries = Math.floor((stsz.box.end - (stszBody + 12)) / 4);
  if (uniformSize === 0 && declaredSamples > availableEntries) return false;
  const sampleCount = uniformSize > 0 ? declaredSamples : Math.min(declaredSamples, availableEntries);

  let chunkCount = 0;
  let chunkTableBase = 0;
  let isCo64 = false;
  if (stco.status === 'found') {
    const body = stco.box.start + stco.box.headerSize;
    if (body + 8 > stco.box.end) return false;
    chunkCount = readU32(out, body + 4, false);
    if (body + 8 + chunkCount * 4 > stco.box.end) return false;
    chunkTableBase = body + 8;
  } else if (co64.status === 'found') {
    const body = co64.box.start + co64.box.headerSize;
    if (body + 8 > co64.box.end) return false;
    chunkCount = readU32(out, body + 4, false);
    if (body + 8 + chunkCount * 8 > co64.box.end) return false;
    chunkTableBase = body + 8;
    isCo64 = true;
  } else {
    return false;
  }

  if (stsc.status !== 'found') return false;
  const stscRuns: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
  const stscBody = stsc.box.start + stsc.box.headerSize;
  if (stscBody + 8 > stsc.box.end) return false;
  const stscCount = readU32(out, stscBody + 4, false);
  if (stscCount === 0 || stscBody + 8 + stscCount * 12 > stsc.box.end) return false;
  let prevFirst = 0;
  for (let i = 0; i < stscCount; i++) {
    const firstChunk = readU32(out, stscBody + 8 + i * 12, false);
    const samplesPerChunk = readU32(out, stscBody + 12 + i * 12, false);
    if (samplesPerChunk === 0 || firstChunk <= prevFirst) return false;
    if (i === 0 && firstChunk !== 1) return false;
    prevFirst = firstChunk;
    stscRuns.push({ firstChunk, samplesPerChunk });
  }

  let sampleIdx = 0;
  let runIdx = 0;
  for (let chunkIdx = 0; chunkIdx < chunkCount && sampleIdx < sampleCount; chunkIdx++) {
    const chunkNum = chunkIdx + 1;
    while (runIdx + 1 < stscRuns.length && stscRuns[runIdx + 1]!.firstChunk <= chunkNum) {
      runIdx++;
    }
    const perChunk = Math.min(stscRuns[runIdx]!.samplesPerChunk, sampleCount - sampleIdx);
    let byteCursor: number;
    if (isCo64) {
      const hi = readU32(out, chunkTableBase + chunkIdx * 8, false);
      const lo = readU32(out, chunkTableBase + chunkIdx * 8 + 4, false);
      if (hi > 0x001fffff) return false;
      byteCursor = hi * 0x100000000 + lo;
    } else {
      byteCursor = readU32(out, chunkTableBase + chunkIdx * 4, false);
    }

    if (uniformSize > 0) {
      if (perChunk > Math.floor((out.length - byteCursor) / uniformSize)) return false;
      const chunkBytes = perChunk * uniformSize;
      if (!fillIfInsideMdat(out, byteCursor, byteCursor + chunkBytes, mdatRanges, budget)) return false;
      sampleIdx += perChunk;
      continue;
    }

    for (let s = 0; s < perChunk && sampleIdx < sampleCount; s++, sampleIdx++) {
      const sz = readU32(out, stszBody + 12 + sampleIdx * 4, false);
      if (sz > out.length - byteCursor) return false;
      const end = byteCursor + sz;
      if (!fillIfInsideMdat(out, byteCursor, end, mdatRanges, budget)) return false;
      byteCursor = end;
    }
  }
  return sampleIdx === sampleCount;
}

function scrubMp4Container(
  out: Uint8Array,
  start: number,
  end: number,
  mdatRanges: readonly { start: number; end: number }[],
  budget: { remaining: number },
  depth: number,
): boolean {
  if (depth > MAX_MP4_BOX_DEPTH) return false;
  let pos = start;
  while (pos < end) {
    const box = readMp4Box(out, pos, end);
    if (!box) return false;
    if (box.type === 'mvex' || box.type === 'moof') return false;
    if (MP4_STRIP_BOXES.has(box.type)) {
      wipeMp4BoxToFree(out, box);
    } else if (box.type === 'trak') {
      const h = readTrackHandler(out, box);
      if (h.status === 'corrupt') return false;
      if (h.status === 'missing' || !MP4_KEEP_HANDLERS.has(h.handler)) {
        if (!wipeTrackSamplesInMdat(out, box, mdatRanges, h.status === 'ok' ? h.handler : null, budget)) return false;
        wipeMp4BoxToFree(out, box);
      } else if (!scrubMp4Container(out, box.start + box.headerSize, box.end, mdatRanges, budget, depth + 1)) {
        return false;
      }
    } else if (
      box.type === 'moov' ||
      box.type === 'mdia' ||
      box.type === 'minf' ||
      box.type === 'stbl' ||
      box.type === 'edts' ||
      box.type === 'dinf' ||
      box.type === 'tref'
    ) {
      if (!scrubMp4Container(out, box.start + box.headerSize, box.end, mdatRanges, budget, depth + 1)) {
        return false;
      }
    }
    pos = box.end;
  }
  return pos === end;
}

export function stripMp4Metadata(input: Uint8Array, inPlace = false): Uint8Array | null {
  if (!isMp4Bytes(input)) return null;
  const out = inPlace ? input : input.slice();
  const mdatRanges: Array<{ start: number; end: number }> = [];
  let totalMdatBytes = 0;
  let sawFtyp = false;
  let sawMoov = false;
  let pos = 0;

  while (pos < out.length) {
    const box = readMp4Box(out, pos, out.length);
    if (!box) return null;
    if (box.type === 'moof') return null;
    if (box.type === 'ftyp') sawFtyp = true;
    else if (box.type === 'moov') sawMoov = true;
    else if (box.type === 'mdat') {
      if (mdatRanges.length >= MAX_MP4_MDAT_BOXES) return null;
      const start = box.start + box.headerSize;
      mdatRanges.push({ start, end: box.end });
      totalMdatBytes += box.end - start;
    }
    pos = box.end;
  }

  if (!sawFtyp || !sawMoov || pos !== out.length) return null;
  if (!scrubMp4Container(out, 0, out.length, mdatRanges, { remaining: totalMdatBytes }, 0)) return null;
  return out;
}

export interface ByteRange {
  start: number;
  end: number;
}

export type ByteRangeParseResult = ByteRange | 'ignore' | 'invalid';

export function parseByteRange(header: string, totalLength: number): ByteRangeParseResult {
  const trimmed = header.trim();
  if (!/^bytes=/i.test(trimmed) || trimmed.includes(',')) return 'ignore';
  if (totalLength <= 0) return 'invalid';

  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) return 'ignore';
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return 'invalid';

  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    return { start: Math.max(0, totalLength - suffix), end: totalLength - 1 };
  }

  const start = Number(rawStart);
  const end = rawEnd ? Math.min(Number(rawEnd), totalLength - 1) : totalLength - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalLength || end < start) {
    return 'invalid';
  }
  return { start, end };
}
