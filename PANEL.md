# Admin Panel: Implementation Plan

Extension of `PLAN.md` for the admin UI (the deferred Wave 8). When this plan and `PLAN.md`
differ on panel/engine additions below, these amendments win.

> **Frozen contracts** are marked `[FROZEN]`. Subagents must not change frozen files/signatures
> or contracts without the lead amending this document first. Wave > review flow matches
> `PLAN.md` §6–§7: lead runs `npm run typecheck && npm test` (and `npm run test:integration`
> where relevant) after each wave, checks layering/ownership, accepts or resumes.

---

## 1. Decisions (locked)

| Topic | Decision |
|---|---|
| Panel access | **Explicit per-role `panel_access` flag** (`_cms_roles.panel_access`, 0/1). Seeded `adminRole` gets 1, public `''` can never have 1. No backfill/migration logic (nothing deployed). |
| Gate location | Client-side after auth: login/me snapshot exposes `panel`, `panel !== true` → dedicated "No panel access" screen. API endpoints stay RBAC-authoritative (no server-side panel gate, app bundle is public because login must load). |
| UI permissions | Capability-driven: a role with `panel` access but limited permissions sees only what it can do. Client uses shared `canTable`/`canFolder` from `src/core/permissions.ts` against the server-returned permission maps. |
| Forgot / reset password | **Not in scope.** No forgot-password, no reset token endpoints, no mailer hooks. |
| Change password | Authenticated account menu item → existing `POST /auth/password { currentPassword, newPassword }` (204). Admin password reset happens in RBAC user editor via `PATCH /items/_cms_users/:username { password }`. |
| Row pagination total | **Aggregate field in the request**: `?aggregate=count` returns `meta.aggregates.count`. Not a `count=1` flag, extensible to future aggregates. |
| Filesystem | Svelte app modeled on `~/Dev/vaultbox/web/src/apps/files` (GNOME-Files-like), using our files API plus the P0 additions below. Floating bottom-right action button: `+` when nothing selected, `⋯` (with count badge) when selection active. |
| Folders / `.keep` | R2 has no empty folders. "New folder" PUTs a zero-byte `<dir>/.keep`. **API hides dotfiles (including `.keep`) from listings by default**, `includeHidden=1` includes them. Panel keeps `.keep` hidden from display even when show-hidden is on. Server-side folder move/delete prefix listings include hidden keys, so markers move/delete with their folders automatically. |
| Stack | Svelte 5 + Vite + TypeScript under `src/panel/`. Built into the embedded `AssetManifest` exported as `@ikan/cms/assets`. No UI component library, minimal well-known devDeps only. Generated manifest committed so hosts using `file:../ikan-cms` deploy without a separate panel build. |
| Base path | Runtime-injected (`__CMS_BASE_PATH_JSON__` replaced by asset handler) so the panel works at `/admin`, `/`, `/foo/bar`, etc. History-API routing (no hash). |
| Rename table/column | Out of scope (engine has no such endpoints). Table editor covers create/drop table, add/drop column, create/drop index. |
| BLOB editing | Read-only in row forms (HTTP JSON cannot carry binary). |
| Lockout guards | None (removed by design in PLAN §4.7). RBAC UI shows an advisory warning. Recovery is a `lifecycle.startup` hook + `hashPassword` / raw SQL. |

---

## 2. Engine prerequisites (P0)

All changes must keep `PLAN.md` invariants (canonical case-insensitive table identity, no runtime
deps, layering, parameterization, etc.). Lead amends `src/types.ts` + `PLAN.md` contracts first.

### 2.1 Auth / RBAC / session snapshot

**Types (`src/types.ts`)** `[FROZEN, lead edits]`
```ts
export type RoleAccess = { panel: boolean; permissions: RolePermissions };
export type RoleRow = {
  name: string;
  panel: boolean;
  tablePermissions: Record<string, Action[]>;
  folderPermissions: Record<string, Action[]>;
};
export type Caller = {
  username: string | null;
  role: string;
  system: boolean;
  panel: boolean;
  permissions: RolePermissions;
};
export type SessionInfo = {
  username: string;
  role: string;
  panel: boolean;
  permissions: RolePermissions;
};
```

**System table `_cms_roles`** (in `src/auth/system.ts` spec + seed SQL):
```sql
name               TEXT NOT NULL PRIMARY KEY,
panel_access       INTEGER NOT NULL DEFAULT 0,
table_permissions  TEXT,
folder_permissions TEXT
```
- Seed `''`: `(name, panel_access, table_permissions, folder_permissions) VALUES ('', 0, NULL, NULL)`.
- Seed `adminRole`: `(?, 1, '{"*":["read","write","delete"]}', '{"*":["read","write","delete"]}')`.
- No backfill/upgrade logic.

**AuthSystem**
- Internal cache becomes `ByteLru<RoleAccess>` under the existing versioned key
  `p|v1|${versions.get('_cms_roles')}|${role}` (same TTL/bytes/config, parsing via
  `parseRolePermissions`). Missing role → `{ panel: false, permissions: { tables: {}, folders: {} } }`.
- `accessFor(role: string): Promise<RoleAccess>` (new). `permissionsFor(role)` kept as a wrapper
  returning `.permissions` (existing callers/tests unchanged).
- `getRole` maps `panel = Number(row.panel_access) === 1`.
- Role writes through `/items/_cms_roles` bump `_cms_roles` version → access cache invalidated
  immediately in-isolate (panel toggles/permission edits visible within TTL cross-isolate, same as
  permissions).
- `role` in session cookie is unchanged, `panel`/`permissions` are looked up per request via
  `accessFor(role)` as today.

**Caller helpers (`src/auth/caller.ts`, `src/create.ts`)**
- `anonymousCaller(permissions?: RolePermissions)` → `panel: false`.
- `adminCaller(adminRole: string, access: RoleAccess)` and `roleCaller(role: string, access: RoleAccess)`
  take the full `RoleAccess`, `createCms.as/admin/asUser/connect` use `auth.accessFor(...)`.
- `resolveCaller`: cookie valid → `access = await auth.accessFor(payload.r)`. Returns
  `{ username: payload.u, role: payload.r, system: false, panel: access.panel, permissions: access.permissions }`.
  `resolveCaller` dispatches the `auth.authenticate` event hook (`HOOKS_PLAN.md` §3.4): a `before`
  hook may set `ctx.input.caller` to a full `Caller` (short-circuit success; host sets `panel`,
  document) or `null` (short-circuit anonymous); `after` hooks may replace `ctx.result`. Left
  `undefined`, cookie resolution runs; missing/invalid cookie or final `null` →
  `anonymousCaller(await auth.accessFor('').then(a => a.permissions))` (panel false). Explicit
  programmatic `opts.caller` bypasses `auth.authenticate`.

**System hooks (`src/auth/system-hooks.ts`, built-in `Hook[]`, registered before user hooks)**
- `rows.insert` / `rows.update` `before` hooks matched to `_cms_roles`: `panel_access` if present
  must be boolean or 0/1 (also accept '0'/'1'
  from raw clients? accept boolean or number 0/1 or string '0'/'1' → canonicalize to 0 or 1, anything
  else VALIDATION). If the target/created role name is `''` (public) and canonical panel is 1 →
  VALIDATION `'public role cannot have panel access'`, on insert without `panel_access`, DB default 0.
- `rows.delete` `before` matched to `_cms_roles` blocks deleting built-in/in-use roles;
  `auth.login` `after` validates the final `result.role` is a string and exists in `_cms_roles`;
  `_cms_users` `rows.*` hooks cover validation, hashing, and `password_hash` stripping
  (`HOOKS_PLAN.md` §3.7). User hooks are trusted and may mutate input after built-in `before` hooks.
- No lockout guard changes.

**Auth routes (`src/http/routes/auth.ts`)**
- `POST /auth/login` (on success): resolve `access = await auth.accessFor(result.role)`, respond
  `200 { data: { username, role, panel: access.panel, permissions: access.permissions } }` + cookie.
  `auth.login` hooks run around credential verification; bad credentials throw
  `401 UNAUTHENTICATED 'Invalid credentials'` so `error` hooks observe failures, and the system
  `auth.login` `after` hook validates final `result.role`.
- `GET /auth/me` (authenticated): `200 { data: { username, role, panel: caller.panel, permissions: caller.permissions } }`.
  Anonymous/system (username null) → 401 as today.
- `/auth/logout` dispatches `auth.logout` around cookie clearing; `/auth/password` calls
  `auth.changePassword(..., ctx)` (explicit `CallCtx`) and dispatches `auth.password`; secrets are
  never exposed in hook context.

### 2.2 Aggregate query support (`aggregate=count`)

**Types**
```ts
export type AggregateSpec = { fn: 'count'; column: '*'; alias: 'count' }; // future: sum/avg/min/max + column
```

**Query (`src/core/query/`)**
- `compileAggregate(dialect, schema, query: SelectQuery, spec: AggregateSpec): SqlFragment` in
  `compile.ts`: validates `query.filter` columns via `validateFilter` (or expects validated
  filter), emits `SELECT COUNT(*) AS "count" FROM "t" [WHERE …]` with bound params, alias quoted via
  `dialect.quote`. Fn is a whitelist (only `count`), column `'*'`.
- HTTP parsing helper `parseAggregates(raw: string | null): AggregateSpec[]` (in `src/http/query.ts`
  or a small `aggregates` helper): absent/empty `''` → `[]`, comma-separated tokens trimmed
  (empty tokens VALIDATION). Only `count` allowed (unknown → VALIDATION). Duplicate `count` →
  VALIDATION, alias always `'count'`.

