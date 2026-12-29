import { isCrossSiteHotlink, verifyMediaSignature } from '../_auth';
import {
  detectRasterMime,
  isAllowedMediaUrl,
  isMp4Bytes,
  parseByteRange,
  stripJpegMetadata,
  stripMp4Metadata,
  stripPngMetadata,
} from '../_exif';
import {
  PHOTO_GUID_RE,
  buildClientHeaders,
  getEdgeCache,
  putEdgeCache,
  resolveICloudMediaUrl,
  tokenTag,
  type ICloudEnv,
  type MediaKind,
} from '../_icloud';

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_BYTES = 20 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 2;
const UPSTREAM_FETCH_TIMEOUT_MS = 15_000;
const MEDIA_EDGE_TTL_SEC = 604800;
const MEDIA_CLIENT_CACHE = 'private, max-age=3600';

type UpstreamResult =
  | { ok: true; res: Response }
  | { ok: false; status: 403 | 502; message: string };

async function fetchValidatedUpstream(initialUrl: string, signal: AbortSignal): Promise<UpstreamResult> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    if (!isAllowedMediaUrl(currentUrl)) {
      return { ok: false, status: 403, message: 'Forbidden upstream target' };
    }
    const res = await fetch(currentUrl, { redirect: 'manual', signal });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('Location');
      await res.body?.cancel();
      if (!location) return { ok: false, status: 502, message: 'Upstream redirect missing location' };
      try {
        currentUrl = new URL(location, currentUrl).toString();
      } catch {
        return { ok: false, status: 502, message: 'Upstream redirect invalid location' };
      }
      continue;
    }
    return { ok: true, res };
  }
  return { ok: false, status: 502, message: 'Upstream redirect limit exceeded' };
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const rawDeclared = res.headers.get('Content-Length');
  const declaredLen = rawDeclared !== null && /^\d+$/.test(rawDeclared.trim()) ? Number(rawDeclared.trim()) : 0;
  if (declaredLen > maxBytes) {
    await res.body?.cancel();
    return null;
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength <= maxBytes ? buf : null;
  }

  const reader = res.body.getReader();
  let direct: Uint8Array | null = declaredLen > 0 ? new Uint8Array(declaredLen) : null;
  let chunks: Uint8Array[] | null = direct ? null : [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const nextTotal = total + value.byteLength;
      if (nextTotal > maxBytes) {
        await reader.cancel();
        return null;
      }
      if (direct) {
        if (nextTotal <= direct.byteLength) {
          direct.set(value, total);
        } else {
          chunks = [direct.subarray(0, total), value];
          direct = null;
        }
      } else {
        chunks!.push(value);
      }
      total = nextTotal;
    }
  } finally {
    reader.releaseLock();
  }

  if (direct) return total === direct.byteLength ? direct : direct.subarray(0, total);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks!) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function sanitizeMedia(
  kind: MediaKind,
  raw: Uint8Array,
): { mime: string; payload: Uint8Array } | { status: 415 | 502; message: string } {
  if (kind === 'video') {
    if (!isMp4Bytes(raw)) return { status: 415, message: 'Unsupported media type' };
    const clean = stripMp4Metadata(raw, true);
    return clean ? { mime: 'video/mp4', payload: clean } : { status: 502, message: 'Invalid MP4 stream' };
  }

  const mime = detectRasterMime(raw);
  if (mime === 'image/jpeg') {
    const clean = stripJpegMetadata(raw);
    return clean ? { mime, payload: clean } : { status: 502, message: 'Invalid JPEG stream' };
  }
  if (mime === 'image/png') {
    const clean = stripPngMetadata(raw);
    return clean ? { mime, payload: clean } : { status: 502, message: 'Invalid PNG stream' };
  }
  return { status: 415, message: 'Unsupported media type' };
}

