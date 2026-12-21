# `@ikan/cms` Implementation Plan & Frozen Contracts

A self-contained, Cloudflare-oblivious CMS engine for D1-like SQL + R2-like blob storage.
This repository (`~/Dev/ikan-cms`) is the whole product. The `ikan` app consumes it as a local
package (`"@ikan/cms": "file:../ikan-cms"`). Nothing in `src/` may import from the host app.

> **Frozen contracts** are marked `[FROZEN]`. Subagents must not edit frozen files or change
> frozen signatures. If a contract is insufficient, report the gap to the lead. The lead amends
> this document and the frozen file before the next wave.

---

## 1. Scope

### In scope (engine)
- Single-entry-point CMS: `createCms(config)` → `{ fetch, connect, admin, as, asUser, migrate, ensureStarted }`.
- Configurable mount path (`basePath`, e.g. `/admin`, `/panel`, `/api`), own static assets served under it.
- Filter query language: tokenizer → recursive-descent parser → AST → parameterized SQL.
- In-memory byte-budgeted LRU for query results and introspected schema, version-based invalidation.
- Schemaless tables: introspection-driven, lazy per-table schema cache, DDL endpoints.
- Startup gate: system migration via introspection (`ensureSchema`), then the
  `lifecycle.startup` hook event.
- Hooks: event-based `Hook[]` — events for `auth.*`, `rows.*`, `files.*`, `schema.*`, and
  `lifecycle.startup`; exact/domain-wildcard/`*` patterns; `match` + `before`/`after`/`error`
  phases; hooks receive `ctx.caller`/`ctx.request` and live service handles (`ctx.rows`,
  `ctx.files`, `ctx.schema`) called with explicit `CallCtx` (`{ caller, request?, skipHooks? }`).
  Authoritative design: `HOOKS_PLAN.md`.
- RBAC: roles (`_cms_roles`) + users (`_cms_users`), one unified action set `read | write | delete`
  for both tables and folders, wildcard `*` (which includes system tables, and `*` with all actions is "admin").
- **No admin-only code paths**: every endpoint is permission-checked. System tables are managed through
  the ordinary `/items` API with built-in field/guard hooks.
- R2 as filesystem: path = key, no file table/id. Directory listing for a file explorer, Range/ETag/conditional GET.
- Programmatic internal access (`connect`/`admin`/`as`/`asUser`) sharing the exact same pipeline as HTTP.
- Cloudflare adapters (`d1Driver`, `r2Store`) behind driver interfaces.
- Admin panel: **in scope, deferred** (Wave 8, after the engine stabilizes). Ships as a Svelte 5 + Vite
  app built into the embedded `AssetManifest` exported as `@ikan/cms/assets`.

### Out of scope
- Joins / subqueries / `expand`.
- Row-level permission filters stored in roles (use `rows.select` `before` hooks to inject AST filters).
- `_cms_meta` or any migration bookkeeping table (schema itself is the version).
- KV namespaces, Cache API tier, durable objects.
- Non-SQLite SQL dialects (compiler targets SQLite, `Dialect` only abstracts quoting/placeholders).
- File query AST / filter / sort (filesystem listing only, see §4.10).
- Changes in the host app (`~/Dev/ikan`) until Wave 7.

---

## 2. Conventions

- **TypeScript**, ESM, zero runtime dependencies. Node 22 runs `.ts` directly (type stripping):
  - **Erasable syntax only**: no `enum`, no `namespace`, no parameter properties, no decorators.
  - All relative imports include the extension: `import { HttpError } from './errors.ts'`.
  - Type-only imports use `import type`.
  - `strict`, `verbatimModuleSyntax`, `erasableSyntaxOnly`, `allowImportingTsExtensions`, `noEmit`.
- **Tests**: `node:test` + `node:assert/strict`, flat files in `test/*.test.ts`.
  Commands (from repo root): `npm run typecheck`, `npm test`.
- **No new runtime deps.** Dev deps only: `typescript`, `@types/node`.
- **Layering** (enforced by review):
  - `core/**` must not import `auth/`, `http/`, `files/`, `drivers/cloudflare/**`, or `drivers/node-sqlite.ts`.
  - `drivers/cloudflare/**` and `drivers/node-sqlite.ts` are the only places that touch host APIs.
  - `http/**` is the only place that constructs `Response`.
  - `core/`, `auth/`, `files/` use standard web APIs only (`crypto.subtle`, `TextEncoder`, `Web Streams`).
- **Errors**: throw `HttpError` (§4.2) for anything a client caused. Never throw on stale cache.
- **Test doubles**: `src/drivers/node-sqlite.ts` (in-memory SQLite via `node:sqlite`) and
  `test/helpers/memory-blob.ts` (Map-backed `BlobStore`). Every later-wave test uses these.
- **Subagent file ownership**: each subagent writes only its assigned files. Never edit another
  subagent's files, frozen files, `package.json`, or `tsconfig.json`.
- **Package independence**: zero imports from outside this repo, `npm test` passes with the host app absent.

---

## 3. Directory layout

```
~/Dev/ikan-cms/
  PLAN.md                          [FROZEN: lead only]
  package.json                     [FROZEN]  "@ikan/cms", exports "." / "./cloudflare" / "./assets"
  tsconfig.json                    [FROZEN]  include ["src", "test"]
  README.md                        Wave 5B
  examples/cloudflare-worker.ts    Wave 5B (not in tsconfig)
  src/
    index.ts                       Wave 5A     public exports: createCms + types + defaultAssets
    create.ts                      Wave 5A     factory, wiring, routing, startup, asset fallback
    assets.ts                      Wave 5A     export { defaultAssets as panelAssets } (panel wave replaces)
    types.ts                       [FROZEN]    all public/frozen types
    errors.ts                      [FROZEN]    HttpError, ErrorCode
    drivers/
      sql.ts                       [FROZEN]    SqlDriver, Dialect, SqlResult
      blob.ts                      [FROZEN]    BlobStore, BlobMeta, BlobObject
      node-sqlite.ts               [FROZEN]    node:sqlite adapter (tests + CLI)
      cloudflare/index.ts          Wave 1D     re-exports d1Driver, r2Store
      cloudflare/d1.ts             Wave 1D
      cloudflare/r2.ts             Wave 1D
    core/
      cache.ts                     Wave 1B     ByteLru
      versions.ts                  Wave 1B     VersionRegistry
      permissions.ts               Wave 1C     parseRolePermissions, canTable, canFolder, anyTablePermission, denied, isAnonymous
      schema/ddl.ts                Wave 1B     type whitelist, ident validation, DDL builders, TableSpec normalize
      schema/service.ts            Wave 1B     createSchemaService, ensureSchema
      query/ast.ts                 Wave 1A
      query/lexer.ts               Wave 1A
      query/parser.ts              Wave 1A
      query/validate.ts            Wave 1A     validateFilter, validateSelectQuery, collectColumns
      query/compile.ts             Wave 1A
      hooks.ts                     Wave 2A     createHookRegistry, runHookEvent (event hook dispatcher)
      rows-service.ts              Wave 2A     createRowsService (single row choke point; renamed from Executor)
      startup.ts                   Wave 2A     createStartupGate (system migration + lifecycle.startup)
    auth/
      password.ts                  Wave 2B     PBKDF2 hash/verify
      session.ts                   Wave 2B     HMAC token + cookie helpers
      system.ts                    Wave 2B     createAuthSystem (system schema, seeding, login, password)
      caller.ts                    Wave 2B     anonymousCaller, adminCaller, roleCaller, resolveCaller
      system-hooks.ts              Wave 2B     createSystemHooks (built-in Hook[] for _cms_users/_cms_roles/auth.login) + HIDDEN_COLUMNS
    files/
      paths.ts                     Wave 1C     normalizeKey, normalizePrefix
      service.ts                   Wave 2C     createFileService
    http/
      router.ts                    Wave 3A     RouteDef, RequestContext, RouteMatch, matchRoute
      assets.ts                    Wave 3A     createAssetHandler + defaultAssets
      response.ts                  Wave 3B     json, jsonError, toErrorResponse, noContent
      query.ts                     Wave 3B     parseRowQuery, parsePk, coerceBody
      routes/items.ts              Wave 4A     /items/:table[/:pk]
      routes/schema.ts             Wave 4A     /schema
      routes/tables.ts             Wave 4B     /tables DDL
      routes/files.ts              Wave 4C     /files
      routes/auth.ts               Wave 4D     /auth/login, /auth/logout, /auth/me, /auth/password
    panel/                         Wave 8 (deferred; Svelte 5 + Vite app + generated manifest)
  test/
    helpers/index.ts               [FROZEN]    makeDb(), makeBlob(), makeTestConfig(), makeCaller()
    helpers/memory-blob.ts         [FROZEN]
    scaffold.test.ts               [FROZEN: lead]
    query.test.ts                  1A
    cache.test.ts / ddl.test.ts / schema.test.ts        1B
    permissions.test.ts / paths.test.ts                 1C
    drivers-cf.test.ts             1D
    execute.test.ts / startup.test.ts                   2A (row service tests; file name retained)
    auth.test.ts / system-hooks.test.ts                 2B
    files.test.ts                  2C
    e2e.test.ts / security.test.ts                      hooks integration + adversarial checks
    router.test.ts / assets.test.ts                     3A
    http-response.test.ts / http-query.test.ts          3B
    routes-items.test.ts / routes-schema.test.ts        4A
    routes-tables.test.ts          4B
    routes-files.test.ts           4C
    routes-auth.test.ts            4D
    e2e.test.ts                    5A
    security.test.ts               6A
```

Package exports (`package.json` `[FROZEN]`):
```jsonc
{
  "name": "@ikan/cms",
  "private": true,
  "type": "module",
  "exports": {
    ".": "./src/index.ts",
    "./cloudflare": "./src/drivers/cloudflare/index.ts",
    "./assets": "./src/assets.ts"
  },
  "scripts": { "test": "node --test test/*.test.ts", "typecheck": "tsc --noEmit" }
}
```

---

## 4. Frozen contracts

### 4.1 Types (`src/types.ts`) `[FROZEN]`

