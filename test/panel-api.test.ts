import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ApiError,
  api,
  buildQuery,
  deleteKeys,
  deletePrefix,
  formatIfMatch,
  listAllRoles,
  listAllUsers,
  moveFolder,
  pkPath,
  request,
  rolePath,
  setUnauthorizedHandler,
} from '../src/panel/lib/api.ts';

type Cleanup = { after(fn: () => void | Promise<void>): void };

type FetchCall = {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
  credentials: RequestCredentials | undefined;
  signal: AbortSignal | null;
};

function setBase(t: Cleanup, value: string | undefined): void {
  const holder = globalThis as { __CMS_BASE__?: unknown };
  const previous = holder.__CMS_BASE__;
  if (value === undefined) delete holder.__CMS_BASE__;
  else holder.__CMS_BASE__ = value;
  t.after(() => {
    if (previous === undefined) delete holder.__CMS_BASE__;
    else holder.__CMS_BASE__ = previous;
  });
}

function mockFetch(
  t: Cleanup,
  handler: (call: FetchCall) => Response | Promise<Response>,
): FetchCall[] {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    let url: string;
    if (typeof input === 'string') url = input;
    else if (input instanceof URL) url = input.toString();
    else if (typeof Request !== 'undefined' && input instanceof Request) url = input.url;
    else url = String(input);
    const call: FetchCall = {
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: init?.body,
      credentials: init?.credentials,
      signal: init?.signal ?? null,
    };
    calls.push(call);
    return handler(call);
  }) as unknown as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  return calls;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function expectApiError(
  err: unknown,
  status: number,
  code: string,
  message?: string,
): boolean {
  assert.ok(err instanceof ApiError, `expected ApiError, got ${String(err)}`);
  assert.equal(err.status, status);
  assert.equal(err.code, code);
  if (message !== undefined) assert.equal(err.message, message);
  return true;
}

test('api: buildQuery skips empty values and encodes keys and values', () => {
  assert.equal(buildQuery(), '');
  assert.equal(buildQuery({}), '');
  assert.equal(buildQuery({ a: undefined, b: null, c: '' }), '');
  assert.equal(buildQuery({ limit: 50, offset: 0 }), '?limit=50&offset=0');
  assert.equal(buildQuery({ flag: false, includeHidden: 1 }), '?flag=false&includeHidden=1');
  assert.equal(
    buildQuery({ filter: "name == 'a b'", sort: '-id', 'x y': '1&2' }),
    "?filter=name%20%3D%3D%20'a%20b'&sort=-id&x%20y=1%262",
  );
});

test('api: request builds base-path API URLs, sends credentials, and parses envelopes', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, () => jsonResponse({ data: { ok: true }, meta: { total: 2 } }));

  const res = await request<{ ok: boolean }>('GET', '/schema', { query: { limit: 2 } });
  assert.deepEqual(res, { data: { ok: true }, meta: { total: 2 } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, '/admin/api/schema?limit=2');
  assert.equal(calls[0]!.method, 'GET');
  assert.equal(calls[0]!.credentials, 'same-origin');
  assert.equal(calls[0]!.body, undefined);
});

test('api: request supports root and nested base paths', async (t) => {
  const calls = mockFetch(t, () => jsonResponse({ data: [] }));

  setBase(t, '/');
  await request('GET', '/schema');
  assert.equal(calls.at(-1)!.url, '/api/schema');

  setBase(t, '/foo/bar/');
  await request('GET', '/schema');
  assert.equal(calls.at(-1)!.url, '/foo/bar/api/schema');

  await request('GET', '/schema', { base: '/other' });
  assert.equal(calls.at(-1)!.url, '/other/api/schema');
});

test('api: request serializes JSON bodies and preserves custom headers', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, () => jsonResponse({ data: { id: 1 } }, 201));

  const res = await request<{ id: number }>('POST', '/items/posts', {
    body: { title: 'hello' },
    headers: { 'X-Test': 'yes' },
  });
  assert.deepEqual(res, { data: { id: 1 } });
  const call = calls[0]!;
  assert.equal(call.method, 'POST');
  assert.equal(call.headers.get('content-type'), 'application/json');
  assert.equal(call.headers.get('x-test'), 'yes');
  assert.equal(call.body, JSON.stringify({ title: 'hello' }));
});

test('api: 204 responses resolve with undefined data', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, () => new Response(null, { status: 204 }));

  const res = await request<void>('DELETE', '/items/posts/1');
  assert.deepEqual(res, { data: undefined });
  assert.equal(calls[0]!.method, 'DELETE');
});

test('api: error envelope becomes ApiError with status, code, message', async (t) => {
  setBase(t, '/admin');
  mockFetch(t, () =>
    jsonResponse({ error: { code: 'FORBIDDEN', message: 'Permission denied' } }, 403),
  );

  await assert.rejects(
    request('GET', '/items/posts'),
    (err: unknown) => expectApiError(err, 403, 'FORBIDDEN', 'Permission denied'),
  );
});

