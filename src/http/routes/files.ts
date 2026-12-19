// File routes: /files directory listing and binary object operations. See PLAN.md §4.10.
import { HttpError } from '../../errors.ts';
import { normalizeKey, normalizePrefix } from '../../files/paths.ts';
import type { FilePutPreconditions, FileService } from '../../files/service.ts';
import type { CallCtx } from '../../types.ts';
import type { RequestContext, RouteDef } from '../router.ts';
import { coerceBody } from '../query.ts';
import { json, jsonError, noContent } from '../response.ts';

const LIMIT_RE = /^\d+$/;
const RANGE_RE = /^bytes=(\d+)-(\d*)$/;

async function parseJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, 'VALIDATION', 'invalid JSON body');
  }
}

function parseLimit(query: URLSearchParams): number | undefined {
  const raw = query.get('limit');
  if (raw === null || raw === '') return undefined;
  if (!LIMIT_RE.test(raw)) {
    throw new HttpError(400, 'VALIDATION', 'limit: must be a positive integer');
  }
  const limit = Number(raw);
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new HttpError(400, 'VALIDATION', 'limit: must be a positive integer');
  }
  return limit;
}

function etagMatches(ifNoneMatch: string | null, etag: string | undefined): boolean {
  if (ifNoneMatch === null) return false;
  const quoted = etag === undefined ? undefined : `"${etag}"`;
  for (const token of ifNoneMatch.split(',')) {
    const trimmed = token.trim();
    if (trimmed === '*') return true;
    if (etag === undefined) continue;
    if (trimmed === etag || trimmed === quoted) return true;
  }
  return false;
}

async function cancelStream(body: ReadableStream<Uint8Array>): Promise<void> {
  try {
    await body.cancel();
  } catch {
    // The body is unused; a cancellation failure must not affect the 304 response.
  }
}

function notModified(etag: string | undefined): Response {
  const headers = new Headers();
  if (etag !== undefined) headers.set('ETag', `"${etag}"`);
  headers.set('Cache-Control', 'no-store');
  return new Response(null, { status: 304, headers });
}

function objectHeaders(
  object: { etag?: string; contentType?: string },
  length: number,
): Headers {
  const headers = new Headers();
  headers.set('Content-Type', object.contentType ?? 'application/octet-stream');
  headers.set('Content-Length', String(length));
  if (object.etag !== undefined) headers.set('ETag', `"${object.etag}"`);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Cache-Control', 'no-store');
  return headers;
}

function parseRange(
  header: string,
  size: number,
): { start: number; length: number } | null {
  const match = RANGE_RE.exec(header.trim());
  if (match === null) return null;

  const start = Number(match[1]);
  if (start >= size) return null;

  if (match[2] === '') {
    return { start, length: size - start };
  }

  let end = Number(match[2]);
  if (end < start) return null;
  end = Math.min(end, size - 1);
  return { start, length: end - start + 1 };
}

function rangeNotSatisfiable(size: number): Response {
  const response = jsonError(416, 'VALIDATION', 'invalid range');
  response.headers.set('Content-Range', `bytes */${size}`);
  return response;
}

