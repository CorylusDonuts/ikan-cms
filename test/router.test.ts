import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RouteDef, RouteMatch } from '../src/http/router.ts';
import { matchRoute } from '../src/http/router.ts';

function route(
  method: RouteDef['method'],
  segments: string[],
  label = '',
): RouteDef {
  return {
    method,
    segments,
    handler: () => new Response(label || `${method} ${segments.join('/')}`),
  };
}

function assertMatched(match: RouteMatch, expectedRoute: RouteDef, expectedParams: Record<string, string>): void {
  assert.equal(match.kind, 'matched');
  if (match.kind !== 'matched') return;
  assert.equal(match.route, expectedRoute);
  assert.deepEqual(match.params, expectedParams);
}

test('router: static route matching at root and nested paths', () => {
  const root = route('GET', []);
  const schema = route('GET', ['schema']);
  const login = route('POST', ['auth', 'login']);
  const routes = [root, schema, login];

  assertMatched(matchRoute(routes, 'GET', ''), root, {});
  assertMatched(matchRoute(routes, 'GET', 'schema'), schema, {});
  assertMatched(matchRoute(routes, 'POST', 'auth/login'), login, {});

  assert.deepEqual(matchRoute(routes, 'GET', 'auth'), { kind: 'no_match' });
  assert.deepEqual(matchRoute(routes, 'GET', 'auth/login'), { kind: 'method_not_allowed', allowed: ['POST'] });
  assert.deepEqual(matchRoute(routes, 'GET', 'schemas'), { kind: 'no_match' });
});

test('router: :param captures one non-empty segment', () => {
  const itemList = route('GET', ['items', ':table']);
  const itemOne = route('GET', ['items', ':table', ':pk']);
  const routes = [itemList, itemOne];

  assertMatched(matchRoute(routes, 'GET', 'items/posts'), itemList, { table: 'posts' });
  assertMatched(matchRoute(routes, 'GET', 'items/posts/42'), itemOne, { table: 'posts', pk: '42' });
  assert.deepEqual(matchRoute(routes, 'GET', 'items'), { kind: 'no_match' });
  assert.deepEqual(matchRoute(routes, 'GET', 'items/posts/42/extra'), { kind: 'no_match' });
});

test('router: percent-decoding of params and static segments; invalid encoding -> no_match', () => {
  const item = route('GET', ['items', ':table', ':pk']);
  const routes = [item];

  assertMatched(matchRoute(routes, 'GET', 'items/a%20b/c%2Fd'), item, { table: 'a b', pk: 'c/d' });
  assertMatched(matchRoute(routes, 'GET', 'items/%E2%9C%93/x'), item, { table: '✓', pk: 'x' });

  assert.deepEqual(matchRoute(routes, 'GET', 'items/%E0%A4%A/x'), { kind: 'no_match' });
  assert.deepEqual(matchRoute(routes, 'GET', 'items/posts/%E0%A4%A'), { kind: 'no_match' });
  // Invalid encoding anywhere in the path, even in unmatched tail segments.
  const staticRoute = route('GET', ['schema']);
  assert.deepEqual(matchRoute([staticRoute], 'GET', 'schema/%E0%A4%A'), { kind: 'no_match' });
});

test('router: trailing slash yields an empty segment and does not match :param', () => {
  const item = route('GET', ['items', ':table']);
  const routes = [item];

  assert.deepEqual(matchRoute(routes, 'GET', 'items/'), { kind: 'no_match' });
  assert.deepEqual(matchRoute(routes, 'GET', 'items//'), { kind: 'no_match' });
  // Empty segment between static segments also fails.
  const nested = route('GET', ['items', ':table', 'columns']);
  assert.deepEqual(matchRoute([nested], 'GET', 'items//columns'), { kind: 'no_match' });
  assertMatched(matchRoute([nested], 'GET', 'items/posts/columns'), nested, { table: 'posts' });

  // Static trailing empty route segment requires the trailing slash.
  const trailing = route('GET', ['items', '']);
  assertMatched(matchRoute([trailing], 'GET', 'items/'), trailing, {});
  assert.deepEqual(matchRoute([trailing], 'GET', 'items'), { kind: 'no_match' });
});

