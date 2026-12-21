import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb, makeCaller, fullPermissions } from './helpers/index.ts';
import { HttpError } from '../src/errors.ts';
import type { CallCtx, SqlDriver, TableSpec } from '../src/types.ts';
import { createVersionRegistry } from '../src/core/versions.ts';
import { ensureSchema, createSchemaService } from '../src/core/schema/service.ts';
import { SYSTEM_PREFIX } from '../src/core/schema/ddl.ts';

const ctx: CallCtx = { caller: makeCaller('admin', fullPermissions()) };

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
    all: async <T>(statement: string, params?: unknown[]): Promise<T[]> => {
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

function makeSpecs(count: number, prefix = 't'): TableSpec[] {
  const specs: TableSpec[] = [];
  for (let i = 0; i < count; i++) {
    specs.push({
      name: `${prefix}${i}`,
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
        { name: 'title', type: 'TEXT', notNull: true, default: '' },
        { name: 'n', type: 'INTEGER', default: 0 },
      ],
      indexes: [{ columns: ['title'] }],
    });
  }
  return specs;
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
    assert.equal(err.status, status);
    assert.equal(err.code, code);
    return err;
  }
  assert.fail('expected promise to reject');
}

test('ensureSchema creates 30 tables with ONE introspectAll and no per-table introspection', async () => {
  const spy = spyDriver(makeDb());
  const specs = makeSpecs(30);

  await ensureSchema(spy.sql, specs);
  assert.equal(spy.counts.introspectAll, 1);
  assert.equal(spy.counts.listTables, 0);
  assert.equal(spy.counts.introspectTable, 0);
  assert.equal(spy.counts.exec, 60); // 30 tables + 30 indexes

  // Idempotent: second pass has no gaps.
  spy.reset();
  await ensureSchema(spy.sql, specs);
  assert.equal(spy.counts.introspectAll, 1);
  assert.equal(spy.counts.listTables, 0);
  assert.equal(spy.counts.introspectTable, 0);
  assert.equal(spy.counts.exec, 0);

  const tables = await spy.sql.listTables();
  assert.equal(tables.length, 30);
});

test('ensureSchema creates missing tables, adds columns and indexes, never drops', async () => {
  const spy = spyDriver(makeDb());
  await ensureSchema(spy.sql, [
    {
      name: 'posts',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
        { name: 'title', type: 'TEXT' },
        { name: 'legacy', type: 'TEXT', default: 'keep' },
      ],
    },
  ]);

  spy.reset();
  await ensureSchema(spy.sql, [
    {
      name: 'posts',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
        { name: 'title', type: 'TEXT' },
        { name: 'published', type: 'INTEGER', notNull: true, default: false },
        { name: 'flag', type: 'TEXT' }, // nullable, no default
      ],
      indexes: [
        { columns: ['title'] },
        { name: 'posts_published_flag_uniq', columns: ['published', 'flag'], unique: true },
      ],
    },
    {
      name: 'comments',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'body', type: 'TEXT' },
      ],
      indexes: [{ columns: ['body'] }],
    },
  ]);

  assert.equal(spy.counts.introspectAll, 1);
  assert.equal(spy.counts.listTables, 0);
  assert.equal(spy.counts.introspectTable, 0);
  // 2 add-columns, 2 indexes on posts, 1 new table + 1 index on comments.
  assert.equal(spy.counts.exec, 6);

  const posts = await spy.sql.introspectTable('posts');
  assert.ok(posts);
  assert.deepEqual(
    posts.columns.map((c) => c.name),
    ['id', 'title', 'legacy', 'published', 'flag'],
  );
  assert.equal(posts.columns.find((c) => c.name === 'legacy')!.default, "'keep'");
  assert.equal(posts.columns.find((c) => c.name === 'published')!.default, '0');
  assert.deepEqual(
    posts.indexes.map((i) => ({ name: i.name, columns: i.columns, unique: i.unique })),
    [
      { name: 'posts_published_flag_uniq', columns: ['published', 'flag'], unique: true },
      { name: 'posts_title_idx', columns: ['title'], unique: false },
    ],
  );

  // Existing equivalent index (unique + column set) is not recreated.
  spy.reset();
  await ensureSchema(spy.sql, [
    {
      name: 'posts',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
        { name: 'title', type: 'TEXT' },
        { name: 'flag', type: 'TEXT' },
        { name: 'published', type: 'INTEGER', notNull: true, default: false },
      ],
      indexes: [
        { name: 'different_name', columns: ['title'], unique: false },
        { columns: ['flag', 'published'], unique: true },
      ],
    },
  ]);
  assert.equal(spy.counts.exec, 0);
});

test('ensureSchema throws on NOT NULL column without default and executes nothing', async () => {
  const spy = spyDriver(makeDb());
  await ensureSchema(spy.sql, [
    {
      name: 'existing',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'a', type: 'TEXT' },
      ],
    },
  ]);

  spy.reset();
  await assert.rejects(
    () =>
      ensureSchema(spy.sql, [
        {
          name: 'brand_new',
          columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
        },
        {
          name: 'existing',
          columns: [
            { name: 'id', type: 'INTEGER', primaryKey: true },
            { name: 'a', type: 'TEXT' },
            { name: 'b', type: 'TEXT', notNull: true },
          ],
        },
      ]),
    (err: unknown) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 400);
      assert.equal(err.code, 'VALIDATION');
      assert.equal(
        err.message,
        'cannot auto-migrate existing.b: NOT NULL column needs a constant DEFAULT',
      );
      return true;
    },
  );
  assert.equal(spy.counts.exec, 0);
  assert.equal(await spy.sql.introspectTable('brand_new'), null);
});

