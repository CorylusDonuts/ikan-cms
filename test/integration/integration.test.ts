// End-to-end integration tests against real local workerd + D1 + R2 via `wrangler dev`.
// Run with: npm run test:integration
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const integrationDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(integrationDir, '../..');
const wranglerBin = path.join(repoRoot, 'node_modules/.bin/wrangler');
const configPath = path.join(integrationDir, 'wrangler.jsonc');

type JsonObject = Record<string, any>;

const READY_TIMEOUT_MS = 90_000;
const TEST_TIMEOUT = { timeout: 120_000 };

let port = 0;
let persistDir = '';
let child: ChildProcess | null = null;
let logs = '';
let exited = false;
let exitDescription = '';
let adminCookie = '';

function appendLogs(chunk: string): void {
  logs += chunk;
  // Bound the captured diagnostics buffer.
  if (logs.length > 200_000) logs = logs.slice(logs.length - 200_000);
}

function baseUrl(): string {
  return `http://127.0.0.1:${port}`;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error('failed to allocate a TCP port')));
        return;
      }
      const allocated = address.port;
      server.close((err) => {
        if (err) reject(err);
        else resolve(allocated);
      });
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type ReqOpts = {
  body?: unknown;
  rawBody?: BodyInit;
  headers?: Record<string, string>;
  cookie?: string;
};

async function request(method: string, pathname: string, opts: ReqOpts = {}): Promise<Response> {
  const headers = new Headers(opts.headers ?? {});
  if (opts.cookie !== undefined && opts.cookie !== '') headers.set('cookie', opts.cookie);
  let body: BodyInit | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  }
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = body;
  return await fetch(`${baseUrl()}${pathname}`, init);
}

function adminFetch(method: string, pathname: string, opts: Omit<ReqOpts, 'cookie'> = {}): Promise<Response> {
  return request(method, pathname, { ...opts, cookie: adminCookie });
}

async function readJson(res: Response): Promise<JsonObject> {
  const text = await res.text();
  try {
    return JSON.parse(text) as JsonObject;
  } catch {
    throw new Error(`expected JSON body (status ${res.status}), got: ${text.slice(0, 500)}`);
  }
}

async function expectStatus(res: Response, expected: number, label: string): Promise<void> {
  if (res.status !== expected) {
    const text = await res.text();
    assert.equal(res.status, expected, `${label}: body=${text.slice(0, 1000)}`);
  }
}

function extractSessionCookie(setCookie: string): string {
  const match = /(?:^|[;\s])cms_session=([^;]*)/.exec(setCookie);
  return match === null ? '' : `cms_session=${match[1]}`;
}

type LoginResult = {
  res: Response;
  setCookie: string;
  cookie: string;
  body: JsonObject;
};

async function login(identifier: string, password: string): Promise<LoginResult> {
  const res = await request('POST', '/admin/api/auth/login', {
    body: { identifier, password },
  });
  const setCookie = res.headers.get('set-cookie') ?? '';
  const body = await readJson(res);
  return { res, setCookie, cookie: extractSessionCookie(setCookie), body };
}

async function createRoleUserAndLogin(
  roleName: string,
  username: string,
  folderPermissions: Record<string, string[]>,
): Promise<string> {
  const roleRes = await adminFetch('POST', '/admin/api/items/_cms_roles', {
    body: {
      name: roleName,
      table_permissions: '{}',
      folder_permissions: JSON.stringify(folderPermissions),
    },
  });
  await expectStatus(roleRes, 201, `POST role ${roleName}`);
  await readJson(roleRes);

  const userRes = await adminFetch('POST', '/admin/api/items/_cms_users', {
    body: {
      username,
      email: `${username}@example.com`,
      password: 'password123',
      role: roleName,
    },
  });
  await expectStatus(userRes, 201, `POST user ${username}`);
  await readJson(userRes);

  const logged = await login(username, 'password123');
  assert.equal(logged.res.status, 200, `login ${username}`);
  assert.ok(logged.cookie.startsWith('cms_session='), `expected session cookie for ${username}`);
  return logged.cookie;
}

async function waitForReady(): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let lastProblem = 'no response yet';
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(
        `wrangler exited before becoming ready (${exitDescription})\n--- wrangler logs ---\n${logs}`,
      );
    }
    try {
      const res = await request('POST', '/admin/api/auth/login', {
        body: { identifier: 'nope', password: 'nope' },
      });
      if (res.status === 401) {
        // Drain the body so the connection can be reused/closed cleanly.
        await res.text();
        return;
      }
      lastProblem = `unexpected readiness status ${res.status}: ${(await res.text()).slice(0, 300)}`;
    } catch (err) {
      lastProblem = `fetch failed: ${String(err)}`;
    }
    await sleep(300);
  }
  throw new Error(
    `wrangler did not become ready within ${READY_TIMEOUT_MS}ms (${lastProblem})\n--- wrangler logs ---\n${logs}`,
  );
}

before(async () => {
  port = await freePort();
  persistDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ikan-cms-integration-'));

  child = spawn(
    wranglerBin,
    [
      'dev',
      '--config',
      configPath,
      '--port',
      String(port),
      '--ip',
      '127.0.0.1',
      '--local',
      '--persist-to',
      persistDir,
      '--show-interactive-dev-session=false',
    ],
    {
      cwd: integrationDir,
      env: {
        ...process.env,
        CI: '1',
        WRANGLER_SEND_METRICS: 'false',
        NO_COLOR: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => appendLogs(chunk));
  child.stderr?.on('data', (chunk: string) => appendLogs(chunk));
  child.on('exit', (code, signal) => {
    exited = true;
    exitDescription = `code=${String(code)} signal=${String(signal)}`;
  });
  child.on('error', (err) => {
    exited = true;
    exitDescription = `spawn error: ${String(err)}`;
    appendLogs(`\nspawn error: ${String(err)}\n`);
  });

  await waitForReady();
}, TEST_TIMEOUT);

after(async () => {
  const proc = child;
  if (proc !== null && proc.exitCode === null && proc.signalCode === null) {
    const exitedPromise = new Promise<void>((resolve) => {
      proc.once('exit', () => resolve());
    });
    try {
      proc.kill('SIGTERM');
    } catch {
      // Process may already be gone.
    }
    const killTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Ignore.
      }
    }, 10_000);
    await exitedPromise;
    clearTimeout(killTimer);
  }
  if (persistDir !== '') {
    try {
      await fs.rm(persistDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Temp directory cleanup is best-effort.
    }
  }
}, TEST_TIMEOUT);

test('startup auto-migration and seeded admin login work', TEST_TIMEOUT, async () => {
  const wrong = await login('nope', 'nope');
  assert.equal(wrong.res.status, 401);
  assert.equal(wrong.body.error?.code, 'UNAUTHENTICATED');

  const ok = await login('admin', 'password123');
  assert.equal(ok.res.status, 200);
  assert.match(ok.res.headers.get('content-type') ?? '', /application\/json/);
  assert.deepEqual(ok.body, { data: { username: 'admin', role: 'admin', panel: true, permissions: { tables: { '*': ['read', 'write', 'delete'] }, folders: { '*': ['read', 'write', 'delete'] } } } });
  assert.match(ok.setCookie, /^cms_session=/);
  assert.match(ok.setCookie, /HttpOnly/);
  assert.match(ok.setCookie, /SameSite=Lax/);
  assert.match(ok.setCookie, /Path=\/admin/);
  assert.ok(ok.cookie.startsWith('cms_session='), 'expected cms_session cookie pair');
  adminCookie = ok.cookie;

  const me = await adminFetch('GET', '/admin/api/auth/me');
  await expectStatus(me, 200, 'GET /auth/me');
  assert.deepEqual(await readJson(me), { data: { username: 'admin', role: 'admin', panel: true, permissions: { tables: { '*': ['read', 'write', 'delete'] }, folders: { '*': ['read', 'write', 'delete'] } } } });
});

test('panel assets: /admin serves index with substituted base and immutable hashed assets; SPA routes fallback; unknown API path 404 JSON', TEST_TIMEOUT, async () => {
  const page = await fetch(`${baseUrl()}/admin`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  const html = await page.text();
  assert.match(html, /<html/i);
  assert.ok(
    html.includes('window.__CMS_BASE__ = "/admin"'),
    'index.html should have basePath substituted into window.__CMS_BASE__',
  );
  assert.ok(!html.includes('__CMS_BASE_PATH_JSON__'), 'base-path sentinel must be substituted');
  assert.ok(
    html.includes("createElement('base')"),
    'index.html should install a <base> element from the runtime base path',
  );

  const assetRefs = new Set<string>();
  for (const match of html.matchAll(/(?:src|href)="\.\/(assets\/[^"]+)"/g)) {
    assetRefs.add(match[1]!);
  }
  const jsRef = [...assetRefs].find((ref) => ref.endsWith('.js'));
  const cssRef = [...assetRefs].find((ref) => ref.endsWith('.css'));
  assert.ok(jsRef, `expected a relative JS asset reference in index.html: ${html.slice(0, 500)}`);
  assert.ok(cssRef, `expected a relative CSS asset reference in index.html: ${html.slice(0, 500)}`);
  assert.match(jsRef, /^assets\/index-[A-Za-z0-9_-]{8,}\.js$/);
  assert.match(cssRef, /^assets\/index-[A-Za-z0-9_-]{8,}\.css$/);

  for (const [ref, expectedType] of [
    [jsRef, /javascript/],
    [cssRef, /^text\/css/],
  ] as Array<[string, RegExp]>) {
    const asset = await fetch(`${baseUrl()}/admin/${ref}`);
    assert.equal(asset.status, 200, `GET /admin/${ref}`);
    assert.match(asset.headers.get('content-type') ?? '', expectedType, `content-type for ${ref}`);
    assert.match(
      asset.headers.get('cache-control') ?? '',
      /immutable/,
      `hashed asset ${ref} should be immutable-cached`,
    );
    const body = await asset.text();
    assert.ok(body.length > 0, `expected non-empty hashed asset body for ${ref}`);
  }

  // SPA deep links serve the same index HTML.
  for (const route of ['/admin/tables/posts', '/admin/login', '/admin/files/']) {
    const deep = await fetch(`${baseUrl()}${route}`);
    assert.equal(deep.status, 200, `GET ${route}`);
    assert.match(deep.headers.get('content-type') ?? '', /text\/html/, `content-type for ${route}`);
    assert.equal(await deep.text(), html, `${route} should serve the same index HTML`);
  }

  const missing = await fetch(`${baseUrl()}/admin/api/does-not-exist`);
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get('content-type') ?? '', /application\/json/);
  const missingBody = await readJson(missing);
  assert.equal(missingBody.error?.code, 'NOT_FOUND');
});

