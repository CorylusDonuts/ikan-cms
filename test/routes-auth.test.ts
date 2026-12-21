import test from 'node:test';
import assert from 'node:assert/strict';

import { makeDb, makeCaller, fullPermissions } from './helpers/index.ts';
import { createVersionRegistry } from '../src/core/versions.ts';
import { createAuthSystem } from '../src/auth/system.ts';
import { hashPassword } from '../src/auth/password.ts';
import type { AuthSystem } from '../src/auth/system.ts';
import { anonymousCaller } from '../src/auth/caller.ts';
import { SESSION_COOKIE, clearCookie, verifySession } from '../src/auth/session.ts';
import { HttpError } from '../src/errors.ts';
import type { Caller, Hook } from '../src/types.ts';
import type { RequestContext, RouteDef } from '../src/http/router.ts';
import { createAuthRoutes } from '../src/http/routes/auth.ts';
import { createHookRegistry } from '../src/core/hooks.ts';
import { createSystemHooks } from '../src/auth/system-hooks.ts';

const SECRET = 'test-secret-0123456789abcdef';
const SEED = { username: 'root', password: 'password123' };

function findRoute(routes: RouteDef[], method: string, path: string): RouteDef {
  const found = routes.find((r) => r.method === method && r.segments.join('/') === path);
  assert.ok(found, `route ${method} ${path} should exist`);
  return found;
}

function makeCtx(
  route: RouteDef,
  opts: {
    url?: string;
    method?: string;
    body?: string;
    headers?: Record<string, string>;
    caller?: Caller;
  } = {},
): RequestContext {
  const urlStr = opts.url ?? 'http://localhost/auth/login';
  const method = opts.method ?? route.method;
  const init: RequestInit = { method };
  if (opts.body !== undefined) init.body = opts.body;
  if (opts.headers !== undefined) init.headers = opts.headers;
  const request = new Request(urlStr, init);
  const url = new URL(urlStr);
  return {
    request,
    url,
    params: {},
    query: new URLSearchParams(url.search),
    caller: opts.caller ?? anonymousCaller(),
  };
}

function jsonCtx(
  route: RouteDef,
  payload: unknown,
  opts: {
    url?: string;
    headers?: Record<string, string>;
    caller?: Caller;
  } = {},
): RequestContext {
  return makeCtx(route, {
    ...opts,
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) },
  });
}

function loginCtx(
  routes: RouteDef[],
  body: unknown,
  opts: { url?: string; caller?: Caller } = {},
): RequestContext {
  return jsonCtx(findRoute(routes, 'POST', 'auth/login'), body, opts);
}

async function setup(
  opts: { basePath?: string; sessionTtlSec?: number; hooks?: Hook[] } = {},
): Promise<{ sql: ReturnType<typeof makeDb>; auth: AuthSystem; routes: RouteDef[]; secret: string }> {
  const sql = makeDb();
  const versions = createVersionRegistry();
  const hooks = createHookRegistry({
    system: createSystemHooks({ sql, adminRole: 'admin' }),
    user: opts.hooks ?? [],
  });
  const auth = createAuthSystem({
    sql,
    versions,
    adminRole: 'admin',
    seedAdminUser: SEED,
    hooks,
  });
  await auth.migrate();
  const routes = createAuthRoutes({
    auth,
    secret: SECRET,
    sessionTtlSec: opts.sessionTtlSec ?? 14400,
    basePath: opts.basePath ?? '/admin',
    hooks,
  });
  return { sql, auth, routes, secret: SECRET };
}

function userCaller(
  username: string,
  role = 'admin',
  opts: { panel?: boolean; permissions?: Caller['permissions'] } = {},
): Caller {
  return {
    username,
    role,
    system: false,
    panel: opts.panel === true,
    permissions: opts.permissions ?? { tables: {}, folders: {} },
  };
}

function cookieParts(res: Response): string[] {
  const header = res.headers.get('set-cookie');
  assert.ok(header !== null, 'expected set-cookie header');
  return header.split(';').map((p) => p.trim());
}

function cookieToken(res: Response): string {
  const header = res.headers.get('set-cookie');
  assert.ok(header !== null, 'expected set-cookie header');
  const first = header.split(';')[0]!;
  assert.ok(first.startsWith(`${SESSION_COOKIE}=`), 'expected cms_session cookie');
  return first.slice(SESSION_COOKIE.length + 1);
}

