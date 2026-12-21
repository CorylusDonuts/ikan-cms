// DDL validation and builder helpers. See PLAN.md §4.5.

import { HttpError } from '../../errors.ts';
import type { ColumnSpec, ColumnType, IndexSpec, TableSpec } from '../../types.ts';

export const SYSTEM_PREFIX = '_cms_';

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

const SQLITE_KEYWORDS = new Set<string>([
  'ABORT',
  'ACTION',
  'ADD',
  'AFTER',
  'ALL',
  'ALTER',
  'ALWAYS',
  'ANALYZE',
  'AND',
  'AS',
  'ASC',
  'ATTACH',
  'AUTOINCREMENT',
  'BEFORE',
  'BEGIN',
  'BETWEEN',
  'BY',
  'CASCADE',
  'CASE',
  'CAST',
  'CHECK',
  'COLLATE',
  'COLUMN',
  'COMMIT',
  'CONFLICT',
  'CONSTRAINT',
  'CREATE',
  'CROSS',
  'CURRENT',
  'CURRENT_DATE',
  'CURRENT_TIME',
  'CURRENT_TIMESTAMP',
  'DATABASE',
  'DEFAULT',
  'DEFERRABLE',
  'DEFERRED',
  'DELETE',
  'DESC',
  'DETACH',
  'DISTINCT',
  'DO',
  'DROP',
  'EACH',
  'ELSE',
  'END',
  'ESCAPE',
  'EXCEPT',
  'EXCLUDE',
  'EXCLUSIVE',
  'EXISTS',
  'EXPLAIN',
  'FAIL',
  'FILTER',
  'FIRST',
  'FOLLOWING',
  'FOR',
  'FOREIGN',
  'FROM',
  'FULL',
  'GENERATED',
  'GLOB',
  'GROUP',
  'GROUPS',
  'HAVING',
  'IF',
  'IGNORE',
  'IMMEDIATE',
  'IN',
  'INDEX',
  'INDEXED',
  'INITIALLY',
  'INNER',
  'INSERT',
  'INSTEAD',
  'INTERSECT',
  'INTO',
  'IS',
  'ISNULL',
  'JOIN',
  'KEY',
  'LAST',
  'LEFT',
  'LIKE',
  'LIMIT',
  'MATCH',
  'MATERIALIZED',
  'NATURAL',
  'NO',
  'NOT',
  'NOTHING',
  'NOTNULL',
  'NULL',
  'NULLS',
  'OF',
  'OFFSET',
  'ON',
  'OR',
  'ORDER',
  'OTHERS',
  'OUTER',
  'OVER',
  'PARTITION',
  'PLAN',
  'PRAGMA',
  'PRECEDING',
  'PRIMARY',
  'QUERY',
  'RAISE',
  'RANGE',
  'RECURSIVE',
  'REFERENCES',
  'REGEXP',
  'REINDEX',
  'RELEASE',
  'RENAME',
  'REPLACE',
  'RESTRICT',
  'RETURNING',
  'RIGHT',
  'ROLLBACK',
  'ROW',
  'ROWS',
  'SAVEPOINT',
  'SELECT',
  'SET',
  'TABLE',
  'TEMP',
  'TEMPORARY',
  'THEN',
  'TIES',
  'TO',
  'TRANSACTION',
  'TRIGGER',
  'UNBOUNDED',
  'UNION',
  'UNIQUE',
  'UPDATE',
  'USING',
  'VACUUM',
  'VALUES',
  'VIEW',
  'VIRTUAL',
  'WHEN',
  'WHERE',
  'WINDOW',
  'WITH',
  'WITHOUT',
]);

const TYPE_ALIASES: Record<string, ColumnType> = {
  INTEGER: 'INTEGER',
  TEXT: 'TEXT',
  REAL: 'REAL',
  BLOB: 'BLOB',
  NUMERIC: 'NUMERIC',
  BOOLEAN: 'INTEGER',
  DATETIME: 'TEXT',
  TIMESTAMP: 'TEXT',
  DATE: 'TEXT',
  JSON: 'TEXT',
};

const COLLATIONS = new Set(['NOCASE', 'BINARY', 'RTRIM']);

const RAW_DEFAULTS = new Set(['CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME']);

function invalid(message: string): HttpError {
  return new HttpError(400, 'VALIDATION', message);
}

