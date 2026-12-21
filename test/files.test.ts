import test from 'node:test';
import assert from 'node:assert/strict';
import { createFileService } from '../src/files/service.ts';
import { createHookRegistry } from '../src/core/hooks.ts';
import { HttpError } from '../src/errors.ts';
import { createMemoryBlob, fullPermissions, makeCaller } from './helpers/index.ts';
import type {
  BeforeCtx,
  BlobMeta,
  BlobObject,
  BlobStore,
  CallCtx,
  Caller,
  Hook,
  HookEvent,
  RolePermissions,
} from '../src/types.ts';

const encoder = new TextEncoder();

type FilesEvent = Extract<HookEvent, `files.${string}`>;
type FileHookCtx = BeforeCtx<FilesEvent>;

function filesHook(before: (ctx: FileHookCtx) => Promise<void> | void): Hook {
  return {
    event: 'files.*',
    before,
  } as Extract<Hook, { event: 'files.*' }>;
}

function anonCaller(permissions?: RolePermissions): Caller {
  return {
    username: null,
    role: '',
    system: false,
    permissions: permissions ?? { tables: {}, folders: {} },
  };
}

function authCaller(permissions?: RolePermissions): Caller {
  return {
    username: 'alice',
    role: 'user',
    system: false,
    permissions: permissions ?? { tables: {}, folders: {} },
  };
}

function ctxOf(caller: Caller, request?: Request): CallCtx {
  return { caller, request };
}

async function readBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function readText(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new TextDecoder().decode(await readBytes(stream));
}

async function rejectsHttp(p: Promise<unknown>, status: number, code: string): Promise<HttpError> {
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

function spyBlob(base: BlobStore): {
  blob: BlobStore;
  calls: { method: string; args: unknown[] }[];
} {
  const calls: { method: string; args: unknown[] }[] = [];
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
  return { blob, calls };
}

test('put/head/get/delete round trip with metadata', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const caller = makeCaller('', fullPermissions());
  const ctx = ctxOf(caller);

  const bytes = encoder.encode('hello world');
  const putMeta = await files.put(
    'media/hello.txt',
    bytes,
    { contentType: 'text/plain', custom: { owner: 'alice' } },
    ctx,
  );
  assert.equal(putMeta.key, 'media/hello.txt');
  assert.equal(putMeta.size, 11);
  assert.equal(putMeta.contentType, 'text/plain');
  assert.deepEqual(putMeta.custom, { owner: 'alice' });
  assert.equal(typeof putMeta.etag, 'string');
  assert.equal(typeof putMeta.uploaded, 'string');

  const head = await files.head('media/hello.txt', ctx);
  assert.ok(head);
  assert.equal(head.key, 'media/hello.txt');
  assert.equal(head.size, 11);
  assert.equal(head.contentType, 'text/plain');
  assert.deepEqual(head.custom, { owner: 'alice' });

  const obj = await files.get('media/hello.txt', ctx);
  assert.ok(obj);
  assert.equal(obj.key, 'media/hello.txt');
  assert.equal(obj.size, 11);
  assert.equal(obj.contentType, 'text/plain');
  assert.equal(await readText(obj.body), 'hello world');

  assert.equal(await files.delete('media/hello.txt', ctx), true);
  assert.equal(await files.head('media/hello.txt', ctx), null);
  assert.equal(await files.get('media/hello.txt', ctx), null);
  assert.equal(await files.delete('media/hello.txt', ctx), false);
});

test('put supports ArrayBuffer and ReadableStream bodies', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  const ab = encoder.encode('from-buffer');
  await files.put('buffer.txt', ab.buffer.slice(0, ab.byteLength) as ArrayBuffer, {}, ctx);
  const abObj = await files.get('buffer.txt', ctx);
  assert.ok(abObj);
  assert.equal(await readText(abObj.body), 'from-buffer');

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('from-'));
      controller.enqueue(encoder.encode('stream'));
      controller.close();
    },
  });
  await files.put('stream.txt', stream, {}, ctx);
  const streamObj = await files.get('stream.txt', ctx);
  assert.ok(streamObj);
  assert.equal(await readText(streamObj.body), 'from-stream');
});

test('missing objects return null/false', async () => {
  const files = createFileService({ blob: createMemoryBlob() });
  const ctx = ctxOf(makeCaller('', fullPermissions()));
  assert.equal(await files.head('nope.txt', ctx), null);
  assert.equal(await files.get('nope.txt', ctx), null);
  assert.equal(await files.delete('nope.txt', ctx), false);
});

test('get passes range through and returns sliced body with full size', async () => {
  const base = createMemoryBlob();
  const { blob, calls } = spyBlob(base);
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  await files.put('range.txt', encoder.encode('0123456789'), {}, ctx);
  const ranged = await files.get('range.txt', ctx, { range: { offset: 2, length: 4 } });
  assert.ok(ranged);
  assert.equal(ranged.size, 10);
  assert.equal(await readText(ranged.body), '2345');

  const getCall = calls.filter((c) => c.method === 'get').at(-1);
  assert.ok(getCall);
  assert.deepEqual(getCall.args, ['range.txt', { range: { offset: 2, length: 4 } }]);

  const full = await files.get('range.txt', ctx);
  assert.ok(full);
  assert.equal(await readText(full.body), '0123456789');
  const fullCall = calls.filter((c) => c.method === 'get').at(-1);
  assert.ok(fullCall);
  assert.deepEqual(fullCall.args, ['range.txt', undefined]);
});

test('object ops normalize keys before permission checks and blob calls', async () => {
  const base = createMemoryBlob();
  const { blob, calls } = spyBlob(base);
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  const meta = await files.put('///leading/slash.txt', encoder.encode('ok'), {}, ctx);
  assert.equal(meta.key, 'leading/slash.txt');
  assert.ok(await files.head('/leading/slash.txt', ctx));
  const obj = await files.get('///leading/slash.txt', ctx);
  assert.ok(obj);
  assert.equal(await readText(obj.body), 'ok');
  assert.equal(await files.delete('/leading/slash.txt', ctx), true);

  for (const call of calls) {
    if (call.method === 'list') continue;
    assert.equal(call.args[0], 'leading/slash.txt');
  }
});

test('normalizeKey errors propagate as VALIDATION 400 for every object op', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const full = ctxOf(makeCaller('', fullPermissions()));
  const anon = ctxOf(anonCaller());

  const invalidKeys = ['', '..', 'a/../b', 'a/./b', 'a//b', 'a/', 'a\\b', 'a\x01b', 'a'.repeat(1025)];
  for (const key of invalidKeys) {
    await rejectsHttp(files.head(key, full), 400, 'VALIDATION');
    await rejectsHttp(files.get(key, full), 400, 'VALIDATION');
    await rejectsHttp(files.put(key, encoder.encode('x'), {}, full), 400, 'VALIDATION');
    await rejectsHttp(files.delete(key, full), 400, 'VALIDATION');
  }
  // Path validation happens before permission checks, so anonymous still gets 400.
  await rejectsHttp(files.head('..', anon), 400, 'VALIDATION');
  await rejectsHttp(files.delete('/a/', anon), 400, 'VALIDATION');
});

test('normalizePrefix errors propagate as VALIDATION 400 for list', async () => {
  const files = createFileService({ blob: createMemoryBlob() });
  const ctx = ctxOf(makeCaller('', fullPermissions()));
  for (const dir of ['..', 'a/../b', 'a//b', 'a\\b', 'a\x01b', 'a'.repeat(1025)]) {
    await rejectsHttp(files.list(dir, {}, ctx), 400, 'VALIDATION');
  }
  // Validation happens before permission checks even for anonymous callers.
  await rejectsHttp(files.list('..', {}, ctxOf(anonCaller())), 400, 'VALIDATION');
});

test('anonymous callers get 401 and authenticated callers without permission get 403 on every op', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const anon = ctxOf(anonCaller());
  const authed = ctxOf(authCaller());
  const systemNoPerms = ctxOf(makeCaller('user', { tables: {}, folders: {} }));

  for (const ctx of [anon, authed, systemNoPerms]) {
    const status = ctx.caller.system || ctx.caller.username !== null ? 403 : 401;
    const code = status === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN';
    await rejectsHttp(files.head('a.txt', ctx), status, code);
    await rejectsHttp(files.get('a.txt', ctx), status, code);
    await rejectsHttp(files.put('a.txt', encoder.encode('x'), {}, ctx), status, code);
    await rejectsHttp(files.delete('a.txt', ctx), status, code);
    await rejectsHttp(files.list('', {}, ctx), status, code);
    await rejectsHttp(files.list('media/', {}, ctx), status, code);
  }
});

test('action mapping: head/get/list read, put write, delete delete; wildcard grants all', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const seeder = ctxOf(makeCaller('', fullPermissions()));
  await files.put('media/seed.txt', encoder.encode('seed'), {}, seeder);

  const readOnly = ctxOf(makeCaller('reader', { tables: {}, folders: { 'media/': ['read'] } }));
  assert.ok(await files.head('media/seed.txt', readOnly));
  assert.ok(await files.get('media/seed.txt', readOnly));
  assert.equal((await files.list('media/', {}, readOnly)).entries.length, 1);
  await rejectsHttp(files.put('media/seed.txt', encoder.encode('x'), {}, readOnly), 403, 'FORBIDDEN');
  await rejectsHttp(files.delete('media/seed.txt', readOnly), 403, 'FORBIDDEN');

  const writeOnly = ctxOf(makeCaller('writer', { tables: {}, folders: { 'media/': ['write'] } }));
  const written = await files.put('media/new.txt', encoder.encode('new'), {}, writeOnly);
  assert.equal(written.key, 'media/new.txt');
  await rejectsHttp(files.head('media/new.txt', writeOnly), 403, 'FORBIDDEN');
  await rejectsHttp(files.get('media/new.txt', writeOnly), 403, 'FORBIDDEN');
  await rejectsHttp(files.delete('media/new.txt', writeOnly), 403, 'FORBIDDEN');
  await rejectsHttp(files.list('media/', {}, writeOnly), 403, 'FORBIDDEN');

  const deleteOnly = ctxOf(makeCaller('deleter', { tables: {}, folders: { 'media/': ['delete'] } }));
  await rejectsHttp(files.head('media/seed.txt', deleteOnly), 403, 'FORBIDDEN');
  await rejectsHttp(files.get('media/seed.txt', deleteOnly), 403, 'FORBIDDEN');
  await rejectsHttp(files.put('media/x.txt', encoder.encode('x'), {}, deleteOnly), 403, 'FORBIDDEN');
  assert.equal(await files.delete('media/seed.txt', deleteOnly), true);

  const wildcard = ctxOf(makeCaller('admin', { tables: {}, folders: { '*': ['read', 'write', 'delete'] } }));
  await files.put('any/where.txt', encoder.encode('ok'), {}, wildcard);
  assert.ok(await files.head('any/where.txt', wildcard));
  const wildcardRoot = await files.list('', {}, wildcard);
  assert.deepEqual(
    wildcardRoot.entries.map((e) => e.key),
    ['any/', 'media/'],
  );
  assert.equal(await files.delete('any/where.txt', wildcard), true);
});

