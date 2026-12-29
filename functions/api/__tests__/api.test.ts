import { afterEach, describe, expect, it, vi } from 'vitest';
import { signMediaPath, verifyMediaSignature } from '../_auth';
import { parseICloudAlbumSource } from '../_icloud';
import { onRequest as apiMiddleware } from '../_middleware';
import { onRequestGet as latelyGet } from '../lately';
import { onRequestGet as mediaGet } from '../media/[id]';

type FetchMock = ReturnType<typeof vi.fn>;

const SAME_ORIGIN_HEADERS: HeadersInit = {
  'Sec-Fetch-Site': 'same-origin',
  'Sec-Fetch-Mode': 'cors',
  Referer: 'https://shanzid.com/',
};

function makeContext(
  params: Record<string, string>,
  env: { ICLOUD_ALBUM_TOKEN?: string },
  url = 'https://shanzid.com/api/lately',
  headers: HeadersInit = SAME_ORIGIN_HEADERS,
) {
  return {
    params,
    env,
    request: new Request(url, { headers }),
  } as unknown as Parameters<typeof mediaGet>[0];
}

function makeFakeEdgeCache(injectEdgeHeaders = false): Cache {
  const store = new Map<string, { body: Uint8Array; status: number; headers: Array<[string, string]> }>();
  return {
    match: async (req: RequestInfo | URL) => {
      const key = typeof req === 'string' ? req : req instanceof URL ? req.toString() : req.url;
      const found = store.get(key);
      if (!found) return undefined;
      const headers = new Headers(found.headers);
      if (injectEdgeHeaders) {
        headers.set('Age', '7200');
        headers.set('CF-Cache-Status', 'HIT');
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(found.body.slice());
          controller.close();
        },
      });
      return new Response(stream, { status: found.status, headers });
    },
    put: async (req: RequestInfo | URL, res: Response) => {
      const key = typeof req === 'string' ? req : req instanceof URL ? req.toString() : req.url;
      const body = new Uint8Array(await res.arrayBuffer());
      store.set(key, { body, status: res.status, headers: Array.from(res.headers.entries()) });
    },
  } as unknown as Cache;
}

function ascii(text: string): number[] {
  return Array.from(text, (c) => c.charCodeAt(0));
}

function u32be(v: number): number[] {
  return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}

function mp4Box(type: string, payload: number[]): number[] {
  return [...u32be(payload.length + 8), ...ascii(type), ...payload];
}

function makeJpegWithExif(secretText: string): Uint8Array {
  const payload = ascii(`Exif\0\0${secretText}`);
  const len = payload.length + 2;
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe1, (len >> 8) & 0xff, len & 0xff, ...payload,
    0xff, 0xda, 0x00, 0x04, 0x01, 0x02, 0xaa, 0xbb,
    0xff, 0xd9,
  ]);
}

function makePngWithExif(secretText: string): Uint8Array {
  const chunk = (type: string, data: number[]) => [...u32be(data.length), ...ascii(type), ...data, 0, 0, 0, 0];
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...chunk('IHDR', new Array(13).fill(1)),
    ...chunk('eXIf', ascii(secretText)),
    ...chunk('IDAT', [0x78, 0x9c, 0x63, 0x00]),
    ...chunk('IEND', []),
  ]);
}

