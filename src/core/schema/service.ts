// Schema introspection cache and DDL service. See PLAN.md §4.5.

import { HttpError } from '../../errors.ts';
import type {
  ColumnSpec,
  IndexSpec,
  SchemaCacheConfig,
  SqlDriver,
  TableSchema,
  TableSpec,
} from '../../types.ts';
import { ByteLru } from '../cache.ts';
import type { VersionRegistry } from '../versions.ts';
import {
  buildAddColumn,
  buildCreateIndex,
  buildCreateTable,
  buildDropColumn,
  buildDropTable,
  defaultIndexName,
  isSystemTable,
  normalizeTableSpec,
  validateIdent,
} from './ddl.ts';

export type SchemaService = {
  getTable(name: string): Promise<TableSchema>;
  listTables(): Promise<string[]>;
  listAllSchemas(opts?: { includeSystem?: boolean }): Promise<TableSchema[]>;
  invalidate(table?: string): void;
  ensureSchema(specs: TableSpec[]): Promise<void>;
  createTable(spec: TableSpec): Promise<TableSchema>;
  dropTable(name: string): Promise<void>;
  addColumn(table: string, col: ColumnSpec): Promise<TableSchema>;
  dropColumn(table: string, col: string): Promise<TableSchema>;
  createIndex(table: string, index: IndexSpec): Promise<TableSchema>;
  dropIndex(table: string, name: string): Promise<TableSchema>;
};

function sameColumnSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const norm = (cols: string[]) => cols.map((c) => c.toLowerCase()).sort().join('\u0000');
  return norm(a) === norm(b);
}

function validation(message: string): HttpError {
  return new HttpError(400, 'VALIDATION', message);
}

function notFound(message: string): HttpError {
  return new HttpError(404, 'NOT_FOUND', message);
}

function conflict(message: string): HttpError {
  return new HttpError(409, 'CONFLICT', message);
}

async function introspectAllBatched(
  sql: SqlDriver,
  names: string[],
): Promise<TableSchema[]> {
  if (names.length === 0) return [];
  return sql.introspectAll(names);
}

async function fetchIndexNames(sql: SqlDriver): Promise<Set<string>> {
  const rows = await sql.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'index'",
  );
  const names = new Set<string>();
  for (const row of rows) {
    if (row && typeof row.name === 'string') names.add(row.name.toLowerCase());
  }
  return names;
}

async function indexNameExists(sql: SqlDriver, name: string): Promise<boolean> {
  const rows = await sql.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name = ? COLLATE NOCASE",
    [name],
  );
  return rows.length > 0;
}

