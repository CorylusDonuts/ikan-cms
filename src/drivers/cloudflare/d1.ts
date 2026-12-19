import type {
  ColumnSchema,
  Dialect,
  IndexSchema,
  Row,
  SqlBatchResult,
  SqlDriver,
  SqlResult,
  SqlStatement,
  TableSchema,
} from '../../types.ts';

// Structural local types: this adapter must not depend on @cloudflare/workers-types.
type D1Prepared = {
  bind(...values: unknown[]): D1Prepared;
  all<T = Row>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes?: number; last_row_id?: number } }>;
};

type D1ResultLike = {
  results?: Row[];
  success?: boolean;
  meta?: { changes?: number; last_row_id?: number };
};

export type D1DatabaseLike = {
  prepare(sql: string): D1Prepared;
  exec(sql: string): Promise<unknown>;
  batch(statements: D1Prepared[]): Promise<D1ResultLike[]>;
};

const dialect: Dialect = {
  quote(id: string): string {
    return `"${id.replaceAll('"', '""')}"`;
  },
  placeholder(_index: number): string {
    return '?';
  },
};

type PendingTable = {
  name: string;
  tableInfo: Row[];
  indexList: Row[];
  tableSql: string;
};

type PendingIndex = {
  owner: string;
  name: string;
  unique: boolean;
  partial: boolean;
};

function indexKey(table: string, index: string): string {
  return `${table}\u0000${index}`;
}