test('list root permission: allowed only when some folder read permission exists', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  await files.put('docs/a.txt', encoder.encode('a'), {}, ctxOf(makeCaller('', fullPermissions())));

  // Anonymous and authenticated with no folder read anywhere are denied.
  await rejectsHttp(files.list('', {}, ctxOf(anonCaller())), 401, 'UNAUTHENTICATED');
  await rejectsHttp(files.list('', {}, ctxOf(authCaller())), 403, 'FORBIDDEN');
  await rejectsHttp(
    files.list('', {}, ctxOf(makeCaller('user', { tables: {}, folders: {} }))),
    403,
    'FORBIDDEN',
  );
  // Write-only folder permissions do not count as read.
  await rejectsHttp(
    files.list('', {}, ctxOf(makeCaller('user', { tables: {}, folders: { 'docs/': ['write'] } }))),
    403,
    'FORBIDDEN',
  );
  await rejectsHttp(
    files.list('', {}, ctxOf(makeCaller('user', { tables: {}, folders: { '*': ['write'] } }))),
    403,
    'FORBIDDEN',
  );

  // Any read permission (including '*') allows root listing.
  const anyRead = await files.list(
    '',
    {},
    ctxOf(makeCaller('user', { tables: {}, folders: { 'docs/': ['read'] } })),
  );
  assert.deepEqual(
    anyRead.entries.map((e) => [e.name, e.key, e.isFolder]),
    [['docs', 'docs/', true]],
  );
  const wildcardRead = await files.list(
    '',
    {},
    ctxOf(makeCaller('user', { tables: {}, folders: { '*': ['read'] } })),
  );
  assert.deepEqual(
    wildcardRead.entries.map((e) => [e.name, e.key, e.isFolder]),
    [['docs', 'docs/', true]],
  );
});

test('list dir requires canFolder read on the normalized prefix', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  await files.put('media/public/a.txt', encoder.encode('a'), {}, ctxOf(makeCaller('', fullPermissions())));
  await files.put('media/private/b.txt', encoder.encode('b'), {}, ctxOf(makeCaller('', fullPermissions())));

  const publicReader = ctxOf(makeCaller('user', { tables: {}, folders: { 'media/public/': ['read'] } }));
  // Trailing slash is normalized: 'media/public' -> 'media/public/'.
  const listed = await files.list('media/public', {}, publicReader);
  assert.deepEqual(
    listed.entries.map((e) => e.key),
    ['media/public/a.txt'],
  );
  await rejectsHttp(files.list('media/', {}, publicReader), 403, 'FORBIDDEN');
  await rejectsHttp(files.list('media/private/', {}, publicReader), 403, 'FORBIDDEN');
  // Root listing is allowed because a folder read exists, but entries are filtered.
  const root = await files.list('', {}, publicReader);
  assert.deepEqual(root.entries, []);
});

test('list maps folders first then files, sorted by name, with optional file fields only', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  await files.put('z-folder/z.txt', encoder.encode('z'), {}, ctx);
  await files.put('a-folder/a.txt', encoder.encode('a'), {}, ctx);
  await files.put('b.txt', encoder.encode('bb'), { contentType: 'text/plain' }, ctx);
  await files.put('a.txt', encoder.encode('a'), {}, ctx);
  await files.put('m.txt', encoder.encode('mmm'), { contentType: 'text/custom' }, ctx);

  const result = await files.list('', {}, ctx);
  assert.equal(result.cursor, null);
  assert.deepEqual(
    result.entries.map((e) => [e.name, e.key, e.isFolder]),
    [
      ['a-folder', 'a-folder/', true],
      ['z-folder', 'z-folder/', true],
      ['a.txt', 'a.txt', false],
      ['b.txt', 'b.txt', false],
      ['m.txt', 'm.txt', false],
    ],
  );

  const folderEntry = result.entries[0];
  assert.deepEqual(Object.keys(folderEntry).sort(), ['isFolder', 'key', 'name']);

  const plainFile = result.entries[2];
  assert.deepEqual(Object.keys(plainFile).sort(), ['etag', 'isFolder', 'key', 'name', 'size', 'uploaded']);
  assert.equal(plainFile.size, 1);
  assert.equal(Object.hasOwn(plainFile, 'contentType'), false);

  const typedFile = result.entries[3];
  assert.equal(typedFile.size, 2);
  assert.equal(typedFile.contentType, 'text/plain');
  assert.equal(typeof typedFile.etag, 'string');
  assert.equal(typeof typedFile.uploaded, 'string');
});

test('list filters entries by read permission using longest-prefix semantics', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const seeder = ctxOf(makeCaller('', fullPermissions()));
  await files.put('media/public/a.txt', encoder.encode('a'), {}, seeder);
  await files.put('media/private/secret.txt', encoder.encode('s'), {}, seeder);
  await files.put('docs/readme.md', encoder.encode('r'), {}, seeder);

  const partial = ctxOf(
    makeCaller('user', {
      tables: {},
      folders: { '*': ['read'], 'media/private/': [] },
    }),
  );
  const root = await files.list('', {}, partial);
  assert.deepEqual(
    root.entries.map((e) => e.key),
    ['docs/', 'media/'],
  );
  const media = await files.list('media/', {}, partial);
  assert.deepEqual(
    media.entries.map((e) => e.key),
    ['media/public/'],
  );
  const publicDir = await files.list('media/public/', {}, partial);
  assert.deepEqual(
    publicDir.entries.map((e) => e.key),
    ['media/public/a.txt'],
  );
  // Explicit empty action list on the longer prefix denies the directory.
  await rejectsHttp(files.list('media/private/', {}, partial), 403, 'FORBIDDEN');

  const docsOnly = ctxOf(makeCaller('user', { tables: {}, folders: { 'docs/': ['read'] } }));
  const docs = await files.list('docs/', {}, docsOnly);
  assert.deepEqual(
    docs.entries.map((e) => [e.name, e.key, e.isFolder]),
    [['readme.md', 'docs/readme.md', false]],
  );
});

test('list clamps limit: default 200, minimum 1, maximum 1000', async () => {
  const base = createMemoryBlob();
  const { blob, calls } = spyBlob(base);
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  const listCalls = () => calls.filter((c) => c.method === 'list');

  await files.list('', {}, ctx);
  await files.list('', { limit: 0 }, ctx);
  await files.list('', { limit: -25 }, ctx);
  await files.list('', { limit: 500 }, ctx);
  await files.list('', { limit: 1001 }, ctx);
  await files.list('', { limit: 1000 }, ctx);

  const limits = listCalls().map((c) => (c.args[0] as { limit?: number }).limit);
  assert.deepEqual(limits, [200, 1, 1, 500, 1000, 1000]);

  const firstOpts = listCalls()[0].args[0] as {
    prefix?: string;
    cursor?: string;
    delimiter?: string;
    limit?: number;
  };
  assert.equal(firstOpts.prefix, '');
  assert.equal(firstOpts.cursor, undefined);
  assert.equal(firstOpts.delimiter, '/');
});

test('list limit validation and truncation', async () => {
  const base = createMemoryBlob();
  const { blob, calls } = spyBlob(base);
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  const listCalls = () => calls.filter((c) => c.method === 'list');

  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    await rejectsHttp(files.list('', { limit: bad }, ctx), 400, 'VALIDATION');
  }
  assert.equal(listCalls().length, 0, 'blob.list must not be called for invalid limits');

  await files.list('', { limit: 1.9 }, ctx);
  await files.list('', { limit: 0 }, ctx);
  await files.list('', { limit: -5 }, ctx);
  await files.list('', { limit: 100000 }, ctx);
  await files.list('', {}, ctx);
  await files.list('', { limit: 42 }, ctx);

  const limits = listCalls().map((c) => (c.args[0] as { limit?: number }).limit);
  assert.deepEqual(limits, [1, 1, 1, 1000, 200, 42]);
});

test('list paginates with cursor pass-through and returns store cursor', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));
  for (const name of ['a.txt', 'b.txt', 'c.txt']) {
    await files.put(name, encoder.encode(name), {}, ctx);
  }

  const page1 = await files.list('', { limit: 2 }, ctx);
  assert.deepEqual(
    page1.entries.map((e) => e.name),
    ['a.txt', 'b.txt'],
  );
  assert.equal(typeof page1.cursor, 'string');

  const page2 = await files.list('', { cursor: page1.cursor ?? undefined, limit: 2 }, ctx);
  assert.deepEqual(
    page2.entries.map((e) => e.name),
    ['c.txt'],
  );
  assert.equal(page2.cursor, null);

  // Verify the cursor is forwarded verbatim to the blob store.
  const seen: Array<{ cursor?: string }> = [];
  const stub: BlobStore = {
    ...createMemoryBlob(),
    async list(opts) {
      seen.push({ cursor: opts.cursor });
      return { items: [], prefixes: [], cursor: 'next-opaque' };
    },
  };
  const stubFiles = createFileService({ blob: stub });
  const stubResult = await stubFiles.list('media', { cursor: 'opaque-token', limit: 3 }, ctx);
  assert.equal(stubResult.cursor, 'next-opaque');
  assert.deepEqual(seen, [{ cursor: 'opaque-token' }]);
});

