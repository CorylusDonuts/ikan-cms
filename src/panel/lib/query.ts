// Pure query/filter/URL-state helpers for the panel row browser (no runes).
// Node-testable directly. Mirrors the server filter DSL grammar in PLAN.md §4.3.
import type { ColumnSchema, SortSpec, TableSchema } from '../../types.ts';
import type { ListItemsQuery } from './api.ts';

export const DEFAULT_LIMIT = 50;
export const LIMIT_OPTIONS: readonly number[] = [25, 50, 100, 200];
export const ROW_AGGREGATES: Array<'count'> = ['count'];

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UINT_RE = /^\d+$/;
const INT_RE = /^-?\d+$/;
const DSL_NUMBER_RE = /^-?\d+(?:\.\d+)?$/;

// ---- Schema helpers

export function sameColumnName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function findColumn(schema: TableSchema, name: string): ColumnSchema | null {
  const target = name.toLowerCase();
  return schema.columns.find((column) => column.name.toLowerCase() === target) ?? null;
}

/** SQLite type affinity rules (see https://www.sqlite.org/datatype3.html §3.1). */
export function columnAffinity(type: string | null | undefined): 'INTEGER' | 'TEXT' | 'REAL' | 'BLOB' | 'NUMERIC' {
  const t = typeof type === 'string' ? type.trim().toUpperCase() : '';
  if (t === '') return 'BLOB';
  if (t.includes('INT')) return 'INTEGER';
  if (t.includes('CHAR') || t.includes('CLOB') || t.includes('TEXT')) return 'TEXT';
  if (t.includes('BLOB')) return 'BLOB';
  if (t.includes('REAL') || t.includes('FLOA') || t.includes('DOUB')) return 'REAL';
  return 'NUMERIC';
}

export function hasDefault(column: ColumnSchema): boolean {
  if (column.default === null || column.default === undefined) return false;
  const raw = String(column.default).trim();
  return raw !== '' && raw.toUpperCase() !== 'NULL';
}

export function nonGeneratedColumns(schema: TableSchema): ColumnSchema[] {
  return schema.columns.filter((column) => column.generated !== true);
}

export function searchableTextColumns(schema: TableSchema): ColumnSchema[] {
  return schema.columns.filter(
    (column) =>
      column.generated !== true &&
      columnAffinity(column.type) === 'TEXT' &&
      IDENT_RE.test(column.name),
  );
}

/** The single PK column, or null when the table has no PK or a composite PK. */
export function singlePkColumn(schema: TableSchema): ColumnSchema | null {
  if (schema.primaryKey.length !== 1) return null;
  const name = schema.primaryKey[0]!;
  return schema.columns.find((column) => sameColumnName(column.name, name)) ?? null;
}

export function hasSinglePk(schema: TableSchema): boolean {
  return singlePkColumn(schema) !== null;
}

export function isCompositePk(schema: TableSchema): boolean {
  return schema.primaryKey.length > 1;
}

export function isPrimaryKeyColumn(schema: TableSchema, column: ColumnSchema | string): boolean {
  const name = typeof column === 'string' ? column : column.name;
  return schema.primaryKey.some((pk) => sameColumnName(pk, name));
}

export function isAutoIncrementPk(column: ColumnSchema): boolean {
  return column.pk === true && column.autoIncrement === true;
}

export function isSystemTable(name: string): boolean {
  return typeof name === 'string' && name.toLowerCase().startsWith('_cms_');
}

// ---- String quoting / value coercion

