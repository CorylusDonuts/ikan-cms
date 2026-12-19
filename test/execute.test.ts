import test from 'node:test';
import assert from 'node:assert/strict';
import { fullPermissions, makeCaller, makeDb } from './helpers/index.ts';
import { HttpError } from '../src/errors.ts';
import type {
  AfterReadCtx,
  AfterWriteCtx,
  BeforeQueryCtx,
  Caller,
  FileAccessCtx,
  Hooks,
  RolePermissions,
  Row,
  SelectQuery,
  SqlDriver,
  TableSpec,
} from '../src/types.ts';
import { ByteLru } from '../src/core/cache.ts';
import { createVersionRegistry } from '../src/core/versions.ts';
import { createSchemaService } from '../src/core/schema/service.ts';
import { ensureSchema } from '../src/core/schema/service.ts';
import { createExecutor } from '../src/core/execute.ts';
import {
  composeHooks,
  defaultHooks,
  runAfterRead,
  runAfterWrite,
  runBeforeQuery,
  runFileAccess,
} from '../src/core/hooks.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Counts = {
  all: number;
  run: number;
  exec: number;
  batch: number;
  listTables: number;
  introspectTable: number;
  introspectAll: number;
};

function spyDriver(inner: SqlDriver): { sql: SqlDriver; counts: Counts; reset: () => void } {
  const counts: Counts = {
    all: 0,
    run: 0,
    exec: 0,
    batch: 0,
    listTables: 0,
    introspectTable: 0,
    introspectAll: 0,
  };
  const sql: SqlDriver = {
    dialect: inner.dialect,
    all: async <T = Row>(statement: string, params?: unknown[]): Promise<T[]> => {
      counts.all++;
      return inner.all<T>(statement, params);
    },
    run: async (statement: string, params?: unknown[]) => {
      counts.run++;
      return inner.run(statement, params);
    },
    exec: async (statement: string) => {
      counts.exec++;
      return inner.exec(statement);
    },
    batch: async (statements) => {
      counts.batch++;
      return inner.batch(statements);
    },
    listTables: async () => {
      counts.listTables++;
      return inner.listTables();
    },
    introspectTable: async (name: string) => {
      counts.introspectTable++;
      return inner.introspectTable(name);
    },
    introspectAll: async (names?: string[]) => {
      counts.introspectAll++;
      return inner.introspectAll(names);
    },
  };
  return {
    sql,
    counts,
    reset: () => {
      counts.all = 0;
      counts.run = 0;
      counts.exec = 0;
      counts.batch = 0;
      counts.listTables = 0;
      counts.introspectTable = 0;
      counts.introspectAll = 0;
    },
  };
}

const POSTS_SPEC: TableSpec = {
  name: 'posts',
  columns: [
    { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
    { name: 'title', type: 'TEXT', notNull: true },
    { name: 'views', type: 'INTEGER', default: 0 },
    { name: 'slug', type: 'TEXT', unique: true },
  ],
};

function baseEnv(opts: { cacheEnabled?: boolean; hooks?: Hooks } = {}) {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const schema = createSchemaService({ sql: spy.sql, versions });
  const cache =
    opts.cacheEnabled === false
      ? null
      : new ByteLru<Row[]>({ maxBytes: 1024 * 1024 });
  const executor = createExecutor({
    sql: spy.sql,
    schema,
    versions,
    cache,
    hooks: opts.hooks,
  });
  return { spy, versions, schema, cache, executor };
}

async function seeded(opts: { cacheEnabled?: boolean; hooks?: Hooks } = {}) {
  const env = baseEnv(opts);
  await env.schema.ensureSchema([POSTS_SPEC]);
  return env;
}

function selectAll(overrides: Partial<SelectQuery> = {}): SelectQuery {
  return { filter: null, select: null, sort: [], limit: 50, offset: 0, ...overrides };
}

const admin = makeCaller('admin', fullPermissions());

const anon: Caller = {
  username: null,
  role: '',
  system: false,
  permissions: { tables: {}, folders: {} },
};

const authedNoPerms: Caller = {
  username: 'ed',
  role: 'editor',
  system: false,
  permissions: { tables: {}, folders: {} },
};

function userWith(permissions: RolePermissions, role = 'editor'): Caller {
  return { username: 'u', role, system: false, permissions };
}

const adminCtx = { caller: admin };

async function expectHttpError(
  promise: Promise<unknown>,
  status: number,
  code: string,
): Promise<HttpError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof HttpError, `expected HttpError, got ${String(err)}`);
    assert.equal(err.status, status);
    assert.equal(err.code, code);
    return err;
  }
  assert.fail('expected promise to reject');
}

// ---------------------------------------------------------------------------
// Executor: pipeline ordering / RBAC / system tables
// ---------------------------------------------------------------------------

test('missing table is 404 NOT_FOUND before permission check', async () => {
  const { executor, spy } = await seeded();
  await expectHttpError(executor.select('nope', selectAll(), { caller: anon }), 404, 'NOT_FOUND');
  assert.equal(spy.counts.all, 0);
  assert.equal(spy.counts.run, 0);
});

