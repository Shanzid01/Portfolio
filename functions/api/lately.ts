import { createMediaSigner, isSameOriginApiRequest } from './_auth';
import { getAlbumManifest, type ICloudEnv } from './_icloud';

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

  try {
    const photos = await getAlbumManifest(token, request.url, waitUntil, false, true);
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

    return Response.json(
      { source: 'icloud', items },
      { headers: { 'Cache-Control': items.length ? FEED_CLIENT_CACHE : 'private, max-age=300' } },
    );
  } catch (err) {
    console.error('[api/lately] iCloud fetch failed:', err);
    return Response.json(
      { source: 'fallback', items: [] },
      { status: 200, headers: { 'Cache-Control': 'private, max-age=60' } },
    );
  }
};