async function expectHttpError(
  fn: () => Promise<Response> | Response,
  status: number,
  code: string,
): Promise<HttpError> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof HttpError, `expected HttpError, got ${String(caught)}`);
  assert.equal(caught.status, status);
  assert.equal(caught.code, code);
  return caught;
}

test('login success returns user/role data and sets a session cookie (http, /admin)', async () => {
  const { routes } = await setup();
  const res = await findRoute(routes, 'POST', 'auth/login').handler(
    loginCtx(routes, { identifier: 'root', password: SEED.password }),
  );

  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
  assert.deepEqual(await res.json(), {
    data: {
      username: 'root',
      role: 'admin',
      panel: true,
      permissions: fullPermissions(),
    },
  });

  const parts = cookieParts(res);
  assert.ok(parts[0]!.startsWith(`${SESSION_COOKIE}=`) && parts[0]!.length > SESSION_COOKIE.length + 1);
  assert.ok(parts.includes('HttpOnly'));
  assert.ok(parts.includes('SameSite=Lax'));
  assert.ok(parts.includes('Path=/admin'));
  assert.ok(parts.includes('Max-Age=14400'));
  assert.ok(!parts.includes('Secure'), 'http request should not set Secure');

  const payload = await verifySession(cookieToken(res), SECRET);
  assert.notEqual(payload, null);
  assert.equal(payload!.u, 'root');
  assert.equal(payload!.r, 'admin');
  assert.ok(payload!.exp > Math.floor(Date.now() / 1000));
});

test('login sets Secure only for https requests and uses custom sessionTtlSec', async () => {
  const { routes } = await setup({ sessionTtlSec: 600 });

  const httpsRes = await findRoute(routes, 'POST', 'auth/login').handler(
    loginCtx(routes, { identifier: 'root', password: SEED.password }, { url: 'https://localhost/auth/login' }),
  );
  assert.equal(httpsRes.status, 200);
  const httpsParts = cookieParts(httpsRes);
  assert.ok(httpsParts.includes('Secure'));
  assert.ok(httpsParts.includes('Max-Age=600'));

  const httpRes = await findRoute(routes, 'POST', 'auth/login').handler(
    loginCtx(routes, { identifier: 'root', password: SEED.password }, { url: 'http://localhost/auth/login' }),
  );
  const httpParts = cookieParts(httpRes);
  assert.ok(!httpParts.includes('Secure'));
  assert.ok(httpParts.includes('Max-Age=600'));
});

test('login cookie Path is "/" when basePath is "/"', async () => {
  const { routes } = await setup({ basePath: '/' });
  const res = await findRoute(routes, 'POST', 'auth/login').handler(
    loginCtx(routes, { identifier: 'root', password: SEED.password }),
  );
  assert.equal(res.status, 200);
  const parts = cookieParts(res);
  assert.ok(parts.includes('Path=/'));
});

test('login accepts email identifier and preserves role/user in cookie', async () => {
  const { sql, routes } = await setup();
  await sql.run('UPDATE _cms_users SET email = ? WHERE username = ?', ['root@example.com', 'root']);

  const res = await findRoute(routes, 'POST', 'auth/login').handler(
    loginCtx(routes, { identifier: 'root@example.com', password: SEED.password }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    data: {
      username: 'root',
      role: 'admin',
      panel: true,
      permissions: fullPermissions(),
    },
  });
  const payload = await verifySession(cookieToken(res), SECRET);
  assert.equal(payload?.u, 'root');
  assert.equal(payload?.r, 'admin');
});

test('login with wrong password returns 401 UNAUTHENTICATED', async () => {
  const { routes } = await setup();
  await expectHttpError(
    () =>
      findRoute(routes, 'POST', 'auth/login').handler(
        loginCtx(routes, { identifier: 'root', password: 'wrong-password' }),
      ),
    401,
    'UNAUTHENTICATED',
  );
});

test('login with unknown user returns 401 UNAUTHENTICATED', async () => {
  const { routes } = await setup();
  await expectHttpError(
    () =>
      findRoute(routes, 'POST', 'auth/login').handler(
        loginCtx(routes, { identifier: 'nobody', password: SEED.password }),
      ),
    401,
    'UNAUTHENTICATED',
  );
});

