import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import {
  ChatAttachment,
  EnvironmentState,
  EnvironmentSummary,
  MessageImage,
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

export const PUBLIC_ENVIRONMENT_ID = 'public';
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
  | { tab: 'code'; repoId?: string | null; sessionId?: string | null }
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

export const DEFAULT_PUBLIC_ENVIRONMENT: EnvironmentSummary = {
  id: PUBLIC_ENVIRONMENT_ID,
  name: '公開',
  isDefault: true,
  hasPassword: false,
  projectCount: 0,
  createdAt: 0,
  updatedAt: 0,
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
  /** 目前環境的「一般」（projectId = null）專屬的分頁順序與隱藏設定。 */
  generalTabPrefs: ProjectTabPrefs;
  /** 目前作用中的環境 ID（程式啟動一律為 `"public"`）。 */
  activeEnvironmentId: string;
  /** 所有環境清單摘要。 */
  environments: EnvironmentSummary[];
  /** 受密碼保護環境的閒置自動鎖定分鐘數（0 代表關閉）。 */
  autoLockMinutes: number;
  /** 視窗最小化／隱藏至系統匣時是否自動鎖定退回公開環境。 */
  lockOnMinimize: boolean;
  /** 自動上鎖時仍有工作進行中：環境維持開啟，內容以密碼畫面遮住。 */
  environmentCovered: boolean;
  /** 每次關閉或切換環境時遞增，強制卸載重掛工作台以立即中斷生成並清空畫面狀態。 */
  environmentRevision: number;

  loadProjects: (options?: { applyIncognitoDefault?: boolean }) => Promise<void>;
  loadEnvironmentState: () => Promise<EnvironmentState>;
  applyEnvironmentClosedToPublic: () => void;
  /** 後端已遮住目前環境時，同步介面狀態。 */
  applyEnvironmentCovered: () => void;
  /** 遮住目前環境但不關閉，進行中的工作不受影響。 */
  coverEnvironment: () => Promise<void>;
  /** 驗證密碼並移除遮住的畫面；密碼錯誤時拋出錯誤並維持遮住。 */
  uncoverEnvironment: (password: string) => Promise<void>;
  closeCurrentEnvironment: () => Promise<void>;
  switchEnvironment: (targetId: string, password?: string) => Promise<EnvironmentState>;
  createEnvironment: (name: string, password?: string) => Promise<EnvironmentState>;
  renameEnvironment: (id: string, name: string) => Promise<EnvironmentState>;
  setEnvironmentPassword: (id: string, password: string) => Promise<EnvironmentState>;
  changeEnvironmentPassword: (
    id: string,
    oldPassword: string,
    newPassword: string,
  ) => Promise<EnvironmentState>;
  removeEnvironmentPassword: (id: string, password: string) => Promise<EnvironmentState>;
  deleteEnvironment: (
    id: string,
    deleteContents: boolean,
    password?: string,
  ) => Promise<EnvironmentState>;
  updateEnvironmentLockSettings: (
    autoLockMinutes: number,
    lockOnMinimize: boolean,
  ) => Promise<EnvironmentState>;
  moveProjectToEnvironment: (projectId: string, targetEnvironmentId: string) => Promise<void>;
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

export const selectActiveEnvironment = (
  state: Pick<WorkspaceState, 'environments' | 'activeEnvironmentId'>,
): EnvironmentSummary =>
  state.environments.find((e) => e.id === state.activeEnvironmentId) ?? DEFAULT_PUBLIC_ENVIRONMENT;

function applyEnvState(
  current: Pick<WorkspaceState, 'environmentCovered'>,
  envState: EnvironmentState,
) {
  return {
    activeEnvironmentId: envState.activeEnvironmentId,
    environments: envState.environments,
    autoLockMinutes: envState.autoLockMinutes,
    lockOnMinimize: envState.lockOnMinimize,
    // 回應可能早於遮住的事件產生，所以只有解鎖或離開環境才能移除遮住的畫面
    environmentCovered:
      envState.activeEnvironmentId !== PUBLIC_ENVIRONMENT_ID &&
      (current.environmentCovered || envState.covered),
  };
}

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
  activeEnvironmentId: PUBLIC_ENVIRONMENT_ID,
  environments: [DEFAULT_PUBLIC_ENVIRONMENT],
  autoLockMinutes: 15,
  lockOnMinimize: true,
  environmentCovered: false,
  environmentRevision: 0,

  loadProjects: async (options) => {
    try {
      const [projects, generalPrefs, envState] = await Promise.all([
        invoke<Project[]>('project_list'),
        invoke<ProjectTabPrefs | null>('project_get_general_tab_prefs').catch(() => null),
        invoke<EnvironmentState>('environment_state').catch(() => null),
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
          ...(envState ? applyEnvState(s, envState) : {}),
        };
      });
    } catch (err) {
      set({ activeProjectId: null });
      throw err;
    }
  },

  loadEnvironmentState: async () => {
    const envState = await invoke<EnvironmentState>('environment_state');
    set((s) => applyEnvState(s, envState));
    return envState;
  },

  applyEnvironmentClosedToPublic: () => {
    set((s) => {
      const wasNonPublic = s.activeEnvironmentId !== PUBLIC_ENVIRONMENT_ID;
      if (!wasNonPublic) {
        return {};
      }
      return {
        activeEnvironmentId: PUBLIC_ENVIRONMENT_ID,
        projects: [],
        activeProjectId: null,
        incognito: false,
        incognitoHasContent: false,
        chatGenerating: false,
        chatDrafts: {},
        openRequest: null,
        projectRepos: [],
        activeRepoIdByProject: {},
        codeSplitView: false,
        environmentCovered: false,
        environmentRevision: s.environmentRevision + 1,
        contentRevision: s.contentRevision + 1,
      };
    });
  },

  applyEnvironmentCovered: () =>
    set((s) =>
      s.activeEnvironmentId === PUBLIC_ENVIRONMENT_ID ? {} : { environmentCovered: true },
    ),

  coverEnvironment: async () => {
    get().applyEnvironmentCovered();
    await invoke('environment_cover');
  },

  uncoverEnvironment: async (password) => {
    await invoke('environment_uncover', { password });
    set({ environmentCovered: false });
  },

  closeCurrentEnvironment: async () => {
    const wasNonPublic = get().activeEnvironmentId !== PUBLIC_ENVIRONMENT_ID;
    // 立刻在前端清場並卸載工作台，不等後端清理終端機任務完成
    set((s) => ({
      activeEnvironmentId: PUBLIC_ENVIRONMENT_ID,
      ...(wasNonPublic
        ? {
            projects: [],
            activeProjectId: null,
            incognito: false,
            incognitoHasContent: false,
            chatGenerating: false,
            chatDrafts: {},
            openRequest: null,
            projectRepos: [],
            activeRepoIdByProject: {},
            codeSplitView: false,
            environmentCovered: false,
            environmentRevision: s.environmentRevision + 1,
            contentRevision: s.contentRevision + 1,
          }
        : {}),
    }));
    const envState = await invoke<EnvironmentState>('environment_close_current');
    set((s) => applyEnvState(s, envState));
    await get().loadProjects({ applyIncognitoDefault: false });
  },

  switchEnvironment: async (targetId, password) => {
    // 切換前一律先清場關閉目前環境
    set((s) => ({
      activeEnvironmentId: PUBLIC_ENVIRONMENT_ID,
      projects: [],
      activeProjectId: null,
      incognito: false,
      incognitoHasContent: false,
      chatGenerating: false,
      chatDrafts: {},
      openRequest: null,
      projectRepos: [],
      activeRepoIdByProject: {},
      codeSplitView: false,
      environmentCovered: false,
      environmentRevision: s.environmentRevision + 1,
      contentRevision: s.contentRevision + 1,
    }));
    try {
      const envState = await invoke<EnvironmentState>('environment_switch', {
        targetId,
        password: password ?? null,
      });
      set((s) => ({
        ...applyEnvState(s, envState),
        environmentRevision: s.environmentRevision + 1,
        contentRevision: s.contentRevision + 1,
      }));
      await get().loadProjects({ applyIncognitoDefault: false });
      return envState;
    } catch (err) {
      // 驗證失敗時後端已退回公開環境，同步載入公開環境專案
      await get().loadProjects({ applyIncognitoDefault: false }).catch(() => {});
      throw err;
    }
  },

  createEnvironment: async (name, password) => {
    const envState = await invoke<EnvironmentState>('environment_create', {
      name,
      password: password && password.trim() ? password : null,
    });
    set((s) => applyEnvState(s, envState));
    return envState;
  },

  renameEnvironment: async (id, name) => {
    const envState = await invoke<EnvironmentState>('environment_update', { id, name });
    set((s) => applyEnvState(s, envState));
    return envState;
  },

  setEnvironmentPassword: async (id, password) => {
    const envState = await invoke<EnvironmentState>('environment_set_password', { id, password });
    set((s) => applyEnvState(s, envState));
    return envState;
  },

  changeEnvironmentPassword: async (id, oldPassword, newPassword) => {
    const envState = await invoke<EnvironmentState>('environment_change_password', {
      id,
      oldPassword,
      newPassword,
    });
    set((s) => applyEnvState(s, envState));
    return envState;
  },

  removeEnvironmentPassword: async (id, password) => {
    const envState = await invoke<EnvironmentState>('environment_remove_password', { id, password });
    set((s) => applyEnvState(s, envState));
    return envState;
  },

  deleteEnvironment: async (id, deleteContents, password) => {
    const wasActive = get().activeEnvironmentId === id;
    const envState = await invoke<EnvironmentState>('environment_delete', {
      id,
      deleteContents,
      password: password ?? null,
    });
    set((s) => ({
      ...applyEnvState(s, envState),
      ...(wasActive
        ? {
            projects: [],
            activeProjectId: null,
            incognito: false,
            incognitoHasContent: false,
            chatGenerating: false,
            chatDrafts: {},
            openRequest: null,
            projectRepos: [],
            activeRepoIdByProject: {},
            codeSplitView: false,
            environmentCovered: false,
            environmentRevision: s.environmentRevision + 1,
          }
        : {}),
      contentRevision: s.contentRevision + 1,
    }));
    await get().loadProjects({ applyIncognitoDefault: false });
    return envState;
  },

  updateEnvironmentLockSettings: async (autoLockMinutes, lockOnMinimize) => {
    const envState = await invoke<EnvironmentState>('environment_update_lock_settings', {
      autoLockMinutes,
      lockOnMinimize,
    });
    set((s) => applyEnvState(s, envState));
    return envState;
  },

  moveProjectToEnvironment: async (projectId, targetEnvironmentId) => {
    await invoke('project_move_environment', {
      projectId,
      targetEnvironmentId,
    });
    const wasActive = get().activeProjectId === projectId;
    if (wasActive && get().activeEnvironmentId === PUBLIC_ENVIRONMENT_ID) {
      saveActiveProjectId(null);
    }
    set((s) => {
      const nextDrafts = { ...s.chatDrafts };
      const nextRepoMap = { ...s.activeRepoIdByProject };
      delete nextDrafts[projectId];
      delete nextRepoMap[projectId];
      return {
        projects: s.projects.filter((p) => p.id !== projectId),
        activeProjectId: wasActive ? null : s.activeProjectId,
        chatDrafts: nextDrafts,
        activeRepoIdByProject: nextRepoMap,
        ...(wasActive ? { projectRepos: [], openRequest: null } : {}),
        contentRevision: s.contentRevision + 1,
      };
    });
    await get().loadEnvironmentState().catch(() => {});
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
      environments: s.environments.map((e) =>
        e.id === s.activeEnvironmentId ? { ...e, projectCount: e.projectCount + 1 } : e,
      ),
    }));
    return project;
  },

  updateProject: async (id, input) => {
    const project = await invoke<Project>('project_update', { id, input });
    set((s) => ({
      projects: s.projects.map((p) => (p.id === id ? project : p)),
    }));
    return project;
  },

  deleteProject: async (id, deleteContents) => {
    await invoke('project_delete', { id, deleteContents });
    if (get().activeProjectId === id) get().switchProject(null);
    set((s) => ({
      projects: s.projects.filter((p) => p.id !== id),
      environments: s.environments.map((e) =>
        e.id === s.activeEnvironmentId
          ? { ...e, projectCount: Math.max(0, e.projectCount - 1) }
          : e,
      ),
      contentRevision: s.contentRevision + 1,
      releasedProjectIds: deleteContents ? s.releasedProjectIds : [...s.releasedProjectIds, id],
    }));
  },

  switchProject: (id) => {
    const { projects, chatGenerating, generalTabPrefs, codeSplitView, activeEnvironmentId } = get();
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
    // 僅在「公開」環境將上次專案 ID 寫入 localStorage，避免非公開環境資訊外洩
    if (activeEnvironmentId === PUBLIC_ENVIRONMENT_ID) {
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
