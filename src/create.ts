// Public wiring: config normalization, service graph, routing, startup, CmsClient.
// See PLAN.md §4.11.

import { HttpError } from './errors.ts';
import { createAssetHandler, defaultAssets } from './http/assets.ts';
import { matchRoute } from './http/router.ts';
import type { RequestContext, RouteDef, RouteMatch } from './http/router.ts';
import { jsonError, toErrorResponse } from './http/response.ts';
import { createItemRoutes } from './http/routes/items.ts';
import { createSchemaRoutes } from './http/routes/schema.ts';
import { createTableRoutes } from './http/routes/tables.ts';
import { createFileRoutes } from './http/routes/files.ts';
import { createAuthRoutes } from './http/routes/auth.ts';
import { createPluginRoutes } from './http/routes/plugins.ts';
import { createPluginRegistry } from './plugins/registry.ts';
import { ByteLru } from './core/cache.ts';
import { createVersionRegistry } from './core/versions.ts';
import type { VersionRegistry } from './core/versions.ts';
import { createHookRegistry } from './core/hooks.ts';
import type { HookRegistry, HookServices } from './core/hooks.ts';
import { createRowsService } from './core/rows-service.ts';
import type { RowsService } from './core/rows-service.ts';
import { createStartupGate } from './core/startup.ts';
import type { StartupGate } from './core/startup.ts';
import { createSchemaService } from './core/schema/service.ts';
import type { SchemaService } from './core/schema/service.ts';
import { anyTablePermission } from './core/permissions.ts';
import { parseFilter } from './core/query/parser.ts';
import { validateFilter, validateSelectQuery } from './core/query/validate.ts';
import { createAuthSystem } from './auth/system.ts';
import type { AuthSystem } from './auth/system.ts';
import { adminCaller, anonymousCaller, resolveCaller, roleCaller } from './auth/caller.ts';
import { createSystemHooks, HIDDEN_COLUMNS } from './auth/system-hooks.ts';
import { createFileService } from './files/service.ts';
import type { FileService } from './files/service.ts';
import type {
  AssetManifest,
  CallCtx,
  Caller,
  Cms,
  CmsClient,
  CmsConfig,
  Literal,
  Row,
  TableSchema,
} from './types.ts';

const DEFAULT_BASE_PATH = '/admin';
const DEFAULT_ADMIN_ROLE = 'admin';
const DEFAULT_SESSION_TTL_SEC = 14400;
const DEFAULT_LIMIT = 50;
const DEFAULT_MAX_LIMIT = 200;
const DEFAULT_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_CACHE_TTL_MS = 15000;

type NormalizedConfig = CmsConfig & {
  basePath: string;
  adminRole: string;
  sessionTtlSec: number;
  defaultLimit: number;
  maxLimit: number;
  assets: AssetManifest;
};

type Wiring = {
  config: NormalizedConfig;
  versions: VersionRegistry;
  schema: SchemaService;
  rows: RowsService;
  files: FileService;
  auth: AuthSystem;
  hooks: HookRegistry;
  startup: StartupGate;
  assets: (method: string, path: string) => Response | null;
  routes: RouteDef[];
};