test('list normalizes dir prefix before permission check, hook, and blob.list', async () => {
  const seenPrefixes: Array<string | undefined> = [];
  const blob: BlobStore = {
    ...createMemoryBlob(),
    async list(opts) {
      seenPrefixes.push(opts.prefix);
      return { items: [], prefixes: [], cursor: null };
    },
  };
  const hookCtxs: BeforeCtx<'files.list'>[] = [];
  const hooks = createHookRegistry({
    user: [
      {
        event: 'files.list',
        before(ctx) {
          hookCtxs.push(ctx);
        },
      },
    ],
  });
  const files = createFileService({ blob, hooks });
  const caller = makeCaller('', fullPermissions());
  await files.list('/media', {}, ctxOf(caller));
  await files.list('/media/', {}, ctxOf(caller));
  await files.list('/', {}, ctxOf(caller));

  assert.deepEqual(seenPrefixes, ['media/', 'media/', '']);
  assert.deepEqual(
    hookCtxs.map((h) => [h.event, h.input.prefix]),
    [
      ['files.list', 'media/'],
      ['files.list', 'media/'],
      ['files.list', ''],
    ],
  );
  for (const h of hookCtxs) {
    assert.equal('key' in h.input, false);
    assert.equal(h.caller, caller);
  }
});

test('file hooks are called after permission checks with normalized key and event', async () => {
  const blob = createMemoryBlob();
  const hookCtxs: Array<
    BeforeCtx<'files.write'> | BeforeCtx<'files.read'> | BeforeCtx<'files.delete'>
  > = [];
  const hooks = createHookRegistry({
    user: [
      {
        event: 'files.write',
        before(ctx) {
          hookCtxs.push(ctx);
        },
      },
      {
        event: 'files.read',
        before(ctx) {
          hookCtxs.push(ctx);
        },
      },
      {
        event: 'files.delete',
        before(ctx) {
          hookCtxs.push(ctx);
        },
      },
    ],
  });
  const files = createFileService({ blob, hooks });
  const caller = makeCaller('', fullPermissions());
  const request = new Request('https://example.test/admin/files/media/a.txt');
  const ctx = ctxOf(caller, request);

  await files.put('/media/a.txt', encoder.encode('abc'), {}, ctx);
  await files.head('media/a.txt', ctx);
  await files.get('media/a.txt', ctx);
  await files.delete('media/a.txt', ctx);

  assert.deepEqual(
    hookCtxs.map((h) => h.event),
    ['files.write', 'files.read', 'files.read', 'files.delete'],
  );
  assert.deepEqual(
    hookCtxs
      .filter((h): h is BeforeCtx<'files.read'> => h.event === 'files.read')
      .map((h) => h.input.kind),
    ['head', 'get'],
  );
  for (const h of hookCtxs) {
    assert.equal(h.input.key, 'media/a.txt');
    assert.equal('prefix' in h.input, false);
    assert.equal(h.caller, caller);
    assert.equal(h.request, request);
  }
});

test('permission denial happens before files.* hook', async () => {
  const hookCtxs: FileHookCtx[] = [];
  const blob = createMemoryBlob();
  const files = createFileService({ blob, hooks: createHookRegistry({ user: [filesHook((c) => void hookCtxs.push(c))] }) });
  const deniedCtx = ctxOf(authCaller());

  await rejectsHttp(files.head('a.txt', deniedCtx), 403, 'FORBIDDEN');
  await rejectsHttp(files.get('a.txt', deniedCtx), 403, 'FORBIDDEN');
  await rejectsHttp(files.put('a.txt', encoder.encode('x'), {}, deniedCtx), 403, 'FORBIDDEN');
  await rejectsHttp(files.delete('a.txt', deniedCtx), 403, 'FORBIDDEN');
  await rejectsHttp(files.list('', {}, deniedCtx), 403, 'FORBIDDEN');
  await rejectsHttp(files.list('media/', {}, deniedCtx), 403, 'FORBIDDEN');
  assert.equal(hookCtxs.length, 0);

  // Invalid paths also fail before the hook.
  const validCtx = ctxOf(makeCaller('', fullPermissions()));
  await rejectsHttp(files.head('..', validCtx), 400, 'VALIDATION');
  await rejectsHttp(files.list('..', {}, validCtx), 400, 'VALIDATION');
  assert.equal(hookCtxs.length, 0);
});

test('files.* before throwing HttpError denies the operation before any blob op', async () => {
  const base = createMemoryBlob();
  const { blob, calls } = spyBlob(base);
  const error = new HttpError(403, 'FORBIDDEN', 'blocked by hook');
  const hooks = createHookRegistry({
    user: [
      filesHook(() => {
        throw error;
      }),
    ],
  });
  const files = createFileService({ blob, hooks });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  await assert.rejects(files.head('a.txt', ctx), (err: unknown) => err === error);
  await assert.rejects(files.get('a.txt', ctx), (err: unknown) => err === error);
  await assert.rejects(files.put('a.txt', encoder.encode('x'), {}, ctx), (err: unknown) => err === error);
  await assert.rejects(files.delete('a.txt', ctx), (err: unknown) => err === error);
  await assert.rejects(files.list('', {}, ctx), (err: unknown) => err === error);
  assert.equal(calls.length, 0);
  assert.equal(await base.head('a.txt'), null);
});

test('object ops never call blob.list; list calls it once with delimiter', async () => {
  const base = createMemoryBlob();
  const { blob, calls } = spyBlob(base);
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  await files.put('a.txt', encoder.encode('a'), {}, ctx);
  await files.head('a.txt', ctx);
  await files.get('a.txt', ctx);
  await files.delete('a.txt', ctx);
  assert.equal(calls.filter((c) => c.method === 'list').length, 0);

  await files.list('', {}, ctx);
  const listCalls = calls.filter((c) => c.method === 'list');
  assert.equal(listCalls.length, 1);
  const opts = listCalls[0].args[0] as { prefix?: string; delimiter?: string; limit?: number };
  assert.equal(opts.prefix, '');
  assert.equal(opts.delimiter, '/');
  assert.equal(opts.limit, 200);
});

test('put falls back to head when driver returns no metadata and errors when still missing', async () => {
  const base = createMemoryBlob();
  const noReturnBlob: BlobStore = {
    ...base,
    async put(key, body, meta) {
      await base.put(key, body, meta);
      return undefined as unknown as BlobMeta;
    },
  };
  const files = createFileService({ blob: noReturnBlob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));
  const meta = await files.put('fallback.txt', encoder.encode('abc'), {}, ctx);
  assert.equal(meta.key, 'fallback.txt');
  assert.equal(meta.size, 3);

  const emptyBlob: BlobStore = {
    ...base,
    async put() {
      return undefined as unknown as BlobMeta;
    },
    async head() {
      return null;
    },
  };
  const brokenFiles = createFileService({ blob: emptyBlob });
  await rejectsHttp(brokenFiles.put('missing.txt', encoder.encode('x'), {}, ctx), 500, 'INTERNAL');
});

test('put omits undefined meta fields and forwards defined ones to the blob store', async () => {
  const base = createMemoryBlob();
  const seenMeta: Array<{ contentType?: string; custom?: Record<string, string> } | undefined> = [];
  const blob: BlobStore = {
    ...base,
    put(key, body, meta) {
      seenMeta.push(meta);
      return base.put(key, body, meta);
    },
  };
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));
  await files.put('empty-meta.txt', encoder.encode('x'), {}, ctx);
  await files.put('typed.txt', encoder.encode('x'), { contentType: 'text/plain' }, ctx);
  await files.put('custom.txt', encoder.encode('x'), { custom: { k: 'v' } }, ctx);

  assert.deepEqual(seenMeta[0], {});
  assert.deepEqual(seenMeta[1], { contentType: 'text/plain' });
  assert.deepEqual(seenMeta[2], { custom: { k: 'v' } });
});

test('get returns BlobObject from store unchanged (including body stream)', async () => {
  const base = createMemoryBlob();
  const files = createFileService({ blob: base });
  const ctx = ctxOf(makeCaller('', fullPermissions()));
  await files.put('a.txt', encoder.encode('abc'), { contentType: 'text/plain' }, ctx);
  const obj: BlobObject | null = await files.get('a.txt', ctx);
  assert.ok(obj);
  assert.equal(obj.key, 'a.txt');
  assert.equal(obj.contentType, 'text/plain');
  assert.equal(await readText(obj.body), 'abc');
});

test('list hides dotfiles and dot-folders by default; includeHidden exposes them', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const full = ctxOf(makeCaller('', fullPermissions()));

  await files.put('.keep', encoder.encode(''), {}, full);
  await files.put('a.txt', encoder.encode('a'), {}, full);
  await files.put('.hidden/secret.txt', encoder.encode('s'), {}, full);
  await files.put('docs/.keep', encoder.encode(''), {}, full);
  await files.put('docs/a.txt', encoder.encode('a'), {}, full);

  const rootDefault = await files.list('', {}, full);
  assert.deepEqual(
    rootDefault.entries.map((e) => e.key),
    ['docs/', 'a.txt'],
  );
  const rootHiddenFalse = await files.list('', { includeHidden: false }, full);
  assert.deepEqual(
    rootHiddenFalse.entries.map((e) => e.key),
    ['docs/', 'a.txt'],
  );
  const rootAll = await files.list('', { includeHidden: true }, full);
  assert.deepEqual(
    rootAll.entries.map((e) => e.key),
    ['.hidden/', 'docs/', '.keep', 'a.txt'],
  );

  const docsDefault = await files.list('docs/', {}, full);
  assert.deepEqual(
    docsDefault.entries.map((e) => e.key),
    ['docs/a.txt'],
  );
  const docsAll = await files.list('docs/', { includeHidden: true }, full);
  assert.deepEqual(
    docsAll.entries.map((e) => e.key),
    ['docs/.keep', 'docs/a.txt'],
  );

  // Direct object operations on dotfile keys are unchanged.
  await files.put('.direct', encoder.encode('d'), {}, full);
  assert.equal((await files.head('.direct', full))?.key, '.direct');
  const directObj = await files.get('.direct', full);
  assert.ok(directObj);
  assert.equal(await readText(directObj.body), 'd');
  assert.equal(await files.delete('.direct', full), true);
});

