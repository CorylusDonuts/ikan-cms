# Generalized Hooks - Design & Implementation Plan

Status: draft for review (breaking change; no backward compatibility).

## 1. Summary

Replace the arbitrary `Hooks` bag (`authenticate`, `onLogin`, `onCreateUser`,
`beforeQuery`, `afterRead`, `afterWrite`, `onFileAccess`, config `onStartup`) with one
event-based hook model:

- One hook type with `event`, optional `match`, and fixed `before` / `after` / `error` phases.
- Event patterns: exact event, `<domain>.*`, or `*`.
- Hooks are trusted worker code. The framework does not freeze or re-authorize input
  fields after `before` mutations.
- Hook contexts carry the authenticated `Caller` (username, role, system, panel,
  permissions) where one exists.
- Hooks call existing CMS services directly with an explicit `CallCtx`
  (`{ caller, request?, skipHooks? }`). No `HookCms` wrapper and no `CallOptions` type.
- `CallCtx.skipHooks: true` disables all hook dispatch for a nested service call while
  still running RBAC, validation, cache, and version updates.
- Rename `Executor` / `createExecutor` to `RowsService` / `createRowsService`
  (`src/core/execute.ts` → `src/core/rows-service.ts`) to match `FileService` and
  `SchemaService`.
- Remove legacy hook APIs and `onStartup` from config. No compatibility adapters.
- Keep the implementation small: one registry/dispatcher module, reuse existing service
  types, delete old composition helpers instead of layering on top.

## 2. Breaking decisions

1. `CmsConfig.hooks?: Hook[]` only. Old `Hooks` object and all old hook context/helper types
   are removed (`Hooks`, `BeforeQueryCtx`, `AfterReadCtx`, `AfterWriteCtx`, `FileAccessCtx`,
   `LoginHookCtx`, `CreateUserHookCtx`, `StartupHook`, `composeHooks`, `defaultHooks`,
   `runBeforeQuery`, `runAfterRead`, `runAfterWrite`, `runFileAccess`).
2. `CmsConfig.onStartup` is removed. Startup hooks are
   `{ event: 'lifecycle.startup', before(ctx) { ... } }`.
3. `Executor` is renamed to `RowsService`; `createExecutor` to `createRowsService`;
   `src/core/execute.ts` is renamed to `src/core/rows-service.ts`.
4. No `HookCms`, no `CallOptions`, no `Partial<CallCtx>` override bag. All service calls
   take the existing `CallCtx` explicitly.
5. `after` hooks return `void`; they mutate `ctx.result`. No return-value threading.
6. `auth.login` throws `HttpError(401, 'UNAUTHENTICATED', 'Invalid credentials')` for bad
   credentials instead of returning `null`, so `error` hooks observe failed logins.
7. `SchemaService` mutation methods take a required `CallCtx`; DDL RBAC moves into
   `SchemaService` so hooks and HTTP routes share one pipeline.
8. Legacy built-in coupling for `onCreateUser` is removed; user-creation behavior is just
   a `rows.insert` before hook matched on `_cms_users`.

## 3. Frozen public contracts

This section is frozen at the start of Wave 1 by the Wave 1 lead. Later waves may fix
implementation bugs but must not change these shapes without lead approval and plan update.

### 3.1 `Caller` and `CallCtx`

`Caller` is unchanged:

```ts
type Caller = {
  username: string | null;
  role: string;
  system: boolean;
  panel?: boolean;
  permissions: RolePermissions;
};
```

`CallCtx` is extended with one flag:

```ts
export type CallCtx = {
  caller: Caller;        // required; services/RBAC always need an explicit actor
  request?: Request;
  skipHooks?: boolean;   // default false; skips all hook dispatch for this call
};
```

Rules:

- Every internal service operation takes `CallCtx` explicitly.
- Hook contexts expose `ctx.caller` / `ctx.request` and hooks build the `CallCtx` they
  pass to nested service calls explicitly.
- `skipHooks: true` skips both built-in system hooks and user hooks for that nested call.
  RBAC, structural validation, schema lookup, cache updates, and version bumps still run.
- No implicit default caller or per-client merge. If a hook wants another actor, it passes
  that `Caller` explicitly.
- No `CallOptions` and no `Partial<CallCtx>` types anywhere.

### 3.2 Events and patterns