function normalizeBasePath(raw: unknown): string {
  const input = raw === undefined ? DEFAULT_BASE_PATH : raw;
  if (typeof input !== 'string' || input.length === 0 || !input.startsWith('/')) {
    throw new Error('basePath must be a string starting with "/"');
  }
  if (input.startsWith('//')) {
    throw new Error('basePath must not start with "//"');
  }
  if (/[\s\\?#\u0000-\u001F\u007F-\u009F]/.test(input)) {
    throw new Error('basePath contains unsafe characters');
  }
  if (input === '/') return '/';
  const stripped = input.replace(/\/+$/, '');
  return stripped === '' ? '/' : stripped;
}

function normalizeConfig(raw: CmsConfig): NormalizedConfig {
  if (raw === null || typeof raw !== 'object') {
    throw new Error('cms config must be an object');
  }
  if (typeof raw.secret !== 'string' || raw.secret.length === 0) {
    throw new Error('secret is required');
  }
  const basePath = normalizeBasePath(raw.basePath);
  return {
    ...raw,
    basePath,
    adminRole: raw.adminRole ?? DEFAULT_ADMIN_ROLE,
    sessionTtlSec: raw.sessionTtlSec ?? DEFAULT_SESSION_TTL_SEC,
    defaultLimit: raw.defaultLimit ?? DEFAULT_LIMIT,
    maxLimit: raw.maxLimit ?? DEFAULT_MAX_LIMIT,
    assets: raw.assets ?? defaultAssets,
  };
}

function buildCache(raw: CmsConfig): ByteLru<Row[]> | null {
  const enabled = raw.cache?.enabled ?? true;
  if (!enabled) return null;
  return new ByteLru<Row[]>({
    maxBytes: raw.cache?.maxBytes ?? DEFAULT_CACHE_MAX_BYTES,
    ttlMs: raw.cache?.ttlMs ?? DEFAULT_CACHE_TTL_MS,
  });
}

function buildWiring(rawConfig: CmsConfig): Wiring {
  const config = normalizeConfig(rawConfig);
  const sql = config.sql;
  const blob = config.blob;

  const registry = createPluginRegistry(config.plugins, {
    assets: config.assets,
    basePath: config.basePath,
  });

  const versions = createVersionRegistry();
  const cache = buildCache(config);

  if (config.hooks !== undefined && !Array.isArray(config.hooks)) {
    throw new Error('hooks must be an array');
  }
  let services: HookServices | undefined;
  const systemHooks = createSystemHooks({ sql, adminRole: config.adminRole });
  const userHooks = [...(config.hooks ?? []), ...registry.hooks()];
  const hookRegistry = createHookRegistry({
    system: systemHooks,
    user: userHooks,
    getServices: () => services!,
  });

  const schema = createSchemaService({
    sql,
    versions,
    ...(config.schemaCache !== undefined ? { cache: config.schemaCache } : {}),
    hooks: hookRegistry,
  });
  const files = createFileService({ blob, hooks: hookRegistry });
  const rows = createRowsService({ sql, schema, versions, cache, hooks: hookRegistry });
  services = { rows, files, schema };

  const auth = createAuthSystem({
    sql,
    versions,
    adminRole: config.adminRole,
    ...(config.seedAdminUser !== undefined ? { seedAdminUser: config.seedAdminUser } : {}),
    hooks: hookRegistry,
    ...(config.permissionsCache !== undefined
      ? { permissionsCache: config.permissionsCache }
      : {}),
  });

  const startup = createStartupGate({
    getConfig: () => config,
    systemMigrate: () => auth.migrate(),
    schema,
    hooks: hookRegistry,
  });

  const assets = createAssetHandler(config.assets, config.basePath);

  const routes: RouteDef[] = [
    ...createItemRoutes({ rows, schema, cfg: config }),
    ...createSchemaRoutes({ schema, hiddenColumns: HIDDEN_COLUMNS }),
    ...createTableRoutes({ schema }),
    ...createFileRoutes({ files }),
    ...createAuthRoutes({
      auth,
      secret: config.secret,
      sessionTtlSec: config.sessionTtlSec,
      basePath: config.basePath,
      hooks: hookRegistry,
    }),
    ...createPluginRoutes(registry, { rows, files, schema }),
  ];

  return { config, versions, schema, rows, files, auth, hooks: hookRegistry, startup, assets, routes };
}

const HIDDEN_COLUMNS_BY_LOWER = new Map<string, string[]>(
  Object.entries(HIDDEN_COLUMNS).map(([table, columns]) => [table.toLowerCase(), columns]),
);

function stripHiddenColumns(schema: TableSchema, hidden: string[] | undefined): TableSchema {
  const hiddenSet = new Set((hidden ?? []).map((name) => name.toLowerCase()));
  return {
    ...schema,
    columns: schema.columns
      .filter((column) => !hiddenSet.has(column.name.toLowerCase()))
      .map((column) => ({ ...column })),
    primaryKey: schema.primaryKey.filter(
      (column) => !hiddenSet.has(column.toLowerCase()),
    ),
    indexes: schema.indexes.map((index) => ({
      ...index,
      columns: [...index.columns],
    })),
  };
}

function requireNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new HttpError(
      400,
      'VALIDATION',
      `${field}: must be a non-negative safe integer`,
    );
  }
  return value;
}

function normalizeAggregates(raw: unknown): Array<'count'> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new HttpError(400, 'VALIDATION', 'aggregates must be an array');
  }
  const out: Array<'count'> = [];
  for (const entry of raw) {
    if (entry !== 'count') {
      throw new HttpError(400, 'VALIDATION', 'aggregates: only "count" is supported');
    }
    if (out.includes('count')) {
      throw new HttpError(400, 'VALIDATION', 'aggregates: duplicate "count"');
    }
    out.push('count');
  }
  return out;
}

