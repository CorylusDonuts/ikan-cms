import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../src/errors.ts';
import { createPluginRegistry } from '../src/plugins/registry.ts';
import { createPluginRequestContext } from '../src/plugins/request-scope.ts';
import type { RegisteredPlugin } from '../src/plugins/registry.ts';
import type {
  AssetManifest,
  Caller,
  Hook,
  PluginApi,
  PluginApiHandler,
  PluginDefinition,
  PluginPanelMeta,
  RolePermissions,
  SessionInfo,
} from '../src/types.ts';
import type { RowsService } from '../src/core/rows-service.ts';
import type { FileService } from '../src/files/service.ts';
import type { SchemaService } from '../src/core/schema/service.ts';

function assetsFor(
  ids: string[],
  opts: { css?: boolean; contentType?: string; cssContentType?: string } = {},
): AssetManifest {
  const assets: AssetManifest = {};
  for (const id of ids) {
    assets[`assets/plugins/${id}/index-abc.js`] = {
      body: 'export default {}',
      contentType: opts.contentType ?? 'text/javascript; charset=utf-8',
    };
    if (opts.css !== false) {
      assets[`assets/plugins/${id}/index-def.css`] = {
        body: '.plugin{}',
        contentType: opts.cssContentType ?? 'text/css; charset=utf-8',
      };
    }
  }
  return assets;
}

function panelDef(
  id: string,
  panel: PluginPanelMeta = { label: id },
  extra: Partial<PluginDefinition> = {},
): PluginDefinition {
  return {
    id,
    panel,
    client: {
      entry: `assets/plugins/${id}/index-abc.js`,
      css: `assets/plugins/${id}/index-def.css`,
    },
    setup() {},
    ...extra,
  };
}

function serverDef(
  id: string,
  setup: (api: PluginApi) => void = () => {},
): PluginDefinition {
  return { id, setup };
}

function perms(
  tables: Record<string, Array<'read' | 'write' | 'delete'>> = {},
  folders: Record<string, Array<'read' | 'write' | 'delete'>> = {},
): RolePermissions {
  return { tables, folders };
}

function session(
  permissions: RolePermissions = perms(),
  overrides: Partial<SessionInfo> = {},
): SessionInfo {
  return {
    username: 'alice',
    role: 'editor',
    panel: true,
    permissions,
    ...overrides,
  };
}

function registry(
  plugins: PluginDefinition[] | undefined,
  opts: { assets?: AssetManifest; basePath?: string } = {},
) {
  return createPluginRegistry(plugins, {
    assets: opts.assets ?? {},
    basePath: opts.basePath ?? '/admin',
  });
}

function expectSetupError(
  plugins: PluginDefinition[],
  pattern: RegExp,
  assets: AssetManifest = {},
): Error {
  let caught: unknown;
  try {
    registry(plugins, { assets });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error, 'expected a thrown Error');
  assert.match(caught.message, pattern);
  return caught;
}

test('registry: undefined plugins yields an empty registry', () => {
  const reg = registry(undefined);
  assert.deepEqual(reg.list(), []);
  assert.equal(reg.get('missing'), undefined);
  assert.deepEqual(reg.hooks(), []);
  assert.deepEqual(reg.routes(), []);
  assert.deepEqual(reg.manifestsFor(session()), []);
});

test('registry: non-array plugins and non-object entries fail fast', () => {
  assert.throws(
    () => createPluginRegistry({} as unknown as PluginDefinition[], { assets: {}, basePath: '/admin' }),
    /plugins must be an array/,
  );
  assert.throws(
    () => createPluginRegistry(null as unknown as PluginDefinition[], { assets: {}, basePath: '/admin' }),
    /plugins must be an array/,
  );
  assert.throws(
    () => registry([null] as unknown as PluginDefinition[]),
    /plugin at index 0 must be an object/,
  );
  assert.throws(
    () => registry(['nope'] as unknown as PluginDefinition[]),
    /plugin at index 0 must be an object/,
  );
  assert.throws(
    () => registry([[]] as unknown as PluginDefinition[]),
    /plugin at index 0 must be an object/,
  );
});

test('registry: plugin id grammar and uniqueness', () => {
  for (const id of ['Inbox', '1inbox', 'in_box', 'inbox!', '', 'a'.repeat(33), 'inbox ']) {
    assert.throws(
      () => registry([serverDef(id)]),
      /invalid plugin id/,
      `expected invalid id ${JSON.stringify(id)}`,
    );
  }

  const validA = registry([serverDef('a')]);
  assert.equal(validA.get('a')?.id, 'a');
  const maxId = 'a' + 'b'.repeat(31);
  assert.equal(maxId.length, 32);
  assert.equal(registry([serverDef(maxId)]).get(maxId)?.id, maxId);

  expectSetupError(
    [serverDef('dup'), serverDef('dup')],
    /plugin "dup": duplicate plugin id/,
  );
});

test('registry: setup is called once, synchronously, and errors are wrapped with cause', () => {
  let calls = 0;
  const reg = registry([
    serverDef('once', () => {
      calls += 1;
    }),
  ]);
  assert.equal(calls, 1);
  assert.equal(reg.list().length, 1);

  assert.throws(
    () => registry([{ id: 'bad', setup: null } as unknown as PluginDefinition]),
    /plugin "bad": setup must be a function/,
  );

  const original = new Error('boom');
  let caught: unknown;
  try {
    registry([
      serverDef('explode', () => {
        throw original;
      }),
    ]);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error);
  assert.match(caught.message, /plugin "explode"/);
  assert.match(caught.message, /boom/);
  assert.equal((caught as Error & { cause?: unknown }).cause, original);

  // Non-Error throws still wrap with plugin context.
  let caughtString: unknown;
  try {
    registry([
      serverDef('string-throw', () => {
        throw 'nope';
      }),
    ]);
  } catch (err) {
    caughtString = err;
  }
  assert.ok(caughtString instanceof Error);
  assert.match(caughtString.message, /plugin "string-throw"/);
  assert.match(caughtString.message, /nope/);
});

