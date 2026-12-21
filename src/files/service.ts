// File service: permission-checked, normalized blob operations. See HOOKS_PLAN.md §3.4 and §4.2.
import { HttpError } from '../errors.ts';
import { canFolder, denied } from '../core/permissions.ts';
import { runHookEvent } from '../core/hooks.ts';
import type { HookRegistry, PreparedHookEvent } from '../core/hooks.ts';
import { normalizeKey, normalizePrefix } from './paths.ts';
import type {
  Action,
  BlobMeta,
  BlobObject,
  BlobStore,
  CallCtx,
  Caller,
  FileDeleteBatchResult,
  FileDeleteFailure,
  FileEntry,
  FileMoveBatchResult,
  FileMoveEntry,
  FileMoveFailure,
  HookEvent,
  HookEventBase,
  HookEventInput,
  HookEventResult,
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

export function createFileService(deps: { blob: BlobStore; hooks?: HookRegistry }): FileService {
  const hooks = deps.hooks;

  function fileBase(
    ctx: CallCtx,
  ): HookEventBase<'files.read'> | HookEventBase<'files.list'> | HookEventBase<'files.write'> | HookEventBase<'files.delete'> | HookEventBase<'files.move'> {
    return {
      caller: ctx.caller,
      ...(ctx.request !== undefined ? { request: ctx.request } : {}),
    } as HookEventBase<'files.read'>;
  }

  type PreparedItem<E extends HookEvent> = {
    input: HookEventInput<E>;
    prepared: PreparedHookEvent<E> | undefined;
  };

  function prepareItems<E extends HookEvent>(
    event: E,
    base: HookEventBase<E>,
    inputs: HookEventInput<E>[],
    ctx: CallCtx,
  ): PreparedItem<E>[] {
    const useHooks = hooks !== undefined && ctx.skipHooks !== true;
    return inputs.map((input) => ({
      input,
      prepared: useHooks ? hooks!.prepare(event, base, input) : undefined,
    }));
  }

  async function runBeforeItems<E extends HookEvent>(items: PreparedItem<E>[]): Promise<void> {
    for (const item of items) {
      if (item.prepared === undefined) continue;
      try {
        await item.prepared.runBefore(item.input);
      } catch (err) {
        await item.prepared.runError(item.input, err, 'before');
        throw err;
      }
    }
  }

  async function finishPrepared<E extends HookEvent>(
    item: PreparedItem<E>,
    operation: (input: HookEventInput<E>) => Promise<HookEventResult<E>>,
  ): Promise<HookEventResult<E>> {
    if (item.prepared === undefined) return operation(item.input);
    let phase: 'operation' | 'after' = 'operation';
    let result: HookEventResult<E> | undefined;
    try {
      result = await operation(item.input);
      phase = 'after';
      return await item.prepared.runAfter(item.input, result);
    } catch (err) {
      await item.prepared.runError(
        item.input,
        err,
        phase,
        phase === 'after' ? (item.prepared.lastResult ?? result) : undefined,
      );
      throw err;
    }
  }

  async function failPrepared<E extends HookEvent>(
    item: PreparedItem<E>,
    error: unknown,
    phase: 'operation' | 'after' = 'operation',
  ): Promise<never> {
    if (item.prepared !== undefined) {
      await item.prepared.runError(item.input, error, phase);
    }
    throw error;
  }

  function requireFolder(caller: Caller, key: string, action: Action): void {
    if (!canFolder(caller.permissions, key, action)) {
      throw denied(caller);
    }
  }

  return {
    async head(rawKey: string, ctx: CallCtx): Promise<BlobMeta | null> {
      const key = normalizeKey(rawKey);
      requireFolder(ctx.caller, key, 'read');
      const input: HookEventInput<'files.read'> = { key, kind: 'head' };
      return (await runHookEvent(
        hooks,
        ctx.skipHooks,
        'files.read',
        fileBase(ctx),
        input,
        async (finalInput) => {
          const finalKey = normalizeKey(finalInput.key);
          finalInput.key = finalKey;
          return deps.blob.head(finalKey);
        },
      )) as BlobMeta | null;
    },

    async get(
      rawKey: string,
      ctx: CallCtx,
      opts?: { range?: { offset: number; length: number } },
    ): Promise<BlobObject | null> {
      const key = normalizeKey(rawKey);
      requireFolder(ctx.caller, key, 'read');
      const input: HookEventInput<'files.read'> = {
        key,
        kind: 'get',
        ...(opts?.range !== undefined ? { range: opts.range } : {}),
      };
      return (await runHookEvent(
        hooks,
        ctx.skipHooks,
        'files.read',
        fileBase(ctx),
        input,
        async (finalInput) => {
          const finalKey = normalizeKey(finalInput.key);
          finalInput.key = finalKey;
          const blobOpts =
            finalInput.range !== undefined ? { range: finalInput.range } : undefined;
          return deps.blob.get(finalKey, blobOpts);
        },
      )) as BlobObject | null;
    },

    async put(
      rawKey: string,
      body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array,
      meta: { contentType?: string; custom?: Record<string, string> },
      ctx: CallCtx,
      preconditions?: FilePutPreconditions,
    ): Promise<BlobMeta> {
      const key = normalizeKey(rawKey);
      requireFolder(ctx.caller, key, 'write');
      const input: HookEventInput<'files.write'> = { key, meta: { ...meta } };
      return runHookEvent(
        hooks,
        ctx.skipHooks,
        'files.write',
        fileBase(ctx),
        input,
        async (finalInput) => {
          const finalKey = normalizeKey(finalInput.key);
          finalInput.key = finalKey;
          const finalMeta = finalInput.meta ?? {};

          // Conditional PUT checks happen after write permission/hook and before
          // the body is forwarded to blob.put. We call blob.head directly so a
          // write-only role does not need read permission on the key.
          if (
            preconditions !== undefined &&
            (preconditions.ifMatch !== undefined || preconditions.ifNoneMatch !== undefined)
          ) {
            const current = await deps.blob.head(finalKey);
            if (
              preconditions.ifMatch !== undefined &&
              !ifMatchSatisfied(preconditions.ifMatch, current)
            ) {
              throw new HttpError(412, 'PRECONDITION_FAILED', 'If-Match precondition failed');
            }
            if (
              preconditions.ifNoneMatch !== undefined &&
              ifNoneMatchFailed(preconditions.ifNoneMatch, current)
            ) {
              throw new HttpError(
                412,
                'PRECONDITION_FAILED',
                'If-None-Match precondition failed',
              );
            }
          }

          const blobMeta: { contentType?: string; custom?: Record<string, string> } = {};
          if (finalMeta.contentType !== undefined) blobMeta.contentType = finalMeta.contentType;
          if (finalMeta.custom !== undefined) blobMeta.custom = finalMeta.custom;
          const result = await deps.blob.put(finalKey, body, blobMeta);
          if (result !== null && result !== undefined) return result;
          const fallback = await deps.blob.head(finalKey);
          if (fallback === null) {
            throw new HttpError(500, 'INTERNAL', 'Blob store did not return metadata after put');
          }
          return fallback;
        },
      );
    },

    async delete(rawKey: string, ctx: CallCtx): Promise<boolean> {
      const key = normalizeKey(rawKey);
      requireFolder(ctx.caller, key, 'delete');
      const input: HookEventInput<'files.delete'> = { key };
      return runHookEvent(
        hooks,
        ctx.skipHooks,
        'files.delete',
        fileBase(ctx),
        input,
        async (finalInput) => {
          const finalKey = normalizeKey(finalInput.key);
          finalInput.key = finalKey;
          return deps.blob.delete(finalKey);
        },
      );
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
      const input: HookEventInput<'files.move'> = {
        from,
        to,
        ...(opts.overwrite !== undefined ? { overwrite: opts.overwrite } : {}),
      };
      return runHookEvent(
        hooks,
        ctx.skipHooks,
        'files.move',
        fileBase(ctx),
        input,
        async (finalInput) => {
          const finalFrom = normalizeKey(finalInput.from);
          const finalTo = normalizeKey(finalInput.to);
          finalInput.from = finalFrom;
          finalInput.to = finalTo;
          if (finalFrom === finalTo) {
            throw new HttpError(400, 'VALIDATION', 'from and to must differ');
          }
          const overwrite = finalInput.overwrite === true;

          const srcMeta = await deps.blob.head(finalFrom);
          if (srcMeta === null) {
            throw new HttpError(404, 'NOT_FOUND', 'File not found');
          }
          const destMeta = await deps.blob.head(finalTo);
          if (destMeta !== null && !overwrite) {
            throw new HttpError(409, 'CONFLICT', 'Destination already exists');
          }

          const object = await deps.blob.get(finalFrom);
          if (object === null) {
            throw new HttpError(404, 'NOT_FOUND', 'File not found');
          }

          const blobMeta: { contentType?: string; custom?: Record<string, string> } = {};
          if (object.contentType !== undefined) blobMeta.contentType = object.contentType;
          if (srcMeta.custom !== undefined) blobMeta.custom = srcMeta.custom;

          const result = await deps.blob.put(finalTo, object.body, blobMeta);
          const deleted = await deps.blob.delete(finalFrom);
          if (!deleted) {
            throw new HttpError(500, 'INTERNAL', 'source delete failed');
          }
          if (result !== null && result !== undefined) return result;
          const fallback = await deps.blob.head(finalTo);
          if (fallback === null) {
            return { key: finalTo, size: object.size };
          }
          return fallback;
        },
      );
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
      const normalizedFrom = normalizePrefix(fromPrefix);
      const normalizedTo = normalizePrefix(toPrefix);
      if (
        normalizedTo === normalizedFrom ||
        normalizedTo.startsWith(normalizedFrom) ||
        normalizedFrom.startsWith(normalizedTo)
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
        !canFolder(permissions, normalizedFrom, 'read') ||
        !canFolder(permissions, normalizedFrom, 'delete') ||
        !canFolder(permissions, normalizedTo, 'write')
      ) {
        throw denied(ctx.caller);
      }

      const listOpts: { prefix: string; cursor?: string; limit: number } = {
        prefix: normalizedFrom,
        limit,
      };
      if (cursor !== undefined) listOpts.cursor = cursor;
      const list = await deps.blob.list(listOpts);

      const plans: FileMoveEntry[] = list.items.map((item) => ({
        from: item.key,
        to: normalizedTo + item.key.slice(normalizedFrom.length),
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

      const base = fileBase(ctx);
      const inputs: HookEventInput<'files.move'>[] = plans.map((plan) => ({
        from: plan.from,
        to: plan.to,
        ...(opts.overwrite !== undefined ? { overwrite: opts.overwrite } : {}),
      }));
      const items = prepareItems('files.move', base, inputs, ctx);
      await runBeforeItems(items);

      // Structural validation after hook mutations.
      for (const item of items) {
        try {
          const finalFrom = normalizeKey(item.input.from);
          const finalTo = normalizeKey(item.input.to);
          item.input.from = finalFrom;
          item.input.to = finalTo;
          if (finalFrom === finalTo) {
            throw new HttpError(400, 'VALIDATION', 'from and to must differ');
          }
        } catch (err) {
          await failPrepared(item, err, 'operation');
        }
      }

      // Conflict preflight using final destinations and final overwrite flags.
      const claimed = new Set<string>();
      for (const item of items) {
        if (claimed.has(item.input.to)) {
          await failPrepared(
            item,
            new HttpError(409, 'CONFLICT', 'duplicate destination: ' + item.input.to),
            'operation',
          );
        }
        claimed.add(item.input.to);
        if (item.input.overwrite === true) continue;
        const existing = await deps.blob.head(item.input.to);
        if (existing !== null) {
          await failPrepared(
            item,
            new HttpError(409, 'CONFLICT', 'destination already exists: ' + item.input.to),
            'operation',
          );
        }
      }

      // Best-effort sequential execution (non-atomic): failures are reported
      // per object and remaining plans still run.
      const moved: FileMoveEntry[] = [];
      const failed: FileMoveFailure[] = [];
      const executions = items.map((item) => ({
        item,
        from: item.input.from,
        to: item.input.to,
      }));
      for (const execution of executions) {
        const { item, from, to } = execution;
        try {
          await finishPrepared(item, async () => {
            const finalFrom = from;
            const finalTo = to;
            const srcMeta = await deps.blob.head(finalFrom);
            if (srcMeta === null) {
              throw new HttpError(404, 'NOT_FOUND', 'File not found');
            }
            const obj = await deps.blob.get(finalFrom);
            if (obj === null) {
              throw new HttpError(404, 'NOT_FOUND', 'File not found');
            }
            const putMeta: { contentType?: string; custom?: Record<string, string> } = {};
            const contentType = obj.contentType ?? srcMeta.contentType;
            if (contentType !== undefined) putMeta.contentType = contentType;
            if (srcMeta.custom !== undefined) putMeta.custom = srcMeta.custom;
            const putResult = await deps.blob.put(finalTo, obj.body, putMeta);
            let resultMeta: BlobMeta;
            if (putResult !== null && putResult !== undefined) {
              resultMeta = putResult;
            } else {
              const fallback = await deps.blob.head(finalTo);
              resultMeta = fallback ?? {
                key: finalTo,
                size: srcMeta.size,
                ...(obj.etag !== undefined ? { etag: obj.etag } : {}),
              };
            }
            const deleted = await deps.blob.delete(finalFrom);
            if (!deleted) {
              throw new HttpError(500, 'INTERNAL', 'source delete failed');
            }
            return resultMeta;
          });
          moved.push({ from, to });
        } catch (err) {
          failed.push({
            from,
            to,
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
      for (const rawKey of keys) {
        const key = normalizeKey(rawKey);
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

      const base = fileBase(ctx);
      const inputs: HookEventInput<'files.delete'>[] = uniqueKeys.map((key) => ({ key }));
      const items = prepareItems('files.delete', base, inputs, ctx);
      await runBeforeItems(items);

      for (const item of items) {
        try {
          const finalKey = normalizeKey(item.input.key);
          item.input.key = finalKey;
        } catch (err) {
          await failPrepared(item, err, 'operation');
        }
      }

      const deleted: string[] = [];
      const failed: FileDeleteFailure[] = [];
      for (const item of items) {
        const key = item.input.key;
        try {
          const result = await finishPrepared(item, async () => deps.blob.delete(key));
          if (result) {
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
      const normalizedPrefix = normalizePrefix(prefix);
      const limit = validateBatchLimit(opts.limit);
      const cursor = validateBatchCursor(opts.cursor);

      // Prefix-level RBAC preflight before listing so unauthorized callers
      // cannot probe existence/content (or get an empty 200).
      const permissions = ctx.caller.permissions;
      if (!canFolder(permissions, normalizedPrefix, 'delete')) {
        throw denied(ctx.caller);
      }

      const listOpts: { prefix: string; limit: number; cursor?: string } = {
        prefix: normalizedPrefix,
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

      const base = fileBase(ctx);
      const inputs: HookEventInput<'files.delete'>[] = keys.map((key) => ({ key }));
      const items = prepareItems('files.delete', base, inputs, ctx);
      await runBeforeItems(items);

      for (const item of items) {
        try {
          const finalKey = normalizeKey(item.input.key);
          item.input.key = finalKey;
        } catch (err) {
          await failPrepared(item, err, 'operation');
        }
      }

      const deleted: string[] = [];
      const failed: FileDeleteFailure[] = [];
      for (const item of items) {
        const key = item.input.key;
        try {
          const result = await finishPrepared(item, async () => deps.blob.delete(key));
          if (result) {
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
      const input: HookEventInput<'files.list'> = {
        prefix: dir,
        ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts.includeHidden !== undefined ? { includeHidden: opts.includeHidden } : {}),
      };
      return runHookEvent(
        hooks,
        ctx.skipHooks,
        'files.list',
        fileBase(ctx),
        input,
        async (finalInput) => {
          const finalPrefix = normalizePrefix(finalInput.prefix);
          finalInput.prefix = finalPrefix;
          const limit = clampLimit(finalInput.limit);
          const result = await deps.blob.list({
            prefix: finalPrefix,
            cursor: finalInput.cursor,
            delimiter: '/',
            limit,
          });

          const permissions = ctx.caller.permissions;
          const includeHidden = finalInput.includeHidden === true;
          const folders: FileEntry[] = [];
          for (const prefix of result.prefixes) {
            const entry: FileEntry = {
              name: lastSegment(prefix),
              key: prefix,
              isFolder: true,
            };
            if (
              canFolder(permissions, entry.key, 'read') &&
              (includeHidden || !entry.name.startsWith('.'))
            ) {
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
            if (
              canFolder(permissions, entry.key, 'read') &&
              (includeHidden || !entry.name.startsWith('.'))
            ) {
              files.push(entry);
            }
          }
          files.sort(compareEntryNames);

          return { entries: [...folders, ...files], cursor: result.cursor };
        },
      );
    },
  };
}
