import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CallCtx, Caller, RolePermissions, Row, SqlDriver, TableSchema } from '../src/types.ts';
import { ByteLru } from '../src/core/cache.ts';
import { createVersionRegistry } from '../src/core/versions.ts';
import type { VersionRegistry } from '../src/core/versions.ts';
import { createSchemaService } from '../src/core/schema/service.ts';
import type { SchemaService } from '../src/core/schema/service.ts';
import { createRowsService } from '../src/core/rows-service.ts';
import type { RowsService } from '../src/core/rows-service.ts';
import { createHookRegistry } from '../src/core/hooks.ts';
import { createSystemHooks, HIDDEN_COLUMNS } from '../src/auth/system-hooks.ts';
import { createAuthSystem } from '../src/auth/system.ts';
import { makeDb, fullPermissions, makeCaller } from './helpers/index.ts';
import { createSchemaRoutes } from '../src/http/routes/schema.ts';
import type { RequestContext, RouteDef } from '../src/http/router.ts';

type Harness = {
  sql: SqlDriver;
  versions: VersionRegistry;
  schema: SchemaService;
  rows: RowsService;
  schemaRoutes: RouteDef[];
};

async function makeHarness(
  routesFor?: (schema: SchemaService) => RouteDef[],
): Promise<Harness> {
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
  const auth = createAuthSystem({ sql, versions, adminRole: 'admin', hooks });
  const adminCtx: CallCtx = { caller: makeCaller('admin', fullPermissions()) };

  await schema.createTable(
    {
      name: 'posts',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
        { name: 'title', type: 'TEXT' },
      ],
    },
    adminCtx,
  );
  await schema.createTable(
    {
      name: 'settings',
      columns: [
        { name: 'name', type: 'TEXT', primaryKey: true },
        { name: 'value', type: 'TEXT' },
      ],
    },
    adminCtx,
  );
  await auth.migrate();
  schema.invalidate();

  const schemaRoutes =
    routesFor === undefined
      ? createSchemaRoutes({ schema, hiddenColumns: HIDDEN_COLUMNS })
      : routesFor(schema);
  return { sql, versions, schema, rows, schemaRoutes };
}

function anonCaller(): Caller {
  return { username: null, role: '', system: false, permissions: { tables: {}, folders: {} } };
}

function userCaller(permissions: RolePermissions): Caller {
  return { username: 'tester', role: 'editor', system: false, permissions };
}

function makeCtx(caller: Caller): RequestContext {
  const url = new URL('http://localhost/schema');
  const request = new Request(url.toString(), { method: 'GET' });
  return { request, url, params: {}, query: url.searchParams, caller };
}

async function invokeSchema(routes: RouteDef[], caller: Caller): Promise<Response> {
  const route = routes.find((r) => r.method === 'GET' && r.segments.length === 1 && r.segments[0] === 'schema');
  assert.ok(route, 'missing GET /schema route');
  return await route.handler(makeCtx(caller));
}

async function bodyOf<T>(res: Response): Promise<T> {
  return JSON.parse(await res.text()) as T;
}

function names(schemas: TableSchema[]): string[] {
  return schemas.map((s) => s.name).sort();
}

function columnNames(schema: TableSchema): string[] {
  return schema.columns.map((c) => c.name);
}

test('GET /schema with fullPermissions sees user tables and _cms_* tables, password_hash stripped', async () => {
  const h = await makeHarness();
  const res = await invokeSchema(h.schemaRoutes, userCaller(fullPermissions()));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');

  const raw = await bodyOf<Record<string, unknown>>(res);
  assert.deepEqual(Object.keys(raw), ['data']);
  const schemas = raw.data as TableSchema[];
  assert.deepEqual(names(schemas), ['_cms_roles', '_cms_users', 'posts', 'settings']);

  const users = schemas.find((s) => s.name === '_cms_users');
  assert.ok(users, '_cms_users present');
  assert.equal(columnNames(users!).includes('password_hash'), false);
  assert.ok(columnNames(users!).includes('username'));
  assert.ok(columnNames(users!).includes('email'));
  assert.ok(columnNames(users!).includes('role'));
  assert.ok(columnNames(users!).includes('created_at'));
  assert.deepEqual(users!.primaryKey, ['username']);

  const roles = schemas.find((s) => s.name === '_cms_roles');
  assert.ok(roles, '_cms_roles present');
  assert.ok(columnNames(roles!).includes('table_permissions'));
  assert.ok(columnNames(roles!).includes('folder_permissions'));

  const posts = schemas.find((s) => s.name === 'posts');
  assert.ok(posts, 'posts present');
  assert.deepEqual(columnNames(posts!), ['id', 'title']);
  assert.deepEqual(posts!.primaryKey, ['id']);

  // Cached schema object is untouched by the route's stripping.
  const cached = await h.schema.getTable('_cms_users');
  assert.ok(cached.columns.some((c) => c.name === 'password_hash'));

  // Repeated call keeps returning stripped output without mutating the cache.
  const res2 = await invokeSchema(h.schemaRoutes, userCaller(fullPermissions()));
  const schemas2 = (await bodyOf<{ data: TableSchema[] }>(res2)).data;
  const users2 = schemas2.find((s) => s.name === '_cms_users');
  assert.ok(users2);
  assert.equal(columnNames(users2!).includes('password_hash'), false);
  const cachedAfter = await h.schema.getTable('_cms_users');
  assert.ok(cachedAfter.columns.some((c) => c.name === 'password_hash'));
});