test('registry: api.route and api.hook are rejected after setup returns', () => {
  let savedApi: PluginApi | undefined;
  const hook: Hook = { event: 'rows.select' };
  const handler: PluginApiHandler = () => null;
  const reg = registry([
    serverDef('lifecycle', (api) => {
      savedApi = api;
      api.hook(hook);
    }),
  ]);
  assert.ok(savedApi);
  const plugin = reg.get('lifecycle')!;
  assert.equal(plugin.hooks.length, 1);

  assert.throws(
    () => savedApi!.route('GET', '/late', handler),
    /plugin "lifecycle": api\.route\(\) may only be called during setup/,
  );
  assert.throws(
    () => savedApi!.hook(hook),
    /plugin "lifecycle": api\.hook\(\) may only be called during setup/,
  );
  assert.equal(plugin.routes.length, 0);
  assert.equal(plugin.hooks.length, 1);
});

test('registry: panel/client pair must be both present or both absent', () => {
  const assets = assetsFor(['server', 'panel-only', 'client-only']);
  const reg = registry([serverDef('server')], { assets });
  const server = reg.get('server')!;
  assert.equal(server.panel, null);
  assert.equal(server.client, null);

  assert.throws(
    () =>
      registry(
        [{ id: 'panel-only', panel: { label: 'P' }, setup() {} }],
        { assets },
      ),
    /plugin "panel-only": panel and client must be provided together/,
  );
  assert.throws(
    () =>
      registry(
        [
          {
            id: 'client-only',
            client: { entry: 'assets/plugins/client-only/index-abc.js' },
            setup() {},
          },
        ],
        { assets },
      ),
    /plugin "client-only": panel and client must be provided together/,
  );
});

test('registry: panel metadata validation, trimming, icons, and order', () => {
  const assets = assetsFor(['trim', 'max', 'icon-ok', 'icon-bad', 'order-ok', 'order-bad']);
  const trimmed = registry([panelDef('trim', { label: '  Inbox  ', icon: 'mailInbox', order: 12.5 })], {
    assets,
  }).get('trim')!;
  assert.deepEqual(trimmed.panel, { label: 'Inbox', icon: 'mailInbox', order: 12.5 });

  const defaulted = registry([panelDef('trim', { label: 'Default' })], { assets }).get('trim')!;
  assert.deepEqual(defaulted.panel, { label: 'Default', icon: null, order: 100 });

  const maxLabel = 'x'.repeat(80);
  assert.equal(
    registry([panelDef('max', { label: maxLabel })], { assets }).get('max')!.panel!.label,
    maxLabel,
  );
  assert.throws(
    () => registry([panelDef('max', { label: 'x'.repeat(81) })], { assets }),
    /panel\.label must be at most 80/,
  );
  assert.throws(
    () => registry([panelDef('max', { label: '   ' })], { assets }),
    /panel\.label must not be empty/,
  );
  assert.throws(
    () => registry([panelDef('max', { label: 42 as unknown as string })], { assets }),
    /panel\.label must be a string/,
  );

  for (const icon of ['mail', 'mailInbox', 'a', 'a' + 'b'.repeat(31)]) {
    assert.equal(
      registry([panelDef('icon-ok', { label: 'Icon', icon })], { assets }).get('icon-ok')!.panel!.icon,
      icon,
    );
  }
  for (const icon of ['1mail', '_mail', '-mail', 'mail_box', 'mail box', '', 'a'.repeat(33), null, 42]) {
    assert.throws(
      () =>
        registry(
          [panelDef('icon-bad', { label: 'Icon', icon: icon as unknown as string })],
          { assets },
        ),
      /panel\.icon/,
      `expected invalid icon ${JSON.stringify(icon)}`,
    );
  }

  for (const order of [-10, 0, 100, 1e6, 3.14]) {
    assert.equal(
      registry([panelDef('order-ok', { label: 'Order', order })], { assets }).get('order-ok')!.panel!
        .order,
      order,
    );
  }
  for (const order of [Number.NaN, Infinity, -Infinity, '10', null]) {
    assert.throws(
      () =>
        registry(
          [panelDef('order-bad', { label: 'Order', order: order as unknown as number })],
          { assets },
        ),
      /panel\.order must be a finite number/,
      `expected invalid order ${String(order)}`,
    );
  }

  assert.throws(
    () =>
      registry(
        [panelDef('trim', null as unknown as PluginPanelMeta)],
        { assets },
      ),
    /panel must be an object/,
  );
});

test('registry: requires validation and storage', () => {
  const assets = assetsFor(['req', 'req-bad']);
  const expr = { anyOf: [{ table: 'posts', action: 'read' as const }] };
  const plugin = registry([panelDef('req', { label: 'Req' }, { requires: expr })], {
    assets,
  }).get('req')!;
  assert.deepEqual(plugin.requires, expr);

  const err = expectSetupError(
    [panelDef('req-bad', { label: 'Req' }, { requires: { table: 'posts', action: 'admin' as never } })],
    /plugin "req-bad" requires/,
    assets,
  );
  assert.match(err.message, /action must be/);
});

