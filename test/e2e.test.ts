import test from 'node:test';
import assert from 'node:assert/strict';

import { HttpError, createCms, defaultAssets, hashPassword } from '../src/index.ts';
import { verifyPassword } from '../src/auth/password.ts';
import { signSession } from '../src/auth/session.ts';
import { panelAssets } from '../src/assets.ts';
import type {
  AssetManifest,
  Caller,
  Cms,
  CmsClient,
  CmsConfig,
  Hook,
  Row,
  SqlDriver,
  SqlStatement,
  TableSpec,
} from '../src/types.ts';
import { fullPermissions, makeBlob, makeCaller, makeDb, makeTestConfig } from './helpers/index.ts';

const BASE = 'http://localhost';
const SECRET = 'test-secret-0123456789abcdef';
const SEED = { username: 'root', password: 'password123' };
const ENV = { tag: 'test' };

type Json = Record<string, any>;

type CallOpts = {
  body?: unknown;
  rawBody?: BodyInit;
  cookie?: string;
  headers?: Record<string, string>;
  caller?: Caller;
};

async function request(
  cms: Cms<any>,
  env: any,
  method: string,
  path: string,
  opts: CallOpts = {},
): Promise<Response> {
  const headers = new Headers(opts.headers ?? {});
  if (opts.cookie !== undefined) headers.set('cookie', opts.cookie);
  let body: BodyInit | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  }
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = body;
  const res = await cms.fetch(
    new Request(`${BASE}${path}`, init),
    env,
    opts.caller !== undefined ? { caller: opts.caller } : undefined,
  );
  if (res === null) throw new Error(`expected response for ${method} ${path}`);
  return res;
}

async function requestMaybe(
  cms: Cms<any>,
  env: any,
  method: string,
  path: string,
  opts: CallOpts = {},
): Promise<Response | null> {
  const init: RequestInit = { method, headers: opts.headers ?? {} };
  return cms.fetch(new Request(`${BASE}${path}`, init), env);
}

async function jsonOf(res: Response): Promise<Json> {
  return (await res.json()) as Json;
}

function setCookieOf(res: Response): string {
  return res.headers.get('set-cookie') ?? '';
}

function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0] ?? '';
}

type LoginResult = { res: Response; cookie: string; body: Json; setCookie: string };

async function login(
  cms: Cms<any>,
  env: any,
  identifier: string,
  password = SEED.password,
  prefix = '/admin',
): Promise<LoginResult> {
  const res = await request(cms, env, 'POST', `${prefix}/api/auth/login`, {
    body: { identifier, password },
  });
  const setCookie = setCookieOf(res);
  const cookie = setCookie === '' ? '' : cookiePair(setCookie);
  let body: Json = {};
  try {
    body = await jsonOf(res);
  } catch {
    body = {};
  }
  return { res, cookie, body, setCookie };
}

async function adminCookie(cms: Cms<any>, env: any, prefix = '/admin'): Promise<string> {
  const result = await login(cms, env, SEED.username, SEED.password, prefix);
  assert.equal(result.res.status, 200);
  return result.cookie;
}

type CountingDriver = {
  driver: SqlDriver;
  stats: { all: number; run: number; exec: number; batch: number };
  reset(): void;
};

function countingDriver(base: SqlDriver): CountingDriver {
  const stats = { all: 0, run: 0, exec: 0, batch: 0 };
  const driver: SqlDriver = {
    dialect: base.dialect,
    all<T = Row>(sql: string, params?: unknown[]): Promise<T[]> {
      stats.all++;
      return base.all<T>(sql, params);
    },
    run(sql: string, params?: unknown[]) {
      stats.run++;
      return base.run(sql, params);
    },
    exec(sql: string) {
      stats.exec++;
      return base.exec(sql);
    },
    batch(statements: SqlStatement[]) {
      stats.batch++;
      return base.batch(statements);
    },
    listTables() {
      return base.listTables();
    },
    introspectTable(name: string) {
      return base.introspectTable(name);
    },
    introspectAll(names?: string[]) {
      return base.introspectAll(names);
    },
  };
  return {
    driver,
    stats,
    reset() {
      stats.all = 0;
      stats.run = 0;
      stats.exec = 0;
      stats.batch = 0;
    },
  };
}

