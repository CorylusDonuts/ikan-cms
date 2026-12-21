import test from 'node:test';
import assert from 'node:assert/strict';
import { fullPermissions, makeDb } from './helpers/index.ts';
import { HttpError } from '../src/errors.ts';
import type { ErrorCode } from '../src/errors.ts';
import { createSchemaService } from '../src/core/schema/service.ts';
import type { SchemaService } from '../src/core/schema/service.ts';
import { createVersionRegistry } from '../src/core/versions.ts';
import { matchRoute } from '../src/http/router.ts';
import type { RequestContext, RouteDef } from '../src/http/router.ts';
import { createTableRoutes } from '../src/http/routes/tables.ts';
import type { Action, Caller, RolePermissions, SqlDriver, TableSpec } from '../src/types.ts';

type JsonObject = Record<string, any>;

type Fixture = {
  sql: SqlDriver;
  schema: SchemaService;
  routes: RouteDef[];
  admin: Caller;
};

function makeFixture(): Fixture {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const schema = createSchemaService({ sql, versions });
  const routes = createTableRoutes({ schema });
  const admin: Caller = {
    username: 'admin',
    role: 'admin',
    system: false,
    permissions: fullPermissions(),
  };
  return { sql, schema, routes, admin };
}

function callerWith(options: {
  username: string | null;
  role?: string;
  system?: boolean;
  permissions?: RolePermissions;
}): Caller {
  return {
    username: options.username,
    role: options.role ?? '',
    system: options.system ?? false,
    permissions: options.permissions ?? { tables: {}, folders: {} },
  };
}

function perms(tables: Record<string, Action[]>): RolePermissions {
  return { tables, folders: {} };
}

type RequestOptions = {
  json?: unknown;
  raw?: string;
  caller: Caller;
};

async function call(
  routes: RouteDef[],
  method: string,
  path: string,
  opts: RequestOptions,
): Promise<Response> {
  const match = matchRoute(routes, method, path);
  assert.equal(match.kind, 'matched', `${method} ${path} should match a route`);
  if (match.kind !== 'matched') throw new Error('unreachable');

  const body =
    opts.raw !== undefined
      ? opts.raw
      : opts.json !== undefined
        ? JSON.stringify(opts.json)
        : undefined;
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = body;
    init.headers = { 'content-type': 'application/json' };
  }
  const url = `http://localhost/${path}`;
  const ctx: RequestContext = {
    request: new Request(url, init),
    url: new URL(url),
    params: match.params,
    query: new URLSearchParams(),
    caller: opts.caller,
  };
  return await match.route.handler(ctx);
}

async function assertHttpError(
  fn: () => Promise<Response>,
  status: number,
  code: ErrorCode,
  message?: RegExp,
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
  if (message !== undefined) assert.match(caught.message, message);
  return caught;
}

async function readBody(res: Response): Promise<JsonObject> {
  return (await res.json()) as JsonObject;
}