test('RBAC runs before hooks and before any query SQL (401 anon, 403 authed)', async () => {
  let hookCalls = 0;
  const { executor, schema, spy } = await seeded({
    hooks: {
      beforeQuery: () => {
        hookCalls++;
      },
    },
  });
  await schema.getTable('posts'); // warm schema cache so denials cost zero SQL
  spy.reset();

  // Anonymous: 401 on every operation, no hooks, no SQL.
  await expectHttpError(executor.select('posts', selectAll(), { caller: anon }), 401, 'UNAUTHENTICATED');
  await expectHttpError(executor.insert('posts', { title: 'x' }, { caller: anon }), 401, 'UNAUTHENTICATED');
  await expectHttpError(executor.update('posts', 1, { title: 'x' }, { caller: anon }), 401, 'UNAUTHENTICATED');
  await expectHttpError(executor.delete('posts', 1, { caller: anon }), 401, 'UNAUTHENTICATED');
  assert.equal(hookCalls, 0);

  // Authenticated without permissions: 403 on every operation.
  await expectHttpError(
    executor.select('posts', selectAll(), { caller: authedNoPerms }),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    executor.insert('posts', { title: 'x' }, { caller: authedNoPerms }),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    executor.update('posts', 1, { title: 'x' }, { caller: authedNoPerms }),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(executor.delete('posts', 1, { caller: authedNoPerms }), 403, 'FORBIDDEN');
  assert.equal(hookCalls, 0);

  assert.equal(spy.counts.all, 0);
  assert.equal(spy.counts.run, 0);
  assert.equal(spy.counts.exec, 0);
  assert.equal(spy.counts.batch, 0);
});

test('permission action mapping: select->read, insert/update->write, delete->delete', async () => {
  const { executor } = await seeded();
  const created = await executor.insert('posts', { title: 'a', slug: 'a' }, adminCtx);

  const readOnly = userWith({ tables: { posts: ['read'] }, folders: {} });
  assert.equal((await executor.select('posts', selectAll(), { caller: readOnly })).length, 1);
  await expectHttpError(executor.insert('posts', { title: 'b' }, { caller: readOnly }), 403, 'FORBIDDEN');
  await expectHttpError(executor.update('posts', created.id, { title: 'b' }, { caller: readOnly }), 403, 'FORBIDDEN');
  await expectHttpError(executor.delete('posts', created.id, { caller: readOnly }), 403, 'FORBIDDEN');

  const writeOnly = userWith({ tables: { posts: ['write'] }, folders: {} });
  await expectHttpError(executor.select('posts', selectAll(), { caller: writeOnly }), 403, 'FORBIDDEN');
  const inserted = await executor.insert('posts', { title: 'b', slug: 'b' }, { caller: writeOnly });
  const updated = await executor.update('posts', inserted.id, { title: 'c' }, { caller: writeOnly });
  assert.equal(updated?.title, 'c');
  await expectHttpError(executor.delete('posts', inserted.id, { caller: writeOnly }), 403, 'FORBIDDEN');

  const deleteOnly = userWith({ tables: { posts: ['delete'] }, folders: {} });
  await expectHttpError(executor.select('posts', selectAll(), { caller: deleteOnly }), 403, 'FORBIDDEN');
  await expectHttpError(executor.insert('posts', { title: 'd' }, { caller: deleteOnly }), 403, 'FORBIDDEN');
  await expectHttpError(executor.update('posts', created.id, { title: 'd' }, { caller: deleteOnly }), 403, 'FORBIDDEN');
  assert.equal(await executor.delete('posts', created.id, { caller: deleteOnly }), true);
});

test('system tables are allowed through the executor (RBAC guards them)', async () => {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const schema = createSchemaService({ sql: spy.sql, versions });
  await ensureSchema(spy.sql, [
    {
      name: '_cms_widgets',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
        { name: 'name', type: 'TEXT', notNull: true },
      ],
    },
  ]);
  const executor = createExecutor({
    sql: spy.sql,
    schema,
    versions,
    cache: new ByteLru<Row[]>({ maxBytes: 1024 * 1024 }),
  });

  assert.deepEqual(await executor.select('_cms_widgets', selectAll(), adminCtx), []);
  const row = await executor.insert('_cms_widgets', { name: 'w1' }, adminCtx);
  assert.equal(row.name, 'w1');
  const rows = await executor.select('_cms_widgets', selectAll(), adminCtx);
  assert.equal(rows.length, 1);

  // Anonymous still denied on system tables.
  await expectHttpError(
    executor.select('_cms_widgets', selectAll(), { caller: anon }),
    401,
    'UNAUTHENTICATED',
  );
});

// ---------------------------------------------------------------------------
// beforeQuery / afterRead / afterWrite hooks through the executor
// ---------------------------------------------------------------------------

test('beforeQuery mutations are observable: filter injection and values rewrite', async () => {
  const seenActions: string[] = [];
  const request = new Request('http://example.test/items/posts');
  const hooks: Hooks = {
    beforeQuery: (ctx) => {
      seenActions.push(ctx.action);
      assert.equal(ctx.table, 'posts');
      if (ctx.action === 'select') {
        assert.equal(ctx.values, null);
        assert.equal(ctx.request, request);
        ctx.query!.filter = { kind: 'cmp', column: 'title', op: '==', value: 'KEEP' };
      } else if (ctx.action === 'insert') {
        assert.equal(ctx.query, null);
        ctx.values!.title = String(ctx.values!.title).toUpperCase();
        ctx.values!.views = 7;
      } else if (ctx.action === 'update') {
        assert.equal(ctx.pk, 1);
        ctx.values = { ...ctx.values, views: 99 };
      } else if (ctx.action === 'delete') {
        assert.equal(ctx.pk, 1);
        assert.equal(ctx.values, null);
      }
    },
    afterRead: (ctx) => {
      assert.equal(ctx.action, 'select');
      assert.equal(ctx.request, request);
    },
  };
  const { executor } = await seeded({ hooks });

  await executor.insert('posts', { title: 'keep', slug: 'k' }, { caller: admin, request });
  await executor.insert('posts', { title: 'drop', slug: 'd' }, { caller: admin, request });

  const selected = await executor.select('posts', selectAll(), { caller: admin, request });
  assert.equal(selected.length, 1);
  assert.equal(selected[0]!.title, 'KEEP');
  assert.equal(selected[0]!.views, 7);

  const updated = await executor.update('posts', 1, { title: 'updated' }, { caller: admin, request });
  assert.equal(updated!.views, 99);

  const removed = await executor.delete('posts', 1, { caller: admin, request });
  assert.equal(removed, true);

  // beforeQuery ran for each operation (2 inserts, select, update, delete).
  assert.deepEqual(seenActions, ['insert', 'insert', 'select', 'update', 'delete']);
});