test('registry: client asset key grammar, own-property lookup, and content types', () => {
  const validEntry = 'assets/plugins/check/index-abc.js';
  const validCss = 'assets/plugins/check/index-def.css';
  const assets: AssetManifest = {
    [validEntry]: { body: 'x', contentType: 'Application/JavaScript; charset=utf-8' },
    [validCss]: { body: 'x', contentType: 'Text/CSS; charset=utf-8' },
    'index.html': { body: 'x', contentType: 'text/javascript' },
  };
  const makeDef = (client: unknown): PluginDefinition => ({
    id: 'check',
    panel: { label: 'Check' },
    client: client as PluginDefinition['client'],
    setup() {},
  });

  const ok = registry([makeDef({ entry: validEntry, css: validCss })], { assets }).get('check')!;
  assert.deepEqual(ok.client, { entryKey: validEntry, cssKey: validCss });

  const noCss = registry([makeDef({ entry: validEntry })], { assets }).get('check')!;
  assert.deepEqual(noCss.client, { entryKey: validEntry, cssKey: null });

  // Single-segment key is syntactically valid when present as an own property.
  const single = registry([makeDef({ entry: 'index.html' })], { assets }).get('check')!;
  assert.deepEqual(single.client, { entryKey: 'index.html', cssKey: null });

  const badKeys = [
    '',
    '/assets/plugins/check/index.js',
    'assets//index.js',
    'assets/plugins/check/',
    'assets/./index.js',
    'assets/../index.js',
    'assets/plugins/check/index%20x.js',
    'assets/plugins/check/index\\x.js',
    'assets/plugins/check/index?x.js',
    'assets/plugins/check/index#x.js',
    'assets/plugins/check/index x.js',
    'assets/plugins/check/index\tx.js',
    'assets/plugins/check/index\u0000x.js',
    'assets/plugins/check/indexé.js',
  ];
  for (const key of badKeys) {
    assert.throws(
      () => registry([makeDef({ entry: key })], { assets }),
      /client\.entry/,
      `expected invalid asset key ${JSON.stringify(key)}`,
    );
  }
  assert.throws(
    () => registry([makeDef({ entry: 42 })], { assets }),
    /client\.entry must be a string/,
  );
  assert.throws(
    () => registry([makeDef({})], { assets }),
    /client\.entry must be a string/,
  );
  assert.throws(
    () => registry([makeDef({ entry: validEntry, css: null })], { assets }),
    /client\.css must be a string/,
  );
  assert.throws(
    () => registry([makeDef({ entry: validEntry, css: 'assets/bad..css' })], { assets }),
    /client\.css/,
  );
  assert.throws(
    () => registry([makeDef(null)], { assets }),
    /client must be an object/,
  );

  // Missing own property and inherited-only property are rejected.
  assert.throws(
    () => registry([makeDef({ entry: 'assets/plugins/check/missing.js' })], { assets }),
    /client\.entry asset key .*missing\.js.* is not present in assets/,
  );
  const inherited = Object.create(assets) as AssetManifest;
  assert.throws(
    () => registry([makeDef({ entry: validEntry })], { assets: inherited }),
    /is not present in assets/,
  );

  // Content types.
  assert.throws(
    () =>
      registry(
        [makeDef({ entry: validEntry })],
        { assets: { [validEntry]: { body: 'x', contentType: 'text/css' } } },
      ),
    /client\.entry contentType must be JavaScript/,
  );
  assert.throws(
    () =>
      registry(
        [makeDef({ entry: validEntry })],
        { assets: { [validEntry]: { body: 'x', contentType: 'application/octet-stream' } } },
      ),
    /client\.entry contentType must be JavaScript/,
  );
  assert.throws(
    () =>
      registry(
        [makeDef({ entry: validEntry })],
        { assets: { [validEntry]: { body: 'x' } as unknown as AssetManifest[string] } },
      ),
    /must have a string contentType/,
  );
  assert.throws(
    () =>
      registry(
        [makeDef({ entry: validEntry, css: validCss })],
        { assets: { [validEntry]: { body: 'x', contentType: 'text/javascript' }, [validCss]: { body: 'x', contentType: 'text/javascript' } } },
      ),
    /client\.css contentType must be CSS/,
  );
  assert.throws(
    () =>
      registry(
        [makeDef({ entry: validEntry, css: validCss })],
        { assets: { [validEntry]: { body: 'x', contentType: 'text/javascript' }, [validCss]: { body: 'x', contentType: 'application/octet-stream' } } },
      ),
    /client\.css contentType must be CSS/,
  );
});

test('registry: route registration validates method, path, handler, opts, and builds full paths', () => {
  const handler: PluginApiHandler = () => null;
  const reg = registry([
    serverDef('inbox', (api) => {
      api.route('GET', '/', handler);
      api.route('POST', '/threads/:id', handler, {
        require: { table: 'threads', action: 'write' },
      });
    }),
  ]);
  const plugin = reg.get('inbox')!;
  const root = plugin.routes.find((r) => r.path === '/plugins/inbox')!;
  assert.equal(root.pluginId, 'inbox');
  assert.equal(root.method, 'GET');
  assert.equal(root.path, '/plugins/inbox');
  assert.equal(root.handler, handler);
  assert.equal(root.require, null);
  assert.deepEqual(root.pattern.segments, [
    { kind: 'static', value: 'plugins' },
    { kind: 'static', value: 'inbox' },
  ]);

  const nested = plugin.routes.find((r) => r.path === '/plugins/inbox/threads/:id')!;
  assert.equal(nested.method, 'POST');
  assert.equal(nested.handler, handler);
  assert.deepEqual(nested.require, { table: 'threads', action: 'write' });
  assert.deepEqual(nested.pattern.segments, [
    { kind: 'static', value: 'plugins' },
    { kind: 'static', value: 'inbox' },
    { kind: 'static', value: 'threads' },
    { kind: 'param', name: 'id' },
  ]);
});

