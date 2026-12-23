import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

import { inboxPlugin } from '../examples/plugins/inbox/server.ts';
import { createPluginRegistry } from '../src/plugins/registry.ts';
import {
  compilePluginRoutes,
  matchPluginRoutes,
  validatePluginModule,
} from '../src/panel/lib/plugin-runtime.ts';
import type {
  AssetManifest,
  PanelClientPluginDefinition,
  PanelHost,
  PanelRouteProps,
  PanelRouteViewFactory,
  PanelStore,
  SessionInfo,
  Theme,
} from '../src/types.ts';

// Node cannot execute `.css` imports; the real plugin client builds through
// Vite (`buildPluginAssets`), so tests stub CSS imports before dynamic import.
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) {
      return { format: 'module', source: 'export default "";', shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const ENTRY_KEY = 'assets/plugins/inbox/index-abc123.js';
const CSS_KEY = 'assets/plugins/inbox/index-def456.css';

function fixtureAssets(): AssetManifest {
  return {
    [ENTRY_KEY]: {
      body: 'export default { apiVersion: 1, routes: [] };',
      contentType: 'text/javascript; charset=utf-8',
    },
    [CSS_KEY]: {
      body: '.inbox-root {}',
      contentType: 'text/css; charset=utf-8',
    },
  };
}

function panelSession(
  tables: SessionInfo['permissions']['tables'] = {},
  folders: SessionInfo['permissions']['folders'] = {},
): SessionInfo {
  return {
    username: 'alice',
    role: 'editor',
    panel: true,
    permissions: { tables, folders },
  };
}

test('example server plugin registers validated routes, hooks, requires, client refs, and manifests', () => {
  const assets = fixtureAssets();
  const client = { entry: ENTRY_KEY, css: CSS_KEY };
  const registry = createPluginRegistry([inboxPlugin({ client })], {
    assets,
    basePath: '/admin',
  });

  const plugin = registry.get('inbox');
  assert.ok(plugin);
  assert.equal(plugin.id, 'inbox');
  assert.deepEqual(plugin.panel, { label: 'Inbox', icon: 'mail', order: 20 });
  assert.deepEqual(plugin.requires, { table: 'inbox_messages', action: 'read' });
  assert.deepEqual(plugin.client, { entryKey: ENTRY_KEY, cssKey: CSS_KEY });

  // Hooks are flattened in setup call order: startup schema + rows.insert after.
  assert.deepEqual(
    registry.hooks().map((hook) => hook.event),
    ['lifecycle.startup', 'rows.insert'],
  );

  const routes = plugin.routes.map((route) => `${route.method} ${route.path}`).sort();
  assert.deepEqual(routes, [
    'GET /plugins/inbox/messages',
    'GET /plugins/inbox/messages/:id',
    'GET /plugins/inbox/messages/:id/attachment',
    'PATCH /plugins/inbox/messages/:id/read',
    'POST /plugins/inbox/messages',
  ]);

  const byKey = new Map(
    plugin.routes.map((route) => [`${route.method} ${route.path}`, route]),
  );
  assert.deepEqual(byKey.get('GET /plugins/inbox/messages')?.require, {
    table: 'inbox_messages',
    action: 'read',
  });
  assert.deepEqual(byKey.get('POST /plugins/inbox/messages')?.require, {
    allOf: [
      { table: 'inbox_messages', action: 'write' },
      { folder: 'inbox/', action: 'write' },
    ],
  });
  assert.deepEqual(
    byKey.get('GET /plugins/inbox/messages/:id/attachment')?.require,
    {
      allOf: [
        { table: 'inbox_messages', action: 'read' },
        { folder: 'inbox/', action: 'read' },
      ],
    },
  );
  // Routes are compiled into full shared-routing patterns.
  const listRoute = byKey.get('GET /plugins/inbox/messages');
  assert.ok(listRoute);
  assert.deepEqual(
    listRoute.pattern.segments.map((segment) => segment.kind),
    ['static', 'static', 'static'],
  );

  // Manifest visibility and URL prefixing.
  assert.deepEqual(registry.manifestsFor(null), []);
  assert.deepEqual(
    registry.manifestsFor(panelSession({}, {})),
    [],
    'requires gates manifest visibility',
  );
  const manifests = registry.manifestsFor(
    panelSession({ inbox_messages: ['read'] }, {}),
  );
  assert.equal(manifests.length, 1);
  assert.deepEqual(manifests[0], {
    id: 'inbox',
    label: 'Inbox',
    icon: 'mail',
    order: 20,
    route: '/plugins/inbox',
    client: {
      entry: `/admin/${ENTRY_KEY}`,
      css: `/admin/${CSS_KEY}`,
    },
  });
  assert.equal('hooks' in manifests[0]!, false);
  assert.equal('routes' in manifests[0]!, false);
  assert.equal('requires' in manifests[0]!, false);

  const rootBase = createPluginRegistry([inboxPlugin({ client })], {
    assets,
    basePath: '/',
  });
  assert.deepEqual(
    rootBase.manifestsFor(panelSession({ inbox_messages: ['read'] }, {}))[0]?.client,
    { entry: `/${ENTRY_KEY}`, css: `/${CSS_KEY}` },
  );
});

test('example client module validates, matches shared routes, and has no DOM at import', async () => {
  assert.equal(typeof globalThis.window, 'undefined');
  assert.equal(typeof globalThis.document, 'undefined');

  const mod = (await import('../examples/plugins/inbox/client/index.ts')) as {
    default: PanelClientPluginDefinition;
  };
  assert.equal(typeof globalThis.window, 'undefined');
  assert.equal(typeof globalThis.document, 'undefined');
  assert.equal(mod.default.apiVersion, 1);

  const validated = validatePluginModule(mod);
  assert.equal(validated.routes.length, 2);
  assert.equal(validated.routes[0]?.path, '/');
  assert.equal(typeof validated.routes[0]?.view, 'function');
  assert.equal(validated.routes[1]?.path, '/messages/:id');
  assert.equal(typeof validated.routes[1]?.load, 'function');

  const compiled = compilePluginRoutes(mod.default);
  const rootMatch = matchPluginRoutes(compiled, '');
  assert.equal(rootMatch.kind, 'matched');
  if (rootMatch.kind !== 'matched') return;
  assert.equal(rootMatch.value.path, '/');
  assert.deepEqual(rootMatch.params, {});

  const detailMatch = matchPluginRoutes(compiled, '/messages/42');
  assert.equal(detailMatch.kind, 'matched');
  if (detailMatch.kind !== 'matched') return;
  assert.equal(detailMatch.value.path, '/messages/:id');
  assert.deepEqual(detailMatch.params, { id: '42' });

  // Shared matcher decodes encoded slashes once inside a param.
  const encodedMatch = matchPluginRoutes(compiled, '/messages/a%2Fb');
  assert.equal(encodedMatch.kind, 'matched');
  if (encodedMatch.kind === 'matched') {
    assert.deepEqual(encodedMatch.params, { id: 'a/b' });
  }

  assert.equal(matchPluginRoutes(compiled, '/unknown').kind, 'no_match');
});

// ---- Minimal fake DOM for exercising the vanilla views without a browser ---

type FakeListener = (event: Record<string, unknown>) => void;

class FakeElement {
  readonly tagName: string;
  readonly ownerDocument: FakeDocument;
  parent: FakeElement | null = null;
  children: FakeElement[] = [];
  className = '';
  textContent = '';
  value = '';
  disabled = false;
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, FakeListener[]>();

  constructor(tagName: string, ownerDocument: FakeDocument) {
    this.tagName = tagName.toLowerCase();
    this.ownerDocument = ownerDocument;
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      if (node.parent !== null) node.remove();
      node.parent = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const child of this.children) child.parent = null;
    this.children = [];
    this.append(...nodes);
  }

  remove(): void {
    if (this.parent === null) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, listener: FakeListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatch(type: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const event: Record<string, unknown> = {
      type,
      currentTarget: this,
      target: this,
      preventDefault() {},
      ...extra,
    };
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
    return event;
  }
}

class FakeDocument {
  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }
}

function descendants(node: FakeElement): FakeElement[] {
  const out: FakeElement[] = [];
  const visit = (current: FakeElement): void => {
    for (const child of current.children) {
      out.push(child);
      visit(child);
    }
  };
  visit(node);
  return out;
}

function textOf(node: FakeElement): string {
  const parts: string[] = [];
  const visit = (current: FakeElement): void => {
    if (current.textContent !== '') parts.push(current.textContent);
    for (const child of current.children) visit(child);
  };
  visit(node);
  return parts.join('\n');
}

function findElement(
  root: FakeElement,
  predicate: (element: FakeElement) => boolean,
): FakeElement {
  const found = descendants(root).find(predicate);
  assert.ok(found, 'expected matching fake element');
  return found;
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

type StoreHandle<T> = {
  store: PanelStore<T>;
  set(value: T): void;
  subscriberCount(): number;
};

function fakeStore<T>(initial: T): StoreHandle<T> {
  let value = initial;
  const listeners = new Set<(next: T) => void>();
  return {
    store: {
      get: () => value,
      subscribe(callback) {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    },
    set(next) {
      value = next;
      for (const listener of [...listeners]) listener(next);
    },
    subscriberCount: () => listeners.size,
  };
}

type ApiCall = { method: string; path: string; opts: Record<string, unknown> | undefined };

function createFakeHost(): {
  host: PanelHost;
  apiCalls: ApiCall[];
  navigations: Array<{ to: string; opts: unknown }>;
  clicks: unknown[];
  toasts: Array<{ message: string; kind: string | undefined }>;
  session: StoreHandle<SessionInfo>;
  theme: StoreHandle<Theme>;
  controller: AbortController;
} {
  const apiCalls: ApiCall[] = [];
  const navigations: Array<{ to: string; opts: unknown }> = [];
  const clicks: unknown[] = [];
  const toasts: Array<{ message: string; kind: string | undefined }> = [];
  const session = fakeStore<SessionInfo>({
    username: 'alice',
    role: 'editor',
    panel: true,
    permissions: {
      tables: { inbox_messages: ['read', 'write'] },
      folders: { 'inbox/': ['read', 'write'] },
    },
  });
  const theme = fakeStore<Theme>('light');
  const controller = new AbortController();
  let nextId = 100;
  const messages: Array<Record<string, unknown>> = [
    {
      id: 1,
      subject: 'First message',
      body: 'hello from the list',
      read: 1,
      created_at: '2026-01-01 00:00:00',
    },
    {
      id: 2,
      subject: 'Second message',
      body: 'another body',
      read: 0,
      created_at: '2026-01-02 00:00:00',
    },
  ];

  const pluginApi = (async (
    method: string,
    path: string,
    opts?: Record<string, unknown>,
  ): Promise<unknown> => {
    apiCalls.push({ method, path, opts });
    if (method === 'GET' && path === '/messages') {
      return { columns: ['id', 'subject', 'body', 'read', 'created_at'], messages };
    }
    if (method === 'POST' && path === '/messages') {
      const body = opts?.body as { subject?: string; body?: string };
      const created = {
        id: nextId++,
        subject: body.subject ?? '',
        body: body.body ?? '',
        read: 0,
        created_at: '2026-01-03 00:00:00',
      };
      messages.unshift(created);
      return created;
    }
    if (method === 'GET' && path === '/messages/42') {
      return {
        id: 42,
        subject: 'Message 42',
        body: 'body 42',
        read: 0,
        created_at: '2026-01-04 00:00:00',
      };
    }
    if (method === 'GET' && path === '/messages/7') {
      return {
        id: 7,
        subject: 'Message 7',
        body: 'body 7',
        read: 0,
        created_at: '2026-01-05 00:00:00',
      };
    }
    if (method === 'PATCH' && path === '/messages/7/read') {
      return {
        id: 7,
        subject: 'Message 7',
        body: 'body 7',
        read: 1,
        created_at: '2026-01-05 00:00:00',
      };
    }
    if (method === 'GET' && path === '/messages/7/attachment') {
      if (opts?.raw === true) {
        return new Response('attachment-text', {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      }
      return 'attachment-text';
    }
    throw new Error(`unexpected fake API call ${method} ${path}`);
  }) as PanelHost['pluginApi'];

  const host: PanelHost = {
    session: session.store,
    theme: theme.store,
    canTable: (table, action) => {
      const allowed = session.store.get().permissions.tables[table];
      return Array.isArray(allowed) && allowed.includes(action);
    },
    canFolder: (key, action) => {
      const folders = session.store.get().permissions.folders;
      return Object.entries(folders).some(
        ([prefix, actions]) =>
          (prefix === '*' || key.startsWith(prefix)) && actions.includes(action),
      );
    },
    api: (async () => {
      throw new Error('unexpected host.api call');
    }) as PanelHost['api'],
    pluginApi,
    routes: {
      plugin: {
        href: (subPath = '') => {
          const suffix =
            subPath === '' || subPath === '/'
              ? ''
              : subPath.startsWith('/')
                ? subPath
                : `/${subPath}`;
          return `/admin/plugins/inbox${suffix}`;
        },
        navigate: (subPath = '', opts) => {
          navigations.push({ to: `/admin/plugins/inbox${subPath}`, opts });
        },
      },
      panel: {
        href: (subPath = '') => `/admin${subPath === '' ? '/' : subPath}`,
        navigate: (subPath = '', opts) => {
          navigations.push({ to: `/admin${subPath}`, opts });
        },
      },
      handleLinkClick: (event) => {
        clicks.push(event);
      },
    },
    toast: (message, kind) => {
      toasts.push({ message, kind });
    },
    signal: controller.signal,
  };

  return { host, apiCalls, navigations, clicks, toasts, session, theme, controller };
}

test('example client list view: mount/update/unmount, stores, queries, composer, cleanup', async () => {
  const mod = (await import('../examples/plugins/inbox/client/index.ts')) as {
    default: PanelClientPluginDefinition;
  };
  const routes = compilePluginRoutes(mod.default);
  const rootRoute = matchPluginRoutes(routes, '');
  assert.equal(rootRoute.kind, 'matched');
  if (rootRoute.kind !== 'matched') return;
  const factory = rootRoute.value.view as PanelRouteViewFactory;
  assert.ok(factory);

  const doc = new FakeDocument();
  const target = doc.createElement('div');
  const fake = createFakeHost();
  const initialProps: PanelRouteProps = { params: {}, query: {} };
  const view = factory(fake.host, initialProps);
  view.mount(target as unknown as HTMLElement);
  await flush();

  assert.equal(target.children.length, 1);
  const root = target.children[0]!;
  assert.match(textOf(root), /First message/);
  assert.match(textOf(root), /alice · editor/);
  assert.match(textOf(root), /theme: light/);
  assert.equal(fake.session.subscriberCount(), 1);
  assert.equal(fake.theme.subscriberCount(), 1);
  assert.equal(fake.apiCalls[0]?.method, 'GET');
  assert.equal(fake.apiCalls[0]?.path, '/messages');

  // Query change updates the filtered list in place: same root, no refetch.
  const callsBeforeUpdate = fake.apiCalls.length;
  view.update({ params: {}, query: { q: 'second' } });
  assert.equal(target.children[0], root);
  assert.equal(fake.apiCalls.length, callsBeforeUpdate);
  assert.match(textOf(root), /Second message/);
  assert.doesNotMatch(textOf(root), /First message/);
  const searchInput = findElement(
    root,
    (el) => el.tagName === 'input' && el.getAttribute('aria-label') === 'Search messages',
  );
  assert.equal(searchInput.value, 'second');

  // Submitting the search form navigates through the panel plugin target.
  searchInput.value = 'hello world';
  const searchForm = findElement(root, (el) => el.className === 'inbox-search');
  searchForm.dispatch('submit');
  assert.deepEqual(fake.navigations.at(-1), {
    to: '/admin/plugins/inbox/?q=hello%20world',
    opts: { replace: true },
  });

  // Store subscriptions update labels in place.
  fake.theme.set('dark');
  fake.session.set({
    username: 'bob',
    role: 'admin',
    panel: true,
    permissions: {
      tables: { inbox_messages: ['read', 'write'] },
      folders: { 'inbox/': ['read', 'write'] },
    },
  });
  assert.match(textOf(root), /bob · admin/);
  assert.match(textOf(root), /theme: dark/);

  // Composer posts through pluginApi and refreshes the list.
  const subjectInput = findElement(
    root,
    (el) => el.tagName === 'input' && el.getAttribute('aria-label') === 'Message subject',
  );
  const bodyInput = findElement(
    root,
    (el) => el.tagName === 'textarea' && el.getAttribute('aria-label') === 'Message body',
  );
  subjectInput.value = 'Brand new';
  bodyInput.value = 'Fresh body';
  const composer = findElement(root, (el) => el.className === 'inbox-composer');
  composer.dispatch('submit');
  await flush();
  const postCall = fake.apiCalls.find((call) => call.method === 'POST');
  assert.ok(postCall);
  assert.equal(postCall.path, '/messages');
  assert.deepEqual(postCall.opts?.body, { subject: 'Brand new', body: 'Fresh body' });
  assert.ok(fake.toasts.some((entry) => entry.message === 'Message sent'));

  // Anchor click is delegated to the panel router's link interceptor.
  const messageLink = findElement(
    root,
    (el) =>
      el.tagName === 'a' &&
      (el.getAttribute('href') ?? '').startsWith('/admin/plugins/inbox/messages/'),
  );
  messageLink.dispatch('click');
  assert.ok(fake.clicks.length >= 1);

  // Unmount removes the DOM and all host store subscriptions.
  view.unmount();
  assert.equal(target.children.length, 0);
  assert.equal(fake.session.subscriberCount(), 0);
  assert.equal(fake.theme.subscriberCount(), 0);
});

test('example client detail view: param update without remount, raw attachment, cleanup', async () => {
  const mod = (await import('../examples/plugins/inbox/client/index.ts')) as {
    default: PanelClientPluginDefinition;
  };
  const routes = compilePluginRoutes(mod.default);
  const matched = matchPluginRoutes(routes, '/messages/42');
  assert.equal(matched.kind, 'matched');
  if (matched.kind !== 'matched') return;
  assert.equal(typeof matched.value.load, 'function');
  const load = matched.value.load;
  if (load === undefined) return;
  const factory = await load();

  const doc = new FakeDocument();
  const target = doc.createElement('div');
  const fake = createFakeHost();
  const view = factory(fake.host, { params: { id: '42' }, query: {} });
  view.mount(target as unknown as HTMLElement);
  await flush();

  assert.equal(target.children.length, 1);
  const root = target.children[0]!;
  assert.match(textOf(root), /Message 42/);
  assert.equal(fake.apiCalls[0]?.path, '/messages/42');
  assert.equal(fake.session.subscriberCount(), 1);
  assert.equal(fake.theme.subscriberCount(), 1);

  // Param change on the same route updates content in place.
  view.update({ params: { id: '7' }, query: {} });
  await flush();
  assert.equal(target.children[0], root);
  assert.match(textOf(root), /Message 7/);
  assert.ok(fake.apiCalls.some((call) => call.path === '/messages/7'));

  // Mark-read button writes and re-renders into the same content container.
  const markRead = findElement(
    root,
    (el) => el.tagName === 'button' && el.textContent === 'Mark as read',
  );
  markRead.dispatch('click');
  await flush();
  assert.ok(fake.apiCalls.some((call) => call.method === 'PATCH' && call.path === '/messages/7/read'));
  assert.match(textOf(root), /· read/);
  assert.ok(fake.toasts.some((entry) => entry.message === 'Marked as read'));

  // Raw attachment fetch returns a Response; the view displays its text.
  const attachmentButton = findElement(
    root,
    (el) => el.tagName === 'button' && el.textContent === 'View attachment',
  );
  attachmentButton.dispatch('click');
  await flush();
  const attachmentCall = fake.apiCalls.find((call) => call.path === '/messages/7/attachment');
  assert.ok(attachmentCall);
  assert.equal(attachmentCall.opts?.raw, true);
  assert.match(textOf(root), /attachment-text/);

  view.unmount();
  assert.equal(target.children.length, 0);
  assert.equal(fake.session.subscriberCount(), 0);
  assert.equal(fake.theme.subscriberCount(), 0);
});