function sliceBufferRange(
  request: Request,
  payload: Uint8Array,
  baseHeaders: Record<string, string>,
): Response {
  const rangeHeader = request.headers.get('Range');
  if (!rangeHeader) return new Response(payload, { status: 200, headers: baseHeaders });

  const parsed = parseByteRange(rangeHeader, payload.byteLength);
  if (parsed === 'ignore') return new Response(payload, { status: 200, headers: baseHeaders });
  if (parsed === 'invalid') {
    return new Response('Requested Range Not Satisfiable', {
      status: 416,
      headers: { 'Content-Range': `bytes */${payload.byteLength}` },
    });
  }

  const slice = payload.subarray(parsed.start, parsed.end + 1);
  return new Response(slice, {
    status: 206,
    headers: {
      ...baseHeaders,
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${parsed.start}-${parsed.end}/${payload.byteLength}`,
      'Content-Length': String(slice.byteLength),
    },
  });
}

function createSlicedRangeBody(
  body: ReadableStream<Uint8Array>,
  start: number,
  end: number,
  waitUntil?: (promise: Promise<unknown>) => void,
): ReadableStream<Uint8Array> {
  const rangeLength = end - start + 1;
  const FixedStreamCtor = (
    globalThis as typeof globalThis & {
      FixedLengthStream?: new (expectedLength: number) => TransformStream<Uint8Array, Uint8Array>;
    }
  ).FixedLengthStream;

  if (typeof FixedStreamCtor === 'function') {
    const fixed = new FixedStreamCtor(rangeLength);
    const writer = fixed.writable.getWriter();
    const reader = body.getReader();
    const pump = (async () => {
      let cursor = 0;
      let written = 0;
      try {
        while (written < rangeLength) {
          const { done, value } = await reader.read();
          if (done) {
            await writer.abort(new Error('Cached stream ended before requested range'));
            return;
          }
          if (!value || value.byteLength === 0) continue;
          const chunkStart = cursor;
          const chunkEnd = cursor + value.byteLength - 1;
          cursor += value.byteLength;
          if (chunkEnd < start) continue;

          const sliceStart = Math.max(0, start - chunkStart);
          const sliceEnd = Math.min(value.byteLength, end - chunkStart + 1);
          const slice = value.subarray(sliceStart, sliceEnd);
          await writer.write(slice);
          written += slice.byteLength;
        }
        await reader.cancel().catch(() => {});
        await writer.close();
      } catch (err) {
        await reader.cancel().catch(() => {});
        await writer.abort(err).catch(() => {});
      } finally {
        reader.releaseLock();
        writer.releaseLock();
      }
    })();
    if (typeof waitUntil === 'function') waitUntil(pump);
    else pump.catch(() => {});
    return fixed.readable;
  }

  const reader = body.getReader();
  let cursor = 0;
  let sent = 0;
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      reader.releaseLock();
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            release();
            if (sent < rangeLength) controller.error(new Error('Cached stream ended before requested range'));
            else controller.close();
            return;
          }
          if (!value || value.byteLength === 0) continue;
          const chunkStart = cursor;
          const chunkEnd = cursor + value.byteLength - 1;
          cursor += value.byteLength;
          if (chunkEnd < start) continue;

          const sliceStart = Math.max(0, start - chunkStart);
          const sliceEnd = Math.min(value.byteLength, end - chunkStart + 1);
          const slice = value.subarray(sliceStart, sliceEnd);
          sent += slice.byteLength;
          controller.enqueue(slice);

          if (chunkEnd >= end) {
            await reader.cancel().catch(() => {});
            release();
            controller.close();
          }
          return;
        }
      } catch (err) {
        release();
        controller.error(err);
      }
    },
    async cancel() {
      await reader.cancel().catch(() => {});
      release();
    },
  });
}

async function sliceCachedStreamRange(
  request: Request,
  cached: Response,
  clientHeaders: Headers,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  const rangeHeader = request.headers.get('Range');
  if (!rangeHeader) return new Response(cached.body, { status: cached.status, headers: clientHeaders });

  const declaredLen = Number(cached.headers.get('Content-Length') || 0);
  if (!Number.isSafeInteger(declaredLen) || declaredLen <= 0 || !cached.body) {
    const buf = new Uint8Array(await cached.arrayBuffer());
    return sliceBufferRange(request, buf, Object.fromEntries(clientHeaders.entries()));
  }

  const parsed = parseByteRange(rangeHeader, declaredLen);
  if (parsed === 'ignore') return new Response(cached.body, { status: cached.status, headers: clientHeaders });
  if (parsed === 'invalid') {
    await cached.body.cancel();
    return new Response('Requested Range Not Satisfiable', {
      status: 416,
      headers: { 'Content-Range': `bytes */${declaredLen}` },
    });
  }

  const { start, end } = parsed;
  const stream = createSlicedRangeBody(cached.body, start, end, waitUntil);
  clientHeaders.set('Accept-Ranges', 'bytes');
  clientHeaders.set('Content-Range', `bytes ${start}-${end}/${declaredLen}`);
  clientHeaders.set('Content-Length', String(end - start + 1));
  return new Response(stream, { status: 206, headers: clientHeaders });
}

function isExpectedCachedMedia(cached: Response, kind: MediaKind): boolean {
  if (cached.status !== 200) return false;
  const ct = cached.headers.get('Content-Type') ?? '';
  return kind === 'video' ? ct.startsWith('video/mp4') : ct === 'image/jpeg' || ct === 'image/png';
}

export const onRequestGet: PagesFunction<ICloudEnv> = async ({ request, params, env, waitUntil }) => {
  const photoGuid = typeof params.id === 'string' ? params.id : '';
  if (!PHOTO_GUID_RE.test(photoGuid)) return new Response('Invalid media identifier', { status: 400 });

  const rawKind = new URL(request.url).searchParams.get('kind');
  if (rawKind !== null && rawKind !== 'image' && rawKind !== 'video') {
    return new Response('Invalid media kind', { status: 400 });
  }
  const kind: MediaKind = rawKind === 'video' ? 'video' : 'image';

  const token = env.ICLOUD_ALBUM_TOKEN?.trim();
  if (!token) return new Response('Media service unavailable', { status: 503 });

  if (isCrossSiteHotlink(request) || !(await verifyMediaSignature(request, photoGuid, kind, token))) {
    return new Response('Forbidden', { status: 403 });
  }

  const cache = await getEdgeCache();
  const cacheKey = new Request(
    new URL(
      `/_internal/lately-media?v=2&t=${await tokenTag(token)}&id=${encodeURIComponent(photoGuid)}&kind=${kind}`,
      request.url,
    ).toString(),
    { method: 'GET' },
  );
  const cached = cache ? await cache.match(cacheKey) : undefined;
  if (cached && isExpectedCachedMedia(cached, kind)) {
    const clientHeaders = buildClientHeaders(cached.headers, MEDIA_CLIENT_CACHE);
    return kind === 'video'
      ? sliceCachedStreamRange(request, cached, clientHeaders, waitUntil)
      : new Response(cached.body, { status: cached.status, headers: clientHeaders });
  }
  if (cached) await cached.body?.cancel();

  let upstreamUrl: string | null;
  try {
    upstreamUrl = await resolveICloudMediaUrl(token, photoGuid, kind, request.url, waitUntil);
  } catch (err) {
    console.error('[api/media] album lookup failed:', { photoGuid, kind, err });
    return new Response('Upstream album lookup failed', { status: 502 });
  }
  if (!upstreamUrl) return new Response('Media not found', { status: 404 });

  const signal = AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS);
  let fetched: UpstreamResult;
  try {
    fetched = await fetchValidatedUpstream(upstreamUrl, signal);
    if (
      fetched.ok &&
      (fetched.res.status === 401 ||
        fetched.res.status === 403 ||
        fetched.res.status === 404 ||
        fetched.res.status === 410)
    ) {
      await fetched.res.body?.cancel();
      const freshUrl = await resolveICloudMediaUrl(token, photoGuid, kind, request.url, waitUntil, true);
      if (!freshUrl) return new Response('Media not found', { status: 404 });
      fetched = await fetchValidatedUpstream(freshUrl, signal);
    }
  } catch (err) {
    console.error('[api/media] upstream fetch failed:', { photoGuid, kind, err });
    return new Response('Upstream fetch failed', { status: 502 });
  }

  if (!fetched.ok) return new Response(fetched.message, { status: fetched.status });
  const upstream = fetched.res;
  if (!upstream.ok) {
    const status = upstream.status;
    await upstream.body?.cancel();
    console.error('[api/media] upstream non-ok response:', { photoGuid, kind, status });
    return new Response('Upstream media unavailable', { status: 502 });
  }

  const maxBytes = kind === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
  let raw: Uint8Array | null;
  try {
    raw = await readBoundedBytes(upstream, maxBytes);
  } catch (err) {
    console.error('[api/media] upstream body read failed:', { photoGuid, kind, err });
    return new Response('Upstream stream interrupted', { status: 502 });
  }
  if (!raw) return new Response('Media exceeds size limit', { status: 413 });

  const sanitized = sanitizeMedia(kind, raw);
  if ('status' in sanitized) {
    if (sanitized.status === 502) console.error('[api/media] rejected malformed media:', { photoGuid, kind });
    return new Response(sanitized.message, { status: sanitized.status });
  }

  const headers: Record<string, string> = {
    'Content-Type': sanitized.mime,
    'Content-Length': String(sanitized.payload.byteLength),
    'Cache-Control': MEDIA_CLIENT_CACHE,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
    ...(kind === 'video' ? { 'Accept-Ranges': 'bytes' } : {}),
  };

  await putEdgeCache(
    cache,
    cacheKey,
    new Response(sanitized.payload, { status: 200, headers }),
    MEDIA_EDGE_TTL_SEC,
    kind === 'video' ? undefined : waitUntil,
  );
  return kind === 'video'
    ? sliceBufferRange(request, sanitized.payload, headers)
    : new Response(sanitized.payload, { status: 200, headers });
};
