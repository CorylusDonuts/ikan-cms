// Build the Svelte panel with Vite and emit the embedded-asset manifest as
// `src/panel/assets.generated.ts` (committed, consumed by src/assets.ts).
//
// Shared Svelte runtime facade chunks are built once under
// `assets/shared/svelte/`; the panel app externalizes Svelte runtime imports
// and resolves them through the generated import map in built index.html.
//
// Run with: npm run panel:build
import { build } from 'vite';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildPanelSvelteRuntime,
  injectImportMap,
  validateBuiltIndexHtml,
  validatePanelBuild,
} from './build-panel-runtime.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const panelDir = path.join(repoRoot, 'src', 'panel');
const configFile = path.join(panelDir, 'vite.config.ts');
const distDir = path.join(panelDir, 'dist');
const outFile = path.join(panelDir, 'assets.generated.ts');

async function collectFiles(dir, prefix = '') {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const files = [];
  for (const entry of entries) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(path.join(dir, entry.name), rel)));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files;
}

function contentTypeFor(filePath, bytes) {
  const ext = path.extname(filePath).toLowerCase();
  let text = null;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    text = null;
  }

  switch (ext) {
    case '.html':
      return { contentType: 'text/html; charset=utf-8', text };
    case '.js':
    case '.mjs':
      return { contentType: 'text/javascript; charset=utf-8', text };
    case '.css':
      return { contentType: 'text/css; charset=utf-8', text };
    case '.svg':
      return { contentType: 'image/svg+xml', text };
    case '.json':
    case '.map':
      return { contentType: 'application/json', text };
    default:
      return {
        contentType: text !== null ? 'text/plain; charset=utf-8' : 'application/octet-stream',
        text,
      };
  }
}

function orderKeys(keys) {
  return keys.sort((a, b) => {
    if (a === 'index.html') return -1;
    if (b === 'index.html') return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

async function main() {
  // Build the shared Svelte runtime facades first so the import map can point
  // at their hashed asset keys.
  const { runtime, assets: runtimeAssets } = await buildPanelSvelteRuntime({ repoRoot });

  await build({ configFile, logLevel: 'info' });

  const distIndexPath = path.join(distDir, 'index.html');
  const rawIndexHtml = await readFile(distIndexPath, 'utf8');
  const indexHtmlWithImportMap = injectImportMap(rawIndexHtml, runtime);
  await writeFile(distIndexPath, indexHtmlWithImportMap, 'utf8');

  const distKeys = orderKeys(await collectFiles(distDir));
  if (distKeys.length === 0) {
    throw new Error('panel build produced no files in src/panel/dist');
  }

  const entriesByKey = new Map();
  for (const [key, asset] of Object.entries(runtimeAssets)) {
    if (entriesByKey.has(key)) {
      throw new Error(`panel build: duplicate asset key ${JSON.stringify(key)}`);
    }
    entriesByKey.set(key, {
      key,
      bytes: new TextEncoder().encode(asset.body),
      text: asset.body,
      contentType: asset.contentType,
    });
  }

  let totalBytes = 0;
  for (const key of distKeys) {
    if (entriesByKey.has(key)) {
      throw new Error(`panel build: dist asset ${JSON.stringify(key)} collides with a shared runtime asset`);
    }
    const bytes = new Uint8Array(await readFile(path.join(distDir, key)));
    const { contentType, text } = contentTypeFor(key, bytes);
    entriesByKey.set(key, { key, bytes, text, contentType });
  }

  const keys = orderKeys([...entriesByKey.keys()]);
  const entries = keys.map((key) => entriesByKey.get(key));
  for (const entry of entries) totalBytes += entry.bytes.byteLength;

  const index = entries.find((entry) => entry.key === 'index.html');
  if (index === undefined) {
    throw new Error('panel build: dist/index.html is missing');
  }
  if (typeof index.text !== 'string') {
    throw new Error('panel build: dist/index.html is not text');
  }
  validateBuiltIndexHtml(index.text, runtime, (key) => entriesByKey.has(key));

  const hasJs = entries.some((entry) => /^assets\/.*\.js$/.test(entry.key));
  if (!hasJs) {
    throw new Error('panel build: no JS bundle emitted under assets/');
  }

  const assetBodies = {};
  for (const entry of entries) {
    assetBodies[entry.key] = {
      body: entry.text !== null ? entry.text : entry.bytes,
      contentType: entry.contentType,
    };
  }
  validatePanelBuild({ assets: assetBodies, runtime });

  const lines = [];
  lines.push('// AUTO-GENERATED by scripts/build-panel.ts. Do not edit by hand.');
  lines.push("import type { AssetManifest, PanelRuntimeMetadata } from '../types.ts';");
  lines.push('');
  lines.push('export const panelAssets: AssetManifest = {');
  for (const entry of entries) {
    const bodyLiteral =
      entry.text !== null ? JSON.stringify(entry.text) : `Uint8Array.from([${Array.from(entry.bytes).join(', ')}])`;
    lines.push(`  ${JSON.stringify(entry.key)}: {`);
    lines.push(`    body: ${bodyLiteral},`);
    lines.push(`    contentType: ${JSON.stringify(entry.contentType)},`);
    lines.push('  },');
  }
  lines.push('};');
  lines.push('');
  lines.push('export const panelRuntime: PanelRuntimeMetadata = {');
  lines.push('  svelte: {');
  lines.push(`    version: ${JSON.stringify(runtime.svelte.version)},`);
  lines.push('    specifiers: {');
  for (const [specifier, key] of Object.entries(runtime.svelte.specifiers)) {
    lines.push(`      ${JSON.stringify(specifier)}: ${JSON.stringify(key)},`);
  }
  lines.push('    },');
  lines.push('  },');
  lines.push('};');
  lines.push('');

  await writeFile(outFile, lines.join('\n'), 'utf8');

  console.log(`panel:build wrote ${path.relative(repoRoot, outFile)}`);
  for (const entry of entries) {
    console.log(`  ${entry.key}  ${entry.contentType}  ${entry.bytes.byteLength} bytes`);
  }
  console.log(`panel:build: ${entries.length} file(s), ${totalBytes} bytes total`);
  console.log(
    `panel:build: svelte ${runtime.svelte.version} runtime shared via ${Object.keys(runtime.svelte.specifiers).length} specifier(s)`,
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
