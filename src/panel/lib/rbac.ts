// Pure RBAC role/user helpers for the admin panel (no runes, node-testable).
//
// Covers role-name route param encoding/decoding, role name/key validation,
// permission-matrix row models (explicit-deny semantics), rows <-> JSON map
// conversion, wildcard/full-admin detection, summaries, and user form state /
// validation / payload building.
import { decodeRoleName, encodeRoleName } from './router.ts';
import type { Action, RolePermissions, RoleRow, UserRow } from '../../types.ts';
import type { UserInput } from './api.ts';

export const ALL_ACTIONS: readonly Action[] = ['read', 'write', 'delete'];

export const ROLE_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
export const USERNAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Matches the engine's SQLite identifier rule for table names (max 63 chars).
// System tables (`_cms_*`) are valid identifiers. `*` is the wildcard key.
export const TABLE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

export const PUBLIC_ROLE_LABEL = 'Public (anonymous)';
export const PUBLIC_ROLE_OPTION_LABEL = 'Public (no role)';

// ---- Role names / route params

/** Decode a `/rbac/roles/:name` route param ("~" is the public role ""). */
export function decodeRoleParam(param: string): string {
  return decodeRoleName(param);
}

/** Encode a role name for path/API use ("~" for the public role ""). */
export function encodeRoleParam(name: string): string {
  return encodeRoleName(name);
}

/** Panel route path for a role editor (`/rbac/roles/<encoded>`). */
export function roleRoutePath(name: string): string {
  return `/rbac/roles/${encodeRoleParam(name)}`;
}

/** Panel route path for the role-creation editor. */
export const NEW_ROLE_ROUTE = '/rbac/roles?new=1';

export function isPublicRole(name: string): boolean {
  return name === '';
}

/** True when `name` is exactly a dot segment (`.` or `..`) rejected by the engine hooks. */
function isDotSegment(name: string): boolean {
  return name === '.' || name === '..';
}

/**
 * True when `name` is `''` (public) or matches the role-name grammar.
 * Mirrors the engine hooks: `''` is the existing public role (allowed here so
 * decoding/display works), but `.` and `..` are rejected like the server does.
 */
export function isValidRoleName(name: string): boolean {
  if (typeof name !== 'string') return false;
  if (name === '') return true;
  if (isDotSegment(name)) return false;
  return ROLE_NAME_RE.test(name);
}

/** Validation error for a role name being created (the public `''` is rejected). */
export function roleNameError(name: string): string | null {
  if (name === '') return 'Role name is required.';
  if (isDotSegment(name)) return 'Role name cannot be "." or "..".';
  if (!ROLE_NAME_RE.test(name)) {
    return 'Role name must be 1–64 characters: letters, digits, "_", ".", or "-".';
  }
  return null;
}

export function roleDisplayName(name: string): string {
  return name === '' ? PUBLIC_ROLE_LABEL : name;
}

/** Panel access can never be enabled for the public role. */
export function canTogglePanelAccess(name: string): boolean {
  return name !== '';
}

/** Effective panel access value after enforcing the public-role rule. */
export function effectivePanelAccess(name: string, panel: boolean): boolean {
  return name === '' ? false : panel;
}

// ---- Actions

/** Canonicalize an action list: order read, write, delete. Drop duplicates and unknowns. */
export function normalizeActions(actions: readonly Action[] | null | undefined): Action[] {
  if (!Array.isArray(actions)) return [];
  const out: Action[] = [];
  for (const action of ALL_ACTIONS) {
    if (actions.includes(action)) out.push(action);
  }
  return out;
}

/** Toggle one action, returning a canonicalized action list (empty -> []). */
export function toggleAction(actions: readonly Action[], action: Action): Action[] {
  if (!ALL_ACTIONS.includes(action)) return normalizeActions(actions);
  const next = actions.includes(action)
    ? actions.filter((item) => item !== action)
    : [...actions, action];
  return normalizeActions(next);
}

// ---- Permission matrix rows

export type PermissionRow = {
  key: string;
  actions: Action[];
  /** True when the key is present with zero actions: saved as an explicit `[]` deny. */
  explicitDeny: boolean;
  wildcard: boolean;
};

export type TablePermissionRow = PermissionRow & {
  /** True when the key matches a table visible to the caller (case-insensitive). */
  inSchema: boolean;
};

function orderKeys(keys: string[]): string[] {
  // Hoist the wildcard key first. Preserve insertion order for the rest.
  const wildcard = keys.filter((key) => key === '*');
  const rest = keys.filter((key) => key !== '*');
  return [...wildcard, ...rest];
}

