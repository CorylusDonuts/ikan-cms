import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../src/errors.ts';
import { normalizeKey, normalizePrefix } from '../src/files/paths.ts';

function assertValidation(fn: () => unknown, label: string): void {
  assert.throws(
    fn,
    (err: unknown) => {
      assert.ok(err instanceof HttpError, `${label}: expected HttpError`);
      assert.equal(err.status, 400, `${label}: status`);
      assert.equal(err.code, 'VALIDATION', `${label}: code`);
      return true;
    },
    label,
  );
}

test('normalizeKey: accepts simple and nested keys', () => {
  assert.equal(normalizeKey('file.txt'), 'file.txt');
  assert.equal(normalizeKey('a'), 'a');
  assert.equal(normalizeKey('a/b/c.txt'), 'a/b/c.txt');
  assert.equal(normalizeKey('media/2024/photo.jpg'), 'media/2024/photo.jpg');
  assert.equal(normalizeKey('.hidden'), '.hidden');
  assert.equal(normalizeKey('..file'), '..file');
  assert.equal(normalizeKey('...'), '...');
  assert.equal(normalizeKey('a b/c d.txt'), 'a b/c d.txt');
});

test('normalizeKey: strips leading slashes', () => {
  assert.equal(normalizeKey('/file.txt'), 'file.txt');
  assert.equal(normalizeKey('/a/b/c.txt'), 'a/b/c.txt');
  assert.equal(normalizeKey('///a/b'), 'a/b');
});

test('normalizeKey: allows unicode and special filename characters', () => {
  assert.equal(normalizeKey('日本語/ファイル.txt'), '日本語/ファイル.txt');
  assert.equal(normalizeKey('émoji/😀.png'), 'émoji/😀.png');
  assert.equal(normalizeKey('a/foo-bar_baz(1).json'), 'a/foo-bar_baz(1).json');
  assert.equal(normalizeKey('a/b%20literal.txt'), 'a/b%20literal.txt');
});

test('normalizeKey: rejects empty keys', () => {
  assertValidation(() => normalizeKey(''), 'empty');
  assertValidation(() => normalizeKey('/'), 'single slash');
  assertValidation(() => normalizeKey('///'), 'only slashes');
});

test('normalizeKey: rejects trailing slash', () => {
  assertValidation(() => normalizeKey('dir/'), 'trailing slash');
  assertValidation(() => normalizeKey('/dir/'), 'leading and trailing slash');
  assertValidation(() => normalizeKey('a/b/'), 'nested trailing slash');
});

test('normalizeKey: rejects backslash and control characters', () => {
  assertValidation(() => normalizeKey('a\\b'), 'backslash');
  assertValidation(() => normalizeKey('\\'), 'only backslash');
  assertValidation(() => normalizeKey('a/b\\c'), 'nested backslash');
  for (let code = 0x00; code <= 0x1f; code++) {
    const ch = String.fromCharCode(code);
    assertValidation(() => normalizeKey(`a${ch}b`), `control 0x${code.toString(16)}`);
    assertValidation(() => normalizeKey(`${ch}ab`), `leading control 0x${code.toString(16)}`);
    assertValidation(() => normalizeKey(`ab${ch}`), `trailing control 0x${code.toString(16)}`);
  }
});

test('normalizeKey: rejects empty, "." and ".." segments', () => {
  assertValidation(() => normalizeKey('a//b'), 'empty middle segment');
  assertValidation(() => normalizeKey('a///b'), 'multiple empty middle segments');
  assertValidation(() => normalizeKey('.'), 'dot');
  assertValidation(() => normalizeKey('./a'), 'leading dot segment');
  assertValidation(() => normalizeKey('a/.'), 'trailing dot segment');
  assertValidation(() => normalizeKey('a/./b'), 'middle dot segment');
  assertValidation(() => normalizeKey('..'), 'dot-dot');
  assertValidation(() => normalizeKey('../a'), 'leading dot-dot segment');
  assertValidation(() => normalizeKey('a/..'), 'trailing dot-dot segment');
  assertValidation(() => normalizeKey('a/../b'), 'middle dot-dot segment');
  assertValidation(() => normalizeKey('/a/./../b'), 'combined leading slash and dot segments');
});

