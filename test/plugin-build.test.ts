import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { buildPluginAssets } from '../src/build/plugin-assets.ts';
import { createAssetHandler } from '../src/http/assets.ts';
import { panelRuntime as installedPanelRuntime } from '../src/assets.ts';
import type {
  AssetManifest,
  PanelRuntimeMetadata,
  PluginClientRef,
} from '../src/types.ts';

async function withTempProject(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ikan-plugin-build-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeFixtureFiles(
  root: string,
  files: Record<string, string | Uint8Array>,
): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function importGenerated(outFile: string): Promise<{
  pluginAssets: AssetManifest;
  pluginClients: Record<string, PluginClientRef>;
}> {
  const url = `${pathToFileURL(outFile).href}?v=${Date.now()}-${Math.random()}`;
  return (await import(url)) as {
    pluginAssets: AssetManifest;
    pluginClients: Record<string, PluginClientRef>;
  };
}

function textOf(asset: { body: string | Uint8Array }): string {
  if (typeof asset.body !== 'string') {
    throw new Error('expected text asset body');
  }
  return asset.body;
}

function bytesOf(asset: { body: string | Uint8Array }): Uint8Array {
  if (!(asset.body instanceof Uint8Array)) {
    throw new Error('expected binary asset body');
  }
  return asset.body;
}

async function materializeAssets(
  root: string,
  assets: AssetManifest,
): Promise<void> {
  for (const [key, asset] of Object.entries(assets)) {
    await writeFixtureFiles(root, { [key]: asset.body });
  }
}

async function captureWarnings<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; warnings: string[] }> {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((value) => String(value)).join(' '));
  };
  try {
    const result = await fn();
    return { result, warnings };
  } finally {
    console.warn = original;
  }
}

function unreferencedSharedAssetKeys(
  assets: AssetManifest,
  clients: Record<string, PluginClientRef>,
): string[] {
  const keys = Object.keys(assets);
  const basenames = new Map<string, string[]>();
  for (const key of keys) {
    const basename = path.posix.basename(key);
    const list = basenames.get(basename) ?? [];
    list.push(key);
    basenames.set(basename, list);
  }
  const queue: string[] = [];
  for (const client of Object.values(clients)) {
    queue.push(client.entry);
    if (client.css !== undefined) queue.push(client.css);
  }
  const visited = new Set<string>();
  const resolveRelative = (fromKey: string, ref: string): string | undefined => {
    const clean = ref.trim().split(/[?#]/)[0] ?? '';
    if (!clean.startsWith('.')) return undefined;
    return path.posix.normalize(path.posix.join(path.posix.dirname(fromKey), clean));
  };
  while (queue.length > 0) {
    const key = queue.shift()!;
    if (visited.has(key)) continue;
    const asset = assets[key];
    if (asset === undefined) continue;
    visited.add(key);
    if (typeof asset.body !== 'string') continue;
    const body = asset.body;
    if (key.endsWith('.js') || key.endsWith('.mjs')) {
      const importRe = /\b(?:from|import)\s*\(?\s*["'`]([^"'`]+)["'`]/g;
      let match: RegExpExecArray | null;
      while ((match = importRe.exec(body)) !== null) {
        const target = resolveRelative(key, match[1] ?? '');
        if (target !== undefined && assets[target] !== undefined && !visited.has(target)) {
          queue.push(target);
        }
      }
      for (const [basename, matched] of basenames) {
        if (!body.includes(basename)) continue;
        for (const target of matched) {
          if (!visited.has(target)) queue.push(target);
        }
      }
    } else if (key.endsWith('.css')) {
      const refRe = /(?:@import|url)\s*\(?\s*["']([^"']+)["']/g;
      let match: RegExpExecArray | null;
      while ((match = refRe.exec(body)) !== null) {
        const target = resolveRelative(key, match[1] ?? '');
        if (target !== undefined && assets[target] !== undefined && !visited.has(target)) {
          queue.push(target);
        }
      }
    }
  }
  return keys.filter(
    (key) => key.startsWith('assets/shared/auto/') && !visited.has(key),
  );
}

const SVELTE_FAKE_MARKER = 'FAKE_SVELTE_RUNTIME_BODY_MARKER';
const SVELTE_CLIENT_MARKER = 'FAKE_SVELTE_CLIENT_RUNTIME_MARKER';

async function writeFakeSveltePackage(root: string, version: string): Promise<void> {
  await writeFixtureFiles(root, {
    'node_modules/svelte/package.json': JSON.stringify({
      name: 'svelte',
      version,
      type: 'module',
      exports: {
        '.': './index.js',
        './internal/client': './internal-client.js',
        './store': './store.js',
      },
    }),
    'node_modules/svelte/index.js': `export const SVELTE_MARKER = ${JSON.stringify(SVELTE_FAKE_MARKER)}; export default function mount() { return SVELTE_MARKER; }\n`,
    'node_modules/svelte/internal-client.js': `export { SVELTE_MARKER as clientMarker } from './index.js'; export function clientRuntime() { return ${JSON.stringify(SVELTE_CLIENT_MARKER)}; }\n`,
    'node_modules/svelte/store.js': 'export function writable(v) { return { value: v }; }\n',
  });
}

const SVELTE_METADATA: PanelRuntimeMetadata = {
  svelte: {
    version: '5.61.1',
    specifiers: {
      svelte: 'assets/shared/svelte/svelte-5.61.1-abc123.js',
      'svelte/internal/client': 'assets/shared/svelte/internal-client-5.61.1-def456.js',
    },
  },
};

test('buildPluginAssets: emits standalone ESM, single CSS, chunks, binary assets, and generated module', async () => {
  await withTempProject(async (dir) => {
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    await writeFixtureFiles(dir, {
      'src/style.css': '.inbox-root { color: red; }\n',
      'src/extra.css': '.inbox-extra { background: url("./pic.png"); }\n',
      'src/lazy.ts': 'export function lazyValue(): string { return "lazy-value"; }\n',
      'src/dep.ts':
        'import "./extra.css";\nexport const READY: boolean = true;\nexport function depValue(): string { return "dep-value"; }\n',
      'src/entry.ts': [
        'import "./style.css";',
        'import pic from "./pic.png";',
        'import { READY, depValue } from "./dep.ts";',
        'export const ready: boolean = READY;',
        'export function info(): unknown[] { return [depValue(), pic]; }',
        'export default async function load(): Promise<unknown[]> {',
        '  const mod = await import("./lazy.ts");',
        '  return [mod.lazyValue(), depValue(), pic];',
        '}',
        '',
      ].join('\n'),
      'src/pic.png': pngBytes,
    });

    const entryPath = path.join(dir, 'src', 'entry.ts');
    const outFile = path.join(dir, 'generated', 'plugin-assets.generated.ts');
    const result = await buildPluginAssets({
      entries: { inbox: path.relative(process.cwd(), entryPath) },
      outFile,
    });

    const assetKeys = Object.keys(result.assets);
    assert.ok(assetKeys.length > 0);
    for (const key of assetKeys) {
      assert.ok(key.startsWith('assets/plugins/inbox/'), key);
    }

    const client = result.clients.inbox;
    assert.ok(client);
    assert.match(client.entry, /^assets\/plugins\/inbox\/index-[A-Za-z0-9_-]{8}\.js$/);
    assert.ok(client.css !== undefined);
    assert.match(client.css, /^assets\/plugins\/inbox\/style-[A-Za-z0-9_-]{8}\.css$/);
    assert.deepEqual(Object.keys(client).sort(), ['css', 'entry']);

    const cssKeys = assetKeys.filter((key) => key.endsWith('.css'));
    assert.equal(cssKeys.length, 1);
    const cssAsset = result.assets[cssKeys[0]!]!;
    const cssBody = textOf(cssAsset);
    assert.equal(cssAsset.contentType, 'text/css; charset=utf-8');
    assert.ok(cssBody.includes('.inbox-root'));
    assert.ok(cssBody.includes('.inbox-extra'));

    const entryAsset = result.assets[client.entry]!;
    const entryBody = textOf(entryAsset);
    assert.equal(entryAsset.contentType, 'text/javascript; charset=utf-8');
    assert.match(entryBody, /export\{[^}]*default/);
    assert.match(entryBody, /export\{[^}]*ready/);
    // Dynamic import stays relative and under the plugin directory.
    assert.match(entryBody, /import\([`'"]\.\/lazy-[A-Za-z0-9_-]{8}\.js[`'"]\)/);
    // No bare imports remain in the standalone entry.
    assert.doesNotMatch(entryBody, /\bfrom\s*["'][^./]/);
    assert.doesNotMatch(entryBody, /\bfrom\s*["']\.\./);
    assert.doesNotMatch(entryBody, /\bimport\s*["'][^./]/);

    const dashedKeys = assetKeys.filter((key) => /\/lazy-[A-Za-z0-9_-]{8}\.js$/.test(key));
    assert.equal(dashedKeys.length, 1);
    assert.equal(typeof result.assets[dashedKeys[0]!]!.body, 'string');
    assert.equal(result.assets[dashedKeys[0]!]!.contentType, 'text/javascript; charset=utf-8');

    const pngKeys = assetKeys.filter((key) => /\/pic-[A-Za-z0-9_-]{8}\.png$/.test(key));
    assert.equal(pngKeys.length, 1);
    const pngAsset = result.assets[pngKeys[0]!]!;
    assert.equal(pngAsset.contentType, 'image/png');
    assert.deepEqual(bytesOf(pngAsset), pngBytes);
    assert.ok(cssBody.includes(`./pic-`));

    // Generated TS module.
    const packageJson = JSON.parse(
      await readFile(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { name: string };
    const generatedSource = await readFile(outFile, 'utf8');
    assert.ok(generatedSource.startsWith('// AUTO-GENERATED by @ikan/cms/build. Do not edit by hand.\n'));
    assert.ok(
      generatedSource.includes(
        `import type { AssetManifest, PluginClientRef } from '${packageJson.name}';`,
      ),
    );
    assert.ok(generatedSource.includes('export const pluginAssets: AssetManifest = {'));
    assert.ok(
      generatedSource.includes('export const pluginClients: Record<string, PluginClientRef> = {'),
    );
    assert.deepEqual(await readdir(path.dirname(outFile)), [path.basename(outFile)]);

    const generated = await importGenerated(outFile);
    assert.deepEqual(Object.keys(generated.pluginAssets), assetKeys);
    assert.deepEqual(generated.pluginClients, result.clients);
    for (const key of assetKeys) {
      assert.equal(generated.pluginAssets[key]!.contentType, result.assets[key]!.contentType);
      const expectedBody = result.assets[key]!.body;
      const actualBody = generated.pluginAssets[key]!.body;
      if (typeof expectedBody === 'string') {
        assert.equal(actualBody, expectedBody, key);
      } else {
        assert.ok(actualBody instanceof Uint8Array, key);
        assert.deepEqual(actualBody, expectedBody, key);
      }
    }

    // Existing asset handler serves hashed plugin assets as immutable.
    const handler = createAssetHandler(result.assets, '/admin');
    const entryRes = handler('GET', `/${client.entry}`);
    assert.ok(entryRes);
    assert.equal(entryRes.status, 200);
    assert.equal(entryRes.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(entryRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');

    const cssRes = handler('GET', `/${client.css}`);
    assert.ok(cssRes);
    assert.equal(cssRes.headers.get('content-type'), 'text/css; charset=utf-8');
    assert.equal(cssRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');

    const pngRes = handler('GET', `/${pngKeys[0]!}`);
    assert.ok(pngRes);
    assert.equal(pngRes.headers.get('content-type'), 'image/png');
    assert.deepEqual(new Uint8Array(await pngRes.arrayBuffer()), pngBytes);
  });
});

test('buildPluginAssets: omits css when absent and honors minify:false', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'src/plain.js':
        'export function computeLabel(name) {\n  return `label:${name}`;\n}\nexport default computeLabel;\n',
    });
    const outFile = path.join(dir, 'assets.generated.ts');
    const result = await buildPluginAssets({
      entries: { plain: path.join(dir, 'src', 'plain.js') },
      outFile,
      minify: false,
    });

    const client = result.clients.plain;
    assert.ok(client);
    assert.match(client.entry, /^assets\/plugins\/plain\/index-[A-Za-z0-9_-]{8}\.js$/);
    assert.equal('css' in client, false);
    assert.equal(Object.keys(client).length, 1);
    assert.equal(
      Object.keys(result.assets).some((key) => key.endsWith('.css')),
      false,
    );
    const body = textOf(result.assets[client.entry]!);
    assert.ok(body.includes('computeLabel'));
    assert.ok(body.includes('\n'));

    const generated = await importGenerated(outFile);
    assert.deepEqual(generated.pluginClients.plain, client);
    assert.equal('css' in generated.pluginClients.plain!, false);
  });
});

test('buildPluginAssets: repeated builds are deterministic', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'src/entry.js': 'export const value = { answer: 42 };\nexport default value;\n',
    });
    const entry = path.join(dir, 'src', 'entry.js');
    const resultA = await buildPluginAssets({
      entries: { stable: entry },
      outFile: path.join(dir, 'out', 'a.ts'),
    });
    const resultB = await buildPluginAssets({
      entries: { stable: entry },
      outFile: path.join(dir, 'out', 'b.ts'),
    });
    assert.deepEqual(resultA, resultB);
    const sourceA = await readFile(path.join(dir, 'out', 'a.ts'), 'utf8');
    const sourceB = await readFile(path.join(dir, 'out', 'b.ts'), 'utf8');
    assert.equal(sourceA, sourceB);
  });
});

test('buildPluginAssets: rejects invalid inputs and missing entries with plain errors', async () => {
  await withTempProject(async (dir) => {
    const entry = path.join(dir, 'entry.js');
    await writeFixtureFiles(dir, { 'entry.js': 'export default 1;\n' });
    const outFile = path.join(dir, 'out.ts');

    await assert.rejects(
      () =>
        buildPluginAssets({
          entries: { Bad_ID: entry },
          outFile,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.constructor, Error);
        assert.match(err.message, /plugin id "Bad_ID" must match/);
        return true;
      },
    );

    await assert.rejects(
      () =>
        buildPluginAssets({
          entries: { missing: path.join(dir, 'does-not-exist.js') },
          outFile,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.constructor, Error);
        assert.match(err.message, /plugin "missing"/);
        assert.match(err.message, /not found/);
        return true;
      },
    );

    await assert.rejects(
      () =>
        buildPluginAssets({
          entries: { ok: entry },
          outFile: '',
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /outFile must be a non-empty string/);
        return true;
      },
    );
    assert.equal(await fileExists(outFile), false);
  });
});

test('buildPluginAssets: reports Vite failures, empty entries, and invalid outputs with plugin context', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'src/broken.js': 'export const = ;\n',
      'src/empty.js': '',
      'src/good.js': 'import "./style.css";\nexport const ok = true;\n',
      'src/style.css': '.ok { color: green; }\n',
    });
    const outFile = path.join(dir, 'out.ts');

    await assert.rejects(
      () =>
        buildPluginAssets({
          entries: { broken: path.join(dir, 'src', 'broken.js') },
          outFile,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.constructor, Error);
        assert.match(err.message, /plugin "broken"/);
        assert.match(err.message, /Vite build failed/);
        return true;
      },
    );

    await assert.rejects(
      () =>
        buildPluginAssets({
          entries: { empty: path.join(dir, 'src', 'empty.js') },
          outFile,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /plugin "empty"/);
        assert.match(err.message, /no content|missing JS output/);
        return true;
      },
    );

    const outsidePrefixPlugin: Plugin = {
      name: 'outside-prefix',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'assets/escaped-file.js',
          source: 'export const escaped = true;',
        });
      },
    };
    await assert.rejects(
      () =>
        buildPluginAssets({
          entries: { escaped: path.join(dir, 'src', 'good.js') },
          outFile,
          vitePlugins: [outsidePrefixPlugin],
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /plugin "escaped"/);
        assert.match(err.message, /outside expected prefix/);
        return true;
      },
    );

    const bareImportPlugin: Plugin = {
      name: 'inject-bare-import',
      renderChunk(code) {
        return `import "left-pad";\n${code}`;
      },
    };
    await assert.rejects(
      () =>
        buildPluginAssets({
          entries: { bare: path.join(dir, 'src', 'good.js') },
          outFile,
          vitePlugins: [bareImportPlugin],
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /plugin "bare"/);
        assert.match(err.message, /disallowed bare import "left-pad"/);
        return true;
      },
    );

    const extraCssPlugin: Plugin = {
      name: 'extra-css',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'assets/plugins/multi/extra-abcdefgh.css',
          source: '.extra { color: blue; }',
        });
      },
    };
    await assert.rejects(
      () =>
        buildPluginAssets({
          entries: { multi: path.join(dir, 'src', 'good.js') },
          outFile,
          vitePlugins: [extraCssPlugin],
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /plugin "multi"/);
        assert.match(err.message, /multiple CSS outputs/);
        return true;
      },
    );
    assert.equal(await fileExists(outFile), false);
  });
});