```ts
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
```

- Only exact events, known-domain wildcards, and `*` are valid.
- Invalid patterns fail fast during wiring/config validation.
- No suffix or arbitrary glob matching.
- Patterns do not assign priority; all matching hooks run in registration order.

### 3.3 Hook and context types

Hook handlers are correlated with event literals via a discriminated union. Domain
wildcards produce a union context discriminated by `ctx.event`; fields common to all
events in that domain (for example `ctx.input.table` for `rows.*`) are directly usable.

```ts
type EventsOf<P extends HookEventPattern> =
  P extends '*' ? HookEvent :
  P extends `${infer D}.*` ? Extract<HookEvent, `${D}.*`> :
  P;

type HookFor<P extends HookEventPattern> = {
  event: P;
  match?: (ctx: MatchCtx<EventsOf<P>>) => boolean;
  before?: (ctx: BeforeCtx<EventsOf<P>>) => Promise<void> | void;
  after?: (ctx: AfterCtx<EventsOf<P>>) => Promise<void> | void;
  error?: (ctx: ErrorCtx<EventsOf<P>>) => Promise<void> | void;
};

export type Hook =
  | { [E in HookEvent]: HookFor<E> }[HookEvent]
  | { [D in HookDomain]: HookFor<`${D}.*`> }[HookDomain]
  | HookFor<'*'>;
```

> **Contract clarification (type-level):** the wildcard branch must expand the domain to
> its events, e.g. `Extract<HookEvent, `${D}.${string}`>` (not `Extract<HookEvent,
> `${D}.*`>`, which compares against the literal string `"rows.*"` and yields `never`). The
> intended shape is the union described above: domain wildcards produce a discriminated union
> context narrowable via `ctx.event`. See the source/type mismatch reported during docs update.

Context shapes (conceptually; generated by mapped event meta/input/result maps):

```ts
type MatchCtx<E extends HookEvent> =
  Readonly<EventMeta<E> & { input: Readonly<EventInput<E>> }>;

type BeforeCtx<E extends HookEvent> =
  EventMeta<E> & {
    input: EventInput<E>;          // fully mutable, including identity fields
    rows: RowsService;             // existing service handles; no wrapper type/API
    files: FileService;
    schema: SchemaService;
  };

type AfterCtx<E extends HookEvent> =
  BeforeCtx<E> & { result: EventResult<E> };

type ErrorCtx<E extends HookEvent> =
  BeforeCtx<E> & {
    error: unknown;
    phase: 'before' | 'operation' | 'after';
    result?: EventResult<E>;       // present when phase === 'after'
  };
```

`EventMeta<E>` contains `{ event: E }` plus caller/request availability per event.
`MatchCtx` has no service handles and is read-only. `BeforeCtx`/`AfterCtx`/`ErrorCtx`
have service handles (`rows`, `files`, `schema`) which are the existing service instances
from the wiring. No `HookCms` type exists.

### 3.4 Event catalog

#### Auth events

Meta availability:

| Event | Base meta | Input | Result |
|---|---|---|---|
| `auth.authenticate` | `{ request: Request }` (no caller yet) | `{ caller?: Caller \| null }` short-circuit field | `Caller \| null` |
| `auth.login` | `{ request?: Request; caller?: Caller }` (pre-login requester) | `{ identifier: string }` | `{ user: UserRow; role: string }` |
| `auth.logout` | `{ caller: Caller; request?: Request }` | `{}` | `void` |
| `auth.password` | `{ caller?: Caller; request?: Request }` | `{ username: string; newPassword: string }` | `void` |

Semantics:

- `auth.authenticate`:
  - `resolveCaller` dispatches before cookie/anonymous resolution.
  - A `before` hook can set `ctx.input.caller` to a `Caller` (short-circuit success) or
    `null` (short-circuit anonymous). Left `undefined`, the runtime resolves the cookie
    or returns no caller.
  - `after` hooks may replace `ctx.result` (`Caller` or `null`). Final `null` is finalized
    to anonymous access (public role permissions).
  - `match` sees `request` only; no caller.
  - Explicit `opts.caller` / programmatic clients bypass `auth.authenticate`.