test('list includeHidden still applies permission filtering', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const full = ctxOf(makeCaller('', fullPermissions()));
  await files.put('.keep', encoder.encode(''), {}, full);
  await files.put('.hidden/secret.txt', encoder.encode('s'), {}, full);
  await files.put('docs/a.txt', encoder.encode('a'), {}, full);
  await files.put('media/b.txt', encoder.encode('b'), {}, full);

  const partial = ctxOf(
    makeCaller('user', {
      tables: {},
      folders: { '*': ['read'], '.hidden/': [] },
    }),
  );
  const rootDefault = await files.list('', {}, partial);
  assert.deepEqual(
    rootDefault.entries.map((e) => e.key),
    ['docs/', 'media/'],
  );
  const rootAll = await files.list('', { includeHidden: true }, partial);
  assert.deepEqual(
    rootAll.entries.map((e) => e.key),
    ['docs/', 'media/', '.keep'],
  );

  const docsOnly = ctxOf(makeCaller('user', { tables: {}, folders: { 'docs/': ['read'] } }));
  const rootDocsOnly = await files.list('', { includeHidden: true }, docsOnly);
  assert.deepEqual(
    rootDocsOnly.entries.map((e) => e.key),
    ['docs/'],
  );
  const docsAll = await files.list('docs/', { includeHidden: true }, docsOnly);
  assert.deepEqual(
    docsAll.entries.map((e) => e.key),
    ['docs/a.txt'],
  );
  await rejectsHttp(files.list('media/', { includeHidden: true }, docsOnly), 403, 'FORBIDDEN');
});

test('list hidden filtering preserves store cursor and may yield short/empty pages', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));
  for (const name of ['.a', '.b', 'x.txt', 'y.txt']) {
    await files.put(name, encoder.encode(name), {}, ctx);
  }

  const firstDefault = await files.list('', { limit: 1 }, ctx);
  assert.deepEqual(firstDefault.entries, []);
  assert.equal(typeof firstDefault.cursor, 'string');

  const collectedDefault: string[] = [];
  let cursor = firstDefault.cursor ?? undefined;
  let guard = 0;
  while (cursor !== undefined && guard++ < 10) {
    const page = await files.list('', { limit: 1, cursor }, ctx);
    for (const entry of page.entries) {
      assert.equal(entry.name.startsWith('.'), false);
      collectedDefault.push(entry.key);
    }
    cursor = page.cursor ?? undefined;
  }
  assert.deepEqual(collectedDefault, ['x.txt', 'y.txt']);

  const collectedAll: string[] = [];
  let pageAll = await files.list('', { limit: 1, includeHidden: true }, ctx);
  collectedAll.push(...pageAll.entries.map((e) => e.key));
  let cursorAll = pageAll.cursor ?? undefined;
  guard = 0;
  while (cursorAll !== undefined && guard++ < 10) {
    pageAll = await files.list('', { limit: 1, cursor: cursorAll, includeHidden: true }, ctx);
    collectedAll.push(...pageAll.entries.map((e) => e.key));
    cursorAll = pageAll.cursor ?? undefined;
  }
  assert.deepEqual(collectedAll, ['.a', '.b', 'x.txt', 'y.txt']);
});

test('move copies object with contentType/custom metadata and deletes source', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  await files.put(
    'src/a.txt',
    encoder.encode('hello'),
    { contentType: 'text/plain', custom: { owner: 'alice', tag: 'x' } },
    ctx,
  );
  const moved = await files.move('/src/a.txt', '/dest/b.txt', {}, ctx);
  assert.equal(moved.key, 'dest/b.txt');
  assert.equal(moved.size, 5);
  assert.equal(moved.contentType, 'text/plain');
  assert.deepEqual(moved.custom, { owner: 'alice', tag: 'x' });
  assert.equal(await files.head('src/a.txt', ctx), null);
  const dest = await files.get('dest/b.txt', ctx);
  assert.ok(dest);
  assert.equal(await readText(dest.body), 'hello');
});

test('move rejects identical normalized paths and invalid paths', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const full = ctxOf(makeCaller('', fullPermissions()));
  const anon = ctxOf(anonCaller());

  await files.put('a.txt', encoder.encode('a'), {}, full);
  await rejectsHttp(files.move('a.txt', 'a.txt', {}, full), 400, 'VALIDATION');
  await rejectsHttp(files.move('/a.txt', 'a.txt', {}, full), 400, 'VALIDATION');

  const invalidPairs: Array<[string, string]> = [
    ['', 'b.txt'],
    ['a.txt', ''],
    ['../a.txt', 'b.txt'],
    ['a.txt', 'dest/'],
    ['a//b.txt', 'c.txt'],
    ['a.txt', 'a/../b.txt'],
  ];
  for (const [from, to] of invalidPairs) {
    await rejectsHttp(files.move(from, to, {}, full), 400, 'VALIDATION');
    // Path validation precedes permission checks.
    await rejectsHttp(files.move(from, to, {}, anon), 400, 'VALIDATION');
  }
});

test('move returns 404 when source is missing', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));
  await rejectsHttp(files.move('missing.txt', 'dest.txt', {}, ctx), 404, 'NOT_FOUND');
});

test('move rejects existing destination 409 unless overwrite true', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));
  await files.put('src.txt', encoder.encode('source'), { contentType: 'text/plain' }, ctx);
  await files.put('dest.txt', encoder.encode('dest-old'), { contentType: 'text/custom' }, ctx);

  await rejectsHttp(files.move('src.txt', 'dest.txt', {}, ctx), 409, 'CONFLICT');
  await rejectsHttp(files.move('src.txt', 'dest.txt', { overwrite: false }, ctx), 409, 'CONFLICT');

  const srcBefore = await files.get('src.txt', ctx);
  assert.ok(srcBefore);
  assert.equal(await readText(srcBefore.body), 'source');
  const destBefore = await files.get('dest.txt', ctx);
  assert.ok(destBefore);
  assert.equal(await readText(destBefore.body), 'dest-old');

  const moved = await files.move('src.txt', 'dest.txt', { overwrite: true }, ctx);
  assert.equal(moved.key, 'dest.txt');
  assert.equal(moved.contentType, 'text/plain');
  assert.equal(await files.head('src.txt', ctx), null);
  const destAfter = await files.get('dest.txt', ctx);
  assert.ok(destAfter);
  assert.equal(await readText(destAfter.body), 'source');
});

test('move permission matrix: source read+delete, destination write; anon 401 vs auth 403', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const seeder = ctxOf(makeCaller('', fullPermissions()));
  await files.put('src/a.txt', encoder.encode('a'), {}, seeder);

  // Allowed with read+delete on source and write on destination (no dest read needed).
  const mover = ctxOf(
    makeCaller('mover', {
      tables: {},
      folders: { 'src/': ['read', 'delete'], 'dest/': ['write'] },
    }),
  );
  const moved = await files.move('src/a.txt', 'dest/b.txt', {}, mover);
  assert.equal(moved.key, 'dest/b.txt');
  assert.ok(await files.head('dest/b.txt', seeder));

  // Re-seed the source for denial cases (destination does not exist).
  await files.put('src/a.txt', encoder.encode('a'), {}, seeder);
  const deniedPermissions: RolePermissions[] = [
    { tables: {}, folders: {} },
    { tables: {}, folders: { 'src/': ['read'] } },
    { tables: {}, folders: { 'src/': ['delete'] } },
    { tables: {}, folders: { 'src/': ['read', 'delete'] } },
    { tables: {}, folders: { 'src/': ['read', 'delete'], 'dest/': ['read'] } },
  ];
  for (const permissions of deniedPermissions) {
    await rejectsHttp(
      files.move('src/a.txt', 'dest/c.txt', {}, ctxOf(anonCaller(permissions))),
      401,
      'UNAUTHENTICATED',
    );
    await rejectsHttp(
      files.move('src/a.txt', 'dest/c.txt', {}, ctxOf(authCaller(permissions))),
      403,
      'FORBIDDEN',
    );
  }
  assert.ok(await files.head('src/a.txt', seeder));
  assert.equal(await files.head('dest/c.txt', seeder), null);
});

test('move invokes files.move once with input from/to and denial stops blob ops', async () => {
  const base = createMemoryBlob();
  const { blob, calls } = spyBlob(base);
  const seen: BeforeCtx<'files.move'>[] = [];
  const hooks = createHookRegistry({
    user: [
      {
        event: 'files.move',
        before(hookCtx) {
          seen.push(hookCtx);
        },
      },
    ],
  });
  const files = createFileService({ blob, hooks });
  const caller = makeCaller('', fullPermissions());
  const request = new Request('https://example.test/files/move');
  const ctx = ctxOf(caller, request);

  await files.put('src.txt', encoder.encode('x'), {}, ctx);
  seen.length = 0;
  calls.length = 0;

  const meta = await files.move('src.txt', 'dest.txt', {}, ctx);
  assert.equal(meta.key, 'dest.txt');
  assert.equal(seen.length, 1);
  const hookCtx = seen[0]!;
  assert.equal(hookCtx.event, 'files.move');
  assert.equal(hookCtx.input.from, 'src.txt');
  assert.equal(hookCtx.input.to, 'dest.txt');
  assert.equal(hookCtx.caller, caller);
  assert.equal(hookCtx.request, request);
  assert.equal('key' in hookCtx.input, false);
  assert.equal('prefix' in hookCtx.input, false);
  assert.ok(calls.some((c) => c.method === 'put' && c.args[0] === 'dest.txt'));
  assert.ok(calls.some((c) => c.method === 'delete' && c.args[0] === 'src.txt'));

  // Hook denial throws before any blob operation.
  const base2 = createMemoryBlob();
  const spy2 = spyBlob(base2);
  await base2.put('src.txt', encoder.encode('s'), { contentType: 'text/plain' });
  const blocking = createFileService({
    blob: spy2.blob,
    hooks: createHookRegistry({
      user: [
        {
          event: 'files.move',
          before() {
            throw new HttpError(403, 'FORBIDDEN', 'blocked by hook');
          },
        },
      ],
    }),
  });
  await rejectsHttp(
    blocking.move('src.txt', 'dest.txt', {}, ctxOf(caller)),
    403,
    'FORBIDDEN',
  );
  assert.equal(spy2.calls.length, 0);
  assert.ok(await base2.head('src.txt'));
  assert.equal(await base2.head('dest.txt'), null);
});

test('move leaves source intact when destination put fails', async () => {
  const base = createMemoryBlob();
  const blob: BlobStore = {
    ...base,
    async put(key, body, meta) {
      if (key === 'dest.txt') throw new Error('put failed');
      return base.put(key, body, meta);
    },
  };
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));
  await files.put(
    'src.txt',
    encoder.encode('source'),
    { contentType: 'text/plain', custom: { k: 'v' } },
    ctx,
  );

  await assert.rejects(files.move('src.txt', 'dest.txt', {}, ctx), /put failed/);
  assert.equal(await files.head('dest.txt', ctx), null);
  const src = await files.head('src.txt', ctx);
  assert.ok(src);
  assert.equal(src.contentType, 'text/plain');
  assert.deepEqual(src.custom, { k: 'v' });
  const srcObj = await files.get('src.txt', ctx);
  assert.ok(srcObj);
  assert.equal(await readText(srcObj.body), 'source');
});