test('ensureSchema allows system tables and requires explicit allowSystem only there', async () => {
  const sql = makeDb();
  await ensureSchema(sql, [
    {
      name: `${SYSTEM_PREFIX}meta`,
      columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
    },
  ]);
  const schema = await sql.introspectTable(`${SYSTEM_PREFIX}meta`);
  assert.ok(schema);
});

test('SchemaService.listAllSchemas batches over 30 tables and second call hits cache with zero driver calls', async () => {
  const spy = spyDriver(makeDb());
  await ensureSchema(spy.sql, makeSpecs(30));
  await ensureSchema(spy.sql, [
    { name: '_cms_users', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }] },
  ]);

  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  spy.reset();
  const first = await service.listAllSchemas();
  assert.equal(first.length, 30);
  assert.equal(spy.counts.listTables, 1);
  assert.equal(spy.counts.introspectAll, 1);
  assert.equal(spy.counts.introspectTable, 0);
  assert.ok(first.every((t) => !t.name.startsWith(SYSTEM_PREFIX)));

  spy.reset();
  const second = await service.listAllSchemas();
  assert.equal(second.length, 30);
  assert.deepEqual(spy.counts, {
    all: 0,
    run: 0,
    exec: 0,
    batch: 0,
    listTables: 0,
    introspectTable: 0,
    introspectAll: 0,
  });

  spy.reset();
  const tables = await service.listTables();
  assert.equal(tables.length, 30);
  assert.equal(spy.counts.listTables, 0);
});

test('SchemaService.getTable caches misses/hits, maps 404 and honours versions', async () => {
  const spy = spyDriver(makeDb());
  await ensureSchema(spy.sql, [
    {
      name: 'users',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'name', type: 'TEXT' },
      ],
    },
  ]);
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  spy.reset();
  const schema = await service.getTable('users');
  assert.deepEqual(schema.columns.map((c) => c.name), ['id', 'name']);
  assert.equal(spy.counts.introspectTable, 1);
  assert.equal(spy.counts.batch, 0);
  assert.equal(spy.counts.introspectAll, 0);

  spy.reset();
  const again = await service.getTable('users');
  assert.equal(again, schema);
  assert.equal(spy.counts.introspectTable, 0);

  await expectHttpError(service.getTable('missing'), 404, 'NOT_FOUND');
  assert.equal(spy.counts.introspectTable, 1);

  // External version bump changes the key -> cache miss.
  versions.bump('users');
  spy.reset();
  await service.getTable('users');
  assert.equal(spy.counts.introspectTable, 1);

  // Explicit invalidate deletes the current schema key.
  service.invalidate('users');
  spy.reset();
  await service.getTable('users');
  assert.equal(spy.counts.introspectTable, 1);
});

test('getTable returns the full raw schema including auth-protected columns', async () => {
  const spy = spyDriver(makeDb());
  await ensureSchema(spy.sql, [
    {
      name: '_cms_users',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'username', type: 'TEXT' },
        { name: 'password_hash', type: 'TEXT' },
      ],
    },
    {
      name: 'secrets',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'token', type: 'TEXT' },
      ],
    },
  ]);
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  // SchemaService does not know about auth tables: no column hiding anywhere.
  const cmsUsers = await service.getTable('_cms_users');
  assert.deepEqual(
    cmsUsers.columns.map((c) => c.name),
    ['id', 'username', 'password_hash'],
  );
  assert.deepEqual(cmsUsers.primaryKey, ['id']);

  // Cached raw view is returned on hits too.
  spy.reset();
  const cached = await service.getTable('_cms_users');
  assert.deepEqual(
    cached.columns.map((c) => c.name),
    ['id', 'username', 'password_hash'],
  );
  assert.equal(spy.counts.introspectTable, 0);

  const secrets = await service.getTable('secrets');
  assert.deepEqual(secrets.columns.map((c) => c.name), ['id', 'token']);
  assert.deepEqual(secrets.primaryKey, ['id']);

  // System tables remain excluded from listTables/listAllSchemas.
  const all = await service.listAllSchemas();
  assert.deepEqual(all.map((t) => t.name), ['secrets']);
  assert.deepEqual(all[0]!.columns.map((c) => c.name), ['id', 'token']);
});

