// GET /schema route. See PLAN.md §4.10.

import { anyTablePermission } from '../../core/permissions.ts';
import type { SchemaService } from '../../core/schema/service.ts';
import type { TableSchema } from '../../types.ts';
import type { RequestContext, RouteDef } from '../router.ts';
import { json } from '../response.ts';

function stripHidden(schema: TableSchema, hidden: string[] | undefined): TableSchema {
  const hiddenSet = new Set((hidden ?? []).map((c) => c.toLowerCase()));
  return {
    ...schema,
    columns: schema.columns
      .filter((column) => !hiddenSet.has(column.name.toLowerCase()))
      .map((column) => ({ ...column })),
    primaryKey: schema.primaryKey.filter((column) => !hiddenSet.has(column.toLowerCase())),
    indexes: schema.indexes.map((index) => ({
      ...index,
      columns: [...index.columns],
    })),
  };
}

function buildHiddenMap(
  hidden: Record<string, string[]> | undefined,
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (hidden === undefined) return map;
  for (const [table, columns] of Object.entries(hidden)) {
    map.set(table.toLowerCase(), columns);
  }
  return map;
}

export function createSchemaRoutes(deps: {
  schema: SchemaService;
  hiddenColumns?: Record<string, string[]>;
}): RouteDef[] {
  const { schema: schemaService, hiddenColumns } = deps;
  const hiddenMap = buildHiddenMap(hiddenColumns);

  return [
    {
      method: 'GET',
      segments: ['schema'],
      handler: async (ctx: RequestContext): Promise<Response> => {
        const schemas = await schemaService.listAllSchemas({ includeSystem: true });
        const visible = schemas.filter((s) => anyTablePermission(ctx.caller.permissions, s.name));
        const mapped = visible.map((s) =>
          stripHidden(s, hiddenMap.get(s.name.toLowerCase())),
        );
        return json(mapped);
      },
    },
  ];
}
