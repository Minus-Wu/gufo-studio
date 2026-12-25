import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { NavRail } from '../NavRail';

describe('NavRail', () => {
  it('對話與創作歸在「專案」之下，其他頁面各自一項', () => {
    const setActiveTab = vi.fn();
    const onOpenProject = vi.fn();
    const onCycleTheme = vi.fn();
    const onOpenCommandPalette = vi.fn();

    render(
      <NavRail
        activeTab="chat"
        setActiveTab={setActiveTab}
        onOpenProject={onOpenProject}
        locale="zh-TW"
        themeMode="dark"
        onCycleTheme={onCycleTheme}
        onOpenCommandPalette={onOpenCommandPalette}
      />,
    );

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      '專案',
      '知識庫',
      '外部對話',
      '配置',
      '即時日誌',
    ]);
    expect(screen.getByRole('tab', { name: '專案' })).toHaveAttribute('aria-selected', 'true');

    fireEvent.click(screen.getByRole('tab', { name: '專案' }));
    expect(onOpenProject).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('tab', { name: '配置' }));
    expect(setActiveTab).toHaveBeenCalledWith('config');

    fireEvent.click(screen.getByRole('button', { name: /命令面板/i }));
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /深色/i }));
    expect(onCycleTheme).toHaveBeenCalledTimes(1);
  });
});
