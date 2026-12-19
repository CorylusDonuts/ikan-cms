// Cross-cutting regressions for the Wave UI-5 engine fixes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCms } from '../src/index.ts';
import type { Row, TableSchema } from '../src/types.ts';
import { makeDb, makeBlob, makeTestConfig } from './helpers/index.ts';

const BASE = 'http://localhost';
const ENV = {};

function columnNames(schema: TableSchema): string[] {
  return schema.columns.map((c) => c.name);
}

test('uppercase stored _CMS_USERS never leaks password_hash via /schema or client.schema()', async () => {
  const sql = makeDb();
  const blob = makeBlob();

  // Simulate a database where the system table's stored canonical name is
  // uppercase (SQLite table names are case-insensitive).
  await sql.exec(
    'CREATE TABLE "_CMS_USERS" (' +
      'username TEXT NOT NULL PRIMARY KEY COLLATE NOCASE, ' +
      'email TEXT UNIQUE COLLATE NOCASE, ' +
      'password_hash TEXT NOT NULL, ' +
      'role TEXT NOT NULL DEFAULT \'\', ' +
      'created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP' +
      ')',
  );
  await sql.run(
    'INSERT INTO "_CMS_USERS" (username, email, password_hash, role) VALUES (?, ?, ?, ?)',
    ['alice', 'alice@example.com', 'secret-hash', ''],
  );

  const cms = createCms(
    makeTestConfig({
      sql,
      blob,
      basePath: '/admin',
      seedAdminUser: { username: 'root', password: 'password123' },
    }),
  );
  await cms.ensureStarted(ENV);

  // Raw stored table really is uppercase.
  const rawSchema = await sql.introspectTable('_cms_users');
  assert.ok(rawSchema);
  assert.equal(rawSchema!.name, '_CMS_USERS');

  // CmsClient.schema() hides password_hash despite the uppercase stored name.
  const admin = await cms.admin(ENV);
  const clientSchemas = await admin.schema();
  const clientUsers = clientSchemas.find((s) => s.name.toLowerCase() === '_cms_users');
  assert.ok(clientUsers, 'client schema includes _CMS_USERS');
  assert.equal(clientUsers!.name, '_CMS_USERS');
  assert.equal(columnNames(clientUsers!).includes('password_hash'), false);
  assert.ok(columnNames(clientUsers!).includes('username'));
  assert.ok(columnNames(clientUsers!).includes('email'));
  assert.ok(columnNames(clientUsers!).includes('role'));
  assert.ok(columnNames(clientUsers!).includes('created_at'));
  assert.deepEqual(clientUsers!.primaryKey, ['username']);

  // GET /schema hides password_hash too.
  const schemaRes = await cms.fetch(
    new Request(`${BASE}/admin/api/schema`, { method: 'GET' }),
    ENV,
    { caller: admin.caller },
  );
  assert.ok(schemaRes);
  assert.equal(schemaRes!.status, 200);
  const schemaPayload = (await schemaRes!.json()) as { data: TableSchema[] };
  const routeUsers = schemaPayload.data.find((s) => s.name.toLowerCase() === '_cms_users');
  assert.ok(routeUsers, 'route schema includes _CMS_USERS');
  assert.equal(routeUsers!.name, '_CMS_USERS');
  assert.equal(columnNames(routeUsers!).includes('password_hash'), false);
  assert.deepEqual(routeUsers!.primaryKey, ['username']);

  // /items/_CMS_USERS is still protected by the case-insensitive hooks.
  const listRes = await cms.fetch(
    new Request(`${BASE}/admin/api/items/_CMS_USERS`, { method: 'GET' }),
    ENV,
    { caller: admin.caller },
  );
  assert.ok(listRes);
  assert.equal(listRes!.status, 200);
  const listPayload = (await listRes!.json()) as { data: Row[] };
  assert.equal(listPayload.data.length, 1);
  assert.equal('password_hash' in listPayload.data[0]!, false);
  assert.equal(listPayload.data[0]!.username, 'alice');

  const getRes = await cms.fetch(
    new Request(`${BASE}/admin/api/items/_CMS_USERS/alice`, { method: 'GET' }),
    ENV,
    { caller: admin.caller },
  );
  assert.ok(getRes);
  assert.equal(getRes!.status, 200);
  const row = ((await getRes!.json()) as { data: Row }).data;
  assert.equal(row.username, 'alice');
  assert.equal('password_hash' in row, false);

  const selectRes = await cms.fetch(
    new Request(`${BASE}/admin/api/items/_CMS_USERS?select=password_hash`, { method: 'GET' }),
    ENV,
    { caller: admin.caller },
  );
  assert.ok(selectRes);
  assert.equal(selectRes!.status, 400);
  const selectBody = (await selectRes!.json()) as { error?: { code?: string } };
  assert.equal(selectBody.error?.code, 'VALIDATION');
});

test('TEXT pk ~-escape survives the full /items HTTP round-trip for dot segments and tildes', async () => {
  const sql = makeDb();
  const blob = makeBlob();
  const cms = createCms(makeTestConfig({ sql, blob, basePath: '/admin' }));
  await cms.ensureStarted(ENV);

  const admin = await cms.admin(ENV);
  await sql.exec('CREATE TABLE docs (name TEXT PRIMARY KEY, value TEXT)');
  // Bypass the schema cache after raw DDL.
  // (admin.schema is not cached across DDL here; executor introspects lazily.)
  await sql.run('INSERT INTO docs (name, value) VALUES (?, ?)', ['', 'empty']);
  await sql.run('INSERT INTO docs (name, value) VALUES (?, ?)', ['~', 'tilde']);
  await sql.run('INSERT INTO docs (name, value) VALUES (?, ?)', ['..', 'dotdot']);
  await sql.run('INSERT INTO docs (name, value) VALUES (?, ?)', ['.', 'dot']);

  const cases: Array<[string, string]> = [
    ['~', 'empty'],
    ['~~', 'tilde'],
    ['~..', 'dotdot'],
    ['~.', 'dot'],
  ];
  for (const [encoded, expectedValue] of cases) {
    const res = await cms.fetch(
      new Request(`${BASE}/admin/api/items/docs/${encoded}`, { method: 'GET' }),
      ENV,
      { caller: admin.caller },
    );
    assert.ok(res, encoded);
    assert.equal(res!.status, 200, encoded);
    const row = ((await res!.json()) as { data: Row }).data;
    assert.equal(row.value, expectedValue, encoded);
  }
});
