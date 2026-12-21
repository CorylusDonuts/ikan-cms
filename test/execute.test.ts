import test from 'node:test';
import assert from 'node:assert/strict';
import { fullPermissions, makeCaller, makeDb } from './helpers/index.ts';
import { HttpError } from '../src/errors.ts';
import type {
  AfterCtx,
  BeforeCtx,
  Caller,
  ErrorCtx,
  Hook,
  HookEvent,
  MatchCtx,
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
import { createRowsService } from '../src/core/rows-service.ts';
import { createHookRegistry } from '../src/core/hooks.ts';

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

type EnvOpts = { cacheEnabled?: boolean; hooks?: Hook[]; systemHooks?: Hook[] };

function baseEnv(opts: EnvOpts = {}) {
  const spy = spyDriver(makeDb());
  const versions = createVersionRegistry();
  const hooks = createHookRegistry({ system: opts.systemHooks, user: opts.hooks });
  const schema = createSchemaService({ sql: spy.sql, versions, hooks });
  const cache =
    opts.cacheEnabled === false
      ? null
      : new ByteLru<Row[]>({ maxBytes: 1024 * 1024 });
  const rows = createRowsService({
    sql: spy.sql,
    schema,
    versions,
    cache,
    hooks,
  });
  return { spy, versions, schema, cache, rows, hooks };
}

async function seeded(opts: EnvOpts = {}) {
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

// Domain-wildcard hooks need an explicit ctx annotation while EventsOfPattern
// resolves `${D}.*` incorrectly in src/types.ts (see report).
type HookPhases<E extends HookEvent> = {
  match?: (ctx: MatchCtx<E>) => boolean;
  before?: (ctx: BeforeCtx<E>) => Promise<void> | void;
  after?: (ctx: AfterCtx<E>) => Promise<void> | void;
  error?: (ctx: ErrorCtx<E>) => Promise<void> | void;
};
type RowsEvent = Extract<HookEvent, `rows.${string}`>;
type FilesEvent = Extract<HookEvent, `files.${string}`>;

function rowsHook(phases: HookPhases<RowsEvent>): Hook {
  return { event: 'rows.*', ...phases } as unknown as Hook;
}

function filesHook(phases: HookPhases<FilesEvent>): Hook {
  return { event: 'files.*', ...phases } as unknown as Hook;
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

// ---------------------------------------------------------------------------
// RowsService: pipeline ordering / RBAC / system tables
// ---------------------------------------------------------------------------

test('missing table is 404 NOT_FOUND before permission check', async () => {
  const { rows, spy } = await seeded();
  await expectHttpError(rows.select('nope', selectAll(), { caller: anon }), 404, 'NOT_FOUND');
  assert.equal(spy.counts.all, 0);
  assert.equal(spy.counts.run, 0);
});

test('RBAC runs before hooks and before any query SQL (401 anon, 403 authed)', async () => {
  let hookCalls = 0;
  const { rows, schema, spy } = await seeded({
    hooks: [
      rowsHook({
        before: () => {
          hookCalls++;
        },
      }),
    ],
  });
  await schema.getTable('posts'); // warm schema cache so denials cost zero SQL
  spy.reset();

  // Anonymous: 401 on every operation, no hooks, no SQL.
  await expectHttpError(rows.select('posts', selectAll(), { caller: anon }), 401, 'UNAUTHENTICATED');
  await expectHttpError(rows.insert('posts', { title: 'x' }, { caller: anon }), 401, 'UNAUTHENTICATED');
  await expectHttpError(rows.update('posts', 1, { title: 'x' }, { caller: anon }), 401, 'UNAUTHENTICATED');
  await expectHttpError(rows.delete('posts', 1, { caller: anon }), 401, 'UNAUTHENTICATED');
  assert.equal(hookCalls, 0);

  // Authenticated without permissions: 403 on every operation.
  await expectHttpError(
    rows.select('posts', selectAll(), { caller: authedNoPerms }),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    rows.insert('posts', { title: 'x' }, { caller: authedNoPerms }),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    rows.update('posts', 1, { title: 'x' }, { caller: authedNoPerms }),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(rows.delete('posts', 1, { caller: authedNoPerms }), 403, 'FORBIDDEN');
  assert.equal(hookCalls, 0);

  assert.equal(spy.counts.all, 0);
  assert.equal(spy.counts.run, 0);
  assert.equal(spy.counts.exec, 0);
  assert.equal(spy.counts.batch, 0);
});

test('permission action mapping: select->read, insert/update->write, delete->delete', async () => {
  const { rows } = await seeded();
  const created = await rows.insert('posts', { title: 'a', slug: 'a' }, adminCtx);

  const readOnly = userWith({ tables: { posts: ['read'] }, folders: {} });
  assert.equal((await rows.select('posts', selectAll(), { caller: readOnly })).length, 1);
  await expectHttpError(rows.insert('posts', { title: 'b' }, { caller: readOnly }), 403, 'FORBIDDEN');
  await expectHttpError(rows.update('posts', created.id, { title: 'b' }, { caller: readOnly }), 403, 'FORBIDDEN');
  await expectHttpError(rows.delete('posts', created.id, { caller: readOnly }), 403, 'FORBIDDEN');

  const writeOnly = userWith({ tables: { posts: ['write'] }, folders: {} });
  await expectHttpError(rows.select('posts', selectAll(), { caller: writeOnly }), 403, 'FORBIDDEN');
  const inserted = await rows.insert('posts', { title: 'b', slug: 'b' }, { caller: writeOnly });
  const updated = await rows.update('posts', inserted.id, { title: 'c' }, { caller: writeOnly });
  assert.equal(updated?.title, 'c');
  await expectHttpError(rows.delete('posts', inserted.id, { caller: writeOnly }), 403, 'FORBIDDEN');

  const deleteOnly = userWith({ tables: { posts: ['delete'] }, folders: {} });
  await expectHttpError(rows.select('posts', selectAll(), { caller: deleteOnly }), 403, 'FORBIDDEN');
  await expectHttpError(rows.insert('posts', { title: 'd' }, { caller: deleteOnly }), 403, 'FORBIDDEN');
  await expectHttpError(rows.update('posts', created.id, { title: 'd' }, { caller: deleteOnly }), 403, 'FORBIDDEN');
  assert.equal(await rows.delete('posts', created.id, { caller: deleteOnly }), true);
});

test('system tables are allowed through RowsService (RBAC guards them)', async () => {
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
  const rowsService = createRowsService({
    sql: spy.sql,
    schema,
    versions,
    cache: new ByteLru<Row[]>({ maxBytes: 1024 * 1024 }),
  });

  assert.deepEqual(await rowsService.select('_cms_widgets', selectAll(), adminCtx), []);
  const row = await rowsService.insert('_cms_widgets', { name: 'w1' }, adminCtx);
  assert.equal(row.name, 'w1');
  const rows = await rowsService.select('_cms_widgets', selectAll(), adminCtx);
  assert.equal(rows.length, 1);

  // Anonymous still denied on system tables.
  await expectHttpError(
    rowsService.select('_cms_widgets', selectAll(), { caller: anon }),
    401,
    'UNAUTHENTICATED',
  );
});

// ---------------------------------------------------------------------------
// rows.* hooks through RowsService
// ---------------------------------------------------------------------------

test('rows before hooks mutate select/insert/update/delete input and see request/caller', async () => {
  const seenActions: string[] = [];
  const request = new Request('http://example.test/items/posts');
  const hooks: Hook[] = [
    {
      event: 'rows.select',
      before: (ctx) => {
        seenActions.push('select');
        assert.equal(ctx.input.table, 'posts');
        assert.equal(ctx.request, request);
        assert.equal(ctx.caller, admin);
        assert.equal(ctx.input.query.select, null);
        assert.equal(ctx.input.query.filter, null);
        ctx.input.query.filter = { kind: 'cmp', column: 'title', op: '==', value: 'KEEP' };
      },
      after: (ctx) => {
        assert.equal(ctx.event, 'rows.select');
        assert.equal(ctx.request, request);
      },
    },
    {
      event: 'rows.insert',
      before: (ctx) => {
        seenActions.push('insert');
        assert.equal(ctx.input.table, 'posts');
        assert.equal(ctx.request, request);
        ctx.input.values.title = String(ctx.input.values.title).toUpperCase();
        ctx.input.values.views = 7;
      },
    },
    {
      event: 'rows.update',
      before: (ctx) => {
        seenActions.push('update');
        assert.equal(ctx.input.pk, 1);
        ctx.input.values = { ...ctx.input.values, views: 99 };
      },
    },
    {
      event: 'rows.delete',
      before: (ctx) => {
        seenActions.push('delete');
        assert.equal(ctx.input.pk, 1);
        assert.deepEqual(Object.keys(ctx.input).sort(), ['pk', 'table']);
      },
    },
  ];
  const { rows } = await seeded({ hooks });

  await rows.insert('posts', { title: 'keep', slug: 'k' }, { caller: admin, request });
  await rows.insert('posts', { title: 'drop', slug: 'd' }, { caller: admin, request });

  const selected = await rows.select('posts', selectAll(), { caller: admin, request });
  assert.equal(selected.length, 1);
  assert.equal(selected[0]!.title, 'KEEP');
  assert.equal(selected[0]!.views, 7);

  const updated = await rows.update('posts', 1, { title: 'updated' }, { caller: admin, request });
  assert.equal(updated!.views, 99);

  const removed = await rows.delete('posts', 1, { caller: admin, request });
  assert.equal(removed, true);

  // Each before hook ran for each corresponding operation (2 inserts, select, update, delete).
  assert.deepEqual(seenActions, ['insert', 'insert', 'select', 'update', 'delete']);
});

test('rows before hook throwing HttpError denies and issues no SQL', async () => {
  const { rows, schema, spy } = await seeded({
    hooks: [
      {
        event: 'rows.select',
        before: () => {
          throw new HttpError(403, 'FORBIDDEN', 'blocked by hook');
        },
      },
    ],
  });
  await schema.getTable('posts');
  spy.reset();
  const err = await expectHttpError(rows.select('posts', selectAll(), adminCtx), 403, 'FORBIDDEN');
  assert.equal(err.message, 'blocked by hook');
  assert.equal(spy.counts.all, 0);
  assert.equal(spy.counts.run, 0);
});

test('rows after hooks mutate ctx.result (insert/update/delete) and observe callers', async () => {
  const writes: Array<{ action: string; result: unknown; caller: Caller }> = [];
  const { rows } = await seeded({
    hooks: [
      {
        event: 'rows.insert',
        after: (ctx) => {
          writes.push({ action: 'insert', result: ctx.result, caller: ctx.caller });
          ctx.result = { ...ctx.result, extra: 'inserted' };
        },
      },
      {
        event: 'rows.update',
        after: (ctx) => {
          writes.push({ action: 'update', result: ctx.result, caller: ctx.caller });
          if (ctx.result !== null) ctx.result = { ...ctx.result, extra: 'updated' };
        },
      },
      {
        event: 'rows.delete',
        after: (ctx) => {
          writes.push({ action: 'delete', result: ctx.result, caller: ctx.caller });
        },
      },
    ],
  });

  const inserted = await rows.insert('posts', { title: 'a', slug: 'a' }, adminCtx);
  assert.equal(inserted.extra, 'inserted');
  assert.equal(inserted.title, 'a');

  const updated = await rows.update('posts', inserted.id, { title: 'b' }, adminCtx);
  assert.equal(updated?.extra, 'updated');
  assert.equal(updated?.title, 'b');

  const missing = await rows.update('posts', 999, { title: 'c' }, adminCtx);
  assert.equal(missing, null);

  const deleted = await rows.delete('posts', inserted.id, adminCtx);
  assert.equal(deleted, true);

  assert.deepEqual(
    writes.map((w) => w.action),
    ['insert', 'update', 'update', 'delete'],
  );
  assert.equal(writes[2]!.result, null); // missing update resolves to null
  assert.equal(writes[3]!.result, true); // delete after result is boolean
  assert.equal(writes[0]!.caller, admin);
});

test('rows.select after hooks mutating rows do not corrupt cached values', async () => {
  const hooks: Hook[] = [
    {
      event: 'rows.select',
      after: (ctx) => {
        for (const row of ctx.result) row.title = 'MUTATED';
        ctx.result.push({ id: 999, title: 'extra' });
      },
    },
  ];
  const env = await seeded({ hooks });
  await env.rows.insert('posts', { title: 'original', slug: 'o' }, adminCtx);
  env.spy.reset();

  const first = await env.rows.select('posts', selectAll(), adminCtx);
  assert.equal(first.length, 2);
  assert.equal(first[0]!.title, 'MUTATED');
  assert.equal(first[1]!.title, 'extra');
  assert.equal(env.spy.counts.all, 1); // one real query

  // A second rows service without after hooks shares the cache and must see original rows.
  const plain = createRowsService({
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

test('rows.select after hook replacing ctx.result is used and cache stays intact', async () => {
  const env = await seeded({
    hooks: [
      {
        event: 'rows.select',
        after: (ctx) => {
          ctx.result = ctx.result.map((r) => ({ ...r, tagged: true }));
        },
      },
    ],
  });
  await env.rows.insert('posts', { title: 'a', slug: 'a' }, adminCtx);
  env.spy.reset();

  const first = await env.rows.select('posts', selectAll(), adminCtx);
  assert.equal(first.length, 1);
  assert.equal(first[0]!.tagged, true);

  const plain = createRowsService({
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

test('rows.select result is cloned before after hooks only when a matched after hook exists', async () => {
  const env = await seeded({
    hooks: [
      { event: 'rows.select', before: () => {} },
      {
        event: 'rows.select',
        match: () => false,
        after: (ctx) => {
          ctx.result.push({ id: 99, title: 'extra' });
        },
      },
    ],
  });
  await env.rows.insert('posts', { title: 'a', slug: 'a' }, adminCtx);
  const first = await env.rows.select('posts', selectAll(), adminCtx);
  const second = await env.rows.select('posts', selectAll(), adminCtx);
  assert.equal(first, second); // same cached array reference when no matched after hook
  assert.equal(first.length, 1);

  const withAfter = await seeded({
    hooks: [
      {
        event: 'rows.select',
        after: (ctx) => {
          ctx.result.push({ id: 99, title: 'extra' });
        },
      },
    ],
  });
  await withAfter.rows.insert('posts', { title: 'a', slug: 'a' }, adminCtx);
  const third = await withAfter.rows.select('posts', selectAll(), adminCtx);
  const fourth = await withAfter.rows.select('posts', selectAll(), adminCtx);
  assert.notEqual(third, fourth);
  assert.equal(third.length, 2);
  assert.equal(fourth.length, 2);
  assert.equal(third[0]!.title, 'a');
});

test('rows before hook table retargeting is trusted, re-resolves final schema, and uses final table for cache/version', async () => {
  const request = new Request('http://example.test/items/posts');
  const limited = userWith(
    { tables: { posts: ['read', 'write', 'delete'] }, folders: {} },
    'limited',
  );
  const { rows, schema, versions, spy } = await seeded({
    hooks: [
      {
        event: 'rows.insert',
        match: (ctx) => ctx.input.values.title === 'redirect',
        before: (ctx) => {
          ctx.input.table = 'archive';
          ctx.input.values = { title: 'archived' };
        },
      },
      {
        event: 'rows.select',
        match: (ctx) => ctx.caller.role === 'limited',
        before: (ctx) => {
          ctx.input.table = 'archive';
          ctx.input.query.filter = {
            kind: 'cmp',
            column: 'title',
            op: '==',
            value: 'archived',
          };
        },
      },
    ],
  });
  await schema.ensureSchema([
    {
      name: 'archive',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
        { name: 'title', type: 'TEXT', notNull: true },
      ],
    },
  ]);
  const postsVersion = versions.get('posts');
  const archiveVersion = versions.get('archive');

  // Caller has permission on posts only; retargeting to archive is trusted (no re-auth).
  const inserted = await rows.insert('posts', { title: 'redirect' }, {
    caller: limited,
    request,
  });
  assert.equal(inserted.title, 'archived');
  assert.equal('views' in inserted, false); // compiled against final archive schema
  assert.equal(versions.get('archive'), archiveVersion + 1);
  assert.equal(versions.get('posts'), postsVersion);

  spy.reset();
  const selected = await rows.select('posts', selectAll(), { caller: limited, request });
  assert.equal(selected.length, 1);
  assert.equal(selected[0]!.title, 'archived');
  assert.deepEqual(Object.keys(selected[0]!).sort(), ['id', 'title']);
  const afterFirstSelect = spy.counts.all;
  assert.equal(afterFirstSelect, 1);

  // Cache key uses the final canonical table.
  const cached = await rows.select('posts', selectAll(), { caller: limited, request });
  assert.deepEqual(cached, selected);
  assert.equal(spy.counts.all, afterFirstSelect);
});

test('skipHooks skips system and user hooks while still enforcing RBAC and validation', async () => {
  const calls: string[] = [];
  let systemCalls = 0;
  const { rows, schema, spy } = await seeded({
    systemHooks: [
      rowsHook({
        before: () => {
          systemCalls++;
        },
      }),
    ],
    hooks: [
      rowsHook({
        before: (ctx) => {
          calls.push(`${ctx.event}:before`);
          if (ctx.event === 'rows.select') {
            ctx.input.query.filter = {
              kind: 'cmp',
              column: 'title',
              op: '==',
              value: 'does-not-exist',
            };
          }
        },
      }),
      rowsHook({
        after: (ctx) => {
          calls.push(`${ctx.event}:after`);
        },
      }),
      rowsHook({
        error: (ctx) => {
          calls.push(`${ctx.event}:error:${ctx.phase}`);
        },
      }),
    ],
  });

  await rows.insert('posts', { title: 'keep', slug: 'keep' }, adminCtx);
  assert.equal(systemCalls, 1);
  assert.deepEqual(calls, ['rows.insert:before', 'rows.insert:after']);
  systemCalls = 0;
  calls.length = 0;

  await schema.getTable('posts');
  spy.reset();
  const selected = await rows.select('posts', selectAll(), { caller: admin, skipHooks: true });
  assert.equal(selected.length, 1); // before hook would have filtered everything out
  assert.equal(systemCalls, 0);
  assert.deepEqual(calls, []);

  await expectHttpError(
    rows.select('posts', selectAll(), { caller: anon, skipHooks: true }),
    401,
    'UNAUTHENTICATED',
  );
  await expectHttpError(
    rows.select('posts', selectAll({ select: ['nope'] }), { caller: admin, skipHooks: true }),
    400,
    'VALIDATION',
  );
  assert.equal(systemCalls, 0);
  assert.deepEqual(calls, []);
});

test('rows error hooks observe before/operation/after phases; driver errors map first and observer failures are swallowed', async () => {
  const events: string[] = [];
  const { rows, versions } = await seeded({
    hooks: [
      {
        event: 'rows.insert',
        before: (ctx) => {
          if (ctx.input.values.title === 'deny') {
            throw new HttpError(403, 'FORBIDDEN', 'denied');
          }
        },
      },
      {
        event: 'rows.insert',
        after: (ctx) => {
          if (ctx.result.title === 'after-fail') {
            throw new Error('after boom');
          }
        },
      },
      rowsHook({
        error: (ctx) => {
          const message =
            ctx.error instanceof HttpError
              ? `${ctx.error.status}:${ctx.error.code}`
              : ctx.error instanceof Error
                ? ctx.error.message
                : String(ctx.error);
          events.push(`${ctx.event}:${ctx.phase}:${message}`);
          if (ctx.event === 'rows.insert' && ctx.phase === 'after') {
            assert.deepEqual(ctx.result, {
              id: 4,
              title: 'after-fail',
              views: 0,
              slug: null,
            });
          }
          throw new Error('observer failed');
        },
      }),
    ],
  });

  await expectHttpError(
    rows.insert('posts', { title: 'deny' }, adminCtx),
    403,
    'FORBIDDEN',
  );
  await rows.insert('posts', { title: 'normal', slug: 'dup' }, adminCtx);
  await expectHttpError(
    rows.insert('posts', { title: 'x', slug: 'dup' }, adminCtx),
    409,
    'CONFLICT',
  );
  const versionBeforeAfterFail = versions.get('posts');
  await assert.rejects(
    () => rows.insert('posts', { title: 'after-fail' }, adminCtx),
    (err: unknown) => err instanceof Error && err.message === 'after boom',
  );
  assert.equal(versions.get('posts'), versionBeforeAfterFail + 1); // committed work not undone

  assert.deepEqual(events, [
    'rows.insert:before:403:FORBIDDEN',
    'rows.insert:operation:409:CONFLICT',
    'rows.insert:after:after boom',
  ]);

  const all = await rows.select('posts', selectAll(), adminCtx);
  assert.equal(all.length, 2); // denied/conflict inserted nothing; after-fail committed
  assert.ok(all.some((r) => r.title === 'after-fail'));
});

test('rows resolved null/false results run after hooks and skip error hooks', async () => {
  const seen: unknown[] = [];
  let errors = 0;
  const { rows } = await seeded({
    hooks: [
      {
        event: 'rows.update',
        after: (ctx) => {
          seen.push(ctx.result === null ? 'null-result' : ctx.result);
        },
      },
      {
        event: 'rows.delete',
        after: (ctx) => {
          seen.push(ctx.result);
        },
      },
      rowsHook({
        error: () => {
          errors++;
        },
      }),
    ],
  });
  const created = await rows.insert('posts', { title: 'x', slug: 'x' }, adminCtx);
  assert.equal(await rows.delete('posts', created.id, adminCtx), true);
  assert.equal(await rows.delete('posts', created.id, adminCtx), false);
  assert.equal(await rows.update('posts', 9999, { title: 'no' }, adminCtx), null);
  assert.deepEqual(seen, [true, false, 'null-result']);
  assert.equal(errors, 0);
});

// ---------------------------------------------------------------------------
// Cache behavior
// ---------------------------------------------------------------------------

test('cache hit avoids a second sql.all; empty arrays are cached too', async () => {
  const { rows, spy } = await seeded();
  await rows.insert('posts', { title: 'a', slug: 'a' }, adminCtx);
  spy.reset();

  const first = await rows.select('posts', selectAll(), adminCtx);
  assert.equal(first.length, 1);
  assert.equal(spy.counts.all, 1);
  const second = await rows.select('posts', selectAll(), adminCtx);
  assert.equal(second.length, 1);
  assert.deepEqual(second, first);
  assert.equal(spy.counts.all, 1);

  // Empty result is cached (new key due to filter).
  const emptyQuery = selectAll({
    filter: { kind: 'cmp', column: 'title', op: '==', value: 'does-not-exist' },
  });
  const empty1 = await rows.select('posts', emptyQuery, adminCtx);
  assert.deepEqual(empty1, []);
  assert.equal(spy.counts.all, 2);
  const empty2 = await rows.select('posts', emptyQuery, adminCtx);
  assert.deepEqual(empty2, []);
  assert.equal(spy.counts.all, 2);

  // Different query (different select list) is a different cache key.
  const projected = selectAll({ select: ['id', 'title'] });
  const projRows = await rows.select('posts', projected, adminCtx);
  assert.equal(projRows.length, 1);
  assert.equal(spy.counts.all, 3);
  assert.deepEqual(Object.keys(projRows[0]!), ['id', 'title']);
  // Same query again hits cache (all still 3).
  await rows.select('posts', projected, adminCtx);
  assert.equal(spy.counts.all, 3);
});

test('writes bump the table version so the next select misses the cache', async () => {
  const { rows, spy, versions } = await seeded();
  const v0 = versions.get('posts');

  const first = await rows.insert('posts', { title: 'one', slug: 'one' }, adminCtx);
  assert.equal(versions.get('posts'), v0 + 1);
  spy.reset();

  await rows.select('posts', selectAll(), adminCtx);
  assert.equal(spy.counts.all, 1);
  await rows.select('posts', selectAll(), adminCtx);
  assert.equal(spy.counts.all, 1);

  // insert -> next select misses.
  const second = await rows.insert('posts', { title: 'two', slug: 'two' }, adminCtx);
  assert.equal(spy.counts.all, 2);
  const afterInsert = await rows.select('posts', selectAll(), adminCtx);
  assert.equal(spy.counts.all, 3);
  assert.equal(afterInsert.length, 2);

  // update -> next select misses and sees updated row.
  await rows.update('posts', first.id, { title: 'one-updated' }, adminCtx);
  assert.equal(spy.counts.all, 4);
  const afterUpdate = await rows.select('posts', selectAll(), adminCtx);
  assert.equal(spy.counts.all, 5);
  assert.ok(afterUpdate.some((r) => r.title === 'one-updated'));

  // delete -> next select misses (delete uses sql.run, not sql.all).
  assert.equal(await rows.delete('posts', second.id, adminCtx), true);
  assert.equal(spy.counts.run, 1);
  const afterDelete = await rows.select('posts', selectAll(), adminCtx);
  assert.equal(spy.counts.all, 6);
  assert.equal(afterDelete.length, 1);
});

test('cache: null disables query caching', async () => {
  const { rows, spy } = await seeded({ cacheEnabled: false });
  await rows.insert('posts', { title: 'a', slug: 'a' }, adminCtx);
  spy.reset();

  await rows.select('posts', selectAll(), adminCtx);
  await rows.select('posts', selectAll(), adminCtx);
  assert.equal(spy.counts.all, 2);
});

// ---------------------------------------------------------------------------
// CRUD + driver error mapping + validation
// ---------------------------------------------------------------------------

test('insert returns the row; update/delete handle existing and missing pks', async () => {
  const { rows } = await seeded();
  const created = await rows.insert('posts', { title: 'hello', slug: 'h' }, adminCtx);
  assert.equal(typeof created.id, 'number');
  assert.equal(created.title, 'hello');
  assert.equal(created.views, 0);
  assert.equal(created.slug, 'h');

  const updated = await rows.update('posts', created.id, { title: 'world' }, adminCtx);
  assert.equal(updated?.id, created.id);
  assert.equal(updated?.title, 'world');

  const missingUpdate = await rows.update('posts', 424242, { title: 'nope' }, adminCtx);
  assert.equal(missingUpdate, null);

  assert.equal(await rows.delete('posts', created.id, adminCtx), true);
  assert.equal(await rows.delete('posts', created.id, adminCtx), false);
});

test('driver errors map: UNIQUE -> 409 CONFLICT, NOT NULL -> 400 VALIDATION', async () => {
  const { rows, versions } = await seeded();
  await rows.insert('posts', { title: 'a', slug: 'dup' }, adminCtx);

  const versionBefore = versions.get('posts');
  const uniqueErr = await expectHttpError(
    rows.insert('posts', { title: 'b', slug: 'dup' }, adminCtx),
    409,
    'CONFLICT',
  );
  assert.match(uniqueErr.message, /UNIQUE constraint failed/i);
  assert.equal(versions.get('posts'), versionBefore); // failed write did not bump

  // Update to a duplicate unique value maps too.
  const second = await rows.insert('posts', { title: 'c', slug: 'other' }, adminCtx);
  const updateUnique = await expectHttpError(
    rows.update('posts', second.id, { slug: 'dup' }, adminCtx),
    409,
    'CONFLICT',
  );
  assert.match(updateUnique.message, /UNIQUE constraint failed/i);

  const notNullInsert = await expectHttpError(
    rows.insert('posts', { title: null, slug: 'nn' }, adminCtx),
    400,
    'VALIDATION',
  );
  assert.match(notNullInsert.message, /NOT NULL constraint failed/i);

  const notNullUpdate = await expectHttpError(
    rows.update('posts', second.id, { title: null }, adminCtx),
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
  const rows = createRowsService({ sql, schema, versions, cache: null });

  const boom = new Error('disk on fire');
  failure = boom;
  await assert.rejects(
    () => rows.select('posts', selectAll(), adminCtx),
    (err: unknown) => err === boom,
  );

  const custom = new HttpError(400, 'VALIDATION', 'custom driver validation');
  failure = custom;
  await assert.rejects(
    () => rows.insert('posts', { title: 'x' }, adminCtx),
    (err: unknown) => err === custom,
  );
});

test('compile/validation errors propagate as VALIDATION 400 with no query SQL', async () => {
  const { rows, schema, spy } = await seeded();
  await schema.ensureSchema([
    {
      name: 'nopk',
      columns: [
        { name: 'a', type: 'TEXT' },
        { name: 'b', type: 'INTEGER' },
      ],
    },
  ]);
  const created = await rows.insert('posts', { title: 'a', slug: 'a' }, adminCtx);
  await schema.getTable('posts');
  await schema.getTable('nopk');
  spy.reset();

  await expectHttpError(
    rows.select('posts', selectAll({ select: ['nope'] }), adminCtx),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    rows.select('posts', selectAll({ sort: [{ column: 'nope', direction: 'asc' }] }), adminCtx),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    rows.select(
      'posts',
      selectAll({ filter: { kind: 'cmp', column: 'nope', op: '==', value: 1 } }),
      adminCtx,
    ),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    rows.select('posts', selectAll({ limit: -1 }), adminCtx),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    rows.insert('posts', { title: 'x', nope: 1 }, adminCtx),
    400,
    'VALIDATION',
  );
  await expectHttpError(rows.update('posts', created.id, {}, adminCtx), 400, 'VALIDATION');
  await expectHttpError(
    rows.update('posts', created.id, { id: 99, title: 'x' }, adminCtx),
    400,
    'VALIDATION',
  );
  const err = await expectHttpError(rows.delete('nopk', 1, adminCtx), 400, 'VALIDATION');
  assert.match(err.message, /no single primary key/i);

  assert.equal(spy.counts.all, 0);
  assert.equal(spy.counts.run, 0);
});

// ---------------------------------------------------------------------------
// hooks.ts: HookRegistry validation / pattern matching / dispatch semantics
// ---------------------------------------------------------------------------

test('createHookRegistry validates hook wiring configuration', () => {
  assert.throws(
    () => createHookRegistry({ user: [{ event: 'rows.nope' as never }] }),
    /invalid hook event pattern/,
  );
  assert.throws(
    () => createHookRegistry({ user: [{ event: 'nope.*' as never }] }),
    /invalid hook event pattern/,
  );
  assert.throws(
    () => createHookRegistry({ user: [{ event: '*.select' as never }] }),
    /invalid hook event pattern/,
  );
  assert.throws(
    () => createHookRegistry({ user: [{ event: 'rows.select', match: true as never }] }),
    /invalid hook match/,
  );
  assert.throws(
    () => createHookRegistry({ user: [{ event: 'rows.select', before: 'x' as never }] }),
    /invalid hook before/,
  );
  assert.throws(
    () => createHookRegistry({ user: [{ event: 'rows.select', after: 1 as never }] }),
    /invalid hook after/,
  );
  assert.throws(
    () => createHookRegistry({ user: [{ event: 'rows.select', error: {} as never }] }),
    /invalid hook error/,
  );
  assert.throws(
    () => createHookRegistry({ user: [null as never] }),
    /invalid hook: must be an object/,
  );
  assert.throws(
    () => createHookRegistry({ user: [[] as never] }),
    /invalid hook: must be an object/,
  );
  assert.throws(() => createHookRegistry({ user: {} as never }), /invalid hooks/);
  assert.throws(() => createHookRegistry({ system: {} as never }), /invalid system hooks/);

  // Valid exact, domain-wildcard, and global wildcard patterns wire up cleanly.
  assert.doesNotThrow(() =>
    createHookRegistry({
      system: [{ event: 'rows.*', before: () => {} }],
      user: [
        { event: 'rows.select', before: () => {} },
        { event: 'files.*', match: () => true },
        { event: '*', after: () => {} },
      ],
    }),
  );
});

test('registry pattern matching: exact, domain wildcard, and global wildcard in registration order', async () => {
  const seen: string[] = [];
  const registry = createHookRegistry({
    user: [
      { event: 'rows.select', before: (ctx) => { seen.push(`exact:${ctx.event}`); } },
      rowsHook({ before: (ctx) => { seen.push(`domain:${ctx.event}`); } }),
      { event: '*', before: (ctx) => { seen.push(`all:${ctx.event}`); } },
      filesHook({ before: (ctx) => { seen.push(`files:${ctx.event}`); } }),
      {
        event: 'rows.select',
        match: (ctx) => ctx.input.table === 'other',
        before: () => { seen.push('matched-out'); },
      },
    ],
  });
  const query = selectAll();
  await registry.dispatch('rows.select', { caller: admin }, { table: 'posts', query }, async () => []);
  await registry.dispatch(
    'rows.insert',
    { caller: admin },
    { table: 'posts', values: { title: 'x' } },
    async (input) => ({ id: 1, title: input.values.title }),
  );
  await registry.dispatch(
    'files.read',
    { caller: admin },
    { key: 'a.txt', kind: 'head' },
    async () => null,
  );
  assert.deepEqual(seen, [
    'exact:rows.select',
    'domain:rows.select',
    'all:rows.select',
    'domain:rows.insert',
    'all:rows.insert',
    'all:files.read',
    'files:files.read',
  ]);
});

test('match runs once per occurrence on pre-operation input before any phase', async () => {
  let matchCalls = 0;
  const seen: string[] = [];
  const registry = createHookRegistry({
    user: [
      rowsHook({
        match: (ctx) => {
          matchCalls++;
          assert.equal(ctx.event, 'rows.insert');
          assert.deepEqual(ctx.caller, admin);
          assert.equal(ctx.input.table, 'posts');
          return true;
        },
        before: (ctx) => {
          if (ctx.event === 'rows.insert') ctx.input.table = 'archived';
          seen.push(`first-before:${ctx.event}`);
        },
      }),
      {
        event: 'rows.insert',
        match: () => {
          matchCalls++;
          return true;
        },
        before: (ctx) => {
          seen.push(`second-before:${ctx.input.table}`);
        },
      },
    ],
  });
  const result = await registry.dispatch(
    'rows.insert',
    { caller: admin },
    { table: 'posts', values: { title: 'x' } },
    async (input) => {
      seen.push(`operation:${input.table}`);
      return { id: 1, title: String(input.values.title) };
    },
  );
  assert.deepEqual(seen, [
    'first-before:rows.insert',
    'second-before:archived',
    'operation:archived',
  ]);
  assert.equal(matchCalls, 2); // once per hook, not re-evaluated after before mutation
  assert.deepEqual(result, { id: 1, title: 'x' });
});

test('a throwing match propagates before any hook phase or operation', async () => {
  const boom = new Error('match boom');
  const seen: string[] = [];
  const registry = createHookRegistry({
    user: [
      {
        event: 'rows.select',
        match: () => {
          throw boom;
        },
        before: () => { seen.push('before'); },
        after: () => { seen.push('after'); },
        error: () => { seen.push('error'); },
      },
    ],
  });
  await assert.rejects(
    () =>
      registry.dispatch(
        'rows.select',
        { caller: admin },
        { table: 'posts', query: selectAll() },
        async () => {
          seen.push('operation');
          return [];
        },
      ),
    (err: unknown) => err === boom,
  );
  assert.deepEqual(seen, []);
});

test('dispatch ordering: before system+user forward; after/error user reverse then system reverse', async () => {
  const order: string[] = [];
  const mk = (name: string): Hook => ({
    event: 'rows.insert',
    before: () => { order.push(`${name}:before`); },
    after: () => { order.push(`${name}:after`); },
    error: () => { order.push(`${name}:error`); },
  });
  const registry = createHookRegistry({
    system: [mk('sys1'), mk('sys2')],
    user: [mk('user1'), mk('user2')],
  });
  await registry.dispatch(
    'rows.insert',
    { caller: admin },
    { table: 'posts', values: { title: 'x' } },
    async () => {
      order.push('operation');
      return { id: 1 };
    },
  );
  assert.deepEqual(order, [
    'sys1:before',
    'sys2:before',
    'user1:before',
    'user2:before',
    'operation',
    'user2:after',
    'user1:after',
    'sys2:after',
    'sys1:after',
  ]);

  order.length = 0;
  const operationError = new HttpError(500, 'INTERNAL', 'boom');
  await assert.rejects(
    () =>
      registry.dispatch(
        'rows.insert',
        { caller: admin },
        { table: 'posts', values: { title: 'x' } },
        async () => {
          order.push('operation');
          throw operationError;
        },
      ),
    (err: unknown) => err === operationError,
  );
  assert.deepEqual(order, [
    'sys1:before',
    'sys2:before',
    'user1:before',
    'user2:before',
    'operation',
    'user2:error',
    'user1:error',
    'sys2:error',
    'sys1:error',
  ]);
});

test('before hooks run forward, share mutated input, and a throw denies operation/after while running error hooks', async () => {
  const order: string[] = [];
  const denial = new HttpError(403, 'FORBIDDEN', 'denied by hook');
  const registry = createHookRegistry({
    user: [
      {
        event: 'rows.insert',
        before: (ctx) => {
          order.push('first:before');
          ctx.input.values.title = 'mutated';
          ctx.input.table = 'retargeted';
        },
      },
      {
        event: 'rows.insert',
        before: (ctx) => {
          order.push(`second:before:${ctx.input.table}:${String(ctx.input.values.title)}`);
          throw denial;
        },
      },
      { event: 'rows.insert', before: () => { order.push('third:before'); } },
      { event: 'rows.insert', after: () => { order.push('after'); } },
      {
        event: 'rows.insert',
        error: (ctx) => {
          order.push(`error:${ctx.phase}:${ctx.error === denial}`);
          assert.equal(ctx.input.table, 'retargeted');
          assert.equal(ctx.result, undefined);
        },
      },
    ],
  });
  await assert.rejects(
    () =>
      registry.dispatch(
        'rows.insert',
        { caller: admin },
        { table: 'posts', values: { title: 'x' } },
        async () => {
          order.push('operation');
          return { id: 1 };
        },
      ),
    (err: unknown) => err === denial,
  );
  assert.deepEqual(order, [
    'first:before',
    'second:before:retargeted:mutated',
    'error:before:true',
  ]);
});

test('after hooks run in reverse order sharing a mutable ctx.result', async () => {
  const order: string[] = [];
  const registry = createHookRegistry({
    user: [
      {
        event: 'rows.insert',
        after: (ctx) => {
          order.push('a:after');
          assert.deepEqual(ctx.result, { id: 1, b: 2 });
          ctx.result = { ...ctx.result, a: 1 };
        },
      },
      {
        event: 'rows.insert',
        after: (ctx) => {
          order.push('b:after');
          ctx.result = { ...ctx.result, b: 2 };
        },
      },
    ],
  });
  const result = await registry.dispatch(
    'rows.insert',
    { caller: admin },
    { table: 'posts', values: { title: 'x' } },
    async () => ({ id: 1 }),
  );
  assert.deepEqual(order, ['b:after', 'a:after']);
  assert.deepEqual(result, { id: 1, b: 2, a: 1 });
});

test('after throw skips earlier-registered after hooks, runs error hooks with phase/result, and propagates original', async () => {
  const order: string[] = [];
  const afterBoom = new Error('after boom');
  const registry = createHookRegistry({
    user: [
      { event: 'rows.update', after: () => { order.push('first:after'); } },
      {
        event: 'rows.update',
        after: () => {
          order.push('second:after');
          throw afterBoom;
        },
      },
      {
        event: 'rows.update',
        error: (ctx) => {
          order.push(`error:${ctx.phase}`);
          assert.equal(ctx.error, afterBoom);
          assert.equal(ctx.phase, 'after');
          assert.deepEqual(ctx.result, { id: 7, title: 'x' });
        },
      },
    ],
  });
  const row = { id: 7, title: 'x' };
  await assert.rejects(
    () =>
      registry.dispatch(
        'rows.update',
        { caller: admin },
        { table: 'posts', pk: 7, values: { title: 'x' } },
        async () => row,
      ),
    (err: unknown) => err === afterBoom,
  );
  assert.deepEqual(order, ['second:after', 'error:after']);
});

test('error hooks are observer-only: reverse order, errors swallowed, original error propagates unchanged', async () => {
  const order: string[] = [];
  const boom = new Error('operation boom');
  const registry = createHookRegistry({
    system: [
      { event: 'rows.select', error: () => { order.push('sys1:error'); } },
      {
        event: 'rows.select',
        error: (ctx) => {
          order.push('sys2:error');
          ctx.error = new Error('replaced');
        },
      },
    ],
    user: [
      {
        event: 'rows.select',
        error: (ctx) => {
          order.push(`user1:error:${ctx.phase}`);
          throw new Error('observer failed');
        },
      },
      {
        event: 'rows.select',
        error: (ctx) => {
          order.push('user2:error');
          ctx.result = [{ id: 99 }];
        },
      },
    ],
  });
  await assert.rejects(
    () =>
      registry.dispatch(
        'rows.select',
        { caller: admin },
        { table: 'posts', query: selectAll() },
        async () => {
          throw boom;
        },
      ),
    (err: unknown) => err === boom,
  );
  assert.deepEqual(order, [
    'user2:error',
    'user1:error:operation',
    'sys2:error',
    'sys1:error',
  ]);
});

test('prepare exposes hasAfter and phase runners; getServices is lazy and supplies service handles', async () => {
  const order: string[] = [];
  const input = { table: 'posts', pk: 1 };
  const registry = createHookRegistry({
    user: [
      {
        event: 'rows.delete',
        before: (ctx) => {
          order.push('before');
          ctx.input.pk = 42;
        },
      },
      {
        event: 'rows.delete',
        after: (ctx) => {
          order.push(`after:${String(ctx.result)}`);
          ctx.result = false;
        },
      },
      {
        event: 'rows.delete',
        error: (ctx) => {
          order.push(`error:${ctx.phase}`);
        },
      },
    ],
  });
  const prepared = registry.prepare('rows.delete', { caller: admin }, input);
  assert.equal(prepared.hasAfter, true);
  await prepared.runBefore(input);
  assert.equal(input.pk, 42);
  const after = await prepared.runAfter(input, true);
  assert.equal(after, false);
  await prepared.runError(input, new Error('x'), 'operation');
  assert.deepEqual(order, ['before', 'after:true', 'error:operation']);

  const noAfter = createHookRegistry({
    user: [{ event: 'rows.delete', before: () => {} }],
  }).prepare('rows.delete', { caller: admin }, { table: 'posts', pk: 1 });
  assert.equal(noAfter.hasAfter, false);

  let providerCalls = 0;
  const services = {
    rows: { marker: 'rows' } as never,
    files: { marker: 'files' } as never,
    schema: { marker: 'schema' } as never,
  };
  const observed: unknown[] = [];
  const lazy = createHookRegistry({
    user: [
      {
        event: 'rows.select',
        before: (ctx) => {
          observed.push(ctx.rows, ctx.files, ctx.schema);
        },
      },
    ],
    getServices: () => {
      providerCalls++;
      return services;
    },
  });
  assert.equal(providerCalls, 0);
  await lazy.dispatch(
    'rows.select',
    { caller: admin },
    { table: 'posts', query: selectAll() },
    async () => [],
  );
  assert.equal(providerCalls, 1);
  assert.equal(observed[0], services.rows);
  assert.equal(observed[1], services.files);
  assert.equal(observed[2], services.schema);
});

// ---------------------------------------------------------------------------
// Canonical table identity / casing
// ---------------------------------------------------------------------------

test('reads via POSTS/Posts share the canonical cache and version', async () => {
  const { rows, spy, versions } = await seeded();
  await rows.insert('posts', { title: 'a', slug: 'a' }, adminCtx);
  spy.reset();

  const upper = await rows.select('POSTS', selectAll(), adminCtx);
  assert.equal(upper.length, 1);
  assert.equal(spy.counts.all, 1);

  const mixed = await rows.select('Posts', selectAll(), adminCtx);
  assert.deepEqual(mixed, upper);
  assert.equal(spy.counts.all, 1, 'Posts should hit the cache filled by POSTS');

  const lower = await rows.select('posts', selectAll(), adminCtx);
  assert.deepEqual(lower, upper);
  assert.equal(spy.counts.all, 1, 'posts should hit the cache filled by POSTS');

  const before = versions.get('posts');
  assert.equal(versions.get('POSTS'), before);
  assert.equal(versions.get('Posts'), before);
});

test('write via posts invalidates a read cached via POSTS', async () => {
  const { rows, spy, versions } = await seeded();
  await rows.insert('posts', { title: 'one', slug: 'one' }, adminCtx);
  spy.reset();

  const first = await rows.select('POSTS', selectAll(), adminCtx);
  assert.equal(first.length, 1);
  assert.equal(spy.counts.all, 1);
  // Cache hit, no SQL.
  await rows.select('POSTS', selectAll(), adminCtx);
  assert.equal(spy.counts.all, 1);

  const v0 = versions.get('POSTS');
  await rows.insert('posts', { title: 'two', slug: 'two' }, adminCtx);
  assert.equal(spy.counts.all, 2); // insert via sql.all (RETURNING)
  assert.equal(versions.get('POSTS'), v0 + 1);
  assert.equal(versions.get('posts'), v0 + 1);

  // Cached read via POSTS is now stale -> miss and fresh rows.
  const after = await rows.select('POSTS', selectAll(), adminCtx);
  assert.equal(spy.counts.all, 3);
  assert.equal(after.length, 2);

  // Update/delete through other casings also invalidate.
  await rows.update('Posts', first[0]!.id, { title: 'one-updated' }, adminCtx);
  const afterUpdate = await rows.select('posts', selectAll(), adminCtx);
  assert.ok(afterUpdate.some((r) => r.title === 'one-updated'));

  const rowToDelete = afterUpdate.find((r) => r.title === 'two');
  assert.ok(rowToDelete);
  assert.equal(await rows.delete('POSTS', rowToDelete!.id, adminCtx), true);
  const afterDelete = await rows.select('Posts', selectAll(), adminCtx);
  assert.equal(afterDelete.length, 1);
});

test('RowsService permission check denies GET SECRETS when secrets: [] shadows wildcard', async () => {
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
  await env.rows.insert('secrets', { value: 's1' }, adminCtx);

  const wildcardButDenied = userWith({
    tables: { '*': ['read', 'write', 'delete'], secrets: [] },
    folders: {},
  });
  await expectHttpError(
    env.rows.select('SECRETS', selectAll(), { caller: wildcardButDenied }),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    env.rows.select('Secrets', selectAll(), { caller: wildcardButDenied }),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    env.rows.insert('SECRETS', { value: 'x' }, { caller: wildcardButDenied }),
    403,
    'FORBIDDEN',
  );

  // Other tables still allowed through '*'.
  const posts = await env.rows.select('posts', selectAll(), { caller: wildcardButDenied });
  assert.deepEqual(posts, []);

  // A casing-insensitive match that grants read works.
  const mixedGrant = userWith({ tables: { SecretS: ['read'] }, folders: {} });
  const rows = await env.rows.select('SECRETS', selectAll(), { caller: mixedGrant });
  assert.equal(rows.length, 1);
});

test('rows hooks see the canonical stored table name regardless of requested casing', async () => {
  const seen: string[] = [];
  const { rows } = await seeded({
    hooks: [
      rowsHook({
        before: (ctx) => {
          seen.push(`${ctx.event}:${ctx.input.table}`);
        },
      }),
      rowsHook({
        after: (ctx) => {
          seen.push(`${ctx.event}:after:${ctx.input.table}`);
        },
      }),
    ],
  });

  const created = await rows.insert('Posts', { title: 'a', slug: 'a' }, adminCtx);
  await rows.select('POSTS', selectAll(), adminCtx);
  await rows.update('pOsTs', created.id, { title: 'b' }, adminCtx);
  await rows.delete('POSTS', created.id, adminCtx);

  assert.deepEqual(seen, [
    'rows.insert:posts',
    'rows.insert:after:posts',
    'rows.select:posts',
    'rows.select:after:posts',
    'rows.update:posts',
    'rows.update:after:posts',
    'rows.delete:posts',
    'rows.delete:after:posts',
  ]);
});

// ---------------------------------------------------------------------------
// selectWithAggregates
// ---------------------------------------------------------------------------

const COUNT_AGG = { fn: 'count', column: '*', alias: 'count' } as const;

test('selectWithAggregates: rows + count; count respects filter and ignores limit/offset', async () => {
  const { rows, spy } = await seeded();
  for (const [title, views] of [
    ['a', 5],
    ['b', 20],
    ['c', 15],
    ['d', 30],
  ] as const) {
    await rows.insert('posts', { title, views }, adminCtx);
  }
  spy.reset();

  const query = selectAll({
    filter: { kind: 'cmp', column: 'views', op: '>=', value: 15 },
    sort: [{ column: 'id', direction: 'asc' }],
    limit: 1,
    offset: 1,
  });
  const res = await rows.selectWithAggregates('posts', query, [COUNT_AGG], adminCtx);
  assert.deepEqual(
    res.rows.map((r) => r.title),
    ['c'],
  );
  assert.deepEqual(res.aggregates, { count: 3 });
  assert.equal(spy.counts.all, 2); // one rows query + one count query

  // Offset past the end yields no rows but the total is unchanged.
  const pastEnd = await rows.selectWithAggregates(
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
  const { rows } = await seeded();
  await rows.insert('posts', { title: 'a', views: 1 }, adminCtx);
  const none = await rows.selectWithAggregates(
    'posts',
    selectAll({ filter: { kind: 'cmp', column: 'title', op: '==', value: 'zzz' } }),
    [COUNT_AGG],
    adminCtx,
  );
  assert.deepEqual(none.rows, []);
  assert.deepEqual(none.aggregates, { count: 0 });

  const plain = await seeded({ cacheEnabled: false });
  await plain.rows.insert('posts', { title: 'x', views: 1 }, adminCtx);
  const r = await plain.rows.selectWithAggregates('posts', selectAll(), [COUNT_AGG], adminCtx);
  assert.equal(r.rows.length, 1);
  assert.deepEqual(r.aggregates, { count: 1 });
});

test('selectWithAggregates: one rows.select before hook applies to rows and count; after hook affects rows only', async () => {
  let beforeCalls = 0;
  let afterCalls = 0;
  const hooks: Hook[] = [
    {
      event: 'rows.select',
      before: (ctx) => {
        beforeCalls++;
        ctx.input.query.filter = { kind: 'cmp', column: 'title', op: '==', value: 'KEEP' };
      },
    },
    {
      event: 'rows.select',
      after: (ctx) => {
        afterCalls++;
        ctx.result = [
          ...ctx.result.map((r) => ({ ...r, tagged: true })),
          { id: 999, title: 'extra' },
        ];
      },
    },
  ];
  const { rows } = await seeded({ hooks });
  await rows.insert('posts', { title: 'KEEP', views: 1 }, adminCtx);
  await rows.insert('posts', { title: 'DROP', views: 1 }, adminCtx);

  beforeCalls = 0;
  afterCalls = 0;
  const res = await rows.selectWithAggregates('posts', selectAll(), [COUNT_AGG], adminCtx);
  assert.equal(beforeCalls, 1);
  assert.equal(afterCalls, 1);
  assert.equal(res.rows.length, 2);
  assert.equal(res.rows[0]!.title, 'KEEP');
  assert.equal(res.rows[0]!.tagged, true);
  // Count is computed from the post-hook filter on real rows; after hook does not alter it.
  assert.deepEqual(res.aggregates, { count: 1 });
});

test('selectWithAggregates: RBAC read required; denials run no hooks or SQL', async () => {
  let hookCalls = 0;
  const { rows, schema, spy } = await seeded({
    hooks: [
      rowsHook({
        before: () => {
          hookCalls++;
        },
      }),
    ],
  });
  await schema.getTable('posts');
  spy.reset();

  const run = (caller: Caller) =>
    rows.selectWithAggregates('posts', selectAll(), [COUNT_AGG], { caller });

  await expectHttpError(run(anon), 401, 'UNAUTHENTICATED');
  await expectHttpError(run(authedNoPerms), 403, 'FORBIDDEN');
  const writeOnly = userWith({ tables: { posts: ['write'] }, folders: {} });
  await expectHttpError(run(writeOnly), 403, 'FORBIDDEN');
  assert.equal(hookCalls, 0);
  assert.equal(spy.counts.all, 0);
  assert.equal(spy.counts.run, 0);

  await rows.insert('posts', { title: 'a', views: 1 }, adminCtx);
  const readOnly = userWith({ tables: { posts: ['read'] }, folders: {} });
  const res = await run(readOnly);
  assert.equal(res.rows.length, 1);
  assert.deepEqual(res.aggregates, { count: 1 });
});

test('selectWithAggregates: caches rows and counts; write/DDL invalidate both', async () => {
  const { rows, schema, spy } = await seeded();
  await rows.insert('posts', { title: 'a', views: 1 }, adminCtx);
  await rows.insert('posts', { title: 'b', views: 2 }, adminCtx);
  spy.reset();

  const query = selectAll({
    filter: { kind: 'cmp', column: 'views', op: '>', value: 0 },
  });
  const first = await rows.selectWithAggregates('posts', query, [COUNT_AGG], adminCtx);
  assert.equal(first.rows.length, 2);
  assert.deepEqual(first.aggregates, { count: 2 });
  assert.equal(spy.counts.all, 2);

  const second = await rows.selectWithAggregates('posts', query, [COUNT_AGG], adminCtx);
  assert.equal(second.rows.length, 2);
  assert.deepEqual(second.aggregates, { count: 2 });
  assert.equal(spy.counts.all, 2); // both entries hit

  // Same filter, different limit/offset: rows miss, aggregate cache still hits.
  const paged = await rows.selectWithAggregates(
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
  await rows.insert('posts', { title: 'c', views: 3 }, adminCtx);
  spy.reset();
  const afterWrite = await rows.selectWithAggregates('posts', query, [COUNT_AGG], adminCtx);
  assert.equal(afterWrite.rows.length, 3);
  assert.deepEqual(afterWrite.aggregates, { count: 3 });
  assert.equal(spy.counts.all, 2);

  // DDL bumps the version too; the count SQL is unchanged so its miss proves invalidation.
  await schema.addColumn('posts', { name: 'extra', type: 'TEXT' }, adminCtx);
  spy.reset();
  const afterDdl = await rows.selectWithAggregates('posts', query, [COUNT_AGG], adminCtx);
  assert.equal(afterDdl.rows.length, 3);
  assert.deepEqual(afterDdl.aggregates, { count: 3 });
  assert.equal(spy.counts.all, 2);
  assert.ok('extra' in afterDdl.rows[0]!);
});
