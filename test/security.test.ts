// Wave 6A: adversarial security and edge-case audit for the public API.
// See PLAN.md §4.1–§4.11, §5 invariants, §6 Wave 6A.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import { HttpError, createCms, hashPassword } from '../src/index.ts';
import type {
  BlobStore,
  Caller,
  Cms,
  CmsConfig,
  FilterExpr,
  Hook,
  RolePermissions,
  Row,
  TableSpec,
} from '../src/types.ts';
import {
  createMemoryBlob,
  fullPermissions,
  makeCaller,
  makeTestConfig,
} from './helpers/index.ts';
import { normalizeKey, normalizePrefix } from '../src/files/paths.ts';
import { SESSION_COOKIE, signSession, verifySession } from '../src/auth/session.ts';
import { parseRolePermissions } from '../src/core/permissions.ts';
import { api as panelApi } from '../src/panel/lib/api.ts';
import {
  MAX_DELETE_KEYS as PANEL_MAX_DELETE_KEYS,
  chunkKeys as panelChunkKeys,
  reverseMoveEntries as panelReverseMoveEntries,
} from '../src/panel/lib/files-state.ts';

const BASE = 'http://localhost';
const SECRET = 'test-secret-0123456789abcdef';
const ENV = { tag: 'security' };
const ROOT = { username: 'root', password: 'password123' };

type Json = Record<string, any>;

const ADMIN_CALLER: Caller = makeCaller('admin', fullPermissions());

const POSTS_SPEC: TableSpec = {
  name: 'posts',
  columns: [
    { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
    { name: 'title', type: 'TEXT', notNull: true },
    { name: 'author', type: 'TEXT' },
  ],
};

function anonCaller(): Caller {
  return {
    username: null,
    role: '',
    system: false,
    permissions: { tables: {}, folders: {} },
  };
}

function userCaller(
  permissions: RolePermissions,
  username = 'alice',
  role = 'member',
): Caller {
  return { username, role, system: false, permissions };
}

function makeCms(overrides: Partial<CmsConfig> = {}): {
  cms: Cms<any>;
  env: typeof ENV;
  config: CmsConfig;
} {
  const config = makeTestConfig(overrides);
  const cms = createCms<any>(config);
  return { cms, env: ENV, config };
}

function makeRootCms(overrides: Partial<CmsConfig> = {}) {
  return makeCms({ seedAdminUser: ROOT, ...overrides });
}

type CallOpts = {
  body?: unknown;
  rawBody?: BodyInit;
  cookie?: string;
  headers?: Record<string, string>;
  caller?: Caller;
};

async function request(
  cms: Cms<any>,
  env: any,
  method: string,
  path: string,
  opts: CallOpts = {},
): Promise<Response> {
  const headers = new Headers(opts.headers ?? {});
  if (opts.cookie !== undefined) headers.set('cookie', opts.cookie);
  let body: BodyInit | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  }
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = body;
  const res = await cms.fetch(
    new Request(`${BASE}${path}`, init),
    env,
    opts.caller !== undefined ? { caller: opts.caller } : undefined,
  );
  assert.ok(res, `expected a response for ${method} ${path}`);
  return res;
}

async function jsonOf(res: Response): Promise<Json> {
  return (await res.json()) as Json;
}

async function expectError(
  res: Response,
  status: number,
  code: string,
): Promise<Json> {
  assert.equal(res.status, status);
  assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
  const body = await jsonOf(res);
  assert.deepEqual(Object.keys(body), ['error']);
  assert.equal(body.error?.code, code);
  assert.equal(typeof body.error?.message, 'string');
  assert.ok(body.error.message.length > 0);
  return body;
}

async function expect405(res: Response, expectedAllow: string[]): Promise<void> {
  const allowHeader = res.headers.get('allow') ?? '';
  await expectError(res, 405, 'METHOD_NOT_ALLOWED');
  const got = allowHeader
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '')
    .sort();
  assert.deepEqual(got, [...expectedAllow].sort());
}

async function login(
  cms: Cms<any>,
  env: any,
  identifier: string,
  password = ROOT.password,
): Promise<{ res: Response; setCookie: string; cookie: string }> {
  const res = await request(cms, env, 'POST', '/admin/api/auth/login', {
    body: { identifier, password },
  });
  const setCookie = res.headers.get('set-cookie') ?? '';
  const cookie =
    setCookie === ''
      ? ''
      : setCookie.split(';')[0]!.trim();
  return { res, setCookie, cookie };
}

async function createPosts(
  cms: Cms<any>,
  env: any,
  caller: Caller = ADMIN_CALLER,
): Promise<void> {
  const res = await request(cms, env, 'POST', '/admin/api/tables', {
    caller,
    body: POSTS_SPEC,
  });
  assert.equal(res.status, 201);
}

async function seedPost(
  cms: Cms<any>,
  env: any,
  values: Row = { title: 'hello' },
  caller: Caller = ADMIN_CALLER,
): Promise<Row> {
  const res = await request(cms, env, 'POST', '/admin/api/items/posts', {
    caller,
    body: values,
  });
  assert.equal(res.status, 201);
  return (await jsonOf(res)).data as Row;
}

function isHttpError(status: number, code?: string) {
  return (err: unknown): boolean =>
    err instanceof HttpError &&
    err.status === status &&
    (code === undefined || err.code === code);
}

// ---- Helpers for the Wave S3 server-driven files regression tests ---------

const FILE_ENC = new TextEncoder();

type SpyCall = { method: string; args: unknown[] };

function makeSpyBlob(base: BlobStore = createMemoryBlob()): {
  blob: BlobStore;
  base: BlobStore;
  calls: SpyCall[];
} {
  const calls: SpyCall[] = [];
  const blob: BlobStore = {
    head(key) {
      calls.push({ method: 'head', args: [key] });
      return base.head(key);
    },
    get(key, opts) {
      calls.push({ method: 'get', args: [key, opts] });
      return base.get(key, opts);
    },
    put(key, body, meta) {
      calls.push({ method: 'put', args: [key, meta] });
      return base.put(key, body, meta);
    },
    delete(key) {
      calls.push({ method: 'delete', args: [key] });
      return base.delete(key);
    },
    list(opts) {
      calls.push({ method: 'list', args: [opts] });
      return base.list(opts);
    },
  };
  return { blob, base, calls };
}

function mutationCalls(calls: SpyCall[]): SpyCall[] {
  return calls.filter((call) => call.method === 'put' || call.method === 'delete');
}

async function putAdminFile(
  cms: Cms<any>,
  env: any,
  key: string,
  body = 'x',
  contentType = 'text/plain',
): Promise<void> {
  const res = await request(cms, env, 'PUT', `/admin/api/files/${key}`, {
    caller: ADMIN_CALLER,
    rawBody: body,
    headers: { 'content-type': contentType },
  });
  assert.equal(res.status, 200, `PUT ${key}`);
}

async function blobText(base: BlobStore, key: string): Promise<string | null> {
  const object = await base.get(key);
  if (object === null) return null;
  return await new Response(object.body).text();
}

// ============================================================================
// 1. SQL injection attempts
// ============================================================================

test('SQL injection in filter values is bound as data and never executed', async () => {
  const { cms, env, config } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'secret one', author: 'alice' });
  await seedPost(cms, env, { title: 'secret two', author: 'bob' });

  const payloads = [
    "' OR 1=1 --",
    "'; DROP TABLE posts; --",
    '" OR 1=1 --',
    "x' UNION SELECT 1,2,3 --",
    "') OR ('1'='1",
  ];
  for (const payload of payloads) {
    const escaped = payload.replaceAll("'", "''");
    const filter = `title == '${escaped}'`;
    const res = await request(
      cms,
      env,
      'GET',
      `/admin/api/items/posts?filter=${encodeURIComponent(filter)}`,
      { caller: ADMIN_CALLER },
    );
    assert.equal(res.status, 200, `payload should be a bound value: ${payload}`);
    assert.deepEqual(
      (await jsonOf(res)).data,
      [],
      `payload must not leak rows: ${payload}`,
    );
  }

  const containsRes = await request(
    cms,
    env,
    'GET',
    `/admin/api/items/posts?filter=${encodeURIComponent("title ~ '; DROP TABLE posts; --'")}`,
    { caller: ADMIN_CALLER },
  );
  assert.equal(containsRes.status, 200);
  assert.deepEqual((await jsonOf(containsRes)).data, []);

  // Raw payload where a filter is expected -> clean validation error, no SQL.
  const raw = await request(
    cms,
    env,
    'GET',
    `/admin/api/items/posts?filter=${encodeURIComponent("' OR 1=1 --")}`,
    { caller: ADMIN_CALLER },
  );
  await expectError(raw, 400, 'VALIDATION');

  // connect() client list filter also binds values.
  const client = await cms.admin(env);
  const direct = await client.list('posts', { filter: "title == ''' OR 1=1 --'" });
  assert.deepEqual(direct.data, []);

  const still = await request(cms, env, 'GET', '/admin/api/items/posts?sort=id', {
    caller: ADMIN_CALLER,
  });
  assert.equal(still.status, 200);
  assert.equal((await jsonOf(still)).data.length, 2);
  assert.ok((await config.sql.listTables()).includes('posts'));
});

test('SQL injection in filter/select/sort column names is rejected with 400', async () => {
  const { cms, env, config } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'hello' });

  const paths = [
    `/admin/api/items/posts?filter=${encodeURIComponent('id; DROP TABLE posts == 1')}`,
    `/admin/api/items/posts?filter=${encodeURIComponent('id == 1; DROP TABLE posts')}`,
    `/admin/api/items/posts?filter=${encodeURIComponent('title) OR 1=1 -- == 1')}`,
    `/admin/api/items/posts?select=${encodeURIComponent('id; DROP TABLE posts')}`,
    `/admin/api/items/posts?select=${encodeURIComponent('id,title;DROP TABLE posts')}`,
    `/admin/api/items/posts?sort=${encodeURIComponent('id; DROP TABLE posts')}`,
    `/admin/api/items/posts?sort=${encodeURIComponent('-id;drop')}`,
    `/admin/api/items/posts?sort=${encodeURIComponent('id DESC')}`,
    `/admin/api/items/posts?sort=${encodeURIComponent('unknown')}`,
  ];
  for (const path of paths) {
    const res = await request(cms, env, 'GET', path, { caller: ADMIN_CALLER });
    await expectError(res, 400, 'VALIDATION');
  }

  // Client-side select/sort injection also rejected.
  const client = await cms.admin(env);
  await assert.rejects(
    () => client.list('posts', { select: ['id; DROP TABLE posts'] }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => client.list('posts', { sort: [{ column: 'id; DROP TABLE posts', direction: 'asc' }] }),
    isHttpError(400, 'VALIDATION'),
  );

  const still = await request(cms, env, 'GET', '/admin/api/items/posts', {
    caller: ADMIN_CALLER,
  });
  assert.equal(still.status, 200);
  assert.equal((await jsonOf(still)).data.length, 1);
  assert.ok((await config.sql.listTables()).includes('posts'));
});

test('SQL injection in table names and DDL identifiers is rejected; literal defaults are escaped', async () => {
  const { cms, env, config } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'keep me' });

  const badTables = [
    'posts; DROP TABLE posts',
    "posts' OR '1'='1",
    '_cms_users; DROP TABLE posts',
  ];
  for (const table of badTables) {
    const enc = encodeURIComponent(table);
    await expectError(
      await request(cms, env, 'GET', `/admin/api/items/${enc}`, { caller: ADMIN_CALLER }),
      400,
      'VALIDATION',
    );
    await expectError(
      await request(cms, env, 'POST', `/admin/api/items/${enc}`, {
        caller: ADMIN_CALLER,
        body: { title: 'x' },
      }),
      400,
      'VALIDATION',
    );
    await expectError(
      await request(cms, env, 'DELETE', `/admin/api/tables/${enc}`, { caller: ADMIN_CALLER }),
      400,
      'VALIDATION',
    );
    await expectError(
      await request(cms, env, 'POST', `/admin/api/tables/${enc}/columns`, {
        caller: ADMIN_CALLER,
        body: { name: 'x', type: 'TEXT' },
      }),
      400,
      'VALIDATION',
    );
    await expectError(
      await request(cms, env, 'POST', '/admin/api/tables', {
        caller: ADMIN_CALLER,
        body: { name: table, columns: [{ name: 'id', type: 'TEXT' }] },
      }),
      400,
      'VALIDATION',
    );
  }

  // DDL identifier / type injection attempts.
  await expectError(
    await request(cms, env, 'POST', '/admin/api/tables/posts/columns', {
      caller: ADMIN_CALLER,
      body: { name: 'x"; DROP TABLE posts; --', type: 'TEXT' },
    }),
    400,
    'VALIDATION',
  );
  await expectError(
    await request(cms, env, 'POST', '/admin/api/tables/posts/columns', {
      caller: ADMIN_CALLER,
      body: { name: 'bad', type: 'TEXT); DROP TABLE posts; --' },
    }),
    400,
    'VALIDATION',
  );
  await expectError(
    await request(cms, env, 'POST', '/admin/api/tables/posts/indexes', {
      caller: ADMIN_CALLER,
      body: { columns: ["title'; DROP TABLE posts; --"] },
    }),
    400,
    'VALIDATION',
  );

  // A quoted default is escaped and stored as a literal value.
  const defaultLiteral = "x'; DROP TABLE posts; --";
  const ddl = await request(cms, env, 'POST', '/admin/api/tables', {
    caller: ADMIN_CALLER,
    body: {
      name: 'notes',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
        { name: 'label', type: 'TEXT', default: defaultLiteral },
      ],
    },
  });
  assert.equal(ddl.status, 201);
  const note = await request(cms, env, 'POST', '/admin/api/items/notes', {
    caller: ADMIN_CALLER,
    body: {},
  });
  assert.equal(note.status, 201);
  assert.equal((await jsonOf(note)).data.label, defaultLiteral);

  assert.ok((await config.sql.listTables()).includes('posts'));
  const posts = await request(cms, env, 'GET', '/admin/api/items/posts', {
    caller: ADMIN_CALLER,
  });
  assert.equal((await jsonOf(posts)).data.length, 1);
});

test('SQL injection in numeric and text primary keys is bound or rejected', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'hidden' });
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/tables', {
        caller: ADMIN_CALLER,
        body: {
          name: 'things',
          columns: [
            { name: 'id', type: 'TEXT', primaryKey: true },
            { name: 'value', type: 'TEXT' },
          ],
        },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/things', {
        caller: ADMIN_CALLER,
        body: { id: 'a', value: 'secret' },
      })
    ).status,
    201,
  );

  for (const pk of [
    '1 OR 1=1',
    "1' OR '1'='1",
    '1--',
    '0x1',
    '1e2',
    'NaN',
    '1.5',
    '9007199254740993',
    '999999999999999999999',
  ]) {
    await expectError(
      await request(
        cms,
        env,
        'GET',
        `/admin/api/items/posts/${encodeURIComponent(pk)}`,
        { caller: ADMIN_CALLER },
      ),
      400,
      'VALIDATION',
    );
  }

  const inj = "' OR 1=1 --";
  for (const method of ['GET', 'PATCH', 'DELETE']) {
    const opts: CallOpts =
      method === 'PATCH'
        ? { caller: ADMIN_CALLER, body: { value: 'pwn' } }
        : { caller: ADMIN_CALLER };
    const res = await request(
      cms,
      env,
      method,
      `/admin/api/items/things/${encodeURIComponent(inj)}`,
      opts,
    );
    await expectError(res, 404, 'NOT_FOUND');
  }

  const row = await request(cms, env, 'GET', '/admin/api/items/things/a', {
    caller: ADMIN_CALLER,
  });
  assert.equal(row.status, 200);
  assert.equal((await jsonOf(row)).data.value, 'secret');

  await expectError(
    await request(
      cms,
      env,
      'GET',
      `/admin/api/items/_cms_users/${encodeURIComponent(inj)}`,
      { caller: ADMIN_CALLER },
    ),
    404,
    'NOT_FOUND',
  );
});

test('SQL injection in system-table role/username/email values fails safely', async () => {
  const { cms, env, config } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'leak me' });

  // Role name with SQL -> VALIDATION.
  await expectError(
    await request(cms, env, 'POST', '/admin/api/items/_cms_roles', {
      caller: ADMIN_CALLER,
      body: {
        name: "x'; DROP TABLE _cms_roles; --",
        table_permissions: { posts: ['read'] },
      },
    }),
    400,
    'VALIDATION',
  );

  // Role pk injection on PATCH/DELETE -> bound lookup misses (404).
  const pkInj = encodeURIComponent("x' OR '1'='1");
  await expectError(
    await request(cms, env, 'PATCH', `/admin/api/items/_cms_roles/${pkInj}`, {
      caller: ADMIN_CALLER,
      body: { table_permissions: {} },
    }),
    404,
    'NOT_FOUND',
  );
  await expectError(
    await request(cms, env, 'DELETE', `/admin/api/items/_cms_roles/${pkInj}`, {
      caller: ADMIN_CALLER,
    }),
    404,
    'NOT_FOUND',
  );

  // Username injection -> VALIDATION.
  await expectError(
    await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
      caller: ADMIN_CALLER,
      body: {
        username: "x'; DROP TABLE _cms_users; --",
        password: 'password123',
      },
    }),
    400,
    'VALIDATION',
  );

  // Email value with quote/semicolon is bound literally when it passes validation...
  const emailLiteral = "a@b.co';DROP";
  const emailRes = await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
    caller: ADMIN_CALLER,
    body: { username: 'emailuser', password: 'password123', email: emailLiteral },
  });
  assert.equal(emailRes.status, 201);
  assert.equal((await jsonOf(emailRes)).data.email, emailLiteral);

  // ...and an injection with spaces is rejected by validation.
  await expectError(
    await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
      caller: ADMIN_CALLER,
      body: {
        username: 'emailuser2',
        password: 'password123',
        email: "a@b.com'; DROP TABLE _cms_users; --",
      },
    }),
    400,
    'VALIDATION',
  );

  // Filter injection on system tables is a bound value -> empty, not all rows.
  const filt = await request(
    cms,
    env,
    'GET',
    `/admin/api/items/_cms_users?filter=${encodeURIComponent("username == 'x'' OR 1=1 --'")}`,
    { caller: ADMIN_CALLER },
  );
  assert.equal(filt.status, 200);
  assert.deepEqual((await jsonOf(filt)).data, []);

  // Injection as role lookup resolves to an unknown role with empty permissions.
  const asClient = await cms.as(env, "' OR 1=1 --");
  assert.deepEqual(asClient.caller.permissions, { tables: {}, folders: {} });
  await assert.rejects(() => asClient.list('posts'), isHttpError(403, 'FORBIDDEN'));

  const tables = await config.sql.listTables();
  assert.ok(tables.includes('_cms_roles'));
  assert.ok(tables.includes('_cms_users'));
  const roles = await request(cms, env, 'GET', '/admin/api/items/_cms_roles?select=name', {
    caller: ADMIN_CALLER,
  });
  assert.deepEqual(
    (await jsonOf(roles)).data.map((r: Row) => r.name).sort(),
    ['', 'admin'],
  );
  const posts = await request(cms, env, 'GET', '/admin/api/items/posts', {
    caller: ADMIN_CALLER,
  });
  assert.equal((await jsonOf(posts)).data.length, 1);
});

test('SQL-injection-like file keys are stored literally and do not touch SQL tables', async () => {
  const { cms, env, config } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'keep' });

  const encKey = 'media/x%27%3B%20DROP%20TABLE%20posts%3B%20--';
  const literalKey = "media/x'; DROP TABLE posts; --";
  const put = await request(cms, env, 'PUT', `/admin/api/files/${encKey}`, {
    caller: ADMIN_CALLER,
    rawBody: 'safe',
    headers: { 'content-type': 'text/plain' },
  });
  assert.equal(put.status, 200);
  assert.equal((await jsonOf(put)).data.key, literalKey);

  const got = await request(cms, env, 'GET', `/admin/api/files/${encKey}`, {
    caller: ADMIN_CALLER,
  });
  assert.equal(got.status, 200);
  assert.equal(await got.text(), 'safe');

  assert.ok((await config.sql.listTables()).includes('posts'));
  const posts = await request(cms, env, 'GET', '/admin/api/items/posts', {
    caller: ADMIN_CALLER,
  });
  assert.equal((await jsonOf(posts)).data.length, 1);
});

// ============================================================================
// 2. password_hash exposure attempts
// ============================================================================

test('HTTP select/sort/filter attempts on password_hash are rejected with 400', async () => {
  const { cms, env } = makeCms();
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
        caller: ADMIN_CALLER,
        body: { username: 'alice', password: 'password123', email: 'alice@example.com' },
      })
    ).status,
    201,
  );

  const queries = [
    'select=password_hash',
    'select=PASSWORD_HASH',
    'select=Password_Hash',
    'select=username,password_hash',
    'sort=password_hash',
    'sort=-password_hash',
    'sort=username,-password_hash',
    `filter=${encodeURIComponent("password_hash == 'x'")}`,
    `filter=${encodeURIComponent('password_hash != null')}`,
    `filter=${encodeURIComponent("username == 'alice' || password_hash ~ 'pbkdf2'")}`,
  ];
  for (const q of queries) {
    const res = await request(cms, env, 'GET', `/admin/api/items/_cms_users?${q}`, {
      caller: ADMIN_CALLER,
    });
    await expectError(res, 400, 'VALIDATION');
  }

  // Duplicate query params: URLSearchParams uses the first; second must not leak.
  const dup = await request(
    cms,
    env,
    'GET',
    '/admin/api/items/_cms_users?select=username&select=password_hash',
    { caller: ADMIN_CALLER },
  );
  assert.equal(dup.status, 200);
  const text = await dup.text();
  assert.equal(text.includes('password_hash'), false);
  assert.equal(text.includes('pbkdf2'), false);
  assert.deepEqual(Object.keys((JSON.parse(text) as Json).data[0]), ['username']);

  // Empty select falls back to public columns only.
  const emptySelect = await request(cms, env, 'GET', '/admin/api/items/_cms_users?select=', {
    caller: ADMIN_CALLER,
  });
  assert.equal(emptySelect.status, 200);
  const emptyText = await emptySelect.text();
  assert.equal(emptyText.includes('password_hash'), false);
  assert.equal(emptyText.includes('pbkdf2'), false);
});

test('password_hash is omitted from list/get/create/patch responses; virtual password works', async () => {
  const { cms, env, config } = makeCms();

  const createRes = await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
    caller: ADMIN_CALLER,
    body: { username: 'alice', password: 'password123', email: 'alice@example.com' },
  });
  assert.equal(createRes.status, 201);
  const createText = await createRes.text();
  assert.equal(createText.includes('password_hash'), false);
  assert.equal(createText.includes('pbkdf2'), false);
  assert.deepEqual(Object.keys(JSON.parse(createText).data).sort(), [
    'created_at',
    'email',
    'role',
    'username',
  ]);

  const listText = await (
    await request(cms, env, 'GET', '/admin/api/items/_cms_users', { caller: ADMIN_CALLER })
  ).text();
  assert.equal(listText.includes('password_hash'), false);
  assert.equal(listText.includes('pbkdf2'), false);

  const getRes = await request(cms, env, 'GET', '/admin/api/items/_cms_users/alice', {
    caller: ADMIN_CALLER,
  });
  assert.equal(getRes.status, 200);
  const getText = await getRes.text();
  assert.equal(getText.includes('password_hash'), false);
  assert.equal(getText.includes('pbkdf2'), false);

  // Query string is ignored on single-row GET; still no hash.
  const getQ = await request(
    cms,
    env,
    'GET',
    '/admin/api/items/_cms_users/alice?select=password_hash',
    { caller: ADMIN_CALLER },
  );
  assert.equal(getQ.status, 200);
  assert.equal((await getQ.text()).includes('password_hash'), false);

  const patchRes = await request(cms, env, 'PATCH', '/admin/api/items/_cms_users/alice', {
    caller: ADMIN_CALLER,
    body: { password: 'newpassword1' },
  });
  assert.equal(patchRes.status, 200);
  const patchText = await patchRes.text();
  assert.equal(patchText.includes('password_hash'), false);
  assert.equal(patchText.includes('pbkdf2'), false);

  const stored = await config.sql.all<Row>(
    'SELECT password_hash FROM _cms_users WHERE username = ?',
    ['alice'],
  );
  assert.match(String(stored[0]!.password_hash), /^pbkdf2-sha256\$/);
  assert.notEqual(stored[0]!.password_hash, 'newpassword1');

  // password_hash values rejected on POST/PATCH (case-insensitively).
  for (const body of [
    { username: 'bob', password: 'password123', password_hash: 'deadbeef' },
    { username: 'bobby', password: 'password123', PASSWORD_HASH: 'deadbeef' },
  ]) {
    await expectError(
      await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
        caller: ADMIN_CALLER,
        body,
      }),
      400,
      'VALIDATION',
    );
  }
  await expectError(
    await request(cms, env, 'PATCH', '/admin/api/items/_cms_users/alice', {
      caller: ADMIN_CALLER,
      body: { password_hash: 'deadbeef' },
    }),
    400,
    'VALIDATION',
  );
  await expectError(
    await request(cms, env, 'PATCH', '/admin/api/items/_cms_users/alice', {
      caller: ADMIN_CALLER,
      body: { Password_Hash: 'deadbeef' },
    }),
    400,
    'VALIDATION',
  );
  await expectError(
    await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
      caller: ADMIN_CALLER,
      body: { username: 'shorty', password: 'short' },
    }),
    400,
    'VALIDATION',
  );
});

test('/schema and connect().schema() strip password_hash and filter by permission', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
        caller: ADMIN_CALLER,
        body: { username: 'alice', password: 'password123' },
      })
    ).status,
    201,
  );

  const schemaRes = await request(cms, env, 'GET', '/admin/api/schema', {
    caller: ADMIN_CALLER,
  });
  assert.equal(schemaRes.status, 200);
  const schemaText = await schemaRes.text();
  assert.equal(schemaText.includes('password_hash'), false);
  const schemas = (JSON.parse(schemaText) as Json).data as any[];
  const users = schemas.find((s) => s.name === '_cms_users');
  assert.ok(users);
  assert.deepEqual(
    users.columns.map((c: any) => c.name).sort(),
    ['created_at', 'email', 'role', 'username'],
  );

  const limitedRes = await request(cms, env, 'GET', '/admin/api/schema', {
    caller: userCaller({ tables: { posts: ['read'] }, folders: {} }, 'u', 'member'),
  });
  assert.equal(limitedRes.status, 200);
  assert.deepEqual(
    (await jsonOf(limitedRes)).data.map((s: any) => s.name).sort(),
    ['posts'],
  );

  const anonRes = await request(cms, env, 'GET', '/admin/api/schema');
  assert.equal(anonRes.status, 200);
  assert.deepEqual((await jsonOf(anonRes)).data, []);

  const client = await cms.admin(env);
  const clientSchemas = await client.schema();
  assert.equal(JSON.stringify(clientSchemas).includes('password_hash'), false);
  const clientUsers = clientSchemas.find((s) => s.name === '_cms_users');
  assert.ok(clientUsers);
  assert.equal(
    clientUsers.columns.some((c) => c.name === 'password_hash'),
    false,
  );
});

test('internal CmsClient paths still enforce password_hash protections', async () => {
  const { cms, env, config } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'x' });
  const client = await cms.admin(env);

  const created = await client.create('_cms_users', {
    username: 'alice',
    password: 'password123',
    email: 'alice@example.com',
  });
  assert.equal('password_hash' in created, false);
  assert.equal(JSON.stringify(created).includes('pbkdf2'), false);

  const listed = await client.list('_cms_users');
  assert.equal(listed.data.length, 1);
  assert.equal('password_hash' in listed.data[0]!, false);

  const got = await client.get('_cms_users', 'alice');
  assert.ok(got);
  assert.equal('password_hash' in got!, false);

  await assert.rejects(
    () => client.list('_cms_users', { select: ['password_hash'] }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => client.list('_cms_users', { filter: "password_hash == 'x'" }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => client.list('_cms_users', { filter: "password_hash != null" }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () =>
      client.query('_cms_users', {
        filter: null,
        select: ['password_hash'],
        sort: [],
        limit: 10,
        offset: 0,
      }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () =>
      client.create('_cms_users', {
        username: 'bob',
        password: 'password123',
        password_hash: 'x',
      }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => client.update('_cms_users', 'alice', { password_hash: 'x' }),
    isHttpError(400, 'VALIDATION'),
  );

  const updated = await client.update('_cms_users', 'alice', { password: 'newpassword1' });
  assert.ok(updated);
  assert.equal('password_hash' in updated!, false);
  const stored = await config.sql.all<Row>(
    'SELECT password_hash FROM _cms_users WHERE username = ?',
    ['alice'],
  );
  assert.match(String(stored[0]!.password_hash), /^pbkdf2-sha256\$/);
});

// ============================================================================
// 3. System table / permission bypass
// ============================================================================

test('anonymous requests to all system table /items routes return 401', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);

  const calls: Array<[string, string, CallOpts]> = [
    ['GET', '/admin/api/items/_cms_users', {}],
    ['GET', '/admin/api/items/_cms_roles', {}],
    ['GET', '/admin/api/items/_cms_users/root', {}],
    ['GET', '/admin/api/items/_cms_roles/~', {}],
    ['POST', '/admin/api/items/_cms_users', { body: { username: 'x', password: 'password123' } }],
    ['POST', '/admin/api/items/_cms_roles', { body: { name: 'x' } }],
    ['PATCH', '/admin/api/items/_cms_users/root', { body: { email: 'a@b.com' } }],
    ['PATCH', '/admin/api/items/_cms_roles/admin', { body: { table_permissions: {} } }],
    ['DELETE', '/admin/api/items/_cms_users/root', {}],
    ['DELETE', '/admin/api/items/_cms_roles/admin', {}],
  ];
  for (const [method, path, opts] of calls) {
    const res = await request(cms, env, method, path, opts);
    await expectError(res, 401, 'UNAUTHENTICATED');
  }
});

test('authenticated callers without permission get 403; wildcard * grants access', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);

  const reader = userCaller({ tables: { posts: ['read'] }, folders: {} }, 'reader', 'posts-reader');
  const calls: Array<[string, string, CallOpts]> = [
    ['GET', '/admin/api/items/_cms_users', {}],
    ['GET', '/admin/api/items/_cms_roles', {}],
    ['GET', '/admin/api/items/_cms_users/root', {}],
    ['GET', '/admin/api/items/_cms_roles/~', {}],
    ['POST', '/admin/api/items/_cms_users', { body: { username: 'x', password: 'password123' } }],
    ['POST', '/admin/api/items/_cms_roles', { body: { name: 'x' } }],
    ['PATCH', '/admin/api/items/_cms_users/root', { body: { email: 'a@b.com' } }],
    ['PATCH', '/admin/api/items/_cms_roles/admin', { body: { table_permissions: {} } }],
    ['DELETE', '/admin/api/items/_cms_users/root', {}],
    ['DELETE', '/admin/api/items/_cms_roles/admin', {}],
  ];
  for (const [method, path, opts] of calls) {
    const res = await request(cms, env, method, path, { ...opts, caller: reader });
    await expectError(res, 403, 'FORBIDDEN');
  }

  // Wildcard with read only: can read system tables, cannot write.
  const roWild = userCaller({ tables: { '*': ['read'] }, folders: {} }, 'rowild', 'ro');
  for (const path of [
    '/admin/api/items/_cms_users',
    '/admin/api/items/_cms_roles',
  ]) {
    const res = await request(cms, env, 'GET', path, { caller: roWild });
    assert.equal(res.status, 200);
  }
  await expectError(
    await request(cms, env, 'POST', '/admin/api/items/_cms_roles', {
      caller: roWild,
      body: { name: 'x' },
    }),
    403,
    'FORBIDDEN',
  );
  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/items/_cms_users/root', {
      caller: roWild,
    }),
    403,
    'FORBIDDEN',
  );

  // Full wildcard admin can manage system tables.
  const adminRes = await request(cms, env, 'GET', '/admin/api/items/_cms_users', {
    caller: ADMIN_CALLER,
  });
  assert.equal(adminRes.status, 200);
  const rolesRes = await request(cms, env, 'GET', '/admin/api/items/_cms_roles', {
    caller: ADMIN_CALLER,
  });
  assert.equal(rolesRes.status, 200);
});

