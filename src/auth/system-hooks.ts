// Built-in hooks protecting the system tables under /items. See PLAN.md §4.7.

import { HttpError } from '../errors.ts';
import type {
  Action,
  AfterReadCtx,
  AfterWriteCtx,
  BeforeQueryCtx,
  Hooks,
  Row,
  SqlDriver,
} from '../types.ts';
import { parseRolePermissions } from '../core/permissions.ts';
import { collectColumns } from '../core/query/validate.ts';
import { hashPassword } from './password.ts';

export const HIDDEN_COLUMNS: Record<string, string[]> = {
  _cms_users: ['password_hash'],
};

const USERNAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROLE_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

const PUBLIC_COLUMNS = ['username', 'email', 'role', 'created_at'];

function validation(message: string): HttpError {
  return new HttpError(400, 'VALIDATION', message);
}

// Role names and usernames are URL path segments in /items/:table/:pk; reject
// exact dot segments so they can never collide with relative-path handling.
function isDotSegment(value: string): boolean {
  return value === '.' || value === '..';
}

function validateRoleName(rawName: unknown): string {
  if (
    typeof rawName !== 'string' ||
    (rawName !== '' && (!ROLE_NAME_RE.test(rawName) || isDotSegment(rawName)))
  ) {
    throw validation('invalid role name');
  }
  return rawName;
}