test('beforeQuery throwing HttpError denies and issues no SQL', async () => {
  const { executor, schema, spy } = await seeded({
    hooks: {
      beforeQuery: () => {
        throw new HttpError(403, 'FORBIDDEN', 'blocked by hook');
      },
    },
  });
  await schema.getTable('posts');
  spy.reset();
  const err = await expectHttpError(executor.select('posts', selectAll(), adminCtx), 403, 'FORBIDDEN');
  assert.equal(err.message, 'blocked by hook');
  assert.equal(spy.counts.all, 0);
  assert.equal(spy.counts.run, 0);
});

test('afterWrite threads the returned result (insert/update/delete) and sees ctx fields', async () => {
  const writes: Array<{ action: string; result: unknown; caller: Caller }> = [];
  const { executor } = await seeded({
    hooks: {
      afterWrite: (ctx) => {
        writes.push({ action: ctx.action, result: ctx.result, caller: ctx.caller });
        if (ctx.action === 'insert') {
          return { ...(ctx.result as Row), extra: 'inserted' };
        }
        if (ctx.action === 'update' && ctx.result !== null) {
          return { ...ctx.result, extra: 'updated' };
        }
        return undefined;
      },
    },
  });

  const inserted = await executor.insert('posts', { title: 'a', slug: 'a' }, adminCtx);
  assert.equal(inserted.extra, 'inserted');
  assert.equal(inserted.title, 'a');

  const updated = await executor.update('posts', inserted.id, { title: 'b' }, adminCtx);
  assert.equal(updated?.extra, 'updated');
  assert.equal(updated?.title, 'b');

  const missing = await executor.update('posts', 999, { title: 'c' }, adminCtx);
  assert.equal(missing, null);

  const deleted = await executor.delete('posts', inserted.id, adminCtx);
  assert.equal(deleted, true);

  assert.deepEqual(
    writes.map((w) => w.action),
    ['insert', 'update', 'update', 'delete'],
  );
  assert.equal(writes[2]!.result, null); // missing update
  assert.equal(writes[3]!.result, null); // delete always passes null
  assert.equal(writes[0]!.caller, admin);
});

test('afterRead mutating rows does not corrupt cached values', async () => {
  const hooks: Hooks = {
    afterRead: (ctx) => {
      for (const row of ctx.rows) row.title = 'MUTATED';
      ctx.rows.push({ id: 999, title: 'extra' });
    },
  };
  const env = await seeded({ hooks });
  await env.executor.insert('posts', { title: 'original', slug: 'o' }, adminCtx);
  env.spy.reset();

  const first = await env.executor.select('posts', selectAll(), adminCtx);
  assert.equal(first.length, 2);
  assert.equal(first[0]!.title, 'MUTATED');
  assert.equal(first[1]!.title, 'extra');
  assert.equal(env.spy.counts.all, 1); // one real query

  // A second executor without afterRead shares the cache and must see original rows.
  const plain = createExecutor({
    sql: env.spy.sql,
    schema: env.schema,
    versions: env.versions,
    cache: env.cache,
  });
  const second = await plain.select('posts', selectAll(), adminCtx);
  assert.equal(second.length, 1);
  assert.equal(second[0]!.title, 'original');
  assert.equal(env.spy.counts.all, 1); // cache hit, no second query
});

test('afterRead returning a replacement array is used and cache stays intact', async () => {
  const env = await seeded({
    hooks: { afterRead: (ctx) => ctx.rows.map((r) => ({ ...r, tagged: true })) },
  });
  await env.executor.insert('posts', { title: 'a', slug: 'a' }, adminCtx);
  env.spy.reset();

  const first = await env.executor.select('posts', selectAll(), adminCtx);
  assert.equal(first.length, 1);
  assert.equal(first[0]!.tagged, true);

  const plain = createExecutor({
    sql: env.spy.sql,
    schema: env.schema,
    versions: env.versions,
    cache: env.cache,
  });
  const second = await plain.select('posts', selectAll(), adminCtx);
  assert.equal(second.length, 1);
  assert.equal(second[0]!.tagged, undefined);
  assert.equal(env.spy.counts.all, 1);
});

// ---------------------------------------------------------------------------
// Cache behavior
// ---------------------------------------------------------------------------

test('cache hit avoids a second sql.all; empty arrays are cached too', async () => {
  const { executor, spy } = await seeded();
  await executor.insert('posts', { title: 'a', slug: 'a' }, adminCtx);
  spy.reset();

  const first = await executor.select('posts', selectAll(), adminCtx);
  assert.equal(first.length, 1);
  assert.equal(spy.counts.all, 1);
  const second = await executor.select('posts', selectAll(), adminCtx);
  assert.equal(second.length, 1);
  assert.deepEqual(second, first);
  assert.equal(spy.counts.all, 1);

  // Empty result is cached (new key due to filter).
  const emptyQuery = selectAll({
    filter: { kind: 'cmp', column: 'title', op: '==', value: 'does-not-exist' },
  });
  const empty1 = await executor.select('posts', emptyQuery, adminCtx);
  assert.deepEqual(empty1, []);
  assert.equal(spy.counts.all, 2);
  const empty2 = await executor.select('posts', emptyQuery, adminCtx);
  assert.deepEqual(empty2, []);
  assert.equal(spy.counts.all, 2);

  // Different query (different select list) is a different cache key.
  const projected = selectAll({ select: ['id', 'title'] });
  const projRows = await executor.select('posts', projected, adminCtx);
  assert.equal(projRows.length, 1);
  assert.equal(spy.counts.all, 3);
  assert.deepEqual(Object.keys(projRows[0]!), ['id', 'title']);
  // Same query again hits cache (all still 3).
  await executor.select('posts', projected, adminCtx);
  assert.equal(spy.counts.all, 3);
});

