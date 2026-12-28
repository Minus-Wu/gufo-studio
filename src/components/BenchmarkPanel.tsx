import React, { useMemo, useRef, useState } from 'react';
import {
  Play,
  Square,
  Download,
  Trash2,
  Gauge,
  AlertCircle,
  Loader2,
  CheckCircle2,
  FileJson,
  FileText,
} from 'lucide-react';
import { ModelFamily, ServerStatus, SpeculativeMode } from '../types';
import { formatMs } from '../utils/chatHelpers';
import {
  BENCHMARK_CONTEXT_TIERS,
  BenchmarkContextTier,
  BenchmarkRunRecord,
  BenchmarkStepResult,
  buildCalibratedPrompt,
  computeBenchmarkStepMetrics,
  formatBenchmarkJson,
  formatBenchmarkMarkdown,
  formatContextTierLabel,
  loadSavedBenchmarks,
  saveBenchmarks,
} from '../utils/benchmarkHelpers';
import { Locale, translate } from '../utils/i18n';
import { resolveSpeculativeLabel } from '../utils/modelHelpers';
import { triggerTextDownload } from '../utils/observabilityHelpers';

interface BenchmarkPanelProps {
  status: ServerStatus;
  modelFamily?: ModelFamily;
  speculativeMode?: SpeculativeMode;
  contextWindow: number;
  locale: Locale;
  onStartServer?: () => void;
}

