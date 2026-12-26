import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { ToastProvider } from '../../ToastProvider';
import { DEFAULT_PRIVACY_STATUS, useWorkspaceStore } from '../../../store/useWorkspaceStore';
import { BackupRestoreModal } from '../BackupRestoreModal';
import type { BackupExportResult, BackupInspectResult, BackupRestoreResult } from '../../../types';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);

const SAMPLE_MANIFEST = {
  formatVersion: 1,
  createdAt: 1_750_000_000_000,
  includes: {
    projects: true,
    general: true,
    chat: true,
    images: true,
    media: true,
    writing: true,
    repos: true,
    promptTemplates: true,
    agentHistory: true,
  },
  counts: {
    projects: 2,
    privateProjects: 1,
    chatSessions: 3,
    chatMessages: 12,
    galleryImages: 1,
    mediaItems: 2,
    writingWorks: 1,
    writingChapters: 2,
    writingLoreEntries: 1,
    projectRepos: 1,
    promptTemplates: 1,
    agentFolders: 2,
    agentConversations: 4,
  },
  projects: [{ id: 'proj_pub', name: '公開專案', isPrivate: false }],
};

function renderModal(props: Partial<React.ComponentProps<typeof BackupRestoreModal>> = {}) {
  return render(
    <ToastProvider>
      <BackupRestoreModal open onClose={vi.fn()} {...props} />
    </ToastProvider>,
  );
}

