import test from 'node:test';
import assert from 'node:assert/strict';

import { HttpError, createCms } from '../src/index.ts';
import type {
  AssetManifest,
  Caller,
  Cms,
  CmsConfig,
  Hook,
  PermissionExpr,
  PluginApi,
  PluginDefinition,
  PluginPanelMeta,
  RolePermissions,
  Row,
} from '../src/types.ts';
import { fullPermissions, makeTestConfig } from './helpers/index.ts';

const BASE = 'http://localhost';
const ENV = { tag: 'test' };
const SECRET = 'test-secret-0123456789abcdef';
const SEED = { username: 'root', password: 'password123' };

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

type RequestOptions = {
  cookie?: string;
  body?: unknown;
  rawBody?: BodyInit;
  caller?: Caller;
  headers?: Record<string, string>;
};

async function request(
  cms: Cms<any>,
  method: string,
  path: string,
  opts: RequestOptions = {},
): Promise<Response> {
  const headers = new Headers(opts.headers ?? {});
  if (opts.cookie !== undefined) headers.set('cookie', opts.cookie);
  const init: RequestInit = { method, headers };
  if (opts.rawBody !== undefined) {
    init.body = opts.rawBody;
  } else if (opts.body !== undefined) {
    init.body = JSON.stringify(opts.body);
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  }
  const res = await cms.fetch(
    new Request(`${BASE}${path}`, init),
    ENV,
    opts.caller !== undefined ? { caller: opts.caller } : undefined,
  );
  if (res === null) throw new Error(`expected response for ${method} ${path}`);
  return res;
}

