import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../src/errors.ts';
import type { CallCtx, Caller, RolePermissions, Row, SqlDriver } from '../src/types.ts';
import { ByteLru } from '../src/core/cache.ts';
import { createVersionRegistry } from '../src/core/versions.ts';
import type { VersionRegistry } from '../src/core/versions.ts';
import { createSchemaService } from '../src/core/schema/service.ts';
import type { SchemaService } from '../src/core/schema/service.ts';
import { createRowsService } from '../src/core/rows-service.ts';
import type { RowsService } from '../src/core/rows-service.ts';
import { createHookRegistry } from '../src/core/hooks.ts';
import { createSystemHooks } from '../src/auth/system-hooks.ts';
import { createAuthSystem } from '../src/auth/system.ts';
import type { AuthSystem } from '../src/auth/system.ts';
import { makeDb, makeTestConfig, fullPermissions, makeCaller } from './helpers/index.ts';
import { createItemRoutes } from '../src/http/routes/items.ts';
import type { RequestContext, RouteDef } from '../src/http/router.ts';

type Harness = {
  sql: SqlDriver;
  versions: VersionRegistry;
  schema: SchemaService;
  rows: RowsService;
  auth: AuthSystem;
  itemRoutes: RouteDef[];
};

function makeHarness(seed?: { username: string; password: string }): Harness {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const hooks = createHookRegistry({
    system: createSystemHooks({ sql, adminRole: 'admin' }),
  });
  const schema = createSchemaService({ sql, versions, hooks });
  const rows = createRowsService({
    sql,
    schema,
    versions,
    cache: new ByteLru<Row[]>({ maxBytes: 1024 * 1024, ttlMs: 60_000 }),
    hooks,
  });
  const cfg = makeTestConfig({ sql, defaultLimit: 50, maxLimit: 200 });
  const auth = createAuthSystem({
    sql,
    versions,
    adminRole: 'admin',
    seedAdminUser: seed,
    hooks,
  });
  const itemRoutes = createItemRoutes({ rows, schema, cfg });
  return { sql, versions, schema, rows, auth, itemRoutes };
}

function adminCtx(): CallCtx {
  return { caller: makeCaller('admin', fullPermissions()) };
}

async function createUserTables(h: Harness): Promise<void> {
  await h.schema.createTable(
    {
      name: 'posts',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
        { name: 'title', type: 'TEXT' },
        { name: 'views', type: 'INTEGER' },
        { name: 'published', type: 'INTEGER' },
      ],
    },
    adminCtx(),
  );
  await h.schema.createTable(
    {
      name: 'settings',
      columns: [
        { name: 'name', type: 'TEXT', primaryKey: true },
        { name: 'value', type: 'TEXT' },
      ],
    },
    adminCtx(),
  );
  await h.sql.exec(
    'CREATE TABLE memberships (user_id INTEGER NOT NULL, group_id INTEGER NOT NULL, role TEXT, PRIMARY KEY (user_id, group_id))',
  );
}

function anonCaller(): Caller {
  return { username: null, role: '', system: false, permissions: { tables: {}, folders: {} } };
}

function userCaller(
  permissions: RolePermissions,
  opts: { username?: string | null; role?: string } = {},
): Caller {
  return {
    username: opts.username === undefined ? 'tester' : opts.username,
    role: opts.role ?? 'editor',
    system: false,
    permissions,
  };
}

function systemCaller(permissions: RolePermissions = fullPermissions()): Caller {
  return { username: null, role: '', system: true, permissions };
}

function makeCtx(
  urlStr: string,
  opts: {
    method?: string;
    body?: unknown;
    rawBody?: string;
    params?: Record<string, string>;
    caller: Caller;
  },
): RequestContext {
  const url = new URL(urlStr, 'http://localhost');
  const init: RequestInit = { method: opts.method ?? 'GET' };
  if (opts.rawBody !== undefined) {
    init.body = opts.rawBody;
    init.headers = { 'content-type': 'application/json' };
  } else if (opts.body !== undefined) {
    init.body = JSON.stringify(opts.body);
    init.headers = { 'content-type': 'application/json' };
  }
  const request = new Request(url.toString(), init);
  return { request, url, params: opts.params ?? {}, query: url.searchParams, caller: opts.caller };
}

async function invoke(
  routes: RouteDef[],
  method: string,
  segments: string[],
  ctx: RequestContext,
): Promise<Response> {
  const route = routes.find(
    (r) =>
      r.method === method &&
      r.segments.length === segments.length &&
      r.segments.every((seg, i) => seg === segments[i]),
  );
  assert.ok(route, `missing route ${method} ${segments.join('/')}`);
  return await route.handler(ctx);
}

async function bodyOf<T>(res: Response): Promise<T> {
  return JSON.parse(await res.text()) as T;
}

async function expectHttpError(
  promise: Promise<unknown>,
  status: number,
  code: string,
): Promise<HttpError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof HttpError, `expected HttpError, got ${String(err)}`);
    assert.equal(err.status, status, `status for ${code}`);
    assert.equal(err.code, code, `code for ${String(err.message)}`);
    return err;
  }
  assert.fail(`expected HttpError ${status} ${code}`);
}

async function seedPosts(h: Harness): Promise<void> {
  const caller = systemCaller();
  await h.rows.insert('posts', { title: 'alpha', views: 5, published: 1 }, { caller });
  await h.rows.insert('posts', { title: 'beta', views: 20, published: 1 }, { caller });
  await h.rows.insert('posts', { title: 'gamma', views: 15, published: 0 }, { caller });
  await h.rows.insert('posts', { title: 'delta', views: 30, published: 1 }, { caller });
}

