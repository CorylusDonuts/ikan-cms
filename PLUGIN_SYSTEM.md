# ikan-cms Panel Plugin System (v2) — Frozen Contract & Delivery Plan

Status: **DRAFT FOR REVIEW — freeze after lead/user approval**
Owner: Lead (contract + integration review)
Scope: `ikan-cms` only. `teman-kwir` migration remains out of scope until this
system is implemented, reviewed, and red-teamed.

This document is the single source of truth for the v2 panel plugin system.

The v2 design replaces the earlier "separate plugin HTTP router + custom
`mountPlugin(target, ctx)`" approach with:

- one shared route-pattern compiler/matcher used by core HTTP routes, plugin API
  routes, and the panel shell;
- a `definePlugin` registration API whose routes/hooks are registered into the
  same core pipeline as built-in features;
- request-scoped, caller-bound services and declarative permission requirements;
- a **framework-agnostic** client route-view protocol (`definePanelPlugin` +
  `PanelHost`) that still lives inside the one panel SPA shell;
- a host-side build helper (`buildPluginAssets`) that emits self-contained
  plugin client bundles, extracted CSS, and an `AssetManifest` fragment.

Host app authors keep a separate build script for plugin client assets in v1;
that script uses the core-maintained build helper and writes a generated asset
module.

Delegates must not silently deviate from this contract. If something is
ambiguous or insufficient, stop and report to the lead before improvising.

---

## 1. Goals and Constraints

### Goals

1. First-party server plugins register **hooks**, optional HTTP API routes, and
   optional panel UI metadata in `createCms` config.
2. Server plugin API routes are ordinary routes in the core router, mounted under
   `/api/plugins/<id>/...`. There is no second router or wildcard dispatch path.
3. Panel UI plugins are **framework-agnostic**: a plugin can be written in
   Svelte, React, Vue, vanilla JS, or anything else that can produce a browser
   ESM bundle and DOM view. The panel shell does not know which framework is
   inside a plugin.
4. The panel remains the only SPA: one header/sidebar/router/theme/toast system.
   Plugins render route views inside the existing content outlet.
5. Server-side authorization is centralized: authenticated panel session,
   declarative plugin/route permission requirements, and caller-bound service
   facades that enforce existing table/folder RBAC.
6. Client plugin bundles are deploy-time artifacts. There is no runtime plugin
   install or server code loading.
7. Core stays dependency-light: no new runtime dependencies. Build tooling may
   use Vite as a host dev/peer dependency, but no framework runtime is required
   by the core package.

### Constraints

1. Cloudflare Workers cannot load server code at runtime. All server plugin code
   is bundled in the host Worker and supplied via `createCms` config.
2. Plugin client code is built by the host at deploy time and added to the host
   `AssetManifest` (`config.assets`). The panel lazy-loads the entry via dynamic
   `import(url)`.
3. Plugins are trusted first-party code in v1:
   - server plugin code runs in the host Worker;
   - client plugin code runs same-origin with the panel;
   - no iframe sandbox, CSS isolation guarantee, capability sandbox, or
     third-party isolation in v1.
4. The server is the security boundary. Client visibility/permission checks are
   UX only.
5. The panel is prebuilt as Svelte assets in this repo. Framework-agnostic
   plugin clients do not require sharing the panel's Svelte runtime or adding
   an import map. Svelte runtime reuse is automatic at build time when
   auto-detection sees Svelte runtime imports, the installed panel runtime
   version matches exactly, and all used Svelte specifiers are mapped; this is
   invisible to the plugin protocol and does not expose panel components or
   stores.
6. Core must remain provider-agnostic and must not contain email/MIME or other
   product-domain logic.

### Explicit non-goals for v1/v2 initial delivery

- Runtime plugin install/enable from the panel UI.
- Untrusted/third-party plugin sandboxing (iframe/Worker/postMessage isolation).
- Sharing panel state/design-system components across frameworks (tokens and
  the `PanelHost` API are the integration surface).
- Exporting panel Svelte components or stores to plugin clients; only the
  automatic build-level Svelte runtime chunk reuse in §9.3.2 is supported.
- New `RolePermissions` plugin-capability schema; requirements use existing
  table/folder permissions and `Action = 'read' | 'write' | 'delete'`.
- Plugin i18n, nav badges/status polling, plugin settings screens, hot reload.
- Server-side plugin ordering/dependency resolution.
- Enforced CSS/table namespace isolation (contract conventions only).
- Public/unauthenticated plugin HTTP endpoints (all plugin API routes require a
  panel session).

---

## 2. Architecture Overview

### Server flow

```text
createCms(config)
  normalize config (basePath, assets, hooks, plugins)
  createPluginRegistry(config.plugins, { assets, basePath })
    validate definitions, call setup(api), compile routes, validate client refs
  createHookRegistry({ system, user: [...config.hooks, ...registry.hooks()] })
  createPluginRoutes(registry, { rows, files, schema })
    -> GET /api/plugins manifest route
    -> one full-path RouteDef per plugin API route
  core routes + plugin routes are one RouteDef table
```

`fetch` uses the single core router. Plugin routes are full patterns such as
`/plugins/inbox/threads/:id`; there is no `/plugins/:id/*` catch-all route and
no second path parser.

### Panel flow

```text
/auth/me -> session ready
GET /api/plugins -> manifests for panel session
sidebar Plugins group -> link panelUrl(base, '/plugins/<id>')
navigate /plugins/<id>/<rest>
  schema panel route -> { name:'plugin', params:{ id, rest(raw) }, query }
  PluginScreen:
    look up manifest
    load manifest CSS (non-fatal)
    dynamic import client.entry (cache + retry)
    validate default export (apiVersion 1 + routes)
    match raw rest with shared route matcher (static-first)
    create host for plugin, match view, mount/update/unmount lifecycle
```

---

## 3. Shared Routing Contract (`src/routing.ts`)

A new pure module, importable by Worker and panel code, with no HTTP/Svelte
imports. It is the only route-pattern compiler/matcher used by plugin routes,
panel plugin views, and the core router adapter.

### 3.1 Exported symbols

```ts
export const HTTP_METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'HEAD'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export type RouteSegment =
  | { kind: 'static'; value: string }
  | { kind: 'param'; name: string }
  | { kind: 'wildcard'; name: 'key' };

export type CompiledRoutePattern = {
  source: string;
  segments: RouteSegment[];
  hasWildcard: boolean;
};

export type RouteMatch<T> =
  | { kind: 'matched'; value: T; params: Record<string, string> }
  | { kind: 'method_not_allowed'; allowed: string[] }
  | { kind: 'no_match' };

export type MatchOptions = {
  /** Core preserves existing declaration/wildcard ordering; plugin/panel use static-first. */
  precedence?: 'declaration' | 'static-first';
  /** Plugin/panel matching rejects decoded "." and ".." segments. */
  rejectDotSegments?: boolean;
};

export type RouteTableEntry<T> = {
  method: string;
  pattern: CompiledRoutePattern;
  value: T;
};

export function compileRoutePath(path: string): CompiledRoutePattern;
export function compileRouteSegments(
  segments: readonly string[],
  opts?: { allowWildcard?: boolean },
): CompiledRoutePattern;
export function comparePatternSpecificity(
  a: CompiledRoutePattern,
  b: CompiledRoutePattern,
): number;
export function matchCompiledRoutes<T>(
  routes: readonly RouteTableEntry<T>[],
  method: string,
  rawPath: string,
  opts?: MatchOptions,
): RouteMatch<T>;
```

### 3.2 `compileRoutePath` (strict plugin/panel template grammar)

Used for plugin server API paths relative to the plugin root, and plugin client
route paths relative to `/plugins/<id>`.

- Must be a string starting with `/`.
- `/` is allowed and compiles to zero segments (root).
- Every segment must be non-empty; trailing slash is not allowed except `/`.
- No segment may be `.` or `..`.
- No `*` wildcard allowed.
- No `?`, `#`, `\`, whitespace, control characters, or `%`.
- Segments starting with `:` must match `/^:[A-Za-z][A-Za-z0-9_]*$/`.
- `:` is not allowed in a non-param static segment anywhere.
- Param names must be unique within a pattern.
- Static segments may otherwise contain any non-empty printable non-reserved
  text; route templates are source literals.

### 3.3 `compileRouteSegments` (core adapter)

Adapts existing core `RouteDef.segments: string[]` without changing existing
core semantics:

- `:name` segment → param; `*` segment → wildcard `{ kind:'wildcard', name:'key' }`
  (must be last).
- Wildcard allowed only when `allowWildcard: true` (core uses true).
- Preserve existing core test behavior, including literal empty static segments
  (e.g. `['items','']` for trailing-slash routes). No strict validation is
  applied to core route literals beyond wildcard-last.

### 3.4 Raw path splitting and decoding (must be exact)

`matchCompiledRoutes` receives a raw path without query and not URL-decoded:

```ts
function rawPathSegments(rawPath: string): string[] {
  if (rawPath === '') return [];
  const p = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath;
  if (p === '') return [];
  return p.split('/');
}
```

For matching, **every** raw segment is decoded exactly once with
`decodeURIComponent`. If decoding any segment fails (even in unmatched tail
segments), return `{ kind: 'no_match' }`.

Rules:

- Never split a decoded string again. An encoded slash (`%2F`) inside one raw
  segment remains a single decoded param value (e.g. `c%2Fd` → `c/d`). It cannot
  create a new segment boundary.
- Static segments compare against the decoded value exactly.
- Params match a non-empty decoded segment and capture the decoded value.
- Wildcards (core only) capture remaining decoded segments joined with `/`
  under `key`, matching existing core behavior (`files/` → `key:''`, `files` →
  `key:''`).
- Core `precedence:'declaration'`:
  - non-wildcard routes are considered before wildcard routes regardless of
    declaration order (existing two-pass behavior);
  - within each pass, declaration order decides;
  - method selection considers path matches from both passes.
- Plugin/panel `precedence:'static-first'` (no wildcard routes):
  - collect all path-matching routes;
  - among path-matching routes, a route with a static segment at the first
    index where kinds differ beats one with a param segment;
  - ties retain declaration order;
  - choose the highest-precedence path-matching route whose method equals the
    requested method (method compared after upper-casing);
  - if none has that method, return `method_not_allowed` with sorted unique
    methods from all path-matching routes;
  - if no route path-matches, return `no_match`.
- `rejectDotSegments: true`: if any decoded segment equals `.` or `..`, return
  `no_match` before matching.
- Params result is a plain own-property object containing only captured params
  (no wildcard unless present). Use safe construction that cannot mutate
  prototypes; plugin param names cannot be `__proto__` due the name regex.

### 3.5 Core router adapter (`src/http/router.ts`)

- `RouteDef` remains `{ method, segments, handler }`; existing route definitions
  and handler types do not change publicly.
- `matchRoute(routes, method, path)` delegates to `compileRouteSegments` +
  `matchCompiledRoutes` with `{ precedence: 'declaration' }` and the raw path
  directly (no leading base/api prefix; same `apiSub` semantics as today).
- Existing `test/router.test.ts` expectations remain unchanged and green.
- Plugin API routes are registered into the same `RouteDef[]` table by
  `createPluginRoutes`; no plugin-specific router.

### 3.6 Plugin route precedence and ordering

- Plugin API relative path `/` + plugin id `inbox` becomes full core path
  `/plugins/inbox`.
- Relative path `/threads/:id` becomes `/plugins/inbox/threads/:id`.
- Core `matchRoute` uses declaration order, so `createPluginRoutes` must order
  plugin route entries for static-first precedence **within each plugin** before
  appending them:
  - use `comparePatternSpecificity` on compiled full patterns;
  - routes of different lengths never both match the same path, so ordering
    between them is irrelevant; sort is stable and retains setup declaration
    order for ties.
- Result: for plugin routes, static segments outrank params, and same-method
  duplicates are rejected at registration.
- Client plugin route tables use `matchCompiledRoutes` directly with
  `{ precedence: 'static-first', rejectDotSegments: true }`.

---

## 4. Server Plugin Contract

### 4.1 Public types (`src/types.ts`)

`src/routing.ts` exports `HttpMethod`; `src/types.ts` imports and re-exports it.
`src/index.ts` exports `definePlugin`, `PANEL_PLUGIN_API_VERSION`,
`definePanelPlugin`, and all types via existing `export type * from './types.ts'`/
new explicit exports (module exports section below).

```ts
export type { HttpMethod } from './routing.ts';

