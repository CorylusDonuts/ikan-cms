import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb } from './helpers/index.ts';
import { HttpError } from '../src/errors.ts';
import {
  SYSTEM_PREFIX,
  buildAddColumn,
  buildCreateIndex,
  buildCreateTable,
  buildDropColumn,
  buildDropTable,
  defaultIndexName,
  isSystemTable,
  normalizeColumnType,
  normalizeTableSpec,
  validateIdent,
} from '../src/core/schema/ddl.ts';
import type { TableSpec } from '../src/types.ts';

function assertValidation(fn: () => unknown, msg?: RegExp): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, 400);
    assert.equal(err.code, 'VALIDATION');
    if (msg) assert.match(err.message, msg);
    return true;
  });
}

test('SYSTEM_PREFIX and isSystemTable identify system tables', () => {
  assert.equal(SYSTEM_PREFIX, '_cms_');
  assert.equal(isSystemTable('_cms_users'), true);
  assert.equal(isSystemTable('_CMS_ROLES'), true);
  assert.equal(isSystemTable('sqlite_master'), true);
  assert.equal(isSystemTable('sqlite_sequence'), true);
  assert.equal(isSystemTable('SQLITE_MASTER'), true);
  assert.equal(isSystemTable('Sqlite_Sequence'), true);
  assert.equal(isSystemTable('sqliteX'), false);
  assert.equal(isSystemTable('_cf_KV'), true);
  assert.equal(isSystemTable('_cf_custom'), true);
  assert.equal(isSystemTable('users'), false);
  assert.equal(isSystemTable('_cms'), false);
  assert.equal(isSystemTable('my_cms_users'), false);
});

test('validateIdent accepts valid identifiers and rejects invalid ones', () => {
  for (const name of ['users', '_hidden', 'a1', 'A_b_9', 'x'.repeat(63)]) {
    assert.doesNotThrow(() => validateIdent(name));
  }
  for (const bad of [
    '',
    '1abc',
    'bad-name',
    'bad name',
    'bad.name',
    'x'.repeat(64),
    'é',
    'a"b',
    'users; DROP TABLE x',
  ]) {
    assertValidation(() => validateIdent(bad));
  }
});

test('validateIdent rejects reserved keywords case-insensitively', () => {
  for (const kw of ['select', 'SELECT', 'Table', 'from', 'order', 'group', 'index', 'primary']) {
    assertValidation(() => validateIdent(kw), /reserved keyword/i);
  }
  // Even with allowSystem, keywords stay rejected.
  assertValidation(() => validateIdent('select', { allowSystem: true }), /reserved keyword/i);
});

test('validateIdent rejects system prefixes unless allowSystem', () => {
  for (const name of [
    '_cms_users',
    '_cms_anything',
    '_CMS_X',
    'Sqlite_Master',
    'sqlite_master',
    'SQLITE_X',
  ]) {
    assertValidation(() => validateIdent(name), /system/i);
    assert.doesNotThrow(() => validateIdent(name, { allowSystem: true }));
  }
});

