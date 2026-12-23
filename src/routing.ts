// Shared route-pattern compiler and matcher (pure; no HTTP/Svelte imports).
// See PLUGIN_SYSTEM.md §3.

export const HTTP_METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'HEAD'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export type RouteSegment =
  | { kind: 'static'; value: string }
  | { kind: 'param'; name: string }
  | { kind: 'wildcard'; name: 'key' };

export type CompiledRoutePattern = {
  source: string;
  segments: RouteSegment[];
  hasWildcard: boolean;
};

export type RouteMatch<T> =
  | { kind: 'matched'; value: T; params: Record<string, string> }
  | { kind: 'method_not_allowed'; allowed: string[] }
  | { kind: 'no_match' };

export type MatchOptions = {
  /** Core preserves existing declaration/wildcard ordering; plugin/panel use static-first. */
  precedence?: 'declaration' | 'static-first';
  /** Plugin/panel matching rejects decoded "." and ".." segments. */
  rejectDotSegments?: boolean;
};

export type RouteTableEntry<T> = {
  method: string;
  pattern: CompiledRoutePattern;
  value: T;
};

const PARAM_SEGMENT_RE = /^:[A-Za-z][A-Za-z0-9_]*$/;
const FORBIDDEN_TEMPLATE_CHARS_RE = /[?#\\%\s]/;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/;

/**
 * Compile a strict plugin/panel route template path.
 * See PLUGIN_SYSTEM.md §3.2.
 */
export function compileRoutePath(path: string): CompiledRoutePattern {
  if (typeof path !== 'string') {
    throw new Error('route path must be a string');
  }
  if (!path.startsWith('/')) {
    throw new Error(`route path must start with "/": ${JSON.stringify(path)}`);
  }
  if (path === '/') {
    return { source: '/', segments: [], hasWildcard: false };
  }

  const rawSegments = path.slice(1).split('/');
  const segments: RouteSegment[] = [];
  const paramNames = new Set<string>();

  for (const raw of rawSegments) {
    if (raw === '') {
      throw new Error(
        `route path must not contain empty segments or a trailing slash: ${JSON.stringify(path)}`,
      );
    }
    if (raw === '.' || raw === '..') {
      throw new Error(`route path must not contain dot segments: ${JSON.stringify(path)}`);
    }
    if (raw.includes('*')) {
      throw new Error(`route path must not contain wildcards: ${JSON.stringify(path)}`);
    }
    if (FORBIDDEN_TEMPLATE_CHARS_RE.test(raw) || CONTROL_CHARS_RE.test(raw)) {
      throw new Error(
        `route path contains forbidden characters: ${JSON.stringify(path)}`,
      );
    }
    if (raw.startsWith(':')) {
      if (!PARAM_SEGMENT_RE.test(raw)) {
        throw new Error(
          `invalid route param segment ${JSON.stringify(raw)} in ${JSON.stringify(path)}`,
        );
      }
      const name = raw.slice(1);
      if (paramNames.has(name)) {
        throw new Error(
          `duplicate route param name ${JSON.stringify(name)} in ${JSON.stringify(path)}`,
        );
      }
      paramNames.add(name);
      segments.push({ kind: 'param', name });
    } else {
      if (raw.includes(':')) {
        throw new Error(
          `route static segment must not contain ":" (${JSON.stringify(raw)}) in ${JSON.stringify(path)}`,
        );
      }
      segments.push({ kind: 'static', value: raw });
    }
  }

  return { source: path, segments, hasWildcard: false };
}

/**
 * Compile existing core RouteDef segments without changing core semantics.
 * See PLUGIN_SYSTEM.md §3.3.
 */
export function compileRouteSegments(
  segments: readonly string[],
  opts?: { allowWildcard?: boolean },
): CompiledRoutePattern {
  if (!Array.isArray(segments)) {
    throw new Error('route segments must be an array');
  }
  const allowWildcard = opts?.allowWildcard === true;
  const compiled: RouteSegment[] = [];
  let hasWildcard = false;

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if (typeof segment !== 'string') {
      throw new Error('route segments must be strings');
    }
    if (segment === '*') {
      if (!allowWildcard) {
        throw new Error('wildcard route segment is not allowed');
      }
      if (i !== segments.length - 1) {
        throw new Error('wildcard route segment must be last');
      }
      hasWildcard = true;
      compiled.push({ kind: 'wildcard', name: 'key' });
    } else if (segment.startsWith(':')) {
      compiled.push({ kind: 'param', name: segment.slice(1) });
    } else {
      compiled.push({ kind: 'static', value: segment });
    }
  }

  return {
    source: '/' + segments.join('/'),
    segments: compiled,
    hasWildcard,
  };
}

function segmentRank(segment: RouteSegment): number {
  switch (segment.kind) {
    case 'static':
      return 3;
    case 'param':
      return 2;
    case 'wildcard':
      return 1;
  }
}

