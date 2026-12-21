import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb, makeCaller, fullPermissions } from './helpers/index.ts';
import { HttpError } from '../src/errors.ts';
import type {
  Caller,
  Hook,
  HookEvent,
  HookEventInput,
  HookEventResult,
  Row,
  SelectQuery,
  SqlDriver,
  UserRow,
} from '../src/types.ts';
import type { RowsService } from '../src/core/rows-service.ts';
import type { FileService } from '../src/files/service.ts';
import type { SchemaService } from '../src/core/schema/service.ts';
import { createVersionRegistry } from '../src/core/versions.ts';
import { compileInsert, compileSelect, compileUpdate } from '../src/core/query/compile.ts';
import { createAuthSystem } from '../src/auth/system.ts';
import { createSystemHooks, HIDDEN_COLUMNS } from '../src/auth/system-hooks.ts';
import { hashPassword, verifyPassword } from '../src/auth/password.ts';
import { createHookRegistry } from '../src/core/hooks.ts';
import { createRowsService } from '../src/core/rows-service.ts';
import { createSchemaService } from '../src/core/schema/service.ts';

const caller = makeCaller('admin', fullPermissions());

async function setup() {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const auth = createAuthSystem({ sql, versions, adminRole: 'admin' });
  await auth.migrate();
  const hooks = createSystemHooks({ sql, adminRole: 'admin' });
  return { sql, versions, hooks };
}

function selectQuery(overrides: Partial<SelectQuery> = {}): SelectQuery {
  return { filter: null, select: null, sort: [], limit: 50, offset: 0, ...overrides };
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

// The system hooks only need `sql` and mutate ctx.input / ctx.result. Service
// handles are still present on hook contexts, as in normal dispatch.
const stubRows = {} as RowsService;
const stubFiles = {} as FileService;
const stubSchema = {} as SchemaService;

type LooseHook = {
  event: string;
  match?: (ctx: unknown) => boolean;
  before?: (ctx: unknown) => Promise<void> | void;
  after?: (ctx: unknown) => Promise<void> | void;
  error?: (ctx: unknown) => Promise<void> | void;
};

function matchesEvent(pattern: string, event: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('.*')) return event.startsWith(pattern.slice(0, -2) + '.');
  return pattern === event;
}

function matchingHooks(
  hooks: Hook[],
  event: string,
  input: unknown,
  meta: { caller: Caller; request?: Request },
): LooseHook[] {
  return (hooks as unknown as LooseHook[]).filter((hook) => {
    if (!matchesEvent(hook.event, event)) return false;
    if (hook.match === undefined) return true;
    return hook.match({ event, ...meta, input });
  });
}

async function runBefore<E extends HookEvent>(
  hooks: Hook[],
  event: E,
  input: HookEventInput<E>,
  base: { caller?: Caller; request?: Request } = {},
): Promise<void> {
  const meta = { caller, ...base };
  for (const hook of matchingHooks(hooks, event, input, meta)) {
    if (hook.before === undefined) continue;
    await hook.before({
      event,
      ...meta,
      input,
      rows: stubRows,
      files: stubFiles,
      schema: stubSchema,
    });
  }
}

async function runAfter<E extends HookEvent>(
  hooks: Hook[],
  event: E,
  input: HookEventInput<E>,
  result: HookEventResult<E>,
  base: { caller?: Caller; request?: Request } = {},
): Promise<HookEventResult<E>> {
  const meta = { caller, ...base };
  const matched = matchingHooks(hooks, event, input, meta);
  let current = result;
  // Dispatcher after hooks run in reverse registration order on shared result.
  for (let i = matched.length - 1; i >= 0; i--) {
    const hook = matched[i]!;
    if (hook.after === undefined) continue;
    const ctx = {
      event,
      ...meta,
      input,
      result: current,
      rows: stubRows,
      files: stubFiles,
      schema: stubSchema,
    };
    await hook.after(ctx);
    current = ctx.result as HookEventResult<E>;
  }
  return current;
}

type RowHookCall = {
  event: 'rows.select' | 'rows.insert' | 'rows.update' | 'rows.delete';
  table: string;
  query?: SelectQuery;
  values?: Row;
  pk?: unknown;
  caller?: Caller;
  request?: Request;
};

