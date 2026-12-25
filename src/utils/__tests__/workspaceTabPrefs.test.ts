import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKSPACE_TAB_PREFS,
  getVisibleWorkspaceTabs,
  isDefaultWorkspaceTabPrefs,
  moveWorkspaceTab,
  normalizeWorkspaceTabPrefs,
  readWorkspaceTabPrefs,
  reorderWorkspaceTab,
  resolveFallbackProjectTab,
  saveWorkspaceTabPrefs,
  toggleWorkspaceTabVisibility,
  WORKSPACE_TABS_STORAGE_KEY,
} from '../workspaceTabPrefs';

describe('workspaceTabPrefs', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('正規化損毀、重複、未知項目並補齊新分頁', () => {
    expect(normalizeWorkspaceTabPrefs(null)).toEqual(DEFAULT_WORKSPACE_TAB_PREFS);
    expect(
      normalizeWorkspaceTabPrefs({
        order: ['writing', 'unknown', 'writing', 'chat'],
        hidden: ['music', 'music', 'invalid'],
      }),
    ).toEqual({
      order: ['writing', 'chat', 'image', 'audio', 'music', 'code'],
      hidden: ['music'],
    });
  });

  it('支援相鄰移動、拖曳重排（保留隱藏項目位置）與顯示切換', () => {
    let prefs = DEFAULT_WORKSPACE_TAB_PREFS;
    expect(isDefaultWorkspaceTabPrefs(prefs)).toBe(true);
    expect(moveWorkspaceTab(prefs, 'chat', -1)).toBe(prefs);

    prefs = moveWorkspaceTab(prefs, 'chat', 1);
    expect(prefs.order.slice(0, 3)).toEqual(['image', 'chat', 'audio']);
    expect(isDefaultWorkspaceTabPrefs(prefs)).toBe(false);

    prefs = toggleWorkspaceTabVisibility(prefs, 'audio');
    expect(prefs.hidden).toEqual(['audio']);
    expect(getVisibleWorkspaceTabs(prefs)).toEqual(['image', 'chat', 'music', 'code', 'writing']);

    prefs = reorderWorkspaceTab(prefs, 'writing', 'image');
    expect(prefs.order).toEqual(['writing', 'image', 'chat', 'audio', 'music', 'code']);
    expect(getVisibleWorkspaceTabs(prefs)).toEqual(['writing', 'image', 'chat', 'music', 'code']);

    prefs = toggleWorkspaceTabVisibility(prefs, 'audio');
    expect(prefs.hidden).toEqual([]);
  });

  it('隱藏目前分頁時回退至第一個可見創作項目，全部隱藏時回退總覽', () => {
    const partial = {
      order: ['writing', 'chat', 'image', 'audio', 'music', 'code'] as const,
      hidden: ['chat', 'image'] as const,
    };
    expect(
      resolveFallbackProjectTab('chat', { order: [...partial.order], hidden: [...partial.hidden] }),
    ).toBe('writing');
    expect(
      resolveFallbackProjectTab('music', { order: [...partial.order], hidden: [...partial.hidden] }),
    ).toBe('music');
    expect(
      resolveFallbackProjectTab('rag', { order: [...partial.order], hidden: [...partial.hidden] }),
    ).toBe('rag');

    const allHidden = {
      order: [...DEFAULT_WORKSPACE_TAB_PREFS.order],
      hidden: [...DEFAULT_WORKSPACE_TAB_PREFS.order],
    };
    expect(resolveFallbackProjectTab('writing', allHidden)).toBe('project');
  });

  it('安全讀寫 localStorage 並容錯損毀 JSON', () => {
    const custom = {
      order: ['writing', 'code', 'chat', 'image', 'audio', 'music'] as const,
      hidden: ['music'] as const,
    };
    saveWorkspaceTabPrefs({ order: [...custom.order], hidden: [...custom.hidden] });
    expect(readWorkspaceTabPrefs()).toEqual(custom);

    localStorage.setItem(WORKSPACE_TABS_STORAGE_KEY, '{not-json');
    expect(readWorkspaceTabPrefs()).toEqual(DEFAULT_WORKSPACE_TAB_PREFS);
  });
});
