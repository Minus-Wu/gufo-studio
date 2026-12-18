import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BENCHMARK_STORAGE_KEY,
  BenchmarkRunRecord,
  buildCalibratedPrompt,
  computeBenchmarkStepMetrics,
  formatBenchmarkJson,
  formatBenchmarkMarkdown,
  loadSavedBenchmarks,
  saveBenchmarks,
} from '../benchmarkHelpers';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('benchmarkHelpers', () => {
  let memoryStorage: Storage;

  beforeEach(() => {
    memoryStorage = createMemoryStorage();
    vi.stubGlobal('window', { localStorage: memoryStorage });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('builds deterministic calibrated prompts scaled to target context size', () => {
    const p1 = buildCalibratedPrompt(1024, 'seedA');
    const p2 = buildCalibratedPrompt(1024, 'seedA');
    const pLarge = buildCalibratedPrompt(4096, 'seedA');

    expect(p1).toBe(p2);
    expect(p1).toContain('[BENCH:seedA:1024]');
    expect(pLarge.length).toBeGreaterThan(p1.length * 3);
  });

  it('computes benchmark step metrics preferring server timings and falling back to client estimates', () => {
    const withServer = computeBenchmarkStepMetrics({
      targetContext: 4096,
      passType: 'warm',
      estimatedPromptTokens: 4000,
      usagePromptTokens: 4096,
      usageCachedTokens: 3072,
      usageCompletionTokens: 128,
      timingsPromptPerSec: 1500,
      timingsPredictedPerSec: 52.5,
      streamedChunks: 100,
      ttftMs: 500,
      totalMs: 3000,
    });

    expect(withServer.promptTokens).toBe(4096);
    expect(withServer.cachedTokens).toBe(3072);
    expect(withServer.cacheHitPct).toBeCloseTo(75, 1);
    expect(withServer.prefillTps).toBe(1500);
    expect(withServer.decodeTps).toBe(52.5);
    expect(withServer.outputTokens).toBe(128);

    const clientFallback = computeBenchmarkStepMetrics({
      targetContext: 1024,
      passType: 'cold',
      estimatedPromptTokens: 1000,
      streamedChunks: 60,
      ttftMs: 1000,
      totalMs: 3000,
    });

    expect(clientFallback.prefillTps).toBeCloseTo(1000, 1);
    expect(clientFallback.decodeTps).toBeCloseTo(30, 1);
    expect(clientFallback.cacheHitPct).toBe(0);
  });

  it('formats Markdown (including side-by-side table) and JSON reports', () => {
    const runA: BenchmarkRunRecord = {
      id: 'r1',
      label: 'Model A · MTP',
      createdAt: '2026-12-19T03:00:00Z',
      modelName: 'flash-next',
      modelFamily: 'qwen3.8-flash-next',
      speculative: 'mtp',
      contextWindow: 131072,
      maxTokens: 128,
      warmRepeat: true,
      steps: [
        {
          targetContext: 1024,
          passType: 'cold',
          promptTokens: 1024,
          cachedTokens: 0,
          cacheHitPct: 0,
          outputTokens: 128,
          ttftMs: 400,
          prefillTps: 2560,
          decodeTps: 60,
          totalMs: 2533,
        },
      ],
    };
    const runB: BenchmarkRunRecord = {
      ...runA,
      id: 'r2',
      label: 'Model A · Off',
      speculative: 'off',
      steps: [{ ...runA.steps[0], decodeTps: 38 }],
    };

    const md = formatBenchmarkMarkdown([runA, runB]);
    expect(md).toContain('## Side-by-Side Summary');
    expect(md).toContain('| 1K | cold |');
    expect(md).toContain('60.0 tok/s');
    expect(md).toContain('38.0 tok/s');

    const json = JSON.parse(formatBenchmarkJson([runA, runB]));
    expect(json.count).toBe(2);
    expect(json.runs[0].id).toBe('r1');
  });

  it('saves and loads benchmark history safely in localStorage', () => {
    const sample: BenchmarkRunRecord = {
      id: 'saved-1',
      label: 'Saved Run',
      createdAt: '2026-12-19T03:05:00Z',
      modelName: 'flash-next',
      modelFamily: 'qwen3.8-flash-next',
      speculative: 'mtp',
      contextWindow: 65536,
      maxTokens: 64,
      warmRepeat: false,
      steps: [],
    };
    saveBenchmarks([sample]);
    expect(memoryStorage.getItem(BENCHMARK_STORAGE_KEY)).toBeTruthy();
    expect(loadSavedBenchmarks()).toHaveLength(1);
    expect(loadSavedBenchmarks()[0].id).toBe('saved-1');
  });
});
