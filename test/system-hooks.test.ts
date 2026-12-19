import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb, makeCaller, fullPermissions } from './helpers/index.ts';
import { HttpError } from '../src/errors.ts';
import type {
  AfterReadCtx,
  AfterWriteCtx,
  BeforeQueryCtx,
  CreateUserHookCtx,
  Hooks,
  Row,
  SelectQuery,
  SqlDriver,
} from '../src/types.ts';
import { createVersionRegistry } from '../src/core/versions.ts';
import { compileInsert, compileSelect, compileUpdate } from '../src/core/query/compile.ts';
import { createAuthSystem } from '../src/auth/system.ts';
import { createSystemHooks, HIDDEN_COLUMNS } from '../src/auth/system-hooks.ts';
import { hashPassword, verifyPassword } from '../src/auth/password.ts';

const caller = makeCaller('admin', fullPermissions());

async function setup(customHooks?: Hooks) {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const auth = createAuthSystem({ sql, versions, adminRole: 'admin' });
  await auth.migrate();
  const hooks = createSystemHooks({ sql, adminRole: 'admin', hooks: customHooks });
  return { sql, versions, hooks };
}

function selectQuery(overrides: Partial<SelectQuery> = {}): SelectQuery {
  return { filter: null, select: null, sort: [], limit: 50, offset: 0, ...overrides };
}

function beforeCtx(overrides: Partial<BeforeQueryCtx>): BeforeQueryCtx {
  return {
    action: 'select',
    table: '_cms_users',
    query: null,
    values: null,
    pk: null,
    caller,
    ...overrides,
  };
}

async function expectHttpError(
  promise: Promise<unknown> | void,
  status: number,
  code: string,
): Promise<void> {
  await assert.rejects(async () => {
    await promise;
  }, (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.equal(err.name, 'HttpError');
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, status);
    assert.equal(err.code, code);
    return true;
  });
}

async function insertRow(sql: SqlDriver, table: string, values: Record<string, unknown>): Promise<Row> {
  const schema = await sql.introspectTable(table);
  if (schema === null) throw new Error(`missing table ${table}`);
  const frag = compileInsert(sql.dialect, schema, values);
  const rows = await sql.all<Row>(frag.sql, frag.params);
  return rows[0]!;
}

async function updateRow(
  sql: SqlDriver,
  table: string,
  pk: unknown,
  values: Record<string, unknown>,
): Promise<Row> {
  const schema = await sql.introspectTable(table);
  if (schema === null) throw new Error(`missing table ${table}`);
  const frag = compileUpdate(sql.dialect, schema, pk, values);
  const rows = await sql.all<Row>(frag.sql, frag.params);
  return rows[0]!;
}

// ---------------------------------------------------------------------------
// Shape / constants
// ---------------------------------------------------------------------------

test('HIDDEN_COLUMNS and hooks surface', () => {
  assert.deepEqual(HIDDEN_COLUMNS, { _cms_users: ['password_hash'] });
  const { hooks } = { hooks: createSystemHooks({ sql: makeDb(), adminRole: 'admin' }) };
  assert.deepEqual(Object.keys(hooks).sort(), ['afterRead', 'afterWrite', 'beforeQuery']);
  assert.equal(typeof hooks.beforeQuery, 'function');
  assert.equal(typeof hooks.afterRead, 'function');
  assert.equal(typeof hooks.afterWrite, 'function');
  assert.equal(hooks.authenticate, undefined);
});

// ---------------------------------------------------------------------------
// _cms_users select
// ---------------------------------------------------------------------------

test('_cms_users select with null select is rewritten to public columns and never fetches password_hash', async () => {
  const { sql, hooks } = await setup();
  await sql.run(
    'INSERT INTO _cms_users (username, email, password_hash, role) VALUES (?, ?, ?, ?)',
    ['alice', 'alice@example.com', 'secret-hash', ''],
  );

  const query = selectQuery({ select: null });
  const ctx = beforeCtx({ action: 'select', table: '_cms_users', query });
  await hooks.beforeQuery!(ctx);

  assert.deepEqual(query.select, ['username', 'email', 'role', 'created_at']);

  const schema = await sql.introspectTable('_cms_users');
  if (schema === null) throw new Error('missing schema');
  const frag = compileSelect(sql.dialect, schema, query);
  assert.equal(frag.sql.toLowerCase().includes('password_hash'), false);
  const rows = await sql.all<Row>(frag.sql, frag.params);
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]!).sort(), ['created_at', 'email', 'role', 'username']);
  assert.equal(rows[0]!.username, 'alice');
  assert.equal('password_hash' in rows[0]!, false);
});

test('_cms_users select with an explicit column list is left intact', async () => {
  const { hooks } = await setup();
  const query = selectQuery({ select: ['username', 'role'] });
  await hooks.beforeQuery!(beforeCtx({ action: 'select', table: '_cms_users', query }));
  assert.deepEqual(query.select, ['username', 'role']);
});