test('writes bump the table version so the next select misses the cache', async () => {
  const { executor, spy, versions } = await seeded();
  const v0 = versions.get('posts');

  const first = await executor.insert('posts', { title: 'one', slug: 'one' }, adminCtx);
  assert.equal(versions.get('posts'), v0 + 1);
  spy.reset();

  await executor.select('posts', selectAll(), adminCtx);
  assert.equal(spy.counts.all, 1);
  await executor.select('posts', selectAll(), adminCtx);
  assert.equal(spy.counts.all, 1);

  // insert -> next select misses.
  const second = await executor.insert('posts', { title: 'two', slug: 'two' }, adminCtx);
  assert.equal(spy.counts.all, 2);
  const afterInsert = await executor.select('posts', selectAll(), adminCtx);
  assert.equal(spy.counts.all, 3);
  assert.equal(afterInsert.length, 2);

  // update -> next select misses and sees updated row.
  await executor.update('posts', first.id, { title: 'one-updated' }, adminCtx);
  assert.equal(spy.counts.all, 4);
  const afterUpdate = await executor.select('posts', selectAll(), adminCtx);
  assert.equal(spy.counts.all, 5);
  assert.ok(afterUpdate.some((r) => r.title === 'one-updated'));

  // delete -> next select misses (delete uses sql.run, not sql.all).
  assert.equal(await executor.delete('posts', second.id, adminCtx), true);
  assert.equal(spy.counts.run, 1);
  const afterDelete = await executor.select('posts', selectAll(), adminCtx);
  assert.equal(spy.counts.all, 6);
  assert.equal(afterDelete.length, 1);
});

test('cache: null disables query caching', async () => {
  const { executor, spy } = await seeded({ cacheEnabled: false });
  await executor.insert('posts', { title: 'a', slug: 'a' }, adminCtx);
  spy.reset();

  await executor.select('posts', selectAll(), adminCtx);
  await executor.select('posts', selectAll(), adminCtx);
  assert.equal(spy.counts.all, 2);
});

// ---------------------------------------------------------------------------
// CRUD + driver error mapping + validation
// ---------------------------------------------------------------------------

test('insert returns the row; update/delete handle existing and missing pks', async () => {
  const { executor } = await seeded();
  const created = await executor.insert('posts', { title: 'hello', slug: 'h' }, adminCtx);
  assert.equal(typeof created.id, 'number');
  assert.equal(created.title, 'hello');
  assert.equal(created.views, 0);
  assert.equal(created.slug, 'h');

  const updated = await executor.update('posts', created.id, { title: 'world' }, adminCtx);
  assert.equal(updated?.id, created.id);
  assert.equal(updated?.title, 'world');

  const missingUpdate = await executor.update('posts', 424242, { title: 'nope' }, adminCtx);
  assert.equal(missingUpdate, null);

  assert.equal(await executor.delete('posts', created.id, adminCtx), true);
  assert.equal(await executor.delete('posts', created.id, adminCtx), false);
});

test('driver errors map: UNIQUE -> 409 CONFLICT, NOT NULL -> 400 VALIDATION', async () => {
  const { executor, versions } = await seeded();
  await executor.insert('posts', { title: 'a', slug: 'dup' }, adminCtx);

  const versionBefore = versions.get('posts');
  const uniqueErr = await expectHttpError(
    executor.insert('posts', { title: 'b', slug: 'dup' }, adminCtx),
    409,
    'CONFLICT',
  );
  assert.match(uniqueErr.message, /UNIQUE constraint failed/i);
  assert.equal(versions.get('posts'), versionBefore); // failed write did not bump

  // Update to a duplicate unique value maps too.
  const second = await executor.insert('posts', { title: 'c', slug: 'other' }, adminCtx);
  const updateUnique = await expectHttpError(
    executor.update('posts', second.id, { slug: 'dup' }, adminCtx),
    409,
    'CONFLICT',
  );
  assert.match(updateUnique.message, /UNIQUE constraint failed/i);

  const notNullInsert = await expectHttpError(
    executor.insert('posts', { title: null, slug: 'nn' }, adminCtx),
    400,
    'VALIDATION',
  );
  assert.match(notNullInsert.message, /NOT NULL constraint failed/i);

  const notNullUpdate = await expectHttpError(
    executor.update('posts', second.id, { title: null }, adminCtx),
    400,
    'VALIDATION',
  );
  assert.match(notNullUpdate.message, /NOT NULL constraint failed/i);
});

test('non-constraint driver errors are rethrown as-is; HttpErrors pass through identically', async () => {
  const base = makeDb();
  let failure: unknown = null;
  const sql: SqlDriver = {
    dialect: base.dialect,
    all: async <T = Row>(statement: string, params?: unknown[]): Promise<T[]> => {
      if (failure !== null) throw failure;
      return base.all<T>(statement, params);
    },
    run: async (statement: string, params?: unknown[]) => {
      if (failure !== null) throw failure;
      return base.run(statement, params);
    },
    exec: (statement) => base.exec(statement),
    batch: (statements) => base.batch(statements),
    listTables: () => base.listTables(),
    introspectTable: (name) => base.introspectTable(name),
    introspectAll: (names) => base.introspectAll(names),
  };
  const versions = createVersionRegistry();
  const schema = createSchemaService({ sql, versions });
  await schema.ensureSchema([POSTS_SPEC]);
  const executor = createExecutor({ sql, schema, versions, cache: null });

  const boom = new Error('disk on fire');
  failure = boom;
  await assert.rejects(
    () => executor.select('posts', selectAll(), adminCtx),
    (err: unknown) => err === boom,
  );

  const custom = new HttpError(400, 'VALIDATION', 'custom driver validation');
  failure = custom;
  await assert.rejects(
    () => executor.insert('posts', { title: 'x' }, adminCtx),
    (err: unknown) => err === custom,
  );
});