test('router: catch-all captures nested path, decoded, under key "key"', () => {
  const files = route('GET', ['files', '*']);
  const routes = [files];

  assertMatched(matchRoute(routes, 'GET', 'files/a/b/c.txt'), files, { key: 'a/b/c.txt' });
  assertMatched(matchRoute(routes, 'GET', 'files/a%20b/c%2Fd.txt'), files, { key: 'a b/c/d.txt' });
  assertMatched(matchRoute(routes, 'GET', 'files/'), files, { key: '' });

  // Catch-all matches zero remaining segments too.
  assertMatched(matchRoute(routes, 'GET', 'files'), files, { key: '' });

  // Root catch-all.
  const rootCatch = route('GET', ['*']);
  assertMatched(matchRoute([rootCatch], 'GET', 'anything/at/all'), rootCatch, { key: 'anything/at/all' });
  assertMatched(matchRoute([rootCatch], 'GET', ''), rootCatch, { key: '' });

  // Prefix must still match.
  assert.deepEqual(matchRoute(routes, 'GET', 'file/a.txt'), { kind: 'no_match' });
  assert.deepEqual(matchRoute(routes, 'GET', 'other/files'), { kind: 'no_match' });
});

test('router: two-pass matching prefers static/param routes over catch-all regardless of registration order', () => {
  const wildcard = route('GET', ['*'], 'wild');
  const items = route('GET', ['items', ':table'], 'items');
  const files = route('GET', ['files', '*'], 'files');

  // Wildcard registered FIRST; non-wildcard still wins.
  assertMatched(matchRoute([wildcard, items], 'GET', 'items/posts'), items, { table: 'posts' });
  assertMatched(matchRoute([wildcard, items], 'GET', 'unknown/path'), wildcard, { key: 'unknown/path' });
  // Among '*' routes, registration order decides.
  assertMatched(matchRoute([wildcard, files], 'GET', 'files/a.txt'), wildcard, { key: 'files/a.txt' });
  assertMatched(matchRoute([files, wildcard], 'GET', 'files/a.txt'), files, { key: 'a.txt' });

  // Static route registered after catch-all route sharing the prefix.
  const filesCatch = route('GET', ['files', '*'], 'catch');
  const filesMeta = route('GET', ['files', 'meta'], 'meta');
  assertMatched(matchRoute([filesCatch, filesMeta], 'GET', 'files/meta'), filesMeta, {});
  assertMatched(matchRoute([filesCatch, filesMeta], 'GET', 'files/meta/extra'), filesCatch, { key: 'meta/extra' });
});

test('router: registration order breaks ties among non-wildcard routes', () => {
  const first = route('GET', ['items', ':table'], 'first');
  const second = route('GET', ['items', ':table'], 'second');
  assertMatched(matchRoute([first, second], 'GET', 'items/posts'), first, { table: 'posts' });

  const paramRoute = route('GET', ['x', ':id'], 'param');
  const staticRoute = route('GET', ['x', 'fixed'], 'static');
  // First registered wins even if a static route appears later.
  assertMatched(matchRoute([paramRoute, staticRoute], 'GET', 'x/fixed'), paramRoute, { id: 'fixed' });

  const wild1 = route('GET', ['a', '*'], 'wild1');
  const wild2 = route('GET', ['a', '*'], 'wild2');
  assertMatched(matchRoute([wild1, wild2], 'GET', 'a/b'), wild1, { key: 'b' });
});

