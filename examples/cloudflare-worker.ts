// Illustrative Cloudflare Worker mounting @ikan/cms under /admin alongside an existing app.
// The admin panel is served at basePath through `panelAssets` (from @ikan/cms/assets); the API
// lives under `${basePath}/api`.
//
// This file is NOT part of tsconfig and deliberately avoids @cloudflare/workers-types (and any
// node imports) so it can be pasted into a host worker project as-is. See README.md for details.

import { createCms, hashPassword, HttpError } from '@ikan/cms';
import type { FilterExpr } from '@ikan/cms';
import { d1Driver, r2Store } from '@ikan/cms/cloudflare';
import { panelAssets } from '@ikan/cms/assets';

// Loose env typing: D1Database/R2Bucket/ASSETS are structurally compatible with the adapters.
type Env = {
  DB: any;
  MEDIA: any;
  ASSETS: { fetch(request: Request): Promise<Response> };
  CMS_SECRET: string;
  CMS_ADMIN_ROLE?: string;
  CMS_BASE_PATH?: string;
  CMS_SESSION_TTL?: string;
  CMS_SERVICE_TOKEN?: string;   // Worker secret used by the auth.authenticate example hook
  CMS_ADMIN_PASSWORD?: string;  // Worker secret used by the lifecycle.startup seed example
};

// Parse CMS_SESSION_TTL values like "30m", "4h", "7d", "3600s" or bare seconds into seconds.
// Defaults to 4 hours when missing or invalid.
function parseDuration(value: string | undefined, fallbackSec = 4 * 60 * 60): number {
  if (value === undefined) return fallbackSec;
  const raw = value.trim();
  if (raw === '') return fallbackSec;
  const match = /^(\d+)([smhd])?$/i.exec(raw);
  if (match === null) return fallbackSec;
  const amount = Number(match[1]);
  const unit = (match[2] ?? 's').toLowerCase();
  const multiplier = unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86400;
  const seconds = amount * multiplier;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : fallbackSec;
}