// ---- list ----

test('GET /items/:table lists with filter/select/sort/limit/offset and meta', async () => {
  const h = makeHarness();
  await createUserTables(h);
  await seedPosts(h);

  const qs = new URLSearchParams();
  qs.set('filter', "views >= 15 && title ~ 'a'");
  qs.set('select', 'id,title,VIews');
  qs.set('sort', '-views');
  qs.set('limit', '2');
  qs.set('offset', '1');
  const res = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table'],
    makeCtx(`http://localhost/items/posts?${qs.toString()}`, {
      params: { table: 'posts' },
      caller: systemCaller(),
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  const body = await bodyOf<{ data: Row[]; meta: { limit: number; offset: number } }>(res);
  assert.deepEqual(body.meta, { limit: 2, offset: 1 });
  assert.equal(body.data.length, 2);
  assert.deepEqual(
    body.data.map((r) => r.title),
    ['beta', 'gamma'],
  );
  for (const row of body.data) {
    assert.deepEqual(Object.keys(row), ['id', 'title', 'views']);
  }
});

test('GET /items/:table default limit/offset, clamp, and unknown params ignored', async () => {
  const h = makeHarness();
  await createUserTables(h);
  await seedPosts(h);

  const defaultsRes = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table'],
    makeCtx('http://localhost/items/posts?foo=bar', {
      params: { table: 'posts' },
      caller: systemCaller(),
    }),
  );
  assert.equal(defaultsRes.status, 200);
  const defaults = await bodyOf<{ data: Row[]; meta: { limit: number; offset: number } }>(defaultsRes);
  assert.deepEqual(defaults.meta, { limit: 50, offset: 0 });
  assert.equal(defaults.data.length, 4);

  const clampRes = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table'],
    makeCtx('http://localhost/items/posts?limit=9999', {
      params: { table: 'posts' },
      caller: systemCaller(),
    }),
  );
  const clamped = await bodyOf<{ data: Row[]; meta: { limit: number; offset: number } }>(clampRes);
  assert.deepEqual(clamped.meta, { limit: 200, offset: 0 });
});

test('GET /items/:table invalid filter/limit/offset/sort -> 400 VALIDATION', async () => {
  const h = makeHarness();
  await createUserTables(h);

  const badQueries = [
    `filter=${encodeURIComponent('nope == 1')}`,
    `filter=${encodeURIComponent('(((')}`,
    'limit=abc',
    'limit=-1',
    'limit=1.5',
    'offset=-2',
    'sort=-',
    'select=missing_col',
  ];
  for (const qs of badQueries) {
    await expectHttpError(
      invoke(
        h.itemRoutes,
        'GET',
        ['items', ':table'],
        makeCtx(`http://localhost/items/posts?${qs}`, {
          params: { table: 'posts' },
          caller: systemCaller(),
        }),
      ),
      400,
      'VALIDATION',
    );
  }
});

// ---- create ----

test('POST /items/:table creates a row and returns 201 {data}', async () => {
  const h = makeHarness();
  await createUserTables(h);

  const createCaller = userCaller({ tables: { posts: ['write'] }, folders: {} });
  const res = await invoke(
    h.itemRoutes,
    'POST',
    ['items', ':table'],
    makeCtx('http://localhost/items/posts', {
      method: 'POST',
      params: { table: 'posts' },
      body: { title: 'hello', views: 3, published: 1 },
      caller: createCaller,
    }),
  );
  assert.equal(res.status, 201);
  const body = await bodyOf<{ data: Row }>(res);
  assert.equal(body.data.title, 'hello');
  assert.equal(body.data.views, 3);
  assert.equal(typeof body.data.id, 'number');
  assert.equal('meta' in body, false);

  const got = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table', ':pk'],
    makeCtx('http://localhost/items/posts/1', {
      params: { table: 'posts', pk: String(body.data.id) },
      caller: systemCaller(),
    }),
  );
  assert.equal(got.status, 200);
  const gotBody = await bodyOf<{ data: Row }>(got);
  assert.equal(gotBody.data.title, 'hello');
});

test('POST /items/:table invalid JSON and non-object bodies -> 400 VALIDATION', async () => {
  const h = makeHarness();
  await createUserTables(h);
  const caller = userCaller({ tables: { posts: ['write'] }, folders: {} });

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'POST',
      ['items', ':table'],
      makeCtx('http://localhost/items/posts', {
        method: 'POST',
        params: { table: 'posts' },
        rawBody: '{not json',
        caller,
      }),
    ),
    400,
    'VALIDATION',
  );

  for (const bad of [[1, 2], 'text', 42, null]) {
    await expectHttpError(
      invoke(
        h.itemRoutes,
        'POST',
        ['items', ':table'],
        makeCtx('http://localhost/items/posts', {
          method: 'POST',
          params: { table: 'posts' },
          body: bad,
          caller,
        }),
      ),
      400,
      'VALIDATION',
    );
  }
});

// ---- get by pk ----

