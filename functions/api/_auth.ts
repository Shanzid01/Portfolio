import type { MediaKind } from './_icloud';

const MEDIA_SIG_TTL_SECONDS = 7200;
const MEDIA_SIG_BUCKET_SECONDS = 3600;
const textEncoder = new TextEncoder();

async function deriveHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    textEncoder.encode(`lately-media-v1:${secret}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function constantTimeEqual(a: string, b: string): boolean {
  const ba = textEncoder.encode(a);
  const bb = textEncoder.encode(b);
  if (ba.byteLength !== bb.byteLength) return false;
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (left: ArrayBufferView, right: ArrayBufferView) => boolean;
  };
  if (typeof subtle.timingSafeEqual === 'function') {
    return subtle.timingSafeEqual(ba, bb);
  }
  let diff = 0;
  for (let i = 0; i < ba.byteLength; i++) diff |= ba[i]! ^ bb[i]!;
  return diff === 0;
}

async function signWithKey(
  key: CryptoKey,
  photoGuid: string,
  kind: MediaKind,
  exp: number,
): Promise<string> {
  const raw = await crypto.subtle.sign('HMAC', key, textEncoder.encode(`${photoGuid}:${kind}:${exp}`));
  return toBase64Url(new Uint8Array(raw).subarray(0, 16));
}

function matchesOrigin(rawUrl: string | null, expectedOrigin: string): boolean {
  if (!rawUrl) return false;
  try {
    return new URL(rawUrl).origin === expectedOrigin;
  } catch {
    return false;
  }
}

export function isSameOriginApiRequest(request: Request): boolean {
  const reqOrigin = new URL(request.url).origin;
  const fetchSite = request.headers.get('Sec-Fetch-Site')?.toLowerCase();
  const fetchMode = request.headers.get('Sec-Fetch-Mode')?.toLowerCase();
  const referer = request.headers.get('Referer');

  if (fetchMode === 'navigate') return false;
  if (fetchSite) {
    return fetchSite === 'same-origin' && (!referer || matchesOrigin(referer, reqOrigin));
  }

  const origin = request.headers.get('Origin');
  return origin ? matchesOrigin(origin, reqOrigin) : matchesOrigin(referer, reqOrigin);
}

export function isCrossSiteHotlink(request: Request): boolean {
  const fetchSite = request.headers.get('Sec-Fetch-Site')?.toLowerCase();
  if (fetchSite) return fetchSite !== 'same-origin';
  const referer = request.headers.get('Referer');
  if (!referer) return false;
  return !matchesOrigin(referer, new URL(request.url).origin);
}

export async function createMediaSigner(
  secret: string,
): Promise<(photoGuid: string, kind: MediaKind, nowMs?: number) => Promise<string>> {
  const key = await deriveHmacKey(secret);
  return async (photoGuid: string, kind: MediaKind, nowMs = Date.now()): Promise<string> => {
    const nowSec = Math.floor(nowMs / 1000);
    const exp = Math.floor(nowSec / MEDIA_SIG_BUCKET_SECONDS) * MEDIA_SIG_BUCKET_SECONDS + MEDIA_SIG_TTL_SECONDS;
    const sig = await signWithKey(key, photoGuid, kind, exp);
    const params = new URLSearchParams();
    if (kind === 'video') params.set('kind', 'video');
    params.set('exp', String(exp));
    params.set('sig', sig);
    return `/api/media/${encodeURIComponent(photoGuid)}?${params.toString()}`;
  };
}

export async function signMediaPath(
  photoGuid: string,
  kind: MediaKind,
  secret: string,
  nowMs = Date.now(),
): Promise<string> {
  const sign = await createMediaSigner(secret);
  return sign(photoGuid, kind, nowMs);
}

export async function verifyMediaSignature(
  request: Request,
  photoGuid: string,
  kind: MediaKind,
  secret: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const params = new URL(request.url).searchParams;
  const rawExp = params.get('exp');
  const sig = params.get('sig');
  if (!rawExp || !sig || !/^\d{9,12}$/.test(rawExp)) return false;

  const exp = Number(rawExp);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(exp) || exp < nowSec || exp > nowSec + MEDIA_SIG_TTL_SECONDS + 300) {
    return false;
  }

  const key = await deriveHmacKey(secret);
  const expected = await signWithKey(key, photoGuid, kind, exp);
  return constantTimeEqual(sig, expected);
}
