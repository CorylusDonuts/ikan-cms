// Auth system: system tables, seeding, roles, login, and password changes. See PLAN.md §4.7.

import { HttpError } from '../errors.ts';
import type {
  CallCtx,
  HookEventInput,
  PermissionsCacheConfig,
  RoleAccess,
  RolePermissions,
  RoleRow,
  Row,
  SqlDriver,
  SqlStatement,
  TableSpec,
  UserRow,
} from '../types.ts';
import { ByteLru } from '../core/cache.ts';
import { parseRolePermissions } from '../core/permissions.ts';
import { ensureSchema } from '../core/schema/service.ts';
import type { VersionRegistry } from '../core/versions.ts';
import { runHookEvent } from '../core/hooks.ts';
import type { HookRegistry } from '../core/hooks.ts';
import { hashPassword, verifyPassword } from './password.ts';

const SYSTEM_ROLES_SPEC: TableSpec = {
  name: '_cms_roles',
  columns: [
    { name: 'name', type: 'TEXT', notNull: true, primaryKey: true },
    { name: 'panel_access', type: 'INTEGER', notNull: true, default: '0' },
    { name: 'table_permissions', type: 'TEXT' },
    { name: 'folder_permissions', type: 'TEXT' },
  ],
};

const SYSTEM_USERS_SPEC: TableSpec = {
  name: '_cms_users',
  columns: [
    { name: 'username', type: 'TEXT', notNull: true, primaryKey: true, collate: 'NOCASE' },
    { name: 'email', type: 'TEXT', unique: true, collate: 'NOCASE' },
    { name: 'password_hash', type: 'TEXT', notNull: true },
    { name: 'role', type: 'TEXT', notNull: true, default: '' },
    { name: 'created_at', type: 'TEXT', notNull: true, default: 'CURRENT_TIMESTAMP' },
  ],
};

const WILDCARD_PERMISSIONS_JSON = JSON.stringify({ '*': ['read', 'write', 'delete'] });
const USERNAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function validation(message: string): HttpError {
  return new HttpError(400, 'VALIDATION', message);
}

function notFound(message: string): HttpError {
  return new HttpError(404, 'NOT_FOUND', message);
}

function forbidden(message: string): HttpError {
  return new HttpError(403, 'FORBIDDEN', message);
}

function emptyPermissions(): RolePermissions {
  return { tables: {}, folders: {} };
}

function validateSeedAdminUser(seed: { username: string; password: string }): void {
  if (seed === null || typeof seed !== 'object') {
    throw validation('seedAdminUser must be an object');
  }
  if (
    typeof seed.username !== 'string' ||
    !USERNAME_RE.test(seed.username) ||
    seed.username === '.' ||
    seed.username === '..'
  ) {
    throw validation('seedAdminUser: invalid username');
  }
  if (typeof seed.password !== 'string' || seed.password.length < 8) {
    throw validation('seedAdminUser: password must be at least 8 characters');
  }
}

export type AuthSystem = {
  migrate(): Promise<void>;
  getRole(name: string): Promise<RoleRow | null>;
  accessFor(role: string): Promise<RoleAccess>;
  permissionsFor(role: string): Promise<RolePermissions>;
  verifyLogin(identifier: string, password: string): Promise<UserRow | null>;
  login(
    identifier: string,
    password: string,
    ctx: CallCtx,
  ): Promise<{ user: UserRow; role: string }>;
  changePassword(
    username: string,
    currentPassword: string,
    newPassword: string,
    ctx: CallCtx,
  ): Promise<void>;
};