test('registry: invalid route methods, paths, handlers, and options are rejected', () => {
  const handler: PluginApiHandler = () => null;
  for (const method of ['get', 'OPTIONS', '', 42, null]) {
    expectSetupError(
      [
        serverDef('routes', (api) => {
          api.route(method as never, '/x', handler);
        }),
      ],
      /plugin "routes": setup failed: .*invalid route method/,
    );
  }

  const badPaths = [
    '',
    'threads',
    '/threads/',
    '/a//b',
    '/a/./b',
    '/a/../b',
    '/files/*',
    '/threads/:1bad',
    '/threads/:id/:id',
    '/a?b',
    '/a#b',
    '/a%20b',
    '/a\\b',
    '/a b',
  ];
  for (const path of badPaths) {
    const err = expectSetupError(
      [
        serverDef('routes', (api) => {
          api.route('GET', path, handler);
        }),
      ],
      /plugin "routes": setup failed: .*invalid route path/,
    );
    assert.ok(
      err.message.includes(JSON.stringify(path)),
      `expected error to include path ${JSON.stringify(path)}: ${err.message}`,
    );
  }

  expectSetupError(
    [
      serverDef('routes', (api) => {
        api.route('GET', '/x', null as unknown as PluginApiHandler);
      }),
    ],
    /handler must be a function/,
  );

  for (const opts of [[], null, new Date(), 'opts']) {
    expectSetupError(
      [
        serverDef('routes', (api) => {
          api.route('GET', '/x', handler, opts as never);
        }),
      ],
      /opts must be a plain object/,
    );
  }

  expectSetupError(
    [
      serverDef('routes', (api) => {
        api.route('GET', '/x', handler, { require: { table: 'x', action: 'bogus' as never } });
      }),
    ],
    /plugin "routes" route GET "\/x" require/,
  );

  // Plain object options (including null prototype) are accepted.
  const nullProtoOpts = Object.create(null) as { require?: never };
  const ok = registry([
    serverDef('routes', (api) => {
      api.route('GET', '/x', handler, nullProtoOpts);
    }),
  ]);
  assert.equal(ok.routes().length, 1);
});

test('registry: duplicate route shapes are rejected per plugin and method', () => {
  const handler: PluginApiHandler = () => null;

  const err = expectSetupError(
    [
      serverDef('dup', (api) => {
        api.route('GET', '/threads/:id', handler);
        api.route('GET', '/threads/:slug', handler);
      }),
    ],
    /plugin "dup": setup failed: .*duplicate route/,
  );
  assert.ok(err.message.includes('/threads/:id'));
  assert.ok(err.message.includes('/threads/:slug'));
  assert.ok(err.message.includes('/plugins/dup/threads/:id'));
  assert.ok(err.message.includes('/plugins/dup/threads/:slug'));

  // Same shape with different methods is allowed.
  const diffMethod = registry([
    serverDef('ok', (api) => {
      api.route('GET', '/threads/:id', handler);
      api.route('POST', '/threads/:slug', handler);
    }),
  ]);
  assert.equal(diffMethod.get('ok')!.routes.length, 2);

  // Static vs param is not a duplicate.
  const mixed = registry([
    serverDef('ok', (api) => {
      api.route('GET', '/threads/:id', handler);
      api.route('GET', '/threads/summary', handler);
    }),
  ]);
  assert.equal(mixed.get('ok')!.routes.length, 2);

  // Duplicate static routes are rejected.
  expectSetupError(
    [
      serverDef('dup-static', (api) => {
        api.route('GET', '/threads/summary', handler);
        api.route('GET', '/threads/summary', handler);
      }),
    ],
    /duplicate route GET "\/plugins\/dup-static\/threads\/summary"/,
  );
});

test('registry: routes are ordered static-first within each plugin and plugins keep config order', () => {
  const handler: PluginApiHandler = () => null;
  const reg = registry([
    serverDef('first', (api) => {
      api.route('GET', '/threads/:id', handler);
      api.route('GET', '/threads/summary', handler);
      api.route('GET', '/files/:name', handler);
      api.route('GET', '/files/meta', handler);
    }),
    serverDef('second', (api) => {
      api.route('GET', '/:id', handler);
      api.route('GET', '/static', handler);
    }),
  ]);

  assert.deepEqual(
    reg.get('first')!.routes.map((r) => r.path),
    [
      '/plugins/first/threads/summary',
      '/plugins/first/files/meta',
      '/plugins/first/threads/:id',
      '/plugins/first/files/:name',
    ],
  );
  assert.deepEqual(
    reg.get('second')!.routes.map((r) => r.path),
    ['/plugins/second/static', '/plugins/second/:id'],
  );
  assert.deepEqual(
    reg.routes().map((r) => `${r.pluginId} ${r.method} ${r.path}`),
    [
      'first GET /plugins/first/threads/summary',
      'first GET /plugins/first/files/meta',
      'first GET /plugins/first/threads/:id',
      'first GET /plugins/first/files/:name',
      'second GET /plugins/second/static',
      'second GET /plugins/second/:id',
    ],
  );

  // Equal-specificity ties retain setup declaration order.
  const ties = registry([
    serverDef('ties', (api) => {
      api.route('GET', '/x/:id', handler);
      api.route('POST', '/x/:slug', handler);
    }),
  ]);
  assert.deepEqual(
    ties.get('ties')!.routes.map((r) => `${r.method} ${r.path}`),
    ['GET /plugins/ties/x/:id', 'POST /plugins/ties/x/:slug'],
  );
});

test('registry: hooks preserve plugin config order and setup hook order, independent of panel order', () => {
  const h1: Hook = { event: 'rows.select' };
  const h2: Hook = { event: 'rows.insert' };
  const h3: Hook = { event: 'files.read' };
  const h4: Hook = { event: 'schema.createTable' };
  const assets = assetsFor(['a', 'b']);

  const reg = registry(
    [
      {
        id: 'a',
        panel: { label: 'A', order: 50 },
        client: { entry: 'assets/plugins/a/index-abc.js' },
        setup(api) {
          api.hook(h1);
          api.hook(h2);
        },
      },
      serverDef('srv', (api) => {
        api.hook(h4);
      }),
      {
        id: 'b',
        panel: { label: 'B', order: 10 },
        client: { entry: 'assets/plugins/b/index-abc.js' },
        setup(api) {
          api.hook(h3);
        },
      },
    ],
    { assets },
  );

  assert.deepEqual(reg.list().map((p) => p.id), ['a', 'srv', 'b']);
  assert.deepEqual(reg.hooks(), [h1, h2, h4, h3]);
  assert.deepEqual(reg.manifestsFor(session()).map((m) => m.id), ['b', 'a']);
  // Returned arrays are copies; mutating them does not affect the registry.
  const hooks = reg.hooks();
  hooks.push({ event: '*' });
  assert.deepEqual(reg.hooks(), [h1, h2, h4, h3]);
});

