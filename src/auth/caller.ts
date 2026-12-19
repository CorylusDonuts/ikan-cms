// Caller construction and request resolution. See PLAN.md §4.7.

import type { Caller, Hooks, RoleAccess, RolePermissions } from '../types.ts';
import type { AuthSystem } from './system.ts';
import { SESSION_COOKIE, parseCookies, verifySession } from './session.ts';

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
  deps: { auth: AuthSystem; hooks?: Hooks; secret: string },
): Promise<Caller> {
  const { auth, hooks, secret } = deps;

  if (hooks?.authenticate !== undefined) {
    const caller = await hooks.authenticate(req);
    if (caller !== null && caller !== undefined) return caller;
    return anonymousFromAuth(auth);
  }

  const cookies = parseCookies(req.headers.get('cookie'));
  const token = cookies[SESSION_COOKIE];
  if (typeof token !== 'string' || token.length === 0) {
    return anonymousFromAuth(auth);
  }

  const payload = await verifySession(token, secret);
  if (payload === null) {
    return anonymousFromAuth(auth);
  }

  const access = await auth.accessFor(payload.r);
  return {
    username: payload.u,
    role: payload.r,
    system: false,
    panel: access.panel === true,
    permissions: access.permissions,
  };
}
