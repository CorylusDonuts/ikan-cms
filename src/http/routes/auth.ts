// Auth routes: /auth/login, /auth/logout, /auth/me, /auth/password. See PLAN.md §4.10.

import { HttpError } from '../../errors.ts';
import type { AuthSystem } from '../../auth/system.ts';
import { runHookEvent } from '../../core/hooks.ts';
import type { HookRegistry } from '../../core/hooks.ts';
import { SESSION_COOKIE, clearCookie, serializeCookie, signSession } from '../../auth/session.ts';
import type { RouteDef } from '../router.ts';
import { json, noContent } from '../response.ts';
import { coerceBody } from '../query.ts';

function validation(message: string): HttpError {
  return new HttpError(400, 'VALIDATION', message);
}

async function parseJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw validation('invalid JSON body');
  }
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw validation(`${field} must be a non-empty string`);
  }
  return value;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw validation(`${field} must be a string`);
  }
  return value;
}

export function createAuthRoutes(deps: {
  auth: AuthSystem;
  secret: string;
  sessionTtlSec: number;
  basePath: string;
  hooks?: HookRegistry;
}): RouteDef[] {
  const { auth, secret, sessionTtlSec, basePath, hooks } = deps;
  const cookiePath = basePath === '/' ? '/' : basePath;

  const login: RouteDef = {
    method: 'POST',
    segments: ['auth', 'login'],
    handler: async (ctx) => {
      const body = coerceBody(await parseJson(ctx.request));
      const identifier = requireNonEmptyString(body.identifier, 'identifier');
      const password = requireNonEmptyString(body.password, 'password');

      const result = await auth.login(identifier, password, {
        caller: ctx.caller,
        ...(ctx.request !== undefined ? { request: ctx.request } : {}),
      });

      const access = await auth.accessFor(result.role);
      const token = await signSession(
        { u: result.user.username, r: result.role },
        secret,
        sessionTtlSec,
      );
      const secure = ctx.url.protocol === 'https:';
      const cookie = serializeCookie(SESSION_COOKIE, token, {
        path: cookiePath,
        maxAge: sessionTtlSec,
        secure,
      });

      const response = json(
        {
          username: result.user.username,
          role: result.role,
          panel: access.panel === true,
          permissions: access.permissions,
        },
        200,
      );
      response.headers.set('set-cookie', cookie);
      return response;
    },
  };

  const logout: RouteDef = {
    method: 'POST',
    segments: ['auth', 'logout'],
    handler: async (ctx) => {
      await runHookEvent(
        hooks,
        undefined,
        'auth.logout',
        {
          caller: ctx.caller,
          ...(ctx.request !== undefined ? { request: ctx.request } : {}),
        },
        {},
        async () => {},
      );
      const secure = ctx.url.protocol === 'https:';
      return noContent({
        'set-cookie': clearCookie(SESSION_COOKIE, cookiePath, { secure }),
      });
    },
  };

  const me: RouteDef = {
    method: 'GET',
    segments: ['auth', 'me'],
    handler: (ctx) => {
      if (ctx.caller.username === null) {
        throw new HttpError(401, 'UNAUTHENTICATED', 'Authentication required');
      }
      return json({
        username: ctx.caller.username,
        role: ctx.caller.role,
        panel: ctx.caller.panel === true,
        permissions: ctx.caller.permissions,
      });
    },
  };

  const password: RouteDef = {
    method: 'POST',
    segments: ['auth', 'password'],
    handler: async (ctx) => {
      if (ctx.caller.username === null) {
        throw new HttpError(401, 'UNAUTHENTICATED', 'Authentication required');
      }

      const body = coerceBody(await parseJson(ctx.request));
      const currentPassword = requireString(body.currentPassword, 'currentPassword');
      const newPassword = requireString(body.newPassword, 'newPassword');

      await auth.changePassword(ctx.caller.username, currentPassword, newPassword, {
        caller: ctx.caller,
        ...(ctx.request !== undefined ? { request: ctx.request } : {}),
      });
      return noContent();
    },
  };

  return [login, logout, me, password];
}