// Test helper matching the generalized rows.* event inputs. Finds the matching
// system hook(s) in the returned Hook[] and invokes `before` directly with a
// BeforeCtx-shaped object.
async function beforeRows(hooks: Hook[], call: RowHookCall): Promise<void> {
  const base = {
    ...(call.caller !== undefined ? { caller: call.caller } : {}),
    ...(call.request !== undefined ? { request: call.request } : {}),
  };
  switch (call.event) {
    case 'rows.select':
      await runBefore(hooks, call.event, { table: call.table, query: call.query! }, base);
      break;
    case 'rows.insert':
      await runBefore(hooks, call.event, { table: call.table, values: call.values! }, base);
      break;
    case 'rows.update':
      await runBefore(
        hooks,
        call.event,
        { table: call.table, pk: call.pk, values: call.values! },
        base,
      );
      break;
    case 'rows.delete':
      await runBefore(hooks, call.event, { table: call.table, pk: call.pk }, base);
      break;
  }
}

// ---------------------------------------------------------------------------
// Shape / constants
// ---------------------------------------------------------------------------

test('HIDDEN_COLUMNS and system hook array surface', () => {
  assert.deepEqual(HIDDEN_COLUMNS, { _cms_users: ['password_hash'] });
  const hooks = createSystemHooks({ sql: makeDb(), adminRole: 'admin' });
  assert.ok(Array.isArray(hooks));
  assert.deepEqual(
    hooks.map((hook) => hook.event),
    [
      'rows.select',
      'rows.insert',
      'rows.update',
      'rows.insert',
      'rows.update',
      'rows.delete',
      'auth.login',
    ],
  );
  assert.equal(typeof hooks[0]!.before, 'function');
  assert.equal(typeof hooks[0]!.after, 'function');
  assert.equal(typeof hooks[6]!.after, 'function');
  assert.equal(hooks[6]!.before, undefined);
  assert.equal(hooks[6]!.match, undefined);

  const legacy = hooks[0] as unknown as Record<string, unknown>;
  for (const key of [
    'hooks',
    'beforeQuery',
    'afterRead',
    'afterWrite',
    'onCreateUser',
    'onLogin',
    'authenticate',
  ]) {
    assert.equal(key in legacy, false);
  }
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
  await beforeRows(hooks, { event: 'rows.select', table: '_cms_users', query });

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
  await beforeRows(hooks, ({ event: 'rows.select', table: '_cms_users', query }));
  assert.deepEqual(query.select, ['username', 'role']);
});

