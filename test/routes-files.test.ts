import test from 'node:test';
import assert from 'node:assert/strict';
import { createFileRoutes } from '../src/http/routes/files.ts';
import { createFileService } from '../src/files/service.ts';
import { createHookRegistry } from '../src/core/hooks.ts';
import { HttpError } from '../src/errors.ts';
import { createMemoryBlob, fullPermissions, makeCaller } from './helpers/index.ts';
import type { RequestContext, RouteDef } from '../src/http/router.ts';
import { matchRoute } from '../src/http/router.ts';
import type {
  BeforeCtx,
  BlobMeta,
  BlobObject,
  BlobStore,
  Caller,
  FileEntry,
  RolePermissions,
} from '../src/types.ts';

const encoder = new TextEncoder();

const adminCaller: Caller = makeCaller('admin', fullPermissions());

const anonymousCaller: Caller = {
  username: null,
  role: '',
  system: false,
  permissions: { tables: {}, folders: {} },
};

function userCaller(permissions: RolePermissions): Caller {
  return { username: 'alice', role: 'user', system: false, permissions };
}

function makeSetup(blob: BlobStore = createMemoryBlob()): {
  blob: BlobStore;
  routes: RouteDef[];
} {
  const files = createFileService({ blob });
  const routes = createFileRoutes({ files });
  return { blob, routes };
}

type CtxInput = {
  method: string;
  path?: string;
  key?: string;
  includeKeyParam?: boolean;
  query?: string;
  caller: Caller;
  headers?: Record<string, string>;
  body?: BodyInit | null;
};

function makeCtx(input: CtxInput): RequestContext {
  const path = input.path ?? '/files';
  const queryString = input.query ?? '';
  const url = new URL(`http://localhost${path}${queryString ? `?${queryString}` : ''}`);
  const init: RequestInit & { duplex?: string } = {
    method: input.method,
    headers: input.headers,
  };
  if (input.body !== undefined && input.method !== 'GET' && input.method !== 'HEAD') {
    init.body = input.body;
    if (input.body instanceof ReadableStream) init.duplex = 'half';
  }
  const request = new Request(url, init);
  const params: Record<string, string> = {};
  if (input.includeKeyParam) params.key = input.key ?? '';
  return {
    request,
    url,
    params,
    query: new URLSearchParams(queryString),
    caller: input.caller,
  };
}

function handler(
  routes: RouteDef[],
  method: RouteDef['method'],
  segments: string[],
): RouteDef['handler'] {
  const route = routes.find(
    (r) =>
      r.method === method &&
      r.segments.length === segments.length &&
      r.segments.every((segment, i) => segment === segments[i]),
  );
  assert.ok(route, `missing route ${method} ${segments.join('/')}`);
  return route.handler;
}

async function invoke(
  routes: RouteDef[],
  method: RouteDef['method'],
  segments: string[],
  input: Omit<CtxInput, 'method'>,
): Promise<Response> {
  return handler(routes, method, segments)(makeCtx({ ...input, method }));
}

function objectCtx(
  key: string,
  caller: Caller,
  extra: {
    headers?: Record<string, string>;
    body?: BodyInit | null;
    path?: string;
  } = {},
): Omit<CtxInput, 'method'> {
  return {
    path: extra.path ?? `/files/${key}`,
    key,
    includeKeyParam: true,
    caller,
    headers: extra.headers,
    body: extra.body,
  };
}

async function listRoot(
  routes: RouteDef[],
  caller: Caller,
  query = '',
): Promise<Response> {
  return invoke(routes, 'GET', ['files'], { path: '/files', query, caller });
}

async function listWildcard(
  routes: RouteDef[],
  key: string,
  caller: Caller,
  query = '',
): Promise<Response> {
  return invoke(routes, 'GET', ['files', '*'], {
    path: `/files/${key}`,
    key,
    includeKeyParam: true,
    query,
    caller,
  });
}

async function getObject(
  routes: RouteDef[],
  key: string,
  caller: Caller,
  headers?: Record<string, string>,
): Promise<Response> {
  return invoke(routes, 'GET', ['files', '*'], objectCtx(key, caller, { headers }));
}

async function putText(
  blob: BlobStore,
  key: string,
  text: string,
  contentType?: string,
): Promise<BlobMeta> {
  return blob.put(
    key,
    encoder.encode(text),
    contentType === undefined ? undefined : { contentType },
  );
}

async function expectHttpError(
  p: Promise<unknown>,
  status: number,
  code: string,
): Promise<HttpError> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof HttpError, `expected HttpError, got ${String(err)}`);
    assert.equal(err.status, status);
    assert.equal(err.code, code);
    return err;
  }
  assert.fail('expected promise to reject');
}

async function expectErrorEnvelope(
  res: Response,
  status: number,
  code: string,
  message?: string,
): Promise<void> {
  assert.equal(res.status, status);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = (await res.json()) as { error: { code: string; message: string } };
  assert.equal(body.error.code, code);
  if (message !== undefined) assert.equal(body.error.message, message);
}

function summary(entries: FileEntry[]): Array<{
  name: string;
  key: string;
  isFolder: boolean;
}> {
  return entries.map((entry) => ({
    name: entry.name,
    key: entry.key,
    isFolder: entry.isFolder,
  }));
}

