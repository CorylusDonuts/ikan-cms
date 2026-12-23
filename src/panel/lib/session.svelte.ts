// Reactive auth session state for the panel (Svelte 5 runes).
import type { SessionInfo } from '../../types.ts';
import { ApiError, api, setUnauthorizedHandler } from './api.ts';
import { errorMessage } from './format.ts';
import { navigate, router } from './router.svelte.ts';

export type SessionStatus = 'loading' | 'ready' | 'error';

let session = $state<SessionInfo | null>(null);
let status = $state<SessionStatus>('loading');
let error = $state<string | null>(null);

const sessionListeners = new Set<(session: SessionInfo | null) => void>();

function assignSession(next: SessionInfo | null): void {
  if (Object.is(session, next)) return;
  session = next;
  for (const listener of [...sessionListeners]) {
    try {
      listener(next);
    } catch (err) {
      console.error('[panel session] subscriber failed', err);
    }
  }
}

/**
 * Subscribe to future session changes (refresh/login/logout/401). Does not call
 * immediately; returns an idempotent unsubscribe. Subscriber errors are isolated.
 */
export function subscribeSession(
  callback: (session: SessionInfo | null) => void,
): () => void {
  sessionListeners.add(callback);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    sessionListeners.delete(callback);
  };
}

export const sessionStore = {
  get session(): SessionInfo | null {
    return session;
  },
  get status(): SessionStatus {
    return status;
  },
  get error(): string | null {
    return error;
  },
};

function intendedPathForLogin(): string | null {
  const route = router.route;
  if (route.name === 'login' || route.name === 'root') return null;
  const href = router.href;
  const path = href.split('#')[0] ?? '';
  if (!path.startsWith('/') || path === '/' || path === '/login') return null;
  return path;
}

export function onUnauthorized(_error: ApiError): void {
  assignSession(null);
  status = 'ready';
  error = null;
  const next = intendedPathForLogin();
  const target = next !== null ? `/login?next=${encodeURIComponent(next)}` : '/login';
  if (router.route.name !== 'login') {
    navigate(target, { replace: true });
  }
}

setUnauthorizedHandler(onUnauthorized);

/** Fetch the current session from `/auth/me`. 401 -> null; other errors throw. */
export async function refreshSession(): Promise<SessionInfo | null> {
  try {
    const info = await api.me();
    assignSession(info);
    status = 'ready';
    error = null;
    return info;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      assignSession(null);
      status = 'ready';
      error = null;
      return null;
    }
    throw err;
  }
}

/** Boot the panel: load `/auth/me`; network/other errors set status "error". */
export async function boot(): Promise<void> {
  status = 'loading';
  error = null;
  try {
    await refreshSession();
  } catch (err) {
    assignSession(null);
    status = 'error';
    error = errorMessage(err);
  }
}

/** Log in with username-or-email + password; throws ApiError on failure. */
export async function login(identifier: string, password: string): Promise<SessionInfo> {
  const info = await api.login(identifier, password);
  assignSession(info);
  status = 'ready';
  error = null;
  return info;
}

/** Log out and navigate to /login. The local session is cleared even on network error. */
export async function logout(): Promise<void> {
  try {
    await api.logout();
  } catch {
    // Local session still cleared; the server cookie will expire eventually.
  }
  assignSession(null);
  status = 'ready';
  error = null;
  navigate('/login', { replace: true });
}

/** Change the signed-in user's password via POST /auth/password; throws ApiError. */
export async function changePassword(
  currentPassword: string,
  newPassword: string,
): Promise<void> {
  await api.changePassword(currentPassword, newPassword);
}
