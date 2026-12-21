import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { makeDb, fullPermissions } from './helpers/index.ts';
import { HttpError } from '../src/errors.ts';
import type { Caller, Hook, SqlDriver } from '../src/types.ts';
import { createVersionRegistry } from '../src/core/versions.ts';
import { hashPassword, verifyPassword } from '../src/auth/password.ts';
import {
  SESSION_COOKIE,
  signSession,
  verifySession,
  serializeCookie,
  clearCookie,
  parseCookies,
} from '../src/auth/session.ts';
import { createAuthSystem } from '../src/auth/system.ts';
import { createHookRegistry } from '../src/core/hooks.ts';
import { createSystemHooks } from '../src/auth/system-hooks.ts';
import {
  PUBLIC_ROLE,
  anonymousCaller,
  adminCaller,
  roleCaller,
  resolveCaller,
} from '../src/auth/caller.ts';

type Counts = {
  all: number;
  run: number;
  exec: number;
  batch: number;
  listTables: number;
  introspectTable: number;
  introspectAll: number;
};

function spyDriver(inner: SqlDriver): { sql: SqlDriver; counts: Counts; reset: () => void } {
  const counts: Counts = {
    all: 0,
    run: 0,
    exec: 0,
    batch: 0,
    listTables: 0,
    introspectTable: 0,
    introspectAll: 0,
  };
  const sql: SqlDriver = {
    dialect: inner.dialect,
    all: async <T>(statement: string, params?: unknown[]): Promise<T[]> => {
      counts.all++;
      return inner.all<T>(statement, params);
    },
    run: async (statement: string, params?: unknown[]) => {
      counts.run++;
      return inner.run(statement, params);
    },
    exec: async (statement: string) => {
      counts.exec++;
      return inner.exec(statement);
    },
    batch: async (statements) => {
      counts.batch++;
      return inner.batch(statements);
    },
    listTables: async () => {
      counts.listTables++;
      return inner.listTables();
    },
    introspectTable: async (name: string) => {
      counts.introspectTable++;
      return inner.introspectTable(name);
    },
    introspectAll: async (names?: string[]) => {
      counts.introspectAll++;
      return inner.introspectAll(names);
    },
  };
  return {
    sql,
    counts,
    reset: () => {
      counts.all = 0;
      counts.run = 0;
      counts.exec = 0;
      counts.batch = 0;
      counts.listTables = 0;
      counts.introspectTable = 0;
      counts.introspectAll = 0;
    },
  };
}

async function expectHttpError(
  promise: Promise<unknown>,
  status: number,
  code: string,
): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.equal(err.name, 'HttpError');
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, status);
    assert.equal(err.code, code);
    return true;
  });
}

async function insertUser(
  sql: SqlDriver,
  user: {
    username: string;
    email?: string | null;
    password: string;
    role?: string;
  },
): Promise<string> {
  const hash = await hashPassword(user.password);
  await sql.run(
    'INSERT INTO _cms_users (username, email, password_hash, role) VALUES (?, ?, ?, ?)',
    [user.username, user.email ?? null, hash, user.role ?? ''],
  );
  return hash;
}

async function insertRole(
  sql: SqlDriver,
  name: string,
  tablePermissions: string | null = null,
  folderPermissions: string | null = null,
  panelAccess: number = 0,
): Promise<void> {
  await sql.run(
    'INSERT INTO _cms_roles (name, panel_access, table_permissions, folder_permissions) VALUES (?, ?, ?, ?)',
    [name, panelAccess, tablePermissions, folderPermissions],
  );
}

function cookieRequest(cookie: string): Request {
  return new Request('http://localhost/admin/items/posts', {
    headers: { cookie },
  });
}

// ---------------------------------------------------------------------------
// password.ts
// ---------------------------------------------------------------------------

test('hashPassword formats pbkdf2-sha256 with 100k iterations, 16-byte salt, 32-byte hash', async () => {
  const hash = await hashPassword('correct horse battery staple');
  const parts = hash.split('$');
  assert.equal(parts.length, 4);
  assert.equal(parts[0], 'pbkdf2-sha256');
  assert.equal(parts[1], '100000');
  assert.match(parts[2]!, /^[A-Za-z0-9_-]{22}$/);
  assert.match(parts[3]!, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(hash.includes('+'), false);
  assert.equal(hash.includes('/'), false);
  assert.equal(hash.includes('='), false);
});

test('hashPassword uses a fresh random salt and verifyPassword round-trips', async () => {
  const a = await hashPassword('password123');
  const b = await hashPassword('password123');
  assert.notEqual(a, b);
  assert.equal(await verifyPassword('password123', a), true);
  assert.equal(await verifyPassword('password123', b), true);
  assert.equal(await verifyPassword('wrong-password', a), false);
  assert.equal(await verifyPassword('', a), false);
});

test('verifyPassword returns false for malformed stored hashes', async () => {
  const valid = await hashPassword('password123');
  const [, iters, salt, hash] = valid.split('$');
  const malformed = [
    '',
    'not-a-hash',
    'pbkdf2-sha256$100000$salt',
    ['pbkdf2-sha256', '100000', '', salt, hash].join('$'),
    ['pbkdf2-sha256', '0', salt, hash].join('$'),
    ['pbkdf2-sha256', 'abc', salt, hash].join('$'),
    ['pbkdf2-sha256', iters, salt].join('$'),
    ['md5', iters, salt, hash].join('$'),
    ['pbkdf2-sha256', iters, '!!!', hash].join('$'),
    ['pbkdf2-sha256', iters, salt, '!!!'].join('$'),
    ['pbkdf2-sha256', iters, 'AAAA', hash].join('$'),
    ['pbkdf2-sha256', iters, salt, 'AAAA'].join('$'),
  ];
  for (const stored of malformed) {
    assert.equal(await verifyPassword('password123', stored), false, stored);
  }
  assert.equal(await verifyPassword('password123', null as unknown as string), false);
  assert.equal(await verifyPassword(null as unknown as string, valid), false);
});

test('verifyPassword honors the stored iteration count', async () => {
  // Build a well-formed hash with a low iteration count and verify it.
  const salt = new Uint8Array(16).fill(7);
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode('password123'),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 1000 },
    key,
    256,
  );
  const b64 = (bytes: Uint8Array) => {
    let bin = '';
    for (const byte of bytes) bin += String.fromCharCode(byte);
    return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  };
  const stored = `pbkdf2-sha256$1000$${b64(salt)}$${b64(new Uint8Array(bits))}`;
  assert.equal(await verifyPassword('password123', stored), true);
  assert.equal(await verifyPassword('nope-nope', stored), false);
});

