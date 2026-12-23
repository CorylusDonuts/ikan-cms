import test from 'node:test';
import assert from 'node:assert/strict';
import { definePanelPlugin } from '../src/plugin-client.ts';
import type {
  Action,
  PanelClientPluginDefinition,
  PanelHost,
  PanelPluginManifest,
  PanelRouteProps,
  PanelRouteView,
  PanelRouteViewFactory,
  SessionInfo,
  Theme,
} from '../src/types.ts';
import { ApiError } from '../src/panel/lib/api.ts';
import {
  canLoadPlugins,
  canRenderRoute,
  landingNeedsPlugins,
  resolveFallbackTablesRedirect,
  resolveLandingPath,
} from '../src/panel/lib/landing.ts';
import {
  createCssLinkManager,
  createPluginController,
  createPluginModuleLoader,
  createPluginsStoreController,
  makeRouteProps,
  matchPluginRoutes,
  normalizeRouteSubPath,
  panelSubPath,
  pluginCacheBustUrl,
  pluginPanelSubPath,
  sameRouteProps,
  validateApiPath,
  validatePluginModule,
} from '../src/panel/lib/plugin-runtime.ts';
import type {
  CompiledPanelRoute,
  CssLinkLike,
  PluginActivationState,
  PluginHostHandle,
  ValidatedPluginModule,
} from '../src/panel/lib/plugin-runtime.ts';
import { createPanelHost } from '../src/panel/lib/plugin-host.ts';
import type { HostRequestFn } from '../src/panel/lib/plugin-host.ts';

// ---- helpers --------------------------------------------------------------

function perms(overrides: Partial<SessionInfo['permissions']> = {}) {
  return {
    tables: overrides.tables ?? {},
    folders: overrides.folders ?? {},
  };
}

function session(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    username: 'alice',
    role: 'editor',
    panel: true,
    permissions: perms(),
    ...overrides,
  };
}

function manifest(overrides: Partial<PanelPluginManifest> = {}): PanelPluginManifest {
  return {
    id: 'inbox',
    label: 'Inbox',
    icon: 'mail',
    order: 20,
    route: '/plugins/inbox',
    client: {
      entry: '/admin/assets/plugins/inbox/index.js',
      css: '/admin/assets/plugins/inbox/index.css',
    },
    ...overrides,
  };
}

