// File path normalization for object keys and directory prefixes. See PLAN.md §4.6.
import { HttpError } from '../errors.ts';

const MAX_PATH_LENGTH = 1024;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f]/;

function validationError(message: string): HttpError {
  return new HttpError(400, 'VALIDATION', message);
}

function checkCharacters(path: string): void {
  if (path.includes('\\')) {
    throw validationError('Path must not contain backslashes');
  }
  if (CONTROL_CHARS.test(path)) {
    throw validationError('Path must not contain control characters');
  }
}

function checkSegments(path: string): void {
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw validationError('Path contains an invalid segment');
    }
  }
}

/**
 * Normalize a blob object key. `raw` is already URL-decoded.
 * Strips leading '/', then rejects empty keys, backslashes, control chars
 * (\x00-\x1f), empty/'.'/'..' segments, trailing '/', and length > 1024.
 */
export function normalizeKey(raw: string): string {
  const key = raw.replace(/^\/+/, '');
  if (key === '') {
    throw validationError('Path must not be empty');
  }
  if (key.length > MAX_PATH_LENGTH) {
    throw validationError('Path is too long');
  }
  checkCharacters(key);
  if (key.endsWith('/')) {
    throw validationError('Object key must not end with "/"');
  }
  checkSegments(key);
  return key;
}

/**
 * Normalize a directory prefix. `raw` is already URL-decoded.
 * Like normalizeKey, but '' (root) is allowed and a trailing '/' is allowed.
 * Leading '/' is stripped. Any non-empty result ends with '/' (a missing
 * trailing slash is appended), so `media` and `media/` both normalize to
 * `media/`. Rejects backslashes, control chars (\x00-\x1f), empty/'.'/'..'
 * segments (ignoring the one allowed trailing slash), and length > 1024.
 */
export function normalizePrefix(raw: string): string {
  const prefix = raw.replace(/^\/+/, '');
  if (prefix === '') return '';
  if (prefix.length > MAX_PATH_LENGTH) {
    throw validationError('Path is too long');
  }
  checkCharacters(prefix);

  const trimmed = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  checkSegments(trimmed);

  const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`;
  if (normalized.length > MAX_PATH_LENGTH) {
    throw validationError('Path is too long');
  }
  return normalized;
}
