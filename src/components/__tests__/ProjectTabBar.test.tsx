import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStudioStore } from '../../store/useStudioStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { ProjectTabBar } from '../workspace/ProjectTabBar';

const getTabLabels = () =>
  within(screen.getByRole('navigation', { name: '專案內容' }))
    .getAllByRole('button')
    .map((b) => b.textContent);

describe('ProjectTabBar 自訂順序與顯示開關', () => {
  beforeEach(() => {
    localStorage.clear();
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useWorkspaceStore.getState().resetWorkspaceTabPrefs();
    useStudioStore.setState({ activeTab: 'chat' });
  });

  it('支援在分頁列直接拖曳調整順序，總覽固定在最前方', () => {
    const onSelect = vi.fn();
    render(<ProjectTabBar activeTab="chat" onSelect={onSelect} />);

    const writingTab = screen.getByRole('button', { name: '文本' });
    const chatTab = screen.getByRole('button', { name: '對話' });
    const dataTransfer = {
      effectAllowed: '',
      dropEffect: '',
      setData: vi.fn(),
      getData: () => 'writing',
    };

    fireEvent.dragStart(writingTab, { dataTransfer });
    fireEvent.dragOver(chatTab, { dataTransfer });
    fireEvent.drop(chatTab, { dataTransfer });

    expect(getTabLabels()).toEqual(['總覽', '文本', '對話', '生圖', '語音', '音樂', '程式']);
  });

  it('開啟自訂面板可上移／下移、關閉目前分頁自動回退、隱藏全部後仍留總覽並可還原', () => {
    const onSelect = vi.fn();
    render(<ProjectTabBar activeTab="chat" onSelect={onSelect} />);

    const customizeBtn = screen.getByRole('button', { name: '自訂創作項目' });
    fireEvent.click(customizeBtn);

    const dialog = screen.getByRole('dialog', { name: '自訂創作項目' });
    fireEvent.click(within(dialog).getByRole('button', { name: '下移 對話' }));
    expect(getTabLabels()).toEqual(['總覽', '生圖', '對話', '語音', '音樂', '程式', '文本']);

    // 關閉目前所在的「對話」分頁，activeTab 應跳到第一個可見項目「生圖」
    fireEvent.click(within(dialog).getByRole('switch', { name: '顯示 對話' }));
    expect(useStudioStore.getState().activeTab).toBe('image');
    expect(getTabLabels()).toEqual(['總覽', '生圖', '語音', '音樂', '程式', '文本']);
    expect(customizeBtn).toHaveTextContent('1');

    // 關閉其餘全部項目後，「總覽」仍保留
    for (const name of ['生圖', '語音', '音樂', '程式', '文本']) {
      fireEvent.click(within(dialog).getByRole('switch', { name: `顯示 ${name}` }));
    }
    expect(getTabLabels()).toEqual(['總覽']);
    expect(useStudioStore.getState().activeTab).toBe('project');
    expect(customizeBtn).toHaveTextContent('6');

    // 還原預設
    fireEvent.click(within(dialog).getByRole('button', { name: '還原預設' }));
    expect(getTabLabels()).toEqual(['總覽', '對話', '生圖', '語音', '音樂', '程式', '文本']);

    // Esc 關閉並還原焦點
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(customizeBtn).toHaveFocus();
  });
});
