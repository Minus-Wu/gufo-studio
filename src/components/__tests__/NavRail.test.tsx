import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { NavRail } from '../NavRail';

describe('NavRail', () => {
  it('renders 7 single-language main navigation tabs and utility actions', () => {
    const setActiveTab = vi.fn();
    const onCycleTheme = vi.fn();
    const onToggleLocale = vi.fn();
    const onOpenCommandPalette = vi.fn();

    render(
      <NavRail
        activeTab="chat"
        setActiveTab={setActiveTab}
        locale="zh-TW"
        themeMode="dark"
        onCycleTheme={onCycleTheme}
        onToggleLocale={onToggleLocale}
        onOpenCommandPalette={onOpenCommandPalette}
      />,
    );

    expect(screen.getAllByRole('tab')).toHaveLength(7);
    expect(screen.getByRole('tab', { name: '對話' })).toHaveAttribute('aria-selected', 'true');

    fireEvent.click(screen.getByRole('tab', { name: '生圖' }));
    expect(setActiveTab).toHaveBeenCalledWith('image');

    fireEvent.click(screen.getByRole('tab', { name: '音樂' }));
    expect(setActiveTab).toHaveBeenCalledWith('music');

    fireEvent.click(screen.getByRole('tab', { name: '配置' }));
    expect(setActiveTab).toHaveBeenCalledWith('config');

    fireEvent.click(screen.getByRole('button', { name: /命令面板/i }));
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /深色/i }));
    expect(onCycleTheme).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /顯示語言/i }));
    expect(onToggleLocale).toHaveBeenCalledTimes(1);
  });
});