// ---------------------------------------------------------------------------
// session.ts
// ---------------------------------------------------------------------------

test('signSession / verifySession round-trip with Unix-second expiry', async () => {
  const secret = 'test-secret';
  const nowSec = 1_700_000_000;
  const token = await signSession({ u: 'alice', r: 'editor' }, secret, 3600, nowSec);
  const [payloadPart, sigPart] = token.split('.');
  assert.ok(payloadPart && sigPart);
  assert.equal(token.split('.').length, 2);
  assert.match(payloadPart, /^[A-Za-z0-9_-]+$/);
  assert.match(sigPart, /^[A-Za-z0-9_-]+$/);

  const payload = await verifySession(token, secret, nowSec);
  assert.deepEqual(payload, { v: 1, u: 'alice', r: 'editor', exp: nowSec + 3600 });
  assert.deepEqual(await verifySession(token, secret, nowSec + 3599), payload);
  // Absolute expiry: exp <= now is rejected.
  assert.equal(await verifySession(token, secret, nowSec + 3600), null);
  assert.equal(await verifySession(token, secret, nowSec + 3601), null);
});

test('signSession also accepts millisecond clock values consistently', async () => {
  const secret = 'test-secret';
  const nowMs = 1_700_000_000_000;
  const token = await signSession({ u: 'alice', r: '' }, secret, 60, nowMs);
  const payload = await verifySession(token, secret, nowMs);
  assert.deepEqual(payload, { v: 1, u: 'alice', r: '', exp: 1_700_000_060 });
  assert.equal(await verifySession(token, secret, nowMs + 60_000), null);
});

test('verifySession rejects tampering, wrong secrets, and bad formats', async () => {
  const secret = 'test-secret';
  const token = await signSession({ u: 'alice', r: 'admin' }, secret, 3600, 1000);
  const [payloadPart, sigPart] = token.split('.');

  const tamperedPayload = Buffer.from(
    JSON.stringify({ v: 1, u: 'mallory', r: 'admin', exp: 999_999_999 }),
  ).toString('base64url');
  assert.equal(await verifySession(`${tamperedPayload}.${sigPart}`, secret, 1000), null);
  assert.equal(await verifySession(`${payloadPart}.${sigPart}x`, secret, 1000), null);
  assert.equal(await verifySession(token, 'other-secret', 1000), null);
  assert.equal(await verifySession('', secret, 1000), null);
  assert.equal(await verifySession('abc', secret, 1000), null);
  assert.equal(await verifySession('a.b.c', secret, 1000), null);
  assert.equal(await verifySession(`.${sigPart}`, secret, 1000), null);
  assert.equal(await verifySession(`${payloadPart}.`, secret, 1000), null);
  assert.equal(await verifySession(`${payloadPart}.!!!!`, secret, 1000), null);

  // Valid signature over a payload with v != 1 or missing fields is rejected.
  const signRaw = (payloadObj: unknown): string => {
    const part = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    const sig = createHmac('sha256', secret).update(part).digest('base64url');
    return `${part}.${sig}`;
  };
  assert.equal(await verifySession(signRaw({ v: 2, u: 'a', r: 'b', exp: 9999 }), secret, 0), null);
  assert.equal(await verifySession(signRaw({ u: 'a', r: 'b', exp: 9999 }), secret, 0), null);
  assert.equal(await verifySession(signRaw({ v: 1, u: 5, r: 'b', exp: 9999 }), secret, 0), null);
  assert.equal(await verifySession(signRaw({ v: 1, u: 'a', r: 'b' }), secret, 0), null);
  assert.equal(await verifySession(signRaw([1, 2, 3]), secret, 0), null);
  assert.equal(await verifySession(signRaw(null), secret, 0), null);
  // Non-JSON payload with a valid signature.
  const badPart = Buffer.from('not json').toString('base64url');
  const badSig = createHmac('sha256', secret).update(badPart).digest('base64url');
  assert.equal(await verifySession(`${badPart}.${badSig}`, secret, 0), null);
});