test('_cms_users select rejects password_hash in select, sort, and filter (case-insensitive)', async () => {
  const { hooks } = await setup();

  for (const badSelect of [['password_hash'], ['username', 'PASSWORD_HASH'], ['Password_Hash']]) {
    const query = selectQuery({ select: badSelect });
    await expectHttpError(
      hooks.beforeQuery!(beforeCtx({ action: 'select', table: '_cms_users', query })),
      400,
      'VALIDATION',
    );
  }

  for (const column of ['password_hash', 'PASSWORD_HASH']) {
    const query = selectQuery({ sort: [{ column, direction: 'asc' }] });
    await expectHttpError(
      hooks.beforeQuery!(beforeCtx({ action: 'select', table: '_cms_users', query })),
      400,
      'VALIDATION',
    );
  }

  const filterCases = [
    { kind: 'cmp' as const, column: 'password_hash', op: '==' as const, value: 'x' },
    {
      kind: 'and' as const,
      left: { kind: 'cmp' as const, column: 'username', op: '==' as const, value: 'alice' },
      right: { kind: 'contains' as const, column: 'PASSWORD_HASH', value: 'abc' },
    },
    {
      kind: 'not' as const,
      expr: { kind: 'isNull' as const, column: 'password_hash', negated: true },
    },
  ];
  for (const filter of filterCases) {
    const query = selectQuery({ filter });
    await expectHttpError(
      hooks.beforeQuery!(beforeCtx({ action: 'select', table: '_cms_users', query })),
      400,
      'VALIDATION',
    );
  }
});

test('_cms_users select rejects password_hash even when select is not null', async () => {
  const { hooks } = await setup();
  const query = selectQuery({
    select: ['username'],
    filter: { kind: 'cmp', column: 'password_hash', op: '==', value: 'x' },
  });
  await expectHttpError(
    hooks.beforeQuery!(beforeCtx({ action: 'select', table: '_cms_users', query })),
    400,
    'VALIDATION',
  );
});

// ---------------------------------------------------------------------------
// _cms_users insert / update: password_hash & virtual password
// ---------------------------------------------------------------------------

test('_cms_users insert/update rejects a direct password_hash value', async () => {
  const { hooks } = await setup();

  for (const action of ['insert', 'update'] as const) {
    for (const values of [
      { username: 'alice', password_hash: 'x' },
      { username: 'alice', PASSWORD_HASH: 'x' },
    ]) {
      await expectHttpError(
        hooks.beforeQuery!(
          beforeCtx({
            action,
            table: '_cms_users',
            values,
            pk: action === 'update' ? 'alice' : null,
          }),
        ),
        400,
        'VALIDATION',
      );
    }
  }
});

test('_cms_users insert hashes virtual password into password_hash', async () => {
  const { sql, hooks } = await setup();
  const values: Record<string, unknown> = {
    username: 'alice',
    email: 'alice@example.com',
    password: 'password123',
    role: '',
  };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'insert', table: '_cms_users', values }),
  );

  assert.equal('password' in values, false);
  assert.equal(typeof values.password_hash, 'string');
  assert.match(values.password_hash as string, /^pbkdf2-sha256\$100000\$/);
  assert.equal(values.role, '');

  const row = await insertRow(sql, '_cms_users', values);
  assert.equal(row.username, 'alice');
  const stored = row.password_hash;
  assert.equal(typeof stored, 'string');
  assert.equal(await verifyPassword('password123', stored as string), true);
  assert.equal(await verifyPassword('wrong-password', stored as string), false);
});

test('_cms_users update hashes a new virtual password and leaves hash untouched otherwise', async () => {
  const { sql, hooks } = await setup();
  const initialHash = await hashPassword('password123');
  await sql.run(
    'INSERT INTO _cms_users (username, email, password_hash, role) VALUES (?, ?, ?, ?)',
    ['alice', 'alice@example.com', initialHash, ''],
  );

  const values: Record<string, unknown> = { password: 'newpassword' };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'update', table: '_cms_users', values, pk: 'alice' }),
  );
  assert.equal('password' in values, false);
  assert.match(values.password_hash as string, /^pbkdf2-sha256\$100000\$/);

  const updated = await updateRow(sql, '_cms_users', 'alice', values);
  assert.equal(await verifyPassword('newpassword', updated.password_hash as string), true);
  assert.equal(await verifyPassword('password123', updated.password_hash as string), false);

  // Email-only update does not touch the hash.
  const emailValues: Record<string, unknown> = { email: 'new@example.com' };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'update', table: '_cms_users', values: emailValues, pk: 'alice' }),
  );
  assert.equal('password_hash' in emailValues, false);
  const row2 = await updateRow(sql, '_cms_users', 'alice', emailValues);
  assert.equal(row2.email, 'new@example.com');
  assert.equal(row2.password_hash, updated.password_hash);
});

test('_cms_users virtual password must be a string of at least 8 characters', async () => {
  const { hooks } = await setup();
  for (const password of ['', 'short', '1234567', 12345678, null, undefined, {}]) {
    for (const action of ['insert', 'update'] as const) {
      const values: Record<string, unknown> = { username: 'alice', password };
      await expectHttpError(
        hooks.beforeQuery!(
          beforeCtx({
            action,
            table: '_cms_users',
            values,
            pk: action === 'update' ? 'alice' : null,
          }),
        ),
        400,
        'VALIDATION',
      );
    }
  }
});

// ---------------------------------------------------------------------------
// _cms_users insert / update: field validation
// ---------------------------------------------------------------------------