test('normalizeKey: enforces the 1024 character limit on the normalized key', () => {
  assert.equal(normalizeKey('a'.repeat(1024)), 'a'.repeat(1024));
  assertValidation(() => normalizeKey('a'.repeat(1025)), 'too long');
  assertValidation(() => normalizeKey('/' + 'a'.repeat(1025)), 'too long after leading slash');
  assert.equal(normalizeKey('/' + 'a'.repeat(1024)), 'a'.repeat(1024));
  // Limit applies to the whole normalized path, including separators.
  assert.equal(normalizeKey('a'.repeat(512) + '/' + 'b'.repeat(511)), 'a'.repeat(512) + '/' + 'b'.repeat(511));
  assertValidation(
    () => normalizeKey('a'.repeat(512) + '/' + 'b'.repeat(512)),
    'too long with separator',
  );
});

test('normalizePrefix: root is empty string', () => {
  assert.equal(normalizePrefix(''), '');
  assert.equal(normalizePrefix('/'), '');
  assert.equal(normalizePrefix('///'), '');
});

test('normalizePrefix: strips leading slash and appends a trailing slash when missing', () => {
  assert.equal(normalizePrefix('media'), 'media/');
  assert.equal(normalizePrefix('/media'), 'media/');
  assert.equal(normalizePrefix('media/'), 'media/');
  assert.equal(normalizePrefix('media/public'), 'media/public/');
  assert.equal(normalizePrefix('/media/public/'), 'media/public/');
  assert.equal(normalizePrefix('///media/public'), 'media/public/');
  assert.equal(normalizePrefix('media/public/'), 'media/public/');
  assert.equal(normalizePrefix('日本語/画像'), '日本語/画像/');
  assert.equal(normalizePrefix('.hidden'), '.hidden/');
  assert.equal(normalizePrefix('..file'), '..file/');
  assert.equal(normalizePrefix('...'), '.../');
  assert.equal(normalizePrefix('a b'), 'a b/');
});

test('normalizePrefix: rejects dot and dot-dot segments', () => {
  assertValidation(() => normalizePrefix('.'), 'dot');
  assertValidation(() => normalizePrefix('./'), 'dot slash');
  assertValidation(() => normalizePrefix('./a'), 'leading dot segment');
  assertValidation(() => normalizePrefix('a/.'), 'trailing dot segment');
  assertValidation(() => normalizePrefix('a/./'), 'trailing dot segment with slash');
  assertValidation(() => normalizePrefix('a/./b'), 'middle dot segment');
  assertValidation(() => normalizePrefix('..'), 'dot-dot');
  assertValidation(() => normalizePrefix('../'), 'dot-dot slash');
  assertValidation(() => normalizePrefix('../a'), 'leading dot-dot segment');
  assertValidation(() => normalizePrefix('a/..'), 'trailing dot-dot segment');
  assertValidation(() => normalizePrefix('a/../'), 'trailing dot-dot segment with slash');
  assertValidation(() => normalizePrefix('a/../b'), 'middle dot-dot segment');
  assertValidation(() => normalizePrefix('/a/../b'), 'leading slash and dot-dot');
});

test('normalizePrefix: rejects empty segments including double trailing slashes', () => {
  assertValidation(() => normalizePrefix('a//b'), 'empty middle segment');
  assertValidation(() => normalizePrefix('a//'), 'double trailing slash');
  assertValidation(() => normalizePrefix('a/b//'), 'nested double trailing slash');
  assertValidation(() => normalizePrefix('/a//b'), 'leading slash empty segment');
});

test('normalizePrefix: rejects backslash and control characters', () => {
  assertValidation(() => normalizePrefix('a\\b'), 'backslash');
  assertValidation(() => normalizePrefix('media\\'), 'trailing backslash');
  for (let code = 0x00; code <= 0x1f; code++) {
    const ch = String.fromCharCode(code);
    assertValidation(() => normalizePrefix(`a${ch}b`), `control 0x${code.toString(16)}`);
    assertValidation(() => normalizePrefix(`a/${ch}b/`), `control 0x${code.toString(16)} in folder`);
  }
});

test('normalizePrefix: enforces the 1024 character limit on the normalized prefix', () => {
  // 1023 chars + appended '/' = 1024.
  assert.equal(normalizePrefix('a'.repeat(1023)), 'a'.repeat(1023) + '/');
  assert.equal(normalizePrefix('a'.repeat(1022) + '/'), 'a'.repeat(1022) + '/');
  // 1024 chars + appended '/' = 1025 => rejected.
  assertValidation(() => normalizePrefix('a'.repeat(1024)), 'must append trailing slash over limit');
  assertValidation(() => normalizePrefix('a'.repeat(1024) + '/'), 'trailing slash over limit');
  assertValidation(() => normalizePrefix('/' + 'a'.repeat(1024)), 'over limit after leading slash');
  assert.equal(normalizePrefix('/' + 'a'.repeat(1022)), 'a'.repeat(1022) + '/');
});