test('malformed permission JSON in the DB fails closed (no permissions, not 500)', async () => {
  const { cms, env, config } = makeCms();
  await cms.migrate(env);
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'one' });

  await config.sql.run(
    'INSERT INTO _cms_roles (name, table_permissions, folder_permissions) VALUES (?, ?, ?)',
    ['broken-json', '{not json', '["read"]'],
  );
  await config.sql.run(
    'INSERT INTO _cms_roles (name, table_permissions, folder_permissions) VALUES (?, ?, ?)',
    ['broken-shape', '{"posts":"read"}', '{"media/":["read","superadmin"]}'],
  );
  await config.sql.run(
    'INSERT INTO _cms_roles (name, table_permissions, folder_permissions) VALUES (?, ?, ?)',
    ['proto', '{"__proto__":["read"],"posts":["read","bogus"]}', null],
  );

  const broken = await cms.as(env, 'broken-json');
  assert.deepEqual(broken.caller.permissions, { tables: {}, folders: {} });
  await assert.rejects(() => broken.list('posts'), isHttpError(403, 'FORBIDDEN'));

  const shape = await cms.as(env, 'broken-shape');
  assert.deepEqual(shape.caller.permissions.tables, {});
  assert.deepEqual(shape.caller.permissions.folders, { 'media/': ['read'] });

  const proto = await cms.as(env, 'proto');
  // The own __proto__ key is preserved as inert data; Object prototype is untouched.
  assert.deepEqual(proto.caller.permissions.tables.posts, ['read']);
  assert.equal(Object.getPrototypeOf(proto.caller.permissions.tables), Object.prototype);
  assert.equal(({} as Record<string, unknown>).read, undefined);
  assert.equal((await proto.list('posts')).data.length, 1);
  await assert.rejects(() => proto.create('posts', { title: 'no' }), isHttpError(403, 'FORBIDDEN'));

  // A real session cookie carrying the broken role resolves to empty perms -> 403, not 500.
  const token = await signSession({ u: 'ghost', r: 'broken-json' }, SECRET, 3600);
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/posts', {
      cookie: `${SESSION_COOKIE}=${token}`,
    }),
    403,
    'FORBIDDEN',
  );
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/_cms_users', {
      cookie: `${SESSION_COOKIE}=${token}`,
    }),
    403,
    'FORBIDDEN',
  );

  // Malformed permissions on the public role must not 500 anonymous requests.
  const second = makeCms();
  await second.cms.migrate(second.env);
  await createPosts(second.cms, second.env);
  await second.config.sql.run(
    "UPDATE _cms_roles SET table_permissions = ? WHERE name = ''",
    ['{broken'],
  );
  const anonRes = await request(second.cms, second.env, 'GET', '/admin/api/items/posts');
  await expectError(anonRes, 401, 'UNAUTHENTICATED');

  // Direct helper is tolerant.
  assert.deepEqual(
    parseRolePermissions({ tablePermissions: '{bad', folderPermissions: '[]' }),
    { tables: {}, folders: {} },
  );
  assert.deepEqual(
    parseRolePermissions({
      tablePermissions: '"read"',
      folderPermissions: 42,
    }),
    { tables: {}, folders: {} },
  );
  assert.deepEqual(
    parseRolePermissions({
      tablePermissions: '{"posts":["read","bogus","read"]}',
      folderPermissions: null,
    }),
    { tables: { posts: ['read'] }, folders: {} },
  );
});

test('a deleted role still referenced by a valid session cookie fails closed with 403', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'one' });

  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_roles', {
        caller: ADMIN_CALLER,
        body: {
          name: 'ghost',
          table_permissions: { posts: ['read'] },
          folder_permissions: {},
        },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
        caller: ADMIN_CALLER,
        body: { username: 'ghosty', password: 'password123', role: 'ghost' },
      })
    ).status,
    201,
  );

  const loggedIn = await login(cms, env, 'ghosty');
  assert.equal(loggedIn.res.status, 200);
  const cookie = loggedIn.cookie;
  assert.equal(
    (await request(cms, env, 'GET', '/admin/api/items/posts', { cookie })).status,
    200,
  );

  assert.equal(
    (
      await request(cms, env, 'DELETE', '/admin/api/items/_cms_users/ghosty', {
        caller: ADMIN_CALLER,
      })
    ).status,
    204,
  );
  assert.equal(
    (
      await request(cms, env, 'DELETE', '/admin/api/items/_cms_roles/ghost', {
        caller: ADMIN_CALLER,
      })
    ).status,
    204,
  );

  // Stale cookie resolves the deleted role to empty permissions -> authenticated 403.
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/posts', { cookie }),
    403,
    'FORBIDDEN',
  );
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/_cms_users', { cookie }),
    403,
    'FORBIDDEN',
  );
});

test('non-admin cannot self-escalate via _cms_roles or create users without _cms_users write', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);

  const rolesReader = userCaller(
    { tables: { _cms_roles: ['read'] }, folders: {} },
    'mallory',
    'editor',
  );
  await expectError(
    await request(cms, env, 'PATCH', '/admin/api/items/_cms_roles/editor', {
      caller: rolesReader,
      body: { table_permissions: { '*': ['read', 'write', 'delete'] } },
    }),
    403,
    'FORBIDDEN',
  );
  await expectError(
    await request(cms, env, 'POST', '/admin/api/items/_cms_roles', {
      caller: rolesReader,
      body: { name: 'pwn', table_permissions: { '*': ['read', 'write', 'delete'] } },
    }),
    403,
    'FORBIDDEN',
  );

  const usersReader = userCaller(
    { tables: { _cms_users: ['read'], posts: ['write'] }, folders: {} },
    'mallory',
    'editor',
  );
  await expectError(
    await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
      caller: usersReader,
      body: { username: 'pwn', password: 'password123', role: 'admin' },
    }),
    403,
    'FORBIDDEN',
  );
  await expectError(
    await request(cms, env, 'PATCH', '/admin/api/items/_cms_users/root', {
      caller: usersReader,
      body: { role: 'admin' },
    }),
    403,
    'FORBIDDEN',
  );

  const roles = await request(cms, env, 'GET', '/admin/api/items/_cms_roles?select=name', {
    caller: ADMIN_CALLER,
  });
  assert.deepEqual(
    (await jsonOf(roles)).data.map((r: Row) => r.name).sort(),
    ['', 'admin'],
  );
  const users = await request(cms, env, 'GET', '/admin/api/items/_cms_users?select=username', {
    caller: ADMIN_CALLER,
  });
  assert.deepEqual((await jsonOf(users)).data, []);
});

// ============================================================================
// 4. Lockout guards
// ============================================================================

test('PATCH admin role allows removing/stripping wildcard; permission JSON validation still applies', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);

  const patch = (body: Row) =>
    request(cms, env, 'PATCH', '/admin/api/items/_cms_roles/admin', {
      caller: ADMIN_CALLER,
      body,
    });

  // The admin-role lockout guard was removed by design: stripping '*' is allowed.
  let res = await patch({
    table_permissions: { posts: ['read', 'write', 'bogus', 'read'] },
  });
  assert.equal(res.status, 200);
  let row = (await jsonOf(res)).data;
  assert.equal(row.name, 'admin');
  assert.deepEqual(JSON.parse(row.table_permissions), { posts: ['read', 'write'] });

  res = await patch({ folder_permissions: { '*': ['read', 'write'] } });
  assert.equal(res.status, 200);
  row = (await jsonOf(res)).data;
  assert.deepEqual(JSON.parse(row.folder_permissions), { '*': ['read', 'write'] });

  // JSON-string permissions are parsed and canonicalized; null clears permissions.
  res = await patch({
    table_permissions: JSON.stringify({ '*': ['read', 'delete', 'nope'] }),
  });
  assert.equal(res.status, 200);
  row = (await jsonOf(res)).data;
  assert.deepEqual(JSON.parse(row.table_permissions), { '*': ['read', 'delete'] });

  res = await patch({ table_permissions: null, folder_permissions: null });
  assert.equal(res.status, 200);
  row = (await jsonOf(res)).data;
  assert.equal(row.table_permissions, null);
  assert.equal(row.folder_permissions, null);

  // Permission JSON validation/canonicalization still applies.
  for (const body of [
    { table_permissions: 'not-json' },
    { folder_permissions: '{bad' },
    { table_permissions: [] },
    { folder_permissions: '"read"' },
    { table_permissions: 5 },
  ]) {
    await expectError(await patch(body), 400, 'VALIDATION');
  }

  assert.equal(
    (
      await request(cms, env, 'GET', '/admin/api/items/_cms_roles', {
        caller: ADMIN_CALLER,
      })
    ).status,
    200,
  );
});

test('DELETE guards: admin role, public role, and roles referenced by users', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);

  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/items/_cms_roles/admin', {
      caller: ADMIN_CALLER,
    }),
    409,
    'CONFLICT',
  );
  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/items/_cms_roles/~', {
      caller: ADMIN_CALLER,
    }),
    409,
    'CONFLICT',
  );

  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_roles', {
        caller: ADMIN_CALLER,
        body: {
          name: 'staff',
          table_permissions: { posts: ['read'] },
          folder_permissions: {},
        },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
        caller: ADMIN_CALLER,
        body: { username: 'sam', password: 'password123', role: 'staff' },
      })
    ).status,
    201,
  );
  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/items/_cms_roles/staff', {
      caller: ADMIN_CALLER,
    }),
    409,
    'CONFLICT',
  );

  assert.equal(
    (
      await request(cms, env, 'DELETE', '/admin/api/items/_cms_users/sam', {
        caller: ADMIN_CALLER,
      })
    ).status,
    204,
  );
  assert.equal(
    (
      await request(cms, env, 'DELETE', '/admin/api/items/_cms_roles/staff', {
        caller: ADMIN_CALLER,
      })
    ).status,
    204,
  );
  const roles = await request(cms, env, 'GET', '/admin/api/items/_cms_roles?select=name', {
    caller: ADMIN_CALLER,
  });
  assert.deepEqual(
    (await jsonOf(roles)).data.map((r: Row) => r.name).sort(),
    ['', 'admin'],
  );
});

test('DELETE last admin user is allowed (recovery via lifecycle.startup/hashPassword); non-admin delete works', async () => {
  const { cms, env } = makeRootCms();
  await cms.migrate(env);

  // The last-admin-user delete guard was removed by design: deleting is allowed.
  assert.equal(
    (
      await request(cms, env, 'DELETE', '/admin/api/items/_cms_users/root', {
        caller: ADMIN_CALLER,
      })
    ).status,
    204,
  );
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/_cms_users/root', {
      caller: ADMIN_CALLER,
    }),
    404,
    'NOT_FOUND',
  );
  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/items/_cms_users/root', {
      caller: ADMIN_CALLER,
    }),
    404,
    'NOT_FOUND',
  );
  assert.equal((await login(cms, env, 'root', ROOT.password)).res.status, 401);

  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
        caller: ADMIN_CALLER,
        body: { username: 'bob', password: 'password123' },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(cms, env, 'DELETE', '/admin/api/items/_cms_users/bob', {
        caller: ADMIN_CALLER,
      })
    ).status,
    204,
  );
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/_cms_users/bob', {
      caller: ADMIN_CALLER,
    }),
    404,
    'NOT_FOUND',
  );

  // A second admin user can also be removed; with guards removed it is just a delete.
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
        caller: ADMIN_CALLER,
        body: { username: 'root2', password: 'password123', role: 'admin' },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(cms, env, 'DELETE', '/admin/api/items/_cms_users/root2', {
        caller: ADMIN_CALLER,
      })
    ).status,
    204,
  );
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/_cms_users/root2', {
      caller: ADMIN_CALLER,
    }),
    404,
    'NOT_FOUND',
  );
});

// ============================================================================
// 5. Session / cookie tampering
// ============================================================================

test('login cookie attributes (HttpOnly, SameSite=Lax, Path, Max-Age, Secure iff https) and logout', async () => {
  const { cms, env } = makeRootCms();

  const httpLogin = await login(cms, env, 'root');
  assert.equal(httpLogin.res.status, 200);
  const parts = httpLogin.setCookie.split(';').map((s) => s.trim());
  assert.ok(httpLogin.setCookie.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(parts.includes('HttpOnly'));
  assert.ok(parts.includes('SameSite=Lax'));
  assert.ok(parts.includes('Path=/admin'));
  assert.ok(parts.includes('Max-Age=14400'));
  assert.equal(parts.includes('Secure'), false);
  assert.deepEqual(await jsonOf(httpLogin.res), {
    data: {
      username: 'root',
      role: 'admin',
      panel: true,
      permissions: {
        tables: { '*': ['read', 'write', 'delete'] },
        folders: { '*': ['read', 'write', 'delete'] },
      },
    },
  });

  const httpsLogin = await cms.fetch(
    new Request('https://localhost/admin/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'root', password: ROOT.password }),
    }),
    env,
  );
  assert.ok(httpsLogin);
  assert.equal(httpsLogin.status, 200);
  const httpsParts = (httpsLogin.headers.get('set-cookie') ?? '')
    .split(';')
    .map((s) => s.trim());
  assert.ok(httpsParts.includes('Secure'));
  assert.ok(httpsParts.includes('HttpOnly'));
  assert.ok(httpsParts.includes('SameSite=Lax'));
  assert.ok(httpsParts.includes('Path=/admin'));

  const logout = await request(cms, env, 'POST', '/admin/api/auth/logout');
  assert.equal(logout.status, 204);
  assert.equal(await logout.text(), '');
  const clear = logout.headers.get('set-cookie') ?? '';
  const clearParts = clear.split(';').map((s) => s.trim());
  assert.ok(clear.startsWith(`${SESSION_COOKIE}=;`));
  assert.ok(clearParts.includes('Max-Age=0'));
  assert.ok(clearParts.includes('Path=/admin'));
  assert.ok(clearParts.includes('HttpOnly'));
});

test('tampered, forged, expired, wrong-version and garbage session tokens are anonymous', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);

  const valid = await signSession({ u: 'root', r: 'admin' }, SECRET, 3600);
  const validRes = await request(cms, env, 'GET', '/admin/api/items/_cms_users', {
    cookie: `${SESSION_COOKIE}=${valid}`,
  });
  assert.equal(validRes.status, 200);

  const [payloadPart, sigPart] = valid.split('.') as [string, string];
  const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as Json;

  async function expectAnonymousCookie(token: string | null): Promise<void> {
    const opts: CallOpts =
      token === null ? {} : { cookie: `${SESSION_COOKIE}=${token}` };
    const res = await request(cms, env, 'GET', '/admin/api/items/_cms_users', opts);
    await expectError(res, 401, 'UNAUTHENTICATED');
  }

  // Flip the last payload byte: invalid HMAC -> anonymous.
  const flippedPayload =
    payloadPart.slice(0, -1) + (payloadPart.endsWith('A') ? 'B' : 'A');
  const flipped = `${flippedPayload}.${sigPart}`;
  assert.equal(await verifySession(flipped, SECRET), null);
  await expectAnonymousCookie(flipped);

  // Change payload role/user while keeping the old signature.
  const forgedPayload = Buffer.from(
    JSON.stringify({ ...payload, u: 'attacker', r: 'admin' }),
  ).toString('base64url');
  const forged = `${forgedPayload}.${sigPart}`;
  assert.equal(await verifySession(forged, SECRET), null);
  await expectAnonymousCookie(forged);

  // Signed with a different secret.
  const wrongSecret = await signSession({ u: 'root', r: 'admin' }, 'wrong-secret', 3600);
  assert.equal(await verifySession(wrongSecret, SECRET), null);
  await expectAnonymousCookie(wrongSecret);

  // Expired tokens.
  const expired = await signSession({ u: 'root', r: 'admin' }, SECRET, 1, 1000);
  assert.equal(await verifySession(expired, SECRET), null);
  await expectAnonymousCookie(expired);
  const expiredNow = await signSession({ u: 'root', r: 'admin' }, SECRET, 0);
  assert.equal(await verifySession(expiredNow, SECRET), null);
  await expectAnonymousCookie(expiredNow);

  // Valid HMAC over a payload with the wrong version.
  const wrongVPayload = Buffer.from(
    JSON.stringify({
      v: 2,
      u: 'root',
      r: 'admin',
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
  ).toString('base64url');
  const wrongVSig = createHmac('sha256', SECRET).update(wrongVPayload).digest('base64url');
  const wrongV = `${wrongVPayload}.${wrongVSig}`;
  assert.equal(await verifySession(wrongV, SECRET), null);
  await expectAnonymousCookie(wrongV);

  // Garbage tokens are treated as anonymous, never an error.
  const garbage = ['x', 'a.b', '...', 'eyJ2IjoxfQ.', '.sig', 'not-base64!!.abc'];
  for (const token of garbage) {
    assert.equal(await verifySession(token, SECRET), null);
    await expectAnonymousCookie(token);
  }
  assert.equal(await verifySession('not base64!!.abc', SECRET), null);
  // Empty cookie value and missing cookie.
  await expectAnonymousCookie('');
  await expectAnonymousCookie(null);

  await expectError(
    await request(cms, env, 'GET', '/admin/api/auth/me', {
      cookie: `${SESSION_COOKIE}=${forged}`,
    }),
    401,
    'UNAUTHENTICATED',
  );
});

test('a session cookie from user A cannot be forged into user B / admin', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'hello' });

  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_roles', {
        caller: ADMIN_CALLER,
        body: {
          name: 'member',
          table_permissions: { posts: ['read'] },
          folder_permissions: {},
        },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
        caller: ADMIN_CALLER,
        body: { username: 'alice', password: 'password123', role: 'member' },
      })
    ).status,
    201,
  );

  const aliceLogin = await login(cms, env, 'alice');
  assert.equal(aliceLogin.res.status, 200);
  const aliceCookie = aliceLogin.cookie;
  assert.deepEqual(await jsonOf(aliceLogin.res), {
    data: {
      username: 'alice',
      role: 'member',
      panel: false,
      permissions: { tables: { posts: ['read'] }, folders: {} },
    },
  });
  assert.equal(
    (await request(cms, env, 'GET', '/admin/api/items/posts', { cookie: aliceCookie })).status,
    200,
  );
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/_cms_users', { cookie: aliceCookie }),
    403,
    'FORBIDDEN',
  );
  const me = await request(cms, env, 'GET', '/admin/api/auth/me', { cookie: aliceCookie });
  assert.deepEqual(await jsonOf(me), {
    data: {
      username: 'alice',
      role: 'member',
      panel: false,
      permissions: { tables: { posts: ['read'] }, folders: {} },
    },
  });

  const tokenA = aliceCookie.slice(`${SESSION_COOKIE}=`.length);
  const [alicePayload, aliceSig] = tokenA.split('.') as [string, string];
  const rootToken = await signSession({ u: 'root', r: 'admin' }, SECRET, 3600);
  const [rootPayload, rootSig] = rootToken.split('.') as [string, string];

  const spliced1 = `${rootPayload}.${aliceSig}`;
  const spliced2 = `${alicePayload}.${rootSig}`;
  assert.equal(await verifySession(spliced1, SECRET), null);
  assert.equal(await verifySession(spliced2, SECRET), null);
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/_cms_users', {
      cookie: `${SESSION_COOKIE}=${spliced1}`,
    }),
    401,
    'UNAUTHENTICATED',
  );

  const alicePayloadJson = JSON.parse(
    Buffer.from(alicePayload, 'base64url').toString('utf8'),
  ) as Json;
  const forgedPayload = Buffer.from(
    JSON.stringify({ ...alicePayloadJson, u: 'root', r: 'admin' }),
  ).toString('base64url');
  const forged = `${forgedPayload}.${aliceSig}`;
  assert.equal(await verifySession(forged, SECRET), null);
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/_cms_users', {
      cookie: `${SESSION_COOKIE}=${forged}`,
    }),
    401,
    'UNAUTHENTICATED',
  );
});

// ============================================================================
// 6. Cache correctness / leaks
// ============================================================================

test('caller-dependent beforeQuery filter is not shared across cached callers', async () => {
  const hooks: Hook[] = [
    {
      event: 'rows.select',
      before(ctx) {
        if (ctx.input.table !== 'posts') return;
        const query = ctx.input.query;
        const owner: FilterExpr = {
          kind: 'cmp',
          column: 'author',
          op: '==',
          value: ctx.caller.username,
        };
        query.filter =
          query.filter === null
            ? owner
            : { kind: 'and', left: query.filter, right: owner };
      },
    },
  ];
  const { cms, env } = makeCms({ hooks });
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'alice-post', author: 'alice' });
  await seedPost(cms, env, { title: 'bob-post', author: 'bob' });

  const perms: RolePermissions = { tables: { posts: ['read'] }, folders: {} };
  const alice = userCaller(perms, 'alice', 'member');
  const bob = userCaller(perms, 'bob', 'member');
  const url = `/admin/api/items/posts?filter=${encodeURIComponent("title ~ 'post'")}`;

  const a1 = await jsonOf(await request(cms, env, 'GET', url, { caller: alice }));
  assert.deepEqual(a1.data.map((r: Row) => r.title), ['alice-post']);
  const b1 = await jsonOf(await request(cms, env, 'GET', url, { caller: bob }));
  assert.deepEqual(b1.data.map((r: Row) => r.title), ['bob-post']);

  // Repeated calls (cache hits) stay correctly scoped.
  const a2 = await jsonOf(await request(cms, env, 'GET', url, { caller: alice }));
  assert.deepEqual(a2.data.map((r: Row) => r.title), ['alice-post']);
  const b2 = await jsonOf(await request(cms, env, 'GET', url, { caller: bob }));
  assert.deepEqual(b2.data.map((r: Row) => r.title), ['bob-post']);

  const bAll = await jsonOf(
    await request(cms, env, 'GET', '/admin/api/items/posts', { caller: bob }),
  );
  assert.deepEqual(bAll.data.map((r: Row) => r.title), ['bob-post']);
  const aAll = await jsonOf(
    await request(cms, env, 'GET', '/admin/api/items/posts', { caller: alice }),
  );
  assert.deepEqual(aAll.data.map((r: Row) => r.title), ['alice-post']);
});

test('writes invalidate the query cache', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);

  const first = await jsonOf(
    await request(cms, env, 'GET', '/admin/api/items/posts', { caller: ADMIN_CALLER }),
  );
  assert.deepEqual(first.data, []);

  const created = await seedPost(cms, env, { title: 'new' });
  const second = await jsonOf(
    await request(cms, env, 'GET', '/admin/api/items/posts', { caller: ADMIN_CALLER }),
  );
  assert.equal(second.data.length, 1);

  const id = String(created.id);
  assert.equal(
    (
      await request(cms, env, 'PATCH', `/admin/api/items/posts/${id}`, {
        caller: ADMIN_CALLER,
        body: { title: 'updated' },
      })
    ).status,
    200,
  );
  const third = await jsonOf(
    await request(cms, env, 'GET', '/admin/api/items/posts', { caller: ADMIN_CALLER }),
  );
  assert.equal(third.data[0].title, 'updated');

  assert.equal(
    (
      await request(cms, env, 'DELETE', `/admin/api/items/posts/${id}`, {
        caller: ADMIN_CALLER,
      })
    ).status,
    204,
  );
  const fourth = await jsonOf(
    await request(cms, env, 'GET', '/admin/api/items/posts', { caller: ADMIN_CALLER }),
  );
  assert.deepEqual(fourth.data, []);
});

test('DDL invalidates schema and query caches', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'one' });

  const before = await jsonOf(
    await request(cms, env, 'GET', '/admin/api/items/posts?select=id,title', {
      caller: ADMIN_CALLER,
    }),
  );
  assert.equal(before.data.length, 1);
  assert.equal('summary' in before.data[0], false);

  const addCol = await request(cms, env, 'POST', '/admin/api/tables/posts/columns', {
    caller: ADMIN_CALLER,
    body: { name: 'summary', type: 'TEXT' },
  });
  assert.equal(addCol.status, 200);

  const afterRes = await request(
    cms,
    env,
    'GET',
    '/admin/api/items/posts?select=id,title,summary',
    { caller: ADMIN_CALLER },
  );
  assert.equal(afterRes.status, 200);
  const after = await jsonOf(afterRes);
  assert.equal(after.data.length, 1);
  assert.equal(after.data[0].summary, null);

  const schema = await request(cms, env, 'GET', '/admin/api/schema', {
    caller: ADMIN_CALLER,
  });
  const posts = (await jsonOf(schema)).data.find((s: Json) => s.name === 'posts');
  assert.ok(posts.columns.some((c: Json) => c.name === 'summary'));
});

test('permissions cache is invalidated immediately after a role edit', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'one' });

  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_roles', {
        caller: ADMIN_CALLER,
        body: {
          name: 'editor',
          table_permissions: { posts: ['read'] },
          folder_permissions: {},
        },
      })
    ).status,
    201,
  );

  const editor = await cms.as(env, 'editor');
  assert.equal(editor.caller.role, 'editor');
  assert.equal((await editor.list('posts')).data.length, 1);

  assert.equal(
    (
      await request(cms, env, 'PATCH', '/admin/api/items/_cms_roles/editor', {
        caller: ADMIN_CALLER,
        body: { table_permissions: {} },
      })
    ).status,
    200,
  );
  const editor2 = await cms.as(env, 'editor');
  await assert.rejects(() => editor2.list('posts'), isHttpError(403, 'FORBIDDEN'));

  const cookie = `${SESSION_COOKIE}=${await signSession({ u: 'eve', r: 'editor' }, SECRET, 3600)}`;
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/posts', { cookie }),
    403,
    'FORBIDDEN',
  );

  assert.equal(
    (
      await request(cms, env, 'PATCH', '/admin/api/items/_cms_roles/editor', {
        caller: ADMIN_CALLER,
        body: { table_permissions: { posts: ['read', 'write'] } },
      })
    ).status,
    200,
  );
  const editor3 = await cms.as(env, 'editor');
  assert.equal((await editor3.list('posts')).data.length, 1);
  const created = await editor3.create('posts', { title: 'by editor' });
  assert.equal(created.title, 'by editor');
});

test('afterRead hook mutation does not corrupt cached rows for the next caller', async () => {
  let calls = 0;
  const hooks: Hook[] = [
    {
      event: 'rows.select',
      after(ctx) {
        if (ctx.input.table !== 'posts') return;
        calls++;
        if (calls === 1) {
          for (const row of ctx.result) row.title = 'MUTATED';
        }
      },
    },
  ];
  const { cms, env } = makeCms({ hooks });
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'original' });

  const first = await jsonOf(
    await request(cms, env, 'GET', '/admin/api/items/posts', { caller: ADMIN_CALLER }),
  );
  assert.equal(first.data[0].title, 'MUTATED');
  const second = await jsonOf(
    await request(cms, env, 'GET', '/admin/api/items/posts', { caller: ADMIN_CALLER }),
  );
  assert.equal(second.data[0].title, 'original');
  const third = await jsonOf(
    await request(cms, env, 'GET', '/admin/api/items/posts', { caller: ADMIN_CALLER }),
  );
  assert.equal(third.data[0].title, 'original');
});

test('cache disabled mode observes out-of-band SQL changes immediately', async () => {
  const { cms, env, config } = makeCms({ cache: { enabled: false } });
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'first' });
  const client = await cms.admin(env);

  assert.equal((await client.list('posts')).data.length, 1);
  await config.sql.run('INSERT INTO posts (title, author) VALUES (?, ?)', [
    'second',
    'raw',
  ]);
  assert.equal((await client.list('posts')).data.length, 2);
  await config.sql.run('UPDATE posts SET title = ? WHERE title = ?', ['changed', 'first']);
  const titles = (await client.list('posts')).data
    .map((r: Row) => r.title)
    .sort();
  assert.deepEqual(titles, ['changed', 'second']);
});

// ============================================================================
// 7. File path / permission edges
// ============================================================================

test('normalizeKey and normalizePrefix reject traversal, empties, backslashes and control chars', () => {
  assert.equal(normalizeKey('a/b.txt'), 'a/b.txt');
  assert.equal(normalizeKey('/a/b.txt'), 'a/b.txt');
  assert.equal(normalizeKey('///a/b'), 'a/b');
  assert.equal(normalizeKey('...'), '...');
  assert.equal(normalizeKey('a'.repeat(1024)), 'a'.repeat(1024));

  const badKeys = [
    '',
    '/',
    '..',
    '.',
    'a/..',
    '../a',
    'a/./b',
    'a//b',
    'a/',
    'a\\b',
    'a\x00b',
    'a\nb',
    'a\x1fb',
    'a'.repeat(1025),
  ];
  for (const bad of badKeys) {
    assert.throws(
      () => normalizeKey(bad),
      (err: unknown) => err instanceof HttpError && err.status === 400 && err.code === 'VALIDATION',
      `normalizeKey should reject ${JSON.stringify(bad)}`,
    );
  }

  assert.equal(normalizePrefix(''), '');
  assert.equal(normalizePrefix('/'), '');
  assert.equal(normalizePrefix('media'), 'media/');
  assert.equal(normalizePrefix('media/'), 'media/');
  assert.equal(normalizePrefix('/media/sub'), 'media/sub/');
  assert.equal(normalizePrefix('media/sub/'), 'media/sub/');
  assert.equal(normalizePrefix('a'.repeat(1023)), `${'a'.repeat(1023)}/`);

  const badPrefixes = [
    '..',
    '../',
    'a/../b',
    'a/./b',
    'a//b',
    'a\\b',
    'a\x00b',
    'a'.repeat(1024),
  ];
  for (const bad of badPrefixes) {
    assert.throws(
      () => normalizePrefix(bad),
      (err: unknown) => err instanceof HttpError && err.status === 400 && err.code === 'VALIDATION',
      `normalizePrefix should reject ${JSON.stringify(bad)}`,
    );
  }
});

