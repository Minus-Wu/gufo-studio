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
    onToggleLocale: vi.fn(),
    onStartServer: vi.fn(),
    onStopServer: vi.fn(),
    onRefreshHardware: vi.fn(),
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

  it('shows empty state when no command matches query', () => {
    render(<CommandPaletteModal {...createProps({ locale: 'en' })} />);

    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'zzzz-nonexistent-command' } });

    expect(screen.getByText('No matching commands or tabs found.')).toBeInTheDocument();
  });
});