const POSTS_SPEC: TableSpec = {
  name: 'posts',
  columns: [
    { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
    { name: 'title', type: 'TEXT', notNull: true },
    { name: 'published_at', type: 'TEXT', default: 'CURRENT_TIMESTAMP' },
  ],
  indexes: [{ columns: ['title'], unique: true }],
};

async function createPosts(f: Fixture): Promise<void> {
  const res = await call(f.routes, 'POST', 'tables', { json: POSTS_SPEC, caller: f.admin });
  assert.equal(res.status, 201);
}

test('POST /tables creates a table, returns 201 with fresh introspected schema', async () => {
  const f = makeFixture();
  const res = await call(f.routes, 'POST', 'tables', { json: POSTS_SPEC, caller: f.admin });
  assert.equal(res.status, 201);
  assert.match(res.headers.get('content-type') ?? '', /application\/json/);

  const body = await readBody(res);
  assert.deepEqual(Object.keys(body).sort(), ['data']);
  const schema = body.data as TableSchemaLike;
  assert.equal(schema.name, 'posts');
  assert.deepEqual(schema.primaryKey, ['id']);
  assert.deepEqual(
    schema.columns.map((c) => c.name),
    ['id', 'title', 'published_at'],
  );
  const idCol = schema.columns.find((c) => c.name === 'id')!;
  assert.equal(idCol.type, 'INTEGER');
  assert.equal(idCol.pk, true);
  assert.equal(idCol.autoIncrement, true);
  const titleCol = schema.columns.find((c) => c.name === 'title')!;
  assert.equal(titleCol.type, 'TEXT');
  assert.equal(titleCol.notNull, true);
  assert.equal(schema.indexes.length, 1);
  const idx = schema.indexes[0]!;
  assert.equal(idx.name, 'posts_title_idx');
  assert.deepEqual(idx.columns, ['title']);
  assert.equal(idx.unique, true);

  // Actual table exists in SQLite and introspection agrees.
  const tableNames = await f.sql.listTables();
  assert.ok(tableNames.includes('posts'));
  const introspected = await f.sql.introspectTable('posts');
  assert.deepEqual(introspected, schema);
  const viaService = await f.schema.getTable('posts');
  assert.deepEqual(viaService, schema);
});

test('POST /tables duplicate returns 409 CONFLICT', async () => {
  const f = makeFixture();
  await createPosts(f);
  await assertHttpError(
    () => call(f.routes, 'POST', 'tables', { json: POSTS_SPEC, caller: f.admin }),
    409,
    'CONFLICT',
  );
});

test('POST /tables invalid specs return 400 VALIDATION', async () => {
  const f = makeFixture();
  const badSpecs: unknown[] = [
    { name: 'nocols', columns: [] },
    { name: 'badtype', columns: [{ name: 'x', type: 'BOGUS' }] },
    { name: 'nodup', columns: [{ name: 'x', type: 'TEXT' }, { name: 'X', type: 'TEXT' }] },
    {
      name: 'multipk',
      columns: [
        { name: 'a', type: 'INTEGER', primaryKey: true },
        { name: 'b', type: 'INTEGER', primaryKey: true },
      ],
    },
    { name: 'autonotpk', columns: [{ name: 'a', type: 'INTEGER', autoIncrement: true }] },
    { name: 'badidx', columns: [{ name: 'a', type: 'TEXT' }], indexes: [{ columns: [] }] },
  ];
  for (const spec of badSpecs) {
    await assertHttpError(
      () => call(f.routes, 'POST', 'tables', { json: spec, caller: f.admin }),
      400,
      'VALIDATION',
    );
  }
  // None of the failed specs created a table.
  const names = await f.sql.listTables();
  for (const name of ['nocols', 'badtype', 'nodup', 'multipk', 'autonotpk', 'badidx']) {
    assert.ok(!names.includes(name), `${name} should not exist`);
  }
});

test('POST /tables requires a non-empty string name', async () => {
  const f = makeFixture();
  const specs: unknown[] = [
    { columns: [{ name: 'x', type: 'TEXT' }] },
    { name: '', columns: [{ name: 'x', type: 'TEXT' }] },
    { name: 42, columns: [{ name: 'x', type: 'TEXT' }] },
    { name: null, columns: [{ name: 'x', type: 'TEXT' }] },
  ];
  for (const spec of specs) {
    await assertHttpError(
      () => call(f.routes, 'POST', 'tables', { json: spec, caller: f.admin }),
      400,
      'VALIDATION',
      /name/i,
    );
  }
});

test('DELETE /tables/:table drops the table (204) and missing returns 404', async () => {
  const f = makeFixture();
  await createPosts(f);

  const res = await call(f.routes, 'DELETE', 'tables/posts', { caller: f.admin });
  assert.equal(res.status, 204);
  assert.equal(await res.text(), '');
  assert.ok(!(await f.sql.listTables()).includes('posts'));

  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/posts', { caller: f.admin }),
    404,
    'NOT_FOUND',
  );
});

