import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import {
  ChatAttachment,
  MessageImage,
  PrivacyStatus,
  Project,
  ProjectInput,
  ProjectRepo,
  ProjectTabPrefs,
} from '../types';
import type { ImageGalleryItem } from '../utils/imageEncoding';
import {
  DEFAULT_PROJECT_TAB_PREFS,
  isDefaultProjectTabPrefs,
  moveProjectTab as moveProjectTabPref,
  normalizeProjectTabPrefs,
  reorderProjectTab as reorderProjectTabPref,
  toggleProjectTabVisibility as toggleProjectTabVisibilityPref,
} from '../utils/workspaceTabPrefs';
import type { ProjectTab } from '../components/workspace/workspaceTabs';

const ACTIVE_PROJECT_KEY = 'gufo_studio_project';

export interface ChatDraft {
  input: string;
  images: MessageImage[];
  attachments: ChatAttachment[];
}

/** 從專案總覽開啟的內容，由對應的工作台處理後清除。`sessionId` / `repoId` / `workId` 為 null 代表新增。 */
export type OpenRequest =
  | { tab: 'chat'; sessionId: string | null }
  | { tab: 'image'; item: ImageGalleryItem }
  | { tab: 'code'; repoId: string | null }
  | { tab: 'writing'; workId: string | null };

function readActiveProjectId(): string | null {
  try {
    return window.localStorage.getItem(ACTIVE_PROJECT_KEY);
  } catch {
    return null;
  }
}

function saveActiveProjectId(id: string | null) {
  try {
    if (id) window.localStorage.setItem(ACTIVE_PROJECT_KEY, id);
    else window.localStorage.removeItem(ACTIVE_PROJECT_KEY);
  } catch {
    // 只影響下次啟動時的預設專案
  }
}

/** 不屬於任何專案的內容，其 `projectId` 為 null，介面稱為「一般」。 */
const draftKey = (projectId: string | null) => projectId ?? '';

export const DEFAULT_PRIVACY_STATUS: PrivacyStatus = {
  configured: false,
  unlocked: false,
  hasPrivateProjects: false,
  autoLockMinutes: 15,
  lockOnMinimize: true,
};

interface WorkspaceState {
  projects: Project[];
  activeProjectId: string | null;
  incognito: boolean;
  /** 無痕模式中已有內容，離開前需要確認。 */
  incognitoHasContent: boolean;
  /** 一般對話正在生成；此時切換專案會中斷生成，因此不允許。 */
  chatGenerating: boolean;
  /** 各專案尚未送出的提問，只留在記憶體；無痕模式的內容不放在這裡。 */
  chatDrafts: Record<string, ChatDraft>;
  /** 專案之間的內容整批異動時遞增，讓對話列表與圖庫重新讀取。 */
  contentRevision: number;
  /** 本次執行期間已刪除、但內容保留到「一般」的專案。 */
  releasedProjectIds: string[];
  openRequest: OpenRequest | null;
  /** 對話與程式工作台是否並排顯示。 */
  codeSplitView: boolean;
  /** 工作區檔案異動後遞增，通知程式工作台重新整理。 */
  codeWorkspaceRevision: number;
  /** 目前活躍專案底下的 Git 儲存庫清單。 */
  projectRepos: ProjectRepo[];
  /** 記錄各專案上次選取的活躍 Repo ID（key 為 projectId，一般為空字串）。 */
  activeRepoIdByProject: Record<string, string>;
  /** 「一般」（projectId = null）專屬的分頁順序與隱藏設定。 */
  generalTabPrefs: ProjectTabPrefs;
  /** 隱私專案（L1）統一密碼鎖狀態。 */
  privacyStatus: PrivacyStatus;
  /** 每次鎖定隱私空間時遞增，強制卸載工作台以立即中斷生成並清空畫面狀態。 */
  privacyLockRevision: number;

