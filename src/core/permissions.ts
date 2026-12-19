// RBAC permission parsing and checks. See PLAN.md §4.6.
import { HttpError } from '../errors.ts';
import type { Action, Caller, RolePermissions } from '../types.ts';

export const ALL_ACTIONS: Action[] = ['read', 'write', 'delete'];

const ALL_ACTION_SET = new Set<string>(ALL_ACTIONS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Tolerantly parse one permission map from a role's stored column.
 *
 * Accepts either an already-parsed object or a JSON string; null, undefined,
 * malformed JSON, arrays, and other non-objects yield an empty map. Values
 * must be arrays; non-array entries are ignored, unknown/non-string actions
 * are dropped, and duplicates are removed while preserving first-seen order.
 */
function parsePermissionMap(value: unknown): Record<string, Action[]> {
  let parsed: unknown = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return {};
    }
  }
  if (!isRecord(parsed)) return {};

  const entries: [string, Action[]][] = [];
  for (const key of Object.keys(parsed)) {
    const rawActions = parsed[key];
    if (!Array.isArray(rawActions)) continue;
    const actions: Action[] = [];
    const seen = new Set<Action>();
    for (const rawAction of rawActions) {
      if (typeof rawAction !== 'string' || !ALL_ACTION_SET.has(rawAction)) continue;
      const action = rawAction as Action;
      if (seen.has(action)) continue;
      seen.add(action);
      actions.push(action);
    }
    entries.push([key, actions]);
  }
  // Object.fromEntries defines own data properties (safe for keys like "__proto__").
  return Object.fromEntries(entries) as Record<string, Action[]>;
}

export function parseRolePermissions(input: {
  tablePermissions?: unknown;
  folderPermissions?: unknown;
}): RolePermissions {
  const source = isRecord(input) ? input : {};
  return {
    tables: parsePermissionMap(source.tablePermissions),
    folders: parsePermissionMap(source.folderPermissions),
  };
}

function hasAction(actions: Action[] | undefined, action: Action): boolean {
  return Array.isArray(actions) && actions.includes(action);
}

/**
 * Check a table permission. Table-name matching is case-insensitive (SQLite
 * identifiers): an exact-case entry wins; otherwise every non-'*' key that
 * matches the table case-insensitively contributes its actions (a matching
 * key shadows '*' even when its list is empty); only when no specific key
 * matches does the '*' entry apply. There is no admin bypass: the permission
 * map is the whole truth, and '*' also covers system tables such as
 * `_cms_users`.
 */
export function canTable(p: RolePermissions, table: string, action: Action): boolean {
  const tables = p.tables;
  if (Object.hasOwn(tables, table)) {
    return hasAction(tables[table], action);
  }
  const lower = table.toLowerCase();
  const matched: Action[] = [];
  let found = false;
  for (const key of Object.keys(tables)) {
    if (key === '*') continue;
    if (key.toLowerCase() !== lower) continue;
    found = true;
    const actions = tables[key];
    if (Array.isArray(actions)) matched.push(...actions);
  }
  if (found) return hasAction(matched, action);
  return Object.hasOwn(tables, '*') ? hasAction(tables['*'], action) : false;
}

/**
 * Check a folder permission. '*' matches every key; otherwise a folder rule
 * matches when `key.startsWith(prefix)`, and the longest matching prefix
 * wins. A more specific prefix overrides a broader one (including '*'),
 * whether it grants or withholds the action. No match yields false.
 */
export function canFolder(p: RolePermissions, key: string, action: Action): boolean {
  const folders = p.folders;
  let matched: Action[] | undefined;
  let matchedLength = -1;

  if (Object.hasOwn(folders, '*')) {
    matched = folders['*'];
    matchedLength = 0;
  }
  for (const prefix of Object.keys(folders)) {
    if (prefix === '*') continue;
    if (!key.startsWith(prefix)) continue;
    if (prefix.length > matchedLength) {
      matched = folders[prefix];
      matchedLength = prefix.length;
    }
  }
  return hasAction(matched, action);
}

export function anyTablePermission(p: RolePermissions, table: string): boolean {
  return (
    canTable(p, table, 'read') ||
    canTable(p, table, 'write') ||
    canTable(p, table, 'delete')
  );
}

export function isAnonymous(c: Caller): boolean {
  return c.username === null && !c.system;
}

export function denied(c: Caller): HttpError {
  if (isAnonymous(c)) {
    return new HttpError(401, 'UNAUTHENTICATED', 'Authentication required');
  }
  return new HttpError(403, 'FORBIDDEN', 'Permission denied');
}
