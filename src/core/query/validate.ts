import { HttpError } from '../../errors.ts';
import type { FilterExpr, SelectQuery, SortSpec, TableSchema } from '../../types.ts';

export const MAX_FILTER_DEPTH = 100;
export const MAX_FILTER_NODES = 2000;
export const MAX_FILTER_TOKENS = 4096;

type LimitFrame = { node: FilterExpr; depth: number };

// Iterative limit check so hostile/deep hand-built ASTs fail as VALIDATION
// rather than overflowing the call stack.
export function assertExprLimits(expr: FilterExpr): void {
  let count = 0;
  const stack: LimitFrame[] = [{ node: expr, depth: 0 }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    count += 1;
    if (count > MAX_FILTER_NODES) {
      throw new HttpError(400, 'VALIDATION', 'filter: expression too complex');
    }
    if (frame.depth > MAX_FILTER_DEPTH) {
      throw new HttpError(400, 'VALIDATION', 'filter: expression too deeply nested');
    }
    const node = frame.node;
    switch (node.kind) {
      case 'and':
      case 'or':
        stack.push({ node: node.left, depth: frame.depth + 1 });
        stack.push({ node: node.right, depth: frame.depth + 1 });
        break;
      case 'not':
        stack.push({ node: node.expr, depth: frame.depth + 1 });
        break;
      case 'cmp':
      case 'isNull':
      case 'contains':
        break;
    }
  }
}

function columnMap(schema: TableSchema): Map<string, string> {
  const map = new Map<string, string>();
  for (const column of schema.columns) {
    const key = column.name.toLowerCase();
    if (!map.has(key)) map.set(key, column.name);
  }
  return map;
}

function resolveColumn(map: Map<string, string>, name: string, context: string): string {
  if (typeof name !== 'string') {
    throw new HttpError(400, 'VALIDATION', `${context}: invalid column`);
  }
  const canonical = map.get(name.toLowerCase());
  if (canonical === undefined) {
    throw new HttpError(400, 'VALIDATION', `${context}: unknown column "${name}"`);
  }
  return canonical;
}

export function validateFilter(expr: FilterExpr, schema: TableSchema): FilterExpr {
  assertExprLimits(expr);
  const map = columnMap(schema);
  return validateNode(expr, map);
}

function validateNode(expr: FilterExpr, map: Map<string, string>): FilterExpr {
  switch (expr.kind) {
    case 'and':
      return { kind: 'and', left: validateNode(expr.left, map), right: validateNode(expr.right, map) };
    case 'or':
      return { kind: 'or', left: validateNode(expr.left, map), right: validateNode(expr.right, map) };
    case 'not':
      return { kind: 'not', expr: validateNode(expr.expr, map) };
    case 'cmp':
      return {
        kind: 'cmp',
        column: resolveColumn(map, expr.column, 'filter'),
        op: expr.op,
        value: expr.value,
      };
    case 'isNull':
      return {
        kind: 'isNull',
        column: resolveColumn(map, expr.column, 'filter'),
        negated: expr.negated,
      };
    case 'contains':
      return {
        kind: 'contains',
        column: resolveColumn(map, expr.column, 'filter'),
        value: expr.value,
      };
  }
}

function checkNonNegativeInt(name: 'limit' | 'offset', value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new HttpError(400, 'VALIDATION', `${name}: must be a non-negative safe integer`);
  }
  return value === 0 ? 0 : value;
}

export function validateSelectQuery(q: SelectQuery, schema: TableSchema): SelectQuery {
  const map = columnMap(schema);

  let select: string[] | null;
  if (q.select === null) {
    select = null;
  } else {
    if (!Array.isArray(q.select)) {
      throw new HttpError(400, 'VALIDATION', 'select: must be an array of column names');
    }
    if (q.select.length === 0) {
      throw new HttpError(400, 'VALIDATION', 'select: at least one column is required');
    }
    select = q.select.map((name) => resolveColumn(map, name, 'select'));
  }

  if (!Array.isArray(q.sort)) {
    throw new HttpError(400, 'VALIDATION', 'sort: must be an array');
  }
  const sort: SortSpec[] = q.sort.map((item) => {
    if (item === null || typeof item !== 'object') {
      throw new HttpError(400, 'VALIDATION', 'sort: invalid sort specification');
    }
    if (item.direction !== 'asc' && item.direction !== 'desc') {
      throw new HttpError(400, 'VALIDATION', 'sort: direction must be "asc" or "desc"');
    }
    return {
      column: resolveColumn(map, item.column, 'sort'),
      direction: item.direction,
    };
  });

  const filter = q.filter === null || q.filter === undefined ? null : validateFilter(q.filter, schema);

  return {
    filter,
    select,
    sort,
    limit: checkNonNegativeInt('limit', q.limit),
    offset: checkNonNegativeInt('offset', q.offset),
  };
}

export function collectColumns(expr: FilterExpr): string[] {
  assertExprLimits(expr);
  const columns = new Set<string>();
  const walk = (node: FilterExpr): void => {
    switch (node.kind) {
      case 'and':
      case 'or':
        walk(node.left);
        walk(node.right);
        break;
      case 'not':
        walk(node.expr);
        break;
      case 'cmp':
      case 'isNull':
      case 'contains':
        columns.add(node.column);
        break;
    }
  };
  walk(expr);
  return [...columns];
}
