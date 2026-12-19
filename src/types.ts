import type { ErrorCode } from './errors.ts';

// Frozen public/frozen contract types for @ikan/cms. See PLAN.md §4.1.

export type Row = Record<string, unknown>;
export type Literal = string | number | boolean | null;

// ---- Schema
export type ColumnType = 'INTEGER' | 'TEXT' | 'REAL' | 'BLOB' | 'NUMERIC';

export type ColumnSchema = {
  name: string;
  type: string;            // declared type as stored in SQLite
  notNull: boolean;
  pk: boolean;
  autoIncrement: boolean;
  default: string | null;  // raw SQL default text from PRAGMA, or null
  generated?: boolean;     // true only for GENERATED columns (present only when generated)
};

export type IndexSchema = {
  name: string;
  columns: string[];
  unique: boolean;
  partial?: boolean;       // true only for partial indexes (present only when partial)
};

export type TableSchema = {
  name: string;
  columns: ColumnSchema[];
  primaryKey: string[];    // column names in pk order; [] if none
  indexes: IndexSchema[];  // non-PK indexes (origin 'c' or 'u')
};

// ---- DDL specs
export type ColumnSpec = {
  name: string;
  type: string;            // canonical or alias; normalized by ddl.ts
  notNull?: boolean;
  primaryKey?: boolean;
  autoIncrement?: boolean;
  unique?: boolean;
  default?: string | number | boolean;  // 'CURRENT_TIMESTAMP'|'CURRENT_DATE'|'CURRENT_TIME' emitted raw
  collate?: 'NOCASE' | 'BINARY' | 'RTRIM';
};

export type IndexSpec = {
  name?: string;
  columns: string[];
  unique?: boolean;
};

export type TableSpec = {
  name: string;
  columns: ColumnSpec[];
  indexes?: IndexSpec[];
};

// ---- Query
export type CompareOp = '==' | '!=' | '<' | '<=' | '>' | '>=';

export type FilterExpr =
  | { kind: 'and'; left: FilterExpr; right: FilterExpr }
  | { kind: 'or'; left: FilterExpr; right: FilterExpr }
  | { kind: 'not'; expr: FilterExpr }
  | { kind: 'cmp'; column: string; op: CompareOp; value: Literal }
  | { kind: 'isNull'; column: string; negated: boolean }
  | { kind: 'contains'; column: string; value: string };

export type SortSpec = {
  column: string;
  direction: 'asc' | 'desc';
};

export type AggregateSpec = {
  fn: 'count';                        // whitelisted aggregate functions
  column: '*';                        // count(*) only in v1
  alias: 'count';                     // server-assigned name in meta.aggregates
};

export type SelectQuery = {
  filter: FilterExpr | null;
  select: string[] | null;  // null = all columns from schema
  sort: SortSpec[];
  limit: number;
  offset: number;
};

export type SqlFragment = {
  sql: string;
  params: unknown[];
};

// ---- Drivers
export type SqlResult = {
  changes: number;
  lastRowId: number | string | null;
};

export type SqlStatement = {
  sql: string;
  params?: unknown[];
};

export type SqlBatchResult = SqlResult & {
  rows: Row[];
};

export type Dialect = {
  quote(id: string): string;
  placeholder(index: number): string;
};

export interface SqlDriver {
  readonly dialect: Dialect;
  all<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<SqlResult>;
  exec(sql: string): Promise<void>;                       // DDL / multi-statement
  batch(statements: SqlStatement[]): Promise<SqlBatchResult[]>;  // one D1 query for the whole batch
  listTables(): Promise<string[]>;                        // all tables incl. system
  introspectTable(name: string): Promise<TableSchema | null>;   // ≤ 2 batch calls
  introspectAll(names?: string[]): Promise<TableSchema[]>;      // ≤ 2 batch calls total, any table count
}

export type BlobMeta = {
  key: string;
  size: number;
  etag?: string;
  uploaded?: string;        // ISO string
  contentType?: string;
  custom?: Record<string, string>;
};

export type BlobObject = {
  key: string;
  size: number;
  etag?: string;
  uploaded?: string;
  contentType?: string;
  body: ReadableStream<Uint8Array>;
};

