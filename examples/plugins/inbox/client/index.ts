// Example framework-agnostic plugin client entry.
// Built as a self-contained browser ESM bundle by `buildPluginAssets`; the
// panel shell dynamic-imports it and mounts route views inside the panel.
// See PLUGIN_SYSTEM.md §7 and §9.
/// <reference path="./css.d.ts" />
import { definePanelPlugin } from 'ikan-cms/panel-client';
import type { PanelClientPluginDefinition } from 'ikan-cms/panel-client';
import './style.css';
import { createInboxListView, createMessageView } from './views.ts';

// `definePanelPlugin` is a typed identity helper; the shell validates the
// module shape and routes (`apiVersion === 1`, path grammar, duplicates).
const inboxClient: PanelClientPluginDefinition = definePanelPlugin({
  apiVersion: 1,
  routes: [
    { path: '/', view: createInboxListView },
    // `load` demonstrates a lazily created view (the bundler may split it).
    { path: '/messages/:id', load: async () => createMessageView },
  ],
});

export default inboxClient;