```ts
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
  name: string; columns: string[]; unique: boolean;
  partial?: boolean;       // true only for partial indexes (WHERE clause); present only when partial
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
export type IndexSpec = { name?: string; columns: string[]; unique?: boolean };
export type TableSpec = { name: string; columns: ColumnSpec[]; indexes?: IndexSpec[] };

// ---- Query
export type CompareOp = '==' | '!=' | '<' | '<=' | '>' | '>=';
export type FilterExpr =
  | { kind: 'and'; left: FilterExpr; right: FilterExpr }
  | { kind: 'or'; left: FilterExpr; right: FilterExpr }
  | { kind: 'not'; expr: FilterExpr }
  | { kind: 'cmp'; column: string; op: CompareOp; value: Literal }
  | { kind: 'isNull'; column: string; negated: boolean }
  | { kind: 'contains'; column: string; value: string };
export type SortSpec = { column: string; direction: 'asc' | 'desc' };
export type SelectQuery = {
  filter: FilterExpr | null;
  select: string[] | null;  // null = all columns from schema
  sort: SortSpec[];
  limit: number;
  offset: number;
};
export type SqlFragment = { sql: string; params: unknown[] };

// ---- Drivers
export type SqlResult = { changes: number; lastRowId: number | string | null };
export type SqlStatement = { sql: string; params?: unknown[] };
export type SqlBatchResult = SqlResult & { rows: Row[] };
export type Dialect = { quote(id: string): string; placeholder(index: number): string };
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
export type Caller = {
  username: string | null;            // null for anonymous or system callers
  role: string;                       // '' = public
  system: boolean;                    // trusted in-process caller (connect/admin/as)
  permissions: RolePermissions;       // resolved once from the role
};
export type RoleRow = {
  name: string;
  tablePermissions: Record<string, Action[]>;
  folderPermissions: Record<string, Action[]>;
};
export type UserRow = { username: string; email: string | null; role: string; createdAt: string };
export type FileEntry = {
  name: string;                       // final segment (folder entries have no trailing slash)
  key: string;                        // full key; folder entries end with '/'
  isFolder: boolean;
  size?: number;
  uploaded?: string;
  etag?: string;
  contentType?: string;
};

// ---- Hooks
export type CallCtx = {
  caller: Caller;        // required; services/RBAC always need an explicit actor
  request?: Request;
  skipHooks?: boolean;   // default false; skips all hook dispatch for this nested call
};

export type HookEvent =
  | 'auth.authenticate' | 'auth.login' | 'auth.logout' | 'auth.password'
  | 'rows.select' | 'rows.insert' | 'rows.update' | 'rows.delete'
  | 'files.read' | 'files.list' | 'files.write' | 'files.delete' | 'files.move'
  | 'schema.createTable' | 'schema.dropTable' | 'schema.addColumn'
  | 'schema.dropColumn' | 'schema.createIndex' | 'schema.dropIndex'
  | 'lifecycle.startup';

export type HookDomain = 'auth' | 'rows' | 'files' | 'schema' | 'lifecycle';
export type HookEventPattern = HookEvent | `${HookDomain}.*` | '*';

export type HookEventInputMap = {
  'auth.authenticate': { caller?: Caller | null };
  'auth.login': { identifier: string };
  'auth.logout': Record<string, never>;
  'auth.password': { username: string; newPassword: string };
  'rows.select': { table: string; query: SelectQuery };
  'rows.insert': { table: string; values: Row };
  'rows.update': { table: string; pk: unknown; values: Row };
  'rows.delete': { table: string; pk: unknown };
  'files.read': { key: string; kind: 'head' | 'get'; range?: { offset: number; length: number } };
  'files.list': { prefix: string; cursor?: string; limit?: number; includeHidden?: boolean };
  'files.write': { key: string; meta: { contentType?: string; custom?: Record<string, string> } };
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

// Meta availability per event: auth.authenticate => { request }; auth.login =>
// { request?; caller? }; auth.logout => { caller; request? }; auth.password =>
// { caller?; request? }; rows.*/files.*/schema.* => { caller; request? };
// lifecycle.startup => {}.
export type MatchCtx<E extends HookEvent> = Readonly<
  { event: E; input: Readonly<HookEventInputMap[E]> } & HookEventMetaMap[E]
>;
export type BeforeCtx<E extends HookEvent> = {
  event: E;
  input: HookEventInputMap[E];   // fully mutable, including identity/retarget fields
  rows: RowsService;
  files: FileService;
  schema: SchemaService;
} & HookEventMetaMap[E];
export type AfterCtx<E extends HookEvent> = BeforeCtx<E> & { result: HookEventResultMap[E] };
export type ErrorCtx<E extends HookEvent> = BeforeCtx<E> & {
  error: unknown;
  phase: 'before' | 'operation' | 'after';
  result?: HookEventResultMap[E]; // present when phase === 'after'
};

type HookFor<P extends HookEventPattern> = {
  event: P;
  match?: (ctx: MatchCtx<EventsOfPattern<P>>) => boolean; // sync, evaluated once, no handles
  before?: (ctx: BeforeCtx<EventsOfPattern<P>>) => Promise<void> | void;
  after?: (ctx: AfterCtx<EventsOfPattern<P>>) => Promise<void> | void;
  error?: (ctx: ErrorCtx<EventsOfPattern<P>>) => Promise<void> | void;
};
export type Hook =
  | { [E in HookEvent]: HookFor<E> }[HookEvent]
  | { [D in HookDomain]: HookFor<`${D}.*`> }[HookDomain]
  | HookFor<'*'>;
// Hook contexts expose live service handles; no wrapper/facade or partial-override type.

export type StartupCtx = {
  sql: SqlDriver;
  blob: BlobStore;
  config: CmsConfig;
  ensureSchema: (specs: TableSpec[]) => Promise<void>;
};

// ---- Assets / config
export type AssetManifest = Record<string, { body: string | Uint8Array; contentType: string }>;
export type CacheConfig = { enabled?: boolean; maxBytes?: number; ttlMs?: number };
export type SchemaCacheConfig = { maxBytes?: number; ttlMs?: number };
export type PermissionsCacheConfig = { maxBytes?: number; ttlMs?: number };  // defaults: 256KiB, 60000ms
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
    put(key: string, body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
        meta?: { contentType?: string; custom?: Record<string, string> }): Promise<BlobMeta>;
    delete(key: string): Promise<boolean>;
    list(dir: string, opts?: { cursor?: string; limit?: number }): Promise<{ entries: FileEntry[]; cursor: string | null }>;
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
```

### 4.2 Errors (`src/errors.ts`) `[FROZEN]`

```ts
export type ErrorCode =
  | 'VALIDATION'          // 400
  | 'UNAUTHENTICATED'     // 401
  | 'FORBIDDEN'           // 403
  | 'NOT_FOUND'           // 404
  | 'METHOD_NOT_ALLOWED'  // 405
  | 'CONFLICT'            // 409
  | 'PAYLOAD_TOO_LARGE'   // 413
  | 'INTERNAL';           // 500
export class HttpError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  constructor(status: number, code: ErrorCode, message: string);
}
```
`toErrorResponse` maps `HttpError` to `{ error: { code, message } }` at its status, anything else to
500 `INTERNAL` with message `"Internal error"` (never leak stacks).

### 4.3 Query language `[FROZEN]`

Grammar (whitespace ignored between tokens):
```
filter      := or
or          := and ( '||' and )*
and         := unary ( '&&' unary )*
unary       := '!' unary | '(' filter ')' | comparison
comparison  := ident ( '==' | '!=' ) 'null'
             | ident '~' string
             | ident ( '==' | '!=' | '<' | '<=' | '>' | '>=' ) value
value       := string | number | 'true' | 'false'
ident       := [A-Za-z_][A-Za-z0-9_]*
number      := '-'? [0-9]+ ( '.' [0-9]+ )?
string      := "'" ( [^'] | "''" )* "'"  |  '"' ( [^"] | '""' )* '"'
literal null/true/false keywords are case-insensitive
```
Semantics:
- `x == null` → `isNull{negated:false}`, `x != null` → `isNull{negated:true}`. Any other op with
  `null` on the right, or `null` on the left, is a parse error.
- `true`/`false` compile to bound params `1`/`0`.
- `x ~ 'txt'` → `contains`: SQL `instr(lower(quote(x)), lower(?)) > 0` (param = txt).
- Comparisons are non-associative (`a == b == c` → parse error). Bare literals are not filters.
- `!` binds tightest, `&&` tighter than `||`, `&&`/`||` left-assoc.
- Identifiers resolve case-insensitively against `TableSchema.columns`, compiled SQL uses the
  schema's canonical column name. Unknown column → `HttpError(400, 'VALIDATION', ...)`.
- Numeric literals that overflow to non-finite (`Infinity`/`-Infinity`) are `HttpError(400,'VALIDATION')`
  in the lexer, `normalizeValue`/`normalizePk` reject non-finite numbers (and NaN) with VALIDATION.
  Generated columns (`ColumnSchema.generated === true`) are selectable/sortable/filterable but
  `compileInsert`/`compileUpdate` reject them as unwritable (VALIDATION).
- Complexity limits: max token count 4096, max expression depth 100, max AST nodes 2000, exceeding any
  limit (or build-time recursion in parser) → `HttpError(400,'VALIDATION')`, never a stack overflow.
  `validateFilter`/`collectColumns`/`compileFilter` work on parse output within these bounds, direct
  callers passing deeper ASTs still get VALIDATION via an iterative limit check in `validateFilter`
  (and `collectColumns`/`compileFilter` are iterative or depth-safe within the cap).
- Parse errors → `HttpError(400, 'VALIDATION', 'filter: <detail> at position <n>')`.

`src/core/query/*` exports (exact):
```ts
// ast.ts
export type { FilterExpr, SelectQuery, SortSpec } from '../../types.ts';

// lexer.ts
export type Token =
  | { type: 'ident'; value: string; pos: number }
  | { type: 'string'; value: string; pos: number }
  | { type: 'number'; value: number; pos: number }
  | { type: 'op'; value: '=='|'!='|'<'|'<='|'>'|'>='|'~'|'&&'|'||'|'!'|'('|')'; pos: number }
  | { type: 'null'; pos: number } | { type: 'bool'; value: boolean; pos: number };
export function tokenize(input: string): Token[];               // throws HttpError VALIDATION

// parser.ts
export function parseFilter(input: string): FilterExpr;          // throws HttpError VALIDATION

// validate.ts
export function validateFilter(expr: FilterExpr, schema: TableSchema): FilterExpr;
  // resolves case-insensitive column names to canonical names (returns new tree);
  // rejects unknown columns with VALIDATION.
export function validateSelectQuery(q: SelectQuery, schema: TableSchema): SelectQuery;
  // validates select/sort columns; limit and offset must be non-negative SAFE integers
  // (Number.isSafeInteger; >= 2^53 -> VALIDATION 400); returns canonicalized copy.
export function collectColumns(expr: FilterExpr): string[];      // unique column names referenced (as parsed)

// compile.ts
export function compileSelect(dialect: Dialect, schema: TableSchema, q: SelectQuery): SqlFragment;
export function compileInsert(dialect: Dialect, schema: TableSchema, values: Row): SqlFragment;
  // INSERT INTO "t" ("a","b") VALUES (?,?) RETURNING *   (omit undefined keys; reject unknown keys)
export function compileUpdate(dialect: Dialect, schema: TableSchema, pk: unknown, values: Row): SqlFragment;
  // UPDATE "t" SET "a"=? WHERE "pk"=? RETURNING *   (reject empty values, unknown keys, pk key in values)
export function compileDelete(dialect: Dialect, schema: TableSchema, pk: unknown): SqlFragment;
  // DELETE FROM "t" WHERE "pk"=?
```
Rules for `compile*`:
- Primary key column = the single `pk: true` column. Tables with `primaryKey.length !== 1`:
  `compileUpdate`/`compileDelete` throw `HttpError(400, 'VALIDATION', 'table has no single primary key')`.
- `compileInsert`/`compileUpdate`: reject unknown columns (400), reject `undefined` in update (400),
  skip `undefined` keys in insert, zero-column insert → `INSERT INTO "t" DEFAULT VALUES RETURNING *`.
  Booleans → `1`/`0`, `null` allowed, numbers/strings bound as-is.
- `compileSelect`: `SELECT "c1","c2" FROM "t" [WHERE ...] [ORDER BY ...] [LIMIT ? OFFSET ?]`,
  limit/offset always bound as params (last two). `select === null` → all schema columns in schema order.
  `sort` empty → no ORDER BY.
- `Dialect.placeholder(i)` is 1-based. SQLite returns `'?'` for all i (params appended in call order).
- Identifier quoting always through `dialect.quote()`.

### 4.4 Cache, versions, schema cache `[FROZEN]`

```ts
// src/core/cache.ts
export type ByteLruOptions = { maxBytes: number; maxEntries?: number; ttlMs?: number; now?: () => number };
export class ByteLru<T> {
  constructor(opts: ByteLruOptions);
  get(key: string): T | undefined;
  set(key: string, value: T, opts?: { bytes?: number; ttlMs?: number }): void;
  delete(key: string): boolean;
  clear(): void;
  readonly stats: () => { bytes: number; entries: number; hits: number; misses: number };
}
```
- Default `maxEntries = 10_000`. Entry size = `opts.bytes` if given, else UTF-8 length of
  `JSON.stringify(value)` (fallback `String(value).length * 2`).
- Entry > `maxBytes` is not stored. Evict LRU until under both limits. Expiry checked on `get`.
- `now` injectable, default `Date.now`.

```ts
// src/core/versions.ts
export interface VersionRegistry { get(table: string): number; bump(table: string): void; }
export function createVersionRegistry(): VersionRegistry & { reset(): void };
```
- Initial value 1, `bump` increments. Per-table invalidation only. **Table keys are case-insensitive:**
  `get`/`bump` normalize the table name via `table.toLowerCase()` (SQLite identifiers are case-insensitive)
  so `posts`/`POSTS` share a version and any casing bump invalidates every casing.
- Query cache key: `q|v1|${versions.get(table)}|${sql}|${JSON.stringify(params)}` (all params must be
  finite JSON-safe values).
- Schema cache key: `s|v1|${table.toLowerCase()}|${versions.get(table)}`, SchemaService normalizes the
  lookup key casing (requested names are resolved to the canonical stored name by driver introspection).
- RowsService bumps `versions` after successful insert/update/delete on that table (before
  `after` hooks run). SchemaService bumps after every DDL on that table.
  `SchemaService.invalidate(table)` also deletes the schema cache entry.

### 4.5 DDL & SchemaService `[FROZEN]`

