import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_ACTIONS,
  NEW_ROLE_ROUTE,
  PUBLIC_ROLE_LABEL,
  PUBLIC_ROLE_OPTION_LABEL,
  addFolderRow,
  addTableRow,
  availableTableKeys,
  buildUserInput,
  canTogglePanelAccess,
  confirmPasswordError,
  decodeRoleParam,
  effectivePanelAccess,
  emailError,
  encodeRoleParam,
  folderPrefixError,
  folderRowsFromPermissions,
  hasPermissionRow,
  initialUserForm,
  isFullWildcardPermissions,
  isFullWildcardRole,
  isPublicRole,
  isValidRoleName,
  isValidUsername,
  matrixToPermissions,
  normalizeActions,
  passwordError,
  permissionSummary,
  removePermissionRow,
  roleDeleteAllowed,
  roleDisplayName,
  roleNameError,
  roleRoutePath,
  roleSelectOptions,
  roleToPermissions,
  rowsToPermissionMap,
  tableKeyError,
  tableRowsFromPermissions,
  toggleAction,
  toggleRowAction,
  usernameError,
  validateUserForm,
} from '../src/panel/lib/rbac.ts';
import { rolePath } from '../src/panel/lib/api.ts';
import type { Action, RolePermissions, RoleRow, UserRow } from '../src/types.ts';

function role(overrides: Partial<RoleRow> = {}): RoleRow {
  return {
    name: 'editor',
    panel: true,
    tablePermissions: {},
    folderPermissions: {},
    ...overrides,
  };
}

