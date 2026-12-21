import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDb, makeBlob, makeCaller, fullPermissions } from './helpers/index.ts';
import { createVersionRegistry } from '../src/core/versions.ts';
import { createSchemaService } from '../src/core/schema/service.ts';
import { createRowsService } from '../src/core/rows-service.ts';
import { createFileService } from '../src/files/service.ts';
import { createHookRegistry } from '../src/core/hooks.ts';
import type { Hook, Row, SelectQuery } from '../src/types.ts';

const adminCtx = { caller: makeCaller('admin', fullPermissions()) };

function selectAll(limit = 50): SelectQuery {
  return { filter: null, select: null, sort: [], limit, offset: 0 };
}

function rowsSetup(hooks: Hook[]) {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const blob = makeBlob();
  let services: any;
  const registry = createHookRegistry({
    user: hooks,
    getServices: () => services,
  });
  const schema = createSchemaService({ sql, versions, hooks: registry });
  const files = createFileService({ blob, hooks: registry });
  const rows = createRowsService({ sql, schema, versions, cache: null, hooks: registry });
  services = { rows, files, schema };
  return { sql, versions, blob, schema, files, rows };
}

test('match gets an isolated snapshot and cannot mutate input/other matches', async () => {
  const seenBefore: number[] = [];
  const seenSecond: number[] = [];
  const env = rowsSetup([
    {
      event: 'rows.select',
      match: (ctx) => {
        ctx.input.query.limit = 0;
        return true;
      },
      before: (ctx) => {
        seenBefore.push(ctx.input.query.limit);
      },
    },
    {
      event: 'rows.select',
      match: (ctx) => {
        seenSecond.push(ctx.input.query.limit);
        return true;
      },
      before: (ctx) => {
        seenBefore.push(ctx.input.query.limit);
      },
    },
  ]);
  await env.schema.createTable(
    { name: 'posts', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }, { name: 'title', type: 'TEXT' }] },
    adminCtx,
  );
  await env.rows.insert('posts', { id: 1, title: 'x' }, adminCtx);
  const out = await env.rows.select('posts', selectAll(10), adminCtx);
  assert.equal(out.length, 1);
  assert.deepEqual(seenSecond, [10]);
  assert.deepEqual(seenBefore, [10, 10]);
});

test('rows before hook schema mutation on same table is visible to final schema resolution', async () => {
  let added = false;
  const env = rowsSetup([
    {
      event: 'rows.insert',
      before: async (ctx) => {
        if (added || ctx.input.table !== 'posts') return;
        added = true;
        await ctx.schema.addColumn(
          'posts',
          { name: 'extra', type: 'TEXT' },
          { caller: ctx.caller, skipHooks: true },
        );
      },
    },
  ]);
  await env.schema.createTable(
    { name: 'posts', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }, { name: 'title', type: 'TEXT' }] },
    adminCtx,
  );
  const row = await env.rows.insert('posts', { id: 1, title: 'x', extra: 'yes' }, adminCtx);
  assert.equal(row.extra, 'yes');
});

test('after-phase error hooks see the latest reassigned result', async () => {
  const seen: unknown[] = [];
  const env = rowsSetup([
    {
      event: 'rows.select',
      after: () => {
        throw new Error('boom');
      },
      error: (ctx) => {
        seen.push(ctx.result);
      },
    },
    {
      event: 'rows.select',
      after: (ctx) => {
        ctx.result = [{ id: 42 }] as Row[];
      },
    },
  ]);
  await env.schema.createTable(
    { name: 'posts', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }] },
    adminCtx,
  );
  await env.rows.insert('posts', { id: 1 }, adminCtx);
  await assert.rejects(() => env.rows.select('posts', selectAll(), adminCtx), /boom/);
  assert.deepEqual(seen, [[{ id: 42 }]]);
});

test('schema hooks fire, after mutations do not corrupt schema cache, errors are observable', async () => {
  const events: string[] = [];
  const sql = makeDb();
  const versions = createVersionRegistry();
  const registry = createHookRegistry({
    user: [
      {
        event: 'schema.createTable',
        before: (ctx) => {
          events.push(`before:${ctx.input.spec.name}`);
        },
        after: (ctx) => {
          events.push('after');
          ctx.result.columns.push({
            name: 'ghost',
            type: 'TEXT',
            notNull: false,
            pk: false,
            autoIncrement: false,
            default: null,
          });
        },
        error: (ctx) => {
          events.push(`error:${ctx.phase}`);
        },
      },
      {
        event: 'schema.dropTable',
        error: (ctx) => {
          events.push(`drop-error:${ctx.phase}`);
        },
      },
    ],
  });
  const schema = createSchemaService({ sql, versions, hooks: registry });
  const created = await schema.createTable(
    { name: 't', columns: [{ name: 'id', type: 'INTEGER', primaryKey: true }] },
    adminCtx,
  );
  assert.ok(created.columns.some((c) => c.name === 'ghost'));
  assert.ok(!(await schema.getTable('t')).columns.some((c) => c.name === 'ghost'));
  await assert.rejects(() =>
    schema.createTable({ name: 't', columns: [{ name: 'id', type: 'INTEGER' }] }, adminCtx),
  );
  await assert.rejects(() => schema.dropTable('missing', adminCtx));
  assert.deepEqual(events, [
    'before:t',
    'after',
    'before:t',
    'error:operation',
    'drop-error:operation',
  ]);
});

test('file batch paths normalize before RBAC/hooks and overwrite follows hook mutation', async () => {
  const blob = makeBlob();
  const seen: string[] = [];
  const registry = createHookRegistry({
    user: [
      {
        event: 'files.move',
        before: (ctx) => {
          seen.push(`${ctx.input.from}->${ctx.input.to}`);
          if (ctx.input.from === 'src/a.txt') ctx.input.overwrite = true;
        },
      },
    ],
  });
  const files = createFileService({ blob, hooks: registry });
  await blob.put('src/a.txt', new Uint8Array([1]));
  await blob.put('dest/a.txt', new Uint8Array([2]));
  const result = await files.movePrefix('/src/', '/dest/', { overwrite: false }, adminCtx);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.moved, [{ from: 'src/a.txt', to: 'dest/a.txt' }]);
  assert.deepEqual(seen, ['src/a.txt->dest/a.txt']);
  assert.ok(await blob.head('src/a.txt') === null);
});