test('GET /items/:table/:pk gets integer pk, text pk, and maps ~ to empty string', async () => {
  const h = makeHarness();
  await createUserTables(h);
  const caller = systemCaller();

  const post = await h.rows.insert('posts', { title: 'one', views: 1, published: 1 }, { caller });
  await h.rows.insert('settings', { name: 'theme', value: 'dark' }, { caller });
  await h.rows.insert('settings', { name: '', value: 'empty' }, { caller });

  const postRes = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table', ':pk'],
    makeCtx('http://localhost/items/posts/1', {
      params: { table: 'posts', pk: String(post.id) },
      caller,
    }),
  );
  assert.equal(postRes.status, 200);
  const postBody = await bodyOf<{ data: Row }>(postRes);
  assert.equal(postBody.data.title, 'one');

  const textRes = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table', ':pk'],
    makeCtx('http://localhost/items/settings/theme', {
      params: { table: 'settings', pk: 'theme' },
      caller,
    }),
  );
  assert.equal(textRes.status, 200);
  assert.equal((await bodyOf<{ data: Row }>(textRes)).data.value, 'dark');

  const emptyRes = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table', ':pk'],
    makeCtx('http://localhost/items/settings/~', {
      params: { table: 'settings', pk: '~' },
      caller,
    }),
  );
  assert.equal(emptyRes.status, 200);
  const emptyRow = (await bodyOf<{ data: Row }>(emptyRes)).data;
  assert.equal(emptyRow.name, '');
  assert.equal(emptyRow.value, 'empty');
});

test('GET /items/:table/:pk missing -> 404, composite pk -> 400, bad pk -> 400', async () => {
  const h = makeHarness();
  await createUserTables(h);
  const caller = systemCaller();

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/posts/999', {
        params: { table: 'posts', pk: '999' },
        caller,
      }),
    ),
    404,
    'NOT_FOUND',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/memberships/1', {
        params: { table: 'memberships', pk: '1' },
        caller,
      }),
    ),
    400,
    'VALIDATION',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/posts/abc', {
        params: { table: 'posts', pk: 'abc' },
        caller,
      }),
    ),
    400,
    'VALIDATION',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/ghost/1', {
        params: { table: 'ghost', pk: '1' },
        caller,
      }),
    ),
    404,
    'NOT_FOUND',
  );
});

// ---- patch ----

test('PATCH /items/:table/:pk updates a row', async () => {
  const h = makeHarness();
  await createUserTables(h);
  const seeded = await h.rows.insert(
    'posts',
    { title: 'before', views: 1, published: 1 },
    { caller: systemCaller() },
  );

  const caller = userCaller({ tables: { posts: ['write'] }, folders: {} });
  const res = await invoke(
    h.itemRoutes,
    'PATCH',
    ['items', ':table', ':pk'],
    makeCtx(`http://localhost/items/posts/${String(seeded.id)}`, {
      method: 'PATCH',
      params: { table: 'posts', pk: String(seeded.id) },
      body: { title: 'after', views: 99 },
      caller,
    }),
  );
  assert.equal(res.status, 200);
  const body = await bodyOf<{ data: Row }>(res);
  assert.equal(body.data.title, 'after');
  assert.equal(body.data.views, 99);

  const check = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table', ':pk'],
    makeCtx('http://localhost/items/posts/1', {
      params: { table: 'posts', pk: '1' },
      caller: systemCaller(),
    }),
  );
  assert.equal((await bodyOf<{ data: Row }>(check)).data.title, 'after');
});

test('PATCH rejects pk in body, missing pk -> 404, unknown column / bad JSON -> 400', async () => {
  const h = makeHarness();
  await createUserTables(h);
  const seeded = await h.rows.insert(
    'posts',
    { title: 'keep', views: 1, published: 1 },
    { caller: systemCaller() },
  );
  const caller = userCaller({ tables: { posts: ['write'], settings: ['write'] }, folders: {} });
  const pk = String(seeded.id);

  for (const body of [{ id: 5 }, { ID: 5, title: 'nope' }, { Id: 5 }]) {
    const err = await expectHttpError(
      invoke(
        h.itemRoutes,
        'PATCH',
        ['items', ':table', ':pk'],
        makeCtx(`http://localhost/items/posts/${pk}`, {
          method: 'PATCH',
          params: { table: 'posts', pk },
          body,
          caller,
        }),
      ),
      400,
      'VALIDATION',
    );
    assert.match(err.message, /primary key/i);
  }

  // The row must be unchanged after rejected pk updates.
  const check = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table', ':pk'],
    makeCtx(`http://localhost/items/posts/${pk}`, {
      params: { table: 'posts', pk },
      caller: systemCaller(),
    }),
  );
  assert.equal((await bodyOf<{ data: Row }>(check)).data.title, 'keep');

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'PATCH',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/posts/999', {
        method: 'PATCH',
        params: { table: 'posts', pk: '999' },
        body: { title: 'x' },
        caller,
      }),
    ),
    404,
    'NOT_FOUND',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'PATCH',
      ['items', ':table', ':pk'],
      makeCtx(`http://localhost/items/posts/${pk}`, {
        method: 'PATCH',
        params: { table: 'posts', pk },
        body: { nope: 1 },
        caller,
      }),
    ),
    400,
    'VALIDATION',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'PATCH',
      ['items', ':table', ':pk'],
      makeCtx(`http://localhost/items/posts/${pk}`, {
        method: 'PATCH',
        params: { table: 'posts', pk },
        rawBody: '{bad',
        caller,
      }),
    ),
    400,
    'VALIDATION',
  );

  // Composite-PK table -> 400 VALIDATION.
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'PATCH',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/memberships/1', {
        method: 'PATCH',
        params: { table: 'memberships', pk: '1' },
        body: { role: 'x' },
        caller: systemCaller(),
      }),
    ),
    400,
    'VALIDATION',
  );
});

