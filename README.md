# `@ikan/cms`

A self-contained CMS engine for **D1-like SQL** + **R2-like blob storage**.

- **Cloudflare-oblivious core**: `src/core`, `src/auth`, `src/files`, `src/http` use only
  standard web APIs (`crypto.subtle`, `TextEncoder`, Web Streams). The only Cloudflare-aware
  code is the thin adapter layer (`@ikan/cms/cloudflare`: `d1Driver`, `r2Store`).
- **Consumed as a local package** by a host app (e.g. `"@ikan/cms": "file:../ikan-cms"`) and
  mounted under a configurable `basePath` (default `/admin`).
- **No hidden admin paths**: every endpoint (including user and role management) is checked
  against role permissions. `*` with all actions is what "admin" means.
- **Schemaless user tables** discovered via SQLite introspection (no migration table), with
  DDL endpoints for creating tables/columns/indexes.
- **R2 as a filesystem**: path = object key, no file table or id, directory listing, Range /
  ETag / conditional GET.
- **Event-based hooks** across auth, rows, files, schema DDL, and startup (`before`/`after`/
  `error` phases, exact/domain-wildcard/`*` patterns), plus programmatic internal access
  (`cms.admin`, `cms.as`, `cms.asUser`, `cms.connect`) through the same pipeline as HTTP.
- **Embedded admin panel**: a Svelte 5 single-page app generated into `@ikan/cms/assets`
  (`panelAssets`) and served from `basePath` (default `/admin`). It provides login/account
  screens, a tables list and row browser, schema editor, R2 filesystem explorer, and RBAC
  role/user editors, gated by an explicit per-role `panel_access` flag plus the same RBAC
  permission map that protects the API (§11).
- **V2 plugin system** (see [`PLUGIN_SYSTEM.md`](./PLUGIN_SYSTEM.md) and §15): host plugins use
  `definePlugin` to register hooks, optional `/api/plugins/<id>/*` routes with declarative
  permission requirements, and caller-bound `rows`/`files`/`schema` services; panel UI plugins
  are framework-agnostic browser ESM route views using `@ikan/cms/panel-client`
  (`definePanelPlugin` + `PanelHost`), bundled at deploy time by `@ikan/cms/build`
  (`buildPluginAssets`). The example in [`examples/plugins/inbox`](./examples/plugins/inbox)
  is a vanilla DOM plugin with no framework dependency.

Package exports (`package.json`):

| Import | Source | Exports |
|---|---|---|
| `@ikan/cms` | `src/index.ts` | `createCms`, `HttpError`, `ErrorCode`, `defaultAssets`, `hashPassword`, `definePlugin`, `definePanelPlugin`, `PANEL_PLUGIN_API_VERSION`, all types from `src/types.ts` |
| `@ikan/cms/cloudflare` | `src/drivers/cloudflare/index.ts` | `d1Driver`, `r2Store` |
| `@ikan/cms/assets` | `src/assets.ts` | `panelAssets` (generated, committed `AssetManifest` for the embedded admin panel) and `panelRuntime` (Svelte runtime version/specifier metadata used for automatic plugin Svelte runtime reuse) |
| `@ikan/cms/panel-client` | `src/plugin-client.ts` | `definePanelPlugin`, `PANEL_PLUGIN_API_VERSION`, and framework-agnostic client protocol types (`PanelHost`, `PanelRouteView`, `PanelClientPluginDefinition`, `PanelStore`, `Theme`, …) |
| `@ikan/cms/build` | `src/build/plugin-assets.ts` | `buildPluginAssets` host build helper for plugin client bundles (uses `vite`, a host dev dependency) |

`hashPassword` is exported for `lifecycle.startup` hooks and maintenance scripts that create or
repair default admin users (§4.4). There are no runtime dependencies.

`defaultAssets` is the minimal placeholder HTML manifest used when a host omits `assets`.
`panelAssets` is the generated panel bundle. They are separate exports (`panelAssets` is not
an alias of `defaultAssets`).

---

## 1. Quick start (Cloudflare Worker)

### 1.1 Host dependency

In the host app's `package.json` (e.g. `~/Dev/ikan`):

```json
{
  "dependencies": {
    "@ikan/cms": "file:../ikan-cms"
  }
}
```

Run `npm install` in the host app. npm symlinks `node_modules/@ikan/cms` to the local repo.
The package `exports` map points directly at `src/*.ts`, which Wrangler bundles for you.

### 1.2 Bindings, vars, and secrets (`wrangler.jsonc`)

```jsonc
{
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "ikan-cms",
      "database_id": "<your-d1-database-id>"
    }
  ],
  "r2_buckets": [
    {
      "binding": "MEDIA",
      "bucket_name": "ikan-media"
    }
  ],
  "vars": {
    "CMS_ADMIN_ROLE": "admin",
    "CMS_BASE_PATH": "/admin",
    "CMS_SESSION_TTL": "4h"
  }
}
```

Create the resources and secret once:

```sh
npx wrangler d1 create ikan-cms          # copy database_id into wrangler.jsonc
npx wrangler r2 bucket create ikan-media
npx wrangler secret put CMS_SECRET       # required; long random string
# For local dev, put CMS_SECRET in .dev.vars instead:
# CMS_SECRET=local-dev-secret-change-me
```

Environment conventions (read by **your** worker config resolver, not by the engine):

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `CMS_SECRET` | yes | none | HMAC key for `cms_session` cookies. Changing it invalidates all sessions. |
| `CMS_ADMIN_ROLE` | no | `admin` | Name of the seeded wildcard role. |
| `CMS_SESSION_TTL` | no | `4h` | Session lifetime, e.g. `30m`, `4h`, `7d`, or bare seconds. Parsed by the host into `sessionTtlSec`. |
| `CMS_BASE_PATH` | no | `/admin` | Mount path, must start with `/`. |

### 1.3 Worker entry point

`createCms` takes a config object or a **resolver** `(env) => CmsConfig`. The resolver runs
**lazily once per isolate** (on the first `fetch` / `connect` / `admin` / `as` / `asUser` /
`migrate` / `ensureStarted` call), because Workers bindings are stable within an isolate.
Define the CMS at module scope.

```ts
import { createCms } from '@ikan/cms';
import { d1Driver, r2Store } from '@ikan/cms/cloudflare';
import { panelAssets } from '@ikan/cms/assets';

type Env = {
  DB: any;
  MEDIA: any;
  ASSETS: { fetch(request: Request): Promise<Response> };
  CMS_SECRET: string;
  CMS_ADMIN_ROLE?: string;
  CMS_BASE_PATH?: string;
  CMS_SESSION_TTL?: string;
};

const cms = createCms<Env>((env) => ({
  basePath: env.CMS_BASE_PATH ?? '/admin',
  adminRole: env.CMS_ADMIN_ROLE ?? 'admin',
  sessionTtlSec: 4 * 60 * 60, // replace with parseDuration(env.CMS_SESSION_TTL)
  secret: env.CMS_SECRET,
  sql: d1Driver(env.DB),
  blob: r2Store(env.MEDIA),
  assets: panelAssets,
}));

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Returns a Response for anything under basePath; null otherwise.
    const cmsResponse = await cms.fetch(request, env);
    if (cmsResponse !== null) return cmsResponse;

    // Existing host app continues to handle everything else.
    return env.ASSETS.fetch(request);
  },
};
```

A complete runnable-style example (including `parseDuration`, hooks closing over `env`
secrets, a `lifecycle.startup` schema hook, and programmatic admin usage) lives in
[`examples/cloudflare-worker.ts`](./examples/cloudflare-worker.ts). That file is illustrative
and is not part of `tsconfig`.

`assets: panelAssets` serves the embedded admin panel at `basePath` (default `/admin`). The
panel calls the API under `${basePath}/api`. If `assets` is omitted, `createCms` falls back to
`defaultAssets` (a minimal placeholder HTML document) so the API still works without a UI.
Create an initial user with `seedAdminUser` or a `lifecycle.startup` hook (§4.4), then sign in at
`/admin` (or whatever `basePath` you configured). Most hosts only need the import and config
line above. The default panel bundle is committed and does not need to be rebuilt unless you
edit `src/panel/**`.

### 1.4 Paths and zones

With `basePath: '/admin'`:

- `fetch` matches `pathname === '/admin'` or `pathname.startsWith('/admin/')`. Anything else
  (including `/administrator`) returns `null` so the host app can handle it.
- API base: `basePath === '/' ? '/api' : basePath + '/api'` → `/admin/api`.
  - `/admin/api/auth/*`, `/admin/api/schema`, `/admin/api/items/*`, `/admin/api/tables/*`,
    `/admin/api/files/*`.
- Everything else under `/admin` is the **asset zone** (`GET`/`HEAD` only): `/admin` and
  `/admin/` serve `index.html`, exact manifest keys are served with their content type. Unknown
  paths with a dot in the last segment return 404, other paths fall back to `index.html`
  (SPA fallback, covering panel deep links such as `/admin/tables/posts`, `/admin/login`,
  `/admin/files/...`, `/admin/rbac/...`). Unhandled asset-zone requests return a 404 JSON error
  envelope.
- Panel `index.html` contains the literal sentinel `__CMS_BASE_PATH_JSON__`. The asset handler
  substitutes the configured `basePath` as JSON-escaped JS on every serve (`__CMS_BASE__`) and
  the bootstrap inserts a matching `<base>` element so relative `./assets/...` hashed bundles
  load under any base path (`/admin`, `/`, `/foo/bar`). Hashed `assets/*` responses are served
  `Cache-Control: public, max-age=31536000, immutable`. `index.html` is revalidated.

### 1.5 Startup and migration

Before the first request is served, `cms.fetch` (and `connect`/`admin`/`as`/`asUser`/
`ensureStarted`) runs the startup gate **once per isolate**:

1. System migration: creates `_cms_roles` and `_cms_users` if missing, seeds the public role
   (`''`, `panel_access = 0`) and the admin role (`adminRole`, `panel_access = 1`) with wildcard
   permissions, and optionally creates `seedAdminUser` when `_cms_users` is empty.
2. Dispatch the `lifecycle.startup` event. Hook `before` phases run sequentially with one
   shared `ctx.input` object: `{ sql, blob, config, ensureSchema }`. `after` phases run in
   reverse after all `before` hooks complete. A throw triggers `error` hooks and rejects the
   startup gate for retry.

If startup fails, the gate resets and the next request retries the whole sequence. Concurrent
calls share the in-flight startup promise.

There is **no lockout guard** in the engine: deleting the last admin user or editing/stripping
`adminRole` permissions is allowed by design. To guarantee an admin, either configure
`seedAdminUser` (seeds only when `_cms_users` is empty) or ensure/repair the admin row in a
`lifecycle.startup` hook using `hashPassword` + `ctx.input.sql` (system tables exist before the
`lifecycle.startup` event runs, recipe in §4.4). Define hooks inside the config resolver so they
can close over `env` (Worker bindings/secrets).

To run only the system migration (never dispatches `lifecycle.startup`) from a script or one-off
task:

```ts
await cms.migrate(env);
```

---

## 2. Configuration reference (`CmsConfig`)

```ts
const cms = createCms<E>(configOrResolver); // CmsConfig | ((env: E) => CmsConfig)
```

| Field | Type | Default | Notes |
|---|---|---|---|
| `sql` | `SqlDriver` | required | Use `d1Driver(env.DB)` on Cloudflare. |
| `blob` | `BlobStore` | required | Use `r2Store(env.MEDIA)` on Cloudflare. |
| `secret` | `string` | required | HMAC key for session cookies (`CMS_SECRET`). Missing/empty throws a plain `Error` at wiring/startup (first `fetch`/`connect`/`admin`/`as`/`asUser`/`ensureStarted`/`migrate` call), not a 500 on login. |
| `basePath` | `string` | `'/admin'` | Must start with `/`, trailing `/` stripped unless exactly `/`. |
| `adminRole` | `string` | `'admin'` | Role seeded with `*` permissions, ordinary RBAC otherwise (no lockout guard, see §4.4). |
| `sessionTtlSec` | `number` | `14400` (4h) | Absolute session TTL. No sliding refresh. |
| `defaultLimit` | `number` | `50` | Default `/items` list limit. |
| `maxLimit` | `number` | `200` | Upper clamp for `/items` list limit. |
| `cache` | `{ enabled?: boolean; maxBytes?: number; ttlMs?: number }` | `enabled: true`, `maxBytes: 8 MiB`, `ttlMs: 15000` | Per-isolate query result cache. |
| `schemaCache` | `{ maxBytes?: number; ttlMs?: number }` | `maxBytes: 2 MiB`, `ttlMs: 60000` | Per-isolate introspected schema + table-name cache. |
| `permissionsCache` | `{ maxBytes?: number; ttlMs?: number }` | `maxBytes: 256 KiB`, `ttlMs: 60000` | Per-isolate role access cache (`panel_access` flag + parsed permissions). |
| `hooks` | `Hook[]` | none | Event-based hooks (§7). Define inside the config resolver to close over `env`. |
| `plugins` | `PluginDefinition[]` | none | V2 server/panel plugin definitions (§15). Setup hooks/routes are validated fail-fast when wiring is created. |
| `assets` | `AssetManifest` | `defaultAssets` | `Record<string, { body: string \| Uint8Array; contentType: string }>`. Pass `panelAssets` from `@ikan/cms/assets` to serve the embedded admin panel (§11), or `{ ...panelAssets, ...pluginAssets }` to also serve plugin client bundles (§15). Omit for the minimal placeholder. |
| `seedAdminUser` | `{ username: string; password: string }` | none | Created with `role = adminRole` only when `_cms_users` is empty during migration. Username matches `^[A-Za-z0-9_.-]{1,64}$` (excluding `"."` and `".."`), password ≥ 8 chars. |

Note: `cache.enabled: false` disables the query result cache (and aggregate counts that share it)
only, schema and role access caches remain, bounded by their own TTLs.

A missing or empty `secret` is a wiring/config error: `createCms` returns synchronously, but the
resolver runs and config is validated on the first `fetch`/`connect`/`admin`/`as`/`asUser`/
`ensureStarted`/`migrate` call, which rejects with a plain `Error` (`secret is required`).

---

## 3. API surface

All routes live under `${api}` where `api = basePath === '/' ? '/api' : basePath + '/api'`
(default `/admin/api`).

### 3.1 Envelopes and errors

- Success JSON: `{ "data": ... }`, optionally with a top-level `"meta": ...`.
- Error JSON: `{ "error": { "code": "<ErrorCode>", "message": "<text>" } }`.
- `204 No Content`: empty body.
- All JSON responses set `content-type: application/json; charset=utf-8` and
  `cache-control: no-store`.

| Code | HTTP status | Typical cause |
|---|---|---|
| `VALIDATION` | 400 | Bad query/filter/body/path, unknown column, bad DDL spec, schema conflict, invalid range (416). |
| `UNAUTHENTICATED` | 401 | Anonymous caller denied, bad login credentials, `/auth/me` or `/auth/password` without an authenticated user. |
| `FORBIDDEN` | 403 | Authenticated caller lacks permission, wrong current password on `/auth/password`. |
| `NOT_FOUND` | 404 | Missing table, row, user, file, or API route. |
| `METHOD_NOT_ALLOWED` | 405 | Path exists for another method (response carries `Allow`). |
| `CONFLICT` | 409 | UNIQUE constraint, duplicate table/index, schema-global index-name collision, role delete guards (built-in or in-use role), file move destination exists (`overwrite` not set). |
| `PRECONDITION_FAILED` | 412 | Conditional file `PUT` failed (`If-None-Match: *` on an existing object, or `If-Match` absent/mismatched). |
| `PAYLOAD_TOO_LARGE` | 413 | Reserved in the error taxonomy. |
| `INTERNAL` | 500 | Unexpected error (message is always `"Internal error"`). |

`416` range errors use the error envelope with code `VALIDATION` and a `Content-Range: bytes */<size>` header.

- `HEAD` error responses are **bodyless**: the status and headers (including `Allow` on 405) are
  preserved, with a `null` body.
- An `HttpError` thrown by an `auth.authenticate` hook (or during caller resolution inside
  `fetch`) surfaces as the normal JSON error envelope, `fetch` itself only rejects on
  wiring/config errors and startup-gate failures. Unexpected errors map to `500` with message
  `"Internal error"`.

### 3.2 Route table