test('GET /schema with explicit {posts: [read]} sees only posts', async () => {
  const h = await makeHarness();
  const res = await invokeSchema(
    h.schemaRoutes,
    userCaller({ tables: { posts: ['read'] }, folders: {} }),
  );
  assert.equal(res.status, 200);
  const schemas = (await bodyOf<{ data: TableSchema[] }>(res)).data;
  assert.deepEqual(names(schemas), ['posts']);
  assert.equal(schemas[0]!.name, 'posts');

  // Any action on an explicitly granted table makes it visible.
  const res2 = await invokeSchema(
    h.schemaRoutes,
    userCaller({ tables: { settings: ['write'] }, folders: {} }),
  );
  const schemas2 = (await bodyOf<{ data: TableSchema[] }>(res2)).data;
  assert.deepEqual(names(schemas2), ['settings']);
});

test('GET /schema with no permissions sees []', async () => {
  const h = await makeHarness();

  const anonRes = await invokeSchema(h.schemaRoutes, anonCaller());
  assert.equal(anonRes.status, 200);
  assert.deepEqual((await bodyOf<{ data: TableSchema[] }>(anonRes)).data, []);

  const emptyRes = await invokeSchema(
    h.schemaRoutes,
    userCaller({ tables: {}, folders: {} }),
  );
  assert.equal(emptyRes.status, 200);
  assert.deepEqual((await bodyOf<{ data: TableSchema[] }>(emptyRes)).data, []);
});

test('hiddenColumns option strips columns and primaryKey without mutating cached schema', async () => {
  const h = await makeHarness((schema) =>
    createSchemaRoutes({ schema, hiddenColumns: { settings: ['name'] } }),
  );

  const res = await invokeSchema(h.schemaRoutes, userCaller(fullPermissions()));
  assert.equal(res.status, 200);
  const schemas = (await bodyOf<{ data: TableSchema[] }>(res)).data;

  const settings = schemas.find((s) => s.name === 'settings');
  assert.ok(settings, 'settings present');
  assert.deepEqual(columnNames(settings!), ['value']);
  assert.deepEqual(settings!.primaryKey, []);

  // Other tables retain their primary keys.
  const posts = schemas.find((s) => s.name === 'posts');
  assert.ok(posts);
  assert.deepEqual(posts!.primaryKey, ['id']);

  // Cached schema still contains the hidden column and primary key.
  const cached = await h.schema.getTable('settings');
  assert.deepEqual(columnNames(cached), ['name', 'value']);
  assert.deepEqual(cached.primaryKey, ['name']);
  assert.ok(cached.columns.some((c) => c.name === 'name'));
});

test('hiddenColumns option table lookup is case-insensitive', async () => {
  const h = await makeHarness((schema) =>
    createSchemaRoutes({
      schema,
      hiddenColumns: { SETTINGS: ['NAME'], _CMS_USERS: ['PASSWORD_HASH'] },
    }),
  );

  const res = await invokeSchema(h.schemaRoutes, userCaller(fullPermissions()));
  assert.equal(res.status, 200);
  const schemas = (await bodyOf<{ data: TableSchema[] }>(res)).data;

  const settings = schemas.find((s) => s.name === 'settings');
  assert.ok(settings);
  assert.deepEqual(columnNames(settings!), ['value']);
  assert.deepEqual(settings!.primaryKey, []);

  const users = schemas.find((s) => s.name === '_cms_users');
  assert.ok(users);
  assert.equal(columnNames(users!).includes('password_hash'), false);
  assert.ok(columnNames(users!).includes('username'));
});

test('without hiddenColumns option route returns full columns', async () => {
  const h = await makeHarness((schema) => createSchemaRoutes({ schema }));

  const res = await invokeSchema(h.schemaRoutes, userCaller(fullPermissions()));
  assert.equal(res.status, 200);
  const schemas = (await bodyOf<{ data: TableSchema[] }>(res)).data;
  const settings = schemas.find((s) => s.name === 'settings');
  assert.ok(settings);
  assert.deepEqual(columnNames(settings!), ['name', 'value']);
  assert.deepEqual(settings!.primaryKey, ['name']);
});