  loadProjects: (options?: { applyIncognitoDefault?: boolean }) => Promise<void>;
  loadPrivacyStatus: () => Promise<PrivacyStatus>;
  setupPrivacyPassword: (password: string) => Promise<PrivacyStatus>;
  unlockPrivacy: (password: string) => Promise<PrivacyStatus>;
  lockPrivacy: () => Promise<void>;
  applyPrivacyLocked: () => void;
  changePrivacyPassword: (oldPassword: string, newPassword: string) => Promise<void>;
  updatePrivacySettings: (autoLockMinutes: number, lockOnMinimize: boolean) => Promise<PrivacyStatus>;
  loadProjectRepos: (projectId?: string | null) => Promise<ProjectRepo[]>;
  setActiveRepoId: (projectId: string | null, repoId: string | null) => void;
  createProject: (input: ProjectInput) => Promise<Project>;
  updateProject: (id: string, input: ProjectInput) => Promise<Project>;
  deleteProject: (id: string, deleteContents: boolean) => Promise<void>;
  /** 介面應使用 `useWorkspaceActions`，離開無痕模式前會先確認。 */
  switchProject: (id: string | null) => void;
  setIncognito: (incognito: boolean) => void;
  markIncognitoContent: () => void;
  setChatGenerating: (chatGenerating: boolean) => void;
  saveChatDraft: (projectId: string | null, draft: ChatDraft) => void;
  setOpenRequest: (openRequest: OpenRequest | null) => void;
  /** 內容新增到非無痕區域後遞增，通知已掛載的工作台與總覽重新讀取。 */
  notifyContentChanged: () => void;
  setCodeSplitView: (enabled: boolean) => void;
  toggleCodeSplitView: () => void;
  notifyCodeWorkspaceChanged: () => void;
  setProjectTabPrefs: (prefs: ProjectTabPrefs | null, targetProjectId?: string | null) => Promise<void>;
  reorderProjectTab: (fromTab: ProjectTab, toTab: ProjectTab) => Promise<void>;
  moveProjectTab: (tab: ProjectTab, direction: -1 | 1) => Promise<void>;
  toggleProjectTabVisibility: (tab: ProjectTab) => Promise<void>;
  resetProjectTabPrefs: () => Promise<void>;
}