test('api: non-JSON and malformed error bodies fall back to status info', async (t) => {
  setBase(t, '/admin');
  let response = new Response('<html>oops</html>', {
    status: 502,
    statusText: 'Bad Gateway',
    headers: { 'content-type': 'text/html' },
  });
  const calls = mockFetch(t, () => response);

  await assert.rejects(
    request('GET', '/schema'),
    (err: unknown) => expectApiError(err, 502, 'INTERNAL', 'HTTP 502 Bad Gateway'),
  );

  response = new Response(JSON.stringify({ nope: true }), { status: 418 });
  await assert.rejects(
    request('GET', '/schema'),
    (err: unknown) => expectApiError(err, 418, 'INTERNAL', 'HTTP 418'),
  );

  response = new Response('', { status: 500, statusText: 'Server Error' });
  await assert.rejects(
    request('GET', '/schema'),
    (err: unknown) => expectApiError(err, 500, 'INTERNAL', 'HTTP 500 Server Error'),
  );
  assert.equal(calls.length, 3);
});

test('api: network failure becomes ApiError(0, NETWORK)', async (t) => {
  setBase(t, '/admin');
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  await assert.rejects(
    request('GET', '/schema'),
    (err: unknown) => expectApiError(err, 0, 'NETWORK', 'fetch failed'),
  );
});

test('api: malformed success responses become INVALID_RESPONSE ApiError', async (t) => {
  setBase(t, '/admin');
  let response = new Response('not json', { status: 200 });
  mockFetch(t, () => response);

  await assert.rejects(
    request('GET', '/schema'),
    (err: unknown) => expectApiError(err, 200, 'INVALID_RESPONSE'),
  );

  response = jsonResponse({ nope: 1 }, 200);
  await assert.rejects(
    request('GET', '/schema'),
    (err: unknown) => expectApiError(err, 200, 'INVALID_RESPONSE'),
  );
});

test('api: 401 triggers the unauthorized handler unless skipped', async (t) => {
  setBase(t, '/admin');
  setUnauthorizedHandler(null);
  t.after(() => setUnauthorizedHandler(null));
  mockFetch(t, () => jsonResponse({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } }, 401));

  const seen: Array<{ status: number; code: string }> = [];
  setUnauthorizedHandler((err) => {
    seen.push({ status: err.status, code: err.code });
  });

  await assert.rejects(
    request('GET', '/items/posts'),
    (err: unknown) => expectApiError(err, 401, 'UNAUTHENTICATED'),
  );
  assert.deepEqual(seen, [{ status: 401, code: 'UNAUTHENTICATED' }]);

  await assert.rejects(
    request('GET', '/items/posts', { skipUnauthorized: true }),
    (err: unknown) => expectApiError(err, 401, 'UNAUTHENTICATED'),
  );
  assert.equal(seen.length, 1);

  // Login/me skip the global handler so wrong credentials do not redirect.
  await assert.rejects(
    api.me(),
    (err: unknown) => expectApiError(err, 401, 'UNAUTHENTICATED'),
  );
  await assert.rejects(
    api.login('alice', 'wrong'),
    (err: unknown) => expectApiError(err, 401, 'UNAUTHENTICATED'),
  );
  assert.equal(seen.length, 1);
});

test('api: plugins hits GET /plugins and returns manifest data', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, () =>
    jsonResponse({
      data: [
        {
          id: 'inbox',
          label: 'Inbox',
          icon: 'mail',
          order: 20,
          route: '/plugins/inbox',
          client: {
            entry: '/admin/assets/plugins/inbox/index.js',
            css: null,
          },
        },
      ],
    }),
  );

  const list = await api.plugins();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, 'GET');
  assert.equal(calls[0]!.url, '/admin/api/plugins');
  assert.equal(list.length, 1);
  assert.equal(list[0]!.id, 'inbox');
  assert.equal(list[0]!.client.css, null);

  const controller = new AbortController();
  await api.plugins(controller.signal);
  assert.equal(calls[1]!.signal, controller.signal);
});

test('api: request rejects with the abort reason before fetch when already aborted', async (t) => {
  setBase(t, '/admin');
  setUnauthorizedHandler(null);
  t.after(() => setUnauthorizedHandler(null));
  const seen: ApiError[] = [];
  setUnauthorizedHandler((err) => {
    seen.push(err);
  });

  const original = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    return jsonResponse({ data: null });
  }) as unknown as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  const controller = new AbortController();
  const reason = new Error('cancelled before start');
  controller.abort(reason);

  await assert.rejects(
    request('GET', '/schema', { signal: controller.signal }),
    (err: unknown) => err === reason,
  );
  assert.equal(fetchCalled, false);
  assert.equal(seen.length, 0);
});

