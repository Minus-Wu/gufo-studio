/**
 * 偵測模型陷入重複輸出的迴圈（常見於 Qwen 的思考過程）。
 *
 * 只看串流文字的尾段，兩種判斷：
 * 1. 尾段由同一段文字原樣重複多次。
 * 2. 尾段的句子大多是彼此重複的少數幾句（順序可能交錯）。
 *
 * 寧可漏判也不誤判：漏掉的情況由思考長度上限與手動「略過思考」處理。
 */

export interface RepetitionLimits {
  /** 重複部分至少要有這麼多字元。 */
  minChars: number;
  /** 至少重複這麼多次。 */
  minRepeats: number;
}

export interface RepeatingTail {
  /** 重複單位的長度。 */
  period: number;
  /** 重複部分在全文中的起點。 */
  start: number;
}

const REASONING_LIMITS: RepetitionLimits = { minChars: 800, minRepeats: 5 };
/** 正文可能合理地重複（表格、資料、歌詞），門檻高得多。 */
const ANSWER_LIMITS: RepetitionLimits = { minChars: 3000, minRepeats: 10 };

const WINDOW_CHARS = 8000;
const CHECK_INTERVAL_CHARS = 400;

const SEGMENT_MIN_CHARS = 16;
const SEGMENT_WINDOW = 80;
const SEGMENT_MIN_COUNT = 48;
const SEGMENT_MAX_UNIQUE_RATIO = 0.3;

/** Z 演算法：z[i] 為 s 與 s.slice(i) 的最長共同前綴長度。 */
function zFunction(s: string): Int32Array {
  const z = new Int32Array(s.length);
  let left = 0;
  let right = 0;
  for (let i = 1; i < s.length; i++) {
    if (i < right) z[i] = Math.min(right - i, z[i - left]);
    while (i + z[i] < s.length && s[z[i]] === s[i + z[i]]) z[i]++;
    if (i + z[i] > right) {
      left = i;
      right = i + z[i];
    }
  }
  return z;
}

/** 尾段是否由同一段文字重複構成。 */
export function findRepeatingTail(text: string, limits: RepetitionLimits): RepeatingTail | null {
  if (text.length < limits.minChars) return null;
  const tail = text.slice(-WINDOW_CHARS);
  // 反轉後，「尾段具有週期 p」就是「前綴具有週期 p」
  const reversed = tail.split('').reverse().join('');
  const z = zFunction(reversed);
  const maxPeriod = Math.floor(tail.length / limits.minRepeats);
  for (let period = 1; period <= maxPeriod; period++) {
    const covered = period + z[period];
    if (covered >= limits.minChars && covered >= period * limits.minRepeats) {
      return { period, start: text.length - covered };
    }
  }
  return null;
}

/** 最近的句子是否大多彼此重複。 */
export function hasRepetitiveSegments(text: string): boolean {
  const all = text
    .slice(-WINDOW_CHARS * 2)
    .split(/\n+|(?<=[。！？])|(?<=[.!?])\s+/)
    .map((segment) => segment.trim().replace(/\s+/g, ' ').toLowerCase())
    .filter(Boolean);
  const longIndexes = all.flatMap((segment, i) =>
    segment.length >= SEGMENT_MIN_CHARS ? [i] : [],
  );
  const recent = longIndexes.slice(-SEGMENT_WINDOW);
  if (recent.length < SEGMENT_MIN_COUNT) return false;
  const segments = recent.map((i) => all[i]);
  if (new Set(segments).size > segments.length * SEGMENT_MAX_UNIQUE_RATIO) return false;
  // 連短句一起再算一次：逐項驗算時，相異的短行配上相同的結語不算迴圈
  const span = all.slice(recent[0]);
  return new Set(span).size <= span.length * SEGMENT_MAX_UNIQUE_RATIO;
}

export type LoopKind = 'reasoning' | 'content';

export function detectLoop(reasoning: string, content: string): LoopKind | null {
  // 已經開始回答就不再檢查思考內容
  if (content.length === 0) {
    if (findRepeatingTail(reasoning, REASONING_LIMITS) || hasRepetitiveSegments(reasoning)) {
      return 'reasoning';
    }
    return null;
  }
  return findRepeatingTail(content, ANSWER_LIMITS) ? 'content' : null;
}

/** 串流中使用：每累積一段新文字才檢查一次。 */
export function createLoopWatcher() {
  let checkedAt = 0;
  return (reasoning: string, content: string): LoopKind | null => {
    const length = reasoning.length + content.length;
    if (length - checkedAt < CHECK_INTERVAL_CHARS) return null;
    checkedAt = length;
    return detectLoop(reasoning, content);
  };
}

/** 重複的回答只保留一個重複單位。 */
export function trimRepeatedAnswer(content: string): string {
  const repeating = findRepeatingTail(content, ANSWER_LIMITS);
  return repeating ? content.slice(0, repeating.start + repeating.period).trimEnd() : content;
}
