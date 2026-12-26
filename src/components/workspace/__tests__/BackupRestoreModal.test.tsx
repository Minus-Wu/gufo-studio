import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { ToastProvider } from '../../ToastProvider';
import {
  DEFAULT_PUBLIC_ENVIRONMENT,
  PUBLIC_ENVIRONMENT_ID,
  useWorkspaceStore,
} from '../../../store/useWorkspaceStore';
import { BackupRestoreModal } from '../BackupRestoreModal';
import type { BackupExportResult, BackupInspectResult, BackupRestoreResult } from '../../../types';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);

const SAMPLE_MANIFEST = {
  formatVersion: 1,
  createdAt: 1_750_000_000_000,
  environmentName: '工作',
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
    projects: 1,
    chatSessions: 3,
    chatMessages: 12,
    galleryImages: 1,
    mediaItems: 2,
    writingWorks: 1,
    writingChapters: 2,
    writingLoreEntries: 1,
    writingSharedLore: 0,
    projectRepos: 1,
    promptTemplates: 1,
    agentFolders: 2,
    agentConversations: 4,
  },
  projects: [{ id: 'proj_pub', name: '公開專案' }],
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
          environmentId: PUBLIC_ENVIRONMENT_ID,
          createdAt: 100,
          updatedAt: 100,
        },
      ],
      activeEnvironmentId: PUBLIC_ENVIRONMENT_ID,
      environments: [DEFAULT_PUBLIC_ENVIRONMENT],
      contentRevision: 0,
    });
  });

  it('shows active environment export hint and exports successfully', async () => {
    const exportRes: BackupExportResult = {
      filePath: 'C:/backups/test.gufobak',
      fileSizeBytes: 4096,
      manifest: SAMPLE_MANIFEST,
      warnings: [],
    };
    mockedInvoke.mockResolvedValueOnce(exportRes);

    renderModal();

    expect(
      screen.getByText('目前備份範圍為環境「公開」底下的內容（外部對話與全域範本為共用）。'),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '選擇位置並開始備份' }));

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith(
        'backup_export',
        expect.objectContaining({
          options: expect.objectContaining({
            includeProjects: true,
            includeGeneral: true,
            includeAgentHistory: true,
          }),
        }),
      );
    });
    expect(await screen.findByText('C:/backups/test.gufobak')).toBeTruthy();
  });

  it('shows unencrypted warning when exporting from a password-protected environment', async () => {
    useWorkspaceStore.setState({
      activeEnvironmentId: 'env_work',
      environments: [
        DEFAULT_PUBLIC_ENVIRONMENT,
        {
          id: 'env_work',
          name: '工作',
          isDefault: false,
          hasPassword: true,
          projectCount: 1,
          createdAt: 100,
          updatedAt: 100,
        },
      ],
    });
    mockedInvoke.mockResolvedValueOnce({
      filePath: 'C:/backups/work.gufobak',
      fileSizeBytes: 8192,
      manifest: SAMPLE_MANIFEST,
      warnings: [],
    } satisfies BackupExportResult);

    renderModal();

    expect(
      screen.getByText(
        '提醒：目前環境「工作」受密碼保護，但 .gufobak 備份檔未加密，請妥善保存或自行加密。',
      ),
    ).toBeTruthy();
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

  it('inspects archive showing source environment, restores into active env and refreshes workspace', async () => {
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
      writingSharedLoreImported: 0,
      writingSharedLoreSkipped: 0,
      projectReposImported: 1,
      projectReposSkipped: 0,
      promptTemplatesImported: 1,
      promptTemplatesSkipped: 0,
      agentFoldersImported: 2,
      agentFoldersSkipped: 0,
      agentConversationsImported: 4,
      agentConversationsSkipped: 0,
      warnings: [],
    };
    const onRestored = vi.fn();

    mockedInvoke.mockImplementation(async (cmd) => {
      if (cmd === 'backup_pick_and_inspect') return inspectRes;
      if (cmd === 'backup_restore') return restoreRes;
      if (cmd === 'project_list') return [];
      if (cmd === 'project_get_general_tab_prefs') return null;
      if (cmd === 'environment_state') {
        return {
          activeEnvironmentId: PUBLIC_ENVIRONMENT_ID,
          environments: [DEFAULT_PUBLIC_ENVIRONMENT],
          autoLockMinutes: 15,
          lockOnMinimize: true,
          covered: false,
        };
      }
      return null;
    });

    renderModal({ initialTab: 'restore', onRestored });

    fireEvent.click(screen.getByRole('button', { name: '選擇備份檔（.gufobak / .zip）' }));

    expect(await screen.findByText('archive.gufobak')).toBeTruthy();
    expect(screen.getByText('工作')).toBeTruthy();
    expect(
      screen.getByText('專案與「一般」創作內容將安全合併還原至目前環境「公開」。'),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '開始安全合併還原' }));

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith('backup_restore', {
        filePath: 'C:/backups/archive.gufobak',
        options: {
          includeProjects: true,
          includeAgentHistory: true,
        },
      });
    });

    await waitFor(() => {
      expect(onRestored).toHaveBeenCalledTimes(1);
    });
    expect(useWorkspaceStore.getState().contentRevision).toBe(1);
    expect(mockedInvoke).toHaveBeenCalledWith('project_list');
  });
});