// ---- delete ----

test('DELETE /items/:table/:pk -> 204 empty body; missing -> 404; text pk ~ works', async () => {
  const h = makeHarness();
  await createUserTables(h);
  const seeded = await h.rows.insert(
    'posts',
    { title: 'gone', views: 1, published: 1 },
    { caller: systemCaller() },
  );
  await h.rows.insert('settings', { name: '', value: 'empty' }, { caller: systemCaller() });
  const caller = userCaller({ tables: { posts: ['delete'], settings: ['delete'] }, folders: {} });

  const res = await invoke(
    h.itemRoutes,
    'DELETE',
    ['items', ':table', ':pk'],
    makeCtx(`http://localhost/items/posts/${String(seeded.id)}`, {
      method: 'DELETE',
      params: { table: 'posts', pk: String(seeded.id) },
      caller,
    }),
  );
  assert.equal(res.status, 204);
  assert.equal(await res.text(), '');

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table', ':pk'],
      makeCtx(`http://localhost/items/posts/${String(seeded.id)}`, {
        params: { table: 'posts', pk: String(seeded.id) },
        caller: systemCaller(),
      }),
    ),
    404,
    'NOT_FOUND',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'DELETE',
      ['items', ':table', ':pk'],
      makeCtx(`http://localhost/items/posts/${String(seeded.id)}`, {
        method: 'DELETE',
        params: { table: 'posts', pk: String(seeded.id) },
        caller,
      }),
    ),
    404,
    'NOT_FOUND',
  );

  const deleteEmpty = await invoke(
    h.itemRoutes,
    'DELETE',
    ['items', ':table', ':pk'],
    makeCtx('http://localhost/items/settings/~', {
      method: 'DELETE',
      params: { table: 'settings', pk: '~' },
      caller,
    }),
  );
  assert.equal(deleteEmpty.status, 204);
  assert.equal(await deleteEmpty.text(), '');

  // Composite-PK table -> 400 VALIDATION.
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'DELETE',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/memberships/1', {
        method: 'DELETE',
        params: { table: 'memberships', pk: '1' },
        caller: systemCaller(),
      }),
    ),
    400,
    'VALIDATION',
  );
});

// ---- RBAC ----

test('anonymous caller without read -> 401 UNAUTHENTICATED on all item routes', async () => {
  const h = makeHarness();
  await createUserTables(h);
  const seeded = await h.rows.insert(
    'posts',
    { title: 'secret', views: 1, published: 1 },
    { caller: systemCaller() },
  );
  const pk = String(seeded.id);
  const anon = anonCaller();

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx('http://localhost/items/posts', { params: { table: 'posts' }, caller: anon }),
    ),
    401,
    'UNAUTHENTICATED',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table', ':pk'],
      makeCtx(`http://localhost/items/posts/${pk}`, {
        params: { table: 'posts', pk },
        caller: anon,
      }),
    ),
    401,
    'UNAUTHENTICATED',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'POST',
      ['items', ':table'],
      makeCtx('http://localhost/items/posts', {
        method: 'POST',
        params: { table: 'posts' },
        body: { title: 'x', views: 1, published: 1 },
        caller: anon,
      }),
    ),
    401,
    'UNAUTHENTICATED',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'PATCH',
      ['items', ':table', ':pk'],
      makeCtx(`http://localhost/items/posts/${pk}`, {
        method: 'PATCH',
        params: { table: 'posts', pk },
        body: { title: 'x' },
        caller: anon,
      }),
    ),
    401,
    'UNAUTHENTICATED',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'DELETE',
      ['items', ':table', ':pk'],
      makeCtx(`http://localhost/items/posts/${pk}`, {
        method: 'DELETE',
        params: { table: 'posts', pk },
        caller: anon,
      }),
    ),
    401,
    'UNAUTHENTICATED',
  );
});

test('authenticated caller missing permission -> 403 FORBIDDEN', async () => {
  const h = makeHarness();
  await createUserTables(h);
  const seeded = await h.rows.insert(
    'posts',
    { title: 'secret', views: 1, published: 1 },
    { caller: systemCaller() },
  );
  const pk = String(seeded.id);
  const readOnly = userCaller({ tables: { posts: ['read'] }, folders: {} });
  const writeOnly = userCaller({ tables: { posts: ['write'] }, folders: {} });

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'POST',
      ['items', ':table'],
      makeCtx('http://localhost/items/posts', {
        method: 'POST',
        params: { table: 'posts' },
        body: { title: 'x', views: 1, published: 1 },
        caller: readOnly,
      }),
    ),
    403,
    'FORBIDDEN',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'PATCH',
      ['items', ':table', ':pk'],
      makeCtx(`http://localhost/items/posts/${pk}`, {
        method: 'PATCH',
        params: { table: 'posts', pk },
        body: { title: 'x' },
        caller: readOnly,
      }),
    ),
    403,
    'FORBIDDEN',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'DELETE',
      ['items', ':table', ':pk'],
      makeCtx(`http://localhost/items/posts/${pk}`, {
        method: 'DELETE',
        params: { table: 'posts', pk },
        caller: readOnly,
      }),
    ),
    403,
    'FORBIDDEN',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx('http://localhost/items/posts', {
        params: { table: 'posts' },
        caller: writeOnly,
      }),
    ),
    403,
    'FORBIDDEN',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table', ':pk'],
      makeCtx(`http://localhost/items/posts/${pk}`, {
        params: { table: 'posts', pk },
        caller: writeOnly,
      }),
    ),
    403,
    'FORBIDDEN',
  );
});