/**
 * Build table-matrix rows from a stored permission map. Only keys present in
 * the map become rows (absent keys are not shown). Present keys with empty
 * arrays are flagged `explicitDeny`.
 */
export function tableRowsFromPermissions(
  tables: Record<string, Action[]>,
  visibleTables: readonly string[] = [],
): TablePermissionRow[] {
  const visible = new Set(visibleTables.map((name) => name.toLowerCase()));
  const keys = orderKeys(Object.keys(tables));
  return keys.map((key) => {
    const actions = normalizeActions(tables[key]);
    return {
      key,
      actions,
      explicitDeny: actions.length === 0,
      wildcard: key === '*',
      inSchema: key !== '*' && visible.has(key.toLowerCase()),
    };
  });
}

/** Build folder-prefix rows from a stored permission map (case-sensitive keys). */
export function folderRowsFromPermissions(
  folders: Record<string, Action[]>,
): PermissionRow[] {
  const keys = orderKeys(Object.keys(folders));
  return keys.map((key) => {
    const actions = normalizeActions(folders[key]);
    return {
      key,
      actions,
      explicitDeny: actions.length === 0,
      wildcard: key === '*',
    };
  });
}

export function hasPermissionRow(
  rows: readonly PermissionRow[],
  key: string,
  opts: { caseInsensitive?: boolean } = {},
): boolean {
  const caseInsensitive = opts.caseInsensitive === true;
  const target = caseInsensitive ? key.toLowerCase() : key;
  return rows.some((row) => (caseInsensitive ? row.key.toLowerCase() : row.key) === target);
}

/**
 * Add an absent table row (empty actions -> explicit deny once saved). Table
 * key presence is case-insensitive because SQLite table matching is.
 */
export function addTableRow(
  rows: readonly TablePermissionRow[],
  key: string,
  visibleTables: readonly string[] = [],
): TablePermissionRow[] {
  if (hasPermissionRow(rows, key, { caseInsensitive: true })) return [...rows];
  const visible = new Set(visibleTables.map((name) => name.toLowerCase()));
  const row: TablePermissionRow = {
    key,
    actions: [],
    explicitDeny: true,
    wildcard: key === '*',
    inSchema: key !== '*' && visible.has(key.toLowerCase()),
  };
  return key === '*' ? [row, ...rows] : [...rows, row];
}

/** Add an absent folder-prefix row (prefixes are case-sensitive). */
export function addFolderRow(
  rows: readonly PermissionRow[],
  prefix: string,
): PermissionRow[] {
  if (hasPermissionRow(rows, prefix)) return [...rows];
  const row: PermissionRow = {
    key: prefix,
    actions: [],
    explicitDeny: true,
    wildcard: prefix === '*',
  };
  return prefix === '*' ? [row, ...rows] : [...rows, row];
}

/** Remove the row with the exact key. */
export function removePermissionRow<T extends PermissionRow>(
  rows: readonly T[],
  key: string,
): T[] {
  return rows.filter((row) => row.key !== key);
}

/** Toggle one action on the row matching `key`, preserving canonical ordering. */
export function toggleRowAction<T extends PermissionRow>(
  rows: readonly T[],
  key: string,
  action: Action,
  opts: { caseInsensitive?: boolean } = {},
): T[] {
  const caseInsensitive = opts.caseInsensitive === true;
  return rows.map((row) => {
    const match = caseInsensitive
      ? row.key.toLowerCase() === key.toLowerCase()
      : row.key === key;
    if (!match) return row;
    const actions = toggleAction(row.actions, action);
    return { ...row, actions, explicitDeny: actions.length === 0 };
  });
}

/**
 * Visible schema tables plus `*` that are not already present as rows.
 * Wildcard first (when absent), then schema order. Deduped case-insensitively.
 */