test('/schema lists system tables and hides password_hash', TEST_TIMEOUT, async () => {
  const res = await adminFetch('GET', '/admin/api/schema');
  await expectStatus(res, 200, 'GET /schema');
  const body = await readJson(res);
  assert.ok(Array.isArray(body.data), 'schema data should be an array');
  const tables = new Map<string, JsonObject>(
    (body.data as JsonObject[]).map((t) => [String(t.name), t]),
  );
  const roles = tables.get('_cms_roles');
  const users = tables.get('_cms_users');
  assert.ok(roles, 'expected _cms_roles in schema');
  assert.ok(users, 'expected _cms_users in schema');

  assert.deepEqual(
    (roles.columns as JsonObject[]).map((c) => c.name),
    ['name', 'panel_access', 'table_permissions', 'folder_permissions'],
  );
  const userColumns = (users.columns as JsonObject[]).map((c) => String(c.name));
  assert.deepEqual(userColumns, ['username', 'email', 'password_hash', 'role', 'created_at'].filter(
    (name) => name !== 'password_hash',
  ));
  assert.ok(!userColumns.includes('password_hash'), 'password_hash must be hidden from schema');
});

test('/tables DDL runs against real D1 with PRAGMA introspection', TEST_TIMEOUT, async () => {
  const create = await adminFetch('POST', '/admin/api/tables', {
    body: {
      name: 'posts',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
        { name: 'title', type: 'TEXT', notNull: true },
        { name: 'body', type: 'TEXT' },
        { name: 'status', type: 'TEXT' },
        { name: 'created_at', type: 'TEXT', default: 'CURRENT_TIMESTAMP' },
      ],
      indexes: [{ columns: ['status'] }],
    },
  });
  await expectStatus(create, 201, 'POST /tables posts');
  const created = await readJson(create);
  assert.equal(created.data.name, 'posts');
  assert.deepEqual(created.data.primaryKey, ['id']);
  const idCol = (created.data.columns as JsonObject[]).find((c) => c.name === 'id');
  assert.equal(idCol?.type, 'INTEGER');
  assert.equal(idCol?.pk, true);
  assert.equal(idCol?.autoIncrement, true);
  assert.ok(
    (created.data.indexes as JsonObject[]).some(
      (idx) => idx.name === 'posts_status_idx' && idx.unique === false,
    ),
    `expected posts_status_idx index, got ${JSON.stringify(created.data.indexes)}`,
  );

  const addIndex = await adminFetch('POST', '/admin/api/tables/posts/indexes', {
    body: { columns: ['title'] },
  });
  await expectStatus(addIndex, 200, 'POST /tables/posts/indexes');
  const indexed = await readJson(addIndex);
  assert.ok(
    (indexed.data.indexes as JsonObject[]).some(
      (idx) =>
        idx.name === 'posts_title_idx' &&
        Array.isArray(idx.columns) &&
        idx.columns.length === 1 &&
        idx.columns[0] === 'title',
    ),
    `expected posts_title_idx, got ${JSON.stringify(indexed.data.indexes)}`,
  );

  const addColumn = await adminFetch('POST', '/admin/api/tables/posts/columns', {
    body: { name: 'views', type: 'INTEGER', default: 0 },
  });
  await expectStatus(addColumn, 200, 'POST /tables/posts/columns');
  const altered = await readJson(addColumn);
  const views = (altered.data.columns as JsonObject[]).find((c) => c.name === 'views');
  assert.ok(views, 'views column missing after ALTER TABLE');
  assert.equal(views.type, 'INTEGER');
  assert.equal(views.default, '0');

  const schemaRes = await adminFetch('GET', '/admin/api/schema');
  await expectStatus(schemaRes, 200, 'GET /schema after DDL');
  const schema = await readJson(schemaRes);
  const posts = (schema.data as JsonObject[]).find((t) => t.name === 'posts');
  assert.ok(posts, 'posts missing from GET /schema');
  assert.ok((posts.columns as JsonObject[]).some((c) => c.name === 'views'));
  assert.ok(
    (posts.indexes as JsonObject[]).some((idx) => idx.name === 'posts_status_idx'),
  );
  assert.ok((posts.indexes as JsonObject[]).some((idx) => idx.name === 'posts_title_idx'));
  const users = (schema.data as JsonObject[]).find((t) => t.name === '_cms_users');
  assert.ok(users);
  assert.ok(
    !(users.columns as JsonObject[]).some((c) => c.name === 'password_hash'),
    'password_hash must remain absent from /schema',
  );
});

test('items CRUD with filters, sort, and pagination', TEST_TIMEOUT, async () => {
  const create1 = await adminFetch('POST', '/admin/api/items/posts', {
    body: { title: 'Published post', body: 'first body', status: 'published' },
  });
  await expectStatus(create1, 201, 'POST published post');
  const post1 = await readJson(create1);
  assert.equal(typeof post1.data.id, 'number');
  assert.equal(post1.data.title, 'Published post');
  assert.equal(post1.data.status, 'published');
  assert.equal(post1.data.views, 0);

  const create2 = await adminFetch('POST', '/admin/api/items/posts', {
    body: { title: 'Draft post', body: 'second body', status: 'draft' },
  });
  await expectStatus(create2, 201, 'POST draft post');
  const post2 = await readJson(create2);
  assert.equal(typeof post2.data.id, 'number');
  assert.notEqual(post2.data.id, post1.data.id);

  const filter = encodeURIComponent('status == "published"');
  const filtered = await adminFetch('GET', `/admin/api/items/posts?filter=${filter}`);
  await expectStatus(filtered, 200, 'GET filtered posts');
  const filteredBody = await readJson(filtered);
  assert.equal(filteredBody.data.length, 1);
  assert.equal(filteredBody.data[0].id, post1.data.id);
  assert.equal(filteredBody.meta.limit, 50);
  assert.equal(filteredBody.meta.offset, 0);

  const sorted = await adminFetch(
    'GET',
    `/admin/api/items/posts?sort=${encodeURIComponent('-id')}&limit=1`,
  );
  await expectStatus(sorted, 200, 'GET sorted/limited posts');
  const sortedBody = await readJson(sorted);
  assert.equal(sortedBody.data.length, 1);
  assert.equal(sortedBody.data[0].id, post2.data.id);
  assert.equal(sortedBody.meta.limit, 1);

  const patch = await adminFetch('PATCH', `/admin/api/items/posts/${post1.data.id}`, {
    body: { title: 'Updated title', status: 'archived' },
  });
  await expectStatus(patch, 200, 'PATCH post');
  const patched = await readJson(patch);
  assert.equal(patched.data.title, 'Updated title');
  assert.equal(patched.data.status, 'archived');

  const getByPk = await adminFetch('GET', `/admin/api/items/posts/${post1.data.id}`);
  await expectStatus(getByPk, 200, 'GET post by pk');
  assert.equal((await readJson(getByPk)).data.title, 'Updated title');

  const del = await adminFetch('DELETE', `/admin/api/items/posts/${post1.data.id}`);
  await expectStatus(del, 204, 'DELETE post');
  assert.equal(await del.text(), '');

  const gone = await adminFetch('GET', `/admin/api/items/posts/${post1.data.id}`);
  await expectStatus(gone, 404, 'GET deleted post');
  assert.equal((await readJson(gone)).error?.code, 'NOT_FOUND');
});

test('R2 files: put/get/head/range/list/delete', TEST_TIMEOUT, async () => {
  const put = await adminFetch('PUT', '/admin/api/files/docs/hello.txt', {
    rawBody: 'hello world',
    headers: { 'content-type': 'text/plain' },
  });
  await expectStatus(put, 200, 'PUT docs/hello.txt');
  const meta = await readJson(put);
  assert.equal(meta.data.key, 'docs/hello.txt');
  assert.equal(meta.data.size, 11);
  assert.equal(meta.data.contentType, 'text/plain');
  assert.ok(typeof meta.data.etag === 'string' && meta.data.etag.length > 0);

  const get = await adminFetch('GET', '/admin/api/files/docs/hello.txt', {
    headers: { 'accept-encoding': 'identity' },
  });
  await expectStatus(get, 200, 'GET docs/hello.txt');
  assert.equal(await get.text(), 'hello world');
  assert.match(get.headers.get('content-type') ?? '', /^text\/plain/);
  // `accept-encoding: identity` prevents workerd from gzip-encoding the body and
  // dropping Content-Length in favor of Transfer-Encoding: chunked.
  assert.equal(get.headers.get('content-length'), '11');
  assert.equal(get.headers.get('accept-ranges'), 'bytes');

  const head = await adminFetch('HEAD', '/admin/api/files/docs/hello.txt', {
    headers: { 'accept-encoding': 'identity' },
  });
  await expectStatus(head, 200, 'HEAD docs/hello.txt');
  assert.match(head.headers.get('content-type') ?? '', /^text\/plain/);
  assert.equal(head.headers.get('content-length'), '11');
  assert.ok(head.headers.get('etag'), 'expected ETag header');

  const range = await adminFetch('GET', '/admin/api/files/docs/hello.txt', {
    headers: { range: 'bytes=0-4' },
  });
  await expectStatus(range, 206, 'GET range docs/hello.txt');
  assert.equal(await range.text(), 'hello');
  assert.equal(range.headers.get('content-range'), 'bytes 0-4/11');

  const putSub = await adminFetch('PUT', '/admin/api/files/docs/sub/x.txt', {
    rawBody: 'x marks the spot',
    headers: { 'content-type': 'text/plain' },
  });
  await expectStatus(putSub, 200, 'PUT docs/sub/x.txt');
  assert.equal((await readJson(putSub)).data.key, 'docs/sub/x.txt');

  const listDocs = await adminFetch('GET', '/admin/api/files/docs/');
  await expectStatus(listDocs, 200, 'GET /files/docs/');
  const docsBody = await readJson(listDocs);
  const docsEntries = docsBody.data as JsonObject[];
  assert.equal(docsBody.meta.cursor, null);
  const subFolder = docsEntries.find((e) => e.key === 'docs/sub/');
  assert.ok(subFolder, `expected docs/sub/ folder entry: ${JSON.stringify(docsEntries)}`);
  assert.equal(subFolder.name, 'sub');
  assert.equal(subFolder.isFolder, true);
  const helloEntry = docsEntries.find((e) => e.key === 'docs/hello.txt');
  assert.ok(helloEntry, `expected docs/hello.txt entry: ${JSON.stringify(docsEntries)}`);
  assert.equal(helloEntry.name, 'hello.txt');
  assert.equal(helloEntry.isFolder, false);
  assert.equal(helloEntry.size, 11);
  assert.equal(helloEntry.etag, meta.data.etag);
  assert.ok(typeof helloEntry.uploaded === 'string');
  // Note: local Miniflare R2 list() does not include httpMetadata, so
  // `contentType` is absent from list entries even though head/get return it.
  assert.ok(
    docsEntries.findIndex((e) => e.isFolder === true) <
      docsEntries.findIndex((e) => e.isFolder === false),
    'folders should be listed before files',
  );

  const listSub = await adminFetch('GET', '/admin/api/files/docs/sub/');
  await expectStatus(listSub, 200, 'GET /files/docs/sub/');
  const subBody = await readJson(listSub);
  const subEntries = subBody.data as JsonObject[];
  assert.equal(subEntries.length, 1);
  assert.equal(subEntries[0].name, 'x.txt');
  assert.equal(subEntries[0].key, 'docs/sub/x.txt');
  assert.equal(subEntries[0].isFolder, false);

  const del = await adminFetch('DELETE', '/admin/api/files/docs/hello.txt');
  await expectStatus(del, 204, 'DELETE docs/hello.txt');

  const missing = await adminFetch('GET', '/admin/api/files/docs/hello.txt');
  await expectStatus(missing, 404, 'GET deleted docs/hello.txt');
  assert.equal((await readJson(missing)).error?.code, 'NOT_FOUND');
});