test('compile/validation errors propagate as VALIDATION 400 with no query SQL', async () => {
  const { executor, schema, spy } = await seeded();
  await schema.ensureSchema([
    {
      name: 'nopk',
      columns: [
        { name: 'a', type: 'TEXT' },
        { name: 'b', type: 'INTEGER' },
      ],
    },
  ]);
  const created = await executor.insert('posts', { title: 'a', slug: 'a' }, adminCtx);
  await schema.getTable('posts');
  await schema.getTable('nopk');
  spy.reset();

  await expectHttpError(
    executor.select('posts', selectAll({ select: ['nope'] }), adminCtx),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    executor.select('posts', selectAll({ sort: [{ column: 'nope', direction: 'asc' }] }), adminCtx),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    executor.select(
      'posts',
      selectAll({ filter: { kind: 'cmp', column: 'nope', op: '==', value: 1 } }),
      adminCtx,
    ),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    executor.select('posts', selectAll({ limit: -1 }), adminCtx),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    executor.insert('posts', { title: 'x', nope: 1 }, adminCtx),
    400,
    'VALIDATION',
  );
  await expectHttpError(executor.update('posts', created.id, {}, adminCtx), 400, 'VALIDATION');
  await expectHttpError(
    executor.update('posts', created.id, { id: 99, title: 'x' }, adminCtx),
    400,
    'VALIDATION',
  );
  const err = await expectHttpError(executor.delete('nopk', 1, adminCtx), 400, 'VALIDATION');
  assert.match(err.message, /no single primary key/i);

  assert.equal(spy.counts.all, 0);
  assert.equal(spy.counts.run, 0);
});

// ---------------------------------------------------------------------------
// hooks.ts: defaultHooks, composeHooks, run* helpers
// ---------------------------------------------------------------------------

test('defaultHooks is empty and composeHooks ignores undefined entries', () => {
  assert.deepEqual(defaultHooks, {});
  assert.deepEqual(composeHooks(undefined, undefined), {});
  assert.deepEqual(composeHooks(), {});
});

test('composeHooks: auth hooks use first defined function', async () => {
  const h1: Hooks = {
    authenticate: async () => null,
    onLogin: () => ({ role: 'from-h1' }),
  };
  const h2: Hooks = {
    authenticate: async () => anon,
    onLogin: () => ({ role: 'from-h2' }),
    onCreateUser: () => ({ role: 'from-h2' }),
  };
  const composed = composeHooks(undefined, h1, h2);
  assert.equal(composed.authenticate, h1.authenticate);
  assert.equal(composed.onLogin, h1.onLogin);
  assert.equal(composed.onCreateUser, h2.onCreateUser);

  // First hook lacking a field falls through to the next defined one.
  const partial: Hooks = {};
  const composed2 = composeHooks(partial, h1, h2);
  assert.equal(composed2.authenticate, h1.authenticate);
  assert.equal(composed2.onLogin, h1.onLogin);
  assert.equal(composed2.onCreateUser, h2.onCreateUser);

  // Only the first authenticate is invoked.
  let called = 0;
  const a: Hooks = { authenticate: async () => { called++; return null; } };
  const b: Hooks = { authenticate: async () => { called++; return anon; } };
  const composed3 = composeHooks(a, b);
  assert.equal(await composed3.authenticate!(new Request('http://x/')), null);
  assert.equal(called, 1);
});

test('composeHooks: beforeQuery runs in forward order with the same ctx', async () => {
  const order: string[] = [];
  const query = selectAll();
  const ctx: BeforeQueryCtx = {
    action: 'select',
    table: 'posts',
    query,
    values: null,
    pk: null,
    caller: admin,
  };
  const a: Hooks = {
    beforeQuery: (c) => {
      order.push('a');
      assert.equal(c, ctx);
      c.pk = 'set-by-a';
    },
  };
  const b: Hooks = {
    beforeQuery: (c) => {
      order.push('b');
      assert.equal(c, ctx);
      assert.equal(c.pk, 'set-by-a');
      c.query!.limit = 5;
    },
  };
  const composed = composeHooks(a, b);
  await composed.beforeQuery!(ctx);
  assert.deepEqual(order, ['a', 'b']);
  assert.equal(query.limit, 5);

  // runBeforeQuery helper with and without hooks.
  let ran = false;
  await runBeforeQuery(undefined, ctx);
  await runBeforeQuery({}, ctx);
  assert.equal(ran, false);
  await runBeforeQuery(
    {
      beforeQuery: () => {
        ran = true;
      },
    },
    ctx,
  );
  assert.equal(ran, true);
});

test('composeHooks: afterRead runs in reverse order, threading returned values and undefined-keeps', async () => {
  const order: string[] = [];
  const a: Hooks = {
    afterRead: (c) => {
      order.push('a');
      assert.deepEqual(c.rows.map((r) => r.id), [1, 3]);
      return [...c.rows, { id: 2 }];
    },
  };
  const b: Hooks = {
    afterRead: (c) => {
      order.push('b');
      c.rows.push({ id: 3 }); // mutate and return undefined => keeps mutated ctx.rows
    },
  };
  const composed = composeHooks(a, b);
  const ctx: AfterReadCtx = {
    action: 'select',
    table: 'posts',
    rows: [{ id: 1 }],
    caller: admin,
  };
  const out = await runAfterRead(composed, ctx);
  assert.deepEqual(order, ['b', 'a']);
  assert.deepEqual(out.map((r) => r.id), [1, 3, 2]);
  assert.deepEqual(ctx.rows.map((r) => r.id), [1]); // original untouched
});

