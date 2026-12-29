import { createMediaSigner, isSameOriginApiRequest } from './_auth';
import {
  buildClientHeaders,
  getAlbumManifest,
  getEdgeCache,
  putEdgeCache,
  tokenTag,
  type ICloudEnv,
} from './_icloud';

const FEED_EDGE_TTL_SEC = 60;
const FEED_CLIENT_CACHE = 'private, max-age=30';

export const onRequestGet: PagesFunction<ICloudEnv> = async ({ request, env, waitUntil }) => {
  if (!isSameOriginApiRequest(request)) {
    return new Response('Forbidden', { status: 403 });
  }

  const token = env.ICLOUD_ALBUM_TOKEN?.trim();
  if (!token) {
    return Response.json(
      { source: 'fallback', items: [] },
      { headers: { 'Cache-Control': 'private, max-age=300' } },
    );
  }

  const cache = await getEdgeCache();
  const cacheKey = cache
    ? new Request(new URL(`/_internal/lately-feed?v=1&t=${await tokenTag(token)}`, request.url).toString(), {
        method: 'GET',
      })
    : null;
  const cached = cache && cacheKey ? await cache.match(cacheKey) : undefined;
  if (cached && cached.status === 200 && cached.headers.get('Content-Type')?.includes('application/json')) {
    return new Response(cached.body, {
      status: cached.status,
      headers: buildClientHeaders(cached.headers, FEED_CLIENT_CACHE),
    });
  }
  if (cached) await cached.body?.cancel();

  try {
    const photos = await getAlbumManifest(token, request.url, waitUntil);
    const sign = await createMediaSigner(token);
    const now = Date.now();
    const items = await Promise.all(
      photos.map(async (photo) => {
        const src = await sign(photo.id, 'image', now);
        const videoSrc = photo.videoUrl ? await sign(photo.id, 'video', now) : undefined;
        return {
          id: photo.id,
          src,
          ...(videoSrc ? { videoSrc } : {}),
          w: photo.w,
          h: photo.h,
          isoDate: photo.isoDate,
          date: photo.date,
          ts: photo.ts,
          alt: photo.alt,
        };
      }),
    );

    const response = Response.json(
      { source: 'icloud', items },
      { headers: { 'Cache-Control': items.length ? FEED_CLIENT_CACHE : 'private, max-age=300' } },
    );
    if (cacheKey && items.length) {
      await putEdgeCache(cache, cacheKey, response.clone(), FEED_EDGE_TTL_SEC, waitUntil);
    }
    return response;
  } catch (err) {
    console.error('[api/lately] iCloud fetch failed:', err);
    return Response.json(
      { source: 'fallback', items: [] },
      { status: 200, headers: { 'Cache-Control': 'private, max-age=60' } },
    );
  }
};
