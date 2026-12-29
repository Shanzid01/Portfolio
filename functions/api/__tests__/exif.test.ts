import { describe, expect, it } from 'vitest';
import {
  detectRasterMime,
  isAllowedMediaUrl,
  isJpegBytes,
  isMp4Bytes,
  parseByteRange,
  stripJpegMetadata,
  stripMp4Metadata,
  stripPngMetadata,
} from '../_exif';

function makeSegment(markerByte: number, payload: number[]): number[] {
  const len = payload.length + 2;
  return [0xff, markerByte, (len >> 8) & 0xff, len & 0xff, ...payload];
}

function asciiBytes(text: string): number[] {
  return Array.from(text, (ch) => ch.charCodeAt(0));
}

function u32be(v: number): number[] {
  return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}

function mp4Box(type: string, payload: number[]): number[] {
  return [...u32be(payload.length + 8), ...asciiBytes(type), ...payload];
}

function mp4Box64(type: string, payload: number[]): number[] {
  return [...u32be(1), ...asciiBytes(type), ...u32be(0), ...u32be(payload.length + 16), ...payload];
}

function pngChunk(type: string, data: number[]): number[] {
  return [...u32be(data.length), ...asciiBytes(type), ...data, 0x00, 0x00, 0x00, 0x00];
}