/**
 * Compare two compiled patterns for static-first ordering. Returns a negative
 * number when `a` should sort before `b` (is more specific), positive when `b`
 * should sort first, and 0 for ties (stable sort retains declaration order).
 */
export function comparePatternSpecificity(
  a: CompiledRoutePattern,
  b: CompiledRoutePattern,
): number {
  const shared = Math.min(a.segments.length, b.segments.length);
  for (let i = 0; i < shared; i++) {
    const sa = a.segments[i]!;
    const sb = b.segments[i]!;
    if (sa.kind !== sb.kind) {
      return segmentRank(sb) - segmentRank(sa);
    }
  }
  if (a.segments.length !== b.segments.length) {
    // Different lengths cannot both match the same path (except a trailing
    // wildcard, where the shorter exact pattern is more specific).
    return a.segments.length - b.segments.length;
  }
  return 0;
}

function rawPathSegments(rawPath: string): string[] {
  if (rawPath === '') return [];
  const p = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath;
  if (p === '') return [];
  return p.split('/');
}

function matchSegments(
  patternSegments: readonly RouteSegment[],
  pathSegments: readonly string[],
): Record<string, string> | null {
  const entries: [string, string][] = [];

  for (let i = 0; i < patternSegments.length; i++) {
    const segment = patternSegments[i]!;
    if (segment.kind === 'wildcard') {
      entries.push([segment.name, pathSegments.slice(i).join('/')]);
      return Object.fromEntries(entries) as Record<string, string>;
    }
    if (i >= pathSegments.length) return null;
    const pathSegment = pathSegments[i]!;
    if (segment.kind === 'static') {
      if (pathSegment !== segment.value) return null;
    } else {
      if (pathSegment === '') return null;
      entries.push([segment.name, pathSegment]);
    }
  }

  if (patternSegments.length !== pathSegments.length) return null;
  // Object.fromEntries defines own data properties (safe for "__proto__").
  return Object.fromEntries(entries) as Record<string, string>;
}

/**
 * Match a raw (not URL-decoded, query-free) path against compiled routes.
 * See PLUGIN_SYSTEM.md §3.4.
 */
export function matchCompiledRoutes<T>(
  routes: readonly RouteTableEntry<T>[],
  method: string,
  rawPath: string,
  opts?: MatchOptions,
): RouteMatch<T> {
  const rawSegments = rawPathSegments(rawPath);
  let pathSegments: string[];
  try {
    pathSegments = rawSegments.map((segment) => decodeURIComponent(segment));
  } catch {
    return { kind: 'no_match' };
  }

  if (opts?.rejectDotSegments === true) {
    for (const segment of pathSegments) {
      if (segment === '.' || segment === '..') {
        return { kind: 'no_match' };
      }
    }
  }

  const precedence = opts?.precedence ?? 'declaration';

  if (precedence === 'static-first') {
    const pathMatched: Array<{
      entry: RouteTableEntry<T>;
      params: Record<string, string>;
      index: number;
    }> = [];

    for (let i = 0; i < routes.length; i++) {
      const entry = routes[i]!;
      const params = matchSegments(entry.pattern.segments, pathSegments);
      if (params === null) continue;
      pathMatched.push({ entry, params, index: i });
    }

    if (pathMatched.length === 0) return { kind: 'no_match' };

    const sorted = pathMatched
      .slice()
      .sort((a, b) => {
        const diff = comparePatternSpecificity(a.entry.pattern, b.entry.pattern);
        return diff !== 0 ? diff : a.index - b.index;
      });

    const targetMethod = method.toUpperCase();
    for (const match of sorted) {
      if (match.entry.method.toUpperCase() === targetMethod) {
        return { kind: 'matched', value: match.entry.value, params: match.params };
      }
    }

    const allowed = [...new Set(pathMatched.map((m) => m.entry.method))].sort();
    return { kind: 'method_not_allowed', allowed };
  }

  // Declaration precedence: existing core two-pass behavior (non-wildcard
  // routes before wildcard routes; declaration order within each pass).
  const nonWildcard: RouteTableEntry<T>[] = [];
  const wildcard: RouteTableEntry<T>[] = [];
  for (const entry of routes) {
    if (entry.pattern.hasWildcard) wildcard.push(entry);
    else nonWildcard.push(entry);
  }

  const pathMatched: Array<{
    entry: RouteTableEntry<T>;
    params: Record<string, string>;
  }> = [];

  for (const pass of [nonWildcard, wildcard]) {
    for (const entry of pass) {
      const params = matchSegments(entry.pattern.segments, pathSegments);
      if (params === null) continue;
      pathMatched.push({ entry, params });
    }
  }

  if (pathMatched.length === 0) return { kind: 'no_match' };

  for (const match of pathMatched) {
    if (match.entry.method === method) {
      return { kind: 'matched', value: match.entry.value, params: match.params };
    }
  }

  const allowed = [...new Set(pathMatched.map((m) => m.entry.method))].sort();
  return { kind: 'method_not_allowed', allowed };
}