test('POST /tables/:table/columns adds a column and returns fresh 200 schema', async () => {
  const f = makeFixture();
  await createPosts(f);

  const res = await call(f.routes, 'POST', 'tables/posts/columns', {
    json: { name: 'body', type: 'TEXT', default: 'empty' },
    caller: f.admin,
  });
  assert.equal(res.status, 200);
  const body = await readBody(res);
  const schema = body.data as TableSchemaLike;
  assert.ok(schema.columns.some((c) => c.name === 'body'));
  const bodyCol = schema.columns.find((c) => c.name === 'body')!;
  assert.equal(bodyCol.type, 'TEXT');
  assert.deepEqual(schema, await f.schema.getTable('posts'));
  assert.deepEqual(schema, await f.sql.introspectTable('posts'));

  // Missing table -> 404.
  await assertHttpError(
    () =>
      call(f.routes, 'POST', 'tables/missing/columns', {
        json: { name: 'x', type: 'TEXT' },
        caller: f.admin,
      }),
    404,
    'NOT_FOUND',
  );

  // Duplicate column -> 409.
  await assertHttpError(
    () =>
      call(f.routes, 'POST', 'tables/posts/columns', {
        json: { name: 'BODY', type: 'TEXT' },
        caller: f.admin,
      }),
    409,
    'CONFLICT',
  );

  // Invalid column specs -> 400.
  const badColumns: unknown[] = [
    { name: 'missingtype' },
    { name: 'badtype', type: 'WAT' },
    { type: 'TEXT' },
    { name: 'x', type: 'TEXT', autoIncrement: true },
    { name: 'x', type: 'TEXT', default: { nested: true } },
  ];
  for (const col of badColumns) {
    await assertHttpError(
      () => call(f.routes, 'POST', 'tables/posts/columns', { json: col, caller: f.admin }),
      400,
      'VALIDATION',
    );
  }
});

test('DELETE /tables/:table/columns/:column drops a column and returns fresh 200 schema', async () => {
  const f = makeFixture();
  await createPosts(f);

  const res = await call(f.routes, 'DELETE', 'tables/posts/columns/published_at', {
    caller: f.admin,
  });
  assert.equal(res.status, 200);
  const body = await readBody(res);
  const schema = body.data as TableSchemaLike;
  assert.ok(!schema.columns.some((c) => c.name === 'published_at'));
  assert.deepEqual(
    schema.columns.map((c) => c.name),
    ['id', 'title'],
  );
  assert.deepEqual(schema, await f.schema.getTable('posts'));

  // Missing column -> 404.
  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/posts/columns/nope', { caller: f.admin }),
    404,
    'NOT_FOUND',
  );

  // Missing table -> 404.
  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/missing/columns/title', { caller: f.admin }),
    404,
    'NOT_FOUND',
  );
});

test('DELETE /tables/:table/columns/:column surfaces SQLite constraint errors as 400', async () => {
  const f = makeFixture();
  const create = await call(f.routes, 'POST', 'tables', {
    json: {
      name: 'constrained',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'slug', type: 'TEXT', unique: true },
        { name: 'extra', type: 'TEXT' },
      ],
    },
    caller: f.admin,
  });
  assert.equal(create.status, 201);

  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/constrained/columns/slug', { caller: f.admin }),
    400,
    'VALIDATION',
  );
  // Dropping the primary key column also fails at SQLite level -> 400.
  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/constrained/columns/id', { caller: f.admin }),
    400,
    'VALIDATION',
  );
  // Table still intact.
  const schema = await f.schema.getTable('constrained');
  assert.deepEqual(
    schema.columns.map((c) => c.name),
    ['id', 'slug', 'extra'],
  );
});

test('POST /tables/:table/indexes creates indexes and returns fresh 200 schema', async () => {
  const f = makeFixture();
  await createPosts(f);

  const res = await call(f.routes, 'POST', 'tables/posts/indexes', {
    json: { columns: ['published_at'], unique: true },
    caller: f.admin,
  });
  assert.equal(res.status, 200);
  const body = await readBody(res);
  const schema = body.data as TableSchemaLike;
  const created = schema.indexes.find((i) => i.name === 'posts_published_at_idx');
  assert.ok(created, 'default index name should be used');
  assert.deepEqual(created!.columns, ['published_at']);
  assert.equal(created!.unique, true);
  assert.deepEqual(schema, await f.schema.getTable('posts'));

  // Explicit index name.
  const res2 = await call(f.routes, 'POST', 'tables/posts/indexes', {
    json: { name: 'idx_posts_pub_at', columns: ['published_at'] },
    caller: f.admin,
  });
  assert.equal(res2.status, 200);
  const schema2 = (await readBody(res2)).data as TableSchemaLike;
  const explicit = schema2.indexes.find((i) => i.name === 'idx_posts_pub_at');
  assert.ok(explicit);
  assert.equal(explicit!.unique, false);

  // Duplicate by name -> 409; equivalent unique+column-set -> 409.
  await assertHttpError(
    () =>
      call(f.routes, 'POST', 'tables/posts/indexes', {
        json: { name: 'idx_posts_pub_at', columns: ['published_at'] },
        caller: f.admin,
      }),
    409,
    'CONFLICT',
  );
  await assertHttpError(
    () =>
      call(f.routes, 'POST', 'tables/posts/indexes', {
        json: { name: 'another_name', columns: ['published_at'], unique: true },
        caller: f.admin,
      }),
    409,
    'CONFLICT',
  );

  // Missing table -> 404.
  await assertHttpError(
    () =>
      call(f.routes, 'POST', 'tables/missing/indexes', {
        json: { columns: ['x'] },
        caller: f.admin,
      }),
    404,
    'NOT_FOUND',
  );

  // Invalid index specs -> 400.
  const badIndexes: unknown[] = [
    { columns: [] },
    { columns: 'id' },
    { columns: ['select'] },
    { columns: ['bad col'] },
    { name: 'select', columns: ['id'] },
  ];
  for (const idx of badIndexes) {
    await assertHttpError(
      () => call(f.routes, 'POST', 'tables/posts/indexes', { json: idx, caller: f.admin }),
      400,
      'VALIDATION',
    );
  }
});

