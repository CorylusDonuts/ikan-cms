// Reactive plugin manifest store (Svelte 5 runes).
// Generation/abort/race logic lives in plugin-runtime.ts.
import type { PanelPluginManifest } from '../../types.ts';
import { ApiError, api } from './api.ts';
import { canLoadPlugins } from './landing.ts';
import { createPluginsStoreController } from './plugin-runtime.ts';
import type { PluginsStoreStatus } from './plugin-runtime.ts';
import { sessionStore } from './session.svelte.ts';

let status = $state<PluginsStoreStatus>('loading');
let plugins = $state<PanelPluginManifest[]>([]);
let error = $state<string | null>(null);

const controller = createPluginsStoreController({
  load: (signal) => api.plugins(signal),
  onChange: (next) => {
    status = next.status;
    plugins = next.plugins;
    error = next.error;
  },
  isAuthError: (err) => err instanceof ApiError && err.status === 401,
});

export const pluginsStore = {
  get status(): PluginsStoreStatus {
    return status;
  },
  get plugins(): PanelPluginManifest[] {
    return plugins;
  },
  get error(): string | null {
    return error;
  },
};

/** Load the accessible plugin manifests for the current panel session. */
export function loadPlugins(): Promise<void> {
  if (!canLoadPlugins(sessionStore.session)) {
    controller.reset();
    return Promise.resolve();
  }
  return controller.load();
}

/** Abort any in-flight load and clear manifest state. */
export function resetPlugins(): void {
  controller.reset();
}