test('cookie serialize, clear, and parse helpers', () => {
  assert.equal(SESSION_COOKIE, 'cms_session');

  const cookie = serializeCookie('cms_session', 'tok-123', { path: '/admin', maxAge: 3600 });
  assert.match(cookie, /^cms_session=tok-123;/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Path=\/admin/);
  assert.match(cookie, /Max-Age=3600/);
  assert.match(cookie, /Secure/);

  const insecure = serializeCookie('cms_session', 'tok', {
    path: '/',
    maxAge: 10,
    secure: false,
  });
  assert.equal(insecure.includes('Secure'), false);
  assert.match(insecure, /Path=\//);

  const cleared = clearCookie('cms_session', '/admin');
  assert.match(cleared, /^cms_session=;/);
  assert.match(cleared, /Max-Age=0/);
  assert.match(cleared, /Path=\/admin/);
  assert.match(cleared, /HttpOnly/);
  assert.match(cleared, /Secure/);

  const clearedInsecure = clearCookie('cms_session', '/admin', { secure: false });
  assert.match(clearedInsecure, /^cms_session=;/);
  assert.match(clearedInsecure, /Max-Age=0/);
  assert.match(clearedInsecure, /Path=\/admin/);
  assert.equal(clearedInsecure.includes('Secure'), false);

  const clearedSecure = clearCookie('cms_session', '/admin', { secure: true });
  assert.match(clearedSecure, /^cms_session=;/);
  assert.match(clearedSecure, /Max-Age=0/);
  assert.match(clearedSecure, /Path=\/admin/);
  assert.match(clearedSecure, /Secure/);

  assert.deepEqual(parseCookies(null), {});
  assert.deepEqual(parseCookies(''), {});
  assert.deepEqual(parseCookies('a=1; b=two'), { a: '1', b: 'two' });
  assert.deepEqual(parseCookies(' a = 1 ;  b=2 '), { a: '1', b: '2' });
  assert.deepEqual(parseCookies('token=abc.def==; empty=; flag'), {
    token: 'abc.def==',
    empty: '',
  });
  assert.deepEqual(parseCookies('a=1; a=2'), { a: '2' });
  assert.deepEqual(parseCookies('a=hello%20world'), { a: 'hello world' });
  assert.deepEqual(parseCookies('a=100%; b=ok'), { a: '100%', b: 'ok' });
  assert.deepEqual(parseCookies('"quoted"=v'), { '"quoted"': 'v' });

  // Round-trip serializer -> parser.
  const parsed = parseCookies(cookie);
  assert.equal(parsed.cms_session, 'tok-123');
});

// ---------------------------------------------------------------------------
// system.ts: migrate / seeding / roles / login / changePassword
// ---------------------------------------------------------------------------

test('migrate creates system tables, seeds public + admin roles, and bumps versions', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const auth = createAuthSystem({ sql, versions, adminRole: 'admin' });
  const beforeRoles = versions.get('_cms_roles');
  const beforeUsers = versions.get('_cms_users');
  await auth.migrate();

  assert.equal(versions.get('_cms_roles'), beforeRoles + 1);
  assert.equal(versions.get('_cms_users'), beforeUsers + 1);

  const roles = await sql.all<{
    name: string;
    pa: number | string | null;
    tp: string | null;
    fp: string | null;
  }>(
    'SELECT name, panel_access AS pa, table_permissions AS tp, folder_permissions AS fp FROM _cms_roles ORDER BY name',
  );
  assert.equal(roles.length, 2);
  const publicRole = roles.find((r) => r.name === '');
  assert.ok(publicRole);
  assert.equal(Number(publicRole.pa), 0);
  assert.equal(publicRole.tp, null);
  assert.equal(publicRole.fp, null);
  const adminRole = roles.find((r) => r.name === 'admin');
  assert.ok(adminRole);
  assert.equal(Number(adminRole.pa), 1);
  assert.equal(adminRole.tp, '{"*":["read","write","delete"]}');
  assert.equal(adminRole.fp, '{"*":["read","write","delete"]}');

  const rolesSchema = await sql.introspectTable('_cms_roles');
  assert.ok(rolesSchema);
  const panelCol = rolesSchema.columns.find((c) => c.name === 'panel_access');
  assert.ok(panelCol);
  assert.equal(panelCol.type, 'INTEGER');
  assert.equal(panelCol.notNull, true);

  const users = await sql.all('SELECT * FROM _cms_users');
  assert.equal(users.length, 0);

  const schema = await sql.introspectTable('_cms_users');
  assert.ok(schema);
  assert.deepEqual(schema.primaryKey, ['username']);
  const emailCol = schema.columns.find((c) => c.name === 'email');
  assert.ok(emailCol);
  assert.equal(emailCol.notNull, false);
  assert.equal(
    schema.indexes.some((idx) => idx.unique && idx.columns.join(',') === 'email'),
    true,
  );
  const roleCol = schema.columns.find((c) => c.name === 'role');
  assert.ok(roleCol);
  assert.equal(roleCol.notNull, true);
  assert.equal(roleCol.default, "''");
});

test('migrate uses custom adminRole and is idempotent while preserving edits', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const auth = createAuthSystem({ sql, versions, adminRole: 'superadmin' });
  await auth.migrate();

  const roles = await sql.all<{ name: string }>('SELECT name FROM _cms_roles ORDER BY name');
  assert.deepEqual(
    roles.map((r) => r.name),
    ['', 'superadmin'],
  );

  await sql.run(
    "UPDATE _cms_roles SET table_permissions = ? WHERE name = ''",
    ['{"posts":["read"]}'],
  );
  await sql.run(
    'UPDATE _cms_roles SET folder_permissions = ? WHERE name = ?',
    ['{"media/":["read","write"]}', 'superadmin'],
  );

  await auth.migrate();
  await auth.migrate();

  const after = await sql.all<{ name: string; tp: string | null; fp: string | null }>(
    'SELECT name, table_permissions AS tp, folder_permissions AS fp FROM _cms_roles ORDER BY name',
  );
  assert.equal(after.length, 2);
  assert.equal(after.find((r) => r.name === '')?.tp, '{"posts":["read"]}');
  const admin = after.find((r) => r.name === 'superadmin');
  assert.equal(admin?.tp, '{"*":["read","write","delete"]}');
  assert.equal(admin?.fp, '{"media/":["read","write"]}');
});

