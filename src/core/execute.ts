// The single data-access choke point: RBAC -> hooks -> validation/compile -> SQL -> cache -> hooks.
// See PLAN.md §4.8.

import { HttpError } from '../errors.ts';
import type {
  Action,
  AggregateSpec,
  BeforeQueryCtx,
  CallCtx,
  Hooks,
  Row,
  SelectQuery,
  SqlDriver,
  SqlFragment,
  TableSchema,
} from '../types.ts';
import type { ByteLru } from './cache.ts';
import { runAfterRead, runAfterWrite, runBeforeQuery } from './hooks.ts';
import { canTable, denied } from './permissions.ts';
import {
  compileAggregate,
  compileDelete,
  compileInsert,
  compileSelect,
  compileUpdate,
} from './query/compile.ts';
import { validateSelectQuery } from './query/validate.ts';
import type { SchemaService } from './schema/service.ts';
import type { VersionRegistry } from './versions.ts';

export type Executor = {
  select(table: string, query: SelectQuery, ctx: CallCtx): Promise<Row[]>;
  selectWithAggregates(
    table: string,
    query: SelectQuery,
    aggregates: AggregateSpec[],
    ctx: CallCtx,
  ): Promise<{ rows: Row[]; aggregates: Record<string, number> }>;
  insert(table: string, values: Row, ctx: CallCtx): Promise<Row>;
  update(table: string, pk: unknown, values: Row, ctx: CallCtx): Promise<Row | null>;
  delete(table: string, pk: unknown, ctx: CallCtx): Promise<boolean>;
};

/**
 * Map driver constraint errors to HttpErrors. HttpErrors pass through
 * unchanged; unrecognized errors are returned unchanged (rethrow as-is).
 */
