import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStudioStore } from '../../store/useStudioStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { Project, ProjectInput } from '../../types';
import { ToastProvider } from '../ToastProvider';
import { WorkspaceSwitcher } from '../workspace/WorkspaceSwitcher';

const invokeMock = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const project = (id: string, input: Partial<ProjectInput> = {}): Project => ({
  id,
  name: id,
  instructions: '',
  incognitoDefault: false,
  createdAt: 1,
  updatedAt: 1,
  ...input,
});

const store = () => useWorkspaceStore.getState();
const picker = () => screen.getByRole('combobox', { name: '切換專案' });
const incognitoButton = () => screen.getByRole('button', { name: '無痕' });

function renderSwitcher(projects: Project[]) {
  useWorkspaceStore.setState({ projects });
  render(
    <ToastProvider>
      <WorkspaceSwitcher />
    </ToastProvider>,
  );
}

describe('WorkspaceSwitcher', () => {
  beforeEach(() => {
    localStorage.clear();
    useStudioStore.setState({ locale: 'zh-TW' });
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string, payload: { id: string; input: ProjectInput }) => {
      if (cmd === 'project_create') return project('new', payload.input);
      if (cmd === 'project_update') return project(payload.id, payload.input);
      return null;
    });
  });

  it('建立第一個專案後直接進入', async () => {
    renderSwitcher([]);
    fireEvent.click(screen.getByRole('button', { name: '新增專案' }));
    fireEvent.change(screen.getByLabelText('專案名稱'), { target: { value: '小說' } });
    fireEvent.click(screen.getByRole('button', { name: '建立並進入' }));

    await waitFor(() => expect(store().activeProjectId).toBe('new'));
    expect(invokeMock).toHaveBeenCalledWith('project_create', {
      input: {
        name: '小說',
        instructions: '',
        incognitoDefault: false,
        workspacePath: '',
        isPrivate: false,
      },
    });
    expect(picker()).toHaveValue('new');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('無痕模式沒有內容時直接切換，有內容時先確認', async () => {
    renderSwitcher([project('p1')]);
    fireEvent.click(incognitoButton());
    await waitFor(() => expect(incognitoButton()).toHaveAttribute('aria-pressed', 'true'));
    fireEvent.click(incognitoButton());
    await waitFor(() => expect(incognitoButton()).toHaveAttribute('aria-pressed', 'false'));

    fireEvent.click(incognitoButton());
    await waitFor(() => expect(store().incognito).toBe(true));
    store().markIncognitoContent();
    fireEvent.change(picker(), { target: { value: 'p1' } });
    fireEvent.click(await screen.findByRole('button', { name: '取消' }));
    expect(store()).toMatchObject({ activeProjectId: null, incognito: true });

    fireEvent.change(picker(), { target: { value: 'p1' } });
    fireEvent.click(await screen.findByRole('button', { name: '捨棄並離開' }));
    await waitFor(() => expect(store().activeProjectId).toBe('p1'));
    expect(store()).toMatchObject({ incognito: false, incognitoHasContent: false });
  });

  it('無痕模式啟用時按鈕帶有閃爍樣式並於提示中顯示提醒與限制', async () => {
    useStudioStore.setState({ activeTab: 'chat' });
    renderSwitcher([project('p1')]);
    fireEvent.click(incognitoButton());

    await waitFor(() => expect(incognitoButton()).toHaveAttribute('aria-pressed', 'true'));
    expect(incognitoButton()).toHaveClass('is-incognito');
    expect(incognitoButton().title).toContain('無痕模式：這裡的內容不會儲存，離開後無法復原。');
    expect(incognitoButton().title).toContain('網路搜尋與 MCP 工具仍會把內容送到對應的服務。');
    expect(incognitoButton().title).toContain('結束無痕模式');
  });

  it('對話生成中不能切換專案，但仍可開啟無痕模式', () => {
    useWorkspaceStore.setState({ chatGenerating: true });
    renderSwitcher([project('p1')]);
    expect(picker()).toBeDisabled();
    expect(incognitoButton()).toBeEnabled();
  });

  it('有未儲存的變更時按 Esc 先確認，取消後保留內容', async () => {
    useWorkspaceStore.setState({ activeProjectId: 'p1' });
    renderSwitcher([project('p1')]);
    fireEvent.click(screen.getByRole('button', { name: '管理專案' }));
    fireEvent.change(screen.getByLabelText(/^專案指示/), { target: { value: '新的指示' } });
    fireEvent.keyDown(window, { key: 'Escape' });
    await screen.findByText('捨棄未儲存的變更？');
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText('捨棄未儲存的變更？')).not.toBeInTheDocument());
    expect(screen.getByLabelText(/^專案指示/)).toHaveValue('新的指示');
  });

  it.each([
    ['移到「一般」', false],
    ['連同對話與作品檔案一起刪除', true],
  ])('刪除專案時選擇「%s」', async (label, deleteContents) => {
    useWorkspaceStore.setState({ activeProjectId: 'p1' });
    renderSwitcher([project('p1'), project('p2')]);
    fireEvent.click(screen.getByRole('button', { name: '管理專案' }));
    fireEvent.click(screen.getByRole('button', { name: '刪除專案' }));
    expect(invokeMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: label }));

    await waitFor(() => expect(store().activeProjectId).toBeNull());
    expect(invokeMock).toHaveBeenCalledWith('project_delete', { id: 'p1', deleteContents });
  });
});