async function login(
  cms: Cms<any>,
  prefix = '/admin',
  identifier = SEED.username,
  password = SEED.password,
): Promise<{ cookie: string; body: Record<string, any> }> {
  const res = await request(cms, 'POST', `${prefix}/api/auth/login`, {
    body: { identifier, password },
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie, 'expected set-cookie header');
  return {
    cookie: setCookie.split(';')[0]!,
    body: (await res.json()) as Record<string, any>,
  };
}

async function expectError(
  res: Response,
  status: number,
  code: string,
  message?: string | RegExp,
): Promise<Record<string, any>> {
  assert.equal(res.status, status);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = (await res.json()) as Record<string, any>;
  assert.deepEqual(Object.keys(body).sort(), ['error']);
  assert.deepEqual(Object.keys(body.error).sort(), ['code', 'message']);
  assert.equal(body.error.code, code);
  if (typeof message === 'string') {
    assert.equal(body.error.message, message);
  } else if (message !== undefined) {
    assert.match(body.error.message, message);
  }
  return body;
}

async function expectMaskedInternal(res: Response, forbidden: string[] = []): Promise<void> {
  assert.equal(res.status, 500);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const text = await res.text();
  assert.equal(text, '{"error":{"code":"INTERNAL","message":"Internal error"}}');
  for (const detail of forbidden) {
    assert.equal(text.includes(detail), false, `response leaked ${JSON.stringify(detail)}`);
  }
}

const POSTS_SPEC = {
  name: 'posts',
  columns: [
    { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
    { name: 'title', type: 'TEXT', notNull: true },
  ],
};

const SECRETS_SPEC = {
  name: 'secrets',
  columns: [{ name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true }],
};

// ---------------------------------------------------------------------------
// Manifest visibility + auth
// ---------------------------------------------------------------------------

test('integration: plugin manifest auth 401/403, filtering, sorting, no-store, and no leaks', async () => {
  const assets = mergeAssets(
    asset('first'),
    asset('beta'),
    asset('alpha', { css: false }),
    asset('zebra'),
    asset('combo'),
  );

  const firstDef = panelDef(
    'first',
    { label: '  Zed  ', icon: 'mail', order: 1 },
    {
      requires: { table: 'posts', action: 'read' },
      setup(api) {
        api.route('GET', '/ping', (ctx) => ({ ok: true, user: ctx.session.username }));
      },
    },
  );
  const plugins: PluginDefinition[] = [
    firstDef,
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

  const cms = createCms(
    makeTestConfig({ assets, plugins, secret: SECRET, seedAdminUser: SEED }),
  );

  // Anonymous / empty username / system callers with null username -> 401.
  const anon = await request(cms, 'GET', '/admin/api/plugins');
  await expectError(anon, 401, 'UNAUTHENTICATED', 'Authentication required');

  const anonHead = await request(cms, 'HEAD', '/admin/api/plugins');
  assert.equal(anonHead.status, 405);
  assert.equal(anonHead.headers.get('allow'), 'GET');
  assert.equal(anonHead.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(anonHead.headers.get('cache-control'), 'no-store');
  assert.equal(await anonHead.text(), '');

  const systemNull = await request(cms, 'GET', '/admin/api/plugins', {
    caller: {
      username: null,
      role: 'admin',
      system: true,
      panel: true,
      permissions: fullPermissions(),
    },
  });
  await expectError(systemNull, 401, 'UNAUTHENTICATED', 'Authentication required');

  const emptyUsername = await request(cms, 'GET', '/admin/api/plugins', {
    caller: panelCaller({ username: '' }),
  });
  await expectError(emptyUsername, 401, 'UNAUTHENTICATED', 'Authentication required');

  // Authenticated non-panel caller -> 403.
  const nonPanel = await request(cms, 'GET', '/admin/api/plugins', {
    caller: panelCaller({ username: 'viewer', panel: false, permissions: fullPermissions() }),
  });
  await expectError(nonPanel, 403, 'FORBIDDEN', 'forbidden');

  const nonPanelRoute = await request(cms, 'GET', '/admin/api/plugins/first/ping', {
    caller: panelCaller({ username: 'viewer', panel: false, permissions: fullPermissions() }),
  });
  await expectError(nonPanelRoute, 403, 'FORBIDDEN', 'forbidden');

  const anonRoute = await request(cms, 'GET', '/admin/api/plugins/first/ping');
  await expectError(anonRoute, 401, 'UNAUTHENTICATED', 'Authentication required');

  // Real panel session via seeded admin login cookie.
  const { cookie } = await login(cms);
  const manifestRes = await request(cms, 'GET', '/admin/api/plugins', { cookie });
  assert.equal(manifestRes.status, 200);
  assert.equal(
    manifestRes.headers.get('content-type'),
    'application/json; charset=utf-8',
  );
  assert.equal(manifestRes.headers.get('cache-control'), 'no-store');
  const text = await manifestRes.text();
  const body = JSON.parse(text) as { data: Array<Record<string, any>> };
  assert.deepEqual(Object.keys(body), ['data']);
  assert.deepEqual(
    body.data.map((manifest) => manifest.id),
    ['first', 'beta', 'alpha', 'zebra', 'combo'],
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
  assert.deepEqual(body.data[2], {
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
  }
  for (const forbidden of [
    '"requires"',
    '"routes"',
    '"hooks"',
    '"entryKey"',
    '"cssKey"',
    '"setup"',
    'serveronly',
  ]) {
    assert.equal(text.includes(forbidden), false, `manifest leaked ${forbidden}`);
  }

  // Limited panel session filters by requires and still reaches allowed API.
  const postsOnly = panelCaller({
    username: 'alice',
    role: 'editor',
    permissions: perms({ posts: ['read'] }, {}),
  });
  const limitedRes = await request(cms, 'GET', '/admin/api/plugins', {
    caller: postsOnly,
  });
  assert.equal(limitedRes.status, 200);
  const limitedBody = (await limitedRes.json()) as {
    data: Array<{ id: string }>;
  };
  assert.deepEqual(
    limitedBody.data.map((manifest) => manifest.id),
    ['first', 'alpha', 'zebra'],
  );

  const pingAllowed = await request(cms, 'GET', '/admin/api/plugins/first/ping', {
    caller: postsOnly,
  });
  assert.equal(pingAllowed.status, 200);
  assert.deepEqual(await pingAllowed.json(), { data: { ok: true, user: 'alice' } });

  const none = panelCaller({
    username: 'bob',
    role: 'none',
    permissions: perms(),
  });
  const noneRes = await request(cms, 'GET', '/admin/api/plugins', { caller: none });
  const noneBody = (await noneRes.json()) as { data: Array<{ id: string }> };
  assert.deepEqual(
    noneBody.data.map((manifest) => manifest.id),
    ['alpha', 'zebra'],
  );

  const pingDenied = await request(cms, 'GET', '/admin/api/plugins/first/ping', {
    caller: none,
  });
  await expectError(pingDenied, 403, 'FORBIDDEN', 'forbidden');
});

test('integration: plugin manifest and API work with basePath "/" and asset URLs', async () => {
  const plugins: PluginDefinition[] = [
    panelDef(
      'home',
      { label: 'Home' },
      {
        setup(api) {
          api.route('GET', '/ping', (ctx) => ({ path: ctx.url.pathname }));
        },
      },
    ),
  ];
  const cms = createCms(
    makeTestConfig({
      basePath: '/',
      assets: asset('home'),
      plugins,
      secret: SECRET,
      seedAdminUser: SEED,
    }),
  );

  const { cookie } = await login(cms, '');
  const manifest = await request(cms, 'GET', '/api/plugins', { cookie });
  assert.equal(manifest.status, 200);
  const body = (await manifest.json()) as { data: Array<Record<string, any>> };
  assert.equal(body.data.length, 1);
  assert.deepEqual(body.data[0]!.client, {
    entry: '/assets/plugins/home/index-abc.js',
    css: '/assets/plugins/home/index-def.css',
  });

  const anon = await request(cms, 'GET', '/api/plugins/home/ping');
  await expectError(anon, 401, 'UNAUTHENTICATED', 'Authentication required');

  const ping = await request(cms, 'GET', '/api/plugins/home/ping', { cookie });
  assert.equal(ping.status, 200);
  assert.deepEqual(await ping.json(), {
    data: { path: '/api/plugins/home/ping' },
  });

  for (const path of ['/api//plugins', '/api///plugins', '/api//schema']) {
    await expectError(
      await request(cms, 'GET', path, { cookie }),
      404,
      'NOT_FOUND',
      'not found',
    );
  }
});

// ---------------------------------------------------------------------------
// API result/error/404/405/HEAD/ordering behavior
// ---------------------------------------------------------------------------

test('integration: plugin API normalization, error masking, 404/405/HEAD, and static-first params', async () => {
  const rawResponse = new Response('raw body', {
    status: 201,
    headers: { 'content-type': 'text/plain', 'x-custom': 'yes' },
  });
  let headCalls = 0;
  let guardCalls = 0;

  const apiPlugin: PluginDefinition = {
    id: 'api',
    setup(api) {
      api.route('GET', '/plain', () => ({ hello: 'world' }));
      api.route('GET', '/null', () => null);
      api.route('GET', '/undefined', () => undefined);
      api.route('GET', '/false', () => false);
      api.route('GET', '/response', () => rawResponse);
      api.route('GET', '/http-error', () => {
        throw new HttpError(409, 'CONFLICT', 'conflict message');
      });
      api.route('GET', '/http-reject', async () => {
        throw new HttpError(400, 'VALIDATION', 'bad input');
      });
      api.route('GET', '/unknown', () => {
        throw new Error('secret stack boom');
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

      // Param route declared before static route; routing must be static-first.
      api.route('GET', '/threads/:id', (ctx) => ({ kind: 'param', params: ctx.params }));
      api.route('GET', '/threads/summary', () => ({ kind: 'static' }));
      api.route('GET', '/encoded/:name', (ctx) => ({ name: ctx.params.name }));

      // Out-of-order methods to verify sorted literal Allow list.
      api.route('PUT', '/same', () => ({ method: 'PUT' }));
      api.route('GET', '/same', () => ({ method: 'GET' }));
      api.route('POST', '/same', () => ({ method: 'POST' }));

      api.route(
        'GET',
        '/guard',
        () => {
          guardCalls += 1;
          return { ok: true };
        },
        { require: { table: 'docs', action: 'read' } },
      );
      api.route(
        'GET',
        '/allow',
        () => ({ ok: true }),
        { require: { table: 'posts', action: 'read' } },
      );
      api.route('GET', '/head-only', () => ({ ok: true }));
      api.route('HEAD', '/head', () => {
        headCalls += 1;
        return { ok: true };
      });
      api.route(
        'HEAD',
        '/head-response',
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
      api.route('HEAD', '/head-error', () => {
        throw new HttpError(409, 'CONFLICT', 'conflict message');
      });
    },
  };

  const cms = createCms(
    makeTestConfig({
      basePath: '/admin',
      assets: {},
      plugins: [apiPlugin],
      secret: SECRET,
      seedAdminUser: SEED,
    }),
  );
  const { cookie } = await login(cms);

  const plain = await request(cms, 'GET', '/admin/api/plugins/api/plain', { cookie });
  assert.equal(plain.status, 200);
  assert.equal(plain.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(plain.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await plain.json(), { data: { hello: 'world' } });

  for (const [path, expected] of [
    ['null', null],
    ['undefined', null],
    ['false', false],
  ] as const) {
    const res = await request(cms, 'GET', `/admin/api/plugins/api/${path}`, { cookie });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { data: expected });
  }

  const raw = await request(cms, 'GET', '/admin/api/plugins/api/response', { cookie });
  assert.equal(raw.status, 201);
  assert.equal(raw.headers.get('content-type'), 'text/plain');
  assert.equal(raw.headers.get('x-custom'), 'yes');
  assert.equal(await raw.text(), 'raw body');

  await expectError(
    await request(cms, 'GET', '/admin/api/plugins/api/http-error', { cookie }),
    409,
    'CONFLICT',
    'conflict message',
  );
  await expectError(
    await request(cms, 'GET', '/admin/api/plugins/api/http-reject', { cookie }),
    400,
    'VALIDATION',
    'bad input',
  );

  for (const path of ['unknown', 'reject', 'string-throw', 'circular', 'bigint']) {
    const res = await request(cms, 'GET', `/admin/api/plugins/api/${path}`, { cookie });
    await expectMaskedInternal(res, [
      'secret',
      'stack',
      'TypeError',
      'big',
      'circular',
    ]);
  }

  // Static-first and decode-once params.
  const staticRes = await request(cms, 'GET', '/admin/api/plugins/api/threads/summary', {
    cookie,
  });
  assert.deepEqual(await staticRes.json(), { data: { kind: 'static' } });

  const paramRes = await request(cms, 'GET', '/admin/api/plugins/api/threads/123', {
    cookie,
  });
  assert.deepEqual(await paramRes.json(), {
    data: { kind: 'param', params: { id: '123' } },
  });

  const encoded = await request(cms, 'GET', '/admin/api/plugins/api/encoded/a%2Fb', {
    cookie,
  });
  assert.deepEqual(await encoded.json(), { data: { name: 'a/b' } });

  const doubleEncoded = await request(
    cms,
    'GET',
    '/admin/api/plugins/api/encoded/a%252Fb',
    { cookie },
  );
  assert.deepEqual(await doubleEncoded.json(), { data: { name: 'a%2Fb' } });

  const invalidPercent = await request(
    cms,
    'GET',
    '/admin/api/plugins/api/encoded/%ZZ',
    { cookie },
  );
  await expectError(invalidPercent, 404, 'NOT_FOUND', 'not found');

  // Unknown plugin and path 404s.
  await expectError(
    await request(cms, 'GET', '/admin/api/plugins/missing/x', { cookie }),
    404,
    'NOT_FOUND',
    'not found',
  );
  await expectError(
    await request(cms, 'GET', '/admin/api/plugins/api/nope', { cookie }),
    404,
    'NOT_FOUND',
    'not found',
  );

  // 405 Allow header with sorted unique literal methods.
  const wrongMethod = await request(cms, 'DELETE', '/admin/api/plugins/api/same', {
    cookie,
  });
  await expectError(wrongMethod, 405, 'METHOD_NOT_ALLOWED', 'method not allowed');
  assert.equal(wrongMethod.headers.get('allow'), 'GET, POST, PUT');

  const wrongManifestMethod = await request(cms, 'POST', '/admin/api/plugins', {
    cookie,
  });
  await expectError(
    wrongManifestMethod,
    405,
    'METHOD_NOT_ALLOWED',
    'method not allowed',
  );
  assert.equal(wrongManifestMethod.headers.get('allow'), 'GET');

  // HEAD is not synthesized from GET; explicit HEAD routes are required.
  const headNotAllowed = await request(cms, 'HEAD', '/admin/api/plugins/api/head-only', {
    cookie,
  });
  assert.equal(headNotAllowed.status, 405);
  assert.equal(headNotAllowed.headers.get('allow'), 'GET');
  assert.equal(headNotAllowed.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(headNotAllowed.headers.get('cache-control'), 'no-store');
  assert.equal(await headNotAllowed.text(), '');

  const headAllowed = await request(cms, 'HEAD', '/admin/api/plugins/api/head', {
    cookie,
  });
  assert.equal(headAllowed.status, 200);
  assert.equal(headCalls, 1);
  assert.equal(headAllowed.body, null);
  assert.equal(await headAllowed.text(), '');
  assert.equal(headAllowed.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(headAllowed.headers.get('cache-control'), 'no-store');

  const headResponse = await request(
    cms,
    'HEAD',
    '/admin/api/plugins/api/head-response',
    { cookie },
  );
  assert.equal(headResponse.status, 200);
  assert.equal(headResponse.statusText, 'Raw OK');
  assert.equal(headResponse.body, null);
  assert.equal(await headResponse.text(), '');
  assert.equal(headResponse.headers.get('content-type'), 'text/plain');
  assert.equal(headResponse.headers.get('content-length'), '8');
  assert.equal(headResponse.headers.get('x-raw'), 'yes');

  const headError = await request(cms, 'HEAD', '/admin/api/plugins/api/head-error', {
    cookie,
  });
  assert.equal(headError.status, 409);
  assert.equal(headError.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(headError.headers.get('cache-control'), 'no-store');
  assert.equal(await headError.text(), '');

  const headMissing = await request(cms, 'HEAD', '/admin/api/plugins/api/missing', {
    cookie,
  });
  assert.equal(headMissing.status, 404);
  assert.equal(await headMissing.text(), '');

  // Double slashes immediately after /api are rejected as no-match 404s
  // rather than being normalized/aliased to valid API routes.
  for (const path of [
    '/admin/api//plugins',
    '/admin/api///plugins',
    '/admin/api//schema',
  ]) {
    await expectError(
      await request(cms, 'GET', path, { cookie }),
      404,
      'NOT_FOUND',
      'not found',
    );
  }
  const normalSchema = await request(cms, 'GET', '/admin/api/schema', { cookie });
  assert.equal(normalSchema.status, 200);

  // Route-level require checks for a normal panel caller.
  const postsCaller = panelCaller({
    username: 'alice',
    role: 'editor',
    permissions: perms({ posts: ['read'] }, {}),
  });
  await expectError(
    await request(cms, 'GET', '/admin/api/plugins/api/guard', { caller: postsCaller }),
    403,
    'FORBIDDEN',
    'forbidden',
  );
  assert.equal(guardCalls, 0);

  const allowRes = await request(cms, 'GET', '/admin/api/plugins/api/allow', {
    caller: postsCaller,
  });
  assert.equal(allowRes.status, 200);
  assert.deepEqual(await allowRes.json(), { data: { ok: true } });

  const docsCaller = panelCaller({
    username: 'alice',
    role: 'editor',
    permissions: perms({ posts: ['read'], docs: ['read'] }, {}),
  });
  const guardRes = await request(cms, 'GET', '/admin/api/plugins/api/guard', {
    caller: docsCaller,
  });
  assert.equal(guardRes.status, 200);
  assert.deepEqual(await guardRes.json(), { data: { ok: true } });
  assert.equal(guardCalls, 1);
});

// ---------------------------------------------------------------------------
// Request scope + bound services integration
// ---------------------------------------------------------------------------

test('integration: plugin request scope binds caller/request services and enforces RBAC', async () => {
  const seenSelects: Array<{ caller: string | null; url: string | null }> = [];

  const selectHook: Hook = {
    event: 'rows.select',
    match: (ctx) => ctx.input.table === 'posts',
    before: (ctx) => {
      seenSelects.push({
        caller: ctx.caller.username,
        url: ctx.request?.url ?? null,
      });
    },
  };

  const scopePlugin: PluginDefinition = {
    id: 'scope',
    setup(api) {
      api.route('GET', '/ctx/:id', (ctx) => ({
        keys: Object.keys(ctx).sort(),
        params: ctx.params,
        queryEntries: [...ctx.query.entries()],
        queryX: ctx.query.get('x'),
        session: ctx.session,
        pathname: ctx.url.pathname,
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
      api.route('GET', '/rows', (ctx) =>
        ctx.rows.select('posts', {
          filter: null,
          select: null,
          sort: [],
          limit: 10,
          offset: 0,
        }),
      );
      api.route('POST', '/insert', (ctx) =>
        ctx.rows.insert('posts', { title: 'plugin row' }),
      );
      api.route('GET', '/list-tables', (ctx) => ctx.schema.listTables());
      api.route('GET', '/schema-secret', (ctx) => ctx.schema.getTable('secrets'));
      api.route('GET', '/require-ok', (ctx) => {
        ctx.require({ table: 'posts', action: 'read' });
        return { ok: true };
      });
      api.route('GET', '/require-fail', (ctx) => {
        ctx.require({ table: 'secrets', action: 'read' });
        return { ok: true };
      });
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

  const config: CmsConfig = makeTestConfig({
    assets: {},
    plugins: [scopePlugin],
    hooks: [selectHook],
    secret: SECRET,
    seedAdminUser: SEED,
  });
  const cms = createCms(config);
  const { cookie } = await login(cms);

  const postsDdl = await request(cms, 'POST', '/admin/api/tables', {
    cookie,
    body: POSTS_SPEC,
  });
  assert.equal(postsDdl.status, 201);
  const secretsDdl = await request(cms, 'POST', '/admin/api/tables', {
    cookie,
    body: SECRETS_SPEC,
  });
  assert.equal(secretsDdl.status, 201);

  const seedInsert = await request(cms, 'POST', '/admin/api/items/posts', {
    cookie,
    body: { title: 'seed' },
  });
  assert.equal(seedInsert.status, 201);
  seenSelects.length = 0;

  const editor = panelCaller({
    username: 'editor',
    role: 'editor',
    permissions: perms({ posts: ['read', 'write'] }, {}),
  });

  const ctxRes = await request(cms, 'GET', '/admin/api/plugins/scope/ctx/42?x=1&x=2', {
    caller: editor,
  });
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
  assert.equal(ctxBody.data.pathname, '/admin/api/plugins/scope/ctx/42');
  assert.deepEqual(ctxBody.data.bound, { rows: true, files: true, schema: true });

  const rowsRes = await request(cms, 'GET', '/admin/api/plugins/scope/rows', {
    caller: editor,
  });
  assert.equal(rowsRes.status, 200);
  const rowsBody = (await rowsRes.json()) as { data: Row[] };
  assert.equal(rowsBody.data.length, 1);
  assert.equal(rowsBody.data[0]!.title, 'seed');
  assert.deepEqual(seenSelects, [
    { caller: 'editor', url: 'http://localhost/admin/api/plugins/scope/rows' },
  ]);

  const noPerms = panelCaller({
    username: 'noperms',
    role: 'none',
    permissions: perms(),
  });
  const deniedRows = await request(cms, 'GET', '/admin/api/plugins/scope/rows', {
    caller: noPerms,
  });
  await expectError(deniedRows, 403, 'FORBIDDEN', 'Permission denied');

  const tablesRes = await request(cms, 'GET', '/admin/api/plugins/scope/list-tables', {
    caller: editor,
  });
  assert.deepEqual(await tablesRes.json(), { data: ['posts'] });

  const schemaSecret = await request(
    cms,
    'GET',
    '/admin/api/plugins/scope/schema-secret',
    { caller: editor },
  );
  await expectError(schemaSecret, 403, 'FORBIDDEN', 'forbidden');

  const requireOk = await request(cms, 'GET', '/admin/api/plugins/scope/require-ok', {
    caller: editor,
  });
  assert.equal(requireOk.status, 200);
  assert.deepEqual(await requireOk.json(), { data: { ok: true } });

  const requireFail = await request(
    cms,
    'GET',
    '/admin/api/plugins/scope/require-fail',
    { caller: editor },
  );
  await expectError(requireFail, 403, 'FORBIDDEN', 'forbidden');

  const insertRes = await request(cms, 'POST', '/admin/api/plugins/scope/insert', {
    caller: editor,
  });
  assert.equal(insertRes.status, 200);
  const insertBody = (await insertRes.json()) as { data: Row };
  assert.equal(insertBody.data.title, 'plugin row');
  assert.equal(typeof insertBody.data.id, 'number');

  const rowsAfter = await request(cms, 'GET', '/admin/api/plugins/scope/rows', {
    caller: editor,
  });
  const rowsAfterBody = (await rowsAfter.json()) as { data: Row[] };
  assert.equal(rowsAfterBody.data.length, 2);

  const fileDenied = await request(cms, 'GET', '/admin/api/plugins/scope/file', {
    caller: editor,
  });
  await expectError(fileDenied, 403, 'FORBIDDEN', 'Permission denied');

  const fileCaller = panelCaller({
    username: 'editor',
    role: 'editor',
    permissions: perms(
      { posts: ['read', 'write'] },
      { '*': ['read', 'write'] },
    ),
  });
  const fileRes = await request(cms, 'GET', '/admin/api/plugins/scope/file', {
    caller: fileCaller,
  });
  assert.equal(fileRes.status, 200);
  assert.deepEqual(await fileRes.json(), {
    data: { key: 'note.txt', contentType: 'text/plain', text: 'hello' },
  });
});

function allFunctions(value: object, names: string[]): boolean {
  const record = value as Record<string, unknown>;
  return names.every((name) => typeof record[name] === 'function');
}

// ---------------------------------------------------------------------------
// Hook order/startup + invalid plugin wiring
// ---------------------------------------------------------------------------

test('integration: hook order system -> config -> plugin, startup hooks, and no config.hooks mutation', async () => {
  const events: string[] = [];

  const startupHook: Hook = {
    event: 'lifecycle.startup',
    before: () => {
      events.push('config-startup');
    },
  };
  const insertHook: Hook = {
    event: 'rows.insert',
    match: (ctx) => ctx.input.table === '_cms_users',
    before: (ctx) => {
      events.push(`config-insert:${Object.hasOwn(ctx.input.values, 'password_hash')}`);
    },
  };
  const configHooks: Hook[] = [startupHook, insertHook];

  const hookedPlugin: PluginDefinition = {
    id: 'hooked',
    setup(api) {
      api.hook({
        event: 'lifecycle.startup',
        before: () => {
          events.push('plugin-startup');
        },
      });
      api.hook({
        event: 'rows.insert',
        match: (ctx) => ctx.input.table === '_cms_users',
        before: (ctx) => {
          events.push(`plugin-insert:${Object.hasOwn(ctx.input.values, 'password_hash')}`);
        },
      });
      api.route('GET', '/ping', () => ({ ok: true }));
    },
  };

  const cms = createCms(
    makeTestConfig({
      assets: {},
      plugins: [hookedPlugin],
      hooks: configHooks,
      secret: SECRET,
      seedAdminUser: SEED,
    }),
  );

  assert.equal(configHooks.length, 2);
  assert.equal(configHooks[0], startupHook);
  assert.equal(configHooks[1], insertHook);

  const { cookie } = await login(cms);
  assert.deepEqual(events, ['config-startup', 'plugin-startup']);

  const admin = await cms.admin(ENV);
  const created = await admin.create('_cms_users', {
    username: 'newuser',
    email: 'newuser@example.com',
    password: 'password123',
    role: 'admin',
  });
  assert.equal(created.username, 'newuser');
  assert.deepEqual(events, [
    'config-startup',
    'plugin-startup',
    'config-insert:true',
    'plugin-insert:true',
  ]);

  // config.hooks is never mutated by plugin hook wiring.
  assert.equal(configHooks.length, 2);
  assert.equal(configHooks[0], startupHook);
  assert.equal(configHooks[1], insertHook);

  const ping = await request(cms, 'GET', '/admin/api/plugins/hooked/ping', { cookie });
  assert.equal(ping.status, 200);
  assert.deepEqual(await ping.json(), { data: { ok: true } });
});

test('integration: invalid plugin config fails lazily during wiring creation', async () => {
  let created: Cms<unknown> | undefined;
  assert.doesNotThrow(() => {
    created = createCms(
      makeTestConfig({
        assets: {},
        plugins: [{ id: 'bad', panel: { label: 'Bad' }, setup() {} }],
        secret: SECRET,
        seedAdminUser: SEED,
      }),
    );
  });
  assert.ok(created);

  const bad = created;
  const ops: Array<[string, () => Promise<unknown>]> = [
    [
      'fetch',
      () => bad.fetch(new Request(`${BASE}/admin/api/plugins`), ENV),
    ],
    ['ensureStarted', () => bad.ensureStarted(ENV)],
    ['migrate', () => bad.migrate(ENV)],
    ['connect', () => bad.connect(ENV)],
    ['admin', () => bad.admin(ENV)],
    ['as', () => bad.as(ENV, 'admin')],
    ['asUser', () => bad.asUser(ENV, 'root')],
  ];
  for (const [name, op] of ops) {
    await assert.rejects(
      op,
      /plugin "bad": panel and client must be provided together/,
      `${name} should fail wiring validation`,
    );
  }

  // Duplicate route shapes are rejected at wiring time.
  const dupCms = createCms(
    makeTestConfig({
      assets: {},
      plugins: [
        {
          id: 'dup',
          setup(api) {
            api.route('GET', '/x/:id', () => null);
            api.route('GET', '/x/:slug', () => null);
          },
        },
      ],
      secret: SECRET,
      seedAdminUser: SEED,
    }),
  );
  await assert.rejects(
    dupCms.ensureStarted(ENV),
    /plugin "dup": duplicate route/,
  );

  // Invalid plugin hooks fail validation when the combined hook registry builds.
  const badHookCms = createCms(
    makeTestConfig({
      assets: {},
      plugins: [
        {
          id: 'badh',
          setup(api) {
            api.hook({ event: 'nope' } as unknown as Hook);
          },
        },
      ],
      secret: SECRET,
      seedAdminUser: SEED,
    }),
  );
  await assert.rejects(
    badHookCms.fetch(new Request(`${BASE}/admin/api/plugins`), ENV),
    /invalid hook event pattern: nope/,
  );

  // Missing client asset fails validation.
  const badAssetCms = createCms(
    makeTestConfig({
      assets: {},
      plugins: [
        {
          id: 'badasset',
          panel: { label: 'Bad' },
          client: { entry: 'assets/plugins/badasset/index-abc.js' },
          setup() {},
        },
      ],
      secret: SECRET,
      seedAdminUser: SEED,
    }),
  );
  await assert.rejects(
    badAssetCms.ensureStarted(ENV),
    /plugin "badasset": client\.entry asset key .* is not present in assets/,
  );
});

test('integration: normalizeBasePath rejects protocol-relative and unsafe base paths', async () => {
  const badPaths = [
    '//evil.com',
    '///evil.com',
    '/admin\\evil',
    '/\\evil.com',
    '/admin?x=1',
    '/admin#fragment',
    '/admin space',
    '/admin\tpath',
    '/admin\npath',
    '/admin\u0000path',
    '/admin\u007Fpath',
    '/admin\u009Fpath',
  ];
  for (const basePath of badPaths) {
    const cms = createCms(
      makeTestConfig({
        basePath,
        assets: {},
        secret: SECRET,
        seedAdminUser: SEED,
      }),
    );
    await assert.rejects(
      () => cms.ensureStarted(ENV),
      /basePath/,
      `expected unsafe basePath ${JSON.stringify(basePath)} to reject`,
    );
  }

  // Normal base paths remain accepted (including trailing slash stripping).
  const trailing = createCms(
    makeTestConfig({
      basePath: '/admin/',
      assets: {},
      secret: SECRET,
    }),
  );
  await trailing.ensureStarted(ENV);

  const root = createCms(
    makeTestConfig({
      basePath: '/',
      assets: {},
      secret: SECRET,
    }),
  );
  await root.ensureStarted(ENV);
});

// ---------------------------------------------------------------------------
// No-plugin regression
// ---------------------------------------------------------------------------

test('integration: no-plugin config still serves empty manifest and core routes', async () => {
  const cms = createCms(makeTestConfig({ secret: SECRET, seedAdminUser: SEED }));

  const anon = await request(cms, 'GET', '/admin/api/plugins');
  await expectError(anon, 401, 'UNAUTHENTICATED', 'Authentication required');

  const { cookie } = await login(cms);

  const manifest = await request(cms, 'GET', '/admin/api/plugins', { cookie });
  assert.equal(manifest.status, 200);
  assert.equal(manifest.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(manifest.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await manifest.json(), { data: [] });

  await expectError(
    await request(cms, 'GET', '/admin/api/plugins/any/path', { cookie }),
    404,
    'NOT_FOUND',
    'not found',
  );

  const wrongMethod = await request(cms, 'POST', '/admin/api/plugins', { cookie });
  await expectError(wrongMethod, 405, 'METHOD_NOT_ALLOWED', 'method not allowed');
  assert.equal(wrongMethod.headers.get('allow'), 'GET');

  const me = await request(cms, 'GET', '/admin/api/auth/me', { cookie });
  assert.equal(me.status, 200);
  const meBody = (await me.json()) as { data: Record<string, any> };
  assert.equal(meBody.data.username, 'root');
  assert.equal(meBody.data.panel, true);

  const ddl = await request(cms, 'POST', '/admin/api/tables', {
    cookie,
    body: POSTS_SPEC,
  });
  assert.equal(ddl.status, 201);

  const inserted = await request(cms, 'POST', '/admin/api/items/posts', {
    cookie,
    body: { title: 'regression' },
  });
  assert.equal(inserted.status, 201);
});