function makeMp4WithGps(secretLocation: string): Uint8Array {
  const ftyp = mp4Box('ftyp', [...ascii('mp42'), 0, 0, 0, 0, ...ascii('isom')]);
  const mvhd = mp4Box('mvhd', new Array(24).fill(0));
  const udta = mp4Box('udta', ascii(secretLocation));
  const moov = mp4Box('moov', [...mvhd, ...udta]);
  const mdat = mp4Box('mdat', ascii('VIDEO_STREAM_DATA_0123456789'));
  return new Uint8Array([...ftyp, ...moov, ...mdat]);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('GET /api/lately', () => {
  it('blocks direct, cross-site, navigate, and spoofed-Referer requests with 403 while allowing Origin/Referer same-origin fallbacks', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const rejectedHeaders: HeadersInit[] = [
      {},
      { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors' },
      { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'navigate' },
      { 'Sec-Fetch-Site': 'same-origin', Referer: 'https://evil.example/' },
      { Origin: 'https://shanzid.com.evil.example' },
      { Referer: 'https://shanzid.com.evil.example/page' },
    ];
    for (const headers of rejectedHeaders) {
      const res = await latelyGet(makeContext({}, { ICLOUD_ALBUM_TOKEN: 'tok' }, 'https://shanzid.com/api/lately', headers));
      expect(res.status).toBe(403);
    }

    const originFallback = await latelyGet(makeContext({}, {}, 'https://shanzid.com/api/lately', { Origin: 'https://shanzid.com' }));
    expect(originFallback.status).toBe(200);

    const refererFallback = await latelyGet(
      makeContext({}, {}, 'https://shanzid.com/api/lately', { Referer: 'https://shanzid.com/' }),
    );
    expect(refererFallback.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects non-icloud.com HTTP 330 X-Apple-MMe-Host redirects before leaking the album token', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const evilHost of ['evil.example', 'p01-sharedstreams.icloud.com.evil.example', '']) {
      const fetchSpy = vi.fn(async () =>
        new Response(null, { status: 330, headers: evilHost ? { 'X-Apple-MMe-Host': evilHost } : {} }),
      );
      vi.stubGlobal('fetch', fetchSpy);

      const res = await latelyGet(makeContext({}, { ICLOUD_ALBUM_TOKEN: 'SecretToken' }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ source: 'fallback', items: [] });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    }
  });

  it('bounds HTTP 330 redirect loops and falls back cleanly', async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(null, { status: 330, headers: { 'X-Apple-MMe-Host': 'p99-sharedstreams.icloud.com' } }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await latelyGet(makeContext({}, { ICLOUD_ALBUM_TOKEN: 'LoopToken' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ source: 'fallback', items: [] });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('resolves photos and videos, shares cached manifest with /api/media, strips Age on warm feed hits, and busts cache on token rotation', async () => {
    vi.stubGlobal('caches', { default: makeFakeEdgeCache(true) });
    const jpegBytes = makeJpegWithExif('GPS_HIDDEN');
    let webstreamCalls = 0;

    const fetchSpy: FetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('https://p01-sharedstreams.icloud.com/')) {
        return new Response(null, { status: 330, headers: { 'X-Apple-MMe-Host': 'p42-sharedstreams.icloud.com' } });
      }
      if (url.endsWith('/webstream')) {
        webstreamCalls++;
        return Response.json({
          photos: [
            {
              photoGuid: 'PHOTO_LANDSCAPE_01',
              dateCreated: '2026-10-02T01:30:00Z',
              caption: 'Evening walk',
              derivatives: {
                '1024': { checksum: 'chk_mid', width: 1024, height: 768 },
                '2048': { checksum: 'chk_full', width: 2048, height: 1536 },
              },
            },
            {
              photoGuid: 'VIDEO_ASSET_02',
              mediaAssetType: 'video',
              dateCreated: '2026-10-03T12:00:00Z',
              derivatives: {
                PosterFrame: { checksum: 'chk_poster', width: 1080, height: 1920 },
                '360p': { checksum: 'chk_vid360', width: 360, height: 640 },
                '720p': { checksum: 'chk_vid720', width: 720, height: 1280 },
              },
            },
          ],
        });
      }
      if (url.endsWith('/webasseturls')) {
        return Response.json({
          items: {
            chk_full: { url_location: 'cvws.icloud-content.com', url_path: '/B/full.jpg' },
            chk_mid: { url_location: 'cvws.icloud-content.com', url_path: '/B/mid.jpg' },
            chk_poster: { url_location: 'cvws.icloud-content.com', url_path: '/B/poster.jpg' },
            chk_vid720: { url_location: 'cvws.icloud-content.com', url_path: '/B/clip720.mp4' },
          },
        });
      }
      if (url === 'https://cvws.icloud-content.com/B/full.jpg') {
        return new Response(jpegBytes, { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchSpy);

    const res1 = await latelyGet(makeContext({}, { ICLOUD_ALBUM_TOKEN: 'TokenA' }));
    const body1 = (await res1.json()) as { source: string; items: Array<Record<string, string | number>> };
    expect(body1.source).toBe('icloud');
    expect(body1.items).toHaveLength(2);
    expect(body1.items[1]).toMatchObject({ id: 'PHOTO_LANDSCAPE_01', w: 2048, h: 1536, date: 'Oct 1, 2026', isoDate: '2026-10-01' });
    expect(webstreamCalls).toBe(1);

    const warmFeed = await latelyGet(makeContext({}, { ICLOUD_ALBUM_TOKEN: 'TokenA' }));
    expect(warmFeed.headers.get('Cache-Control')).toBe('private, max-age=30');
    expect(warmFeed.headers.get('Age')).toBeNull();
    expect(webstreamCalls).toBe(1);

    const mediaRes = await mediaGet(
      makeContext({ id: 'PHOTO_LANDSCAPE_01' }, { ICLOUD_ALBUM_TOKEN: 'TokenA' }, `https://shanzid.com${String(body1.items[1]!.src)}`, {}),
    );
    expect(mediaRes.status).toBe(200);
    expect(webstreamCalls).toBe(1);

    const rotatedFeed = await latelyGet(makeContext({}, { ICLOUD_ALBUM_TOKEN: 'TokenB' }));
    expect(rotatedFeed.status).toBe(200);
    expect(webstreamCalls).toBe(2);
  });

  it('serves stale cached manifest immediately after 60s, deduplicates background refreshes, updates emptied albums, skips SWR on /api/media, and quantizes signed URLs to 1-hour buckets', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const hourStart = Date.UTC(2026, 9, 5, 14, 0, 0);
    const hourEnd = Date.UTC(2026, 9, 5, 14, 59, 59);
    const nextHour = Date.UTC(2026, 9, 5, 15, 0, 0);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(hourStart);

    const urlAtStart = await signMediaPath('PHOTO_GUID_1234', 'image', 'BucketTok', hourStart);
    const urlAtEnd = await signMediaPath('PHOTO_GUID_1234', 'image', 'BucketTok', hourEnd);
    const urlNextHour = await signMediaPath('PHOTO_GUID_1234', 'image', 'BucketTok', nextHour);
    expect(urlAtStart).toBe(urlAtEnd);
    expect(urlNextHour).not.toBe(urlAtStart);
    const expAtEnd = Number(new URL(`https://shanzid.com${urlAtEnd}`).searchParams.get('exp'));
    expect(expAtEnd - Math.floor(hourEnd / 1000)).toBe(3601);
    expect(
      await verifyMediaSignature(new Request(`https://shanzid.com${urlAtEnd}`), 'PHOTO_GUID_1234', 'image', 'BucketTok', hourEnd),
    ).toBe(true);

    const cachedHeaders: Array<{ key: string; cc: string | null }> = [];
    const baseCache = makeFakeEdgeCache();
    const edgeCache: Cache = {
      ...baseCache,
      put: async (req: RequestInfo | URL, res: Response) => {
        const key = typeof req === 'string' ? req : req instanceof URL ? req.toString() : req.url;
        cachedHeaders.push({ key, cc: res.headers.get('Cache-Control') });
        return baseCache.put(req, res);
      },
    } as unknown as Cache;
    vi.stubGlobal('caches', { open: async () => edgeCache });

    const jpg = makeJpegWithExif('EXIF');
    let albumVersion = 1;
    let emptyAlbum = false;
    let failUpstream = false;
    let webstreamGate: Promise<void> | null = null;
    let webstreamCalls = 0;
    let failedAttempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith('/webstream')) {
          if (webstreamGate) await webstreamGate;
          if (failUpstream) {
            failedAttempts++;
            return new Response('upstream down', { status: 500 });
          }
          webstreamCalls++;
          return Response.json({
            photos: emptyAlbum
              ? []
              : [
                  {
                    photoGuid: `PHOTO_VER_${albumVersion}_0001`,
                    dateCreated: '2026-10-05T12:00:00Z',
                    derivatives: { '1': { checksum: 'CHK1', width: 1200, height: 1600 } },
                  },
                ],
          });
        }
        if (url.endsWith('/webasseturls')) {
          return Response.json({
            items: { CHK1: { url_location: 'cvws.icloud-content.com', url_path: `/B/v${albumVersion}.jpg` } },
          });
        }
        if (url.startsWith('https://cvws.icloud-content.com/B/')) {
          return new Response(jpg, { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
        }
        return new Response('not found', { status: 404 });
      }),
    );

    const runFeed = async () => {
      const waitTasks: Array<Promise<unknown>> = [];
      const ctx = {
        ...makeContext({}, { ICLOUD_ALBUM_TOKEN: 'SwrToken' }),
        waitUntil: (p: Promise<unknown>) => waitTasks.push(p),
      } as unknown as Parameters<typeof latelyGet>[0];
      const res = await latelyGet(ctx);
      const body = (await res.json()) as { source: string; items: Array<{ id: string; src: string }> };
      return { res, body, waitTasks };
    };

    const cold = await runFeed();
    await Promise.all(cold.waitTasks);
    expect(cold.body.items[0]!.id).toBe('PHOTO_VER_1_0001');
    expect(webstreamCalls).toBe(1);
    expect(cachedHeaders.at(-1)?.cc).toBe('public, max-age=86400');

    nowSpy.mockReturnValue(hourStart + 30_000);
    const fresh = await runFeed();
    expect(fresh.body.items[0]!.id).toBe('PHOTO_VER_1_0001');
    expect(fresh.body.items[0]!.src).toBe(cold.body.items[0]!.src);
    expect(fresh.waitTasks).toHaveLength(0);
    expect(webstreamCalls).toBe(1);

    nowSpy.mockReturnValue(hourStart + 90_000);
    const mediaWaits: Array<Promise<unknown>> = [];
    const mediaRes = await mediaGet({
      ...makeContext(
        { id: 'PHOTO_VER_1_0001' },
        { ICLOUD_ALBUM_TOKEN: 'SwrToken' },
        `https://shanzid.com${cold.body.items[0]!.src}`,
        {},
      ),
      waitUntil: (p: Promise<unknown>) => mediaWaits.push(p),
    } as unknown as Parameters<typeof mediaGet>[0]);
    await Promise.all(mediaWaits);
    expect(mediaRes.status).toBe(200);
    expect(webstreamCalls).toBe(1);

    albumVersion = 2;
    let releaseGate!: () => void;
    webstreamGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const staleA = await runFeed();
    const staleB = await runFeed();
    expect(staleA.body.items[0]!.id).toBe('PHOTO_VER_1_0001');
    expect(staleB.body.items[0]!.id).toBe('PHOTO_VER_1_0001');
    expect(staleA.waitTasks).toHaveLength(1);
    expect(staleB.waitTasks).toHaveLength(0);
    webstreamGate = null;
    releaseGate();
    await Promise.all(staleA.waitTasks);
    expect(webstreamCalls).toBe(2);

    const updated = await runFeed();
    expect(updated.body.items[0]!.id).toBe('PHOTO_VER_2_0001');
    expect(updated.waitTasks).toHaveLength(0);

    failUpstream = true;
    nowSpy.mockReturnValue(hourStart + 200_000);
    const failedBg = await runFeed();
    expect(failedBg.body.items[0]!.id).toBe('PHOTO_VER_2_0001');
    expect(failedBg.waitTasks).toHaveLength(1);
    await Promise.all(failedBg.waitTasks);
    expect(failedAttempts).toBe(1);
    expect(errorSpy).toHaveBeenCalled();

    failUpstream = false;
    emptyAlbum = true;
    nowSpy.mockReturnValue(hourStart + 260_000);
    const beforeEmpty = await runFeed();
    expect(beforeEmpty.body.items[0]!.id).toBe('PHOTO_VER_2_0001');
    expect(beforeEmpty.waitTasks).toHaveLength(1);
    await Promise.all(beforeEmpty.waitTasks);
    expect(cachedHeaders.at(-1)?.cc).toBe('public, max-age=60');

    const afterEmpty = await runFeed();
    expect(afterEmpty.body.items).toEqual([]);
    expect(afterEmpty.waitTasks).toHaveLength(0);
  });
});

describe('GET /api/media/[id]', () => {
  function stubAlbumFetch(
    upstreamUrl: string,
    upstreamHandler: (url: string, init?: RequestInit) => Promise<Response>,
    options: { isVideo?: boolean } = {},
  ) {
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/webstream')) {
        return Response.json({
          photos: [
            options.isVideo
              ? {
                  photoGuid: 'VIDEO_GUID_9999',
                  mediaAssetType: 'video',
                  derivatives: {
                    PosterFrame: { checksum: 'chk_poster', width: 1080, height: 1920 },
                    '720p': { checksum: 'chk_1', width: 720, height: 1280 },
                  },
                }
              : {
                  photoGuid: 'PHOTO_GUID_1234',
                  derivatives: { '1536': { checksum: 'chk_1', width: 1536, height: 2048 } },
                },
          ],
        });
      }
      if (url.endsWith('/webasseturls')) {
        const parsed = new URL(upstreamUrl);
        return Response.json({
          items: {
            chk_1: { url_location: parsed.host, url_path: parsed.pathname + parsed.search },
            ...(options.isVideo
              ? { chk_poster: { url_location: 'cvws.icloud-content.com', url_path: '/B/poster.jpg' } }
              : {}),
          },
        });
      }
      return upstreamHandler(url, init);
    });
    vi.stubGlobal('fetch', fetchSpy);
    return fetchSpy;
  }

  async function signedUrl(id: string, kind: 'image' | 'video' = 'image', token = 'tok'): Promise<string> {
    return `https://shanzid.com${await signMediaPath(id, kind, token)}`;
  }

  it('rejects bad id/kind (400) and missing token (503) without calling fetch', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    expect((await mediaGet(makeContext({ id: '../etc/passwd' }, { ICLOUD_ALBUM_TOKEN: 'tok' }))).status).toBe(400);
    expect(
      (await mediaGet(makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, 'https://shanzid.com/api/media/PHOTO_GUID_1234?kind=exec'))).status,
    ).toBe(400);
    expect((await mediaGet(makeContext({ id: 'PHOTO_GUID_1234' }, {}))).status).toBe(503);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects unsigned, tampered-sig, replayed-id/kind, tampered-exp, wrong-token, expired, and cross-site requests with 403', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const valid = new URL(await signedUrl('PHOTO_GUID_1234', 'image', 'tok'));
    const origSig = valid.searchParams.get('sig')!;
    const flippedSig = (origSig[0] === 'a' ? 'b' : 'a') + origSig.slice(1);

    const tamperedSig = new URL(valid.toString());
    tamperedSig.searchParams.set('sig', flippedSig);

    const replayedKind = new URL(valid.toString());
    replayedKind.searchParams.set('kind', 'video');

    const modifiedExp = new URL(valid.toString());
    modifiedExp.searchParams.set('exp', String(Number(valid.searchParams.get('exp')) - 1));

    const farFutureExp = new URL(valid.toString());
    farFutureExp.searchParams.set('exp', String(Math.floor(Date.now() / 1000) + 99999));

    const expiredUrl = `https://shanzid.com${await signMediaPath('PHOTO_GUID_1234', 'image', 'tok', 1_000_000_000_000)}`;

    const cases: Array<[string, string, string, HeadersInit?]> = [
      ['PHOTO_GUID_1234', 'tok', 'https://shanzid.com/api/media/PHOTO_GUID_1234'],
      ['PHOTO_GUID_1234', 'tok', tamperedSig.toString()],
      ['OTHER_GUID_5678', 'tok', valid.toString()],
      ['PHOTO_GUID_1234', 'tok', replayedKind.toString()],
      ['PHOTO_GUID_1234', 'tok', modifiedExp.toString()],
      ['PHOTO_GUID_1234', 'tok', farFutureExp.toString()],
      ['PHOTO_GUID_1234', 'wrong_token', valid.toString()],
      ['PHOTO_GUID_1234', 'tok', expiredUrl],
      ['PHOTO_GUID_1234', 'tok', valid.toString(), { 'Sec-Fetch-Site': 'cross-site' }],
    ];

    for (const [id, token, url, headers] of cases) {
      const res = await mediaGet(makeContext({ id }, { ICLOUD_ALBUM_TOKEN: token }, url, headers));
      expect(res.status).toBe(403);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('strips EXIF/GPS from JPEG and PNG streams served as octet-stream and sets sandbox CSP', async () => {
    const jpegWithSecret = makeJpegWithExif('HOME_GPS_SECRET');
    stubAlbumFetch('https://cvws.icloud-content.com/B/photo.jpg', async (_url, init) => {
      expect(init?.redirect).toBe('manual');
      return new Response(jpegWithSecret, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
    });

    const jpgRes = await mediaGet(
      makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, await signedUrl('PHOTO_GUID_1234')),
    );
    expect(jpgRes.status).toBe(200);
    expect(jpgRes.headers.get('Content-Type')).toBe('image/jpeg');
    expect(jpgRes.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox; frame-ancestors 'none'");
    expect(new TextDecoder('latin1').decode(new Uint8Array(await jpgRes.arrayBuffer()))).not.toContain('HOME_GPS_SECRET');

    const pngWithSecret = makePngWithExif('PNG_GPS_SECRET');
    stubAlbumFetch('https://cvws.icloud-content.com/B/shot.png', async () =>
      new Response(pngWithSecret, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } }),
    );
    const pngRes = await mediaGet(
      makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, await signedUrl('PHOTO_GUID_1234')),
    );
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get('Content-Type')).toBe('image/png');
    expect(new TextDecoder('latin1').decode(new Uint8Array(await pngRes.arrayBuffer()))).not.toContain('PNG_GPS_SECRET');
  });

  it('scrubs MP4 GPS metadata, serves streaming 206 byte ranges from warm edge cache with exact bytes, ignores non-bytes ranges, and returns 416 on invalid ranges', async () => {
    vi.stubGlobal('caches', { default: makeFakeEdgeCache(true) });
    const mp4Bytes = makeMp4WithGps('+43.6700-079.3538/');
    let cdnHits = 0;
    stubAlbumFetch(
      'https://cvws.icloud-content.com/B/clip.mp4',
      async () => {
        cdnHits++;
        return new Response(mp4Bytes, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
      },
      { isVideo: true },
    );
    const videoUrl = await signedUrl('VIDEO_GUID_9999', 'video');

    const fullRes = await mediaGet(makeContext({ id: 'VIDEO_GUID_9999' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, videoUrl, {}));
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get('Content-Type')).toBe('video/mp4');
    expect(fullRes.headers.get('Accept-Ranges')).toBe('bytes');
    const cleanBytes = new Uint8Array(await fullRes.arrayBuffer());
    const cleanText = new TextDecoder('latin1').decode(cleanBytes);
    expect(cleanText).not.toContain('43.6700');
    expect(cleanText).toContain('VIDEO_STREAM_DATA_0123456789');
    expect(cdnHits).toBe(1);

    const warmSlice = await mediaGet(
      makeContext({ id: 'VIDEO_GUID_9999' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, videoUrl, { Range: 'bytes=4-19' }),
    );
    expect(warmSlice.status).toBe(206);
    expect(warmSlice.headers.get('Age')).toBeNull();
    expect(warmSlice.headers.get('Cache-Control')).toBe('private, max-age=3600');
    expect(warmSlice.headers.get('Content-Range')).toBe(`bytes 4-19/${cleanBytes.byteLength}`);
    expect(new Uint8Array(await warmSlice.arrayBuffer())).toEqual(cleanBytes.subarray(4, 20));
    expect(cdnHits).toBe(1);

    const unknownUnit = await mediaGet(
      makeContext({ id: 'VIDEO_GUID_9999' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, videoUrl, { Range: 'items=0-1' }),
    );
    expect(unknownUnit.status).toBe(200);

    const badRange = await mediaGet(
      makeContext({ id: 'VIDEO_GUID_9999' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, videoUrl, { Range: 'bytes=9999-10000' }),
    );
    expect(badRange.status).toBe(416);

    const unauthWarm = await mediaGet(
      makeContext({ id: 'VIDEO_GUID_9999' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, 'https://shanzid.com/api/media/VIDEO_GUID_9999?kind=video', {}),
    );
    expect(unauthWarm.status).toBe(403);
  });

  it('refreshes stale Apple CDN URLs on 403 and 410 Gone and returns 404 when a photo was deleted from the album', async () => {
    for (const staleStatus of [403, 410]) {
      const edgeCache = makeFakeEdgeCache();
      vi.stubGlobal('caches', { open: async () => edgeCache });
      const jpegBytes = makeJpegWithExif('SECRET');
      let attempt = 0;

      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url.endsWith('/webstream')) {
            return Response.json({
              photos: [{ photoGuid: 'PHOTO_GUID_1234', derivatives: { '1536': { checksum: 'chk_1', width: 1536, height: 2048 } } }],
            });
          }
          if (url.endsWith('/webasseturls')) {
            attempt++;
            return Response.json({
              items: { chk_1: { url_location: 'cvws.icloud-content.com', url_path: attempt === 1 ? '/B/expired.jpg' : '/B/fresh.jpg' } },
            });
          }
          if (url.endsWith('/B/expired.jpg')) return new Response('Expired', { status: staleStatus });
          if (url.endsWith('/B/fresh.jpg')) return new Response(jpegBytes, { status: 200 });
          throw new Error(`Unexpected URL ${url}`);
        }),
      );

      const retryRes = await mediaGet(
        makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, await signedUrl('PHOTO_GUID_1234')),
      );
      expect(retryRes.status).toBe(200);
      expect(attempt).toBe(2);
    }

    const deletedCache = makeFakeEdgeCache();
    vi.stubGlobal('caches', { open: async () => deletedCache });
    let wsCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/webstream')) {
          wsCount++;
          return Response.json({
            photos: wsCount === 1
              ? [{ photoGuid: 'PHOTO_DEL_9999', derivatives: { '1536': { checksum: 'chk_1', width: 1536, height: 2048 } } }]
              : [],
          });
        }
        if (url.endsWith('/webasseturls')) {
          return Response.json({ items: { chk_1: { url_location: 'cvws.icloud-content.com', url_path: '/B/gone.jpg' } } });
        }
        return new Response('Not Found', { status: 404 });
      }),
    );

    const deletedRes = await mediaGet(
      makeContext({ id: 'PHOTO_DEL_9999' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, await signedUrl('PHOTO_DEL_9999')),
    );
    expect(deletedRes.status).toBe(404);
    expect(wsCount).toBe(2);
  });

  it('rejects oversized declared Content-Length and oversized streaming bodies with 413', async () => {
    const imgUrl = await signedUrl('PHOTO_GUID_1234');

    stubAlbumFetch('https://cvws.icloud-content.com/B/huge.jpg', async () =>
      new Response(new Uint8Array(8), { status: 200, headers: { 'Content-Length': String(16 * 1024 * 1024) } }),
    );
    const declaredRes = await mediaGet(makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, imgUrl));
    expect(declaredRes.status).toBe(413);

    stubAlbumFetch('https://cvws.icloud-content.com/B/stream-huge.jpg', async () => {
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent++ < 16) controller.enqueue(new Uint8Array(1024 * 1024));
          else controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    });
    const streamRes = await mediaGet(makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, imgUrl));
    expect(streamRes.status).toBe(413);
  });

  it('blocks SSRF redirects before contacting non-Apple hosts and rejects unsupported/mislabeled media with 415', async () => {
    const imgUrl = await signedUrl('PHOTO_GUID_1234');
    const ssrfSpy = stubAlbumFetch('https://cvws.icloud-content.com/B/redir.jpg', async () =>
      new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal' } }),
    );
    expect((await mediaGet(makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, imgUrl))).status).toBe(403);
    expect(ssrfSpy).not.toHaveBeenCalledWith('https://evil.example/steal', expect.anything());

    stubAlbumFetch('https://cvws.icloud-content.com/B/xss.svg', async () =>
      new Response('<svg onload="alert(1)"/>', { status: 200, headers: { 'Content-Type': 'image/jpeg' } }),
    );
    expect((await mediaGet(makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, imgUrl))).status).toBe(415);

    stubAlbumFetch(
      'https://cvws.icloud-content.com/B/not-mp4.bin',
      async () => new Response(makeJpegWithExif('X'), { status: 200, headers: { 'Content-Type': 'video/mp4' } }),
      { isVideo: true },
    );
    expect(
      (await mediaGet(makeContext({ id: 'VIDEO_GUID_9999' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, await signedUrl('VIDEO_GUID_9999', 'video')))).status,
    ).toBe(415);
  });

  it('fails closed (502) on malformed JPEG, PNG, MP4, and upstream transport errors', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const imgUrl = await signedUrl('PHOTO_GUID_1234');
    const videoUrl = await signedUrl('VIDEO_GUID_9999', 'video');

    stubAlbumFetch('https://cvws.icloud-content.com/B/corrupt.jpg', async () =>
      new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x50, 0x45, 0x78]), { status: 200 }),
    );
    expect((await mediaGet(makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, imgUrl))).status).toBe(502);

    stubAlbumFetch('https://cvws.icloud-content.com/B/corrupt.png', async () =>
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 99]), { status: 200 }),
    );
    expect((await mediaGet(makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, imgUrl))).status).toBe(502);

    const brokenMp4 = new Uint8Array([...mp4Box('ftyp', ascii('mp42isom')), 0, 0, 0, 99, ...ascii('moov'), 1, 2]);
    stubAlbumFetch('https://cvws.icloud-content.com/B/corrupt.mp4', async () => new Response(brokenMp4, { status: 200 }), {
      isVideo: true,
    });
    expect((await mediaGet(makeContext({ id: 'VIDEO_GUID_9999' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, videoUrl))).status).toBe(502);

    stubAlbumFetch('https://cvws.icloud-content.com/B/down.jpg', async () => {
      throw new Error('ECONNRESET');
    });
    expect((await mediaGet(makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'tok' }, imgUrl))).status).toBe(502);
  });
});