test('move falls back to head after put and returns minimal meta if still missing', async () => {
  const base = createMemoryBlob();
  const noReturn: BlobStore = {
    ...base,
    async put(key, body, meta) {
      await base.put(key, body, meta);
      return undefined as unknown as BlobMeta;
    },
  };
  const files = createFileService({ blob: noReturn });
  const ctx = ctxOf(makeCaller('', fullPermissions()));
  await files.put(
    't1/src.txt',
    encoder.encode('abc'),
    { contentType: 'text/plain', custom: { a: 'b' } },
    ctx,
  );
  const meta = await files.move('t1/src.txt', 't1/dest.txt', {}, ctx);
  assert.equal(meta.key, 't1/dest.txt');
  assert.equal(meta.size, 3);
  assert.equal(meta.contentType, 'text/plain');
  assert.deepEqual(meta.custom, { a: 'b' });
  assert.equal(await base.head('t1/src.txt'), null);

  const headless: BlobStore = {
    async head(key) {
      return key === 't2/src.txt' ? { key, size: 3, etag: 'e', custom: { a: 'b' } } : null;
    },
    async get(key) {
      if (key !== 't2/src.txt') return null;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('abc'));
          controller.close();
        },
      });
      return { key, size: 3, etag: 'e', body };
    },
    async put() {
      return undefined as unknown as BlobMeta;
    },
    async delete() {
      return true;
    },
    async list() {
      return { items: [], prefixes: [], cursor: null };
    },
  };
  const headlessFiles = createFileService({ blob: headless });
  const minimal = await headlessFiles.move('t2/src.txt', 't2/dest.txt', {}, ctx);
  assert.deepEqual(minimal, { key: 't2/dest.txt', size: 3 });
});

test('put without preconditions does not head; conditional put heads without read permission and rejects before put', async () => {
  const base = createMemoryBlob();
  const spy = spyBlob(base);
  const hookCtxs: BeforeCtx<'files.write'>[] = [];
  const files = createFileService({
    blob: spy.blob,
    hooks: createHookRegistry({
      user: [
        {
          event: 'files.write',
          before(c) {
            hookCtxs.push(c);
          },
        },
      ],
    }),
  });
  const full = ctxOf(makeCaller('', fullPermissions()));
  await files.put('plain.txt', encoder.encode('x'), {}, full);
  assert.equal(spy.calls.filter((c) => c.method === 'head').length, 0);

  const meta = await files.put('pre/a.txt', encoder.encode('v1'), {}, full);
  const writer = ctxOf(makeCaller('writer', { tables: {}, folders: { 'pre/': ['write'] } }));
  spy.calls.length = 0;
  hookCtxs.length = 0;

  await rejectsHttp(
    files.put('pre/a.txt', encoder.encode('v2'), {}, writer, { ifNoneMatch: '*' }),
    412,
    'PRECONDITION_FAILED',
  );
  assert.deepEqual(
    spy.calls.map((c) => c.method),
    ['head'],
  );
  assert.equal(spy.calls[0]!.args[0], 'pre/a.txt');
  assert.equal(hookCtxs.length, 1);
  assert.equal(hookCtxs[0]!.event, 'files.write');
  assert.equal(hookCtxs[0]!.input.key, 'pre/a.txt');
  const unchanged = await files.get('pre/a.txt', full);
  assert.ok(unchanged);
  assert.equal(await readText(unchanged.body), 'v1');

  const replaced = await files.put('pre/a.txt', encoder.encode('v2'), {}, writer, {
    ifMatch: `"${meta.etag}"`,
  });
  assert.equal(replaced.size, 2);
});

test('conditional put failure does not consume a stream body or call blob.put', async () => {
  const base = createMemoryBlob();
  await base.put('exists.txt', encoder.encode('orig'), { contentType: 'text/plain' });
  let putCalls = 0;
  const blob: BlobStore = {
    ...base,
    put(key, body, meta) {
      putCalls++;
      return base.put(key, body, meta);
    },
  };
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls++;
        controller.enqueue(encoder.encode('replacement'));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  await rejectsHttp(
    files.put('exists.txt', body, {}, ctx, { ifNoneMatch: '*' }),
    412,
    'PRECONDITION_FAILED',
  );
  assert.equal(pulls, 0);
  assert.equal(putCalls, 0);
  const current = await files.get('exists.txt', ctx);
  assert.ok(current);
  assert.equal(await readText(current.body), 'orig');
});

test('movePrefix moves multiple nested objects and hidden/.keep entries preserving metadata', async () => {
  const blob = createMemoryBlob();
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  await files.put('src/a.txt', encoder.encode('A'), { contentType: 'text/plain', custom: { owner: 'alice' } }, ctx);
  await files.put('src/nested/b.txt', encoder.encode('B'), { contentType: 'text/custom', custom: { k: 'v' } }, ctx);
  await files.put('src/.keep', encoder.encode(''), {}, ctx);
  await files.put('src/.hidden/c.bin', encoder.encode('C'), { contentType: 'application/octet-stream' }, ctx);
  await files.put('other.txt', encoder.encode('O'), {}, ctx);

  const result = await files.movePrefix('src/', 'dest/', {}, ctx);
  assert.equal(result.nextCursor, null);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(
    result.moved.map((m) => [m.from, m.to]),
    [
      ['src/.hidden/c.bin', 'dest/.hidden/c.bin'],
      ['src/.keep', 'dest/.keep'],
      ['src/a.txt', 'dest/a.txt'],
      ['src/nested/b.txt', 'dest/nested/b.txt'],
    ],
  );

  for (const key of ['src/a.txt', 'src/nested/b.txt', 'src/.keep', 'src/.hidden/c.bin']) {
    assert.equal(await blob.head(key), null);
  }
  assert.ok(await blob.head('other.txt'));
  assert.ok(await blob.head('dest/.keep'));

  const a = await files.head('dest/a.txt', ctx);
  assert.ok(a);
  assert.equal(a.contentType, 'text/plain');
  assert.deepEqual(a.custom, { owner: 'alice' });
  const aObj = await files.get('dest/a.txt', ctx);
  assert.ok(aObj);
  assert.equal(await readText(aObj.body), 'A');

  const b = await files.head('dest/nested/b.txt', ctx);
  assert.ok(b);
  assert.equal(b.contentType, 'text/custom');
  assert.deepEqual(b.custom, { k: 'v' });
});

test('movePrefix validates limit and cursor before blob calls', async () => {
  const base = createMemoryBlob();
  const { blob, calls } = spyBlob(base);
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  for (const limit of [0, -1, 1.5, 1001, Number.NaN, Number.POSITIVE_INFINITY]) {
    await rejectsHttp(files.movePrefix('src/', 'dest/', { limit }, ctx), 400, 'VALIDATION');
  }
  await rejectsHttp(
    files.movePrefix('src/', 'dest/', { limit: '2' as unknown as number }, ctx),
    400,
    'VALIDATION',
  );
  await rejectsHttp(files.movePrefix('src/', 'dest/', { cursor: '' }, ctx), 400, 'VALIDATION');
  await rejectsHttp(
    files.movePrefix('src/', 'dest/', { cursor: 1 as unknown as string }, ctx),
    400,
    'VALIDATION',
  );
  assert.equal(calls.length, 0);
});

test('movePrefix RBAC preflight per key: source read+delete, destination write, nested deny; anon 401 vs auth 403 with zero writes', async () => {
  const base = createMemoryBlob();
  await base.put('src/a.txt', encoder.encode('a'));
  await base.put('src/private/b.txt', encoder.encode('b'));
  const { blob, calls } = spyBlob(base);
  const files = createFileService({ blob });

  const deniedPermissions: RolePermissions[] = [
    { tables: {}, folders: {} },
    // missing source read
    { tables: {}, folders: { 'src/': ['delete'], 'dest/': ['write'] } },
    // missing source delete
    { tables: {}, folders: { 'src/': ['read'], 'dest/': ['write'] } },
    // missing destination write
    { tables: {}, folders: { 'src/': ['read', 'delete'], 'dest/': ['read'] } },
    // nested source read denied (longest-prefix override)
    {
      tables: {},
      folders: {
        'src/': ['read', 'delete'],
        'dest/': ['write'],
        'src/private/': ['delete'],
      },
    },
    // nested destination write denied
    {
      tables: {},
      folders: {
        'src/': ['read', 'delete'],
        'dest/': ['write'],
        'dest/private/': [],
      },
    },
  ];

  for (const permissions of deniedPermissions) {
    calls.length = 0;
    await rejectsHttp(
      files.movePrefix('src/', 'dest/', {}, ctxOf(anonCaller(permissions))),
      401,
      'UNAUTHENTICATED',
    );
    assert.deepEqual(
      calls.filter((c) => c.method === 'put' || c.method === 'delete'),
      [],
      'no writes on anon denial',
    );
    calls.length = 0;
    await rejectsHttp(
      files.movePrefix('src/', 'dest/', {}, ctxOf(authCaller(permissions))),
      403,
      'FORBIDDEN',
    );
    assert.deepEqual(
      calls.filter((c) => c.method === 'put' || c.method === 'delete'),
      [],
      'no writes on auth denial',
    );
  }
  assert.ok(await base.head('src/a.txt'));
  assert.ok(await base.head('src/private/b.txt'));
  assert.equal(await base.head('dest/a.txt'), null);
  assert.equal(await base.head('dest/private/b.txt'), null);

  // Exact permission set succeeds (read+delete source, write destination).
  const allowed = ctxOf(
    makeCaller('mover', {
      tables: {},
      folders: { 'src/': ['read', 'delete'], 'dest/': ['write'] },
    }),
  );
  const result = await files.movePrefix('src/', 'dest/', {}, allowed);
  assert.equal(result.moved.length, 2);
  assert.deepEqual(result.failed, []);
  assert.ok(await base.head('dest/a.txt'));
  assert.ok(await base.head('dest/private/b.txt'));
});

