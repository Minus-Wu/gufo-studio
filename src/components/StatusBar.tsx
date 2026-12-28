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
  GufoBinaryInfo,
  InferenceMetrics,
  ServerStatus,
} from '../types';
import { formatMs } from '../utils/chatHelpers';
import {
  describeCacheMissReason,
  formatPayloadSize,
  formatTokenCount,
} from '../utils/metricsFormat';
import { resolveSpeculativeLabel } from '../utils/modelHelpers';
import { formatBytesCompact } from '../utils/agentSnippets';
import type { Locale } from '../utils/i18n';
import { useStudioStore } from '../store/useStudioStore';
import { copyText } from './CopyButton';

interface StatusBarProps {
  status: ServerStatus;
  gufoInfo?: GufoBinaryInfo | null;
  locale: Locale;
  onOpenHardware: () => void;
}

function buildMetricsTooltip(m: InferenceMetrics, speculativeLabel: string): string {
  const lines: string[] = [
    `最近 API 請求：#${m.request_id} ${m.method} ${m.path} (${formatMs(m.duration_ms)}, finish: ${m.finish || 'stop'})`,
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
      ? `快取狀態：${sourceDesc}（還原耗時 ${formatMs(m.cache_restore_ms, 1)}）`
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
  lines.push(`首字延遲 (TTFT)：${formatMs(m.ttft_ms, 1)}`);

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
  gufoInfo,
  locale,
  onOpenHardware,
}) => {
  const hardwareTelemetry = useStudioStore((s) => s.hardwareTelemetry);
  const latestMetrics = useStudioStore((s) => s.metricsHistory[s.metricsHistory.length - 1]);
  const activeRequest = useStudioStore((s) => s.activeRequest);
  const [copiedHttps, setCopiedHttps] = useState(false);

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

  const handleCopyHttps = async () => {
    if (!status.https_endpoint) return;
    if (await copyText(status.https_endpoint)) {
      setCopiedHttps(true);
      setTimeout(() => setCopiedHttps(false), 1800);
    }
  };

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
        {latestMetrics && status.state === 'running' && (
          <>
            <span
              className="statusbar-item statusbar-metrics"
              title={buildMetricsTooltip(latestMetrics, speculativeLabel)}
            >
              <Zap size={11} color="var(--text-cyan)" />
              <span>{latestMetrics.decode_tps.toFixed(1)} tok/s</span>
              <span className="statusbar-dot-sep">·</span>
              <Database size={11} color="var(--text-green)" />
              <span>
                {latestMetrics.cache_hit_pct.toFixed(0)}%
                {latestMetrics.cached_tokens > 0
                  ? ` (${formatTokenCount(latestMetrics.cached_tokens)})`
                  : ''}
              </span>
              <span className="statusbar-dot-sep">·</span>
              <span>TTFT {formatMs(latestMetrics.ttft_ms)}</span>
            </span>
          </>
        )}

        {status.https_running && status.https_endpoint && (
          <>
            {latestMetrics && status.state === 'running' && (
              <span className="statusbar-sep" aria-hidden="true" />
            )}
            <button
              type="button"
              className="statusbar-item statusbar-btn"
              title={`${locale === 'en' ? 'Copy HTTPS endpoint' : '點擊複製 HTTPS 端點'}：${status.https_endpoint}`}
              onClick={() => void handleCopyHttps()}
            >
              {copiedHttps ? (
                <Check size={11} color="var(--text-green)" />
              ) : (
                <Lock size={11} color="var(--text-green)" />
              )}
              <span>HTTPS :{status.https_port}</span>
            </button>
          </>
        )}
      </div>
    </footer>
  );
};
