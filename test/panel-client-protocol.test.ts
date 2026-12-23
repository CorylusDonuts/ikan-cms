import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PANEL_PLUGIN_API_VERSION,
  definePanelPlugin,
} from '../src/plugin-client.ts';
import type {
  Action,
  PanelApiOptions,
  PanelClientPluginDefinition,
  PanelClientRoute,
  PanelHost,
  PanelRouteProps,
  PanelRouteTarget,
  PanelRouteView,
  PanelRouteViewFactory,
  PanelStore,
  Theme,
} from '../src/plugin-client.ts';
import { definePlugin as definePluginFromIndex } from '../src/index.ts';
import type { HttpMethod } from '../src/index.ts';
import { definePlugin } from '../src/plugins/define.ts';
import {
  PANEL_PLUGIN_API_VERSION as indexApiVersion,
  definePanelPlugin as definePanelPluginFromIndex,
} from '../src/index.ts';
import type { PluginDefinition } from '../src/types.ts';

test('panel client protocol: API version is 1 and exported from both entry points', () => {
  assert.equal(PANEL_PLUGIN_API_VERSION, 1);
  assert.equal(indexApiVersion, 1);
  assert.equal(definePanelPlugin, definePanelPluginFromIndex);
});

test('panel client protocol: definePanelPlugin is an identity helper', () => {
  const view = () => ({
    mount() {},
    update() {},
    unmount() {},
  });
  const def: PanelClientPluginDefinition = {
    apiVersion: 1,
    routes: [
      { path: '/', view },
      { path: '/threads/:id', load: async () => view },
    ],
  };
  assert.equal(definePanelPlugin(def), def);

  // No runtime validation is performed by the identity helper.
  const raw = { apiVersion: 1, routes: [] } as PanelClientPluginDefinition;
  assert.equal(definePanelPlugin(raw), raw);
  const malformed = { nope: true } as unknown as PanelClientPluginDefinition;
  assert.equal(definePanelPlugin(malformed), malformed);
});

test('panel client protocol: definePlugin is a typed identity helper', () => {
  const def: PluginDefinition = {
    id: 'identity',
    setup() {},
  };
  assert.equal(definePlugin(def), def);
  assert.equal(definePluginFromIndex(def), def);
  assert.equal(definePlugin, definePluginFromIndex);
});

test('panel client protocol: module loads without browser globals or panel internals', () => {
  assert.equal(typeof globalThis.window, 'undefined');
  assert.equal(typeof globalThis.document, 'undefined');
  assert.equal(typeof definePanelPlugin, 'function');
  assert.equal(typeof PANEL_PLUGIN_API_VERSION, 'number');
});

test('panel client protocol: required type re-exports are importable', () => {
  // Type-only smoke check: these imports must resolve from the client entry.
  type _ClientTypes = [
    Action,
    PanelApiOptions,
    PanelClientPluginDefinition,
    PanelClientRoute,
    PanelHost,
    PanelRouteProps,
    PanelRouteTarget,
    PanelRouteView,
    PanelRouteViewFactory,
    PanelStore<string>,
    Theme,
  ];
  const method: HttpMethod = 'GET';
  assert.equal(method, 'GET');
});