// ---- system tables ----

test('GET /items/_cms_users with fullPermissions returns rows without password_hash', async () => {
  const h = makeHarness({ username: 'root', password: 'password123' });
  await createUserTables(h);
  await h.auth.migrate();

  const caller = userCaller(fullPermissions(), { username: 'root', role: 'admin' });
  const res = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table'],
    makeCtx('http://localhost/items/_cms_users', {
      params: { table: '_cms_users' },
      caller,
    }),
  );
  assert.equal(res.status, 200);
  const body = await bodyOf<{ data: Row[]; meta: { limit: number; offset: number } }>(res);
  assert.equal(body.data.length, 1);
  const row = body.data[0]!;
  assert.equal(row.username, 'root');
  assert.equal('password_hash' in row, false);
  assert.equal(JSON.stringify(body).includes('password_hash'), false);

  // _cms_roles is also reachable via /items with '*'.
  const rolesRes = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table'],
    makeCtx('http://localhost/items/_cms_roles', {
      params: { table: '_cms_roles' },
      caller,
    }),
  );
  assert.equal(rolesRes.status, 200);
  const roles = await bodyOf<{ data: Row[] }>(rolesRes);
  const names = roles.data.map((r) => r.name);
  assert.ok(names.includes(''));
  assert.ok(names.includes('admin'));
});

test('system tables deny callers without permission (401/403)', async () => {
  const h = makeHarness({ username: 'root', password: 'password123' });
  await createUserTables(h);
  await h.auth.migrate();

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx('http://localhost/items/_cms_users', {
        params: { table: '_cms_users' },
        caller: anonCaller(),
      }),
    ),
    401,
    'UNAUTHENTICATED',
  );

  const postsOnly = userCaller({ tables: { posts: ['read'] }, folders: {} });
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx('http://localhost/items/_cms_users', {
        params: { table: '_cms_users' },
        caller: postsOnly,
      }),
    ),
    403,
    'FORBIDDEN',
  );

  const rolesOnly = userCaller({ tables: { _cms_roles: ['read'] }, folders: {} });
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx('http://localhost/items/_cms_users', {
        params: { table: '_cms_users' },
        caller: rolesOnly,
      }),
    ),
    403,
    'FORBIDDEN',
  );
});

test('POST /items/_cms_users with password hashes via hooks, hides hash, blocks password_hash', async () => {
  const h = makeHarness({ username: 'root', password: 'password123' });
  await createUserTables(h);
  await h.auth.migrate();
  const caller = userCaller(fullPermissions(), { username: 'root', role: 'admin' });

  const res = await invoke(
    h.itemRoutes,
    'POST',
    ['items', ':table'],
    makeCtx('http://localhost/items/_cms_users', {
      method: 'POST',
      params: { table: '_cms_users' },
      body: { username: 'alice', email: 'alice@example.com', password: 'supersecret', role: '' },
      caller,
    }),
  );
  assert.equal(res.status, 201);
  const body = await bodyOf<{ data: Row }>(res);
  assert.equal(body.data.username, 'alice');
  assert.equal(body.data.email, 'alice@example.com');

  const rows = await h.sql.all<Row>(
    'SELECT password_hash FROM _cms_users WHERE username = ?',
    ['alice'],
  );
  assert.equal(rows.length, 1);
  const hash = rows[0]!.password_hash;
  assert.equal(typeof hash, 'string');
  assert.notEqual(hash, 'supersecret');
  assert.ok(String(hash).length > 20);

  const verified = await h.auth.verifyLogin('alice', 'supersecret');
  assert.ok(verified);
  assert.equal(verified?.username, 'alice');

  // password_hash cannot be supplied; short password rejected.
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'POST',
      ['items', ':table'],
      makeCtx('http://localhost/items/_cms_users', {
        method: 'POST',
        params: { table: '_cms_users' },
        body: { username: 'bob', password_hash: 'x', role: '' },
        caller,
      }),
    ),
    400,
    'VALIDATION',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'POST',
      ['items', ':table'],
      makeCtx('http://localhost/items/_cms_users', {
        method: 'POST',
        params: { table: '_cms_users' },
        body: { username: 'bob', password: 'short', role: '' },
        caller,
      }),
    ),
    400,
    'VALIDATION',
  );

  // password_hash cannot be selected or filtered.
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx('http://localhost/items/_cms_users?select=password_hash', {
        params: { table: '_cms_users' },
        caller,
      }),
    ),
    400,
    'VALIDATION',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx(
        `http://localhost/items/_cms_users?filter=${encodeURIComponent("password_hash == 'x'")}`,
        { params: { table: '_cms_users' }, caller },
      ),
    ),
    400,
    'VALIDATION',
  );
});

// ---- permission check ordering ----