| Method | Path | Required permission | Success |
|---|---|---|---|
| `POST` | `/auth/login` | public | `200 {data:{username,role,panel,permissions}}` + `Set-Cookie` |
| `POST` | `/auth/logout` | public | `204` + clear cookie |
| `GET` | `/auth/me` | authenticated user | `200 {data:{username,role,panel,permissions}}` |
| `POST` | `/auth/password` | authenticated user | `204` |
| `GET` | `/schema` | any action on a table | `200 {data: TableSchema[]}` |
| `GET` | `/items/:table` | `read` | `200 {data: Row[], meta:{limit,offset,aggregates?}}` |
| `POST` | `/items/:table` | `write` | `201 {data: Row}` |
| `GET` | `/items/:table/:pk` | `read` | `200 {data: Row}` |
| `PATCH` | `/items/:table/:pk` | `write` | `200 {data: Row}` |
| `DELETE` | `/items/:table/:pk` | `delete` | `204` |
| `POST` | `/tables` | `write` on the new table name | `201 {data: TableSchema}` |
| `DELETE` | `/tables/:table` | `delete` on table | `204` |
| `POST` | `/tables/:table/columns` | `write` on table | `200 {data: TableSchema}` |
| `DELETE` | `/tables/:table/columns/:column` | `delete` on table | `200 {data: TableSchema}` |
| `POST` | `/tables/:table/indexes` | `write` on table | `200 {data: TableSchema}` |
| `DELETE` | `/tables/:table/indexes/:name` | `delete` on table | `200 {data: TableSchema}` |
| `GET` | `/files` | folder `read` | `200 {data: FileEntry[], meta:{cursor}}` |
| `GET` | `/files/<dir>/` | folder `read` on prefix | `200 {data: FileEntry[], meta:{cursor}}` |
| `GET` | `/files/<key>` | folder `read` on key | `200`/`206` stream or `304` |
| `HEAD` | `/files/<key>` | folder `read` on key | `200` headers |
| `PUT` | `/files/<key>` | folder `write` on key | `200 {data: BlobMeta}` |
| `DELETE` | `/files/<key>` | folder `delete` on key | `204` |
| `POST` | `/files/move` | `read`+`delete` on `from`, `write` on `to` (per object in folder mode) | `200 {data: BlobMeta}` (object) / `200 {data: FileMoveBatchResult}` (folder) |
| `POST` | `/files/delete` | `delete` on each key (per key) | `200 {data: FileDeleteBatchResult}` |

`_cms_users` and `_cms_roles` are ordinary tables under `/items`. There are **no** `/users` or
`/roles` endpoints. Panel routes (`/admin`, `/admin/tables/...`, `/admin/files/...`,
`/admin/rbac/...`) are served from the asset zone as the SPA index (§11).

`GET /items/:table` accepts `filter`, `select`, `sort`, `limit`, `offset` and `aggregate`
(§5), directory listings accept `limit`, `cursor`, and `includeHidden=1` (§10). Conditional
`PUT /files/<key>` accepts `If-None-Match: *` and `If-Match` (§10). Folder-mode `POST
/files/move` and batch `POST /files/delete` accept `limit`/`cursor` and return
`{moved|deleted, failed, nextCursor}` (§10.3–§10.4).

### 3.3 Auth endpoints

- `POST ${api}/auth/login` accepts body `{ "identifier": "...", "password": "..." }`. `identifier`
  matches `_cms_users.username` **or** `email` (case-insensitive). On success returns
  `{data:{username,role,panel,permissions}}` and sets cookie `cms_session`:
  - `HttpOnly; SameSite=Lax; Path=<basePath or />; Max-Age=<sessionTtlSec>`, plus `Secure`
    only when the request URL is `https:`.
  - `panel` is the role's explicit `panel_access` flag (`true` for the seeded `adminRole`,
    `false` for the public role), and `permissions` is the parsed permission map
    `{ tables, folders }`. A `panel: true` flag grants no data access by itself (§11.1).
  - Bad credentials → `401 UNAUTHENTICATED`.
- `POST ${api}/auth/logout` clears the cookie (`204`). The clearing cookie mirrors the login
  `Secure` rule: `Secure` is set iff the request URL is `https:`. Stateless: the old token is
  not revoked server-side, it simply stops being sent.
- `GET ${api}/auth/me` returns `200 {data:{username,role,panel,permissions}}` for a
  cookie-authenticated user (same snapshot shape as login), `401 UNAUTHENTICATED` for anonymous
  or system callers (`username` is `null`). `panel` and `permissions` are looked up per request
  from the cookie's role via `accessFor`, so role updates are visible without re-login
  (immediately in the writing isolate, within `permissionsCache.ttlMs` cross-isolate).
- `POST ${api}/auth/password` accepts body `{ "currentPassword": "...", "newPassword": "..." }`.
  New password must be ≥ 8 chars, wrong current password → `403 FORBIDDEN`, `204` on success.
  The current session cookie remains valid until its expiry (stateless sessions).
- There is **no forgot-password or reset-token flow** and no mailer hook/endpoint. Admins
  reset another user's password through `/items/_cms_users/:username` with the virtual
  `password` field (§4.2, §11.2).

### 3.4 Schema

`GET ${api}/schema` returns the `TableSchema[]` the caller has *any* permission (`read`,
`write`, or `delete`) on. A `*` table permission covers all tables including `_cms_*` system
tables, table permission keys are matched case-insensitively. Hidden columns
(`_cms_users.password_hash`) are stripped from `columns` and `primaryKey`, `_cms_*` system
tables appear only when visible to the caller. Internal `sqlite_*` tables are never listed or
addressable (`sqliteX`-prefixed tables are ordinary user tables).

```ts
type TableSchema = {
  name: string; // canonical stored SQLite name (introspection resolves case-insensitively)
  columns: {
    name: string;
    type: string;
    notNull: boolean;
    pk: boolean;
    autoIncrement: boolean;
    default: string | null;
    generated?: boolean; // present only for GENERATED columns (selectable, not writable)
  }[];
  primaryKey: string[];
  indexes: {
    name: string;
    columns: string[];
    unique: boolean;
    partial?: boolean; // present only for partial indexes
  }[];
};
```

- Table identity is canonical and case-insensitive: requesting `POSTS` resolves to the stored
  table name (`posts`), and `TableSchema.name` is the stored name. System-table rules, permissions,
  schema/query caches, and versions all normalize casing (`_CMS_USERS` behaves like `_cms_users`).
- Introspection uses `PRAGMA table_xinfo` (generated columns included), `index_list`, and
  `index_info`, expression indexes (any null column name) are omitted from `indexes`.
- `_cms_*` system tables are addressable through `/items` and listed by `/schema` subject to
  RBAC, DDL on them is rejected (400). Internal `sqlite_*` tables are never listed by `/schema`,
  are rejected with `404` by `/items`, and with `400` by DDL endpoints.

### 3.5 Items (`/items/:table[/:pk]`)

- **Permission check first**: every `/items` handler checks `canTable` before schema lookup,
  body parsing, PK parsing, or query validation. Anonymous callers get `401`. Authenticated
  callers lacking the action get `403` before any `404` (unknown table) or `400` (bad
  body/query) is reported.
- Table names are resolved case-insensitively to the canonical stored SQLite name, `_CMS_USERS`
  and `_cms_users` are the same table for RBAC and system rules. `sqlite_*` internal tables are
  not addressable here (`404`). Only `_cms_*` system tables are (subject to RBAC).
- Generated columns are selectable/sortable/filterable, writing them on insert/update is
  rejected with `400 VALIDATION`.
- `GET /items/:table` supports `filter`, `select`, `sort`, `limit`, `offset`, and
  `aggregate` (§5). Returns `{data: Row[], meta:{limit, offset}}`. `limit` is the effective
  (post-clamp) value. With `?aggregate=count`, `meta.aggregates.count` holds the total row
  count matching the effective filter (ignoring `select`/pagination), e.g.
  `meta: { limit, offset, aggregates: { count: 42 } }`. Unknown/duplicate `aggregate` tokens →
  `400 VALIDATION`, RBAC `read` is required and the count shares the `rows.select` before-hook
  filter and cache invalidation with row queries. `aggregate=count` also works on `_cms_*` tables when
  readable (it only counts rows and exposes no hidden columns).
- `POST /items/:table` takes a JSON object body and returns the inserted row (`201`). Unknown columns
  → `400`, `UNIQUE` violations → `409 CONFLICT`, `NOT NULL` violations → `400 VALIDATION`.
- `GET /items/:table/:pk` returns one row by single primary key (`404` if missing).
- `PATCH /items/:table/:pk` takes a JSON object body. The primary key column may not appear in the
  body (`400`). Returns the updated row (`404` if missing).
- `DELETE /items/:table/:pk` returns `204` (`404` if missing).

By-id routes require the table to have **exactly one** primary key column. Otherwise `400
VALIDATION ("table has no single primary key")`.

Primary key URL encoding:

- `INTEGER` / `REAL` primary keys are parsed as numbers.
- `TEXT` primary keys are used verbatim after URL decoding, **except** the escape protocol:
  a bare `~` addresses the empty string `''` (needed for the public role:
  `GET /api/items/_cms_roles/~`). Any other value beginning with `~` has one leading `~`
  stripped (`~~` addresses literal `~`, `~.` addresses literal `.`, `~..` addresses `..`, so
  dot-segments survive URL normalization). Values containing a leading `~` (or equal to `.` /
  `..`) must therefore be prefixed with one extra `~` by clients (the panel's URL encoder does
  this automatically: `''`→`~`, `~`→`~~`, `.`→`~.`, `..`→`~..`, then percent-encoding).

### 3.6 Table DDL endpoints

| Endpoint | Body | Permission |
|---|---|---|
| `POST /tables` | `TableSpec` | `write` on the requested table name |
| `DELETE /tables/:table` | none | `delete` on table |
| `POST /tables/:table/columns` | `ColumnSpec` | `write` on table |
| `DELETE /tables/:table/columns/:column` | none | `delete` on table |
| `POST /tables/:table/indexes` | `IndexSpec` | `write` on table |
| `DELETE /tables/:table/indexes/:name` | none | `delete` on table |

`DELETE /tables/:table/indexes/:name` drops an existing index on that table and returns the
fresh `TableSchema` (`200 {data: TableSchema}`). Missing table/index → `404 NOT_FOUND`. System
tables and internal `sqlite_*`/`sqlite_autoindex_*` names → `400 VALIDATION` (permission checks
follow the same `requireTable` order as other DDL routes). Every DDL mutation, including drop
index, bumps the table version and invalidates schema/query caches. There are **no** endpoints
for renaming a table or column.

```ts
type ColumnSpec = {
  name: string;
  type: string; // canonical type or alias
  notNull?: boolean;
  primaryKey?: boolean;
  autoIncrement?: boolean; // only on an INTEGER primary key
  unique?: boolean;
  default?: string | number | boolean; // CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME emitted raw
  collate?: 'NOCASE' | 'BINARY' | 'RTRIM';
};
type IndexSpec = { name?: string; columns: string[]; unique?: boolean };
type TableSpec = { name: string; columns: ColumnSpec[]; indexes?: IndexSpec[] };
```

- Identifiers must match `^[A-Za-z_][A-Za-z0-9_]{0,62}$` and must not be SQLite reserved
  keywords. System-prefixed names (`_cms_*` or `sqlite_*`, matched case-insensitively) are
  rejected with `400 VALIDATION` on DDL endpoints regardless of permissions. Internal `sqlite_*`
  tables are never addressable via `/items`, `/schema`, or DDL. Only `_cms_*` system tables are
  addressable via `/items` and `/schema` (subject to RBAC), never via DDL.
- At most one primary key column per table. Duplicate column names → `400`. Duplicate table →
  `409 CONFLICT`. Dropping a column that SQLite cannot drop → `400 VALIDATION`. Table names are
  resolved case-insensitively to the canonical stored name.
- Spec validation (before any DDL is executed): `indexes` must be an array if present (`null` is
  treated as absent, any other non-array → `400 VALIDATION`). Duplicate index names within a
  spec (case-insensitive, including generated defaults) → `400`. Every index column must exist in
  the spec's `columns` (case-insensitive) → otherwise `400`, numeric defaults must be finite.
- Omitted index names default to `<table>_<col1>_<col2>_idx`, deterministically truncated to
  ≤ 63 characters (prefix + short hash when the readable name is too long). Index names are
  **schema-global**: a collision with any existing index on another table (case-insensitive)
  → `409 CONFLICT` in `createTable`, `createIndex`, and `ensureSchema` (`CREATE INDEX IF NOT
  EXISTS` is not relied on to hide collisions). Creating an equivalent full index on the same
  table → `409 CONFLICT`.
- `ensureSchema` never drops or alters existing columns, new `notNull` columns require a
  constant `default`. Duplicate table specs within one call → `400 VALIDATION`, SQLite failures
  are mapped to `400 VALIDATION` (keeping the `cannot auto-migrate ...` message). Equivalent full
  indexes are matched by uniqueness + column set. Partial indexes never satisfy a full unique
  spec. Generated columns are introspected via `table_xinfo`, and expression indexes are omitted
  from introspected schemas.
- If `createTable` fails mid-flight, it best-effort drops the newly created table, bumps its
  version, and invalidates its schema/list caches before surfacing `400 VALIDATION`.
- Every DDL change bumps the table's cache version and invalidates its schema cache entry.
  Versions and schema-cache keys are case-insensitive (DDL on `_CMS_USERS` invalidates
  `_cms_users`).

Example:

```json
POST /admin/api/tables
{
  "name": "posts",
  "columns": [
    { "name": "id", "type": "INTEGER", "primaryKey": true, "autoIncrement": true },
    { "name": "title", "type": "TEXT", "notNull": true },
    { "name": "body", "type": "TEXT" },
    { "name": "published", "type": "BOOLEAN", "default": false },
    { "name": "created_at", "type": "DATETIME", "default": "CURRENT_TIMESTAMP" }
  ],
  "indexes": [{ "columns": ["published"] }]
}
```

### 3.7 Programmatic API (`Cms` and `CmsClient`)

```ts
const cms = createCms<E>(configOrResolver);

cms.fetch(req, env, opts?: { caller?: Caller }): Promise<Response | null>;
cms.connect(env, caller?: Caller): Promise<CmsClient>;
cms.admin(env): Promise<CmsClient>;
cms.as(env, role: string): Promise<CmsClient>;
cms.asUser(env, username: string): Promise<CmsClient>;
cms.migrate(env): Promise<void>;     // system migration only, no lifecycle.startup event
cms.ensureStarted(env): Promise<void>; // full startup (system migration + lifecycle.startup)
```

Caller helpers (every call goes through the same RowsService/RBAC/hooks/cache pipeline as HTTP):

| Call | Caller produced |
|---|---|
| `cms.connect(env)` | Anonymous (`username: null`, `role: ''`, `system: false`, `panel: false`) with the public role's permissions. |
| `cms.connect(env, caller)` | Exactly the `Caller` you pass. |
| `cms.admin(env)` | `{ username: null, role: adminRole, system: true, panel, permissions }` from `accessFor(adminRole)` (seeded `panel: true`). |
| `cms.as(env, role)` | `{ username: null, role, system: true, panel, permissions }` from `accessFor(role)`. |
| `cms.asUser(env, username)` | Looks up the user (`404` if missing), `{ username, role, system: false, panel, permissions }` from `accessFor(role)`. |
| `cms.fetch(req, env, { caller })` | Skips cookie/`auth.authenticate` resolution and uses `caller` as-is. |

Hook authors can distinguish trusted internal callers via `caller.system`, `cms.asUser`
produces `system: false` with `username` set, just like a logged-in cookie session.

`CmsClient`:

```ts
type CmsClient = {
  caller: Caller;
  query(table: string, query: SelectQuery): Promise<Row[]>; // structured query, filter is a FilterExpr AST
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
  schema(): Promise<TableSchema[]>; // visible tables, hidden columns stripped
  files: {
    head(key: string): Promise<BlobMeta | null>;
    get(key: string, opts?: { range?: { offset: number; length: number } }): Promise<BlobObject | null>;
    put(
      key: string,
      body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
      meta?: { contentType?: string; custom?: Record<string, string> },
    ): Promise<BlobMeta>;
    delete(key: string): Promise<boolean>;
    list(dir: string, opts?: { cursor?: string; limit?: number }): Promise<{ entries: FileEntry[]; cursor: string | null }>;
  };
  sql: SqlDriver; // trusted raw driver escape hatch (bypasses RBAC/hooks/cache, use for app-owned SQL only)
};

type RowQueryInput = {
  filter?: string;      // same syntax as the HTTP ?filter= parameter
  select?: string[];
  sort?: SortSpec[];    // [{ column, direction: 'asc' | 'desc' }]
  limit?: number;
  offset?: number;
  aggregates?: Array<'count'>; // list({ aggregates: ['count'] }) -> meta.aggregates.count
};
```

`list()` accepts the string filter syntax and applies the same defaults/clamps as HTTP.
With `aggregates: ['count']`, the result includes `meta.aggregates.count` (the total matching
rows ignoring `select`/pagination), other/duplicate aggregate entries are rejected with `400
VALIDATION`, and responses without aggregates omit the `aggregates` key. `query()` takes an
already-structured `SelectQuery` (`filter: FilterExpr | null`, `select: string[] | null`,
`sort: SortSpec[]`, `limit`, `offset`). A `null`/`undefined`/non-plain-object `query`
(including an array) is rejected with `400 VALIDATION` instead of a `TypeError`.

