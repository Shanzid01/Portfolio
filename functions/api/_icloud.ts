export interface ICloudEnv {
  ICLOUD_ALBUM_TOKEN?: string;
}

export interface ICloudDerivative {
  checksum: string;
  fileSize?: string | number;
  width?: string | number;
  height?: string | number;
}

export interface ICloudPhoto {
  photoGuid: string;
  mediaAssetType?: string;
  dateCreated?: string;
  batchDateCreated?: string;
  caption?: string;
  width?: number;
  height?: number;
  derivatives?: Record<string, ICloudDerivative>;
}

interface ICloudWebstream {
  photos?: ICloudPhoto[];
}

interface ICloudAssetUrls {
  items?: Record<string, { url_location: string; url_path: string }>;
}

export interface ResolvedAlbumPhoto {
  id: string;
  imageUrl: string;
  videoUrl?: string;
  w: number;
  h: number;
  isoDate: string;
  date: string;
  ts: number;
  alt: string;
}

export type MediaKind = 'image' | 'video';

const ICLOUD_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.icloud\.com$/i;
const VIDEO_KEY_RE = /^(\d+)p$/i;
const MAX_PARTITION_REDIRECTS = 2;
const MAX_VIDEO_DERIVATIVE_BYTES = 20 * 1024 * 1024;
const MANIFEST_CACHE_TTL_SEC = 600;

const DISPLAY_DATE_FMT = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'America/Toronto',
});

const ISO_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  timeZone: 'America/Toronto',
});

function isVideoPhoto(photo: ICloudPhoto): boolean {
  return photo.mediaAssetType?.toLowerCase() === 'video';
}

