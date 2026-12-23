import type { PluginDefinition } from '../types.ts';

/** Typed identity helper; validation happens in createPluginRegistry. */
export function definePlugin(def: PluginDefinition): PluginDefinition {
  return def;
}