export function createAuthSystem(deps: {
  sql: SqlDriver;
  versions: VersionRegistry;
  adminRole: string;
  seedAdminUser?: { username: string; password: string };
  hooks?: HookRegistry;
  permissionsCache?: PermissionsCacheConfig & { now?: () => number };
}): AuthSystem {
  const { sql, versions, adminRole, seedAdminUser, hooks } = deps;

  const cacheMaxBytes = deps.permissionsCache?.maxBytes ?? 256 * 1024;
  const cacheTtlMs = deps.permissionsCache?.ttlMs ?? 60_000;
  const cacheNow = deps.permissionsCache?.now;
  const permissionsCache = new ByteLru<RoleAccess>({
    maxBytes: cacheMaxBytes,
    ttlMs: cacheTtlMs,
    ...(cacheNow !== undefined ? { now: cacheNow } : {}),
  });

  async function roleExists(name: string): Promise<boolean> {
    const rows = await sql.all<Row>('SELECT 1 AS ok FROM _cms_roles WHERE name = ? LIMIT 1', [
      name,
    ]);
    return rows.length > 0;
  }

  async function ensureRoleExists(name: string): Promise<void> {
    if (!(await roleExists(name))) {
      throw validation(`unknown role: ${name}`);
    }
  }

  async function migrate(): Promise<void> {
    await ensureSchema(sql, [SYSTEM_ROLES_SPEC, SYSTEM_USERS_SPEC]);

    const statements: SqlStatement[] = [
      {
        sql: 'INSERT OR IGNORE INTO _cms_roles (name, panel_access, table_permissions, folder_permissions) VALUES (?, 0, NULL, NULL)',
        params: [''],
      },
      {
        sql: 'INSERT OR IGNORE INTO _cms_roles (name, panel_access, table_permissions, folder_permissions) VALUES (?, 1, ?, ?)',
        params: [adminRole, WILDCARD_PERMISSIONS_JSON, WILDCARD_PERMISSIONS_JSON],
      },
    ];

    if (seedAdminUser !== undefined) {
      validateSeedAdminUser(seedAdminUser);
      const countRows = await sql.all<{ n: number | string }>(
        'SELECT count(*) AS n FROM _cms_users',
      );
      const count = Number(countRows[0]?.n ?? 0);
      if (count === 0) {
        const passwordHash = await hashPassword(seedAdminUser.password);
        statements.push({
          sql: 'INSERT OR IGNORE INTO _cms_users (username, email, password_hash, role) VALUES (?, NULL, ?, ?)',
          params: [seedAdminUser.username, passwordHash, adminRole],
        });
      }
    }

    await sql.batch(statements);
    versions.bump('_cms_roles');
    versions.bump('_cms_users');
  }

  async function getRole(name: string): Promise<RoleRow | null> {
    const rows = await sql.all<Row>(
      'SELECT name, panel_access, table_permissions, folder_permissions FROM _cms_roles WHERE name = ?',
      [name],
    );
    const row = rows[0];
    if (row === undefined) return null;
    const parsed = parseRolePermissions({
      tablePermissions: row.table_permissions,
      folderPermissions: row.folder_permissions,
    });
    return {
      name: String(row.name),
      panel: Number(row.panel_access) === 1,
      tablePermissions: parsed.tables,
      folderPermissions: parsed.folders,
    };
  }

  async function accessFor(role: string): Promise<RoleAccess> {
    const key = `p|v1|${versions.get('_cms_roles')}|${role}`;
    const cached = permissionsCache.get(key);
    if (cached !== undefined) return structuredClone(cached);

    let access: RoleAccess;
    const rows = await sql.all<Row>(
      'SELECT panel_access, table_permissions, folder_permissions FROM _cms_roles WHERE name = ?',
      [role],
    );
    const row = rows[0];
    if (row === undefined) {
      access = { panel: false, permissions: emptyPermissions() };
    } else {
      access = {
        panel: Number(row.panel_access) === 1,
        permissions: parseRolePermissions({
          tablePermissions: row.table_permissions,
          folderPermissions: row.folder_permissions,
        }),
      };
    }
    permissionsCache.set(key, access);
    return structuredClone(access);
  }

  async function permissionsFor(role: string): Promise<RolePermissions> {
    return (await accessFor(role)).permissions;
  }

  async function verifyLogin(identifier: string, password: string): Promise<UserRow | null> {
    if (typeof identifier !== 'string' || typeof password !== 'string') return null;
    const rows = await sql.all<Row>(
      'SELECT username, email, role, created_at, password_hash FROM _cms_users WHERE username = ? OR email = ?',
      [identifier, identifier],
    );
    const row = rows[0];
    if (row === undefined) return null;
    const storedHash = row.password_hash;
    if (typeof storedHash !== 'string') return null;
    const valid = await verifyPassword(password, storedHash);
    if (!valid) return null;
    return {
      username: String(row.username),
      email: row.email === null || row.email === undefined ? null : String(row.email),
      role: row.role === null || row.role === undefined ? '' : String(row.role),
      createdAt: String(row.created_at ?? ''),
    };
  }

  async function login(
    identifier: string,
    password: string,
    ctx: CallCtx,
  ): Promise<{ user: UserRow; role: string }> {
    const input: HookEventInput<'auth.login'> = { identifier };
    const base = {
      caller: ctx.caller,
      ...(ctx.request !== undefined ? { request: ctx.request } : {}),
    };
    return runHookEvent(
      hooks,
      ctx.skipHooks,
      'auth.login',
      base,
      input,
      async (finalInput) => {
        const user = await verifyLogin(finalInput.identifier, password);
        if (user === null) {
          throw new HttpError(401, 'UNAUTHENTICATED', 'Invalid credentials');
        }
        return { user, role: user.role };
      },
    );
  }

  async function changePassword(
    username: string,
    currentPassword: string,
    newPassword: string,
    ctx: CallCtx,
  ): Promise<void> {
    const input: HookEventInput<'auth.password'> = { username, newPassword };
    const base = {
      caller: ctx.caller,
      ...(ctx.request !== undefined ? { request: ctx.request } : {}),
    };
    await runHookEvent(
      hooks,
      ctx.skipHooks,
      'auth.password',
      base,
      input,
      async (finalInput) => {
        const rows = await sql.all<Row>(
          'SELECT password_hash FROM _cms_users WHERE username = ?',
          [finalInput.username],
        );
        const row = rows[0];
        if (row === undefined) throw notFound(`user not found: ${finalInput.username}`);

        if (typeof finalInput.newPassword !== 'string' || finalInput.newPassword.length < 8) {
          throw validation('new password must be at least 8 characters');
        }

        const storedHash = typeof row.password_hash === 'string' ? row.password_hash : '';
        const valid =
          typeof currentPassword === 'string' &&
          storedHash.length > 0 &&
          (await verifyPassword(currentPassword, storedHash));
        if (!valid) throw forbidden('current password is incorrect');

        const newHash = await hashPassword(finalInput.newPassword);
        await sql.run('UPDATE _cms_users SET password_hash = ? WHERE username = ?', [
          newHash,
          finalInput.username,
        ]);
        versions.bump('_cms_users');
      },
    );
  }

  return {
    migrate,
    getRole,
    accessFor,
    permissionsFor,
    verifyLogin,
    login,
    changePassword,
  };
}