test('api: abort during fetch propagates reason without ApiError or unauthorized handling', async (t) => {
  setBase(t, '/admin');
  setUnauthorizedHandler(null);
  t.after(() => setUnauthorizedHandler(null));
  const seen: ApiError[] = [];
  setUnauthorizedHandler((err) => {
    seen.push(err);
  });

  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal === null || signal === undefined) {
        reject(new Error('expected signal'));
        return;
      }
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }) as unknown as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  const controller = new AbortController();
  const reason = new DOMException('cancelled during fetch', 'AbortError');
  const promise = request('GET', '/schema', { signal: controller.signal });
  controller.abort(reason);

  await assert.rejects(
    promise,
    (err: unknown) => err === reason && !(err instanceof ApiError),
  );
  assert.equal(seen.length, 0);
});

test('api: abort while reading a success body propagates the abort reason', async (t) => {
  setBase(t, '/admin');
  setUnauthorizedHandler(null);
  t.after(() => setUnauthorizedHandler(null));
  const seen: ApiError[] = [];
  setUnauthorizedHandler((err) => {
    seen.push(err);
  });

  const original = globalThis.fetch;
  const controller = new AbortController();
  const reason = new DOMException('cancelled during body', 'AbortError');
  let startedResolve: (() => void) | null = null;
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve;
  });
  const fakeResponse = {
    ok: true,
    status: 200,
    statusText: 'OK',
    text(): Promise<string> {
      if (startedResolve !== null) startedResolve();
      return new Promise<string>((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => reject(reason), { once: true });
      });
    },
  } as unknown as Response;
  globalThis.fetch = (async () => fakeResponse) as unknown as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  const promise = request('GET', '/schema', { signal: controller.signal });
  await started;
  controller.abort(reason);

  await assert.rejects(
    promise,
    (err: unknown) => err === reason && !(err instanceof ApiError),
  );
  assert.equal(seen.length, 0);
});

test('api: abort while reading an error body propagates the abort reason', async (t) => {
  setBase(t, '/admin');
  setUnauthorizedHandler(null);
  t.after(() => setUnauthorizedHandler(null));
  const seen: ApiError[] = [];
  setUnauthorizedHandler((err) => {
    seen.push(err);
  });

  const original = globalThis.fetch;
  const controller = new AbortController();
  const reason = new DOMException('cancelled during error body', 'AbortError');
  let startedResolve: (() => void) | null = null;
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve;
  });
  const fakeResponse = {
    ok: false,
    status: 500,
    statusText: 'Server Error',
    text(): Promise<string> {
      if (startedResolve !== null) startedResolve();
      return new Promise<string>((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => reject(reason), { once: true });
      });
    },
  } as unknown as Response;
  globalThis.fetch = (async () => fakeResponse) as unknown as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  const promise = request('GET', '/schema', { signal: controller.signal });
  await started;
  controller.abort(reason);

  await assert.rejects(
    promise,
    (err: unknown) => err === reason && !(err instanceof ApiError),
  );
  assert.equal(seen.length, 0);
});

test('api: auth wrappers hit the right endpoints and bodies', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, (call) => {
    if (call.url.endsWith('/auth/me') || call.url.endsWith('/auth/login')) {
      return jsonResponse({
        data: {
          username: 'alice',
          role: 'admin',
          panel: true,
          permissions: { tables: { '*': ['read'] }, folders: {} },
        },
      });
    }
    return new Response(null, { status: 204 });
  });

  const me = await api.me();
  assert.equal(me.username, 'alice');
  assert.equal(me.panel, true);
  assert.equal(calls[0]!.method, 'GET');
  assert.equal(calls[0]!.url, '/admin/api/auth/me');

  const loggedIn = await api.login('alice', 'secret123');
  assert.equal(loggedIn.role, 'admin');
  assert.equal(calls[1]!.method, 'POST');
  assert.equal(calls[1]!.url, '/admin/api/auth/login');
  assert.equal(calls[1]!.body, JSON.stringify({ identifier: 'alice', password: 'secret123' }));

  await api.logout();
  assert.equal(calls[2]!.method, 'POST');
  assert.equal(calls[2]!.url, '/admin/api/auth/logout');

  await api.changePassword('old-password', 'new-password');
  assert.equal(calls[3]!.method, 'POST');
  assert.equal(calls[3]!.url, '/admin/api/auth/password');
  assert.equal(
    calls[3]!.body,
    JSON.stringify({ currentPassword: 'old-password', newPassword: 'new-password' }),
  );
});

test('api: listItems maps query params and returns meta with aggregates', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, () =>
    jsonResponse({
      data: [{ id: 1 }],
      meta: { limit: 25, offset: 50, aggregates: { count: 123 } },
    }),
  );

  const res = await api.listItems('posts', {
    filter: 'id > 5',
    select: ['id', 'title'],
    sort: [
      { column: 'title', direction: 'asc' },
      { column: 'id', direction: 'desc' },
    ],
    limit: 25,
    offset: 50,
    aggregates: ['count'],
  });

  assert.deepEqual(res.data, [{ id: 1 }]);
  assert.deepEqual(res.meta, { limit: 25, offset: 50, aggregates: { count: 123 } });
  assert.equal(
    calls[0]!.url,
    '/admin/api/items/posts?filter=id%20%3E%205&select=id%2Ctitle&sort=title%2C-id&limit=25&offset=50&aggregate=count',
  );

  await api.listItems('my table', { sort: '-name', select: 'a,b', aggregate: 'count' });
  assert.equal(
    calls[1]!.url,
    '/admin/api/items/my%20table?select=a%2Cb&sort=-name&aggregate=count',
  );
});