`src/core/schema/ddl.ts`:
```ts
export const SYSTEM_PREFIX = '_cms_';
export function isSystemTable(name: string): boolean;                 // case-insensitive: _cms_* or sqlite_*
export function validateIdent(name: string, opts?: { allowSystem?: boolean }): void;
  // ^[A-Za-z_][A-Za-z0-9_]{0,62}$; rejects reserved SQLite keywords; rejects system prefixes unless allowSystem
export function normalizeColumnType(type: string): ColumnType;        // throws VALIDATION
  // INTEGER|TEXT|REAL|BLOB|NUMERIC (case-insensitive); aliases BOOLEAN->INTEGER, DATETIME|TIMESTAMP|DATE|JSON->TEXT
export function normalizeTableSpec(spec: TableSpec, opts?: { allowSystem?: boolean }): TableSpec;
  // validates names/types/defaults/collate; at most one primaryKey; autoIncrement only on INTEGER pk;
  // non-empty unique columns/index columns; indexes named via defaultIndexName when omitted.
export function buildCreateTable(spec: TableSpec): string;
export function buildAddColumn(table: string, col: ColumnSpec): string;
export function buildCreateIndex(table: string, idx: IndexSpec): string;   // CREATE INDEX IF NOT EXISTS
export function buildDropTable(table: string): string;
export function buildDropColumn(table: string, col: string): string;
export function defaultIndexName(table: string, idx: IndexSpec): string;   // `${table}_${cols.join('_')}_idx`
```
- Column SQL: `"name" TYPE [PRIMARY KEY [AUTOINCREMENT]] [NOT NULL] [UNIQUE] [DEFAULT x] [COLLATE y]`.
- `ALTER TABLE ... ADD COLUMN` uses the same column SQL minus PRIMARY KEY/AUTOINCREMENT.
- `DROP COLUMN` SQLite errors surface as `HttpError(400, 'VALIDATION', message)`.

`src/core/schema/service.ts`:
```ts
export function ensureSchema(sql: SqlDriver, specs: TableSpec[]): Promise<void>;
  // BULK introspection: ONE sql.introspectAll(specs.map(s => s.name)) call (≤ 2 batch queries total,
  // independent of table count). No listTables/per-table loops. Creates missing tables; adds missing
  // columns (throws Error 'cannot auto-migrate <table>.<col>: NOT NULL column needs a constant DEFAULT'
  // when notNull && default === undefined); creates missing indexes (match by unique + column set).
  // Never drops/alters existing columns. Emits IF NOT EXISTS where applicable; DDL executed via exec.
  // Per-statement DDL only on gaps, so a healthy cold start costs ≤ 2 D1 query counts here.

export type SchemaService = {
  getTable(name: string): Promise<TableSchema>;          // cached; throws HttpError(404,'NOT_FOUND');
                                                         // miss -> sql.introspectTable(name) (≤ 2 batches)
  listTables(): Promise<string[]>;                       // user tables only (isSystemTable filtered)
  listAllSchemas(opts?: { includeSystem?: boolean }): Promise<TableSchema[]>;
                                                         // default: user tables only. includeSystem:true adds
                                                         // `_cms_*` system tables (still excludes sqlite_*).
                                                         // Caches names + populates per-table cache from ONE
                                                         // introspectAll(missing) pass (no per-table calls).
  invalidate(table?: string): void;
  ensureSchema(specs: TableSpec[]): Promise<void>;      // system-level, no CallCtx/RBAC/schema.* events
  createTable(spec: TableSpec, ctx: CallCtx): Promise<TableSchema>;    // RBAC write + schema.createTable event
  dropTable(name: string, ctx: CallCtx): Promise<void>;                // RBAC delete + schema.dropTable event
  addColumn(table: string, col: ColumnSpec, ctx: CallCtx): Promise<TableSchema>;
  dropColumn(table: string, col: string, ctx: CallCtx): Promise<TableSchema>;
  createIndex(table: string, index: IndexSpec, ctx: CallCtx): Promise<TableSchema>;
  dropIndex(table: string, name: string, ctx: CallCtx): Promise<TableSchema>;
};
export function createSchemaService(deps: {
  sql: SqlDriver;
  versions: VersionRegistry;
  cache?: SchemaCacheConfig;      // maxBytes default 2MiB, ttlMs default 60000
  hooks?: HookRegistry;           // DDL hook dispatch (schema.*)
}): SchemaService;
```
- **No column hiding here.** `getTable` returns the raw introspected schema (including `_cms_users.password_hash`)
  so RowsService/hooks can compile writes that the system hooks rewrite (e.g. `password` → `password_hash`).
  Protection of hidden columns is enforced at the surfaces: `auth/system-hooks.ts` (select/sort/filter/values
  rejection + select rewrite + `rows.select` `after` strip) and `routes/schema.ts` (strips
  `deps.hiddenColumns` from `/schema` output, and `CmsClient.schema()` does the same).
- **DDL hooks + RBAC live in SchemaService**: every DDL mutation method takes a required `CallCtx`
  and runs initial identifier/system-table validation + RBAC (`createTable`/`addColumn`/`createIndex`
  need `write` on the requested table; `dropTable`/`dropColumn`/`dropIndex` need `delete`) before
  dispatching the matching `schema.*` event. All input is mutable; final structural validation runs
  on final input, RBAC is not re-run for trusted hook retargeting, and `createTable` rollback
  completes before throwing so `error` hooks observe failure after rollback. `ensureSchema` emits no
  `schema.*` events. HTTP `/tables` routes parse bodies and call the service with `CallCtx` (no
  duplicate RBAC in routes).
- The table-name list is cached in a small ByteLru (same TTL as schema cache) so repeated `listAllSchemas()`
  calls cost zero driver queries. The list cache is cleared on createTable/dropTable/ensureSchema-with-changes/
  invalidate(undefined).
- All mutating methods validate, execute via `sql.exec`, bump `versions.bump(table)`, invalidate schema
  cache, return fresh introspected schema.
- `createTable` rejects system-prefixed names (`VALIDATION`), duplicate table (`CONFLICT`).
- `dropColumn` validates the column exists (404) and surfaces SQLite errors as VALIDATION 400.
- `addColumn` validates via `normalizeTableSpec` on a synthetic table or equivalent column validation.
- **Table identity is canonical**: drivers resolve a requested table name case-insensitively to the
  actual `sqlite_master.name` and set `TableSchema.name` to that stored name, system-prefix checks
  (`isSystemTable`, `validateIdent` reject list) and all permission/cache/version/hook comparisons are
  case-insensitive (`_CMS_USERS` behaves identically to `_cms_users`).
- **Spec validation**: `normalizeTableSpec` rejects non-array `indexes` (null/undefined = absent),
  validates every index column exists in `spec.columns` (case-insensitive), rejects duplicate index
  names within the spec (case-insensitive, including generated default names), and `defaultIndexName`
  stays within 63 chars (deterministic truncation + short hash when the readable form is too long).
- **Index names are schema-global**: before emitting CREATE INDEX (createTable / createIndex /
  ensureSchema), check `sqlite_master` for an index with that name on another table (case-insensitive)
  → `HttpError(409,'CONFLICT')`, never silently rely on `IF NOT EXISTS` for a colliding name.
  Equivalent full indexes are matched only against full indexes: partial indexes (`partial: true`)
  never satisfy a full index spec, expression indexes (any unnamed/expression column) are omitted from
  `TableSchema.indexes` and never match.
- **Failure handling**: if DDL fails mid-flight in `createTable`, best-effort `DROP TABLE IF EXISTS`
  the new table, always bump/invalidate that table's caches, and map the driver error to VALIDATION.
  `ensureSchema` (standalone + service) rejects duplicate table names within one call (case-insensitive,
  VALIDATION), maps SQLite execution failures to `HttpError(400,'VALIDATION')` (keeping the documented
  `cannot auto-migrate` message), and `SchemaService.ensureSchema` invalidates/bumps all touched tables
  even on failure.
- **Internal SQLite tables**: `SchemaService.getTable` rejects `sqlite_*` names (404 NOT_FOUND), so only
  `_cms_*` system tables are addressable via `/items` (subject to RBAC), `sqlite_*` stays excluded from
  schema listing and DDL. `listTables()` SQL must exclude only names starting with `sqlite_` (escaped
  underscore / `substr(lower(name),1,7)`), not `sqliteX`.
- **Introspection details**: use `PRAGMA table_xinfo` so GENERATED columns (hidden 2/3) appear with
  `generated: true` (hidden 1 hidden-columns still skipped), `PRAGMA index_list.partial` maps to
  `IndexSchema.partial: true`, expression indexes (any null column name in `index_info`) are skipped.
  AUTOINCREMENT detection strips SQL string literals/comments before testing `\bAUTOINCREMENT\b` (no
  false positives from defaults).

### 4.6 Permissions & file paths `[FROZEN]`

`src/core/permissions.ts`:
```ts
export const ALL_ACTIONS: Action[] = ['read', 'write', 'delete'];
export function parseRolePermissions(input: {
  tablePermissions?: unknown; folderPermissions?: unknown;
}): RolePermissions;
  // tolerant: null/malformed JSON -> empty maps; unknown actions dropped; arrays only;
  // table keys: exact name or '*'; folder keys: prefix strings or '*'.
export function canTable(p: RolePermissions, table: string, action: Action): boolean;
  // exact table match else '*'; NO admin bypass (permissions are the whole truth; '*' includes system tables).
  // Table-name matching is CASE-INSENSITIVE (SQLite identifiers): keys are compared lowercased; a
  // non-'*' key matching the table case-insensitively shadows '*' even if its action list is empty.
export function canFolder(p: RolePermissions, key: string, action: Action): boolean;
  // '*' matches all; else key.startsWith(prefix), LONGEST matching prefix wins; no match => false.
export function anyTablePermission(p: RolePermissions, table: string): boolean;
  // canTable(read) || canTable(write) || canTable(delete)
export function isAnonymous(c: Caller): boolean;          // username === null && !system
export function denied(c: Caller): HttpError;
  // anonymous -> HttpError(401,'UNAUTHENTICATED','Authentication required')
  // else      -> HttpError(403,'FORBIDDEN','Permission denied')
```
- Permission JSON: `{ "posts": ["read","write"], "*": ["read"] }` (tables) and
  `{ "media/public/": ["read"], "media/": ["read","write","delete"], "*": ["read"] }` (folders).
- `*` with all actions is the definition of "admin" (includes `_cms_users`, `_cms_roles`).

`src/files/paths.ts`:
```ts
export function normalizeKey(raw: string): string;
  // raw is already URL-decoded. Strip leading '/'. Reject (VALIDATION): empty after strip,
  // contains '\\' or control chars (\x00-\x1f), any segment '' | '.' | '..', trailing '/', length > 1024.
export function normalizePrefix(raw: string): string;
  // like normalizeKey but '' allowed (root), trailing '/' allowed, '..' still rejected. '' or ends with '/'.
```

### 4.7 Auth system `[FROZEN]`

System tables (created via `ensureSchema` with `allowSystem`):
```sql
_cms_roles(
  name TEXT NOT NULL PRIMARY KEY,              -- '' = public
  table_permissions TEXT,                      -- JSON text or NULL
  folder_permissions TEXT                      -- JSON text or NULL
)
_cms_users(
  username TEXT NOT NULL PRIMARY KEY COLLATE NOCASE,
  email TEXT UNIQUE COLLATE NOCASE,            -- NULL when absent (never '')
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',               -- _cms_roles.name
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
)
```
Seeding in `migrate()` (statements sent via ONE `sql.batch()` → 1 D1 query count):
- `INSERT OR IGNORE INTO _cms_roles (name, table_permissions, folder_permissions) VALUES ('', NULL, NULL)`.
- `INSERT OR IGNORE INTO _cms_roles (name, table_permissions, folder_permissions) VALUES (adminRole,
  '{"*":["read","write","delete"]}', '{"*":["read","write","delete"]}')`.
- If `seedAdminUser` set and `_cms_users` is empty → create that user with `role = adminRole`
  (the emptiness check is one `all()` before the batch, the user INSERT joins the same batch).
- After seeding: `versions.bump('_cms_roles')` and `versions.bump('_cms_users')` (drops any stale
  permissions cache entries).
- Never reset existing role permissions on re-run.

`src/auth/password.ts`:
```ts
export function hashPassword(password: string): Promise<string>;
export function verifyPassword(password: string, stored: string): Promise<boolean>;
```
Format `pbkdf2-sha256$<iterations>$<saltB64Url>$<hashB64Url>`, iterations 100_000, salt 16 bytes,
derived 32 bytes, WebCrypto PBKDF2/SHA-256, constant-time compare, malformed stored hash → false.

