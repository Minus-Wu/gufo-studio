import React, { useState, useEffect } from 'react';
import {
  MessageSquare,
  Settings,
  Terminal,
  Play,
  Square,
  Copy,
  Check,
  Lock,
  Zap,
  Clock,
  Sparkles,
  Activity,
  Database,
  Loader2,
  BookOpen,
  Cpu,
  Image as ImageIcon,
  Mic,
  Search,
  Sun,
  Moon,
  Monitor,
  Languages,
} from 'lucide-react';
import {
  ActiveInferenceRequest,
  AsrServerStatus,
  EmbeddingServerStatus,
  GufoBinaryInfo,
  HardwareTelemetrySnapshot,
  ImageServerStatus,
  InferenceMetrics,
  ModelProfile,
  RerankServerStatus,
  ServerStatus,
  TtsServerStatus,
} from '../types';
import {
  describeCacheMissReason,
  formatCacheSourceLabel,
  formatPayloadSize,
  formatTokenCount,
} from '../utils/metricsFormat';
import { resolveSpeculativeLabel } from '../utils/modelHelpers';
import { formatBytesCompact } from '../utils/agentSnippets';
import { Locale, ThemeMode, translate } from '../utils/i18n';
import { formatIdleRemaining, isSidecarStandby } from '../utils/idleSchedule';
import { useStudioStore } from '../store/useStudioStore';
import { copyText } from './CopyButton';

interface HeaderProps {
  activeTab: 'chat' | 'image' | 'audio' | 'rag' | 'config' | 'logs';
  setActiveTab: (tab: 'chat' | 'image' | 'audio' | 'rag' | 'config' | 'logs') => void;
  status: ServerStatus;
  imageStatus?: ImageServerStatus;
  rerankStatus?: RerankServerStatus;
  embeddingStatus?: EmbeddingServerStatus;
  asrStatus?: AsrServerStatus;
  ttsStatus?: TtsServerStatus;
  hardwareTelemetry?: HardwareTelemetrySnapshot | null;
  gufoInfo?: GufoBinaryInfo | null;
  modelProfiles?: ModelProfile[];
  activeProfileId?: string;
  isSwitchingProfile?: boolean;
  latestMetrics?: InferenceMetrics | null;
  activeRequest?: ActiveInferenceRequest | null;
  onStartServer: () => void;
  onStopServer: () => void;
  onOpenRerankConfig?: () => void;
  onOpenEmbeddingConfig?: () => void;
  onOpenAudioConfig?: () => void;
  onSwitchProfile?: (profileId: string) => void;
  isStarting: boolean;
  themeMode?: ThemeMode;
  locale?: Locale;
  onCycleTheme?: () => void;
  onToggleLocale?: () => void;
  onOpenCommandPalette?: () => void;
}