test('api: item CRUD methods and PK encoding', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, (call) => {
    if (call.method === 'DELETE') return new Response(null, { status: 204 });
    if (call.method === 'POST') return jsonResponse({ data: { id: 7 } }, 201);
    return jsonResponse({ data: { id: 1, name: 'x' } });
  });

  assert.deepEqual(await api.getItem('posts', 1), { id: 1, name: 'x' });
  assert.equal(calls[0]!.url, '/admin/api/items/posts/1');
  assert.equal(calls[0]!.method, 'GET');

  assert.deepEqual(await api.createItem('posts', { title: 'x' }), { id: 7 });
  assert.equal(calls[1]!.url, '/admin/api/items/posts');
  assert.equal(calls[1]!.method, 'POST');
  assert.equal(calls[1]!.body, JSON.stringify({ title: 'x' }));

  assert.deepEqual(await api.updateItem('posts', 'a b', { title: 'y' }), { id: 1, name: 'x' });
  assert.equal(calls[2]!.url, '/admin/api/items/posts/a%20b');
  assert.equal(calls[2]!.method, 'PATCH');

  await api.deleteItem('posts', 7);
  assert.equal(calls[3]!.url, '/admin/api/items/posts/7');
  assert.equal(calls[3]!.method, 'DELETE');

  assert.equal(pkPath(''), '~');
  assert.equal(pkPath('a b'), 'a%20b');
  assert.equal(pkPath(42), '42');
  assert.equal(rolePath(''), '~');
  assert.equal(rolePath('editor'), 'editor');
});

test('api: pkPath escapes empty, leading-tilde and dot values', () => {
  assert.equal(pkPath(''), '~');
  assert.equal(pkPath(null), '~');
  assert.equal(pkPath(undefined), '~');
  assert.equal(pkPath('~'), '~~');
  assert.equal(pkPath('~~'), '~~~');
  assert.equal(pkPath('~.'), '~~.');
  assert.equal(pkPath('~..'), '~~..');
  assert.equal(pkPath('.'), '~.');
  assert.equal(pkPath('..'), '~..');
  assert.equal(pkPath('a b'), 'a%20b');
  assert.equal(pkPath('one/two?'), 'one%2Ftwo%3F');
  assert.equal(pkPath('café'), 'caf%C3%A9');
  assert.equal(pkPath('~café'), '~~caf%C3%A9');
  assert.equal(pkPath(42), '42');
  // Internal tildes are safe because only one leading tilde is stripped.
  assert.equal(pkPath('a~b'), 'a~b');
});

test('api: listAllRoles paginates using server-clamped meta.limit', async (t) => {
  setBase(t, '/admin');
  const allRoles = [
    { name: 'admin', panel_access: 1, table_permissions: '{}', folder_permissions: '{}' },
    { name: 'editor', panel_access: 1, table_permissions: '{}', folder_permissions: '{}' },
    { name: 'viewer', panel_access: 1, table_permissions: '{}', folder_permissions: '{}' },
    { name: 'public', panel_access: 0, table_permissions: null, folder_permissions: null },
    { name: '', panel_access: 0, table_permissions: null, folder_permissions: null },
  ];
  const calls = mockFetch(t, (call) => {
    const url = new URL(call.url, 'http://localhost');
    const offset = Number(url.searchParams.get('offset') ?? '0');
    const limit = Number(url.searchParams.get('limit') ?? '200');
    assert.equal(url.searchParams.get('sort'), 'name');
    assert.equal(limit, 200);
    const page = allRoles.slice(offset, offset + 2);
    return jsonResponse({ data: page, meta: { limit: 2, offset } });
  });

  const roles = await listAllRoles();
  assert.deepEqual(
    roles.map((r) => r.name),
    ['admin', 'editor', 'viewer', 'public', ''],
  );
  assert.equal(roles[4]!.panel, false);
  assert.equal(calls.length, 3);
  assert.deepEqual(
    calls.map((c) => new URL(c.url, 'http://localhost').searchParams.get('offset')),
    ['0', '2', '4'],
  );
  assert.equal(
    calls[0]!.url,
    '/admin/api/items/_cms_roles?sort=name&limit=200&offset=0',
  );
  assert.deepEqual(await api.listAllRoles(), roles);
});

