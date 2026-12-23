import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { panelAssets, panelRuntime } from '../src/panel/assets.generated.ts';
import {
  panelAssets as reexportedPanelAssets,
  panelRuntime as reexportedPanelRuntime,
} from '../src/assets.ts';
import {
  createImportMap,
  collectModuleSpecifiers,
  injectImportMap,
  isBareSpecifier,
  isHashedRuntimeKey,
  listSvelteRuntimeSpecifiers,
  RUNTIME_PREFIX,
  validateBuiltIndexHtml,
  validatePanelBuild,
} from '../scripts/build-panel-runtime.ts';
import type { AssetManifest, PanelRuntimeMetadata } from '../src/types.ts';

const require = createRequire(import.meta.url);

async function installedSveltePackage(): Promise<{ version: string; exports: Record<string, unknown> }> {
  const packagePath = require.resolve('svelte/package.json');
  const pkg = JSON.parse(await readFile(packagePath, 'utf8')) as {
    version: string;
    exports: Record<string, unknown>;
  };
  return { version: pkg.version, exports: pkg.exports };
}

function cloneAssets(manifest: AssetManifest): Record<string, { body: string | Uint8Array; contentType: string }> {
  const copy: Record<string, { body: string | Uint8Array; contentType: string }> = {};
  for (const [key, entry] of Object.entries(manifest)) {
    copy[key] = { body: entry.body, contentType: entry.contentType };
  }
  return copy;
}

function panelHtml(): string {
  const html = panelAssets['index.html']!.body;
  if (typeof html !== 'string') throw new Error('expected text index.html');
  return html;
}

function fixtureHtml(runtime: PanelRuntimeMetadata, options: {
  beforeImportMap?: string;
  afterImportMap?: string;
  moduleScript?: string;
} = {}): string {
  const importMap = `<script type="importmap">${JSON.stringify(createImportMap(runtime))}</script>`;
  return [
    '<!doctype html><html><head>',
    '<script>window.__CMS_BASE__ = __CMS_BASE_PATH_JSON__; (function(){var b=document.createElement(\'base\'); document.head.insertBefore(b, document.head.firstChild);})();</script>',
    options.beforeImportMap ?? '',
    importMap,
    options.afterImportMap ?? '',
    '</head><body>',
    options.moduleScript ?? '<script type="module" src="./assets/index-test.js"></script>',
    '</body></html>',
  ].join('\n');
}

function assertPlainError(fn: () => unknown, pattern: RegExp): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof Error, 'expected Error');
    assert.equal(err.constructor, Error, 'expected a plain Error');
    assert.match(err.message, pattern);
    return true;
  });
}

test('panel runtime: exports metadata with the installed Svelte version and full runtime specifier coverage', async () => {
  assert.equal(reexportedPanelAssets, panelAssets);
  assert.equal(reexportedPanelRuntime, panelRuntime);
  const runtime: PanelRuntimeMetadata = panelRuntime;
  const pkg = await installedSveltePackage();

  assert.equal(runtime.svelte.version, pkg.version);
  const expectedSpecifiers = listSvelteRuntimeSpecifiers(pkg.exports);
  assert.deepEqual(
    Object.keys(runtime.svelte.specifiers).sort(),
    [...expectedSpecifiers].sort(),
    'specifiers are derived from the installed svelte package exports',
  );

  const required = [
    'svelte',
    'svelte/internal/client',
    'svelte/internal/disclose-version',
    'svelte/internal/init-operations',
    'svelte/events',
    'svelte/store',
    'svelte/transition',
    'svelte/animate',
    'svelte/easing',
    'svelte/motion',
    'svelte/reactivity',
    'svelte/legacy',
    'svelte/attachments',
    'svelte/reactivity/window',
    'svelte/renderer',
    'svelte/internal/flags/async',
    'svelte/internal/flags/legacy',
    'svelte/internal/flags/tracing',
    'svelte/internal/flags/custom-renderer',
  ];
  for (const specifier of required) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(runtime.svelte.specifiers, specifier),
      `missing runtime specifier ${specifier}`,
    );
  }
  for (const excluded of ['svelte/compiler', 'svelte/server', 'svelte/internal/server', 'svelte/internal']) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(runtime.svelte.specifiers, excluded),
      false,
      `must not expose ${excluded}`,
    );
  }
});