function user(overrides: Partial<UserRow> = {}): UserRow {
  return {
    username: 'alice',
    email: 'alice@example.com',
    role: 'editor',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

test('rbac: role param encode/decode pairs with api.rolePath', () => {
  assert.equal(decodeRoleParam('~'), '');
  assert.equal(decodeRoleParam('editor'), 'editor');
  assert.equal(decodeRoleParam('a b'), 'a b');
  assert.equal(encodeRoleParam(''), '~');
  assert.equal(encodeRoleParam('editor'), 'editor');
  assert.equal(encodeRoleParam('a b'), 'a%20b');
  for (const name of ['', 'editor', 'a b', 'ops/admin']) {
    assert.equal(rolePath(name), encodeRoleParam(name));
    // Route params arrive URI-decoded (router decodes the path segment).
    const param = encodeRoleParam(name);
    const routed = param === '~' ? '~' : decodeURIComponent(param);
    assert.equal(decodeRoleParam(routed), name);
  }
  assert.equal(roleRoutePath(''), '/rbac/roles/~');
  assert.equal(roleRoutePath('ed itor'), '/rbac/roles/ed%20itor');
  assert.equal(NEW_ROLE_ROUTE, '/rbac/roles?new=1');
});

test('rbac: role name validation and display', () => {
  assert.equal(isPublicRole(''), true);
  assert.equal(isPublicRole('editor'), false);
  assert.equal(isValidRoleName(''), true);
  assert.equal(isValidRoleName('editor'), true);
  assert.equal(isValidRoleName('ops.user-1_x'), true);
  assert.equal(isValidRoleName('a'.repeat(64)), true);
  assert.equal(isValidRoleName('a'.repeat(65)), false);
  assert.equal(isValidRoleName('has space'), false);
  assert.equal(isValidRoleName('a/b'), false);
  assert.equal(isValidRoleName(''), true);
  // Mirrors the engine hooks: exact dot segments are rejected (the public
  // `''` stays valid for decode/display).
  assert.equal(isValidRoleName('.'), false);
  assert.equal(isValidRoleName('..'), false);
  assert.equal(isValidRoleName('a.b'), true);
  assert.equal(isValidRoleName('v1.0-rc_2'), true);
  assert.equal(isValidRoleName('...'), true);

  assert.equal(roleNameError(''), 'Role name is required.');
  assert.notEqual(roleNameError('has space'), null);
  assert.notEqual(roleNameError('a'.repeat(65)), null);
  assert.equal(roleNameError('.'), 'Role name cannot be "." or "..".');
  assert.equal(roleNameError('..'), 'Role name cannot be "." or "..".');
  assert.equal(roleNameError('editor'), null);
  assert.equal(roleNameError('ops.user-1_x'), null);

  assert.equal(roleDisplayName(''), PUBLIC_ROLE_LABEL);
  assert.equal(roleDisplayName(''), 'Public (anonymous)');
  assert.equal(roleDisplayName('editor'), 'editor');

  assert.equal(canTogglePanelAccess(''), false);
  assert.equal(canTogglePanelAccess('editor'), true);
  assert.equal(effectivePanelAccess('', true), false);
  assert.equal(effectivePanelAccess('editor', true), true);
  assert.equal(effectivePanelAccess('editor', false), false);
});

test('rbac: action normalization and toggling', () => {
  assert.deepEqual(ALL_ACTIONS, ['read', 'write', 'delete']);
  assert.deepEqual(normalizeActions(['delete', 'read']), ['read', 'delete']);
  assert.deepEqual(normalizeActions(['write', 'write', 'read'] as Action[]), ['read', 'write']);
  assert.deepEqual(normalizeActions([]), []);
  assert.deepEqual(normalizeActions(null), []);
  assert.deepEqual(normalizeActions(undefined), []);
  assert.deepEqual(normalizeActions(['bogus', 'read'] as unknown as Action[]), ['read']);

  assert.deepEqual(toggleAction([], 'write'), ['write']);
  assert.deepEqual(toggleAction(['write'], 'read'), ['read', 'write']);
  assert.deepEqual(toggleAction(['read', 'write'], 'write'), ['read']);
  assert.deepEqual(toggleAction(['delete'], 'delete'), []);
  assert.deepEqual(toggleAction(['read'], 'bogus' as Action), ['read']);
});

test('rbac: table rows preserve present keys, explicit deny, wildcard first, schema flags', () => {
  const tables: Record<string, Action[]> = {
    Posts: ['write', 'read', 'read'] as Action[],
    '*': ['read', 'write', 'delete'],
    Ghost: [],
  };
  const rows = tableRowsFromPermissions(tables, ['posts', 'users', 'posts']);
  assert.deepEqual(
    rows.map((row) => row.key),
    ['*', 'Posts', 'Ghost'],
  );
  assert.equal(rows[0]!.wildcard, true);
  assert.equal(rows[0]!.explicitDeny, false);
  assert.equal(rows[0]!.inSchema, false);
  assert.deepEqual(rows[0]!.actions, ['read', 'write', 'delete']);
  assert.equal(rows[1]!.inSchema, true);
  assert.deepEqual(rows[1]!.actions, ['read', 'write']);
  assert.equal(rows[1]!.explicitDeny, false);
  assert.equal(rows[2]!.inSchema, false);
  assert.deepEqual(rows[2]!.actions, []);
  assert.equal(rows[2]!.explicitDeny, true);
});

test('rbac: absent key is distinct from explicit empty array', () => {
  const rows = tableRowsFromPermissions({ posts: [] }, ['posts', 'users']);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.key, 'posts');
  assert.equal(rows[0]!.explicitDeny, true);
  assert.equal(hasPermissionRow(rows, 'users'), false);
  assert.equal(hasPermissionRow(rows, 'POSTS', { caseInsensitive: true }), true);
  const map = rowsToPermissionMap(rows);
  assert.equal(Object.hasOwn(map, 'posts'), true);
  assert.equal(Object.hasOwn(map, 'users'), false);
  assert.deepEqual(map.posts, []);
});

test('rbac: folder rows preserve order, wildcard first, explicit deny', () => {
  const rows = folderRowsFromPermissions({
    'media/public/': ['read'],
    '*': ['read', 'write', 'delete'],
    'media/': [],
  });
  assert.deepEqual(
    rows.map((row) => row.key),
    ['*', 'media/public/', 'media/'],
  );
  assert.equal(rows[0]!.wildcard, true);
  assert.equal(rows[1]!.actions[0], 'read');
  assert.equal(rows[2]!.explicitDeny, true);
});

test('rbac: add/remove/toggle table rows', () => {
  let rows = tableRowsFromPermissions({ posts: ['read'] }, ['posts', 'users']);
  rows = addTableRow(rows, 'users', ['posts', 'users']);
  assert.deepEqual(
    rows.map((row) => row.key),
    ['posts', 'users'],
  );
  assert.deepEqual(rows[1]!.actions, []);
  assert.equal(rows[1]!.explicitDeny, true);
  assert.equal(rows[1]!.inSchema, true);

  // Duplicate (case-insensitive) is ignored.
  rows = addTableRow(rows, 'POSTS', ['posts', 'users']);
  assert.equal(rows.length, 2);

  // Wildcard added first.
  rows = addTableRow(rows, '*', ['posts', 'users']);
  assert.deepEqual(
    rows.map((row) => row.key),
    ['*', 'posts', 'users'],
  );
  assert.equal(rows[0]!.wildcard, true);
  assert.equal(rows[0]!.inSchema, false);
  rows = addTableRow(rows, '*', ['posts', 'users']);
  assert.equal(rows.length, 3);

  rows = toggleRowAction(rows, 'users', 'delete', { caseInsensitive: true });
  assert.deepEqual(rows[2]!.actions, ['delete']);
  assert.equal(rows[2]!.explicitDeny, false);
  rows = toggleRowAction(rows, 'USERS', 'read', { caseInsensitive: true });
  assert.deepEqual(rows[2]!.actions, ['read', 'delete']);
  rows = toggleRowAction(rows, 'users', 'read');
  rows = toggleRowAction(rows, 'users', 'delete');
  assert.deepEqual(rows[2]!.actions, []);
  assert.equal(rows[2]!.explicitDeny, true);

  rows = removePermissionRow(rows, 'users');
  assert.deepEqual(
    rows.map((row) => row.key),
    ['*', 'posts'],
  );
});

test('rbac: add/remove/toggle folder rows (case-sensitive)', () => {
  let rows = addFolderRow([], 'media/');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.explicitDeny, true);
  rows = addFolderRow(rows, 'media/');
  assert.equal(rows.length, 1);
  // Different case is a distinct folder prefix.
  rows = addFolderRow(rows, 'Media/');
  assert.equal(rows.length, 2);
  rows = addFolderRow(rows, '*');
  assert.deepEqual(
    rows.map((row) => row.key),
    ['*', 'media/', 'Media/'],
  );
  rows = toggleRowAction(rows, 'media/', 'write');
  assert.deepEqual(rows[1]!.actions, ['write']);
  rows = toggleRowAction(rows, 'Media/', 'read');
  assert.deepEqual(rows[1]!.actions, ['write']);
  rows = removePermissionRow(rows, 'Media/');
  assert.deepEqual(
    rows.map((row) => row.key),
    ['*', 'media/'],
  );
});