test('api: listAllUsers paginates with clamped limit and short final page', async (t) => {
  setBase(t, '/admin');
  const allUsers = [
    { username: 'alice', email: 'a@example.com', role: 'admin', created_at: '2026-01-01 00:00:00' },
    { username: 'bob', email: null, role: 'editor', created_at: '2026-01-02 00:00:00' },
    { username: 'carol', email: 'c@example.com', role: 'viewer', created_at: null },
  ];
  const calls = mockFetch(t, (call) => {
    const url = new URL(call.url, 'http://localhost');
    const offset = Number(url.searchParams.get('offset') ?? '0');
    assert.equal(url.searchParams.get('sort'), 'username');
    // Server clamps limit=200 to 2 for this test; final page is short (1 row).
    const page = allUsers.slice(offset, offset + 2);
    return jsonResponse({
      data: page,
      meta: { limit: 2, offset },
    });
  });

  const users = await listAllUsers();
  assert.deepEqual(users, [
    { username: 'alice', email: 'a@example.com', role: 'admin', createdAt: '2026-01-01 00:00:00' },
    { username: 'bob', email: null, role: 'editor', createdAt: '2026-01-02 00:00:00' },
    { username: 'carol', email: 'c@example.com', role: 'viewer', createdAt: '' },
  ]);
  // Page 1: effective limit 2, 2 rows -> continue. Page 2: short page (1 row)
  // -> stop without requesting a 3rd page.
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map((c) => new URL(c.url, 'http://localhost').searchParams.get('offset')),
    ['0', '2'],
  );
});

test('api: listAllRoles stops on an empty page', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, (call) =>
    jsonResponse({
      data: [],
      meta: { limit: 200, offset: Number(new URL(call.url, 'http://localhost').searchParams.get('offset') ?? '0') },
    }),
  );
  assert.deepEqual(await listAllRoles(), []);
  assert.equal(calls.length, 1);
});

test('api: listAllRoles caps runaway pagination safely', async (t) => {
  setBase(t, '/admin');
  let calls = 0;
  mockFetch(t, (call) => {
    calls += 1;
    const offset = Number(new URL(call.url, 'http://localhost').searchParams.get('offset') ?? '0');
    return jsonResponse({
      data: [
        { name: `r${offset}a`, panel_access: 1, table_permissions: '{}', folder_permissions: '{}' },
        { name: `r${offset}b`, panel_access: 1, table_permissions: '{}', folder_permissions: '{}' },
      ],
      meta: { limit: 2, offset },
    });
  });
  const capped = await listAllRoles();
  assert.equal(calls, 500);
  assert.equal(capped.length, 1000);
});

test('api: schema and DDL wrappers', async (t) => {
  setBase(t, '/admin');
  const schema = { name: 'posts', columns: [], primaryKey: [], indexes: [] };
  const calls = mockFetch(t, (call) => {
    if (call.url === '/admin/api/schema') return jsonResponse({ data: [schema] });
    if (call.method === 'DELETE' && call.url.endsWith('/tables/posts')) {
      return new Response(null, { status: 204 });
    }
    return jsonResponse({ data: schema });
  });

  assert.deepEqual(await api.schema(), [schema]);
  assert.equal(calls[0]!.url, '/admin/api/schema');

  await api.createTable({ name: 'posts', columns: [{ name: 'id', type: 'INTEGER' }] });
  assert.equal(calls[1]!.method, 'POST');
  assert.equal(calls[1]!.url, '/admin/api/tables');

  await api.dropTable('posts');
  assert.equal(calls[2]!.method, 'DELETE');
  assert.equal(calls[2]!.url, '/admin/api/tables/posts');

  await api.addColumn('posts', { name: 'title', type: 'TEXT' });
  assert.equal(calls[3]!.method, 'POST');
  assert.equal(calls[3]!.url, '/admin/api/tables/posts/columns');

  await api.dropColumn('posts', 'title');
  assert.equal(calls[4]!.method, 'DELETE');
  assert.equal(calls[4]!.url, '/admin/api/tables/posts/columns/title');

  await api.createIndex('posts', { name: 'idx_title', columns: ['title'], unique: true });
  assert.equal(calls[5]!.method, 'POST');
  assert.equal(calls[5]!.url, '/admin/api/tables/posts/indexes');

  await api.dropIndex('posts', 'idx title');
  assert.equal(calls[6]!.method, 'DELETE');
  assert.equal(calls[6]!.url, '/admin/api/tables/posts/indexes/idx%20title');
});

test('api: listFiles encodes directories and pagination params', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, (call) => {
    if (call.url.includes('/files/docs')) {
      return jsonResponse(
        {
          data: [
            {
              name: 'a.txt',
              key: 'docs/a.txt',
              isFolder: false,
              size: 3,
              uploaded: '2026-01-01T00:00:00Z',
            },
          ],
          meta: { cursor: 'next-cursor' },
        },
      );
    }
    return jsonResponse({ data: [], meta: { cursor: null } });
  });

  const root = await api.listFiles();
  assert.deepEqual(root, { entries: [], cursor: null });
  assert.equal(calls[0]!.url, '/admin/api/files');

  const listing = await api.listFiles('docs', {
    includeHidden: true,
    cursor: 'abc',
    limit: 200,
  });
  assert.equal(listing.entries.length, 1);
  assert.equal(listing.cursor, 'next-cursor');
  assert.equal(calls[1]!.url, '/admin/api/files/docs/?includeHidden=1&cursor=abc&limit=200');

  await api.listFiles('/docs/sub/');
  assert.equal(calls[2]!.url, '/admin/api/files/docs/sub/');

  await api.listFiles('my docs');
  assert.equal(calls[3]!.url, '/admin/api/files/my%20docs/');
});