test('movePrefix runs files.move before once per plan before any write; hook denial aborts whole batch', async () => {
  const base = createMemoryBlob();
  await base.put('src/a.txt', encoder.encode('a'), { contentType: 'text/plain' });
  await base.put('src/b.txt', encoder.encode('b'), { contentType: 'text/plain' });
  const events: string[] = [];
  const hookCtxs: BeforeCtx<'files.move'>[] = [];
  const blob: BlobStore = {
    ...base,
    put(key, body, meta) {
      events.push(`put:${key}`);
      return base.put(key, body, meta);
    },
    delete(key) {
      events.push(`delete:${key}`);
      return base.delete(key);
    },
  };
  const caller = makeCaller('', fullPermissions());
  const request = new Request('https://example.test/files/move');
  const files = createFileService({
    blob,
    hooks: createHookRegistry({
      user: [
        {
          event: 'files.move',
          before(c) {
            hookCtxs.push(c);
            events.push(`hook:move:${c.input.from}`);
          },
        },
      ],
    }),
  });

  const result = await files.movePrefix('src/', 'dest/', {}, ctxOf(caller, request));
  assert.equal(result.moved.length, 2);
  assert.deepEqual(events, [
    'hook:move:src/a.txt',
    'hook:move:src/b.txt',
    'put:dest/a.txt',
    'delete:src/a.txt',
    'put:dest/b.txt',
    'delete:src/b.txt',
  ]);
  assert.deepEqual(
    hookCtxs.map((h) => [h.event, h.input.from, h.input.to]),
    [
      ['files.move', 'src/a.txt', 'dest/a.txt'],
      ['files.move', 'src/b.txt', 'dest/b.txt'],
    ],
  );
  for (const h of hookCtxs) {
    assert.equal('key' in h.input, false);
    assert.equal('prefix' in h.input, false);
  }
  for (const h of hookCtxs) {
    assert.equal(h.caller, caller);
    assert.equal(h.request, request);
  }

  // Hook denial on the second plan aborts the whole batch before any write.
  const base2 = createMemoryBlob();
  await base2.put('src/a.txt', encoder.encode('a'));
  await base2.put('src/b.txt', encoder.encode('b'));
  const { blob: spy2, calls: calls2 } = spyBlob(base2);
  const denyFiles = createFileService({
    blob: spy2,
    hooks: createHookRegistry({
      user: [
        {
          event: 'files.move',
          before(c) {
            if (c.input.from === 'src/b.txt') throw new HttpError(403, 'FORBIDDEN', 'blocked');
          },
        },
      ],
    }),
  });
  await rejectsHttp(
    denyFiles.movePrefix('src/', 'dest/', {}, ctxOf(caller)),
    403,
    'FORBIDDEN',
  );
  assert.deepEqual(
    calls2.filter((c) => c.method === 'put' || c.method === 'delete'),
    [],
  );
  assert.ok(await base2.head('src/a.txt'));
  assert.ok(await base2.head('src/b.txt'));
  assert.equal(await base2.head('dest/a.txt'), null);
  assert.equal(await base2.head('dest/b.txt'), null);
});

test('movePrefix conflict preflight 409 without overwrite and zero writes; overwrite true replaces', async () => {
  const base = createMemoryBlob();
  await base.put('src/a.txt', encoder.encode('new-a'), { contentType: 'text/plain', custom: { src: '1' } });
  await base.put('src/b.txt', encoder.encode('new-b'), { contentType: 'text/plain' });
  await base.put('dest/a.txt', encoder.encode('old-a'), { contentType: 'text/custom' });
  const { blob, calls } = spyBlob(base);
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  const err = await rejectsHttp(
    files.movePrefix('src/', 'dest/', { overwrite: false }, ctx),
    409,
    'CONFLICT',
  );
  assert.equal(err.message, 'destination already exists: dest/a.txt');
  assert.deepEqual(
    calls.filter((c) => c.method === 'put' || c.method === 'delete'),
    [],
  );
  assert.ok(await base.head('src/a.txt'));
  assert.ok(await base.head('src/b.txt'));
  const stillOld = await base.get('dest/a.txt');
  assert.ok(stillOld);
  assert.equal(await readText(stillOld.body), 'old-a');
  assert.equal(await base.head('dest/b.txt'), null);

  const result = await files.movePrefix('src/', 'dest/', { overwrite: true }, ctx);
  assert.equal(result.moved.length, 2);
  assert.deepEqual(result.failed, []);
  assert.equal(await base.head('src/a.txt'), null);
  assert.equal(await base.head('src/b.txt'), null);
  const replaced = await base.get('dest/a.txt');
  assert.ok(replaced);
  assert.equal(await readText(replaced.body), 'new-a');
  const replacedMeta = await base.head('dest/a.txt');
  assert.ok(replacedMeta);
  assert.equal(replacedMeta.contentType, 'text/plain');
  assert.deepEqual(replacedMeta.custom, { src: '1' });
  const destB = await base.get('dest/b.txt');
  assert.ok(destB);
  assert.equal(await readText(destB.body), 'new-b');
});

test('movePrefix paginates with cursor and limit 1 and 2, moving each key once', async () => {
  for (const limit of [1, 2]) {
    const base = createMemoryBlob();
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']) {
      await base.put(`src/${name}`, encoder.encode(name), {
        contentType: 'text/plain',
        custom: { name },
      });
    }
    const files = createFileService({ blob: base });
    const ctx = ctxOf(makeCaller('', fullPermissions()));

    const moved: string[] = [];
    const failed: unknown[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const result = await files.movePrefix(
        'src/',
        'dest/',
        cursor === undefined ? { limit } : { limit, cursor },
        ctx,
      );
      pages++;
      moved.push(...result.moved.map((m) => m.to));
      failed.push(...result.failed);
      if (result.nextCursor === null) break;
      cursor = result.nextCursor;
      assert.ok(pages < 10);
    }
    assert.equal(pages, Math.ceil(5 / limit));
    assert.deepEqual(failed, []);
    assert.deepEqual(moved, [
      'dest/a.txt',
      'dest/b.txt',
      'dest/c.txt',
      'dest/d.txt',
      'dest/e.txt',
    ]);
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']) {
      assert.equal(await base.head(`src/${name}`), null);
      const meta = await base.head(`dest/${name}`);
      assert.ok(meta);
      assert.equal(meta.contentType, 'text/plain');
      assert.deepEqual(meta.custom, { name });
      const obj = await base.get(`dest/${name}`);
      assert.ok(obj);
      assert.equal(await readText(obj.body), name);
    }
  }
});

test('movePrefix reports partial failures and continues with remaining plans', async () => {
  const base = createMemoryBlob();
  for (const name of ['a.txt', 'b.txt', 'c.txt']) {
    await base.put(`src/${name}`, encoder.encode(name), { contentType: 'text/plain' });
  }
  const blob: BlobStore = {
    ...base,
    async put(key, body, meta) {
      if (key === 'dest/b.txt') throw new Error('put boom');
      if (key === 'dest/c.txt') throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'too large');
      return base.put(key, body, meta);
    },
  };
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  const result = await files.movePrefix('src/', 'dest/', {}, ctx);
  assert.deepEqual(result.moved, [{ from: 'src/a.txt', to: 'dest/a.txt' }]);
  assert.deepEqual(result.failed, [
    { from: 'src/b.txt', to: 'dest/b.txt', code: 'INTERNAL', message: 'Internal error' },
    { from: 'src/c.txt', to: 'dest/c.txt', code: 'PAYLOAD_TOO_LARGE', message: 'too large' },
  ]);
  assert.equal(JSON.stringify(result).includes('put boom'), false);
  assert.equal(result.nextCursor, null);
  assert.ok(await base.head('dest/a.txt'));
  assert.equal(await base.head('src/a.txt'), null);
  assert.ok(await base.head('src/b.txt'));
  assert.ok(await base.head('src/c.txt'));
  assert.equal(await base.head('dest/b.txt'), null);
  assert.equal(await base.head('dest/c.txt'), null);
});

test('movePrefix reports source delete failure and missing source during execution', async () => {
  const base = createMemoryBlob();
  await base.put('src/a.txt', encoder.encode('a'));
  await base.put('src/b.txt', encoder.encode('b'));
  const blob: BlobStore = {
    ...base,
    async head(key) {
      if (key === 'src/missing.txt') return null;
      return base.head(key);
    },
    async list(opts) {
      const result = await base.list(opts);
      if (opts.prefix === 'src/' && opts.cursor === undefined) {
        return {
          ...result,
          items: [
            ...result.items,
            { key: 'src/missing.txt', size: 0 },
          ],
        };
      }
      return result;
    },
    async delete(key) {
      if (key === 'src/b.txt') return false;
      return base.delete(key);
    },
  };
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  const result = await files.movePrefix('src/', 'dest/', {}, ctx);
  assert.deepEqual(result.moved, [{ from: 'src/a.txt', to: 'dest/a.txt' }]);
  assert.deepEqual(result.failed, [
    { from: 'src/b.txt', to: 'dest/b.txt', code: 'INTERNAL', message: 'source delete failed' },
    { from: 'src/missing.txt', to: 'dest/missing.txt', code: 'NOT_FOUND', message: 'File not found' },
  ]);
  assert.ok(await base.head('dest/b.txt'));
  assert.ok(await base.head('src/b.txt'));
  assert.equal(await base.head('dest/missing.txt'), null);
});

test('deleteKeys dedupes, deletes sequentially, and reports missing keys', async () => {
  const base = createMemoryBlob();
  await base.put('a.txt', encoder.encode('a'));
  await base.put('b.txt', encoder.encode('b'));
  const { blob, calls } = spyBlob(base);
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  const result = await files.deleteKeys(['a.txt', 'a.txt', 'missing.txt', 'b.txt', 'a.txt'], ctx);
  assert.deepEqual(result.deleted, ['a.txt', 'b.txt']);
  assert.deepEqual(result.failed, [
    { key: 'missing.txt', code: 'NOT_FOUND', message: 'File not found' },
  ]);
  assert.equal(result.nextCursor, null);
  assert.deepEqual(
    calls.filter((c) => c.method === 'delete').map((c) => c.args[0]),
    ['a.txt', 'missing.txt', 'b.txt'],
  );
  assert.equal(await base.head('a.txt'), null);
  assert.equal(await base.head('b.txt'), null);
});