function buildMetricsTooltip(m: InferenceMetrics, speculativeLabel: string): string {
  const lines: string[] = [
    `最近 API 請求：#${m.request_id} ${m.method} ${m.path} (${m.duration_ms.toFixed(0)}ms, finish: ${m.finish || 'stop'})`,
    `提示詞結構：總計 ${m.prompt_tokens.toLocaleString()} tokens = 快取命中 ${m.cached_tokens.toLocaleString()} (${m.cache_hit_pct.toFixed(1)}%) + 實際 Prefill ${m.prefill_tokens.toLocaleString()} tokens`,
  ];

  const sourceDesc =
    m.cache === 'disk'
      ? '磁碟快取 (Disk)'
      : m.cache === 'memory'
      ? '記憶體快取 (RAM)'
      : '未命中 (Miss)';
  lines.push(
    m.cached_tokens > 0
      ? `快取狀態：${sourceDesc}（還原耗時 ${m.cache_restore_ms.toFixed(1)}ms）`
      : `快取狀態：${sourceDesc}`
  );

  if (m.cached_tokens === 0 && m.cache_miss_reason) {
    lines.push(
      `未命中診斷：${describeCacheMissReason(
        m.cache_miss_reason,
        m.common_prefix_tokens,
        m.nearest_checkpoint_tokens
      )}`
    );
  }

  lines.push(
    m.prefill_tokens === 0 && m.cached_tokens > 0
      ? `Prefill：免重算（100% 命中快取）`
      : `Prefill：${m.prefill_tps.toFixed(1)} tok/s（實際處理 ${m.prefill_tokens.toLocaleString()} tokens）`
  );
  lines.push(`Decode：${m.generated_tokens.toLocaleString()} tokens (${m.decode_tps.toFixed(1)} tok/s)`);
  lines.push(`首字延遲 (TTFT)：${m.ttft_ms.toFixed(1)}ms`);

  if (m.draft_proposed > 0) {
    lines.push(
      `${speculativeLabel} 投機解碼命中：${m.draft_accepted}/${m.draft_proposed}` +
        (m.acceptance_pct != null ? ` (${m.acceptance_pct.toFixed(0)}%)` : '')
    );
  }
  if (m.lookup_proposed && m.lookup_proposed > 0) {
    lines.push(`Prompt Lookup 命中：${m.lookup_accepted ?? 0}/${m.lookup_proposed}`);
  }
  return lines.join('\n');
}

