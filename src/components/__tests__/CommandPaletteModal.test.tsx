import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CommandPaletteModal } from '../CommandPaletteModal';

describe('CommandPaletteModal', () => {
  const createProps = (overrides?: Partial<React.ComponentProps<typeof CommandPaletteModal>>) => ({
    onClose: vi.fn(),
    locale: 'zh-TW' as const,
    themeMode: 'dark' as const,
    serverRunning: false,
    onSelectTab: vi.fn(),
    onSelectConfigSubTab: vi.fn(),
    onOpenBenchmark: vi.fn(),
    onCycleTheme: vi.fn(),
    onStartServer: vi.fn(),
    onStopServer: vi.fn(),
    onRefreshHardware: vi.fn(),
    projects: [],
    activeProjectId: null,
    incognito: false,
    onSwitchProject: vi.fn(),
    onToggleIncognito: vi.fn(),
    ...overrides,
  });

  it('filters items by query and executes selected item via Enter', () => {
    const props = createProps();
    render(<CommandPaletteModal {...props} />);

    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'benchmark' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(props.onOpenBenchmark).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('supports keyboard navigation with ArrowDown and Escape dismissal', () => {
    const props = createProps();
    render(<CommandPaletteModal {...props} />);

    const input = screen.getByRole('textbox');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(props.onSelectTab).toHaveBeenCalledWith('image');
    expect(props.onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['重排', 'rerank_engine'],
    ['12224', 'embedding_engine'],
    ['語音', 'audio_engine'],
    ['yue2', 'music_engine'],
  ])('搜尋「%s」可開啟引擎設定頁', (query, tab) => {
    const props = createProps();
    render(<CommandPaletteModal {...props} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: query } });
    fireEvent.click(screen.getByText(/引擎設定$/));
    expect(props.onSelectConfigSubTab).toHaveBeenCalledWith(tab);
  });

  it('可切換到其他專案與無痕模式，不列出目前的專案', () => {
    const project = { instructions: '', incognitoDefault: false, createdAt: 1, updatedAt: 1 };
    const props = createProps({
      projects: [
        { ...project, id: 'p1', name: '小說' },
        { ...project, id: 'p2', name: '翻譯' },
      ],
      activeProjectId: 'p1',
    });
    render(<CommandPaletteModal {...props} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '專案' } });
    expect(screen.queryByText('切換專案：小說')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('切換專案：翻譯'));
    expect(props.onSwitchProject).toHaveBeenCalledWith('p2');
    fireEvent.click(screen.getByText('切換專案：一般'));
    expect(props.onSwitchProject).toHaveBeenLastCalledWith(null);

    fireEvent.change(screen.getByRole('textbox'), { target: { value: '無痕' } });
    fireEvent.click(screen.getByText('開啟無痕模式'));
    expect(props.onToggleIncognito).toHaveBeenCalledTimes(1);
  });

  it('搜尋「小說」或「文本」可切換至文本創作分頁', () => {
    const props = createProps();
    render(<CommandPaletteModal {...props} />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '小說' } });
    fireEvent.click(screen.getByText('文本 (Writing)'));
    expect(props.onSelectTab).toHaveBeenCalledWith('writing');
  });

  it('shows empty state when no command matches query', () => {
    render(<CommandPaletteModal {...createProps({ locale: 'en' })} />);

    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'zzzz-nonexistent-command' } });

    expect(screen.getByText('No matching commands or tabs found.')).toBeInTheDocument();
  });
});
