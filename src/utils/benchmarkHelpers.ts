export const BENCHMARK_STORAGE_KEY = 'gufo_studio_benchmarks_v1';
export const MAX_SAVED_BENCHMARKS = 30;
export const BENCHMARK_CONTEXT_TIERS = [1024, 4096, 16384, 32768] as const;

export type BenchmarkContextTier = (typeof BENCHMARK_CONTEXT_TIERS)[number];

export interface BenchmarkStepResult {
  targetContext: number;
  passType: 'cold' | 'warm';
  promptTokens: number;
  cachedTokens: number;
  cacheHitPct: number;
  outputTokens: number;
  ttftMs: number;
  prefillTps: number;
  decodeTps: number;
  totalMs: number;
  error?: string;
}

export interface BenchmarkRunRecord {
  id: string;
  label: string;
  createdAt: string;
  modelName: string;
  modelFamily: string;
  speculative: string;
  contextWindow: number;
  maxTokens: number;
  warmRepeat: boolean;
  steps: BenchmarkStepResult[];
}

const BENCHMARK_PARAGRAPHS = [
  'Unified memory architecture enables GPU compute kernels and CPU orchestration threads to share a coherent physical address pool without redundant PCIe staging copies during long-context inference.',
  'Sliding prefix caching stores quantized KV states at deterministic checkpoint boundaries so repeated system instructions and large document contexts bypass expensive matrix-vector prefill work.',
  'Speculative decoding pairs a compact draft verifier or multi-token prediction head with exact target logits verification, accelerating token emission while preserving lossless greedy sampling.',
  'Chunked prefill scheduling balances memory bandwidth utilization against interactive latency targets by splitting oversized prompts into predictable compute slices across active sessions.',
  'Structured observability exports request-level TTFT, prefill throughput, decode throughput, cache restoration delay, and draft acceptance ratios for systematic regression testing.',
];

const BENCHMARK_INSTRUCTION =
  '\n\nSummarize the key architectural points above in concise bullet points.';

export function buildCalibratedPrompt(targetTokens: number, runSeed: string): string {
  const safeTarget = Math.max(128, Math.floor(targetTokens));
  // 英文技術段落粗估約 4 chars / token，並預留指令與識別標記
  const targetChars = Math.max(256, safeTarget * 4);
  const header = `[BENCH:${runSeed}:${safeTarget}] Reference Architecture Corpus:\n\n`;
  const parts: string[] = [header];
  let totalChars = header.length + BENCHMARK_INSTRUCTION.length;
  let index = 0;

  while (totalChars < targetChars) {
    const paragraph = `Section ${index + 1}: ${BENCHMARK_PARAGRAPHS[index % BENCHMARK_PARAGRAPHS.length]}\n\n`;
    parts.push(paragraph);
    totalChars += paragraph.length;
    index += 1;
  }

  parts.push(BENCHMARK_INSTRUCTION);
  return parts.join('');
}

export interface ComputeBenchmarkStepInput {
  targetContext: number;
  passType: 'cold' | 'warm';
  estimatedPromptTokens: number;
  usagePromptTokens?: number;
  usageCachedTokens?: number;
  usageCompletionTokens?: number;
  timingsPromptPerSec?: number;
  timingsPredictedPerSec?: number;
  streamedChunks: number;
  ttftMs: number;
  totalMs: number;
}

export function computeBenchmarkStepMetrics(
  input: ComputeBenchmarkStepInput,
): BenchmarkStepResult {
  const promptTokens =
    input.usagePromptTokens && input.usagePromptTokens > 0
      ? Math.round(input.usagePromptTokens)
      : Math.max(1, Math.round(input.estimatedPromptTokens));

  const rawCached = input.usageCachedTokens ?? 0;
  const cachedTokens = Math.min(promptTokens, Math.max(0, Math.round(rawCached)));
  const cacheHitPct = promptTokens > 0 ? (cachedTokens / promptTokens) * 100 : 0;

  const outputTokens =
    input.usageCompletionTokens && input.usageCompletionTokens > 0
      ? Math.round(input.usageCompletionTokens)
      : Math.max(1, input.streamedChunks);

  const uncachedPromptTokens = Math.max(0, promptTokens - cachedTokens);
  const ttftMs = Math.max(0, input.ttftMs);
  const totalMs = Math.max(ttftMs, input.totalMs);

  let prefillTps = 0;
  if (input.timingsPromptPerSec && input.timingsPromptPerSec > 0) {
    prefillTps = input.timingsPromptPerSec;
  } else if (uncachedPromptTokens > 0 && ttftMs > 0) {
    prefillTps = uncachedPromptTokens / (ttftMs / 1000);
  }

  let decodeTps = 0;
  if (input.timingsPredictedPerSec && input.timingsPredictedPerSec > 0) {
    decodeTps = input.timingsPredictedPerSec;
  } else {
    const decodeMs = totalMs - ttftMs;
    if (decodeMs > 0) {
      decodeTps = outputTokens / (decodeMs / 1000);
    }
  }

  return {
    targetContext: input.targetContext,
    passType: input.passType,
    promptTokens,
    cachedTokens,
    cacheHitPct,
    outputTokens,
    ttftMs,
    prefillTps,
    decodeTps,
    totalMs,
  };
}

