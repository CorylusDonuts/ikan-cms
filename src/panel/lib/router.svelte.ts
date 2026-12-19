// Reactive panel router (History API under the injected base path).
// Pure routing logic lives in router.ts; this module only wires browser state.
import { basePath, panelUrl, stripBase } from './base.ts';
import { matchPanelRoute } from './router.ts';
import type { PanelRoute } from './router.ts';

export type RouterState = {
  route: PanelRoute;
  subPath: string;
  href: string;
};

function readLocation(): RouterState {
  if (typeof window === 'undefined' || typeof window.location === 'undefined') {
    return { route: matchPanelRoute('/'), subPath: '/', href: '/' };
  }
  const base = basePath();
  const subPath = stripBase(window.location.pathname, base);
  const search = window.location.search;
  const href = `${subPath}${search}`;
  return {
    route: matchPanelRoute(href),
    subPath,
    href,
  };
}

let state = $state<RouterState>(readLocation());

export const router = {
  get route(): PanelRoute {
    return state.route;
  },
  get subPath(): string {
    return state.subPath;
  },
  get href(): string {
    return state.href;
  },
};

function applyState(next: RouterState): void {
  state = next;
}

/** Re-read the current browser location into reactive state. */
export function syncFromLocation(): void {
  applyState(readLocation());
}

/**
 * Navigate to an internal panel path (without the base prefix), e.g. "/tables/x".
 * Query strings are allowed in `to`.
 */
export function navigate(to: string, opts: { replace?: boolean } = {}): void {
  const base = basePath();
  const target = panelUrl(base, to);
  if (typeof window !== 'undefined' && typeof window.history !== 'undefined') {
    if (opts.replace === true) window.history.replaceState(null, '', target);
    else window.history.pushState(null, '', target);
    applyState(readLocation());
    return;
  }
  // Non-browser fallback (should only be exercised in tests/dev tooling).
  const url = new URL(to.startsWith('/') ? to : `/${to}`, 'http://localhost');
  const href = `${url.pathname}${url.search}`;
  applyState({ route: matchPanelRoute(href), subPath: url.pathname, href });
}

/** Intercept same-origin internal anchor clicks for SPA navigation. */
export function handleLinkClick(event: MouseEvent): void {
  if (event.defaultPrevented) return;
  if (event.button !== 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (typeof window === 'undefined' || typeof HTMLAnchorElement === 'undefined') return;

  const current = event.currentTarget;
  let anchor: HTMLAnchorElement | null = null;
  if (current instanceof HTMLAnchorElement) {
    anchor = current;
  } else if (event.target instanceof Element) {
    anchor = event.target.closest('a');
  }
  if (anchor === null) return;
  if (anchor.target !== '' && anchor.target !== '_self') return;
  if (anchor.hasAttribute('download')) return;

  const rawHref = anchor.getAttribute('href');
  if (rawHref === null || rawHref === '') return;
  if (
    rawHref.startsWith('#') ||
    rawHref.startsWith('mailto:') ||
    rawHref.startsWith('tel:') ||
    rawHref.startsWith('javascript:')
  ) {
    return;
  }

  const url = new URL(anchor.href, window.location.origin);
  if (url.origin !== window.location.origin) return;

  const base = basePath();
  if (base !== '/' && url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
    return;
  }

  event.preventDefault();
  const sub = stripBase(url.pathname, base);
  navigate(`${sub}${url.search}`);
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('popstate', () => {
    syncFromLocation();
  });
}
