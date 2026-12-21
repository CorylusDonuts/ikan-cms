// Startup gate: system migration once, then lifecycle.startup hooks sequentially.
// See HOOKS_PLAN.md §3.4 and §4.2.

import type { CmsConfig, HookEventInput, StartupCtx, TableSpec } from '../types.ts';
import type { SchemaService } from './schema/service.ts';
import { runHookEvent } from './hooks.ts';
import type { HookRegistry } from './hooks.ts';

export type StartupGate = {
  ensureStarted(env: unknown): Promise<void>;
  migrate(env: unknown): Promise<void>;
};

export function createStartupGate(deps: {
  getConfig: (env: unknown) => CmsConfig;
  systemMigrate: (config: CmsConfig) => Promise<void>;
  schema: SchemaService;
  hooks?: HookRegistry;
}): StartupGate {
  let started: Promise<void> | null = null;

  async function runStartup(env: unknown): Promise<void> {
    const config = deps.getConfig(env);
    await deps.systemMigrate(config);
    const input: HookEventInput<'lifecycle.startup'> = {
      sql: config.sql,
      blob: config.blob,
      config,
      ensureSchema: (specs: TableSpec[]) => deps.schema.ensureSchema(specs),
    };
    const ctx: StartupCtx = input;
    await runHookEvent(deps.hooks, undefined, 'lifecycle.startup', {}, ctx, async () => {});
  }

  function ensureStarted(env: unknown): Promise<void> {
    if (started !== null) return started;
    let promise: Promise<void>;
    promise = runStartup(env).catch((err: unknown) => {
      if (started === promise) started = null;
      throw err;
    });
    started = promise;
    return promise;
  }

  async function migrate(env: unknown): Promise<void> {
    const config = deps.getConfig(env);
    await deps.systemMigrate(config);
  }

  return { ensureStarted, migrate };
}
