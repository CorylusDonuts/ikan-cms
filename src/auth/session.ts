// HMAC-signed session tokens and cookie helpers. See PLAN.md §4.7.

export const SESSION_COOKIE = 'cms_session';

export type SessionPayload = { v: 1; u: string; r: string; exp: number };

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function bytesToB64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function b64UrlToBytes(value: string): Uint8Array | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const rem = value.length % 4;
  if (rem === 1) return null;
  const padded = value + (rem === 2 ? '==' : rem === 3 ? '=' : '');
  const standard = padded.replaceAll('-', '+').replaceAll('_', '/');
  let binary: string;
  try {
    binary = atob(standard);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

// `now` for the session helpers is in Unix seconds (matching `exp`), but large
// values (>= 1e11) are treated as JavaScript milliseconds (Date.now()) so
// callers can pass either form. Defaults to the current time.
function toUnixSeconds(now?: number): number {
  const value = now === undefined ? Date.now() : now;
  return value >= 1e11 ? Math.floor(value / 1000) : Math.floor(value);
}

async function hmacSha256(data: Uint8Array, secret: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, data as unknown as BufferSource);
  return new Uint8Array(signature);
}

export async function signSession(
  user: { u: string; r: string },
  secret: string,
  ttlSec: number,
  now?: number,
): Promise<string> {
  const payload: SessionPayload = {
    v: 1,
    u: user.u,
    r: user.r,
    exp: toUnixSeconds(now) + Math.floor(ttlSec),
  };
  const payloadPart = bytesToB64Url(encoder.encode(JSON.stringify(payload)));
  const signature = await hmacSha256(encoder.encode(payloadPart), secret);
  return `${payloadPart}.${bytesToB64Url(signature)}`;
}

export async function verifySession(
  token: string,
  secret: string,
  now?: number,
): Promise<SessionPayload | null> {
  if (typeof token !== 'string' || typeof secret !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadPart, signaturePart] = parts;
  if (payloadPart === undefined || signaturePart === undefined) return null;
  if (payloadPart.length === 0 || signaturePart.length === 0) return null;

  const providedSig = b64UrlToBytes(signaturePart);
  if (providedSig === null || providedSig.length !== 32) return null;
  const expectedSig = await hmacSha256(encoder.encode(payloadPart), secret);
  if (!timingSafeEqual(providedSig, expectedSig)) return null;

  const payloadBytes = b64UrlToBytes(payloadPart);
  if (payloadBytes === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(payloadBytes));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.v !== 1) return null;
  if (typeof record.u !== 'string' || typeof record.r !== 'string') return null;
  if (typeof record.exp !== 'number' || !Number.isFinite(record.exp)) return null;
  if (record.exp <= toUnixSeconds(now)) return null;
  return { v: 1, u: record.u, r: record.r, exp: record.exp };
}

export function serializeCookie(
  name: string,
  value: string,
  opts: { path: string; maxAge: number; secure?: boolean },
): string {
  const parts = [
    `${name}=${value}`,
    'HttpOnly',
    'SameSite=Lax',
    `Path=${opts.path}`,
    `Max-Age=${opts.maxAge}`,
  ];
  if (opts.secure !== false) parts.push('Secure');
  return parts.join('; ');
}

export function clearCookie(
  name: string,
  path: string,
  opts?: { secure?: boolean },
): string {
  return serializeCookie(name, '', { path, maxAge: 0, secure: opts?.secure });
}

export function parseCookies(header: string | null): Record<string, string> {
  const result: Record<string, string> = {};
  if (typeof header !== 'string' || header.length === 0) return result;
  for (const part of header.split(';')) {
    const segment = part.trim();
    if (segment.length === 0) continue;
    const eq = segment.indexOf('=');
    if (eq <= 0) continue;
    const name = segment.slice(0, eq).trim();
    if (name.length === 0) continue;
    let value = segment.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    try {
      value = decodeURIComponent(value);
    } catch {
      // Keep the raw value when it is not valid percent-encoding.
    }
    Object.defineProperty(result, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}
