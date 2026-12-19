// Capability helpers for the panel. Uses the exact shared server permission
// semantics from core/permissions.ts so client-side gating matches the server.
import {
  anyTablePermission,
  canFolder,
  canTable,
  isAnonymous,
} from '../../core/permissions.ts';
import type { Action, RolePermissions, SessionInfo } from '../../types.ts';

export { anyTablePermission, canFolder, canTable, isAnonymous };

export type NavSection = 'tables' | 'files' | 'rbac';

/** The explicit per-role panel access flag is required to render the panel shell. */
export function canAccessPanel(
  session: Pick<SessionInfo, 'panel'> | null | undefined,
): boolean {
  return session !== null && session !== undefined && session.panel === true;
}

/** True when the wildcard table entry grants `action`. */
export function hasWildcardTable(perms: RolePermissions, action: Action): boolean {
  const actions = perms.tables['*'];
  return Array.isArray(actions) && actions.includes(action);
}

/** True when any table rule (including wildcard) grants `action`. */
export function canAnyTable(perms: RolePermissions, action: Action): boolean {
  if (hasWildcardTable(perms, action)) return true;
  for (const key of Object.keys(perms.tables)) {
    if (key === '*') continue;
    const actions = perms.tables[key];
    if (Array.isArray(actions) && actions.includes(action)) return true;
  }
  return false;
}

export function canReadTable(perms: RolePermissions, table: string): boolean {
  return canTable(perms, table, 'read');
}

export function canWriteTable(perms: RolePermissions, table: string): boolean {
  return canTable(perms, table, 'write');
}

export function canDeleteTable(perms: RolePermissions, table: string): boolean {
  return canTable(perms, table, 'delete');
}

/**
 * True when any folder rule (including "*") grants `action`.
 * Defaults to "read" (the capability matrix gates the Files nav on any folder read).
 */
export function canAnyFolder(perms: RolePermissions, action: Action = 'read'): boolean {
  const folders = perms.folders;
  for (const key of Object.keys(folders)) {
    const actions = folders[key];
    if (Array.isArray(actions) && actions.includes(action)) return true;
  }
  return false;
}

export function canReadFolder(perms: RolePermissions, key: string): boolean {
  return canFolder(perms, key, 'read');
}

export function canWriteFolder(perms: RolePermissions, key: string): boolean {
  return canFolder(perms, key, 'write');
}

export function canDeleteFolder(perms: RolePermissions, key: string): boolean {
  return canFolder(perms, key, 'delete');
}

/**
 * True when the role can read `_cms_roles` (explicit or wildcard).
 * The RBAC roles API requires `read` on `_cms_roles` for list/get/pk; a
 * write-only or delete-only role cannot load the list or editors, so the
 * panel hides the RBAC roles nav/screen unless read is granted. (The API
 * itself remains directly usable for writes/deletes when the caller knows
 * the role name; the UI requires read to show the screens.)
 */
export function hasAnyRolePerm(perms: RolePermissions): boolean {
  return canTable(perms, '_cms_roles', 'read');
}

/**
 * True when the role can read `_cms_users` (explicit or wildcard).
 * Same read requirement as roles: list/get/pk on `_cms_users` need `read`.
 */
export function hasAnyUserPerm(perms: RolePermissions): boolean {
  return canTable(perms, '_cms_users', 'read');
}

/** True when the RBAC roles screen/nav should be available (read on `_cms_roles`). */
export function canViewRoles(perms: RolePermissions): boolean {
  return hasAnyRolePerm(perms);
}

/** True when the RBAC users screen/nav should be available (read on `_cms_users`). */
export function canViewUsers(perms: RolePermissions): boolean {
  return hasAnyUserPerm(perms);
}

/**
 * Nav sections visible to a panel session, filtered by capability:
 * - tables: any readable table (explicit or wildcard)
 * - files: any readable folder rule (explicit or wildcard)
 * - rbac: read permission on _cms_roles or _cms_users (required by the
 *   RBAC list/editor GET endpoints)
 * Sessions without panel access see no sections.
 */
export function visibleNav(session: SessionInfo | null | undefined): NavSection[] {
  if (session === null || session === undefined || session.panel !== true) return [];
  const perms = session.permissions;
  const nav: NavSection[] = [];
  if (canAnyTable(perms, 'read')) nav.push('tables');
  if (canAnyFolder(perms, 'read')) nav.push('files');
  if (canViewRoles(perms) || canViewUsers(perms)) nav.push('rbac');
  return nav;
}
