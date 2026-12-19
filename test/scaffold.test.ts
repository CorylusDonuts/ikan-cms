import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMemoryBlob,
  fullPermissions,
  makeBlob,
  makeCaller,
  makeDb,
  makeTestConfig,
} from './helpers/index.ts';

test('node-sqlite driver: exec, run, all, params', async () => {
  const db = makeDb();
  await db.exec(`
    CREATE TABLE a (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE b (x INTEGER);
  `);

  const tables = await db.listTables();
  assert.deepEqual(tables, ['a', 'b']);

  const r1 = await db.run('INSERT INTO a (name) VALUES (?)', ['alice']);
  assert.equal(r1.changes, 1);
  assert.equal(typeof r1.lastRowId, 'number');

  await db.run('INSERT INTO a (name) VALUES (?), (?)', ['bob', 'carol']);

  const rows = await db.all<{ id: number; name: string }>('SELECT name FROM a WHERE id > ? ORDER BY id', [1]);
  assert.deepEqual(rows, [{ name: 'bob' }, { name: 'carol' }]);

  const noParams = await db.all('SELECT count(*) AS n FROM a');
  assert.deepEqual(noParams, [{ n: 3 }]);

  // null and boolean params are normalized
  await db.run('INSERT INTO b (x) VALUES (?)', [true]);
  await db.run('INSERT INTO b (x) VALUES (?)', [null]);
  const bRows = await db.all<{ x: number | null }>('SELECT x FROM b ORDER BY x');
  assert.deepEqual(bRows, [{ x: 1 }, { x: null }].sort((p, q) => (p.x ?? -1) - (q.x ?? -1)));
});

test('node-sqlite driver: dialect', () => {
  const db = makeDb();
  assert.equal(db.dialect.quote('posts'), '"posts"');
  assert.equal(db.dialect.quote('we"ird'), '"we""ird"');
  assert.equal(db.dialect.placeholder(1), '?');
  assert.equal(db.dialect.placeholder(9), '?');
});

test('node-sqlite driver: introspectTable missing table', async () => {
  const db = makeDb();
  assert.equal(await db.introspectTable('nope'), null);
});

