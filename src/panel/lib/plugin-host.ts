// PanelHost factory for framework-agnostic plugin client views.
// Pure TypeScript (no runes/DOM globals at module scope) with injected deps so
// host semantics are node-testable. See PLUGIN_SYSTEM.md §7.2.
import { canFolder, canTable } from '../../core/permissions.ts';
import type {
  Action,
  PanelApiOptions,
  PanelHost,
  PanelRouteTarget,
  PanelStore,
  SessionInfo,
  Theme,
} from '../../types.ts';
import { ApiError, abortReason } from './api.ts';
import type { ApiEnvelope, RequestOptions } from './api.ts';
import { basePath as runtimeBasePath, panelUrl } from './base.ts';
import { normalizeRouteSubPath, validateApiPath } from './plugin-runtime.ts';
import type { PluginHostHandle } from './plugin-runtime.ts';

export type HostRequestFn = (
  method: string,
  path: string,
  opts?: RequestOptions,
) => Promise<ApiEnvelope<unknown> | Response>;

export type HostSessionSource = {
  get(): SessionInfo | null;
  subscribe(callback: (session: SessionInfo | null) => void): () => void;
};

export type HostThemeSource = {
  get(): Theme;
  subscribe(callback: (theme: Theme) => void): () => void;
};

export type PanelHostDeps = {
  pluginId: string;
  request: HostRequestFn;
  sessionStore: HostSessionSource;
  themeStore: HostThemeSource;
  toast(message: string, kind?: 'info' | 'success' | 'error'): void;
  navigate(to: string, opts?: { replace?: boolean }): void;
  handleLinkClick(event: MouseEvent): void;
  basePath?: () => string;
};

const FALLBACK_SESSION: SessionInfo = {
  username: '',
  role: '',
  panel: false,
  permissions: { tables: {}, folders: {} },
};

function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    a === null ||
    b === null ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    Array.isArray(a) ||
    Array.isArray(b)
  ) {
    return false;
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(bObj, key)) return false;
    if (!Object.is(aObj[key], bObj[key])) return false;
  }
  return true;
}

type ManagedPanelStore<T> = {
  store: PanelStore<T>;
  dispose(): void;
};

function createManagedStore<T>(
  read: () => T,
  subscribeSource: (emit: (value: T) => void) => () => void,
): ManagedPanelStore<T> {
  const listeners = new Set<(value: T) => void>();
  let disposed = false;
  let last = read();
  let unsubSource: (() => void) | null = null;

  const emit = (value: T): void => {
    if (disposed) return;
    const previous = last;
    last = value;
    if (shallowEqual(previous, value)) return;
    for (const callback of [...listeners]) {
      try {
        callback(value);
      } catch (err) {
        console.error('[panel plugin] store subscriber failed', err);
      }
    }
  };

  try {
    unsubSource = subscribeSource(emit);
  } catch (err) {
    console.error('[panel plugin] store subscription failed', err);
  }

  const store: PanelStore<T> = {
    get(): T {
      return disposed ? last : read();
    },
    subscribe(callback: (value: T) => void): () => void {
      if (disposed) return () => {};
      listeners.add(callback);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(callback);
      };
    },
  };

  return {
    store,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      if (unsubSource !== null) {
        const unsub = unsubSource;
        unsubSource = null;
        try {
          unsub();
        } catch (err) {
          console.error('[panel plugin] store unsubscribe failed', err);
        }
      }
    },
  };
}

/**
 * Create a plugin PanelHost plus a shell-owned dispose handle. The host object
 * exposes no pluginId/basePath fields; all URLs go through routes/api helpers.
 */
