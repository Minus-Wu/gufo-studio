import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { ToastProvider } from '../../ToastProvider';
import {
  DEFAULT_PUBLIC_ENVIRONMENT,
  PUBLIC_ENVIRONMENT_ID,
  useWorkspaceStore,
} from '../../../store/useWorkspaceStore';
import { EnvironmentManagerModal } from '../EnvironmentManagerModal';
import { ProjectManagerModal } from '../ProjectManagerModal';
import { WorkspaceSwitcher } from '../WorkspaceSwitcher';
import type { EnvironmentState, Project } from '../../../types';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);

const WORK_ENV = {
  id: 'env_work',
  name: '工作',
  isDefault: false,
  hasPassword: true,
  projectCount: 0,
  createdAt: 100,
  updatedAt: 100,
};

const OPEN_ENV = {
  id: 'env_open',
  name: '草稿',
  isDefault: false,
  hasPassword: false,
  projectCount: 0,
  createdAt: 101,
  updatedAt: 101,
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

describe('Multi-environment UI components', () => {
  beforeEach(() => {
    mockedInvoke.mockReset();
    useWorkspaceStore.setState({
      projects: [PUB_PROJECT],
      activeProjectId: 'proj_pub',
      activeEnvironmentId: PUBLIC_ENVIRONMENT_ID,
      environments: [DEFAULT_PUBLIC_ENVIRONMENT, WORK_ENV, OPEN_ENV],
      autoLockMinutes: 15,
      lockOnMinimize: true,
      incognito: false,
      incognitoHasContent: false,
      chatGenerating: false,
      environmentRevision: 0,
      contentRevision: 0,
    });
  });

  it('WorkspaceSwitcher closes current env before prompting password and stays on public when canceled', async () => {
    const publicState: EnvironmentState = {
      activeEnvironmentId: PUBLIC_ENVIRONMENT_ID,
      environments: [DEFAULT_PUBLIC_ENVIRONMENT, WORK_ENV, OPEN_ENV],
      autoLockMinutes: 15,
      lockOnMinimize: true,
      covered: false,
    };
    const openState: EnvironmentState = {
      activeEnvironmentId: 'env_open',
      environments: [DEFAULT_PUBLIC_ENVIRONMENT, WORK_ENV, OPEN_ENV],
      autoLockMinutes: 15,
      lockOnMinimize: true,
      covered: false,
    };
    mockedInvoke.mockImplementation(async (cmd) => {
      if (cmd === 'environment_switch') return openState;
      if (cmd === 'environment_close_current') return publicState;
      if (cmd === 'project_list') return [PUB_PROJECT];
      if (cmd === 'project_get_general_tab_prefs') return null;
      if (cmd === 'environment_state') return publicState;
      return null;
    });

    // 先從無密碼的「草稿」環境出發，測試切換至有密碼的「工作」環境時會先關閉目前環境
    useWorkspaceStore.setState({ activeEnvironmentId: 'env_open' });

    render(
      <ToastProvider>
        <WorkspaceSwitcher />
      </ToastProvider>,
    );

    const envSelect = screen.getByRole('combobox', { name: '切換環境' });
    fireEvent.change(envSelect, { target: { value: 'env_work' } });

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith('environment_close_current');
    });
    expect(await screen.findByRole('dialog', { name: '進入受保護環境「工作」' })).toBeTruthy();
    expect(useWorkspaceStore.getState().activeEnvironmentId).toBe(PUBLIC_ENVIRONMENT_ID);

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '進入受保護環境「工作」' })).toBeNull();
    });
    expect(useWorkspaceStore.getState().activeEnvironmentId).toBe(PUBLIC_ENVIRONMENT_ID);
  });

  it('EnvironmentManagerModal creates a new password-protected environment', async () => {
    const nextState: EnvironmentState = {
      activeEnvironmentId: PUBLIC_ENVIRONMENT_ID,
      environments: [
        DEFAULT_PUBLIC_ENVIRONMENT,
        WORK_ENV,
        OPEN_ENV,
        {
          id: 'env_new',
          name: '私人',
          isDefault: false,
          hasPassword: true,
          projectCount: 0,
          createdAt: 200,
          updatedAt: 200,
        },
      ],
      autoLockMinutes: 15,
      lockOnMinimize: true,
      covered: false,
    };
    mockedInvoke.mockResolvedValueOnce(nextState);

    render(
      <ToastProvider>
        <EnvironmentManagerModal onClose={vi.fn()} />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '新增環境' }));
    fireEvent.change(screen.getByPlaceholderText('例如：工作、私人'), {
      target: { value: '私人' },
    });
    fireEvent.click(screen.getByRole('switch', { name: '啟用獨立密碼保護' }));
    const pwInputs = screen.getAllByPlaceholderText('至少 4 個字元');
    fireEvent.change(pwInputs[0], { target: { value: 'my-pass' } });
    fireEvent.change(pwInputs[1], { target: { value: 'my-pass' } });

    const createButtons = screen.getAllByRole('button', { name: '新增環境' });
    fireEvent.click(createButtons[createButtons.length - 1]);

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith('environment_create', {
        name: '私人',
        password: 'my-pass',
      });
    });
  });

  it('ProjectManagerModal moves an existing project to another environment after confirmation', async () => {
    mockedInvoke.mockImplementation(async (cmd) => {
      if (cmd === 'project_move_environment') return null;
      if (cmd === 'environment_state') {
        return {
          activeEnvironmentId: PUBLIC_ENVIRONMENT_ID,
          environments: [DEFAULT_PUBLIC_ENVIRONMENT, WORK_ENV, OPEN_ENV],
          autoLockMinutes: 15,
          lockOnMinimize: true,
          covered: false,
        };
      }
      return null;
    });

    render(
      <ToastProvider>
        <ProjectManagerModal initialProjectId="proj_pub" onClose={vi.fn()} />
      </ToastProvider>,
    );

    const targetSelect = screen.getByRole('combobox', { name: '移至其他環境' });
    fireEvent.change(targetSelect, { target: { value: 'env_work' } });
    fireEvent.click(screen.getByRole('button', { name: '移動至此環境' }));

    const confirmDialog = await screen.findByRole('dialog', { name: '確認跨環境移動專案' });
    expect(confirmDialog).toBeTruthy();
    const confirmBtns = screen.getAllByRole('button', { name: '移動至此環境' });
    fireEvent.click(confirmBtns[confirmBtns.length - 1]);

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith('project_move_environment', {
        projectId: 'proj_pub',
        targetEnvironmentId: 'env_work',
      });
    });
  });
});
