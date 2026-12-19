import test from 'node:test';
import assert from 'node:assert/strict';
import {
  anyTablePermission,
  canAccessPanel,
  canAnyFolder,
  canAnyTable,
  canDeleteFolder,
  canDeleteTable,
  canFolder,
  canReadFolder,
  canReadTable,
  canTable,
  canViewRoles,
  canViewUsers,
  canWriteFolder,
  canWriteTable,
  hasAnyRolePerm,
  hasAnyUserPerm,
  hasWildcardTable,
  isAnonymous,
  visibleNav,
} from '../src/panel/lib/capabilities.ts';
import {
  anyTablePermission as coreAnyTablePermission,
  canFolder as coreCanFolder,
  canTable as coreCanTable,
  isAnonymous as coreIsAnonymous,
} from '../src/core/permissions.ts';
import type { Action, RolePermissions, SessionInfo } from '../src/types.ts';

function perms(overrides: Partial<RolePermissions> = {}): RolePermissions {
  return {
    tables: overrides.tables ?? {},
    folders: overrides.folders ?? {},
  };
}

function session(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    username: 'alice',
    role: 'editor',
    panel: true,
    permissions: perms(),
    ...overrides,
  };
}

test('capabilities: shared permission re-exports match core semantics', () => {
  assert.equal(canTable, coreCanTable);
  assert.equal(canFolder, coreCanFolder);
  assert.equal(anyTablePermission, coreAnyTablePermission);
  assert.equal(isAnonymous, coreIsAnonymous);
});

test('capabilities: canTable matrix with case-insensitivity, wildcard and explicit shadow', () => {
  const p = perms({
    tables: {
      '*': ['read', 'write'],
      Posts: ['read'],
      'posts_archive': [],
    },
  });
  assert.equal(canReadTable(p, 'posts'), true);
  assert.equal(canWriteTable(p, 'posts'), false);
  assert.equal(canDeleteTable(p, 'posts'), false);

  // A matching key shadows "*" even when its action list is empty.
  const shadowed = perms({ tables: { '*': ['read', 'write', 'delete'], 'Drafts': [] } });
  assert.equal(canTable(shadowed, 'drafts', 'read'), false);
  assert.equal(canTable(shadowed, 'DRAFTS', 'write'), false);
  // Exact-case entry wins.
  assert.equal(canTable(shadowed, 'Drafts', 'read'), false);
  // Capitalized wildcard key is not the wildcard.
  const notWildcard = perms({ tables: { '*': ['read'], Posts: ['delete'] } });
  assert.equal(canDeleteTable(notWildcard, 'posts'), true);
  assert.equal(canReadTable(notWildcard, 'other'), true);
  assert.equal(canReadTable(perms({ tables: { Posts: ['read'] } }), 'posts'), true);
  assert.equal(canReadTable(perms({ tables: { Posts: ['read'] } }), 'POSTS'), true);
  assert.equal(canReadTable(perms({ tables: { Posts: ['read'] } }), 'other'), false);
});

test('capabilities: canFolder longest-prefix and shadowing', () => {
  const p = perms({
    folders: {
      '*': ['read', 'write'],
      'media/': ['read'],
      'media/public/': [],
      'media/public/uploads/': ['read', 'write', 'delete'],
    },
  });
  assert.equal(canReadFolder(p, 'docs/a.txt'), true);
  assert.equal(canWriteFolder(p, 'docs/a.txt'), true);
  assert.equal(canDeleteFolder(p, 'docs/a.txt'), false);

  assert.equal(canReadFolder(p, 'media/a.txt'), true);
  assert.equal(canWriteFolder(p, 'media/a.txt'), false);

  // Specific empty list shadows broader grants.
  assert.equal(canReadFolder(p, 'media/public/x.txt'), false);
  assert.equal(canWriteFolder(p, 'media/public/x.txt'), false);

  // Longest prefix wins.
  assert.equal(canReadFolder(p, 'media/public/uploads/pic.png'), true);
  assert.equal(canWriteFolder(p, 'media/public/uploads/pic.png'), true);
  assert.equal(canDeleteFolder(p, 'media/public/uploads/pic.png'), true);

  const empty = perms();
  assert.equal(canFolder(empty, 'anything', 'read'), false);
});