export const selectActiveProjectTabPrefs = (
  state: Pick<WorkspaceState, 'projects' | 'activeProjectId' | 'generalTabPrefs'>,
): ProjectTabPrefs => {
  if (state.activeProjectId) {
    const active = state.projects.find((p) => p.id === state.activeProjectId);
    if (active?.tabPrefs) return normalizeProjectTabPrefs(active.tabPrefs);
    return DEFAULT_PROJECT_TAB_PREFS;
  }
  return normalizeProjectTabPrefs(state.generalTabPrefs);
};

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  projects: [],
  activeProjectId: readActiveProjectId(),
  incognito: false,
  incognitoHasContent: false,
  chatGenerating: false,
  chatDrafts: {},
  contentRevision: 0,
  releasedProjectIds: [],
  openRequest: null,
  codeSplitView: false,
  codeWorkspaceRevision: 0,
  projectRepos: [],
  activeRepoIdByProject: {},
  generalTabPrefs: DEFAULT_PROJECT_TAB_PREFS,
  privacyStatus: DEFAULT_PRIVACY_STATUS,
  privacyLockRevision: 0,

  loadProjects: async (options) => {
    try {
      const [projects, generalPrefs, privacyStatus] = await Promise.all([
        invoke<Project[]>('project_list'),
        invoke<ProjectTabPrefs | null>('project_get_general_tab_prefs').catch(() => null),
        invoke<PrivacyStatus>('privacy_status').catch(() => null),
      ]);
      const shouldApplyDefault = Boolean(options?.applyIncognitoDefault);
      set((s) => {
        const active = projects.find((p) => p.id === s.activeProjectId);
        return {
          projects,
          activeProjectId: active?.id ?? null,
          incognito: shouldApplyDefault
            ? s.incognito || (active?.incognitoDefault ?? false)
            : active
            ? s.incognito
            : false,
          generalTabPrefs: generalPrefs
            ? normalizeProjectTabPrefs(generalPrefs)
            : DEFAULT_PROJECT_TAB_PREFS,
          ...(privacyStatus ? { privacyStatus } : {}),
        };
      });
    } catch (err) {
      set({ activeProjectId: null });
      throw err;
    }
  },

  loadPrivacyStatus: async () => {
    const privacyStatus = await invoke<PrivacyStatus>('privacy_status');
    set({ privacyStatus });
    return privacyStatus;
  },

  setupPrivacyPassword: async (password) => {
    const privacyStatus = await invoke<PrivacyStatus>('privacy_setup_password', { password });
    set({ privacyStatus });
    await get().loadProjects();
    return privacyStatus;
  },

  unlockPrivacy: async (password) => {
    const privacyStatus = await invoke<PrivacyStatus>('privacy_unlock', { password });
    set({ privacyStatus });
    await get().loadProjects();
    return privacyStatus;
  },

  applyPrivacyLocked: () => {
    set((s) => {
      const privateIds = new Set(s.projects.filter((p) => p.isPrivate).map((p) => p.id));
      const wasActivePrivate = s.activeProjectId !== null && privateIds.has(s.activeProjectId);
      const shouldReset = s.privacyStatus.unlocked || wasActivePrivate || privateIds.size > 0;
      if (!shouldReset) return {};

      const publicProjects = s.projects.filter((p) => !p.isPrivate);
      const nextDrafts = { ...s.chatDrafts };
      const nextRepoMap = { ...s.activeRepoIdByProject };
      for (const id of privateIds) {
        delete nextDrafts[id];
        delete nextRepoMap[id];
      }

      const activeStillPublic =
        s.activeProjectId !== null && publicProjects.some((p) => p.id === s.activeProjectId);
      const leavingActive = s.activeProjectId !== null && !activeStillPublic;
      const generalNorm = normalizeProjectTabPrefs(s.generalTabPrefs);
      const splitDisabled =
        generalNorm.hidden.includes('chat') || generalNorm.hidden.includes('code');

      return {
        privacyStatus: { ...s.privacyStatus, unlocked: false },
        projects: publicProjects,
        chatDrafts: nextDrafts,
        activeRepoIdByProject: nextRepoMap,
        ...(leavingActive
          ? {
              activeProjectId: null,
              incognito: false,
              incognitoHasContent: false,
              chatGenerating: false,
              openRequest: null,
              projectRepos: [],
              ...(splitDisabled && s.codeSplitView ? { codeSplitView: false } : {}),
            }
          : {}),
        privacyLockRevision: s.privacyLockRevision + 1,
        contentRevision: s.contentRevision + 1,
      };
    });
  },

  lockPrivacy: async () => {
    // 立刻在前端清場並卸載工作台，不等後端清理終端機任務完成
    get().applyPrivacyLocked();
    await invoke('privacy_lock');
  },

  changePrivacyPassword: async (oldPassword, newPassword) => {
    await invoke('privacy_change_password', { oldPassword, newPassword });
  },

  updatePrivacySettings: async (autoLockMinutes, lockOnMinimize) => {
    const privacyStatus = await invoke<PrivacyStatus>('privacy_update_settings', {
      autoLockMinutes,
      lockOnMinimize,
    });
    set({ privacyStatus });
    return privacyStatus;
  },

  loadProjectRepos: async (projectId) => {
    const targetProjectId = projectId === undefined ? get().activeProjectId : projectId;
    const repos = (await invoke<ProjectRepo[]>('code_list_repos', {
      projectId: targetProjectId,
    })) ?? [];
    set((s) => {
      if (s.activeProjectId !== targetProjectId) return {};
      const key = draftKey(targetProjectId);
      const currentSelected = s.activeRepoIdByProject[key];
      const stillExists = repos.some((r) => r.id === currentSelected);
      const nextMap = { ...s.activeRepoIdByProject };
      if (!stillExists) {
        if (repos[0]) nextMap[key] = repos[0].id;
        else delete nextMap[key];
      }
      return { projectRepos: repos, activeRepoIdByProject: nextMap };
    });
    return repos;
  },

  setActiveRepoId: (projectId, repoId) =>
    set((s) => {
      const key = draftKey(projectId);
      const nextMap = { ...s.activeRepoIdByProject };
      if (repoId) nextMap[key] = repoId;
      else delete nextMap[key];
      return { activeRepoIdByProject: nextMap };
    }),

  createProject: async (input) => {
    const project = await invoke<Project>('project_create', { input });
    set((s) => ({
      projects: [...s.projects, project],
      ...(project.isPrivate
        ? { privacyStatus: { ...s.privacyStatus, hasPrivateProjects: true } }
        : {}),
    }));
    return project;
  },

  updateProject: async (id, input) => {
    const project = await invoke<Project>('project_update', { id, input });
    set((s) => {
      const nextProjects = s.projects.map((p) => (p.id === id ? project : p));
      // 專案若轉為隱私且目前停留在它上面，移除 localStorage 中的專案 ID 紀錄
      if (project.isPrivate && s.activeProjectId === id) {
        saveActiveProjectId(null);
      }
      return {
        projects: nextProjects,
        privacyStatus: {
          ...s.privacyStatus,
          hasPrivateProjects: nextProjects.some((p) => p.isPrivate),
        },
      };
    });
    return project;
  },

  deleteProject: async (id, deleteContents) => {
    await invoke('project_delete', { id, deleteContents });
    if (get().activeProjectId === id) get().switchProject(null);
    set((s) => {
      const nextProjects = s.projects.filter((p) => p.id !== id);
      return {
        projects: nextProjects,
        contentRevision: s.contentRevision + 1,
        releasedProjectIds: deleteContents ? s.releasedProjectIds : [...s.releasedProjectIds, id],
        privacyStatus: {
          ...s.privacyStatus,
          hasPrivateProjects: nextProjects.some((p) => p.isPrivate),
        },
      };
    });
  },

  switchProject: (id) => {
    const { projects, chatGenerating, generalTabPrefs, codeSplitView } = get();
    if (chatGenerating) return;
    const project = projects.find((p) => p.id === id);
    const activeProjectId = project?.id ?? null;
    const targetPrefs = activeProjectId
      ? project?.tabPrefs
        ? normalizeProjectTabPrefs(project.tabPrefs)
        : DEFAULT_PROJECT_TAB_PREFS
      : normalizeProjectTabPrefs(generalTabPrefs);
    const splitDisabled =
      targetPrefs.hidden.includes('chat') || targetPrefs.hidden.includes('code');
    // 隱私專案 ID 絕不寫入 localStorage，避免下次啟動曝光或嘗試切入
    if (!project?.isPrivate) {
      saveActiveProjectId(activeProjectId);
    }
    set({
      activeProjectId,
      incognito: project?.incognitoDefault ?? false,
      incognitoHasContent: false,
      ...(splitDisabled && codeSplitView ? { codeSplitView: false } : {}),
    });
  },

  setIncognito: (incognito) => set({ incognito, incognitoHasContent: false }),
  markIncognitoContent: () => set({ incognitoHasContent: true }),
  setChatGenerating: (chatGenerating) => set({ chatGenerating }),
  setOpenRequest: (openRequest) => set({ openRequest }),
  saveChatDraft: (projectId, draft) =>
    set((s) => ({ chatDrafts: { ...s.chatDrafts, [draftKey(projectId)]: draft } })),
  notifyContentChanged: () => set((s) => ({ contentRevision: s.contentRevision + 1 })),
  setCodeSplitView: (codeSplitView) => set({ codeSplitView }),
  toggleCodeSplitView: () => set((s) => ({ codeSplitView: !s.codeSplitView })),
  notifyCodeWorkspaceChanged: () =>
    set((s) => ({ codeWorkspaceRevision: s.codeWorkspaceRevision + 1 })),

  setProjectTabPrefs: async (prefs, targetProjectId) => {
    const state = get();
    const targetId = targetProjectId === undefined ? state.activeProjectId : targetProjectId;
    const normalized = prefs ? normalizeProjectTabPrefs(prefs) : DEFAULT_PROJECT_TAB_PREFS;
    const persistedValue = isDefaultProjectTabPrefs(normalized) ? null : normalized;

    const prevProjects = state.projects;
    const prevGeneral = state.generalTabPrefs;
    const prevSplit = state.codeSplitView;
    const splitDisabled =
      normalized.hidden.includes('chat') || normalized.hidden.includes('code');

    // 先樂觀更新畫面，讓拖曳與開關立即反映
    if (targetId) {
      set((s) => ({
        projects: s.projects.map((p) =>
          p.id === targetId ? { ...p, tabPrefs: persistedValue } : p,
        ),
        ...(targetId === s.activeProjectId && splitDisabled && s.codeSplitView
          ? { codeSplitView: false }
          : {}),
      }));
    } else {
      set((s) => ({
        generalTabPrefs: normalized,
        ...(s.activeProjectId === null && splitDisabled && s.codeSplitView
          ? { codeSplitView: false }
          : {}),
      }));
    }

    try {
      await invoke<ProjectTabPrefs | null>('project_set_tab_prefs', {
        projectId: targetId,
        tabPrefs: persistedValue,
      });
    } catch (err) {
      // 寫入失敗時還原先前狀態
      set({
        projects: prevProjects,
        generalTabPrefs: prevGeneral,
        codeSplitView: prevSplit,
      });
      throw err;
    }
  },

  reorderProjectTab: async (fromTab, toTab) => {
    const current = selectActiveProjectTabPrefs(get());
    const next = reorderProjectTabPref(current, fromTab, toTab);
    if (next === current) return;
    await get().setProjectTabPrefs(next);
  },

  moveProjectTab: async (tab, direction) => {
    const current = selectActiveProjectTabPrefs(get());
    const next = moveProjectTabPref(current, tab, direction);
    if (next === current) return;
    await get().setProjectTabPrefs(next);
  },

  toggleProjectTabVisibility: async (tab) => {
    const current = selectActiveProjectTabPrefs(get());
    const next = toggleProjectTabVisibilityPref(current, tab);
    if (next === current) return;
    await get().setProjectTabPrefs(next);
  },

  resetProjectTabPrefs: async () => {
    await get().setProjectTabPrefs(null);
  },
}));

export const readChatDraft = (projectId: string | null): ChatDraft | undefined =>
  useWorkspaceStore.getState().chatDrafts[draftKey(projectId)];