test('migrate seeds the optional admin user and verifyLogin works with it', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const auth = createAuthSystem({
    sql,
    versions,
    adminRole: 'admin',
    seedAdminUser: { username: 'root', password: 'password123' },
  });
  await auth.migrate();

  const rows = await sql.all<{
    username: string;
    email: string | null;
    role: string;
    hash: string;
    created_at: string;
  }>(
    'SELECT username, email, role, password_hash AS hash, created_at FROM _cms_users',
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.username, 'root');
  assert.equal(rows[0]!.email, null);
  assert.equal(rows[0]!.role, 'admin');
  assert.match(rows[0]!.hash, /^pbkdf2-sha256\$100000\$/);
  assert.ok(rows[0]!.created_at.length > 0);

  const user = await auth.verifyLogin('root', 'password123');
  assert.ok(user);
  assert.deepEqual(user, {
    username: 'root',
    email: null,
    role: 'admin',
    createdAt: rows[0]!.created_at,
  });
  assert.equal('password_hash' in user, false);

  // Running migrate again does not duplicate the seeded user or overwrite the password.
  await auth.migrate();
  const count = await sql.all<{ n: number }>('SELECT count(*) AS n FROM _cms_users');
  assert.equal(Number(count[0]!.n), 1);
  assert.ok(await auth.verifyLogin('root', 'password123'));
});

test('migrate does not resurrect a deleted seeded admin when other users exist', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const auth = createAuthSystem({
    sql,
    versions,
    adminRole: 'admin',
    seedAdminUser: { username: 'root', password: 'password123' },
  });
  await auth.migrate();
  await insertUser(sql, { username: 'other', password: 'password123', role: '' });

  await sql.run('DELETE FROM _cms_users WHERE username = ?', ['root']);
  await auth.migrate();

  const rows = await sql.all<{ username: string }>('SELECT username FROM _cms_users ORDER BY username');
  assert.deepEqual(
    rows.map((r) => r.username),
    ['other'],
  );
});

test('migrate validates seedAdminUser config', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();

  const badName = createAuthSystem({
    sql,
    versions,
    adminRole: 'admin',
    seedAdminUser: { username: 'bad user', password: 'password123' },
  });
  await expectHttpError(badName.migrate(), 400, 'VALIDATION');

  const badPassword = createAuthSystem({
    sql,
    versions,
    adminRole: 'admin',
    seedAdminUser: { username: 'root', password: 'short' },
  });
  await expectHttpError(badPassword.migrate(), 400, 'VALIDATION');
});

test('migrate seeds role and user rows in exactly one sql.batch', async () => {
  const inner = makeDb();
  const spy = spyDriver(inner);
  const versions = createVersionRegistry();
  const auth = createAuthSystem({
    sql: spy.sql,
    versions,
    adminRole: 'admin',
    seedAdminUser: { username: 'root', password: 'password123' },
  });
  await auth.migrate();

  assert.equal(spy.counts.batch, 1);
  assert.equal(spy.counts.all, 1); // only the emptiness count check before the batch
  assert.equal(versions.get('_cms_roles'), 2);

  const roles = await inner.all<{ name: string }>('SELECT name FROM _cms_roles');
  assert.equal(roles.length, 2);
  const users = await inner.all<{ username: string }>('SELECT username FROM _cms_users');
  assert.deepEqual(
    users.map((u) => u.username),
    ['root'],
  );
});

test('migrate without seedAdminUser still uses exactly one batch and no count query', async () => {
  const inner = makeDb();
  const spy = spyDriver(inner);
  const versions = createVersionRegistry();
  const auth = createAuthSystem({ sql: spy.sql, versions, adminRole: 'admin' });
  await auth.migrate();
  assert.equal(spy.counts.batch, 1);
  assert.equal(spy.counts.all, 0);
});

test('getRole returns parsed roles and null when missing', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const auth = createAuthSystem({ sql, versions, adminRole: 'admin' });
  await auth.migrate();
  await insertRole(sql, 'editor', '{"posts":["read","write"]}', '{"media/":["read"]}');

  const admin = await auth.getRole('admin');
  assert.deepEqual(admin, {
    name: 'admin',
    panel: true,
    tablePermissions: { '*': ['read', 'write', 'delete'] },
    folderPermissions: { '*': ['read', 'write', 'delete'] },
  });

  const editor = await auth.getRole('editor');
  assert.deepEqual(editor, {
    name: 'editor',
    panel: false,
    tablePermissions: { posts: ['read', 'write'] },
    folderPermissions: { 'media/': ['read'] },
  });

  const pub = await auth.getRole('');
  assert.deepEqual(pub, {
    name: '',
    panel: false,
    tablePermissions: {},
    folderPermissions: {},
  });
  assert.equal(await auth.getRole('missing'), null);
});

test('permissionsFor returns empty for missing roles and caches results', async () => {
  const inner = makeDb();
  const spy = spyDriver(inner);
  const versions = createVersionRegistry();
  const auth = createAuthSystem({ sql: spy.sql, versions, adminRole: 'admin' });
  await auth.migrate();
  await insertRole(inner, 'editor', '{"posts":["read"]}', '{"media/":["read"]}');
  spy.reset();

  const first = await auth.permissionsFor('editor');
  assert.deepEqual(first, {
    tables: { posts: ['read'] },
    folders: { 'media/': ['read'] },
  });
  assert.equal(spy.counts.all, 1);

  const second = await auth.permissionsFor('editor');
  assert.deepEqual(second, first);
  assert.equal(spy.counts.all, 1); // cache hit: no SQL

  const missing1 = await auth.permissionsFor('ghost');
  assert.deepEqual(missing1, { tables: {}, folders: {} });
  assert.equal(spy.counts.all, 2);

  const missing2 = await auth.permissionsFor('ghost');
  assert.deepEqual(missing2, { tables: {}, folders: {} });
  assert.equal(spy.counts.all, 2); // cached miss too

  // Out-of-band edit is invisible until the version bumps.
  await inner.run("UPDATE _cms_roles SET table_permissions = ? WHERE name = 'editor'", [
    '{"posts":["read","write"]}',
  ]);
  const cached = await auth.permissionsFor('editor');
  assert.deepEqual(cached, first);
  assert.equal(spy.counts.all, 2);

  versions.bump('_cms_roles');
  const refreshed = await auth.permissionsFor('editor');
  assert.deepEqual(refreshed, {
    tables: { posts: ['read', 'write'] },
    folders: { 'media/': ['read'] },
  });
  assert.equal(spy.counts.all, 3);
});