function streamOfChunks(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

test('createFileRoutes registers root GET and wildcard file routes', () => {
  const { routes } = makeSetup();
  assert.deepEqual(
    routes.map((route) => ({ method: route.method, segments: route.segments })),
    [
      { method: 'GET', segments: ['files'] },
      { method: 'GET', segments: ['files', '*'] },
      { method: 'HEAD', segments: ['files', '*'] },
      { method: 'PUT', segments: ['files', '*'] },
      { method: 'DELETE', segments: ['files', '*'] },
      { method: 'POST', segments: ['files', 'move'] },
      { method: 'POST', segments: ['files', 'delete'] },
    ],
  );
});

test('directory listing root via [files] and wildcard key "" or "media/": envelope, folders first sorted, files sorted', async () => {
  const { blob, routes } = makeSetup();
  await putText(blob, 'alpha/x.txt', 'x', 'text/plain');
  await putText(blob, 'media/a.txt', 'a', 'text/plain');
  await putText(blob, 'media/b.txt', 'b', 'text/plain');
  await putText(blob, 'media/sub/c.txt', 'c', 'text/plain');
  await putText(blob, 'root.txt', 'root', 'text/plain');
  await putText(blob, 'z.txt', 'z', 'text/plain');

  const responses = [
    await listRoot(routes, adminCaller),
    await listWildcard(routes, '', adminCaller),
  ];
  for (const res of responses) {
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = (await res.json()) as {
      data: FileEntry[];
      meta: { cursor: string | null };
    };
    assert.deepEqual(body.meta, { cursor: null });
    assert.deepEqual(summary(body.data), [
      { name: 'alpha', key: 'alpha/', isFolder: true },
      { name: 'media', key: 'media/', isFolder: true },
      { name: 'root.txt', key: 'root.txt', isFolder: false },
      { name: 'z.txt', key: 'z.txt', isFolder: false },
    ]);
    const rootFile = body.data[2]!;
    assert.equal(rootFile.size, 4);
    assert.equal(rootFile.contentType, 'text/plain');
    assert.ok(rootFile.etag);
    assert.ok(rootFile.uploaded);
    assert.equal(body.data[0]!.size, undefined);
  }

  const mediaRes = await listWildcard(routes, 'media/', adminCaller);
  assert.equal(mediaRes.status, 200);
  const mediaBody = (await mediaRes.json()) as {
    data: FileEntry[];
    meta: { cursor: string | null };
  };
  assert.deepEqual(mediaBody.meta, { cursor: null });
  assert.deepEqual(summary(mediaBody.data), [
    { name: 'sub', key: 'media/sub/', isFolder: true },
    { name: 'a.txt', key: 'media/a.txt', isFolder: false },
    { name: 'b.txt', key: 'media/b.txt', isFolder: false },
  ]);
});

test('directory listing limit/cursor pass-through, unknown params ignored, invalid limit 400', async () => {
  const base = createMemoryBlob();
  const listCalls: Array<{
    prefix?: string;
    cursor?: string;
    delimiter?: string;
    limit?: number;
  }> = [];
  const blob: BlobStore = {
    head: (key) => base.head(key),
    get: (key, opts) => base.get(key, opts),
    put: (key, body, meta) => base.put(key, body, meta),
    delete: (key) => base.delete(key),
    list: (opts) => {
      listCalls.push({ ...opts });
      return base.list(opts);
    },
  };
  const { routes } = makeSetup(blob);
  await putText(base, 'media/a.txt', 'a', 'text/plain');
  await putText(base, 'z.txt', 'z', 'text/plain');

  const first = await listRoot(routes, adminCaller, 'limit=1');
  assert.equal(first.status, 200);
  const firstBody = (await first.json()) as {
    data: FileEntry[];
    meta: { cursor: string | null };
  };
  assert.deepEqual(summary(firstBody.data), [
    { name: 'media', key: 'media/', isFolder: true },
  ]);
  assert.ok(typeof firstBody.meta.cursor === 'string' && firstBody.meta.cursor.length > 0);
  assert.equal(listCalls.length, 1);
  assert.deepEqual(listCalls[0], {
    prefix: '',
    cursor: undefined,
    delimiter: '/',
    limit: 1,
  });

  const second = await listRoot(
    routes,
    adminCaller,
    `limit=1&cursor=${encodeURIComponent(firstBody.meta.cursor)}`,
  );
  assert.equal(second.status, 200);
  const secondBody = (await second.json()) as {
    data: FileEntry[];
    meta: { cursor: string | null };
  };
  assert.deepEqual(summary(secondBody.data), [
    { name: 'z.txt', key: 'z.txt', isFolder: false },
  ]);
  assert.equal(secondBody.meta.cursor, null);
  assert.equal(listCalls.length, 2);
  assert.equal(listCalls[1]!.cursor, firstBody.meta.cursor);
  assert.equal(listCalls[1]!.limit, 1);

  const unknown = await listRoot(routes, adminCaller, 'limit=2&foo=bar');
  assert.equal(unknown.status, 200);
  assert.equal(listCalls[listCalls.length - 1]!.limit, 2);
  assert.equal(listCalls[listCalls.length - 1]!.delimiter, '/');

  const empty = await listRoot(routes, adminCaller, 'limit=&cursor=');
  assert.equal(empty.status, 200);
  assert.equal(listCalls[listCalls.length - 1]!.limit, 200);
  assert.equal(listCalls[listCalls.length - 1]!.cursor, undefined);

  const callsBeforeInvalid = listCalls.length;
  for (const invalid of ['abc', '0', '-1', '1.5', ' 2', '2 ']) {
    await expectHttpError(
      listRoot(routes, adminCaller, `limit=${encodeURIComponent(invalid)}`),
      400,
      'VALIDATION',
    );
  }
  assert.equal(listCalls.length, callsBeforeInvalid);
});

test('directory listing rejects malformed directory prefixes with VALIDATION', async () => {
  const { routes } = makeSetup();
  await expectHttpError(listWildcard(routes, '../', adminCaller), 400, 'VALIDATION');
  await expectHttpError(listWildcard(routes, 'media//sub/', adminCaller), 400, 'VALIDATION');
});

test('GET object streams body with Content-Type/Content-Length/quoted ETag and Accept-Ranges', async () => {
  const { blob, routes } = makeSetup();
  const meta = await putText(blob, 'docs/hello.txt', 'hello world', 'text/plain');
  await blob.put('docs/raw.bin', new Uint8Array([0, 1, 2, 255]));

  const res = await getObject(routes, 'docs/hello.txt', adminCaller);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/plain');
  assert.equal(res.headers.get('content-length'), '11');
  assert.equal(res.headers.get('etag'), `"${meta.etag}"`);
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('cache-control'), null);
  assert.equal(await res.text(), 'hello world');

  const rawRes = await getObject(routes, 'docs/raw.bin', adminCaller);
  assert.equal(rawRes.status, 200);
  assert.equal(rawRes.headers.get('content-type'), 'application/octet-stream');
  assert.equal(rawRes.headers.get('content-length'), '4');
  assert.equal(rawRes.headers.get('accept-ranges'), 'bytes');
  assert.equal(rawRes.headers.get('cache-control'), null);
  assert.deepEqual(new Uint8Array(await rawRes.arrayBuffer()), new Uint8Array([0, 1, 2, 255]));
});

test('If-None-Match: quoted/unquoted/list/wildcard tokens -> 304 and body cancelled; non-match/weak-only -> 200', async () => {
  const base = createMemoryBlob();
  let cancelled = false;
  const blob: BlobStore = {
    head: (key) => base.head(key),
    get: async (key, opts) => {
      const object = await base.get(key, opts);
      if (object === null) return null;
      const reader = object.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          controller.enqueue(value);
        },
        async cancel() {
          cancelled = true;
          await reader.cancel();
        },
      });
      return { ...object, body };
    },
    put: (key, body, meta) => base.put(key, body, meta),
    delete: (key) => base.delete(key),
    list: (opts) => base.list(opts),
  };
  const { routes } = makeSetup(blob);
  const meta = await putText(base, 'a.txt', 'abcdef', 'text/plain');
  const etag = meta.etag;
  assert.ok(etag);

  const notModifiedValues = [
    `"${etag}"`,
    etag,
    `"other", W/"x", ${etag}`,
    '*',
    `  "nope" , ${etag}  `,
  ];
  for (const value of notModifiedValues) {
    cancelled = false;
    const res = await getObject(routes, 'a.txt', adminCaller, {
      'if-none-match': value,
    });
    assert.equal(res.status, 304, `expected 304 for ${value}`);
    assert.equal(res.headers.get('etag'), `"${etag}"`);
    assert.equal(res.headers.get('cache-control'), null);
    assert.equal(await res.text(), '');
    assert.equal(cancelled, true, 'body stream should be cancelled on 304');
  }

  const nonMatchValues = ['"different"', `W/"${etag}"`];
  for (const value of nonMatchValues) {
    cancelled = false;
    const res = await getObject(routes, 'a.txt', adminCaller, {
      'if-none-match': value,
    });
    assert.equal(res.status, 200, `expected 200 for ${value}`);
    assert.equal(await res.text(), 'abcdef');
    assert.equal(cancelled, false);
  }
});

test('If-None-Match: * matches existing objects without ETag; non-star tokens need an ETag', async () => {
  const base = createMemoryBlob();
  const blob: BlobStore = {
    head: async (key) => {
      const meta = await base.head(key);
      if (meta === null) return null;
      const copy: BlobMeta = { key: meta.key, size: meta.size };
      if (meta.uploaded !== undefined) copy.uploaded = meta.uploaded;
      if (meta.contentType !== undefined) copy.contentType = meta.contentType;
      if (meta.custom !== undefined) copy.custom = meta.custom;
      return copy;
    },
    get: async (key, opts) => {
      const object = await base.get(key, opts);
      if (object === null) return null;
      const copy: BlobObject = { key: object.key, size: object.size, body: object.body };
      if (object.uploaded !== undefined) copy.uploaded = object.uploaded;
      if (object.contentType !== undefined) copy.contentType = object.contentType;
      return copy;
    },
    put: (key, body, meta) => base.put(key, body, meta),
    delete: (key) => base.delete(key),
    list: (opts) => base.list(opts),
  };
  const { routes } = makeSetup(blob);
  await putText(base, 'no-etag.txt', 'abcdef', 'text/plain');

  for (const value of ['*', '  *  ', 'W/"x", *']) {
    const res = await getObject(routes, 'no-etag.txt', adminCaller, {
      'if-none-match': value,
    });
    assert.equal(res.status, 304, `expected 304 for ${value}`);
    assert.equal(res.headers.get('etag'), null);
    assert.equal(res.headers.get('cache-control'), null);
    assert.equal(await res.text(), '');
  }

  for (const range of ['bytes=0-1', 'bytes=abc']) {
    const res = await getObject(routes, 'no-etag.txt', adminCaller, {
      range,
      'if-none-match': '*',
    });
    assert.equal(res.status, 304, `expected 304 for range ${range}`);
    assert.equal(res.headers.get('etag'), null);
    assert.equal(res.headers.get('content-range'), null);
    assert.equal(res.headers.get('cache-control'), null);
    assert.equal(await res.text(), '');
  }

  for (const value of ['"x"', 'W/"x"', '"x", "y"', 'W/"x", "y"']) {
    const res = await getObject(routes, 'no-etag.txt', adminCaller, {
      'if-none-match': value,
    });
    assert.equal(res.status, 200, `expected 200 for ${value}`);
    assert.equal(res.headers.get('etag'), null);
    assert.equal(await res.text(), 'abcdef');
  }

  const ranged = await getObject(routes, 'no-etag.txt', adminCaller, {
    range: 'bytes=0-1',
    'if-none-match': '"x"',
  });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('etag'), null);
  assert.equal(await ranged.text(), 'ab');
});

