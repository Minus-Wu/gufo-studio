import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ToastProvider } from '../../ToastProvider';
import { useWorkspaceStore } from '../../../store/useWorkspaceStore';
import type { ChatSessionSummary, MediaItem, Project } from '../../../types';
import { ChatSidebar } from '../../chat/ChatSidebar';
import { MediaList } from '../MediaList';
import { ProjectMembersModal } from '../ProjectMembersModal';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

const PROJ_A: Project = {
  id: 'proj-a',
  name: '專案 A',
  instructions: '',
  incognitoDefault: false,
  createdAt: 1,
  updatedAt: 1,
};

const PROJ_B: Project = {
  id: 'proj-b',
  name: '專案 B',
  instructions: '',
  incognitoDefault: false,
  createdAt: 2,
  updatedAt: 2,
};

const SHARED_SESSION: ChatSessionSummary = {
  id: 'sess-shared',
  title: '共用對話',
  systemPrompt: '',
  modelName: 'qwen',
  pinned: false,
  messageCount: 3,
  preview: 'shared',
  projectIds: [PROJ_A.id, PROJ_B.id],
  createdAt: 1,
  updatedAt: 1,
};

const SHARED_MEDIA: MediaItem = {
  id: 'speech-shared',
  kind: 'speech',
  projectId: PROJ_A.id,
  projectIds: [PROJ_A.id, null],
  prompt: '共用旁白',
  format: 'wav',
  details: {},
  elapsedMs: 400,
  createdAt: 1,
};

describe('ProjectMembersModal and shared project UI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useWorkspaceStore.setState({
      projects: [PROJ_A, PROJ_B],
      activeProjectId: PROJ_A.id,
      contentRevision: 0,
    });
  });

  it('ProjectMembersModal supports multi-select and keeps at least one project', () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();

    render(
      <ProjectMembersModal
        itemName="共用作品"
        currentProjectId={PROJ_A.id}
        initialProjectIds={[PROJ_A.id]}
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );

    const projACheckbox = screen.getByRole('checkbox', { name: /專案 A/ });
    const projBCheckbox = screen.getByRole('checkbox', { name: /專案 B/ });
    const applyBtn = screen.getByRole('button', { name: '套用' });

    // 只剩一個專案時鎖定不可取消，且未變更前不可套用
    expect(projACheckbox).toBeDisabled();
    expect(applyBtn).toBeDisabled();

    fireEvent.click(projBCheckbox);
    expect(projACheckbox).not.toBeDisabled();
    expect(applyBtn).not.toBeDisabled();

    fireEvent.click(applyBtn);
    expect(onConfirm).toHaveBeenCalledWith([PROJ_A.id, PROJ_B.id]);
    expect(onClose).toHaveBeenCalled();
  });

  it('ProjectMembersModal batchAdd mode lists only other projects', () => {
    const onConfirm = vi.fn();

    render(
      <ProjectMembersModal
        mode="batchAdd"
        itemName="已選取 2 張已存檔圖片"
        currentProjectId={PROJ_A.id}
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    );

    expect(screen.queryByRole('checkbox', { name: /專案 A/ })).not.toBeInTheDocument();
    const generalCheckbox = screen.getByRole('checkbox', { name: /一般/ });
    const projBCheckbox = screen.getByRole('checkbox', { name: /專案 B/ });

    fireEvent.click(generalCheckbox);
    fireEvent.click(projBCheckbox);
    fireEvent.click(screen.getByRole('button', { name: '加入（2）' }));

    expect(onConfirm).toHaveBeenCalledWith([null, PROJ_B.id]);
  });

  it('ChatSidebar displays shared badge and triggers onManageProjectsSession', () => {
    const onManageProjectsSession = vi.fn();

    render(
      <ToastProvider>
        <ChatSidebar
          sessions={[SHARED_SESSION]}
          activeSessionId={null}
          searchQuery=""
          isGenerating={false}
          onSearchChange={vi.fn()}
          onSelectSession={vi.fn()}
          onNewChat={vi.fn()}
          onRenameSession={vi.fn()}
          onTogglePinSession={vi.fn()}
          onDeleteSession={vi.fn()}
          onManageProjectsSession={onManageProjectsSession}
          onExportSession={vi.fn()}
          onCollapse={vi.fn()}
        />
      </ToastProvider>,
    );

    expect(screen.getByText('2 個專案')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '加入其他專案' }));
    expect(onManageProjectsSession).toHaveBeenCalledWith(SHARED_SESSION);
  });

  it('MediaList displays shared badge and updates membership via ProjectMembersModal', () => {
    const onManageProjects = vi.fn();

    render(
      <ToastProvider>
        <MediaList
          items={[SHARED_MEDIA]}
          opened={null}
          currentProjectId={PROJ_A.id}
          onOpen={vi.fn()}
          onManageProjects={onManageProjects}
        />
      </ToastProvider>,
    );

    expect(screen.getByText('2 個專案')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '加入其他專案' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /專案 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '套用' }));

    expect(onManageProjects).toHaveBeenCalledWith(SHARED_MEDIA, [PROJ_A.id, null, PROJ_B.id]);
  });
});