test('createTable validates, rejects duplicates/system names, bumps version and returns fresh schema', async () => {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  const created = await service.createTable({
    name: 'widgets',
    columns: [
      { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
      { name: 'name', type: 'TEXT', notNull: true },
    ],
    indexes: [{ columns: ['name'] }],
  }, ctx);
  assert.equal(versions.get('widgets'), 2);
  assert.deepEqual(created.columns.map((c) => c.name), ['id', 'name']);
  assert.deepEqual(created.indexes.map((i) => i.name), ['widgets_name_idx']);

  // createTable returns cached fresh schema: a hit issues no introspection.
  spy.reset();
  const hit = await service.getTable('widgets');
  assert.equal(spy.counts.introspectTable, 0);
  assert.deepEqual(hit, created);

  await expectHttpError(
    service.createTable({
      name: 'widgets',
      columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
    }, ctx),
    409,
    'CONFLICT',
  );
  await expectHttpError(
    service.createTable({
      name: '_cms_evil',
      columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
    }, ctx),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    service.createTable({
      name: 'select',
      columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
    }, ctx),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    service.createTable({
      name: 'bad',
      columns: [{ name: 'id', type: 'VARCHAR' }],
    }, ctx),
    400,
    'VALIDATION',
  );
  assert.equal(versions.get('widgets'), 2);
});

test('dropTable maps system/missing/existing and drops from list cache', async () => {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  await service.createTable({
    name: 'doomed',
    columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
  }, ctx);
  const listed = await service.listAllSchemas();
  assert.equal(listed.length, 1);
  assert.equal(versions.get('doomed'), 2);

  await expectHttpError(service.dropTable('_cms_users', ctx), 400, 'VALIDATION');
  await expectHttpError(service.dropTable('sqlite_master', ctx), 400, 'VALIDATION');
  await expectHttpError(service.dropTable('nope', ctx), 404, 'NOT_FOUND');

  await service.dropTable('doomed', ctx);
  assert.equal(versions.get('doomed'), 3);
  await expectHttpError(service.getTable('doomed'), 404, 'NOT_FOUND');
  assert.deepEqual(await service.listAllSchemas(), []);
});

test('addColumn validates table/spec, maps 404/409/SQL errors and bumps version', async () => {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  await service.createTable({
    name: 'items',
    columns: [
      { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
      { name: 'title', type: 'TEXT' },
    ],
  }, ctx);
  assert.equal(versions.get('items'), 2);

  const updated = await service.addColumn('items', {
    name: 'active',
    type: 'boolean',
    notNull: true,
    default: true,
  }, ctx);
  assert.equal(versions.get('items'), 3);
  assert.equal(updated.columns.find((c) => c.name === 'active')!.type, 'INTEGER');
  assert.equal(updated.columns.find((c) => c.name === 'active')!.default, '1');

  await expectHttpError(
    service.addColumn('items', { name: 'active', type: 'INTEGER' }, ctx),
    409,
    'CONFLICT',
  );
  await expectHttpError(
    service.addColumn('missing', { name: 'x', type: 'TEXT' }, ctx),
    404,
    'NOT_FOUND',
  );
  await expectHttpError(
    service.addColumn('items', { name: 'bad', type: 'VARCHAR' }, ctx),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    service.addColumn('items', { name: 'select', type: 'TEXT' }, ctx),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    service.addColumn('_cms_roles', { name: 'x', type: 'TEXT' }, ctx),
    400,
    'VALIDATION',
  );

  // SQLite rejects ADD COLUMN ... UNIQUE -> mapped to VALIDATION 400.
  await expectHttpError(
    service.addColumn('items', { name: 'uniq', type: 'TEXT', unique: true }, ctx),
    400,
    'VALIDATION',
  );
  assert.equal(versions.get('items'), 3);
  const current = await service.getTable('items');
  assert.equal(current.columns.some((c) => c.name === 'uniq'), false);
});

test('dropColumn maps missing table/column, SQL errors and bumps version', async () => {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  await service.createTable({
    name: 'docs',
    columns: [
      { name: 'id', type: 'INTEGER', primaryKey: true },
      { name: 'slug', type: 'TEXT', unique: true },
      { name: 'body', type: 'TEXT' },
    ],
  }, ctx);
  assert.equal(versions.get('docs'), 2);

  await expectHttpError(service.dropColumn('missing', 'x', ctx), 404, 'NOT_FOUND');
  await expectHttpError(service.dropColumn('docs', 'nope', ctx), 404, 'NOT_FOUND');

  const afterDrop = await service.dropColumn('docs', 'body', ctx);
  assert.equal(versions.get('docs'), 3);
  assert.deepEqual(afterDrop.columns.map((c) => c.name), ['id', 'slug']);

  // SQLite refuses to drop the unique column -> mapped to VALIDATION 400.
  await expectHttpError(service.dropColumn('docs', 'slug', ctx), 400, 'VALIDATION');
  assert.equal(versions.get('docs'), 3);

  await expectHttpError(service.dropColumn('_cms_users', 'password_hash', ctx), 400, 'VALIDATION');
});

test('createIndex creates named/default index, rejects duplicates, bumps version', async () => {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  await service.createTable({
    name: 'articles',
    columns: [
      { name: 'id', type: 'INTEGER', primaryKey: true },
      { name: 'slug', type: 'TEXT', unique: true },
      { name: 'title', type: 'TEXT' },
      { name: 'author', type: 'TEXT' },
    ],
  }, ctx);
  assert.equal(versions.get('articles'), 2);

  const withIndex = await service.createIndex('articles', {
    columns: ['title', 'author'],
    unique: true,
  }, ctx);
  assert.equal(versions.get('articles'), 3);
  assert.ok(
    withIndex.indexes.some(
      (i) => i.name === 'articles_title_author_idx' && i.unique && i.columns.length === 2,
    ),
  );

  // Duplicate name.
  await expectHttpError(
    service.createIndex('articles', { name: 'articles_title_author_idx', columns: ['title'] }, ctx),
    409,
    'CONFLICT',
  );
  // Duplicate unique + column set with a different name.
  await expectHttpError(
    service.createIndex('articles', { name: 'other_name', columns: ['author', 'title'], unique: true }, ctx),
    409,
    'CONFLICT',
  );
  // Same columns but non-unique is allowed.
  const normal = await service.createIndex('articles', { columns: ['author', 'title'] }, ctx);
  assert.equal(versions.get('articles'), 4);
  assert.ok(normal.indexes.some((i) => i.name === 'articles_author_title_idx' && !i.unique));

  // Inline UNIQUE column produces an autoindex matched as equivalent.
  await expectHttpError(
    service.createIndex('articles', { name: 'slug_uniq', columns: ['slug'], unique: true }, ctx),
    409,
    'CONFLICT',
  );

  await expectHttpError(
    service.createIndex('missing', { columns: ['id'] }, ctx),
    404,
    'NOT_FOUND',
  );
  await expectHttpError(
    service.createIndex('articles', { columns: ['does_not_exist'] }, ctx),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    service.createIndex('articles', { columns: [] }, ctx),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    service.createIndex('articles', { name: 'select', columns: ['title'] }, ctx),
    400,
    'VALIDATION',
  );
  assert.equal(versions.get('articles'), 4);
});

test('service.ensureSchema bumps changed tables, invalidates cache and refreshes list', async () => {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  await service.ensureSchema([
    {
      name: 'alpha',
      columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
    },
  ]);
  assert.equal(versions.get('alpha'), 2);

  const firstList = await service.listAllSchemas();
  assert.deepEqual(firstList.map((t) => t.name), ['alpha']);

  // No gaps -> no version bump, no DDL.
  spy.reset();
  await service.ensureSchema([
    {
      name: 'alpha',
      columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
    },
  ]);
  assert.equal(versions.get('alpha'), 2);
  assert.equal(spy.counts.exec, 0);

  // Adds a table: names cache must be cleared so listAllSchemas sees it.
  await service.ensureSchema([
    {
      name: 'alpha',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'name', type: 'TEXT' },
      ],
    },
    {
      name: 'beta',
      columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
    },
  ]);
  assert.equal(versions.get('alpha'), 3);
  assert.equal(versions.get('beta'), 2);

  const secondList = await service.listAllSchemas();
  assert.deepEqual(secondList.map((t) => t.name), ['alpha', 'beta']);
  assert.deepEqual(
    secondList.find((t) => t.name === 'alpha')!.columns.map((c) => c.name),
    ['id', 'name'],
  );
  assert.deepEqual(secondList.find((t) => t.name === 'beta')!.columns.map((c) => c.name), ['id']);
});