test('_cms_users select rejects password_hash in select, sort, and filter (case-insensitive)', async () => {
  const { hooks } = await setup();

  for (const badSelect of [['password_hash'], ['username', 'PASSWORD_HASH'], ['Password_Hash']]) {
    const query = selectQuery({ select: badSelect });
    await expectHttpError(
      beforeRows(hooks, ({ event: 'rows.select', table: '_cms_users', query })),
      400,
      'VALIDATION',
    );
  }

  for (const column of ['password_hash', 'PASSWORD_HASH']) {
    const query = selectQuery({ sort: [{ column, direction: 'asc' }] });
    await expectHttpError(
      beforeRows(hooks, ({ event: 'rows.select', table: '_cms_users', query })),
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
      beforeRows(hooks, ({ event: 'rows.select', table: '_cms_users', query })),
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
    beforeRows(hooks, ({ event: 'rows.select', table: '_cms_users', query })),
    400,
    'VALIDATION',
  );
});

// ---------------------------------------------------------------------------
// _cms_users insert / update: password_hash & virtual password
// ---------------------------------------------------------------------------

test('_cms_users insert/update rejects a direct password_hash value', async () => {
  const { hooks } = await setup();

  for (const event of ['rows.insert', 'rows.update'] as const) {
    for (const values of [
      { username: 'alice', password_hash: 'x' },
      { username: 'alice', PASSWORD_HASH: 'x' },
    ]) {
      await expectHttpError(
        beforeRows(hooks, ({
            event,
            table: '_cms_users',
            values,
            pk: event === 'rows.update' ? 'alice' : null,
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
  await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_users', values }),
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
  await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_users', values, pk: 'alice' }),
  );
  assert.equal('password' in values, false);
  assert.match(values.password_hash as string, /^pbkdf2-sha256\$100000\$/);

  const updated = await updateRow(sql, '_cms_users', 'alice', values);
  assert.equal(await verifyPassword('newpassword', updated.password_hash as string), true);
  assert.equal(await verifyPassword('password123', updated.password_hash as string), false);

  // Email-only update does not touch the hash.
  const emailValues: Record<string, unknown> = { email: 'new@example.com' };
  await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_users', values: emailValues, pk: 'alice' }),
  );
  assert.equal('password_hash' in emailValues, false);
  const row2 = await updateRow(sql, '_cms_users', 'alice', emailValues);
  assert.equal(row2.email, 'new@example.com');
  assert.equal(row2.password_hash, updated.password_hash);
});

test('_cms_users virtual password must be a string of at least 8 characters', async () => {
  const { hooks } = await setup();
  for (const password of ['', 'short', '1234567', 12345678, null, undefined, {}]) {
    for (const event of ['rows.insert', 'rows.update'] as const) {
      const values: Record<string, unknown> = { username: 'alice', password };
      await expectHttpError(
        beforeRows(hooks, ({
            event,
            table: '_cms_users',
            values,
            pk: event === 'rows.update' ? 'alice' : null,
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
      beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_users', values })),
      400,
      'VALIDATION',
    );
  }

  const okValues: Record<string, unknown> = { username: 'user_1.name-2', password: 'password123' };
  await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_users', values: okValues }));
  assert.equal(okValues.username, 'user_1.name-2');

  const badUpdate: Record<string, unknown> = { username: 'bad name' };
  await expectHttpError(
    beforeRows(hooks, ({ event: 'rows.update', table: '_cms_users', values: badUpdate, pk: 'alice' }),
    ),
    400,
    'VALIDATION',
  );

  // Dot-segment usernames are rejected on update as well; other names with
  // dots remain valid.
  for (const username of ['.', '..']) {
    await expectHttpError(
      beforeRows(hooks, ({ event: 'rows.update', table: '_cms_users', values: { username }, pk: 'alice' }),
      ),
      400,
      'VALIDATION',
    );
  }
  const dottedUpdate: Record<string, unknown> = { username: 'a.b' };
  await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_users', values: dottedUpdate, pk: 'alice' }),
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
  await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_users', values: emptyEmail }));
  assert.equal(emptyEmail.email, null);
  const row = await insertRow(sql, '_cms_users', emptyEmail);
  assert.equal(row.email, null);

  const nullEmail: Record<string, unknown> = {
    username: 'bob',
    email: null,
    password: 'password123',
  };
  await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_users', values: nullEmail }));
  assert.equal(nullEmail.email, null);

  for (const email of ['not-an-email', 'a@b', 'a b@c.com', '@x.com', 'a@.com', 42, []]) {
    const values: Record<string, unknown> = {
      username: 'carol',
      email,
      password: 'password123',
    };
    await expectHttpError(
      beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_users', values })),
      400,
      'VALIDATION',
    );
    const updateValues: Record<string, unknown> = { email };
    await expectHttpError(
      beforeRows(hooks, ({ event: 'rows.update', table: '_cms_users', values: updateValues, pk: 'alice' }),
      ),
      400,
      'VALIDATION',
    );
  }

  // '' normalizes to null on update too.
  const updateEmail: Record<string, unknown> = { email: '' };
  await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_users', values: updateEmail, pk: 'alice' }),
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
  await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_users', values: defaulted }));
  assert.equal(defaulted.role, '');
  assert.equal(defaulted.password_hash !== undefined, true);

  // Explicit existing role passes.
  const explicit: Record<string, unknown> = {
    username: 'bob',
    role: 'editor',
    password: 'password123',
  };
  await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_users', values: explicit }));
  assert.equal(explicit.role, 'editor');

  // Unknown role is rejected on insert/update.
  for (const event of ['rows.insert', 'rows.update'] as const) {
    const values: Record<string, unknown> = {
      username: event === 'rows.insert' ? 'carol' : undefined,
      role: 'ghost',
      password: 'password123',
    };
    if (event === 'rows.update') delete values.username;
    await expectHttpError(
      beforeRows(hooks, ({
          event,
          table: '_cms_users',
          values,
          pk: event === 'rows.update' ? 'alice' : null,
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
      beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_users', values })),
      400,
      'VALIDATION',
    );
  }

  // Existing role on update passes.
  const updateRole: Record<string, unknown> = { role: 'editor' };
  await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_users', values: updateRole, pk: 'alice' }),
  );
  assert.equal(updateRole.role, 'editor');
});

// ---------------------------------------------------------------------------
// Generalized rows.insert hooks replace legacy onCreateUser
// ---------------------------------------------------------------------------

test('user rows.insert hook matching _cms_users runs after system validation and can set role', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const request = new Request('http://localhost/admin/items/_cms_users', { method: 'POST' });
  const seen: { event?: string; table?: string; values?: Row; request?: Request } = {};
  const hooks = createHookRegistry({
    system: createSystemHooks({ sql, adminRole: 'admin' }),
    user: [
      {
        event: 'rows.insert',
        match: (ctx) => ctx.input.table.toLowerCase() === '_cms_users',
        before: (ctx) => {
          seen.event = ctx.event;
          seen.table = ctx.input.table;
          seen.values = { ...ctx.input.values };
          seen.request = ctx.request;
          ctx.input.values.role = 'editor';
        },
      },
    ],
  });
  const schema = createSchemaService({ sql, versions, hooks });
  const rows = createRowsService({ sql, schema, versions, cache: null, hooks });
  const auth = createAuthSystem({ sql, versions, adminRole: 'admin' });
  await auth.migrate();
  await sql.run(
    "INSERT INTO _cms_roles (name, table_permissions, folder_permissions) VALUES ('editor', NULL, NULL)",
  );

  const inserted = await rows.insert(
    '_cms_users',
    { username: 'alice', email: '', password: 'password123' },
    { caller, request },
  );

  // System before hook validated/normalized/hashed before the user hook ran.
  assert.equal(seen.event, 'rows.insert');
  assert.equal(seen.table, '_cms_users');
  assert.equal(seen.request, request);
  assert.equal(seen.values!.username, 'alice');
  assert.equal(seen.values!.email, null);
  assert.equal(seen.values!.role, '');
  assert.equal('password' in seen.values!, false);
  assert.equal(typeof seen.values!.password_hash, 'string');
  assert.equal(await verifyPassword('password123', seen.values!.password_hash as string), true);

  // User hook override was persisted; system after hook stripped password_hash.
  assert.equal(inserted.role, 'editor');
  assert.equal(inserted.email, null);
  assert.equal('password_hash' in inserted, false);
});

test('system rows.insert validation runs before user hooks; user hook errors propagate', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();
  let userHookCalls = 0;
  const hooks = createHookRegistry({
    system: createSystemHooks({ sql, adminRole: 'admin' }),
    user: [
      {
        event: 'rows.insert',
        match: (ctx) => ctx.input.table.toLowerCase() === '_cms_users',
        before: (ctx) => {
          userHookCalls++;
          if (ctx.input.values.username === 'denied') {
            throw new HttpError(403, 'FORBIDDEN', 'user creation denied');
          }
        },
      },
    ],
  });
  const schema = createSchemaService({ sql, versions, hooks });
  const rows = createRowsService({ sql, schema, versions, cache: null, hooks });
  const auth = createAuthSystem({ sql, versions, adminRole: 'admin' });
  await auth.migrate();

  // System validation rejects first, so the user hook is not invoked.
  await expectHttpError(
    rows.insert('_cms_users', { username: 'bad name', password: 'password123' }, { caller }),
    400,
    'VALIDATION',
  );
  assert.equal(userHookCalls, 0);

  // Valid input passes system validation, then user hook denial propagates.
  await expectHttpError(
    rows.insert('_cms_users', { username: 'denied', password: 'password123' }, { caller }),
    403,
    'FORBIDDEN',
  );
  assert.equal(userHookCalls, 1);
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
  await beforeRows(hooks, ({ event: 'rows.delete', table: '_cms_users', pk: 'root' }),
  );

  // Non-admin users and missing users delete freely.
  await sql.run(
    "INSERT INTO _cms_users (username, email, password_hash, role) VALUES ('bob', NULL, 'x', '')",
  );
  await beforeRows(hooks, ({ event: 'rows.delete', table: '_cms_users', pk: 'bob' }));
  await beforeRows(hooks, ({ event: 'rows.delete', table: '_cms_users', pk: 'missing' }));
});

// ---------------------------------------------------------------------------
// rows.select / rows.insert / rows.update after: strip password_hash
// ---------------------------------------------------------------------------

test('_cms_users rows.select after strips password_hash from every result row', async () => {
  const { hooks } = await setup();
  const rows: Row[] = [
    { username: 'a', email: 'a@example.com', password_hash: 'h1', role: '' },
    { username: 'b', password_hash: 'h2' },
    { username: 'c', role: 'admin' },
  ];
  const result = await runAfter(
    hooks,
    'rows.select',
    { table: '_cms_users', query: selectQuery() },
    rows,
  );

  assert.equal(result, rows);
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
  const otherResult = await runAfter(
    hooks,
    'rows.select',
    { table: 'posts', query: selectQuery() },
    otherRows,
  );
  assert.equal(otherResult, otherRows);
  assert.deepEqual(otherRows, [{ id: 1, password_hash: 'user-owned' }]);
});

test('_cms_users rows.insert/rows.update after strips password_hash from result rows', async () => {
  const { hooks } = await setup();

  for (const event of ['rows.insert', 'rows.update'] as const) {
    const result: Row = {
      username: 'alice',
      email: 'alice@example.com',
      password_hash: 'secret-hash',
      role: '',
      created_at: '2026-01-01 00:00:00',
    };
    const returned =
      event === 'rows.insert'
        ? await runAfter(hooks, 'rows.insert', { table: '_cms_users', values: {} }, result)
        : await runAfter(
            hooks,
            'rows.update',
            { table: '_cms_users', pk: 'alice', values: {} },
            result,
          );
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

test('_cms_users after hooks handle null results, boolean deletes, and ignore other tables', async () => {
  const { hooks } = await setup();

  // Missing update row yields a null result.
  const nullResult = await runAfter(
    hooks,
    'rows.update',
    { table: '_cms_users', pk: 'missing', values: {} },
    null,
  );
  assert.equal(nullResult, null);

  // rows.delete results are booleans and are not rewritten by system hooks.
  assert.equal(
    await runAfter(hooks, 'rows.delete', { table: '_cms_users', pk: 'alice' }, true),
    true,
  );
  assert.equal(
    await runAfter(hooks, 'rows.delete', { table: '_cms_roles', pk: 'unused' }, false),
    false,
  );

  // Other tables keep any column named password_hash untouched.
  const otherResult: Row = { id: 1, password_hash: 'user-owned' };
  const otherReturned = await runAfter(
    hooks,
    'rows.insert',
    { table: 'posts', values: {} },
    otherResult,
  );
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
      beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_roles', values })),
      400,
      'VALIDATION',
    );
  }

  for (const name of ['', 'editor', 'user_1.name-2', 'a.b', 'a'.repeat(64)]) {
    const values: Record<string, unknown> = { name };
    await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_roles', values }));
    assert.equal(values.name, name);
  }
});

test('_cms_roles update/delete/pk reject dot-segment names', async () => {
  const { hooks } = await setup();

  for (const pk of ['.', '..']) {
    await expectHttpError(
      beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: { panel_access: 0 }, pk }),
      ),
      400,
      'VALIDATION',
    );
    await expectHttpError(
      beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: { name: '.' }, pk: 'editor' }),
      ),
      400,
      'VALIDATION',
    );
    await expectHttpError(
      beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: { name: '..' }, pk: 'editor' }),
      ),
      400,
      'VALIDATION',
    );
    await expectHttpError(
      beforeRows(hooks, ({ event: 'rows.delete', table: '_cms_roles', pk })),
      400,
      'VALIDATION',
    );
  }

  // Other dotted names (and empty public-role pk) remain valid.
  const rename: Record<string, unknown> = { name: 'a.b' };
  await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: rename, pk: 'editor' }),
  );
  assert.equal(rename.name, 'a.b');
  const publicPanelZero: Record<string, unknown> = { panel_access: 0 };
  await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: publicPanelZero, pk: '' }),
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
  await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_roles', values }));
  assert.equal(values.table_permissions, '{"posts":["read","write"],"x":["delete","read"]}');
  assert.equal(values.folder_permissions, '{"media/":["read"],"*":["read"],"broken":[]}');

  const stringValues: Record<string, unknown> = {
    name: 'author',
    table_permissions: '{ "posts" : [ "read" ] }',
    folder_permissions: '{"media/":["read","write"],"*":["read"]}',
  };
  await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_roles', values: stringValues }));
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
  await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_roles', values: nulls }));
  assert.equal(nulls.table_permissions, null);
  assert.equal(nulls.folder_permissions, null);

  const empty: Record<string, unknown> = {
    name: 'empty',
    table_permissions: {},
    folder_permissions: '{}',
  };
  await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_roles', values: empty }));
  assert.equal(empty.table_permissions, '{}');
  assert.equal(empty.folder_permissions, '{}');

  const badValues: unknown[] = ['{bad', '[]', 'null', '"str"', '42', 42, true, [], ['read']];
  for (const bad of badValues) {
    for (const column of ['table_permissions', 'folder_permissions'] as const) {
      const values: Record<string, unknown> = { name: 'editor', [column]: bad };
      await expectHttpError(
        beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_roles', values })),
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
  await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values, pk: 'editor' }),
  );
  assert.equal(values.table_permissions, '{"posts":["read","write"],"junk":[]}');
  assert.equal('folder_permissions' in values, false);

  const stringValues: Record<string, unknown> = { folder_permissions: '{"media/":["read","delete"]}' };
  await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: stringValues, pk: 'editor' }),
  );
  assert.equal(stringValues.folder_permissions, '{"media/":["read","delete"]}');

  const nullValues: Record<string, unknown> = { table_permissions: null };
  await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: nullValues, pk: 'editor' }),
  );
  assert.equal(nullValues.table_permissions, null);

  const badValues: Record<string, unknown> = { folder_permissions: '{bad' };
  await expectHttpError(
    beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: badValues, pk: 'editor' }),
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
    await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_roles', values: insertValues }),
    );
    assert.equal(insertValues.panel_access, expected);

    const updateValues: Record<string, unknown> = { panel_access: raw };
    await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: updateValues, pk: 'editor' }),
    );
    assert.equal(updateValues.panel_access, expected);
  }

  // Column matching is case-insensitive and canonicalized to panel_access.
  const cased: Record<string, unknown> = { name: 'editor', PANEL_ACCESS: '1' };
  await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_roles', values: cased }));
  assert.equal(cased.panel_access, 1);
  assert.equal('PANEL_ACCESS' in cased, false);

  // Absent on insert stays absent (DB default applies).
  const absent: Record<string, unknown> = { name: 'editor' };
  await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_roles', values: absent }));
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
      beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_roles', values: insertValues }),
      ),
      400,
      'VALIDATION',
    );
    const updateValues: Record<string, unknown> = { panel_access: raw };
    await expectHttpError(
      beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: updateValues, pk: 'editor' }),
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
        await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_roles', values: insertValues }),
        );
      },
      publicErr,
    );
    const updateValues: Record<string, unknown> = { panel_access: raw };
    await assert.rejects(
      async () => {
        await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: updateValues, pk: '' }),
        );
      },
      publicErr,
    );
  }

  // Public role with panel_access 0 / false / '0' is allowed.
  for (const raw of [0, false, '0']) {
    const insertValues: Record<string, unknown> = { name: '', panel_access: raw };
    await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_roles', values: insertValues }),
    );
    assert.equal(insertValues.panel_access, 0);
    const updateValues: Record<string, unknown> = { panel_access: raw };
    await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: updateValues, pk: '' }),
    );
    assert.equal(updateValues.panel_access, 0);
  }

  // Public role without panel_access on insert is allowed (DB default 0).
  const absentPublic: Record<string, unknown> = { name: '' };
  await beforeRows(hooks, ({ event: 'rows.insert', table: '_cms_roles', values: absentPublic }),
  );
  assert.equal('panel_access' in absentPublic, false);

  // Non-public roles may have panel access.
  const adminValues: Record<string, unknown> = { panel_access: 1 };
  await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: adminValues, pk: 'admin' }),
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
  await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: strippedTables, pk: 'admin' }),
  );
  assert.equal(strippedTables.table_permissions, '{"posts":["read"]}');

  // Null and partial wildcard permissions are allowed as well.
  const nulled: Record<string, unknown> = { table_permissions: null, folder_permissions: null };
  await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: nulled, pk: 'admin' }),
  );
  assert.equal(nulled.table_permissions, null);
  assert.equal(nulled.folder_permissions, null);

  const partial: Record<string, unknown> = {
    table_permissions: { '*': ['delete', 'read'] },
    folder_permissions: { '*': ['read'], extra: ['read', 'bogus'] },
  };
  await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: partial, pk: 'admin' }),
  );
  assert.equal(partial.table_permissions, '{"*":["delete","read"]}');
  assert.equal(partial.folder_permissions, '{"*":["read"],"extra":["read"]}');

  // Permission JSON validation/canonicalization still applies.
  const invalidJson: Record<string, unknown> = { folder_permissions: '{bad' };
  await expectHttpError(
    beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: invalidJson, pk: 'admin' }),
    ),
    400,
    'VALIDATION',
  );

  // Unknown non-object shapes are still rejected.
  for (const bad of ['[]', '"str"', 42, ['read']]) {
    const values: Record<string, unknown> = { table_permissions: bad };
    await expectHttpError(
      beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values, pk: 'admin' }),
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
  await beforeRows(hooks, ({ event: 'rows.update', table: '_cms_roles', values: nonAdmin, pk: 'editor' }),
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
    beforeRows(hooks, ({ event: 'rows.delete', table: '_cms_roles', pk: '' })),
    409,
    'CONFLICT',
  );
  await expectHttpError(
    beforeRows(hooks, ({ event: 'rows.delete', table: '_cms_roles', pk: 'admin' })),
    409,
    'CONFLICT',
  );
  await expectHttpError(
    beforeRows(hooks, ({ event: 'rows.delete', table: '_cms_roles', pk: 'inuse' })),
    409,
    'CONFLICT',
  );

  // Unused and nonexistent roles pass through.
  await beforeRows(hooks, ({ event: 'rows.delete', table: '_cms_roles', pk: 'unused' }),
  );
  await beforeRows(hooks, ({ event: 'rows.delete', table: '_cms_roles', pk: 'does-not-exist' }),
  );
});

