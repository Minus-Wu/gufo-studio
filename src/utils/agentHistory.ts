import type {
  AgentConversationSummary,
  AgentFolder,
  AgentImportCandidate,
  AgentMatchKind,
  AgentSource,
} from '../types';
import type { TranslationKey } from './i18n';

export const AGENT_SOURCES: readonly AgentSource[] = [
  'antigravity',
  'opencode',
  'claude_code',
  'copilot_vscode',
  'copilot_cli',
];

export function agentSourceLabelKey(source: string): TranslationKey {
  switch (source) {
    case 'opencode':
      return 'agentHistory.sourceOpencode';
    case 'claude_code':
      return 'agentHistory.sourceClaudeCode';
    case 'copilot_vscode':
      return 'agentHistory.sourceCopilotVscode';
    case 'copilot_cli':
      return 'agentHistory.sourceCopilotCli';
    default:
      return 'agentHistory.sourceAntigravity';
  }
}

export function agentSourceBadgeClass(source: string): string {
  switch (source) {
    case 'opencode':
      return 'source-opencode';
    case 'claude_code':
      return 'source-claude';
    case 'copilot_vscode':
    case 'copilot_cli':
      return 'source-copilot';
    default:
      return 'source-antigravity';
  }
}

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

export interface AgentFolderTreeNode {
  folder: AgentFolder;
  children: AgentFolderTreeNode[];
  items: AgentConversationSummary[];
  totalCount: number;
}

export interface AgentFolderOption {
  id: string;
  name: string;
  depth: number;
  pathLabel: string;
}

function compareFolders(a: AgentFolder, b: AgentFolder): number {
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  const byName = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  if (byName !== 0) return byName;
  return a.createdAt - b.createdAt;
}

/** 判斷 `candidateId` 是否等於 `ancestorId` 或其子孫資料夾。 */
export function isDescendantFolder(
  folders: AgentFolder[],
  candidateId: string,
  ancestorId: string,
): boolean {
  if (candidateId === ancestorId) return true;
  const parentMap = new Map<string, string | null>();
  for (const f of folders) parentMap.set(f.id, f.parentId);
  const visited = new Set<string>();
  let curr: string | null | undefined = candidateId;
  while (curr) {
    if (curr === ancestorId) return true;
    if (visited.has(curr)) return false;
    visited.add(curr);
    curr = parentMap.get(curr) ?? null;
  }
  return false;
}

/** 將扁平資料夾與對話清單組成樹狀結構，並計算包含子樹的總數。 */
export function buildFolderTree(
  folders: AgentFolder[],
  items: AgentConversationSummary[],
): { roots: AgentFolderTreeNode[]; unclassified: AgentConversationSummary[] } {
  const nodeMap = new Map<string, AgentFolderTreeNode>();
  const sortedFolders = [...folders].sort(compareFolders);

  for (const folder of sortedFolders) {
    nodeMap.set(folder.id, {
      folder,
      children: [],
      items: [],
      totalCount: 0,
    });
  }

  const roots: AgentFolderTreeNode[] = [];
  for (const folder of sortedFolders) {
    const node = nodeMap.get(folder.id)!;
    const parent =
      folder.parentId && folder.parentId !== folder.id
        ? nodeMap.get(folder.parentId)
        : undefined;
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const unclassified: AgentConversationSummary[] = [];
  for (const item of items) {
    const target = item.folderId ? nodeMap.get(item.folderId) : undefined;
    if (target) {
      target.items.push(item);
    } else {
      unclassified.push(item);
    }
  }

  const computeTotals = (node: AgentFolderTreeNode, visiting: Set<string>): number => {
    if (visiting.has(node.folder.id)) return node.items.length;
    visiting.add(node.folder.id);
    let total = node.items.length;
    for (const child of node.children) {
      total += computeTotals(child, visiting);
    }
    visiting.delete(node.folder.id);
    node.totalCount = total;
    return total;
  };

  for (const root of roots) {
    computeTotals(root, new Set());
  }

  return { roots, unclassified };
}

/** 依 DFS 順序攤平資料夾選項，並可排除指定資料夾及其子樹（防循環移動）。 */
export function flattenFolderOptions(
  folders: AgentFolder[],
  excludeSubtreeId?: string | null,
): AgentFolderOption[] {
  const { roots } = buildFolderTree(folders, []);
  const options: AgentFolderOption[] = [];

  const visit = (node: AgentFolderTreeNode, depth: number, prefix: string[]) => {
    if (excludeSubtreeId && node.folder.id === excludeSubtreeId) return;
    const parts = [...prefix, node.folder.name];
    options.push({
      id: node.folder.id,
      name: node.folder.name,
      depth,
      pathLabel: parts.join(' / '),
    });
    for (const child of node.children) {
      visit(child, depth + 1, parts);
    }
  };

  for (const root of roots) {
    visit(root, 0, []);
  }
  return options;
}

/** 遞迴收集資料夾與所有子資料夾底下的對話 ID（順序與畫面渲染一致：先子資料夾再本層項目）。 */
export function collectFolderConversationIds(node: AgentFolderTreeNode): string[] {
  const out: string[] = [];
  for (const child of node.children) {
    out.push(...collectFolderConversationIds(child));
  }
  for (const item of node.items) {
    out.push(item.id);
  }
  return out;
}

/** 依畫面順序計算 Shift+Click 的連續選取區間（含頭尾）。 */
export function computeRangeSelection(
  orderedIds: string[],
  anchorId: string | null,
  targetId: string,
): string[] {
  if (!anchorId) return [targetId];
  const a = orderedIds.indexOf(anchorId);
  const b = orderedIds.indexOf(targetId);
  if (a < 0 || b < 0) return [targetId];
  const [start, end] = a <= b ? [a, b] : [b, a];
  return orderedIds.slice(start, end + 1);
}
