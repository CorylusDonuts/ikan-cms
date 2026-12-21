// Caller construction and request resolution. See HOOKS_PLAN.md §3.4.

import type { Caller, HookEventInput, RoleAccess, RolePermissions } from '../types.ts';
import type { AuthSystem } from './system.ts';
import { SESSION_COOKIE, parseCookies, verifySession } from './session.ts';
import { runHookEvent } from '../core/hooks.ts';
import type { HookRegistry } from '../core/hooks.ts';

export const PUBLIC_ROLE = '';

function emptyPermissions(): RolePermissions {
  return { tables: {}, folders: {} };
}

export function anonymousCaller(permissions?: RolePermissions): Caller {
  return {
    username: null,
    role: PUBLIC_ROLE,
    system: false,
    panel: false,
    permissions: permissions ?? emptyPermissions(),
  };
}

export function adminCaller(adminRole: string, access: RoleAccess): Caller {
  return {
    username: null,
    role: adminRole,
    system: true,
    panel: access.panel === true,
    permissions: access.permissions,
  };
}

export function roleCaller(role: string, access: RoleAccess): Caller {
  return {
    username: null,
    role,
    system: true,
    panel: access.panel === true,
    permissions: access.permissions,
  };
}

async function anonymousFromAuth(auth: AuthSystem): Promise<Caller> {
  const access = await auth.accessFor(PUBLIC_ROLE);
  return anonymousCaller(access.permissions);
}

export async function resolveCaller(
  req: Request,
  deps: { auth: AuthSystem; hooks?: HookRegistry; secret: string },
): Promise<Caller> {
  const { auth, hooks, secret } = deps;
  const input: HookEventInput<'auth.authenticate'> = {};

  const resolved = await runHookEvent(
    hooks,
    undefined,
    'auth.authenticate',
    { request: req },
    input,
    async (finalInput) => {
      if (finalInput.caller !== undefined) return finalInput.caller;

      const cookies = parseCookies(req.headers.get('cookie'));
      const token = cookies[SESSION_COOKIE];
      if (typeof token !== 'string' || token.length === 0) return null;

      const payload = await verifySession(token, secret);
      if (payload === null) return null;

      const access = await auth.accessFor(payload.r);
      return {
        username: payload.u,
        role: payload.r,
        system: false,
        panel: access.panel === true,
        permissions: access.permissions,
      };
    },
  );

  if (resolved === null) return anonymousFromAuth(auth);
  return resolved;
}
