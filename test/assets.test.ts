import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAssetHandler, defaultAssets } from '../src/http/assets.ts';
import type { AssetManifest } from '../src/types.ts';

const INDEX_BODY = '<!doctype html><html><body>panel</body></html>';

function makeManifest(overrides: AssetManifest = {}): AssetManifest {
  return {
    'index.html': { body: INDEX_BODY, contentType: 'text/html; charset=utf-8' },
    'style.css': { body: 'body{margin:0}', contentType: 'text/css; charset=utf-8' },
    'assets/app.abc12345.js': { body: 'console.log(1)', contentType: 'text/javascript; charset=utf-8' },
    'assets/app.js': { body: 'console.log(2)', contentType: 'text/javascript; charset=utf-8' },
    'assets/12345678.png': { body: new Uint8Array([1, 2, 3, 4]), contentType: 'image/png' },
    'utf8.txt': { body: 'héllo', contentType: 'text/plain; charset=utf-8' },
    ...overrides,
  };
}

test('assets: defaultAssets shape', () => {
  const keys = Object.keys(defaultAssets);
  assert.ok(keys.includes('index.html'));
  const index = defaultAssets['index.html']!;
  assert.equal(typeof index.body, 'string');
  assert.equal(index.body.length > 0, true);
  assert.equal(index.contentType, 'text/html; charset=utf-8');
});