export function isSystemTable(name: string): boolean {
  if (typeof name !== 'string') return false;
  const lower = name.toLowerCase();
  return (
    lower.startsWith(SYSTEM_PREFIX) ||
    lower.startsWith('sqlite_') ||
    lower.startsWith('_cf_')
  );
}

export function validateIdent(name: string, opts?: { allowSystem?: boolean }): void {
  if (typeof name !== 'string' || !IDENT_RE.test(name)) {
    throw invalid(`invalid identifier: ${JSON.stringify(name)}`);
  }
  if (SQLITE_KEYWORDS.has(name.toUpperCase())) {
    throw invalid(`reserved keyword cannot be used as identifier: ${name}`);
  }
  if (!opts?.allowSystem && isSystemTable(name)) {
    throw invalid(`system table prefix is not allowed: ${name}`);
  }
}

export function normalizeColumnType(type: string): ColumnType {
  if (typeof type !== 'string') throw invalid('invalid column type');
  const key = type.trim().toUpperCase();
  if (Object.prototype.hasOwnProperty.call(TYPE_ALIASES, key)) {
    return TYPE_ALIASES[key]!;
  }
  throw invalid(`unsupported column type: ${type}`);
}

function validateDefault(value: unknown): string | number | boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalid('DEFAULT number must be finite');
    return value;
  }
  if (typeof value === 'string') return value;
  throw invalid('DEFAULT must be a string, finite number, or boolean');
}

function normalizeCollate(collate: unknown): 'NOCASE' | 'BINARY' | 'RTRIM' {
  if (typeof collate !== 'string') throw invalid('invalid COLLATE clause');
  const upper = collate.trim().toUpperCase();
  if (!COLLATIONS.has(upper)) throw invalid(`unsupported COLLATE: ${collate}`);
  return upper as 'NOCASE' | 'BINARY' | 'RTRIM';
}

function normalizeColumn(col: ColumnSpec, opts?: { allowSystem?: boolean }): ColumnSpec {
  if (col === null || typeof col !== 'object') throw invalid('invalid column spec');
  validateIdent(col.name, opts);
  const type = normalizeColumnType(col.type);

  const notNull = col.notNull === true;
  const primaryKey = col.primaryKey === true;
  const autoIncrement = col.autoIncrement === true;
  const unique = col.unique === true;

  if (autoIncrement && !primaryKey) {
    throw invalid(`AUTOINCREMENT requires PRIMARY KEY: ${col.name}`);
  }
  if (autoIncrement && type !== 'INTEGER') {
    throw invalid(`AUTOINCREMENT only allowed on INTEGER primary key: ${col.name}`);
  }

  const out: ColumnSpec = { name: col.name, type };
  if (col.notNull !== undefined) out.notNull = notNull;
  if (col.primaryKey !== undefined) out.primaryKey = primaryKey;
  if (col.autoIncrement !== undefined) out.autoIncrement = autoIncrement;
  if (col.unique !== undefined) out.unique = unique;
  if (col.default !== undefined) out.default = validateDefault(col.default);
  if (col.collate !== undefined) out.collate = normalizeCollate(col.collate);
  return out;
}

function normalizeIndex(
  table: string,
  idx: IndexSpec,
  opts?: { allowSystem?: boolean },
  columnNames?: Set<string>,
): IndexSpec {
  if (idx === null || typeof idx !== 'object' || Array.isArray(idx)) {
    throw invalid('invalid index spec');
  }
  if (!Array.isArray(idx.columns) || idx.columns.length === 0) {
    throw invalid(`index on ${table} must have at least one column`);
  }
  const columns: string[] = [];
  for (const col of idx.columns) {
    if (typeof col !== 'string') {
      throw invalid(`index on ${table} has an invalid column name`);
    }
    validateIdent(col, opts);
    if (columnNames !== undefined && !columnNames.has(col.toLowerCase())) {
      throw invalid(`index on ${table} references unknown column: ${col}`);
    }
    columns.push(col);
  }
  let name: string;
  if (idx.name !== undefined) {
    if (typeof idx.name !== 'string') throw invalid('invalid index name');
    validateIdent(idx.name, opts);
    name = idx.name;
  } else {
    name = defaultIndexName(table, { columns });
    validateIdent(name, opts);
  }
  return { name, columns, unique: idx.unique === true };
}