// ---------------------------------------------------------------------------
// Unrelated tables pass through untouched
// ---------------------------------------------------------------------------

test('hooks ignore tables other than system tables', async () => {
  const { hooks } = await setup();
  const values: Record<string, unknown> = { password_hash: 'user-owned', name: 'bad name' };
  await beforeRows(hooks, ({ event: 'rows.insert', table: 'posts', values }),
  );
  assert.deepEqual(values, { password_hash: 'user-owned', name: 'bad name' });

  const query = selectQuery({
    select: ['password_hash'],
    filter: { kind: 'cmp', column: 'password_hash', op: '==', value: 'x' },
    sort: [{ column: 'password_hash', direction: 'desc' }],
  });
  await beforeRows(hooks, ({ event: 'rows.select', table: 'posts', query }));
  assert.deepEqual(query.select, ['password_hash']);
});

// ---------------------------------------------------------------------------
// Case-insensitive system-table matching
// ---------------------------------------------------------------------------

test('system hooks match _cms_users case-insensitively for select rules', async () => {
  const { hooks } = await setup();
  for (const table of ['_CMS_USERS', '_cms_Users', '_Cms_Users']) {
    const query = selectQuery({ select: null });
    await beforeRows(hooks, { event: 'rows.select', table, query });
    assert.deepEqual(query.select, ['username', 'email', 'role', 'created_at']);

    await expectHttpError(
      beforeRows(hooks, {
        event: 'rows.select',
        table,
        query: selectQuery({ select: ['password_hash'] }),
      }),
      400,
      'VALIDATION',
    );

    await expectHttpError(
      beforeRows(hooks, {
        event: 'rows.select',
        table,
        query: selectQuery({ sort: [{ column: 'PASSWORD_HASH', direction: 'asc' }] }),
      }),
      400,
      'VALIDATION',
    );

    await expectHttpError(
      beforeRows(hooks, {
        event: 'rows.select',
        table,
        query: selectQuery({
          filter: { kind: 'cmp', column: 'password_hash', op: '==', value: 'x' },
        }),
      }),
      400,
      'VALIDATION',
    );
  }
});