test('assets: root "" and "/index.html" serve index.html', async () => {
  const handler = createAssetHandler(makeManifest(), '/admin');

  for (const path of ['', '/index.html']) {
    const res = handler('GET', path);
    assert.ok(res);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(res.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
    assert.equal(res.headers.get('content-length'), String(INDEX_BODY.length));
    assert.equal(await res.text(), INDEX_BODY);
  }
});

test('assets: exact manifest key lookup serves body with content-type and revalidate cache', async () => {
  const manifest = makeManifest();
  const handler = createAssetHandler(manifest, '/admin');

  const res = handler('GET', '/style.css');
  assert.ok(res);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
  assert.equal(res.headers.get('content-length'), String(manifest['style.css']!.body.length));
  assert.equal(await res.text(), 'body{margin:0}');
});

test('assets: Content-Length uses UTF-8 byte length for strings and byteLength for bytes', async () => {
  const manifest = makeManifest();
  const handler = createAssetHandler(manifest, '/admin');

  const textRes = handler('GET', '/utf8.txt');
  assert.ok(textRes);
  // 'héllo' is 6 UTF-8 bytes, 5 JS code units.
  assert.equal(textRes.headers.get('content-length'), '6');
  assert.equal(await textRes.text(), 'héllo');

  const binRes = handler('GET', '/assets/12345678.png');
  assert.ok(binRes);
  assert.equal(binRes.status, 200);
  assert.equal(binRes.headers.get('content-type'), 'image/png');
  assert.equal(binRes.headers.get('content-length'), '4');
  // 8-char token -> immutable.
  assert.equal(binRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.deepEqual(new Uint8Array(await binRes.arrayBuffer()), new Uint8Array([1, 2, 3, 4]));
});

test('assets: immutable cache header only for assets/* with hash-like segment (>= 8 chars)', () => {
  const manifest = makeManifest({
    'assets/short.abc1234.js': { body: 'x', contentType: 'text/javascript' },
    'assets/deadbeef.js': { body: 'x', contentType: 'text/javascript' },
    'other/app.abc12345.js': { body: 'x', contentType: 'text/javascript' },
    'assets/app-ABCDEFGH.js': { body: 'x', contentType: 'text/javascript' },
    'assets/nested/index.abc12345.js': { body: 'x', contentType: 'text/javascript' },
  });
  const handler = createAssetHandler(manifest, '/admin');

  const immutablePaths = [
    '/assets/app.abc12345.js',
    '/assets/12345678.png',
    '/assets/app-ABCDEFGH.js',
    '/assets/nested/index.abc12345.js',
  ];
  for (const path of immutablePaths) {
    const res = handler('GET', path);
    assert.ok(res, path);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable', path);
  }

  const revalidatePaths = [
    '/index.html',
    '/style.css',
    '/assets/app.js',
    '/assets/short.abc1234.js',
    '/other/app.abc12345.js',
    '/utf8.txt',
  ];
  for (const path of revalidatePaths) {
    const res = handler('GET', path);
    assert.ok(res, path);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=0, must-revalidate', path);
  }
});

test('assets: long plugin/shared directory segments do not make unhashed files immutable', () => {
  const manifest = makeManifest({
    'assets/plugins/very-long-plugin-id-123/index.js': {
      body: 'x',
      contentType: 'text/javascript',
    },
    'assets/plugins/very-long-plugin-id-123/style.css': {
      body: 'a{}',
      contentType: 'text/css',
    },
    'assets/plugins/very-long-plugin-id-123/deep/very-long-directory-name/app.js': {
      body: 'x',
      contentType: 'text/javascript',
    },
    'assets/plugins/very-long-plugin-id-123/index.abcdefgh.js': {
      body: 'x',
      contentType: 'text/javascript',
    },
    'assets/plugins/very-long-plugin-id-123/index-abcdefgh.js': {
      body: 'x',
      contentType: 'text/javascript',
    },
    'assets/plugins/very-long-plugin-id-123/style-abcdefgh.css': {
      body: 'a{}',
      contentType: 'text/css',
    },
    'assets/shared/very-long-group-name/helper.js': {
      body: 'x',
      contentType: 'text/javascript',
    },
    'assets/shared/very-long-group-name/helper-deadbeef.js': {
      body: 'x',
      contentType: 'text/javascript',
    },
  });
  const handler = createAssetHandler(manifest, '/admin');

  const revalidatePaths = [
    '/assets/plugins/very-long-plugin-id-123/index.js',
    '/assets/plugins/very-long-plugin-id-123/style.css',
    '/assets/plugins/very-long-plugin-id-123/deep/very-long-directory-name/app.js',
    '/assets/shared/very-long-group-name/helper.js',
  ];
  for (const path of revalidatePaths) {
    const res = handler('GET', path);
    assert.ok(res, path);
    assert.equal(
      res.headers.get('cache-control'),
      'public, max-age=0, must-revalidate',
      path,
    );
  }

  const immutablePaths = [
    '/assets/plugins/very-long-plugin-id-123/index.abcdefgh.js',
    '/assets/plugins/very-long-plugin-id-123/index-abcdefgh.js',
    '/assets/plugins/very-long-plugin-id-123/style-abcdefgh.css',
    '/assets/shared/very-long-group-name/helper-deadbeef.js',
  ];
  for (const path of immutablePaths) {
    const res = handler('GET', path);
    assert.ok(res, path);
    assert.equal(
      res.headers.get('cache-control'),
      'public, max-age=31536000, immutable',
      path,
    );
  }
});

test('assets: SPA fallback only for extensionless paths (including trailing slash)', async () => {
  const handler = createAssetHandler(makeManifest(), '/admin');

  for (const path of ['/foo', '/foo/', '/deep/route', '/files-root']) {
    const res = handler('GET', path);
    assert.ok(res, path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8', path);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=0, must-revalidate', path);
    assert.equal(await res.text(), INDEX_BODY, path);
  }
});

test('assets: dotted panel plugin deep links fall back to index.html for GET and HEAD', async () => {
  const manifest = makeManifest({
    'index.html': { body: TOKEN_INDEX, contentType: 'text/html; charset=utf-8' },
  });
  const handler = createAssetHandler(manifest, '/admin');
  const expected = substitutedIndex('/admin');

  const panelPaths = [
    '/plugins/inbox/threads/a.b',
    '/plugins/inbox/v1.2/users',
    '/plugins/inbox/v1.2',
    '/plugins/inbox/archive.tar.gz',
  ];
  for (const path of panelPaths) {
    const getRes = handler('GET', path);
    assert.ok(getRes, path);
    assert.equal(getRes.status, 200, path);
    assert.equal(getRes.headers.get('content-type'), 'text/html; charset=utf-8', path);
    assert.equal(getRes.headers.get('cache-control'), 'public, max-age=0, must-revalidate', path);
    assert.equal(await getRes.text(), expected, path);

    const headRes = handler('HEAD', path);
    assert.ok(headRes, path);
    assert.equal(headRes.status, 200, path);
    assert.equal(headRes.headers.get('content-type'), 'text/html; charset=utf-8', path);
    assert.equal(headRes.body, null, path);
  }

  for (const path of [
    '/assets/plugins/inbox/threads/missing.js',
    '/assets/plugins/inbox/threads/a.b',
    '/assets/plugins/inbox/v1.2/users.json',
    '/foo/bar.png',
    '/plugins.js',
  ]) {
    const res = handler('GET', path);
    assert.ok(res, path);
    assert.equal(res.status, 404, path);
    assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8', path);
    assert.equal(await res.text(), 'Not Found', path);
  }

  const head404 = handler('HEAD', '/assets/plugins/inbox/threads/missing.js');
  assert.ok(head404);
  assert.equal(head404.status, 404);
  assert.equal(head404.body, null);
});

test('assets: missing asset with extension in last segment -> 404 plain text', async () => {
  const handler = createAssetHandler(makeManifest(), '/admin');

  for (const path of ['/missing.js', '/assets/nope.css', '/foo/bar.png', '/assets/nested/x.woff2']) {
    const res = handler('GET', path);
    assert.ok(res, path);
    assert.equal(res.status, 404, path);
    assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8', path);
    assert.equal(await res.text(), 'Not Found', path);
  }
});

test('assets: HEAD returns the same headers with no body', async () => {
  const manifest = makeManifest();
  const handler = createAssetHandler(manifest, '/admin');

  for (const path of ['', '/index.html', '/style.css', '/assets/app.abc12345.js', '/assets/12345678.png']) {
    const getRes = handler('GET', path);
    const headRes = handler('HEAD', path);
    assert.ok(getRes, path);
    assert.ok(headRes, path);
    assert.equal(headRes.status, 200, path);
    assert.equal(headRes.headers.get('content-type'), getRes.headers.get('content-type'), path);
    assert.equal(headRes.headers.get('cache-control'), getRes.headers.get('cache-control'), path);
    assert.equal(headRes.headers.get('content-length'), getRes.headers.get('content-length'), path);
    assert.equal(headRes.body, null, path);
    assert.equal(await headRes.text(), '', path);
  }
});

test('assets: missing manifest -> null; non-GET/HEAD -> null', () => {
  const absent = createAssetHandler(undefined, '/admin');
  for (const method of ['GET', 'HEAD', 'POST']) {
    for (const path of ['', '/index.html', '/style.css', '/foo', '/missing.js']) {
      assert.equal(absent(method, path), null, `${method} ${path}`);
    }
  }

  const handler = createAssetHandler(makeManifest(), '/admin');
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    for (const path of ['', '/index.html', '/style.css', '/assets/app.abc12345.js', '/foo', '/missing.js']) {
      assert.equal(handler(method, path), null, `${method} ${path}`);
    }
  }
});

test('assets: manifest without index.html falls back to null, still serves exact keys and 404s', () => {
  const manifest: AssetManifest = {
    'style.css': { body: 'a{}', contentType: 'text/css' },
  };
  const handler = createAssetHandler(manifest, '/admin');

  assert.equal(handler('GET', ''), null);
  assert.equal(handler('GET', '/index.html'), null);
  assert.equal(handler('HEAD', '/index.html'), null);
  assert.equal(handler('GET', '/foo'), null);
  assert.equal(handler('GET', '/foo/'), null);

  const css = handler('GET', '/style.css');
  assert.ok(css);
  assert.equal(css.status, 200);
  assert.equal(css.headers.get('content-type'), 'text/css');

  const missing = handler('GET', '/nope.js');
  assert.ok(missing);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('content-type'), 'text/plain; charset=utf-8');
});