`CmsClient.files.list(dir, { limit })` follows the file service rules: default `200`. Non-finite
`limit` → `400 VALIDATION`. Fractional values are truncated. The result is clamped to `1..1000`.
`CmsClient` exposes `files.head/get/put/delete/list` unchanged, file move (`POST /files/move`,
object and folder modes), batch delete (`POST /files/delete`, keys and prefix modes), conditional
PUT headers, and `includeHidden=1` listings are HTTP routes (and `FileService` supports `move`,
`movePrefix`, `deleteKeys`, `deletePrefix`, and `includeHidden` internally). `CmsClient.sql` is a
trusted raw driver escape hatch for app-owned SQL: it bypasses RBAC, hooks, and caches (and is not
a sandbox for untrusted input).

```ts
const admin = await cms.admin(env);
await admin.create('posts', { title: 'Hello', body: 'World', published: true });
const { data, meta } = await admin.list('posts', {
  filter: "published == true && title ~ 'hello'",
  sort: [{ column: 'created_at', direction: 'desc' }],
  limit: 20,
  aggregates: ['count'],
});
// meta.aggregates?.count is the total matching rows (ignores limit/offset)
const file = await admin.files.put('media/hello.txt', new TextEncoder().encode('hi'), {
  contentType: 'text/plain',
});
```

---

## 4. Users, roles, and permissions

Users and roles live in ordinary system tables managed through `/items`:

```sql
_cms_roles(
  name TEXT NOT NULL PRIMARY KEY,          -- '' is the public role
  panel_access INTEGER NOT NULL DEFAULT 0, -- 1 = may open the admin panel UI
  table_permissions TEXT,                  -- JSON text or NULL
  folder_permissions TEXT                  -- JSON text or NULL
)
_cms_users(
  username TEXT NOT NULL PRIMARY KEY COLLATE NOCASE,
  email TEXT UNIQUE COLLATE NOCASE,        -- NULL when absent (never '')
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',           -- references _cms_roles.name by convention
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
)
```

There is **no separate admin flag** and no admin bypass. A role is "admin" when its table and
folder permission maps contain `"*": ["read", "write", "delete"]`, `*` covers system tables too.
The role named by `adminRole` (default `admin`) is seeded that way with `panel_access = 1`,
but there is **no lockout guard**: its permissions may be edited or stripped and the last admin
user may be deleted (both guards were removed by design). See §4.4 for recovery.

`panel_access` is an explicit per-role flag for the admin panel UI (§11.1), separate from the
permission JSON. It is seeded as `1` for `adminRole` and `0` for the public role `''`, and the
public role can never be given `panel_access = 1` (`400 VALIDATION`). The flag only controls
whether the panel shell renders. It grants **no** table/folder data access, and API endpoints
remain RBAC-authoritative regardless of the flag.

### 4.1 Permission JSON

Both `table_permissions` and `folder_permissions` use the same shape and unified actions
`read | write | delete`:

```json
{
  "posts": ["read", "write"],
  "*": ["read"]
}
```

```json
{
  "media/public/": ["read"],
  "media/": ["read", "write", "delete"],
  "*": ["read"]
}
```

- **Tables**: matching is **case-insensitive** (SQLite identifiers): a matching explicit table
  key wins over `*`, even when its action list is empty (`"SECRETS": []` shadows `"secrets": []`
  and blocks `*` for table `secrets`). Otherwise `*` applies. No match = denied.
- **Folders**: keys are **case-sensitive** R2 prefixes. A rule matches when the object key
  starts with the prefix, `*` matches everything. The **longest matching prefix wins** (more
  specific rule overrides broader ones, granting or withholding). No match = denied.
- Malformed JSON / null / wrong types fail closed (empty permissions). Unknown actions and
  non-array entries are dropped. On write, the system hooks canonicalize objects or JSON
  strings into normalized JSON text. Invalid input → `400 VALIDATION`.
- `"*"` is the only wildcard. There is no implicit admin bypass anywhere.

### 4.2 Managing users via `/items/_cms_users`

All rules below apply identically under any casing (`_CMS_USERS` is the same table as
`_cms_users`), role references are validated against `_cms_roles`.

- `password` is a **virtual write field**: include `"password": "at-least-8-chars"` on
  `POST`/`PATCH`. The built-in system hook validates it (≥ 8 chars) and stores a PBKDF2 hash
  in `password_hash`.
- `password_hash` is never exposed: it is absent from `/schema`, cannot be `select`ed,
  sorted, or filtered on (each → `400 VALIDATION`), is rejected in request bodies, and is
  stripped from every returned row. A default `select` (no `select` param) is rewritten to
  `username, email, role, created_at` so the hash is not even fetched or cached.
- `username` is required on insert, matches `^[A-Za-z0-9_.-]{1,64}$` (exact `"."` and `".."` are rejected).
- `email`: valid address or `null`, where `""` is normalized to `null`, and unique (case-insensitive).
- `role`: must exist in `_cms_roles` (else `400 VALIDATION`). If omitted on insert, defaults
  to `''` (public role) when that role row exists.
- There is no last-admin deletion guard: deleting the last user whose role is `adminRole`
  is allowed by design (recovery via §4.4).

```http
POST /admin/api/items/_cms_users
{ "username": "alice", "email": "alice@example.com", "role": "editor", "password": "correct horse" }

PATCH /admin/api/items/_cms_users/alice
{ "role": "admin" }

PATCH /admin/api/items/_cms_users/alice
{ "password": "new password here" }

GET /admin/api/items/_cms_users?select=username,email,role&sort=username
```

### 4.3 Managing roles via `/items/_cms_roles`

```http
POST /admin/api/items/_cms_roles
{
  "name": "editor",
  "table_permissions": { "posts": ["read", "write"], "*": ["read"] },
  "folder_permissions": { "media/public/": ["read"] }
}
```

- Role names: `''` (public) or `^[A-Za-z0-9_.-]{1,64}$` (exact `"."` and `".."` are rejected). `table_permissions` /
  `folder_permissions` may be sent as a JSON object or as a JSON string. Both are validated
  and stored as canonical JSON text.
- `panel_access` accepts boolean `true`/`false`, numbers `0`/`1`, or strings `'0'`/`'1'` and is
  canonicalized to `0`/`1`. Any other value → `400 VALIDATION`. Omitted on insert → DB default
  `0`. Setting `panel_access = 1` on the public role `''` → `400 VALIDATION` (on insert or
  update).
- Read/patch the public role using `~` as its primary key:
  `PATCH /admin/api/items/_cms_roles/~` with `{ "table_permissions": { "posts": ["read"] } }`.
- Delete guards (`409 CONFLICT`): cannot delete `''` or `adminRole`, cannot delete a role
  referenced by any `_cms_users` row.
- Permission JSON validation/canonicalization applies on insert/update (objects or strings,
  invalid JSON/shapes → `400 VALIDATION`, unknown actions dropped). Role names match `''` or
  `^[A-Za-z0-9_.-]{1,64}$`.
- **No admin lockout guard** (removed by design): `adminRole` permissions and `panel_access`
  may be freely updated, including stripping. `table_permissions` / `folder_permissions`
  writes still validate/canonicalize JSON and `panel_access` still validates. Recovery is in
  §4.4.
- Role writes via `/items/_cms_roles` (any casing) bump the `_cms_roles` version, which
  invalidates the in-isolate role access cache immediately, so a `panel_access` toggle is
  reflected in `/auth/me` for existing cookies on the next request in that isolate
  (cross-isolate within `permissionsCache.ttlMs`).

### 4.4 Default-admin recovery (no lockout guard)

The engine deliberately does not block stripping `adminRole` permissions or deleting the last
admin user. If the host needs a guaranteed admin, ensure one in a `lifecycle.startup` hook
(system migration has already created `_cms_roles` / `_cms_users` before the event runs) using
`hashPassword` from `@ikan/cms` and `ctx.input.sql`. Define hooks inside the config resolver so
they can close over `env` (Worker bindings and secrets):

```ts
import { createCms, hashPassword } from '@ikan/cms';
import { d1Driver, r2Store } from '@ikan/cms/cloudflare';

const cms = createCms<Env>((env) => ({
  basePath: env.CMS_BASE_PATH ?? '/admin',
  adminRole: env.CMS_ADMIN_ROLE ?? 'admin',
  sessionTtlSec: 4 * 60 * 60,
  secret: env.CMS_SECRET,
  sql: d1Driver(env.DB),
  blob: r2Store(env.MEDIA),
  hooks: [
    {
      event: 'lifecycle.startup',
      async before(ctx) {
        const { sql, config } = ctx.input;
        const role = config.adminRole ?? 'admin';
        const wildcard = JSON.stringify({ '*': ['read', 'write', 'delete'] });

        // Repair the admin role's wildcard permissions and panel access (upsert). Use
        // INSERT OR IGNORE instead if you only want to create the role when absent and
        // preserve later edits (including panel_access).
        await sql.run(
          `INSERT INTO _cms_roles (name, panel_access, table_permissions, folder_permissions)
           VALUES (?, 1, ?, ?)
           ON CONFLICT(name) DO UPDATE SET
             panel_access = 1,
             table_permissions = excluded.table_permissions,
             folder_permissions = excluded.folder_permissions`,
          [role, wildcard, wildcard],
        );

        // Ensure a known admin user. Read the password from a Worker secret (`env` is
        // captured by the resolver closure); never hardcode a real production password.
        // The upsert repairs role/password for an existing username; use `INSERT OR IGNORE`
        // if you only want to create the account when it is missing.
        if (env.CMS_ADMIN_PASSWORD === undefined) {
          throw new Error('CMS_ADMIN_PASSWORD secret is required');
        }
        const passwordHash = await hashPassword(env.CMS_ADMIN_PASSWORD);
        await sql.run(
          `INSERT INTO _cms_users (username, email, password_hash, role)
           VALUES (?, NULL, ?, ?)
           ON CONFLICT(username) DO UPDATE SET
             role = excluded.role,
             password_hash = excluded.password_hash`,
          ['admin', passwordHash, role],
        );
      },
    },
  ],
}));
```

Notes:

- `_cms_users` columns are `username`, `email` (nullable, unique), `password_hash`, `role`,
  `created_at` (defaults to `CURRENT_TIMESTAMP`). `role` must name an existing `_cms_roles` row
  (the admin role exists from system migration). Repairing panel access also requires
  `panel_access = 1` on that role (included in the upsert above).
- Admin password reset is a normal user `PATCH` with the virtual `password` field (§4.2).
  There is no email-based forgot/reset-password flow.
- `ctx.input.sql` is the trusted raw driver escape hatch: it bypasses RBAC, hooks, and caches.
  Running this in a `lifecycle.startup` `before` hook before any request is served is safe.
  Edits made later directly via SQL are subject to the normal TTL-based cache staleness (§9).
  A `lifecycle.startup` throw triggers `error` hooks and resets the gate so the next request
  retries.
- Alternatively set `seedAdminUser: { username, password }` in config. It seeds that user with
  `role = adminRole` only when `_cms_users` is empty during `migrate()`.
- Never hardcode a real production password in source, read it from a secret/env var.

---

## 5. Query language (`filter`, `select`, `sort`, `limit`, `offset`, `aggregate`)

Used by `GET /items/:table?filter=...` and `CmsClient.list({ filter })`.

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
```

- Operators: `== != < <= > >= ~ && || ! ( )`.
- Strings may use single or double quotes, double the quote character to include it (`'it''s'`).
- `null`, `true`, `false` are case-insensitive keywords. `x == null` / `x != null` test for
  NULL, `true`/`false` bind as `1`/`0`.
- `~` is a **case-insensitive substring match** on the column value (`instr(lower(col), lower(?)) > 0`).
- Precedence: `!` tightest, then `&&`, then `||` (left-associative). Comparisons are
  non-associative. A bare literal is not a valid filter.
- Column names are case-insensitive and resolved against the introspected schema. Unknown
  columns → `400 VALIDATION`. Values are always bound as SQL parameters.
- No joins, subqueries, `IN`, or `LIKE`. Each comparison is `column op literal`.
- **Complexity limits** (parse + validation, `400 VALIDATION` when exceeded): at most **4096
  tokens**, nesting **depth 100**, and **2000 AST nodes**. Limits also apply to structured
  `FilterExpr` ASTs supplied programmatically.
- Numeric literals must be finite, overflow/huge numbers (e.g. hundreds of digits → `Infinity`)
  are rejected with `400 VALIDATION` (`filter: number out of range`). The grammar has no
  exponent form.
- Generated columns can appear in `filter`/`select`/`sort`. Unknown columns are rejected `400`
  and column names resolve case-insensitively.

Query parameters:

| Param | Syntax | Notes |
|---|---|---|
| `filter` | filter expression | Omitting or empty = no WHERE. |
| `select` | `col1,col2` | Trimmed comma-separated list. Empty = all columns. |
| `sort` | `col,-other` | Comma-separated, leading `-` means descending. |
| `limit` | integer ≥ 0 | Default `50`, clamped to `maxLimit` (`200`). |
| `offset` | integer ≥ 0 | Default `0`. |
| `aggregate` | `count` (comma-separated tokens, currently only `count`) | Optional. When present adds `meta.aggregates.count`: total rows matching the effective `filter` (ignores `select`/`sort`/`limit`/`offset`, shares the `rows.select` before-hook filter and cache invalidation). Absent/empty → no `meta.aggregates`. Unknown or duplicate tokens → `400 VALIDATION`. |

`aggregate=count` is the supported row-total primitive: it runs alongside the page query,
respects RBAC `read` and the `rows.select` before-hook filter, costs one extra cached count
query, and the page cache/aggregate cache are both keyed by the table version so writes and DDL
invalidate them. Offset past the last row still returns the true total with `data: []`.
`after` hooks receive rows only; they do not change `meta.aggregates.count`.

Unknown query parameters are ignored. Remember to URL-encode the `filter` value:

```ts
const params = new URLSearchParams({
  filter: "(published == true && title ~ 'cms') || author == 'me'",
  select: 'id,title,created_at',
  sort: '-created_at,title',
  limit: '25',
  offset: '0',
  aggregate: 'count', // response meta: { limit, offset, aggregates: { count } }
});
const res = await fetch(`/admin/api/items/posts?${params}`);
```

More filter examples:

```
title != null
views >= 100 && !(status == 'draft')
(role == 'admin' || role == 'editor') && username ~ 'ali'
price < 9.99 && in_stock == true
```

---

## 6. Auth, sessions, and password storage

- **Password hashing**: PBKDF2-SHA256 via WebCrypto, 100,000 iterations, 16-byte random salt,
  32-byte derived key. Stored format:
  `pbkdf2-sha256$100000$<saltBase64Url>$<hashBase64Url>`. Verification is constant-time, and
  malformed stored hashes verify as `false`. `hashPassword(password)` is exported from
  `@ikan/cms` for startup/maintenance code.
- **Required secret**: `secret` must be a non-empty string. Missing/empty fails fast with a
  plain `Error` at wiring/startup (first `fetch`/`connect`/... call), rather than a 500 on login.
- **Stateless session cookie**: `cms_session` =
  `base64url(JSON({ v: 1, u: username, r: role, exp: unixSeconds }))` + `.` +
  `base64url(HMAC-SHA256(payloadPart, secret))`.
  - TTL is absolute from login (`exp = now + sessionTtlSec`), default `4h` (`14400`s). There is
    no sliding refresh.
  - Tampered, malformed, or expired tokens resolve to the anonymous caller (with the public
    role `''` permissions), so public resources remain accessible.
- **Role snapshot at login**: the cookie stores `u` and `r`. On each request, the caller is
  `{ username: u, role: r, system: false, panel, permissions }` where `panel` and
  `permissions` come from `accessFor(r)` (the role's explicit `panel_access` flag and parsed
  permission map).
  - Changing a user's `role` takes effect at the user's **next login or session expiry**.
    Existing cookies keep the old `r`.
  - Editing a role's `panel_access`, `table_permissions`, or `folder_permissions` **is** picked
    up sooner: in-isolate writes through `/items/_cms_roles` invalidate the role access cache
    immediately via a version bump (so `/auth/me` for an existing cookie reflects a
    `panel_access` toggle on the next request), out-of-band SQL edits converge within
    `permissionsCache.ttlMs` (default 60s) and only affect requests that resolve that role.
  - Deleting a user does not revoke an existing cookie before its `exp`. They remain logged
    in as that username/role snapshot until expiry.
- **Panel access flag**: `panel_access` controls only whether the admin panel UI shell renders
  (§11.1). It is not an authorization grant: API routes still require the role's table/folder
  permissions, and `/auth/password` still checks the current password. A role with
  `panel_access = 1` and no data permissions can sign in to the panel but sees only the
  "Nothing accessible for your role" state (and can change its own password / log out).
- **Logout** clears the cookie with the same `Secure` decision as login (`Secure` iff the
  request URL is `https:`). Because sessions are stateless there is no revocation list. A
  copied token stays valid until `exp`. Rotate `secret` to invalidate every session.
- **`auth.authenticate` hooks** can replace or augment cookie resolution (see §7). A `before`
  hook sets `ctx.input.caller` to a `Caller` (short-circuit success) or `null` (short-circuit
  anonymous); leaving it `undefined` falls through to cookie/anonymous resolution. An `after`
  hook may replace `ctx.result` (`Caller | null`). Inside `fetch`, an `HttpError` thrown by an
  `auth.authenticate` hook (or during caller resolution) becomes the normal JSON error
  envelope, non-`HttpError` failures become `500 INTERNAL` (`"Internal error"`). `fetch` rejects
  only on wiring/config errors and startup-gate failures.
- **Built-in system-table rules** (hooks on `/items/_cms_users` and `/items/_cms_roles`,
  table-name matching is case-insensitive, so `_CMS_USERS` behaves identically):
  - Cannot delete the public role `''` or `adminRole` (`409 CONFLICT`).
  - Cannot delete a role referenced by any user (`409 CONFLICT`).
  - Permission JSON (`table_permissions` / `folder_permissions`) is validated and canonicalized
    on write. Invalid JSON/shape → `400`.
  - `panel_access` accepts `0`/`1`/boolean (and string `'0'`/`'1'`) and is stored as `0`/`1`.
    Invalid values → `400`, setting it to `1` on the public role `''` → `400`.
  - `role` on users must exist in `_cms_roles` (`400` on unknown role). The final
    `auth.login` result role (after user `after` hooks mutate `ctx.result.role`) is validated
    by a built-in system `after` hook. User-creation policy (e.g. default role for new
    accounts) is a `rows.insert` `before` hook matched on `_cms_users` (§7).
  - `password_hash` is never returned, selectable, sortable, filterable, or accepted in values.
    `password` is a virtual write field (≥ 8 chars) hashed into `password_hash`.
  - **No lockout guards**: deleting the last user whose role is `adminRole` and stripping
    `adminRole` wildcard permissions / `panel_access` are both allowed by design. Recovery is a
    `lifecycle.startup` hook using `hashPassword` + `ctx.input.sql` (§4.4) or `seedAdminUser`
    when `_cms_users` is empty.
  - **No self-service reset**: there is no forgot-password endpoint, reset token, or mailer
    hook. Users change their own password via `POST /auth/password`, admins reset a password by
    `PATCH /items/_cms_users/:username` with `{ "password": "..." }`.

---

## 7. Hooks

`CmsConfig.hooks` is an array of event-based hooks:

```ts
type HookEvent =
  | 'auth.authenticate' | 'auth.login' | 'auth.logout' | 'auth.password'
  | 'rows.select' | 'rows.insert' | 'rows.update' | 'rows.delete'
  | 'files.read' | 'files.list' | 'files.write' | 'files.delete' | 'files.move'
  | 'schema.createTable' | 'schema.dropTable' | 'schema.addColumn'
  | 'schema.dropColumn' | 'schema.createIndex' | 'schema.dropIndex'
  | 'lifecycle.startup';