test('single Range requests: 206 with Content-Range/Content-Length/body (closed, open-ended, clamped, whitespace)', async () => {
  const { blob, routes } = makeSetup();
  const meta = await putText(blob, 'data.bin', '0123456789', 'text/plain');
  const etag = meta.etag;
  assert.ok(etag);

  const cases: Array<{
    range: string;
    text: string;
    contentRange: string;
    length: string;
  }> = [
    { range: 'bytes=2-5', text: '2345', contentRange: 'bytes 2-5/10', length: '4' },
    { range: 'bytes=5-', text: '56789', contentRange: 'bytes 5-9/10', length: '5' },
    { range: 'bytes=7-999', text: '789', contentRange: 'bytes 7-9/10', length: '3' },
    { range: 'bytes=0-0', text: '0', contentRange: 'bytes 0-0/10', length: '1' },
    { range: 'bytes=9-', text: '9', contentRange: 'bytes 9-9/10', length: '1' },
    { range: ' bytes=3-4 ', text: '34', contentRange: 'bytes 3-4/10', length: '2' },
  ];
  for (const c of cases) {
    const res = await getObject(routes, 'data.bin', adminCaller, {
      range: c.range,
    });
    assert.equal(res.status, 206, `status for ${c.range}`);
    assert.equal(res.headers.get('content-type'), 'text/plain');
    assert.equal(res.headers.get('content-length'), c.length);
    assert.equal(res.headers.get('content-range'), c.contentRange);
    assert.equal(res.headers.get('etag'), `"${etag}"`);
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(res.headers.get('cache-control'), null);
    assert.equal(await res.text(), c.text);
  }

  const nonMatching = await getObject(routes, 'data.bin', adminCaller, {
    range: 'bytes=2-5',
    'if-none-match': '"different"',
  });
  assert.equal(nonMatching.status, 206);
  assert.equal(nonMatching.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(await nonMatching.text(), '2345');
});

test('If-None-Match is evaluated before Range: matching ETag + Range/malformed Range -> 304', async () => {
  const { blob, routes } = makeSetup();
  const meta = await putText(blob, 'data.bin', '0123456789', 'text/plain');
  const etag = meta.etag;
  assert.ok(etag);

  for (const range of ['bytes=0-1', 'bytes=abc', 'bytes=99-']) {
    const res = await getObject(routes, 'data.bin', adminCaller, {
      range,
      'if-none-match': `"${etag}"`,
    });
    assert.equal(res.status, 304, `range ${range}`);
    assert.equal(res.headers.get('etag'), `"${etag}"`);
    assert.equal(res.headers.get('cache-control'), null);
    assert.equal(await res.text(), '');
  }
});

test('unsatisfiable/malformed/multiple/unsupported ranges -> 416 JSON envelope with Content-Range bytes */size', async () => {
  const { blob, routes } = makeSetup();
  await putText(blob, 'data.bin', '0123456789', 'text/plain');
  await putText(blob, 'empty.bin', '', 'text/plain');

  const invalidRanges = [
    'bytes=10-',
    'bytes=10-12',
    'bytes=99-100',
    'bytes=5-4',
    'bytes=abc',
    'bytes=0-1,3-4',
    'bytes=-5',
    'items=0-1',
    'bytes=',
    'bytes=1-2-3',
  ];
  for (const range of invalidRanges) {
    const res = await getObject(routes, 'data.bin', adminCaller, { range });
    assert.equal(res.status, 416, `status for ${range}`);
    assert.equal(res.headers.get('content-range'), 'bytes */10');
    await expectErrorEnvelope(res, 416, 'VALIDATION', 'invalid range');
  }

  const emptyRes = await getObject(routes, 'empty.bin', adminCaller, {
    range: 'bytes=0-',
  });
  assert.equal(emptyRes.status, 416);
  assert.equal(emptyRes.headers.get('content-range'), 'bytes */0');
  await expectErrorEnvelope(emptyRes, 416, 'VALIDATION', 'invalid range');

  await expectHttpError(
    getObject(routes, 'missing.bin', adminCaller, { range: 'bytes=0-1' }),
    404,
    'NOT_FOUND',
  );
});

test('HEAD returns 200 headers with full size, ignores Range, null body; missing -> 404', async () => {
  const { blob, routes } = makeSetup();
  const meta = await putText(blob, 'data.bin', '0123456789', 'text/plain');
  const etag = meta.etag;
  assert.ok(etag);

  const res = await invoke(
    routes,
    'HEAD',
    ['files', '*'],
    objectCtx('data.bin', adminCaller),
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/plain');
  assert.equal(res.headers.get('content-length'), '10');
  assert.equal(res.headers.get('etag'), `"${etag}"`);
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('cache-control'), null);
  assert.equal(await res.text(), '');

  const rangedHead = await invoke(
    routes,
    'HEAD',
    ['files', '*'],
    objectCtx('data.bin', adminCaller, { headers: { range: 'bytes=2-5' } }),
  );
  assert.equal(rangedHead.status, 200);
  assert.equal(rangedHead.headers.get('content-length'), '10');
  assert.equal(rangedHead.headers.get('content-range'), null);
  assert.equal(await rangedHead.text(), '');

  await expectHttpError(
    invoke(routes, 'HEAD', ['files', '*'], objectCtx('missing.bin', adminCaller)),
    404,
    'NOT_FOUND',
  );
  await expectHttpError(
    invoke(routes, 'HEAD', ['files', '*'], objectCtx('dir/', adminCaller)),
    400,
    'VALIDATION',
  );
});

test('GET missing -> 404; directory vs object detection uses empty key and trailing slash', async () => {
  const { blob, routes } = makeSetup();
  await expectHttpError(getObject(routes, 'missing.txt', adminCaller), 404, 'NOT_FOUND');

  await putText(blob, 'dir', 'i am object', 'text/plain');
  await putText(blob, 'dir/child.txt', 'child', 'text/plain');

  const objectRes = await getObject(routes, 'dir', adminCaller);
  assert.equal(objectRes.status, 200);
  assert.equal(objectRes.headers.get('content-type'), 'text/plain');
  assert.equal(await objectRes.text(), 'i am object');

  const dirRes = await listWildcard(routes, 'dir/', adminCaller);
  assert.equal(dirRes.status, 200);
  const dirBody = (await dirRes.json()) as {
    data: FileEntry[];
    meta: { cursor: string | null };
  };
  assert.deepEqual(dirBody.meta, { cursor: null });
  assert.deepEqual(summary(dirBody.data), [
    { name: 'child.txt', key: 'dir/child.txt', isFolder: false },
  ]);

  const rootBody = (await (await listWildcard(routes, '', adminCaller)).json()) as {
    data: FileEntry[];
    meta: { cursor: string | null };
  };
  assert.deepEqual(summary(rootBody.data), [
    { name: 'dir', key: 'dir/', isFolder: true },
    { name: 'dir', key: 'dir', isFolder: false },
  ]);
});

test('PUT streams body + Content-Type -> 200 BlobMeta and stores readable object; missing content-type/body handled', async () => {
  const { blob, routes } = makeSetup();

  const putRes = await invoke(
    routes,
    'PUT',
    ['files', '*'],
    objectCtx('uploads/hello.txt', adminCaller, {
      headers: { 'content-type': 'text/plain' },
      body: streamOfChunks(['hel', 'lo, ', 'world']),
    }),
  );
  assert.equal(putRes.status, 200);
  assert.equal(putRes.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(putRes.headers.get('cache-control'), 'no-store');
  const putBody = (await putRes.json()) as { data: BlobMeta; meta?: unknown };
  assert.equal(putBody.meta, undefined);
  assert.equal(putBody.data.key, 'uploads/hello.txt');
  assert.equal(putBody.data.size, 12);
  assert.equal(putBody.data.contentType, 'text/plain');
  assert.ok(putBody.data.etag);
  assert.ok(putBody.data.uploaded);

  const getRes = await getObject(routes, 'uploads/hello.txt', adminCaller);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get('content-type'), 'text/plain');
  assert.equal(getRes.headers.get('content-length'), '12');
  assert.equal(getRes.headers.get('etag'), `"${putBody.data.etag}"`);
  assert.equal(await getRes.text(), 'hello, world');

  const noTypeRes = await invoke(
    routes,
    'PUT',
    ['files', '*'],
    objectCtx('uploads/no-type.bin', adminCaller, { body: encoder.encode('abc') }),
  );
  assert.equal(noTypeRes.status, 200);
  const noTypeBody = (await noTypeRes.json()) as { data: BlobMeta };
  assert.equal(noTypeBody.data.size, 3);
  assert.equal(noTypeBody.data.contentType, undefined);
  const noTypeGet = await getObject(routes, 'uploads/no-type.bin', adminCaller);
  assert.equal(noTypeGet.headers.get('content-type'), 'application/octet-stream');
  assert.equal(await noTypeGet.text(), 'abc');

  const emptyRes = await invoke(
    routes,
    'PUT',
    ['files', '*'],
    objectCtx('uploads/empty.bin', adminCaller, {
      headers: { 'content-type': 'application/octet-stream' },
    }),
  );
  assert.equal(emptyRes.status, 200);
  const emptyBody = (await emptyRes.json()) as { data: BlobMeta };
  assert.equal(emptyBody.data.size, 0);
  const emptyGet = await getObject(routes, 'uploads/empty.bin', adminCaller);
  assert.equal(emptyGet.status, 200);
  assert.equal(emptyGet.headers.get('content-length'), '0');
  assert.equal(await emptyGet.text(), '');
  assert.equal(await blob.head('uploads/empty.bin') !== null, true);
});

test('PUT invalid paths (trailing slash, empty key, traversal) -> 400 VALIDATION', async () => {
  const { routes } = makeSetup();
  for (const key of ['uploads/', '', '../escape.txt', 'a//b.txt']) {
    await expectHttpError(
      invoke(
        routes,
        'PUT',
        ['files', '*'],
        objectCtx(key, adminCaller, { body: 'x' }),
      ),
      400,
      'VALIDATION',
    );
  }
});

test('DELETE returns 204 then 404; missing key 404; trailing slash 400', async () => {
  const { blob, routes } = makeSetup();
  await putText(blob, 'trash/a.txt', 'bye', 'text/plain');

  const res = await invoke(
    routes,
    'DELETE',
    ['files', '*'],
    objectCtx('trash/a.txt', adminCaller),
  );
  assert.equal(res.status, 204);
  assert.equal(await res.text(), '');
  assert.equal(await blob.head('trash/a.txt'), null);
  await expectHttpError(getObject(routes, 'trash/a.txt', adminCaller), 404, 'NOT_FOUND');

  await expectHttpError(
    invoke(routes, 'DELETE', ['files', '*'], objectCtx('trash/a.txt', adminCaller)),
    404,
    'NOT_FOUND',
  );
  await expectHttpError(
    invoke(routes, 'DELETE', ['files', '*'], objectCtx('never.txt', adminCaller)),
    404,
    'NOT_FOUND',
  );
  await expectHttpError(
    invoke(routes, 'DELETE', ['files', '*'], objectCtx('trash/', adminCaller)),
    400,
    'VALIDATION',
  );
});

test('permission denials from FileService propagate as HttpError 401 anonymous vs 403 authenticated', async () => {
  const { blob, routes } = makeSetup();
  await putText(blob, 'media/a.txt', 'a', 'text/plain');

  const anonCases: Array<Promise<unknown>> = [
    listRoot(routes, anonymousCaller),
    listWildcard(routes, 'media/', anonymousCaller),
    getObject(routes, 'media/a.txt', anonymousCaller),
    invoke(routes, 'HEAD', ['files', '*'], objectCtx('media/a.txt', anonymousCaller)),
    invoke(routes, 'PUT', ['files', '*'], objectCtx('media/a.txt', anonymousCaller, { body: 'x' })),
    invoke(routes, 'DELETE', ['files', '*'], objectCtx('media/a.txt', anonymousCaller)),
  ];
  for (const p of anonCases) {
    await expectHttpError(p, 401, 'UNAUTHENTICATED');
  }

  const authed = userCaller({ tables: {}, folders: {} });
  const authedCases: Array<Promise<unknown>> = [
    listRoot(routes, authed),
    listWildcard(routes, 'media/', authed),
    getObject(routes, 'media/a.txt', authed),
    invoke(routes, 'HEAD', ['files', '*'], objectCtx('media/a.txt', authed)),
    invoke(routes, 'PUT', ['files', '*'], objectCtx('media/a.txt', authed, { body: 'x' })),
    invoke(routes, 'DELETE', ['files', '*'], objectCtx('media/a.txt', authed)),
  ];
  for (const p of authedCases) {
    await expectHttpError(p, 403, 'FORBIDDEN');
  }
});

test('custom folder permissions restrict list/read/write/delete per prefix', async () => {
  const { blob, routes } = makeSetup();
  await putText(blob, 'media/a.txt', 'a', 'text/plain');
  await putText(blob, 'public/p.txt', 'p', 'text/plain');
  const caller = userCaller({ tables: {}, folders: { 'media/': ['read'] } });

  const mediaRes = await listWildcard(routes, 'media/', caller);
  assert.equal(mediaRes.status, 200);
  const mediaBody = (await mediaRes.json()) as { data: FileEntry[] };
  assert.deepEqual(summary(mediaBody.data), [
    { name: 'a.txt', key: 'media/a.txt', isFolder: false },
  ]);

  const readRes = await getObject(routes, 'media/a.txt', caller);
  assert.equal(readRes.status, 200);
  assert.equal(await readRes.text(), 'a');

  const rootRes = await listRoot(routes, caller);
  assert.equal(rootRes.status, 200);
  const rootBody = (await rootRes.json()) as { data: FileEntry[] };
  assert.deepEqual(summary(rootBody.data), [
    { name: 'media', key: 'media/', isFolder: true },
  ]);

  await expectHttpError(getObject(routes, 'public/p.txt', caller), 403, 'FORBIDDEN');
  await expectHttpError(
    invoke(routes, 'HEAD', ['files', '*'], objectCtx('public/p.txt', caller)),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    invoke(routes, 'PUT', ['files', '*'], objectCtx('media/a.txt', caller, { body: 'x' })),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    invoke(routes, 'DELETE', ['files', '*'], objectCtx('media/a.txt', caller)),
    403,
    'FORBIDDEN',
  );
});

test('callCtx passes caller and request to FileService hooks', async () => {
  const blob = createMemoryBlob();
  const calls: BeforeCtx<'files.read'>[] = [];
  const files = createFileService({
    blob,
    hooks: createHookRegistry({
      user: [
        {
          event: 'files.read',
          before: (hookCtx) => {
            calls.push(hookCtx);
          },
        },
      ],
    }),
  });
  const routes = createFileRoutes({ files });
  await putText(blob, 'hook/a.txt', 'x', 'text/plain');

  const ctx = makeCtx({
    method: 'GET',
    path: '/files/hook/a.txt',
    ...objectCtx('hook/a.txt', adminCaller),
  });
  const res = await handler(routes, 'GET', ['files', '*'])(ctx);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'x');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.event, 'files.read');
  assert.equal(calls[0]!.input.kind, 'get');
  assert.equal(calls[0]!.input.key, 'hook/a.txt');
  assert.equal(calls[0]!.caller, adminCaller);
  assert.equal(calls[0]!.request, ctx.request);
});

