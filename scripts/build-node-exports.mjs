// Emit plain-JS copies of the package entry points that Node host scripts
// import (build helper, panel client helper, generated panel assets).
// TypeScript source files remain the type source; package exports point
// "types" at the .ts files and "default" at these .js files.
import { execFileSync } from 'node:child_process';
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = path.join(root, '.node-exports-tmp');
const tsc = path.join(root, 'node_modules', '.bin', 'tsc');

await rm(tmp, { recursive: true, force: true });
await mkdir(tmp, { recursive: true });
try {
  execFileSync(
    tsc,
    [
      '--ignoreConfig',
      'src/plugin-client.ts',
      'src/build/plugin-assets.ts',
      '--outDir',
      tmp,
      '--rootDir',
      'src',
      '--target',
      'ES2022',
      '--module',
      'ESNext',
      '--moduleResolution',
      'Bundler',
      '--skipLibCheck',
      '--verbatimModuleSyntax',
      '--erasableSyntaxOnly',
      '--rewriteRelativeImportExtensions'
    ],
    { cwd: root, stdio: 'inherit' }
  );

  const files = [
    ['plugin-client.js', 'src/plugin-client.js'],
    ['build/plugin-assets.js', 'src/build/plugin-assets.js']
  ];
  for (const [from, to] of files) {
    const code = await readFile(path.join(tmp, from), 'utf8');
    await writeFile(path.join(root, to), code, 'utf8');
  }
} finally {
  await rm(tmp, { recursive: true, force: true });
}

// Plain JS generated panel assets use the same contents without the type-only
// import. This mirrors src/panel/assets.generated.ts emitted by panel:build.
const generatedTs = path.join(root, 'src', 'panel', 'assets.generated.ts');
const generatedJs = path.join(root, 'src', 'panel', 'assets.generated.js');
const tsSource = await readFile(generatedTs, 'utf8');
const jsSource = tsSource
  .split('\n')
  .filter((line) => !line.startsWith('import type '))
  .map((line) =>
    line
      .replace(/^export const panelAssets: AssetManifest =/, 'export const panelAssets =')
      .replace(/^export const panelRuntime: PanelRuntimeMetadata =/, 'export const panelRuntime =')
  )
  .join('\n');
await writeFile(generatedJs, jsSource, 'utf8');

// Node import of the assets entry must resolve to the generated JS module.
await writeFile(
  path.join(root, 'src', 'assets.js'),
  "export { panelAssets, panelRuntime } from './panel/assets.generated.js';\n",
  'utf8'
);