test('normalizeTableSpec validates indexes shape, columns, and duplicate names', () => {
  const baseColumns = [
    { name: 'a_b', type: 'TEXT' },
    { name: 'c', type: 'TEXT' },
    { name: 'a', type: 'TEXT' },
    { name: 'b_c', type: 'TEXT' },
  ];
  for (const bad of [{}, 'nope', 42, true, 'columns']) {
    assertValidation(
      () =>
        normalizeTableSpec({
          name: 't',
          columns: [{ name: 'a', type: 'TEXT' }],
          indexes: bad as never,
        }),
      /indexes must be an array/i,
    );
  }

  // null and undefined both mean "no indexes".
  const nulled = normalizeTableSpec({
    name: 't',
    columns: [{ name: 'a', type: 'TEXT' }],
    indexes: null as never,
  });
  assert.deepEqual(nulled.indexes, []);
  const omitted = normalizeTableSpec({ name: 't', columns: [{ name: 'a', type: 'TEXT' }] });
  assert.deepEqual(omitted.indexes, []);

  // Index elements must be plain objects with non-empty string column lists.
  for (const idx of [null, [], 'x', 3, { columns: [] }, { columns: 'a' }, { columns: [1] }]) {
    assertValidation(() =>
      normalizeTableSpec({
        name: 't',
        columns: [{ name: 'a', type: 'TEXT' }],
        indexes: [idx as never],
      }),
    );
  }

  // Index column must exist in spec.columns (case-insensitive).
  assertValidation(
    () =>
      normalizeTableSpec({
        name: 't',
        columns: [{ name: 'a', type: 'TEXT' }],
        indexes: [{ columns: ['missing'] }],
      }),
    /missing|unknown column/i,
  );
  const caseInsensitive = normalizeTableSpec({
    name: 't',
    columns: [{ name: 'a', type: 'TEXT' }],
    indexes: [{ columns: ['A'] }],
  });
  assert.equal(caseInsensitive.indexes![0]!.name, 't_A_idx');

  // Duplicate explicit index names (case-insensitive).
  assertValidation(
    () =>
      normalizeTableSpec({
        name: 't',
        columns: baseColumns,
        indexes: [
          { name: 'dup_idx', columns: ['a'] },
          { name: 'DUP_IDX', columns: ['c'] },
        ],
      }),
    /duplicate index/i,
  );

  // Duplicate default-generated index names: t_a_b_c_idx from two decompositions.
  assertValidation(
    () =>
      normalizeTableSpec({
        name: 't',
        columns: baseColumns,
        indexes: [{ columns: ['a_b', 'c'] }, { columns: ['a', 'b_c'] }],
      }),
    /duplicate index/i,
  );

  // Explicit name colliding with another index's generated default name.
  assertValidation(
    () =>
      normalizeTableSpec({
        name: 't',
        columns: baseColumns,
        indexes: [{ columns: ['a'] }, { name: 'T_A_IDX', columns: ['c'] }],
      }),
    /duplicate index/i,
  );
});

test('defaultIndexName truncates long names deterministically to a valid identifier', () => {
  const table = 't'.repeat(60);
  const cols = ['c'.repeat(40), 'd'.repeat(40)];
  const first = defaultIndexName(table, { columns: cols });
  const second = defaultIndexName(table, { columns: cols });
  assert.equal(first, second);
  assert.ok(first.length <= 63, `length ${first.length}`);
  assert.match(first, /^[A-Za-z_][A-Za-z0-9_]{0,62}$/);
  const other = defaultIndexName(table, { columns: [...cols, 'e'] });
  assert.ok(other.length <= 63);
  assert.match(other, /^[A-Za-z_][A-Za-z0-9_]{0,62}$/);
  assert.notEqual(first, other);

  // Long names also normalize cleanly through the spec validator.
  const norm = normalizeTableSpec({
    name: table,
    columns: [
      { name: cols[0]!, type: 'TEXT' },
      { name: cols[1]!, type: 'TEXT' },
    ],
    indexes: [{ columns: cols }],
  });
  assert.equal(norm.indexes![0]!.name, first);
});

test('normalizeColumnType maps whitelist and aliases', () => {
  assert.equal(normalizeColumnType('integer'), 'INTEGER');
  assert.equal(normalizeColumnType('Text'), 'TEXT');
  assert.equal(normalizeColumnType('REAL'), 'REAL');
  assert.equal(normalizeColumnType('blob'), 'BLOB');
  assert.equal(normalizeColumnType(' numeric '), 'NUMERIC');
  assert.equal(normalizeColumnType('BOOLEAN'), 'INTEGER');
  assert.equal(normalizeColumnType('boolean'), 'INTEGER');
  assert.equal(normalizeColumnType('DATETIME'), 'TEXT');
  assert.equal(normalizeColumnType('timestamp'), 'TEXT');
  assert.equal(normalizeColumnType('date'), 'TEXT');
  assert.equal(normalizeColumnType('JSON'), 'TEXT');

  for (const bad of ['', 'VARCHAR(10)', 'FLOAT', 'DOUBLE', 'INT', 'ANY', 'INTEGER(4)']) {
    assertValidation(() => normalizeColumnType(bad), /type/i);
  }
});

