import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { DEFAULT_PRIVACY_STATUS, useWorkspaceStore } from '../useWorkspaceStore';
import type { Project } from '../../types';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

const PUBLIC_PROJ: Project = {
  id: 'pub-1',
  name: '公開專案',
  instructions: '',
  incognitoDefault: false,
  isPrivate: false,
  createdAt: 1,
  updatedAt: 1,
};

const PRIVATE_PROJ: Project = {
  id: 'priv-1',
  name: '隱私專案',
  instructions: '',
  incognitoDefault: false,
  isPrivate: true,
  createdAt: 2,
  updatedAt: 2,
};

describe('useWorkspaceStore privacy lock', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    useWorkspaceStore.setState({
      projects: [],
      activeProjectId: null,
      incognito: false,
      incognitoHasContent: false,
      chatGenerating: false,
      chatDrafts: {},
      contentRevision: 0,
      openRequest: null,
      projectRepos: [],
      activeRepoIdByProject: {},
      privacyStatus: DEFAULT_PRIVACY_STATUS,
      privacyLockRevision: 0,
    });
  });

  it('never writes private project id to localStorage', () => {
    useWorkspaceStore.setState({
      projects: [PUBLIC_PROJ, PRIVATE_PROJ],
      privacyStatus: { ...DEFAULT_PRIVACY_STATUS, configured: true, unlocked: true },
    });

    useWorkspaceStore.getState().switchProject(PUBLIC_PROJ.id);
    expect(window.localStorage.getItem('gufo_studio_project')).toBe(PUBLIC_PROJ.id);

    useWorkspaceStore.getState().switchProject(PRIVATE_PROJ.id);
    expect(useWorkspaceStore.getState().activeProjectId).toBe(PRIVATE_PROJ.id);
    // localStorage 仍維持前一個公開專案，絕不寫入隱私專案 ID
    expect(window.localStorage.getItem('gufo_studio_project')).toBe(PUBLIC_PROJ.id);
  });

  it('clears private projects, drafts, repo selections, and increments lock revision on lock', async () => {
    vi.mocked(invoke).mockResolvedValue(undefined);
    useWorkspaceStore.setState({
      projects: [PUBLIC_PROJ, PRIVATE_PROJ],
      activeProjectId: PRIVATE_PROJ.id,
      incognito: true,
      incognitoHasContent: true,
      chatGenerating: true,
      chatDrafts: {
        'pub-1': { input: 'public draft', images: [], attachments: [] },
        'priv-1': { input: 'secret draft', images: [], attachments: [] },
      },
      activeRepoIdByProject: {
        'pub-1': 'repo-pub',
        'priv-1': 'repo-priv',
      },
      openRequest: { tab: 'chat', sessionId: 'sess-secret' },
      privacyStatus: {
        ...DEFAULT_PRIVACY_STATUS,
        configured: true,
        unlocked: true,
        hasPrivateProjects: true,
      },
      privacyLockRevision: 0,
      contentRevision: 0,
    });

    await useWorkspaceStore.getState().lockPrivacy();
    const state = useWorkspaceStore.getState();

    expect(state.privacyStatus.unlocked).toBe(false);
    expect(state.projects.map((p) => p.id)).toEqual(['pub-1']);
    expect(state.activeProjectId).toBeNull();
    expect(state.incognito).toBe(false);
    expect(state.incognitoHasContent).toBe(false);
    expect(state.chatGenerating).toBe(false);
    expect(state.openRequest).toBeNull();
    expect(state.chatDrafts['priv-1']).toBeUndefined();
    expect(state.chatDrafts['pub-1']?.input).toBe('public draft');
    expect(state.activeRepoIdByProject['priv-1']).toBeUndefined();
    expect(state.activeRepoIdByProject['pub-1']).toBe('repo-pub');
    expect(state.privacyLockRevision).toBe(1);
    expect(state.contentRevision).toBe(1);
    expect(invoke).toHaveBeenCalledWith('privacy_lock');
  });

  it('unlocks and reloads projects list from backend', async () => {
    const unlockedStatus = {
      configured: true,
      unlocked: true,
      hasPrivateProjects: true,
      autoLockMinutes: 15,
      lockOnMinimize: true,
    };
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === 'privacy_unlock') return unlockedStatus;
      if (cmd === 'project_list') return [PUBLIC_PROJ, PRIVATE_PROJ];
      if (cmd === 'project_get_general_tab_prefs') return null;
      if (cmd === 'privacy_status') return unlockedStatus;
      return undefined;
    });

    await useWorkspaceStore.getState().unlockPrivacy('secret');
    const state = useWorkspaceStore.getState();
    expect(state.privacyStatus.unlocked).toBe(true);
    expect(state.projects.map((p) => p.id)).toEqual(['pub-1', 'priv-1']);
  });

  it('preserves incognito=false when unlocking or setting up password on an incognitoDefault project', async () => {
    const defaultIncognitoProj: Project = {
      ...PUBLIC_PROJ,
      id: 'pub-incog',
      incognitoDefault: true,
    };
    const unlockedStatus = {
      configured: true,
      unlocked: true,
      hasPrivateProjects: false,
      autoLockMinutes: 15,
      lockOnMinimize: true,
    };
    useWorkspaceStore.setState({
      projects: [defaultIncognitoProj],
      activeProjectId: defaultIncognitoProj.id,
      incognito: false,
    });
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === 'privacy_unlock' || cmd === 'privacy_setup_password') return unlockedStatus;
      if (cmd === 'project_list') return [defaultIncognitoProj];
      if (cmd === 'project_get_general_tab_prefs') return null;
      if (cmd === 'privacy_status') return unlockedStatus;
      return undefined;
    });

    await useWorkspaceStore.getState().unlockPrivacy('secret');
    expect(useWorkspaceStore.getState().incognito).toBe(false);

    await useWorkspaceStore.getState().setupPrivacyPassword('secret');
    expect(useWorkspaceStore.getState().incognito).toBe(false);

    // 明確傳入 applyIncognitoDefault（如啟動時）才依專案預設開啟無痕
    await useWorkspaceStore.getState().loadProjects({ applyIncognitoDefault: true });
    expect(useWorkspaceStore.getState().incognito).toBe(true);
  });
});
