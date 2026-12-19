import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../src/errors.ts';
import { json, jsonError, toErrorResponse, noContent } from '../src/http/response.ts';

test('json default status 200, envelope and headers', async () => {
  const res = json({ id: 1, name: 'a' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { data: { id: 1, name: 'a' } });
  assert.deepEqual(Object.keys(JSON.parse(text)), ['data']);
});

test('json custom status and meta', async () => {
  const res = json([{ id: 1 }], 201, { limit: 50, offset: 0 });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const parsed = JSON.parse(await res.text());
  assert.deepEqual(parsed, { data: [{ id: 1 }], meta: { limit: 50, offset: 0 } });
  assert.deepEqual(Object.keys(parsed), ['data', 'meta']);
});

test('json meta omitted when undefined, included when empty object', async () => {
  const omitted = JSON.parse(await json('x').text());
  assert.deepEqual(omitted, { data: 'x' });
  assert.equal('meta' in omitted, false);

  const empty = JSON.parse(await json('x', 200, {}).text());
  assert.deepEqual(empty, { data: 'x', meta: {} });
  assert.equal('meta' in empty, true);
});

test('json serializes null data', async () => {
  const res = json(null);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(await res.text()), { data: null });
});

test('jsonError shape, status and headers', async () => {
  const res = jsonError(400, 'VALIDATION', 'bad input');
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(JSON.parse(await res.text()), {
    error: { code: 'VALIDATION', message: 'bad input' },
  });
});

test('jsonError with other status/code', async () => {
  const res = jsonError(404, 'NOT_FOUND', 'missing');
  assert.equal(res.status, 404);
  assert.deepEqual(JSON.parse(await res.text()), {
    error: { code: 'NOT_FOUND', message: 'missing' },
  });
});

test('toErrorResponse maps HttpError', async () => {
  const res = toErrorResponse(new HttpError(409, 'CONFLICT', 'duplicate row'));
  assert.equal(res.status, 409);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(JSON.parse(await res.text()), {
    error: { code: 'CONFLICT', message: 'duplicate row' },
  });
});

test('toErrorResponse hides details of non-HttpError', async () => {
  const res = toErrorResponse(new Error('secret internal details'));
  assert.equal(res.status, 500);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { error: { code: 'INTERNAL', message: 'Internal error' } });
  assert.equal(text.includes('secret'), false);
  assert.equal(text.includes('stack'), false);
  assert.equal(text.includes('Error'), false);
});

test('toErrorResponse handles thrown non-Error values', async () => {
  for (const thrown of ['boom', 42, null, undefined, { message: 'leak', status: 400 }]) {
    const res = toErrorResponse(thrown);
    assert.equal(res.status, 500);
    const parsed = JSON.parse(await res.text());
    assert.deepEqual(parsed, { error: { code: 'INTERNAL', message: 'Internal error' } });
  }
});

test('noContent returns 204 with empty body', async () => {
  const res = noContent();
  assert.equal(res.status, 204);
  assert.equal(res.body, null);
  assert.equal(await res.text(), '');
});

test('noContent merges provided headers', () => {
  const res = noContent({ 'set-cookie': 'cms_session=; Max-Age=0', 'x-custom': 'yes' });
  assert.equal(res.status, 204);
  assert.equal(res.body, null);
  assert.equal(res.headers.get('set-cookie'), 'cms_session=; Max-Age=0');
  assert.equal(res.headers.get('x-custom'), 'yes');
});

test('noContent accepts HeadersInit tuples', () => {
  const res = noContent([['x-one', '1'], ['x-two', '2']]);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('x-one'), '1');
  assert.equal(res.headers.get('x-two'), '2');
});