export const Header: React.FC<HeaderProps> = ({
  activeTab,
  setActiveTab,
  status,
  imageStatus,
  rerankStatus,
  embeddingStatus,
  asrStatus,
  ttsStatus,
  hardwareTelemetry,
  gufoInfo,
  modelProfiles,
  activeProfileId,
  isSwitchingProfile,
  latestMetrics,
  activeRequest,
  onStartServer,
  onStopServer,
  onOpenRerankConfig,
  onOpenEmbeddingConfig,
  onOpenAudioConfig,
  onSwitchProfile,
  isStarting,
  themeMode = 'dark',
  locale = 'zh-TW',
  onCycleTheme,
  onToggleLocale,
  onOpenCommandPalette,
}) => {
  const [copied, setCopied] = useState(false);
  const [pulsedTimestamp, setPulsedTimestamp] = useState<number | null>(null);
  const latestTimestamp = latestMetrics?.timestamp ?? null;
  const sidecarIdleMinutes = useStudioStore((s) => s.config.sidecar_idle_unload_minutes ?? 0);
  const sidecarOnDemandWake = useStudioStore((s) => s.config.sidecar_on_demand_wake ?? true);
  const formatUnloadSuffix = (st?: {
    state: string;
    idle_secs?: number;
    in_flight_requests?: number;
  }) => {
    if (!st || st.state !== 'running') return '';
    const txt = formatIdleRemaining(st.idle_secs, sidecarIdleMinutes, st.in_flight_requests, locale);
    return txt ? `\n${txt}` : '';
  };

  // 當有新的 API 推論指標進來時觸發呼吸燈高亮動畫
  useEffect(() => {
    if (latestTimestamp === null) return;
    const startTimer = setTimeout(() => setPulsedTimestamp(latestTimestamp), 0);
    const endTimer = setTimeout(() => setPulsedTimestamp(null), 1200);
    return () => {
      clearTimeout(startTimer);
      clearTimeout(endTimer);
    };
  }, [latestTimestamp]);

  const pulse = latestTimestamp !== null && pulsedTimestamp === latestTimestamp;

  const handleCopyEndpoint = async () => {
    if (await copyText(status.endpoint)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const formatUptime = (secs: number) => {
    const mins = Math.floor(secs / 60);
    const hours = Math.floor(mins / 60);
    if (hours > 0) return `${hours}h ${mins % 60}m`;
    if (mins > 0) return `${mins}m ${secs % 60}s`;
    return `${secs}s`;
  };

  const fullCacheHit =
    !!latestMetrics && latestMetrics.prefill_tokens === 0 && latestMetrics.cached_tokens > 0;
  const cacheHit = !!latestMetrics && latestMetrics.cached_tokens > 0;
  const speculativeLabel = resolveSpeculativeLabel(status.speculative, status.model_family);
  const userProfiles = (modelProfiles || []).filter((p) => !p.id.startsWith('__family_'));
  const hasActiveProfile = userProfiles.some((p) => p.id === activeProfileId);
  const gpuBadgeLabel = gufoInfo?.gpu_family_label || 'AMD Strix Halo (gfx1151)';
  const gpuBadgeTooltip = gufoInfo
    ? [
        gufoInfo.gpu_name ? `GPU：${gufoInfo.gpu_name}` : null,
        gufoInfo.gpu_arch ? `架構：${gufoInfo.gpu_arch}` : null,
        gufoInfo.version ? `Gufo：v${gufoInfo.version}` : null,
      ]
        .filter(Boolean)
        .join('\n')
    : 'AMD Strix Halo (gfx1151)';

  return (
    <header className="app-header">
      <div className="brand-section">
        <div className="brand-logo">🦉</div>
        <div>
          <span className="brand-title">Gufo Studio</span>
        </div>
        <span className="brand-badge" title={gpuBadgeTooltip}>
          {gpuBadgeLabel}
        </span>
      </div>

      <nav
        className="nav-tabs"
        role="tablist"
        aria-label={translate(locale, 'nav.ariaLabel')}
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'chat'}
          className={`nav-tab-btn ${activeTab === 'chat' ? 'active' : ''}`}
          onClick={() => setActiveTab('chat')}
        >
          <MessageSquare size={16} />
          <span>
            {translate(locale, 'nav.chat')}
            <span className="tab-en">{translate(locale, 'nav.chatSub')}</span>
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'image'}
          className={`nav-tab-btn ${activeTab === 'image' ? 'active' : ''}`}
          onClick={() => setActiveTab('image')}
        >
          <ImageIcon size={16} />
          <span>
            {translate(locale, 'nav.image')}
            <span className="tab-en">{translate(locale, 'nav.imageSub')}</span>
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'audio'}
          className={`nav-tab-btn ${activeTab === 'audio' ? 'active' : ''}`}
          onClick={() => setActiveTab('audio')}
        >
          <Mic size={16} />
          <span>
            {translate(locale, 'nav.audio')}
            <span className="tab-en">{translate(locale, 'nav.audioSub')}</span>
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'rag'}
          className={`nav-tab-btn ${activeTab === 'rag' ? 'active' : ''}`}
          onClick={() => setActiveTab('rag')}
        >
          <BookOpen size={16} />
          <span>
            {translate(locale, 'nav.rag')}
            <span className="tab-en">{translate(locale, 'nav.ragSub')}</span>
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'config'}
          className={`nav-tab-btn ${activeTab === 'config' ? 'active' : ''}`}
          onClick={() => setActiveTab('config')}
        >
          <Settings size={16} />
          <span>
            {translate(locale, 'nav.config')}
            <span className="tab-en">{translate(locale, 'nav.configSub')}</span>
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'logs'}
          className={`nav-tab-btn ${activeTab === 'logs' ? 'active' : ''}`}
          onClick={() => setActiveTab('logs')}
        >
          <Terminal size={16} />
          <span>
            {translate(locale, 'nav.logs')}
            <span className="tab-en">{translate(locale, 'nav.logsSub')}</span>
          </span>
        </button>
      </nav>

      <div className="header-actions">
        {/* 推論進行中即時狀態指示 */}
        {activeRequest && status.state === 'running' && (
          <div
            className="active-request-badge"
            title={`推論進行中：#${activeRequest.request_id} ${activeRequest.method} ${activeRequest.path}\n請求大小：${formatPayloadSize(activeRequest.body_bytes)}`}
          >
            <Loader2 size={13} className="spin-icon" />
            <span>推論中 #{activeRequest.request_id}</span>
            <span className="metric-sub">({formatPayloadSize(activeRequest.body_bytes)})</span>
          </div>
        )}

        {/* 全局 API 推論效能即時看板（反應 token/s, prefill, cache 命中率, TTFT, 投機採納率） */}
        {latestMetrics && status.state === 'running' && (
          <div
            className={`global-metrics-badge ${pulse ? 'metric-pulse' : ''}`}
            title={buildMetricsTooltip(latestMetrics, speculativeLabel)}
          >
            <div className="metric-chip decode">
              <Zap size={13} className="metric-icon zap" />
              <span className="metric-val">{latestMetrics.decode_tps.toFixed(1)}</span>
              <span className="metric-unit">tok/s</span>
            </div>

            <span className="metric-sep">|</span>

            <div className={`metric-chip prefill ${fullCacheHit ? 'is-skipped' : ''}`}>
              <Activity size={13} className="metric-icon prefill" />
              <span className="metric-label">Prefill</span>
              {fullCacheHit ? (
                <span className="metric-val">免重算</span>
              ) : (
                <>
                  <span className="metric-val">{latestMetrics.prefill_tps.toFixed(0)}</span>
                  <span className="metric-unit">tok/s</span>
                  <span className="metric-sub">
                    ({formatTokenCount(latestMetrics.prefill_tokens)})
                  </span>
                </>
              )}
            </div>

            <span className="metric-sep">|</span>

            <div
              className={`metric-chip cache ${
                cacheHit ? (latestMetrics.cache === 'disk' ? 'is-disk' : 'is-hit') : 'is-miss'
              }`}
            >
              <Database size={13} className="metric-icon cache" />
              <span className="metric-label">Cache</span>
              <span className="metric-val">{latestMetrics.cache_hit_pct.toFixed(0)}%</span>
              {cacheHit ? (
                <span className="metric-sub">
                  ({formatTokenCount(latestMetrics.cached_tokens)}/
                  {formatTokenCount(latestMetrics.prompt_tokens)}·
                  {formatCacheSourceLabel(latestMetrics.cache)})
                </span>
              ) : latestMetrics.common_prefix_tokens != null &&
                latestMetrics.common_prefix_tokens > 0 ? (
                <span className="metric-sub">
                  (斷點@{formatTokenCount(latestMetrics.common_prefix_tokens)})
                </span>
              ) : (
                <span className="metric-sub">(Miss)</span>
              )}
            </div>

            <span className="metric-sep">|</span>

            <div className="metric-chip ttft">
              <Clock size={13} className="metric-icon ttft" />
              <span className="metric-label">TTFT</span>
              <span className="metric-val">{latestMetrics.ttft_ms.toFixed(0)}</span>
              <span className="metric-unit">ms</span>
            </div>

            {latestMetrics.acceptance_pct != null && latestMetrics.draft_proposed > 0 && (
              <>
                <span className="metric-sep">|</span>
                <div className="metric-chip draft">
                  <Sparkles size={13} className="metric-icon sparkles" />
                  <span className="metric-label">{speculativeLabel}</span>
                  <span className="metric-val">{latestMetrics.acceptance_pct.toFixed(0)}%</span>
                </div>
              </>
            )}
          </div>
        )}

        {imageStatus &&
          (imageStatus.state === 'running' ||
            imageStatus.state === 'starting' ||
            (sidecarOnDemandWake && isSidecarStandby(imageStatus))) && (
            <div
              className="server-badge"
              title={
                isSidecarStandby(imageStatus)
                  ? `生圖副引擎：${translate(locale, 'uma.standbyTooltip')}\n點擊切換至生圖分頁`
                  : `生圖副引擎：${imageStatus.served_model_name}\nHTTP 端點：${imageStatus.endpoint}${
                      imageStatus.https_endpoint ? `\n統一 HTTPS 分流：${imageStatus.https_endpoint}` : ''
                    }${formatUnloadSuffix(imageStatus)}\n點擊切換至生圖分頁`
              }
              onClick={() => setActiveTab('image')}
              style={{ cursor: 'pointer', borderColor: 'rgba(56, 189, 248, 0.35)' }}
            >
              <span
                className={`status-dot ${
                  isSidecarStandby(imageStatus) ? 'standby' : imageStatus.state
                }`}
              />
              <span>
                {imageStatus.state === 'running'
                  ? `生圖 :${imageStatus.port}`
                  : isSidecarStandby(imageStatus)
                  ? `生圖 ${translate(locale, 'uma.standby')}`
                  : '生圖載入中'}
              </span>
            </div>
          )}

        {rerankStatus &&
          (rerankStatus.state === 'running' ||
            rerankStatus.state === 'starting' ||
            (sidecarOnDemandWake && isSidecarStandby(rerankStatus))) && (
            <div
              className="server-badge"
              title={
                isSidecarStandby(rerankStatus)
                  ? `重排副引擎：${translate(locale, 'uma.standbyTooltip')}\n點擊前往重排副引擎設定`
                  : `重排副引擎：${rerankStatus.served_model_name}\nHTTP 端點：${rerankStatus.endpoint}${
                      rerankStatus.https_endpoint ? `\n統一 HTTPS 分流：${rerankStatus.https_endpoint}` : ''
                    }${formatUnloadSuffix(rerankStatus)}\n點擊前往重排副引擎設定`
              }
              onClick={() => onOpenRerankConfig?.()}
              style={{ cursor: 'pointer', borderColor: 'rgba(16, 185, 129, 0.35)' }}
            >
              <span
                className={`status-dot ${
                  isSidecarStandby(rerankStatus) ? 'standby' : rerankStatus.state
                }`}
              />
              <span>
                {rerankStatus.state === 'running'
                  ? `重排 :${rerankStatus.port}`
                  : isSidecarStandby(rerankStatus)
                  ? `重排 ${translate(locale, 'uma.standby')}`
                  : '重排載入中'}
              </span>
            </div>
          )}

        {embeddingStatus &&
          (embeddingStatus.state === 'running' ||
            embeddingStatus.state === 'starting' ||
            (sidecarOnDemandWake && isSidecarStandby(embeddingStatus))) && (
            <div
              className="server-badge"
              title={
                isSidecarStandby(embeddingStatus)
                  ? `嵌入副引擎：${translate(locale, 'uma.standbyTooltip')}\n點擊前往嵌入副引擎設定`
                  : `嵌入副引擎：${embeddingStatus.served_model_name}\nHTTP 端點：${embeddingStatus.endpoint}${
                      embeddingStatus.https_endpoint
                        ? `\n統一 HTTPS 分流：${embeddingStatus.https_endpoint}`
                        : ''
                    }${formatUnloadSuffix(embeddingStatus)}\n點擊前往嵌入副引擎設定`
              }
              onClick={() => onOpenEmbeddingConfig?.()}
              style={{ cursor: 'pointer', borderColor: 'rgba(192, 132, 252, 0.35)' }}
            >
              <span
                className={`status-dot ${
                  isSidecarStandby(embeddingStatus) ? 'standby' : embeddingStatus.state
                }`}
              />
              <span>
                {embeddingStatus.state === 'running'
                  ? `嵌入 :${embeddingStatus.port}`
                  : isSidecarStandby(embeddingStatus)
                  ? `嵌入 ${translate(locale, 'uma.standby')}`
                  : '嵌入載入中'}
              </span>
            </div>
          )}

        {((asrStatus &&
          (asrStatus.state === 'running' ||
            asrStatus.state === 'starting' ||
            (sidecarOnDemandWake && isSidecarStandby(asrStatus)))) ||
          (ttsStatus &&
            (ttsStatus.state === 'running' ||
              ttsStatus.state === 'starting' ||
              (sidecarOnDemandWake && isSidecarStandby(ttsStatus))))) && (
          <div
            className="server-badge"
            title={`語音副引擎\nASR：${
              asrStatus?.state === 'running'
                ? asrStatus.endpoint
                : isSidecarStandby(asrStatus)
                ? translate(locale, 'uma.standby')
                : asrStatus?.state || 'stopped'
            }${formatUnloadSuffix(asrStatus)}\nTTS：${
              ttsStatus?.state === 'running'
                ? ttsStatus.endpoint
                : isSidecarStandby(ttsStatus)
                ? translate(locale, 'uma.standby')
                : ttsStatus?.state || 'stopped'
            }${formatUnloadSuffix(ttsStatus)}\n點擊前往語音引擎設定`}
            onClick={() => onOpenAudioConfig?.()}
            style={{ cursor: 'pointer', borderColor: 'rgba(251, 191, 36, 0.35)' }}
          >
            <span
              className={`status-dot ${
                asrStatus?.state === 'running' || ttsStatus?.state === 'running'
                  ? 'running'
                  : asrStatus?.state === 'starting' || ttsStatus?.state === 'starting'
                  ? 'starting'
                  : 'standby'
              }`}
            />
            <span>
              語音{' '}
              {[
                asrStatus?.state === 'running'
                  ? `ASR:${asrStatus.port}`
                  : asrStatus?.state === 'starting'
                  ? 'ASR…'
                  : sidecarOnDemandWake && isSidecarStandby(asrStatus)
                  ? `ASR:${translate(locale, 'uma.standby')}`
                  : '',
                ttsStatus?.state === 'running'
                  ? `TTS:${ttsStatus.port}`
                  : ttsStatus?.state === 'starting'
                  ? 'TTS…'
                  : sidecarOnDemandWake && isSidecarStandby(ttsStatus)
                  ? `TTS:${translate(locale, 'uma.standby')}`
                  : '',
              ]
                .filter(Boolean)
                .join(' / ')}
            </span>
          </div>
        )}

        {hardwareTelemetry && hardwareTelemetry.ram_total_bytes > 0 && (
          <div
            className={`server-badge header-hw-badge pressure-${hardwareTelemetry.memory_pressure}`}
            title={`系統 RAM：${formatBytesCompact(hardwareTelemetry.ram_used_bytes)} / ${formatBytesCompact(
              hardwareTelemetry.ram_total_bytes,
            )} (${hardwareTelemetry.ram_used_pct.toFixed(0)}%)\nGPU 顯存：${formatBytesCompact(
              hardwareTelemetry.gpu_dedicated_used_bytes + hardwareTelemetry.gpu_shared_used_bytes,
            )}${
              hardwareTelemetry.gpu_vram_total_bytes
                ? ` / ${formatBytesCompact(hardwareTelemetry.gpu_vram_total_bytes)}`
                : ''
            }\n各引擎合計：${formatBytesCompact(
              hardwareTelemetry.engines_total_bytes,
            )}\n點擊查看完整硬體與快取監控`}
            onClick={() => setActiveTab('logs')}
            style={{ cursor: 'pointer' }}
          >
            <Cpu size={12} />
            <span>
              RAM {formatBytesCompact(hardwareTelemetry.ram_used_bytes)} · GPU{' '}
              {formatBytesCompact(
                hardwareTelemetry.gpu_dedicated_used_bytes + hardwareTelemetry.gpu_shared_used_bytes,
              )}
            </span>
          </div>
        )}

        {userProfiles.length > 0 && onSwitchProfile && (
          <div
            style={{ display: 'flex', alignItems: 'center', gap: 6 }}
            title="快速切換自訂模型設定檔（若主引擎運行中將自動重啟）"
          >
            {isSwitchingProfile && <Loader2 size={13} className="spin-icon" />}
            <select
              className="form-input"
              aria-label="快速切換模型設定檔"
              style={{
                width: 'auto',
                minWidth: 140,
                maxWidth: 210,
                padding: '5px 8px',
                fontSize: 12,
              }}
              value={hasActiveProfile ? activeProfileId : ''}
              disabled={isStarting || isSwitchingProfile}
              onChange={(e) => {
                const nextId = e.target.value;
                if (nextId) {
                  onSwitchProfile(nextId);
                }
              }}
            >
              <option value="" disabled>
                切換設定檔...
              </option>
              {userProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        )}

        <div
          className="server-badge"
          title={
            `點擊複製 OpenAI API 端點：${status.endpoint}` +
            (status.served_model_name ? `\n目前模型：${status.served_model_name}` : '') +
            (status.https_running && status.https_endpoint ? `\nHTTPS 端點：${status.https_endpoint}` : '') +
            (status.lan_ip ? `\n區域網路 IP：${status.lan_ip}` : '') +
            (status.api_key ? '\n(已啟用 API Key 保護)' : '')
          }
          onClick={handleCopyEndpoint}
          style={{ cursor: 'pointer' }}
        >
          <span className={`status-dot ${status.state}`} />
          {status.api_key && (
            <span title="API Key 保護已啟用" style={{ display: 'flex', alignItems: 'center' }}>
              <Lock size={12} color="#10b981" />
            </span>
          )}
          <span>
            {status.state === 'running'
              ? `Port ${status.port}${status.https_running ? ` / HTTPS ${status.https_port}` : ''} (${formatUptime(status.uptime_secs)})`
              : status.state === 'starting'
              ? '模型載入中...'
              : status.state === 'error'
              ? '發生錯誤'
              : '已停止'}
          </span>
          {copied ? <Check size={12} color="#10b981" /> : <Copy size={12} color="#94a3b8" />}
        </div>

        {onOpenCommandPalette && (
          <button
            type="button"
            className="header-util-btn"
            onClick={onOpenCommandPalette}
            title={translate(locale, 'header.commandPalette')}
            aria-label={translate(locale, 'header.commandPalette')}
          >
            <Search size={14} />
            <span className="header-util-kbd">Ctrl+K</span>
          </button>
        )}

        {onCycleTheme && (
          <button
            type="button"
            className="header-util-btn"
            onClick={onCycleTheme}
            title={translate(
              locale,
              themeMode === 'light'
                ? 'header.themeLight'
                : themeMode === 'system'
                ? 'header.themeSystem'
                : 'header.themeDark',
            )}
            aria-label={translate(
              locale,
              themeMode === 'light'
                ? 'header.themeLight'
                : themeMode === 'system'
                ? 'header.themeSystem'
                : 'header.themeDark',
            )}
          >
            {themeMode === 'light' ? (
              <Sun size={14} />
            ) : themeMode === 'system' ? (
              <Monitor size={14} />
            ) : (
              <Moon size={14} />
            )}
          </button>
        )}

        {onToggleLocale && (
          <button
            type="button"
            className="header-util-btn"
            onClick={onToggleLocale}
            title={translate(locale, 'header.switchLanguage')}
            aria-label={translate(locale, 'header.switchLanguage')}
          >
            <Languages size={14} />
            <span style={{ fontSize: 11, fontWeight: 600 }}>
              {locale === 'zh-TW' ? 'EN' : '繁'}
            </span>
          </button>
        )}

        {status.state === 'running' ? (
          <button type="button" className="btn btn-danger" onClick={onStopServer}>
            <Square size={14} />
            <span>{translate(locale, 'header.stopServer')}</span>
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-emerald"
            onClick={onStartServer}
            disabled={isStarting || status.state === 'starting'}
          >
            <Play size={14} />
            <span>
              {isStarting || status.state === 'starting'
                ? translate(locale, 'header.loading')
                : translate(locale, 'header.startServer')}
            </span>
          </button>
        )}
      </div>
    </header>
  );
};