test('api: headFile parses BlobMeta headers and returns null on 404', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, (call) => {
    if (call.url.includes('missing')) {
      return jsonResponse({ error: { code: 'NOT_FOUND', message: 'File not found' } }, 404);
    }
    return new Response(null, {
      status: 200,
      headers: {
        'content-type': 'image/png',
        'content-length': '42',
        etag: '"abc123"',
      },
    });
  });

  const meta = await api.headFile('docs/a b.png');
  assert.deepEqual(meta, {
    key: 'docs/a b.png',
    size: 42,
    etag: 'abc123',
    contentType: 'image/png',
  });
  assert.equal(calls[0]!.method, 'HEAD');
  assert.equal(calls[0]!.url, '/admin/api/files/docs/a%20b%2Epng');

  const missing = await api.headFile('missing.txt');
  assert.equal(missing, null);
});

test('api: downloadFile performs raw GET with optional Range', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, (call) => {
    if (call.url.includes('gone')) {
      return jsonResponse({ error: { code: 'NOT_FOUND', message: 'File not found' } }, 404);
    }
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: call.headers.has('range') ? 206 : 200,
      headers: { 'content-type': 'application/octet-stream' },
    });
  });

  const full = await api.downloadFile('docs/file.bin');
  assert.equal(full.status, 200);
  assert.deepEqual(new Uint8Array(await full.arrayBuffer()), new Uint8Array([1, 2, 3, 4]));
  assert.equal(calls[0]!.url, '/admin/api/files/docs/file%2Ebin');
  assert.equal(calls[0]!.method, 'GET');
  assert.equal(calls[0]!.headers.has('range'), false);

  const partial = await api.downloadFile('docs/file.bin', { range: { offset: 10, length: 5 } });
  assert.equal(partial.status, 206);
  assert.equal(calls[1]!.headers.get('range'), 'bytes=10-14');

  await assert.rejects(
    api.downloadFile('gone.txt'),
    (err: unknown) => expectApiError(err, 404, 'NOT_FOUND'),
  );
});

test('api: uploadFile sends conditional headers and content type', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, () =>
    jsonResponse({ data: { key: 'docs/new.txt', size: 5, etag: 'e1' } }),
  );

  const blob = new Blob(['hello'], { type: 'text/plain' });
  const meta = await api.uploadFile('docs/new.txt', blob, { ifNoneMatch: true });
  assert.deepEqual(meta, { key: 'docs/new.txt', size: 5, etag: 'e1' });
  assert.equal(calls[0]!.method, 'PUT');
  assert.equal(calls[0]!.url, '/admin/api/files/docs/new%2Etxt');
  assert.equal(calls[0]!.headers.get('if-none-match'), '*');
  assert.equal(calls[0]!.headers.get('content-type'), 'text/plain');
  assert.equal(calls[0]!.body, blob);

  const bytes = new Uint8Array([1, 2, 3]);
  await api.uploadFile('docs/b.bin', bytes, { ifMatch: 'abc123', contentType: 'application/x-test' });
  assert.equal(calls[1]!.headers.get('if-match'), '"abc123"');
  assert.equal(calls[1]!.headers.get('content-type'), 'application/x-test');
  assert.equal(calls[1]!.body, bytes);

  await api.uploadFile('docs/c.bin', bytes, { ifMatch: '"already"', ifNoneMatch: '*' });
  assert.equal(calls[2]!.headers.get('if-match'), '"already"');
  assert.equal(calls[2]!.headers.get('if-none-match'), '*');
  assert.equal(calls[2]!.headers.get('content-type'), 'application/octet-stream');

  await api.uploadFile('docs/d.bin', bytes, { ifMatch: '*' });
  assert.equal(calls[3]!.headers.get('if-match'), '*');

  assert.equal(formatIfMatch('abc'), '"abc"');
  assert.equal(formatIfMatch('"abc"'), '"abc"');
  assert.equal(formatIfMatch('*'), '*');
  assert.equal(formatIfMatch(' a b '), '"a b"');
});

test('api: uploadFile 412 surfaces ApiError', async (t) => {
  setBase(t, '/admin');
  mockFetch(t, () =>
    jsonResponse(
      { error: { code: 'PRECONDITION_FAILED', message: 'Precondition failed' } },
      412,
    ),
  );

  await assert.rejects(
    api.uploadFile('docs/a.txt', new Blob(['x']), { ifNoneMatch: true }),
    (err: unknown) => expectApiError(err, 412, 'PRECONDITION_FAILED', 'Precondition failed'),
  );
});

