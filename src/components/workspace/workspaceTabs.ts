import type { MainTab } from '../../store/useStudioStore';

/** 內容會歸屬於專案、也能使用無痕模式的分頁。 */
export const WORKSPACE_TABS = ['chat', 'image', 'audio', 'music', 'code', 'writing'] as const;

export type WorkspaceTab = (typeof WORKSPACE_TABS)[number];

export const isWorkspaceTab = (tab: MainTab): tab is WorkspaceTab =>
  (WORKSPACE_TABS as readonly MainTab[]).includes(tab);

/** 專案底下的所有分頁；`project` 是專案總覽。 */
export const PROJECT_TABS = ['project', ...WORKSPACE_TABS] as const;

export type ProjectTab = (typeof PROJECT_TABS)[number];

export const isProjectTab = (tab: MainTab): tab is ProjectTab =>
  (PROJECT_TABS as readonly MainTab[]).includes(tab);

/** 工作台元件的共用屬性。 */
export interface WorkspaceScope {
  /** null 代表不屬於任何專案。 */
  projectId?: string | null;
  /** 內容只留在記憶體，元件卸載時捨棄。 */
  incognito?: boolean;
}
