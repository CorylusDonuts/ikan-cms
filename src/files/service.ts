// File service: permission-checked, normalized blob operations. See PLAN.md §4.9.
import { HttpError } from '../errors.ts';
import { canFolder, denied } from '../core/permissions.ts';
import { normalizeKey, normalizePrefix } from './paths.ts';
import type {
  Action,
  BlobMeta,
  BlobObject,
  BlobStore,
  CallCtx,
  Caller,
  FileAccessCtx,
  FileDeleteBatchResult,
  FileDeleteFailure,
  FileEntry,
  FileMoveBatchResult,
  FileMoveEntry,
  FileMoveFailure,
  Hooks,
  RolePermissions,
} from '../types.ts';

export type FileService = {
  head(key: string, ctx: CallCtx): Promise<BlobMeta | null>;
  get(
    key: string,
    ctx: CallCtx,
    opts?: { range?: { offset: number; length: number } },
  ): Promise<BlobObject | null>;
  put(
    key: string,
    body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
    meta: { contentType?: string; custom?: Record<string, string> },
    ctx: CallCtx,
    preconditions?: FilePutPreconditions,
  ): Promise<BlobMeta>;
  delete(key: string, ctx: CallCtx): Promise<boolean>;
  move(
    from: string,
    to: string,
    opts: { overwrite?: boolean },
    ctx: CallCtx,
  ): Promise<BlobMeta>;
  list(
    dir: string,
    opts: { cursor?: string; limit?: number; includeHidden?: boolean },
    ctx: CallCtx,
  ): Promise<{ entries: FileEntry[]; cursor: string | null }>;
  movePrefix(
    fromPrefix: string,
    toPrefix: string,
    opts: { overwrite?: boolean; limit?: number; cursor?: string },
    ctx: CallCtx,
  ): Promise<FileMoveBatchResult>;
  deleteKeys(keys: string[], ctx: CallCtx): Promise<FileDeleteBatchResult>;
  deletePrefix(
    prefix: string,
    opts: { limit?: number; cursor?: string },
    ctx: CallCtx,
  ): Promise<FileDeleteBatchResult>;
};

export type FilePutPreconditions = {
  ifMatch?: string;
  ifNoneMatch?: string;
};

const DEFAULT_LIST_LIMIT = 200;
const MIN_LIST_LIMIT = 1;
const MAX_LIST_LIMIT = 1000;

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIST_LIMIT;
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    throw new HttpError(400, 'VALIDATION', 'limit must be a finite number');
  }
  const truncated = Math.trunc(limit);
  return Math.max(MIN_LIST_LIMIT, Math.min(MAX_LIST_LIMIT, truncated));
}

const DEFAULT_BATCH_LIMIT = 1000;

function validateBatchLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_BATCH_LIMIT;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new HttpError(400, 'VALIDATION', 'limit must be an integer between 1 and 1000');
  }
  return limit;
}

function validateBatchCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined;
  if (typeof cursor !== 'string' || cursor.length === 0) {
    throw new HttpError(400, 'VALIDATION', 'cursor must be a non-empty string');
  }
  return cursor;
}

function errorMessage(err: unknown): string {
  // Never leak internal error details from non-HttpError exceptions to clients.
  return err instanceof HttpError ? err.message : 'Internal error';
}

function hasAnyFolderRead(permissions: RolePermissions): boolean {
  for (const actions of Object.values(permissions.folders)) {
    if (Array.isArray(actions) && actions.includes('read')) return true;
  }
  return false;
}

function lastSegment(key: string): string {
  const trimmed = key.endsWith('/') ? key.slice(0, -1) : key;
  const index = trimmed.lastIndexOf('/');
  return index === -1 ? trimmed : trimmed.slice(index + 1);
}

function compareEntryNames(a: FileEntry, b: FileEntry): number {
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  return 0;
}

