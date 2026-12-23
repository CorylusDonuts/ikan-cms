import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HTTP_METHODS,
  comparePatternSpecificity,
  compileRoutePath,
  compileRouteSegments,
  matchCompiledRoutes,
} from '../src/routing.ts';
import type {
  CompiledRoutePattern,
  RouteTableEntry,
} from '../src/routing.ts';

function pathEntry(
  method: string,
  path: string,
  value: string,
): RouteTableEntry<string> {
  return { method, pattern: compileRoutePath(path), value };
}

function segmentEntry(
  method: string,
  segments: string[],
  value: string,
): RouteTableEntry<string> {
  return {
    method,
    pattern: compileRouteSegments(segments, { allowWildcard: true }),
    value,
  };
}

test('routing: HTTP_METHODS is the frozen method list', () => {
  assert.deepEqual(HTTP_METHODS, ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'HEAD']);
});

test('routing: compileRoutePath compiles root, static, and param segments', () => {
  assert.deepEqual(compileRoutePath('/'), {
    source: '/',
    segments: [],
    hasWildcard: false,
  });

  const compiled = compileRoutePath('/threads/:id/comments/:comment_id');
  assert.equal(compiled.source, '/threads/:id/comments/:comment_id');
  assert.equal(compiled.hasWildcard, false);
  assert.deepEqual(compiled.segments, [
    { kind: 'static', value: 'threads' },
    { kind: 'param', name: 'id' },
    { kind: 'static', value: 'comments' },
    { kind: 'param', name: 'comment_id' },
  ]);

  // Non-reserved printable static text is allowed (including unicode).
  const unicode = compileRoutePath('/café/日本語');
  assert.deepEqual(unicode.segments, [
    { kind: 'static', value: 'café' },
    { kind: 'static', value: '日本語' },
  ]);
});

test('routing: compileRoutePath enforces the strict template grammar', () => {
  const invalid = [
    '',
    'threads',
    '//',
    '/threads/',
    '/threads//id',
    '/.',
    '/..',
    '/a/./b',
    '/a/../b',
    '/files/*',
    '/a?b',
    '/a#b',
    '/a\\b',
    '/a b',
    '/a\tb',
    '/a\nb',
    '/a%20b',
    '/a\u0000b',
    '/:1bad',
    '/:bad-name',
    '/:',
    '/:id/:id',
    '/a:b',
    '/threads/:id:extra',
  ];
  for (const path of invalid) {
    assert.throws(() => compileRoutePath(path), Error, `expected ${JSON.stringify(path)} to fail`);
  }
  assert.throws(() => compileRoutePath(42 as unknown as string), Error);
});

test('routing: compileRouteSegments preserves core adapter semantics', () => {
  const compiled = compileRouteSegments(
    ['items', ':table', ':pk', '*'],
    { allowWildcard: true },
  );
  assert.equal(compiled.hasWildcard, true);
  assert.equal(compiled.source, '/items/:table/:pk/*');
  assert.deepEqual(compiled.segments, [
    { kind: 'static', value: 'items' },
    { kind: 'param', name: 'table' },
    { kind: 'param', name: 'pk' },
    { kind: 'wildcard', name: 'key' },
  ]);

  // Literal empty static segments and non-strict literals are preserved.
  const trailing = compileRouteSegments(['items', '']);
  assert.deepEqual(trailing.segments, [
    { kind: 'static', value: 'items' },
    { kind: 'static', value: '' },
  ]);
  assert.equal(trailing.hasWildcard, false);

  const literal = compileRouteSegments(['a b', ':', 'x:y']);
  assert.deepEqual(literal.segments, [
    { kind: 'static', value: 'a b' },
    { kind: 'param', name: '' },
    { kind: 'static', value: 'x:y' },
  ]);

  // Wildcards require allowWildcard and must be last.
  assert.throws(() => compileRouteSegments(['files', '*']), Error);
  assert.throws(
    () => compileRouteSegments(['*', 'files'], { allowWildcard: true }),
    Error,
  );
  assert.throws(
    () => compileRouteSegments(['files', '*', 'extra'], { allowWildcard: true }),
    Error,
  );
});