test('anonymous callers get 401 before table lookup, body parsing, or validation', async () => {
  const h = makeHarness();
  await createUserTables(h);
  await h.auth.migrate();
  const anon = anonCaller();

  // Unknown table: 401, not 404.
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx('http://localhost/items/does_not_exist', {
        params: { table: 'does_not_exist' },
        caller: anon,
      }),
    ),
    401,
    'UNAUTHENTICATED',
  );

  // Unknown table by pk: 401, not 404.
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/does_not_exist/1', {
        params: { table: 'does_not_exist', pk: '1' },
        caller: anon,
      }),
    ),
    401,
    'UNAUTHENTICATED',
  );

  // Invalid JSON body: 401, not 400.
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'POST',
      ['items', ':table'],
      makeCtx('http://localhost/items/posts', {
        method: 'POST',
        params: { table: 'posts' },
        rawBody: '{not json',
        caller: anon,
      }),
    ),
    401,
    'UNAUTHENTICATED',
  );

  await expectHttpError(
    invoke(
      h.itemRoutes,
      'POST',
      ['items', ':table'],
      makeCtx('http://localhost/items/does_not_exist', {
        method: 'POST',
        params: { table: 'does_not_exist' },
        rawBody: '{not json',
        caller: anon,
      }),
    ),
    401,
    'UNAUTHENTICATED',
  );

  // Bad pk and composite pk: 401, not 400.
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/posts/abc', {
        params: { table: 'posts', pk: 'abc' },
        caller: anon,
      }),
    ),
    401,
    'UNAUTHENTICATED',
  );
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/memberships/1', {
        params: { table: 'memberships', pk: '1' },
        caller: anon,
      }),
    ),
    401,
    'UNAUTHENTICATED',
  );

  // PATCH/DELETE with invalid bodies or unknown tables: 401 before validation/404.
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'PATCH',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/does_not_exist/1', {
        method: 'PATCH',
        params: { table: 'does_not_exist', pk: '1' },
        rawBody: '{bad',
        caller: anon,
      }),
    ),
    401,
    'UNAUTHENTICATED',
  );
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'DELETE',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/does_not_exist/1', {
        method: 'DELETE',
        params: { table: 'does_not_exist', pk: '1' },
        caller: anon,
      }),
    ),
    401,
    'UNAUTHENTICATED',
  );

  // System tables are denied before any schema lookup regardless of casing.
  const anonWithRead = anonCaller();
  anonWithRead.permissions = { tables: { posts: ['read'] }, folders: {} };
  for (const name of ['_cms_users', '_CMS_USERS']) {
    await expectHttpError(
      invoke(
        h.itemRoutes,
        'GET',
        ['items', ':table'],
        makeCtx(`http://localhost/items/${name}`, {
          params: { table: name },
          caller: anonWithRead,
        }),
      ),
      401,
      'UNAUTHENTICATED',
    );
  }
});

test('authenticated callers lacking permission get 403 before lookup/validation on existing and unknown tables', async () => {
  const h = makeHarness();
  await createUserTables(h);
  const readOnly = userCaller({ tables: { posts: ['read'] }, folders: {} });

  // Unknown table: lacking read yields 403, not 404 (no existence oracle).
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx('http://localhost/items/does_not_exist', {
        params: { table: 'does_not_exist' },
        caller: readOnly,
      }),
    ),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/does_not_exist/1', {
        params: { table: 'does_not_exist', pk: '1' },
        caller: readOnly,
      }),
    ),
    403,
    'FORBIDDEN',
  );

  // Unknown table with write/delete-capable-but-wrong-action permissions still 403.
  const writeOnly = userCaller({ tables: { does_not_exist: ['write'] }, folders: {} });
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx('http://localhost/items/does_not_exist', {
        params: { table: 'does_not_exist' },
        caller: writeOnly,
      }),
    ),
    403,
    'FORBIDDEN',
  );

  // Missing write/delete on existing table yields 403 before pk/body validation.
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'POST',
      ['items', ':table'],
      makeCtx('http://localhost/items/posts', {
        method: 'POST',
        params: { table: 'posts' },
        rawBody: '{bad',
        caller: readOnly,
      }),
    ),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'PATCH',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/posts/abc', {
        method: 'PATCH',
        params: { table: 'posts', pk: 'abc' },
        rawBody: '{bad',
        caller: readOnly,
      }),
    ),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'DELETE',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/posts/1', {
        method: 'DELETE',
        params: { table: 'posts', pk: '1' },
        caller: readOnly,
      }),
    ),
    403,
    'FORBIDDEN',
  );

  // System tables: no implicit admin access for non-system roles.
  const postsAdmin = userCaller({
    tables: { posts: ['read', 'write', 'delete'] },
    folders: {},
  });
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx('http://localhost/items/_cms_users', {
        params: { table: '_cms_users' },
        caller: postsAdmin,
      }),
    ),
    403,
    'FORBIDDEN',
  );
  const cmsUsersRead = userCaller({ tables: { _cms_users: ['read'] }, folders: {} });
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'POST',
      ['items', ':table'],
      makeCtx('http://localhost/items/_cms_users', {
        method: 'POST',
        params: { table: '_cms_users' },
        rawBody: '{bad',
        caller: cmsUsersRead,
      }),
    ),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'PATCH',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/_cms_users/1', {
        method: 'PATCH',
        params: { table: '_cms_users', pk: '1' },
        rawBody: '{bad',
        caller: cmsUsersRead,
      }),
    ),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'DELETE',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/_cms_users/1', {
        method: 'DELETE',
        params: { table: '_cms_users', pk: '1' },
        caller: cmsUsersRead,
      }),
    ),
    403,
    'FORBIDDEN',
  );
});

