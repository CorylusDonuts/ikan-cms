// Panel HTTP/API client. Plain TypeScript (no runes, no imports from .svelte modules)
// so it can be imported directly in node:test. All requests use cookie auth via
// `credentials: 'same-origin'`.
import { parseRolePermissions } from '../../core/permissions.ts';
import type {
  Action,
  BlobMeta,
  ColumnSpec,
  FileDeleteBatchResult,
  FileEntry,
  FileMoveBatchResult,
  IndexSpec,
  PanelPluginManifest,
  RoleRow,
  Row,
  SessionInfo,
  SortSpec,
  TableSchema,
  TableSpec,
  UserRow,
} from '../../types.ts';
import { apiUrl } from './base.ts';
export { apiUrl, basePath } from './base.ts';
import { encodeFilePath, encodeRoleName } from './router.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export type QueryValue = string | number | boolean | undefined | null;

export type ApiEnvelope<T> = { data: T; meta?: Record<string, unknown> };

export type RequestOptions = {
  query?: Record<string, QueryValue>;
  body?: unknown;
  headers?: Record<string, string>;
  raw?: boolean;
  base?: string;
  skipUnauthorized?: boolean;
  signal?: AbortSignal;
};

const STATUS_CODES: Record<number, string> = {
  400: 'VALIDATION',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  409: 'CONFLICT',
  412: 'PRECONDITION_FAILED',
  413: 'PAYLOAD_TOO_LARGE',
  500: 'INTERNAL',
};

let unauthorizedHandler: ((error: ApiError) => void) | null = null;

/** Register the handler invoked when any API call receives a 401 response. */
export function setUnauthorizedHandler(handler: ((error: ApiError) => void) | null): void {
  unauthorizedHandler = handler;
}

function notifyUnauthorized(error: ApiError): void {
  if (unauthorizedHandler === null) return;
  try {
    unauthorizedHandler(error);
  } catch {
    // The handler is best-effort; never mask the API error.
  }
}

function isAbortError(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    (err as { name?: unknown }).name === 'AbortError'
  );
}

/** Resolve the abort reason for a signal (DOMException AbortError by default). */
export function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  try {
    return new DOMException('The operation was aborted.', 'AbortError');
  } catch {
    const err = new Error('The operation was aborted.');
    err.name = 'AbortError';
    return err;
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortReason(signal);
}

function rethrowIfAborted(err: unknown, signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortReason(signal);
  if (isAbortError(err)) throw err;
}

