import { HttpError } from '../../errors.ts';
import type {
  AggregateSpec,
  ColumnSchema,
  CompareOp,
  Dialect,
  FilterExpr,
  Row,
  SelectQuery,
  SqlFragment,
  TableSchema,
} from '../../types.ts';
import { assertExprLimits, validateFilter, validateSelectQuery } from './validate.ts';

const SQL_COMPARE: Record<CompareOp, string> = {
  '==': '=',
  '!=': '!=',
  '<': '<',
  '<=': '<=',
  '>': '>',
  '>=': '>=',
};

function normalizeValue(column: string, value: unknown): unknown {
  if (value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new HttpError(400, 'VALIDATION', `values: number out of range for column "${column}"`);
    }
    return value;
  }
  throw new HttpError(400, 'VALIDATION', `values: unsupported value for column "${column}"`);
}

function normalizePk(pk: unknown): unknown {
  if (pk === undefined) {
    throw new HttpError(400, 'VALIDATION', 'missing primary key value');
  }
  if (pk === null) return null;
  if (typeof pk === 'boolean') return pk ? 1 : 0;
  if (typeof pk === 'string') return pk;
  if (typeof pk === 'number') {
    if (!Number.isFinite(pk)) {
      throw new HttpError(400, 'VALIDATION', 'invalid primary key value');
    }
    return pk;
  }
  throw new HttpError(400, 'VALIDATION', 'invalid primary key value');
}

function bindValue(dialect: Dialect, params: unknown[], column: string, value: unknown): string {
  params.push(normalizeValue(column, value));
  return dialect.placeholder(params.length);
}

function compileFilter(dialect: Dialect, expr: FilterExpr, params: unknown[]): string {
  assertExprLimits(expr);
  return compileFilterNode(dialect, expr, params);
}

function compileFilterNode(dialect: Dialect, expr: FilterExpr, params: unknown[]): string {
  switch (expr.kind) {
    case 'and': {
      const left = compileFilterNode(dialect, expr.left, params);
      const right = compileFilterNode(dialect, expr.right, params);
      return `(${left} AND ${right})`;
    }
    case 'or': {
      const left = compileFilterNode(dialect, expr.left, params);
      const right = compileFilterNode(dialect, expr.right, params);
      return `(${left} OR ${right})`;
    }
    case 'not': {
      const inner = compileFilterNode(dialect, expr.expr, params);
      return `(NOT (${inner}))`;
    }
    case 'cmp': {
      const column = dialect.quote(expr.column);
      const placeholder = bindValue(dialect, params, expr.column, expr.value);
      return `${column} ${SQL_COMPARE[expr.op]} ${placeholder}`;
    }
    case 'isNull':
      return `${dialect.quote(expr.column)} IS ${expr.negated ? 'NOT ' : ''}NULL`;
    case 'contains': {
      const column = dialect.quote(expr.column);
      const placeholder = bindValue(dialect, params, expr.column, expr.value);
      return `instr(lower(${column}), lower(${placeholder})) > 0`;
    }
  }
}

export function compileSelect(dialect: Dialect, schema: TableSchema, q: SelectQuery): SqlFragment {
  const query = validateSelectQuery(q, schema);
  const columns = query.select === null ? schema.columns.map((c) => c.name) : query.select;
  if (columns.length === 0) {
    throw new HttpError(400, 'VALIDATION', 'select: at least one column is required');
  }

  const params: unknown[] = [];
  let sql = `SELECT ${columns.map((c) => dialect.quote(c)).join(',')} FROM ${dialect.quote(schema.name)}`;

  if (query.filter !== null) {
    sql += ` WHERE ${compileFilter(dialect, query.filter, params)}`;
  }

  if (query.sort.length > 0) {
    const order = query.sort
      .map((s) => `${dialect.quote(s.column)} ${s.direction === 'desc' ? 'DESC' : 'ASC'}`)
      .join(', ');
    sql += ` ORDER BY ${order}`;
  }

  params.push(normalizeValue('limit', query.limit));
  const limitPlaceholder = dialect.placeholder(params.length);
  params.push(normalizeValue('offset', query.offset));
  const offsetPlaceholder = dialect.placeholder(params.length);
  sql += ` LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`;

  return { sql, params };
}