test('permitted caller: missing table -> 404, invalid body -> 400, bad/composite pk -> 400', async () => {
  const h = makeHarness();
  await createUserTables(h);

  // Permitted on a non-existent table: reaches schema lookup -> 404 (list, by pk, write, delete).
  const ghostAll = userCaller({
    tables: { ghost: ['read', 'write', 'delete'] },
    folders: {},
  });
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx('http://localhost/items/ghost', {
        params: { table: 'ghost' },
        caller: ghostAll,
      }),
    ),
    404,
    'NOT_FOUND',
  );
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/ghost/1', {
        params: { table: 'ghost', pk: '1' },
        caller: ghostAll,
      }),
    ),
    404,
    'NOT_FOUND',
  );
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'POST',
      ['items', ':table'],
      makeCtx('http://localhost/items/ghost', {
        method: 'POST',
        params: { table: 'ghost' },
        body: { name: 'x' },
        caller: ghostAll,
      }),
    ),
    404,
    'NOT_FOUND',
  );
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'PATCH',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/ghost/1', {
        method: 'PATCH',
        params: { table: 'ghost', pk: '1' },
        body: { name: 'x' },
        caller: ghostAll,
      }),
    ),
    404,
    'NOT_FOUND',
  );
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'DELETE',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/ghost/1', {
        method: 'DELETE',
        params: { table: 'ghost', pk: '1' },
        caller: ghostAll,
      }),
    ),
    404,
    'NOT_FOUND',
  );

  // Permitted caller with malformed body -> 400 VALIDATION (even if table is missing).
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'POST',
      ['items', ':table'],
      makeCtx('http://localhost/items/ghost', {
        method: 'POST',
        params: { table: 'ghost' },
        rawBody: '{not json',
        caller: ghostAll,
      }),
    ),
    400,
    'VALIDATION',
  );
  const writePosts = userCaller({ tables: { posts: ['write'], settings: ['write'] }, folders: {} });
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'POST',
      ['items', ':table'],
      makeCtx('http://localhost/items/posts', {
        method: 'POST',
        params: { table: 'posts' },
        body: [1, 2],
        caller: writePosts,
      }),
    ),
    400,
    'VALIDATION',
  );

  // Permitted caller with bad pk / composite pk -> 400 VALIDATION.
  const readAll = userCaller({
    tables: { posts: ['read'], memberships: ['read'] },
    folders: {},
  });
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/posts/abc', {
        params: { table: 'posts', pk: 'abc' },
        caller: readAll,
      }),
    ),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/memberships/1', {
        params: { table: 'memberships', pk: '1' },
        caller: readAll,
      }),
    ),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx('http://localhost/items/posts?limit=abc', {
        params: { table: 'posts' },
        caller: readAll,
      }),
    ),
    400,
    'VALIDATION',
  );
});

test('RBAC deny still applies to existing and non-existing table names', async () => {
  const h = makeHarness();
  await createUserTables(h);
  const caller = userCaller({ tables: { posts: ['read'] }, folders: {} });

  // Existing table: disallowed action -> 403.
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'DELETE',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/posts/1', {
        method: 'DELETE',
        params: { table: 'posts', pk: '1' },
        caller,
      }),
    ),
    403,
    'FORBIDDEN',
  );
  // Non-existing table: same 403, no oracle.
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'DELETE',
      ['items', ':table', ':pk'],
      makeCtx('http://localhost/items/ghost/1', {
        method: 'DELETE',
        params: { table: 'ghost', pk: '1' },
        caller,
      }),
    ),
    403,
    'FORBIDDEN',
  );

  // Case-insensitive table matching: `POSTS` read is allowed, write is denied.
  const upperRes = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table'],
    makeCtx('http://localhost/items/POSTS', {
      params: { table: 'POSTS' },
      caller,
    }),
  );
  assert.equal(upperRes.status, 200);
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'POST',
      ['items', ':table'],
      makeCtx('http://localhost/items/POSTS', {
        method: 'POST',
        params: { table: 'POSTS' },
        body: { title: 'x' },
        caller,
      }),
    ),
    403,
    'FORBIDDEN',
  );

  // Anonymous: 401 on both existing and non-existing names.
  for (const table of ['posts', 'ghost']) {
    await expectHttpError(
      invoke(
        h.itemRoutes,
        'GET',
        ['items', ':table'],
        makeCtx(`http://localhost/items/${table}`, {
          params: { table },
          caller: anonCaller(),
        }),
      ),
      401,
      'UNAUTHENTICATED',
    );
  }
});

// ---- aggregate=count ----