export function createFileRoutes(deps: { files: FileService }): RouteDef[] {
  function callCtxOf(ctx: RequestContext): CallCtx {
    return { caller: ctx.caller, request: ctx.request };
  }

  async function handleDirectoryList(ctx: RequestContext, key: string): Promise<Response> {
    const limit = parseLimit(ctx.query);
    const cursor = ctx.query.get('cursor') || undefined;
    const includeHidden = ctx.query.get('includeHidden') === '1';
    const result = await deps.files.list(
      key,
      { cursor, limit, includeHidden },
      callCtxOf(ctx),
    );
    return json(result.entries, 200, { cursor: result.cursor });
  }

  async function handleGetObject(ctx: RequestContext, key: string): Promise<Response> {
    const callCtx = callCtxOf(ctx);
    const rangeHeader = ctx.request.headers.get('range');

    if (rangeHeader === null) {
      const object = await deps.files.get(key, callCtx);
      if (object === null) throw new HttpError(404, 'NOT_FOUND', 'File not found');
      if (etagMatches(ctx.request.headers.get('if-none-match'), object.etag)) {
        await cancelStream(object.body);
        return notModified(object.etag);
      }
      return new Response(object.body, {
        status: 200,
        headers: objectHeaders(object, object.size),
      });
    }

    const meta = await deps.files.head(key, callCtx);
    if (meta === null) throw new HttpError(404, 'NOT_FOUND', 'File not found');
    if (etagMatches(ctx.request.headers.get('if-none-match'), meta.etag)) {
      return notModified(meta.etag);
    }

    const range = parseRange(rangeHeader, meta.size);
    if (range === null) return rangeNotSatisfiable(meta.size);

    const { start, length } = range;
    const object = await deps.files.get(key, callCtx, {
      range: { offset: start, length },
    });
    if (object === null) throw new HttpError(404, 'NOT_FOUND', 'File not found');

    const headers = objectHeaders(
      {
        etag: object.etag ?? meta.etag,
        contentType: object.contentType ?? meta.contentType,
      },
      length,
    );
    headers.set('Content-Range', `bytes ${start}-${start + length - 1}/${meta.size}`);
    return new Response(object.body, { status: 206, headers });
  }

  async function handleHeadObject(ctx: RequestContext, key: string): Promise<Response> {
    const meta = await deps.files.head(key, callCtxOf(ctx));
    if (meta === null) throw new HttpError(404, 'NOT_FOUND', 'File not found');
    return new Response(null, {
      status: 200,
      headers: objectHeaders(meta, meta.size),
    });
  }

  async function handlePutObject(ctx: RequestContext, key: string): Promise<Response> {
    const contentType = ctx.request.headers.get('content-type') ?? undefined;
    const body = ctx.request.body ?? new Uint8Array(0);
    const ifMatch = ctx.request.headers.get('if-match');
    const ifNoneMatch = ctx.request.headers.get('if-none-match');
    let preconditions: FilePutPreconditions | undefined;
    if (ifMatch !== null || ifNoneMatch !== null) {
      preconditions = {};
      if (ifMatch !== null) preconditions.ifMatch = ifMatch;
      if (ifNoneMatch !== null) preconditions.ifNoneMatch = ifNoneMatch;
    }
    const meta = await deps.files.put(key, body, { contentType }, callCtxOf(ctx), preconditions);
    return json(meta, 200);
  }

  async function handleMove(ctx: RequestContext): Promise<Response> {
    const body = coerceBody(await parseJson(ctx.request));
    if (typeof body.from !== 'string' || body.from === '') {
      throw new HttpError(400, 'VALIDATION', 'from must be a non-empty string');
    }
    if (typeof body.to !== 'string' || body.to === '') {
      throw new HttpError(400, 'VALIDATION', 'to must be a non-empty string');
    }
    let overwrite = false;
    if (body.overwrite !== undefined) {
      if (typeof body.overwrite !== 'boolean') {
        throw new HttpError(400, 'VALIDATION', 'overwrite must be a boolean');
      }
      overwrite = body.overwrite;
    }
    const limit = body.limit;
    if (limit !== undefined && typeof limit !== 'number') {
      throw new HttpError(400, 'VALIDATION', 'limit must be a number');
    }
    const cursor = body.cursor;
    if (cursor !== undefined && (typeof cursor !== 'string' || cursor === '')) {
      throw new HttpError(400, 'VALIDATION', 'cursor must be a non-empty string');
    }

    const fromIsFolder = body.from.endsWith('/');
    const toIsFolder = body.to.endsWith('/');
    if (fromIsFolder !== toIsFolder) {
      throw new HttpError(
        400,
        'VALIDATION',
        'from and to must both be object keys or both be folder prefixes ending with "/"',
      );
    }

    if (fromIsFolder) {
      const fromPrefix = normalizePrefix(body.from);
      const toPrefix = normalizePrefix(body.to);
      if (fromPrefix === '' || toPrefix === '') {
        throw new HttpError(400, 'VALIDATION', 'root folder operations are not allowed');
      }
      if (
        toPrefix === fromPrefix ||
        toPrefix.startsWith(fromPrefix) ||
        fromPrefix.startsWith(toPrefix)
      ) {
        throw new HttpError(
          400,
          'VALIDATION',
          'cannot move a folder into itself, a descendant, or an ancestor',
        );
      }
      const moveOpts: { overwrite?: boolean; limit?: number; cursor?: string } = {
        overwrite,
      };
      if (limit !== undefined) moveOpts.limit = limit;
      if (cursor !== undefined) moveOpts.cursor = cursor;
      const result = await deps.files.movePrefix(fromPrefix, toPrefix, moveOpts, callCtxOf(ctx));
      return json(result, 200);
    }

    if (limit !== undefined || cursor !== undefined) {
      throw new HttpError(
        400,
        'VALIDATION',
        'limit and cursor are only supported for folder moves',
      );
    }

    const from = normalizeKey(body.from);
    const to = normalizeKey(body.to);
    if (from === to) {
      throw new HttpError(400, 'VALIDATION', 'from and to must differ');
    }
    const meta = await deps.files.move(from, to, { overwrite }, callCtxOf(ctx));
    return json(meta, 200);
  }

  async function handleDeleteBatch(ctx: RequestContext): Promise<Response> {
    const body = coerceBody(await parseJson(ctx.request));
    const hasKeys = body.keys !== undefined;
    const hasPrefix = body.prefix !== undefined;
    if (hasKeys === hasPrefix) {
      throw new HttpError(400, 'VALIDATION', 'exactly one of keys or prefix is required');
    }

    if (hasKeys) {
      if (body.limit !== undefined || body.cursor !== undefined) {
        throw new HttpError(
          400,
          'VALIDATION',
          'limit and cursor are only supported for prefix deletes',
        );
      }
      if (!Array.isArray(body.keys)) {
        throw new HttpError(400, 'VALIDATION', 'keys must be an array');
      }
      if (body.keys.length === 0) {
        throw new HttpError(400, 'VALIDATION', 'keys must be a non-empty array');
      }
      if (body.keys.length > 1000) {
        throw new HttpError(400, 'VALIDATION', 'keys must contain at most 1000 entries');
      }
      const normalized: string[] = [];
      const seen = new Set<string>();
      for (const rawKey of body.keys) {
        if (typeof rawKey !== 'string' || rawKey === '') {
          throw new HttpError(400, 'VALIDATION', 'keys must be non-empty strings');
        }
        const key = normalizeKey(rawKey);
        if (seen.has(key)) continue;
        seen.add(key);
        normalized.push(key);
      }
      const result = await deps.files.deleteKeys(normalized, callCtxOf(ctx));
      return json(result, 200);
    }

    if (typeof body.prefix !== 'string') {
      throw new HttpError(400, 'VALIDATION', 'prefix must be a string');
    }
    const prefix = normalizePrefix(body.prefix);
    if (prefix === '') {
      throw new HttpError(400, 'VALIDATION', 'prefix must not be the root folder');
    }
    const limit = body.limit;
    if (limit !== undefined && typeof limit !== 'number') {
      throw new HttpError(400, 'VALIDATION', 'limit must be a number');
    }
    const cursor = body.cursor;
    if (cursor !== undefined && (typeof cursor !== 'string' || cursor === '')) {
      throw new HttpError(400, 'VALIDATION', 'cursor must be a non-empty string');
    }
    const deleteOpts: { limit?: number; cursor?: string } = {};
    if (limit !== undefined) deleteOpts.limit = limit;
    if (cursor !== undefined) deleteOpts.cursor = cursor;
    const result = await deps.files.deletePrefix(prefix, deleteOpts, callCtxOf(ctx));
    return json(result, 200);
  }

  async function handleDeleteObject(ctx: RequestContext, key: string): Promise<Response> {
    const deleted = await deps.files.delete(key, callCtxOf(ctx));
    if (!deleted) throw new HttpError(404, 'NOT_FOUND', 'File not found');
    return noContent();
  }

  return [
    {
      method: 'GET',
      segments: ['files'],
      handler: (ctx) => handleDirectoryList(ctx, ''),
    },
    {
      method: 'GET',
      segments: ['files', '*'],
      handler: (ctx) => {
        const key = ctx.params.key ?? '';
        if (key === '' || key.endsWith('/')) {
          return handleDirectoryList(ctx, key);
        }
        return handleGetObject(ctx, key);
      },
    },
    {
      method: 'HEAD',
      segments: ['files', '*'],
      handler: (ctx) => handleHeadObject(ctx, ctx.params.key ?? ''),
    },
    {
      method: 'PUT',
      segments: ['files', '*'],
      handler: (ctx) => handlePutObject(ctx, ctx.params.key ?? ''),
    },
    {
      method: 'DELETE',
      segments: ['files', '*'],
      handler: (ctx) => handleDeleteObject(ctx, ctx.params.key ?? ''),
    },
    {
      method: 'POST',
      segments: ['files', 'move'],
      handler: (ctx) => handleMove(ctx),
    },
    {
      method: 'POST',
      segments: ['files', 'delete'],
      handler: (ctx) => handleDeleteBatch(ctx),
    },
  ];
}