export type PermissionRequirement =
  | { table: string; action: Action }
  | { folder: string; action: Action };

export type PermissionExpr =
  | PermissionRequirement
  | { anyOf: PermissionRequirement[] }
  | { allOf: PermissionRequirement[] };

export type PluginPanelMeta = {
  /** Required if panel provided; trimmed non-empty, length <= 80 after trim */
  label: string;
  /** Optional; ^[A-Za-z][A-Za-z0-9-]{0,31}$; manifest uses null when absent */
  icon?: string;
  /** Optional finite number; default 100 */
  order?: number;
};

export type PluginClientRef = {
  /** AssetManifest key under assets/plugins/<id>/... */
  entry: string;
  /** Optional single extracted CSS AssetManifest key */
  css?: string;
};

export type PluginRouteOptions = {
  require?: PermissionExpr;
};

export type BoundRowsService = {
  select(table: string, query: SelectQuery): Promise<Row[]>;
  selectWithAggregates(
    table: string,
    query: SelectQuery,
    aggregates: AggregateSpec[],
  ): Promise<{ rows: Row[]; aggregates: Record<string, number> }>;
  insert(table: string, values: Row): Promise<Row>;
  update(table: string, pk: unknown, values: Row): Promise<Row | null>;
  delete(table: string, pk: unknown): Promise<boolean>;
};

export type BoundFileService = {
  head(key: string): Promise<BlobMeta | null>;
  get(
    key: string,
    opts?: { range?: { offset: number; length: number } },
  ): Promise<BlobObject | null>;
  put(
    key: string,
    body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
    meta?: { contentType?: string; custom?: Record<string, string> },
    preconditions?: FilePutPreconditions,
  ): Promise<BlobMeta>;
  delete(key: string): Promise<boolean>;
  move(
    from: string,
    to: string,
    opts?: { overwrite?: boolean },
  ): Promise<BlobMeta>;
  list(
    dir: string,
    opts?: { cursor?: string; limit?: number; includeHidden?: boolean },
  ): Promise<{ entries: FileEntry[]; cursor: string | null }>;
  movePrefix(
    fromPrefix: string,
    toPrefix: string,
    opts?: { overwrite?: boolean; limit?: number; cursor?: string },
  ): Promise<FileMoveBatchResult>;
  deleteKeys(keys: string[]): Promise<FileDeleteBatchResult>;
  deletePrefix(
    prefix: string,
    opts?: { limit?: number; cursor?: string },
  ): Promise<FileDeleteBatchResult>;
};

export type BoundSchemaService = {
  /** Requires any table permission on `name`; denies with 403 otherwise. */
  getTable(name: string): Promise<TableSchema>;
  /** Filtered to tables with any permission (anyTablePermission). */
  listTables(): Promise<string[]>;
  /** Filtered to tables with any permission (anyTablePermission). */
  listAllSchemas(opts?: { includeSystem?: boolean }): Promise<TableSchema[]>;
  createTable(spec: TableSpec): Promise<TableSchema>;
  dropTable(name: string): Promise<void>;
  addColumn(table: string, col: ColumnSpec): Promise<TableSchema>;
  dropColumn(table: string, col: string): Promise<TableSchema>;
  createIndex(table: string, index: IndexSpec): Promise<TableSchema>;
  dropIndex(table: string, name: string): Promise<TableSchema>;
};

export type PluginRequestContext = {
  request: Request;
  url: URL;
  /** Decoded exactly once; only this route's params. Plugin id is not included. */
  params: Record<string, string>;
  query: URLSearchParams;
  /** Authenticated panel session snapshot */
  session: SessionInfo;
  /** Bound services; caller/request supplied automatically; RBAC/hooks still apply. */
  rows: BoundRowsService;
  files: BoundFileService;
  schema: BoundSchemaService;
  /** Dynamic permission check; throws canonical 403 HttpError on failure. */
  require(expr: PermissionExpr): void;
};

export type PluginApiHandler = (
  ctx: PluginRequestContext,
) => unknown | Response | Promise<unknown | Response>;

export type PluginApi = {
  /** Register an API route relative to /plugins/<id>; allowed only during setup. */
  route(
    method: HttpMethod,
    path: string,
    handler: PluginApiHandler,
    opts?: PluginRouteOptions,
  ): void;
  /** Register a hook in the plugin hook pipeline; allowed only during setup. */
  hook(hook: Hook): void;
};

export type PluginDefinition = {
  /** ^[a-z][a-z0-9-]{0,31}$ and unique across plugins */
  id: string;
  /** Panel UI metadata; requires client to be present. */
  panel?: PluginPanelMeta;
  /** Coarse visibility + API gate; omitted = all panel sessions. */
  requires?: PermissionExpr;
  /** Client asset keys; requires panel to be present. Provided from generated assets. */
  client?: PluginClientRef;
  /** Called exactly once synchronously during wiring creation. */
  setup(api: PluginApi): void;
};

export type PanelPluginManifest = {
  id: string;
  label: string;
  icon: string | null;
  order: number;
  /** Panel sub-path without base: always `/plugins/<id>` */
  route: string;
  /** URL pathnames already prefixed with panel base. */
  client: { entry: string; css: string | null };
};

export type PanelRuntimeMetadata = {
  svelte: {
    /** Exact installed svelte package version emitted by the panel build. */
    version: string;
    /** Bare Svelte runtime specifier -> AssetManifest asset key. */
    specifiers: Record<string, string>;
  };
};
```

`CmsConfig` gains:

```ts
plugins?: PluginDefinition[];
```

### 4.2 Permission expression validation and evaluation (`src/plugins/permissions.ts`)

Exports (pure, node-testable):

```ts
export function validatePermissionExpr(value: unknown, field: string): PermissionExpr;
export function satisfiesPermissionExpr(
  permissions: RolePermissions,
  expr: PermissionExpr | null | undefined,
): boolean;
```

Rules:

- `PermissionRequirement` is a plain own-property object with exactly:
  - `{ table: non-empty string, action }` or
  - `{ folder: non-empty string, action }`,
  - `action` is exactly `read` | `write` | `delete`.
- `PermissionExpr` is either a requirement, `{ anyOf: [requirements...] }`, or
  `{ allOf: [requirements...] }` with non-empty arrays; nested expressions are
  rejected; unknown extra keys are rejected. Validation errors are plain `Error`
  with field path/plugin context.
- Evaluation:
  - requirement table → `canTable(permissions, table, action)`;
  - requirement folder → `canFolder(permissions, key, action)`;
  - `anyOf` → at least one requirement true;
  - `allOf` → all requirements true;
  - omitted/`undefined` expression → true.
- Existing `canTable`/`canFolder` semantics are used unchanged (wildcard,
  case-insensitive table matching, longest folder prefix).

### 4.3 `definePlugin` and registry (`src/plugins/define.ts`, `src/plugins/registry.ts`)

`definePlugin(def: PluginDefinition): PluginDefinition` is a typed identity
helper that validates nothing beyond returning the object; full validation
happens in the registry (keeps construction cheap and supports config resolver
closures). `setup` receives an `api` implementation whose registration methods
are only valid during the synchronous `setup` call.

`createPluginRegistry(plugins: PluginDefinition[] | undefined, deps: { assets: AssetManifest; basePath: string }): PluginRegistry`

Contract exports:

```ts
export type RegisteredRoute = {
  pluginId: string;
  method: HttpMethod;
  /** Full template path, e.g. "/plugins/inbox/threads/:id" */
  path: string;
  pattern: CompiledRoutePattern;
  handler: PluginApiHandler;
  require: PermissionExpr | null;
};

export type RegisteredPlugin = {
  id: string;
  panel: { label: string; icon: string | null; order: number } | null;
  requires: PermissionExpr | null;
  client: { entryKey: string; cssKey: string | null } | null;
  routes: RegisteredRoute[];
  hooks: Hook[];
};

export type PluginRegistry = {
  /** Registration order (config.plugins order) */
  list(): RegisteredPlugin[];
  get(id: string): RegisteredPlugin | undefined;
  /** Flattened hooks in registration order (plugin order, then setup hook order) */
  hooks(): Hook[];
  /** Full core RouteDef-compatible descriptors in static-first order within each plugin */
  routes(): RegisteredRoute[];
  /** Accessible manifests sorted by order/label/id for a panel session */
  manifestsFor(session: SessionInfo | null | undefined): PanelPluginManifest[];
};

export function createPluginRegistry(
  plugins: PluginDefinition[] | undefined,
  deps: { assets: AssetManifest; basePath: string },
): PluginRegistry;
```

Validation and construction rules (all fail fast with plain `Error` containing
plugin id and field/route context):

1. `plugins` undefined → empty registry. Provided non-array → error. Each entry
   must be non-null object; `id` must match `/^[a-z][a-z0-9-]{0,31}$/`, unique.
   `setup` must be a function; called exactly once synchronously. If setup
   throws, throw an Error wrapping it with plugin id (preserve `cause` where
   available); reject `api.route`/`api.hook` calls after setup returns.
2. `panel`/`client` pair:
   - both absent → server-only plugin (hooks/routes only, no manifest entry);
   - both present → panel plugin;
   - only one present → error.
   - `panel.label` string; `panel.label.trim()` non-empty; length of trimmed
     label <= 80; stored trimmed.
   - `panel.icon` absent → `icon: null`; if present must be string matching
     `/^[A-Za-z][A-Za-z0-9-]{0,31}$/`. (Allows existing camelCase Icon names.)
   - `panel.order` absent → 100; if present must be finite number.
3. `requires` if present: `validatePermissionExpr`; absent → null.
4. Client asset refs:
   - `client.entry` required string; `client.css` optional string.
   - Asset key grammar: non-empty string; no leading `/`; split on `/`; every
     segment non-empty, not `.`/`..`; allowed chars `[A-Za-z0-9._-]`; no `%`,
     `\`, `?`, `#`, whitespace, control chars. (A single-segment key such as
     `index.html` is syntactically valid; plugin keys normally
     `assets/plugins/<id>/<file>-<hash>.js`.)
   - Each key must be an own property of `deps.assets`.
   - Content types: `entry` contentType lower-cased must start with
     `text/javascript` or `application/javascript`; `css` (if present) must
     start with `text/css`.
   - Store asset keys unchanged (no URL prefix yet).