test('service.ensureSchema rejects system specs with VALIDATION and no driver calls', async () => {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  await expectHttpError(
    service.ensureSchema([
      {
        name: '_cms_users',
        columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
      },
    ]),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    service.ensureSchema([
      {
        name: 'sqlite_sequence',
        columns: [{ name: 'name', type: 'TEXT' }],
      },
    ]),
    400,
    'VALIDATION',
  );
  for (const count of Object.values(spy.counts)) assert.equal(count, 0);
  assert.equal(await spy.sql.introspectTable('_cms_users'), null);

  // Standalone ensureSchema still allows system tables (used by AuthSystem.migrate).
  await ensureSchema(spy.sql, [
    {
      name: '_cms_users',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'password_hash', type: 'TEXT' },
      ],
    },
  ]);
  const schema = await spy.sql.introspectTable('_cms_users');
  assert.ok(schema);
  assert.deepEqual(schema.columns.map((c) => c.name), ['id', 'password_hash']);
});

test('service.ensureSchema creating a user table invalidates listTables/listAllSchemas cache', async () => {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  assert.deepEqual(await service.listTables(), []);
  assert.deepEqual(await service.listAllSchemas(), []);
  // Prime the list caches with a second read.
  assert.deepEqual(await service.listTables(), []);

  await service.ensureSchema([
    {
      name: 'alpha',
      columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
    },
  ]);
  assert.equal(versions.get('alpha'), 2);

  assert.deepEqual(await service.listTables(), ['alpha']);
  assert.deepEqual((await service.listAllSchemas()).map((t) => t.name), ['alpha']);
});