export function compileAggregate(
  dialect: Dialect,
  schema: TableSchema,
  query: SelectQuery,
  spec: AggregateSpec,
): SqlFragment {
  const raw = spec as { fn?: unknown; column?: unknown; alias?: unknown } | null;
  if (
    raw === null ||
    typeof raw !== 'object' ||
    raw.fn !== 'count' ||
    raw.column !== '*' ||
    raw.alias !== 'count'
  ) {
    throw new HttpError(400, 'VALIDATION', 'aggregate: unsupported aggregate specification');
  }

  const filter =
    query.filter === null || query.filter === undefined
      ? null
      : validateFilter(query.filter, schema);

  const params: unknown[] = [];
  let sql = `SELECT COUNT(*) AS ${dialect.quote(raw.alias)} FROM ${dialect.quote(schema.name)}`;
  if (filter !== null) {
    sql += ` WHERE ${compileFilter(dialect, filter, params)}`;
  }
  return { sql, params };
}

function columnLookup(schema: TableSchema): Map<string, ColumnSchema> {
  const map = new Map<string, ColumnSchema>();
  for (const column of schema.columns) {
    const key = column.name.toLowerCase();
    if (!map.has(key)) map.set(key, column);
  }
  return map;
}

function resolveValueColumn(lookup: Map<string, ColumnSchema>, key: string): ColumnSchema {
  const column = lookup.get(key.toLowerCase());
  if (column === undefined) {
    throw new HttpError(400, 'VALIDATION', `values: unknown column "${key}"`);
  }
  return column;
}

export function compileInsert(dialect: Dialect, schema: TableSchema, values: Row): SqlFragment {
  const lookup = columnLookup(schema);
  const columns: string[] = [];
  const params: unknown[] = [];
  const seen = new Set<string>();

  for (const key of Object.keys(values)) {
    const value = values[key];
    if (value === undefined) continue;
    const column = resolveValueColumn(lookup, key);
    if (column.generated === true) {
      throw new HttpError(400, 'VALIDATION', `column ${column.name} is generated and cannot be written`);
    }
    if (seen.has(column.name)) {
      throw new HttpError(400, 'VALIDATION', `values: duplicate column "${column.name}"`);
    }
    seen.add(column.name);
    columns.push(column.name);
    params.push(normalizeValue(column.name, value));
  }

  const table = dialect.quote(schema.name);
  if (columns.length === 0) {
    return { sql: `INSERT INTO ${table} DEFAULT VALUES RETURNING *`, params: [] };
  }

  const columnSql = columns.map((c) => dialect.quote(c)).join(',');
  const placeholderSql = params.map((_, index) => dialect.placeholder(index + 1)).join(',');
  return {
    sql: `INSERT INTO ${table} (${columnSql}) VALUES (${placeholderSql}) RETURNING *`,
    params,
  };
}

function singlePk(schema: TableSchema): string {
  if (schema.primaryKey.length !== 1) {
    throw new HttpError(400, 'VALIDATION', 'table has no single primary key');
  }
  return schema.primaryKey[0]!;
}

export function compileUpdate(
  dialect: Dialect,
  schema: TableSchema,
  pk: unknown,
  values: Row,
): SqlFragment {
  const pkColumn = singlePk(schema);
  const lookup = columnLookup(schema);
  const keys = Object.keys(values);
  if (keys.length === 0) {
    throw new HttpError(400, 'VALIDATION', 'update: no values provided');
  }

  const params: unknown[] = [];
  const sets: string[] = [];
  const seen = new Set<string>();

  for (const key of keys) {
    const value = values[key];
    if (value === undefined) {
      throw new HttpError(400, 'VALIDATION', `values: undefined value for column "${key}"`);
    }
    const column = resolveValueColumn(lookup, key);
    if (column.generated === true) {
      throw new HttpError(400, 'VALIDATION', `column ${column.name} is generated and cannot be written`);
    }
    if (column.name === pkColumn) {
      throw new HttpError(400, 'VALIDATION', `values: cannot update primary key "${pkColumn}"`);
    }
    if (seen.has(column.name)) {
      throw new HttpError(400, 'VALIDATION', `values: duplicate column "${column.name}"`);
    }
    seen.add(column.name);
    params.push(normalizeValue(column.name, value));
    const placeholder = dialect.placeholder(params.length);
    sets.push(`${dialect.quote(column.name)}=${placeholder}`);
  }

  params.push(normalizePk(pk));
  const pkPlaceholder = dialect.placeholder(params.length);
  return {
    sql: `UPDATE ${dialect.quote(schema.name)} SET ${sets.join(', ')} WHERE ${dialect.quote(pkColumn)}=${pkPlaceholder} RETURNING *`,
    params,
  };
}

export function compileDelete(dialect: Dialect, schema: TableSchema, pk: unknown): SqlFragment {
  const pkColumn = singlePk(schema);
  const params: unknown[] = [normalizePk(pk)];
  const placeholder = dialect.placeholder(1);
  return {
    sql: `DELETE FROM ${dialect.quote(schema.name)} WHERE ${dialect.quote(pkColumn)}=${placeholder}`,
    params,
  };
}
