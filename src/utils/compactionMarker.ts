import { ChatMessage, ContextCompaction } from '../types';

/** 最後一個壓縮標記；它與之前的訊息以摘要取代。 */
export function latestCompaction(
  messages: ChatMessage[],
): { index: number; compaction: ContextCompaction } | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const compaction = messages[index].compaction;
    if (compaction?.summary) return { index, compaction };
  }
  return null;
}

export function formatSummaryBlock(summary: string): string {
  return `【先前對話摘要】\n較早的對話原文已省略，以下是摘要：\n\n${summary.trim()}\n\n【摘要結束】`;
}

/**
 * 最後一則「伺服器用量已過時」的訊息位置：壓縮前量到的用量包含已省略的內容，
 * 不能再當作目前 Context 的基準。
 */
export function staleMetricsEnd(
  messages: ChatMessage[],
  marker: { index: number; compaction: ContextCompaction },
): number {
  const stale = messages.findIndex((msg) => msg.id === marker.compaction.staleThroughId);
  return Math.max(stale, marker.index);
}

/** 修改或刪除了第 `index` 則訊息：涵蓋到它的摘要已與原文不符。 */
export function dropCompactionsFrom(messages: ChatMessage[], index: number): ChatMessage[] {
  return messages.map((msg, i) => {
    if (i < index || !msg.compaction) return msg;
    const copy = { ...msg };
    delete copy.compaction;
    return copy;
  });
}