- `auth.login`:
  - Password is deliberately not exposed in ctx. `input.identifier` is mutable; the
    operation uses the final identifier.
  - `before` runs before credential verification and can deny.
  - Bad credentials throw `HttpError(401, 'UNAUTHENTICATED', 'Invalid credentials')`.
  - Success result is mutable; `after` can adjust `result.role` / `result.user`.
  - A built-in system `after` hook validates that final `result.role` is a string and
    exists in `_cms_roles` (`400 VALIDATION`).
- `auth.logout`:
  - Dispatched around cookie clearing in the logout route.
  - `before` may deny; `after` cannot alter response headers via result.
- `auth.password`:
  - `AuthSystem.changePassword(username, currentPassword, newPassword, ctx)` takes
    `CallCtx` explicitly (route passes caller/request).
  - Current password is never exposed. `input.username` and `input.newPassword` are
    mutable; operation uses final values. Current-password verification uses the
    supplied `currentPassword` closure.
  - `after` throwing fails response but cannot undo the already-updated password.

#### Row events

Meta: `{ caller: Caller; request?: Request }`.

| Event | Input | Result |
|---|---|---|
| `rows.select` | `{ table: string; query: SelectQuery }` | `Row[]` |
| `rows.insert` | `{ table: string; values: Row }` | `Row` |
| `rows.update` | `{ table: string; pk: unknown; values: Row }` | `Row \| null` |
| `rows.delete` | `{ table: string; pk: unknown }` | `boolean` |

Semantics:

- Dispatch inside `RowsService` after initial schema lookup and table RBAC check on the
  requested table.
- All input is mutable, including `table`, `pk`, `values`, `query`. `before` mutations
  are honored: the operation re-resolves schema for the final table when it differs,
  validates/compiles using final input, and uses the final canonical table for cache keys
  and version bumps. Retargeting is trusted and not re-authorized.
- `rows.select` covers `query`, `list`, `get`, item GET, and aggregate selects.
  - `selectWithAggregates` emits one `rows.select`; before changes affect both rows and
    aggregates; after changes affect rows only, not `meta.aggregates.count`.
  - Cache stores pre-hook rows. If any matched hook has `after`, deep-clone rows before
    the after phase; otherwise do not clone.
- Driver constraint errors are mapped inside the operation (`UNIQUE` → 409,
  `NOT NULL` → 400) before error hooks run.
- Writes bump versions before `after` hooks. An `after` throw fails the response but
  cannot undo committed work.
- Resolved `rows.update => null` and `rows.delete => false` are not errors: `after` runs
  with that result; `error` does not run. Route-level 404 after that is outside hooks.
- `rows.delete` result is `boolean` (breaking from legacy `afterWrite` result `null`).

#### File events

Meta: `{ caller: Caller; request?: Request }`. Input fields are mutable; final values are
re-normalized/validated before blob operations.

| Event | Input | Result |
|---|---|---|
| `files.read` | `{ key: string; kind: 'head' \| 'get'; range?: { offset: number; length: number } }` | `BlobMeta \| BlobObject \| null` |
| `files.list` | `{ prefix: string; cursor?: string; limit?: number; includeHidden?: boolean }` | `{ entries: FileEntry[]; cursor: string \| null }` |
| `files.write` | `{ key: string; meta: { contentType?: string; custom?: Record<string, string> } }` | `BlobMeta` |
| `files.delete` | `{ key: string }` | `boolean` |
| `files.move` | `{ from: string; to: string; overwrite?: boolean }` | `BlobMeta` |

Semantics:

- Dispatch happens after initial path normalization/validation and folder RBAC on the
  requested path, before blob operations. If `before` mutates `key`/`from`/`to`/`prefix`,
  final paths are structurally validated/normalized; folder RBAC is not re-run
  (trusted hook retargeting).
- Request body stream is not exposed to `files.write` hooks.
- Conditional PUT precondition checks run inside the operation after `before` hooks, so
  412 failures are visible to `error` hooks.
- Batch operations (`deleteKeys`, `deletePrefix`, `movePrefix`) emit one event occurrence
  per key/plan:
  1. Normalize/validate direct method inputs (`deleteKeys` keys, prefixes) and run initial
     per-key RBAC preflight on listed/planned keys.
  2. Prepare every event occurrence and run **all** `before` phases before any mutation.
  3. Normalize/validate final mutated paths and perform conflict preflight on final
     destinations (including duplicate destinations and hook-mutated `overwrite`).
  4. Execute sequentially using the captured normalized paths; per item run operation +
     `after` / `error`.
  - A preflight `before` throw aborts the whole batch with no writes; failing item's
    `error` hooks run.
  - A per-item `after` throw is recorded as that item's failed entry (committed work
    cannot be undone).
  - `files.delete => false` and `files.read => null` are resolved results: `after` runs
    with that value, `error` does not.
