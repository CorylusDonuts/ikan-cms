import type { Caller } from '../types.ts';

export type RequestContext = {
  request: Request;
  url: URL;
  params: Record<string, string>;   // decoded
  query: URLSearchParams;
  caller: Caller;
};

export type RouteDef = {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE' | 'HEAD';
  segments: string[];               // e.g. ['items', ':table', ':pk']; '*' = catch-all (must be last)
  handler: (ctx: RequestContext) => Promise<Response> | Response;
};

export type RouteMatch =
  | { kind: 'matched'; route: RouteDef; params: Record<string, string> }
  | { kind: 'method_not_allowed'; allowed: string[] }
  | { kind: 'no_match' };

function matchSegments(routeSegments: string[], pathSegments: string[]): Record<string, string> | null {
  const params: Record<string, string> = {};
  for (let i = 0; i < routeSegments.length; i++) {
    const routeSeg = routeSegments[i]!;
    if (routeSeg === '*') {
      params.key = pathSegments.slice(i).join('/');
      return params;
    }
    if (i >= pathSegments.length) return null;
    const pathSeg = pathSegments[i]!;
    if (routeSeg.startsWith(':')) {
      if (pathSeg === '') return null;
      params[routeSeg.slice(1)] = pathSeg;
    } else if (routeSeg !== pathSeg) {
      return null;
    }
  }
  if (routeSegments.length !== pathSegments.length) return null;
  return params;
}

export function matchRoute(routes: RouteDef[], method: string, path: string): RouteMatch {
  const rawSegments = path === '' ? [] : path.split('/');
  let pathSegments: string[];
  try {
    pathSegments = rawSegments.map((s) => decodeURIComponent(s));
  } catch {
    return { kind: 'no_match' };
  }

  const nonWildcard: RouteDef[] = [];
  const wildcard: RouteDef[] = [];
  for (const route of routes) {
    if (route.segments.includes('*')) wildcard.push(route);
    else nonWildcard.push(route);
  }

  const pathMatched: Array<{ route: RouteDef; params: Record<string, string> }> = [];
  for (const pass of [nonWildcard, wildcard]) {
    for (const route of pass) {
      const params = matchSegments(route.segments, pathSegments);
      if (params === null) continue;
      pathMatched.push({ route, params });
    }
  }

  if (pathMatched.length === 0) return { kind: 'no_match' };

  for (const m of pathMatched) {
    if (m.route.method === method) {
      return { kind: 'matched', route: m.route, params: m.params };
    }
  }

  const allowed = [...new Set(pathMatched.map((m) => m.route.method))].sort();
  return { kind: 'method_not_allowed', allowed };
}