test('_cms_users insert requires a valid username; update validates present username', async () => {
  const { hooks } = await setup();
  const invalidUsernames: unknown[] = [
    undefined,
    '',
    'bad name',
    'a'.repeat(65),
    'bad@name',
    '.',
    '..',
    42,
    null,
  ];
  for (const username of invalidUsernames) {
    const values: Record<string, unknown> = { password: 'password123' };
    if (username !== undefined) values.username = username;
    await expectHttpError(
      hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_users', values })),
      400,
      'VALIDATION',
    );
  }

  const okValues: Record<string, unknown> = { username: 'user_1.name-2', password: 'password123' };
  await hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_users', values: okValues }));
  assert.equal(okValues.username, 'user_1.name-2');

  const badUpdate: Record<string, unknown> = { username: 'bad name' };
  await expectHttpError(
    hooks.beforeQuery!(
      beforeCtx({ action: 'update', table: '_cms_users', values: badUpdate, pk: 'alice' }),
    ),
    400,
    'VALIDATION',
  );

  // Dot-segment usernames are rejected on update as well; other names with
  // dots remain valid.
  for (const username of ['.', '..']) {
    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({ action: 'update', table: '_cms_users', values: { username }, pk: 'alice' }),
      ),
      400,
      'VALIDATION',
    );
  }
  const dottedUpdate: Record<string, unknown> = { username: 'a.b' };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'update', table: '_cms_users', values: dottedUpdate, pk: 'alice' }),
  );
  assert.equal(dottedUpdate.username, 'a.b');
});

test('_cms_users email validation and empty-string normalization', async () => {
  const { sql, hooks } = await setup();

  const emptyEmail: Record<string, unknown> = {
    username: 'alice',
    email: '',
    password: 'password123',
  };
  await hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_users', values: emptyEmail }));
  assert.equal(emptyEmail.email, null);
  const row = await insertRow(sql, '_cms_users', emptyEmail);
  assert.equal(row.email, null);

  const nullEmail: Record<string, unknown> = {
    username: 'bob',
    email: null,
    password: 'password123',
  };
  await hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_users', values: nullEmail }));
  assert.equal(nullEmail.email, null);

  for (const email of ['not-an-email', 'a@b', 'a b@c.com', '@x.com', 'a@.com', 42, []]) {
    const values: Record<string, unknown> = {
      username: 'carol',
      email,
      password: 'password123',
    };
    await expectHttpError(
      hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_users', values })),
      400,
      'VALIDATION',
    );
    const updateValues: Record<string, unknown> = { email };
    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({ action: 'update', table: '_cms_users', values: updateValues, pk: 'alice' }),
      ),
      400,
      'VALIDATION',
    );
  }

  // '' normalizes to null on update too.
  const updateEmail: Record<string, unknown> = { email: '' };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'update', table: '_cms_users', values: updateEmail, pk: 'alice' }),
  );
  assert.equal(updateEmail.email, null);
});

test('_cms_users role FK validation and default public role on insert', async () => {
  const { sql, hooks } = await setup();
  await sql.run(
    'INSERT INTO _cms_roles (name, table_permissions, folder_permissions) VALUES (?, NULL, NULL)',
    ['editor'],
  );

  // Absent role defaults to ''.
  const defaulted: Record<string, unknown> = { username: 'alice', password: 'password123' };
  await hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_users', values: defaulted }));
  assert.equal(defaulted.role, '');
  assert.equal(defaulted.password_hash !== undefined, true);

  // Explicit existing role passes.
  const explicit: Record<string, unknown> = {
    username: 'bob',
    role: 'editor',
    password: 'password123',
  };
  await hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_users', values: explicit }));
  assert.equal(explicit.role, 'editor');

  // Unknown role is rejected on insert/update.
  for (const action of ['insert', 'update'] as const) {
    const values: Record<string, unknown> = {
      username: action === 'insert' ? 'carol' : undefined,
      role: 'ghost',
      password: 'password123',
    };
    if (action === 'update') delete values.username;
    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({
          action,
          table: '_cms_users',
          values,
          pk: action === 'update' ? 'alice' : null,
        }),
      ),
      400,
      'VALIDATION',
    );
  }

  // Non-string role is rejected.
  for (const role of [42, null, true]) {
    const values: Record<string, unknown> = { username: 'dave', role };
    await expectHttpError(
      hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_users', values })),
      400,
      'VALIDATION',
    );
  }

  // Existing role on update passes.
  const updateRole: Record<string, unknown> = { role: 'editor' };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'update', table: '_cms_users', values: updateRole, pk: 'alice' }),
  );
  assert.equal(updateRole.role, 'editor');
});

// ---------------------------------------------------------------------------
// _cms_users onCreateUser hook
// ---------------------------------------------------------------------------

test('_cms_users insert calls onCreateUser with normalized user and request', async () => {
  const { sql } = await setup();
  await sql.run(
    'INSERT INTO _cms_roles (name, table_permissions, folder_permissions) VALUES (?, NULL, NULL)',
    ['editor'],
  );
  const request = new Request('http://localhost/admin/items/_cms_users', { method: 'POST' });
  const seen: { value: CreateUserHookCtx | null } = { value: null };
  const hooks = createSystemHooks({
    sql,
    adminRole: 'admin',
    hooks: {
      onCreateUser: (ctx) => {
        seen.value = ctx;
        return { role: 'editor' };
      },
    },
  });

  const values: Record<string, unknown> = {
    username: 'alice',
    email: '',
    password: 'password123',
  };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'insert', table: '_cms_users', values, request }),
  );

  const ctxSeen = seen.value;
  assert.ok(ctxSeen);
  assert.equal(ctxSeen.request, request);
  assert.deepEqual(ctxSeen.user, { username: 'alice', email: null, role: '' });
  assert.equal(values.role, 'editor');
});