test('api: moveFile and deleteFile', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, (call) => {
    if (call.method === 'DELETE') return new Response(null, { status: 204 });
    return jsonResponse({ data: { key: 'docs/b.txt', size: 3, etag: 'x' } });
  });

  const moved = await api.moveFile('docs/a.txt', 'docs/b.txt');
  assert.equal(moved.key, 'docs/b.txt');
  assert.equal(calls[0]!.method, 'POST');
  assert.equal(calls[0]!.url, '/admin/api/files/move');
  assert.equal(
    calls[0]!.body,
    JSON.stringify({ from: 'docs/a.txt', to: 'docs/b.txt', overwrite: false }),
  );

  await api.moveFile('docs/a.txt', 'docs/b.txt', true);
  assert.equal(
    calls[1]!.body,
    JSON.stringify({ from: 'docs/a.txt', to: 'docs/b.txt', overwrite: true }),
  );

  await api.deleteFile('docs/a b.txt');
  assert.equal(calls[2]!.method, 'DELETE');
  assert.equal(calls[2]!.url, '/admin/api/files/docs/a%20b%2Etxt');
});

test('api: moveFolder posts folder batch requests and omits undefined options', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, (call) => {
    const body = JSON.parse(String(call.body)) as { overwrite?: boolean };
    if (body.overwrite === true) {
      return jsonResponse({
        data: {
          moved: [{ from: 'docs/a.txt', to: 'archive/docs/a.txt' }],
          failed: [],
          nextCursor: null,
        },
      });
    }
    return jsonResponse({
      data: {
        moved: [{ from: 'docs/.keep', to: 'archive/docs/.keep' }],
        failed: [
          {
            from: 'docs/b.txt',
            to: 'archive/docs/b.txt',
            code: 'FORBIDDEN',
            message: 'Cannot delete source',
          },
        ],
        nextCursor: 'cur-2',
      },
    });
  });

  const first = await api.moveFolder('docs/', 'archive/docs/');
  assert.deepEqual(first, {
    moved: [{ from: 'docs/.keep', to: 'archive/docs/.keep' }],
    failed: [
      {
        from: 'docs/b.txt',
        to: 'archive/docs/b.txt',
        code: 'FORBIDDEN',
        message: 'Cannot delete source',
      },
    ],
    nextCursor: 'cur-2',
  });
  assert.equal(calls[0]!.method, 'POST');
  assert.equal(calls[0]!.url, '/admin/api/files/move');
  assert.equal(calls[0]!.headers.get('content-type'), 'application/json');
  assert.equal(calls[0]!.body, JSON.stringify({ from: 'docs/', to: 'archive/docs/' }));

  const retried = await moveFolder('docs/', 'archive/docs/', {
    overwrite: true,
    cursor: 'cur-2',
    limit: 25,
  });
  assert.equal(retried.nextCursor, null);
  assert.equal(
    calls[1]!.body,
    JSON.stringify({
      from: 'docs/',
      to: 'archive/docs/',
      overwrite: true,
      cursor: 'cur-2',
      limit: 25,
    }),
  );
});

test('api: deleteKeys posts a keys batch and parses results', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, () =>
    jsonResponse({
      data: {
        deleted: ['docs/a.txt'],
        failed: [{ key: 'docs/b.txt', code: 'FORBIDDEN', message: 'Cannot delete' }],
        nextCursor: null,
      },
    }),
  );

  const result = await deleteKeys(['docs/a.txt', 'docs/b.txt']);
  assert.deepEqual(result, {
    deleted: ['docs/a.txt'],
    failed: [{ key: 'docs/b.txt', code: 'FORBIDDEN', message: 'Cannot delete' }],
    nextCursor: null,
  });
  assert.equal(calls[0]!.method, 'POST');
  assert.equal(calls[0]!.url, '/admin/api/files/delete');
  assert.equal(calls[0]!.headers.get('content-type'), 'application/json');
  assert.equal(calls[0]!.body, JSON.stringify({ keys: ['docs/a.txt', 'docs/b.txt'] }));

  await api.deleteKeys(['one.txt']);
  assert.equal(calls[1]!.body, JSON.stringify({ keys: ['one.txt'] }));
});

test('api: deletePrefix posts prefix requests with optional cursor/limit', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, () =>
    jsonResponse({
      data: {
        deleted: ['docs/a.txt'],
        failed: [],
        nextCursor: 'next-cursor',
      },
    }),
  );

  const first = await deletePrefix('docs/');
  assert.deepEqual(first, {
    deleted: ['docs/a.txt'],
    failed: [],
    nextCursor: 'next-cursor',
  });
  assert.equal(calls[0]!.method, 'POST');
  assert.equal(calls[0]!.url, '/admin/api/files/delete');
  assert.equal(calls[0]!.body, JSON.stringify({ prefix: 'docs/' }));

  const second = await api.deletePrefix('docs/', { cursor: 'next-cursor', limit: 50 });
  assert.equal(second.nextCursor, 'next-cursor');
  assert.equal(
    calls[1]!.body,
    JSON.stringify({ prefix: 'docs/', cursor: 'next-cursor', limit: 50 }),
  );
});

