import { describe, it, expect } from 'vitest';
import {
  buildRagPromptBlock,
  buildServerMetrics,
  BUILTIN_PROMPT_TEMPLATES,
  deriveSessionTitle,
  estimateContextUsage,
  estimateTextTokens,
  formatAttachmentsPromptBlock,
  formatDurationSeconds,
  formatFileSize,
  formatMs,
  isSupportedTextAttachment,
  joinSystemPrompts,
  round1,
  WELCOME_MESSAGE_CONTENT,
} from '../chatHelpers';
import { ChatAttachment, ChatMessage, RagSearchHit } from '../../types';

describe('chatHelpers', () => {
  it('WELCOME_MESSAGE_CONTENT mentions Gufo Studio', () => {
    expect(WELCOME_MESSAGE_CONTENT).toContain('Gufo Studio');
  });

  it('round1 rounds to one decimal place', () => {
    expect(round1(12.349)).toBe(12.3);
    expect(round1(12.35)).toBe(12.4);
  });

  it('formatMs formats millisecond durations with thousands separators', () => {
    expect(formatMs(0)).toBe('0ms');
    expect(formatMs(938)).toBe('938ms');
    expect(formatMs(11162)).toBe('11,162ms');
    expect(formatMs(175441)).toBe('175,441ms');
    expect(formatMs(1234.56, 1)).toBe('1,234.6ms');
    expect(formatMs(-5)).toBe('0ms');
    expect(formatMs(Number.NaN)).toBe('0ms');
  });

  it('buildServerMetrics prefers gufo ttft and computes cacheHitPct', () => {
    const metrics = buildServerMetrics(
      {
        prompt_n: 20,
        prompt_ms: 15.24,
        prompt_per_second: 1312.34,
        predicted_n: 50,
        predicted_per_second: 42.66,
        cache_n: 80,
        draft_n: 40,
        draft_n_accepted: 30,
      },
      {
        prompt_tokens: 100,
        completion_tokens: 50,
        prompt_tokens_details: { cached_tokens: 80 },
        gufo: {
          ttft_ms: 18.4,
          cache_hit: true,
          cache_disk_hit: true,
        },
      },
      999
    );

    expect(metrics.approximate).toBe(false);
    expect(metrics.tokensPerSec).toBe(42.7);
    expect(metrics.ttftMs).toBe(18.4);
    expect(metrics.promptTokens).toBe(100);
    expect(metrics.prefillTokens).toBe(20);
    expect(metrics.prefillTps).toBe(1312.3);
    expect(metrics.cachedTokens).toBe(80);
    expect(metrics.cacheSource).toBe('disk');
    expect(metrics.cacheHitPct).toBe(80);
    expect(metrics.draftTokens).toBe(40);
    expect(metrics.draftAccepted).toBe(30);
  });

  it('buildServerMetrics falls back to clientTtftMs and miss source when no cache hit', () => {
    const metrics = buildServerMetrics(
      { prompt_n: 0, predicted_n: 10, predicted_per_second: 10 },
      { prompt_tokens: 50, completion_tokens: 10, gufo: { cache_miss_reason: 'prefix_changed' } },
      25
    );
    expect(metrics.ttftMs).toBe(25);
    expect(metrics.cacheSource).toBe('miss');
    expect(metrics.cacheMissReason).toBe('prefix_changed');
    expect(metrics.prefillTps).toBeUndefined();
  });

  it('buildRagPromptBlock returns empty string for empty hits and substitutes {{context}}', () => {
    expect(buildRagPromptBlock([])).toBe('');
    const hit: RagSearchHit = {
      chunk_id: 'c1',
      kb_id: 'kb1',
      kb_name: 'Docs',
      doc_id: 'd1',
      doc_name: 'guide.md',
      chunk_index: 2,
      content: 'Strix Halo has 96GB UMA.',
      score: 0.91,
      bm25_score: 0.8,
      vector_score: 0.95,
      match_mode: 'hybrid',
    };
    const withPlaceholder = buildRagPromptBlock([hit], 'Context:\n{{context}}\nEnd');
    expect(withPlaceholder).toContain('[1] 來源：guide.md（知識庫：Docs，切片 #3）');
    expect(withPlaceholder).toContain('Strix Halo has 96GB UMA.');
    expect(withPlaceholder).toContain('End');

    const withoutPlaceholder = buildRagPromptBlock([hit], 'Please read:');
    expect(withoutPlaceholder.startsWith('Please read:\n\n[1]')).toBe(true);
  });

  it('deriveSessionTitle truncates long prompts and falls back to attachment name', () => {
    expect(deriveSessionTitle('   你好\n\n世界   ')).toBe('你好 世界');
    expect(deriveSessionTitle('a'.repeat(40))).toBe(`${'a'.repeat(32)}...`);
    const att: ChatAttachment = {
      id: 'att1',
      name: 'schema.sql',
      mimeType: 'text/plain',
      size: 256,
      content: 'SELECT 1;',
    };
    expect(deriveSessionTitle('   ', [att])).toBe('附件：schema.sql');
    expect(deriveSessionTitle('')).toBe('新對話');
  });

  it('formatAttachmentsPromptBlock renders fenced code with truncation indicator', () => {
    const att: ChatAttachment = {
      id: 'a1',
      name: 'app.ts',
      mimeType: 'text/typescript',
      size: 2048,
      content: 'export const x = 1;',
      truncated: true,
    };
    const formatted = formatAttachmentsPromptBlock([att]);
    expect(formatted).toContain('【附件 1：app.ts (2 KB)（內容過長已截斷）】');
    expect(formatted).toContain('```ts\nexport const x = 1;\n```');
  });

  it('isSupportedTextAttachment accepts text/code extensions and rejects binaries', () => {
    expect(isSupportedTextAttachment({ name: 'README.md', type: '' })).toBe(true);
    expect(isSupportedTextAttachment({ name: 'main.rs', type: '' })).toBe(true);
    expect(isSupportedTextAttachment({ name: 'Dockerfile', type: '' })).toBe(true);
    expect(isSupportedTextAttachment({ name: 'notes.custom', type: 'text/plain' })).toBe(true);
    expect(isSupportedTextAttachment({ name: 'archive.zip', type: 'application/zip' })).toBe(false);
    expect(isSupportedTextAttachment({ name: 'photo.png', type: 'image/png' })).toBe(false);
  });

  it('formats file size and thinking duration seconds', () => {
    expect(formatFileSize(500)).toBe('500 B');
    expect(formatFileSize(1536)).toBe('1.5 KB');
    expect(formatFileSize(2 * 1024 * 1024)).toBe('2 MB');
    expect(formatDurationSeconds(undefined)).toBe('');
    expect(formatDurationSeconds(4321)).toBe('4.3s');
  });

  it('estimateContextUsage uses exact server metrics base plus draft delta and thresholds', () => {
    expect(BUILTIN_PROMPT_TEMPLATES.length).toBeGreaterThanOrEqual(5);
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateTextTokens('你好世界')).toBeGreaterThan(0);

    const msgs: ChatMessage[] = [
      {
        id: 'welcome',
        role: 'assistant',
        content: WELCOME_MESSAGE_CONTENT,
        timestamp: 1,
        excludeFromContext: true,
      },
      { id: 'u1', role: 'user', content: 'Hi', timestamp: 2 },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Hello!',
        timestamp: 3,
        metrics: { approximate: false, promptTokens: 760, completionTokens: 40 },
      },
    ];

    const warn = estimateContextUsage({
      messages: msgs,
      systemPrompt: 'sys',
      draftInput: '',
      draftAttachments: [],
      draftImageCount: 0,
      contextWindow: 1024,
    });
    expect(warn.isExactBase).toBe(true);
    expect(warn.usedTokens).toBe(800);
    expect(warn.level).toBe('warning');

    const danger = estimateContextUsage({
      messages: msgs,
      systemPrompt: 'sys',
      draftInput: '',
      draftAttachments: [],
      draftImageCount: 1,
      contextWindow: 1024,
    });
    expect(danger.ratioPct).toBe(100);
    expect(danger.level).toBe('danger');
  });

  it('estimateContextUsage ignores assistant generated images in token estimate', () => {
    const withAssistantImage = estimateContextUsage({
      messages: [
        {
          id: 'a-gen',
          role: 'assistant',
          content: 'Done',
          timestamp: 1,
          images: [{ url: 'data:image/png;base64,AAAA', name: 'generated-1.png' }],
        },
      ],
      systemPrompt: '',
      draftInput: '',
      draftAttachments: [],
      draftImageCount: 0,
      contextWindow: 4096,
    });
    const withoutImage = estimateContextUsage({
      messages: [
        {
          id: 'a-gen',
          role: 'assistant',
          content: 'Done',
          timestamp: 1,
        },
      ],
      systemPrompt: '',
      draftInput: '',
      draftAttachments: [],
      draftImageCount: 0,
      contextWindow: 4096,
    });
    expect(withAssistantImage.usedTokens).toBe(withoutImage.usedTokens);
  });
});

describe('joinSystemPrompts', () => {
  it('專案指示在前，並略過空白內容', () => {
    expect(joinSystemPrompts(' 專案 ', '對話')).toBe('專案\n\n對話');
    expect(joinSystemPrompts('', ' 對話 ')).toBe('對話');
    expect(joinSystemPrompts('  ', '')).toBe('');
  });
});