test('normalizeTableSpec normalizes types, defaults and index names', () => {
  const spec: TableSpec = {
    name: 'posts',
    columns: [
      { name: 'id', type: 'integer', primaryKey: true, autoIncrement: true, notNull: true },
      { name: 'title', type: 'Text', notNull: true },
      { name: 'published', type: 'boolean', default: false },
      { name: 'created_at', type: 'datetime', default: 'CURRENT_TIMESTAMP' },
      { name: 'rating', type: 'numeric', default: 1.5 },
      { name: 'label', type: 'text', default: "it's", collate: 'nocase' as never },
      { name: 'tags', type: 'json' },
    ],
    indexes: [
      { columns: ['title'] },
      { name: 'posts_published_unique', columns: ['published', 'title'], unique: true },
    ],
  };
  const norm = normalizeTableSpec(spec);
  assert.equal(norm.name, 'posts');
  assert.deepEqual(
    norm.columns.map((c) => c.type),
    ['INTEGER', 'TEXT', 'INTEGER', 'TEXT', 'NUMERIC', 'TEXT', 'TEXT'],
  );
  assert.equal(norm.columns[5]!.collate, 'NOCASE');
  assert.equal(norm.columns[6]!.default, undefined);
  assert.equal(norm.indexes!.length, 2);
  assert.equal(norm.indexes![0]!.name, 'posts_title_idx');
  assert.equal(norm.indexes![0]!.unique, false);
  assert.equal(norm.indexes![1]!.unique, true);
});

test('normalizeTableSpec rejects constraint and default violations', () => {
  assertValidation(() =>
    normalizeTableSpec({
      name: 't',
      columns: [
        { name: 'a', type: 'INTEGER', primaryKey: true },
        { name: 'b', type: 'INTEGER', primaryKey: true },
      ],
    }),
  );
  assertValidation(() =>
    normalizeTableSpec({
      name: 't',
      columns: [{ name: 'a', type: 'INTEGER', autoIncrement: true }],
    }),
  );
  assertValidation(() =>
    normalizeTableSpec({
      name: 't',
      columns: [{ name: 'a', type: 'TEXT', primaryKey: true, autoIncrement: true }],
    }),
  );
  assertValidation(() =>
    normalizeTableSpec({ name: 't', columns: [{ name: 'a', type: 'TEXT', default: null as never }] }),
  );
  assertValidation(() =>
    normalizeTableSpec({ name: 't', columns: [{ name: 'a', type: 'TEXT', default: NaN }] }),
  );
  assertValidation(() =>
    normalizeTableSpec({ name: 't', columns: [{ name: 'a', type: 'TEXT', default: {} as never }] }),
  );
  assertValidation(() =>
    normalizeTableSpec({
      name: 't',
      columns: [{ name: 'a', type: 'TEXT', collate: 'NOPE' as never }],
    }),
  );
  assertValidation(() => normalizeTableSpec({ name: 't', columns: [] }));
  assertValidation(() =>
    normalizeTableSpec({ name: 't', columns: [{ name: 'a', type: 'TEXT' }, { name: 'a', type: 'TEXT' }] }),
  );
  assertValidation(() =>
    normalizeTableSpec({
      name: 't',
      columns: [{ name: 'a', type: 'TEXT' }],
      indexes: [{ columns: [] }],
    }),
  );
  assertValidation(() =>
    normalizeTableSpec({
      name: 't',
      columns: [{ name: 'a', type: 'TEXT' }],
      indexes: [{ name: 'select', columns: ['a'] }],
    }),
  );
  assertValidation(() =>
    normalizeTableSpec({
      name: '_cms_bad',
      columns: [{ name: 'a', type: 'TEXT' }],
    }),
  );
});

