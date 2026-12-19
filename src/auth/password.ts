// PBKDF2 password hashing. See PLAN.md §4.7.

const ALGORITHM = 'pbkdf2-sha256';
const ITERATIONS = 100_000;
const SALT_BYTES = 16;
const HASH_BYTES = 32;

const encoder = new TextEncoder();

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

async function derive(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as unknown as BufferSource, iterations },
    key,
    HASH_BYTES * 8,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  if (typeof password !== 'string') {
    throw new TypeError('password must be a string');
  }
  const salt = new Uint8Array(SALT_BYTES);
  crypto.getRandomValues(salt);
  const derived = await derive(password, salt, ITERATIONS);
  return `${ALGORITHM}$${ITERATIONS}$${bytesToB64Url(salt)}$${bytesToB64Url(derived)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 4) return false;
  const [algorithm, iterationsRaw, saltRaw, hashRaw] = parts;
  if (algorithm !== ALGORITHM) return false;
  if (iterationsRaw === undefined || !/^[1-9][0-9]*$/.test(iterationsRaw)) return false;
  const iterations = Number(iterationsRaw);
  if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 10_000_000) {
    return false;
  }
  const salt = b64UrlToBytes(saltRaw ?? '');
  const expected = b64UrlToBytes(hashRaw ?? '');
  if (salt === null || expected === null) return false;
  if (salt.length !== SALT_BYTES || expected.length !== HASH_BYTES) return false;

  let actual: Uint8Array;
  try {
    actual = await derive(password, salt, iterations);
  } catch {
    return false;
  }
  return timingSafeEqual(actual, expected);
}
