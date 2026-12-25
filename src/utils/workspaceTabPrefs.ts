import type { MainTab } from '../store/useStudioStore';
import { WORKSPACE_TABS, WorkspaceTab } from '../components/workspace/workspaceTabs';

export const WORKSPACE_TABS_STORAGE_KEY = 'gufo_studio_workspace_tabs';

export interface WorkspaceTabPrefs {
  order: WorkspaceTab[];
  hidden: WorkspaceTab[];
}

export const DEFAULT_WORKSPACE_TAB_PREFS: WorkspaceTabPrefs = {
  order: [...WORKSPACE_TABS],
  hidden: [],
};

const VALID_TAB_SET = new Set<string>(WORKSPACE_TABS);

function isWorkspaceTabValue(value: unknown): value is WorkspaceTab {
  return typeof value === 'string' && VALID_TAB_SET.has(value);
}

/** 安全正規化分頁順序與隱藏清單：移除重複與未知項，並自動補齊新增的預設分頁。 */
export function normalizeWorkspaceTabPrefs(raw: unknown): WorkspaceTabPrefs {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawOrder = Array.isArray(obj.order) ? obj.order : [];
  const rawHidden = Array.isArray(obj.hidden) ? obj.hidden : [];

  const order: WorkspaceTab[] = [];
  const seenOrder = new Set<WorkspaceTab>();
  for (const item of rawOrder) {
    if (isWorkspaceTabValue(item) && !seenOrder.has(item)) {
      seenOrder.add(item);
      order.push(item);
    }
  }
  for (const tab of WORKSPACE_TABS) {
    if (!seenOrder.has(tab)) {
      seenOrder.add(tab);
      order.push(tab);
    }
  }

  const hidden: WorkspaceTab[] = [];
  const seenHidden = new Set<WorkspaceTab>();
  for (const item of rawHidden) {
    if (isWorkspaceTabValue(item) && !seenHidden.has(item)) {
      seenHidden.add(item);
      hidden.push(item);
    }
  }

  return { order, hidden };
}

export function getVisibleWorkspaceTabs(prefs: WorkspaceTabPrefs): WorkspaceTab[] {
  const hiddenSet = new Set(prefs.hidden);
  return prefs.order.filter((tab) => !hiddenSet.has(tab));
}

export function moveWorkspaceTab(
  prefs: WorkspaceTabPrefs,
  tab: WorkspaceTab,
  direction: -1 | 1,
): WorkspaceTabPrefs {
  const idx = prefs.order.indexOf(tab);
  const nextIdx = idx + direction;
  if (idx < 0 || nextIdx < 0 || nextIdx >= prefs.order.length) {
    return prefs;
  }
  const order = [...prefs.order];
  [order[idx], order[nextIdx]] = [order[nextIdx], order[idx]];
  return { ...prefs, order };
}

export function reorderWorkspaceTab(
  prefs: WorkspaceTabPrefs,
  fromTab: WorkspaceTab,
  toTab: WorkspaceTab,
): WorkspaceTabPrefs {
  if (fromTab === toTab) return prefs;
  const fromIdx = prefs.order.indexOf(fromTab);
  const toIdx = prefs.order.indexOf(toTab);
  if (fromIdx < 0 || toIdx < 0) return prefs;

  const order = [...prefs.order];
  const [moved] = order.splice(fromIdx, 1);
  order.splice(toIdx, 0, moved);
  return { ...prefs, order };
}

export function toggleWorkspaceTabVisibility(
  prefs: WorkspaceTabPrefs,
  tab: WorkspaceTab,
): WorkspaceTabPrefs {
  const isHidden = prefs.hidden.includes(tab);
  const hidden = isHidden
    ? prefs.hidden.filter((item) => item !== tab)
    : [...prefs.hidden, tab];
  return { ...prefs, hidden };
}

export function isDefaultWorkspaceTabPrefs(prefs: WorkspaceTabPrefs): boolean {
  if (prefs.hidden.length > 0) return false;
  if (prefs.order.length !== WORKSPACE_TABS.length) return false;
  return WORKSPACE_TABS.every((tab, idx) => prefs.order[idx] === tab);
}

/** 若目標分頁已被隱藏，改回第一個可見創作項目；全部隱藏時回到專案總覽。 */
export function resolveFallbackProjectTab(
  activeTab: MainTab,
  prefs: WorkspaceTabPrefs,
): MainTab {
  if (!isWorkspaceTabValue(activeTab)) return activeTab;
  if (!prefs.hidden.includes(activeTab)) return activeTab;
  return getVisibleWorkspaceTabs(prefs)[0] ?? 'project';
}

export function readWorkspaceTabPrefs(): WorkspaceTabPrefs {
  if (typeof window === 'undefined') {
    return { order: [...WORKSPACE_TABS], hidden: [] };
  }
  try {
    const raw = window.localStorage.getItem(WORKSPACE_TABS_STORAGE_KEY);
    if (!raw) return { order: [...WORKSPACE_TABS], hidden: [] };
    return normalizeWorkspaceTabPrefs(JSON.parse(raw));
  } catch {
    return { order: [...WORKSPACE_TABS], hidden: [] };
  }
}

export function saveWorkspaceTabPrefs(prefs: WorkspaceTabPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(WORKSPACE_TABS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // 忽略儲存空間寫入失敗
  }
}
