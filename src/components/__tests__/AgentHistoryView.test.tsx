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

    // 展開工具群組與單筆工具呼叫後才顯示輸出內容
    expect(screen.queryByText('export function clampZoom() {}')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '讀取 imageZoom.ts' }));
    expect(screen.getByText('read_file')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /read_file/ }));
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
      expect(screen.getAllByText('開發專案').length).toBeGreaterThan(0);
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
        source: 'antigravity',
        sourceDir: 'C:\\fake\\antigravity',
        sourceIds: ['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'],
        folderId: 'f-sub',
        force: false,
      });
    });
  });

  it('filters conversations by source and switches source inside import modal', async () => {
    window.localStorage.clear();
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'agent_folder_list') return [];
      if (cmd === 'agent_conversation_list') {
        if (args?.source === 'opencode') {
          return [{ ...SAMPLE_LIST[0], id: 'oc-1', source: 'opencode', title: 'OpenCode 對話' }];
        }
        return [
          SAMPLE_LIST[0],
          { ...SAMPLE_LIST[0], id: 'oc-1', source: 'opencode', title: 'OpenCode 對話' },
        ];
      }
      if (cmd === 'agent_conversation_get') return SAMPLE_DETAIL;
      if (cmd === 'agent_import_default_source') {
        if (args?.source === 'opencode') return 'C:\\fake\\opencode';
        return 'C:\\fake\\antigravity';
      }
      if (cmd === 'agent_import_scan') {
        return {
          source: args?.source ?? 'antigravity',
          sourceDir: args?.sourceDir ?? '',
          warning: null,
          candidates: [
            {
              sourceId: 'ses_123',
              title: 'OpenCode 掃描結果',
              workspacePaths: ['d:\\Code\\demo'],
              lastActivityAt: 1_700_000_000_000,
              size: 512,
              isSubagent: false,
              alreadyImported: false,
              needsUpdate: false,
              sourceKind: 'db',
            },
          ],
        };
      }
      return null;
    });

    render(
      <ToastProvider>
        <AgentHistoryView />
      </ToastProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('OpenCode 對話')).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText('篩選對話來源'), { target: { value: 'opencode' } });
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'agent_conversation_list',
        expect.objectContaining({ source: 'opencode' }),
      );
    });

    // 切換匯入視窗的對話來源並掃描
    fireEvent.click(screen.getByRole('button', { name: '匯入…' }));
    const sourceSelect = await screen.findByLabelText('對話來源');
    fireEvent.change(sourceSelect, { target: { value: 'opencode' } });
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('agent_import_default_source', {
        source: 'opencode',
      });
    });
    const sourceInput = screen.getByLabelText('來源資料夾（唯讀）') as HTMLInputElement;
    await waitFor(() => {
      expect(sourceInput.value).toBe('C:\\fake\\opencode');
    });
    fireEvent.click(screen.getByRole('button', { name: '掃描' }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('agent_import_scan', {
        source: 'opencode',
        sourceDir: 'C:\\fake\\opencode',
      });
      expect(screen.getByText('OpenCode 掃描結果')).toBeInTheDocument();
    });
  });

  it('renders Claude Code task card, collapsible context, tool input/output copy, images lightbox, and force reimport', async () => {
    window.localStorage.clear();
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:fake-iso-png');
    URL.revokeObjectURL = vi.fn();

    try {
      const ccSummary: AgentConversationSummary = {
        ...SAMPLE_LIST[0],
        id: 'cc-1',
        source: 'claude_code',
        sourceId: 'sess-cc-1',
        title: '修正 anime 風格下孩童頭髮的破碎陰影',
        messageCount: 2,
      };
      const ccDetail: AgentConversationDetail = {
        ...ccSummary,
        handoffSummary: '',
        messages: [
          {
            id: 'cc-u1',
            role: 'user',
            content:
              '<system-reminder>\nLinked sessions info\n</system-reminder>\n\nBackground (from parent):\nBevy 0.20 規則內容\n\nTask:\n請修正孩童頭髮側面破碎陰影',
            toolCalls: [],
            attachments: [],
            timestamp: 1_700_000_000_000,
            isError: false,
          },
          {
            id: 'cc-a1',
            role: 'assistant',
            content: '已檢查法線與陰影設定。',
            toolCalls: [
              {
                name: 'Bash',
                summary: 'cargo build -p studio',
                input: 'cargo build -p studio\necho ok',
                output: 'Finished dev profile',
                isError: false,
              },
              {
                name: 'Read',
                summary: 'shots/iso.png',
                input: 'shots/iso.png',
                images: [
                  {
                    id: 'claude_code__sess-cc-1/0123456789abcdef.png',
                    mimeType: 'image/png',
                    label: 'iso.png',
                  },
                ],
                isError: false,
              },
            ],
            attachments: [],
            timestamp: 1_700_000_005_000,
            model: 'claude-opus',
            isError: false,
          },
        ],
      };

      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'agent_folder_list') return [];
        if (cmd === 'agent_conversation_list') return [ccSummary];
        if (cmd === 'agent_conversation_get') return ccDetail;
        if (cmd === 'agent_media_read') return new Uint8Array([137, 80, 78, 71]).buffer;
        if (cmd === 'agent_import_default_source') return 'C:\\fake\\claude';
        if (cmd === 'agent_import_scan') {
          return {
            source: 'claude_code',
            sourceDir: 'C:\\fake\\claude',
            warning: null,
            candidates: [
              {
                sourceId: 'sess-cc-1',
                title: '修正 anime 風格下孩童頭髮的破碎陰影',
                workspacePaths: [],
                lastActivityAt: 1_700_000_000_000,
                size: 2048,
                isSubagent: false,
                alreadyImported: true,
                needsUpdate: false,
                sourceKind: 'transcript',
              },
            ],
          };
        }
        if (cmd === 'agent_import_run') {
          return { imported: 0, updated: 1, unchanged: 0, failed: [] };
        }
        return null;
      });

      render(
        <ToastProvider>
          <AgentHistoryView />
        </ToastProvider>,
      );

      // 驗證 Task 卡片與系統提示/背景脈絡收合
      await waitFor(() => {
        expect(screen.getByText('Task')).toBeInTheDocument();
        expect(screen.getByText('請修正孩童頭髮側面破碎陰影')).toBeInTheDocument();
      });
      expect(screen.queryByText('Bevy 0.20 規則內容')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '背景脈絡' }));
      expect(screen.getByText('Bevy 0.20 規則內容')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '系統提示（1）' })).toBeInTheDocument();

      // 驗證工具群組摘要與縮圖讀取、燈箱開啟
      expect(screen.getByRole('button', { name: '執行了 1 個指令、讀取 iso.png' })).toBeInTheDocument();
      const thumbBtn = await screen.findByRole('button', { name: 'iso.png' });
      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith('agent_media_read', {
          mediaId: 'claude_code__sess-cc-1/0123456789abcdef.png',
        });
      });
      fireEvent.click(thumbBtn);
      const lightbox = await screen.findByRole('dialog', { name: 'iso.png' });
      expect(lightbox).toHaveTextContent('1 / 1');
      fireEvent.keyDown(window, { key: 'Escape' });
      await waitFor(() => {
        expect(screen.queryByRole('dialog', { name: 'iso.png' })).not.toBeInTheDocument();
      });

      // 展開工具群組與單筆 Bash 工具檢查可複製的輸入與輸出區塊
      fireEvent.click(screen.getByRole('button', { name: '執行了 1 個指令、讀取 iso.png' }));
      fireEvent.click(screen.getByRole('button', { name: /Bash/ }));
      expect(screen.getByText('Finished dev profile')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '複製輸入參數' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '複製執行輸出' })).toBeInTheDocument();

      // 測試強制重新匯入傳遞 force: true
      fireEvent.click(screen.getByRole('button', { name: '匯入…' }));
      const sourceSelect = await screen.findByLabelText('對話來源');
      fireEvent.change(sourceSelect, { target: { value: 'claude_code' } });
      await waitFor(() => {
        expect((screen.getByLabelText('來源資料夾（唯讀）') as HTMLInputElement).value).toBe(
          'C:\\fake\\claude',
        );
      });
      fireEvent.click(screen.getByRole('button', { name: '掃描' }));
      const forceCheckbox = await screen.findByLabelText('強制重新匯入');
      fireEvent.click(forceCheckbox);
      fireEvent.click(screen.getByRole('button', { name: '匯入所選（1）' }));
      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith('agent_import_run', {
          source: 'claude_code',
          sourceDir: 'C:\\fake\\claude',
          sourceIds: ['sess-cc-1'],
          folderId: null,
          force: true,
        });
      });
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('supports batch select, move, link, and delete', async () => {
    const twoItems: AgentConversationSummary[] = [
      { ...SAMPLE_LIST[0], id: 'ag-1', title: '對話一', folderId: null },
      {
        ...SAMPLE_LIST[0],
        id: 'ag-2',
        sourceId: '22222222-2222-2222-2222-222222222222',
        title: '對話二',
        folderId: null,
      },
    ];
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'agent_folder_list') return SAMPLE_FOLDERS;
      if (cmd === 'agent_conversation_list') return twoItems;
      if (cmd === 'agent_conversation_get') return { ...SAMPLE_DETAIL, id: 'ag-1', title: '對話一' };
      if (cmd === 'agent_conversation_move') return 2;
      if (cmd === 'agent_conversation_batch_link_targets') {
        return [
          {
            repo: {
              id: 'r1',
              projectId: 'p1',
              displayName: 'gufo-studio',
              storageMode: 'linked',
              localPath: 'd:\\Code\\gufo-studio',
              remoteName: 'origin',
              remoteUrl: '',
              remoteHistory: [],
              defaultBranch: 'main',
              createdAt: 1,
              updatedAt: 1,
            },
            projectName: 'Gufo 專案',
            matchKind: 'exact',
          },
        ];
      }
      if (cmd === 'agent_conversation_link_many') return 2;
      if (cmd === 'agent_conversation_delete_many') return 2;
      return null;
    });

    render(
      <ToastProvider>
        <AgentHistoryView />
      </ToastProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('對話二')).toBeInTheDocument();
    });

    // 進入批次管理並全選
    fireEvent.click(screen.getByRole('button', { name: '批次管理' }));
    const toolbar = screen.getByRole('toolbar', { name: '批次管理' });
    fireEvent.click(screen.getByRole('button', { name: '全選' }));
    expect(toolbar).toHaveTextContent('已選 2 則');

    // 批次移動至資料夾
    fireEvent.click(screen.getByRole('button', { name: '移動' }));
    const moveDialog = await screen.findByRole('dialog', { name: '批次移動對話' });
    const moveSelect = moveDialog.querySelector('select') as HTMLSelectElement;
    fireEvent.change(moveSelect, { target: { value: 'f-root' } });
    fireEvent.click(moveDialog.querySelector('button.btn-primary') as HTMLButtonElement);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('agent_conversation_move', {
        ids: ['ag-1', 'ag-2'],
        folderId: 'f-root',
      });
    });

    // 再次全選並批次配對儲存庫
    fireEvent.click(screen.getByRole('button', { name: '全選' }));
    fireEvent.click(screen.getByRole('button', { name: '配對' }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('agent_conversation_batch_link_targets', {
        ids: ['ag-1', 'ag-2'],
      });
    });
    const linkDialog = screen.getByRole('dialog', { name: '配對儲存庫' });
    await waitFor(() => {
      expect(linkDialog.textContent).toContain('gufo-studio');
    });
    fireEvent.click(linkDialog.querySelector('button.btn-primary') as HTMLButtonElement);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('agent_conversation_link_many', {
        ids: ['ag-1', 'ag-2'],
        repoId: 'r1',
      });
    });

    // 再次全選並批次刪除（經確認視窗）
    fireEvent.click(screen.getByRole('button', { name: '全選' }));
    fireEvent.click(screen.getByRole('button', { name: '刪除' }));
    const confirmDialog = await screen.findByRole('dialog');
    const confirmButtons = confirmDialog.querySelectorAll('button');
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('agent_conversation_delete_many', {
        ids: ['ag-1', 'ag-2'],
      });
    });
  });
});