5. `api.route` validation:
   - method must be exact uppercase member of `HTTP_METHODS`; otherwise error.
   - `path` must pass `compileRoutePath` (relative plugin path; `/` allowed).
   - handler must be function.
   - `opts` if present must be plain object; `opts.require` validated with
     `validatePermissionExpr`.
   - Full path = `/plugins/${id}` + (relative path === '/' ? '' : relativePath);
     compile with `compileRoutePath` again (full canonical path).
   - Duplicate rule per plugin: no two routes with same method and same
     param-normalized segment shape (replace param names with `:`; e.g.
     `/threads/:id` and `/threads/:slug` conflict; `/threads/:id` and
     `/threads/summary` do not). Error identifies both original paths.
   - Routes may be registered only during `setup`; object snapshot after setup.
6. `api.hook`: hook element is appended; validation is performed by existing
   `createHookRegistry` when wiring builds the combined user hooks array (plain
   `Error` as today). Registry does not reimplement hook validation. Hook order
   in `registry.hooks()` is registration order: `config.plugins` order, then
   within each plugin `api.hook` call order. Panel `order` never affects hook
   order.
7. `manifestsFor(session)`:
   - session must be non-null object, `session.panel === true`, and
     `typeof session.username === 'string' && session.username !== ''`;
     otherwise return `[]`.
   - include only plugins with `panel` + `client` whose `requires` is absent or
     `satisfiesPermissionExpr(session.permissions, requires)` is true.
   - Sort included plugins by:
     1. `order` ascending (numeric);
     2. trimmed `label` ascending by UTF-16 code unit comparison
        (`a < b ? -1 : a > b ? 1 : 0`);
     3. `id` ascending same comparison.
   - Manifest `icon` is stored icon or `null`.
   - `route: '/plugins/' + id`.
   - URL helper: for asset key `key` and basePath `b`:
     - if `b === '/'` → `'/' + key`;
     - else → `b + '/' + key`;
     - `basePath` passed from normalized wiring (`/admin` style, no trailing
       slash unless `/`); registry itself treats basePath as already normalized
       and tests only normalized values.
   - Manifest `client: { entry: url(entryKey), css: cssKey ? url(cssKey) : null }`.
   - Never include hooks, routes, permission expressions, require fields, or
     internal keys.

### 4.4 Request scope and bound services (`src/plugins/request-scope.ts`)

`createPluginRequestContext(deps)` builds `PluginRequestContext` per request.
Bound facades never expose raw `CallCtx`; internal helper passes
`{ caller: originalCaller, request }` to underlying services for every call.

- `rows`: same `RowsService` methods/args without trailing `CallCtx`; each call
  forwards to `RowsService` with the bound `CallCtx`. RBAC, hooks, validation,
  cache, versions all remain active. No `skipHooks` option in bound methods.
- `files`: same `FileService` methods/args without `CallCtx` (defaults for
  optional `meta`/`opts` as in service); forwards bound `CallCtx`.
- `schema`:
  - read methods (`getTable`, `listTables`, `listAllSchemas`) enforce
    `anyTablePermission(session.permissions, table)`:
    - `getTable(name)` throws `HttpError(403, 'FORBIDDEN', 'forbidden')` if no
      permission for that table;
    - `listTables()`/`listAllSchemas(opts)` filter returned tables to those
      passing `anyTablePermission` (preserve service ordering); `getTable` raw
      schema is returned (hidden-column stripping is a panel concern, not
      engine-level);
  - DDL methods forward `CallCtx` to the existing `SchemaService` methods which
    enforce their existing table permissions/hooks.
- `session` is constructed by the HTTP wrapper as
  `{ username, role, panel: true, permissions }` from the resolved caller.
- `params` is the matcher result params object (decoded once, own properties).
- `query` is `url.searchParams`.
- `require(expr)` evaluates via `satisfiesPermissionExpr(session.permissions,
  expr)` and throws `new HttpError(403, 'FORBIDDEN', 'forbidden')` if false;
  invalid expression throws plain Error (should be pre-validated).

---

## 5. Server HTTP Contract

### 5.1 Plugin API route table (`src/http/routes/plugins.ts`)

`createPluginRoutes(registry: PluginRegistry, services: { rows: RowsService; files: FileService; schema: SchemaService }): RouteDef[]`

Returns:

1. **Manifest route**:
   - `method: 'GET'`, `segments: ['plugins']` → `GET ${apiBase}/plugins`.
   - Preconditions:
     - `caller.username` must be a non-empty string; otherwise throw
       `HttpError(401, 'UNAUTHENTICATED', 'Authentication required')`
       (including `null`/missing/empty; system callers with `username: null`
       receive 401 on plugin routes by design).
     - `caller.panel === true`; otherwise throw
       `HttpError(403, 'FORBIDDEN', 'forbidden')` (use existing denied helper
       shape).
   - Build `session = { username, role, panel: true, permissions: caller.permissions }`.
   - Return `json(registry.manifestsFor(session), 200)` — existing
     `cache-control: no-store` envelope `{ data: PanelPluginManifest[] }`.
   - Other methods on `/plugins` are handled by the core router → `405` with
     `Allow: GET` (existing `jsonError` + allow header behavior).
2. **Plugin API routes**:
   - One `RouteDef` per `RegisteredRoute`, `segments` from its full template
     path (e.g. `['plugins','inbox','threads',':id']`), method exact.
   - Ordering: sorted by `comparePatternSpecificity` (stable) before returning,
     so core declaration-order matching gives static-first precedence.
   - Handler wrapper:
     1. Authenticate panel caller exactly as manifest route (401/403) and build
        `SessionInfo`.
     2. Look up plugin in registry; if missing → `HttpError(404,'NOT_FOUND','not found')`
        (defensive; routes only exist for registered plugins).
     3. If plugin `requires` present and not satisfied → `403 FORBIDDEN`.
     4. If route `require` present and not satisfied → `403 FORBIDDEN`.
     5. Build `PluginRequestContext` with `request`, `url`, matcher `params`
        (route params only), `query: url.searchParams`, `session`, bound
        services, `require`.
     6. Invoke handler and await result inside a try/catch:
        - if result is a `Response` instance → return as-is;
        - otherwise `json(result ?? null, 200)`;
        - `HttpError` → `toErrorResponse(err)`;
        - any other thrown/rejected/serialization error (including
          `JSON.stringify` failure) → `toErrorResponse(err)` (canonical 500
          `{ error: { code: 'INTERNAL', message: 'Internal error' } }`);
        - never include stack/details in responses.
   - Resulting `Response` passes through existing `fetch` HEAD body stripping
     (`bodylessError`) in `src/create.ts`; plugin route wrapper itself may
     return the error response.
   - Unknown plugin id/path has no matching `RouteDef` → existing core 404.
   - Wrong method on a matched path → core 405 with sorted unique literal
     methods from path-matching routes (plugin routes are ordinary routes; no
     synthetic HEAD).
   - HEAD routes are not implied by GET; a plugin wanting HEAD API must
     register `HEAD` explicitly (core router behavior unchanged).

`apiBase` remains `${basePath}/api` or `/api` when `basePath === '/'`; the core
router strips `apiBase` before matching.

### 5.2 Wiring (`src/create.ts`)

- `normalizeConfig` keeps `...raw`; `plugins` raw passes through to registry
  validation. `assets` default remains `defaultAssets` when omitted.
- `buildWiring`:
  1. Normalize config.
  2. Create plugin registry with `(config.plugins, { assets: config.assets, basePath: config.basePath })`.
     Invalid plugin config throws during wiring creation (on first `fetch`/
     `connect`/`admin`/`as`/`asUser`/`migrate`/`ensureStarted` as existing lazy
     wiring).
  3. Build `userHooks = [...(config.hooks ?? []), ...registry.hooks()]` (new
     array; never mutate `config.hooks`).
  4. `createHookRegistry({ system: systemHooks, user: userHooks, getServices })`.
     Existing validation of all hooks (including plugin hooks) happens here.
     Hook order: built-in system hooks → `config.hooks` → plugin hooks in
     registration order.
  5. Create services (`schema`, `files`, `rows`, `auth`, `startup`), asset
     handler, core routes, then `createPluginRoutes(registry, { rows, files, schema })`
     appended to route table. Plugin routes cannot collide with core routes due
     to the `/plugins/<id>` prefix; registry validates intra-plugin duplicates.
  6. No other change to existing fetch/auth/cache/asset behavior.

### 5.3 Public package exports

- `src/index.ts` additionally exports:
  - `definePlugin` from `./plugins/define.ts`;
  - `definePanelPlugin`, `PANEL_PLUGIN_API_VERSION` from `./plugin-client.ts`;
  - type exports already via `export type * from './types.ts'`; ensure
    `HttpMethod` exported publicly (re-export in `types.ts` and/or explicit
    `export type { HttpMethod } from './routing.ts'`).
- `package.json` `exports` adds:
  - `"./panel-client": "./src/plugin-client.ts"`
  - `"./build": "./src/build/plugin-assets.ts"`
  - existing `.` / `./cloudflare` / `./assets` remain.
- `package.json` `files` includes build helper and examples if published; any
  package.json change is owned by the build-helper delegate (or lead) and must
  not collide with other wave delegates.

---

## 6. Panel Server Manifest API

Core route `GET ${apiBase}/plugins` is implemented per §5.1 and returns:

```json
{
  "data": [
    {
      "id": "inbox",
      "label": "Inbox",
      "icon": "mail",
      "order": 20,
      "route": "/plugins/inbox",
      "client": {
        "entry": "/admin/assets/plugins/inbox/index-4f2a9c1d.js",
        "css": "/admin/assets/plugins/inbox/index-9c1e2b7a.css"
      }
    }
  ]
}
```

- Includes only plugins with `panel` + `client` whose `requires` pass for the
  authenticated panel session.
- Sorted by `order`, trimmed `label`, `id`.
- `css` is `null` when plugin has no CSS asset.
- Manifest never exposes hooks/routes/requires/client asset keys.
- `cache-control: no-store` via existing `json()`.
- Panel does not need a separate manifest auth endpoint; it relies on this
  endpoint's errors (401 triggers normal unauthorized/login handling; 403 shows
  panel error state).

---

## 7. Client Plugin Protocol (framework-agnostic)

### 7.1 Definitions and helpers (`src/plugin-client.ts`, types in `src/types.ts`)

Public types:

