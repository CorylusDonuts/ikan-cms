import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../src/errors.ts';
import {
  satisfiesPermissionExpr,
  validatePermissionExpr,
} from '../src/plugins/permissions.ts';
import type { PermissionExpr, RolePermissions } from '../src/types.ts';

function perms(
  tables: Record<string, Array<'read' | 'write' | 'delete'>> = {},
  folders: Record<string, Array<'read' | 'write' | 'delete'>> = {},
): RolePermissions {
  return { tables, folders };
}

function expectValidationError(value: unknown, field: string, pattern?: RegExp): void {
  assert.throws(
    () => validatePermissionExpr(value, field),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err instanceof HttpError, false);
      assert.ok(err.message.includes(field), `expected field ${field} in ${err.message}`);
      if (pattern !== undefined) assert.match(err.message, pattern);
      return true;
    },
  );
}

test('permissions: validates requirement and expression shapes', () => {
  assert.deepEqual(
    validatePermissionExpr({ table: 'posts', action: 'read' }, 'f'),
    { table: 'posts', action: 'read' },
  );
  assert.deepEqual(
    validatePermissionExpr({ folder: 'media/', action: 'write' }, 'f'),
    { folder: 'media/', action: 'write' },
  );
  assert.deepEqual(
    validatePermissionExpr(
      { anyOf: [{ table: 'posts', action: 'read' }, { folder: 'media/', action: 'delete' }] },
      'f',
    ),
    {
      anyOf: [
        { table: 'posts', action: 'read' },
        { folder: 'media/', action: 'delete' },
      ],
    },
  );
  assert.deepEqual(
    validatePermissionExpr({ allOf: [{ table: 'posts', action: 'write' }] }, 'f'),
    { allOf: [{ table: 'posts', action: 'write' }] },
  );
});

test('permissions: rejects invalid requirements and expressions with field context', () => {
  const invalid: unknown[] = [
    null,
    undefined,
    'read',
    42,
    [],
    new Date(),
    {},
    { table: 'posts' },
    { action: 'read' },
    { table: '', action: 'read' },
    { table: 42, action: 'read' },
    { folder: '', action: 'read' },
    { folder: null, action: 'read' },
    { table: 'posts', action: 'admin' },
    { table: 'posts', action: 'READ' },
    { table: 'posts', action: 42 },
    { table: 'posts', folder: 'media/', action: 'read' },
    { table: 'posts', action: 'read', extra: true },
    { folder: 'media/', action: 'write', extra: undefined },
    { anyOf: [] },
    { allOf: [] },
    { anyOf: 'nope' },
    { anyOf: [{ table: 'posts', action: 'read' }], extra: true },
    { anyOf: [{ table: 'posts', action: 'read' }], allOf: [{ table: 'posts', action: 'read' }] },
    { anyOf: [{ anyOf: [{ table: 'posts', action: 'read' }] }] },
    { allOf: [{ allOf: [{ folder: 'media/', action: 'read' }] }] },
    { anyOf: [{ table: 'posts' }] },
    { allOf: [{ folder: 'media/', action: 'admin' }] },
  ];

  for (const value of invalid) {
    expectValidationError(value, 'plugin "x" requires');
  }

  expectValidationError({ allOf: [{ table: 'posts' }] }, 'field', /allOf\[0\]/);
});

test('permissions: validation rejects non-plain and symbol-keyed objects', () => {
  class Req {
    table = 'posts';
    action = 'read';
  }
  expectValidationError(new Req(), 'f');
  expectValidationError(Object.assign(Object.create({ table: 'posts' }), { action: 'read' }), 'f');

  const withSymbol: Record<PropertyKey, unknown> = {
    table: 'posts',
    action: 'read',
    [Symbol('extra')]: true,
  };
  expectValidationError(withSymbol, 'f');
});

test('permissions: evaluation handles omitted, table, folder, anyOf, and allOf', () => {
  const p = perms(
    {
      Posts: ['write'],
      '*': ['read'],
      locked: [],
    },
    {
      '*': ['read'],
      'media/': ['read', 'write'],
      'media/private/': [],
    },
  );

  assert.equal(satisfiesPermissionExpr(p, undefined), true);
  assert.equal(satisfiesPermissionExpr(p, null), true);

  // Table wildcard and case-insensitive matching use real canTable semantics.
  assert.equal(satisfiesPermissionExpr(p, { table: 'other', action: 'read' }), true);
  assert.equal(satisfiesPermissionExpr(p, { table: 'other', action: 'write' }), false);
  assert.equal(satisfiesPermissionExpr(p, { table: 'posts', action: 'write' }), true);
  assert.equal(satisfiesPermissionExpr(p, { table: 'posts', action: 'read' }), false);
  assert.equal(satisfiesPermissionExpr(p, { table: 'locked', action: 'read' }), false);

  // Folder longest-prefix matching uses real canFolder semantics.
  assert.equal(satisfiesPermissionExpr(p, { folder: 'docs/a.txt', action: 'read' }), true);
  assert.equal(satisfiesPermissionExpr(p, { folder: 'docs/a.txt', action: 'delete' }), false);
  assert.equal(satisfiesPermissionExpr(p, { folder: 'media/a.txt', action: 'write' }), true);
  assert.equal(
    satisfiesPermissionExpr(p, { folder: 'media/private/a.txt', action: 'read' }),
    false,
  );

  const anyExpr: PermissionExpr = {
    anyOf: [
      { table: 'other', action: 'write' },
      { folder: 'media/a.txt', action: 'write' },
    ],
  };
  assert.equal(satisfiesPermissionExpr(p, anyExpr), true);

  const allExpr: PermissionExpr = {
    allOf: [
      { table: 'other', action: 'write' },
      { folder: 'media/a.txt', action: 'write' },
    ],
  };
  assert.equal(satisfiesPermissionExpr(p, allExpr), false);

  const empty = perms();
  assert.equal(satisfiesPermissionExpr(empty, { table: 'posts', action: 'read' }), false);
  assert.equal(satisfiesPermissionExpr(empty, { folder: 'media/', action: 'read' }), false);
});

test('permissions: evaluation throws a plain Error for invalid expressions', () => {
  const p = perms();
  for (const bad of [
    { table: 'posts' },
    { anyOf: [] },
    { allOf: [{ anyOf: [{ table: 'posts', action: 'read' }] }] },
    { table: 'posts', action: 'read', extra: true },
  ]) {
    assert.throws(
      () => satisfiesPermissionExpr(p, bad as PermissionExpr),
      (err: unknown) => err instanceof Error && !(err instanceof HttpError),
    );
  }
});