test('buildPluginAssets: shared framework groups emit versioned relative chunks and bundle single-use packages privately', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'node_modules/fakelib/package.json': JSON.stringify({
        name: 'fakelib',
        version: '1.2.3',
        type: 'module',
        exports: { '.': './index.js', './extra': './extra.js' },
      }),
      'node_modules/fakelib/index.js':
        'export const value = 7; export default function hello() { return "hello-from-fakelib"; }\n',
      'node_modules/fakelib/extra.js': 'export const extra = 9;\n',
      'node_modules/singlelib/package.json': JSON.stringify({
        name: 'singlelib',
        version: '3.4.5',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/singlelib/index.js': 'export const singleMarker = "single-private-marker";\n',
      'src/alpha.js':
        'import hello, { value } from "fakelib";\nimport { extra } from "fakelib/extra";\nexport const result = [hello(), value, extra];\n',
      'src/beta.js':
        'import hello, { value } from "fakelib";\nimport { extra } from "fakelib/extra";\nexport default function get() { return [hello(), value, extra]; }\n',
      'src/solo.js':
        'import { singleMarker } from "singlelib";\nexport const solo = singleMarker;\n',
    });

    const result = await buildPluginAssets({
      entries: {
        alpha: path.join(dir, 'src', 'alpha.js'),
        beta: path.join(dir, 'src', 'beta.js'),
        solo: path.join(dir, 'src', 'solo.js'),
      },
      outFile: path.join(dir, 'out', 'generated.ts'),
    });

    const sharedKeys = Object.keys(result.assets)
      .filter((key) => key.startsWith('assets/shared/'))
      .sort();
    assert.equal(sharedKeys.length, 2, sharedKeys.join(', '));
    const fakelibKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/fakelib-1\.2\.3-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    const extraKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/fakelib-extra-1\.2\.3-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    assert.ok(fakelibKey, sharedKeys.join(', '));
    assert.ok(extraKey, sharedKeys.join(', '));
    assert.equal(
      sharedKeys.some((key) => key.includes('singlelib')),
      false,
    );

    const fakelibAsset = result.assets[fakelibKey!]!;
    const extraAsset = result.assets[extraKey!]!;
    const fakelibBody = textOf(fakelibAsset);
    const extraBody = textOf(extraAsset);
    assert.equal(fakelibAsset.contentType, 'text/javascript; charset=utf-8');
    assert.equal(extraAsset.contentType, 'text/javascript; charset=utf-8');
    assert.doesNotMatch(fakelibBody, /\bfrom\s*["']/);
    assert.doesNotMatch(extraBody, /\bfrom\s*["']/);

    // Shared facade preserves all exports (including default) and is standalone.
    const fakelibModule = (await import(
      `data:text/javascript;base64,${Buffer.from(fakelibBody).toString('base64')}`
    )) as { default: () => string; value: number };
    assert.equal(fakelibModule.default(), 'hello-from-fakelib');
    assert.equal(fakelibModule.value, 7);
    const extraModule = (await import(
      `data:text/javascript;base64,${Buffer.from(extraBody).toString('base64')}`
    )) as { extra: number };
    assert.equal(extraModule.extra, 9);

    const fakelibBase = fakelibKey!.slice('assets/shared/auto/'.length);
    const extraBase = extraKey!.slice('assets/shared/auto/'.length);
    for (const id of ['alpha', 'beta']) {
      const entryBody = textOf(result.assets[result.clients[id]!.entry]!);
      assert.ok(
        entryBody.includes(`../../shared/auto/${fakelibBase}`),
        `${id} should import the versioned fakelib shared chunk`,
      );
      assert.ok(
        entryBody.includes(`../../shared/auto/${extraBase}`),
        `${id} should import the versioned fakelib/extra shared chunk`,
      );
      assert.doesNotMatch(entryBody, /\bfrom\s*["']fakelib/);
      assert.equal(entryBody.includes('hello-from-fakelib'), false);
    }

    const soloBody = textOf(result.assets[result.clients.solo!.entry]!);
    assert.ok(soloBody.includes('single-private-marker'));
    assert.equal(soloBody.includes('assets/shared'), false);
    assert.doesNotMatch(soloBody, /\bfrom\s*["']singlelib/);
  });
});

test('buildPluginAssets: different resolved package versions are never merged into shared chunks', async () => {
  await withTempProject(async (dir) => {
    const files: Record<string, string> = {};
    for (const [project, version, marker] of [
      ['v1', '1.2.3', 'shared-v1-marker'],
      ['v2', '2.0.0', 'shared-v2-marker'],
    ] as const) {
      files[`${project}/node_modules/fakelib/package.json`] = JSON.stringify({
        name: 'fakelib',
        version,
        type: 'module',
        exports: { '.': './index.js' },
      });
      files[`${project}/node_modules/fakelib/index.js`] =
        `export const versionMarker = ${JSON.stringify(marker)};\n`;
      files[`${project}/src/a.js`] =
        'import { versionMarker } from "fakelib";\nexport const marker = versionMarker;\n';
      files[`${project}/src/b.js`] =
        'import { versionMarker } from "fakelib";\nexport default versionMarker;\n';
    }
    await writeFixtureFiles(dir, files);

    const result = await buildPluginAssets({
      entries: {
        a1: path.join(dir, 'v1', 'src', 'a.js'),
        a2: path.join(dir, 'v1', 'src', 'b.js'),
        b1: path.join(dir, 'v2', 'src', 'a.js'),
        b2: path.join(dir, 'v2', 'src', 'b.js'),
      },
      outFile: path.join(dir, 'out.ts'),
    });

    const sharedKeys = Object.keys(result.assets).filter((key) =>
      key.startsWith('assets/shared/'),
    );
    assert.equal(sharedKeys.length, 0, sharedKeys.join(', '));

    for (const id of ['a1', 'a2']) {
      const body = textOf(result.assets[result.clients[id]!.entry]!);
      assert.ok(body.includes('shared-v1-marker'));
      assert.equal(body.includes('shared-v2-marker'), false);
      assert.equal(body.includes('assets/shared'), false);
    }
    for (const id of ['b1', 'b2']) {
      const body = textOf(result.assets[result.clients[id]!.entry]!);
      assert.ok(body.includes('shared-v2-marker'));
      assert.equal(body.includes('shared-v1-marker'), false);
      assert.equal(body.includes('assets/shared'), false);
    }
  });
});

test('buildPluginAssets: same package name/version in different directories is not shared', async () => {
  await withTempProject(async (dir) => {
    const files: Record<string, string> = {};
    for (const [project, marker] of [
      ['projectA', 'DIR_A_MARKER'],
      ['projectB', 'DIR_B_MARKER'],
    ] as const) {
      files[`${project}/node_modules/dirlib/package.json`] = JSON.stringify({
        name: 'dirlib',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      });
      files[`${project}/node_modules/dirlib/index.js`] =
        `export const marker = ${JSON.stringify(marker)};\n`;
      files[`${project}/src/a.js`] =
        'import { marker } from "dirlib";\nexport const a = marker;\n';
      files[`${project}/src/b.js`] =
        'import { marker } from "dirlib";\nexport default marker;\n';
    }
    await writeFixtureFiles(dir, files);
    const result = await buildPluginAssets({
      entries: {
        a1: path.join(dir, 'projectA', 'src', 'a.js'),
        a2: path.join(dir, 'projectA', 'src', 'b.js'),
        b1: path.join(dir, 'projectB', 'src', 'a.js'),
        b2: path.join(dir, 'projectB', 'src', 'b.js'),
      },
      outFile: path.join(dir, 'out.ts'),
    });
    const sharedKeys = Object.keys(result.assets).filter((key) =>
      key.startsWith('assets/shared/'),
    );
    assert.equal(sharedKeys.length, 0, sharedKeys.join(', '));
    for (const id of ['a1', 'a2']) {
      const body = textOf(result.assets[result.clients[id]!.entry]!);
      assert.ok(body.includes('DIR_A_MARKER'));
      assert.equal(body.includes('DIR_B_MARKER'), false);
    }
    for (const id of ['b1', 'b2']) {
      const body = textOf(result.assets[result.clients[id]!.entry]!);
      assert.ok(body.includes('DIR_B_MARKER'));
      assert.equal(body.includes('DIR_A_MARKER'), false);
    }
  });
});

test('buildPluginAssets: shared CommonJS packages preserve named and default exports', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'node_modules/cjslib/package.json': JSON.stringify({
        name: 'cjslib',
        version: '0.5.0',
        main: 'index.js',
      }),
      'node_modules/cjslib/index.js':
        'exports.greet = function (name) { return "hi " + name; }; exports.VALUE = 5;\n',
      'src/a.js':
        'import { greet, VALUE } from "cjslib";\nexport const out = [greet("a"), VALUE];\n',
      'src/b.js':
        'import { greet, VALUE } from "cjslib";\nexport default [greet("b"), VALUE];\n',
    });
    const result = await buildPluginAssets({
      entries: {
        a: path.join(dir, 'src', 'a.js'),
        b: path.join(dir, 'src', 'b.js'),
      },
      outFile: path.join(dir, 'out.ts'),
    });
    const sharedKey = Object.keys(result.assets).find((key) =>
      /^assets\/shared\/auto\/cjslib-0\.5\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    assert.ok(sharedKey);
    const body = textOf(result.assets[sharedKey!]!);
    const sharedModule = (await import(
      `data:text/javascript;base64,${Buffer.from(body).toString('base64')}`
    )) as { default: { greet: (name: string) => string; VALUE: number }; greet: (name: string) => string; VALUE: number };
    assert.equal(sharedModule.greet('x'), 'hi x');
    assert.equal(sharedModule.VALUE, 5);
    assert.equal(sharedModule.default.greet('y'), 'hi y');
    const entryBody = textOf(result.assets[result.clients.a!.entry]!);
    assert.match(entryBody, /\bfrom\s*["']\.\.\/\.\.\/shared\/auto\/cjslib-0\.5\.0-/);
  });
});

test('buildPluginAssets: shared group chunks externalize sibling shared dependencies to relative URLs', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'node_modules/react/package.json': JSON.stringify({
        name: 'react',
        version: '19.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/react/index.js':
        'export const REACT_MARKER = "react-runtime-body-marker";\nexport function createState() { return { runtime: "react-runtime-body-marker", count: 0 }; }\nexport default { createState };\n',
      'node_modules/react-dom/package.json': JSON.stringify({
        name: 'react-dom',
        version: '19.0.0',
        type: 'module',
        exports: { './client': './client.js' },
      }),
      'node_modules/react-dom/client.js':
        'import { createState } from "react";\nimport { scheduleTask } from "scheduler";\nexport function createRoot() { return { dom: "react-dom-body-marker", root: scheduleTask(createState) }; }\nexport const DOM_MARKER = "react-dom-body-marker";\n',
      'node_modules/scheduler/package.json': JSON.stringify({
        name: 'scheduler',
        version: '0.25.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/scheduler/index.js':
        'export function scheduleTask(fn) { return { scheduler: "scheduler-body-marker", value: fn() }; }\nexport const SCHEDULER_MARKER = "scheduler-body-marker";\n',
      'src/a.js':
        'import { createState } from "react";\nimport { createRoot } from "react-dom/client";\nexport const a = [createState, createRoot];\n',
      'src/b.js':
        'import { createState } from "react";\nimport { createRoot } from "react-dom/client";\nexport default [createState, createRoot];\n',
    });

    const result = await buildPluginAssets({
      entries: {
        a: path.join(dir, 'src', 'a.js'),
        b: path.join(dir, 'src', 'b.js'),
      },
      outFile: path.join(dir, 'out.ts'),
    });

    const sharedKeys = Object.keys(result.assets)
      .filter((key) => key.startsWith('assets/shared/auto/'))
      .sort();
    const reactKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/react-19\.0\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    const domKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/react-dom-client-19\.0\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    const schedulerKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/scheduler-0\.25\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    const schedulerBodyKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/shared-scheduler-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    const reactCommonKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/shared-react-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    const schedulerCommonKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/shared-scheduler-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    assert.ok(reactKey, sharedKeys.join(', '));
    assert.ok(domKey, sharedKeys.join(', '));
    assert.ok(reactCommonKey, sharedKeys.join(', '));
    assert.ok(schedulerCommonKey, sharedKeys.join(', '));
    assert.ok(schedulerBodyKey, sharedKeys.join(', '));

    const domBody = textOf(result.assets[domKey!]!);
    const allSharedText = sharedKeys
      .map((key) => textOf(result.assets[key]!))
      .join('\n');
    assert.ok(allSharedText.includes('react-runtime-body-marker'));
    assert.ok(allSharedText.includes('scheduler-body-marker'));
    assert.ok(domBody.includes('react-dom-body-marker'));

    // react-dom/client must reference the shared react/scheduler modules
    // instead of duplicating their runtime modules.
    const reactCommonBase = path.posix.basename(reactCommonKey!);
    const schedulerCommonBase = path.posix.basename(schedulerCommonKey!);
    assert.match(
      domBody,
      new RegExp(
        `\\bfrom\\s*["']\\./${reactCommonBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`,
      ),
    );
    assert.match(
      domBody,
      new RegExp(
        `\\bfrom\\s*["']\\./${schedulerCommonBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`,
      ),
    );
    assert.equal(domBody.includes('react-runtime-body-marker'), false);
    assert.equal(domBody.includes('scheduler-body-marker'), false);

    for (const id of ['a', 'b']) {
      const entryBody = textOf(result.assets[result.clients[id]!.entry]!);
      assert.ok(entryBody.includes(`../../shared/auto/${path.posix.basename(reactKey!)}`));
      assert.ok(entryBody.includes(`../../shared/auto/${path.posix.basename(domKey!)}`));
    }
  });
});

test('buildPluginAssets: sanitizes unsafe emitted asset and chunk names to safe segments', async () => {
  await withTempProject(async (dir) => {
    const pngA = new Uint8Array([1, 2, 3, 4]);
    const pngB = new Uint8Array([5, 6, 7, 8]);
    await writeFixtureFiles(dir, {
      'src/my file.png': pngA,
      'src/café file.png': pngB,
      'src/my lazy.js': 'export const lazyValue = "lazy-value";\n',
      'src/my style.css': '.my-space { background: url("./my file.png"); }\n',
      'src/entry.js': [
        'import "./my style.css";',
        'import a from "./my file.png";',
        'import b from "./café file.png";',
        'export const images = [a, b];',
        'export const load = () => import("./my lazy.js");',
        '',
      ].join('\n'),
    });

    const result = await buildPluginAssets({
      entries: { safe: path.join(dir, 'src', 'entry.js') },
      outFile: path.join(dir, 'out.ts'),
    });
    const keys = Object.keys(result.assets);
    const safeKeyRe = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
    for (const key of keys) {
      assert.match(key, safeKeyRe, key);
      assert.equal(/[^\x20-\x7e]/.test(key), false, key);
      assert.equal(key.includes(' '), false, key);
      assert.ok(key.startsWith('assets/plugins/safe/'), key);
    }
    assert.equal(keys.some((key) => key.includes('café') || key.includes('my file')), false);

    const client = result.clients.safe!;
    assert.match(client.entry, /^assets\/plugins\/safe\/index-[A-Za-z0-9_-]{8}\.js$/);
    assert.ok(client.css !== undefined);
    assert.match(client.css!, /^assets\/plugins\/safe\/style-[A-Za-z0-9_-]{8}\.css$/);

    const myPngKey = keys.find((key) => /\/my-file-[A-Za-z0-9_-]{8}\.png$/.test(key));
    const cafePngKey = keys.find((key) => /\/cafe-file-[A-Za-z0-9_-]{8}\.png$/.test(key));
    const lazyKey = keys.find((key) => /\/my-lazy-[A-Za-z0-9_-]{8}\.js$/.test(key));
    assert.ok(myPngKey, keys.join(', '));
    assert.ok(cafePngKey, keys.join(', '));
    assert.ok(lazyKey, keys.join(', '));
    assert.deepEqual(bytesOf(result.assets[myPngKey!]!), pngA);
    assert.deepEqual(bytesOf(result.assets[cafePngKey!]!), pngB);

    const entryBody = textOf(result.assets[client.entry]!);
    assert.ok(entryBody.includes(path.posix.basename(myPngKey!)));
    assert.ok(entryBody.includes(path.posix.basename(cafePngKey!)));
    assert.ok(entryBody.includes(`./${path.posix.basename(lazyKey!)}`));
    const cssBody = textOf(result.assets[client.css!]!);
    assert.ok(cssBody.includes(`./${path.posix.basename(myPngKey!)}`));

    const handler = createAssetHandler(result.assets, '/admin');
    for (const key of keys) {
      const res = handler('GET', `/${key}`);
      assert.ok(res, key);
      assert.equal(res.status, 200, key);
    }
  });
});

test('buildPluginAssets: rejects unsafe emitted keys from Vite plugins with plain errors', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, { 'src/entry.js': 'export const ok = true;\n' });
    const unsafeKeyPlugin: Plugin = {
      name: 'unsafe-key',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'assets/plugins/unsafe/bad file.png',
          source: new Uint8Array([1, 2, 3]),
        });
      },
    };
    await assert.rejects(
      () =>
        buildPluginAssets({
          entries: { unsafe: path.join(dir, 'src', 'entry.js') },
          outFile: path.join(dir, 'out.ts'),
          vitePlugins: [unsafeKeyPlugin],
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.constructor, Error);
        assert.match(err.message, /plugin "unsafe"/);
        assert.match(err.message, /invalid path segment|bad file/);
        return true;
      },
    );
  });
});