test('routing: raw segments are split without leading slash and decoded exactly once', () => {
  const routes = [pathEntry('GET', '/items/:table/:pk', 'item')];

  // Both with and without a leading slash are accepted as raw paths.
  assert.deepEqual(matchCompiledRoutes(routes, 'GET', 'items/a%20b/c%2Fd'), {
    kind: 'matched',
    value: 'item',
    params: { table: 'a b', pk: 'c/d' },
  });
  assert.deepEqual(matchCompiledRoutes(routes, 'GET', '/items/a%20b/c%2Fd'), {
    kind: 'matched',
    value: 'item',
    params: { table: 'a b', pk: 'c/d' },
  });

  // Decoded exactly once: %252F becomes the literal string %2F, not a slash.
  assert.deepEqual(matchCompiledRoutes(routes, 'GET', 'items/%252F/x'), {
    kind: 'matched',
    value: 'item',
    params: { table: '%2F', pk: 'x' },
  });

  // An encoded slash inside one segment cannot create a new boundary.
  const staticRoute = [pathEntry('GET', '/a/b', 'ab')];
  assert.deepEqual(matchCompiledRoutes(staticRoute, 'GET', '/a%2Fb'), {
    kind: 'no_match',
  });

  // Static segments compare against the decoded value.
  const unicode = [pathEntry('GET', '/café/:x', 'unicode')];
  assert.deepEqual(matchCompiledRoutes(unicode, 'GET', '/caf%C3%A9/y'), {
    kind: 'matched',
    value: 'unicode',
    params: { x: 'y' },
  });
});

test('routing: invalid percent-encoding anywhere yields no_match', () => {
  const param = [pathEntry('GET', '/items/:id', 'item')];
  assert.deepEqual(matchCompiledRoutes(param, 'GET', '/items/%E0%A4%A'), {
    kind: 'no_match',
  });

  // Even invalid encoding in an unmatched tail segment is a no_match.
  const staticRoute = [pathEntry('GET', '/schema', 'schema')];
  assert.deepEqual(matchCompiledRoutes(staticRoute, 'GET', '/schema/%E0%A4%A'), {
    kind: 'no_match',
  });
  const wildcard = [segmentEntry('GET', ['files', '*'], 'files')];
  assert.deepEqual(matchCompiledRoutes(wildcard, 'GET', '/files/ok/%E0%A4%A'), {
    kind: 'no_match',
  });
});

test('routing: rejectDotSegments rejects decoded "." and ".." before matching', () => {
  const param = [pathEntry('GET', '/a/:x', 'param')];
  assert.deepEqual(matchCompiledRoutes(param, 'GET', '/a/..'), {
    kind: 'matched',
    value: 'param',
    params: { x: '..' },
  });
  assert.deepEqual(
    matchCompiledRoutes(param, 'GET', '/a/..', {
      precedence: 'static-first',
      rejectDotSegments: true,
    }),
    { kind: 'no_match' },
  );
  assert.deepEqual(
    matchCompiledRoutes(param, 'GET', '/a/%2e%2e', {
      precedence: 'static-first',
      rejectDotSegments: true,
    }),
    { kind: 'no_match' },
  );
  assert.deepEqual(
    matchCompiledRoutes(param, 'GET', '/a/%2E', {
      precedence: 'static-first',
      rejectDotSegments: true,
    }),
    { kind: 'no_match' },
  );

  // Dot segments in unmatched tails/wildcards are still rejected.
  const wildcard = [segmentEntry('GET', ['a', '*'], 'wild')];
  assert.deepEqual(
    matchCompiledRoutes(wildcard, 'GET', '/a/ok/./more', {
      precedence: 'static-first',
      rejectDotSegments: true,
    }),
    { kind: 'no_match' },
  );
  assert.deepEqual(
    matchCompiledRoutes(wildcard, 'GET', '/a/ok/./more', { precedence: 'declaration' }),
    { kind: 'matched', value: 'wild', params: { key: 'ok/./more' } },
  );
});