```ts
export type Theme = 'light' | 'dark';

export type PanelStore<T> = {
  get(): T;
  /**
   * Subscribe to future changes only (does not invoke immediately).
   * Returns idempotent unsubscribe. Subscriber exceptions are isolated.
   */
  subscribe(callback: (value: T) => void): () => void;
};

export type PanelApiOptions = {
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  raw?: boolean;
};

export type PanelRouteTarget = {
  /** Full base-prefixed browser URL suitable for an anchor href. */
  href(subPath?: string): string;
  /** Navigate through the panel SPA router. */
  navigate(subPath?: string, opts?: { replace?: boolean }): void;
};

export type PanelHost = {
  session: PanelStore<SessionInfo>;
  theme: PanelStore<Theme>;

  canTable(table: string, action: Action): boolean;
  canFolder(key: string, action: Action): boolean;

  api<T = unknown>(
    method: string,
    path: string,
    opts: PanelApiOptions & { raw: true },
  ): Promise<Response>;
  api<T = unknown>(
    method: string,
    path: string,
    opts?: PanelApiOptions & { raw?: false },
  ): Promise<T>;

  pluginApi<T = unknown>(
    method: string,
    path: string,
    opts: PanelApiOptions & { raw: true },
  ): Promise<Response>;
  pluginApi<T = unknown>(
    method: string,
    path: string,
    opts?: PanelApiOptions & { raw?: false },
  ): Promise<T>;

  routes: {
    /** Relative to /plugins/<pluginId>; default subPath "" is plugin root. */
    plugin: PanelRouteTarget;
    /** Relative to panel root, e.g. "/files". */
    panel: PanelRouteTarget;
    /** Intercept native same-origin anchor clicks. */
    handleLinkClick(event: MouseEvent): void;
  };

  toast(message: string, kind?: 'info' | 'success' | 'error'): void;

  /** Aborted when the plugin host is disposed. */
  readonly signal: AbortSignal;
};

export type PanelRouteProps = {
  params: Readonly<Record<string, string>>;
  query: Readonly<Record<string, string>>;
};

export type PanelRouteView = {
  mount(target: HTMLElement): void | Promise<void>;
  update(props: PanelRouteProps): void;
  unmount(): void | Promise<void>;
};

export type PanelRouteViewFactory = (
  host: PanelHost,
  initialProps: PanelRouteProps,
) => PanelRouteView;

export type PanelClientRoute =
  | { path: string; view: PanelRouteViewFactory; load?: never }
  | { path: string; load: () => Promise<PanelRouteViewFactory>; view?: never };

export type PanelClientPluginDefinition = {
  apiVersion: 1;
  routes: PanelClientRoute[];
};

export const PANEL_PLUGIN_API_VERSION = 1 as const;

export function definePanelPlugin(
  def: PanelClientPluginDefinition,
): PanelClientPluginDefinition;

/** Server plugin registration helper */
export function definePlugin(def: PluginDefinition): PluginDefinition;
```

`definePanelPlugin` is a tiny identity/type helper; it must not import panel
internals, Svelte, or browser-only globals at module scope so it can be bundled
into self-contained plugin chunks. The shell performs full runtime validation
after importing the module (see §7.3).

`src/plugin-client.ts` (served as package export `@ikan/cms/panel-client`) must
re-export all client protocol types from `src/types.ts` (`Theme`, `Action`,
`PanelStore`, `PanelApiOptions`, `PanelRouteTarget`, `PanelHost`,
`PanelRouteProps`, `PanelRouteView`, `PanelRouteViewFactory`, `PanelClientRoute`,
`PanelClientPluginDefinition`) alongside `definePanelPlugin` and
`PANEL_PLUGIN_API_VERSION`, so plugin bundles import runtime helper and types
from one entry point. `src/index.ts` re-exports the same public types via
`types.ts`.

### 7.2 `PanelHost` semantics

- **No `pluginId`/`basePath` fields.** Plugins use `host.routes.*`,
  `host.pluginApi`, and `host.api`; they never build base/plugin URLs manually.
- `session` / `theme`:
  - initial values available from `get()`;
  - `subscribe` only fires on value changes (theme toggled or session object
    changed; do not notify if value is shallow-equal);
  - shell tracks all host subscriptions and removes them on host disposal even
    if plugin forgets to unsubscribe; individual unsubscribe idempotent;
  - subscriber exceptions are caught/logged and do not block other listeners.
  - `session` changes are rare (session refresh/login/logout); host remains valid
    until disposal.
- `canTable`/`canFolder`: use current `host.session.get().permissions` and
  existing `canTable`/`canFolder` from core permissions; UX-only.
