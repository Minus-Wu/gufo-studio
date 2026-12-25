import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROJECT_TAB_PREFS,
  getVisibleCreationTabs,
  getVisibleProjectTabs,
  isDefaultProjectTabPrefs,
  moveProjectTab,
  normalizeProjectTabPrefs,
  reorderProjectTab,
  resolveFallbackProjectTab,
  toggleProjectTabVisibility,
} from '../workspaceTabPrefs';

describe('workspaceTabPrefs（依專案獨立，含總覽）', () => {
  it('正規化損毀、重複、未知項目，補齊缺少分頁並至少保留 1 個可見分頁', () => {
    expect(normalizeProjectTabPrefs(null)).toEqual(DEFAULT_PROJECT_TAB_PREFS);
    expect(
      normalizeProjectTabPrefs({
        order: ['writing', 'unknown', 'writing', 'chat'],
        hidden: ['project', 'music', 'music', 'invalid'],
      }),
    ).toEqual({
      order: ['writing', 'chat', 'project', 'image', 'audio', 'music', 'code'],
      hidden: ['project', 'music'],
    });

    const allHidden = normalizeProjectTabPrefs({
      order: ['code', 'writing'],
      hidden: DEFAULT_PROJECT_TAB_PREFS.order,
    });
    expect(allHidden.order[0]).toBe('code');
    expect(allHidden.hidden).not.toContain('code');
    expect(getVisibleProjectTabs(allHidden)).toEqual(['code']);
  });

  it('支援移動與拖曳「總覽」、隱藏「總覽」並禁止關閉最後一個可見項目', () => {
    let prefs = DEFAULT_PROJECT_TAB_PREFS;
    expect(isDefaultProjectTabPrefs(prefs)).toBe(true);
    expect(moveProjectTab(prefs, 'project', -1)).toEqual(prefs);

    prefs = moveProjectTab(prefs, 'project', 1);
    expect(prefs.order.slice(0, 3)).toEqual(['chat', 'project', 'image']);
    expect(isDefaultProjectTabPrefs(prefs)).toBe(false);

    prefs = toggleProjectTabVisibility(prefs, 'project');
    expect(getVisibleProjectTabs(prefs)).toEqual([
      'chat',
      'image',
      'audio',
      'music',
      'code',
      'writing',
    ]);
    expect(getVisibleCreationTabs(prefs)).toEqual([
      'chat',
      'image',
      'audio',
      'music',
      'code',
      'writing',
    ]);

    prefs = reorderProjectTab(prefs, 'writing', 'chat');
    expect(prefs.order.slice(0, 3)).toEqual(['writing', 'chat', 'project']);

    // 隱藏直到只剩 writing
    for (const tab of ['chat', 'image', 'audio', 'music', 'code'] as const) {
      prefs = toggleProjectTabVisibility(prefs, tab);
    }
    expect(getVisibleProjectTabs(prefs)).toEqual(['writing']);
    // 嘗試關閉最後一個可見項目會被擋下
    const blocked = toggleProjectTabVisibility(prefs, 'writing');
    expect(getVisibleProjectTabs(blocked)).toEqual(['writing']);
  });

  it('隱藏目前分頁（含總覽）時回退至該專案第一個可見分頁', () => {
    const prefs = {
      order: ['writing', 'project', 'chat', 'image', 'audio', 'music', 'code'] as const,
      hidden: ['project', 'chat'] as const,
    };
    const normalized = { order: [...prefs.order], hidden: [...prefs.hidden] };
    expect(resolveFallbackProjectTab('project', normalized)).toBe('writing');
    expect(resolveFallbackProjectTab('chat', normalized)).toBe('writing');
    expect(resolveFallbackProjectTab('music', normalized)).toBe('music');
    expect(resolveFallbackProjectTab('rag', normalized)).toBe('rag');
  });
});