test('permissions: write on a table allows create/add column/create index, not drop', async () => {
  const f = makeFixture();
  const writer = callerWith({
    username: 'alice',
    role: 'editor',
    permissions: perms({ posts: ['write'] }),
  });

  // Creating a table requires write on the requested new table name.
  const created = await call(f.routes, 'POST', 'tables', {
    json: { name: 'posts', columns: [{ name: 'id', type: 'INTEGER' }] },
    caller: writer,
  });
  assert.equal(created.status, 201);

  const added = await call(f.routes, 'POST', 'tables/posts/columns', {
    json: { name: 'title', type: 'TEXT' },
    caller: writer,
  });
  assert.equal(added.status, 200);

  const indexed = await call(f.routes, 'POST', 'tables/posts/indexes', {
    json: { columns: ['title'] },
    caller: writer,
  });
  assert.equal(indexed.status, 200);

  // add another disposable column to attempt dropping it.
  const added2 = await call(f.routes, 'POST', 'tables/posts/columns', {
    json: { name: 'extra', type: 'TEXT' },
    caller: writer,
  });
  assert.equal(added2.status, 200);

  // No delete permission -> 403 FORBIDDEN.
  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/posts', { caller: writer }),
    403,
    'FORBIDDEN',
  );
  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/posts/columns/extra', { caller: writer }),
    403,
    'FORBIDDEN',
  );
  // Denied actions leave the table untouched.
  const schema = await f.schema.getTable('posts');
  assert.ok(schema.columns.some((c) => c.name === 'extra'));

  // Write on posts does not grant write on another table name.
  await assertHttpError(
    () =>
      call(f.routes, 'POST', 'tables', {
        json: { name: 'other', columns: [{ name: 'id', type: 'INTEGER' }] },
        caller: writer,
      }),
    403,
    'FORBIDDEN',
  );
});

test('permissions: fullPermissions caller (* with all actions) can do all DDL', async () => {
  const f = makeFixture();
  const full = callerWith({
    username: 'root',
    role: 'admin',
    permissions: fullPermissions(),
  });

  const create = await call(f.routes, 'POST', 'tables', {
    json: {
      name: 'everything',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'a', type: 'TEXT' },
      ],
    },
    caller: full,
  });
  assert.equal(create.status, 201);

  const addCol = await call(f.routes, 'POST', 'tables/everything/columns', {
    json: { name: 'b', type: 'TEXT' },
    caller: full,
  });
  assert.equal(addCol.status, 200);

  const index = await call(f.routes, 'POST', 'tables/everything/indexes', {
    json: { columns: ['a'] },
    caller: full,
  });
  assert.equal(index.status, 200);

  const dropCol = await call(f.routes, 'DELETE', 'tables/everything/columns/b', { caller: full });
  assert.equal(dropCol.status, 200);
  assert.ok(!((await readBody(dropCol)).data as TableSchemaLike).columns.some((c) => c.name === 'b'));

  const dropTable = await call(f.routes, 'DELETE', 'tables/everything', { caller: full });
  assert.equal(dropTable.status, 204);
  assert.ok(!(await f.sql.listTables()).includes('everything'));
});