type HookDomain = 'auth' | 'rows' | 'files' | 'schema' | 'lifecycle';
type HookEventPattern = HookEvent | `${HookDomain}.*` | '*';

type CallCtx = {
  caller: Caller;
  request?: Request;
  skipHooks?: boolean; // default false
};

type HookFor<P extends HookEventPattern> = {
  event: P;
  match?: (ctx: MatchCtx) => boolean; // sync, read-only snapshot, evaluated once
  before?: (ctx: BeforeCtx) => Promise<void> | void;
  after?: (ctx: AfterCtx) => Promise<void> | void;
  error?: (ctx: ErrorCtx) => Promise<void> | void;
};
type Hook = /* discriminated union of exact events, `<domain>.*`, and `*` */;
```

- **Patterns**: exact event names, known-domain wildcards (`auth.*`, `rows.*`, `files.*`,
  `schema.*`, `lifecycle.*`), or `*`. No suffix or arbitrary globs, and patterns do not assign
  priority. Invalid patterns or non-function `match`/phase fields fail fast with a plain `Error`
  when the wiring is created. All matching hooks run in registration order.
- **Contexts**: `ctx.event` is the event literal; `ctx.input` is the mutable event input;
  `ctx.caller` / `ctx.request` are present where the event catalog has them. Domain wildcards
  produce a union context discriminated by `ctx.event`; fields common to the domain (e.g.
  `ctx.input.table` for `rows.*`) are directly usable. `match` receives a read-only snapshot
  (`{ event, input, ...meta }`) with no service handles.
- **Service handles**: every `before`/`after`/`error` context exposes the live service
  instances: `ctx.rows` (`RowsService`), `ctx.files` (`FileService`), and `ctx.schema`
  (`SchemaService`). There is no wrapper/facade API and no options-bag type: hooks call
  services explicitly with a `CallCtx`.

```ts
// Example: nested service call from a hook with an explicit CallCtx.
await ctx.rows.insert(
  'audit_log',
  { action: 'files.write', actor: ctx.caller.username ?? 'anonymous', detail: ctx.result.key },
  { caller: ctx.caller, request: ctx.request, skipHooks: true },
);
```

- **`skipHooks: true`** suppresses all hook dispatch (built-in system hooks and user hooks) for
  that nested service call. RBAC, structural validation, schema lookup, cache updates, and
  version bumps still run. Omitting `skipHooks` keeps normal hook dispatch, so avoid unbounded
  recursion with `skipHooks: true` or a `match` guard. To act as a different caller, construct
  `CallCtx.caller` explicitly with that `Caller`.
- **`CmsClient`** (`cms.connect` / `admin` / `as` / `asUser`) remains the caller-bound
  convenience API for worker code; hooks use the service handles with explicit `CallCtx`.

### 7.1 Config placement and ordering

- Because the config resolver receives `env`, define hook objects **inside**
  `createCms((env) => ({ ... hooks: [...] }))` so they can close over Worker bindings and
  secrets (for example `env.CMS_SERVICE_TOKEN` or `env.CMS_ADMIN_PASSWORD`). Hooks are plain
  worker code (trusted): the framework does not freeze or re-authorize input fields after
  `before` mutations.
- Hooks apply to **all** callers, including `cms.admin` / `cms.as` / `cms.asUser` /
  `cms.connect` / `fetch({ caller })`; use `ctx.caller.system` / `ctx.caller.username` to scope
  logic. A role with `panel_access = 1` does not bypass hooks; hooks apply equally to panel
  requests.
- Built-in system hooks are registered before user hooks. `before` phases run **forward**:
  system hooks then user hooks in registration order; later `before` hooks see earlier
  mutations. `after` and `error` phases run **reverse**: user hooks in reverse registration
  order, then system hooks in reverse order. Exact and wildcard patterns follow the same
  ordering rules.
- Plugin hooks registered with `api.hook` inside a plugin `setup` are appended after
  `config.hooks` in plugin registration order (`config.plugins` order, then `api.hook` call
  order inside each plugin) and are validated by the same hook registry (§15).
  `panel.order` never affects hook order.
- `match` is synchronous and evaluated once per hook against a read-only pre-operation
  snapshot; a thrown `match` propagates before any phase runs, and the matched set is not
  re-evaluated after `before` mutations.
- `before` mutates `ctx.input` and may throw `HttpError` to deny (the operation does not run,
  `after` does not run, `error` hooks do run). All phases are sequential/awaited.
- The operation runs with the final mutated input; structural validation and schema/path/spec
  resolution use final input. Retargeting in `before` is trusted and RBAC is **not** re-run for
  the retargeted table/path/spec after the initial authorization.
- `after` hooks run on the resolved operation result (including `null`/`false` resolved
  results) in reverse order and return `void`; they mutate `ctx.result` in place, and later
  `after` hooks see earlier mutations. A throw in `after` skips remaining `after` hooks,
  triggers `error` hooks, and fails the response, but cannot undo committed work.
- `error` hooks are observers: they run in reverse order when `before`, the operation, or
  `after` throws. Each error handler is awaited in a try/catch and its own errors are swallowed.
  `ctx.error` and `ctx.phase` (`'before' | 'operation' | 'after'`) describe the failure;
  `ctx.result` is present when `phase === 'after'`. The original error always propagates
  unchanged; mutating `ctx.error`/`ctx.result` in an error hook does not alter it.

### 7.2 Event catalog

**Auth events**

| Event | Meta | Input | Result |
|---|---|---|---|
| `auth.authenticate` | `{ request }` (no caller yet) | `{ caller?: Caller \| null }` short-circuit | `Caller \| null` |
| `auth.login` | `{ request?; caller? }` (pre-login requester) | `{ identifier }` | `{ user: UserRow; role: string }` |
| `auth.logout` | `{ caller; request? }` | `{}` | `void` |
| `auth.password` | `{ caller?; request? }` | `{ username; newPassword }` | `void` |

- `auth.authenticate` is dispatched before cookie/anonymous resolution. A `before` hook that
  sets `ctx.input.caller` to a `Caller` short-circuits success; `null` short-circuits anonymous
  (public role `''` permissions); leaving it `undefined` resolves the `cms_session` cookie or
  anonymous. An `after` hook may replace `ctx.result` (`Caller | null`); a final `null` is
  finalized to anonymous. Explicit `fetch(req, env, { caller })` / programmatic callers bypass
  this event.
- `auth.login`: the password is never exposed in the hook context. `ctx.input.identifier` is
  mutable and the operation uses the final identifier. Bad credentials throw
  `HttpError(401, 'UNAUTHENTICATED', 'Invalid credentials')` inside the operation, so `error`
  hooks observe failed logins. The success result is mutable: `after` may adjust
  `ctx.result.role` and/or `ctx.result.user`. A built-in system `after` hook validates that the
  final `result.role` is a string and exists in `_cms_roles` (`400 VALIDATION`).
- `auth.logout` is dispatched around cookie clearing in `POST /auth/logout`; `before` may deny,
  and `after` cannot alter response headers via its result.
- `auth.password`: `AuthSystem.changePassword(username, currentPassword, newPassword, ctx)`
  takes `CallCtx` explicitly (the route passes caller/request). The current password is never
  exposed in the context; `ctx.input.username` and `ctx.input.newPassword` are mutable and the
  operation uses the final values. Current-password verification uses the route-supplied
  `currentPassword`. An `after` throw fails the response but cannot undo the already-updated
  password.

**Row events** (meta: `{ caller; request? }`)

| Event | Input | Result |
|---|---|---|
| `rows.select` | `{ table; query: SelectQuery }` | `Row[]` |
| `rows.insert` | `{ table; values: Row }` | `Row` |
| `rows.update` | `{ table; pk; values: Row }` | `Row \| null` |
| `rows.delete` | `{ table; pk }` | `boolean` |

- Dispatch happens inside `RowsService` after the initial schema lookup and table RBAC check
  on the requested table. All input fields are mutable, including `table`, `pk`, `values`, and
  `query`. If `before` retargets the table, the operation re-resolves the schema for the final
  table, validates/compiles with final input, and uses the final canonical table name for cache
  keys and version bumps; retargeting is trusted and not re-authorized.
- `rows.select` covers query, list, get, item GET, and aggregate selects. An aggregate request
  emits one `rows.select` event: `before` changes affect both rows and aggregates; `after`
  changes affect rows only, not `meta.aggregates.count`.
- The query cache stores rows **before** `after` hooks. When any matched hook has an `after`
  phase, rows are deep-cloned before `after` so hooks never mutate cached entries; otherwise no
  clone occurs.
- Driver constraint errors are mapped inside the operation (`UNIQUE` → `409 CONFLICT`,
  `NOT NULL` → `400 VALIDATION`) before `error` hooks run.
- Writes bump table versions before `after` hooks. An `after` throw fails the response but
  cannot undo committed work. Resolved `rows.update => null` and `rows.delete => false` are not
  errors: `after` runs with that result and `error` does not run; a route-level 404 after that
  is outside hooks.

**File events** (meta: `{ caller; request? }`)

| Event | Input | Result |
|---|---|---|
| `files.read` | `{ key; kind: 'head' \| 'get'; range?: { offset; length } }` | `BlobMeta \| BlobObject \| null` |
| `files.list` | `{ prefix; cursor?; limit?; includeHidden? }` | `{ entries: FileEntry[]; cursor: string \| null }` |
| `files.write` | `{ key; meta: { contentType?; custom? } }` | `BlobMeta` |
| `files.delete` | `{ key }` | `boolean` |
| `files.move` | `{ from; to; overwrite? }` | `BlobMeta` |

- Dispatch happens after initial path normalization/validation and folder RBAC on the requested
  path, before the blob operation. If `before` mutates `key`/`from`/`to`/`prefix`, final paths
  are structurally normalized/validated before the blob operation; folder RBAC is not re-run
  for trusted hook retargeting.
- The request body stream is not exposed to `files.write` hooks. Conditional `PUT`
  preconditions run inside the operation after `before` hooks, so `412 PRECONDITION_FAILED`
  failures are visible to `error` hooks.
- Batch operations (`FileService.deleteKeys`, `deletePrefix`, `movePrefix`) emit one event
  occurrence per key/plan:
  1. Normalize paths and run initial per-key RBAC preflight.
  2. Prepare every event occurrence and run **all** `before` phases before any mutation.
  3. Normalize/validate final mutated paths and perform conflict preflight on final
     destinations.
  4. Execute sequentially; for each item run the operation plus `after` / `error`.
  - A preflight `before` throw aborts the whole batch with no writes (the failing item's
    `error` hooks run).
  - A per-item `after` throw is recorded as that item's failed entry (committed work cannot be
    undone).
  - Resolved `files.delete => false` and `files.read => null` run `after` with that value, not
    `error`. Route-level 404/416 responses after the service resolves are outside hook error
    phases.

**Schema events** (meta: `{ caller; request? }`)

| Event | Input | Result | RBAC before hooks |
|---|---|---|---|
| `schema.createTable` | `{ spec: TableSpec }` | `TableSchema` | `write` on requested `spec.name` |
| `schema.dropTable` | `{ table }` | `void` | `delete` on requested table |
| `schema.addColumn` | `{ table; column: ColumnSpec }` | `TableSchema` | `write` on requested table |
| `schema.dropColumn` | `{ table; column }` | `TableSchema` | `delete` on requested table |
| `schema.createIndex` | `{ table; index: IndexSpec }` | `TableSchema` | `write` on requested table |
| `schema.dropIndex` | `{ table; index }` | `TableSchema` | `delete` on requested table |

- DDL mutation methods live on `SchemaService` and take a required `CallCtx`:

```ts
createTable(spec: TableSpec, ctx: CallCtx): Promise<TableSchema>;
dropTable(name: string, ctx: CallCtx): Promise<void>;
addColumn(table: string, column: ColumnSpec, ctx: CallCtx): Promise<TableSchema>;
dropColumn(table: string, column: string, ctx: CallCtx): Promise<TableSchema>;
createIndex(table: string, index: IndexSpec, ctx: CallCtx): Promise<TableSchema>;
dropIndex(table: string, index: string, ctx: CallCtx): Promise<TableSchema>;
```

- `SchemaService` owns both DDL RBAC and hook dispatch. Initial identifier/system-table
  validation and RBAC run before hook dispatch. All input is mutable; `before` may retarget
  table/spec/column/index. Final structural validation (identifier syntax, system-table
  restrictions, spec normalization) runs on final input; RBAC is not re-run for hook
  retargeting. `createTable` best-effort rollback completes before throwing so `error` hooks
  observe failure after rollback.
- HTTP `/tables` routes parse bodies and call `SchemaService` with `CallCtx`; DDL RBAC is not
  duplicated in the routes. `ensureSchema(specs)` is system-level startup/auto-migration with
  no `CallCtx`, no RBAC, and no `schema.*` events.

**Lifecycle event**

| Event | Base meta | Input | Result |
|---|---|---|---|
| `lifecycle.startup` | none | `StartupCtx` = `{ sql; blob; config; ensureSchema }` | `void` |

- The startup gate runs system migration first, then dispatches `lifecycle.startup`. `before`
  hooks are the startup work, sequential in declaration order with one shared input object.
  `after` hooks run in reverse after all `before` hooks complete.
- A `before`/`after` throw triggers `error` hooks and rejects/resets the startup gate for retry
  (preserving memoization/retry semantics). `cms.migrate(env)` runs system migration only and
  never dispatches `lifecycle.startup`. `ensureSchema` during startup does not emit `schema.*`
  events.

### 7.3 Built-in system hooks

Built-in hooks are internal `Hook[]` values returned by `createSystemHooks({ sql, adminRole })`
and registered before user hooks. Table matching is case-insensitive (`_CMS_USERS` behaves like
`_cms_users`):

- `_cms_users`:
  - `rows.select` `before`: reject `password_hash` in select/sort/filter; rewrite
    `select: null` to the public columns.
  - `rows.select` `after`: strip `password_hash` from result rows.
  - `rows.insert` / `rows.update` `before`: username/email/role/password validation,
    virtual-password hashing, default public role behavior, `password_hash` rejection.
  - `rows.insert` / `rows.update` `after`: strip `password_hash` from returned row(s).
- `_cms_roles`:
  - `rows.insert` / `rows.update` `before`: role name validation, permission JSON
    validation/canonicalization, `panel_access` validation, public-role panel restriction.
  - `rows.delete` `before`: block deleting the public role, `adminRole`, or a role in use.
- `auth.login` `after`: validate the final `ctx.result.role` is a string and exists in
  `_cms_roles` (`400 VALIDATION`).

User-creation policy is a user hook: `rows.insert` + `match: ctx =>
ctx.input.table.toLowerCase() === '_cms_users'` + `before`. System `before` hooks run first, so
the user hook mutates values after built-in validation (trusted worker-authority model).

### 7.4 Examples

```ts
import { createCms, HttpError } from '@ikan/cms';
import type { FilterExpr } from '@ikan/cms';

