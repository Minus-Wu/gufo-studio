import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PtySessionSummary, TerminalShellProfile } from '../../../types';
import { ToastProvider } from '../../ToastProvider';
import { CodePtyTerminal } from '../CodePtyTerminal';

const invokeMock = vi.fn();
const listenMock = vi.fn();
const termWriteMock = vi.fn();
const termResetMock = vi.fn();
const termClearMock = vi.fn();
const termFocusMock = vi.fn();
const termDisposeMock = vi.fn();
const fitMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => listenMock(...args),
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class MockTerminal {
    cols = 100;
    rows = 30;
    loadAddon = vi.fn();
    open = vi.fn();
    write = termWriteMock;
    reset = termResetMock;
    clear = termClearMock;
    focus = termFocusMock;
    dispose = termDisposeMock;
    hasSelection = () => false;
    getSelection = () => '';
    attachCustomKeyEventHandler = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class MockFitAddon {
    fit = fitMock;
  },
}));

const SHELLS: TerminalShellProfile[] = [
  { id: 'pwsh', label: 'PowerShell 7', program: 'pwsh.exe', args: ['-NoLogo'], isDefault: true },
  { id: 'cmd', label: 'Command Prompt (CMD)', program: 'cmd.exe', args: [], isDefault: false },
  { id: 'git-bash', label: 'Git Bash', program: 'bash.exe', args: [], isDefault: false },
];

function makeSession(sessionId: string, shellId: string, shellLabel: string): PtySessionSummary {
  return {
    sessionId,
    shellId,
    shellLabel,
    workspaceRoot: 'D:\\repo',
    cols: 100,
    rows: 30,
    running: true,
    exitCode: null,
    startedAtMs: 1000,
  };
}

describe('CodePtyTerminal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    listenMock.mockResolvedValue(() => {});

    let counter = 0;
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'code_pty_shells') return Promise.resolve(SHELLS);
      if (cmd === 'code_pty_list') return Promise.resolve([]);
      if (cmd === 'code_pty_create') {
        counter += 1;
        const sid = String(args?.shellId ?? 'pwsh');
        const profile = SHELLS.find((s) => s.id === sid) ?? SHELLS[0];
        return Promise.resolve(makeSession(`pty-${counter}`, profile.id, profile.label));
      }
      if (cmd === 'code_pty_read_replay') return Promise.resolve('PS D:\\repo> ');
      return Promise.resolve(null);
    });
  });

  it('auto-spawns default shell, switches shell type, runs preset, and closes tab', async () => {
    const onAskAi = vi.fn();
    render(
      <ToastProvider>
        <CodePtyTerminal
          workspacePath={'D:\\repo'}
          workspaceName="repo"
          presets={[{ id: 'test', label: 'cargo test', command: 'cargo test' }]}
          incognito={false}
          visible={true}
          focusSignal={1}
          onAskAiWithOutput={onAskAi}
        />
      </ToastProvider>,
    );

    // 自動建立預設 PowerShell 7 終端機
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'code_pty_create',
        expect.objectContaining({ workspaceRoot: 'D:\\repo', shellId: 'pwsh' }),
      );
    });
    expect(screen.getByRole('combobox', { name: '選擇終端機類型' })).toBeInTheDocument();

    // 切換成 Git Bash 會記住偏好並開啟新的分頁
    fireEvent.change(screen.getByRole('combobox', { name: '選擇終端機類型' }), {
      target: { value: 'git-bash' },
    });
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'code_pty_create',
        expect.objectContaining({ workspaceRoot: 'D:\\repo', shellId: 'git-bash' }),
      );
    });
    expect(await screen.findByRole('tab', { name: 'Git Bash' })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // 點擊快捷指令會將指令連同 Enter 寫入目前 PTY
    fireEvent.click(screen.getByRole('button', { name: 'cargo test' }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'code_pty_write',
        expect.objectContaining({ sessionId: 'pty-2', data: 'cargo test\r' }),
      );
    });

    // 關閉第一個分頁會呼叫 code_pty_close
    const closeButtons = screen.getAllByRole('button', { name: '關閉終端機分頁' });
    fireEvent.click(closeButtons[0]);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('code_pty_close', { sessionId: 'pty-1' });
    });
  });
});