// Strip SQL single-quoted strings, double-quoted identifiers/strings, line comments
// and block comments so keyword detection cannot be fooled by literals or comments.
function stripSqlNoise(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i = Math.min(sql.length, i + 2);
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function hasAutoIncrement(sql: string): boolean {
  return /\bAUTOINCREMENT\b/i.test(stripSqlNoise(sql));
}

export function d1Driver(db: D1DatabaseLike): SqlDriver {
  const allRows = async (sql: string, params?: unknown[]): Promise<Row[]> => {
    const stmt = db.prepare(sql).bind(...(params ?? []));
    const res = await stmt.all<Row>();
    return res.results;
  };

  const batch = async (statements: SqlStatement[]): Promise<SqlBatchResult[]> => {
    const prepared = statements.map((statement) =>
      db.prepare(statement.sql).bind(...(statement.params ?? [])),
    );
    const results = await db.batch(prepared);
    return results.map((r) => ({
      rows: r.results ?? [],
      changes: r.meta?.changes ?? 0,
      lastRowId: r.meta?.last_row_id ?? null,
    }));
  };

  const listTables = async (): Promise<string[]> => {
    const rows = await allRows(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND substr(lower(name), 1, 7) != 'sqlite_' ORDER BY name`,
    );
    return rows.map((r) => String(r.name));
  };

  const introspectNames = async (names: string[]): Promise<TableSchema[]> => {
    if (names.length === 0) return [];

    // Round 1: exactly one db.batch() for all target tables.
    const round1Statements: SqlStatement[] = [];
    for (const name of names) {
      const quoted = dialect.quote(name);
      round1Statements.push({ sql: `PRAGMA table_xinfo(${quoted})` });
      round1Statements.push({ sql: `PRAGMA index_list(${quoted})` });
      round1Statements.push({
        sql: `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE`,
        params: [name],
      });
    }
    const round1 = await batch(round1Statements);

    const pending: PendingTable[] = [];
    const pendingIndexes: PendingIndex[] = [];
    for (let i = 0; i < names.length; i++) {
      const tableInfo = round1[i * 3]!.rows;
      const indexList = round1[i * 3 + 1]!.rows;
      const tableSqlRows = round1[i * 3 + 2]!.rows;
      const master = tableSqlRows[0];
      if (!master || typeof master.name !== 'string') continue;
      if (tableInfo.length === 0) continue;
      const canonicalName = master.name;
      const tableSql = typeof master.sql === 'string' ? master.sql : '';
      pending.push({ name: canonicalName, tableInfo, indexList, tableSql });
      for (const idx of indexList) {
        const origin = String(idx.origin ?? '');
        if (origin !== 'c' && origin !== 'u') continue;
        pendingIndexes.push({
          owner: canonicalName,
          name: String(idx.name),
          unique: Number(idx.unique) === 1,
          partial: Number(idx.partial) === 1,
        });
      }
    }

    // Round 2: exactly one db.batch() for every discovered index (skipped when there are none).
    const indexColumnsByKey = new Map<string, string[] | null>();
    if (pendingIndexes.length > 0) {
      const round2 = await batch(
        pendingIndexes.map((idx) => ({ sql: `PRAGMA index_info(${dialect.quote(idx.name)})` })),
      );
      pendingIndexes.forEach((idx, i) => {
        const rawRows = round2[i]!.rows;
        const key = indexKey(idx.owner, idx.name);
        if (rawRows.some((r) => r.name == null)) {
          // Expression index (or any null column name): omit the whole index.
          indexColumnsByKey.set(key, null);
          return;
        }
        const cols = rawRows
          .map((r) => ({ seqno: Number(r.seqno), name: String(r.name) }))
          .sort((a, b) => a.seqno - b.seqno)
          .map((r) => r.name);
        indexColumnsByKey.set(key, cols);
      });
    }

    const schemas: TableSchema[] = [];
    for (const t of pending) {
      const hasAutoIncrementKeyword = hasAutoIncrement(t.tableSql);
      const rawCols = t.tableInfo
        .map((r) => {
          const hidden = Number(r.hidden ?? 0);
          return {
            cid: Number(r.cid),
            name: String(r.name),
            type: r.type == null ? '' : String(r.type),
            notnull: Number(r.notnull ?? 0),
            dflt_value: r.dflt_value == null ? null : String(r.dflt_value),
            pk: Number(r.pk ?? 0),
            hidden,
          };
        })
        .filter((c) => c.hidden !== 1)
        .sort((a, b) => a.cid - b.cid);

      const pkCols = rawCols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
      const primaryKey = pkCols.map((c) => c.name);

      const columns: ColumnSchema[] = rawCols.map((c) => ({
        name: c.name,
        type: c.type,
        notNull: c.notnull === 1,
        pk: c.pk > 0,
        autoIncrement:
          hasAutoIncrementKeyword && c.pk > 0 && pkCols.length === 1 && /INTEGER/i.test(c.type),
        default: c.dflt_value,
        ...(c.hidden === 2 || c.hidden === 3 ? { generated: true } : {}),
      }));

      const indexes: IndexSchema[] = pendingIndexes
        .filter((idx) => idx.owner === t.name)
        .flatMap((idx) => {
          const cols = indexColumnsByKey.get(indexKey(t.name, idx.name));
          if (cols === null || cols === undefined) return [];
          return [
            {
              name: idx.name,
              columns: cols,
              unique: idx.unique,
              ...(idx.partial ? { partial: true } : {}),
            },
          ];
        })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      schemas.push({ name: t.name, columns, primaryKey, indexes });
    }
    return schemas;
  };

  return {
    dialect,

    async all<T = Row>(sql: string, params?: unknown[]): Promise<T[]> {
      return (await allRows(sql, params)) as T[];
    },

    async run(sql: string, params?: unknown[]): Promise<SqlResult> {
      const stmt = db.prepare(sql).bind(...(params ?? []));
      const res = await stmt.run();
      return {
        changes: res.meta?.changes ?? 0,
        lastRowId: res.meta?.last_row_id ?? null,
      };
    },

    async exec(sql: string): Promise<void> {
      await db.exec(sql);
    },

    batch,
    listTables,

    async introspectTable(name: string): Promise<TableSchema | null> {
      const schemas = await introspectNames([name]);
      return schemas[0] ?? null;
    },

    async introspectAll(names?: string[]): Promise<TableSchema[]> {
      const targetNames = names ?? (await listTables());
      return introspectNames(targetNames);
    },
  };
}
