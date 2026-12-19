import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStudioStore } from '../../store/useStudioStore';
import { MarkdownRenderer } from '../chat/MarkdownRenderer';

const openSafeExternalUrlMock = vi.fn();
const copyTextMock = vi.fn().mockResolvedValue(true);

vi.mock('../../utils/webSearchHelpers', async () => {
  const actual = await vi.importActual<typeof import('../../utils/webSearchHelpers')>(
    '../../utils/webSearchHelpers',
  );
  return {
    ...actual,
    openSafeExternalUrl: (...args: unknown[]) => openSafeExternalUrlMock(...args),
  };
});

vi.mock('../CopyButton', () => ({
  copyText: (...args: unknown[]) => copyTextMock(...args),
}));

describe('MarkdownRenderer', () => {
  beforeEach(() => {
    openSafeExternalUrlMock.mockClear();
    copyTextMock.mockClear();
    useStudioStore.setState({ locale: 'zh-TW', themeMode: 'dark' });
  });

  it('renders headings, GFM tables, and highlighted code blocks with copy button', async () => {
    const md = [
      '# 標題範例',
      '',
      '| 欄位 | 數值 |',
      '| --- | --- |',
      '| A | 42 |',
      '',
      '```ts',
      'const value = 42;',
      '```',
    ].join('\n');

    render(<MarkdownRenderer content={md} />);

    expect(screen.getByRole('heading', { name: '標題範例' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '42' })).toBeInTheDocument();
    expect(screen.getByText('ts')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '複製' }));
    await waitFor(() => expect(copyTextMock).toHaveBeenCalledWith('const value = 42;'));
    expect(screen.getByText('已複製')).toBeInTheDocument();
  });

  it('intercepts links and delegates to openSafeExternalUrl', () => {
    render(<MarkdownRenderer content="[Gufo](https://example.com/docs)" />);

    fireEvent.click(screen.getByRole('link', { name: 'Gufo' }));
    expect(openSafeExternalUrlMock).toHaveBeenCalledWith('https://example.com/docs');
  });

  it('keeps mermaid block as source code with hint while streaming', () => {
    const md = ['```mermaid', 'graph TD', '  A --> B', '```'].join('\n');
    render(<MarkdownRenderer content={md} isStreaming />);

    expect(screen.getByText(/串流完成後渲染圖表/)).toBeInTheDocument();
    expect(screen.getByText(/A --> B/)).toBeInTheDocument();
  });
});
