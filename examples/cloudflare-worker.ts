// Illustrative Cloudflare Worker mounting @ikan/cms under /admin alongside an existing app.
// The admin panel is served at basePath through `panelAssets` (from @ikan/cms/assets); the API
// lives under `${basePath}/api`.
//
// This file is NOT part of tsconfig and deliberately avoids @cloudflare/workers-types (and any
// node imports) so it can be pasted into a host worker project as-is. See README.md for details.

import { createCms, hashPassword, HttpError } from '@ikan/cms';
import type { FilterExpr, Hooks } from '@ikan/cms';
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

// App-specific hooks. Every hook runs for both HTTP requests and internal callers
// (cms.admin / cms.as / cms.asUser / cms.connect), so check ctx.caller.system where needed.
const hooks: Hooks = {
  // Optional: replace cookie auth with a custom scheme. Returning null falls back to anonymous
  // with the public role ('' ) permissions. The returned Caller carries its own permissions.
  async authenticate(req) {
    if (req.headers.get('authorization') !== 'Bearer example-service-token') return null;
    return {
      username: 'service-bot',
      role: 'service',
      system: false,
      panel: false, // set true to let this caller render the admin panel UI (grants no data access)
      permissions: { tables: { posts: ['read'] }, folders: {} },
    };
  },

  // Row-level scope: inject a filter AST for selects, force ownership on writes, deny a table.
  beforeQuery(ctx) {
    if (ctx.table === 'secrets' && !ctx.caller.system) {
      throw new HttpError(403, 'FORBIDDEN', 'no access to secrets');
    }
    if (ctx.table !== 'posts' || ctx.caller.system) return;

    if (ctx.action === 'select' && ctx.query !== null) {
      const owner: FilterExpr = {
        kind: 'cmp',
        column: 'owner',
        op: '==',
        value: ctx.caller.username ?? '',
      };
      ctx.query.filter =
        ctx.query.filter === null
          ? owner
          : { kind: 'and', left: ctx.query.filter, right: owner };
    }

    if ((ctx.action === 'insert' || ctx.action === 'update') && ctx.values !== null) {
      ctx.values.owner = ctx.caller.username ?? '';
    }
  },

  // Runs before the built-in system hooks; rows are deep-cloned so cached rows stay untouched.
  afterRead(ctx) {
    if (ctx.table !== 'posts') return;
    for (const row of ctx.rows) {
      delete row.internal_notes;
    }
  },

  // Inspect/adjust a written row (undefined return keeps the current/mutated value).
  afterWrite(ctx) {
    if (ctx.table === 'posts' && ctx.result !== null) {
      ctx.result.audited = true;
    }
  },

  // Observe or deny blob operations after the folder permission check. Folder-mode moves call
  // this once per source object before any write; batch deletes call it once per key before any
  // deletion (throwing aborts the whole batch with no writes).
  onFileAccess(ctx) {
    if (ctx.op === 'write' && ctx.key !== undefined && ctx.key.endsWith('.exe')) {
      throw new HttpError(400, 'VALIDATION', 'executables are not allowed');
    }
    if (ctx.op === 'list' && ctx.prefix === 'private/' && !ctx.caller.system) {
      throw new HttpError(403, 'FORBIDDEN', 'private folder');
    }
  },

  // Role stored in the session cookie at login (must exist in _cms_roles).
  onLogin({ user }) {
    if (user.username === 'owner') return { role: 'admin' };
  },

  // Override the role assigned to newly created users (default is '' / public).
  onCreateUser({ user }) {
    if (user.role === '') return { role: 'viewer' };
  },
};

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
  hooks,
  onStartup: [
    async (ctx) => {
      // System tables (_cms_roles/_cms_users) are migrated before user hooks run.
      const { ensureSchema, sql } = ctx;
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

      // Idempotent seed: only insert when the table is empty. Startup runs once per isolate and
      // retries on the next request if a hook throws.
      const rows = await sql.all<{ n: number | string }>('SELECT count(*) AS n FROM posts');
      if (Number(rows[0]?.n ?? 0) === 0) {
        await sql.run('INSERT INTO posts (title, body, owner) VALUES (?, ?, ?)', [
          'Welcome',
          'Seeded by the onStartup hook.',
          'system',
        ]);
      }

      // No engine lockout guard: the last admin can be deleted and adminRole permissions can be
      // stripped. Guarantee a default admin here (idempotent): insert the account only when the
      // username is absent, using a hashed password and role = adminRole. Replace the literal
      // password with a secret/env var. Use an ON CONFLICT DO UPDATE upsert if you also want to
      // repair role/password for an existing account (see README §4.4).
      const adminRole = ctx.config.adminRole ?? 'admin';
      const passwordHash = await hashPassword('change-this-password');
      await ctx.sql.run(
        'INSERT OR IGNORE INTO _cms_users (username, email, password_hash, role) VALUES (?, NULL, ?, ?)',
        ['admin', passwordHash, adminRole],
      );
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
// recovery path (e.g. the onStartup default-admin ensure above) if admins can edit roles.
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
  return admin.files.put(key, bytes, { contentType: 'application/octet-stream' });
}

// Other caller helpers:
//   const anonymous = await cms.connect(env);            // public role '' permissions
//   const asEditor  = await cms.as(env, 'editor');       // system caller with role 'editor'
//   const asAlice   = await cms.asUser(env, 'alice');    // username 'alice', role from _cms_users
//   await cms.fetch(req, env, { caller: asAlice.caller }); // skip cookie/authenticate resolution
//
// One-off system migration without onStartup hooks:
//   await cms.migrate(env);