const cms = createCms<Env>((env) => ({
  basePath: env.CMS_BASE_PATH ?? '/admin',
  adminRole: env.CMS_ADMIN_ROLE ?? 'admin',
  sessionTtlSec: 4 * 60 * 60,
  secret: env.CMS_SECRET,
  sql: d1Driver(env.DB),
  blob: r2Store(env.MEDIA),
  assets: panelAssets,

  // Hooks are defined inside the resolver to close over Worker env/secrets.
  hooks: [
    // Custom Bearer auth: set ctx.input.caller to accept or null to force anonymous;
    // leaving it undefined falls through to cookie resolution.
    {
      event: 'auth.authenticate',
      before(ctx) {
        const header = ctx.request.headers.get('authorization');
        if (header === null) return;
        const expected = env.CMS_SERVICE_TOKEN;
        if (expected === undefined || header !== `Bearer ${expected}`) {
          ctx.input.caller = null;
          return;
        }
        ctx.input.caller = {
          username: 'service-bot',
          role: 'service',
          system: false,
          panel: false,
          permissions: { tables: { posts: ['read'] }, folders: {} },
        };
      },
    },

    // Row-level read scope: inject an AST filter; force ownership on writes; deny a table.
    {
      event: 'rows.select',
      before(ctx) {
        if (ctx.input.table === 'secrets' && !ctx.caller.system) {
          throw new HttpError(403, 'FORBIDDEN', 'no access to secrets');
        }
        if (ctx.input.table !== 'posts' || ctx.caller.system) return;
        const owner: FilterExpr = {
          kind: 'cmp',
          column: 'owner',
          op: '==',
          value: ctx.caller.username ?? '',
        };
        ctx.input.query.filter =
          ctx.input.query.filter === null
            ? owner
            : { kind: 'and', left: ctx.input.query.filter, right: owner };
      },
    },
    {
      event: 'rows.insert',
      before(ctx) {
        if (ctx.input.table === 'posts' && !ctx.caller.system) {
          ctx.input.values.owner = ctx.caller.username ?? '';
        }
      },
    },

    // after hooks mutate ctx.result in place (rows are cloned before after when present).
    {
      event: 'rows.select',
      after(ctx) {
        if (ctx.input.table !== 'posts') return;
        for (const row of ctx.result) delete row.internal_notes;
      },
    },

    // File before hooks deny by throwing; this replaces the old catch-all file-access hook
    // with event-specific hooks (files.read/list/write/delete/move).
    {
      event: 'files.write',
      before(ctx) {
        if (ctx.input.key.endsWith('.exe')) {
          throw new HttpError(400, 'VALIDATION', 'executables are not allowed');
        }
      },
      // Nested service call with explicit CallCtx; skipHooks avoids re-entering hooks while
      // RBAC/validation/cache/version bumps still run.
      async after(ctx) {
        await ctx.rows.insert(
          'audit_log',
          { action: 'files.write', actor: ctx.caller.username ?? 'anonymous', detail: ctx.result.key },
          { caller: ctx.caller, request: ctx.request, skipHooks: true },
        );
      },
    },
    {
      event: 'files.list',
      before(ctx) {
        if (ctx.input.prefix === 'private/' && !ctx.caller.system) {
          throw new HttpError(403, 'FORBIDDEN', 'private folder');
        }
      },
    },

    // Login role override: mutate ctx.result.role in after; the built-in system after hook
    // then validates that the final role exists in _cms_roles.
    {
      event: 'auth.login',
      after(ctx) {
        if (ctx.result.user.username === 'owner') ctx.result.role = 'admin';
      },
    },

    // New-user policy (previously a dedicated config hook): rows.insert before on _cms_users.
    {
      event: 'rows.insert',
      match: (ctx) => ctx.input.table.toLowerCase() === '_cms_users',
      before(ctx) {
        if (ctx.input.values.role === undefined || ctx.input.values.role === '') {
          ctx.input.values.role = 'viewer';
        }
      },
    },

    // Startup hook with idempotent schema and seeds. System tables are already migrated;
    // ensureSchema rejects _cms_* specs and emits no schema.* hook events.
    {
      event: 'lifecycle.startup',
      async before(ctx) {
        const { ensureSchema, sql } = ctx.input;
        await ensureSchema([
          {
            name: 'posts',
            columns: [
              { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
              { name: 'title', type: 'TEXT', notNull: true },
              { name: 'body', type: 'TEXT' },
              { name: 'owner', type: 'TEXT', default: '' },
              { name: 'published', type: 'BOOLEAN', default: false },
              { name: 'created_at', type: 'DATETIME', default: 'CURRENT_TIMESTAMP' },
            ],
            indexes: [{ columns: ['published'] }, { columns: ['owner'] }],
          },
        ]);
        const rows = await sql.all<{ n: number | string }>('SELECT count(*) AS n FROM posts');
        if (Number(rows[0]?.n ?? 0) === 0) {
          await sql.run('INSERT INTO posts (title, body, owner) VALUES (?, ?, ?)', [
            'Welcome',
            'Seeded by lifecycle.startup.',
            'system',
          ]);
        }
      },
    },
  ],
}));
```

**`ensureSchema` and startup retry**: `ctx.input.ensureSchema(specs)` creates missing tables,
adds missing columns, and creates missing indexes. New columns that are `notNull` require a
constant `default` (otherwise startup fails with `cannot auto-migrate <table>.<col>: NOT NULL
column needs a constant DEFAULT`). It never drops or alters existing columns. A startup failure
rejects the request and resets the gate; the next request retries system migration and all
`lifecycle.startup` hooks. To guarantee a default admin, see the `hashPassword` +
`ctx.input.sql` recipe in §4.4. See [`examples/cloudflare-worker.ts`](./examples/cloudflare-worker.ts)
for a complete worker.

## 8. Storage model

### 8.1 User tables

Tables are plain SQLite/D1 tables with ordinary schemas. There is **no `_cms_meta` table** and
no migration bookkeeping, since the schema itself is the version. User tables (including
`sqliteX`-prefixed names) are discoverable. Only internal `sqlite_*` tables are excluded.
`_cms_*` system tables are accessible through `/items` and `/schema` subject to RBAC, `sqlite_*`
tables are not addressable via `/items`, `/schema`, or DDL. Use the DDL endpoints or a
`lifecycle.startup` hook + `ctx.input.ensureSchema` to define user structure.

Table identity is **canonical and case-insensitive**: the drivers resolve a requested name to
the stored `sqlite_master.name` and return that stored name in `TableSchema.name`. Version
keys, schema/query-cache keys, RBAC `canTable` matching, and system-hook matching normalize
casing. `_CMS_USERS` and `_cms_users` behave identically (`password_hash` rules included), and
writes/DDL through any casing invalidate the same caches/versions. Folder permission prefixes
remain case-sensitive R2 prefixes.

Introspection uses `PRAGMA table_xinfo` (generated columns included with `generated: true`,
hidden columns skipped), `PRAGMA index_list` (partial flag), and `PRAGMA index_info` (expression
indexes with any null column name are omitted), plus `sqlite_master` for the canonical stored
name and autoincrement detection. In the Cloudflare adapter these are **batched**:
`introspectAll` costs at most **2 `db.batch()` calls total**, regardless of how many tables
are inspected (round 1: table_xinfo/index_list/sql for every table, round 2: index_info for
every discovered index, skipped if there are none). `listTables` is one query when the set of
names is unknown.

Column type whitelist in DDL specs and aliases:

| Accepted | Stored as |
|---|---|
| `INTEGER`, `TEXT`, `REAL`, `BLOB`, `NUMERIC` (case-insensitive) | same |
| `BOOLEAN` | `INTEGER` (booleans bind as `1`/`0`) |
| `DATETIME`, `TIMESTAMP`, `DATE`, `JSON` | `TEXT` |

Any other type → `400 VALIDATION`.

### 8.2 DDL permission mapping

| Operation | Permission checked |
|---|---|
| Create table (`POST /tables`) | `write` on the **new table name** |
| Add column / create index | `write` on the table |
| Drop table / drop column / drop index | `delete` on the table |

Table and column **renames are not supported** (no engine endpoints). `DELETE
/tables/:table/indexes/:name` drops an existing index and returns the updated schema. Missing
index → `404`, system/internal names → `400`.

DDL on `_cms_*` and `sqlite_*` names is always rejected (`400 VALIDATION`), regardless of
casing or permissions. System-table rules for `/items` likewise match `_cms_users` /
`_cms_roles` case-insensitively. `sqlite_*` tables are never listed by `/schema` and are
rejected with `404` on `/items`.

### 8.3 System tables

Created and seeded by system migration (statement batch = one D1 query count):

```sql
CREATE TABLE IF NOT EXISTS "_cms_roles" (
  "name" TEXT NOT NULL PRIMARY KEY,
  "panel_access" INTEGER NOT NULL DEFAULT 0,
  "table_permissions" TEXT,
  "folder_permissions" TEXT
);

CREATE TABLE IF NOT EXISTS "_cms_users" (
  "username" TEXT NOT NULL PRIMARY KEY COLLATE NOCASE,
  "email" TEXT UNIQUE COLLATE NOCASE,
  "password_hash" TEXT NOT NULL,
  "role" TEXT NOT NULL DEFAULT '',
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

Seeds use `INSERT OR IGNORE` (one batch):

- Role `''` (public) with `panel_access = 0` and `NULL, NULL` permissions.
- Role `adminRole` with `panel_access = 1` and `{"*":["read","write","delete"]}` in both
  permission columns.
- `seedAdminUser` (if configured) is inserted with role `adminRole` **only when `_cms_users`
  is empty** (checked with one `SELECT count(*)` before the batch).

Re-running migration never resets existing role permissions. `_CMS_USERS` / `_CMS_ROLES` (any
casing) receive the same validation, hashing, and guard hooks as their lowercase names. The
engine has no lockout guard, see §4.4 for recovery.

---

## 9. Caching, consistency, and D1 query budgeting

Caches are **per-isolate, in-memory `ByteLru` instances**. They are not shared between
isolates or colos and are best-effort.

| Cache | Defaults | Keying / invalidation |
|---|---|---|
| Query results | enabled, 8 MiB, TTL 15s | `q\|v1\|<table version>\|<sql>\|<params JSON>`, stores rows **before** `rows.select` `after` hooks (cloned before `after` when any matched hook has one), entries larger than `maxBytes` are not stored. |
| Aggregate counts | shares the query-results cache (same `maxBytes`/TTL) | `c\|v1\|<table version>\|<aggregate sql>\|<params JSON>`, entries hold `[{ n: count }]` and are invalidated by the same table-version bumps. |
| Schema + table-name list | 2 MiB, TTL 60s | `s\|v1\|<table lowercased>\|<table version>`, invalidated on DDL and `invalidate(table)`. |
| Role access (`panel_access` + permissions) | 256 KiB, TTL 60s | `p\|v1\|<_cms_roles version>\|<role>`. |

- **In-isolate invalidation**: every successful insert/update/delete bumps that table's
  version. Every DDL operation bumps the version and invalidates the schema cache entry. Any
  `/items/_cms_roles` write (any casing) bumps `_cms_roles` and invalidates role access cache
  entries (both `panel` and `permissions`) in the same isolate.
- **Case-insensitive keys**: the version registry lowercases table names, and schema/query
  cache keys normalize casing. A write to `_CMS_USERS` invalidates `_cms_users` and vice versa.
- **Cross-isolate / out-of-band staleness**: writes or DDL executed by another isolate, or
  directly via SQL (`wrangler d1 execute`, cron, another worker), are not seen by an isolate's
  caches until the relevant TTL expires (15s for query results, 60s for schema/permissions).
  This is the consistency tradeoff for staying cheap on D1.
- **Session cookies are not cached**: each request verifies the HMAC token. The role's access
  record (`panel` flag + permissions) is cached per role for up to 60s (or until an in-isolate
  role write bumps the version).
- **Aggregate cost**: `?aggregate=count` adds one count query per uncached distinct filter
  (then cached like row queries). It respects the same `rows.select` `before` hook filter and
  RBAC read check as the row query.
- **D1 free tier**: D1 counts 50 queries per Worker invocation on the free plan, and
  `db.batch()` counts as **one** query. The engine's hot paths are batched: schema
  introspection is ≤ 2 batch calls for any number of tables, system migration is
  `ensureSchema` + at most one seed batch (plus one `SELECT count(*)` when `seedAdminUser` is
  set). A healthy cold start therefore uses only a handful of query counts. Keep app-side
  `sql` work batched as well, and remember `CmsClient.sql` bypasses caching and hooks.

---

## 10. Files (R2 storage)

The blob store is treated as a filesystem: **the R2 object key is the path**, and there is no
file table or id. Paths are URL-decoded by the router, keys cannot contain `\`, control
characters, empty/`.`/`..` segments, trailing `/`, or exceed 1024 chars. Percent-encode keys in
URLs.

### 10.1 Directory listing vs object operations

- `GET /files` → directory listing of the root (`prefix: ''`).
- `GET /files/<dir>/` (trailing slash) → directory listing of `<dir>/`. A non-empty directory
  URL **must** end with `/`. Without it, the request is treated as an object download.
- `GET /files/<key>` / `HEAD /files/<key>` / `PUT /files/<key>` / `DELETE /files/<key>` →
  object operations. `PUT` keys must not end with `/`.

Directory listing:

- Query params: `limit`, `cursor` (opaque pagination token), and `includeHidden`
  (`includeHidden=1` exactly enables hidden entries, any other value/absence = false, unknown
  params ignored). Over HTTP, `limit` must be a positive integer (`400 VALIDATION` otherwise)
  and is clamped to 1–1000 by the service. In `FileService.list` / `CmsClient.files.list`,
  `limit` defaults to `200`. Non-finite numbers → `400 VALIDATION`. Fractional values are
  truncated. Clamped to `1..1000`.
- **Dotfiles are hidden by default**: after permission filtering, entries whose final path
  segment starts with `.` (files like `.keep`/`.DS_Store`, folders like `.git/`) are omitted
  unless `includeHidden=1` is passed. Cursor pagination still advances from the underlying
  store (pages can be shorter than `limit`). Direct `HEAD`/`GET`/`PUT`/`DELETE` on dotfile
  keys is unaffected. R2 has no empty folders. The panel creates a zero-byte `<dir>/.keep`
  marker to represent a new folder, relying on this default hiding.
- Response: `{ "data": FileEntry[], "meta": { "cursor": string | null } }`. Folders come
  first, then files, each group sorted by `name`.
- `FileEntry`: `{ name, key, isFolder, size?, uploaded?, etag?, contentType? }`. Folder entries
  have `key` ending in `/` and `isFolder: true`, file entries have the full key and metadata.
- Entries the caller cannot `read` (per `folder_permissions`) are filtered out individually.
- Root listing requires at least one folder permission with `read` (including `*`).

Object routes:

- `GET` responds with `Content-Type` (stored metadata or `application/octet-stream`),
  `Content-Length`, quoted `ETag` (if provided by the store) and `Accept-Ranges: bytes`. Binary
  file responses do not set `Cache-Control`, so browsers and media elements can cache them and
  revalidate with the ETag. JSON API responses still use `Cache-Control: no-store`.
- `If-None-Match` matching the ETag → `304` with an empty body. `If-None-Match: *` matches
  any existing object even when the blob has no `etag`. Weak ETags (`W/"..."`) are ignored
  (not matched).
- `Range: bytes=a-b` or `bytes=a-` (single range) → `206` with `Content-Range`, unsatisfiable
  or malformed → `416` with the error envelope and `Content-Range: bytes */<size>`.
- `PUT` streams `request.body` to the blob store and stores the `Content-Type` request header
  as object metadata, responds `200 {data: BlobMeta}`. (On R2, streamed puts need a known
  length, so send `Content-Length` for large uploads.)
- **Conditional `PUT`**: after the folder `write` permission check and the `files.write`
  `before` hook, before storing the body, the server checks preconditions with a best-effort
  `head(key)` (so `412` failures are visible to `error` hooks):
  - `If-None-Match: *` fails with `412 PRECONDITION_FAILED` if the object exists, succeeds
    when absent (other `If-None-Match` tokens are ignored/unsupported).
  - `If-Match` requires an existing object whose etag matches one comma-separated token
    (quoted or unquoted, `*` matches any existing object). Missing object, missing etag, or
    mismatch → `412 PRECONDITION_FAILED`. Weak tags (`W/"..."`) never match.
  - **Caveat**: this is a head-then-put check, not atomic, R2's `BlobStore` has no
    conditional-write primitive, so concurrent writers can race. Errors use the normal JSON
    envelope `{ "error": { "code": "PRECONDITION_FAILED", ... } }` and the body is not
    consumed/stored. The panel uses this for its conditional overwrite upload flow.
- `DELETE` → `204`, or `404` if the blob store reports the object was absent. **Caveat**: the
  Cloudflare R2 adapter treats `Bucket.delete` (which returns `void`) as success, so on real R2
  deleting a missing object currently returns `204` rather than `404`.
- `HEAD` returns headers only (`200`), or `404`. Error responses to `HEAD` are bodyless.

### 10.2 Folder permissions

Folder permissions are prefix rules: `"media/public/": ["read"]`. Longest matching prefix
wins, including `*`:

```json
{
  "media/public/": ["read"],
  "media/private/": ["read", "write", "delete"],
  "media/": ["read", "write", "delete"],
  "*": ["read"]
}
```

Folder prefixes are **case-sensitive** (R2 object keys are case-sensitive), unlike table
permission keys. Object ops check the full key against the folder rule, list ops check the
directory prefix and then each entry, so a listing of `media/` hides entries under prefixes the
caller cannot read.

### 10.3 Moving objects and folders

`POST ${api}/files/move` moves/copies objects or a folder prefix.

**Object mode** (neither `from` nor `to` ends with `/`):

```json
{ "from": "media/a.txt", "to": "media/archive/a.txt", "overwrite": false }
```

- Body: `from` and `to` required strings normalized with key rules (`from === to` → `400
  VALIDATION`); optional boolean `overwrite` (default `false`). `limit`/`cursor` are rejected
  with `400 VALIDATION` in object mode.
- Permissions: caller needs `read` **and** `delete` on `from`, plus `write` on `to` (same
  folder-prefix rules as other file ops). The `files.move` `before` hook runs once with
  `ctx.input` `{ from, to, overwrite? }` before any R2 operation; throwing `HttpError` denies.
  Mutated `from`/`to` paths are re-normalized/validated; folder RBAC is not re-run for trusted
  hook retargeting.
- Source missing → `404 NOT_FOUND`. If `to` exists and `overwrite` is not `true` → `409
  CONFLICT` (source and destination untouched). `overwrite: true` replaces the destination.
- Response `200 {data: BlobMeta}` with the destination metadata (`contentType` and custom
  metadata preserved from the source).
- **Not atomic**: R2 has no rename, so the service does `get(from)`, `put(to, ...)`, then
  `delete(from)`. If `put` fails the source remains, if `delete` fails the destination has
  already been written and the error surfaces.

**Folder mode** (both `from` and `to` end with `/`):

```json
{ "from": "media/old/", "to": "media/new/", "overwrite": false, "limit": 1000, "cursor": "opaque" }
```

- Validation: mixing an object key and a folder prefix (only one side ends with `/`) → `400
  VALIDATION`. Prefixes are normalized with directory rules (leading `/` stripped, trailing `/`
  required), root prefixes (`from`/`to` resolving to `""`, e.g. `"/"`) are rejected, as are
  identical prefixes and any overlapping source/destination prefixes (destination inside source,
  source inside destination, or equal, i.e. `to`/`from` starts with the other) → `400
  VALIDATION` (so an ancestor move can never clobber a nested source key). Optional `overwrite`
  boolean (default `false`), `limit` integer `1..1000` (default `1000`, invalid values → `400
  VALIDATION`), and non-empty `cursor` string.
- **Prefix-level RBAC preflight (before listing)**: the caller must already have `read` **and**
  `delete` covering the source prefix itself and `write` covering the destination prefix
  (`canFolder` on the prefix strings) before any `blob.list` call. Anonymous → `401`,
  authenticated lacking → `403`, with zero R2 operations (including for empty/nonexistent
  prefixes, nested-only grants that don't cover the prefix are rejected).
- **Per-object RBAC preflight**: for every object in the current page, the caller also needs
  `read` **and** `delete` on the source key and `write` on the mapped destination key
  (longest-prefix folder rules, including explicit deny entries). Any denial aborts the whole
  request page with `401` (anonymous) / `403` (authenticated) and **no writes**.
- **Hook preflight**: one `files.move` event occurrence is prepared per object with
  `{ from: sourceKey, to: destinationKey, overwrite? }`; **all** `before` hooks run before any
  mutation, and a `before` throw aborts the whole page with no writes. Final mutated paths are
  then normalized/validated and conflict-checked; folder RBAC is not re-run after hook
  retargeting.
- **Conflict preflight**: when `overwrite` is not `true`, the server checks each final
  destination with `head`; if any destination exists the request fails with `409 CONFLICT` and
  no files in the page are moved (`overwrite: true` replaces conflicting destinations).
- **Pagination**: the server lists one page under `fromPrefix` (`limit`, `cursor`), `nextCursor`
  non-null means call again with the same `from`/`to` (and `limit`) and `cursor` to move more
  source objects. Continue until `nextCursor` is `null`.
- **Response**: `200 {data: { moved: [{from, to}], failed: [{from, to, code, message}],
  nextCursor: string | null }}`.
- **Best-effort, non-atomic execution**: after the preflights pass, each object in the page is
  copied then deleted sequentially (R2 has no rename). Per-object read/copy/delete failures are
  recorded in `failed` and the remaining objects in the page still run, if a source delete fails
  the destination has already been written. Per-item `failed` entries preserve `code`/`message`
  for `HttpError`s and otherwise use the generic `{code:'INTERNAL', message:'Internal error'}`
  (driver internals are not leaked). Hidden keys (dotfiles/`.keep`) are included because the
  prefix listing is not filtered (unlike directory listings), so empty-folder markers move with
  their folder.
- Empty folders are represented by zero-byte `<dir>/.keep` markers.

`FileService.move(from, to, { overwrite }, ctx)` and `FileService.movePrefix(fromPrefix,
toPrefix, { overwrite, limit, cursor }, ctx)` expose the same behavior programmatically.
`CmsClient.files` currently exposes only `head/get/put/delete/list` (use HTTP or the file service
for moves). Conditional `PUT` headers and `includeHidden=1` are likewise HTTP/file service
features.

### 10.4 Batch delete

`POST ${api}/files/delete` deletes multiple explicit keys or a folder prefix. The body must
contain **exactly one** of `keys` or `prefix` (both or neither → `400 VALIDATION`).

**Keys mode** (`{ "keys": ["media/a.txt", "media/b.txt"] }`):

- `keys` must be a non-empty array of non-empty strings (at most `1000` entries, bad/empty/too
  many → `400 VALIDATION`). Keys are normalized with key rules and duplicates are removed
  (preserving first-seen order). `limit`/`cursor` are rejected with `400 VALIDATION`.
- **Preflight**: for every key, caller needs `delete` (longest-prefix folder rules) and one
  `files.delete` event occurrence is prepared per key; all `before` hooks run before any
  deletion (a throw aborts the whole batch with no writes). Final mutated keys are
  re-normalized/validated. Any RBAC denial → `401`/`403` and none of the keys are deleted.
- **Execution**: keys are deleted sequentially, best-effort. Response `200 {data: { deleted:
  string[], failed: [{key, code, message}], nextCursor: null }}`. Existing keys are listed in
  `deleted`, per-key failures are reported in `failed`. Note: the Cloudflare R2 adapter treats
  idempotent `Bucket.delete` (`void`) as success, so on real R2 a missing key currently appears
  in `deleted` rather than `failed` with `NOT_FOUND` (stores that return `false` for absent keys
  report `NOT_FOUND`).

**Prefix mode** (`{ "prefix": "media/old/", "limit": 1000, "cursor": "opaque" }`):

- `prefix` must be a string (bad type → `400 VALIDATION`), normalized with directory rules, and
  must not be the root folder (`""` or `"/"` → `400 VALIDATION`). Optional `limit` integer
  `1..1000` (default `1000`) and non-empty `cursor` string. Before listing, the caller must have
  `delete` covering the prefix itself (`canFolder` on the prefix, anonymous `401` / unauthorized
  `403`, zero R2 operations even for empty prefixes).
- Recursively lists one page of keys under the prefix, **including hidden entries/dotfiles**
  (e.g. `.keep` markers), and there is no dotfile filtering on prefix delete.
- **Preflight**: every key in the page requires `delete` and all `files.delete` `before` hooks
  run before any deletion; any denial or `before` throw aborts the page with no writes. Final
  mutated keys are re-normalized/validated; folder RBAC is not re-run after hook retargeting.
- **Execution / response**: same `{deleted, failed, nextCursor}` shape, `nextCursor` non-null
  means call again with the same `prefix` (and `limit`) plus `cursor` until it is `null`.
  Best-effort and non-atomic, partial failures are reported per key. Deletion is not undoable.

`FileService.deleteKeys(keys, ctx)` and `FileService.deletePrefix(prefix, { limit, cursor },
ctx)` expose the same behavior programmatically. The admin panel uses these batch endpoints for
folder moves and deletes (see §11.3).

---

## 11. Admin panel

The embedded admin panel is a Svelte 5 single-page app generated into
`src/panel/assets.generated.ts` and exported as `panelAssets` from `@ikan/cms/assets`. Pass
`assets: panelAssets` in `CmsConfig` to serve it at `basePath` (default `/admin`), omitting
`assets` falls back to `defaultAssets`. The base path is runtime-injected, so the same bundle
works at `/admin`, `/`, `/foo/bar`, etc. Panel client routes use the History API (no hash) and
are served by the asset handler's SPA fallback.

### 11.1 Access model (`panel_access`)

- **Explicit per-role flag**: `_cms_roles.panel_access` is an integer `0`/`1` (default `0`).
  Migration seeds `adminRole` with `panel_access = 1` and the public role `''` with `0`, the
  public role can never be granted `panel_access = 1` (`400 VALIDATION`). Writes accept
  boolean/number/`'0'`/`'1'` and canonicalize to `0`/`1` (§4.3).
- **Session snapshot**: `POST /auth/login` and `GET /auth/me` return
  `{username, role, panel, permissions}`. `panel` and `permissions` are resolved per request
  from the cookie's role via `accessFor`, so editing `panel_access` or permissions takes
  effect for existing cookies immediately in the writing isolate (within
  `permissionsCache.ttlMs` cross-isolate).
- **Client-side gate**: after auth, `panel !== true` renders the dedicated "No admin panel
  access" screen (username, role, logout). The bundle and login screen are public because login
  must load, and there is **no server-side panel gate**.
- **API stays RBAC-authoritative**: `panel: true` grants no table/folder/RBAC data access by
  itself. Every API call is still checked against the role's permission maps, and the UI hides
  or disables actions using the same `canTable`/`canFolder` semantics as the server (explicit
  deny rows, case-insensitive table keys, case-sensitive longest-prefix folder rules). A role
  with `panel: true` and no permissions sees an empty shell with a "Nothing accessible for your
  role" message, logout and self-service password change still work.

### 11.2 Account screens and password behavior

- **Login** (`/login`): username or email + password, 401/400 errors shown inline, no
  "forgot password" link. After login, `panel: true` navigates to the requested panel route or
  `/tables`, `panel: false` shows the no-access screen.
- **Account menu** (header, signed-in user chip):
  - **Change password** → modal (`currentPassword`, `newPassword`, confirm, minimum 8 chars) →
    `POST /auth/password` (`204`). Wrong current password (`403`) and validation (`400`) are
    shown inline, the existing session cookie stays valid until its absolute expiry.
  - **Logout** → `POST /auth/logout` clears the cookie and returns to `/login`.
- **No forgot/reset password flow**: there are no forgot-password, reset-token, or mailer
  endpoints/hooks. An admin resets another user's password in the RBAC user editor, which
  `PATCH`es `/items/_cms_users/:username` with the virtual `password` field (hashed by the
  system hook, §4.2). Sessions are stateless, so password changes do not revoke existing
  cookies.

### 11.3 Screens and capabilities

Plugin routes (`/plugins/<id>/<rest>`) render the matched framework-agnostic client view inside
the panel content outlet, and a `Plugins` nav group lists manifest entries returned by
`GET ${apiBase}/plugins` (see §15).

Routes are relative to `basePath`:

- **Tables list** (`/tables`): lists tables from `GET /schema` with column/index counts and
  permission badges. Actions are capability-gated, "New table" appears only when the role has
  wildcard write. `_cms_*` system tables appear when visible but their schema/DDL editor is
  read-only.
- **Row browser** (`/tables/:table`):
  - URL state: `q`, `filter`, `sort`, `limit`, `offset`. Default sort is the single primary
    key ascending. Column headers are clickable to sort, quick search matches across
    non-generated `TEXT` columns using case-insensitive `~` ORed together (quotes escaped).
    The filter builder supports `== != < <= > >= ~`, `== null` / `!= null`, AND/OR joins, and
    a raw filter expression (validated by the server, errors shown inline).
  - Offset pagination with limit selector, every list request asks for `aggregate=count`, so
    the browser shows range/page totals (`1–50 of N`) from `meta.aggregates.count`, which is
    independent of offset/limit.
  - Add/edit row forms are generated from the schema (`write` gated): generated columns and
    autoincrement PKs are omitted on create, primary keys are read-only on edit, nullable
    fields support NULL/omit, and BLOB cells are displayed read-only (binary cannot be edited
    through JSON). Edit submits only changed fields (so legacy/dynamically-typed values in
    untouched columns never block saving), and the form disables Save when nothing changed.
    For `_cms_users` the form includes the virtual `password` field (required ≥ 8 on create,
    optional reset on edit), and `password_hash` is never exposed.
  - Tables without a single-column primary key show a read-only banner: rows remain browsable
    and filterable, but by-id edit/delete are disabled (the engine requires a single PK for
    by-id routes).
- **Schema editor** (create at `/tables?new=1`, edit at `/tables/:table/edit`). This leaves
  `/tables/new` free so a real table literally named `new` remains addressable:
  - Create table: full column builder (name, type, primary key radio, autoIncrement,
    NOT NULL, UNIQUE, DEFAULT literal/`CURRENT_TIMESTAMP`/`CURRENT_DATE`/`CURRENT_TIME`,
    COLLATE) and index builder (name optional, columns multi-select, UNIQUE). Client
    validation mirrors engine rules, server `400`/`409` errors are displayed. Success
    navigates to the new table.
  - Edit table: read-only schema summary plus add column (`write`), drop column (`delete`),
    create index (`write`), drop index (`DELETE /tables/:table/indexes/:name`, `delete`), and
    drop table (type-the-name confirmation, `delete`). Internal `sqlite_autoindex_*` indexes
    are not droppable. `_cms_*` system tables show "DDL disabled" and hide all mutation
    controls. Schema is refetched after DDL. **Table and column rename are unsupported**
    (the engine has no such endpoints).
- **Filesystem explorer** (`/files`, `/files/*path`):
  - Breadcrumbs, back/forward history, refresh, grid and list views, sort by name, uploaded
    time, or size (folders always first), pagination with cursor "Load more". Selection works
    with click, Ctrl/Cmd toggle, Shift range, Ctrl/Cmd+A, and touch long-press.
  - **Hidden files**: the show-hidden toggle sends `includeHidden=1`, the panel never displays
    `.keep` markers even when hidden files are shown. Server-side folder move/delete prefix
    listings include hidden keys, so `.keep` markers move/delete with their folders without the
    panel listing recursively.
  - **FAB (bottom-right)**: no selection → `+` (Upload files, New file, New folder), selection
    active → `⋯` with count badge (Download, Rename, Move to…, Properties, Delete). On narrow
    screens the menu opens as a bottom sheet, controls use touch-friendly targets and
    long-press selection.
  - **Uploads** (file picker, multi-file, or drag external files in): per-file status, each
    file starts with a conditional `PUT` (`If-None-Match: *`), on `412` the panel asks to
    overwrite, then retries with `If-Match` using the listing/HEAD etag (or a plain confirmed
    retry if no etag is available). No byte-progress percentage (streaming fetch limitation).
  - **New file** → empty `PUT`, **new folder** → zero-byte `PUT <dir>/.keep` marker (R2 has no
    empty folders, folders exist while they contain files). Rename/move files uses object-mode
    `POST /files/move {from,to}`. Rename/move folders is **server-driven**: `POST /files/move`
    with both `from` and `to` ending in `/` (folder mode), the panel only loops `nextCursor`
    pages, prompts to merge when the destination folder already exists, prompts to overwrite on
    `409 CONFLICT` (retrying the page with `overwrite: true`), reports per-object `failed`
    entries, and records the server-returned `moved` pairs for undo (undo is suppressed after
    overwrite/merge). Server-side per-key RBAC/hook preflight aborts the whole page on denial
    with no writes. Drag & drop moves selected entries onto folder tiles or breadcrumbs.
    Delete is also **server-driven**: selected files are sent as batch keys to
    `POST /files/delete {keys}` (≤1000 per request), and each selected folder to paginated
    `POST /files/delete {prefix}` (looping `nextCursor` until `null`, including hidden `.keep`
    markers), per-key failures and 403s are surfaced, and delete is not undoable.
  - Properties dialog fetches `HEAD` metadata (key/path, folder vs file, size, uploaded, etag,
    content type), download and preview support images, audio, video, PDF (iframe), and text
    (capped at 256 KiB), with download fallback for other types. Keyboard shortcuts include
    Enter to open/preview, F2 to rename, Delete, Escape, Alt+←/→ history, and Ctrl/Cmd+A
    (ignored while typing, focused on interactive controls, or when any modal is open).
    Folder moves/renames confirm before merging into an existing destination folder. Panel
    file URLs percent-encode dots per segment so `/files/readme%2Emd` deep links reload the
    panel instead of hitting the asset 404 rule.
  - **In-memory undo** (last 50, not persisted) for reversible operations such as
    rename/move, new file/folder, and uploads that created keys. Folder moves undo by reversing
    the server-returned `moved` pairs via paginated folder-mode `POST /files/move`, undo is
    suppressed for overwrite/merge operations, and deletes (single, batch keys, or prefix) are
    not undoable. Permission-gated controls are hidden/disabled and `403` errors are surfaced.
    Server-side folder move/delete RBAC preflight aborts the whole batch/page on any per-key
    denial.
- **RBAC roles** (`/rbac/roles`, `/rbac/roles/:name`, public role at `/rbac/roles/~`):
  - RBAC screens/nav require `read` on `_cms_roles` (listing/editor load use GET), `write`
    gates create/save/panel toggle, `delete` gates delete. Roles with only write/delete can
    still use the API directly but do not see the RBAC UI.
  - List/create/edit/delete roles, delete guards (public role, `adminRole`, in-use role) are
    enforced by the server and surfaced in the UI.
  - `panel_access` checkbox (disabled for the public role and without write). Table permission
    matrix rows for `*`, visible `/schema` tables, and "Add table by name", a row with no
    actions checked is saved as an explicit empty array (`[]`), shown as "explicit deny" and
    shadows `*`. Folder permission rows take prefixes (e.g. `media/`, `media/public/`, `*`)
    with read/write/delete checkboxes and a case-sensitive/longest-prefix hint. Values are
    written as stringified `table_permissions` / `folder_permissions` JSON through the items
    API, which validates/canonicalizes them.
  - Advisory banner notes there is **no lockout guard**: removing your own admin/panel access
    or deleting roles may require recovery via a `lifecycle.startup` hook, `hashPassword`, or
    raw SQL (§4.4).
- **RBAC users** (`/rbac/users`): requires `read` on `_cms_users` to view the list/editor
  (`write` gates create/edit/password reset, `delete` gates delete, write-only roles use the
  API directly). List/create/edit/delete users, both RBAC screens and user/role pickers
  paginate with the server's effective `meta.limit`. Create requires username, password (≥ 8 chars), and a role select populated
  from readable `_cms_roles` (with manual free-text fallback, the public role `''` is an
  option), edit leaves password blank to keep or sends a new virtual `password` for admin
  reset. Deleting self/others is allowed with a confirmation warning and the same no-lockout
  advisory.

### 11.4 Base path, assets, and build workflow

- **Sentinel substitution**: `src/panel/index.html` contains the literal token
  `__CMS_BASE_PATH_JSON__`. On every serve of `index.html` (base root, `/index.html`, and SPA
  fallback), `createAssetHandler` replaces it with `JSON.stringify(basePath)` (with `<` escaped
  as `\u003c`), recomputes `Content-Length`, and keeps `index.html` revalidated
  (`Cache-Control: public, max-age=0, must-revalidate`). Hashed `assets/*` entries are served
  untouched with `Cache-Control: public, max-age=31536000, immutable`.
- **`<base>` handling**: the substituted bootstrap sets `window.__CMS_BASE__` and inserts
  `<base href="...">` before the module script, so relative `./assets/index-<hash>.js|css`
  URLs resolve under any base path. The client API base is
  `basePath + '/api'` (or `/api` when `basePath` is `/`).
- **Generated manifest committed**: `npm run panel:build` runs the Vite/Svelte build and
  writes `src/panel/assets.generated.ts` (index + hashed JS/CSS) which is committed so hosts
  consuming `"file:../ikan-cms"` deploy the panel without rebuilding. `src/assets.ts`
  re-exports it as `panelAssets`.
- **Scripts**:

  ```sh
  npm run panel:build   # Vite build + regenerate/commit src/panel/assets.generated.ts
  npm run panel:check   # svelte-check --tsconfig src/panel/tsconfig.json
  npm run panel:dev     # Vite dev server for iterating on the panel UI
  ```

  The root `tsconfig.json`/`npm run typecheck` excludes `src/panel/**` (the panel has its own
  `src/panel/tsconfig.json`), `src/assets.ts` importing the generated manifest remains in the
  root typecheck. Hosts can still supply a custom `assets` manifest instead of `panelAssets`.

---

## 12. Local development and tests

From `~/Dev/ikan-cms`:

```sh
npm run typecheck        # tsc --noEmit over src + test (root tsconfig excludes src/panel)
npm test                 # node --test test/*.test.ts (unit + panel logic tests, Node 22 .ts)
npm run panel:check      # svelte-check --tsconfig src/panel/tsconfig.json
npm run panel:build      # Vite build + regenerate committed src/panel/assets.generated.ts
npm run test:integration # node --test test/integration/*.test.ts (real local wrangler D1 + R2)
```

Unit tests have zero dependency on the host app. They use `node:sqlite`
(`src/drivers/node-sqlite.ts`) and an in-memory blob store (`test/helpers/memory-blob.ts`).
Panel logic modules under `src/panel/lib/*.ts` are imported directly by `node:test` files.

`npm run test:integration` spawns local `wrangler dev` once (`test/integration/wrangler.jsonc`)
with a temporary persisted D1/R2, and drives the real engine through `test/integration/worker.ts`
(which imports `{ panelAssets }` and passes `assets: panelAssets`). It covers startup
migration/login, panel `index.html` base substitution and immutable hashed assets, SPA deep
links, `panel_access` login/me snapshots and live toggle invalidation, `aggregate=count` over
D1 (filters, offset past end, write invalidation), `DELETE /tables/:table/indexes/:name`, and
file operations against local R2: object/folder moves (nested files, `.keep`, conflict/overwrite,
cursor pagination, validation, per-key RBAC), batch deletes (keys and paginated prefix including
hidden markers, validation, RBAC), conditional PUT, and `includeHidden=1`. Runtime is roughly
10 seconds after startup.

### Consuming the package locally in the host app

- Add `"@ikan/cms": "file:../ikan-cms"` to the host `package.json` and run `npm install`.
  npm creates a **symlink** `node_modules/@ikan/cms -> ../ikan-cms`.
- Wrangler bundles the TypeScript sources from the symlink. Changes made in `~/Dev/ikan-cms`
  may not trigger a rebuild inside a running `wrangler dev`, **restart `wrangler dev`** after
  editing CMS source (and after re-running `npm install` if `package.json` exports change).
  After editing `src/panel/**`, run `npm run panel:build` to regenerate the committed
  `src/panel/assets.generated.ts`, then restart the host dev server.
- Local D1/R2 are emulated by Wrangler. Useful commands:
  - `npx wrangler dev` in the host app, open `http://localhost:8787/admin` for the panel and
    call `http://localhost:8787/admin/api/...` for the API.
  - `npx wrangler d1 execute <database_name> --local --command "SELECT name FROM sqlite_master WHERE type='table'"`.
  - Set `CMS_SECRET` in `.dev.vars` (and any overrides such as `CMS_BASE_PATH`).
- The example worker in `examples/cloudflare-worker.ts` is illustrative, is not included in
  `tsconfig`, and is not a test fixture.

---

## 13. Limitations

- **Single primary key for by-id routes**: `/items/:table/:pk` (and `CmsClient.get/update/
  remove`) require exactly one primary key column, tables with composite or no PK can still be
  listed, queried, and inserted into, but not addressed by id. The panel row browser shows a
  read-only banner for such tables.
- **No joins or relations**: filters compare one column to one literal, no joins, subqueries,
  `IN`, `LIKE`, or `expand`.
- **No transactions** beyond D1 `batch()`, multi-statement app logic should use `sql.batch()`.
  No foreign-key enforcement.
- **SQLite dialect only**: the compiler targets SQLite, D1 is SQLite. `Dialect` only abstracts
  identifier quoting and placeholders.
- **Caches are per-isolate and best-effort**: not shared, bounded by TTLs (15s query results,
  60s schema/role access), and invalidated only in the isolate that performed the write/DDL.
  Aggregate counts share the query cache and the same version-bump invalidation.
- **Stateless sessions**: no server-side revocation, logout clears the cookie only. Role
  changes for a user take effect at next login/expiry. Cookie TTL defaults to 4h. Changing a
  password does not revoke existing sessions.
- **No lockout guards**: the last admin user can be deleted and `adminRole` permissions /
  `panel_access` can be edited/stripped by design, guarantee recovery via a
  `lifecycle.startup` hook (§4.4) or `seedAdminUser` (only seeds when `_cms_users` is empty).
  Logged-in users can change their own password via `/auth/password`.
- **No forgot/reset password**: there is no forgot-password UI/endpoint, reset-token flow, or
  mailer hook. Change password is only available while authenticated (`POST /auth/password`).
  Admins reset other users via `PATCH /items/_cms_users/:username { password }`.
- **Plugins are trusted first-party code**: server plugin code is bundled into the host Worker
  and client bundles/CSS are public same-origin static assets. There is no runtime plugin
  install, no iframe/capability sandbox, no panel component/state reuse, and no enforced CSS or
  table namespace isolation beyond conventions; see §15 and `PLUGIN_SYSTEM.md` §10.
- **Panel access is UI-only**: `panel_access` gates whether the panel shell renders on the
  client, and it grants no API/data access and there is no server-side panel gate. The asset bundle
  and login screen are public because login must load. All API routes remain RBAC-checked.
- **Panel editing limits**: table and column rename are unsupported (no engine endpoints).
  BLOB cells are read-only (HTTP JSON cannot carry binary), generated columns and
  autoincrement keys are omitted from create forms. Files previews support images, audio,
  video, PDF, and text capped at 256 KiB, uploads show per-file status but no byte-progress
  percentage.
- **Files move/delete caveats**: conditional `PUT` (`If-None-Match: *`, `If-Match`) is a
  best-effort `head`-then-`put` check, not atomic on R2 (concurrent writers can race).
  `POST /files/move` copies then deletes (R2 has no rename) and is not atomic. Folder mode runs
  RBAC, hook, and conflict preflights over the whole page (any denial/conflict aborts with no
  writes), but execution is best-effort sequential copy-then-delete per object, per-object
  failures are reported in `failed` while remaining objects still run, and if delete fails the
  destination is already written. Batch move/delete are bounded per request (`limit` 1..1000
  default 1000 plus opaque `cursor`, callers loop `nextCursor` until `null`) and report partial
  failures per object/key, and there is no cross-request transaction or rollback. `POST
  /files/delete` (keys or prefix) is not undoable. Real R2 has idempotent `Bucket.delete`
  (`void`), which the current adapter maps to success, so deleting a missing key via keys-mode
  batch delete or object `DELETE` can report success/`204` instead of `failed: NOT_FOUND`/`404`.
  Empty R2 folders exist only via zero-byte `.keep` markers (removing all files and the marker
  removes the folder), prefix move/delete include hidden `.keep` keys server-side, while the
  panel always hides `.keep` from display even when showing hidden entries.
- **Files listing**: no query/filter/sort DSL, no file metadata table, directory listing is
  the only listing mode and requires trailing-slash directory URLs. Listings hide dotfiles
  (including `.keep`) by default, pass `includeHidden=1` to include them. Conditional PUT
  headers, `POST /files/move` (object + folder modes), `POST /files/delete` (keys + prefix
  modes), and `includeHidden=1` are HTTP/`FileService` features, the typed `CmsClient.files`
  helper exposes only `head/get/put/delete/list` (no batch/folder methods, use HTTP or
  `FileService`).
- **Cloudflare adapters target D1 and R2 shapes only** (no KV, Cache API tier, or Durable
  Objects).

---

## 14. Example worker

See [`examples/cloudflare-worker.ts`](./examples/cloudflare-worker.ts) for a complete
illustrative worker: loose `Env` typing (no `@cloudflare/workers-types` import), duration
parsing for `CMS_SESSION_TTL`, config resolver importing `panelAssets` from `@ikan/cms/assets`
and passing `assets: panelAssets`, an array of event hooks defined inside the resolver (closing
over `env` secrets), a `lifecycle.startup` `before` hook with schema ensure, idempotent post
seed, and idempotent default-admin ensure via `hashPassword` + `ctx.input.sql`, mounting ahead of
the existing `env.ASSETS.fetch` app, and programmatic `cms.admin` usage. With that config the
admin panel is reachable at `basePath` (default `/admin`).

---

## 15. Plugin system (v2)

The single source of truth for the v2 contract is [`PLUGIN_SYSTEM.md`](./PLUGIN_SYSTEM.md);
this section summarizes the externally relevant pieces. The runnable example is
[`examples/plugins/inbox`](./examples/plugins/inbox) with build/host notes in
[`examples/plugins/README.md`](./examples/plugins/README.md).

### 15.1 Overview and trust model

- **Server plugins** are trusted host-side definitions supplied in `CmsConfig.plugins`
  (`definePlugin`). They register hooks, optional HTTP API routes, and optional panel metadata.
  Cloudflare Workers cannot load server code at runtime, so all server plugin code is bundled
  into the host Worker at deploy time. There is no runtime plugin install/enable/uninstall.
- **Panel UI plugins** are framework-agnostic browser ESM entries built by a host build script
  using `buildPluginAssets` and merged into `CmsConfig.assets`. The panel lazy-loads a plugin
  entry via dynamic `import(entryUrl)`, validates it, and mounts its route views inside the
  existing single panel SPA (one header/sidebar/router/theme/toast shell). Any framework (or
  vanilla DOM) works as long as it produces a browser ESM module implementing the protocol.
- **Trusted first-party model**: server plugins run with Worker privileges; client bundles and
  CSS are public same-origin static assets (no secrets in client bundles). There is **no**
  iframe sandbox, capability sandbox, CSS isolation guarantee, third-party isolation, runtime
  installation, or server-side plugin gate beyond the manifest and API auth/RBAC rules. The
  server is the security boundary; client `canTable`/`canFolder` checks are UX only.
- **No panel component/state sharing**: the protocol does not export panel Svelte components,
  stores, or internals. Integration surfaces are the design tokens, the `PanelHost` API, and
  in-panel route rendering. Automatic Svelte runtime reuse only shares the Svelte **runtime**
  module instance at the build/import-map level when compatible (§15.4); panel components and
  stores are never exposed.
- **Non-goals for v1/v2**: runtime plugin install/enable UI, untrusted/third-party plugin
  isolation, cross-framework panel component/state reuse, new plugin-specific
  `RolePermissions` schema, plugin i18n, nav badges/status polling, plugin settings screens,
  hot reload, server-side plugin dependency ordering, enforced CSS/table namespace isolation
  (conventions only), and public/unauthenticated plugin HTTP endpoints.

### 15.2 Server plugin contract

`definePlugin(def)` is a typed identity helper; `createPluginRegistry` performs fail-fast
validation when wiring is created (first `fetch`/`connect`/`admin`/etc.). Invalid configs throw
a plain `Error` with plugin id/field context instead of returning a 500 response.

```ts
type PluginDefinition = {
  id: string;                    // ^[a-z][a-z0-9-]{0,31}$, unique
  panel?: { label: string; icon?: string; order?: number };
  requires?: PermissionExpr;
  client?: { entry: string; css?: string }; // asset manifest keys
  setup(api: PluginApi): void;   // called once synchronously during wiring
};
```

- `panel` and `client` must be supplied together or both omitted (server-only plugin).
  `panel.label` is trimmed, 1..80 chars; `panel.icon` matches
  `^[A-Za-z][A-Za-z0-9-]{0,31}$` (e.g. `mail`); `panel.order` is finite, default `100`.
  `client.entry` (and optional `client.css`) must be own keys in the host `AssetManifest` with
  JavaScript / CSS content types, under `assets/plugins/<id>/...`.
- `requires` is validated with `validatePermissionExpr`: requirements are
  `{ table, action }` or `{ folder, action }` with `action: 'read' | 'write' | 'delete'`, or
  `{ anyOf: [...] }` / `{ allOf: [...] }` (one level, non-empty). The same evaluator gates
  manifest visibility, plugin API routes, and `ctx.require(expr)`.
- `setup(api)` registers routes with
  `api.route(method, path, handler, { require? })`:
  - `method` must be an exact uppercase member of `GET | POST | PATCH | PUT | DELETE | HEAD`
    (`HEAD` is not implied by `GET`).
  - `path` is a strict template relative to the plugin root (`/` allowed, `:name` params, no
    wildcards/trailing slashes/dot segments/query/fragment/`%`). Routes become ordinary core
    router routes with full template `/plugins/<id><path>`, served under `${apiBase}` (for
    example `GET /admin/api/plugins/inbox/messages`). There is no wildcard catch-all route and
    no second parser. Segments decode exactly once; encoded slashes stay inside one param.
  - Same-method routes whose normalized segment shapes duplicate (e.g. `/a/:id` and
    `/a/:slug`) fail wiring. Plugin routes use static-before-param precedence within the
    plugin namespace; wrong method returns `405` with sorted unique literal `Allow` methods.
  - `require` has the same permission expression grammar per route.
- `api.hook(hook)` appends a hook to the normal hook pipeline. Order is built-in system hooks,
  then `config.hooks`, then plugin hooks in registration order (`config.plugins` order, then
  `api.hook` order). Plugin hooks use the existing hook event grammar/phases/validation;
  `panel.order` never affects hook order. `setup` hooks commonly use `lifecycle.startup` +
  `ctx.input.ensureSchema([...])` to create/evolve tables idempotently (never `_cms_*` tables).
- Registration calls are valid only during the synchronous `setup` call; `setup` throws are
  wrapped with plugin id context.

**HTTP auth, manifest, and handler context**

- All plugin API routes and the manifest route require an authenticated **panel** session:
  missing/empty username → `401 UNAUTHENTICATED`; authenticated caller with `panel !== true`
  → `403 FORBIDDEN` (system callers with `username: null` also get 401). A plugin whose
  `requires` fails → 403 on its routes and it is omitted from the manifest.
- `GET ${apiBase}/plugins` returns `{ data: PanelPluginManifest[] }` with `cache-control:
  no-store`. It includes only panel plugins (`panel` + `client`) whose `requires` passes for
  the session, sorted by numeric `order`, trimmed `label`, then `id`. Each entry is
  `{ id, label, icon, order, route: '/plugins/<id>', client: { entry, css } }` with base-prefixed
  URLs for `entry`/`css` (`css: null` when absent). Manifests never expose hooks, routes,
  permission expressions, or raw asset keys.
- Handler context `ctx` provides `request`, `url`, decoded route `params` (only this route's
  params, plugin id excluded), `query` (`URLSearchParams`), `session` (authenticated panel
  snapshot), `require(expr)`, and caller/request-bound services:
  - `ctx.rows` (`select`, `selectWithAggregates`, `insert`, `update`, `delete`)
  - `ctx.files` (`head`, `get`, `put`, `delete`, `move`, `list`, `movePrefix`,
    `deleteKeys`, `deletePrefix`)
  - `ctx.schema` (`getTable`, `listTables`, `listAllSchemas`, `createTable`, `dropTable`,
    `addColumn`, `dropColumn`, `createIndex`, `dropIndex`)
  These facades never expose raw `CallCtx`/env/secrets; every call forwards the bound caller
  and request to the normal services, so existing RBAC, hooks, validation, caching, and version
  bumps still apply. Schema reads are filtered by table permission (`getTable` throws 403 when
  denied); DDL uses existing table permissions. `ctx.require(expr)` throws canonical 403 when
  denied.
- Handler return values: a `Response` is returned as-is (raw/stream/status); any other value is
  JSON-enveloped as `{ data: value }` (undefined/null → `null`) with 200. Thrown `HttpError`s
  map to the canonical error envelope; unknown errors (including JSON serialization failures)
  map to `500 INTERNAL` with message `"Internal error"` and no details/stack traces.

See `examples/plugins/inbox/server.ts` for a typed example using `lifecycle.startup`
`ensureSchema`, a `rows.insert` `after` hook, `requires`/route permission expressions, and
bound `ctx.rows`/`ctx.files`/`ctx.schema` calls.

### 15.3 Panel client contract and shell integration

`@ikan/cms/panel-client` exports `definePanelPlugin` (typed identity helper),
`PANEL_PLUGIN_API_VERSION` (`1`), and the client protocol types. A plugin client entry is a
self-contained browser ESM module whose **default export** is a `PanelClientPluginDefinition`:

```ts
export default definePanelPlugin({
  apiVersion: 1,
  routes: [
    { path: '/', view: (host, initialProps) => ({ mount, update, unmount }) },
    { path: '/messages/:id', load: async () => createMessageView },
  ],
});
```

- Each route has a strict `path` relative to `/plugins/<id>` and exactly one of `view`
  (factory `(host, initialProps) => view`) or `load` (async factory loader). Duplicate route
  shapes and invalid paths fail module validation in the shell.
- A route view implements `mount(target)` (sync or Promise; owns DOM inside `target`),
  `update(nextProps)` (synchronous; called for query/param changes on the same route
  definition **without remounting**), and `unmount()` (cleanup, may return Promise; shell
  awaits/catches it). Props are fresh snapshots `{ params, query }` (decoded params, first-wins
  query string record). Views should tolerate host disposal via `host.signal` and avoid writes
  after unmount; shell catches factory/mount/update/unmount/load errors.
- `PanelHost` (no `pluginId` or `basePath` fields; use the helpers):
  - `session` / `theme`: `PanelStore` with `get()` and future-only `subscribe(callback)`
    returning an idempotent unsubscribe; shell removes all host subscriptions on disposal and
    isolates subscriber exceptions. Theme values are `'light' | 'dark'`.
  - `canTable(table, action)` / `canFolder(key, action)`: current session permission checks
    (UX only; same semantics as core RBAC helpers).
  - `api(method, path, opts?)` / `pluginApi(method, path, opts?)`: fetch wrappers relative to
    the panel API base and `/plugins/<id>` respectively. Options include `query`, `body`,
    `headers`, `signal`, and `raw: true` (returns the `Response` as-is; otherwise unwraps the
    `{ data }` envelope). Paths are validated (leading slash normalized; no `?`, `#`, `\`,
    control chars, empty/trailing segments, or `.`/`..`); invalid paths reject with a
    validation `ApiError` before any network call. Non-2xx responses throw canonical
    `ApiError` and preserve the panel 401 handling. Host disposal aborts `host.signal` and
    in-flight host API calls.
  - `routes.plugin` / `routes.panel`: `href(subPath?)` returns a base-prefixed browser URL and
    `navigate(subPath?, { replace? })` navigates through the panel SPA router. Plugin targets
    are relative to `/plugins/<id>` (default root). `routes.handleLinkClick(event)` delegates
    native anchor clicks to the panel router interceptor.
  - `toast(message, kind?)` (`'info' | 'success' | 'error'`, default `'info'`) and
    `signal` (aborted when the host is disposed: leaving the route, unmount, logout/session
    loss, or plugin teardown).
- **Panel shell behavior**: the router adds a `plugin` route
  `{ name: 'plugin', params: { id, rest }, query }` for `/plugins/<id>/*` where `rest` is the
  raw percent-encoded remainder validated per segment (dot segments/empty segments/invalid
  encodings are not found); `/plugins` alone is not found. Manifest loading is reactive
  (`loading | ready | error`) with generation/abort guarding and reset on session identity
  changes/logout/401. Nav renders a `Plugins` group after core groups with icon fallback and
  active state, labels are escaped text. Landing/redirect priority for panel sessions is
  tables → files → RBAC roles/users → first accessible plugin manifest → tables fallback;
  explicit `next` deep links survive login. Plugin routes render `PluginScreen` with
  loading/error/retry/not-found states; only manifest-listed plugin entries are imported;
  the client route matcher uses the same shared routing compiler with static-first precedence
  and dot-segment rejection.
- **Lifecycle**: the shell loads the manifest CSS (if any) through a deduplicated,
  ref-counted `<link>` manager (load failure logs a warning and does not block mount; link is
  removed when no active view references it), dynamic-imports the entry with a cache and
  cache-busted retry, validates the module/routes, creates one host per active view, mounts the
  view into a `div.plugin-root[data-plugin-id]` target, queues the latest props if they change
  while mount is pending, calls `update` for query/param changes without remount, and on
  leave/switch/teardown aborts the signal, awaits/catches `unmount`, clears the target, and
  disposes host subscriptions. Stale async mounts are immediately unmounted. View errors show
  a shell error state with Retry (fresh view/host/target); `unmount` errors are logged and
  never block navigation. While the manifest store is loading and no core nav destination
  exists, the shell shows loading rather than the empty state; "Nothing here yet" requires no
  core nav, zero accessible plugins, and a non-plugin route.
- **CSS, tokens, and theme**: plugins may ship at most one CSS file per entry (`client.css`),
  extracted by the build helper. Scope styles under plugin classes or `[data-plugin-id]`; use
  the stable panel custom properties in `src/panel/app.css` (`--bg`, `--surface`,
  `--surface-2`, `--text`, `--muted`, `--border`, `--border-strong`, `--primary*`,
  `--danger*`, `--success*`, `--info*`, `--warning`, `--focus-ring`, `--radius*`,
  `--font-sans`, `--font-mono`, `--overlay`, `--shadow-*`, `--on-primary`, etc.). For extra
  colors define namespaced custom properties; dark overrides go under
  `html[data-theme='dark']` or token values. Do not override `body`/`*`/`:root`/`html`, set
  `data-theme`, mutate `document.documentElement.dataset.theme` or `localStorage['cms-theme']`,
  or implement theme toggles - the panel owns theme and sets `color-scheme`. Plugin JS reads
  `host.theme` if it needs the current theme.

`examples/plugins/inbox/client/index.ts` and `views.ts` show a vanilla DOM plugin using
`definePanelPlugin`, route views with `mount`/`update`/`unmount`, `host.session`/`host.theme`
stores, `canTable`/`canFolder`, typed `pluginApi`, `raw: true` responses, `routes.plugin`
`href`/`navigate`, `routes.panel.href`, `handleLinkClick`, `toast`, and `host.signal` cleanup,
with no framework imports and no DOM access at module scope.

### 15.4 Build workflow and generated assets

Host apps keep a separate build script that calls the core build helper (the core package adds
no runtime dependencies; `vite` remains a host dev dependency used by `@ikan/cms/build`):

```ts
// scripts/build-plugins.ts (host app)
import { buildPluginAssets } from '@ikan/cms/build';

const { assets, clients } = await buildPluginAssets({
  entries: { inbox: 'examples/plugins/inbox/client/index.ts' },
  outFile: 'src/plugin-assets.generated.ts',
});
```

`buildPluginAssets` emits hashed self-contained browser ESM/CSS/assets under
`assets/plugins/<id>/` (at most one extracted CSS file per entry), and writes a generated
module (never hand-edit):

```ts
// AUTO-GENERATED by @ikan/cms/build. Do not edit by hand.
import type { AssetManifest, PluginClientRef } from '@ikan/cms';

export const pluginAssets: AssetManifest = { /* ... */ };
export const pluginClients: Record<string, PluginClientRef> = { /* ... */ };
```

Merge the generated assets into the Worker config and pass the generated client ref into the
plugin definition:

```ts
import { createCms } from '@ikan/cms';
import { d1Driver, r2Store } from '@ikan/cms/cloudflare';
import { panelAssets } from '@ikan/cms/assets';
import { pluginAssets, pluginClients } from './plugin-assets.generated.ts';
import { inboxPlugin } from './plugins/inbox/server.ts';

const cms = createCms<Env>((env) => ({
  basePath: env.CMS_BASE_PATH ?? '/admin',
  adminRole: env.CMS_ADMIN_ROLE ?? 'admin',
  secret: env.CMS_SECRET,
  sql: d1Driver(env.DB),
  blob: r2Store(env.MEDIA),
  assets: { ...panelAssets, ...pluginAssets }, // existing asset handler serves both
  plugins: [inboxPlugin({ client: pluginClients.inbox })],
}));
```

- The existing asset handler serves all `AssetManifest` keys under `basePath` with existing
  caching; plugin asset URLs in the manifest endpoint are already base-prefixed, so `/admin`,
  `/`, and `/foo/bar` work without plugin-side URL building. Plugin JS/CSS must remain
  self-contained ESM (relative imports/chunks only, except Svelte runtime specifiers left to
  the panel import map by automatic reuse below) and must not contain secrets.
- **Automatic shared package chunks**: `buildPluginAssets` needs no shared-package
  configuration. During pass 1 it builds each plugin entry and records every bare package
  import transitively across the entry's module graph, including bare imports inside package
  modules and static CJS `require("...")` usage. Virtual/internal ids, relative/absolute
  paths, host-project alias targets (including aliases that match the host package name),
  node builtins, and unresolved/non-package ids are ignored and not auto-shared.
  Package identity is `(name, resolved version, canonical real package directory)`. Sharing
  is grouped by identity: when an identity is used by at least two distinct plugin entries,
  all used subpath facades of that identity are promoted, so e.g. `pkg/a` + `pkg/b` share
  internal modules/state through common chunks. Single-entry identities, different versions,
  and same name/version from different resolved directories stay private.
- **Shared build and facades**: one multi-entry Vite/Rolldown shared build emits the promoted
  facades and common chunks under `assets/shared/auto/` (all hashed; referenced shared
  chunks/CSS are included in `pluginAssets`, and unreferenced shared assets are pruned from
  the final manifest). Plugin imports are rewritten to relative facade URLs; cross-package
  and internal shared modules use relative common chunks from the same build, so cycles are
  supported by Rolldown common chunks (never a build failure). Facades are narrowed to the
  union of bindings needed from each specifier across all modules in all using entries
  (named, default, re-export, side-effect-only; namespace imports, `export *`, dynamic
  `import()`, ambiguous syntax, or CommonJS fall back to export-all plus captured required
  CJS export handling), so unused exports are tree-shaken while required bindings are never
  lost.
- **Shared CSS and CJS safety**: all shared CSS reachable from each facade (including CSS
  attached to common or dynamic/lazy chunks) is associated through chunk metadata and loaded
  through each using plugin's `client.css` wrapper as relative `@import` statements followed
  by the plugin's own CSS; one CSS asset per plugin remains and orphan shared CSS is not
  emitted. The shared build includes the host `vitePlugins` so custom package transforms
  work; a failed shared build or missing/unrepresentable required CJS exports (for example
  dynamic getter/object-literal exports) fall back to private per-entry bundling with a
  warning. If CJS code outside shared package facades `require()`s a specifier, that
  specifier is conservatively excluded from auto-sharing (and from panel Svelte
  externalization for that graph) with a warning, and no runtime `require` shim is emitted.
  Warnings only appear when sharing would otherwise be considered (single-entry CJS getter
  usage stays silent).
- **Automatic panel Svelte runtime reuse**: no option is required. The panel build emits
  shared Svelte runtime facade chunks into `panelAssets`, `panelRuntime` metadata
  (`{ svelte: { version, specifiers } }`), and an import map in panel `index.html` with
  relative shared chunk URLs. When an entry graph imports Svelte runtime specifiers
  (`svelte` / `svelte/*`), the helper loads `panelRuntime` from the installed
  `@ikan/cms/assets` (or the test/advanced `panelRuntime` override). Every resolved Svelte
  package identity/version reachable in that entry graph (including nested `node_modules`)
  must be package `svelte` at exactly `panelRuntime.svelte.version`, every used specifier
  must be mapped, and no module in the graph may CJS-`require` a Svelte runtime specifier.
  When satisfied, those runtime bare specifiers are automatically left external in plugin JS
  (and eligible shared chunks) for the panel import map, excluded from auto-shared plugin
  package detection, and not copied into `pluginAssets`.
- **Svelte fallback**: if `panelRuntime` is unavailable, any reachable Svelte identity/version
  differs, a used specifier is unmapped, or a CJS module requires Svelte, that entry gets a
  warning and falls back to normal private or auto-shared Svelte runtime bundling (the build
  still succeeds). Multiple entries with the same mismatched Svelte identity may auto-share
  it under `assets/shared/auto/`. If a shared package imports Svelte but its using entries
  disagree on panel-share eligibility, the package is kept private per entry with a warning
  instead of bundling a contradicting runtime copy into a shared chunk. Svelte runtime
  transitive dependencies are not auto-shared or pruned as orphan assets when Svelte itself
  is panel-externalized; non-Svelte packages continue auto-sharing, and entries without
  Svelte imports never reference the import map. The protocol (`definePanelPlugin`,
  `PanelHost`, route views) is unchanged either way, and panel components/stores are never
  exposed.
- **No removed build options**: passing `shared` or `sharePanelSvelte` to
  `buildPluginAssets` (even as an own property whose value is `undefined`) is rejected with a
  clear error; sharing and Svelte runtime reuse are always auto-detected.

### 15.5 Example plugin and verification

- [`examples/plugins/inbox/server.ts`](./examples/plugins/inbox/server.ts) exports
  `inboxPlugin({ client })` (`definePlugin` with panel metadata, `requires`, startup
  `ensureSchema`, a `rows.insert` `after` hook, and routes using `ctx.rows`/`ctx.files`/
  `ctx.schema` and permission expressions).
- [`examples/plugins/inbox/client/index.ts`](./examples/plugins/inbox/client/index.ts) +
  `views.ts` + `style.css` show the framework-agnostic client protocol in vanilla DOM with
  token-based scoped CSS.
- [`examples/plugins/README.md`](./examples/plugins/README.md) documents the host build script,
  generated module, Worker config merge, automatic shared-chunk and Svelte runtime reuse
  behavior, and manual verification steps.
- `node --test test/plugin-example.test.ts` validates the example server definition through
  `createPluginRegistry` with fixture assets (routes/hooks/requirements/manifest URLs), the
  client default definition through `validatePluginModule`/shared route matching, and the
  vanilla views' mount/update/unmount behavior with fake host/target objects. The example is
  also typechecked transitively by `npm run typecheck`.