function headerTokens(header: string): string[] {
  return header.split(',').map((token) => token.trim());
}

function etagToken(token: string): string | null {
  // Weak entity tags are not supported for conditional writes.
  if (token.startsWith('W/')) return null;
  if (token.length >= 2 && token.startsWith('"') && token.endsWith('"')) {
    return token.slice(1, -1);
  }
  return token;
}

function ifMatchSatisfied(header: string, current: BlobMeta | null): boolean {
  if (current === null) return false;
  const tokens = headerTokens(header);
  if (tokens.includes('*')) return true;
  if (current.etag === undefined) return false;
  for (const token of tokens) {
    if (token === '') continue;
    const etag = etagToken(token);
    if (etag !== null && etag === current.etag) return true;
  }
  return false;
}

function ifNoneMatchFailed(header: string, current: BlobMeta | null): boolean {
  // Only '*' is supported for conditional PUT; other tokens are ignored.
  if (current === null) return false;
  return headerTokens(header).includes('*');
}

export function createFileService(deps: { blob: BlobStore; hooks?: Hooks }): FileService {
  async function runFileAccessHook(hookCtx: FileAccessCtx): Promise<void> {
    const hook = deps.hooks?.onFileAccess;
    if (!hook) return;
    await hook(hookCtx);
  }

  function requireFolder(caller: Caller, key: string, action: Action): void {
    if (!canFolder(caller.permissions, key, action)) {
      throw denied(caller);
    }
  }

  async function objectOp(
    op: 'read' | 'write' | 'delete',
    rawKey: string,
    ctx: CallCtx,
  ): Promise<string> {
    const key = normalizeKey(rawKey);
    requireFolder(ctx.caller, key, op);
    await runFileAccessHook({ op, key, caller: ctx.caller, request: ctx.request });
    return key;
  }

  return {
    async head(rawKey: string, ctx: CallCtx): Promise<BlobMeta | null> {
      const key = await objectOp('read', rawKey, ctx);
      return deps.blob.head(key);
    },

    async get(
      rawKey: string,
      ctx: CallCtx,
      opts?: { range?: { offset: number; length: number } },
    ): Promise<BlobObject | null> {
      const key = await objectOp('read', rawKey, ctx);
      const blobOpts = opts?.range ? { range: opts.range } : undefined;
      return deps.blob.get(key, blobOpts);
    },

    async put(
      rawKey: string,
      body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
      meta: { contentType?: string; custom?: Record<string, string> },
      ctx: CallCtx,
      preconditions?: FilePutPreconditions,
    ): Promise<BlobMeta> {
      const key = await objectOp('write', rawKey, ctx);

      // Conditional PUT checks happen after write permission/hook and before the
      // body is forwarded to blob.put. We call blob.head directly so a write-only
      // role does not need read permission on the key. R2 has no atomic
      // conditional-put guarantee in our BlobStore abstraction; best effort.
      if (
        preconditions !== undefined &&
        (preconditions.ifMatch !== undefined || preconditions.ifNoneMatch !== undefined)
      ) {
        const current = await deps.blob.head(key);
        if (preconditions.ifMatch !== undefined && !ifMatchSatisfied(preconditions.ifMatch, current)) {
          throw new HttpError(412, 'PRECONDITION_FAILED', 'If-Match precondition failed');
        }
        if (
          preconditions.ifNoneMatch !== undefined &&
          ifNoneMatchFailed(preconditions.ifNoneMatch, current)
        ) {
          throw new HttpError(412, 'PRECONDITION_FAILED', 'If-None-Match precondition failed');
        }
      }

      const blobMeta: { contentType?: string; custom?: Record<string, string> } = {};
      if (meta.contentType !== undefined) blobMeta.contentType = meta.contentType;
      if (meta.custom !== undefined) blobMeta.custom = meta.custom;
      const result = await deps.blob.put(key, body, blobMeta);
      if (result !== null && result !== undefined) return result;
      const fallback = await deps.blob.head(key);
      if (fallback === null) {
        throw new HttpError(500, 'INTERNAL', 'Blob store did not return metadata after put');
      }
      return fallback;
    },

    async delete(rawKey: string, ctx: CallCtx): Promise<boolean> {
      const key = await objectOp('delete', rawKey, ctx);
      return deps.blob.delete(key);
    },

    async move(
      rawFrom: string,
      rawTo: string,
      opts: { overwrite?: boolean },
      ctx: CallCtx,
    ): Promise<BlobMeta> {
      const from = normalizeKey(rawFrom);
      const to = normalizeKey(rawTo);
      if (from === to) {
        throw new HttpError(400, 'VALIDATION', 'from and to must differ');
      }
      const permissions = ctx.caller.permissions;
      if (
        !canFolder(permissions, from, 'read') ||
        !canFolder(permissions, from, 'delete') ||
        !canFolder(permissions, to, 'write')
      ) {
        throw denied(ctx.caller);
      }
      await runFileAccessHook({
        op: 'move',
        key: from,
        to,
        caller: ctx.caller,
        request: ctx.request,
      });

      const srcMeta = await deps.blob.head(from);
      if (srcMeta === null) {
        throw new HttpError(404, 'NOT_FOUND', 'File not found');
      }
      const destMeta = await deps.blob.head(to);
      if (destMeta !== null && opts.overwrite !== true) {
        throw new HttpError(409, 'CONFLICT', 'Destination already exists');
      }

      const object = await deps.blob.get(from);
      if (object === null) {
        throw new HttpError(404, 'NOT_FOUND', 'File not found');
      }

      const blobMeta: { contentType?: string; custom?: Record<string, string> } = {};
      if (object.contentType !== undefined) blobMeta.contentType = object.contentType;
      if (srcMeta.custom !== undefined) blobMeta.custom = srcMeta.custom;

      // Copy-then-delete is not atomic (R2 has no rename). If put fails the
      // source remains; if delete fails the destination has already been
      // written and the error propagates.
      const result = await deps.blob.put(to, object.body, blobMeta);
      await deps.blob.delete(from);
      if (result !== null && result !== undefined) return result;
      const fallback = await deps.blob.head(to);
      if (fallback === null) {
        return { key: to, size: object.size };
      }
      return fallback;
    },

    async movePrefix(
      fromPrefix: string,
      toPrefix: string,
      opts: { overwrite?: boolean; limit?: number; cursor?: string },
      ctx: CallCtx,
    ): Promise<FileMoveBatchResult> {
      if (
        typeof fromPrefix !== 'string' ||
        fromPrefix === '' ||
        !fromPrefix.endsWith('/') ||
        typeof toPrefix !== 'string' ||
        toPrefix === '' ||
        !toPrefix.endsWith('/')
      ) {
        throw new HttpError(
          400,
          'VALIDATION',
          'from and to must be non-empty folder prefixes ending with "/"',
        );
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
      const limit = validateBatchLimit(opts.limit);
      const cursor = validateBatchCursor(opts.cursor);

      // Prefix-level RBAC preflight before listing so unauthorized callers
      // cannot probe existence/content (or get an empty 200).
      const permissions = ctx.caller.permissions;
      if (
        !canFolder(permissions, fromPrefix, 'read') ||
        !canFolder(permissions, fromPrefix, 'delete') ||
        !canFolder(permissions, toPrefix, 'write')
      ) {
        throw denied(ctx.caller);
      }

      const listOpts: { prefix: string; cursor?: string; limit: number } = {
        prefix: fromPrefix,
        limit,
      };
      if (cursor !== undefined) listOpts.cursor = cursor;
      const list = await deps.blob.list(listOpts);

      const plans: FileMoveEntry[] = list.items.map((item) => ({
        from: item.key,
        to: toPrefix + item.key.slice(fromPrefix.length),
      }));

      // Per-key RBAC preflight for every object before any hook or mutation.
      for (const plan of plans) {
        if (
          !canFolder(permissions, plan.from, 'read') ||
          !canFolder(permissions, plan.from, 'delete') ||
          !canFolder(permissions, plan.to, 'write')
        ) {
          throw denied(ctx.caller);
        }
      }

      // Hook preflight for every object before any mutation.
      for (const plan of plans) {
        await runFileAccessHook({
          op: 'move',
          key: plan.from,
          to: plan.to,
          caller: ctx.caller,
          request: ctx.request,
        });
      }

      // Conflict preflight when overwrite is not enabled.
      if (opts.overwrite !== true) {
        for (const plan of plans) {
          const existing = await deps.blob.head(plan.to);
          if (existing !== null) {
            throw new HttpError(409, 'CONFLICT', 'destination already exists: ' + plan.to);
          }
        }
      }

      // Best-effort sequential execution (non-atomic): failures are reported
      // per object and remaining plans still run.
      const moved: FileMoveEntry[] = [];
      const failed: FileMoveFailure[] = [];
      for (const plan of plans) {
        try {
          const srcMeta = await deps.blob.head(plan.from);
          if (srcMeta === null) {
            failed.push({
              from: plan.from,
              to: plan.to,
              code: 'NOT_FOUND',
              message: 'File not found',
            });
            continue;
          }
          const obj = await deps.blob.get(plan.from);
          if (obj === null) {
            failed.push({
              from: plan.from,
              to: plan.to,
              code: 'NOT_FOUND',
              message: 'File not found',
            });
            continue;
          }
          await deps.blob.put(plan.to, obj.body, {
            contentType: obj.contentType ?? srcMeta.contentType,
            custom: srcMeta.custom,
          });
          const deleted = await deps.blob.delete(plan.from);
          if (deleted) {
            moved.push({ from: plan.from, to: plan.to });
          } else {
            failed.push({
              from: plan.from,
              to: plan.to,
              code: 'INTERNAL',
              message: 'source delete failed',
            });
          }
        } catch (err) {
          failed.push({
            from: plan.from,
            to: plan.to,
            code: err instanceof HttpError ? err.code : 'INTERNAL',
            message: errorMessage(err),
          });
        }
      }

      return { moved, failed, nextCursor: list.cursor };
    },

    async deleteKeys(keys: string[], ctx: CallCtx): Promise<FileDeleteBatchResult> {
      const uniqueKeys: string[] = [];
      const seen = new Set<string>();
      for (const key of keys) {
        if (seen.has(key)) continue;
        seen.add(key);
        uniqueKeys.push(key);
      }

      // RBAC preflight for every key before any hook or deletion.
      const permissions = ctx.caller.permissions;
      for (const key of uniqueKeys) {
        if (!canFolder(permissions, key, 'delete')) {
          throw denied(ctx.caller);
        }
      }

      // Hook preflight for every key before any deletion.
      for (const key of uniqueKeys) {
        await runFileAccessHook({
          op: 'delete',
          key,
          caller: ctx.caller,
          request: ctx.request,
        });
      }

      const deleted: string[] = [];
      const failed: FileDeleteFailure[] = [];
      for (const key of uniqueKeys) {
        try {
          const ok = await deps.blob.delete(key);
          if (ok) {
            deleted.push(key);
          } else {
            failed.push({ key, code: 'NOT_FOUND', message: 'File not found' });
          }
        } catch (err) {
          failed.push({
            key,
            code: err instanceof HttpError ? err.code : 'INTERNAL',
            message: errorMessage(err),
          });
        }
      }
      return { deleted, failed, nextCursor: null };
    },

    async deletePrefix(
      prefix: string,
      opts: { limit?: number; cursor?: string },
      ctx: CallCtx,
    ): Promise<FileDeleteBatchResult> {
      if (typeof prefix !== 'string' || prefix === '' || !prefix.endsWith('/')) {
        throw new HttpError(
          400,
          'VALIDATION',
          'prefix must be a non-empty folder prefix ending with "/"',
        );
      }
      const limit = validateBatchLimit(opts.limit);
      const cursor = validateBatchCursor(opts.cursor);

      // Prefix-level RBAC preflight before listing so unauthorized callers
      // cannot probe existence/content (or get an empty 200).
      const permissions = ctx.caller.permissions;
      if (!canFolder(permissions, prefix, 'delete')) {
        throw denied(ctx.caller);
      }

      const listOpts: { prefix: string; cursor?: string; limit: number } = {
        prefix,
        limit,
      };
      if (cursor !== undefined) listOpts.cursor = cursor;
      const list = await deps.blob.list(listOpts);
      const keys = list.items.map((item) => item.key);

      // Per-key RBAC preflight for every key before any hook or deletion.
      for (const key of keys) {
        if (!canFolder(permissions, key, 'delete')) {
          throw denied(ctx.caller);
        }
      }

      // Hook preflight for every key before any deletion.
      for (const key of keys) {
        await runFileAccessHook({
          op: 'delete',
          key,
          caller: ctx.caller,
          request: ctx.request,
        });
      }

      const deleted: string[] = [];
      const failed: FileDeleteFailure[] = [];
      for (const key of keys) {
        try {
          const ok = await deps.blob.delete(key);
          if (ok) {
            deleted.push(key);
          } else {
            failed.push({ key, code: 'NOT_FOUND', message: 'File not found' });
          }
        } catch (err) {
          failed.push({
            key,
            code: err instanceof HttpError ? err.code : 'INTERNAL',
            message: errorMessage(err),
          });
        }
      }
      return { deleted, failed, nextCursor: list.cursor };
    },

    async list(
      rawDir: string,
      opts: { cursor?: string; limit?: number; includeHidden?: boolean },
      ctx: CallCtx,
    ): Promise<{ entries: FileEntry[]; cursor: string | null }> {
      const dir = normalizePrefix(rawDir);
      if (dir === '') {
        if (!hasAnyFolderRead(ctx.caller.permissions)) {
          throw denied(ctx.caller);
        }
      } else if (!canFolder(ctx.caller.permissions, dir, 'read')) {
        throw denied(ctx.caller);
      }
      await runFileAccessHook({
        op: 'list',
        prefix: dir,
        caller: ctx.caller,
        request: ctx.request,
      });

      const limit = clampLimit(opts.limit);
      const result = await deps.blob.list({
        prefix: dir,
        cursor: opts.cursor,
        delimiter: '/',
        limit,
      });

      const permissions = ctx.caller.permissions;
      const includeHidden = opts.includeHidden === true;
      const folders: FileEntry[] = [];
      for (const prefix of result.prefixes) {
        const entry: FileEntry = {
          name: lastSegment(prefix),
          key: prefix,
          isFolder: true,
        };
        if (canFolder(permissions, entry.key, 'read') && (includeHidden || !entry.name.startsWith('.'))) {
          folders.push(entry);
        }
      }
      folders.sort(compareEntryNames);

      const files: FileEntry[] = [];
      for (const item of result.items) {
        const entry: FileEntry = {
          name: lastSegment(item.key),
          key: item.key,
          isFolder: false,
          size: item.size,
        };
        if (item.uploaded !== undefined) entry.uploaded = item.uploaded;
        if (item.etag !== undefined) entry.etag = item.etag;
        if (item.contentType !== undefined) entry.contentType = item.contentType;
        if (canFolder(permissions, entry.key, 'read') && (includeHidden || !entry.name.startsWith('.'))) {
          files.push(entry);
        }
      }
      files.sort(compareEntryNames);

      return { entries: [...folders, ...files], cursor: result.cursor };
    },
  };
}
