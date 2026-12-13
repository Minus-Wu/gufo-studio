import { describe, expect, it } from 'vitest';
import { buildWebSearchPromptBlock, formatWebProviderLabel } from '../webSearchHelpers';

describe('webSearchHelpers', () => {
  it('formats single and combined provider labels', () => {
    expect(formatWebProviderLabel('duckduckgo')).toBe('DuckDuckGo');
    expect(formatWebProviderLabel('bing_news+bing_rss')).toBe('Bing 新聞 + Bing RSS');
    expect(formatWebProviderLabel('searxng')).toBe('SearXNG');
  });

  it('builds web search prompt block with date and citations', () => {
    const block = buildWebSearchPromptBlock([
      {
        title: 'Gufo Release',
        url: 'https://github.com/gufo-org/gufo',
        domain: 'github.com',
        snippet: 'Local inference engine',
        published_date: '2026-12-10',
      },
    ]);
    expect(block).toContain('[W1] 標題：Gufo Release');
    expect(block).toContain('網址：https://github.com/gufo-org/gufo');
    expect(block).toContain('日期：2026-12-10');
    expect(block).toContain('摘要：Local inference engine');
    expect(block).not.toContain('{{date}}');
    expect(block).not.toContain('{{results}}');
  });
});