function makeExifPayloadWithOrientationAndGps(
  orientation: number,
  littleEndian: boolean,
  prefixDummyTag = false,
): number[] {
  const u16 = (v: number) => (littleEndian ? [v & 0xff, (v >> 8) & 0xff] : [(v >> 8) & 0xff, v & 0xff]);
  const u32 = (v: number) =>
    littleEndian
      ? [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff]
      : [(v >> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];

  const byteOrder = littleEndian ? [0x49, 0x49] : [0x4d, 0x4d];
  const orientationValue = littleEndian ? [orientation, 0, 0, 0] : [0, orientation, 0, 0];
  const entries = [
    ...(prefixDummyTag ? [...u16(0x010f), ...u16(2), ...u32(4), ...asciiBytes('Cam\0')] : []),
    ...u16(0x0112), ...u16(3), ...u32(1), ...orientationValue,
    ...u16(0x8825), ...u16(4), ...u32(1), ...u32(64),
  ];
  const count = prefixDummyTag ? 3 : 2;

  return [
    ...asciiBytes('Exif\0\0'),
    ...byteOrder,
    ...u16(0x002a),
    ...u32(8),
    ...u16(count),
    ...entries,
    ...u32(0),
    ...asciiBytes('GPS_SECRET_43.65N_79.38W'),
  ];
}

function parseJpegSegments(bytes: Uint8Array): Array<{ marker: number; payload: Uint8Array }> {
  const out: Array<{ marker: number; payload: Uint8Array }> = [];
  let pos = 2;
  while (pos < bytes.length) {
    if (bytes[pos] !== 0xff) throw new Error(`Expected 0xFF at ${pos}`);
    while (bytes[pos] === 0xff) pos++;
    const marker = bytes[pos++]!;
    if (marker === 0xd9) {
      out.push({ marker, payload: new Uint8Array(0) });
      break;
    }
    const len = (bytes[pos]! << 8) | bytes[pos + 1]!;
    if (marker === 0xda) {
      out.push({ marker, payload: bytes.subarray(pos + 2, bytes.length - 2) });
      pos = bytes.length - 2;
      continue;
    }
    out.push({ marker, payload: bytes.subarray(pos + 2, pos + len) });
    pos += len;
  }
  return out;
}

function readOrientationFromApp1(payload: Uint8Array): { entryCount: number; orientation: number } {
  const header = new TextDecoder('latin1').decode(payload.subarray(0, 6));
  expect(header).toBe('Exif\0\0');
  const be = payload[6] === 0x4d && payload[7] === 0x4d;
  const le = payload[6] === 0x49 && payload[7] === 0x49;
  expect(be || le).toBe(true);
  const u16 = (o: number) => (le ? payload[o]! | (payload[o + 1]! << 8) : (payload[o]! << 8) | payload[o + 1]!);
  const u32 = (o: number) =>
    le
      ? (payload[o]! | (payload[o + 1]! << 8) | (payload[o + 2]! << 16) | (payload[o + 3]! << 24)) >>> 0
      : ((payload[o]! << 24) | (payload[o + 1]! << 16) | (payload[o + 2]! << 8) | payload[o + 3]!) >>> 0;
  expect(u16(8)).toBe(0x002a);
  const ifd = 6 + u32(10);
  const entryCount = u16(ifd);
  expect(u16(ifd + 2)).toBe(0x0112);
  expect(u16(ifd + 4)).toBe(3);
  expect(u32(ifd + 6)).toBe(1);
  return { entryCount, orientation: u16(ifd + 10) };
}

function walkMp4TopBoxes(bytes: Uint8Array): Array<{ type: string; start: number; headerSize: number; end: number }> {
  const boxes: Array<{ type: string; start: number; headerSize: number; end: number }> = [];
  let pos = 0;
  while (pos < bytes.length) {
    let size = ((bytes[pos]! << 24) | (bytes[pos + 1]! << 16) | (bytes[pos + 2]! << 8) | bytes[pos + 3]!) >>> 0;
    const type = new TextDecoder('latin1').decode(bytes.subarray(pos + 4, pos + 8));
    let headerSize = 8;
    if (size === 1) {
      size = ((bytes[pos + 12]! << 24) | (bytes[pos + 13]! << 16) | (bytes[pos + 14]! << 8) | bytes[pos + 15]!) >>> 0;
      headerSize = 16;
    }
    expect(size).toBeGreaterThanOrEqual(headerSize);
    expect(pos + size).toBeLessThanOrEqual(bytes.length);
    boxes.push({ type, start: pos, headerSize, end: pos + size });
    pos += size;
  }
  expect(pos).toBe(bytes.length);
  return boxes;
}

describe('stripJpegMetadata', () => {
  it('strips EXIF/GPS, JFXX APP0, IPTC, oversized Adobe APP14, COM, non-ICC APP2, and post-EOI trailers while keeping JFIF, ICC_PROFILE, valid Adobe APP14, and scan bytes', () => {
    const jfif = makeSegment(0xe0, [...asciiBytes('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
    const jfxx = makeSegment(0xe0, [...asciiBytes('JFXX\0'), 0x10, ...asciiBytes('THUMB_SECRET')]);
    const exifGps = makeSegment(0xe1, [...asciiBytes('Exif\0\0'), 0x49, 0x49, 0x2a, 0x00, ...asciiBytes('GPS_COORDS')]);
    const iccProfile = makeSegment(0xe2, [...asciiBytes('ICC_PROFILE\0'), 1, 1, 0xaa, 0xbb]);
    const shortApp2 = makeSegment(0xe2, [0x49, 0x43, 0x43]);
    const nonIccApp2 = makeSegment(0xe2, [...asciiBytes('MPF\0'), 0x01, 0x02, 0x03]);
    const iptc = makeSegment(0xed, [...asciiBytes('Photoshop 3.0\0'), 0x99]);
    const adobeApp14 = makeSegment(0xee, [...asciiBytes('Adobe'), 0x00, 0x64, 0x00, 0x00, 0x00, 0x00, 0x01]);
    const oversizedAdobeApp14 = makeSegment(0xee, [...asciiBytes('Adobe'), ...asciiBytes('EXTRA_METADATA_LEAK')]);
    const comment = makeSegment(0xfe, asciiBytes('Camera serial 12345'));
    const dqt = makeSegment(0xdb, [0x00, 0x10, 0x11, 0x12]);
    const scanAndEoi = [
      0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
      0xab, 0xff, 0x00, 0xcd, 0xff, 0xd0, 0xef,
      0xff, 0xd9,
    ];
    const trailingMpfSecondaryJpeg = [0xff, 0xd8, ...makeSegment(0xe1, asciiBytes('Exif\0\0SECONDARY_GPS')), 0xff, 0xd9];

    const input = new Uint8Array([
      0xff, 0xd8,
      ...jfif,
      ...jfxx,
      ...exifGps,
      ...iccProfile,
      ...shortApp2,
      ...nonIccApp2,
      ...iptc,
      ...adobeApp14,
      ...oversizedAdobeApp14,
      ...comment,
      ...dqt,
      ...scanAndEoi,
      ...trailingMpfSecondaryJpeg,
    ]);

    const stripped = stripJpegMetadata(input);
    expect(stripped).toEqual(
      new Uint8Array([0xff, 0xd8, ...jfif, ...iccProfile, ...adobeApp14, ...dqt, ...scanAndEoi]),
    );
    const latin1 = new TextDecoder('latin1').decode(stripped!);
    expect(latin1).not.toContain('THUMB_SECRET');
    expect(latin1).not.toContain('EXTRA_METADATA_LEAK');
    expect(latin1).not.toContain('GPS_COORDS');
  });

  it('re-emits a valid minimal Orientation-only APP1 before SOF0/DQT (including after XMP APP1), omits APP1 for Orientation=1 or invalid orientation', () => {
    const xmpApp1 = makeSegment(0xe1, asciiBytes('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>'));
    const dqt = makeSegment(0xdb, [0x00, 0x10]);
    const sof0 = makeSegment(0xc0, [8, 0, 16, 0, 16, 1, 1, 0x11, 0]);
    const scanAndEoi = [0xff, 0xda, 0x00, 0x04, 0x01, 0x02, 0x55, 0xff, 0xd9];

    const rotatedLe = new Uint8Array([
      0xff, 0xd8,
      ...xmpApp1,
      ...makeSegment(0xe1, makeExifPayloadWithOrientationAndGps(6, true, true)),
      ...dqt,
      ...sof0,
      ...scanAndEoi,
    ]);
    const strippedLe = stripJpegMetadata(rotatedLe)!;
    expect(new TextDecoder('latin1').decode(strippedLe)).not.toContain('GPS_SECRET');
    expect(new TextDecoder('latin1').decode(strippedLe)).not.toContain('xmpmeta');
    const segsLe = parseJpegSegments(strippedLe);
    expect(segsLe.map((s) => s.marker)).toEqual([0xe1, 0xdb, 0xc0, 0xda, 0xd9]);
    expect(readOrientationFromApp1(segsLe[0]!.payload)).toEqual({ entryCount: 1, orientation: 6 });

    const rotatedBe = new Uint8Array([
      0xff, 0xd8,
      ...makeSegment(0xe1, makeExifPayloadWithOrientationAndGps(8, false)),
      ...sof0,
      ...scanAndEoi,
    ]);
    const segsBe = parseJpegSegments(stripJpegMetadata(rotatedBe)!);
    expect(segsBe.map((s) => s.marker)).toEqual([0xe1, 0xc0, 0xda, 0xd9]);
    expect(readOrientationFromApp1(segsBe[0]!.payload)).toEqual({ entryCount: 1, orientation: 8 });

    const upright = new Uint8Array([
      0xff, 0xd8,
      ...makeSegment(0xe1, makeExifPayloadWithOrientationAndGps(1, true)),
      ...scanAndEoi,
    ]);
    expect(stripJpegMetadata(upright)).toEqual(new Uint8Array([0xff, 0xd8, ...scanAndEoi]));

    const invalidOrient = new Uint8Array([
      0xff, 0xd8,
      ...makeSegment(0xe1, makeExifPayloadWithOrientationAndGps(9, true)),
      ...scanAndEoi,
    ]);
    expect(stripJpegMetadata(invalidOrient)).toEqual(new Uint8Array([0xff, 0xd8, ...scanAndEoi]));
  });

  it('preserves progressive multi-scan JPEGs and 0xFF fill bytes before markers', () => {
    const scan1 = [0xff, 0xda, 0x00, 0x04, 0x01, 0x01, 0xaa, 0xbb];
    const dht = makeSegment(0xc4, [0x00, 0x01, 0x02]);
    const scan2 = [0xff, 0xda, 0x00, 0x04, 0x01, 0x02, 0xcc, 0xdd, 0xff, 0xd9];
    const input = new Uint8Array([
      0xff, 0xd8,
      0xff, 0xff, ...makeSegment(0xe1, asciiBytes('Exif\0\0SECRET')),
      ...scan1,
      ...dht,
      ...scan2,
    ]);

    expect(stripJpegMetadata(input)).toEqual(new Uint8Array([0xff, 0xd8, ...scan1, ...dht, ...scan2]));
  });

  it('returns non-JPEG formats untouched and fails closed (null) on corrupt, truncated, or missing-EOI JPEGs', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(isJpegBytes(png)).toBe(false);
    expect(stripJpegMetadata(png)).toBe(png);

    expect(stripJpegMetadata(new Uint8Array([0xff, 0xd8, 0x00, 0x01, 0x02, 0x03]))).toBeNull();
    expect(stripJpegMetadata(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00]))).toBeNull();
    expect(stripJpegMetadata(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x00]))).toBeNull();
    expect(
      stripJpegMetadata(new Uint8Array([0xff, 0xd8, ...makeSegment(0xe1, asciiBytes('Exif\0\0GPS')), 0xff, 0xdb, 0x00, 0x50, 1])),
    ).toBeNull();
    expect(stripJpegMetadata(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x04, 0x01, 0x02, 0xaa]))).toBeNull();
  });
});

