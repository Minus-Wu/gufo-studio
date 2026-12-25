import { describe, expect, it } from 'vitest';
import { WritingWorkDetail } from '../../types';
import {
  buildWritingActionPrompt,
  buildWritingSystemPrompt,
  DEFAULT_WRITING_AI_CONTEXT,
  findMentionedLoreIds,
  formatWritingForChat,
  parseExtractedLoreDraft,
} from '../writingAi';

const detail: WritingWorkDetail = {
  work: {
    id: 'w1',
    projectId: 'p1',
    title: '霧都手札',
    kind: 'book',
    summary: '蒸氣龐克懸疑小說',
    stylePrompt: '第三人稱限知視角，冷冽簡潔。',
    tags: ['懸疑', '蒸氣龐克'],
    status: 'draft',
    pinned: false,
    chapterCount: 2,
    loreCount: 2,
    totalWords: 20,
    totalChars: 20,
    preview: '',
    createdAt: 1,
    updatedAt: 2,
  },
  chapters: [
    {
      id: 'c1',
      workId: 'w1',
      title: '第一章 港霧',
      content: '港口夜霧濃厚，警鐘忽響。',
      synopsis: '引出案件',
      status: 'completed',
      seq: 0,
      createdAt: 1,
      updatedAt: 2,
    },
    {
      id: 'c2',
      workId: 'w1',
      title: '第二章 鐘塔',
      content: '阿硯推開鐵門，發現齒輪停擺。',
      synopsis: '鐘塔搜查',
      status: 'draft',
      seq: 1,
      createdAt: 1,
      updatedAt: 2,
    },
  ],
  lore: [
    {
      id: 'l1',
      workId: 'w1',
      category: 'character',
      title: '林硯',
      aliases: '阿硯, 鐘塔偵探',
      content: '擅長密碼學與機械修復。',
      seq: 0,
      createdAt: 1,
      updatedAt: 2,
    },
    {
      id: 'l2',
      workId: 'w1',
      category: 'location',
      title: '黑曜碼頭',
      aliases: '',
      content: '走私船常停靠的舊港區。',
      seq: 1,
      createdAt: 1,
      updatedAt: 2,
    },
  ],
};

describe('writingAi', () => {
  it('偵測章節內文中提及的設定卡（含別名）', () => {
    const mentioned = findMentionedLoreIds(detail.lore, '阿硯走向鐘塔');
    expect(mentioned.has('l1')).toBe(true);
    expect(mentioned.has('l2')).toBe(false);
  });

  it('依勾選選項組裝系統提示詞並估算 token', () => {
    const full = buildWritingSystemPrompt({
      projectInstructions: '避免現代網路流行語',
      detail,
      activeChapter: detail.chapters[1],
      prevChapter: detail.chapters[0],
      contextOptions: DEFAULT_WRITING_AI_CONTEXT,
    });
    expect(full.systemPrompt).toContain('避免現代網路流行語');
    expect(full.systemPrompt).toContain('第三人稱限知視角');
    expect(full.systemPrompt).toContain('林硯');
    expect(full.systemPrompt).toContain('黑曜碼頭');
    expect(full.systemPrompt).toContain('第一章 港霧');
    expect(full.systemPrompt).toContain('第二章 鐘塔');
    expect(full.estimatedTokens).toBeGreaterThan(20);

    const selective = buildWritingSystemPrompt({
      detail,
      activeChapter: detail.chapters[1],
      prevChapter: detail.chapters[0],
      contextOptions: {
        ...DEFAULT_WRITING_AI_CONTEXT,
        includeProjectInstructions: false,
        includePrevChapter: false,
        selectedLoreIds: ['l1'],
      },
    });
    expect(selective.systemPrompt).toContain('林硯');
    expect(selective.systemPrompt).not.toContain('黑曜碼頭');
    expect(selective.systemPrompt).not.toContain('第一章 港霧');
  });

  it('產生各類創作快捷動作提示詞', () => {
    expect(buildWritingActionPrompt('continue', '')).toContain('直接接續');
    expect(buildWritingActionPrompt('polish', '這句很平淡。')).toContain('這句很平淡。');
    expect(buildWritingActionPrompt('rewrite', '原句', '改成懸疑語氣')).toContain('懸疑語氣');
    expect(buildWritingActionPrompt('custom', '選段', '解釋伏筆')).toContain('【目前選取段落】');
  });

  it('打包送到對話頁與解析設定卡草稿', () => {
    const payload = formatWritingForChat(detail, detail.chapters[1], '阿硯推開鐵門');
    expect(payload.prompt).toContain('霧都手札');
    expect(payload.prompt).toContain('阿硯推開鐵門');
    expect(payload.attachments?.[0]?.name).toBe('霧都手札-第二章 鐘塔.md');
    expect(payload.attachments?.[0]?.content).toContain('第三人稱限知視角');

    const lore = parseExtractedLoreDraft(
      '分類：角色\n標題：蘇曼\n別名：紅傘夫人\n\n神秘的鐘錶收藏家。',
      '備用標題',
    );
    expect(lore.category).toBe('character');
    expect(lore.title).toBe('蘇曼');
    expect(lore.aliases).toBe('紅傘夫人');
  });
});