describe('CloudKit public shared albums (photos.icloud.com)', () => {
  it('parses CloudKit URLs, legacy sharedalbum URLs, and raw tokens while rejecting malformed inputs', () => {
    expect(parseICloudAlbumSource('https://photos.icloud.com/shared/album/B25C94AC35D84A929B9C5F57C')).toEqual({
      mode: 'cloudkit',
      token: 'B25C94AC35D84A929B9C5F57C',
    });
    expect(parseICloudAlbumSource('https://www.icloud.com/sharedalbum/#B0z5qAGN1ABCDEF')).toEqual({
      mode: 'sharedstreams',
      token: 'B0z5qAGN1ABCDEF',
    });
    expect(parseICloudAlbumSource('B25C94AC35D84A929B9C5F57C')).toEqual({
      mode: 'cloudkit',
      token: 'B25C94AC35D84A929B9C5F57C',
    });
    expect(parseICloudAlbumSource('B0z5qAGN1ABCDEF')).toEqual({
      mode: 'sharedstreams',
      token: 'B0z5qAGN1ABCDEF',
    });
    expect(parseICloudAlbumSource('https://evil.example/shared/album/B25C94AC35D84A929B9C5F57C')).toBeNull();
    expect(parseICloudAlbumSource('   ')).toBeNull();
  });

  it('resolves CloudKit albums with edited asset priority, Live Photo handling, MP4 video selection, and SSRF partition validation', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const albumUrl = 'https://photos.icloud.com/shared/album/A123456789012345678901234';

    const fetchSpy = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/public/records/resolve')) {
        return Response.json({
          results: [
            {
              zoneID: { zoneName: 'SharedCollection-TEST', ownerRecordName: '_owner' },
              anonymousPublicAccess: {
                token: 'PUBLIC_AUTH_TOK',
                databasePartition: 'https://p164-ckdatabasews.icloud.com:443',
              },
            },
          ],
        });
      }
      if (url.includes('p164-ckdatabasews.icloud.com') && url.includes('/shared/records/query')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.query?.recordType === 'HyperionIndexCountLookup') {
          return Response.json({ records: [{ fields: { itemCount: { value: 3 } } }] });
        }
        return Response.json({
          records: [
            {
              recordName: 'MASTER_LIVE_PHOTO',
              recordType: 'CPLMaster',
              fields: {
                dataClassType: { value: 1 },
                itemType: { value: 'public.heic' },
                resJPEGMedRes: { value: { downloadURL: 'https://cvws-h2.icloud-content.com/B/master/${f}' } },
                resJPEGMedWidth: { value: 2048 },
                resJPEGMedHeight: { value: 1536 },
                resVidMedRes: { value: { downloadURL: 'https://cvws-h2.icloud-content.com/B/live/${f}', size: 900000 } },
                resVidMedFileType: { value: 'public.mpeg-4' },
              },
            },
            {
              recordName: 'ASSET_EDITED_LIVE_1234',
              recordType: 'CPLAsset',
              fields: {
                masterRef: { value: { recordName: 'MASTER_LIVE_PHOTO' } },
                assetDate: { value: 1798405127000 },
                duration: { value: 0 },
                resJPEGMedRes: { value: { downloadURL: 'https://cvws-h2.icloud-content.com/B/edited/${f}' } },
                resJPEGMedWidth: { value: 1600 },
                resJPEGMedHeight: { value: 1200 },
              },
            },
            {
              recordName: 'MASTER_VIDEO_CLIP',
              recordType: 'CPLMaster',
              fields: {
                dataClassType: { value: 2 },
                itemType: { value: 'com.apple.quicktime-movie' },
                resJPEGMedRes: { value: { downloadURL: 'https://cvws-h2.icloud-content.com/B/poster/${f}' } },
                resJPEGMedWidth: { value: 1080 },
                resJPEGMedHeight: { value: 1920 },
                resVidLargeRes: { value: { downloadURL: 'https://cvws-h2.icloud-content.com/B/hevc/${f}', size: 1800000 } },
                resVidLargeFileType: { value: 'com.apple.quicktime-movie' },
                resVidMedRes: { value: { downloadURL: 'https://cvws-h2.icloud-content.com/B/clip/${f}', size: 1900000 } },
                resVidMedFileType: { value: 'public.mpeg-4' },
              },
            },
            {
              recordName: 'ASSET_VIDEO_CLIP_5678',
              recordType: 'CPLAsset',
              fields: {
                masterRef: { value: { recordName: 'MASTER_VIDEO_CLIP' } },
                assetDate: { value: 1798505127000 },
                duration: { value: 4582 },
              },
            },
            {
              recordName: 'ASSET_HIDDEN_ITEM_9999',
              recordType: 'CPLAsset',
              fields: {
                masterRef: { value: { recordName: 'MASTER_LIVE_PHOTO' } },
                isHidden: { value: 1 },
                assetDate: { value: 1798605127000 },
              },
            },
          ],
        });
      }
      if (url === 'https://cvws-h2.icloud-content.com/B/edited/public.jpeg') {
        return new Response(makeJpegWithExif('SECRET_GPS'), { status: 200 });
      }
      if (url === 'https://cvws-h2.icloud-content.com/B/clip/public.mp4') {
        return new Response(makeMp4WithGps('+43.6532-079.3832/'), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as FetchMock;
    vi.stubGlobal('fetch', fetchSpy);

    const feedRes = await latelyGet(makeContext({}, { ICLOUD_ALBUM_TOKEN: albumUrl }));
    expect(feedRes.status).toBe(200);
    const feed = (await feedRes.json()) as {
      source: string;
      items: Array<{ id: string; src: string; videoSrc?: string; w: number; h: number }>;
    };
    expect(feed.source).toBe('icloud');
    expect(feed.items).toHaveLength(2);
    expect(feed.items[0]!.id).toBe('ASSET_VIDEO_CLIP_5678');
    expect(feed.items[0]!.videoSrc).toContain('kind=video');
    expect(feed.items[1]!.id).toBe('ASSET_EDITED_LIVE_1234');
    expect(feed.items[1]!.videoSrc).toBeUndefined();
    expect(feed.items[1]!.w).toBe(1600);

    const imgRes = await mediaGet(
      makeContext({ id: 'ASSET_EDITED_LIVE_1234' }, { ICLOUD_ALBUM_TOKEN: albumUrl }, `https://shanzid.com${feed.items[1]!.src}`),
    );
    expect(imgRes.status).toBe(200);
    expect(new TextDecoder().decode(await imgRes.arrayBuffer())).not.toContain('SECRET_GPS');

    const vidRes = await mediaGet(
      makeContext({ id: 'ASSET_VIDEO_CLIP_5678' }, { ICLOUD_ALBUM_TOKEN: albumUrl }, `https://shanzid.com${feed.items[0]!.videoSrc}`),
    );
    expect(vidRes.status).toBe(200);
    expect(new TextDecoder().decode(await vidRes.arrayBuffer())).not.toContain('+43.6532-079.3832/');

    const ssrfSpy = vi.fn(async () =>
      Response.json({
        results: [
          {
            zoneID: { zoneName: 'SharedCollection-TEST' },
            anonymousPublicAccess: {
              token: 'PUBLIC_AUTH_TOK',
              databasePartition: 'https://evil.example:443',
            },
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', ssrfSpy);
    const ssrfFeedRes = await latelyGet(makeContext({}, { ICLOUD_ALBUM_TOKEN: albumUrl }));
    expect(ssrfFeedRes.status).toBe(200);
    expect(await ssrfFeedRes.json()).toEqual({ source: 'fallback', items: [] });
    expect(ssrfSpy).toHaveBeenCalledTimes(1);
    const ssrfMediaRes = await mediaGet(
      makeContext({ id: 'ASSET_EDITED_LIVE_1234' }, { ICLOUD_ALBUM_TOKEN: albumUrl }, `https://shanzid.com${feed.items[1]!.src}`),
    );
    expect(ssrfMediaRes.status).toBe(502);
  });

  it('prefers master medium JPEG over asset thumbnail and passes redirect: manual on CloudKit calls', async () => {
    const albumUrl = 'https://photos.icloud.com/shared/album/A123456789012345678901234';
    const seenInits: Array<RequestInit | undefined> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('ckdatabasews.icloud.com')) seenInits.push(init);
        if (url.includes('/public/records/resolve')) {
          return Response.json({
            results: [
              {
                zoneID: { zoneName: 'SharedCollection-TEST' },
                anonymousPublicAccess: { token: 'AUTH', databasePartition: 'https://p164-ckdatabasews.icloud.com:443' },
              },
            ],
          });
        }
        if (url.includes('/shared/records/query')) {
          const body = JSON.parse(String(init?.body ?? '{}'));
          if (body.query?.recordType === 'HyperionIndexCountLookup') {
            return Response.json({ records: [{ fields: { itemCount: { value: 1 } } }] });
          }
          return Response.json({
            records: [
              {
                recordName: 'MASTER_HIGHRES',
                recordType: 'CPLMaster',
                fields: {
                  dataClassType: { value: 1 },
                  resJPEGMedRes: { value: { downloadURL: 'https://cvws-h2.icloud-content.com/B/med/${f}' } },
                  resJPEGMedWidth: { value: 2048 },
                  resJPEGMedHeight: { value: 1536 },
                },
              },
              {
                recordName: 'ASSET_THUMB_ONLY_1234',
                recordType: 'CPLAsset',
                fields: {
                  masterRef: { value: { recordName: 'MASTER_HIGHRES' } },
                  assetDate: { value: 1798405127000 },
                  resJPEGThumbRes: { value: { downloadURL: 'https://cvws-h2.icloud-content.com/B/thumb/${f}' } },
                  resJPEGThumbWidth: { value: 480 },
                  resJPEGThumbHeight: { value: 360 },
                },
              },
            ],
          });
        }
        return new Response('not found', { status: 404 });
      }),
    );

    const res = await latelyGet(makeContext({}, { ICLOUD_ALBUM_TOKEN: albumUrl }));
    const body = (await res.json()) as { items: Array<{ w: number; h: number }> };
    expect(body.items).toHaveLength(1);
    expect(body.items[0]!.w).toBe(2048);
    expect(seenInits.every((init) => init?.redirect === 'manual' && init?.signal instanceof AbortSignal)).toBe(true);
  });
});

