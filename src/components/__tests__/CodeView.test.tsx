import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStudioStore } from '../../store/useStudioStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { Project } from '../../types';
import { CodeView } from '../CodeView';
import { ToastProvider } from '../ToastProvider';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class MockTerminal {
    cols = 100;
    rows = 30;
    loadAddon = vi.fn();
    open = vi.fn();
    write = vi.fn();
    reset = vi.fn();
    clear = vi.fn();
    focus = vi.fn();
    dispose = vi.fn();
    hasSelection = () => false;
    getSelection = () => '';
    attachCustomKeyEventHandler = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class MockFitAddon {
    fit = vi.fn();
  },
}));

const boundProject: Project = {
  id: 'p1',
  name: '開發專案',
  instructions: '',
  incognitoDefault: false,
  workspacePath: 'D:\\Code\\Demo',
  createdAt: 1,
  updatedAt: 1,
};

const renderCode = (
  props: Partial<React.ComponentProps<typeof CodeView>> = {},
) => {
  const onSendToChat = props.onSendToChat ?? vi.fn();
  render(
    <ToastProvider>
      <CodeView projectId="p1" onSendToChat={onSendToChat} {...props} />
    </ToastProvider>,
  );
  return { onSendToChat };
};

const openDrawer = async (name: '檔案' | '搜尋' | 'Git' | '快照') => {
  const group = await screen.findByRole('group', { name: '右側工具抽屜' });
  const pattern = name === 'Git' ? /^Git/ : name;
  fireEvent.click(within(group).getByRole('button', { name: pattern }));
  return screen.findByRole('region', { name: '次要 IDE 工作區' });
};

const openBottomDock = async (name: '終端機' | '問題診斷') => {
  const dock = await screen.findByRole('region', { name: '指令執行列' });
  const btn = within(dock).getByRole('button', { name });
  if (btn.getAttribute('aria-pressed') !== 'true') {
    fireEvent.click(btn);
  }
  return dock;
};