test('permissionsFor cache expires after the configured TTL (injected clock)', async () => {
  const inner = makeDb();
  const spy = spyDriver(inner);
  const versions = createVersionRegistry();
  let now = 1_000_000;
  const auth = createAuthSystem({
    sql: spy.sql,
    versions,
    adminRole: 'admin',
    permissionsCache: { maxBytes: 256 * 1024, ttlMs: 1000, now: () => now },
  });
  await auth.migrate();
  spy.reset();

  await auth.permissionsFor('admin');
  assert.equal(spy.counts.all, 1);

  now += 999;
  await auth.permissionsFor('admin');
  assert.equal(spy.counts.all, 1);

  now += 1;
  await auth.permissionsFor('admin');
  assert.equal(spy.counts.all, 2);
});

test('accessFor returns panel + permissions, caches hits, invalidates on version bump, and handles missing roles', async () => {
  const inner = makeDb();
  const spy = spyDriver(inner);
  const versions = createVersionRegistry();
  const auth = createAuthSystem({ sql: spy.sql, versions, adminRole: 'admin' });
  await auth.migrate();
  await insertRole(inner, 'editor', '{"posts":["read"]}', '{"media/":["read"]}', 1);

  // Seeded roles: admin has panel access, public does not.
  assert.deepEqual(await auth.accessFor('admin'), {
    panel: true,
    permissions: {
      tables: { '*': ['read', 'write', 'delete'] },
      folders: { '*': ['read', 'write', 'delete'] },
    },
  });
  assert.deepEqual(await auth.accessFor(''), {
    panel: false,
    permissions: { tables: {}, folders: {} },
  });
  spy.reset();

  const first = await auth.accessFor('editor');
  assert.deepEqual(first, {
    panel: true,
    permissions: { tables: { posts: ['read'] }, folders: { 'media/': ['read'] } },
  });
  assert.equal(spy.counts.all, 1);

  // Cache hit: no SQL.
  const second = await auth.accessFor('editor');
  assert.deepEqual(second, first);
  assert.equal(spy.counts.all, 1);

  // permissionsFor shares the accessFor cache entry.
  const perms = await auth.permissionsFor('editor');
  assert.deepEqual(perms, first.permissions);
  assert.equal(spy.counts.all, 1);

  // Missing role: panel false, empty permissions, cached.
  assert.deepEqual(await auth.accessFor('ghost'), {
    panel: false,
    permissions: { tables: {}, folders: {} },
  });
  assert.equal(spy.counts.all, 2);
  assert.deepEqual(await auth.accessFor('ghost'), {
    panel: false,
    permissions: { tables: {}, folders: {} },
  });
  assert.equal(spy.counts.all, 2);

  // Out-of-band panel_access edit is invisible until the version bumps.
  await inner.run("UPDATE _cms_roles SET panel_access = 0 WHERE name = 'editor'");
  assert.deepEqual(await auth.accessFor('editor'), first);
  assert.equal(spy.counts.all, 2);

  versions.bump('_cms_roles');
  assert.deepEqual(await auth.accessFor('editor'), {
    panel: false,
    permissions: { tables: { posts: ['read'] }, folders: { 'media/': ['read'] } },
  });
  assert.equal(spy.counts.all, 3);
});

test('verifyLogin matches username or email case-insensitively and never leaks the hash', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const auth = createAuthSystem({ sql, versions, adminRole: 'admin' });
  await auth.migrate();
  await insertUser(sql, {
    username: 'alice',
    email: 'Alice@Example.com',
    password: 'password123',
    role: '',
  });
  await insertUser(sql, { username: 'bob', email: null, password: 'password456', role: '' });

  const byUsername = await auth.verifyLogin('alice', 'password123');
  assert.ok(byUsername);
  assert.equal(byUsername.username, 'alice');
  assert.equal(byUsername.email, 'Alice@Example.com');
  assert.deepEqual(Object.keys(byUsername).sort(), ['createdAt', 'email', 'role', 'username']);

  const byUpperUsername = await auth.verifyLogin('ALICE', 'password123');
  assert.equal(byUpperUsername?.username, 'alice');

  const byEmail = await auth.verifyLogin('alice@example.com', 'password123');
  assert.equal(byEmail?.username, 'alice');
  const byUpperEmail = await auth.verifyLogin('ALICE@EXAMPLE.COM', 'password123');
  assert.equal(byUpperEmail?.username, 'alice');

  assert.equal(await auth.verifyLogin('alice', 'wrong-password'), null);
  assert.equal(await auth.verifyLogin('unknown', 'password123'), null);
  assert.equal(await auth.verifyLogin('bob', 'password123'), null);
  assert.equal(await auth.verifyLogin("' OR 1=1 --", 'password123'), null);
  assert.equal(await auth.verifyLogin('bob', 'password456') !== null, true);
  assert.equal((await auth.verifyLogin('bob', 'password456'))?.email, null);
});