export interface BlobStore {
  head(key: string): Promise<BlobMeta | null>;
  get(key: string, opts?: { range?: { offset: number; length: number } }): Promise<BlobObject | null>;
  put(
    key: string,
    body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
    meta?: { contentType?: string; custom?: Record<string, string> },
  ): Promise<BlobMeta>;
  delete(key: string): Promise<boolean>;
  list(opts: { prefix?: string; cursor?: string; delimiter?: string; limit?: number }): Promise<{
    items: BlobMeta[];
    prefixes: string[];
    cursor: string | null;
  }>;
}

// ---- RBAC / identity
export type Action = 'read' | 'write' | 'delete';

export type RolePermissions = {
  tables: Record<string, Action[]>;   // table name or '*' (includes system tables)
  folders: Record<string, Action[]>;  // key prefix or '*'
};

export type RoleAccess = {
  panel: boolean;                     // explicit per-role panel_access flag
  permissions: RolePermissions;
};

export type Caller = {
  username: string | null;            // null for anonymous or system callers
  role: string;                       // '' = public
  system: boolean;                    // trusted in-process caller (connect/admin/as)
  panel?: boolean;                    // role panel_access flag; absent/false for anonymous/deleted/hook callers
  permissions: RolePermissions;       // resolved once from the role
};

export type SessionInfo = {
  username: string;
  role: string;
  panel: boolean;
  permissions: RolePermissions;
};

export type RoleRow = {
  name: string;
  panel: boolean;
  tablePermissions: Record<string, Action[]>;
  folderPermissions: Record<string, Action[]>;
};

export type UserRow = {
  username: string;
  email: string | null;
  role: string;
  createdAt: string;
};

export type FileEntry = {
  name: string;                       // final segment (folder entries have no trailing slash)
  key: string;                        // full key; folder entries end with '/'
  isFolder: boolean;
  size?: number;
  uploaded?: string;
  etag?: string;
  contentType?: string;
};

export type FileMoveEntry = { from: string; to: string };
export type FileMoveFailure = { from: string; to: string; code: ErrorCode; message: string };
export type FileMoveBatchResult = {
  moved: FileMoveEntry[];
  failed: FileMoveFailure[];
  nextCursor: string | null;          // non-null => call again with cursor for more source objects
};
export type FileDeleteFailure = { key: string; code: ErrorCode; message: string };
export type FileDeleteBatchResult = {
  deleted: string[];
  failed: FileDeleteFailure[];
  nextCursor: string | null;          // non-null => call again with cursor for more prefix keys
};

// ---- Hooks
export type CallCtx = {
  caller: Caller;
  request?: Request;
};

export type BeforeQueryCtx = {
  action: 'select' | 'insert' | 'update' | 'delete';
  table: string;
  query: SelectQuery | null;                 // mutable (select only)
  values: Record<string, unknown> | null;    // mutable (insert/update)
  pk: unknown;                               // update/delete
  caller: Caller;
  request?: Request;
};

export type AfterReadCtx = {
  action: 'select';
  table: string;
  rows: Row[];                               // mutable
  caller: Caller;
  request?: Request;
};

export type AfterWriteCtx = {
  action: 'insert' | 'update' | 'delete';
  table: string;
  result: Row | null;                        // mutable; null for delete
  caller: Caller;
  request?: Request;
};

export type FileAccessCtx = {
  op: 'read' | 'write' | 'delete' | 'list' | 'move';
  key?: string;                              // object ops (from key for move)
  to?: string;                               // destination key for move
  prefix?: string;                           // list op (normalized dir prefix, '' or ends with '/')
  caller: Caller;
  request?: Request;
};

export type LoginHookCtx = {
  user: UserRow;
  request: Request;
};

export type CreateUserHookCtx = {
  user: { username: string; email: string | null; role: string };
  request?: Request;
};

