import type { ErrorCode } from './errors.ts';
import type { RowsService } from './core/rows-service.ts';
import type { FileService } from './files/service.ts';
import type { SchemaService } from './core/schema/service.ts';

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
  skipHooks?: boolean;
};

export type HookEvent =
  | 'auth.authenticate'
  | 'auth.login'
  | 'auth.logout'
  | 'auth.password'
  | 'rows.select'
  | 'rows.insert'
  | 'rows.update'
  | 'rows.delete'
  | 'files.read'
  | 'files.list'
  | 'files.write'
  | 'files.delete'
  | 'files.move'
  | 'schema.createTable'
  | 'schema.dropTable'
  | 'schema.addColumn'
  | 'schema.dropColumn'
  | 'schema.createIndex'
  | 'schema.dropIndex'
  | 'lifecycle.startup';

export type HookDomain = 'auth' | 'rows' | 'files' | 'schema' | 'lifecycle';

export type HookEventPattern =
  | HookEvent
  | `${HookDomain}.*`
  | '*';

export type HookEventInputMap = {
  'auth.authenticate': { caller?: Caller | null };
  'auth.login': { identifier: string };
  'auth.logout': Record<string, never>;
  'auth.password': { username: string; newPassword: string };
  'rows.select': { table: string; query: SelectQuery };
  'rows.insert': { table: string; values: Row };
  'rows.update': { table: string; pk: unknown; values: Row };
  'rows.delete': { table: string; pk: unknown };
  'files.read': {
    key: string;
    kind: 'head' | 'get';
    range?: { offset: number; length: number };
  };
  'files.list': {
    prefix: string;
    cursor?: string;
    limit?: number;
    includeHidden?: boolean;
  };
  'files.write': {
    key: string;
    meta: { contentType?: string; custom?: Record<string, string> };
  };
  'files.delete': { key: string };
  'files.move': { from: string; to: string; overwrite?: boolean };
  'schema.createTable': { spec: TableSpec };
  'schema.dropTable': { table: string };
  'schema.addColumn': { table: string; column: ColumnSpec };
  'schema.dropColumn': { table: string; column: string };
  'schema.createIndex': { table: string; index: IndexSpec };
  'schema.dropIndex': { table: string; index: string };
  'lifecycle.startup': StartupCtx;
};

export type HookEventResultMap = {
  'auth.authenticate': Caller | null;
  'auth.login': { user: UserRow; role: string };
  'auth.logout': void;
  'auth.password': void;
  'rows.select': Row[];
  'rows.insert': Row;
  'rows.update': Row | null;
  'rows.delete': boolean;
  'files.read': BlobMeta | BlobObject | null;
  'files.list': { entries: FileEntry[]; cursor: string | null };
  'files.write': BlobMeta;
  'files.delete': boolean;
  'files.move': BlobMeta;
  'schema.createTable': TableSchema;
  'schema.dropTable': void;
  'schema.addColumn': TableSchema;
  'schema.dropColumn': TableSchema;
  'schema.createIndex': TableSchema;
  'schema.dropIndex': TableSchema;
  'lifecycle.startup': void;
};

type HookEventMetaMap = {
  'auth.authenticate': { request: Request };
  'auth.login': { request?: Request; caller?: Caller };
  'auth.logout': { caller: Caller; request?: Request };
  'auth.password': { caller?: Caller; request?: Request };
  'rows.select': { caller: Caller; request?: Request };
  'rows.insert': { caller: Caller; request?: Request };
  'rows.update': { caller: Caller; request?: Request };
  'rows.delete': { caller: Caller; request?: Request };
  'files.read': { caller: Caller; request?: Request };
  'files.list': { caller: Caller; request?: Request };
  'files.write': { caller: Caller; request?: Request };
  'files.delete': { caller: Caller; request?: Request };
  'files.move': { caller: Caller; request?: Request };
  'schema.createTable': { caller: Caller; request?: Request };
  'schema.dropTable': { caller: Caller; request?: Request };
  'schema.addColumn': { caller: Caller; request?: Request };
  'schema.dropColumn': { caller: Caller; request?: Request };
  'schema.createIndex': { caller: Caller; request?: Request };
  'schema.dropIndex': { caller: Caller; request?: Request };
  'lifecycle.startup': Record<string, never>;
};

export type HookEventMeta<E extends HookEvent> = {
  [K in E]: { event: K } & HookEventMetaMap[K];
}[E];

export type HookEventBase<E extends HookEvent> = {
  [K in E]: HookEventMetaMap[K];
}[E];

export type HookEventInput<E extends HookEvent> = {
  [K in E]: HookEventInputMap[K];
}[E];

export type HookEventResult<E extends HookEvent> = {
  [K in E]: HookEventResultMap[K];
}[E];

type HookCtxBaseMap = {
  [K in HookEvent]: {
    event: K;
    readonly input: HookEventInputMap[K];
    rows: RowsService;
    files: FileService;
    schema: SchemaService;
  } & HookEventMetaMap[K];
};

export type MatchCtx<E extends HookEvent> = {
  [K in E]: Readonly<
    { event: K; input: Readonly<HookEventInputMap[K]> } & HookEventMetaMap[K]
  >;
}[E];

export type BeforeCtx<E extends HookEvent> = HookCtxBaseMap[E];

export type AfterCtx<E extends HookEvent> = {
  [K in E]: HookCtxBaseMap[K] & { result: HookEventResultMap[K] };
}[E];

export type ErrorCtx<E extends HookEvent> = {
  [K in E]: HookCtxBaseMap[K] & {
    error: unknown;
    phase: 'before' | 'operation' | 'after';
    result?: HookEventResultMap[K];
  };
}[E];

type EventsOfPattern<P extends HookEventPattern> =
  P extends '*' ? HookEvent :
  P extends `${infer D}.*` ? Extract<HookEvent, `${D}.${string}`> :
  P;

type HookFor<P extends HookEventPattern> = {
  event: P;
  match?: (ctx: MatchCtx<EventsOfPattern<P>>) => boolean;
  before?: (ctx: BeforeCtx<EventsOfPattern<P>>) => Promise<void> | void;
  after?: (ctx: AfterCtx<EventsOfPattern<P>>) => Promise<void> | void;
  error?: (ctx: ErrorCtx<EventsOfPattern<P>>) => Promise<void> | void;
};

export type Hook =
  | { [E in HookEvent]: HookFor<E> }[HookEvent]
  | { [D in HookDomain]: HookFor<`${D}.*`> }[HookDomain]
  | HookFor<'*'>;
export type StartupCtx = {
  sql: SqlDriver;
  blob: BlobStore;
  config: CmsConfig;
  ensureSchema: (specs: TableSpec[]) => Promise<void>;
};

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
  hooks?: Hook[];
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