export function createPanelHost(deps: PanelHostDeps): PluginHostHandle {
  const pluginId = deps.pluginId;
  if (typeof pluginId !== 'string' || pluginId === '') {
    throw new Error('Plugin id is required');
  }
  const encodedPluginId = encodeURIComponent(pluginId);
  const getBase = deps.basePath ?? runtimeBasePath;

  let lastSession: SessionInfo | null = deps.sessionStore.get();

  const sessionManaged = createManagedStore<SessionInfo>(
    () => {
      const current = deps.sessionStore.get();
      if (current !== null) {
        lastSession = current;
        return current;
      }
      return lastSession ?? FALLBACK_SESSION;
    },
    (emit) =>
      deps.sessionStore.subscribe((session) => {
        if (session === null) return;
        lastSession = session;
        emit(session);
      }),
  );

  const themeManaged = createManagedStore<Theme>(
    () => deps.themeStore.get(),
    (emit) => deps.themeStore.subscribe(emit),
  );

  const hostController = new AbortController();
  const hostSignal = hostController.signal;
  const inFlight = new Set<AbortController>();
  let disposed = false;

  function hostAbortReason(): unknown {
    return abortReason(hostSignal);
  }

  async function callHostApi<T>(
    method: string,
    path: string,
    opts: PanelApiOptions | undefined,
  ): Promise<T | Response> {
    if (disposed) throw hostAbortReason();
    const raw = opts?.raw === true;
    const callerSignal = opts?.signal;
    const reqController = new AbortController();
    inFlight.add(reqController);

    const abortFromHost = (): void => {
      if (!reqController.signal.aborted) {
        reqController.abort(hostSignal.reason);
      }
    };
    const abortFromCaller = (): void => {
      if (!reqController.signal.aborted) {
        reqController.abort(callerSignal?.reason);
      }
    };

    if (hostSignal.aborted) abortFromHost();
    else hostSignal.addEventListener('abort', abortFromHost, { once: true });
    if (callerSignal !== undefined) {
      if (callerSignal.aborted) abortFromCaller();
      else callerSignal.addEventListener('abort', abortFromCaller, { once: true });
    }

    try {
      if (reqController.signal.aborted) {
        throw abortReason(reqController.signal);
      }
      const requestOpts: RequestOptions = {
        query: opts?.query,
        body: opts?.body,
        headers: opts?.headers,
        signal: reqController.signal,
        raw,
      };
      const result = await new Promise<ApiEnvelope<unknown> | Response>(
        (resolve, reject) => {
          let settled = false;
          const onAbort = (): void => {
            if (settled) return;
            settled = true;
            reject(abortReason(reqController.signal));
          };
          reqController.signal.addEventListener('abort', onAbort, { once: true });
          let requestPromise: Promise<ApiEnvelope<unknown> | Response>;
          try {
            requestPromise = deps.request(method, path, requestOpts);
          } catch (err) {
            reqController.signal.removeEventListener('abort', onAbort);
            reject(err);
            return;
          }
          requestPromise.then(
            (res) => {
              if (settled) return;
              settled = true;
              reqController.signal.removeEventListener('abort', onAbort);
              resolve(res);
            },
            (err) => {
              if (settled) return;
              settled = true;
              reqController.signal.removeEventListener('abort', onAbort);
              reject(err);
            },
          );
        },
      );
      if (raw) return result as Response;
      if (result instanceof Response) {
        throw new ApiError(
          result.status,
          'INVALID_RESPONSE',
          'Unexpected raw response from server',
        );
      }
      return (result as ApiEnvelope<T>).data;
    } finally {
      inFlight.delete(reqController);
      hostSignal.removeEventListener('abort', abortFromHost);
      if (callerSignal !== undefined) {
        callerSignal.removeEventListener('abort', abortFromCaller);
      }
    }
  }

  function api<T = unknown>(
    method: string,
    path: string,
    opts: PanelApiOptions & { raw: true },
  ): Promise<Response>;
  function api<T = unknown>(
    method: string,
    path: string,
    opts?: PanelApiOptions & { raw?: false },
  ): Promise<T>;
  async function api<T = unknown>(
    method: string,
    path: string,
    opts?: PanelApiOptions,
  ): Promise<T | Response> {
    if (typeof method !== 'string' || method === '') {
      throw new ApiError(400, 'VALIDATION', 'API method must be a non-empty string');
    }
    const normalized = validateApiPath(path);
    return callHostApi<T>(method, normalized, opts);
  }

  function pluginApi<T = unknown>(
    method: string,
    path: string,
    opts: PanelApiOptions & { raw: true },
  ): Promise<Response>;
  function pluginApi<T = unknown>(
    method: string,
    path: string,
    opts?: PanelApiOptions & { raw?: false },
  ): Promise<T>;
  async function pluginApi<T = unknown>(
    method: string,
    path: string,
    opts?: PanelApiOptions,
  ): Promise<T | Response> {
    if (typeof method !== 'string' || method === '') {
      throw new ApiError(400, 'VALIDATION', 'API method must be a non-empty string');
    }
    const normalized = validateApiPath(path);
    const fullPath =
      normalized === '/'
        ? `/plugins/${encodedPluginId}`
        : `/plugins/${encodedPluginId}${normalized}`;
    return callHostApi<T>(method, fullPath, opts);
  }

  function pluginHref(subPath?: string): string {
    const normalized = normalizeRouteSubPath(subPath);
    const full = `/plugins/${encodedPluginId}${normalized.path}${normalized.search}`;
    return panelUrl(getBase(), full);
  }

  function pluginNavigate(
    subPath?: string,
    opts?: { replace?: boolean },
  ): void {
    const normalized = normalizeRouteSubPath(subPath);
    deps.navigate(
      `/plugins/${encodedPluginId}${normalized.path}${normalized.search}`,
      opts,
    );
  }

  function panelHref(subPath?: string): string {
    const normalized = normalizeRouteSubPath(subPath);
    const path = `${normalized.path === '' ? '/' : normalized.path}${normalized.search}`;
    return panelUrl(getBase(), path);
  }

  function panelNavigate(
    subPath?: string,
    opts?: { replace?: boolean },
  ): void {
    const normalized = normalizeRouteSubPath(subPath);
    deps.navigate(
      `${normalized.path === '' ? '/' : normalized.path}${normalized.search}`,
      opts,
    );
  }

  const pluginTarget: PanelRouteTarget = {
    href: pluginHref,
    navigate: pluginNavigate,
  };
  const panelTarget: PanelRouteTarget = {
    href: panelHref,
    navigate: panelNavigate,
  };

  function canTableFn(table: string, action: Action): boolean {
    return canTable(sessionManaged.store.get().permissions, table, action);
  }

  function canFolderFn(key: string, action: Action): boolean {
    return canFolder(sessionManaged.store.get().permissions, key, action);
  }

  function toastFn(
    message: string,
    kind: 'info' | 'success' | 'error' = 'info',
  ): void {
    deps.toast(message, kind);
  }

  const host: PanelHost = {
    session: sessionManaged.store,
    theme: themeManaged.store,
    canTable: canTableFn,
    canFolder: canFolderFn,
    api,
    pluginApi,
    routes: {
      plugin: pluginTarget,
      panel: panelTarget,
      handleLinkClick(event: MouseEvent): void {
        deps.handleLinkClick(event);
      },
    },
    toast: toastFn,
    signal: hostSignal,
  };

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    try {
      hostController.abort();
    } catch {
      // Ignore abort errors.
    }
    for (const controller of [...inFlight]) {
      try {
        if (!controller.signal.aborted) {
          controller.abort(hostSignal.reason);
        }
      } catch {
        // Ignore abort errors.
      }
    }
    inFlight.clear();
    sessionManaged.dispose();
    themeManaged.dispose();
  }

  return { host, dispose };
}

/** Alias for createPanelHost. */
export const createPluginHost = createPanelHost;