test('composeHooks: afterWrite runs in reverse order, threading results (undefined keeps)', async () => {
  const order: string[] = [];
  const a: Hooks = {
    afterWrite: (c) => {
      order.push('a');
      assert.deepEqual(c.result, { id: 1, b: 2 });
      return { ...(c.result as Row), a: 1 };
    },
  };
  const b: Hooks = {
    afterWrite: (c) => {
      order.push('b');
      return { ...(c.result as Row), b: 2 };
    },
  };
  const composed = composeHooks(a, b);
  const ctx: AfterWriteCtx = {
    action: 'insert',
    table: 'posts',
    result: { id: 1 },
    caller: admin,
  };
  const out = await runAfterWrite(composed, ctx);
  assert.deepEqual(order, ['b', 'a']);
  assert.deepEqual(out, { id: 1, b: 2, a: 1 });
  assert.deepEqual(ctx.result, { id: 1 }); // original result object untouched
});

test('runAfterWrite threads result, keeps on undefined, honors null and mutations', async () => {
  const ctx: AfterWriteCtx = {
    action: 'delete',
    table: 'posts',
    result: null,
    caller: admin,
  };
  assert.equal(await runAfterWrite(undefined, ctx), null);
  assert.equal(await runAfterWrite({}, ctx), null);

  // undefined return keeps null
  assert.equal(
    await runAfterWrite(
      {
        afterWrite: () => {
          /* void */
        },
      },
      ctx,
    ),
    null,
  );

  // explicit null return is threaded
  const row: Row = { id: 1 };
  const rowsCtx: AfterWriteCtx = { ...ctx, action: 'update', result: row };
  assert.equal(await runAfterWrite({ afterWrite: () => null }, rowsCtx), null);

  // reassigning ctx.result with undefined return keeps the new value
  const reassigned: Row = { id: 2 };
  const out = await runAfterWrite(
    {
      afterWrite: (c) => {
        c.result = reassigned;
      },
    },
    rowsCtx,
  );
  assert.equal(out, reassigned);
  assert.equal(rowsCtx.result, row);
});

test('runAfterRead clones only when afterRead exists and preserves original rows', async () => {
  const rows: Row[] = [{ id: 1, meta: { title: 'a' } }];
  const ctx: AfterReadCtx = { action: 'select', table: 'posts', rows, caller: admin };

  // No afterRead -> same array reference, no clone.
  assert.equal(await runAfterRead(undefined, ctx), rows);
  assert.equal(await runAfterRead({}, ctx), rows);

  let received: Row[] | undefined;
  let receivedCtx: AfterReadCtx | undefined;
  const hook: Hooks = {
    afterRead: (c) => {
      received = c.rows;
      receivedCtx = c;
      c.rows[0]!.id = 99;
      c.rows[0]!.meta = { title: 'changed' };
    },
  };
  const result = await runAfterRead(hook, ctx);
  assert.ok(received !== undefined);
  assert.notEqual(received, rows);
  assert.notEqual(received![0], rows[0]);
  assert.equal(receivedCtx!.action, 'select');
  assert.equal(receivedCtx!.table, 'posts');
  assert.equal(receivedCtx!.caller, admin);
  assert.equal(result, received); // undefined return uses (mutated) clone
  assert.equal(result[0]!.id, 99);
  assert.equal(rows[0]!.id, 1); // original untouched
  assert.deepEqual(rows[0]!.meta, { title: 'a' });

  // Hook returning a new array wins.
  const replacement: Row[] = [{ id: 5 }];
  const result2 = await runAfterRead({ afterRead: () => replacement }, ctx);
  assert.equal(result2, replacement);
  assert.equal(rows[0]!.id, 1);
});

test('composeHooks + runFileAccess: onFileAccess forward order and denial', async () => {
  const order: string[] = [];
  const ctx: FileAccessCtx = { op: 'read', key: 'a.txt', caller: admin };
  const a: Hooks = {
    onFileAccess: (c) => {
      order.push('a');
      c.key = 'mutated.txt';
    },
  };
  const b: Hooks = {
    onFileAccess: (c) => {
      order.push('b');
      assert.equal(c.key, 'mutated.txt');
    },
  };
  const composed = composeHooks(a, b);
  await runFileAccess(composed, ctx);
  assert.deepEqual(order, ['a', 'b']);
  assert.equal(ctx.key, 'mutated.txt');

  // No hooks is a no-op.
  await runFileAccess(undefined, ctx);
  await runFileAccess({}, ctx);

  // Hook throwing HttpError denies (propagates identically).
  const denial = new HttpError(403, 'FORBIDDEN', 'file denied');
  await assert.rejects(
    () =>
      runFileAccess(
        {
          onFileAccess: () => {
            throw denial;
          },
        },
        ctx,
      ),
    (err: unknown) => err === denial,
  );

  // A composed first hook throwing prevents later hooks from running.
  let secondRan = false;
  const denyingComposed = composeHooks(
    {
      onFileAccess: () => {
        throw new HttpError(403, 'FORBIDDEN', 'stop');
      },
    },
    {
      onFileAccess: () => {
        secondRan = true;
      },
    },
  );
  await expectHttpError(runFileAccess(denyingComposed, ctx), 403, 'FORBIDDEN');
  assert.equal(secondRan, false);
});

// ---------------------------------------------------------------------------
// Canonical table identity / casing
// ---------------------------------------------------------------------------

test('reads via POSTS/Posts share the canonical cache and version', async () => {
  const { executor, spy, versions } = await seeded();
  await executor.insert('posts', { title: 'a', slug: 'a' }, adminCtx);
  spy.reset();

  const upper = await executor.select('POSTS', selectAll(), adminCtx);
  assert.equal(upper.length, 1);
  assert.equal(spy.counts.all, 1);

  const mixed = await executor.select('Posts', selectAll(), adminCtx);
  assert.deepEqual(mixed, upper);
  assert.equal(spy.counts.all, 1, 'Posts should hit the cache filled by POSTS');

  const lower = await executor.select('posts', selectAll(), adminCtx);
  assert.deepEqual(lower, upper);
  assert.equal(spy.counts.all, 1, 'posts should hit the cache filled by POSTS');

  const before = versions.get('posts');
  assert.equal(versions.get('POSTS'), before);
  assert.equal(versions.get('Posts'), before);
});