test('permissions: anonymous caller gets 401 UNAUTHENTICATED on every tables route', async () => {
  const f = makeFixture();
  const anon = callerWith({ username: null, role: '', system: false });

  const requests: Array<() => Promise<Response>> = [
    () =>
      call(f.routes, 'POST', 'tables', {
        json: { name: 'anon', columns: [{ name: 'id', type: 'INTEGER' }] },
        caller: anon,
      }),
    () => call(f.routes, 'DELETE', 'tables/anon', { caller: anon }),
    () =>
      call(f.routes, 'POST', 'tables/anon/columns', {
        json: { name: 'x', type: 'TEXT' },
        caller: anon,
      }),
    () => call(f.routes, 'DELETE', 'tables/anon/columns/x', { caller: anon }),
    () =>
      call(f.routes, 'POST', 'tables/anon/indexes', {
        json: { columns: ['x'] },
        caller: anon,
      }),
  ];
  for (const fn of requests) {
    await assertHttpError(fn, 401, 'UNAUTHENTICATED');
  }
  assert.ok(!(await f.sql.listTables()).includes('anon'));
});

test('permissions: authenticated caller lacking permission gets 403 FORBIDDEN', async () => {
  const f = makeFixture();
  await createPosts(f);
  const viewer = callerWith({
    username: 'bob',
    role: 'viewer',
    permissions: perms({ posts: ['read'] }),
  });

  const requests: Array<() => Promise<Response>> = [
    () =>
      call(f.routes, 'POST', 'tables', {
        json: { name: 'newtab', columns: [{ name: 'id', type: 'INTEGER' }] },
        caller: viewer,
      }),
    () => call(f.routes, 'DELETE', 'tables/posts', { caller: viewer }),
    () =>
      call(f.routes, 'POST', 'tables/posts/columns', {
        json: { name: 'x', type: 'TEXT' },
        caller: viewer,
      }),
    () => call(f.routes, 'DELETE', 'tables/posts/columns/title', { caller: viewer }),
    () =>
      call(f.routes, 'POST', 'tables/posts/indexes', {
        json: { columns: ['title'] },
        caller: viewer,
      }),
  ];
  for (const fn of requests) {
    await assertHttpError(fn, 403, 'FORBIDDEN');
  }
  assert.ok((await f.sql.listTables()).includes('posts'));
  assert.ok(!(await f.sql.listTables()).includes('newtab'));
});

test('system table names are rejected with 400 VALIDATION before permission checks', async () => {
  const f = makeFixture();
  for (const systemName of ['_cms_users', '_cms_roles', 'sqlite_master', 'sqlite_sequence']) {
    for (const systemCaller of [f.admin, callerWith({ username: null })]) {
      await assertHttpError(
        () =>
          call(f.routes, 'POST', 'tables', {
            json: { name: systemName, columns: [{ name: 'id', type: 'INTEGER' }] },
            caller: systemCaller,
          }),
        400,
        'VALIDATION',
        /system table/i,
      );
      await assertHttpError(
        () => call(f.routes, 'DELETE', `tables/${systemName}`, { caller: systemCaller }),
        400,
        'VALIDATION',
        /system table/i,
      );
      await assertHttpError(
        () =>
          call(f.routes, 'POST', `tables/${systemName}/columns`, {
            json: { name: 'x', type: 'TEXT' },
            caller: systemCaller,
          }),
        400,
        'VALIDATION',
        /system table/i,
      );
      await assertHttpError(
        () =>
          call(f.routes, 'DELETE', `tables/${systemName}/columns/id`, {
            caller: systemCaller,
          }),
        400,
        'VALIDATION',
        /system table/i,
      );
      await assertHttpError(
        () =>
          call(f.routes, 'POST', `tables/${systemName}/indexes`, {
            json: { columns: ['id'] },
            caller: systemCaller,
          }),
        400,
        'VALIDATION',
        /system table/i,
      );
    }
  }
});

