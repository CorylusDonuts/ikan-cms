import { HttpError } from '../errors.ts';
import type { ErrorCode } from '../errors.ts';

const JSON_HEADERS: Record<string, string> = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

export function json(data: unknown, status = 200, meta?: Record<string, unknown>): Response {
  const body = meta !== undefined ? { data, meta } : { data };
  return new Response(JSON.stringify(body), {
    status,
    headers: JSON_HEADERS,
  });
}

export function jsonError(status: number, code: ErrorCode, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: JSON_HEADERS,
  });
}

export function toErrorResponse(err: unknown): Response {
  if (err instanceof HttpError) {
    return jsonError(err.status, err.code, err.message);
  }
  return jsonError(500, 'INTERNAL', 'Internal error');
}

export function noContent(headers?: HeadersInit): Response {
  const merged = new Headers(headers);
  return new Response(null, { status: 204, headers: merged });
}
