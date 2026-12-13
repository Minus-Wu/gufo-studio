import { describe, it, expect } from 'vitest';
import {
  buildRagPromptBlock,
  buildServerMetrics,
  round1,
  WELCOME_MESSAGE_CONTENT,
} from '../chatHelpers';
import { RagSearchHit } from '../../types';

describe('chatHelpers', () => {
  it('WELCOME_MESSAGE_CONTENT mentions Gufo Studio', () => {
    expect(WELCOME_MESSAGE_CONTENT).toContain('Gufo Studio');
  });

  it('round1 rounds to one decimal place', () => {
    expect(round1(12.349)).toBe(12.3);
    expect(round1(12.35)).toBe(12.4);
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
});
