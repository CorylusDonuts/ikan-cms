import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STORAGE_KEY,
  otherTheme,
  parseTheme,
  persistTheme,
  readStoredTheme,
  resolveInitialTheme,
} from '../src/panel/lib/theme.ts';
import type { ThemeStorage } from '../src/panel/lib/theme.ts';

function memoryStorage(initial: Record<string, string> = {}): ThemeStorage {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return map.get(key) ?? null;
    },
    setItem(key, value) {
      map.set(key, value);
    },
  };
}

test('theme: parseTheme accepts only light and dark', () => {
  assert.equal(parseTheme('light'), 'light');
  assert.equal(parseTheme('dark'), 'dark');
  assert.equal(parseTheme('system'), null);
  assert.equal(parseTheme(''), null);
  assert.equal(parseTheme(null), null);
  assert.equal(parseTheme(undefined), null);
  assert.equal(parseTheme(1), null);
});

test('theme: resolveInitialTheme prefers stored value then OS preference', () => {
  assert.equal(resolveInitialTheme('dark', false), 'dark');
  assert.equal(resolveInitialTheme('light', true), 'light');
  assert.equal(resolveInitialTheme('bogus', true), 'dark');
  assert.equal(resolveInitialTheme(null, true), 'dark');
  assert.equal(resolveInitialTheme(undefined, false), 'light');
});

test('theme: otherTheme flips light and dark', () => {
  assert.equal(otherTheme('light'), 'dark');
  assert.equal(otherTheme('dark'), 'light');
});

test('theme: storage helpers round-trip and use the cms-theme key', () => {
  const storage = memoryStorage();
  assert.equal(STORAGE_KEY, 'cms-theme');
  assert.equal(readStoredTheme(storage), null);
  persistTheme(storage, 'dark');
  assert.equal(storage.getItem('cms-theme'), 'dark');
  assert.equal(readStoredTheme(storage), 'dark');
  persistTheme(storage, 'light');
  assert.equal(readStoredTheme(storage), 'light');
});

test('theme: storage helpers ignore invalid values and unavailable storage', () => {
  const invalid = memoryStorage({ [STORAGE_KEY]: 'sepia' });
  assert.equal(readStoredTheme(invalid), null);
  assert.equal(readStoredTheme(null), null);
  assert.equal(readStoredTheme(undefined), null);
  persistTheme(null, 'dark');
  persistTheme(undefined, 'dark');

  const throwing: ThemeStorage = {
    getItem() {
      throw new Error('storage blocked');
    },
    setItem() {
      throw new Error('storage blocked');
    },
  };
  assert.equal(readStoredTheme(throwing), null);
  assert.doesNotThrow(() => persistTheme(throwing, 'dark'));
});