test('login dispatches auth.login hooks, exposes metadata/input, allows role overrides, and hides the password', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const request = new Request('http://localhost/admin/auth/login', { method: 'POST' });
  const caller = anonymousCaller();
  const seen: {
    before?: {
      event: string;
      request: Request | undefined;
      caller: Caller | undefined;
      inputKeys: string[];
      identifier: string;
      ctxKeys: string[];
    };
    after?: {
      request: Request | undefined;
      caller: Caller | undefined;
      inputKeys: string[];
      identifier: string;
      username: string;
      storedRole: string;
      role: string;
      ctxKeys: string[];
    };
  } = {};

  const hooks = createHookRegistry({
    system: createSystemHooks({ sql, adminRole: 'admin' }),
    user: [
      {
        event: 'auth.login',
        before: (ctx) => {
          seen.before = {
            event: ctx.event,
            request: ctx.request,
            caller: ctx.caller,
            inputKeys: Object.keys(ctx.input).sort(),
            identifier: ctx.input.identifier,
            ctxKeys: Object.keys(ctx).sort(),
          };
        },
        after: (ctx) => {
          seen.after = {
            request: ctx.request,
            caller: ctx.caller,
            inputKeys: Object.keys(ctx.input).sort(),
            identifier: ctx.input.identifier,
            username: ctx.result.user.username,
            storedRole: ctx.result.user.role,
            role: ctx.result.role,
            ctxKeys: Object.keys(ctx).sort(),
          };
          ctx.result.role = 'editor';
        },
      },
    ],
  });
  const auth = createAuthSystem({ sql, versions, adminRole: 'admin', hooks });
  await auth.migrate();
  await insertRole(sql, 'editor');
  await insertUser(sql, { username: 'alice', password: 'password123', role: '' });

  const result = await auth.login('alice', 'password123', { caller, request });
  assert.equal(result.user.username, 'alice');
  assert.equal(result.user.role, '');
  assert.equal(result.role, 'editor');

  const before = seen.before;
  assert.ok(before);
  assert.equal(before.event, 'auth.login');
  assert.equal(before.request, request);
  assert.equal(before.caller, caller);
  assert.deepEqual(before.inputKeys, ['identifier']);
  assert.equal(before.identifier, 'alice');
  assert.equal(before.ctxKeys.some((key) => /password/i.test(key)), false);

  const after = seen.after;
  assert.ok(after);
  assert.equal(after.request, request);
  assert.equal(after.caller, caller);
  assert.deepEqual(after.inputKeys, ['identifier']);
  assert.equal(after.identifier, 'alice');
  assert.equal(after.username, 'alice');
  assert.equal(after.storedRole, '');
  assert.equal(after.role, '');
  assert.equal(after.ctxKeys.some((key) => /password/i.test(key)), false);
});

test('login with bad credentials throws 401 UNAUTHENTICATED and runs error hooks without after hooks', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const request = new Request('http://localhost/admin/auth/login', { method: 'POST' });
  let beforeCalls = 0;
  let afterCalls = 0;
  const errors: Array<{ phase: string; error: unknown; result: unknown }> = [];
  const hooks = createHookRegistry({
    system: createSystemHooks({ sql, adminRole: 'admin' }),
    user: [
      {
        event: 'auth.login',
        before: () => {
          beforeCalls++;
        },
        after: () => {
          afterCalls++;
        },
        error: (ctx) => {
          errors.push({ phase: ctx.phase, error: ctx.error, result: ctx.result });
        },
      },
    ],
  });
  const auth = createAuthSystem({ sql, versions, adminRole: 'admin', hooks });
  await auth.migrate();
  await insertUser(sql, { username: 'alice', password: 'password123', role: '' });

  await expectHttpError(
    auth.login('alice', 'wrong-password', { caller: anonymousCaller(), request }),
    401,
    'UNAUTHENTICATED',
  );
  assert.equal(beforeCalls, 1);
  assert.equal(afterCalls, 0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.phase, 'operation');
  assert.ok(errors[0]!.error instanceof HttpError);
  assert.equal(errors[0]!.error.code, 'UNAUTHENTICATED');
  assert.equal(errors[0]!.result, undefined);
});

test('login rejects unknown or invalid role overrides and propagates hook errors', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const request = new Request('http://localhost/admin/auth/login');
  const ctx = { caller: anonymousCaller(), request };

  const makeAuth = (userHooks: Hook[]) => {
    const hooks = createHookRegistry({
      system: createSystemHooks({ sql, adminRole: 'admin' }),
      user: userHooks,
    });
    return createAuthSystem({ sql, versions, adminRole: 'admin', hooks });
  };

  const unknownOverride = makeAuth([
    {
      event: 'auth.login',
      after: (hookCtx) => {
        hookCtx.result.role = 'ghost';
      },
    },
  ]);
  await unknownOverride.migrate();
  await insertUser(sql, { username: 'alice', password: 'password123', role: '' });
  await expectHttpError(unknownOverride.login('alice', 'password123', ctx), 400, 'VALIDATION');

  const badType = makeAuth([
    {
      event: 'auth.login',
      after: (hookCtx) => {
        hookCtx.result.role = 42 as unknown as string;
      },
    },
  ]);
  await expectHttpError(badType.login('alice', 'password123', ctx), 400, 'VALIDATION');

  // A before hook denies before credential verification (even with a wrong password).
  const deny = makeAuth([
    {
      event: 'auth.login',
      before: () => {
        throw new HttpError(403, 'FORBIDDEN', 'login denied');
      },
    },
  ]);
  await expectHttpError(deny.login('alice', 'wrong-password', ctx), 403, 'FORBIDDEN');

  const noOverride = makeAuth([
    {
      event: 'auth.login',
      after: () => undefined,
    },
  ]);
  const ok = await noOverride.login('alice', 'password123', ctx);
  assert.equal(ok.role, '');
});

test('login without hooks returns the stored role', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const auth = createAuthSystem({ sql, versions, adminRole: 'admin' });
  await auth.migrate();
  await insertUser(sql, { username: 'alice', password: 'password123', role: 'admin' });
  const result = await auth.login('alice', 'password123', {
    caller: anonymousCaller(),
    request: new Request('http://localhost/'),
  });
  assert.equal(result.role, 'admin');
  assert.equal(result.user.username, 'alice');
});