test('deleteKeys permission preflight any key: anon 401 / auth 403 before hooks and deletes', async () => {
  const base = createMemoryBlob();
  await base.put('pub/a.txt', encoder.encode('a'));
  await base.put('pub/private/b.txt', encoder.encode('b'));
  const { blob, calls } = spyBlob(base);
  let hookCalls = 0;
  const files = createFileService({
    blob,
    hooks: createHookRegistry({
      user: [
        {
          event: 'files.delete',
          before() {
            hookCalls++;
          },
        },
      ],
    }),
  });

  const keys = ['pub/a.txt', 'pub/private/b.txt'];
  const permissions = { tables: {}, folders: { 'pub/': ['delete'], 'pub/private/': [] } } as RolePermissions;

  await rejectsHttp(files.deleteKeys(keys, ctxOf(anonCaller(permissions))), 401, 'UNAUTHENTICATED');
  await rejectsHttp(files.deleteKeys(keys, ctxOf(authCaller(permissions))), 403, 'FORBIDDEN');
  assert.equal(hookCalls, 0);
  assert.equal(calls.length, 0, 'no blob operations before all key permission checks');
  assert.deepEqual(calls.filter((c) => c.method === 'delete'), []);
  assert.ok(await base.head('pub/a.txt'));
  assert.ok(await base.head('pub/private/b.txt'));
});

test('deleteKeys files.delete before preflight runs once per key before deletes and denial aborts batch', async () => {
  const base = createMemoryBlob();
  await base.put('a.txt', encoder.encode('a'));
  await base.put('b.txt', encoder.encode('b'));
  const events: string[] = [];
  const blob: BlobStore = {
    ...base,
    delete(key) {
      events.push(`delete:${key}`);
      return base.delete(key);
    },
  };
  const caller = makeCaller('', fullPermissions());
  const request = new Request('https://example.test/files/delete');
  const seen: BeforeCtx<'files.delete'>[] = [];
  const files = createFileService({
    blob,
    hooks: createHookRegistry({
      user: [
        {
          event: 'files.delete',
          before(c) {
            seen.push(c);
            events.push(`hook:delete:${c.input.key}`);
          },
        },
      ],
    }),
  });

  const result = await files.deleteKeys(['a.txt', 'b.txt'], ctxOf(caller, request));
  assert.deepEqual(result.deleted, ['a.txt', 'b.txt']);
  assert.deepEqual(events, ['hook:delete:a.txt', 'hook:delete:b.txt', 'delete:a.txt', 'delete:b.txt']);
  assert.deepEqual(
    seen.map((h) => [h.event, h.input.key]),
    [
      ['files.delete', 'a.txt'],
      ['files.delete', 'b.txt'],
    ],
  );
  for (const h of seen) {
    assert.equal('prefix' in h.input, false);
    assert.equal(h.caller, caller);
    assert.equal(h.request, request);
  }

  await base.put('a.txt', encoder.encode('a'));
  await base.put('b.txt', encoder.encode('b'));
  const { blob: spy2, calls: calls2 } = spyBlob(base);
  const denyFiles = createFileService({
    blob: spy2,
    hooks: createHookRegistry({
      user: [
        {
          event: 'files.delete',
          before(c) {
            if (c.input.key === 'b.txt') throw new HttpError(403, 'FORBIDDEN', 'blocked');
          },
        },
      ],
    }),
  });
  await rejectsHttp(
    denyFiles.deleteKeys(['a.txt', 'b.txt'], ctxOf(caller)),
    403,
    'FORBIDDEN',
  );
  assert.deepEqual(calls2.filter((c) => c.method === 'delete'), []);
  assert.ok(await base.head('a.txt'));
  assert.ok(await base.head('b.txt'));
});

test('deletePrefix recursively deletes hidden/.keep keys and reports partial failures', async () => {
  const base = createMemoryBlob();
  await base.put('dir/a.txt', encoder.encode('a'));
  await base.put('dir/sub/b.txt', encoder.encode('b'));
  await base.put('dir/.keep', encoder.encode(''));
  await base.put('dir/.hidden/c.txt', encoder.encode('c'));
  await base.put('dir/broken.txt', encoder.encode('x'));
  await base.put('other/x.txt', encoder.encode('x'));
  const blob: BlobStore = {
    ...base,
    async delete(key) {
      if (key === 'dir/a.txt') return false;
      if (key === 'dir/broken.txt') throw new HttpError(500, 'INTERNAL', 'delete boom');
      return base.delete(key);
    },
  };
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  const result = await files.deletePrefix('dir/', {}, ctx);
  assert.deepEqual(result.deleted, [
    'dir/.hidden/c.txt',
    'dir/.keep',
    'dir/sub/b.txt',
  ]);
  assert.deepEqual(result.failed, [
    { key: 'dir/a.txt', code: 'NOT_FOUND', message: 'File not found' },
    { key: 'dir/broken.txt', code: 'INTERNAL', message: 'delete boom' },
  ]);
  assert.equal(result.nextCursor, null);
  assert.ok(await base.head('dir/a.txt'));
  assert.ok(await base.head('dir/broken.txt'));
  assert.ok(await base.head('other/x.txt'));
  assert.equal(await base.head('dir/sub/b.txt'), null);
  assert.equal(await base.head('dir/.keep'), null);
});

test('deletePrefix paginates with limit 1', async () => {
  const base = createMemoryBlob();
  for (const name of ['a.txt', 'b.txt', 'c.txt']) {
    await base.put(`dir/${name}`, encoder.encode(name));
  }
  const files = createFileService({ blob: base });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  const deleted: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const result = await files.deletePrefix(
      'dir/',
      cursor === undefined ? { limit: 1 } : { limit: 1, cursor },
      ctx,
    );
    pages++;
    deleted.push(...result.deleted);
    assert.deepEqual(result.failed, []);
    if (result.nextCursor === null) break;
    cursor = result.nextCursor;
    assert.ok(pages < 10);
  }
  assert.equal(pages, 3);
  assert.deepEqual(deleted, ['dir/a.txt', 'dir/b.txt', 'dir/c.txt']);
  assert.equal(await base.head('dir/a.txt'), null);
  assert.equal(await base.head('dir/b.txt'), null);
  assert.equal(await base.head('dir/c.txt'), null);
});

test('deletePrefix preflight permission per key and root/hook denial behavior', async () => {
  const base = createMemoryBlob();
  await base.put('dir/a.txt', encoder.encode('a'));
  await base.put('dir/private/b.txt', encoder.encode('b'));
  const { blob, calls } = spyBlob(base);
  let hookCalls = 0;
  const files = createFileService({
    blob,
    hooks: createHookRegistry({
      user: [
        {
          event: 'files.delete',
          before() {
            hookCalls++;
          },
        },
      ],
    }),
  });
  const permissions = {
    tables: {},
    folders: { 'dir/': ['delete'], 'dir/private/': ['read'] },
  } as RolePermissions;

  await rejectsHttp(
    files.deletePrefix('dir/', {}, ctxOf(anonCaller(permissions))),
    401,
    'UNAUTHENTICATED',
  );
  await rejectsHttp(
    files.deletePrefix('dir/', {}, ctxOf(authCaller(permissions))),
    403,
    'FORBIDDEN',
  );
  assert.equal(hookCalls, 0);
  assert.deepEqual(calls.filter((c) => c.method === 'delete'), []);
  assert.ok(await base.head('dir/a.txt'));
  assert.ok(await base.head('dir/private/b.txt'));

  // Hook denial on one key aborts all deletions.
  const { blob: spy2, calls: calls2 } = spyBlob(base);
  const denyFiles = createFileService({
    blob: spy2,
    hooks: createHookRegistry({
      user: [
        {
          event: 'files.delete',
          before(c) {
            if (c.input.key === 'dir/private/b.txt') {
              throw new HttpError(403, 'FORBIDDEN', 'blocked');
            }
          },
        },
      ],
    }),
  });
  await rejectsHttp(
    denyFiles.deletePrefix('dir/', {}, ctxOf(makeCaller('', fullPermissions()))),
    403,
    'FORBIDDEN',
  );
  assert.deepEqual(calls2.filter((c) => c.method === 'delete'), []);
  assert.ok(await base.head('dir/a.txt'));
  assert.ok(await base.head('dir/private/b.txt'));
});

test('deletePrefix validates limit and cursor before blob.list', async () => {
  const base = createMemoryBlob();
  const { blob, calls } = spyBlob(base);
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  for (const limit of [0, -1, 1.5, 1001, Number.NaN, Number.POSITIVE_INFINITY]) {
    await rejectsHttp(files.deletePrefix('dir/', { limit }, ctx), 400, 'VALIDATION');
  }
  await rejectsHttp(
    files.deletePrefix('dir/', { limit: '2' as unknown as number }, ctx),
    400,
    'VALIDATION',
  );
  await rejectsHttp(files.deletePrefix('dir/', { cursor: '' }, ctx), 400, 'VALIDATION');
  await rejectsHttp(
    files.deletePrefix('dir/', { cursor: 1 as unknown as string }, ctx),
    400,
    'VALIDATION',
  );
  assert.equal(calls.length, 0);
});

test('deletePrefix calls files.delete before per key before any delete', async () => {
  const base = createMemoryBlob();
  await base.put('dir/a.txt', encoder.encode('a'));
  await base.put('dir/b.txt', encoder.encode('b'));
  const events: string[] = [];
  const blob: BlobStore = {
    ...base,
    delete(key) {
      events.push(`delete:${key}`);
      return base.delete(key);
    },
  };
  const hooks = createHookRegistry({
    user: [
      {
        event: 'files.delete',
        before(c) {
          events.push(`hook:delete:${c.input.key}`);
        },
      },
    ],
  });
  const files = createFileService({ blob, hooks });
  const ctx = ctxOf(makeCaller('', fullPermissions()));
  const result = await files.deletePrefix('dir/', {}, ctx);
  assert.deepEqual(result.deleted, ['dir/a.txt', 'dir/b.txt']);
  assert.deepEqual(events, [
    'hook:delete:dir/a.txt',
    'hook:delete:dir/b.txt',
    'delete:dir/a.txt',
    'delete:dir/b.txt',
  ]);
});

