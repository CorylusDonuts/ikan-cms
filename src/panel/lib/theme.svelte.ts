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

export const themeStore = {
  get theme(): Theme {
    return current;
  },
};

/** Sync reactive state and the root data-theme attribute with stored/OS choice. */
export function initTheme(): void {
  current = initialTheme();
  applyTheme(current);
}

/** Flip the theme, apply it to the document, and persist it. */
export function toggleTheme(): void {
  const next = otherTheme(current);
  current = next;
  applyTheme(next);
  persistTheme(browserStorage(), next);
}