test('_cms_users insert without hook override keeps explicit or default role', async () => {
  let calls = 0;
  const { sql, hooks } = await setup({
    onCreateUser: () => {
      calls++;
    },
  });
  await sql.run(
    "INSERT INTO _cms_roles (name, table_permissions, folder_permissions) VALUES ('editor', NULL, NULL)",
  );

  const values: Record<string, unknown> = {
    username: 'alice',
    role: 'editor',
    password: 'password123',
  };
  await hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_users', values }));
  assert.equal(calls, 1);
  assert.equal(values.role, 'editor');

  const defaults: Record<string, unknown> = { username: 'bob', password: 'password123' };
  await hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_users', values: defaults }));
  assert.equal(calls, 2);
  assert.equal(defaults.role, '');

  // Updates never invoke onCreateUser.
  const updateValues: Record<string, unknown> = { email: 'bob@example.com' };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'update', table: '_cms_users', values: updateValues, pk: 'bob' }),
  );
  assert.equal(calls, 2);
});

test('_cms_users onCreateUser override must be an existing role; hook errors propagate', async () => {
  const unknown = await setup();
  const hooksUnknown = createSystemHooks({
    sql: unknown.sql,
    adminRole: 'admin',
    hooks: { onCreateUser: () => ({ role: 'ghost' }) },
  });
  const values1: Record<string, unknown> = { username: 'alice', password: 'password123' };
  await expectHttpError(
    hooksUnknown.beforeQuery!(
      beforeCtx({ action: 'insert', table: '_cms_users', values: values1 }),
    ),
    400,
    'VALIDATION',
  );

  const hooksBadType = createSystemHooks({
    sql: unknown.sql,
    adminRole: 'admin',
    hooks: { onCreateUser: () => ({ role: 7 as unknown as string }) },
  });
  const values2: Record<string, unknown> = { username: 'alice', password: 'password123' };
  await expectHttpError(
    hooksBadType.beforeQuery!(
      beforeCtx({ action: 'insert', table: '_cms_users', values: values2 }),
    ),
    400,
    'VALIDATION',
  );

  const hooksDeny = createSystemHooks({
    sql: unknown.sql,
    adminRole: 'admin',
    hooks: {
      onCreateUser: () => {
        throw new HttpError(403, 'FORBIDDEN', 'user creation denied');
      },
    },
  });
  const values3: Record<string, unknown> = { username: 'alice', password: 'password123' };
  await expectHttpError(
    hooksDeny.beforeQuery!(
      beforeCtx({ action: 'insert', table: '_cms_users', values: values3 }),
    ),
    403,
    'FORBIDDEN',
  );
});

// ---------------------------------------------------------------------------
// _cms_users delete: no last-admin guard
// ---------------------------------------------------------------------------

test('_cms_users delete allows deleting the last admin user', async () => {
  const { sql, hooks } = await setup();
  await sql.run(
    "INSERT INTO _cms_users (username, email, password_hash, role) VALUES ('root', NULL, 'x', 'admin')",
  );

  // Deleting the only adminRole user is allowed by hooks.
  await hooks.beforeQuery!(
    beforeCtx({ action: 'delete', table: '_cms_users', pk: 'root' }),
  );

  // Non-admin users and missing users delete freely.
  await sql.run(
    "INSERT INTO _cms_users (username, email, password_hash, role) VALUES ('bob', NULL, 'x', '')",
  );
  await hooks.beforeQuery!(beforeCtx({ action: 'delete', table: '_cms_users', pk: 'bob' }));
  await hooks.beforeQuery!(beforeCtx({ action: 'delete', table: '_cms_users', pk: 'missing' }));
});

// ---------------------------------------------------------------------------
// afterRead strip
// ---------------------------------------------------------------------------

test('_cms_users afterRead strips password_hash from every row', async () => {
  const { hooks } = await setup();
  const rows: Row[] = [
    { username: 'a', email: 'a@example.com', password_hash: 'h1', role: '' },
    { username: 'b', password_hash: 'h2' },
    { username: 'c', role: 'admin' },
  ];
  const ctx: AfterReadCtx = { action: 'select', table: '_cms_users', rows, caller };
  await hooks.afterRead!(ctx);

  assert.deepEqual(rows, [
    { username: 'a', email: 'a@example.com', role: '' },
    { username: 'b' },
    { username: 'c', role: 'admin' },
  ]);
  for (const row of rows) {
    assert.equal('password_hash' in row, false);
  }

  // Other tables are untouched.
  const otherRows: Row[] = [{ id: 1, password_hash: 'user-owned' }];
  await hooks.afterRead!({
    action: 'select',
    table: 'posts',
    rows: otherRows,
    caller,
  });
  assert.deepEqual(otherRows, [{ id: 1, password_hash: 'user-owned' }]);
});

test('_cms_users afterWrite strips password_hash from insert and update results', async () => {
  const { hooks } = await setup();

  for (const action of ['insert', 'update'] as const) {
    const result: Row = {
      username: 'alice',
      email: 'alice@example.com',
      password_hash: 'secret-hash',
      role: '',
      created_at: '2026-01-01 00:00:00',
    };
    const ctx: AfterWriteCtx = { action, table: '_cms_users', result, caller };
    const returned = await hooks.afterWrite!(ctx);
    assert.deepEqual(returned, {
      username: 'alice',
      email: 'alice@example.com',
      role: '',
      created_at: '2026-01-01 00:00:00',
    });
    assert.equal('password_hash' in result, false);
    assert.equal(returned, result);
  }
});