test('buildPluginAssets: dynamic import scanner handles template literals and emits no key aliases', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, { 'src/entry.js': 'export const ok = true;\n' });
    const entry = path.join(dir, 'src', 'entry.js');
    const outFile = path.join(dir, 'out.ts');

    const relativeTemplatePlugin: Plugin = {
      name: 'relative-template',
      renderChunk(code) {
        return `${code}\nexport const lazy = (name) => import(\`./chunks/\${name}.js\`);`;
      },
    };
    const ok = await buildPluginAssets({
      entries: { tmpl: entry },
      outFile,
      vitePlugins: [relativeTemplatePlugin],
    });
    const okBody = textOf(ok.assets[ok.clients.tmpl!.entry]!);
    assert.ok(okBody.includes('./chunks/'));
    assert.match(okBody, /\$\{[^}]+\}\.js/);

    for (const [label, spec] of [
      ['absolute-template', '`/abs/${name}.js`'],
      ['protocol-relative-template', '`//cdn.example/${name}.js`'],
      ['protocol-template', '`https://cdn.example/${name}.js`'],
      ['bare-template', '`pkg/${name}.js`'],
    ] as const) {
      const plugin: Plugin = {
        name: label,
        renderChunk(code) {
          return `${code}\nexport const badLazy = (name) => import(${spec});`;
        },
      };
      await assert.rejects(
        () =>
          buildPluginAssets({
            entries: { tmpl: entry },
            outFile,
            vitePlugins: [plugin],
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.constructor, Error);
          assert.match(err.message, /plugin "tmpl"/);
          assert.match(err.message, /absolute\/protocol import|disallowed bare import/);
          return true;
        },
        label,
      );
    }

    const aliasPlugin: Plugin = {
      name: 'inject-emitted-key-import',
      generateBundle(_options, bundle) {
        const chunk = Object.values(bundle).find(
          (item) => item.type === 'chunk' && item.isEntry,
        );
        if (chunk && chunk.type === 'chunk') {
          chunk.code = `import ${JSON.stringify(chunk.fileName)};\n${chunk.code}`;
        }
      },
    };
    await assert.rejects(
      () =>
        buildPluginAssets({
          entries: { alias: entry },
          outFile,
          vitePlugins: [aliasPlugin],
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.constructor, Error);
        assert.match(err.message, /plugin "alias"/);
        assert.match(err.message, /disallowed bare import/);
        return true;
      },
    );
  });
});

