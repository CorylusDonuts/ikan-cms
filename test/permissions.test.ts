import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../src/errors.ts';
import {
  ALL_ACTIONS,
  anyTablePermission,
  canFolder,
  canTable,
  denied,
  isAnonymous,
  parseRolePermissions,
} from '../src/core/permissions.ts';
import type { Action, Caller, RolePermissions } from '../src/types.ts';

function perms(tables: Record<string, Action[]> = {}, folders: Record<string, Action[]> = {}): RolePermissions {
  return { tables, folders };
}

function caller(username: string | null, system: boolean, permissions: RolePermissions = perms()): Caller {
  return { username, role: username ?? '', system, permissions };
}

test('ALL_ACTIONS is the frozen action set', () => {
  assert.deepEqual(ALL_ACTIONS, ['read', 'write', 'delete']);
});

test('parseRolePermissions: null/undefined/missing/malformed inputs fail closed', () => {
  assert.deepEqual(parseRolePermissions({}), { tables: {}, folders: {} });
  assert.deepEqual(
    parseRolePermissions({ tablePermissions: null, folderPermissions: undefined }),
    { tables: {}, folders: {} },
  );
  assert.deepEqual(
    parseRolePermissions({ tablePermissions: '{not json', folderPermissions: 'not json either' }),
    { tables: {}, folders: {} },
  );
  assert.deepEqual(
    parseRolePermissions({ tablePermissions: '', folderPermissions: '   ' }),
    { tables: {}, folders: {} },
  );
  // Non-object JSON results are rejected.
  for (const value of ['null', '[]', '[["read"]]', '"posts"', '42', 'true']) {
    assert.deepEqual(
      parseRolePermissions({ tablePermissions: value, folderPermissions: value }),
      { tables: {}, folders: {} },
      `expected ${value} to fail closed`,
    );
  }
  // Non-object runtime values fail closed too.
  assert.deepEqual(
    parseRolePermissions({ tablePermissions: 42, folderPermissions: true }),
    { tables: {}, folders: {} },
  );
  assert.deepEqual(
    parseRolePermissions({ tablePermissions: ['read'], folderPermissions: null }),
    { tables: {}, folders: {} },
  );
  // Runtime-null/malformed outer input never throws.
  assert.deepEqual(
    parseRolePermissions(null as unknown as { tablePermissions?: unknown }),
    { tables: {}, folders: {} },
  );
});

test('parseRolePermissions: accepts JSON strings and already-parsed objects', () => {
  const fromJson = parseRolePermissions({
    tablePermissions: '{ "posts": ["read", "write"], "*": ["read"] }',
    folderPermissions: '{ "media/public/": ["read"], "media/": ["read", "write", "delete"], "*": ["read"] }',
  });
  assert.deepEqual(fromJson, {
    tables: { posts: ['read', 'write'], '*': ['read'] },
    folders: {
      'media/public/': ['read'],
      'media/': ['read', 'write', 'delete'],
      '*': ['read'],
    },
  });

  const fromObjects = parseRolePermissions({
    tablePermissions: { posts: ['read', 'write'], '*': ['read'] },
    folderPermissions: {
      'media/public/': ['read'],
      'media/': ['read', 'write', 'delete'],
      '*': ['read'],
    },
  });
  assert.deepEqual(fromObjects, fromJson);
});

test('parseRolePermissions: drops unknown/non-string actions, removes duplicates, ignores non-arrays', () => {
  const parsed = parseRolePermissions({
    tablePermissions: {
      posts: ['read', 'read', 'write', 'bogus', 'read', 'delete', 42, null, { read: true }],
      order: ['write', 'read', 'write'],
      empty: ['nope', 1, false],
      notArrayString: 'read',
      notArrayObject: { read: true },
      notArrayNull: null,
      '*': ['delete', 'delete'],
    },
    folderPermissions: {
      'media/': ['write', 'write', 'admin', 'delete'],
      list: ['read'],
    },
  });

  assert.deepEqual(parsed, {
    tables: {
      posts: ['read', 'write', 'delete'],
      order: ['write', 'read'],
      // An array with no known actions is kept as an empty list (fail-closed
      // for exact-key lookups); non-arrays are ignored entirely.
      empty: [],
      '*': ['delete'],
    },
    folders: {
      'media/': ['write', 'delete'],
      list: ['read'],
    },
  });
});

