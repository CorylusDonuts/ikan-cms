import test from 'node:test';
import assert from 'node:assert/strict';

import { HttpError } from '../src/errors.ts';
import type { ErrorCode } from '../src/errors.ts';
import { compileRoutePath } from '../src/routing.ts';
import { createPluginRegistry } from '../src/plugins/registry.ts';
import type {
  PluginRegistry,
  RegisteredPlugin,
  RegisteredRoute,
} from '../src/plugins/registry.ts';
import { createPluginRoutes } from '../src/http/routes/plugins.ts';
import { matchRoute } from '../src/http/router.ts';
import type { RequestContext, RouteDef } from '../src/http/router.ts';
import { createVersionRegistry } from '../src/core/versions.ts';
import type { HookRegistry } from '../src/core/hooks.ts';
import { createSchemaService } from '../src/core/schema/service.ts';
import type { SchemaService } from '../src/core/schema/service.ts';
import { createRowsService } from '../src/core/rows-service.ts';
import type { RowsService } from '../src/core/rows-service.ts';
import { createFileService } from '../src/files/service.ts';
import type { FileService } from '../src/files/service.ts';
import { makeBlob, makeDb } from './helpers/index.ts';
import type {
  AssetManifest,
  Caller,
  Hook,
  PermissionExpr,
  PluginApi,
  PluginDefinition,
  PluginPanelMeta,
  RolePermissions,
  Row,
  SelectQuery,
  TableSpec,
} from '../src/types.ts';

const FULL_PERMISSIONS: RolePermissions = {
  tables: { '*': ['read', 'write', 'delete'] },
  folders: { '*': ['read', 'write', 'delete'] },
};

function panelCaller(overrides: Partial<Caller> = {}): Caller {
  return {
    username: 'alice',
    role: 'editor',
    system: false,
    panel: true,
    permissions: FULL_PERMISSIONS,
    ...overrides,
  };
}

function perms(
  tables: RolePermissions['tables'] = {},
  folders: RolePermissions['folders'] = {},
): RolePermissions {
  return { tables, folders };
}

function asset(id: string, opts: { css?: boolean } = {}): AssetManifest {
  const out: AssetManifest = {
    [`assets/plugins/${id}/index-abc.js`]: {
      body: `export default ${JSON.stringify({ id })}`,
      contentType: 'text/javascript; charset=utf-8',
    },
  };
  if (opts.css !== false) {
    out[`assets/plugins/${id}/index-def.css`] = {
      body: '.plugin-root{}',
      contentType: 'text/css; charset=utf-8',
    };
  }
  return out;
}

function mergeAssets(...parts: AssetManifest[]): AssetManifest {
  return Object.assign({}, ...parts);
}

function panelDef(
  id: string,
  panel: PluginPanelMeta,
  opts: {
    requires?: PermissionExpr;
    css?: boolean;
    setup?: (api: PluginApi) => void;
  } = {},
): PluginDefinition {
  const def: PluginDefinition = {
    id,
    panel,
    client:
      opts.css === false
        ? { entry: `assets/plugins/${id}/index-abc.js` }
        : {
            entry: `assets/plugins/${id}/index-abc.js`,
            css: `assets/plugins/${id}/index-def.css`,
          },
    setup: opts.setup ?? (() => {}),
  };
  if (opts.requires !== undefined) def.requires = opts.requires;
  return def;
}

type TestServices = {
  sql: ReturnType<typeof makeDb>;
  rows: RowsService;
  files: FileService;
  schema: SchemaService;
};

function makeServices(hooks?: HookRegistry): TestServices {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const schema = createSchemaService({ sql, versions, hooks });
  const files = createFileService({ blob: makeBlob(), hooks });
  const rows = createRowsService({ sql, schema, versions, cache: null, hooks });
  return { sql, rows, files, schema };
}

function makeEnv(
  plugins: PluginDefinition[] | undefined,
  opts: {
    assets?: AssetManifest;
    basePath?: string;
    hooks?: HookRegistry;
  } = {},
): { registry: PluginRegistry; routes: RouteDef[]; services: TestServices } {
  const services = makeServices(opts.hooks);
  const registry = createPluginRegistry(plugins, {
    assets: opts.assets ?? {},
    basePath: opts.basePath ?? '/admin',
  });
  const routes = createPluginRoutes(registry, services);
  return { registry, routes, services };
}

function findRoute(routes: RouteDef[], method: string, segments: string[]): RouteDef {
  const found = routes.find(
    (route) => route.method === method && route.segments.join('/') === segments.join('/'),
  );
  assert.ok(found, `expected route ${method} ${segments.join('/')}`);
  return found;
}