test('buildPluginAssets: auto-shared narrow ESM facades tree-shake unused exports and leave single-entry packages private', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'node_modules/tree-lib/package.json': JSON.stringify({
        name: 'tree-lib',
        version: '2.1.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/tree-lib/index.js':
        'export const used = "TREE_USED_MARKER";\nexport const unused = "TREE_UNUSED_MARKER";\nexport default "TREE_DEFAULT_MARKER";\n',
      'node_modules/single-tree/package.json': JSON.stringify({
        name: 'single-tree',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/single-tree/index.js':
        'export const used = "SINGLE_USED_MARKER";\nexport const unused = "SINGLE_UNUSED_MARKER";\n',
      'src/a.js': 'import { used } from "tree-lib";\nexport const a = used;\n',
      'src/b.js': 'import { used } from "tree-lib";\nexport default used;\n',
      'src/solo.js':
        'import { used } from "single-tree";\nexport const solo = used;\n',
    });

    const result = await buildPluginAssets({
      entries: {
        a: path.join(dir, 'src', 'a.js'),
        b: path.join(dir, 'src', 'b.js'),
        solo: path.join(dir, 'src', 'solo.js'),
      },
      outFile: path.join(dir, 'out.ts'),
    });

    const sharedKeys = Object.keys(result.assets).filter((key) =>
      key.startsWith('assets/shared/'),
    );
    assert.equal(sharedKeys.length, 1, sharedKeys.join(', '));
    const sharedKey = sharedKeys[0]!;
    assert.match(
      sharedKey,
      /^assets\/shared\/auto\/tree-lib-2\.1\.0-[A-Za-z0-9_-]{8}\.js$/,
    );
    const sharedBody = textOf(result.assets[sharedKey]!);
    assert.ok(sharedBody.includes('TREE_USED_MARKER'));
    assert.equal(sharedBody.includes('TREE_UNUSED_MARKER'), false);
    assert.equal(sharedBody.includes('TREE_DEFAULT_MARKER'), false);

    const sharedBase = path.posix.basename(sharedKey);
    for (const id of ['a', 'b']) {
      const body = textOf(result.assets[result.clients[id]!.entry]!);
      assert.ok(body.includes(`../../shared/auto/${sharedBase}`));
      assert.equal(body.includes('TREE_USED_MARKER'), false);
      assert.doesNotMatch(body, /\bfrom\s*["']tree-lib/);
    }

    const soloBody = textOf(result.assets[result.clients.solo!.entry]!);
    assert.ok(soloBody.includes('SINGLE_USED_MARKER'));
    assert.equal(soloBody.includes('SINGLE_UNUSED_MARKER'), false);
    assert.equal(soloBody.includes('assets/shared'), false);
    assert.equal(
      Object.keys(result.assets).some((key) => key.includes('single-tree')),
      false,
    );
  });
});

test('buildPluginAssets: wildcard namespaces/dynamic/export-star and default/named/re-export bindings select facades safely', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'node_modules/wild-lib/package.json': JSON.stringify({
        name: 'wild-lib',
        version: '3.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/wild-lib/index.js':
        'export const w1 = "WILD_ONE_MARKER";\nexport const w2 = "WILD_TWO_MARKER";\nexport default "WILD_DEFAULT_MARKER";\n',
      'node_modules/default-named-lib/package.json': JSON.stringify({
        name: 'default-named-lib',
        version: '1.5.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/default-named-lib/index.js':
        'export const used = "DN_USED_MARKER";\nexport const unused = "DN_UNUSED_MARKER";\nexport default "DN_DEFAULT_MARKER";\n',
      'node_modules/re-lib/package.json': JSON.stringify({
        name: 're-lib',
        version: '1.1.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/re-lib/index.js':
        'export const used = "RE_USED_MARKER";\nexport const unused = "RE_UNUSED_MARKER";\n',
      'src/w-ns.js':
        'import * as ns from "wild-lib";\nexport const keys = Object.keys(ns);\n',
      'src/w-dyn.js':
        'export function load() { return import("wild-lib"); }\n',
      'src/w-star.js': 'export * from "wild-lib";\n',
      'src/dn1.js':
        'import def, { used } from "default-named-lib";\nexport const d = [def, used];\n',
      'src/dn2.js':
        'import def2, { used as u2 } from "default-named-lib";\nexport default [def2, u2];\n',
      'src/re1.js': 'export { used as publicUsed } from "re-lib";\n',
      'src/re2.js': 'export { used as otherUsed } from "re-lib";\n',
    });

    const result = await buildPluginAssets({
      entries: {
        'w-ns': path.join(dir, 'src', 'w-ns.js'),
        'w-dyn': path.join(dir, 'src', 'w-dyn.js'),
        'w-star': path.join(dir, 'src', 'w-star.js'),
        dn1: path.join(dir, 'src', 'dn1.js'),
        dn2: path.join(dir, 'src', 'dn2.js'),
        re1: path.join(dir, 'src', 're1.js'),
        re2: path.join(dir, 'src', 're2.js'),
      },
      outFile: path.join(dir, 'out.ts'),
    });

    const sharedKeys = Object.keys(result.assets).filter((key) =>
      key.startsWith('assets/shared/'),
    );
    const wildKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/wild-lib-3\.0\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    const dnKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/default-named-lib-1\.5\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    const reKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/re-lib-1\.1\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    assert.ok(wildKey, sharedKeys.join(', '));
    assert.ok(dnKey, sharedKeys.join(', '));
    assert.ok(reKey, sharedKeys.join(', '));
    assert.equal(sharedKeys.length, 3, sharedKeys.join(', '));

    const wildBody = textOf(result.assets[wildKey!]!);
    assert.ok(wildBody.includes('WILD_ONE_MARKER'));
    assert.ok(wildBody.includes('WILD_TWO_MARKER'));
    assert.ok(wildBody.includes('WILD_DEFAULT_MARKER'));
    const wildBase = path.posix.basename(wildKey!);
    const wNsBody = textOf(result.assets[result.clients['w-ns']!.entry]!);
    assert.ok(wNsBody.includes(`../../shared/auto/${wildBase}`));
    const wDynBody = textOf(result.assets[result.clients['w-dyn']!.entry]!);
    assert.ok(wDynBody.includes(`../../shared/auto/${wildBase}`));
    const wStarBody = textOf(result.assets[result.clients['w-star']!.entry]!);
    assert.ok(wStarBody.includes(`../../shared/auto/${wildBase}`));

    const dnBody = textOf(result.assets[dnKey!]!);
    assert.ok(dnBody.includes('DN_USED_MARKER'));
    assert.ok(dnBody.includes('DN_DEFAULT_MARKER'));
    assert.equal(dnBody.includes('DN_UNUSED_MARKER'), false);
    const dnBase = path.posix.basename(dnKey!);
    for (const id of ['dn1', 'dn2']) {
      const body = textOf(result.assets[result.clients[id]!.entry]!);
      assert.ok(body.includes(`../../shared/auto/${dnBase}`));
      assert.equal(body.includes('DN_USED_MARKER'), false);
    }

    const reBody = textOf(result.assets[reKey!]!);
    assert.ok(reBody.includes('RE_USED_MARKER'));
    assert.equal(reBody.includes('RE_UNUSED_MARKER'), false);
    const reBase = path.posix.basename(reKey!);
    for (const id of ['re1', 're2']) {
      const body = textOf(result.assets[result.clients[id]!.entry]!);
      assert.ok(body.includes(`../../shared/auto/${reBase}`));
      assert.equal(body.includes('RE_USED_MARKER'), false);
    }
  });
});

test('buildPluginAssets: side-effect-only imports execute the shared package and stay tree-shaken', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'node_modules/side-lib/package.json': JSON.stringify({
        name: 'side-lib',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/side-lib/index.js':
        'globalThis.__ikanSideEffectCount = (globalThis.__ikanSideEffectCount || 0) + 1;\nglobalThis.__ikanSideEffectMarker = "SIDE_EFFECT_MARKER";\nexport const sideUnused = "SIDE_UNUSED_MARKER";\n',
      'src/s1.js': 'import "side-lib";\nexport const value = 1;\n',
      'src/s2.js': 'import "side-lib";\nexport const value = 2;\n',
    });

    const result = await buildPluginAssets({
      entries: {
        s1: path.join(dir, 'src', 's1.js'),
        s2: path.join(dir, 'src', 's2.js'),
      },
      outFile: path.join(dir, 'out.ts'),
    });
    const sharedKeys = Object.keys(result.assets).filter((key) =>
      key.startsWith('assets/shared/'),
    );
    assert.equal(sharedKeys.length, 1, sharedKeys.join(', '));
    const sharedKey = sharedKeys[0]!;
    assert.match(
      sharedKey,
      /^assets\/shared\/auto\/side-lib-1\.0\.0-[A-Za-z0-9_-]{8}\.js$/,
    );
    const sharedBody = textOf(result.assets[sharedKey]!);
    assert.ok(sharedBody.includes('SIDE_EFFECT_MARKER'));
    assert.equal(sharedBody.includes('SIDE_UNUSED_MARKER'), false);
    const sharedBase = path.posix.basename(sharedKey);
    for (const id of ['s1', 's2']) {
      const body = textOf(result.assets[result.clients[id]!.entry]!);
      assert.ok(body.includes(`../../shared/auto/${sharedBase}`));
      assert.equal(body.includes('SIDE_EFFECT_MARKER'), false);
    }

    const globalRecord = globalThis as typeof globalThis & {
      __ikanSideEffectCount?: number;
      __ikanSideEffectMarker?: string;
    };
    delete globalRecord.__ikanSideEffectCount;
    delete globalRecord.__ikanSideEffectMarker;
    await import(`data:text/javascript;base64,${Buffer.from(sharedBody).toString('base64')}`);
    assert.equal(globalRecord.__ikanSideEffectCount, 1);
    assert.equal(globalRecord.__ikanSideEffectMarker, 'SIDE_EFFECT_MARKER');
    delete globalRecord.__ikanSideEffectCount;
    delete globalRecord.__ikanSideEffectMarker;
  });
});

test('buildPluginAssets: shared CJS packages with sibling requires execute correctly in Node', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'node_modules/cjs-child/package.json': JSON.stringify({
        name: 'cjs-child',
        version: '1.0.0',
        main: 'index.js',
      }),
      'node_modules/cjs-child/index.js': 'exports.childValue = 41;\n',
      'node_modules/cjs-parent/package.json': JSON.stringify({
        name: 'cjs-parent',
        version: '1.0.0',
        main: 'index.js',
      }),
      'node_modules/cjs-parent/internal.js': 'exports.internalValue = 7;\n',
      'node_modules/cjs-parent/index.js':
        'const child = require("cjs-child");\nconst internal = require("./internal.js");\nexports.parentValue = child.childValue + 1;\nexports.internalValue = internal.internalValue;\n',
      'src/a.js':
        'import { parentValue, internalValue } from "cjs-parent";\nexport const result = [parentValue, internalValue];\n',
      'src/b.js':
        'import { parentValue } from "cjs-parent";\nexport default parentValue;\n',
    });
    const result = await buildPluginAssets({
      entries: {
        a: path.join(dir, 'src', 'a.js'),
        b: path.join(dir, 'src', 'b.js'),
      },
      outFile: path.join(dir, 'out.ts'),
    });
    const sharedKeys = Object.keys(result.assets).filter((key) =>
      key.startsWith('assets/shared/auto/'),
    );
    assert.ok(
      sharedKeys.some((key) =>
        /^assets\/shared\/auto\/cjs-parent-1\.0\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
      ),
      sharedKeys.join(', '),
    );
    const childSharedKeys = sharedKeys.filter((key) => !key.includes('/cjs-parent-'));
    assert.ok(childSharedKeys.length > 0, sharedKeys.join(', '));
    const childSharedText = childSharedKeys
      .map((key) => textOf(result.assets[key]!))
      .join('\n');
    assert.ok(
      childSharedText.includes('childValue') || childSharedText.includes('41'),
      sharedKeys.join(', '),
    );
    for (const key of Object.keys(result.assets)) {
      const asset = result.assets[key]!;
      if (typeof asset.body === 'string') {
        assert.equal(asset.body.includes('Calling `require`'), false, key);
        assert.equal(/require is not defined/.test(asset.body), false, key);
      }
    }
    const runtimeDir = path.join(dir, 'runtime');
    await materializeAssets(runtimeDir, result.assets);
    const modA = (await import(
      `${pathToFileURL(path.join(runtimeDir, result.clients.a!.entry)).href}?contract=${Date.now()}`
    )) as { result: number[] };
    const modB = (await import(
      `${pathToFileURL(path.join(runtimeDir, result.clients.b!.entry)).href}?contract=${Date.now()}`
    )) as { default: number };
    assert.deepEqual(modA.result, [42, 7]);
    assert.equal(modB.default, 42);
  });
});

test('buildPluginAssets: parser treats default bindings literally named type and as as default imports', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'node_modules/keyword-lib/package.json': JSON.stringify({
        name: 'keyword-lib',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/keyword-lib/index.js':
        'export const x = "KEYWORD_X_MARKER";\nexport const unused = "KEYWORD_UNUSED_MARKER";\nexport default "KEYWORD_DEFAULT_MARKER";\n',
      'node_modules/as-lib/package.json': JSON.stringify({
        name: 'as-lib',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/as-lib/index.js': 'export default "AS_DEFAULT_MARKER";\n',
      'src/t1.js':
        'import type from "keyword-lib";\nexport const value = type;\n',
      'src/t2.js':
        'import type, { x } from "keyword-lib";\nexport const value = [type, x];\n',
      'src/a1.js': 'import as from "as-lib";\nexport const value = as;\n',
      'src/a2.js': 'import as from "as-lib";\nexport default as;\n',
    });
    const result = await buildPluginAssets({
      entries: {
        t1: path.join(dir, 'src', 't1.js'),
        t2: path.join(dir, 'src', 't2.js'),
        a1: path.join(dir, 'src', 'a1.js'),
        a2: path.join(dir, 'src', 'a2.js'),
      },
      outFile: path.join(dir, 'out.ts'),
    });
    const sharedKeys = Object.keys(result.assets).filter((key) =>
      key.startsWith('assets/shared/auto/'),
    );
    const keywordKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/keyword-lib-1\.0\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    const asKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/as-lib-1\.0\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    assert.ok(keywordKey, sharedKeys.join(', '));
    assert.ok(asKey, sharedKeys.join(', '));
    const keywordBody = textOf(result.assets[keywordKey!]!);
    assert.ok(keywordBody.includes('KEYWORD_DEFAULT_MARKER'));
    assert.ok(keywordBody.includes('KEYWORD_X_MARKER'));
    assert.equal(keywordBody.includes('KEYWORD_UNUSED_MARKER'), false);
    const asBody = textOf(result.assets[asKey!]!);
    assert.ok(asBody.includes('AS_DEFAULT_MARKER'));
    const keywordMod = (await import(
      `data:text/javascript;base64,${Buffer.from(keywordBody).toString('base64')}`
    )) as { default: string; x: string };
    assert.equal(keywordMod.default, 'KEYWORD_DEFAULT_MARKER');
    assert.equal(keywordMod.x, 'KEYWORD_X_MARKER');
    const asMod = (await import(
      `data:text/javascript;base64,${Buffer.from(asBody).toString('base64')}`
    )) as { default: string };
    assert.equal(asMod.default, 'AS_DEFAULT_MARKER');
    for (const id of ['t1', 't2']) {
      const entryBody = textOf(result.assets[result.clients[id]!.entry]!);
      assert.ok(
        entryBody.includes(`../../shared/auto/${path.posix.basename(keywordKey!)}`),
      );
    }
    for (const id of ['a1', 'a2']) {
      const entryBody = textOf(result.assets[result.clients[id]!.entry]!);
      assert.ok(entryBody.includes(`../../shared/auto/${path.posix.basename(asKey!)}`));
    }
  });
});