async function postAppleJson<T>(
  host: string,
  token: string,
  endpoint: string,
  body: unknown,
  remainingRedirects = MAX_PARTITION_REDIRECTS,
): Promise<{ data: T; host: string }> {
  const url = `https://${host}/${encodeURIComponent(token)}/sharedstreams/${endpoint}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify(body),
  });

  if (res.status === 330) {
    const redirectHost = res.headers.get('X-Apple-MMe-Host')?.trim() ?? '';
    await res.body?.cancel();
    if (remainingRedirects > 0 && ICLOUD_HOST_RE.test(redirectHost)) {
      return postAppleJson<T>(redirectHost, token, endpoint, body, remainingRedirects - 1);
    }
    throw new Error(`iCloud ${endpoint} redirect rejected or limit exceeded`);
  }

  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`iCloud ${endpoint} returned ${res.status}`);
  }

  return { data: (await res.json()) as T, host };
}

function pickBestImageDerivative(
  derivatives: Record<string, ICloudDerivative>,
): ICloudDerivative | null {
  const entries = Object.entries(derivatives)
    .filter(([key, d]) => {
      if (!d?.checksum) return false;
      const lower = key.toLowerCase();
      return !lower.includes('poster') && !lower.endsWith('p');
    })
    .map(([, d]) => d);

  if (!entries.length) return null;

  const sized = entries
    .map((d) => ({ d, width: Number(d.width || 0) }))
    .filter((entry) => Number.isFinite(entry.width) && entry.width > 0);
  if (!sized.length) return entries[0]!;

  sized.sort((a, b) => a.width - b.width);
  const inRange = sized.filter((e) => e.width >= 1000 && e.width <= 2048);
  if (inRange.length) return inRange[inRange.length - 1]!.d;

  const atLeast1000 = sized.find((e) => e.width >= 1000);
  return atLeast1000 ? atLeast1000.d : sized[sized.length - 1]!.d;
}

function pickVideoPosterDerivative(
  derivatives: Record<string, ICloudDerivative>,
): ICloudDerivative | null {
  const posterEntries = Object.entries(derivatives)
    .filter(([key, d]) => Boolean(d?.checksum) && key.toLowerCase().includes('poster'))
    .map(([, d]) => d);

  if (posterEntries.length) {
    posterEntries.sort((a, b) => Number(b.width || 0) - Number(a.width || 0));
    return posterEntries[0]!;
  }

  return pickBestImageDerivative(derivatives);
}

function pickBestVideoDerivative(
  derivatives: Record<string, ICloudDerivative>,
): ICloudDerivative | null {
  const candidates = Object.entries(derivatives)
    .filter(([key, d]) => {
      if (!d?.checksum) return false;
      const lower = key.toLowerCase();
      if (lower.includes('poster')) return false;
      const bytes = Number(d.fileSize || 0);
      if (Number.isFinite(bytes) && bytes > MAX_VIDEO_DERIVATIVE_BYTES) return false;
      return VIDEO_KEY_RE.test(key) || lower.includes('video') || lower === 'mobile';
    })
    .map(([key, d]) => {
      const m = VIDEO_KEY_RE.exec(key);
      const tier = m ? Number(m[1]) : Number(d.height || d.width || 0);
      return { d, tier: Number.isFinite(tier) && tier > 0 ? tier : 0 };
    });

  if (!candidates.length) return null;

  const compact = candidates.filter((c) => c.tier > 0 && c.tier <= 720).sort((a, b) => b.tier - a.tier);
  if (compact.length) return compact[0]!.d;

  const sized = candidates.filter((c) => c.tier > 0).sort((a, b) => a.tier - b.tier);
  return sized.length ? sized[0]!.d : candidates[0]!.d;
}

export function getEdgeCache(): Cache | null {
  if (typeof caches === 'undefined') return null;
  const cfCaches = caches as CacheStorage & { default?: Cache };
  return cfCaches.default ?? null;
}

export async function tokenTag(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest).subarray(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function buildClientHeaders(source: Headers, cacheControl: string): Headers {
  const headers = new Headers(source);
  headers.set('Cache-Control', cacheControl);
  headers.delete('Age');
  headers.delete('CF-Cache-Status');
  return headers;
}

export async function putEdgeCache(
  cache: Cache | null,
  key: Request,
  response: Response,
  maxAgeSec: number,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<void> {
  if (!cache) return;
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', `public, max-age=${maxAgeSec}`);
  const putTask = cache
    .put(key, new Response(response.body, { status: response.status, headers }))
    .catch((err) => console.error('[edge-cache] put failed:', err));
  if (typeof waitUntil === 'function') waitUntil(putTask);
  else await putTask;
}

export async function fetchICloudAlbumPhotos(token: string): Promise<ResolvedAlbumPhoto[]> {
  const { data: stream, host } = await postAppleJson<ICloudWebstream>(
    'p01-sharedstreams.icloud.com',
    token,
    'webstream',
    { streamCtag: null },
  );

  const photos = (stream.photos ?? []).filter((p) => Boolean(p.photoGuid && p.derivatives));
  if (!photos.length) return [];

  const { data: assetRes } = await postAppleJson<ICloudAssetUrls>(
    host,
    token,
    'webasseturls',
    { photoGuids: photos.map((p) => p.photoGuid) },
  );

  const urlMap = assetRes.items ?? {};
  const resolved: ResolvedAlbumPhoto[] = [];

  for (const photo of photos) {
    const isVideo = isVideoPhoto(photo);
    const poster = isVideo
      ? pickVideoPosterDerivative(photo.derivatives ?? {})
      : pickBestImageDerivative(photo.derivatives ?? {});
    if (!poster) continue;

    const posterLoc = urlMap[poster.checksum];
    if (!posterLoc?.url_location || !posterLoc.url_path) continue;

    const videoDeriv = isVideo ? pickBestVideoDerivative(photo.derivatives ?? {}) : null;
    const videoLoc = videoDeriv ? urlMap[videoDeriv.checksum] : undefined;
    const videoUrl =
      videoLoc?.url_location && videoLoc.url_path
        ? `https://${videoLoc.url_location}${videoLoc.url_path}`
        : undefined;

    const rawDate = photo.dateCreated || photo.batchDateCreated || '';
    const parsed = new Date(rawDate);
    const ts = Number.isNaN(parsed.getTime()) ? Date.now() : parsed.getTime();
    const dt = new Date(ts);
    const date = DISPLAY_DATE_FMT.format(dt);
    const isoDate = ISO_DATE_FMT.format(dt);

    const w = Number(poster.width || photo.width || 1200);
    const h = Number(poster.height || photo.height || 1600);

    resolved.push({
      id: photo.photoGuid,
      imageUrl: `https://${posterLoc.url_location}${posterLoc.url_path}`,
      ...(videoUrl ? { videoUrl } : {}),
      w,
      h,
      isoDate,
      date,
      ts,
      alt: photo.caption?.trim() || (videoUrl ? `Clip from ${date}` : `Personal photo from ${date}`),
    });
  }

  resolved.sort((a, b) => b.ts - a.ts);
  return resolved;
}

export async function getAlbumManifest(
  token: string,
  requestUrl: string,
  waitUntil?: (promise: Promise<unknown>) => void,
  forceRefresh = false,
): Promise<ResolvedAlbumPhoto[]> {
  const cache = getEdgeCache();
  const key = cache
    ? new Request(new URL(`/_internal/lately-manifest?v=1&t=${await tokenTag(token)}`, requestUrl).toString(), {
        method: 'GET',
      })
    : null;

  if (!forceRefresh && cache && key) {
    const cached = await cache.match(key);
    if (cached) {
      try {
        const parsed = (await cached.json()) as ResolvedAlbumPhoto[];
        if (Array.isArray(parsed)) return parsed;
      } catch {}
    }
  }

  const items = await fetchICloudAlbumPhotos(token);
  if (cache && key && items.length) {
    await putEdgeCache(cache, key, Response.json(items), MANIFEST_CACHE_TTL_SEC, waitUntil);
  }
  return items;
}

export async function resolveICloudMediaUrl(
  token: string,
  photoGuid: string,
  kind: MediaKind,
  requestUrl: string,
  waitUntil?: (promise: Promise<unknown>) => void,
  forceRefresh = false,
): Promise<string | null> {
  const items = await getAlbumManifest(token, requestUrl, waitUntil, forceRefresh);
  const item = items.find((p) => p.id === photoGuid);
  if (!item) return null;
  return kind === 'video' ? (item.videoUrl ?? null) : item.imageUrl;
}
