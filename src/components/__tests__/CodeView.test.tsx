import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

describe('CodeView', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    useStudioStore.setState({ locale: 'zh-TW' });
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useWorkspaceStore.setState({ projects: [boundProject], activeProjectId: 'p1' });

    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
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
        default:
          return null;
      }
    });
  });

  it('loads workspace files, views/edits/saves a file, and sends it to chat', async () => {
    const { onSendToChat } = renderCode();

    expect(await screen.findByText('package.json')).toBeInTheDocument();
    expect(screen.getByText('main')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'package.json' }));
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
    expect(onSendToChat).toHaveBeenCalledWith({
      attachments: [expect.objectContaining({ name: 'package.json' })],
    });
  });

  it('searches code, runs preset commands, and sends failure output to AI', async () => {
    const { onSendToChat } = renderCode();
    expect(await screen.findByRole('button', { name: 'npm test' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: '搜尋' }));
    fireEvent.change(screen.getByPlaceholderText('搜尋程式碼關鍵字...'), {
      target: { value: 'demo' },
    });
    fireEvent.keyDown(screen.getByPlaceholderText('搜尋程式碼關鍵字...'), { key: 'Enter' });
    expect(await screen.findByText('package.json:2')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'npm test' }));
    expect(await screen.findByText(/FAIL sample\.test\.ts/)).toBeInTheDocument();
    expect(screen.getByText('Exit 1')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '請 AI 協助分析' }));
    expect(onSendToChat).toHaveBeenCalledWith({
      prompt: expect.stringContaining('FAIL sample.test.ts'),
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
});
