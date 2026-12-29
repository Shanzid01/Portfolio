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

interface CloudKitField<T = unknown> {
  value?: T;
  type?: string;
}

interface CloudKitAssetValue {
  downloadURL?: string;
  size?: number;
}

interface CloudKitRecord {
  recordName: string;
  recordType: string;
  deleted?: boolean;
  fields?: Record<string, CloudKitField>;
}

interface CloudKitResolveResponse {
  results?: Array<{
    zoneID?: Record<string, unknown>;
    anonymousPublicAccess?: {
      token?: string;
      databasePartition?: string;
    };
  }>;
}

interface CloudKitQueryResponse {
  records?: CloudKitRecord[];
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

interface ParsedAlbumSource {
  mode: 'cloudkit' | 'sharedstreams';
  token: string;
}

export const PHOTO_GUID_RE = /^[A-Za-z0-9_-]{8,128}$/;

const CLOUDKIT_HOST_RE = /^(?:p\d+-)?ckdatabasews\.icloud\.com$/i;
const SHAREDSTREAMS_HOST_RE = /^(?:p\d+-)?sharedstreams\.icloud\.com$/i;
const ALBUM_TOKEN_RE = /^[A-Za-z0-9_-]{3,64}$/;
const VIDEO_KEY_RE = /^(\d+)p$/i;
const MAX_PARTITION_REDIRECTS = 2;
const MAX_VIDEO_DERIVATIVE_BYTES = 20 * 1024 * 1024;
const MAX_ALBUM_ITEMS = 50;
const ICLOUD_FETCH_TIMEOUT_MS = 8_000;
const MANIFEST_STALE_AFTER_MS = 60_000;
const MANIFEST_EDGE_TTL_SEC = 86_400;
const MANIFEST_EMPTY_TTL_SEC = 60;
const MANIFEST_REFRESH_LOCK_MS = 30_000;
const EDGE_CACHE_NAME = 'lately-internal-v1';
const refreshStartedAt = new Map<string, number>();
const CLOUDKIT_ROOT_HOST = 'ckdatabasews.icloud.com';
const CLOUDKIT_DB_PATH = '/database/1/com.apple.photos.cloud/production';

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

export function parseICloudAlbumSource(raw: string): ParsedAlbumSource | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    const host = url.hostname.toLowerCase();
    if (host === 'photos.icloud.com') {
      const segs = url.pathname.split('/').filter(Boolean);
      const token = segs[0] === 'shared' && segs[1] === 'album' ? (segs[2] ?? '') : '';
      return ALBUM_TOKEN_RE.test(token) ? { mode: 'cloudkit', token } : null;
    }
    if (host === 'icloud.com' || host === 'www.icloud.com') {
      const frag = url.hash.replace(/^#/, '').split(';')[0]?.trim() ?? '';
      return ALBUM_TOKEN_RE.test(frag) ? { mode: 'sharedstreams', token: frag } : null;
    }
    return null;
  }

  if (!ALBUM_TOKEN_RE.test(trimmed)) return null;
  return {
    mode: trimmed.length >= 22 ? 'cloudkit' : 'sharedstreams',
    token: trimmed,
  };
}

function isVideoPhoto(photo: ICloudPhoto): boolean {
  return photo.mediaAssetType?.toLowerCase() === 'video';
}

function isVideoItemType(itemType: string | undefined): boolean {
  if (!itemType) return false;
  const lower = itemType.toLowerCase();
  return lower.includes('movie') || lower.includes('video') || lower.includes('mpeg-4');
}

function fieldNumber(fields: Record<string, CloudKitField>, key: string): number {
  const raw = fields[key]?.value;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) ? n : 0;
}

function fieldString(fields: Record<string, CloudKitField>, key: string): string {
  const raw = fields[key]?.value;
  return typeof raw === 'string' ? raw : '';
}