**RowsService (`src/core/rows-service.ts`)**
- Add to `RowsService`:
  ```ts
  selectWithAggregates(table: string, query: SelectQuery, aggregates: AggregateSpec[], ctx: CallCtx):
    Promise<{ rows: Row[]; aggregates: Record<string, number> }>;
  ```
- Pipeline: initial schema lookup → RBAC `read` → **one** `rows.select` event dispatch (single
  `before` phase with mutable `{ table, query }`; if `before` changes `table`, schema is
  re-resolved for final input) → `validateSelectQuery` on final query → rows path exactly like
  `select` (compile/cache `q|…`; clone cached rows before `after` only when a matched hook has
  `after`) → for each aggregate: compile from the same final `query.filter` (ignores
  select/sort/limit/offset), cache key `c|v1|${versions.get(finalName)}|${fragment.sql}|${JSON.stringify(fragment.params)}`
  in the same `ByteLru<Row[]>` storing `[{ n: total }]` → result `{ [alias]: Number(...) }`.
  `after` hooks mutate `ctx.result` rows only, never aggregate values.
- `select` uses the same `rows.select` dispatch (no separate select-specific hook API).

**HTTP `/items/:table` list**
- Query params (existing): `filter`, `select`, `sort`, `limit`, `offset`.
- New: `aggregate=count` (see parsing). When non-empty: call `selectWithAggregates`, return
  `json(rows, 200, { limit, offset, aggregates })`. When absent: existing
  `json(rows, 200, { limit, offset })`.
- `CmsClient` / `RowQueryInput`: add `aggregates?: Array<'count'>`, `list(...)` returns
  `{ data, meta: { limit, offset, aggregates?: Record<string, number> } }`. No `CmsClient.query(aggregate)` needed.

**Semantics tests**: count respects filter/search. Ignores limit/offset (offset past end still
returns total). Shares the final `rows.select` `before` filter; `after` hooks affect rows only,
never `meta.aggregates.count`; RBAC read required. Cache hit on repeat + invalidation on write/DDL.
Unknown aggregate/duplicates → 400. System table `_cms_users?aggregate=count` allowed with read
permission (counts rows, no hash exposure).

### 2.3 DDL: drop index

- `SchemaService.dropIndex(table: string, name: string, ctx: CallCtx): Promise<TableSchema>`:
  initial identifier/system-table validation + `delete` RBAC (`SchemaService` owns DDL RBAC and
  takes a required `CallCtx`), then dispatches one `schema.dropIndex` event with mutable
  `{ table, index }` input (trusted `before` retargeting; final input structurally validated, RBAC
  not re-run); operation validates identifiers, table system → VALIDATION 400, table missing → 404,
  index must exist on that table (else 404), rejects SQLite internal `sqlite_autoindex_*`/`sqlite_*`
  (VALIDATION 400), runs `DROP INDEX "<name>"`, maps SQLite errors to VALIDATION 400, bumps
  version/invalidates caches, returns fresh schema.
- Route `DELETE /tables/:table/indexes/:name` parses params and calls `schema.dropIndex(table, name,
  callCtx(ctx))`; DDL RBAC lives in `SchemaService` (shared by hooks and routes), returning
  200 `{ data: TableSchema }`.
- All SchemaService DDL mutation methods (`createTable`, `dropTable`, `addColumn`, `dropColumn`,
  `createIndex`, `dropIndex`) take a required `CallCtx` and dispatch their `schema.*` events;
  `ensureSchema` remains hook-free. `dropIndex` is also available programmatically. Tests for
  guards/permissions/hooks/caches.

### 2.4 Files: move/batch delete, conditional PUT, hidden filtering

**Error code** `[FROZEN, lead edits]`: add `'PRECONDITION_FAILED'` to `ErrorCode` with status 412.

**`POST /files/move`**
- Body (JSON, `coerceBody`): `{ from: string; to: string; overwrite?: boolean }`
  - `from`/`to` normalized via `normalizeKey` (VALIDATION on bad path), strings required, `overwrite`
    boolean default false. `from === to` → VALIDATION.
  - Permissions (file-service helpers): source requires `read` + `delete` (`canFolder`, denied 401/403),
    destination requires `write`, destination `to` must be non-directory (no trailing slash already).
  - Hook: one `files.move` event dispatch with mutable `{ from, to, overwrite? }` input and
    caller/request meta before any R2 operation (`HOOKS_PLAN.md` §3.4); `before` throw denies.
    Final mutated paths are re-normalized/validated before blob operations; folder RBAC is not
    re-run on trusted hook retargeting.
  - Behaviour: `blob.head(from)` null → 404. If `blob.head(to)` exists and `!overwrite` → 409 CONFLICT.
    Otherwise `blob.get(from)` (object) → `blob.put(to, object.body, { contentType: object.contentType, custom: head.custom })`
    → `blob.delete(from)`. Copy-then-delete is not atomic (R2 has no rename), which you should document. If put fails
    source remains. If delete fails return error after destination written. Response `200 { data: BlobMeta }`
    (destination meta).
  - FileService method `move(from, to, opts: { overwrite?: boolean }, ctx: CallCtx): Promise<BlobMeta>`.

