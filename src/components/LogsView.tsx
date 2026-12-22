import React, { useRef, useEffect, useMemo, useState } from 'react';
import {
  Trash2,
  Copy,
  Check,
  ArrowDownCircle,
  ChevronDown,
  ChevronUp,
  Cpu,
  Database,
  Loader2,
  Search,
  X,
  Download,
  Terminal,
  Gauge,
} from 'lucide-react';
import {
  ActiveInferenceRequest,
  HardwareTelemetrySnapshot,
  InferenceMetrics,
  ModelFamily,
  ServerStatus,
  SpeculativeMode,
} from '../types';
import {
  describeCacheMissReason,
  formatCacheSourceLabel,
  formatPayloadSize,
  formatTokenCount,
} from '../utils/metricsFormat';
import { resolveSpeculativeLabel } from '../utils/modelHelpers';
import {
  LogLevel,
  LogSource,
  classifyLogLevel,
  classifyLogSource,
  filterLogs,
  formatMetricsCsv,
  triggerTextDownload,
} from '../utils/observabilityHelpers';
import { Locale, translate } from '../utils/i18n';
import { LogsSubTab } from '../store/useStudioStore';
import { copyText } from './CopyButton';
import { HardwarePanel } from './HardwarePanel';
import { BenchmarkPanel } from './BenchmarkPanel';

interface LogsViewProps {
  logs: string[];
  metricsHistory?: InferenceMetrics[];
  activeRequest?: ActiveInferenceRequest | null;
  speculativeMode?: SpeculativeMode;
  modelFamily?: ModelFamily;
  hardwareTelemetry?: HardwareTelemetrySnapshot | null;
  onRefreshTelemetry?: () => void;
  primaryRunning?: boolean;
  onClearLogs: () => void;
  status: ServerStatus;
  contextWindow: number;
  locale: Locale;
  activeSubTab: LogsSubTab;
  onSubTabChange: (tab: LogsSubTab) => void;
  onStartServer?: () => void;
}

