// Reactive theme state for the admin panel. Pure logic lives in theme.ts.
import {
  otherTheme,
  persistTheme,
  readStoredTheme,
  resolveInitialTheme,
} from './theme.ts';
import type { Theme, ThemeStorage } from './theme.ts';

function browserStorage(): ThemeStorage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

function prefersDark(): boolean {
  try {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  } catch {
    return false;
  }
}

function applyTheme(theme: Theme): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = theme;
  }
}

function initialTheme(): Theme {
  return resolveInitialTheme(readStoredTheme(browserStorage()), prefersDark());
}

let current = $state<Theme>(initialTheme());
const themeListeners = new Set<(theme: Theme) => void>();

function notifyTheme(theme: Theme): void {
  for (const listener of [...themeListeners]) {
    try {
      listener(theme);
    } catch (err) {
      console.error('[panel theme] subscriber failed', err);
    }
  }
}

export const themeStore = {
  get theme(): Theme {
    return current;
  },
};

/**
 * Subscribe to future actual theme changes (including toggles). Does not call
 * immediately; returns an idempotent unsubscribe. Subscriber errors are isolated.
 */
export function subscribeTheme(callback: (theme: Theme) => void): () => void {
  themeListeners.add(callback);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    themeListeners.delete(callback);
  };
}

/** Sync reactive state and the root data-theme attribute with stored/OS choice. */
export function initTheme(): void {
  const previous = current;
  const next = initialTheme();
  current = next;
  applyTheme(next);
  if (next !== previous) notifyTheme(next);
}

/** Flip the theme, apply it to the document, and persist it. */
export function toggleTheme(): void {
  const next = otherTheme(current);
  if (next === current) return;
  current = next;
  applyTheme(next);
  persistTheme(browserStorage(), next);
  notifyTheme(next);
}
