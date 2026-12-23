// Shared Svelte runtime facade builder + panel build validation helpers.
//
// The panel and opted-in Svelte plugins share one Svelte runtime instance
// through generated facade chunks and a relative import map (§9.3.2).
import { build, parseAst } from 'vite';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const require = createRequire(import.meta.url);

export const BASE_PATH_SENTINEL = '__CMS_BASE_PATH_JSON__';
export const RUNTIME_PREFIX = 'assets/shared/svelte/';
export const JAVASCRIPT_CONTENT_TYPE = 'text/javascript; charset=utf-8';

// Build-time/server-only export subpaths from the svelte package that must not
// become browser runtime facades. `svelte/internal` intentionally throws in
// Svelte 5 and is not a supported runtime subpath.
const EXCLUDED_SVELTE_EXPORTS = new Set([
  './package.json',
  './compiler',
  './server',
  './internal/server',
  './internal',
  './elements',
  './action',
]);

const DEFAULT_HASH_LENGTH = 8;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function svelteSpecifierForExportKey(exportKey: string): string {
  if (exportKey === '.') return 'svelte';
  if (exportKey.startsWith('./')) return `svelte/${exportKey.slice(2)}`;
  throw new Error(`panel build: unsupported svelte export key ${JSON.stringify(exportKey)}`);
}

function exportHasRuntimeTarget(exportValue: unknown): boolean {
  if (typeof exportValue === 'string') return true;
  if (!isRecord(exportValue)) return false;
  for (const condition of ['browser', 'default', 'import', 'module']) {
    const target = exportValue[condition];
    if (typeof target === 'string' || isRecord(target)) return true;
  }
  return false;
}