test('system hooks match _cms_users case-insensitively for write rules', async () => {
  const { hooks } = await setup();
  for (const table of ['_CMS_USERS', '_cms_Users']) {
    await expectHttpError(
      beforeRows(hooks, ({
          event: 'rows.insert',
          table,
          values: { username: 'alice', password: 'password123', password_hash: 'x' },
        }),
      ),
      400,
      'VALIDATION',
    );

    await expectHttpError(
      beforeRows(hooks, ({
          event: 'rows.update',
          table,
          values: { password_hash: 'x' },
          pk: 'alice',
        }),
      ),
      400,
      'VALIDATION',
    );

    await expectHttpError(
      beforeRows(hooks, ({
          event: 'rows.insert',
          table,
          values: { username: 'alice', password: 'short' },
        }),
      ),
      400,
      'VALIDATION',
    );

    await expectHttpError(
      beforeRows(hooks, ({
          event: 'rows.insert',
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
    await beforeRows(hooks, ({ event: 'rows.insert', table, values }));
    assert.equal(values.email, null);
    assert.equal('password' in values, false);
    assert.equal(typeof values.password_hash, 'string');
    assert.equal(await verifyPassword('password123', values.password_hash as string), true);

    const update: Record<string, unknown> = {
      password: 'another-password',
      role: 'admin',
    };
    await beforeRows(hooks, ({ event: 'rows.update', table, values: update, pk: 'alice' }),
    );
    assert.equal('password' in update, false);
    assert.equal(typeof update.password_hash, 'string');
    assert.equal(
      await verifyPassword('another-password', update.password_hash as string),
      true,
    );
  }
});

test('system hooks match _cms_users case-insensitively for after hooks', async () => {
  const { hooks } = await setup();
  for (const table of ['_CMS_USERS', '_cms_Users']) {
    const rows: Row[] = [
      { username: 'a', password_hash: 'h1', role: 'admin' },
      { username: 'b', password_hash: 'h2' },
    ];
    const resultRows = await runAfter(
      hooks,
      'rows.select',
      { table, query: selectQuery() },
      rows,
    );
    assert.equal(resultRows, rows);
    assert.deepEqual(rows, [{ username: 'a', role: 'admin' }, { username: 'b' }]);

    const result: Row = { username: 'a', password_hash: 'h1', role: 'admin' };
    const returned = await runAfter(
      hooks,
      'rows.update',
      { table, pk: 'a', values: {} },
      result,
    );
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
      beforeRows(hooks, ({ event: 'rows.insert', table, values: { name: 'bad name' } }),
      ),
      400,
      'VALIDATION',
    );

    const insertValues: Record<string, unknown> = {
      name: 'editor2',
      table_permissions: { '*': ['read', 'bogus'] },
    };
    await beforeRows(hooks, ({ event: 'rows.insert', table, values: insertValues }));
    assert.equal(insertValues.table_permissions, '{"*":["read"]}');

    await expectHttpError(
      beforeRows(hooks, ({
          event: 'rows.update',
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
    await beforeRows(hooks, ({ event: 'rows.update', table, values: updateValues, pk: 'admin' }),
    );
    assert.equal(updateValues.folder_permissions, '{"media/":["read","write"]}');

    // Role pk values are case-sensitive data; guards compare them exactly.
    for (const pk of ['', 'admin', 'inuse']) {
      await expectHttpError(
        beforeRows(hooks, ({ event: 'rows.delete', table, pk })),
        409,
        'CONFLICT',
      );
    }
    await beforeRows(hooks, ({ event: 'rows.delete', table, pk: 'unused' }));
  }
});

// ---------------------------------------------------------------------------
// auth.login after: role validation
// ---------------------------------------------------------------------------

test('auth.login after validates result.role is a string and an existing role', async () => {
  const { sql, hooks } = await setup();
  await sql.run(
    "INSERT INTO _cms_roles (name, table_permissions, folder_permissions) VALUES ('editor', NULL, NULL)",
  );
  const user: UserRow = { username: 'alice', email: null, role: 'editor', createdAt: '' };

  const ok = await runAfter(
    hooks,
    'auth.login',
    { identifier: 'alice' },
    { user, role: 'editor' },
  );
  assert.equal(ok.role, 'editor');

  const publicOk = await runAfter(
    hooks,
    'auth.login',
    { identifier: 'alice' },
    { user: { ...user, role: '' }, role: '' },
  );
  assert.equal(publicOk.role, '');

  for (const role of ['ghost', 42, null, undefined, {}]) {
    await expectHttpError(
      runAfter(
        hooks,
        'auth.login',
        { identifier: 'alice' },
        { user: { ...user, role: role as string }, role: role as string },
      ),
      400,
      'VALIDATION',
    );
  }
});
