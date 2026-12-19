// Table DDL routes: /tables. See PLAN.md §4.10.

import { HttpError } from '../../errors.ts';
import type { Action, Caller, ColumnSpec, IndexSpec, TableSpec } from '../../types.ts';
import { canTable, denied } from '../../core/permissions.ts';
import { isSystemTable, validateIdent } from '../../core/schema/ddl.ts';
import type { SchemaService } from '../../core/schema/service.ts';
import type { RequestContext, RouteDef } from '../router.ts';
import { coerceBody } from '../query.ts';
import { json, noContent } from '../response.ts';

async function parseJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, 'VALIDATION', 'invalid JSON body');
  }
}

/**
 * Validate a user-supplied table name, reject system tables, then enforce
 * `action` on that table. System-table rejection happens before permission
 * checks so it is reported as VALIDATION even for callers with `*`.
 */
function requireTable(caller: Caller, table: string, action: Action): void {
  validateIdent(table, { allowSystem: true });
  if (isSystemTable(table)) {
    throw new HttpError(400, 'VALIDATION', 'system tables cannot be modified');
  }
  if (!canTable(caller.permissions, table, action)) {
    throw denied(caller);
  }
}

export function createTableRoutes(deps: { schema: SchemaService }): RouteDef[] {
  const { schema } = deps;

  return [
    {
      method: 'POST',
      segments: ['tables'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const body = coerceBody(await parseJson(ctx.request));
        if (typeof body.name !== 'string' || body.name === '') {
          throw new HttpError(400, 'VALIDATION', 'name must be a non-empty string');
        }
        requireTable(ctx.caller, body.name, 'write');
        const created = await schema.createTable(body as unknown as TableSpec);
        return json(created, 201);
      },
    },
    {
      method: 'DELETE',
      segments: ['tables', ':table'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const table = ctx.params.table;
        requireTable(ctx.caller, table, 'delete');
        await schema.dropTable(table);
        return noContent();
      },
    },
    {
      method: 'POST',
      segments: ['tables', ':table', 'columns'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const table = ctx.params.table;
        requireTable(ctx.caller, table, 'write');
        const body = coerceBody(await parseJson(ctx.request));
        const updated = await schema.addColumn(table, body as unknown as ColumnSpec);
        return json(updated, 200);
      },
    },
    {
      method: 'DELETE',
      segments: ['tables', ':table', 'columns', ':column'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const table = ctx.params.table;
        const column = ctx.params.column;
        requireTable(ctx.caller, table, 'delete');
        validateIdent(column);
        const updated = await schema.dropColumn(table, column);
        return json(updated, 200);
      },
    },
    {
      method: 'POST',
      segments: ['tables', ':table', 'indexes'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const table = ctx.params.table;
        requireTable(ctx.caller, table, 'write');
        const body = coerceBody(await parseJson(ctx.request));
        const updated = await schema.createIndex(table, body as unknown as IndexSpec);
        return json(updated, 200);
      },
    },
    {
      method: 'DELETE',
      segments: ['tables', ':table', 'indexes', ':name'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const table = ctx.params.table;
        const name = ctx.params.name;
        requireTable(ctx.caller, table, 'delete');
        const updated = await schema.dropIndex(table, name);
        return json(updated, 200);
      },
    },
  ];
}