export type Hooks = {
  authenticate?: (req: Request) => Promise<Caller | null>;
  onLogin?: (ctx: LoginHookCtx) => Promise<{ role?: string } | void> | { role?: string } | void;
  onCreateUser?: (ctx: CreateUserHookCtx) => Promise<{ role?: string } | void> | { role?: string } | void;
  beforeQuery?: (ctx: BeforeQueryCtx) => Promise<void> | void;      // mutate ctx or throw HttpError
  afterRead?: (ctx: AfterReadCtx) => Promise<Row[] | void> | Row[] | void;
  afterWrite?: (ctx: AfterWriteCtx) => Promise<Row | null | void> | Row | null | void;
  onFileAccess?: (ctx: FileAccessCtx) => Promise<void> | void;      // observe/deny (throw HttpError)
};

export type StartupCtx = {
  sql: SqlDriver;
  blob: BlobStore;
  config: CmsConfig;
  ensureSchema: (specs: TableSpec[]) => Promise<void>;
};

export type StartupHook = (ctx: StartupCtx) => Promise<void> | void;

// ---- Assets / config
export type AssetManifest = Record<string, { body: string | Uint8Array; contentType: string }>;

export type CacheConfig = {
  enabled?: boolean;
  maxBytes?: number;
  ttlMs?: number;
};

export type SchemaCacheConfig = {
  maxBytes?: number;
  ttlMs?: number;
};

export type PermissionsCacheConfig = {
  maxBytes?: number;
  ttlMs?: number;
};

export type CmsConfig = {
  basePath?: string;                     // default '/admin'; leading '/', no trailing '/' unless '/'
  sql: SqlDriver;
  blob: BlobStore;
  secret: string;                        // HMAC key for session cookies (required)
  adminRole?: string;                    // default 'admin'
  sessionTtlSec?: number;                // default 14400 (4h)
  defaultLimit?: number;                 // default 50
  maxLimit?: number;                     // default 200
  cache?: CacheConfig;                   // defaults: enabled=true, maxBytes=8MiB, ttlMs=15000
  schemaCache?: SchemaCacheConfig;       // defaults: maxBytes=2MiB, ttlMs=60000
  permissionsCache?: PermissionsCacheConfig;  // defaults: maxBytes=256KiB, ttlMs=60000
  hooks?: Hooks;
  onStartup?: StartupHook[];
  assets?: AssetManifest;
  seedAdminUser?: { username: string; password: string };
};

// ---- Public API
export type RowQueryInput = {
  filter?: string;
  select?: string[];
  sort?: SortSpec[];
  limit?: number;
  offset?: number;
  aggregates?: Array<'count'>;
};

export type CmsClient = {
  caller: Caller;
  query(table: string, query: SelectQuery): Promise<Row[]>;
  list(
    table: string,
    opts?: RowQueryInput,
  ): Promise<{
    data: Row[];
    meta: { limit: number; offset: number; aggregates?: Record<string, number> };
  }>;
  get(table: string, pk: unknown): Promise<Row | null>;
  create(table: string, values: Row): Promise<Row>;
  update(table: string, pk: unknown, values: Row): Promise<Row | null>;
  remove(table: string, pk: unknown): Promise<boolean>;
  schema(): Promise<TableSchema[]>;
  files: {
    head(key: string): Promise<BlobMeta | null>;
    get(key: string, opts?: { range?: { offset: number; length: number } }): Promise<BlobObject | null>;
    put(
      key: string,
      body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
      meta?: { contentType?: string; custom?: Record<string, string> },
    ): Promise<BlobMeta>;
    delete(key: string): Promise<boolean>;
    list(
      dir: string,
      opts?: { cursor?: string; limit?: number },
    ): Promise<{ entries: FileEntry[]; cursor: string | null }>;
  };
  sql: SqlDriver;
};

export type Cms<E = unknown> = {
  fetch(req: Request, env: E, opts?: { caller?: Caller }): Promise<Response | null>;
  connect(env: E, caller?: Caller): Promise<CmsClient>;
  admin(env: E): Promise<CmsClient>;
  as(env: E, role: string): Promise<CmsClient>;
  asUser(env: E, username: string): Promise<CmsClient>;
  migrate(env: E): Promise<void>;
  ensureStarted(env: E): Promise<void>;
};