test('assets: HEAD 404 has no body and same headers as GET', async () => {
  const handler = createAssetHandler(makeManifest(), '/admin');
  const getRes = handler('GET', '/missing.js');
  const headRes = handler('HEAD', '/missing.js');
  assert.ok(getRes);
  assert.ok(headRes);
  assert.equal(headRes.status, 404);
  assert.equal(headRes.headers.get('content-type'), getRes.headers.get('content-type'));
  assert.equal(headRes.body, null);
  assert.equal(await getRes.text(), 'Not Found');
});

// ---- base path sentinel substitution ----

const TOKEN_INDEX =
  '<!doctype html><html><head><script>window.__CMS_BASE__=__CMS_BASE_PATH_JSON__;window.__X__=__CMS_BASE_PATH_JSON__;</script></head><body>panel</body></html>';

function substitutedIndex(basePath: string, body: string = TOKEN_INDEX): string {
  const json = JSON.stringify(basePath).replaceAll('<', '\\u003c');
  return body.replaceAll('__CMS_BASE_PATH_JSON__', () => json);
}

test('assets: index substitutes the base path sentinel for root, /index.html, and SPA paths', async () => {
  const manifest = makeManifest({
    'index.html': { body: TOKEN_INDEX, contentType: 'text/html; charset=utf-8' },
  });
  const handler = createAssetHandler(manifest, '/admin');
  const expected = substitutedIndex('/admin');
  const expectedBytes = new TextEncoder().encode(expected).byteLength;

  for (const path of ['', '/', '/index.html', '/admin', '/foo/bar', '/files/some/deep/path']) {
    const res = handler('GET', path);
    assert.ok(res, `missing response for ${JSON.stringify(path)}`);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8', path);
    assert.equal(
      res.headers.get('cache-control'),
      'public, max-age=0, must-revalidate',
      path,
    );
    assert.equal(res.headers.get('content-length'), String(expectedBytes), path);
    const text = await res.text();
    assert.equal(text, expected, path);
    assert.equal(text.includes('__CMS_BASE_PATH_JSON__'), false, path);
    assert.ok(text.includes('window.__CMS_BASE__="/admin"'), path);
    assert.ok(text.includes('window.__X__="/admin"'), path);
    // Substitution happens per serve: HEAD advertises the substituted length.
    const head = handler('HEAD', path);
    assert.ok(head, `missing HEAD for ${JSON.stringify(path)}`);
    assert.equal(head.headers.get('content-length'), String(expectedBytes), path);
    assert.equal(head.body, null, path);
  }
});