test('registry: hook validation is delegated to the hook registry (registry appends raw entries)', () => {
  const invalid = { event: 'not.a.real.event' } as unknown as Hook;
  const reg = registry([
    serverDef('raw-hook', (api) => {
      api.hook(invalid);
    }),
  ]);
  assert.deepEqual(reg.hooks(), [invalid]);
});

test('registry: manifestsFor gates on panel session, requires, and panel/client presence', () => {
  const assets = assetsFor(['open', 'locked', 'any', 'both', 'server']);
  const reg = registry(
    [
      panelDef('open', { label: 'Open' }),
      panelDef('locked', { label: 'Locked' }, { requires: { table: 'posts', action: 'read' } }),
      panelDef(
        'any',
        { label: 'Any' },
        {
          requires: {
            anyOf: [
              { table: 'posts', action: 'read' },
              { folder: 'media/', action: 'read' },
            ],
          },
        },
      ),
      panelDef(
        'both',
        { label: 'Both' },
        {
          requires: {
            allOf: [
              { table: 'posts', action: 'read' },
              { folder: 'media/', action: 'read' },
            ],
          },
        },
      ),
      serverDef('server'),
    ],
    { assets },
  );

  assert.deepEqual(reg.manifestsFor(null), []);
  assert.deepEqual(reg.manifestsFor(undefined), []);
  assert.deepEqual(reg.manifestsFor({} as unknown as SessionInfo), []);
  assert.deepEqual(reg.manifestsFor([] as unknown as SessionInfo), []);
  assert.deepEqual(reg.manifestsFor(session(perms(), { panel: false })), []);
  assert.deepEqual(reg.manifestsFor(session(perms(), { username: '' })), []);
  assert.deepEqual(
    reg.manifestsFor(session(perms(), { username: null as unknown as string })),
    [],
  );

  const none = reg.manifestsFor(session(perms())).map((m) => m.id);
  assert.deepEqual(none, ['open']);

  const tableOnly = reg.manifestsFor(
    session(perms({ posts: ['read'] }, {})),
  );
  assert.deepEqual(tableOnly.map((m) => m.id).sort(), ['any', 'locked', 'open']);

  const folderOnly = reg.manifestsFor(
    session(perms({}, { 'media/': ['read'] })),
  );
  assert.deepEqual(folderOnly.map((m) => m.id).sort(), ['any', 'open']);

  const both = reg.manifestsFor(
    session(perms({ posts: ['read'] }, { 'media/': ['read'] })),
  );
  assert.deepEqual(both.map((m) => m.id).sort(), ['any', 'both', 'locked', 'open']);

  // Panel access/username gating is independent of permissions.
  assert.deepEqual(reg.manifestsFor(session(perms({ '*': ['read'] }), { panel: false })), []);
  assert.deepEqual(reg.manifestsFor(session(perms({ '*': ['read'] }), { username: '' })), []);
});

test('registry: manifestsFor sorts by order, label code units, then id', () => {
  const ids = ['z', 'a', 'm', 'n', 'low', 'hi'];
  const assets = assetsFor(ids);
  const reg = registry(
    [
      panelDef('z', { label: '  Same  ', order: 20, icon: 'mail' }),
      panelDef('a', { label: 'Same', order: 20 }),
      panelDef('m', { label: 'B', order: 20 }),
      panelDef('n', { label: 'a', order: 20 }),
      panelDef('low', { label: 'Zed', order: 10 }),
      panelDef('hi', { label: 'A', order: 30 }),
    ],
    { assets },
  );

  const manifests = reg.manifestsFor(session());
  assert.deepEqual(
    manifests.map((m) => m.id),
    // order 10: low; order 20: B < Same (id a < z) < a (UTF-16 code unit); order 30: hi
    ['low', 'm', 'a', 'z', 'n', 'hi'],
  );
  assert.equal(manifests.find((m) => m.id === 'z')!.label, 'Same');
  assert.equal(manifests.find((m) => m.id === 'z')!.icon, 'mail');
  assert.equal(manifests.find((m) => m.id === 'a')!.icon, null);
});

test('registry: manifest URLs use basePath and manifests do not leak internal fields', () => {
  const assets = assetsFor(['inbox'], { css: true });
  const handler: PluginApiHandler = () => null;
  const hook: Hook = { event: 'rows.select' };
  const pluginDef: PluginDefinition = {
    id: 'inbox',
    panel: { label: '  Inbox  ', icon: 'mail', order: 20 },
    client: {
      entry: 'assets/plugins/inbox/index-abc.js',
      css: 'assets/plugins/inbox/index-def.css',
    },
    requires: { table: 'posts', action: 'read' },
    setup(api) {
      api.route('GET', '/threads/:id', handler);
      api.hook(hook);
    },
  };

  const sessionRead = session(perms({ posts: ['read'] }, {}));

  const admin = registry([pluginDef], { assets, basePath: '/admin' }).manifestsFor(sessionRead);
  assert.deepEqual(admin, [
    {
      id: 'inbox',
      label: 'Inbox',
      icon: 'mail',
      order: 20,
      route: '/plugins/inbox',
      client: {
        entry: '/admin/assets/plugins/inbox/index-abc.js',
        css: '/admin/assets/plugins/inbox/index-def.css',
      },
    },
  ]);
  assert.deepEqual(Object.keys(admin[0]!).sort(), ['client', 'icon', 'id', 'label', 'order', 'route']);
  assert.deepEqual(Object.keys(admin[0]!.client).sort(), ['css', 'entry']);
  assert.equal('requires' in admin[0]!, false);
  assert.equal('hooks' in admin[0]!, false);
  assert.equal('routes' in admin[0]!, false);
  assert.equal('entryKey' in admin[0]!.client, false);
  assert.equal('cssKey' in admin[0]!.client, false);
  assert.equal(JSON.stringify(admin[0]!).includes('rows.select'), false);

  const root = registry([pluginDef], { assets, basePath: '/' }).manifestsFor(sessionRead);
  assert.equal(root[0]!.client.entry, '/assets/plugins/inbox/index-abc.js');
  assert.equal(root[0]!.client.css, '/assets/plugins/inbox/index-def.css');

  const nested = registry([pluginDef], { assets, basePath: '/foo/bar' }).manifestsFor(sessionRead);
  assert.equal(nested[0]!.client.entry, '/foo/bar/assets/plugins/inbox/index-abc.js');
  assert.equal(nested[0]!.client.css, '/foo/bar/assets/plugins/inbox/index-def.css');

  const noCssAssets: AssetManifest = {
    'assets/plugins/inbox/index-abc.js': { body: 'x', contentType: 'text/javascript' },
  };
  const noCssDef: PluginDefinition = {
    id: 'inbox',
    panel: { label: 'Inbox' },
    client: { entry: 'assets/plugins/inbox/index-abc.js' },
    setup() {},
  };
  const noCss = registry([noCssDef], { assets: noCssAssets, basePath: '/admin' }).manifestsFor(
    session(),
  );
  assert.deepEqual(noCss[0]!.client, { entry: '/admin/assets/plugins/inbox/index-abc.js', css: null });
  assert.equal(noCss[0]!.icon, null);
  assert.equal(noCss[0]!.order, 100);
});