test('listAllSchemas({ includeSystem: true }) includes _cms_* tables, excludes sqlite_*, caches, and invalidates on DDL', async () => {
  const base = makeDb();
  const inner: SqlDriver = {
    dialect: base.dialect,
    all: <T>(statement: string, params?: unknown[]) => base.all<T>(statement, params),
    run: (statement: string, params?: unknown[]) => base.run(statement, params),
    exec: (statement: string) => base.exec(statement),
    batch: (statements) => base.batch(statements),
    listTables: async () => [...(await base.listTables()), 'sqlite_sequence', 'sqlite_master'],
    introspectTable: (name: string) => base.introspectTable(name),
    introspectAll: (names?: string[]) => base.introspectAll(names),
  };
  const spy = spyDriver(inner);
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  await ensureSchema(spy.sql, [
    {
      name: '_cms_users',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'username', type: 'TEXT' },
        { name: 'password_hash', type: 'TEXT' },
      ],
    },
    {
      name: '_cms_roles',
      columns: [{ name: 'name', type: 'TEXT', primaryKey: true }],
    },
    { name: 'alpha', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }] },
    { name: 'beta', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }] },
  ]);

  spy.reset();
  const userOnly = await service.listAllSchemas();
  assert.deepEqual(userOnly.map((t) => t.name), ['alpha', 'beta']);
  assert.equal(spy.counts.listTables, 1);
  assert.equal(spy.counts.introspectAll, 1);
  assert.equal(spy.counts.introspectTable, 0);

  spy.reset();
  const withSystem = await service.listAllSchemas({ includeSystem: true });
  assert.deepEqual(
    withSystem.map((t) => t.name),
    ['_cms_roles', '_cms_users', 'alpha', 'beta'],
  );
  assert.equal(withSystem.some((t) => t.name.startsWith('sqlite_')), false);
  assert.deepEqual(
    withSystem.find((t) => t.name === '_cms_users')!.columns.map((c) => c.name),
    ['id', 'username', 'password_hash'],
  );
  assert.equal(spy.counts.listTables, 1);
  assert.equal(spy.counts.introspectAll, 1); // only the two _cms_* misses
  assert.equal(spy.counts.introspectTable, 0);

  spy.reset();
  const withSystemAgain = await service.listAllSchemas({ includeSystem: true });
  assert.deepEqual(
    withSystemAgain.map((t) => t.name),
    ['_cms_roles', '_cms_users', 'alpha', 'beta'],
  );
  assert.deepEqual(spy.counts, {
    all: 0,
    run: 0,
    exec: 0,
    batch: 0,
    listTables: 0,
    introspectTable: 0,
    introspectAll: 0,
  });

  // invalidate(undefined) clears the includeSystem list cache and all schema entries.
  service.invalidate();
  spy.reset();
  const refreshed = await service.listAllSchemas({ includeSystem: true });
  assert.deepEqual(
    refreshed.map((t) => t.name),
    ['_cms_roles', '_cms_users', 'alpha', 'beta'],
  );
  assert.equal(spy.counts.listTables, 1);
  assert.equal(spy.counts.introspectAll, 1);

  // createTable clears the includeSystem list cache.
  await service.createTable({
    name: 'gamma',
    columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
  }, ctx);
  spy.reset();
  const afterCreate = await service.listAllSchemas({ includeSystem: true });
  assert.deepEqual(
    afterCreate.map((t) => t.name),
    ['_cms_roles', '_cms_users', 'alpha', 'beta', 'gamma'],
  );
  assert.equal(spy.counts.listTables, 1);
  assert.equal(spy.counts.introspectAll, 0); // gamma schema cached by createTable

  // service.ensureSchema adding a table clears the includeSystem list cache too.
  await service.ensureSchema([
    { name: 'delta', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }] },
  ]);
  spy.reset();
  const afterEnsure = await service.listAllSchemas({ includeSystem: true });
  assert.deepEqual(
    afterEnsure.map((t) => t.name),
    ['_cms_roles', '_cms_users', 'alpha', 'beta', 'delta', 'gamma'],
  );
  assert.equal(spy.counts.listTables, 1);
  assert.equal(spy.counts.introspectAll, 1); // only delta missing
});

test('SchemaService.invalidate() clears all cached schemas and the table list', async () => {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  await ensureSchema(spy.sql, makeSpecs(3));
  const list = await service.listAllSchemas();
  assert.equal(list.length, 3);

  service.invalidate();
  spy.reset();
  const again = await service.listAllSchemas();
  assert.equal(again.length, 3);
  assert.equal(spy.counts.listTables, 1);
  assert.equal(spy.counts.introspectAll, 1);
});

test('getTable rejects sqlite_* with 404 before introspection; _cms_* is canonical and cache is case-insensitive', async () => {
  const spy = spyDriver(makeDb());
  await ensureSchema(spy.sql, [
    {
      name: '_cms_users',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'username', type: 'TEXT' },
      ],
    },
    {
      name: 'posts',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'title', type: 'TEXT' },
      ],
    },
  ]);
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  spy.reset();
  await expectHttpError(service.getTable('sqlite_master'), 404, 'NOT_FOUND');
  await expectHttpError(service.getTable('SQLITE_SEQUENCE'), 404, 'NOT_FOUND');
  assert.deepEqual(spy.counts, {
    all: 0,
    run: 0,
    exec: 0,
    batch: 0,
    listTables: 0,
    introspectTable: 0,
    introspectAll: 0,
  });

  spy.reset();
  const users = await service.getTable('_CMS_USERS');
  assert.equal(users.name, '_cms_users');
  assert.equal(spy.counts.introspectTable, 1);

  // Case-insensitive schema cache sharing: POSTS and posts share one entry.
  spy.reset();
  const upper = await service.getTable('POSTS');
  assert.equal(upper.name, 'posts');
  assert.equal(spy.counts.introspectTable, 1);
  const lower = await service.getTable('posts');
  assert.equal(lower, upper);
  assert.equal(spy.counts.introspectTable, 1);

  service.invalidate('POSTS');
  spy.reset();
  await service.getTable('posts');
  assert.equal(spy.counts.introspectTable, 1);
});

