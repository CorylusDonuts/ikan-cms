// Plugin definition validation, registration, route/hook ordering, and manifests.
// See PLUGIN_SYSTEM.md §4.3.

import {
  HTTP_METHODS,
  comparePatternSpecificity,
  compileRoutePath,
} from '../routing.ts';
import type { CompiledRoutePattern, HttpMethod } from '../routing.ts';
import type {
  AssetManifest,
  Hook,
  PanelPluginManifest,
  PermissionExpr,
  PluginApi,
  PluginApiHandler,
  PluginDefinition,
  PluginRouteOptions,
  SessionInfo,
} from '../types.ts';
import { satisfiesPermissionExpr, validatePermissionExpr } from './permissions.ts';

export type RegisteredRoute = {
  pluginId: string;
  method: HttpMethod;
  /** Full template path, e.g. "/plugins/inbox/threads/:id" */
  path: string;
  pattern: CompiledRoutePattern;
  handler: PluginApiHandler;
  require: PermissionExpr | null;
};

export type RegisteredPlugin = {
  id: string;
  panel: { label: string; icon: string | null; order: number } | null;
  requires: PermissionExpr | null;
  client: { entryKey: string; cssKey: string | null } | null;
  routes: RegisteredRoute[];
  hooks: Hook[];
};

export type PluginRegistry = {
  /** Registration order (config.plugins order) */
  list(): RegisteredPlugin[];
  get(id: string): RegisteredPlugin | undefined;
  /** Flattened hooks in registration order (plugin order, then setup hook order) */
  hooks(): Hook[];
  /** Full core RouteDef-compatible descriptors in static-first order within each plugin */
  routes(): RegisteredRoute[];
  /** Accessible manifests sorted by order/label/id for a panel session */
  manifestsFor(session: SessionInfo | null | undefined): PanelPluginManifest[];
};

const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const ICON_RE = /^[A-Za-z][A-Za-z0-9-]{0,31}$/;
const ASSET_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validatePanelMeta(
  id: string,
  panel: unknown,
): { label: string; icon: string | null; order: number } {
  if (!isRecord(panel)) {
    throw new Error(`plugin "${id}": panel must be an object`);
  }

  const rawLabel = panel.label;
  if (typeof rawLabel !== 'string') {
    throw new Error(`plugin "${id}": panel.label must be a string`);
  }
  const label = rawLabel.trim();
  if (label.length === 0) {
    throw new Error(`plugin "${id}": panel.label must not be empty`);
  }
  if (label.length > 80) {
    throw new Error(`plugin "${id}": panel.label must be at most 80 characters`);
  }

  let icon: string | null = null;
  if (panel.icon !== undefined) {
    if (typeof panel.icon !== 'string' || !ICON_RE.test(panel.icon)) {
      throw new Error(
        `plugin "${id}": panel.icon must match ^[A-Za-z][A-Za-z0-9-]{0,31}$`,
      );
    }
    icon = panel.icon;
  }

  let order = 100;
  if (panel.order !== undefined) {
    if (typeof panel.order !== 'number' || !Number.isFinite(panel.order)) {
      throw new Error(`plugin "${id}": panel.order must be a finite number`);
    }
    order = panel.order;
  }

  return { label, icon, order };
}

function validateAssetKey(id: string, field: string, key: unknown): string {
  if (typeof key !== 'string') {
    throw new Error(`plugin "${id}": ${field} must be a string`);
  }
  if (key.length === 0) {
    throw new Error(`plugin "${id}": ${field} must be a non-empty string`);
  }
  if (key.startsWith('/')) {
    throw new Error(`plugin "${id}": ${field} must not start with "/"`);
  }
  const segments = key.split('/');
  for (const segment of segments) {
    if (segment === '') {
      throw new Error(`plugin "${id}": ${field} must not contain empty segments: ${JSON.stringify(key)}`);
    }
    if (segment === '.' || segment === '..') {
      throw new Error(`plugin "${id}": ${field} must not contain dot segments: ${JSON.stringify(key)}`);
    }
    if (!ASSET_SEGMENT_RE.test(segment)) {
      throw new Error(
        `plugin "${id}": ${field} contains invalid characters: ${JSON.stringify(key)}`,
      );
    }
  }
  return key;
}