/** Build a URL query string; skips undefined/null/empty values. */
export function buildQuery(query?: Record<string, QueryValue>): string {
  if (query === undefined || query === null) return '';
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (text === '') continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(text)}`);
  }
  return parts.length === 0 ? '' : `?${parts.join('&')}`;
}

function isDirectBody(body: unknown): boolean {
  if (typeof body === 'string') return true;
  if (typeof Blob !== 'undefined' && body instanceof Blob) return true;
  if (body instanceof ArrayBuffer) return true;
  if (ArrayBuffer.isView(body)) return true;
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return true;
  if (typeof FormData !== 'undefined' && body instanceof FormData) return true;
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) return true;
  return false;
}

async function errorFromResponse(res: Response, signal?: AbortSignal): Promise<ApiError> {
  const statusText = typeof res.statusText === 'string' ? res.statusText.trim() : '';
  let code = STATUS_CODES[res.status] ?? 'INTERNAL';
  let message = statusText !== '' ? `HTTP ${res.status} ${statusText}` : `HTTP ${res.status}`;

  try {
    const text = await res.text();
    if (text !== '') {
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const envelope = parsed as { error?: unknown };
          const error = envelope.error;
          if (error !== null && typeof error === 'object' && !Array.isArray(error)) {
            const details = error as { code?: unknown; message?: unknown };
            if (typeof details.code === 'string' && details.code !== '') code = details.code;
            if (typeof details.message === 'string' && details.message !== '') {
              message = details.message;
            }
          }
        }
      } catch {
        // Non-JSON error body: keep the status-based fallback.
      }
    }
  } catch (err) {
    rethrowIfAborted(err, signal);
    // Body unavailable/consumed: keep the status-based fallback.
  }

  return new ApiError(res.status, code, message);
}

export async function request<T = unknown>(
  method: string,
  path: string,
  opts: RequestOptions & { raw: true },
): Promise<Response>;
export async function request<T = unknown>(
  method: string,
  path: string,
  opts?: RequestOptions,
): Promise<ApiEnvelope<T>>;
export async function request<T = unknown>(
  method: string,
  path: string,
  opts: RequestOptions = {},
): Promise<ApiEnvelope<T> | Response> {
  const url = apiUrl(path, opts.base) + buildQuery(opts.query);
  const headers = new Headers(opts.headers);

  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    if (isDirectBody(opts.body)) {
      body = opts.body as BodyInit;
    } else {
      body = JSON.stringify(opts.body);
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    }
  }

  const init: RequestInit = {
    method,
    headers,
    credentials: 'same-origin',
  };
  if (body !== undefined) init.body = body;
  if (opts.signal !== undefined) init.signal = opts.signal;

  throwIfAborted(opts.signal);

  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    rethrowIfAborted(err, opts.signal);
    const message =
      err instanceof Error && err.message !== '' ? err.message : 'Network request failed';
    throw new ApiError(0, 'NETWORK', message);
  }

  throwIfAborted(opts.signal);

  if (!res.ok) {
    const error = await errorFromResponse(res, opts.signal);
    throwIfAborted(opts.signal);
    if (res.status === 401 && !opts.skipUnauthorized) notifyUnauthorized(error);
    throw error;
  }

  if (opts.raw === true) return res;

  if (res.status === 204) {
    throwIfAborted(opts.signal);
    return { data: undefined as T };
  }

  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    rethrowIfAborted(err, opts.signal);
    throw new ApiError(res.status, 'INVALID_RESPONSE', 'Could not read response from server');
  }
  throwIfAborted(opts.signal);
  if (text === '') {
    return { data: undefined as T };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError(res.status, 'INVALID_RESPONSE', 'Invalid JSON response from server');
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !Object.hasOwn(parsed, 'data')
  ) {
    throw new ApiError(res.status, 'INVALID_RESPONSE', 'Unexpected response from server');
  }
  const envelope = parsed as { data: unknown; meta?: unknown };
  const result: ApiEnvelope<T> = { data: envelope.data as T };
  if (envelope.meta !== undefined && envelope.meta !== null && typeof envelope.meta === 'object' && !Array.isArray(envelope.meta)) {
    result.meta = envelope.meta as Record<string, unknown>;
  }
  return result;
}

// ---- auth

async function me(): Promise<SessionInfo> {
  const res = await request<SessionInfo>('GET', '/auth/me', { skipUnauthorized: true });
  return res.data;
}

async function login(identifier: string, password: string): Promise<SessionInfo> {
  const res = await request<SessionInfo>('POST', '/auth/login', {
    body: { identifier, password },
    skipUnauthorized: true,
  });
  return res.data;
}

async function logout(): Promise<void> {
  await request('POST', '/auth/logout');
}

async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  await request('POST', '/auth/password', { body: { currentPassword, newPassword } });
}

// ---- plugins

async function plugins(signal?: AbortSignal): Promise<PanelPluginManifest[]> {
  const res = await request<PanelPluginManifest[]>(
    'GET',
    '/plugins',
    signal === undefined ? undefined : { signal },
  );
  return res.data;
}

// ---- tables / schema

async function schema(): Promise<TableSchema[]> {
  const res = await request<TableSchema[]>('GET', '/schema');
  return res.data;
}

export type ListItemsQuery = {
  filter?: string;
  select?: string[] | string;
  sort?: string | SortSpec[];
  limit?: number;
  offset?: number;
  aggregates?: Array<'count'>;
  aggregate?: string;
};

export type ListMeta = {
  limit: number;
  offset: number;
  aggregates?: Record<string, number>;
};

function normalizeSelect(select: ListItemsQuery['select']): string | undefined {
  if (select === undefined) return undefined;
  if (Array.isArray(select)) return select.length === 0 ? undefined : select.join(',');
  return select;
}

function normalizeSort(sort: ListItemsQuery['sort']): string | undefined {
  if (sort === undefined) return undefined;
  if (typeof sort === 'string') return sort;
  if (sort.length === 0) return undefined;
  return sort
    .map((spec) => `${spec.direction === 'desc' ? '-' : ''}${spec.column}`)
    .join(',');
}

function normalizeAggregate(query: ListItemsQuery | undefined): string | undefined {
  if (query === undefined) return undefined;
  if (Array.isArray(query.aggregates) && query.aggregates.length > 0) {
    return query.aggregates.join(',');
  }
  return query.aggregate;
}

function toNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return fallback;
}

function normalizeAggregateMeta(value: unknown): Record<string, number> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const num = toNumber(raw, Number.NaN);
    if (Number.isFinite(num)) out[key] = num;
  }
  return out;
}

async function listItems(table: string, query: ListItemsQuery = {}): Promise<{ data: Row[]; meta: ListMeta }> {
  const res = await request<Row[]>('GET', `/items/${encodeURIComponent(table)}`, {
    query: {
      filter: query.filter,
      select: normalizeSelect(query.select),
      sort: normalizeSort(query.sort),
      limit: query.limit,
      offset: query.offset,
      aggregate: normalizeAggregate(query),
    },
  });
  const meta = res.meta ?? {};
  const resultMeta: ListMeta = {
    limit: toNumber(meta.limit, query.limit ?? 0),
    offset: toNumber(meta.offset, query.offset ?? 0),
  };
  const aggregates = normalizeAggregateMeta(meta.aggregates);
  if (aggregates !== null) resultMeta.aggregates = aggregates;
  return { data: res.data, meta: resultMeta };
}

/** Encode a primary key for use as a URL path segment.
 *
 * Protocol (mirrored by the engine's `parsePk`):
 * - empty string -> `~`
 * - values starting with `~`, or `.` / `..`, -> `~` + encoded value (so a
 *   leading `~` is escaped by doubling: `~` -> `~~`, `~~` -> `~~~`)
 * - everything else -> encodeURIComponent(value)
 *
 * The engine decodes `~` back to the empty string and strips one leading `~`
 * from non-empty values before returning the PK.
 */
export function pkPath(pk: unknown): string {
  const raw = pk === null || pk === undefined ? '' : String(pk);
  if (raw === '') return '~';
  if (raw.startsWith('~') || raw === '.' || raw === '..') {
    return `~${encodeURIComponent(raw)}`;
  }
  return encodeURIComponent(raw);
}

/** Encode a role name for route/API path use; public role "" maps to "~". */
export function rolePath(name: string): string {
  return encodeRoleName(name);
}

async function getItem(table: string, pk: unknown): Promise<Row> {
  const res = await request<Row>('GET', `/items/${encodeURIComponent(table)}/${pkPath(pk)}`);
  return res.data;
}

async function createItem(table: string, values: Row): Promise<Row> {
  const res = await request<Row>('POST', `/items/${encodeURIComponent(table)}`, { body: values });
  return res.data;
}

async function updateItem(table: string, pk: unknown, values: Row): Promise<Row> {
  const res = await request<Row>('PATCH', `/items/${encodeURIComponent(table)}/${pkPath(pk)}`, {
    body: values,
  });
  return res.data;
}

async function deleteItem(table: string, pk: unknown): Promise<void> {
  await request('DELETE', `/items/${encodeURIComponent(table)}/${pkPath(pk)}`);
}

// ---- DDL

async function createTable(spec: TableSpec): Promise<TableSchema> {
  const res = await request<TableSchema>('POST', '/tables', { body: spec });
  return res.data;
}

async function dropTable(table: string): Promise<void> {
  await request('DELETE', `/tables/${encodeURIComponent(table)}`);
}

async function addColumn(table: string, column: ColumnSpec): Promise<TableSchema> {
  const res = await request<TableSchema>('POST', `/tables/${encodeURIComponent(table)}/columns`, {
    body: column,
  });
  return res.data;
}

async function dropColumn(table: string, column: string): Promise<TableSchema> {
  const res = await request<TableSchema>(
    'DELETE',
    `/tables/${encodeURIComponent(table)}/columns/${encodeURIComponent(column)}`,
  );
  return res.data;
}

async function createIndex(table: string, index: IndexSpec): Promise<TableSchema> {
  const res = await request<TableSchema>('POST', `/tables/${encodeURIComponent(table)}/indexes`, {
    body: index,
  });
  return res.data;
}

async function dropIndex(table: string, name: string): Promise<TableSchema> {
  const res = await request<TableSchema>(
    'DELETE',
    `/tables/${encodeURIComponent(table)}/indexes/${encodeURIComponent(name)}`,
  );
  return res.data;
}

// ---- files

export type ListFilesOptions = {
  includeHidden?: boolean;
  cursor?: string;
  limit?: number;
};

export type ListFilesResult = {
  entries: FileEntry[];
  cursor: string | null;
};

function normalizeDir(dir: string): string {
  const clean = dir.replace(/^\/+/, '');
  if (clean === '') return '';
  return clean.endsWith('/') ? clean : `${clean}/`;
}

function normalizeObjectKey(key: string): string {
  return key.replace(/^\/+/, '');
}

function fileObjectPath(key: string): string {
  const clean = normalizeObjectKey(key);
  if (clean === '') {
    throw new ApiError(400, 'VALIDATION', 'File key is required');
  }
  return `/files/${encodeFilePath(clean)}`;
}

function directoryRequestPath(dir: string): string {
  const normalized = normalizeDir(dir);
  if (normalized === '') return '/files';
  return `/files/${encodeFilePath(normalized)}`;
}

async function listFiles(dir = '', opts: ListFilesOptions = {}): Promise<ListFilesResult> {
  const res = await request<FileEntry[]>('GET', directoryRequestPath(dir), {
    query: {
      includeHidden: opts.includeHidden === true ? 1 : undefined,
      cursor: opts.cursor,
      limit: opts.limit,
    },
  });
  const meta = res.meta ?? {};
  const cursor = typeof meta.cursor === 'string' && meta.cursor !== '' ? meta.cursor : null;
  return { entries: res.data, cursor };
}

function stripEtagQuotes(raw: string): string {
  let value = raw.trim();
  if (value.startsWith('W/')) value = value.slice(2).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1);
  }
  return value;
}

async function headFile(key: string): Promise<BlobMeta | null> {
  const clean = normalizeObjectKey(key);
  if (clean === '') throw new ApiError(400, 'VALIDATION', 'File key is required');
  try {
    const res = await request('HEAD', fileObjectPath(clean), { raw: true });
    const lengthHeader = res.headers.get('content-length');
    const size = lengthHeader !== null && lengthHeader !== '' && Number.isFinite(Number(lengthHeader))
      ? Number(lengthHeader)
      : 0;
    const meta: BlobMeta = { key: clean, size };
    const etag = res.headers.get('etag');
    if (etag !== null) {
      const stripped = stripEtagQuotes(etag);
      if (stripped !== '') meta.etag = stripped;
    }
    const contentType = res.headers.get('content-type');
    if (contentType !== null && contentType !== '') meta.contentType = contentType;
    return meta;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

async function downloadFile(
  key: string,
  opts: { range?: { offset: number; length: number } } = {},
): Promise<Response> {
  const clean = normalizeObjectKey(key);
  if (clean === '') throw new ApiError(400, 'VALIDATION', 'File key is required');
  const headers: Record<string, string> = {};
  if (opts.range !== undefined) {
    const start = Math.max(0, Math.floor(opts.range.offset));
    const length = Math.max(0, Math.floor(opts.range.length));
    if (length > 0) {
      headers.Range = `bytes=${start}-${start + length - 1}`;
    }
  }
  return request('GET', fileObjectPath(clean), { raw: true, headers });
}

export type UploadBody = Blob | ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>;

export type UploadFileOptions = {
  ifMatch?: string;
  ifNoneMatch?: boolean | string;
  contentType?: string;
};

/** Format an If-Match header value from a raw etag: already quoted or "*" is kept. */
export function formatIfMatch(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '*') return '*';
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed;
  return `"${trimmed}"`;
}

async function uploadFile(
  key: string,
  file: UploadBody,
  opts: UploadFileOptions = {},
): Promise<BlobMeta> {
  const clean = normalizeObjectKey(key);
  if (clean === '') throw new ApiError(400, 'VALIDATION', 'File key is required');
  const headers: Record<string, string> = {};
  if (opts.ifNoneMatch === true || opts.ifNoneMatch === '*') {
    headers['If-None-Match'] = '*';
  } else if (typeof opts.ifNoneMatch === 'string' && opts.ifNoneMatch !== '') {
    headers['If-None-Match'] = opts.ifNoneMatch;
  }
  if (opts.ifMatch !== undefined && opts.ifMatch.trim() !== '') {
    headers['If-Match'] = formatIfMatch(opts.ifMatch);
  }
  let contentType = opts.contentType;
  if (contentType === undefined || contentType === '') {
    if (typeof Blob !== 'undefined' && file instanceof Blob && file.type !== '') {
      contentType = file.type;
    } else {
      contentType = 'application/octet-stream';
    }
  }
  headers['Content-Type'] = contentType;
  const res = await request<BlobMeta>('PUT', fileObjectPath(clean), {
    body: file,
    headers,
  });
  return res.data;
}

async function moveFile(from: string, to: string, overwrite = false): Promise<BlobMeta> {
  const res = await request<BlobMeta>('POST', '/files/move', {
    body: { from, to, overwrite },
  });
  return res.data;
}

async function deleteFile(key: string): Promise<void> {
  await request('DELETE', fileObjectPath(key));
}

export type MoveFolderOptions = {
  overwrite?: boolean;
  cursor?: string;
  limit?: number;
};

export type DeletePrefixOptions = {
  cursor?: string;
  limit?: number;
};

export async function moveFolder(
  from: string,
  to: string,
  opts: MoveFolderOptions = {},
): Promise<FileMoveBatchResult> {
  const body: Record<string, unknown> = { from, to };
  if (opts.overwrite !== undefined) body.overwrite = opts.overwrite;
  if (opts.cursor !== undefined) body.cursor = opts.cursor;
  if (opts.limit !== undefined) body.limit = opts.limit;
  const res = await request<FileMoveBatchResult>('POST', '/files/move', { body });
  return res.data;
}

export async function deleteKeys(keys: string[]): Promise<FileDeleteBatchResult> {
  const res = await request<FileDeleteBatchResult>('POST', '/files/delete', { body: { keys } });
  return res.data;
}

export async function deletePrefix(
  prefix: string,
  opts: DeletePrefixOptions = {},
): Promise<FileDeleteBatchResult> {
  const body: Record<string, unknown> = { prefix };
  if (opts.cursor !== undefined) body.cursor = opts.cursor;
  if (opts.limit !== undefined) body.limit = opts.limit;
  const res = await request<FileDeleteBatchResult>('POST', '/files/delete', { body });
  return res.data;
}

// ---- RBAC convenience wrappers (roles / users)

export type RoleInput = {
  name?: string;
  panel?: boolean;
  tablePermissions?: Record<string, Action[]> | null;
  folderPermissions?: Record<string, Action[]> | null;
};

export type RoleUpdateInput = {
  panel?: boolean;
  tablePermissions?: Record<string, Action[]> | null;
  folderPermissions?: Record<string, Action[]> | null;
};

function serializePermissions(value: Record<string, Action[]> | null | undefined): string | null {
  if (value === null) return null;
  return JSON.stringify(value ?? {});
}

function roleRowFromRow(row: Row): RoleRow {
  const permissions = parseRolePermissions({
    tablePermissions: row.table_permissions,
    folderPermissions: row.folder_permissions,
  });
  return {
    name: typeof row.name === 'string' ? row.name : '',
    panel: Number(row.panel_access) === 1,
    tablePermissions: permissions.tables,
    folderPermissions: permissions.folders,
  };
}

async function listRoles(query: ListItemsQuery = {}): Promise<RoleRow[]> {
  const res = await listItems('_cms_roles', {
    ...query,
    limit: query.limit ?? 200,
    sort: query.sort ?? 'name',
  });
  return res.data.map(roleRowFromRow);
}

async function createRole(input: RoleInput & { name: string }): Promise<RoleRow> {
  const values: Row = {
    name: input.name,
    panel_access: input.panel === true ? 1 : 0,
    table_permissions: serializePermissions(input.tablePermissions === undefined ? {} : input.tablePermissions),
    folder_permissions: serializePermissions(input.folderPermissions === undefined ? {} : input.folderPermissions),
  };
  const row = await createItem('_cms_roles', values);
  return roleRowFromRow(row);
}

async function updateRole(name: string, input: RoleUpdateInput): Promise<RoleRow> {
  const values: Row = {};
  if (input.panel !== undefined) values.panel_access = input.panel ? 1 : 0;
  if (input.tablePermissions !== undefined) {
    values.table_permissions = serializePermissions(input.tablePermissions);
  }
  if (input.folderPermissions !== undefined) {
    values.folder_permissions = serializePermissions(input.folderPermissions);
  }
  const row = await updateItem('_cms_roles', name, values);
  return roleRowFromRow(row);
}

async function deleteRole(name: string): Promise<void> {
  await deleteItem('_cms_roles', name);
}

export type UserInput = {
  username?: string;
  email?: string | null;
  role?: string;
  password?: string;
};

function userRowFromRow(row: Row): UserRow {
  return {
    username: typeof row.username === 'string' ? row.username : '',
    email: typeof row.email === 'string' ? row.email : null,
    role: typeof row.role === 'string' ? row.role : '',
    createdAt: typeof row.created_at === 'string' ? row.created_at : '',
  };
}

async function listUsers(query: ListItemsQuery = {}): Promise<UserRow[]> {
  const res = await listItems('_cms_users', {
    ...query,
    limit: query.limit ?? 200,
    sort: query.sort ?? 'username',
  });
  return res.data.map(userRowFromRow);
}

async function createUser(input: UserInput & { username: string }): Promise<UserRow> {
  const values: Row = { username: input.username };
  if (input.email !== undefined) values.email = input.email;
  if (input.role !== undefined) values.role = input.role;
  if (input.password !== undefined) values.password = input.password;
  const row = await createItem('_cms_users', values);
  return userRowFromRow(row);
}

async function updateUser(username: string, input: UserInput): Promise<UserRow> {
  const values: Row = {};
  if (input.email !== undefined) values.email = input.email;
  if (input.role !== undefined) values.role = input.role;
  if (input.password !== undefined && input.password !== '') values.password = input.password;
  const row = await updateItem('_cms_users', username, values);
  return userRowFromRow(row);
}

async function deleteUser(username: string): Promise<void> {
  await deleteItem('_cms_users', username);
}

const LIST_ALL_PAGE_LIMIT = 200;
const LIST_ALL_MAX_ROWS = 50_000;
const LIST_ALL_MAX_PAGES = 500;

async function listAllRows(table: string, sort: string): Promise<Row[]> {
  const rows: Row[] = [];
  let offset = 0;
  let pages = 0;
  while (rows.length < LIST_ALL_MAX_ROWS && pages < LIST_ALL_MAX_PAGES) {
    const page = await listItems(table, {
      limit: LIST_ALL_PAGE_LIMIT,
      offset,
      sort,
    });
    const data = page.data;
    rows.push(...data);
    pages += 1;
    if (data.length === 0) break;
    const effective = page.meta.limit > 0 ? page.meta.limit : LIST_ALL_PAGE_LIMIT;
    if (data.length < effective) break;
    offset += data.length;
  }
  return rows;
}

/** List every role, following server-clamped pagination until exhausted. */
export async function listAllRoles(): Promise<RoleRow[]> {
  const rows = await listAllRows('_cms_roles', 'name');
  return rows.map(roleRowFromRow);
}

/** List every user, following server-clamped pagination until exhausted. */
export async function listAllUsers(): Promise<UserRow[]> {
  const rows = await listAllRows('_cms_users', 'username');
  return rows.map(userRowFromRow);
}

export const api = {
  me,
  login,
  logout,
  changePassword,
  plugins,
  schema,
  listItems,
  getItem,
  createItem,
  updateItem,
  deleteItem,
  createTable,
  dropTable,
  addColumn,
  dropColumn,
  createIndex,
  dropIndex,
  listFiles,
  headFile,
  downloadFile,
  uploadFile,
  moveFile,
  deleteFile,
  moveFolder,
  deleteKeys,
  deletePrefix,
  listRoles,
  listAllRoles,
  createRole,
  updateRole,
  deleteRole,
  listUsers,
  listAllUsers,
  createUser,
  updateUser,
  deleteUser,
};
