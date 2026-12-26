import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { ToastProvider } from '../../ToastProvider';
import { useWorkspaceStore } from '../../../store/useWorkspaceStore';
import type { ChatSessionSummary, MediaItem, Project } from '../../../types';
import { ChatSidebar } from '../../chat/ChatSidebar';
import { MediaList } from '../MediaList';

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

const SESSION: ChatSessionSummary = {
  id: 'sess-1',
  title: '討論腳本',
  systemPrompt: '',
  modelName: 'qwen',
  pinned: false,
  messageCount: 2,
  preview: 'hello',
  createdAt: 1,
  updatedAt: 1,
};

const MEDIA: MediaItem = {
  id: 'speech-1',
  kind: 'speech',
  projectId: 'proj-a',
  prompt: '旁白錄音',
  format: 'wav',
  details: {},
  elapsedMs: 500,
  createdAt: 1,
};

describe('Copy to another project UI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useWorkspaceStore.setState({
      projects: [PROJ_A, PROJ_B],
      activeProjectId: PROJ_A.id,
      contentRevision: 0,
    });
    vi.mocked(invoke).mockResolvedValue(undefined);
  });

  it('ChatSidebar renders copy button alongside move button and invokes onCopySession', () => {
    const onMoveSession = vi.fn();
    const onCopySession = vi.fn();

    render(
      <ToastProvider>
        <ChatSidebar
          sessions={[SESSION]}
          activeSessionId={null}
          searchQuery=""
          isGenerating={false}
          onSearchChange={vi.fn()}
          onSelectSession={vi.fn()}
          onNewChat={vi.fn()}
          onRenameSession={vi.fn()}
          onTogglePinSession={vi.fn()}
          onDeleteSession={vi.fn()}
          onMoveSession={onMoveSession}
          onCopySession={onCopySession}
          onExportSession={vi.fn()}
          onCollapse={vi.fn()}
        />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '複製到其他專案' }));
    expect(onCopySession).toHaveBeenCalledWith(SESSION);
    expect(onMoveSession).not.toHaveBeenCalled();
  });

  it('MediaList opens copy modal and invokes onCopy without removing the item', async () => {
    const onCopy = vi.fn();
    const onMove = vi.fn();

    render(
      <ToastProvider>
        <MediaList
          items={[MEDIA]}
          opened={null}
          onOpen={vi.fn()}
          onMove={onMove}
          onCopy={onCopy}
        />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '複製到其他專案' }));
    expect(screen.getByRole('dialog', { name: '複製到其他專案' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '專案 B' }));

    await waitFor(() => {
      expect(onCopy).toHaveBeenCalledWith(MEDIA, PROJ_B.id, PROJ_B.name);
    });
    expect(onMove).not.toHaveBeenCalled();
    expect(screen.getByText('旁白錄音')).toBeInTheDocument();
  });
});