test('_cms_users afterWrite handles null results and passes other tables through', async () => {
  const { hooks } = await setup();

  // Delete (or missing update row) yields a null result.
  const deleteCtx: AfterWriteCtx = { action: 'delete', table: '_cms_users', result: null, caller };
  assert.equal(await hooks.afterWrite!(deleteCtx), null);

  // Other tables keep any column named password_hash untouched.
  const otherResult: Row = { id: 1, password_hash: 'user-owned' };
  const otherCtx: AfterWriteCtx = {
    action: 'insert',
    table: 'posts',
    result: otherResult,
    caller,
  };
  const otherReturned = await hooks.afterWrite!(otherCtx);
  assert.equal(otherReturned, otherResult);
  assert.deepEqual(otherReturned, { id: 1, password_hash: 'user-owned' });
});

// ---------------------------------------------------------------------------
// _cms_roles insert / update: name + permission canonicalization
// ---------------------------------------------------------------------------

test('_cms_roles insert validates role names', async () => {
  const { hooks } = await setup();
  for (const name of [undefined, 'bad name', 'a'.repeat(65), 'bad/role', '.', '..', 42, null, {}]) {
    const values: Record<string, unknown> = {};
    if (name !== undefined) values.name = name;
    await expectHttpError(
      hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_roles', values })),
      400,
      'VALIDATION',
    );
  }

  for (const name of ['', 'editor', 'user_1.name-2', 'a.b', 'a'.repeat(64)]) {
    const values: Record<string, unknown> = { name };
    await hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_roles', values }));
    assert.equal(values.name, name);
  }
});

test('_cms_roles update/delete/pk reject dot-segment names', async () => {
  const { hooks } = await setup();

  for (const pk of ['.', '..']) {
    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({ action: 'update', table: '_cms_roles', values: { panel_access: 0 }, pk }),
      ),
      400,
      'VALIDATION',
    );
    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({ action: 'update', table: '_cms_roles', values: { name: '.' }, pk: 'editor' }),
      ),
      400,
      'VALIDATION',
    );
    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({ action: 'update', table: '_cms_roles', values: { name: '..' }, pk: 'editor' }),
      ),
      400,
      'VALIDATION',
    );
    await expectHttpError(
      hooks.beforeQuery!(beforeCtx({ action: 'delete', table: '_cms_roles', pk })),
      400,
      'VALIDATION',
    );
  }

  // Other dotted names (and empty public-role pk) remain valid.
  const rename: Record<string, unknown> = { name: 'a.b' };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'update', table: '_cms_roles', values: rename, pk: 'editor' }),
  );
  assert.equal(rename.name, 'a.b');
  const publicPanelZero: Record<string, unknown> = { panel_access: 0 };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'update', table: '_cms_roles', values: publicPanelZero, pk: '' }),
  );
  assert.equal(publicPanelZero.panel_access, 0);
});

test('_cms_roles insert canonicalizes permission objects and JSON strings', async () => {
  const { hooks } = await setup();

  const values: Record<string, unknown> = {
    name: 'editor',
    table_permissions: {
      posts: ['read', 'write', 'bogus'],
      x: ['delete', 'read', 'read'],
      y: 'read',
    },
    folder_permissions: {
      'media/': ['read'],
      '*': ['read', 'bogus'],
      broken: ['nope'],
    },
  };
  await hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_roles', values }));
  assert.equal(values.table_permissions, '{"posts":["read","write"],"x":["delete","read"]}');
  assert.equal(values.folder_permissions, '{"media/":["read"],"*":["read"],"broken":[]}');

  const stringValues: Record<string, unknown> = {
    name: 'author',
    table_permissions: '{ "posts" : [ "read" ] }',
    folder_permissions: '{"media/":["read","write"],"*":["read"]}',
  };
  await hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_roles', values: stringValues }));
  assert.equal(stringValues.table_permissions, '{"posts":["read"]}');
  assert.equal(stringValues.folder_permissions, '{"media/":["read","write"],"*":["read"]}');
});

test('_cms_roles insert preserves null permissions and validates other shapes', async () => {
  const { hooks } = await setup();

  const nulls: Record<string, unknown> = {
    name: 'nobody',
    table_permissions: null,
    folder_permissions: null,
  };
  await hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_roles', values: nulls }));
  assert.equal(nulls.table_permissions, null);
  assert.equal(nulls.folder_permissions, null);

  const empty: Record<string, unknown> = {
    name: 'empty',
    table_permissions: {},
    folder_permissions: '{}',
  };
  await hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_roles', values: empty }));
  assert.equal(empty.table_permissions, '{}');
  assert.equal(empty.folder_permissions, '{}');

  const badValues: unknown[] = ['{bad', '[]', 'null', '"str"', '42', 42, true, [], ['read']];
  for (const bad of badValues) {
    for (const column of ['table_permissions', 'folder_permissions'] as const) {
      const values: Record<string, unknown> = { name: 'editor', [column]: bad };
      await expectHttpError(
        hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_roles', values })),
        400,
        'VALIDATION',
      );
    }
  }
});

