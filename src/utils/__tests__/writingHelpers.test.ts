import { describe, expect, it } from 'vitest';
import { WritingWorkDetail } from '../../types';
import {
  buildIncognitoWorkSummary,
  computeTextStats,
  formatChapterExport,
  formatWorkExport,
  insertMarkdownSyntax,
  normalizeTagsInput,
  parseMarkdownToChapters,
  searchIncognitoWorks,
  sumWorkStats,
} from '../writingHelpers';

const sampleDetail: WritingWorkDetail = {
  work: {
    id: 'w1',
    projectId: null,
    title: '星海紀事',
    kind: 'book',
    format: 'prose',
    summary: '關於遠航艦隊的長篇故事',
    tags: ['科幻', '長篇'],
    status: 'draft',
    pinned: false,
    chapterCount: 2,
    loreCount: 2,
    totalWords: 0,
    totalChars: 0,
    preview: '',
    createdAt: 100,
    updatedAt: 200,
  },
  chapters: [
    {
      id: 'c2',
      workId: 'w1',
      title: '第二章 啟航',
      content: '引擎點燃 **星火**。',
      synopsis: '離開港灣',
      status: 'revising',
      seq: 1,
      createdAt: 100,
      updatedAt: 220,
    },
    {
      id: 'c1',
      workId: 'w1',
      title: '第一章 徵召',
      content: '艦長在燈塔收到密電。',
      synopsis: '收到任務',
      status: 'draft',
      seq: 0,
      createdAt: 100,
      updatedAt: 200,
    },
  ],
  lore: [
    {
      id: 'l1',
      workId: 'w1',
      category: 'character',
      title: '陳澈',
      aliases: '老船長',
      content: '熟悉航圖與星象。',
      seq: 0,
      createdAt: 100,
      updatedAt: 210,
    },
    {
      id: 'l2',
      workId: 'w1',
      category: 'world',
      title: '躍遷門',
      aliases: '',
      content: '跨越星系的古代裝置。',
      seq: 1,
      createdAt: 100,
      updatedAt: 205,
    },
  ],
};

describe('writingHelpers', () => {
  it('正確計算中英混排字數、字元數、段落數與閱讀時間', () => {
    expect(computeTextStats('')).toEqual({
      cjkChars: 0,
      latinWords: 0,
      words: 0,
      charsNoSpaces: 0,
      charsTotal: 0,
      paragraphs: 0,
      readingMinutes: 0,
    });

    const stats = computeTextStats("第一段 Hello, don't stop-motion!\n\n第二段 世界");
    expect(stats.cjkChars).toBe(8);
    expect(stats.latinWords).toBe(3);
    expect(stats.words).toBe(11);
    expect(stats.paragraphs).toBe(2);
    expect(stats.readingMinutes).toBe(1);

    const sum = sumWorkStats(sampleDetail.chapters);
    expect(sum.words).toBeGreaterThan(0);
    expect(sum.paragraphs).toBe(2);
  });

  it('正規化逗號分隔標籤（支援全形逗號與 # 前綴）', () => {
    expect(normalizeTagsInput('#科幻, Sci-Fi， sci-fi, , #')).toEqual(['科幻', 'Sci-Fi']);
  });

  it('依 Markdown 標題切分章節並忽略程式碼區塊內的 #', () => {
    const md = [
      '這是一段前言。',
      '',
      '# 第一章',
      '內容一。',
      '```bash',
      '# 這不是章節標題',
      'echo hi',
      '```',
      '',
      '# 第二章',
      '內容二。',
    ].join('\n');
    const parsed = parseMarkdownToChapters(md, '備用標題');
    expect(parsed.map((c) => c.title)).toEqual(['前言', '第一章', '第二章']);
    expect(parsed[1].content).toContain('# 這不是章節標題');

    // 只有單一標題時不拆章
    expect(parseMarkdownToChapters('# 單篇標題\n正文內容', '備用')).toEqual([
      { title: '備用', content: '# 單篇標題\n正文內容' },
    ]);

    // 沒有一級標題時，依多個二級標題切分
    const h2 = parseMarkdownToChapters('## 節一\nA\n## 節二\nB', '備用');
    expect(h2).toEqual([
      { title: '節一', content: 'A' },
      { title: '節二', content: 'B' },
    ]);
  });

  it('匯出單章與整本作品（依 seq 排序，並支援目錄與設定集附錄）', () => {
    const chMd = formatChapterExport('星海紀事', sampleDetail.chapters[1], 'md', false);
    expect(chMd).toContain('# 第一章 徵召');
    expect(chMd).toContain('> 作品：星海紀事');

    const fullMd = formatWorkExport(sampleDetail, 'md', {
      includeOverview: true,
      includeLore: true,
    });
    expect(fullMd).toContain('## 目錄');
    expect(fullMd.indexOf('## 第一章 徵召')).toBeLessThan(fullMd.indexOf('## 第二章 啟航'));
    expect(fullMd).toContain('## 設定集附錄');
    expect(fullMd).toContain('### 角色');
    expect(fullMd).toContain('#### 陳澈');
    expect(fullMd).toContain('- 別名：老船長');

    const fullTxtNoLore = formatWorkExport(sampleDetail, 'txt', {
      includeOverview: false,
      includeLore: false,
    });
    expect(fullTxtNoLore).not.toContain('設定集附錄');
    expect(fullTxtNoLore).not.toContain('**星火**');
    expect(fullTxtNoLore).toContain('星火');
  });

  it('無痕摘要重算與全文搜尋命中作品、章節、設定集', () => {
    const summary = buildIncognitoWorkSummary(sampleDetail);
    expect(summary.chapterCount).toBe(2);
    expect(summary.loreCount).toBe(2);
    expect(summary.totalWords).toBeGreaterThan(0);

    expect(searchIncognitoWorks([sampleDetail], '   ')).toEqual([]);
    const hits = searchIncognitoWorks([sampleDetail], '航');
    expect(hits.some((h) => h.targetKind === 'work')).toBe(true);
    expect(hits.some((h) => h.targetKind === 'chapter' && h.targetId === 'c2')).toBe(true);
    expect(hits.some((h) => h.targetKind === 'lore' && h.targetId === 'l1')).toBe(true);
  });

  it('Markdown 工具列正確包覆選取文字與插入區塊', () => {
    expect(insertMarkdownSyntax('hello world', 6, 11, 'bold')).toEqual({
      value: 'hello **world**',
      selectionStart: 8,
      selectionEnd: 13,
    });
    expect(insertMarkdownSyntax('第一行\n第二行', 4, 7, 'heading').value).toBe('第一行\n## 第二行');
    expect(insertMarkdownSyntax('abc', 3, 3, 'rule').value).toBe('abc\n\n---\n\n');
    expect(insertMarkdownSyntax('line', 0, 4, 'code').value).toBe('```\nline\n```\n');
  });
});