test('panel runtime: every specifier maps to a hashed JS asset under assets/shared/svelte', () => {
  const manifest: AssetManifest = panelAssets;
  const runtime: PanelRuntimeMetadata = panelRuntime;

  for (const [specifier, key] of Object.entries(runtime.svelte.specifiers)) {
    assert.ok(key.startsWith(RUNTIME_PREFIX), `${specifier} key under runtime prefix: ${key}`);
    assert.ok(key.endsWith('.js'), `${specifier} key is JS: ${key}`);
    assert.ok(isHashedRuntimeKey(key), `${specifier} key is hashed: ${key}`);
    assert.equal(key.startsWith('/'), false);
    assert.equal(key.includes('..'), false);
    const asset = manifest[key];
    assert.ok(asset, `${specifier} asset exists: ${key}`);
    assert.equal(asset.contentType, 'text/javascript; charset=utf-8');
    assert.equal(typeof asset.body, 'string');
    assert.ok((asset.body as string).length > 0, `${specifier} asset non-empty`);
  }

  const runtimeKeys = Object.keys(manifest).filter((key) => key.startsWith(RUNTIME_PREFIX));
  assert.ok(runtimeKeys.length > Object.keys(runtime.svelte.specifiers).length, 'shared chunks emitted');
  for (const key of runtimeKeys) {
    assert.ok(isHashedRuntimeKey(key), `runtime chunk hashed: ${key}`);
    const asset = manifest[key]!;
    assert.equal(asset.contentType, 'text/javascript; charset=utf-8');
    assert.equal(typeof asset.body, 'string');
    const body = asset.body as string;
    assert.ok(body.length > 0);
    const imports = collectModuleSpecifiers(body, key);
    for (const specifier of imports) {
      assert.ok(
        specifier.startsWith('./') || specifier.startsWith('../'),
        `runtime chunk ${key} uses relative imports only (found ${specifier})`,
      );
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(key), specifier));
      assert.ok(manifest[target], `runtime chunk ${key} import ${specifier} resolves to ${target}`);
    }
  }

  // Facades re-export their module instead of duplicating the runtime.
  const sideEffectOnly = new Set([
    'svelte/internal/disclose-version',
    'svelte/internal/init-operations',
    'svelte/internal/flags/async',
    'svelte/internal/flags/legacy',
    'svelte/internal/flags/tracing',
    'svelte/internal/flags/custom-renderer',
  ]);
  for (const [specifier, key] of Object.entries(runtime.svelte.specifiers)) {
    const body = manifest[key]!.body as string;
    if (!sideEffectOnly.has(specifier)) {
      assert.match(body, /\bexport\s*[{*]/, `facade ${specifier} re-exports runtime exports`);
    }
  }
  const svelteFacade = manifest[runtime.svelte.specifiers.svelte]!.body as string;
  assert.ok(svelteFacade.length < 5000, 'svelte facade does not inline the whole runtime');
});