function conflict(message: string): HttpError {
  return new HttpError(409, 'CONFLICT', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findKey(values: Record<string, unknown>, lower: string): string | undefined {
  for (const key of Object.keys(values)) {
    if (key.toLowerCase() === lower) return key;
  }
  return undefined;
}

function setValueCanonical(
  values: Record<string, unknown>,
  canonical: string,
  value: unknown,
): void {
  const existing = findKey(values, canonical);
  if (existing !== undefined && existing !== canonical) delete values[existing];
  values[canonical] = value;
}

function canonicalizePermissionValue(value: unknown, kind: 'table' | 'folder'): string | null {
  if (value === null) return null;

  let source: unknown;
  if (typeof value === 'string') {
    try {
      source = JSON.parse(value);
    } catch {
      throw validation('permissions: invalid JSON');
    }
    if (!isRecord(source)) {
      throw validation('permissions: must be a JSON object');
    }
  } else if (isRecord(value)) {
    source = value;
  } else {
    throw validation('permissions: must be an object, JSON string, or null');
  }

  const parsed =
    kind === 'table'
      ? parseRolePermissions({ tablePermissions: source, folderPermissions: null }).tables
      : parseRolePermissions({ tablePermissions: null, folderPermissions: source }).folders;
  return JSON.stringify(parsed);
}

function canonicalizePermissionColumn(
  values: Record<string, unknown>,
  column: 'table_permissions' | 'folder_permissions',
): void {
  const key = findKey(values, column);
  if (key === undefined) return;
  const raw = values[key];
  if (raw === undefined) return;
  const kind = column === 'table_permissions' ? 'table' : 'folder';
  values[key] = canonicalizePermissionValue(raw, kind);
}

function canonicalizePanelAccessValue(value: unknown): 0 | 1 {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') {
    if (value === 0) return 0;
    if (value === 1) return 1;
  } else if (typeof value === 'string') {
    if (value === '0') return 0;
    if (value === '1') return 1;
  }
  throw validation('panel_access must be 0, 1, or a boolean');
}

function canonicalizePanelAccessColumn(values: Record<string, unknown>): number | undefined {
  const key = findKey(values, 'panel_access');
  if (key === undefined) return undefined;
  const canonical = canonicalizePanelAccessValue(values[key]);
  setValueCanonical(values, 'panel_access', canonical);
  return canonical;
}

export function createSystemHooks(deps: {
  sql: SqlDriver;
  adminRole: string;
  hooks?: Hooks;
}): Hooks {
  const { sql, adminRole, hooks } = deps;

  async function roleExists(name: string): Promise<boolean> {
    const rows = await sql.all<Row>('SELECT 1 AS ok FROM _cms_roles WHERE name = ? LIMIT 1', [
      name,
    ]);
    return rows.length > 0;
  }

  async function requireRole(name: string): Promise<void> {
    if (!(await roleExists(name))) {
      throw validation(`unknown role: ${name}`);
    }
  }

  async function beforeUsers(ctx: BeforeQueryCtx): Promise<void> {
    if (ctx.action === 'select') {
      const query = ctx.query;
      if (query === null || query === undefined) return;

      if (Array.isArray(query.select)) {
        for (const column of query.select) {
          if (typeof column === 'string' && column.toLowerCase() === 'password_hash') {
            throw validation('password_hash is not selectable');
          }
        }
      }
      if (Array.isArray(query.sort)) {
        for (const item of query.sort) {
          if (
            item !== null &&
            typeof item === 'object' &&
            typeof item.column === 'string' &&
            item.column.toLowerCase() === 'password_hash'
          ) {
            throw validation('password_hash is not sortable');
          }
        }
      }
      if (query.filter !== null && query.filter !== undefined) {
        for (const column of collectColumns(query.filter)) {
          if (column.toLowerCase() === 'password_hash') {
            throw validation('password_hash is not filterable');
          }
        }
      }

      if (query.select === null) {
        query.select = [...PUBLIC_COLUMNS];
      }
      return;
    }

    if (ctx.action === 'insert' || ctx.action === 'update') {
      const values = ctx.values;
      if (values === null || values === undefined) {
        if (ctx.action === 'insert') throw validation('values are required');
        return;
      }
      if (!isRecord(values)) throw validation('values must be an object');

      // Never accept a pre-hashed password column from clients.
      for (const key of Object.keys(values)) {
        if (key.toLowerCase() === 'password_hash') {
          throw validation('password_hash is not writable');
        }
      }

      // Virtual `password` column: validate, then hash into password_hash.
      const passwordKeys = Object.keys(values).filter(
        (key) => key.toLowerCase() === 'password',
      );
      let passwordToHash: string | undefined;
      for (const key of passwordKeys) {
        const raw = values[key];
        if (typeof raw !== 'string' || raw.length < 8) {
          throw validation('password must be a string of at least 8 characters');
        }
        if (passwordToHash === undefined) {
          passwordToHash = raw;
        } else if (passwordToHash !== raw) {
          throw validation('duplicate password columns');
        }
      }

      // Username: required on insert, validated whenever present.
      const usernameKey = findKey(values, 'username');
      let username: string | undefined;
      if (usernameKey !== undefined) {
        const raw = values[usernameKey];
        if (typeof raw !== 'string' || !USERNAME_RE.test(raw) || isDotSegment(raw)) {
          throw validation('invalid username');
        }
        username = raw;
      }
      if (ctx.action === 'insert' && username === undefined) {
        throw validation('username is required');
      }

      // Email: null or a valid address; empty string is normalized to null.
      const emailKey = findKey(values, 'email');
      let email: string | null | undefined;
      if (emailKey !== undefined) {
        const raw = values[emailKey];
        if (raw === undefined) {
          email = undefined;
        } else if (raw === null) {
          email = null;
        } else if (typeof raw === 'string') {
          if (raw === '') {
            values[emailKey] = null;
            email = null;
          } else if (EMAIL_RE.test(raw)) {
            email = raw;
          } else {
            throw validation('invalid email');
          }
        } else {
          throw validation('invalid email');
        }
      }

      // Role: if present must be an existing role; inserts default to public.
      const roleKey = findKey(values, 'role');
      let role: string | undefined;
      if (roleKey !== undefined) {
        const raw = values[roleKey];
        if (typeof raw !== 'string') throw validation('role must be a string');
        await requireRole(raw);
        role = raw;
      } else if (ctx.action === 'insert') {
        role = '';
        if (await roleExists('')) {
          setValueCanonical(values, 'role', '');
        }
      }

      if (passwordToHash !== undefined) {
        const hash = await hashPassword(passwordToHash);
        for (const key of passwordKeys) delete values[key];
        values.password_hash = hash;
      }

      if (ctx.action === 'insert' && hooks?.onCreateUser !== undefined) {
        const userForHook = {
          username: username!,
          email: email === undefined ? null : email,
          role: role ?? '',
        };
        const result = await hooks.onCreateUser({ user: userForHook, request: ctx.request });
        if (result !== null && result !== undefined && typeof result === 'object') {
          const override = (result as { role?: unknown }).role;
          if (override !== undefined) {
            if (typeof override !== 'string') {
              throw validation('onCreateUser: role must be a string');
            }
            await requireRole(override);
            role = override;
            setValueCanonical(values, 'role', role);
          }
        }
      }
      return;
    }
  }

  async function beforeRoles(ctx: BeforeQueryCtx): Promise<void> {
    if (ctx.action === 'insert') {
      const values = ctx.values;
      if (values === null || values === undefined || !isRecord(values)) {
        throw validation('values are required');
      }
      const nameKey = findKey(values, 'name');
      const rawName = nameKey === undefined ? undefined : values[nameKey];
      const roleName = validateRoleName(rawName);
      canonicalizePermissionColumn(values, 'table_permissions');
      canonicalizePermissionColumn(values, 'folder_permissions');
      const panel = canonicalizePanelAccessColumn(values);
      if (roleName === '' && panel === 1) {
        throw validation('public role cannot have panel access');
      }
      return;
    }

    if (ctx.action === 'update') {
      const values = ctx.values;
      if (values === null || values === undefined) return;
      if (!isRecord(values)) throw validation('values must be an object');
      if (typeof ctx.pk === 'string' && isDotSegment(ctx.pk)) {
        throw validation('invalid role name');
      }
      const nameKey = findKey(values, 'name');
      let targetName = ctx.pk;
      if (nameKey !== undefined) {
        targetName = validateRoleName(values[nameKey]);
      }
      canonicalizePermissionColumn(values, 'table_permissions');
      canonicalizePermissionColumn(values, 'folder_permissions');
      const panel = canonicalizePanelAccessColumn(values);
      if ((ctx.pk === '' || targetName === '') && panel === 1) {
        throw validation('public role cannot have panel access');
      }
      return;
    }

    if (ctx.action === 'delete') {
      const pk = ctx.pk;
      if (typeof pk === 'string' && isDotSegment(pk)) {
        throw validation('invalid role name');
      }
      if (pk === '' || pk === adminRole) {
        throw conflict('cannot delete a built-in role');
      }
      const rows = await sql.all<Row>(
        'SELECT 1 AS ok FROM _cms_users WHERE role = ? LIMIT 1',
        [pk],
      );
      if (rows.length > 0) {
        throw conflict('role is in use by users');
      }
    }
  }

  async function beforeQuery(ctx: BeforeQueryCtx): Promise<void> {
    const table = ctx.table.toLowerCase();
    if (table === '_cms_users') {
      await beforeUsers(ctx);
    } else if (table === '_cms_roles') {
      await beforeRoles(ctx);
    }
  }

  async function afterRead(ctx: AfterReadCtx): Promise<void> {
    if (ctx.table.toLowerCase() !== '_cms_users') return;
    for (const row of ctx.rows) {
      if (!isRecord(row)) continue;
      delete row.password_hash;
    }
    return;
  }

  async function afterWrite(ctx: AfterWriteCtx): Promise<Row | null | void> {
    if (ctx.table.toLowerCase() !== '_cms_users') return ctx.result;
    if (ctx.result === null) return null;
    if (isRecord(ctx.result)) {
      delete ctx.result.password_hash;
    }
    return ctx.result;
  }

  return { beforeQuery, afterRead, afterWrite };
}