type CallOptions = {
  search?: string;
  urlPath?: string;
};

async function callMatched(
  routes: RouteDef[],
  method: string,
  apiPath: string,
  caller: Caller,
  opts: CallOptions = {},
): Promise<Response> {
  const match = matchRoute(routes, method, apiPath);
  assert.equal(match.kind, 'matched', `expected matched route for ${method} ${apiPath}`);
  if (match.kind !== 'matched') throw new Error('unreachable');

  const url = new URL(
    `http://localhost${opts.urlPath ?? `/admin/api/${apiPath}`}${opts.search ?? ''}`,
  );
  const request = new Request(url, { method });
  const ctx: RequestContext = {
    request,
    url,
    params: match.params,
    query: url.searchParams,
    caller,
  };
  return await match.route.handler(ctx);
}

async function expectHttpError(
  fn: () => Promise<Response> | Response,
  status: number,
  code: ErrorCode,
  message?: string,
): Promise<HttpError> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof HttpError, `expected HttpError, got ${String(caught)}`);
  assert.equal(caught.status, status);
  assert.equal(caught.code, code);
  if (message !== undefined) assert.equal(caught.message, message);
  return caught;
}

function assertJsonHeaders(res: Response): void {
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
}

async function expectErrorResponse(
  res: Response,
  status: number,
  code: string,
  message: string,
): Promise<void> {
  assert.equal(res.status, status);
  assertJsonHeaders(res);
  const body = (await res.json()) as Record<string, any>;
  assert.deepEqual(Object.keys(body).sort(), ['error']);
  assert.deepEqual(Object.keys(body.error).sort(), ['code', 'message']);
  assert.equal(body.error.code, code);
  assert.equal(body.error.message, message);
}

async function expectMaskedInternal(res: Response, forbidden: string[] = []): Promise<void> {
  assert.equal(res.status, 500);
  assertJsonHeaders(res);
  const text = await res.text();
  assert.equal(text, '{"error":{"code":"INTERNAL","message":"Internal error"}}');
  for (const detail of forbidden) {
    assert.equal(text.includes(detail), false, `response leaked ${JSON.stringify(detail)}`);
  }
}