test('assets: root base path substitutes "/" and other base paths are JSON-encoded', async () => {
  const manifest = makeManifest({
    'index.html': { body: TOKEN_INDEX, contentType: 'text/html; charset=utf-8' },
  });

  const rootHandler = createAssetHandler(manifest, '/');
  const rootRes = rootHandler('GET', '');
  assert.ok(rootRes);
  const rootText = await rootRes.text();
  assert.equal(rootText, substitutedIndex('/'));
  assert.ok(rootText.includes('window.__CMS_BASE__="/"'));

  const deepHandler = createAssetHandler(manifest, '/foo/bar');
  const deepRes = deepHandler('GET', '/foo/bar');
  assert.ok(deepRes);
  assert.equal(await deepRes.text(), substitutedIndex('/foo/bar'));
});

test('assets: index substitution Content-Length is exact UTF-8 bytes', async () => {
  const manifest = makeManifest({
    'index.html': { body: TOKEN_INDEX, contentType: 'text/html; charset=utf-8' },
  });
  const basePath = '/ü';
  const expected = substitutedIndex(basePath);
  const bytes = new TextEncoder().encode(expected).byteLength;
  assert.notEqual(bytes, expected.length); // multi-byte char proves byte counting

  const handler = createAssetHandler(manifest, basePath);
  const res = handler('GET', '');
  assert.ok(res);
  assert.equal(res.headers.get('content-length'), String(bytes));
  assert.equal(await res.text(), expected);
});

test('assets: "<" in the serialized base path is escaped as \\u003c (script-safe)', async () => {
  const manifest = makeManifest({
    'index.html': { body: TOKEN_INDEX, contentType: 'text/html; charset=utf-8' },
  });
  const basePath = '/a</script><x>';
  const expected = substitutedIndex(basePath);
  assert.ok(expected.includes('"/a\\u003c/script>\\u003cx>"'));
  assert.equal(expected.includes('</script><x>'), false);

  const handler = createAssetHandler(manifest, basePath);
  const res = handler('GET', '');
  assert.ok(res);
  const text = await res.text();
  assert.equal(text, expected);
  assert.equal(res.headers.get('content-length'), String(new TextEncoder().encode(text).byteLength));

  // The substituted literal still parses back to the original base path.
  const prefix = 'window.__CMS_BASE__=';
  const start = text.indexOf(prefix) + prefix.length;
  const end = text.indexOf(';', start);
  assert.equal(JSON.parse(text.slice(start, end)), basePath);
});