// ---- Request scope and bound services ----

type Call = { service: string; method: string; args: unknown[] };

function makeScope(permissions: RolePermissions) {
  const calls: Call[] = [];
  const request = new Request('https://example.test/api/plugins/inbox/threads/42?q=1');
  const url = new URL(request.url);
  const params = { id: '42' };
  const caller: Caller = {
    username: 'alice',
    role: 'editor',
    system: false,
    panel: true,
    permissions,
  };
  const sessionInfo: SessionInfo = {
    username: 'alice',
    role: 'editor',
    panel: true,
    permissions,
  };

  const schemaSentinel = (name: string) => ({
    name,
    columns: [],
    primaryKey: [],
    indexes: [],
  });

  const rowsFake: any = {
    async select(...args: unknown[]) {
      calls.push({ service: 'rows', method: 'select', args });
      return [{ id: 1 }];
    },
    async selectWithAggregates(...args: unknown[]) {
      calls.push({ service: 'rows', method: 'selectWithAggregates', args });
      return { rows: [{ id: 1 }], aggregates: { count: 2 } };
    },
    async insert(...args: unknown[]) {
      calls.push({ service: 'rows', method: 'insert', args });
      return { id: 2 };
    },
    async update(...args: unknown[]) {
      calls.push({ service: 'rows', method: 'update', args });
      return { id: 3 };
    },
    async delete(...args: unknown[]) {
      calls.push({ service: 'rows', method: 'delete', args });
      return true;
    },
  };

  const filesFake: any = {
    async head(...args: unknown[]) {
      calls.push({ service: 'files', method: 'head', args });
      return null;
    },
    async get(...args: unknown[]) {
      calls.push({ service: 'files', method: 'get', args });
      return null;
    },
    async put(...args: unknown[]) {
      calls.push({ service: 'files', method: 'put', args });
      return { key: 'k', size: 1 };
    },
    async delete(...args: unknown[]) {
      calls.push({ service: 'files', method: 'delete', args });
      return true;
    },
    async move(...args: unknown[]) {
      calls.push({ service: 'files', method: 'move', args });
      return { key: 'to', size: 1 };
    },
    async list(...args: unknown[]) {
      calls.push({ service: 'files', method: 'list', args });
      return { entries: [], cursor: null };
    },
    async movePrefix(...args: unknown[]) {
      calls.push({ service: 'files', method: 'movePrefix', args });
      return { moved: [], failed: [], nextCursor: null };
    },
    async deleteKeys(...args: unknown[]) {
      calls.push({ service: 'files', method: 'deleteKeys', args });
      return { deleted: [], failed: [], nextCursor: null };
    },
    async deletePrefix(...args: unknown[]) {
      calls.push({ service: 'files', method: 'deletePrefix', args });
      return { deleted: [], failed: [], nextCursor: null };
    },
  };

  const schemaFake: any = {
    async getTable(...args: unknown[]) {
      calls.push({ service: 'schema', method: 'getTable', args });
      return schemaSentinel(String(args[0]));
    },
    async listTables(...args: unknown[]) {
      calls.push({ service: 'schema', method: 'listTables', args });
      return ['secret', 'posts', 'users'];
    },
    async listAllSchemas(...args: unknown[]) {
      calls.push({ service: 'schema', method: 'listAllSchemas', args });
      return [schemaSentinel('users'), schemaSentinel('secret'), schemaSentinel('posts')];
    },
    async createTable(...args: unknown[]) {
      calls.push({ service: 'schema', method: 'createTable', args });
      return schemaSentinel('new');
    },
    async dropTable(...args: unknown[]) {
      calls.push({ service: 'schema', method: 'dropTable', args });
      return undefined;
    },
    async addColumn(...args: unknown[]) {
      calls.push({ service: 'schema', method: 'addColumn', args });
      return schemaSentinel('t');
    },
    async dropColumn(...args: unknown[]) {
      calls.push({ service: 'schema', method: 'dropColumn', args });
      return schemaSentinel('t');
    },
    async createIndex(...args: unknown[]) {
      calls.push({ service: 'schema', method: 'createIndex', args });
      return schemaSentinel('t');
    },
    async dropIndex(...args: unknown[]) {
      calls.push({ service: 'schema', method: 'dropIndex', args });
      return schemaSentinel('t');
    },
  };

  const ctx = createPluginRequestContext({
    request,
    url,
    params,
    session: sessionInfo,
    caller,
    rows: rowsFake as RowsService,
    files: filesFake as FileService,
    schema: schemaFake as SchemaService,
  });

  const last = (): Call => {
    const call = calls.at(-1);
    assert.ok(call, 'expected a recorded service call');
    return call;
  };

  return { ctx, calls, request, url, params, caller, session: sessionInfo, last };
}