- `api` / `pluginApi`:
  - `api` path is relative to panel API base (e.g. `'/files'`, `'/schema'`);
    `pluginApi` path is relative to `/plugins/<id>`.
  - Path validation (both): must be a string; normalize missing leading `/` by
    prefixing one; path must not contain `?`, `#`, `\`, control chars; split
    path segments: reject `.`/`..`, empty inner segments, trailing slash for
    non-root; for `pluginApi`, the relative root `/` (or `''`) resolves to
    `/plugins/<id>` (no trailing slash) and other paths `/x` resolve to
    `/plugins/<id>/x`.
  - `api` invalid path rejects with `ApiError(400, 'VALIDATION', ...)` without
    network call; same for `pluginApi`.
  - Query option uses existing panel `buildQuery` semantics (values `undefined`,
    `null`, and `''` skipped; scalar only; query object stringified).
  - Body: uses existing panel request behavior (direct body types: string,
    Blob, ArrayBuffer, ArrayBufferView, URLSearchParams, FormData,
    ReadableStream; otherwise JSON-stringified with `content-type:
    application/json` unless caller header set).
  - `headers` passed through (browser cookie header is forbidden naturally).
  - `signal` optional; also host automatically links host disposal signal to
    in-flight host API requests; aborting rejects with the abort reason/AbortError
    and does not trigger login/logout or `ApiError`.
  - Success non-raw: unwrap `{ data }` and return `data` (`undefined` for 204/
    empty body); enforce existing envelope expectations (invalid JSON/envelope
    → `ApiError(res.status, 'INVALID_RESPONSE', ...)`).
  - Success `raw: true`: return `Response` as-is for `res.ok`; caller owns body.
  - Non-2xx: parse canonical error envelope into `ApiError(status, code,
    message)` via existing request behavior; 401 triggers existing panel
    unauthorized handler (`onUnauthorized`) unless already handling (normal
    behavior; no skipUnauthorized exposed in v1).
  - `pluginApi` internally prefixes `/plugins/<pluginId>`; pluginId is
    validated server-side at build/wiring; path joining must not allow escaping
    plugin prefix via `..` (validated).
- `routes.plugin` / `routes.panel`:
  - `subPath` semantics: optional string; default `''`; must be a valid panel
    subpath. Normalize a missing leading `/` to `/` for non-empty; allow root
    `'/'`; allow optional `?query` suffix (search preserved verbatim; no `#`
    allowed; no `\`, control chars; path portion cannot have empty inner
    segments, `.`/`..`; percent-encoded segments must decode cleanly once).
  - `plugin.href(sub)` → full browser URL: base path + `/plugins/<id>` +
    normalized sub path/search (`sub ''`/`/` → plugin root without trailing
    slash); uses existing `panelUrl`/base normalization.
  - `plugin.navigate(sub, opts)` → calls panel router `navigate` with the
    corresponding panel sub-path (`/plugins/<id>/...`).
  - `panel.href(sub)` → base-prefixed URL for panel subpath (e.g. `/files`).
  - `panel.navigate(sub, opts)` → panel router navigate with panel subpath.
  - `handleLinkClick(event)` delegates to the panel router's existing
    `handleLinkClick` (must be invoked with the native `MouseEvent` or an event
    whose `currentTarget`/fields match; framework adapters pass native event).
    It intercepts internal same-origin anchors and calls the panel router.
- `toast`: calls existing panel `toast(message, kind)`; kind default `'info'`.
- `signal`: AbortController owned by host; aborted when host is disposed
  (leaving plugin route, no mounted view, logout/session loss, or plugin error
  teardown). Shell aborts before/during teardown cleanup so pending API calls
  reject; view `unmount()` is still called and awaited/caught.
- Shell owns host creation/disposal; plugin views must not stash host globally
  across unmount without cleanup.

### 7.3 Plugin entry module contract

Entry default export must be `PanelClientPluginDefinition`:

- module default is a non-null object; `apiVersion === 1`; `routes` is a
  non-empty array (at least one route; panel plugin without any UI route is not
  useful in v1).
- Each route:
  - `path` passes `compileRoutePath` (relative to plugin root; `/` allowed;
    no wildcards/trailing slash/dot segments).
  - exactly one of `view` (function) or `load` (function returning Promise of
    factory) is present; neither/both invalid.
  - duplicate route shapes are rejected: two routes whose compiled segment kind
    shapes match after normalizing param names (e.g. `/threads/:id` and
    `/threads/:slug` conflict) → module error.
- Module entry must be a self-contained browser ESM chunk:
  - no bare/absolute imports that need an import map or shared panel runtime,
    **except** when the build helper automatically shares the panel's Svelte
    runtime (§9.3.2): emitted plugin JS may retain only the Svelte runtime bare
    specifiers listed in `panelRuntime.svelte.specifiers` (resolved by the
    panel's import map);
  - all other imports must resolve via relative URLs to sibling chunks/assets
    emitted for that plugin, or be bundled into the chunk;
  - framework runtime is bundled, imported from build-helper-shared chunks
    using relative URLs, or (for Svelte only, opt-in) imported from the
    panel-shared Svelte runtime via the import map;
  - dynamic imports use relative URLs;
  - module-level browser globals are allowed only inside view methods/function
    bodies where possible; no panel-internal imports.
- Plugin CSS:
  - at most one CSS file per plugin entry, referenced by `client.css`;
  - shell loads it before calling view `mount` (see §8.4);
  - plugin must scope styles under its own classes or `[data-plugin-id]` scope,
    use panel tokens, define dark overrides under `html[data-theme='dark']` or
    tokens, not override `body`/`*`/`:root`/`html`, not set `data-theme`, not
    implement theme toggles.
  - plugin JS must not mutate `document.documentElement.dataset.theme`,
    `localStorage['cms-theme']`, or panel globals.
- View contract:
  - `mount(target)` owns DOM inside `target`; may be sync or async (Promise).
  - `update(props)` is synchronous; called for param/query changes that still
    match the same route definition; must not mount/unmount; plugin may choose
    to ignore/reset internal state.
  - `unmount()` cleans up listeners/timers/observers and DOM it created; may
    return Promise; shell awaits/catches; shell removes target afterwards.
  - View must tolerate host disposal: `host.signal` aborts; pending async work
    should stop/ignore; no writes after unmount.
  - `PanelRouteProps.params` contains decoded matched params for that route
    (own properties); `query` is the parsed first-value-wins query object from
    panel router (same as route.query). Shell passes fresh snapshot objects on
    initial and each changed update.
  - View errors after mount in event handlers/async work are plugin
    responsibility (trusted code); shell catches factory/mount/update/unmount/
    load errors only. Plugin frameworks may provide their own error boundaries
    inside a view.

---

## 8. Panel Shell Integration

### 8.1 Panel routing (`src/panel/lib/router.ts`)

- `PanelRouteName` adds `'plugin'`.
- Route shape: `{ name: 'plugin', params: { id: string; rest: string }, query: PanelQuery }`.
- Matching rules (preserve all existing routes/behavior):
  - `/plugins` alone → `notFound`.
  - `/plugins/<id>` → id = decoded segment (decode once; invalid percent /
    `.`/`..`/empty → `notFound`), `rest = ''`.
  - `/plugins/<id>/<seg...>` → `rest` is the **raw percent-encoded** remainder
    path starting with `/`, preserving segment boundaries (e.g. `/plugins/inbox/a%2Fb`
    has `rest:'/a%2Fb'`, not decoded/re-split). Trailing slashes are stripped by
    existing non-files normalization before splitting (`/plugins/inbox/x/` →
    rest `'/x'`; `/plugins/inbox/` → `rest:''`).
  - Validate each remainder raw segment by decoding once for validation only:
    invalid percent, empty segment (inner/double slash), decoded `.`/`..` →
    `notFound`. Do not replace the stored raw rest with decoded values.
  - `id` is decoded once; not validated against plugin id regex here (manifest
    lookup rejects unknown/invalid ids as not-found); query parsed by existing
    `parseQuery` (first value wins).
  - `/files`, `/tables`, `/tables/:table`, `/tables/:table/edit`, `/rbac/...`,
    `/login`, `/` matching/redirect behavior unchanged.
- Existing pure tests in `test/panel-router.test.ts` continue to pass; add
  plugin route cases including `%2F`, `%25`, dot-segment rejection, trailing
  slash, query.

### 8.2 Manifest store (`src/panel/lib/plugins.svelte.ts`)

Reactive store (`status: 'loading' | 'ready' | 'error'`, `plugins: PanelPluginManifest[]`,
`error: string | null`) with:

- `loadPlugins()`: if no panel session, clear and return; otherwise request
  `api.plugins()` (`GET /plugins`) with a generation token and optional
  AbortController; set loading; on success only commit if generation current;
  on error set error (if 401, existing api unauthorized handler clears session
  and store resets; store does not retain stale plugins); stale completions
  ignored.
- `resetPlugins()`: increment generation, abort in-flight request if any, clear
  plugins/error/status to idle/loading as appropriate; called synchronously
  when session becomes null/`panel !== true`/username or role changes/logout/
  401.
- App/session effect owns synchronizing store:
  - load once when session becomes ready with `panel === true`, username
    non-empty, and identity `(username, role, panel)` changed;
  - reset when session disappears, panel false, identity changes, or on 401/
    logout;
  - never reload in a loop on error; retry only via explicit `loadPlugins()`.
- `api.ts` adds `plugins(): Promise<PanelPluginManifest[]>` calling
  `request<PanelPluginManifest[]>('GET', '/plugins')` and returning `data`.
- `request` adds `signal?: AbortSignal` to `RequestOptions`; abort during fetch
  rethrows abort reason/DOMException (does not convert to network ApiError or
  trigger unauthorized); abort while reading body similarly propagates; tests
  for abort behavior added to `test/panel-api.test.ts` (or pure helper).

### 8.3 Landing, nav, and route gating (`App.svelte`, router helpers, `Login.svelte`)

- Nav rendering:
  - Existing core nav sections remain capability-gated by `visibleNav`.
  - When `pluginsStore.plugins.length > 0`, render a `Plugins` group after core
    nav groups (`div.nav-group` with `nav-heading` "Plugins" and links):
    - each link: `href = panelUrl(base, manifest.route)`,
      `onclick={handleLinkClick}`,
      active when `route.name === 'plugin' && route.params.id === manifest.id`,
      icon `<Icon name={manifest.icon ?? 'plugin'} size={18} />`,
      label escaped by Svelte.
  - Manifest labels/icons from server are treated as display text; Svelte
    escaping is required; no raw HTML injection.
  - Icon component adds `plugin` fallback icon and `mail` (used by example);
    unknown names already render existing square fallback.
- Landing resolver (needed for plugin-only sessions):
  - Add pure helper (e.g. `resolveLandingPath(session, plugins)` in panel lib):
    if `panel !== true` → null; priority:
    1. `/tables` if `visibleNav(session).includes('tables')`;
    2. `/files` if includes files;
    3. `/rbac/roles` if roles available, else `/rbac/users` if users available;
    4. first manifest `route` if plugins non-empty;
    5. `/tables` (empty-state fallback).
  - Root `/` and login completion without a valid `next` must use this landing
    path. If landing would need plugin manifests and store is not `ready` yet,
    show boot/loading state (spinner) rather than redirecting to `/tables`;
    when manifests become ready/error, redirect to chosen landing (or `/tables`
    on error with no core nav).
  - Explicit `next` query after login is still validated by existing
    `sanitizeNext` rules and takes precedence (deep links to `/plugins/...`
    must survive login).
  - Update `redirectTarget`/App/Login behavior and `test/panel-router.test.ts`
    expectations as needed; add tests for plugin-only landing and no-plugin
    regression.
- Empty state and screen gating:
  - `Nothing here yet` empty state shows only when:
    - session is panel-ready, `visibleNav(session).length === 0`,
    - plugin store is `ready` with zero accessible plugins, and
    - current route is not a plugin route (plugin route renders its own
      loading/error/not-found state).
  - While plugin store is `loading` and no core nav destination exists, show
    loading spinner (not "Nothing here yet").
  - Core screens remain gated by capabilities:
    - tables screens require `visibleNav` includes `'tables'`;
    - files require includes `'files'`;
    - rbac roles require `canViewRoles` (existing helper) and users require
      `canViewUsers`; otherwise render `Page not found`.
  - Direct navigation to inaccessible core screens must not call their API
    screens; show `Page not found` (existing EmptyState markup to be shared
    styling where appropriate).
- Route rendering:
  - `route.name === 'plugin'` → render `<PluginScreen route={route} />` (new
    screen; see §8.4).
  - Existing route screens (`tables`, `tableRows`, `tableEdit`, `files`,
    `rbacRoles`, `rbacRole`, `rbacUsers`) keep existing props/behavior.

### 8.4 Plugin screen/runtime (`src/panel/screens/PluginScreen.svelte`, `src/panel/lib/plugin-runtime.ts`, `src/panel/lib/plugin-host.ts`)

Pure/shared responsibilities should be split so node tests can exercise
non-DOM logic without runes/DOM:

- `plugin-runtime.ts` (no runes; inject dependencies for tests):
  - path/URL validation helpers for host route targets and API paths;
  - module response validation (`validatePluginModule`), route table compile +
    match (`matchPluginRoutes`) using shared routing;
  - route props construction/equality (`makeRouteProps`, `sameRouteProps`);
  - lifecycle state machine/loader helpers with injectable import/CSS/DOM
    callbacks (or factory accepting target-like interface) for cancellation,
    retry, update queueing tests;
  - cache-bust URL builder.
- `plugin-host.ts` (or host factory; may take injected deps so pure parts are
  testable):
  - builds `PanelHost` from `pluginId`, panel `api`/`request`, `sessionStore`,
    `themeStore`, `toast`, router helpers, permissions helpers;
  - creates `AbortController` for `signal`; tracks store subscriptions and
    in-flight host API calls; disposes by aborting signal, aborting tracked API
    controllers, clearing listener sets;
  - `host.routes` target implementations use panel `basePath`, `panelUrl`,
    `navigate`, `handleLinkClick`;
  - `api`/`pluginApi` wrappers validate paths and call panel `request` with
    overload/raw/signal handling; link host signal with caller signal (e.g.
    `AbortSignal.any` when available, otherwise manual forwarding) and track
    in-flight requests for disposal abort.
- `PluginScreen.svelte` orchestration for current plugin route:
  1. Read session and plugins store. If no session/no panel → nothing (App
     handles auth screens).
  2. Manifest state:
     - store `loading` → loading spinner;
     - store `error` → plugin error state with safe message + Retry button that
       calls `loadPlugins()`;
     - store `ready` and no manifest with `id === route.params.id` → `Page not
       found` state; do not import any module;
     - manifest found → proceed.
  3. On manifest/route/plugin change:
     - cancel/deactivate prior load token; unmount prior view if any; dispose
       host; release prior CSS refcount;
     - acquire plugin CSS (if `manifest.client.css !== null`) via stylesheet
       manager: dedupe by href, append `<link rel="stylesheet" data-plugin-css="<id>"
       href=...>`, await load/error (error logs warn, non-fatal, remove failed
       link or mark failed so retry can re-add; mount continues); release on
       unmount/leave/plugin change/logout;
     - load entry module via dynamic `import(entryUrl)` with cache map keyed by
       URL; on failure remove cache entry; retry uses cache-busted URL
       (`?cms_plugin_retry=<n>`; asset handler ignores query) and validates
       def;
     - compile/validate client routes and match `route.params.rest` (raw) via
       shared matcher `{ precedence:'static-first', rejectDotSegments:true }`;
       if no match → unmount/dispose/release CSS as applicable, render plugin
       not-found state;
     - create host (new for this active view session) and view via
       `view(host, initialProps)` (or load lazy view first; loading state while
       awaiting);
     - append target `div.plugin-root[data-plugin-id]` inside screen container
       (inside `main.app-main`), call `await view.mount(target)`; loading state
       until mount resolves; if cancelled before mount resolves, immediately
       call `unmount()` in try/catch and discard; never attach stale UI;
     - on subsequent route updates that still match the same route definition:
       compute next props; if changed and view mounted, call `view.update(next)`
       synchronously (catch errors); if a mount is pending, queue latest props
       and apply after mount resolves if still active; if props equal do
       nothing; do not unmount/remount;
     - route definition changes within same plugin: clean up old view/host? Host
       may be recreated per active view to simplify disposal; CSS release/reuse
       by href refcount; load/match/mount new view;
     - leaving plugin route or logout: cancel token, await/catch `unmount`,
       remove target, dispose host, release CSS;
     - error states:
       - factory/mount/load/update/unmount failures: catch; attempt best-effort
         `unmount()` if a view exists; clear target; dispose host; show shell
         error state with plugin label/id, safe message (`errorMessage`), Retry
         button; shell/nav remain usable;
       - Retry for load/entry failures reattempts import (cache-bust for entry)
         and view creation; Retry for view errors creates fresh view/host/target;
       - unmount errors are logged via `console.error`, never block navigation;
       - loading state shows existing spinner pattern; suppress flash if mount
         resolves synchronously (optional microtask/raf threshold allowed).
  4. CSS wrapper and layout:
     - screen root `.plugin-root` / wrapper has `data-plugin-id`; existing
       `app.css` adds minimal `.plugin-root { min-width: 0; color: var(--text); }`
       and plugin nav/error/loading styles using tokens; no aggressive resets.
     - plugin content area inside existing `.app-main`; plugin owns inner layout.
  5. No plugin route guard beyond manifest membership and client route match;
     never import a module for a plugin not returned by `/plugins` or when store
     errored/loading.

### 8.5 Theme and CSS contract

- Panel owns `document.documentElement.dataset.theme` (`light|dark`) and
  `localStorage['cms-theme']`; `initTheme`/`toggleTheme` unchanged externally;
  add subscription mechanism to `theme.svelte.ts`:
  - `subscribeTheme(callback): () => void` called on actual theme changes
    (including toggle); returns unsubscribe; existing `themeStore.theme`
    remains; plugin host wraps as `PanelStore<'light'|'dark'>`; `theme.get()`
    returns current resolved theme.
- Stable CSS custom properties on `:root` (actual `src/panel/app.css`, frozen):
  - foundation: `--radius`, `--radius-sm`, `--font-sans`, `--font-mono`,
    `--sidebar-w`, `--header-h`;
  - surfaces/text: `--bg`, `--surface`, `--surface-2`, `--text`, `--muted`,
    `--border`, `--border-strong`;
  - primary: `--primary`, `--primary-hover`, `--primary-soft`, `--primary-text`,
    `--on-primary`, `--primary-tint`, `--focus-ring`;
  - danger: `--danger`, `--danger-hover`, `--danger-soft`, `--danger-border`,
    `--danger-text`, `--on-danger`;
  - success: `--success`, `--success-hover`, `--success-soft`,
    `--success-border`, `--success-text`, `--on-success`;
  - info/warning: `--info-soft`, `--info-border`, `--info-text`, `--warning`;
  - effects: `--overlay`, `--shadow-sm`, `--shadow-md`, `--shadow-lg`.
- `color-scheme` is set by panel per theme.
- Plugin CSS uses tokens for colors/surfaces/focus/shadows; defined namespaced
  custom props for extra colors; scoped selectors; no global resets/body/*
  overrides/panel internal class assumptions; relies on `color-scheme` for
  native controls. CSS link loading/cleanup is shell-owned as in §8.4.
- Plugin JS needing computed colors uses `host.theme` store/`get()`; CSS vars
  update automatically.

---

## 9. Client Build Pipeline (`src/build/plugin-assets.ts`)

The host app maintains a build script using the core-owned helper; the helper
is the only place that computes client asset manifests/hashes.

### 9.1 Helper API and generated module

Export from `@ikan/cms/build` (package export `./build`):

```ts
export type BuildPluginAssetsOptions = {
  /** plugin id -> client entry source path (relative to cwd or absolute) */
  entries: Record<string, string>;
  /** Output generated TS module path. */
  outFile: string;
  /** Framework compiler plugins (e.g. @sveltejs/vite-plugin-svelte, @vitejs/plugin-react) */
  vitePlugins?: unknown[];
  /** Optional metadata override (defaults to panelRuntime from @ikan/cms/assets; tests). */
  panelRuntime?: PanelRuntimeMetadata;
  /** Optional minify; default true */
  minify?: boolean;
};

