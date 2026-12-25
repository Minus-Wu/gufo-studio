export type DiffSegmentKind = 'same' | 'del' | 'add';

export interface DiffSegment {
  kind: DiffSegmentKind;
  text: string;
}

const MAX_LCS_CELLS = 200_000;

/**
 * 將中英文混合文字切成適合內嵌差異比對的片段：
 * - 換行保留為獨立 token
 * - 英文與數字連續合併為詞
 * - 中日韓字元與標點逐字切開
 */
function tokenizeInline(text: string): string[] {
  if (!text) return [];
  return text.match(/\r?\n|[A-Za-z0-9_]+|[\t ]+|./gu) ?? [];
}

function tokenizeLines(text: string): string[] {
  if (!text) return [];
  return text.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

function mergeSegments(raw: DiffSegment[]): DiffSegment[] {
  const merged: DiffSegment[] = [];
  for (const seg of raw) {
    if (!seg.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.kind === seg.kind) {
      prev.text += seg.text;
    } else {
      merged.push({ kind: seg.kind, text: seg.text });
    }
  }
  return merged;
}

function diffTokensLcs(a: string[], b: string[]): DiffSegment[] {
  const m = a.length;
  const n = b.length;
  // 建立 LCS 長度表（使用 Uint16Array/Uint32Array 減少記憶體配置）
  const cols = n + 1;
  const dp = new Uint32Array((m + 1) * cols);

  for (let i = m - 1; i >= 0; i -= 1) {
    const rowOffset = i * cols;
    const nextRowOffset = (i + 1) * cols;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
      } else {
        const down = dp[nextRowOffset + j];
        const right = dp[rowOffset + j + 1];
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const result: DiffSegment[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      result.push({ kind: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
      result.push({ kind: 'del', text: a[i] });
      i += 1;
    } else {
      result.push({ kind: 'add', text: b[j] });
      j += 1;
    }
  }
  while (i < m) {
    result.push({ kind: 'del', text: a[i] });
    i += 1;
  }
  while (j < n) {
    result.push({ kind: 'add', text: b[j] });
    j += 1;
  }
  return mergeSegments(result);
}

/**
 * 計算兩段文字的內嵌差異，供改寫預覽與 AI 修改卡片使用。
 * 超長文字會自動降級為逐行 LCS 或整段取代，避免阻塞 UI。
 */
export function computeInlineDiff(before: string, after: string): DiffSegment[] {
  const normBefore = before.replace(/\r\n/g, '\n');
  const normAfter = after.replace(/\r\n/g, '\n');
  if (normBefore === normAfter) {
    return normBefore ? [{ kind: 'same', text: normBefore }] : [];
  }
  if (!normBefore) return [{ kind: 'add', text: normAfter }];
  if (!normAfter) return [{ kind: 'del', text: normBefore }];

  // 裁切共同前綴與後綴，縮小 LCS 矩陣規模
  let prefix = 0;
  const minLen = Math.min(normBefore.length, normAfter.length);
  while (prefix < minLen && normBefore[prefix] === normAfter[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    normBefore[normBefore.length - 1 - suffix] === normAfter[normAfter.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const head = normBefore.slice(0, prefix);
  const tail = suffix > 0 ? normBefore.slice(normBefore.length - suffix) : '';
  const midBefore = normBefore.slice(prefix, normBefore.length - suffix);
  const midAfter = normAfter.slice(prefix, normAfter.length - suffix);

  let midSegments: DiffSegment[];
  const tokensA = tokenizeInline(midBefore);
  const tokensB = tokenizeInline(midAfter);
  if (tokensA.length * tokensB.length <= MAX_LCS_CELLS) {
    midSegments = diffTokensLcs(tokensA, tokensB);
  } else {
    const linesA = tokenizeLines(midBefore);
    const linesB = tokenizeLines(midAfter);
    if (linesA.length * linesB.length <= MAX_LCS_CELLS) {
      midSegments = diffTokensLcs(linesA, linesB);
    } else {
      midSegments = [
        { kind: 'del', text: midBefore },
        { kind: 'add', text: midAfter },
      ];
    }
  }

  return mergeSegments([
    ...(head ? [{ kind: 'same' as const, text: head }] : []),
    ...midSegments,
    ...(tail ? [{ kind: 'same' as const, text: tail }] : []),
  ]);
}

export function summarizeDiffStats(segments: DiffSegment[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const seg of segments) {
    if (seg.kind === 'add') added += seg.text.replace(/\s+/g, '').length;
    else if (seg.kind === 'del') removed += seg.text.replace(/\s+/g, '').length;
  }
  return { added, removed };
}

/**
 * 在文章內容中尋找 AI 指定的原文片段位置。
 * 優先精確比對，若因前後空白差異找不到再嘗試 trim 比對。
 */
export function findPassageRange(
  content: string,
  originalText: string,
): { start: number; end: number } | null {
  if (!originalText) return null;
  const exactIdx = content.indexOf(originalText);
  if (exactIdx !== -1) {
    return { start: exactIdx, end: exactIdx + originalText.length };
  }
  const trimmed = originalText.trim();
  if (!trimmed) return null;
  const trimIdx = content.indexOf(trimmed);
  if (trimIdx !== -1) {
    return { start: trimIdx, end: trimIdx + trimmed.length };
  }
  return null;
}