- Route-level 404/416 responses after the service resolves are outside hook error phases.

#### Schema events

Meta: `{ caller: Caller; request?: Request }`.

| Event | Input | Result | RBAC before hooks |
|---|---|---|---|
| `schema.createTable` | `{ spec: TableSpec }` | `TableSchema` | `write` on requested `spec.name` |
| `schema.dropTable` | `{ table: string }` | `void` | `delete` on requested table |
| `schema.addColumn` | `{ table: string; column: ColumnSpec }` | `TableSchema` | `write` on requested table |
| `schema.dropColumn` | `{ table: string; column: string }` | `TableSchema` | `delete` on requested table |
| `schema.createIndex` | `{ table: string; index: IndexSpec }` | `TableSchema` | `write` on requested table |
| `schema.dropIndex` | `{ table: string; index: string }` | `TableSchema` | `delete` on requested table |

Semantics:

- DDL mutation methods move to explicit `CallCtx` and own both RBAC and hook dispatch:

```ts
createTable(spec: TableSpec, ctx: CallCtx): Promise<TableSchema>;
dropTable(name: string, ctx: CallCtx): Promise<void>;
addColumn(table: string, column: ColumnSpec, ctx: CallCtx): Promise<TableSchema>;
dropColumn(table: string, column: string, ctx: CallCtx): Promise<TableSchema>;
createIndex(table: string, index: IndexSpec, ctx: CallCtx): Promise<TableSchema>;
dropIndex(table: string, index: string, ctx: CallCtx): Promise<TableSchema>;
```

- Initial identifier/system-table validation and RBAC run before hook dispatch.
- All input is mutable; `before` can retarget table/spec/column/index. Final structural
  validation (identifier syntax, system-table restrictions, spec normalization) runs on
  the final input; RBAC is not re-run for hook retargeting.
- `createTable` best-effort rollback completes before throwing, so `error` hooks observe
  failure after rollback.
- `ensureSchema(specs)` is system-level startup/auto-migration: no `CallCtx`, no RBAC,
  no `schema.*` events.
- HTTP `/tables` routes parse bodies and call `SchemaService` with `CallCtx`; DDL RBAC
  logic moves out of `routes/tables.ts` into the service.

#### Lifecycle event

| Event | Base meta | Input | Result |
|---|---|---|---|
| `lifecycle.startup` | none | `StartupCtx` (`{ sql, blob, config, ensureSchema }`) | `void` |

Semantics:

- Startup gate runs `systemMigrate(config)` first, then dispatches `lifecycle.startup`.
- `before` hooks are the startup work (replacement for old `onStartup`), sequential in
  declaration order with one shared input object.
- `after` hooks run reverse after all `before` hooks complete.
- Any `before`/`after` throw triggers `error` hooks and rejects/resets the startup gate
  for retry, preserving memoization/retry semantics.
- `migrate()` runs system migration only and never dispatches `lifecycle.startup`.
- `ensureSchema` during startup does not emit `schema.*` events.

### 3.5 Dispatch semantics

1. Pattern-match hooks in registration order: system hooks first, then user hooks.
2. Evaluate `match` once per hook against a read-only pre-operation snapshot. `match` is
   synchronous and pure. A thrown `match` propagates before any hook phase runs; matched
   set is not re-evaluated after `before` mutations.
3. `before`: forward order. Mutate input; throw to deny (no operation, no after, error
   hooks run). Later `before` hooks see earlier mutations.
4. Operation: runs with final mutated input. Structural validation/schema resolution uses
   final input. Does not re-check authorization after hook retargeting.
5. `after`: reverse order. Runs on resolved operation (including `null`/`false` results).
   All hooks share mutable `ctx.result`; later (earlier-registered) hooks see changes.
   Throws skip remaining `after`, trigger error hooks, fail response, do not undo committed
   work.