test('HTTP traversal, encoded traversal, bad keys and directory-like keys are 400', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);

  const putFile = (path: string, caller: Caller = ADMIN_CALLER) =>
    request(cms, env, 'PUT', path, {
      caller,
      rawBody: 'x',
      headers: { 'content-type': 'text/plain' },
    });

  assert.equal((await putFile('/admin/api/files/media/ok.txt')).status, 200);

  const badPaths = [
    '/admin/api/files/%2e%2e%2fetc%2fpasswd',
    '/admin/api/files/media%2f..%2fsecret.txt',
    '/admin/api/files/a%5cb',
    '/admin/api/files/bad%01name',
    '/admin/api/files/a//b',
    '/admin/api/files/dir/',
  ];
  for (const path of badPaths) {
    await expectError(await putFile(path), 400, 'VALIDATION');
  }

  // Trailing-slash empty key form reaches the wildcard route and validates the key.
  await expectError(await putFile('/admin/api/files/'), 400, 'VALIDATION');

  // Path validation precedes permission checks, even for anonymous callers.
  await expectError(
    await request(cms, env, 'GET', '/admin/api/files/%2e%2e%2fetc%2fpasswd'),
    400,
    'VALIDATION',
  );

  // DELETE / HEAD on directory-like keys reject trailing slash.
  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/files/dir/', { caller: ADMIN_CALLER }),
    400,
    'VALIDATION',
  );
  const headDir = await request(cms, env, 'HEAD', '/admin/api/files/dir/', {
    caller: ADMIN_CALLER,
  });
  assert.equal(headDir.status, 400);

  // Directory listing works; invalid percent encoding is a 404 no-match.
  const dir = await request(cms, env, 'GET', '/admin/api/files/dir/', {
    caller: ADMIN_CALLER,
  });
  assert.equal(dir.status, 200);
  assert.deepEqual((await jsonOf(dir)).data, []);
  await expectError(
    await request(cms, env, 'GET', '/admin/api/files/%ZZ', { caller: ADMIN_CALLER }),
    404,
    'NOT_FOUND',
  );
});

test('folder permissions enforce prefix boundaries and longest-prefix override', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);

  const adminPut = (key: string) =>
    request(cms, env, 'PUT', `/admin/api/files/${key}`, {
      caller: ADMIN_CALLER,
      rawBody: key,
      headers: { 'content-type': 'text/plain' },
    });
  for (const key of ['media/a.txt', 'media2/b.txt', 'media/private/x.txt', 'root.txt']) {
    assert.equal((await adminPut(key)).status, 200);
  }

  const mediaRole = userCaller(
    { tables: {}, folders: { 'media/': ['read', 'write', 'delete'] } },
    'mia',
    'media',
  );
  assert.equal(
    (await request(cms, env, 'GET', '/admin/api/files/media/a.txt', { caller: mediaRole })).status,
    200,
  );
  // media/ must not grant media2/*, the key "media", or root files.
  await expectError(
    await request(cms, env, 'GET', '/admin/api/files/media2/b.txt', { caller: mediaRole }),
    403,
    'FORBIDDEN',
  );
  await expectError(
    await request(cms, env, 'PUT', '/admin/api/files/media2/new.txt', {
      caller: mediaRole,
      rawBody: 'x',
      headers: { 'content-type': 'text/plain' },
    }),
    403,
    'FORBIDDEN',
  );
  await expectError(
    await request(cms, env, 'PUT', '/admin/api/files/media', {
      caller: mediaRole,
      rawBody: 'x',
      headers: { 'content-type': 'text/plain' },
    }),
    403,
    'FORBIDDEN',
  );
  await expectError(
    await request(cms, env, 'GET', '/admin/api/files/root.txt', { caller: mediaRole }),
    403,
    'FORBIDDEN',
  );

  assert.equal(
    (
      await request(cms, env, 'PUT', '/admin/api/files/media/owned.txt', {
        caller: mediaRole,
        rawBody: 'mine',
        headers: { 'content-type': 'text/plain' },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(cms, env, 'GET', '/admin/api/files/media/owned.txt', { caller: mediaRole })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(cms, env, 'DELETE', '/admin/api/files/media/owned.txt', {
        caller: mediaRole,
      })
    ).status,
    204,
  );
  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/files/media2/b.txt', { caller: mediaRole }),
    403,
    'FORBIDDEN',
  );

  // Longest matching prefix wins even when it is more restrictive.
  const splitRole = userCaller(
    {
      tables: {},
      folders: { 'media/': ['read', 'write'], 'media/private/': ['write'] },
    },
    'sam',
    'split',
  );
  assert.equal(
    (await request(cms, env, 'GET', '/admin/api/files/media/a.txt', { caller: splitRole })).status,
    200,
  );
  await expectError(
    await request(cms, env, 'GET', '/admin/api/files/media/private/x.txt', { caller: splitRole }),
    403,
    'FORBIDDEN',
  );
  assert.equal(
    (
      await request(cms, env, 'PUT', '/admin/api/files/media/private/y.txt', {
        caller: splitRole,
        rawBody: 'y',
        headers: { 'content-type': 'text/plain' },
      })
    ).status,
    200,
  );
});

test('root file listing filters by read permission and denies callers without any folder read', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);
  for (const key of ['media/a.txt', 'media2/b.txt', 'root.txt']) {
    assert.equal(
      (
        await request(cms, env, 'PUT', `/admin/api/files/${key}`, {
          caller: ADMIN_CALLER,
          rawBody: key,
          headers: { 'content-type': 'text/plain' },
        })
      ).status,
      200,
    );
  }

  const readMedia = userCaller(
    { tables: {}, folders: { 'media/': ['read'] } },
    'rita',
    'reader',
  );
  const res = await request(cms, env, 'GET', '/admin/api/files', { caller: readMedia });
  assert.equal(res.status, 200);
  assert.deepEqual(
    (await jsonOf(res)).data.map((e: Json) => e.key),
    ['media/'],
  );

  const adminRoot = await request(cms, env, 'GET', '/admin/api/files', {
    caller: ADMIN_CALLER,
  });
  assert.deepEqual(
    (await jsonOf(adminRoot)).data.map((e: Json) => e.key).sort(),
    ['media/', 'media2/', 'root.txt'],
  );

  await expectError(
    await request(cms, env, 'GET', '/admin/api/files'),
    401,
    'UNAUTHENTICATED',
  );
  await expectError(
    await request(cms, env, 'GET', '/admin/api/files/', { caller: anonCaller() }),
    401,
    'UNAUTHENTICATED',
  );
  const writeOnly = userCaller(
    { tables: {}, folders: { 'media/': ['write'] } },
    'wanda',
    'writer',
  );
  await expectError(
    await request(cms, env, 'GET', '/admin/api/files', { caller: writeOnly }),
    403,
    'FORBIDDEN',
  );

  for (const q of ['limit=0', 'limit=-1', 'limit=abc']) {
    await expectError(
      await request(cms, env, 'GET', `/admin/api/files/?${q}`, { caller: ADMIN_CALLER }),
      400,
      'VALIDATION',
    );
  }
  assert.equal(
    (
      await request(cms, env, 'GET', '/admin/api/files/?limit=999999', {
        caller: ADMIN_CALLER,
      })
    ).status,
    200,
  );
});

test('Range requests, If-None-Match and oversized headers are handled safely', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);
  const content = 'hello world';
  assert.equal(
    (
      await request(cms, env, 'PUT', '/admin/api/files/media/a.txt', {
        caller: ADMIN_CALLER,
        rawBody: content,
        headers: { 'content-type': 'text/plain' },
      })
    ).status,
    200,
  );

  const head = await request(cms, env, 'HEAD', '/admin/api/files/media/a.txt', {
    caller: ADMIN_CALLER,
  });
  assert.equal(head.status, 200);
  const etag = head.headers.get('etag');
  assert.ok(etag && etag.startsWith('"') && etag.endsWith('"'));
  assert.equal(head.headers.get('accept-ranges'), 'bytes');

  const getRange = (range: string) =>
    request(cms, env, 'GET', '/admin/api/files/media/a.txt', {
      caller: ADMIN_CALLER,
      headers: { range },
    });

  const r1 = await getRange('bytes=0-4');
  assert.equal(r1.status, 206);
  assert.equal(r1.headers.get('content-range'), 'bytes 0-4/11');
  assert.equal(r1.headers.get('content-length'), '5');
  assert.equal(await r1.text(), 'hello');

  const r2 = await getRange('bytes=6-');
  assert.equal(r2.status, 206);
  assert.equal(r2.headers.get('content-range'), 'bytes 6-10/11');
  assert.equal(await r2.text(), 'world');

  const r3 = await getRange('bytes=0-0');
  assert.equal(r3.status, 206);
  assert.equal(await r3.text(), 'h');

  const r4 = await getRange('bytes=0-9999');
  assert.equal(r4.status, 206);
  assert.equal(r4.headers.get('content-range'), 'bytes 0-10/11');
  assert.equal(await r4.text(), content);

  for (const range of [
    'bytes=-5',
    'bytes=0-1,3-4',
    'bytes=abc',
    'bytes=11-',
    'bytes=5-2',
    'bytes=999999999999999999999-',
    `bytes=${'9'.repeat(5000)}x`,
  ]) {
    const bad = await getRange(range);
    assert.equal(bad.status, 416, `range ${range}`);
    assert.equal(bad.headers.get('content-range'), 'bytes */11');
    const body = await jsonOf(bad);
    assert.equal(body.error.code, 'VALIDATION');
  }

  const getInm = (ifNoneMatch: string) =>
    request(cms, env, 'GET', '/admin/api/files/media/a.txt', {
      caller: ADMIN_CALLER,
      headers: { 'if-none-match': ifNoneMatch },
    });

  const exact = await getInm(etag!);
  assert.equal(exact.status, 304);
  assert.equal(await exact.text(), '');

  const star = await getInm('*');
  assert.equal(star.status, 304);
  assert.equal(await star.text(), '');

  // Weak comparison is not implemented; the engine only issues strong ETags.
  const weak = await getInm(`W/${etag!}`);
  assert.equal(weak.status, 200);
  assert.equal(await weak.text(), content);

  const garbage = await getInm('garbage');
  assert.equal(garbage.status, 200);
  assert.equal(await garbage.text(), content);

  // Oversized headers neither crash nor accidentally match.
  const hugeInm = await getInm('a'.repeat(10000));
  assert.equal(hugeInm.status, 200);
  assert.equal(await hugeInm.text(), content);

  const hugeRange = await getRange(`bytes=${'z'.repeat(10000)}`);
  assert.equal(hugeRange.status, 416);
  await hugeRange.text();

  const hugeOther = await request(cms, env, 'GET', '/admin/api/items/_cms_users', {
    caller: ADMIN_CALLER,
    headers: { 'x-huge-header': 'a'.repeat(10000) },
  });
  assert.equal(hugeOther.status, 200);
});

// ============================================================================
// 8. Input hardening
// ============================================================================

test('filter complexity limits: depth 100 allowed, depth/token/node caps return 400 never 500/RangeError', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'deep' });

  const getFilter = (filter: string) =>
    request(
      cms,
      env,
      'GET',
      `/admin/api/items/posts?filter=${encodeURIComponent(filter)}`,
      { caller: ADMIN_CALLER },
    );

  // Depth 100 is allowed (both parenthesized and unary nesting).
  const depth100 = `${'('.repeat(100)}id == 1${')'.repeat(100)}`;
  const r1 = await getFilter(depth100);
  assert.equal(r1.status, 200);
  assert.equal((await jsonOf(r1)).data.length, 1);

  const notDepth100 = `${'!'.repeat(100)}id == 1`;
  const r2 = await getFilter(notDepth100);
  assert.equal(r2.status, 200);
  assert.equal((await jsonOf(r2)).data.length, 1);

  // Depth 101 exceeds max depth 100 -> VALIDATION 400.
  for (const tooDeep of [
    `${'('.repeat(101)}id == 1${')'.repeat(101)}`,
    `${'!'.repeat(101)}id == 1`,
  ]) {
    await expectError(await getFilter(tooDeep), 400, 'VALIDATION');
  }

  // Extreme nesting never crashes the process or returns 500/RangeError.
  const extreme = `${'('.repeat(5000)}id == 1${')'.repeat(5000)}`;
  await expectError(await getFilter(extreme), 400, 'VALIDATION');

  const unbalanced = `${'('.repeat(200)}id == 1`;
  await expectError(await getFilter(unbalanced), 400, 'VALIDATION');

  // AST node cap (>2000 nodes) with fewer than 4096 tokens: huge && chain.
  const hugeChain = `${'id == 1 && '.repeat(1001)}id == 1`;
  await expectError(await getFilter(hugeChain), 400, 'VALIDATION');

  // Token cap (>4096 tokens).
  const hugeOrChain = `${'id == 1 || '.repeat(1100)}id == 1`;
  await expectError(await getFilter(hugeOrChain), 400, 'VALIDATION');
  await expectError(await getFilter(`${'!'.repeat(5000)}id == 1`), 400, 'VALIDATION');

  // Normal filters still work after hostile inputs.
  const normal = await getFilter("title == 'deep'");
  assert.equal(normal.status, 200);
  assert.equal((await jsonOf(normal)).data.length, 1);
  const after = await request(cms, env, 'GET', '/admin/api/items/posts', {
    caller: ADMIN_CALLER,
  });
  assert.equal(after.status, 200);
  assert.equal((await jsonOf(after)).data.length, 1);
});

test('limit/offset validation: safe large limit clamps, unsafe/invalid integers 400', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'one' });

  // A safe (<= 2^53-1) but large limit still clamps to maxLimit.
  const safeLargeLimit = await request(
    cms,
    env,
    'GET',
    '/admin/api/items/posts?limit=999999999999',
    { caller: ADMIN_CALLER },
  );
  assert.equal(safeLargeLimit.status, 200);
  assert.equal((await jsonOf(safeLargeLimit)).meta.limit, 200);

  // A safe huge offset is accepted (returns no rows, never a driver error).
  const safeHugeOffset = await request(
    cms,
    env,
    'GET',
    '/admin/api/items/posts?offset=9007199254740991',
    { caller: ADMIN_CALLER },
  );
  assert.equal(safeHugeOffset.status, 200);
  assert.deepEqual((await jsonOf(safeHugeOffset)).data, []);

  const zero = await request(cms, env, 'GET', '/admin/api/items/posts?limit=0', {
    caller: ADMIN_CALLER,
  });
  assert.equal(zero.status, 200);
  const zeroBody = await jsonOf(zero);
  assert.deepEqual(zeroBody.data, []);
  assert.equal(zeroBody.meta.limit, 0);

  // Unsafe digit strings (>= 2^53, e.g. 21/30 digits) are rejected as 400.
  for (const q of [
    'limit=-1',
    'limit=1.5',
    'limit=NaN',
    'limit=Infinity',
    'limit=abc',
    'limit=999999999999999999999',
    'limit=9007199254740992',
    'offset=-1',
    'offset=1.5',
    'offset=NaN',
    'offset=1e3',
    'offset=%2B1',
    'offset=999999999999999999999',
    'offset=9007199254740992',
  ]) {
    await expectError(
      await request(cms, env, 'GET', `/admin/api/items/posts?${q}`, { caller: ADMIN_CALLER }),
      400,
      'VALIDATION',
    );
  }

  const client = await cms.admin(env);
  await assert.rejects(() => client.list('posts', { limit: -1 }), isHttpError(400, 'VALIDATION'));
  await assert.rejects(() => client.list('posts', { limit: 1.5 }), isHttpError(400, 'VALIDATION'));
  await assert.rejects(
    () => client.list('posts', { limit: Number.NaN }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => client.list('posts', { limit: Number.MAX_SAFE_INTEGER + 1 }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => client.list('posts', { limit: 999999999999999999999 }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(() => client.list('posts', { offset: -1 }), isHttpError(400, 'VALIDATION'));
  await assert.rejects(
    () => client.list('posts', { offset: 999999999999999999999 }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => client.list('posts', { offset: Number.MAX_SAFE_INTEGER + 1 }),
    isHttpError(400, 'VALIDATION'),
  );
  assert.equal((await client.list('posts', { limit: 999999 })).meta.limit, 200);
  assert.equal(
    (await client.list('posts', { limit: 999999999999 })).meta.limit,
    200,
  );
});

test('huge offset returns 400 VALIDATION, never 500 INTERNAL', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'one' });

  const res = await request(
    cms,
    env,
    'GET',
    '/admin/api/items/posts?offset=999999999999999999999',
    { caller: ADMIN_CALLER },
  );
  await expectError(res, 400, 'VALIDATION');

  const res2 = await request(
    cms,
    env,
    'GET',
    '/admin/api/items/posts?offset=9223372036854775808',
    { caller: ADMIN_CALLER },
  );
  await expectError(res2, 400, 'VALIDATION');

  const client = await cms.admin(env);
  await assert.rejects(
    () => client.list('posts', { offset: 999999999999999999999 }),
    isHttpError(400, 'VALIDATION'),
  );
});

test('empty/unquoted/unicode filters and unknown query parameters are safe', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: "O'Brien café ☕", author: 'alice' });
  await seedPost(cms, env, { title: 'plain', author: 'bob' });

  const empty = await request(cms, env, 'GET', '/admin/api/items/posts?filter=', {
    caller: ADMIN_CALLER,
  });
  assert.equal(empty.status, 200);
  assert.equal((await jsonOf(empty)).data.length, 2);

  const exactQ = "title == 'O''Brien café ☕'";
  const exact = await request(
    cms,
    env,
    'GET',
    `/admin/api/items/posts?filter=${encodeURIComponent(exactQ)}`,
    { caller: ADMIN_CALLER },
  );
  assert.equal(exact.status, 200);
  const exactRows = (await jsonOf(exact)).data;
  assert.equal(exactRows.length, 1);
  assert.equal(exactRows[0].title, "O'Brien café ☕");

  const doubleQuoted = 'title == "O\'Brien café ☕"';
  const dq = await request(
    cms,
    env,
    'GET',
    `/admin/api/items/posts?filter=${encodeURIComponent(doubleQuoted)}`,
    { caller: ADMIN_CALLER },
  );
  assert.equal(dq.status, 200);
  assert.equal((await jsonOf(dq)).data.length, 1);

  const contains = await request(
    cms,
    env,
    'GET',
    `/admin/api/items/posts?filter=${encodeURIComponent("title ~ 'café'")}`,
    { caller: ADMIN_CALLER },
  );
  assert.equal(contains.status, 200);
  assert.equal((await jsonOf(contains)).data.length, 1);

  const emoji = await request(
    cms,
    env,
    'GET',
    `/admin/api/items/posts?filter=${encodeURIComponent("title == '💾'")}`,
    { caller: ADMIN_CALLER },
  );
  assert.equal(emoji.status, 200);
  assert.deepEqual((await jsonOf(emoji)).data, []);

  const unknown = await request(
    cms,
    env,
    'GET',
    '/admin/api/items/posts?foo=bar&limitx=5&filter=',
    { caller: ADMIN_CALLER },
  );
  assert.equal(unknown.status, 200);
  assert.equal((await jsonOf(unknown)).data.length, 2);
});

test('invalid bodies, wrong methods (405 + Allow), and unknown API paths', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);

  for (const raw of ['{bad', '[]', 'null', '"str"', '5', 'true']) {
    const res = await request(cms, env, 'POST', '/admin/api/items/posts', {
      caller: ADMIN_CALLER,
      rawBody: raw,
      headers: { 'content-type': 'application/json' },
    });
    await expectError(res, 400, 'VALIDATION');
  }
  await expectError(
    await request(cms, env, 'PATCH', '/admin/api/items/posts/1', {
      caller: ADMIN_CALLER,
      rawBody: '{bad',
      headers: { 'content-type': 'application/json' },
    }),
    400,
    'VALIDATION',
  );

  await expect405(
    await request(cms, env, 'PUT', '/admin/api/items/posts', { caller: ADMIN_CALLER }),
    ['GET', 'POST'],
  );
  await expect405(
    await request(cms, env, 'DELETE', '/admin/api/items/posts', { caller: ADMIN_CALLER }),
    ['GET', 'POST'],
  );
  await expect405(
    await request(cms, env, 'POST', '/admin/api/items/posts/1', { caller: ADMIN_CALLER }),
    ['DELETE', 'GET', 'PATCH'],
  );
  await expect405(
    await request(cms, env, 'POST', '/admin/api/schema', { caller: ADMIN_CALLER }),
    ['GET'],
  );
  await expect405(
    await request(cms, env, 'GET', '/admin/api/auth/login', { caller: ADMIN_CALLER }),
    ['POST'],
  );
  await expect405(
    await request(cms, env, 'PATCH', '/admin/api/files/media/a.txt', {
      caller: ADMIN_CALLER,
    }),
    ['DELETE', 'GET', 'HEAD', 'PUT'],
  );

  await expectError(
    await request(cms, env, 'GET', '/admin/api/nope', { caller: ADMIN_CALLER }),
    404,
    'NOT_FOUND',
  );
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items', { caller: ADMIN_CALLER }),
    404,
    'NOT_FOUND',
  );

  const outside = await cms.fetch(new Request(`${BASE}/outside`, { method: 'GET' }), env);
  assert.equal(outside, null);
});

test('bare /files considers wildcard routes for Allow and non-GET methods', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);

  const patchRes = await request(cms, env, 'PATCH', '/admin/api/files', {
    caller: ADMIN_CALLER,
  });
  const allow = (patchRes.headers.get('allow') ?? '')
    .split(',')
    .map((s) => s.trim())
    .sort();
  await expectError(patchRes, 405, 'METHOD_NOT_ALLOWED');
  assert.deepEqual(allow, ['DELETE', 'GET', 'HEAD', 'PUT']);

  // PUT/DELETE on /files have an empty key, which validate as 400 via the wildcard route.
  const putRes = await request(cms, env, 'PUT', '/admin/api/files', {
    caller: ADMIN_CALLER,
    rawBody: 'x',
    headers: { 'content-type': 'text/plain' },
  });
  await expectError(putRes, 400, 'VALIDATION');
  const deleteRes = await request(cms, env, 'DELETE', '/admin/api/files', {
    caller: ADMIN_CALLER,
  });
  await expectError(deleteRes, 400, 'VALIDATION');
  const headRes = await request(cms, env, 'HEAD', '/admin/api/files', {
    caller: ADMIN_CALLER,
  });
  assert.equal(headRes.status, 400);
});

test('non-HttpError from a hook returns 500 INTERNAL with exact message and no leaks', async () => {
  const hooks: Hook[] = [
    {
      event: 'rows.select',
      before(ctx) {
        if (ctx.input.table === 'posts') {
          throw new Error('boom SELECT password_hash FROM _cms_users at secret.ts:42');
        }
      },
    },
  ];
  const { cms, env } = makeCms({ hooks });
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'one' });

  const res = await request(cms, env, 'GET', '/admin/api/items/posts', {
    caller: ADMIN_CALLER,
  });
  assert.equal(res.status, 500);
  assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), {
    error: { code: 'INTERNAL', message: 'Internal error' },
  });
  assert.equal(text.includes('boom'), false);
  assert.equal(text.includes('SELECT'), false);
  assert.equal(text.includes('secret.ts'), false);
  assert.equal(/\bat\b/.test(text), false);
});

// ============================================================================
// 9. Constraint mapping via items
// ============================================================================

test('UNIQUE -> 409 CONFLICT; NOT NULL -> 400 VALIDATION', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);

  await expectError(
    await request(cms, env, 'POST', '/admin/api/items/posts', {
      caller: ADMIN_CALLER,
      body: {},
    }),
    400,
    'VALIDATION',
  );
  await expectError(
    await request(cms, env, 'POST', '/admin/api/items/posts', {
      caller: ADMIN_CALLER,
      body: { author: 'only author' },
    }),
    400,
    'VALIDATION',
  );
  const created = await seedPost(cms, env, { title: 'ok' });
  await expectError(
    await request(cms, env, 'PATCH', `/admin/api/items/posts/${String(created.id)}`, {
      caller: ADMIN_CALLER,
      body: { title: null },
    }),
    400,
    'VALIDATION',
  );

  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
        caller: ADMIN_CALLER,
        body: { username: 'alice', password: 'password123', email: 'alice@example.com' },
      })
    ).status,
    201,
  );
  await expectError(
    await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
      caller: ADMIN_CALLER,
      body: { username: 'alice', password: 'password123' },
    }),
    409,
    'CONFLICT',
  );
  await expectError(
    await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
      caller: ADMIN_CALLER,
      body: { username: 'ALICE', password: 'password123' },
    }),
    409,
    'CONFLICT',
  );
  await expectError(
    await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
      caller: ADMIN_CALLER,
      body: { username: 'alice2', password: 'password123', email: 'alice@example.com' },
    }),
    409,
    'CONFLICT',
  );
  await expectError(
    await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
      caller: ADMIN_CALLER,
      body: { username: 'alice3', password: 'password123', email: 'ALICE@EXAMPLE.COM' },
    }),
    409,
    'CONFLICT',
  );

  const users = await request(cms, env, 'GET', '/admin/api/items/_cms_users?select=username', {
    caller: ADMIN_CALLER,
  });
  assert.deepEqual(
    (await jsonOf(users)).data.map((r: Row) => r.username),
    ['alice'],
  );
});

test('composite-PK PATCH/DELETE -> 400; unknown tables -> 404; system DDL -> 400 even with *', async () => {
  const { cms, env, config } = makeCms();
  await createPosts(cms, env);
  await cms.migrate(env);

  await config.sql.exec(
    'CREATE TABLE pairs (a TEXT NOT NULL, b TEXT NOT NULL, PRIMARY KEY (a, b))',
  );
  const pairInsert = await request(cms, env, 'POST', '/admin/api/items/pairs', {
    caller: ADMIN_CALLER,
    body: { a: '1', b: '2' },
  });
  assert.equal(pairInsert.status, 201);
  for (const method of ['GET', 'PATCH', 'DELETE']) {
    const opts: CallOpts =
      method === 'PATCH'
        ? { caller: ADMIN_CALLER, body: { b: '3' } }
        : { caller: ADMIN_CALLER };
    await expectError(
      await request(cms, env, method, '/admin/api/items/pairs/1', opts),
      400,
      'VALIDATION',
    );
  }

  const unknownCalls: Array<[string, string, CallOpts]> = [
    ['GET', '/admin/api/items/nope', { caller: ADMIN_CALLER }],
    ['GET', '/admin/api/items/nope/1', { caller: ADMIN_CALLER }],
    ['POST', '/admin/api/items/nope', { caller: ADMIN_CALLER, body: { x: 1 } }],
    ['PATCH', '/admin/api/items/nope/1', { caller: ADMIN_CALLER, body: { x: 1 } }],
    ['DELETE', '/admin/api/items/nope/1', { caller: ADMIN_CALLER }],
  ];
  for (const [method, path, opts] of unknownCalls) {
    await expectError(await request(cms, env, method, path, opts), 404, 'NOT_FOUND');
  }

  const ddlCalls: Array<[string, string, CallOpts]> = [
    ['DELETE', '/admin/api/tables/_cms_users', { caller: ADMIN_CALLER }],
    ['DELETE', '/admin/api/tables/_cms_roles', { caller: ADMIN_CALLER }],
    [
      'POST',
      '/admin/api/tables/_cms_users/columns',
      { caller: ADMIN_CALLER, body: { name: 'evil', type: 'TEXT' } },
    ],
    [
      'DELETE',
      '/admin/api/tables/_cms_users/columns/password_hash',
      { caller: ADMIN_CALLER },
    ],
    [
      'POST',
      '/admin/api/tables/_cms_users/indexes',
      { caller: ADMIN_CALLER, body: { columns: ['role'] } },
    ],
    [
      'POST',
      '/admin/api/tables',
      {
        caller: ADMIN_CALLER,
        body: { name: '_cms_evil', columns: [{ name: 'a', type: 'TEXT' }] },
      },
    ],
    [
      'POST',
      '/admin/api/tables',
      {
        caller: ADMIN_CALLER,
        body: { name: 'sqlite_master', columns: [{ name: 'a', type: 'TEXT' }] },
      },
    ],
    ['DELETE', '/admin/api/tables/sqlite_master', { caller: ADMIN_CALLER }],
  ];
  for (const [method, path, opts] of ddlCalls) {
    await expectError(await request(cms, env, method, path, opts), 400, 'VALIDATION');
  }

  // System schema and seeding remain intact.
  const cols = await config.sql.all<Row>('PRAGMA table_info(_cms_users)');
  assert.ok(cols.some((c) => c.name === 'password_hash'));
  const roles = await request(cms, env, 'GET', '/admin/api/items/_cms_roles?select=name', {
    caller: ADMIN_CALLER,
  });
  assert.deepEqual(
    (await jsonOf(roles)).data.map((r: Row) => r.name).sort(),
    ['', 'admin'],
  );

  // DDL permission checks still apply to non-permitted callers.
  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/tables/posts', {
      caller: userCaller({ tables: { posts: ['read'] }, folders: {} }),
    }),
    403,
    'FORBIDDEN',
  );
});

// ============================================================================
// 10. Internal caller paths
// ============================================================================

test('fetch with opts.caller uses that caller and ignores cookies', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);

  const created = await request(cms, env, 'POST', '/admin/api/items/posts', {
    caller: ADMIN_CALLER,
    cookie: 'cms_session=garbage',
    body: { title: 'internal' },
  });
  assert.equal(created.status, 201);
  assert.ok((await jsonOf(created)).data.id !== undefined);

  const list = await request(cms, env, 'GET', '/admin/api/items/posts', {
    caller: ADMIN_CALLER,
    cookie: 'cms_session=garbage',
  });
  assert.equal(list.status, 200);
  assert.equal((await jsonOf(list)).data.length, 1);

  // A restricted caller is not elevated by an admin cookie (cookie is skipped).
  const restricted = userCaller(
    { tables: { posts: ['read'] }, folders: {} },
    'limited',
    'member',
  );
  const adminToken = await signSession({ u: 'root', r: 'admin' }, SECRET, 3600);
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/_cms_users', {
      caller: restricted,
      cookie: `${SESSION_COOKIE}=${adminToken}`,
    }),
    403,
    'FORBIDDEN',
  );
  assert.equal(
    (
      await request(cms, env, 'GET', '/admin/api/items/posts', {
        caller: restricted,
        cookie: 'cms_session=garbage',
      })
    ).status,
    200,
  );
});