**Server-driven folder move and batch delete** (extends the P0 contract, HTTP routes + FileService):
- Folder move uses the same `POST /files/move` route when **both** `from` and `to` end with `/`.
  Body `{ from, to, overwrite?, limit?, cursor? }`: mixed slash forms, root prefixes (`""` after
  normalization), and any overlapping prefixes (equal, destination inside source, or source
  inside destination, checked in both `startsWith` directions) → `400 VALIDATION`. `limit` is an integer
  `1..1000` (default `1000`), `cursor` a non-empty string. `FileService.movePrefix(fromPrefix,
  toPrefix, { overwrite, limit, cursor }, ctx)` first runs a **prefix-level RBAC preflight**
  (`read`+`delete` on the source prefix, `write` on the destination prefix) before any listing
  (anonymous `401` / unauthorized `403`, zero R2 calls even for empty prefixes), then lists one
  page of source keys (prefix listing includes hidden `.keep`/dotfiles), runs **per-object
  preflight** before any write: RBAC (`read`+`delete` source, `write` destination, any explicit
  deny aborts the whole page with no writes), then prepares one `files.move` event occurrence per
  object and runs **all** `before` phases before any mutation (a `before` throw aborts the whole
  page with no writes; failing item's `error` hooks run), re-normalizes/validates final mutated
  paths, runs conflict `head` checks on final destinations when `overwrite` is not true
  (`409 CONFLICT`, nothing moved), then executes sequential best-effort copy-then-delete
  (non-atomic) with per-item `after`/`error` phases (an item `after` throw is recorded as that
  item's failed entry) and returns `{ moved: [{from,to}], failed: [{from,to,code,message}], nextCursor }`.
  Per-item failure messages for non-`HttpError`s are `'Internal error'` (no driver leak). Callers
  repeat with `cursor` until `nextCursor` is `null`.
- Batch delete is `POST /files/delete` with **exactly one** of `{ keys: string[] }` (non-empty,
  ≤1000 entries, normalized + deduped, `limit`/`cursor` rejected) or `{ prefix, limit?, cursor? }`
  (normalized non-empty non-root prefix, root `""`/`"/"` → `400 VALIDATION`, prefix-level
  `delete` permission covering the prefix is checked before listing). Both modes list keys,
  preflight `delete` RBAC per key before any deletion (any denial aborts with `403`/`401` and no
  writes), prepare one `files.delete` event occurrence per key and run all `before` phases before
  any deletion (a `before` throw aborts with no writes; failing item's `error` hooks run), then
  delete sequentially best-effort with per-item `after`/`error` and sanitized failure messages and
  return `{ deleted: string[], failed: [{key,code,message}], nextCursor }`
  (`nextCursor: null` for keys mode, loop cursor for prefix mode). Prefix delete includes hidden
  keys (`.keep` markers). `FileService.deleteKeys(keys, ctx)` and
  `FileService.deletePrefix(prefix, { limit, cursor }, ctx)` expose the same behavior.
- The panel is **cursor-driven**, not recursive-listing-driven: it loops `nextCursor`, shows
  merge/overwrite prompts, uses the returned `moved` pairs for undo, and surfaces `failed`
  entries. Real R2 `Bucket.delete` is idempotent (`void`). The adapter maps it to success, so a
  missing key in keys-mode delete is currently reported in `deleted` rather than `failed
  NOT_FOUND` on R2.

**Conditional `PUT /files/<key>`**
- Before writing, parse request headers:
  - `If-Match`: list of entity-tags (comma-separated, quoted `"etag"` or raw etag, or `*`). Requires
    existing object whose etag matches one token (`*` = any existing). No existing or mismatch/absent
    etag → 412 `PRECONDITION_FAILED`.
  - `If-None-Match`: `*` → fail 412 if object exists. (Other tokens: not required for UI, treat as
    unsupported/ignored or same matching as `If-Match`. Document that only `*` is supported. Other values
    ignored.)
  - Evaluate checks via `blob.head(key)` before `put` (best-effort and not atomic, since the R2 binding has no
    conditional-put guarantee in our `BlobStore`, note as platform caveat). Body not consumed on 412.
- Then existing PUT path (permission write, content-type header, stream body) → `200 { data: BlobMeta }`.
- Tests: If-None-Match `*` new succeeds/exists 412, If-Match wrong/right/`*`/missing etag. No headers
  unchanged. Permissions still first? Order: permission check → prefetch head/preconditions → 412.
  Body not needed for preconditions.

**Listing hidden files**
- `GET /files` and `GET /files/<dir>/`: accept query `includeHidden=1` (exactly `'1'`, absent/other
  values = false, unknown params ignored).
- `FileService.list(dir, opts: { cursor?; limit?; includeHidden? }, ctx)`: when `includeHidden` is not
  true, filter out entries after mapping: any folder/file whose final path segment starts with `.`
  (e.g. `.keep`, `.DS_Store`, folder `.git/`). Cursor still comes from `blob.list` (pages may be
  shorter than `limit`, UI shows "Load more" when cursor non-null).
- Direct `HEAD/GET/PUT/DELETE /files/<key>` on dotfile keys still works (no restriction).
- Tests: `.keep` hidden in root and inside dir, `includeHidden=1` shows it. Hidden folder prefix
  hidden, cursor still advances. No change to permission checks.

### 2.5 Asset base-path injection & panel build pipeline

- `src/http/assets.ts`: `createAssetHandler(manifest, basePath)` substitutes base path in
  `index.html` **on every serve** (root, `/index.html`, and SPA fallback):
  replace the literal token `__CMS_BASE_PATH_JSON__` in the string body with
  `JSON.stringify(basePath)` with `<` escaped as `\u003c` (script-safe). Recompute Content-Length
  and ETag/cache headers from substituted body (index stays non-immutable/revalidate). `assets/*`
  hashed bodies untouched.
- `package.json` `[FROZEN, lead edits]`: devDeps `svelte`, `@sveltejs/vite-plugin-svelte`, `vite`,
  `svelte-check` (versions compatible with host Svelte 5, isolated in `cms/node_modules`).
  Scripts: `"panel:build"` (vite build + manifest generator), `"panel:dev"` (vite dev server for UI
  iteration), `"panel:check"` (svelte-check), keep `test`, `typecheck`, `test:integration`.
- `src/panel/` Vite app (own `tsconfig.json`, `vite.config.ts`, `index.html` containing the sentinel
  script), build output → generator script (in `scripts/`) writes `src/panel/assets.generated.ts`:
  ```ts
  export const panelAssets: AssetManifest = {
    'index.html': { body: '…__CMS_BASE_PATH_JSON__…', contentType: 'text/html; charset=utf-8' },
    'assets/index-<hash>.js': { body: '…', contentType: 'text/javascript; charset=utf-8' },
    'assets/index-<hash>.css': { body: '…', contentType: 'text/css; charset=utf-8' },
    // any other emitted files; hashed assets under assets/ → immutable cache
  };
  ```
  `src/assets.ts`: `export { panelAssets } from './panel/assets.generated.ts';` (remove placeholder
  alias, `panel:build` is run before final verification and the generated file is committed).
- `Panel` is not part of root `tsconfig.json` include (`src/panel/**` excluded, `src/assets.ts`
  importing generated manifest remains clean). Panel typecheck via `npm run panel:check`.
- Host wiring unchanged: `import { panelAssets } from '@ikan/cms/assets'` → `config.assets = panelAssets`.

### 2.6 Contract summary for P0

| Change | Where |
|---|---|
| `panel_access` column + seed + system `rows.*` hook validation + `RoleAccess`/`Caller.panel`/`RoleRow.panel` + `accessFor` + login/me snapshot | auth/types/create |
| `AggregateSpec`, `parseAggregates`, `compileAggregate`, `RowsService.selectWithAggregates`, `?aggregate=count`, client `aggregates` | query/rows-service/http/client |
| `dropIndex` + `DELETE /tables/:table/indexes/:name` (`schema.dropIndex` event, CallCtx) | schema/routes |
| `POST /files/move` (object + folder modes), `POST /files/delete` (keys + prefix modes), FileService.move/movePrefix/deleteKeys/deletePrefix, `files.move`/`files.delete` event hooks, conditional PUT + `PRECONDITION_FAILED`(412), `includeHidden=1` default-hide dotfiles | files/routes/errors |
| Base-path sentinel substitution, panel build scripts, `panelAssets` generated | assets/build |

Update `PLAN.md` frozen contracts for the above as lead edits before Wave UI-0.

---

## 3. Panel architecture

### 3.1 Layout

```
src/panel/
  index.html                     # includes base sentinel bootstrap
  main.ts                        # mounts App
  app.css                        # tokens, layout, components (hand CSS)
  lib/
    api.ts                       # fetch client: envelope parsing, HttpError shape, session, files, items, tables, roles
    session.svelte.ts            # session state + boot/login/logout/change-password + permission helpers
    router.svelte.ts             # history router with basePath, route matching
    capabilities.ts              # canTable/canFolder re-export + helpers (canAnyTable, hasWildcard, canAccessPanel)
    query.ts                     # filter DSL builder/escaping/coercion, sort/limit/offset URL state, aggregate param
    files-state.ts               # path stack, sorting, hidden, selection, move plans, formatting (size/date)
    format.ts                    # value/date/size renderers, error messages
    toast.svelte.ts              # transient notifications
  components/                    # shared: Modal, Drawer, Confirm, ToastHost, EmptyState, Spinner, Field, Badge, Menu, Breadcrumb, Tabs
  screens/
    Login.svelte
    NoAccess.svelte
    AccountMenu.svelte           # change password dialog + logout (used in shell)
    TablesList.svelte
    Rows.svelte                  # row browser
    RowForm.svelte               # add/edit modal
    FilterBuilder.svelte
    TableEditor.svelte           # create/edit schema
    Files.svelte                 # explorer shell + listing
    FileFAB.svelte               # + / ⋯ floating action button + menu/sheet
    FileDialogs.svelte           # new folder/file, properties, rename, confirm overwrite/delete
    RbacRoles.svelte
    RbacRoleEditor.svelte
    RbacUsers.svelte
  assets.generated.ts            # generated (committed) by panel:build
```

No runtime deps beyond Svelte. No router/grid/UI library, icons inline SVG, fetch API native.

### 3.2 Routing & runtime base

- Bootstrap: `index.html` sets `window.__CMS_BASE__` from the sentinel-substituted JSON value.
  `api.ts` computes `apiBase = `${base}${base === '/' ? 'api' : '/api'}`` and asset URLs accordingly.
- Routes (relative to base): `/login`, `/tables` (create table via `/tables?new=1`, so a table
  named `new` can still be opened at `/tables/new`), `/tables/:table`,
  `/tables/:table/edit`, `/files`, `/files/*path`, `/rbac/roles`, `/rbac/roles/:name`, `/rbac/users`,
  `/plugins/:id` and `/plugins/:id/*rest`, and redirect `/` → the session landing route
  (`/tables`, `/files`, RBAC, or the first accessible plugin manifest; §8 below), or `/login`
  if unauthenticated. Unknown → NotFound screen.
- History API pushState, popstate handled, anchor clicks intercepted for internal routes, modifier
  clicks open normally. SPA fallback already served by asset handler for extensionless paths.
- URL query state for row browser (`sort`, `filter`, `q`, `limit`, `offset`), file path in pathname.

### 3.3 API client & session

- `api.ts`: `request(method, path, { query, body, headers })` → parses JSON envelope. Throws
  `ApiError(status, code, message)` on non-2xx, `files` helpers for binary GET/PUT/HEAD with raw
  `Response`/streams and Range/download, `upload(key, file, opt?: { ifMatch?: etag; ifNoneMatch?: true })`.
- Session store (`session.svelte.ts`):
  - `session: SessionInfo | null`, `boot()` calls `GET /auth/me`, 401 → unauthenticated. Success →
    set session. If `panel !== true` show `NoAccess`.
  - `login(identifier, password)` posts login, stores returned `SessionInfo`, 401 error shown without
    enumeration.
  - `logout()` posts logout, clears session → `/login`.
  - `changePassword(current, next)` posts `/auth/password`. Success toast, dialog closes, 403 shows
    "current password incorrect", 400 validation.
  - 401 anywhere → clear session + redirect `/login?next=…`, 403 → inline permission message.
- Permission helpers: `canTable(session.permissions, table, action)`, `canFolder(...)` imported from
  `../../core/permissions.ts` (source-shared exact semantics), derivatives:
  `canAnyTableAction`, `hasWildcardTable(action)`, `canReadTable(table)` etc. All nav/buttons gated
  by these.

### 3.4 Capability matrix (what UI shows)

| Caller capability | Visible / enabled |
|---|---|
| `panel === false` | NoAccess screen only (username + logout). |
| Any table read (explicit or `*`) | Tables nav, list shows only `/schema` tables (server-filtered) with badges for R/W/D. |
| Table `read` | Open rows, search/filter/sort/pagination, aggregate count. |
| Table `write` | Add row, edit row, add column, create index, create table (for a new name only if permission matches it, e.g. `*`). |
| Table `delete` | Delete row, drop column, drop index, drop table. |
| Any folder `read` (or `*`) | Files nav, browse readable folders, download/preview/properties. |
| Folder `write` | Upload/new file/new folder, destination of move/rename. |
| Folder `delete` | Delete, source of move/rename (also needs read + dest write). |
| `read` on `_cms_roles` | RBAC → Roles (list/editor load), write enables save/create/panel toggle, delete enables delete, `panel_access` editable only with write on `_cms_roles`. Write/delete-only roles use the API directly, no RBAC UI. |
| `read` on `_cms_users` | RBAC → Users, write enables create/edit/password reset, delete enables delete. |
| None of the above (only panel) | Empty shell with "Nothing accessible for your role" + logout. |

Server remains source of truth, and controls are hidden/disabled client-side to match.

---

## 4. Screens

### 4.1 Login & account

- **Login** (`/login`): username-or-email + password. Submit disabled while pending. Error banner for
  401/400. No "forgot password" link, on success navigate to `next` (validated internal path) or
  `/tables`. If session has `panel !== true` after login → NoAccess view.
- **Shell header**: app title, nav (Tables/Files/RBAC sections), user chip → popover menu:
  - "Signed in as <username> · <role>"
  - **Change password** → modal: current password, new password, confirm (min 8, match). Submit →
    `POST /auth/password`. Errors inline (403/400). Success toast + reset fields, note current session
    stays valid until expiry.
  - **Logout**.
- **NoAccess**: centered card "Your role does not have panel access", username/role, logout button.

### 4.2 Tables list (`/tables`)

- Data: `GET /schema`, cards/table: name, column count, index count, permission badges (read/write/delete).
- Actions: open Rows, open Edit schema (if write/delete on table), "New table" button shown when
  `hasWildcardTable('write')` (navigates to `/tables?new=1`, server enforces).
- `_cms_roles`/`_cms_users` appear as normal tables when caller has permissions, DDL/edit-schema
  controls hidden for `_cms_*` (engine forbids DDL anyway).
- Empty state differentiates "no tables visible to your role" vs no tables exist, refresh button.

### 4.3 Row browser (`/tables/:table`)

URL state: `?q=&filter=&sort=&limit=&offset=` (defaults: limit 50, offset 0, sort = pk asc).

- **Schema**: `GET /schema` cache in panel, find table. Missing/forbidden → friendly error.
- **Default sort**: single primary key ascending (or `[]` if no single PK/composite). If
  `primaryKey.length !== 1`, show info banner "This table has no single-column primary key, so rows are
  read-only (editing/deleting disabled)" and hide edit/delete buttons.
- **Toolbar**:
  - Quick search input (applies on submit/Enter): builds `~` contains OR across TEXT columns
    (excluding generated? include generated readable TEXT? exclude generated to keep simple, include
    all non-generated TEXT). If no TEXT columns hide the input. Quotes escaped (`'` → `''`).
  - Filter builder popover/drawer: rows `{column, op, value}` + mode for null (`== null`, `!= null`),
    ops `== != < <= > >= ~`, value input coerced by column type (INTEGER/REAL → number literal, TEXT →
    quoted string, true/false literal allowed), AND/OR join selector, add/remove rows, clear. Shows
    generated filter expression preview and an editable raw-expression field (round-trips, server
    validates with 400 shown inline). Combined query: `(qExpr) && (filterExpr)`.
  - Refresh button, row count display: `meta.aggregates.count` when available → “1–50 of 123”,
    otherwise range only.
- **Aggregate count**: every list request includes `aggregate=count`, total drives range label,
  last-page calculation, prev/next disabling. Count independent of offset.
- **Pagination**: limit selector 25/50/100/200, Prev/Next offset stepping, page `ceil(offset/limit)+1`
  of `max(1, ceil(total/limit))`, changing filter/search/limit resets offset to 0.
- **Columns**: from schema (server schema already hides hidden columns, generated columns shown with
  badge), header click cycles sort asc/desc on that column (different column → asc), PK header marked
  with key icon, null/default, type icons/labels optional, "select columns" not required (show all).
- **Cell renderer**: NULL → muted italic `NULL`, numbers → right-aligned, strings → truncated with
  title tooltip (click cell to view full text in detail drawer? optional: expand dialog), BLOB →
  read-only `BLOB` badge, JSON-looking text displayed raw, booleans as `1`/`0` (SQLite), timestamps raw.
- **Row actions** (when single PK): Edit (write) opens `RowForm`, Delete (delete) confirm dialog.
  Row click/Enter opens detail/edit modal if write, else read-only detail.
- **Add row** (write): `RowForm` generated from schema:
  - Columns in schema order, generated columns omitted, autoIncrement PK omitted (noted), editable pk
    field present when non-autoincrement. Each field: value input by type (INTEGER/REAL number or
    text allowing numeric, TEXT input/textarea, BLOB disabled "binary not editable"), nullable toggle
    ("set NULL" checkbox) or "omit" state on create to use DB default, default shown as hint,
    client-side required/type checks. Submit `POST /items/:table` via `coerceBody` JSON, server 400
    shown. Success → close, toast, refetch rows+aggregate.
- **Edit row** (write): PATCH `/items/:table/:pk`, PK read-only. Only changed fields are
    validated/sent (unchanged legacy-typed values never block saving), Save disabled when no
    changes, nullable "set NULL", boolean etc, 404 → refresh warning. For `_cms_users` forms the
    virtual `password` field is included (required ≥ 8 on create, optional reset on edit).
- **Delete row** (delete): confirm (show pk), DELETE, 204 → refetch, 404 handled.
- Errors from filter/query invalid → inline error banner, keep previous rows visible.

### 4.4 Table schema editor (`/tables?new=1`, `/tables/:table/edit`)

- **Create table** (`/tables?new=1`, button gated by wildcard write, server enforces on submit):
  - Table name input (client validation mirror engine regex `^[A-Za-z_][A-Za-z0-9_]{0,62}$`,
    reserved/system prefixes rejected).
  - Columns list: add/remove/up/down. Each: name, type select (INTEGER, TEXT, REAL, BLOB, NUMERIC),
    PK radio (single, click to set/clear), autoIncrement checkbox enabled only when PK + INTEGER,
    NOT NULL, UNIQUE, DEFAULT mode (none | literal | CURRENT_TIMESTAMP | CURRENT_DATE | CURRENT_TIME)
    with literal input (number/string/boolean coercion), COLLATE (none | NOCASE | BINARY | RTRIM).
  - Indexes list: add/remove, name optional (placeholder shows auto name hint), columns multi-select
    from current columns, UNIQUE checkbox.
  - Client validation mirrors engine (≥1 column, unique column names case-insensitive, index columns
    exist, duplicate index names, no duplicate defaults etc. Server errors are also shown).
  - Submit `POST /tables`, 201 → navigate to `/tables/:name`, 400/409 displayed.
- **Edit table** (`/tables/:table/edit`, requires any of write/delete on table):
  - Read-only schema summary: columns table (name, type, flags: PK/AI/NN/UNIQUE/gen, default, collate)
    and indexes table (name, columns, unique, partial, `sqlite_autoindex_*` marked internal).
  - Actions gated independently:
    - **Add column** (write): reuses column form without PK/AI/UNIQUE (SQLite ADD COLUMN limits, note
      NOT NULL requires a constant default), `POST /tables/:table/columns`, 400 shown.
    - **Drop column** (delete): per column (not PK/last column maybe allowed to attempt), confirm,
      `DELETE /tables/:table/columns/:col`, 400 from SQLite constraints displayed.
    - **Create index** (write): index form, `POST /tables/:table/indexes`.
    - **Drop index** (delete, new endpoint): confirm, `DELETE /tables/:table/indexes/:name`,
      disabled/omitted for `sqlite_autoindex_*`.
    - **Drop table** (delete): danger zone, type table name to confirm, `DELETE /tables/:table`,
      navigate `/tables`.
  - System tables (`_cms_*`): show schema read-only + note "System table: DDL disabled", hide all
    mutation controls.
  - On any successful DDL: refresh schema (panel refetch `/schema` + current table) and show toast.
  - Limits shown (non-atomic multi-statement edits, rename unsupported) as small hints.

### 4.5 Filesystem explorer (`/files/*`)

Reference feature parity with `~/Dev/vaultbox/web/src/apps/files` (FilesApp/Files state) adapted to
our `/files` API + P0 changes.

- **State**: path prefix (`''` root or `src/…/`), back/forward stack (in-memory + URL sync), sort key
  (`name | uploaded | size`) + direction, hidden toggle (`includeHidden=1`), view mode (grid icons /
  list table), selection set, drag state, pending operations, undo stack (in-memory, ≤50),
  pagination cursors (`Load more`).
- **Breadcrumbs**: `Root / dir / sub` from path, clickable, drop targets for moving, back/forward
  buttons enabled per stack, refresh button. Hidden toggle, sort dropdown/headers, view toggle,
  permission badges not needed.
- **Listing**: `GET /files/<dir>/?includeHidden=1?&limit=200&cursor=…`, folders-first ordering from
  API. Client sorting within loaded entries (folders always before files, name label, size, uploaded
  date, direction toggle), “Load more” when `meta.cursor` non-null (appends next page), loading and
  empty states. Error banner for 400/403/404 (404 → climb/refresh).
- **Entries rendering**:
  - Grid: tile with icon (folder/file, media glyphs by extension), name, optional meta (size/date),
    selection highlight, rename input in place, drop-target highlight, long-press multi-select on
    touch.
  - List: columns Name / Size / Modified / Type, click headers to sort.
  - Hidden files: toggle sends `includeHidden=1`. Panel always filters out entries named `.keep`
    from display (reserved marker) even when showing hidden.
- **Selection**: click single, Ctrl/Cmd toggle, Shift range over visible order, click empty clears,
  touch long-press enters/toggles selection, selected count shown, Escape clears, Ctrl/Cmd+A selects
  all visible (maybe only when focus in explorer).
- **Navigation**: double-click folder (or Enter) → `dir/`, double-click file → preview dialog (or
  download for unsupported), back/forward buttons + browser history, direct URL `/files/<path>`.
- **FAB (bottom-right, floating)**:
  - No selection → `+` button: menu items Upload files, New file, New folder (each shown only with
    folder `write`).
  - Selection non-empty → `⋯` button with count badge: Download (if any files selected & readable),
    Rename (single item, needs source read+delete + dest write), Move to… (folder path dialog, same
    permissions), Properties (single), Delete (confirm, delete permission). Menu becomes a bottom
    sheet on narrow screens, popover on desktop. Clear selection dismisses it.
- **Rename / Move**:
  - Inline rename on F2 / double-click name (validates single segment, no `/`, non-empty, not `.keep`),
    files: object-mode `POST /files/move { from, to }`, folders: server folder-mode
    `POST /files/move { from, to, overwrite?, limit?, cursor? }` (both prefixes end `/`). The panel
    only loops `nextCursor` pages, so there is no client recursive listing or per-file move loop. Before moving
    a folder into an existing destination folder it prompts to confirm **merge**, on a `409
    CONFLICT` it prompts to **overwrite** existing destination files and retries the current cursor
    page with `overwrite: true`. Per-object `failed` entries and page errors are surfaced. Hidden
    `.keep` markers move with their folder because the server prefix listing includes hidden keys.
  - Drag & drop internal: drag selected tiles onto folder tile or breadcrumb → same move flow, drop
    onto invalid target ignored, existing destination folder prompts merge, destination collisions
    prompt overwrite (`overwrite: true`) per `409`, reload listing, record undo from the
    server-returned `moved` pairs (reversed via paginated folder-mode move, suppressed on
    overwrite/merge).
- **Upload**: file input (multiple) + drag external files onto explorer, destination current folder,
  for each file: `PUT /files/<dir><name>` with `Content-Type`, body stream. If overwrite needed use
  conditional `If-None-Match: *` (412 → confirm → retry with `If-Match` from HEAD/listing etag or no
  header if absent), progress/status list with per-file success/error, refresh listing. No true
  progress percentage (fetch streaming limitation), showing a spinner and per-file states.
- **New file**: prompt name (single segment) → `PUT` empty body, refresh.
- **New folder**: prompt name → `PUT <dir><name>/.keep` (zero-byte), refresh (folder appears via
  marker, `.keep` hidden). Note hint: folders exist while they contain files.
- **Delete**: confirm (single or N selected), files: batch keys via `POST /files/delete { keys }`
  (chunked to ≤1000 keys per request), folders: paginated server prefix `POST /files/delete
  { prefix }` (loop `nextCursor` until `null`; includes hidden `.keep` markers server-side).
  Server-side per-key RBAC/`files.delete` event-hook preflight aborts that batch/page with no deletions on any deny.
  `.failed` entries and request errors are surfaced. Clear selection and refresh. Not undoable.
- **Download / Preview**: download via GET blob → anchor `download`, multi-download loops files,
  preview dialog for images (`img` via object URL), audio/video tags, text (fetch text, cap e.g.
  256 KB), PDF iframe if content-type pdf. Otherwise show download button. Escape/close revokes URL.
- **Properties**: dialog showing name, full key/path, folder vs file, size (formatted), uploaded
  date, etag, content type, fetch `HEAD /files/<key>` for latest metadata (HEAD permission read),
  copy path button.
- **Undo**: local stack for reversible ops (rename/move: reverse server-returned `moved` pairs, with
  folder moves via paginated folder-mode `POST /files/move`, new file/folder/upload: delete
  created keys), button/label in FAB or toolbar when available, not persisted, overwrite/merge
  moves and delete not undoable. Failures toast.
- **Keyboard**: Delete (delete selection), F2 (rename single), Enter (open/preview), Escape
  (cancel/clear), Alt+←/→ (back/forward), Ctrl/Cmd+A (select visible), Ctrl/Cmd+C not needed.
- **Permissions & errors**: browse requires folder read (root allowed when any folder read as engine
  rule), hide write/delete actions lacking permissions, drop targets only where writable, 401 →
  login, 403 → toast/banner. Partial failures surfaced per item. Server enforces per-key RBAC on
  folder moves/deletes (an explicit deny on any key aborts the whole page with no writes, hidden
  keys such as `.keep` count as keys too). Dotfile `.keep` never shown.
- **Mobile**: responsive grid/list, single FAB with bottom sheet, selection via long-press/checkbox,
  dialogs as sheets, touch targets ≥40px.

### 4.6 RBAC settings (`/rbac/roles`, `/rbac/users`)

Data via `/items/_cms_roles` and `/items/_cms_users` (existing items API, JSON permission columns are
text). Visibility per capability matrix.

- **Roles list** (`/rbac/roles`):
  - `GET /items/_cms_roles?limit=200&offset=…` (paginate/load all, normally few roles), columns: name
    (“Public (anonymous)” for `''` with `public` badge), panel access badge, permissions summary
    (`*` presence/action counts, folder prefixes count), actions Edit/Open, Delete (hidden for `''`
    and `adminRole`, delete confirm, 409 shown). Create role button (write).
  - Advisory banner: "There is no lockout guard, so removing your own admin/panel access or deleting
    users may require recovery via `lifecycle.startup` hook / database."
- **Role editor** (`/rbac/roles/new`, `/rbac/roles/:name`, public editable as `/rbac/roles/~` mapped
  from `''`):
  - Name (create only, immutable existing, server rules), `panel_access` checkbox (disabled for
    public role, disabled without write).
  - **Table permissions matrix**:
    - Rows: wildcard `*` (columns R/W/D checkboxes). Each table returned by `/schema` (visible to
      caller) with R/W/D checkboxes, plus "Add table by name" input → adds row (allows managing
      roles for tables not visible to caller).
    - A row with zero checked actions is saved as an **explicit empty array** (`[]`) and labeled
      "explicit deny (shadows `*`)". A row with no key at all is absent (checkboxes unchecked but
      row removed via remove button). Provide remove-row (delete key) vs leave row empty with
      distinct visual state, server canonicalization handles `{"t":[]}`.
    - Save builds `table_permissions` JSON object (actions ordered read, write, delete) stringified
      into the items column, system `rows.insert`/`rows.update` `before` hooks validate/canonicalize.
  - **Folder permissions**: rows prefix text (e.g. `media/`, `media/public/`, `*`) + R/W/D
    checkboxes, add/remove, hint: case-sensitive, longest-prefix wins, explicit prefix shadows `*`.
    Saved as JSON string in `folder_permissions`.
  - Save: PATCH `/items/_cms_roles/:name` (or POST create) with `panel_access` (0/1),
    `table_permissions`, `folder_permissions`. 400/409 inline. Success toast + return to list.
- **Users** (`/rbac/users`):
  - List: username, email, role, created_at, actions Edit, Delete (confirm, 404/409 shown), Create
    user.
  - Create/edit modal: username (create only), email, password (create required, edit optional
    "leave blank to keep", virtual `password` field → engine hashes), role select populated from
    readable `_cms_roles` list (free-text input fallback if roles not readable, required non-empty
    or `''` public?). Save POST/PATCH `/items/_cms_users` (+ `/:username`), excluding empty password
    on edit, server errors inline.
  - Deleting self/others allowed (no lockout guard). Confirm includes username and show a warning.
- **Permission gating**: Roles tab content only with `read` on `_cms_roles`, Users tab only
  with `read` on `_cms_users` (write/delete-only roles use the API directly), nav shows only
  permitted tabs, buttons hide/disable by write/delete, list pagination uses the server's
  effective `meta.limit`, API errors shown.

---

## 5. Testing & verification

- **Engine (UI-0)**: extend unit + `test/security.test.ts` coverage:
  - `panel_access`: seeded admin=1/public=0, `accessFor` cache (+ version invalidation on role
    update/delete, missing role → panel false/empty), public-role panel validation, `/auth/me` and
    login snapshot shapes (permissions included, crafted cookie role lookup), `asUser`/`admin`/`as`
    Caller.panel. System `rows.insert`/`rows.update` hook canonicalization.
  - Aggregates: `parseAggregates` (absent/empty/invalid/duplicate), `compileAggregate` SQL/binding,
    route `meta.aggregates.count` with filters/`rows.select` hooks/RBAC/caching/invalidation/offset
    past end. Client `list` with aggregates, injection/edge values.
  - `dropIndex`: `schema.dropIndex` event/RBAC/CallCtx, permission mapping, system/internal rejection,
    missing table/index, error mapping, version bump/cache invalidation, `/schema` reflects removal.
  - Files: object + folder moves, covering per-key permission preflight (read+delete source, write dest,
    nested explicit denies, anon 401/auth 403 with zero writes), `files.move` hook per object
    before writes (batch `before` phases all preflighted before any mutation), 404/409/overwrite,
    metadata preserved, folder pagination via `limit`/`cursor`,
    validation (mixed slashes, root, self/descendant, invalid limit/cursor), batch delete keys +
    prefix (dedupe, NOT_FOUND reporting, hidden keys, pagination, per-key preflight/`files.delete`
    hooks),
    conditional PUT statuses/header parsing, 412 code, no body consumption, interaction with
    existing PUT, `includeHidden` hidden defaults (dotfiles + `.keep` files/folders), cursor
    behavior, direct-key access unaffected.
  - Asset sentinel: basePath variants (`/`, `/admin`, `/foo/bar`), JSON escaping, Content-Length,
    hashed assets untouched, SPA fallback + `/index.html`.
- **Panel**: `npm run panel:check` (svelte-check) + `npm run panel:build` must succeed, pure logic
  modules tested with `node:test` (imported directly from `src/panel/lib/*.ts`):
  - `query.ts`: filter expression builder quoting/escaping/coercion, combining search+filter, sort
    param, aggregates param, URL state parse/serialize, invalid input handling.
  - `capabilities.ts`: table/folder gating matrices (case-insensitive/deny shadow/longest prefix),
    nav visibility derivations, role editor matrix ↔ permission JSON round-trip including explicit
    empty denies and public role.
  - `files-state.ts`: path join/parent/breadcrumbs, sorting, selection ranges, planMoves, hidden
    filtering (`.keep` always hidden), top-level move plans, key chunking, reverse move pairs,
    delete target classification, formatting.
  - `api.ts`: envelope success/error parsing, 401 handling, query building, upload conditional
    headers with mocked fetch.
  - Startup/base path resolution with injected `__CMS_BASE__`.
- **Integration (local wrangler)**: build panel, host test worker uses `panelAssets`, verify:
  - panel index served at `/admin` (and alternate basePath in a second config e.g. `/cms` or `/`),
    contains substituted base, hashed asset served immutable, SPA deep links return index.
  - API flows for panel_access (role with panel=0 gets `/auth/me` panel false, wildcard/admin true,
    toggling flag via `/items/_cms_roles` reflected in login/me), aggregate count over real D1,
    drop index, files object/folder moves (nested files + `.keep`, conflict/overwrite, cursor
    pagination, validation, per-key RBAC) and batch deletes (keys/prefix, cursor pagination,
    per-key RBAC, validation), conditional PUT, and includeHidden against local R2.
  - optional Playwright/browser smoke is **not** added by default (no heavy devDeps), manual checklist
    in README/PR for screens.

---

## 6. Waves & delegate assignments

Sequential waves, delegates in the same wave own disjoint files. After each wave lead runs
`npm run typecheck && npm test` (+ `npm run panel:check`/`panel:build`/integration from UI-1 onward)
and reviews.

### Wave UI-0: Engine prerequisites (3 parallel delegates, disjoint files)
Depends on: current repo green. Lead first amends `PLAN.md` + `src/types.ts` (`RoleAccess`,
`Caller.panel`, `RoleRow.panel`, `SessionInfo`, `AggregateSpec`, `PRECONDITION_FAILED` in ErrorCode,
`Hook[]` event hooks / `files.move` event, `RowsService`, `CallCtx.skipHooks` per `HOOKS_PLAN.md`
§3) and creates/edits `src/panel/` placeholder package
scripts if needed. Delegates may run in parallel. Every P0 contract is frozen in this document.

- **UI-0a: Auth/RBAC panel flag + snapshot + create.ts/index.ts wiring.**
  Owns `src/auth/system.ts`, `src/auth/caller.ts`, `src/auth/system-hooks.ts`,
  `src/http/routes/auth.ts`, `src/create.ts`, `src/index.ts`,
  tests `test/auth.test.ts`, `test/system-hooks.test.ts`, `test/routes-auth.test.ts`, `test/e2e.test.ts`.
  Implement §2.1. Also implement in `src/create.ts`: caller plumbing via `accessFor` (admin/as/asUser/
  connect/resolveCaller panel flag), and `CmsClient.list` `aggregates?: Array<'count'>` support
  (passes an `AggregateSpec[]` to `rows.selectWithAggregates`, and the method signature is frozen in
  §2.2; `RowsService` implementation is UI-0b's file) returning `meta.aggregates`. Update affected tests.
- **UI-0b: Query aggregates + drop index + assets sentinel.**
  Owns `src/core/query/compile.ts`, `src/core/rows-service.ts`, `src/http/query.ts`,
  `src/http/routes/items.ts`, `src/core/schema/service.ts`, `src/http/routes/tables.ts`,
  `src/http/assets.ts`, tests `test/query.test.ts`, `test/http-query.test.ts`,
  `test/execute.test.ts`, `test/ddl.test.ts`, `test/schema.test.ts`, `test/routes-items.test.ts`,
  `test/routes-tables.test.ts`, `test/assets.test.ts`.
  Implement §2.2, §2.3, §2.5 (asset sentinel + recomputed headers only, panel build scripts belong
  to UI-1). Must NOT touch `src/create.ts`/`src/index.ts`/`src/errors.ts` (already lead-edited).
- **UI-0c: Files move, conditional PUT, includeHidden.**
  Owns `src/files/service.ts`, `src/http/routes/files.ts`, tests `test/files.test.ts`,
  `test/routes-files.test.ts`.
  Implement §2.4. Must NOT touch `src/create.ts`/`src/index.ts`/`src/errors.ts` (route factories
  already wired from existing `createFileRoutes`).

Lead finishes UI-0 by updating `test/security.test.ts` regressions for all new engine surface (or
resumes its owner), then runs `npm run typecheck && npm test && npm run test:integration`.

### Wave UI-1: Panel scaffold, build pipeline, shell, auth UI
Owns `src/panel/**` scaffold (`index.html`, `main.ts`, `app.css`, `lib/{api,session,router,capabilities,format,toast}`, `components/*`, `screens/{Login,NoAccess,AccountMenu}.svelte`, `App.svelte`), `scripts/build-panel.*`, `src/panel/assets.generated.ts`, `src/assets.ts`, `test/panel-*.test.ts` (pure logic).
Completeness: `npm run panel:build` produces manifest, asset handler serves substituted index at
`/admin` and `/` basePaths with hashed assets, `npm run panel:check` passes, login/logout/change
password/no-access flow works against real API, session boot via `/auth/me`, route guard (unauth →
login, panel false → NoAccess), 401 redirect, capability helpers tested incl. shared canTable/canFolder
semantics, nav shows only permitted sections, placeholder screens for Tables/Files/RBAC, unit tests
for api/router/query-param helpers pass.

### Wave UI-2: Tables list + row browser
Owns `screens/{TablesList,Rows,RowForm,FilterBuilder}.svelte`, `lib/query.ts` (+ tests `test/panel-query.test.ts`, `test/panel-rows.test.ts` logic), `components/*` additions (only its own files).
Completeness: tables list from `/schema` with badges, row browser URL state, default pk sort, clickable
column sort asc/desc, quick search across TEXT columns, filter builder operators + null modes +
AND/OR + raw expression + errors, limit/offset pagination with `aggregate=count` totals range/page,
row rendering (null/number/text/BLOB badge/generated badge), add row form skips generated/autoincrement,
nullable/omit/default handling, POST, validation errors, edit row PATCH pk excluded, delete confirm,
no-single-PK tables read-only with banner, permission-gated buttons, filter injection safe (quotes
escaped), logic tests.

### Wave UI-3: Schema editor + RBAC (2 parallel delegates)
- **UI-3a: Table create/edit.** Owns `screens/{TableEditor}.svelte` + its helper components/tests.
  Completeness: create table full column builder (types/flags/default/collate/PK/autoInc/unique) +
  index builder. Client validation mirroring engine, edit view schema summary, add/drop column,
  create/drop index (drop disabled for sqlite_autoindex_*), drop table type-to-confirm. System
  `_cms_*` DDL disabled, permission gating, refresh schema after DDL. Error handling (400/409),
  logic tests for spec serialization/validation.
- **UI-3b: RBAC settings.** Owns `screens/{RbacRoles,RbacRoleEditor,RbacUsers}.svelte` + helper
  tests. Completeness: roles list/edit/create/delete with guards handling & public role display.
  `panel_access` toggle (disabled public, write-gated), table matrix wildcard + visible tables +
  add-by-name + explicit-deny representation + serialization round-trip, folder prefix rows/actions/
  shadows hint, users list/create/edit (password virtual optional on edit)/delete, role select with
  fallback, permission gating (roles vs users perms), 400/409 inline, advisory no-lockout banner.
  Tests for permission JSON round-trip and explicit-deny semantics.

### Wave UI-4: Filesystem explorer
Owns `screens/{Files,FileFAB,FileDialogs}.svelte`, `lib/files-state.ts` (+ `test/panel-files.test.ts`).
Completeness: breadcrumbs/back/forward/refresh/hidden toggle/sort name-uploaded-size (dirs first)/
grid+list views, cursor Load more, selection mouse/touch/long-press/shift/cmd, double-click folder/
file preview, FAB +/⋯ menus permission-filtered, inline rename (files object move, folders
server-driven prefix move with cursor loop, merge/overwrite prompts), drag-drop internal move +
external upload, upload multi-file with conditional overwrite flow using If-None-Match/If-Match and
per-file status, new file, new folder `.keep`, server-driven batch delete (keys/prefix with cursor
loop and partial failure reporting), properties from HEAD, download + preview (image/media/text
cap), undo stack for move/rename/upload/new file using server `moved` pairs (not overwrite/merge/
delete), keyboard shortcuts, `.keep` never displayed, includeHidden for show-hidden toggle,
mobile bottom-sheet FAB and touch-friendly
targets, double-fire/edge state (empty folder, long names, unicode, encoded paths),
logic tests for path/sort/selection/move plans/hidden.

### Wave UI-5: Docs, integration, polish, audit
Owns `README.md` (panel section: access model, panel_access setup, change password, no forgot,
`.keep`, includeHidden, aggregates, build scripts, caveats), `PLAN.md` cross-refs if needed
(lead), `examples/cloudflare-worker.ts` (`panelAssets`), integration tests (`test/integration/*`),
plus optional small fixes via resumes.
Completeness: README accurate, `panel:build` committed, full `npm run typecheck && npm test &&
npm run panel:check && npm run panel:build && npm run test:integration` pass, integration covers
served panel at alternate basePath, login/me snapshot incl panel/permissions, panel_access toggle
flow, aggregate count over D1, drop index, files object/folder move + batch delete + conditional
PUT + includeHidden against R2, non-destructive adversarial review of new engine endpoints + panel
logic (security/regression pass) with findings fixed or reported, accessibility/keyboard sanity
pass.

### Wave S3: Server-driven folder operations + integration/docs

Extends the Files explorer so folder rename/move and recursive delete are handled by the engine
instead of client-side recursive listing/per-file loops:
- **Engine**: `POST /files/move` folder mode (`FileService.movePrefix`) and `POST /files/delete`
  (`FileService.deleteKeys` / `deletePrefix`) with per-key RBAC + `files.move`/`files.delete`
  event hooks + conflict preflight (no writes on denial/conflict), bounded `limit`/`cursor` batching, and
  `{moved|deleted, failed, nextCursor}` responses. Object move, conditional PUT, and
  `CmsClient.files` are unchanged.
- **Panel**: `Files.svelte`/`api.ts` loop `nextCursor` pages, prompt merge/overwrite, report
  `failed`, and use server-returned `moved` pairs for undo (suppressed on overwrite/merge, delete
  not undoable). No recursive client listing/per-object loops for folders.
- **Tests/docs**: unit tests in `test/files.test.ts`/`test/routes-files.test.ts`, real-wrangler
  integration coverage for folder move (nested + `.keep`, conflict/overwrite, pagination,
  validation, RBAC) and batch delete (keys/prefix, pagination, RBAC, validation), README §10.3–
  §10.4/§11.3/§13 and PANEL §2.4/§4.5 updated.
- **Security review fixes (S3 follow-up)**: prefix-level RBAC preflight before listing (closes
  empty-prefix auth/oracle), overlapping source/destination prefixes (including ancestor moves)
  rejected so overwrite cannot clobber nested source keys, non-`HttpError` per-item failure
  messages sanitized to `'Internal error'`.
- **Known platform caveat**: Cloudflare R2 `Bucket.delete` is idempotent and returns `void`. The
  current adapter maps that to `true`, so a missing key in keys-mode delete / `DELETE /files/<key>`
  is reported as deleted/`204` on R2 rather than failed `NOT_FOUND`/`404`.

---

## 7. Out of scope / notes

- Forgot / reset password (explicitly excluded), email delivery, session revocation on password
  change (stateless cookie persists until 4h expiry).
- True atomic move/delete batches (R2 copy+delete, server folder move/delete endpoints are
  bounded per request via `limit`/`cursor` and report partial failures, with no cross-request
  rollback), conditional PUT is head-check best-effort unless R2 binding gains atomic conditional
  writes.
- Empty R2 folders represented only by `.keep` marker, removing all files+marker removes folder.
- Row total aggregate is `count` only, future aggregates (`sum/avg/min/max`) can extend
  `AggregateSpec`/`aggregate=` grammar without changing `meta.aggregates` shape.
- BLOB cell editing, table/column rename, binary upload progress percentages, offline/optimistic
  sync, i18n, theme switching (single clean theme, dark via prefers-color-scheme optional nice-to-have).
- Server-side gating of panel bundle (login must load publicly, and data is RBAC-gated server-side).
- Platform limits (D1 queries/invocation incl. aggregate count cost, R2 stream/limits, Workers
  bundle size/memory, PBKDF2 CPU) are notes, not bugs.

---

## 8. Plugin system (v2)

The v2 plugin architecture extends this panel without changing the single-SPA
shell model. The frozen contract is [`PLUGIN_SYSTEM.md`](./PLUGIN_SYSTEM.md)
(§7 client protocol, §8 panel shell integration, §9 build helper, §10 trust);
this section summarizes the panel-side pieces. The runnable example is
[`examples/plugins/inbox`](./examples/plugins/inbox) and README §15 documents
the end-to-end workflow.

### 8.1 Routing and manifest

- **Router**: adds `PanelRouteName` `'plugin'` with route shape
  `{ name: 'plugin', params: { id, rest }, query }`. `/plugins` alone →
  not found. `/plugins/<id>` → `id` decoded once (invalid percent / `.`/`..` /
  empty → not found), `rest: ''`. `/plugins/<id>/<seg...>` stores `rest` as the
  **raw percent-encoded** remainder starting with `/` (never decoded/re-split,
  so `/plugins/inbox/a%2Fb` keeps `rest: '/a%2Fb'`); every raw remainder segment
  is decoded once only to reject invalid encodings, empty segments, and
  `.`/`..` segments. Trailing slashes are stripped by normal route
  normalization (`/plugins/inbox/x/` → rest `'/x'`); query parsing is the
  existing first-value-wins `parseQuery`. Core routes/pages keep existing
  matching and redirects.
- **Manifest store** (`src/panel/lib/plugins.svelte.ts`): `status:
  'loading' | 'ready' | 'error'`, `plugins: PanelPluginManifest[]`,
  `error: string | null`. Loads `GET ${apiBase}/plugins` only for a ready panel
  session, with a generation token and abort controller; stale completions are
  ignored, errors surface a retryable shell error (401 follows the normal
  unauthorized/session-clear path), and `resetPlugins()` synchronously clears
  state on logout / session identity or panel-flag change. The store never
  loops on error; retry is explicit.
- **Manifest shape**: `{ id, label, icon, order, route: '/plugins/<id>',
  client: { entry, css } }` with URLs already base-prefixed by the server;
  entries are sorted/filtered server-side by `requires` and never include hooks,
  routes, permission expressions, or raw asset keys. Labels/icons are escaped
  display text in Svelte.

### 8.2 Nav, landing, and screen gating

- **Nav**: existing core nav groups remain capability-gated. When manifests
  are non-empty, a `Plugins` group renders after core groups: each link uses
  `panelUrl(base, manifest.route)`, intercepted native click
  (`handleLinkClick`), active state when the current route is `plugin` with
  matching `id`, `<Icon name={manifest.icon ?? 'plugin'} />` (Icon includes
  `plugin` fallback and `mail`), and escaped label text. `panel.order` affects
  only manifest/nav ordering, never hook order.
- **Landing resolver** (`src/panel/lib/landing.ts`): for panel sessions,
  priority is `/tables` (if visible) → `/files` → RBAC roles/users (visible
  capability) → first manifest `route` (if plugins exist) → `/tables`
  fallback. `/` and login without a valid `next` use this resolver; if landing
  depends on manifests not yet loaded, the shell shows the boot/loading state
  instead of prematurely redirecting, then redirects when the store settles.
  Explicit `next` after login (validated by existing `sanitizeNext`) still wins
  so deep links to `/plugins/...` survive login.
- **Gating/empty states**: core screens require their existing capabilities
  (tables/files/RBAC) and otherwise render `Page not found` without fetching
  their data. A plugin route always renders `PluginScreen` (its own
  loading/not-found/error states). The "Nothing here yet" empty state appears
  only when the session is panel-ready, `visibleNav` is empty, manifests are
  `ready` with zero accessible plugins, and the route is not a plugin route;
  while manifests are loading with no core nav destination, show a spinner.

### 8.3 PluginScreen lifecycle

`src/panel/lib/plugin-runtime.ts` contains pure/injectable helpers (path
validation, module validation, shared-route matching, route props/equality,
module cache, CSS link manager, plugin controller); `plugin-host.ts` builds the
`PanelHost`; `PluginScreen.svelte` orchestrates the active plugin route.

1. If the manifest store is loading → spinner; error → shell error with Retry
   (`loadPlugins()`); ready without a manifest for `params.id` → `Page not
   found` (no module import). Never import a plugin that is not in the manifest.
2. On manifest/plugin/route change: cancel the previous activation token,
   unmount the prior view (await/catch), release its CSS ref, dispose its host,
   then start the new one.
3. **CSS**: if `manifest.client.css` is non-null, acquire it through the
   deduplicated ref-counted `<link rel="stylesheet" data-plugin-css="<id>">`
   manager. Load/error settles the acquire; errors log a warning, remove/mark
   the failed link, and do not block mounting. Release on unmount/leave/plugin
   change/logout; removing the last reference removes the link.
4. **Module import**: dynamic `import(entryUrl)` through a cache keyed by URL;
   failure evicts the cache entry. Retry re-imports with a cache-busting
   `?cms_plugin_retry=<n>` query (the asset handler ignores query strings) and
   re-validates with `validatePluginModule` (default export, `apiVersion === 1`,
   non-empty routes, valid strict paths, exactly one of `view`/`load`,
   duplicate-shape rejection).
5. **Route match**: match `route.params.rest` (raw) with the shared
   `matchCompiledRoutes` using static-first precedence and dot-segment
   rejection. No match → unmount/dispose/release and render the plugin
   not-found state.
6. **Host + view**: create a fresh `PanelHost` per active view; resolve the
   view factory (`load()` first when lazy), append a
   `div.plugin-root[data-plugin-id]` target inside the plugin content area,
   and `await view.mount(target)`. Show loading while mount is pending; if
   cancelled before mount resolves, immediately call `unmount()` in
   try/catch and discard so stale UI is never attached.
7. **Updates**: for subsequent query/param changes that still match the same
   route definition, build fresh props; if changed and mounted, call
   `view.update(nextProps)` synchronously (errors caught); if mount is still
   pending, queue the latest props and apply after mount resolves if still
   active; if props are equal, do nothing. Never remount for query/param
   changes. Switching to a different route definition within the same plugin
   tears down the old view/host (CSS refs are reused by href) and mounts the
   new view.
8. **Cleanup/teardown**: leaving the plugin route, logout, or plugin change
   cancels tokens, awaits/catches `unmount`, removes the target, disposes the
   host (aborting `host.signal`, in-flight host API calls, and host store
   subscriptions), and releases CSS refs. Unmount errors are logged and never
   block navigation. Route-view errors (factory/load/mount/update) clear the
   target, best-effort `unmount`, dispose the host, and show the shell error
   state with Retry (retrying entry load uses cache-busting; view errors create
   a fresh view/host/target).
9. **Wrapper/layout**: plugin root nodes carry `.plugin-root` and
   `data-plugin-id`; minimal wrapper styles (`min-width: 0`, inherited text
   color, loading/error states) use panel tokens in `src/panel/app.css`. The
   plugin owns its inner layout. Plugin content renders inside the existing
   `.app-main` outlet; the single header/sidebar/router/theme/toast shell
   remains panel-owned.

### 8.4 Client protocol and `PanelHost`

Framework-agnostic client entries are built as browser ESM bundles and
default-export `definePanelPlugin({ apiVersion: 1, routes })` from
`@ikan/cms/panel-client`. A route has a strict relative `path` (relative to
`/plugins/<id>`) and either `view` or `load`; views implement
`mount(target)`, `update(nextProps)`, `unmount()`. Props are fresh
`{ params, query }` records. No framework, Svelte, or panel-internal imports
are required.

`PanelHost` exposes no `pluginId`/`basePath`:

- `session` / `theme`: `PanelStore` snapshots (`get()`, future-only
  `subscribe()` returning idempotent unsubscribe). The host subscribes to
  panel session/theme stores, isolates subscriber exceptions, removes all
  subscriptions on disposal, and suppress unchanged values.
- `canTable(table, action)` / `canFolder(key, action)`: evaluators over the
  current session snapshot using core permission semantics (UX only; server
  RBAC remains authoritative).
- `api(method, path, opts?)` / `pluginApi(method, path, opts?)`: fetch wrappers
  relative to the panel API base and `/plugins/<id>` (`pluginApi` path `/` maps
  to the plugin API root). Both validate paths (leading slash normalization;
  reject `?`, `#`, `\`, control chars, empty/trailing segments, dot segments;
  invalid path rejects with `ApiError(400, 'VALIDATION', ...)` without a
  network call), support `query`, `body`, `headers`, `signal`, and
  `raw: true`; non-raw unwraps `{ data }`; errors throw canonical `ApiError`
  and preserve existing 401 handling. Host disposal aborts `host.signal` and
  in-flight host calls without triggering logout/ApiError conversion.
- `routes.plugin` / `routes.panel`: `href(subPath?)` (base-prefixed URL) and
  `navigate(subPath?, { replace? })` (SPA navigation) with validated subpaths;
  `routes.handleLinkClick(event)` delegates to the panel router's anchor
  interceptor.
- `toast(message, kind?)` calls the panel toast host; `signal` is aborted on
  host disposal. Plugin views must stop/ignore async writes after unmount.

### 8.5 Theme, CSS, and tokens

- The panel owns `document.documentElement.dataset.theme` (`light|dark`) and
  `localStorage['cms-theme']`, plus `color-scheme`. `theme.svelte.ts` adds a
  host subscription (`subscribeTheme`) on actual theme changes; `host.theme`
  wraps it as `PanelStore<'light' | 'dark'>`. Plugin JS reads `host.theme`; CSS
  custom properties update automatically.
- `src/panel/app.css` defines the stable tokens plugin CSS should use:
  foundation (`--radius`, `--radius-sm`, `--font-sans`, `--font-mono`,
  `--sidebar-w`, `--header-h`), surfaces/text (`--bg`, `--surface`,
  `--surface-2`, `--text`, `--muted`, `--border`, `--border-strong`), primary
  (`--primary`, `--primary-hover`, `--primary-soft`, `--primary-text`,
  `--on-primary`, `--primary-tint`, `--focus-ring`), danger/success
  (`--danger*`, `--success*`, `--on-danger`, `--on-success`), info/warning
  (`--info-soft`, `--info-border`, `--info-text`, `--warning`), and effects
  (`--overlay`, `--shadow-sm`, `--shadow-md`, `--shadow-lg`). Define namespaced
  custom properties for plugin-specific colors.
- Plugin CSS must scope selectors under plugin classes or `[data-plugin-id]`,
  use tokens, avoid overrides of `body`/`*`/`:root`/`html` and panel internal
  classes, avoid setting `data-theme`/theme toggles, and not mutate the
  panel's theme attributes/localStorage. Dark overrides use tokens or
  `html[data-theme='dark']` scoping. At most one extracted CSS asset per
  plugin entry (`client.css`), loaded/cleaned by the shell as in §8.3.

### 8.6 Build integration, trust, and limits

- Host build scripts use `buildPluginAssets` from `@ikan/cms/build` (Vite is a
  host dev dependency; no core runtime dependencies) to emit hashed plugin
  JS/CSS/assets under `assets/plugins/<id>/` plus a generated module exporting
  `pluginAssets` and `pluginClients` (README §15.4, examples/plugins/README).
  The host merges `{ ...panelAssets, ...pluginAssets }` into `CmsConfig.assets`
  and passes `pluginClients[id]` to its server plugin definition.
- **Automatic shared chunks**: no shared-package option is needed.
  `buildPluginAssets` records transitive bare package imports (including bare
  imports inside package modules and static CJS `require`) while ignoring
  virtual/internal ids, relative/absolute paths, host-project alias targets
  (including aliases matching the host package name), node builtins, and
  unresolved/non-package ids. Package identity is `(name, resolved version,
  canonical real package directory)`; when an identity is used by at least two
  entries, all used subpath facades of that identity are promoted so subpath
  imports share internal modules/state via common chunks. Single-entry
  identities, different versions, and same name/version from different
  directories stay private. One multi-entry Vite/Rolldown shared build emits
  facades + common chunks under `assets/shared/auto/` (cycles are supported via
  common chunks; unreferenced shared assets are pruned). Facades are narrowed
  to union-needed named/default/re-export/side-effect bindings across all using
  modules (wildcard fallback for namespace, `export *`, dynamic `import()`, or
  ambiguous/CommonJS forms), keeping unused exports tree-shaken.
- **Shared CSS and CJS fallback**: all shared CSS reachable from each facade
  (including CSS on common/lazy chunks) is loaded through each using plugin's
  `client.css` wrapper as relative `@import` rules followed by the plugin's own
  CSS; one CSS asset per plugin remains and orphan shared CSS is not emitted.
  The shared build includes host `vitePlugins` for custom package transforms;
  failed builds or missing/unrepresentable required CJS exports (e.g.
  dynamic getters) fall back to private per-entry bundling with a warning. A CJS
  `require()` of a specifier outside shared facades conservatively excludes
  that specifier from auto-sharing and panel Svelte externalization with a
  warning (no runtime `require` shim; warnings only when sharing is considered).
- **Automatic panel Svelte runtime reuse**: the panel build emits shared Svelte
  runtime facade chunks + `panelRuntime` metadata (`src/assets.ts`) and an
  import map in `index.html` with relative chunk URLs. For an entry graph that
  imports Svelte runtime specifiers, every reachable Svelte package
  identity/version (including nested `node_modules`) must resolve to package
  `svelte` at exactly `panelRuntime.svelte.version`, all used specifiers must
  be mapped, and no module may CJS-`require` a Svelte runtime specifier. When
  satisfied, `buildPluginAssets` automatically leaves those specifiers external
  in plugin JS and eligible shared chunks for the panel import map, excludes
  them from auto-sharing, and does not copy them into `pluginAssets`. Otherwise
  it warns and falls back to private or auto-shared Svelte bundling; a shared
  package whose using entries disagree on panel-share eligibility is kept
  private with a warning, and Svelte transitive dependencies are not
  auto-shared/pruned as orphans when Svelte itself is panel-externalized.
  Non-Svelte packages still auto-share; the protocol is unchanged and panel
  components/stores are never exported.
- Passing `shared` or `sharePanelSvelte` to `buildPluginAssets` (even as an
  own property with value `undefined`) is rejected with a clear error; both
  behaviors are always auto-detected.
- **Trust model**: plugins are trusted first-party code. Server plugin code is
  bundled into the host Worker at deploy time (no runtime install/server code
  loading); client entries are public same-origin assets dynamically imported
  by the shell (no iframe sandbox, CSS isolation guarantee, or third-party
  isolation). The server is the security boundary; client gating is UX only.
  There is no panel component/state export and no plugin-specific permission
  schema.
- **Non-goals**: runtime plugin install/enable UI, untrusted third-party
  sandboxing, cross-framework panel component/state sharing, plugin i18n/nav
  badges/settings/hot reload/server dependency ordering, enforced CSS/table
  namespace isolation, and unauthenticated plugin HTTP endpoints.

### 8.7 Verification

- Node tests cover pure panel plugin logic without runes/DOM:
  `test/panel-router.test.ts`, `test/panel-api.test.ts`,
  `test/panel-plugins.test.ts`, `test/panel-client-protocol.test.ts`,
  `test/plugin-build.test.ts`, `test/plugin-example.test.ts`, plus server
  registry/route/integration suites.
- `npm run panel:check` (svelte-check), `npm run panel:build` (panel assets +
  import map/runtime metadata), `npm run typecheck`, and `npm test` are the
  recurring gates.