6. `error`: reverse order when `before`, operation, or `after` throws. Observer only.
   Each error handler is awaited in a try/catch; its errors/rejections are swallowed.
   Original error always propagates unchanged. `ctx.phase` and `ctx.error` describe failure;
   `ctx.result` present for after-phase failures. Mutating `ctx.error`/`ctx.result` in an
   error hook cannot alter the propagated failure.
7. All phases are sequential/awaited; no parallel hook execution.
8. Ordering: `before` = system forward then user forward; `after`/`error` = user reverse
   then system reverse. Exact vs wildcard patterns have no special ordering.

### 3.6 Hook access to services

Hook contexts provide the existing service instances directly:

- `ctx.rows: RowsService`
- `ctx.files: FileService`
- `ctx.schema: SchemaService`

Hooks call them with an explicit `CallCtx`; no wrapper/facade type:

```ts
await ctx.rows.insert(
  'audit_log',
  { actor: ctx.caller.username ?? 'anonymous', role: ctx.caller.role },
  { caller: ctx.caller, request: ctx.request, skipHooks: true },
);
```

- `skipHooks: true` suppresses all hook dispatch for that nested call (system and user).
- Nested operations with `skipHooks` omitted default to normal hook dispatch; recursion
  is the hook author's responsibility (use `skipHooks` or a `match` guard).
- To act as another caller, build the `CallCtx` with that `Caller` explicitly.
- Existing `CmsClient` remains the caller-bound convenience API for worker code
  (`cms.connect(env, caller)`, `cms.admin(env)`, etc.); hooks use service handles with
  explicit `CallCtx`, so `CmsClient` does not gain hook-specific methods/options.

### 3.7 Built-in system hooks mapping

`createSystemHooks({ sql, adminRole })` returns an internal `Hook[]`, registered before
user hooks:

- `_cms_users`:
  - `rows.select` before (case-insensitive table match): reject `password_hash` in
    select/sort/filter; rewrite `select: null` to public columns.
  - `rows.insert` before: username/email/role/password validation + virtual-password
    hashing + default public role behavior.
  - `rows.update` before: same validation/hashing rules as today.
  - `rows.select` after: strip `password_hash` from result rows.
  - `rows.insert` / `rows.update` after: strip `password_hash` from result row(s).
- `_cms_roles`:
  - `rows.insert` before: role name validation, permission canonicalization, panel access
    validation, public-role panel restriction.
  - `rows.update` before: same validation/canonicalization; public-role panel restriction.
  - `rows.delete` before: block deleting public/admin roles or roles in use.
- `auth.login` after: validate final `result.role` is a string and an existing role
  (`400 VALIDATION`).
- `onCreateUser` is removed. Hooks that need user-creation policy use
  `rows.insert` + `match: ctx => ctx.input.table.toLowerCase() === '_cms_users'` + `before`.
  Because system before hooks run first, such a hook mutates values after built-in
  validation; trusted hook behavior, matching worker-authority model.

### 3.8 Configuration and removal of legacy surfaces

- `CmsConfig.hooks?: Hook[]`; remove `CmsConfig.onStartup`.
- Registry creation validates each hook (event string valid pattern, `match`/phase fields
  are functions when present; at least one phase optional allowed but object must be
  valid) and throws plain `Error` on invalid wiring config.
- Remove old types/functions listed in §2 and any imports/exports/examples/tests/docs that
  reference them.
- `README.md`, `PLAN.md`, `examples/cloudflare-worker.ts` updated to new API; startup
  examples use `hooks: [{ event: 'lifecycle.startup', before: (...) => ... }]`.

## 4. Module contracts

### 4.1 `src/core/hooks.ts`

Frozen registry surface:

```ts
export type PreparedHookEvent<E extends HookEvent> = {
  hasAfter: boolean;
  runBefore(input: EventInput<E>): Promise<void>;
  runAfter(input: EventInput<E>, result: EventResult<E>): Promise<EventResult<E>>;
  runError(
    input: EventInput<E>,
    error: unknown,
    phase: 'before' | 'operation' | 'after',
    result?: EventResult<E>,
  ): Promise<void>;
};

export type HookRegistry = {
  dispatch<E extends HookEvent>(
    event: E,
    base: HookEventBase<E>,
    input: EventInput<E>,
    operation: (input: EventInput<E>) => Promise<EventResult<E>>,
  ): Promise<EventResult<E>>;
  prepare<E extends HookEvent>(
    event: E,
    base: HookEventBase<E>,
    input: EventInput<E>,
  ): PreparedHookEvent<E>;
};

export function createHookRegistry(deps: {
  system?: Hook[];
  user?: Hook[];
  getServices?: () => {
    rows: RowsService;
    files: FileService;
    schema: SchemaService;
  };
}): HookRegistry;
```

