// Framework-agnostic client plugin protocol entry point.
// Must not import panel internals, Svelte, or browser-only globals at module scope.
// See PLUGIN_SYSTEM.md §7.1/§7.3.
export const PANEL_PLUGIN_API_VERSION = 1;
export function definePanelPlugin(def) {
    return def;
}