async function postMove(
  routes: RouteDef[],
  payload: BodyInit | null,
  caller: Caller,
): Promise<Response> {
  return invoke(routes, 'POST', ['files', 'move'], {
    path: '/files/move',
    caller,
    headers: { 'content-type': 'application/json' },
    body: payload,
  });
}

async function putObject(
  routes: RouteDef[],
  key: string,
  caller: Caller,
  opts: { headers?: Record<string, string>; body?: BodyInit | null } = {},
): Promise<Response> {
  return invoke(routes, 'PUT', ['files', '*'], objectCtx(key, caller, opts));
}

test('list routes parse includeHidden=1 exactly and hide dotfiles by default', async () => {
  const { blob, routes } = makeSetup();
  await putText(blob, '.keep', '');
  await putText(blob, 'a.txt', 'a', 'text/plain');
  await putText(blob, 'docs/.keep', '');
  await putText(blob, 'docs/b.txt', 'b', 'text/plain');

  const keysOf = async (res: Response): Promise<string[]> => {
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data: FileEntry[] };
    return body.data.map((entry) => entry.key);
  };

  assert.deepEqual(await keysOf(await listRoot(routes, adminCaller)), ['docs/', 'a.txt']);
  assert.deepEqual(await keysOf(await listRoot(routes, adminCaller, 'includeHidden=1')), [
    'docs/',
    '.keep',
    'a.txt',
  ]);
  for (const query of [
    'includeHidden=true',
    'includeHidden=0',
    'includeHidden=',
    'includeHidden=yes',
    'includeHidden=2',
  ]) {
    assert.deepEqual(
      await keysOf(await listRoot(routes, adminCaller, query)),
      ['docs/', 'a.txt'],
      `query ${query}`,
    );
  }
  assert.deepEqual(
    await keysOf(await listRoot(routes, adminCaller, 'unknown=1&includeHidden=1')),
    ['docs/', '.keep', 'a.txt'],
  );

  assert.deepEqual(await keysOf(await listWildcard(routes, 'docs/', adminCaller)), [
    'docs/b.txt',
  ]);
  assert.deepEqual(
    await keysOf(await listWildcard(routes, 'docs/', adminCaller, 'includeHidden=1')),
    ['docs/.keep', 'docs/b.txt'],
  );
  assert.deepEqual(
    await keysOf(await listWildcard(routes, '', adminCaller, 'includeHidden=1')),
    ['docs/', '.keep', 'a.txt'],
  );

  // Direct object access to dotfile keys is unaffected.
  const direct = await getObject(routes, '.keep', adminCaller);
  assert.equal(direct.status, 200);
  assert.equal(await direct.text(), '');
});

