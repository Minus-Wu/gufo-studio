import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStudioStore } from '../../store/useStudioStore';
import { ChatSessionSummary } from '../../types';
import { ChatSidebar } from '../chat/ChatSidebar';

const sampleSessions: ChatSessionSummary[] = [
  {
    id: 's1',
    title: 'Rust 效能調校',
    systemPrompt: '',
    modelName: 'qwen',
    pinned: false,
    messageCount: 3,
    preview: '討論 async runtime',
    createdAt: Date.now() - 10_000,
    updatedAt: Date.now() - 5_000,
  },
];

describe('ChatSidebar', () => {
  const createProps = (overrides?: Partial<React.ComponentProps<typeof ChatSidebar>>) => ({
    sessions: sampleSessions,
    activeSessionId: 's1',
    searchQuery: '',
    isGenerating: false,
    onSearchChange: vi.fn(),
    onSelectSession: vi.fn(),
    onNewChat: vi.fn(),
    onRenameSession: vi.fn(),
    onTogglePinSession: vi.fn(),
    onDeleteSession: vi.fn(),
    onExportSession: vi.fn(),
    onCollapse: vi.fn(),
    ...overrides,
  });

  beforeEach(() => {
    useStudioStore.setState({ locale: 'zh-TW' });
  });

  it('renders sessions and triggers new chat, search clear, pin, export, and delete', () => {
    const props = createProps({ searchQuery: 'Rust' });
    render(<ChatSidebar {...props} />);

    expect(screen.getByText('Rust 效能調校')).toBeInTheDocument();
    expect(screen.getByText('討論 async runtime')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '新對話' }));
    expect(props.onNewChat).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '清除搜尋' }));
    expect(props.onSearchChange).toHaveBeenCalledWith('');

    fireEvent.click(screen.getByTitle('釘選置頂'));
    expect(props.onTogglePinSession).toHaveBeenCalledWith('s1', true);

    fireEvent.click(screen.getByTitle('匯出 Markdown'));
    expect(props.onExportSession).toHaveBeenCalledWith('s1', 'markdown');

    fireEvent.click(screen.getByTitle('刪除對話'));
    expect(props.onDeleteSession).toHaveBeenCalledWith('s1');
  });

  it('supports inline rename with Enter confirm and Escape cancel', () => {
    const props = createProps();
    render(<ChatSidebar {...props} />);

    fireEvent.click(screen.getByTitle('重新命名'));
    const input = screen.getByDisplayValue('Rust 效能調校');
    fireEvent.change(input, { target: { value: 'Gufo 調校' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(props.onRenameSession).toHaveBeenCalledWith('s1', 'Gufo 調校');

    fireEvent.click(screen.getByTitle('重新命名'));
    const input2 = screen.getByDisplayValue('Rust 效能調校');
    fireEvent.change(input2, { target: { value: '不儲存的名稱' } });
    fireEvent.keyDown(input2, { key: 'Escape' });
    expect(props.onRenameSession).toHaveBeenCalledTimes(1);
  });

  it('renders localized English UI when locale is en', () => {
    useStudioStore.setState({ locale: 'en' });
    render(<ChatSidebar {...createProps({ sessions: [] })} />);

    expect(screen.getByRole('button', { name: 'New Chat' })).toBeInTheDocument();
    expect(screen.getByText('No saved conversations yet')).toBeInTheDocument();
  });

  it('對話標題可用鍵盤聚焦，點擊只會選取一次', () => {
    const props = createProps({
      sessions: [...sampleSessions, { ...sampleSessions[0], id: 's2', title: '第二個對話' }],
    });
    render(<ChatSidebar {...props} />);
    expect(screen.getByRole('button', { name: 'Rust 效能調校' })).toHaveAttribute(
      'aria-current',
      'true',
    );
    const other = screen.getByRole('button', { name: '第二個對話' });
    expect(other).not.toHaveAttribute('aria-current');
    fireEvent.click(other);
    expect(props.onSelectSession).toHaveBeenCalledTimes(1);
    expect(props.onSelectSession).toHaveBeenCalledWith('s2');
  });

  it('輸入法選字時的 Enter 不會提早完成重新命名', () => {
    const props = createProps();
    render(<ChatSidebar {...props} />);
    fireEvent.click(screen.getByTitle('重新命名'));
    const input = screen.getByDisplayValue('Rust 效能調校');
    fireEvent.change(input, { target: { value: '新名稱' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(props.onRenameSession).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(props.onRenameSession).toHaveBeenCalledWith('s1', '新名稱');
  });
});