test('buildPluginAssets: shared packages importing Svelte externalize mapped runtime specifiers when panel reuse is active', async () => {
  await withTempProject(async (dir) => {
    await writeFakeSveltePackage(dir, '5.61.1');
    await writeFixtureFiles(dir, {
      'node_modules/svelte-wrapper/package.json': JSON.stringify({
        name: 'svelte-wrapper',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/svelte-wrapper/index.js':
        'import mount, { SVELTE_MARKER } from "svelte";\nimport { clientMarker } from "svelte/internal/client";\nexport function wrap() { return [typeof mount, SVELTE_MARKER, clientMarker]; }\nexport const WRAPPER_MARKER = "WRAPPER_MARKER";\n',
      'src/a.js':
        'import { wrap, WRAPPER_MARKER } from "svelte-wrapper";\nexport const a = [wrap(), WRAPPER_MARKER];\n',
      'src/b.js':
        'import { wrap } from "svelte-wrapper";\nexport default wrap();\n',
    });
    const result = await buildPluginAssets({
      entries: {
        a: path.join(dir, 'src', 'a.js'),
        b: path.join(dir, 'src', 'b.js'),
      },
      outFile: path.join(dir, 'out.ts'),
      panelRuntime: SVELTE_METADATA,
    });
    const sharedKeys = Object.keys(result.assets).filter((key) =>
      key.startsWith('assets/shared/auto/'),
    );
    const wrapperKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/svelte-wrapper-1\.0\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    assert.ok(wrapperKey, sharedKeys.join(', '));
    const wrapperBody = textOf(result.assets[wrapperKey!]!);
    assert.match(wrapperBody, /\bfrom\s*["']svelte["']/);
    assert.match(wrapperBody, /\bfrom\s*["']svelte\/internal\/client["']/);
    assert.equal(wrapperBody.includes(SVELTE_FAKE_MARKER), false);
    assert.equal(wrapperBody.includes(SVELTE_CLIENT_MARKER), false);
    const allText = Object.values(result.assets)
      .map((asset) => (typeof asset.body === 'string' ? asset.body : ''))
      .join('\n');
    assert.equal(allText.includes(SVELTE_FAKE_MARKER), false);
    assert.equal(allText.includes(SVELTE_CLIENT_MARKER), false);
    for (const id of ['a', 'b']) {
      const body = textOf(result.assets[result.clients[id]!.entry]!);
      assert.ok(
        body.includes(`../../shared/auto/${path.posix.basename(wrapperKey!)}`),
      );
      assert.equal(body.includes(SVELTE_FAKE_MARKER), false);
    }
  });
});

test('buildPluginAssets: shared Svelte externalization stays active alongside an unrelated mismatched entry', async () => {
  await withTempProject(async (dir) => {
    await writeFakeSveltePackage(dir, '5.61.1');
    await writeFixtureFiles(dir, {
      'node_modules/svelte-wrapper/package.json': JSON.stringify({
        name: 'svelte-wrapper',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/svelte-wrapper/index.js':
        'import mount, { SVELTE_MARKER } from "svelte";\nexport const wrapped = () => [typeof mount, SVELTE_MARKER];\n',
      'node_modules/lib/package.json': JSON.stringify({
        name: 'lib',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/lib/index.js':
        'import { V4_MARKER } from "svelte";\nexport const fromLib = V4_MARKER;\n',
      'node_modules/lib/node_modules/svelte/package.json': JSON.stringify({
        name: 'svelte',
        version: '4.2.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/lib/node_modules/svelte/index.js':
        'export const V4_MARKER = "MIXED_NESTED_V4_MARKER";\n',
      'src/w1.js': 'import { wrapped } from "svelte-wrapper";\nexport const w1 = wrapped();\n',
      'src/w2.js': 'import { wrapped } from "svelte-wrapper";\nexport default wrapped();\n',
      'src/bad.js': 'import { fromLib } from "lib";\nexport const bad = fromLib;\n',
    });
    const { result, warnings } = await captureWarnings(() =>
      buildPluginAssets({
        entries: {
          w1: path.join(dir, 'src', 'w1.js'),
          w2: path.join(dir, 'src', 'w2.js'),
          bad: path.join(dir, 'src', 'bad.js'),
        },
        outFile: path.join(dir, 'out.ts'),
        panelRuntime: SVELTE_METADATA,
      }),
    );
    assert.ok(
      warnings.some((warning) => warning.includes('"bad"')),
      warnings.join('\n'),
    );
    const wrapperKey = Object.keys(result.assets).find((key) =>
      /^assets\/shared\/auto\/svelte-wrapper-1\.0\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    assert.ok(wrapperKey, Object.keys(result.assets).join(', '));
    const wrapperBody = textOf(result.assets[wrapperKey!]!);
    assert.match(wrapperBody, /\bfrom\s*["']svelte["']/);
    assert.equal(wrapperBody.includes(SVELTE_FAKE_MARKER), false);
    const libKey = Object.keys(result.assets).find((key) =>
      /^assets\/shared\/auto\/lib-1\.0\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    assert.equal(libKey, undefined);
    const badBody = textOf(result.assets[result.clients.bad!.entry]!);
    assert.ok(badBody.includes('MIXED_NESTED_V4_MARKER'));
    assert.doesNotMatch(badBody, /\bfrom\s*["']svelte/);
    const allText = Object.values(result.assets)
      .map((asset) => (typeof asset.body === 'string' ? asset.body : ''))
      .join('\n');
    assert.equal(allText.includes(SVELTE_FAKE_MARKER), false);
  });
});

test('buildPluginAssets: nested transitive Svelte version mismatch disables panel reuse and warns per entry', async () => {
  await withTempProject(async (dir) => {
    await writeFakeSveltePackage(dir, '5.61.1');
    await writeFixtureFiles(dir, {
      'node_modules/lib/package.json': JSON.stringify({
        name: 'lib',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/lib/index.js':
        'import { V4_MARKER } from "svelte";\nexport const fromLib = V4_MARKER;\n',
      'node_modules/lib/node_modules/svelte/package.json': JSON.stringify({
        name: 'svelte',
        version: '4.2.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/lib/node_modules/svelte/index.js':
        'export const V4_MARKER = "NESTED_SVELTE_V4_MARKER";\nexport default function mountV4() { return V4_MARKER; }\n',
      'src/a.js':
        'import { fromLib } from "lib";\nexport const a = fromLib;\n',
      'src/b.js':
        'import { fromLib } from "lib";\nexport default fromLib;\n',
    });
    const { result, warnings } = await captureWarnings(() =>
      buildPluginAssets({
        entries: {
          'entry-a': path.join(dir, 'src', 'a.js'),
          'entry-b': path.join(dir, 'src', 'b.js'),
        },
        outFile: path.join(dir, 'out.ts'),
        panelRuntime: SVELTE_METADATA,
      }),
    );
    assert.ok(
      warnings.some((warning) => warning.includes('entry-a')),
      warnings.join('\n'),
    );
    assert.ok(
      warnings.some((warning) => warning.includes('entry-b')),
      warnings.join('\n'),
    );
    const allText = Object.values(result.assets)
      .map((asset) => (typeof asset.body === 'string' ? asset.body : ''))
      .join('\n');
    assert.ok(allText.includes('NESTED_SVELTE_V4_MARKER'));
    assert.equal(/from\s*["']svelte/.test(allText), false);
    assert.equal(
      Object.keys(result.assets).some((key) => key.startsWith('assets/shared/svelte/')),
      false,
    );
    for (const id of ['entry-a', 'entry-b']) {
      const body = textOf(result.assets[result.clients[id]!.entry]!);
      assert.doesNotMatch(body, /\bfrom\s*["']svelte/);
    }
  });
});

test('buildPluginAssets: aliased and virtual bare imports are not auto-shared', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'package.json': JSON.stringify({ name: 'app', version: '1.0.0' }),
      'src/util.js':
        'export const utilValue = "ALIAS_UTIL_MARKER";\nexport const aliasValue = "HOST_NAME_ALIAS_MARKER";\n',
      'node_modules/sharedlib/package.json': JSON.stringify({
        name: 'sharedlib',
        version: '1.2.3',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/sharedlib/index.js':
        'export const sharedValue = "SHARED_LIB_MARKER";\n',
      'src/a.js':
        'import { utilValue } from "@/util";\nimport { aliasValue } from "app/util";\nimport { virtualValue } from "virtual:helper";\nimport { sharedValue } from "sharedlib";\nexport const a = [utilValue, aliasValue, virtualValue, sharedValue];\n',
      'src/b.js':
        'import { utilValue } from "@/util";\nimport { aliasValue } from "app/util";\nimport { virtualValue } from "virtual:helper";\nimport { sharedValue } from "sharedlib";\nexport default [utilValue, aliasValue, virtualValue, sharedValue];\n',
    });
    const utilsFile = path.join(dir, 'src', 'util.js');
    const aliasPlugin: Plugin = {
      name: 'fixture-alias',
      enforce: 'pre',
      resolveId(source) {
        if (source === '@/util' || source === 'app/util') return utilsFile;
        return null;
      },
    };
    const virtualPlugin: Plugin = {
      name: 'fixture-virtual',
      enforce: 'pre',
      resolveId(source) {
        if (source === 'virtual:helper') return '\0virtual:helper';
        return null;
      },
      load(id) {
        if (id === '\0virtual:helper') {
          return 'export const virtualValue = "VIRTUAL_HELPER_MARKER";';
        }
        return null;
      },
    };
    const result = await buildPluginAssets({
      entries: {
        a: path.join(dir, 'src', 'a.js'),
        b: path.join(dir, 'src', 'b.js'),
      },
      outFile: path.join(dir, 'out.ts'),
      vitePlugins: [aliasPlugin, virtualPlugin],
    });
    const sharedKeys = Object.keys(result.assets).filter((key) =>
      key.startsWith('assets/shared/'),
    );
    assert.equal(sharedKeys.length, 1, sharedKeys.join(', '));
    assert.match(
      sharedKeys[0]!,
      /^assets\/shared\/auto\/sharedlib-1\.2\.3-[A-Za-z0-9_-]{8}\.js$/,
    );
    const sharedBody = textOf(result.assets[sharedKeys[0]!]!);
    assert.ok(sharedBody.includes('SHARED_LIB_MARKER'));
    for (const id of ['a', 'b']) {
      const body = textOf(result.assets[result.clients[id]!.entry]!);
      assert.ok(body.includes('ALIAS_UTIL_MARKER'));
      assert.ok(body.includes('HOST_NAME_ALIAS_MARKER'));
      assert.ok(body.includes('VIRTUAL_HELPER_MARKER'));
      assert.ok(
        body.includes(`../../shared/auto/${path.posix.basename(sharedKeys[0]!)}`),
      );
    }
  });
});

test('buildPluginAssets: shared package CSS is loaded through per-plugin client.css wrappers', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'node_modules/styledlib/package.json': JSON.stringify({
        name: 'styledlib',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/styledlib/style.css': '.styled-shared { color: red; }\n',
      'node_modules/styledlib/index.js':
        'import "./style.css";\nexport const styledValue = "STYLED_LIB_VALUE";\n',
      'src/own.css': '.own-class { color: blue; }\n',
      'src/with-own.js':
        'import "./own.css";\nimport { styledValue } from "styledlib";\nexport const value = styledValue;\n',
      'src/no-own.js':
        'import { styledValue } from "styledlib";\nexport const value = styledValue;\n',
    });
    const result = await buildPluginAssets({
      entries: {
        'with-own': path.join(dir, 'src', 'with-own.js'),
        'no-own': path.join(dir, 'src', 'no-own.js'),
      },
      outFile: path.join(dir, 'out.ts'),
    });
    const sharedCssKey = Object.keys(result.assets).find((key) =>
      /^assets\/shared\/auto\/styledlib-1\.0\.0-[A-Za-z0-9_-]{8}\.css$/.test(key),
    );
    assert.ok(sharedCssKey, Object.keys(result.assets).join(', '));
    const sharedCssBody = textOf(result.assets[sharedCssKey!]!);
    assert.ok(sharedCssBody.includes('.styled-shared'));
    const sharedCssBase = path.posix.basename(sharedCssKey!);
    const cssKeys = Object.keys(result.assets).filter((key) => key.endsWith('.css'));
    for (const id of ['with-own', 'no-own']) {
      const client = result.clients[id]!;
      assert.ok(client.css !== undefined);
      assert.match(
        client.css!,
        new RegExp(`^assets/plugins/${id}/style-[0-9a-f]{8}\\.css$`),
      );
      const wrapper = textOf(result.assets[client.css!]!);
      assert.ok(
        wrapper.includes(`@import "../../shared/auto/${sharedCssBase}";`),
        wrapper,
      );
      if (id === 'with-own') assert.ok(wrapper.includes('.own-class'));
      // Exactly one CSS asset per plugin directory (the wrapper).
      const pluginCssKeys = Object.keys(result.assets).filter(
        (key) => key.startsWith(`assets/plugins/${id}/`) && key.endsWith('.css'),
      );
      assert.deepEqual(pluginCssKeys, [client.css]);
    }
    for (const key of cssKeys) {
      assert.ok(
        key === sharedCssKey ||
          Object.values(result.clients).some((client) => client.css === key),
        `orphan CSS asset ${key}`,
      );
    }
    const handler = createAssetHandler(result.assets, '/admin');
    for (const key of cssKeys) {
      const res = handler('GET', `/${key}`);
      assert.ok(res, key);
      assert.equal(res.status, 200, key);
      assert.equal(res.headers.get('content-type'), 'text/css; charset=utf-8', key);
    }
  });
});

test('buildPluginAssets: CJS packages with non-static getter exports are not auto-shared', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'node_modules/getterlib/package.json': JSON.stringify({
        name: 'getterlib',
        version: '1.0.0',
        main: 'index.js',
      }),
      'node_modules/getterlib/index.js':
        'Object.defineProperty(exports, "dynamic", { enumerable: true, get: function () { return "GETTER_VALUE"; } });\nexports.staticVal = "STATIC_VALUE";\n',
      'src/named-entry.js':
        'import { dynamic, staticVal } from "getterlib";\nexport const named = [dynamic, staticVal];\n',
      'src/ns-entry.js':
        'import * as ns from "getterlib";\nexport const nsValues = [ns.dynamic, ns.staticVal, Object.keys(ns).sort()];\n',
      'node_modules/single-getter/package.json': JSON.stringify({
        name: 'single-getter',
        version: '1.0.0',
        main: 'index.js',
      }),
      'node_modules/single-getter/index.js':
        'Object.defineProperty(exports, "dynamic", { enumerable: true, get: function () { return "SINGLE_GETTER_VALUE"; } });\nexports.fixed = "SINGLE_FIXED";\n',
      'src/single-entry.js':
        'import { dynamic, fixed } from "single-getter";\nexport const single = [dynamic, fixed];\n',
    });
    const { result, warnings } = await captureWarnings(() =>
      buildPluginAssets({
        entries: {
          'named-entry': path.join(dir, 'src', 'named-entry.js'),
          'ns-entry': path.join(dir, 'src', 'ns-entry.js'),
          'single-entry': path.join(dir, 'src', 'single-entry.js'),
        },
        outFile: path.join(dir, 'out.ts'),
      }),
    );
    assert.equal(
      Object.keys(result.assets).some((key) => key.startsWith('assets/shared/')),
      false,
    );
    assert.ok(
      warnings.some(
        (warning) =>
          warning.includes('getterlib') &&
          warning.includes('named-entry') &&
          warning.includes('ns-entry'),
      ),
      warnings.join('\n'),
    );
    assert.equal(
      warnings.some((warning) => warning.includes('single-getter')),
      false,
      warnings.join('\n'),
    );
    const namedBody = textOf(result.assets[result.clients['named-entry']!.entry]!);
    assert.ok(namedBody.includes('GETTER_VALUE'));
    assert.ok(namedBody.includes('STATIC_VALUE'));
    const namedMod = (await import(
      `data:text/javascript;base64,${Buffer.from(namedBody).toString('base64')}`
    )) as { named: string[] };
    assert.deepEqual(namedMod.named, ['GETTER_VALUE', 'STATIC_VALUE']);
    const nsBody = textOf(result.assets[result.clients['ns-entry']!.entry]!);
    const nsMod = (await import(
      `data:text/javascript;base64,${Buffer.from(nsBody).toString('base64')}`
    )) as { nsValues: [string, string, string[]] };
    assert.equal(nsMod.nsValues[0], 'GETTER_VALUE');
    assert.equal(nsMod.nsValues[1], 'STATIC_VALUE');
    assert.deepEqual(nsMod.nsValues[2], ['default', 'dynamic', 'staticVal']);
    const singleBody = textOf(result.assets[result.clients['single-entry']!.entry]!);
    const singleMod = (await import(
      `data:text/javascript;base64,${Buffer.from(singleBody).toString('base64')}`
    )) as { single: string[] };
    assert.deepEqual(singleMod.single, ['SINGLE_GETTER_VALUE', 'SINGLE_FIXED']);
  });
});

test('buildPluginAssets: subpath facades of one package share internal module state', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'node_modules/statelib/package.json': JSON.stringify({
        name: 'statelib',
        version: '1.0.0',
        type: 'module',
        exports: { './a': './a.js', './b': './b.js' },
      }),
      'node_modules/statelib/state.js':
        'export const state = { count: 0 };\nexport function bump() { state.count += 1; return state.count; }\n',
      'node_modules/statelib/a.js':
        'import { bump } from "./state.js";\nexport function a() { return bump(); }\n',
      'node_modules/statelib/b.js':
        'import { bump } from "./state.js";\nexport function b() { return bump(); }\n',
      'src/entry-a.js':
        'import { a } from "statelib/a";\nexport function getA() { return a(); }\n',
      'src/entry-b.js':
        'import { b } from "statelib/b";\nexport function getB() { return b(); }\n',
    });
    const result = await buildPluginAssets({
      entries: {
        'entry-a': path.join(dir, 'src', 'entry-a.js'),
        'entry-b': path.join(dir, 'src', 'entry-b.js'),
      },
      outFile: path.join(dir, 'out.ts'),
    });
    const sharedKeys = Object.keys(result.assets).filter((key) =>
      key.startsWith('assets/shared/auto/'),
    );
    assert.ok(
      sharedKeys.some((key) =>
        /^assets\/shared\/auto\/statelib-a-1\.0\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
      ),
      sharedKeys.join(', '),
    );
    assert.ok(
      sharedKeys.some((key) =>
        /^assets\/shared\/auto\/statelib-b-1\.0\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
      ),
      sharedKeys.join(', '),
    );
    const runtimeDir = path.join(dir, 'runtime');
    await materializeAssets(runtimeDir, result.assets);
    const modA = (await import(
      `${pathToFileURL(path.join(runtimeDir, result.clients['entry-a']!.entry)).href}?subpath=${Date.now()}`
    )) as { getA: () => number };
    const modB = (await import(
      `${pathToFileURL(path.join(runtimeDir, result.clients['entry-b']!.entry)).href}?subpath=${Date.now()}`
    )) as { getB: () => number };
    assert.equal(modA.getA(), 1);
    assert.equal(modB.getB(), 2);
    assert.equal(modA.getA(), 3);
  });
});

test('buildPluginAssets: CJS require of Svelte runtime disables panel reuse and executes without require shims', async () => {
  await withTempProject(async (dir) => {
    await writeFakeSveltePackage(dir, '5.61.1');
    await writeFixtureFiles(dir, {
      'src/helper.cjs':
        'const svelte = require("svelte");\nmodule.exports = { value: svelte.SVELTE_MARKER };\n',
      'src/a.js':
        'import helper from "./helper.cjs";\nexport const result = helper.value;\n',
      'src/b.js':
        'import helper from "./helper.cjs";\nexport default helper.value;\n',
    });
    const { result, warnings } = await captureWarnings(() =>
      buildPluginAssets({
        entries: {
          a: path.join(dir, 'src', 'a.js'),
          b: path.join(dir, 'src', 'b.js'),
        },
        outFile: path.join(dir, 'out.ts'),
        panelRuntime: SVELTE_METADATA,
      }),
    );
    assert.ok(
      warnings.some((warning) => warning.includes('"a"') && warning.includes('require()')),
      warnings.join('\n'),
    );
    assert.ok(
      warnings.some((warning) => warning.includes('"b"') && warning.includes('require()')),
      warnings.join('\n'),
    );
    assert.equal(
      Object.keys(result.assets).some((key) => key.startsWith('assets/shared/')),
      false,
    );
    for (const id of ['a', 'b']) {
      const code = textOf(result.assets[result.clients[id]!.entry]!);
      assert.equal(code.includes('Calling `require`'), false, id);
      assert.doesNotMatch(code, /\bfrom\s*["']svelte/);
      assert.ok(code.includes(SVELTE_FAKE_MARKER), id);
      const mod = (await import(
        `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
      )) as { result?: string; default?: string };
      assert.equal(mod.result ?? mod.default, SVELTE_FAKE_MARKER, id);
    }
  });
});

test('buildPluginAssets: CJS require of an auto-shared package from private code keeps it private and executes', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'node_modules/sharedlib/package.json': JSON.stringify({
        name: 'sharedlib',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/sharedlib/index.js': 'export const value = "CJS_SHARED_VALUE";\n',
      'src/helper.cjs':
        'const lib = require("sharedlib");\nmodule.exports = { value: lib.value };\n',
      'src/a.js':
        'import helper from "./helper.cjs";\nimport { value } from "sharedlib";\nexport const result = [helper.value, value];\n',
      'src/b.js':
        'import { value } from "sharedlib";\nexport default value;\n',
    });
    const { result, warnings } = await captureWarnings(() =>
      buildPluginAssets({
        entries: {
          a: path.join(dir, 'src', 'a.js'),
          b: path.join(dir, 'src', 'b.js'),
        },
        outFile: path.join(dir, 'out.ts'),
      }),
    );
    assert.ok(
      warnings.some(
        (warning) =>
          warning.includes('"sharedlib"') && warning.includes('require()'),
      ),
      warnings.join('\n'),
    );
    assert.equal(
      Object.keys(result.assets).some((key) => key.startsWith('assets/shared/')),
      false,
    );
    for (const id of ['a', 'b']) {
      const code = textOf(result.assets[result.clients[id]!.entry]!);
      assert.equal(code.includes('Calling `require`'), false, id);
    }
    const modA = (await import(
      `data:text/javascript;base64,${Buffer.from(
        textOf(result.assets[result.clients.a!.entry]!),
      ).toString('base64')}`
    )) as { result: string[] };
    const modB = (await import(
      `data:text/javascript;base64,${Buffer.from(
        textOf(result.assets[result.clients.b!.entry]!),
      ).toString('base64')}`
    )) as { default: string };
    assert.deepEqual(modA.result, ['CJS_SHARED_VALUE', 'CJS_SHARED_VALUE']);
    assert.equal(modB.default, 'CJS_SHARED_VALUE');
  });
});

test('buildPluginAssets: shared CJS package require() of Svelte bundles runtime without panel externalization', async () => {
  await withTempProject(async (dir) => {
    await writeFakeSveltePackage(dir, '5.61.1');
    await writeFixtureFiles(dir, {
      'node_modules/cjswrap/package.json': JSON.stringify({
        name: 'cjswrap',
        version: '1.0.0',
        main: 'index.js',
      }),
      'node_modules/cjswrap/index.js':
        'const svelte = require("svelte");\nexports.wrapped = function () { return [svelte.SVELTE_MARKER, typeof svelte.default]; };\n',
      'src/a.js':
        'import { wrapped } from "cjswrap";\nexport const value = wrapped();\n',
      'src/b.js':
        'import { wrapped } from "cjswrap";\nexport default wrapped();\n',
    });
    const { result, warnings } = await captureWarnings(() =>
      buildPluginAssets({
        entries: {
          a: path.join(dir, 'src', 'a.js'),
          b: path.join(dir, 'src', 'b.js'),
        },
        outFile: path.join(dir, 'out.ts'),
        panelRuntime: SVELTE_METADATA,
      }),
    );
    assert.ok(
      warnings.some((warning) => warning.includes('"a"') && warning.includes('require()')),
      warnings.join('\n'),
    );
    assert.ok(
      warnings.some((warning) => warning.includes('"b"') && warning.includes('require()')),
      warnings.join('\n'),
    );
    const sharedKeys = Object.keys(result.assets).filter((key) =>
      key.startsWith('assets/shared/'),
    );
    assert.ok(
      sharedKeys.some((key) => /\/cjswrap-1\.0\.0-[A-Za-z0-9_-]{8}\.js$/.test(key)),
      sharedKeys.join(', '),
    );
    for (const key of Object.keys(result.assets)) {
      const asset = result.assets[key]!;
      if (typeof asset.body !== 'string') continue;
      assert.equal(asset.body.includes('Calling `require`'), false, key);
      assert.doesNotMatch(asset.body, /\bfrom\s*["']svelte/);
    }
    const sharedText = sharedKeys
      .map((key) => textOf(result.assets[key]!))
      .join('\n');
    assert.ok(sharedText.includes(SVELTE_FAKE_MARKER));
    const runtimeDir = path.join(dir, 'runtime');
    await materializeAssets(runtimeDir, result.assets);
    const modA = (await import(
      `${pathToFileURL(path.join(runtimeDir, result.clients.a!.entry)).href}?cjs=${Date.now()}`
    )) as { value: [string, string] };
    const modB = (await import(
      `${pathToFileURL(path.join(runtimeDir, result.clients.b!.entry)).href}?cjs=${Date.now()}`
    )) as { default: [string, string] };
    assert.deepEqual(modA.value, [SVELTE_FAKE_MARKER, 'function']);
    assert.deepEqual(modB.default, [SVELTE_FAKE_MARKER, 'function']);
  });
});

test('buildPluginAssets: shared common CSS and lazy-chunk CSS are mapped to facade CSS wrappers', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'node_modules/cssmulti/package.json': JSON.stringify({
        name: 'cssmulti',
        version: '1.0.0',
        type: 'module',
        exports: { './a': './a.js', './b': './b.js' },
      }),
      'node_modules/cssmulti/common.css': '.common-css { color: red; }\n',
      'node_modules/cssmulti/a.js': 'import "./common.css";\nexport const a = "CSS_A";\n',
      'node_modules/cssmulti/b.js': 'import "./common.css";\nexport const b = "CSS_B";\n',
      'src/a.js': 'import { a } from "cssmulti/a";\nexport const value = a;\n',
      'src/b.js': 'import { b } from "cssmulti/b";\nexport const value = b;\n',
      'node_modules/lazycss/package.json': JSON.stringify({
        name: 'lazycss',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/lazycss/lazy.css': '.lazy-css { color: green; }\n',
      'node_modules/lazycss/lazy.js': 'import "./lazy.css";\nexport const lazyValue = "LAZY_CSS_VALUE";\n',
      'node_modules/lazycss/index.js': 'export const loadLazy = () => import("./lazy.js");\n',
      'src/lazy-a.js': 'import { loadLazy } from "lazycss";\nexport const load = loadLazy;\n',
      'src/lazy-b.js': 'import { loadLazy } from "lazycss";\nexport const load = loadLazy;\n',
    });
    const result = await buildPluginAssets({
      entries: {
        'css-a': path.join(dir, 'src', 'a.js'),
        'css-b': path.join(dir, 'src', 'b.js'),
        'lazy-a': path.join(dir, 'src', 'lazy-a.js'),
        'lazy-b': path.join(dir, 'src', 'lazy-b.js'),
      },
      outFile: path.join(dir, 'out.ts'),
    });
    const cssKeys = Object.keys(result.assets).filter((key) => key.endsWith('.css'));
    const commonCssKey = cssKeys.find(
      (key) =>
        key.startsWith('assets/shared/auto/') &&
        textOf(result.assets[key]!).includes('.common-css'),
    );
    const lazyCssKey = cssKeys.find(
      (key) =>
        key.startsWith('assets/shared/auto/') &&
        textOf(result.assets[key]!).includes('.lazy-css'),
    );
    assert.ok(commonCssKey, cssKeys.join(', '));
    assert.ok(lazyCssKey, cssKeys.join(', '));
    assert.notEqual(commonCssKey, lazyCssKey);
    for (const id of ['css-a', 'css-b']) {
      const client = result.clients[id]!;
      assert.ok(client.css !== undefined);
      const wrapper = textOf(result.assets[client.css!]!);
      assert.ok(
        wrapper.includes(`@import "../../shared/auto/${path.posix.basename(commonCssKey!)}";`),
        wrapper,
      );
      assert.equal(
        wrapper.includes(path.posix.basename(lazyCssKey!)),
        false,
      );
    }
    for (const id of ['lazy-a', 'lazy-b']) {
      const client = result.clients[id]!;
      assert.ok(client.css !== undefined);
      const wrapper = textOf(result.assets[client.css!]!);
      assert.ok(
        wrapper.includes(`@import "../../shared/auto/${path.posix.basename(lazyCssKey!)}";`),
        wrapper,
      );
    }
    for (const key of cssKeys) {
      assert.ok(
        key === commonCssKey ||
          key === lazyCssKey ||
          Object.values(result.clients).some((client) => client.css === key),
        `orphan CSS asset ${key}`,
      );
    }
    assert.deepEqual(unreferencedSharedAssetKeys(result.assets, result.clients), []);
    const handler = createAssetHandler(result.assets, '/admin');
    for (const key of cssKeys) {
      const res = handler('GET', `/${key}`);
      assert.ok(res, key);
      assert.equal(res.status, 200, key);
    }
  });
});

test('buildPluginAssets: CJS object-literal exports and long getter descriptors fall back privately with working runtime', async () => {
  await withTempProject(async (dir) => {
    const longPadding = 'x'.repeat(2200);
    await writeFixtureFiles(dir, {
      'node_modules/objlib/package.json': JSON.stringify({
        name: 'objlib',
        version: '1.0.0',
        main: 'index.js',
      }),
      'node_modules/objlib/index.js':
        'module.exports = { fixed: "OBJ_FIXED", other: "OBJ_OTHER" };\n',
      'node_modules/objgetter/package.json': JSON.stringify({
        name: 'objgetter',
        version: '1.0.0',
        main: 'index.js',
      }),
      'node_modules/objgetter/index.js':
        'module.exports = { get dynamic() { return "OBJ_GETTER_VALUE"; }, fixed: "OBJ_GETTER_FIXED" };\n',
      'node_modules/longgetter/package.json': JSON.stringify({
        name: 'longgetter',
        version: '1.0.0',
        main: 'index.js',
      }),
      'node_modules/longgetter/index.js':
        `Object.defineProperty(exports, "dynamic", { enumerable: true, configurable: true, padding: "${longPadding}", get: function () { return "LONG_GETTER_VALUE"; } });\nexports.fixed = "LONG_GETTER_FIXED";\n`,
      'node_modules/objns/package.json': JSON.stringify({
        name: 'objns',
        version: '1.0.0',
        main: 'index.js',
      }),
      'node_modules/objns/index.js':
        'module.exports = { one: "OBJNS_ONE", two: "OBJNS_TWO" };\n',
      'src/ns1.js':
        'import * as ns from "objns";\nexport const result = [ns.one, ns.two];\n',
      'src/ns2.js':
        'import * as ns from "objns";\nexport default [ns.one, ns.two];\n',
      'src/named-entry.js':
        'import { fixed, other } from "objlib";\nimport { dynamic as gd, fixed as gf } from "objgetter";\nimport { dynamic as ld, fixed as lf } from "longgetter";\nexport const result = [fixed, other, gd, gf, ld, lf];\n',
      'src/ns-entry.js':
        'import * as obj from "objlib";\nimport * as og from "objgetter";\nimport * as lg from "longgetter";\nexport const result = [obj.fixed, obj.other, og.dynamic, og.fixed, lg.dynamic, lg.fixed];\n',
    });
    const { result, warnings } = await captureWarnings(() =>
      buildPluginAssets({
        entries: {
          'named-entry': path.join(dir, 'src', 'named-entry.js'),
          'ns-entry': path.join(dir, 'src', 'ns-entry.js'),
          ns1: path.join(dir, 'src', 'ns1.js'),
          ns2: path.join(dir, 'src', 'ns2.js'),
        },
        outFile: path.join(dir, 'out.ts'),
      }),
    );
    assert.equal(
      Object.keys(result.assets).some((key) => key.startsWith('assets/shared/')),
      false,
    );
    assert.ok(
      warnings.some((warning) => warning.includes('objlib')),
      warnings.join('\n'),
    );
    assert.ok(
      warnings.some((warning) => warning.includes('objns')),
      warnings.join('\n'),
    );
    assert.ok(
      warnings.some((warning) => warning.includes('objgetter')),
      warnings.join('\n'),
    );
    assert.ok(
      warnings.some((warning) => warning.includes('longgetter')),
      warnings.join('\n'),
    );
    const expected = [
      'OBJ_FIXED',
      'OBJ_OTHER',
      'OBJ_GETTER_VALUE',
      'OBJ_GETTER_FIXED',
      'LONG_GETTER_VALUE',
      'LONG_GETTER_FIXED',
    ];
    for (const id of ['named-entry', 'ns-entry']) {
      const code = textOf(result.assets[result.clients[id]!.entry]!);
      assert.equal(code.includes('Calling `require`'), false, id);
      const mod = (await import(
        `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
      )) as { result: string[] };
      assert.deepEqual(mod.result, expected, id);
    }
    const ns1 = (await import(
      `data:text/javascript;base64,${Buffer.from(
        textOf(result.assets[result.clients.ns1!.entry]!),
      ).toString('base64')}`
    )) as { result: string[] };
    const ns2 = (await import(
      `data:text/javascript;base64,${Buffer.from(
        textOf(result.assets[result.clients.ns2!.entry]!),
      ).toString('base64')}`
    )) as { default: string[] };
    assert.deepEqual(ns1.result, ['OBJNS_ONE', 'OBJNS_TWO']);
    assert.deepEqual(ns2.default, ['OBJNS_ONE', 'OBJNS_TWO']);
  });
});

test('buildPluginAssets: shared facade build includes user vitePlugins and falls back privately on build failure', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'node_modules/transformlib/package.json': JSON.stringify({
        name: 'transformlib',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/transformlib/index.js':
        'export const token = "__CUSTOM_TRANSFORM__";\n',
      'src/a.js': 'import { token } from "transformlib";\nexport const a = token;\n',
      'src/b.js': 'import { token } from "transformlib";\nexport default token;\n',
    });
    const transformPlugin: Plugin = {
      name: 'fixture-transform',
      transform(code, id) {
        if (id.includes('transformlib')) {
          return code.replaceAll('__CUSTOM_TRANSFORM__', 'TRANSFORMED_BY_PLUGIN');
        }
        return null;
      },
    };
    const result = await buildPluginAssets({
      entries: {
        a: path.join(dir, 'src', 'a.js'),
        b: path.join(dir, 'src', 'b.js'),
      },
      outFile: path.join(dir, 'out.ts'),
      vitePlugins: [transformPlugin],
    });
    const sharedKey = Object.keys(result.assets).find((key) =>
      /^assets\/shared\/auto\/transformlib-1\.0\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    assert.ok(sharedKey, Object.keys(result.assets).join(', '));
    const sharedBody = textOf(result.assets[sharedKey!]!);
    assert.ok(sharedBody.includes('TRANSFORMED_BY_PLUGIN'));
    assert.equal(sharedBody.includes('__CUSTOM_TRANSFORM__'), false);
    assert.ok(
      textOf(result.assets[result.clients.a!.entry]!).includes(
        `../../shared/auto/${path.posix.basename(sharedKey!)}`,
      ),
    );

    const failingSharedPlugin: Plugin = {
      name: 'fail-shared-facade',
      transform(code, id) {
        if (id.includes('__ikan_shared_facade_')) {
          throw new Error('incompatible shared facade transform');
        }
        return null;
      },
    };
    const { result: fallbackResult, warnings } = await captureWarnings(() =>
      buildPluginAssets({
        entries: {
          a: path.join(dir, 'src', 'a.js'),
          b: path.join(dir, 'src', 'b.js'),
        },
        outFile: path.join(dir, 'out-fallback.ts'),
        vitePlugins: [failingSharedPlugin],
      }),
    );
    assert.ok(
      warnings.some(
        (warning) =>
          warning.includes('auto-shared facade build failed') &&
          warning.includes('transformlib'),
      ),
      warnings.join('\n'),
    );
    assert.equal(
      Object.keys(fallbackResult.assets).some((key) => key.startsWith('assets/shared/')),
      false,
    );
    const codeA = textOf(fallbackResult.assets[fallbackResult.clients.a!.entry]!);
    assert.ok(codeA.includes('__CUSTOM_TRANSFORM__'));
  });
});

test('buildPluginAssets: mixed Svelte panel strategies keep a Svelte-importing shared package private', async () => {
  await withTempProject(async (dir) => {
    await writeFakeSveltePackage(dir, '5.61.1');
    await writeFixtureFiles(dir, {
      'node_modules/svelte-wrapper/package.json': JSON.stringify({
        name: 'svelte-wrapper',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/svelte-wrapper/index.js':
        'import { SVELTE_MARKER } from "svelte";\nexport function wrapped() { return SVELTE_MARKER; }\nexport const WRAPPER_MARKER = "MIXED_WRAPPER_MARKER";\n',
      'node_modules/mismatch-lib/package.json': JSON.stringify({
        name: 'mismatch-lib',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/mismatch-lib/index.js':
        'import { V4_MARKER } from "svelte";\nexport const mismatchValue = V4_MARKER;\n',
      'node_modules/mismatch-lib/node_modules/svelte/package.json': JSON.stringify({
        name: 'svelte',
        version: '4.2.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/mismatch-lib/node_modules/svelte/index.js':
        'export const V4_MARKER = "MIXED_NESTED_V4_MARKER";\n',
      'src/a.js':
        'import { wrapped, WRAPPER_MARKER } from "svelte-wrapper";\nexport const result = [wrapped(), WRAPPER_MARKER];\n',
      'src/b.js':
        'import { wrapped } from "svelte-wrapper";\nimport { mismatchValue } from "mismatch-lib";\nexport const result = [wrapped(), mismatchValue];\n',
    });
    const { result, warnings } = await captureWarnings(() =>
      buildPluginAssets({
        entries: {
          'entry-a': path.join(dir, 'src', 'a.js'),
          'entry-b': path.join(dir, 'src', 'b.js'),
        },
        outFile: path.join(dir, 'out.ts'),
        panelRuntime: SVELTE_METADATA,
      }),
    );
    assert.ok(
      warnings.some(
        (warning) =>
          warning.includes('disagree on panel Svelte reuse') &&
          warning.includes('svelte-wrapper'),
      ),
      warnings.join('\n'),
    );
    assert.equal(
      Object.keys(result.assets).some((key) => key.startsWith('assets/shared/')),
      false,
    );
    const bodyA = textOf(result.assets[result.clients['entry-a']!.entry]!);
    const bodyB = textOf(result.assets[result.clients['entry-b']!.entry]!);
    assert.match(bodyA, /\bfrom\s*["']svelte["']/);
    assert.equal(bodyA.includes(SVELTE_FAKE_MARKER), false);
    assert.ok(bodyA.includes('MIXED_WRAPPER_MARKER'));
    assert.doesNotMatch(bodyB, /\bfrom\s*["']svelte/);
    assert.ok(bodyB.includes(SVELTE_FAKE_MARKER));
    assert.ok(bodyB.includes('MIXED_NESTED_V4_MARKER'));
    assert.equal(bodyB.split(SVELTE_FAKE_MARKER).length - 1, 1);
  });
});

test('buildPluginAssets: real Svelte compiler fixture shares only reachable assets and leaves no orphan shared chunks', async () => {
  await withTempProject(async (dir) => {
    const repoNodeModulesSvelte = fileURLToPath(
      new URL('../node_modules/svelte', import.meta.url),
    );
    await mkdir(path.join(dir, 'node_modules'), { recursive: true });
    await symlink(
      repoNodeModulesSvelte,
      path.join(dir, 'node_modules', 'svelte'),
      'dir',
    );
    await writeFixtureFiles(dir, {
      'node_modules/commonlib/package.json': JSON.stringify({
        name: 'commonlib',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/commonlib/index.js':
        'export const commonValue = "REAL_SVELTE_COMMON_MARKER";\n',
      'src/App.svelte':
        '<script>\n  let count = $state(0);\n</script>\n<button onclick={() => count += 1}>Count {count}</button>\n',
      'src/a.js':
        'import App from "./App.svelte";\nimport { commonValue } from "commonlib";\nexport const a = [App, commonValue];\n',
      'src/b.js':
        'import App from "./App.svelte";\nimport { commonValue } from "commonlib";\nexport default [App, commonValue];\n',
    });
    const result = await buildPluginAssets({
      entries: {
        a: path.join(dir, 'src', 'a.js'),
        b: path.join(dir, 'src', 'b.js'),
      },
      outFile: path.join(dir, 'out.ts'),
      vitePlugins: [svelte({ configFile: false })],
      panelRuntime: installedPanelRuntime,
    });
    const sharedKeys = Object.keys(result.assets).filter((key) =>
      key.startsWith('assets/shared/auto/'),
    );
    assert.ok(
      sharedKeys.some((key) =>
        /^assets\/shared\/auto\/commonlib-1\.0\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
      ),
      sharedKeys.join(', '),
    );
    assert.equal(
      sharedKeys.some((key) => /esm-env|clsx/.test(key)),
      false,
      sharedKeys.join(', '),
    );
    assert.deepEqual(unreferencedSharedAssetKeys(result.assets, result.clients), []);
    for (const id of ['a', 'b']) {
      const body = textOf(result.assets[result.clients[id]!.entry]!);
      assert.match(body, /["']svelte(?:\/[^"']*)?["']/, id);
    }
  });
});

test('buildPluginAssets: Svelte runtime is automatically externalized to panelRuntime when compatible; non-Svelte duplicates still auto-share', async () => {
  await withTempProject(async (dir) => {
    await writeFakeSveltePackage(dir, '5.61.1');
    await writeFixtureFiles(dir, {
      'node_modules/commonlib/package.json': JSON.stringify({
        name: 'commonlib',
        version: '1.0.1',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/commonlib/index.js': 'export const commonMarker = "COMMON_LIB_MARKER";\n',
      'src/svelte-entry.js':
        'import mount, { SVELTE_MARKER } from "svelte";\nimport { clientMarker } from "svelte/internal/client";\nimport { commonMarker } from "commonlib";\nexport const info = [typeof mount, SVELTE_MARKER, clientMarker, commonMarker];\n',
      'src/plain-entry.js':
        'import { commonMarker } from "commonlib";\nexport const plain = commonMarker;\n',
    });

    const result = await buildPluginAssets({
      entries: {
        'svelte-plug': path.join(dir, 'src', 'svelte-entry.js'),
        'plain-plug': path.join(dir, 'src', 'plain-entry.js'),
      },
      outFile: path.join(dir, 'out.ts'),
      panelRuntime: SVELTE_METADATA,
    });

    const allKeys = Object.keys(result.assets);
    assert.equal(
      allKeys.some((key) => key.startsWith('assets/shared/svelte/')),
      false,
      allKeys.join(', '),
    );
    const sharedKeys = allKeys.filter((key) => key.startsWith('assets/shared/'));
    assert.equal(sharedKeys.length, 1, sharedKeys.join(', '));
    assert.match(
      sharedKeys[0]!,
      /^assets\/shared\/auto\/commonlib-1\.0\.1-[A-Za-z0-9_-]{8}\.js$/,
    );
    const commonBody = textOf(result.assets[sharedKeys[0]!]!);
    assert.ok(commonBody.includes('COMMON_LIB_MARKER'));
    const commonBase = path.posix.basename(sharedKeys[0]!);

    const svelteBody = textOf(result.assets[result.clients['svelte-plug']!.entry]!);
    assert.match(svelteBody, /\bfrom\s*["']svelte["']/);
    assert.match(svelteBody, /\bfrom\s*["']svelte\/internal\/client["']/);
    assert.ok(svelteBody.includes(`../../shared/auto/${commonBase}`));
    assert.equal(svelteBody.includes(SVELTE_FAKE_MARKER), false);
    assert.equal(svelteBody.includes(SVELTE_CLIENT_MARKER), false);

    const allText = Object.values(result.assets)
      .map((asset) => (typeof asset.body === 'string' ? asset.body : ''))
      .join('\n');
    assert.equal(allText.includes(SVELTE_FAKE_MARKER), false);
    assert.equal(allText.includes(SVELTE_CLIENT_MARKER), false);

    const plainBody = textOf(result.assets[result.clients['plain-plug']!.entry]!);
    assert.ok(plainBody.includes(`../../shared/auto/${commonBase}`));
    assert.doesNotMatch(plainBody, /\bfrom\s*["']svelte/);
  });
});

test('buildPluginAssets: automatically loads installed panelRuntime when Svelte imports require it', async () => {
  await withTempProject(async (dir) => {
    const installedSvelteVersion = (
      JSON.parse(
        await readFile(new URL('../node_modules/svelte/package.json', import.meta.url), 'utf8'),
      ) as { version: string }
    ).version;
    await writeFakeSveltePackage(dir, installedSvelteVersion);
    await writeFixtureFiles(dir, {
      'src/svelte-entry.js':
        'import mount, { SVELTE_MARKER } from "svelte";\nimport { clientMarker } from "svelte/internal/client";\nexport const info = [typeof mount, SVELTE_MARKER, clientMarker];\n',
    });
    const result = await buildPluginAssets({
      entries: { 'svelte-plug': path.join(dir, 'src', 'svelte-entry.js') },
      outFile: path.join(dir, 'out.ts'),
    });
    const body = textOf(result.assets[result.clients['svelte-plug']!.entry]!);
    assert.match(body, /\bfrom\s*["']svelte["']/);
    assert.match(body, /\bfrom\s*["']svelte\/internal\/client["']/);
    assert.equal(body.includes(SVELTE_FAKE_MARKER), false);
    assert.equal(body.includes(SVELTE_CLIENT_MARKER), false);
    assert.equal(
      Object.keys(result.assets).some((key) => key.startsWith('assets/shared/')),
      false,
    );
  });
});

test('buildPluginAssets: incompatible Svelte panel runtime falls back to bundling and auto-shares Svelte across entries', async () => {
  await withTempProject(async (dir) => {
    await writeFakeSveltePackage(dir, '5.60.0');
    await writeFixtureFiles(dir, {
      'src/svelte-a.js':
        'import mount, { SVELTE_MARKER } from "svelte";\nimport { clientMarker } from "svelte/internal/client";\nexport const a = [typeof mount, SVELTE_MARKER, clientMarker];\n',
      'src/svelte-b.js':
        'import mount, { SVELTE_MARKER } from "svelte";\nimport { clientMarker } from "svelte/internal/client";\nexport default [typeof mount, SVELTE_MARKER, clientMarker];\n',
    });
    const { result, warnings } = await captureWarnings(() =>
      buildPluginAssets({
        entries: {
          'svelte-a': path.join(dir, 'src', 'svelte-a.js'),
          'svelte-b': path.join(dir, 'src', 'svelte-b.js'),
        },
        outFile: path.join(dir, 'out.ts'),
        panelRuntime: SVELTE_METADATA,
      }),
    );
    assert.ok(
      warnings.some((warning) => warning.includes('"svelte-a"')),
      warnings.join('\n'),
    );
    assert.ok(
      warnings.some((warning) => warning.includes('"svelte-b"')),
      warnings.join('\n'),
    );
    const sharedKeys = Object.keys(result.assets)
      .filter((key) => key.startsWith('assets/shared/'))
      .sort();
    const svelteKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/svelte-5\.60\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    const clientKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/svelte-internal-client-5\.60\.0-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    assert.ok(svelteKey, sharedKeys.join(', '));
    assert.ok(clientKey, sharedKeys.join(', '));
    const commonKey = sharedKeys.find((key) =>
      /^assets\/shared\/auto\/shared-svelte-[A-Za-z0-9_-]{8}\.js$/.test(key),
    );
    assert.ok(commonKey, sharedKeys.join(', '));
    const sharedText = sharedKeys
      .map((key) => textOf(result.assets[key]!))
      .join('\n');
    assert.ok(sharedText.includes(SVELTE_FAKE_MARKER));
    for (const id of ['svelte-a', 'svelte-b']) {
      const body = textOf(result.assets[result.clients[id]!.entry]!);
      assert.doesNotMatch(body, /\bfrom\s*["']svelte/);
      assert.equal(body.includes(SVELTE_FAKE_MARKER), false);
      assert.equal(body.includes(SVELTE_CLIENT_MARKER), false);
      assert.ok(body.includes(`../../shared/auto/${path.posix.basename(svelteKey!)}`));
      assert.ok(body.includes(`../../shared/auto/${path.posix.basename(clientKey!)}`));
    }
  });
});

test('buildPluginAssets: unmapped Svelte runtime specifier falls back to private bundling', async () => {
  await withTempProject(async (dir) => {
    await writeFakeSveltePackage(dir, '5.61.1');
    await writeFixtureFiles(dir, {
      'src/svelte-entry.js':
        'import { clientMarker } from "svelte/internal/client";\nexport const info = clientMarker;\n',
    });
    const partialMetadata: PanelRuntimeMetadata = {
      svelte: {
        version: '5.61.1',
        specifiers: {
          svelte: 'assets/shared/svelte/svelte-5.61.1-abc123.js',
        },
      },
    };
    const result = await buildPluginAssets({
      entries: { 'svelte-plug': path.join(dir, 'src', 'svelte-entry.js') },
      outFile: path.join(dir, 'out.ts'),
      panelRuntime: partialMetadata,
    });
    const body = textOf(result.assets[result.clients['svelte-plug']!.entry]!);
    assert.doesNotMatch(body, /\bfrom\s*["']svelte/);
    assert.ok(body.includes(SVELTE_CLIENT_MARKER) || body.includes(SVELTE_FAKE_MARKER));
    assert.equal(
      Object.keys(result.assets).some((key) => key.startsWith('assets/shared/')),
      false,
    );
  });
});

test('buildPluginAssets: removed shared and sharePanelSvelte options are rejected', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, { 'src/entry.js': 'export const value = 1;\n' });
    const entry = path.join(dir, 'src', 'entry.js');
    const outFile = path.join(dir, 'out.ts');
    for (const option of [
      { shared: { framework: ['react'] } },
      { shared: undefined },
      { sharePanelSvelte: true },
      { sharePanelSvelte: false },
      { sharePanelSvelte: undefined },
    ]) {
      await assert.rejects(
        () =>
          buildPluginAssets({
            entries: { plug: entry },
            outFile,
            ...option,
          } as never),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.constructor, Error);
          assert.match(
            err.message,
            /options\.(shared|sharePanelSvelte) is no longer supported.*auto-detected/i,
          );
          return true;
        },
        JSON.stringify(option),
      );
    }
    assert.equal(await fileExists(outFile), false);
  });
});

test('buildPluginAssets: panelRuntime metadata override validation', async () => {
  await withTempProject(async (dir) => {
    await writeFixtureFiles(dir, {
      'src/entry.js': 'export const value = 1;\n',
    });
    const entry = path.join(dir, 'src', 'entry.js');
    const outFile = path.join(dir, 'out.ts');

    for (const panelRuntime of [
      null,
      { svelte: null },
      { svelte: { version: '   ', specifiers: { svelte: 'assets/shared/svelte/svelte-abcdefgh.js' } } },
      { svelte: { version: '5.61.1', specifiers: [] } },
      { svelte: { version: '5.61.1', specifiers: {} } },
      { svelte: { version: '5.61.1', specifiers: { '': 'assets/shared/svelte/svelte-abcdefgh.js' } } },
      { svelte: { version: '5.61.1', specifiers: { svelte: '   ' } } },
      { svelte: { version: '5.61.1', specifiers: { react: 'assets/shared/svelte/react-abcdefgh.js' } } },
      { svelte: { version: '5.61.1', specifiers: { svelte: 'assets/shared/react/svelte-abcdefgh.js' } } },
      { svelte: { version: '5.61.1', specifiers: { svelte: 'assets/shared/svelte/bad file.js' } } },
      { svelte: { version: '5.61.1', specifiers: { svelte: 'assets/shared/svelte/../escape.js' } } },
      { svelte: { version: '5.61.1', specifiers: { svelte: '/assets/shared/svelte/svelte-abcdefgh.js' } } },
      { svelte: { version: '5.61.1', specifiers: { svelte: 'assets/shared/svelte/' } } },
    ]) {
      await assert.rejects(
        () =>
          buildPluginAssets({
            entries: { plug: entry },
            outFile,
            panelRuntime: panelRuntime as never,
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.constructor, Error);
          assert.match(err.message, /panelRuntime|specifiers|svelte\.version/);
          return true;
        },
        JSON.stringify(panelRuntime),
      );
    }
    assert.equal(await fileExists(outFile), false);

    // Valid override is accepted; a non-Svelte entry succeeds even without loading panelRuntime.
    await buildPluginAssets({
      entries: { plug: entry },
      outFile,
      panelRuntime: SVELTE_METADATA,
    });
    assert.equal(await fileExists(outFile), true);
  });
});