test('POST /files/move moves a file: 200 BlobMeta, source removed, destination written', async () => {
  const { blob, routes } = makeSetup();
  await putText(blob, 'src/a.txt', 'hello', 'text/plain');

  const res = await postMove(
    routes,
    JSON.stringify({ from: '/src/a.txt', to: 'dest/b.txt' }),
    adminCaller,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  const body = (await res.json()) as { data: BlobMeta; meta?: unknown };
  assert.equal(body.meta, undefined);
  assert.equal(body.data.key, 'dest/b.txt');
  assert.equal(body.data.size, 5);
  assert.equal(body.data.contentType, 'text/plain');
  assert.ok(body.data.etag);
  assert.equal(await blob.head('src/a.txt'), null);

  const dest = await getObject(routes, 'dest/b.txt', adminCaller);
  assert.equal(dest.status, 200);
  assert.equal(await dest.text(), 'hello');
});

test('POST /files/move destination conflict 409 unless overwrite true', async () => {
  const { blob, routes } = makeSetup();
  await putText(blob, 'src.txt', 'source', 'text/plain');
  await putText(blob, 'dest.txt', 'old', 'text/custom');

  await expectHttpError(
    postMove(routes, JSON.stringify({ from: 'src.txt', to: 'dest.txt' }), adminCaller),
    409,
    'CONFLICT',
  );
  await expectHttpError(
    postMove(
      routes,
      JSON.stringify({ from: 'src.txt', to: 'dest.txt', overwrite: false }),
      adminCaller,
    ),
    409,
    'CONFLICT',
  );
  const srcStill = await blob.get('src.txt');
  assert.ok(srcStill);
  assert.equal(await new Response(srcStill.body).text(), 'source');
  const destStill = await blob.get('dest.txt');
  assert.ok(destStill);
  assert.equal(await new Response(destStill.body).text(), 'old');

  const overwritten = await postMove(
    routes,
    JSON.stringify({ from: 'src.txt', to: 'dest.txt', overwrite: true }),
    adminCaller,
  );
  assert.equal(overwritten.status, 200);
  const body = (await overwritten.json()) as { data: BlobMeta };
  assert.equal(body.data.key, 'dest.txt');
  assert.equal(body.data.contentType, 'text/plain');
  assert.equal(await blob.head('src.txt'), null);
  const dest = await getObject(routes, 'dest.txt', adminCaller);
  assert.equal(dest.status, 200);
  assert.equal(await dest.text(), 'source');
});

test('POST /files/move validation errors 400 and permission/missing statuses 401/403/404', async () => {
  const { blob, routes } = makeSetup();
  await putText(blob, 'src/a.txt', 'a', 'text/plain');

  const badBodies: BodyInit[] = [
    '{bad',
    '[]',
    'null',
    '"text"',
    '1',
    JSON.stringify({}),
    JSON.stringify({ from: 'src/a.txt' }),
    JSON.stringify({ to: 'dest.txt' }),
    JSON.stringify({ from: 1, to: 'dest.txt' }),
    JSON.stringify({ from: 'src/a.txt', to: null }),
    JSON.stringify({ from: 'src/a.txt', to: 'dest.txt', overwrite: 'true' }),
    JSON.stringify({ from: 'src/a.txt', to: 'dest.txt', overwrite: 1 }),
    JSON.stringify({ from: 'src/a.txt', to: 'dest.txt', overwrite: null }),
    JSON.stringify({ from: '../escape.txt', to: 'dest.txt' }),
    JSON.stringify({ from: 'src/a.txt', to: 'dest/' }),
    JSON.stringify({ from: 'src/a.txt', to: 'src/a.txt' }),
    JSON.stringify({ from: '/src/a.txt', to: 'src/a.txt' }),
  ];
  for (const payload of badBodies) {
    await expectHttpError(postMove(routes, payload, adminCaller), 400, 'VALIDATION');
  }

  const valid = JSON.stringify({ from: 'src/a.txt', to: 'dest.txt' });
  await expectHttpError(postMove(routes, valid, anonymousCaller), 401, 'UNAUTHENTICATED');
  await expectHttpError(
    postMove(routes, valid, userCaller({ tables: {}, folders: {} })),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    postMove(routes, JSON.stringify({ from: 'missing.txt', to: 'dest.txt' }), adminCaller),
    404,
    'NOT_FOUND',
  );

  assert.ok(await blob.head('src/a.txt'));
  assert.equal(await blob.head('dest.txt'), null);
});

test('conditional PUT If-None-Match * creates new (200), rejects existing (412) without writing body', async () => {
  const base = createMemoryBlob();
  let putCalls = 0;
  const blob: BlobStore = {
    ...base,
    put(key, body, meta) {
      putCalls++;
      return base.put(key, body, meta);
    },
  };
  const { routes } = makeSetup(blob);

  const created = await putObject(routes, 'cond/new.txt', adminCaller, {
    headers: { 'if-none-match': '*' },
    body: 'new-body',
  });
  assert.equal(created.status, 200);
  const createdBody = (await created.json()) as { data: BlobMeta };
  assert.equal(createdBody.data.key, 'cond/new.txt');
  assert.equal(createdBody.data.size, 8);
  assert.equal(putCalls, 1);
  assert.ok(await blob.head('cond/new.txt'));

  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls++;
        controller.enqueue(encoder.encode('replacement'));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  await expectHttpError(
    putObject(routes, 'cond/new.txt', adminCaller, {
      headers: { 'if-none-match': '*' },
      body: stream,
    }),
    412,
    'PRECONDITION_FAILED',
  );
  assert.equal(pulls, 0, 'request body stream must not be read on 412');
  assert.equal(putCalls, 1, 'blob.put must not be called on 412');
  const existing = await getObject(routes, 'cond/new.txt', adminCaller);
  assert.equal(await existing.text(), 'new-body');

  // Empty If-None-Match is treated as a tokenless (ignored) precondition.
  const ignored = await putObject(routes, 'cond/new.txt', adminCaller, {
    headers: { 'if-none-match': '' },
    body: 'replaced',
  });
  assert.equal(ignored.status, 200);
  const afterIgnored = await getObject(routes, 'cond/new.txt', adminCaller);
  assert.equal(await afterIgnored.text(), 'replaced');
});

test('conditional PUT If-Match matches quoted/raw/list etags and *; rejects mismatch/absent/missing', async () => {
  const { blob, routes } = makeSetup();
  const meta = await putText(blob, 'm/a.txt', 'v1', 'text/plain');
  const etag = meta.etag;
  assert.ok(etag);

  const rawMatch = await putObject(routes, 'm/a.txt', adminCaller, {
    headers: { 'if-match': etag },
    body: 'v2',
  });
  assert.equal(rawMatch.status, 200);

  let current = await blob.head('m/a.txt');
  assert.ok(current?.etag);
  const quotedListMatch = await putObject(routes, 'm/a.txt', adminCaller, {
    headers: { 'if-match': `"nope",  "${current.etag}" , W/"weak"` },
    body: 'v3',
  });
  assert.equal(quotedListMatch.status, 200);

  const wildcardMatch = await putObject(routes, 'm/a.txt', adminCaller, {
    headers: { 'if-match': '*' },
    body: 'v4',
  });
  assert.equal(wildcardMatch.status, 200);
  current = await blob.head('m/a.txt');
  assert.ok(current?.etag);

  const beforeFailures = current;
  await expectHttpError(
    putObject(routes, 'm/a.txt', adminCaller, {
      headers: { 'if-match': '"wrong"' },
      body: 'bad',
    }),
    412,
    'PRECONDITION_FAILED',
  );
  await expectHttpError(
    putObject(routes, 'm/a.txt', adminCaller, {
      headers: { 'if-match': '' },
      body: 'bad',
    }),
    412,
    'PRECONDITION_FAILED',
  );
  await expectHttpError(
    putObject(routes, 'm/a.txt', adminCaller, {
      headers: { 'if-match': `W/"${current.etag}"` },
      body: 'bad',
    }),
    412,
    'PRECONDITION_FAILED',
  );
  assert.deepEqual(await blob.head('m/a.txt'), beforeFailures);
  const unchanged = await getObject(routes, 'm/a.txt', adminCaller);
  assert.equal(await unchanged.text(), 'v4');

  await expectHttpError(
    putObject(routes, 'm/missing.txt', adminCaller, {
      headers: { 'if-match': '*' },
      body: 'x',
    }),
    412,
    'PRECONDITION_FAILED',
  );
  await expectHttpError(
    putObject(routes, 'm/missing.txt', adminCaller, {
      headers: { 'if-match': '"x"' },
      body: 'x',
    }),
    412,
    'PRECONDITION_FAILED',
  );
  assert.equal(await blob.head('m/missing.txt'), null);
});

test('conditional PUT If-Match on an object without an ETag allows only *', async () => {
  const base = createMemoryBlob();
  const noEtagBlob: BlobStore = {
    ...base,
    async head(key) {
      const meta = await base.head(key);
      if (meta === null) return null;
      const copy: BlobMeta = { key: meta.key, size: meta.size };
      if (meta.uploaded !== undefined) copy.uploaded = meta.uploaded;
      if (meta.contentType !== undefined) copy.contentType = meta.contentType;
      if (meta.custom !== undefined) copy.custom = meta.custom;
      return copy;
    },
  };
  const { routes } = makeSetup(noEtagBlob);
  await putText(base, 'noetag.txt', 'orig', 'text/plain');

  await expectHttpError(
    putObject(routes, 'noetag.txt', adminCaller, {
      headers: { 'if-match': '"anything"' },
      body: 'bad',
    }),
    412,
    'PRECONDITION_FAILED',
  );
  const wildcard = await putObject(routes, 'noetag.txt', adminCaller, {
    headers: { 'if-match': '*' },
    body: 'updated',
  });
  assert.equal(wildcard.status, 200);
  const res = await getObject(routes, 'noetag.txt', adminCaller);
  assert.equal(await res.text(), 'updated');
});

test('conditional PUT evaluates If-Match before If-None-Match; only * If-None-Match is supported', async () => {
  const { blob, routes } = makeSetup();
  const meta = await putText(blob, 'p/a.txt', 'orig', 'text/plain');
  const etag = meta.etag;
  assert.ok(etag);

  const ifMatchError = await expectHttpError(
    putObject(routes, 'p/a.txt', adminCaller, {
      headers: { 'if-match': '"wrong"', 'if-none-match': '*' },
      body: 'x',
    }),
    412,
    'PRECONDITION_FAILED',
  );
  assert.match(ifMatchError.message, /If-Match/);

  const ifNoneMatchError = await expectHttpError(
    putObject(routes, 'p/a.txt', adminCaller, {
      headers: { 'if-match': `"${etag}"`, 'if-none-match': '*' },
      body: 'x',
    }),
    412,
    'PRECONDITION_FAILED',
  );
  assert.match(ifNoneMatchError.message, /If-None-Match/);

  const ignoredNonStar = await putObject(routes, 'p/a.txt', adminCaller, {
    headers: { 'if-match': `"${etag}"`, 'if-none-match': `"${etag}", "other"` },
    body: 'v2',
  });
  assert.equal(ignoredNonStar.status, 200);
  const res = await getObject(routes, 'p/a.txt', adminCaller);
  assert.equal(await res.text(), 'v2');

  const missingError = await expectHttpError(
    putObject(routes, 'p/missing.txt', adminCaller, {
      headers: { 'if-match': '*', 'if-none-match': '*' },
      body: 'x',
    }),
    412,
    'PRECONDITION_FAILED',
  );
  assert.match(missingError.message, /If-Match/);

  const created = await putObject(routes, 'p/new.txt', adminCaller, {
    headers: { 'if-none-match': '*' },
    body: 'created',
  });
  assert.equal(created.status, 200);
});

test('conditional PUT works for write-only roles without read permission', async () => {
  const setup = makeSetup();
  await putText(setup.blob, 'media/a.txt', 'v1', 'text/plain');
  const seeded = await setup.blob.head('media/a.txt');
  assert.ok(seeded?.etag);
  const writer = userCaller({ tables: {}, folders: { 'media/': ['write'] } });

  await expectHttpError(getObject(setup.routes, 'media/a.txt', writer), 403, 'FORBIDDEN');
  await expectHttpError(
    putObject(setup.routes, 'media/a.txt', writer, {
      headers: { 'if-none-match': '*' },
      body: 'bad',
    }),
    412,
    'PRECONDITION_FAILED',
  );
  const matched = await putObject(setup.routes, 'media/a.txt', writer, {
    headers: { 'if-match': `"${seeded.etag}"` },
    body: 'v2',
  });
  assert.equal(matched.status, 200);
  const matchedBody = (await matched.json()) as { data: BlobMeta };
  assert.equal(matchedBody.data.size, 2);

  const created = await putObject(setup.routes, 'media/b.txt', writer, {
    headers: { 'if-none-match': '*' },
    body: 'b',
  });
  assert.equal(created.status, 200);

  const plain = await putObject(setup.routes, 'media/c.txt', writer, { body: 'c' });
  assert.equal(plain.status, 200);
});

async function postDelete(
  routes: RouteDef[],
  payload: BodyInit | null,
  caller: Caller,
): Promise<Response> {
  return invoke(routes, 'POST', ['files', 'delete'], {
    path: '/files/delete',
    caller,
    headers: { 'content-type': 'application/json' },
    body: payload,
  });
}

test('POST /files/move folder mode returns batch envelope, moves nested files, and supports pagination', async () => {
  const { blob, routes } = makeSetup();
  await putText(blob, 'src/a.txt', 'A', 'text/plain');
  await putText(blob, 'src/nested/b.txt', 'B', 'text/custom');
  await putText(blob, 'src/.keep', '');

  const res = await postMove(
    routes,
    JSON.stringify({ from: 'src/', to: 'dest/' }),
    adminCaller,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const raw = (await res.json()) as {
    data: {
      moved: Array<{ from: string; to: string }>;
      failed: unknown[];
      nextCursor: string | null;
    };
    meta?: unknown;
  };
  assert.equal(raw.meta, undefined);
  assert.deepEqual(raw.data, {
    moved: [
      { from: 'src/.keep', to: 'dest/.keep' },
      { from: 'src/a.txt', to: 'dest/a.txt' },
      { from: 'src/nested/b.txt', to: 'dest/nested/b.txt' },
    ],
    failed: [],
    nextCursor: null,
  });
  assert.equal(await blob.head('src/a.txt'), null);
  const movedA = await getObject(routes, 'dest/a.txt', adminCaller);
  assert.equal(movedA.status, 200);
  assert.equal(movedA.headers.get('content-type'), 'text/plain');
  assert.equal(await movedA.text(), 'A');

  // Folder pagination via limit/cursor.
  const paged = makeSetup();
  await putText(paged.blob, 'p/a.txt', 'a');
  await putText(paged.blob, 'p/b.txt', 'b');
  const page1 = await postMove(
    paged.routes,
    JSON.stringify({ from: 'p/', to: 'q/', limit: 1 }),
    adminCaller,
  );
  assert.equal(page1.status, 200);
  const page1Body = (await page1.json()) as {
    data: {
      moved: Array<{ from: string; to: string }>;
      failed: unknown[];
      nextCursor: string | null;
    };
  };
  assert.deepEqual(page1Body.data.moved, [{ from: 'p/a.txt', to: 'q/a.txt' }]);
  assert.equal(typeof page1Body.data.nextCursor, 'string');

  const page2 = await postMove(
    paged.routes,
    JSON.stringify({
      from: 'p/',
      to: 'q/',
      limit: 1,
      cursor: page1Body.data.nextCursor,
    }),
    adminCaller,
  );
  assert.equal(page2.status, 200);
  const page2Body = (await page2.json()) as {
    data: {
      moved: Array<{ from: string; to: string }>;
      failed: unknown[];
      nextCursor: string | null;
    };
  };
  assert.deepEqual(page2Body.data.moved, [{ from: 'p/b.txt', to: 'q/b.txt' }]);
  assert.equal(page2Body.data.nextCursor, null);
  assert.ok(await paged.blob.head('q/a.txt'));
  assert.ok(await paged.blob.head('q/b.txt'));
});

test('POST /files/move folder mode validation: mixed slash, root/self/descendant, limit/cursor', async () => {
  const { routes } = makeSetup();
  const badPayloads: unknown[] = [
    { from: 'src/a.txt', to: 'dest/' },
    { from: 'src/', to: 'dest/b.txt' },
    { from: '/', to: 'dest/' },
    { from: 'src/', to: '/' },
    { from: '//', to: 'dest/' },
    { from: 'src/', to: '///' },
    { from: 'src/', to: 'src/' },
    { from: '/src/', to: 'src/' },
    { from: 'src/', to: 'src/sub/' },
    { from: '/src/', to: 'src/sub/' },
    { from: 'src/sub/', to: 'src/' },
    { from: 'a/b/', to: 'a/' },
    { from: 'a/b/', to: 'a/', overwrite: true },
    { from: 'a/b/c/', to: 'a/b/' },
    { from: 'a/b/c/', to: 'a/' },
    { from: 'src/', to: 'dest/', limit: 0 },
    { from: 'src/', to: 'dest/', limit: 1001 },
    { from: 'src/', to: 'dest/', limit: 1.5 },
    { from: 'src/', to: 'dest/', limit: '1' },
    { from: 'src/', to: 'dest/', cursor: '' },
    { from: 'src/', to: 'dest/', cursor: 1 },
    { from: '', to: 'dest/' },
    { from: 'src/', to: '' },
  ];
  for (const payload of badPayloads) {
    await expectHttpError(
      postMove(routes, JSON.stringify(payload), adminCaller),
      400,
      'VALIDATION',
    );
  }
});

test('POST /files/move object mode still returns BlobMeta and rejects limit/cursor', async () => {
  const { blob, routes } = makeSetup();
  await putText(blob, 'src/a.txt', 'hello', 'text/plain');

  for (const payload of [
    { from: 'src/a.txt', to: 'dest/b.txt', limit: 1 },
    { from: 'src/a.txt', to: 'dest/b.txt', cursor: 'abc' },
    { from: 'src/a.txt', to: 'dest/b.txt', limit: 1, cursor: 'abc' },
  ]) {
    await expectHttpError(
      postMove(routes, JSON.stringify(payload), adminCaller),
      400,
      'VALIDATION',
    );
  }
  assert.ok(await blob.head('src/a.txt'));
  assert.equal(await blob.head('dest/b.txt'), null);

  const res = await postMove(
    routes,
    JSON.stringify({ from: 'src/a.txt', to: 'dest/b.txt' }),
    adminCaller,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { data: BlobMeta; meta?: unknown };
  assert.equal(body.meta, undefined);
  assert.equal(body.data.key, 'dest/b.txt');
  assert.equal(body.data.size, 5);
  assert.equal(body.data.contentType, 'text/plain');
  assert.equal(await blob.head('src/a.txt'), null);
});

test('POST /files/move folder permission envelopes 401 anonymous and 403 authenticated with no writes', async () => {
  const { blob, routes } = makeSetup();
  await putText(blob, 'src/a.txt', 'a', 'text/plain');
  const payload = JSON.stringify({ from: 'src/', to: 'dest/' });

  await expectHttpError(postMove(routes, payload, anonymousCaller), 401, 'UNAUTHENTICATED');
  await expectHttpError(
    postMove(routes, payload, userCaller({ tables: {}, folders: {} })),
    403,
    'FORBIDDEN',
  );
  assert.ok(await blob.head('src/a.txt'));
  assert.equal(await blob.head('dest/a.txt'), null);
});

test('POST /files/delete keys mode deletes deduped keys and reports missing', async () => {
  const { blob, routes } = makeSetup();
  await putText(blob, 'a.txt', 'a', 'text/plain');
  await putText(blob, 'b.txt', 'b', 'text/plain');
  await putText(blob, 'keep.txt', 'k', 'text/plain');

  const res = await postDelete(
    routes,
    JSON.stringify({ keys: ['/a.txt', 'a.txt', 'missing.txt', 'b.txt'] }),
    adminCaller,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const raw = (await res.json()) as {
    data: {
      deleted: string[];
      failed: Array<{ key: string; code: string; message: string }>;
      nextCursor: string | null;
    };
    meta?: unknown;
  };
  assert.equal(raw.meta, undefined);
  assert.deepEqual(raw.data, {
    deleted: ['a.txt', 'b.txt'],
    failed: [{ key: 'missing.txt', code: 'NOT_FOUND', message: 'File not found' }],
    nextCursor: null,
  });
  assert.equal(await blob.head('a.txt'), null);
  assert.equal(await blob.head('b.txt'), null);
  assert.ok(await blob.head('keep.txt'));
});

test('POST /files/delete prefix mode normalizes trailing slash and deletes recursively incl hidden/.keep', async () => {
  const { blob, routes } = makeSetup();
  await putText(blob, 'dir/a.txt', 'a', 'text/plain');
  await putText(blob, 'dir/.keep', '');
  await putText(blob, 'dir/sub/b.txt', 'b', 'text/plain');
  await putText(blob, 'other/x.txt', 'x', 'text/plain');

  const res = await postDelete(routes, JSON.stringify({ prefix: 'dir' }), adminCaller);
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    data: {
      deleted: string[];
      failed: unknown[];
      nextCursor: string | null;
    };
  };
  assert.deepEqual(body.data, {
    deleted: ['dir/.keep', 'dir/a.txt', 'dir/sub/b.txt'],
    failed: [],
    nextCursor: null,
  });
  assert.equal(await blob.head('dir/a.txt'), null);
  assert.equal(await blob.head('dir/.keep'), null);
  assert.equal(await blob.head('dir/sub/b.txt'), null);
  assert.ok(await blob.head('other/x.txt'));
});

test('POST /files/delete validation: mutual exclusivity, keys/prefix/limit/cursor/invalid JSON', async () => {
  const { routes } = makeSetup();
  const badJson: BodyInit[] = ['{bad', '[]', 'null', '"text"', '1'];
  for (const payload of badJson) {
    await expectHttpError(postDelete(routes, payload, adminCaller), 400, 'VALIDATION');
  }

  const manyKeys = Array.from({ length: 1001 }, (_, i) => `k${i}.txt`);
  const badPayloads: unknown[] = [
    {},
    { keys: ['a.txt'], prefix: 'dir/' },
    { keys: [] },
    { keys: 'a.txt' },
    { keys: null },
    { keys: [1] },
    { keys: ['a.txt', null] },
    { keys: [''] },
    { keys: ['a.txt', ''] },
    { keys: ['../escape.txt'] },
    { keys: manyKeys },
    { prefix: 1 },
    { prefix: null },
    { prefix: '' },
    { prefix: '/' },
    { prefix: '///' },
    { prefix: 'dir/../x' },
    { keys: ['a.txt'], limit: 1 },
    { keys: ['a.txt'], cursor: 'abc' },
    { keys: ['a.txt'], limit: 1, cursor: 'abc' },
    { prefix: 'dir/', limit: 0 },
    { prefix: 'dir/', limit: 1001 },
    { prefix: 'dir/', limit: 1.5 },
    { prefix: 'dir/', limit: '1' },
    { prefix: 'dir/', cursor: '' },
    { prefix: 'dir/', cursor: 1 },
  ];
  for (const payload of badPayloads) {
    await expectHttpError(
      postDelete(routes, JSON.stringify(payload), adminCaller),
      400,
      'VALIDATION',
    );
  }
});

test('POST /files/delete permission envelopes 401 anonymous and 403 authenticated; partial nested denial aborts all', async () => {
  const { blob, routes } = makeSetup();
  await putText(blob, 'priv/a.txt', 'a');
  await putText(blob, 'priv/private/b.txt', 'b');

  for (const payload of [
    JSON.stringify({ keys: ['priv/a.txt'] }),
    JSON.stringify({ prefix: 'priv/' }),
  ]) {
    await expectHttpError(postDelete(routes, payload, anonymousCaller), 401, 'UNAUTHENTICATED');
    await expectHttpError(
      postDelete(routes, payload, userCaller({ tables: {}, folders: {} })),
      403,
      'FORBIDDEN',
    );
  }

  const partial = userCaller({
    tables: {},
    folders: { 'priv/': ['delete'], 'priv/private/': [] },
  });
  await expectHttpError(
    postDelete(routes, JSON.stringify({ keys: ['priv/a.txt', 'priv/private/b.txt'] }), partial),
    403,
    'FORBIDDEN',
  );
  await expectHttpError(
    postDelete(routes, JSON.stringify({ prefix: 'priv/' }), partial),
    403,
    'FORBIDDEN',
  );
  assert.ok(await blob.head('priv/a.txt'));
  assert.ok(await blob.head('priv/private/b.txt'));
});

test('routing: POST /files/delete and /files/move exact routes win over wildcard; other methods still target objects', () => {
  const { routes } = makeSetup();

  const postDeleteMatch = matchRoute(routes, 'POST', 'files/delete');
  assert.equal(postDeleteMatch.kind, 'matched');
  if (postDeleteMatch.kind === 'matched') {
    assert.deepEqual(postDeleteMatch.route.segments, ['files', 'delete']);
  }

  const postMoveMatch = matchRoute(routes, 'POST', 'files/move');
  assert.equal(postMoveMatch.kind, 'matched');
  if (postMoveMatch.kind === 'matched') {
    assert.deepEqual(postMoveMatch.route.segments, ['files', 'move']);
  }

  for (const method of ['GET', 'HEAD', 'PUT', 'DELETE'] as const) {
    const match = matchRoute(routes, method, 'files/delete');
    assert.equal(match.kind, 'matched', `method ${method}`);
    if (match.kind === 'matched') {
      assert.deepEqual(match.route.segments, ['files', '*']);
      assert.equal(match.params.key, 'delete');
    }
  }

  const patchMatch = matchRoute(routes, 'PATCH', 'files/delete');
  assert.equal(patchMatch.kind, 'method_not_allowed');
  if (patchMatch.kind === 'method_not_allowed') {
    assert.deepEqual(patchMatch.allowed, ['DELETE', 'GET', 'HEAD', 'POST', 'PUT']);
  }
});

test('empty-prefix move/delete enforce RBAC before blob access: 401/403 zero blob calls, authorized 200 empty', async () => {
  const base = createMemoryBlob();
  const calls: string[] = [];
  const blob: BlobStore = {
    head(key) {
      calls.push('head');
      return base.head(key);
    },
    get(key, opts) {
      calls.push('get');
      return base.get(key, opts);
    },
    put(key, body, meta) {
      calls.push('put');
      return base.put(key, body, meta);
    },
    delete(key) {
      calls.push('delete');
      return base.delete(key);
    },
    list(opts) {
      calls.push('list');
      return base.list(opts);
    },
  };
  const { routes } = makeSetup(blob);
  const movePayload = JSON.stringify({ from: 'src/', to: 'dest/' });
  const deletePayload = JSON.stringify({ prefix: 'dir/' });

  calls.length = 0;
  await expectHttpError(postMove(routes, movePayload, anonymousCaller), 401, 'UNAUTHENTICATED');
  assert.deepEqual(calls, []);
  calls.length = 0;
  await expectHttpError(
    postMove(routes, movePayload, userCaller({ tables: {}, folders: {} })),
    403,
    'FORBIDDEN',
  );
  assert.deepEqual(calls, []);

  calls.length = 0;
  await expectHttpError(postDelete(routes, deletePayload, anonymousCaller), 401, 'UNAUTHENTICATED');
  assert.deepEqual(calls, []);
  calls.length = 0;
  await expectHttpError(
    postDelete(routes, deletePayload, userCaller({ tables: {}, folders: {} })),
    403,
    'FORBIDDEN',
  );
  assert.deepEqual(calls, []);

  const mover = userCaller({
    tables: {},
    folders: { 'src/': ['read', 'delete'], 'dest/': ['write'] },
  });
  calls.length = 0;
  const emptyMove = await postMove(routes, movePayload, mover);
  assert.equal(emptyMove.status, 200);
  assert.deepEqual(await emptyMove.json(), {
    data: { moved: [], failed: [], nextCursor: null },
  });
  assert.deepEqual(calls, ['list']);

  const deleter = userCaller({ tables: {}, folders: { 'dir/': ['delete'] } });
  calls.length = 0;
  const emptyDelete = await postDelete(routes, deletePayload, deleter);
  assert.equal(emptyDelete.status, 200);
  assert.deepEqual(await emptyDelete.json(), {
    data: { deleted: [], failed: [], nextCursor: null },
  });
  assert.deepEqual(calls, ['list']);
});

test('POST /files/move rejects ancestor overlap with no writes/clobber; sibling prefixes allowed', async () => {
  const { blob, routes } = makeSetup();
  await putText(blob, 'a/b/x.txt', 'outer', 'text/plain');
  await putText(blob, 'a/b/b/x.txt', 'inner', 'text/plain');

  const ancestor = await expectHttpError(
    postMove(routes, JSON.stringify({ from: 'a/b/', to: 'a/', overwrite: true }), adminCaller),
    400,
    'VALIDATION',
  );
  assert.equal(
    ancestor.message,
    'cannot move a folder into itself, a descendant, or an ancestor',
  );
  const outer = await blob.get('a/b/x.txt');
  assert.ok(outer);
  assert.equal(await new Response(outer.body).text(), 'outer');
  const inner = await blob.get('a/b/b/x.txt');
  assert.ok(inner);
  assert.equal(await new Response(inner.body).text(), 'inner');
  assert.equal(await blob.head('a/x.txt'), null);

  // Sibling-like prefixes are allowed.
  const siblingSetup = makeSetup();
  await putText(siblingSetup.blob, 'a/x.txt', 'X', 'text/plain');
  await putText(siblingSetup.blob, 'a/b/y.txt', 'Y', 'text/plain');

  const movedSibling = await postMove(
    siblingSetup.routes,
    JSON.stringify({ from: 'a/b/', to: 'a/x/' }),
    adminCaller,
  );
  assert.equal(movedSibling.status, 200);
  const movedSiblingBody = (await movedSibling.json()) as {
    data: { moved: Array<{ from: string; to: string }> };
  };
  assert.deepEqual(movedSiblingBody.data.moved, [{ from: 'a/b/y.txt', to: 'a/x/y.txt' }]);

  const movedSibling2 = await postMove(
    siblingSetup.routes,
    JSON.stringify({ from: 'a/', to: 'ab/' }),
    adminCaller,
  );
  assert.equal(movedSibling2.status, 200);
  const movedSibling2Body = (await movedSibling2.json()) as {
    data: { moved: Array<{ from: string; to: string }>; failed: unknown[] };
  };
  assert.deepEqual(
    movedSibling2Body.data.moved.map((m) => [m.from, m.to]).sort(),
    [
      ['a/x.txt', 'ab/x.txt'],
      ['a/x/y.txt', 'ab/x/y.txt'],
    ],
  );
  assert.deepEqual(movedSibling2Body.data.failed, []);
  assert.ok(await siblingSetup.blob.head('ab/x.txt'));
  assert.ok(await siblingSetup.blob.head('ab/x/y.txt'));
});

test('batch move/delete responses sanitize non-HttpError failure messages (no secret leakage)', async () => {
  const base = createMemoryBlob();
  await base.put('src/a.txt', encoder.encode('a'));
  await base.put('src/b.txt', encoder.encode('b'));
  await base.put('del/a.txt', encoder.encode('a'));
  await base.put('del/b.txt', encoder.encode('b'));
  const blob: BlobStore = {
    ...base,
    async put(key, body, meta) {
      if (key === 'dest/b.txt') throw new Error('SECRET-PUT-TOKEN');
      return base.put(key, body, meta);
    },
    async delete(key) {
      if (key === 'del/b.txt') throw new Error('SECRET-DELETE-TOKEN');
      return base.delete(key);
    },
  };
  const { routes } = makeSetup(blob);

  const moveRes = await postMove(
    routes,
    JSON.stringify({ from: 'src/', to: 'dest/' }),
    adminCaller,
  );
  assert.equal(moveRes.status, 200);
  const moveText = await moveRes.text();
  assert.equal(moveText.includes('SECRET-PUT-TOKEN'), false);
  const moveBody = JSON.parse(moveText) as {
    data: {
      moved: Array<{ from: string; to: string }>;
      failed: Array<{ from: string; to: string; code: string; message: string }>;
    };
  };
  assert.deepEqual(moveBody.data.moved, [{ from: 'src/a.txt', to: 'dest/a.txt' }]);
  assert.deepEqual(moveBody.data.failed, [
    {
      from: 'src/b.txt',
      to: 'dest/b.txt',
      code: 'INTERNAL',
      message: 'Internal error',
    },
  ]);

  const deleteRes = await postDelete(
    routes,
    JSON.stringify({ prefix: 'del/' }),
    adminCaller,
  );
  assert.equal(deleteRes.status, 200);
  const deleteText = await deleteRes.text();
  assert.equal(deleteText.includes('SECRET-DELETE-TOKEN'), false);
  const deleteBody = JSON.parse(deleteText) as {
    data: {
      deleted: string[];
      failed: Array<{ key: string; code: string; message: string }>;
    };
  };
  assert.deepEqual(deleteBody.data.deleted, ['del/a.txt']);
  assert.deepEqual(deleteBody.data.failed, [
    { key: 'del/b.txt', code: 'INTERNAL', message: 'Internal error' },
  ]);
});