describe('API hardening (middleware, isolated named cache, token-rotation media bust, cross-site Referer, FixedLengthStream)', () => {
  it('applies defense-in-depth headers on all /api/* responses and no-store on errors via _middleware', async () => {
    const okRes = await apiMiddleware({
      next: async () => Response.json({ ok: true }),
    } as unknown as Parameters<typeof apiMiddleware>[0]);
    expect(okRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(okRes.headers.get('X-Frame-Options')).toBe('DENY');
    expect(okRes.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(okRes.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    expect(okRes.headers.get('X-Robots-Tag')).toBe('noindex');
    expect(okRes.headers.get('Content-Security-Policy')).toBe("default-src 'none'; frame-ancestors 'none'");

    const errRes = await apiMiddleware({
      next: async () => new Response('Forbidden', { status: 403 }),
    } as unknown as Parameters<typeof apiMiddleware>[0]);
    expect(errRes.headers.get('Cache-Control')).toBe('no-store');
    expect(errRes.headers.get('X-Content-Type-Options')).toBe('nosniff');

    const media206 = await apiMiddleware({
      next: async () =>
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 206,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': '4',
            'Content-Range': 'bytes 0-3/100',
            'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
          },
        }),
    } as unknown as Parameters<typeof apiMiddleware>[0]);
    expect(media206.status).toBe(206);
    expect(media206.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox; frame-ancestors 'none'");
    expect(media206.headers.get('Content-Length')).toBe('4');
  });

  it('handles multi-chunk FixedLengthStream range slicing, premature-EOF abort, and readBoundedBytes declared-vs-actual Content-Length mismatch', async () => {
    const mp4 = makeMp4WithGps('+43.65-079.38/');
    const fixedLengths: number[] = [];
    class StrictFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
      constructor(expectedLength: number) {
        let written = 0;
        super({
          transform(chunk, controller) {
            written += chunk.byteLength;
            if (written > expectedLength) throw new Error('Exceeded FixedLengthStream length');
            controller.enqueue(chunk);
          },
          flush(controller) {
            if (written !== expectedLength) controller.error(new Error('Truncated FixedLengthStream'));
          },
        });
        fixedLengths.push(expectedLength);
      }
    }
    vi.stubGlobal('FixedLengthStream', StrictFixedLengthStream);

    const makeChunkedStream = (bytes: Uint8Array, chunkSize: number) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(0));
          for (let i = 0; i < bytes.byteLength; i += chunkSize) {
            controller.enqueue(bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength)));
          }
          controller.close();
        },
      });

    let truncatedMode = false;
    const multiChunkCache = {
      match: async () => {
        const body = truncatedMode
          ? makeChunkedStream(mp4.subarray(0, 12), 5)
          : makeChunkedStream(mp4, 7);
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(mp4.byteLength) },
        });
      },
      put: async () => {},
    } as unknown as Cache;
    vi.stubGlobal('caches', { open: async () => multiChunkCache });

    const waitTasks: Array<Promise<unknown>> = [];
    const vidUrl = `https://shanzid.com${await signMediaPath('VIDEO_GUID_9999', 'video', 'TokenA')}`;
    const ctx = {
      ...makeContext({ id: 'VIDEO_GUID_9999' }, { ICLOUD_ALBUM_TOKEN: 'TokenA' }, vidUrl, { Range: 'bytes=10-29' }),
      waitUntil: (p: Promise<unknown>) => waitTasks.push(p),
    } as unknown as Parameters<typeof mediaGet>[0];
    const multiRes = await mediaGet(ctx);
    expect(multiRes.status).toBe(206);
    expect(multiRes.headers.get('Content-Length')).toBe('20');
    expect(fixedLengths).toEqual([20]);
    expect(new Uint8Array(await multiRes.arrayBuffer())).toEqual(mp4.subarray(10, 30));
    await Promise.all(waitTasks);
    expect(waitTasks.length).toBeGreaterThan(0);

    truncatedMode = true;
    const truncRes = await mediaGet(
      makeContext({ id: 'VIDEO_GUID_9999' }, { ICLOUD_ALBUM_TOKEN: 'TokenA' }, vidUrl, { Range: 'bytes=10-29' }),
    );
    await expect(truncRes.arrayBuffer()).rejects.toThrow();

    vi.stubGlobal('caches', undefined);
    const jpg = makeJpegWithExif('SECRET');
    let declaredHeader = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith('/sharedstreams/webstream')) {
          return Response.json({
            photos: [{ photoGuid: 'PHOTO_GUID_1234', dateCreated: '2026-10-01T12:00:00Z', derivatives: { '1': { checksum: 'C1', width: 1200, height: 1600 } } }],
          });
        }
        if (url.endsWith('/sharedstreams/webasseturls')) {
          return Response.json({ items: { C1: { url_location: 'cvws.icloud-content.com', url_path: '/B/j.jpg' } } });
        }
        return new Response(makeChunkedStream(jpg, 5), {
          status: 200,
          headers: { 'Content-Length': declaredHeader },
        });
      }),
    );

    const imgUrl = `https://shanzid.com${await signMediaPath('PHOTO_GUID_1234', 'image', 'TokenA')}`;
    declaredHeader = String(jpg.byteLength + 20);
    const shorterRes = await mediaGet(makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'TokenA' }, imgUrl, {}));
    expect(shorterRes.status).toBe(200);
    expect(new TextDecoder('latin1').decode(await shorterRes.arrayBuffer())).not.toContain('SECRET');

    declaredHeader = '4';
    const longerRes = await mediaGet(makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'TokenA' }, imgUrl, {}));
    expect(longerRes.status).toBe(200);
    expect(new TextDecoder('latin1').decode(await longerRes.arrayBuffer())).not.toContain('SECRET');
  });

  it('isolates /api/media cache via caches.open and busts cached media on token rotation, blocks cross-origin Referer without Sec-Fetch-Site, and streams via FixedLengthStream', async () => {
    const namedCache = makeFakeEdgeCache(true);
    const openSpy = vi.fn(async () => namedCache);
    vi.stubGlobal('caches', { open: openSpy });

    const fixedLengths: number[] = [];
    class FakeFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
      constructor(expectedLength: number) {
        super();
        fixedLengths.push(expectedLength);
      }
    }
    vi.stubGlobal('FixedLengthStream', FakeFixedLengthStream);

    const jpgA = makeJpegWithExif('SECRET_A');
    const mp4 = makeMp4WithGps('+43.65-079.38/');
    let imgHits = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith('/sharedstreams/webstream')) {
          return Response.json({
            photos: [
              {
                photoGuid: 'PHOTO_GUID_1234',
                dateCreated: '2026-10-01T12:00:00Z',
                derivatives: { '1': { checksum: 'IMG_CS', width: 1200, height: 1600 } },
              },
              {
                photoGuid: 'VIDEO_GUID_9999',
                mediaAssetType: 'video',
                dateCreated: '2026-10-02T12:00:00Z',
                derivatives: {
                  poster: { checksum: 'IMG_CS', width: 1200, height: 720 },
                  '720p': { checksum: 'VID_CS', width: 1280, height: 720, fileSize: 1000 },
                },
              },
            ],
          });
        }
        if (url.endsWith('/sharedstreams/webasseturls')) {
          return Response.json({
            items: {
              IMG_CS: { url_location: 'cvws.icloud-content.com', url_path: '/B/img.jpg' },
              VID_CS: { url_location: 'cvws.icloud-content.com', url_path: '/B/vid.mp4' },
            },
          });
        }
        if (url.endsWith('/B/img.jpg')) {
          imgHits++;
          return new Response(jpgA, { status: 200, headers: { 'Content-Length': String(jpgA.byteLength) } });
        }
        if (url.endsWith('/B/vid.mp4')) {
          return new Response(mp4, { status: 200, headers: { 'Content-Length': String(mp4.byteLength) } });
        }
        return new Response('not found', { status: 404 });
      }),
    );

    const urlTokA = `https://shanzid.com${await signMediaPath('PHOTO_GUID_1234', 'image', 'TokenA')}`;
    const hotlinkRes = await mediaGet(
      makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'TokenA' }, urlTokA, { Referer: 'https://evil.example/' }),
    );
    expect(hotlinkRes.status).toBe(403);

    expect((await mediaGet(makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'TokenA' }, urlTokA, {}))).status).toBe(200);
    expect((await mediaGet(makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'TokenA' }, urlTokA, {}))).status).toBe(200);
    expect(imgHits).toBe(1);
    expect(openSpy).toHaveBeenCalledWith('lately-internal-v1');

    const urlTokB = `https://shanzid.com${await signMediaPath('PHOTO_GUID_1234', 'image', 'TokenB')}`;
    expect((await mediaGet(makeContext({ id: 'PHOTO_GUID_1234' }, { ICLOUD_ALBUM_TOKEN: 'TokenB' }, urlTokB, {}))).status).toBe(200);
    expect(imgHits).toBe(2);

    const vidUrl = `https://shanzid.com${await signMediaPath('VIDEO_GUID_9999', 'video', 'TokenA')}`;
    expect((await mediaGet(makeContext({ id: 'VIDEO_GUID_9999' }, { ICLOUD_ALBUM_TOKEN: 'TokenA' }, vidUrl, { Range: 'bytes=0-1' }))).status).toBe(206);
    const warmRange = await mediaGet(
      makeContext({ id: 'VIDEO_GUID_9999' }, { ICLOUD_ALBUM_TOKEN: 'TokenA' }, vidUrl, { Range: 'bytes=2-9' }),
    );
    expect(warmRange.status).toBe(206);
    expect(warmRange.headers.get('Content-Length')).toBe('8');
    expect(fixedLengths).toContain(8);
    expect((await warmRange.arrayBuffer()).byteLength).toBe(8);
  });
});
