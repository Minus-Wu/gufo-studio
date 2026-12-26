import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { ToastProvider } from '../../ToastProvider';
import { DEFAULT_PRIVACY_STATUS, useWorkspaceStore } from '../../../store/useWorkspaceStore';
import type { Project } from '../../../types';
import { MoveToProjectModal } from '../MoveToProjectModal';
import { ProjectManagerModal } from '../ProjectManagerModal';
import { WorkspaceSwitcher } from '../WorkspaceSwitcher';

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

function wrap(node: React.ReactElement) {
  return render(<ToastProvider>{node}</ToastProvider>);
}

describe('Privacy lock UI components', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    useWorkspaceStore.setState({
      projects: [PUBLIC_PROJ],
      activeProjectId: null,
      incognito: false,
      incognitoHasContent: false,
      chatGenerating: false,
      chatDrafts: {},
      contentRevision: 0,
      openRequest: null,
      projectRepos: [],
      activeRepoIdByProject: {},
      privacyStatus: {
        ...DEFAULT_PRIVACY_STATUS,
        configured: true,
        unlocked: false,
        hasPrivateProjects: true,
      },
      privacyLockRevision: 0,
    });
  });

  it('WorkspaceSwitcher hides private projects when locked and locks immediately when unlocked', async () => {
    vi.mocked(invoke).mockResolvedValue(undefined);
    const { rerender } = wrap(<WorkspaceSwitcher />);

    expect(screen.queryByText('隱私專案')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '解鎖隱私空間' })).toBeInTheDocument();

    useWorkspaceStore.setState({
      projects: [PUBLIC_PROJ, PRIVATE_PROJ],
      activeProjectId: PRIVATE_PROJ.id,
      privacyStatus: {
        ...DEFAULT_PRIVACY_STATUS,
        configured: true,
        unlocked: true,
        hasPrivateProjects: true,
      },
    });
    rerender(
      <ToastProvider>
        <WorkspaceSwitcher />
      </ToastProvider>,
    );

    expect(screen.getByText('隱私專案')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '立即鎖定隱私空間' }));

    await waitFor(() => {
      expect(useWorkspaceStore.getState().privacyStatus.unlocked).toBe(false);
    });
    expect(useWorkspaceStore.getState().activeProjectId).toBeNull();
    expect(invoke).toHaveBeenCalledWith('privacy_lock');
  });

  it('MoveToProjectModal confirms before moving an item out of a private project', async () => {
    useWorkspaceStore.setState({
      projects: [PUBLIC_PROJ, PRIVATE_PROJ],
      privacyStatus: {
        ...DEFAULT_PRIVACY_STATUS,
        configured: true,
        unlocked: true,
        hasPrivateProjects: true,
      },
    });
    const onMove = vi.fn();
    const onClose = vi.fn();

    wrap(
      <MoveToProjectModal
        itemName="機密筆記"
        currentProjectId={PRIVATE_PROJ.id}
        onMove={onMove}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '公開專案' }));
    expect(await screen.findByText('要將內容移出隱私專案？')).toBeInTheDocument();
    expect(onMove).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '確定移動' }));
    await waitFor(() => {
      expect(onMove).toHaveBeenCalledWith(PUBLIC_PROJ.id, PUBLIC_PROJ.name);
    });
  });

  it('ProjectManagerModal warns before moving private project contents to General on delete', async () => {
    vi.mocked(invoke).mockResolvedValue(undefined);
    useWorkspaceStore.setState({
      projects: [PUBLIC_PROJ, PRIVATE_PROJ],
      activeProjectId: PRIVATE_PROJ.id,
      privacyStatus: {
        ...DEFAULT_PRIVACY_STATUS,
        configured: true,
        unlocked: true,
        hasPrivateProjects: true,
      },
    });

    wrap(<ProjectManagerModal initialProjectId={PRIVATE_PROJ.id} onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: '刪除專案' }));
    fireEvent.click(screen.getByRole('button', { name: '移到「一般」' }));

    expect(await screen.findByText('要將隱私內容公開到「一般」？')).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith('project_delete', expect.anything());

    fireEvent.click(screen.getByRole('button', { name: '確定移至「一般」' }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('project_delete', {
        id: PRIVATE_PROJ.id,
        deleteContents: false,
      });
    });
  });

  it('ProjectManagerModal uses unified switch toggle buttons with tooltips and stops Escape bubbling', async () => {
    useWorkspaceStore.setState({
      projects: [PUBLIC_PROJ],
      activeProjectId: PUBLIC_PROJ.id,
      privacyStatus: {
        ...DEFAULT_PRIVACY_STATUS,
        configured: true,
        unlocked: false,
        hasPrivateProjects: false,
      },
    });
    const onClose = vi.fn();

    wrap(<ProjectManagerModal initialProjectId={PUBLIC_PROJ.id} onClose={onClose} />);

    const incognitoSwitch = screen.getByRole('switch', { name: '預設無痕' });
    const privateSwitch = screen.getByRole('switch', { name: '隱私專案' });

    expect(incognitoSwitch).toHaveAttribute('aria-checked', 'false');
    expect(incognitoSwitch).toHaveAttribute('title', expect.stringContaining('無痕模式'));
    expect(privateSwitch).toHaveAttribute('aria-checked', 'false');
    expect(privateSwitch).toHaveAttribute('title', expect.stringContaining('完整保留'));

    fireEvent.click(incognitoSwitch);
    expect(incognitoSwitch).toHaveAttribute('aria-checked', 'true');

    // 未解鎖時點擊隱私開關會開啟密碼視窗；按 Esc 只關閉密碼視窗，不關閉專案管理視窗
    fireEvent.click(privateSwitch);
    expect(await screen.findByRole('dialog', { name: '解鎖隱私空間' })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '解鎖隱私空間' })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('dialog', { name: '管理專案' })).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('MoveToProjectModal in copy mode displays copy title and confirms before copying out of private project', async () => {
    useWorkspaceStore.setState({
      projects: [PUBLIC_PROJ, PRIVATE_PROJ],
      privacyStatus: {
        ...DEFAULT_PRIVACY_STATUS,
        configured: true,
        unlocked: true,
        hasPrivateProjects: true,
      },
    });
    const onMove = vi.fn();

    wrap(
      <MoveToProjectModal
        mode="copy"
        itemName="機密設定集"
        currentProjectId={PRIVATE_PROJ.id}
        onMove={onMove}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('dialog', { name: '複製到其他專案' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '公開專案' }));
    expect(await screen.findByText('要將隱私內容複製到公開專案？')).toBeInTheDocument();
    expect(onMove).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '確定複製' }));
    await waitFor(() => {
      expect(onMove).toHaveBeenCalledWith(PUBLIC_PROJ.id, PUBLIC_PROJ.name);
    });
  });
});
