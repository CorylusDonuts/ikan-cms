// Startup gate: system migration once, then user onStartup hooks sequentially.
// See PLAN.md §4.8.

import type { CmsConfig, StartupCtx, TableSpec } from '../types.ts';
import type { SchemaService } from './schema/service.ts';

export type StartupGate = {
  ensureStarted(env: unknown): Promise<void>;
  migrate(env: unknown): Promise<void>;
};

export function createStartupGate(deps: {
  getConfig: (env: unknown) => CmsConfig;
  systemMigrate: (config: CmsConfig) => Promise<void>;
  schema: SchemaService;
}): StartupGate {
  let started: Promise<void> | null = null;

  async function runStartup(env: unknown): Promise<void> {
    const config = deps.getConfig(env);
    await deps.systemMigrate(config);
    const ctx: StartupCtx = {
      sql: config.sql,
      blob: config.blob,
      config,
      ensureSchema: (specs: TableSpec[]) => deps.schema.ensureSchema(specs),
    };
    for (const hook of config.onStartup ?? []) {
      await hook(ctx);
    }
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
