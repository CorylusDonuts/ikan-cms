// Row service: the single data-access choke point: RBAC -> hooks -> validation/compile -> SQL -> cache -> hooks.
// See HOOKS_PLAN.md §3.4 and §4.2.

import { HttpError } from '../errors.ts';
import type {
  Action,
  AggregateSpec,
  CallCtx,
  HookEventBase,
  HookEventInput,
  Row,
  SelectQuery,
  SqlDriver,
  SqlFragment,
  TableSchema,
} from '../types.ts';
import type { ByteLru } from './cache.ts';
import { runHookEvent } from './hooks.ts';
import type { HookRegistry } from './hooks.ts';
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

export type RowsService = {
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

function rowBase(
  ctx: CallCtx,
): HookEventBase<'rows.select'> | HookEventBase<'rows.insert'> | HookEventBase<'rows.update'> | HookEventBase<'rows.delete'> {
  return {
    caller: ctx.caller,
    ...(ctx.request !== undefined ? { request: ctx.request } : {}),
  } as HookEventBase<'rows.select'>;
}

export function createRowsService(deps: {
  sql: SqlDriver;
  schema: SchemaService;
  versions: VersionRegistry;
  cache: ByteLru<Row[]> | null;
  hooks?: HookRegistry;
}): RowsService {
  const { sql, schema: schemaService, versions } = deps;
  const cache = deps.cache ?? null;
  const hooks = deps.hooks;

  async function getSchema(table: string): Promise<TableSchema> {
    return schemaService.getTable(table);
  }

  async function resolveSchema(tableInput: string): Promise<TableSchema> {
    return getSchema(tableInput);
  }

  async function fetchRows(
    tableSchema: TableSchema,
    validated: SelectQuery,
  ): Promise<Row[]> {
    const name = tableSchema.name;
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

  async function runSelect(
    table: string,
    query: SelectQuery,
    aggregates: AggregateSpec[] | null,
    ctx: CallCtx,
  ): Promise<{ rows: Row[]; aggregates: Record<string, number> }> {
    const tableSchema = await getSchema(table);
    const initialName = tableSchema.name;
    assertTablePermission(initialName, 'read', ctx);

    const input: HookEventInput<'rows.select'> = { table: initialName, query };
    const values: Record<string, number> = {};

    const rows = await runHookEvent(
      hooks,
      ctx.skipHooks,
      'rows.select',
      rowBase(ctx),
      input,
      async (finalInput) => {
        const finalSchema = await resolveSchema(finalInput.table);
        const finalName = finalSchema.name;
        const validated = validateSelectQuery(finalInput.query, finalSchema);
        const fetched = await fetchRows(finalSchema, validated);

        if (aggregates !== null) {
          for (const spec of aggregates) {
            const fragment = compileAggregate(sql.dialect, finalSchema, validated, spec);
            let buffered: Row[];
            if (cache === null) {
              const result = await sql.all<Row>(fragment.sql, fragment.params);
              buffered = [{ n: Number(result[0]?.count ?? 0) }];
            } else {
              const key = `c|v1|${versions.get(finalName)}|${fragment.sql}|${JSON.stringify(fragment.params)}`;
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
        }

        return fetched;
      },
      { cloneResult: true },
    );

    return { rows, aggregates: values };
  }

  async function select(table: string, query: SelectQuery, ctx: CallCtx): Promise<Row[]> {
    const result = await runSelect(table, query, null, ctx);
    return result.rows;
  }

  async function selectWithAggregates(
    table: string,
    query: SelectQuery,
    aggregates: AggregateSpec[],
    ctx: CallCtx,
  ): Promise<{ rows: Row[]; aggregates: Record<string, number> }> {
    return runSelect(table, query, aggregates, ctx);
  }

  async function insert(table: string, values: Row, ctx: CallCtx): Promise<Row> {
    const tableSchema = await getSchema(table);
    const initialName = tableSchema.name;
    assertTablePermission(initialName, 'write', ctx);

    const input: HookEventInput<'rows.insert'> = { table: initialName, values };
    return runHookEvent(
      hooks,
      ctx.skipHooks,
      'rows.insert',
      rowBase(ctx),
      input,
      async (finalInput) => {
        const finalSchema = await resolveSchema(finalInput.table);
        const finalName = finalSchema.name;
        const fragment = compileInsert(sql.dialect, finalSchema, finalInput.values ?? {});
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
        versions.bump(finalName);
        return row;
      },
    );
  }

  async function update(
    table: string,
    pk: unknown,
    values: Row,
    ctx: CallCtx,
  ): Promise<Row | null> {
    const tableSchema = await getSchema(table);
    const initialName = tableSchema.name;
    assertTablePermission(initialName, 'write', ctx);

    const input: HookEventInput<'rows.update'> = { table: initialName, pk, values };
    const result = await runHookEvent(
      hooks,
      ctx.skipHooks,
      'rows.update',
      rowBase(ctx),
      input,
      async (finalInput) => {
        const finalSchema = await resolveSchema(finalInput.table);
        const finalName = finalSchema.name;
        const fragment = compileUpdate(
          sql.dialect,
          finalSchema,
          finalInput.pk,
          finalInput.values ?? {},
        );
        let rows: Row[];
        try {
          rows = await sql.all<Row>(fragment.sql, fragment.params);
        } catch (err) {
          throw mapDriverError(err);
        }
        const row = rows[0] ?? null;
        if (row !== null) versions.bump(finalName);
        return row;
      },
    );
    return result;
  }

  async function remove(table: string, pk: unknown, ctx: CallCtx): Promise<boolean> {
    const tableSchema = await getSchema(table);
    const initialName = tableSchema.name;
    assertTablePermission(initialName, 'delete', ctx);

    const input: HookEventInput<'rows.delete'> = { table: initialName, pk };
    const result = await runHookEvent(
      hooks,
      ctx.skipHooks,
      'rows.delete',
      rowBase(ctx),
      input,
      async (finalInput) => {
        const finalSchema = await resolveSchema(finalInput.table);
        const finalName = finalSchema.name;
        const fragment: SqlFragment = compileDelete(sql.dialect, finalSchema, finalInput.pk);
        let changes: number;
        try {
          const result = await sql.run(fragment.sql, fragment.params);
          changes = result.changes;
        } catch (err) {
          throw mapDriverError(err);
        }
        const deleted = changes > 0;
        if (deleted) versions.bump(finalName);
        return deleted;
      },
    );
    return result;
  }

  return { select, selectWithAggregates, insert, update, delete: remove };
}