function pickCloudKitAsset(
  fields: Record<string, CloudKitField>,
  prefix: string,
  filename: string,
  maxBytes?: number,
): { url: string; w: number; h: number; fileType: string; size: number } | null {
  const asset = fields[`${prefix}Res`]?.value as CloudKitAssetValue | undefined;
  const rawUrl = asset?.downloadURL;
  if (typeof rawUrl !== 'string' || !rawUrl) return null;

  const size = Number(asset?.size ?? fieldNumber(fields, `${prefix}FileSize`));
  if (maxBytes !== undefined && Number.isFinite(size) && size > maxBytes) return null;

  return {
    url: rawUrl.replaceAll('${f}', filename),
    w: fieldNumber(fields, `${prefix}Width`),
    h: fieldNumber(fields, `${prefix}Height`),
    fileType: fieldString(fields, `${prefix}FileType`),
    size: Number.isFinite(size) ? size : 0,
  };
}

function pickCloudKitImage(
  assetFields: Record<string, CloudKitField>,
  masterFields: Record<string, CloudKitField>,
) {
  for (const prefix of ['resJPEGMed', 'resJPEGFull']) {
    const assetCandidate = pickCloudKitAsset(assetFields, prefix, 'public.jpeg');
    if (assetCandidate) return assetCandidate;
    const masterCandidate = pickCloudKitAsset(masterFields, prefix, 'public.jpeg');
    if (masterCandidate) return masterCandidate;
  }
  return (
    pickCloudKitAsset(assetFields, 'resJPEGThumb', 'public.jpeg') ??
    pickCloudKitAsset(masterFields, 'resJPEGThumb', 'public.jpeg')
  );
}

function pickCloudKitVideo(masterFields: Record<string, CloudKitField>) {
  const prefixes = ['resVidMed', 'resVidLarge', 'resVidSmall'];
  const candidates = prefixes
    .map((prefix) => pickCloudKitAsset(masterFields, prefix, 'public.mp4', MAX_VIDEO_DERIVATIVE_BYTES))
    .filter((c): c is NonNullable<typeof c> => c !== null);

  if (!candidates.length) return null;
  const mp4 = candidates.find((c) => c.fileType.toLowerCase() === 'public.mpeg-4');
  return mp4 ?? candidates[0]!;
}

async function postCloudKitJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(ICLOUD_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`CloudKit request returned ${res.status}`);
  }
  return (await res.json()) as T;
}

function resolveCloudKitHost(rawPartition: string | undefined): string {
  if (!rawPartition) return CLOUDKIT_ROOT_HOST;
  let parsed: URL;
  try {
    parsed = new URL(rawPartition);
  } catch {
    throw new Error('Invalid CloudKit partition URL');
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.port !== '' ||
    !CLOUDKIT_HOST_RE.test(parsed.hostname)
  ) {
    throw new Error('Untrusted CloudKit partition host');
  }
  return parsed.hostname;
}