test('node-sqlite driver: introspectTable rich table', async () => {
  const db = makeDb();
  await db.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL UNIQUE,
      body TEXT,
      views INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX posts_views_idx ON posts (views);
  `);

  const schema = await db.introspectTable('posts');
  assert.ok(schema);
  assert.equal(schema.name, 'posts');
  assert.deepEqual(schema.primaryKey, ['id']);
  assert.deepEqual(
    schema.columns.map((c) => c.name),
    ['id', 'title', 'body', 'views', 'created_at'],
  );

  const id = schema.columns[0]!;
  assert.equal(id.pk, true);
  assert.equal(id.autoIncrement, true);
  assert.equal(id.notNull, false);
  assert.equal(id.default, null);
  assert.equal(id.type, 'INTEGER');

  const title = schema.columns[1]!;
  assert.equal(title.notNull, true);
  assert.equal(title.pk, false);
  assert.equal(title.autoIncrement, false);

  const views = schema.columns[3]!;
  assert.equal(views.default, '0');
  assert.equal(views.notNull, true);

  const created = schema.columns[4]!;
  assert.equal(created.default, 'CURRENT_TIMESTAMP');

  assert.equal(schema.indexes.length, 2);
  const byName = new Map(schema.indexes.map((i) => [i.name, i]));
  const uniqueIdx = schema.indexes.find((i) => i.unique);
  assert.ok(uniqueIdx);
  assert.deepEqual(uniqueIdx.columns, ['title']);
  assert.ok([...byName.keys()].includes('posts_views_idx'));
  assert.deepEqual(byName.get('posts_views_idx'), {
    name: 'posts_views_idx',
    columns: ['views'],
    unique: false,
  });
});

test('node-sqlite driver: introspectTable composite pk and no pk', async () => {
  const db = makeDb();
  await db.exec(`
    CREATE TABLE edges (a TEXT NOT NULL, b TEXT NOT NULL, PRIMARY KEY (b, a));
    CREATE TABLE flat (x TEXT, y INTEGER);
  `);

  const edges = await db.introspectTable('edges');
  assert.ok(edges);
  assert.deepEqual(edges.primaryKey, ['b', 'a']);
  assert.equal(edges.columns.find((c) => c.name === 'b')!.pk, true);
  assert.equal(edges.columns.find((c) => c.name === 'a')!.pk, true);
  assert.equal(edges.columns.find((c) => c.name === 'a')!.autoIncrement, false);
  assert.deepEqual(edges.indexes, []);

  const flat = await db.introspectTable('flat');
  assert.ok(flat);
  assert.deepEqual(flat.primaryKey, []);
  assert.equal(flat.columns.every((c) => !c.pk), true);
});

test('memory blob: put/head/get/range/delete', async () => {
  const blob = createMemoryBlob();
  assert.equal(await blob.head('nope'), null);
  assert.equal(await blob.get('nope'), null);

  const enc = new TextEncoder();
  const bytes = enc.encode('hello world');
  const meta = await blob.put('docs/hello.txt', bytes, { contentType: 'text/plain', custom: { by: 'test' } });
  assert.equal(meta.key, 'docs/hello.txt');
  assert.equal(meta.size, 11);
  assert.equal(meta.contentType, 'text/plain');
  assert.deepEqual(meta.custom, { by: 'test' });
  assert.ok(meta.etag);
  assert.ok(meta.uploaded);

  const head = await blob.head('docs/hello.txt');
  assert.equal(head?.size, 11);
  assert.equal(head?.etag, meta.etag);

  const obj = await blob.get('docs/hello.txt');
  assert.ok(obj);
  assert.equal(obj.size, 11);
  assert.equal(obj.contentType, 'text/plain');
  assert.equal(await new Response(obj.body).text(), 'hello world');

  const ranged = await blob.get('docs/hello.txt', { range: { offset: 6, length: 5 } });
  assert.ok(ranged);
  assert.equal(ranged.size, 11);
  assert.equal(await new Response(ranged.body).text(), 'world');

  assert.equal(await blob.delete('docs/hello.txt'), true);
  assert.equal(await blob.delete('docs/hello.txt'), false);
  assert.equal(await blob.head('docs/hello.txt'), null);
});

test('memory blob: put accepts ArrayBuffer and ReadableStream', async () => {
  const blob = createMemoryBlob();
  const enc = new TextEncoder();

  const buf = enc.encode('abc');
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  await blob.put('a.bin', ab);
  const gotAb = await blob.get('a.bin');
  assert.equal(await new Response(gotAb!.body).text(), 'abc');

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode('de'));
      controller.enqueue(enc.encode('f'));
      controller.close();
    },
  });
  const meta = await blob.put('b.bin', stream);
  assert.equal(meta.size, 3);
  const gotStream = await blob.get('b.bin');
  assert.equal(await new Response(gotStream!.body).text(), 'def');
});

test('memory blob: list flat, prefix, delimiter, pagination', async () => {
  const blob = createMemoryBlob();
  const enc = new TextEncoder();
  await blob.put('root.txt', enc.encode('r'));
  await blob.put('media/a.txt', enc.encode('a'));
  await blob.put('media/b.txt', enc.encode('b'));
  await blob.put('media/sub/c.txt', enc.encode('c'));
  await blob.put('other.txt', enc.encode('o'));

  const flat = await blob.list({});
  assert.deepEqual(
    flat.items.map((i) => i.key),
    ['media/a.txt', 'media/b.txt', 'media/sub/c.txt', 'other.txt', 'root.txt'],
  );
  assert.deepEqual(flat.prefixes, []);
  assert.equal(flat.cursor, null);

  const prefixed = await blob.list({ prefix: 'media/' });
  assert.deepEqual(
    prefixed.items.map((i) => i.key),
    ['media/a.txt', 'media/b.txt', 'media/sub/c.txt'],
  );

  const delimited = await blob.list({ prefix: 'media/', delimiter: '/' });
  assert.deepEqual(delimited.prefixes, ['media/sub/']);
  assert.deepEqual(
    delimited.items.map((i) => i.key),
    ['media/a.txt', 'media/b.txt'],
  );
  assert.equal(delimited.cursor, null);

  const page1 = await blob.list({ limit: 2 });
  assert.equal(page1.items.length, 2);
  assert.ok(page1.cursor);
  const page2 = await blob.list({ limit: 2, cursor: page1.cursor! });
  assert.deepEqual(
    page2.items.map((i) => i.key),
    ['media/sub/c.txt', 'other.txt'],
  );
  assert.ok(page2.cursor);
  const page3 = await blob.list({ limit: 2, cursor: page2.cursor! });
  assert.deepEqual(page3.items.map((i) => i.key), ['root.txt']);
  assert.equal(page3.cursor, null);
});

test('helpers: config, callers, fullPermissions', () => {
  const cfg = makeTestConfig();
  assert.equal(cfg.basePath, '/admin');
  assert.equal(cfg.adminRole, 'admin');
  assert.equal(typeof cfg.sql.all, 'function');
  assert.equal(typeof cfg.blob.list, 'function');

  const perms = fullPermissions();
  assert.deepEqual(perms.tables['*'], ['read', 'write', 'delete']);
  assert.deepEqual(perms.folders['*'], ['read', 'write', 'delete']);

  const c = makeCaller('editor', perms);
  assert.equal(c.role, 'editor');
  assert.equal(c.system, true);
  assert.equal(c.permissions, perms);

  assert.equal(typeof makeDb().introspectTable, 'function');
  assert.equal(typeof makeBlob().head, 'function');
});

test('node-sqlite driver: batch runs statements and reports rows/changes', async () => {
  const db = makeDb();
  await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)');

  const results = await db.batch([
    { sql: 'INSERT INTO t (name) VALUES (?)', params: ['a'] },
    { sql: 'INSERT INTO t (name) VALUES (?)', params: ['b'] },
    { sql: 'SELECT name FROM t ORDER BY id' },
    { sql: 'UPDATE t SET name = ? WHERE name = ?', params: ['z', 'a'] },
    { sql: 'SELECT count(*) AS n FROM t WHERE name = ?', params: ['z'] },
  ]);

  assert.equal(results.length, 5);
  assert.deepEqual(results[0], { rows: [], changes: 1, lastRowId: 1 });
  assert.equal(results[1]!.changes, 1);
  assert.equal(results[1]!.lastRowId, 2);
  assert.deepEqual(results[2], { rows: [{ name: 'a' }, { name: 'b' }], changes: 0, lastRowId: null });
  assert.equal(results[3]!.changes, 1);
  assert.deepEqual(results[4]!.rows, [{ n: 1 }]);
  assert.equal(results[4]!.changes, 0);
  assert.deepEqual(await db.batch([]), []);
});

test('node-sqlite driver: introspectAll matches introspectTable and handles subsets/missing', async () => {
  const db = makeDb();
  await db.exec(`
    CREATE TABLE a (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
    CREATE TABLE b (x TEXT, y INTEGER, UNIQUE (x, y));
    CREATE INDEX b_y_idx ON b (y);
  `);

  const all = await db.introspectAll();
  assert.deepEqual(
    all.map((s) => s.name),
    ['a', 'b'],
  );
  assert.deepEqual(all[0], await db.introspectTable('a'));
  assert.deepEqual(all[1], await db.introspectTable('b'));

  const b = all[1]!;
  assert.deepEqual(b.columns.map((c) => c.name), ['x', 'y']);
  assert.deepEqual(b.primaryKey, []);
  assert.equal(b.indexes.length, 2);
  const u = b.indexes.find((i) => i.unique);
  assert.deepEqual(u, { name: u!.name, columns: ['x', 'y'], unique: true });
  assert.deepEqual(
    b.indexes.find((i) => i.name === 'b_y_idx'),
    { name: 'b_y_idx', columns: ['y'], unique: false },
  );

  const subset = await db.introspectAll(['b', 'missing', 'a']);
  assert.deepEqual(
    subset.map((s) => s.name),
    ['b', 'a'],
  );
  assert.deepEqual(await db.introspectAll([]), []);
  assert.deepEqual(await db.introspectAll(['missing']), []);
});

test('node-sqlite driver: introspection resolves table name case-insensitively', async () => {
  const db = makeDb();
  await db.exec(`
    CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT);
    CREATE INDEX posts_title_idx ON posts (title);
  `);

  const lower = await db.introspectTable('posts');
  const upper = await db.introspectTable('POSTS');
  assert.ok(lower && upper);
  assert.equal(upper.name, 'posts');
  assert.deepEqual(upper, lower);
  assert.deepEqual(await db.introspectTable('PoStS'), lower);
  assert.equal(await db.introspectTable('missing_ANY_CASE'), null);

  const all = await db.introspectAll(['POSTS']);
  assert.deepEqual(all, [lower]);
});

test('node-sqlite driver: generated columns included with generated true; hidden columns skipped', async () => {
  const db = makeDb();
  await db.exec(`
    CREATE TABLE gen (
      id INTEGER PRIMARY KEY,
      a INTEGER,
      b INTEGER GENERATED ALWAYS AS (a * 2) STORED,
      c INTEGER GENERATED ALWAYS AS (a + 1) VIRTUAL
    );
  `);

  const schema = await db.introspectTable('gen');
  assert.ok(schema);
  assert.deepEqual(
    schema.columns.map((c) => c.name),
    ['id', 'a', 'b', 'c'],
  );
  const b = schema.columns.find((c) => c.name === 'b')!;
  const c = schema.columns.find((c) => c.name === 'c')!;
  const id = schema.columns.find((col) => col.name === 'id')!;
  const a = schema.columns.find((col) => col.name === 'a')!;
  assert.equal(b.generated, true);
  assert.equal(c.generated, true);
  assert.equal(Object.hasOwn(id, 'generated'), false);
  assert.equal(Object.hasOwn(a, 'generated'), false);
});

test('node-sqlite driver: partial indexes flagged, normal omit partial, expression index omitted', async () => {
  const db = makeDb();
  await db.exec(`
    CREATE TABLE t (id INTEGER PRIMARY KEY, x INTEGER, y INTEGER, z INTEGER);
    CREATE INDEX expr_lower ON t (lower(x));
    CREATE INDEX idx_partial ON t (x) WHERE x > 0;
    CREATE INDEX idx_normal ON t (y);
  `);

  const schema = await db.introspectTable('t');
  assert.ok(schema);
  assert.deepEqual(
    schema.indexes.map((i) => i.name),
    ['idx_normal', 'idx_partial'],
  );
  assert.equal(schema.indexes.some((i) => i.name === 'expr_lower'), false);
  const partial = schema.indexes.find((i) => i.name === 'idx_partial')!;
  const normal = schema.indexes.find((i) => i.name === 'idx_normal')!;
  assert.deepEqual(partial, {
    name: 'idx_partial',
    columns: ['x'],
    unique: false,
    partial: true,
  });
  assert.deepEqual(normal, { name: 'idx_normal', columns: ['y'], unique: false });
  assert.equal(Object.hasOwn(normal, 'partial'), false);
});

test('node-sqlite driver: AUTOINCREMENT detection ignores defaults and comments', async () => {
  const db = makeDb();
  await db.exec(`
    CREATE TABLE auto_str (id INTEGER PRIMARY KEY, label TEXT DEFAULT 'autoincrement');
    CREATE TABLE auto_comment (id INTEGER PRIMARY KEY /* AUTOINCREMENT */, v TEXT);
    CREATE TABLE auto_real (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT DEFAULT 'autoincrement');
  `);

  const str = await db.introspectTable('auto_str');
  const comment = await db.introspectTable('auto_comment');
  const real = await db.introspectTable('auto_real');
  assert.ok(str && comment && real);
  assert.equal(str.columns.find((c) => c.name === 'id')!.autoIncrement, false);
  assert.equal(comment.columns.find((c) => c.name === 'id')!.autoIncrement, false);
  assert.equal(real.columns.find((c) => c.name === 'id')!.autoIncrement, true);
});

test('node-sqlite driver: listTables excludes sqlite_ internal tables but keeps sqliteX', async () => {
  const db = makeDb();
  await db.exec(`
    CREATE TABLE sqliteX (id INTEGER PRIMARY KEY);
    CREATE TABLE has_seq (id INTEGER PRIMARY KEY AUTOINCREMENT);
  `);

  const tables = await db.listTables();
  assert.ok(tables.includes('sqliteX'));
  assert.ok(tables.includes('has_seq'));
  assert.equal(tables.includes('sqlite_sequence'), false);
});