test('write via posts invalidates a read cached via POSTS', async () => {
  const { executor, spy, versions } = await seeded();
  await executor.insert('posts', { title: 'one', slug: 'one' }, adminCtx);
  spy.reset();

  const first = await executor.select('POSTS', selectAll(), adminCtx);
  assert.equal(first.length, 1);
  assert.equal(spy.counts.all, 1);
  // Cache hit, no SQL.
  await executor.select('POSTS', selectAll(), adminCtx);
  assert.equal(spy.counts.all, 1);

  const v0 = versions.get('POSTS');
  await executor.insert('posts', { title: 'two', slug: 'two' }, adminCtx);
  assert.equal(spy.counts.all, 2); // insert via sql.all (RETURNING)
  assert.equal(versions.get('POSTS'), v0 + 1);
  assert.equal(versions.get('posts'), v0 + 1);

  // Cached read via POSTS is now stale -> miss and fresh rows.
  const after = await executor.select('POSTS', selectAll(), adminCtx);
  assert.equal(spy.counts.all, 3);
  assert.equal(after.length, 2);

  // Update/delete through other casings also invalidate.
  await executor.update('Posts', first[0]!.id, { title: 'one-updated' }, adminCtx);
  const afterUpdate = await executor.select('posts', selectAll(), adminCtx);
  assert.ok(afterUpdate.some((r) => r.title === 'one-updated'));

  const rowToDelete = afterUpdate.find((r) => r.title === 'two');
  assert.ok(rowToDelete);
  assert.equal(await executor.delete('POSTS', rowToDelete!.id, adminCtx), true);
  const afterDelete = await executor.select('Posts', selectAll(), adminCtx);
  assert.equal(afterDelete.length, 1);
});

test('executor permission check denies GET SECRETS when secrets: [] shadows wildcard', async () => {
  const env = await seeded();
  await env.schema.ensureSchema([
    {
      name: 'secrets',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
        { name: 'value', type: 'TEXT', notNull: true },
      ],
    },
  ]);
  await env.executor.insert('secrets', { value: 's1' }, adminCtx);

  const wildcardButDenied = userWith({
    tables: { '*': ['read', 'write', 'delete'], secrets: [] },
    folders: {},
  });
  await expectHttpError(
    env.executor.select('SECRETS', selectAll(), { caller: wildcardButDenied }),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    env.executor.select('Secrets', selectAll(), { caller: wildcardButDenied }),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    env.executor.insert('SECRETS', { value: 'x' }, { caller: wildcardButDenied }),
    403,
    'FORBIDDEN',
  );

  // Other tables still allowed through '*'.
  const posts = await env.executor.select('posts', selectAll(), { caller: wildcardButDenied });
  assert.deepEqual(posts, []);

  // A casing-insensitive match that grants read works.
  const mixedGrant = userWith({ tables: { SecretS: ['read'] }, folders: {} });
  const rows = await env.executor.select('SECRETS', selectAll(), { caller: mixedGrant });
  assert.equal(rows.length, 1);
});

test('hook ctx.table is the canonical stored name regardless of requested casing', async () => {
  const seen: string[] = [];
  const { executor } = await seeded({
    hooks: {
      beforeQuery: (ctx) => {
        seen.push(`${ctx.action}:${ctx.table}`);
      },
      afterRead: (ctx) => {
        seen.push(`afterRead:${ctx.table}`);
      },
      afterWrite: (ctx) => {
        seen.push(`afterWrite:${ctx.action}:${ctx.table}`);
      },
    },
  });

  const created = await executor.insert('Posts', { title: 'a', slug: 'a' }, adminCtx);
  await executor.select('POSTS', selectAll(), adminCtx);
  await executor.update('pOsTs', created.id, { title: 'b' }, adminCtx);
  await executor.delete('POSTS', created.id, adminCtx);

  assert.deepEqual(seen, [
    'insert:posts',
    'afterWrite:insert:posts',
    'select:posts',
    'afterRead:posts',
    'update:posts',
    'afterWrite:update:posts',
    'delete:posts',
    'afterWrite:delete:posts',
  ]);
});

// ---------------------------------------------------------------------------
// selectWithAggregates
// ---------------------------------------------------------------------------

const COUNT_AGG = { fn: 'count', column: '*', alias: 'count' } as const;

test('selectWithAggregates: rows + count; count respects filter and ignores limit/offset', async () => {
  const { executor, spy } = await seeded();
  for (const [title, views] of [
    ['a', 5],
    ['b', 20],
    ['c', 15],
    ['d', 30],
  ] as const) {
    await executor.insert('posts', { title, views }, adminCtx);
  }
  spy.reset();

  const query = selectAll({
    filter: { kind: 'cmp', column: 'views', op: '>=', value: 15 },
    sort: [{ column: 'id', direction: 'asc' }],
    limit: 1,
    offset: 1,
  });
  const res = await executor.selectWithAggregates('posts', query, [COUNT_AGG], adminCtx);
  assert.deepEqual(
    res.rows.map((r) => r.title),
    ['c'],
  );
  assert.deepEqual(res.aggregates, { count: 3 });
  assert.equal(spy.counts.all, 2); // one rows query + one count query

  // Offset past the end yields no rows but the total is unchanged.
  const pastEnd = await executor.selectWithAggregates(
    'posts',
    selectAll({
      filter: { kind: 'cmp', column: 'views', op: '>=', value: 15 },
      limit: 2,
      offset: 100,
    }),
    [COUNT_AGG],
    adminCtx,
  );
  assert.deepEqual(pastEnd.rows, []);
  assert.deepEqual(pastEnd.aggregates, { count: 3 });
});

