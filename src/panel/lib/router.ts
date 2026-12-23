// Pure panel route table, parsers, and path helpers (no runes; node-testable).

export type PanelRouteName =
  | 'root'
  | 'login'
  | 'tables'
  | 'tableRows'
  | 'tableEdit'
  | 'files'
  | 'rbacRoles'
  | 'rbacRole'
  | 'rbacUsers'
  | 'plugin'
  | 'notFound';

export type PanelParams = Record<string, string>;
export type PanelQuery = Record<string, string>;
export type PanelRoute = { name: PanelRouteName; params: PanelParams; query: PanelQuery };

/** Parse a query string (with or without leading "?") into a plain object. First value wins. */
export function parseQuery(search: string): PanelQuery {
  const raw = search.startsWith('?') ? search.slice(1) : search;
  if (raw === '') return {};
  const params = new URLSearchParams(raw);
  const seen = new Set<string>();
  const entries: [string, string][] = [];
  for (const [key, value] of params) {
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push([key, value]);
  }
  return Object.fromEntries(entries) as PanelQuery;
}

function splitPathAndQuery(input: string): { path: string; query: PanelQuery } {
  let raw = input;
  const hashIndex = raw.indexOf('#');
  if (hashIndex !== -1) raw = raw.slice(0, hashIndex);
  const queryIndex = raw.indexOf('?');
  let path = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
  const search = queryIndex === -1 ? '' : raw.slice(queryIndex);
  if (path === '') path = '/';
  if (!path.startsWith('/')) path = `/${path}`;
  return { path, query: parseQuery(search) };
}

function notFound(query: PanelQuery): PanelRoute {
  return { name: 'notFound', params: {}, query };
}

function matchFilesRoute(rawPath: string, query: PanelQuery): PanelRoute {
  const rest = rawPath.slice('/files'.length);
  if (rest === '' || rest === '/') {
    return { name: 'files', params: { path: '' }, query };
  }
  // rest starts with "/"; preserve a trailing slash to mean "directory".
  const trailing = rest.endsWith('/');
  const body = trailing ? rest.slice(1, -1) : rest.slice(1);
  if (body === '') {
    return { name: 'files', params: { path: '' }, query };
  }
  const parts = body.split('/');
  const decoded: string[] = [];
  for (const part of parts) {
    if (part === '') return notFound(query);
    let segment: string;
    try {
      segment = decodeURIComponent(part);
    } catch {
      return notFound(query);
    }
    if (segment === '.' || segment === '..') return notFound(query);
    decoded.push(segment);
  }
  const path = decoded.join('/') + (trailing ? '/' : '');
  return { name: 'files', params: { path }, query };
}

/**
 * Match a base-stripped panel sub-path (optionally with a query string) against
 * the route table.
 *
 * Routes:
 *   /                       -> root (redirects to /tables in authenticated shell)
 *   /login                  -> login
 *   /tables                 -> tables (create mode via ?new=1)
 *   /tables/:table          -> tableRows (a table literally named "new" is addressable)
 *   /tables/:table/edit     -> tableEdit
 *   /files, /files/*path    -> files (params.path decoded; trailing "/" preserved)
 *   /rbac/roles             -> rbacRoles
 *   /rbac/roles/:name       -> rbacRole (params.name raw URL param; "~" decodes to "" public)
 *   /rbac/users             -> rbacUsers
 *   /plugins, /plugins/:id  -> plugin (params.id decoded; params.rest raw percent-encoded)
 *   anything else           -> notFound
 *
 * Non-files routes normalize trailing slashes away. Files paths keep a trailing
 * slash to distinguish directories ("docs/") from files ("docs").
 */
