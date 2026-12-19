import test from 'node:test';
import assert from 'node:assert/strict';
import { ByteLru } from '../src/core/cache.ts';
import { createVersionRegistry } from '../src/core/versions.ts';

test('ByteLru computes JSON UTF-8 byte sizes and supports byte overrides', () => {
  const cache = new ByteLru<unknown>({ maxBytes: 1000 });
  cache.set('str', 'abc'); // JSON: "abc" = 5 bytes
  assert.equal(cache.stats().bytes, 5);
  cache.set('obj', { a: 1 }); // {"a":1} = 7 bytes
  assert.equal(cache.stats().bytes, 12);
  cache.set('unicode', 'é'); // JSON: "é" = 4 bytes UTF-8
  assert.equal(cache.stats().bytes, 16);
  cache.set('override', { ignored: true }, { bytes: 10 });
  assert.equal(cache.stats().bytes, 26);
  assert.equal(cache.stats().entries, 4);
  assert.equal(cache.get('override') !== undefined, true);

  // Overwriting adjusts bytes rather than double-counting.
  cache.set('str', 'abcd'); // "abcd" = 6 bytes
  assert.equal(cache.stats().bytes, 27);

  // JSON.stringify failure falls back to String(value).length * 2.
  const circular: { self?: unknown } = {};
  circular.self = circular;
  cache.set('circular', circular);
  assert.equal(cache.stats().bytes, 27 + '[object Object]'.length * 2);
});

test('ByteLru tracks hits, misses, delete and clear', () => {
  const cache = new ByteLru<string>({ maxBytes: 100 });
  assert.equal(cache.get('nope'), undefined);
  assert.equal(cache.stats().misses, 1);

  cache.set('a', 'one');
  assert.equal(cache.get('a'), 'one');
  assert.equal(cache.stats().hits, 1);
  assert.equal(cache.stats().entries, 1);

  assert.equal(cache.delete('a'), true);
  assert.equal(cache.delete('a'), false);
  assert.equal(cache.stats().entries, 0);
  assert.equal(cache.stats().bytes, 0);

  cache.set('b', 'two');
  cache.clear();
  assert.deepEqual(cache.stats(), { bytes: 0, entries: 0, hits: 1, misses: 1 });
});

test('ByteLru skips entries larger than maxBytes and keeps exact-fit entries', () => {
  const cache = new ByteLru<string>({ maxBytes: 10 });
  cache.set('big', 'abcdefghij'); // 12 bytes > 10
  assert.equal(cache.stats().entries, 0);
  assert.equal(cache.get('big'), undefined);

  cache.set('exact', '12345678'); // JSON: "12345678" = 10 bytes
  assert.equal(cache.stats().bytes, 10);
  assert.equal(cache.get('exact'), '12345678');

  cache.set('huge', 'x', { bytes: 1000 });
  assert.equal(cache.stats().entries, 1);
  assert.equal(cache.get('huge'), undefined);
});

test('ByteLru evicts least-recently-used entries under maxBytes', () => {
  const cache = new ByteLru<string>({ maxBytes: 12 });
  cache.set('a', '1'); // "1" = 3 bytes
  cache.set('b', '2'); // 3 bytes => 6
  cache.set('c', '3'); // 3 bytes => 9
  assert.equal(cache.get('a'), '1'); // refresh a
  cache.set('d', '4'); // 12 bytes total, all fit
  assert.equal(cache.stats().entries, 4);

  // Adding another 3 bytes exceeds 12; LRU is now b (a was refreshed).
  cache.set('e', '5');
  assert.equal(cache.stats().entries, 4);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), '1');
  assert.equal(cache.get('c'), '3');
  assert.equal(cache.get('d'), '4');
  assert.equal(cache.get('e'), '5');
});

test('ByteLru enforces maxEntries and default maxEntries is 10000', () => {
  const cache = new ByteLru<number>({ maxBytes: 1_000_000, maxEntries: 2 });
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1); // refresh a; b is LRU
  cache.set('c', 3);
  assert.equal(cache.stats().entries, 2);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('c'), 3);

  const big = new ByteLru<number>({ maxBytes: 1_000_000 });
  for (let i = 0; i < 10_005; i++) big.set(`k${i}`, i);
  assert.equal(big.stats().entries, 10_000);
});

test('ByteLru honours TTL via injected clock, on get and on set', () => {
  let clock = 1000;
  const cache = new ByteLru<string>({ maxBytes: 1000, ttlMs: 500, now: () => clock });
  cache.set('a', 'v');
  clock = 1499;
  assert.equal(cache.get('a'), 'v');
  clock = 1500; // now >= expiresAt
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.stats().entries, 0);
  assert.equal(cache.stats().bytes, 0);

  // Per-entry TTL overrides default.
  cache.set('b', 'v');
  cache.set('c', 'v', { ttlMs: 100 });
  clock = 1600; // c expired, b still valid (expires at 2000)
  assert.equal(cache.get('c'), undefined);
  assert.equal(cache.get('b'), 'v');

  // Re-setting refreshes expiry and bytes.
  cache.set('b', 'vv', { ttlMs: 1000 });
  clock = 2000;
  assert.equal(cache.get('b'), 'vv');
  assert.equal(cache.stats().hits, 3);
});

test('ByteLru without ttlMs never expires', () => {
  let clock = 0;
  const cache = new ByteLru<string>({ maxBytes: 1000, now: () => clock });
  cache.set('a', 'v');
  clock = 1_000_000_000;
  assert.equal(cache.get('a'), 'v');
});

test('VersionRegistry starts at 1, bumps per table, and resets', () => {
  const versions = createVersionRegistry();
  assert.equal(versions.get('users'), 1);
  versions.bump('users');
  assert.equal(versions.get('users'), 2);
  assert.equal(versions.get('posts'), 1);
  versions.bump('users');
  versions.bump('posts');
  assert.equal(versions.get('users'), 3);
  assert.equal(versions.get('posts'), 2);
  versions.reset();
  assert.equal(versions.get('users'), 1);
  assert.equal(versions.get('posts'), 1);
});

test('VersionRegistry normalizes table names case-insensitively', () => {
  const versions = createVersionRegistry();
  assert.equal(versions.get('posts'), 1);
  assert.equal(versions.get('POSTS'), 1);
  assert.equal(versions.get('Posts'), 1);

  versions.bump('Posts');
  assert.equal(versions.get('posts'), 2);
  assert.equal(versions.get('POSTS'), 2);
  assert.equal(versions.get('posts'), 2); // shared single counter

  versions.bump('posts');
  assert.equal(versions.get('POSTS'), 3);

  versions.bump('POSTS');
  versions.bump('PoStS');
  assert.equal(versions.get('posts'), 5);

  // Other tables remain independent.
  assert.equal(versions.get('pages'), 1);
  versions.bump('Pages');
  assert.equal(versions.get('pages'), 2);
  assert.equal(versions.get('posts'), 5);

  versions.reset();
  assert.equal(versions.get('posts'), 1);
  assert.equal(versions.get('POSTS'), 1);
  assert.equal(versions.get('pages'), 1);
});