test('parseRolePermissions: handles prototype-like keys without polluting prototypes', () => {
  const parsed = parseRolePermissions({
    tablePermissions: '{"__proto__":["read"],"constructor":["write"],"toString":["delete"]}',
  });
  assert.deepEqual(Object.keys(parsed.tables).sort(), ['__proto__', 'constructor', 'toString']);
  assert.deepEqual(parsed.tables['__proto__'], ['read']);
  assert.equal(Object.getPrototypeOf(parsed.tables), Object.prototype);
  assert.equal(({} as Record<string, unknown>)['read'], undefined);
});

test('canTable: exact match then "*" fallback, no admin bypass', () => {
  const p = perms({
    posts: ['read', 'write'],
    '*': ['read'],
  });

  assert.equal(canTable(p, 'posts', 'read'), true);
  assert.equal(canTable(p, 'posts', 'write'), true);
  assert.equal(canTable(p, 'posts', 'delete'), false);

  // No exact entry: falls back to '*'.
  assert.equal(canTable(p, 'pages', 'read'), true);
  assert.equal(canTable(p, 'pages', 'write'), false);
  assert.equal(canTable(p, 'pages', 'delete'), false);

  const empty = perms();
  assert.equal(canTable(empty, 'posts', 'read'), false);
  assert.equal(canTable(empty, '_cms_users', 'read'), false);
});

test('canTable: exact entry shadows "*" even when it is empty or narrower', () => {
  const p = perms({
    '*': ['read', 'write', 'delete'],
    locked: ['read'],
    blocked: [],
  });
  assert.equal(canTable(p, 'locked', 'read'), true);
  assert.equal(canTable(p, 'locked', 'write'), false);
  assert.equal(canTable(p, 'locked', 'delete'), false);
  assert.equal(canTable(p, 'blocked', 'read'), false);
  assert.equal(canTable(p, 'blocked', 'write'), false);
  assert.equal(canTable(p, 'other', 'write'), true);
});

test('canTable: "*" includes system tables; admin is only "*" with all actions', () => {
  const admin = perms({ '*': ['read', 'write', 'delete'] });
  for (const table of ['posts', '_cms_users', '_cms_roles', '_cms_anything']) {
    for (const action of ALL_ACTIONS) {
      assert.equal(canTable(admin, table, action), true);
    }
  }

  // No implicit admin bypass by role name or system table status.
  const readOnly = perms({ '*': ['read'] });
  assert.equal(canTable(readOnly, '_cms_users', 'read'), true);
  assert.equal(canTable(readOnly, '_cms_users', 'write'), false);
  assert.equal(canTable(readOnly, '_cms_roles', 'delete'), false);

  const namedAdmin = perms({ posts: ['read', 'write', 'delete'] });
  assert.equal(canTable(namedAdmin, '_cms_users', 'read'), false);
});

test('canTable: ignores inherited object properties', () => {
  const p = perms({});
  assert.equal(canTable(p, 'toString', 'read'), false);
  assert.equal(canTable(p, 'constructor', 'read'), false);
  assert.equal(canTable(p, '__proto__', 'read'), false);

  const wildcard = perms({ '*': ['read'] });
  assert.equal(canTable(wildcard, 'toString', 'read'), true);
  assert.equal(canTable(wildcard, 'toString', 'write'), false);
});

test('canTable: table matching is case-insensitive (SQLite identifiers)', () => {
  const p = perms({
    '*': ['read', 'write', 'delete'],
    secrets: [],
    Posts: ['read'],
  });

  // Explicit deny shadows '*' regardless of casing.
  for (const name of ['secrets', 'SECRETS', 'Secrets', 'sEcReTs']) {
    assert.equal(canTable(p, name, 'read'), false, `${name} read`);
    assert.equal(canTable(p, name, 'write'), false, `${name} write`);
    assert.equal(canTable(p, name, 'delete'), false, `${name} delete`);
    assert.equal(anyTablePermission(p, name), false, `${name} any`);
  }

  // Capitalized rule grants any casing of the table.
  for (const name of ['posts', 'Posts', 'POSTS']) {
    assert.equal(canTable(p, name, 'read'), true, `${name} read`);
    assert.equal(canTable(p, name, 'write'), false, `${name} write`);
    assert.equal(anyTablePermission(p, name), true, `${name} any`);
  }

  // Exact-case key still wins.
  const exact = perms({ posts: ['read'], POSTS: ['write'] });
  assert.equal(canTable(exact, 'posts', 'read'), true);
  assert.equal(canTable(exact, 'posts', 'write'), false);
  assert.equal(canTable(exact, 'POSTS', 'write'), true);
  assert.equal(canTable(exact, 'POSTS', 'read'), false);

  // Mixed-case duplicate keys without an exact match union their actions.
  const mixed = perms({ Posts: ['read'], POSTS: ['write'] });
  assert.equal(canTable(mixed, 'posts', 'read'), true);
  assert.equal(canTable(mixed, 'posts', 'write'), true);
  assert.equal(canTable(mixed, 'posts', 'delete'), false);
  assert.equal(anyTablePermission(mixed, 'posts'), true);

  // Wildcard-only matches every casing, including system tables.
  const star = perms({ '*': ['read'] });
  for (const name of ['posts', 'POSTS', 'Posts', '_CMS_USERS', '_cms_users']) {
    assert.equal(canTable(star, name, 'read'), true, `${name} read`);
    assert.equal(canTable(star, name, 'write'), false, `${name} write`);
  }

  // Prototype-like keys stay inherited-safe under case-insensitive matching.
  const empty = perms({});
  assert.equal(canTable(empty, 'TOSTRING', 'read'), false);
  assert.equal(canTable(empty, 'Constructor', 'read'), false);
  const proto = perms(Object.fromEntries([['toString', ['read']]]) as Record<string, Action[]>);
  assert.equal(canTable(proto, 'tostring', 'read'), true);
  assert.equal(canTable(proto, 'valueOf', 'read'), false);
});