`HookEventBase<E>` is the event meta portion without `event` (`caller?`/`request?` as
applicable); contexts add `event` plus service handles/input/result. `dispatch` is
`prepare` + `runBefore` + operation + `runAfter` with catch → `runError` → rethrow.
`runAfter` returns final mutated `ctx.result`. System/user ordering is implemented in
`prepare` matched-hook collection.

`getServices` is a lazy provider because services and registry reference one another
during wiring (`rows` needs registry; registry context needs `rows`/`files`/`schema`).
In tests it can be omitted when no hook accesses services.

### 4.2 Service factories

- `createRowsService({ sql, schema, versions, cache, hooks })` → `RowsService`
  (renamed from `createExecutor`; file `src/core/execute.ts` → `src/core/rows-service.ts`).
- `createFileService({ blob, hooks })` → `FileService`.
- `createSchemaService({ sql, versions, cache, hooks })` → `SchemaService`
  (DDL mutation methods take `CallCtx`, own RBAC + dispatch).
- `createAuthSystem({ sql, versions, adminRole, seedAdminUser?, hooks, permissionsCache? })`
  → `AuthSystem`; `login`/`changePassword` take explicit `CallCtx`.
- `createStartupGate({ getConfig, systemMigrate, schema, hooks })` → `StartupGate`;
  dispatches `lifecycle.startup`, no `onStartup` loop.
- `resolveCaller(req, { auth, secret, hooks })` → dispatches `auth.authenticate`.
- `create.ts` creates all services, registry with system hooks + user hooks + lazy
  services provider, and wires every consumer with the same registry.

Service dispatch wrappers share one small pattern: call registry dispatch with original
input/permission checks first; operation closure uses final input and does structural
validation/schema resolution; services that need batch preflight use `prepare` directly.

## 5. Wave execution plan

Common rules for every wave:

- Each wave starts only after the previous wave's lead review gate passes.
- Wave lead first freezes/confirms the relevant contracts from §3/§4 in this document
  (and in the code interfaces where applicable) before delegates start.
- Delegates within a wave have non-overlapping file ownership; no delegate touches files
  owned by another delegate in the same wave.
- Each wave ends with the wave lead reviewing the full diff, contract adherence, ownership
  boundaries, and running the wave's verification commands. Lead either accepts or sends
  fixes back within the wave. Only the final wave has independent red-agent review.

### Wave 1 - Contracts, hook core, service rename

Depends on: none.

Lead: freeze public types in `src/types.ts` and registry interface in `src/core/hooks.ts`
(review against §3/§4). Then launch parallel delegates:

- Delegate 1A - Hook registry implementation
  - Owns: `src/core/hooks.ts`.
  - Implement pattern matching/validation, Hook config validation, matched-hook selection,
    phase runners, `dispatch`/`prepare`, system-before-user ordering, error isolation.
  - No service integrations yet; no legacy imports.
- Delegate 1B - Rename Executor → RowsService
  - Owns: rename `src/core/execute.ts` → `src/core/rows-service.ts`; all `Executor`
    references and imports across `src/` and `test/` updated to `RowsService` /
    `createRowsService` (mechanical only; no hook behavior changes).
  - Owns corresponding rename edits across source/test files; no other Wave 1 delegate
    edits those files concurrently.
- Lead contract file work: `src/types.ts` (new hook/event/context types, `CallCtx`
  `skipHooks`, remove old hook types/`onStartup`, `hooks?: Hook[]`).

Lead review gate:
- Inspect all public types against §3; grep for removed legacy type names.
- Inspect registry behavior with small standalone checks (pattern matching, order,
  error swallowing) where possible; `npx tsc --noEmit` may still show expected legacy
  test/consumer errors until Wave 2/Wave 3; record expected failures.
- Confirm rename complete and no behavior change slipped in.

### Wave 2 - Service integrations

Depends on: Wave 1 accepted.