test('system tables through /items: roles, user creation, login, hidden password_hash', TEST_TIMEOUT, async () => {
  const rolesRes = await adminFetch('GET', '/admin/api/items/_cms_roles');
  await expectStatus(rolesRes, 200, 'GET /items/_cms_roles');
  const roles = (await readJson(rolesRes)).data as JsonObject[];
  const roleNames = roles.map((r) => r.name);
  assert.ok(roleNames.includes('admin'), `expected admin role: ${JSON.stringify(roleNames)}`);
  assert.ok(roleNames.includes(''), `expected public role: ${JSON.stringify(roleNames)}`);

  const createUser = await adminFetch('POST', '/admin/api/items/_cms_users', {
    body: {
      username: 'editor',
      email: 'e@example.com',
      password: 'password123',
      role: 'admin',
    },
  });
  await expectStatus(createUser, 201, 'POST /items/_cms_users');
  const created = await readJson(createUser);
  assert.equal(created.data.username, 'editor');
  assert.equal(created.data.email, 'e@example.com');
  assert.equal(created.data.role, 'admin');
  assert.ok(!('password_hash' in created.data), 'created user must not leak password_hash');

  const editorLogin = await login('editor', 'password123');
  assert.equal(editorLogin.res.status, 200);
  assert.deepEqual(editorLogin.body, { data: { username: 'editor', role: 'admin', panel: true, permissions: { tables: { '*': ['read', 'write', 'delete'] }, folders: { '*': ['read', 'write', 'delete'] } } } });
  assert.ok(editorLogin.cookie.startsWith('cms_session='));

  const usersRes = await adminFetch('GET', '/admin/api/items/_cms_users');
  await expectStatus(usersRes, 200, 'GET /items/_cms_users');
  const users = (await readJson(usersRes)).data as JsonObject[];
  assert.ok(users.length >= 2);
  const editorRow = users.find((u) => u.username === 'editor');
  assert.ok(editorRow, 'expected editor row');
  for (const row of users) {
    assert.ok(!('password_hash' in row), 'listed user must not leak password_hash');
    assert.deepEqual(
      Object.keys(row).sort(),
      ['created_at', 'email', 'role', 'username'],
    );
  }
});

test('RBAC via real auth flow: viewer can read posts/docs but not write', TEST_TIMEOUT, async () => {
  const createRole = await adminFetch('POST', '/admin/api/items/_cms_roles', {
    body: {
      name: 'viewer',
      table_permissions: JSON.stringify({ posts: ['read'] }),
      folder_permissions: JSON.stringify({ 'docs/': ['read'] }),
    },
  });
  await expectStatus(createRole, 201, 'POST /items/_cms_roles viewer');
  const roleBody = await readJson(createRole);
  assert.equal(roleBody.data.name, 'viewer');

  const createUser = await adminFetch('POST', '/admin/api/items/_cms_users', {
    body: {
      username: 'viewer',
      email: 'viewer@example.com',
      password: 'password123',
      role: 'viewer',
    },
  });
  await expectStatus(createUser, 201, 'POST /items/_cms_users viewer');

  // Admin re-uploads the object deleted in the previous test so the viewer has something to read.
  const reupload = await adminFetch('PUT', '/admin/api/files/docs/hello.txt', {
    rawBody: 'hello world',
    headers: { 'content-type': 'text/plain' },
  });
  await expectStatus(reupload, 200, 'PUT docs/hello.txt (reupload)');

  const viewerLogin = await login('viewer', 'password123');
  assert.equal(viewerLogin.res.status, 200);
  assert.deepEqual(viewerLogin.body, { data: { username: 'viewer', role: 'viewer', panel: false, permissions: { tables: { posts: ['read'] }, folders: { 'docs/': ['read'] } } } });
  const viewerCookie = viewerLogin.cookie;
  assert.ok(viewerCookie.startsWith('cms_session='));

  const viewerList = await request('GET', '/admin/api/items/posts', { cookie: viewerCookie });
  await expectStatus(viewerList, 200, 'viewer GET /items/posts');
  const viewerPosts = await readJson(viewerList);
  assert.ok(Array.isArray(viewerPosts.data) && viewerPosts.data.length >= 1);

  const viewerCreate = await request('POST', '/admin/api/items/posts', {
    cookie: viewerCookie,
    body: { title: 'Nope', status: 'draft' },
  });
  await expectStatus(viewerCreate, 403, 'viewer POST /items/posts');
  assert.equal((await readJson(viewerCreate)).error?.code, 'FORBIDDEN');

  const viewerPut = await request('PUT', '/admin/api/files/docs/new.txt', {
    cookie: viewerCookie,
    rawBody: 'nope',
    headers: { 'content-type': 'text/plain' },
  });
  await expectStatus(viewerPut, 403, 'viewer PUT files');
  assert.equal((await readJson(viewerPut)).error?.code, 'FORBIDDEN');

  const viewerListDir = await request('GET', '/admin/api/files/docs/', { cookie: viewerCookie });
  await expectStatus(viewerListDir, 200, 'viewer GET /files/docs/');
  const dirEntries = (await readJson(viewerListDir)).data as JsonObject[];
  assert.ok(dirEntries.some((e) => e.key === 'docs/hello.txt'));

  const viewerGetFile = await request('GET', '/admin/api/files/docs/hello.txt', {
    cookie: viewerCookie,
  });
  await expectStatus(viewerGetFile, 200, 'viewer GET docs/hello.txt');
  assert.equal(await viewerGetFile.text(), 'hello world');

  const anonymous = await request('GET', '/admin/api/items/posts');
  await expectStatus(anonymous, 401, 'anonymous GET /items/posts');
  assert.equal((await readJson(anonymous)).error?.code, 'UNAUTHENTICATED');
});

test('batched D1 introspection stays functional across multiple new tables', TEST_TIMEOUT, async () => {
  const specs = [
    {
      name: 'notes',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
        { name: 'title', type: 'TEXT', notNull: true },
        { name: 'body', type: 'TEXT' },
      ],
      indexes: [{ columns: ['title'] }],
    },
    {
      name: 'tags',
      columns: [
        { name: 'id', type: 'TEXT', primaryKey: true },
        { name: 'label', type: 'TEXT', notNull: true },
      ],
      indexes: [{ columns: ['label'], unique: true }],
    },
    {
      name: 'comments',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
        { name: 'post_id', type: 'INTEGER', notNull: true },
        { name: 'content', type: 'TEXT', notNull: true },
        { name: 'created_at', type: 'TEXT', default: 'CURRENT_TIMESTAMP' },
      ],
      indexes: [{ columns: ['post_id'] }],
    },
  ];

  for (const spec of specs) {
    const res = await adminFetch('POST', '/admin/api/tables', { body: spec });
    await expectStatus(res, 201, `POST /tables ${spec.name}`);
  }

  const schemaRes = await adminFetch('GET', '/admin/api/schema');
  await expectStatus(schemaRes, 200, 'GET /schema after multiple tables');
  const schemas = (await readJson(schemaRes)).data as JsonObject[];
  const byName = new Map<string, JsonObject>(schemas.map((s) => [String(s.name), s]));

  for (const name of ['_cms_roles', '_cms_users', 'posts', 'notes', 'tags', 'comments']) {
    assert.ok(byName.has(name), `schema missing table ${name}`);
  }

  const expected: Record<string, { columns: string[]; indexes: Array<[string, string[], boolean]> }> = {
    notes: {
      columns: ['id', 'title', 'body'],
      indexes: [['notes_title_idx', ['title'], false]],
    },
    tags: {
      columns: ['id', 'label'],
      indexes: [['tags_label_idx', ['label'], true]],
    },
    comments: {
      columns: ['id', 'post_id', 'content', 'created_at'],
      indexes: [['comments_post_id_idx', ['post_id'], false]],
    },
  };

  for (const [name, want] of Object.entries(expected)) {
    const table = byName.get(name)!;
    assert.deepEqual(
      (table.columns as JsonObject[]).map((c) => c.name),
      want.columns,
      `${name} columns`,
    );
    const indexes = table.indexes as JsonObject[];
    for (const [indexName, cols, unique] of want.indexes) {
      const idx = indexes.find((i) => i.name === indexName);
      assert.ok(idx, `${name} missing index ${indexName}: ${JSON.stringify(indexes)}`);
      assert.deepEqual(idx.columns, cols);
      assert.equal(idx.unique, unique);
    }
  }

  const posts = byName.get('posts')!;
  assert.ok((posts.columns as JsonObject[]).some((c) => c.name === 'views'));
  assert.ok((posts.indexes as JsonObject[]).some((i) => i.name === 'posts_status_idx'));
  assert.ok((posts.indexes as JsonObject[]).some((i) => i.name === 'posts_title_idx'));
});