test('login validates body: missing/empty/non-string fields, invalid JSON, non-object body', async () => {
  const { routes } = await setup();
  const handler = findRoute(routes, 'POST', 'auth/login').handler;

  await expectHttpError(() => handler(loginCtx(routes, { password: 'x' })), 400, 'VALIDATION');
  await expectHttpError(() => handler(loginCtx(routes, { identifier: 'root' })), 400, 'VALIDATION');
  await expectHttpError(
    () => handler(loginCtx(routes, { identifier: '', password: 'x' })),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    () => handler(loginCtx(routes, { identifier: 'root', password: '' })),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    () => handler(loginCtx(routes, { identifier: 123, password: 'x' })),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    () => handler(loginCtx(routes, { identifier: 'root', password: 123 })),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    () => handler(makeCtx(findRoute(routes, 'POST', 'auth/login'), { method: 'POST', body: '{not json' })),
    400,
    'VALIDATION',
  );
  await expectHttpError(() => handler(loginCtx(routes, [1, 2, 3])), 400, 'VALIDATION');
  await expectHttpError(
    () => handler(makeCtx(findRoute(routes, 'POST', 'auth/login'), { method: 'POST' })),
    400,
    'VALIDATION',
  );
});

test('login route dispatches auth.login hooks with caller/request metadata and no password exposure', async () => {
  const caller = userCaller('visitor', '');
  const seen: Array<{
    request: Request | undefined;
    caller: Caller | undefined;
    inputKeys: string[];
    identifier: string;
    ctxKeys: string[];
  }> = [];
  const hooks: Hook[] = [
    {
      event: 'auth.login',
      before: (ctx) => {
        seen.push({
          request: ctx.request,
          caller: ctx.caller,
          inputKeys: Object.keys(ctx.input).sort(),
          identifier: ctx.input.identifier,
          ctxKeys: Object.keys(ctx).sort(),
        });
      },
    },
  ];
  const { routes } = await setup({ hooks });
  const route = findRoute(routes, 'POST', 'auth/login');
  const res = await route.handler(
    loginCtx(routes, { identifier: 'root', password: SEED.password }, { caller }),
  );
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.caller, caller);
  assert.equal(seen[0]!.request?.url, 'http://localhost/auth/login');
  assert.deepEqual(seen[0]!.inputKeys, ['identifier']);
  assert.equal(seen[0]!.identifier, 'root');
  assert.equal(seen[0]!.ctxKeys.some((key) => /password/i.test(key)), false);
});

test('auth.login after hook role override is reflected in response, panel/access snapshot, and signed cookie payload', async () => {
  const hooks: Hook[] = [
    {
      event: 'auth.login',
      after: (ctx) => {
        ctx.result.role = 'editor';
      },
    },
  ];
  const { sql, routes } = await setup({ hooks });
  await sql.run(
    'INSERT INTO _cms_roles (name, panel_access, table_permissions, folder_permissions) VALUES (?, ?, ?, ?)',
    [
      'editor',
      1,
      JSON.stringify({ posts: ['read'], media: ['read'] }),
      JSON.stringify({ 'media/': ['read'] }),
    ],
  );

  const res = await findRoute(routes, 'POST', 'auth/login').handler(
    loginCtx(routes, { identifier: 'root', password: SEED.password }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    data: {
      username: 'root',
      role: 'editor',
      panel: true,
      permissions: {
        tables: { posts: ['read'], media: ['read'] },
        folders: { 'media/': ['read'] },
      },
    },
  });

  const payload = await verifySession(cookieToken(res), SECRET);
  assert.equal(payload?.u, 'root');
  assert.equal(payload?.r, 'editor');
});

test('login response snapshots panel=false and role permissions for a role without panel access', async () => {
  const { sql, routes } = await setup();
  await sql.run(
    'INSERT INTO _cms_users (username, email, password_hash, role) VALUES (?, ?, ?, ?)',
    ['reader', null, await hashPassword(SEED.password), 'reader'],
  );
  await sql.run(
    'INSERT INTO _cms_roles (name, panel_access, table_permissions, folder_permissions) VALUES (?, ?, ?, ?)',
    ['reader', 0, JSON.stringify({ posts: ['read'] }), null],
  );
  const res = await findRoute(routes, 'POST', 'auth/login').handler(
    loginCtx(routes, { identifier: 'reader', password: SEED.password }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    data: {
      username: 'reader',
      role: 'reader',
      panel: false,
      permissions: { tables: { posts: ['read'] }, folders: {} },
    },
  });
});

