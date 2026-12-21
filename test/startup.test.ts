import test from 'node:test';
import assert from 'node:assert/strict';
import { makeBlob, makeDb, makeTestConfig } from './helpers/index.ts';
import { HttpError } from '../src/errors.ts';
import type { CmsConfig, Hook, StartupCtx, TableSpec } from '../src/types.ts';
import { createVersionRegistry } from '../src/core/versions.ts';
import { createSchemaService } from '../src/core/schema/service.ts';
import type { SchemaService } from '../src/core/schema/service.ts';
import { createHookRegistry } from '../src/core/hooks.ts';
import { createStartupGate } from '../src/core/startup.ts';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withSchemaSpy(schema: SchemaService): { schema: SchemaService; calls: TableSpec[][] } {
  const calls: TableSpec[][] = [];
  const wrapped: SchemaService = {
    ...schema,
    ensureSchema: async (specs: TableSpec[]) => {
      calls.push(specs);
      return schema.ensureSchema(specs);
    },
  };
  return { schema: wrapped, calls };
}

function hooksFor(config: CmsConfig): ReturnType<typeof createHookRegistry> {
  return createHookRegistry({ user: config.hooks ?? [] });
}

function startupHook(before: (ctx: { input: StartupCtx }) => Promise<void> | void): Hook {
  return { event: 'lifecycle.startup', before };
}

test('ensureStarted runs systemMigrate before lifecycle.startup hooks, sequentially', async () => {
  const sql = makeDb();
  const blob = makeBlob();
  const events: string[] = [];
  const config = makeTestConfig({
    sql,
    blob,
    hooks: [
      startupHook(() => {
        events.push('hook1:start');
        assert.ok(events.includes('migrate:end'));
        events.push('hook1:end');
      }),
      startupHook(async () => {
        events.push('hook2:start');
        assert.ok(events.includes('hook1:end'));
        await delay(5);
        events.push('hook2:end');
      }),
    ],
  });
  const schema = createSchemaService({ sql, versions: createVersionRegistry() });
  const gate = createStartupGate({
    getConfig: () => config,
    systemMigrate: async () => {
      events.push('migrate:start');
      await delay(5);
      events.push('migrate:end');
    },
    schema,
    hooks: hooksFor(config),
  });

  await gate.ensureStarted({});
  assert.deepEqual(events, [
    'migrate:start',
    'migrate:end',
    'hook1:start',
    'hook1:end',
    'hook2:start',
    'hook2:end',
  ]);
});

test('lifecycle.startup hooks are sequential and share one StartupCtx input', async () => {
  const sql = makeDb();
  const blob = makeBlob();
  const events: string[] = [];
  const seen: StartupCtx[] = [];
  const config = makeTestConfig({
    sql,
    blob,
    hooks: [
      startupHook(async ({ input }) => {
        seen.push(input);
        events.push('h1:start');
        await delay(10);
        events.push('h1:end');
      }),
      startupHook(({ input }) => {
        seen.push(input);
        events.push('h2');
      }),
    ],
  });
  const schema = createSchemaService({ sql, versions: createVersionRegistry() });
  const gate = createStartupGate({
    getConfig: () => config,
    systemMigrate: async () => {},
    schema,
    hooks: hooksFor(config),
  });

  await gate.ensureStarted('env');
  assert.deepEqual(events, ['h1:start', 'h1:end', 'h2']);
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1]);
  assert.equal(seen[0]!.sql, sql);
  assert.equal(seen[0]!.blob, blob);
  assert.equal(seen[0]!.config, config);
  assert.equal(typeof seen[0]!.ensureSchema, 'function');
});

test('StartupCtx.ensureSchema delegates to schema.ensureSchema and rejects _cms_* specs', async () => {
  const sql = makeDb();
  const blob = makeBlob();
  const capturedCtxs: StartupCtx[] = [];
  const baseSchema = createSchemaService({ sql, versions: createVersionRegistry() });
  const { schema, calls } = withSchemaSpy(baseSchema);
  const config = makeTestConfig({
    sql,
    blob,
    hooks: [
      startupHook(({ input }) => {
        capturedCtxs.push(input);
      }),
    ],
  });
  const gate = createStartupGate({
    getConfig: () => config,
    systemMigrate: async () => {},
    schema,
    hooks: hooksFor(config),
  });

  await gate.ensureStarted(null);
  assert.equal(capturedCtxs.length, 1);
  const captured = capturedCtxs[0]!;

  const specs: TableSpec[] = [
    {
      name: 'notes',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'body', type: 'TEXT' },
      ],
    },
  ];
  await captured.ensureSchema(specs);
  assert.equal(calls.length, 1);
  assert.equal(calls[0], specs);

  const table = await schema.getTable('notes');
  assert.equal(table.name, 'notes');

  await assert.rejects(
    () =>
      captured.ensureSchema([
        { name: '_cms_evil', columns: [{ name: 'id', type: 'INTEGER' }] },
      ]),
    (err: unknown) =>
      err instanceof HttpError && err.status === 400 && err.code === 'VALIDATION',
  );
  const tables = await schema.listTables();
  assert.ok(!tables.includes('_cms_evil'));
});

