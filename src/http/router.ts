import type { Caller } from '../types.ts';
import { compileRouteSegments, matchCompiledRoutes } from '../routing.ts';
import type { RouteMatch as GenericRouteMatch, RouteTableEntry } from '../routing.ts';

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

export function matchRoute(routes: RouteDef[], method: string, path: string): RouteMatch {
  const entries: RouteTableEntry<RouteDef>[] = routes.map((route) => ({
    method: route.method,
    pattern: compileRouteSegments(route.segments, { allowWildcard: true }),
    value: route,
  }));

  const result: GenericRouteMatch<RouteDef> = matchCompiledRoutes(entries, method, path, {
    precedence: 'declaration',
  });

  if (result.kind === 'matched') {
    return { kind: 'matched', route: result.value, params: result.params };
  }
  return result;
}