// Shared-package chunking and panel Svelte runtime reuse are automatic; there
// are no `shared` or `sharePanelSvelte` options. Supplying either own property
// (even undefined) is rejected with a plain Error.

export type BuildPluginAssetsResult = {
  assets: AssetManifest;
  clients: Record<string, PluginClientRef>;
};

export async function buildPluginAssets(
  opts: BuildPluginAssetsOptions,
): Promise<BuildPluginAssetsResult>;
```

Generated `outFile` format (generated; never hand-edit):

```ts
// AUTO-GENERATED by @ikan/cms/build. Do not edit by hand.
import type { AssetManifest, PluginClientRef } from '@ikan/cms';

export const pluginAssets: AssetManifest = { /* ... */ };
export const pluginClients: Record<string, PluginClientRef> = { /* ... */ };
```

Host usage:

```ts
// scripts/build-plugins.ts
import { buildPluginAssets } from '@ikan/cms/build';

await buildPluginAssets({
  entries: { inbox: 'plugins/inbox/client/index.ts' },
  outFile: 'src/plugin-assets.generated.ts',
});
```

Worker usage:

```ts
import { panelAssets } from '@ikan/cms/assets';
import { pluginAssets, pluginClients } from './plugin-assets.generated.ts';
import { inboxPlugin } from './plugins/inbox/server.ts';

