import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStudioStore } from '../../store/useStudioStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { Project } from '../../types';
import { ToastProvider } from '../ToastProvider';
import { ProjectTabBar } from '../workspace/ProjectTabBar';

const invokeMock = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const makeProject = (id: string, name: string, tabPrefs?: Project['tabPrefs']): Project => ({
  id,
  name,
  instructions: '',
  incognitoDefault: false,
  tabPrefs,
  createdAt: 1,
  updatedAt: 1,
});

const getTabLabels = () =>
  within(screen.getByRole('navigation', { name: '專案內容' }))
    .getAllByRole('button')
    .map((b) => b.textContent);

const renderTabBar = (activeTab: React.ComponentProps<typeof ProjectTabBar>['activeTab'] = 'chat') => {
  const onSelect = vi.fn();
  render(
    <ToastProvider>
      <ProjectTabBar activeTab={activeTab} onSelect={onSelect} />
    </ToastProvider>,
  );
  return { onSelect };
};

describe('ProjectTabBar（依專案獨立，含總覽）', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(null);
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useStudioStore.setState({ activeTab: 'chat' });
  });

  it('支援拖曳「總覽」改變順序並寫入該專案（不影響其他專案與一般）', async () => {
    useWorkspaceStore.setState({
      projects: [makeProject('p1', '小說'), makeProject('p2', '開發')],
      activeProjectId: 'p1',
    });
    renderTabBar('project');

    const overviewTab = screen.getByRole('button', { name: '總覽' });
    const writingTab = screen.getByRole('button', { name: '文本' });
    const dataTransfer = {
      effectAllowed: '',
      dropEffect: '',
      setData: vi.fn(),
      getData: () => 'project',
    };

    fireEvent.dragStart(overviewTab, { dataTransfer });
    fireEvent.dragOver(writingTab, { dataTransfer });
    fireEvent.drop(writingTab, { dataTransfer });

    expect(getTabLabels()).toEqual(['對話', '生圖', '語音', '音樂', '程式', '文本', '總覽']);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('project_set_tab_prefs', {
        projectId: 'p1',
        tabPrefs: {
          order: ['chat', 'image', 'audio', 'music', 'code', 'writing', 'project'],
          hidden: [],
        },
      });
    });

    // 專案 p2 與「一般」維持預設順序
    expect(useWorkspaceStore.getState().projects.find((p) => p.id === 'p2')?.tabPrefs).toBeUndefined();
    expect(useWorkspaceStore.getState().generalTabPrefs.order[0]).toBe('project');
  });

  it('彈窗顯示目前專案名稱、可關閉「總覽」並禁止關閉最後一個可見項目', async () => {
    useWorkspaceStore.setState({
      projects: [makeProject('p1', '小說')],
      activeProjectId: 'p1',
    });
    useStudioStore.setState({ activeTab: 'project' });
    renderTabBar('project');

    const customizeBtn = screen.getByRole('button', { name: '自訂分頁' });
    fireEvent.click(customizeBtn);

    const dialog = screen.getByRole('dialog', { name: '自訂分頁 · 小說' });
    // 關閉目前所在的「總覽」分頁，應自動回退至第一個可見項目「對話」
    fireEvent.click(within(dialog).getByRole('switch', { name: '顯示 總覽' }));
    expect(useStudioStore.getState().activeTab).toBe('chat');
    expect(getTabLabels()).toEqual(['對話', '生圖', '語音', '音樂', '程式', '文本']);
    expect(customizeBtn).toHaveTextContent('1');

    // 再關閉 5 個項目，最後剩下「文本」時開關應停用
    for (const name of ['對話', '生圖', '語音', '音樂', '程式']) {
      fireEvent.click(within(dialog).getByRole('switch', { name: `顯示 ${name}` }));
    }
    expect(getTabLabels()).toEqual(['文本']);
    expect(within(dialog).getByRole('switch', { name: '顯示 文本' })).toBeDisabled();
    expect(customizeBtn).toHaveTextContent('6');

    // 還原預設
    fireEvent.click(within(dialog).getByRole('button', { name: '還原預設' }));
    expect(getTabLabels()).toEqual(['總覽', '對話', '生圖', '語音', '音樂', '程式', '文本']);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(customizeBtn).toHaveFocus();
  });
});