function assertBoundCtx(value: unknown, caller: Caller, request: Request): void {
  assert.ok(value !== null && typeof value === 'object');
  const callCtx = value as Record<string, unknown>;
  assert.deepEqual(Object.keys(callCtx).sort(), ['caller', 'request']);
  assert.equal(callCtx.caller, caller);
  assert.equal(callCtx.request, request);
  assert.equal('skipHooks' in callCtx, false);
}

function assertForbidden(fn: () => unknown): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, 403);
    assert.equal(err.code, 'FORBIDDEN');
    assert.equal(err.message, 'forbidden');
    return true;
  });
}

test('request scope: exposes only the documented context surface and bound facades', () => {
  const { ctx, request, url, params, session } = makeScope(
    perms({ posts: ['read'] }, {}),
  );
  assert.equal(ctx.request, request);
  assert.equal(ctx.url, url);
  assert.equal(ctx.params, params);
  assert.equal(ctx.query, url.searchParams);
  assert.equal(ctx.session, session);
  assert.deepEqual(Object.keys(ctx).sort(), [
    'files',
    'params',
    'query',
    'request',
    'require',
    'rows',
    'schema',
    'session',
    'url',
  ]);
  assert.equal(Object.hasOwn(ctx, 'caller'), false);
  assert.deepEqual(Object.keys(ctx.rows).sort(), [
    'delete',
    'insert',
    'select',
    'selectWithAggregates',
    'update',
  ]);
  assert.deepEqual(Object.keys(ctx.files).sort(), [
    'delete',
    'deleteKeys',
    'deletePrefix',
    'get',
    'head',
    'list',
    'move',
    'movePrefix',
    'put',
  ]);
  assert.deepEqual(Object.keys(ctx.schema).sort(), [
    'addColumn',
    'createIndex',
    'createTable',
    'dropColumn',
    'dropIndex',
    'dropTable',
    'getTable',
    'listAllSchemas',
    'listTables',
  ]);
});

test('request scope: bound rows methods forward args and bound CallCtx', async () => {
  const { ctx, calls, caller, request, last } = makeScope(perms());
  const query = { filter: null, select: null, sort: [], limit: 10, offset: 0 };
  const aggregates = [{ fn: 'count' as const, column: '*' as const, alias: 'count' as const }];

  assert.deepEqual(await ctx.rows.select('posts', query), [{ id: 1 }]);
  let call = last();
  assert.equal(calls.length, 1);
  assert.deepEqual(call.args.slice(0, 2), ['posts', query]);
  assert.equal(call.args[1], query);
  assertBoundCtx(call.args[2], caller, request);

  assert.deepEqual(await ctx.rows.selectWithAggregates('posts', query, aggregates), {
    rows: [{ id: 1 }],
    aggregates: { count: 2 },
  });
  call = last();
  assert.equal(call.args[0], 'posts');
  assert.equal(call.args[1], query);
  assert.equal(call.args[2], aggregates);
  assertBoundCtx(call.args[3], caller, request);

  assert.deepEqual(await ctx.rows.insert('posts', { id: 2 }), { id: 2 });
  call = last();
  assert.equal(call.args[0], 'posts');
  assert.deepEqual(call.args[1], { id: 2 });
  assertBoundCtx(call.args[2], caller, request);

  assert.deepEqual(await ctx.rows.update('posts', 2, { title: 'x' }), { id: 3 });
  call = last();
  assert.equal(call.args[0], 'posts');
  assert.equal(call.args[1], 2);
  assert.deepEqual(call.args[2], { title: 'x' });
  assertBoundCtx(call.args[3], caller, request);

  assert.equal(await ctx.rows.delete('posts', 2), true);
  call = last();
  assert.equal(call.args[0], 'posts');
  assert.equal(call.args[1], 2);
  assertBoundCtx(call.args[2], caller, request);
});

test('request scope: bound files methods forward args, defaults, and bound CallCtx', async () => {
  const { ctx, caller, request, last } = makeScope(perms());
  const body = new Uint8Array([1, 2, 3]);

  await ctx.files.head('a.txt');
  assert.deepEqual(last().args.slice(0, 1), ['a.txt']);
  assertBoundCtx(last().args[1], caller, request);

  await ctx.files.get('a.txt');
  assert.equal(last().args[0], 'a.txt');
  assert.equal(last().args[2], undefined);
  assertBoundCtx(last().args[1], caller, request);

  const range = { range: { offset: 1, length: 2 } };
  await ctx.files.get('a.txt', range);
  assert.equal(last().args[0], 'a.txt');
  assert.equal(last().args[2], range);
  assertBoundCtx(last().args[1], caller, request);

  await ctx.files.put('a.txt', body);
  assert.equal(last().args[0], 'a.txt');
  assert.equal(last().args[1], body);
  assert.deepEqual(last().args[2], {});
  assert.equal(last().args[4], undefined);
  assertBoundCtx(last().args[3], caller, request);

  const meta = { contentType: 'text/plain', custom: { a: 'b' } };
  const preconditions = { ifMatch: '"etag"' };
  await ctx.files.put('a.txt', body, meta, preconditions);
  assert.equal(last().args[0], 'a.txt');
  assert.equal(last().args[1], body);
  assert.equal(last().args[2], meta);
  assert.equal(last().args[4], preconditions);
  assertBoundCtx(last().args[3], caller, request);

  await ctx.files.delete('a.txt');
  assert.equal(last().args[0], 'a.txt');
  assertBoundCtx(last().args[1], caller, request);

  await ctx.files.move('a.txt', 'b.txt');
  assert.deepEqual(last().args.slice(0, 3), ['a.txt', 'b.txt', {}]);
  assertBoundCtx(last().args[3], caller, request);

  await ctx.files.move('a.txt', 'b.txt', { overwrite: true });
  assert.deepEqual(last().args.slice(0, 3), ['a.txt', 'b.txt', { overwrite: true }]);
  assertBoundCtx(last().args[3], caller, request);

  await ctx.files.list('dir/');
  assert.deepEqual(last().args.slice(0, 2), ['dir/', {}]);
  assertBoundCtx(last().args[2], caller, request);

  const listOpts = { cursor: 'c', limit: 10, includeHidden: true };
  await ctx.files.list('dir/', listOpts);
  assert.equal(last().args[0], 'dir/');
  assert.equal(last().args[1], listOpts);
  assertBoundCtx(last().args[2], caller, request);

  await ctx.files.movePrefix('from/', 'to/');
  assert.deepEqual(last().args.slice(0, 3), ['from/', 'to/', {}]);
  assertBoundCtx(last().args[3], caller, request);

  const batchOpts = { overwrite: true, limit: 5, cursor: 'x' };
  await ctx.files.movePrefix('from/', 'to/', batchOpts);
  assert.equal(last().args[2], batchOpts);
  assertBoundCtx(last().args[3], caller, request);

  await ctx.files.deleteKeys(['a', 'b']);
  assert.deepEqual(last().args[0], ['a', 'b']);
  assertBoundCtx(last().args[1], caller, request);

  await ctx.files.deletePrefix('dir/');
  assert.deepEqual(last().args.slice(0, 2), ['dir/', {}]);
  assertBoundCtx(last().args[2], caller, request);

  await ctx.files.deletePrefix('dir/', { limit: 3, cursor: 'z' });
  assert.deepEqual(last().args[1], { limit: 3, cursor: 'z' });
  assertBoundCtx(last().args[2], caller, request);
});