test('_cms_roles update canonicalizes only provided permission columns', async () => {
  const { sql, hooks } = await setup();
  await sql.run(
    "INSERT INTO _cms_roles (name, table_permissions, folder_permissions) VALUES ('editor', '{\"posts\":[\"read\"]}', '{\"media/\":[\"read\"]}')",
  );

  const values: Record<string, unknown> = {
    table_permissions: { posts: ['read', 'write'], junk: ['nope'] },
  };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'update', table: '_cms_roles', values, pk: 'editor' }),
  );
  assert.equal(values.table_permissions, '{"posts":["read","write"],"junk":[]}');
  assert.equal('folder_permissions' in values, false);

  const stringValues: Record<string, unknown> = { folder_permissions: '{"media/":["read","delete"]}' };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'update', table: '_cms_roles', values: stringValues, pk: 'editor' }),
  );
  assert.equal(stringValues.folder_permissions, '{"media/":["read","delete"]}');

  const nullValues: Record<string, unknown> = { table_permissions: null };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'update', table: '_cms_roles', values: nullValues, pk: 'editor' }),
  );
  assert.equal(nullValues.table_permissions, null);

  const badValues: Record<string, unknown> = { folder_permissions: '{bad' };
  await expectHttpError(
    hooks.beforeQuery!(
      beforeCtx({ action: 'update', table: '_cms_roles', values: badValues, pk: 'editor' }),
    ),
    400,
    'VALIDATION',
  );
});

test('_cms_roles insert/update canonicalizes panel_access and rejects invalid values', async () => {
  const { hooks } = await setup();

  const valid: Array<[unknown, 0 | 1]> = [
    [0, 0],
    [1, 1],
    [true, 1],
    [false, 0],
    ['0', 0],
    ['1', 1],
  ];
  for (const [raw, expected] of valid) {
    const insertValues: Record<string, unknown> = { name: 'editor', panel_access: raw };
    await hooks.beforeQuery!(
      beforeCtx({ action: 'insert', table: '_cms_roles', values: insertValues }),
    );
    assert.equal(insertValues.panel_access, expected);

    const updateValues: Record<string, unknown> = { panel_access: raw };
    await hooks.beforeQuery!(
      beforeCtx({ action: 'update', table: '_cms_roles', values: updateValues, pk: 'editor' }),
    );
    assert.equal(updateValues.panel_access, expected);
  }

  // Column matching is case-insensitive and canonicalized to panel_access.
  const cased: Record<string, unknown> = { name: 'editor', PANEL_ACCESS: '1' };
  await hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_roles', values: cased }));
  assert.equal(cased.panel_access, 1);
  assert.equal('PANEL_ACCESS' in cased, false);

  // Absent on insert stays absent (DB default applies).
  const absent: Record<string, unknown> = { name: 'editor' };
  await hooks.beforeQuery!(beforeCtx({ action: 'insert', table: '_cms_roles', values: absent }));
  assert.equal('panel_access' in absent, false);

  const invalidValues: unknown[] = [
    null,
    undefined,
    2,
    -1,
    1.5,
    'true',
    '2',
    '',
    ' 1',
    {},
    [],
    Number.NaN,
  ];
  for (const raw of invalidValues) {
    const insertValues: Record<string, unknown> = { name: 'editor', panel_access: raw };
    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({ action: 'insert', table: '_cms_roles', values: insertValues }),
      ),
      400,
      'VALIDATION',
    );
    const updateValues: Record<string, unknown> = { panel_access: raw };
    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({ action: 'update', table: '_cms_roles', values: updateValues, pk: 'editor' }),
      ),
      400,
      'VALIDATION',
    );
  }
});

test('_cms_roles rejects panel access for the public role', async () => {
  const { hooks } = await setup();
  const publicErr = (err: unknown): boolean => {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, 400);
    assert.equal(err.code, 'VALIDATION');
    assert.equal(err.message, 'public role cannot have panel access');
    return true;
  };

  for (const raw of [1, true, '1']) {
    const insertValues: Record<string, unknown> = { name: '', panel_access: raw };
    await assert.rejects(
      async () => {
        await hooks.beforeQuery!(
          beforeCtx({ action: 'insert', table: '_cms_roles', values: insertValues }),
        );
      },
      publicErr,
    );
    const updateValues: Record<string, unknown> = { panel_access: raw };
    await assert.rejects(
      async () => {
        await hooks.beforeQuery!(
          beforeCtx({ action: 'update', table: '_cms_roles', values: updateValues, pk: '' }),
        );
      },
      publicErr,
    );
  }

  // Public role with panel_access 0 / false / '0' is allowed.
  for (const raw of [0, false, '0']) {
    const insertValues: Record<string, unknown> = { name: '', panel_access: raw };
    await hooks.beforeQuery!(
      beforeCtx({ action: 'insert', table: '_cms_roles', values: insertValues }),
    );
    assert.equal(insertValues.panel_access, 0);
    const updateValues: Record<string, unknown> = { panel_access: raw };
    await hooks.beforeQuery!(
      beforeCtx({ action: 'update', table: '_cms_roles', values: updateValues, pk: '' }),
    );
    assert.equal(updateValues.panel_access, 0);
  }

  // Public role without panel_access on insert is allowed (DB default 0).
  const absentPublic: Record<string, unknown> = { name: '' };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'insert', table: '_cms_roles', values: absentPublic }),
  );
  assert.equal('panel_access' in absentPublic, false);

  // Non-public roles may have panel access.
  const adminValues: Record<string, unknown> = { panel_access: 1 };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'update', table: '_cms_roles', values: adminValues, pk: 'admin' }),
  );
  assert.equal(adminValues.panel_access, 1);
});

