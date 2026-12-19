import test from 'node:test';
import assert from 'node:assert/strict';
import { d1Driver } from '../src/drivers/cloudflare/d1.ts';
import { r2Store } from '../src/drivers/cloudflare/r2.ts';
import {
  d1Driver as indexD1Driver,
  r2Store as indexR2Store,
} from '../src/drivers/cloudflare/index.ts';
import type { Row } from '../src/types.ts';

// ---------------------------------------------------------------------------
// Structural D1 mock
// ---------------------------------------------------------------------------

type TestD1Prepared = {
  bind(...values: unknown[]): TestD1Prepared;
  all<T = Row>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes?: number; last_row_id?: number } }>;
};

type TestD1Result = {
  results?: Row[];
  success?: boolean;
  meta?: { changes?: number; last_row_id?: number };
};

type TestD1Database = {
  prepare(sql: string): TestD1Prepared;
  exec(sql: string): Promise<unknown>;
  batch(statements: TestD1Prepared[]): Promise<TestD1Result[]>;
};

type FakeResponse = {
  results?: Row[];
  meta?: { changes?: number; last_row_id?: number };
  error?: Error;
};

type D1Responder = (
  sql: string,
  params: unknown[],
) => FakeResponse | Promise<FakeResponse> | undefined;

type FakeD1State = {
  prepareSqls: string[];
  bindCalls: Array<{ sql: string; params: unknown[] }>;
  allCalls: Array<{ sql: string; params: unknown[] }>;
  runCalls: Array<{ sql: string; params: unknown[] }>;
  execSqls: string[];
  batchCalls: Array<Array<{ sql: string; params: unknown[] }>>;
};

type IndexColumnDef = { seqno: number; cid?: number; name: string | null };

type TableIndexDef = {
  name: string;
  unique?: boolean;
  origin?: string;
  partial?: boolean;
  columns: Array<string | null | IndexColumnDef>;
};

type TableColumnDef = {
  name: string;
  type?: string;
  notnull?: boolean | number;
  dflt_value?: string | number | null;
  pk?: number;
  cid?: number;
  hidden?: number;
};

type TableDef = {
  name: string;
  sql?: string;
  columns: TableColumnDef[];
  indexes?: TableIndexDef[];
};

function unquoteIdent(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) return null;
  return trimmed.slice(1, -1).replaceAll('""', '"');
}

function makeFakeD1(
  options: {
    tables?: TableDef[];
    responder?: D1Responder;
    batchError?: Error;
  } = {},
): { db: TestD1Database; state: FakeD1State } {
  const tables = new Map<string, TableDef>();
  for (const table of options.tables ?? []) tables.set(table.name, table);

  const state: FakeD1State = {
    prepareSqls: [],
    bindCalls: [],
    allCalls: [],
    runCalls: [],
    execSqls: [],
    batchCalls: [],
  };

  function defaultSql(table: TableDef): string {
    const cols = table.columns.map((c) => `"${c.name}" ${c.type ?? 'TEXT'}`);
    return `CREATE TABLE "${table.name}" (${cols.join(', ')})`;
  }

  function tableInfoRows(table: TableDef): Row[] {
    return table.columns.map((c, index) => {
      const notnull =
        c.notnull === undefined
          ? 0
          : c.notnull === true
            ? 1
            : c.notnull === false
              ? 0
              : c.notnull;
      return {
        cid: c.cid ?? index,
        name: c.name,
        type: c.type ?? 'TEXT',
        notnull,
        dflt_value: c.dflt_value === undefined ? null : c.dflt_value,
        pk: c.pk ?? 0,
        hidden: c.hidden ?? 0,
      };
    });
  }

  function indexListRows(table: TableDef): Row[] {
    return (table.indexes ?? []).map((idx, index) => ({
      seq: index,
      name: idx.name,
      unique: idx.unique ? 1 : 0,
      origin: idx.origin ?? 'c',
      partial: idx.partial ? 1 : 0,
    }));
  }

  function indexInfoRows(idx: TableIndexDef): Row[] {
    return idx.columns.map((col, index) => {
      if (typeof col === 'object' && col !== null) {
        return { seqno: col.seqno, cid: col.cid ?? index, name: col.name };
      }
      return { seqno: index, cid: index, name: col };
    });
  }

  function findIndex(name: string): TableIndexDef | null {
    for (const table of tables.values()) {
      for (const idx of table.indexes ?? []) {
        if (idx.name.toLowerCase() === name.toLowerCase()) return idx;
      }
    }
    return null;
  }

  function findTable(name: string): TableDef | undefined {
    const key = name.toLowerCase();
    for (const table of tables.values()) {
      if (table.name.toLowerCase() === key) return table;
    }
    return undefined;
  }

  function catalogResponse(sql: string, params: unknown[]): FakeResponse | undefined {
    let match = /^PRAGMA\s+table_xinfo\((.*)\)$/i.exec(sql);
    if (match) {
      const name = unquoteIdent(match[1]!);
      const table = name === null ? undefined : findTable(name);
      return { results: table ? tableInfoRows(table) : [] };
    }
    match = /^PRAGMA\s+index_list\((.*)\)$/i.exec(sql);
    if (match) {
      const name = unquoteIdent(match[1]!);
      const table = name === null ? undefined : findTable(name);
      return { results: table ? indexListRows(table) : [] };
    }
    match = /^PRAGMA\s+index_info\((.*)\)$/i.exec(sql);
    if (match) {
      const name = unquoteIdent(match[1]!);
      const idx = name === null ? null : findIndex(name);
      return { results: idx ? indexInfoRows(idx) : [] };
    }
    if (/^SELECT\s+name,\s*sql\s+FROM\s+sqlite_master\b/i.test(sql)) {
      const raw = params[0];
      const table = typeof raw === 'string' ? findTable(raw) : undefined;
      return { results: table ? [{ name: table.name, sql: table.sql ?? defaultSql(table) }] : [] };
    }
    if (/^SELECT\s+name\s+FROM\s+sqlite_master\b/i.test(sql)) {
      const results = [...tables.keys()]
        .filter((name) => !name.toLowerCase().startsWith('sqlite_'))
        .sort()
        .map((name) => ({ name }));
      return { results };
    }
    return undefined;
  }

  async function resolve(sql: string, params: unknown[]): Promise<FakeResponse> {
    if (options.responder) {
      const custom = await options.responder(sql, params);
      if (custom !== undefined) {
        if (custom.error) throw custom.error;
        return custom;
      }
    }
    const catalog = catalogResponse(sql, params);
    if (catalog) return catalog;
    return { results: [] };
  }

  const info = new WeakMap<TestD1Prepared, { sql: string; params: unknown[] }>();

  const makePrepared = (sql: string, params: unknown[]): TestD1Prepared => {
    const prepared: TestD1Prepared = {
      bind(...values: unknown[]): TestD1Prepared {
        state.bindCalls.push({ sql, params: values });
        return makePrepared(sql, values);
      },
      async all<T = Row>(): Promise<{ results: T[] }> {
        state.allCalls.push({ sql, params });
        const res = await resolve(sql, params);
        return { results: (res.results ?? []) as T[] };
      },
      async run(): Promise<{ meta: { changes?: number; last_row_id?: number } }> {
        state.runCalls.push({ sql, params });
        const res = await resolve(sql, params);
        return { meta: res.meta ?? {} };
      },
    };
    info.set(prepared, { sql, params });
    return prepared;
  };

  const db: TestD1Database = {
    prepare(sql: string): TestD1Prepared {
      state.prepareSqls.push(sql);
      return makePrepared(sql, []);
    },

    async exec(sql: string): Promise<unknown> {
      state.execSqls.push(sql);
      const res = await resolve(sql, []);
      return res.results ?? [];
    },

    async batch(statements: TestD1Prepared[]): Promise<TestD1Result[]> {
      const calls = statements.map((statement) => {
        const record = info.get(statement);
        if (!record) throw new Error('mock: unknown prepared statement');
        return { sql: record.sql, params: record.params };
      });
      state.batchCalls.push(calls);
      if (options.batchError) throw options.batchError;
      const results: TestD1Result[] = [];
      for (const call of calls) {
        const res = await resolve(call.sql, call.params);
        results.push({ results: res.results, meta: res.meta });
      }
      return results;
    },
  };

  return { db, state };
}