test('canFolder: "*" matches all keys and actions; prefix match otherwise', () => {
  const star = perms({}, { '*': ['read'] });
  assert.equal(canFolder(star, 'any/file.txt', 'read'), true);
  assert.equal(canFolder(star, '', 'read'), true);
  assert.equal(canFolder(star, 'media/', 'read'), true);
  assert.equal(canFolder(star, 'any/file.txt', 'write'), false);
  assert.equal(canFolder(star, 'any/file.txt', 'delete'), false);

  const p = perms({}, { 'media/': ['read', 'write'] });
  assert.equal(canFolder(p, 'media/a.png', 'read'), true);
  assert.equal(canFolder(p, 'media/a.png', 'write'), true);
  assert.equal(canFolder(p, 'media/sub/a.png', 'read'), true);
  assert.equal(canFolder(p, 'media/', 'read'), true);
  assert.equal(canFolder(p, 'media/a.png', 'delete'), false);
  assert.equal(canFolder(p, 'media2/a.png', 'read'), false);
  assert.equal(canFolder(p, 'other/media/a.png', 'read'), false);
  assert.equal(canFolder(p, 'media', 'read'), false);
  assert.equal(canFolder(p, '', 'read'), false);
});

test('canFolder: longest matching prefix wins (both grants and denials)', () => {
  const p = perms({}, {
    '*': ['read'],
    'media/': ['read', 'write'],
    'media/public/': ['read'],
    'media/private/': ['write'],
  });

  // Longest for media/public/x is media/public/ => read allowed, write denied.
  assert.equal(canFolder(p, 'media/public/x.txt', 'read'), true);
  assert.equal(canFolder(p, 'media/public/x.txt', 'write'), false);
  assert.equal(canFolder(p, 'media/public/deep/x.txt', 'write'), false);

  // Longest for media/private/x is media/private/ => write allowed, read denied
  // even though both '*' and 'media/' grant read.
  assert.equal(canFolder(p, 'media/private/x.txt', 'write'), true);
  assert.equal(canFolder(p, 'media/private/x.txt', 'read'), false);
  assert.equal(canFolder(p, 'media/private/x.txt', 'delete'), false);

  // media/other/x matches only media/ (longer than '*') => read+write.
  assert.equal(canFolder(p, 'media/other/x.txt', 'read'), true);
  assert.equal(canFolder(p, 'media/other/x.txt', 'write'), true);
  assert.equal(canFolder(p, 'media/other/x.txt', 'delete'), false);

  // Unrelated key falls back to '*'.
  assert.equal(canFolder(p, 'docs/x.txt', 'read'), true);
  assert.equal(canFolder(p, 'docs/x.txt', 'write'), false);
});

test('canFolder: specific prefix overrides "*" for actions too', () => {
  const p = perms({}, {
    '*': ['read', 'write', 'delete'],
    'readonly/': ['read'],
    'blocked/': [],
  });
  assert.equal(canFolder(p, 'readonly/a.txt', 'read'), true);
  assert.equal(canFolder(p, 'readonly/a.txt', 'write'), false);
  assert.equal(canFolder(p, 'readonly/a.txt', 'delete'), false);
  assert.equal(canFolder(p, 'blocked/a.txt', 'read'), false);
  assert.equal(canFolder(p, 'blocked/a.txt', 'write'), false);
  assert.equal(canFolder(p, 'elsewhere/a.txt', 'delete'), true);
});