export function normalizeTableSpec(spec: TableSpec, opts?: { allowSystem?: boolean }): TableSpec {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw invalid('invalid table spec');
  }
  validateIdent(spec.name, opts);
  if (!Array.isArray(spec.columns) || spec.columns.length === 0) {
    throw invalid(`table ${spec.name} must have at least one column`);
  }
  const seen = new Set<string>();
  const columns: ColumnSpec[] = [];
  let primaryKeys = 0;
  for (const col of spec.columns) {
    const normalized = normalizeColumn(col, opts);
    const lower = normalized.name.toLowerCase();
    if (seen.has(lower)) {
      throw invalid(`duplicate column name: ${normalized.name}`);
    }
    seen.add(lower);
    if (normalized.primaryKey === true) primaryKeys++;
    columns.push(normalized);
  }
  if (primaryKeys > 1) {
    throw invalid(`table ${spec.name} may have at most one PRIMARY KEY column`);
  }

  let rawIndexes: IndexSpec[];
  if (spec.indexes === undefined || spec.indexes === null) {
    rawIndexes = [];
  } else if (!Array.isArray(spec.indexes)) {
    throw invalid('indexes must be an array');
  } else {
    rawIndexes = spec.indexes;
  }

  const indexes: IndexSpec[] = [];
  const indexNames = new Set<string>();
  for (const raw of rawIndexes) {
    const idx = normalizeIndex(spec.name, raw, opts, seen);
    const lowerName = idx.name!.toLowerCase();
    if (indexNames.has(lowerName)) {
      throw invalid(`duplicate index name: ${idx.name}`);
    }
    indexNames.add(lowerName);
    indexes.push(idx);
  }
  return { name: spec.name, columns, indexes };
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function formatDefault(value: string | number | boolean): string {
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalid('DEFAULT number must be finite');
    return String(value);
  }
  if (typeof value === 'string') {
    const upper = value.trim().toUpperCase();
    if (RAW_DEFAULTS.has(upper)) return upper;
    return `'${value.replaceAll("'", "''")}'`;
  }
  throw invalid('DEFAULT must be a string, finite number, or boolean');
}

function columnSql(col: ColumnSpec, includePrimaryKey: boolean): string {
  const parts: string[] = [`${quoteIdent(col.name)} ${col.type}`];
  if (includePrimaryKey && col.primaryKey === true) {
    parts.push('PRIMARY KEY');
    if (col.autoIncrement === true) parts.push('AUTOINCREMENT');
  }
  if (col.notNull === true) parts.push('NOT NULL');
  if (col.unique === true) parts.push('UNIQUE');
  if (col.default !== undefined) parts.push(`DEFAULT ${formatDefault(col.default)}`);
  if (col.collate !== undefined) parts.push(`COLLATE ${col.collate}`);
  return parts.join(' ');
}

function fnv1aHex8(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function defaultIndexName(table: string, idx: IndexSpec): string {
  const base = `${table}_${idx.columns.join('_')}_idx`;
  if (base.length <= 63) return base;
  const prefix = base.slice(0, 54);
  return `${prefix}_${fnv1aHex8(base)}`;
}

export function buildCreateTable(spec: TableSpec): string {
  const normalized = normalizeTableSpec(spec, { allowSystem: true });
  const defs = normalized.columns.map((col) => columnSql(col, true));
  return `CREATE TABLE IF NOT EXISTS ${quoteIdent(normalized.name)} (${defs.join(', ')})`;
}

export function buildAddColumn(table: string, col: ColumnSpec): string {
  validateIdent(table, { allowSystem: true });
  const normalized = normalizeColumn(col, { allowSystem: true });
  return `ALTER TABLE ${quoteIdent(table)} ADD COLUMN ${columnSql(normalized, false)}`;
}

export function buildCreateIndex(table: string, idx: IndexSpec): string {
  validateIdent(table, { allowSystem: true });
  const normalized = normalizeIndex(table, idx, { allowSystem: true });
  const unique = normalized.unique === true ? 'UNIQUE ' : '';
  const cols = (normalized.columns ?? []).map(quoteIdent).join(', ');
  return `CREATE ${unique}INDEX IF NOT EXISTS ${quoteIdent(normalized.name!)} ON ${quoteIdent(table)} (${cols})`;
}

export function buildDropTable(table: string): string {
  validateIdent(table, { allowSystem: true });
  return `DROP TABLE IF EXISTS ${quoteIdent(table)}`;
}

export function buildDropColumn(table: string, col: string): string {
  validateIdent(table, { allowSystem: true });
  validateIdent(col, { allowSystem: true });
  return `ALTER TABLE ${quoteIdent(table)} DROP COLUMN ${quoteIdent(col)}`;
}