`src/auth/session.ts`:
```ts
export const SESSION_COOKIE = 'cms_session';
export type SessionPayload = { v: 1; u: string; r: string; exp: number };   // exp = unix seconds
export function signSession(user: { u: string; r: string }, secret: string, ttlSec: number, now?: number): Promise<string>;
  // token = base64url(JSON(payload)) + '.' + base64url(HMAC-SHA256(payloadPart, secret))
export function verifySession(token: string, secret: string, now?: number): Promise<SessionPayload | null>;
export function serializeCookie(name: string, value: string, opts: { path: string; maxAge: number; secure?: boolean }): string;
  // HttpOnly; SameSite=Lax; Path=...; Max-Age=...; Secure when opts.secure !== false
export function clearCookie(name: string, path: string, opts?: { secure?: boolean }): string;
  // empty value, Max-Age=0; Secure only when opts.secure !== false (routes pass secure iff https)
export function parseCookies(header: string | null): Record<string, string>;
```
- Absolute expiry, no sliding refresh.

`src/auth/system.ts`:
```ts
export type AuthSystem = {
  migrate(): Promise<void>;
  getRole(name: string): Promise<RoleRow | null>;
  permissionsFor(role: string): Promise<RolePermissions>;
    // CACHED in a ByteLru<RolePermissions> (deps.permissionsCache; defaults 256KiB, ttlMs 60000):
    //   key = `p|v1|${versions.get('_cms_roles')}|${role}`
    //   miss -> read `_cms_roles` row (missing => { tables: {}, folders: {} }), parse via parseRolePermissions.
    //   Any /items write to _cms_roles bumps the version => immediate in-isolate invalidation;
    //   out-of-band edits converge within ttlMs.
  accessFor(role: string): Promise<RoleAccess>;
    // CACHED role access: { panel, permissions } keyed by `_cms_roles` version + role.
  verifyLogin(identifier: string, password: string): Promise<UserRow | null>;
  login(identifier: string, password: string, ctx: CallCtx): Promise<{ user: UserRow; role: string }>;
    // Dispatches auth.login around the operation. `input` = { identifier } (password never exposed).
    // Operation runs verifyLogin(finalInput.identifier, password); bad credentials throw
    // HttpError(401,'UNAUTHENTICATED','Invalid credentials') so error hooks observe failed logins.
    // Success result { user, role } is mutable by after hooks; a built-in system `after` hook
    // validates that the final role is a string and exists in _cms_roles (VALIDATION 400).
  changePassword(
    username: string, currentPassword: string, newPassword: string, ctx: CallCtx,
  ): Promise<void>;
    // Dispatches auth.password around the operation. `input` = { username, newPassword } mutable;
    // currentPassword is verified from the closure (never exposed in ctx); validates new password
    // (>= 8 chars), mismatch -> FORBIDDEN 403, updates hash, bumps `_cms_users` version.
};
export function createAuthSystem(deps: {
  sql: SqlDriver; versions: VersionRegistry; adminRole: string;
  seedAdminUser?: { username: string; password: string };
  hooks?: HookRegistry;
  permissionsCache?: PermissionsCacheConfig;   // defaults: maxBytes 256*1024, ttlMs 60_000
}): AuthSystem;
```
- Login accepts identifier matched against `username` OR `email` (case-insensitive by collation).
- `password_hash` never leaves `AuthSystem`. `UserRow` has no hash field.
- `auth.login` meta carries the pre-login requester (`{ request?; caller? }`); `auth.logout` is
  dispatched by the logout route around cookie clearing with meta `{ caller; request? }`.

`src/auth/caller.ts`:
```ts
export const PUBLIC_ROLE = '';
export function anonymousCaller(permissions?: RolePermissions): Caller;
  // { username: null, role: '', system: false, permissions: permissions ?? empty }
export function adminCaller(adminRole: string, permissions: RolePermissions): Caller;
  // { username: null, role: adminRole, system: true, permissions }
export function roleCaller(role: string, permissions: RolePermissions): Caller;
  // { username: null, role, system: true, permissions }
export function resolveCaller(req: Request, deps: {
  auth: AuthSystem; hooks?: HookRegistry; secret: string;
}): Promise<Caller>;
  // Dispatches auth.authenticate with meta { request } and input {}.
  // Operation: if finalInput.caller !== undefined return it (Caller = short-circuit success,
  //   null = short-circuit anonymous); else parse cms_session cookie / verifySession / accessFor,
  //   invalid or missing => null.
  // After hooks may replace the result (Caller | null); final null => anonymousCaller(accessFor('')).
```
- Role lookup happens at login and per request via `accessFor(role)`. The cookie snapshots `u` and `r`.
  Role changes / user deletion apply at next login or session expiry (default 4h, `CMS_SESSION_TTL`).
- Explicit `opts.caller` / programmatic helpers bypass `auth.authenticate`.

`src/auth/system-hooks.ts` contains built-in `Hook[]` values that make `_cms_users` /
`_cms_roles` behave sanely under `/items` and validate login roles:
```ts
export const HIDDEN_COLUMNS: Record<string, string[]> = { _cms_users: ['password_hash'] };
export function createSystemHooks(deps: { sql: SqlDriver; adminRole: string }): Hook[];
```
System hooks are registered before user hooks, so `rows.*` `before` phases run system -> user
and `after` phases run user -> system. **Table matching is case-insensitive**
(`ctx.input.table.toLowerCase()`), so `_CMS_USERS`/`_cms_Users` receive the same rules:
- `_cms_users`:
  - `rows.select` `before`: reject any reference to `password_hash` in `query.select`,
    `query.sort`, or filter columns (`collectColumns`) → VALIDATION 400. If `query.select === null`,
    rewrite it to the public columns `['username', 'email', 'role', 'created_at']` so
    `password_hash` is never even fetched (keeps it out of the row cache).
  - `rows.insert`/`rows.update` `before`: reject `password_hash` in `values` (VALIDATION). If
    `values.password` is present, validate string length >= 8 (VALIDATION), hash into
    `values.password_hash`, delete `values.password`. If `role` is present it must exist in
    `_cms_roles` (VALIDATION). `email === ''` → null. Default role on insert is `''` (public role).
    (Username/email format and uniqueness are enforced by SQLite constraints; UNIQUE violations
    surface as CONFLICT 409 from RowsService driver-error mapping, see invariant §5.9.)
  - `rows.select` `after`: strip `password_hash` from every row.
  - `rows.insert`/`rows.update` `after`: strip `password_hash` from the returned result row.
  - **User-creation policy** is no longer coupled into the built-in hooks: use a user
    `rows.insert` hook with `match: ctx => ctx.input.table.toLowerCase() === '_cms_users'` and a
    `before` phase (system `before` hooks run first, so user hooks mutate after built-in
    validation — trusted hook behavior).
- `_cms_roles`:
  - `rows.insert`/`rows.update` `before`: if `table_permissions`/`folder_permissions` is an object,
    validate via `parseRolePermissions` and canonicalize with `JSON.stringify`; if a string, parse
    JSON, validate shapes (unknown actions dropped), canonicalize. Invalid JSON → VALIDATION.
    `panel_access` validation/canonicalization and the public-role panel restriction also apply.
  - `rows.delete` `before`: reject deleting `''` or `adminRole` (CONFLICT), reject deleting a role
    referenced by any `_cms_users` row (CONFLICT).
  - `update` on `adminRole` (or any role): **no admin wildcard/lockout guard**, so permissions may
    be freely edited or stripped (subject only to permission-JSON validation/canonicalization).
- `auth.login` `after`: validate that the final `ctx.result.role` is a string and exists in
  `_cms_roles` (VALIDATION 400).
- `_cms_users`/`_cms_roles` item access is otherwise ordinary RBAC (`*` or explicit table key).
- **Default admin recovery (by design)**: there is no engine lockout guard. A host that wants a
  guaranteed admin creates/repairs it in a `lifecycle.startup` `before` hook using
  `ctx.input.sql` and the exported `hashPassword` helper (e.g. `INSERT OR IGNORE`/upsert a user
  with `role = adminRole`), and/or sets `seedAdminUser` (seeds when `_cms_users` is empty).
  `migrate()` seeds the `''` and `adminRole` role rows with `INSERT OR IGNORE`.
- Driver uniqueness/constraint errors in RowsService: catch SQLite/D1 errors whose message matches
  `UNIQUE constraint failed` → `HttpError(409,'CONFLICT',...)`, `NOT NULL constraint failed` →
  VALIDATION 400.

`src/core/hooks.ts` — event hook registry/dispatcher (see `HOOKS_PLAN.md` §3–§4):
```ts
export type HookServices = { rows: RowsService; files: FileService; schema: SchemaService };
export type PreparedHookEvent<E extends HookEvent> = {
  hasAfter: boolean;
  runBefore(input: HookEventInput<E>): Promise<void>;
  runAfter(input: HookEventInput<E>, result: HookEventResult<E>): Promise<HookEventResult<E>>;
  runError(
    input: HookEventInput<E>,
    error: unknown,
    phase: 'before' | 'operation' | 'after',
    result?: HookEventResult<E>,
  ): Promise<void>;
};
export type HookRegistry = {
  dispatch<E extends HookEvent>(
    event: E,
    base: HookEventBase<E>,
    input: HookEventInput<E>,
    operation: (input: HookEventInput<E>) => Promise<HookEventResult<E>>,
  ): Promise<HookEventResult<E>>;
  prepare<E extends HookEvent>(
    event: E,
    base: HookEventBase<E>,
    input: HookEventInput<E>,
  ): PreparedHookEvent<E>;
};
export function createHookRegistry(deps?: {
  system?: Hook[];
  user?: Hook[];
  getServices?: () => HookServices;   // lazy provider; services reference the registry
}): HookRegistry;
export async function runHookEvent<E extends HookEvent>(
  hooks: HookRegistry | undefined,
  skipHooks: boolean | undefined,
  event: E,
  base: HookEventBase<E>,
  input: HookEventInput<E>,
  operation: (input: HookEventInput<E>) => Promise<HookEventResult<E>>,
  opts?: { cloneResult?: boolean },
): Promise<HookEventResult<E>>;
```
- Registry creation validates every hook: event must be an exact `HookEvent`, a known-domain
  wildcard (`<domain>.*`), or `*`; `match`/`before`/`after`/`error` must be functions when present.
  Invalid wiring throws a plain `Error`.
- Dispatch: match hooks in registration order (system first, then user); evaluate `match` once
  synchronously against a read-only snapshot (`event`, meta, read-only input, no service handles);
  a thrown `match` propagates before any phase. `before` runs forward with mutable `ctx.input`
  (throw denies: no operation/after, error hooks run). Operation runs with final input. `after`
  runs reverse with mutable `ctx.result` and void return; a throw skips remaining `after`, triggers
  error hooks, and propagates without undoing committed work. `error` runs reverse as an observer;
  each handler is awaited in try/catch and its failures are swallowed; the original error
  propagates unchanged. All phases are sequential.
- Contexts include `ctx.caller`/`ctx.request` per event meta, `ctx.input`, `ctx.result` (after),
  and service handles `ctx.rows`/`ctx.files`/`ctx.schema` (from the lazy `getServices` provider).
  No wrapper/facade type and no partial-override bag.
- `skipHooks: true` in `CallCtx` bypasses `runHookEvent` dispatch for that nested service call
  (system and user hooks) while RBAC/validation/cache/version updates still run.
- `cloneResult: true` (used by `rows.select`) deep-clones the operation result before `after`
  only when `prepared.hasAfter` is true.

### 4.8 RowsService, hooks runner, startup `[FROZEN]`

`src/core/rows-service.ts` (renamed from `Executor` / `src/core/execute.ts`; factory
`createRowsService`, formerly `createExecutor`):
```ts
export type RowsService = {
  select(table: string, query: SelectQuery, ctx: CallCtx): Promise<Row[]>;
  selectWithAggregates(
    table: string,
    query: SelectQuery,
    aggregates: AggregateSpec[],
    ctx: CallCtx,
  ): Promise<{ rows: Row[]; aggregates: Record<string, number> }>;
  insert(table: string, values: Row, ctx: CallCtx): Promise<Row>;
  update(table: string, pk: unknown, values: Row, ctx: CallCtx): Promise<Row | null>;
  delete(table: string, pk: unknown, ctx: CallCtx): Promise<boolean>;
};
export function createRowsService(deps: {
  sql: SqlDriver; schema: SchemaService; versions: VersionRegistry;
  cache: ByteLru<Row[]> | null; hooks?: HookRegistry;
}): RowsService;
```
Pipeline per operation (fixed):
1. `schema.getTable(table)` (404 if missing). System tables ARE allowed here (RBAC + system hooks guard them).
2. Permission check: `canTable(ctx.caller.permissions, table, action)` else throw `denied(ctx.caller)`.
3. Dispatch the matching `rows.select` / `rows.insert` / `rows.update` / `rows.delete` event with
   meta `{ caller: ctx.caller, request? }` and mutable input (`{ table, query }`, `{ table, values }`,
   `{ table, pk, values }`, `{ table, pk }`). `match` sees a read-only snapshot; `before` hooks run
   system -> user and mutate input (including `table`, `pk`, `values`, `query`).