function validateClientRef(
  id: string,
  client: unknown,
  assets: AssetManifest,
): { entryKey: string; cssKey: string | null } {
  if (!isRecord(client)) {
    throw new Error(`plugin "${id}": client must be an object`);
  }
  if (typeof client.entry !== 'string') {
    throw new Error(`plugin "${id}": client.entry must be a string`);
  }
  const entryKey = validateAssetKey(id, 'client.entry', client.entry);

  let cssKey: string | null = null;
  if (client.css !== undefined) {
    if (typeof client.css !== 'string') {
      throw new Error(`plugin "${id}": client.css must be a string`);
    }
    cssKey = validateAssetKey(id, 'client.css', client.css);
  }

  const contentTypeFor = (field: string, key: string): string => {
    if (assets === null || typeof assets !== 'object' || !Object.hasOwn(assets, key)) {
      throw new Error(
        `plugin "${id}": ${field} asset key ${JSON.stringify(key)} is not present in assets`,
      );
    }
    const asset = assets[key];
    if (!isRecord(asset) || typeof asset.contentType !== 'string') {
      throw new Error(
        `plugin "${id}": ${field} asset ${JSON.stringify(key)} must have a string contentType`,
      );
    }
    return asset.contentType.toLowerCase();
  };

  const entryType = contentTypeFor('client.entry', entryKey);
  if (
    !entryType.startsWith('text/javascript') &&
    !entryType.startsWith('application/javascript')
  ) {
    throw new Error(
      `plugin "${id}": client.entry contentType must be JavaScript, got ${JSON.stringify(entryType)}`,
    );
  }

  if (cssKey !== null) {
    const cssType = contentTypeFor('client.css', cssKey);
    if (!cssType.startsWith('text/css')) {
      throw new Error(
        `plugin "${id}": client.css contentType must be CSS, got ${JSON.stringify(cssType)}`,
      );
    }
  }

  return { entryKey, cssKey };
}

function routeShape(pattern: CompiledRoutePattern): string {
  return JSON.stringify(
    pattern.segments.map((segment) => {
      if (segment.kind === 'static') return ['static', segment.value];
      if (segment.kind === 'param') return ['param'];
      return ['wildcard'];
    }),
  );
}

