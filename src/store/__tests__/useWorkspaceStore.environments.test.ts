import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
  DEFAULT_PUBLIC_ENVIRONMENT,
  PUBLIC_ENVIRONMENT_ID,
  useWorkspaceStore,
} from '../useWorkspaceStore';
import type { EnvironmentState, Project } from '../../types';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);

const WORK_ENV = {
  id: 'env_work',
  name: '工作',
  isDefault: false,
  hasPassword: true,
  projectCount: 1,
  createdAt: 10,
  updatedAt: 10,
};

const WORK_PROJECT: Project = {
  id: 'proj_work',
  name: '機密專案',
  instructions: '',
  incognitoDefault: false,
  workspacePath: '',
  tabPrefs: null,
  environmentId: 'env_work',
  createdAt: 10,
  updatedAt: 10,
};

const PUB_PROJECT: Project = {
  id: 'proj_pub',
  name: '公開專案',
  instructions: '',
  incognitoDefault: false,
  workspacePath: '',
  tabPrefs: null,
  environmentId: PUBLIC_ENVIRONMENT_ID,
  createdAt: 1,
  updatedAt: 1,
};

describe('useWorkspaceStore multi-environment flow', () => {
  beforeEach(() => {
    mockedInvoke.mockReset();
    window.localStorage.clear();
    useWorkspaceStore.setState({
      projects: [PUB_PROJECT],
      activeProjectId: 'proj_pub',
      activeEnvironmentId: PUBLIC_ENVIRONMENT_ID,
      environments: [DEFAULT_PUBLIC_ENVIRONMENT, WORK_ENV],
      chatDrafts: { proj_pub: { input: 'draft', images: [], attachments: [] } },
      activeRepoIdByProject: {},
      projectRepos: [],
      incognito: false,
      incognitoHasContent: false,
      chatGenerating: false,
      openRequest: null,
      codeSplitView: false,
      environmentRevision: 0,
      contentRevision: 0,
    });
  });

  it('closes current environment before switching and never leaks non-public project id to localStorage', async () => {
    const workState: EnvironmentState = {
      activeEnvironmentId: 'env_work',
      environments: [DEFAULT_PUBLIC_ENVIRONMENT, WORK_ENV],
      autoLockMinutes: 15,
      lockOnMinimize: true,
      covered: false,
    };
    mockedInvoke.mockImplementation(async (cmd) => {
      if (cmd === 'environment_switch') return workState;
      if (cmd === 'project_list') return [WORK_PROJECT];
      if (cmd === 'project_get_general_tab_prefs') return null;
      if (cmd === 'environment_state') return workState;
      return null;
    });

    await useWorkspaceStore.getState().switchEnvironment('env_work', 'secret');

    const st = useWorkspaceStore.getState();
    expect(st.activeEnvironmentId).toBe('env_work');
    expect(st.projects).toEqual([WORK_PROJECT]);
    expect(st.activeProjectId).toBeNull();
    expect(st.chatDrafts).toEqual({});
    expect(st.environmentRevision).toBeGreaterThan(0);

    st.switchProject('proj_work');
    expect(useWorkspaceStore.getState().activeProjectId).toBe('proj_work');
    expect(window.localStorage.getItem('gufo_studio_project')).toBeNull();
  });

  it('falls back to public environment when switchEnvironment password fails', async () => {
    const publicState: EnvironmentState = {
      activeEnvironmentId: PUBLIC_ENVIRONMENT_ID,
      environments: [DEFAULT_PUBLIC_ENVIRONMENT, WORK_ENV],
      autoLockMinutes: 15,
      lockOnMinimize: true,
      covered: false,
    };
    mockedInvoke.mockImplementation(async (cmd) => {
      if (cmd === 'environment_switch') throw new Error('密碼錯誤');
      if (cmd === 'project_list') return [PUB_PROJECT];
      if (cmd === 'project_get_general_tab_prefs') return null;
      if (cmd === 'environment_state') return publicState;
      return null;
    });

    await expect(
      useWorkspaceStore.getState().switchEnvironment('env_work', 'bad'),
    ).rejects.toThrow('密碼錯誤');

    const st = useWorkspaceStore.getState();
    expect(st.activeEnvironmentId).toBe(PUBLIC_ENVIRONMENT_ID);
    expect(st.projects).toEqual([PUB_PROJECT]);
  });

  it('moves active project to another environment and clears it from current list', async () => {
    const updatedEnvState: EnvironmentState = {
      activeEnvironmentId: PUBLIC_ENVIRONMENT_ID,
      environments: [
        { ...DEFAULT_PUBLIC_ENVIRONMENT, projectCount: 0 },
        { ...WORK_ENV, projectCount: 2 },
      ],
      autoLockMinutes: 15,
      lockOnMinimize: true,
      covered: false,
    };
    mockedInvoke.mockImplementation(async (cmd) => {
      if (cmd === 'project_move_environment') return null;
      if (cmd === 'environment_state') return updatedEnvState;
      return null;
    });

    await useWorkspaceStore.getState().moveProjectToEnvironment('proj_pub', 'env_work');

    expect(mockedInvoke).toHaveBeenCalledWith('project_move_environment', {
      projectId: 'proj_pub',
      targetEnvironmentId: 'env_work',
    });
    const st = useWorkspaceStore.getState();
    expect(st.projects).toEqual([]);
    expect(st.activeProjectId).toBeNull();
    expect(st.contentRevision).toBe(1);
  });
});