export function matchPanelRoute(input: string): PanelRoute {
  const { path, query } = splitPathAndQuery(input);
  if (path === '/') return { name: 'root', params: {}, query };

  if (path === '/files' || path === '/files/' || path.startsWith('/files/')) {
    return matchFilesRoute(path, query);
  }

  let normalized = path;
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  if (normalized === '/') return { name: 'root', params: {}, query };

  const rawSegments = normalized.slice(1).split('/');
  const segments: string[] = [];
  for (const part of rawSegments) {
    if (part === '') return notFound(query);
    let segment: string;
    try {
      segment = decodeURIComponent(part);
    } catch {
      return notFound(query);
    }
    if (segment === '.' || segment === '..') return notFound(query);
    segments.push(segment);
  }

  if (segments[0] === 'plugins') {
    // /plugins alone is not a plugin route.
    if (segments.length < 2) return notFound(query);
    const id = segments[1]!;
    // The remainder is kept raw (percent-encoded) with segment boundaries
    // preserved. Each segment was validated/decoded once above for safety.
    const rest = rawSegments.length > 2 ? `/${rawSegments.slice(2).join('/')}` : '';
    return { name: 'plugin', params: { id, rest }, query };
  }

  if (segments.length === 1) {
    if (segments[0] === 'login') return { name: 'login', params: {}, query };
    if (segments[0] === 'tables') return { name: 'tables', params: {}, query };
  }

  if (segments.length === 2) {
    if (segments[0] === 'tables' && segments[1] !== '') {
      return { name: 'tableRows', params: { table: segments[1]! }, query };
    }
    if (segments[0] === 'rbac' && segments[1] === 'roles') {
      return { name: 'rbacRoles', params: {}, query };
    }
    if (segments[0] === 'rbac' && segments[1] === 'users') {
      return { name: 'rbacUsers', params: {}, query };
    }
  }

  if (segments.length === 3) {
    if (segments[0] === 'tables' && segments[2] === 'edit' && segments[1] !== '') {
      return { name: 'tableEdit', params: { table: segments[1]! }, query };
    }
    if (segments[0] === 'rbac' && segments[1] === 'roles' && segments[2] !== '') {
      // Raw param: "~" represents the public role "" and is decoded by the screen.
      return { name: 'rbacRole', params: { name: segments[2]! }, query };
    }
  }

  return notFound(query);
}

/** Where root ("/") should redirect once authenticated. */
export function redirectTarget(route: PanelRoute, landing = '/tables'): string | null {
  return route.name === 'root' ? landing : null;
}

/** Encode a role name for use as a route path segment ("~" represents ""). */
export function encodeRoleName(name: string): string {
  return name === '' ? '~' : encodeURIComponent(name);
}

/** Decode a role route param ("~" means the public role ""). */
export function decodeRoleName(param: string): string {
  return param === '~' ? '' : param;
}

/**
 * Encode a file path (object key or directory prefix) for a URL path, encoding
 * each segment and preserving a trailing slash (directory marker).
 *
 * Literal dots are percent-encoded within each segment so the SPA fallback
 * (which only serves index.html for extensionless paths) handles deep links to
 * dotted files like "readme.md"; the server/router decodes "%2E" back to ".".
 */
export function encodeFilePath(path: string): string {
  const clean = path.replace(/^\/+/, '');
  if (clean === '') return '';
  const trailing = clean.endsWith('/');
  const body = trailing ? clean.slice(0, -1) : clean;
  if (body === '') return '';
  const encoded = body
    .split('/')
    .map((segment) => encodeURIComponent(segment).replace(/\./g, '%2E'))
    .join('/');
  return trailing ? `${encoded}/` : encoded;
}

/** Build the panel page path for a file path ("/files", "/files/docs/", "/files/a.txt"). */
export function fileRoutePath(path: string): string {
  const clean = path.replace(/^\/+/, '');
  if (clean === '') return '/files';
  return `/files/${encodeFilePath(clean)}`;
}

/**
 * Extract the decoded file path from a files route (or its params).
 * Returns "" for the files root, "docs/" for directories, "docs/a.txt" for files.
 */
export function filePathFromRoute(input: PanelRoute | PanelParams | null | undefined): string {
  if (input === null || input === undefined) return '';
  const maybeRoute = input as PanelRoute;
  if (typeof maybeRoute.params === 'object' && maybeRoute.params !== null) {
    return maybeRoute.params.path ?? '';
  }
  return (input as PanelParams).path ?? '';
}

/**
 * Validate a `next` redirect target as an internal panel path, returning null
 * when absent/invalid or when it would loop back to /login.
 */
export function sanitizeNextOrNull(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value === '' || !value.startsWith('/') || value.startsWith('//')) return null;
  if (value.includes('\\') || /[\x00-\x1f]/.test(value)) return null;
  if (value === '/login' || value.startsWith('/login?') || value.startsWith('/login/')) {
    return null;
  }
  return value;
}

/**
 * Validate a `next` redirect target as an internal panel path. Anything that
 * could leave the panel (absolute URLs, protocol-relative, backslashes, control
 * characters) or loop back to /login falls back to "/tables".
 */
export function sanitizeNext(raw: string | null | undefined): string {
  return sanitizeNextOrNull(raw) ?? '/tables';
}

/** Join an internal sub-path and search into a single href ("/tables?limit=50"). */
export function joinSubPath(path: string, search = ''): string {
  let sub = path === '' ? '/' : path;
  if (!sub.startsWith('/')) sub = `/${sub}`;
  if (search === '') return sub;
  return search.startsWith('?') ? `${sub}${search}` : `${sub}?${search}`;
}