async function fetchCloudKitAlbumPhotos(token: string): Promise<ResolvedAlbumPhoto[]> {
  const encodedToken = encodeURIComponent(token);
  const resolveUrl = `https://${CLOUDKIT_ROOT_HOST}${CLOUDKIT_DB_PATH}/public/records/resolve?remapEnums=true&getCurrentSyncToken=true&sharing_url_key=${encodedToken}`;
  const resolveRes = await postCloudKitJson<CloudKitResolveResponse>(resolveUrl, {
    shortGUIDs: [{ value: token }],
  });

  const entry = resolveRes.results?.[0];
  const zoneID = entry?.zoneID;
  const authToken = entry?.anonymousPublicAccess?.token?.trim();
  if (!zoneID || !authToken) return [];

  const host = resolveCloudKitHost(entry?.anonymousPublicAccess?.databasePartition);
  const queryUrl =
    `https://${host}${CLOUDKIT_DB_PATH}/shared/records/query?remapEnums=true&getCurrentSyncToken=true` +
    `&sharing_url_key=${encodedToken}&publicAccessAuthToken=${encodeURIComponent(authToken)}`;

  const countRes = await postCloudKitJson<CloudKitQueryResponse>(queryUrl, {
    query: {
      recordType: 'HyperionIndexCountLookup',
      filterBy: [
        {
          fieldName: 'indexCountID',
          comparator: 'IN',
          fieldValue: { value: ['CPLAssetByAddedDate'], type: 'STRING_LIST' },
        },
      ],
    },
    zoneID,
  });

  const countFields = countRes.records?.[0]?.fields ?? {};
  const itemCount = fieldNumber(countFields, 'itemCount');
  if (itemCount <= 0) return [];

  const recordsRes = await postCloudKitJson<CloudKitQueryResponse>(queryUrl, {
    query: {
      recordType: 'CPLAssetAndMasterByAddedDate',
      filterBy: [
        {
          fieldName: 'direction',
          comparator: 'EQUALS',
          fieldValue: { value: 'DESCENDING', type: 'STRING' },
        },
        {
          fieldName: 'startRank',
          comparator: 'EQUALS',
          fieldValue: { value: Math.max(0, itemCount - 1), type: 'INT64' },
        },
      ],
    },
    resultsLimit: MAX_ALBUM_ITEMS * 2,
    zoneID,
  });

  const records = recordsRes.records ?? [];
  const masters = new Map<string, Record<string, CloudKitField>>();
  for (const rec of records) {
    if (rec.recordType === 'CPLMaster' && !rec.deleted && rec.fields) {
      masters.set(rec.recordName, rec.fields);
    }
  }

  const resolved: ResolvedAlbumPhoto[] = [];
  for (const rec of records) {
    if (rec.recordType !== 'CPLAsset' || rec.deleted || !rec.fields || !PHOTO_GUID_RE.test(rec.recordName)) continue;
    const af = rec.fields;
    if (fieldNumber(af, 'isHidden') === 1 || fieldNumber(af, 'trashReason') > 0) continue;

    const masterRef = (af.masterRef?.value as { recordName?: string } | undefined)?.recordName;
    const mf = masterRef ? (masters.get(masterRef) ?? {}) : {};

    const image = pickCloudKitImage(af, mf);
    if (!image) continue;

    const isVideo =
      fieldNumber(mf, 'dataClassType') === 2 ||
      isVideoItemType(fieldString(mf, 'itemType')) ||
      fieldNumber(af, 'duration') > 0;
    const video = isVideo ? pickCloudKitVideo(mf) : null;

    const rawTs =
      fieldNumber(af, 'assetDate') ||
      fieldNumber(mf, 'originalCreationDate') ||
      fieldNumber(af, 'addedDate');
    const candidateDt = rawTs > 0 ? new Date(rawTs) : null;
    const dt = candidateDt && !Number.isNaN(candidateDt.getTime()) ? candidateDt : new Date();
    const ts = dt.getTime();
    const date = DISPLAY_DATE_FMT.format(dt);
    const isoDate = ISO_DATE_FMT.format(dt);

    const w = image.w || fieldNumber(mf, 'resOriginalWidth') || 1200;
    const h = image.h || fieldNumber(mf, 'resOriginalHeight') || 1600;

    resolved.push({
      id: rec.recordName,
      imageUrl: image.url,
      ...(video ? { videoUrl: video.url } : {}),
      w,
      h,
      isoDate,
      date,
      ts,
      alt: video ? `Clip from ${date}` : `Personal photo from ${date}`,
    });
  }

  resolved.sort((a, b) => b.ts - a.ts);
  return resolved.slice(0, MAX_ALBUM_ITEMS);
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
    redirect: 'manual',
    signal: AbortSignal.timeout(ICLOUD_FETCH_TIMEOUT_MS),
  });

  if (res.status === 330) {
    const redirectHost = res.headers.get('X-Apple-MMe-Host')?.trim() ?? '';
    await res.body?.cancel();
    if (remainingRedirects > 0 && SHAREDSTREAMS_HOST_RE.test(redirectHost)) {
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

function parsePositiveDim(primary: unknown, secondary: unknown, fallback: number): number {
  for (const val of [primary, secondary]) {
    const n = Number(val);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback;
}

async function fetchSharedStreamsAlbumPhotos(token: string): Promise<ResolvedAlbumPhoto[]> {
  const { data: stream, host } = await postAppleJson<ICloudWebstream>(
    'p01-sharedstreams.icloud.com',
    token,
    'webstream',
    { streamCtag: null },
  );

  const photos = (stream.photos ?? [])
    .filter((p) => Boolean(p.photoGuid && PHOTO_GUID_RE.test(p.photoGuid) && p.derivatives))
    .map((photo) => {
      const parsed = new Date(photo.dateCreated || photo.batchDateCreated || '');
      return { photo, ts: Number.isNaN(parsed.getTime()) ? Date.now() : parsed.getTime() };
    })
    .sort((a, b) => b.ts - a.ts)
    .slice(0, MAX_ALBUM_ITEMS);
  if (!photos.length) return [];

  const { data: assetRes } = await postAppleJson<ICloudAssetUrls>(
    host,
    token,
    'webasseturls',
    { photoGuids: photos.map((entry) => entry.photo.photoGuid) },
  );

  const urlMap = assetRes.items ?? {};
  const resolved: ResolvedAlbumPhoto[] = [];

  for (const { photo, ts } of photos) {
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

    const dt = new Date(ts);
    const date = DISPLAY_DATE_FMT.format(dt);
    const isoDate = ISO_DATE_FMT.format(dt);

    const w = parsePositiveDim(poster.width, photo.width, 1200);
    const h = parsePositiveDim(poster.height, photo.height, 1600);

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

  return resolved;
}

export async function getEdgeCache(): Promise<Cache | null> {
  if (typeof caches === 'undefined') return null;
  if (typeof caches.open === 'function') {
    try {
      return await caches.open(EDGE_CACHE_NAME);
    } catch {}
  }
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
  headers.delete('X-Lately-Fetched-At');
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

export async function fetchICloudAlbumPhotos(rawToken: string): Promise<ResolvedAlbumPhoto[]> {
  const source = parseICloudAlbumSource(rawToken);
  if (!source) throw new Error('Invalid iCloud album token or URL');
  return source.mode === 'cloudkit'
    ? fetchCloudKitAlbumPhotos(source.token)
    : fetchSharedStreamsAlbumPhotos(source.token);
}

async function storeManifest(
  cache: Cache | null,
  key: Request | null,
  items: readonly ResolvedAlbumPhoto[],
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<void> {
  if (!cache || !key) return;
  const ttlSec = items.length ? MANIFEST_EDGE_TTL_SEC : MANIFEST_EMPTY_TTL_SEC;
  await putEdgeCache(
    cache,
    key,
    Response.json(items, { headers: { 'X-Lately-Fetched-At': String(Date.now()) } }),
    ttlSec,
    waitUntil,
  );
}

export async function getAlbumManifest(
  token: string,
  requestUrl: string,
  waitUntil?: (promise: Promise<unknown>) => void,
  forceRefresh = false,
  revalidate = false,
): Promise<ResolvedAlbumPhoto[]> {
  const cache = await getEdgeCache();
  const tag = cache ? await tokenTag(token) : '';
  const key = cache
    ? new Request(new URL(`/_internal/lately-manifest?v=2&t=${tag}`, requestUrl).toString(), {
        method: 'GET',
      })
    : null;

  if (!forceRefresh && cache && key) {
    const cached = await cache.match(key);
    if (cached && cached.status === 200) {
      const fetchedAt = Number(cached.headers.get('X-Lately-Fetched-At') || 0);
      try {
        const parsed = (await cached.json()) as ResolvedAlbumPhoto[];
        if (Array.isArray(parsed)) {
          const now = Date.now();
          const isStale = !Number.isFinite(fetchedAt) || now - fetchedAt >= MANIFEST_STALE_AFTER_MS;
          const activeSince = refreshStartedAt.get(tag) ?? 0;
          if (
            revalidate &&
            isStale &&
            typeof waitUntil === 'function' &&
            now - activeSince >= MANIFEST_REFRESH_LOCK_MS
          ) {
            refreshStartedAt.set(tag, now);
            waitUntil(
              fetchICloudAlbumPhotos(token)
                .then((fresh) => storeManifest(cache, key, fresh))
                .catch((err) => console.error('[lately-manifest] background refresh failed:', err))
                .finally(() => {
                  if (refreshStartedAt.get(tag) === now) refreshStartedAt.delete(tag);
                }),
            );
          }
          return parsed;
        }
      } catch {}
    } else if (cached) {
      await cached.body?.cancel();
    }
  }

  const items = await fetchICloudAlbumPhotos(token);
  await storeManifest(cache, key, items, waitUntil);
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
  const items = await getAlbumManifest(token, requestUrl, waitUntil, forceRefresh, false);
  const item = items.find((p) => p.id === photoGuid);
  if (!item) return null;
  return kind === 'video' ? (item.videoUrl ?? null) : item.imageUrl;
}
