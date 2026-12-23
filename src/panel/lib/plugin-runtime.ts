// Pure plugin runtime helpers: path/URL validation, client module validation,
// shared route matching, route props, module/CSS caches, manifest store
// controller, and view lifecycle orchestration.
//
// No Svelte runes or direct DOM globals are used here; DOM/import/CSS effects
// are injected so node tests can exercise the logic with fakes.
// See PLUGIN_SYSTEM.md §7, §8.2, §8.4.
import { compileRoutePath, matchCompiledRoutes } from '../../routing.ts';
import type { CompiledRoutePattern, RouteMatch } from '../../routing.ts';
import type {
  PanelClientPluginDefinition,
  PanelClientRoute,
  PanelHost,
  PanelPluginManifest,
  PanelRouteProps,
  PanelRouteView,
  PanelRouteViewFactory,
} from '../../types.ts';
import { ApiError } from './api.ts';
import { errorMessage } from './format.ts';

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ---- API path validation -------------------------------------------------

/**
 * Validate and normalize a host API path (relative to the panel API base or
 * to a plugin root). Returns a path with a leading "/".
 *
 * Rejects non-strings, `?`, `#`, `\`, control characters, empty inner
 * segments, trailing slashes (except root), dot segments (raw or decoded),
 * and invalid percent-encoding. Throws ApiError(400, 'VALIDATION', ...).
 */
export function validateApiPath(path: unknown): string {
  if (typeof path !== 'string') {
    throw new ApiError(400, 'VALIDATION', 'API path must be a string');
  }
  if (
    path.includes('?') ||
    path.includes('#') ||
    path.includes('\\') ||
    CONTROL_CHARS_RE.test(path)
  ) {
    throw new ApiError(400, 'VALIDATION', 'API path contains forbidden characters');
  }
  let normalized = path;
  if (!normalized.startsWith('/')) normalized = `/${normalized}`;
  if (normalized === '/') return '/';
  if (normalized.endsWith('/')) {
    throw new ApiError(400, 'VALIDATION', 'API path must not have a trailing slash');
  }
  const segments = normalized.slice(1).split('/');
  for (const segment of segments) {
    if (segment === '') {
      throw new ApiError(400, 'VALIDATION', 'API path must not contain empty segments');
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new ApiError(400, 'VALIDATION', 'API path contains invalid percent-encoding');
    }
    if (decoded === '.' || decoded === '..') {
      throw new ApiError(400, 'VALIDATION', 'API path must not contain dot segments');
    }
    if (CONTROL_CHARS_RE.test(decoded)) {
      throw new ApiError(400, 'VALIDATION', 'API path must not contain control characters');
    }
  }
  return normalized;
}

// ---- Route target sub-path validation ------------------------------------

export type NormalizedRouteSubPath = {
  /** Normalized path starting with "/" for non-root, or "" for root. */
  path: string;
  /** Search string including leading "?", preserved verbatim, or "". */
  search: string;
};

/**
 * Validate and normalize a `routes.plugin`/`routes.panel` sub-path.
 * Empty/root maps to { path: '', search: '' }. A missing leading "/" is
 * normalized to "/" for non-empty paths. Optional "?query" is preserved
 * verbatim; "#" is rejected. Path segments are validated by decoding once.
 */
export function normalizeRouteSubPath(subPath: unknown): NormalizedRouteSubPath {
  if (subPath === undefined) return { path: '', search: '' };
  if (typeof subPath !== 'string') {
    throw new ApiError(400, 'VALIDATION', 'Route sub-path must be a string');
  }
  if (subPath === '') return { path: '', search: '' };
  if (
    subPath.includes('#') ||
    subPath.includes('\\') ||
    CONTROL_CHARS_RE.test(subPath)
  ) {
    throw new ApiError(400, 'VALIDATION', 'Route sub-path contains forbidden characters');
  }
  const queryIndex = subPath.indexOf('?');
  let pathPart = queryIndex === -1 ? subPath : subPath.slice(0, queryIndex);
  const search = queryIndex === -1 ? '' : subPath.slice(queryIndex);
  if (pathPart === '') return { path: '', search };
  if (!pathPart.startsWith('/')) pathPart = `/${pathPart}`;
  if (pathPart === '/') return { path: '', search };
  // Empty inner segments are rejected ("//"); a single trailing slash is a
  // valid panel subpath (e.g. a files directory) and is preserved.
  if (pathPart.includes('//')) {
    throw new ApiError(400, 'VALIDATION', 'Route sub-path must not contain empty segments');
  }
  const body = pathPart.endsWith('/') ? pathPart.slice(1, -1) : pathPart.slice(1);
  const segments = body.split('/');
  for (const segment of segments) {
    if (segment === '') {
      throw new ApiError(400, 'VALIDATION', 'Route sub-path must not contain empty segments');
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new ApiError(400, 'VALIDATION', 'Route sub-path contains invalid percent-encoding');
    }
    if (decoded === '.' || decoded === '..') {
      throw new ApiError(400, 'VALIDATION', 'Route sub-path must not contain dot segments');
    }
    if (CONTROL_CHARS_RE.test(decoded)) {
      throw new ApiError(400, 'VALIDATION', 'Route sub-path contains control characters');
    }
  }
  return { path: pathPart, search };
}