test('panel_access flags: seeded roles, snapshots, live role toggle invalidation, public rejection', TEST_TIMEOUT, async () => {
  const rolesRes = await adminFetch('GET', '/admin/api/items/_cms_roles');
  await expectStatus(rolesRes, 200, 'GET /items/_cms_roles');
  const roles = (await readJson(rolesRes)).data as JsonObject[];
  const seededAdmin = roles.find((r) => r.name === 'admin');
  const seededPublic = roles.find((r) => r.name === '');
  assert.ok(seededAdmin, 'expected seeded admin role');
  assert.equal(Number(seededAdmin.panel_access), 1);
  assert.ok(seededPublic, 'expected seeded public role');
  assert.equal(Number(seededPublic.panel_access), 0);

  const createPanelist = await adminFetch('POST', '/admin/api/items/_cms_roles', {
    body: {
      name: 'panelist',
      panel_access: 1,
      table_permissions: JSON.stringify({ posts: ['read'] }),
      folder_permissions: JSON.stringify({}),
    },
  });
  await expectStatus(createPanelist, 201, 'POST role panelist');
  assert.equal(Number((await readJson(createPanelist)).data.panel_access), 1);

  const createPanelUser = await adminFetch('POST', '/admin/api/items/_cms_users', {
    body: {
      username: 'panel-user',
      email: 'panel-user@example.com',
      password: 'password123',
      role: 'panelist',
    },
  });
  await expectStatus(createPanelUser, 201, 'POST user panel-user');

  const panelLogin = await login('panel-user', 'password123');
  assert.equal(panelLogin.res.status, 200);
  assert.deepEqual(panelLogin.body, {
    data: {
      username: 'panel-user',
      role: 'panelist',
      panel: true,
      permissions: { tables: { posts: ['read'] }, folders: {} },
    },
  });
  const panelCookie = panelLogin.cookie;
  assert.ok(panelCookie.startsWith('cms_session='));

  const panelMe = await request('GET', '/admin/api/auth/me', { cookie: panelCookie });
  await expectStatus(panelMe, 200, 'GET /auth/me panelist');
  assert.deepEqual(await readJson(panelMe), panelLogin.body);

  // A non-panel role/user gets panel:false in login and /auth/me snapshots.
  const createPlainRole = await adminFetch('POST', '/admin/api/items/_cms_roles', {
    body: {
      name: 'plain',
      table_permissions: JSON.stringify({ posts: ['read'] }),
    },
  });
  await expectStatus(createPlainRole, 201, 'POST role plain');
  assert.equal(Number((await readJson(createPlainRole)).data.panel_access), 0);

  const lookupPlainRole = await adminFetch('GET', '/admin/api/items/_cms_roles/plain');
  await expectStatus(lookupPlainRole, 200, 'GET role plain');
  assert.equal(Number((await readJson(lookupPlainRole)).data.panel_access), 0);

  const createPlainUser = await adminFetch('POST', '/admin/api/items/_cms_users', {
    body: {
      username: 'plain-user',
      email: 'plain-user@example.com',
      password: 'password123',
      role: 'plain',
    },
  });
  await expectStatus(createPlainUser, 201, 'POST user plain-user');
  const lookupPlainUser = await adminFetch('GET', '/admin/api/items/_cms_users/plain-user');
  await expectStatus(lookupPlainUser, 200, 'GET user plain-user');
  assert.equal((await readJson(lookupPlainUser)).data.role, 'plain');

  const plainLogin = await login('plain-user', 'password123');
  assert.equal(plainLogin.res.status, 200);
  assert.deepEqual(plainLogin.body, {
    data: {
      username: 'plain-user',
      role: 'plain',
      panel: false,
      permissions: { tables: { posts: ['read'] }, folders: {} },
    },
  });
  const plainMe = await request('GET', '/admin/api/auth/me', { cookie: plainLogin.cookie });
  await expectStatus(plainMe, 200, 'GET /auth/me plain-user');
  assert.deepEqual(await readJson(plainMe), plainLogin.body);

  // Disabling panel_access on a role invalidates accessFor immediately for existing cookies.
  const disablePanel = await adminFetch('PATCH', '/admin/api/items/_cms_roles/panelist', {
    body: { panel_access: 0 },
  });
  await expectStatus(disablePanel, 200, 'PATCH role panelist panel_access 0');
  assert.equal(Number((await readJson(disablePanel)).data.panel_access), 0);

  const meAfterToggle = await request('GET', '/admin/api/auth/me', { cookie: panelCookie });
  await expectStatus(meAfterToggle, 200, 'GET /auth/me old cookie after toggle');
  const meAfterBody = await readJson(meAfterToggle);
  assert.equal(meAfterBody.data.panel, false);
  assert.equal(meAfterBody.data.username, 'panel-user');
  assert.equal(meAfterBody.data.role, 'panelist');
  assert.deepEqual(meAfterBody.data.permissions, { tables: { posts: ['read'] }, folders: {} });

  const relogin = await login('panel-user', 'password123');
  assert.equal(relogin.res.status, 200);
  assert.equal(relogin.body.data.panel, false);

  // The public role ('') can never be granted panel access; addressing it via '~'.
  const publicPatch = await adminFetch('PATCH', '/admin/api/items/_cms_roles/~', {
    body: { panel_access: 1 },
  });
  await expectStatus(publicPatch, 400, 'PATCH public role panel_access 1');
  assert.equal((await readJson(publicPatch)).error?.code, 'VALIDATION');

  const publicLookup = await adminFetch('GET', '/admin/api/items/_cms_roles/~');
  await expectStatus(publicLookup, 200, 'GET public role');
  assert.equal(Number((await readJson(publicLookup)).data.panel_access), 0);
});

test('aggregate=count totals respect filters, ignore paging, and refresh after writes', TEST_TIMEOUT, async () => {
  const baselineRes = await adminFetch('GET', '/admin/api/items/posts?aggregate=count&limit=1');
  await expectStatus(baselineRes, 200, 'GET posts aggregate baseline');
  const baselineBody = await readJson(baselineRes);
  const baseline = baselineBody.meta.aggregates.count;
  assert.equal(typeof baseline, 'number');
  assert.ok(baseline >= 1, `expected at least one existing post, got ${baseline}`);
  assert.equal(baselineBody.meta.limit, 1);
  assert.equal(baselineBody.meta.offset, 0);
  assert.equal(baselineBody.data.length, 1);

  const plainRes = await adminFetch('GET', '/admin/api/items/posts?limit=1');
  await expectStatus(plainRes, 200, 'GET posts plain list');
  assert.equal('aggregates' in (await readJson(plainRes)).meta, false);

  for (const title of ['Aggregate row 1', 'Aggregate row 2']) {
    const created = await adminFetch('POST', '/admin/api/items/posts', {
      body: { title, body: 'agg', status: 'aggregate-test' },
    });
    await expectStatus(created, 201, `POST ${title}`);
    assert.equal((await readJson(created)).data.status, 'aggregate-test');
  }

  const filter = encodeURIComponent("status == 'aggregate-test'");
  const filteredRes = await adminFetch(
    'GET',
    `/admin/api/items/posts?aggregate=count&filter=${filter}&limit=1&offset=0`,
  );
  await expectStatus(filteredRes, 200, 'GET filtered aggregate');
  const filteredBody = await readJson(filteredRes);
  assert.equal(filteredBody.meta.aggregates.count, 2);
  assert.equal(filteredBody.meta.limit, 1);
  assert.equal(filteredBody.meta.offset, 0);
  assert.equal(filteredBody.data.length, 1);
  assert.equal(filteredBody.data[0].status, 'aggregate-test');

  const pastEndRes = await adminFetch(
    'GET',
    `/admin/api/items/posts?aggregate=count&filter=${filter}&limit=1&offset=99`,
  );
  await expectStatus(pastEndRes, 200, 'GET filtered aggregate offset past end');
  const pastEndBody = await readJson(pastEndRes);
  assert.equal(pastEndBody.meta.aggregates.count, 2);
  assert.equal(pastEndBody.meta.offset, 99);
  assert.equal(pastEndBody.meta.limit, 1);
  assert.deepEqual(pastEndBody.data, []);

  const noneFilter = encodeURIComponent("status == 'no-such-aggregate-status'");
  const noneRes = await adminFetch(
    'GET',
    `/admin/api/items/posts?aggregate=count&filter=${noneFilter}&limit=1`,
  );
  await expectStatus(noneRes, 200, 'GET aggregate no matches');
  const noneBody = await readJson(noneRes);
  assert.equal(noneBody.meta.aggregates.count, 0);
  assert.deepEqual(noneBody.data, []);

  const afterRes = await adminFetch('GET', '/admin/api/items/posts?aggregate=count&limit=1');
  await expectStatus(afterRes, 200, 'GET unfiltered aggregate after inserts');
  const afterBody = await readJson(afterRes);
  assert.equal(afterBody.meta.aggregates.count, baseline + 2);

  // A subsequent write bumps the table version and invalidates the aggregate cache.
  const third = await adminFetch('POST', '/admin/api/items/posts', {
    body: { title: 'Aggregate row 3', body: 'agg', status: 'aggregate-test' },
  });
  await expectStatus(third, 201, 'POST Aggregate row 3');
  await readJson(third);

  const afterWriteRes = await adminFetch(
    'GET',
    `/admin/api/items/posts?aggregate=count&filter=${filter}&limit=1`,
  );
  await expectStatus(afterWriteRes, 200, 'GET filtered aggregate after write');
  assert.equal((await readJson(afterWriteRes)).meta.aggregates.count, 3);

  const invalid = await adminFetch('GET', '/admin/api/items/posts?aggregate=sum');
  await expectStatus(invalid, 400, 'GET invalid aggregate');
  assert.equal((await readJson(invalid)).error?.code, 'VALIDATION');
});

