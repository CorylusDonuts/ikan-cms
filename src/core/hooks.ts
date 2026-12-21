// Event-based hook registry. See HOOKS_PLAN.md §3.3-§3.6 and §4.1.

import type {
  AfterCtx,
  BeforeCtx,
  ErrorCtx,
  Hook,
  HookEvent,
  HookEventBase,
  HookEventInput,
  HookEventPattern,
  HookEventResult,
  MatchCtx,
} from '../types.ts';
import type { RowsService } from './rows-service.ts';
import type { FileService } from '../files/service.ts';
import type { SchemaService } from './schema/service.ts';

export type HookServices = {
  rows: RowsService;
  files: FileService;
  schema: SchemaService;
};

export type PreparedHookEvent<E extends HookEvent> = {
  hasAfter: boolean;
  lastResult?: HookEventResult<E>;
  runBefore(input: HookEventInput<E>): Promise<void>;
  runAfter(input: HookEventInput<E>, result: HookEventResult<E>): Promise<HookEventResult<E>>;
  runError(
    input: HookEventInput<E>,
    error: unknown,
    phase: 'before' | 'operation' | 'after',
    result?: HookEventResult<E>,
  ): Promise<void>;
};

export type HookRegistry = {
  dispatch<E extends HookEvent>(
    event: E,
    base: HookEventBase<E>,
    input: HookEventInput<E>,
    operation: (input: HookEventInput<E>) => Promise<HookEventResult<E>>,
  ): Promise<HookEventResult<E>>;
  prepare<E extends HookEvent>(
    event: E,
    base: HookEventBase<E>,
    input: HookEventInput<E>,
  ): PreparedHookEvent<E>;
};

const HOOK_EVENTS = new Set<string>([
  'auth.authenticate',
  'auth.login',
  'auth.logout',
  'auth.password',
  'rows.select',
  'rows.insert',
  'rows.update',
  'rows.delete',
  'files.read',
  'files.list',
  'files.write',
  'files.delete',
  'files.move',
  'schema.createTable',
  'schema.dropTable',
  'schema.addColumn',
  'schema.dropColumn',
  'schema.createIndex',
  'schema.dropIndex',
  'lifecycle.startup',
]);

const HOOK_DOMAINS = new Set(['auth', 'rows', 'files', 'schema', 'lifecycle']);

function snapshotForMatch(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (Array.isArray(value)) {
    const existing = seen.get(value);
    if (existing !== undefined) return existing;
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) out.push(snapshotForMatch(item, seen));
    return out;
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const existing = seen.get(value);
    if (existing !== undefined) return existing;
    const out: Record<string, unknown> = {};
    seen.set(value, out);
    for (const [key, item] of Object.entries(value)) {
      out[key] = snapshotForMatch(item, seen);
    }
    return out;
  }
  return value;
}

function isValidPattern(value: unknown): value is HookEventPattern {
  if (typeof value !== 'string') return false;
  if (value === '*') return true;
  if (value.endsWith('.*')) {
    return HOOK_DOMAINS.has(value.slice(0, -2));
  }
  return HOOK_EVENTS.has(value);
}

function matchesPattern(pattern: HookEventPattern, event: HookEvent): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('.*')) {
    return event.startsWith(pattern.slice(0, -2) + '.');
  }
  return pattern === event;
}

function validateHook(value: unknown): asserts value is Hook {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid hook: must be an object');
  }
  const hook = value as Record<string, unknown>;
  if (!isValidPattern(hook.event)) {
    throw new Error(`invalid hook event pattern: ${String(hook.event)}`);
  }
  if (hook.match !== undefined && typeof hook.match !== 'function') {
    throw new Error('invalid hook match: must be a function');
  }
  for (const phase of ['before', 'after', 'error'] as const) {
    if (hook[phase] !== undefined && typeof hook[phase] !== 'function') {
      throw new Error(`invalid hook ${phase}: must be a function`);
    }
  }
}