test('rbac: available table keys = wildcard + visible schema tables not present', () => {
  const rows = tableRowsFromPermissions({ posts: ['read'], '*': ['read'] }, ['posts']);
  const available = availableTableKeys(['posts', 'users', 'users', 'Posts', 'orders'], rows);
  assert.deepEqual(available, ['users', 'orders']);

  const noWildcard = tableRowsFromPermissions({ posts: ['read'] }, ['posts']);
  assert.deepEqual(availableTableKeys(['posts', 'users'], noWildcard), ['*', 'users']);
  assert.deepEqual(availableTableKeys([], []), ['*']);
  assert.deepEqual(availableTableKeys(['users'], tableRowsFromPermissions({ '*': [] })), ['users']);
});

test('rbac: table key validation', () => {
  assert.equal(tableKeyError('*'), null);
  assert.equal(tableKeyError('posts'), null);
  assert.equal(tableKeyError('Posts_2026'), null);
  assert.equal(tableKeyError('_cms_roles'), null);
  assert.equal(tableKeyError('a'.repeat(63)), null);
  assert.notEqual(tableKeyError(''), null);
  assert.notEqual(tableKeyError('   '), null);
  assert.notEqual(tableKeyError(' posts'), null);
  assert.notEqual(tableKeyError('1posts'), null);
  assert.notEqual(tableKeyError('post-s'), null);
  assert.notEqual(tableKeyError('post s'), null);
  assert.notEqual(tableKeyError('a'.repeat(64)), null);
  assert.notEqual(tableKeyError('a/b'), null);
});

test('rbac: folder prefix validation', () => {
  assert.equal(folderPrefixError('*'), null);
  assert.equal(folderPrefixError('media'), null);
  assert.equal(folderPrefixError('media/'), null);
  assert.equal(folderPrefixError('media/public/'), null);
  assert.equal(folderPrefixError('has space/'), null);
  assert.notEqual(folderPrefixError(''), null);
  assert.notEqual(folderPrefixError('   '), null);
  assert.notEqual(folderPrefixError('media/\u0000'), null);
  assert.notEqual(folderPrefixError('a\nb/'), null);
  assert.notEqual(folderPrefixError('x\u007f'), null);
});