function mapDriverError(err: unknown): unknown {
  if (err instanceof HttpError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (/UNIQUE constraint failed/i.test(message)) {
    return new HttpError(409, 'CONFLICT', message);
  }
  if (/NOT NULL constraint failed/i.test(message)) {
    return new HttpError(400, 'VALIDATION', message);
  }
  return err;
}

function assertTablePermission(table: string, action: Action, ctx: CallCtx): void {
  if (!canTable(ctx.caller.permissions, table, action)) {
    throw denied(ctx.caller);
  }
}

export function createExecutor(deps: {
  sql: SqlDriver;
  schema: SchemaService;
  versions: VersionRegistry;
  cache: ByteLru<Row[]> | null;
  hooks?: Hooks;
}): Executor {
  const { sql, schema: schemaService, versions } = deps;
  const cache = deps.cache ?? null;
  const hooks = deps.hooks;

  async function getSchema(table: string): Promise<TableSchema> {
    return schemaService.getTable(table);
  }

  function buildBeforeCtx(
    action: BeforeQueryCtx['action'],
    table: string,
    query: SelectQuery | null,
    values: Record<string, unknown> | null,
    pk: unknown,
    ctx: CallCtx,
  ): BeforeQueryCtx {
    return {
      action,
      table,
      query,
      values,
      pk,
      caller: ctx.caller,
      request: ctx.request,
    };
  }

  type PreparedSelect = {
    tableSchema: TableSchema;
    name: string;
    validated: SelectQuery;
  };

  async function prepareSelect(
    table: string,
    query: SelectQuery,
    ctx: CallCtx,
  ): Promise<PreparedSelect> {
    const tableSchema = await getSchema(table);
    const name = tableSchema.name;
    assertTablePermission(name, 'read', ctx);

    const hookCtx = buildBeforeCtx('select', name, query, null, null, ctx);
    await runBeforeQuery(hooks, hookCtx);
    const effectiveQuery = hookCtx.query ?? query;

    const validated = validateSelectQuery(effectiveQuery, tableSchema);
    return { tableSchema, name, validated };
  }

  async function fetchRows(
    name: string,
    tableSchema: TableSchema,
    validated: SelectQuery,
  ): Promise<Row[]> {
    const fragment = compileSelect(sql.dialect, tableSchema, validated);
    if (cache === null) {
      return sql.all<Row>(fragment.sql, fragment.params);
    }
    const key = `q|v1|${versions.get(name)}|${fragment.sql}|${JSON.stringify(fragment.params)}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const rows = await sql.all<Row>(fragment.sql, fragment.params);
    cache.set(key, rows);
    return rows;
  }

  async function runSelectAfterRead(name: string, rows: Row[], ctx: CallCtx): Promise<Row[]> {
    return runAfterRead(hooks, {
      action: 'select',
      table: name,
      rows,
      caller: ctx.caller,
      request: ctx.request,
    });
  }

  async function select(table: string, query: SelectQuery, ctx: CallCtx): Promise<Row[]> {
    const { tableSchema, name, validated } = await prepareSelect(table, query, ctx);
    const rows = await fetchRows(name, tableSchema, validated);
    return runSelectAfterRead(name, rows, ctx);
  }

  async function selectWithAggregates(
    table: string,
    query: SelectQuery,
    aggregates: AggregateSpec[],
    ctx: CallCtx,
  ): Promise<{ rows: Row[]; aggregates: Record<string, number> }> {
    const { tableSchema, name, validated } = await prepareSelect(table, query, ctx);
    const rows = await fetchRows(name, tableSchema, validated);

    const values: Record<string, number> = {};
    for (const spec of aggregates) {
      const fragment = compileAggregate(sql.dialect, tableSchema, validated, spec);
      let buffered: Row[];
      if (cache === null) {
        const result = await sql.all<Row>(fragment.sql, fragment.params);
        buffered = [{ n: Number(result[0]?.count ?? 0) }];
      } else {
        const key = `c|v1|${versions.get(name)}|${fragment.sql}|${JSON.stringify(fragment.params)}`;
        const cached = cache.get(key);
        if (cached !== undefined) {
          buffered = cached;
        } else {
          const result = await sql.all<Row>(fragment.sql, fragment.params);
          buffered = [{ n: Number(result[0]?.count ?? 0) }];
          cache.set(key, buffered);
        }
      }
      values[spec.alias] = Number(buffered[0]?.n ?? 0);
    }

    const finalRows = await runSelectAfterRead(name, rows, ctx);
    return { rows: finalRows, aggregates: values };
  }

  async function insert(table: string, values: Row, ctx: CallCtx): Promise<Row> {
    const tableSchema = await getSchema(table);
    const name = tableSchema.name;
    assertTablePermission(name, 'write', ctx);

    const hookCtx = buildBeforeCtx('insert', name, null, values, null, ctx);
    await runBeforeQuery(hooks, hookCtx);
    const effectiveValues = hookCtx.values ?? {};

    const fragment = compileInsert(sql.dialect, tableSchema, effectiveValues);
    let rows: Row[];
    try {
      rows = await sql.all<Row>(fragment.sql, fragment.params);
    } catch (err) {
      throw mapDriverError(err);
    }
    const row = rows[0];
    if (row === undefined) {
      throw new HttpError(500, 'INTERNAL', 'insert did not return a row');
    }
    versions.bump(name);

    const final = await runAfterWrite(hooks, {
      action: 'insert',
      table: name,
      result: row,
      caller: ctx.caller,
      request: ctx.request,
    });
    return final as Row;
  }

  async function update(
    table: string,
    pk: unknown,
    values: Row,
    ctx: CallCtx,
  ): Promise<Row | null> {
    const tableSchema = await getSchema(table);
    const name = tableSchema.name;
    assertTablePermission(name, 'write', ctx);

    const hookCtx = buildBeforeCtx('update', name, null, values, pk, ctx);
    await runBeforeQuery(hooks, hookCtx);
    const effectiveValues = hookCtx.values ?? {};

    const fragment = compileUpdate(sql.dialect, tableSchema, hookCtx.pk, effectiveValues);
    let rows: Row[];
    try {
      rows = await sql.all<Row>(fragment.sql, fragment.params);
    } catch (err) {
      throw mapDriverError(err);
    }
    const row = rows[0] ?? null;
    if (row !== null) versions.bump(name);

    return runAfterWrite(hooks, {
      action: 'update',
      table: name,
      result: row,
      caller: ctx.caller,
      request: ctx.request,
    });
  }

  async function remove(table: string, pk: unknown, ctx: CallCtx): Promise<boolean> {
    const tableSchema = await getSchema(table);
    const name = tableSchema.name;
    assertTablePermission(name, 'delete', ctx);

    const hookCtx = buildBeforeCtx('delete', name, null, null, pk, ctx);
    await runBeforeQuery(hooks, hookCtx);

    const fragment: SqlFragment = compileDelete(sql.dialect, tableSchema, hookCtx.pk);
    let changes: number;
    try {
      const result = await sql.run(fragment.sql, fragment.params);
      changes = result.changes;
    } catch (err) {
      throw mapDriverError(err);
    }
    const deleted = changes > 0;
    if (deleted) versions.bump(name);

    await runAfterWrite(hooks, {
      action: 'delete',
      table: name,
      result: null,
      caller: ctx.caller,
      request: ctx.request,
    });
    return deleted;
  }

  return { select, selectWithAggregates, insert, update, delete: remove };
}