test('auth.login after hook error propagates (unknown role override -> VALIDATION 400)', async () => {
  const hooks: Hook[] = [
    {
      event: 'auth.login',
      after: (ctx) => {
        ctx.result.role = 'does-not-exist';
      },
    },
  ];
  const { routes } = await setup({ hooks });
  await expectHttpError(
    () =>
      findRoute(routes, 'POST', 'auth/login').handler(
        loginCtx(routes, { identifier: 'root', password: SEED.password }),
      ),
    400,
    'VALIDATION',
  );
});

test('logout returns 204 and clears the session cookie with Path=basePath (http, no Secure)', async () => {
  const { routes } = await setup();
  const res = await findRoute(routes, 'POST', 'auth/logout').handler(
    makeCtx(findRoute(routes, 'POST', 'auth/logout'), { method: 'POST' }),
  );
  assert.equal(res.status, 204);
  assert.equal(await res.text(), '');
  const header = res.headers.get('set-cookie');
  assert.equal(header, clearCookie(SESSION_COOKIE, '/admin', { secure: false }));
  const parts = cookieParts(res);
  assert.ok(parts[0]!.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(parts.includes('Path=/admin'));
  assert.ok(parts.includes('Max-Age=0'));
  assert.ok(!parts.includes('Secure'), 'http logout should not include Secure');
});

test('logout route dispatches auth.logout before/after hooks with caller and request', async () => {
  const caller = userCaller('root', 'admin');
  const seen: Array<{
    phase: 'before' | 'after';
    caller: Caller;
    request: Request | undefined;
    inputKeys: string[];
  }> = [];
  const hooks: Hook[] = [
    {
      event: 'auth.logout',
      before: (ctx) => {
        seen.push({
          phase: 'before',
          caller: ctx.caller,
          request: ctx.request,
          inputKeys: Object.keys(ctx.input),
        });
      },
      after: (ctx) => {
        seen.push({
          phase: 'after',
          caller: ctx.caller,
          request: ctx.request,
          inputKeys: Object.keys(ctx.input),
        });
      },
    },
  ];
  const { routes } = await setup({ hooks });
  const route = findRoute(routes, 'POST', 'auth/logout');
  const res = await route.handler(
    makeCtx(route, { method: 'POST', url: 'http://localhost/auth/logout', caller }),
  );
  assert.equal(res.status, 204);
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.phase, 'before');
  assert.equal(seen[1]!.phase, 'after');
  for (const entry of seen) {
    assert.equal(entry.caller, caller);
    assert.equal(entry.request?.url, 'http://localhost/auth/logout');
    assert.deepEqual(entry.inputKeys, []);
  }
});

test('logout route auth.logout before hook can deny without clearing the cookie', async () => {
  const hooks: Hook[] = [
    {
      event: 'auth.logout',
      before: () => {
        throw new HttpError(403, 'FORBIDDEN', 'logout denied');
      },
    },
  ];
  const { routes } = await setup({ hooks });
  const route = findRoute(routes, 'POST', 'auth/logout');
  await expectHttpError(
    () => route.handler(makeCtx(route, { method: 'POST', url: 'http://localhost/auth/logout' })),
    403,
    'FORBIDDEN',
  );
});

test('logout over https includes Secure to match login', async () => {
  const { routes } = await setup();
  const route = findRoute(routes, 'POST', 'auth/logout');
  const res = await route.handler(
    makeCtx(route, { method: 'POST', url: 'https://localhost/auth/logout' }),
  );
  assert.equal(res.status, 204);
  assert.equal(
    res.headers.get('set-cookie'),
    clearCookie(SESSION_COOKIE, '/admin', { secure: true }),
  );
  const parts = cookieParts(res);
  assert.ok(parts.includes('Path=/admin'));
  assert.ok(parts.includes('Max-Age=0'));
  assert.ok(parts.includes('Secure'));
});

test('logout uses cookie path "/" when basePath is "/"', async () => {
  const { routes } = await setup({ basePath: '/' });
  const res = await findRoute(routes, 'POST', 'auth/logout').handler(
    makeCtx(findRoute(routes, 'POST', 'auth/logout'), { method: 'POST' }),
  );
  assert.equal(res.status, 204);
  assert.equal(
    res.headers.get('set-cookie'),
    clearCookie(SESSION_COOKIE, '/', { secure: false }),
  );
  assert.ok(cookieParts(res).includes('Path=/'));
  assert.ok(!cookieParts(res).includes('Secure'));
});