function baseTables(): TableDef[] {
  return [
    {
      name: 't_composite',
      sql: 'CREATE TABLE "t_composite" (id TEXT, tenant INTEGER, note TEXT, PRIMARY KEY (tenant, id))',
      columns: [
        { name: 'id', type: 'TEXT', pk: 2 },
        { name: 'tenant', type: 'INTEGER', notnull: true, pk: 1 },
        { name: 'note', type: 'TEXT' },
      ],
      indexes: [
        {
          name: 'sqlite_autoindex_t_composite_1',
          unique: true,
          origin: 'pk',
          columns: ['tenant', 'id'],
        },
      ],
    },
    {
      name: 't_auto',
      sql: `CREATE TABLE "t_auto" (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT 'x', qty NUMERIC DEFAULT 5)`,
      columns: [
        { name: 'id', type: 'INTEGER', pk: 1 },
        { name: 'name', type: 'TEXT', notnull: true, dflt_value: "'x'" },
        { name: 'qty', type: 'NUMERIC', dflt_value: 5 },
      ],
    },
    {
      name: 't_plain',
      sql: 'CREATE TABLE "t_plain" (id INTEGER PRIMARY KEY, v TEXT)',
      columns: [
        { name: 'id', type: 'INTEGER', pk: 1 },
        { name: 'v', type: 'TEXT' },
      ],
    },
    {
      name: 't_indexes',
      sql: 'CREATE TABLE "t_indexes" (id INTEGER PRIMARY KEY, email TEXT, name TEXT, score INTEGER)',
      columns: [
        { name: 'id', type: 'INTEGER', pk: 1 },
        { name: 'email', type: 'TEXT' },
        { name: 'name', type: 'TEXT' },
        { name: 'score', type: 'INTEGER' },
      ],
      indexes: [
        { name: 'idx_name', origin: 'c', unique: false, columns: ['name'] },
        {
          name: 'idx_email_name',
          origin: 'u',
          unique: true,
          columns: [
            { seqno: 1, name: 'name' },
            { seqno: 0, name: 'email' },
          ],
        },
        {
          name: 'sqlite_autoindex_t_indexes_1',
          origin: 'pk',
          unique: true,
          columns: ['id'],
        },
        {
          name: 'idx_expr',
          origin: 'c',
          unique: false,
          columns: [
            { seqno: 0, name: 'name' },
            { seqno: 1, name: null },
            { seqno: 2, name: 'score' },
          ],
        },
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// D1: dialect and basic operations
// ---------------------------------------------------------------------------

test('d1 dialect quotes identifiers with "" escaping and uses ? placeholders', () => {
  const driver = d1Driver(makeFakeD1().db);
  assert.equal(driver.dialect.quote('id'), '"id"');
  assert.equal(driver.dialect.quote('weird"name'), '"weird""name"');
  assert.equal(driver.dialect.placeholder(0), '?');
  assert.equal(driver.dialect.placeholder(5), '?');
});

test('d1 all binds parameter values and returns result rows', async () => {
  const injection = "'; DROP TABLE users; --";
  const sql = 'SELECT id, name FROM users WHERE name = ?';
  const mock = makeFakeD1({
    responder: (statement, params) => {
      if (statement === sql && params[0] === injection) {
        return { results: [{ id: 1, name: injection }] };
      }
      return undefined;
    },
  });
  const driver = d1Driver(mock.db);

  const rows = await driver.all<{ id: number; name: string }>(sql, [injection]);
  assert.deepEqual(rows, [{ id: 1, name: injection }]);
  assert.deepEqual(mock.state.prepareSqls, [sql]);
  assert.deepEqual(mock.state.bindCalls, [{ sql, params: [injection] }]);
  assert.deepEqual(mock.state.allCalls, [{ sql, params: [injection] }]);
  assert.equal(mock.state.runCalls.length, 0);
  assert.equal(mock.state.batchCalls.length, 0);

  const noParamsSql = 'SELECT count(*) AS n FROM users';
  const mock2 = makeFakeD1({ responder: () => ({ results: [{ n: 4 }] }) });
  const driver2 = d1Driver(mock2.db);
  assert.deepEqual(await driver2.all(noParamsSql), [{ n: 4 }]);
  assert.deepEqual(mock2.state.bindCalls[0]!.params, []);
});

test('d1 all propagates rejections', async () => {
  const error = new Error('all failed');
  const mock = makeFakeD1({
    responder: () => {
      throw error;
    },
  });
  await assert.rejects(
    () => d1Driver(mock.db).all('SELECT 1'),
    (err: unknown) => err === error,
  );
  assert.equal(mock.state.allCalls.length, 1);
});

test('d1 run maps meta.changes and meta.last_row_id with defaults', async () => {
  const mock = makeFakeD1({
    responder: (sql) => {
      if (sql === 'UPDATE t SET a = ? WHERE id = ?') {
        return { meta: { changes: 3, last_row_id: 42 } };
      }
      if (sql === 'DELETE FROM t') return { meta: {} };
      if (sql === 'INSERT INTO t (a) VALUES (?)') {
        return { meta: { changes: 0, last_row_id: 0 } };
      }
      if (sql === 'RUN BOOM') return { error: new Error('run failed') };
      return undefined;
    },
  });
  const driver = d1Driver(mock.db);

  assert.deepEqual(await driver.run('UPDATE t SET a = ? WHERE id = ?', ['x', 1]), {
    changes: 3,
    lastRowId: 42,
  });
  assert.deepEqual(await driver.run('DELETE FROM t'), { changes: 0, lastRowId: null });
  assert.deepEqual(await driver.run('INSERT INTO t (a) VALUES (?)', ['y']), {
    changes: 0,
    lastRowId: 0,
  });
  await assert.rejects(
    () => driver.run('RUN BOOM'),
    (err: unknown) => err instanceof Error && err.message === 'run failed',
  );

  assert.equal(mock.state.runCalls.length, 4);
  assert.equal(mock.state.allCalls.length, 0);
  assert.equal(mock.state.batchCalls.length, 0);
  assert.equal(mock.state.runCalls[0]!.sql, 'UPDATE t SET a = ? WHERE id = ?');
  assert.deepEqual(mock.state.bindCalls[0]!.params, ['x', 1]);
});

test('d1 exec delegates to db.exec and propagates failures', async () => {
  const mock = makeFakeD1({
    responder: (sql) =>
      sql === 'BAD EXEC' ? { error: new Error('exec failed') } : { results: [] },
  });
  const driver = d1Driver(mock.db);
  const ddl = 'CREATE TABLE a (id INTEGER); CREATE TABLE b (id INTEGER);';
  await driver.exec(ddl);
  assert.deepEqual(mock.state.execSqls, [ddl]);
  assert.equal(mock.state.allCalls.length, 0);
  assert.equal(mock.state.runCalls.length, 0);
  assert.equal(mock.state.batchCalls.length, 0);

  await assert.rejects(
    () => driver.exec('BAD EXEC'),
    (err: unknown) => err instanceof Error && err.message === 'exec failed',
  );
});

test('d1 batch binds every statement, calls db.batch once, and maps results', async () => {
  const mock = makeFakeD1({
    responder: (sql) => {
      if (sql === 'SELECT 1') {
        return { results: [{ v: 1 }], meta: { changes: 0, last_row_id: 7 } };
      }
      if (sql === 'UPDATE t SET a = ?') return { meta: { changes: 2, last_row_id: 9 } };
      if (sql === 'NOOP') return {};
      return undefined;
    },
  });
  const driver = d1Driver(mock.db);

  const results = await driver.batch([
    { sql: 'SELECT 1', params: ['x'] },
    { sql: 'UPDATE t SET a = ?', params: ['v'] },
    { sql: 'NOOP' },
  ]);

  assert.deepEqual(results, [
    { rows: [{ v: 1 }], changes: 0, lastRowId: 7 },
    { rows: [], changes: 2, lastRowId: 9 },
    { rows: [], changes: 0, lastRowId: null },
  ]);
  assert.equal(mock.state.batchCalls.length, 1);
  assert.deepEqual(mock.state.batchCalls[0], [
    { sql: 'SELECT 1', params: ['x'] },
    { sql: 'UPDATE t SET a = ?', params: ['v'] },
    { sql: 'NOOP', params: [] },
  ]);
  assert.equal(mock.state.allCalls.length, 0);
  assert.equal(mock.state.runCalls.length, 0);
  assert.equal(mock.state.prepareSqls.length, 3);
  assert.deepEqual(
    mock.state.bindCalls.map((call) => call.params),
    [['x'], ['v'], []],
  );
});

test('d1 batch with no statements still invokes db.batch once', async () => {
  const mock = makeFakeD1();
  const driver = d1Driver(mock.db);
  assert.deepEqual(await driver.batch([]), []);
  assert.equal(mock.state.batchCalls.length, 1);
  assert.deepEqual(mock.state.batchCalls[0], []);
});

test('d1 batch propagates db.batch rejections and per-statement failures', async () => {
  const batchError = new Error('batch failed');
  const mock1 = makeFakeD1({ batchError });
  await assert.rejects(
    () => d1Driver(mock1.db).batch([{ sql: 'SELECT 1' }]),
    (err: unknown) => err === batchError,
  );
  assert.equal(mock1.state.batchCalls.length, 1);

  const statementError = new Error('statement failed');
  const mock2 = makeFakeD1({
    responder: (sql) => {
      if (sql === 'BAD') return { error: statementError };
      return { results: [{ ok: 1 }] };
    },
  });
  await assert.rejects(
    () => d1Driver(mock2.db).batch([{ sql: 'GOOD' }, { sql: 'BAD' }]),
    (err: unknown) => err === statementError,
  );
  assert.equal(mock2.state.batchCalls.length, 1);
});

test('d1 listTables queries sqlite_master and excludes only sqlite_ prefixed tables', async () => {
  const mock = makeFakeD1({
    tables: [
      { name: 'beta', columns: [{ name: 'id', type: 'INTEGER' }] },
      { name: 'alpha', columns: [{ name: 'id', type: 'INTEGER' }] },
      { name: 'sqliteX', columns: [{ name: 'id', type: 'INTEGER' }] },
      { name: 'sqlite_sequence', columns: [{ name: 'name', type: 'TEXT' }] },
    ],
  });
  const driver = d1Driver(mock.db);
  assert.deepEqual(await driver.listTables(), ['alpha', 'beta', 'sqliteX']);
  assert.equal(mock.state.allCalls.length, 1);
  const sql = mock.state.allCalls[0]!.sql;
  assert.match(sql, /FROM sqlite_master WHERE type = 'table'/);
  assert.match(sql, /substr\(lower\(name\), 1, 7\) != 'sqlite_'/);
  assert.ok(!sql.includes('LIKE'));
  assert.equal(mock.state.batchCalls.length, 0);
  assert.equal(mock.state.runCalls.length, 0);
});

// ---------------------------------------------------------------------------
// D1: introspection semantics
// ---------------------------------------------------------------------------

test('d1 introspectTable returns composite PK, pk index ignored, round-1 uses table_xinfo', async () => {
  const mock = makeFakeD1({ tables: baseTables() });
  const driver = d1Driver(mock.db);
  const schema = await driver.introspectTable('t_composite');
  assert.ok(schema);
  assert.equal(schema.name, 't_composite');
  assert.deepEqual(schema.columns, [
    { name: 'id', type: 'TEXT', notNull: false, pk: true, autoIncrement: false, default: null },
    { name: 'tenant', type: 'INTEGER', notNull: true, pk: true, autoIncrement: false, default: null },
    { name: 'note', type: 'TEXT', notNull: false, pk: false, autoIncrement: false, default: null },
  ]);
  assert.deepEqual(schema.primaryKey, ['tenant', 'id']);
  assert.deepEqual(schema.indexes, []);
  // origin 'pk' index must not trigger the round-2 batch.
  assert.equal(mock.state.batchCalls.length, 1);
  assert.equal(mock.state.batchCalls[0]!.length, 3);
  assert.deepEqual(
    mock.state.batchCalls[0]!.map((stmt) => stmt.sql),
    [
      'PRAGMA table_xinfo("t_composite")',
      'PRAGMA index_list("t_composite")',
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE",
    ],
  );
  assert.deepEqual(mock.state.batchCalls[0]![2]!.params, ['t_composite']);
});

test('d1 introspectTable detects AUTOINCREMENT only for single INTEGER pk tables', async () => {
  const mock = makeFakeD1({ tables: baseTables() });
  const driver = d1Driver(mock.db);

  const auto = await driver.introspectTable('t_auto');
  assert.ok(auto);
  assert.deepEqual(auto.columns, [
    { name: 'id', type: 'INTEGER', notNull: false, pk: true, autoIncrement: true, default: null },
    { name: 'name', type: 'TEXT', notNull: true, pk: false, autoIncrement: false, default: "'x'" },
    { name: 'qty', type: 'NUMERIC', notNull: false, pk: false, autoIncrement: false, default: '5' },
  ]);
  assert.deepEqual(auto.primaryKey, ['id']);
  assert.deepEqual(auto.indexes, []);

  const plain = await driver.introspectTable('t_plain');
  assert.ok(plain);
  assert.deepEqual(plain.columns, [
    { name: 'id', type: 'INTEGER', notNull: false, pk: true, autoIncrement: false, default: null },
    { name: 'v', type: 'TEXT', notNull: false, pk: false, autoIncrement: false, default: null },
  ]);
  assert.deepEqual(plain.primaryKey, ['id']);
});

test('d1 introspectTable builds sorted indexes from origin c/u with seqno-ordered columns and skips expression indexes', async () => {
  const mock = makeFakeD1({ tables: baseTables() });
  const driver = d1Driver(mock.db);
  const schema = await driver.introspectTable('t_indexes');
  assert.ok(schema);
  assert.deepEqual(schema.primaryKey, ['id']);
  assert.deepEqual(schema.indexes, [
    { name: 'idx_email_name', columns: ['email', 'name'], unique: true },
    { name: 'idx_name', columns: ['name'], unique: false },
  ]);
  assert.equal(schema.indexes.some((idx) => idx.name === 'idx_expr'), false);
  assert.equal(mock.state.batchCalls.length, 2);
  assert.equal(mock.state.batchCalls[1]!.length, 3);
  assert.deepEqual(
    mock.state.batchCalls[1]!.map((stmt) => stmt.sql),
    [
      'PRAGMA index_info("idx_name")',
      'PRAGMA index_info("idx_email_name")',
      'PRAGMA index_info("idx_expr")',
    ],
  );
});

test('d1 introspectTable returns null for a missing table and skips round 2', async () => {
  const mock = makeFakeD1({ tables: baseTables() });
  const driver = d1Driver(mock.db);
  const schema = await driver.introspectTable('missing_table');
  assert.equal(schema, null);
  assert.equal(mock.state.batchCalls.length, 1);
  assert.equal(mock.state.batchCalls[0]!.length, 3);
});

test('d1 introspectAll over 10 indexed tables costs exactly two db.batch calls', async () => {
  const tables: TableDef[] = [];
  const names: string[] = [];
  for (let i = 0; i < 10; i++) {
    const name = `batch_${i}`;
    names.push(name);
    tables.push({
      name,
      sql: `CREATE TABLE "${name}" (id INTEGER PRIMARY KEY, v TEXT)`,
      columns: [
        { name: 'id', type: 'INTEGER', pk: 1 },
        { name: 'v', type: 'TEXT' },
      ],
      indexes: [
        { name: `idx_${name}_v`, origin: 'c', unique: false, columns: ['v'] },
        { name: `idx_${name}_uv`, origin: 'u', unique: true, columns: ['v'] },
      ],
    });
  }
  const mock = makeFakeD1({ tables });
  const driver = d1Driver(mock.db);
  const schemas = await driver.introspectAll(names);

  assert.equal(schemas.length, 10);
  assert.equal(mock.state.batchCalls.length, 2);
  assert.equal(mock.state.allCalls.length, 0);
  assert.equal(mock.state.runCalls.length, 0);
  assert.equal(mock.state.batchCalls[0]!.length, 30);
  assert.equal(mock.state.batchCalls[1]!.length, 20);
  assert.equal(mock.state.prepareSqls.length, 50);
  assert.equal(
    mock.state.prepareSqls.filter((sql) => sql.startsWith('PRAGMA index_info')).length,
    20,
  );

  for (let i = 0; i < schemas.length; i++) {
    const schema = schemas[i]!;
    assert.equal(schema.name, `batch_${i}`);
    assert.deepEqual(schema.primaryKey, ['id']);
    assert.deepEqual(
      schema.indexes.map((idx) => idx.name),
      [`idx_batch_${i}_uv`, `idx_batch_${i}_v`],
    );
    assert.equal(schema.indexes[0]!.unique, true);
    assert.equal(schema.indexes[1]!.unique, false);
    assert.deepEqual(schema.indexes[0]!.columns, ['v']);
  }
});

test('d1 introspectAll over 10 tables with zero indexes costs one db.batch call', async () => {
  const tables: TableDef[] = [];
  const names: string[] = [];
  for (let i = 0; i < 10; i++) {
    const name = `plain_${i}`;
    names.push(name);
    tables.push({
      name,
      columns: [
        { name: 'id', type: 'INTEGER', pk: 1 },
        { name: 'body', type: 'TEXT' },
      ],
      indexes: [
        {
          name: `sqlite_autoindex_plain_${i}_1`,
          origin: 'pk',
          unique: true,
          columns: ['id'],
        },
      ],
    });
  }
  const mock = makeFakeD1({ tables });
  const driver = d1Driver(mock.db);
  const schemas = await driver.introspectAll(names);

  assert.equal(schemas.length, 10);
  assert.equal(mock.state.batchCalls.length, 1);
  assert.equal(mock.state.batchCalls[0]!.length, 30);
  assert.equal(mock.state.allCalls.length, 0);
  assert.equal(mock.state.runCalls.length, 0);
  assert.ok(!mock.state.prepareSqls.some((sql) => sql.startsWith('PRAGMA index_info')));
  for (const schema of schemas) {
    assert.deepEqual(schema.indexes, []);
  }
});

test('d1 introspectAll with names only queries those tables and omits missing ones', async () => {
  const mock = makeFakeD1({ tables: baseTables() });
  const driver = d1Driver(mock.db);
  const schemas = await driver.introspectAll(['t_indexes', 'missing_table']);

  assert.equal(schemas.length, 1);
  assert.equal(schemas[0]!.name, 't_indexes');
  assert.equal(mock.state.allCalls.length, 0);
  assert.equal(mock.state.runCalls.length, 0);
  assert.equal(mock.state.batchCalls.length, 2);

  const round1 = mock.state.batchCalls[0]!;
  assert.equal(round1.length, 6);
  const round1Text = round1.map((stmt) => stmt.sql).join('\n');
  assert.ok(!round1Text.includes('t_composite'));
  assert.ok(!round1Text.includes('t_auto'));
  assert.ok(!round1Text.includes('t_plain'));
  assert.ok(!round1Text.includes('PRAGMA table_info("t_indexes")'));
  assert.ok(round1Text.includes('PRAGMA table_xinfo("t_indexes")'));
  assert.ok(round1Text.includes('PRAGMA table_xinfo("missing_table")'));

  const lookups = round1.filter((stmt) =>
    /^SELECT name, sql FROM sqlite_master/i.test(stmt.sql),
  );
  assert.deepEqual(
    lookups.map((stmt) => stmt.params),
    [['t_indexes'], ['missing_table']],
  );

  const round2 = mock.state.batchCalls[1]!;
  assert.deepEqual(
    round2.map((stmt) => stmt.sql),
    [
      'PRAGMA index_info("idx_name")',
      'PRAGMA index_info("idx_email_name")',
      'PRAGMA index_info("idx_expr")',
    ],
  );
});

test('d1 introspectAll without names lists tables once then batches both rounds', async () => {
  const mock = makeFakeD1({ tables: baseTables() });
  const driver = d1Driver(mock.db);
  const schemas = await driver.introspectAll();

  assert.deepEqual(
    schemas.map((schema) => schema.name),
    ['t_auto', 't_composite', 't_indexes', 't_plain'],
  );
  assert.equal(mock.state.allCalls.length, 1);
  assert.match(mock.state.allCalls[0]!.sql, /^SELECT name FROM sqlite_master/);
  // Round 1 + round 2 (t_indexes has origin c/u indexes), 1 query each.
  assert.equal(mock.state.batchCalls.length, 2);
  assert.equal(mock.state.batchCalls[0]!.length, 12);
  assert.equal(mock.state.batchCalls[1]!.length, 3);
  assert.equal(mock.state.runCalls.length, 0);
});

test('d1 introspectAll without names on an empty database does no batches', async () => {
  const mock = makeFakeD1({ tables: [] });
  const driver = d1Driver(mock.db);
  assert.deepEqual(await driver.introspectAll(), []);
  assert.equal(mock.state.allCalls.length, 1);
  assert.equal(mock.state.batchCalls.length, 0);
});

test('d1 introspectTable resolves canonical table name case-insensitively', async () => {
  const tables: TableDef[] = [
    {
      name: 'posts',
      sql: 'CREATE TABLE "posts" (id INTEGER PRIMARY KEY, title TEXT)',
      columns: [
        { name: 'id', type: 'INTEGER', pk: 1 },
        { name: 'title', type: 'TEXT' },
      ],
      indexes: [{ name: 'posts_title_idx', origin: 'c', unique: false, columns: ['title'] }],
    },
  ];
  const mock = makeFakeD1({ tables });
  const schema = await d1Driver(mock.db).introspectTable('POSTS');
  assert.ok(schema);
  assert.equal(schema.name, 'posts');
  assert.deepEqual(schema.indexes, [
    { name: 'posts_title_idx', columns: ['title'], unique: false },
  ]);
  // Round 1 + round 2 (one non-pk index).
  assert.equal(mock.state.batchCalls.length, 2);
  assert.deepEqual(
    mock.state.batchCalls[0]!.map((stmt) => stmt.sql),
    [
      'PRAGMA table_xinfo("POSTS")',
      'PRAGMA index_list("POSTS")',
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE",
    ],
  );
  assert.deepEqual(mock.state.batchCalls[0]![2]!.params, ['POSTS']);
  assert.deepEqual(
    mock.state.batchCalls[1]!.map((stmt) => stmt.sql),
    ['PRAGMA index_info("posts_title_idx")'],
  );

  const mock2 = makeFakeD1({ tables });
  const all = await d1Driver(mock2.db).introspectAll(['PoStS', 'missing']);
  assert.deepEqual(
    all.map((s) => s.name),
    ['posts'],
  );
  assert.equal(mock2.state.batchCalls.length, 2);
});

test('d1 table_xinfo includes generated columns and skips hidden columns', async () => {
  const mock = makeFakeD1({
    tables: [
      {
        name: 'gen',
        sql: 'CREATE TABLE "gen" (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER GENERATED ALWAYS AS (a * 2) STORED)',
        columns: [
          { name: 'id', type: 'INTEGER', pk: 1, hidden: 0 },
          { name: 'a', type: 'INTEGER' },
          { name: 'b', type: 'INTEGER', hidden: 2 },
          { name: 'c', type: 'INTEGER', hidden: 3 },
          { name: 'secret', type: 'TEXT', hidden: 1 },
        ],
      },
    ],
  });
  const schema = await d1Driver(mock.db).introspectTable('gen');
  assert.ok(schema);
  assert.deepEqual(schema.columns, [
    { name: 'id', type: 'INTEGER', notNull: false, pk: true, autoIncrement: false, default: null },
    { name: 'a', type: 'INTEGER', notNull: false, pk: false, autoIncrement: false, default: null },
    {
      name: 'b',
      type: 'INTEGER',
      notNull: false,
      pk: false,
      autoIncrement: false,
      default: null,
      generated: true,
    },
    {
      name: 'c',
      type: 'INTEGER',
      notNull: false,
      pk: false,
      autoIncrement: false,
      default: null,
      generated: true,
    },
  ]);
  assert.equal(Object.hasOwn(schema.columns[0]!, 'generated'), false);
  assert.equal(Object.hasOwn(schema.columns[1]!, 'generated'), false);
  assert.equal(Object.hasOwn(schema.columns[2]!, 'generated'), true);
});

test('d1 index_list partial maps to partial true only on partial indexes', async () => {
  const mock = makeFakeD1({
    tables: [
      {
        name: 't_partial',
        sql: 'CREATE TABLE "t_partial" (id INTEGER PRIMARY KEY, x INTEGER, y INTEGER)',
        columns: [
          { name: 'id', type: 'INTEGER', pk: 1 },
          { name: 'x', type: 'INTEGER' },
          { name: 'y', type: 'INTEGER' },
        ],
        indexes: [
          { name: 'idx_plain', origin: 'c', unique: false, columns: ['y'] },
          { name: 'idx_partial', origin: 'c', unique: false, partial: true, columns: ['x'] },
        ],
      },
    ],
  });
  const schema = await d1Driver(mock.db).introspectTable('t_partial');
  assert.ok(schema);
  assert.deepEqual(schema.indexes, [
    { name: 'idx_partial', columns: ['x'], unique: false, partial: true },
    { name: 'idx_plain', columns: ['y'], unique: false },
  ]);
  assert.equal(Object.hasOwn(schema.indexes[0]!, 'partial'), true);
  assert.equal(Object.hasOwn(schema.indexes[1]!, 'partial'), false);
});

test('d1 AUTOINCREMENT detection ignores string defaults and comments', async () => {
  const mock = makeFakeD1({
    tables: [
      {
        name: 't_auto_str',
        sql: `CREATE TABLE "t_auto_str" (id INTEGER PRIMARY KEY, label TEXT DEFAULT 'autoincrement')`,
        columns: [
          { name: 'id', type: 'INTEGER', pk: 1 },
          { name: 'label', type: 'TEXT', dflt_value: "'autoincrement'" },
        ],
      },
      {
        name: 't_auto_comment',
        sql: 'CREATE TABLE "t_auto_comment" (id INTEGER PRIMARY KEY /* AUTOINCREMENT */, v TEXT)',
        columns: [
          { name: 'id', type: 'INTEGER', pk: 1 },
          { name: 'v', type: 'TEXT' },
        ],
      },
    ],
  });
  const driver = d1Driver(mock.db);
  const str = await driver.introspectTable('t_auto_str');
  const comment = await driver.introspectTable('t_auto_comment');
  assert.ok(str && comment);
  assert.equal(str.columns.find((c) => c.name === 'id')!.autoIncrement, false);
  assert.equal(comment.columns.find((c) => c.name === 'id')!.autoIncrement, false);
});

// ---------------------------------------------------------------------------
// R2 mock
// ---------------------------------------------------------------------------

type TestR2PutOptions = {
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
};

type TestR2ListOptions = {
  prefix?: string;
  cursor?: string;
  delimiter?: string;
  limit?: number;
};

type TestR2Object = {
  key: string;
  size: number;
  etag?: string;
  uploaded?: Date | string;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
};

type TestR2ObjectBody = TestR2Object & { body: ReadableStream<Uint8Array> };

type TestR2ListResult = {
  objects: TestR2Object[];
  truncated: boolean;
  cursor?: string;
  delimitedPrefixes?: string[];
};

type TestR2Bucket = {
  head(key: string): Promise<TestR2Object | null>;
  get(
    key: string,
    options?: { range?: { offset: number; length: number } },
  ): Promise<TestR2ObjectBody | null>;
  put(
    key: string,
    body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
    options?: TestR2PutOptions,
  ): Promise<TestR2Object | null | undefined>;
  delete(key: string): Promise<unknown>;
  list(options?: TestR2ListOptions): Promise<TestR2ListResult>;
};

type FakeR2Entry = {
  key: string;
  bytes: Uint8Array;
  etag: string;
  uploaded: Date | string;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
};

type FakeR2State = {
  headCalls: string[];
  getCalls: Array<{ key: string; options?: { range?: { offset: number; length: number } } }>;
  putCalls: Array<{ key: string; body: unknown; options?: TestR2PutOptions }>;
  deleteCalls: string[];
  listCalls: TestR2ListOptions[];
};

function seedR2(
  key: string,
  text: string,
  opts: {
    contentType?: string;
    custom?: Record<string, string>;
    uploaded?: Date | string;
    etag?: string;
  } = {},
): FakeR2Entry {
  return {
    key,
    bytes: new TextEncoder().encode(text),
    etag: opts.etag ?? `etag:${key}`,
    uploaded: opts.uploaded ?? new Date('2024-01-02T03:04:05.000Z'),
    httpMetadata: opts.contentType !== undefined ? { contentType: opts.contentType } : undefined,
    customMetadata: opts.custom,
  };
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function readText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const total = chunks.reduce((n, chunk) => n + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(out);
}

async function bodyToBytes(
  body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return new Uint8Array(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body.slice(0));
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function makeFakeR2(
  options: {
    initial?: FakeR2Entry[];
    putReturns?: 'object' | 'undefined' | 'null';
    deleteMode?: 'boolean' | 'void';
    listResult?: (opts: TestR2ListOptions) => TestR2ListResult;
    putUploaded?: Date | string;
  } = {},
): { bucket: TestR2Bucket; state: FakeR2State } {
  const store = new Map<string, FakeR2Entry>();
  for (const entry of options.initial ?? []) store.set(entry.key, entry);
  const state: FakeR2State = {
    headCalls: [],
    getCalls: [],
    putCalls: [],
    deleteCalls: [],
    listCalls: [],
  };

  function publicObj(entry: FakeR2Entry): TestR2Object {
    const obj: TestR2Object = {
      key: entry.key,
      size: entry.bytes.byteLength,
      etag: entry.etag,
      uploaded: entry.uploaded,
    };
    if (entry.httpMetadata !== undefined) obj.httpMetadata = { ...entry.httpMetadata };
    if (entry.customMetadata !== undefined) {
      obj.customMetadata = { ...entry.customMetadata };
    }
    return obj;
  }

  function simulateList(opts: TestR2ListOptions): TestR2ListResult {
    const prefix = opts.prefix ?? '';
    const delimiter = opts.delimiter;
    const limit = opts.limit ?? 1000;
    const keys = [...store.keys()].filter((key) => key.startsWith(prefix)).sort();
    const pending = opts.cursor ? keys.filter((key) => key > opts.cursor!) : keys;

    const objects: TestR2Object[] = [];
    const prefixes: string[] = [];
    let count = 0;
    let lastConsumed: string | null = null;
    let truncated = false;
    let i = 0;

    while (i < pending.length) {
      const key = pending[i]!;
      let groupPrefix: string | null = null;
      if (delimiter) {
        const rest = key.slice(prefix.length);
        const di = rest.indexOf(delimiter);
        if (di !== -1) groupPrefix = prefix + rest.slice(0, di + delimiter.length);
      }
      if (count >= limit) {
        truncated = true;
        break;
      }
      if (groupPrefix !== null) {
        const already = prefixes.includes(groupPrefix);
        let last = key;
        while (i + 1 < pending.length && pending[i + 1]!.startsWith(groupPrefix)) {
          i++;
          last = pending[i]!;
        }
        if (!already) {
          prefixes.push(groupPrefix);
          count++;
        }
        lastConsumed = last;
        i++;
        continue;
      }
      objects.push(publicObj(store.get(key)!));
      count++;
      lastConsumed = key;
      i++;
    }

    const result: TestR2ListResult = {
      objects,
      truncated,
      delimitedPrefixes: prefixes.sort(),
    };
    if (truncated && lastConsumed !== null) result.cursor = lastConsumed;
    return result;
  }

  const bucket: TestR2Bucket = {
    async head(key: string): Promise<TestR2Object | null> {
      state.headCalls.push(key);
      const entry = store.get(key);
      return entry ? publicObj(entry) : null;
    },

    async get(
      key: string,
      getOpts?: { range?: { offset: number; length: number } },
    ): Promise<TestR2ObjectBody | null> {
      const rec: { key: string; options?: { range?: { offset: number; length: number } } } = {
        key,
      };
      if (getOpts !== undefined) rec.options = getOpts;
      state.getCalls.push(rec);
      const entry = store.get(key);
      if (!entry) return null;
      let chosen = entry.bytes;
      if (getOpts?.range) {
        const offset = Math.max(0, Math.min(entry.bytes.byteLength, getOpts.range.offset));
        const end = Math.min(
          entry.bytes.byteLength,
          offset + Math.max(0, getOpts.range.length),
        );
        chosen = entry.bytes.slice(offset, end);
      }
      return { ...publicObj(entry), body: streamOf(chosen) };
    },

    async put(
      key: string,
      body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
      putOpts?: TestR2PutOptions,
    ): Promise<TestR2Object | null | undefined> {
      const rec: { key: string; body: unknown; options?: TestR2PutOptions } = { key, body };
      if (putOpts !== undefined) rec.options = putOpts;
      state.putCalls.push(rec);
      const bytes = await bodyToBytes(body);
      const saved: FakeR2Entry = {
        key,
        bytes,
        etag: `etag:${key}`,
        uploaded: options.putUploaded ?? new Date('2024-05-06T07:08:09.000Z'),
      };
      if (putOpts?.httpMetadata !== undefined) {
        saved.httpMetadata = { ...putOpts.httpMetadata };
      }
      if (putOpts?.customMetadata !== undefined) {
        saved.customMetadata = { ...putOpts.customMetadata };
      }
      store.set(key, saved);
      if (options.putReturns === 'undefined') return undefined;
      if (options.putReturns === 'null') return null;
      return publicObj(saved);
    },

    async delete(key: string): Promise<unknown> {
      state.deleteCalls.push(key);
      const existed = store.delete(key);
      return options.deleteMode === 'void' ? undefined : existed;
    },

    async list(opts: TestR2ListOptions = {}): Promise<TestR2ListResult> {
      state.listCalls.push(opts);
      if (options.listResult) return options.listResult(opts);
      return simulateList(opts);
    },
  };

  return { bucket, state };
}

// ---------------------------------------------------------------------------
// R2 tests
// ---------------------------------------------------------------------------

test('r2Store head maps object metadata and returns null when missing', async () => {
  const fake = makeFakeR2({
    initial: [
      seedR2('docs/a.txt', 'hello', {
        contentType: 'text/plain',
        custom: { author: 'ana' },
        uploaded: new Date('2024-01-02T03:04:05.000Z'),
        etag: 'etag-a',
      }),
      seedR2('docs/b.txt', 'world', {
        uploaded: '2024-02-03T04:05:06.000Z',
        etag: 'etag-b',
      }),
    ],
  });
  const store = r2Store(fake.bucket);

  assert.deepEqual(await store.head('docs/a.txt'), {
    key: 'docs/a.txt',
    size: 5,
    etag: 'etag-a',
    uploaded: '2024-01-02T03:04:05.000Z',
    contentType: 'text/plain',
    custom: { author: 'ana' },
  });
  assert.deepEqual(await store.head('docs/b.txt'), {
    key: 'docs/b.txt',
    size: 5,
    etag: 'etag-b',
    uploaded: '2024-02-03T04:05:06.000Z',
  });
  assert.equal(await store.head('missing'), null);
  assert.deepEqual(fake.state.headCalls, ['docs/a.txt', 'docs/b.txt', 'missing']);
});

test('r2Store get maps body and metadata and forwards range', async () => {
  const fake = makeFakeR2({
    initial: [
      seedR2('file.txt', 'abcdefghij', {
        contentType: 'text/plain',
        custom: { x: 'y' },
        uploaded: new Date('2024-06-07T08:09:10.000Z'),
        etag: 'etag-file',
      }),
    ],
  });
  const store = r2Store(fake.bucket);

  assert.equal(await store.get('missing'), null);

  const full = await store.get('file.txt');
  assert.ok(full);
  assert.equal(full.key, 'file.txt');
  assert.equal(full.size, 10);
  assert.equal(full.etag, 'etag-file');
  assert.equal(full.uploaded, '2024-06-07T08:09:10.000Z');
  assert.equal(full.contentType, 'text/plain');
  assert.equal(await readText(full.body), 'abcdefghij');

  const ranged = await store.get('file.txt', { range: { offset: 2, length: 4 } });
  assert.ok(ranged);
  assert.equal(await readText(ranged.body), 'cdef');
  assert.equal(ranged.size, 10);

  assert.deepEqual(fake.state.getCalls[0], { key: 'missing' });
  assert.deepEqual(fake.state.getCalls[1], { key: 'file.txt' });
  assert.deepEqual(fake.state.getCalls[2], {
    key: 'file.txt',
    options: { range: { offset: 2, length: 4 } },
  });
});

test('r2Store put forwards httpMetadata/customMetadata and maps returned object', async () => {
  const fake = makeFakeR2({
    putUploaded: new Date('2024-03-04T05:06:07.000Z'),
  });
  const store = r2Store(fake.bucket);

  const meta = await store.put('new/file.txt', new TextEncoder().encode('content'), {
    contentType: 'text/plain',
    custom: { team: 'cms' },
  });
  assert.deepEqual(meta, {
    key: 'new/file.txt',
    size: 7,
    etag: 'etag:new/file.txt',
    uploaded: '2024-03-04T05:06:07.000Z',
    contentType: 'text/plain',
    custom: { team: 'cms' },
  });
  assert.equal(fake.state.putCalls.length, 1);
  assert.equal(fake.state.putCalls[0]!.key, 'new/file.txt');
  assert.deepEqual(fake.state.putCalls[0]!.options, {
    httpMetadata: { contentType: 'text/plain' },
    customMetadata: { team: 'cms' },
  });
  assert.equal(fake.state.headCalls.length, 0);

  const ctOnly = await store.put('only-ct.bin', new Uint8Array([1, 2, 3]), {
    contentType: 'application/octet-stream',
  });
  assert.equal(ctOnly.size, 3);
  assert.equal(ctOnly.contentType, 'application/octet-stream');
  assert.equal(fake.state.putCalls[1]!.options?.httpMetadata?.contentType, 'application/octet-stream');
  assert.equal(fake.state.putCalls[1]!.options?.customMetadata, undefined);

  const customOnly = await store.put('custom.txt', new Uint8Array(0), {
    custom: { a: 'b' },
  });
  assert.equal(customOnly.contentType, undefined);
  assert.deepEqual(customOnly.custom, { a: 'b' });
  assert.equal(fake.state.putCalls[2]!.options?.httpMetadata, undefined);
  assert.deepEqual(fake.state.putCalls[2]!.options?.customMetadata, { a: 'b' });

  const bare = await store.put('bare.bin', new ArrayBuffer(2));
  assert.equal(bare.size, 2);
  assert.equal(fake.state.putCalls[3]!.options, undefined);

  const streamed = await store.put(
    'stream.txt',
    streamOf(new TextEncoder().encode('streamed')),
    { contentType: 'text/plain' },
  );
  assert.equal(streamed.size, 8);
  assert.equal(streamed.contentType, 'text/plain');
});

test('r2Store put falls back to head when put returns undefined or null', async () => {
  for (const putReturns of ['undefined', 'null'] as const) {
    const fake = makeFakeR2({
      putReturns,
      putUploaded: new Date('2024-03-04T05:06:07.000Z'),
    });
    const store = r2Store(fake.bucket);
    const meta = await store.put('k.txt', new TextEncoder().encode('abc'), {
      contentType: 'text/plain',
    });
    assert.deepEqual(fake.state.headCalls, ['k.txt']);
    assert.deepEqual(meta, {
      key: 'k.txt',
      size: 3,
      etag: 'etag:k.txt',
      uploaded: '2024-03-04T05:06:07.000Z',
      contentType: 'text/plain',
    });
  }
});

test('r2Store delete maps boolean and void R2 delete results', async () => {
  const fake = makeFakeR2({ initial: [seedR2('gone.txt', 'bye')] });
  const store = r2Store(fake.bucket);
  assert.equal(await store.delete('gone.txt'), true);
  assert.equal(await store.delete('gone.txt'), false);
  assert.deepEqual(fake.state.deleteCalls, ['gone.txt', 'gone.txt']);

  const voidFake = makeFakeR2({ deleteMode: 'void' });
  const voidStore = r2Store(voidFake.bucket);
  assert.equal(await voidStore.delete('absent'), true);
  assert.deepEqual(voidFake.state.deleteCalls, ['absent']);
});

test('r2Store list maps objects, delimited prefixes, and passes opts through', async () => {
  const uploaded = new Date('2024-07-08T09:10:11.000Z');
  const listResult: TestR2ListResult = {
    objects: [
      {
        key: 'media/a.txt',
        size: 3,
        etag: 'etag-a',
        uploaded,
        httpMetadata: { contentType: 'text/plain' },
        customMetadata: { src: 'x' },
      },
      {
        key: 'media/b.txt',
        size: 4,
        etag: 'etag-b',
        uploaded: '2024-07-08T09:10:11.000Z',
      },
    ],
    truncated: true,
    cursor: 'next-cursor',
    delimitedPrefixes: ['media/sub/', 'media/other/'],
  };
  const fake = makeFakeR2({ listResult: () => listResult });
  const store = r2Store(fake.bucket);

  const listed = await store.list({
    prefix: 'media/',
    cursor: 'prev-cursor',
    delimiter: '/',
    limit: 2,
  });

  assert.deepEqual(fake.state.listCalls, [
    { prefix: 'media/', cursor: 'prev-cursor', delimiter: '/', limit: 2 },
  ]);
  assert.deepEqual(listed, {
    items: [
      {
        key: 'media/a.txt',
        size: 3,
        etag: 'etag-a',
        uploaded: '2024-07-08T09:10:11.000Z',
        contentType: 'text/plain',
        custom: { src: 'x' },
      },
      {
        key: 'media/b.txt',
        size: 4,
        etag: 'etag-b',
        uploaded: '2024-07-08T09:10:11.000Z',
      },
    ],
    prefixes: ['media/sub/', 'media/other/'],
    cursor: 'next-cursor',
  });
});

test('r2Store list returns cursor null when not truncated and defaults prefixes', async () => {
  const fake = makeFakeR2({
    listResult: () => ({
      objects: [],
      truncated: false,
      cursor: 'stale-cursor',
    }),
  });
  const store = r2Store(fake.bucket);
  assert.deepEqual(await store.list({ prefix: 'empty/' }), {
    items: [],
    prefixes: [],
    cursor: null,
  });

  const fakeTruncated = makeFakeR2({
    listResult: () => ({ objects: [], truncated: true }),
  });
  const storeTruncated = r2Store(fakeTruncated.bucket);
  assert.deepEqual(await storeTruncated.list({}), {
    items: [],
    prefixes: [],
    cursor: null,
  });
});

test('r2Store list applies prefix/delimiter simulation and pagination cursor', async () => {
  const fake = makeFakeR2({
    initial: [
      seedR2('docs/a.txt', 'aaa', { contentType: 'text/plain' }),
      seedR2('docs/sub/b.txt', 'bbb'),
      seedR2('docs/sub/c.txt', 'ccc'),
      seedR2('docs/z.txt', 'zzz', { contentType: 'text/plain' }),
      seedR2('root.txt', 'rrr'),
    ],
  });
  const store = r2Store(fake.bucket);

  const first = await store.list({ prefix: 'docs/', delimiter: '/', limit: 2 });
  assert.deepEqual(
    first.items.map((item) => item.key),
    ['docs/a.txt'],
  );
  assert.deepEqual(first.prefixes, ['docs/sub/']);
  assert.equal(first.cursor, 'docs/sub/c.txt');

  const second = await store.list({
    prefix: 'docs/',
    delimiter: '/',
    limit: 2,
    cursor: first.cursor ?? undefined,
  });
  assert.deepEqual(
    second.items.map((item) => item.key),
    ['docs/z.txt'],
  );
  assert.deepEqual(second.prefixes, []);
  assert.equal(second.cursor, null);
});

// ---------------------------------------------------------------------------
// Cloudflare index barrel
// ---------------------------------------------------------------------------

test('cloudflare index re-exports d1Driver and r2Store', async () => {
  assert.equal(typeof indexD1Driver, 'function');
  assert.equal(typeof indexR2Store, 'function');

  const d1Mock = makeFakeD1({ tables: [] });
  const sql = indexD1Driver(d1Mock.db);
  assert.deepEqual(await sql.listTables(), []);

  const r2Mock = makeFakeR2();
  const blob = indexR2Store(r2Mock.bucket);
  assert.equal(await blob.head('missing'), null);
});
