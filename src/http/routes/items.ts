// /items/:table[/:pk] routes. See PLAN.md §4.10.

import { HttpError } from '../../errors.ts';
import { canTable, denied } from '../../core/permissions.ts';
import type { RowsService } from '../../core/rows-service.ts';
import type { SchemaService } from '../../core/schema/service.ts';
import type { CallCtx, CmsConfig, Literal, Row } from '../../types.ts';
import type { RequestContext, RouteDef } from '../router.ts';
import { json, noContent } from '../response.ts';
import { coerceBody, parseAggregates, parsePk, parseRowQuery } from '../query.ts';

function callCtx(ctx: RequestContext): CallCtx {
  return { caller: ctx.caller, request: ctx.request };
}

async function parseJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, 'VALIDATION', 'invalid JSON body');
  }
}

function notFound(table: string): HttpError {
  return new HttpError(404, 'NOT_FOUND', `row not found: ${table}`);
}

export function createItemRoutes(deps: {
  rows: RowsService;
  schema: SchemaService;
  cfg: CmsConfig;
}): RouteDef[] {
  const { rows, schema: schemaService, cfg } = deps;

  return [
    {
      method: 'GET',
      segments: ['items', ':table'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const table = ctx.params.table!;
        if (!canTable(ctx.caller.permissions, table, 'read')) throw denied(ctx.caller);
        const schema = await schemaService.getTable(table);
        const q = parseRowQuery(ctx.query, schema, {
          defaultLimit: cfg.defaultLimit ?? 50,
          maxLimit: cfg.maxLimit ?? 200,
        });
        const aggregates = parseAggregates(ctx.query.get('aggregate'));
        if (aggregates.length > 0) {
          const result = await rows.selectWithAggregates(table, q, aggregates, callCtx(ctx));
          return json(result.rows, 200, {
            limit: q.limit,
            offset: q.offset,
            aggregates: result.aggregates,
          });
        }
        const resultRows = await rows.select(table, q, callCtx(ctx));
        return json(resultRows, 200, { limit: q.limit, offset: q.offset });
      },
    },
    {
      method: 'POST',
      segments: ['items', ':table'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const table = ctx.params.table!;
        if (!canTable(ctx.caller.permissions, table, 'write')) throw denied(ctx.caller);
        const body = coerceBody(await parseJson(ctx.request));
        const row: Row = await rows.insert(table, body, callCtx(ctx));
        return json(row, 201);
      },
    },
    {
      method: 'GET',
      segments: ['items', ':table', ':pk'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const table = ctx.params.table!;
        if (!canTable(ctx.caller.permissions, table, 'read')) throw denied(ctx.caller);
        const schema = await schemaService.getTable(table);
        const pk = parsePk(ctx.params.pk!, schema);
        const pkCol = schema.primaryKey[0]!;
        const foundRows = await rows.select(
          table,
          {
            filter: { kind: 'cmp', column: pkCol, op: '==', value: pk as Literal },
            select: null,
            sort: [],
            limit: 1,
            offset: 0,
          },
          callCtx(ctx),
        );
        const row = foundRows[0];
        if (row === undefined) throw notFound(table);
        return json(row);
      },
    },
    {
      method: 'PATCH',
      segments: ['items', ':table', ':pk'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const table = ctx.params.table!;
        if (!canTable(ctx.caller.permissions, table, 'write')) throw denied(ctx.caller);
        const schema = await schemaService.getTable(table);
        const pk = parsePk(ctx.params.pk!, schema);
        const body = coerceBody(await parseJson(ctx.request));
        const pkCol = schema.primaryKey[0]!;
        for (const key of Object.keys(body)) {
          if (key.toLowerCase() === pkCol.toLowerCase()) {
            throw new HttpError(400, 'VALIDATION', 'cannot update primary key');
          }
        }
        const row = await rows.update(table, pk, body, callCtx(ctx));
        if (row === null) throw notFound(table);
        return json(row);
      },
    },
    {
      method: 'DELETE',
      segments: ['items', ':table', ':pk'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const table = ctx.params.table!;
        if (!canTable(ctx.caller.permissions, table, 'delete')) throw denied(ctx.caller);
        const schema = await schemaService.getTable(table);
        const pk = parsePk(ctx.params.pk!, schema);
        const deleted = await rows.delete(table, pk, callCtx(ctx));
        if (!deleted) throw notFound(table);
        return noContent();
      },
    },
  ];
}