test('DELETE /tables/:table/indexes/:name drops an index and updates /schema', TEST_TIMEOUT, async () => {
  const createIndex = await adminFetch('POST', '/admin/api/tables/posts/indexes', {
    body: { name: 'posts_body_idx', columns: ['body'] },
  });
  await expectStatus(createIndex, 200, 'POST /tables/posts/indexes');
  const created = await readJson(createIndex);
  assert.ok(
    (created.data.indexes as JsonObject[]).some((idx) => idx.name === 'posts_body_idx'),
    `expected posts_body_idx in ${JSON.stringify(created.data.indexes)}`,
  );

  const droppedRes = await adminFetch('DELETE', '/admin/api/tables/posts/indexes/posts_body_idx');
  await expectStatus(droppedRes, 200, 'DELETE /tables/posts/indexes/posts_body_idx');
  const dropped = await readJson(droppedRes);
  const remaining = dropped.data.indexes as JsonObject[];
  assert.ok(!remaining.some((idx) => idx.name === 'posts_body_idx'));
  assert.ok(remaining.some((idx) => idx.name === 'posts_status_idx'));

  const schemaRes = await adminFetch('GET', '/admin/api/schema');
  await expectStatus(schemaRes, 200, 'GET /schema after drop index');
  const schema = (await readJson(schemaRes)).data as JsonObject[];
  const posts = schema.find((t) => t.name === 'posts');
  assert.ok(posts, 'posts missing from /schema');
  assert.ok(
    !(posts.indexes as JsonObject[]).some((idx) => idx.name === 'posts_body_idx'),
    'dropped index should be absent from /schema',
  );

  const missing = await adminFetch('DELETE', '/admin/api/tables/posts/indexes/posts_body_idx');
  await expectStatus(missing, 404, 'DELETE missing index');
  assert.equal((await readJson(missing)).error?.code, 'NOT_FOUND');
});

test('POST /files/move moves objects, rejects conflicts without overwrite, and preserves content', TEST_TIMEOUT, async () => {
  const putSource = await adminFetch('PUT', '/admin/api/files/move-test/source.txt', {
    rawBody: 'move me please',
    headers: { 'content-type': 'text/plain' },
  });
  await expectStatus(putSource, 200, 'PUT move-test/source.txt');
  const sourceMeta = (await readJson(putSource)).data;
  assert.equal(sourceMeta.size, 14);

  const putExisting = await adminFetch('PUT', '/admin/api/files/move-test/existing.txt', {
    rawBody: 'existing contents',
    headers: { 'content-type': 'text/plain' },
  });
  await expectStatus(putExisting, 200, 'PUT move-test/existing.txt');
  await readJson(putExisting);

  const conflict = await adminFetch('POST', '/admin/api/files/move', {
    body: { from: 'move-test/source.txt', to: 'move-test/existing.txt' },
  });
  await expectStatus(conflict, 409, 'POST move conflict');
  assert.equal((await readJson(conflict)).error?.code, 'CONFLICT');

  const stillSource = await adminFetch('GET', '/admin/api/files/move-test/source.txt');
  await expectStatus(stillSource, 200, 'GET source after conflict');
  assert.equal(await stillSource.text(), 'move me please');
  const stillExisting = await adminFetch('GET', '/admin/api/files/move-test/existing.txt');
  await expectStatus(stillExisting, 200, 'GET destination after conflict');
  assert.equal(await stillExisting.text(), 'existing contents');

  const same = await adminFetch('POST', '/admin/api/files/move', {
    body: { from: 'move-test/source.txt', to: 'move-test/source.txt' },
  });
  await expectStatus(same, 400, 'POST move same key');
  assert.equal((await readJson(same)).error?.code, 'VALIDATION');

  const moved = await adminFetch('POST', '/admin/api/files/move', {
    body: { from: 'move-test/source.txt', to: 'move-test/moved/source.txt' },
  });
  await expectStatus(moved, 200, 'POST move source.txt');
  const movedMeta = (await readJson(moved)).data;
  assert.equal(movedMeta.key, 'move-test/moved/source.txt');
  assert.equal(movedMeta.size, sourceMeta.size);
  assert.equal(movedMeta.contentType, 'text/plain');
  assert.ok(typeof movedMeta.etag === 'string' && movedMeta.etag.length > 0);

  const sourceGone = await adminFetch('GET', '/admin/api/files/move-test/source.txt');
  await expectStatus(sourceGone, 404, 'GET source after move');
  assert.equal((await readJson(sourceGone)).error?.code, 'NOT_FOUND');

  const destGet = await adminFetch('GET', '/admin/api/files/move-test/moved/source.txt');
  await expectStatus(destGet, 200, 'GET moved destination');
  assert.equal(await destGet.text(), 'move me please');
  assert.match(destGet.headers.get('content-type') ?? '', /^text\/plain/);

  const overwrite = await adminFetch('POST', '/admin/api/files/move', {
    body: {
      from: 'move-test/existing.txt',
      to: 'move-test/moved/source.txt',
      overwrite: true,
    },
  });
  await expectStatus(overwrite, 200, 'POST move overwrite');
  assert.equal((await readJson(overwrite)).data.key, 'move-test/moved/source.txt');

  const afterOverwrite = await adminFetch('GET', '/admin/api/files/move-test/moved/source.txt');
  await expectStatus(afterOverwrite, 200, 'GET overwritten destination');
  assert.equal(await afterOverwrite.text(), 'existing contents');
  const oldGone = await adminFetch('GET', '/admin/api/files/move-test/existing.txt');
  await expectStatus(oldGone, 404, 'GET old source after overwrite move');
});

test('conditional PUT: If-None-Match *, If-Match from HEAD/listing, 412 PRECONDITION_FAILED', TEST_TIMEOUT, async () => {
  const key = 'cond/item.txt';

  const created = await adminFetch('PUT', `/admin/api/files/${key}`, {
    rawBody: 'version one',
    headers: { 'content-type': 'text/plain', 'if-none-match': '*' },
  });
  await expectStatus(created, 200, 'PUT conditional create');
  const createdMeta = (await readJson(created)).data;
  assert.equal(createdMeta.key, key);
  assert.ok(typeof createdMeta.etag === 'string' && createdMeta.etag.length > 0);

  const createConflict = await adminFetch('PUT', `/admin/api/files/${key}`, {
    rawBody: 'should not land',
    headers: { 'content-type': 'text/plain', 'if-none-match': '*' },
  });
  await expectStatus(createConflict, 412, 'PUT If-None-Match existing');
  assert.match(createConflict.headers.get('content-type') ?? '', /application\/json/);
  const createConflictBody = await readJson(createConflict);
  assert.equal(createConflictBody.error?.code, 'PRECONDITION_FAILED');

  const unchanged = await adminFetch('GET', `/admin/api/files/${key}`);
  await expectStatus(unchanged, 200, 'GET after 412');
  assert.equal(await unchanged.text(), 'version one');

  const head = await adminFetch('HEAD', `/admin/api/files/${key}`, {
    headers: { 'accept-encoding': 'identity' },
  });
  await expectStatus(head, 200, 'HEAD cond/item.txt');
  const etagHeader = head.headers.get('etag') ?? '';
  assert.equal(etagHeader, `"${createdMeta.etag}"`);

  const list = await adminFetch('GET', '/admin/api/files/cond/');
  await expectStatus(list, 200, 'GET /files/cond/');
  const entries = (await readJson(list)).data as JsonObject[];
  const entry = entries.find((e) => e.key === key);
  assert.ok(entry, `expected ${key} in listing: ${JSON.stringify(entries)}`);
  assert.equal(entry.etag, createdMeta.etag);

  const updatedWithHeadEtag = await adminFetch('PUT', `/admin/api/files/${key}`, {
    rawBody: 'version two',
    headers: { 'content-type': 'text/plain', 'if-match': etagHeader },
  });
  await expectStatus(updatedWithHeadEtag, 200, 'PUT If-Match HEAD etag');
  const updatedMeta = (await readJson(updatedWithHeadEtag)).data;
  assert.equal(updatedMeta.key, key);

  const afterUpdate = await adminFetch('GET', `/admin/api/files/${key}`);
  await expectStatus(afterUpdate, 200, 'GET after If-Match update');
  assert.equal(await afterUpdate.text(), 'version two');

  const list2 = await adminFetch('GET', '/admin/api/files/cond/');
  await expectStatus(list2, 200, 'GET /files/cond/ after update');
  const entry2 = ((await readJson(list2)).data as JsonObject[]).find((e) => e.key === key);
  assert.ok(entry2, 'expected updated entry in listing');
  assert.ok(typeof entry2.etag === 'string' && entry2.etag.length > 0);

  const updatedWithListEtag = await adminFetch('PUT', `/admin/api/files/${key}`, {
    rawBody: 'version three',
    headers: { 'content-type': 'text/plain', 'if-match': String(entry2.etag) },
  });
  await expectStatus(updatedWithListEtag, 200, 'PUT If-Match listing etag');
  await readJson(updatedWithListEtag);

  const afterSecondUpdate = await adminFetch('GET', `/admin/api/files/${key}`);
  await expectStatus(afterSecondUpdate, 200, 'GET after listing-etag update');
  assert.equal(await afterSecondUpdate.text(), 'version three');

  const mismatch = await adminFetch('PUT', `/admin/api/files/${key}`, {
    rawBody: 'stale write',
    headers: { 'content-type': 'text/plain', 'if-match': '"definitely-not-the-etag"' },
  });
  await expectStatus(mismatch, 412, 'PUT If-Match mismatch');
  assert.equal((await readJson(mismatch)).error?.code, 'PRECONDITION_FAILED');

  const finalExisting = await adminFetch('PUT', `/admin/api/files/${key}`, {
    rawBody: 'another overwrite',
    headers: { 'content-type': 'text/plain', 'if-none-match': '*' },
  });
  await expectStatus(finalExisting, 412, 'PUT If-None-Match existing after update');
  assert.equal((await readJson(finalExisting)).error?.code, 'PRECONDITION_FAILED');

  const finalGet = await adminFetch('GET', `/admin/api/files/${key}`);
  await expectStatus(finalGet, 200, 'GET final content');
  assert.equal(await finalGet.text(), 'version three');
});