describe('stripPngMetadata', () => {
  const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

  it('strips eXIf, tEXt, iTXt, and trailing bytes while keeping IHDR, sRGB, IDAT, and IEND', () => {
    const ihdr = pngChunk('IHDR', new Array(13).fill(1));
    const srgb = pngChunk('sRGB', [0]);
    const exif = pngChunk('eXIf', asciiBytes('MM\0*GPS_LAT_43.65'));
    const text = pngChunk('tEXt', asciiBytes('Author\0SecretName'));
    const itxt = pngChunk('iTXt', asciiBytes('XML:com.adobe.xmp\0SECRET_XMP'));
    const idat = pngChunk('IDAT', [0x78, 0x9c, 0x63, 0x00]);
    const iend = pngChunk('IEND', []);

    const input = new Uint8Array([...PNG_SIG, ...ihdr, ...srgb, ...exif, ...text, ...itxt, ...idat, ...iend, 1, 2, 3]);
    const stripped = stripPngMetadata(input);
    expect(stripped).toEqual(new Uint8Array([...PNG_SIG, ...ihdr, ...srgb, ...idat, ...iend]));
  });

  it('fails closed (null) on non-PNG, missing IHDR/IEND, or truncated chunks', () => {
    expect(stripPngMetadata(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
    expect(stripPngMetadata(new Uint8Array([...PNG_SIG, ...pngChunk('IDAT', [1])]))).toBeNull();
    expect(stripPngMetadata(new Uint8Array([...PNG_SIG, ...pngChunk('IHDR', new Array(13).fill(1))]))).toBeNull();
    expect(stripPngMetadata(new Uint8Array([...PNG_SIG, ...u32be(99), ...asciiBytes('IHDR'), 1, 2]))).toBeNull();
  });
});

describe('isAllowedMediaUrl', () => {
  it('allows only default-port credential-free HTTPS URLs on subdomains of Apple iCloud CDN hosts', () => {
    expect(isAllowedMediaUrl('https://cvws.icloud-content.com/B/abc123/photo.jpg')).toBe(true);
    expect(isAllowedMediaUrl('https://p01-content.apple-cloudkit.com/asset/xyz')).toBe(true);
    expect(isAllowedMediaUrl('https://edge.cdn-apple.com/media/1.jpg')).toBe(true);
  });

  it('rejects HTTP, non-default ports, userinfo, bare leading-dot/apex hosts, and SSRF spoofing', () => {
    expect(isAllowedMediaUrl('http://cvws.icloud-content.com/photo.jpg')).toBe(false);
    expect(isAllowedMediaUrl('https://cvws.icloud-content.com:8443/photo.jpg')).toBe(false);
    expect(isAllowedMediaUrl('https://user:pass@cvws.icloud-content.com/photo.jpg')).toBe(false);
    expect(isAllowedMediaUrl('https://.icloud-content.com/photo.jpg')).toBe(false);
    expect(isAllowedMediaUrl('https://icloud-content.com/photo.jpg')).toBe(false);
    expect(isAllowedMediaUrl('https://cvws.icloud-content.com.evil.example/photo.jpg')).toBe(false);
    expect(isAllowedMediaUrl('https://169.254.169.254/latest/meta-data/')).toBe(false);
    expect(isAllowedMediaUrl('javascript:alert(1)')).toBe(false);
  });
});

describe('detectRasterMime & isMp4Bytes', () => {
  it('sniffs JPEG, PNG, WebP, AVIF, and MP4 strictly from magic bytes without cross-matching AVIF as MP4', () => {
    expect(detectRasterMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(detectRasterMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
    expect(detectRasterMime(new Uint8Array([...asciiBytes('RIFF'), 0, 0, 0, 0, ...asciiBytes('WEBP')]))).toBe('image/webp');
    expect(detectRasterMime(new Uint8Array([0, 0, 0, 0x1c, ...asciiBytes('ftypavif')]))).toBe('image/avif');
    expect(detectRasterMime(new Uint8Array(asciiBytes('<svg onload="alert(1)"/>')))).toBeNull();

    expect(isMp4Bytes(new Uint8Array([0, 0, 0, 0x1c, ...asciiBytes('ftypmp42')]))).toBe(true);
    expect(isMp4Bytes(new Uint8Array([0, 0, 0, 0x1c, ...asciiBytes('ftypqt  ')]))).toBe(true);
    expect(isMp4Bytes(new Uint8Array([0, 0, 0, 0x1c, ...asciiBytes('ftypavif')]))).toBe(false);
  });
});

function makeVariableTrackBox(
  handler: string,
  chunkOffsets: number[],
  sampleSizes: number[],
  stscRuns: Array<[number, number]>,
  options: { useCo64?: boolean; nestedBoxes?: number[] } = {},
): number[] {
  const hdlr = mp4Box('hdlr', [0, 0, 0, 0, 0, 0, 0, 0, ...asciiBytes(handler), 0, 0, 0, 0]);
  const stsz = mp4Box('stsz', [0, 0, 0, 0, ...u32be(0), ...u32be(sampleSizes.length), ...sampleSizes.flatMap(u32be)]);
  const stsc = mp4Box('stsc', [
    0, 0, 0, 0,
    ...u32be(stscRuns.length),
    ...stscRuns.flatMap(([first, per]) => [...u32be(first), ...u32be(per), ...u32be(1)]),
  ]);
  const chunkBox = options.useCo64
    ? mp4Box('co64', [0, 0, 0, 0, ...u32be(chunkOffsets.length), ...chunkOffsets.flatMap((o) => [...u32be(0), ...u32be(o)])])
    : mp4Box('stco', [0, 0, 0, 0, ...u32be(chunkOffsets.length), ...chunkOffsets.flatMap(u32be)]);
  const stbl = mp4Box('stbl', [...stsz, ...stsc, ...chunkBox]);
  const minf = mp4Box('minf', stbl);
  const mdia = mp4Box('mdia', [...hdlr, ...minf]);
  return mp4Box('trak', [...mdia, ...(options.nestedBoxes ?? [])]);
}

describe('stripMp4Metadata', () => {
  it('rewrites udta/meta/uuid/meco, audio (soun), and metadata tracks + interleaved variable/co64 mdat samples into zeroed free boxes while keeping vide intact', () => {
    const ftyp = mp4Box('ftyp', [...asciiBytes('qt  '), 0, 0, 0, 0, ...asciiBytes('qt  ')]);
    const mvhd = mp4Box('mvhd', new Array(24).fill(0));
    const udta = mp4Box('udta', asciiBytes('©xyz+43.6700-079.3538/'));
    const topMeta = mp4Box64('meta', asciiBytes('APPLE_DEVICE_SERIAL'));
    const topUuid = mp4Box('uuid', asciiBytes('CUSTOM_UUID_SECRET'));
    const nestedMeco = mp4Box('meco', asciiBytes('NESTED_MECO_SECRET'));

    const vidSample = asciiBytes('H264_KEEP_FRAME!');
    const audSample = asciiBytes('AAC_STRIP_AUDIO!');
    const meta1 = asciiBytes('GPS_1!');
    const meta2 = asciiBytes('GPS_TWO!!');
    const meta3 = asciiBytes('GPS_3!');

    const buildInput = (mdatBase: number) => {
      const oVid = mdatBase;
      const oMeta1 = oVid + vidSample.length;
      const oMeta2 = oMeta1 + meta1.length;
      const oAud = oMeta2 + meta2.length;
      const oMeta3 = oAud + audSample.length;

      const videTrak = makeVariableTrackBox('vide', [oVid], [vidSample.length], [[1, 1]], { nestedBoxes: nestedMeco });
      const sounTrak = makeVariableTrackBox('soun', [oAud], [audSample.length], [[1, 1]]);
      const metaTrak = makeVariableTrackBox(
        'meta',
        [oMeta1, oMeta3],
        [meta1.length, meta2.length, meta3.length],
        [[1, 2], [2, 1]],
        { useCo64: true },
      );
      const moov = mp4Box('moov', [...mvhd, ...videTrak, ...sounTrak, ...metaTrak, ...udta]);
      const mdat = mp4Box('mdat', [...vidSample, ...meta1, ...meta2, ...audSample, ...meta3]);
      return { moov, full: new Uint8Array([...ftyp, ...moov, ...topMeta, ...topUuid, ...mdat]) };
    };

    const probe = buildInput(0);
    const mdatPayloadOffset = ftyp.length + probe.moov.length + topMeta.length + topUuid.length + 8;
    const { full: input } = buildInput(mdatPayloadOffset);

    const stripped = stripMp4Metadata(input)!;
    expect(stripped).not.toBeNull();
    expect(stripped.byteLength).toBe(input.byteLength);

    const topBoxes = walkMp4TopBoxes(stripped);
    expect(topBoxes.map((b) => b.type)).toEqual(['ftyp', 'moov', 'free', 'free', 'mdat']);
    expect(stripped.subarray(topBoxes[2]!.start + topBoxes[2]!.headerSize, topBoxes[2]!.end).every((b) => b === 0)).toBe(true);
    expect(stripped.subarray(topBoxes[3]!.start + topBoxes[3]!.headerSize, topBoxes[3]!.end).every((b) => b === 0)).toBe(true);

    const oMeta1 = mdatPayloadOffset + vidSample.length;
    const oMeta2 = oMeta1 + meta1.length;
    const oAud = oMeta2 + meta2.length;
    const oMeta3 = oAud + audSample.length;
    expect(stripped.subarray(oMeta1, oMeta1 + meta1.length + meta2.length).every((b) => b === 0)).toBe(true);
    expect(stripped.subarray(oAud, oAud + audSample.length).every((b) => b === 0)).toBe(true);
    expect(stripped.subarray(oMeta3, oMeta3 + meta3.length).every((b) => b === 0)).toBe(true);

    const decoded = new TextDecoder('latin1').decode(stripped);
    expect(decoded).toContain('H264_KEEP_FRAME!');
    for (const secret of ['AAC_STRIP_AUDIO!', 'soun', '43.6700', 'APPLE_DEVICE_SERIAL', 'CUSTOM_UUID_SECRET', 'NESTED_MECO_SECRET', 'GPS_1!', 'GPS_TWO!!', 'GPS_3!']) {
      expect(decoded).not.toContain(secret);
    }

    const buildUniformMeta = (mdatBase: number) => {
      const hdlr = mp4Box('hdlr', [0, 0, 0, 0, 0, 0, 0, 0, ...asciiBytes('meta'), 0, 0, 0, 0]);
      const stsz = mp4Box('stsz', [0, 0, 0, 0, ...u32be(4), ...u32be(2)]);
      const stco = mp4Box('stco', [0, 0, 0, 0, ...u32be(1), ...u32be(mdatBase)]);
      const stsc = mp4Box('stsc', [0, 0, 0, 0, ...u32be(1), ...u32be(1), ...u32be(2), ...u32be(1)]);
      const metaTrak = mp4Box('trak', mp4Box('mdia', [...hdlr, ...mp4Box('minf', mp4Box('stbl', [...stsz, ...stco, ...stsc]))]));
      const moov = mp4Box('moov', [...mvhd, ...metaTrak]);
      const mdat = mp4Box('mdat', [...asciiBytes('UNIFDATA'), ...vidSample]);
      return { moov, full: new Uint8Array([...ftyp, ...moov, ...mdat]) };
    };
    const uOffset = ftyp.length + buildUniformMeta(0).moov.length + 8;
    const uStripped = stripMp4Metadata(buildUniformMeta(uOffset).full)!;
    expect(uStripped).not.toBeNull();
    expect(uStripped.subarray(uOffset, uOffset + 8).every((b) => b === 0)).toBe(true);
    expect(new TextDecoder('latin1').decode(uStripped)).toContain('H264_KEEP_FRAME!');
  });

  it('fails closed (null) on invalid containers, fragmented moof/mvex, PCM uniform soun, bad/missing stsc, out-of-mdat samples, and incomplete chunks', () => {
    const ftyp = mp4Box('ftyp', asciiBytes('mp42isom'));
    expect(stripMp4Metadata(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
    expect(stripMp4Metadata(new Uint8Array(ftyp))).toBeNull();
    expect(stripMp4Metadata(new Uint8Array([...ftyp, 0, 0, 0, 99, ...asciiBytes('moov'), 1, 2]))).toBeNull();
    expect(stripMp4Metadata(new Uint8Array([...ftyp, 0, 0, 0, 4, ...asciiBytes('moov')]))).toBeNull();

    const corruptTrak = mp4Box('trak', [0, 0, 0, 99, ...asciiBytes('mdia'), 1, 2]);
    expect(stripMp4Metadata(new Uint8Array([...ftyp, ...mp4Box('moov', corruptTrak)]))).toBeNull();

    const stz2Hdlr = mp4Box('hdlr', [0, 0, 0, 0, 0, 0, 0, 0, ...asciiBytes('meta'), 0, 0, 0, 0]);
    const stz2Trak = mp4Box('trak', mp4Box('mdia', [...stz2Hdlr, ...mp4Box('minf', mp4Box('stbl', mp4Box('stz2', [0, 0, 0, 0, 0, 0, 0, 8, ...u32be(1), 4])))]));
    expect(stripMp4Metadata(new Uint8Array([...ftyp, ...mp4Box('moov', stz2Trak)]))).toBeNull();

    const dosStsz = mp4Box('stsz', [0, 0, 0, 0, ...u32be(0), ...u32be(50_000_000)]);
    const dosStco = mp4Box('stco', [0, 0, 0, 0, ...u32be(1), ...u32be(0)]);
    const dosTrak = mp4Box('trak', mp4Box('mdia', [...stz2Hdlr, ...mp4Box('minf', mp4Box('stbl', [...dosStsz, ...dosStco]))]));
    expect(stripMp4Metadata(new Uint8Array([...ftyp, ...mp4Box('moov', dosTrak)]))).toBeNull();

    const mdat = mp4Box('mdat', asciiBytes('0123456789abcdef'));
    const moof = mp4Box('moof', new Array(16).fill(0));
    expect(stripMp4Metadata(new Uint8Array([...ftyp, ...mp4Box('moov', mp4Box('mvhd', new Array(24).fill(0))), ...moof, ...mdat]))).toBeNull();
    expect(stripMp4Metadata(new Uint8Array([...ftyp, ...mp4Box('moov', [...mp4Box('mvhd', new Array(24).fill(0)), ...mp4Box('mvex', new Array(16).fill(0))]), ...mdat]))).toBeNull();

    const outOfMdatTrak = makeVariableTrackBox('soun', [4], [8], [[1, 1]]);
    expect(stripMp4Metadata(new Uint8Array([...ftyp, ...mp4Box('moov', outOfMdatTrak), ...mdat]))).toBeNull();

    const probeIncomplete = makeVariableTrackBox('soun', [0], [4, 4], [[1, 1]]);
    const mdatStart = ftyp.length + mp4Box('moov', probeIncomplete).length + 8;
    const incompleteTrak = makeVariableTrackBox('soun', [mdatStart], [4, 4], [[1, 1]]);
    expect(stripMp4Metadata(new Uint8Array([...ftyp, ...mp4Box('moov', incompleteTrak), ...mdat]))).toBeNull();

    const sounHdlr = mp4Box('hdlr', [0, 0, 0, 0, 0, 0, 0, 0, ...asciiBytes('soun'), 0, 0, 0, 0]);
    const pcmStsz = mp4Box('stsz', [0, 0, 0, 0, ...u32be(1), ...u32be(4)]);
    const pcmStco = mp4Box('stco', [0, 0, 0, 0, ...u32be(1), ...u32be(mdatStart)]);
    const pcmStsc = mp4Box('stsc', [0, 0, 0, 0, ...u32be(1), ...u32be(1), ...u32be(4), ...u32be(1)]);
    const pcmTrak = mp4Box('trak', mp4Box('mdia', [...sounHdlr, ...mp4Box('minf', mp4Box('stbl', [...pcmStsz, ...pcmStco, ...pcmStsc]))]));
    expect(stripMp4Metadata(new Uint8Array([...ftyp, ...mp4Box('moov', pcmTrak), ...mdat]))).toBeNull();

    const missingStscStsz = mp4Box('stsz', [0, 0, 0, 0, ...u32be(0), ...u32be(1), ...u32be(4)]);
    const buildMissingStsc = (off: number) =>
      mp4Box('trak', mp4Box('mdia', [...sounHdlr, ...mp4Box('minf', mp4Box('stbl', [...missingStscStsz, ...mp4Box('stco', [0, 0, 0, 0, ...u32be(1), ...u32be(off)])]))]));
    const missingOff = ftyp.length + mp4Box('moov', buildMissingStsc(0)).length + 8;
    expect(stripMp4Metadata(new Uint8Array([...ftyp, ...mp4Box('moov', buildMissingStsc(missingOff)), ...mdat]))).toBeNull();

    for (const badRuns of [[], [[2, 1]], [[1, 0], [2, 2]], [[1, 1], [1, 1]]] as Array<Array<[number, number]>>) {
      const probe = makeVariableTrackBox('soun', [0, 0], [4, 4], badRuns);
      const off = ftyp.length + mp4Box('moov', probe).length + 8;
      const badTrak = makeVariableTrackBox('soun', [off, off + 4], [4, 4], badRuns);
      expect(stripMp4Metadata(new Uint8Array([...ftyp, ...mp4Box('moov', badTrak), ...mdat]))).toBeNull();
    }

    const overflowStsz = mp4Box('stsz', [0, 0, 0, 0, ...u32be(0x7fffffff), ...u32be(4)]);
    const overflowTrak = mp4Box('trak', mp4Box('mdia', [...stz2Hdlr, ...mp4Box('minf', mp4Box('stbl', [...overflowStsz, ...pcmStco, ...pcmStsc]))]));
    expect(stripMp4Metadata(new Uint8Array([...ftyp, ...mp4Box('moov', overflowTrak), ...mdat]))).toBeNull();

    const overlapRuns: Array<[number, number]> = [[1, 1]];
    const probeOverlap = makeVariableTrackBox('soun', [0, 0, 0], [12, 12, 12], overlapRuns);
    const overlapOff = ftyp.length + mp4Box('moov', probeOverlap).length + 8;
    const overlapTrak = makeVariableTrackBox('soun', [overlapOff, overlapOff, overlapOff], [12, 12, 12], overlapRuns);
    expect(stripMp4Metadata(new Uint8Array([...ftyp, ...mp4Box('moov', overlapTrak), ...mdat]))).toBeNull();
  });
});

describe('hardened JPEG APP0 JFIF thumbnail & PNG IEND checks', () => {
  it('strips embedded RGB thumbnail from APP0 JFIF and drops reserved 0xF0 markers while rejecting non-empty PNG IEND', () => {
    const jfifWithThumb = [
      ...asciiBytes('JFIF\0'),
      1, 2, 0, 0, 1, 0, 1,
      2, 2,
      ...asciiBytes('SECRET_THUMB'),
    ];
    const len = jfifWithThumb.length + 2;
    const jpeg = new Uint8Array([
      0xff, 0xd8,
      0xff, 0xe0, (len >> 8) & 0xff, len & 0xff, ...jfifWithThumb,
      0xff, 0xf2, 0x00, 0x06, ...asciiBytes('HIDE'),
      0xff, 0xda, 0x00, 0x04, 0x01, 0x02, 0xaa, 0xbb,
      0xff, 0xd9,
    ]);
    const clean = stripJpegMetadata(jpeg)!;
    expect(clean).not.toBeNull();
    const text = new TextDecoder('latin1').decode(clean);
    expect(text).toContain('JFIF');
    expect(text).not.toContain('SECRET_THUMB');
    expect(text).not.toContain('HIDE');
    expect(clean[18]).toBe(0);
    expect(clean[19]).toBe(0);

    const badPng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ...u32be(13), ...asciiBytes('IHDR'), ...new Array(13).fill(1), 0, 0, 0, 0,
      ...u32be(4), ...asciiBytes('IEND'), ...asciiBytes('LEAK'), 0, 0, 0, 0,
    ]);
    expect(stripPngMetadata(badPng)).toBeNull();
  });
});

describe('parseByteRange', () => {
  it('parses closed, open-ended, suffix, and clamped ranges, ignores unknown/malformed/multi-ranges, and flags unsatisfiable ranges as invalid', () => {
    expect(parseByteRange('bytes=0-1', 100)).toEqual({ start: 0, end: 1 });
    expect(parseByteRange('bytes=50-', 100)).toEqual({ start: 50, end: 99 });
    expect(parseByteRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
    expect(parseByteRange('bytes=0-9999', 100)).toEqual({ start: 0, end: 99 });

    expect(parseByteRange('bytes=0-1,2-3', 100)).toBe('ignore');
    expect(parseByteRange('items=0-1', 100)).toBe('ignore');
    expect(parseByteRange('bytes=abc', 100)).toBe('ignore');

    expect(parseByteRange('bytes=100-120', 100)).toBe('invalid');
    expect(parseByteRange('bytes=50-20', 100)).toBe('invalid');
    expect(parseByteRange('bytes=-', 100)).toBe('invalid');
  });
});
