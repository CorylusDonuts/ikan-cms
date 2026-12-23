import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeRoleName,
  encodeFilePath,
  encodeRoleName,
  filePathFromRoute,
  fileRoutePath,
  joinSubPath,
  matchPanelRoute,
  parseQuery,
  redirectTarget,
  sanitizeNext,
  sanitizeNextOrNull,
} from '../src/panel/lib/router.ts';
import {
  apiUrl,
  basePath,
  normalizeBase,
  panelUrl,
  stripBase,
} from '../src/panel/lib/base.ts';

test('router: static routes and redirects', () => {
  assert.deepEqual(matchPanelRoute('/'), { name: 'root', params: {}, query: {} });
  assert.deepEqual(matchPanelRoute(''), { name: 'root', params: {}, query: {} });
  assert.deepEqual(matchPanelRoute('/login'), { name: 'login', params: {}, query: {} });
  assert.deepEqual(matchPanelRoute('/tables'), { name: 'tables', params: {}, query: {} });
  assert.deepEqual(matchPanelRoute('/tables?new=1'), {
    name: 'tables',
    params: {},
    query: { new: '1' },
  });
  assert.deepEqual(matchPanelRoute('/tables/new'), {
    name: 'tableRows',
    params: { table: 'new' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/files'), { name: 'files', params: { path: '' }, query: {} });
  assert.deepEqual(matchPanelRoute('/rbac/roles'), { name: 'rbacRoles', params: {}, query: {} });
  assert.deepEqual(matchPanelRoute('/rbac/users'), { name: 'rbacUsers', params: {}, query: {} });
});

test('router: table routes with params and trailing-slash normalization', () => {
  assert.deepEqual(matchPanelRoute('/tables/posts'), {
    name: 'tableRows',
    params: { table: 'posts' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/tables/posts/'), {
    name: 'tableRows',
    params: { table: 'posts' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/tables/posts/edit'), {
    name: 'tableEdit',
    params: { table: 'posts' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/tables/posts/edit/'), {
    name: 'tableEdit',
    params: { table: 'posts' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/tables/a%20b'), {
    name: 'tableRows',
    params: { table: 'a b' },
    query: {},
  });
  // A table literally named "new" is addressable for rows, create lives at /tables?new=1.
  assert.deepEqual(matchPanelRoute('/tables/new'), {
    name: 'tableRows',
    params: { table: 'new' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/tables/new/'), {
    name: 'tableRows',
    params: { table: 'new' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/tables/new/edit'), {
    name: 'tableEdit',
    params: { table: 'new' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/tables?new=1&x=2'), {
    name: 'tables',
    params: {},
    query: { new: '1', x: '2' },
  });
  assert.equal(matchPanelRoute('/tables/new/edit/').name, 'tableEdit');
});

test('router: rbac roles params and public role token', () => {
  assert.deepEqual(matchPanelRoute('/rbac/roles/editor'), {
    name: 'rbacRole',
    params: { name: 'editor' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/rbac/roles/'), {
    name: 'rbacRoles',
    params: {},
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/rbac/roles/~'), {
    name: 'rbacRole',
    params: { name: '~' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/rbac/roles/a%20b'), {
    name: 'rbacRole',
    params: { name: 'a b' },
    query: {},
  });
  assert.equal(matchPanelRoute('/rbac').name, 'notFound');
  assert.equal(matchPanelRoute('/rbac/roles/a/b').name, 'notFound');
});

test('router: files routes preserve directory trailing slash and decode segments', () => {
  assert.deepEqual(matchPanelRoute('/files'), { name: 'files', params: { path: '' }, query: {} });
  assert.deepEqual(matchPanelRoute('/files/'), { name: 'files', params: { path: '' }, query: {} });
  assert.deepEqual(matchPanelRoute('/files/docs'), {
    name: 'files',
    params: { path: 'docs' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/files/docs/'), {
    name: 'files',
    params: { path: 'docs/' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/files/docs/sub%20dir/a%20b.txt'), {
    name: 'files',
    params: { path: 'docs/sub dir/a b.txt' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/files/docs/sub%20dir/'), {
    name: 'files',
    params: { path: 'docs/sub dir/' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/files/a%23b/c%3Fd%25.txt'), {
    name: 'files',
    params: { path: 'a#b/c?d%.txt' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/files/caf%C3%A9/'), {
    name: 'files',
    params: { path: 'café/' },
    query: {},
  });
  // Percent-encoded dots decode back to literal dots in file names.
  assert.deepEqual(matchPanelRoute('/files/readme%2Emd'), {
    name: 'files',
    params: { path: 'readme.md' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/files/docs/readme%2Emd'), {
    name: 'files',
    params: { path: 'docs/readme.md' },
    query: {},
  });
  // Invalid forms (including dot-only segments, encoded or literal).
  for (const bad of [
    '/files/docs//',
    '/files/../x',
    '/files/./x',
    '/files/%ZZ',
    '/files/%2E%2E',
    '/files/%2e%2e',
    '/files/%2E',
    '/files/docs/%2E%2E/x',
  ]) {
    assert.equal(matchPanelRoute(bad).name, 'notFound', bad);
  }
});

test('router: unknown paths, bad encodings, and dotted segments -> notFound', () => {
  for (const path of [
    '/nope',
    '/tables/posts/extra',
    '/tables/a/b/c/d',
    '/login/extra',
    '/admin',
    '/tables/%E0%A4%A',
    '/tables/../login',
    '/tables/./x',
    '/tables//x',
  ]) {
    assert.equal(matchPanelRoute(path).name, 'notFound', path);
  }
});

test('router: plugin routes decode id once and preserve raw rest', () => {
  assert.deepEqual(matchPanelRoute('/plugins/inbox'), {
    name: 'plugin',
    params: { id: 'inbox', rest: '' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/plugins/inbox/'), {
    name: 'plugin',
    params: { id: 'inbox', rest: '' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/plugins/inbox/threads'), {
    name: 'plugin',
    params: { id: 'inbox', rest: '/threads' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/plugins/inbox/threads/'), {
    name: 'plugin',
    params: { id: 'inbox', rest: '/threads' },
    query: {},
  });
  // Rest stays raw percent-encoded with segment boundaries preserved.
  assert.deepEqual(matchPanelRoute('/plugins/inbox/a%2Fb'), {
    name: 'plugin',
    params: { id: 'inbox', rest: '/a%2Fb' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/plugins/inbox/a%2Fb/c%25d'), {
    name: 'plugin',
    params: { id: 'inbox', rest: '/a%2Fb/c%25d' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/plugins/inbox/a%20b'), {
    name: 'plugin',
    params: { id: 'inbox', rest: '/a%20b' },
    query: {},
  });
  // Id is decoded exactly once.
  assert.deepEqual(matchPanelRoute('/plugins/in%62ox/x'), {
    name: 'plugin',
    params: { id: 'inbox', rest: '/x' },
    query: {},
  });
  assert.deepEqual(matchPanelRoute('/plugins/a%20b'), {
    name: 'plugin',
    params: { id: 'a b', rest: '' },
    query: {},
  });
  // Query uses existing parseQuery semantics (first value wins).
  assert.deepEqual(matchPanelRoute('/plugins/inbox/threads/42?tab=1&tab=2&q=a%20b'), {
    name: 'plugin',
    params: { id: 'inbox', rest: '/threads/42' },
    query: { tab: '1', q: 'a b' },
  });
  assert.equal(matchPanelRoute('/plugins').name, 'notFound');
  assert.equal(matchPanelRoute('/plugins/').name, 'notFound');
});

test('router: plugin route validation rejects bad encoding, dots, and empty segments', () => {
  for (const bad of [
    '/plugins/inbox/%ZZ',
    '/plugins/inbox/a/%ZZ',
    '/plugins/inbox/%2E%2E',
    '/plugins/inbox/%2e%2e/x',
    '/plugins/inbox/%2E',
    '/plugins/inbox/../x',
    '/plugins/inbox/./x',
    '/plugins/inbox/a//b',
    '/plugins/inbox//x',
    '/plugins/%2E%2E',
    '/plugins/%2E',
    '/plugins//x',
  ]) {
    assert.equal(matchPanelRoute(bad).name, 'notFound', bad);
  }
});

test('router: query parsing and first-value-wins duplicates', () => {
  assert.deepEqual(parseQuery('?sort=-id&limit=50'), { sort: '-id', limit: '50' });
  assert.deepEqual(parseQuery('a=1&a=2&b=hello+world'), { a: '1', b: 'hello world' });
  assert.deepEqual(parseQuery(''), {});
  assert.deepEqual(parseQuery('?flag'), { flag: '' });

  const route = matchPanelRoute('/tables/posts?sort=-id&limit=50&filter=a%20%3D%3D%20%27x%27');
  assert.equal(route.name, 'tableRows');
  assert.deepEqual(route.query, { sort: '-id', limit: '50', filter: "a == 'x'" });

  const rootWithQuery = matchPanelRoute('/?next=%2Ftables');
  assert.equal(rootWithQuery.name, 'root');
  assert.deepEqual(rootWithQuery.query, { next: '/tables' });
});

test('router: redirectTarget and role encode/decode helpers', () => {
  assert.equal(redirectTarget(matchPanelRoute('/')), '/tables');
  assert.equal(redirectTarget(matchPanelRoute('/'), '/plugins/inbox'), '/plugins/inbox');
  assert.equal(redirectTarget(matchPanelRoute('/tables')), null);
  assert.equal(encodeRoleName(''), '~');
  assert.equal(encodeRoleName('editor'), 'editor');
  assert.equal(encodeRoleName('a b'), 'a%20b');
  assert.equal(decodeRoleName('~'), '');
  assert.equal(decodeRoleName('editor'), 'editor');
});

test('router: file path encode/decode and filePathFromRoute', () => {
  assert.equal(encodeFilePath(''), '');
  assert.equal(encodeFilePath('docs/'), 'docs/');
  assert.equal(encodeFilePath('readme.md'), 'readme%2Emd');
  assert.equal(encodeFilePath('docs/a.b/c.txt'), 'docs/a%2Eb/c%2Etxt');
  assert.equal(encodeFilePath('docs/a b.txt'), 'docs/a%20b%2Etxt');
  assert.equal(encodeFilePath('a#b/c?d%.txt'), 'a%23b/c%3Fd%25%2Etxt');
  assert.equal(encodeFilePath('docs/sub dir/'), 'docs/sub%20dir/');
  assert.equal(encodeFilePath('café/'), 'caf%C3%A9/');
  assert.equal(encodeFilePath('café/naïve.md'), 'caf%C3%A9/na%C3%AFve%2Emd');
  assert.equal(encodeFilePath('docs/a.b/'), 'docs/a%2Eb/');
  assert.equal(fileRoutePath(''), '/files');
  assert.equal(fileRoutePath('/'), '/files');
  assert.equal(fileRoutePath('docs/'), '/files/docs/');
  assert.equal(fileRoutePath('readme.md'), '/files/readme%2Emd');
  assert.equal(fileRoutePath('docs/a b.txt'), '/files/docs/a%20b%2Etxt');

  const dirRoute = matchPanelRoute('/files/docs/');
  assert.equal(filePathFromRoute(dirRoute), 'docs/');
  assert.equal(filePathFromRoute({ path: 'x/y.txt' }), 'x/y.txt');
  assert.equal(filePathFromRoute(matchPanelRoute('/files')), '');
  assert.equal(filePathFromRoute(matchPanelRoute('/tables')), '');
  assert.equal(filePathFromRoute(undefined), '');

  // Round-trip encoded path through the matcher.
  const encoded = fileRoutePath('docs/a b/c#d.txt');
  assert.equal(encoded, '/files/docs/a%20b/c%23d%2Etxt');
  const matched = matchPanelRoute(encoded);
  assert.deepEqual(matched.params, { path: 'docs/a b/c#d.txt' });
  assert.equal(filePathFromRoute(matched), 'docs/a b/c#d.txt');

  // A dotted file path round-trips through the encoder and matcher.
  const dotted = fileRoutePath('docs/readme.md');
  assert.equal(dotted, '/files/docs/readme%2Emd');
  const dottedMatched = matchPanelRoute(dotted);
  assert.deepEqual(dottedMatched, {
    name: 'files',
    params: { path: 'docs/readme.md' },
    query: {},
  });
  assert.equal(filePathFromRoute(dottedMatched), 'docs/readme.md');

  // Dot-only segments are rejected even when percent-encoded.
  assert.equal(matchPanelRoute(fileRoutePath('..')).name, 'notFound');
  assert.equal(matchPanelRoute('/files/%2E%2E').name, 'notFound');
});

test('router: sanitizeNext only accepts internal panel paths', () => {
  assert.equal(sanitizeNext('/tables/posts?sort=-id'), '/tables/posts?sort=-id');
  assert.equal(sanitizeNext('/files/docs/'), '/files/docs/');
  assert.equal(sanitizeNext(undefined), '/tables');
  assert.equal(sanitizeNext(null), '/tables');
  assert.equal(sanitizeNext(''), '/tables');
  assert.equal(sanitizeNext('   '), '/tables');
  assert.equal(sanitizeNext('tables'), '/tables');
  assert.equal(sanitizeNext('https://evil.example/tables'), '/tables');
  assert.equal(sanitizeNext('//evil.example'), '/tables');
  assert.equal(sanitizeNext('/\\evil'), '/tables');
  assert.equal(sanitizeNext('/tables\n/x'), '/tables');
  assert.equal(sanitizeNext('/tables\u0000'), '/tables');
  assert.equal(sanitizeNext('/login'), '/tables');
  assert.equal(sanitizeNext('/login?next=/tables'), '/tables');
});

test('router: sanitizeNextOrNull preserves valid plugin deep links and reports invalid as null', () => {
  assert.equal(sanitizeNextOrNull('/plugins/inbox/threads/1?tab=open'), '/plugins/inbox/threads/1?tab=open');
  assert.equal(sanitizeNextOrNull(' /files/docs/ '), '/files/docs/');
  assert.equal(sanitizeNextOrNull(undefined), null);
  assert.equal(sanitizeNextOrNull(null), null);
  assert.equal(sanitizeNextOrNull(''), null);
  assert.equal(sanitizeNextOrNull('https://evil.example/plugins/x'), null);
  assert.equal(sanitizeNextOrNull('//evil.example/plugins/x'), null);
  assert.equal(sanitizeNextOrNull('/login'), null);
  assert.equal(sanitizeNextOrNull('/login?next=/tables'), null);
});

test('router: joinSubPath', () => {
  assert.equal(joinSubPath('/tables', ''), '/tables');
  assert.equal(joinSubPath('tables', ''), '/tables');
  assert.equal(joinSubPath('/tables', '?q=x'), '/tables?q=x');
  assert.equal(joinSubPath('/tables', 'q=x'), '/tables?q=x');
  assert.equal(joinSubPath('', '?a=1'), '/?a=1');
});

test('base: normalizeBase', () => {
  assert.equal(normalizeBase('/'), '/');
  assert.equal(normalizeBase('/admin'), '/admin');
  assert.equal(normalizeBase('/admin/'), '/admin');
  assert.equal(normalizeBase('/foo/bar//'), '/foo/bar');
  assert.equal(normalizeBase(''), '/');
  assert.equal(normalizeBase(undefined), '/');
  assert.equal(normalizeBase('admin'), '/');
  assert.equal(normalizeBase(42), '/');
});

test('base: stripBase', () => {
  assert.equal(stripBase('/admin/tables/x', '/admin'), '/tables/x');
  assert.equal(stripBase('/admin', '/admin'), '/');
  assert.equal(stripBase('/admin/', '/admin'), '/');
  assert.equal(stripBase('/admin/foo/', '/admin'), '/foo/');
  assert.equal(stripBase('/tables/x', '/'), '/tables/x');
  assert.equal(stripBase('/', '/'), '/');
  assert.equal(stripBase('/administrator', '/admin'), '/administrator');
  assert.equal(stripBase('/foo/bar/files/a', '/foo/bar'), '/files/a');
});

test('base: panelUrl', () => {
  assert.equal(panelUrl('/admin', '/tables'), '/admin/tables');
  assert.equal(panelUrl('/admin/', '/tables'), '/admin/tables');
  assert.equal(panelUrl('/admin', '/'), '/admin');
  assert.equal(panelUrl('/admin', ''), '/admin');
  assert.equal(panelUrl('/admin', 'tables'), '/admin/tables');
  assert.equal(panelUrl('/', '/tables'), '/tables');
  assert.equal(panelUrl('/', '/'), '/');
  assert.equal(panelUrl('/foo/bar', '/files/docs/'), '/foo/bar/files/docs/');
  assert.equal(panelUrl('/admin', '/tables?sort=-id'), '/admin/tables?sort=-id');
});

test('base: apiUrl', () => {
  assert.equal(apiUrl('/auth/me', '/admin'), '/admin/api/auth/me');
  assert.equal(apiUrl('auth/me', '/admin'), '/admin/api/auth/me');
  assert.equal(apiUrl('/auth/me', '/admin/'), '/admin/api/auth/me');
  assert.equal(apiUrl('/auth/me', '/'), '/api/auth/me');
  assert.equal(apiUrl('/auth/me', '/foo/bar'), '/foo/bar/api/auth/me');
  assert.equal(apiUrl('', '/admin'), '/admin/api');
});

test('base: basePath reads the injected __CMS_BASE__ and normalizes it', (t) => {
  const holder = globalThis as { __CMS_BASE__?: unknown };
  const previous = holder.__CMS_BASE__;
  t.after(() => {
    if (previous === undefined) delete holder.__CMS_BASE__;
    else holder.__CMS_BASE__ = previous;
  });

  delete holder.__CMS_BASE__;
  assert.equal(basePath(), '/');

  holder.__CMS_BASE__ = '/admin';
  assert.equal(basePath(), '/admin');

  holder.__CMS_BASE__ = '/foo/bar/';
  assert.equal(basePath(), '/foo/bar');

  holder.__CMS_BASE__ = '/';
  assert.equal(basePath(), '/');

  holder.__CMS_BASE__ = 'not-a-path';
  assert.equal(basePath(), '/');
});