export const LogsView: React.FC<LogsViewProps> = ({
  logs,
  metricsHistory = [],
  activeRequest,
  speculativeMode,
  modelFamily,
  hardwareTelemetry = null,
  onRefreshTelemetry,
  primaryRunning = false,
  onClearLogs,
  status,
  contextWindow,
  locale,
  activeSubTab,
  onSubTabChange,
  onStartServer,
}) => {
  const speculativeLabel = resolveSpeculativeLabel(speculativeMode, modelFamily);
  const terminalEndRef = useRef<HTMLDivElement>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const [copied, setCopied] = useState(false);
  const [showMetricsPanel, setShowMetricsPanel] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<LogSource>('all');
  const [levelFilter, setLevelFilter] = useState<LogLevel>('all');

  const filteredLogs = useMemo(
    () =>
      filterLogs(logs, {
        query: searchQuery,
        source: sourceFilter,
        level: levelFilter,
      }),
    [logs, searchQuery, sourceFilter, levelFilter],
  );

  useEffect(() => {
    if (autoScroll && activeSubTab === 'logs') {
      terminalEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [filteredLogs, autoScroll, activeSubTab]);

  const handleCopy = async () => {
    if (await copyText(filteredLogs.join('\n'))) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleExportLog = () => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    triggerTextDownload(
      `gufo-studio-logs-${stamp}.log`,
      filteredLogs.join('\n'),
      'text/plain;charset=utf-8',
    );
  };

  const handleExportMetricsCsv = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (metricsHistory.length === 0) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    triggerTextDownload(
      `gufo-studio-metrics-${stamp}.csv`,
      formatMetricsCsv(metricsHistory),
      'text/csv;charset=utf-8',
    );
  };

  const reversedMetrics = [...metricsHistory].reverse();
  const totalPrompt = metricsHistory.reduce((acc, m) => acc + m.prompt_tokens, 0);
  const totalCached = metricsHistory.reduce((acc, m) => acc + m.cached_tokens, 0);
  const avgHitPct = totalPrompt > 0 ? (totalCached * 100) / totalPrompt : null;

  return (
    <div className="logs-container">
      <div
        className="logs-subtabs"
        role="tablist"
        aria-label={translate(locale, 'logs.subTabAria')}
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'logs'}
          className={`logs-subtab-btn ${activeSubTab === 'logs' ? 'active' : ''}`}
          onClick={() => onSubTabChange('logs')}
        >
          <Terminal size={14} />
          <span>{translate(locale, 'logs.tabLogs')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'hardware'}
          className={`logs-subtab-btn ${activeSubTab === 'hardware' ? 'active' : ''}`}
          onClick={() => onSubTabChange('hardware')}
        >
          <Cpu size={14} />
          <span>{translate(locale, 'logs.tabHardware')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSubTab === 'benchmark'}
          className={`logs-subtab-btn ${activeSubTab === 'benchmark' ? 'active' : ''}`}
          onClick={() => onSubTabChange('benchmark')}
        >
          <Gauge size={14} />
          <span>{translate(locale, 'logs.tabBenchmark')}</span>
        </button>
      </div>

      {activeSubTab === 'benchmark' ? (
        <BenchmarkPanel
          status={status}
          modelFamily={modelFamily || status.model_family}
          speculativeMode={speculativeMode || status.speculative}
          contextWindow={contextWindow}
          locale={locale}
          onStartServer={onStartServer}
        />
      ) : activeSubTab === 'hardware' ? (
        <div className="logs-hardware-tab">
          <HardwarePanel
            telemetry={hardwareTelemetry}
            onRefreshTelemetry={() => onRefreshTelemetry?.()}
            primaryRunning={primaryRunning}
          />

          <div className="metrics-panel">
            <div className="metrics-panel-header-row">
              <div className="metrics-panel-header" style={{ cursor: 'default' }}>
                <div className="metrics-panel-title">
                  <Database size={14} color="var(--text-sky)" />
                  <span>最近 API 請求 Prefill &amp; 快取命中明細</span>
                  <span className="metrics-count-pill">{metricsHistory.length} 筆</span>
                  {avgHitPct !== null && (
                    <span className="metrics-summary-pill">
                      整體快取命中 {avgHitPct.toFixed(1)}% ({formatTokenCount(totalCached)}/
                      {formatTokenCount(totalPrompt)} tok)
                    </span>
                  )}
                </div>
              </div>
              <button
                type="button"
                className="btn btn-secondary metrics-csv-btn"
                disabled={metricsHistory.length === 0}
                onClick={handleExportMetricsCsv}
                title={translate(locale, 'logs.exportCsv')}
              >
                <Download size={13} />
                <span>{translate(locale, 'logs.exportCsv')}</span>
              </button>
            </div>
            <div className="metrics-table-wrap">
              {!activeRequest && reversedMetrics.length === 0 ? (
                <div className="metrics-empty">
                  尚無完成的 API 推論請求。透過 Copilot 或本機對話發送請求後，將在此顯示每次的 Cache 命中率、Rewind 斷點診斷與實際 Prefill 速度。
                </div>
              ) : (
                <table className="metrics-table">
                  <thead>
                    <tr>
                      <th>請求 / 時間</th>
                      <th>Prompt</th>
                      <th>Cache 命中率 &amp; 來源</th>
                      <th>實際 Prefill</th>
                      <th>TTFT</th>
                      <th>Decode</th>
                      <th>{speculativeLabel} / Lookup</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeRequest && (
                      <tr className="metrics-row-active">
                        <td>
                          <div className="req-id-cell">
                            <Loader2 size={12} className="spin-icon" />
                            <span>#{activeRequest.request_id}</span>
                          </div>
                          <div className="req-time-sub">
                            {new Date(activeRequest.timestamp).toLocaleTimeString()}
                          </div>
                        </td>
                        <td colSpan={6}>
                          <span className="active-row-msg">
                            推論進行中（{activeRequest.method} {activeRequest.path}，請求大小{' '}
                            {formatPayloadSize(activeRequest.body_bytes)}）...
                          </span>
                        </td>
                      </tr>
                    )}
                    {reversedMetrics.map((m, idx) => {
                      const isHit = m.cached_tokens > 0;
                      const isFullSkip = isHit && m.prefill_tokens === 0;
                      const mtpPct =
                        m.draft_proposed > 0
                          ? m.acceptance_pct ?? (m.draft_accepted * 100) / m.draft_proposed
                          : null;
                      const cacheTitle = isHit
                        ? `來源：${formatCacheSourceLabel(m.cache)}，還原耗時 ${m.cache_restore_ms.toFixed(1)}ms`
                        : m.cache_miss_reason
                        ? describeCacheMissReason(
                            m.cache_miss_reason,
                            m.common_prefix_tokens,
                            m.nearest_checkpoint_tokens,
                          )
                        : 'Cache Miss';
                      return (
                        <tr key={`${m.request_id}-${idx}`}>
                          <td>
                            <div className="req-id-cell">#{m.request_id}</div>
                            <div className="req-time-sub">
                              {new Date(m.timestamp).toLocaleTimeString()} · {m.duration_ms.toFixed(0)}ms
                            </div>
                          </td>
                          <td>
                            <span className="mono-cell">{m.prompt_tokens.toLocaleString()}</span>
                            <span className="cell-sub"> tok</span>
                          </td>
                          <td title={cacheTitle}>
                            <div className="cache-cell">
                              <span
                                className={`cache-pill ${
                                  isHit ? (m.cache === 'disk' ? 'disk' : 'memory') : 'miss'
                                }`}
                              >
                                {m.cache_hit_pct.toFixed(1)}% · {formatCacheSourceLabel(m.cache)}
                              </span>
                            </div>
                          </td>
                          <td>
                            {isFullSkip ? (
                              <span className="prefill-skip">免重算</span>
                            ) : (
                              <span className="mono-cell">{m.prefill_tps.toFixed(0)} tok/s</span>
                            )}
                          </td>
                          <td>
                            <span className="mono-cell">{m.ttft_ms.toFixed(0)} ms</span>
                          </td>
                          <td>
                            <span className="mono-cell">{m.decode_tps.toFixed(1)} tok/s</span>
                          </td>
                          <td>
                            {mtpPct !== null ? (
                              <span className="mono-cell">{mtpPct.toFixed(0)}%</span>
                            ) : (
                              <span className="cell-sub">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="logs-toolbar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: 'var(--text-secondary)' }}>
              <span>
                {translate(locale, 'logs.matchedCount', {
                  matched: filteredLogs.length,
                  total: logs.length,
                })}
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className={`btn btn-secondary ${autoScroll ? 'active' : ''}`}
                onClick={() => setAutoScroll(!autoScroll)}
                style={{ fontSize: 12, padding: '4px 10px' }}
              >
                <ArrowDownCircle size={13} color={autoScroll ? 'var(--text-green)' : 'var(--text-muted)'} />
                <span>自動滾動：{autoScroll ? '開啟' : '關閉'}</span>
              </button>

              <button
                type="button"
                className="btn btn-secondary"
                onClick={handleCopy}
                style={{ fontSize: 12, padding: '4px 10px' }}
              >
                {copied ? <Check size={13} color="var(--text-green)" /> : <Copy size={13} />}
                <span>{copied ? '已複製！' : '複製篩選結果'}</span>
              </button>

              <button
                type="button"
                className="btn btn-secondary"
                onClick={handleExportLog}
                disabled={filteredLogs.length === 0}
                style={{ fontSize: 12, padding: '4px 10px' }}
              >
                <Download size={13} />
                <span>{translate(locale, 'logs.exportLog')}</span>
              </button>

              <button
                type="button"
                className="btn btn-secondary"
                onClick={onClearLogs}
                style={{ fontSize: 12, padding: '4px 10px' }}
              >
                <Trash2 size={13} />
                <span>{translate(locale, 'logs.clear')}</span>
              </button>
            </div>
          </div>

          {/* API 請求 Prefill & Cache 命中歷史明細面板（預設收合，保留寬敞日誌空間） */}
          <div className="metrics-panel">
            <div className="metrics-panel-header-row">
              <button
                type="button"
                className="metrics-panel-header"
                onClick={() => setShowMetricsPanel((prev) => !prev)}
                aria-expanded={showMetricsPanel}
              >
                <div className="metrics-panel-title">
                  <Database size={14} color="var(--text-sky)" />
                  <span>最近 API 請求 Prefill &amp; 快取命中明細</span>
                  <span className="metrics-count-pill">{metricsHistory.length} 筆</span>
                  {avgHitPct !== null && (
                    <span className="metrics-summary-pill">
                      整體快取命中 {avgHitPct.toFixed(1)}% ({formatTokenCount(totalCached)}/
                      {formatTokenCount(totalPrompt)} tok)
                    </span>
                  )}
                </div>
                <span className="metrics-panel-toggle">
                  {showMetricsPanel ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                </span>
              </button>
              <button
                type="button"
                className="btn btn-secondary metrics-csv-btn"
                disabled={metricsHistory.length === 0}
                onClick={handleExportMetricsCsv}
                title={translate(locale, 'logs.exportCsv')}
              >
                <Download size={13} />
                <span>{translate(locale, 'logs.exportCsv')}</span>
              </button>
            </div>

            {showMetricsPanel && (
              <div className="metrics-table-wrap">
                {!activeRequest && reversedMetrics.length === 0 ? (
                  <div className="metrics-empty">
                    尚無完成的 API 推論請求。透過 Copilot 或本機對話發送請求後，將在此顯示每次的 Cache 命中率、Rewind 斷點診斷與實際 Prefill 速度。
                  </div>
                ) : (
                  <table className="metrics-table">
                    <thead>
                      <tr>
                        <th>請求 / 時間</th>
                        <th>Prompt</th>
                        <th>Cache 命中率 &amp; 來源</th>
                        <th>實際 Prefill</th>
                        <th>TTFT</th>
                        <th>Decode</th>
                        <th>{speculativeLabel} / Lookup</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeRequest && (
                        <tr className="metrics-row-active">
                          <td>
                            <div className="req-id-cell">
                              <Loader2 size={12} className="spin-icon" />
                              <span>#{activeRequest.request_id}</span>
                            </div>
                            <div className="req-time-sub">
                              {new Date(activeRequest.timestamp).toLocaleTimeString()}
                            </div>
                          </td>
                          <td colSpan={6}>
                            <span className="active-row-msg">
                              🔄 推論進行中（{activeRequest.method} {activeRequest.path}，請求大小{' '}
                              {formatPayloadSize(activeRequest.body_bytes)}）...
                            </span>
                          </td>
                        </tr>
                      )}

                      {reversedMetrics.map((m, idx) => {
                        const isHit = m.cached_tokens > 0;
                        const isFullSkip = isHit && m.prefill_tokens === 0;
                        const mtpPct =
                          m.draft_proposed > 0
                            ? m.acceptance_pct ?? (m.draft_accepted * 100) / m.draft_proposed
                            : null;
                        const cacheTitle = isHit
                          ? `來源：${formatCacheSourceLabel(m.cache)}，還原耗時 ${m.cache_restore_ms.toFixed(1)}ms`
                          : m.cache_miss_reason
                          ? describeCacheMissReason(
                              m.cache_miss_reason,
                              m.common_prefix_tokens,
                              m.nearest_checkpoint_tokens,
                            )
                          : 'Cache Miss';

                        return (
                          <tr key={`${m.request_id}-${m.timestamp}-${idx}`}>
                            <td>
                              <div className="req-id-cell">
                                <span>#{m.request_id}</span>
                                {m.status >= 400 && (
                                  <span className="req-warn-tag">HTTP {m.status}</span>
                                )}
                                {m.finish && m.finish !== 'stop' && (
                                  <span className="req-finish-tag">{m.finish}</span>
                                )}
                              </div>
                              <div className="req-time-sub">
                                {new Date(m.timestamp).toLocaleTimeString()} · {m.path}
                              </div>
                            </td>
                            <td className="mono-cell">{m.prompt_tokens.toLocaleString()} tok</td>
                            <td title={cacheTitle}>
                              <div className="cache-cell">
                                <span
                                  className={`cache-badge ${
                                    isHit ? (m.cache === 'disk' ? 'disk' : 'ram') : 'miss'
                                  }`}
                                >
                                  {isHit
                                    ? `${m.cache_hit_pct.toFixed(1)}% (${formatTokenCount(
                                        m.cached_tokens,
                                      )} · ${formatCacheSourceLabel(m.cache)})`
                                    : m.common_prefix_tokens != null && m.common_prefix_tokens > 0
                                    ? `Miss (斷點 @${formatTokenCount(m.common_prefix_tokens)}${
                                        m.nearest_checkpoint_tokens
                                          ? ` / 快照 ${formatTokenCount(m.nearest_checkpoint_tokens)}`
                                          : ''
                                      })`
                                    : 'Miss (0%)'}
                                </span>
                                <div className="cache-bar-track">
                                  <div
                                    className={`cache-bar-fill ${
                                      m.cache === 'disk' ? 'disk' : isHit ? 'ram' : 'miss'
                                    }`}
                                    style={{
                                      width: `${Math.max(0, Math.min(100, m.cache_hit_pct))}%`,
                                    }}
                                  />
                                </div>
                              </div>
                            </td>
                            <td className="mono-cell">
                              {isFullSkip ? (
                                <span className="prefill-skip-tag">0 tok (免重算)</span>
                              ) : (
                                <span>
                                  {m.prefill_tokens.toLocaleString()} tok @{' '}
                                  {Math.round(m.prefill_tps).toLocaleString()} tok/s
                                </span>
                              )}
                            </td>
                            <td className="mono-cell">{m.ttft_ms.toFixed(1)} ms</td>
                            <td className="mono-cell">
                              {m.generated_tokens.toLocaleString()} tok @ {m.decode_tps.toFixed(1)}{' '}
                              tok/s
                            </td>
                            <td className="mono-cell">
                              {mtpPct !== null ? (
                                <span
                                  title={`${speculativeLabel} 草稿接受 ${m.draft_accepted}/${m.draft_proposed}`}
                                >
                                  {mtpPct.toFixed(0)}%
                                  {m.lookup_proposed && m.lookup_proposed > 0
                                    ? ` (+L ${m.lookup_accepted ?? 0}/${m.lookup_proposed})`
                                    : ''}
                                </span>
                              ) : m.lookup_proposed && m.lookup_proposed > 0 ? (
                                <span>
                                  Lookup {m.lookup_accepted ?? 0}/{m.lookup_proposed}
                                </span>
                              ) : (
                                <span style={{ color: 'var(--text-muted)' }}>-</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            )}
          </div>

          <div className="logs-filter-bar">
            <div className="logs-search-wrap">
              <Search size={14} className="logs-search-icon" />
              <input
                type="text"
                className="form-input logs-search-input"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={translate(locale, 'logs.searchPlaceholder')}
                aria-label={translate(locale, 'logs.searchAria')}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="logs-search-clear"
                  onClick={() => setSearchQuery('')}
                  aria-label={translate(locale, 'logs.clearSearch')}
                >
                  <X size={13} />
                </button>
              )}
            </div>

            <select
              className="form-input logs-filter-select"
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value as LogSource)}
              aria-label={translate(locale, 'logs.sourceAria')}
            >
              <option value="all">{translate(locale, 'logs.sourceAll')}</option>
              <option value="primary">{translate(locale, 'logs.sourcePrimary')}</option>
              <option value="image">{translate(locale, 'logs.sourceImage')}</option>
              <option value="rerank">{translate(locale, 'logs.sourceRerank')}</option>
              <option value="embedding">{translate(locale, 'logs.sourceEmbedding')}</option>
              <option value="asr">{translate(locale, 'logs.sourceAsr')}</option>
              <option value="tts">{translate(locale, 'logs.sourceTts')}</option>
              <option value="music">{translate(locale, 'logs.sourceMusic')}</option>
              <option value="proxy">{translate(locale, 'logs.sourceProxy')}</option>
              <option value="system">{translate(locale, 'logs.sourceSystem')}</option>
            </select>

            <select
              className="form-input logs-filter-select"
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value as LogLevel)}
              aria-label={translate(locale, 'logs.levelAria')}
            >
              <option value="all">{translate(locale, 'logs.levelAll')}</option>
              <option value="error">{translate(locale, 'logs.levelError')}</option>
              <option value="warn">{translate(locale, 'logs.levelWarn')}</option>
              <option value="info">{translate(locale, 'logs.levelInfo')}</option>
            </select>
          </div>

          <div className="terminal-window" role="log" aria-live="polite">
            {logs.length === 0 ? (
              <div style={{ color: 'var(--text-muted)', fontStyle: 'italic', padding: 20 }}>
                暫無日誌輸出。當伺服器啟動時，Gufo 的 ROCm 與推論引擎日誌將即時顯示在此。
              </div>
            ) : filteredLogs.length === 0 ? (
              <div style={{ color: 'var(--text-muted)', fontStyle: 'italic', padding: 20 }}>
                {translate(locale, 'logs.noMatches')}
              </div>
            ) : (
              filteredLogs.map((line, idx) => {
                const source = classifyLogSource(line);
                const level = classifyLogLevel(line);
                return (
                  <div
                    key={`${idx}-${line.slice(0, 16)}`}
                    className={`log-line ${source === 'system' ? 'system' : ''} ${
                      level === 'error' ? 'error' : level === 'warn' ? 'warn' : ''
                    }`}
                  >
                    {line}
                  </div>
                );
              })
            )}
            <div ref={terminalEndRef} />
          </div>
        </>
      )}
    </div>
  );
};