test('rbac: matrixToPermissions round-trip preserves explicit deny and omits absent keys', () => {
  const original: RolePermissions = {
    tables: {
      '*': ['read', 'write', 'delete'],
      Posts: ['read'],
      Drafts: [],
    },
    folders: {
      '*': ['read'],
      'media/': [],
      'media/public/': ['read', 'write'],
    },
  };
  const tableRows = tableRowsFromPermissions(original.tables, ['posts', 'users']);
  const folderRows = folderRowsFromPermissions(original.folders);
  const rebuilt = matrixToPermissions(tableRows, folderRows);
  assert.deepEqual(rebuilt, original);
  assert.equal(Object.hasOwn(rebuilt.tables, 'users'), false);
  assert.deepEqual(rebuilt.tables.Drafts, []);

  // Normalizes action order/duplicates on save.
  const messyRows = tableRowsFromPermissions({
    posts: ['delete', 'read', 'read'] as Action[],
  }, ['posts']);
  assert.deepEqual(matrixToPermissions(messyRows, []), {
    tables: { posts: ['read', 'delete'] },
    folders: {},
  });

  // Removing a row omits the key.
  const removed = matrixToPermissions(removePermissionRow(tableRows, 'Drafts'), folderRows);
  assert.equal(Object.hasOwn(removed.tables, 'Drafts'), false);
  assert.deepEqual(removed.tables.posts ?? removed.tables.Posts, ['read']);
});

test('rbac: round-trip handles prototype-ish keys safely', () => {
  const tables = JSON.parse('{"__proto__":["read"],"constructor":[]}') as Record<string, Action[]>;
  const rows = tableRowsFromPermissions(tables);
  const map = rowsToPermissionMap(rows);
  assert.equal(Object.hasOwn(map, '__proto__'), true);
  assert.equal(Object.hasOwn(map, 'constructor'), true);
  assert.deepEqual(map['__proto__'], ['read']);
  assert.deepEqual(map.constructor, []);
});

test('rbac: full wildcard detection and delete visibility', () => {
  const all: Action[] = ['read', 'write', 'delete'];
  const full = role({
    name: 'admin',
    tablePermissions: { '*': all },
    folderPermissions: { '*': all },
  });
  assert.equal(isFullWildcardRole(full), true);
  assert.equal(isFullWildcardPermissions(roleToPermissions(full)), true);
  assert.equal(roleDeleteAllowed(full), false);

  const publicFull = role({
    name: '',
    tablePermissions: { '*': all },
    folderPermissions: { '*': all },
  });
  assert.equal(roleDeleteAllowed(publicFull), false);

  const publicEmpty = role({ name: '', tablePermissions: {}, folderPermissions: {} });
  assert.equal(roleDeleteAllowed(publicEmpty), false);

  const partialTables = role({
    name: 'admin',
    tablePermissions: { '*': ['read', 'write'] },
    folderPermissions: { '*': all },
  });
  assert.equal(isFullWildcardRole(partialTables), false);
  assert.equal(roleDeleteAllowed(partialTables), true);

  const partialFolders = role({
    name: 'admin',
    tablePermissions: { '*': all },
    folderPermissions: { '*': ['read'] },
  });
  assert.equal(isFullWildcardRole(partialFolders), false);

  const emptyFolders = role({ name: 'editor' });
  assert.equal(isFullWildcardRole(emptyFolders), false);
  assert.equal(roleDeleteAllowed(emptyFolders), true);
});

test('rbac: permissionSummary counts and text', () => {
  const empty = permissionSummary({ tables: {}, folders: {} });
  assert.equal(empty.text, 'no permissions');
  assert.equal(empty.tableCount, 0);
  assert.equal(empty.folderCount, 0);
  assert.equal(empty.wildcardTables, false);
  assert.equal(empty.wildcardFolders, false);

  const full = permissionSummary({
    tables: { '*': ['read', 'write', 'delete'] },
    folders: { '*': ['read', 'write', 'delete'] },
  });
  assert.equal(full.wildcardTables, true);
  assert.equal(full.wildcardFolders, true);
  assert.deepEqual(full.wildcardTableActions, ['read', 'write', 'delete']);
  assert.equal(full.tableCount, 0);
  assert.equal(full.folderCount, 0);
  assert.match(full.text, /\* tables: read, write, delete/);
  assert.match(full.text, /\* folders: read, write, delete/);

  const mixed = permissionSummary({
    tables: { '*': ['read'], posts: ['read'], drafts: [] },
    folders: { '*': [], 'media/': ['read', 'write'] },
  });
  assert.equal(mixed.tableCount, 2);
  assert.equal(mixed.tableDenyCount, 1);
  assert.equal(mixed.folderCount, 1);
  assert.equal(mixed.folderDenyCount, 0);
  assert.equal(mixed.wildcardTables, true);
  assert.equal(mixed.wildcardFolders, true);
  assert.deepEqual(mixed.wildcardFolderActions, []);
  assert.match(mixed.text, /2 tables \(1 deny\)/);
  assert.match(mixed.text, /1 folder prefix/);
  assert.match(mixed.text, /\* folders: none/);

  const single = permissionSummary({
    tables: { posts: ['read'] },
    folders: { 'media/': [] },
  });
  assert.equal(single.tableCount, 1);
  assert.equal(single.folderCount, 1);
  assert.equal(single.folderDenyCount, 1);
  assert.match(single.text, /1 table(?!s)/);
  assert.match(single.text, /1 folder prefix \(1 deny\)/);
  assert.equal(single.wildcardTables, false);
});