test('changePassword validates inputs and updates the stored hash', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const auth = createAuthSystem({ sql, versions, adminRole: 'admin' });
  await auth.migrate();
  await insertUser(sql, { username: 'bob', password: 'oldpassword', role: '' });
  const ctx = { caller: anonymousCaller() };

  await expectHttpError(
    auth.changePassword('missing', 'oldpassword', 'newpassword', ctx),
    404,
    'NOT_FOUND',
  );
  await expectHttpError(
    auth.changePassword('bob', 'oldpassword', 'short', ctx),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    auth.changePassword('bob', 'oldpassword', 123 as unknown as string, ctx),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    auth.changePassword('bob', 'wrong-password', 'newpassword', ctx),
    403,
    'FORBIDDEN',
  );

  const before = versions.get('_cms_users');
  await auth.changePassword('bob', 'oldpassword', 'newpassword', ctx);
  assert.equal(versions.get('_cms_users'), before + 1);

  assert.equal(await auth.verifyLogin('bob', 'oldpassword'), null);
  assert.ok(await auth.verifyLogin('bob', 'newpassword'));
  // Stored hash changes (not plaintext, not the old hash).
  const rows = await sql.all<{ hash: string }>(
    "SELECT password_hash AS hash FROM _cms_users WHERE username = 'bob'",
  );
  assert.match(rows[0]!.hash, /^pbkdf2-sha256\$/);
  assert.equal(await verifyPassword('newpassword', rows[0]!.hash), true);
});

test('changePassword dispatches auth.password hooks with mutable final input and no secret exposure', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const request = new Request('http://localhost/admin/auth/password', { method: 'POST' });
  const caller: Caller = {
    username: 'bob',
    role: '',
    system: false,
    panel: false,
    permissions: { tables: {}, folders: {} },
  };
  const seen: Array<{
    phase: 'before' | 'after';
    request: Request | undefined;
    caller: Caller | undefined;
    inputKeys: string[];
    username: string;
    newPassword: string;
    ctxKeys: string[];
  }> = [];
  const hooks = createHookRegistry({
    user: [
      {
        event: 'auth.password',
        before: (ctx) => {
          seen.push({
            phase: 'before',
            request: ctx.request,
            caller: ctx.caller,
            inputKeys: Object.keys(ctx.input).sort(),
            username: ctx.input.username,
            newPassword: ctx.input.newPassword,
            ctxKeys: Object.keys(ctx).sort(),
          });
          ctx.input.newPassword = 'hookednewpass';
        },
        after: (ctx) => {
          seen.push({
            phase: 'after',
            request: ctx.request,
            caller: ctx.caller,
            inputKeys: Object.keys(ctx.input).sort(),
            username: ctx.input.username,
            newPassword: ctx.input.newPassword,
            ctxKeys: Object.keys(ctx).sort(),
          });
        },
      },
    ],
  });
  const auth = createAuthSystem({ sql, versions, adminRole: 'admin', hooks });
  await auth.migrate();
  await insertUser(sql, { username: 'bob', password: 'oldpassword', role: '' });

  await auth.changePassword('bob', 'oldpassword', 'newpassword', { caller, request });

  assert.equal(seen.length, 2);
  for (const entry of seen) {
    assert.equal(entry.request, request);
    assert.equal(entry.caller, caller);
    assert.deepEqual(entry.inputKeys, ['newPassword', 'username']);
    assert.equal(entry.username, 'bob');
    assert.equal(entry.ctxKeys.some((key) => /password/i.test(key)), false);
  }
  assert.equal(seen[0]!.phase, 'before');
  assert.equal(seen[0]!.newPassword, 'newpassword');
  assert.equal(seen[1]!.phase, 'after');
  assert.equal(seen[1]!.newPassword, 'hookednewpass');

  assert.equal(await auth.verifyLogin('bob', 'oldpassword'), null);
  assert.equal(await auth.verifyLogin('bob', 'newpassword'), null);
  assert.ok(await auth.verifyLogin('bob', 'hookednewpass'));
});

// ---------------------------------------------------------------------------
// caller.ts
// ---------------------------------------------------------------------------

test('caller constructors build the expected Caller shapes', () => {
  assert.equal(PUBLIC_ROLE, '');
  const perms = fullPermissions();

  const anonDefault = anonymousCaller();
  assert.deepEqual(anonDefault, {
    username: null,
    role: '',
    system: false,
    panel: false,
    permissions: { tables: {}, folders: {} },
  });
  const anon = anonymousCaller(perms);
  assert.deepEqual(anon, {
    username: null,
    role: '',
    system: false,
    panel: false,
    permissions: perms,
  });

  const admin = adminCaller('admin', { panel: true, permissions: perms });
  assert.deepEqual(admin, {
    username: null,
    role: 'admin',
    system: true,
    panel: true,
    permissions: perms,
  });

  const adminNoPanel = adminCaller('admin', { panel: false, permissions: perms });
  assert.equal(adminNoPanel.panel, false);

  const role = roleCaller('editor', { panel: true, permissions: perms });
  assert.deepEqual(role, {
    username: null,
    role: 'editor',
    system: true,
    panel: true,
    permissions: perms,
  });

  const roleNoPanel = roleCaller('editor', { panel: false, permissions: perms });
  assert.equal(roleNoPanel.panel, false);
});