// Define the CMS at module scope: the config resolver runs lazily ONCE per isolate on the first
// call (bindings are stable within an isolate), and all later calls reuse the wiring.
const cms = createCms<Env>((env) => ({
  basePath: env.CMS_BASE_PATH ?? '/admin',
  adminRole: env.CMS_ADMIN_ROLE ?? 'admin',
  sessionTtlSec: parseDuration(env.CMS_SESSION_TTL, 4 * 60 * 60),
  secret: env.CMS_SECRET,
  sql: d1Driver(env.DB),
  blob: r2Store(env.MEDIA),
  assets: panelAssets, // embedded admin panel served at basePath; override with your own manifest

  // App-specific hooks are defined inside the resolver so they can close over Worker
  // bindings/secrets (`env`). Hooks run for both HTTP requests and internal callers
  // (cms.admin / cms.as / cms.asUser / cms.connect), so check ctx.caller.system where needed.
  hooks: [
    // Optional: replace cookie auth with a custom Bearer scheme. `before` can set
    // `ctx.input.caller` to short-circuit resolution: a Caller to accept, or null for anonymous.
    // Leaving it undefined (returning without setting it) falls through to cookie/anonymous
    // resolution. The returned Caller carries its own permissions.
    {
      event: 'auth.authenticate',
      before(ctx) {
        const header = ctx.request.headers.get('authorization');
        if (header === null) return; // no Authorization header: keep cookie resolution

        const expected = env.CMS_SERVICE_TOKEN; // Worker secret read from env
        if (expected === undefined || header !== `Bearer ${expected}`) {
          ctx.input.caller = null; // invalid Bearer token: short-circuit anonymous
          return;
        }
        ctx.input.caller = {
          username: 'service-bot',
          role: 'service',
          system: false,
          panel: false, // set true to let this caller render the admin panel UI (grants no data access)
          permissions: { tables: { posts: ['read'] }, folders: {} },
        };
      },
    },

    // Row-level scope: inject a filter AST for selects, force ownership on writes, deny a table.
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
        const query = ctx.input.query;
        query.filter =
          query.filter === null ? owner : { kind: 'and', left: query.filter, right: owner };
      },
    },
    {
      event: 'rows.insert',
      before(ctx) {
        if (ctx.input.table === 'secrets' && !ctx.caller.system) {
          throw new HttpError(403, 'FORBIDDEN', 'no access to secrets');
        }
        if (ctx.input.table !== 'posts' || ctx.caller.system) return;
        ctx.input.values.owner = ctx.caller.username ?? '';
      },
    },
    {
      event: 'rows.update',
      before(ctx) {
        if (ctx.input.table === 'secrets' && !ctx.caller.system) {
          throw new HttpError(403, 'FORBIDDEN', 'no access to secrets');
        }
        if (ctx.input.table !== 'posts' || ctx.caller.system) return;
        ctx.input.values.owner = ctx.caller.username ?? '';
      },
    },
    {
      event: 'rows.delete',
      before(ctx) {
        if (ctx.input.table === 'secrets' && !ctx.caller.system) {
          throw new HttpError(403, 'FORBIDDEN', 'no access to secrets');
        }
      },
    },

    // Rows are deep-cloned before `after` hooks when any matched hook defines one, so cached
    // rows stay untouched. Mutate ctx.result in place.
    {
      event: 'rows.select',
      after(ctx) {
        if (ctx.input.table !== 'posts') return;
        for (const row of ctx.result) {
          delete row.internal_notes;
        }
      },
    },

    // Inspect/adjust a written row by mutating ctx.result.
    {
      event: 'rows.insert',
      after(ctx) {
        if (ctx.input.table === 'posts') ctx.result.audited = true;
      },
    },
    {
      event: 'rows.update',
      after(ctx) {
        if (ctx.input.table === 'posts' && ctx.result !== null) ctx.result.audited = true;
      },
    },

    // File hooks are event-specific and run after path normalization + folder RBAC, before the
    // blob operation. Throw HttpError to deny. In batch operations (folder move/prefix delete)
    // every item's `before` hook runs before any mutation; throwing aborts the whole batch.
    {
      event: 'files.write',
      before(ctx) {
        if (ctx.input.key.endsWith('.exe')) {
          throw new HttpError(400, 'VALIDATION', 'executables are not allowed');
        }
      },
      // After the blob is written, record an audit row through the service handle. Hooks call
      // services explicitly with a CallCtx; `skipHooks: true` prevents recursive hook dispatch
      // for the nested call while RBAC, validation, cache updates, and version bumps still run.
      async after(ctx) {
        const key = ctx.result.key;
        if (!key.startsWith('media/public/')) return;
        await ctx.rows.insert(
          'audit_log',
          {
            action: 'files.write',
            actor: ctx.caller.username ?? 'anonymous',
            detail: key,
          },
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

    // Role stored in the session cookie at login. Mutate ctx.result.role (or ctx.result.user)
    // in an after hook; the built-in system after hook then validates that the final role
    // exists in _cms_roles.
    {
      event: 'auth.login',
      after(ctx) {
        if (ctx.result.user.username === 'owner') ctx.result.role = 'admin';
      },
    },

    // User-creation policy: match rows.insert on _cms_users and adjust values in `before`
    // (built-in system before hooks run first).
    {
      event: 'rows.insert',
      match: (ctx) => ctx.input.table.toLowerCase() === '_cms_users',
      before(ctx) {
        if (ctx.input.values.role === undefined || ctx.input.values.role === '') {
          ctx.input.values.role = 'viewer';
        }
      },
    },

    // Startup work: the `lifecycle.startup` event. System tables (_cms_roles/_cms_users) are
    // migrated before `lifecycle.startup` runs; ensureSchema does not emit schema.* hook
    // events. `before` hooks run sequentially with one shared input object; a throw triggers
    // error hooks and resets the startup gate for retry.
    {
      event: 'lifecycle.startup',
      async before(ctx) {
        const { ensureSchema, sql, config } = ctx.input;

        await ensureSchema([
          {
            name: 'posts',
            columns: [
              { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
              { name: 'title', type: 'TEXT', notNull: true },
              { name: 'body', type: 'TEXT' },
              { name: 'owner', type: 'TEXT', default: '' },
              { name: 'published', type: 'BOOLEAN', default: false },
              { name: 'internal_notes', type: 'TEXT' },
              { name: 'audited', type: 'BOOLEAN', default: false },
              { name: 'created_at', type: 'DATETIME', default: 'CURRENT_TIMESTAMP' },
            ],
            indexes: [{ columns: ['published'] }, { columns: ['owner'] }],
          },
          {
            name: 'audit_log',
            columns: [
              { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
              { name: 'action', type: 'TEXT', notNull: true },
              { name: 'actor', type: 'TEXT', notNull: true },
              { name: 'detail', type: 'TEXT' },
              { name: 'created_at', type: 'DATETIME', default: 'CURRENT_TIMESTAMP' },
            ],
          },
        ]);

        // Idempotent seed: only insert when the table is empty. Startup runs once per isolate
        // and retries on the next request if a hook throws.
        const rows = await sql.all<{ n: number | string }>('SELECT count(*) AS n FROM posts');
        if (Number(rows[0]?.n ?? 0) === 0) {
          await sql.run('INSERT INTO posts (title, body, owner) VALUES (?, ?, ?)', [
            'Welcome',
            'Seeded by the lifecycle.startup hook.',
            'system',
          ]);
        }

        // No engine lockout guard: the last admin can be deleted and adminRole permissions can
        // be stripped. Guarantee a default admin here (idempotent): insert the account only
        // when the username is absent, using a hashed password and role = adminRole. The
        // password is read from a Worker secret via the resolver's `env` closure. Use an
        // ON CONFLICT DO UPDATE upsert if you also want to repair role/password for an
        // existing account (see README §4.4).
        const adminRole = config.adminRole ?? 'admin';
        const adminPassword = env.CMS_ADMIN_PASSWORD ?? 'change-this-password';
        const passwordHash = await hashPassword(adminPassword);
        await sql.run(
          'INSERT OR IGNORE INTO _cms_users (username, email, password_hash, role) VALUES (?, NULL, ?, ?)',
          ['admin', passwordHash, adminRole],
        );
      },
    },
  ],
}));

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // 1. Try the CMS first. It returns a Response for any path under basePath: the admin panel
    //    (served from `panelAssets` at the basePath root and SPA routes) and its API
    //    (`${basePath}/api/...`). It returns null when the path lies outside basePath
    //    (e.g. /api/orders, /index.html).
    const cmsResponse = await cms.fetch(request, env);
    if (cmsResponse !== null) return cmsResponse;

    // 2. Existing host app behavior is unchanged.
    return env.ASSETS.fetch(request);
  },
};

// ---------------------------------------------------------------------------
// Programmatic internal access (same RBAC, hooks, and cache pipeline as HTTP)
// ---------------------------------------------------------------------------

// cms.admin(env) => Caller { username: null, role: adminRole, system: true,
// permissions: permissionsFor(adminRole) }. There is no permission bypass: the admin role's
// wildcard permissions come from _cms_roles. There is no lockout guard either, so keep a
// recovery path (e.g. the lifecycle.startup default-admin ensure above) if admins can edit roles.
export async function createPost(env: Env, title: string, body: string) {
  const admin = await cms.admin(env);
  return admin.create('posts', { title, body, owner: 'worker', published: false });
}

export async function listPublishedPosts(env: Env) {
  const admin = await cms.admin(env);
  return admin.list('posts', {
    filter: "published == true && title ~ 'cms'",
    select: ['id', 'title', 'created_at'],
    sort: [{ column: 'created_at', direction: 'desc' }],
    limit: 20,
  });
}

export async function uploadPublicAsset(env: Env, key: string, bytes: Uint8Array) {
  const admin = await cms.admin(env);
  return admin.files.put('media/public/' + key, bytes, { contentType: 'application/octet-stream' });
}

// Other caller helpers:
//   const anonymous = await cms.connect(env);            // public role '' permissions
//   const asEditor  = await cms.as(env, 'editor');       // system caller with role 'editor'
//   const asAlice   = await cms.asUser(env, 'alice');    // username 'alice', role from _cms_users
//   await cms.fetch(req, env, { caller: asAlice.caller }); // skip cookie/auth.authenticate resolution
//
// One-off system migration without lifecycle.startup hooks:
//   await cms.migrate(env);