test('canFolder: no match is false; admin via "*" only', () => {
  const none = perms({}, {});
  assert.equal(canFolder(none, 'media/a.txt', 'read'), false);
  assert.equal(canFolder(none, '', 'read'), false);

  const admin = perms({}, { '*': ['read', 'write', 'delete'] });
  for (const action of ALL_ACTIONS) {
    assert.equal(canFolder(admin, 'anything/at/all', action), true);
    assert.equal(canFolder(admin, '', action), true);
  }

  // Folder rules are independent of table '*' permissions.
  const tablesOnly = perms({ '*': ['read', 'write', 'delete'] }, {});
  assert.equal(canFolder(tablesOnly, 'media/a.txt', 'read'), false);
});

test('canFolder: literal startsWith contract (prefixes are compared as strings)', () => {
  // Normalized folder prefixes end with '/', so sibling names like media2/
  // do not match media/.
  const boundary = perms({}, { 'media/': ['read'] });
  assert.equal(canFolder(boundary, 'media2/a.txt', 'read'), false);
  assert.equal(canFolder(boundary, 'media/a.txt', 'read'), true);

  // Prefixes are compared literally with startsWith and longest wins, even
  // if a role stores a prefix without a trailing slash.
  const partial = perms({}, { 'media/': ['read'], 'media/pub': ['write'] });
  assert.equal(canFolder(partial, 'media/public/a.txt', 'write'), true);
  assert.equal(canFolder(partial, 'media/public/a.txt', 'read'), false);
});

test('anyTablePermission checks read/write/delete', () => {
  assert.equal(anyTablePermission(perms(), 'posts'), false);
  assert.equal(anyTablePermission(perms({ posts: [] }), 'posts'), false);
  assert.equal(anyTablePermission(perms({ posts: ['read'] }), 'posts'), true);
  assert.equal(anyTablePermission(perms({ posts: ['write'] }), 'posts'), true);
  assert.equal(anyTablePermission(perms({ posts: ['delete'] }), 'posts'), true);
  assert.equal(anyTablePermission(perms({ '*': ['read'] }), 'other'), true);
  assert.equal(anyTablePermission(perms({ '*': [] }), 'other'), false);
  // Exact key shadows '*'.
  assert.equal(anyTablePermission(perms({ '*': ['read', 'write', 'delete'], posts: [] }), 'posts'), false);
});

test('anyTablePermission: case-insensitive explicit deny shadows wildcard', () => {
  const p = perms({ '*': ['read', 'write', 'delete'], SECRETS: [] });
  assert.equal(anyTablePermission(p, 'secrets'), false);
  assert.equal(anyTablePermission(p, 'Secrets'), false);
  assert.equal(anyTablePermission(p, 'other'), true);
  assert.equal(anyTablePermission(perms({ '*': ['read'], Posts: ['read'] }), 'POSTS'), true);
});

test('isAnonymous: username null and not system', () => {
  assert.equal(isAnonymous(caller(null, false)), true);
  assert.equal(isAnonymous(caller(null, true)), false);
  assert.equal(isAnonymous(caller('alice', false)), false);
  assert.equal(isAnonymous(caller('alice', true)), false);
  assert.equal(
    isAnonymous({ username: null, role: 'public', system: false, permissions: perms() }),
    true,
  );
});

test('denied: 401 for anonymous, 403 otherwise', () => {
  const anonErr = denied(caller(null, false));
  assert.ok(anonErr instanceof HttpError);
  assert.equal(anonErr.status, 401);
  assert.equal(anonErr.code, 'UNAUTHENTICATED');
  assert.equal(anonErr.message, 'Authentication required');

  // System caller with null username is authenticated, so 403.
  const systemErr = denied(caller(null, true));
  assert.ok(systemErr instanceof HttpError);
  assert.equal(systemErr.status, 403);
  assert.equal(systemErr.code, 'FORBIDDEN');
  assert.equal(systemErr.message, 'Permission denied');

  const userErr = denied(caller('alice', false));
  assert.ok(userErr instanceof HttpError);
  assert.equal(userErr.status, 403);
  assert.equal(userErr.code, 'FORBIDDEN');
  assert.equal(userErr.message, 'Permission denied');

  // Fresh error instances per call.
  assert.notEqual(denied(caller(null, false)), anonErr);
});