test('assets: Uint8Array index body is decoded, substituted, and re-encoded as UTF-8', async () => {
  const source = '<!doctype html><p>café __CMS_BASE_PATH_JSON__</p>';
  const manifest = makeManifest({
    'index.html': {
      body: new TextEncoder().encode(source),
      contentType: 'text/html; charset=utf-8',
    },
  });
  const expected = substitutedIndex('/admin', source);
  const expectedBytes = new TextEncoder().encode(expected);

  const handler = createAssetHandler(manifest, '/admin');
  for (const path of ['', '/index.html', '/spa/route']) {
    const res = handler('GET', path);
    assert.ok(res, path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8', path);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=0, must-revalidate', path);
    assert.equal(res.headers.get('content-length'), String(expectedBytes.byteLength), path);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), expectedBytes, path);
  }

  const head = handler('HEAD', '/index.html');
  assert.ok(head);
  assert.equal(head.headers.get('content-length'), String(expectedBytes.byteLength));
  assert.equal(head.body, null);
});

test('assets: base paths containing $ replacement patterns are substituted literally', async () => {
  const basePaths = ['/a$&b', '/a$$b', "/a$'b", '/a$`b', '/$&$$$\'$`', '/x$&/y$$'];
  for (const basePath of basePaths) {
    const json = JSON.stringify(basePath).replaceAll('<', '\\u003c');
    const expected = TOKEN_INDEX.replaceAll('__CMS_BASE_PATH_JSON__', () => json);
    // Guard: the token appears multiple times and every occurrence is replaced.
    assert.equal(TOKEN_INDEX.split('__CMS_BASE_PATH_JSON__').length - 1, 2);
    assert.equal(expected.split(json).length - 1, 2, basePath);
    assert.equal(expected.includes('__CMS_BASE_PATH_JSON__'), false, basePath);

    // String index body.
    const stringManifest = makeManifest({
      'index.html': { body: TOKEN_INDEX, contentType: 'text/html; charset=utf-8' },
    });
    const stringHandler = createAssetHandler(stringManifest, basePath);
    for (const path of ['', '/index.html']) {
      const res = stringHandler('GET', path);
      assert.ok(res, `${basePath} ${path}`);
      assert.equal(await res.text(), expected, `${basePath} ${path}`);
      const head = stringHandler('HEAD', path);
      assert.ok(head, `${basePath} ${path}`);
      assert.equal(
        head.headers.get('content-length'),
        String(new TextEncoder().encode(expected).byteLength),
        `${basePath} ${path}`,
      );
    }

    // Uint8Array index body.
    const bytesManifest = makeManifest({
      'index.html': {
        body: new TextEncoder().encode(TOKEN_INDEX),
        contentType: 'text/html; charset=utf-8',
      },
    });
    const bytesHandler = createAssetHandler(bytesManifest, basePath);
    const bytesRes = bytesHandler('GET', '');
    assert.ok(bytesRes, basePath);
    assert.equal(await bytesRes.text(), expected, basePath);

    // Each substituted literal parses back to the original base path.
    const prefix = 'window.__CMS_BASE__=';
    const start = expected.indexOf(prefix) + prefix.length;
    const end = expected.indexOf(';', start);
    assert.equal(JSON.parse(expected.slice(start, end)), basePath, basePath);
  }
});

test('assets: hashed assets under assets/* are not substituted and keep immutable cache', async () => {
  const assetBody = 'const token="__CMS_BASE_PATH_JSON__";';
  const manifest = makeManifest({
    'index.html': { body: TOKEN_INDEX, contentType: 'text/html; charset=utf-8' },
    'assets/app.abc12345.js': {
      body: assetBody,
      contentType: 'text/javascript; charset=utf-8',
    },
  });
  const handler = createAssetHandler(manifest, '/admin');
  const res = handler('GET', '/assets/app.abc12345.js');
  assert.ok(res);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(res.headers.get('content-length'), String(new TextEncoder().encode(assetBody).byteLength));
  assert.equal(await res.text(), assetBody);
});
