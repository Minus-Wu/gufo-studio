import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStudioStore } from '../../store/useStudioStore';
import type {
  AgentConversationDetail,
  AgentConversationSummary,
  AgentFolder,
} from '../../types';
import { AgentHistoryView } from '../AgentHistoryView';
import { ToastProvider } from '../ToastProvider';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const SAMPLE_LIST: AgentConversationSummary[] = [
  {
    id: 'ag-1',
    source: 'antigravity',
    sourceId: '11111111-1111-1111-1111-111111111111',
    title: '重構圖片檢視視窗',
    preview: '已完成重構',
    workspacePaths: ['d:\\Code\\gufo-studio'],
    parentSourceId: '',
    messageCount: 2,
    startedAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_100_000,
    importedAt: 1_700_000_200_000,
    repoId: null,
    repoName: null,
    projectId: null,
    projectName: null,
    continuedSessionId: null,
    hasHandoffSummary: false,
    folderId: null,
  },
];

const SAMPLE_FOLDERS: AgentFolder[] = [
  { id: 'f-root', parentId: null, name: '開發專案', sortOrder: 0, createdAt: 1, updatedAt: 1 },
  { id: 'f-sub', parentId: 'f-root', name: 'Gufo', sortOrder: 0, createdAt: 2, updatedAt: 2 },
];

const SAMPLE_DETAIL: AgentConversationDetail = {
  ...SAMPLE_LIST[0],
  handoffSummary: '',
  messages: [
    {
      id: 'm1',
      role: 'user',
      content: '請幫我檢查縮放計算',
      toolCalls: [],
      attachments: [],
      timestamp: 1_700_000_000_000,
      isError: false,
    },
    {
      id: 'm2',
      role: 'assistant',
      content: '我已檢查完畢並加上邊界測試。',
      reasoning: '先看 imageZoom.ts',
      toolCalls: [
        {
          name: 'read_file',
          summary: 'src/utils/imageZoom.ts',
          output: 'export function clampZoom() {}',
          isError: false,
        },
      ],
      attachments: [],
      timestamp: 1_700_000_050_000,
      model: 'gemini-test',
      isError: false,
    },
  ],
};

describe('AgentHistoryView', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    useStudioStore.setState({ locale: 'zh-TW' });
  });

  it('renders conversation list, loads detail messages, and disables continue when unlinked', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'agent_folder_list') return [];
      if (cmd === 'agent_conversation_list') return SAMPLE_LIST;
      if (cmd === 'agent_conversation_get') return SAMPLE_DETAIL;
      return null;
    });

    render(
      <ToastProvider>
        <AgentHistoryView />
      </ToastProvider>,
    );

    await waitFor(() => {
      expect(screen.getAllByText('重構圖片檢視視窗').length).toBeGreaterThan(0);
    });

    await waitFor(() => {
      expect(screen.getByText('請幫我檢查縮放計算')).toBeInTheDocument();
      expect(screen.getByText('我已檢查完畢並加上邊界測試。')).toBeInTheDocument();
    });

    const continueBtn = screen.getByRole('button', { name: '繼續開發' });
    expect(continueBtn).toBeDisabled();

    // 展開工具呼叫後才顯示輸出內容
    expect(screen.queryByText('export function clampZoom() {}')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /工具呼叫（1）/ }));
    expect(screen.getByText('export function clampZoom() {}')).toBeInTheDocument();
  });

  it('renders folder tree, moves conversation via dropdown, and passes folderId when importing', async () => {
    const listWithFolder: AgentConversationSummary[] = [
      { ...SAMPLE_LIST[0], folderId: 'f-sub' },
    ];
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'agent_folder_list') return SAMPLE_FOLDERS;
      if (cmd === 'agent_conversation_list') return listWithFolder;
      if (cmd === 'agent_conversation_get') return { ...SAMPLE_DETAIL, folderId: 'f-sub' };
      if (cmd === 'agent_conversation_move') return 1;
      if (cmd === 'agent_import_default_source') return 'C:\\fake\\antigravity';
      if (cmd === 'agent_import_scan') {
        return {
          sourceDir: 'C:\\fake\\antigravity',
          warning: null,
          candidates: [
            {
              sourceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
              title: '新歷史對話',
              workspacePaths: [],
              lastActivityAt: 1_700_000_000_000,
              size: 1024,
              isSubagent: false,
              alreadyImported: false,
              needsUpdate: false,
              sourceKind: 'db',
            },
          ],
        };
      }
      if (cmd === 'agent_import_run') {
        return { imported: 1, updated: 0, unchanged: 0, failed: [] };
      }
      return null;
    });

    render(
      <ToastProvider>
        <AgentHistoryView />
      </ToastProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('開發專案')).toBeInTheDocument();
      expect(screen.getByText('Gufo')).toBeInTheDocument();
    });

    const folderSelect = screen.getByLabelText('分類資料夾');
    fireEvent.change(folderSelect, { target: { value: 'f-root' } });
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('agent_conversation_move', {
        ids: ['ag-1'],
        folderId: 'f-root',
      });
    });

    // 開啟匯入視窗，選擇目標資料夾後掃描並匯入
    fireEvent.click(screen.getByRole('button', { name: '匯入…' }));
    const targetSelect = await screen.findByLabelText('匯入至資料夾');
    fireEvent.change(targetSelect, { target: { value: 'f-sub' } });
    fireEvent.click(screen.getByRole('button', { name: '掃描' }));
    await waitFor(() => {
      expect(screen.getByText('新歷史對話')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '匯入所選（1）' }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('agent_import_run', {
        sourceDir: 'C:\\fake\\antigravity',
        sourceIds: ['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'],
        folderId: 'f-sub',
      });
    });
  });
});
