import { describe, expect, it } from 'vitest';
import { WritingChapter, WritingWorkDetail, WritingWorkFormat } from '../../types';
import {
  buildComposePrompt,
  buildPlanChaptersPrompt,
  buildSynopsisInlinePrompt,
  buildWorkFieldPrompt,
  buildWritingActionPrompt,
  buildWritingSystemPrompt,
  DEFAULT_WRITING_AI_CONTEXT,
  formatWritingForChat,
  WritingAiAction,
} from '../writingAi';
import { getStylePresets, getWritingFormat, isScriptFormat, WRITING_FORMATS } from '../writingFormats';
import { formatWorkExport, parseMarkdownToChapters } from '../writingHelpers';

const chapter: WritingChapter = {
  id: 'c1',
  workId: 'w1',
  title: '第一章',
  content: '我十四歲那年，第一次見血。',
  synopsis: '初陣',
  status: 'draft',
  seq: 0,
  createdAt: 1,
  updatedAt: 1,
};

function makeDetail(format: WritingWorkFormat): WritingWorkDetail {
  return {
    work: {
      id: 'w1',
      projectId: null,
      title: '馬超傳',
      kind: 'book',
      format,
      summary: '西涼錦馬超',
      stylePrompt: '第一人稱視角',
      tags: [],
      status: 'draft',
      pinned: false,
      chapterCount: 1,
      loreCount: 0,
      totalWords: 0,
      totalChars: 0,
      preview: '',
      createdAt: 1,
      updatedAt: 1,
    },
    chapters: [chapter],
    lore: [],
  };
}

function systemPrompt(format: WritingWorkFormat, includeWorkMeta = true): string {
  return buildWritingSystemPrompt({
    detail: makeDetail(format),
    activeChapter: chapter,
    prevChapter: null,
    contextOptions: { ...DEFAULT_WRITING_AI_CONTEXT, includeWorkMeta },
  }).systemPrompt;
}

const BODY_ACTIONS: WritingAiAction[] = [
  'continue',
  'draft_from_synopsis',
  'polish',
  'expand',
  'shorten',
  'rewrite',
  'convert_format',
];

describe('writingFormats 作品格式', () => {
  it('一般文稿維持原本的小說指令，不加入格式規範', () => {
    const system = systemPrompt('prose');
    expect(system).not.toContain('正文格式');
    expect(system).not.toContain('格式：');
    expect(buildWritingActionPrompt('continue', '')).toBe(
      [
        '請直接接續【目前編輯內容】的最後一段往下續寫約 400～700 字，保持一致的視角、語氣與設定集細節。',
        '請只輸出續寫的正文內容，不要重複原文結尾，也不要加上開場白或結語說明。',
      ].join('\n'),
    );
    expect(buildWritingActionPrompt('expand', '他走了。')).toContain('心理描寫');
    expect(buildPlanChaptersPrompt([])).not.toContain('玩家');
  });

  it.each([
    ['game_script', '遊戲劇本'],
    ['screenplay', '影視劇本'],
  ] as const)('%s 的系統提示詞以格式規範結尾，且不受作品資訊勾選影響', (format, name) => {
    for (const includeWorkMeta of [true, false]) {
      const system = systemPrompt(format, includeWorkMeta);
      expect(system.endsWith(getWritingFormat(format).bodySpec!)).toBe(true);
      expect(system).toContain(`【正文格式：${name}】`);
    }
    // 設定卡與大綱共用同一份系統提示詞，必須限定格式只用於正文
    expect(systemPrompt(format)).toContain('大綱、設定卡與討論回覆不適用此格式');
  });

  it.each(['game_script', 'screenplay'] as const)(
    '%s 產生正文的動作都要求劇本格式，不沿用小說指令',
    (format) => {
      const { bodyReminder, promptName } = getWritingFormat(format);
      const prompts = [
        ...BODY_ACTIONS.map((action) => buildWritingActionPrompt(action, '他走了。', '', format)),
        buildComposePrompt('夜襲', format),
      ];
      for (const prompt of prompts) {
        expect(prompt).toContain(bodyReminder);
        expect(prompt).not.toMatch(/心理描寫|視角|感官|字，保持/);
      }
      expect(buildWritingActionPrompt('draft_from_synopsis', '', '', format)).toContain(promptName);
    },
  );

  it('遊戲劇本的大綱、章節規劃與風格建議以玩家目標和選擇為主', () => {
    expect(buildSynopsisInlinePrompt('generate', '', '', 'game_script')).toContain('關鍵選擇');
    expect(buildPlanChaptersPrompt(['第一章'], '', 'game_script')).toContain('玩家目標');
    const style = buildWorkFieldPrompt('stylePrompt', {
      title: '馬超傳',
      kind: 'book',
      format: 'game_script',
      tags: [],
      summary: '',
      stylePrompt: '',
    });
    expect(style).toContain('格式：遊戲劇本');
    expect(style).not.toContain('敘事視角');
  });

  it('送到對話頁時一併帶入格式規範', () => {
    const content = (format: WritingWorkFormat) =>
      formatWritingForChat(makeDetail(format), chapter, '').attachments?.[0].content ?? '';
    expect(content('game_script')).toContain('【正文格式：遊戲劇本】');
    expect(content('prose')).not.toContain('正文格式');
  });

  it('場景標題匯出後重新匯入，不會被切成章節', () => {
    for (const { bodySpec } of WRITING_FORMATS) {
      expect(bodySpec ?? '').not.toMatch(/^#{1,2} /m);
    }
    const detail = makeDetail('game_script');
    detail.chapters = ['第一章', '第二章'].map((title, seq) => ({
      ...chapter,
      id: `c${seq}`,
      title,
      seq,
      content: '### 場景 1｜潼關｜夜\n\n馬超（低聲）：走。\n\n### 場景 2｜渡口｜夜\n\n龐德：來了。',
    }));
    const imported = parseMarkdownToChapters(
      formatWorkExport(detail, 'md', { includeOverview: false }),
      '匯入',
    );
    expect(imported.filter((c) => c.title.startsWith('場景'))).toHaveLength(0);
    expect(imported.filter((c) => /^第.章$/.test(c.title))).toHaveLength(2);
  });

  it('缺值或未知格式視為一般文稿，風格預設依格式分開', () => {
    expect(getWritingFormat(undefined).id).toBe('prose');
    expect(getWritingFormat('unknown' as WritingWorkFormat).id).toBe('prose');
    expect(isScriptFormat('prose')).toBe(false);
    expect(getStylePresets('prose').map((p) => p.id)).toContain('novel');
    expect(getStylePresets('game_script').map((p) => p.id)).not.toContain('novel');
    for (const { id } of WRITING_FORMATS) expect(getStylePresets(id).length).toBeGreaterThan(0);
  });
});