async function applyEnsureSchema(sql: SqlDriver, specs: TableSpec[]): Promise<string[]> {
  const normalized = specs.map((spec) => normalizeTableSpec(spec, { allowSystem: true }));
  if (normalized.length === 0) return [];

  const seenTables = new Set<string>();
  for (const spec of normalized) {
    const lower = spec.name.toLowerCase();
    if (seenTables.has(lower)) {
      throw validation(`duplicate table spec: ${spec.name}`);
    }
    seenTables.add(lower);
  }

  const existing = await introspectAllBatched(
    sql,
    normalized.map((spec) => spec.name),
  );
  const existingByName = new Map(
    existing.map((schema) => [schema.name.toLowerCase(), schema]),
  );

  const hasIndexes = normalized.some((spec) => (spec.indexes ?? []).length > 0);
  const existingIndexNames = hasIndexes ? await fetchIndexNames(sql) : new Set<string>();
  const plannedIndexNames = new Set<string>();
  const reserveIndexName = (name: string): void => {
    const lower = name.toLowerCase();
    if (existingIndexNames.has(lower) || plannedIndexNames.has(lower)) {
      throw conflict(`index name already exists: ${name}`);
    }
    plannedIndexNames.add(lower);
  };

  const statements: string[] = [];
  const changed = new Set<string>();

  for (const spec of normalized) {
    const current = existingByName.get(spec.name.toLowerCase());
    if (current === undefined) {
      statements.push(buildCreateTable(spec));
      for (const idx of spec.indexes ?? []) {
        reserveIndexName(idx.name!);
        statements.push(buildCreateIndex(spec.name, idx));
      }
      changed.add(spec.name);
      continue;
    }

    const tableName = current.name;
    const existingColumns = new Set(current.columns.map((c) => c.name.toLowerCase()));
    for (const col of spec.columns) {
      if (existingColumns.has(col.name.toLowerCase())) continue;
      if (col.notNull === true && col.default === undefined) {
        throw validation(
          `cannot auto-migrate ${spec.name}.${col.name}: NOT NULL column needs a constant DEFAULT`,
        );
      }
      statements.push(buildAddColumn(tableName, col));
      existingColumns.add(col.name.toLowerCase());
      changed.add(tableName);
    }

    const knownIndexes = current.indexes
      .filter((idx) => !idx.partial)
      .map((idx) => ({
        columns: idx.columns,
        unique: idx.unique,
      }));
    for (const idx of spec.indexes ?? []) {
      const unique = idx.unique === true;
      if (knownIndexes.some((k) => k.unique === unique && sameColumnSet(k.columns, idx.columns))) {
        continue;
      }
      reserveIndexName(idx.name!);
      statements.push(buildCreateIndex(tableName, idx));
      knownIndexes.push({ columns: idx.columns, unique });
      changed.add(tableName);
    }
  }

  for (const statement of statements) {
    try {
      await sql.exec(statement);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw validation(message);
    }
  }
  return [...changed];
}

export async function ensureSchema(sql: SqlDriver, specs: TableSpec[]): Promise<void> {
  await applyEnsureSchema(sql, specs);
}