const POSTS_SPEC: TableSpec = {
  name: 'posts',
  columns: [
    { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
    { name: 'title', type: 'TEXT', notNull: true },
  ],
};

const SECRETS_SPEC: TableSpec = {
  name: 'secrets',
  columns: [{ name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true }],
};

// ---------------------------------------------------------------------------
// Manifest route
// ---------------------------------------------------------------------------

test('plugin routes: manifest route filtering, sorting, URL fields, and leak-free envelope', async () => {
  const assets = mergeAssets(
    asset('first'),
    asset('beta'),
    asset('alpha', { css: false }),
    asset('zebra'),
    asset('combo'),
  );

  const plugins: PluginDefinition[] = [
    panelDef(
      'first',
      { label: '  Zed  ', icon: 'mail', order: 1 },
      {
        requires: { table: 'posts', action: 'read' },
        setup(api) {
          api.route('GET', '/ping', () => ({ ok: true }));
        },
      },
    ),
    panelDef(
      'beta',
      { label: 'Alpha', order: 20 },
      { requires: { folder: 'docs/', action: 'write' } },
    ),
    panelDef('alpha', { label: 'Same', order: 20 }, { css: false }),
    panelDef('zebra', { label: 'Same', order: 20 }),
    panelDef(
      'combo',
      { label: 'Combo', order: 30 },
      {
        requires: {
          allOf: [
            { table: 'posts', action: 'read' },
            { folder: 'docs/', action: 'write' },
          ],
        },
      },
    ),
    { id: 'serveronly', setup() {} },
  ];

  const { routes } = makeEnv(plugins, { assets });
  const manifestRoute = findRoute(routes, 'GET', ['plugins']);
  assert.deepEqual(manifestRoute.segments, ['plugins']);
  assert.equal(routes.filter((route) => route.segments.join('/') === 'plugins').length, 1);

  const limited = panelCaller({
    permissions: perms({ posts: ['read'] }, {}),
  });
  const res = await callMatched(routes, 'GET', 'plugins', limited);
  assert.equal(res.status, 200);
  assertJsonHeaders(res);
  const body = (await res.json()) as { data: Array<Record<string, any>> };
  assert.deepEqual(Object.keys(body), ['data']);
  assert.deepEqual(
    body.data.map((manifest) => manifest.id),
    ['first', 'alpha', 'zebra'],
  );

  assert.deepEqual(body.data[0], {
    id: 'first',
    label: 'Zed',
    icon: 'mail',
    order: 1,
    route: '/plugins/first',
    client: {
      entry: '/admin/assets/plugins/first/index-abc.js',
      css: '/admin/assets/plugins/first/index-def.css',
    },
  });
  assert.deepEqual(body.data[1], {
    id: 'alpha',
    label: 'Same',
    icon: null,
    order: 20,
    route: '/plugins/alpha',
    client: {
      entry: '/admin/assets/plugins/alpha/index-abc.js',
      css: null,
    },
  });

  for (const manifest of body.data) {
    assert.deepEqual(
      Object.keys(manifest).sort(),
      ['client', 'icon', 'id', 'label', 'order', 'route'],
    );
    assert.deepEqual(Object.keys(manifest.client).sort(), ['css', 'entry']);
    assert.equal(Object.hasOwn(manifest, 'requires'), false);
    assert.equal(Object.hasOwn(manifest, 'routes'), false);
    assert.equal(Object.hasOwn(manifest, 'hooks'), false);
    assert.equal(Object.hasOwn(manifest.client, 'entryKey'), false);
    assert.equal(Object.hasOwn(manifest.client, 'cssKey'), false);
  }

  // Full permissions see every panel plugin in order/label/id order.
  const full = await callMatched(routes, 'GET', 'plugins', panelCaller());
  const fullBody = (await full.json()) as { data: Array<{ id: string }> };
  assert.deepEqual(
    fullBody.data.map((manifest) => manifest.id),
    ['first', 'beta', 'alpha', 'zebra', 'combo'],
  );

  // Caller with both required permissions sees combo too.
  const combo = await callMatched(
    routes,
    'GET',
    'plugins',
    panelCaller({
      permissions: perms({ posts: ['read'] }, { 'docs/': ['write'] }),
    }),
  );
  const comboBody = (await combo.json()) as { data: Array<{ id: string }> };
  assert.deepEqual(
    comboBody.data.map((manifest) => manifest.id),
    ['first', 'beta', 'alpha', 'zebra', 'combo'],
  );

  // Leak check on the full serialized response.
  const rawText = JSON.stringify(fullBody);
  for (const forbidden of [
    '"requires"',
    '"routes"',
    '"hooks"',
    '"entryKey"',
    '"cssKey"',
    '"setup"',
  ]) {
    assert.equal(rawText.includes(forbidden), false, `manifest leaked ${forbidden}`);
  }

  // Base path '/' URL construction.
  const rootEnv = makeEnv([panelDef('root', { label: 'Root' })], {
    assets: asset('root'),
    basePath: '/',
  });
  const rootRes = await callMatched(rootEnv.routes, 'GET', 'plugins', panelCaller());
  const rootBody = (await rootRes.json()) as { data: Array<Record<string, any>> };
  assert.deepEqual(rootBody.data[0]!.client, {
    entry: '/assets/plugins/root/index-abc.js',
    css: '/assets/plugins/root/index-def.css',
  });
});

test('plugin routes: manifest auth 401 for missing/empty username and 403 for non-panel', async () => {
  const { routes } = makeEnv([], { assets: {} });
  const manifestRoute = findRoute(routes, 'GET', ['plugins']);
  const call = (callerValue: Caller) =>
    manifestRoute.handler({
      request: new Request('http://localhost/admin/api/plugins'),
      url: new URL('http://localhost/admin/api/plugins'),
      params: {},
      query: new URLSearchParams(),
      caller: callerValue,
    });

  await expectHttpError(
    () => call(panelCaller({ username: null })),
    401,
    'UNAUTHENTICATED',
    'Authentication required',
  );
  await expectHttpError(
    () => call(panelCaller({ username: '' })),
    401,
    'UNAUTHENTICATED',
    'Authentication required',
  );
  await expectHttpError(
    () => call(panelCaller({ username: null, system: true, panel: true })),
    401,
    'UNAUTHENTICATED',
    'Authentication required',
  );
  await expectHttpError(
    () => call(panelCaller({ panel: false })),
    403,
    'FORBIDDEN',
    'forbidden',
  );
  const noPanel = panelCaller();
  delete noPanel.panel;
  await expectHttpError(() => call(noPanel), 403, 'FORBIDDEN', 'forbidden');

  const ok = await call(panelCaller());
  assert.equal(ok.status, 200);
});

// ---------------------------------------------------------------------------
// Plugin API handler normalization and error mapping
// ---------------------------------------------------------------------------

test('plugin routes: handler results normalize to json envelopes and Responses pass through', async () => {
  const rawResponse = new Response('raw body', {
    status: 201,
    headers: { 'content-type': 'text/plain', 'x-custom': 'yes' },
  });

  const plugin: PluginDefinition = {
    id: 'norm',
    setup(api) {
      api.route('GET', '/value', () => ({ ok: true, n: 1 }));
      api.route('GET', '/null', () => null);
      api.route('GET', '/undefined', () => undefined);
      api.route('GET', '/false', () => false);
      api.route('GET', '/zero', () => 0);
      api.route('GET', '/empty', () => '');
      api.route('GET', '/response', () => rawResponse);
      api.route('GET', '/http-error', () => {
        throw new HttpError(409, 'CONFLICT', 'conflict message');
      });
      api.route('GET', '/http-reject', async () => {
        throw new HttpError(400, 'VALIDATION', 'bad input');
      });
      api.route('GET', '/unknown', () => {
        throw new Error('secret stack detail');
      });
      api.route('GET', '/reject', () =>
        Promise.reject(new TypeError('secret rejection detail')),
      );
      api.route('GET', '/string-throw', () => {
        throw 'secret string detail';
      });
      api.route('GET', '/circular', () => {
        const value: Record<string, unknown> = {};
        value.self = value;
        return value;
      });
      api.route('GET', '/bigint', () => ({ big: 1n }));
    },
  };

  const { routes } = makeEnv([plugin], { assets: {} });
  const caller = panelCaller();

  const value = await callMatched(routes, 'GET', 'plugins/norm/value', caller);
  assert.equal(value.status, 200);
  assertJsonHeaders(value);
  assert.deepEqual(await value.json(), { data: { ok: true, n: 1 } });

  for (const [path, expected] of [
    ['null', null],
    ['undefined', null],
    ['false', false],
    ['zero', 0],
    ['empty', ''],
  ] as const) {
    const res = await callMatched(routes, 'GET', `plugins/norm/${path}`, caller);
    assert.equal(res.status, 200);
    assertJsonHeaders(res);
    assert.deepEqual(await res.json(), { data: expected });
  }

  const raw = await callMatched(routes, 'GET', 'plugins/norm/response', caller);
  assert.equal(raw, rawResponse);
  assert.equal(raw.status, 201);
  assert.equal(raw.headers.get('content-type'), 'text/plain');
  assert.equal(raw.headers.get('x-custom'), 'yes');
  assert.equal(await raw.text(), 'raw body');

  const httpError = await callMatched(routes, 'GET', 'plugins/norm/http-error', caller);
  await expectErrorResponse(httpError, 409, 'CONFLICT', 'conflict message');

  const httpReject = await callMatched(routes, 'GET', 'plugins/norm/http-reject', caller);
  await expectErrorResponse(httpReject, 400, 'VALIDATION', 'bad input');

  for (const path of ['unknown', 'reject', 'string-throw', 'circular', 'bigint']) {
    const res = await callMatched(routes, 'GET', `plugins/norm/${path}`, caller);
    await expectMaskedInternal(res, [
      'secret',
      'stack',
      'TypeError',
      'big',
      'circular',
    ]);
  }
});

test('plugin routes: HEAD responses strip bodies while preserving status, headers, and content-length', async () => {
  let plainCalls = 0;
  const plugin: PluginDefinition = {
    id: 'headtest',
    setup(api) {
      api.route('HEAD', '/plain', () => {
        plainCalls += 1;
        return { ok: true };
      });
      api.route(
        'HEAD',
        '/raw',
        () =>
          new Response('raw body', {
            status: 200,
            statusText: 'Raw OK',
            headers: {
              'content-type': 'text/plain',
              'content-length': '8',
              'x-raw': 'yes',
            },
          }),
      );
      api.route(
        'HEAD',
        '/created',
        () =>
          new Response('ignored', {
            status: 201,
            headers: { 'x-status': '201' },
          }),
      );
      api.route('HEAD', '/http-error', () => {
        throw new HttpError(409, 'CONFLICT', 'conflict message');
      });
      api.route('HEAD', '/unknown', () => {
        throw new Error('secret head failure');
      });
    },
  };

  const { routes } = makeEnv([plugin], { assets: {} });
  const caller = panelCaller();

  const plain = await callMatched(routes, 'HEAD', 'plugins/headtest/plain', caller);
  assert.equal(plain.status, 200);
  assert.equal(plainCalls, 1);
  assert.equal(plain.body, null);
  assert.equal(await plain.text(), '');
  assert.equal(plain.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(plain.headers.get('cache-control'), 'no-store');

  const raw = await callMatched(routes, 'HEAD', 'plugins/headtest/raw', caller);
  assert.equal(raw.status, 200);
  assert.equal(raw.statusText, 'Raw OK');
  assert.equal(raw.body, null);
  assert.equal(await raw.text(), '');
  assert.equal(raw.headers.get('content-type'), 'text/plain');
  assert.equal(raw.headers.get('content-length'), '8');
  assert.equal(raw.headers.get('x-raw'), 'yes');

  const created = await callMatched(routes, 'HEAD', 'plugins/headtest/created', caller);
  assert.equal(created.status, 201);
  assert.equal(created.body, null);
  assert.equal(await created.text(), '');
  assert.equal(created.headers.get('x-status'), '201');

  const httpError = await callMatched(
    routes,
    'HEAD',
    'plugins/headtest/http-error',
    caller,
  );
  assert.equal(httpError.status, 409);
  assert.equal(httpError.body, null);
  assert.equal(await httpError.text(), '');
  assert.equal(httpError.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(httpError.headers.get('cache-control'), 'no-store');

  const unknown = await callMatched(
    routes,
    'HEAD',
    'plugins/headtest/unknown',
    caller,
  );
  assert.equal(unknown.status, 500);
  assert.equal(unknown.body, null);
  assert.equal(await unknown.text(), '');
  assert.equal(unknown.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(unknown.headers.get('cache-control'), 'no-store');
});

// ---------------------------------------------------------------------------
// Auth, requires, route require, unknown plugin, ordering
// ---------------------------------------------------------------------------

test('plugin routes: auth, plugin requires, route require expressions, and handler guard order', async () => {
  let openCalls = 0;
  let requiredCalls = 0;
  let anyCalls = 0;
  let allCalls = 0;

  const plugins: PluginDefinition[] = [
    {
      id: 'open',
      setup(api) {
        api.route('GET', '/ping', () => {
          openCalls += 1;
          return { ok: true };
        });
      },
    },
    {
      id: 'reqplugin',
      requires: { table: 'posts', action: 'read' },
      setup(api) {
        api.route(
          'GET',
          '/action',
          () => {
            requiredCalls += 1;
            return { ok: true };
          },
          { require: { folder: 'docs/', action: 'write' } },
        );
      },
    },
    {
      id: 'expr',
      setup(api) {
        api.route(
          'GET',
          '/any',
          () => {
            anyCalls += 1;
            return { route: 'any' };
          },
          {
            require: {
              anyOf: [
                { table: 'a', action: 'read' },
                { table: 'b', action: 'read' },
              ],
            },
          },
        );
        api.route(
          'GET',
          '/all',
          () => {
            allCalls += 1;
            return { route: 'all' };
          },
          {
            require: {
              allOf: [
                { table: 'a', action: 'read' },
                { folder: 'docs/', action: 'write' },
              ],
            },
          },
        );
      },
    },
  ];

  const { routes } = makeEnv(plugins, { assets: {} });
  const openRoute = findRoute(routes, 'GET', ['plugins', 'open', 'ping']);
  assert.deepEqual(openRoute.segments, ['plugins', 'open', 'ping']);

  // Auth guards run before the handler for plugin routes too.
  await expectHttpError(
    () => callMatched(routes, 'GET', 'plugins/open/ping', panelCaller({ username: null })),
    401,
    'UNAUTHENTICATED',
    'Authentication required',
  );
  await expectHttpError(
    () => callMatched(routes, 'GET', 'plugins/open/ping', panelCaller({ panel: false })),
    403,
    'FORBIDDEN',
    'forbidden',
  );
  assert.equal(openCalls, 0);

  const open = await callMatched(routes, 'GET', 'plugins/open/ping', panelCaller());
  assert.equal(open.status, 200);
  assert.deepEqual(await open.json(), { data: { ok: true } });
  assert.equal(openCalls, 1);

  // Plugin requires check happens before route require and handler.
  await expectHttpError(
    () => callMatched(routes, 'GET', 'plugins/open/ping', panelCaller({ username: '' })),
    401,
    'UNAUTHENTICATED',
    'Authentication required',
  );
  await expectHttpError(
    () =>
      callMatched(
        routes,
        'GET',
        'plugins/reqplugin/action',
        panelCaller({ username: null }),
      ),
    401,
    'UNAUTHENTICATED',
    'Authentication required',
  );
  await expectHttpError(
    () =>
      callMatched(
        routes,
        'GET',
        'plugins/reqplugin/action',
        panelCaller({ panel: false }),
      ),
    403,
    'FORBIDDEN',
    'forbidden',
  );
  await expectHttpError(
    () =>
      callMatched(
        routes,
        'GET',
        'plugins/reqplugin/action',
        panelCaller({ permissions: perms() }),
      ),
    403,
    'FORBIDDEN',
    'forbidden',
  );
  assert.equal(requiredCalls, 0);

  // Plugin requires passes, route require fails.
  await expectHttpError(
    () =>
      callMatched(
        routes,
        'GET',
        'plugins/reqplugin/action',
        panelCaller({ permissions: perms({ posts: ['read'] }, {}) }),
      ),
    403,
    'FORBIDDEN',
    'forbidden',
  );
  assert.equal(requiredCalls, 0);

  const allowed = await callMatched(
    routes,
    'GET',
    'plugins/reqplugin/action',
    panelCaller({ permissions: perms({ posts: ['read'] }, { 'docs/': ['write'] }) }),
  );
  assert.equal(allowed.status, 200);
  assert.deepEqual(await allowed.json(), { data: { ok: true } });
  assert.equal(requiredCalls, 1);

  // anyOf / allOf expressions at route level.
  const anyPass = await callMatched(
    routes,
    'GET',
    'plugins/expr/any',
    panelCaller({ permissions: perms({ b: ['read'] }, {}) }),
  );
  assert.equal(anyPass.status, 200);
  assert.equal(anyCalls, 1);

  await expectHttpError(
    () =>
      callMatched(
        routes,
        'GET',
        'plugins/expr/any',
        panelCaller({ permissions: perms({ a: ['write'] }, {}) }),
      ),
    403,
    'FORBIDDEN',
    'forbidden',
  );
  assert.equal(anyCalls, 1);

  const allPass = await callMatched(
    routes,
    'GET',
    'plugins/expr/all',
    panelCaller({ permissions: perms({ a: ['read'] }, { 'docs/': ['write'] }) }),
  );
  assert.equal(allPass.status, 200);
  assert.equal(allCalls, 1);

  await expectHttpError(
    () =>
      callMatched(
        routes,
        'GET',
        'plugins/expr/all',
        panelCaller({ permissions: perms({ a: ['read'] }, {}) }),
      ),
    403,
    'FORBIDDEN',
    'forbidden',
  );
  assert.equal(allCalls, 1);
});

test('plugin routes: unknown plugin 404, static-first ordering, and encoded/decode-once params', async () => {
  let ghostHandlerCalls = 0;
  const ghostRoute: RegisteredRoute = {
    pluginId: 'ghost',
    method: 'GET',
    path: '/plugins/ghost/x',
    pattern: compileRoutePath('/plugins/ghost/x'),
    handler: () => {
      ghostHandlerCalls += 1;
      return { nope: true };
    },
    require: null,
  };
  const ghostRegistry: PluginRegistry = {
    list: () => [],
    get: () => undefined,
    hooks: () => [],
    routes: () => [ghostRoute],
    manifestsFor: () => [],
  };
  const ghostServices = makeServices();
  const ghostRoutes = createPluginRoutes(ghostRegistry, ghostServices);
  await expectHttpError(
    () => callMatched(ghostRoutes, 'GET', 'plugins/ghost/x', panelCaller()),
    404,
    'NOT_FOUND',
    'not found',
  );
  assert.equal(ghostHandlerCalls, 0);

  const paramRoute: RegisteredRoute = {
    pluginId: 'order',
    method: 'GET',
    path: '/plugins/order/threads/:id',
    pattern: compileRoutePath('/plugins/order/threads/:id'),
    handler: (ctx) => ({ kind: 'param', params: ctx.params }),
    require: null,
  };
  const staticRoute: RegisteredRoute = {
    pluginId: 'order',
    method: 'GET',
    path: '/plugins/order/threads/summary',
    pattern: compileRoutePath('/plugins/order/threads/summary'),
    handler: () => ({ kind: 'static' }),
    require: null,
  };
  const orderPlugin: RegisteredPlugin = {
    id: 'order',
    panel: null,
    requires: null,
    client: null,
    routes: [paramRoute, staticRoute],
    hooks: [],
  };
  const orderRegistry: PluginRegistry = {
    list: () => [orderPlugin],
    get: (id) => (id === 'order' ? orderPlugin : undefined),
    hooks: () => [],
    // Intentionally declaration order param-before-static; createPluginRoutes
    // must sort static-first.
    routes: () => [paramRoute, staticRoute],
    manifestsFor: () => [],
  };
  const orderRoutes = createPluginRoutes(orderRegistry, makeServices());
  assert.deepEqual(
    orderRoutes.map((route) => `${route.method} ${route.segments.join('/')}`),
    [
      'GET plugins',
      'GET plugins/order/threads/summary',
      'GET plugins/order/threads/:id',
    ],
  );

  const staticRes = await callMatched(
    orderRoutes,
    'GET',
    'plugins/order/threads/summary',
    panelCaller(),
  );
  assert.equal(staticRes.status, 200);
  assert.deepEqual(await staticRes.json(), { data: { kind: 'static' } });

  const paramRes = await callMatched(
    orderRoutes,
    'GET',
    'plugins/order/threads/a%2Fb',
    panelCaller(),
  );
  assert.equal(paramRes.status, 200);
  assert.deepEqual(await paramRes.json(), { data: { kind: 'param', params: { id: 'a/b' } } });

  const doubleEncoded = await callMatched(
    orderRoutes,
    'GET',
    'plugins/order/threads/a%252Fb',
    panelCaller(),
  );
  assert.deepEqual(await doubleEncoded.json(), {
    data: { kind: 'param', params: { id: 'a%2Fb' } },
  });
});

// ---------------------------------------------------------------------------
// Request scope / bound services through the route wrapper
// ---------------------------------------------------------------------------

test('plugin routes: wrapper builds request-scoped context with bound services and require', async () => {
  const scopePlugin: PluginDefinition = {
    id: 'scope',
    setup(api) {
      const rowQuery: SelectQuery = {
        filter: null,
        select: null,
        sort: [],
        limit: 10,
        offset: 0,
      };
      api.route('GET', '/ctx/:id', (ctx) => ({
        keys: Object.keys(ctx).sort(),
        params: ctx.params,
        queryEntries: [...ctx.query.entries()],
        queryX: ctx.query.get('x'),
        session: ctx.session,
        requestUrl: ctx.request.url,
        urlPathname: ctx.url.pathname,
        isRequest: ctx.request instanceof Request,
        isUrl: ctx.url instanceof URL,
        bound: {
          rows: allFunctions(ctx.rows, [
            'select',
            'selectWithAggregates',
            'insert',
            'update',
            'delete',
          ]),
          files: allFunctions(ctx.files, [
            'head',
            'get',
            'put',
            'delete',
            'move',
            'list',
            'movePrefix',
            'deleteKeys',
            'deletePrefix',
          ]),
          schema: allFunctions(ctx.schema, [
            'getTable',
            'listTables',
            'listAllSchemas',
            'createTable',
            'dropTable',
            'addColumn',
            'dropColumn',
            'createIndex',
            'dropIndex',
          ]),
        },
      }));
      api.route('GET', '/require-ok', (ctx) => {
        ctx.require({ table: 'posts', action: 'read' });
        return { ok: true };
      });
      api.route('GET', '/require-fail', (ctx) => {
        ctx.require({ table: 'secrets', action: 'read' });
        return { ok: true };
      });
      api.route('GET', '/rows', (ctx) => ctx.rows.select('posts', rowQuery));
      api.route('POST', '/insert', (ctx) => ctx.rows.insert('posts', { title: 'plugin row' }));
      api.route('GET', '/list-tables', (ctx) => ctx.schema.listTables());
      api.route('GET', '/schema-secret', (ctx) => ctx.schema.getTable('secrets'));
      api.route('GET', '/file', async (ctx) => {
        await ctx.files.put('note.txt', new TextEncoder().encode('hello'), {
          contentType: 'text/plain',
        });
        const got = await ctx.files.get('note.txt');
        if (got === null) return null;
        return {
          key: got.key,
          contentType: got.contentType ?? null,
          text: await new Response(got.body).text(),
        };
      });
    },
  };

  const env = makeEnv([scopePlugin], { assets: {} });
  const adminCaller: Caller = {
    username: 'admin',
    role: 'admin',
    system: true,
    panel: true,
    permissions: FULL_PERMISSIONS,
  };
  await env.services.schema.createTable(POSTS_SPEC, { caller: adminCaller });
  await env.services.schema.createTable(SECRETS_SPEC, { caller: adminCaller });
  await env.services.rows.insert('posts', { title: 'seed' }, { caller: adminCaller });

  const editor = panelCaller({
    username: 'editor',
    role: 'editor',
    permissions: perms({ posts: ['read', 'write'] }, {}),
  });

  const ctxRes = await callMatched(
    env.routes,
    'GET',
    'plugins/scope/ctx/42',
    editor,
    { search: '?x=1&x=2' },
  );
  assert.equal(ctxRes.status, 200);
  const ctxBody = (await ctxRes.json()) as { data: Record<string, any> };
  assert.deepEqual(ctxBody.data.keys, [
    'files',
    'params',
    'query',
    'request',
    'require',
    'rows',
    'schema',
    'session',
    'url',
  ]);
  assert.deepEqual(ctxBody.data.params, { id: '42' });
  assert.deepEqual(ctxBody.data.queryEntries, [
    ['x', '1'],
    ['x', '2'],
  ]);
  assert.equal(ctxBody.data.queryX, '1');
  assert.deepEqual(ctxBody.data.session, {
    username: 'editor',
    role: 'editor',
    panel: true,
    permissions: { tables: { posts: ['read', 'write'] }, folders: {} },
  });
  assert.equal(
    ctxBody.data.requestUrl,
    'http://localhost/admin/api/plugins/scope/ctx/42?x=1&x=2',
  );
  assert.equal(ctxBody.data.urlPathname, '/admin/api/plugins/scope/ctx/42');
  assert.equal(ctxBody.data.isRequest, true);
  assert.equal(ctxBody.data.isUrl, true);
  assert.deepEqual(ctxBody.data.bound, { rows: true, files: true, schema: true });

  const requireOk = await callMatched(env.routes, 'GET', 'plugins/scope/require-ok', editor);
  assert.equal(requireOk.status, 200);
  assert.deepEqual(await requireOk.json(), { data: { ok: true } });

  const requireFail = await callMatched(
    env.routes,
    'GET',
    'plugins/scope/require-fail',
    editor,
  );
  await expectErrorResponse(requireFail, 403, 'FORBIDDEN', 'forbidden');

  const rowsRes = await callMatched(env.routes, 'GET', 'plugins/scope/rows', editor);
  assert.equal(rowsRes.status, 200);
  const rowsBody = (await rowsRes.json()) as { data: Row[] };
  assert.equal(rowsBody.data.length, 1);
  assert.equal(rowsBody.data[0]!.title, 'seed');

  const noPerms = panelCaller({
    username: 'noperms',
    role: 'none',
    permissions: perms(),
  });
  const deniedRows = await callMatched(env.routes, 'GET', 'plugins/scope/rows', noPerms);
  await expectErrorResponse(deniedRows, 403, 'FORBIDDEN', 'Permission denied');

  const tables = await callMatched(env.routes, 'GET', 'plugins/scope/list-tables', editor);
  assert.deepEqual(await tables.json(), { data: ['posts'] });

  const schemaSecret = await callMatched(
    env.routes,
    'GET',
    'plugins/scope/schema-secret',
    editor,
  );
  await expectErrorResponse(schemaSecret, 403, 'FORBIDDEN', 'forbidden');

  const insert = await callMatched(env.routes, 'POST', 'plugins/scope/insert', editor);
  assert.equal(insert.status, 200);
  const insertBody = (await insert.json()) as { data: Row };
  assert.equal(insertBody.data.title, 'plugin row');
  assert.equal(typeof insertBody.data.id, 'number');

  const rowsAfter = await callMatched(env.routes, 'GET', 'plugins/scope/rows', editor);
  const rowsAfterBody = (await rowsAfter.json()) as { data: Row[] };
  assert.equal(rowsAfterBody.data.length, 2);

  const fileDenied = await callMatched(env.routes, 'GET', 'plugins/scope/file', editor);
  await expectErrorResponse(fileDenied, 403, 'FORBIDDEN', 'Permission denied');

  const fileCaller = panelCaller({
    username: 'editor',
    role: 'editor',
    permissions: perms(
      { posts: ['read', 'write'] },
      { '*': ['read', 'write'] },
    ),
  });
  const file = await callMatched(env.routes, 'GET', 'plugins/scope/file', fileCaller);
  assert.equal(file.status, 200);
  assert.deepEqual(await file.json(), {
    data: { key: 'note.txt', contentType: 'text/plain', text: 'hello' },
  });
});

function allFunctions(value: object, names: string[]): boolean {
  const record = value as Record<string, unknown>;
  return names.every((name) => typeof record[name] === 'function');
}

// Keep the generic Hook import exercised for type-checking of setup hooks in
// direct registry tests.
test('plugin routes: plugin setup hooks are wired into the shared registry', () => {
  const seen: Hook[] = [];
  const plugin: PluginDefinition = {
    id: 'hooked',
    setup(api) {
      const hook: Hook = {
        event: 'lifecycle.startup',
        before: () => {
          seen.push(hook);
        },
      };
      api.hook(hook);
    },
  };
  const { registry } = makeEnv([plugin], { assets: {} });
  assert.equal(registry.hooks().length, 1);
  assert.equal(seen.length, 0);
});