test('rbac: user form initial state', () => {
  assert.deepEqual(initialUserForm('create'), {
    username: '',
    email: '',
    role: '',
    password: '',
    confirmPassword: '',
  });
  assert.deepEqual(initialUserForm('edit', user({ email: null, role: '' })), {
    username: 'alice',
    email: '',
    role: '',
    password: '',
    confirmPassword: '',
  });
  assert.deepEqual(initialUserForm('edit', user()), {
    username: 'alice',
    email: 'alice@example.com',
    role: 'editor',
    password: '',
    confirmPassword: '',
  });
  // create ignores a provided user row
  assert.equal(initialUserForm('create', user()).username, '');
});

test('rbac: user field validation', () => {
  assert.equal(usernameError('alice'), null);
  assert.equal(usernameError('a.b-c_1'), null);
  assert.notEqual(usernameError(''), null);
  assert.notEqual(usernameError('has space'), null);
  assert.notEqual(usernameError('a'.repeat(65)), null);
  assert.equal(usernameError('a'.repeat(64)), null);

  // Mirrors the engine hooks: exact dot segments are rejected.
  assert.equal(isValidUsername('alice'), true);
  assert.equal(isValidUsername('a.b-c_1'), true);
  assert.equal(isValidUsername('.'), false);
  assert.equal(isValidUsername('..'), false);
  assert.equal(isValidUsername('...'), true);
  assert.equal(isValidUsername(''), false);
  assert.equal(usernameError('.'), 'Username cannot be "." or "..".');
  assert.equal(usernameError('..'), 'Username cannot be "." or "..".');

  assert.equal(emailError(''), null);
  assert.equal(emailError('alice@example.com'), null);
  assert.notEqual(emailError('not-an-email'), null);
  assert.notEqual(emailError('a@b'), null);
  assert.notEqual(emailError('a b@c.com'), null);
  assert.notEqual(emailError('a@b.c '), null);

  assert.notEqual(passwordError('', 'create'), null);
  assert.notEqual(passwordError('short', 'create'), null);
  assert.equal(passwordError('12345678', 'create'), null);
  assert.equal(passwordError('', 'edit'), null);
  assert.notEqual(passwordError('short', 'edit'), null);
  assert.equal(passwordError('12345678', 'edit'), null);

  assert.notEqual(confirmPasswordError('12345678', '', 'create'), null);
  assert.notEqual(confirmPasswordError('12345678', '87654321', 'create'), null);
  assert.equal(confirmPasswordError('12345678', '12345678', 'create'), null);
  assert.equal(confirmPasswordError('', '', 'edit'), null);
  assert.equal(confirmPasswordError('', 'whatever', 'edit'), null);
  assert.notEqual(confirmPasswordError('newpass1', '', 'edit'), null);
  assert.notEqual(confirmPasswordError('newpass1', 'newpass2', 'edit'), null);
  assert.equal(confirmPasswordError('newpass1', 'newpass1', 'edit'), null);
});

test('rbac: validateUserForm collects errors per mode', () => {
  const createErrors = validateUserForm(initialUserForm('create'), 'create');
  assert.notEqual(createErrors.username, undefined);
  assert.notEqual(createErrors.password, undefined);
  assert.notEqual(createErrors.confirmPassword, undefined);
  assert.equal(createErrors.email, undefined);
  assert.equal(createErrors.role, undefined);

  const editErrors = validateUserForm(initialUserForm('edit', user()), 'edit');
  assert.deepEqual(editErrors, {});

  const badEdit = validateUserForm(
    { username: 'alice', email: 'bad', role: 'editor', password: 'short', confirmPassword: 'x' },
    'edit',
  );
  assert.notEqual(badEdit.email, undefined);
  assert.notEqual(badEdit.password, undefined);
  assert.notEqual(badEdit.confirmPassword, undefined);
  assert.equal(badEdit.username, undefined);
});