// ---------------------------------------------------------------------------
// _cms_roles update: no admin lockout guard
// ---------------------------------------------------------------------------

test('_cms_roles update allows stripping adminRole wildcard permissions', async () => {
  const { sql, hooks } = await setup();

  // Removing '*' from adminRole permissions is allowed and canonicalized.
  const strippedTables: Record<string, unknown> = {
    table_permissions: { posts: ['read'] },
  };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'update', table: '_cms_roles', values: strippedTables, pk: 'admin' }),
  );
  assert.equal(strippedTables.table_permissions, '{"posts":["read"]}');

  // Null and partial wildcard permissions are allowed as well.
  const nulled: Record<string, unknown> = { table_permissions: null, folder_permissions: null };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'update', table: '_cms_roles', values: nulled, pk: 'admin' }),
  );
  assert.equal(nulled.table_permissions, null);
  assert.equal(nulled.folder_permissions, null);

  const partial: Record<string, unknown> = {
    table_permissions: { '*': ['delete', 'read'] },
    folder_permissions: { '*': ['read'], extra: ['read', 'bogus'] },
  };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'update', table: '_cms_roles', values: partial, pk: 'admin' }),
  );
  assert.equal(partial.table_permissions, '{"*":["delete","read"]}');
  assert.equal(partial.folder_permissions, '{"*":["read"],"extra":["read"]}');

  // Permission JSON validation/canonicalization still applies.
  const invalidJson: Record<string, unknown> = { folder_permissions: '{bad' };
  await expectHttpError(
    hooks.beforeQuery!(
      beforeCtx({ action: 'update', table: '_cms_roles', values: invalidJson, pk: 'admin' }),
    ),
    400,
    'VALIDATION',
  );

  // Unknown non-object shapes are still rejected.
  for (const bad of ['[]', '"str"', 42, ['read']]) {
    const values: Record<string, unknown> = { table_permissions: bad };
    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({ action: 'update', table: '_cms_roles', values, pk: 'admin' }),
      ),
      400,
      'VALIDATION',
    );
  }

  // Updates to other roles remain unrestricted.
  await sql.run(
    "INSERT INTO _cms_roles (name, table_permissions, folder_permissions) VALUES ('editor', '{\"*\":[\"read\",\"write\",\"delete\"]}', '{\"*\":[\"read\",\"write\",\"delete\"]}')",
  );
  const nonAdmin: Record<string, unknown> = { table_permissions: { posts: ['read'] } };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'update', table: '_cms_roles', values: nonAdmin, pk: 'editor' }),
  );
  assert.equal(nonAdmin.table_permissions, '{"posts":["read"]}');
});

// ---------------------------------------------------------------------------
// _cms_roles delete guards
// ---------------------------------------------------------------------------

test('_cms_roles delete blocks public, admin, and in-use roles', async () => {
  const { sql, hooks } = await setup();
  await sql.run(
    "INSERT INTO _cms_roles (name, table_permissions, folder_permissions) VALUES ('inuse', NULL, NULL)",
  );
  await sql.run(
    "INSERT INTO _cms_roles (name, table_permissions, folder_permissions) VALUES ('unused', NULL, NULL)",
  );
  await sql.run(
    "INSERT INTO _cms_users (username, email, password_hash, role) VALUES ('u1', NULL, 'x', 'inuse')",
  );

  await expectHttpError(
    hooks.beforeQuery!(beforeCtx({ action: 'delete', table: '_cms_roles', pk: '' })),
    409,
    'CONFLICT',
  );
  await expectHttpError(
    hooks.beforeQuery!(beforeCtx({ action: 'delete', table: '_cms_roles', pk: 'admin' })),
    409,
    'CONFLICT',
  );
  await expectHttpError(
    hooks.beforeQuery!(beforeCtx({ action: 'delete', table: '_cms_roles', pk: 'inuse' })),
    409,
    'CONFLICT',
  );

  // Unused and nonexistent roles pass through.
  await hooks.beforeQuery!(
    beforeCtx({ action: 'delete', table: '_cms_roles', pk: 'unused' }),
  );
  await hooks.beforeQuery!(
    beforeCtx({ action: 'delete', table: '_cms_roles', pk: 'does-not-exist' }),
  );
});

// ---------------------------------------------------------------------------
// Unrelated tables pass through untouched
// ---------------------------------------------------------------------------

test('hooks ignore tables other than system tables', async () => {
  const { hooks } = await setup();
  const values: Record<string, unknown> = { password_hash: 'user-owned', name: 'bad name' };
  await hooks.beforeQuery!(
    beforeCtx({ action: 'insert', table: 'posts', values }),
  );
  assert.deepEqual(values, { password_hash: 'user-owned', name: 'bad name' });

  const query = selectQuery({
    select: ['password_hash'],
    filter: { kind: 'cmp', column: 'password_hash', op: '==', value: 'x' },
    sort: [{ column: 'password_hash', direction: 'desc' }],
  });
  await hooks.beforeQuery!(beforeCtx({ action: 'select', table: 'posts', query }));
  assert.deepEqual(query.select, ['password_hash']);
});

// ---------------------------------------------------------------------------
// Case-insensitive system-table matching
// ---------------------------------------------------------------------------

