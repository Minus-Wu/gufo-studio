import { describe, expect, it } from 'vitest';
import { computeInlineDiff, findPassageRange, summarizeDiffStats } from '../writingDiff';

describe('writingDiff', () => {
  it('對相同文字回傳單一 same 片段', () => {
    expect(computeInlineDiff('霧氣籠罩港口。', '霧氣籠罩港口。')).toEqual([
      { kind: 'same', text: '霧氣籠罩港口。' },
    ]);
  });

  it('正確計算中英文混合改寫差異與統計', () => {
    const before = '霧氣籠罩港口，hello world。';
    const after = '濃霧籠罩舊港口，hello studio。';
    const segments = computeInlineDiff(before, after);
    // 重組必須精準還原修改前與修改後全文
    expect(segments.filter((s) => s.kind !== 'add').map((s) => s.text).join('')).toBe(before);
    expect(segments.filter((s) => s.kind !== 'del').map((s) => s.text).join('')).toBe(after);
    expect(segments.some((s) => s.kind === 'del' && s.text.includes('氣'))).toBe(true);
    expect(segments.some((s) => s.kind === 'add' && s.text.includes('濃'))).toBe(true);
    expect(segments.some((s) => s.kind === 'del' && s.text === 'world')).toBe(true);
    expect(segments.some((s) => s.kind === 'add' && s.text === 'studio')).toBe(true);
    const stats = summarizeDiffStats(segments);
    expect(stats.added).toBeGreaterThan(0);
    expect(stats.removed).toBeGreaterThan(0);
  });

  it('支援空字串新增與刪除', () => {
    expect(computeInlineDiff('', '新增內容')).toEqual([{ kind: 'add', text: '新增內容' }]);
    expect(computeInlineDiff('舊內容', '')).toEqual([{ kind: 'del', text: '舊內容' }]);
  });

  it('超長文本自動降級仍能回傳合理結果', () => {
    const a = '第1行內容。\n'.repeat(260) + '結尾甲';
    const b = '第1行內容。\n'.repeat(260) + '結尾乙';
    const segments = computeInlineDiff(a, b);
    expect(segments.some((s) => s.kind === 'del' && s.text.includes('甲'))).toBe(true);
    expect(segments.some((s) => s.kind === 'add' && s.text.includes('乙'))).toBe(true);
  });

  it('findPassageRange 支援精確與 trim 比對', () => {
    const content = '開場白。\n\n夜風吹過碼頭，燈塔熄滅了。\n\n結尾。';
    expect(findPassageRange(content, '夜風吹過碼頭')).toEqual({ start: 6, end: 12 });
    expect(findPassageRange(content, '  燈塔熄滅了  ')).toEqual({ start: 13, end: 18 });
    expect(findPassageRange(content, '不存在的句子')).toBeNull();
  });
});
