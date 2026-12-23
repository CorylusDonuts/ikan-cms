// Independent contract-compliance pass for the frozen v2 plugin contract.
// Focused on contract edge cases/gaps (not a duplicate of the wave test files).
// See PLUGIN_SYSTEM.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Plugin as VitePlugin } from 'vite';

import { createCms, HttpError } from '../src/index.ts';
import {
  HTTP_METHODS,
  comparePatternSpecificity,
  compileRoutePath,
  compileRouteSegments,
  matchCompiledRoutes,
} from '../src/routing.ts';
import type { RouteTableEntry } from '../src/routing.ts';
import {
  satisfiesPermissionExpr,
  validatePermissionExpr,
} from '../src/plugins/permissions.ts';
import { createPluginRegistry } from '../src/plugins/registry.ts';
import { createPluginRequestContext } from '../src/plugins/request-scope.ts';
import { ApiError } from '../src/panel/lib/api.ts';
import { createPanelHost } from '../src/panel/lib/plugin-host.ts';
import type { HostRequestFn } from '../src/panel/lib/plugin-host.ts';
import {
  createCssLinkManager,
  createPluginController,
  createPluginModuleLoader,
  createPluginsStoreController,
  makeRouteProps,
  matchPluginRoutes,
  sameRouteProps,
  validatePluginModule,
} from '../src/panel/lib/plugin-runtime.ts';
import type {
  CompiledPanelRoute,
  CssLinkLike,
  PluginActivationState,
  PluginHostHandle,
  ValidatedPluginModule,
} from '../src/panel/lib/plugin-runtime.ts';
import { buildPluginAssets } from '../src/build/plugin-assets.ts';
import { createAssetHandler } from '../src/http/assets.ts';
import { fullPermissions, makeTestConfig } from './helpers/index.ts';
import type {
  AssetManifest,
  Caller,
  Hook,
  PanelClientPluginDefinition,
  PanelHost,
  PanelPluginManifest,
  PanelRouteProps,
  PanelRouteView,
  PanelRouteViewFactory,
  PermissionExpr,
  PluginApiHandler,
  PluginDefinition,
  PluginPanelMeta,
  RolePermissions,
  Row,
  SelectQuery,
  SessionInfo,
  TableSchema,
  TableSpec,
  Theme,
} from '../src/types.ts';
import type { RowsService } from '../src/core/rows-service.ts';
import type { FileService } from '../src/files/service.ts';
import type { SchemaService } from '../src/core/schema/service.ts';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const BASE = 'http://localhost';
const ENV = { tag: 'contract' };
const SECRET = 'contract-secret-0123456789abcdef';

function perms(
  tables: RolePermissions['tables'] = {},
  folders: RolePermissions['folders'] = {},
): RolePermissions {
  return { tables, folders };
}

function panelCaller(overrides: Partial<Caller> = {}): Caller {
  return {
    username: 'alice',
    role: 'editor',
    system: false,
    panel: true,
    permissions: fullPermissions(),
    ...overrides,
  };
}

function sessionInfo(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    username: 'alice',
    role: 'editor',
    panel: true,
    permissions: perms(),
    ...overrides,
  };
}

function assetsFor(
  id: string,
  opts: {
    css?: boolean;
    entryKey?: string;
    cssKey?: string;
    entryContentType?: string;
    cssContentType?: string;
  } = {},
): AssetManifest {
  const entryKey = opts.entryKey ?? `assets/plugins/${id}/index-abc.js`;
  const cssKey = opts.cssKey ?? `assets/plugins/${id}/index-def.css`;
  const out: AssetManifest = {
    [entryKey]: {
      body: 'export default {}',
      contentType: opts.entryContentType ?? 'text/javascript; charset=utf-8',
    },
  };
  if (opts.css !== false) {
    out[cssKey] = {
      body: '.plugin{}',
      contentType: opts.cssContentType ?? 'text/css; charset=utf-8',
    };
  }
  return out;
}

function panelDef(
  id: string,
  panel: PluginPanelMeta = { label: id },
  opts: { requires?: PermissionExpr; setup?: PluginDefinition['setup'] } = {},
): PluginDefinition {
  const def: PluginDefinition = {
    id,
    panel,
    client: {
      entry: `assets/plugins/${id}/index-abc.js`,
      css: `assets/plugins/${id}/index-def.css`,
    },
    setup: opts.setup ?? (() => {}),
  };
  if (opts.requires !== undefined) def.requires = opts.requires;
  return def;
}

function mergeAssets(...parts: AssetManifest[]): AssetManifest {
  return Object.assign({}, ...parts);
}

async function cmsFetch(
  cms: { fetch: (req: Request, env: unknown, opts?: { caller?: Caller }) => Promise<Response | null> },
  method: string,
  pathname: string,
  opts: { caller?: Caller; body?: unknown } = {},
): Promise<Response> {
  const headers = new Headers();
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(opts.body);
  }
  const request = new Request(`${BASE}${pathname}`, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
  const res = await cms.fetch(
    request,
    ENV,
    opts.caller !== undefined ? { caller: opts.caller } : undefined,
  );
  if (res === null) throw new Error(`expected response for ${method} ${pathname}`);
  return res;
}

async function expectCanonicalError(
  res: Response,
  status: number,
  code: string,
  message: string,
): Promise<void> {
  assert.equal(res.status, status);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), { error: { code, message } });
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ikan-contract-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeFiles(root: string, files: Record<string, string | Uint8Array>): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
}

function isPlainError(err: unknown): boolean {
  return err instanceof Error && err.constructor === Error;
}

// ---------------------------------------------------------------------------
// 1. Shared routing edges
// ---------------------------------------------------------------------------

test('contract routing: strict grammar accepts unicode statics and rejects reserved/control param edges', () => {
  const compiled = compileRoutePath('/café/naïve/:id_2');
  assert.equal(compiled.source, '/café/naïve/:id_2');
  assert.equal(compiled.hasWildcard, false);
  assert.deepEqual(compiled.segments, [
    { kind: 'static', value: 'café' },
    { kind: 'static', value: 'naïve' },
    { kind: 'param', name: 'id_2' },
  ]);
  assert.deepEqual(compileRoutePath('/'), {
    source: '/',
    segments: [],
    hasWildcard: false,
  });

  for (const bad of [
    null,
    undefined,
    {},
    '/:__proto__',
    '/:1abc',
    '/:a-b',
    '/:a.b',
    '/a\u00a0b',
    '/a\u007fb',
    '/a\u0085b',
    '/café/..',
    '/café/%41',
  ]) {
    assert.throws(
      () => compileRoutePath(bad as unknown as string),
      Error,
      `expected ${JSON.stringify(bad)} to be rejected`,
    );
  }

  // Core adapter still allows literal segments/non-strict params but requires
  // wildcard-last + allowWildcard.
  assert.deepEqual(
    compileRouteSegments(['', ':__proto__']).segments,
    [
      { kind: 'static', value: '' },
      { kind: 'param', name: '__proto__' },
    ],
  );
  assert.throws(() => compileRouteSegments(['a', '*']), Error);
  assert.throws(() => compileRouteSegments(['a', '*', 'b'], { allowWildcard: true }), Error);
});

test('contract routing: raw decode-once preserves + and encoded reserved chars, decodes dots once', () => {
  const param = compileRoutePath('/p/:x');
  const staticRoute = compileRoutePath('/a/c');
  const routes: RouteTableEntry<string>[] = [
    { method: 'GET', pattern: param, value: 'param' },
    { method: 'GET', pattern: staticRoute, value: 'static' },
  ];

  const plus = matchCompiledRoutes(routes, 'GET', '/p/a+b');
  assert.deepEqual(plus, { kind: 'matched', value: 'param', params: { x: 'a+b' } });

  const reserved = matchCompiledRoutes(routes, 'GET', '/p/%3F%23%25');
  assert.deepEqual(reserved, {
    kind: 'matched',
    value: 'param',
    params: { x: '?#%' },
  });

  const doublePercent = matchCompiledRoutes(routes, 'GET', '/p/%2525');
  assert.deepEqual(doublePercent, {
    kind: 'matched',
    value: 'param',
    params: { x: '%25' },
  });

  // Double-encoded dot is not a dot segment after decoding exactly once.
  assert.deepEqual(
    matchCompiledRoutes(routes, 'GET', '/p/%252e%252e', {
      precedence: 'static-first',
      rejectDotSegments: true,
    }),
    { kind: 'matched', value: 'param', params: { x: '%2e%2e' } },
  );

  // Single-encoded dot/dot-dot rejected in strict mode, accepted in core mode.
  assert.deepEqual(
    matchCompiledRoutes(routes, 'GET', '/p/%2e', {
      precedence: 'static-first',
      rejectDotSegments: true,
    }),
    { kind: 'no_match' },
  );
  assert.deepEqual(
    matchCompiledRoutes(routes, 'GET', '/p/%2e%2e', {
      precedence: 'static-first',
      rejectDotSegments: true,
    }),
    { kind: 'no_match' },
  );

  // Empty/trailing segments cannot match a param or static route; root matches
  // both empty and "/" raw paths but not "//".
  const root: RouteTableEntry<string>[] = [
    { method: 'GET', pattern: compileRoutePath('/'), value: 'root' },
  ];
  assert.equal(matchCompiledRoutes(root, 'GET', '').kind, 'matched');
  assert.equal(matchCompiledRoutes(root, 'GET', '/').kind, 'matched');
  assert.equal(matchCompiledRoutes(root, 'GET', '//').kind, 'no_match');
  assert.equal(matchCompiledRoutes(routes, 'GET', '/p/').kind, 'no_match');
  assert.equal(matchCompiledRoutes(routes, 'GET', '/a/c/').kind, 'no_match');
});

test('contract routing: static-first specificity compares first differing kind and method case', () => {
  const v1 = compileRoutePath('/a/:x/c');
  const v2 = compileRoutePath('/:y/b/c');
  const entries = (first: RouteTableEntry<string>, second: RouteTableEntry<string>) => [first, second];
  // At index 0, static "a" beats param ":y" even though v2 is static at index 1.
  for (const list of [
    entries({ method: 'GET', pattern: v1, value: 'v1' }, { method: 'GET', pattern: v2, value: 'v2' }),
    entries({ method: 'GET', pattern: v2, value: 'v2' }, { method: 'GET', pattern: v1, value: 'v1' }),
  ]) {
    const result = matchCompiledRoutes(list, 'GET', '/a/b/c', { precedence: 'static-first' });
    assert.equal(result.kind, 'matched');
    if (result.kind === 'matched') {
      assert.equal(result.value, 'v1');
      assert.deepEqual(result.params, { x: 'b' });
    }
  }

  // Same shape ties keep declaration order.
  const tieRoutes: RouteTableEntry<string>[] = [
    { method: 'GET', pattern: compileRoutePath('/x/:first'), value: 'first' },
    { method: 'GET', pattern: compileRoutePath('/x/:second'), value: 'second' },
  ];
  const tied = matchCompiledRoutes(tieRoutes, 'GET', '/x/1', { precedence: 'static-first' });
  assert.equal(tied.kind, 'matched');
  if (tied.kind === 'matched') assert.equal(tied.value, 'first');

  // Method is compared after upper-casing in static-first mode.
  const lowerMethod: RouteTableEntry<string>[] = [
    { method: 'get', pattern: compileRoutePath('/m/:id'), value: 'lower' },
  ];
  const matched = matchCompiledRoutes(lowerMethod, 'GET', '/m/1', {
    precedence: 'static-first',
  });
  assert.equal(matched.kind, 'matched');
  if (matched.kind === 'matched') assert.equal(matched.value, 'lower');
});