test('routing: declaration precedence preserves core two-pass wildcard behavior', () => {
  const wildcard = segmentEntry('GET', ['*'], 'root-wild');
  const items = pathEntry('GET', '/items/:table', 'items');
  const filesCatch = segmentEntry('GET', ['files', '*'], 'files-catch');
  const filesMeta = pathEntry('GET', '/files/meta', 'files-meta');

  // Non-wildcard wins even when a wildcard was declared first.
  assert.deepEqual(
    matchCompiledRoutes([wildcard, items], 'GET', '/items/posts', {
      precedence: 'declaration',
    }),
    { kind: 'matched', value: 'items', params: { table: 'posts' } },
  );
  assert.deepEqual(
    matchCompiledRoutes([wildcard, items], 'GET', '/unknown/path', {
      precedence: 'declaration',
    }),
    { kind: 'matched', value: 'root-wild', params: { key: 'unknown/path' } },
  );

  // Declaration order decides within the wildcard pass.
  assert.deepEqual(
    matchCompiledRoutes([wildcard, filesCatch], 'GET', '/files/a.txt', {
      precedence: 'declaration',
    }),
    { kind: 'matched', value: 'root-wild', params: { key: 'files/a.txt' } },
  );
  assert.deepEqual(
    matchCompiledRoutes([filesCatch, wildcard], 'GET', '/files/a.txt', {
      precedence: 'declaration',
    }),
    { kind: 'matched', value: 'files-catch', params: { key: 'a.txt' } },
  );

  // Non-wildcard static beats wildcard sharing its prefix.
  assert.deepEqual(
    matchCompiledRoutes([filesCatch, filesMeta], 'GET', '/files/meta', {
      precedence: 'declaration',
    }),
    { kind: 'matched', value: 'files-meta', params: {} },
  );
  assert.deepEqual(
    matchCompiledRoutes([filesCatch, filesMeta], 'GET', '/files/meta/extra', {
      precedence: 'declaration',
    }),
    { kind: 'matched', value: 'files-catch', params: { key: 'meta/extra' } },
  );
});

test('routing: declaration precedence keeps registration order for non-wildcard ties', () => {
  const param = pathEntry('GET', '/x/:id', 'param');
  const fixed = pathEntry('GET', '/x/fixed', 'fixed');
  // Static-first would pick fixed; declaration order picks the first registered.
  assert.deepEqual(
    matchCompiledRoutes([param, fixed], 'GET', '/x/fixed', {
      precedence: 'declaration',
    }),
    { kind: 'matched', value: 'param', params: { id: 'fixed' } },
  );
  assert.deepEqual(
    matchCompiledRoutes([fixed, param], 'GET', '/x/fixed', {
      precedence: 'declaration',
    }),
    { kind: 'matched', value: 'fixed', params: {} },
  );

  const first = pathEntry('GET', '/x/:id', 'first');
  const second = pathEntry('GET', '/x/:id', 'second');
  assert.deepEqual(
    matchCompiledRoutes([first, second], 'GET', '/x/y', { precedence: 'declaration' }),
    { kind: 'matched', value: 'first', params: { id: 'y' } },
  );
});

test('routing: static-first prefers static segments and keeps declaration order on ties', () => {
  const param = pathEntry('GET', '/threads/:id', 'param');
  const summary = pathEntry('GET', '/threads/summary', 'summary');
  assert.deepEqual(
    matchCompiledRoutes([param, summary], 'GET', '/threads/summary', {
      precedence: 'static-first',
    }),
    { kind: 'matched', value: 'summary', params: {} },
  );
  assert.deepEqual(
    matchCompiledRoutes([summary, param], 'GET', '/threads/summary', {
      precedence: 'static-first',
    }),
    { kind: 'matched', value: 'summary', params: {} },
  );
  assert.deepEqual(
    matchCompiledRoutes([param, summary], 'GET', '/threads/abc', {
      precedence: 'static-first',
    }),
    { kind: 'matched', value: 'param', params: { id: 'abc' } },
  );

  // Later static segment also outranks an earlier param segment.
  const a = pathEntry('GET', '/a/:x/c', 'param-first');
  const b = pathEntry('GET', '/a/b/:y', 'static-first');
  assert.deepEqual(
    matchCompiledRoutes([a, b], 'GET', '/a/b/c', { precedence: 'static-first' }),
    { kind: 'matched', value: 'static-first', params: { y: 'c' } },
  );

  // Ties retain declaration order.
  const tie1 = pathEntry('GET', '/threads/:id', 'tie1');
  const tie2 = pathEntry('GET', '/threads/:slug', 'tie2');
  assert.deepEqual(
    matchCompiledRoutes([tie1, tie2], 'GET', '/threads/42', {
      precedence: 'static-first',
    }),
    { kind: 'matched', value: 'tie1', params: { id: '42' } },
  );
  assert.deepEqual(
    matchCompiledRoutes([tie2, tie1], 'GET', '/threads/42', {
      precedence: 'static-first',
    }),
    { kind: 'matched', value: 'tie2', params: { slug: '42' } },
  );
});