test('router: 405 allowed list is sorted unique methods of matched routes', () => {
  const routes = [
    route('POST', ['items', ':table']),
    route('GET', ['items', ':table']),
    route('GET', ['items', ':table']),
    route('DELETE', ['items', ':table', ':pk']),
  ];

  const m1 = matchRoute(routes, 'PATCH', 'items/posts');
  assert.deepEqual(m1, { kind: 'method_not_allowed', allowed: ['GET', 'POST'] });

  const m2 = matchRoute(routes, 'PUT', 'items/posts');
  assert.deepEqual(m2, { kind: 'method_not_allowed', allowed: ['GET', 'POST'] });

  const m3 = matchRoute(routes, 'GET', 'items/posts/1');
  assert.deepEqual(m3, { kind: 'method_not_allowed', allowed: ['DELETE'] });

  // Allow list includes literal route methods only (HEAD not synthesized).
  assert.deepEqual(matchRoute(routes, 'HEAD', 'items/posts'), {
    kind: 'method_not_allowed',
    allowed: ['GET', 'POST'],
  });

  // Unmatched paths are no_match, not 405.
  assert.deepEqual(matchRoute(routes, 'PATCH', 'other'), { kind: 'no_match' });
  assert.deepEqual(matchRoute(routes, 'PATCH', ''), { kind: 'no_match' });
});

test('router: multiple routes with same path and different methods dispatch correctly', () => {
  const getItem = route('GET', ['items', ':table', ':pk']);
  const patchItem = route('PATCH', ['items', ':table', ':pk']);
  const deleteItem = route('DELETE', ['items', ':table', ':pk']);
  const routes = [getItem, patchItem, deleteItem];

  for (const [method, expected] of [
    ['GET', getItem],
    ['PATCH', patchItem],
    ['DELETE', deleteItem],
  ] as const) {
    assertMatched(matchRoute(routes, method, 'items/posts/7'), expected, { table: 'posts', pk: '7' });
  }
  assert.deepEqual(matchRoute(routes, 'POST', 'items/posts/7'), {
    kind: 'method_not_allowed',
    allowed: ['DELETE', 'GET', 'PATCH'],
  });
});

test('router: method matching considers both passes, not just the first path-matching pass', () => {
  // Exact GET /files plus wildcard GET/HEAD/PUT/DELETE /files/*.
  const filesGetExact = route('GET', ['files'], 'exact-get');
  const filesGet = route('GET', ['files', '*'], 'wild-get');
  const filesHead = route('HEAD', ['files', '*'], 'wild-head');
  const filesPut = route('PUT', ['files', '*'], 'wild-put');
  const filesDelete = route('DELETE', ['files', '*'], 'wild-delete');
  const routes = [filesGetExact, filesGet, filesHead, filesPut, filesDelete];

  // Exact non-'*' route wins for GET.
  assertMatched(matchRoute(routes, 'GET', 'files'), filesGetExact, {});

  // PUT reaches the wildcard route with empty remainder instead of 405.
  assertMatched(matchRoute(routes, 'PUT', 'files'), filesPut, { key: '' });
  // HEAD and DELETE also match wildcard routes via the second pass.
  assertMatched(matchRoute(routes, 'HEAD', 'files'), filesHead, { key: '' });
  assertMatched(matchRoute(routes, 'DELETE', 'files'), filesDelete, { key: '' });

  // PATCH matches no route in either pass -> 405 with allowed methods from both passes.
  assert.deepEqual(matchRoute(routes, 'PATCH', 'files'), {
    kind: 'method_not_allowed',
    allowed: ['DELETE', 'GET', 'HEAD', 'PUT'],
  });
  assert.deepEqual(matchRoute(routes, 'PATCH', 'files/'), {
    kind: 'method_not_allowed',
    allowed: ['DELETE', 'GET', 'HEAD', 'PUT'],
  });
  // Unmatched prefix is still no_match for all methods.
  assert.deepEqual(matchRoute(routes, 'PATCH', 'other'), { kind: 'no_match' });

  // Old bug repro shape: POST non-wildcard path match + GET wildcard.
  const itemsPost = route('POST', ['items', ':table']);
  const wildcardGet = route('GET', ['*']);
  // Wildcard method now matches; non-wildcard simply doesn't apply for GET.
  assertMatched(matchRoute([itemsPost, wildcardGet], 'GET', 'items/posts'), wildcardGet, {
    key: 'items/posts',
  });
  // A method supported by neither pass still yields 405 with methods from both passes.
  assert.deepEqual(matchRoute([itemsPost, wildcardGet], 'PATCH', 'items/posts'), {
    kind: 'method_not_allowed',
    allowed: ['GET', 'POST'],
  });
  // Genuinely unmatched path still falls through to the wildcard.
  assertMatched(matchRoute([itemsPost, wildcardGet], 'GET', 'unknown'), wildcardGet, { key: 'unknown' });
});