test('anonymous connect denied; asUser missing -> 404; internal callers still hit system hooks', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'public? no' });

  const anon = await cms.connect(env);
  assert.equal(anon.caller.system, false);
  assert.equal(anon.caller.username, null);
  assert.equal(anon.caller.role, '');
  assert.deepEqual(await anon.schema(), []);
  await assert.rejects(() => anon.list('posts'), isHttpError(401, 'UNAUTHENTICATED'));
  await assert.rejects(() => anon.get('posts', 1), isHttpError(401, 'UNAUTHENTICATED'));
  await assert.rejects(() => anon.files.list(''), isHttpError(401, 'UNAUTHENTICATED'));

  await assert.rejects(
    () => cms.asUser(env, 'ghost'),
    isHttpError(404, 'NOT_FOUND'),
  );

  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_roles', {
        caller: ADMIN_CALLER,
        body: {
          name: 'reader',
          table_permissions: { posts: ['read'] },
          folder_permissions: {},
        },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
        caller: ADMIN_CALLER,
        body: { username: 'carol', password: 'password123', role: 'reader' },
      })
    ).status,
    201,
  );

  const carol = await cms.asUser(env, 'carol');
  assert.equal(carol.caller.username, 'carol');
  assert.equal(carol.caller.role, 'reader');
  assert.equal(carol.caller.system, false);
  assert.equal((await carol.list('posts')).data.length, 1);
  await assert.rejects(
    () => carol.create('posts', { title: 'nope' }),
    isHttpError(403, 'FORBIDDEN'),
  );

  const admin = await cms.admin(env);
  const listed = await admin.list('_cms_users');
  assert.equal(listed.data.length, 1);
  assert.equal('password_hash' in listed.data[0]!, false);
  const carolRecord = await admin.get('_cms_users', 'carol');
  assert.ok(carolRecord);
  assert.equal('password_hash' in carolRecord!, false);
  await assert.rejects(
    () => admin.list('_cms_users', { select: ['password_hash'] }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => admin.list('_cms_users', { filter: "password_hash == 'x'" }),
    isHttpError(400, 'VALIDATION'),
  );

  const schemas = await admin.schema();
  const usersSchema = schemas.find((s) => s.name === '_cms_users');
  assert.ok(usersSchema);
  assert.equal(
    usersSchema!.columns.some((c) => c.name === 'password_hash'),
    false,
  );

  await assert.rejects(() => admin.get('nope', 1), isHttpError(404));
  await assert.rejects(() => admin.remove('nope', 1), isHttpError(404));

  // A caller object with system semantics and explicit permissions works through fetch.
  const explicit = makeCaller('role', { tables: { posts: ['read'] }, folders: {} });
  assert.equal(
    (
      await request(cms, env, 'GET', '/admin/api/items/posts', {
        caller: explicit,
      })
    ).status,
    200,
  );
});

// ============================================================================
// 11. Wave A/B regression hardening
// ============================================================================

test('case-insensitive _CMS_USERS/_cms_Users hide password_hash and enforce hashing/validation', async () => {
  const { cms, env, config } = makeCms();
  await cms.migrate(env);

  const createRes = await request(cms, env, 'POST', '/admin/api/items/_CMS_USERS', {
    caller: ADMIN_CALLER,
    body: { username: 'Alice', password: 'password123', email: 'alice@example.com' },
  });
  assert.equal(createRes.status, 201);
  const createText = await createRes.text();
  assert.equal(createText.includes('password_hash'), false);
  assert.equal(createText.includes('pbkdf2'), false);
  const stored = await config.sql.all<Row>(
    'SELECT password_hash FROM _cms_users WHERE username = ?',
    ['Alice'],
  );
  assert.match(String(stored[0]!.password_hash), /^pbkdf2-sha256\$/);

  // GET list via uppercase/mixed table names hides the hash via system hooks.
  for (const table of ['_CMS_USERS', '_cms_Users']) {
    const list = await request(cms, env, 'GET', `/admin/api/items/${table}`, {
      caller: ADMIN_CALLER,
    });
    assert.equal(list.status, 200);
    const text = await list.text();
    assert.equal(text.includes('password_hash'), false);
    assert.equal(text.includes('pbkdf2'), false);
    const rows = (JSON.parse(text) as Json).data as Row[];
    assert.equal(rows.length, 1);
    assert.equal('password_hash' in rows[0]!, false);
  }

  // select/sort/filter attacks on uppercase/mixed table names are rejected.
  const attacks = [
    'select=password_hash',
    'select=PASSWORD_HASH',
    'select=username,Password_Hash',
    'sort=password_hash',
    'sort=-PASSWORD_HASH',
    `filter=${encodeURIComponent("password_hash == 'x'")}`,
    `filter=${encodeURIComponent("username == 'Alice' || password_hash != null")}`,
  ];
  for (const table of ['_CMS_USERS', '_cms_Users']) {
    for (const q of attacks) {
      await expectError(
        await request(cms, env, 'GET', `/admin/api/items/${table}?${q}`, {
          caller: ADMIN_CALLER,
        }),
        400,
        'VALIDATION',
      );
    }
    const single = await request(cms, env, 'GET', `/admin/api/items/${table}/Alice`, {
      caller: ADMIN_CALLER,
    });
    assert.equal(single.status, 200);
    const singleText = await single.text();
    assert.equal(singleText.includes('password_hash'), false);
    assert.equal(singleText.includes('pbkdf2'), false);
  }

  // Writes via uppercase identity still enforce password_hash rejection and hashing.
  for (const body of [
    { username: 'bob', password: 'password123', password_hash: 'deadbeef' },
    { username: 'bobby', password: 'password123', PASSWORD_HASH: 'deadbeef' },
    { username: 'shorty', password: 'short' },
    { username: 'bad role', password: 'password123' },
  ]) {
    await expectError(
      await request(cms, env, 'POST', '/admin/api/items/_CMS_USERS', {
        caller: ADMIN_CALLER,
        body,
      }),
      400,
      'VALIDATION',
    );
  }
  await expectError(
    await request(cms, env, 'PATCH', '/admin/api/items/_cms_Users/Alice', {
      caller: ADMIN_CALLER,
      body: { Password_Hash: 'deadbeef' },
    }),
    400,
    'VALIDATION',
  );
  const patchRes = await request(cms, env, 'PATCH', '/admin/api/items/_CMS_USERS/Alice', {
    caller: ADMIN_CALLER,
    body: { password: 'newpassword1' },
  });
  assert.equal(patchRes.status, 200);
  const patchText = await patchRes.text();
  assert.equal(patchText.includes('password_hash'), false);
  assert.equal(patchText.includes('pbkdf2'), false);
  const updatedHash = await config.sql.all<Row>(
    'SELECT password_hash FROM _cms_users WHERE username = ?',
    ['Alice'],
  );
  assert.match(String(updatedHash[0]!.password_hash), /^pbkdf2-sha256\$/);
  assert.notEqual(updatedHash[0]!.password_hash, stored[0]!.password_hash);
  assert.equal((await login(cms, env, 'Alice', 'newpassword1')).res.status, 200);
});

test('case-insensitive _CMS_ROLES enforces delete guards, wildcard strip allowance, and JSON validation', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);

  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/items/_CMS_ROLES/admin', {
      caller: ADMIN_CALLER,
    }),
    409,
    'CONFLICT',
  );
  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/items/_CMS_ROLES/~', {
      caller: ADMIN_CALLER,
    }),
    409,
    'CONFLICT',
  );

  const created = await request(cms, env, 'POST', '/admin/api/items/_CMS_ROLES', {
    caller: ADMIN_CALLER,
    body: {
      name: 'staff',
      table_permissions: { Posts: ['read', 'bogus', 'read'] },
      folder_permissions: '{"media/":["read","write"]}',
    },
  });
  assert.equal(created.status, 201);
  const createdRow = (await jsonOf(created)).data;
  assert.deepEqual(JSON.parse(createdRow.table_permissions), { Posts: ['read'] });
  assert.deepEqual(JSON.parse(createdRow.folder_permissions), {
    'media/': ['read', 'write'],
  });

  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_CMS_USERS', {
        caller: ADMIN_CALLER,
        body: { username: 'sam', password: 'password123', role: 'staff' },
      })
    ).status,
    201,
  );
  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/items/_CMS_ROLES/staff', {
      caller: ADMIN_CALLER,
    }),
    409,
    'CONFLICT',
  );

  for (const body of [
    { name: 'badjson', table_permissions: '{bad' },
    { name: 'badshape', folder_permissions: [] },
    { name: 'badnum', table_permissions: 5 },
  ]) {
    await expectError(
      await request(cms, env, 'POST', '/admin/api/items/_CMS_ROLES', {
        caller: ADMIN_CALLER,
        body,
      }),
      400,
      'VALIDATION',
    );
  }
  await expectError(
    await request(cms, env, 'PATCH', '/admin/api/items/_CMS_ROLES/staff', {
      caller: ADMIN_CALLER,
      body: { table_permissions: 'not-json' },
    }),
    400,
    'VALIDATION',
  );
  await expectError(
    await request(cms, env, 'PATCH', '/admin/api/items/_CMS_ROLES/staff', {
      caller: ADMIN_CALLER,
      body: { folder_permissions: 5 },
    }),
    400,
    'VALIDATION',
  );

  // Removed admin lockout guard: stripping wildcard via uppercase table is allowed.
  const stripped = await request(cms, env, 'PATCH', '/admin/api/items/_CMS_ROLES/admin', {
    caller: ADMIN_CALLER,
    body: { table_permissions: { posts: ['read'] } },
  });
  assert.equal(stripped.status, 200);
  assert.deepEqual(JSON.parse((await jsonOf(stripped)).data.table_permissions), {
    posts: ['read'],
  });

  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_CMS_ROLES', {
        caller: ADMIN_CALLER,
        body: { name: 'unused', table_permissions: {}, folder_permissions: {} },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(cms, env, 'DELETE', '/admin/api/items/_CMS_ROLES/unused', {
        caller: ADMIN_CALLER,
      })
    ).status,
    204,
  );
});

test('canTable is case-insensitive via HTTP/client; explicit deny shadows wildcard; wildcard/prefix core unchanged', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'visible', author: 'a' });

  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/tables', {
        caller: ADMIN_CALLER,
        body: {
          name: 'secrets',
          columns: [
            { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
            { name: 'value', type: 'TEXT' },
          ],
        },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/secrets', {
        caller: ADMIN_CALLER,
        body: { value: 'top' },
      })
    ).status,
    201,
  );

  const caller = userCaller(
    {
      tables: { POSTS: ['read'], secrets: [], '*': ['read', 'write', 'delete'] },
      folders: {},
    },
    'casey',
    'member',
  );

  assert.equal(
    (await request(cms, env, 'GET', '/admin/api/items/posts', { caller })).status,
    200,
  );
  const upperPosts = await request(cms, env, 'GET', '/admin/api/items/POSTS', { caller });
  assert.equal(upperPosts.status, 200);
  assert.equal((await jsonOf(upperPosts)).data.length, 1);

  await expectError(
    await request(cms, env, 'POST', '/admin/api/items/posts', {
      caller,
      body: { title: 'nope' },
    }),
    403,
    'FORBIDDEN',
  );
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/SECRETS', { caller }),
    403,
    'FORBIDDEN',
  );
  assert.equal(
    (
      await request(cms, env, 'GET', '/admin/api/items/secrets', {
        caller: ADMIN_CALLER,
      })
    ).status,
    200,
  );

  const client = await cms.connect(env, caller);
  assert.equal((await client.list('posts')).data.length, 1);
  assert.equal((await client.list('POSTS')).data.length, 1);
  await assert.rejects(() => client.list('SECRETS'), isHttpError(403, 'FORBIDDEN'));
  await assert.rejects(
    () => client.create('posts', { title: 'nope' }),
    isHttpError(403, 'FORBIDDEN'),
  );

  // Table wildcard, folder '*' and longest-prefix semantics remain unchanged.
  const wild = userCaller(
    {
      tables: { '*': ['read'] },
      folders: { '*': ['read', 'write'], 'media/private/': ['read'] },
    },
    'wild',
    'member',
  );
  assert.equal(
    (await request(cms, env, 'GET', '/admin/api/items/posts', { caller: wild })).status,
    200,
  );
  await expectError(
    await request(cms, env, 'POST', '/admin/api/items/posts', {
      caller: wild,
      body: { title: 'nope' },
    }),
    403,
    'FORBIDDEN',
  );

  for (const key of ['media/a.txt', 'media/private/b.txt', 'root.txt']) {
    assert.equal(
      (
        await request(cms, env, 'PUT', `/admin/api/files/${key}`, {
          caller: ADMIN_CALLER,
          rawBody: key,
          headers: { 'content-type': 'text/plain' },
        })
      ).status,
      200,
    );
  }
  assert.equal(
    (
      await request(cms, env, 'GET', '/admin/api/files/root.txt', { caller: wild })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(cms, env, 'GET', '/admin/api/files/media/private/b.txt', {
        caller: wild,
      })
    ).status,
    200,
  );
  await expectError(
    await request(cms, env, 'PUT', '/admin/api/files/media/private/c.txt', {
      caller: wild,
      rawBody: 'c',
      headers: { 'content-type': 'text/plain' },
    }),
    403,
    'FORBIDDEN',
  );
  assert.equal(
    (
      await request(cms, env, 'PUT', '/admin/api/files/other/d.txt', {
        caller: wild,
        rawBody: 'd',
        headers: { 'content-type': 'text/plain' },
      })
    ).status,
    200,
  );
  assert.equal(
    (await request(cms, env, 'GET', '/admin/api/files/', { caller: wild })).status,
    200,
  );
  assert.equal(normalizePrefix('media'), 'media/');
  assert.equal(normalizePrefix(''), '');
  assert.equal(normalizeKey('/a/b.txt'), 'a/b.txt');
});

test('cache invalidation is case-insensitive: posts writes invalidate POSTS lists; uppercase drop/recreate stays coherent', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);

  const empty = await request(cms, env, 'GET', '/admin/api/items/POSTS', {
    caller: ADMIN_CALLER,
  });
  assert.equal(empty.status, 200);
  assert.deepEqual((await jsonOf(empty)).data, []);

  const created = await request(cms, env, 'POST', '/admin/api/items/posts', {
    caller: ADMIN_CALLER,
    body: { title: 'cross-case' },
  });
  assert.equal(created.status, 201);
  const id = String((await jsonOf(created)).data.id);

  const afterWrite = await request(cms, env, 'GET', '/admin/api/items/POSTS', {
    caller: ADMIN_CALLER,
  });
  assert.equal(afterWrite.status, 200);
  assert.equal((await jsonOf(afterWrite)).data.length, 1);

  const warmSchema = await request(cms, env, 'GET', '/admin/api/schema', {
    caller: ADMIN_CALLER,
  });
  assert.equal(warmSchema.status, 200);
  assert.ok((await jsonOf(warmSchema)).data.some((s: Json) => s.name === 'posts'));

  const updated = await request(cms, env, 'PATCH', `/admin/api/items/POSTS/${id}`, {
    caller: ADMIN_CALLER,
    body: { title: 'updated' },
  });
  assert.equal(updated.status, 200);
  const afterPatch = await request(cms, env, 'GET', '/admin/api/items/posts', {
    caller: ADMIN_CALLER,
  });
  assert.equal((await jsonOf(afterPatch)).data[0].title, 'updated');

  const deleted = await request(cms, env, 'DELETE', `/admin/api/items/Posts/${id}`, {
    caller: ADMIN_CALLER,
  });
  assert.equal(deleted.status, 204);
  const afterDelete = await request(cms, env, 'GET', '/admin/api/items/posts', {
    caller: ADMIN_CALLER,
  });
  assert.deepEqual((await jsonOf(afterDelete)).data, []);

  // Drop with uppercase casing invalidates schema/query caches under the canonical name.
  const dropped = await request(cms, env, 'DELETE', '/admin/api/tables/POSTS', {
    caller: ADMIN_CALLER,
  });
  assert.equal(dropped.status, 204);
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/posts', { caller: ADMIN_CALLER }),
    404,
    'NOT_FOUND',
  );
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/POSTS', { caller: ADMIN_CALLER }),
    404,
    'NOT_FOUND',
  );
  const schemaAfterDrop = await request(cms, env, 'GET', '/admin/api/schema', {
    caller: ADMIN_CALLER,
  });
  assert.equal(
    (await jsonOf(schemaAfterDrop)).data.some((s: Json) => s.name.toLowerCase() === 'posts'),
    false,
  );

  // Recreate with uppercase table name; lowercase/uppercase access stays canonical and coherent.
  const recreated = await request(cms, env, 'POST', '/admin/api/tables', {
    caller: ADMIN_CALLER,
    body: { ...POSTS_SPEC, name: 'POSTS' },
  });
  assert.equal(recreated.status, 201);
  const recreatedList = await request(cms, env, 'GET', '/admin/api/items/posts', {
    caller: ADMIN_CALLER,
  });
  assert.equal(recreatedList.status, 200);
  assert.deepEqual((await jsonOf(recreatedList)).data, []);
  const newRow = await request(cms, env, 'POST', '/admin/api/items/posts', {
    caller: ADMIN_CALLER,
    body: { title: 'again' },
  });
  assert.equal(newRow.status, 201);
  const finalList = await request(cms, env, 'GET', '/admin/api/items/POSTS', {
    caller: ADMIN_CALLER,
  });
  assert.equal(finalList.status, 200);
  assert.deepEqual(
    (await jsonOf(finalList)).data.map((r: Row) => r.title),
    ['again'],
  );
});

test('sqlite_* internal tables are 404 through /items and rejected by DDL; DDL system prefixes are case-insensitive', async () => {
  const { cms, env, config } = makeCms();
  await cms.migrate(env);
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'seq' });

  const beforeMaster = await config.sql.all<Row>(
    'SELECT type, name, sql FROM sqlite_master ORDER BY type, name',
  );
  const beforeSequence = await config.sql.all<Row>('SELECT * FROM sqlite_sequence');
  assert.ok(beforeSequence.length >= 1);

  for (const table of ['sqlite_master', 'sqlite_sequence', 'SQLITE_MASTER']) {
    const calls: Array<[string, string, CallOpts]> = [
      ['GET', `/admin/api/items/${table}`, { caller: ADMIN_CALLER }],
      [
        'POST',
        `/admin/api/items/${table}`,
        { caller: ADMIN_CALLER, body: { name: 'injected' } },
      ],
      [
        'PATCH',
        `/admin/api/items/${table}/1`,
        { caller: ADMIN_CALLER, body: { name: 'injected' } },
      ],
      ['DELETE', `/admin/api/items/${table}/1`, { caller: ADMIN_CALLER }],
    ];
    for (const [method, path, opts] of calls) {
      const body = await expectError(await request(cms, env, method, path, opts), 404, 'NOT_FOUND');
      const serialized = JSON.stringify(body);
      assert.equal(serialized.includes('CREATE TABLE'), false);
      assert.equal(serialized.includes('_cms_users'), false);
    }
  }

  const afterMaster = await config.sql.all<Row>(
    'SELECT type, name, sql FROM sqlite_master ORDER BY type, name',
  );
  assert.deepEqual(afterMaster, beforeMaster);

  const ddlCalls: Array<[string, string, CallOpts]> = [
    [
      'POST',
      '/admin/api/tables',
      { caller: ADMIN_CALLER, body: { name: 'SQLITE_SEQUENCE', columns: [{ name: 'x', type: 'TEXT' }] } },
    ],
    [
      'POST',
      '/admin/api/tables',
      { caller: ADMIN_CALLER, body: { name: 'sqlite_master', columns: [{ name: 'x', type: 'TEXT' }] } },
    ],
    [
      'POST',
      '/admin/api/tables',
      { caller: ADMIN_CALLER, body: { name: '_CMS_EVIL', columns: [{ name: 'x', type: 'TEXT' }] } },
    ],
    ['DELETE', '/admin/api/tables/sqlite_master', { caller: ADMIN_CALLER }],
    ['DELETE', '/admin/api/tables/SQLITE_SEQUENCE', { caller: ADMIN_CALLER }],
    ['DELETE', '/admin/api/tables/_CMS_USERS', { caller: ADMIN_CALLER }],
    [
      'POST',
      '/admin/api/tables/sqlite_sequence/columns',
      { caller: ADMIN_CALLER, body: { name: 'evil', type: 'TEXT' } },
    ],
    [
      'POST',
      '/admin/api/tables/_CMS_USERS/columns',
      { caller: ADMIN_CALLER, body: { name: 'evil', type: 'TEXT' } },
    ],
    ['DELETE', '/admin/api/tables/_CMS_USERS/columns/password_hash', { caller: ADMIN_CALLER }],
    [
      'POST',
      '/admin/api/tables/_CMS_USERS/indexes',
      { caller: ADMIN_CALLER, body: { columns: ['role'] } },
    ],
  ];
  for (const [method, path, opts] of ddlCalls) {
    await expectError(await request(cms, env, method, path, opts), 400, 'VALIDATION');
  }

  const userCols = await config.sql.all<Row>('PRAGMA table_info(_cms_users)');
  assert.ok(userCols.some((c) => c.name === 'password_hash'));
  assert.deepEqual(
    await config.sql.all<Row>('SELECT * FROM sqlite_sequence'),
    beforeSequence,
  );
  assert.deepEqual(
    await config.sql.all<Row>('SELECT type, name, sql FROM sqlite_master ORDER BY type, name'),
    beforeMaster,
  );
});

test('authenticate hook errors resolve fetch with JSON envelopes; HEAD error responses are bodyless', async () => {
  const blocked = makeCms({
    hooks: [
      {
        event: 'auth.authenticate',
        before() {
          throw new HttpError(403, 'FORBIDDEN', 'blocked by hook');
        },
      },
    ],
  });
  const r403 = await request(blocked.cms, blocked.env, 'GET', '/admin/api/items/posts');
  const b403 = await expectError(r403, 403, 'FORBIDDEN');
  assert.equal(b403.error.message, 'blocked by hook');

  const plain = makeCms({
    hooks: [
      {
        event: 'auth.authenticate',
        before() {
          throw new Error('boom secret detail');
        },
      },
    ],
  });
  const r500 = await request(plain.cms, plain.env, 'GET', '/admin/api/items/posts');
  const b500 = await expectError(r500, 500, 'INTERNAL');
  assert.equal(b500.error.message, 'Internal error');
  assert.equal(JSON.stringify(b500).includes('boom'), false);

  const { cms, env } = makeCms();
  await cms.migrate(env);

  const head404 = await request(cms, env, 'HEAD', '/admin/api/nope');
  assert.equal(head404.status, 404);
  assert.equal(head404.body, null);
  assert.equal(await head404.text(), '');

  const head405 = await request(cms, env, 'HEAD', '/admin/api/items/posts', {
    caller: ADMIN_CALLER,
  });
  assert.equal(head405.status, 405);
  assert.equal(head405.body, null);
  assert.equal(await head405.text(), '');
  assert.deepEqual(
    (head405.headers.get('allow') ?? '').split(',').map((s) => s.trim()),
    ['GET', 'POST'],
  );

  const headMissing = await request(cms, env, 'HEAD', '/admin/api/files/missing.txt', {
    caller: ADMIN_CALLER,
  });
  assert.equal(headMissing.status, 404);
  assert.equal(headMissing.body, null);
  assert.equal(await headMissing.text(), '');

  const head500 = await request(plain.cms, plain.env, 'HEAD', '/admin/api/files/x');
  assert.equal(head500.status, 500);
  assert.equal(head500.body, null);
  assert.equal(await head500.text(), '');
});

test('table spec validation: non-array indexes 400, null accepted, missing column pre-DDL 400, duplicate names 400, long auto index names', async () => {
  const { cms, env, config } = makeCms();
  await cms.migrate(env);

  const columns = [
    { name: 'id', type: 'INTEGER', primaryKey: true },
    { name: 'a', type: 'TEXT' },
  ];

  const badIndexValues: unknown[] = [{}, 'x', 5];
  for (let i = 0; i < badIndexValues.length; i++) {
    await expectError(
      await request(cms, env, 'POST', '/admin/api/tables', {
        caller: ADMIN_CALLER,
        body: { name: `badidx${i}`, columns, indexes: badIndexValues[i] },
      }),
      400,
      'VALIDATION',
    );
  }

  const nullIndexes = await request(cms, env, 'POST', '/admin/api/tables', {
    caller: ADMIN_CALLER,
    body: { name: 'nullidx', columns, indexes: null },
  });
  assert.equal(nullIndexes.status, 201);
  assert.deepEqual((await jsonOf(nullIndexes)).data.indexes, []);

  await expectError(
    await request(cms, env, 'POST', '/admin/api/tables', {
      caller: ADMIN_CALLER,
      body: {
        name: 'missingidx',
        columns,
        indexes: [{ columns: ['missing_column'] }],
      },
    }),
    400,
    'VALIDATION',
  );

  await expectError(
    await request(cms, env, 'POST', '/admin/api/tables', {
      caller: ADMIN_CALLER,
      body: {
        name: 'dupnames',
        columns,
        indexes: [
          { name: 'idx_one', columns: ['id'] },
          { name: 'IDX_ONE', columns: ['a'] },
        ],
      },
    }),
    400,
    'VALIDATION',
  );

  await expectError(
    await request(cms, env, 'POST', '/admin/api/tables', {
      caller: ADMIN_CALLER,
      body: {
        name: 'dupdef',
        columns,
        indexes: [{ columns: ['a'] }, { columns: ['a'] }],
      },
    }),
    400,
    'VALIDATION',
  );

  await expectError(
    await request(cms, env, 'POST', '/admin/api/tables', {
      caller: ADMIN_CALLER,
      body: {
        name: 'dupmix',
        columns,
        indexes: [{ columns: ['a'] }, { name: 'dupmix_a_idx', columns: ['a'] }],
      },
    }),
    400,
    'VALIDATION',
  );

  const tables = await config.sql.listTables();
  for (const absent of [
    'badidx0',
    'badidx1',
    'badidx2',
    'missingidx',
    'dupnames',
    'dupdef',
    'dupmix',
  ]) {
    assert.equal(tables.includes(absent), false, `${absent} must not be created`);
  }
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/missingidx', {
      caller: ADMIN_CALLER,
    }),
    404,
    'NOT_FOUND',
  );

  const longTable = `t_${'a'.repeat(40)}`;
  const longCol = `c_${'b'.repeat(40)}`;
  const longCol2 = `d_${'c'.repeat(40)}`;
  const longRes = await request(cms, env, 'POST', '/admin/api/tables', {
    caller: ADMIN_CALLER,
    body: {
      name: longTable,
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: longCol, type: 'TEXT' },
        { name: longCol2, type: 'TEXT' },
      ],
      indexes: [{ columns: [longCol] }],
    },
  });
  assert.equal(longRes.status, 201);
  const longSchema = (await jsonOf(longRes)).data;
  assert.equal(longSchema.indexes.length, 1);
  const autoName = longSchema.indexes[0].name as string;
  const readable = `${longTable}_${longCol}_idx`;
  assert.ok(readable.length > 63);
  assert.ok(autoName.length <= 63);
  assert.match(autoName, /^[A-Za-z_][A-Za-z0-9_]{0,62}$/);
  assert.ok(autoName.startsWith(readable.slice(0, 54)));
  assert.notEqual(autoName, readable);

  const idxRes = await request(cms, env, 'POST', `/admin/api/tables/${longTable}/indexes`, {
    caller: ADMIN_CALLER,
    body: { columns: [longCol2] },
  });
  assert.equal(idxRes.status, 200);
  const idxSchema = (await jsonOf(idxRes)).data;
  const second = idxSchema.indexes.find(
    (i: Json) => i.columns.length === 1 && i.columns[0] === longCol2,
  );
  assert.ok(second);
  assert.ok(String(second.name).length <= 63);
  assert.match(String(second.name), /^[A-Za-z_][A-Za-z0-9_]{0,62}$/);
  assert.notEqual(second.name, autoName);
});

test('global index-name collisions return 409 in createTable/createIndex/ensureSchema; failed createTable rolls back cleanly', async () => {
  const { cms, env, config } = makeCms();
  await cms.migrate(env);

  const columns = [
    { name: 'id', type: 'INTEGER', primaryKey: true },
    { name: 'a', type: 'TEXT' },
  ];

  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/tables', {
        caller: ADMIN_CALLER,
        body: {
          name: 't1',
          columns,
          indexes: [{ name: 'shared_idx', columns: ['a'] }],
        },
      })
    ).status,
    201,
  );

  await expectError(
    await request(cms, env, 'POST', '/admin/api/tables', {
      caller: ADMIN_CALLER,
      body: {
        name: 't2',
        columns,
        indexes: [{ name: 'SHARED_IDX', columns: ['a'] }],
      },
    }),
    409,
    'CONFLICT',
  );
  assert.equal((await config.sql.listTables()).includes('t2'), false);
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/t2', { caller: ADMIN_CALLER }),
    404,
    'NOT_FOUND',
  );

  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/tables', {
        caller: ADMIN_CALLER,
        body: { name: 't2', columns },
      })
    ).status,
    201,
  );

  await expectError(
    await request(cms, env, 'POST', '/admin/api/tables/t2/indexes', {
      caller: ADMIN_CALLER,
      body: { name: 'Shared_Idx', columns: ['a'] },
    }),
    409,
    'CONFLICT',
  );
  const t2Before = await config.sql.introspectTable('t2');
  assert.ok(t2Before);
  assert.equal(t2Before!.indexes.length, 0);

  const startupConfig = makeTestConfig({
    sql: config.sql,
    blob: config.blob,
    hooks: [
      {
        event: 'lifecycle.startup',
        async before(ctx) {
          const { ensureSchema } = ctx.input;
          await ensureSchema([
            {
              name: 't3',
              columns,
              indexes: [{ name: 'shared_idx', columns: ['a'] }],
            },
          ]);
        },
      },
    ],
  });
  const startupCms = createCms(startupConfig);
  await assert.rejects(() => startupCms.ensureStarted(ENV), isHttpError(409, 'CONFLICT'));
  assert.equal((await config.sql.listTables()).includes('t3'), false);

  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/tables', {
        caller: ADMIN_CALLER,
        body: { name: 'taken', columns },
      })
    ).status,
    201,
  );

  // Warm the schema/list cache, then fail mid-DDL: index name collides with a table name.
  const warm = await request(cms, env, 'GET', '/admin/api/schema', {
    caller: ADMIN_CALLER,
  });
  assert.equal(warm.status, 200);
  assert.equal(
    (await jsonOf(warm)).data.some((s: Json) => s.name === 'midfail'),
    false,
  );

  await expectError(
    await request(cms, env, 'POST', '/admin/api/tables', {
      caller: ADMIN_CALLER,
      body: {
        name: 'midfail',
        columns,
        indexes: [{ name: 'taken', columns: ['a'] }],
      },
    }),
    400,
    'VALIDATION',
  );
  assert.equal((await config.sql.listTables()).includes('midfail'), false);
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/midfail', { caller: ADMIN_CALLER }),
    404,
    'NOT_FOUND',
  );
  const schemaAfterFail = await request(cms, env, 'GET', '/admin/api/schema', {
    caller: ADMIN_CALLER,
  });
  const namesAfterFail = (await jsonOf(schemaAfterFail)).data.map((s: Json) => s.name);
  assert.equal(namesAfterFail.includes('midfail'), false);
  assert.ok(namesAfterFail.includes('taken'));

  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/tables', {
        caller: ADMIN_CALLER,
        body: { name: 'midfail', columns },
      })
    ).status,
    201,
  );
  const schemaAfterRetry = await request(cms, env, 'GET', '/admin/api/schema', {
    caller: ADMIN_CALLER,
  });
  assert.ok(
    (await jsonOf(schemaAfterRetry)).data.some((s: Json) => s.name === 'midfail'),
  );
  assert.equal(
    (
      await request(cms, env, 'GET', '/admin/api/items/midfail', {
        caller: ADMIN_CALLER,
      })
    ).status,
    200,
  );

  // createIndex colliding with a table name fails cleanly without mutating schema.
  await expectError(
    await request(cms, env, 'POST', '/admin/api/tables/t2/indexes', {
      caller: ADMIN_CALLER,
      body: { name: 'taken', columns: ['a'] },
    }),
    400,
    'VALIDATION',
  );
  const t2After = await config.sql.introspectTable('t2');
  assert.ok(t2After);
  assert.equal(t2After!.indexes.length, 0);
});