test('partial indexes never satisfy full index specs; expression indexes are omitted', async () => {
  const sql = makeDb();
  await sql.exec(
    'CREATE TABLE posts (id INTEGER PRIMARY KEY, email TEXT, deleted INTEGER NOT NULL DEFAULT 0)',
  );
  await sql.exec('CREATE UNIQUE INDEX posts_email_partial ON posts(email) WHERE deleted = 0');
  await sql.exec('CREATE INDEX posts_lower_email ON posts(lower(email))');

  const before = await sql.introspectTable('posts');
  assert.ok(before);
  assert.equal(before.indexes.some((i) => i.name === 'posts_lower_email'), false);
  const partial = before.indexes.find((i) => i.name === 'posts_email_partial');
  assert.ok(partial);
  assert.equal(partial.partial, true);
  assert.equal(partial.unique, true);

  // Partial unique index does not satisfy a full unique spec -> full index created.
  await ensureSchema(sql, [
    {
      name: 'posts',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'email', type: 'TEXT' },
        { name: 'deleted', type: 'INTEGER', notNull: true, default: 0 },
      ],
      indexes: [{ columns: ['email'], unique: true }],
    },
  ]);
  const after = await sql.introspectTable('posts');
  assert.ok(after);
  const full = after.indexes.find((i) => i.name === 'posts_email_idx');
  assert.ok(full);
  assert.equal(full.unique, true);
  assert.equal(full.partial, undefined);
  const stillPartial = after.indexes.find((i) => i.name === 'posts_email_partial');
  assert.ok(stillPartial);
  assert.equal(stillPartial.partial, true);

  // createIndex also ignores partial indexes for equivalence.
  await sql.exec('CREATE TABLE docs (id INTEGER PRIMARY KEY, slug TEXT)');
  await sql.exec('CREATE UNIQUE INDEX docs_slug_partial ON docs(slug) WHERE id > 0');
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql, versions });
  const withFull = await service.createIndex('docs', {
    name: 'docs_slug_full',
    columns: ['slug'],
    unique: true,
  }, ctx);
  assert.ok(withFull.indexes.some((i) => i.name === 'docs_slug_full' && i.unique));
  assert.ok(withFull.indexes.some((i) => i.name === 'docs_slug_partial' && i.partial));

  // Expression index is omitted from introspection and still collides globally by name.
  await expectHttpError(
    ensureSchema(sql, [
      {
        name: 'posts',
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true },
          { name: 'email', type: 'TEXT' },
          { name: 'deleted', type: 'INTEGER', notNull: true, default: 0 },
        ],
        indexes: [{ name: 'posts_lower_email', columns: ['email'] }],
      },
    ]),
    409,
    'CONFLICT',
  );
});

test('global index name collisions return 409 in createIndex/createTable/ensureSchema', async () => {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  await service.createTable({
    name: 'alpha',
    columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
    indexes: [{ name: 'shared_idx', columns: ['id'] }],
  }, ctx);
  await service.createTable({
    name: 'beta',
    columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
  }, ctx);

  spy.reset();
  await expectHttpError(
    service.createIndex('beta', { name: 'shared_idx', columns: ['id'] }, ctx),
    409,
    'CONFLICT',
  );
  assert.equal(spy.counts.exec, 0);
  await expectHttpError(
    service.createIndex('beta', { name: 'SHARED_IDX', columns: ['id'] }, ctx),
    409,
    'CONFLICT',
  );
  assert.equal(spy.counts.exec, 0);
  const beta = await spy.sql.introspectTable('beta');
  assert.equal(beta!.indexes.some((i) => i.name.toLowerCase() === 'shared_idx'), false);

  // createTable checks ALL index names before CREATE TABLE.
  spy.reset();
  await expectHttpError(
    service.createTable({
      name: 'gamma',
      columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
      indexes: [
        { name: 'gamma_new_idx', columns: ['id'] },
        { name: 'shared_idx', columns: ['id'] },
      ],
    }, ctx),
    409,
    'CONFLICT',
  );
  assert.equal(spy.counts.exec, 0);
  assert.equal(await spy.sql.introspectTable('gamma'), null);

  // service.ensureSchema collision: no DDL executed, new table not created.
  spy.reset();
  await expectHttpError(
    service.ensureSchema([
      {
        name: 'delta',
        columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
        indexes: [{ name: 'shared_idx', columns: ['id'] }],
      },
    ]),
    409,
    'CONFLICT',
  );
  assert.equal(spy.counts.exec, 0);
  assert.equal(await spy.sql.introspectTable('delta'), null);

  // standalone ensureSchema collision (case-insensitive).
  spy.reset();
  await expectHttpError(
    ensureSchema(spy.sql, [
      {
        name: 'epsilon',
        columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
        indexes: [{ name: 'SHARED_IDX', columns: ['id'] }],
      },
    ]),
    409,
    'CONFLICT',
  );
  assert.equal(spy.counts.exec, 0);
  assert.equal(await spy.sql.introspectTable('epsilon'), null);
});

test('createTable mid-flight failure drops the new table, bumps version and clears caches', async () => {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  await service.createTable({
    name: 'taken',
    columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
  }, ctx);
  assert.deepEqual((await service.listAllSchemas()).map((t) => t.name), ['taken']);
  assert.equal(versions.get('tnew'), 1);

  // The index name collides with an existing table name -> SQLite rejects CREATE INDEX.
  await expectHttpError(
    service.createTable({
      name: 'tnew',
      columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }],
      indexes: [{ name: 'taken', columns: ['id'] }],
    }, ctx),
    400,
    'VALIDATION',
  );

  assert.equal(await spy.sql.introspectTable('tnew'), null);
  assert.equal(versions.get('tnew'), 2);
  await expectHttpError(service.getTable('tnew'), 404, 'NOT_FOUND');
  assert.deepEqual((await service.listAllSchemas()).map((t) => t.name), ['taken']);
  assert.deepEqual(await service.listTables(), ['taken']);
});