test('router: two wildcard routes with same path and different methods dispatch by method', () => {
  const filesGet = route('GET', ['files', '*'], 'get');
  const filesPut = route('PUT', ['files', '*'], 'put');
  const filesDelete = route('DELETE', ['files', '*'], 'delete');
  const routes = [filesGet, filesPut, filesDelete];

  assertMatched(matchRoute(routes, 'GET', 'files/a/b.txt'), filesGet, { key: 'a/b.txt' });
  assertMatched(matchRoute(routes, 'PUT', 'files/a/b.txt'), filesPut, { key: 'a/b.txt' });
  assertMatched(matchRoute(routes, 'DELETE', 'files/a/b.txt'), filesDelete, { key: 'a/b.txt' });
  assert.deepEqual(matchRoute(routes, 'PATCH', 'files/a/b.txt'), {
    kind: 'method_not_allowed',
    allowed: ['DELETE', 'GET', 'PUT'],
  });
  assert.deepEqual(matchRoute(routes, 'PATCH', 'files/'), {
    kind: 'method_not_allowed',
    allowed: ['DELETE', 'GET', 'PUT'],
  });
});

test('router: non-wildcard route has priority over wildcard route with the same method', () => {
  const itemsGet = route('GET', ['items', ':table'], 'items-get');
  const filesGet = route('GET', ['files', '*'], 'files-get');
  const upsetGet = route('GET', ['*'], 'root-get');
  // Wildcard routes registered BEFORE the non-wildcard route.
  const routes = [upsetGet, filesGet, itemsGet];

  // itemsGet matches as non-'*' pass despite wildcard routes being registered earlier.
  assertMatched(matchRoute(routes, 'GET', 'items/posts'), itemsGet, { table: 'posts' });
  // No non-wildcard route matches 'files/a' so the first matching wildcard route wins.
  assertMatched(matchRoute(routes, 'GET', 'files/a'), upsetGet, { key: 'files/a' });
  // With files catch-all registered before root catch-all, files catch-all wins.
  assertMatched(matchRoute(routes, 'GET', 'files/a/b'), upsetGet, { key: 'files/a/b' });
  assertMatched(matchRoute([filesGet, upsetGet, itemsGet], 'GET', 'files/a/b'), filesGet, {
    key: 'a/b',
  });

  // Both passes path-match and neither supports the method: allow list union.
  assert.deepEqual(matchRoute(routes, 'POST', 'items/posts'), {
    kind: 'method_not_allowed',
    allowed: ['GET'],
  });
});

test('router: matchRoute returns route + params and constructs no Response', () => {
  let handlerCalls = 0;
  const r: RouteDef = {
    method: 'GET',
    segments: ['items', ':table'],
    handler: () => {
      handlerCalls += 1;
      return new Response('ok');
    },
  };
  const match = matchRoute([r], 'GET', 'items/posts');
  assert.equal(match.kind, 'matched');
  assert.equal(handlerCalls, 0);

  // Empty route list never matches.
  assert.deepEqual(matchRoute([], 'GET', ''), { kind: 'no_match' });
  assert.deepEqual(matchRoute([], 'GET', 'anything'), { kind: 'no_match' });
});