interface SseChunkPayload {
  choices?: Array<{
    delta?: {
      content?: string;
      reasoning_content?: string;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  };
  timings?: {
    prompt_per_second?: number;
    predicted_per_second?: number;
  };
}

export const BenchmarkPanel: React.FC<BenchmarkPanelProps> = ({
  status,
  modelFamily,
  speculativeMode,
  contextWindow,
  locale,
  onStartServer,
}) => {
  const [selectedTiers, setSelectedTiers] = useState<BenchmarkContextTier[]>([
    1024, 4096, 16384,
  ]);
  const [maxTokens, setMaxTokens] = useState<number>(128);
  const [warmRepeat, setWarmRepeat] = useState<boolean>(true);
  const [runLabel, setRunLabel] = useState<string>('');
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [progressRatio, setProgressRatio] = useState<number>(0);
  const [progressText, setProgressText] = useState<string>('');
  const [currentSteps, setCurrentSteps] = useState<BenchmarkStepResult[]>([]);
  const [history, setHistory] = useState<BenchmarkRunRecord[]>(() =>
    loadSavedBenchmarks(),
  );
  const [compareIds, setCompareIds] = useState<string[]>(() =>
    loadSavedBenchmarks()
      .slice(0, 2)
      .map((r) => r.id),
  );
  const abortRef = useRef<AbortController | null>(null);

  const serverReady = status.state === 'running';
  const speculativeLabel = resolveSpeculativeLabel(speculativeMode, modelFamily);
  const defaultRunLabel = `${status.served_model_name || modelFamily || 'model'} · ${speculativeLabel}`;

  const toggleTier = (tier: BenchmarkContextTier) => {
    setSelectedTiers((prev) => {
      if (prev.includes(tier)) {
        return prev.length > 1 ? prev.filter((item) => item !== tier) : prev;
      }
      return [...prev, tier].sort((a, b) => a - b);
    });
  };

  const runSingleStep = async (
    tier: BenchmarkContextTier,
    passType: 'cold' | 'warm',
    prompt: string,
    signal: AbortSignal,
  ): Promise<BenchmarkStepResult> => {
    const endpoint = `${status.endpoint.replace(/\/+$/, '')}/chat/completions`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (status.api_key) {
      headers.Authorization = `Bearer ${status.api_key}`;
    }

    const startTime = performance.now();
    let firstTokenAt: number | null = null;
    let streamedChunks = 0;
    let usagePromptTokens: number | undefined;
    let usageCachedTokens: number | undefined;
    let usageCompletionTokens: number | undefined;
    let timingsPromptPerSec: number | undefined;
    let timingsPredictedPerSec: number | undefined;

    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        model: status.served_model_name || modelFamily,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        temperature: 0,
        stream: true,
        stream_options: { include_usage: true },
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`HTTP ${response.status}${errText ? `: ${errText.slice(0, 120)}` : ''}`);
    }

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error('No streaming response body');
    }

    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payloadText = line.slice(5).trim();
        if (!payloadText || payloadText === '[DONE]') continue;
        try {
          const parsed = JSON.parse(payloadText) as SseChunkPayload;
          const delta = parsed.choices?.[0]?.delta;
          const hasDeltaText = Boolean(delta?.content || delta?.reasoning_content);
          if (hasDeltaText) {
            if (firstTokenAt === null) {
              firstTokenAt = performance.now();
            }
            streamedChunks += 1;
          }
          if (parsed.usage) {
            if (typeof parsed.usage.prompt_tokens === 'number') {
              usagePromptTokens = parsed.usage.prompt_tokens;
            }
            if (typeof parsed.usage.completion_tokens === 'number') {
              usageCompletionTokens = parsed.usage.completion_tokens;
            }
            const cached = parsed.usage.prompt_tokens_details?.cached_tokens;
            if (typeof cached === 'number') {
              usageCachedTokens = cached;
            }
          }
          if (parsed.timings) {
            if (typeof parsed.timings.prompt_per_second === 'number') {
              timingsPromptPerSec = parsed.timings.prompt_per_second;
            }
            if (typeof parsed.timings.predicted_per_second === 'number') {
              timingsPredictedPerSec = parsed.timings.predicted_per_second;
            }
          }
        } catch {
          // 忽略單一非 JSON SSE 片段
        }
      }
    }

    const endTime = performance.now();
    const totalMs = endTime - startTime;
    const ttftMs = firstTokenAt !== null ? firstTokenAt - startTime : totalMs;

    return computeBenchmarkStepMetrics({
      targetContext: tier,
      passType,
      estimatedPromptTokens: Math.round(prompt.length / 4),
      usagePromptTokens,
      usageCachedTokens,
      usageCompletionTokens,
      timingsPromptPerSec,
      timingsPredictedPerSec,
      streamedChunks,
      ttftMs,
      totalMs,
    });
  };

  const handleStart = async () => {
    if (!serverReady || isRunning || selectedTiers.length === 0) return;

    const controller = new AbortController();
    abortRef.current = controller;
    setIsRunning(true);
    setCurrentSteps([]);
    setProgressRatio(0);

    const orderedTiers = [...selectedTiers].sort((a, b) => a - b);
    const seed = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const queue: Array<{ tier: BenchmarkContextTier; passType: 'cold' | 'warm'; prompt: string }> =
      [];

    for (const tier of orderedTiers) {
      const prompt = buildCalibratedPrompt(tier, seed);
      queue.push({ tier, passType: 'cold', prompt });
      if (warmRepeat) {
        queue.push({ tier, passType: 'warm', prompt });
      }
    }

    const collected: BenchmarkStepResult[] = [];
    let aborted = false;

    for (let i = 0; i < queue.length; i += 1) {
      if (controller.signal.aborted) {
        aborted = true;
        break;
      }
      const task = queue[i];
      const passLabel =
        task.passType === 'cold'
          ? translate(locale, 'bench.coldPass')
          : translate(locale, 'bench.warmPass');
      setProgressText(
        `${i + 1}/${queue.length} · ${formatContextTierLabel(task.tier)} · ${passLabel}`,
      );
      setProgressRatio((i / queue.length) * 100);

      try {
        const result = await runSingleStep(
          task.tier,
          task.passType,
          task.prompt,
          controller.signal,
        );
        collected.push(result);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          aborted = true;
          break;
        }
        collected.push({
          targetContext: task.tier,
          passType: task.passType,
          promptTokens: 0,
          cachedTokens: 0,
          cacheHitPct: 0,
          outputTokens: 0,
          ttftMs: 0,
          prefillTps: 0,
          decodeTps: 0,
          totalMs: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      setCurrentSteps([...collected]);
    }

    setProgressRatio(aborted ? progressRatio : 100);
    setProgressText(aborted ? '' : locale === 'en' ? 'Completed' : '基準測試已完成');
    setIsRunning(false);
    abortRef.current = null;

    if (collected.length > 0) {
      const record: BenchmarkRunRecord = {
        id: `bench-${Date.now()}`,
        label: runLabel.trim() || defaultRunLabel,
        createdAt: new Date().toISOString(),
        modelName: status.served_model_name || modelFamily || 'model',
        modelFamily: status.model_family || modelFamily || '',
        speculative: status.speculative || speculativeMode || 'off',
        contextWindow,
        maxTokens,
        warmRepeat,
        steps: collected,
      };
      setHistory((prev) => {
        const next = [record, ...prev].slice(0, 30);
        saveBenchmarks(next);
        return next;
      });
      setCompareIds((prev) => [record.id, ...prev.filter((id) => id !== record.id)].slice(0, 4));
    }
  };

  const handleStop = () => {
    abortRef.current?.abort();
  };

  const toggleCompareId = (id: string) => {
    setCompareIds((prev) => {
      if (prev.includes(id)) return prev.filter((item) => item !== id);
      return [...prev, id].slice(-4);
    });
  };

  const handleDeleteRun = (id: string) => {
    setHistory((prev) => {
      const next = prev.filter((item) => item.id !== id);
      saveBenchmarks(next);
      return next;
    });
    setCompareIds((prev) => prev.filter((item) => item !== id));
  };

  const handleClearHistory = () => {
    setHistory([]);
    setCompareIds([]);
    saveBenchmarks([]);
  };

  const selectedRuns = useMemo(() => {
    const picked = history.filter((r) => compareIds.includes(r.id));
    return picked.length > 0 ? picked : history.slice(0, 2);
  }, [history, compareIds]);

  const comparisonSlots = useMemo(() => {
    return Array.from(
      new Set(
        selectedRuns.flatMap((r) => r.steps.map((s) => `${s.targetContext}:${s.passType}`)),
      ),
    ).sort((a, b) => {
      const [ta, pa] = a.split(':');
      const [tb, pb] = b.split(':');
      const diff = Number(ta) - Number(tb);
      if (diff !== 0) return diff;
      return pa === pb ? 0 : pa === 'cold' ? -1 : 1;
    });
  }, [selectedRuns]);

  const handleExportMd = () => {
    if (selectedRuns.length === 0) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    triggerTextDownload(
      `gufo-benchmark-${stamp}.md`,
      formatBenchmarkMarkdown(selectedRuns),
      'text/markdown;charset=utf-8',
    );
  };

  const handleExportJson = () => {
    if (selectedRuns.length === 0) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    triggerTextDownload(
      `gufo-benchmark-${stamp}.json`,
      formatBenchmarkJson(selectedRuns),
      'application/json;charset=utf-8',
    );
  };

  return (
    <div className="benchmark-panel">
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <Gauge size={18} color="var(--text-sky)" />
              {translate(locale, 'bench.title')}
            </h2>
            <p className="card-desc">{translate(locale, 'bench.subtitle')}</p>
          </div>
          <div className="benchmark-header-actions">
            {isRunning ? (
              <button type="button" className="btn btn-danger" onClick={handleStop}>
                <Square size={14} />
                {translate(locale, 'bench.stop')}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-emerald"
                disabled={!serverReady || selectedTiers.length === 0}
                onClick={() => void handleStart()}
              >
                <Play size={14} />
                {translate(locale, 'bench.start')}
              </button>
            )}
          </div>
        </div>

        {!serverReady && (
          <div className="benchmark-warning-banner" role="alert">
            <AlertCircle size={15} />
            <span>{translate(locale, 'bench.serverRequired')}</span>
            {onStartServer && (
              <button
                type="button"
                className="btn btn-ghost"
                style={{ marginLeft: 'auto', padding: '4px 10px', fontSize: 12 }}
                onClick={onStartServer}
              >
                {translate(locale, 'header.startServer')}
              </button>
            )}
          </div>
        )}

        <div className="benchmark-config-grid">
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label" htmlFor="bench-run-label">
              {translate(locale, 'bench.runLabel')}
            </label>
            <input
              id="bench-run-label"
              type="text"
              className="form-input"
              value={runLabel}
              onChange={(e) => setRunLabel(e.target.value)}
              placeholder={defaultRunLabel}
              disabled={isRunning}
            />
          </div>

          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label" htmlFor="bench-max-tokens">
              {translate(locale, 'bench.maxTokens')}
            </label>
            <select
              id="bench-max-tokens"
              className="form-input"
              value={maxTokens}
              onChange={(e) => setMaxTokens(Number(e.target.value))}
              disabled={isRunning}
            >
              <option value={64}>64 tokens</option>
              <option value={128}>128 tokens</option>
              <option value={256}>256 tokens</option>
            </select>
          </div>

          <div className="form-group" style={{ marginBottom: 0 }}>
            <span className="form-label">{translate(locale, 'bench.contextTiers')}</span>
            <div className="benchmark-tier-pills">
              {BENCHMARK_CONTEXT_TIERS.map((tier) => {
                const active = selectedTiers.includes(tier);
                const exceedsWindow = contextWindow > 0 && tier >= contextWindow;
                return (
                  <button
                    key={tier}
                    type="button"
                    className={`benchmark-tier-btn ${active ? 'active' : ''}`}
                    aria-pressed={active}
                    disabled={isRunning}
                    title={
                      exceedsWindow
                        ? `Context window (${contextWindow}) <= ${tier}`
                        : `${tier.toLocaleString()} tokens`
                    }
                    onClick={() => toggleTier(tier)}
                  >
                    {formatContextTierLabel(tier)}
                    {exceedsWindow ? ' !' : ''}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <label className="benchmark-checkbox-row">
          <input
            type="checkbox"
            checked={warmRepeat}
            onChange={(e) => setWarmRepeat(e.target.checked)}
            disabled={isRunning}
          />
          <span>{translate(locale, 'bench.warmCacheRepeat')}</span>
        </label>

        {(isRunning || progressText) && (
          <div className="benchmark-progress-wrap" aria-live="polite">
            <div className="benchmark-progress-label">
              {isRunning ? (
                <Loader2 size={13} className="spin-icon" />
              ) : (
                <CheckCircle2 size={13} color="var(--text-green)" />
              )}
              <span>
                {isRunning ? translate(locale, 'bench.running') : ''} {progressText}
              </span>
            </div>
            <div className="benchmark-progress-track">
              <div
                className="benchmark-progress-fill"
                style={{ width: `${Math.min(100, Math.max(0, progressRatio))}%` }}
              />
            </div>
          </div>
        )}

        {currentSteps.length > 0 && (
          <div className="benchmark-table-scroll">
            <table className="metrics-table benchmark-table">
              <thead>
                <tr>
                  <th>Context</th>
                  <th>Pass</th>
                  <th>Prompt Tok</th>
                  <th>Cache Hit</th>
                  <th>Prefill</th>
                  <th>TTFT</th>
                  <th>Decode</th>
                  <th>Output Tok</th>
                  <th>Total</th>
                </tr>
              </thead>
              <tbody>
                {currentSteps.map((step, idx) => (
                  <tr key={`${step.targetContext}-${step.passType}-${idx}`}>
                    <td className="mono">{formatContextTierLabel(step.targetContext)}</td>
                    <td>
                      <span className={`bench-pass-badge ${step.passType}`}>
                        {step.passType === 'cold'
                          ? translate(locale, 'bench.coldPass')
                          : translate(locale, 'bench.warmPass')}
                      </span>
                    </td>
                    {step.error ? (
                      <td colSpan={7} className="bench-error-cell">
                        {step.error}
                      </td>
                    ) : (
                      <>
                        <td className="mono">{step.promptTokens.toLocaleString()}</td>
                        <td className="mono">{step.cacheHitPct.toFixed(1)}%</td>
                        <td className="mono">{step.prefillTps.toFixed(1)} tok/s</td>
                        <td className="mono">{formatMs(step.ttftMs)}</td>
                        <td className="mono">{step.decodeTps.toFixed(1)} tok/s</td>
                        <td className="mono">{step.outputTokens}</td>
                        <td className="mono">{(step.totalMs / 1000).toFixed(2)}s</td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-header">
          <div>
            <h3 className="card-title">{translate(locale, 'bench.historyTitle')}</h3>
          </div>
          <div className="benchmark-header-actions">
            <button
              type="button"
              className="btn btn-ghost"
              disabled={selectedRuns.length === 0}
              onClick={handleExportMd}
            >
              <FileText size={14} />
              {translate(locale, 'bench.exportMd')}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={selectedRuns.length === 0}
              onClick={handleExportJson}
            >
              <FileJson size={14} />
              {translate(locale, 'bench.exportJson')}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={history.length === 0}
              onClick={handleClearHistory}
            >
              <Trash2 size={14} />
              {translate(locale, 'bench.clearHistory')}
            </button>
          </div>
        </div>

        {history.length === 0 ? (
          <div className="benchmark-empty-state">
            <Download size={18} />
            <span>{translate(locale, 'bench.noHistory')}</span>
          </div>
        ) : (
          <>
            <div className="benchmark-history-list">
              {history.map((run) => {
                const checked = compareIds.includes(run.id);
                return (
                  <div key={run.id} className={`benchmark-history-item ${checked ? 'selected' : ''}`}>
                    <label className="benchmark-history-check">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleCompareId(run.id)}
                      />
                      <div className="benchmark-history-meta">
                        <span className="benchmark-history-title">{run.label}</span>
                        <span className="benchmark-history-sub">
                          {run.modelName} · {run.speculative || 'off'} · max_tokens={run.maxTokens} ·{' '}
                          {new Date(run.createdAt).toLocaleString()}
                        </span>
                      </div>
                    </label>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      aria-label={`Delete ${run.label}`}
                      onClick={() => handleDeleteRun(run.id)}
                      style={{ padding: '4px 8px' }}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                );
              })}
            </div>

            {selectedRuns.length > 0 && comparisonSlots.length > 0 && (
              <div style={{ marginTop: 18 }}>
                <h4 className="benchmark-compare-heading">
                  {translate(locale, 'bench.compareTitle')}
                </h4>
                <div className="benchmark-table-scroll">
                  <table className="metrics-table benchmark-table">
                    <thead>
                      <tr>
                        <th>Context</th>
                        <th>Pass</th>
                        {selectedRuns.map((run) => (
                          <th key={run.id}>{run.label}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {comparisonSlots.map((slot) => {
                        const [tierStr, passType] = slot.split(':');
                        const tier = Number(tierStr);
                        return (
                          <tr key={slot}>
                            <td className="mono">{formatContextTierLabel(tier)}</td>
                            <td>
                              <span className={`bench-pass-badge ${passType}`}>
                                {passType === 'cold'
                                  ? translate(locale, 'bench.coldPass')
                                  : translate(locale, 'bench.warmPass')}
                              </span>
                            </td>
                            {selectedRuns.map((run) => {
                              const step = run.steps.find(
                                (s) => s.targetContext === tier && s.passType === passType,
                              );
                              if (!step) {
                                return (
                                  <td key={run.id} className="mono" style={{ opacity: 0.5 }}>
                                    —
                                  </td>
                                );
                              }
                              if (step.error) {
                                return (
                                  <td key={run.id} className="bench-error-cell">
                                    ERR: {step.error}
                                  </td>
                                );
                              }
                              return (
                                <td key={run.id} className="mono benchmark-compare-cell">
                                  <strong>{step.decodeTps.toFixed(1)} tok/s</strong>
                                  <span>
                                    TTFT {step.ttftMs.toFixed(0)}ms · Prefill{' '}
                                    {step.prefillTps.toFixed(0)} · Cache{' '}
                                    {step.cacheHitPct.toFixed(0)}%
                                  </span>
                                </td>
                              );
                            })}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