describe('BackupRestoreModal', () => {
  beforeEach(() => {
    mockedInvoke.mockReset();
    useWorkspaceStore.setState({
      projects: [
        {
          id: 'proj_pub',
          name: '公開專案',
          instructions: '',
          incognitoDefault: false,
          workspacePath: '',
          tabPrefs: null,
          isPrivate: false,
          createdAt: 100,
          updatedAt: 100,
        },
        {
          id: 'proj_priv',
          name: '秘密專案',
          instructions: '',
          incognitoDefault: true,
          workspacePath: '',
          tabPrefs: null,
          isPrivate: true,
          createdAt: 101,
          updatedAt: 101,
        },
      ],
      privacyStatus: {
        ...DEFAULT_PRIVACY_STATUS,
        configured: true,
        unlocked: false,
        hasPrivateProjects: true,
      },
      contentRevision: 0,
    });
  });

  it('sends includePrivate=false when locked and shows locked hint', async () => {
    const exportRes: BackupExportResult = {
      filePath: 'C:/backups/test.gufobak',
      fileSizeBytes: 4096,
      manifest: SAMPLE_MANIFEST,
      warnings: [],
    };
    mockedInvoke.mockResolvedValueOnce(exportRes);

    renderModal();

    expect(
      screen.getByText('目前隱私空間已鎖定，本次備份將自動略過隱私專案，並遮蔽外部對話與隱私專案之間的連結。'),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '選擇位置並開始備份' }));

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith(
        'backup_export',
        expect.objectContaining({
          options: expect.objectContaining({
            includeProjects: true,
            includeGeneral: true,
            includePrivate: false,
            includeAgentHistory: true,
          }),
        }),
      );
    });
    expect(await screen.findByText('C:/backups/test.gufobak')).toBeTruthy();
  });

  it('defaults includePrivate to false when unlocked and enables it with warning when checked', async () => {
    useWorkspaceStore.setState({
      privacyStatus: {
        ...DEFAULT_PRIVACY_STATUS,
        configured: true,
        unlocked: true,
        hasPrivateProjects: true,
      },
    });
    const exportRes: BackupExportResult = {
      filePath: 'C:/backups/priv.gufobak',
      fileSizeBytes: 8192,
      manifest: SAMPLE_MANIFEST,
      warnings: [],
    };
    mockedInvoke.mockResolvedValueOnce(exportRes);

    renderModal();

    const privateCheckbox = screen.getByRole('checkbox', {
      name: '包含隱私專案（1 個）',
    }) as HTMLInputElement;
    expect(privateCheckbox.checked).toBe(false);

    fireEvent.click(privateCheckbox);
    expect(privateCheckbox.checked).toBe(true);
    expect(
      screen.getByText('提醒：.gufobak 備份檔為未加密壓縮檔，若包含隱私專案請務必妥善保存或自行加密。'),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '選擇位置並開始備份' }));

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith(
        'backup_export',
        expect.objectContaining({
          options: expect.objectContaining({
            includePrivate: true,
          }),
        }),
      );
    });
  });

  it('preselects only external conversations when initialScope is agentHistory', async () => {
    mockedInvoke.mockResolvedValueOnce({
      filePath: 'C:/backups/agent.gufobak',
      fileSizeBytes: 1024,
      manifest: SAMPLE_MANIFEST,
      warnings: [],
    } satisfies BackupExportResult);

    renderModal({ initialScope: 'agentHistory' });

    fireEvent.click(screen.getByRole('button', { name: '選擇位置並開始備份' }));

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith(
        'backup_export',
        expect.objectContaining({
          options: expect.objectContaining({
            includeProjects: false,
            includeGeneral: false,
            includePromptTemplates: false,
            includeAgentHistory: true,
          }),
        }),
      );
    });
  });

  it('inspects archive, enforces locked private notice, restores and refreshes workspace', async () => {
    const inspectRes: BackupInspectResult = {
      filePath: 'C:/backups/archive.gufobak',
      fileSizeBytes: 2048,
      manifest: SAMPLE_MANIFEST,
    };
    const restoreRes: BackupRestoreResult = {
      projectsImported: 1,
      projectsSkipped: 0,
      chatSessionsImported: 2,
      chatSessionsSkipped: 1,
      galleryImagesImported: 1,
      galleryImagesSkipped: 0,
      mediaItemsImported: 2,
      mediaItemsSkipped: 0,
      writingWorksImported: 1,
      writingWorksSkipped: 0,
      projectReposImported: 1,
      projectReposSkipped: 0,
      promptTemplatesImported: 1,
      promptTemplatesSkipped: 0,
      agentFoldersImported: 2,
      agentFoldersSkipped: 0,
      agentConversationsImported: 4,
      agentConversationsSkipped: 0,
      skippedPrivateProjects: 1,
      warnings: [],
    };
    const onRestored = vi.fn();

    mockedInvoke.mockImplementation(async (cmd) => {
      if (cmd === 'backup_pick_and_inspect') return inspectRes;
      if (cmd === 'backup_restore') return restoreRes;
      if (cmd === 'project_list') return [];
      if (cmd === 'workspace_get_general_tab_prefs') return null;
      if (cmd === 'privacy_status') {
        return {
          ...DEFAULT_PRIVACY_STATUS,
          configured: true,
          unlocked: false,
          hasPrivateProjects: true,
        };
      }
      return null;
    });

    renderModal({ initialTab: 'restore', onRestored });

    fireEvent.click(screen.getByRole('button', { name: '選擇備份檔（.gufobak / .zip）' }));

    expect(await screen.findByText('archive.gufobak')).toBeTruthy();
    expect(
      screen.getByText(
        '此備份檔包含 1 個隱私專案。目前隱私空間已鎖定，還原時將自動略過；如需還原隱私專案請先解鎖。',
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '開始安全合併還原' }));

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith('backup_restore', {
        filePath: 'C:/backups/archive.gufobak',
        options: {
          includeProjects: true,
          includePrivate: false,
          includeAgentHistory: true,
        },
      });
    });

    await waitFor(() => {
      expect(onRestored).toHaveBeenCalledTimes(1);
    });
    expect(useWorkspaceStore.getState().contentRevision).toBe(1);
    expect(mockedInvoke).toHaveBeenCalledWith('project_list');
    expect(await screen.findByText('已依鎖定狀態略過 1 個隱私專案及其資料。')).toBeTruthy();
  });
});