test('file listings hide dotfiles by default and includeHidden=1 reveals them without changing others', TEST_TIMEOUT, async () => {
  const putKeep = await adminFetch('PUT', '/admin/api/files/docs/.keep', {
    rawBody: '',
    headers: { 'content-type': 'application/octet-stream' },
  });
  await expectStatus(putKeep, 200, 'PUT docs/.keep');
  assert.equal((await readJson(putKeep)).data.size, 0);

  const putSecret = await adminFetch('PUT', '/admin/api/files/docs/.secret', {
    rawBody: 'shh',
    headers: { 'content-type': 'text/plain' },
  });
  await expectStatus(putSecret, 200, 'PUT docs/.secret');
  assert.equal((await readJson(putSecret)).data.size, 3);

  const defaultRes = await adminFetch('GET', '/admin/api/files/docs/');
  await expectStatus(defaultRes, 200, 'GET /files/docs/ default');
  const defaultEntries = (await readJson(defaultRes)).data as JsonObject[];
  const defaultKeys = defaultEntries.map((e) => String(e.key)).sort();
  assert.ok(defaultKeys.includes('docs/hello.txt'), `expected docs/hello.txt in ${defaultKeys}`);
  assert.ok(defaultKeys.includes('docs/sub/'), `expected docs/sub/ in ${defaultKeys}`);
  assert.ok(!defaultKeys.includes('docs/.keep'), '.keep should be hidden by default');
  assert.ok(!defaultKeys.includes('docs/.secret'), '.secret should be hidden by default');

  const hiddenRes = await adminFetch('GET', '/admin/api/files/docs/?includeHidden=1');
  await expectStatus(hiddenRes, 200, 'GET /files/docs/?includeHidden=1');
  const hiddenEntries = (await readJson(hiddenRes)).data as JsonObject[];
  const hiddenKeys = hiddenEntries.map((e) => String(e.key)).sort();
  assert.ok(hiddenKeys.includes('docs/.keep'), `expected docs/.keep in ${hiddenKeys}`);
  assert.ok(hiddenKeys.includes('docs/.secret'), `expected docs/.secret in ${hiddenKeys}`);
  const keepEntry = hiddenEntries.find((e) => e.key === 'docs/.keep')!;
  assert.equal(keepEntry.isFolder, false);
  assert.equal(keepEntry.size, 0);
  const secretEntry = hiddenEntries.find((e) => e.key === 'docs/.secret')!;
  assert.equal(secretEntry.isFolder, false);
  assert.equal(secretEntry.size, 3);
  assert.deepEqual(
    defaultKeys,
    hiddenKeys.filter((k) => k !== 'docs/.keep' && k !== 'docs/.secret'),
    'non-hidden listing entries should be unaffected',
  );

  // Only the exact value "1" enables hidden entries.
  const truthyRes = await adminFetch('GET', '/admin/api/files/docs/?includeHidden=true');
  await expectStatus(truthyRes, 200, 'GET /files/docs/?includeHidden=true');
  const truthyKeys = ((await readJson(truthyRes)).data as JsonObject[]).map((e) => String(e.key));
  assert.ok(!truthyKeys.includes('docs/.keep'));
  assert.ok(!truthyKeys.includes('docs/.secret'));

  // Direct access to dotfile keys is unaffected by listing filters.
  const directSecret = await adminFetch('GET', '/admin/api/files/docs/.secret');
  await expectStatus(directSecret, 200, 'GET docs/.secret');
  assert.equal(await directSecret.text(), 'shh');
  const directKeep = await adminFetch('GET', '/admin/api/files/docs/.keep');
  await expectStatus(directKeep, 200, 'GET docs/.keep');
  assert.equal(await directKeep.text(), '');
});

test('POST /files/move folder mode moves nested objects and hidden .keep markers preserving metadata', TEST_TIMEOUT, async () => {
  const sources: Array<[string, string, string]> = [
    ['foldersrc/old/a.txt', 'alpha', 'text/plain'],
    ['foldersrc/old/sub/b.txt', 'bravo-json', 'application/json'],
    ['foldersrc/old/.keep', '', 'application/octet-stream'],
  ];
  for (const [key, body, type] of sources) {
    const res = await adminFetch('PUT', `/admin/api/files/${key}`, {
      rawBody: body,
      headers: { 'content-type': type },
    });
    await expectStatus(res, 200, `PUT ${key}`);
    await readJson(res);
  }

  const move = await adminFetch('POST', '/admin/api/files/move', {
    body: { from: 'foldersrc/old/', to: 'foldersrc/new/' },
  });
  await expectStatus(move, 200, 'POST folder move');
  const movedBody = await readJson(move);
  assert.deepEqual(movedBody.data.failed, []);
  assert.equal(movedBody.data.nextCursor, null);
  const moved = movedBody.data.moved as JsonObject[];
  assert.equal(moved.length, 3);
  assert.deepEqual(
    moved.map((m) => [String(m.from), String(m.to)]).sort(),
    [
      ['foldersrc/old/.keep', 'foldersrc/new/.keep'],
      ['foldersrc/old/a.txt', 'foldersrc/new/a.txt'],
      ['foldersrc/old/sub/b.txt', 'foldersrc/new/sub/b.txt'],
    ],
  );

  for (const oldKey of ['foldersrc/old/a.txt', 'foldersrc/old/sub/b.txt', 'foldersrc/old/.keep']) {
    const gone = await adminFetch('GET', `/admin/api/files/${oldKey}`);
    await expectStatus(gone, 404, `GET ${oldKey} after move`);
    assert.equal((await readJson(gone)).error?.code, 'NOT_FOUND');
  }

  const a = await adminFetch('GET', '/admin/api/files/foldersrc/new/a.txt');
  await expectStatus(a, 200, 'GET moved a.txt');
  assert.equal(await a.text(), 'alpha');
  assert.match(a.headers.get('content-type') ?? '', /^text\/plain/);

  const b = await adminFetch('GET', '/admin/api/files/foldersrc/new/sub/b.txt');
  await expectStatus(b, 200, 'GET moved sub/b.txt');
  assert.equal(await b.text(), 'bravo-json');
  assert.match(b.headers.get('content-type') ?? '', /^application\/json/);

  const keep = await adminFetch('GET', '/admin/api/files/foldersrc/new/.keep');
  await expectStatus(keep, 200, 'GET moved .keep');
  assert.equal(await keep.text(), '');

  const defaultList = await adminFetch('GET', '/admin/api/files/foldersrc/new/');
  await expectStatus(defaultList, 200, 'GET new folder default listing');
  const defaultKeys = ((await readJson(defaultList)).data as JsonObject[])
    .map((e) => String(e.key))
    .sort();
  assert.deepEqual(defaultKeys, ['foldersrc/new/a.txt', 'foldersrc/new/sub/']);

  const hiddenList = await adminFetch('GET', '/admin/api/files/foldersrc/new/?includeHidden=1');
  await expectStatus(hiddenList, 200, 'GET new folder includeHidden=1');
  const hiddenKeys = ((await readJson(hiddenList)).data as JsonObject[]).map((e) =>
    String(e.key),
  );
  assert.ok(hiddenKeys.includes('foldersrc/new/.keep'), `expected .keep in ${hiddenKeys}`);
  assert.ok(hiddenKeys.includes('foldersrc/new/a.txt'));
  assert.ok(hiddenKeys.includes('foldersrc/new/sub/'));

  const parent = await adminFetch('GET', '/admin/api/files/foldersrc/');
  await expectStatus(parent, 200, 'GET foldersrc/ after move');
  const parentKeys = ((await readJson(parent)).data as JsonObject[]).map((e) => String(e.key));
  assert.ok(parentKeys.includes('foldersrc/new/'), `expected foldersrc/new/ in ${parentKeys}`);
  assert.ok(!parentKeys.includes('foldersrc/old/'), 'old folder should be gone');
});

test('POST /files/move folder mode conflict preflight is all-or-nothing and overwrite replaces destinations', TEST_TIMEOUT, async () => {
  const seeds: Array<[string, string]> = [
    ['foldersrc/dst2/x.txt', 'dest-x'],
    ['foldersrc/src2/x.txt', 'src-x'],
    ['foldersrc/src2/y.txt', 'src-y'],
  ];
  for (const [key, body] of seeds) {
    const res = await adminFetch('PUT', `/admin/api/files/${key}`, {
      rawBody: body,
      headers: { 'content-type': 'text/plain' },
    });
    await expectStatus(res, 200, `PUT ${key}`);
    await readJson(res);
  }

  const conflict = await adminFetch('POST', '/admin/api/files/move', {
    body: { from: 'foldersrc/src2/', to: 'foldersrc/dst2/' },
  });
  await expectStatus(conflict, 409, 'POST folder move conflict');
  assert.equal((await readJson(conflict)).error?.code, 'CONFLICT');

  // Nothing moved: both sources are intact and destination x is unchanged.
  for (const [key, expected] of [
    ['foldersrc/src2/x.txt', 'src-x'],
    ['foldersrc/src2/y.txt', 'src-y'],
    ['foldersrc/dst2/x.txt', 'dest-x'],
  ] as Array<[string, string]>) {
    const res = await adminFetch('GET', `/admin/api/files/${key}`);
    await expectStatus(res, 200, `GET ${key} after conflict`);
    assert.equal(await res.text(), expected);
  }
  const destY = await adminFetch('GET', '/admin/api/files/foldersrc/dst2/y.txt');
  await expectStatus(destY, 404, 'GET dst2/y.txt after conflict');

  const overwrite = await adminFetch('POST', '/admin/api/files/move', {
    body: { from: 'foldersrc/src2/', to: 'foldersrc/dst2/', overwrite: true },
  });
  await expectStatus(overwrite, 200, 'POST folder move overwrite');
  const overwriteBody = await readJson(overwrite);
  assert.deepEqual(overwriteBody.data.failed, []);
  assert.equal(overwriteBody.data.nextCursor, null);
  const moved = overwriteBody.data.moved as JsonObject[];
  assert.deepEqual(
    moved.map((m) => [String(m.from), String(m.to)]).sort(),
    [
      ['foldersrc/src2/x.txt', 'foldersrc/dst2/x.txt'],
      ['foldersrc/src2/y.txt', 'foldersrc/dst2/y.txt'],
    ],
  );

  const replacedX = await adminFetch('GET', '/admin/api/files/foldersrc/dst2/x.txt');
  await expectStatus(replacedX, 200, 'GET dst2/x.txt after overwrite');
  assert.equal(await replacedX.text(), 'src-x');
  const movedY = await adminFetch('GET', '/admin/api/files/foldersrc/dst2/y.txt');
  await expectStatus(movedY, 200, 'GET dst2/y.txt after overwrite');
  assert.equal(await movedY.text(), 'src-y');

  for (const oldKey of ['foldersrc/src2/x.txt', 'foldersrc/src2/y.txt']) {
    const gone = await adminFetch('GET', `/admin/api/files/${oldKey}`);
    await expectStatus(gone, 404, `GET ${oldKey} after overwrite move`);
  }
});