test('GET /items/:table?aggregate=count returns meta.aggregates.count independent of limit/offset', async () => {
  const h = makeHarness();
  await createUserTables(h);
  await seedPosts(h);

  const qs = new URLSearchParams();
  qs.set('filter', 'published == 1');
  qs.set('sort', 'views');
  qs.set('limit', '2');
  qs.set('offset', '1');
  qs.set('aggregate', 'count');
  const res = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table'],
    makeCtx(`http://localhost/items/posts?${qs.toString()}`, {
      params: { table: 'posts' },
      caller: systemCaller(),
    }),
  );
  assert.equal(res.status, 200);
  const body = await bodyOf<{
    data: Row[];
    meta: { limit: number; offset: number; aggregates: Record<string, number> };
  }>(res);
  assert.deepEqual(body.meta, { limit: 2, offset: 1, aggregates: { count: 3 } });
  assert.deepEqual(
    body.data.map((r) => r.title),
    ['beta', 'delta'],
  );

  // Offset past the end: no rows, same total count.
  const past = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table'],
    makeCtx('http://localhost/items/posts?filter=published%20%3D%3D%201&limit=2&offset=100&aggregate=count', {
      params: { table: 'posts' },
      caller: systemCaller(),
    }),
  );
  assert.equal(past.status, 200);
  const pastBody = await bodyOf<{
    data: Row[];
    meta: { limit: number; offset: number; aggregates: Record<string, number> };
  }>(past);
  assert.deepEqual(pastBody.data, []);
  assert.deepEqual(pastBody.meta, { limit: 2, offset: 100, aggregates: { count: 3 } });

  // Whitespace around the aggregate token is trimmed.
  const trimmed = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table'],
    makeCtx('http://localhost/items/posts?aggregate=%20count%20', {
      params: { table: 'posts' },
      caller: systemCaller(),
    }),
  );
  assert.equal(trimmed.status, 200);
  const trimmedBody = await bodyOf<{
    data: Row[];
    meta: { limit: number; offset: number; aggregates: Record<string, number> };
  }>(trimmed);
  assert.deepEqual(trimmedBody.meta.aggregates, { count: 4 });
});

test('GET /items/:table without aggregate (or empty value) keeps the existing meta shape', async () => {
  const h = makeHarness();
  await createUserTables(h);
  await seedPosts(h);

  for (const suffix of ['', '?aggregate=']) {
    const res = await invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx(`http://localhost/items/posts${suffix}`, {
        params: { table: 'posts' },
        caller: systemCaller(),
      }),
    );
    assert.equal(res.status, 200);
    const body = await bodyOf<{ data: Row[]; meta: Record<string, unknown> }>(res);
    assert.deepEqual(body.meta, { limit: 50, offset: 0 });
    assert.equal(body.data.length, 4);
  }
});

test('GET /items/:table invalid aggregate values -> 400 VALIDATION', async () => {
  const h = makeHarness();
  await createUserTables(h);
  await seedPosts(h);

  const bad = [
    'aggregate=sum',
    'aggregate=avg',
    'aggregate=COUNT',
    'aggregate=count,sum',
    'aggregate=count,count',
    'aggregate=count,',
    'aggregate=,count',
    'aggregate=count,,count',
    'aggregate=%20',
  ];
  for (const qs of bad) {
    await expectHttpError(
      invoke(
        h.itemRoutes,
        'GET',
        ['items', ':table'],
        makeCtx(`http://localhost/items/posts?${qs}`, {
          params: { table: 'posts' },
          caller: systemCaller(),
        }),
      ),
      400,
      'VALIDATION',
    );
  }
});

test('GET /items/:table?aggregate= guards: permission check precedes aggregate validation', async () => {
  const h = makeHarness();
  await createUserTables(h);
  await seedPosts(h);

  // Anonymous with bogus aggregate -> 401 before parsing aggregates.
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx('http://localhost/items/posts?aggregate=bogus', {
        params: { table: 'posts' },
        caller: anonCaller(),
      }),
    ),
    401,
    'UNAUTHENTICATED',
  );

  // Authenticated without read -> 403 even with bogus aggregate.
  const writeOnly = userCaller({ tables: { posts: ['write'] }, folders: {} });
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx('http://localhost/items/posts?aggregate=bogus', {
        params: { table: 'posts' },
        caller: writeOnly,
      }),
    ),
    403,
    'FORBIDDEN',
  );

  // Permitted caller gets 400 for the invalid aggregate.
  const readOnly = userCaller({ tables: { posts: ['read'] }, folders: {} });
  await expectHttpError(
    invoke(
      h.itemRoutes,
      'GET',
      ['items', ':table'],
      makeCtx('http://localhost/items/posts?aggregate=bogus', {
        params: { table: 'posts' },
        caller: readOnly,
      }),
    ),
    400,
    'VALIDATION',
  );

  // Permitted caller with count succeeds.
  const ok = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table'],
    makeCtx('http://localhost/items/posts?aggregate=count', {
      params: { table: 'posts' },
      caller: readOnly,
    }),
  );
  assert.equal(ok.status, 200);
  const body = await bodyOf<{
    data: Row[];
    meta: { limit: number; offset: number; aggregates: Record<string, number> };
  }>(ok);
  assert.equal(body.data.length, 4);
  assert.deepEqual(body.meta.aggregates, { count: 4 });
});

test('GET /items/_cms_users?aggregate=count works with read permission and leaks no hash', async () => {
  const h = makeHarness({ username: 'root', password: 'password123' });
  await createUserTables(h);
  await h.auth.migrate();
  const caller = userCaller({ tables: { _cms_users: ['read'] }, folders: {} });

  const res = await invoke(
    h.itemRoutes,
    'GET',
    ['items', ':table'],
    makeCtx('http://localhost/items/_cms_users?aggregate=count', {
      params: { table: '_cms_users' },
      caller,
    }),
  );
  assert.equal(res.status, 200);
  const body = await bodyOf<{
    data: Row[];
    meta: { limit: number; offset: number; aggregates: Record<string, number> };
  }>(res);
  assert.deepEqual(body.meta.aggregates, { count: 1 });
  assert.equal(body.data.length, 1);
  assert.equal(body.data[0]!.username, 'root');
  assert.equal('password_hash' in body.data[0]!, false);
  assert.equal(JSON.stringify(body).includes('password_hash'), false);
});