test('selectWithAggregates: count 0 and no-cache mode', async () => {
  const { executor } = await seeded();
  await executor.insert('posts', { title: 'a', views: 1 }, adminCtx);
  const none = await executor.selectWithAggregates(
    'posts',
    selectAll({ filter: { kind: 'cmp', column: 'title', op: '==', value: 'zzz' } }),
    [COUNT_AGG],
    adminCtx,
  );
  assert.deepEqual(none.rows, []);
  assert.deepEqual(none.aggregates, { count: 0 });

  const plain = await seeded({ cacheEnabled: false });
  await plain.executor.insert('posts', { title: 'x', views: 1 }, adminCtx);
  const r = await plain.executor.selectWithAggregates('posts', selectAll(), [COUNT_AGG], adminCtx);
  assert.equal(r.rows.length, 1);
  assert.deepEqual(r.aggregates, { count: 1 });
});

test('selectWithAggregates: one beforeQuery applies to rows and count; afterRead affects rows only', async () => {
  let beforeCalls = 0;
  let afterCalls = 0;
  const hooks: Hooks = {
    beforeQuery: (ctx) => {
      if (ctx.action !== 'select') return;
      beforeCalls++;
      ctx.query!.filter = { kind: 'cmp', column: 'title', op: '==', value: 'KEEP' };
    },
    afterRead: (ctx) => {
      afterCalls++;
      return [
        ...ctx.rows.map((r) => ({ ...r, tagged: true })),
        { id: 999, title: 'extra' },
      ];
    },
  };
  const { executor } = await seeded({ hooks });
  await executor.insert('posts', { title: 'KEEP', views: 1 }, adminCtx);
  await executor.insert('posts', { title: 'DROP', views: 1 }, adminCtx);

  beforeCalls = 0;
  afterCalls = 0;
  const res = await executor.selectWithAggregates('posts', selectAll(), [COUNT_AGG], adminCtx);
  assert.equal(beforeCalls, 1);
  assert.equal(afterCalls, 1);
  assert.equal(res.rows.length, 2);
  assert.equal(res.rows[0]!.title, 'KEEP');
  assert.equal(res.rows[0]!.tagged, true);
  // Count is computed from the post-hook filter on real rows; afterRead does not alter it.
  assert.deepEqual(res.aggregates, { count: 1 });
});

test('selectWithAggregates: RBAC read required; denials run no hooks or SQL', async () => {
  let hookCalls = 0;
  const { executor, schema, spy } = await seeded({
    hooks: {
      beforeQuery: () => {
        hookCalls++;
      },
    },
  });
  await schema.getTable('posts');
  spy.reset();

  const run = (caller: Caller) =>
    executor.selectWithAggregates('posts', selectAll(), [COUNT_AGG], { caller });

  await expectHttpError(run(anon), 401, 'UNAUTHENTICATED');
  await expectHttpError(run(authedNoPerms), 403, 'FORBIDDEN');
  const writeOnly = userWith({ tables: { posts: ['write'] }, folders: {} });
  await expectHttpError(run(writeOnly), 403, 'FORBIDDEN');
  assert.equal(hookCalls, 0);
  assert.equal(spy.counts.all, 0);
  assert.equal(spy.counts.run, 0);

  await executor.insert('posts', { title: 'a', views: 1 }, adminCtx);
  const readOnly = userWith({ tables: { posts: ['read'] }, folders: {} });
  const res = await run(readOnly);
  assert.equal(res.rows.length, 1);
  assert.deepEqual(res.aggregates, { count: 1 });
});

test('selectWithAggregates: caches rows and counts; write/DDL invalidate both', async () => {
  const { executor, schema, spy } = await seeded();
  await executor.insert('posts', { title: 'a', views: 1 }, adminCtx);
  await executor.insert('posts', { title: 'b', views: 2 }, adminCtx);
  spy.reset();

  const query = selectAll({
    filter: { kind: 'cmp', column: 'views', op: '>', value: 0 },
  });
  const first = await executor.selectWithAggregates('posts', query, [COUNT_AGG], adminCtx);
  assert.equal(first.rows.length, 2);
  assert.deepEqual(first.aggregates, { count: 2 });
  assert.equal(spy.counts.all, 2);

  const second = await executor.selectWithAggregates('posts', query, [COUNT_AGG], adminCtx);
  assert.equal(second.rows.length, 2);
  assert.deepEqual(second.aggregates, { count: 2 });
  assert.equal(spy.counts.all, 2); // both entries hit

  // Same filter, different limit/offset: rows miss, aggregate cache still hits.
  const paged = await executor.selectWithAggregates(
    'posts',
    selectAll({
      filter: { kind: 'cmp', column: 'views', op: '>', value: 0 },
      limit: 1,
      offset: 0,
    }),
    [COUNT_AGG],
    adminCtx,
  );
  assert.equal(paged.rows.length, 1);
  assert.deepEqual(paged.aggregates, { count: 2 });
  assert.equal(spy.counts.all, 3);

  // A write bumps the table version so both rows and count miss.
  await executor.insert('posts', { title: 'c', views: 3 }, adminCtx);
  spy.reset();
  const afterWrite = await executor.selectWithAggregates('posts', query, [COUNT_AGG], adminCtx);
  assert.equal(afterWrite.rows.length, 3);
  assert.deepEqual(afterWrite.aggregates, { count: 3 });
  assert.equal(spy.counts.all, 2);

  // DDL bumps the version too; the count SQL is unchanged so its miss proves invalidation.
  await schema.addColumn('posts', { name: 'extra', type: 'TEXT' });
  spy.reset();
  const afterDdl = await executor.selectWithAggregates('posts', query, [COUNT_AGG], adminCtx);
  assert.equal(afterDdl.rows.length, 3);
  assert.deepEqual(afterDdl.aggregates, { count: 3 });
  assert.equal(spy.counts.all, 2);
  assert.ok('extra' in afterDdl.rows[0]!);
});