test('contract routing: 405 allowed collects sorted unique methods across specificity tiers', () => {
  const routes: RouteTableEntry<string>[] = [
    { method: 'POST', pattern: compileRoutePath('/r/b'), value: 'static-post' },
    { method: 'DELETE', pattern: compileRoutePath('/r/:x'), value: 'param-delete' },
    { method: 'POST', pattern: compileRoutePath('/r/:y'), value: 'param-post' },
  ];
  const result = matchCompiledRoutes(routes, 'GET', '/r/b', {
    precedence: 'static-first',
  });
  assert.deepEqual(result, {
    kind: 'method_not_allowed',
    allowed: ['DELETE', 'POST'],
  });

  // Declaration mode still prioritizes non-wildcard passes and sorted methods.
  const declared: RouteTableEntry<string>[] = [
    { method: 'PUT', pattern: compileRouteSegments(['r', ':x']), value: 'param' },
    { method: 'GET', pattern: compileRouteSegments(['r', 'b']), value: 'static' },
  ];
  const get = matchCompiledRoutes(declared, 'GET', '/r/b', { precedence: 'declaration' });
  assert.deepEqual(get, { kind: 'matched', value: 'static', params: {} });
  assert.deepEqual(matchCompiledRoutes(declared, 'POST', '/r/b'), {
    kind: 'method_not_allowed',
    allowed: ['GET', 'PUT'],
  });
});

test('contract routing: strict param names may be constructor/toString without prototype mutation', () => {
  const pattern = compileRoutePath('/:constructor/:toString');
  const routes: RouteTableEntry<string>[] = [
    { method: 'GET', pattern, value: 'proto-safe' },
  ];
  const result = matchCompiledRoutes(routes, 'GET', '/a/b', {
    precedence: 'static-first',
  });
  assert.equal(result.kind, 'matched');
  if (result.kind !== 'matched') return;
  assert.equal(Object.getPrototypeOf(result.params), Object.prototype);
  assert.equal(Object.hasOwn(result.params, 'constructor'), true);
  assert.equal(Object.hasOwn(result.params, 'toString'), true);
  assert.equal(result.params.constructor, 'a');
  assert.equal(result.params.toString, 'b');
  assert.equal(({} as Record<string, unknown>).constructor, Object);
  assert.equal(comparePatternSpecificity(pattern, compileRoutePath('/:a/:b')), 0);
  assert.deepEqual(HTTP_METHODS, ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'HEAD']);
});

// ---------------------------------------------------------------------------
// 2. Permissions and plugin registry edges
// ---------------------------------------------------------------------------

test('contract permissions: prototype-safe objects, sparse arrays, and real RBAC semantics', () => {
  // Null-prototype requirements are plain objects and validate.
  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
    table: 'posts',
    action: 'read',
  });
  assert.deepEqual(validatePermissionExpr(nullProto, 'f'), {
    table: 'posts',
    action: 'read',
  });

  // Own __proto__/constructor keys are rejected as extra keys / missing shape.
  assert.throws(
    () => validatePermissionExpr(JSON.parse('{"__proto__":{"table":"x","action":"read"}}'), 'f'),
    /invalid permission expression at f/,
  );
  assert.throws(
    () =>
      validatePermissionExpr(
        JSON.parse('{"table":"posts","action":"read","constructor":"x"}'),
        'f',
      ),
    /unknown extra keys/,
  );

  // Real canTable/canFolder semantics: specific case-insensitive key shadows
  // '*'; longest folder prefix wins whether granting or withholding.
  const p: RolePermissions = {
    tables: { '*': ['read'], posts: [], constructor: ['read'] } as RolePermissions['tables'],
    folders: {
      '*': ['read'],
      'docs/': ['write'],
      'docs/private/': [],
    } as RolePermissions['folders'],
  };
  assert.equal(satisfiesPermissionExpr(p, { table: 'POSTS', action: 'read' }), false);
  assert.equal(satisfiesPermissionExpr(p, { table: 'constructor', action: 'read' }), true);
  assert.equal(satisfiesPermissionExpr(p, { table: 'other', action: 'read' }), true);
  assert.equal(
    satisfiesPermissionExpr(p, { folder: 'docs/public/a.txt', action: 'read' }),
    false,
  );
  assert.equal(
    satisfiesPermissionExpr(p, { folder: 'docs/public/a.txt', action: 'write' }),
    true,
  );
  assert.equal(
    satisfiesPermissionExpr(p, { folder: 'docs/private/a.txt', action: 'write' }),
    false,
  );
  assert.equal(
    satisfiesPermissionExpr(p, { folder: 'elsewhere/a.txt', action: 'read' }),
    true,
  );
  assert.equal(satisfiesPermissionExpr(p, undefined), true);
  assert.equal(satisfiesPermissionExpr(p, null), true);
  assert.equal(
    satisfiesPermissionExpr(p, {
      anyOf: [
        { table: 'POSTS', action: 'read' },
        { folder: 'docs/private/a.txt', action: 'write' },
      ],
    }),
    false,
  );
  assert.equal(
    satisfiesPermissionExpr(p, {
      allOf: [
        { table: 'constructor', action: 'read' },
        { folder: 'docs/public/a.txt', action: 'write' },
      ],
    }),
    true,
  );
});