4. Validate with **final** input: if `before` retargeted the table, re-resolve the schema for the
   final table; validate/compile using final input. Retargeting is trusted (RBAC is not re-run).
5. Execute the operation. Driver constraint errors are mapped inside the operation
   (UNIQUE → 409, NOT NULL → 400) before `error` hooks run.
   - Select (including aggregates): one `rows.select` event; before changes affect both rows and
     aggregates. Cache key uses the final canonical table/version. Cache stores rows **before**
     `after` hooks; when any matched hook has `after`, `cloneResult` deep-clones rows before
     `after` (otherwise no clone). After changes affect rows only, not `meta.aggregates.count`.
   - Insert/update/delete: execute via `sql.all` (RETURNING) / `sql.run`. On success bump
     `versions.bump(finalTable)` **before** `after` hooks run. Insert → returned row; update → row
     or null; delete → `changes > 0` (`boolean`).
6. `after` hooks run in reverse (user -> system) on the resolved result (including `null`/`false`);
   they mutate `ctx.result` and return `void`. A throw skips remaining `after`, triggers error
   hooks, and fails the response without undoing committed work.
7. `error` hooks run in reverse as observers when `before`/operation/`after` throws; their own
   failures are swallowed and the original error propagates unchanged.

`rows.update => null` and `rows.delete => false` are resolved results, not errors: `after` runs
with that value and `error` does not run; route-level 404 handling is outside hooks.

`src/core/startup.ts`:
```ts
export type StartupGate = {
  ensureStarted(env: unknown): Promise<void>;
  migrate(env: unknown): Promise<void>;
};
export function createStartupGate(deps: {
  getConfig: (env: unknown) => CmsConfig;
  systemMigrate: (config: CmsConfig) => Promise<void>;
  schema: SchemaService;          // StartupCtx.ensureSchema delegates to schema.ensureSchema(specs)
  hooks?: HookRegistry;
}): StartupGate;
```
- `ensureStarted(env)`: memoized promise per gate instance (one per `createCms`). Resolves config →
  `systemMigrate(config)` → dispatches `lifecycle.startup` via `runHookEvent` with
  `input = { sql, blob, config, ensureSchema: (specs) => deps.schema.ensureSchema(specs) }`
  (operation is a no-op). `before` hooks are the startup work, sequential in declaration order with
  one shared mutable input object; `after` hooks run reverse after all `before` complete; a
  `before`/`after` throw triggers `error` hooks and rejects/resets the memoized promise.
  (`StartupCtx.ensureSchema` uses the service method, which rejects `_cms_*` specs, keeps the
  schema/list caches coherent, and emits no `schema.*` events; `AuthSystem.migrate` uses the
  standalone `ensureSchema()` which allows system tables.)
- On rejection: reset memoized promise to null and rethrow.
- `migrate(env)`: resolves config and runs `systemMigrate` only (no `lifecycle.startup`, no
  memoization).
- Concurrent `ensureStarted` calls share the same promise.

### 4.9 File service `[FROZEN]`

`src/files/service.ts`:
```ts
export type FileService = {
  head(key: string, ctx: CallCtx): Promise<BlobMeta | null>;
  get(key: string, ctx: CallCtx, opts?: { range?: { offset: number; length: number } }): Promise<BlobObject | null>;
  put(key: string, body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
      meta: { contentType?: string; custom?: Record<string, string> }, ctx: CallCtx,
      preconditions?: FilePutPreconditions): Promise<BlobMeta>;
  delete(key: string, ctx: CallCtx): Promise<boolean>;
  list(dir: string, opts: { cursor?: string; limit?: number; includeHidden?: boolean }, ctx: CallCtx):
    Promise<{ entries: FileEntry[]; cursor: string | null }>;
  move(from: string, to: string, opts: { overwrite?: boolean }, ctx: CallCtx): Promise<BlobMeta>;
  movePrefix(fromPrefix: string, toPrefix: string,
             opts: { overwrite?: boolean; limit?: number; cursor?: string }, ctx: CallCtx):
    Promise<FileMoveBatchResult>;
  deleteKeys(keys: string[], ctx: CallCtx): Promise<FileDeleteBatchResult>;
  deletePrefix(prefix: string, opts: { limit?: number; cursor?: string }, ctx: CallCtx):
    Promise<FileDeleteBatchResult>;
};
export function createFileService(deps: { blob: BlobStore; hooks?: HookRegistry }): FileService;
```
Rules:
- Object ops normalize key with `normalizeKey` (VALIDATION on bad path). Path validation happens
  before permission checks (bad keys are 400 even for anonymous callers).
- `list`: `dir` normalized with `normalizePrefix` (`''` or ends with `/`). Requires `canFolder(perm, dir, 'read')`
  else `denied(caller)`. For `dir === ''` (root): allow when the role has ANY folder permission that includes
  `'read'` (including `'*'`), then filter entries by `canFolder(perm, entry.key, 'read')` per entry.
  Otherwise `denied(caller)`.
  - Clamp limit: opts.limit ?? 200. If provided it must be a finite number (non-finite → HttpError 400
    VALIDATION), truncate fractional values with Math.trunc, then clamp 1..1000. Calls
    `blob.list({ prefix: dir, cursor, delimiter: '/', limit })`.
  - Entries = folder entries from `prefixes` (`{ name: lastSegment(prefix before trailing '/'), key: prefix, isFolder: true }`)
    followed by file entries from `items` (`{ name: basename(key), key, isFolder: false, size, uploaded, etag, contentType }`),
    filtered by `canFolder(perm, entry.key, 'read')` (for folders check the folder prefix) and by
    dotfile hiding unless `includeHidden` is true. Then sorted lexicographically by `name` within
    folders and within files.
  - Returns `cursor` from blob store (null when done).
- Actions: head/get/list → `read`, put → `write`, delete → `delete`.
- **Hook dispatch**: event-specific `files.read` (`kind: 'head' | 'get'`), `files.list`,
  `files.write`, `files.delete`, `files.move` run after initial path normalization/validation and
  folder RBAC on the requested path, before the blob operation. `before` hooks mutate input (path
  fields, meta, prefix, overwrite, etc.); final paths are structurally re-normalized/validated
  before the blob operation; folder RBAC is **not** re-run for trusted hook retargeting. The
  request body stream is not exposed to `files.write` hooks. Conditional PUT preconditions run
  inside the operation after `before` hooks (so 412 failures are visible to `error` hooks).