test('ensureStarted works with no hooks configured', async () => {
  let migrateCalls = 0;
  const config = makeTestConfig();
  const schema = createSchemaService({
    sql: config.sql,
    versions: createVersionRegistry(),
  });
  const gate = createStartupGate({
    getConfig: () => config,
    systemMigrate: async () => {
      migrateCalls++;
    },
    schema,
  });
  await gate.ensureStarted(undefined);
  assert.equal(migrateCalls, 1);
});

test('ensureStarted failure resets the memo and retries on the next call', async () => {
  let getConfigCalls = 0;
  let migrateCalls = 0;
  let hookCalls = 0;
  let failMigrate = true;
  let failHook = true;
  const env = { request: 'env' };
  const config = makeTestConfig({
    hooks: [
      startupHook(() => {
        hookCalls++;
        if (failHook) throw new Error('hook boom');
      }),
    ],
  });
  const schema = createSchemaService({
    sql: config.sql,
    versions: createVersionRegistry(),
  });
  const gate = createStartupGate({
    getConfig: (e) => {
      getConfigCalls++;
      assert.equal(e, env);
      return config;
    },
    systemMigrate: async () => {
      migrateCalls++;
      if (failMigrate) throw new Error('migrate boom');
    },
    schema,
    hooks: hooksFor(config),
  });

  await assert.rejects(() => gate.ensureStarted(env), (err: unknown) => {
    assert.ok(err instanceof Error);
    return err.message === 'migrate boom';
  });
  assert.equal(getConfigCalls, 1);
  assert.equal(migrateCalls, 1);
  assert.equal(hookCalls, 0);

  failMigrate = false;
  await assert.rejects(() => gate.ensureStarted(env), (err: unknown) => {
    assert.ok(err instanceof Error);
    return err.message === 'hook boom';
  });
  assert.equal(getConfigCalls, 2);
  assert.equal(migrateCalls, 2);
  assert.equal(hookCalls, 1);

  failHook = false;
  await gate.ensureStarted(env);
  assert.equal(getConfigCalls, 3);
  assert.equal(migrateCalls, 3);
  assert.equal(hookCalls, 2);

  await gate.ensureStarted(env);
  assert.equal(getConfigCalls, 3);
  assert.equal(migrateCalls, 3);
  assert.equal(hookCalls, 2);
});

test('concurrent ensureStarted calls share one promise and getConfig runs once', async () => {
  let getConfigCalls = 0;
  let migrateCalls = 0;
  let hookCalls = 0;
  const seenEnvs: unknown[] = [];
  const envObj = { id: 'env-1' };
  const config = makeTestConfig({
    hooks: [
      startupHook(async () => {
        hookCalls++;
        await delay(10);
      }),
    ],
  });
  const schema = createSchemaService({
    sql: config.sql,
    versions: createVersionRegistry(),
  });
  const gate = createStartupGate({
    getConfig: (e) => {
      getConfigCalls++;
      seenEnvs.push(e);
      return config;
    },
    systemMigrate: async () => {
      migrateCalls++;
      await delay(10);
    },
    schema,
    hooks: hooksFor(config),
  });

  const p1 = gate.ensureStarted(envObj);
  const p2 = gate.ensureStarted(envObj);
  const p3 = gate.ensureStarted(envObj);
  assert.equal(p1, p2);
  assert.equal(p2, p3);
  await Promise.all([p1, p2, p3]);

  assert.equal(getConfigCalls, 1);
  assert.equal(migrateCalls, 1);
  assert.equal(hookCalls, 1);
  assert.equal(seenEnvs.length, 1);
  assert.equal(seenEnvs[0], envObj);

  await gate.ensureStarted(envObj);
  assert.equal(getConfigCalls, 1);
  assert.equal(migrateCalls, 1);
  assert.equal(hookCalls, 1);
});

test('migrate resolves config and runs systemMigrate only (no hooks, not memoized)', async () => {
  const seenEnvs: unknown[] = [];
  const seenConfigs: CmsConfig[] = [];
  let getConfigCalls = 0;
  let migrateCalls = 0;
  let hookCalls = 0;
  const config = makeTestConfig({
    hooks: [
      startupHook(() => {
        hookCalls++;
      }),
    ],
  });
  const schema = createSchemaService({
    sql: config.sql,
    versions: createVersionRegistry(),
  });
  const gate = createStartupGate({
    getConfig: (e) => {
      getConfigCalls++;
      seenEnvs.push(e);
      return config;
    },
    systemMigrate: async (c) => {
      migrateCalls++;
      seenConfigs.push(c);
    },
    schema,
    hooks: hooksFor(config),
  });

  const env = { a: 1 };
  await gate.migrate(env);
  await gate.migrate(env);

  assert.equal(getConfigCalls, 2);
  assert.equal(migrateCalls, 2);
  assert.equal(hookCalls, 0);
  assert.equal(seenEnvs[0], env);
  assert.equal(seenEnvs[1], env);
  assert.equal(seenConfigs[0], config);
  assert.equal(seenConfigs[1], config);

  let fail = true;
  const failingGate = createStartupGate({
    getConfig: () => config,
    systemMigrate: async () => {
      if (fail) throw new Error('migrate failed');
    },
    schema,
    hooks: hooksFor(config),
  });
  await assert.rejects(() => failingGate.migrate(env), /migrate failed/);
  fail = false;
  await failingGate.migrate(env);

  await gate.ensureStarted(env);
  assert.equal(getConfigCalls, 3);
  assert.equal(migrateCalls, 3);
  assert.equal(hookCalls, 1);
});