describe('CodeView', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    useStudioStore.setState({ locale: 'zh-TW' });
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useWorkspaceStore.setState({ projects: [boundProject], activeProjectId: 'p1' });

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case 'chat_list_sessions':
          return [];
        case 'chat_get_session':
          return null;
        case 'chat_create_session':
          return {
            id: 'code-s1',
            title: '新開發工作階段',
            systemPrompt: '',
            modelName: '',
            pinned: false,
            sessionKind: 'code',
            repoId: null,
            createdAt: 1,
            updatedAt: 1,
            messages: [],
          };
        case 'chat_save_messages':
          return null;
        case 'code_list_files':
          return {
            root: 'D:\\Code\\Demo',
            truncated: false,
            entries: [
              { path: 'package.json', name: 'package.json', isDir: false, size: 120, depth: 0 },
              { path: 'src', name: 'src', isDir: true, size: 0, depth: 0 },
              { path: 'src/app.ts', name: 'app.ts', isDir: false, size: 32, depth: 1 },
            ],
          };
        case 'code_git_info':
          return {
            isGitRepo: true,
            branch: 'main',
            entries: [{ path: 'src/app.ts', status: 'M' }],
            diff: '--- a/src/app.ts\n+++ b/src/app.ts\n-const x = 1;\n+const x = 2;',
            diffTruncated: false,
          };
        case 'code_read_file':
          if (args?.path === 'AGENTS.md' || args?.path === 'CLAUDE.md') {
            throw new Error('not found');
          }
          return {
            path: 'package.json',
            content: '{\n  "name": "demo"\n}',
            totalLines: 3,
            startLine: 1,
            endLine: 3,
            truncated: false,
            sizeBytes: 20,
          };
        case 'code_write_file':
          return {
            path: 'package.json',
            bytesWritten: 22,
            addedLines: 1,
            removedLines: 1,
            created: false,
            replacements: 1,
            diff: '',
          };
        case 'code_search':
          return {
            query: 'demo',
            matches: [{ path: 'package.json', line: 2, column: 12, preview: '  "name": "demo"' }],
            truncated: false,
            filesSearched: 2,
          };
        case 'code_run_command':
          return {
            command: 'npm test',
            cwd: 'D:\\Code\\Demo',
            exitCode: 1,
            stdout: 'FAIL sample.test.ts',
            stderr: 'boom',
            truncated: false,
            timedOut: false,
            elapsedMs: 321,
          };
        case 'select_folder':
          return 'D:\\Code\\Temp';
        case 'code_get_index_status':
          return {
            indexed: false,
            kbId: 'repo_demo',
            docCount: 0,
            chunkCount: 0,
            embeddedChunkCount: 0,
            embeddingModelTag: null,
            watchEnabled: false,
            updatedAt: null,
            embeddingEnabled: true,
            rerankEnabled: false,
          };
        case 'code_sync_index':
          return {
            status: {
              indexed: true,
              kbId: 'repo_demo',
              docCount: 2,
              chunkCount: 4,
              embeddedChunkCount: 4,
              embeddingModelTag: 'EmbeddingGemma-2',
              watchEnabled: false,
              updatedAt: 100,
              embeddingEnabled: true,
              rerankEnabled: false,
            },
            importResult: {
              imported_docs: 2,
              replaced_docs: 0,
              added_chunks: 4,
              embedded_chunks: 4,
              skipped_files: 0,
              errors: [],
              embedding_warning: null,
              unchanged_docs: 0,
              removed_docs: 0,
            },
          };
        case 'code_search_index':
          return {
            hits: [
              {
                chunk_id: 'chk1',
                kb_id: 'repo_demo',
                kb_name: 'idx',
                doc_id: 'd1',
                doc_name: 'package.json',
                chunk_index: 0,
                content: '"name": "demo"',
                score: 0.88,
                bm25_score: 0.8,
                vector_score: 0.9,
                match_mode: 'hybrid',
              },
            ],
            used_embedding: true,
            warning: null,
            elapsed_ms: 9,
          };
        case 'code_list_checkpoints':
          return [
            {
              id: 'cp-1',
              label: 'AI 修改',
              source: 'agent',
              createdAt: Date.now() - 5000,
              fileCount: 1,
              files: [{ path: 'package.json', existed: true, originalBytes: 20 }],
            },
          ];
        case 'code_preview_restore_checkpoint':
          return [
            {
              path: 'package.json',
              action: 'restore',
              diff: '--- a/package.json\n+++ b/package.json\n-"new"\n+"demo"',
              addedLines: 1,
              removedLines: 1,
            },
          ];
        case 'code_restore_checkpoint':
          return {
            restoredFiles: 1,
            deletedFiles: 0,
            unchangedFiles: 0,
            backupCheckpointId: 'cp-backup',
          };
        case 'code_detect_checkers':
          return [
            { id: 'tsc', label: 'TypeScript (tsc)', command: 'npx.cmd tsc --noEmit' },
          ];
        case 'code_parse_diagnostics':
          return [];
        case 'code_run_diagnostics':
          return {
            checker: 'tsc',
            command: 'npx.cmd tsc --noEmit',
            exitCode: 2,
            timedOut: false,
            elapsedMs: 280,
            errorCount: 1,
            warningCount: 0,
            diagnostics: [
              {
                file: 'package.json',
                line: 2,
                column: 3,
                severity: 'error',
                code: 'TS2322',
                message: 'Invalid demo field',
                source: 'tsc',
              },
            ],
            rawOutputPreview: 'package.json(2,3): error TS2322: Invalid demo field',
          };
        case 'code_task_list':
          return [];
        case 'code_task_start':
          return {
            taskId: 't-1',
            label: 'echo hi',
            command: 'echo hi',
            workspaceRoot: 'D:\\Code\\Demo',
            running: true,
            exitCode: null,
            stoppedByUser: false,
            startedAtMs: 1,
            endedAtMs: null,
            elapsedMs: 0,
            lineCount: 0,
          };
        case 'code_task_send_input':
          return null;
        case 'code_task_stop':
          return {
            taskId: 't-1',
            label: 'echo hi',
            command: 'echo hi',
            workspaceRoot: 'D:\\Code\\Demo',
            running: false,
            exitCode: null,
            stoppedByUser: true,
            startedAtMs: 1,
            endedAtMs: 500,
            elapsedMs: 499,
            lineCount: 1,
          };
        case 'code_task_read_output':
          return {
            taskId: 't-1',
            lines: [{ seq: 1, stream: 'stdout', text: 'ready' }],
            nextSeq: 2,
            truncated: false,
            running: true,
            exitCode: null,
            stoppedByUser: false,
          };
        case 'code_pty_shells':
          return [
            { id: 'pwsh', label: 'PowerShell 7', program: 'pwsh.exe', args: [], isDefault: true },
            { id: 'cmd', label: 'Command Prompt (CMD)', program: 'cmd.exe', args: [], isDefault: false },
          ];
        case 'code_pty_list':
          return [];
        case 'code_pty_create':
          return {
            sessionId: args?.shellId === 'cmd' ? 'pty-cmd' : 'pty-pwsh',
            shellId: String(args?.shellId ?? 'pwsh'),
            shellLabel: args?.shellId === 'cmd' ? 'Command Prompt (CMD)' : 'PowerShell 7',
            workspaceRoot: 'D:\\Code\\Demo',
            cols: 100,
            rows: 30,
            running: true,
            exitCode: null,
            startedAtMs: 1,
          };
        case 'code_pty_read_replay':
          return 'FAIL sample.test.ts\n';
        case 'code_pty_write':
        case 'code_pty_resize':
        case 'code_pty_close':
          return null;
        default:
          return null;
      }
    });
  });

  it('shows dedicated coding agent chat by default with secondary IDE drawer collapsed', async () => {
    renderCode();

    expect(
      await screen.findByText('你想在這個專案開發或排查什麼？'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '次要 IDE 工作區' })).not.toBeInTheDocument();

    // 頂欄右側工具抽屜只包含四選一（不包含終端機）
    const topGroup = await screen.findByRole('group', { name: '右側工具抽屜' });
    expect(within(topGroup).queryByRole('button', { name: '終端機' })).not.toBeInTheDocument();

    // 底部終端機為獨立區塊，預設收合，展開時不會打開右側工具抽屜
    const dock = await openBottomDock('終端機');
    expect(await within(dock).findByRole('combobox', { name: '選擇終端機類型' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '次要 IDE 工作區' })).not.toBeInTheDocument();
    fireEvent.click(within(dock).getByRole('button', { name: '終端機' }));

    const drawer = await openDrawer('檔案');
    expect(await within(drawer).findByRole('button', { name: 'package.json' })).toBeInTheDocument();

    await openDrawer('搜尋');
    expect(screen.getByPlaceholderText('搜尋程式碼關鍵字...')).toBeInTheDocument();

    await openDrawer('Git');
    expect(screen.getByRole('tab', { name: /Git/ })).toHaveAttribute('aria-selected', 'true');

    await openDrawer('快照');
    expect(screen.getByRole('tab', { name: '快照' })).toHaveAttribute('aria-selected', 'true');

    fireEvent.click(screen.getByRole('button', { name: '收合右側工具抽屜' }));
    expect(screen.queryByRole('region', { name: '次要 IDE 工作區' })).not.toBeInTheDocument();
  });

  it('loads workspace files, views/edits/saves a file, and sends it to chat', async () => {
    renderCode();
    const drawer = await openDrawer('檔案');

    expect(await within(drawer).findByRole('button', { name: 'package.json' })).toBeInTheDocument();
    expect(screen.getAllByText('main').length).toBeGreaterThanOrEqual(1);

    fireEvent.click(within(drawer).getByRole('button', { name: 'package.json' }));
    await waitFor(() =>
      expect(document.querySelector('.code-viewer-pre')?.textContent).toContain('"name": "demo"'),
    );

    fireEvent.click(screen.getByRole('button', { name: '編輯' }));
    const editor = screen.getByRole('textbox', { name: 'package.json' });
    fireEvent.change(editor, { target: { value: '{\n  "name": "demo2"\n}' } });
    fireEvent.click(screen.getByRole('button', { name: '儲存' }));

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('code_write_file', {
        workspaceRoot: 'D:\\Code\\Demo',
        path: 'package.json',
        content: '{\n  "name": "demo2"\n}',
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: '帶入對話' }));
    await waitFor(() => {
      const box = document.querySelector('.code-agent-textarea') as HTMLTextAreaElement;
      expect(box?.value).toContain('package.json');
      expect(box?.value).toContain('"name": "demo2"');
    });
  });

  it('searches code, runs preset commands, and sends failure output to AI', async () => {
    renderCode();
    await openDrawer('搜尋');
    const dock = await openBottomDock('終端機');
    expect(await within(dock).findByRole('button', { name: 'npm test' })).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('搜尋程式碼關鍵字...'), {
      target: { value: 'demo' },
    });
    fireEvent.keyDown(screen.getByPlaceholderText('搜尋程式碼關鍵字...'), { key: 'Enter' });
    expect(await screen.findByText('package.json:2')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'npm test' }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('code_pty_write', {
        sessionId: 'pty-pwsh',
        data: 'npm test\r',
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: '請 AI 分析' }));
    await waitFor(() => {
      const box = document.querySelector('.code-agent-textarea') as HTMLTextAreaElement;
      expect(box?.value).toContain('FAIL sample.test.ts');
    });
  });

  it('never writes project workspacePath to backend in incognito mode', async () => {
    renderCode({ incognito: true });
    fireEvent.click(screen.getByRole('button', { name: '選擇程式碼資料夾' }));

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('select_folder', {
        title: '選擇專案程式碼根目錄',
        defaultPath: null,
        absolute: true,
      }),
    );
    expect(await screen.findByText('D:\\Code\\Temp')).toBeInTheDocument();
    expect(invokeMock).not.toHaveBeenCalledWith('project_update', expect.anything());
  });

  it('syncs semantic index, searches semantically, and opens normalized file path', async () => {
    renderCode();
    await openDrawer('搜尋');
    fireEvent.click(screen.getByRole('button', { name: '語意索引' }));
    expect(await screen.findByText('尚未建立語意索引')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '建立索引' }));
    expect(await screen.findByText('已索引 2 檔 · 4 片段')).toBeInTheDocument();

    const input = screen.getByPlaceholderText('以自然語言或符號名稱搜尋程式碼...');
    fireEvent.change(input, { target: { value: 'demo config' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    const hitBtn = await screen.findByText('88%');
    fireEvent.click(hitBtn.closest('button')!);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('code_read_file', {
        workspaceRoot: 'D:\\Code\\Demo',
        path: 'package.json',
        startLine: 1,
        endLine: 500,
      }),
    );
  });

  it('previews and restores checkpoints, and supports drawer close and session sidebar toggle', async () => {
    renderCode();
    await openDrawer('快照');
    expect(await screen.findByText('AI 修改')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '預覽差異' }));
    expect(await screen.findByText('回復預覽：AI 修改')).toBeInTheDocument();
    expect(screen.getByText('+"demo"')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '確認回復' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '確認回復' }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('code_restore_checkpoint', {
        workspaceRoot: 'D:\\Code\\Demo',
        checkpointId: 'cp-1',
        path: null,
        createBackup: true,
      }),
    );

    // 收合右側次要 IDE 抽屜
    fireEvent.click(screen.getByRole('button', { name: '收合右側工具抽屜' }));
    expect(screen.queryByRole('tablist', { name: '工作區側欄' })).not.toBeInTheDocument();

    // 頂欄收合並重新展開左側程式對話歷史側欄
    fireEvent.click(screen.getByRole('button', { name: '收合側欄' }));
    expect(screen.getByRole('button', { name: '展開側欄' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '展開側欄' }));
    expect(screen.getByRole('button', { name: '收合側欄' })).toBeInTheDocument();
  });

  it('runs diagnostics, jumps to highlighted line with inline hint, and asks AI to fix', async () => {
    renderCode();
    await openDrawer('檔案');
    const dock = await openBottomDock('問題診斷');

    fireEvent.click(await within(dock).findByRole('button', { name: /TypeScript \(tsc\)/ }));

    const row = await screen.findByText('Invalid demo field');
    fireEvent.click(row.closest('button')!);

    await waitFor(() => {
      const highlighted = document.querySelector('.code-viewer-line.highlighted.has-error');
      expect(highlighted).not.toBeNull();
      expect(highlighted?.textContent).toContain('[TS2322] Invalid demo field');
    });

    fireEvent.click(screen.getByRole('button', { name: '請 AI 自動修正' }));
    await waitFor(() => {
      const box = document.querySelector('.code-agent-textarea') as HTMLTextAreaElement;
      expect(box?.value).toContain('package.json:2:3 [TS2322]: Invalid demo field');
    });
  });

  it('switches PTY shell type, runs preset command, and closes terminal tab', async () => {
    renderCode();
    const dock = await openBottomDock('終端機');

    const shellSelect = await within(dock).findByRole('combobox', { name: '選擇終端機類型' });
    fireEvent.change(shellSelect, { target: { value: 'cmd' } });
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        'code_pty_create',
        expect.objectContaining({
          workspaceRoot: 'D:\\Code\\Demo',
          shellId: 'cmd',
        }),
      ),
    );

    const closeBtns = within(dock).getAllByRole('button', { name: '關閉終端機分頁' });
    fireEvent.click(closeBtns[0]);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('code_pty_close', { sessionId: 'pty-pwsh' }),
    );
  });

  it('switches multiple repos, clones/renames via modal, handles remote redirect, and switches branches', async () => {
    const repoList = [
      {
        id: 'repo-a',
        projectId: 'p1',
        displayName: 'web-old',
        storageMode: 'managed' as const,
        localPath: 'D:\\Code\\Demo',
        remoteName: 'origin',
        remoteUrl: 'https://github.com/org/web-old.git',
        remoteHistory: [],
        defaultBranch: 'main',
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'repo-b',
        projectId: 'p1',
        displayName: 'api-svc',
        storageMode: 'linked' as const,
        localPath: 'D:\\Code\\Api',
        remoteName: 'origin',
        remoteUrl: 'https://github.com/org/api-svc.git',
        remoteHistory: [],
        defaultBranch: 'main',
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    const baseImpl = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      switch (cmd) {
        case 'code_list_repos':
          return repoList;
        case 'code_git_fetch':
          return {
            repo: repoList[0],
            action: 'fetch',
            branch: 'main',
            stdout: '',
            stderr: 'remote: This repository moved.',
            suggestedRemoteUrl: 'https://github.com/org/web-new.git',
            suggestedDisplayName: 'web-new',
          };
        case 'code_update_repo':
          repoList[0] = {
            ...repoList[0],
            displayName: (args.displayName as string) || repoList[0].displayName,
            remoteUrl: (args.remoteUrl as string) ?? repoList[0].remoteUrl,
          };
          return repoList[0];
        case 'code_git_branches':
          return {
            current: 'main',
            local: ['main', 'dev'],
            remote: ['origin/main'],
          };
        case 'code_git_checkout':
          return {
            repo: repoList[0],
            action: 'checkout',
            branch: args.branch as string,
            stdout: '',
            stderr: '',
            suggestedRemoteUrl: null,
            suggestedDisplayName: null,
          };
        default:
          return baseImpl(cmd, args);
      }
    });

    renderCode();
    const repoSelect = await screen.findByRole('combobox', { name: '切換專案儲存庫' });
    expect(repoSelect).toHaveValue('repo-a');

    // 切換到第二個 Repo
    fireEvent.change(repoSelect, { target: { value: 'repo-b' } });
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('code_list_files', expect.objectContaining({
        workspaceRoot: 'D:\\Code\\Api',
      })),
    );

    // 切回第一個 Repo 並測試 Git Fetch 偵測 301 Redirect 轉址提示與一鍵更新
    fireEvent.change(repoSelect, { target: { value: 'repo-a' } });
    await openDrawer('Git');
    fireEvent.click(await screen.findByRole('button', { name: 'Fetch' }));

    expect(
      await screen.findByText(/偵測到遠端儲存庫已改名或搬遷至：https:\/\/github\.com\/org\/web-new\.git/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '更新位址並更名為「web-new」' }));

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('code_update_repo', {
        repoId: 'repo-a',
        displayName: 'web-new',
        remoteName: null,
        remoteUrl: 'https://github.com/org/web-new.git',
        applyGitRemote: true,
      }),
    );

    // 測試分支面板與建立新分支
    fireEvent.click(screen.getByRole('button', { name: '分支' }));
    const newBranchInput = await screen.findByPlaceholderText('新分支名稱...');
    fireEvent.change(newBranchInput, { target: { value: 'feat/rename' } });
    fireEvent.click(screen.getByRole('button', { name: '建立' }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('code_git_checkout', {
        repoId: 'repo-a',
        branch: 'feat/rename',
        createNew: true,
      }),
    );
  });
});