test('panel runtime: index.html import map covers specifiers with relative URLs in required order', () => {
  const html = panelHtml();
  const runtime: PanelRuntimeMetadata = panelRuntime;
  const matches = [...html.matchAll(/<script\b[^>]*type\s*=\s*["']importmap["'][^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(matches.length, 1, 'exactly one import map script');
  const importMap = JSON.parse(matches[0]![1]!) as { imports: Record<string, string> };
  assert.deepEqual(importMap, createImportMap(runtime));

  assert.deepEqual(
    Object.keys(importMap.imports).sort(),
    Object.keys(runtime.svelte.specifiers).sort(),
    'import map specifier keys match panelRuntime metadata',
  );
  for (const [specifier, key] of Object.entries(runtime.svelte.specifiers)) {
    const url = importMap.imports[specifier];
    assert.equal(url, `./${key}`);
    assert.ok(url!.startsWith('./assets/shared/svelte/'), 'relative URL under shared runtime dir');
    assert.equal(url!.startsWith('/'), false);
    assert.equal(url!.includes('..'), false);
    assert.ok(panelAssets[key], `import map target exists in panelAssets: ${key}`);
  }

  const sentinelCount = (html.match(/__CMS_BASE_PATH_JSON__/g) ?? []).length;
  assert.equal(sentinelCount, 1);
  const bootstrapIndex = html.indexOf('window.__CMS_BASE__ = __CMS_BASE_PATH_JSON__');
  const importMapIndex = matches[0]!.index!;
  assert.ok(bootstrapIndex !== -1 && bootstrapIndex < importMapIndex, 'bootstrap before import map');
  const moduleMatches = [...html.matchAll(/<script\b[^>]*type\s*=\s*["']module["'][^>]*>/gi)];
  assert.ok(moduleMatches.length > 0, 'module script present');
  for (const match of moduleMatches) {
    assert.ok(importMapIndex < match.index!, 'import map precedes every module script');
  }
  assert.equal(/["'(]\/assets\//.test(html), false, 'no root-absolute /assets/ references');
  assert.equal(html.includes('<base'), false, 'no static <base> tag');

  // Relative import map URLs resolve under any basePath when combined with
  // the injected document <base>.
  for (const basePath of ['/', '/admin', '/foo/bar']) {
    const baseHref = basePath === '/' ? '/' : `${basePath}/`;
    for (const [specifier, key] of Object.entries(runtime.svelte.specifiers)) {
      const url = importMap.imports[specifier]!;
      const resolved = new URL(url, `https://example.test${baseHref}`);
      assert.equal(resolved.pathname, `${baseHref}${key}`);
    }
  }
});

test('panel runtime: panel bundle externalizes Svelte imports and shared runtime is self-contained', () => {
  const runtime: PanelRuntimeMetadata = panelRuntime;
  const manifest: AssetManifest = panelAssets;
  const panelJsKeys = Object.keys(manifest).filter((key) => /^assets\/index-.*\.js$/.test(key));
  assert.ok(panelJsKeys.length >= 1);

  const bareSpecifiers = new Set<string>();
  for (const key of panelJsKeys) {
    const asset = manifest[key]!;
    assert.equal(typeof asset.body, 'string');
    const specifiers = collectModuleSpecifiers(asset.body as string, key);
    for (const specifier of specifiers) {
      if (isBareSpecifier(specifier)) {
        assert.ok(
          Object.prototype.hasOwnProperty.call(runtime.svelte.specifiers, specifier),
          `panel bundle ${key} bare import ${specifier} is mapped by panelRuntime`,
        );
        bareSpecifiers.add(specifier);
      } else {
        assert.equal(specifier.startsWith('/'), false, `panel bundle ${key} has no root-absolute imports`);
      }
    }
  }
  assert.ok(bareSpecifiers.has('svelte'), 'panel bundle imports svelte through the import map');
  assert.ok(
    bareSpecifiers.has('svelte/internal/client'),
    'compiled Svelte components import svelte/internal/client through the import map',
  );
  assert.ok(bareSpecifiers.has('svelte/internal/disclose-version'));
  assert.ok(bareSpecifiers.has('svelte/internal/init-operations'));
});

test('panel runtime: validation accepts the real build and rejects ordering/metadata violations', () => {
  const runtime: PanelRuntimeMetadata = panelRuntime;
  const validHtml = panelHtml();
  const validated = validateBuiltIndexHtml(validHtml, runtime, (key) => key in panelAssets);
  assert.deepEqual(validated.importMap, createImportMap(runtime));
  validatePanelBuild({ assets: cloneAssets(panelAssets), runtime });

  // Base bootstrap must appear before the import map.
  const reordered = fixtureHtml(runtime).replace(
    /(<script>window\.__CMS_BASE__[\s\S]*?<\/script>)\s*(<script type="importmap">[\s\S]*?<\/script>)/,
    '$2\n$1',
  );
  assert.notEqual(reordered, fixtureHtml(runtime));
  assertPlainError(() => validateBuiltIndexHtml(reordered, runtime, () => true), /bootstrap/);

  const moduleBeforeImportMap = fixtureHtml(runtime, {
    beforeImportMap: '<script type="module" src="./assets/index-early.js"></script>',
  });
  assertPlainError(
    () => validateBuiltIndexHtml(moduleBeforeImportMap, runtime, () => true),
    /import map must precede all module scripts/,
  );

  const noImportMap = fixtureHtml(runtime).replace(/<script type="importmap">[\s\S]*?<\/script>/, '');
  assertPlainError(() => validateBuiltIndexHtml(noImportMap, runtime, () => true), /exactly one import map/);

  const twoImportMaps = fixtureHtml(runtime, {
    afterImportMap: `<script type="importmap">${JSON.stringify(createImportMap(runtime))}</script>`,
  });
  assertPlainError(() => validateBuiltIndexHtml(twoImportMaps, runtime, () => true), /exactly one import map/);

  const duplicateSentinel = validHtml.replace('</head>', '<!-- __CMS_BASE_PATH_JSON__ --></head>');
  assertPlainError(() => validateBuiltIndexHtml(duplicateSentinel, runtime, (key) => key in panelAssets), /exactly once/);

  const staticBase = validHtml.replace('<head>', '<head><base href="/">');
  assertPlainError(() => validateBuiltIndexHtml(staticBase, runtime, (key) => key in panelAssets), /static <base>/);

  const rootAbsolute = validHtml.replace('<link rel="stylesheet"', '<link href="/assets/evil.js"><link rel="stylesheet"');
  assertPlainError(() => validateBuiltIndexHtml(rootAbsolute, runtime, (key) => key in panelAssets), /root-absolute/);

  const wrongTarget = validHtml.replace(
    `./${runtime.svelte.specifiers.svelte}`,
    './assets/shared/svelte/wrong-target.js',
  );
  assertPlainError(() => validateBuiltIndexHtml(wrongTarget, runtime, (key) => key in panelAssets), /must be/);

  const partialImports = createImportMap(runtime);
  delete partialImports.imports['svelte/store'];
  const partialHtml = fixtureHtml(runtime).replace(
    /<script type="importmap">[\s\S]*?<\/script>/,
    `<script type="importmap">${JSON.stringify(partialImports)}</script>`,
  );
  assertPlainError(() => validateBuiltIndexHtml(partialHtml, runtime, () => true), /do not match/);

  assertPlainError(
    () => validateBuiltIndexHtml(validHtml, runtime, (key) => key !== runtime.svelte.specifiers['svelte/store']),
    /missing asset/,
  );
});

test('panel runtime: import map injection enforces anchors and validates', () => {
  const runtime: PanelRuntimeMetadata = panelRuntime;
  const rawHtml = fixtureHtml(runtime).replace(/<script type="importmap">[\s\S]*?<\/script>\n?/, '');
  const injected = injectImportMap(rawHtml, runtime);
  const validated = validateBuiltIndexHtml(injected, runtime, (key) => key in panelAssets);
  assert.deepEqual(validated.importMap, createImportMap(runtime));
  const importMapIndex = injected.indexOf('<script type="importmap">');
  assert.ok(injected.indexOf('window.__CMS_BASE__') < importMapIndex);
  assert.ok(importMapIndex < injected.indexOf('type="module"'));

  assertPlainError(() => injectImportMap(injected, runtime), /already contains an import map/);
  assertPlainError(
    () => injectImportMap('<!doctype html><html><head></head><body></body></html>', runtime),
    /no module script/,
  );
});

test('panel runtime: validatePanelBuild rejects unmapped bare imports, bad runtime assets, and missing metadata', () => {
  const runtime: PanelRuntimeMetadata = panelRuntime;
  const panelJsKey = Object.keys(panelAssets).find((key) => /^assets\/index-.*\.js$/.test(key))!;
  assert.ok(panelJsKey);
  const storeKey = runtime.svelte.specifiers['svelte/store']!;

  const unmapped = cloneAssets(panelAssets);
  unmapped[panelJsKey]!.body = `${unmapped[panelJsKey]!.body as string}\nimport "totally-unmapped-lib";\n`;
  assertPlainError(() => validatePanelBuild({ assets: unmapped, runtime }), /unmapped bare import/);

  const runtimeBare = cloneAssets(panelAssets);
  runtimeBare[storeKey]!.body = 'import "svelte/store";\nexport * from "./shared-runtime-aaaaaaaa.js";\n';
  assertPlainError(() => validatePanelBuild({ assets: runtimeBare, runtime }), /relative imports/);

  const missingAsset = cloneAssets(panelAssets);
  delete missingAsset[runtime.svelte.specifiers.svelte!];
  assertPlainError(() => validatePanelBuild({ assets: missingAsset, runtime }), /missing asset/);

  const nonHashed: PanelRuntimeMetadata = {
    svelte: {
      version: runtime.svelte.version,
      specifiers: { ...runtime.svelte.specifiers, svelte: 'assets/shared/svelte/nohash.js' },
    },
  };
  assertPlainError(() => validatePanelBuild({ assets: cloneAssets(panelAssets), runtime: nonHashed }), /hashed/);

  const emptyVersion: PanelRuntimeMetadata = {
    svelte: { version: '', specifiers: runtime.svelte.specifiers },
  };
  assertPlainError(() => validatePanelBuild({ assets: cloneAssets(panelAssets), runtime: emptyVersion }), /version is empty/);

  const noExternalized = cloneAssets(panelAssets);
  noExternalized[panelJsKey]!.body = 'export const ok = 1;\n';
  assertPlainError(
    () => validatePanelBuild({ assets: noExternalized, runtime }),
    /no externalized Svelte runtime imports/,
  );
});
