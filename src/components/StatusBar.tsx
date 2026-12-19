import React, { useState } from 'react';
import {
  Check,
  Cpu,
  Database,
  Loader2,
  Lock,
  Zap,
} from 'lucide-react';
import {
  ActiveInferenceRequest,
  AsrServerStatus,
  EmbeddingServerStatus,
  GufoBinaryInfo,
  HardwareTelemetrySnapshot,
  ImageServerStatus,
  InferenceMetrics,
  MusicServerStatus,
  RerankServerStatus,
  ServerStatus,
  TtsServerStatus,
} from '../types';
import {
  describeCacheMissReason,
  formatPayloadSize,
  formatTokenCount,
} from '../utils/metricsFormat';
import { resolveSpeculativeLabel } from '../utils/modelHelpers';
import { formatBytesCompact } from '../utils/agentSnippets';
import { Locale, translate } from '../utils/i18n';
import { formatIdleRemaining, isSidecarStandby } from '../utils/idleSchedule';
import { useStudioStore } from '../store/useStudioStore';
import { copyText } from './CopyButton';

interface StatusBarProps {
  status: ServerStatus;
  imageStatus?: ImageServerStatus;
  rerankStatus?: RerankServerStatus;
  embeddingStatus?: EmbeddingServerStatus;
  asrStatus?: AsrServerStatus;
  ttsStatus?: TtsServerStatus;
  musicStatus?: MusicServerStatus;
  hardwareTelemetry?: HardwareTelemetrySnapshot | null;
  gufoInfo?: GufoBinaryInfo | null;
  latestMetrics?: InferenceMetrics | null;
  activeRequest?: ActiveInferenceRequest | null;
  locale: Locale;
  onOpenHardware: () => void;
  onOpenImageTab: () => void;
  onOpenRerankConfig: () => void;
  onOpenEmbeddingConfig: () => void;
  onOpenAudioConfig: () => void;
  onOpenMusicConfig?: () => void;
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
      : `快取狀態：${sourceDesc}`,
  );

  if (m.cached_tokens === 0 && m.cache_miss_reason) {
    lines.push(
      `未命中診斷：${describeCacheMissReason(
        m.cache_miss_reason,
        m.common_prefix_tokens,
        m.nearest_checkpoint_tokens,
      )}`,
    );
  }

  lines.push(
    m.prefill_tokens === 0 && m.cached_tokens > 0
      ? 'Prefill：免重算（100% 命中快取）'
      : `Prefill：${m.prefill_tps.toFixed(1)} tok/s（實際處理 ${m.prefill_tokens.toLocaleString()} tokens）`,
  );
  lines.push(`Decode：${m.generated_tokens.toLocaleString()} tokens (${m.decode_tps.toFixed(1)} tok/s)`);
  lines.push(`首字延遲 (TTFT)：${m.ttft_ms.toFixed(1)}ms`);

  if (m.draft_proposed > 0) {
    lines.push(
      `${speculativeLabel} 投機解碼命中：${m.draft_accepted}/${m.draft_proposed}` +
        (m.acceptance_pct != null ? ` (${m.acceptance_pct.toFixed(0)}%)` : ''),
    );
  }
  if (m.lookup_proposed && m.lookup_proposed > 0) {
    lines.push(`Prompt Lookup 命中：${m.lookup_accepted ?? 0}/${m.lookup_proposed}`);
  }
  return lines.join('\n');
}