/** Build the panel sub-path for a plugin target: `/plugins/<id><sub>`. */
export function pluginPanelSubPath(pluginId: string, subPath?: unknown): string {
  const encodedId = encodeURIComponent(pluginId);
  const normalized = normalizeRouteSubPath(subPath);
  return `/plugins/${encodedId}${normalized.path}${normalized.search}`;
}

/** Build the panel sub-path for a panel target: `/` or `/x`. */
export function panelSubPath(subPath?: unknown): string {
  const normalized = normalizeRouteSubPath(subPath);
  return `${normalized.path === '' ? '/' : normalized.path}${normalized.search}`;
}

// ---- Cache-busting -------------------------------------------------------

/** Append `?cms_plugin_retry=<attempt>` (or `&...` when a query exists). */
export function pluginCacheBustUrl(entryUrl: string, attempt: number): string {
  const param = `cms_plugin_retry=${encodeURIComponent(String(attempt))}`;
  const hashIndex = entryUrl.indexOf('#');
  const base = hashIndex === -1 ? entryUrl : entryUrl.slice(0, hashIndex);
  const hash = hashIndex === -1 ? '' : entryUrl.slice(hashIndex);
  const separator = base.includes('?') ? '&' : '?';
  return `${base}${separator}${param}${hash}`;
}

// ---- Client module validation + route matching ---------------------------

export type CompiledPanelRoute = {
  path: string;
  pattern: CompiledRoutePattern;
  shape: string;
  view?: PanelRouteViewFactory;
  load?: () => Promise<PanelRouteViewFactory>;
};

export type ValidatedPluginModule = {
  definition: PanelClientPluginDefinition;
  routes: CompiledPanelRoute[];
};

function routeShape(pattern: CompiledRoutePattern): string {
  return pattern.segments
    .map((segment) => {
      if (segment.kind === 'static') return `static:${segment.value}`;
      if (segment.kind === 'param') return 'param';
      return 'wildcard';
    })
    .join('\u0000');
}

/**
 * Validate a dynamically imported plugin client module (or definition object).
 * Throws plain Error with a descriptive message on invalid shape.
 */