function makeClient(w: Wiring, caller: Caller): CmsClient {
  const ctx: CallCtx = { caller };

  async function schema(): Promise<TableSchema[]> {
    const schemas = await w.schema.listAllSchemas({ includeSystem: true });
    return schemas
      .filter((s) => anyTablePermission(caller.permissions, s.name))
      .map((s) => stripHiddenColumns(s, HIDDEN_COLUMNS_BY_LOWER.get(s.name.toLowerCase())));
  }

  return {
    caller,
    sql: w.config.sql,

    async query(table, query) {
      if (
        query === null ||
        typeof query !== 'object' ||
        Array.isArray(query) ||
        (Object.getPrototypeOf(query) !== Object.prototype &&
          Object.getPrototypeOf(query) !== null)
      ) {
        throw new HttpError(400, 'VALIDATION', 'query must be an object');
      }
      return w.rows.select(table, query, ctx);
    },

    async list(table, opts) {
      const tableSchema = await w.schema.getTable(table);
      const filter =
        typeof opts?.filter === 'string' && opts.filter !== ''
          ? validateFilter(parseFilter(opts.filter), tableSchema)
          : null;

      const rawLimit = opts?.limit ?? w.config.defaultLimit;
      const limit = Math.min(
        requireNonNegativeInt(rawLimit, 'limit'),
        w.config.maxLimit,
      );
      const offset = requireNonNegativeInt(opts?.offset ?? 0, 'offset');

      const query = validateSelectQuery(
        {
          filter,
          select: opts?.select ?? null,
          sort: opts?.sort ?? [],
          limit,
          offset,
        },
        tableSchema,
      );
      const aggregates = normalizeAggregates(opts?.aggregates);
      if (aggregates.length > 0) {
        const specs = aggregates.map(() => ({
          fn: 'count' as const,
          column: '*' as const,
          alias: 'count' as const,
        }));
        const result = await w.rows.selectWithAggregates(table, query, specs, ctx);
        return {
          data: result.rows,
          meta: {
            limit: query.limit,
            offset: query.offset,
            aggregates: result.aggregates,
          },
        };
      }
      const data = await w.rows.select(table, query, ctx);
      return { data, meta: { limit: query.limit, offset: query.offset } };
    },

    async get(table, pk) {
      const tableSchema = await w.schema.getTable(table);
      if (tableSchema.primaryKey.length !== 1) {
        throw new HttpError(400, 'VALIDATION', 'table has no single primary key');
      }
      if (
        pk !== null &&
        typeof pk !== 'string' &&
        typeof pk !== 'number' &&
        typeof pk !== 'boolean'
      ) {
        throw new HttpError(400, 'VALIDATION', 'invalid primary key value');
      }
      const pkCol = tableSchema.primaryKey[0]!;
      const pkColumn = tableSchema.columns.find((c) => c.name === pkCol);
      const pkType = (pkColumn?.type ?? '').toUpperCase();
      if (pk !== null && typeof pk !== 'boolean') {
        if (pkType === 'INTEGER') {
          if (typeof pk !== 'number' || !Number.isSafeInteger(pk)) {
            throw new HttpError(400, 'VALIDATION', 'invalid primary key value');
          }
        } else if (pkType === 'REAL') {
          if (typeof pk !== 'number' || !Number.isFinite(pk)) {
            throw new HttpError(400, 'VALIDATION', 'invalid primary key value');
          }
        } else if (pkType === 'TEXT') {
          if (typeof pk !== 'string') {
            throw new HttpError(400, 'VALIDATION', 'invalid primary key value');
          }
        } else if (typeof pk === 'number' && !Number.isFinite(pk)) {
          throw new HttpError(400, 'VALIDATION', 'invalid primary key value');
        }
      }
      const rows = await w.rows.select(
        table,
        {
          filter: { kind: 'cmp', column: pkCol, op: '==', value: pk as Literal },
          select: null,
          sort: [],
          limit: 1,
          offset: 0,
        },
        ctx,
      );
      return rows[0] ?? null;
    },

    create(table, values) {
      return w.rows.insert(table, values, ctx);
    },

    update(table, pk, values) {
      return w.rows.update(table, pk, values, ctx);
    },

    remove(table, pk) {
      return w.rows.delete(table, pk, ctx);
    },

    schema,

    files: {
      head(key) {
        return w.files.head(key, ctx);
      },
      get(key, opts) {
        return w.files.get(key, ctx, opts);
      },
      put(key, body, meta) {
        return w.files.put(key, body, meta ?? {}, ctx);
      },
      delete(key) {
        return w.files.delete(key, ctx);
      },
      list(dir, opts) {
        return w.files.list(dir, opts ?? {}, ctx);
      },
    },
  };
}