test('capabilities: panel access flag', () => {
  assert.equal(canAccessPanel(null), false);
  assert.equal(canAccessPanel(undefined), false);
  assert.equal(canAccessPanel({ panel: false }), false);
  assert.equal(canAccessPanel({ panel: true }), true);
  assert.equal(canAccessPanel(session({ panel: true })), true);
  assert.equal(canAccessPanel(session({ panel: false })), false);
});

test('capabilities: wildcard and any-table helpers', () => {
  const p = perms({ tables: { '*': ['read', 'write'], Posts: ['delete'] } });
  assert.equal(hasWildcardTable(p, 'read'), true);
  assert.equal(hasWildcardTable(p, 'write'), true);
  assert.equal(hasWildcardTable(p, 'delete'), false);
  assert.equal(canAnyTable(p, 'read'), true);
  assert.equal(canAnyTable(p, 'delete'), true);

  const explicitOnly = perms({ tables: { Posts: ['read'] } });
  assert.equal(hasWildcardTable(explicitOnly, 'read'), false);
  assert.equal(canAnyTable(explicitOnly, 'read'), true);
  assert.equal(canAnyTable(explicitOnly, 'write'), false);
  assert.equal(canAnyTable(perms(), 'read'), false);

  const shadowAll = perms({ tables: { '*': ['read'], Posts: [] } });
  // Wildcard grants read for any non-shadowed table, so "any" remains true.
  assert.equal(canAnyTable(shadowAll, 'read'), true);
  assert.equal(hasWildcardTable(shadowAll, 'read'), true);
});

test('capabilities: canAnyFolder defaults to read and supports other actions', () => {
  const readOnly = perms({ folders: { 'media/': ['read'] } });
  assert.equal(canAnyFolder(readOnly), true);
  assert.equal(canAnyFolder(readOnly, 'read'), true);
  assert.equal(canAnyFolder(readOnly, 'write'), false);

  const wildcard = perms({ folders: { '*': ['write'] } });
  assert.equal(canAnyFolder(wildcard), false);
  assert.equal(canAnyFolder(wildcard, 'write'), true);

  assert.equal(canAnyFolder(perms()), false);
});

test('capabilities: RBAC detection requires read (case-insensitive, wildcard, shadow)', () => {
  // Read on the system table enables RBAC; aliases agree.
  const roleRead = perms({ tables: { _cms_roles: ['read'] } });
  assert.equal(hasAnyRolePerm(roleRead), true);
  assert.equal(canViewRoles(roleRead), true);
  assert.equal(hasAnyUserPerm(roleRead), false);
  assert.equal(canViewUsers(roleRead), false);

  const userRead = perms({ tables: { _CMS_USERS: ['read'] } });
  assert.equal(hasAnyUserPerm(userRead), true);
  assert.equal(canViewUsers(userRead), true);
  assert.equal(hasAnyRolePerm(userRead), false);

  // Write-only and delete-only rules do not satisfy the server read requirement.
  const userWrite = perms({ tables: { _CMS_USERS: ['write'] } });
  assert.equal(hasAnyUserPerm(userWrite), false);
  assert.equal(canViewUsers(userWrite), false);
  assert.equal(hasAnyRolePerm(userWrite), false);

  const roleWriteDelete = perms({ tables: { _cms_roles: ['write', 'delete'] } });
  assert.equal(hasAnyRolePerm(roleWriteDelete), false);
  assert.equal(canViewRoles(roleWriteDelete), false);
  assert.equal(hasAnyUserPerm(roleWriteDelete), false);

  const deleteOnly = perms({ tables: { _cms_users: ['delete'] } });
  assert.equal(hasAnyUserPerm(deleteOnly), false);

  // A wildcard read satisfies both.
  const wildcard = perms({ tables: { '*': ['read'] } });
  assert.equal(hasAnyRolePerm(wildcard), true);
  assert.equal(hasAnyUserPerm(wildcard), true);

  // A write-only wildcard does not.
  const wildcardWrite = perms({ tables: { '*': ['write', 'delete'] } });
  assert.equal(hasAnyRolePerm(wildcardWrite), false);
  assert.equal(hasAnyUserPerm(wildcardWrite), false);

  // Explicit deny shadows the wildcard; explicit read still counts.
  const denied = perms({ tables: { '*': ['read'], _cms_roles: [] } });
  assert.equal(hasAnyRolePerm(denied), false);
  assert.equal(hasAnyUserPerm(denied), true);

  const readAndDeny = perms({ tables: { '*': ['read'], _cms_users: [] } });
  assert.equal(hasAnyRolePerm(readAndDeny), true);
  assert.equal(hasAnyUserPerm(readAndDeny), false);

  assert.equal(hasAnyRolePerm(perms()), false);
  assert.equal(hasAnyUserPerm(perms()), false);
});