function manifestUrl(basePath: string, key: string): string {
  return basePath === '/' ? '/' + key : basePath + '/' + key;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function createPluginRegistry(
  plugins: PluginDefinition[] | undefined,
  deps: { assets: AssetManifest; basePath: string },
): PluginRegistry {
  if (plugins !== undefined && !Array.isArray(plugins)) {
    throw new Error('plugins must be an array');
  }

  const registeredPlugins: RegisteredPlugin[] = [];
  const byId = new Map<string, RegisteredPlugin>();
  const assets = deps.assets;

  if (plugins !== undefined) {
    for (let index = 0; index < plugins.length; index++) {
      const def: unknown = plugins[index];
      if (!isRecord(def)) {
        throw new Error(`plugin at index ${index} must be an object`);
      }

      const rawId = def.id;
      if (typeof rawId !== 'string' || !PLUGIN_ID_RE.test(rawId)) {
        throw new Error(
          `plugin at index ${index}: invalid plugin id ${JSON.stringify(rawId)}`,
        );
      }
      const id = rawId;
      if (byId.has(id)) {
        throw new Error(`plugin "${id}": duplicate plugin id`);
      }

      if (typeof def.setup !== 'function') {
        throw new Error(`plugin "${id}": setup must be a function`);
      }

      const hasPanel = def.panel !== undefined;
      const hasClient = def.client !== undefined;
      if (hasPanel !== hasClient) {
        throw new Error(`plugin "${id}": panel and client must be provided together`);
      }

      let panelMeta: { label: string; icon: string | null; order: number } | null = null;
      if (hasPanel) {
        panelMeta = validatePanelMeta(id, def.panel);
      }

      let requires: PermissionExpr | null = null;
      if (def.requires !== undefined) {
        requires = validatePermissionExpr(def.requires, `plugin "${id}" requires`);
      }

      let clientRef: { entryKey: string; cssKey: string | null } | null = null;
      if (hasClient) {
        clientRef = validateClientRef(id, def.client, assets);
      }

      const routes: RegisteredRoute[] = [];
      const hooks: Hook[] = [];
      const routeShapes = new Map<string, { relativePath: string; fullPath: string }>();

      let setupActive = true;
      const api: PluginApi = {
        route(method, path, handler, opts?: PluginRouteOptions): void {
          if (!setupActive) {
            throw new Error(
              `plugin "${id}": api.route() may only be called during setup`,
            );
          }
          if (
            typeof method !== 'string' ||
            !(HTTP_METHODS as readonly string[]).includes(method)
          ) {
            throw new Error(
              `plugin "${id}": invalid route method ${JSON.stringify(method)}`,
            );
          }

          let relativePattern: CompiledRoutePattern;
          try {
            relativePattern = compileRoutePath(path);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            throw new Error(
              `plugin "${id}": invalid route path ${JSON.stringify(path)}: ${message}`,
            );
          }

          if (typeof handler !== 'function') {
            throw new Error(
              `plugin "${id}": route ${method} ${JSON.stringify(relativePattern.source)} handler must be a function`,
            );
          }

          let requireExpr: PermissionExpr | null = null;
          if (opts !== undefined) {
            if (!isPlainObject(opts)) {
              throw new Error(
                `plugin "${id}": route ${method} ${JSON.stringify(relativePattern.source)} opts must be a plain object`,
              );
            }
            if (opts.require !== undefined) {
              requireExpr = validatePermissionExpr(
                opts.require,
                `plugin "${id}" route ${method} ${JSON.stringify(relativePattern.source)} require`,
              );
            }
          }

          const fullPath = `/plugins/${id}` + (path === '/' ? '' : path);
          let fullPattern: CompiledRoutePattern;
          try {
            fullPattern = compileRoutePath(fullPath);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            throw new Error(
              `plugin "${id}": invalid full route path ${JSON.stringify(fullPath)}: ${message}`,
            );
          }

          const shapeKey = `${method}\u0000${routeShape(fullPattern)}`;
          const existing = routeShapes.get(shapeKey);
          if (existing !== undefined) {
            throw new Error(
              `plugin "${id}": duplicate route ${method} ${JSON.stringify(fullPath)} ` +
                `(original path ${JSON.stringify(path)}) conflicts with ` +
                `${JSON.stringify(existing.fullPath)} (original path ${JSON.stringify(existing.relativePath)})`,
            );
          }
          routeShapes.set(shapeKey, { relativePath: path, fullPath });

          routes.push({
            pluginId: id,
            method: method as HttpMethod,
            path: fullPath,
            pattern: fullPattern,
            handler,
            require: requireExpr,
          });
        },

        hook(hook: Hook): void {
          if (!setupActive) {
            throw new Error(
              `plugin "${id}": api.hook() may only be called during setup`,
            );
          }
          hooks.push(hook);
        },
      };

      try {
        (def.setup as (api: PluginApi) => void)(api);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`plugin "${id}": setup failed: ${message}`, { cause: err });
      } finally {
        setupActive = false;
      }

      const sortedRoutes = routes
        .map((route, routeIndex) => ({ route, routeIndex }))
        .sort((a, b) => {
          const diff = comparePatternSpecificity(a.route.pattern, b.route.pattern);
          return diff !== 0 ? diff : a.routeIndex - b.routeIndex;
        })
        .map(({ route }) => route);

      const registered: RegisteredPlugin = {
        id,
        panel: panelMeta,
        requires,
        client: clientRef,
        routes: sortedRoutes,
        hooks: [...hooks],
      };
      registeredPlugins.push(registered);
      byId.set(id, registered);
    }
  }

  return {
    list(): RegisteredPlugin[] {
      return [...registeredPlugins];
    },

    get(id: string): RegisteredPlugin | undefined {
      return byId.get(id);
    },

    hooks(): Hook[] {
      const out: Hook[] = [];
      for (const plugin of registeredPlugins) {
        out.push(...plugin.hooks);
      }
      return out;
    },

    routes(): RegisteredRoute[] {
      const out: RegisteredRoute[] = [];
      for (const plugin of registeredPlugins) {
        out.push(...plugin.routes);
      }
      return out;
    },

    manifestsFor(session: SessionInfo | null | undefined): PanelPluginManifest[] {
      if (
        session === null ||
        session === undefined ||
        typeof session !== 'object' ||
        Array.isArray(session)
      ) {
        return [];
      }
      if (session.panel !== true) return [];
      if (typeof session.username !== 'string' || session.username === '') return [];
      const rawPermissions: unknown = session.permissions;
      if (
        rawPermissions === null ||
        typeof rawPermissions !== 'object' ||
        Array.isArray(rawPermissions)
      ) {
        return [];
      }
      const permissionsRecord = rawPermissions as { tables?: unknown; folders?: unknown };
      if (
        permissionsRecord.tables === null ||
        typeof permissionsRecord.tables !== 'object' ||
        Array.isArray(permissionsRecord.tables) ||
        permissionsRecord.folders === null ||
        typeof permissionsRecord.folders !== 'object' ||
        Array.isArray(permissionsRecord.folders)
      ) {
        return [];
      }

      const candidates: Array<{
        plugin: RegisteredPlugin;
        panel: NonNullable<RegisteredPlugin['panel']>;
        client: NonNullable<RegisteredPlugin['client']>;
      }> = [];

      for (const plugin of registeredPlugins) {
        const panel = plugin.panel;
        const client = plugin.client;
        if (panel === null || client === null) continue;
        if (
          plugin.requires !== null &&
          !satisfiesPermissionExpr(session.permissions, plugin.requires)
        ) {
          continue;
        }
        candidates.push({ plugin, panel, client });
      }

      candidates.sort((a, b) => {
        if (a.panel.order < b.panel.order) return -1;
        if (a.panel.order > b.panel.order) return 1;
        const labelDiff = compareCodeUnits(a.panel.label.trim(), b.panel.label.trim());
        if (labelDiff !== 0) return labelDiff;
        return compareCodeUnits(a.plugin.id, b.plugin.id);
      });

      return candidates.map(({ plugin, panel, client }) => ({
        id: plugin.id,
        label: panel.label,
        icon: panel.icon,
        order: panel.order,
        route: '/plugins/' + plugin.id,
        client: {
          entry: manifestUrl(deps.basePath, client.entryKey),
          css: client.cssKey !== null ? manifestUrl(deps.basePath, client.cssKey) : null,
        },
      }));
    },
  };
}