export function createSchemaService(deps: {
  sql: SqlDriver;
  versions: VersionRegistry;
  cache?: SchemaCacheConfig;
}): SchemaService {
  const { sql, versions } = deps;
  const maxBytes = deps.cache?.maxBytes ?? 2 * 1024 * 1024;
  const ttlMs = deps.cache?.ttlMs ?? 60_000;

  const cache = new ByteLru<TableSchema>({ maxBytes, ttlMs });
  // Table-name list cache so repeated listAllSchemas() calls need zero driver queries.
  const listCache = new ByteLru<string[]>({
    maxBytes: Math.max(maxBytes, 64 * 1024),
    ttlMs,
  });

  const schemaKey = (table: string): string =>
    `s|v1|${table.toLowerCase()}|${versions.get(table)}`;
  const LIST_KEY = 't|v1';
  const LIST_ALL_KEY = 't|all|v1';

  async function execDdl(statement: string): Promise<void> {
    try {
      await sql.exec(statement);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw validation(message);
    }
  }

  function afterDdl(table: string, clearList: boolean): void {
    const oldKey = schemaKey(table);
    versions.bump(table);
    cache.delete(oldKey);
    cache.delete(schemaKey(table));
    if (clearList) listCache.clear();
  }

  async function getTable(name: string): Promise<TableSchema> {
    validateIdent(name, { allowSystem: true });
    if (name.toLowerCase().startsWith('sqlite_')) {
      throw notFound(`table not found: ${name}`);
    }
    const key = schemaKey(name);
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const raw = await sql.introspectTable(name);
    if (raw === null) throw notFound(`table not found: ${name}`);
    cache.set(key, raw);
    return raw;
  }

  async function listTables(): Promise<string[]> {
    const cached = listCache.get(LIST_KEY);
    if (cached !== undefined) return [...cached];
    const all = await sql.listTables();
    const userTables = all.filter((name) => !isSystemTable(name));
    listCache.set(LIST_KEY, userTables);
    return [...userTables];
  }

  async function listAllTableNames(includeSystem: boolean): Promise<string[]> {
    if (!includeSystem) return listTables();
    const cached = listCache.get(LIST_ALL_KEY);
    if (cached !== undefined) return [...cached];
    const all = await sql.listTables();
    const names = all.filter((name) => !name.toLowerCase().startsWith('sqlite_'));
    listCache.set(LIST_ALL_KEY, names);
    return [...names];
  }

  async function listAllSchemas(opts?: { includeSystem?: boolean }): Promise<TableSchema[]> {
    const names = await listAllTableNames(opts?.includeSystem === true);
    const results: (TableSchema | undefined)[] = new Array(names.length);
    const missing: Array<{ index: number; name: string }> = [];

    names.forEach((name, index) => {
      const cached = cache.get(schemaKey(name));
      if (cached !== undefined) results[index] = cached;
      else missing.push({ index, name });
    });

    if (missing.length > 0) {
      const schemas = await introspectAllBatched(
        sql,
        missing.map((m) => m.name),
      );
      const byName = new Map(
        schemas.map((schema) => [schema.name.toLowerCase(), schema]),
      );
      for (const { index, name } of missing) {
        const raw = byName.get(name.toLowerCase());
        if (raw === undefined) continue;
        cache.set(schemaKey(name), raw);
        results[index] = raw;
      }
    }

    return results.filter((schema): schema is TableSchema => schema !== undefined);
  }

  function invalidate(table?: string): void {
    if (table === undefined) {
      cache.clear();
      listCache.clear();
      return;
    }
    cache.delete(schemaKey(table));
  }

  async function createTable(spec: TableSpec): Promise<TableSchema> {
    const normalized = normalizeTableSpec(spec, { allowSystem: false });
    const existing = await sql.introspectTable(normalized.name);
    if (existing !== null) {
      throw conflict(`table already exists: ${normalized.name}`);
    }
    const indexes = normalized.indexes ?? [];
    if (indexes.length > 0) {
      const existingIndexNames = await fetchIndexNames(sql);
      for (const idx of indexes) {
        if (existingIndexNames.has(idx.name!.toLowerCase())) {
          throw conflict(`index name already exists: ${idx.name}`);
        }
      }
    }
    try {
      await execDdl(buildCreateTable(normalized));
      for (const idx of indexes) {
        await execDdl(buildCreateIndex(normalized.name, idx));
      }
    } catch (err) {
      try {
        await sql.exec(buildDropTable(normalized.name));
      } catch {
        // best-effort cleanup; ignore cleanup errors
      }
      afterDdl(normalized.name, true);
      if (err instanceof HttpError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw validation(message);
    }
    afterDdl(normalized.name, true);
    return getTable(normalized.name);
  }

  async function dropTable(name: string): Promise<void> {
    validateIdent(name, { allowSystem: false });
    const existing = await sql.introspectTable(name);
    if (existing === null) throw notFound(`table not found: ${name}`);
    await execDdl(buildDropTable(existing.name));
    afterDdl(existing.name, true);
  }

  async function addColumn(table: string, col: ColumnSpec): Promise<TableSchema> {
    const normalized = normalizeTableSpec(
      { name: table, columns: [col] },
      { allowSystem: false },
    );
    const normalizedCol = normalized.columns[0]!;
    const current = await sql.introspectTable(table);
    if (current === null) throw notFound(`table not found: ${table}`);
    if (
      current.columns.some((c) => c.name.toLowerCase() === normalizedCol.name.toLowerCase())
    ) {
      throw conflict(`column already exists: ${table}.${normalizedCol.name}`);
    }
    await execDdl(buildAddColumn(current.name, normalizedCol));
    afterDdl(current.name, false);
    return getTable(current.name);
  }

  async function dropColumn(table: string, col: string): Promise<TableSchema> {
    validateIdent(table, { allowSystem: false });
    validateIdent(col, { allowSystem: false });
    const current = await sql.introspectTable(table);
    if (current === null) throw notFound(`table not found: ${table}`);
    const found =
      current.columns.find((c) => c.name === col) ??
      current.columns.find((c) => c.name.toLowerCase() === col.toLowerCase());
    if (found === undefined) throw notFound(`column not found: ${table}.${col}`);
    await execDdl(buildDropColumn(current.name, found.name));
    afterDdl(current.name, false);
    return getTable(current.name);
  }

  async function createIndex(table: string, index: IndexSpec): Promise<TableSchema> {
    validateIdent(table, { allowSystem: false });
    if (index === null || typeof index !== 'object') throw validation('invalid index spec');
    if (!Array.isArray(index.columns) || index.columns.length === 0) {
      throw validation(`index on ${table} must have at least one column`);
    }
    const columns = index.columns.map((col) => {
      validateIdent(col, { allowSystem: false });
      return col;
    });
    let name: string;
    if (index.name !== undefined) {
      validateIdent(index.name, { allowSystem: false });
      name = index.name;
    } else {
      name = defaultIndexName(table, { columns });
      validateIdent(name, { allowSystem: false });
    }
    const unique = index.unique === true;

    const current = await sql.introspectTable(table);
    if (current === null) throw notFound(`table not found: ${table}`);
    if (
      current.indexes.some(
        (i) => !i.partial && i.unique === unique && sameColumnSet(i.columns, columns),
      )
    ) {
      throw conflict(`equivalent index already exists on ${table}`);
    }
    if (await indexNameExists(sql, name)) {
      throw conflict(`index name already exists: ${name}`);
    }

    await execDdl(buildCreateIndex(current.name, { name, columns, unique }));
    afterDdl(current.name, false);
    return getTable(current.name);
  }

  async function dropIndex(table: string, name: string): Promise<TableSchema> {
    validateIdent(table, { allowSystem: false });
    validateIdent(name, { allowSystem: false });
    if (isSystemTable(table)) {
      throw validation(`system tables cannot be modified: ${table}`);
    }
    if (isSystemTable(name)) {
      throw validation(`internal index cannot be dropped: ${name}`);
    }
    const current = await sql.introspectTable(table);
    if (current === null) throw notFound(`table not found: ${table}`);
    const found =
      current.indexes.find((idx) => idx.name === name) ??
      current.indexes.find((idx) => idx.name.toLowerCase() === name.toLowerCase());
    if (found === undefined) {
      throw notFound(`index not found: ${table}.${name}`);
    }
    await execDdl(`DROP INDEX ${sql.dialect.quote(found.name)}`);
    afterDdl(current.name, false);
    return getTable(current.name);
  }

  async function ensureSchemaMethod(specs: TableSpec[]): Promise<void> {
    try {
      // Public service surface rejects system-prefixed specs before touching the driver.
      for (const spec of specs) normalizeTableSpec(spec);
      const changed = await applyEnsureSchema(sql, specs);
      if (changed.length === 0) return;
      const oldKeys = changed.map((table) => schemaKey(table));
      for (const table of changed) versions.bump(table);
      for (const key of oldKeys) cache.delete(key);
      for (const table of changed) cache.delete(schemaKey(table));
      listCache.clear();
    } catch (err) {
      const names: string[] = [];
      if (Array.isArray(specs)) {
        for (const spec of specs) {
          if (spec && typeof spec === 'object' && typeof spec.name === 'string') {
            names.push(spec.name);
          }
        }
      }
      for (const name of names) {
        const oldKey = schemaKey(name);
        versions.bump(name);
        cache.delete(oldKey);
        cache.delete(schemaKey(name));
      }
      listCache.clear();
      throw err;
    }
  }

  return {
    getTable,
    listTables,
    listAllSchemas,
    invalidate,
    ensureSchema: ensureSchemaMethod,
    createTable,
    dropTable,
    addColumn,
    dropColumn,
    createIndex,
    dropIndex,
  };
}