export function createCms<E = unknown>(
  configOrResolver: CmsConfig | ((env: E) => CmsConfig),
): Cms<E> {
  let wiring: Wiring | undefined;

  function getWiring(env: E): Wiring {
    if (wiring === undefined) {
      const raw =
        typeof configOrResolver === 'function' ? configOrResolver(env) : configOrResolver;
      wiring = buildWiring(raw);
    }
    return wiring;
  }

  async function ensureStarted(env: E): Promise<void> {
    const w = getWiring(env);
    await w.startup.ensureStarted(env);
  }

  async function migrate(env: E): Promise<void> {
    const w = getWiring(env);
    await w.startup.migrate(env);
  }

  async function connect(env: E, caller?: Caller): Promise<CmsClient> {
    const w = getWiring(env);
    await w.startup.ensureStarted(env);
    const resolved =
      caller ?? anonymousCaller((await w.auth.accessFor('')).permissions);
    return makeClient(w, resolved);
  }

  async function admin(env: E): Promise<CmsClient> {
    const w = getWiring(env);
    await w.startup.ensureStarted(env);
    const access = await w.auth.accessFor(w.config.adminRole);
    return makeClient(w, adminCaller(w.config.adminRole, access));
  }

  async function as(env: E, role: string): Promise<CmsClient> {
    const w = getWiring(env);
    await w.startup.ensureStarted(env);
    const access = await w.auth.accessFor(role);
    return makeClient(w, roleCaller(role, access));
  }

  async function asUser(env: E, username: string): Promise<CmsClient> {
    const w = getWiring(env);
    await w.startup.ensureStarted(env);
    const rows = await w.config.sql.all<Row>(
      'SELECT username, email, role, created_at FROM _cms_users WHERE username = ?',
      [username],
    );
    const row = rows[0];
    if (row === undefined) {
      throw new HttpError(404, 'NOT_FOUND', 'user not found');
    }
    const role = row.role === null || row.role === undefined ? '' : String(row.role);
    const access = await w.auth.accessFor(role);
    const caller: Caller = {
      username: String(row.username ?? username),
      role,
      system: false,
      panel: access.panel === true,
      permissions: access.permissions,
    };
    return makeClient(w, caller);
  }

  async function fetch(
    req: Request,
    env: E,
    opts?: { caller?: Caller },
  ): Promise<Response | null> {
    const w = getWiring(env);
    const url = new URL(req.url);
    const pathname = url.pathname;
    const basePath = w.config.basePath;

    if (
      basePath !== '/' &&
      pathname !== basePath &&
      !pathname.startsWith(`${basePath}/`)
    ) {
      return null;
    }

    await w.startup.ensureStarted(env);

    const apiBase = basePath === '/' ? '/api' : `${basePath}/api`;
    const apiSub =
      pathname === apiBase
        ? ''
        : pathname.startsWith(`${apiBase}/`)
          ? pathname.slice(apiBase.length + 1)
          : null;

    const isHead = req.method === 'HEAD';
    const bodylessError = (res: Response): Response =>
      isHead && res.status >= 400
        ? new Response(null, { status: res.status, headers: res.headers })
        : res;

    if (apiSub !== null) {
      try {
        const caller =
          opts?.caller ??
          (await resolveCaller(req, {
            auth: w.auth,
            hooks: w.hooks,
            secret: w.config.secret,
          }));
        const match: RouteMatch = apiSub.startsWith('/')
          ? { kind: 'no_match' }
          : matchRoute(w.routes, req.method, apiSub);
        if (match.kind === 'no_match') {
          return bodylessError(jsonError(404, 'NOT_FOUND', 'not found'));
        }
        if (match.kind === 'method_not_allowed') {
          const response = jsonError(405, 'METHOD_NOT_ALLOWED', 'method not allowed');
          response.headers.set('allow', match.allowed.join(', '));
          return bodylessError(response);
        }
        const routeCtx: RequestContext = {
          request: req,
          url,
          params: match.params,
          query: url.searchParams,
          caller,
        };
        return bodylessError(await match.route.handler(routeCtx));
      } catch (err) {
        return bodylessError(toErrorResponse(err));
      }
    }

    const path =
      basePath === '/'
        ? pathname
        : pathname === basePath
          ? ''
          : pathname.slice(basePath.length);
    const assetResponse = w.assets(req.method, path);
    if (assetResponse !== null) return assetResponse;
    return bodylessError(jsonError(404, 'NOT_FOUND', 'not found'));
  }

  return {
    fetch,
    connect,
    admin,
    as,
    asUser,
    migrate,
    ensureStarted,
  };
}