test('routing: static-first method selection picks the best path match with the requested method', () => {
  const staticGet = pathEntry('GET', '/x/fixed', 'static-get');
  const paramPost = pathEntry('POST', '/x/:id', 'param-post');
  const routes = [staticGet, paramPost];

  assert.deepEqual(
    matchCompiledRoutes(routes, 'GET', '/x/fixed', { precedence: 'static-first' }),
    { kind: 'matched', value: 'static-get', params: {} },
  );
  // Static route does not support POST, so the lower-precedence POST route wins.
  assert.deepEqual(
    matchCompiledRoutes(routes, 'POST', '/x/fixed', { precedence: 'static-first' }),
    { kind: 'matched', value: 'param-post', params: { id: 'fixed' } },
  );
  // Methods are compared after upper-casing in static-first mode.
  assert.deepEqual(
    matchCompiledRoutes(routes, 'get', '/x/fixed', { precedence: 'static-first' }),
    { kind: 'matched', value: 'static-get', params: {} },
  );
  assert.deepEqual(
    matchCompiledRoutes(routes, 'post', '/x/fixed', { precedence: 'static-first' }),
    { kind: 'matched', value: 'param-post', params: { id: 'fixed' } },
  );
  assert.deepEqual(
    matchCompiledRoutes(routes, 'DELETE', '/x/fixed', { precedence: 'static-first' }),
    { kind: 'method_not_allowed', allowed: ['GET', 'POST'] },
  );
});

test('routing: method_not_allowed allowed list is sorted unique methods across path matches', () => {
  const routes = [
    pathEntry('POST', '/items/:table', 'post'),
    pathEntry('GET', '/items/:table', 'get'),
    pathEntry('GET', '/items/:table', 'get2'),
    pathEntry('DELETE', '/items/:table/:pk', 'delete'),
  ];
  assert.deepEqual(
    matchCompiledRoutes(routes, 'PATCH', '/items/posts', { precedence: 'declaration' }),
    { kind: 'method_not_allowed', allowed: ['GET', 'POST'] },
  );
  assert.deepEqual(
    matchCompiledRoutes(routes, 'PATCH', '/items/posts', { precedence: 'static-first' }),
    { kind: 'method_not_allowed', allowed: ['GET', 'POST'] },
  );
  assert.deepEqual(
    matchCompiledRoutes(routes, 'HEAD', '/items/posts', { precedence: 'static-first' }),
    { kind: 'method_not_allowed', allowed: ['GET', 'POST'] },
  );
  assert.deepEqual(
    matchCompiledRoutes(routes, 'PATCH', '/other', { precedence: 'static-first' }),
    { kind: 'no_match' },
  );
  assert.deepEqual(
    matchCompiledRoutes(routes, 'GET', '/items/posts/1', { precedence: 'declaration' }),
    { kind: 'method_not_allowed', allowed: ['DELETE'] },
  );
  assert.deepEqual(matchCompiledRoutes([], 'GET', '/', { precedence: 'static-first' }), {
    kind: 'no_match',
  });
});

test('routing: declaration method selection considers both passes', () => {
  const exactGet = segmentEntry('GET', ['files'], 'exact-get');
  const wildGet = segmentEntry('GET', ['files', '*'], 'wild-get');
  const wildPut = segmentEntry('PUT', ['files', '*'], 'wild-put');
  const routes = [exactGet, wildGet, wildPut];

  assert.deepEqual(
    matchCompiledRoutes(routes, 'GET', '/files', { precedence: 'declaration' }),
    { kind: 'matched', value: 'exact-get', params: {} },
  );
  assert.deepEqual(
    matchCompiledRoutes(routes, 'PUT', '/files', { precedence: 'declaration' }),
    { kind: 'matched', value: 'wild-put', params: { key: '' } },
  );
  assert.deepEqual(
    matchCompiledRoutes(routes, 'PATCH', '/files', { precedence: 'declaration' }),
    { kind: 'method_not_allowed', allowed: ['GET', 'PUT'] },
  );
});

