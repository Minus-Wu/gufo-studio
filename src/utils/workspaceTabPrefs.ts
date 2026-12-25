import type { MainTab } from '../store/useStudioStore';
import type { ProjectTabPrefs } from '../types';
import {
  PROJECT_TABS,
  ProjectTab,
  WorkspaceTab,
} from '../components/workspace/workspaceTabs';

export type { ProjectTabPrefs };

export const DEFAULT_PROJECT_TAB_PREFS: ProjectTabPrefs = {
  order: [...PROJECT_TABS],
  hidden: [],
};

const VALID_PROJECT_TAB_SET = new Set<string>(PROJECT_TABS);

function isProjectTabValue(value: unknown): value is ProjectTab {
  return typeof value === 'string' && VALID_PROJECT_TAB_SET.has(value);
}

/** 安全正規化單一專案的分頁順序與隱藏清單：移除重複與未知項、補齊缺少項，並至少保留 1 個顯示分頁。 */
export function normalizeProjectTabPrefs(raw: unknown): ProjectTabPrefs {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawOrder = Array.isArray(obj.order) ? obj.order : [];
  const rawHidden = Array.isArray(obj.hidden) ? obj.hidden : [];

  const order: ProjectTab[] = [];
  const seenOrder = new Set<ProjectTab>();
  for (const item of rawOrder) {
    if (isProjectTabValue(item) && !seenOrder.has(item)) {
      seenOrder.add(item);
      order.push(item);
    }
  }
  for (const tab of PROJECT_TABS) {
    if (!seenOrder.has(tab)) {
      seenOrder.add(tab);
      order.push(tab);
    }
  }

  const hidden: ProjectTab[] = [];
  const seenHidden = new Set<ProjectTab>();
  for (const item of rawHidden) {
    if (isProjectTabValue(item) && !seenHidden.has(item)) {
      seenHidden.add(item);
      hidden.push(item);
    }
  }

  // 至少保留 1 個可見分頁，避免專案畫面空白無法操作
  if (hidden.length >= order.length && order.length > 0) {
    return { order, hidden: hidden.filter((tab) => tab !== order[0]) };
  }

  return { order, hidden };
}

export function getVisibleProjectTabs(prefs: ProjectTabPrefs): ProjectTab[] {
  const normalized = normalizeProjectTabPrefs(prefs);
  const hiddenSet = new Set(normalized.hidden);
  return normalized.order.filter((tab) => !hiddenSet.has(tab));
}

export function getVisibleCreationTabs(prefs: ProjectTabPrefs): WorkspaceTab[] {
  return getVisibleProjectTabs(prefs).filter((tab): tab is WorkspaceTab => tab !== 'project');
}

export function moveProjectTab(
  prefs: ProjectTabPrefs,
  tab: ProjectTab,
  direction: -1 | 1,
): ProjectTabPrefs {
  const normalized = normalizeProjectTabPrefs(prefs);
  const idx = normalized.order.indexOf(tab);
  const nextIdx = idx + direction;
  if (idx < 0 || nextIdx < 0 || nextIdx >= normalized.order.length) {
    return normalized;
  }
  const order = [...normalized.order];
  [order[idx], order[nextIdx]] = [order[nextIdx], order[idx]];
  return { ...normalized, order };
}

export function reorderProjectTab(
  prefs: ProjectTabPrefs,
  fromTab: ProjectTab,
  toTab: ProjectTab,
): ProjectTabPrefs {
  const normalized = normalizeProjectTabPrefs(prefs);
  if (fromTab === toTab) return normalized;
  const fromIdx = normalized.order.indexOf(fromTab);
  const toIdx = normalized.order.indexOf(toTab);
  if (fromIdx < 0 || toIdx < 0) return normalized;

  const order = [...normalized.order];
  const [moved] = order.splice(fromIdx, 1);
  order.splice(toIdx, 0, moved);
  return { ...normalized, order };
}

export function toggleProjectTabVisibility(
  prefs: ProjectTabPrefs,
  tab: ProjectTab,
): ProjectTabPrefs {
  const normalized = normalizeProjectTabPrefs(prefs);
  const isHidden = normalized.hidden.includes(tab);
  if (!isHidden) {
    const visible = getVisibleProjectTabs(normalized);
    // 拒絕關閉最後一個仍顯示中的分頁
    if (visible.length <= 1 && visible[0] === tab) {
      return normalized;
    }
    return { ...normalized, hidden: [...normalized.hidden, tab] };
  }
  return { ...normalized, hidden: normalized.hidden.filter((item) => item !== tab) };
}

export function isDefaultProjectTabPrefs(prefs: ProjectTabPrefs): boolean {
  const normalized = normalizeProjectTabPrefs(prefs);
  if (normalized.hidden.length > 0) return false;
  return PROJECT_TABS.every((tab, idx) => normalized.order[idx] === tab);
}

/** 若目標分頁在目前專案中被隱藏，改回該專案第一個可見分頁。 */
export function resolveFallbackProjectTab(
  activeTab: MainTab,
  prefs: ProjectTabPrefs,
): MainTab {
  if (!isProjectTabValue(activeTab)) return activeTab;
  const normalized = normalizeProjectTabPrefs(prefs);
  if (!normalized.hidden.includes(activeTab)) return activeTab;
  return getVisibleProjectTabs(normalized)[0] ?? 'project';
}