export const StatusBar: React.FC<StatusBarProps> = ({
  status,
  imageStatus,
  rerankStatus,
  embeddingStatus,
  asrStatus,
  ttsStatus,
  musicStatus,
  hardwareTelemetry,
  gufoInfo,
  latestMetrics,
  activeRequest,
  locale,
  onOpenHardware,
  onOpenImageTab,
  onOpenRerankConfig,
  onOpenEmbeddingConfig,
  onOpenAudioConfig,
  onOpenMusicConfig,
}) => {
  const [copiedHttps, setCopiedHttps] = useState(false);
  const sidecarIdleMinutes = useStudioStore((s) => s.config.sidecar_idle_unload_minutes ?? 0);
  const sidecarOnDemandWake = useStudioStore((s) => s.config.sidecar_on_demand_wake ?? true);

  const speculativeLabel = resolveSpeculativeLabel(status.speculative, status.model_family);
  const gpuLabel = gufoInfo?.gpu_family_label || 'Strix Halo (gfx1151)';
  const gpuTooltip = gufoInfo
    ? [
        gufoInfo.gpu_name ? `GPU：${gufoInfo.gpu_name}` : null,
        gufoInfo.gpu_arch ? `架構：${gufoInfo.gpu_arch}` : null,
        gufoInfo.version ? `Gufo：v${gufoInfo.version}` : null,
      ]
        .filter(Boolean)
        .join('\n')
    : gpuLabel;

  const formatUnloadSuffix = (st?: {
    state: string;
    idle_secs?: number;
    in_flight_requests?: number;
  }) => {
    if (!st || st.state !== 'running') return '';
    const txt = formatIdleRemaining(st.idle_secs, sidecarIdleMinutes, st.in_flight_requests, locale);
    return txt ? `\n${txt}` : '';
  };

  const handleCopyHttps = async () => {
    if (!status.https_endpoint) return;
    if (await copyText(status.https_endpoint)) {
      setCopiedHttps(true);
      setTimeout(() => setCopiedHttps(false), 1800);
    }
  };

  const sidecarItems: Array<{
    key: string;
    label: string;
    dotClass: string;
    title: string;
    onClick: () => void;
  }> = [];

  if (
    imageStatus &&
    (imageStatus.state === 'running' ||
      imageStatus.state === 'starting' ||
      (sidecarOnDemandWake && isSidecarStandby(imageStatus)))
  ) {
    const standby = isSidecarStandby(imageStatus);
    sidecarItems.push({
      key: 'image',
      label: standby
        ? `${locale === 'en' ? 'Img' : '生圖'}:${translate(locale, 'uma.standby')}`
        : `${locale === 'en' ? 'Img' : '生圖'}:${imageStatus.port}`,
      dotClass: standby ? 'standby' : imageStatus.state,
      title: standby
        ? `${translate(locale, 'uma.standbyTooltip')}`
        : `${imageStatus.served_model_name} (${imageStatus.endpoint})${formatUnloadSuffix(imageStatus)}`,
      onClick: onOpenImageTab,
    });
  }

  if (
    rerankStatus &&
    (rerankStatus.state === 'running' ||
      rerankStatus.state === 'starting' ||
      (sidecarOnDemandWake && isSidecarStandby(rerankStatus)))
  ) {
    const standby = isSidecarStandby(rerankStatus);
    sidecarItems.push({
      key: 'rerank',
      label: standby
        ? `${locale === 'en' ? 'Rerank' : '重排'}:${translate(locale, 'uma.standby')}`
        : `${locale === 'en' ? 'Rerank' : '重排'}:${rerankStatus.port}`,
      dotClass: standby ? 'standby' : rerankStatus.state,
      title: standby
        ? translate(locale, 'uma.standbyTooltip')
        : `${rerankStatus.served_model_name} (${rerankStatus.endpoint})${formatUnloadSuffix(rerankStatus)}`,
      onClick: onOpenRerankConfig,
    });
  }

  if (
    embeddingStatus &&
    (embeddingStatus.state === 'running' ||
      embeddingStatus.state === 'starting' ||
      (sidecarOnDemandWake && isSidecarStandby(embeddingStatus)))
  ) {
    const standby = isSidecarStandby(embeddingStatus);
    sidecarItems.push({
      key: 'embedding',
      label: standby
        ? `${locale === 'en' ? 'Emb' : '嵌入'}:${translate(locale, 'uma.standby')}`
        : `${locale === 'en' ? 'Emb' : '嵌入'}:${embeddingStatus.port}`,
      dotClass: standby ? 'standby' : embeddingStatus.state,
      title: standby
        ? translate(locale, 'uma.standbyTooltip')
        : `${embeddingStatus.served_model_name} (${embeddingStatus.endpoint})${formatUnloadSuffix(embeddingStatus)}`,
      onClick: onOpenEmbeddingConfig,
    });
  }

  const audioActiveOrStandby =
    (asrStatus &&
      (asrStatus.state === 'running' ||
        asrStatus.state === 'starting' ||
        (sidecarOnDemandWake && isSidecarStandby(asrStatus)))) ||
    (ttsStatus &&
      (ttsStatus.state === 'running' ||
        ttsStatus.state === 'starting' ||
        (sidecarOnDemandWake && isSidecarStandby(ttsStatus))));

  if (audioActiveOrStandby) {
    const anyRunning = asrStatus?.state === 'running' || ttsStatus?.state === 'running';
    const anyStarting = asrStatus?.state === 'starting' || ttsStatus?.state === 'starting';
    const parts = [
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
    ].filter(Boolean);
    sidecarItems.push({
      key: 'audio',
      label: parts.join(' / '),
      dotClass: anyRunning ? 'running' : anyStarting ? 'starting' : 'standby',
      title: `${locale === 'en' ? 'Audio Engines' : '語音引擎'}${formatUnloadSuffix(asrStatus)}${formatUnloadSuffix(ttsStatus)}`,
      onClick: onOpenAudioConfig,
    });
  }

  if (
    musicStatus &&
    onOpenMusicConfig &&
    (musicStatus.state === 'running' ||
      musicStatus.state === 'starting' ||
      (sidecarOnDemandWake && isSidecarStandby(musicStatus)))
  ) {
    const isStandby = sidecarOnDemandWake && isSidecarStandby(musicStatus);
    sidecarItems.push({
      key: 'music',
      label:
        musicStatus.state === 'running'
          ? `MUSIC:${musicStatus.port}`
          : musicStatus.state === 'starting'
          ? 'MUSIC…'
          : `MUSIC:${translate(locale, 'uma.standby')}`,
      dotClass:
        musicStatus.state === 'running'
          ? 'running'
          : musicStatus.state === 'starting'
          ? 'starting'
          : 'standby',
      title: isStandby
        ? translate(locale, 'uma.standbyTooltip')
        : `${musicStatus.served_model_name} (${musicStatus.endpoint})${formatUnloadSuffix(musicStatus)}`,
      onClick: onOpenMusicConfig,
    });
  }

  const gpuUsedBytes = hardwareTelemetry
    ? hardwareTelemetry.gpu_dedicated_used_bytes + hardwareTelemetry.gpu_shared_used_bytes
    : 0;

  return (
    <footer className="app-statusbar" role="contentinfo">
      <div className="statusbar-group">
        <button
          type="button"
          className="statusbar-item statusbar-btn"
          title={gpuTooltip}
          onClick={onOpenHardware}
        >
          <Cpu size={12} />
          <span>{gpuLabel}</span>
        </button>

        {hardwareTelemetry && hardwareTelemetry.ram_total_bytes > 0 && (
          <>
            <span className="statusbar-sep" aria-hidden="true" />
            <button
              type="button"
              className={`statusbar-item statusbar-btn pressure-${hardwareTelemetry.memory_pressure}`}
              title={`RAM: ${formatBytesCompact(hardwareTelemetry.ram_used_bytes)} / ${formatBytesCompact(
                hardwareTelemetry.ram_total_bytes,
              )} (${hardwareTelemetry.ram_used_pct.toFixed(0)}%)\nGPU: ${formatBytesCompact(
                gpuUsedBytes,
              )}${
                hardwareTelemetry.gpu_vram_total_bytes
                  ? ` / ${formatBytesCompact(hardwareTelemetry.gpu_vram_total_bytes)}`
                  : ''
              }`}
              onClick={onOpenHardware}
            >
              <span>
                RAM {formatBytesCompact(hardwareTelemetry.ram_used_bytes)} · GPU{' '}
                {formatBytesCompact(gpuUsedBytes)}
              </span>
            </button>
          </>
        )}

        {activeRequest && status.state === 'running' && (
          <>
            <span className="statusbar-sep" aria-hidden="true" />
            <span
              className="statusbar-item statusbar-active-req"
              title={`${activeRequest.method} ${activeRequest.path} (${formatPayloadSize(activeRequest.body_bytes)})`}
            >
              <Loader2 size={11} className="spin-icon" />
              <span>
                {locale === 'en' ? 'Running' : '推論中'} #{activeRequest.request_id}
              </span>
            </span>
          </>
        )}
      </div>

      <div className="statusbar-group statusbar-right">
        {sidecarItems.map((item) => (
          <button
            key={item.key}
            type="button"
            className="statusbar-item statusbar-btn"
            title={item.title}
            onClick={item.onClick}
          >
            <span className={`status-dot statusbar-dot ${item.dotClass}`} />
            <span>{item.label}</span>
          </button>
        ))}

        {latestMetrics && status.state === 'running' && (
          <>
            {sidecarItems.length > 0 && <span className="statusbar-sep" aria-hidden="true" />}
            <span
              className="statusbar-item statusbar-metrics"
              title={buildMetricsTooltip(latestMetrics, speculativeLabel)}
            >
              <Zap size={11} color="var(--accent-cyan)" />
              <span>{latestMetrics.decode_tps.toFixed(1)} tok/s</span>
              <span className="statusbar-dot-sep">·</span>
              <Database size={11} color="var(--accent-emerald)" />
              <span>
                {latestMetrics.cache_hit_pct.toFixed(0)}%
                {latestMetrics.cached_tokens > 0
                  ? ` (${formatTokenCount(latestMetrics.cached_tokens)})`
                  : ''}
              </span>
              <span className="statusbar-dot-sep">·</span>
              <span>TTFT {latestMetrics.ttft_ms.toFixed(0)}ms</span>
            </span>
          </>
        )}

        {status.https_running && status.https_endpoint && (
          <>
            <span className="statusbar-sep" aria-hidden="true" />
            <button
              type="button"
              className="statusbar-item statusbar-btn"
              title={`${locale === 'en' ? 'Copy HTTPS endpoint' : '點擊複製 HTTPS 端點'}：${status.https_endpoint}`}
              onClick={() => void handleCopyHttps()}
            >
              {copiedHttps ? (
                <Check size={11} color="var(--accent-emerald)" />
              ) : (
                <Lock size={11} color="var(--accent-emerald)" />
              )}
              <span>HTTPS :{status.https_port}</span>
            </button>
          </>
        )}
      </div>
    </footer>
  );
};