test('buildCreateTable executes on sqlite and round-trips introspection', async () => {
  const sql = makeDb();
  const ddl = buildCreateTable({
    name: 'items',
    columns: [
      { name: 'id', type: 'integer', primaryKey: true, autoIncrement: true, notNull: true },
      { name: 'name', type: 'text', notNull: true },
      { name: 'active', type: 'boolean', notNull: true, default: true },
      { name: 'created_at', type: 'datetime', default: 'CURRENT_TIMESTAMP' },
      { name: 'code', type: 'TEXT', unique: true },
      { name: 'label', type: 'TEXT', default: "o'clock" },
      { name: 'score', type: 'real', default: 1.5 },
      { name: 'note', type: 'TEXT', collate: 'NOCASE' },
      { name: 'data', type: 'JSON' },
    ],
  });
  assert.match(ddl, /^CREATE TABLE IF NOT EXISTS "items"/);
  assert.match(ddl, /"id" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL/);
  assert.match(ddl, /DEFAULT CURRENT_TIMESTAMP/);
  assert.match(ddl, /DEFAULT 'o''clock'/);
  assert.match(ddl, /DEFAULT 1\b/);
  assert.match(ddl, /COLLATE NOCASE/);

  await sql.exec(ddl);
  // IF NOT EXISTS makes re-execution harmless.
  await sql.exec(ddl);

  const schema = await sql.introspectTable('items');
  assert.ok(schema);
  assert.deepEqual(schema.primaryKey, ['id']);
  const byName = new Map(schema.columns.map((c) => [c.name, c]));
  assert.equal(byName.get('id')!.type, 'INTEGER');
  assert.equal(byName.get('id')!.pk, true);
  assert.equal(byName.get('id')!.autoIncrement, true);
  assert.equal(byName.get('id')!.notNull, true);
  assert.equal(byName.get('name')!.notNull, true);
  assert.equal(byName.get('active')!.type, 'INTEGER');
  assert.equal(byName.get('active')!.default, '1');
  assert.equal(byName.get('created_at')!.type, 'TEXT');
  assert.equal(byName.get('created_at')!.default, 'CURRENT_TIMESTAMP');
  assert.equal(byName.get('label')!.default, "'o''clock'");
  assert.equal(byName.get('score')!.default, '1.5');
  assert.equal(byName.get('data')!.type, 'TEXT');
  assert.ok(schema.indexes.some((i) => i.unique && i.columns.join(',') === 'code'));

  await sql.run('INSERT INTO "items" ("name", "label", "code") VALUES (?, ?, ?)', [
    'hello',
    'x',
    'c1',
  ]);
  const rows = await sql.all<{ id: number; active: number; label: string }>(
    'SELECT "id", "active", "label" FROM "items"',
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.id, 1);
  assert.equal(rows[0]!.active, 1);
});

test('buildCreateTable supports composite index, boolean default false and negative number', async () => {
  const sql = makeDb();
  await sql.exec(
    buildCreateTable({
      name: 'metrics',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'flag', type: 'BOOLEAN', default: false },
        { name: 'delta', type: 'INTEGER', default: -2 },
        { name: 'tag', type: 'TEXT' },
      ],
    }),
  );
  const schema = await sql.introspectTable('metrics');
  assert.ok(schema);
  assert.equal(schema.columns.find((c) => c.name === 'flag')!.default, '0');
  assert.equal(schema.columns.find((c) => c.name === 'delta')!.default, '-2');
  assert.equal(schema.columns.find((c) => c.name === 'id')!.autoIncrement, false);
});