/** Quote a value as a DSL string literal, doubling embedded single quotes. */
export function quoteString(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`;
}

export type CoerceResult = { ok: true; literal: string } | { ok: false; error: string };

/**
 * Turn a raw filter-builder value into a DSL literal according to the column's
 * type affinity. Numbers stay bare, TEXT is quoted, NUMERIC prefers a number
 * and falls back to a string, BLOB is rejected.
 */
export function coerceFilterLiteral(columnType: string, raw: string): CoerceResult {
  const affinity = columnAffinity(columnType);
  if (affinity === 'BLOB') {
    return { ok: false, error: 'BLOB columns cannot be filtered by value in the panel.' };
  }
  const trimmed = raw.trim();
  if (affinity === 'INTEGER') {
    if (!INT_RE.test(trimmed)) return { ok: false, error: 'Enter a whole number.' };
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n)) return { ok: false, error: 'Number is out of range.' };
    return { ok: true, literal: trimmed };
  }
  if (affinity === 'REAL') {
    if (!DSL_NUMBER_RE.test(trimmed)) return { ok: false, error: 'Enter a valid number.' };
    if (!Number.isFinite(Number(trimmed))) return { ok: false, error: 'Number is out of range.' };
    return { ok: true, literal: trimmed };
  }
  if (affinity === 'NUMERIC') {
    if (DSL_NUMBER_RE.test(trimmed) && Number.isFinite(Number(trimmed))) {
      return { ok: true, literal: trimmed };
    }
    return { ok: true, literal: quoteString(raw) };
  }
  return { ok: true, literal: quoteString(raw) };
}

// ---- Filter builder rows

export type FilterOp = '==' | '!=' | '<' | '<=' | '>' | '>=' | '~';
export const FILTER_OPS: readonly FilterOp[] = ['==', '!=', '<', '<=', '>', '>=', '~'];

export type FilterRowOp = FilterOp | 'isNull' | 'notNull';
export const FILTER_ROW_OPS: readonly FilterRowOp[] = [
  '==',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  '~',
  'isNull',
  'notNull',
];

export const FILTER_OP_LABELS: Record<FilterRowOp, string> = {
  '==': '== (equals)',
  '!=': '!= (not equals)',
  '<': '< (less than)',
  '<=': '<= (less than or equal)',
  '>': '> (greater than)',
  '>=': '>= (greater than or equal)',
  '~': '~ (contains)',
  isNull: 'is null',
  notNull: 'is not null',
};

export type FilterJoin = '&&' | '||';

export type FilterRow = {
  column: string;
  op: FilterRowOp;
  value: string;
};

export function isNullFilterOp(op: FilterRowOp): boolean {
  return op === 'isNull' || op === 'notNull';
}

/** First column usable in a builder row (falls back to the first column, or ""). */
export function firstFilterColumn(schema: TableSchema): string {
  const first = schema.columns.find((column) => IDENT_RE.test(column.name)) ?? schema.columns[0];
  return first !== undefined ? first.name : '';
}

export function newFilterRow(schema: TableSchema): FilterRow {
  return { column: firstFilterColumn(schema), op: '==', value: '' };
}

export type FilterExpressionResult =
  | { ok: true; expression: string }
  | { ok: false; error: string };

export type FilterRowsResult =
  | { ok: true; expression: string }
  | { ok: false; error: string; index: number };

export function buildFilterRowExpression(row: FilterRow, schema: TableSchema): FilterExpressionResult {
  const requested = row.column.trim();
  if (requested === '') return { ok: false, error: 'Choose a column.' };
  const column = findColumn(schema, requested);
  if (column === null) return { ok: false, error: `Unknown column "${requested}".` };
  if (!IDENT_RE.test(column.name)) {
    return { ok: false, error: `Column "${column.name}" cannot be used in a filter expression.` };
  }
  if (row.op === 'isNull') return { ok: true, expression: `${column.name} == null` };
  if (row.op === 'notNull') return { ok: true, expression: `${column.name} != null` };
  if (!FILTER_OPS.includes(row.op)) return { ok: false, error: 'Unsupported operator.' };
  if (row.op === '~') {
    if (columnAffinity(column.type) === 'BLOB') {
      return { ok: false, error: 'BLOB columns cannot be filtered by value in the panel.' };
    }
    return { ok: true, expression: `${column.name} ~ ${quoteString(row.value)}` };
  }
  const coerced = coerceFilterLiteral(column.type, row.value);
  if (!coerced.ok) return { ok: false, error: `${column.name}: ${coerced.error}` };
  return { ok: true, expression: `${column.name} ${row.op} ${coerced.literal}` };
}

export function buildFilterExpression(
  rows: FilterRow[],
  join: FilterJoin,
  schema: TableSchema,
): FilterRowsResult {
  if (rows.length === 0) return { ok: true, expression: '' };
  const parts: string[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const built = buildFilterRowExpression(rows[index]!, schema);
    if (!built.ok) return { ok: false, error: built.error, index };
    parts.push(built.expression);
  }
  return { ok: true, expression: parts.join(` ${join} `) };
}

/**
 * Quick search: `~` contains OR across non-generated TEXT columns. Returns
 * null when the term is empty or the table has no searchable TEXT columns.
 */
export function buildQuickSearchExpression(schema: TableSchema, term: string): string | null {
  const trimmed = term.trim();
  if (trimmed === '') return null;
  const columns = searchableTextColumns(schema);
  if (columns.length === 0) return null;
  const literal = quoteString(trimmed);
  const clauses = columns.map((column) => `${column.name} ~ ${literal}`);
  return clauses.length === 1 ? clauses[0]! : `(${clauses.join(' || ')})`;
}

/**
 * Compose the quick search expression and the builder/raw filter expression
 * with `&&`, parenthesizing each side so precedence never leaks.
 */
export function composeRowFilter(q: string, filter: string, schema: TableSchema): string | null {
  const parts: string[] = [];
  const search = buildQuickSearchExpression(schema, q);
  if (search !== null) parts.push(`(${search})`);
  const rawFilter = filter.trim();
  if (rawFilter !== '') parts.push(`(${rawFilter})`);
  if (parts.length === 0) return null;
  return parts.join(' && ');
}

// ---- Sort

export function formatSortParam(sort: SortSpec[]): string {
  return sort
    .map((spec) => `${spec.direction === 'desc' ? '-' : ''}${spec.column}`)
    .join(',');
}

export function parseSortParam(raw: string | null | undefined): SortSpec[] {
  if (typeof raw !== 'string' || raw === '') return [];
  const sort: SortSpec[] = [];
  for (const part of raw.split(',')) {
    const token = part.trim();
    if (token === '') continue;
    const desc = token.startsWith('-');
    const column = desc ? token.slice(1) : token;
    if (!IDENT_RE.test(column)) continue;
    sort.push({ column, direction: desc ? 'desc' : 'asc' });
  }
  return sort;
}

/** Default sort: single-column PK ascending, else no sort. */
export function defaultSort(schema: TableSchema): SortSpec[] {
  const pk = singlePkColumn(schema);
  if (pk === null) return [];
  return [{ column: pk.name, direction: 'asc' }];
}

export function resolveSort(urlSort: SortSpec[], schema: TableSchema): SortSpec[] {
  return urlSort.length > 0 ? urlSort : defaultSort(schema);
}

export function sortForColumn(sort: SortSpec[], column: string): 'asc' | 'desc' | null {
  const found = sort.find((spec) => sameColumnName(spec.column, column));
  return found === undefined ? null : found.direction;
}

/** Click behavior: same column toggles asc↔desc; a different column starts asc. */
export function toggleSort(current: SortSpec[], column: string): SortSpec[] {
  const found = current.find((spec) => sameColumnName(spec.column, column));
  if (found !== undefined) {
    return [{ column: found.column, direction: found.direction === 'asc' ? 'desc' : 'asc' }];
  }
  return [{ column, direction: 'asc' }];
}

// ---- URL state

export type RowUrlState = {
  q: string;
  filter: string;
  sort: SortSpec[];
  limit: number;
  offset: number;
};

export function parseLimitParam(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_LIMIT;
  if (!UINT_RE.test(raw.trim())) return DEFAULT_LIMIT;
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value)) return DEFAULT_LIMIT;
  return LIMIT_OPTIONS.includes(value) ? value : DEFAULT_LIMIT;
}

export function parseOffsetParam(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 0;
  if (!UINT_RE.test(raw.trim())) return 0;
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value)) return 0;
  return value;
}

export function parseRowState(
  query: Record<string, string | undefined> | null | undefined,
): RowUrlState {
  const source = query ?? {};
  return {
    q: typeof source.q === 'string' ? source.q : '',
    filter: typeof source.filter === 'string' ? source.filter : '',
    sort: parseSortParam(source.sort),
    limit: parseLimitParam(source.limit),
    offset: parseOffsetParam(source.offset),
  };
}

/** Serialize URL state to a query string without a leading "?" (defaults omitted). */
export function serializeRowState(state: Partial<RowUrlState>): string {
  const parts: string[] = [];
  const q = state.q ?? '';
  if (q.trim() !== '') parts.push(`q=${encodeURIComponent(q)}`);
  const filter = state.filter ?? '';
  if (filter.trim() !== '') parts.push(`filter=${encodeURIComponent(filter)}`);
  const sortText = formatSortParam(state.sort ?? []);
  if (sortText !== '') parts.push(`sort=${encodeURIComponent(sortText)}`);
  const limit = state.limit ?? DEFAULT_LIMIT;
  if (limit !== DEFAULT_LIMIT) parts.push(`limit=${encodeURIComponent(String(limit))}`);
  const offset = state.offset ?? 0;
  if (offset > 0) parts.push(`offset=${encodeURIComponent(String(offset))}`);
  return parts.join('&');
}

/** Build the panel URL for the row browser of `table` with the given URL state. */
export function rowsUrl(table: string, state: Partial<RowUrlState>): string {
  const qs = serializeRowState(state);
  return `/tables/${encodeURIComponent(table)}${qs === '' ? '' : `?${qs}`}`;
}

/** Build the API list query for the row browser, always requesting the count aggregate. */
export function buildListItemsQuery(state: RowUrlState, schema: TableSchema): ListItemsQuery {
  const filter = composeRowFilter(state.q, state.filter, schema);
  const query: ListItemsQuery = {
    sort: resolveSort(state.sort, schema),
    limit: state.limit,
    offset: state.offset,
    aggregates: ROW_AGGREGATES.slice(),
  };
  if (filter !== null) query.filter = filter;
  return query;
}

// ---- Range / totals

export type RowRangeInfo = {
  from: number;
  to: number;
  page: number;
  pages: number | null;
  total: number | null;
  label: string;
};

export function totalFromMeta(
  meta: { aggregates?: Record<string, number> } | null | undefined,
): number | null {
  const count = meta?.aggregates?.count;
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) return null;
  return Math.floor(count);
}

export function rowRange(
  offset: number,
  limit: number,
  count: number,
  total: number | null,
): RowRangeInfo {
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_LIMIT;
  const safeOffset = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  const safeCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  const from = safeCount === 0 ? 0 : safeOffset + 1;
  const to = safeCount === 0 ? 0 : safeOffset + safeCount;
  const page = Math.floor(safeOffset / safeLimit) + 1;
  const knownTotal =
    typeof total === 'number' && Number.isFinite(total) && total >= 0 ? Math.floor(total) : null;
  const pages = knownTotal === null ? null : Math.max(1, Math.ceil(knownTotal / safeLimit));
  let label: string;
  if (knownTotal !== null) {
    label = `Showing ${from}–${to} of ${knownTotal}`;
  } else {
    label = safeCount === 0 ? 'No rows' : `Showing ${from}–${to}`;
  }
  return { from, to, page, pages, total: knownTotal, label };
}

// ---- Effective-limit pagination

export type PaginationInfo = {
  limit: number;
  offset: number;
  hasNext: boolean;
  hasPrev: boolean;
  prevOffset: number;
  nextOffset: number;
  page: number;
  pages: number | null;
  range: RowRangeInfo;
};

/**
 * Compute pagination from the server-effective limit (which may be clamped
 * below the requested URL limit). `rowCount` is the number of rows returned
 * for the current page.
 */
export function computePagination(
  total: number | null | undefined,
  effectiveLimit: number | null | undefined,
  offset: number,
  rowCount = 0,
): PaginationInfo {
  const safeLimit =
    typeof effectiveLimit === 'number' && Number.isFinite(effectiveLimit) && effectiveLimit > 0
      ? Math.floor(effectiveLimit)
      : DEFAULT_LIMIT;
  const safeOffset =
    typeof offset === 'number' && Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  const safeCount =
    typeof rowCount === 'number' && Number.isFinite(rowCount) && rowCount > 0
      ? Math.floor(rowCount)
      : 0;
  const knownTotal =
    typeof total === 'number' && Number.isFinite(total) && total >= 0 ? Math.floor(total) : null;
  const range = rowRange(safeOffset, safeLimit, safeCount, knownTotal);
  const hasNext =
    knownTotal !== null
      ? safeOffset + safeLimit < knownTotal
      : safeCount >= safeLimit && safeCount > 0;
  return {
    limit: safeLimit,
    offset: safeOffset,
    hasNext,
    hasPrev: safeOffset > 0,
    prevOffset: Math.max(0, safeOffset - safeLimit),
    nextOffset: safeOffset + safeLimit,
    page: range.page,
    pages: range.pages,
    range,
  };
}