export function availableTableKeys(
  visibleTables: readonly string[],
  rows: readonly PermissionRow[],
): string[] {
  const present = new Set(rows.map((row) => row.key.toLowerCase()));
  const out: string[] = [];
  if (!present.has('*')) out.push('*');
  const seen = new Set<string>();
  for (const name of visibleTables) {
    const lower = name.toLowerCase();
    if (present.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    out.push(name);
  }
  return out;
}

// ---- Key validation

/** Validate a table permission key: `*` or a SQLite identifier (incl. `_cms_*`). */
export function tableKeyError(key: string): string | null {
  if (key.trim() === '') return 'Enter a table name.';
  if (key !== key.trim()) return 'Table name must not have leading or trailing spaces.';
  if (key === '*') return null;
  if (!TABLE_KEY_RE.test(key)) {
    return 'Table name must start with a letter or "_" and contain only letters, digits, and "_" (max 63 characters).';
  }
  return null;
}

/** Validate a folder prefix: non-empty, no control characters. `*` and trailing "/" allowed. */
export function folderPrefixError(prefix: string): string | null {
  if (prefix === '') return 'Enter a folder prefix.';
  if (prefix.trim() === '') return 'Folder prefix cannot be blank.';
  if (/[\u0000-\u001f\u007f]/.test(prefix)) {
    return 'Folder prefix cannot contain control characters.';
  }
  return null;
}

// ---- Rows <-> permission maps

/** Build the JSON-serializable map from rows, keeping explicit `[]` denies. */
export function rowsToPermissionMap(rows: readonly PermissionRow[]): Record<string, Action[]> {
  const entries: [string, Action[]][] = [];
  for (const row of rows) {
    entries.push([row.key, normalizeActions(row.actions)]);
  }
  return Object.fromEntries(entries) as Record<string, Action[]>;
}

/** Combine table and folder rows into a `RolePermissions` object for saving. */
export function matrixToPermissions(
  tables: readonly PermissionRow[],
  folders: readonly PermissionRow[],
): RolePermissions {
  return {
    tables: rowsToPermissionMap(tables),
    folders: rowsToPermissionMap(folders),
  };
}

export function roleToPermissions(role: RoleRow): RolePermissions {
  return { tables: role.tablePermissions, folders: role.folderPermissions };
}

// ---- Wildcard / admin detection & summaries

function hasAllActions(actions: readonly Action[] | undefined): boolean {
  return Array.isArray(actions) && ALL_ACTIONS.every((action) => actions.includes(action));
}

export function isFullWildcardPermissions(perms: RolePermissions): boolean {
  return hasAllActions(perms.tables['*']) && hasAllActions(perms.folders['*']);
}

/**
 * True when both table and folder wildcards grant read/write/delete. Used to
 * hide Delete for the likely configured `adminRole`. The server still enforces
 * the real built-in-role guard.
 */
export function isFullWildcardRole(
  role: Pick<RoleRow, 'tablePermissions' | 'folderPermissions'>,
): boolean {
  return isFullWildcardPermissions({
    tables: role.tablePermissions,
    folders: role.folderPermissions,
  });
}

/** Client-side delete visibility: hidden for public and likely-admin roles. */
export function roleDeleteAllowed(
  role: Pick<RoleRow, 'name' | 'tablePermissions' | 'folderPermissions'>,
): boolean {
  return role.name !== '' && !isFullWildcardRole(role);
}

export type PermissionSummary = {
  tableCount: number;
  tableDenyCount: number;
  folderCount: number;
  folderDenyCount: number;
  wildcardTables: boolean;
  wildcardFolders: boolean;
  wildcardTableActions: Action[];
  wildcardFolderActions: Action[];
  text: string;
};

function actionsLabel(actions: readonly Action[]): string {
  const normalized = normalizeActions(actions);
  return normalized.length === 0 ? 'none' : normalized.join(', ');
}

export function permissionSummary(perms: RolePermissions): PermissionSummary {
  const tableKeys = Object.keys(perms.tables);
  const folderKeys = Object.keys(perms.folders);
  const wildcardTables = Object.hasOwn(perms.tables, '*');
  const wildcardFolders = Object.hasOwn(perms.folders, '*');
  const wildcardTableActions = wildcardTables ? normalizeActions(perms.tables['*']) : [];
  const wildcardFolderActions = wildcardFolders ? normalizeActions(perms.folders['*']) : [];

  let tableCount = 0;
  let tableDenyCount = 0;
  for (const key of tableKeys) {
    if (key === '*') continue;
    tableCount++;
    if (normalizeActions(perms.tables[key]).length === 0) tableDenyCount++;
  }
  let folderCount = 0;
  let folderDenyCount = 0;
  for (const key of folderKeys) {
    if (key === '*') continue;
    folderCount++;
    if (normalizeActions(perms.folders[key]).length === 0) folderDenyCount++;
  }

  const parts: string[] = [];
  if (wildcardTables) parts.push(`* tables: ${actionsLabel(wildcardTableActions)}`);
  if (wildcardFolders) parts.push(`* folders: ${actionsLabel(wildcardFolderActions)}`);
  if (tableCount > 0) {
    const deny = tableDenyCount > 0 ? ` (${tableDenyCount} deny)` : '';
    parts.push(`${tableCount} table${tableCount === 1 ? '' : 's'}${deny}`);
  }
  if (folderCount > 0) {
    const deny = folderDenyCount > 0 ? ` (${folderDenyCount} deny)` : '';
    parts.push(`${folderCount} folder prefix${folderCount === 1 ? '' : 'es'}${deny}`);
  }
  if (parts.length === 0) parts.push('no permissions');

  return {
    tableCount,
    tableDenyCount,
    folderCount,
    folderDenyCount,
    wildcardTables,
    wildcardFolders,
    wildcardTableActions,
    wildcardFolderActions,
    text: parts.join(' · '),
  };
}

// ---- User form helpers

export type UserFormMode = 'create' | 'edit';

export type UserFormState = {
  username: string;
  email: string;
  role: string;
  password: string;
  confirmPassword: string;
};

export type UserFormField = keyof UserFormState;
export type UserFormErrors = Partial<Record<UserFormField, string>>;

export function initialUserForm(
  mode: UserFormMode,
  user: UserRow | null = null,
): UserFormState {
  if (mode === 'edit' && user !== null) {
    return {
      username: user.username,
      email: user.email ?? '',
      role: user.role,
      password: '',
      confirmPassword: '',
    };
  }
  return { username: '', email: '', role: '', password: '', confirmPassword: '' };
}

/** True when `username` matches the username grammar and is not `.`/`..`. */
export function isValidUsername(username: string): boolean {
  if (typeof username !== 'string') return false;
  if (isDotSegment(username)) return false;
  return USERNAME_RE.test(username);
}

export function usernameError(username: string): string | null {
  if (username === '') return 'Username is required.';
  if (isDotSegment(username)) return 'Username cannot be "." or "..".';
  if (!USERNAME_RE.test(username)) {
    return 'Username must be 1–64 characters: letters, digits, "_", ".", or "-".';
  }
  return null;
}

export function emailError(email: string): string | null {
  if (email === '') return null;
  if (!EMAIL_RE.test(email)) return 'Enter a valid email address.';
  return null;
}

export function passwordError(password: string, mode: UserFormMode): string | null {
  if (password === '') {
    return mode === 'create' ? 'Password is required.' : null;
  }
  if (password.length < 8) return 'Password must be at least 8 characters.';
  return null;
}

export function confirmPasswordError(
  password: string,
  confirmPassword: string,
  mode: UserFormMode,
): string | null {
  if (mode === 'edit' && password === '') return null;
  if (confirmPassword === '') return 'Confirm the password.';
  if (confirmPassword !== password) return 'Passwords do not match.';
  return null;
}

export function validateUserForm(
  state: UserFormState,
  mode: UserFormMode,
): UserFormErrors {
  const errors: UserFormErrors = {};
  if (mode === 'create') {
    const username = usernameError(state.username);
    if (username !== null) errors.username = username;
  }
  const email = emailError(state.email);
  if (email !== null) errors.email = email;
  const password = passwordError(state.password, mode);
  if (password !== null) errors.password = password;
  const confirm = confirmPasswordError(state.password, state.confirmPassword, mode);
  if (confirm !== null) errors.confirmPassword = confirm;
  return errors;
}

export type UserInputResult = {
  ok: boolean;
  input: UserInput;
  errors: UserFormErrors;
};

/**
 * Validate and build the `UserInput` payload for the api wrappers.
 * - create: username/role/password included. Email omitted when blank.
 * - edit: email always included (blank sends "" so the engine clears it to
 *   null). Role included. Password included only when non-empty.
 */
export function buildUserInput(state: UserFormState, mode: UserFormMode): UserInputResult {
  const errors = validateUserForm(state, mode);
  const ok = Object.keys(errors).length === 0;
  let input: UserInput;
  if (mode === 'create') {
    input = { username: state.username, role: state.role, password: state.password };
    if (state.email !== '') input.email = state.email;
  } else {
    input = { email: state.email, role: state.role };
    if (state.password !== '') input.password = state.password;
  }
  return { ok, input, errors };
}

export type RoleOption = { value: string; label: string };

/**
 * Role select options: Public (no role) (`''`) first, then every listed role
 * sorted by name. An unknown current role is added so editing preserves it.
 */
export function roleSelectOptions(
  roleNames: readonly string[],
  currentRole = '',
): RoleOption[] {
  const names = new Set<string>(['']);
  for (const name of roleNames) names.add(name);
  if (currentRole !== '') names.add(currentRole);
  const sorted = [...names].sort((a, b) => {
    if (a === '') return -1;
    if (b === '') return 1;
    return a.localeCompare(b);
  });
  return sorted.map((name) => ({
    value: name,
    label: name === '' ? PUBLIC_ROLE_OPTION_LABEL : name,
  }));
}