test('contract registry: invalid definitions fail before setup; constructor ids/keys stay safe', () => {
  let setupCalls = 0;
  const setup = () => {
    setupCalls += 1;
  };
  const invalidDefs: unknown[] = [
    { id: 'Bad', setup },
    { id: 'a'.repeat(33), setup },
    [[{ id: 'not-object', setup }]],
    { id: 'panelonly', panel: { label: 'P' }, setup },
    { id: 'clientonly', client: { entry: 'index.html' }, setup },
    {
      id: 'badrequires',
      requires: { table: 'posts', action: 'admin' },
      setup,
    },
    {
      id: 'badpanel',
      panel: { label: '   ' },
      client: { entry: 'index.html' },
      setup,
    },
  ];
  for (const def of invalidDefs) {
    const list = Array.isArray(def) ? def : [def];
    assert.throws(
      () =>
        createPluginRegistry(list as unknown as PluginDefinition[], {
          assets: { 'index.html': { body: 'x', contentType: 'text/javascript' } },
          basePath: '/admin',
        }),
      (err: unknown) => {
        assert.ok(isPlainError(err), 'validation errors must be plain Error');
        return true;
      },
      `expected failure for ${JSON.stringify(def)}`,
    );
  }
  assert.equal(setupCalls, 0, 'setup must not run for invalid definitions');

  // Duplicate id stops before invoking the duplicate's setup (wiring validates
  // entries sequentially, so the earlier valid entry's setup has run once).
  let firstSetupCalls = 0;
  let duplicateSetupCalls = 0;
  assert.throws(
    () =>
      createPluginRegistry(
        [
          {
            id: 'dup',
            setup() {
              firstSetupCalls += 1;
            },
          },
          {
            id: 'dup',
            setup() {
              duplicateSetupCalls += 1;
            },
          },
        ],
        { assets: {}, basePath: '/admin' },
      ),
    /duplicate plugin id/,
  );
  assert.equal(firstSetupCalls, 1);
  assert.equal(duplicateSetupCalls, 0);
  assert.equal(setupCalls, 0);

  // "constructor" is a valid plugin id and must use safe map lookups.
  const entryKey = 'assets/plugins/constructor/__proto__-abc.js';
  const cssKey = 'assets/plugins/constructor/__proto__-def.css';
  const assets = Object.fromEntries([
    [entryKey, { body: 'x', contentType: 'text/javascript' }],
    [cssKey, { body: 'x', contentType: 'text/css' }],
  ]) as AssetManifest;
  const reg = createPluginRegistry(
    [
      {
        id: 'constructor',
        panel: { label: 'Ctor', icon: 'mail', order: 5 },
        client: { entry: entryKey, css: cssKey },
        setup(api) {
          api.route('GET', '/:constructor', () => ({ ok: true }));
        },
      },
    ],
    { assets, basePath: '/admin' },
  );
  assert.equal(reg.get('constructor')?.id, 'constructor');
  assert.equal(reg.get('__proto__'), undefined);
  assert.equal(reg.get('toString'), undefined);
  assert.equal(reg.routes()[0]?.path, '/plugins/constructor/:constructor');
  const manifests = reg.manifestsFor(sessionInfo({ permissions: fullPermissions() }));
  assert.deepEqual(manifests, [
    {
      id: 'constructor',
      label: 'Ctor',
      icon: 'mail',
      order: 5,
      route: '/plugins/constructor',
      client: {
        entry: `/admin/${entryKey}`,
        css: `/admin/${cssKey}`,
      },
    },
  ]);
  assert.equal(Object.getPrototypeOf(assets), Object.prototype);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('contract registry: route opts must be plain and multi-param duplicate shapes reject both paths', () => {
  const handler: PluginApiHandler = async () => ({ ok: true });
  const reg = createPluginRegistry(
    [
      {
        id: 'routes',
        setup(api) {
          api.route('GET', '/', handler);
          api.route('GET', '/:constructor', handler);
          api.route('GET', '/a/:x/:y', handler);
          api.route('POST', '/a/:y/:x', handler);
          api.route('GET', '/b/x/:z', handler);
          api.route('GET', '/b/y/:w', handler);
        },
      },
    ],
    { assets: {}, basePath: '/admin' },
  );
  assert.equal(reg.routes().length, 6);
  const rootRoute = reg.routes().find((r) => r.path === '/plugins/routes');
  assert.ok(rootRoute);
  assert.equal(rootRoute.pattern.segments.length, 2);
  const constructorRoute = reg.routes().find((r) => r.path === '/plugins/routes/:constructor');
  assert.ok(constructorRoute);

  for (const opts of [
    Object.assign(Object.create({ require: { table: 'posts', action: 'read' } }), {}),
    new (class Opts {
      require = { table: 'posts', action: 'read' as const };
    })(),
  ]) {
    assert.throws(
      () =>
        createPluginRegistry(
          [
            {
              id: 'opts',
              setup(api) {
                api.route('GET', '/x', handler, opts as never);
              },
            },
          ],
          { assets: {}, basePath: '/admin' },
        ),
      /opts must be a plain object/,
    );
  }

  let duplicateErr: unknown;
  try {
    createPluginRegistry(
      [
        {
          id: 'dup',
          setup(api) {
            api.route('GET', '/a/:x/:y', handler);
            api.route('GET', '/a/:y/:x', handler);
          },
        },
      ],
      { assets: {}, basePath: '/admin' },
    );
  } catch (err) {
    duplicateErr = err;
  }
  assert.ok(duplicateErr instanceof Error);
  assert.match(duplicateErr.message, /duplicate route/);
  assert.ok(duplicateErr.message.includes('/plugins/dup/a/:x/:y'));
  assert.ok(duplicateErr.message.includes('/plugins/dup/a/:y/:x'));
  assert.ok(duplicateErr.message.includes('"/a/:x/:y"'));
  assert.ok(duplicateErr.message.includes('"/a/:y/:x"'));
});

test('contract registry: manifestsFor session gating and single-segment basePath URLs', () => {
  const assets: AssetManifest = Object.fromEntries([
    ['index.html', { body: 'export default {}', contentType: 'text/javascript' }],
    ['style.css', { body: '.x{}', contentType: 'text/css' }],
  ]) as AssetManifest;
  const reg = createPluginRegistry(
    [
      {
        id: 'single',
        panel: { label: 'Single', icon: 'mail' },
        requires: { table: 'Posts', action: 'read' },
        client: { entry: 'index.html', css: 'style.css' },
        setup() {},
      },
    ],
    { assets, basePath: '/foo/bar' },
  );

  for (const badSession of [
    null,
    undefined,
    {} as SessionInfo,
    [] as unknown as SessionInfo,
    sessionInfo({ panel: false }),
    sessionInfo({ panel: 1 as unknown as boolean }),
    sessionInfo({ username: '' }),
    sessionInfo({ username: null as unknown as string }),
  ]) {
    assert.deepEqual(reg.manifestsFor(badSession), []);
  }

  assert.deepEqual(reg.manifestsFor(sessionInfo({ permissions: perms({ posts: ['read'] }) })), [
    {
      id: 'single',
      label: 'Single',
      icon: 'mail',
      order: 100,
      route: '/plugins/single',
      client: {
        entry: '/foo/bar/index.html',
        css: '/foo/bar/style.css',
      },
    },
  ]);

  // Caller without permission gets no manifest.
  assert.deepEqual(reg.manifestsFor(sessionInfo({ permissions: perms() })), []);

  const rootReg = createPluginRegistry(
    [
      {
        id: 'single',
        panel: { label: 'Single' },
        client: { entry: 'index.html', css: 'style.css' },
        setup() {},
      },
    ],
    { assets, basePath: '/' },
  );
  assert.deepEqual(
    rootReg.manifestsFor(sessionInfo()).map((m) => m.client),
    [{ entry: '/index.html', css: '/style.css' }],
  );
});

// ---------------------------------------------------------------------------
// 3. Bound request context / services
// ---------------------------------------------------------------------------

test('contract request scope: bound facades ignore extra ctx args, filter schema safely, isolate query', async () => {
  const calls: Array<{ service: string; method: string; args: unknown[] }> = [];
  const request = new Request('https://example.test/api/plugins/p/x?q=1&q=2&empty=');
  const url = new URL(request.url);
  const rawParams = Object.fromEntries([
    ['constructor', 'p'],
    ['__proto__', 'safe'],
  ]) as Record<string, string>;
  const caller: Caller = panelCaller({
    permissions: perms(
      { '*': ['read'], posts: [] },
      { '*': ['read'], 'docs/': ['write'], 'docs/private/': [] },
    ),
  });
  const session = sessionInfo({ permissions: caller.permissions });

  const schemaSentinel = (name: string): TableSchema => ({
    name,
    columns: [],
    primaryKey: [],
    indexes: [],
  });

  const rowsFake = {
    async select(...args: unknown[]) {
      calls.push({ service: 'rows', method: 'select', args });
      return [{ id: 1 }] as Row[];
    },
    async selectWithAggregates(...args: unknown[]) {
      calls.push({ service: 'rows', method: 'selectWithAggregates', args });
      return { rows: [] as Row[], aggregates: {} };
    },
    async insert(...args: unknown[]) {
      calls.push({ service: 'rows', method: 'insert', args });
      return { id: 1 } as Row;
    },
    async update(...args: unknown[]) {
      calls.push({ service: 'rows', method: 'update', args });
      return null;
    },
    async delete(...args: unknown[]) {
      calls.push({ service: 'rows', method: 'delete', args });
      return false;
    },
  };

  const filesFake = {
    async head(...args: unknown[]) {
      calls.push({ service: 'files', method: 'head', args });
      return null;
    },
    async get(...args: unknown[]) {
      calls.push({ service: 'files', method: 'get', args });
      return null;
    },
    async put(...args: unknown[]) {
      calls.push({ service: 'files', method: 'put', args });
      return { key: 'k', size: 0, etag: 'e', uploaded: 'now' };
    },
    async delete(...args: unknown[]) {
      calls.push({ service: 'files', method: 'delete', args });
      return false;
    },
    async move(...args: unknown[]) {
      calls.push({ service: 'files', method: 'move', args });
      return { key: 'to', size: 0, etag: 'e', uploaded: 'now' };
    },
    async list(...args: unknown[]) {
      calls.push({ service: 'files', method: 'list', args });
      return { entries: [], cursor: null };
    },
    async movePrefix(...args: unknown[]) {
      calls.push({ service: 'files', method: 'movePrefix', args });
      return { moved: [], failed: [], nextCursor: null };
    },
    async deleteKeys(...args: unknown[]) {
      calls.push({ service: 'files', method: 'deleteKeys', args });
      return { deleted: [], failed: [], nextCursor: null };
    },
    async deletePrefix(...args: unknown[]) {
      calls.push({ service: 'files', method: 'deletePrefix', args });
      return { deleted: [], failed: [], nextCursor: null };
    },
  };

  const schemaFake = {
    async getTable(name: string) {
      calls.push({ service: 'schema', method: 'getTable', args: [name] });
      return schemaSentinel(name);
    },
    async listTables() {
      calls.push({ service: 'schema', method: 'listTables', args: [] });
      return ['POSTS', 'users', 'posts'];
    },
    async listAllSchemas(...args: unknown[]) {
      calls.push({ service: 'schema', method: 'listAllSchemas', args });
      return [schemaSentinel('POSTS'), schemaSentinel('users')];
    },
  };
  // Unused DDL methods are not reached by this test.
  const schema = schemaFake as unknown as SchemaService;

  const ctx = createPluginRequestContext({
    request,
    url,
    params: rawParams,
    session,
    caller,
    rows: rowsFake as unknown as RowsService,
    files: filesFake as unknown as FileService,
    schema,
  });

  assert.equal(ctx.params, rawParams);
  assert.equal(ctx.query, ctx.url.searchParams);
  assert.deepEqual(ctx.query.getAll('q'), ['1', '2']);
  assert.equal(ctx.query.get('empty'), '');
  assert.equal(Object.hasOwn(ctx.params, 'constructor'), true);
  assert.equal(ctx.params.constructor, 'p');
  assert.equal(({} as Record<string, unknown>).constructor, Object);
  assert.equal(({} as Record<string, unknown>).safe, undefined);

  // Extra "skipHooks"-like trailing argument is not forwarded; bound CallCtx is.
  const query: SelectQuery = { filter: null, select: null, sort: [], limit: 1, offset: 0 };
  await (ctx.rows as unknown as { select: (...args: unknown[]) => Promise<Row[]> }).select(
    'posts',
    query,
    { skipHooks: true },
  );
  const rowsCall = calls.at(-1)!;
  assert.equal(rowsCall.args.length, 3);
  assert.equal(rowsCall.args[0], 'posts');
  assert.deepEqual(rowsCall.args[2], { caller, request });
  assert.deepEqual(Object.keys(rowsCall.args[2] as object).sort(), ['caller', 'request']);

  const bytes = new Uint8Array([1, 2, 3]);
  await ctx.files.put('k', bytes);
  const putCall = calls.at(-1)!;
  assert.equal(putCall.args.length, 5);
  assert.equal(putCall.args[0], 'k');
  assert.equal(putCall.args[1], bytes);
  assert.deepEqual(putCall.args[2], {});
  assert.deepEqual(putCall.args[3], { caller, request });
  assert.equal(putCall.args[4], undefined);

  // Schema read filtering: posts specific empty shadows '*', case-insensitively.
  const before = calls.length;
  await assert.rejects(
    () => ctx.schema.getTable('posts'),
    (err: unknown) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 403);
      assert.equal(err.code, 'FORBIDDEN');
      assert.equal(err.message, 'forbidden');
      return true;
    },
  );
  await assert.rejects(() => ctx.schema.getTable('POSTS'));
  assert.equal(calls.length, before, 'denied getTable must not call the schema service');
  assert.equal((await ctx.schema.getTable('users')).name, 'users');
  assert.deepEqual(await ctx.schema.listTables(), ['users']);
  assert.deepEqual(
    (await ctx.schema.listAllSchemas({ includeSystem: true })).map((t) => t.name),
    ['users'],
  );

  // require: folder longest-prefix semantics and invalid expression errors.
  ctx.require({ table: 'users', action: 'read' });
  ctx.require({ folder: 'docs/public/x', action: 'write' });
  assert.throws(
    () => ctx.require({ folder: 'docs/private/x', action: 'write' }),
    (err: unknown) => err instanceof HttpError && err.status === 403 && err.code === 'FORBIDDEN',
  );
  assert.throws(
    () => ctx.require({ table: 'users' } as never),
    (err: unknown) => err instanceof Error && !(err instanceof HttpError),
  );
});

// ---------------------------------------------------------------------------
// 4. HTTP integration edges
// ---------------------------------------------------------------------------