test('capabilities: visibleNav filters sections by capability and panel access', () => {
  assert.deepEqual(visibleNav(null), []);
  assert.deepEqual(visibleNav(undefined), []);

  // Panel false means no sections even with full permissions.
  assert.deepEqual(
    visibleNav(
      session({
        panel: false,
        permissions: perms({
          tables: { '*': ['read', 'write', 'delete'] },
          folders: { '*': ['read'] },
        }),
      }),
    ),
    [],
  );

  // Panel only, no permissions.
  assert.deepEqual(visibleNav(session()), []);

  // Table read only.
  assert.deepEqual(visibleNav(session({ permissions: perms({ tables: { posts: ['read'] } }) })), [
    'tables',
  ]);
  // Table write-only does not show Tables nav (needs any readable table).
  assert.deepEqual(
    visibleNav(session({ permissions: perms({ tables: { posts: ['write'] } }) })),
    [],
  );

  // Folder read only.
  assert.deepEqual(
    visibleNav(session({ permissions: perms({ folders: { 'media/': ['read'] } }) })),
    ['files'],
  );
  assert.deepEqual(
    visibleNav(session({ permissions: perms({ folders: { 'media/': ['write'] } }) })),
    [],
  );

  // RBAC via role or user permissions (system tables are readable tables too).
  assert.deepEqual(
    visibleNav(session({ permissions: perms({ tables: { _cms_roles: ['read'] } }) })),
    ['tables', 'rbac'],
  );
  assert.deepEqual(
    visibleNav(session({ permissions: perms({ tables: { _cms_users: ['read'] } }) })),
    ['tables', 'rbac'],
  );
  // Write-only or delete-only RBAC permissions do not show the RBAC section
  // (the list/editor GET requires read); a readable table still shows Tables.
  assert.deepEqual(
    visibleNav(session({ permissions: perms({ tables: { _cms_roles: ['write'] } }) })),
    [],
  );
  assert.deepEqual(
    visibleNav(session({ permissions: perms({ tables: { _cms_roles: ['write', 'delete'] } }) })),
    [],
  );
  assert.deepEqual(
    visibleNav(session({ permissions: perms({ tables: { _cms_users: ['delete'] } }) })),
    [],
  );
  assert.deepEqual(
    visibleNav(
      session({
        permissions: perms({ tables: { posts: ['read'], _cms_users: ['write'] } }),
      }),
    ),
    ['tables'],
  );

  // Everything.
  assert.deepEqual(
    visibleNav(
      session({
        panel: true,
        permissions: perms({
          tables: { '*': ['read', 'write', 'delete'] },
          folders: { '*': ['read', 'write', 'delete'] },
        }),
      }),
    ),
    ['tables', 'files', 'rbac'],
  );

  // Order is stable: tables, files, rbac. Readable RBAC system tables also
  // count as readable tables; write-only RBAC adds nothing to the nav.
  assert.deepEqual(
    visibleNav(
      session({
        permissions: perms({
          tables: { _cms_roles: ['read'] },
          folders: { 'docs/': ['read'] },
        }),
      }),
    ),
    ['tables', 'files', 'rbac'],
  );
  assert.deepEqual(
    visibleNav(
      session({
        permissions: perms({
          tables: { _cms_roles: ['write'] },
          folders: { 'docs/': ['read'] },
        }),
      }),
    ),
    ['files'],
  );
});

test('capabilities: action type helpers cover read/write/delete', () => {
  const actions: Action[] = ['read', 'write', 'delete'];
  for (const action of actions) {
    const p = perms({ tables: { '*': [action] }, folders: { '*': [action] } });
    assert.equal(hasWildcardTable(p, action), true);
    assert.equal(canAnyTable(p, action), true);
    assert.equal(canAnyFolder(p, action), true);
  }
});