test('POST /files/move folder mode paginates with limit and cursor', TEST_TIMEOUT, async () => {
  const files: Array<[string, string]> = [
    ['foldercursor/a/one.txt', 'one'],
    ['foldercursor/a/two.txt', 'two'],
    ['foldercursor/a/three.txt', 'three'],
  ];
  for (const [key, body] of files) {
    const res = await adminFetch('PUT', `/admin/api/files/${key}`, {
      rawBody: body,
      headers: { 'content-type': 'text/plain' },
    });
    await expectStatus(res, 200, `PUT ${key}`);
    await readJson(res);
  }

  const first = await adminFetch('POST', '/admin/api/files/move', {
    body: { from: 'foldercursor/a/', to: 'foldercursor/b/', limit: 2 },
  });
  await expectStatus(first, 200, 'POST folder move page 1');
  const firstBody = await readJson(first);
  assert.deepEqual(firstBody.data.failed, []);
  const firstMoved = firstBody.data.moved as JsonObject[];
  assert.equal(firstMoved.length, 2);
  assert.ok(
    typeof firstBody.data.nextCursor === 'string' && firstBody.data.nextCursor !== '',
    `expected non-null nextCursor, got ${JSON.stringify(firstBody.data.nextCursor)}`,
  );

  const second = await adminFetch('POST', '/admin/api/files/move', {
    body: {
      from: 'foldercursor/a/',
      to: 'foldercursor/b/',
      limit: 2,
      cursor: firstBody.data.nextCursor,
    },
  });
  await expectStatus(second, 200, 'POST folder move page 2');
  const secondBody = await readJson(second);
  assert.deepEqual(secondBody.data.failed, []);
  assert.equal(secondBody.data.nextCursor, null);
  const secondMoved = secondBody.data.moved as JsonObject[];
  assert.equal(secondMoved.length, 1);

  const allMoved = [...firstMoved, ...secondMoved].map((m) => [String(m.from), String(m.to)]);
  assert.deepEqual(allMoved.sort(), [
    ['foldercursor/a/one.txt', 'foldercursor/b/one.txt'],
    ['foldercursor/a/three.txt', 'foldercursor/b/three.txt'],
    ['foldercursor/a/two.txt', 'foldercursor/b/two.txt'],
  ]);

  for (const [key, body] of [
    ['foldercursor/b/one.txt', 'one'],
    ['foldercursor/b/two.txt', 'two'],
    ['foldercursor/b/three.txt', 'three'],
  ] as Array<[string, string]>) {
    const res = await adminFetch('GET', `/admin/api/files/${key}`);
    await expectStatus(res, 200, `GET ${key}`);
    assert.equal(await res.text(), body);
  }
  const sourceList = await adminFetch('GET', '/admin/api/files/foldercursor/a/');
  await expectStatus(sourceList, 200, 'GET source folder after paged move');
  assert.deepEqual((await readJson(sourceList)).data, []);
});

test('POST /files/move folder mode validates mixed slashes, self/descendant, root, and batch options', TEST_TIMEOUT, async () => {
  const seed = await adminFetch('PUT', '/admin/api/files/valsrc/x.txt', {
    rawBody: 'valsrc-content',
    headers: { 'content-type': 'text/plain' },
  });
  await expectStatus(seed, 200, 'PUT valsrc/x.txt');
  await readJson(seed);

  const invalidBodies: Array<[string, JsonObject]> = [
    ['mixed slashes from folder to file', { from: 'valsrc/', to: 'valdst.txt' }],
    ['mixed slashes from file to folder', { from: 'valsrc/x.txt', to: 'valdst/' }],
    ['same folder', { from: 'valsrc/', to: 'valsrc/' }],
    ['move into descendant', { from: 'valsrc/', to: 'valsrc/sub/' }],
    ['root source prefix', { from: '/', to: 'valdst/' }],
    ['root destination prefix', { from: 'valsrc/', to: '/' }],
    ['empty source', { from: '', to: 'valdst/' }],
    ['empty destination', { from: 'valsrc/', to: '' }],
    ['object mode with limit', { from: 'valsrc/x.txt', to: 'valdst/x.txt', limit: 2 }],
    [
      'object mode with cursor',
      { from: 'valsrc/x.txt', to: 'valdst/x.txt', cursor: 'opaque' },
    ],
    ['folder limit zero', { from: 'valsrc/', to: 'valdst/', limit: 0 }],
    ['folder limit above max', { from: 'valsrc/', to: 'valdst/', limit: 1001 }],
    ['folder empty cursor', { from: 'valsrc/', to: 'valdst/', cursor: '' }],
  ];

  for (const [label, body] of invalidBodies) {
    const res = await adminFetch('POST', '/admin/api/files/move', { body });
    await expectStatus(res, 400, `POST move invalid: ${label}`);
    assert.equal((await readJson(res)).error?.code, 'VALIDATION', label);
  }

  const intact = await adminFetch('GET', '/admin/api/files/valsrc/x.txt');
  await expectStatus(intact, 200, 'GET valsrc/x.txt after invalid moves');
  assert.equal(await intact.text(), 'valsrc-content');
  const noDest = await adminFetch('GET', '/admin/api/files/valdst/x.txt');
  await expectStatus(noDest, 404, 'GET valdst/x.txt after invalid moves');
});

test('POST /files/move folder mode enforces per-key RBAC preflight and rejects anonymous callers', TEST_TIMEOUT, async () => {
  const seeds: Array<[string, string]> = [
    ['rbacsrc/old/ok.txt', 'ok-content'],
    ['rbacsrc/old/deny.txt', 'deny-content'],
    ['rbacsrc/old/sub/nested.txt', 'nested-content'],
    ['rbacsrc/ok/a.txt', 'ok-a'],
    ['rbacsrc/ok/b.txt', 'ok-b'],
  ];
  for (const [key, body] of seeds) {
    const res = await adminFetch('PUT', `/admin/api/files/${key}`, {
      rawBody: body,
      headers: { 'content-type': 'text/plain' },
    });
    await expectStatus(res, 200, `PUT ${key}`);
    await readJson(res);
  }

  const denyCookie = await createRoleUserAndLogin('folder-move-deny', 'mover-deny', {
    'rbacsrc/old/': ['read', 'delete'],
    'rbacdst/': ['write'],
    'rbacsrc/old/deny.txt': [],
  });

  const deniedMove = await request('POST', '/admin/api/files/move', {
    cookie: denyCookie,
    body: { from: 'rbacsrc/old/', to: 'rbacdst/old/' },
  });
  await expectStatus(deniedMove, 403, 'role POST folder move with nested deny');
  assert.equal((await readJson(deniedMove)).error?.code, 'FORBIDDEN');

  // Per-key preflight: the explicit deny aborts the whole batch with zero writes.
  for (const [key, expected] of seeds.slice(0, 3)) {
    const res = await adminFetch('GET', `/admin/api/files/${key}`);
    await expectStatus(res, 200, `GET ${key} after denied move`);
    assert.equal(await res.text(), expected);
  }
  for (const key of [
    'rbacdst/old/ok.txt',
    'rbacdst/old/deny.txt',
    'rbacdst/old/sub/nested.txt',
  ]) {
    const res = await adminFetch('GET', `/admin/api/files/${key}`);
    await expectStatus(res, 404, `GET ${key} after denied move`);
  }

  const anonymousMove = await request('POST', '/admin/api/files/move', {
    body: { from: 'rbacsrc/old/', to: 'rbacdst/anon/' },
  });
  await expectStatus(anonymousMove, 401, 'anonymous POST folder move');
  assert.equal((await readJson(anonymousMove)).error?.code, 'UNAUTHENTICATED');
  const stillThere = await adminFetch('GET', '/admin/api/files/rbacsrc/old/ok.txt');
  await expectStatus(stillThere, 200, 'GET source after anonymous move attempt');

  const okCookie = await createRoleUserAndLogin('folder-move-ok', 'mover-ok', {
    'rbacsrc/ok/': ['read', 'delete'],
    'rbacdst/': ['write'],
  });
  const allowedMove = await request('POST', '/admin/api/files/move', {
    cookie: okCookie,
    body: { from: 'rbacsrc/ok/', to: 'rbacdst/ok/' },
  });
  await expectStatus(allowedMove, 200, 'role POST folder move allowed');
  const allowedBody = await readJson(allowedMove);
  assert.deepEqual(allowedBody.data.failed, []);
  assert.equal(allowedBody.data.nextCursor, null);
  const moved = allowedBody.data.moved as JsonObject[];
  assert.deepEqual(
    moved.map((m) => [String(m.from), String(m.to)]).sort(),
    [
      ['rbacsrc/ok/a.txt', 'rbacdst/ok/a.txt'],
      ['rbacsrc/ok/b.txt', 'rbacdst/ok/b.txt'],
    ],
  );

  for (const [key, expected] of [
    ['rbacdst/ok/a.txt', 'ok-a'],
    ['rbacdst/ok/b.txt', 'ok-b'],
  ] as Array<[string, string]>) {
    const res = await adminFetch('GET', `/admin/api/files/${key}`);
    await expectStatus(res, 200, `GET ${key} after allowed move`);
    assert.equal(await res.text(), expected);
  }
  for (const key of ['rbacsrc/ok/a.txt', 'rbacsrc/ok/b.txt']) {
    const res = await adminFetch('GET', `/admin/api/files/${key}`);
    await expectStatus(res, 404, `GET ${key} after allowed move`);
  }
});

