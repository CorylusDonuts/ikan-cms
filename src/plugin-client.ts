// Framework-agnostic client plugin protocol entry point.
// Must not import panel internals, Svelte, or browser-only globals at module scope.
// See PLUGIN_SYSTEM.md §7.1/§7.3.

import type { PanelClientPluginDefinition } from './types.ts';

export const PANEL_PLUGIN_API_VERSION = 1 as const;

export function definePanelPlugin(
  def: PanelClientPluginDefinition,
): PanelClientPluginDefinition {
  return def;
}

export type {
  Theme,
  Action,
  PanelStore,
  PanelApiOptions,
  PanelRouteTarget,
  PanelHost,
  PanelRouteProps,
  PanelRouteView,
  PanelRouteViewFactory,
  PanelClientRoute,
  PanelClientPluginDefinition,
} from './types.ts';
