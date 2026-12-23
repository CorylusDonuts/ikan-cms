import test from 'node:test';
import assert from 'node:assert/strict';
import { panelAssets, panelRuntime } from '../src/panel/assets.generated.ts';
import {
  panelAssets as reexportedPanelAssets,
  panelRuntime as reexportedPanelRuntime,
} from '../src/assets.ts';
import type { AssetManifest, PanelRuntimeMetadata } from '../src/types.ts';

test('panel build: assets.generated exports a valid AssetManifest and runtime metadata', () => {
  assert.equal(reexportedPanelAssets, panelAssets);
  assert.equal(reexportedPanelRuntime, panelRuntime);
  const manifest: AssetManifest = panelAssets;
  const runtime: PanelRuntimeMetadata = panelRuntime;
  assert.equal(typeof runtime.svelte.version, 'string');
  assert.ok(runtime.svelte.version.length > 0);
  assert.ok(Object.keys(runtime.svelte.specifiers).length > 0);

  const keys = Object.keys(manifest);
  assert.ok(keys.length >= 3, 'expected index.html + js + css');

  for (const key of keys) {
    assert.equal(key.startsWith('/'), false, `key must be relative: ${key}`);
    assert.equal(key.includes('\\'), false, `key must use forward slashes: ${key}`);
    assert.equal(key, key.trim(), `key must not have whitespace: ${JSON.stringify(key)}`);
    const entry = manifest[key]!;
    assert.ok(
      typeof entry.body === 'string' || entry.body instanceof Uint8Array,
      `body type for ${key}`,
    );
    assert.equal(typeof entry.contentType, 'string', `content-type for ${key}`);
    assert.ok(entry.contentType.length > 0, `content-type non-empty for ${key}`);
    if (typeof entry.body === 'string') {
      assert.ok(entry.body.length > 0, `body non-empty for ${key}`);
    } else {
      assert.ok(entry.body.byteLength > 0, `bytes non-empty for ${key}`);
    }
  }
});

test('panel build: index.html keeps the base-path sentinel and bootstrap before import map/module script', () => {
  const index = panelAssets['index.html'];
  assert.ok(index, 'index.html exists');
  assert.equal(index.contentType, 'text/html; charset=utf-8');
  assert.equal(typeof index.body, 'string');
  const html = index.body as string;

  assert.ok(html.includes('__CMS_BASE_PATH_JSON__'), 'sentinel token survives the Vite build');
  assert.equal(
    (html.match(/__CMS_BASE_PATH_JSON__/g) ?? []).length,
    1,
    'sentinel appears exactly once',
  );
  assert.ok(html.includes('window.__CMS_BASE__ = __CMS_BASE_PATH_JSON__'));
  assert.ok(html.includes("document.createElement('base')"));
  assert.ok(html.includes("window.__CMS_BASE__==='/'?'/':window.__CMS_BASE__+'/'"));

  // Relative asset references resolve correctly via the injected <base>.
  assert.ok(html.includes('./assets/'), 'references assets relative to the page');
  assert.equal(/["'(]\/assets\//.test(html), false, 'no root-absolute /assets/ references');

  const bootstrapIndex = html.indexOf('window.__CMS_BASE__ = __CMS_BASE_PATH_JSON__');
  const importMapMatch = /<script\b[^>]*type\s*=\s*["']importmap["'][^>]*>/i.exec(html);
  const scriptModuleIndex = html.search(/<script[^>]*type="module"/);
  assert.ok(bootstrapIndex !== -1, 'bootstrap present');
  assert.ok(importMapMatch, 'import map present');
  assert.ok(scriptModuleIndex !== -1, 'module script present');
  assert.ok(bootstrapIndex < importMapMatch.index, 'bootstrap runs before the import map');
  assert.ok(importMapMatch.index < scriptModuleIndex, 'import map precedes the module script');
  assert.ok(
    html.indexOf('<base') === -1,
    'static <base> tag is injected at runtime, not baked in',
  );
});

test('panel build: hashed JS, shared runtime chunks, and CSS assets with expected content types', () => {
  const keys = Object.keys(panelAssets);
  const jsKeys = keys.filter((key) => /^assets\/.*\.js$/.test(key));
  const cssKeys = keys.filter((key) => /^assets\/.*\.css$/.test(key));
  assert.ok(jsKeys.length >= 1, 'hashed JS bundle emitted');
  assert.ok(cssKeys.length >= 1, 'hashed CSS bundle emitted');

  const panelJsKeys = jsKeys.filter((key) => /^assets\/index-[A-Za-z0-9_-]+\.js$/.test(key));
  const runtimeJsKeys = jsKeys.filter((key) => key.startsWith('assets/shared/svelte/'));
  assert.ok(panelJsKeys.length >= 1, 'hashed panel JS bundle emitted');
  assert.ok(runtimeJsKeys.length >= 1, 'shared Svelte runtime chunks emitted');
  assert.equal(
    panelJsKeys.length + runtimeJsKeys.length,
    jsKeys.length,
    'all JS assets are either panel bundles or shared Svelte runtime chunks',
  );

  for (const key of panelJsKeys) {
    const entry = panelAssets[key]!;
    assert.equal(entry.contentType, 'text/javascript; charset=utf-8');
    assert.equal(typeof entry.body, 'string');
    assert.ok((entry.body as string).length > 1000);
  }
  for (const key of runtimeJsKeys) {
    assert.match(key, /^assets\/shared\/svelte\/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.js$/);
    const entry = panelAssets[key]!;
    assert.equal(entry.contentType, 'text/javascript; charset=utf-8');
    assert.equal(typeof entry.body, 'string');
    assert.ok((entry.body as string).length > 0);
  }
  for (const key of cssKeys) {
    assert.match(key, /^assets\/index-[A-Za-z0-9_-]+\.css$/);
    const entry = panelAssets[key]!;
    assert.equal(entry.contentType, 'text/css; charset=utf-8');
    assert.equal(typeof entry.body, 'string');
    assert.ok((entry.body as string).length > 500);
  }

  const html = panelAssets['index.html']!.body as string;
  for (const key of [...panelJsKeys, ...cssKeys]) {
    assert.ok(html.includes(`./${key}`), `index.html references ./${key}`);
  }
  for (const key of Object.values(panelRuntime.svelte.specifiers)) {
    assert.ok(html.includes(`./${key}`), `import map references ./${key}`);
  }
});

test('panel build: entry content does not embed the base sentinel in hashed assets', () => {
  for (const [key, entry] of Object.entries(panelAssets)) {
    if (key === 'index.html') continue;
    if (typeof entry.body !== 'string') continue;
    assert.equal(
      entry.body.includes('__CMS_BASE_PATH_JSON__'),
      false,
      `${key} must not contain the index sentinel`,
    );
  }
});