test('POST /files/delete keys batch deletes existing keys, reports missing keys, and validates input', TEST_TIMEOUT, async () => {
  for (const [key, body] of [
    ['delkeys/a.txt', 'delete-a'],
    ['delkeys/b.txt', 'delete-b'],
  ] as Array<[string, string]>) {
    const res = await adminFetch('PUT', `/admin/api/files/${key}`, {
      rawBody: body,
      headers: { 'content-type': 'text/plain' },
    });
    await expectStatus(res, 200, `PUT ${key}`);
    await readJson(res);
  }

  const res = await adminFetch('POST', '/admin/api/files/delete', {
    body: {
      keys: [
        'delkeys/a.txt',
        'delkeys/missing.txt',
        'delkeys/b.txt',
        'delkeys/a.txt',
      ],
    },
  });
  await expectStatus(res, 200, 'POST /files/delete keys');
  const body = await readJson(res);
  assert.equal(body.data.nextCursor, null);
  const deleted = body.data.deleted as string[];
  const failed = body.data.failed as JsonObject[];
  assert.deepEqual(
    deleted.filter((key) => key !== 'delkeys/missing.txt').sort(),
    ['delkeys/a.txt', 'delkeys/b.txt'],
  );
  // Deleted was deduped and every requested key is reported exactly once.
  // NOTE: real R2 Bucket.delete is idempotent and returns void; the Cloudflare
  // adapter maps that to `true`, so an absent key is currently reported in
  // `deleted` rather than `failed: NOT_FOUND` (unlike the memory store). Accept
  // either partition here, requiring NOT_FOUND when the store reports failure.
  for (const failure of failed) {
    assert.equal(failure.key, 'delkeys/missing.txt');
    assert.equal(failure.code, 'NOT_FOUND');
  }
  assert.deepEqual([...deleted, ...failed.map((f) => String(f.key))].sort(), [
    'delkeys/a.txt',
    'delkeys/b.txt',
    'delkeys/missing.txt',
  ]);

  for (const key of ['delkeys/a.txt', 'delkeys/b.txt']) {
    const gone = await adminFetch('GET', `/admin/api/files/${key}`);
    await expectStatus(gone, 404, `GET ${key} after delete`);
  }

  const invalidBodies: Array<[string, JsonObject]> = [
    ['keys and prefix together', { keys: ['x.txt'], prefix: 'delkeys/' }],
    ['neither keys nor prefix', {}],
    ['keys empty', { keys: [] }],
    ['keys not array', { keys: 'x.txt' }],
    ['keys with limit', { keys: ['x.txt'], limit: 2 }],
    ['keys with cursor', { keys: ['x.txt'], cursor: 'opaque' }],
    ['too many keys', { keys: Array.from({ length: 1001 }, (_, i) => `k/${i}.txt`) }],
    ['root prefix empty', { prefix: '' }],
    ['root prefix slash', { prefix: '/' }],
    ['prefix not string', { prefix: 123 }],
    ['prefix with limit zero', { prefix: 'delkeys/', limit: 0 }],
    ['prefix with limit above max', { prefix: 'delkeys/', limit: 1001 }],
    ['prefix with empty cursor', { prefix: 'delkeys/', cursor: '' }],
  ];
  for (const [label, invalidBody] of invalidBodies) {
    const invalid = await adminFetch('POST', '/admin/api/files/delete', {
      body: invalidBody,
    });
    await expectStatus(invalid, 400, `POST /files/delete invalid: ${label}`);
    assert.equal((await readJson(invalid)).error?.code, 'VALIDATION', label);
  }
});

test('POST /files/delete keys and prefix enforce per-key RBAC and reject anonymous callers', TEST_TIMEOUT, async () => {
  for (const [key, body] of [
    ['delkeys2/allowed.txt', 'keys-allowed'],
    ['delkeys2/denied.txt', 'keys-denied'],
    ['delprefix2/old/a.txt', 'prefix-a'],
    ['delprefix2/old/deny.txt', 'prefix-deny'],
  ] as Array<[string, string]>) {
    const res = await adminFetch('PUT', `/admin/api/files/${key}`, {
      rawBody: body,
      headers: { 'content-type': 'text/plain' },
    });
    await expectStatus(res, 200, `PUT ${key}`);
    await readJson(res);
  }

  const keysCookie = await createRoleUserAndLogin('delkeys-deny', 'delkeys-user', {
    'delkeys2/': ['delete'],
    'delkeys2/denied.txt': [],
  });
  const deniedKeys = await request('POST', '/admin/api/files/delete', {
    cookie: keysCookie,
    body: { keys: ['delkeys2/allowed.txt', 'delkeys2/denied.txt'] },
  });
  await expectStatus(deniedKeys, 403, 'role POST delete keys with one denied key');
  assert.equal((await readJson(deniedKeys)).error?.code, 'FORBIDDEN');
  for (const [key, expected] of [
    ['delkeys2/allowed.txt', 'keys-allowed'],
    ['delkeys2/denied.txt', 'keys-denied'],
  ] as Array<[string, string]>) {
    const res = await adminFetch('GET', `/admin/api/files/${key}`);
    await expectStatus(res, 200, `GET ${key} after denied keys delete`);
    assert.equal(await res.text(), expected);
  }

  const prefixCookie = await createRoleUserAndLogin('delprefix-deny', 'delprefix-user', {
    'delprefix2/old/': ['delete'],
    'delprefix2/old/deny.txt': [],
  });
  const deniedPrefix = await request('POST', '/admin/api/files/delete', {
    cookie: prefixCookie,
    body: { prefix: 'delprefix2/old/' },
  });
  await expectStatus(deniedPrefix, 403, 'role POST delete prefix with denied key');
  assert.equal((await readJson(deniedPrefix)).error?.code, 'FORBIDDEN');
  for (const [key, expected] of [
    ['delprefix2/old/a.txt', 'prefix-a'],
    ['delprefix2/old/deny.txt', 'prefix-deny'],
  ] as Array<[string, string]>) {
    const res = await adminFetch('GET', `/admin/api/files/${key}`);
    await expectStatus(res, 200, `GET ${key} after denied prefix delete`);
    assert.equal(await res.text(), expected);
  }

  const anonymousKeys = await request('POST', '/admin/api/files/delete', {
    body: { keys: ['delkeys2/allowed.txt'] },
  });
  await expectStatus(anonymousKeys, 401, 'anonymous POST delete keys');
  assert.equal((await readJson(anonymousKeys)).error?.code, 'UNAUTHENTICATED');

  const anonymousPrefix = await request('POST', '/admin/api/files/delete', {
    body: { prefix: 'delprefix2/old/' },
  });
  await expectStatus(anonymousPrefix, 401, 'anonymous POST delete prefix');
  assert.equal((await readJson(anonymousPrefix)).error?.code, 'UNAUTHENTICATED');

  const stillAllowed = await adminFetch('GET', '/admin/api/files/delkeys2/allowed.txt');
  await expectStatus(stillAllowed, 200, 'GET allowed key after anonymous attempts');
  const stillPrefixA = await adminFetch('GET', '/admin/api/files/delprefix2/old/a.txt');
  await expectStatus(stillPrefixA, 200, 'GET prefix key after anonymous attempts');
});

test('POST /files/delete prefix paginates across hidden .keep markers and removes the folder', TEST_TIMEOUT, async () => {
  const seeds: Array<[string, string, string]> = [
    ['delsrc/old/a.txt', 'del-a', 'text/plain'],
    ['delsrc/old/sub/b.txt', 'del-b', 'text/plain'],
    ['delsrc/old/.keep', '', 'application/octet-stream'],
  ];
  for (const [key, body, type] of seeds) {
    const res = await adminFetch('PUT', `/admin/api/files/${key}`, {
      rawBody: body,
      headers: { 'content-type': type },
    });
    await expectStatus(res, 200, `PUT ${key}`);
    await readJson(res);
  }

  const first = await adminFetch('POST', '/admin/api/files/delete', {
    body: { prefix: 'delsrc/old/', limit: 2 },
  });
  await expectStatus(first, 200, 'POST delete prefix page 1');
  const firstBody = await readJson(first);
  assert.deepEqual(firstBody.data.failed, []);
  const firstDeleted = firstBody.data.deleted as string[];
  assert.equal(firstDeleted.length, 2);
  assert.ok(
    typeof firstBody.data.nextCursor === 'string' && firstBody.data.nextCursor !== '',
    `expected non-null nextCursor, got ${JSON.stringify(firstBody.data.nextCursor)}`,
  );

  const second = await adminFetch('POST', '/admin/api/files/delete', {
    body: { prefix: 'delsrc/old/', limit: 2, cursor: firstBody.data.nextCursor },
  });
  await expectStatus(second, 200, 'POST delete prefix page 2');
  const secondBody = await readJson(second);
  assert.deepEqual(secondBody.data.failed, []);
  assert.equal(secondBody.data.nextCursor, null);
  const secondDeleted = secondBody.data.deleted as string[];
  assert.equal(secondDeleted.length, 1);

  assert.deepEqual([...firstDeleted, ...secondDeleted].sort(), [
    'delsrc/old/.keep',
    'delsrc/old/a.txt',
    'delsrc/old/sub/b.txt',
  ]);

  for (const key of ['delsrc/old/a.txt', 'delsrc/old/sub/b.txt', 'delsrc/old/.keep']) {
    const gone = await adminFetch('GET', `/admin/api/files/${key}`);
    await expectStatus(gone, 404, `GET ${key} after prefix delete`);
  }

  const parent = await adminFetch('GET', '/admin/api/files/delsrc/');
  await expectStatus(parent, 200, 'GET delsrc/ after prefix delete');
  const parentKeys = ((await readJson(parent)).data as JsonObject[]).map((e) => String(e.key));
  assert.ok(!parentKeys.includes('delsrc/old/'), `expected folder gone, got ${parentKeys}`);
  const oldDir = await adminFetch('GET', '/admin/api/files/delsrc/old/');
  await expectStatus(oldDir, 200, 'GET delsrc/old/ after prefix delete');
  assert.deepEqual((await readJson(oldDir)).data, []);
});