test('contract http: basePath /foo/bar routes manifest/API/assets and no-plugin regression', async () => {
  const plugin: PluginDefinition = {
    id: 'edge',
    panel: { label: 'Edge' },
    client: {
      entry: 'assets/plugins/edge/index-abc.js',
      css: 'assets/plugins/edge/index-def.css',
    },
    setup(api) {
      api.route('GET', '/echo/:id', (ctx) => ({
        id: ctx.params.id,
        keys: Object.keys(ctx.params),
        q: ctx.query.getAll('q'),
        pathname: ctx.url.pathname,
        user: ctx.session.username,
        panel: ctx.session.panel,
      }));
    },
  };
  const cms = createCms(
    makeTestConfig({
      basePath: '/foo/bar/',
      assets: assetsFor('edge'),
      plugins: [plugin],
      secret: SECRET,
    }),
  );

  // Outside the configured base the CMS returns null (no handling).
  assert.equal(
    await cms.fetch(new Request(`${BASE}/foo/barbaz/api/plugins`), ENV),
    null,
  );
  assert.equal(await cms.fetch(new Request(`${BASE}/other/api/plugins`), ENV), null);

  const caller = panelCaller();
  const manifestRes = await cmsFetch(cms, 'GET', '/foo/bar/api/plugins', { caller });
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(manifestRes.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await manifestRes.json(), {
    data: [
      {
        id: 'edge',
        label: 'Edge',
        icon: null,
        order: 100,
        route: '/plugins/edge',
        client: {
          entry: '/foo/bar/assets/plugins/edge/index-abc.js',
          css: '/foo/bar/assets/plugins/edge/index-def.css',
        },
      },
    ],
  });

  // Auth ordering and non-panel 403.
  await expectCanonicalError(
    await cmsFetch(cms, 'GET', '/foo/bar/api/plugins'),
    401,
    'UNAUTHENTICATED',
    'Authentication required',
  );
  await expectCanonicalError(
    await cmsFetch(cms, 'GET', '/foo/bar/api/plugins', {
      caller: panelCaller({ username: '', panel: false }),
    }),
    401,
    'UNAUTHENTICATED',
    'Authentication required',
  );
  await expectCanonicalError(
    await cmsFetch(cms, 'GET', '/foo/bar/api/plugins', {
      caller: panelCaller({ panel: false }),
    }),
    403,
    'FORBIDDEN',
    'forbidden',
  );

  const jsonRes = await cmsFetch(
    cms,
    'GET',
    '/foo/bar/api/plugins/edge/echo/a%2Fb?q=1&q=2',
    { caller },
  );
  assert.equal(jsonRes.status, 200);
  assert.deepEqual(await jsonRes.json(), {
    data: {
      id: 'a/b',
      keys: ['id'],
      q: ['1', '2'],
      pathname: '/foo/bar/api/plugins/edge/echo/a%2Fb',
      user: 'alice',
      panel: true,
    },
  });

  // Double-encoded slash decodes exactly once.
  const doubleRes = await cmsFetch(
    cms,
    'GET',
    '/foo/bar/api/plugins/edge/echo/a%252Fb',
    { caller },
  );
  assert.deepEqual(await doubleRes.json(), {
    data: {
      id: 'a%2Fb',
      keys: ['id'],
      q: [],
      pathname: '/foo/bar/api/plugins/edge/echo/a%252Fb',
      user: 'alice',
      panel: true,
    },
  });

  // Unknown paths and wrong methods are router-level (checked before auth).
  await expectCanonicalError(
    await cmsFetch(cms, 'GET', '/foo/bar/api/plugins/missing/x'),
    404,
    'NOT_FOUND',
    'not found',
  );
  const wrongMethod = await cmsFetch(cms, 'DELETE', '/foo/bar/api/plugins/edge/echo/x');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
  await expectCanonicalError(
    wrongMethod,
    405,
    'METHOD_NOT_ALLOWED',
    'method not allowed',
  );
  const wrongManifest = await cmsFetch(cms, 'POST', '/foo/bar/api/plugins');
  await expectCanonicalError(
    wrongManifest,
    405,
    'METHOD_NOT_ALLOWED',
    'method not allowed',
  );
  assert.equal(wrongManifest.headers.get('allow'), 'GET');

  // Asset handler serves under base path after create.ts strips basePath.
  const assetRes = await cmsFetch(
    cms,
    'GET',
    '/foo/bar/assets/plugins/edge/index-abc.js',
    { caller },
  );
  assert.equal(assetRes.status, 200);
  assert.equal(assetRes.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.match(assetRes.headers.get('cache-control') ?? '', /immutable/);
  assert.equal(await assetRes.text(), 'export default {}');

  // No-plugin regression with the same basePath.
  const noPlugins = createCms(
    makeTestConfig({ basePath: '/foo/bar', assets: {}, secret: SECRET }),
  );
  const emptyManifest = await cmsFetch(noPlugins, 'GET', '/foo/bar/api/plugins', {
    caller,
  });
  assert.equal(emptyManifest.status, 200);
  assert.equal(emptyManifest.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await emptyManifest.json(), { data: [] });
  await expectCanonicalError(
    await cmsFetch(noPlugins, 'GET', '/foo/bar/api/plugins/any/x', { caller }),
    404,
    'NOT_FOUND',
    'not found',
  );
  const me = await cmsFetch(noPlugins, 'GET', '/foo/bar/api/auth/me', { caller });
  assert.equal(me.status, 200);
  const meBody = (await me.json()) as { data: { username: string; panel: boolean } };
  assert.equal(meBody.data.username, 'alice');
  assert.equal(meBody.data.panel, true);
});

test('contract http: manifest and API share the same requires evaluator (case/shadow/folder)', async () => {
  const plugins: PluginDefinition[] = [
    panelDef('case', { label: 'Case' }, { requires: { table: 'Posts', action: 'read' } }),
    panelDef('other', { label: 'Other' }, { requires: { table: 'users', action: 'read' } }),
    panelDef(
      'folder',
      { label: 'Folder' },
      { requires: { folder: 'docs/private/', action: 'write' } },
    ),
  ];
  // Add a ping route to each via setup wrappers (without changing definitions above).
  for (const def of plugins) {
    const original = def.setup;
    def.setup = (api) => {
      original(api);
      api.route('GET', '/here', () => ({ id: def.id }));
    };
  }
  const assets = mergeAssets(assetsFor('case'), assetsFor('other'), assetsFor('folder'));
  const cms = createCms(
    makeTestConfig({ basePath: '/admin', assets, plugins, secret: SECRET }),
  );

  async function manifestIds(caller: Caller): Promise<string[]> {
    const res = await cmsFetch(cms, 'GET', '/admin/api/plugins', { caller });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data: Array<{ id: string }> };
    return body.data.map((m) => m.id);
  }
  async function routeStatus(id: string, caller: Caller): Promise<number> {
    const res = await cmsFetch(cms, 'GET', `/admin/api/plugins/${id}/here`, { caller });
    return res.status;
  }

  // Case-insensitive table match grants both manifest inclusion and API access.
  const postsCaller = panelCaller({
    username: 'posts',
    permissions: perms({ posts: ['read'] }, {}),
  });
  assert.deepEqual(await manifestIds(postsCaller), ['case']);
  assert.equal(await routeStatus('case', postsCaller), 200);
  assert.equal(await routeStatus('other', postsCaller), 403);
  assert.equal(await routeStatus('folder', postsCaller), 403);

  // Specific empty table entry shadows '*' even for a differently-cased requirement.
  const shadowCaller = panelCaller({
    username: 'shadow',
    permissions: perms({ '*': ['read'], posts: [] }, {}),
  });
  assert.deepEqual(await manifestIds(shadowCaller), ['other']);
  assert.equal(await routeStatus('case', shadowCaller), 403);
  assert.equal(await routeStatus('other', shadowCaller), 200);

  // Wildcard read only (no write) fails table read because action differs.
  const writeWildcard = panelCaller({
    username: 'writer',
    permissions: perms({ '*': ['write'] }, {}),
  });
  assert.deepEqual(await manifestIds(writeWildcard), []);
  assert.equal(await routeStatus('case', writeWildcard), 403);

  // Folder requirements use longest-prefix semantics.
  const folderWildcard = panelCaller({
    username: 'folder1',
    permissions: perms({}, { '*': ['write'] }),
  });
  assert.deepEqual(await manifestIds(folderWildcard), ['folder']);
  assert.equal(await routeStatus('folder', folderWildcard), 200);

  const folderShadowed = panelCaller({
    username: 'folder2',
    permissions: perms({}, { '*': ['write'], 'docs/': [] }),
  });
  assert.deepEqual(await manifestIds(folderShadowed), []);
  assert.equal(await routeStatus('folder', folderShadowed), 403);

  const folderSpecific = panelCaller({
    username: 'folder3',
    permissions: perms({}, { '*': ['read'], 'docs/private/': ['write'] }),
  });
  assert.deepEqual(await manifestIds(folderSpecific), ['folder']);
  assert.equal(await routeStatus('folder', folderSpecific), 200);

  const folderReadOnly = panelCaller({
    username: 'folder4',
    permissions: perms({}, { 'docs/private/': ['read'] }),
  });
  assert.deepEqual(await manifestIds(folderReadOnly), []);
  assert.equal(await routeStatus('folder', folderReadOnly), 403);
});

test('contract http: Response 204 passthrough, query/params context, require failures and masking', async () => {
  const plugin: PluginDefinition = {
    id: 'edge',
    setup(api) {
      api.route(
        'GET',
        '/no-content',
        () => new Response(null, { status: 204, headers: { 'x-raw': 'yes' } }),
      );
      api.route('GET', '/query', (ctx) => ({
        q: ctx.query.getAll('q'),
        flag: ctx.query.get('flag'),
        same: ctx.query === ctx.url.searchParams,
      }));
      api.route('GET', '/require-fail', (ctx) => {
        ctx.require({ table: 'secret', action: 'read' });
        return { unreachable: true };
      });
      api.route('GET', '/require-invalid', (ctx) => {
        ctx.require({ table: 'secret' } as never);
        return { unreachable: true };
      });
    },
  };
  const cms = createCms(
    makeTestConfig({ basePath: '/admin', assets: {}, plugins: [plugin], secret: SECRET }),
  );
  const caller = panelCaller({ permissions: perms({ posts: ['read'] }, {}) });

  const noContent = await cmsFetch(cms, 'GET', '/admin/api/plugins/edge/no-content', {
    caller,
  });
  assert.equal(noContent.status, 204);
  assert.equal(noContent.headers.get('x-raw'), 'yes');
  assert.equal(noContent.headers.get('content-type'), null);
  assert.equal(noContent.headers.get('cache-control'), null);
  assert.equal(await noContent.text(), '');

  const queryRes = await cmsFetch(
    cms,
    'GET',
    '/admin/api/plugins/edge/query?q=a&q=b&flag=&ignored=1',
    { caller },
  );
  assert.equal(queryRes.status, 200);
  assert.deepEqual(await queryRes.json(), {
    data: { q: ['a', 'b'], flag: '', same: true },
  });

  await expectCanonicalError(
    await cmsFetch(cms, 'GET', '/admin/api/plugins/edge/require-fail', { caller }),
    403,
    'FORBIDDEN',
    'forbidden',
  );

  const invalid = await cmsFetch(cms, 'GET', '/admin/api/plugins/edge/require-invalid', {
    caller,
  });
  assert.equal(invalid.status, 500);
  assert.equal(
    await invalid.text(),
    '{"error":{"code":"INTERNAL","message":"Internal error"}}',
  );
});

test('contract http: hook order is config -> plugin registration order, ignoring panel order', async () => {
  const events: string[] = [];
  const configHooks: Hook[] = [
    {
      event: 'lifecycle.startup',
      before: () => {
        events.push('config');
      },
    },
  ];
  const setupCalls = new Map<string, number>();
  const makePlugin = (id: string, order: number): PluginDefinition => ({
    id,
    panel: { label: id, order },
    client: {
      entry: `assets/plugins/${id}/index-abc.js`,
      css: `assets/plugins/${id}/index-def.css`,
    },
    setup(api) {
      setupCalls.set(id, (setupCalls.get(id) ?? 0) + 1);
      api.hook({
        event: 'lifecycle.startup',
        before: () => {
          events.push(id);
        },
      });
    },
  });
  // Config order is zeta then alpha; panel orders are the reverse.
  const cms = createCms(
    makeTestConfig({
      basePath: '/admin',
      assets: mergeAssets(assetsFor('zeta'), assetsFor('alpha')),
      plugins: [makePlugin('zeta', 100), makePlugin('alpha', 1)],
      hooks: configHooks,
      secret: SECRET,
    }),
  );
  assert.deepEqual([...setupCalls.entries()], []);
  await cms.ensureStarted(ENV);
  assert.deepEqual(events, ['config', 'zeta', 'alpha']);
  assert.equal(setupCalls.get('zeta'), 1);
  assert.equal(setupCalls.get('alpha'), 1);
  assert.deepEqual(configHooks.length, 1);
  // Second startup does not call setup again.
  await cms.ensureStarted(ENV);
  assert.equal(setupCalls.get('zeta'), 1);
  assert.equal(setupCalls.get('alpha'), 1);
});