const cms = createCms<Env>((env) => ({
  ...
  assets: { ...panelAssets, ...pluginAssets },
  plugins: [inboxPlugin({ client: pluginClients.inbox, archive: env.INBOX_ARCHIVE })],
}));
```

### 9.2 Build requirements

For each `entries[id]`:

- id must match plugin id regex; entry source must exist; duplicates impossible
  (record keys unique).
- Build with Vite/Rollup into memory (or temp directory cleaned up) using
  provided `vitePlugins`, production mode, minify default true, target ES2022.
- Output file keys must be under `assets/plugins/<id>/` with hashed filenames
  (`[name]-[hash].[ext]`), e.g.:
  - `assets/plugins/inbox/index-4f2a9c1d.js`
  - `assets/plugins/inbox/index-9c1e2b7a.css`
  - hashed dynamic chunks/assets under the same plugin directory.
- Self-contained ESM:
  - no external/bare imports in emitted JS except:
    - relative imports resolving to emitted files/shared chunks per §9.3.1; or
    - automatic panel-shared Svelte runtime bare specifiers present in
      `panelRuntime.svelte.specifiers` per §9.3.2;
  - framework runtime is otherwise bundled;
  - relative dynamic imports emitted with their chunks under plugin directory;
  - CSS code splitting disabled so at most one CSS file per plugin entry
    (all imported CSS combined); identify it as `client.css` if present;
  - all emitted files become entries in `pluginAssets` with correct
    `contentType` (`text/javascript`, `text/css`, image/font MIME by extension,
    fallback `application/octet-stream`); text assets stored as strings, binary
    as Uint8Array (generated module may encode base64 and decode at module
    load; deterministic).
- `pluginClients[id]` = `{ entry: entryAssetKey, css?: cssAssetKey }`; omit css
  property when none (not null).
- Helper writes `outFile` atomically (temp then rename); creates parent
  directories; does not touch other repo files.
- Validation errors are thrown as plain `Error` with plugin id/file context:
  - missing entry file, Vite build error, missing JS output, multiple CSS files,
    output outside expected prefix, disallowed bare import left in output
    (best-effort static scan; only §9.3 allowed forms), or CSS/JS content
    missing.
- No core Worker/server code changes required to serve assets: all keys are in
  `AssetManifest` and existing asset handler serves them under basePath with
  existing caching rules. Plugin assets are public static assets; do not put
  secrets in them.
- Asset key validation in `createPluginRegistry` (client ref) remains the final
  runtime wiring guard; build helper should fail earlier with clear errors.

### 9.3 Automatic shared runtime chunks and panel Svelte runtime reuse

There is no `shared` or `sharePanelSvelte` configuration. The build helper
auto-detects sharing from the plugin entry dependency graphs and automatically
reuses the panel's Svelte runtime when possible. Supplying either removed option
as an own property (including `undefined`) is rejected with a plain `Error`.

#### 9.3.1 Automatic shared package chunks

- During pass 1, the helper builds each plugin entry and records all bare
  package imports transitively across the entry module graph, including bare
  imports inside package modules and CJS `require("...")` usage. Virtual/internal
  ids, relative/absolute paths, host-project alias targets, node builtins, and
  unresolved/non-package ids are ignored.
- Package identity is `(package name, resolved version, canonical real package
  directory)`. Sharing is grouped by package identity: when an identity is used
  by at least two distinct plugin entries, all used subpath facades of that
  identity are promoted (so `pkg/a` + `pkg/b` share internal modules/state via
  common chunks). Single-entry identities, different versions, and same
  name/version from different resolved directories stay private/not merged.
- Auto-shared chunks are emitted by one multi-entry Vite/Rolldown shared build
  under `assets/shared/auto/` (facades plus Rolldown-generated common chunks,
  all hashed); all referenced shared chunks are included in `pluginAssets`.
  Plugin imports are rewritten to relative URLs to facade chunks; cross-package
  and internal shared modules use relative common chunks from the same build
  (cycles are supported via common chunks). Unreferenced shared assets are
  pruned from the final manifest.
- Facades are narrowed for tree-shaking: the helper collects the union of
  import/export bindings needed from each specifier across all modules in all
  using entries (default, named, re-export, side-effect-only; namespace
  imports, `export *`, dynamic `import()`, ambiguous syntax or CommonJS fallback
  to export-all + captured CJS named/default handling). The shared facade emits
  only the needed bindings/side-effect import, allowing unused package exports
  to be tree-shaken; required bindings are never lost.
- Shared-package CSS: all shared CSS reachable from each facade (including CSS
  attached to common or dynamic/lazy chunks) is associated via chunk metadata
  and loaded through each using plugin's `client.css` wrapper (relative
  `@import` entries followed by the plugin's own CSS); one CSS asset per plugin
  remains; orphan shared CSS is not emitted.
- CJS safety: shared builds include the host `vitePlugins` so custom package
  transforms work; if the shared build fails or required CJS exports cannot be
  represented (e.g. dynamic getter/object-literal exports detected), the
  affected package identity falls back to private per-entry bundling with a
  warning instead of failing the build. If a CJS module outside shared package
  facades `require`s a specifier, that specifier is conservatively excluded from
  auto-sharing (and from panel Svelte externalization for that graph) so no
  runtime `require` shim is emitted; warning includes affected plugins.
- Sharing means one module instance/state per shared identity across plugins
  (the normal single-app bundler semantics). Output is deterministic; shared
  chunks contain only relative imports and relative shared-chunk references,
  except automatic panel-mapped Svelte bare specifiers per §9.3.2, and are
  validated against emitted/shared/allowed keys. Svelte runtime-transitive
  non-Svelte packages that are never bundled (because Svelte is
  panel-externalized) are pruned from the final shared manifest.

#### 9.3.2 Automatic panel Svelte runtime reuse

Panel Svelte runtime reuse is automatic when an entry's dependency graph
imports Svelte runtime specifiers; no configuration is required. It is a
build-time packaging optimization invisible to `definePanelPlugin`, route
views, `PanelHost`, and the framework-agnostic protocol.

Core panel build contract:

- `src/assets.ts` (package `@ikan/cms/assets`) exports, alongside
  `panelAssets`:
  ```ts
  export const panelRuntime: PanelRuntimeMetadata;
  ```
  generated by `scripts/build-panel.ts` into `src/panel/assets.generated.ts`
  (never hand-edited). `panelRuntime.svelte.version` is the exact installed
  `svelte` package version at panel build time; `specifiers` maps every
  supported Svelte runtime bare specifier (e.g. `svelte`,
  `svelte/internal/client`, `svelte/internal/disclose-version`,
  `svelte/internal/init-operations`, `svelte/events`, `svelte/store`,
  `svelte/transition`, `svelte/animate`, `svelte/easing`, `svelte/motion`,
  `svelte/reactivity`) to an AssetManifest key under `assets/shared/svelte/...`.
- Panel build emits Svelte runtime facade chunks exactly once into
  `panelAssets` under `assets/shared/svelte/` with hashed filenames and JS
  content types; facades re-export all runtime exports (including default
  where present) of each supported Svelte package export subpath.
- Panel app build externalizes `svelte`/`svelte/*` runtime specifiers and
  resolves them through the generated import map, so the panel app and
  auto-shared Svelte plugins use the same module instance.
- `index.html` contains a generated `<script type="importmap">` mapping each
  bare specifier in `panelRuntime.svelte.specifiers` to a relative
  `./<assetKey>` URL. Relative URLs resolve under the existing `<base>` for any
  basePath. The base-path bootstrap script must run before the import map, and
  the import map must precede module scripts; `scripts/build-panel.ts` validates
  this order after Vite build and rejects unmapped bare imports.
- Panel app components/stores are not exported; only Svelte runtime package
  exports are shadowed by the facades.

`buildPluginAssets` automatic behavior:

- If no entry imports Svelte runtime specifiers, `panelRuntime` is not loaded.
- When an entry's graph imports `svelte`/`svelte/*`, the helper loads
  `panelRuntime` from `opts.panelRuntime` if provided (test/advanced override)
  or the installed `@ikan/cms/assets` package. Every resolved Svelte package
  identity/version reachable in that entry's graph (including nested
  `node_modules`) must resolve to package `svelte` at exactly
  `panelRuntime.svelte.version`, every used Svelte runtime specifier must be
  mapped in `panelRuntime.svelte.specifiers`, and no module in the graph may
  CJS-`require` a Svelte runtime specifier. When satisfied:
  - Svelte runtime specifiers are externalized and left as bare imports in
    plugin JS (and in eligible shared chunks that import Svelte), resolved by
    the panel's import map;
  - they are excluded from auto-shared plugin package detection and are not
    copied into `pluginAssets`;
  - validation allows exactly the mapped Svelte bare specifiers for eligible
    chunks/entries; all other chunks stay relative/self-contained.
- If `panelRuntime` is unavailable, any reachable Svelte version differs, a
  used specifier is unmapped, or a CJS module requires Svelte: that entry is
  not panel-externalized; emit per-entry warning(s) with plugin/context and fall
  back to normal private or auto-shared bundling of Svelte runtime (build still
  succeeds). Multiple entries with the same mismatched Svelte identity may
  auto-share it under `assets/shared/auto/...`. If a shared package imports
  Svelte but its using entries disagree on panel-share eligibility, that package
  is kept private per entry with a warning instead of bundling a contradicting
  runtime copy into a shared chunk.
- Non-Svelte packages are unaffected and continue auto-sharing; entries without
  Svelte imports never reference the import map. Svelte runtime transitive
  dependencies are not auto-shared/pruned as orphan assets when Svelte itself is
  panel-externalized.

### 9.4 Asset hash detection

- Update `isHashLikeKey` in `src/http/assets.ts` so plugin directory/id segments
  do not accidentally make every file under a long plugin id immutable; detect
  a hash token only in the filename/base segment (preserve existing tests for
  hashed panel/os assets). All build-helper plugin assets are hashed anyway, but
  the core fix removes the long-id cache bug. Add tests in
  `test/assets.test.ts`/new plugin assets test.

---

## 10. Trust, Security, and Failure Invariants

1. All `/api/plugins` and `/api/plugins/<id>/*` routes require an authenticated
   panel session: missing/empty username → 401 `UNAUTHENTICATED`; authenticated
   non-panel caller → 403 `FORBIDDEN`. `system` callers with `username: null`
   get 401 on plugin HTTP routes.
2. Manifest response includes only panel plugins whose `requires` passes for
   the session; never exposes hooks/routes/requires/asset keys; sorted per
   contract; `Cache-Control: no-store` via `json()`.
3. Plugin routes are full compiled patterns mounted under literal
   `/plugins/<id>` prefixes; no wildcard catch-all; no parsing of joined decoded
   path strings; segment boundaries preserved; decode exactly once; encoded
   slash cannot split/join segments.
4. Plugin routes use static-before-param precedence within plugin namespace;
   duplicate same-method same-shape routes fail wiring; wrong method returns
   405 with sorted unique literal methods; no synthetic HEAD.
5. Handler context exposes bound services only (no raw `CallCtx`, no `env`,
   no secrets); every rows/files operation forwards `{ caller, request }` to
   core services; schema reads filtered by `anyTablePermission`; DDL bound to
   existing permission checks; `require()` and route/plugin requires use one
   expression evaluator shared with manifest visibility.
6. Handler results: `Response` passthrough; other values JSON envelope with
   `data` (`undefined`/null → `null`); thrown `HttpError` canonical code/status;
   unknown/serialization errors masked as 500 `INTERNAL` "Internal error"; no
   stack traces/internal details.
7. Plugin config validation fails fast during wiring creation with plain Error:
   id/label/icon/order/requires/client asset keys/content types/methods/paths/
   handlers/duplicates/setup lifecycle. `config.hooks` array is never mutated;
   hooks are validated by existing hook registry; hook order system → config →
   plugins in registration order.
8. Client entries: only manifest-listed plugin entries are imported; entry
   import validated before use; CSS/import/mount/update/unmount/lazy-load
   failures are caught by shell and shown as shell error state with retry; unmount
   errors logged and never block navigation; stale async mounts are cancelled and
   immediately unmounted; update does not remount on query/param changes.
9. Panel host API:
   - stores are read-only snapshots, subscribe future changes, isolate
     subscriber exceptions, and shell disposes all subscriptions;
   - host.signal aborts on disposal and host API calls are tied to host
     lifetime; caller signals supported; abort does not trigger logout;
   - paths are validated (no traversal/query/fragment/control/empty segments);
     `pluginApi` is bound to plugin id; raw responses supported; existing
     cookie/401/error semantics preserved;
   - no panel internals/Svelte stores exposed; no `pluginId`/`basePath` fields.
10. `definePanelPlugin` self-contained modules work without import maps/shared
    panel runtime; the only exception is automatic `panelRuntime` Svelte reuse
    (§9.3.2), which externalizes only exact-version mapped Svelte runtime bare
    specifiers resolved by the panel's import map and never exposes panel
    components/stores; mismatches fall back with a warning. Plugin protocol
    remains framework-agnostic; plugin CSS is shell-loaded/cleaned and
    plugin-scoped; plugin code cannot be treated as a security sandbox (trusted
    same-origin).
11. Existing core behavior (auth, rows, files, RBAC, hooks, assets, panel
    routes, all existing tests) remains unchanged except explicit landing/
    capability-gating changes in §8.3 and routing adapter (existing router
    tests must remain green).
12. No runtime dependencies added to core; `vite` remains a host dev/peer
    dependency for `@ikan/cms/build`; no deployment/runtime plugin installation.

---

## 11. Delivery Plan — Waves, Delegates, Ownership, Review Gates

Rules for every delegate:

- Only touch files listed in your ownership slice; never edit
  `PLUGIN_SYSTEM.md` after freeze.
- Same-wave delegates run in parallel only with disjoint file sets.
- Wave N starts after lead accepts Wave N-1.
- Stop and report ambiguities instead of improvising; do not change existing
  public behavior unless specified.
- Add/update focused tests in owned test file(s), run them, report commands and
  results. No new runtime dependencies.
- Never hand-edit `src/panel/assets.generated.ts`; lead runs
  `npm run panel:build` at review gates and commits regenerated output.

### Wave 1 — Shared routing + plugin core foundation (single delegate)

Owns:
- `src/routing.ts` (new)
- `src/http/router.ts`
- `test/routing.test.ts` (new)
- `test/router.test.ts` (verify existing; modify only if adapter requires,
  preserving existing assertions)
- `src/types.ts`
- `src/plugin-client.ts` (new)
- `src/plugins/define.ts` (new)
- `src/plugins/permissions.ts` (new)
- `src/plugins/registry.ts` (new)
- `src/plugins/request-scope.ts` (new)
- `test/plugins-registry.test.ts` (new)
- `test/plugins-permissions.test.ts` (new; may combine in registry test)
- `test/panel-client-protocol.test.ts` (new for `definePanelPlugin`/type
  runtime helper behavior; pure node)
- `src/index.ts` (exports for `definePlugin`, `definePanelPlugin`, types; no
  create.ts logic)

Implementation:
- §3 shared routing with exact raw-path/decode/precedence/wildcard core adapter
  behavior and tests.
- §4 server types (including `PanelRuntimeMetadata` and build/asset metadata types used by §9.1), permission expr, define/registry validation, manifests,
  URLs, hooks, request scope/bound services.
- §7.1/§7.3 client types and `definePanelPlugin` trivial helper (no panel/DOM
  imports).
- All pure/node testable; no `create.ts`, HTTP routes, panel Svelte files, or
  package.json/build helper.

Tests:
- routing: raw segment decode once, `%2F` param preservation, invalid encoding
  anywhere no_match, dot rejection, static-first vs declaration precedence,
  method/405 allowed, wildcard core behavior, trailing/empty segments, root.
- registry: valid/invalid plugin ids, labels/trim/length, icons, order,
  requires expressions, duplicate ids, panel/client pair, asset key grammar/
  own-property/content types, route path validation/duplicates/full path
  prefix, setup lifecycle/error wrapping, hook order (not panel order), manifest
  filtering/sorting/URLs for basePath `/`, `/admin`, `/foo/bar`, no leak fields.
- permissions: requirement/expression validation and evaluation using real
  `canTable`/`canFolder` wildcard/case/prefix semantics.
- bound services/request scope: rows/files args forwarded with bound CallCtx;
  schema `getTable` 403/filtering; `require` success/403.

### Lead Review Gate 1

- Review against §3, §4, §7.1/§7.3.
- Run `npm test`, `npm run typecheck`.
- Only then start Wave 2.

### Wave 2 — Integration, panel shell, build helper (parallel delegates)

**Delegate 2A — Server HTTP + wiring integration**

Owns:
- `src/http/routes/plugins.ts` (new)
- `src/create.ts`
- `test/plugins-routes.test.ts` (new)
- `test/plugins-integration.test.ts` (new)

Implement §5.1/§5.2:
- manifest route + wrapped full plugin routes with auth/panel/requires guards,
  request scope, result normalization/error mapping, static-first route order.
- wiring registry creation, hook array concat without mutation, hook registry
  validation, plugin routes appended after core routes.
- Integration tests through `createCms` fetch/in-memory SQLite: login/session,
  manifest access/admin/panel/non-panel/anon, requires true/false visibility +
  403/404 unknown, plugin API envelope/Response/HttpError/unknown error/JSON
  serialization error, wrong method 405 Allow, unknown path 404, HEAD behavior,
  hook order and startup hook execution from plugins, invalid plugin config
  fails wiring, no-plugin regression.
- Must not touch routing/registry/types/panel/build files or package.json.

**Delegate 2B — Panel shell, router, host/runtime, screen, theme/CSS**

Owns:
- `src/panel/lib/router.ts`
- `src/panel/lib/api.ts`
- `src/panel/lib/plugins.svelte.ts` (new)
- `src/panel/lib/plugin-runtime.ts` (new)
- `src/panel/lib/plugin-host.ts` (new)
- `src/panel/lib/landing.ts` (new; landing resolver and pure route/gating helpers)
- `src/panel/lib/theme.svelte.ts`
- `src/panel/lib/session.svelte.ts` (only if needed for landing/login sync)
- `src/panel/screens/PluginScreen.svelte` (new)
- `src/panel/screens/Login.svelte` (landing integration only)
- `src/panel/App.svelte`
- `src/panel/components/Icon.svelte` (add `plugin`, `mail`)
- `src/panel/app.css`
- `test/panel-router.test.ts`
- `test/panel-api.test.ts`
- `test/panel-plugins.test.ts` (new; pure helpers/protocol/lifecycle state
  machine with fakes; no runes/DOM dependency)

Implement §7, §8:
- panel router plugin route with raw rest validation/decoding rules.
- manifest store races/generation/reset/session sync; `api.plugins()`, request
  `signal`, abort handling.
- landing resolver + nav Plugins group + empty/loading/not-found/capability
  gates; login/root plugin-only user behavior.
- plugin host factory with refined `PanelHost` (no pluginId/basePath, stores,
  raw overloads, routes targets, toast, signal/lifecycle, subscription
  disposal, path validation); pure helper tests.
- PluginScreen orchestration: manifest states, CSS refcount manager, entry
  import/cache/retry, module/route validation, shared matcher, view
  mount/update/unmount lifecycle/cancellation/queue, error + retry states,
  CSS wrapper, styles/tokens additions, Icon names, theme subscription.
- Update existing tests for intended behavior changes only; keep all other
  existing tests green.
- Must not touch `src/routing.ts`, `src/types.ts`, server files, build helper,
  package.json, or `assets.generated.ts`.
- Run `npm test`, `npm run typecheck`, `npm run panel:check` as verification.

**Delegate 2C — Build helper + asset caching fix**

Owns:
- `src/build/plugin-assets.ts` (new)
- `test/plugin-build.test.ts` (new)
- `src/http/assets.ts` (hash key detection fix only)
- `test/assets.test.ts` (add hash detection regression cases)
- `package.json` (add `./build`/`./panel-client` exports if not owned by lead;
  coordinate with Wave1 who edits `src/index.ts` only; no conflict)
- Docs snippets for build helper may be handed to 3A; do not edit README/PANEL.

Implement §9:
- `buildPluginAssets` with Vite programmatic build, per-entry standalone ESM,
  hashed plugin output under `assets/plugins/<id>/`, single CSS extraction,
  all emitted assets collected with content types/text/binary encoding,
  generated TS `pluginAssets`/`pluginClients`, automatic shared package
  detection (transitive bare package graph analysis, identity name/version/real
  dir, >=2 entries, narrow tree-shaken facades, relative shared chunk rewrite),
  automatic panel Svelte runtime reuse/fallback per §9.3.2, rejection of
  removed `shared`/`sharePanelSvelte` options, validation errors.
- Asset hash detection fix in `src/http/assets.ts`.
- Tests: use small fixture entries (plain TS/JS/Svelte fixtures) in temp/test
  fixtures; validate generated module keys/content types/self-contained
  imports/single CSS; automatic shared chunks/narrow tree-shaking/single-entry
  private/different versions+dirs not merged/sibling relative imports; Svelte
  auto panel reuse + version/unmapped/unavailable fallback + warning/non-Svelte
  unchanged; removed option rejection; failure cases. Keep tests deterministic/
  fast; clean temp files.
- Must not touch registry/create/panel Svelte files or `scripts/build-panel.ts`
  / `src/panel/vite.config.ts` / `src/panel/index.html` / `src/assets.ts`
  (owned by 2D); generated test fixtures under test/helpers or temp dirs only.

**Delegate 2D — Panel build Svelte runtime sharing (optional mode)**

Owns:
- `scripts/build-panel.ts`
- `scripts/build-panel-runtime.ts` (new; facade entry generation/build if split
  out)
- `src/panel/vite.config.ts`
- `src/panel/index.html`
- `src/assets.ts`
- `test/panel-build.test.ts`
- `test/panel-runtime.test.ts` (new)

Implement §9.3.2 core-panel side:
- Build Svelte runtime facade chunks once into `panelAssets` under
  `assets/shared/svelte/` with hashed names; re-export all supported Svelte
  runtime subpath exports (including default where present); emit
  `panelRuntime` metadata (`{ svelte: { version, specifiers } }`) into the
  generated assets module; `src/assets.ts` re-exports `panelAssets` and
  `panelRuntime`. Do not hand-edit `src/panel/assets.generated.ts`.
- Externalize Svelte runtime imports from the panel app build and resolve them
  through the generated import map so panel + opted-in Svelte plugin chunks share
  one runtime module instance.
- Generate `<script type="importmap">` in built `index.html` with relative
  `./<assetKey>` URLs; ensure base bootstrap script runs first and import map
  precedes module scripts; validate ordering and no unmapped bare imports in
  panel build output; throw plain Error on violations.
- Update `test/panel-build.test.ts` for generated metadata/import map/runtime
  chunks; add tests for ordering/version/specifier coverage/basePath relative
  URLs where practical.
- Must not edit `src/build/plugin-assets.ts` (2C) or `src/types.ts` (Wave 1),
  or hand-edit `src/panel/assets.generated.ts` (lead regenerates at Gate 2).

### Lead Review Gate 2

- Review diffs against §5, §7, §8, §9 (including §9.3.2).
- Run `npm test`, `npm run typecheck`, `npm run panel:check`, `npm run panel:build`
  (lead owns regenerated `src/panel/assets.generated.ts`; verify panel build and
  import map/runtime metadata; commit output).
- Spot-check build helper generated output and panel shell manually if
  practical; only then Wave 3.

### Wave 3 — Docs, example, independent contract tests (parallel delegates)

**Delegate 3A — Docs + framework-agnostic example plugin**

Owns:
- `README.md`
- `PANEL.md`
- `examples/plugins/inbox/server.ts` (new)
- `examples/plugins/inbox/client/index.ts` + view files (new, vanilla TS
  demonstrating framework-agnostic view contract and `PanelHost`)
- `examples/plugins/inbox/README.md` or `examples/plugins/README.md` (build
  script instruction using `buildPluginAssets`; no runtime deps)
- `test/plugin-example.test.ts` (new)
- `package.json` (`files` addition for published examples only; do not
  modify `exports` owned by 2C)

Document:
- server plugin definition/routes/hooks/startup/requirements/bound services;
- manifest + framework-agnostic client module contract, `PanelHost`, route views,
  mount/update/unmount, CSS/tokens/theme, trust/security model/limitations;
- build helper usage and generated asset module/asset merging; automatic shared
  package detection and tree-shaken facades; automatic panel Svelte runtime
  reuse (version-match/fallback/warning, import map behavior) and removal of
  `shared`/`sharePanelSvelte` config; basePath examples;
- migration from old plan notes/limitations; clarify no runtime server load/no
  third-party sandbox/no panel Svelte component/state reuse.
- Example server plugin typechecks/imports without extra runtime deps; client
  entry uses `definePanelPlugin` with a vanilla DOM view and demonstrates
  `host.pluginApi`, `host.routes.plugin`, `host.canTable`, theme/session store
  usage, update without remount; test exercises example definition through
  registry/permissions/route matching + client definition validity (no DOM
  needed for view factory test with fake target or static shape).
- Must not modify implementation source files or other tests.

**Delegate 3B — Independent contract-compliance test pass**

Owns:
- `test/plugins-contract.test.ts` (new only; no implementation file edits)

Write adversarial compliance tests against frozen contract, not duplicating
existing tests: routing raw/decode/precedence/encoded slash; config validation
edge cases/prototype-ish keys; permission expressions/fail cases; manifest
sort/filter/URL/leak fields; HTTP auth/401/403/404/405/allow/header/error
masking/Response; bound services RBAC; host path validation/raw/signal/store
disposal; client module validation/route matching; build manifest key/allowed
chars/self-contained assumptions if practical. Run and report failures with
evidence; do not patch implementation.

### Lead Review Gate 3

- Review docs/example; run full suite, `npm run typecheck`,
  `npm run panel:check`, `npm run panel:build`.
- Triage 3B findings; assign fixes to owning wave/delegate or fix as lead;
  re-run gates. Only then Wave 4.

### Wave 4 — Red team / security & bug hunt (single independent delegate)

Work on isolated `/tmp` copy (copy repo including tests/node_modules or
symlink node_modules; suffix), never modify `~/Dev/ikan-cms` or
`~/Dev/teman-kwir`, never deploy/production/external network targets. Clean up
temp copies as desired.

Objective: find bugs/security flaws against frozen contract in code/tests/
harnesses. Required areas:

- route matching/decoding: `%2F` boundaries server/panel, invalid percent,
  double-encoding/double-decode, dot segments, empty/trailing segments, static
  vs param precedence, method/405/allow lists, HEAD, duplicate route shapes,
  full-path prefix collisions;
- authz/RBAC: anon/non-panel/system/empty-username callers, manifest visibility
  vs API requirement divergence, `requires`/`require` expression validation and
  evaluation, bound rows/files/schema RBAC/filtering, DDL, skipped CallCtx
  impossible, no env/secret leak, error/Response handling/JSON serialization
  failures, header/cache behavior;
- config/asset validation: malformed plugin objects/setup lifecycle, ids/labels/
  icons/orders, asset key grammar (`..`, `%`, leading slash, backslash, control),
  missing/mistyped assets/content types, prototype pollution keys (`__proto__`,
  `constructor`, map/object lookups, params/query), basePath `/`, `/foo/bar`,
  double-slash URL building;
- build helper: emitted self-contained/relative imports, output paths,
  duplicate/hash/cache detection, command/path traversal in entry/outFile,
  shared chunk version/rewrite safety, generated module validity;
- panel: manifest load/reset races (logout/login/session swap/401/403),
  plugin-only landing/redirect/deep links, route rest raw preservation, view
  lifecycle races (unmount during pending CSS/import/mount/load, update queued
  during mount, stale mount cleanup), error/retry states, CSS link refcount/
  removal/dedupe/error, host store subscription leaks/disposal/signal abort,
  API path validation/raw/abort/401, link click/navigate/base path, XSS via
  labels/icons/error messages, prototype keys in query/filters;
- regressions: existing CMS features/tests (auth, rows, files, RBAC, hooks,
  assets, panel routing, theme) remain green; no new runtime deps; no
  `teman-kwir` changes.

Deliverable: concise report with severity (critical/high/medium/low/nit),
reproduction, observed vs expected, evidence, suggested fix; state areas
checked with no issues. Do not modify implementation; lead decides fixes.

### Lead Review Gate 4 / Final Acceptance

- Triage findings; fix confirmed bugs in correct ownership (or lead); re-run
  `npm test`, `npm run typecheck`, `npm run panel:check`, `npm run panel:build`
  and relevant repros; optionally re-run red team for verification.
- Update docs/tests; ensure generated panel assets committed if changed.
- Summarize contract results; `teman-kwir` migration is discussed only after
  final acceptance.

---

## 12. Definition of Done (v2)

- [ ] `src/routing.ts` single compiler/matcher used by core router, plugin API
      routes, and panel client route matching; raw segments decoded once;
      core existing router tests unchanged and green.
- [ ] `definePlugin` + registry validate definitions/routes/hooks/requirements/
      client assets fail-fast; manifests sorted/filtered/URL-safe/leak-free.
- [ ] Server plugin HTTP routes are ordinary full-path core routes with panel
      auth, requires guard, bound services, canonical result/error behavior,
      no wildcard dispatch, and static-first precedence.
- [ ] Plugin hooks appended after system/host hooks in registration order;
      existing hook semantics/tests preserved; config hooks not mutated.
- [ ] Framework-agnostic client protocol (`definePanelPlugin`, route views,
      refined `PanelHost` with stores, permissions, API/raw, route targets,
      toast, signal) implemented and node-testable pure helpers covered.
- [ ] Panel shell handles plugin route raw rest, manifest loading/reset races,
      nav Plugins group, plugin-only landing, gating/empty/loading/error states,
      CSS loading/cleanup, module import/validation/cache-bust retry, view
      mount/update/unmount lifecycle/cancellation, and theme subscriptions.
- [ ] `buildPluginAssets` emits self-contained hashed ESM/CSS/all assets,
      auto-detects duplicate package chunks (name+version+real dir, >=2
      entries) with narrow tree-shaken facades and rejected removed options,
      generated module valid, asset hash cache detection fixed.
- [ ] Automatic panel Svelte runtime reuse: panel build emits shared Svelte
      runtime chunks + `panelRuntime` metadata + correctly ordered import map;
      plugin builds auto-externalize exact-version mapped Svelte specifiers or
      warn/fallback safely; non-Svelte plugins and plugin protocol remain
      unaffected.
- [ ] Docs + vanilla example plugin landed; README/PANEL accurately describe
      v2 contract, trust model, tokens, build helper, and limitations.
- [ ] All existing tests pass; new unit/integration/contract tests cover every
      contract area; `npm run typecheck`, `npm run panel:check`,
      `npm run panel:build` pass.
- [ ] Independent red-team report completed in `/tmp`; findings triaged/fixed/
      accepted by lead.
- [ ] No changes to `teman-kwir` as part of this delivery.