test('movePrefix pre-list RBAC: empty-prefix and non-empty unauthorized get 401/403 with zero blob calls', async () => {
  const base = createMemoryBlob();
  const { blob, calls } = spyBlob(base);
  const files = createFileService({ blob });

  const deniedPermissions: RolePermissions[] = [
    { tables: {}, folders: {} },
    // missing prefix-level source read
    { tables: {}, folders: { 'src/': ['delete'], 'dest/': ['write'] } },
    // missing prefix-level source delete
    { tables: {}, folders: { 'src/': ['read'], 'dest/': ['write'] } },
    // missing prefix-level destination write
    { tables: {}, folders: { 'src/': ['read', 'delete'], 'dest/': ['read'] } },
    // nested grant does not cover the 'src/' prefix itself
    { tables: {}, folders: { 'src/sub/': ['read', 'delete'], 'dest/': ['write'] } },
  ];

  // Empty prefix: previously returned 200 with zero objects; must deny before list.
  for (const permissions of deniedPermissions) {
    calls.length = 0;
    await rejectsHttp(
      files.movePrefix('src/', 'dest/', {}, ctxOf(anonCaller(permissions))),
      401,
      'UNAUTHENTICATED',
    );
    assert.equal(calls.length, 0, 'no blob access for anonymous denial');

    calls.length = 0;
    await rejectsHttp(
      files.movePrefix('src/', 'dest/', {}, ctxOf(authCaller(permissions))),
      403,
      'FORBIDDEN',
    );
    assert.equal(calls.length, 0, 'no blob access for authenticated denial');
  }

  // Authorized empty prefix succeeds and lists once.
  const allowed = ctxOf(
    makeCaller('mover', { tables: {}, folders: { 'src/': ['read', 'delete'], 'dest/': ['write'] } }),
  );
  calls.length = 0;
  const emptyResult = await files.movePrefix('src/', 'dest/', {}, allowed);
  assert.deepEqual(emptyResult, { moved: [], failed: [], nextCursor: null });
  assert.equal(calls.filter((c) => c.method === 'list').length, 1);
  assert.equal(calls.length, 1);

  // Non-empty prefix: no list call before denial either.
  await base.put('src/secret.txt', encoder.encode('secret'));
  for (const permissions of deniedPermissions) {
    calls.length = 0;
    await rejectsHttp(
      files.movePrefix('src/', 'dest/', {}, ctxOf(anonCaller(permissions))),
      401,
      'UNAUTHENTICATED',
    );
    assert.equal(calls.length, 0);
    calls.length = 0;
    await rejectsHttp(
      files.movePrefix('src/', 'dest/', {}, ctxOf(authCaller(permissions))),
      403,
      'FORBIDDEN',
    );
    assert.equal(calls.length, 0);
  }
  assert.ok(await base.head('src/secret.txt'));
  assert.equal(await base.head('dest/secret.txt'), null);
});

test('deletePrefix pre-list RBAC: empty-prefix and non-empty unauthorized get 401/403 with zero blob calls', async () => {
  const base = createMemoryBlob();
  const { blob, calls } = spyBlob(base);
  const files = createFileService({ blob });

  const deniedPermissions: RolePermissions[] = [
    { tables: {}, folders: {} },
    // nested grant does not cover the 'dir/' prefix itself
    { tables: {}, folders: { 'dir/sub/': ['read', 'write', 'delete'] } },
  ];
  for (const permissions of deniedPermissions) {
    calls.length = 0;
    await rejectsHttp(
      files.deletePrefix('dir/', {}, ctxOf(anonCaller(permissions))),
      401,
      'UNAUTHENTICATED',
    );
    assert.equal(calls.length, 0, 'no blob access for anonymous denial');
    calls.length = 0;
    await rejectsHttp(
      files.deletePrefix('dir/', {}, ctxOf(authCaller(permissions))),
      403,
      'FORBIDDEN',
    );
    assert.equal(calls.length, 0, 'no blob access for authenticated denial');
  }

  // Authorized empty prefix succeeds and lists once.
  const allowed = ctxOf(makeCaller('deleter', { tables: {}, folders: { 'dir/': ['delete'] } }));
  calls.length = 0;
  const emptyResult = await files.deletePrefix('dir/', {}, allowed);
  assert.deepEqual(emptyResult, { deleted: [], failed: [], nextCursor: null });
  assert.equal(calls.filter((c) => c.method === 'list').length, 1);
  assert.equal(calls.length, 1);

  await base.put('dir/secret.txt', encoder.encode('secret'));
  for (const permissions of deniedPermissions) {
    calls.length = 0;
    await rejectsHttp(
      files.deletePrefix('dir/', {}, ctxOf(anonCaller(permissions))),
      401,
      'UNAUTHENTICATED',
    );
    assert.equal(calls.length, 0);
    calls.length = 0;
    await rejectsHttp(
      files.deletePrefix('dir/', {}, ctxOf(authCaller(permissions))),
      403,
      'FORBIDDEN',
    );
    assert.equal(calls.length, 0);
  }
  assert.ok(await base.head('dir/secret.txt'));

  // Authorized non-empty prefix deletes successfully.
  calls.length = 0;
  const deleted = await files.deletePrefix('dir/', {}, allowed);
  assert.deepEqual(deleted.deleted, ['dir/secret.txt']);
  assert.equal(await base.head('dir/secret.txt'), null);
});

test('movePrefix rejects self, descendant, and ancestor overlaps before any blob access', async () => {
  const base = createMemoryBlob();
  await base.put('a/b/x.txt', encoder.encode('outer'));
  await base.put('a/b/b/x.txt', encoder.encode('inner'));
  await base.put('a/b/c/y.txt', encoder.encode('why'));
  const { blob, calls } = spyBlob(base);
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  const overlaps: Array<[string, string]> = [
    ['a/b/', 'a/b/'],
    ['a/b/', 'a/'],
    ['a/b/c/', 'a/b/'],
    ['a/b/c/', 'a/'],
    ['a/', 'a/b/'],
  ];
  for (const [from, to] of overlaps) {
    calls.length = 0;
    const err = await rejectsHttp(
      files.movePrefix(from, to, { overwrite: true }, ctx),
      400,
      'VALIDATION',
    );
    assert.equal(err.message, 'cannot move a folder into itself, a descendant, or an ancestor');
    assert.equal(calls.length, 0, `no blob calls for overlap ${from} -> ${to}`);
  }

  // Regression: ancestor move with overwrite must not clobber sources.
  assert.equal(await readText((await base.get('a/b/x.txt'))!.body), 'outer');
  assert.equal(await readText((await base.get('a/b/b/x.txt'))!.body), 'inner');
  assert.equal(await readText((await base.get('a/b/c/y.txt'))!.body), 'why');
  assert.equal(await base.head('a/x.txt'), null);
  assert.equal(await base.head('a/b/x.txt.bak'), null);
});

test('movePrefix allows non-overlapping sibling-like prefixes (a/ -> ab/, a/b/ -> a/x/)', async () => {
  const base = createMemoryBlob();
  await base.put('a/x.txt', encoder.encode('X'));
  await base.put('a/b/y.txt', encoder.encode('Y'));
  const files = createFileService({ blob: base });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  const first = await files.movePrefix('a/b/', 'a/x/', {}, ctx);
  assert.deepEqual(first, {
    moved: [{ from: 'a/b/y.txt', to: 'a/x/y.txt' }],
    failed: [],
    nextCursor: null,
  });
  assert.equal(await readText((await base.get('a/x.txt'))!.body), 'X');
  assert.equal(await readText((await base.get('a/x/y.txt'))!.body), 'Y');
  assert.equal(await base.head('a/b/y.txt'), null);

  const second = await files.movePrefix('a/', 'ab/', {}, ctx);
  assert.deepEqual(
    second.moved.map((m) => [m.from, m.to]),
    [
      ['a/x.txt', 'ab/x.txt'],
      ['a/x/y.txt', 'ab/x/y.txt'],
    ],
  );
  assert.deepEqual(second.failed, []);
  assert.equal(await base.head('a/x.txt'), null);
  assert.equal(await base.head('a/x/y.txt'), null);
  assert.equal(await readText((await base.get('ab/x.txt'))!.body), 'X');
  assert.equal(await readText((await base.get('ab/x/y.txt'))!.body), 'Y');
});

test('movePrefix/deletePrefix validate malformed prefixes before blob access', async () => {
  const base = createMemoryBlob();
  const { blob, calls } = spyBlob(base);
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  for (const [from, to] of [
    ['src', 'dest/'],
    ['src/', 'dest'],
    ['', 'dest/'],
    ['src/', ''],
  ] as Array<[string, string]>) {
    calls.length = 0;
    await rejectsHttp(files.movePrefix(from, to, {}, ctx), 400, 'VALIDATION');
    assert.equal(calls.length, 0);
  }
  for (const prefix of ['', 'dir']) {
    calls.length = 0;
    await rejectsHttp(files.deletePrefix(prefix, {}, ctx), 400, 'VALIDATION');
    assert.equal(calls.length, 0);
  }
});

test('deleteKeys and deletePrefix sanitize non-HttpError failure messages and keep HttpError details', async () => {
  const base = createMemoryBlob();
  await base.put('a.txt', encoder.encode('a'));
  await base.put('b.txt', encoder.encode('b'));
  await base.put('dir/c.txt', encoder.encode('c'));
  await base.put('dir/d.txt', encoder.encode('d'));
  const blob: BlobStore = {
    ...base,
    async delete(key) {
      if (key === 'b.txt') throw new Error('secret-token-delete-b');
      if (key === 'dir/c.txt') throw new Error('secret-token-delete-c');
      if (key === 'dir/d.txt') throw new HttpError(409, 'CONFLICT', 'delete conflict');
      return base.delete(key);
    },
  };
  const files = createFileService({ blob });
  const ctx = ctxOf(makeCaller('', fullPermissions()));

  const keysResult = await files.deleteKeys(['a.txt', 'b.txt'], ctx);
  assert.deepEqual(keysResult.deleted, ['a.txt']);
  assert.deepEqual(keysResult.failed, [
    { key: 'b.txt', code: 'INTERNAL', message: 'Internal error' },
  ]);
  assert.equal(JSON.stringify(keysResult).includes('secret-token'), false);

  const prefixResult = await files.deletePrefix('dir/', {}, ctx);
  assert.deepEqual(prefixResult.deleted, []);
  assert.deepEqual(prefixResult.failed, [
    { key: 'dir/c.txt', code: 'INTERNAL', message: 'Internal error' },
    { key: 'dir/d.txt', code: 'CONFLICT', message: 'delete conflict' },
  ]);
  assert.equal(JSON.stringify(prefixResult).includes('secret-token'), false);
});
