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
  buildClientHeaders,
  getEdgeCache,
  putEdgeCache,
  resolveICloudMediaUrl,
  type ICloudEnv,
  type MediaKind,
} from '../_icloud';

const PHOTO_GUID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_BYTES = 20 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 2;
const MEDIA_EDGE_TTL_SEC = 604800;
const MEDIA_CLIENT_CACHE = 'private, max-age=3600';

async function fetchValidatedUpstream(initialUrl: string): Promise<Response | null> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    if (!isAllowedMediaUrl(currentUrl)) return null;
    const res = await fetch(currentUrl, { redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('Location');
      await res.body?.cancel();
      if (!location) return null;
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    return res;
  }
  return null;
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declaredLen = Number(res.headers.get('Content-Length') || 0);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await res.body?.cancel();
    return null;
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength <= maxBytes ? buf : null;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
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

async function sliceCachedStreamRange(
  request: Request,
  cached: Response,
  clientHeaders: Headers,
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
  const reader = cached.body.getReader();
  let cursor = 0;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        const chunkStart = cursor;
        const chunkEnd = cursor + value.byteLength - 1;
        cursor += value.byteLength;
        if (chunkEnd < start) continue;

        const sliceStart = Math.max(0, start - chunkStart);
        const sliceEnd = Math.min(value.byteLength, end - chunkStart + 1);
        controller.enqueue(value.subarray(sliceStart, sliceEnd));

        if (chunkEnd >= end) {
          await reader.cancel();
          controller.close();
        }
        return;
      }
    },
    async cancel() {
      await reader.cancel();
    },
  });

  clientHeaders.set('Accept-Ranges', 'bytes');
  clientHeaders.set('Content-Range', `bytes ${start}-${end}/${declaredLen}`);
  clientHeaders.set('Content-Length', String(end - start + 1));
  return new Response(stream, { status: 206, headers: clientHeaders });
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

  const cache = getEdgeCache();
  const cacheKey = new Request(
    new URL(`/_internal/lately-media?v=2&id=${encodeURIComponent(photoGuid)}&kind=${kind}`, request.url).toString(),
    { method: 'GET' },
  );
  const cached = cache ? await cache.match(cacheKey) : undefined;
  if (cached) {
    const clientHeaders = buildClientHeaders(cached.headers, MEDIA_CLIENT_CACHE);
    return kind === 'video'
      ? sliceCachedStreamRange(request, cached, clientHeaders)
      : new Response(cached.body, { status: cached.status, headers: clientHeaders });
  }

  let upstreamUrl: string | null;
  try {
    upstreamUrl = await resolveICloudMediaUrl(token, photoGuid, kind, request.url, waitUntil);
  } catch (err) {
    console.error('[api/media] album lookup failed:', { photoGuid, kind, err });
    return new Response('Upstream album lookup failed', { status: 502 });
  }
  if (!upstreamUrl) return new Response('Media not found', { status: 404 });

  let upstream: Response | null;
  try {
    upstream = await fetchValidatedUpstream(upstreamUrl);
    if (upstream && (upstream.status === 401 || upstream.status === 403 || upstream.status === 404)) {
      await upstream.body?.cancel();
      const freshUrl = await resolveICloudMediaUrl(token, photoGuid, kind, request.url, waitUntil, true);
      if (!freshUrl) return new Response('Media not found', { status: 404 });
      upstream = await fetchValidatedUpstream(freshUrl);
    }
  } catch (err) {
    console.error('[api/media] upstream fetch failed:', { photoGuid, kind, err });
    return new Response('Upstream fetch failed', { status: 502 });
  }

  if (!upstream) return new Response('Forbidden upstream target', { status: 403 });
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
    'Content-Security-Policy': "default-src 'none'; sandbox",
    ...(kind === 'video' ? { 'Accept-Ranges': 'bytes' } : {}),
  };

  await putEdgeCache(cache, cacheKey, new Response(sanitized.payload, { status: 200, headers }), MEDIA_EDGE_TTL_SEC, waitUntil);
  return kind === 'video'
    ? sliceBufferRange(request, sanitized.payload, headers)
    : new Response(sanitized.payload, { status: 200, headers });
};