test('contract http: bound schema DDL forwards caller/request to hooks and enforces permissions', async () => {
  const hookCalls: Array<{ caller: string | null; url: string | null; table: string }> = [];
  const createHook: Hook = {
    event: 'schema.createTable',
    before: (ctx) => {
      hookCalls.push({
        caller: ctx.caller.username,
        url: ctx.request?.url ?? null,
        table: ctx.input.spec.name,
      });
    },
  };
  const ddlPlugin: PluginDefinition = {
    id: 'ddl',
    setup(api) {
      api.route('POST', '/create', async (ctx) => {
        const spec: TableSpec = {
          name: 'plugin_table',
          columns: [
            { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
            { name: 'title', type: 'TEXT' },
          ],
        };
        return ctx.schema.createTable(spec);
      });
      api.route('GET', '/tables', (ctx) => ctx.schema.listTables());
      api.route('DELETE', '/drop/:name', async (ctx) => {
        await ctx.schema.dropTable(ctx.params.name);
        return { dropped: ctx.params.name };
      });
    },
  };
  const cms = createCms(
    makeTestConfig({
      basePath: '/admin',
      assets: {},
      plugins: [ddlPlugin],
      hooks: [createHook],
      secret: SECRET,
    }),
  );

  const noPerm = panelCaller({ permissions: perms({}, {}) });
  await expectCanonicalError(
    await cmsFetch(cms, 'POST', '/admin/api/plugins/ddl/create', { caller: noPerm }),
    403,
    'FORBIDDEN',
    'Permission denied',
  );
  assert.equal(hookCalls.length, 0, 'denied DDL must not run hooks');

  const writer = panelCaller({
    username: 'writer',
    permissions: perms({ plugin_table: ['read', 'write'] }, {}),
  });
  const created = await cmsFetch(cms, 'POST', '/admin/api/plugins/ddl/create', {
    caller: writer,
  });
  assert.equal(created.status, 200);
  const createdBody = (await created.json()) as { data: TableSchema };
  assert.equal(createdBody.data.name, 'plugin_table');
  assert.deepEqual(hookCalls, [
    {
      caller: 'writer',
      url: `${BASE}/admin/api/plugins/ddl/create`,
      table: 'plugin_table',
    },
  ]);

  const tables = await cmsFetch(cms, 'GET', '/admin/api/plugins/ddl/tables', {
    caller: writer,
  });
  assert.deepEqual(await tables.json(), { data: ['plugin_table'] });

  // Writer lacks delete -> 403; adding delete succeeds.
  await expectCanonicalError(
    await cmsFetch(cms, 'DELETE', '/admin/api/plugins/ddl/drop/plugin_table', {
      caller: writer,
    }),
    403,
    'FORBIDDEN',
    'Permission denied',
  );
  const deleter = panelCaller({
    username: 'deleter',
    permissions: perms({ plugin_table: ['read', 'write', 'delete'] }, {}),
  });
  const dropped = await cmsFetch(
    cms,
    'DELETE',
    '/admin/api/plugins/ddl/drop/plugin_table',
    { caller: deleter },
  );
  assert.equal(dropped.status, 200);
  assert.deepEqual(await dropped.json(), { data: { dropped: 'plugin_table' } });
  const tablesAfter = await cmsFetch(cms, 'GET', '/admin/api/plugins/ddl/tables', {
    caller: deleter,
  });
  assert.deepEqual(await afterJson(tablesAfter), { data: [] });
});

async function afterJson(res: Response): Promise<unknown> {
  return res.json();
}

// ---------------------------------------------------------------------------
// 5. Panel host / pure runtime edges
// ---------------------------------------------------------------------------

function makeHostHarness(options: {
  request?: HostRequestFn;
  basePath?: () => string;
} = {}) {
  let currentSession: SessionInfo | null = sessionInfo({
    permissions: perms({ posts: ['read'] }, { docs: ['read'] }),
  });
  let currentTheme: Theme = 'light';
  const sessionListeners = new Set<(s: SessionInfo | null) => void>();
  const themeListeners = new Set<(t: Theme) => void>();
  let sessionUnsubs = 0;
  let themeUnsubs = 0;
  const sessionSource = {
    get: () => currentSession,
    subscribe(cb: (s: SessionInfo | null) => void) {
      sessionListeners.add(cb);
      return () => {
        if (sessionListeners.delete(cb)) sessionUnsubs += 1;
      };
    },
  };
  const themeSource = {
    get: () => currentTheme,
    subscribe(cb: (t: Theme) => void) {
      themeListeners.add(cb);
      return () => {
        if (themeListeners.delete(cb)) themeUnsubs += 1;
      };
    },
  };
  const requests: Array<{
    method: string;
    path: string;
    opts: {
      query?: unknown;
      body?: unknown;
      headers?: unknown;
      signal?: AbortSignal;
      raw?: boolean;
    };
  }> = [];
  const toasts: Array<{ message: string; kind?: string }> = [];
  const request: HostRequestFn =
    options.request ??
    (async (method, path, opts) => {
      requests.push({
        method,
        path,
        opts: {
          query: opts?.query,
          body: opts?.body,
          headers: opts?.headers,
          signal: opts?.signal,
          raw: opts?.raw,
        },
      });
      if (opts?.raw === true) return new Response('raw', { status: 200 });
      return { data: { method, path } };
    });
  const handle = createPanelHost({
    pluginId: 'inbox',
    request,
    sessionStore: sessionSource,
    themeStore: themeSource,
    toast: (message, kind) => {
      toasts.push({ message, kind });
    },
    navigate: () => {},
    handleLinkClick: () => {},
    basePath: options.basePath,
  });
  return {
    handle,
    host: handle.host,
    requests,
    toasts,
    get session() {
      return currentSession;
    },
    setSession(next: SessionInfo | null, emit = true) {
      currentSession = next;
      if (emit) {
        for (const cb of [...sessionListeners]) cb(next);
      }
    },
    setTheme(next: Theme, emit = true) {
      currentTheme = next;
      if (emit) {
        for (const cb of [...themeListeners]) cb(next);
      }
    },
    sessionListenerCount: () => sessionListeners.size,
    themeListenerCount: () => themeListeners.size,
    get sessionUnsubs() {
      return sessionUnsubs;
    },
    get themeUnsubs() {
      return themeUnsubs;
    },
  };
}

test('contract host: path/method validation, raw/invalid response, 401 propagation, abort listener cleanup', async () => {
  const h = makeHostHarness();
  for (const method of ['', 42, null]) {
    await assert.rejects(
      h.host.api(method as unknown as string, '/x'),
      (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === 'VALIDATION',
    );
    await assert.rejects(
      h.host.pluginApi(method as unknown as string, '/x'),
      (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === 'VALIDATION',
    );
  }
  for (const bad of [
    '/a/%1f',
    '/a/%7f',
    '/a/%C2%85',
    '/a/..',
    './a',
    '//',
    'a//b',
    '/a%2F/../b',
    null,
    undefined,
    7,
  ]) {
    await assert.rejects(
      h.host.api('GET', bad as unknown as string),
      (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === 'VALIDATION',
      `api ${String(bad)}`,
    );
    await assert.rejects(
      h.host.pluginApi('GET', bad as unknown as string),
      (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === 'VALIDATION',
      `pluginApi ${String(bad)}`,
    );
  }
  assert.equal(h.requests.length, 0);

  // Encoded slash remains within a single path segment; plugin root has no slash.
  await h.host.pluginApi('GET', '/');
  assert.equal(h.requests[0]!.path, '/plugins/inbox');
  await h.host.pluginApi('GET', '/a%2Fb');
  assert.equal(h.requests[1]!.path, '/plugins/inbox/a%2Fb');
  const raw = await h.host.pluginApi('GET', '/raw', { raw: true });
  assert.equal(raw instanceof Response, true);
  assert.equal(await raw.text(), 'raw');
  assert.equal(h.requests[2]!.path, '/plugins/inbox/raw');
  assert.equal(h.requests[2]!.opts.raw, true);

  // Non-raw request receiving a raw Response is an INVALID_RESPONSE ApiError.
  const rawRequest: HostRequestFn = async () => new Response('oops', { status: 200 });
  const rawHost = makeHostHarness({ request: rawRequest });
  await assert.rejects(
    rawHost.host.api('GET', '/x'),
    (err: unknown) =>
      err instanceof ApiError &&
      err.status === 200 &&
      err.code === 'INVALID_RESPONSE',
  );

  // 401 ApiError propagates unchanged (no toast, no host abort).
  const authError = new ApiError(401, 'UNAUTHENTICATED', 'Authentication required');
  const authHost = makeHostHarness({
    request: async () => {
      throw authError;
    },
  });
  await assert.rejects(
    authHost.host.api('GET', '/secure'),
    (err: unknown) => err === authError,
  );
  await assert.rejects(
    authHost.host.pluginApi('GET', '/secure', { raw: true }),
    (err: unknown) => err === authError,
  );
  assert.equal(authHost.toasts.length, 0);
  assert.equal(authHost.host.signal.aborted, false);

  // Caller abort listeners are removed after completion: aborting later does
  // not abort the already-linked request signal.
  const signals: AbortSignal[] = [];
  const captureHost = makeHostHarness({
    request: async (_method, _path, opts) => {
      assert.ok(opts?.signal instanceof AbortSignal);
      signals.push(opts.signal);
      return { data: 'done' };
    },
  });
  const caller = new AbortController();
  assert.equal(await captureHost.host.api('GET', '/done', { signal: caller.signal }), 'done');
  caller.abort(new Error('late abort'));
  await flush();
  assert.equal(signals[0]!.aborted, false);
});

test('contract host: stores shallow-equality boundary and disposal semantics', () => {
  const h = makeHostHarness();
  const sessionEvents: SessionInfo[] = [];
  const themeEvents: Theme[] = [];
  const unsubSession = h.host.session.subscribe((value) => sessionEvents.push(value));
  const unsubTheme = h.host.theme.subscribe((value) => themeEvents.push(value));

  // Same object identity -> no notification.
  const initial = h.host.session.get();
  h.setSession(initial);
  assert.equal(sessionEvents.length, 0);

  // New nested permissions object with identical contents is NOT shallow-equal,
  // so the store must notify (shallow equality is contractually shallow).
  const clonedPermissions = perms(
    { posts: ['read'] },
    { docs: ['read'] },
  );
  const newSession: SessionInfo = {
    ...initial,
    permissions: clonedPermissions,
  };
  h.setSession(newSession);
  assert.equal(sessionEvents.length, 1);
  assert.equal(sessionEvents[0], newSession);
  assert.equal(h.host.session.get(), newSession);

  // Theme same-value dedup and change notification.
  h.setTheme('light');
  assert.equal(themeEvents.length, 0);
  h.setTheme('dark');
  assert.deepEqual(themeEvents, ['dark']);
  assert.equal(h.host.theme.get(), 'dark');

  // Routes subpath search is preserved verbatim (including invalid percent in
  // query, which is not part of the path) and base paths are normalized.
  const normalizedHost = makeHostHarness({ basePath: () => '/foo/bar/' });
  assert.equal(
    normalizedHost.host.routes.plugin.href('/x?q=%ZZ&a=1+2'),
    '/foo/bar/plugins/inbox/x?q=%ZZ&a=1+2',
  );
  assert.equal(
    normalizedHost.host.routes.panel.href('/files?x=%2e'),
    '/foo/bar/files?x=%2e',
  );
  for (const bad of ['/x?a#b', '/x\\y', '/x\u0000y', '/x/./y', '/x/%2e%2e']) {
    assert.throws(
      () => normalizedHost.host.routes.plugin.href(bad),
      (err: unknown) => err instanceof ApiError && err.status === 400,
    );
  }

  // Disposal aborts signal with AbortError, removes subscriptions, is idempotent.
  h.handle.dispose();
  assert.equal(h.host.signal.aborted, true);
  assert.equal((h.host.signal.reason as { name?: string }).name, 'AbortError');
  assert.equal(h.sessionListenerCount(), 0);
  assert.equal(h.themeListenerCount(), 0);
  assert.equal(h.sessionUnsubs, 1);
  assert.equal(h.themeUnsubs, 1);
  h.handle.dispose();
  assert.equal(h.sessionUnsubs, 1);
  assert.equal(h.themeUnsubs, 1);
  unsubSession();
  unsubTheme();
});

test('contract runtime: module validation/matching edges and prototype-safe props', () => {
  const viewFactory: PanelRouteViewFactory = () => ({
    mount() {},
    update() {},
    unmount() {},
  });

  // Explicit `view: undefined` counts as absent; null counts as present and
  // conflicts with load.
  const loadOnly = validatePluginModule({
    default: {
      apiVersion: 1,
      routes: [
        { path: '/lazy', view: undefined, load: async () => viewFactory },
      ],
    },
  } as unknown as { default: PanelClientPluginDefinition });
  assert.equal(typeof loadOnly.routes[0]!.load, 'function');
  assert.throws(
    () =>
      validatePluginModule({
        default: {
          apiVersion: 1,
          routes: [
            { path: '/both', view: null, load: async () => viewFactory },
          ],
        },
      } as unknown as { default: PanelClientPluginDefinition }),
    /exactly one of view or load/,
  );
  assert.throws(
    () =>
      validatePluginModule({
        default: {
          apiVersion: 1,
          routes: [
            { path: '/', view: viewFactory },
            { path: '/', view: viewFactory },
          ],
        },
      }),
    /conflicts/,
  );
  assert.throws(
    () =>
      validatePluginModule({
        default: {
          apiVersion: 1,
          routes: [{ path: '/:__proto__', view: viewFactory }],
        },
      }),
    /invalid route param/,
  );

  // constructor/toString params are valid strict param names and stay own props.
  const protoModule = validatePluginModule({
    default: {
      apiVersion: 1,
      routes: [
        { path: '/:constructor/:toString', view: viewFactory },
        { path: '/files/:id', view: viewFactory },
      ],
    },
  });
  const matched = matchPluginRoutes(protoModule.routes, '/a/b');
  assert.equal(matched.kind, 'matched');
  if (matched.kind === 'matched') {
    assert.equal(Object.getPrototypeOf(matched.params), Object.prototype);
    assert.equal(Object.hasOwn(matched.params, 'constructor'), true);
    assert.equal(Object.hasOwn(matched.params, 'toString'), true);
    assert.equal(matched.params.constructor, 'a');
    assert.equal(matched.params.toString, 'b');
    assert.equal(({} as Record<string, unknown>).constructor, Object);
  }

  // Decode-once: double-encoded dot/percent stay literal; raw dot/empty/tail
  // segments never match.
  const doubleEncodedDot = matchPluginRoutes(protoModule.routes, '/files/%252e%252e');
  assert.equal(doubleEncodedDot.kind, 'matched');
  if (doubleEncodedDot.kind === 'matched') {
    assert.deepEqual(doubleEncodedDot.params, { id: '%2e%2e' });
  }
  assert.equal(matchPluginRoutes(protoModule.routes, '/files/%252F').kind, 'matched');
  assert.equal(matchPluginRoutes(protoModule.routes, '/files/%2e').kind, 'no_match');
  assert.equal(matchPluginRoutes(protoModule.routes, '/files/').kind, 'no_match');
  assert.equal(matchPluginRoutes(protoModule.routes, '/files//x').kind, 'no_match');
  assert.equal(matchPluginRoutes(protoModule.routes, '/nope/../files/x').kind, 'no_match');
  assert.equal(matchPluginRoutes(protoModule.routes, '/files/%ZZ').kind, 'no_match');

  // makeRouteProps drops non-strings and keeps constructor/__proto__ as own data;
  // sameRouteProps ignores key order.
  const props = makeRouteProps(
    Object.fromEntries([
      ['__proto__', 'p'],
      ['constructor', 'c'],
      ['id', '1'],
    ]),
    { a: '1', b: 2 as unknown as string },
  );
  assert.deepEqual(props, {
    params: Object.fromEntries([
      ['__proto__', 'p'],
      ['constructor', 'c'],
      ['id', '1'],
    ]),
    query: { a: '1' },
  });
  assert.equal(Object.hasOwn(props.query, 'b'), false);
  assert.equal(Object.hasOwn(props.params, '__proto__'), true);
  assert.equal(
    sameRouteProps(
      { params: { a: '1', b: '2' }, query: { x: '1' } },
      { params: { b: '2', a: '1' }, query: { x: '1' } },
    ),
    true,
  );
  assert.equal(sameRouteProps(null, null), true);
  assert.equal(sameRouteProps(null, undefined), false);
});

type FakeLink = CssLinkLike & {
  attrs: Record<string, string>;
  removed: number;
  emit(type: 'load' | 'error'): void;
};

test('contract runtime: CSS manager append failure/dispose waiters and module loader clear/retry counts', async () => {
  const warnings: string[] = [];
  const links: FakeLink[] = [];
  let failAppend = true;
  const manager = createCssLinkManager({
    createLink() {
      const listeners: Record<string, Array<() => void>> = {};
      const link: FakeLink = {
        attrs: {},
        removed: 0,
        setAttribute(name, value) {
          this.attrs[name] = value;
        },
        addEventListener(type, listener) {
          (listeners[type] ??= []).push(listener);
        },
        remove() {
          this.removed += 1;
        },
        emit(type) {
          for (const listener of listeners[type] ?? []) listener();
        },
      };
      links.push(link);
      return link;
    },
    appendLink() {
      if (failAppend) throw new Error('append failed');
    },
    warn(message) {
      warnings.push(message);
    },
  });

  await manager.acquire({ href: '/a.css', pluginId: 'a' });
  assert.equal(links.length, 1);
  assert.equal(links[0]!.removed, 1);
  assert.equal(manager.has('/a.css'), false);
  assert.equal(manager.refCount('/a.css'), 0);
  assert.equal(warnings.length, 1);

  // Later append works; two concurrent pending acquires resolve on load and
  // disposal resolves still-pending waiters/removes links.
  failAppend = false;
  const p1 = manager.acquire({ href: '/b.css', pluginId: 'b' });
  const p2 = manager.acquire({ href: '/b.css', pluginId: 'b' });
  assert.equal(manager.refCount('/b.css'), 2);
  links[1]!.emit('load');
  await Promise.all([p1, p2]);
  assert.equal(manager.has('/b.css'), true);

  const pending = manager.acquire({ href: '/c.css', pluginId: 'c' });
  manager.dispose();
  await pending;
  assert.equal(manager.has('/b.css'), false);
  assert.equal(manager.has('/c.css'), false);
  assert.equal(links[1]!.removed, 1);
  assert.equal(links[2]!.removed, 1);
  manager.dispose(); // idempotent
  assert.equal(links[1]!.removed, 1);
  assert.equal(links[2]!.removed, 1);

  // Module loader: validation retries increment cache-bust attempts; clear()
  // resets attempts; retry on cached success does not re-import.
  const urls: string[] = [];
  let allow = false;
  const loader = createPluginModuleLoader(
    async (url) => {
      urls.push(url);
      return { ok: true };
    },
    (mod) => {
      if (!allow) throw new Error('validation failed');
      return mod as { ok: boolean };
    },
  );
  await assert.rejects(loader.load('/v.js'), /validation failed/);
  await assert.rejects(loader.retry('/v.js'), /validation failed/);
  assert.deepEqual(urls, ['/v.js', '/v.js?cms_plugin_retry=1']);
  assert.equal(loader.has('/v.js'), false);

  allow = true;
  const loaded = await loader.retry('/v.js');
  assert.equal(loaded.ok, true);
  assert.deepEqual(urls, [
    '/v.js',
    '/v.js?cms_plugin_retry=1',
    '/v.js?cms_plugin_retry=2',
  ]);
  assert.equal(loader.has('/v.js'), true);
  const cached = await loader.retry('/v.js');
  assert.equal(cached, loaded);
  assert.equal(urls.length, 3);

  loader.clear();
  assert.equal(loader.has('/v.js'), false);
  await loader.load('/v.js');
  assert.equal(urls.at(-1), '/v.js');
});

test('contract runtime: manifest store auth-clear from ready, stale late resolve/error, dispose', async () => {
  let mode: 'ok' | 'auth' | 'error' = 'ok';
  const onChange: Array<{ status: string; count: number; error: string | null }> = [];
  let pendingPromise: Promise<PanelPluginManifest[]> | null = null;
  const captured: { signal?: AbortSignal } = {};
  const controller = createPluginsStoreController({
    load: (s) => {
      captured.signal = s;
      if (mode === 'ok') return Promise.resolve([{ ...manifestFixture(), id: 'first' }]);
      if (mode === 'auth') return Promise.reject(new ApiError(401, 'UNAUTHENTICATED', 'nope'));
      if (pendingPromise !== null) return pendingPromise;
      return Promise.reject(new Error('boom'));
    },
    onChange: (next) =>
      onChange.push({ status: next.status, count: next.plugins.length, error: next.error }),
    isAuthError: (err) => err instanceof ApiError && err.status === 401,
  });

  await controller.load();
  assert.equal(controller.getState().status, 'ready');
  assert.equal(controller.getState().plugins.length, 1);

  // Auth error from ready clears stale plugins and retains no error text.
  mode = 'auth';
  await controller.load();
  assert.deepEqual(controller.getState(), {
    status: 'loading',
    plugins: [],
    error: null,
  });

  // dispose aborts in-flight, ignores late resolution, and blocks further actions.
  mode = 'error';
  const pending = deferred<PanelPluginManifest[]>();
  pendingPromise = pending.promise;
  const inflight = controller.load();
  assert.equal(captured.signal?.aborted, false);
  controller.dispose();
  assert.equal(captured.signal?.aborted, true);
  const stateAtDispose = controller.getState();
  const changesAtDispose = onChange.length;
  pending.resolve([manifestFixture()]);
  await inflight;
  assert.deepEqual(controller.getState(), stateAtDispose);
  assert.equal(onChange.length, changesAtDispose);
  controller.reset();
  await controller.load();
  assert.deepEqual(controller.getState(), stateAtDispose);
  assert.equal(onChange.length, changesAtDispose);
});

function manifestFixture(overrides: Partial<PanelPluginManifest> = {}): PanelPluginManifest {
  return {
    id: 'inbox',
    label: 'Inbox',
    icon: 'mail',
    order: 20,
    route: '/plugins/inbox',
    client: {
      entry: '/admin/assets/plugins/inbox/index.js',
      css: '/admin/assets/plugins/inbox/index.css',
    },
    ...overrides,
  };
}

type FakeView = PanelRouteView & {
  mounts: number;
  updates: PanelRouteProps[];
  unmounts: number;
};

type FakeTarget = {
  pluginId: string;
  appended: number;
  removed: number;
};

function makeControllerHarness(options: {
  routes?: CompiledPanelRoute[];
  load?: (entryUrl: string, opts: { retry: boolean }) => Promise<unknown>;
  cssAcquire?: (input: { href: string; pluginId: string }) => Promise<void>;
  mountBehavior?: (view: FakeView, target: HTMLElement) => void | Promise<void>;
  createHostBehavior?: (pluginId: string) => PluginHostHandle;
  createTargetError?: boolean;
} = {}) {
  const states: PluginActivationState[] = [];
  const cssEvents: string[] = [];
  const hosts: Array<{ pluginId: string; disposed: boolean }> = [];
  const views: FakeView[] = [];
  const targets: FakeTarget[] = [];
  const loadCalls: Array<{ entryUrl: string; retry: boolean }> = [];
  const errors: string[] = [];

  function makeView(): FakeView {
    const view: FakeView = {
      mounts: 0,
      updates: [],
      unmounts: 0,
      mount(target: HTMLElement) {
        view.mounts += 1;
        return options.mountBehavior?.(view, target);
      },
      update(props: PanelRouteProps) {
        view.updates.push(props);
      },
      unmount() {
        view.unmounts += 1;
      },
    };
    views.push(view);
    return view;
  }

  const defaultRoutes = validatePluginModule({
    default: {
      apiVersion: 1,
      routes: [
        { path: '/', view: () => makeView() },
        { path: '/threads/:id', view: () => makeView() },
      ],
    },
  }).routes;
  const routes = options.routes ?? defaultRoutes;
  const validated: ValidatedPluginModule = {
    definition: { apiVersion: 1, routes: [] },
    routes,
  };

  const css = {
    acquire: async (input: { href: string; pluginId: string }) => {
      cssEvents.push(`acquire:${input.href}`);
      await options.cssAcquire?.(input);
    },
    release: (href: string) => {
      cssEvents.push(`release:${href}`);
    },
  };

  const dom = {
    createTarget(pluginId: string): HTMLElement {
      if (options.createTargetError === true) throw new Error('target creation failed');
      const target: FakeTarget = { pluginId, appended: 0, removed: 0 };
      targets.push(target);
      return target as unknown as HTMLElement;
    },
    appendTarget(target: HTMLElement): void {
      (target as unknown as FakeTarget).appended += 1;
    },
    removeTarget(target: HTMLElement): void {
      (target as unknown as FakeTarget).removed += 1;
    },
  };

  const controller = createPluginController({
    css,
    loadPluginModule: async (entryUrl, opts) => {
      loadCalls.push({ entryUrl, retry: opts.retry });
      return options.load ? options.load(entryUrl, opts) : validated;
    },
    createHost: (pluginId) => {
      if (options.createHostBehavior) return options.createHostBehavior(pluginId);
      const entry = { pluginId, disposed: false };
      hosts.push(entry);
      return {
        host: {} as PanelHost,
        dispose() {
          entry.disposed = true;
        },
      };
    },
    dom,
    onStateChange: (next) => {
      states.push(next);
    },
    logError: (message) => {
      errors.push(message);
    },
    logWarn: () => {},
  });

  return {
    controller,
    states,
    cssEvents,
    hosts,
    views,
    targets,
    loadCalls,
    errors,
  };
}

test('contract controller: CSS acquire gating/cancellation, manifest swap, ready->not-found cleanup', async () => {
  const m = manifestFixture();

  // Module import waits for CSS acquire.
  const cssDeferred = deferred();
  const h1 = makeControllerHarness({
    cssAcquire: () => cssDeferred.promise,
  });
  const activation = h1.controller.setRoute({ manifest: m, rest: '', query: {} });
  await flush();
  assert.deepEqual(h1.cssEvents, [`acquire:${m.client.css}`]);
  assert.equal(h1.loadCalls.length, 0);
  assert.equal(h1.views.length, 0);
  cssDeferred.resolve();
  await activation;
  assert.equal(h1.controller.getState().status, 'ready');
  assert.equal(h1.loadCalls.length, 1);
  assert.equal(h1.views.length, 1);

  // Deactivation during pending CSS acquire never imports/mounts and releases CSS.
  const cssDeferred2 = deferred();
  const h2 = makeControllerHarness({
    cssAcquire: () => cssDeferred2.promise,
  });
  const pendingActivation = h2.controller.setRoute({ manifest: m, rest: '', query: {} });
  await flush();
  assert.equal(h2.cssEvents.length, 1);
  await h2.controller.deactivate();
  assert.equal(h2.controller.getState().status, 'idle');
  cssDeferred2.resolve();
  await pendingActivation;
  assert.equal(h2.loadCalls.length, 0);
  assert.equal(h2.hosts.length, 0);
  assert.equal(h2.views.length, 0);
  assert.deepEqual(h2.cssEvents, [
    `acquire:${m.client.css}`,
    `release:${m.client.css}`,
  ]);

  // Same plugin id but changed entry/css manifest tears down and reloads new URLs.
  const h3 = makeControllerHarness();
  const m1 = manifestFixture({
    client: {
      entry: '/admin/assets/plugins/inbox/old.js',
      css: '/admin/assets/plugins/inbox/old.css',
    },
  });
  const m2 = manifestFixture({
    client: {
      entry: '/admin/assets/plugins/inbox/new.js',
      css: '/admin/assets/plugins/inbox/new.css',
    },
  });
  await h3.controller.setRoute({ manifest: m1, rest: '', query: {} });
  await h3.controller.setRoute({ manifest: m2, rest: '', query: {} });
  assert.equal(h3.views[0]!.unmounts, 1);
  assert.equal(h3.hosts[0]!.disposed, true);
  assert.equal(h3.targets[0]!.removed, 1);
  assert.equal(h3.views.length, 2);
  assert.equal(h3.views[1]!.mounts, 1);
  assert.deepEqual(
    h3.loadCalls.map((c) => c.entryUrl),
    [m1.client.entry, m2.client.entry],
  );
  assert.deepEqual(h3.cssEvents, [
    `acquire:${m1.client.css}`,
    `release:${m1.client.css}`,
    `acquire:${m2.client.css}`,
  ]);

  // Ready -> unmatched route cleans old resources and renders not-found.
  const h4 = makeControllerHarness();
  await h4.controller.setRoute({ manifest: m, rest: '/threads/1', query: {} });
  assert.equal(h4.controller.getState().status, 'ready');
  await h4.controller.setRoute({ manifest: m, rest: '/missing', query: {} });
  assert.equal(h4.controller.getState().status, 'not-found');
  assert.equal(h4.views.length, 1);
  assert.equal(h4.views[0]!.unmounts, 1);
  assert.equal(h4.hosts[0]!.disposed, true);
  assert.equal(h4.targets[0]!.removed, 1);
  assert.equal(h4.hosts.length, 1);
  assert.equal(h4.targets.length, 1);
  assert.deepEqual(h4.cssEvents, [
    `acquire:${m.client.css}`,
    `release:${m.client.css}`,
    `acquire:${m.client.css}`,
    `release:${m.client.css}`,
  ]);
});

test('contract controller: queued update back to initial cancels apply; failure injection points', async () => {
  const m = manifestFixture();

  // Pending mount: route props changed twice back to the initial values -> no update.
  const mountGate = deferred();
  let mountStartedResolve: (() => void) | null = null;
  const mountStarted = new Promise<void>((resolve) => {
    mountStartedResolve = resolve;
  });
  const h1 = makeControllerHarness({
    mountBehavior: async () => {
      if (mountStartedResolve !== null) mountStartedResolve();
      await mountGate.promise;
    },
  });
  const activation = h1.controller.setRoute({
    manifest: m,
    rest: '/threads/1',
    query: { tab: 'a' },
  });
  await mountStarted;
  const toTwo = h1.controller.setRoute({
    manifest: m,
    rest: '/threads/2',
    query: { tab: 'b' },
  });
  const backToOne = h1.controller.setRoute({
    manifest: m,
    rest: '/threads/1',
    query: { tab: 'a' },
  });
  mountGate.resolve();
  await Promise.all([activation, toTwo, backToOne]);
  assert.equal(h1.controller.getState().status, 'ready');
  assert.equal(h1.views.length, 1);
  assert.equal(h1.views[0]!.mounts, 1);
  assert.equal(h1.views[0]!.updates.length, 0);
  assert.equal(h1.hosts.length, 1);

  // createHost throws -> view error, CSS released, no target/view.
  const hostFail = makeControllerHarness({
    createHostBehavior: () => {
      throw new Error('host create boom');
    },
  });
  await hostFail.controller.setRoute({ manifest: m, rest: '', query: {} });
  assert.equal(hostFail.controller.getState().status, 'error');
  const hostFailState = hostFail.controller.getState();
  if (hostFailState.status === 'error') {
    assert.equal(hostFailState.phase, 'view');
    assert.match(hostFailState.message, /host create boom/);
  }
  assert.deepEqual(hostFail.cssEvents, [
    `acquire:${m.client.css}`,
    `release:${m.client.css}`,
  ]);
  assert.equal(hostFail.targets.length, 0);

  // createTarget throws after factory -> best-effort unmount + dispose host.
  const targetFail = makeControllerHarness({ createTargetError: true });
  await targetFail.controller.setRoute({ manifest: m, rest: '', query: {} });
  assert.equal(targetFail.controller.getState().status, 'error');
  assert.equal(targetFail.views.length, 1);
  assert.equal(targetFail.views[0]!.unmounts, 1);
  assert.equal(targetFail.hosts.length, 1);
  assert.equal(targetFail.hosts[0]!.disposed, true);
  assert.equal(targetFail.targets.length, 0);

  // Factory returns an invalid view object -> view error + cleanup.
  const invalidViewRoutes = validatePluginModule({
    default: {
      apiVersion: 1,
      routes: [
        {
          path: '/',
          view: () => ({ mount() {}, update() {} }) as unknown as PanelRouteView,
        },
      ],
    },
  }).routes;
  const invalidView = makeControllerHarness({ routes: invalidViewRoutes });
  await invalidView.controller.setRoute({ manifest: m, rest: '', query: {} });
  assert.equal(invalidView.controller.getState().status, 'error');
  const invalidState = invalidView.controller.getState();
  if (invalidState.status === 'error') assert.equal(invalidState.phase, 'view');
  assert.equal(invalidView.hosts[0]!.disposed, true);
  assert.equal(invalidView.targets.length, 0);

  // Lazy route load resolving to a non-function -> view error before host creation.
  const badLazyRoutes = validatePluginModule({
    default: {
      apiVersion: 1,
      routes: [
        {
          path: '/',
          load: async () => null as unknown as PanelRouteViewFactory,
        },
      ],
    },
  }).routes;
  const badLazy = makeControllerHarness({ routes: badLazyRoutes });
  await badLazy.controller.setRoute({ manifest: m, rest: '', query: {} });
  assert.equal(badLazy.controller.getState().status, 'error');
  const badLazyState = badLazy.controller.getState();
  if (badLazyState.status === 'error') {
    assert.equal(badLazyState.phase, 'view');
    assert.match(badLazyState.message, /load\(\)/);
  }
  assert.equal(badLazy.hosts.length, 0);
  assert.deepEqual(badLazy.cssEvents, [
    `acquire:${m.client.css}`,
    `release:${m.client.css}`,
  ]);
});

// ---------------------------------------------------------------------------
// 6. Build helper + asset cache detection edges
// ---------------------------------------------------------------------------

test('contract build: validation rejects directory entries, 33-char ids, bad shared config, bad injected metadata', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'entry.js');
    await writeFiles(dir, { 'entry.js': 'export const ok = true;\n' });
    await mkdir(path.join(dir, 'entry-dir'));
    const outFile = path.join(dir, 'generated.ts');

    await assert.rejects(
      () =>
        buildPluginAssets({
          entries: { dir: path.join(dir, 'entry-dir') },
          outFile,
        }),
      (err: unknown) => {
        assert.ok(isPlainError(err));
        assert.match((err as Error).message, /plugin "dir"/);
        assert.match((err as Error).message, /not a file/);
        return true;
      },
    );

    for (const badId of ['a'.repeat(33), '__proto__', 'constructor_']) {
      await assert.rejects(
        () => buildPluginAssets({ entries: { [badId]: file }, outFile }),
        (err: unknown) => isPlainError(err) && /plugin id/.test((err as Error).message),
      );
    }

    for (const shared of [
      [] as unknown as Record<string, string[]>,
      { '..': ['x'] },
      { 'a/b': ['x'] },
      { group: 'not-array' as unknown as string[] },
      { group: [''] },
      { group: ['   '] },
      { group: ['/abs'] },
      { group: ['../rel'] },
      { group: ['a b'] },
      { group: ['a\\b'] },
      { one: ['pkg'], two: ['pkg'] },
    ]) {
      await assert.rejects(
        () => buildPluginAssets({ entries: {}, outFile, shared } as never),
        (err: unknown) => {
          assert.ok(isPlainError(err));
          assert.match(
            (err as Error).message,
            /options\.shared is no longer supported.*auto-detected/,
          );
          return true;
        },
        `shared ${JSON.stringify(shared)}`,
      );
    }
    for (const sharePanelSvelte of [true, false, undefined]) {
      await assert.rejects(
        () => buildPluginAssets({ entries: {}, outFile, sharePanelSvelte } as never),
        (err: unknown) => {
          assert.ok(isPlainError(err));
          assert.match(
            (err as Error).message,
            /options\.sharePanelSvelte is no longer supported.*auto-detected/,
          );
          return true;
        },
        `sharePanelSvelte ${JSON.stringify(sharePanelSvelte)}`,
      );
    }

    for (const panelRuntime of [
      null,
      { svelte: null },
      { svelte: { version: '   ', specifiers: { svelte: 'assets/shared/svelte/svelte-abcdefgh.js' } } },
      { svelte: { version: '5.61.1', specifiers: [] } },
      { svelte: { version: '5.61.1', specifiers: { '': 'assets/shared/svelte/svelte-abcdefgh.js' } } },
      { svelte: { version: '5.61.1', specifiers: { svelte: '   ' } } },
      { svelte: { version: '5.61.1', specifiers: { react: 'assets/shared/svelte/react-abcdefgh.js' } } },
      { svelte: { version: '5.61.1', specifiers: { svelte: 'assets/shared/react/svelte-abcdefgh.js' } } },
      { svelte: { version: '5.61.1', specifiers: { svelte: 'assets/shared/svelte/bad file.js' } } },
    ]) {
      await assert.rejects(
        () =>
          buildPluginAssets({
            entries: {},
            outFile,
            panelRuntime: panelRuntime as never,
          }),
        (err: unknown) => {
          assert.ok(isPlainError(err));
          assert.match((err as Error).message, /panelRuntime|svelte\.version|specifiers/);
          return true;
        },
        `metadata ${JSON.stringify(panelRuntime)}`,
      );
    }

    const listing = await readdir(dir);
    assert.equal(listing.includes('generated.ts'), false);
  });
});

function allowedAssetKey(key: string): boolean {
  if (key.length === 0 || key.startsWith('/')) return false;
  return key.split('/').every((seg) => {
    if (seg === '' || seg === '.' || seg === '..') return false;
    return /^[A-Za-z0-9._-]+$/.test(seg);
  });
}

function relativeSpecifiers(code: string): string[] {
  const out: string[] = [];
  const fromRe = /\bfrom\s*["']([^"']+)["']/g;
  const importRe = /\bimport\s*["']([^"']+)["']/g;
  const dynamicRe = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
  for (const re of [fromRe, importRe, dynamicRe]) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(code)) !== null) out.push(match[1]!);
  }
  return out;
}