test('resolveCaller resolves cookie sessions, anonymous visitors, and deleted roles', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const auth = createAuthSystem({ sql, versions, adminRole: 'admin' });
  await auth.migrate();

  const secret = 'test-secret';
  await insertRole(
    sql,
    'editor',
    '{"posts":["read","write"]}',
    '{"media/":["read"]}',
    1,
  );
  await sql.run(
    "UPDATE _cms_roles SET table_permissions = ?, folder_permissions = ? WHERE name = ''",
    ['{"posts":["read"]}', '{"media/":["read"]}'],
  );
  versions.bump('_cms_roles');

  const publicPerms = await auth.permissionsFor('');

  // Anonymous: no cookie.
  const anon = await resolveCaller(new Request('http://localhost/'), { auth, secret });
  assert.deepEqual(anon, {
    username: null,
    role: '',
    system: false,
    panel: false,
    permissions: publicPerms,
  });
  assert.deepEqual(anon.permissions, {
    tables: { posts: ['read'] },
    folders: { 'media/': ['read'] },
  });

  // Valid session cookie (among other cookies).
  const token = await signSession({ u: 'alice', r: 'editor' }, secret, 3600);
  const authed = await resolveCaller(
    cookieRequest(`theme=dark; ${SESSION_COOKIE}=${token}; other=1`),
    { auth, secret },
  );
  assert.deepEqual(authed, {
    username: 'alice',
    role: 'editor',
    system: false,
    panel: true,
    permissions: { tables: { posts: ['read', 'write'] }, folders: { 'media/': ['read'] } },
  });

  // Tampered cookie, wrong-secret token, expired token, and malformed cookie -> anonymous.
  const badCases = [
    `theme=dark; ${SESSION_COOKIE}=${token}x`,
    `${SESSION_COOKIE}=not-a-token`,
    `${SESSION_COOKIE}=`,
    `theme=dark`,
  ];
  for (const header of badCases) {
    const caller = await resolveCaller(cookieRequest(header), { auth, secret });
    assert.equal(caller.username, null);
    assert.equal(caller.role, '');
    assert.equal(caller.system, false);
    assert.equal(caller.panel, false);
    assert.deepEqual(caller.permissions, publicPerms);
  }
  const wrongSecret = await resolveCaller(cookieRequest(`${SESSION_COOKIE}=${token}`), {
    auth,
    secret: 'different-secret',
  });
  assert.equal(wrongSecret.username, null);

  const expiredToken = await signSession({ u: 'alice', r: 'editor' }, secret, -10);
  const expired = await resolveCaller(cookieRequest(`${SESSION_COOKIE}=${expiredToken}`), {
    auth,
    secret,
  });
  assert.equal(expired.username, null);
  assert.equal(expired.role, '');

  // Deleted role: still authenticated identity, empty permissions.
  const ghostToken = await signSession({ u: 'alice', r: 'ghost' }, secret, 3600);
  const ghost = await resolveCaller(cookieRequest(`${SESSION_COOKIE}=${ghostToken}`), {
    auth,
    secret,
  });
  assert.deepEqual(ghost, {
    username: 'alice',
    role: 'ghost',
    system: false,
    panel: false,
    permissions: { tables: {}, folders: {} },
  });
});

test('resolveCaller dispatches auth.authenticate hooks for before short-circuits and after overrides', async () => {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const auth = createAuthSystem({ sql, versions, adminRole: 'admin' });
  await auth.migrate();
  const secret = 'test-secret';
  const publicPerms = await auth.permissionsFor('');

  const custom: Caller = {
    username: 'custom-user',
    role: 'custom',
    system: false,
    permissions: fullPermissions(),
  };
  const anonExpected = {
    username: null,
    role: '',
    system: false,
    panel: false,
    permissions: publicPerms,
  };

  let receivedRequest: Request | null = null;
  const withBeforeHook = await resolveCaller(new Request('http://localhost/'), {
    auth,
    secret,
    hooks: createHookRegistry({
      user: [
        {
          event: 'auth.authenticate',
          before: (ctx) => {
            receivedRequest = ctx.request;
            ctx.input.caller = custom;
          },
        },
      ],
    }),
  });
  assert.ok(receivedRequest);
  assert.equal(withBeforeHook, custom);

  // A valid cookie is ignored when a before hook sets input.caller.
  const token = await signSession({ u: 'alice', r: 'admin' }, secret, 3600);
  const reqWithCookie = cookieRequest(`${SESSION_COOKIE}=${token}`);
  const hookedCookie = await resolveCaller(reqWithCookie, {
    auth,
    secret,
    hooks: createHookRegistry({
      user: [
        {
          event: 'auth.authenticate',
          before: (ctx) => {
            ctx.input.caller = custom;
          },
        },
      ],
    }),
  });
  assert.equal(hookedCookie, custom);

  // input.caller = null forces anonymous with public permissions, ignoring a valid cookie.
  const beforeNull = await resolveCaller(reqWithCookie, {
    auth,
    secret,
    hooks: createHookRegistry({
      user: [
        {
          event: 'auth.authenticate',
          before: (ctx) => {
            ctx.input.caller = null;
          },
        },
      ],
    }),
  });
  assert.deepEqual(beforeNull, anonExpected);

  // An after hook can replace the resolved cookie caller.
  let observedAfter: Caller | null | undefined;
  const afterCustom = await resolveCaller(reqWithCookie, {
    auth,
    secret,
    hooks: createHookRegistry({
      user: [
        {
          event: 'auth.authenticate',
          after: (ctx) => {
            observedAfter = ctx.result;
            ctx.result = custom;
          },
        },
      ],
    }),
  });
  assert.ok(observedAfter);
  assert.equal(observedAfter.username, 'alice');
  assert.equal(afterCustom, custom);

  // An after hook can also force anonymous by setting ctx.result = null.
  const afterNull = await resolveCaller(reqWithCookie, {
    auth,
    secret,
    hooks: createHookRegistry({
      user: [
        {
          event: 'auth.authenticate',
          after: (ctx) => {
            ctx.result = null;
          },
        },
      ],
    }),
  });
  assert.deepEqual(afterNull, anonExpected);

  // Hook errors propagate.
  await expectHttpError(
    resolveCaller(new Request('http://localhost/'), {
      auth,
      secret,
      hooks: createHookRegistry({
        user: [
          {
            event: 'auth.authenticate',
            before: () => {
              throw new HttpError(401, 'UNAUTHENTICATED', 'nope');
            },
          },
        ],
      }),
    }),
    401,
    'UNAUTHENTICATED',
  );
});
