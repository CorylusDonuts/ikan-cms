// Table DDL routes: /tables. See HOOKS_PLAN.md §3.4 and §4.2.

import { HttpError } from '../../errors.ts';
import type { CallCtx, ColumnSpec, IndexSpec, TableSpec } from '../../types.ts';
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

function callCtx(ctx: RequestContext): CallCtx {
  return {
    caller: ctx.caller,
    ...(ctx.request !== undefined ? { request: ctx.request } : {}),
  };
}

export function createTableRoutes(deps: { schema: SchemaService }): RouteDef[] {
  const { schema } = deps;

  return [
    {
      method: 'POST',
      segments: ['tables'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const body = coerceBody(await parseJson(ctx.request));
        const created = await schema.createTable(body as unknown as TableSpec, callCtx(ctx));
        return json(created, 201);
      },
    },
    {
      method: 'DELETE',
      segments: ['tables', ':table'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        await schema.dropTable(ctx.params.table, callCtx(ctx));
        return noContent();
      },
    },
    {
      method: 'POST',
      segments: ['tables', ':table', 'columns'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const body = coerceBody(await parseJson(ctx.request));
        const updated = await schema.addColumn(
          ctx.params.table,
          body as unknown as ColumnSpec,
          callCtx(ctx),
        );
        return json(updated, 200);
      },
    },
    {
      method: 'DELETE',
      segments: ['tables', ':table', 'columns', ':column'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const updated = await schema.dropColumn(
          ctx.params.table,
          ctx.params.column,
          callCtx(ctx),
        );
        return json(updated, 200);
      },
    },
    {
      method: 'POST',
      segments: ['tables', ':table', 'indexes'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const body = coerceBody(await parseJson(ctx.request));
        const updated = await schema.createIndex(
          ctx.params.table,
          body as unknown as IndexSpec,
          callCtx(ctx),
        );
        return json(updated, 200);
      },
    },
    {
      method: 'DELETE',
      segments: ['tables', ':table', 'indexes', ':name'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const updated = await schema.dropIndex(
          ctx.params.table,
          ctx.params.name,
          callCtx(ctx),
        );
        return json(updated, 200);
      },
    },
  ];
}
