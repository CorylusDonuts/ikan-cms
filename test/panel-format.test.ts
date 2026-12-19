import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../src/panel/lib/api.ts';
import { errorMessage, formatBytes, formatDate, truncate } from '../src/panel/lib/format.ts';

test('format: formatBytes', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1), '1 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(10240), '10 KB');
  assert.equal(formatBytes(1024 * 1024), '1 MB');
  assert.equal(formatBytes(1024 * 1024 * 1.25), '1.3 MB');
  assert.equal(formatBytes(1024 ** 3), '1 GB');
  assert.equal(formatBytes(-1), 'N/A');
  assert.equal(formatBytes(Number.NaN), 'N/A');
  assert.equal(formatBytes(Number.POSITIVE_INFINITY), 'N/A');
  assert.equal(formatBytes(null), 'N/A');
  assert.equal(formatBytes(undefined), 'N/A');
});

test('format: formatDate is tolerant of invalid input and formats UTC', () => {
  assert.equal(formatDate('1970-01-01T00:00:00Z'), '1970-01-01 00:00');
  assert.equal(formatDate('2026-12-19T11:47:00Z'), '2026-12-19 11:47');
  assert.equal(formatDate(new Date('2026-01-02T03:04:05Z')), '2026-01-02 03:04');
  assert.equal(formatDate(0), '1970-01-01 00:00');
  assert.equal(formatDate('not-a-date'), 'N/A');
  assert.equal(formatDate(''), 'N/A');
  assert.equal(formatDate(null), 'N/A');
  assert.equal(formatDate(undefined), 'N/A');
  assert.equal(formatDate(new Date('invalid')), 'N/A');
  assert.equal(formatDate(Number.NaN), 'N/A');
});

test('format: formatDate treats bare SQLite timestamps as UTC', () => {
  // Bare "YYYY-MM-DD HH:MM[:SS(.sss)]" timestamps are stored in UTC and must
  // format identically to their ISO-Z equivalents (TZ-independent).
  const iso = formatDate('2026-12-19T05:00:00Z');
  assert.equal(iso, '2026-12-19 05:00');
  assert.equal(formatDate('2026-12-19 05:00:00'), iso);
  assert.equal(formatDate('2026-12-19 05:00'), iso);
  assert.equal(formatDate('2026-12-19 05:00:00.000'), iso);
  assert.equal(formatDate('2026-12-19 05:00:00.456'), iso);
  assert.equal(formatDate('2026-12-19 23:59:59'), '2026-12-19 23:59');
  // ISO with explicit offset is honored (converted to UTC).
  assert.equal(formatDate('2026-12-19T12:00:00+07:00'), '2026-12-19 05:00');
  // Pure dates are parsed as UTC midnight.
  assert.equal(formatDate('2026-12-19'), '2026-12-19 00:00');
  // Invalid bare-ish strings still fall back.
  assert.equal(formatDate('2026-12-19 25:99:99'), 'N/A');
  assert.equal(formatDate('2026-13-40 00:00:00'), 'N/A');
});

test('format: truncate', () => {
  assert.equal(truncate('hello', 10), 'hello');
  assert.equal(truncate('hello', 5), 'hello');
  assert.equal(truncate('hello world', 8), 'hello w…');
  assert.equal(truncate('hello', 1), '…');
  assert.equal(truncate('hello', 0), '');
  assert.equal(truncate('hello', -3), '');
  assert.equal(truncate('hello world', 8, '...'), 'hello...');
  assert.equal(truncate('hello', 2, '...'), '..');
});

test('format: errorMessage', () => {
  assert.equal(errorMessage(new ApiError(403, 'FORBIDDEN', 'Permission denied')), 'Permission denied');
  assert.equal(errorMessage(new ApiError(500, 'INTERNAL', '')), 'INTERNAL');
  assert.equal(errorMessage(new ApiError(0, '', '')), 'Request failed');
  assert.equal(errorMessage(new Error('boom')), 'boom');
  assert.equal(errorMessage(new Error('')), 'Unexpected error');
  assert.equal(errorMessage('  plain text  '), 'plain text');
  assert.equal(errorMessage(''), 'Something went wrong');
  assert.equal(errorMessage({ message: 'object message' }), 'object message');
  assert.equal(errorMessage({}), 'Something went wrong');
  assert.equal(errorMessage(null), 'Something went wrong');
  assert.equal(errorMessage(undefined), 'Something went wrong');
  assert.equal(errorMessage(42), 'Something went wrong');
});