- **Batch hooks** (`deleteKeys`, `deletePrefix`, `movePrefix`): one event occurrence per
  key/plan. Normalize + initial per-key RBAC preflight, then prepare every occurrence and run
  **all** `before` phases before any mutation; normalize/validate final mutated paths and perform
  conflict preflight on final destinations; then execute sequentially with per-item
  operation/`after`/`error`. A preflight `before` throw aborts the whole batch with no writes
  (failing item's `error` hooks run); a per-item `after` throw is recorded as that item's failed
  entry. Resolved `files.delete => false` and `files.read => null` run `after`, not `error`.
  Route-level 404/416 after the service resolves are outside hook error phases.
- `get` passes range through to `blob.get`, and `put` returns driver meta or falls back to `head(key)`.
- No filtering/sorting DSL for files.

### 4.10 HTTP `[FROZEN]`

Base: `const api = basePath === '/' ? '/api' : basePath + '/api'`. `basePath` normalized: starts with `/`,
no trailing `/` unless exactly `/`.

Envelopes:
- Success JSON: `{ "data": ... }`, optional top-level `"meta": ...`. `content-type: application/json; charset=utf-8`.
- Error: `{ "error": { "code": "<ErrorCode>", "message": "<text>" } }`.
- 204: empty body.

`src/http/router.ts`:
```ts
export type RequestContext = {
  request: Request;
  url: URL;
  params: Record<string, string>;   // decoded
  query: URLSearchParams;
  caller: Caller;
};
export type RouteDef = {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE' | 'HEAD';
  segments: string[];               // e.g. ['items', ':table', ':pk']; '*' = catch-all (must be last)
  handler: (ctx: RequestContext) => Promise<Response> | Response;
};
export type RouteMatch =
  | { kind: 'matched'; route: RouteDef; params: Record<string, string> }
  | { kind: 'method_not_allowed'; allowed: string[] }
  | { kind: 'no_match' };
export function matchRoute(routes: RouteDef[], method: string, path: string): RouteMatch;
  // path = portion after `${basePath}/api` without leading slash ('' at API root).
  // ':name' matches exactly one non-empty segment; '*' captures remaining segments (possibly empty)
  // joined by '/' under key 'key'. decodeURIComponent on segments (errors -> no_match).
  // Path matching priority: non-'*' routes first (registration order), then '*' routes. Method matching
  // considers BOTH passes: if any path-matching route (either pass) has the requested method, return the
  // highest-priority matching route (non-'*' pass before '*'). Only if NO path-matching route has the
  // method -> method_not_allowed with the sorted unique methods of ALL path-matching routes (both passes).
```
- 405 when the same path matched routes but none with the requested method (returns allowed method list).
- Router constructs no Responses and catches no handler errors (create.ts wraps).

`src/http/response.ts`:
```ts
export function json(data: unknown, status?: number, meta?: Record<string, unknown>): Response;
export function jsonError(status: number, code: ErrorCode, message: string): Response;
export function toErrorResponse(err: unknown): Response;
export function noContent(headers?: HeadersInit): Response;
```
- `json` sets `cache-control: no-store`. `toErrorResponse` maps HttpError, else 500 `INTERNAL` `"Internal error"`.

`src/http/query.ts`:
```ts
export function parseRowQuery(query: URLSearchParams, schema: TableSchema, cfg: { defaultLimit: number; maxLimit: number }): SelectQuery;
  // filter -> parseFilter + validateFilter; select -> comma-split trimmed columns (empty -> null);
  // sort -> comma-split, '-' prefix = desc; limit -> int >=0 default cfg.defaultLimit, clamp to cfg.maxLimit;
  // offset -> int >=0 default 0; NaN/negative/float -> VALIDATION. Unknown query params ignored.
export function parsePk(raw: string, schema: TableSchema): unknown;
  // requires single pk column; INTEGER/REAL pk: /^-?\d+(\.\d+)?$/ -> Number else VALIDATION;
  // TEXT pk: raw === '~' -> '' (addresses empty-string pk, e.g. public role) else raw.
export function coerceBody(value: unknown): Row;
  // plain JSON object (not array/null/primitive); else VALIDATION.
```

`src/http/assets.ts`:
```ts
export const defaultAssets: AssetManifest;   // { 'index.html': { body: <minimal html>, contentType: 'text/html; charset=utf-8' } }
export function createAssetHandler(manifest: AssetManifest | undefined, basePath: string):
  (method: string, path: string) => Response | null;
  // path = pathname with basePath stripped ('' at base root, '/assets/x.js', '/foo').
  // GET/HEAD only; '' or '/index.html' -> index.html.
  // exact key match (strip leading '/'); misses: last segment contains '.' -> 404; else GET/HEAD ->
  // index.html (SPA fallback); no manifest/index.html -> null.
  // Content-Type from manifest; Cache-Control immutable (1y) for assets/* with hash-like segment
  // (>= 8 chars of [A-Za-z0-9_-]), else 'public, max-age=0, must-revalidate'.
```

Route table (all under `${api}`):

| Method | Path | Permission | Success | Errors |
|---|---|---|---|---|
| POST | `/auth/login` | public | 200 `{data:{username,role}}` + Set-Cookie | VALIDATION 400, UNAUTHENTICATED 401 |
| POST | `/auth/logout` | public | 204 + clear cookie | none |
| GET | `/auth/me` | authenticated user | 200 `{data:{username,role}}` | UNAUTHENTICATED 401 |
| POST | `/auth/password` | authenticated user | 204 | VALIDATION 400, UNAUTHENTICATED 401, FORBIDDEN 403 |
| GET | `/schema` | any | 200 `{data: TableSchema[]}` | none |
| GET | `/items/:table` | `read` on table | 200 `{data: Row[], meta:{limit,offset}}` | VALIDATION 400, 401/403, NOT_FOUND 404 |
| POST | `/items/:table` | `write` on table | 201 `{data: Row}` | VALIDATION 400, CONFLICT 409, 401/403, 404 |
| GET | `/items/:table/:pk` | `read` on table | 200 `{data: Row}` | 404, 401/403 |
| PATCH | `/items/:table/:pk` | `write` on table | 200 `{data: Row}` | VALIDATION 400, CONFLICT 409, 404, 401/403 |
| DELETE | `/items/:table/:pk` | `delete` on table | 204 | 404, CONFLICT 409, 401/403 |
| POST | `/tables` | `write` on requested table name | 201 `{data: TableSchema}` | VALIDATION 400, CONFLICT 409, 401/403 |
| DELETE | `/tables/:table` | `delete` on table | 204 | VALIDATION 400 (system), 404, 401/403 |
| POST | `/tables/:table/columns` | `write` on table | 200 `{data: TableSchema}` | VALIDATION 400, 404, 401/403 |
| DELETE | `/tables/:table/columns/:column` | `delete` on table | 200 `{data: TableSchema}` | VALIDATION 400, 404, 401/403 |
| POST | `/tables/:table/indexes` | `write` on table | 200 `{data: TableSchema}` | VALIDATION 400, CONFLICT 409, 404, 401/403 |
| GET | `/files` (root dir) | folder `read` (any folder perm / `*`) | 200 `{data: FileEntry[], meta:{cursor}}` | 401/403 |
| GET | `/files/<dir>/` (trailing slash) | folder `read` on prefix | 200 `{data: FileEntry[], meta:{cursor}}` | VALIDATION 400, 401/403 |
| GET | `/files/<key>` | folder `read` on key | 200 stream / 206 / 304 | 404, VALIDATION 400, 401/403, 416 |
| HEAD | `/files/<key>` | folder `read` on key | 200 headers | 404, 401/403 |
| PUT | `/files/<key>` | folder `write` on key | 200 `{data: BlobMeta}` | VALIDATION 400, 401/403 |
| DELETE | `/files/<key>` | folder `delete` on key | 204 | 404, 401/403 |

Route details:
- Role/user rows are managed only via `/items/_cms_roles` / `/items/_cms_users` (no alias routes).
- DDL endpoints reject system-prefixed table names with VALIDATION 400 regardless of permissions.
- DDL RBAC and hook dispatch live in `SchemaService`: `/tables` routes parse bodies/params and call
  `schema.createTable/dropTable/addColumn/dropColumn/createIndex/dropIndex` with an explicit
  `CallCtx` (`{ caller, request }`). `dropIndex` maps to `DELETE /tables/:table/indexes/:name`
  (`delete` on table).
- `/items` list: `parseRowQuery` then `rows.select`. `:pk` via `parsePk`. `PATCH` body keys:
  reject pk column in body (VALIDATION). `POST`/`PATCH` body via `coerceBody`.
  **Permission check before schema/validation**: every `/items` handler first checks
  `canTable(ctx.caller.permissions, table, <action>)` (read for GET, write for POST/PATCH, delete for
  DELETE) and throws `denied(ctx.caller)` on failure, so anonymous callers get 401 before any
  table-existence/validation/body work, authenticated-lacking callers get 403. RowsService repeats the
  check as defense in depth.
- **HEAD error responses are bodyless**: when `fetch` returns an error response for a HEAD request
  (404/405/500 from error helper/envelope), the response has the same status/headers and a null body.
- **If-None-Match `*`** matches any existing object even when the blob has no `etag` (optional field):
  304 before comparing etag. Weak tags remain non-matching (documented).
- **Logout** clears the cookie with the same `Secure` decision as login (`secure` iff request URL is
  `https:`): `clearCookie(SESSION_COOKIE, cookiePath, { secure })`.
- `/schema`: tables where `caller.permissions` has `*`/exact match with any action (`anyTablePermission`),
  OR caller has table key `'*'` (covers all). The route calls `schema.listAllSchemas({ includeSystem: true })`
  and filters with `anyTablePermission` (so `*` roles see `_cms_*`, others only when explicitly granted),
  and strips
  `deps.hiddenColumns` (`HIDDEN_COLUMNS` passed from create.ts) from each returned `TableSchema.columns`
  / `primaryKey` before serializing.
- `/files` binary: `GET` emits `Content-Type` (meta.contentType ?? 'application/octet-stream'),
  `Content-Length`, `ETag` (quoted if present), `Accept-Ranges: bytes` (binary file responses do
  **not** set `Cache-Control`, so browsers/media elements cache and revalidate with the ETag; JSON
  API responses still use `Cache-Control: no-store`), `If-None-Match` → 304 (empty), single
  `Range: bytes=a-b` / `bytes=a-` → 206 + `Content-Range`, unsatisfiable → 416 JSON error envelope
  (`VALIDATION`). Directory vs object: trailing '/' or path empty = dir.
- Directory listing params: `limit` (default 200, clamp 1..1000), `cursor` (opaque). Unknown params ignored.
- `/files` path routing: route `['files', '*']` catch-all handles both, handler checks trailing slash / empty.
- `/auth/login` body `{ identifier, password }`, sets cookie `cms_session` with
  `Path=basePath || '/', HttpOnly, SameSite=Lax, Max-Age=sessionTtlSec`, `Secure` iff `ctx.url.protocol === 'https:'`.
- `/auth/password` body `{ currentPassword, newPassword }`. Requires `caller.username !== null`
  (authenticated via cookie), calls `auth.changePassword`.
- `/auth/me` requires `caller.username !== null` else 401.

Routes module factory signatures (each returns `RouteDef[]`):
```ts
// routes/items.ts   createItemRoutes(deps: { rows: RowsService; schema: SchemaService; cfg: CmsConfig }): RouteDef[]
// routes/schema.ts  createSchemaRoutes(deps: { schema: SchemaService; hiddenColumns?: Record<string, string[]> }): RouteDef[]
// routes/tables.ts  createTableRoutes(deps: { schema: SchemaService }): RouteDef[]
// routes/files.ts   createFileRoutes(deps: { files: FileService }): RouteDef[]
// routes/auth.ts    createAuthRoutes(deps: { auth: AuthSystem; secret: string; sessionTtlSec: number; basePath: string; hooks?: HookRegistry }): RouteDef[]
```

### 4.11 Public wiring (`src/create.ts`, `src/index.ts`)

```ts
export function createCms<E = unknown>(config: CmsConfig | ((env: E) => CmsConfig)): Cms<E>;
```
Per constructor (one instance per isolate, module-scoped):
- The config resolver `(env) => CmsConfig` is evaluated lazily ONCE per `createCms` instance on the first
  `fetch`/`connect`/`admin`/`as`/`asUser`/`ensureStarted`/`migrate` call, and the built wiring (services,
  caches, startup gate) is reused for all later calls (Workers bindings are stable within an isolate).
- Normalize config: `basePath` default `/admin` (must start with '/', trailing '/' stripped unless '/'),
  `adminRole` default `'admin'`, `sessionTtlSec` default 14400, `defaultLimit` 50, `maxLimit` 200,
  cache defaults, `hooks: config.hooks ?? []`, `assets: config.assets ?? defaultAssets` (placeholder
  `index.html` out of the box). `config.hooks` must be an array (else plain `Error`); hook objects are
  validated by `createHookRegistry` at wiring. **`secret` is required**: missing/non-string/empty throws
  a plain config `Error` at wiring/startup (fail fast, not a 500 on first login).
- `fetch` resolves the caller inside the error-envelope try/catch: an `auth.authenticate` hook or role
  lookup throwing `HttpError` (401/403/…) produces a normal JSON error `Response`, never a rejected
  promise. Only wiring/config errors and startup-gate failures reject `fetch`.
- `CmsClient.query(table, q)` rejects a non-plain-object `q` (null/undefined/array) with HttpError(400,
  'VALIDATION') instead of a TypeError.
- Build: `versions`, `cache` (`ByteLru` or null), `systemHooks = createSystemHooks({ sql, adminRole })`,
  one `hookRegistry = createHookRegistry({ system: systemHooks, user: config.hooks ?? [], getServices })`
  with a lazy `getServices: () => ({ rows, files, schema })` provider to break wiring cycles;
  `schema` (`createSchemaService({ sql, versions, cache, hooks: hookRegistry })`), `files`
  (`createFileService({ blob, hooks: hookRegistry })`), `rows` (`createRowsService({ sql, schema,
  versions, cache, hooks: hookRegistry })`), `auth` (`createAuthSystem({ sql, versions, adminRole,
  seedAdminUser, hooks: hookRegistry, permissionsCache })`), `startup` (`createStartupGate({ getConfig,
  systemMigrate: () => auth.migrate(), schema, hooks: hookRegistry })`), all route factories
  (`createItemRoutes({ rows, schema, cfg })`, `createTableRoutes({ schema })`, `createFileRoutes({ files
  })`, `createAuthRoutes({ auth, secret, sessionTtlSec, basePath, hooks: hookRegistry })`,
  `createSchemaRoutes` receives `hiddenColumns: HIDDEN_COLUMNS`), router. No hook composition helpers
  and no separate startup config field.
- `ensureStarted(env)` → startup gate.
- `fetch(req, env, opts)`:
  1. Parse URL. If pathname is not `basePath` nor starts with `basePath + '/'` (special-case `basePath === '/'`:
     everything matches) → return `null`.
  2. `await ensureStarted(env)`.
  3. If pathname is within `${api}` zone:
     - caller = `opts?.caller` (use as-is: system or explicit) else `await resolveCaller(req, { auth, hooks: hookRegistry, secret })`.
     - `matchRoute(routes, method, apiSubPath)`. No_match → 404 JSON, method_not_allowed → 405 JSON + `Allow`.
     - run handler with `RequestContext`, catch → `toErrorResponse`.
  4. Else asset zone: `assetsHandler(method, path)`, non-null return, null → 404 JSON (`NOT_FOUND`).
- `connect(env, caller?)`: ensureStarted → caller default `anonymousCaller(await auth.permissionsFor(''))`.
  Returns `CmsClient` using RowsService/fileService/`schema` with explicit `CallCtx` (`{ caller,
  request? }`). `list(table, opts)` parses `opts.filter` with `parseFilter` + `validateFilter` and
  applies defaults/clamps like HTTP.
  `schema()` returns schemas visible to caller using the same rule as `/schema`:
  `schema.listAllSchemas({ includeSystem: true })` filtered by `anyTablePermission`, with `HIDDEN_COLUMNS`
  stripped from columns/primaryKey.
- `admin(env)`: `adminCaller(adminRole, await auth.permissionsFor(adminRole))`.
- `as(env, role)`: `roleCaller(role, await auth.permissionsFor(role))`.
- `asUser(env, username)`: look up user row (404 if missing), permissionsFor(role), Caller
  `{ username, role, system: false, permissions }`.
- `migrate(env)` → startup gate `migrate` (system migration only; no `lifecycle.startup`).
- `index.ts` exports: `createCms`, all of `types.ts`, `HttpError`, `ErrorCode`, `defaultAssets`,
  `hashPassword` (for `lifecycle.startup` hooks / maintenance scripts that create default admin users).

### 4.12 Cloudflare adapters + env

`src/drivers/cloudflare/d1.ts` defines structural local types (no `@cloudflare/workers-types` import):
```ts
type D1Prepared = { bind(...values: unknown[]): D1Prepared; all<T = Row>(): Promise<{ results: T[] }>;
                    run(): Promise<{ meta: { changes?: number; last_row_id?: number } }> };
type D1ResultLike = { results?: Row[]; success?: boolean; meta?: { changes?: number; last_row_id?: number } };
type D1DatabaseLike = {
  prepare(sql: string): D1Prepared;
  exec(sql: string): Promise<unknown>;
  batch(statements: D1Prepared[]): Promise<D1ResultLike[]>;
};
export function d1Driver(db: D1DatabaseLike): SqlDriver;
```
- `run`: bind + `.run()` → `{ changes: meta.changes ?? 0, lastRowId: meta.last_row_id ?? null }`.
- `all`: `(await stmt.bind(...params).all()).results`.
- `exec`: `db.exec(sql)`.
- `batch`: prepare+bind each statement, call `db.batch(prepared)` **once**, map each result to
  `{ rows: r.results ?? [], changes: r.meta?.changes ?? 0, lastRowId: r.meta?.last_row_id ?? null }`.
  (Cloudflare documents `db.batch()` as counting as ONE query toward the per-invocation limit.)
- `listTables`: exclude only internal tables via `WHERE type='table' AND substr(lower(name),1,7) != 'sqlite_'`
  (never `LIKE 'sqlite_%'`, whose `_` wildcard hides legitimate `sqliteX` tables).
- Introspection resolves requested table names case-insensitively to the stored `sqlite_master.name`
  and returns that canonical name in `TableSchema.name` (SQLite identifiers are case-insensitive,
  prevents case-variant bypasses of system hooks/RBAC/cache versions).
- Introspection is **two-round batched**:
  - Round 1 (`batch`, 1 query): for every target table it runs `PRAGMA table_xinfo(t)` (generated columns
    included with `generated: true`, hidden columns skipped), `PRAGMA index_list(t)`,
    `SELECT name, sql FROM sqlite_master WHERE type='table' AND name = ? COLLATE NOCASE`.
  - Round 2 (`batch`, 1 query, skipped when no target table has an index): `PRAGMA index_info(idx)`
    for every index discovered in round 1.
  - `introspectTable(name)` = the same two rounds for one table. Returns null if round 1 has no columns.
  - `introspectAll(names?)`: names omitted → `listTables()` first (1 query) then the two rounds.
    Names given → only those tables (missing ones simply absent from the result). ≤ 2 batch calls total.
- Indexes: include `partial: true` when `index_list.partial` is 1, skip expression indexes (any
  `index_info` row with null column name) instead of emitting empty columns.
- AUTOINCREMENT detection: strip single/double-quoted strings and SQL comments from the table SQL
  before testing `/\bAUTOINCREMENT\b/i` (no false positive from defaults/comments).
- Dialect: quote `"${id.replaceAll('"','""')}"`, placeholder `'?'`.

`src/drivers/cloudflare/r2.ts` defines structural `R2BucketLike`:
- `head(key)` → meta or null, `get(key, { range })` → object (`body` ReadableStream) or null,
  `put(key, body, { httpMetadata, customMetadata })` → meta or head fallback, `delete(key)`,
  `list({ prefix, cursor, delimiter, limit })` → `{ objects, truncated, cursor, delimitedPrefixes }`
  mapped to `{ items, prefixes, cursor: truncated ? cursor : null }`.
- `index.ts` re-exports `d1Driver`, `r2Store`.

Env conventions (host reads these, not the CMS):
`CMS_SECRET` (required), `CMS_ADMIN_ROLE` (default `'admin'`), `CMS_SESSION_TTL` (default `'4h'`),
`CMS_BASE_PATH` (default `'/admin'`). Host integration example in README (Wave 5B).

---

## 5. Invariants (review checks every wave)

1. `core/**` imports no `auth/`, `http/`, `files/`, `drivers/cloudflare/**`, `drivers/node-sqlite.ts`.
2. No SQL string interpolates a value or an unvalidated identifier, values bound, identifiers from
   `validateIdent` or introspected schema/DDL builders.
3. Everything is permission-checked via `canTable`/`canFolder`. There is **no admin bypass flag**:
   `*` includes system tables, and permission parsing fails closed (malformed = no permissions).
4. Cache key contains the table version. Writes/DDL bump it. Cache never holds post-hook data;
   `rows.select` `after` hooks never mutate cached arrays (deep-clone via `cloneResult` when any
   matched hook has an `after` phase).
5. Startup: system migration before the `lifecycle.startup` hook event. Hooks sequential, failure
   triggers `error` hooks, resets the gate, and propagates. No `_cms_meta` table exists anywhere.
6. `_cms_users.password_hash` never leaves the engine (not in `/schema` or `CmsClient.schema()` output,
   not selectable/sortable/filterable, not accepted in values, never in returned rows, and not fetched by
   `select *` because the system hook rewrites null select to public columns), `_cms_users`/`_cms_roles` writes
   enforce the rules in §4.7 regardless of table-name casing. (The raw schema and RowsService still know
   the column so write hooks can set it.)
15. Hooks: every hook event pattern/handler is validated at wiring (plain `Error`); dispatch order is
    system-before-user for `before`, user-reverse-then-system-reverse for `after`/`error`; `match`
    evaluates once synchronously on a read-only snapshot; hooks call service handles with explicit
    `CallCtx` and `skipHooks: true` suppresses all nested hook dispatch while RBAC/validation/cache
    still run. No wrapper/facade or partial-override types exist.
7. `http/**` is the only layer constructing `Response`, envelopes/status codes match §4.10.
8. No runtime deps, relative imports end in `.ts`, type-only imports use `import type`, erasable TS only.
9. Driver UNIQUE violations → 409 CONFLICT, NOT NULL violations → 400 VALIDATION. Missing table → 404.
10. Files: no query DSL, directory listing is the only listing mode, object keys never end with '/'.
11. `npm run typecheck` and `npm test` pass from repo root with the host app absent.
12. Introspection is batched: `ensureSchema`, `listAllSchemas` and `introspectAll` never loop per-table
    driver queries. Any table count costs ≤ 2 `batch` calls (plus 1 `listTables` when names aren't known).
    Startup system migration + seeds + first request fit comfortably under D1 Free's 50 queries/invocation.
13. `permissionsFor` is cached under `p|v1|${versions.get('_cms_roles')}|${role}` (ByteLru, 60 s TTL).
    Role writes through `/items/_cms_roles` (any casing) invalidate in-isolate via the version bump.
14. Table identity is canonical and case-insensitive end-to-end: drivers return stored names, versions
    and schema-cache keys normalize casing, `canTable`/system-hook matching are case-insensitive.
    `sqlite_*` is never addressable via `/items` or DDL. Only `_cms_*` system tables are (RBAC).

---

## 6. Waves & delegate assignments

**Process**: after each wave the lead runs `npm run typecheck && npm test` in `~/Dev/ikan-cms`, greps
layering violations, reviews the diff against this document, and either accepts the wave or resumes the
delegate with fix instructions. Next wave starts only after acceptance.

### Wave 0: Lead scaffold (lead, not delegated)
Create `package.json`, `tsconfig.json`, `src/types.ts`, `src/errors.ts`, `src/drivers/sql.ts`,
`src/drivers/blob.ts`, `src/drivers/node-sqlite.ts`, `test/helpers/*`, `test/scaffold.test.ts`,
`npm install`. Includes `SqlDriver.batch` and `introspectAll` in node-sqlite.
**Done when**: `npm run typecheck` passes, `scaffold.test.ts` passes (node-sqlite driver incl. `batch` /
`introspectAll` + memory blob round-trip and introspection).

### Wave 1: Foundations (4 parallel delegates)
Depends on: Wave 0.

**1A: Query language.** Owns `src/core/query/{ast,lexer,parser,validate,compile}.ts`, `test/query.test.ts`.
- Goal: §4.3 exactly.
- Completeness: lexer tokens/positions/escapes/negatives, precedence (`!`, `&&`, `||`, parens),
  `==`/`!=` null → `isNull`, `~`, `true`/`false`, case-insensitive keywords and column resolution.
  Errors are `HttpError` VALIDATION with position, `collectColumns`, parameterized SQL with `Dialect`
  (no interpolated values, quoted identifiers), select respects select/sort/limit/offset, insert/update/delete
  reject unknown columns, empty update, pk-in-values, missing single pk, zero-column insert.
  Tests include injection-ish values (`'; DROP TABLE x; --` as bound param).

**1B: Cache, versions, DDL, SchemaService.** Owns `src/core/cache.ts`, `src/core/versions.ts`,
`src/core/schema/{ddl,service}.ts`, `test/{cache,ddl,schema}.test.ts`.
- Goal: §4.4, §4.5.
- Completeness: ByteLru byte accounting, LRU eviction, TTL with injected clock, skip oversize, maxEntries,
  VersionRegistry, `validateIdent` keywords/prefixes/chars, type aliases + default/constraint validation,
  DDL builders execute on node-sqlite, `ensureSchema` idempotent, creates missing tables/columns/indexes,
  throws on NOT NULL-without-default, never drops. SchemaService caches (spy: second call no driver query),
  invalidates/bumps on DDL, 409/404 mappings. (No hiddenColumns in SchemaService, see §4.5.)
- **Batching criteria**: wrap the driver in a counting spy and assert
  - `ensureSchema(sql, specs)` over 30 tables issues ONE `introspectAll` and 0 `listTables`/`introspectTable` calls.
  - `SchemaService.listAllSchemas()` over 30 tables issues ≤ 1 `listTables` + 1 `introspectAll` (0 per-table calls)
    and populates the per-table cache (second call issues 0 driver calls).
  - `listAllSchemas({ includeSystem: true })` includes `_cms_*` schemas (still excludes `sqlite_*`) and
    caches them alongside user tables.
  - `getTable` miss issues 1 `introspectTable`. Cache hit issues 0, DDL bumps version + invalidates.

**1C: Permissions + file paths.** Owns `src/core/permissions.ts`, `src/files/paths.ts`,
`test/{permissions,paths}.test.ts`.
- Goal: §4.6 with unified `Action`.
- Completeness: `parseRolePermissions` tolerant, `canTable` exact/`*` (including system table names),
  `canFolder` longest-prefix/`*`/no-match, `anyTablePermission`, `denied` 401 anon vs 403 authed,
  `isAnonymous`, `normalizeKey` rejects all listed cases, strips leading slash, `normalizePrefix` allows
  root/trailing slash, length limit.

**1D: Cloudflare adapters.** Owns `src/drivers/cloudflare/{d1,r2,index}.ts`, `test/drivers-cf.test.ts`.
- Goal: §4.12, structural local types only.
- Completeness: mocks for D1 (`prepare/bind/run/all/exec/batch`, metadata mapping, error propagation) and
  R2 (`head/get/range/put/delete/list` with delimitedPrefixes and truncated cursor), D1 introspection with
  composite PK, unique index, normal index, autoincrement, missing table → null.
- **Batching criteria**: assert call counts on the mock: `introspectAll` over N=10 tables (with indexes)
  invokes `db.batch` exactly TWICE (round 1 + index_info round) and `prepare` never called standalone,
  with zero indexes only ONE `db.batch`, `introspectTable` ≤ 2 batches, `batch()` maps rows/changes/
  lastRowId per statement and propagates rejections.

### Wave 2: Services (3 parallel delegates)
Depends on: Wave 1.

**2A: RowsService, hook registry, startup gate.** Owns `src/core/hooks.ts`, `src/core/rows-service.ts`,
`src/core/startup.ts`, `test/{execute,startup}.test.ts`.
- Goal: §4.8, §4.7 hook registry, and `HOOKS_PLAN.md` §3–§4.
- Completeness: RBAC before hooks (deny 401/403), system tables allowed through RowsService, pattern
  matching/validation, system-before-user `before` and reverse `after`/`error` ordering, `match` single
  evaluation snapshot, trusted `rows.*` input mutation with final schema resolution, cache key includes
  version, version bump on write invalidates, `rows.select` `after` clone only when `hasAfter`,
  update/delete missing pk null/false (after runs, error does not), insert returning row, driver
  UNIQUE → 409 / NOT NULL → 400 mapping inside the operation. Startup gate ordering,
  `lifecycle.startup` sequential `before`/reverse `after`/`error` hooks, failure reset/retry, concurrent
  sharing, migrate-only-system (no startup event), service handles `ctx.rows`/`ctx.files`/`ctx.schema`
  with explicit `CallCtx`/`skipHooks`.

**2B: Auth.** Owns `src/auth/{password,session,system,caller,system-hooks}.ts`,
`test/{auth,system-hooks}.test.ts`.
- Goal: §4.7.
- Completeness: password hash/verify/malformed, session sign/verify/tamper/expiry, cookie serialize/parse,
  `migrate()` seeding (public, wildcard admin role, optional admin user), idempotent, preserves edits,
  `verifyLogin` username or email, `login`/`changePassword` explicit `CallCtx` + `auth.login`/
  `auth.password` events, bad login credentials throw 401 internally (error hooks observe), login result
  role mutation by `after` hooks validated by built-in system `after` hook, `auth.authenticate`
  before short-circuit `Caller | null` / after result override, `auth.logout` event, `permissionsFor`/
  `accessFor` caching (spy: second call no SQL, version bump on `_cms_roles` forces refetch, TTL expiry
  with injected clock), `migrate()` seeds in a single `sql.batch` and bumps `_cms_roles`,
  `resolveCaller` cookie/anonymous/deleted role, system-hooks: password_hash hidden from
  select/sort/filter/values, virtual password hashing + validation, role FK validation, role delete
  guards (public, admin, in-use), permission JSON validation/canonicalization, `rows.select` after
  strip, user-creation policy via user `rows.insert` hook on `_cms_users` (lockout/last-admin guards
  REMOVED by design, per §4.7).

**2C: File service.** Owns `src/files/service.ts`, `test/files.test.ts`.
- Goal: §4.9.
- Completeness: permissions per op (401/403), path normalization, get/head/put/delete, range pass-through,
  list(dir) mapping (folders first, names, filtering by read permission, root listing rule), limit
  default/clamp, cursor pass-through, event-specific `files.read`/`list`/`write`/`delete`/`move` hooks
  after normalization/RBAC, final mutated path validation, conditional PUT preconditions after `before`
  hooks, batch `prepare` preflight (all `before` phases before any mutation), per-item `after`/`error`,
  conflict preflight on final destinations.

### Wave 3: HTTP infrastructure (2 parallel delegates)
Depends on: Wave 2.

**3A: Router + assets.** Owns `src/http/router.ts`, `src/http/assets.ts`, `test/{router,assets}.test.ts`.
- Goal: §4.10 router and assets blocks.
- Completeness: static/`:param`/`*` matching, catch-all empty remainder, percent-decoding (bad → no_match),
  two-pass `*` ordering, 405 allowed list, assets index/exact keys/immutable vs revalidate/SPA fallback
  only extensionless/404 with extension/HEAD/missing manifest/defaultAssets.

**3B: Response + query parsing.** Owns `src/http/response.ts`, `src/http/query.ts`,
`test/http-response.test.ts`, `test/http-query.test.ts`.
- Goal: §4.10 `response.ts` and `query.ts`.
- Completeness: envelope/header shapes, non-HttpError hides details, `parseRowQuery` filter/select/sort/
  limit clamp/default/invalid/offset/unknown params, `parsePk` int/real/text/`~`→`''`/missing pk/NaN,
  `coerceBody` rejects array/null/primitive.

### Wave 4: HTTP routes (4 parallel delegates)
Depends on: Wave 3.

**4A: Items + schema routes.** Owns `src/http/routes/{items,schema}.ts`, `test/{routes-items,routes-schema}.test.ts`.
- Goal: `/items` table and `/schema` rows of route table.
- Completeness: list/create/get/patch/delete with envelope, meta, pk handling, PATCH pk-in-body rejection,
  validation/conflict/denied propagation, system tables accessible via RBAC with hidden password_hash,
  schema route permission filtering (`anyTablePermission`), hidden columns absent, uses
  `schema.listAllSchemas()` (bulk, no per-table introspection loop).

**4B: Table DDL routes.** Owns `src/http/routes/tables.ts`, `test/routes-tables.test.ts`.
- Goal: `/tables` rows of route table.
- Completeness: create/drop table, add/drop column, create index, permission mapping (`write` on new table
  name for create, `delete` for drop table/drop column, `write` for add/index). System table names rejected
  VALIDATION regardless of permissions, status codes 201/200/204/400/404/409/401/403, responses fresh schema.

**4C: File routes.** Owns `src/http/routes/files.ts`, `test/routes-files.test.ts`.
- Goal: `/files` rows of route table.
- Completeness: catch-all splitting directory (empty or trailing slash) vs object, directory list envelope
  with cursor/limit, streaming GET headers, If-None-Match 304, single Range 206 + Content-Range, unsatisfiable
  416, HEAD no body, PUT Content-Type → meta, DELETE 204/404, normalization + permission denials.

**4D: Auth routes.** Owns `src/http/routes/auth.ts`, `test/routes-auth.test.ts`.
- Goal: `/auth/*` rows of route table.
- Completeness: login cookie attributes (Path=basePath, HttpOnly, SameSite=Lax, Max-Age, Secure iff https),
  wrong creds 401, logout clears cookie, me 401 when anonymous, password change success/current-mismatch 403/
  validation/new-password min length.

### Wave 5: Assembly & docs (2 parallel delegates)
Depends on: Wave 4.

**5A: Wiring + E2E.** Owns `src/create.ts`, `src/index.ts`, `src/assets.ts`, `test/e2e.test.ts`.
- Goal: §4.11 public API and full wiring.
- Completeness: basePath matching (`/admin` exact, `/admin/...`, `/administrator` → null), asset zone vs
  API zone, `caller` override on fetch, `connect`/`admin`/`as`/`asUser`, client methods, ensureStarted before
  every operation, startup once per instance, startup failure rejection, `migrate` system-only (no
  `lifecycle.startup`), wiring validation rejects non-array hooks/invalid patterns, registry wired with
  system hooks + user `Hook[]` + lazy service provider, hooks calling `ctx.rows`/`ctx.files`/`ctx.schema`
  with explicit `CallCtx`/`skipHooks`, e2e:
  migrate → login → create table via DDL (with `*` role) → items CRUD → cache hit/miss + write/DDL
  invalidation → manage user via `/items/_cms_users` (password hashing, no hash leaks) → manage role via
  `/items/_cms_roles` → files upload/download/list/delete → RBAC denial → role change only visible after
  re-login (cookie snapshot). Whole repo typechecks.

**5B: Docs.** Owns `README.md`, `PLAN.md`, `examples/cloudflare-worker.ts` (not in tsconfig).
- Goal: usage docs + concrete CF worker example: host dependency `"@ikan/cms": "file:../ikan-cms"`,
  imports from `@ikan/cms`, `@ikan/cms/cloudflare`, `@ikan/cms/assets`, bindings (`DB` D1, `MEDIA` R2),
  env vars, mounting alongside an existing app, session/TTL explanation. Event-based hook examples
  (exact/wildcard patterns, `match`, `before`/`after`/`error`, service calls with `CallCtx`/`skipHooks`),
  permission JSON examples (including `*` = admin). Hooks defined inside the config resolver to close
  over `env`; `lifecycle.startup` hook with `ensureSchema`, caveats (per-isolate cache, TTL staleness,
  role snapshot until re-login, 4h default, `file:` dev watcher restart).
- Completeness: every snippet matches frozen public API. No invented signatures.

### Wave 6: Audit & hardening (delegate, may not edit `src/**`)
Depends on: Wave 5 accepted.
**6A: Security & edge-case audit.** Owns `test/security.test.ts`.
- Goal: adversarial verification: SQL injection via filter/idents/values/table names/pk. System table
  bypass attempts, password_hash exposure attempts (select/sort/filter/insert/update/schema), permission
  bypass (`*`, prefix overlap, empty role, deleted role, anonymous), admin-role permission edits (allowed
  by design, with no lockout guard),
  cookie tamper/expiry. Cache invalidation on DDL and write. Startup ordering/failure retry/concurrency,
  huge limit/offset, filter parse stress, path traversal in file keys/dirs, percent-encoding, method
  mismatches, composite-PK update/delete, UNIQUE/NOT NULL mapping.
- Completeness: tests pass, report lists failures/contract deviations (lead decides fixes).

### Wave 6B: Local wrangler/D1/R2 integration (done)
Node test harness under `test/integration/` spawns `wrangler dev --local` with a temp `--persist-to` dir
and exercises the built worker against real local D1 (SQLite) + R2 (Miniflare): auto-migration/seed,
login + cookies, `/schema` introspection, DDL, items CRUD, files (Range/list/delete), system tables via
`/items`, RBAC, and multi-table batched introspection. Run via `npm run test:integration` (not part of
`npm test`). Wrangler is a devDependency.

### Wave 7 (optional): Host wiring in `~/Dev/ikan`
Only if approved. Add `"@ikan/cms": "file:../ikan-cms"` to `~/Dev/ikan/package.json`, D1 + R2 bindings in
`wrangler.jsonc`, mount `createCms` at `/admin` in `worker/index.js` before the existing asset fallback.
Keep existing `/api/*` and `env.ASSETS` behavior. Done when root `npm run build` succeeds and the order
flow is unchanged.

### Wave 8 (deferred): Admin panel
After engine stabilization. Svelte 5 + Vite app under `src/panel/`, built to a generated
`AssetManifest` re-exported as `@ikan/cms/assets` (replaces the `defaultAssets` alias in `src/assets.ts`).
Panel is a pure client of `/schema`, `/items`, `/files`, `/auth/*`. No engine changes expected. Detailed
requirements written when this wave starts.

---

## 7. Per-wave review checklist (lead)

- [ ] `npm run typecheck` and `npm test` clean in `~/Dev/ikan-cms`. No skipped tests.
- [ ] Only assigned files touched, frozen files unchanged.
- [ ] Layering grep: `rg "from '.*(auth|http|files)/|drivers/(cloudflare|node-sqlite)" src/core` → none.
- [ ] No runtime deps added.
- [ ] Exported names/signatures match §4 (no drift).
- [ ] Wave completeness criteria exist as tests.
- [ ] No TODOs/stubs in shipped code. No `admin` bypass or `principal` remnants.


---

## 8. Admin panel amendments: see `PANEL.md`

`PANEL.md` extends this plan for the admin UI and is authoritative for its engine additions
(contracts frozen in `PANEL.md` §2):

- `Caller.panel`, `RoleRow.panel`, `RoleAccess`, `SessionInfo`, `_cms_roles.panel_access`
  (seed adminRole=1, public 0), `AuthSystem.accessFor`, login/me return `{username, role, panel, permissions}`.
- `AggregateSpec` + `compileAggregate` + `RowsService.selectWithAggregates`, list route
  `?aggregate=count` → `meta.aggregates`, `CmsClient.list` `aggregates?: Array<'count'>`.
- `SchemaService.dropIndex` + `DELETE /tables/:table/indexes/:name` (delete on table).
- `FileService.move` + `POST /files/move` (dispatched as the `files.move` event with input
  `{ from, to, overwrite? }`),
  conditional `PUT /files/<key>` (`If-None-Match: *`, `If-Match`, 412 `PRECONDITION_FAILED`),
  `includeHidden=1` on file listings (default hides dotfile entries incl. `.keep`).
- `createAssetHandler` substitutes `__CMS_BASE_PATH_JSON__` in `index.html` with the JSON-escaped
  basePath. Panel build exports `panelAssets` from `@ikan/cms/assets`.

---

## 9. Generalized hooks amendments: see `HOOKS_PLAN.md`

`HOOKS_PLAN.md` is the authoritative design/implementation plan for the breaking event-based hooks
model (`CmsConfig.hooks?: Hook[]`, exact/domain-wildcard/`*` patterns, `match` +
`before`/`after`/`error` phases). Implemented contract changes reflected in §4:

- `CallCtx` gains `skipHooks?: boolean` (skips all hook dispatch for a nested service call while
  RBAC/validation/cache/version updates still run). Hooks call service handles explicitly with
  `CallCtx`; there is no wrapper or options bag.
- Hook contexts expose `ctx.caller`/`ctx.request` where available and live handles `ctx.rows`
  (`RowsService`), `ctx.files` (`FileService`), `ctx.schema` (`SchemaService`). `before` mutates
  `ctx.input` (trusted, including identity/retarget fields); `after` mutates `ctx.result`; `error`
  is an observer; `match` is synchronous and evaluated once on a read-only snapshot.
- `RowsService` is the renamed row service (`createRowsService`, `src/core/rows-service.ts`),
  replacing the earlier executor naming across source, tests, and docs.
- Startup uses the `lifecycle.startup` hook event (`before(ctx)` receives `ctx.input =
  { sql, blob, config, ensureSchema }`); there is no separate startup config field. `migrate()`
  runs system migration only and never dispatches `lifecycle.startup`.
- Auth: `auth.login` throws 401 internally on bad credentials (visible to `error` hooks); login
  `after` hooks mutate `ctx.result.role`/`ctx.result.user`, then a built-in system `after` hook
  validates the final role. `auth.authenticate` `before` may set `ctx.input.caller` (`Caller |
  null`) to short-circuit; `after` may replace `ctx.result`. User-creation policy is a
  `rows.insert` `before` hook matched on `_cms_users`.
- Files: event-specific `files.read`/`list`/`write`/`delete`/`move` hooks replace the old
  file-access hook. Batch operations run every item's `before` phase before any mutation, validate
  final mutated paths, then execute sequentially; RBAC is not re-run after trusted retargeting.
- Schema: DDL mutation methods take a required `CallCtx`, own RBAC + `schema.*` dispatch, and run
  final structural validation/rollback before error hooks; `ensureSchema` emits no `schema.*` events.