const POSTS_SPEC: TableSpec = {
  name: 'posts',
  columns: [
    { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
    { name: 'title', type: 'TEXT', notNull: true },
    { name: 'views', type: 'INTEGER', default: 0 },
    { name: 'author', type: 'TEXT' },
  ],
  indexes: [{ columns: ['title'] }],
};

async function createPostsTable(
  cms: Cms<any>,
  env: any,
  cookie: string,
  spec: TableSpec = POSTS_SPEC,
): Promise<Response> {
  return request(cms, env, 'POST', '/admin/api/tables', { body: spec, cookie });
}

function isHttpError(status: number, code: string) {
  return (err: unknown): boolean => {
    assert.ok(err instanceof HttpError, `expected HttpError, got ${String(err)}`);
    assert.equal(err.status, status);
    assert.equal(err.code, code);
    return true;
  };
}

// ---------------------------------------------------------------------------
// Exports, basePath matching, default assets
// ---------------------------------------------------------------------------

test('exports: createCms, HttpError, defaultAssets and generated panelAssets', () => {
  assert.equal(typeof createCms, 'function');
  assert.equal(typeof HttpError, 'function');
  assert.ok(panelAssets['index.html']);
  assert.equal(panelAssets['index.html']!.contentType.includes('text/html'), true);
  assert.ok(
    Object.keys(panelAssets).some((k) => k.startsWith('assets/') && k.endsWith('.js')),
    'expected built panel JS asset',
  );
  assert.ok(defaultAssets['index.html']);
  assert.equal(defaultAssets['index.html']!.contentType.includes('text/html'), true);
  const err = new HttpError(404, 'NOT_FOUND', 'gone');
  assert.equal(err.status, 404);
  assert.equal(err.code, 'NOT_FOUND');
  assert.equal(err.message, 'gone');
});

test('basePath matching and default asset zone (default basePath /admin)', async () => {
  const sql = makeDb();
  const blob = makeBlob();
  const cms = createCms<typeof ENV>({ sql, blob, secret: SECRET, seedAdminUser: SEED });

  assert.equal(await requestMaybe(cms, ENV, 'GET', '/'), null);
  assert.equal(await requestMaybe(cms, ENV, 'GET', '/administrator'), null);
  assert.equal(await requestMaybe(cms, ENV, 'GET', '/adminx'), null);
  assert.equal(await requestMaybe(cms, ENV, 'GET', '/api/schema'), null);

  const index = await request(cms, ENV, 'GET', '/admin');
  assert.equal(index.status, 200);
  assert.equal(index.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(await index.text(), defaultAssets['index.html']!.body as string);

  const trailing = await request(cms, ENV, 'GET', '/admin/');
  assert.equal(trailing.status, 200);
  assert.equal(trailing.headers.get('content-type'), 'text/html; charset=utf-8');

  const explicitIndex = await request(cms, ENV, 'GET', '/admin/index.html');
  assert.equal(explicitIndex.status, 200);

  const spa = await request(cms, ENV, 'GET', '/admin/some/client/route');
  assert.equal(spa.status, 200);
  assert.equal(spa.headers.get('content-type'), 'text/html; charset=utf-8');

  const missingJs = await request(cms, ENV, 'GET', '/admin/assets/missing.js');
  assert.equal(missingJs.status, 404);

  const schema = await request(cms, ENV, 'GET', '/admin/api/schema');
  assert.equal(schema.status, 200);
  assert.deepEqual((await jsonOf(schema)).data, []);
});

test('invalid basePath rejects and trailing slash is stripped', async () => {
  const bad1 = createCms(makeTestConfig({ basePath: 'admin' }));
  await assert.rejects(() => bad1.ensureStarted(ENV), /basePath/);
  const bad2 = createCms(makeTestConfig({ basePath: '' }));
  await assert.rejects(() => bad2.ensureStarted(ENV), /basePath/);
  const bad3 = createCms(makeTestConfig({ basePath: 123 as unknown as string }));
  await assert.rejects(() => bad3.ensureStarted(ENV), /basePath/);

  const cms = createCms(makeTestConfig({ basePath: '/admin/', seedAdminUser: SEED }));
  const res = await login(cms, ENV, SEED.username);
  assert.equal(res.res.status, 200);
  assert.match(res.setCookie, /Path=\/admin;/);
  assert.equal(await requestMaybe(cms, ENV, 'GET', '/adminx'), null);
  const me = await request(cms, ENV, 'GET', '/admin/api/auth/me', { cookie: res.cookie });
  assert.equal(me.status, 200);
});

test('custom asset manifest: cache headers, SPA fallback, HEAD, missing files', async () => {
  const manifest: AssetManifest = {
    'index.html': { body: '<html>custom</html>', contentType: 'text/html; charset=utf-8' },
    'assets/app-abc12345.js': {
      body: 'console.log(1)',
      contentType: 'application/javascript',
    },
    'assets/app.js': { body: 'console.log(2)', contentType: 'application/javascript' },
  };
  const cms = createCms(makeTestConfig({ assets: manifest, seedAdminUser: SEED }));

  const index = await request(cms, ENV, 'GET', '/admin');
  assert.equal(index.status, 200);
  assert.equal(await index.text(), '<html>custom</html>');
  assert.equal(index.headers.get('cache-control'), 'public, max-age=0, must-revalidate');

  const hashed = await request(cms, ENV, 'GET', '/admin/assets/app-abc12345.js');
  assert.equal(hashed.status, 200);
  assert.equal(await hashed.text(), 'console.log(1)');
  assert.match(hashed.headers.get('cache-control') ?? '', /immutable/);

  const plain = await request(cms, ENV, 'GET', '/admin/assets/app.js');
  assert.equal(plain.status, 200);
  assert.equal(plain.headers.get('cache-control'), 'public, max-age=0, must-revalidate');

  const fallback = await request(cms, ENV, 'GET', '/admin/deep/route');
  assert.equal(fallback.status, 200);
  assert.equal(await fallback.text(), '<html>custom</html>');

  const missing = await request(cms, ENV, 'GET', '/admin/assets/nope.js');
  assert.equal(missing.status, 404);

  const head = await request(cms, ENV, 'HEAD', '/admin/index.html');
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String('<html>custom</html>'.length));
  assert.equal(await head.text(), '');

  const empty = createCms(makeTestConfig({ assets: {} }));
  const emptyIndex = await request(empty, ENV, 'GET', '/admin');
  assert.equal(emptyIndex.status, 404);
  assert.equal(emptyIndex.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal((await jsonOf(emptyIndex)).error.code, 'NOT_FOUND');

  const noIndex = createCms(
    makeTestConfig({
      assets: { 'assets/x-abcdef12.js': { body: 'x', contentType: 'text/javascript' } },
    }),
  );
  const noIndexRes = await request(noIndex, ENV, 'GET', '/admin');
  assert.equal(noIndexRes.status, 404);
  const direct = await request(noIndex, ENV, 'GET', '/admin/assets/x-abcdef12.js');
  assert.equal(direct.status, 200);
});

// ---------------------------------------------------------------------------
// Routing errors and API envelope
// ---------------------------------------------------------------------------

test('API 404/405 envelopes, invalid JSON body, asset-zone method handling', async () => {
  const cms = createCms(makeTestConfig({ seedAdminUser: SEED }));

  const wrongMethod = await request(cms, ENV, 'PUT', '/admin/api/schema');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
  assert.equal((await jsonOf(wrongMethod)).error.code, 'METHOD_NOT_ALLOWED');

  const loginGet = await request(cms, ENV, 'GET', '/admin/api/auth/login');
  assert.equal(loginGet.status, 405);
  assert.equal(loginGet.headers.get('allow'), 'POST');

  const unknown = await request(cms, ENV, 'GET', '/admin/api/nope');
  assert.equal(unknown.status, 404);
  assert.equal((await jsonOf(unknown)).error.code, 'NOT_FOUND');

  const apiRoot = await request(cms, ENV, 'GET', '/admin/api');
  assert.equal(apiRoot.status, 404);
  assert.equal((await jsonOf(apiRoot)).error.code, 'NOT_FOUND');

  const invalidJson = await request(cms, ENV, 'POST', '/admin/api/auth/login', {
    rawBody: '{not json',
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(invalidJson.status, 400);
  assert.equal((await jsonOf(invalidJson)).error.code, 'VALIDATION');

  const arrayBody = await request(cms, ENV, 'POST', '/admin/api/auth/login', { body: [] });
  assert.equal(arrayBody.status, 400);
  assert.equal((await jsonOf(arrayBody)).error.code, 'VALIDATION');

  const badCreds = await request(cms, ENV, 'POST', '/admin/api/auth/login', {
    body: { identifier: 'root', password: 'wrong-password' },
  });
  assert.equal(badCreds.status, 401);
  assert.equal((await jsonOf(badCreds)).error.code, 'UNAUTHENTICATED');

  const assetPost = await request(cms, ENV, 'POST', '/admin/some/page');
  assert.equal(assetPost.status, 404);
  assert.equal(assetPost.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal((await jsonOf(assetPost)).error.code, 'NOT_FOUND');

  const anonMe = await request(cms, ENV, 'GET', '/admin/api/auth/me');
  assert.equal(anonMe.status, 401);
  assert.equal((await jsonOf(anonMe)).error.code, 'UNAUTHENTICATED');
});

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

test('startup: lifecycle.startup runs once (concurrently and across requests), ensureSchema works', async () => {
  let hookCount = 0;
  let schemaCalls = 0;
  const seen: Array<{ hasSql: boolean; hasBlob: boolean; hasConfig: boolean }> = [];
  const cms = createCms(
    makeTestConfig({
      seedAdminUser: SEED,
      hooks: [
        {
          event: 'lifecycle.startup',
          async before(ctx) {
            const startup = ctx.input;
            hookCount++;
            seen.push({
              hasSql: typeof startup.sql.all === 'function',
              hasBlob: typeof startup.blob.head === 'function',
              hasConfig: typeof startup.config.secret === 'string',
            });
            await startup.ensureSchema([
              {
                name: 'notes',
                columns: [
                  { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
                  { name: 'body', type: 'TEXT' },
                ],
              },
            ]);
            schemaCalls++;
          },
        },
      ],
    }),
  );

  await Promise.all([
    cms.ensureStarted(ENV),
    cms.ensureStarted(ENV),
    cms.ensureStarted(ENV),
  ]);
  assert.equal(hookCount, 1);
  assert.equal(schemaCalls, 1);
  assert.deepEqual(seen, [{ hasSql: true, hasBlob: true, hasConfig: true }]);

  await request(cms, ENV, 'GET', '/admin');
  const admin = await cms.admin(ENV);
  const notes = await admin.list('notes');
  assert.deepEqual(notes.data, []);
  assert.equal(hookCount, 1);

  // A second instance: migrate() runs system migration only, never lifecycle.startup.
  let migrateHookCount = 0;
  const sql = makeDb();
  const cms2 = createCms(
    makeTestConfig({
      sql,
      seedAdminUser: SEED,
      hooks: [
        {
          event: 'lifecycle.startup',
          before() {
            migrateHookCount++;
          },
        },
      ],
    }),
  );
  await cms2.migrate(ENV);
  assert.equal(migrateHookCount, 0);
  const users = await sql.all<Row>('SELECT username, role FROM _cms_users');
  assert.deepEqual(
    users.map((u) => [u.username, u.role]),
    [['root', 'admin']],
  );
  await cms2.ensureStarted(ENV);
  assert.equal(migrateHookCount, 1);
});

test('startup failure rejects fetch/ensureStarted and resets the gate for retry', async () => {
  let attempts = 0;
  const cms = createCms(
    makeTestConfig({
      seedAdminUser: SEED,
      hooks: [
        {
          event: 'lifecycle.startup',
          before() {
            attempts++;
            if (attempts <= 2) throw new Error('startup boom');
          },
        },
      ],
    }),
  );

  await assert.rejects(() => cms.ensureStarted(ENV), /startup boom/);
  assert.equal(attempts, 1);
  await assert.rejects(() => request(cms, ENV, 'GET', '/admin'), /startup boom/);
  assert.equal(attempts, 2);

  // Gate reset after failures: the third attempt succeeds and is memoized.
  await cms.ensureStarted(ENV);
  assert.equal(attempts, 3);
  const ok = await request(cms, ENV, 'GET', '/admin');
  assert.equal(ok.status, 200);
  assert.equal(attempts, 3);

  // fetch propagates startup errors (not converted to HTTP 500).
  let fetchAttempts = 0;
  const failing = createCms(
    makeTestConfig({
      seedAdminUser: SEED,
      hooks: [
        {
          event: 'lifecycle.startup',
          before() {
            fetchAttempts++;
            throw new Error('fetch startup boom');
          },
        },
      ],
    }),
  );
  await assert.rejects(() => request(failing, ENV, 'GET', '/admin'), /fetch startup boom/);
  await assert.rejects(
    () => request(failing, ENV, 'GET', '/admin/api/schema'),
    /fetch startup boom/,
  );
  assert.equal(fetchAttempts, 2);
  // migrate() runs system migration only and never invokes lifecycle.startup.
  await failing.migrate(ENV);
  assert.equal(fetchAttempts, 2);
});

// ---------------------------------------------------------------------------
// Auth flow + RBAC
// ---------------------------------------------------------------------------

test('auth flow: seeded admin login, me, logout, wrong creds, cookie RBAC', async () => {
  const cms = createCms(makeTestConfig({ seedAdminUser: SEED }));

  const rootLogin = await login(cms, ENV, SEED.username);
  assert.equal(rootLogin.res.status, 200);
  assert.deepEqual(rootLogin.body.data, {
    username: 'root',
    role: 'admin',
    panel: true,
    permissions: fullPermissions(),
  });
  assert.match(rootLogin.setCookie, /^cms_session=/);
  assert.match(rootLogin.setCookie, /HttpOnly/);
  assert.match(rootLogin.setCookie, /SameSite=Lax/);
  assert.match(rootLogin.setCookie, /Path=\/admin/);
  assert.match(rootLogin.setCookie, /Max-Age=14400/);
  assert.equal(rootLogin.setCookie.includes('Secure'), false);

  const me = await request(cms, ENV, 'GET', '/admin/api/auth/me', {
    cookie: rootLogin.cookie,
  });
  assert.equal(me.status, 200);
  assert.deepEqual((await jsonOf(me)).data, {
    username: 'root',
    role: 'admin',
    panel: true,
    permissions: fullPermissions(),
  });

  const bad = await login(cms, ENV, 'root', 'nope-nope');
  assert.equal(bad.res.status, 401);
  assert.equal(bad.body.error.code, 'UNAUTHENTICATED');

  const unknown = await login(cms, ENV, 'ghost', 'password123');
  assert.equal(unknown.res.status, 401);

  const logout = await request(cms, ENV, 'POST', '/admin/api/auth/logout', {
    cookie: rootLogin.cookie,
  });
  assert.equal(logout.status, 204);
  assert.equal(await logout.text(), '');
  const cleared = setCookieOf(logout);
  assert.match(cleared, /^cms_session=;/);
  assert.match(cleared, /Max-Age=0/);

  // Create a limited role + user via admin HTTP.
  const admin = await cms.admin(ENV);
  await admin.create('_cms_roles', {
    name: 'reader',
    table_permissions: JSON.stringify({ posts: ['read'] }),
    folder_permissions: null,
  });
  await admin.create('_cms_users', {
    username: 'reader',
    email: 'reader@example.com',
    password: 'readerpass1',
    role: 'reader',
  });
  const ddl = await createPostsTable(cms, ENV, rootLogin.cookie);
  assert.equal(ddl.status, 201);

  const emailLogin = await login(cms, ENV, 'reader@example.com', 'readerpass1');
  assert.equal(emailLogin.res.status, 200);
  assert.deepEqual(emailLogin.body.data, {
    username: 'reader',
    role: 'reader',
    panel: false,
    permissions: { tables: { posts: ['read'] }, folders: {} },
  });

  const list = await request(cms, ENV, 'GET', '/admin/api/items/posts', {
    cookie: emailLogin.cookie,
  });
  assert.equal(list.status, 200);

  const write = await request(cms, ENV, 'POST', '/admin/api/items/posts', {
    cookie: emailLogin.cookie,
    body: { title: 'nope' },
  });
  assert.equal(write.status, 403);
  assert.equal((await jsonOf(write)).error.code, 'FORBIDDEN');

  const anonList = await request(cms, ENV, 'GET', '/admin/api/items/posts');
  assert.equal(anonList.status, 401);
  assert.equal((await jsonOf(anonList)).error.code, 'UNAUTHENTICATED');

  const readerSchema = await request(cms, ENV, 'GET', '/admin/api/schema', {
    cookie: emailLogin.cookie,
  });
  assert.equal(readerSchema.status, 200);
  const names = ((await jsonOf(readerSchema)).data as Json[]).map((s) => s.name);
  assert.deepEqual(names, ['posts']);
});

// ---------------------------------------------------------------------------
// DDL + items CRUD + filters + schema endpoint
// ---------------------------------------------------------------------------

test('DDL via /tables, items CRUD via /items, filters/sort/select, /schema', async () => {
  const cms = createCms(makeTestConfig({ seedAdminUser: SEED }));
  const cookie = await adminCookie(cms, ENV);

  const created = await createPostsTable(cms, ENV, cookie);
  assert.equal(created.status, 201);
  const createdBody = await jsonOf(created);
  assert.equal(createdBody.data.name, 'posts');
  assert.deepEqual(
    (createdBody.data.columns as Json[]).map((c) => c.name),
    ['id', 'title', 'views', 'author'],
  );
  assert.equal((createdBody.data.indexes as Json[]).length, 1);

  const duplicate = await createPostsTable(cms, ENV, cookie);
  assert.equal(duplicate.status, 409);
  assert.equal((await jsonOf(duplicate)).error.code, 'CONFLICT');

  const systemDdl = await request(cms, ENV, 'POST', '/admin/api/tables', {
    cookie,
    body: {
      name: '_cms_hack',
      columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
    },
  });
  assert.equal(systemDdl.status, 400);
  assert.equal((await jsonOf(systemDdl)).error.code, 'VALIDATION');

  const schemaRes = await request(cms, ENV, 'GET', '/admin/api/schema', { cookie });
  assert.equal(schemaRes.status, 200);
  const schemaData = (await jsonOf(schemaRes)).data as Json[];
  const names = schemaData.map((s) => s.name);
  assert.ok(names.includes('posts'));
  assert.ok(names.includes('_cms_users'));
  assert.ok(names.includes('_cms_roles'));
  const usersSchema = schemaData.find((s) => s.name === '_cms_users')!;
  assert.equal(
    (usersSchema.columns as Json[]).some((c) => c.name === 'password_hash'),
    false,
  );
  assert.equal(JSON.stringify(schemaData).includes('password_hash'), false);

  const p1 = await request(cms, ENV, 'POST', '/admin/api/items/posts', {
    cookie,
    body: { title: 'Hello', views: 5 },
  });
  assert.equal(p1.status, 201);
  const row1 = (await jsonOf(p1)).data as Json;
  assert.equal(row1.id, 1);
  assert.equal(row1.title, 'Hello');

  const p2 = await request(cms, ENV, 'POST', '/admin/api/items/posts', {
    cookie,
    body: { title: 'World', views: 2, author: 'bob' },
  });
  assert.equal(p2.status, 201);
  assert.equal(((await jsonOf(p2)).data as Json).id, 2);

  const missingRequired = await request(cms, ENV, 'POST', '/admin/api/items/posts', {
    cookie,
    body: { views: 1 },
  });
  assert.equal(missingRequired.status, 400);
  assert.equal((await jsonOf(missingRequired)).error.code, 'VALIDATION');

  const list = await request(cms, ENV, 'GET', '/admin/api/items/posts', { cookie });
  assert.equal(list.status, 200);
  const listBody = await jsonOf(list);
  assert.equal((listBody.data as Json[]).length, 2);
  assert.deepEqual(listBody.meta, { limit: 50, offset: 0 });

  // URL-encoded '&&' filter.
  const bothFilter = encodeURIComponent('views >= 2 && title != "Nope"');
  const both = await request(cms, ENV, 'GET', `/admin/api/items/posts?filter=${bothFilter}`, {
    cookie,
  });
  assert.equal(both.status, 200);
  assert.equal(((await jsonOf(both)).data as Json[]).length, 2);

  const narrowFilter = encodeURIComponent('views > 2 && title == "Hello"');
  const narrow = await request(cms, ENV, 'GET', `/admin/api/items/posts?filter=${narrowFilter}`, {
    cookie,
  });
  assert.equal(narrow.status, 200);
  const narrowRows = (await jsonOf(narrow)).data as Json[];
  assert.equal(narrowRows.length, 1);
  assert.equal(narrowRows[0]!.title, 'Hello');

  const orFilter = encodeURIComponent('views == 5 || title == "World"');
  const orRes = await request(cms, ENV, 'GET', `/admin/api/items/posts?filter=${orFilter}`, {
    cookie,
  });
  assert.equal(((await jsonOf(orRes)).data as Json[]).length, 2);

  const sorted = await request(cms, ENV, 'GET', '/admin/api/items/posts?sort=-views&limit=1', {
    cookie,
  });
  const sortedBody = await jsonOf(sorted);
  assert.equal((sortedBody.data as Json[]).length, 1);
  assert.equal((sortedBody.data as Json[])[0]!.title, 'Hello');
  assert.deepEqual(sortedBody.meta, { limit: 1, offset: 0 });

  const offset = await request(cms, ENV, 'GET', '/admin/api/items/posts?sort=id&limit=1&offset=1', {
    cookie,
  });
  const offsetRows = (await jsonOf(offset)).data as Json[];
  assert.equal(offsetRows.length, 1);
  assert.equal(offsetRows[0]!.title, 'World');

  const selected = await request(cms, ENV, 'GET', '/admin/api/items/posts?select=title', {
    cookie,
  });
  const selectedRows = (await jsonOf(selected)).data as Json[];
  assert.deepEqual(Object.keys(selectedRows[0]!), ['title']);

  const badFilter = await request(cms, ENV, 'GET', '/admin/api/items/posts?filter=oops', {
    cookie,
  });
  assert.equal(badFilter.status, 400);
  assert.equal((await jsonOf(badFilter)).error.code, 'VALIDATION');

  for (const qs of ['limit=-1', 'limit=abc', 'offset=-5', 'sort=bad-col', 'select=nope']) {
    const bad = await request(cms, ENV, 'GET', `/admin/api/items/posts?${qs}`, { cookie });
    assert.equal(bad.status, 400, qs);
    assert.equal((await jsonOf(bad)).error.code, 'VALIDATION', qs);
  }

  const get1 = await request(cms, ENV, 'GET', '/admin/api/items/posts/1', { cookie });
  assert.equal(get1.status, 200);
  assert.equal(((await jsonOf(get1)).data as Json).title, 'Hello');

  const get999 = await request(cms, ENV, 'GET', '/admin/api/items/posts/999', { cookie });
  assert.equal(get999.status, 404);
  assert.equal((await jsonOf(get999)).error.code, 'NOT_FOUND');

  const badPk = await request(cms, ENV, 'GET', '/admin/api/items/posts/abc', { cookie });
  assert.equal(badPk.status, 400);
  assert.equal((await jsonOf(badPk)).error.code, 'VALIDATION');

  const patched = await request(cms, ENV, 'PATCH', '/admin/api/items/posts/1', {
    cookie,
    body: { title: 'Hello 2', views: 9 },
  });
  assert.equal(patched.status, 200);
  assert.equal(((await jsonOf(patched)).data as Json).title, 'Hello 2');

  const patchMissing = await request(cms, ENV, 'PATCH', '/admin/api/items/posts/999', {
    cookie,
    body: { title: 'nope' },
  });
  assert.equal(patchMissing.status, 404);

  const patchPk = await request(cms, ENV, 'PATCH', '/admin/api/items/posts/1', {
    cookie,
    body: { id: 2 },
  });
  assert.equal(patchPk.status, 400);
  assert.equal((await jsonOf(patchPk)).error.code, 'VALIDATION');

  const invalidJson = await request(cms, ENV, 'POST', '/admin/api/items/posts', {
    cookie,
    rawBody: '{oops',
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(invalidJson.status, 400);

  const del = await request(cms, ENV, 'DELETE', '/admin/api/items/posts/2', { cookie });
  assert.equal(del.status, 204);
  assert.equal(await del.text(), '');
  const delAgain = await request(cms, ENV, 'DELETE', '/admin/api/items/posts/2', { cookie });
  assert.equal(delAgain.status, 404);

  const addCol = await request(cms, ENV, 'POST', '/admin/api/tables/posts/columns', {
    cookie,
    body: { name: 'extra', type: 'TEXT' },
  });
  assert.equal(addCol.status, 200);
  const addColSchema = (await jsonOf(addCol)).data as Json;
  assert.ok((addColSchema.columns as Json[]).some((c) => c.name === 'extra'));

  const addIdx = await request(cms, ENV, 'POST', '/admin/api/tables/posts/indexes', {
    cookie,
    body: { columns: ['author'] },
  });
  assert.equal(addIdx.status, 200);
  const addIdxSchema = (await jsonOf(addIdx)).data as Json;
  assert.ok(
    (addIdxSchema.indexes as Json[]).some((idx) =>
      (idx.columns as string[]).includes('author'),
    ),
  );

  const dropCol = await request(cms, ENV, 'DELETE', '/admin/api/tables/posts/columns/extra', {
    cookie,
  });
  assert.equal(dropCol.status, 200);
  assert.equal(
    ((await jsonOf(dropCol)).data as Json).columns.some((c: Json) => c.name === 'extra'),
    false,
  );

  const dropTable = await request(cms, ENV, 'DELETE', '/admin/api/tables/posts', { cookie });
  assert.equal(dropTable.status, 204);
  const goneTable = await request(cms, ENV, 'GET', '/admin/api/items/posts', { cookie });
  assert.equal(goneTable.status, 404);
});

// ---------------------------------------------------------------------------
// System tables via /items
// ---------------------------------------------------------------------------

test('system tables via /items: users hashing + hidden columns, roles canonicalization + permission invalidation', async () => {
  const cms = createCms(makeTestConfig({ seedAdminUser: SEED }));
  const cookie = await adminCookie(cms, ENV);
  assert.equal((await createPostsTable(cms, ENV, cookie)).status, 201);

  // _cms_users: never exposes password_hash.
  const usersRes = await request(cms, ENV, 'GET', '/admin/api/items/_cms_users', { cookie });
  assert.equal(usersRes.status, 200);
  const users = (await jsonOf(usersRes)).data as Json[];
  assert.equal(users.length, 1);
  assert.equal(users[0]!.username, 'root');
  for (const row of users) {
    assert.equal(Object.hasOwn(row, 'password_hash'), false);
    assert.equal(JSON.stringify(row).includes('password_hash'), false);
  }

  for (const qs of [
    `select=password_hash`,
    `sort=-password_hash`,
    `filter=${encodeURIComponent('password_hash == "x"')}`,
  ]) {
    const bad = await request(cms, ENV, 'GET', `/admin/api/items/_cms_users?${qs}`, { cookie });
    assert.equal(bad.status, 400, qs);
    assert.equal((await jsonOf(bad)).error.code, 'VALIDATION', qs);
  }

  const selectAll = await request(cms, ENV, 'GET', '/admin/api/items/_cms_users?select=*', {
    cookie,
  });
  // '*' is not a column; still must fail closed, not leak.
  assert.equal(selectAll.status, 400);

  // _cms_roles create/update.
  const roleCreate = await request(cms, ENV, 'POST', '/admin/api/items/_cms_roles', {
    cookie,
    body: {
      name: 'editor',
      table_permissions: JSON.stringify({ posts: ['read', 'write'] }),
      folder_permissions: JSON.stringify({ 'media/': ['read'] }),
    },
  });
  assert.equal(roleCreate.status, 201);
  const roleRow = (await jsonOf(roleCreate)).data as Json;
  assert.equal(roleRow.name, 'editor');
  assert.equal(typeof roleRow.table_permissions, 'string');
  assert.deepEqual(JSON.parse(roleRow.table_permissions), { posts: ['read', 'write'] });
  assert.deepEqual(JSON.parse(roleRow.folder_permissions), { 'media/': ['read'] });

  const dupRole = await request(cms, ENV, 'POST', '/admin/api/items/_cms_roles', {
    cookie,
    body: { name: 'editor' },
  });
  assert.equal(dupRole.status, 409);
  assert.equal((await jsonOf(dupRole)).error.code, 'CONFLICT');

  const badPermJson = await request(cms, ENV, 'POST', '/admin/api/items/_cms_roles', {
    cookie,
    body: { name: 'badrole', table_permissions: '{not json' },
  });
  assert.equal(badPermJson.status, 400);
  assert.equal((await jsonOf(badPermJson)).error.code, 'VALIDATION');

  const weirdRole = await request(cms, ENV, 'POST', '/admin/api/items/_cms_roles', {
    cookie,
    body: { name: 'weird', table_permissions: '{"posts":["read","fly"]}' },
  });
  assert.equal(weirdRole.status, 201);
  assert.deepEqual(JSON.parse(((await jsonOf(weirdRole)).data as Json).table_permissions), {
    posts: ['read'],
  });

  // _cms_users create via /items: password hashing, role validation, no hash leak.
  const userCreate = await request(cms, ENV, 'POST', '/admin/api/items/_cms_users', {
    cookie,
    body: {
      username: 'alice',
      email: 'alice@example.com',
      password: 'secretpass1',
      role: 'editor',
    },
  });
  assert.equal(userCreate.status, 201);
  const alice = (await jsonOf(userCreate)).data as Json;
  assert.equal(alice.username, 'alice');
  assert.equal(alice.email, 'alice@example.com');
  assert.equal(alice.role, 'editor');
  assert.equal(typeof alice.created_at, 'string');
  assert.equal(Object.hasOwn(alice, 'password_hash'), false);
  assert.equal(JSON.stringify(alice).includes('password_hash'), false);

  const aliceGet = await request(cms, ENV, 'GET', '/admin/api/items/_cms_users/alice', { cookie });
  assert.equal(aliceGet.status, 200);
  assert.equal(Object.hasOwn((await jsonOf(aliceGet)).data as Json, 'password_hash'), false);

  const hashWrite = await request(cms, ENV, 'POST', '/admin/api/items/_cms_users', {
    cookie,
    body: { username: 'evil', password: 'password123', password_hash: 'x' },
  });
  assert.equal(hashWrite.status, 400);

  const shortPass = await request(cms, ENV, 'POST', '/admin/api/items/_cms_users', {
    cookie,
    body: { username: 'shorty', password: 'short' },
  });
  assert.equal(shortPass.status, 400);

  const unknownRole = await request(cms, ENV, 'POST', '/admin/api/items/_cms_users', {
    cookie,
    body: { username: 'nobody', password: 'password123', role: 'nope' },
  });
  assert.equal(unknownRole.status, 400);

  const dupUser = await request(cms, ENV, 'POST', '/admin/api/items/_cms_users', {
    cookie,
    body: { username: 'alice', password: 'password123', role: 'editor' },
  });
  assert.equal(dupUser.status, 409);
  assert.equal((await jsonOf(dupUser)).error.code, 'CONFLICT');

  // Login with the created password works (hash was stored by the system hook).
  const aliceLogin = await login(cms, ENV, 'alice', 'secretpass1');
  assert.equal(aliceLogin.res.status, 200);
  assert.deepEqual(aliceLogin.body.data, {
    username: 'alice',
    role: 'editor',
    panel: false,
    permissions: {
      tables: { posts: ['read', 'write'] },
      folders: { 'media/': ['read'] },
    },
  });
  const aliceMe = await request(cms, ENV, 'GET', '/admin/api/auth/me', {
    cookie: aliceLogin.cookie,
  });
  const aliceMeData = (await jsonOf(aliceMe)).data as Json;
  assert.equal(aliceMeData.role, 'editor');
  assert.equal(aliceMeData.panel, false);
  assert.deepEqual(aliceMeData.permissions, {
    tables: { posts: ['read', 'write'] },
    folders: { 'media/': ['read'] },
  });

  // PATCH user email + password.
  const patchEmail = await request(cms, ENV, 'PATCH', '/admin/api/items/_cms_users/alice', {
    cookie,
    body: { email: 'alice2@example.com' },
  });
  assert.equal(patchEmail.status, 200);
  const patchedAlice = (await jsonOf(patchEmail)).data as Json;
  assert.equal(patchedAlice.email, 'alice2@example.com');
  assert.equal(Object.hasOwn(patchedAlice, 'password_hash'), false);

  const oldEmailLogin = await login(cms, ENV, 'alice@example.com', 'secretpass1');
  assert.equal(oldEmailLogin.res.status, 401);
  const newEmailLogin = await login(cms, ENV, 'alice2@example.com', 'secretpass1');
  assert.equal(newEmailLogin.res.status, 200);

  const patchPass = await request(cms, ENV, 'PATCH', '/admin/api/items/_cms_users/alice', {
    cookie,
    body: { password: 'newpassword1' },
  });
  assert.equal(patchPass.status, 200);
  assert.equal(Object.hasOwn((await jsonOf(patchPass)).data as Json, 'password_hash'), false);
  assert.equal((await login(cms, ENV, 'alice', 'secretpass1')).res.status, 401);
  assert.equal((await login(cms, ENV, 'alice', 'newpassword1')).res.status, 200);

  // Role permission update invalidates permissionsFor via version bump.
  const editorClient = await cms.as(ENV, 'editor');
  assert.equal((await editorClient.list('posts')).data.length >= 0, true);
  const createdByEditor = await editorClient.create('posts', { title: 'by editor' });
  assert.equal(createdByEditor.id, 1);

  const reduceRole = await request(cms, ENV, 'PATCH', '/admin/api/items/_cms_roles/editor', {
    cookie,
    body: { table_permissions: JSON.stringify({ posts: ['read'] }) },
  });
  assert.equal(reduceRole.status, 200);
  const editorAfter = await cms.as(ENV, 'editor');
  assert.equal((await editorAfter.list('posts')).data.length, 1);
  await assert.rejects(
    () => editorAfter.create('posts', { title: 'should fail' }),
    isHttpError(403, 'FORBIDDEN'),
  );

  const objectPerms = await request(cms, ENV, 'PATCH', '/admin/api/items/_cms_roles/editor', {
    cookie,
    body: { table_permissions: { posts: ['read', 'write'] } },
  });
  assert.equal(objectPerms.status, 200);
  assert.equal(
    typeof ((await jsonOf(objectPerms)).data as Json).table_permissions,
    'string',
  );
  const editorRestored = await cms.as(ENV, 'editor');
  const restoredRow = await editorRestored.create('posts', { title: 'restored' });
  assert.equal(restoredRow.title, 'restored');

  // Roles listing is available via /items/_cms_roles.
  const rolesRes = await request(cms, ENV, 'GET', '/admin/api/items/_cms_roles', { cookie });
  assert.equal(rolesRes.status, 200);
  const roleNames = ((await jsonOf(rolesRes)).data as Json[]).map((r) => r.name);
  assert.ok(roleNames.includes(''));
  assert.ok(roleNames.includes('admin'));
  assert.ok(roleNames.includes('editor'));

  // Delete user via /items.
  const delAlice = await request(cms, ENV, 'DELETE', '/admin/api/items/_cms_users/alice', {
    cookie,
  });
  assert.equal(delAlice.status, 204);
  const missingAlice = await request(cms, ENV, 'GET', '/admin/api/items/_cms_users/alice', {
    cookie,
  });
  assert.equal(missingAlice.status, 404);
});

// ---------------------------------------------------------------------------
// Cache + invalidation
// ---------------------------------------------------------------------------

test('query cache: identical GETs hit once, writes/DDL invalidate; cache disabled bypasses', async () => {
  const counting = countingDriver(makeDb());
  const blob = makeBlob();
  const config = makeTestConfig({ sql: counting.driver, blob, seedAdminUser: SEED });
  const cms = createCms(config);
  const cookie = await adminCookie(cms, ENV);
  assert.equal((await createPostsTable(cms, ENV, cookie)).status, 201);

  for (const title of ['one', 'two']) {
    const res = await request(cms, ENV, 'POST', '/admin/api/items/posts', {
      cookie,
      body: { title, views: 1 },
    });
    assert.equal(res.status, 201);
  }

  // Warm admin permission cache without touching item data queries.
  const me = await request(cms, ENV, 'GET', '/admin/api/auth/me', { cookie });
  assert.equal(me.status, 200);

  counting.reset();
  const first = await request(cms, ENV, 'GET', '/admin/api/items/posts?limit=10', { cookie });
  assert.equal(first.status, 200);
  assert.equal(((await jsonOf(first)).data as Json[]).length, 2);
  const second = await request(cms, ENV, 'GET', '/admin/api/items/posts?limit=10', { cookie });
  assert.equal(second.status, 200);
  assert.equal(counting.stats.all, 1, 'second identical GET should be a cache hit');

  // Write through API bumps the version -> cache miss, sees new row.
  const add = await request(cms, ENV, 'POST', '/admin/api/items/posts', {
    cookie,
    body: { title: 'three', views: 3 },
  });
  assert.equal(add.status, 201);
  counting.reset();
  const afterWrite = await request(cms, ENV, 'GET', '/admin/api/items/posts?limit=10', {
    cookie,
  });
  const afterWriteRows = (await jsonOf(afterWrite)).data as Json[];
  assert.equal(afterWriteRows.length, 3);
  assert.ok(afterWriteRows.some((r) => r.title === 'three'));
  assert.equal(counting.stats.all, 1);

  // DDL invalidation: adding a column changes the schema/query and bumps version.
  const ddl = await request(cms, ENV, 'POST', '/admin/api/tables/posts/columns', {
    cookie,
    body: { name: 'extra', type: 'TEXT' },
  });
  assert.equal(ddl.status, 200);
  const afterDdl = await request(cms, ENV, 'GET', '/admin/api/items/posts?limit=10', {
    cookie,
  });
  const afterDdlRows = (await jsonOf(afterDdl)).data as Json[];
  assert.equal(afterDdlRows.length, 3);
  assert.equal(afterDdlRows[0]!.extra, null);
  assert.equal(Object.hasOwn(afterDdlRows[0]!, 'extra'), true);

  // cache: { enabled: false } bypasses all data caching.
  const counting2 = countingDriver(counting.driver);
  const cmsNoCache = createCms(
    makeTestConfig({
      sql: counting2.driver,
      blob,
      seedAdminUser: SEED,
      cache: { enabled: false },
    }),
  );
  await cmsNoCache.ensureStarted(ENV);
  const client = await cmsNoCache.connect(ENV, makeCaller('admin', fullPermissions()));
  counting2.reset();
  assert.equal((await client.list('posts')).data.length, 3);
  assert.equal((await client.list('posts')).data.length, 3);
  assert.equal(counting2.stats.all, 2, 'cache disabled should query every time');
});

// ---------------------------------------------------------------------------
// Files via HTTP
// ---------------------------------------------------------------------------

test('files over HTTP: put/get/head/range/304/delete/list + RBAC denial', async () => {
  const cms = createCms(makeTestConfig({ seedAdminUser: SEED }));
  const cookie = await adminCookie(cms, ENV);

  const putHello = await request(cms, ENV, 'PUT', '/admin/api/files/media/hello.txt', {
    cookie,
    rawBody: 'hello world',
    headers: { 'content-type': 'text/plain' },
  });
  assert.equal(putHello.status, 200);
  const helloMeta = (await jsonOf(putHello)).data as Json;
  assert.equal(helloMeta.key, 'media/hello.txt');
  assert.equal(helloMeta.size, 11);
  assert.equal(helloMeta.contentType, 'text/plain');
  assert.equal(typeof helloMeta.etag, 'string');

  assert.equal(
    (
      await request(cms, ENV, 'PUT', '/admin/api/files/media/zzz.txt', {
        cookie,
        rawBody: 'zzz',
        headers: { 'content-type': 'text/plain' },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(cms, ENV, 'PUT', '/admin/api/files/media/sub/a.bin', {
        cookie,
        rawBody: new Uint8Array([1, 2, 3, 4]),
        headers: { 'content-type': 'application/octet-stream' },
      })
    ).status,
    200,
  );

  const getHello = await request(cms, ENV, 'GET', '/admin/api/files/media/hello.txt', {
    cookie,
  });
  assert.equal(getHello.status, 200);
  assert.equal(await getHello.text(), 'hello world');
  assert.equal(getHello.headers.get('content-type'), 'text/plain');
  assert.equal(getHello.headers.get('content-length'), '11');
  assert.equal(getHello.headers.get('accept-ranges'), 'bytes');
  assert.equal(getHello.headers.get('cache-control'), null);
  const etag = getHello.headers.get('etag') ?? '';
  assert.match(etag, /^".+"$/);

  const head = await request(cms, ENV, 'HEAD', '/admin/api/files/media/hello.txt', {
    cookie,
  });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '11');
  assert.equal(await head.text(), '');

  const range1 = await request(cms, ENV, 'GET', '/admin/api/files/media/hello.txt', {
    cookie,
    headers: { range: 'bytes=0-4' },
  });
  assert.equal(range1.status, 206);
  assert.equal(await range1.text(), 'hello');
  assert.equal(range1.headers.get('content-range'), 'bytes 0-4/11');
  assert.equal(range1.headers.get('content-length'), '5');

  const range2 = await request(cms, ENV, 'GET', '/admin/api/files/media/hello.txt', {
    cookie,
    headers: { range: 'bytes=6-' },
  });
  assert.equal(range2.status, 206);
  assert.equal(await range2.text(), 'world');
  assert.equal(range2.headers.get('content-range'), 'bytes 6-10/11');

  const rangeBad = await request(cms, ENV, 'GET', '/admin/api/files/media/hello.txt', {
    cookie,
    headers: { range: 'bytes=99-' },
  });
  assert.equal(rangeBad.status, 416);
  assert.equal(rangeBad.headers.get('content-range'), 'bytes */11');
  assert.equal((await jsonOf(rangeBad)).error.code, 'VALIDATION');

  const notModified = await request(cms, ENV, 'GET', '/admin/api/files/media/hello.txt', {
    cookie,
    headers: { 'if-none-match': etag },
  });
  assert.equal(notModified.status, 304);
  assert.equal(await notModified.text(), '');

  const list = await request(cms, ENV, 'GET', '/admin/api/files/media/', { cookie });
  assert.equal(list.status, 200);
  const listBody = await jsonOf(list);
  const entries = listBody.data as Json[];
  assert.deepEqual(
    entries.map((e) => e.name),
    ['sub', 'hello.txt', 'zzz.txt'],
  );
  assert.equal(entries[0]!.isFolder, true);
  assert.equal(entries[0]!.key, 'media/sub/');
  assert.equal(entries[1]!.isFolder, false);
  assert.equal(entries[1]!.size, 11);
  assert.equal(listBody.meta.cursor, null);

  const rootList = await request(cms, ENV, 'GET', '/admin/api/files', { cookie });
  assert.equal(rootList.status, 200);
  const rootEntries = (await jsonOf(rootList)).data as Json[];
  assert.equal(rootEntries[0]!.isFolder, true);
  assert.equal(rootEntries[0]!.key, 'media/');

  // Cursor pagination across smaller pages collects every entry once.
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 10; i++) {
    const qs = cursor === null ? '?limit=1' : `?limit=1&cursor=${encodeURIComponent(cursor)}`;
    const page = await request(cms, ENV, 'GET', `/admin/api/files/media/${qs}`, { cookie });
    assert.equal(page.status, 200);
    const pageBody = await jsonOf(page);
    for (const entry of pageBody.data as Json[]) seen.push(entry.name);
    cursor = pageBody.meta.cursor as string | null;
    if (cursor === null) break;
  }
  assert.deepEqual(seen.sort(), ['hello.txt', 'sub', 'zzz.txt']);

  const del = await request(cms, ENV, 'DELETE', '/admin/api/files/media/zzz.txt', { cookie });
  assert.equal(del.status, 204);
  assert.equal(
    (await request(cms, ENV, 'GET', '/admin/api/files/media/zzz.txt', { cookie })).status,
    404,
  );
  assert.equal(
    (await request(cms, ENV, 'DELETE', '/admin/api/files/media/zzz.txt', { cookie })).status,
    404,
  );

  const badKey = await request(cms, ENV, 'PUT', '/admin/api/files/media/', {
    cookie,
    rawBody: 'x',
  });
  assert.equal(badKey.status, 400);
  assert.equal((await jsonOf(badKey)).error.code, 'VALIDATION');

  // RBAC: folder-scoped reader.
  assert.equal(
    (
      await request(cms, ENV, 'POST', '/admin/api/items/_cms_roles', {
        cookie,
        body: {
          name: 'media-reader',
          folder_permissions: JSON.stringify({ 'public/': ['read'] }),
        },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(cms, ENV, 'POST', '/admin/api/items/_cms_users', {
        cookie,
        body: { username: 'bob', password: 'bobpassword1', role: 'media-reader' },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(cms, ENV, 'PUT', '/admin/api/files/public/readme.txt', {
        cookie,
        rawBody: 'public doc',
        headers: { 'content-type': 'text/plain' },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(cms, ENV, 'PUT', '/admin/api/files/private/secret.txt', {
        cookie,
        rawBody: 'secret',
        headers: { 'content-type': 'text/plain' },
      })
    ).status,
    200,
  );

  const bob = await login(cms, ENV, 'bob', 'bobpassword1');
  assert.equal(bob.res.status, 200);
  const bobCookie = bob.cookie;

  const bobRead = await request(cms, ENV, 'GET', '/admin/api/files/public/readme.txt', {
    cookie: bobCookie,
  });
  assert.equal(bobRead.status, 200);
  assert.equal(await bobRead.text(), 'public doc');

  const bobPrivate = await request(cms, ENV, 'GET', '/admin/api/files/private/secret.txt', {
    cookie: bobCookie,
  });
  assert.equal(bobPrivate.status, 403);
  assert.equal((await jsonOf(bobPrivate)).error.code, 'FORBIDDEN');

  const bobWrite = await request(cms, ENV, 'PUT', '/admin/api/files/public/new.txt', {
    cookie: bobCookie,
    rawBody: 'nope',
  });
  assert.equal(bobWrite.status, 403);

  const bobDelete = await request(cms, ENV, 'DELETE', '/admin/api/files/public/readme.txt', {
    cookie: bobCookie,
  });
  assert.equal(bobDelete.status, 403);

  const bobDir = await request(cms, ENV, 'GET', '/admin/api/files/private/', {
    cookie: bobCookie,
  });
  assert.equal(bobDir.status, 403);

  const bobPublicDir = await request(cms, ENV, 'GET', '/admin/api/files/public/', {
    cookie: bobCookie,
  });
  assert.equal(bobPublicDir.status, 200);
  assert.deepEqual(
    ((await jsonOf(bobPublicDir)).data as Json[]).map((e) => e.name),
    ['readme.txt'],
  );

  const bobRoot = await request(cms, ENV, 'GET', '/admin/api/files', { cookie: bobCookie });
  assert.equal(bobRoot.status, 200);
  assert.deepEqual(
    ((await jsonOf(bobRoot)).data as Json[]).map((e) => e.key),
    ['public/'],
  );

  const bobMedia = await request(cms, ENV, 'GET', '/admin/api/files/media/hello.txt', {
    cookie: bobCookie,
  });
  assert.equal(bobMedia.status, 403);

  const anonRead = await request(cms, ENV, 'GET', '/admin/api/files/public/readme.txt');
  assert.equal(anonRead.status, 401);
  const anonWrite = await request(cms, ENV, 'PUT', '/admin/api/files/public/readme.txt', {
    rawBody: 'x',
  });
  assert.equal(anonWrite.status, 401);
});

// ---------------------------------------------------------------------------
// Role-change snapshot semantics
// ---------------------------------------------------------------------------

test('role changes apply only after re-login; existing cookie keeps old role permissions', async () => {
  const cms = createCms(makeTestConfig({ seedAdminUser: SEED }));
  const cookie = await adminCookie(cms, ENV);
  assert.equal((await createPostsTable(cms, ENV, cookie)).status, 201);

  for (const role of ['author', 'viewer']) {
    const res = await request(cms, ENV, 'POST', '/admin/api/items/_cms_roles', {
      cookie,
      body: {
        name: role,
        table_permissions: JSON.stringify({
          posts: role === 'author' ? ['read', 'write'] : ['read'],
        }),
      },
    });
    assert.equal(res.status, 201);
  }

  const carolCreate = await request(cms, ENV, 'POST', '/admin/api/items/_cms_users', {
    cookie,
    body: { username: 'carol', password: 'carolpass1', role: 'author' },
  });
  assert.equal(carolCreate.status, 201);

  const firstLogin = await login(cms, ENV, 'carol', 'carolpass1');
  assert.equal(firstLogin.res.status, 200);
  assert.equal(firstLogin.body.data.role, 'author');
  const oldCookie = firstLogin.cookie;

  const created = await request(cms, ENV, 'POST', '/admin/api/items/posts', {
    cookie: oldCookie,
    body: { title: 'by carol' },
  });
  assert.equal(created.status, 201);

  const changeRole = await request(cms, ENV, 'PATCH', '/admin/api/items/_cms_users/carol', {
    cookie,
    body: { role: 'viewer' },
  });
  assert.equal(changeRole.status, 200);
  assert.equal(((await jsonOf(changeRole)).data as Json).role, 'viewer');

  // Existing cookie still snapshots role 'author'.
  const oldMe = await request(cms, ENV, 'GET', '/admin/api/auth/me', { cookie: oldCookie });
  assert.deepEqual((await jsonOf(oldMe)).data, {
    username: 'carol',
    role: 'author',
    panel: false,
    permissions: { tables: { posts: ['read', 'write'] }, folders: {} },
  });
  const oldWrite = await request(cms, ENV, 'POST', '/admin/api/items/posts', {
    cookie: oldCookie,
    body: { title: 'still allowed' },
  });
  assert.equal(oldWrite.status, 201);

  // Fresh login picks up the new role.
  const secondLogin = await login(cms, ENV, 'carol', 'carolpass1');
  assert.equal(secondLogin.res.status, 200);
  assert.equal(secondLogin.body.data.role, 'viewer');
  const newCookie = secondLogin.cookie;

  const newMe = await request(cms, ENV, 'GET', '/admin/api/auth/me', { cookie: newCookie });
  assert.deepEqual((await jsonOf(newMe)).data, {
    username: 'carol',
    role: 'viewer',
    panel: false,
    permissions: { tables: { posts: ['read'] }, folders: {} },
  });

  const newWrite = await request(cms, ENV, 'POST', '/admin/api/items/posts', {
    cookie: newCookie,
    body: { title: 'blocked' },
  });
  assert.equal(newWrite.status, 403);
  assert.equal((await jsonOf(newWrite)).error.code, 'FORBIDDEN');

  const newList = await request(cms, ENV, 'GET', '/admin/api/items/posts', { cookie: newCookie });
  assert.equal(newList.status, 200);
});

// ---------------------------------------------------------------------------
// opts.caller override + connect/admin/as/asUser + client surface
// ---------------------------------------------------------------------------

test('opts.caller override, connect/admin/as/asUser, client CRUD/list/get/schema/files', async () => {
  const cms = createCms(
    makeTestConfig({ seedAdminUser: SEED, defaultLimit: 2, maxLimit: 3 }),
  );
  const ghost: Caller = {
    username: 'ghost',
    role: 'admin',
    system: false,
    permissions: fullPermissions(),
  };

  // opts.caller bypasses cookie resolution entirely.
  const noCaller = await request(cms, ENV, 'GET', '/admin/api/auth/me');
  assert.equal(noCaller.status, 401);
  const overrideMe = await request(cms, ENV, 'GET', '/admin/api/auth/me', { caller: ghost });
  assert.equal(overrideMe.status, 200);
  assert.deepEqual((await jsonOf(overrideMe)).data, {
    username: 'ghost',
    role: 'admin',
    panel: false,
    permissions: fullPermissions(),
  });
  const overrideDdl = await request(cms, ENV, 'POST', '/admin/api/tables', {
    caller: ghost,
    body: POSTS_SPEC,
  });
  assert.equal(overrideDdl.status, 201);
  for (const title of ['A', 'B', 'C']) {
    const res = await request(cms, ENV, 'POST', '/admin/api/items/posts', {
      caller: ghost,
      body: { title },
    });
    assert.equal(res.status, 201);
  }

  const admin = await cms.admin(ENV);
  assert.equal(admin.caller.username, null);
  assert.equal(admin.caller.role, 'admin');
  assert.equal(admin.caller.system, true);
  assert.equal(admin.caller.panel, true);
  assert.deepEqual(admin.caller.permissions, fullPermissions());
  assert.equal(typeof admin.sql.all, 'function');

  // Setup roles/users for as/asUser/connect.
  await admin.create('_cms_roles', {
    name: 'editor',
    table_permissions: JSON.stringify({ posts: ['read', 'write'], _cms_roles: ['read'] }),
    folder_permissions: JSON.stringify({ 'docs/': ['read'] }),
  });
  await admin.create('_cms_roles', {
    name: 'viewer',
    table_permissions: JSON.stringify({ posts: ['read'] }),
  });
  await admin.create('_cms_users', {
    username: 'alice',
    email: null,
    password: 'alicepass1',
    role: 'editor',
  });

  // Client list: defaults, clamp, filter, select, sort, offset, validation.
  const defList = await admin.list('posts');
  assert.equal(defList.data.length, 2);
  assert.deepEqual(defList.meta, { limit: 2, offset: 0 });

  const clamped = await admin.list('posts', { limit: 999 });
  assert.equal(clamped.data.length, 3);
  assert.deepEqual(clamped.meta, { limit: 3, offset: 0 });

  const filtered = await admin.list('posts', {
    filter: 'title >= "B" && title != "C"',
    select: ['title'],
    sort: [{ column: 'title', direction: 'desc' }],
    limit: 1,
    offset: 0,
  });
  assert.equal(filtered.data.length, 1);
  assert.deepEqual(filtered.data[0], { title: 'B' });
  assert.deepEqual(filtered.meta, { limit: 1, offset: 0 });

  const offsetList = await admin.list('posts', {
    select: ['title'],
    sort: [{ column: 'title', direction: 'asc' }],
    limit: 5,
    offset: 1,
  });
  assert.deepEqual(offsetList.data.map((r) => r.title), ['B', 'C']);
  assert.deepEqual(offsetList.meta, { limit: 3, offset: 1 });

  for (const badOpts of [
    { limit: -1 },
    { limit: 1.5 },
    { limit: Number.NaN },
    { offset: -1 },
    { filter: 'bad' },
    { filter: 'nope == 1' },
    { select: ['missing'] },
  ]) {
    await assert.rejects(() => admin.list('posts', badOpts), isHttpError(400, 'VALIDATION'));
  }

  // Unsafe integers (>= 2^53) reject cleanly with VALIDATION 400, never reach SQLite.
  const hugeInt = 999999999999999999999;
  const connectedClient = await cms.connect(ENV, makeCaller('admin', fullPermissions()));
  await assert.rejects(
    () => connectedClient.list('posts', { offset: hugeInt }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => connectedClient.list('posts', { limit: hugeInt }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => admin.list('posts', { offset: hugeInt }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => admin.list('posts', { limit: hugeInt }),
    isHttpError(400, 'VALIDATION'),
  );

  // HTTP query path uses the same safe-integer validation (400 JSON, not 500).
  for (const param of [`offset=${'9'.repeat(30)}`, `limit=${'9'.repeat(30)}`]) {
    const hugeRes = await request(cms, ENV, 'GET', `/admin/api/items/posts?${param}`, {
      caller: ghost,
    });
    assert.equal(hugeRes.status, 400, param);
    assert.equal(hugeRes.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal((await jsonOf(hugeRes)).error.code, 'VALIDATION', param);
  }

  // Client get/update/remove/create/query.
  const got = await admin.get('posts', 1);
  assert.equal(got?.title, 'A');
  assert.equal(await admin.get('posts', 999), null);
  await assert.rejects(() => admin.get('posts', {}), isHttpError(400, 'VALIDATION'));
  await assert.rejects(() => admin.get('posts', 1.5), isHttpError(400, 'VALIDATION'));
  await assert.rejects(() => admin.get('posts', hugeInt), isHttpError(400, 'VALIDATION'));
  await assert.rejects(
    () => admin.get('posts', Number.POSITIVE_INFINITY),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(() => admin.get('posts', '1'), isHttpError(400, 'VALIDATION'));

  const textPkRow = await admin.get('_cms_users', 'root');
  assert.equal(textPkRow?.username, 'root');
  assert.equal(Object.hasOwn(textPkRow ?? {}, 'password_hash'), false);
  await assert.rejects(() => admin.get('_cms_users', 123), isHttpError(400, 'VALIDATION'));

  const updated = await admin.update('posts', 1, { title: 'A2' });
  assert.equal(updated?.title, 'A2');
  assert.equal(await admin.update('posts', 999, { title: 'x' }), null);

  assert.equal(await admin.remove('posts', 2), true);
  assert.equal(await admin.remove('posts', 2), false);

  const made = await admin.create('posts', { title: 'D' });
  assert.equal(made.title, 'D');
  assert.equal(typeof made.id, 'number');

  const queried = await admin.query('posts', {
    filter: { kind: 'cmp', column: 'id', op: '>=', value: 1 },
    select: null,
    sort: [{ column: 'id', direction: 'asc' }],
    limit: 10,
    offset: 0,
  });
  assert.equal(queried.length, 3);

  // schema(): filtered by permission, hidden columns stripped, cache never mutated.
  const schemas = await admin.schema();
  const schemaNames = schemas.map((s) => s.name);
  assert.ok(schemaNames.includes('posts'));
  assert.ok(schemaNames.includes('_cms_users'));
  assert.ok(schemaNames.includes('_cms_roles'));
  assert.equal(JSON.stringify(schemas).includes('password_hash'), false);
  const usersSchema = schemas.find((s) => s.name === '_cms_users')!;
  assert.deepEqual(usersSchema.primaryKey, ['username']);
  assert.equal(usersSchema.columns.some((c) => c.name === 'password_hash'), false);
  assert.equal(usersSchema.columns.length, 4);
  usersSchema.columns.push({
    name: 'fake',
    type: 'TEXT',
    notNull: false,
    pk: false,
    autoIncrement: false,
    default: null,
  });
  usersSchema.primaryKey.push('fake');
  const schemasAgain = await admin.schema();
  const usersAgain = schemasAgain.find((s) => s.name === '_cms_users')!;
  assert.equal(usersAgain.columns.length, 4);
  assert.deepEqual(usersAgain.primaryKey, ['username']);

  // connect(env): anonymous default is denied.
  const anon = await cms.connect(ENV);
  assert.equal(anon.caller.username, null);
  assert.equal(anon.caller.role, '');
  assert.equal(anon.caller.system, false);
  assert.equal(anon.caller.panel, false);
  await assert.rejects(() => anon.list('posts'), isHttpError(401, 'UNAUTHENTICATED'));
  await assert.rejects(() => anon.files.list(''), isHttpError(401, 'UNAUTHENTICATED'));
  assert.deepEqual(await anon.schema(), []);

  // connect(env, caller): explicit caller used as-is.
  const explicit: Caller = {
    username: 'explicit',
    role: 'editor',
    system: false,
    permissions: { tables: { posts: ['read'] }, folders: {} },
  };
  const explicitClient = await cms.connect(ENV, explicit);
  assert.equal(explicitClient.caller, explicit);
  assert.equal((await explicitClient.list('posts', { limit: 10 })).data.length, 3);
  await assert.rejects(
    () => explicitClient.create('posts', { title: 'nope' }),
    isHttpError(403, 'FORBIDDEN'),
  );

  // as(env, role): system role caller with resolved permissions.
  const editor = await cms.as(ENV, 'editor');
  assert.equal(editor.caller.username, null);
  assert.equal(editor.caller.role, 'editor');
  assert.equal(editor.caller.system, true);
  assert.equal(editor.caller.panel, false);
  assert.equal((await editor.list('posts', { limit: 10 })).data.length, 3);
  const editorCreated = await editor.create('posts', { title: 'E' });
  assert.equal(editorCreated.title, 'E');
  const editorSchema = await editor.schema();
  assert.deepEqual(
    editorSchema.map((s) => s.name).sort(),
    ['_cms_roles', 'posts'],
  );
  await assert.rejects(
    () => editor.get('_cms_users', 'root'),
    isHttpError(403, 'FORBIDDEN'),
  );
  const missingRole = await cms.as(ENV, 'no-such-role');
  assert.deepEqual(missingRole.caller.permissions, { tables: {}, folders: {} });
  assert.equal(missingRole.caller.panel, false);
  await assert.rejects(() => missingRole.list('posts'), isHttpError(403, 'FORBIDDEN'));

  // asUser(env, username): uses stored role and user identity.
  const alice = await cms.asUser(ENV, 'alice');
  assert.equal(alice.caller.username, 'alice');
  assert.equal(alice.caller.role, 'editor');
  assert.equal(alice.caller.system, false);
  assert.equal(alice.caller.panel, false);
  assert.equal((await alice.list('posts', { limit: 10 })).data.length >= 3, true);
  await assert.rejects(() => cms.asUser(ENV, 'nobody'), isHttpError(404, 'NOT_FOUND'));

  await admin.update('_cms_users', 'alice', { role: 'viewer' });
  const aliceAfter = await cms.asUser(ENV, 'alice');
  assert.equal(aliceAfter.caller.role, 'viewer');
  assert.equal(aliceAfter.caller.panel, false);
  await assert.rejects(
    () => aliceAfter.create('posts', { title: 'nope' }),
    isHttpError(403, 'FORBIDDEN'),
  );
  assert.deepEqual(
    (await aliceAfter.schema()).map((s) => s.name),
    ['posts'],
  );

  // files client methods via admin; range/head/list/delete; permission denials via editor.
  const put = await admin.files.put('docs/a.txt', new Uint8Array([104, 105]), {
    contentType: 'text/plain',
    custom: { tag: 'one' },
  });
  assert.equal(put.key, 'docs/a.txt');
  assert.equal(put.size, 2);
  assert.equal(typeof put.etag, 'string');
  const head = await admin.files.head('docs/a.txt');
  assert.equal(head?.contentType, 'text/plain');
  assert.equal(await admin.files.head('docs/missing.txt'), null);

  const obj = await admin.files.get('docs/a.txt');
  assert.ok(obj);
  assert.equal(await new Response(obj.body).text(), 'hi');
  const partial = await admin.files.get('docs/a.txt', { range: { offset: 1, length: 1 } });
  assert.ok(partial);
  assert.equal(await new Response(partial.body).text(), 'i');
  assert.equal(await admin.files.get('docs/missing.txt'), null);

  const listed = await admin.files.list('docs/');
  assert.deepEqual(
    listed.entries.map((e) => [e.name, e.key, e.isFolder]),
    [['a.txt', 'docs/a.txt', false]],
  );
  assert.equal(listed.cursor, null);

  const editorFiles = await editor.files.list('docs/');
  assert.equal(editorFiles.entries.length, 1);
  await assert.rejects(
    () => editor.files.put('docs/b.txt', new Uint8Array([1])),
    isHttpError(403, 'FORBIDDEN'),
  );
  await assert.rejects(
    () => editor.files.get('other.txt'),
    isHttpError(403, 'FORBIDDEN'),
  );

  assert.equal(await admin.files.delete('docs/a.txt'), true);
  assert.equal(await admin.files.delete('docs/a.txt'), false);
  assert.equal(await admin.files.head('docs/a.txt'), null);
});

// ---------------------------------------------------------------------------
// Config resolver: lazy, once, env passed; basePath '/'
// ---------------------------------------------------------------------------

test('config resolver: lazy once per instance, env passed, root basePath works', async () => {
  const calls: string[] = [];
  let startupCount = 0;
  const sql = makeDb();
  const blob = makeBlob();
  const cms = createCms<{ tag: string }>((env) => {
    calls.push(env.tag);
    return makeTestConfig({
      sql,
      blob,
      basePath: '/',
      seedAdminUser: SEED,
      sessionTtlSec: 60,
      hooks: [
        {
          event: 'lifecycle.startup',
          before() {
            startupCount++;
          },
        },
      ],
    });
  });

  assert.equal(calls.length, 0);

  const root = await request(cms, { tag: 'one' }, 'GET', '/whatever');
  assert.equal(root.status, 200);
  assert.equal(root.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.deepEqual(calls, ['one']);
  assert.equal(startupCount, 1);

  const schema = await request(cms, { tag: 'two' }, 'GET', '/api/schema');
  assert.equal(schema.status, 200);
  assert.deepEqual((await jsonOf(schema)).data, []);
  assert.deepEqual(calls, ['one']);

  await cms.ensureStarted({ tag: 'three' });
  await cms.migrate({ tag: 'four' });
  assert.deepEqual(calls, ['one']);
  assert.equal(startupCount, 1);

  const loginRes = await login(cms, { tag: 'two' }, SEED.username, SEED.password, '');
  assert.equal(loginRes.res.status, 200);
  assert.match(loginRes.setCookie, /Path=\//);
  assert.match(loginRes.setCookie, /Max-Age=60/);
  const me = await request(cms, { tag: 'two' }, 'GET', '/api/auth/me', {
    cookie: loginRes.cookie,
  });
  assert.deepEqual((await jsonOf(me)).data, {
    username: 'root',
    role: 'admin',
    panel: true,
    permissions: fullPermissions(),
  });

  // '/admin/api/schema' is inside the asset zone when basePath is '/'.
  const asset = await request(cms, { tag: 'two' }, 'GET', '/admin/api/schema');
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('content-type'), 'text/html; charset=utf-8');

  const missingAsset = await request(cms, { tag: 'two' }, 'GET', '/missing.js');
  assert.equal(missingAsset.status, 404);

  // Resolver throwing propagates on first call.
  const throwing = createCms<{ tag: string }>(() => {
    throw new Error('no config');
  });
  await assert.rejects(() => throwing.ensureStarted({ tag: 'x' }), /no config/);
});

// ---------------------------------------------------------------------------
// Hook wiring: auth, rows hook composition, files, rows.insert/auth.login overrides
// ---------------------------------------------------------------------------

test('config hooks wiring: authenticate, system hook composition, files, rows.insert/auth.login overrides', async () => {
  const fileOps: string[] = [];
  let beforeCalls = 0;
  const hooks: Hook[] = [
    {
      event: 'auth.authenticate',
      before(ctx) {
        const user = ctx.request.headers.get('x-hook-user');
        if (user === null || user === '') {
          ctx.input.caller = null;
          return;
        }
        ctx.input.caller = {
          username: user,
          role: 'admin',
          system: false,
          permissions: fullPermissions(),
        };
      },
    },
    {
      event: 'rows.select',
      before(ctx) {
        beforeCalls++;
        if (ctx.input.table === 'posts') {
          ctx.input.query.limit = 1;
        }
      },
    },
    {
      event: 'rows.select',
      after(ctx) {
        if (ctx.input.table === '_cms_users') {
          ctx.result = ctx.result.map((row) => ({ ...row, tagged: true }));
        }
      },
    },
    {
      event: 'files.write',
      before(ctx) {
        fileOps.push(`write:${ctx.input.key}`);
        if (ctx.input.key === 'denied.txt') {
          throw new HttpError(403, 'FORBIDDEN', 'file hook denied');
        }
      },
    },
    {
      event: 'files.read',
      before(ctx) {
        fileOps.push(`read:${ctx.input.key}`);
      },
    },
    {
      event: 'files.list',
      before(ctx) {
        fileOps.push(`list:${ctx.input.prefix}`);
      },
    },
    {
      event: 'rows.insert',
      match: (ctx) => ctx.input.table.toLowerCase() === '_cms_users',
      before(ctx) {
        if (ctx.input.values.username === 'hooked') {
          ctx.input.values.role = 'editor';
        }
      },
    },
    {
      event: 'auth.login',
      after(ctx) {
        if (ctx.result.user.username === 'hooked') {
          ctx.result.role = 'viewer';
        }
      },
    },
  ];

  const cms = createCms(makeTestConfig({ seedAdminUser: SEED, hooks }));

  const admin = await cms.admin(ENV);
  await admin.create('_cms_roles', {
    name: 'editor',
    table_permissions: JSON.stringify({ posts: ['read', 'write'] }),
  });
  await admin.create('_cms_roles', {
    name: 'viewer',
    table_permissions: JSON.stringify({ posts: ['read'] }),
  });

  // authenticate hook: header grants caller; missing header falls back to anonymous.
  const ddl = await request(cms, ENV, 'POST', '/admin/api/tables', {
    headers: { 'x-hook-user': 'operator' },
    body: POSTS_SPEC,
  });
  assert.equal(ddl.status, 201);
  const noHeaderDdl = await request(cms, ENV, 'GET', '/admin/api/auth/me');
  assert.equal(noHeaderDdl.status, 401);
  const hookMe = await request(cms, ENV, 'GET', '/admin/api/auth/me', {
    headers: { 'x-hook-user': 'hooky' },
  });
  assert.deepEqual((await jsonOf(hookMe)).data, {
    username: 'hooky',
    role: 'admin',
    panel: false,
    permissions: fullPermissions(),
  });

  for (const title of ['one', 'two', 'three']) {
    const res = await request(cms, ENV, 'POST', '/admin/api/items/posts', {
      headers: { 'x-hook-user': 'operator' },
      body: { title },
    });
    assert.equal(res.status, 201);
  }
  beforeCalls = 0;

  // User rows.select before runs after system before and mutates the query.
  const limited = await request(cms, ENV, 'GET', '/admin/api/items/posts', {
    headers: { 'x-hook-user': 'operator' },
  });
  assert.equal(limited.status, 200);
  const limitedBody = await jsonOf(limited);
  assert.equal((limitedBody.data as Json[]).length, 1);
  assert.deepEqual(limitedBody.meta, { limit: 1, offset: 0 });
  assert.ok(beforeCalls > 0);

  // User rows.select after runs before system after: tag survives, password_hash does not.
  const usersRes = await request(cms, ENV, 'GET', '/admin/api/items/_cms_users', {
    headers: { 'x-hook-user': 'operator' },
  });
  assert.equal(usersRes.status, 200);
  const rows = (await jsonOf(usersRes)).data as Json[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.tagged, true);
  assert.equal(Object.hasOwn(rows[0]!, 'password_hash'), false);

  // Trusted rows.insert before hook overrides the default role after system validation.
  const createdUser = await request(cms, ENV, 'POST', '/admin/api/items/_cms_users', {
    headers: { 'x-hook-user': 'operator' },
    body: { username: 'hooked', password: 'password123' },
  });
  assert.equal(createdUser.status, 201);
  assert.equal(((await jsonOf(createdUser)).data as Json).role, 'editor');

  // auth.login after hook overrides the role before system role validation.
  const hookedLogin = await login(cms, ENV, 'hooked', 'password123');
  assert.equal(hookedLogin.res.status, 200);
  assert.deepEqual(hookedLogin.body.data, {
    username: 'hooked',
    role: 'viewer',
    panel: false,
    permissions: { tables: { posts: ['read'] }, folders: {} },
  });

  // files.* before hooks observe ops and can deny.
  const putOk = await request(cms, ENV, 'PUT', '/admin/api/files/ok.txt', {
    headers: { 'x-hook-user': 'operator' },
    rawBody: 'ok',
  });
  assert.equal(putOk.status, 200);
  const putDenied = await request(cms, ENV, 'PUT', '/admin/api/files/denied.txt', {
    headers: { 'x-hook-user': 'operator' },
    rawBody: 'no',
  });
  assert.equal(putDenied.status, 403);
  assert.equal((await jsonOf(putDenied)).error.code, 'FORBIDDEN');
  const getOk = await request(cms, ENV, 'GET', '/admin/api/files/ok.txt', {
    headers: { 'x-hook-user': 'operator' },
  });
  assert.equal(getOk.status, 200);
  assert.equal(await getOk.text(), 'ok');
  const listFiles = await request(cms, ENV, 'GET', '/admin/api/files', {
    headers: { 'x-hook-user': 'operator' },
  });
  assert.equal(listFiles.status, 200);
  assert.ok(fileOps.includes('write:ok.txt'));
  assert.ok(fileOps.includes('write:denied.txt'));
  assert.ok(fileOps.includes('read:ok.txt'));
  assert.ok(fileOps.includes('list:'));
});


// ---------------------------------------------------------------------------
// Wave B fixes: secret fail-fast, caller errors in envelope, HEAD errors,
// CmsClient.query validation, hashPassword export
// ---------------------------------------------------------------------------

test('config secret is required and fails fast at wiring', async () => {
  for (const secret of [undefined, '', null, 123]) {
    const config = makeTestConfig({ secret: secret as unknown as string });
    const viaFetch = createCms(config);
    await assert.rejects(
      () => viaFetch.fetch(new Request(`${BASE}/admin/api/schema`), ENV),
      (err: unknown) =>
        err instanceof Error && !(err instanceof HttpError) && /secret is required/.test(err.message),
    );
    const viaEnsureStarted = createCms(config);
    await assert.rejects(() => viaEnsureStarted.ensureStarted(ENV), /secret is required/);
    const viaConnect = createCms(config);
    await assert.rejects(() => viaConnect.connect(ENV), /secret is required/);
    const viaAdmin = createCms(config);
    await assert.rejects(() => viaAdmin.admin(ENV), /secret is required/);
  }

  // Valid config is unaffected.
  const valid = createCms(makeTestConfig({ seedAdminUser: SEED }));
  const loginRes = await login(valid, ENV, SEED.username);
  assert.equal(loginRes.res.status, 200);
});

test('fetch resolves authenticate hook failures inside JSON error envelopes', async () => {
  const authErrorCms = createCms(
    makeTestConfig({
      hooks: [
        {
          event: 'auth.authenticate',
          before() {
            throw new HttpError(401, 'UNAUTHENTICATED', 'bad token');
          },
        },
      ],
    }),
  );
  const res401 = await authErrorCms.fetch(new Request(`${BASE}/admin/api/schema`), ENV);
  assert.ok(res401 !== null);
  assert.equal(res401.status, 401);
  assert.equal(res401.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.deepEqual(await res401.json(), {
    error: { code: 'UNAUTHENTICATED', message: 'bad token' },
  });

  const forbiddenCms = createCms(
    makeTestConfig({
      hooks: [
        {
          event: 'auth.authenticate',
          before() {
            throw new HttpError(403, 'FORBIDDEN', 'not allowed');
          },
        },
      ],
    }),
  );
  const res403 = await forbiddenCms.fetch(new Request(`${BASE}/admin/api/schema`), ENV);
  assert.ok(res403 !== null);
  assert.equal(res403.status, 403);
  assert.deepEqual(await res403.json(), {
    error: { code: 'FORBIDDEN', message: 'not allowed' },
  });

  const plainErrorCms = createCms(
    makeTestConfig({
      hooks: [
        {
          event: 'auth.authenticate',
          before() {
            throw new Error('hook exploded');
          },
        },
      ],
    }),
  );
  const res500 = await plainErrorCms.fetch(new Request(`${BASE}/admin/api/schema`), ENV);
  assert.ok(res500 !== null);
  assert.equal(res500.status, 500);
  assert.deepEqual(await res500.json(), {
    error: { code: 'INTERNAL', message: 'Internal error' },
  });

  // Short-circuiting the authenticate input to null preserves the anonymous path.
  const anonHookCms = createCms(
    makeTestConfig({
      seedAdminUser: SEED,
      hooks: [
        {
          event: 'auth.authenticate',
          before(ctx) {
            ctx.input.caller = null;
          },
        },
      ],
    }),
  );
  const anonMe = await anonHookCms.fetch(new Request(`${BASE}/admin/api/auth/me`), ENV);
  assert.ok(anonMe !== null);
  assert.equal(anonMe.status, 401);
  assert.equal((await jsonOf(anonMe)).error.code, 'UNAUTHENTICATED');
});

test('HEAD error responses are bodyless with preserved status and headers', async () => {
  const cms = createCms(makeTestConfig({ seedAdminUser: SEED }));
  const adminClient = await cms.admin(ENV);
  const adminCaller = adminClient.caller;

  // 404 no_match.
  const noMatch = await request(cms, ENV, 'HEAD', '/admin/api/nope', { caller: adminCaller });
  assert.equal(noMatch.status, 404);
  assert.equal(noMatch.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(await noMatch.text(), '');

  // 405 method_not_allowed with Allow header.
  const schemaHead = await request(cms, ENV, 'HEAD', '/admin/api/schema', {
    caller: adminCaller,
  });
  assert.equal(schemaHead.status, 405);
  assert.equal(schemaHead.headers.get('allow'), 'GET');
  assert.equal(schemaHead.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(await schemaHead.text(), '');

  const itemsHead = await request(cms, ENV, 'HEAD', '/admin/api/items/posts', {
    caller: adminCaller,
  });
  assert.equal(itemsHead.status, 405);
  assert.equal(itemsHead.headers.get('allow'), 'GET, POST');
  assert.equal(await itemsHead.text(), '');

  // Handler error (files HEAD missing object -> HttpError 404) is bodyless.
  const filesHead = await request(cms, ENV, 'HEAD', '/admin/api/files/missing.txt', {
    caller: adminCaller,
  });
  assert.equal(filesHead.status, 404);
  assert.equal(filesHead.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(await filesHead.text(), '');

  // Asset handler's own HEAD behavior stays unchanged (missing .js -> empty 404).
  const assetMiss = await request(cms, ENV, 'HEAD', '/admin/assets/missing.js');
  assert.equal(assetMiss.status, 404);
  assert.equal(await assetMiss.text(), '');

  // Asset-zone final 404 is bodyless on HEAD.
  const emptyAssets = createCms(makeTestConfig({ assets: {}, seedAdminUser: SEED }));
  const assetZoneMiss = await request(emptyAssets, ENV, 'HEAD', '/admin');
  assert.equal(assetZoneMiss.status, 404);
  assert.equal(assetZoneMiss.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(await assetZoneMiss.text(), '');

  // 500 wrapper and resolveCaller HttpError are bodyless on HEAD too.
  const throwingCms = createCms(
    makeTestConfig({
      hooks: [
        {
          event: 'auth.authenticate',
          before() {
            throw new Error('head boom');
          },
        },
      ],
    }),
  );
  const boomHead = await request(throwingCms, ENV, 'HEAD', '/admin/api/schema');
  assert.equal(boomHead.status, 500);
  assert.equal(await boomHead.text(), '');

  const denyingCms = createCms(
    makeTestConfig({
      hooks: [
        {
          event: 'auth.authenticate',
          before() {
            throw new HttpError(403, 'FORBIDDEN', 'denied');
          },
        },
      ],
    }),
  );
  const denyHead = await request(denyingCms, ENV, 'HEAD', '/admin/api/schema');
  assert.equal(denyHead.status, 403);
  assert.equal(denyHead.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(await denyHead.text(), '');

  // Non-HEAD errors keep their JSON bodies.
  const nonHead = await request(cms, ENV, 'GET', '/admin/api/nope', { caller: adminCaller });
  assert.equal(nonHead.status, 404);
  assert.equal((await jsonOf(nonHead)).error.code, 'NOT_FOUND');
});

test('CmsClient.query rejects non-plain-object queries with VALIDATION 400', async () => {
  const cms = createCms(makeTestConfig({ seedAdminUser: SEED }));
  const adminClient = await cms.admin(ENV);
  for (const bad of [null, undefined, [], 'query', 42, new Date()]) {
    await assert.rejects(
      () => adminClient.query('posts', bad as any),
      isHttpError(400, 'VALIDATION'),
    );
  }
});

test('panel_access role toggles via /items and hooks, public rejection, and login/me snapshots', async () => {
  const cms = createCms(makeTestConfig({ seedAdminUser: SEED }));
  const cookie = await adminCookie(cms, ENV);
  assert.equal((await createPostsTable(cms, ENV, cookie)).status, 201);

  const created = await request(cms, ENV, 'POST', '/admin/api/items/_cms_roles', {
    cookie,
    body: {
      name: 'editor',
      panel_access: 1,
      table_permissions: JSON.stringify({ posts: ['read'] }),
    },
  });
  assert.equal(created.status, 201);
  assert.equal(((await jsonOf(created)).data as Json).panel_access, 1);

  const user = await request(cms, ENV, 'POST', '/admin/api/items/_cms_users', {
    cookie,
    body: { username: 'alice', password: 'alicepass1', role: 'editor' },
  });
  assert.equal(user.status, 201);

  const firstLogin = await login(cms, ENV, 'alice', 'alicepass1');
  assert.equal(firstLogin.res.status, 200);
  assert.deepEqual(firstLogin.body.data, {
    username: 'alice',
    role: 'editor',
    panel: true,
    permissions: { tables: { posts: ['read'] }, folders: {} },
  });
  const me = await request(cms, ENV, 'GET', '/admin/api/auth/me', { cookie: firstLogin.cookie });
  assert.deepEqual((await jsonOf(me)).data, {
    username: 'alice',
    role: 'editor',
    panel: true,
    permissions: { tables: { posts: ['read'] }, folders: {} },
  });

  const admin = await cms.admin(ENV);
  assert.equal(admin.caller.panel, true);
  const editor = await cms.as(ENV, 'editor');
  assert.equal(editor.caller.panel, true);
  const alice = await cms.asUser(ENV, 'alice');
  assert.equal(alice.caller.panel, true);
  assert.deepEqual(alice.caller.permissions, { tables: { posts: ['read'] }, folders: {} });

  // Accepted panel_access forms canonicalize to 0/1 and immediately invalidate access.
  const accepted: Array<[unknown, 0 | 1]> = [
    [0, 0],
    [1, 1],
    [false, 0],
    [true, 1],
    ['0', 0],
    ['1', 1],
    [0, 0],
  ];
  for (const [raw, expected] of accepted) {
    const patch = await request(cms, ENV, 'PATCH', '/admin/api/items/_cms_roles/editor', {
      cookie,
      body: { panel_access: raw },
    });
    assert.equal(patch.status, 200, `panel_access=${String(raw)}`);
    assert.equal(((await jsonOf(patch)).data as Json).panel_access, expected);

    const meRes = await request(cms, ENV, 'GET', '/admin/api/auth/me', {
      cookie: firstLogin.cookie,
    });
    const meData = (await jsonOf(meRes)).data as Json;
    assert.equal(meData.panel, expected === 1, `me panel for ${String(raw)}`);

    const relogin = await login(cms, ENV, 'alice', 'alicepass1');
    assert.equal(relogin.body.data.panel, expected === 1, `login panel for ${String(raw)}`);
    assert.equal((await cms.as(ENV, 'editor')).caller.panel, expected === 1);
    assert.equal((await cms.asUser(ENV, 'alice')).caller.panel, expected === 1);
  }

  // Invalid panel_access values are rejected with VALIDATION 400.
  for (const raw of [2, -1, 1.5, 'yes', '2', '', null, {}, []]) {
    const bad = await request(cms, ENV, 'PATCH', '/admin/api/items/_cms_roles/editor', {
      cookie,
      body: { panel_access: raw },
    });
    assert.equal(bad.status, 400, `panel_access=${String(raw)}`);
    assert.equal((await jsonOf(bad)).error.code, 'VALIDATION');
  }

  // Absent panel_access on insert uses the DB default 0.
  const defaulted = await request(cms, ENV, 'POST', '/admin/api/items/_cms_roles', {
    cookie,
    body: { name: 'defaulted' },
  });
  assert.equal(defaulted.status, 201);
  assert.equal(Number(((await jsonOf(defaulted)).data as Json).panel_access), 0);
  assert.equal((await cms.as(ENV, 'defaulted')).caller.panel, false);

  // Public role can never gain panel access, on insert or update.
  for (const raw of [1, true, '1']) {
    await assert.rejects(
      () => admin.create('_cms_roles', { name: '', panel_access: raw }),
      isHttpError(400, 'VALIDATION'),
    );
    await assert.rejects(
      () => admin.update('_cms_roles', '', { panel_access: raw }),
      isHttpError(400, 'VALIDATION'),
    );
  }
  const publicZero = await admin.update('_cms_roles', '', { panel_access: 0 });
  assert.equal(Number(publicZero?.panel_access), 0);
});

test('deleted or missing role cookies still authenticate but resolve panel=false and empty permissions', async () => {
  const cms = createCms(makeTestConfig({ seedAdminUser: SEED }));
  const admin = await cms.admin(ENV);
  await admin.create('_cms_roles', {
    name: 'ghostpanel',
    panel_access: 1,
    table_permissions: JSON.stringify({ posts: ['read'] }),
  });

  const token = await signSession({ u: 'alice', r: 'ghostpanel' }, SECRET, 3600);
  const cookie = `cms_session=${token}`;
  const before = await request(cms, ENV, 'GET', '/admin/api/auth/me', { cookie });
  assert.equal(before.status, 200);
  assert.deepEqual((await jsonOf(before)).data, {
    username: 'alice',
    role: 'ghostpanel',
    panel: true,
    permissions: { tables: { posts: ['read'] }, folders: {} },
  });

  assert.equal(await admin.remove('_cms_roles', 'ghostpanel'), true);
  const after = await request(cms, ENV, 'GET', '/admin/api/auth/me', { cookie });
  assert.equal(after.status, 200);
  assert.deepEqual((await jsonOf(after)).data, {
    username: 'alice',
    role: 'ghostpanel',
    panel: false,
    permissions: { tables: {}, folders: {} },
  });

  const missingToken = await signSession({ u: 'bob', r: 'never-existed' }, SECRET, 3600);
  const missing = await request(cms, ENV, 'GET', '/admin/api/auth/me', {
    cookie: `cms_session=${missingToken}`,
  });
  assert.equal(missing.status, 200);
  assert.deepEqual((await jsonOf(missing)).data, {
    username: 'bob',
    role: 'never-existed',
    panel: false,
    permissions: { tables: {}, folders: {} },
  });
});

test('CmsClient.list aggregates plumbing: count respects filter, ignores paging, validates input', async () => {
  const cms = createCms(makeTestConfig({ seedAdminUser: SEED }));
  const cookie = await adminCookie(cms, ENV);
  assert.equal((await createPostsTable(cms, ENV, cookie)).status, 201);
  for (const title of ['one', 'two', 'three']) {
    const res = await request(cms, ENV, 'POST', '/admin/api/items/posts', {
      cookie,
      body: { title },
    });
    assert.equal(res.status, 201);
  }

  const admin = await cms.admin(ENV);

  const plain = await admin.list('posts');
  assert.equal(plain.data.length, 3);
  assert.deepEqual(plain.meta, { limit: 50, offset: 0 });
  assert.equal('aggregates' in plain.meta, false);

  const empty = await admin.list('posts', { aggregates: [] });
  assert.equal(empty.data.length, 3);
  assert.deepEqual(empty.meta, { limit: 50, offset: 0 });
  assert.equal('aggregates' in empty.meta, false);

  const page = await admin.list('posts', { aggregates: ['count'], limit: 1, offset: 0 });
  assert.equal(page.data.length, 1);
  assert.deepEqual(page.meta, { limit: 1, offset: 0, aggregates: { count: 3 } });

  const pastEnd = await admin.list('posts', { aggregates: ['count'], limit: 1, offset: 99 });
  assert.equal(pastEnd.data.length, 0);
  assert.deepEqual(pastEnd.meta, { limit: 1, offset: 99, aggregates: { count: 3 } });

  const filtered = await admin.list('posts', {
    filter: 'title == "two"',
    aggregates: ['count'],
  });
  assert.equal(filtered.data.length, 1);
  assert.deepEqual(filtered.meta, { limit: 50, offset: 0, aggregates: { count: 1 } });

  await assert.rejects(
    () => admin.list('posts', { aggregates: ['avg'] as any }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => admin.list('posts', { aggregates: 'count' as any }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => admin.list('posts', { aggregates: ['count', 'count'] as any }),
    isHttpError(400, 'VALIDATION'),
  );
});

test('hashPassword export works and lifecycle.startup can create an admin via ctx.input.sql', async () => {
  const hashed = await hashPassword('password123');
  assert.match(hashed, /^pbkdf2-sha256\$100000\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  assert.equal(await verifyPassword('password123', hashed), true);
  assert.equal(await verifyPassword('wrong-password', hashed), false);

  const cms = createCms(
    makeTestConfig({
      hooks: [
        {
          event: 'lifecycle.startup',
          async before(ctx) {
            const { sql } = ctx.input;
            const passwordHash = await hashPassword('hookpassword');
            await sql.run(
              'INSERT INTO _cms_users (username, email, role, password_hash) VALUES (?, ?, ?, ?)',
              ['hookadmin', null, 'admin', passwordHash],
            );
          },
        },
      ],
    }),
  );

  const res = await login(cms, ENV, 'hookadmin', 'hookpassword');
  assert.equal(res.res.status, 200);
  assert.deepEqual(res.body.data, {
    username: 'hookadmin',
    role: 'admin',
    panel: true,
    permissions: fullPermissions(),
  });
  const me = await request(cms, ENV, 'GET', '/admin/api/auth/me', { cookie: res.cookie });
  assert.equal(me.status, 200);
  assert.deepEqual((await jsonOf(me)).data, {
    username: 'hookadmin',
    role: 'admin',
    panel: true,
    permissions: fullPermissions(),
  });
});
