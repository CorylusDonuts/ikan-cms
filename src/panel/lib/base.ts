// Runtime base-path helpers shared by the panel router, API client, and UI.
//
// The server substitutes `__CMS_BASE_PATH_JSON__` in index.html with the configured
// base path (e.g. "/admin", "/", "/foo/bar"). The inline bootstrap script assigns it
// to `window.__CMS_BASE__` before the panel bundle loads.

export function normalizeBase(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || !raw.startsWith('/')) {
    return '/';
  }
  if (raw === '/') return '/';
  const stripped = raw.replace(/\/+$/, '');
  return stripped === '' ? '/' : stripped;
}

interface BaseGlobal {
  __CMS_BASE__?: unknown;
  window?: { __CMS_BASE__?: unknown };
}

function rawGlobalBase(): unknown {
  const g = globalThis as unknown as BaseGlobal;
  if (typeof g.window === 'object' && g.window !== null) {
    return g.window.__CMS_BASE__;
  }
  return g.__CMS_BASE__;
}

/** Normalized runtime base path without a trailing slash (except root "/"). */
export function basePath(): string {
  return normalizeBase(rawGlobalBase());
}

/**
 * Remove the configured base path from a browser pathname, returning a panel
 * sub-path that always starts with "/". Paths outside the base are returned
 * unchanged (with a leading slash) so callers can detect mismatches.
 */
export function stripBase(pathname: string, base: string = basePath()): string {
  const b = normalizeBase(base);
  let p = pathname === '' ? '/' : pathname;
  if (!p.startsWith('/')) p = `/${p}`;
  if (b === '/') return p;
  if (p === b) return '/';
  if (p.startsWith(`${b}/`)) return p.slice(b.length);
  return p;
}

/**
 * Build a browser URL for an internal panel path under `base`.
 * `panelUrl('/admin', '/tables')` -> "/admin/tables";
 * `panelUrl('/', '/tables')` -> "/tables".
 */
export function panelUrl(base: string, path: string): string {
  const b = normalizeBase(base);
  let p = path === '' ? '/' : path;
  if (!p.startsWith('/')) p = `/${p}`;
  if (b === '/') return p;
  if (p === '/') return b;
  return `${b}${p}`;
}

/**
 * Build an API URL for an endpoint path (e.g. "/auth/me") under `base`.
 * `apiUrl('/auth/me', '/admin')` -> "/admin/api/auth/me";
 * `apiUrl('/auth/me', '/')` -> "/api/auth/me".
 */
export function apiUrl(path: string, base: string = basePath()): string {
  const b = normalizeBase(base);
  let p = path === '' ? '/' : path;
  if (!p.startsWith('/')) p = `/${p}`;
  const prefix = b === '/' ? '' : b;
  return `${prefix}/api${p === '/' ? '' : p}`;
}