test('routing: root, trailing slash, empty segments, and wildcard remainder semantics', () => {
  const root = segmentEntry('GET', [], 'root');
  assert.deepEqual(
    matchCompiledRoutes([root], 'GET', '', { precedence: 'declaration' }),
    { kind: 'matched', value: 'root', params: {} },
  );
  assert.deepEqual(
    matchCompiledRoutes([root], 'GET', '/', { precedence: 'declaration' }),
    { kind: 'matched', value: 'root', params: {} },
  );
  assert.deepEqual(
    matchCompiledRoutes([root], 'GET', '/x', { precedence: 'declaration' }),
    { kind: 'no_match' },
  );

  const trailing = segmentEntry('GET', ['items', ''], 'trailing');
  assert.deepEqual(
    matchCompiledRoutes([trailing], 'GET', '/items/', { precedence: 'declaration' }),
    { kind: 'matched', value: 'trailing', params: {} },
  );
  assert.deepEqual(
    matchCompiledRoutes([trailing], 'GET', '/items', { precedence: 'declaration' }),
    { kind: 'no_match' },
  );

  const param = segmentEntry('GET', ['items', ':table'], 'param');
  assert.deepEqual(
    matchCompiledRoutes([param], 'GET', '/items/', { precedence: 'declaration' }),
    { kind: 'no_match' },
  );
  assert.deepEqual(
    matchCompiledRoutes([param], 'GET', '/items//', { precedence: 'declaration' }),
    { kind: 'no_match' },
  );

  const wild = segmentEntry('GET', ['files', '*'], 'wild');
  assert.deepEqual(
    matchCompiledRoutes([wild], 'GET', '/files', { precedence: 'declaration' }),
    { kind: 'matched', value: 'wild', params: { key: '' } },
  );
  assert.deepEqual(
    matchCompiledRoutes([wild], 'GET', '/files/', { precedence: 'declaration' }),
    { kind: 'matched', value: 'wild', params: { key: '' } },
  );
  assert.deepEqual(
    matchCompiledRoutes([wild], 'GET', '/files/a%20b/c%2Fd.txt', {
      precedence: 'declaration',
    }),
    { kind: 'matched', value: 'wild', params: { key: 'a b/c/d.txt' } },
  );
});

test('routing: params are plain own-property objects and cannot pollute prototypes', () => {
  const route = segmentEntry('GET', ['x', ':__proto__', ':constructor'], 'safe');
  const result = matchCompiledRoutes([route], 'GET', '/x/a/b', {
    precedence: 'declaration',
  });
  assert.equal(result.kind, 'matched');
  if (result.kind !== 'matched') return;
  assert.equal(Object.getPrototypeOf(result.params), Object.prototype);
  assert.equal(Object.hasOwn(result.params, '__proto__'), true);
  assert.equal(Object.hasOwn(result.params, 'constructor'), true);
  assert.equal(result.params.__proto__, 'a');
  assert.equal(result.params.constructor, 'b');
  assert.equal(({} as Record<string, unknown>).__proto__ !== undefined, true);
  assert.equal(Object.hasOwn({}, '__proto__'), false);
  assert.deepEqual(Object.keys(result.params).sort(), ['__proto__', 'constructor']);
});

test('routing: comparePatternSpecificity orders static > param > wildcard', () => {
  const staticP = compileRoutePath('/a/b');
  const paramP = compileRoutePath('/a/:x');
  const wildP = compileRouteSegments(['a', '*'], { allowWildcard: true });

  assert.ok(comparePatternSpecificity(staticP, paramP) < 0);
  assert.ok(comparePatternSpecificity(paramP, staticP) > 0);
  assert.ok(comparePatternSpecificity(paramP, wildP) < 0);
  assert.ok(comparePatternSpecificity(wildP, paramP) > 0);
  assert.equal(comparePatternSpecificity(paramP, compileRoutePath('/a/:y')), 0);
  assert.equal(comparePatternSpecificity(staticP, compileRoutePath('/a/b')), 0);

  // Shorter exact pattern beats a trailing wildcard.
  assert.ok(
    comparePatternSpecificity(compileRouteSegments(['files']), compileRouteSegments(['files', '*'], { allowWildcard: true })) < 0,
  );

  const sorted = [wildP, paramP, staticP].slice().sort(comparePatternSpecificity);
  assert.deepEqual(
    sorted.map((p) => p.source),
    ['/a/b', '/a/:x', '/a/*'],
  );
});

test('routing: CompiledRoutePattern shape is stable', () => {
  const pattern: CompiledRoutePattern = compileRoutePath('/x');
  assert.deepEqual(Object.keys(pattern).sort(), ['hasWildcard', 'segments', 'source']);
});