function resolveAssetRelative(fromKey: string, spec: string): string {
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromKey), spec));
}

test('contract build: long plugin id emits hashed self-contained keys, single css, binary fallback, generated module', async () => {
  await withTempDir(async (dir) => {
    const id = `p${'q'.repeat(31)}`;
    assert.equal(id.length, 32);
    await writeFiles(dir, {
      'src/a.css': '.a-only { color: red; }\n',
      'src/b.css': '.b-only { color: blue; }\n',
      'src/lazy.js': 'export const lazyMarker = "lazy-marker-value";\n',
      'src/dep.js': 'import "./b.css";\nexport const depMarker = "dep-marker-value";\n',
      'src/entry.js': [
        'import "./a.css";',
        'import { depMarker } from "./dep.js";',
        'export const marker = depMarker;',
        'export async function loadLazy() {',
        '  const mod = await import("./lazy.js");',
        '  return mod.lazyMarker;',
        '}',
        '',
      ].join('\n'),
    });
    const blobBytes = new Uint8Array([0, 255, 1, 2, 3]);
    const emitBlob: VitePlugin = {
      name: 'emit-unknown-binary',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: `assets/plugins/${id}/blob-abcdef12.bin`,
          source: blobBytes,
        });
      },
    };

    const outDir = path.join(dir, 'generated', 'nested');
    const outFile = path.join(outDir, 'assets.generated.ts');
    await mkdir(outDir, { recursive: true });
    await writeFile(path.join(outDir, 'sibling.txt'), 'keep-me', 'utf8');

    const result = await buildPluginAssets({
      entries: { [id]: path.join(dir, 'src', 'entry.js') },
      outFile,
      vitePlugins: [emitBlob],
    });

    const keys = Object.keys(result.assets).sort();
    assert.ok(keys.length > 0);
    for (const key of keys) {
      assert.equal(allowedAssetKey(key), true, `invalid asset key ${key}`);
      assert.ok(key.startsWith(`assets/plugins/${id}/`), key);
      assert.equal(key.startsWith('assets/shared/'), false);
      const filename = key.slice(key.lastIndexOf('/') + 1);
      assert.match(filename, /-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/, key);
    }

    const client = result.clients[id];
    assert.ok(client);
    assert.ok(result.assets[client.entry]);
    assert.ok(client.css !== undefined);
    assert.ok(result.assets[client.css]);
    assert.equal(result.assets[client.entry]!.contentType, 'text/javascript; charset=utf-8');
    assert.equal(result.assets[client.css]!.contentType, 'text/css; charset=utf-8');

    const cssKeys = keys.filter((key) => key.endsWith('.css'));
    assert.equal(cssKeys.length, 1);
    const cssBody = result.assets[cssKeys[0]!]!.body;
    assert.equal(typeof cssBody, 'string');
    assert.ok((cssBody as string).includes('.a-only'));
    assert.ok((cssBody as string).includes('.b-only'));

    for (const key of keys) {
      if (!key.endsWith('.js')) continue;
      const asset = result.assets[key]!;
      assert.equal(typeof asset.body, 'string');
      const code = asset.body as string;
      const specs = relativeSpecifiers(code);
      for (const spec of specs) {
        assert.ok(
          spec.startsWith('./') || spec.startsWith('../'),
          `bare/absolute import ${JSON.stringify(spec)} in ${key}`,
        );
        const resolved = resolveAssetRelative(key, spec);
        assert.ok(result.assets[resolved], `${key} imports missing asset ${resolved}`);
      }
    }
    const entryBody = result.assets[client.entry]!.body as string;
    assert.match(entryBody, /import\(["'`]\.\/lazy-/);
    assert.equal(entryBody.includes('lazy-marker-value'), false);
    assert.ok(keys.some((key) => key.includes('/lazy-') && key.endsWith('.js')));
    assert.ok(entryBody.includes('dep-marker-value'));

    const blobKey = keys.find((key) => key.endsWith('/blob-abcdef12.bin'));
    assert.ok(blobKey);
    const blobAsset = result.assets[blobKey!]!;
    assert.equal(blobAsset.contentType, 'application/octet-stream');
    assert.ok(blobAsset.body instanceof Uint8Array);
    assert.deepEqual(new Uint8Array(blobAsset.body), blobBytes);

    // Atomic write left only the generated file + untouched sibling.
    assert.deepEqual((await readdir(outDir)).sort(), ['assets.generated.ts', 'sibling.txt']);
    assert.equal(await readFile(path.join(outDir, 'sibling.txt'), 'utf8'), 'keep-me');

    const generatedSource = await readFile(outFile, 'utf8');
    const hostPackageName = (
      JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
        name: string;
      }
    ).name;
    assert.ok(
      generatedSource.startsWith('// AUTO-GENERATED by @ikan/cms/build. Do not edit by hand.\n'),
    );
    assert.ok(
      generatedSource.includes(
        `import type { AssetManifest, PluginClientRef } from '${hostPackageName}';`,
      ),
    );
    const generated = (await import(
      `${pathToFileURL(outFile).href}?contract=${Date.now()}`
    )) as {
      pluginAssets: AssetManifest;
      pluginClients: Record<string, { entry: string; css?: string }>;
    };
    assert.deepEqual(Object.keys(generated.pluginAssets), keys);
    assert.deepEqual(generated.pluginClients, result.clients);
    assert.equal(
      generated.pluginAssets[blobKey!]!.contentType,
      'application/octet-stream',
    );
    assert.ok(generated.pluginAssets[blobKey!]!.body instanceof Uint8Array);

    const handler = createAssetHandler(result.assets, '/foo/bar');
    const servedJs = handler('GET', `/${client.entry}`);
    assert.ok(servedJs);
    assert.equal(servedJs.status, 200);
    assert.equal(servedJs.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(
      servedJs.headers.get('cache-control'),
      'public, max-age=31536000, immutable',
    );
    const servedBlob = handler('HEAD', `/${blobKey}`);
    assert.ok(servedBlob);
    assert.equal(servedBlob.status, 200);
    assert.equal(servedBlob.headers.get('content-type'), 'application/octet-stream');
    assert.equal(await servedBlob.text(), '');
    assert.equal(servedBlob.headers.get('content-length'), String(blobBytes.byteLength));
  });
});

