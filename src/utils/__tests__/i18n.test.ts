import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MESSAGES,
  STORAGE_KEYS,
  TranslationKey,
  readSavedLocale,
  readSavedThemeMode,
  resolveEffectiveTheme,
  saveLocale,
  saveThemeMode,
  translate,
} from '../i18n';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('i18n utilities', () => {
  let memoryStorage: Storage;

  beforeEach(() => {
    memoryStorage = createMemoryStorage();
    vi.stubGlobal('window', { localStorage: memoryStorage });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('translates keys in zh-TW and en with interpolation', () => {
    expect(translate('zh-TW', 'nav.chat')).toBe('對話');
    expect(translate('en', 'nav.chat')).toBe('Chat');
    expect(translate('zh-TW', 'logs.matchedCount', { matched: 3, total: 10 })).toBe(
      '顯示 3 / 10 筆',
    );
    expect(translate('en', 'logs.matchedCount', { matched: 3, total: 10 })).toBe(
      'Showing 3 / 10',
    );
  });

  it('resolves effective theme for dark, light, and system modes', () => {
    expect(resolveEffectiveTheme('dark', true)).toBe('dark');
    expect(resolveEffectiveTheme('light', false)).toBe('light');
    expect(resolveEffectiveTheme('system', true)).toBe('light');
    expect(resolveEffectiveTheme('system', false)).toBe('dark');
  });

  it('persists and reads locale and themeMode safely from localStorage', () => {
    expect(readSavedLocale()).toBe('zh-TW');
    expect(readSavedThemeMode()).toBe('dark');

    saveLocale('en');
    saveThemeMode('light');
    expect(memoryStorage.getItem(STORAGE_KEYS.locale)).toBe('en');
    expect(memoryStorage.getItem(STORAGE_KEYS.theme)).toBe('light');
    expect(readSavedLocale()).toBe('en');
    expect(readSavedThemeMode()).toBe('light');

    saveThemeMode('system');
    expect(readSavedThemeMode()).toBe('system');

    memoryStorage.setItem(STORAGE_KEYS.theme, 'invalid-value');
    expect(readSavedThemeMode()).toBe('dark');
  });

  it('keeps zh-TW and en dictionaries aligned in keys and interpolation placeholders', () => {
    const zhKeys = Object.keys(MESSAGES['zh-TW']).sort() as TranslationKey[];
    const enKeys = Object.keys(MESSAGES.en).sort() as TranslationKey[];
    expect(enKeys).toEqual(zhKeys);

    const extractPlaceholders = (s: string) =>
      Array.from(s.matchAll(/\{(\w+)\}/g))
        .map((m) => m[1])
        .sort();

    for (const key of zhKeys) {
      expect(MESSAGES['zh-TW'][key].length, `empty zh-TW key: ${key}`).toBeGreaterThan(0);
      if (!key.endsWith('Sub')) {
        expect(MESSAGES.en[key].length, `empty en key: ${key}`).toBeGreaterThan(0);
      }
      expect(
        extractPlaceholders(MESSAGES.en[key]),
        `placeholder mismatch for key: ${key}`,
      ).toEqual(extractPlaceholders(MESSAGES['zh-TW'][key]));
    }
  });
});