test('system hooks match _cms_users case-insensitively for select rules', async () => {
  const { hooks } = await setup();
  for (const table of ['_CMS_USERS', '_cms_Users', '_Cms_Users']) {
    const query = selectQuery({ select: null });
    const ctx = beforeCtx({ action: 'select', table, query });
    await hooks.beforeQuery!(ctx);
    assert.deepEqual(query.select, ['username', 'email', 'role', 'created_at']);
    assert.equal(ctx.table, table);

    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({
          action: 'select',
          table,
          query: selectQuery({ select: ['password_hash'] }),
        }),
      ),
      400,
      'VALIDATION',
    );

    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({
          action: 'select',
          table,
          query: selectQuery({ sort: [{ column: 'PASSWORD_HASH', direction: 'asc' }] }),
        }),
      ),
      400,
      'VALIDATION',
    );

    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({
          action: 'select',
          table,
          query: selectQuery({
            filter: { kind: 'cmp', column: 'password_hash', op: '==', value: 'x' },
          }),
        }),
      ),
      400,
      'VALIDATION',
    );
  }
});

test('system hooks match _cms_users case-insensitively for write rules', async () => {
  const { hooks } = await setup();
  for (const table of ['_CMS_USERS', '_cms_Users']) {
    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({
          action: 'insert',
          table,
          values: { username: 'alice', password: 'password123', password_hash: 'x' },
        }),
      ),
      400,
      'VALIDATION',
    );

    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({
          action: 'update',
          table,
          values: { password_hash: 'x' },
          pk: 'alice',
        }),
      ),
      400,
      'VALIDATION',
    );

    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({
          action: 'insert',
          table,
          values: { username: 'alice', password: 'short' },
        }),
      ),
      400,
      'VALIDATION',
    );

    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({
          action: 'insert',
          table,
          values: { username: 'alice', password: 'password123', role: 'ghost' },
        }),
      ),
      400,
      'VALIDATION',
    );

    const values: Record<string, unknown> = {
      username: 'alice',
      email: '',
      password: 'password123',
      role: '',
    };
    await hooks.beforeQuery!(beforeCtx({ action: 'insert', table, values }));
    assert.equal(values.email, null);
    assert.equal('password' in values, false);
    assert.equal(typeof values.password_hash, 'string');
    assert.equal(await verifyPassword('password123', values.password_hash as string), true);

    const update: Record<string, unknown> = {
      password: 'another-password',
      role: 'admin',
    };
    await hooks.beforeQuery!(
      beforeCtx({ action: 'update', table, values: update, pk: 'alice' }),
    );
    assert.equal('password' in update, false);
    assert.equal(typeof update.password_hash, 'string');
    assert.equal(
      await verifyPassword('another-password', update.password_hash as string),
      true,
    );
  }
});

test('system hooks match _cms_users case-insensitively for afterRead/afterWrite', async () => {
  const { hooks } = await setup();
  for (const table of ['_CMS_USERS', '_cms_Users']) {
    const rows: Row[] = [
      { username: 'a', password_hash: 'h1', role: 'admin' },
      { username: 'b', password_hash: 'h2' },
    ];
    const readCtx: AfterReadCtx = { action: 'select', table, rows, caller };
    await hooks.afterRead!(readCtx);
    assert.deepEqual(rows, [{ username: 'a', role: 'admin' }, { username: 'b' }]);

    const result: Row = { username: 'a', password_hash: 'h1', role: 'admin' };
    const writeCtx: AfterWriteCtx = { action: 'update', table, result, caller };
    const returned = await hooks.afterWrite!(writeCtx);
    assert.equal(returned, result);
    assert.deepEqual(returned, { username: 'a', role: 'admin' });
    assert.equal('password_hash' in result, false);
  }
});

test('system hooks match _cms_roles case-insensitively for validation and delete guards', async () => {
  const { sql, hooks } = await setup();
  await sql.run(
    "INSERT INTO _cms_roles (name, table_permissions, folder_permissions) VALUES ('inuse', NULL, NULL)",
  );
  await sql.run(
    "INSERT INTO _cms_users (username, email, password_hash, role) VALUES ('u1', NULL, 'x', 'inuse')",
  );

  for (const table of ['_CMS_ROLES', '_cms_Roles']) {
    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({ action: 'insert', table, values: { name: 'bad name' } }),
      ),
      400,
      'VALIDATION',
    );

    const insertValues: Record<string, unknown> = {
      name: 'editor2',
      table_permissions: { '*': ['read', 'bogus'] },
    };
    await hooks.beforeQuery!(beforeCtx({ action: 'insert', table, values: insertValues }));
    assert.equal(insertValues.table_permissions, '{"*":["read"]}');

    await expectHttpError(
      hooks.beforeQuery!(
        beforeCtx({
          action: 'update',
          table,
          values: { table_permissions: '{bad' },
          pk: 'admin',
        }),
      ),
      400,
      'VALIDATION',
    );

    const updateValues: Record<string, unknown> = {
      folder_permissions: { 'media/': ['read', 'write'] },
    };
    await hooks.beforeQuery!(
      beforeCtx({ action: 'update', table, values: updateValues, pk: 'admin' }),
    );
    assert.equal(updateValues.folder_permissions, '{"media/":["read","write"]}');

    // Role pk values are case-sensitive data; guards compare them exactly.
    for (const pk of ['', 'admin', 'inuse']) {
      await expectHttpError(
        hooks.beforeQuery!(beforeCtx({ action: 'delete', table, pk })),
        409,
        'CONFLICT',
      );
    }
    await hooks.beforeQuery!(beforeCtx({ action: 'delete', table, pk: 'unused' }));
  }
});
