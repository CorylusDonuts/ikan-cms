// Hook composition and runner helpers. See PLAN.md §4.7 (hooks composition) and §4.8.

import type {
  AfterReadCtx,
  AfterWriteCtx,
  BeforeQueryCtx,
  FileAccessCtx,
  Hooks,
  Row,
} from '../types.ts';

/** Neutral hooks object with no behavior. */
export const defaultHooks: Hooks = {};

function definedHooks(hooks: (Hooks | undefined)[]): Hooks[] {
  return hooks.filter((h): h is Hooks => h !== undefined && h !== null);
}

function collectFn<K extends keyof Hooks>(
  hooks: Hooks[],
  key: K,
): NonNullable<Hooks[K]>[] {
  const fns: NonNullable<Hooks[K]>[] = [];
  for (const hook of hooks) {
    const fn = hook[key];
    if (typeof fn === 'function') fns.push(fn as NonNullable<Hooks[K]>);
  }
  return fns;
}

/**
 * Compose hooks field-wise:
 * - auth hooks (authenticate/onLogin/onCreateUser): first defined function wins.
 * - beforeQuery: run each in FORWARD order with the same ctx.
 * - afterRead / afterWrite: run each in REVERSE order, threading the returned
 *   value (undefined keeps the current value).
 * - onFileAccess: run each in FORWARD order.
 */
export function composeHooks(...hooks: (Hooks | undefined)[]): Hooks {
  const list = definedHooks(hooks);
  const composed: Hooks = {};

  for (const hook of list) {
    if (composed.authenticate === undefined && typeof hook.authenticate === 'function') {
      composed.authenticate = hook.authenticate;
    }
    if (composed.onLogin === undefined && typeof hook.onLogin === 'function') {
      composed.onLogin = hook.onLogin;
    }
    if (composed.onCreateUser === undefined && typeof hook.onCreateUser === 'function') {
      composed.onCreateUser = hook.onCreateUser;
    }
  }

  const beforeQueryFns = collectFn(list, 'beforeQuery');
  if (beforeQueryFns.length > 0) {
    composed.beforeQuery = async (ctx: BeforeQueryCtx): Promise<void> => {
      for (const fn of beforeQueryFns) {
        await fn(ctx);
      }
    };
  }

  const afterReadFns = collectFn(list, 'afterRead');
  if (afterReadFns.length > 0) {
    composed.afterRead = async (ctx: AfterReadCtx): Promise<Row[]> => {
      let current = ctx.rows;
      for (let i = afterReadFns.length - 1; i >= 0; i--) {
        const hookCtx: AfterReadCtx = { ...ctx, rows: current };
        const result = await afterReadFns[i]!(hookCtx);
        current = result === undefined ? hookCtx.rows : result;
      }
      return current;
    };
  }

  const afterWriteFns = collectFn(list, 'afterWrite');
  if (afterWriteFns.length > 0) {
    composed.afterWrite = async (ctx: AfterWriteCtx): Promise<Row | null> => {
      let current = ctx.result;
      for (let i = afterWriteFns.length - 1; i >= 0; i--) {
        const hookCtx: AfterWriteCtx = { ...ctx, result: current };
        const result = await afterWriteFns[i]!(hookCtx);
        current = result === undefined ? hookCtx.result : result;
      }
      return current;
    };
  }

  const fileAccessFns = collectFn(list, 'onFileAccess');
  if (fileAccessFns.length > 0) {
    composed.onFileAccess = async (ctx: FileAccessCtx): Promise<void> => {
      for (const fn of fileAccessFns) {
        await fn(ctx);
      }
    };
  }

  return composed;
}

export async function runBeforeQuery(
  hooks: Hooks | undefined,
  ctx: BeforeQueryCtx,
): Promise<void> {
  if (hooks?.beforeQuery !== undefined) {
    await hooks.beforeQuery(ctx);
  }
}

/**
 * Run afterRead hooks. When a hook exists, `ctx.rows` is deep-cloned first so
 * the caller's array (e.g. cached query rows) can never be mutated by hooks.
 * Uses the hook's returned array when it returns one, otherwise the (possibly
 * mutated) ctx.rows.
 */
export async function runAfterRead(
  hooks: Hooks | undefined,
  ctx: AfterReadCtx,
): Promise<Row[]> {
  const hook = hooks?.afterRead;
  if (hook === undefined) return ctx.rows;
  const cloned = structuredClone(ctx.rows);
  const hookCtx: AfterReadCtx = { ...ctx, action: 'select', rows: cloned };
  const result = await hook(hookCtx);
  return result === undefined ? hookCtx.rows : result;
}

/**
 * Run afterWrite hooks, threading the result. A hook returning undefined
 * keeps the current result (including null); a returned row/null replaces it.
 */
export async function runAfterWrite(
  hooks: Hooks | undefined,
  ctx: AfterWriteCtx,
): Promise<Row | null> {
  const hook = hooks?.afterWrite;
  if (hook === undefined) return ctx.result;
  const hookCtx: AfterWriteCtx = { ...ctx, result: ctx.result };
  const result = await hook(hookCtx);
  return result === undefined ? hookCtx.result : result;
}

/** Run onFileAccess hooks (observe/deny; a hook denies by throwing HttpError). */
export async function runFileAccess(
  hooks: Hooks | undefined,
  ctx: FileAccessCtx,
): Promise<void> {
  if (hooks?.onFileAccess !== undefined) {
    await hooks.onFileAccess(ctx);
  }
}