export function validatePluginModule(input: unknown): ValidatedPluginModule {
  if (!isRecord(input)) {
    throw new Error('Plugin client module must export a default definition object');
  }
  const def = Object.hasOwn(input, 'default') ? input.default : input;
  if (!isRecord(def)) {
    throw new Error('Plugin client default export must be an object');
  }
  if (def.apiVersion !== 1) {
    throw new Error('Plugin client apiVersion must be 1');
  }
  const rawRoutes = def.routes;
  if (!Array.isArray(rawRoutes) || rawRoutes.length === 0) {
    throw new Error('Plugin client routes must be a non-empty array');
  }

  const routes: CompiledPanelRoute[] = [];
  const shapes = new Map<string, string>();

  for (let index = 0; index < rawRoutes.length; index++) {
    const raw: unknown = rawRoutes[index];
    if (!isRecord(raw)) {
      throw new Error(`Plugin client route at index ${index} must be an object`);
    }
    if (typeof raw.path !== 'string') {
      throw new Error(`Plugin client route at index ${index} path must be a string`);
    }
    let pattern: CompiledRoutePattern;
    try {
      pattern = compileRoutePath(raw.path);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Plugin client route ${JSON.stringify(raw.path)} is invalid: ${message}`,
      );
    }

    const hasView = raw.view !== undefined;
    const hasLoad = raw.load !== undefined;
    if (hasView === hasLoad) {
      throw new Error(
        `Plugin client route ${JSON.stringify(raw.path)} must define exactly one of view or load`,
      );
    }
    if (hasView && typeof raw.view !== 'function') {
      throw new Error(
        `Plugin client route ${JSON.stringify(raw.path)} view must be a function`,
      );
    }
    if (hasLoad && typeof raw.load !== 'function') {
      throw new Error(
        `Plugin client route ${JSON.stringify(raw.path)} load must be a function`,
      );
    }

    const shape = routeShape(pattern);
    const existing = shapes.get(shape);
    if (existing !== undefined) {
      throw new Error(
        `Plugin client route ${JSON.stringify(raw.path)} conflicts with route ${JSON.stringify(existing)}`,
      );
    }
    shapes.set(shape, raw.path);

    const route: CompiledPanelRoute = { path: raw.path, pattern, shape };
    if (hasView) route.view = raw.view as PanelRouteViewFactory;
    if (hasLoad) route.load = raw.load as () => Promise<PanelRouteViewFactory>;
    routes.push(route);
  }

  return {
    definition: def as unknown as PanelClientPluginDefinition,
    routes,
  };
}

/** Compile a client plugin definition's routes (validating it first). */
export function compilePluginRoutes(
  definition: PanelClientPluginDefinition,
): CompiledPanelRoute[] {
  return validatePluginModule(definition).routes;
}

function normalizeLoadedPlugin(value: unknown): ValidatedPluginModule {
  if (
    isRecord(value) &&
    isRecord(value.definition) &&
    Array.isArray(value.routes) &&
    value.routes.every(
      (route) =>
        isRecord(route) &&
        typeof route.path === 'string' &&
        isRecord(route.pattern) &&
        Array.isArray(route.pattern.segments),
    )
  ) {
    return value as unknown as ValidatedPluginModule;
  }
  return validatePluginModule(value);
}

/**
 * Match a raw (percent-encoded) plugin remainder path against compiled client
 * routes using the shared matcher with static-first precedence and dot-segment
 * rejection.
 */
export function matchPluginRoutes(
  routes: readonly CompiledPanelRoute[],
  rawRest: string,
): RouteMatch<CompiledPanelRoute> {
  const table = routes.map((route) => ({
    method: 'GET',
    pattern: route.pattern,
    value: route,
  }));
  return matchCompiledRoutes(table, 'GET', typeof rawRest === 'string' ? rawRest : '', {
    precedence: 'static-first',
    rejectDotSegments: true,
  });
}

// ---- Route props ---------------------------------------------------------

function copyStringRecord(source: unknown): Record<string, string> {
  if (!isRecord(source)) return {};
  const entries: [string, string][] = [];
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (typeof value === 'string') entries.push([key, value]);
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

/** Build fresh own-property param/query snapshots for a route view. */
export function makeRouteProps(
  params: unknown,
  query: unknown,
): PanelRouteProps {
  return { params: copyStringRecord(params), query: copyStringRecord(query) };
}

function sameStringRecord(
  a: Readonly<Record<string, string>> | null | undefined,
  b: Readonly<Record<string, string>> | null | undefined,
): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(b, key)) return false;
    if (a[key] !== b[key]) return false;
  }
  return true;
}

/** Shallow equality for route props (params + query key/value sets). */
export function sameRouteProps(
  a: PanelRouteProps | null | undefined,
  b: PanelRouteProps | null | undefined,
): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  return sameStringRecord(a.params, b.params) && sameStringRecord(a.query, b.query);
}

// ---- Module import cache/retry -------------------------------------------

export type PluginModuleLoader<T = unknown> = {
  load(entryUrl: string): Promise<T>;
  /** Retry after a failure with a cache-busted URL. */
  retry(entryUrl: string): Promise<T>;
  clear(entryUrl?: string): void;
  has(entryUrl: string): boolean;
};

/**
 * Cache plugin entry imports by canonical URL. Failed imports/validation are
 * evicted so retry can re-import with a cache-busting query parameter.
 */
export function createPluginModuleLoader<T = unknown>(
  importer: (url: string) => Promise<unknown>,
  validate?: (mod: unknown) => T,
): PluginModuleLoader<T> {
  const cache = new Map<string, Promise<T>>();
  const attempts = new Map<string, number>();
  const transform = validate ?? ((mod: unknown) => mod as T);

  function start(entryUrl: string): Promise<T> {
    const existing = cache.get(entryUrl);
    if (existing !== undefined) return existing;
    const attempt = attempts.get(entryUrl) ?? 0;
    const url = attempt > 0 ? pluginCacheBustUrl(entryUrl, attempt) : entryUrl;
    const promise = (async () => {
      const mod = await importer(url);
      return transform(mod);
    })();
    cache.set(entryUrl, promise);
    promise.catch(() => {
      if (cache.get(entryUrl) === promise) cache.delete(entryUrl);
    });
    return promise;
  }

  return {
    load(entryUrl: string): Promise<T> {
      return start(entryUrl);
    },
    retry(entryUrl: string): Promise<T> {
      const existing = cache.get(entryUrl);
      if (existing !== undefined) return existing;
      const next = (attempts.get(entryUrl) ?? 0) + 1;
      attempts.set(entryUrl, next);
      return start(entryUrl);
    },
    clear(entryUrl?: string): void {
      if (entryUrl === undefined) {
        cache.clear();
        attempts.clear();
      } else {
        cache.delete(entryUrl);
        attempts.delete(entryUrl);
      }
    },
    has(entryUrl: string): boolean {
      return cache.has(entryUrl);
    },
  };
}

// ---- CSS link manager ----------------------------------------------------

export type CssLinkLike = {
  setAttribute(name: string, value: string): void;
  addEventListener(
    type: 'load' | 'error',
    listener: () => void,
    options?: { once?: boolean },
  ): void;
  remove(): void;
};

export type CssLinkManagerDeps = {
  createLink(): CssLinkLike;
  appendLink(link: CssLinkLike): void;
  warn?(message: string, err?: unknown): void;
};

export type CssLinkManager = {
  acquire(input: { href: string; pluginId: string }): Promise<void>;
  release(href: string): void;
  refCount(href: string): number;
  has(href: string): boolean;
  dispose(): void;
};

type CssEntry = {
  href: string;
  link: CssLinkLike;
  refs: number;
  state: 'loading' | 'loaded';
  waiters: Array<() => void>;
};

/**
 * Deduplicated, ref-counted plugin stylesheet manager. Load/error events
 * resolve the acquire promise; errors are logged as warnings and non-fatal.
 */
export function createCssLinkManager(deps: CssLinkManagerDeps): CssLinkManager {
  const entries = new Map<string, CssEntry>();
  const warn =
    deps.warn ??
    ((message: string, err?: unknown) => {
      console.warn(message, err);
    });

  function resolveWaiters(entry: CssEntry): void {
    const waiters = entry.waiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  function removeEntry(href: string, entry: CssEntry): void {
    if (entries.get(href) !== entry) return;
    entries.delete(href);
    try {
      entry.link.remove();
    } catch (err) {
      warn(`Failed to remove plugin stylesheet ${href}`, err);
    }
    resolveWaiters(entry);
  }

  function createEntry(href: string, pluginId: string): CssEntry {
    const link = deps.createLink();
    link.setAttribute('rel', 'stylesheet');
    link.setAttribute('data-plugin-css', pluginId);
    link.setAttribute('href', href);
    const entry: CssEntry = { href, link, refs: 0, state: 'loading', waiters: [] };
    entries.set(href, entry);

    link.addEventListener(
      'load',
      () => {
        if (entries.get(href) !== entry) return;
        entry.state = 'loaded';
        resolveWaiters(entry);
      },
      { once: true },
    );
    link.addEventListener(
      'error',
      () => {
        if (entries.get(href) !== entry) return;
        warn(`Failed to load plugin stylesheet ${href}`);
        removeEntry(href, entry);
      },
      { once: true },
    );

    try {
      deps.appendLink(link);
    } catch (err) {
      warn(`Failed to append plugin stylesheet ${href}`, err);
      removeEntry(href, entry);
    }
    return entry;
  }

  return {
    acquire({ href, pluginId }): Promise<void> {
      let entry = entries.get(href);
      if (entry === undefined) {
        entry = createEntry(href, pluginId);
      }
      entry.refs += 1;
      if (entry.state === 'loaded') return Promise.resolve();
      if (entries.get(href) !== entry) return Promise.resolve();
      return new Promise<void>((resolve) => {
        entry!.waiters.push(resolve);
      });
    },
    release(href: string): void {
      const entry = entries.get(href);
      if (entry === undefined) return;
      entry.refs -= 1;
      if (entry.refs <= 0) removeEntry(href, entry);
    },
    refCount(href: string): number {
      return entries.get(href)?.refs ?? 0;
    },
    has(href: string): boolean {
      return entries.has(href);
    },
    dispose(): void {
      for (const [href, entry] of [...entries]) {
        removeEntry(href, entry);
      }
    },
  };
}

// ---- Manifest store controller -------------------------------------------

export type PluginsStoreStatus = 'loading' | 'ready' | 'error';

export type PluginsStoreState = {
  status: PluginsStoreStatus;
  plugins: PanelPluginManifest[];
  error: string | null;
};

export type PluginsStoreControllerOptions = {
  load(signal: AbortSignal): Promise<PanelPluginManifest[]>;
  onChange(state: PluginsStoreState): void;
  formatError?: (err: unknown) => string;
  isAuthError?: (err: unknown) => boolean;
  createAbortController?: () => AbortController;
};

export type PluginsStoreController = {
  getState(): PluginsStoreState;
  load(): Promise<void>;
  reset(): void;
  dispose(): void;
};

function isAbortLike(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    (err as { name?: unknown }).name === 'AbortError'
  );
}

/**
 * Generation/abort-protected manifest store logic. Stale completions and
 * aborted requests never commit; auth errors clear without retaining plugins.
 */
export function createPluginsStoreController(
  options: PluginsStoreControllerOptions,
): PluginsStoreController {
  const formatError = options.formatError ?? errorMessage;
  const createAbort =
    options.createAbortController ?? (() => new AbortController());

  let state: PluginsStoreState = { status: 'loading', plugins: [], error: null };
  let generation = 0;
  let inFlight: AbortController | null = null;
  let disposed = false;

  function commit(next: PluginsStoreState): void {
    state = next;
    try {
      options.onChange(next);
    } catch {
      // Store observers must not break load/reset flow.
    }
  }

  function abortInFlight(): void {
    const controller = inFlight;
    inFlight = null;
    if (controller !== null && !controller.signal.aborted) {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors.
      }
    }
  }

  function resetState(): void {
    generation += 1;
    abortInFlight();
    commit({ status: 'loading', plugins: [], error: null });
  }

  async function load(): Promise<void> {
    if (disposed) return;
    generation += 1;
    const gen = generation;
    abortInFlight();
    const controller = createAbort();
    inFlight = controller;
    commit({ status: 'loading', plugins: [], error: null });
    try {
      const plugins = await options.load(controller.signal);
      if (gen !== generation || disposed || controller.signal.aborted) return;
      inFlight = null;
      if (!Array.isArray(plugins)) {
        throw new Error('Invalid plugin manifest response');
      }
      commit({ status: 'ready', plugins: plugins.slice(), error: null });
    } catch (err) {
      if (gen !== generation || disposed || controller.signal.aborted) return;
      if (isAbortLike(err)) return;
      inFlight = null;
      if (options.isAuthError?.(err) === true) {
        generation += 1;
        commit({ status: 'loading', plugins: [], error: null });
        return;
      }
      commit({ status: 'error', plugins: [], error: formatError(err) });
    }
  }

  return {
    getState(): PluginsStoreState {
      return state;
    },
    load,
    reset(): void {
      if (disposed) return;
      resetState();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      generation += 1;
      abortInFlight();
    },
  };
}

// ---- Plugin view lifecycle controller ------------------------------------

export type PluginActivationState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'not-found' }
  | { status: 'ready' }
  | { status: 'error'; message: string; phase: 'module' | 'view' };

export type PluginHostHandle = {
  host: PanelHost;
  dispose(): void;
};

export type PluginControllerDom = {
  createTarget(pluginId: string): HTMLElement;
  appendTarget(target: HTMLElement): void;
  removeTarget(target: HTMLElement): void;
};

export type PluginControllerDeps = {
  css: Pick<CssLinkManager, 'acquire' | 'release'>;
  loadPluginModule: (
    entryUrl: string,
    opts: { retry: boolean },
  ) => Promise<ValidatedPluginModule | unknown>;
  createHost: (pluginId: string) => PluginHostHandle;
  dom: PluginControllerDom;
  onStateChange: (state: PluginActivationState) => void;
  logError?: (message: string, err?: unknown) => void;
  logWarn?: (message: string, err?: unknown) => void;
  formatError?: (err: unknown) => string;
};

export type PluginControllerInput = {
  manifest: PanelPluginManifest;
  rest: string;
  query: Record<string, string>;
};

export type PluginController = {
  setRoute(input: PluginControllerInput): Promise<void>;
  retry(): Promise<void>;
  deactivate(): Promise<void>;
  dispose(): Promise<void>;
  getState(): PluginActivationState;
};

function sameActivationState(
  a: PluginActivationState,
  b: PluginActivationState,
): boolean {
  if (a.status !== b.status) return false;
  if (a.status === 'error' && b.status === 'error') {
    return a.message === b.message && a.phase === b.phase;
  }
  return true;
}

type DetachedResources = {
  host: PluginHostHandle | null;
  view: PanelRouteView | null;
  target: HTMLElement | null;
  cssHref: string | null;
};

/**
 * Orchestrates the plugin client lifecycle for the active route: manifest CSS,
 * entry module load/validate/match, view factory/mount/update/unmount, host
 * disposal, cancellation, queued updates, error states, and retry.
 */
export function createPluginController(
  deps: PluginControllerDeps,
): PluginController {
  const logError =
    deps.logError ??
    ((message: string, err?: unknown) => {
      console.error(message, err);
    });
  const logWarn =
    deps.logWarn ??
    ((message: string, err?: unknown) => {
      console.warn(message, err);
    });
  const formatError = deps.formatError ?? errorMessage;
  const dom = deps.dom;
  const css = deps.css;

  let disposed = false;
  let generation = 0;
  let state: PluginActivationState = { status: 'idle' };

  let activeManifest: PanelPluginManifest | null = null;
  let validatedRoutes: CompiledPanelRoute[] | null = null;
  let matchedRoute: CompiledPanelRoute | null = null;
  let activeHost: PluginHostHandle | null = null;
  let activeView: PanelRouteView | null = null;
  let activeTarget: HTMLElement | null = null;
  let activeCssHref: string | null = null;
  let currentProps: PanelRouteProps | null = null;
  let pendingProps: PanelRouteProps | null = null;
  let mounting = false;
  let mounted = false;
  let lastFailure:
    | (PluginControllerInput & { phase: 'module' | 'view' })
    | null = null;
  let latestInput: PluginControllerInput | null = null;
  let inFlightManifestKey: string | null = null;
  let inFlightBaseInput: PluginControllerInput | null = null;
  let teardownChain: Promise<void> = Promise.resolve();
  const removedTargets = new WeakSet<object>();

  function manifestKey(manifest: PanelPluginManifest): string {
    return `${manifest.id}\u0000${manifest.client.entry}\u0000${manifest.client.css ?? ''}`;
  }

  function clearInFlight(): void {
    inFlightManifestKey = null;
    inFlightBaseInput = null;
  }

  function setState(next: PluginActivationState): void {
    if (sameActivationState(state, next)) return;
    state = next;
    deps.onStateChange(next);
  }

  function removeTargetSafely(target: HTMLElement): void {
    if (removedTargets.has(target)) return;
    removedTargets.add(target);
    try {
      dom.removeTarget(target);
    } catch (err) {
      logError('Failed to remove plugin target', err);
    }
  }

  function detachResources(): DetachedResources {
    const detached: DetachedResources = {
      host: activeHost,
      view: activeView,
      target: activeTarget,
      cssHref: activeCssHref,
    };
    activeHost = null;
    activeView = null;
    activeTarget = null;
    activeCssHref = null;
    activeManifest = null;
    validatedRoutes = null;
    matchedRoute = null;
    currentProps = null;
    pendingProps = null;
    mounting = false;
    mounted = false;
    clearInFlight();
    return detached;
  }

  async function cleanupResources(detached: DetachedResources): Promise<void> {
    if (detached.host !== null) {
      try {
        detached.host.dispose();
      } catch (err) {
        logError('Failed to dispose plugin host', err);
      }
    }
    if (detached.view !== null) {
      try {
        await detached.view.unmount();
      } catch (err) {
        logError('Failed to unmount plugin view', err);
      }
    }
    if (detached.target !== null) {
      removeTargetSafely(detached.target);
    }
    if (detached.cssHref !== null) {
      try {
        css.release(detached.cssHref);
      } catch (err) {
        logWarn('Failed to release plugin stylesheet', err);
      }
    }
  }

  function enqueueTeardown(): Promise<void> {
    const detached = detachResources();
    const next = teardownChain.then(() => cleanupResources(detached));
    teardownChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function releaseActiveCss(): void {
    const href = activeCssHref;
    activeCssHref = null;
    if (href !== null) {
      try {
        css.release(href);
      } catch (err) {
        logWarn('Failed to release plugin stylesheet', err);
      }
    }
  }

  async function handleFailure(
    err: unknown,
    phase: 'module' | 'view',
    input: PluginControllerInput,
  ): Promise<void> {
    logError('Plugin failed to load or render', err);
    lastFailure = {
      manifest: input.manifest,
      rest: input.rest,
      query: input.query,
      phase,
    };
    setState({ status: 'error', message: formatError(err), phase });
    await enqueueTeardown();
  }

  function manifestMatchesActive(manifest: PanelPluginManifest): boolean {
    return (
      activeManifest !== null &&
      manifestKey(activeManifest) === manifestKey(manifest)
    );
  }

  async function activate(
    input: PluginControllerInput,
    opts: { retryModule: boolean },
  ): Promise<void> {
    if (disposed) return;
    latestInput = input;
    const gen = ++generation;
    lastFailure = null;
    const cleanup = enqueueTeardown();
    inFlightManifestKey = manifestKey(input.manifest);
    inFlightBaseInput = input;
    setState({ status: 'loading' });
    await cleanup;
    if (gen !== generation || disposed) return;

    const { manifest } = input;
    activeManifest = manifest;

    const cssHref = manifest.client.css;
    if (cssHref !== null) {
      activeCssHref = cssHref;
      try {
        await css.acquire({ href: cssHref, pluginId: manifest.id });
      } catch (err) {
        logWarn('Failed to acquire plugin stylesheet', err);
      }
      if (gen !== generation || disposed) return;
    }

    let loaded: unknown;
    try {
      loaded = await deps.loadPluginModule(manifest.client.entry, {
        retry: opts.retryModule,
      });
    } catch (err) {
      if (gen !== generation || disposed) return;
      await handleFailure(err, 'module', latestInput ?? input);
      return;
    }
    if (gen !== generation || disposed) return;

    let validated: ValidatedPluginModule;
    try {
      validated = normalizeLoadedPlugin(loaded);
    } catch (err) {
      if (gen !== generation || disposed) return;
      await handleFailure(err, 'module', latestInput ?? input);
      return;
    }

    // Reconcile the latest requested route with the route matched for the
    // activation's base input. Same-route param/query changes queue an update
    // (applied after mount) without restarting; route-definition/manifest
    // changes restart activation with the latest input.
    const baseInput = inFlightBaseInput ?? input;
    const desiredInput = latestInput ?? baseInput;
    if (manifestKey(desiredInput.manifest) !== manifestKey(manifest)) {
      await activate(desiredInput, { retryModule: false });
      return;
    }
    const restChanged = desiredInput.rest !== baseInput.rest;
    const baseMatch = matchPluginRoutes(validated.routes, baseInput.rest);
    const desiredMatch = restChanged
      ? matchPluginRoutes(validated.routes, desiredInput.rest)
      : baseMatch;

    if (baseMatch.kind === 'matched') {
      if (
        restChanged &&
        (desiredMatch.kind !== 'matched' || desiredMatch.value !== baseMatch.value)
      ) {
        await activate(desiredInput, { retryModule: false });
        return;
      }
    } else if (restChanged && desiredMatch.kind === 'matched') {
      await activate(desiredInput, { retryModule: false });
      return;
    }

    if (baseMatch.kind !== 'matched') {
      releaseActiveCss();
      activeManifest = null;
      validatedRoutes = null;
      matchedRoute = null;
      currentProps = null;
      pendingProps = null;
      clearInFlight();
      setState({ status: 'not-found' });
      return;
    }

    const route = baseMatch.value;
    const initialProps = makeRouteProps(baseMatch.params, baseInput.query);
    const desiredParams = desiredMatch.kind === 'matched' ? desiredMatch.params : {};
    const desiredProps = makeRouteProps(desiredParams, desiredInput.query);
    validatedRoutes = validated.routes;
    matchedRoute = route;
    currentProps = initialProps;
    pendingProps = sameRouteProps(initialProps, desiredProps) ? null : desiredProps;

    let factory: PanelRouteViewFactory;
    if (route.view !== undefined) {
      factory = route.view;
    } else if (route.load !== undefined) {
      try {
        factory = await route.load();
      } catch (err) {
        if (gen !== generation || disposed) return;
        await handleFailure(err, 'view', latestInput ?? input);
        return;
      }
      if (gen !== generation || disposed) return;
      if (typeof factory !== 'function') {
        await handleFailure(
          new Error('Plugin route load() did not return a view factory'),
          'view',
          latestInput ?? input,
        );
        return;
      }
    } else {
      await handleFailure(
        new Error('Plugin route has no view factory'),
        'view',
        latestInput ?? input,
      );
      return;
    }

    let hostHandle: PluginHostHandle;
    try {
      hostHandle = deps.createHost(manifest.id);
    } catch (err) {
      if (gen !== generation || disposed) return;
      await handleFailure(err, 'view', latestInput ?? input);
      return;
    }
    activeHost = hostHandle;

    let view: PanelRouteView;
    try {
      const created = factory(hostHandle.host, initialProps);
      if (
        created === null ||
        typeof created !== 'object' ||
        typeof created.mount !== 'function' ||
        typeof created.update !== 'function' ||
        typeof created.unmount !== 'function'
      ) {
        throw new Error('Plugin view factory returned an invalid view');
      }
      view = created;
    } catch (err) {
      if (gen !== generation || disposed) return;
      await handleFailure(err, 'view', latestInput ?? input);
      return;
    }
    activeView = view;

    let target: HTMLElement;
    try {
      target = dom.createTarget(manifest.id);
      activeTarget = target;
      dom.appendTarget(target);
    } catch (err) {
      if (gen !== generation || disposed) return;
      await handleFailure(err, 'view', latestInput ?? input);
      return;
    }

    mounting = true;
    let mountFailed = false;
    let mountError: unknown;
    try {
      await view.mount(target);
    } catch (err) {
      mountFailed = true;
      mountError = err;
    }

    if (gen !== generation || disposed) {
      // Teardown owns unmount/host disposal; discard any target/DOM the stale
      // mount may have attached and unmount if the view is somehow still active.
      removeTargetSafely(target);
      if (activeView === view) {
        activeView = null;
        try {
          await view.unmount();
        } catch (err) {
          logError('Failed to unmount stale plugin view', err);
        }
      }
      return;
    }

    if (mountFailed) {
      mounting = false;
      await handleFailure(mountError, 'view', latestInput ?? input);
      return;
    }

    mounting = false;
    mounted = true;

    if (pendingProps !== null) {
      const queued = pendingProps;
      pendingProps = null;
      if (currentProps === null || !sameRouteProps(currentProps, queued)) {
        try {
          view.update(queued);
          currentProps = queued;
        } catch (err) {
          await handleFailure(err, 'view', latestInput ?? input);
          return;
        }
      }
    }

    clearInFlight();
    setState({ status: 'ready' });
  }

  async function setRoute(input: PluginControllerInput): Promise<void> {
    if (disposed) return;
    latestInput = input;
    const { manifest, rest, query } = input;
    const key = manifestKey(manifest);
    const inFlightSameManifest =
      inFlightManifestKey !== null && inFlightManifestKey === key;

    if (inFlightSameManifest) {
      if (validatedRoutes !== null && matchedRoute !== null) {
        const match = matchPluginRoutes(validatedRoutes, rest);
        if (match.kind === 'matched' && match.value === matchedRoute) {
          const nextProps = makeRouteProps(match.params, query);
          if (mounted && activeView !== null && !mounting) {
            if (currentProps !== null && sameRouteProps(currentProps, nextProps)) {
              return;
            }
            try {
              activeView.update(nextProps);
              currentProps = nextProps;
              return;
            } catch (err) {
              await handleFailure(err, 'view', input);
              return;
            }
          }
          // Activation is still pending (lazy load/host creation/mount):
          // queue the latest props and apply them after mount resolves.
          if (currentProps !== null && sameRouteProps(currentProps, nextProps)) {
            pendingProps = null;
          } else {
            pendingProps = nextProps;
          }
          return;
        }
        // Different route definition or no match -> restart activation.
        await activate(input, { retryModule: false });
        return;
      }
      // CSS/module load pending before route match is known; activation will
      // reconcile latestInput once the module is loaded.
      return;
    }

    if (inFlightManifestKey !== null) {
      // Manifest/plugin changed while another activation was in flight.
      await activate(input, { retryModule: false });
      return;
    }

    if (
      manifestMatchesActive(manifest) &&
      validatedRoutes !== null &&
      matchedRoute !== null &&
      activeHost !== null &&
      mounted
    ) {
      const match = matchPluginRoutes(validatedRoutes, rest);
      if (match.kind === 'matched' && match.value === matchedRoute) {
        const nextProps = makeRouteProps(match.params, query);
        if (currentProps !== null && sameRouteProps(currentProps, nextProps)) {
          return;
        }
        if (activeView !== null) {
          try {
            activeView.update(nextProps);
            currentProps = nextProps;
            return;
          } catch (err) {
            await handleFailure(err, 'view', input);
            return;
          }
        }
      }
    }

    await activate(input, { retryModule: false });
  }

  async function retry(): Promise<void> {
    if (disposed) return;
    const failure = lastFailure;
    if (failure === null) return;
    await activate(
      { manifest: failure.manifest, rest: failure.rest, query: failure.query },
      { retryModule: failure.phase === 'module' },
    );
  }

  async function deactivate(): Promise<void> {
    if (disposed) return;
    generation += 1;
    lastFailure = null;
    latestInput = null;
    const cleanup = enqueueTeardown();
    setState({ status: 'idle' });
    await cleanup;
  }

  function dispose(): Promise<void> {
    if (disposed) return teardownChain;
    disposed = true;
    generation += 1;
    lastFailure = null;
    latestInput = null;
    const cleanup = enqueueTeardown();
    setState({ status: 'idle' });
    return cleanup;
  }

  return {
    setRoute,
    retry,
    deactivate,
    dispose,
    getState(): PluginActivationState {
      return state;
    },
  };
}