test('ensureSchema duplicate table specs 400; partial unique index does not satisfy full unique spec', async () => {
  const columns = [
    { name: 'id', type: 'INTEGER', primaryKey: true },
    { name: 'a', type: 'TEXT' },
  ];
  const dupConfig = makeTestConfig({
    hooks: [
      {
        event: 'lifecycle.startup',
        async before(ctx) {
          const { ensureSchema } = ctx.input;
          await ensureSchema([
            { name: 'dup', columns },
            { name: 'DUP', columns },
          ]);
        },
      },
    ],
  });
  const dupCms = createCms(dupConfig);
  await assert.rejects(() => dupCms.ensureStarted(ENV), isHttpError(400, 'VALIDATION'));
  assert.equal(
    (await dupConfig.sql.listTables()).some((t) => t.toLowerCase() === 'dup'),
    false,
  );

  const partialConfig = makeTestConfig({
    hooks: [
      {
        event: 'lifecycle.startup',
        async before(ctx) {
          const { sql, ensureSchema } = ctx.input;
          await sql.exec(
            'CREATE TABLE entitlements (id INTEGER PRIMARY KEY, code TEXT, active INTEGER NOT NULL DEFAULT 1)',
          );
          await sql.exec(
            'CREATE UNIQUE INDEX entitlements_code_partial ON entitlements(code) WHERE active = 1',
          );
          await ensureSchema([
            {
              name: 'entitlements',
              columns: [
                { name: 'id', type: 'INTEGER', primaryKey: true },
                { name: 'code', type: 'TEXT' },
                { name: 'active', type: 'INTEGER', notNull: true, default: 1 },
              ],
              indexes: [
                { name: 'entitlements_code_full', columns: ['code'], unique: true },
              ],
            },
          ]);
        },
      },
    ],
  });
  const partialCms = createCms(partialConfig);
  await partialCms.ensureStarted(ENV);
  const client = await partialCms.admin(ENV);
  const schema = (await client.schema()).find((s) => s.name === 'entitlements');
  assert.ok(schema);
  assert.ok(
    schema!.indexes.some(
      (i) => i.name === 'entitlements_code_partial' && i.partial === true && i.unique,
    ),
  );
  assert.ok(
    schema!.indexes.some(
      (i) => i.name === 'entitlements_code_full' && i.unique && i.partial === undefined,
    ),
  );

  const insert = (body: Row) =>
    request(partialCms, ENV, 'POST', '/admin/api/items/entitlements', {
      caller: ADMIN_CALLER,
      body,
    });
  assert.equal((await insert({ code: 'dup', active: 0 })).status, 201);
  await expectError(await insert({ code: 'dup', active: 0 }), 409, 'CONFLICT');
  assert.equal((await insert({ code: 'dup2', active: 1 })).status, 201);
  await expectError(await insert({ code: 'dup2', active: 1 }), 409, 'CONFLICT');
});

test('schema listing includes sqliteX but never sqlite_*; generated columns and expression indexes behave', async () => {
  const { cms, env, config } = makeCms();
  await cms.migrate(env);
  await createPosts(cms, env);

  await config.sql.exec('CREATE TABLE sqliteX (id INTEGER PRIMARY KEY, label TEXT)');
  await config.sql.exec("INSERT INTO sqliteX (id, label) VALUES (1, 'x')");
  await config.sql.exec(
    'CREATE TABLE computed (id INTEGER PRIMARY KEY, a INTEGER NOT NULL, b INTEGER NOT NULL, total INTEGER GENERATED ALWAYS AS (a + b) STORED)',
  );
  await config.sql.exec('CREATE TABLE expr_table (id INTEGER PRIMARY KEY, a TEXT)');
  await config.sql.exec('CREATE INDEX expr_lower ON expr_table(lower(a))');
  await config.sql.exec('CREATE INDEX expr_plain ON expr_table(a)');

  const schemaRes = await request(cms, env, 'GET', '/admin/api/schema', {
    caller: ADMIN_CALLER,
  });
  assert.equal(schemaRes.status, 200);
  const schemas = (await jsonOf(schemaRes)).data as Json[];
  const names = schemas.map((s) => s.name as string);
  assert.ok(names.includes('sqliteX'));
  assert.ok(names.includes('computed'));
  assert.ok(names.includes('expr_table'));
  assert.equal(
    names.some((n) => n.toLowerCase().startsWith('sqlite_')),
    false,
  );
  assert.ok((await config.sql.listTables()).includes('sqliteX'));

  const sqliteXRes = await request(cms, env, 'GET', '/admin/api/items/sqliteX', {
    caller: ADMIN_CALLER,
  });
  assert.equal(sqliteXRes.status, 200);
  assert.equal((await jsonOf(sqliteXRes)).data.length, 1);

  const computedSchema = schemas.find((s) => s.name === 'computed')!;
  const totalCol = computedSchema.columns.find((c: Json) => c.name === 'total');
  assert.ok(totalCol);
  assert.equal(totalCol.generated, true);
  const aCol = computedSchema.columns.find((c: Json) => c.name === 'a');
  assert.ok(aCol);
  assert.equal(aCol.generated, undefined);

  const exprSchema = schemas.find((s) => s.name === 'expr_table')!;
  assert.ok(exprSchema.indexes.some((i: Json) => i.name === 'expr_plain'));
  assert.equal(exprSchema.indexes.some((i: Json) => i.name === 'expr_lower'), false);

  const create1 = await request(cms, env, 'POST', '/admin/api/items/computed', {
    caller: ADMIN_CALLER,
    body: { a: 1, b: 2 },
  });
  assert.equal(create1.status, 201);
  assert.equal((await jsonOf(create1)).data.total, 3);
  const create2 = await request(cms, env, 'POST', '/admin/api/items/computed', {
    caller: ADMIN_CALLER,
    body: { a: 2, b: 3 },
  });
  assert.equal(create2.status, 201);
  assert.equal((await jsonOf(create2)).data.total, 5);

  const sorted = await request(
    cms,
    env,
    'GET',
    '/admin/api/items/computed?select=id,total&sort=-total',
    { caller: ADMIN_CALLER },
  );
  assert.equal(sorted.status, 200);
  assert.deepEqual(
    (await jsonOf(sorted)).data.map((r: Row) => r.total),
    [5, 3],
  );

  const filtered = await request(
    cms,
    env,
    'GET',
    `/admin/api/items/computed?filter=${encodeURIComponent('total == 3')}`,
    { caller: ADMIN_CALLER },
  );
  assert.equal(filtered.status, 200);
  assert.deepEqual(
    (await jsonOf(filtered)).data.map((r: Row) => r.a),
    [1],
  );

  await expectError(
    await request(cms, env, 'POST', '/admin/api/items/computed', {
      caller: ADMIN_CALLER,
      body: { a: 4, b: 5, total: 9 },
    }),
    400,
    'VALIDATION',
  );
  await expectError(
    await request(cms, env, 'PATCH', '/admin/api/items/computed/1', {
      caller: ADMIN_CALLER,
      body: { total: 99 },
    }),
    400,
    'VALIDATION',
  );
  const unchanged = await request(cms, env, 'GET', '/admin/api/items/computed/1', {
    caller: ADMIN_CALLER,
  });
  assert.equal((await jsonOf(unchanged)).data.total, 3);

  const patched = await request(cms, env, 'PATCH', '/admin/api/items/computed/1', {
    caller: ADMIN_CALLER,
    body: { a: 10 },
  });
  assert.equal(patched.status, 200);
  assert.equal((await jsonOf(patched)).data.total, 12);
});

test('non-finite numeric filter and JSON body values are rejected 400; cache cannot collide Infinity with null', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/tables', {
        caller: ADMIN_CALLER,
        body: {
          name: 'nums',
          columns: [
            { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
            { name: 'v', type: 'REAL' },
          ],
        },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/nums', {
        caller: ADMIN_CALLER,
        body: { v: null },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/nums', {
        caller: ADMIN_CALLER,
        body: { v: 5 },
      })
    ).status,
    201,
  );

  const huge = '9'.repeat(400);
  for (const filter of [`v == ${huge}`, `v == -${huge}`, `v >= ${huge}`]) {
    await expectError(
      await request(
        cms,
        env,
        'GET',
        `/admin/api/items/nums?filter=${encodeURIComponent(filter)}`,
        { caller: ADMIN_CALLER },
      ),
      400,
      'VALIDATION',
    );
  }

  for (const rawBody of ['{"v":1e400}', '{"v":-1e400}']) {
    await expectError(
      await request(cms, env, 'POST', '/admin/api/items/nums', {
        caller: ADMIN_CALLER,
        rawBody,
        headers: { 'content-type': 'application/json' },
      }),
      400,
      'VALIDATION',
    );
  }
  await expectError(
    await request(cms, env, 'PATCH', '/admin/api/items/nums/1', {
      caller: ADMIN_CALLER,
      rawBody: '{"v":1e400}',
      headers: { 'content-type': 'application/json' },
    }),
    400,
    'VALIDATION',
  );

  const list = await request(cms, env, 'GET', '/admin/api/items/nums?sort=id', {
    caller: ADMIN_CALLER,
  });
  assert.equal(list.status, 200);
  const rows = (await jsonOf(list)).data as Row[];
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.v, null);
  assert.equal(rows[1]!.v, 5);

  const nulls = await request(
    cms,
    env,
    'GET',
    `/admin/api/items/nums?filter=${encodeURIComponent('v == null')}`,
    { caller: ADMIN_CALLER },
  );
  assert.equal(nulls.status, 200);
  const nullRows = (await jsonOf(nulls)).data as Row[];
  assert.equal(nullRows.length, 1);
  assert.equal(nullRows[0]!.v, null);

  const client = await cms.admin(env);
  await assert.rejects(
    () => client.list('nums', { filter: `v == ${huge}` }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () =>
      client.query('nums', {
        filter: {
          kind: 'cmp',
          column: 'v',
          op: '==',
          value: Number.POSITIVE_INFINITY as any,
        },
        select: null,
        sort: [],
        limit: 10,
        offset: 0,
      }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => client.create('nums', { v: Number.NaN }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => client.update('nums', 1, { v: Number.NEGATIVE_INFINITY }),
    isHttpError(400, 'VALIDATION'),
  );
  const rowsAfter = (await client.list('nums', { sort: [{ column: 'id', direction: 'asc' }] }))
    .data;
  assert.equal(rowsAfter.length, 2);
  assert.equal(rowsAfter[0]!.v, null);
});

test('logout clear cookie carries Secure iff request URL is https', async () => {
  const { cms, env } = makeRootCms();
  await cms.migrate(env);

  const httpLogout = await request(cms, env, 'POST', '/admin/api/auth/logout');
  assert.equal(httpLogout.status, 204);
  assert.equal(await httpLogout.text(), '');
  const httpCookie = httpLogout.headers.get('set-cookie') ?? '';
  const httpParts = httpCookie.split(';').map((s) => s.trim());
  assert.ok(httpCookie.startsWith(`${SESSION_COOKIE}=;`));
  assert.ok(httpParts.includes('Max-Age=0'));
  assert.ok(httpParts.includes('Path=/admin'));
  assert.ok(httpParts.includes('HttpOnly'));
  assert.ok(httpParts.includes('SameSite=Lax'));
  assert.equal(httpParts.includes('Secure'), false);

  const httpsLogout = await cms.fetch(
    new Request('https://localhost/admin/api/auth/logout', { method: 'POST' }),
    env,
  );
  assert.ok(httpsLogout);
  assert.equal(httpsLogout.status, 204);
  assert.equal(await httpsLogout.text(), '');
  const httpsCookie = httpsLogout.headers.get('set-cookie') ?? '';
  const httpsParts = httpsCookie.split(';').map((s) => s.trim());
  assert.ok(httpsCookie.startsWith(`${SESSION_COOKIE}=;`));
  assert.ok(httpsParts.includes('Max-Age=0'));
  assert.ok(httpsParts.includes('Path=/admin'));
  assert.ok(httpsParts.includes('HttpOnly'));
  assert.ok(httpsParts.includes('SameSite=Lax'));
  assert.ok(httpsParts.includes('Secure'));
});

test('If-None-Match * returns 304 for existing etag-less objects on plain and ranged GET', async () => {
  const base = createMemoryBlob();
  const blob: BlobStore = {
    async head(key) {
      const meta = await base.head(key);
      if (meta === null) return null;
      const { etag: _etag, ...rest } = meta;
      return rest;
    },
    async get(key, opts) {
      const object = await base.get(key, opts);
      if (object === null) return null;
      const { etag: _etag, ...rest } = object;
      return rest;
    },
    async put(key, body, meta) {
      const result = await base.put(key, body, meta);
      const { etag: _etag, ...rest } = result;
      return rest;
    },
    delete(key) {
      return base.delete(key);
    },
    list(opts) {
      return base.list(opts);
    },
  };
  const { cms, env } = makeCms({ blob });
  await cms.migrate(env);

  const put = await request(cms, env, 'PUT', '/admin/api/files/media/noetag.txt', {
    caller: ADMIN_CALLER,
    rawBody: 'abcdef',
    headers: { 'content-type': 'text/plain' },
  });
  assert.equal(put.status, 200);
  assert.equal('etag' in (await jsonOf(put)).data, false);

  const plain = await request(cms, env, 'GET', '/admin/api/files/media/noetag.txt', {
    caller: ADMIN_CALLER,
  });
  assert.equal(plain.status, 200);
  assert.equal(plain.headers.get('etag'), null);
  assert.equal(await plain.text(), 'abcdef');

  const plainInm = await request(cms, env, 'GET', '/admin/api/files/media/noetag.txt', {
    caller: ADMIN_CALLER,
    headers: { 'if-none-match': '*' },
  });
  assert.equal(plainInm.status, 304);
  assert.equal(plainInm.headers.get('etag'), null);
  assert.equal(await plainInm.text(), '');

  const ranged = await request(cms, env, 'GET', '/admin/api/files/media/noetag.txt', {
    caller: ADMIN_CALLER,
    headers: { range: 'bytes=1-3' },
  });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('etag'), null);
  assert.equal(ranged.headers.get('content-range'), 'bytes 1-3/6');
  assert.equal(await ranged.text(), 'bcd');

  const rangedInm = await request(cms, env, 'GET', '/admin/api/files/media/noetag.txt', {
    caller: ADMIN_CALLER,
    headers: { range: 'bytes=1-3', 'if-none-match': '*' },
  });
  assert.equal(rangedInm.status, 304);
  assert.equal(rangedInm.headers.get('etag'), null);
  assert.equal(await rangedInm.text(), '');

  const mismatch = await request(cms, env, 'GET', '/admin/api/files/media/noetag.txt', {
    caller: ADMIN_CALLER,
    headers: { 'if-none-match': '"nope"' },
  });
  assert.equal(mismatch.status, 200);
  assert.equal(await mismatch.text(), 'abcdef');
});

test('FileService.list rejects NaN/Infinity and truncates/clamps limit to 1..1000', async () => {
  const base = createMemoryBlob();
  const seen: Array<number | undefined> = [];
  const blob: BlobStore = {
    head: (key) => base.head(key),
    get: (key, opts) => base.get(key, opts),
    put: (key, body, meta) => base.put(key, body, meta),
    delete: (key) => base.delete(key),
    async list(opts) {
      seen.push(opts.limit);
      return base.list(opts);
    },
  };
  const { cms, env } = makeCms({ blob });
  await cms.migrate(env);
  for (const key of ['a.txt', 'b.txt', 'c.txt']) {
    assert.equal(
      (
        await request(cms, env, 'PUT', `/admin/api/files/${key}`, {
          caller: ADMIN_CALLER,
          rawBody: key,
          headers: { 'content-type': 'text/plain' },
        })
      ).status,
      200,
    );
  }
  const client = await cms.admin(env);

  for (const bad of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]) {
    await assert.rejects(
      () => client.files.list('', { limit: bad }),
      isHttpError(400, 'VALIDATION'),
    );
  }
  assert.equal(seen.length, 0);

  const frac = await client.files.list('', { limit: 2.9 });
  assert.equal(frac.entries.length, 2);
  assert.ok(frac.cursor !== null);
  assert.equal(seen.at(-1), 2);

  const fracDown = await client.files.list('', { limit: 0.9 });
  assert.equal(fracDown.entries.length, 1);
  assert.equal(seen.at(-1), 1);

  const zero = await client.files.list('', { limit: 0 });
  assert.equal(zero.entries.length, 1);
  assert.equal(seen.at(-1), 1);

  const negative = await client.files.list('', { limit: -5.8 });
  assert.equal(negative.entries.length, 1);
  assert.equal(seen.at(-1), 1);

  const huge = await client.files.list('', { limit: 5000.9 });
  assert.equal(huge.entries.length, 3);
  assert.equal(huge.cursor, null);
  assert.equal(seen.at(-1), 1000);

  const defaulted = await client.files.list('');
  assert.equal(defaulted.entries.length, 3);
  assert.equal(seen.at(-1), 200);

  const inRange = await client.files.list('', { limit: 999.9 });
  assert.equal(inRange.entries.length, 3);
  assert.equal(seen.at(-1), 999);
});

test('CmsClient.query rejects null, undefined, arrays and non-plain objects with VALIDATION', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'one' });
  const client = await cms.admin(env);

  for (const bad of [null, undefined, [], ['id'], 'query', 42, true, new Date()]) {
    await assert.rejects(
      () => client.query('posts', bad as any),
      isHttpError(400, 'VALIDATION'),
    );
  }
  const ok = await client.query('posts', {
    filter: null,
    select: ['id'],
    sort: [],
    limit: 10,
    offset: 0,
  });
  assert.equal(ok.length, 1);
  assert.ok(ok[0]!.id !== undefined);
});