export function createHookRegistry(
  deps: {
    system?: Hook[];
    user?: Hook[];
    getServices?: () => HookServices;
  } = {},
): HookRegistry {
  if (deps.system !== undefined && !Array.isArray(deps.system)) {
    throw new Error('invalid system hooks: must be an array');
  }
  if (deps.user !== undefined && !Array.isArray(deps.user)) {
    throw new Error('invalid hooks: must be an array');
  }
  const system = deps.system ?? [];
  const user = deps.user ?? [];
  for (const hook of [...system, ...user]) validateHook(hook);
  const hooks: Hook[] = [...system, ...user];

  function prepare<E extends HookEvent>(
    event: E,
    base: HookEventBase<E>,
    input: HookEventInput<E>,
  ): PreparedHookEvent<E> {
    const services = deps.getServices?.();
    const matched: Hook[] = [];

    for (const hook of hooks) {
      if (!matchesPattern(hook.event as HookEventPattern, event)) continue;
      if (hook.match !== undefined) {
        const baseSnapshot = snapshotForMatch(base) as HookEventBase<E>;
        const matchCtx = {
          event,
          ...baseSnapshot,
          input: snapshotForMatch(input),
        } as MatchCtx<HookEvent>;
        const ok = (hook.match as (ctx: MatchCtx<HookEvent>) => boolean)(matchCtx);
        if (!ok) continue;
      }
      matched.push(hook);
    }

    const hasAfter = matched.some((hook) => hook.after !== undefined);

    const buildBefore = (currentInput: HookEventInput<E>): BeforeCtx<E> =>
      ({
        event,
        ...base,
        input: currentInput,
        rows: services?.rows,
        files: services?.files,
        schema: services?.schema,
      }) as unknown as BeforeCtx<E>;

    const buildAfter = (
      currentInput: HookEventInput<E>,
      result: HookEventResult<E>,
    ): AfterCtx<E> =>
      ({
        event,
        ...base,
        input: currentInput,
        result,
        rows: services?.rows,
        files: services?.files,
        schema: services?.schema,
      }) as unknown as AfterCtx<E>;

    const buildError = (
      currentInput: HookEventInput<E>,
      error: unknown,
      phase: 'before' | 'operation' | 'after',
      result: HookEventResult<E> | undefined,
    ): ErrorCtx<E> =>
      ({
        event,
        ...base,
        input: currentInput,
        error,
        phase,
        ...(phase === 'after' ? { result } : {}),
        rows: services?.rows,
        files: services?.files,
        schema: services?.schema,
      }) as unknown as ErrorCtx<E>;

    const prepared: PreparedHookEvent<E> = {
      hasAfter,

      async runBefore(currentInput) {
        for (const hook of matched) {
          if (hook.before === undefined) continue;
          await (hook.before as (ctx: BeforeCtx<E>) => Promise<void> | void)(
            buildBefore(currentInput),
          );
        }
      },

      async runAfter(currentInput, result) {
        let current = result;
        prepared.lastResult = current;
        for (let i = matched.length - 1; i >= 0; i--) {
          const hook = matched[i]!;
          if (hook.after === undefined) continue;
          const ctx = buildAfter(currentInput, current);
          try {
            await (hook.after as (ctx: AfterCtx<E>) => Promise<void> | void)(ctx);
          } finally {
            current = ctx.result;
            prepared.lastResult = current;
          }
        }
        return current;
      },

      async runError(currentInput, error, phase, result) {
        for (let i = matched.length - 1; i >= 0; i--) {
          const hook = matched[i]!;
          if (hook.error === undefined) continue;
          try {
            await (hook.error as (ctx: ErrorCtx<E>) => Promise<void> | void)(
              buildError(currentInput, error, phase, result),
            );
          } catch {
            // Error hooks are observers; their failures are ignored.
          }
        }
      },
    };
    return prepared;
  }

  async function dispatch<E extends HookEvent>(
    event: E,
    base: HookEventBase<E>,
    input: HookEventInput<E>,
    operation: (input: HookEventInput<E>) => Promise<HookEventResult<E>>,
  ): Promise<HookEventResult<E>> {
    const prepared = prepare(event, base, input);
    let phase: 'before' | 'operation' | 'after' = 'before';
    let result: HookEventResult<E> | undefined;
    try {
      await prepared.runBefore(input);
      phase = 'operation';
      result = await operation(input);
      phase = 'after';
      return await prepared.runAfter(input, result);
    } catch (error) {
      await prepared.runError(
        input,
        error,
        phase,
        phase === 'after' ? (prepared.lastResult ?? result) : undefined,
      );
      throw error;
    }
  }

  return { dispatch, prepare };
}

export async function runHookEvent<E extends HookEvent>(
  hooks: HookRegistry | undefined,
  skipHooks: boolean | undefined,
  event: E,
  base: HookEventBase<E>,
  input: HookEventInput<E>,
  operation: (input: HookEventInput<E>) => Promise<HookEventResult<E>>,
  opts?: { cloneResult?: boolean },
): Promise<HookEventResult<E>> {
  if (skipHooks === true || hooks === undefined) {
    return operation(input);
  }
  const prepared = hooks.prepare(event, base, input);
  let phase: 'before' | 'operation' | 'after' = 'before';
  let result: HookEventResult<E> | undefined;
  try {
    await prepared.runBefore(input);
    phase = 'operation';
    result = await operation(input);
    if (opts?.cloneResult === true && prepared.hasAfter) {
      result = structuredClone(result) as HookEventResult<E>;
    }
    phase = 'after';
    return await prepared.runAfter(input, result);
  } catch (error) {
    await prepared.runError(
      input,
      error,
      phase,
      phase === 'after' ? (prepared.lastResult ?? result) : undefined,
    );
    throw error;
  }
}