test('me returns 401 for anonymous and system callers (username null)', async () => {
  const { routes } = await setup();
  const route = findRoute(routes, 'GET', 'auth/me');

  await expectHttpError(
    () => route.handler(makeCtx(route, { url: 'http://localhost/auth/me', caller: anonymousCaller() })),
    401,
    'UNAUTHENTICATED',
  );
  await expectHttpError(
    () => route.handler(makeCtx(route, { url: 'http://localhost/auth/me', caller: makeCaller('admin') })),
    401,
    'UNAUTHENTICATED',
  );
});

test('me returns the authenticated caller snapshot {username, role, panel, permissions}', async () => {
  const { routes } = await setup();
  const route = findRoute(routes, 'GET', 'auth/me');
  const res = await route.handler(
    makeCtx(route, {
      url: 'http://localhost/auth/me',
      caller: userCaller('root', 'admin', {
        panel: true,
        permissions: fullPermissions(),
      }),
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    data: {
      username: 'root',
      role: 'admin',
      panel: true,
      permissions: fullPermissions(),
    },
  });
});

test('me returns the caller snapshot for a non-admin role and treats absent panel as false', async () => {
  const { routes } = await setup();
  const route = findRoute(routes, 'GET', 'auth/me');
  const viewerPerms: Caller['permissions'] = { tables: { posts: ['read'] }, folders: {} };
  const res = await route.handler(
    makeCtx(route, {
      url: 'http://localhost/auth/me',
      caller: userCaller('alice', 'viewer', { panel: false, permissions: viewerPerms }),
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    data: {
      username: 'alice',
      role: 'viewer',
      panel: false,
      permissions: viewerPerms,
    },
  });

  const legacyCaller: Caller = {
    username: 'legacy',
    role: 'admin',
    system: false,
    permissions: viewerPerms,
  };
  const legacyRes = await route.handler(
    makeCtx(route, { url: 'http://localhost/auth/me', caller: legacyCaller }),
  );
  assert.equal(legacyRes.status, 200);
  assert.deepEqual(await legacyRes.json(), {
    data: {
      username: 'legacy',
      role: 'admin',
      panel: false,
      permissions: viewerPerms,
    },
  });
});

test('password returns 401 for anonymous and system callers before parsing body', async () => {
  const { routes } = await setup();
  const route = findRoute(routes, 'POST', 'auth/password');
  const opts = { url: 'http://localhost/auth/password' };

  await expectHttpError(
    () =>
      route.handler(
        jsonCtx(route, { currentPassword: SEED.password, newPassword: 'newpassword123' }, {
          ...opts,
          caller: anonymousCaller(),
        }),
      ),
    401,
    'UNAUTHENTICATED',
  );
  await expectHttpError(
    () =>
      route.handler(
        jsonCtx(route, { currentPassword: SEED.password, newPassword: 'newpassword123' }, {
          ...opts,
          caller: makeCaller('admin'),
        }),
      ),
    401,
    'UNAUTHENTICATED',
  );
  // Malformed body still yields 401 for unauthenticated callers.
  await expectHttpError(
    () =>
      route.handler(
        makeCtx(route, {
          method: 'POST',
          body: '{bad',
          url: 'http://localhost/auth/password',
          caller: anonymousCaller(),
        }),
      ),
    401,
    'UNAUTHENTICATED',
  );
});

test('password validates body for authenticated caller', async () => {
  const { routes } = await setup();
  const route = findRoute(routes, 'POST', 'auth/password');
  const caller = userCaller('root', 'admin');

  await expectHttpError(
    () => route.handler(jsonCtx(route, { currentPassword: SEED.password }, { caller })),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    () => route.handler(jsonCtx(route, { newPassword: 'newpassword123' }, { caller })),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    () => route.handler(jsonCtx(route, { currentPassword: 123, newPassword: 'newpassword123' }, { caller })),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    () => route.handler(jsonCtx(route, { currentPassword: SEED.password, newPassword: 123 }, { caller })),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    () => route.handler(jsonCtx(route, [1, 2], { caller })),
    400,
    'VALIDATION',
  );
  await expectHttpError(
    () =>
      route.handler(
        makeCtx(route, { method: 'POST', body: '{bad json', caller }),
      ),
    400,
    'VALIDATION',
  );
});

test('password wrong currentPassword returns 403 FORBIDDEN', async () => {
  const { routes } = await setup();
  const route = findRoute(routes, 'POST', 'auth/password');
  await expectHttpError(
    () =>
      route.handler(
        jsonCtx(
          route,
          { currentPassword: 'wrong-password', newPassword: 'newpassword123' },
          { caller: userCaller('root', 'admin') },
        ),
      ),
    403,
    'FORBIDDEN',
  );
});

test('password too-short newPassword returns 400 VALIDATION', async () => {
  const { routes } = await setup();
  const route = findRoute(routes, 'POST', 'auth/password');
  await expectHttpError(
    () =>
      route.handler(
        jsonCtx(
          route,
          { currentPassword: SEED.password, newPassword: 'short' },
          { caller: userCaller('root', 'admin') },
        ),
      ),
    400,
    'VALIDATION',
  );
});

test('password success returns 204 and swaps the credential used for login', async () => {
  const { routes } = await setup();
  const passwordRoute = findRoute(routes, 'POST', 'auth/password');
  const loginRoute = findRoute(routes, 'POST', 'auth/login');
  const newPassword = 'newpassword123';

  const res = await passwordRoute.handler(
    jsonCtx(
      passwordRoute,
      { currentPassword: SEED.password, newPassword },
      { caller: userCaller('root', 'admin') },
    ),
  );
  assert.equal(res.status, 204);
  assert.equal(await res.text(), '');

  // Old password no longer works.
  await expectHttpError(
    () => loginRoute.handler(loginCtx(routes, { identifier: 'root', password: SEED.password })),
    401,
    'UNAUTHENTICATED',
  );

  // New password works and issues a valid cookie.
  const loginRes = await loginRoute.handler(
    loginCtx(routes, { identifier: 'root', password: newPassword }),
  );
  assert.equal(loginRes.status, 200);
  assert.deepEqual(await loginRes.json(), {
    data: {
      username: 'root',
      role: 'admin',
      panel: true,
      permissions: fullPermissions(),
    },
  });
  const payload = await verifySession(cookieToken(loginRes), SECRET);
  assert.equal(payload?.u, 'root');
  assert.equal(payload?.r, 'admin');
});

test('password route dispatches auth.password hooks with caller/request and no secret exposure', async () => {
  const caller = userCaller('root', 'admin');
  const seen: Array<{
    phase: 'before' | 'after';
    caller: Caller | undefined;
    request: Request | undefined;
    inputKeys: string[];
    username: string;
    newPassword: string;
    ctxKeys: string[];
  }> = [];
  const hooks: Hook[] = [
    {
      event: 'auth.password',
      before: (ctx) => {
        seen.push({
          phase: 'before',
          caller: ctx.caller,
          request: ctx.request,
          inputKeys: Object.keys(ctx.input).sort(),
          username: ctx.input.username,
          newPassword: ctx.input.newPassword,
          ctxKeys: Object.keys(ctx).sort(),
        });
      },
      after: (ctx) => {
        seen.push({
          phase: 'after',
          caller: ctx.caller,
          request: ctx.request,
          inputKeys: Object.keys(ctx.input).sort(),
          username: ctx.input.username,
          newPassword: ctx.input.newPassword,
          ctxKeys: Object.keys(ctx).sort(),
        });
      },
    },
  ];
  const { routes } = await setup({ hooks });
  const route = findRoute(routes, 'POST', 'auth/password');
  const res = await route.handler(
    jsonCtx(
      route,
      { currentPassword: SEED.password, newPassword: 'newpassword123' },
      { url: 'http://localhost/auth/password', caller },
    ),
  );
  assert.equal(res.status, 204);
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.phase, 'before');
  assert.equal(seen[1]!.phase, 'after');
  for (const entry of seen) {
    assert.equal(entry.caller, caller);
    assert.equal(entry.request?.url, 'http://localhost/auth/password');
    assert.deepEqual(entry.inputKeys, ['newPassword', 'username']);
    assert.equal(entry.username, 'root');
    assert.equal(entry.newPassword, 'newpassword123');
    assert.equal(entry.ctxKeys.some((key) => /password/i.test(key)), false);
  }
});

test('createAuthRoutes returns exactly the 4 /auth routes with expected methods', async () => {
  const { routes } = await setup();
  const summary = routes
    .map((r) => `${r.method} /${r.segments.join('/')}`)
    .sort();
  assert.deepEqual(summary, [
    'GET /auth/me',
    'POST /auth/login',
    'POST /auth/logout',
    'POST /auth/password',
  ]);
});
