import type { AgentImportCandidate, AgentMatchKind } from '../types';
import type { TranslationKey } from './i18n';

export const DEFAULT_HANDOFF_BUDGET_CHARS = 16_000;
export const MIN_HANDOFF_BUDGET_CHARS = 6_000;
export const MAX_HANDOFF_BUDGET_CHARS = 40_000;
export const AGENT_MESSAGE_PAGE_SIZE = 40;

/** 依目前語言引擎 context 估算交接摘要字元預算（限制在 6,000～40,000）。 */
export function handoffBudgetChars(contextTokens?: number | null): number {
  if (typeof contextTokens !== 'number' || !Number.isFinite(contextTokens) || contextTokens <= 0) {
    return DEFAULT_HANDOFF_BUDGET_CHARS;
  }
  const scaled = Math.round(contextTokens * 0.4);
  return Math.min(MAX_HANDOFF_BUDGET_CHARS, Math.max(MIN_HANDOFF_BUDGET_CHARS, scaled));
}

/** 決定匯入視窗的預設勾選項目：新對話或有更新的對話；預設排除子代理。 */
export function defaultImportSelection(
  candidates: AgentImportCandidate[],
  includeSubagents: boolean,
): string[] {
  return candidates
    .filter((c) => {
      if (!includeSubagents && c.isSubagent) return false;
      return !c.alreadyImported || c.needsUpdate;
    })
    .map((c) => c.sourceId);
}

/** 計算訊息視窗應顯示的起始索引（預設從尾端往前取 `shown` 則）。 */
export function visibleMessageWindow(
  total: number,
  shown: number,
  pageSize: number = AGENT_MESSAGE_PAGE_SIZE,
): number {
  if (total <= 0) return 0;
  const effectiveShown = Math.max(pageSize, shown);
  return Math.max(0, total - effectiveShown);
}

/** 將路徑比對結果轉為翻譯鍵。 */
export function matchKindLabelKey(kind: AgentMatchKind | null): TranslationKey | null {
  switch (kind) {
    case 'exact':
      return 'agentHistory.matchExact';
    case 'contains':
      return 'agentHistory.matchContains';
    case 'name':
      return 'agentHistory.matchName';
    default:
      return null;
  }
}

/** 取得路徑最後一段資料夾名稱，便於清單精簡顯示。 */
export function pathBasename(path: string): string {
  const cleaned = path.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}