test('contract build: auto-shared chunks use relative imports and unused packages emit nothing', async () => {
  await withTempDir(async (dir) => {
    await writeFiles(dir, {
      'node_modules/sharedlib/package.json': JSON.stringify({
        name: 'sharedlib',
        version: '1.0.0',
        type: 'module',
        exports: { '.': './index.js' },
      }),
      'node_modules/sharedlib/index.js':
        'export const sharedMarker = "contract-shared-marker";\n',
      'src/a.js':
        'import { sharedMarker } from "sharedlib";\nexport const a = sharedMarker;\n',
      'src/b.js':
        'import { sharedMarker } from "sharedlib";\nexport default function b() { return sharedMarker; }\n',
    });

    const result = await buildPluginAssets({
      entries: {
        a: path.join(dir, 'src', 'a.js'),
        b: path.join(dir, 'src', 'b.js'),
      },
      outFile: path.join(dir, 'out', 'generated.ts'),
    });

    const keys = Object.keys(result.assets).sort();
    for (const key of keys) {
      assert.equal(allowedAssetKey(key), true, key);
    }
    const sharedKeys = keys.filter((key) => key.startsWith('assets/shared/'));
    assert.equal(sharedKeys.length, 1, sharedKeys.join(', '));
    assert.match(
      sharedKeys[0]!,
      /^assets\/shared\/auto\/sharedlib-1\.0\.0-[A-Za-z0-9_-]{8}\.js$/,
    );
    assert.equal(sharedKeys.some((key) => key.includes('unusedlib')), false);
    const sharedBody = result.assets[sharedKeys[0]!]!.body as string;
    assert.ok(sharedBody.includes('contract-shared-marker'));
    for (const spec of relativeSpecifiers(sharedBody)) {
      assert.ok(spec.startsWith('./') || spec.startsWith('../'), spec);
    }

    const sharedBase = path.posix.basename(sharedKeys[0]!);
    for (const id of ['a', 'b']) {
      const client = result.clients[id];
      assert.ok(client);
      assert.equal(client.css, undefined);
      assert.equal(Object.hasOwn(client, 'css'), false);
      const entryKey = client.entry;
      assert.ok(entryKey.startsWith(`assets/plugins/${id}/`));
      const entryBody = result.assets[entryKey]!.body as string;
      const specs = relativeSpecifiers(entryBody);
      assert.ok(
        specs.some((spec) => spec.endsWith(`shared/auto/${sharedBase}`)),
        `${id} should import shared chunk relatively`,
      );
      for (const spec of specs) {
        assert.ok(spec.startsWith('./') || spec.startsWith('../'), spec);
        assert.ok(result.assets[resolveAssetRelative(entryKey, spec)], spec);
      }
      assert.equal(entryBody.includes('contract-shared-marker'), false);
    }
  });
});