export function listSvelteRuntimeSpecifiers(svelteExports: Record<string, unknown>): string[] {
  const specifiers: string[] = [];
  for (const exportKey of Object.keys(svelteExports)) {
    if (EXCLUDED_SVELTE_EXPORTS.has(exportKey)) continue;
    if (!exportHasRuntimeTarget(svelteExports[exportKey])) continue;
    specifiers.push(svelteSpecifierForExportKey(exportKey));
  }
  specifiers.sort((a, b) => {
    if (a === 'svelte') return -1;
    if (b === 'svelte') return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return specifiers;
}

function resolveSvelteExportFile(svelteDir: string, exportValue: unknown): string | null {
  let target: unknown = exportValue;
  while (isRecord(target)) {
    const next =
      target.browser ??
      target['svelte-custom-renderer'] ??
      target.default ??
      target.import ??
      target.module;
    target = next;
  }
  if (typeof target !== 'string') return null;
  return path.resolve(svelteDir, target);
}

function moduleHasDefaultExport(source: string, filePath: string): boolean {
  try {
    const ast = parseAst(source, {
      lang: filePath.endsWith('.ts') ? 'ts' : 'js',
    });
    const body = isRecord(ast) && Array.isArray(ast.body) ? ast.body : [];
    for (const node of body) {
      if (!isRecord(node)) continue;
      if (node.type === 'ExportDefaultDeclaration') return true;
      if (node.type === 'ExportNamedDeclaration' && Array.isArray(node.specifiers)) {
        for (const specifier of node.specifiers) {
          if (!isRecord(specifier)) continue;
          const exported = specifier.exported;
          if (isRecord(exported) && (exported.name === 'default' || exported.value === 'default')) {
            return true;
          }
        }
      }
    }
    return false;
  } catch {
    // Fall back to a conservative textual scan for unusual module syntax.
    return /(^|\n)\s*export\s+default\b/.test(source) || /\bexport\s*\{[^}]*\bas\s+default\b/s.test(source);
  }
}

function facadeEntrySource(specifier: string, hasDefault: boolean): string {
  const lines = [`export * from ${JSON.stringify(specifier)};`];
  if (hasDefault) {
    lines.push(`export { default } from ${JSON.stringify(specifier)};`);
  }
  return `${lines.join('\n')}\n`;
}

function entryNameForSpecifier(specifier: string): string {
  const withoutPrefix = specifier === 'svelte' ? 'svelte' : specifier.slice('svelte/'.length);
  return withoutPrefix.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'svelte';
}

type OutputItem = {
  fileName: string;
  code: string | null;
  source: unknown;
  type: string;
  name?: string;
  isEntry: boolean;
};

function contentOfOutput(output: any): OutputItem[] {
  const items: OutputItem[] = [];
  const results = Array.isArray(output) ? output : [output];
  for (const result of results) {
    if (!result || !Array.isArray(result.output)) continue;
    for (const item of result.output) {
      if (!item || typeof item.fileName !== 'string') continue;
      if (item.type === 'chunk') {
        items.push({
          fileName: item.fileName,
          code: typeof item.code === 'string' ? item.code : null,
          source: null,
          type: 'chunk',
          name: item.name,
          isEntry: item.isEntry === true,
        });
      } else if (item.type === 'asset') {
        items.push({ fileName: item.fileName, code: null, source: item.source, type: 'asset', isEntry: false });
      }
    }
  }
  return items;
}

function sourceToText(source: unknown): string {
  if (typeof source === 'string') return source;
  if (source instanceof Uint8Array) return new TextDecoder('utf-8').decode(source);
  if (source instanceof ArrayBuffer) return new TextDecoder('utf-8').decode(new Uint8Array(source));
  return String(source ?? '');
}

export async function buildPanelSvelteRuntime(options: { repoRoot?: string } = {}): Promise<{
  runtime: any;
  assets: Record<string, { body: string; contentType: string }>;
}> {
  const repoRoot = options.repoRoot ?? process.cwd();
  let sveltePkgPath: string;
  try {
    sveltePkgPath = require.resolve('svelte/package.json');
  } catch (err) {
    throw new Error(`panel build: could not resolve installed svelte package: ${errorMessage(err)}`);
  }
  const svelteDir = path.dirname(sveltePkgPath);
  const sveltePkg = JSON.parse(await readFile(sveltePkgPath, 'utf8')) as {
    version?: unknown;
    exports?: unknown;
  };
  if (typeof sveltePkg.version !== 'string' || sveltePkg.version.trim() === '') {
    throw new Error('panel build: installed svelte package has no version');
  }
  if (!isRecord(sveltePkg.exports)) {
    throw new Error('panel build: installed svelte package has no exports map');
  }
  const svelteExports = sveltePkg.exports as Record<string, unknown>;
  const specifiers = listSvelteRuntimeSpecifiers(svelteExports);
  if (specifiers.length === 0) {
    throw new Error('panel build: no Svelte runtime specifiers found in installed svelte package');
  }

  const tempDir = await mkdtemp(path.join(repoRoot, '.panel-runtime-tmp-'));
  try {
    const input: Record<string, string> = {};
    const inputNameToSpecifier = new Map<string, string>();
    for (const specifier of specifiers) {
      const exportKey = specifier === 'svelte' ? '.' : `./${specifier.slice('svelte/'.length)}`;
      const exportValue = svelteExports[exportKey];
      const exportFile = resolveSvelteExportFile(svelteDir, exportValue);
      let hasDefault = false;
      if (exportFile !== null) {
        try {
          const source = await readFile(exportFile, 'utf8');
          hasDefault = moduleHasDefaultExport(source, exportFile);
        } catch {
          hasDefault = false;
        }
      }
      const name = entryNameForSpecifier(specifier);
      if (input[name] !== undefined) {
        throw new Error(`panel build: duplicate runtime entry name ${JSON.stringify(name)}`);
      }
      const entryPath = path.join(tempDir, `${name}.js`);
      await writeFile(entryPath, facadeEntrySource(specifier, hasDefault), 'utf8');
      input[name] = entryPath;
      inputNameToSpecifier.set(name, specifier);
    }

    let result: unknown;
    try {
      result = await build({
        configFile: false,
        root: repoRoot,
        base: './',
        mode: 'production',
        logLevel: 'silent',
        publicDir: false,
        build: {
          write: false,
          target: 'es2022',
          minify: true,
          cssCodeSplit: false,
          emptyOutDir: false,
          rollupOptions: {
            input,
            preserveEntrySignatures: 'exports-only',
            output: {
              format: 'es',
              entryFileNames: `${RUNTIME_PREFIX}[name]-[hash].js`,
              chunkFileNames: `${RUNTIME_PREFIX}shared-[name]-[hash].js`,
              assetFileNames: `${RUNTIME_PREFIX}[name]-[hash][extname]`,
            },
          },
        },
      });
    } catch (err) {
      throw new Error(`panel build: Vite Svelte runtime build failed: ${errorMessage(err)}`);
    }

    const outputItems = contentOfOutput(result);
    const assets: Record<string, { body: string; contentType: string }> = {};
    const entryNameToKey = new Map<string, string>();

    for (const item of outputItems) {
      const key = item.fileName;
      if (!key.startsWith(RUNTIME_PREFIX)) {
        throw new Error(`panel build: runtime output ${JSON.stringify(key)} is outside ${RUNTIME_PREFIX}`);
      }
      if (!key.endsWith('.js')) {
        throw new Error(`panel build: runtime output ${JSON.stringify(key)} is not a JS file`);
      }
      if (assets[key] !== undefined) {
        throw new Error(`panel build: duplicate runtime asset key ${JSON.stringify(key)}`);
      }
      let body: string;
      if (item.type === 'chunk') {
        if (item.code === null) {
          throw new Error(`panel build: runtime chunk ${JSON.stringify(key)} has no code`);
        }
        body = item.code;
      } else {
        body = sourceToText(item.source);
      }
      if (body.trim() === '') {
        throw new Error(`panel build: runtime asset ${JSON.stringify(key)} is empty`);
      }
      assets[key] = { body, contentType: JAVASCRIPT_CONTENT_TYPE };
      if (item.type === 'chunk' && item.isEntry && typeof item.name === 'string' && inputNameToSpecifier.has(item.name)) {
        if (entryNameToKey.has(item.name)) {
          throw new Error(`panel build: multiple runtime entry chunks emitted for ${JSON.stringify(item.name)}`);
        }
        entryNameToKey.set(item.name, key);
      }
    }

    const specifierMap: Record<string, string> = {};
    for (const specifier of specifiers) {
      const name = entryNameForSpecifier(specifier);
      const key = entryNameToKey.get(name);
      if (key === undefined) {
        throw new Error(`panel build: missing runtime facade chunk for ${specifier}`);
      }
      specifierMap[specifier] = key;
    }
    for (const key of Object.values(specifierMap)) {
      if (assets[key] === undefined) {
        throw new Error(`panel build: runtime specifier asset ${JSON.stringify(key)} missing from panel assets`);
      }
    }

    return {
      runtime: {
        svelte: {
          version: sveltePkg.version,
          specifiers: specifierMap,
        },
      },
      assets,
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export function createImportMap(runtime: {
  svelte: { specifiers: Record<string, string> };
}): { imports: Record<string, string> } {
  const imports: Record<string, string> = {};
  const specifiers = runtime.svelte.specifiers;
  for (const specifier of Object.keys(specifiers).sort((a, b) => {
    if (a === 'svelte') return -1;
    if (b === 'svelte') return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  })) {
    const assetKey = specifiers[specifier];
    if (typeof assetKey !== 'string' || assetKey.trim() === '') {
      throw new Error(`panel build: panelRuntime.svelte.specifiers[${JSON.stringify(specifier)}] is empty`);
    }
    if (assetKey.startsWith('/') || assetKey.includes('..') || assetKey.includes('\\')) {
      throw new Error(`panel build: invalid runtime asset key ${JSON.stringify(assetKey)}`);
    }
    imports[specifier] = `./${assetKey}`;
  }
  return { imports };
}

export function renderImportMapScript(runtime: {
  svelte: { specifiers: Record<string, string> };
}): string {
  const json = JSON.stringify(createImportMap(runtime)).replace(/</g, '\\u003c');
  return `<script type="importmap">${json}</script>`;
}

export function injectImportMap(
  html: string,
  runtime: { svelte: { specifiers: Record<string, string> } },
): string {
  if (/<script\b[^>]*\btype\s*=\s*["']importmap["'][^>]*>/i.test(html)) {
    throw new Error('panel build: index.html already contains an import map');
  }
  const match = /<script\b[^>]*\btype\s*=\s*["']module["'][^>]*>/i.exec(html);
  if (!match || match.index === undefined) {
    throw new Error('panel build: index.html has no module script to anchor the import map');
  }
  const script = renderImportMapScript(runtime);
  return `${html.slice(0, match.index)}${script}\n    ${html.slice(match.index)}`;
}

export function collectModuleSpecifiers(code: string, filename = 'asset.js'): Set<string> {
  const ast = parseAst(code, { lang: 'js' });
  const specifiers = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isRecord(value)) return;
    if (
      value.type === 'ImportDeclaration' ||
      value.type === 'ExportAllDeclaration' ||
      value.type === 'ExportNamedDeclaration'
    ) {
      const source = value.source;
      if (isRecord(source) && typeof source.value === 'string') {
        specifiers.add(source.value);
      }
    } else if (value.type === 'ImportExpression') {
      const source = value.source;
      if (isRecord(source) && source.type === 'Literal' && typeof source.value === 'string') {
        specifiers.add(source.value);
      } else if (
        isRecord(source) &&
        source.type === 'TemplateLiteral' &&
        Array.isArray(source.expressions) &&
        source.expressions.length === 0 &&
        Array.isArray(source.quasis) &&
        source.quasis.length === 1 &&
        isRecord(source.quasis[0]) &&
        isRecord(source.quasis[0].value) &&
        typeof source.quasis[0].value.cooked === 'string'
      ) {
        specifiers.add(source.quasis[0].value.cooked);
      }
    }
    for (const key of Object.keys(value)) {
      if (key === 'source') continue;
      const child = value[key];
      if (typeof child === 'object' && child !== null) visit(child);
    }
  };
  try {
    visit(ast);
  } catch (err) {
    throw new Error(`panel build: could not parse ${filename}: ${errorMessage(err)}`);
  }
  return specifiers;
}

export function isBareSpecifier(specifier: string): boolean {
  if (specifier === '') return false;
  if (specifier.startsWith('.') || specifier.startsWith('/')) return false;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier)) return false;
  return true;
}

export function validateBuiltIndexHtml(
  html: string,
  runtime: { svelte: { version: string; specifiers: Record<string, string> } },
  hasAsset: (key: string) => boolean,
): { importMap: { imports: Record<string, string> } } {
  const sentinelCount = (html.match(new RegExp(BASE_PATH_SENTINEL, 'g')) ?? []).length;
  if (sentinelCount !== 1) {
    throw new Error(`panel build: built index.html must contain ${BASE_PATH_SENTINEL} exactly once (found ${sentinelCount})`);
  }
  const bootstrapToken = `window.__CMS_BASE__ = ${BASE_PATH_SENTINEL}`;
  const bootstrapIndex = html.indexOf(bootstrapToken);
  if (bootstrapIndex === -1) {
    throw new Error('panel build: built index.html is missing the base-path bootstrap script');
  }
  if (!html.includes("document.createElement('base')")) {
    throw new Error('panel build: built index.html base-path bootstrap does not inject a <base> element');
  }
  if (/<base\b/i.test(html)) {
    throw new Error('panel build: built index.html must not contain a static <base> tag');
  }
  if (/["'(]\/assets\//.test(html)) {
    throw new Error('panel build: built index.html must not contain root-absolute /assets/ references');
  }
  if (!html.includes('./assets/')) {
    throw new Error('panel build: built index.html does not reference ./assets/ relatively');
  }

  const importMapMatches = [...html.matchAll(/<script\b[^>]*\btype\s*=\s*["']importmap["'][^>]*>([\s\S]*?)<\/script>/gi)];
  if (importMapMatches.length !== 1) {
    throw new Error(`panel build: built index.html must contain exactly one import map (found ${importMapMatches.length})`);
  }
  const importMapMatch = importMapMatches[0]!;
  const importMapIndex = importMapMatch.index ?? -1;
  if (importMapIndex < bootstrapIndex) {
    throw new Error('panel build: import map must appear after the base-path bootstrap script');
  }
  let importMap: unknown;
  try {
    importMap = JSON.parse(importMapMatch[1] ?? '');
  } catch (err) {
    throw new Error(`panel build: built index.html import map is not valid JSON: ${errorMessage(err)}`);
  }
  if (!isRecord(importMap) || !isRecord(importMap.imports)) {
    throw new Error('panel build: built index.html import map must contain an imports object');
  }
  const imports = importMap.imports as Record<string, unknown>;
  const expected = createImportMap(runtime).imports;
  const actualKeys = Object.keys(imports).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (actualKeys.length !== expectedKeys.length || actualKeys.some((key, i) => key !== expectedKeys[i])) {
    throw new Error('panel build: import map specifiers do not match panelRuntime.svelte.specifiers');
  }
  for (const specifier of expectedKeys) {
    const value = imports[specifier];
    if (value !== expected[specifier]) {
      throw new Error(
        `panel build: import map for ${JSON.stringify(specifier)} must be ${JSON.stringify(expected[specifier])} (found ${JSON.stringify(value)})`,
      );
    }
    const assetKey = runtime.svelte.specifiers[specifier]!;
    if (!hasAsset(assetKey)) {
      throw new Error(`panel build: panelRuntime specifier ${JSON.stringify(specifier)} references missing asset ${JSON.stringify(assetKey)}`);
    }
  }

  const moduleScriptMatches = [...html.matchAll(/<script\b[^>]*\btype\s*=\s*["']module["'][^>]*>/gi)];
  if (moduleScriptMatches.length === 0) {
    throw new Error('panel build: built index.html has no module scripts');
  }
  for (const match of moduleScriptMatches) {
    const index = match.index ?? -1;
    if (index < importMapIndex) {
      throw new Error('panel build: import map must precede all module scripts');
    }
  }

  return { importMap: { imports: imports as Record<string, string> } };
}

export function validatePanelBuild(args: {
  assets: Record<string, { body: string | Uint8Array; contentType: string }>;
  runtime: { svelte: { version: string; specifiers: Record<string, string> } };
}): void {
  const { assets, runtime } = args;
  const specifiers = runtime.svelte.specifiers;
  if (typeof runtime.svelte.version !== 'string' || runtime.svelte.version.trim() === '') {
    throw new Error('panel build: panelRuntime.svelte.version is empty');
  }
  const specifierKeys = Object.keys(specifiers);
  if (specifierKeys.length === 0) {
    throw new Error('panel build: panelRuntime.svelte.specifiers is empty');
  }
  const seenKeys = new Map<string, string>();
  for (const specifier of specifierKeys) {
    const key = specifiers[specifier]!;
    if (typeof key !== 'string' || key.trim() === '') {
      throw new Error(`panel build: panelRuntime specifier ${JSON.stringify(specifier)} has no asset key`);
    }
    if (seenKeys.has(key)) {
      const previous = seenKeys.get(key)!;
      throw new Error(`panel build: specifiers ${JSON.stringify(previous)} and ${JSON.stringify(specifier)} share asset key ${JSON.stringify(key)}`);
    }
    seenKeys.set(key, specifier);
    if (!key.startsWith(RUNTIME_PREFIX)) {
      throw new Error(`panel build: runtime asset ${JSON.stringify(key)} is outside ${RUNTIME_PREFIX}`);
    }
    if (!/^[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.js$/.test(path.posix.basename(key))) {
      throw new Error(`panel build: runtime asset ${JSON.stringify(key)} is not a hashed JS file`);
    }
    const asset = assets[key];
    if (asset === undefined) {
      throw new Error(`panel build: panelRuntime specifier ${JSON.stringify(specifier)} references missing asset ${JSON.stringify(key)}`);
    }
    if (asset.contentType !== JAVASCRIPT_CONTENT_TYPE) {
      throw new Error(`panel build: runtime asset ${JSON.stringify(key)} has unexpected content type ${JSON.stringify(asset.contentType)}`);
    }
    if (typeof asset.body !== 'string' || asset.body.trim() === '') {
      throw new Error(`panel build: runtime asset ${JSON.stringify(key)} must be non-empty text`);
    }
  }

  let panelBareSpecifierCount = 0;
  for (const [key, asset] of Object.entries(assets)) {
    if (!key.endsWith('.js')) continue;
    if (typeof asset.body !== 'string') {
      throw new Error(`panel build: JS asset ${JSON.stringify(key)} must be text`);
    }
    if (asset.contentType !== JAVASCRIPT_CONTENT_TYPE) {
      throw new Error(`panel build: JS asset ${JSON.stringify(key)} has unexpected content type ${JSON.stringify(asset.contentType)}`);
    }
    let specifiersInAsset: Set<string>;
    try {
      specifiersInAsset = collectModuleSpecifiers(asset.body, key);
    } catch (err) {
      throw new Error(`panel build: could not parse JS asset ${JSON.stringify(key)}: ${errorMessage(err)}`);
    }
    const isRuntimeAsset = key.startsWith(RUNTIME_PREFIX);
    for (const specifier of specifiersInAsset) {
      if (specifier.startsWith('/')) {
        throw new Error(`panel build: JS asset ${JSON.stringify(key)} retains root-absolute import ${JSON.stringify(specifier)}`);
      }
      if (!isBareSpecifier(specifier)) continue;
      if (isRuntimeAsset) {
        throw new Error(
          `panel build: shared Svelte runtime chunk ${JSON.stringify(key)} must only use relative imports (found ${JSON.stringify(specifier)})`,
        );
      }
      if (!Object.prototype.hasOwnProperty.call(specifiers, specifier)) {
        throw new Error(
          `panel build: panel asset ${JSON.stringify(key)} retains unmapped bare import ${JSON.stringify(specifier)}`,
        );
      }
      panelBareSpecifierCount += 1;
    }
  }
  if (panelBareSpecifierCount === 0) {
    throw new Error('panel build: panel bundle has no externalized Svelte runtime imports');
  }
}

// Re-exported for tests/scripts that want to assert hashed runtime filenames.
export function isHashedRuntimeKey(key: string): boolean {
  if (!key.startsWith(RUNTIME_PREFIX) || !key.endsWith('.js')) return false;
  const base = key.slice(RUNTIME_PREFIX.length);
  if (base.includes('/')) return false;
  return new RegExp(`^[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{${DEFAULT_HASH_LENGTH}}\\.js$`).test(base);
}