test('rbac: buildUserInput create payload', () => {
  const emptyEmail = buildUserInput(
    {
      username: 'bob',
      email: '',
      role: '',
      password: 'password1',
      confirmPassword: 'password1',
    },
    'create',
  );
  assert.equal(emptyEmail.ok, true);
  assert.deepEqual(emptyEmail.errors, {});
  assert.deepEqual(emptyEmail.input, {
    username: 'bob',
    role: '',
    password: 'password1',
  });
  assert.equal(Object.hasOwn(emptyEmail.input, 'email'), false);

  const withEmail = buildUserInput(
    {
      username: 'bob',
      email: 'bob@example.com',
      role: 'editor',
      password: 'password1',
      confirmPassword: 'password1',
    },
    'create',
  );
  assert.equal(withEmail.ok, true);
  assert.deepEqual(withEmail.input, {
    username: 'bob',
    email: 'bob@example.com',
    role: 'editor',
    password: 'password1',
  });

  const invalid = buildUserInput(
    {
      username: '',
      email: 'nope',
      role: 'editor',
      password: 'short',
      confirmPassword: 'mismatch',
    },
    'create',
  );
  assert.equal(invalid.ok, false);
  assert.notEqual(invalid.errors.username, undefined);
  assert.notEqual(invalid.errors.email, undefined);
  assert.notEqual(invalid.errors.password, undefined);
  assert.notEqual(invalid.errors.confirmPassword, undefined);

  for (const username of ['.', '..']) {
    const dotted = buildUserInput(
      {
        username,
        email: '',
        role: '',
        password: 'password1',
        confirmPassword: 'password1',
      },
      'create',
    );
    assert.equal(dotted.ok, false);
    assert.equal(dotted.errors.username, 'Username cannot be "." or "..".');
  }
});

test('rbac: buildUserInput edit payload', () => {
  const unchanged = buildUserInput(initialUserForm('edit', user()), 'edit');
  assert.equal(unchanged.ok, true);
  assert.deepEqual(unchanged.input, {
    email: 'alice@example.com',
    role: 'editor',
  });
  assert.equal(Object.hasOwn(unchanged.input, 'password'), false);
  assert.equal(Object.hasOwn(unchanged.input, 'username'), false);

  const cleared = buildUserInput(
    { username: 'alice', email: '', role: '', password: '', confirmPassword: '' },
    'edit',
  );
  assert.equal(cleared.ok, true);
  assert.deepEqual(cleared.input, { email: '', role: '' });

  const withPassword = buildUserInput(
    {
      username: 'alice',
      email: 'new@example.com',
      role: 'admin',
      password: 'newpass123',
      confirmPassword: 'newpass123',
    },
    'edit',
  );
  assert.equal(withPassword.ok, true);
  assert.deepEqual(withPassword.input, {
    email: 'new@example.com',
    role: 'admin',
    password: 'newpass123',
  });

  const mismatch = buildUserInput(
    {
      username: 'alice',
      email: 'alice@example.com',
      role: 'editor',
      password: 'newpass123',
      confirmPassword: 'otherpass',
    },
    'edit',
  );
  assert.equal(mismatch.ok, false);
  assert.notEqual(mismatch.errors.confirmPassword, undefined);
});

test('rbac: roleSelectOptions includes public first and unknown current role', () => {
  const options = roleSelectOptions(['editor', 'admin', ''], '');
  assert.deepEqual(
    options.map((option) => option.value),
    ['', 'admin', 'editor'],
  );
  assert.equal(options[0]!.label, PUBLIC_ROLE_OPTION_LABEL);
  assert.equal(options[0]!.label, 'Public (no role)');
  assert.equal(options[1]!.label, 'admin');

  const withUnknown = roleSelectOptions(['editor', 'editor'], 'legacy');
  assert.deepEqual(
    withUnknown.map((option) => option.value),
    ['', 'editor', 'legacy'],
  );
  assert.equal(new Set(withUnknown.map((option) => option.value)).size, withUnknown.length);

  const fallbackPublic = roleSelectOptions([], '');
  assert.deepEqual(fallbackPublic, [{ value: '', label: PUBLIC_ROLE_OPTION_LABEL }]);
});
