import { HttpError } from '../errors.ts';
import type { AggregateSpec, FilterExpr, Row, SelectQuery, SortSpec, TableSchema } from '../types.ts';
import { parseFilter } from '../core/query/parser.ts';
import { validateFilter, validateSelectQuery } from '../core/query/validate.ts';

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UINT_RE = /^\d+$/;
const INT_RE = /^-?\d+$/;
const NUMBER_RE = /^-?\d+(\.\d+)?$/;

function checkNonNegativeSafeInt(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new HttpError(400, 'VALIDATION', `${name}: must be a non-negative safe integer`);
  }
  return value;
}

export function parseRowQuery(
  query: URLSearchParams,
  schema: TableSchema,
  cfg: { defaultLimit: number; maxLimit: number },
): SelectQuery {
  // filter
  const filterRaw = query.get('filter');
  let filter: FilterExpr | null = null;
  if (filterRaw !== null && filterRaw !== '') {
    filter = validateFilter(parseFilter(filterRaw), schema);
  }

  // select
  const selectRaw = query.get('select');
  let select: string[] | null = null;
  if (selectRaw !== null && selectRaw !== '') {
    const cols = selectRaw
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part !== '');
    if (cols.length > 0) select = cols;
  }

  // sort
  const sortRaw = query.get('sort');
  const sort: SortSpec[] = [];
  if (sortRaw !== null && sortRaw !== '') {
    for (const rawToken of sortRaw.split(',')) {
      const token = rawToken.trim();
      const desc = token.startsWith('-');
      const column = desc ? token.slice(1) : token;
      if (!IDENT_RE.test(column)) {
        throw new HttpError(400, 'VALIDATION', `sort: invalid column "${token}"`);
      }
      sort.push({ column, direction: desc ? 'desc' : 'asc' });
    }
  }

  // limit
  const maxLimit = checkNonNegativeSafeInt('limit', cfg.maxLimit);
  const limitRaw = query.get('limit');
  let limit: number;
  if (limitRaw === null || limitRaw === '') {
    limit = checkNonNegativeSafeInt('limit', cfg.defaultLimit);
  } else {
    if (!UINT_RE.test(limitRaw)) {
      throw new HttpError(400, 'VALIDATION', 'limit: must be a non-negative safe integer');
    }
    limit = checkNonNegativeSafeInt('limit', Number(limitRaw));
  }
  if (limit > maxLimit) limit = maxLimit;

  // offset
  const offsetRaw = query.get('offset');
  let offset: number;
  if (offsetRaw === null || offsetRaw === '') {
    offset = 0;
  } else {
    if (!UINT_RE.test(offsetRaw)) {
      throw new HttpError(400, 'VALIDATION', 'offset: must be a non-negative safe integer');
    }
    offset = checkNonNegativeSafeInt('offset', Number(offsetRaw));
  }

  const result: SelectQuery = { filter, select, sort, limit, offset };
  return validateSelectQuery(result, schema);
}

export function parseAggregates(raw: string | null): AggregateSpec[] {
  if (raw === null || raw === '') return [];
  const result: AggregateSpec[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const token = part.trim();
    if (token === '') {
      throw new HttpError(400, 'VALIDATION', 'aggregate: empty aggregate token');
    }
    if (token !== 'count') {
      throw new HttpError(400, 'VALIDATION', `aggregate: unknown aggregate "${token}"`);
    }
    if (seen.has(token)) {
      throw new HttpError(400, 'VALIDATION', `aggregate: duplicate aggregate "${token}"`);
    }
    seen.add(token);
    result.push({ fn: 'count', column: '*', alias: 'count' });
  }
  return result;
}

function unescapePkTilde(raw: string): string {
  // Unambiguous TEXT path-escape scheme: a leading '~' is stripped, so '~'
  // encodes '' and '~~' encodes '~'. Non-'~' values pass through unchanged.
  return raw.startsWith('~') ? raw.slice(1) : raw;
}

export function parsePk(raw: string, schema: TableSchema): unknown {
  if (schema.primaryKey.length !== 1) {
    throw new HttpError(400, 'VALIDATION', 'table has no single primary key');
  }
  const pkName = schema.primaryKey[0]!;
  const column = schema.columns.find((c) => c.name === pkName);
  if (column === undefined) {
    throw new HttpError(400, 'VALIDATION', 'table has no single primary key');
  }
  const type = column.type.toUpperCase();
  if (type === 'INTEGER') {
    const decoded = unescapePkTilde(raw);
    if (!INT_RE.test(decoded)) {
      throw new HttpError(400, 'VALIDATION', `${pkName}: invalid value`);
    }
    const num = Number(decoded);
    if (!Number.isSafeInteger(num)) {
      throw new HttpError(400, 'VALIDATION', `${pkName}: invalid value`);
    }
    return num;
  }
  if (type === 'REAL') {
    const decoded = unescapePkTilde(raw);
    if (!NUMBER_RE.test(decoded)) {
      throw new HttpError(400, 'VALIDATION', `${pkName}: invalid value`);
    }
    const num = Number(decoded);
    if (!Number.isFinite(num)) {
      throw new HttpError(400, 'VALIDATION', `${pkName}: invalid value`);
    }
    return num;
  }
  return unescapePkTilde(raw);
}

export function coerceBody(value: unknown): Row {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'VALIDATION', 'body must be a JSON object');
  }
  return value as Row;
}