test('invalid identifier chars and SQL keywords return 400 VALIDATION', async () => {
  const f = makeFixture();
  await createPosts(f);

  const badNames = ['bad-name', 'bad name', '1abc', 'bad.name', 'x'.repeat(64), 'select', 'Table'];
  for (const name of badNames) {
    await assertHttpError(
      () =>
        call(f.routes, 'POST', 'tables', {
          json: { name, columns: [{ name: 'id', type: 'INTEGER' }] },
          caller: f.admin,
        }),
      400,
      'VALIDATION',
    );
    await assertHttpError(
      () => call(f.routes, 'DELETE', `tables/${encodeURIComponent(name)}`, { caller: f.admin }),
      400,
      'VALIDATION',
    );
    await assertHttpError(
      () =>
        call(f.routes, 'POST', `tables/${encodeURIComponent(name)}/columns`, {
          json: { name: 'x', type: 'TEXT' },
          caller: f.admin,
        }),
      400,
      'VALIDATION',
    );
    await assertHttpError(
      () =>
        call(f.routes, 'POST', `tables/${encodeURIComponent(name)}/indexes`, {
          json: { columns: ['id'] },
          caller: f.admin,
        }),
      400,
      'VALIDATION',
    );
  }

  for (const col of ['bad-name', 'bad name', 'select', 'order']) {
    await assertHttpError(
      () =>
        call(f.routes, 'POST', 'tables/posts/columns', {
          json: { name: col, type: 'TEXT' },
          caller: f.admin,
        }),
      400,
      'VALIDATION',
    );
    await assertHttpError(
      () => call(f.routes, 'DELETE', `tables/posts/columns/${encodeURIComponent(col)}`, { caller: f.admin }),
      400,
      'VALIDATION',
    );
  }
});

test('invalid JSON bodies and non-object bodies return 400 VALIDATION', async () => {
  const f = makeFixture();
  await createPosts(f);

  // Malformed JSON on create.
  await assertHttpError(
    () => call(f.routes, 'POST', 'tables', { raw: '{not json', caller: f.admin }),
    400,
    'VALIDATION',
    /invalid JSON body/i,
  );
  // Empty body on create.
  await assertHttpError(
    () => call(f.routes, 'POST', 'tables', { raw: '', caller: f.admin }),
    400,
    'VALIDATION',
    /invalid JSON body/i,
  );
  // Non-object JSON values on create.
  for (const value of [[], null, 'string', 123, true]) {
    await assertHttpError(
      () => call(f.routes, 'POST', 'tables', { json: value, caller: f.admin }),
      400,
      'VALIDATION',
    );
  }

  // Malformed and non-object bodies on columns.
  await assertHttpError(
    () => call(f.routes, 'POST', 'tables/posts/columns', { raw: 'nope', caller: f.admin }),
    400,
    'VALIDATION',
    /invalid JSON body/i,
  );
  for (const value of [[], null, 'string']) {
    await assertHttpError(
      () => call(f.routes, 'POST', 'tables/posts/columns', { json: value, caller: f.admin }),
      400,
      'VALIDATION',
    );
  }

  // Malformed and non-object bodies on indexes.
  await assertHttpError(
    () => call(f.routes, 'POST', 'tables/posts/indexes', { raw: 'nope', caller: f.admin }),
    400,
    'VALIDATION',
    /invalid JSON body/i,
  );
  for (const value of [[], null, 'string']) {
    await assertHttpError(
      () => call(f.routes, 'POST', 'tables/posts/indexes', { json: value, caller: f.admin }),
      400,
      'VALIDATION',
    );
  }
});

test('createTableRoutes returns the expected DDL routes', () => {
  const f = makeFixture();
  const summary = f.routes.map((r) => `${r.method} ${r.segments.join('/')}`);
  assert.deepEqual(summary, [
    'POST tables',
    'DELETE tables/:table',
    'POST tables/:table/columns',
    'DELETE tables/:table/columns/:column',
    'POST tables/:table/indexes',
    'DELETE tables/:table/indexes/:name',
  ]);
});

