import { describe, expect, it } from 'vitest';
import {
  WritingChapter,
  WritingLoreEntry,
  WritingSharedLoreEntry,
  WritingWorkDetail,
} from '../../types';
import {
  buildWritingSystemPrompt,
  DEFAULT_WRITING_AI_CONTEXT,
  MAX_SHARED_LORE_CHARS,
  planSharedLore,
  WritingAiContextOptions,
} from '../writingAi';
import { searchIncognitoWorks } from '../writingHelpers';

function shared(
  id: string,
  title: string,
  content: string,
  extra: Partial<WritingSharedLoreEntry> = {},
): WritingSharedLoreEntry {
  return {
    id,
    projectId: 'p1',
    category: 'character',
    title,
    aliases: '',
    content,
    seq: 0,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

const chapter: WritingChapter = {
  id: 'c1',
  workId: 'w1',
  title: '第一章',
  content: '孟德望著江面。',
  synopsis: '',
  status: 'draft',
  seq: 0,
  createdAt: 1,
  updatedAt: 1,
};

function detail(lore: WritingLoreEntry[] = []): WritingWorkDetail {
  return {
    work: {
      id: 'w1',
      projectId: 'p1',
      title: '馬超傳',
      kind: 'book',
      format: 'game_script',
      summary: '',
      stylePrompt: '',
      tags: [],
      status: 'draft',
      pinned: false,
      chapterCount: 1,
      loreCount: lore.length,
      totalWords: 0,
      totalChars: 0,
      preview: '',
      createdAt: 1,
      updatedAt: 1,
    },
    chapters: [chapter],
    lore,
  };
}

function build(
  sharedLore: WritingSharedLoreEntry[],
  lore: WritingLoreEntry[] = [],
  options: Partial<WritingAiContextOptions> = {},
) {
  return buildWritingSystemPrompt({
    detail: detail(lore),
    sharedLore,
    activeChapter: chapter,
    prevChapter: null,
    contextOptions: { ...DEFAULT_WRITING_AI_CONTEXT, ...options },
  });
}

describe('共用設定集的 AI 脈絡', () => {
  const caoCao = shared('s1', '曹操', '魏王', { aliases: '孟德' });
  const ownMaChao: WritingLoreEntry = {
    ...shared('l1', '馬超', '西涼錦馬超'),
    workId: 'w1',
  };

  it('共用設定排在作品設定集之前，格式規範仍在最後', () => {
    const { systemPrompt, namesOnlyLoreIds } = build([caoCao], [ownMaChao]);
    const order = ['【共用設定集】', '【相關設定集】', '【目前編輯內容】', '【正文格式：遊戲劇本】'].map(
      (mark) => systemPrompt.indexOf(mark),
    );
    expect(order.every((pos) => pos >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(systemPrompt).toContain('- [角色] 曹操（別名：孟德）：魏王');
    expect(namesOnlyLoreIds).toEqual([]);
  });

  it('沒有共用設定或取消勾選時，提示詞與沒有這項功能時相同', () => {
    const baseline = build([], [ownMaChao]).systemPrompt;
    expect(baseline).not.toContain('共用設定');
    expect(build([caoCao], [ownMaChao], { includeSharedLore: false }).systemPrompt).toBe(baseline);
    expect(build([caoCao], [ownMaChao], { excludedLoreIds: ['s1'] }).systemPrompt).toBe(baseline);
  });

  it('作品有同名設定卡時只送作品的版本', () => {
    const { systemPrompt } = build([shared('s2', ' 馬超 ', '共用版本'), caoCao], [ownMaChao]);
    expect(systemPrompt).toContain('西涼錦馬超');
    expect(systemPrompt).not.toContain('共用版本');
    expect(systemPrompt).toContain('曹操');
  });

  it('排除清單只影響列出的卡片，其他作品的設定卡照常送出', () => {
    const other: WritingLoreEntry = { ...ownMaChao, id: 'l2', title: '龐德', content: '白馬將軍' };
    expect(build([], [other], { excludedLoreIds: ['l1'] }).systemPrompt).toContain('白馬將軍');
  });

  it('超過字數上限時優先送出被提及的卡與世界觀，其餘只列名稱', () => {
    const long = '長'.repeat(MAX_SHARED_LORE_CHARS / 2 - 100);
    const cards = [
      shared('a', '劉備', long),
      shared('b', '曹操', long, { aliases: '孟德' }),
      shared('c', '漢末局勢', long, { category: 'world' }),
      shared('d', '孫權', long),
    ];
    const plan = planSharedLore(cards, chapter.content);
    expect(plan.full.map((c) => c.id)).toEqual(['b', 'c']);
    expect(plan.namesOnly.map((c) => c.id)).toEqual(['a', 'd']);

    const { systemPrompt, namesOnlyLoreIds } = build(cards);
    expect(namesOnlyLoreIds).toEqual(['a', 'd']);
    expect(systemPrompt).toContain('不可自行編造細節）：劉備、孫權');
    expect(systemPrompt.split(long)).toHaveLength(3);
  });

  it('單張卡片超過上限時節錄內容，不會整張略過', () => {
    const huge = shared('a', '曹操', '甲'.repeat(MAX_SHARED_LORE_CHARS * 2));
    const { systemPrompt, namesOnlyLoreIds } = build([huge]);
    expect(namesOnlyLoreIds).toEqual([]);
    expect(systemPrompt).toContain('- [角色] 曹操：甲');
    expect(systemPrompt.split('甲').length - 1).toBe(MAX_SHARED_LORE_CHARS);
  });

  it('無痕模式的搜尋也能找到共用設定卡', () => {
    expect(searchIncognitoWorks([], '孟德', [caoCao])).toEqual([
      expect.objectContaining({ workId: null, targetKind: 'shared_lore', targetId: 's1' }),
    ]);
  });
});
