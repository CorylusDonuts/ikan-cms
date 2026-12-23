// Plugin HTTP routes: manifest + plugin API routes. See PLUGIN_SYSTEM.md §5.1.

import { HttpError } from '../../errors.ts';
import { comparePatternSpecificity } from '../../routing.ts';
import type { PluginRegistry, RegisteredRoute } from '../../plugins/registry.ts';
import { satisfiesPermissionExpr } from '../../plugins/permissions.ts';
import { createPluginRequestContext } from '../../plugins/request-scope.ts';
import type { RowsService } from '../../core/rows-service.ts';
import type { SchemaService } from '../../core/schema/service.ts';
import type { FileService } from '../../files/service.ts';
import type { Caller, SessionInfo } from '../../types.ts';
import type { RequestContext, RouteDef } from '../router.ts';
import { json, toErrorResponse } from '../response.ts';

export type PluginRouteServices = {
  rows: RowsService;
  files: FileService;
  schema: SchemaService;
};

function unauthenticated(): HttpError {
  return new HttpError(401, 'UNAUTHENTICATED', 'Authentication required');
}

function forbidden(): HttpError {
  return new HttpError(403, 'FORBIDDEN', 'forbidden');
}

function notFound(): HttpError {
  return new HttpError(404, 'NOT_FOUND', 'not found');
}

/**
 * Require an authenticated panel caller. Shared by the manifest route and
 * every plugin API route wrapper.
 */
function authenticatePanel(caller: Caller): SessionInfo {
  if (typeof caller.username !== 'string' || caller.username.length === 0) {
    throw unauthenticated();
  }
  if (caller.panel !== true) {
    throw forbidden();
  }
  return {
    username: caller.username,
    role: caller.role,
    panel: true,
    permissions: caller.permissions,
  };
}

function routeSegments(route: RegisteredRoute): string[] {
  // Full canonical template path starts with '/', e.g.
  // "/plugins/inbox/threads/:id".
  return route.path.slice(1).split('/');
}

function stripHeadBody(res: Response): Response {
  return new Response(null, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

export function createPluginRoutes(
  registry: PluginRegistry,
  services: PluginRouteServices,
): RouteDef[] {
  const manifestRoute: RouteDef = {
    method: 'GET',
    segments: ['plugins'],
    handler: (ctx: RequestContext): Response => {
      const session = authenticatePanel(ctx.caller);
      return json(registry.manifestsFor(session), 200);
    },
  };

  const orderedRoutes = registry
    .routes()
    .map((route, index) => ({ route, index }))
    .sort((a, b) => {
      const diff = comparePatternSpecificity(a.route.pattern, b.route.pattern);
      return diff !== 0 ? diff : a.index - b.index;
    })
    .map(({ route }) => route);

  const pluginRoutes: RouteDef[] = orderedRoutes.map((route) => ({
    method: route.method,
    segments: routeSegments(route),
    handler: async (ctx: RequestContext): Promise<Response> => {
      const session = authenticatePanel(ctx.caller);

      const plugin = registry.get(route.pluginId);
      if (plugin === undefined) throw notFound();

      if (
        plugin.requires !== null &&
        !satisfiesPermissionExpr(session.permissions, plugin.requires)
      ) {
        throw forbidden();
      }
      if (
        route.require !== null &&
        !satisfiesPermissionExpr(session.permissions, route.require)
      ) {
        throw forbidden();
      }

      const pluginCtx = createPluginRequestContext({
        request: ctx.request,
        url: ctx.url,
        params: ctx.params,
        session,
        caller: ctx.caller,
        rows: services.rows,
        files: services.files,
        schema: services.schema,
      });

      try {
        const result = await route.handler(pluginCtx);
        const response = result instanceof Response ? result : json(result ?? null, 200);
        return ctx.request.method === 'HEAD' ? stripHeadBody(response) : response;
      } catch (err) {
        const response = toErrorResponse(err);
        return ctx.request.method === 'HEAD' ? stripHeadBody(response) : response;
      }
    },
  }));

  return [manifestRoute, ...pluginRoutes];
}