export function formatContextTierLabel(tokens: number): string {
  if (tokens >= 1024 && tokens % 1024 === 0) {
    return `${tokens / 1024}K`;
  }
  return String(tokens);
}

export function formatBenchmarkMarkdown(runs: BenchmarkRunRecord[]): string {
  const lines: string[] = [
    '# Gufo Studio Benchmark Report',
    '',
    `Exported: ${new Date().toISOString()}`,
    '',
  ];

  if (runs.length === 0) {
    lines.push('_No benchmark runs selected._');
    return lines.join('\n');
  }

  if (runs.length > 1) {
    lines.push('## Side-by-Side Summary');
    lines.push('');
    const header = [
      'Context',
      'Pass',
      ...runs.map((r) => `${r.label} (TTFT / Prefill / Decode / Cache)`),
    ];
    lines.push(`| ${header.join(' | ')} |`);
    lines.push(`| ${header.map(() => '---').join(' | ')} |`);

    const slotKeys = Array.from(
      new Set(
        runs.flatMap((r) => r.steps.map((s) => `${s.targetContext}:${s.passType}`)),
      ),
    ).sort((a, b) => {
      const [ta, pa] = a.split(':');
      const [tb, pb] = b.split(':');
      const diff = Number(ta) - Number(tb);
      if (diff !== 0) return diff;
      return pa === pb ? 0 : pa === 'cold' ? -1 : 1;
    });

    for (const key of slotKeys) {
      const [tierStr, passType] = key.split(':');
      const tier = Number(tierStr);
      const cells = runs.map((run) => {
        const step = run.steps.find(
          (s) => s.targetContext === tier && s.passType === passType,
        );
        if (!step) return '—';
        if (step.error) return `ERR: ${step.error}`;
        return `${step.ttftMs.toFixed(0)}ms / ${step.prefillTps.toFixed(0)} tok/s / ${step.decodeTps.toFixed(1)} tok/s / ${step.cacheHitPct.toFixed(0)}%`;
      });
      lines.push(`| ${formatContextTierLabel(tier)} | ${passType} | ${cells.join(' | ')} |`);
    }
    lines.push('');
  }

  for (const run of runs) {
    lines.push(`## ${run.label}`);
    lines.push('');
    lines.push(
      `- Model: \`${run.modelName}\` (\`${run.modelFamily}\`)`,
    );
    lines.push(`- Speculative: \`${run.speculative || 'off'}\``);
    lines.push(`- Context Window: \`${run.contextWindow}\` · max_tokens: \`${run.maxTokens}\``);
    lines.push(`- Recorded: ${run.createdAt}`);
    lines.push('');
    lines.push(
      '| Context | Pass | Prompt Tok | Cache Hit | Prefill (tok/s) | TTFT (ms) | Decode (tok/s) | Output Tok | Total (s) |',
    );
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const step of run.steps) {
      if (step.error) {
        lines.push(
          `| ${formatContextTierLabel(step.targetContext)} | ${step.passType} | — | — | — | — | — | — | ERROR: ${step.error} |`,
        );
      } else {
        lines.push(
          `| ${formatContextTierLabel(step.targetContext)} | ${step.passType} | ${step.promptTokens} | ${step.cacheHitPct.toFixed(1)}% | ${step.prefillTps.toFixed(1)} | ${step.ttftMs.toFixed(0)} | ${step.decodeTps.toFixed(1)} | ${step.outputTokens} | ${(step.totalMs / 1000).toFixed(2)} |`,
        );
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

export function formatBenchmarkJson(runs: BenchmarkRunRecord[]): string {
  return JSON.stringify(
    {
      exported_at: new Date().toISOString(),
      count: runs.length,
      runs,
    },
    null,
    2,
  );
}

function getSafeStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadSavedBenchmarks(): BenchmarkRunRecord[] {
  const storage = getSafeStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(BENCHMARK_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is BenchmarkRunRecord =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof item.id === 'string' &&
          typeof item.label === 'string' &&
          Array.isArray(item.steps),
      )
      .slice(0, MAX_SAVED_BENCHMARKS);
  } catch {
    return [];
  }
}

export function saveBenchmarks(runs: BenchmarkRunRecord[]): void {
  const storage = getSafeStorage();
  if (!storage) return;
  try {
    storage.setItem(
      BENCHMARK_STORAGE_KEY,
      JSON.stringify(runs.slice(0, MAX_SAVED_BENCHMARKS)),
    );
  } catch {
    // 忽略儲存空間寫入失敗
  }
}
