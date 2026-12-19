// Pure theme helpers for the admin panel (no runes, no DOM globals).

export type Theme = 'light' | 'dark';

export const STORAGE_KEY = 'cms-theme';

export type ThemeStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

/** Validate a stored value as a known theme. */
export function parseTheme(value: unknown): Theme | null {
  return value === 'light' || value === 'dark' ? value : null;
}

/** Pick the stored theme when valid, otherwise follow the OS preference. */
export function resolveInitialTheme(stored: unknown, prefersDark: boolean): Theme {
  return parseTheme(stored) ?? (prefersDark ? 'dark' : 'light');
}

/** Flip between light and dark. */
export function otherTheme(theme: Theme): Theme {
  return theme === 'dark' ? 'light' : 'dark';
}

/** Read a persisted theme, tolerating unavailable or throwing storage. */
export function readStoredTheme(storage: ThemeStorage | null | undefined): Theme | null {
  if (storage === null || storage === undefined) return null;
  try {
    return parseTheme(storage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

/** Persist a theme, ignoring unavailable or throwing storage. */
export function persistTheme(
  storage: ThemeStorage | null | undefined,
  theme: Theme,
): void {
  if (storage === null || storage === undefined) return;
  try {
    storage.setItem(STORAGE_KEY, theme);
  } catch {
    // Storage may be disabled or full. The theme still applies for this page.
  }
}