test('empty or missing secret fails fast at wiring/startup with Error (not a 500 login)', async () => {
  const loginRequest = () =>
    new Request(`${BASE}/admin/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'root', password: 'password123' }),
    });

  for (const secret of ['', undefined, null, 123]) {
    const cms1 = createCms(makeTestConfig({ secret: secret as any }));
    await assert.rejects(
      () => cms1.ensureStarted(ENV),
      (err: unknown) =>
        err instanceof Error &&
        !(err instanceof HttpError) &&
        /secret is required/.test(err.message),
    );
    const cms2 = createCms(makeTestConfig({ secret: secret as any }));
    await assert.rejects(
      () => cms2.fetch(loginRequest(), ENV),
      (err: unknown) =>
        err instanceof Error &&
        !(err instanceof HttpError) &&
        /secret is required/.test(err.message),
    );
  }
});

test('items routes check authentication/authorization before table lookup, validation, and system denial', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);
  await createPosts(cms, env);

  const anonCalls: Array<[string, string, CallOpts]> = [
    ['GET', '/admin/api/items/does_not_exist', {}],
    ['GET', '/admin/api/items/does_not_exist/1', {}],
    [
      'POST',
      '/admin/api/items/does_not_exist',
      { rawBody: '{bad', headers: { 'content-type': 'application/json' } },
    ],
    [
      'PATCH',
      '/admin/api/items/does_not_exist/1',
      { rawBody: '{bad', headers: { 'content-type': 'application/json' } },
    ],
    ['DELETE', '/admin/api/items/does_not_exist/1', {}],
    ['GET', '/admin/api/items/posts', {}],
    [
      'POST',
      '/admin/api/items/posts',
      { rawBody: '{bad', headers: { 'content-type': 'application/json' } },
    ],
    [
      'PATCH',
      '/admin/api/items/posts/abc',
      { rawBody: '{bad', headers: { 'content-type': 'application/json' } },
    ],
    ['DELETE', '/admin/api/items/posts/1', {}],
    ['GET', '/admin/api/items/_CMS_USERS', {}],
    ['GET', '/admin/api/items/_cms_roles', {}],
    ['GET', '/admin/api/items/sqlite_master', {}],
  ];
  for (const [method, path, opts] of anonCalls) {
    await expectError(await request(cms, env, method, path, opts), 401, 'UNAUTHENTICATED');
  }

  const reader = userCaller({ tables: { posts: ['read'] }, folders: {} }, 'reader', 'member');
  const forbiddenCalls: Array<[string, string, CallOpts]> = [
    ['GET', '/admin/api/items/does_not_exist', { caller: reader }],
    ['GET', '/admin/api/items/does_not_exist/1', { caller: reader }],
    [
      'POST',
      '/admin/api/items/does_not_exist',
      {
        caller: reader,
        rawBody: '{bad',
        headers: { 'content-type': 'application/json' },
      },
    ],
    [
      'PATCH',
      '/admin/api/items/does_not_exist/1',
      {
        caller: reader,
        rawBody: '{bad',
        headers: { 'content-type': 'application/json' },
      },
    ],
    ['DELETE', '/admin/api/items/does_not_exist/1', { caller: reader }],
    [
      'POST',
      '/admin/api/items/posts',
      {
        caller: reader,
        rawBody: '{bad',
        headers: { 'content-type': 'application/json' },
      },
    ],
    [
      'PATCH',
      '/admin/api/items/posts/abc',
      {
        caller: reader,
        rawBody: '{bad',
        headers: { 'content-type': 'application/json' },
      },
    ],
    ['DELETE', '/admin/api/items/posts/1', { caller: reader }],
    ['GET', '/admin/api/items/_cms_users', { caller: reader }],
    ['GET', '/admin/api/items/_CMS_USERS', { caller: reader }],
    ['GET', '/admin/api/items/_cms_roles', { caller: reader }],
    ['GET', '/admin/api/items/sqlite_master', { caller: reader }],
    ['GET', '/admin/api/items/sqlite_sequence', { caller: reader }],
  ];
  for (const [method, path, opts] of forbiddenCalls) {
    await expectError(await request(cms, env, method, path, opts), 403, 'FORBIDDEN');
  }

  assert.equal(
    (await request(cms, env, 'GET', '/admin/api/items/posts', { caller: reader })).status,
    200,
  );
});

test('lifecycle.startup default-admin recovery via ctx.input.sql and exported hashPassword works after deleting the last admin', async () => {
  const { cms, env, config } = makeRootCms();
  await cms.migrate(env);

  const firstLogin = await login(cms, env, ROOT.username, ROOT.password);
  assert.equal(firstLogin.res.status, 200);

  assert.equal(
    (
      await request(cms, env, 'DELETE', '/admin/api/items/_cms_users/root', {
        caller: ADMIN_CALLER,
      })
    ).status,
    204,
  );
  assert.equal((await login(cms, env, ROOT.username, ROOT.password)).res.status, 401);

  const recoveryPassword = 'recovered-pass-123';
  const cms2 = createCms(
    makeTestConfig({
      sql: config.sql,
      blob: config.blob,
      hooks: [
        {
          event: 'lifecycle.startup',
          async before(ctx) {
            const { sql } = ctx.input;
            const passwordHash = await hashPassword(recoveryPassword);
            await sql.run(
              'INSERT INTO _cms_users (username, email, role, password_hash) VALUES (?, ?, ?, ?) ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash, role = excluded.role',
              ['root', null, 'admin', passwordHash],
            );
          },
        },
      ],
    }),
  );

  const recovered = await login(cms2, env, 'root', recoveryPassword);
  assert.equal(recovered.res.status, 200);
  const adminSnapshot = {
    username: 'root',
    role: 'admin',
    panel: true,
    permissions: {
      tables: { '*': ['read', 'write', 'delete'] },
      folders: { '*': ['read', 'write', 'delete'] },
    },
  };
  assert.deepEqual(await jsonOf(recovered.res), { data: adminSnapshot });
  const me = await request(cms2, env, 'GET', '/admin/api/auth/me', {
    cookie: recovered.cookie,
  });
  assert.equal(me.status, 200);
  assert.deepEqual(await jsonOf(me), { data: adminSnapshot });
  assert.equal((await login(cms2, env, 'root', ROOT.password)).res.status, 401);

  // Replacing an existing admin's credentials via lifecycle.startup also works.
  const rotatedPassword = 'rotated-pass-456';
  const cms3 = createCms(
    makeTestConfig({
      sql: config.sql,
      blob: config.blob,
      hooks: [
        {
          event: 'lifecycle.startup',
          async before(ctx) {
            const { sql } = ctx.input;
            const passwordHash = await hashPassword(rotatedPassword);
            await sql.run(
              'INSERT INTO _cms_users (username, email, role, password_hash) VALUES (?, NULL, ?, ?) ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash, role = excluded.role',
              ['root', 'admin', passwordHash],
            );
          },
        },
      ],
    }),
  );
  assert.equal((await login(cms3, env, 'root', recoveryPassword)).res.status, 401);
  const rotated = await login(cms3, env, 'root', rotatedPassword);
  assert.equal(rotated.res.status, 200);
  assert.deepEqual(await jsonOf(rotated.res), { data: adminSnapshot });
  const rotatedMe = await request(cms3, env, 'GET', '/admin/api/auth/me', {
    cookie: rotated.cookie,
  });
  assert.equal(rotatedMe.status, 200);
  assert.deepEqual(await jsonOf(rotatedMe), { data: adminSnapshot });
});

// ============================================================================
// 11. Wave UI-0 regressions: panel_access, aggregates, dropIndex, files move,
//     conditional PUT, includeHidden, asset basePath sentinel
// ============================================================================

test('panel_access: seeded flags, public rejection, canonicalization, live toggle, and no data access grant', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);
  await createPosts(cms, env);

  // Seeded adminRole has panel=true, public '' has panel=false.
  const seeded = await request(
    cms,
    env,
    'GET',
    '/admin/api/items/_cms_roles?select=name,panel_access',
    { caller: ADMIN_CALLER },
  );
  assert.equal(seeded.status, 200);
  const seededRows = (await jsonOf(seeded)).data as Row[];
  const panelByName = new Map(seededRows.map((r) => [String(r.name), r.panel_access]));
  assert.equal(Number(panelByName.get('admin')), 1);
  assert.equal(Number(panelByName.get('')), 0);

  const admin = await cms.admin(env);
  assert.equal(admin.caller.panel, true);

  // Public role can never gain panel access, via HTTP or CmsClient.
  for (const raw of [1, true, '1']) {
    await expectError(
      await request(cms, env, 'PATCH', '/admin/api/items/_cms_roles/~', {
        caller: ADMIN_CALLER,
        body: { panel_access: raw },
      }),
      400,
      'VALIDATION',
    );
  }
  await assert.rejects(
    () => admin.update('_cms_roles', '', { panel_access: 1 }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => admin.create('_cms_roles', { name: '', panel_access: true }),
    isHttpError(400, 'VALIDATION'),
  );
  // Public role with panel_access 0 is allowed.
  const publicZero = await request(cms, env, 'PATCH', '/admin/api/items/_cms_roles/~', {
    caller: ADMIN_CALLER,
    body: { panel_access: 0 },
  });
  assert.equal(publicZero.status, 200);
  assert.equal((await jsonOf(publicZero)).data.panel_access, 0);
  await expectError(
    await request(cms, env, 'PATCH', '/admin/api/items/_cms_roles/~', {
      caller: ADMIN_CALLER,
      body: { panel_access: 2 },
    }),
    400,
    'VALIDATION',
  );

  // Create an editor role with panel access and one read permission.
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_roles', {
        caller: ADMIN_CALLER,
        body: {
          name: 'editor',
          panel_access: 1,
          table_permissions: { posts: ['read'] },
          folder_permissions: {},
        },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
        caller: ADMIN_CALLER,
        body: { username: 'alice', password: 'alicepass1', role: 'editor' },
      })
    ).status,
    201,
  );

  const perms = { tables: { posts: ['read'] }, folders: {} };
  const login1 = await login(cms, env, 'alice', 'alicepass1');
  assert.equal(login1.res.status, 200);
  assert.deepEqual(await jsonOf(login1.res), {
    data: { username: 'alice', role: 'editor', panel: true, permissions: perms },
  });
  const cookie = login1.cookie;
  const meNow = await request(cms, env, 'GET', '/admin/api/auth/me', { cookie });
  assert.deepEqual(await jsonOf(meNow), {
    data: { username: 'alice', role: 'editor', panel: true, permissions: perms },
  });

  // Accepted panel_access forms canonicalize to 0/1 and immediately update the
  // existing session's /auth/me and a fresh login response.
  const accepted: Array<[unknown, 0 | 1]> = [
    [0, 0],
    [1, 1],
    [false, 0],
    [true, 1],
    ['0', 0],
    ['1', 1],
  ];
  for (const [raw, expected] of accepted) {
    const patch = await request(cms, env, 'PATCH', '/admin/api/items/_cms_roles/editor', {
      caller: ADMIN_CALLER,
      body: { panel_access: raw },
    });
    assert.equal(patch.status, 200, `panel_access=${String(raw)}`);
    assert.equal((await jsonOf(patch)).data.panel_access, expected);

    const meRes = await request(cms, env, 'GET', '/admin/api/auth/me', { cookie });
    assert.equal((await jsonOf(meRes)).data.panel, expected === 1, `me for ${String(raw)}`);

    const relogin = await login(cms, env, 'alice', 'alicepass1');
    assert.equal(relogin.res.status, 200);
    assert.equal(
      (await jsonOf(relogin.res)).data.panel,
      expected === 1,
      `login for ${String(raw)}`,
    );
  }

  // Invalid panel_access values on a normal role are 400 VALIDATION.
  for (const raw of [2, -1, 1.5, 'yes', '2', '', null, {}, []]) {
    const bad = await request(cms, env, 'PATCH', '/admin/api/items/_cms_roles/editor', {
      caller: ADMIN_CALLER,
      body: { panel_access: raw },
    });
    assert.equal(bad.status, 400, `panel_access=${String(raw)}`);
    assert.equal((await jsonOf(bad)).error.code, 'VALIDATION');
  }

  // panel_access is a UI flag only: a role with panel=true and empty
  // permissions gets no data access anywhere.
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_roles', {
        caller: ADMIN_CALLER,
        body: {
          name: 'panelonly',
          panel_access: 1,
          table_permissions: {},
          folder_permissions: {},
        },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
        caller: ADMIN_CALLER,
        body: { username: 'puser', password: 'puserpass1', role: 'panelonly' },
      })
    ).status,
    201,
  );
  const pLogin = await login(cms, env, 'puser', 'puserpass1');
  assert.equal(pLogin.res.status, 200);
  assert.deepEqual(await jsonOf(pLogin.res), {
    data: {
      username: 'puser',
      role: 'panelonly',
      panel: true,
      permissions: { tables: {}, folders: {} },
    },
  });
  for (const path of [
    '/admin/api/items/posts',
    '/admin/api/items/_cms_users',
    '/admin/api/items/sqlite_master',
    '/admin/api/files',
  ]) {
    await expectError(
      await request(cms, env, 'GET', path, { cookie: pLogin.cookie }),
      403,
      'FORBIDDEN',
    );
  }
  const pSchema = await request(cms, env, 'GET', '/admin/api/schema', {
    cookie: pLogin.cookie,
  });
  assert.equal(pSchema.status, 200);
  assert.deepEqual((await jsonOf(pSchema)).data, []);

  const pRole = await cms.as(env, 'panelonly');
  assert.equal(pRole.caller.panel, true);
  assert.deepEqual(pRole.caller.permissions, { tables: {}, folders: {} });
  await assert.rejects(() => pRole.list('posts'), isHttpError(403, 'FORBIDDEN'));
});

test('panel_access: deleted or missing role cookies resolve panel=false and empty permissions', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);
  await seedPost(cms, env, { title: 'secret' });

  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_roles', {
        caller: ADMIN_CALLER,
        body: {
          name: 'ghostpanel',
          panel_access: 1,
          table_permissions: { posts: ['read'] },
          folder_permissions: {},
        },
      })
    ).status,
    201,
  );

  const cookie = `${SESSION_COOKIE}=${await signSession(
    { u: 'ghost', r: 'ghostpanel' },
    SECRET,
    3600,
  )}`;
  const before = await request(cms, env, 'GET', '/admin/api/auth/me', { cookie });
  assert.equal(before.status, 200);
  assert.deepEqual(await jsonOf(before), {
    data: {
      username: 'ghost',
      role: 'ghostpanel',
      panel: true,
      permissions: { tables: { posts: ['read'] }, folders: {} },
    },
  });

  assert.equal(
    (
      await request(cms, env, 'DELETE', '/admin/api/items/_cms_roles/ghostpanel', {
        caller: ADMIN_CALLER,
      })
    ).status,
    204,
  );

  // Deleted role: cookie still authenticates (identity), but panel=false and
  // permissions are empty; data routes fail closed with 403.
  const after = await request(cms, env, 'GET', '/admin/api/auth/me', { cookie });
  assert.equal(after.status, 200);
  assert.deepEqual(await jsonOf(after), {
    data: {
      username: 'ghost',
      role: 'ghostpanel',
      panel: false,
      permissions: { tables: {}, folders: {} },
    },
  });
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/posts', { cookie }),
    403,
    'FORBIDDEN',
  );
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/_cms_users', { cookie }),
    403,
    'FORBIDDEN',
  );

  const missingCookie = `${SESSION_COOKIE}=${await signSession(
    { u: 'nobody', r: 'never-role' },
    SECRET,
    3600,
  )}`;
  const missingMe = await request(cms, env, 'GET', '/admin/api/auth/me', {
    cookie: missingCookie,
  });
  assert.equal(missingMe.status, 200);
  assert.deepEqual(await jsonOf(missingMe), {
    data: {
      username: 'nobody',
      role: 'never-role',
      panel: false,
      permissions: { tables: {}, folders: {} },
    },
  });
});

test('aggregates: count respects filter/offset, validates input, scopes via rows.select hooks, invalidates on write, and system tables leak no hashes', async () => {
  const { cms, env } = makeCms();
  await createPosts(cms, env);
  const first = await seedPost(cms, env, { title: 'a1', author: 'alice' });
  await seedPost(cms, env, { title: 'a2', author: 'alice' });
  await seedPost(cms, env, { title: 'b1', author: 'bob' });

  const countRes = await request(cms, env, 'GET', '/admin/api/items/posts?aggregate=count', {
    caller: ADMIN_CALLER,
  });
  assert.equal(countRes.status, 200);
  const countBody = await jsonOf(countRes);
  assert.equal(countBody.data.length, 3);
  assert.deepEqual(countBody.meta, { limit: 50, offset: 0, aggregates: { count: 3 } });

  // Count ignores paging (including offset past the end).
  const pastEnd = await jsonOf(
    await request(
      cms,
      env,
      'GET',
      '/admin/api/items/posts?aggregate=count&limit=1&offset=99',
      { caller: ADMIN_CALLER },
    ),
  );
  assert.deepEqual(pastEnd.data, []);
  assert.deepEqual(pastEnd.meta, { limit: 1, offset: 99, aggregates: { count: 3 } });

  // Count respects filter.
  const filtered = await jsonOf(
    await request(
      cms,
      env,
      'GET',
      `/admin/api/items/posts?aggregate=count&filter=${encodeURIComponent("author == 'alice'")}`,
      { caller: ADMIN_CALLER },
    ),
  );
  assert.equal(filtered.meta.aggregates.count, 2);
  assert.equal(filtered.data.length, 2);

  // Invalid aggregate specifications -> 400 VALIDATION.
  for (const q of [
    'count(*)',
    'count;drop',
    'sum',
    'COUNT',
    'count,count',
    'count,',
    '%20',
  ]) {
    await expectError(
      await request(cms, env, 'GET', `/admin/api/items/posts?aggregate=${q}`, {
        caller: ADMIN_CALLER,
      }),
      400,
      'VALIDATION',
    );
  }

  // Empty/absent aggregate keeps the old meta shape.
  for (const suffix of ['', '?aggregate=']) {
    const res = await request(cms, env, 'GET', `/admin/api/items/posts${suffix}`, {
      caller: ADMIN_CALLER,
    });
    assert.equal(res.status, 200);
    const body = await jsonOf(res);
    assert.equal('aggregates' in body.meta, false);
  }

  // Permission check precedes aggregate validation.
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/posts?aggregate=sum'),
    401,
    'UNAUTHENTICATED',
  );
  await expectError(
    await request(cms, env, 'GET', '/admin/api/items/posts?aggregate=sum', {
      caller: userCaller({ tables: { posts: ['write'] }, folders: {} }, 'w', 'writer'),
    }),
    403,
    'FORBIDDEN',
  );

  // Writes invalidate the cached aggregate.
  assert.equal(
    (
      await jsonOf(
        await request(cms, env, 'GET', '/admin/api/items/posts?aggregate=count', {
          caller: ADMIN_CALLER,
        }),
      )
    ).meta.aggregates.count,
    3,
  );
  assert.equal(
    (
      await request(cms, env, 'PATCH', `/admin/api/items/posts/${String(first.id)}`, {
        caller: ADMIN_CALLER,
        body: { title: 'a1-updated' },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await jsonOf(
        await request(cms, env, 'GET', '/admin/api/items/posts?aggregate=count', {
          caller: ADMIN_CALLER,
        }),
      )
    ).meta.aggregates.count,
    3,
  );
  await seedPost(cms, env, { title: 'b2', author: 'bob' });
  assert.equal(
    (
      await jsonOf(
        await request(cms, env, 'GET', '/admin/api/items/posts?aggregate=count', {
          caller: ADMIN_CALLER,
        }),
      )
    ).meta.aggregates.count,
    4,
  );

  // CmsClient.list aggregates plumbing and validation.
  const admin = await cms.admin(env);
  const clientAgg = await admin.list('posts', { aggregates: ['count'], limit: 1, offset: 0 });
  assert.deepEqual(clientAgg.meta, { limit: 1, offset: 0, aggregates: { count: 4 } });
  const clientFiltered = await admin.list('posts', {
    aggregates: ['count'],
    filter: "author == 'alice'",
  });
  assert.equal(clientFiltered.meta.aggregates?.count, 2);
  const clientEmpty = await admin.list('posts', { aggregates: [] });
  assert.equal('aggregates' in clientEmpty.meta, false);
  await assert.rejects(
    () => admin.list('posts', { aggregates: ['avg'] as any }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => admin.list('posts', { aggregates: 'count' as any }),
    isHttpError(400, 'VALIDATION'),
  );
  await assert.rejects(
    () => admin.list('posts', { aggregates: ['count', 'count'] as any }),
    isHttpError(400, 'VALIDATION'),
  );

  // System table aggregates work with read permission and leak no hashes.
  assert.equal(
    (
      await request(cms, env, 'POST', '/admin/api/items/_cms_users', {
        caller: ADMIN_CALLER,
        body: { username: 'u1', password: 'password123', email: 'u1@example.com' },
      })
    ).status,
    201,
  );
  const usersAggRes = await request(
    cms,
    env,
    'GET',
    '/admin/api/items/_cms_users?aggregate=count',
    { caller: ADMIN_CALLER },
  );
  assert.equal(usersAggRes.status, 200);
  const usersAggText = await usersAggRes.text();
  assert.equal(usersAggText.includes('password_hash'), false);
  assert.equal(usersAggText.includes('pbkdf2'), false);
  const usersAgg = JSON.parse(usersAggText) as Json;
  assert.equal(usersAgg.meta.aggregates.count, 1);

  // Caller-dependent rows.select hook scopes rows and count consistently.
  const hooks: Hook[] = [
    {
      event: 'rows.select',
      before(ctx) {
        if (ctx.input.table.toLowerCase() !== 'posts') return;
        const query = ctx.input.query;
        const owner: FilterExpr = {
          kind: 'cmp',
          column: 'author',
          op: '==',
          value: ctx.caller.username,
        };
        query.filter =
          query.filter === null
            ? owner
            : { kind: 'and', left: query.filter, right: owner };
      },
    },
  ];
  const scoped = makeCms({ hooks });
  await createPosts(scoped.cms, scoped.env);
  await seedPost(scoped.cms, scoped.env, { title: 'a1', author: 'alice' });
  await seedPost(scoped.cms, scoped.env, { title: 'a2', author: 'alice' });
  await seedPost(scoped.cms, scoped.env, { title: 'b1', author: 'bob' });

  const perms: RolePermissions = { tables: { posts: ['read'] }, folders: {} };
  const alice = userCaller(perms, 'alice', 'member');
  const bob = userCaller(perms, 'bob', 'member');

  const aAgg = await jsonOf(
    await request(scoped.cms, scoped.env, 'GET', '/admin/api/items/posts?aggregate=count', {
      caller: alice,
    }),
  );
  const bAgg = await jsonOf(
    await request(scoped.cms, scoped.env, 'GET', '/admin/api/items/posts?aggregate=count', {
      caller: bob,
    }),
  );
  assert.equal(aAgg.meta.aggregates.count, 2);
  assert.equal(aAgg.data.length, 2);
  assert.equal(bAgg.meta.aggregates.count, 1);
  assert.equal(bAgg.data.length, 1);

  // Repeat calls (cache hits) stay scoped; explicit filter composes with the hook.
  assert.equal(
    (
      await jsonOf(
        await request(scoped.cms, scoped.env, 'GET', '/admin/api/items/posts?aggregate=count', {
          caller: alice,
        }),
      )
    ).meta.aggregates.count,
    2,
  );
  const bobFiltered = await jsonOf(
    await request(
      scoped.cms,
      scoped.env,
      'GET',
      `/admin/api/items/posts?aggregate=count&filter=${encodeURIComponent("author != 'nobody'")}`,
      { caller: bob },
    ),
  );
  assert.equal(bobFiltered.meta.aggregates.count, 1);
  assert.equal(bobFiltered.data.length, 1);
});

test('dropIndex: permission matrix, schema cache coherence, missing/system guards, and recreate after drop', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);

  const created = await request(cms, env, 'POST', '/admin/api/tables', {
    caller: ADMIN_CALLER,
    body: {
      name: 'articles',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
        { name: 'title', type: 'TEXT' },
      ],
      indexes: [{ columns: ['title'] }],
    },
  });
  assert.equal(created.status, 201);
  const createdIndexes = (await jsonOf(created)).data.indexes as Json[];
  assert.deepEqual(createdIndexes.map((i) => i.name), ['articles_title_idx']);

  // Anonymous -> 401; authenticated read/write lacking delete -> 403.
  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/tables/articles/indexes/articles_title_idx'),
    401,
    'UNAUTHENTICATED',
  );
  const readWriteOnly = userCaller(
    { tables: { articles: ['read', 'write'] }, folders: {} },
    'rw',
    'rw',
  );
  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/tables/articles/indexes/articles_title_idx', {
      caller: readWriteOnly,
    }),
    403,
    'FORBIDDEN',
  );

  // Index still present in /schema after denied attempts.
  let schema = await jsonOf(
    await request(cms, env, 'GET', '/admin/api/schema', { caller: ADMIN_CALLER }),
  );
  let articles = (schema.data as Json[]).find((s) => s.name === 'articles');
  assert.ok(articles);
  assert.deepEqual(articles.indexes.map((i: Json) => i.name), ['articles_title_idx']);

  // Admin drop succeeds; /schema reflects removal immediately.
  const dropped = await request(
    cms,
    env,
    'DELETE',
    '/admin/api/tables/articles/indexes/articles_title_idx',
    { caller: ADMIN_CALLER },
  );
  assert.equal(dropped.status, 200);
  assert.deepEqual((await jsonOf(dropped)).data.indexes, []);
  schema = await jsonOf(
    await request(cms, env, 'GET', '/admin/api/schema', { caller: ADMIN_CALLER }),
  );
  articles = (schema.data as Json[]).find((s) => s.name === 'articles');
  assert.ok(articles);
  assert.deepEqual(articles.indexes, []);

  // Missing index / missing table -> 404.
  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/tables/articles/indexes/articles_title_idx', {
      caller: ADMIN_CALLER,
    }),
    404,
    'NOT_FOUND',
  );
  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/tables/missing_table/indexes/any_idx', {
      caller: ADMIN_CALLER,
    }),
    404,
    'NOT_FOUND',
  );

  // System table and internal (sqlite_autoindex_*) indexes are rejected 400.
  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/tables/_cms_roles/indexes/any_idx', {
      caller: ADMIN_CALLER,
    }),
    400,
    'VALIDATION',
  );
  await expectError(
    await request(cms, env, 'DELETE', '/admin/api/tables/_CMS_ROLES/indexes/any_idx', {
      caller: ADMIN_CALLER,
    }),
    400,
    'VALIDATION',
  );

  const uniq = await request(cms, env, 'POST', '/admin/api/tables', {
    caller: ADMIN_CALLER,
    body: {
      name: 'uniqtab',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'email', type: 'TEXT', unique: true },
      ],
    },
  });
  assert.equal(uniq.status, 201);
  const autoindex = ((await jsonOf(uniq)).data.indexes as Json[]).find((i) =>
    String(i.name).toLowerCase().startsWith('sqlite_autoindex_'),
  );
  assert.ok(autoindex, 'inline UNIQUE column autoindex is introspected');
  await expectError(
    await request(
      cms,
      env,
      'DELETE',
      `/admin/api/tables/uniqtab/indexes/${encodeURIComponent(String(autoindex!.name))}`,
      { caller: ADMIN_CALLER },
    ),
    400,
    'VALIDATION',
  );
  const uniqSchema = await jsonOf(
    await request(cms, env, 'GET', '/admin/api/schema', { caller: ADMIN_CALLER }),
  );
  const uniqTable = (uniqSchema.data as Json[]).find((s) => s.name === 'uniqtab');
  assert.ok(uniqTable);
  assert.ok(
    (uniqTable.indexes as Json[]).some((i) => i.name === autoindex!.name),
    'autoindex must remain after rejected drop',
  );

  // Recreating the same index name after a drop works.
  const recreated = await request(cms, env, 'POST', '/admin/api/tables/articles/indexes', {
    caller: ADMIN_CALLER,
    body: { name: 'articles_title_idx', columns: ['title'] },
  });
  assert.equal(recreated.status, 200);
  assert.deepEqual(
    ((await jsonOf(recreated)).data.indexes as Json[]).map((i) => i.name),
    ['articles_title_idx'],
  );
});

test('files move: permission matrix, cross-prefix isolation, metadata/content preservation, conflicts, validation, and hook', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);
  const admin = await cms.admin(env);
  const put = (key: string, body = 'x', contentType = 'text/plain') =>
    request(cms, env, 'PUT', `/admin/api/files/${key}`, {
      caller: ADMIN_CALLER,
      rawBody: body,
      headers: { 'content-type': contentType },
    });
  const move = (body: unknown, caller: Caller = ADMIN_CALLER) =>
    request(cms, env, 'POST', '/admin/api/files/move', { caller, body });

  // Successful move preserves content/content-type and removes the source.
  assert.equal((await put('src/a.txt', 'hello', 'text/plain')).status, 200);
  const moved = await move({ from: 'src/a.txt', to: 'dest/b.txt' });
  assert.equal(moved.status, 200);
  const movedMeta = (await jsonOf(moved)).data as Json;
  assert.equal(movedMeta.key, 'dest/b.txt');
  assert.equal(movedMeta.size, 5);
  assert.equal(movedMeta.contentType, 'text/plain');
  const destGet = await request(cms, env, 'GET', '/admin/api/files/dest/b.txt', {
    caller: ADMIN_CALLER,
  });
  assert.equal(destGet.status, 200);
  assert.equal(await destGet.text(), 'hello');
  await expectError(
    await request(cms, env, 'GET', '/admin/api/files/src/a.txt', { caller: ADMIN_CALLER }),
    404,
    'NOT_FOUND',
  );

  // Custom metadata (seeded via CmsClient.files.put) moves with the object.
  await admin.files.put('meta/src.bin', new Uint8Array([1, 2, 3]), {
    contentType: 'application/x-custom',
    custom: { tag: 'keep' },
  });
  const metaMoved = await move({ from: 'meta/src.bin', to: 'meta/dst.bin' });
  assert.equal(metaMoved.status, 200);
  const metaBody = (await jsonOf(metaMoved)).data as Json;
  assert.equal(metaBody.contentType, 'application/x-custom');
  assert.deepEqual(metaBody.custom, { tag: 'keep' });
  const movedHead = await admin.files.head('meta/dst.bin');
  assert.ok(movedHead);
  assert.deepEqual(movedHead!.custom, { tag: 'keep' });
  assert.equal(await admin.files.head('meta/src.bin'), null);

  // Destination exists -> 409 unless overwrite:true; source/dest stay intact on conflict.
  assert.equal((await put('c/src.txt', 'source', 'text/plain')).status, 200);
  assert.equal((await put('c/dest.txt', 'old', 'application/json')).status, 200);
  await expectError(await move({ from: 'c/src.txt', to: 'c/dest.txt' }), 409, 'CONFLICT');
  await expectError(
    await move({ from: 'c/src.txt', to: 'c/dest.txt', overwrite: false }),
    409,
    'CONFLICT',
  );
  assert.equal(
    await (
      await request(cms, env, 'GET', '/admin/api/files/c/src.txt', { caller: ADMIN_CALLER })
    ).text(),
    'source',
  );
  assert.equal(
    await (
      await request(cms, env, 'GET', '/admin/api/files/c/dest.txt', { caller: ADMIN_CALLER })
    ).text(),
    'old',
  );
  const overwritten = await move({ from: 'c/src.txt', to: 'c/dest.txt', overwrite: true });
  assert.equal(overwritten.status, 200);
  const overGet = await request(cms, env, 'GET', '/admin/api/files/c/dest.txt', {
    caller: ADMIN_CALLER,
  });
  assert.equal(await overGet.text(), 'source');
  assert.equal(overGet.headers.get('content-type'), 'text/plain');
  await expectError(
    await request(cms, env, 'GET', '/admin/api/files/c/src.txt', { caller: ADMIN_CALLER }),
    404,
    'NOT_FOUND',
  );
  assert.equal(
    (await jsonOf(await request(cms, env, 'GET', '/admin/api/files/dest/', { caller: ADMIN_CALLER })))
      .data.some((e: Json) => e.key === 'dest/b.txt'),
    true,
  );

  // Missing source 404; from === to 400; malformed/invalid bodies and keys 400.
  await expectError(await move({ from: 'missing.txt', to: 'dest/x.txt' }), 404, 'NOT_FOUND');
  await expectError(await move({ from: 'src/a.txt', to: '/src/a.txt' }), 400, 'VALIDATION');
  const badBodies: unknown[] = [
    { from: '../escape.txt', to: 'dest/x.txt' },
    { from: 'src/a.txt', to: 'dest/' },
    { from: 'a//b', to: 'dest/x.txt' },
    { from: 'src/a.txt', to: 'dest/..' },
    { from: 'src/a.txt' },
    { to: 'dest/x.txt' },
    { from: 1, to: 'dest/x.txt' },
    { from: 'src/a.txt', to: 'dest/x.txt', overwrite: 'true' },
    { from: 'src/a.txt', to: 'dest/x.txt', overwrite: 1 },
  ];
  for (const body of badBodies) {
    await expectError(await move(body), 400, 'VALIDATION');
  }
  await expectError(
    await request(cms, env, 'POST', '/admin/api/files/move', {
      caller: ADMIN_CALLER,
      rawBody: '{bad',
      headers: { 'content-type': 'application/json' },
    }),
    400,
    'VALIDATION',
  );
  await expectError(
    await request(cms, env, 'POST', '/admin/api/files/move', {
      caller: ADMIN_CALLER,
      body: [],
    }),
    400,
    'VALIDATION',
  );

  // Permission matrix: read+delete on source AND write on dest are required.
  assert.equal((await put('src/p1.txt', 'p1')).status, 200);
  await expectError(
    await move({ from: 'src/p1.txt', to: 'dest/p1.txt' }, anonCaller()),
    401,
    'UNAUTHENTICATED',
  );
  const missingDestWrite = userCaller(
    { tables: {}, folders: { 'src/': ['read', 'delete'], 'dest/': ['read'] } },
    'u1',
    'r',
  );
  await expectError(
    await move({ from: 'src/p1.txt', to: 'dest/p1.txt' }, missingDestWrite),
    403,
    'FORBIDDEN',
  );
  const missingSourceDelete = userCaller(
    { tables: {}, folders: { 'src/': ['read', 'write'], 'dest/': ['read', 'write'] } },
    'u2',
    'r',
  );
  await expectError(
    await move({ from: 'src/p1.txt', to: 'dest/p1.txt' }, missingSourceDelete),
    403,
    'FORBIDDEN',
  );
  const missingSourceRead = userCaller(
    { tables: {}, folders: { 'src/': ['write', 'delete'], 'dest/': ['read', 'write'] } },
    'u3',
    'r',
  );
  await expectError(
    await move({ from: 'src/p1.txt', to: 'dest/p1.txt' }, missingSourceRead),
    403,
    'FORBIDDEN',
  );
  // Source remains untouched after every denied attempt.
  assert.equal(
    (await request(cms, env, 'GET', '/admin/api/files/src/p1.txt', { caller: ADMIN_CALLER }))
      .status,
    200,
  );
  assert.equal(
    (await request(cms, env, 'GET', '/admin/api/files/dest/p1.txt', { caller: ADMIN_CALLER }))
      .status,
    404,
  );

  // Role allowed on source but not destination stays isolated; full combo succeeds.
  const allowed = userCaller(
    { tables: {}, folders: { 'src/': ['read', 'delete'], 'dest/': ['write'] } },
    'mover',
    'mover',
  );
  const allowedMove = await move({ from: 'src/p1.txt', to: 'dest/p1.txt' }, allowed);
  assert.equal(allowedMove.status, 200);
  assert.equal((await jsonOf(allowedMove)).data.key, 'dest/p1.txt');
  assert.equal(
    (await request(cms, env, 'GET', '/admin/api/files/dest/p1.txt', { caller: ADMIN_CALLER }))
      .status,
    200,
  );
  assert.equal(
    (await request(cms, env, 'GET', '/admin/api/files/src/p1.txt', { caller: ADMIN_CALLER }))
      .status,
    404,
  );

  // files.move hook is invoked once with from/to; denial prevents the change.
  const hookCalls: Array<{ event: string; from?: string; to?: string; caller: Caller }> = [];
  let denyMove = false;
  const hooks: Hook[] = [
    {
      event: 'files.move',
      before(ctx) {
        hookCalls.push({
          event: ctx.event,
          from: ctx.input.from,
          to: ctx.input.to,
          caller: ctx.caller,
        });
        if (denyMove) throw new HttpError(403, 'FORBIDDEN', 'move denied by hook');
      },
    },
  ];
  const hooked = makeCms({ hooks });
  const hookedPut = (key: string, body: string) =>
    request(hooked.cms, hooked.env, 'PUT', `/admin/api/files/${key}`, {
      caller: ADMIN_CALLER,
      rawBody: body,
      headers: { 'content-type': 'text/plain' },
    });
  assert.equal((await hookedPut('h/src.txt', 'hooked')).status, 200);
  denyMove = true;
  await expectError(
    await request(hooked.cms, hooked.env, 'POST', '/admin/api/files/move', {
      caller: ADMIN_CALLER,
      body: { from: 'h/src.txt', to: 'h/dst.txt' },
    }),
    403,
    'FORBIDDEN',
  );
  assert.equal(hookCalls.length, 1);
  assert.equal(hookCalls[0]!.event, 'files.move');
  assert.equal(hookCalls[0]!.from, 'h/src.txt');
  assert.equal(hookCalls[0]!.to, 'h/dst.txt');
  assert.equal(hookCalls[0]!.caller, ADMIN_CALLER);
  assert.equal(
    (await request(hooked.cms, hooked.env, 'GET', '/admin/api/files/h/src.txt', {
      caller: ADMIN_CALLER,
    })).status,
    200,
  );
  assert.equal(
    (await request(hooked.cms, hooked.env, 'GET', '/admin/api/files/h/dst.txt', {
      caller: ADMIN_CALLER,
    })).status,
    404,
  );

  denyMove = false;
  const allowedByHook = await request(hooked.cms, hooked.env, 'POST', '/admin/api/files/move', {
    caller: ADMIN_CALLER,
    body: { from: 'h/src.txt', to: 'h/dst.txt' },
  });
  assert.equal(allowedByHook.status, 200);
  assert.equal(hookCalls.length, 2);
  assert.equal(hookCalls[1]!.event, 'files.move');
  assert.equal(hookCalls[1]!.from, 'h/src.txt');
  assert.equal(hookCalls[1]!.to, 'h/dst.txt');
  const hookDest = await request(hooked.cms, hooked.env, 'GET', '/admin/api/files/h/dst.txt', {
    caller: ADMIN_CALLER,
  });
  assert.equal(hookDest.status, 200);
  assert.equal(await hookDest.text(), 'hooked');
});

test('conditional PUT: If-None-Match/If-Match semantics, 412 envelopes, precedence, and write-only precondition access', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);
  const put = (key: string, body: string, headers: Record<string, string> = {}) =>
    request(cms, env, 'PUT', `/admin/api/files/${key}`, {
      caller: ADMIN_CALLER,
      rawBody: body,
      headers: { 'content-type': 'text/plain', ...headers },
    });

  // Plain PUT regression (no conditional headers).
  const plain = await put('cond/a.txt', 'v1');
  assert.equal(plain.status, 200);
  const etag1 = String((await jsonOf(plain)).data.etag);
  assert.ok(etag1.length > 0);
  const plainOverwrite = await put('cond/a.txt', 'v1b');
  assert.equal(plainOverwrite.status, 200);
  const etag1b = String((await jsonOf(plainOverwrite)).data.etag);
  assert.ok(etag1b.length > 0);

  // If-None-Match: * creates when missing, 412 when present (object unchanged).
  const createdNew = await put('cond/new.txt', 'new-body', { 'if-none-match': '*' });
  assert.equal(createdNew.status, 200);
  assert.equal((await jsonOf(createdNew)).data.key, 'cond/new.txt');
  const existing412 = await put('cond/new.txt', 'replacement', { 'if-none-match': '*' });
  await expectError(existing412, 412, 'PRECONDITION_FAILED');
  assert.equal(
    await (
      await request(cms, env, 'GET', '/admin/api/files/cond/new.txt', { caller: ADMIN_CALLER })
    ).text(),
    'new-body',
  );

  // If-Match matching quoted and raw ETag succeeds; wrong/empty etag fails 412.
  const head = await request(cms, env, 'HEAD', '/admin/api/files/cond/a.txt', {
    caller: ADMIN_CALLER,
  });
  assert.equal(head.status, 200);
  const quotedEtag = head.headers.get('etag');
  assert.ok(quotedEtag && quotedEtag.startsWith('"') && quotedEtag.endsWith('"'));
  const rawEtag = quotedEtag!.slice(1, -1);

  const quotedMatch = await put('cond/a.txt', 'v2', { 'if-match': quotedEtag! });
  assert.equal(quotedMatch.status, 200);
  const etag2 = String((await jsonOf(quotedMatch)).data.etag);
  const rawMatch = await put('cond/a.txt', 'v3', { 'if-match': etag2 });
  assert.equal(rawMatch.status, 200);
  const etag3 = String((await jsonOf(rawMatch)).data.etag);

  const wrongMatch = await put('cond/a.txt', 'bad', { 'if-match': '"wrong-etag"' });
  await expectError(wrongMatch, 412, 'PRECONDITION_FAILED');
  const emptyMatch = await put('cond/a.txt', 'bad', { 'if-match': '' });
  await expectError(emptyMatch, 412, 'PRECONDITION_FAILED');
  const starMatch = await put('cond/a.txt', 'v4', { 'if-match': '*' });
  assert.equal(starMatch.status, 200);
  const etag4 = String((await jsonOf(starMatch)).data.etag);
  assert.notEqual(etag3, etag4);

  // First PUT (no existing object): If-Match * or any etag fails 412.
  for (const value of ['*', '"anything"', etag4]) {
    const res = await put('cond/missing-first.txt', 'x', { 'if-match': value });
    await expectError(res, 412, 'PRECONDITION_FAILED');
  }
  await expectError(
    await request(cms, env, 'GET', '/admin/api/files/cond/missing-first.txt', {
      caller: ADMIN_CALLER,
    }),
    404,
    'NOT_FOUND',
  );

  // Both headers on an existing object: If-Match matching + If-None-Match:* -> 412;
  // wrong If-Match fails first with an If-Match message.
  const bothFailRes = await put('cond/new.txt', 'both', {
    'if-match': quotedEtag ?? '*',
    'if-none-match': '*',
  });
  const bothFailBody = await expectError(
    await put('cond/new.txt', 'both', { 'if-match': '*', 'if-none-match': '*' }),
    412,
    'PRECONDITION_FAILED',
  );
  assert.match(String(bothFailBody.error.message), /If-None-Match/i);
  assert.equal(bothFailRes.status, 412);
  const wrongFirst = await put('cond/new.txt', 'both', {
    'if-match': '"wrong"',
    'if-none-match': '*',
  });
  const wrongFirstBody = await expectError(wrongFirst, 412, 'PRECONDITION_FAILED');
  assert.match(String(wrongFirstBody.error.message), /If-Match/i);

  // Plain PUT without headers still overwrites existing objects.
  const plainAgain = await put('cond/a.txt', 'v5');
  assert.equal(plainAgain.status, 200);
  assert.equal(
    await (
      await request(cms, env, 'GET', '/admin/api/files/cond/a.txt', { caller: ADMIN_CALLER })
    ).text(),
    'v5',
  );

  // Write-only role (no read) can still evaluate preconditions via internal head.
  const writeOnly = userCaller({ tables: {}, folders: { 'cond/': ['write'] } }, 'writer', 'w');
  await expectError(
    await request(cms, env, 'GET', '/admin/api/files/cond/a.txt', { caller: writeOnly }),
    403,
    'FORBIDDEN',
  );
  const writerHead = await request(cms, env, 'HEAD', '/admin/api/files/cond/a.txt', {
    caller: ADMIN_CALLER,
  });
  const writerEtag = writerHead.headers.get('etag')!;

  await expectError(
    await request(cms, env, 'PUT', '/admin/api/files/cond/a.txt', {
      caller: writeOnly,
      rawBody: 'bad',
      headers: { 'content-type': 'text/plain', 'if-match': '"wrong"' },
    }),
    412,
    'PRECONDITION_FAILED',
  );
  const writerMatch = await request(cms, env, 'PUT', '/admin/api/files/cond/a.txt', {
    caller: writeOnly,
    rawBody: 'writer-v1',
    headers: { 'content-type': 'text/plain', 'if-match': writerEtag },
  });
  assert.equal(writerMatch.status, 200);
  assert.equal(
    await (
      await request(cms, env, 'GET', '/admin/api/files/cond/a.txt', { caller: ADMIN_CALLER })
    ).text(),
    'writer-v1',
  );
  const writerCreate = await request(cms, env, 'PUT', '/admin/api/files/cond/wnew.txt', {
    caller: writeOnly,
    rawBody: 'wnew',
    headers: { 'content-type': 'text/plain', 'if-none-match': '*' },
  });
  assert.equal(writerCreate.status, 200);
  await expectError(
    await request(cms, env, 'PUT', '/admin/api/files/cond/wnew.txt', {
      caller: writeOnly,
      rawBody: 'again',
      headers: { 'content-type': 'text/plain', 'if-none-match': '*' },
    }),
    412,
    'PRECONDITION_FAILED',
  );
  const writerPlain = await request(cms, env, 'PUT', '/admin/api/files/cond/wplain.txt', {
    caller: writeOnly,
    rawBody: 'plain',
    headers: { 'content-type': 'text/plain' },
  });
  assert.equal(writerPlain.status, 200);
  assert.equal(
    await (
      await request(cms, env, 'GET', '/admin/api/files/cond/wplain.txt', {
        caller: ADMIN_CALLER,
      })
    ).text(),
    'plain',
  );
});

test('includeHidden: dotfiles/dotfolders hidden by default, exposed with 1, direct access, pagination, and permission filtering', async () => {
  const { cms, env } = makeCms();
  await cms.migrate(env);
  const put = (key: string, body = 'x', contentType = 'text/plain') =>
    request(cms, env, 'PUT', `/admin/api/files/${key}`, {
      caller: ADMIN_CALLER,
      rawBody: body,
      headers: { 'content-type': contentType },
    });

  for (const key of [
    '.keep',
    '.secret',
    '.git/x.txt',
    '.hidden/y.txt',
    'docs/.keep',
    'docs/a.txt',
    'root.txt',
  ]) {
    assert.equal((await put(key, key)).status, 200, `upload ${key}`);
  }
  // Add `.hidden/.z` too so includeHidden directory listing covers nested dots.
  assert.equal((await put('.hidden/.z')).status, 200);

  const listKeys = async (path: string, caller: Caller = ADMIN_CALLER) => {
    const res = await request(cms, env, 'GET', path, { caller });
    assert.equal(res.status, 200, `GET ${path}`);
    return ((await jsonOf(res)).data as Json[]).map((e) => String(e.key));
  };

  assert.deepEqual(await listKeys('/admin/api/files'), ['docs/', 'root.txt']);
  assert.deepEqual(await listKeys('/admin/api/files?includeHidden=1'), [
    '.git/',
    '.hidden/',
    'docs/',
    '.keep',
    '.secret',
    'root.txt',
  ]);
  // Only the exact query value "1" enables hidden entries.
  for (const query of [
    'includeHidden=true',
    'includeHidden=0',
    'includeHidden=',
    'includeHidden=yes',
    'includeHidden=2',
  ]) {
    assert.deepEqual(
      await listKeys(`/admin/api/files?${query}`),
      ['docs/', 'root.txt'],
      `query ${query}`,
    );
  }
  assert.deepEqual(await listKeys('/admin/api/files/docs/'), ['docs/a.txt']);
  assert.deepEqual(await listKeys('/admin/api/files/docs/?includeHidden=1'), [
    'docs/.keep',
    'docs/a.txt',
  ]);
  assert.deepEqual(await listKeys('/admin/api/files/.hidden/?includeHidden=1').then((keys) => keys.sort()), [
    '.hidden/.z',
    '.hidden/y.txt',
  ]);

  // Direct object access to dotfiles/dotfolders still works.
  const directSecret = await request(cms, env, 'GET', '/admin/api/files/.secret', {
    caller: ADMIN_CALLER,
  });
  assert.equal(directSecret.status, 200);
  assert.equal(await directSecret.text(), '.secret');
  const directHead = await request(cms, env, 'HEAD', '/admin/api/files/.keep', {
    caller: ADMIN_CALLER,
  });
  assert.equal(directHead.status, 200);
  const directGit = await request(cms, env, 'GET', '/admin/api/files/.git/x.txt', {
    caller: ADMIN_CALLER,
  });
  assert.equal(directGit.status, 200);
  assert.equal(await directGit.text(), '.git/x.txt');

  // Permission filtering still applies when includeHidden=1.
  const reader = userCaller(
    { tables: {}, folders: { 'docs/': ['read'], '.hidden/': ['read'] } },
    'reader',
    'reader',
  );
  assert.deepEqual(
    await listKeys('/admin/api/files?includeHidden=1', reader),
    ['.hidden/', 'docs/'],
  );
  assert.deepEqual(
    await listKeys('/admin/api/files/docs/?includeHidden=1', reader),
    ['docs/.keep', 'docs/a.txt'],
  );
  await expectError(
    await request(cms, env, 'GET', '/admin/api/files/.git/x.txt', { caller: reader }),
    403,
    'FORBIDDEN',
  );
  const docsOnly = userCaller({ tables: {}, folders: { 'docs/': ['read'] } }, 'docsonly', 'reader');
  assert.deepEqual(
    await listKeys('/admin/api/files?includeHidden=1', docsOnly),
    ['docs/'],
  );

  // Cursor pagination with filtered hidden pages: load every page until done.
  for (const key of [
    'pages/.a.txt',
    'pages/b1.txt',
    'pages/.c.txt',
    'pages/b2.txt',
    'pages/b3.txt',
  ]) {
    assert.equal((await put(key)).status, 200, `upload ${key}`);
  }
  const collectPages = async (extra = ''): Promise<string[]> => {
    const keys: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 30; page++) {
      const params = new URLSearchParams({ limit: '1' });
      if (extra !== '') {
        for (const [k, v] of new URLSearchParams(extra)) params.set(k, v);
      }
      if (cursor !== null) params.set('cursor', cursor);
      const res = await request(
        cms,
        env,
        'GET',
        `/admin/api/files/pages/?${params.toString()}`,
        { caller: ADMIN_CALLER },
      );
      assert.equal(res.status, 200);
      const body = await jsonOf(res);
      keys.push(...((body.data as Json[]).map((e) => String(e.key))));
      cursor = body.meta.cursor === null ? null : String(body.meta.cursor);
      if (cursor === null) return keys;
    }
    assert.fail('pagination did not terminate');
  };
  const visiblePages = await collectPages();
  assert.deepEqual([...visiblePages].sort(), ['pages/b1.txt', 'pages/b2.txt', 'pages/b3.txt']);
  const allPages = await collectPages('includeHidden=1');
  assert.deepEqual(
    [...allPages].sort(),
    ['pages/.a.txt', 'pages/.c.txt', 'pages/b1.txt', 'pages/b2.txt', 'pages/b3.txt'],
  );
});

test('asset index substitutes __CMS_BASE_PATH_JSON__ for alternate basePath and leaves exact assets untouched', async () => {
  const manifest = {
    'index.html': {
      body: '<!doctype html><script>window.__CMS_BASE__=__CMS_BASE_PATH_JSON__;</script>',
      contentType: 'text/html; charset=utf-8',
    },
    'assets/app.abcdef12.js': {
      body: 'console.log(__CMS_BASE_PATH_JSON__);',
      contentType: 'text/javascript',
    },
  };
  const { cms, env } = makeCms({ basePath: '/panel', assets: manifest });
  const expected = '<!doctype html><script>window.__CMS_BASE__="/panel";</script>';

  const index = await request(cms, env, 'GET', '/panel');
  assert.equal(index.status, 200);
  assert.equal(await index.text(), expected);
  assert.equal(index.headers.get('content-type'), 'text/html; charset=utf-8');

  const spaFallback = await request(cms, env, 'GET', '/panel/some/deep/route');
  assert.equal(spaFallback.status, 200);
  assert.equal(await spaFallback.text(), expected);

  const explicitIndex = await request(cms, env, 'GET', '/panel/index.html');
  assert.equal(explicitIndex.status, 200);
  assert.equal(await explicitIndex.text(), expected);

  // Exact static assets are served verbatim (no basePath substitution).
  const asset = await request(cms, env, 'GET', '/panel/assets/app.abcdef12.js');
  assert.equal(asset.status, 200);
  assert.equal(await asset.text(), 'console.log(__CMS_BASE_PATH_JSON__);');

  // HEAD index is bodyless and reports the substituted content length.
  const head = await request(cms, env, 'HEAD', '/panel');
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  assert.equal(head.headers.get('content-length'), String(Buffer.byteLength(expected, 'utf8')));

  // API remains mounted under the alternate basePath (anonymous public role sees []).
  const api = await request(cms, env, 'GET', '/panel/api/schema');
  assert.equal(api.status, 200);
  assert.deepEqual((await jsonOf(api)).data, []);

  // Auth API also lives under the alternate basePath: public login endpoint exists
  // (unknown credentials -> 401, not a 404/asset fallback).
  const loginRes = await request(cms, env, 'POST', '/panel/api/auth/login', {
    body: { identifier: 'nobody', password: 'wrongpassword' },
  });
  await expectError(loginRes, 401, 'UNAUTHENTICATED');
});

// ============================================================================
// 12. Wave S3: adversarial regression tests for server-driven folder moves
//     and deletes (POST /files/move folder mode, POST /files/delete).
// ============================================================================

test('folder move RBAC per-key: anon 401, missing perms 403, nested denies shadow wildcard, zero mutations; allowed/root succeed', async () => {
  const base = createMemoryBlob();
  const { blob, calls } = makeSpyBlob(base);
  const { cms, env } = makeCms({ blob });
  await cms.migrate(env);
  await putAdminFile(cms, env, 'src/a.txt', 'a');
  await putAdminFile(cms, env, 'src/private/b.txt', 'b');
  await putAdminFile(cms, env, 'src/secret.txt', 'secret');
  await putAdminFile(cms, env, 'root-src/x.txt', 'root');

  const move = (body: unknown, caller: Caller) =>
    request(cms, env, 'POST', '/admin/api/files/move', { caller, body });

  const sourceKeys = ['src/a.txt', 'src/private/b.txt', 'src/secret.txt'];
  const destKeys = ['dest/a.txt', 'dest/private/b.txt', 'dest/secret.txt'];
  const assertUntouched = async (label: string) => {
    for (const key of sourceKeys) {
      assert.ok(await base.head(key), `${label}: source ${key} must remain`);
    }
    for (const key of destKeys) {
      assert.equal(await base.head(key), null, `${label}: ${key} must not be created`);
    }
  };

  calls.length = 0;
  await expectError(
    await move({ from: 'src/', to: 'dest/' }, anonCaller()),
    401,
    'UNAUTHENTICATED',
  );
  assert.deepEqual(mutationCalls(calls), []);
  await assertUntouched('anonymous');

  const deniedPermissions: Array<[string, RolePermissions]> = [
    ['missing source read', { tables: {}, folders: { 'src/': ['delete'], 'dest/': ['write'] } }],
    ['missing source delete', { tables: {}, folders: { 'src/': ['read'], 'dest/': ['write'] } }],
    [
      'missing destination write',
      { tables: {}, folders: { 'src/': ['read', 'delete'], 'dest/': ['read'] } },
    ],
    [
      'nested source key explicit deny shadows wildcard',
      { tables: {}, folders: { '*': ['read', 'write', 'delete'], 'src/secret.txt': [] } },
    ],
    [
      'nested source delete deny shadows wildcard',
      {
        tables: {},
        folders: { '*': ['read', 'write', 'delete'], 'src/private/b.txt': ['read'] },
      },
    ],
    [
      'nested destination write deny shadows wildcard',
      { tables: {}, folders: { '*': ['read', 'write', 'delete'], 'dest/private/': [] } },
    ],
  ];

  for (const [label, permissions] of deniedPermissions) {
    calls.length = 0;
    await expectError(
      await move({ from: 'src/', to: 'dest/' }, userCaller(permissions, `denied-${label}`, 'role')),
      403,
      'FORBIDDEN',
    );
    assert.deepEqual(mutationCalls(calls), [], `${label}: zero writes/deletes`);
    await assertUntouched(label);
  }

  // Exact permission set (read+delete source prefix, write dest prefix) succeeds.
  const allowed = userCaller(
    { tables: {}, folders: { 'src/': ['read', 'delete'], 'dest/': ['write'] } },
    'mover',
    'mover',
  );
  const allowedRes = await move({ from: 'src/', to: 'dest/' }, allowed);
  assert.equal(allowedRes.status, 200);
  const allowedData = (await jsonOf(allowedRes)).data as Json;
  assert.deepEqual(allowedData.failed, []);
  assert.deepEqual(
    (allowedData.moved as Json[]).map((m) => [m.from, m.to]).sort(),
    [
      ['src/a.txt', 'dest/a.txt'],
      ['src/private/b.txt', 'dest/private/b.txt'],
      ['src/secret.txt', 'dest/secret.txt'],
    ].sort(),
  );
  for (const key of sourceKeys) assert.equal(await base.head(key), null, `${key} moved away`);
  for (const [index, key] of destKeys.entries()) {
    assert.ok(await base.head(key), `${key} exists`);
    assert.equal(await blobText(base, key), ['a', 'b', 'secret'][index]);
  }

  // Authenticated user with root '*' also succeeds.
  const rootUser = userCaller(
    { tables: {}, folders: { '*': ['read', 'write', 'delete'] } },
    'rootuser',
    'rootlike',
  );
  const rootRes = await move({ from: 'root-src/', to: 'root-dest/' }, rootUser);
  assert.equal(rootRes.status, 200);
  assert.equal(await blobText(base, 'root-dest/x.txt'), 'root');
  assert.equal(await base.head('root-src/x.txt'), null);
});

test('folder delete RBAC: keys batch all-or-nothing, prefix nested deny aborts all, anon 401, allowed prefix deletes hidden .keep', async () => {
  const base = createMemoryBlob();
  const { blob, calls } = makeSpyBlob(base);
  const { cms, env } = makeCms({ blob });
  await cms.migrate(env);
  await putAdminFile(cms, env, 'priv/a.txt', 'a');
  await putAdminFile(cms, env, 'priv/private/b.txt', 'b');
  await putAdminFile(cms, env, 'prefix/ok.txt', 'ok');
  await putAdminFile(cms, env, 'prefix/deny.txt', 'deny');
  await putAdminFile(cms, env, 'other/c.txt', 'c');

  const del = (body: unknown, caller: Caller) =>
    request(cms, env, 'POST', '/admin/api/files/delete', { caller, body });
  const assertExisting = async (keys: string[], label: string) => {
    for (const key of keys) {
      assert.ok(await base.head(key), `${label}: ${key} must remain`);
    }
  };

  // Keys batch with one denied key rejects the whole batch.
  const partial = userCaller(
    { tables: {}, folders: { 'priv/': ['delete'], 'priv/private/': [] } },
    'partial-deleter',
    'role',
  );
  calls.length = 0;
  await expectError(
    await del({ keys: ['priv/a.txt', 'priv/private/b.txt'] }, partial),
    403,
    'FORBIDDEN',
  );
  assert.deepEqual(mutationCalls(calls), []);
  await assertExisting(['priv/a.txt', 'priv/private/b.txt'], 'keys batch denied');

  // Anonymous key and prefix deletes are 401 with no mutations.
  calls.length = 0;
  await expectError(await del({ keys: ['priv/a.txt'] }, anonCaller()), 401, 'UNAUTHENTICATED');
  await expectError(await del({ prefix: 'priv/' }, anonCaller()), 401, 'UNAUTHENTICATED');
  assert.deepEqual(mutationCalls(calls), []);
  await assertExisting(['priv/a.txt', 'priv/private/b.txt'], 'anonymous');

  // Prefix delete with a nested explicitly denied key aborts all deletions,
  // including when the broader rule is a wildcard grant.
  const prefixDeniedPermissions: RolePermissions[] = [
    { tables: {}, folders: { 'prefix/': ['delete'], 'prefix/deny.txt': [] } },
    { tables: {}, folders: { '*': ['delete'], 'prefix/deny.txt': [] } },
  ];
  for (const permissions of prefixDeniedPermissions) {
    calls.length = 0;
    await expectError(
      await del({ prefix: 'prefix/' }, userCaller(permissions, 'prefix-denied', 'role')),
      403,
      'FORBIDDEN',
    );
    assert.deepEqual(mutationCalls(calls), []);
    await assertExisting(['prefix/ok.txt', 'prefix/deny.txt'], 'prefix nested deny');
  }

  // Allowed prefix delete removes every key, including hidden files and .keep,
  // without any includeHidden flag.
  await base.put('dir/a.txt', FILE_ENC.encode('a'));
  await base.put('dir/.keep', FILE_ENC.encode(''));
  await base.put('dir/.hidden/x.txt', FILE_ENC.encode('x'));
  await base.put('dir/sub/b.txt', FILE_ENC.encode('b'));
  await base.put('dir2/outside.txt', FILE_ENC.encode('outside'));
  const deleter = userCaller(
    { tables: {}, folders: { 'dir/': ['delete'] } },
    'deleter',
    'role',
  );
  const allowedRes = await del({ prefix: 'dir/' }, deleter);
  assert.equal(allowedRes.status, 200);
  const allowedData = (await jsonOf(allowedRes)).data as Json;
  assert.deepEqual([...(allowedData.deleted as string[])].sort(), [
    'dir/.hidden/x.txt',
    'dir/.keep',
    'dir/a.txt',
    'dir/sub/b.txt',
  ]);
  assert.deepEqual(allowedData.failed, []);
  assert.equal(allowedData.nextCursor, null);
  for (const key of ['dir/a.txt', 'dir/.keep', 'dir/.hidden/x.txt', 'dir/sub/b.txt']) {
    assert.equal(await base.head(key), null, `${key} deleted`);
  }
  assert.ok(await base.head('dir2/outside.txt'));
  assert.ok(await base.head('other/c.txt'));
});

test('folder move hooks preflight: files.move from/to for every object before any write/delete; HttpError/Error denial aborts all', async () => {
  const base = createMemoryBlob();
  await base.put('h/src/a.txt', FILE_ENC.encode('a'));
  await base.put('h/src/b.txt', FILE_ENC.encode('b'));
  await base.put('h/src/.keep', FILE_ENC.encode(''));
  const events: string[] = [];
  const hookCtxs: Array<{ event: string; from: string; to: string }> = [];
  const blob: BlobStore = {
    ...base,
    async put(key, body, meta) {
      events.push(`put:${key}`);
      return base.put(key, body, meta);
    },
    async delete(key) {
      events.push(`delete:${key}`);
      return base.delete(key);
    },
  };
  let denyKey: string | null = null;
  let denyKind: 'http' | 'error' = 'http';
  const hooks: Hook[] = [
    {
      event: 'files.move',
      before(ctx) {
        const { from, to } = ctx.input;
        hookCtxs.push({ event: ctx.event, from, to });
        events.push(`hook:${from}->${to}`);
        if (denyKey !== null && from === denyKey) {
          if (denyKind === 'http') throw new HttpError(403, 'FORBIDDEN', 'blocked by hook');
          throw new Error('hook boom');
        }
      },
    },
  ];
  const { cms, env } = makeCms({ blob, hooks });
  await cms.migrate(env);
  const move = (body: unknown) =>
    request(cms, env, 'POST', '/admin/api/files/move', { caller: ADMIN_CALLER, body });

  // Every object gets a 'move' hook with key/to before the first mutation.
  const okRes = await move({ from: 'h/src/', to: 'h/dest/' });
  assert.equal(okRes.status, 200);
  const expectedHooks = [
    'hook:h/src/.keep->h/dest/.keep',
    'hook:h/src/a.txt->h/dest/a.txt',
    'hook:h/src/b.txt->h/dest/b.txt',
  ];
  assert.deepEqual(events.filter((event) => event.startsWith('hook:')), expectedHooks);
  const firstMutation = events.findIndex(
    (event) => event.startsWith('put:') || event.startsWith('delete:'),
  );
  assert.equal(firstMutation, expectedHooks.length);
  assert.ok(events.slice(0, firstMutation).every((event) => event.startsWith('hook:')));
  assert.deepEqual(
    hookCtxs.map((ctx) => [ctx.event, ctx.from, ctx.to]),
    [
      ['files.move', 'h/src/.keep', 'h/dest/.keep'],
      ['files.move', 'h/src/a.txt', 'h/dest/a.txt'],
      ['files.move', 'h/src/b.txt', 'h/dest/b.txt'],
    ],
  );
  for (const key of ['h/src/.keep', 'h/src/a.txt', 'h/src/b.txt']) {
    assert.equal(await base.head(key), null);
  }
  assert.ok(await base.head('h/dest/a.txt'));
  assert.ok(await base.head('h/dest/b.txt'));

  // Hook throwing HttpError on one object aborts the whole batch, zero writes.
  await base.put('h2/src/a.txt', FILE_ENC.encode('a'));
  await base.put('h2/src/b.txt', FILE_ENC.encode('b'));
  events.length = 0;
  hookCtxs.length = 0;
  denyKey = 'h2/src/b.txt';
  denyKind = 'http';
  await expectError(await move({ from: 'h2/src/', to: 'h2/dest/' }), 403, 'FORBIDDEN');
  assert.deepEqual(events, [
    'hook:h2/src/a.txt->h2/dest/a.txt',
    'hook:h2/src/b.txt->h2/dest/b.txt',
  ]);
  assert.ok(await base.head('h2/src/a.txt'));
  assert.ok(await base.head('h2/src/b.txt'));
  assert.equal(await base.head('h2/dest/a.txt'), null);
  assert.equal(await base.head('h2/dest/b.txt'), null);

  // Hook throwing generic Error returns 500 INTERNAL and also aborts with zero writes.
  await base.put('h3/src/a.txt', FILE_ENC.encode('a'));
  await base.put('h3/src/b.txt', FILE_ENC.encode('b'));
  events.length = 0;
  hookCtxs.length = 0;
  denyKey = 'h3/src/b.txt';
  denyKind = 'error';
  await expectError(await move({ from: 'h3/src/', to: 'h3/dest/' }), 500, 'INTERNAL');
  assert.deepEqual(events, [
    'hook:h3/src/a.txt->h3/dest/a.txt',
    'hook:h3/src/b.txt->h3/dest/b.txt',
  ]);
  assert.ok(await base.head('h3/src/a.txt'));
  assert.ok(await base.head('h3/src/b.txt'));
  assert.equal(await base.head('h3/dest/a.txt'), null);
  assert.equal(await base.head('h3/dest/b.txt'), null);
});

test('folder delete hooks preflight: per-key delete hooks before any delete; denial aborts all', async () => {
  const base = createMemoryBlob();
  await base.put('dh/a.txt', FILE_ENC.encode('a'));
  await base.put('dh/b.txt', FILE_ENC.encode('b'));
  const events: string[] = [];
  let denyKey: string | null = null;
  const blob: BlobStore = {
    ...base,
    async delete(key) {
      events.push(`delete:${key}`);
      return base.delete(key);
    },
  };
  const hooks: Hook[] = [
    {
      event: 'files.delete',
      before(ctx) {
        events.push(`hook:${ctx.input.key}`);
        if (ctx.input.key === denyKey) throw new HttpError(403, 'FORBIDDEN', 'no delete');
      },
    },
  ];
  const { cms, env } = makeCms({ blob, hooks });
  await cms.migrate(env);
  const del = (body: unknown) =>
    request(cms, env, 'POST', '/admin/api/files/delete', { caller: ADMIN_CALLER, body });

  const res = await del({ keys: ['dh/a.txt', 'dh/b.txt'] });
  assert.equal(res.status, 200);
  assert.deepEqual(events, [
    'hook:dh/a.txt',
    'hook:dh/b.txt',
    'delete:dh/a.txt',
    'delete:dh/b.txt',
  ]);

  // Denial on the second key aborts the whole batch before any blob delete.
  await base.put('dh2/a.txt', FILE_ENC.encode('a'));
  await base.put('dh2/b.txt', FILE_ENC.encode('b'));
  events.length = 0;
  denyKey = 'dh2/b.txt';
  await expectError(await del({ prefix: 'dh2/' }), 403, 'FORBIDDEN');
  assert.deepEqual(events, ['hook:dh2/a.txt', 'hook:dh2/b.txt']);
  assert.ok(await base.head('dh2/a.txt'));
  assert.ok(await base.head('dh2/b.txt'));
});

test('POST /files/move and /files/delete validation rejects malformed bodies, scopes and options', async () => {
  const base = createMemoryBlob();
  const { cms, env } = makeCms({ blob: base });
  await cms.migrate(env);
  await putAdminFile(cms, env, 'src/a.txt', 'hello');
  await putAdminFile(cms, env, 'many/keep.txt', 'keep');

  const move = (body: unknown) =>
    request(cms, env, 'POST', '/admin/api/files/move', { caller: ADMIN_CALLER, body });
  const del = (body: unknown) =>
    request(cms, env, 'POST', '/admin/api/files/delete', { caller: ADMIN_CALLER, body });

  const badMoves: unknown[] = [
    // mixed trailing slashes
    { from: 'src/a.txt', to: 'dest/' },
    { from: 'src/', to: 'dest/a.txt' },
    // empty strings
    { from: '', to: 'dest/' },
    { from: 'src/', to: '' },
    { from: '', to: '' },
    // root prefixes
    { from: '/', to: 'dest/' },
    { from: 'src/', to: '/' },
    { from: '//', to: 'dest/' },
    { from: 'src/', to: '///' },
    // self and destination inside source
    { from: 'src/', to: 'src/' },
    { from: '/src/', to: 'src/' },
    { from: 'src/', to: 'src/sub/' },
    { from: '/src/', to: 'src/sub/' },
    { from: 'src/', to: 'src/sub/deep/' },
    // object self
    { from: 'src/a.txt', to: '/src/a.txt' },
    // limit validation
    { from: 'src/', to: 'dest/', limit: 0 },
    { from: 'src/', to: 'dest/', limit: 1001 },
    { from: 'src/', to: 'dest/', limit: 1.5 },
    { from: 'src/', to: 'dest/', limit: '1' },
    { from: 'src/', to: 'dest/', limit: null },
    { from: 'src/', to: 'dest/', limit: -1 },
    { from: 'src/', to: 'dest/', limit: true },
    // cursor validation
    { from: 'src/', to: 'dest/', cursor: '' },
    { from: 'src/', to: 'dest/', cursor: 1 },
    { from: 'src/', to: 'dest/', cursor: null },
    { from: 'src/', to: 'dest/', cursor: {} },
    // overwrite validation
    { from: 'src/', to: 'dest/', overwrite: 'true' },
    { from: 'src/', to: 'dest/', overwrite: 1 },
    { from: 'src/', to: 'dest/', overwrite: null },
    { from: 'src/', to: 'dest/', overwrite: [] },
    // object mode rejects folder-only options
    { from: 'src/a.txt', to: 'dest/a.txt', limit: 1 },
    { from: 'src/a.txt', to: 'dest/a.txt', cursor: 'abc' },
    { from: 'src/a.txt', to: 'dest/a.txt', limit: 1, cursor: 'abc' },
  ];
  for (const payload of badMoves) {
    await expectError(await move(payload), 400, 'VALIDATION');
  }
  for (const rawBody of ['{bad', 'null', '[]', '"text"', '1']) {
    await expectError(
      await request(cms, env, 'POST', '/admin/api/files/move', {
        caller: ADMIN_CALLER,
        rawBody,
        headers: { 'content-type': 'application/json' },
      }),
      400,
      'VALIDATION',
    );
  }
  assert.ok(await base.head('src/a.txt'));
  assert.equal(await base.head('dest/a.txt'), null);

  // Unicode, spaces and dot folder/dotfile names move literally without
  // needing includeHidden; hidden .keep files are moved too.
  await base.put('space folder/ünicode name/.keep', FILE_ENC.encode(''));
  await base.put('space folder/ünicode name/file.txt', FILE_ENC.encode('u1'), {
    contentType: 'text/plain',
    custom: { k: 'v' },
  });
  await base.put('space folder/ünicode name/子/データ.bin', FILE_ENC.encode('u2'));
  await base.put('space folder/outside.txt', FILE_ENC.encode('outside'));
  const unicodeRes = await move({
    from: 'space folder/ünicode name/',
    to: 'dest folder/üñ2/',
  });
  assert.equal(unicodeRes.status, 200);
  const unicodeData = (await jsonOf(unicodeRes)).data as Json;
  assert.deepEqual(unicodeData.failed, []);
  assert.deepEqual(
    (unicodeData.moved as Json[]).map((m) => [m.from, m.to]).sort(),
    [
      [
        'space folder/ünicode name/.keep',
        'dest folder/üñ2/.keep',
      ],
      [
        'space folder/ünicode name/file.txt',
        'dest folder/üñ2/file.txt',
      ],
      [
        'space folder/ünicode name/子/データ.bin',
        'dest folder/üñ2/子/データ.bin',
      ],
    ].sort(),
  );
  assert.equal(await blobText(base, 'dest folder/üñ2/file.txt'), 'u1');
  assert.equal(await blobText(base, 'dest folder/üñ2/子/データ.bin'), 'u2');
  assert.equal(await blobText(base, 'dest folder/üñ2/.keep'), '');
  const unicodeMeta = await base.head('dest folder/üñ2/file.txt');
  assert.deepEqual(unicodeMeta?.custom, { k: 'v' });
  assert.ok(await base.head('space folder/outside.txt'));
  assert.equal(await base.head('space folder/ünicode name/file.txt'), null);

  await base.put('dot.folder/.hidden', FILE_ENC.encode('dot'));
  const dotRes = await move({ from: 'dot.folder/', to: '.renamed dot/' });
  assert.equal(dotRes.status, 200);
  assert.deepEqual((await jsonOf(dotRes)).data.moved, [
    { from: 'dot.folder/.hidden', to: '.renamed dot/.hidden' },
  ]);
  assert.equal(await blobText(base, '.renamed dot/.hidden'), 'dot');

  // DELETE validation: mutual exclusivity, keys/prefix/limit/cursor, JSON shape.
  const manyKeys = Array.from({ length: 1001 }, (_, i) => `many/${i}.txt`);
  const badDeletes: unknown[] = [
    {},
    { keys: ['a.txt'], prefix: 'dir/' },
    { keys: [] },
    { keys: 'a.txt' },
    { keys: null },
    { keys: [1] },
    { keys: ['a.txt', null] },
    { keys: ['a.txt', {}] },
    { keys: [''] },
    { keys: ['a.txt', ''] },
    { keys: ['/'] },
    { keys: ['dir/'] },
    { keys: ['../escape.txt'] },
    { keys: manyKeys },
    { keys: ['many/keep.txt', ...manyKeys.slice(0, 1000)] },
    { prefix: 1 },
    { prefix: null },
    { prefix: '' },
    { prefix: '/' },
    { prefix: '///' },
    { prefix: ['dir/'] },
    { prefix: 'dir/../x' },
    { prefix: 'dir/', limit: 0 },
    { prefix: 'dir/', limit: 1001 },
    { prefix: 'dir/', limit: 1.5 },
    { prefix: 'dir/', limit: '1' },
    { prefix: 'dir/', cursor: '' },
    { prefix: 'dir/', cursor: 1 },
    { keys: ['a.txt'], limit: 1 },
    { keys: ['a.txt'], cursor: 'abc' },
    { keys: ['a.txt'], limit: 1, cursor: 'abc' },
  ];
  for (const payload of badDeletes) {
    await expectError(await del(payload), 400, 'VALIDATION');
  }
  for (const rawBody of ['{bad', 'null', '[]', '"text"', '1']) {
    await expectError(
      await request(cms, env, 'POST', '/admin/api/files/delete', {
        caller: ADMIN_CALLER,
        rawBody,
        headers: { 'content-type': 'application/json' },
      }),
      400,
      'VALIDATION',
    );
  }
  assert.ok(await base.head('many/keep.txt'), 'overlimit batch rejected before deleting');

  // Duplicate keys are normalized and deduped; missing keys reported per item.
  await base.put('dedupe/a.txt', FILE_ENC.encode('a'));
  await base.put('dedupe/b.txt', FILE_ENC.encode('b'));
  const dedupeRes = await del({
    keys: ['/dedupe/a.txt', 'dedupe/a.txt', 'dedupe/b.txt', 'dedupe/a.txt', 'dedupe/missing.txt'],
  });
  assert.equal(dedupeRes.status, 200);
  const dedupeData = (await jsonOf(dedupeRes)).data as Json;
  assert.deepEqual(dedupeData.deleted, ['dedupe/a.txt', 'dedupe/b.txt']);
  assert.deepEqual(dedupeData.failed, [
    { key: 'dedupe/missing.txt', code: 'NOT_FOUND', message: 'File not found' },
  ]);
  assert.equal(dedupeData.nextCursor, null);
  assert.equal(await base.head('dedupe/a.txt'), null);
  assert.equal(await base.head('dedupe/b.txt'), null);
});

test('folder move conflict preflight rejects whole batch with 409, overwrite:true replaces destination and removes source', async () => {
  const base = createMemoryBlob();
  const { blob, calls } = makeSpyBlob(base);
  const { cms, env } = makeCms({ blob });
  await cms.migrate(env);
  await base.put('m/src/a.txt', FILE_ENC.encode('new-a'), { contentType: 'text/plain' });
  await base.put('m/src/b.txt', FILE_ENC.encode('new-b'), { contentType: 'text/plain' });
  await base.put('m/src/nested/c.txt', FILE_ENC.encode('new-c'), { contentType: 'text/plain' });
  await base.put('m/dest/nested/c.txt', FILE_ENC.encode('old-c'), {
    contentType: 'text/custom',
  });
  const move = (body: unknown) =>
    request(cms, env, 'POST', '/admin/api/files/move', { caller: ADMIN_CALLER, body });

  calls.length = 0;
  const conflictBody = await expectError(
    await move({ from: 'm/src/', to: 'm/dest/' }),
    409,
    'CONFLICT',
  );
  assert.match(String(conflictBody.error.message), /m\/dest\/nested\/c\.txt/);
  assert.deepEqual(mutationCalls(calls), [], 'conflict preflight must perform zero writes/deletes');
  assert.ok(await base.head('m/src/a.txt'));
  assert.ok(await base.head('m/src/b.txt'));
  assert.ok(await base.head('m/src/nested/c.txt'));
  assert.equal(await base.head('m/dest/a.txt'), null);
  assert.equal(await base.head('m/dest/b.txt'), null);
  assert.equal(await blobText(base, 'm/dest/nested/c.txt'), 'old-c');

  const overwritten = await move({ from: 'm/src/', to: 'm/dest/', overwrite: true });
  assert.equal(overwritten.status, 200);
  const data = (await jsonOf(overwritten)).data as Json;
  assert.deepEqual(data.failed, []);
  assert.equal((data.moved as Json[]).length, 3);
  assert.equal(data.nextCursor, null);
  for (const key of ['m/src/a.txt', 'm/src/b.txt', 'm/src/nested/c.txt']) {
    assert.equal(await base.head(key), null);
  }
  assert.equal(await blobText(base, 'm/dest/a.txt'), 'new-a');
  assert.equal(await blobText(base, 'm/dest/b.txt'), 'new-b');
  assert.equal(await blobText(base, 'm/dest/nested/c.txt'), 'new-c');
  const replacedMeta = await base.head('m/dest/nested/c.txt');
  assert.equal(replacedMeta?.contentType, 'text/plain');
});

test('folder move/delete cursor pagination with limit 1 and 2 completes each key once with proper nextCursor', async () => {
  for (const limit of [1, 2]) {
    const base = createMemoryBlob();
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']) {
      await base.put(`p/${name}`, FILE_ENC.encode(name));
      await base.put(`d/${name}`, FILE_ENC.encode(name));
    }
    await base.put('keep/other.txt', FILE_ENC.encode('keep'));
    const { cms, env } = makeCms({ blob: base });
    await cms.migrate(env);

    const moved: Array<{ from: string; to: string }> = [];
    const seenMoveCursors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const body: Record<string, unknown> = { from: 'p/', to: 'q/', limit };
      if (cursor !== undefined) body.cursor = cursor;
      const res = await request(cms, env, 'POST', '/admin/api/files/move', {
        caller: ADMIN_CALLER,
        body,
      });
      assert.equal(res.status, 200);
      const data = (await jsonOf(res)).data as Json;
      assert.deepEqual(data.failed, []);
      assert.ok((data.moved as Json[]).length <= limit);
      moved.push(
        ...(data.moved as Json[]).map((entry) => ({
          from: String(entry.from),
          to: String(entry.to),
        })),
      );
      pages += 1;
      if (data.nextCursor === null) break;
      assert.equal(typeof data.nextCursor, 'string');
      assert.ok(!seenMoveCursors.has(String(data.nextCursor)));
      seenMoveCursors.add(String(data.nextCursor));
      cursor = String(data.nextCursor);
      assert.ok(pages <= 10);
    }
    assert.equal(pages, Math.ceil(5 / limit));
    assert.deepEqual(moved.map((entry) => entry.from), [
      'p/a.txt',
      'p/b.txt',
      'p/c.txt',
      'p/d.txt',
      'p/e.txt',
    ]);
    assert.deepEqual(moved.map((entry) => entry.to), [
      'q/a.txt',
      'q/b.txt',
      'q/c.txt',
      'q/d.txt',
      'q/e.txt',
    ]);
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']) {
      assert.equal(await base.head(`p/${name}`), null);
      assert.equal(await blobText(base, `q/${name}`), name);
    }
    assert.ok(await base.head('keep/other.txt'));

    const deleted: string[] = [];
    const seenDeleteCursors = new Set<string>();
    cursor = undefined;
    pages = 0;
    for (;;) {
      const body: Record<string, unknown> = { prefix: 'd/', limit };
      if (cursor !== undefined) body.cursor = cursor;
      const res = await request(cms, env, 'POST', '/admin/api/files/delete', {
        caller: ADMIN_CALLER,
        body,
      });
      assert.equal(res.status, 200);
      const data = (await jsonOf(res)).data as Json;
      assert.deepEqual(data.failed, []);
      assert.ok((data.deleted as string[]).length <= limit);
      deleted.push(...(data.deleted as string[]));
      pages += 1;
      if (data.nextCursor === null) break;
      assert.equal(typeof data.nextCursor, 'string');
      assert.ok(!seenDeleteCursors.has(String(data.nextCursor)));
      seenDeleteCursors.add(String(data.nextCursor));
      cursor = String(data.nextCursor);
      assert.ok(pages <= 10);
    }
    assert.equal(pages, Math.ceil(5 / limit));
    assert.deepEqual(deleted, ['d/a.txt', 'd/b.txt', 'd/c.txt', 'd/d.txt', 'd/e.txt']);
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']) {
      assert.equal(await base.head(`d/${name}`), null);
    }
    assert.ok(await base.head('keep/other.txt'));
  }
});

test('partial failures: move put throw/delete-false and deletePrefix partial false report per-item failures without aborting', async () => {
  const base = createMemoryBlob();
  await base.put('pf/src/a.txt', FILE_ENC.encode('a'));
  await base.put('pf/src/b.txt', FILE_ENC.encode('b'));
  await base.put('pf/src/c.txt', FILE_ENC.encode('c'));
  const blob: BlobStore = {
    ...base,
    async put(key, body, meta) {
      if (key === 'pf/dest/b.txt') throw new Error('put boom');
      return base.put(key, body, meta);
    },
    async delete(key) {
      if (key === 'pf/src/c.txt') return false;
      return base.delete(key);
    },
  };
  const { cms, env } = makeCms({ blob });
  await cms.migrate(env);

  const page1 = await request(cms, env, 'POST', '/admin/api/files/move', {
    caller: ADMIN_CALLER,
    body: { from: 'pf/src/', to: 'pf/dest/', limit: 2 },
  });
  assert.equal(page1.status, 200);
  const page1Body = await jsonOf(page1);
  assert.equal(
    JSON.stringify(page1Body).includes('put boom'),
    false,
    'non-HttpError message must not leak to clients',
  );
  const data1 = page1Body.data as Json;
  assert.deepEqual(data1.moved, [{ from: 'pf/src/a.txt', to: 'pf/dest/a.txt' }]);
  assert.deepEqual(data1.failed, [
    {
      from: 'pf/src/b.txt',
      to: 'pf/dest/b.txt',
      code: 'INTERNAL',
      message: 'Internal error',
    },
  ]);
  assert.equal(typeof data1.nextCursor, 'string');
  assert.ok(String(data1.nextCursor).length > 0);
  assert.equal(await base.head('pf/src/a.txt'), null);
  assert.equal(await blobText(base, 'pf/dest/a.txt'), 'a');
  assert.ok(await base.head('pf/src/b.txt'));
  assert.equal(await base.head('pf/dest/b.txt'), null);
  assert.ok(await base.head('pf/src/c.txt'));

  const page2 = await request(cms, env, 'POST', '/admin/api/files/move', {
    caller: ADMIN_CALLER,
    body: {
      from: 'pf/src/',
      to: 'pf/dest/',
      limit: 2,
      cursor: String(data1.nextCursor),
    },
  });
  assert.equal(page2.status, 200);
  const data2 = (await jsonOf(page2)).data as Json;
  assert.deepEqual(data2.moved, []);
  assert.deepEqual(data2.failed, [
    {
      from: 'pf/src/c.txt',
      to: 'pf/dest/c.txt',
      code: 'INTERNAL',
      message: 'source delete failed',
    },
  ]);
  assert.equal(data2.nextCursor, null);
  assert.ok(await base.head('pf/src/c.txt'));
  assert.equal(await blobText(base, 'pf/dest/c.txt'), 'c');

  // deletePrefix partial failure: delete-false -> NOT_FOUND failure, thrown
  // HttpError -> code preserved; other keys are still deleted.
  const base2 = createMemoryBlob();
  await base2.put('pd/dir/a.txt', FILE_ENC.encode('a'));
  await base2.put('pd/dir/b.txt', FILE_ENC.encode('b'));
  await base2.put('pd/dir/c.txt', FILE_ENC.encode('c'));
  await base2.put('pd/dir/.keep', FILE_ENC.encode(''));
  await base2.put('pd/dir/sub/d.txt', FILE_ENC.encode('d'));
  await base2.put('pd/other/x.txt', FILE_ENC.encode('x'));
  const delBlob: BlobStore = {
    ...base2,
    async delete(key) {
      if (key === 'pd/dir/a.txt') return false;
      if (key === 'pd/dir/b.txt') throw new HttpError(500, 'INTERNAL', 'delete boom');
      return base2.delete(key);
    },
  };
  const { cms: cms2, env: env2 } = makeCms({ blob: delBlob });
  await cms2.migrate(env2);
  const delRes = await request(cms2, env2, 'POST', '/admin/api/files/delete', {
    caller: ADMIN_CALLER,
    body: { prefix: 'pd/dir/' },
  });
  assert.equal(delRes.status, 200);
  const delData = (await jsonOf(delRes)).data as Json;
  assert.deepEqual(delData.deleted, ['pd/dir/.keep', 'pd/dir/c.txt', 'pd/dir/sub/d.txt']);
  assert.deepEqual(delData.failed, [
    { key: 'pd/dir/a.txt', code: 'NOT_FOUND', message: 'File not found' },
    { key: 'pd/dir/b.txt', code: 'INTERNAL', message: 'delete boom' },
  ]);
  assert.equal(delData.nextCursor, null);
  assert.ok(await base2.head('pd/dir/a.txt'));
  assert.ok(await base2.head('pd/dir/b.txt'));
  assert.equal(await base2.head('pd/dir/.keep'), null);
  assert.equal(await base2.head('pd/dir/c.txt'), null);
  assert.equal(await base2.head('pd/dir/sub/d.txt'), null);
  assert.ok(await base2.head('pd/other/x.txt'));
});

test('cursor injection cannot escape move/delete prefix scoping; malformed stored keys fail final validation after RBAC checks target', async () => {
  const base = createMemoryBlob();
  await base.put('other/secret.txt', FILE_ENC.encode('secret'));
  const { blob } = makeSpyBlob(base);
  const { cms, env } = makeCms({ blob });
  await cms.migrate(env);

  const cursors = [
    'abc',
    '../other/secret.txt',
    '../../other/secret.txt',
    Buffer.from('../other/secret.txt', 'utf8').toString('base64url'),
    Buffer.from('zzz', 'utf8').toString('base64url'),
    'A'.repeat(5000),
    '\u0000\u001f%2e%2e%2f',
    encodeURIComponent('../other/secret.txt'),
  ];

  for (let i = 0; i < cursors.length; i += 1) {
    const cursor = cursors[i]!;
    await base.put(`cs${i}/src/a.txt`, FILE_ENC.encode('a'));
    await base.put(`cs${i}/src/b.txt`, FILE_ENC.encode('b'));
    const moveRes = await request(cms, env, 'POST', '/admin/api/files/move', {
      caller: ADMIN_CALLER,
      body: { from: `cs${i}/src/`, to: `cs${i}/dest/`, cursor },
    });
    assert.equal(moveRes.status, 200, `move cursor ${i}`);
    const moved = (await jsonOf(moveRes)).data.moved as Json[];
    for (const entry of moved) {
      const from = String(entry.from);
      assert.ok(from.startsWith(`cs${i}/src/`), `from scoped ${i}`);
      assert.equal(String(entry.to), `cs${i}/dest/` + from.slice(`cs${i}/src/`.length));
      assert.ok(String(entry.to).startsWith(`cs${i}/dest/`));
    }
    assert.equal(await blobText(base, 'other/secret.txt'), 'secret');
    assert.equal(await base.head(`cs${i}/dest/../other/secret.txt`), null);
    assert.equal(await base.head('../other/secret.txt'), null);
    for (const name of ['a.txt', 'b.txt']) {
      const inSource = await base.head(`cs${i}/src/${name}`);
      const inDest = await base.head(`cs${i}/dest/${name}`);
      assert.ok(
        (inSource !== null) !== (inDest !== null),
        `exactly one of source/dest for cs${i}/${name}`,
      );
    }

    await base.put(`cs${i}/del/a.txt`, FILE_ENC.encode('a'));
    await base.put(`cs${i}/del/b.txt`, FILE_ENC.encode('b'));
    const delRes = await request(cms, env, 'POST', '/admin/api/files/delete', {
      caller: ADMIN_CALLER,
      body: { prefix: `cs${i}/del/`, cursor },
    });
    assert.equal(delRes.status, 200, `delete cursor ${i}`);
    const deleted = (await jsonOf(delRes)).data.deleted as string[];
    for (const key of deleted) assert.ok(key.startsWith(`cs${i}/del/`));
    assert.equal(await blobText(base, 'other/secret.txt'), 'secret');
  }

  // Raw blob keys containing traversal-like segments are still used for
  // bytes/string destination math and RBAC checks the computed target key
  // (including a nested deny over that literal target). After hooks, final
  // paths are structurally validated, so a malformed stored key aborts the
  // batch with 400 VALIDATION before any mutation.
  const rawBase = createMemoryBlob();
  await rawBase.put('w/src/weird/../evil.txt', FILE_ENC.encode('evil'));
  await rawBase.put('w/src/ok.txt', FILE_ENC.encode('ok'));
  const { blob: rawBlob, calls: rawCalls } = makeSpyBlob(rawBase);
  const { cms: rawCms, env: rawEnv } = makeCms({ blob: rawBlob });
  await rawCms.migrate(rawEnv);
  const weirdMover = userCaller(
    {
      tables: {},
      folders: {
        'w/src/': ['read', 'delete'],
        'w/dest/': ['write'],
        'w/dest/weird/': [],
      },
    },
    'weird-mover',
    'role',
  );
  rawCalls.length = 0;
  await expectError(
    await request(rawCms, rawEnv, 'POST', '/admin/api/files/move', {
      caller: weirdMover,
      body: { from: 'w/src/', to: 'w/dest/' },
    }),
    403,
    'FORBIDDEN',
  );
  assert.deepEqual(mutationCalls(rawCalls), []);
  assert.ok(await rawBase.head('w/src/weird/../evil.txt'));
  assert.ok(await rawBase.head('w/src/ok.txt'));
  assert.equal(await rawBase.head('w/dest/weird/../evil.txt'), null);

  rawCalls.length = 0;
  const rawMoveRes = await request(rawCms, rawEnv, 'POST', '/admin/api/files/move', {
    caller: ADMIN_CALLER,
    body: { from: 'w/src/', to: 'w/dest/' },
  });
  await expectError(rawMoveRes, 400, 'VALIDATION');
  assert.deepEqual(mutationCalls(rawCalls), []);
  assert.equal(await blobText(rawBase, 'w/src/weird/../evil.txt'), 'evil');
  assert.equal(await blobText(rawBase, 'w/src/ok.txt'), 'ok');
  assert.equal(await rawBase.head('w/dest/weird/../evil.txt'), null);
  assert.equal(await rawBase.head('w/dest/weird/evil.txt'), null);
  assert.equal(await rawBase.head('w/dest/ok.txt'), null);
});

test('panel/server contract sanity: batch API helpers send exact payloads, chunkKeys max 1000, reverseMoveEntries undo order', async () => {
  assert.equal(PANEL_MAX_DELETE_KEYS, 1000);
  assert.deepEqual(panelChunkKeys([]), []);
  assert.deepEqual(panelChunkKeys(['a', 'b', 'c'], 2), [['a', 'b'], ['c']]);
  const many = Array.from({ length: 2001 }, (_, i) => `k${i}`);
  const batches = panelChunkKeys(many);
  assert.deepEqual(batches.map((batch) => batch.length), [1000, 1000, 1]);
  assert.deepEqual(batches.flat(), many);
  assert.throws(() => panelChunkKeys(['a'], 0), RangeError);

  const inputMoves = [
    { from: 'docs/a.txt', to: 'archive/a.txt' },
    { from: 'docs/b.txt', to: 'archive/b.txt' },
  ];
  assert.deepEqual(panelReverseMoveEntries(inputMoves), [
    { from: 'archive/b.txt', to: 'docs/b.txt' },
    { from: 'archive/a.txt', to: 'docs/a.txt' },
  ]);
  assert.deepEqual(inputMoves, [
    { from: 'docs/a.txt', to: 'archive/a.txt' },
    { from: 'docs/b.txt', to: 'archive/b.txt' },
  ]);

  const originalFetch = globalThis.fetch;
  const holder = globalThis as { __CMS_BASE__?: unknown };
  const previousBase = holder.__CMS_BASE__;
  holder.__CMS_BASE__ = '/admin';
  const calls: Array<{ url: string; method: string; body: unknown; headers: Headers }> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input instanceof Request
            ? input.url
            : String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body, headers: new Headers(init?.headers) });
    const data = url.endsWith('/files/move')
      ? { moved: [], failed: [], nextCursor: null }
      : { deleted: [], failed: [], nextCursor: null };
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  try {
    await panelApi.moveFolder('docs/', 'archive/docs/');
    await panelApi.moveFolder('docs/', 'archive/docs/', { overwrite: false });
    await panelApi.moveFolder('docs/', 'archive/docs/', {
      overwrite: true,
      cursor: 'cur-2',
      limit: 25,
    });
    await panelApi.deleteKeys(['docs/a.txt', 'docs/b.txt']);
    await panelApi.deletePrefix('docs/');
    await panelApi.deletePrefix('docs/', { cursor: 'cur-3', limit: 50 });
  } finally {
    globalThis.fetch = originalFetch;
    if (previousBase === undefined) delete holder.__CMS_BASE__;
    else holder.__CMS_BASE__ = previousBase;
  }

  assert.deepEqual(
    calls.map((call) => [call.method, call.url, call.body]),
    [
      [
        'POST',
        '/admin/api/files/move',
        JSON.stringify({ from: 'docs/', to: 'archive/docs/' }),
      ],
      [
        'POST',
        '/admin/api/files/move',
        JSON.stringify({ from: 'docs/', to: 'archive/docs/', overwrite: false }),
      ],
      [
        'POST',
        '/admin/api/files/move',
        JSON.stringify({
          from: 'docs/',
          to: 'archive/docs/',
          overwrite: true,
          cursor: 'cur-2',
          limit: 25,
        }),
      ],
      [
        'POST',
        '/admin/api/files/delete',
        JSON.stringify({ keys: ['docs/a.txt', 'docs/b.txt'] }),
      ],
      ['POST', '/admin/api/files/delete', JSON.stringify({ prefix: 'docs/' })],
      [
        'POST',
        '/admin/api/files/delete',
        JSON.stringify({ prefix: 'docs/', cursor: 'cur-3', limit: 50 }),
      ],
    ],
  );
  assert.ok(calls.every((call) => call.headers.get('content-type') === 'application/json'));
  // Server-driven only: no recursive GET/list requests are issued for moves/deletes.
  assert.equal(calls.length, 6);
});

test('empty-prefix folder move/delete enforce prefix-level auth before listing; authorized returns empty 200', async () => {
  const base = createMemoryBlob();
  await base.put('secret/x.txt', FILE_ENC.encode('secret'));
  const { blob, calls } = makeSpyBlob(base);
  const { cms, env } = makeCms({ blob });
  await cms.migrate(env);
  const move = (body: unknown, caller: Caller) =>
    request(cms, env, 'POST', '/admin/api/files/move', { caller, body });
  const del = (body: unknown, caller: Caller) =>
    request(cms, env, 'POST', '/admin/api/files/delete', { caller, body });

  calls.length = 0;
  await expectError(
    await move({ from: 'empty/', to: 'dest/' }, anonCaller()),
    401,
    'UNAUTHENTICATED',
  );
  await expectError(await del({ prefix: 'empty/' }, anonCaller()), 401, 'UNAUTHENTICATED');
  // Non-empty unauthorized prefix also fails without listing (no existence oracle).
  await expectError(
    await move({ from: 'secret/', to: 'dest/' }, anonCaller()),
    401,
    'UNAUTHENTICATED',
  );
  await expectError(await del({ prefix: 'secret/' }, anonCaller()), 401, 'UNAUTHENTICATED');
  assert.deepEqual(calls, [], 'anonymous requests must not touch the blob store');

  const noPerm = userCaller({ tables: {}, folders: {} }, 'noperm', 'none');
  calls.length = 0;
  await expectError(
    await move({ from: 'empty/', to: 'dest/' }, noPerm),
    403,
    'FORBIDDEN',
  );
  await expectError(await del({ prefix: 'empty/' }, noPerm), 403, 'FORBIDDEN');
  // Authenticated role covering source but lacking destination write is also
  // denied before listing.
  const noDestWrite = userCaller(
    { tables: {}, folders: { 'empty/': ['read', 'delete'] } },
    'nodest',
    'role',
  );
  await expectError(
    await move({ from: 'empty/', to: 'dest/' }, noDestWrite),
    403,
    'FORBIDDEN',
  );
  assert.deepEqual(calls, [], 'unauthorized requests must not touch the blob store');

  // Authorized callers covering the prefixes get an empty 200 (after listing).
  const mover = userCaller(
    {
      tables: {},
      folders: { 'empty/': ['read', 'delete'], 'dest/': ['write'] },
    },
    'empty-mover',
    'role',
  );
  const moveRes = await move({ from: 'empty/', to: 'dest/' }, mover);
  assert.equal(moveRes.status, 200);
  assert.deepEqual((await jsonOf(moveRes)).data, {
    moved: [],
    failed: [],
    nextCursor: null,
  });
  const deleter = userCaller(
    { tables: {}, folders: { 'empty/': ['delete'] } },
    'empty-deleter',
    'role',
  );
  const delRes = await del({ prefix: 'empty/' }, deleter);
  assert.equal(delRes.status, 200);
  assert.deepEqual((await jsonOf(delRes)).data, {
    deleted: [],
    failed: [],
    nextCursor: null,
  });
  assert.ok(await base.head('secret/x.txt'), 'unrelated and unauthorized keys untouched');

  // Covered source prefix + nested deny still 403 with zero mutations (per-key preflight).
  await base.put('empty2/a.txt', FILE_ENC.encode('a'));
  await base.put('empty2/private/b.txt', FILE_ENC.encode('b'));
  const nestedDeny = userCaller(
    {
      tables: {},
      folders: {
        'empty2/': ['read', 'delete'],
        'dest2/': ['write'],
        'empty2/private/': [],
      },
    },
    'nested-deny',
    'role',
  );
  calls.length = 0;
  await expectError(
    await move({ from: 'empty2/', to: 'dest2/' }, nestedDeny),
    403,
    'FORBIDDEN',
  );
  assert.deepEqual(mutationCalls(calls), []);
  assert.ok(await base.head('empty2/a.txt'));
  assert.ok(await base.head('empty2/private/b.txt'));
  assert.equal(await base.head('dest2/a.txt'), null);
  assert.equal(await base.head('dest2/private/b.txt'), null);
});

test('folder move rejects self/descendant/ancestor overlaps with 400 VALIDATION and no clobber', async () => {
  const base = createMemoryBlob();
  await base.put('a/b/b/x.txt', FILE_ENC.encode('nested-x'), { contentType: 'text/plain' });
  await base.put('a/b/x.txt', FILE_ENC.encode('orig-x'), { contentType: 'text/plain' });
  const { blob, calls } = makeSpyBlob(base);
  const { cms, env } = makeCms({ blob });
  await cms.migrate(env);
  const move = (body: unknown) =>
    request(cms, env, 'POST', '/admin/api/files/move', { caller: ADMIN_CALLER, body });

  const cases: unknown[] = [
    { from: 'a/b/', to: 'a/', overwrite: true },
    { from: 'a/b/', to: 'a/', overwrite: false },
    { from: 'a/', to: 'a/b/', overwrite: true },
    { from: 'a/', to: 'a/b/deeper/', overwrite: true },
    { from: 'a/', to: 'a/', overwrite: true },
    { from: '/a/', to: 'a/', overwrite: true },
  ];
  for (const payload of cases) {
    calls.length = 0;
    const body = await expectError(await move(payload), 400, 'VALIDATION');
    assert.equal(
      body.error.message,
      'cannot move a folder into itself, a descendant, or an ancestor',
    );
    assert.deepEqual(calls, [], 'overlap rejection must happen before any blob access');
  }

  // Sources and contents are untouched; no ancestor/destination keys created.
  assert.equal(await blobText(base, 'a/b/b/x.txt'), 'nested-x');
  assert.equal(await blobText(base, 'a/b/x.txt'), 'orig-x');
  assert.equal(await base.head('a/x.txt'), null);
  assert.equal(await base.head('a/b/deeper/b/x.txt'), null);
});