test('contract permissions: sparse anyOf/allOf arrays are rejected as invalid expressions', () => {
  // Contract §4.2: anyOf/allOf must be non-empty arrays of requirements.
  // A sparse array has length > 0 but no requirement elements; it must not
  // validate and must not silently behave as an empty/always-true combinator.
  assert.throws(
    () => validatePermissionExpr({ anyOf: new Array(1) }, 'f'),
    /invalid permission expression/,
  );
  assert.throws(
    () => validatePermissionExpr({ allOf: new Array(1) }, 'f'),
    /invalid permission expression/,
  );
});

test('contract assets: 32-char plugin id and long shared dirs keep unhashed files revalidated', async () => {
  const id = `p${'q'.repeat(31)}`;
  const group = `g${'h'.repeat(31)}`;
  const assets: AssetManifest = {
    [`assets/plugins/${id}/index.js`]: { body: 'js', contentType: 'text/javascript' },
    [`assets/plugins/${id}/nested/deep/style.css`]: { body: 'css', contentType: 'text/css' },
    [`assets/plugins/${id}/index-abcdef12.js`]: { body: 'js', contentType: 'text/javascript' },
    [`assets/shared/${group}/runtime.js`]: { body: 'js', contentType: 'text/javascript' },
    [`assets/shared/${group}/runtime-12345678.js`]: { body: 'js', contentType: 'text/javascript' },
  };
  const handler = createAssetHandler(assets, '/foo/bar');

  for (const key of [
    `assets/plugins/${id}/index.js`,
    `assets/plugins/${id}/nested/deep/style.css`,
    `assets/shared/${group}/runtime.js`,
  ]) {
    const res = handler('GET', `/${key}`);
    assert.ok(res, key);
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get('cache-control'),
      'public, max-age=0, must-revalidate',
      key,
    );
  }
  for (const key of [
    `assets/plugins/${id}/index-abcdef12.js`,
    `assets/shared/${group}/runtime-12345678.js`,
  ]) {
    const res = handler('GET', `/${key}`);
    assert.ok(res, key);
    assert.equal(
      res.headers.get('cache-control'),
      'public, max-age=31536000, immutable',
      key,
    );
  }
});