test('api: role convenience wrappers match system table columns', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, (call) => {
    if (call.method === 'GET') {
      return jsonResponse({
        data: [
          {
            name: 'editor',
            panel_access: 1,
            table_permissions: '{"*":["read"],"posts":["read","write"]}',
            folder_permissions: '{"media/":["read"]}',
          },
          {
            name: '',
            panel_access: 0,
            table_permissions: null,
            folder_permissions: null,
          },
        ],
        meta: { limit: 200, offset: 0 },
      });
    }
    if (call.method === 'DELETE') return new Response(null, { status: 204 });
    return jsonResponse({
      data: {
        name: 'editor',
        panel_access: 1,
        table_permissions: '{"posts":["read"]}',
        folder_permissions: '{}',
      },
    });
  });

  const roles = await api.listRoles();
  assert.equal(calls[0]!.url, '/admin/api/items/_cms_roles?sort=name&limit=200');
  assert.deepEqual(roles, [
    {
      name: 'editor',
      panel: true,
      tablePermissions: { '*': ['read'], posts: ['read', 'write'] },
      folderPermissions: { 'media/': ['read'] },
    },
    {
      name: '',
      panel: false,
      tablePermissions: {},
      folderPermissions: {},
    },
  ]);

  const created = await api.createRole({
    name: 'viewer',
    panel: true,
    tablePermissions: { posts: ['read'] },
    folderPermissions: { 'docs/': ['read'] },
  });
  assert.equal(calls[1]!.method, 'POST');
  assert.equal(calls[1]!.url, '/admin/api/items/_cms_roles');
  const createBody = JSON.parse(String(calls[1]!.body)) as Record<string, unknown>;
  assert.equal(createBody.name, 'viewer');
  assert.equal(createBody.panel_access, 1);
  assert.equal(typeof createBody.table_permissions, 'string');
  assert.equal(createBody.table_permissions, JSON.stringify({ posts: ['read'] }));
  assert.equal(createBody.folder_permissions, JSON.stringify({ 'docs/': ['read'] }));
  assert.equal(created.panel, true);

  await api.updateRole('', { panel: false, tablePermissions: { posts: ['read'] } });
  assert.equal(calls[2]!.method, 'PATCH');
  assert.equal(calls[2]!.url, '/admin/api/items/_cms_roles/~');
  const updateBody = JSON.parse(String(calls[2]!.body)) as Record<string, unknown>;
  assert.equal(updateBody.panel_access, 0);
  assert.equal(updateBody.table_permissions, JSON.stringify({ posts: ['read'] }));
  assert.equal(Object.hasOwn(updateBody, 'folder_permissions'), false);

  await api.deleteRole('');
  assert.equal(calls[3]!.method, 'DELETE');
  assert.equal(calls[3]!.url, '/admin/api/items/_cms_roles/~');
});

test('api: user convenience wrappers handle password and createdAt mapping', async (t) => {
  setBase(t, '/admin');
  const calls = mockFetch(t, (call) => {
    if (call.method === 'GET') {
      return jsonResponse({
        data: [
          { username: 'alice', email: 'alice@example.com', role: 'admin', created_at: '2026-01-02 03:04:05' },
          { username: 'bob', email: null, role: '', created_at: null },
        ],
        meta: { limit: 200, offset: 0 },
      });
    }
    if (call.method === 'DELETE') return new Response(null, { status: 204 });
    return jsonResponse({
      data: { username: 'alice', email: null, role: 'editor', created_at: '2026-01-02 03:04:05' },
    });
  });

  const users = await api.listUsers();
  assert.equal(calls[0]!.url, '/admin/api/items/_cms_users?sort=username&limit=200');
  assert.deepEqual(users, [
    { username: 'alice', email: 'alice@example.com', role: 'admin', createdAt: '2026-01-02 03:04:05' },
    { username: 'bob', email: null, role: '', createdAt: '' },
  ]);

  await api.createUser({ username: 'carol', email: 'c@example.com', role: 'editor', password: 'password1' });
  assert.equal(calls[1]!.method, 'POST');
  assert.equal(calls[1]!.url, '/admin/api/items/_cms_users');
  assert.deepEqual(JSON.parse(String(calls[1]!.body)), {
    username: 'carol',
    email: 'c@example.com',
    role: 'editor',
    password: 'password1',
  });

  await api.updateUser('alice', { email: null, role: 'editor', password: '' });
  assert.equal(calls[2]!.method, 'PATCH');
  assert.equal(calls[2]!.url, '/admin/api/items/_cms_users/alice');
  assert.deepEqual(JSON.parse(String(calls[2]!.body)), { email: null, role: 'editor' });

  await api.updateUser('alice', { password: 'newpass123' });
  assert.deepEqual(JSON.parse(String(calls[3]!.body)), { password: 'newpass123' });

  await api.deleteUser('bob');
  assert.equal(calls[4]!.method, 'DELETE');
  assert.equal(calls[4]!.url, '/admin/api/items/_cms_users/bob');
});