Lead: freeze per-service dispatch boundaries and input mutation semantics from §3.4/§4.2;
confirm shared `CallCtx` usage and no compatibility layers. Parallel delegates:

- Delegate 2A - RowsService integration
  - Owns: `src/core/rows-service.ts`, `test/execute.test.ts`.
  - Dispatch `rows.*`; final-input schema re-resolution if table mutated; query/value/pk
    validation; driver error mapping inside operation; cache clone before after only when
    `hasAfter`; version bump placement; delete result boolean.
- Delegate 2B - Files integration
  - Owns: `src/files/service.ts`, `test/files.test.ts`.
  - Dispatch `files.*` after normalization/RBAC; batch `prepare` preflight for all items;
    final path validation/normalization; conflict preflight after mutated destinations;
    per-item after/error semantics; no path changes mutated after before.
- Delegate 2C - Schema integration
  - Owns: `src/core/schema/service.ts`, `src/http/routes/tables.ts`,
    `test/schema.test.ts`, `test/routes-tables.test.ts`.
  - Move DDL RBAC into service; required `CallCtx`; schema event dispatch and createTable
    rollback-before-error; route calls updated; keep `ensureSchema` hook-free.
- Delegate 2D - Auth integration
  - Owns: `src/auth/caller.ts`, `src/auth/system.ts`, `src/http/routes/auth.ts`,
    `test/auth.test.ts`, `test/routes-auth.test.ts`.
  - `auth.authenticate` before short-circuit/after result; login throws 401 on bad creds;
    login/password CallCtx signatures; login result role validation via system hook;
    logout route dispatch; password event dispatch; no password exposure in ctx.
- Delegate 2E - Built-in system hooks rewrite
  - Owns: `src/auth/system-hooks.ts`, `test/system-hooks.test.ts`.
  - Rewrite to `Hook[]`; split user/role row events; add auth.login after role validation;
    remove `hooks` dependency/onCreateUser coupling.
- Delegate 2F - Startup lifecycle integration
  - Owns: `src/core/startup.ts`, `test/startup.test.ts`.
  - Replace `onStartup` loop with `lifecycle.startup` dispatch after system migration;
    preserve memoization/retry single-ctx input behavior.

Lead review gate:
- Per-delegate diff review for contract compliance and file ownership.
- Check service unit tests owned in this wave pass (or document expected failures caused
  solely by Wave 3 wiring not yet updated).
- Confirm no new wrapper/option types were introduced; verify explicit `CallCtx` calls.

### Wave 3 - Wiring, integration tests, docs/examples

Depends on: Wave 2 accepted.

Lead: freeze wiring graph and config validation contract from §3.8/§4.2; confirm removed
legacy public fields are gone. Parallel delegates:

- Delegate 3A - Public wiring and exports
  - Owns: `src/create.ts`, `src/index.ts`, any remaining `src/` files not owned in Wave 2
    that still reference old hook API (grep-driven; coordinate none with 3B/3C).
  - Build registry with system hooks + user `Hook[]` + lazy service provider; wire
    RowsService/Files/Schema/Auth/Startup/routes; validate hooks at wiring; remove
    old composition/`onStartup`; ensure service handles available in hook ctx.
- Delegate 3B - Integration test migration
  - Owns: `test/e2e.test.ts`, `test/security.test.ts`, `test/routes-items.test.ts`,
    `test/routes-schema.test.ts`, `test/routes-files.test.ts`, and any remaining
    test files not owned in Wave 2 that reference removed hook/onStartup/Executor API.
  - Update to new hooks arrays, explicit CallCtx, lifecycle.startup; add coverage for
    hooks calling services with `skipHooks`, trusted input mutation, auth caller/role
    visibility, and schema DDL events.
- Delegate 3C - Docs and examples
  - Owns: `README.md`, `PLAN.md`, `examples/cloudflare-worker.ts`.
  - Remove old hook API/onStartup docs; document new event table/phases/mutation model/
    auth context/service calls with explicit CallCtx/skipHooks/breaking changes; update
    executor naming references to RowsService.

Lead review gate:
- Run `npm run typecheck` and `npm test`; investigate/fix failures within wave (lead may
  assign follow-up to owning delegate or fix small wiring issues directly).
- Grep repo for removed symbols (`composeHooks`, `Hooks`, `onStartup`, `Executor`,
  `createExecutor`, `HookCms`, `CallOptions`, `Partial<CallCtx>`).