test('ensureSchema rejects duplicate table names case-insensitively before any driver call', async () => {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  const duplicateSpecs: TableSpec[] = [
    { name: 'dup', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }] },
    { name: 'DUP', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }] },
  ];
  const err = await expectHttpError(ensureSchema(spy.sql, duplicateSpecs), 400, 'VALIDATION');
  assert.match(err.message, /duplicate table spec/i);
  assert.deepEqual(spy.counts, {
    all: 0,
    run: 0,
    exec: 0,
    batch: 0,
    listTables: 0,
    introspectTable: 0,
    introspectAll: 0,
  });

  await expectHttpError(service.ensureSchema(duplicateSpecs), 400, 'VALIDATION');
  assert.deepEqual(spy.counts, {
    all: 0,
    run: 0,
    exec: 0,
    batch: 0,
    listTables: 0,
    introspectTable: 0,
    introspectAll: 0,
  });
});

test('ensureSchema SQL failures map to VALIDATION and service failure invalidates caches/versions', async () => {
  const base = makeDb();
  let fail = false;
  const failing: SqlDriver = {
    dialect: base.dialect,
    all: <T>(statement: string, params?: unknown[]) => base.all<T>(statement, params),
    run: (statement: string, params?: unknown[]) => base.run(statement, params),
    exec: async (statement: string) => {
      if (fail) throw new Error('driver boom');
      return base.exec(statement);
    },
    batch: (statements) => base.batch(statements),
    listTables: () => base.listTables(),
    introspectTable: (name: string) => base.introspectTable(name),
    introspectAll: (names?: string[]) => base.introspectAll(names),
  };
  const spy = spyDriver(failing);
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  await service.ensureSchema([
    { name: 'alpha', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }] },
  ]);
  assert.equal(versions.get('alpha'), 2);
  await service.getTable('alpha');
  await service.listAllSchemas();

  fail = true;
  // Standalone ensureSchema maps driver errors to HttpError VALIDATION.
  await expectHttpError(
    ensureSchema(spy.sql, [
      { name: 'gamma', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }] },
    ]),
    400,
    'VALIDATION',
  );
  assert.equal(await base.introspectTable('gamma'), null);

  const err = await expectHttpError(
    service.ensureSchema([
      {
        name: 'alpha',
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true },
          { name: 'extra', type: 'TEXT' },
        ],
      },
      { name: 'beta', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }] },
    ]),
    400,
    'VALIDATION',
  );
  assert.match(err.message, /driver boom/);
  assert.equal(versions.get('alpha'), 3);
  assert.equal(versions.get('beta'), 2);

  fail = false;
  spy.reset();
  await service.getTable('alpha');
  assert.equal(spy.counts.introspectTable, 1);
  await service.listAllSchemas();
  assert.equal(spy.counts.listTables, 1);
});

// ---------------------------------------------------------------------------
// dropIndex
// ---------------------------------------------------------------------------

test('dropIndex drops an index, bumps version, invalidates schema cache, returns fresh schema', async () => {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  await service.createTable({
    name: 'articles',
    columns: [
      { name: 'id', type: 'INTEGER', primaryKey: true },
      { name: 'slug', type: 'TEXT', unique: true },
      { name: 'title', type: 'TEXT' },
    ],
  }, ctx);
  await service.createIndex('articles', { name: 'articles_title_idx', columns: ['title'] }, ctx);

  // Warm schema cache and verify repeated getTable does no introspection.
  await service.getTable('articles');
  spy.reset();
  await service.getTable('articles');
  assert.equal(spy.counts.introspectTable, 0);

  const before = versions.get('articles');
  spy.reset();
  const after = await service.dropIndex('articles', 'articles_title_idx', ctx);
  assert.equal(versions.get('articles'), before + 1);
  assert.equal(
    after.indexes.some((idx) => idx.name.toLowerCase() === 'articles_title_idx'),
    false,
  );

  // Two introspects: pre-drop lookup + fresh post-drop getTable; one DROP exec.
  assert.equal(spy.counts.introspectTable, 2);
  assert.equal(spy.counts.exec, 1);
  // Fresh schema is cached again.
  spy.reset();
  const cached = await service.getTable('articles');
  assert.equal(spy.counts.introspectTable, 0);
  assert.deepEqual(cached, after);

  // The index name is free again (it was actually dropped from SQLite).
  const recreated = await service.createIndex('articles', {
    name: 'articles_title_idx',
    columns: ['title'],
  }, ctx);
  assert.ok(recreated.indexes.some((idx) => idx.name === 'articles_title_idx'));

  // Index lookup is case-insensitive; the canonical stored name is dropped.
  const lower = await service.dropIndex('articles', 'ARTICLES_TITLE_IDX', ctx);
  assert.equal(
    lower.indexes.some((idx) => idx.name.toLowerCase() === 'articles_title_idx'),
    false,
  );
});