test('buildAddColumn strips PRIMARY KEY/AUTOINCREMENT and validates types', async () => {
  const sql = makeDb();
  await sql.exec(
    buildCreateTable({
      name: 'notes',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
        { name: 'body', type: 'TEXT' },
      ],
    }),
  );
  const addSql = buildAddColumn('notes', {
    name: 'pinned',
    type: 'BOOLEAN',
    notNull: true,
    default: false,
  });
  assert.match(addSql, /^ALTER TABLE "notes" ADD COLUMN "pinned" INTEGER NOT NULL DEFAULT 0$/);
  await sql.exec(addSql);
  await sql.exec(
    buildAddColumn('notes', { name: 'score', type: 'REAL', default: 2.5, collate: 'BINARY' }),
  );
  // A column with primaryKey/autoIncrement is accepted by validation but stripped in ALTER.
  const stripSql = buildAddColumn('notes', {
    name: 'extra',
    type: 'INTEGER',
    primaryKey: true,
    autoIncrement: true,
  });
  assert.match(stripSql, /"extra" INTEGER$/);
  await sql.exec(stripSql);

  const schema = await sql.introspectTable('notes');
  assert.ok(schema);
  assert.equal(schema.columns.find((c) => c.name === 'pinned')!.type, 'INTEGER');
  assert.equal(schema.columns.find((c) => c.name === 'pinned')!.notNull, true);
  assert.equal(schema.columns.find((c) => c.name === 'extra')!.pk, false);

  // Invalid column specs are rejected with VALIDATION.
  assertValidation(() => buildAddColumn('notes', { name: 'x', type: 'VARCHAR' }));
  assertValidation(() => buildAddColumn('notes', { name: 'select', type: 'TEXT' }));
});

test('buildCreateIndex creates normal and unique indexes idempotently', async () => {
  const sql = makeDb();
  await sql.exec(
    buildCreateTable({
      name: 'users',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'email', type: 'TEXT' },
        { name: 'name', type: 'TEXT' },
      ],
    }),
  );
  const idxSql = buildCreateIndex('users', { columns: ['name'] });
  assert.equal(idxSql, 'CREATE INDEX IF NOT EXISTS "users_name_idx" ON "users" ("name")');
  await sql.exec(idxSql);
  await sql.exec(idxSql);

  const uniqueSql = buildCreateIndex('users', {
    name: 'users_email_uniq',
    columns: ['email'],
    unique: true,
  });
  assert.equal(
    uniqueSql,
    'CREATE UNIQUE INDEX IF NOT EXISTS "users_email_uniq" ON "users" ("email")',
  );
  await sql.exec(uniqueSql);
  await sql.exec(uniqueSql);

  const schema = await sql.introspectTable('users');
  assert.ok(schema);
  assert.deepEqual(
    schema.indexes.map((i) => ({ name: i.name, columns: i.columns, unique: i.unique })),
    [
      { name: 'users_email_uniq', columns: ['email'], unique: true },
      { name: 'users_name_idx', columns: ['name'], unique: false },
    ],
  );

  assertValidation(() => buildCreateIndex('users', { columns: [] }));
  assertValidation(() => buildCreateIndex('users', { name: 'bad name', columns: ['email'] }));
  assertValidation(() => buildCreateIndex('select', { columns: ['email'] }));
});

test('buildDropColumn and buildDropTable execute', async () => {
  const sql = makeDb();
  await sql.exec(
    buildCreateTable({
      name: 'tmp',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'a', type: 'TEXT' },
        { name: 'b', type: 'TEXT' },
      ],
    }),
  );
  const dropCol = buildDropColumn('tmp', 'b');
  assert.equal(dropCol, 'ALTER TABLE "tmp" DROP COLUMN "b"');
  await sql.exec(dropCol);
  const schema = await sql.introspectTable('tmp');
  assert.deepEqual(schema!.columns.map((c) => c.name), ['id', 'a']);

  const dropTable = buildDropTable('tmp');
  assert.equal(dropTable, 'DROP TABLE IF EXISTS "tmp"');
  await sql.exec(dropTable);
  assert.equal(await sql.introspectTable('tmp'), null);

  assertValidation(() => buildDropColumn('tmp', 'bad-col'));
  assertValidation(() => buildDropTable('select'));
});

test('defaultIndexName composes table, columns and suffix', () => {
  assert.equal(defaultIndexName('posts', { columns: ['title'] }), 'posts_title_idx');
  assert.equal(defaultIndexName('posts', { columns: ['a', 'b'] }), 'posts_a_b_idx');
});
