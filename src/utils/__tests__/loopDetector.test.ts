import { describe, expect, it } from 'vitest';
import {
  createLoopWatcher,
  detectLoop,
  findRepeatingTail,
  hasRepetitiveSegments,
  trimRepeatedAnswer,
} from '../loopDetector';

const lines = (count: number, render: (i: number) => string) =>
  Array.from({ length: count }, (_, i) => render(i)).join('\n');

describe('偵測重複迴圈', () => {
  it('思考內容由同一段文字原樣重複時判定為迴圈', () => {
    const reasoning = '先分析題目。\n' + 'Wait, let me check the condition again. '.repeat(30);
    expect(detectLoop(reasoning, '')).toBe('reasoning');
    expect(detectLoop('好的，再想一次這個問題。'.repeat(80), '')).toBe('reasoning');
  });

  it('幾句話交錯出現時也能判定', () => {
    const phrases = [
      'Actually, the answer should be forty two.',
      'Wait, I need to double check that again.',
      'Let me reconsider the original constraint.',
      'Hmm, that does not quite add up here.',
    ];
    // 以固定但不具週期的順序挑句子
    const reasoning = lines(90, (i) => phrases[(i * i + i + 1) % phrases.length]);
    expect(hasRepetitiveSegments(reasoning)).toBe(true);
    expect(detectLoop(reasoning, '')).toBe('reasoning');
  });

  it('次數或長度不足時不判定', () => {
    expect(detectLoop('Wait, let me check. '.repeat(4), '')).toBeNull();
    expect(findRepeatingTail('abc'.repeat(100), { minChars: 800, minRepeats: 5 })).toBeNull();
  });

  it.each([
    [
      '一般的長篇思考',
      lines(120, (i) => `步驟 ${i}：檢查第 ${i} 個元素是否大於前一個，結果記為 ${i * 7}。`),
    ],
    [
      '結構相似的程式碼',
      lines(120, (i) => `  const value${i} = computeSomething(input, ${i});`),
    ],
    [
      '編號清單與偶爾的自我檢查',
      lines(120, (i) =>
        i % 6 === 0
          ? 'Wait, let me double check this part.'
          : `${i}. Consider the edge case where n equals ${i * 3}.`,
      ),
    ],
    [
      '逐列驗算後接相同的結語',
      lines(
        160,
        (i) => (i % 2 === 0 ? `Row ${i}: ${i}+1` : 'This value is within the expected range.'),
      ),
    ],
  ])('不誤判%s', (_name, reasoning) => {
    expect(detectLoop(reasoning, '')).toBeNull();
  });

  it('正文的門檻較高，表格與重複的資料列不誤判', () => {
    const table =
      '| 名稱 | 狀態 |\n| --- | --- |\n' + lines(100, (i) => `| 項目 ${i} | 完成 |`);
    expect(detectLoop('', table)).toBeNull();
    expect(detectLoop('', '啦啦啦啦啦啦啦啦啦啦\n'.repeat(60))).toBeNull();
    expect(detectLoop('', '這一句話會一直不斷地重複下去。\n'.repeat(300))).toBe('content');
  });

  it('開始回答後不再檢查思考內容', () => {
    const reasoning = 'Wait, let me check the condition again. '.repeat(30);
    expect(detectLoop(reasoning, '答案是 42。')).toBeNull();
  });

  it('監看器每累積一段新文字才檢查', () => {
    const watch = createLoopWatcher();
    const loop = '重新檢查一次這個條件是否成立。'.repeat(100);
    expect(watch(loop, '')).toBe('reasoning');
    expect(watch(loop + '短', '')).toBeNull();
    expect(watch(loop + '重新檢查一次這個條件是否成立。'.repeat(40), '')).toBe('reasoning');
  });

  it('重複的回答只保留一份', () => {
    const unit = '這一句話會一直不斷地重複下去。\n';
    const trimmed = trimRepeatedAnswer('開頭說明。\n' + unit.repeat(300));
    expect(trimmed.startsWith('開頭說明。')).toBe(true);
    expect(trimmed.length).toBeLessThan(unit.length * 2 + 10);
    expect(trimRepeatedAnswer('正常的回答')).toBe('正常的回答');
  });
});