test('dropIndex guards: system tables, internal/invalid identifiers, missing table or index', async () => {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  await service.createTable({
    name: 'articles',
    columns: [
      { name: 'id', type: 'INTEGER', primaryKey: true },
      { name: 'slug', type: 'TEXT', unique: true },
      { name: 'title', type: 'TEXT' },
    ],
  }, ctx);
  await service.createTable({
    name: 'other',
    columns: [
      { name: 'id', type: 'INTEGER', primaryKey: true },
      { name: 'label', type: 'TEXT' },
    ],
  }, ctx);
  await service.createIndex('articles', { name: 'articles_title_idx', columns: ['title'] }, ctx);
  await service.createIndex('other', { name: 'other_label_idx', columns: ['label'] }, ctx);

  const schema = await service.getTable('articles');
  const autoindex = schema.indexes.find((idx) => idx.name.toLowerCase().startsWith('sqlite_'));
  assert.ok(autoindex, 'unique column should create a sqlite_autoindex');
  const version = versions.get('articles');
  spy.reset();

  // System table -> 400 before touching the driver.
  await expectHttpError(service.dropIndex('_cms_users', 'x', ctx), 400, 'VALIDATION');
  await expectHttpError(service.dropIndex('sqlite_master', 'x', ctx), 400, 'VALIDATION');
  // Internal SQLite index names -> 400.
  await expectHttpError(service.dropIndex('articles', autoindex.name, ctx), 400, 'VALIDATION');
  await expectHttpError(service.dropIndex('articles', 'sqlite_autoindex_articles_1', ctx), 400, 'VALIDATION');
  await expectHttpError(service.dropIndex('articles', 'sqlite_custom', ctx), 400, 'VALIDATION');
  // Invalid identifiers / reserved keywords -> 400.
  await expectHttpError(service.dropIndex('bad-name', 'articles_title_idx', ctx), 400, 'VALIDATION');
  await expectHttpError(service.dropIndex('articles', 'bad-name', ctx), 400, 'VALIDATION');
  await expectHttpError(service.dropIndex('articles', 'select', ctx), 400, 'VALIDATION');
  assert.equal(spy.counts.introspectTable, 0);
  assert.equal(spy.counts.exec, 0);

  // Missing table / missing index / index belonging to another table -> 404.
  await expectHttpError(service.dropIndex('missing', 'articles_title_idx', ctx), 404, 'NOT_FOUND');
  await expectHttpError(service.dropIndex('articles', 'nope_idx', ctx), 404, 'NOT_FOUND');
  await expectHttpError(service.dropIndex('articles', 'other_label_idx', ctx), 404, 'NOT_FOUND');
  assert.equal(spy.counts.exec, 0);
  assert.equal(versions.get('articles'), version);

  // Existing index is still intact after all rejected attempts.
  assert.ok((await service.getTable('articles')).indexes.some((i) => i.name === 'articles_title_idx'));
});

test('dropIndex maps SQLite DROP errors to VALIDATION 400 and keeps version/index', async () => {
  const base = makeDb();
  let failDrop = false;
  const failing: SqlDriver = {
    dialect: base.dialect,
    all: <T>(statement: string, params?: unknown[]) => base.all<T>(statement, params),
    run: (statement: string, params?: unknown[]) => base.run(statement, params),
    exec: async (statement: string) => {
      if (failDrop && /^\s*DROP INDEX/i.test(statement)) {
        throw new Error('driver drop boom');
      }
      return base.exec(statement);
    },
    batch: (statements) => base.batch(statements),
    listTables: () => base.listTables(),
    introspectTable: (name: string) => base.introspectTable(name),
    introspectAll: (names?: string[]) => base.introspectAll(names),
  };
  const spy = spyDriver(failing);
  const versions = createVersionRegistry();
  const service = createSchemaService({ sql: spy.sql, versions });

  await service.createTable({
    name: 'articles',
    columns: [
      { name: 'id', type: 'INTEGER', primaryKey: true },
      { name: 'title', type: 'TEXT' },
    ],
  }, ctx);
  await service.createIndex('articles', { name: 'articles_title_idx', columns: ['title'] }, ctx);
  const version = versions.get('articles');

  failDrop = true;
  const err = await expectHttpError(
    service.dropIndex('articles', 'articles_title_idx', ctx),
    400,
    'VALIDATION',
  );
  assert.match(err.message, /driver drop boom/i);
  assert.equal(versions.get('articles'), version);
  const raw = await base.introspectTable('articles');
  assert.ok(raw?.indexes.some((idx) => idx.name === 'articles_title_idx'));
});

test('SchemaService hides Cloudflare internal _cf_* tables from lists and introspection', async () => {
  const sql = makeDb();
  await ensureSchema(sql, [
    { name: 'posts', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }] },
  ]);
  await sql.exec('CREATE TABLE "_cf_KV" (key TEXT, value BLOB)');
  const service = createSchemaService({ sql, versions: createVersionRegistry() });
  const tables = await service.listTables();
  assert.ok(tables.includes('posts'));
  assert.equal(tables.some((name) => name.toLowerCase().startsWith('_cf_')), false);
  const all = await service.listAllSchemas({ includeSystem: true });
  assert.equal(all.some((schema) => schema.name.toLowerCase().startsWith('_cf_')), false);
});