function expectApiError(
  err: unknown,
  status: number,
  code: string,
): boolean {
  assert.ok(err instanceof ApiError, `expected ApiError, got ${String(err)}`);
  assert.equal(err.status, status);
  assert.equal(err.code, code);
  return true;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

function isErrorWithMessage(err: unknown, text: string): boolean {
  assert.ok(err instanceof Error);
  assert.match(err.message, new RegExp(text));
  return true;
}

// ---- landing resolver & gating -------------------------------------------

test('landing: resolveLandingPath priority and plugin-only fallback', () => {
  const inbox = manifest();
  assert.equal(resolveLandingPath(null, [inbox]), null);
  assert.equal(resolveLandingPath(session({ panel: false }), [inbox]), null);

  assert.equal(
    resolveLandingPath(session({ permissions: perms({ tables: { '*': ['read'] } }) }), [inbox]),
    '/tables',
  );
  assert.equal(
    resolveLandingPath(session({ permissions: perms({ folders: { '*': ['read'] } }) }), [inbox]),
    '/files',
  );
  // Roles/users permissions also grant table read (system tables), so the
  // tables nav has priority under existing visibleNav semantics.
  assert.equal(
    resolveLandingPath(
      session({ permissions: perms({ tables: { _cms_roles: ['read'] } }) }),
      [inbox],
    ),
    '/tables',
  );
  assert.equal(
    resolveLandingPath(
      session({ permissions: perms({ tables: { _cms_users: ['read'] } }) }),
      [inbox],
    ),
    '/tables',
  );
  // Plugin-only session lands on the first manifest route.
  assert.equal(resolveLandingPath(session(), [inbox]), '/plugins/inbox');
  assert.equal(resolveLandingPath(session(), []), '/tables');
  // Tables win over files and plugins even if listed in another order.
  assert.equal(
    resolveLandingPath(
      session({
        permissions: perms({
          tables: { posts: ['read'] },
          folders: { '*': ['read'] },
          // Roles read too, but tables still wins.
        }),
      }),
      [inbox],
    ),
    '/tables',
  );
});

test('landing: landingNeedsPlugins and canLoadPlugins', () => {
  assert.equal(canLoadPlugins(null), false);
  assert.equal(canLoadPlugins(session({ panel: false })), false);
  assert.equal(canLoadPlugins(session({ username: '' })), false);
  assert.equal(canLoadPlugins(session()), true);

  assert.equal(landingNeedsPlugins(session()), true);
  assert.equal(
    landingNeedsPlugins(session({ permissions: perms({ tables: { posts: ['read'] } }) })),
    false,
  );
  assert.equal(
    landingNeedsPlugins(session({ permissions: perms({ folders: { docs: ['read'] } }) })),
    false,
  );
  assert.equal(landingNeedsPlugins(session({ panel: false })), false);
});

test('landing: resolveFallbackTablesRedirect recovers plugin-only sessions after manifest retry', () => {
  const inbox = manifest();
  const second = manifest({ id: 'reports', route: '/plugins/reports' });
  const pluginOnly = session();
  const core = session({ permissions: perms({ tables: { posts: ['read'] } }) });

  // Plugin-only session on the /tables fallback redirects to the first plugin.
  assert.equal(
    resolveFallbackTablesRedirect(pluginOnly, [inbox, second], 'tables'),
    '/plugins/inbox',
  );
  assert.equal(resolveFallbackTablesRedirect(pluginOnly, [inbox], 'tables'), '/plugins/inbox');

  // No redirect for core sessions, other routes, empty plugins, non-panel, or no plugins.
  assert.equal(resolveFallbackTablesRedirect(core, [inbox], 'tables'), null);
  assert.equal(resolveFallbackTablesRedirect(pluginOnly, [inbox], 'files'), null);
  assert.equal(resolveFallbackTablesRedirect(pluginOnly, [inbox], 'root'), null);
  assert.equal(resolveFallbackTablesRedirect(pluginOnly, [], 'tables'), null);
  assert.equal(resolveFallbackTablesRedirect(pluginOnly, null, 'tables'), null);
  assert.equal(resolveFallbackTablesRedirect(session({ panel: false }), [inbox], 'tables'), null);
  // A malformed plugin route that would resolve back to /tables must not loop.
  assert.equal(
    resolveFallbackTablesRedirect(
      pluginOnly,
      [manifest({ route: '/tables' })],
      'tables',
    ),
    null,
  );
});

test('landing: canRenderRoute gates core screens by capability', () => {
  const tables = session({ permissions: perms({ tables: { posts: ['read'] } }) });
  const files = session({ permissions: perms({ folders: { docs: ['read'] } }) });
  const roles = session({ permissions: perms({ tables: { _cms_roles: ['read'] } }) });
  const users = session({ permissions: perms({ tables: { _cms_users: ['read'] } }) });

  assert.equal(canRenderRoute('tables', tables), true);
  assert.equal(canRenderRoute('tableRows', tables), true);
  assert.equal(canRenderRoute('tableEdit', tables), true);
  assert.equal(canRenderRoute('files', tables), false);
  assert.equal(canRenderRoute('files', files), true);
  assert.equal(canRenderRoute('tables', files), false);
  assert.equal(canRenderRoute('rbacRoles', roles), true);
  assert.equal(canRenderRoute('rbacRole', roles), true);
  assert.equal(canRenderRoute('rbacUsers', roles), false);
  assert.equal(canRenderRoute('rbacUsers', users), true);
  assert.equal(canRenderRoute('rbacRoles', users), false);
  assert.equal(canRenderRoute('plugin', tables), true);
  assert.equal(canRenderRoute('plugin', session({ panel: false })), false);
  assert.equal(canRenderRoute('root', tables), true);
  assert.equal(canRenderRoute('notFound', tables), true);
  assert.equal(canRenderRoute('tables', null), false);
});

// ---- path validation / route sub-paths / cache busting --------------------

test('runtime: validateApiPath normalizes and validates API paths', () => {
  assert.equal(validateApiPath('/'), '/');
  assert.equal(validateApiPath(''), '/');
  assert.equal(validateApiPath('/files'), '/files');
  assert.equal(validateApiPath('files'), '/files');
  assert.equal(validateApiPath('/items/posts/a%2Fb'), '/items/posts/a%2Fb');
  assert.equal(validateApiPath('/plugins/inbox/threads/1'), '/plugins/inbox/threads/1');

  for (const bad of [
    42,
    null,
    undefined,
    '/a?x=1',
    '/a#frag',
    '/a\\b',
    '/a\u0000b',
    '/a/',
    '/a//b',
    '/a/./b',
    '/a/../b',
    '/a/%2E%2E/b',
    '/a/%2E/b',
    '/a/%ZZ',
    '/a/%00',
  ]) {
    assert.throws(
      () => validateApiPath(bad),
      (err: unknown) => expectApiError(err, 400, 'VALIDATION'),
      String(bad),
    );
  }
});

test('runtime: normalizeRouteSubPath validates and preserves query verbatim', () => {
  assert.deepEqual(normalizeRouteSubPath(undefined), { path: '', search: '' });
  assert.deepEqual(normalizeRouteSubPath(''), { path: '', search: '' });
  assert.deepEqual(normalizeRouteSubPath('/'), { path: '', search: '' });
  assert.deepEqual(normalizeRouteSubPath('files'), { path: '/files', search: '' });
  assert.deepEqual(normalizeRouteSubPath('/threads/1?tab=open&q=a%20b'), {
    path: '/threads/1',
    search: '?tab=open&q=a%20b',
  });
  assert.deepEqual(normalizeRouteSubPath('?tab=open'), { path: '', search: '?tab=open' });
  assert.deepEqual(normalizeRouteSubPath('/?a=1'), { path: '', search: '?a=1' });
  assert.deepEqual(normalizeRouteSubPath('/a%2Fb'), { path: '/a%2Fb', search: '' });
  // A single trailing slash is a valid panel subpath (e.g. files directory).
  assert.deepEqual(normalizeRouteSubPath('/files/docs/'), { path: '/files/docs/', search: '' });
  assert.deepEqual(normalizeRouteSubPath('/files/docs/?x=1'), {
    path: '/files/docs/',
    search: '?x=1',
  });

  for (const bad of [
    42,
    '/a#frag',
    '/a\\b',
    '/a\nb',
    '/a//b',
    '/a/./b',
    '/a/../b',
    '/a/%2E%2E',
    '/a/%ZZ',
    '/a//',
  ]) {
    assert.throws(
      () => normalizeRouteSubPath(bad),
      (err: unknown) => expectApiError(err, 400, 'VALIDATION'),
      String(bad),
    );
  }

  assert.equal(pluginPanelSubPath('inbox', ''), '/plugins/inbox');
  assert.equal(pluginPanelSubPath('inbox', '/threads/1?x=2'), '/plugins/inbox/threads/1?x=2');
  assert.equal(pluginPanelSubPath('inbox', '?x=2'), '/plugins/inbox?x=2');
  assert.equal(pluginPanelSubPath('inbox', '/x/'), '/plugins/inbox/x/');
  assert.equal(panelSubPath(''), '/');
  assert.equal(panelSubPath('/files'), '/files');
  assert.equal(panelSubPath('files?x=1'), '/files?x=1');
});

test('runtime: pluginCacheBustUrl appends retry query and preserves existing query/hash', () => {
  assert.equal(
    pluginCacheBustUrl('/admin/assets/plugins/inbox/index.js', 1),
    '/admin/assets/plugins/inbox/index.js?cms_plugin_retry=1',
  );
  assert.equal(
    pluginCacheBustUrl('/a.js?x=1', 2),
    '/a.js?x=1&cms_plugin_retry=2',
  );
  assert.equal(
    pluginCacheBustUrl('/a.js#frag', 3),
    '/a.js?cms_plugin_retry=3#frag',
  );
});

// ---- module validation / route matching / props --------------------------

function viewFactory() {
  return () => ({
    mount() {},
    update() {},
    unmount() {},
  });
}

function validDefinition(): PanelClientPluginDefinition {
  return definePanelPlugin({
    apiVersion: 1,
    routes: [
      { path: '/', view: viewFactory() },
      { path: '/threads/:id', view: viewFactory() },
      { path: '/threads/new', view: viewFactory() },
      { path: '/search', load: async () => viewFactory() },
    ],
  });
}

test('runtime: validatePluginModule accepts valid module namespace or definition', () => {
  const def = validDefinition();
  const fromModule = validatePluginModule({ default: def });
  assert.equal(fromModule.routes.length, 4);
  assert.equal(fromModule.definition, def);

  const direct = validatePluginModule(def);
  assert.equal(direct.routes.length, 4);
  assert.equal(direct.routes[0]!.path, '/');
  assert.deepEqual(direct.routes[0]!.pattern.segments, []);
  assert.equal(typeof direct.routes[3]!.load, 'function');
  assert.equal(direct.routes[3]!.view, undefined);
});

test('runtime: validatePluginModule rejects invalid definitions', () => {
  const cases: Array<[unknown, string]> = [
    [null, 'default definition object'],
    [{ default: null }, 'default export must be an object'],
    [{ default: { apiVersion: 2, routes: [{ path: '/', view: viewFactory() }] } }, 'apiVersion'],
    [{ default: { apiVersion: 1, routes: [] } }, 'non-empty array'],
    [{ default: { apiVersion: 1, routes: 'nope' } }, 'non-empty array'],
    [{ default: { apiVersion: 1, routes: [null] } }, 'must be an object'],
    [{ default: { apiVersion: 1, routes: [{ path: 1, view: viewFactory() }] } }, 'path must be a string'],
    [{ default: { apiVersion: 1, routes: [{ path: 'threads', view: viewFactory() }] } }, 'must start with'],
    [{ default: { apiVersion: 1, routes: [{ path: '/a/', view: viewFactory() }] } }, 'trailing slash'],
    [{ default: { apiVersion: 1, routes: [{ path: '/a/:bad-name', view: viewFactory() }] } }, 'invalid route param'],
    [{ default: { apiVersion: 1, routes: [{ path: '/a/*', view: viewFactory() }] } }, 'wildcards'],
    [{ default: { apiVersion: 1, routes: [{ path: '/' }] } }, 'exactly one of view or load'],
    [
      { default: { apiVersion: 1, routes: [{ path: '/', view: viewFactory(), load: async () => viewFactory() }] } },
      'exactly one of view or load',
    ],
    [{ default: { apiVersion: 1, routes: [{ path: '/', view: 'nope' }] } }, 'view must be a function'],
    [{ default: { apiVersion: 1, routes: [{ path: '/', load: 'nope' }] } }, 'load must be a function'],
    [
      {
        default: {
          apiVersion: 1,
          routes: [
            { path: '/threads/:id', view: viewFactory() },
            { path: '/threads/:slug', view: viewFactory() },
          ],
        },
      },
      'conflicts',
    ],
    [
      {
        default: {
          apiVersion: 1,
          routes: [
            { path: '/a', view: viewFactory() },
            { path: '/a', view: viewFactory() },
          ],
        },
      },
      'conflicts',
    ],
  ];
  for (const [input, text] of cases) {
    assert.throws(() => validatePluginModule(input), (err: unknown) => isErrorWithMessage(err, text));
  }

  // Static values differ: not a duplicate shape.
  const ok = validatePluginModule({
    default: {
      apiVersion: 1,
      routes: [
        { path: '/a/:id', view: viewFactory() },
        { path: '/b/:id', view: viewFactory() },
      ],
    },
  });
  assert.equal(ok.routes.length, 2);
});

test('runtime: matchPluginRoutes uses static-first precedence and decodes once', () => {
  const validated = validatePluginModule(validDefinition());
  const routes = validated.routes;

  const root = matchPluginRoutes(routes, '');
  assert.equal(root.kind, 'matched');
  if (root.kind === 'matched') {
    assert.equal(root.value.path, '/');
    assert.deepEqual(root.params, {});
  }

  const rootSlash = matchPluginRoutes(routes, '/');
  assert.equal(rootSlash.kind, 'matched');

  // Static /threads/new beats param /threads/:id even though param is declared first.
  const staticMatch = matchPluginRoutes(routes, '/threads/new');
  assert.equal(staticMatch.kind, 'matched');
  if (staticMatch.kind === 'matched') {
    assert.equal(staticMatch.value.path, '/threads/new');
    assert.deepEqual(staticMatch.params, {});
  }

  const paramMatch = matchPluginRoutes(routes, '/threads/42');
  assert.equal(paramMatch.kind, 'matched');
  if (paramMatch.kind === 'matched') {
    assert.equal(paramMatch.value.path, '/threads/:id');
    assert.deepEqual(paramMatch.params, { id: '42' });
  }

  // Encoded slash remains one decoded param value.
  const encoded = matchPluginRoutes(routes, '/threads/a%2Fb');
  assert.equal(encoded.kind, 'matched');
  if (encoded.kind === 'matched') {
    assert.deepEqual(encoded.params, { id: 'a/b' });
  }

  assert.equal(matchPluginRoutes(routes, '/nope').kind, 'no_match');
  assert.equal(matchPluginRoutes(routes, '/threads').kind, 'no_match');
  assert.equal(matchPluginRoutes(routes, '/threads/1/extra').kind, 'no_match');
  assert.equal(matchPluginRoutes(routes, '/threads/%2E%2E').kind, 'no_match');
  assert.equal(matchPluginRoutes(routes, '/threads/%ZZ').kind, 'no_match');
});

test('runtime: makeRouteProps copies snapshots and sameRouteProps compares shallowly', () => {
  const params = { id: '1' };
  const query = { tab: 'open' };
  const props = makeRouteProps(params, query);
  assert.deepEqual(props, { params: { id: '1' }, query: { tab: 'open' } });
  assert.notEqual(props.params, params);
  assert.notEqual(props.query, query);

  // Own-property __proto__ keys are safe and preserved as data.
  const protoProps = makeRouteProps(
    Object.fromEntries([['__proto__', 'x']]),
    Object.fromEntries([['__proto__', 'y']]),
  );
  assert.equal(Object.hasOwn(protoProps.params, '__proto__'), true);
  assert.equal(protoProps.params['__proto__'], 'x');

  assert.equal(sameRouteProps(props, makeRouteProps({ id: '1' }, { tab: 'open' })), true);
  assert.equal(sameRouteProps(props, makeRouteProps({ id: '2' }, { tab: 'open' })), false);
  assert.equal(sameRouteProps(props, makeRouteProps({ id: '1' }, { tab: 'closed' })), false);
  assert.equal(sameRouteProps(props, makeRouteProps({ id: '1' }, { tab: 'open', x: '1' })), false);
  assert.equal(sameRouteProps(props, null), false);
  assert.equal(sameRouteProps(null, null), true);
});

// ---- module loader --------------------------------------------------------

test('runtime: module loader caches successes and evicts failures for cache-bust retry', async () => {
  const urls: string[] = [];
  let fail = true;
  let validateFail = false;
  const loader = createPluginModuleLoader(
    async (url) => {
      urls.push(url);
      if (fail) throw new Error('import failed');
      return { ok: true, url };
    },
    (mod) => {
      if (validateFail) throw new Error('invalid module');
      return mod as { ok: boolean; url: string };
    },
  );

  await assert.rejects(loader.load('/plugin.js'), /import failed/);
  assert.deepEqual(urls, ['/plugin.js']);
  assert.equal(loader.has('/plugin.js'), false);

  // Retry uses cache-busted URL and succeeds; subsequent load uses cache.
  fail = false;
  const result = await loader.retry('/plugin.js');
  assert.deepEqual(urls, ['/plugin.js', '/plugin.js?cms_plugin_retry=1']);
  assert.equal(result.ok, true);
  assert.equal(loader.has('/plugin.js'), true);
  const again = await loader.load('/plugin.js');
  assert.equal(again, result);
  assert.equal(urls.length, 2);

  // Concurrent loads dedupe.
  let resolveSlow: ((value: unknown) => void) | null = null;
  const slowUrls: string[] = [];
  const slowLoader = createPluginModuleLoader((url) => {
    slowUrls.push(url);
    return new Promise((resolve) => {
      resolveSlow = resolve;
    });
  });
  const p1 = slowLoader.load('/slow.js');
  const p2 = slowLoader.load('/slow.js');
  assert.equal(p1, p2);
  resolveSlow!({ ok: true });
  await p1;
  assert.deepEqual(slowUrls, ['/slow.js']);

  // Validation failure evicts cache; retry cache-busts again.
  const validationUrls: string[] = [];
  let validationFails = true;
  const validationLoader = createPluginModuleLoader(
    async (url) => {
      validationUrls.push(url);
      return { valid: !validationFails };
    },
    (mod) => {
      const m = mod as { valid: boolean };
      if (!m.valid) throw new Error('bad module');
      return m;
    },
  );
  await assert.rejects(validationLoader.load('/v.js'), /bad module/);
  validationFails = false;
  await validationLoader.retry('/v.js');
  assert.deepEqual(validationUrls, ['/v.js', '/v.js?cms_plugin_retry=1']);

  loader.clear('/plugin.js');
  assert.equal(loader.has('/plugin.js'), false);
});

// ---- CSS manager ----------------------------------------------------------

type FakeLink = CssLinkLike & {
  attrs: Record<string, string>;
  removed: number;
  emit(type: 'load' | 'error'): void;
};

function fakeCssHarness() {
  const links: FakeLink[] = [];
  const appended: FakeLink[] = [];
  const warnings: string[] = [];
  const manager = createCssLinkManager({
    createLink() {
      const listeners: Record<string, Array<() => void>> = {};
      const link: FakeLink = {
        attrs: {},
        removed: 0,
        setAttribute(name, value) {
          this.attrs[name] = value;
        },
        addEventListener(type, listener) {
          (listeners[type] ??= []).push(listener);
        },
        remove() {
          this.removed += 1;
        },
        emit(type) {
          for (const listener of listeners[type] ?? []) listener();
        },
      };
      links.push(link);
      return link;
    },
    appendLink(link) {
      appended.push(link as FakeLink);
    },
    warn(message) {
      warnings.push(message);
    },
  });
  return { manager, links, appended, warnings };
}

test('runtime: CSS manager dedupes by href, refcounts releases, and removes on zero', async () => {
  const { manager, links, appended, warnings } = fakeCssHarness();
  const href = '/admin/assets/plugins/inbox/index.css';

  const p1 = manager.acquire({ href, pluginId: 'inbox' });
  const p2 = manager.acquire({ href, pluginId: 'inbox' });
  assert.equal(links.length, 1);
  assert.equal(appended.length, 1);
  assert.equal(links[0]!.attrs.rel, 'stylesheet');
  assert.equal(links[0]!.attrs['data-plugin-css'], 'inbox');
  assert.equal(links[0]!.attrs.href, href);
  assert.equal(manager.refCount(href), 2);
  assert.equal(manager.has(href), true);

  links[0]!.emit('load');
  await Promise.all([p1, p2]);
  assert.equal(warnings.length, 0);

  // Acquiring after load resolves immediately without adding another link.
  await manager.acquire({ href, pluginId: 'inbox' });
  assert.equal(links.length, 1);
  assert.equal(manager.refCount(href), 3);

  manager.release(href);
  manager.release(href);
  assert.equal(manager.has(href), true);
  assert.equal(links[0]!.removed, 0);
  manager.release(href);
  assert.equal(manager.has(href), false);
  assert.equal(links[0]!.removed, 1);
  manager.release(href); // extra release is a no-op
  assert.equal(links[0]!.removed, 1);
});

test('runtime: CSS manager treats load errors as non-fatal warnings and allows re-add', async () => {
  const { manager, links, warnings } = fakeCssHarness();
  const href = '/admin/assets/plugins/inbox/index.css';
  const p = manager.acquire({ href, pluginId: 'inbox' });
  links[0]!.emit('error');
  await p; // resolves despite error
  assert.equal(warnings.length, 1);
  assert.equal(links[0]!.removed, 1);
  assert.equal(manager.has(href), false);

  // Retry re-adds a fresh link.
  const p2 = manager.acquire({ href, pluginId: 'inbox' });
  assert.equal(links.length, 2);
  links[1]!.emit('load');
  await p2;
  assert.equal(manager.has(href), true);
  manager.dispose();
  assert.equal(manager.has(href), false);
  assert.equal(links[1]!.removed, 1);
});

test('runtime: CSS manager resolves pending acquires if released before load', async () => {
  const { manager, links } = fakeCssHarness();
  const href = '/x.css';
  const p = manager.acquire({ href, pluginId: 'x' });
  manager.release(href);
  await p;
  assert.equal(links[0]!.removed, 1);
  assert.equal(manager.has(href), false);
});

// ---- manifest store controller -------------------------------------------

test('plugins store: loads manifests with loading/ready states and ignores stale completions', async () => {
  const states: Array<{ status: string; count: number; error: string | null }> = [];
  const first = deferred<PanelPluginManifest[]>();
  const second = deferred<PanelPluginManifest[]>();
  let calls = 0;
  const signals: AbortSignal[] = [];
  const controller = createPluginsStoreController({
    load: (signal) => {
      calls += 1;
      signals.push(signal);
      return calls === 1 ? first.promise : second.promise;
    },
    onChange: (next) => {
      states.push({ status: next.status, count: next.plugins.length, error: next.error });
    },
  });

  const load1 = controller.load();
  assert.equal(controller.getState().status, 'loading');
  assert.equal(states.at(-1)!.status, 'loading');

  // Second load supersedes the first; the first signal is aborted.
  const load2 = controller.load();
  assert.equal(signals[0]!.aborted, true);
  assert.equal(signals[1]!.aborted, false);

  second.resolve([manifest({ id: 'second', route: '/plugins/second' })]);
  await load2;
  assert.equal(controller.getState().status, 'ready');
  assert.equal(controller.getState().plugins[0]!.id, 'second');

  // Stale first completion is ignored.
  first.resolve([manifest({ id: 'stale' })]);
  await load1;
  assert.equal(controller.getState().plugins.length, 1);
  assert.equal(controller.getState().plugins[0]!.id, 'second');
});

test('plugins store: reset aborts in-flight request and clears state', async () => {
  const pending = deferred<PanelPluginManifest[]>();
  let signal: AbortSignal | null = null;
  const controller = createPluginsStoreController({
    load: (s) => {
      signal = s;
      return pending.promise;
    },
    onChange: () => {},
  });
  const load = controller.load();
  assert.equal(signal !== null, true);
  controller.reset();
  assert.equal(signal!.aborted, true);
  assert.deepEqual(controller.getState(), { status: 'loading', plugins: [], error: null });

  // Late resolution/rejection after reset is ignored.
  pending.resolve([manifest()]);
  await load;
  assert.deepEqual(controller.getState(), { status: 'loading', plugins: [], error: null });
});

test('plugins store: errors set error state; auth errors clear; explicit reload recovers', async () => {
  let failMode: 'error' | 'auth' | 'ok' = 'error';
  const controller = createPluginsStoreController({
    load: async () => {
      if (failMode === 'error') throw new Error('boom');
      if (failMode === 'auth') throw new ApiError(401, 'UNAUTHENTICATED', 'nope');
      return [manifest()];
    },
    onChange: () => {},
    isAuthError: (err) => err instanceof ApiError && err.status === 401,
  });

  await controller.load();
  assert.deepEqual(controller.getState(), {
    status: 'error',
    plugins: [],
    error: 'boom',
  });

  failMode = 'auth';
  await controller.load();
  assert.deepEqual(controller.getState(), { status: 'loading', plugins: [], error: null });

  failMode = 'ok';
  await controller.load();
  assert.equal(controller.getState().status, 'ready');
  assert.equal(controller.getState().plugins.length, 1);
  assert.equal(controller.getState().error, null);
});

test('plugins store: aborted/AbortError completions do not commit an error', async () => {
  let mode: 'abort-error' | 'non-array' = 'abort-error';
  const controller = createPluginsStoreController({
    load: async () => {
      if (mode === 'abort-error') {
        throw new DOMException('aborted', 'AbortError');
      }
      return 'not-an-array' as unknown as PanelPluginManifest[];
    },
    onChange: () => {},
  });
  await controller.load();
  assert.equal(controller.getState().status, 'loading');

  mode = 'non-array';
  await controller.load();
  assert.equal(controller.getState().status, 'error');
  assert.match(controller.getState().error ?? '', /Invalid plugin manifest response/);
});

// ---- plugin host ----------------------------------------------------------

function fakeSources(initialSession: SessionInfo | null = session()) {
  let currentSession = initialSession;
  let currentTheme: Theme = 'light';
  const sessionListeners = new Set<(s: SessionInfo | null) => void>();
  const themeListeners = new Set<(t: Theme) => void>();
  let sessionUnsubs = 0;
  let themeUnsubs = 0;
  const sessionSource = {
    get: () => currentSession,
    subscribe(cb: (s: SessionInfo | null) => void) {
      sessionListeners.add(cb);
      return () => {
        if (sessionListeners.delete(cb)) sessionUnsubs += 1;
      };
    },
  };
  const themeSource = {
    get: () => currentTheme,
    subscribe(cb: (t: Theme) => void) {
      themeListeners.add(cb);
      return () => {
        if (themeListeners.delete(cb)) themeUnsubs += 1;
      };
    },
  };
  return {
    sessionSource,
    themeSource,
    setSession(next: SessionInfo | null, emit = true) {
      currentSession = next;
      if (emit) {
        for (const cb of [...sessionListeners]) cb(next);
      }
    },
    setTheme(next: Theme, emit = true) {
      currentTheme = next;
      if (emit) {
        for (const cb of [...themeListeners]) cb(next);
      }
    },
    sessionListenerCount: () => sessionListeners.size,
    themeListenerCount: () => themeListeners.size,
    get sessionUnsubs() {
      return sessionUnsubs;
    },
    get themeUnsubs() {
      return themeUnsubs;
    },
  };
}

type RequestRecord = {
  method: string;
  path: string;
  opts: {
    query?: Record<string, unknown>;
    body?: unknown;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    raw?: boolean;
  };
};

function makeHostHarness(options: {
  basePath?: () => string;
  request?: HostRequestFn;
  initialSession?: SessionInfo | null;
} = {}) {
  const sources = fakeSources(options.initialSession ?? session());
  const requests: RequestRecord[] = [];
  const navigations: Array<{ to: string; opts?: { replace?: boolean } }> = [];
  const linkClicks: MouseEvent[] = [];
  const toasts: Array<{ message: string; kind?: string }> = [];
  const request: HostRequestFn =
    options.request ??
    (async (method, path, opts) => {
      requests.push({
        method,
        path,
        opts: {
          query: opts?.query,
          body: opts?.body,
          headers: opts?.headers,
          signal: opts?.signal,
          raw: opts?.raw,
        },
      });
      if (opts?.raw === true) {
        return new Response('raw', { status: 200 });
      }
      return { data: { method, path } };
    });

  const handle = createPanelHost({
    pluginId: 'inbox',
    request,
    sessionStore: sources.sessionSource,
    themeStore: sources.themeSource,
    toast: (message, kind) => {
      toasts.push({ message, kind });
    },
    navigate: (to, opts) => {
      navigations.push({ to, opts });
    },
    handleLinkClick: (event) => {
      linkClicks.push(event);
    },
    basePath: options.basePath,
  });

  return {
    ...sources,
    get sessionUnsubs() {
      return sources.sessionUnsubs;
    },
    get themeUnsubs() {
      return sources.themeUnsubs;
    },
    handle,
    host: handle.host,
    requests,
    navigations,
    linkClicks,
    toasts,
  };
}

test('host: exposes refined PanelHost without pluginId/basePath fields', () => {
  const h = makeHostHarness();
  assert.equal('pluginId' in h.host, false);
  assert.equal('basePath' in h.host, false);
  assert.deepEqual(
    Object.keys(h.host).sort(),
    [
      'api',
      'canFolder',
      'canTable',
      'pluginApi',
      'routes',
      'session',
      'signal',
      'theme',
      'toast',
    ],
  );
  assert.equal(h.host.signal.aborted, false);
  h.handle.dispose();
  assert.equal(h.host.signal.aborted, true);
  h.handle.dispose(); // idempotent
});

test('host: session/theme stores are future-only, shallow-equal deduped, isolated, and disposed', () => {
  const h = makeHostHarness();
  assert.equal(h.host.session.get().username, 'alice');
  assert.equal(h.host.theme.get(), 'light');

  const sessionEvents: SessionInfo[] = [];
  const themeEvents: Theme[] = [];
  const unsubSession = h.host.session.subscribe((value) => {
    sessionEvents.push(value);
  });
  const unsubTheme = h.host.theme.subscribe((value) => {
    themeEvents.push(value);
  });
  assert.equal(sessionEvents.length, 0);
  assert.equal(themeEvents.length, 0);

  h.setTheme('dark');
  assert.deepEqual(themeEvents, ['dark']);
  assert.equal(h.host.theme.get(), 'dark');
  // Same value -> no notification.
  h.setTheme('dark');
  assert.deepEqual(themeEvents, ['dark']);

  // Shallow-equal session object (same permissions ref) -> no notification.
  const original = h.host.session.get();
  h.setSession({ ...original });
  assert.equal(sessionEvents.length, 0);
  // Changed permissions -> notification.
  const changed = {
    ...original,
    permissions: perms({ tables: { posts: ['read'] } }),
  };
  h.setSession(changed);
  assert.equal(sessionEvents.length, 1);
  assert.equal(sessionEvents[0]!.permissions.tables.posts?.[0], 'read');

  // Subscriber exceptions do not block other listeners.
  const originalError = console.error;
  const logged: unknown[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  const isolatedEvents: Theme[] = [];
  try {
    h.host.theme.subscribe(() => {
      throw new Error('subscriber boom');
    });
    h.host.theme.subscribe((value) => {
      isolatedEvents.push(value);
    });
    h.setTheme('light');
  } finally {
    console.error = originalError;
  }
  assert.equal(isolatedEvents.at(-1), 'light');
  assert.equal(logged.length, 1);

  // Idempotent unsubscribe.
  unsubTheme();
  unsubTheme();
  const countBefore = themeEvents.length;
  h.setTheme('dark');
  assert.equal(themeEvents.length, countBefore);

  // Disposal clears all shell-tracked listeners and source subscriptions.
  assert.equal(h.sessionListenerCount() > 0, true);
  h.handle.dispose();
  assert.equal(h.sessionListenerCount(), 0);
  assert.equal(h.themeListenerCount(), 0);
  assert.equal(h.sessionUnsubs, 1);
  assert.equal(h.themeUnsubs, 1);
  unsubSession();
  const afterDispose: Theme[] = [];
  h.host.theme.subscribe((value) => afterDispose.push(value));
  h.setTheme('light');
  assert.equal(afterDispose.length, 0);
});

test('host: canTable/canFolder use current session permissions', () => {
  const h = makeHostHarness();
  assert.equal(h.host.canTable('posts', 'read'), false);
  assert.equal(h.host.canFolder('docs', 'read'), false);

  h.setSession(
    session({
      permissions: perms({
        tables: { posts: ['read', 'write'] },
        folders: { 'docs/': ['read'] },
      }),
    }),
  );
  assert.equal(h.host.canTable('posts', 'read'), true);
  assert.equal(h.host.canTable('posts', 'delete'), false);
  assert.equal(h.host.canTable('POSTS', 'write'), true);
  assert.equal(h.host.canFolder('docs/a.txt', 'read'), true);
  assert.equal(h.host.canFolder('docs/a.txt', 'write'), false);
});

test('host: api/pluginApi validate paths before network and normalize/prefix', async () => {
  const h = makeHostHarness();

  for (const bad of ['/a/../b', '/a//b', '/a?x=1', '/a#x', '/a\\b', '/a/', 42 as unknown as string]) {
    await assert.rejects(
      h.host.api('GET', bad),
      (err: unknown) => expectApiError(err, 400, 'VALIDATION'),
      `api ${String(bad)}`,
    );
    await assert.rejects(
      h.host.pluginApi('GET', bad),
      (err: unknown) => expectApiError(err, 400, 'VALIDATION'),
      `pluginApi ${String(bad)}`,
    );
  }
  assert.equal(h.requests.length, 0);

  const data = await h.host.api<{ method: string; path: string }>('GET', 'schema');
  assert.deepEqual(data, { method: 'GET', path: '/schema' });
  assert.equal(h.requests[0]!.path, '/schema');

  await h.host.pluginApi('POST', '', { body: { x: 1 }, query: { a: '1' }, headers: { 'X-Test': 'yes' } });
  assert.equal(h.requests[1]!.path, '/plugins/inbox');
  assert.equal(h.requests[1]!.method, 'POST');
  assert.deepEqual(h.requests[1]!.opts.body, { x: 1 });
  assert.deepEqual(h.requests[1]!.opts.query, { a: '1' });
  assert.deepEqual(h.requests[1]!.opts.headers, { 'X-Test': 'yes' });
  assert.equal(h.requests[1]!.opts.raw, false);
  assert.equal(h.requests[1]!.opts.signal instanceof AbortSignal, true);

  await h.host.pluginApi('GET', '/');
  assert.equal(h.requests[2]!.path, '/plugins/inbox');
  await h.host.pluginApi('GET', 'threads/1');
  assert.equal(h.requests[3]!.path, '/plugins/inbox/threads/1');
  await h.host.pluginApi('GET', '/threads/a%2Fb');
  assert.equal(h.requests[4]!.path, '/plugins/inbox/threads/a%2Fb');

  const raw = await h.host.api('GET', '/files/x', { raw: true });
  assert.equal(raw instanceof Response, true);
  assert.equal(h.requests[5]!.opts.raw, true);
});

test('host: api/pluginApi link caller signal and host disposal to in-flight requests', async () => {
  const signals: AbortSignal[] = [];
  const request: HostRequestFn = (_method, _path, opts) => {
    const signal = opts?.signal;
    assert.ok(signal instanceof AbortSignal);
    signals.push(signal);
    return new Promise((_resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  const h = makeHostHarness({ request });

  const caller = new AbortController();
  const callerReason = new Error('caller cancelled');
  const p1 = h.host.api('GET', '/schema', { signal: caller.signal });
  caller.abort(callerReason);
  await assert.rejects(p1, (err: unknown) => err === callerReason);
  assert.equal(signals[0]!.aborted, true);

  // Already-aborted caller signal rejects without invoking request.
  const pre = new AbortController();
  const preReason = new Error('already aborted');
  pre.abort(preReason);
  await assert.rejects(
    h.host.pluginApi('GET', '/x', { signal: pre.signal }),
    (err: unknown) => err === preReason,
  );
  assert.equal(signals.length, 1);

  // Host disposal aborts in-flight requests with the host signal reason.
  const p2 = h.host.pluginApi('GET', '/slow');
  assert.equal(signals.length, 2);
  h.handle.dispose();
  await assert.rejects(p2, (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.equal(err.name, 'AbortError');
    return true;
  });
  assert.equal(signals[1]!.aborted, true);

  // Calls after disposal reject without network.
  await assert.rejects(
    h.host.api('GET', '/schema'),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.name, 'AbortError');
      return true;
    },
  );
  assert.equal(signals.length, 2);
});

test('host: routes targets build URLs, navigate, validate subpaths, and delegate links', () => {
  const admin = makeHostHarness({ basePath: () => '/admin' });
  const plugin = admin.host.routes.plugin;
  const panel = admin.host.routes.panel;

  assert.equal(plugin.href(), '/admin/plugins/inbox');
  assert.equal(plugin.href(''), '/admin/plugins/inbox');
  assert.equal(plugin.href('/'), '/admin/plugins/inbox');
  assert.equal(plugin.href('threads/1?tab=open'), '/admin/plugins/inbox/threads/1?tab=open');
  assert.equal(plugin.href('?tab=open'), '/admin/plugins/inbox?tab=open');
  assert.equal(plugin.href('/threads/a%2Fb'), '/admin/plugins/inbox/threads/a%2Fb');

  assert.equal(panel.href(), '/admin');
  assert.equal(panel.href('/'), '/admin');
  assert.equal(panel.href('files'), '/admin/files');
  assert.equal(panel.href('/files/docs/?x=1'), '/admin/files/docs/?x=1');

  for (const bad of ['/a#frag', '/a\\b', '/a\nb', '/a/../b', '/a//b', '/a/%ZZ']) {
    assert.throws(
      () => plugin.href(bad),
      (err: unknown) => expectApiError(err, 400, 'VALIDATION'),
      `plugin ${bad}`,
    );
    assert.throws(
      () => panel.href(bad),
      (err: unknown) => expectApiError(err, 400, 'VALIDATION'),
      `panel ${bad}`,
    );
  }

  plugin.navigate('/threads/1?x=2', { replace: true });
  assert.deepEqual(admin.navigations.at(-1), {
    to: '/plugins/inbox/threads/1?x=2',
    opts: { replace: true },
  });
  plugin.navigate();
  assert.equal(admin.navigations.at(-1)!.to, '/plugins/inbox');
  panel.navigate('/files');
  assert.equal(admin.navigations.at(-1)!.to, '/files');
  panel.navigate();
  assert.equal(admin.navigations.at(-1)!.to, '/');

  const event = { defaultPrevented: false } as unknown as MouseEvent;
  admin.host.routes.handleLinkClick(event);
  assert.equal(admin.linkClicks.length, 1);
  assert.equal(admin.linkClicks[0], event);

  admin.host.toast('Saved');
  admin.host.toast('Failed', 'error');
  assert.deepEqual(admin.toasts, [
    { message: 'Saved', kind: 'info' },
    { message: 'Failed', kind: 'error' },
  ]);

  // Root base path.
  const root = makeHostHarness({ basePath: () => '/' });
  assert.equal(root.host.routes.plugin.href('/x'), '/plugins/inbox/x');
  assert.equal(root.host.routes.panel.href('/files'), '/files');
  assert.equal(root.host.routes.panel.href(), '/');
});

// ---- view lifecycle controller -------------------------------------------

type FakeView = PanelRouteView & {
  mounts: number;
  updates: PanelRouteProps[];
  unmounts: number;
};

type FakeTarget = {
  pluginId: string;
  appended: number;
  removed: number;
};

function createControllerHarness(options: {
  routes?: CompiledPanelRoute[];
  load?: (entryUrl: string, opts: { retry: boolean }) => Promise<ValidatedPluginModule | unknown>;
  beforeView?: () => void;
  loadView?: (makeView: () => PanelRouteView) => Promise<PanelRouteViewFactory>;
  mountBehavior?: (view: FakeView, target: HTMLElement) => void | Promise<void>;
  unmountBehavior?: (view: FakeView) => void | Promise<void>;
  updateBehavior?: (view: FakeView, props: PanelRouteProps) => void;
  createHostBehavior?: (pluginId: string) => PluginHostHandle;
  cssAcquire?: (input: { href: string; pluginId: string }) => Promise<void>;
} = {}) {
  const states: PluginActivationState[] = [];
  const errors: Array<{ message: string; err: unknown }> = [];
  const warnings: Array<{ message: string; err: unknown }> = [];
  const cssEvents: string[] = [];
  const hosts: Array<{ pluginId: string; disposed: boolean }> = [];
  const views: FakeView[] = [];
  const targets: FakeTarget[] = [];
  const loadCalls: Array<{ entryUrl: string; retry: boolean }> = [];
  let lazyLoadCount = 0;

  const routes: CompiledPanelRoute[] =
    options.routes ??
    validatePluginModule({
      default: {
        apiVersion: 1,
        routes: [
          {
            path: '/',
            view: () => {
              options.beforeView?.();
              return makeView();
            },
          },
          {
            path: '/threads/:id',
            view: () => {
              options.beforeView?.();
              return makeView();
            },
          },
          {
            path: '/search',
            load: async () => {
              lazyLoadCount += 1;
              return makeView;
            },
          },
          {
            path: '/lazy/:id',
            load: async () => {
              lazyLoadCount += 1;
              if (options.loadView !== undefined) return options.loadView(makeView);
              return makeView;
            },
          },
        ],
      },
    }).routes;

  const validated: ValidatedPluginModule = {
    definition: { apiVersion: 1, routes: [] },
    routes,
  };

  function makeView(): FakeView {
    const view: FakeView = {
      mounts: 0,
      updates: [],
      unmounts: 0,
      mount(target: HTMLElement) {
        view.mounts += 1;
        return options.mountBehavior?.(view, target);
      },
      update(props: PanelRouteProps) {
        view.updates.push(props);
        options.updateBehavior?.(view, props);
      },
      unmount() {
        view.unmounts += 1;
        return options.unmountBehavior?.(view);
      },
    };
    views.push(view);
    return view;
  }

  const defaultLoad = async (entryUrl: string, opts: { retry: boolean }) => {
    loadCalls.push({ entryUrl, retry: opts.retry });
    return validated;
  };

  const css = {
    acquire: async (input: { href: string; pluginId: string }) => {
      cssEvents.push(`acquire:${input.href}`);
      await options.cssAcquire?.(input);
    },
    release: (href: string) => {
      cssEvents.push(`release:${href}`);
    },
  };

  const dom = {
    createTarget(pluginId: string): HTMLElement {
      const target: FakeTarget = { pluginId, appended: 0, removed: 0 };
      targets.push(target);
      return target as unknown as HTMLElement;
    },
    appendTarget(target: HTMLElement): void {
      const fake = target as unknown as FakeTarget;
      fake.appended += 1;
    },
    removeTarget(target: HTMLElement): void {
      const fake = target as unknown as FakeTarget;
      fake.removed += 1;
    },
  };

  const controller = createPluginController({
    css,
    loadPluginModule: options.load ?? defaultLoad,
    createHost: (pluginId) => {
      if (options.createHostBehavior) return options.createHostBehavior(pluginId);
      const entry = { pluginId, disposed: false };
      hosts.push(entry);
      return {
        host: {} as PanelHost,
        dispose() {
          entry.disposed = true;
        },
      };
    },
    dom,
    onStateChange: (next) => {
      states.push(next);
    },
    logError: (message, err) => {
      errors.push({ message, err });
    },
    logWarn: (message, err) => {
      warnings.push({ message, err });
    },
  });

  return {
    controller,
    states,
    errors,
    warnings,
    cssEvents,
    hosts,
    views,
    targets,
    loadCalls,
    validated,
    get lazyLoadCount() {
      return lazyLoadCount;
    },
  };
}

test('controller: happy path acquires CSS, loads module, mounts view, and reaches ready', async () => {
  const h = createControllerHarness();
  const m = manifest();
  await h.controller.setRoute({ manifest: m, rest: '', query: {} });

  assert.equal(h.controller.getState().status, 'ready');
  assert.deepEqual(
    h.states.map((s) => s.status),
    ['loading', 'ready'],
  );
  assert.deepEqual(h.cssEvents, [`acquire:${m.client.css}`]);
  assert.equal(h.loadCalls.length, 1);
  assert.equal(h.loadCalls[0]!.entryUrl, m.client.entry);
  assert.equal(h.loadCalls[0]!.retry, false);
  assert.equal(h.hosts.length, 1);
  assert.equal(h.hosts[0]!.pluginId, 'inbox');
  assert.equal(h.hosts[0]!.disposed, false);
  assert.equal(h.views.length, 1);
  assert.equal(h.views[0]!.mounts, 1);
  assert.equal(h.targets.length, 1);
  assert.equal(h.targets[0]!.pluginId, 'inbox');
  assert.equal(h.targets[0]!.appended, 1);
  assert.equal(h.targets[0]!.removed, 0);
});

test('controller: same-route updates call view.update without remount; equal props are ignored', async () => {
  const h = createControllerHarness();
  const m = manifest();
  await h.controller.setRoute({ manifest: m, rest: '/threads/1', query: { tab: 'a' } });
  const view = h.views[0]!;
  assert.equal(view.mounts, 1);

  await h.controller.setRoute({ manifest: m, rest: '/threads/2', query: { tab: 'b' } });
  assert.equal(h.views.length, 1);
  assert.equal(view.mounts, 1);
  assert.equal(view.unmounts, 0);
  assert.equal(view.updates.length, 1);
  assert.deepEqual(view.updates[0], { params: { id: '2' }, query: { tab: 'b' } });

  // Same params/query: no update call.
  await h.controller.setRoute({ manifest: m, rest: '/threads/2', query: { tab: 'b' } });
  assert.equal(view.updates.length, 1);

  // Different query same route: update.
  await h.controller.setRoute({ manifest: m, rest: '/threads/2', query: { tab: 'c' } });
  assert.equal(view.updates.length, 2);
  assert.equal(view.updates[1]!.query.tab, 'c');
  assert.equal(h.hosts.length, 1);
  assert.equal(h.loadCalls.length, 1);
});

test('controller: route changes during pending mount queue latest props and apply after mount', async () => {
  const mountDeferred = deferred();
  let mountStartedResolve: (() => void) | null = null;
  const mountStarted = new Promise<void>((resolve) => {
    mountStartedResolve = resolve;
  });
  const h = createControllerHarness({
    mountBehavior: async () => {
      if (mountStartedResolve !== null) mountStartedResolve();
      await mountDeferred.promise;
    },
  });
  const m = manifest();
  const activation = h.controller.setRoute({ manifest: m, rest: '/threads/1', query: { tab: 'a' } });
  await mountStarted;

  const update1 = h.controller.setRoute({ manifest: m, rest: '/threads/2', query: { tab: 'b' } });
  const update2 = h.controller.setRoute({ manifest: m, rest: '/threads/3', query: { tab: 'c' } });
  assert.equal(h.views.length, 1);
  assert.equal(h.views[0]!.updates.length, 0);

  mountDeferred.resolve();
  await Promise.all([activation, update1, update2]);

  const view = h.views[0]!;
  assert.equal(view.mounts, 1);
  assert.equal(view.updates.length, 1);
  assert.deepEqual(view.updates[0], { params: { id: '3' }, query: { tab: 'c' } });
  assert.equal(h.controller.getState().status, 'ready');
  assert.equal(h.hosts.length, 1);
});

test('controller: route definition change tears down old view/host/target and mounts new view', async () => {
  const h = createControllerHarness();
  const m = manifest();
  await h.controller.setRoute({ manifest: m, rest: '/threads/1', query: {} });
  const oldView = h.views[0]!;
  assert.equal(oldView.mounts, 1);

  await h.controller.setRoute({ manifest: m, rest: '/search', query: {} });
  assert.equal(oldView.unmounts, 1);
  assert.equal(h.hosts[0]!.disposed, true);
  assert.equal(h.targets[0]!.removed, 1);
  assert.equal(h.views.length, 2);
  assert.equal(h.views[1]!.mounts, 1);
  assert.equal(h.hosts.length, 2);
  assert.equal(h.hosts[1]!.disposed, false);
  assert.equal(h.targets.length, 2);
  assert.equal(h.lazyLoadCount, 1);
  assert.equal(h.controller.getState().status, 'ready');

  // Teardown released the stylesheet before reacquiring it.
  assert.deepEqual(h.cssEvents, [
    `acquire:${m.client.css}`,
    `release:${m.client.css}`,
    `acquire:${m.client.css}`,
  ]);
});

test('controller: unmatched client route renders not-found and releases CSS', async () => {
  const h = createControllerHarness();
  const m = manifest();
  await h.controller.setRoute({ manifest: m, rest: '/nope', query: {} });

  assert.equal(h.controller.getState().status, 'not-found');
  assert.equal(h.hosts.length, 0);
  assert.equal(h.views.length, 0);
  assert.equal(h.targets.length, 0);
  assert.deepEqual(h.cssEvents, [
    `acquire:${m.client.css}`,
    `release:${m.client.css}`,
  ]);
});

test('controller: module failure enters error state; retry re-imports with cache bust', async () => {
  let fail = true;
  let h: ReturnType<typeof createControllerHarness>;
  h = createControllerHarness({
    load: async (entryUrl, opts) => {
      h.loadCalls.push({ entryUrl, retry: opts.retry });
      if (fail) throw new Error('entry import failed');
      return h.validated;
    },
  });
  const m = manifest();
  await h.controller.setRoute({ manifest: m, rest: '', query: {} });
  const state = h.controller.getState();
  assert.equal(state.status, 'error');
  if (state.status === 'error') {
    assert.equal(state.phase, 'module');
    assert.match(state.message, /entry import failed/);
  }
  assert.equal(h.hosts.length, 0);
  assert.equal(h.loadCalls[0]!.retry, false);

  fail = false;
  await h.controller.retry();
  assert.equal(h.loadCalls[1]!.retry, true);
  assert.equal(h.controller.getState().status, 'ready');
  assert.equal(h.views.length, 1);
});

test('controller: factory/mount failures enter view error state, dispose host, and retry fresh', async () => {
  let mode: 'factory' | 'mount' | 'ok' = 'factory';
  const h = createControllerHarness({
    beforeView: () => {
      if (mode === 'factory') throw new Error('factory failed');
    },
    mountBehavior: async () => {
      if (mode === 'mount') throw new Error('mount failed');
    },
  });
  const m = manifest();
  await h.controller.setRoute({ manifest: m, rest: '', query: {} });
  const state = h.controller.getState();
  assert.equal(state.status, 'error');
  if (state.status === 'error') {
    assert.equal(state.phase, 'view');
    assert.match(state.message, /factory failed/);
  }
  assert.equal(h.hosts.length, 1);
  assert.equal(h.hosts[0]!.disposed, true);
  assert.equal(h.views.length, 0);

  mode = 'mount';
  await h.controller.retry();
  assert.equal(h.controller.getState().status, 'error');
  assert.equal(h.hosts.length, 2);
  assert.equal(h.hosts[1]!.disposed, true);
  assert.equal(h.views.length, 1);
  assert.equal(h.views[0]!.unmounts, 1); // best-effort unmount after mount failure
  assert.equal(h.targets.length, 1);
  assert.equal(h.targets[0]!.removed, 1);

  mode = 'ok';
  await h.controller.retry();
  assert.equal(h.controller.getState().status, 'ready');
  assert.equal(h.hosts.length, 3);
  assert.equal(h.views.length, 2);
  assert.equal(h.views[1]!.mounts, 1);
});

test('controller: update failure and lazy load failure enter view error state with retry', async () => {
  let updateThrows = true;
  const h = createControllerHarness({
    updateBehavior: () => {
      if (updateThrows) throw new Error('update failed');
    },
  });
  const m = manifest();
  await h.controller.setRoute({ manifest: m, rest: '/threads/1', query: {} });
  await h.controller.setRoute({ manifest: m, rest: '/threads/2', query: {} });
  assert.equal(h.controller.getState().status, 'error');
  assert.equal(h.views[0]!.unmounts, 1);
  assert.equal(h.hosts[0]!.disposed, true);
  assert.equal(h.targets[0]!.removed, 1);

  updateThrows = false;
  await h.controller.retry();
  assert.equal(h.controller.getState().status, 'ready');
  assert.equal(h.views.length, 2);
  assert.equal(h.hosts.length, 2);

  // Lazy load failure: retry re-runs route.load.
  let lazyFails = true;
  let lazyAttempts = 0;
  const lazyRoutes = validatePluginModule({
    default: {
      apiVersion: 1,
      routes: [
        {
          path: '/search',
          load: async () => {
            lazyAttempts += 1;
            if (lazyFails) throw new Error('lazy failed');
            return viewFactory();
          },
        },
      ],
    },
  }).routes;
  const h2 = createControllerHarness({ routes: lazyRoutes });
  await h2.controller.setRoute({ manifest: m, rest: '/search', query: {} });
  assert.equal(h2.controller.getState().status, 'error');
  assert.equal(lazyAttempts, 1);
  lazyFails = false;
  await h2.controller.retry();
  assert.equal(lazyAttempts, 2);
  assert.equal(h2.controller.getState().status, 'ready');
  assert.equal(h2.loadCalls[1]!.retry, false); // view failure retry uses cached entry
});

test('controller: cancellation during module load and mount discards stale UI', async () => {
  // Cancellation during module load.
  const loadDeferred = deferred<ValidatedPluginModule>();
  let loadStartedResolve: (() => void) | null = null;
  const loadStarted = new Promise<void>((resolve) => {
    loadStartedResolve = resolve;
  });
  const h = createControllerHarness({
    load: async () => {
      if (loadStartedResolve !== null) loadStartedResolve();
      return loadDeferred.promise;
    },
  });
  const m = manifest();
  const first = h.controller.setRoute({ manifest: m, rest: '', query: {} });
  await loadStarted;
  await h.controller.deactivate();
  assert.equal(h.controller.getState().status, 'idle');
  assert.equal(h.hosts.length, 0);
  assert.equal(h.views.length, 0);
  assert.equal(h.cssEvents.at(-1), `release:${m.client.css}`);
  loadDeferred.resolve({
    definition: { apiVersion: 1, routes: [] },
    routes: validatePluginModule({
      default: { apiVersion: 1, routes: [{ path: '/', view: viewFactory() }] },
    }).routes,
  });
  await first;
  assert.equal(h.hosts.length, 0);
  assert.equal(h.views.length, 0);
  assert.equal(h.controller.getState().status, 'idle');

  // Cancellation during pending mount: teardown unmounts once, removes target once,
  // and late mount resolution never reaches ready.
  const mountDeferred = deferred();
  let mountStartedResolve: (() => void) | null = null;
  const mountStarted = new Promise<void>((resolve) => {
    mountStartedResolve = resolve;
  });
  const h2 = createControllerHarness({
    mountBehavior: async () => {
      if (mountStartedResolve !== null) mountStartedResolve();
      await mountDeferred.promise;
    },
  });
  const activation = h2.controller.setRoute({ manifest: m, rest: '', query: {} });
  await mountStarted;
  assert.equal(h2.views.length, 1);
  await h2.controller.deactivate();
  assert.equal(h2.views[0]!.unmounts, 1);
  assert.equal(h2.hosts[0]!.disposed, true);
  assert.equal(h2.targets[0]!.removed, 1);
  mountDeferred.resolve();
  await activation;
  assert.equal(h2.views[0]!.unmounts, 1);
  assert.equal(h2.targets[0]!.removed, 1);
  assert.equal(h2.controller.getState().status, 'idle');
});

test('controller: unmount errors are logged and do not block navigation; CSS acquire errors are non-fatal', async () => {
  const h = createControllerHarness({
    cssAcquire: async () => {
      throw new Error('css failed');
    },
    unmountBehavior: () => {
      throw new Error('unmount failed');
    },
  });
  const m = manifest();
  await h.controller.setRoute({ manifest: m, rest: '', query: {} });
  assert.equal(h.controller.getState().status, 'ready');
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0]!.message, /stylesheet/);

  // Navigate away; unmount throws but cleanup continues and next activation mounts.
  await h.controller.setRoute({ manifest: m, rest: '/threads/1', query: {} });
  assert.equal(h.views[0]!.unmounts, 1);
  assert.equal(h.controller.getState().status, 'ready');
  assert.equal(h.views.length, 2);
  assert.ok(h.errors.some((entry) => /unmount/i.test(entry.message)));

  // Dispose tears down active view/host/target/CSS.
  h.controller.dispose();
  await flush();
  assert.equal(h.views[1]!.unmounts, 1);
  assert.equal(h.hosts[1]!.disposed, true);
  assert.equal(h.targets[1]!.removed, 1);
  assert.equal(h.controller.getState().status, 'idle');

  // After dispose, setRoute is a no-op.
  const before = h.views.length;
  await h.controller.setRoute({ manifest: m, rest: '', query: {} });
  assert.equal(h.views.length, before);
});

test('controller: pending module load queues same-route updates and applies update after mount', async () => {
  const loadDeferred = deferred<ValidatedPluginModule>();
  let loadStartedResolve: (() => void) | null = null;
  const loadStarted = new Promise<void>((resolve) => {
    loadStartedResolve = resolve;
  });
  let h: ReturnType<typeof createControllerHarness>;
  h = createControllerHarness({
    load: async (entryUrl, opts) => {
      h.loadCalls.push({ entryUrl, retry: opts.retry });
      if (loadStartedResolve !== null) loadStartedResolve();
      return loadDeferred.promise;
    },
  });
  const m = manifest();
  const activation = h.controller.setRoute({
    manifest: m,
    rest: '/threads/1',
    query: { tab: 'a' },
  });
  await loadStarted;

  const update = h.controller.setRoute({
    manifest: m,
    rest: '/threads/2',
    query: { tab: 'b' },
  });
  assert.equal(h.loadCalls.length, 1);

  loadDeferred.resolve(h.validated);
  await Promise.all([activation, update]);

  assert.equal(h.loadCalls.length, 1); // no restart / second load
  assert.equal(h.hosts.length, 1);
  assert.equal(h.views.length, 1);
  assert.equal(h.views[0]!.mounts, 1);
  assert.equal(h.views[0]!.unmounts, 0);
  assert.equal(h.views[0]!.updates.length, 1);
  assert.deepEqual(h.views[0]!.updates[0], {
    params: { id: '2' },
    query: { tab: 'b' },
  });
  assert.equal(h.controller.getState().status, 'ready');
});

test('controller: pending lazy route.load queues same-route param/query updates without restart', async () => {
  const lazyGate = deferred<void>();
  let lazyStartedResolve: (() => void) | null = null;
  const lazyStarted = new Promise<void>((resolve) => {
    lazyStartedResolve = resolve;
  });
  const h = createControllerHarness({
    loadView: async (makeView) => {
      if (lazyStartedResolve !== null) lazyStartedResolve();
      await lazyGate.promise;
      return makeView;
    },
  });
  const m = manifest();
  const activation = h.controller.setRoute({
    manifest: m,
    rest: '/lazy/1',
    query: { q: 'a' },
  });
  await lazyStarted;
  assert.equal(h.lazyLoadCount, 1);

  // Same-route update while lazy load is pending must queue, not restart.
  const update1 = h.controller.setRoute({
    manifest: m,
    rest: '/lazy/2',
    query: { q: 'b' },
  });
  const update2 = h.controller.setRoute({
    manifest: m,
    rest: '/lazy/3',
    query: { q: 'c' },
  });
  assert.equal(h.lazyLoadCount, 1);
  assert.equal(h.loadCalls.length, 1);

  lazyGate.resolve();
  await Promise.all([activation, update1, update2]);

  assert.equal(h.lazyLoadCount, 1);
  assert.equal(h.loadCalls.length, 1);
  assert.equal(h.views.length, 1);
  assert.equal(h.views[0]!.mounts, 1);
  assert.equal(h.views[0]!.updates.length, 1);
  assert.deepEqual(h.views[0]!.updates[0], {
    params: { id: '3' },
    query: { q: 'c' },
  });
  assert.equal(h.controller.getState().status, 'ready');
});

test('controller: pending CSS acquisition queues same-route updates without restart', async () => {
  const cssGate = deferred<void>();
  const h = createControllerHarness({
    cssAcquire: async () => {
      await cssGate.promise;
    },
  });
  const m = manifest();
  const activation = h.controller.setRoute({
    manifest: m,
    rest: '/threads/1',
    query: { tab: 'a' },
  });
  await flush();
  assert.equal(h.cssEvents.length, 1);

  const update = h.controller.setRoute({
    manifest: m,
    rest: '/threads/2',
    query: { tab: 'b' },
  });
  cssGate.resolve();
  await Promise.all([activation, update]);

  assert.equal(h.loadCalls.length, 1);
  assert.equal(h.views.length, 1);
  assert.equal(h.views[0]!.mounts, 1);
  assert.equal(h.views[0]!.updates.length, 1);
  assert.deepEqual(h.views[0]!.updates[0], {
    params: { id: '2' },
    query: { tab: 'b' },
  });
});

test('controller: route definition change during pending module load restarts with latest route', async () => {
  const loadDeferred = deferred<ValidatedPluginModule>();
  let loadStartedResolve: (() => void) | null = null;
  const loadStarted = new Promise<void>((resolve) => {
    loadStartedResolve = resolve;
  });
  let h: ReturnType<typeof createControllerHarness>;
  h = createControllerHarness({
    load: async (entryUrl, opts) => {
      h.loadCalls.push({ entryUrl, retry: opts.retry });
      if (loadStartedResolve !== null) loadStartedResolve();
      return loadDeferred.promise;
    },
  });
  const m = manifest();
  const activation = h.controller.setRoute({
    manifest: m,
    rest: '/threads/1',
    query: {},
  });
  await loadStarted;

  const update = h.controller.setRoute({ manifest: m, rest: '/search', query: {} });
  loadDeferred.resolve(h.validated);
  await Promise.all([activation, update]);

  // Different route definition restarts activation (with cached module in the
  // real loader); only the latest route view mounts.
  assert.equal(h.loadCalls.length, 2);
  assert.equal(h.views.length, 1);
  assert.equal(h.views[0]!.mounts, 1);
  assert.equal(h.lazyLoadCount, 1);
  assert.equal(h.controller.getState().status, 'ready');
});

test('controller: dispose awaits unmount before target cleanup and CSS release', async () => {
  const unmountGate = deferred<void>();
  let unmountStartedResolve: (() => void) | null = null;
  const unmountStarted = new Promise<void>((resolve) => {
    unmountStartedResolve = resolve;
  });
  const h = createControllerHarness({
    unmountBehavior: async () => {
      if (unmountStartedResolve !== null) unmountStartedResolve();
      await unmountGate.promise;
    },
  });
  const m = manifest();
  await h.controller.setRoute({ manifest: m, rest: '', query: {} });
  assert.equal(h.controller.getState().status, 'ready');

  const disposal = h.controller.dispose();
  await unmountStarted;
  assert.equal(h.hosts[0]!.disposed, true); // host signal aborted/disposed first
  assert.equal(h.views[0]!.unmounts, 1);
  assert.equal(h.targets[0]!.removed, 0);
  assert.deepEqual(h.cssEvents, [`acquire:${m.client.css}`]);

  unmountGate.resolve();
  await disposal;
  assert.equal(h.targets[0]!.removed, 1);
  assert.deepEqual(h.cssEvents, [
    `acquire:${m.client.css}`,
    `release:${m.client.css}`,
  ]);
  assert.equal(h.controller.getState().status, 'idle');
});

test('controller: manifest without CSS skips stylesheet acquire/release', async () => {
  const h = createControllerHarness();
  const m = manifest({ client: { entry: '/admin/assets/plugins/inbox/index.js', css: null } });
  await h.controller.setRoute({ manifest: m, rest: '', query: {} });
  assert.equal(h.controller.getState().status, 'ready');
  assert.deepEqual(h.cssEvents, []);
  await h.controller.deactivate();
  assert.deepEqual(h.cssEvents, []);
});