- Review docs/examples for consistency with frozen contracts; verify no backward-compat
  surface remains and added-code footprint stays minimal.

### Wave 4 - Final hardening and red-team review (last wave)

Depends on: Wave 3 accepted.

Lead: freeze final audit checklist and scope (no new feature work). Launch independent
red-team delegates in parallel. Red agents are non-destructive and report-only:

- Each red agent copies the repository into its own `/tmp/ikan-cms-red-<area>` directory
  (e.g., `cp -a . /tmp/...`) and operates only there. They may run tests and create
  temporary adversarial tests in their `/tmp` copy, but must never modify the working tree
  or repository `.git`. Deliverable is a written report (stdout and/or report file in
  `/tmp`) with severity, file:line, reproduction, and expected/actual behavior.
- Red-agent areas:
  - R1 Auth/authentication: caller/role visibility per event, authenticate
    short-circuit/null, login 401/error hooks/role validation, password/logout phases,
    no password leakage, service bypass behavior.
  - R2 Rows: trusted identity mutation and final schema resolution, RBAC check ordering,
    cache integrity with after clones, version bumps, driver error mapping, phase order,
    error isolation, null/false success semantics, patterns/wildcards.
  - R3 Files: batch preflight no-write guarantee, mutated path validation/permissions,
    conflict preflight on final destinations, per-item after/error, conditional PUT,
    list/read null results, no body exposure.
  - R4 Schema/startup: DDL RBAC move, `CallCtx` requirement, rollback before error hooks,
    final input validation, ensureSchema no events, lifecycle.startup retry/reset/order,
    removal of onStartup.
  - R5 API/typing/code-size: discriminated context types/pattern type safety, config
    validation, removed legacy symbols/files, `RowsService` rename completeness, explicit
    CallCtx/no `HookCms`/`CallOptions`/`Partial<CallCtx>`, docs/examples match behavior,
    no unnecessary abstractions/dead code.
- Lead triages reports. Lead fixes confirmed defects in working tree (small fixes directly;
  larger fixes assigned to a single writer to avoid overlap), reruns typecheck/tests, and
  if changes touch a red-team area requests a focused read-only re-check of changed files
  in `/tmp`. Final gate requires no open high/medium findings and lead final review of
  checklist.

## 6. Verification checklist

Run in the working tree:

- `npm run typecheck`
- `npm test`
- `npm run panel:check` if panel type surface is affected
- Grep/delete checks for removed legacy symbols and old files (no `onStartup`,
  `composeHooks`, `defaultHooks`, old hook ctx types, `Executor`, `createExecutor`,
  `HookCms`, `CallOptions`, `Partial<CallCtx>`)
- Targeted tests to add/verify during waves:
  - pattern compile/validation and wildcard `ctx.event` narrowing
  - system-before-user order, after/error reverse order, error observer swallowing
  - match single evaluation snapshot, match throw no phases
  - trusted identity mutation for rows/files/schema (final schema/path/validation,
    no re-authorization)
  - rows cache clone / version / driver error mapping / null-false results
  - files batch preflight all before no writes; per-item after/error; conflict after
    mutated destination
  - auth.authenticate before short-circuit/null and after override; login failure 401 +
    error hooks; role validation after after-hooks; password no secret exposure
  - schema DDL RBAC/CallCtx/events/createTable rollback; ensureSchema no events
  - lifecycle.startup before/after/error/retry; migrate no startup event; no config.onStartup
  - hooks calling `ctx.rows`/`ctx.files`/`ctx.schema` with explicit CallCtx and
    `skipHooks: true`, verifying no nested hooks fire while validation/RBAC/cache still run
  - wiring config validation rejects bad event patterns/handler types

## 7. Definition of done

- All public types and runtime behavior match §3/§4; no legacy hook/onStartup compatibility.
- `Executor` is gone; `RowsService` used everywhere.
- All hooks receive caller/request per event table and have direct service handles.
- Nested service calls are explicit `CallCtx`; `skipHooks` works across rows/files/schema
  and skips system + user hooks.
- Docs, examples, tests updated; full typecheck/test suite green.
- Wave 4 red-team review completed non-destructively in `/tmp`; report triaged; no open
  high/medium findings; lead final review recorded.