test('DELETE /tables/:table/indexes/:name drops the index and returns 200 {data: TableSchema}', async () => {
  const f = makeFixture();
  await createPosts(f);
  const created = await call(f.routes, 'POST', 'tables/posts/indexes', {
    json: { name: 'posts_published_idx', columns: ['published_at'] },
    caller: f.admin,
  });
  assert.equal(created.status, 200);

  const res = await call(f.routes, 'DELETE', 'tables/posts/indexes/posts_published_idx', {
    caller: f.admin,
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /application\/json/);
  const body = await readBody(res);
  assert.deepEqual(Object.keys(body), ['data']);
  const schema = body.data as TableSchemaLike;
  assert.equal(schema.name, 'posts');
  assert.equal(
    schema.indexes.some((idx) => idx.name === 'posts_published_idx'),
    false,
  );
  // The pre-existing index from the table spec is untouched.
  assert.ok(schema.indexes.some((idx) => idx.name === 'posts_title_idx'));

  // The name can be reused after dropping.
  const recreated = await call(f.routes, 'POST', 'tables/posts/indexes', {
    json: { name: 'posts_published_idx', columns: ['published_at'] },
    caller: f.admin,
  });
  assert.equal(recreated.status, 200);
});

test('DELETE /tables/:table/indexes/:name: permissions (delete required; anonymous 401, authed 403)', async () => {
  const f = makeFixture();
  await createPosts(f);
  await call(f.routes, 'POST', 'tables/posts/indexes', {
    json: { name: 'posts_published_idx', columns: ['published_at'] },
    caller: f.admin,
  });

  const anon = callerWith({ username: null });
  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/posts/indexes/posts_published_idx', { caller: anon }),
    401,
    'UNAUTHENTICATED',
  );

  const writeOnly = callerWith({ username: 'writer', permissions: perms({ posts: ['write'] }) });
  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/posts/indexes/posts_published_idx', { caller: writeOnly }),
    403,
    'FORBIDDEN',
    /permission denied/i,
  );

  const readOnly = callerWith({ username: 'reader', permissions: perms({ posts: ['read'] }) });
  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/posts/indexes/posts_published_idx', { caller: readOnly }),
    403,
    'FORBIDDEN',
  );

  // Index still exists after denials.
  const stillThere = await f.schema.getTable('posts');
  assert.ok(stillThere.indexes.some((idx) => idx.name === 'posts_published_idx'));

  const deleter = callerWith({ username: 'deleter', permissions: perms({ posts: ['delete'] }) });
  const ok = await call(f.routes, 'DELETE', 'tables/posts/indexes/posts_published_idx', {
    caller: deleter,
  });
  assert.equal(ok.status, 200);
  const body = await readBody(ok);
  const schema = body.data as TableSchemaLike;
  assert.equal(
    schema.indexes.some((idx) => idx.name === 'posts_published_idx'),
    false,
  );
});

test('DELETE /tables/:table/indexes/:name: guard ordering before permission, validation and 404s', async () => {
  const f = makeFixture();
  await createPosts(f);
  await call(f.routes, 'POST', 'tables/posts/indexes', {
    json: { name: 'posts_published_idx', columns: ['published_at'] },
    caller: f.admin,
  });
  const anon = callerWith({ username: null });

  // System table rejected with 400 before permission checks (even anonymous).
  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/_cms_roles/indexes/x', { caller: anon }),
    400,
    'VALIDATION',
    /system/i,
  );
  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/_cms_roles/indexes/x', { caller: f.admin }),
    400,
    'VALIDATION',
    /system/i,
  );

  // Identifier validation happens before permission lookup.
  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/bad-name/indexes/x', { caller: anon }),
    400,
    'VALIDATION',
  );
  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/posts/indexes/bad-name', { caller: f.admin }),
    400,
    'VALIDATION',
  );
  // Reserved keyword index name.
  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/posts/indexes/select', { caller: f.admin }),
    400,
    'VALIDATION',
  );

  // SQLite internal autoindex names rejected with 400.
  await call(f.routes, 'POST', 'tables', {
    json: {
      name: 'uniqtable',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'code', type: 'TEXT', unique: true },
      ],
    },
    caller: f.admin,
  });
  const uniqSchema = await f.schema.getTable('uniqtable');
  const autoindex = uniqSchema.indexes.find((idx) => idx.name.startsWith('sqlite_autoindex_'));
  assert.ok(autoindex, 'unique column should create a sqlite_autoindex');
  await assertHttpError(
    () => call(f.routes, 'DELETE', `tables/uniqtable/indexes/${autoindex.name}`, { caller: f.admin }),
    400,
    'VALIDATION',
  );

  // Missing table / index -> 404.
  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/missing/indexes/posts_published_idx', { caller: f.admin }),
    404,
    'NOT_FOUND',
  );
  await assertHttpError(
    () => call(f.routes, 'DELETE', 'tables/posts/indexes/nope_idx', { caller: f.admin }),
    404,
    'NOT_FOUND',
  );

  // Guard failures did not drop the existing index.
  assert.ok((await f.schema.getTable('posts')).indexes.some((idx) => idx.name === 'posts_published_idx'));
});

// Minimal shape used in assertions; avoids coupling to unused fields.
type TableSchemaLike = {
  name: string;
  columns: Array<{
    name: string;
    type: string;
    notNull: boolean;
    pk: boolean;
    autoIncrement: boolean;
    default: string | null;
  }>;
  primaryKey: string[];
  indexes: Array<{ name: string; columns: string[]; unique: boolean }>;
};