test('request scope: bound schema read methods enforce/filter anyTablePermission', async () => {
  const { ctx, calls, last } = makeScope(
    perms({ posts: ['read'], users: ['write'], '*': [] }, {}),
  );

  const posts = await ctx.schema.getTable('posts');
  assert.equal(posts.name, 'posts');
  assert.deepEqual(last().args, ['posts']);

  const countBefore = calls.length;
  await assert.rejects(
    () => ctx.schema.getTable('secret'),
    (err: unknown) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 403);
      assert.equal(err.code, 'FORBIDDEN');
      assert.equal(err.message, 'forbidden');
      return true;
    },
  );
  assert.equal(calls.length, countBefore, 'denied getTable must not call schema service');

  // Case-insensitive / wildcard permission semantics come from anyTablePermission.
  const postsCase = await ctx.schema.getTable('POSTS');
  assert.equal(postsCase.name, 'POSTS');

  assert.deepEqual(await ctx.schema.listTables(), ['posts', 'users']);
  assert.deepEqual(last().args, []);

  assert.deepEqual(
    (await ctx.schema.listAllSchemas({ includeSystem: true })).map((t) => t.name),
    ['users', 'posts'],
  );
  assert.deepEqual(last().args, [{ includeSystem: true }]);

  assert.deepEqual((await ctx.schema.listAllSchemas()).map((t) => t.name), ['users', 'posts']);
  assert.deepEqual(last().args, [undefined]);
});

test('request scope: bound schema DDL methods forward bound CallCtx', async () => {
  const { ctx, caller, request, last } = makeScope(perms());
  await ctx.rows.select('posts', { filter: null, select: null, sort: [], limit: 1, offset: 0 });
  // Capture the shared bound CallCtx from a rows call for comparison.
  const boundCtx = last().args[2];
  assertBoundCtx(boundCtx, caller, request);

  const spec = { name: 't', columns: [{ name: 'id', type: 'INTEGER' }] };
  const col = { name: 'title', type: 'TEXT' };
  const index = { name: 'idx', columns: ['title'] };

  await ctx.schema.createTable(spec);
  assert.equal(last().args[0], spec);
  assert.equal(last().args[1], boundCtx);

  await ctx.schema.dropTable('t');
  assert.deepEqual(last().args.slice(0, 1), ['t']);
  assert.equal(last().args[1], boundCtx);

  await ctx.schema.addColumn('t', col);
  assert.deepEqual(last().args.slice(0, 2), ['t', col]);
  assert.equal(last().args[2], boundCtx);

  await ctx.schema.dropColumn('t', 'title');
  assert.deepEqual(last().args.slice(0, 2), ['t', 'title']);
  assert.equal(last().args[2], boundCtx);

  await ctx.schema.createIndex('t', index);
  assert.deepEqual(last().args.slice(0, 2), ['t', index]);
  assert.equal(last().args[2], boundCtx);

  await ctx.schema.dropIndex('t', 'idx');
  assert.deepEqual(last().args.slice(0, 2), ['t', 'idx']);
  assert.equal(last().args[2], boundCtx);
});

test('request scope: require evaluates expressions and throws canonical 403/plain errors', () => {
  const { ctx } = makeScope(
    perms({ posts: ['read'], users: ['write'] }, { 'media/': ['read'] }),
  );

  ctx.require({ table: 'posts', action: 'read' });
  ctx.require({ table: 'users', action: 'write' });
  ctx.require({ folder: 'media/a.txt', action: 'read' });
  ctx.require({
    anyOf: [
      { table: 'posts', action: 'write' },
      { folder: 'media/a.txt', action: 'read' },
    ],
  });
  ctx.require({
    allOf: [
      { table: 'posts', action: 'read' },
      { folder: 'media/a.txt', action: 'read' },
    ],
  });

  assertForbidden(() => ctx.require({ table: 'posts', action: 'write' }));
  assertForbidden(() => ctx.require({ folder: 'media/a.txt', action: 'delete' }));
  assertForbidden(() =>
    ctx.require({
      anyOf: [
        { table: 'posts', action: 'delete' },
        { folder: 'other/', action: 'read' },
      ],
    }),
  );
  assertForbidden(() =>
    ctx.require({
      allOf: [
        { table: 'posts', action: 'read' },
        { table: 'posts', action: 'write' },
      ],
    }),
  );

  assert.throws(
    () => ctx.require({ table: 'posts' } as never),
    (err: unknown) => err instanceof Error && !(err instanceof HttpError),
  );
});
