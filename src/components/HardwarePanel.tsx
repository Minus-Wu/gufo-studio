import React, { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  Activity,
  ChevronDown,
  ChevronUp,
  Cpu,
  HardDrive,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { ClearCacheResult, DiskCacheStats, HardwareTelemetrySnapshot } from '../types';
import { formatBytesCompact } from '../utils/agentSnippets';
import { useT } from '../utils/useI18n';
import { useStudioStore } from '../store/useStudioStore';
import { formatIdleRemaining, isSidecarStandby, SidecarIdleInfo } from '../utils/idleSchedule';
import { useConfirm, useToast } from './ToastProvider';

interface HardwarePanelProps {
  telemetry: HardwareTelemetrySnapshot | null;
  onRefreshTelemetry: () => void;
  primaryRunning: boolean;
}

const PRESSURE_LABEL_KEYS: Record<
  string,
  { key: 'hardware.pressureNormal' | 'hardware.pressureElevated' | 'hardware.pressureCritical'; cls: string }
> = {
  normal: { key: 'hardware.pressureNormal', cls: 'ok' },
  elevated: { key: 'hardware.pressureElevated', cls: 'warn' },
  critical: { key: 'hardware.pressureCritical', cls: 'danger' },
};

export const HardwarePanel: React.FC<HardwarePanelProps> = ({
  telemetry,
  onRefreshTelemetry,
  primaryRunning,
}) => {
  const { t, locale } = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const sidecarIdleMinutes = useStudioStore((s) => s.config.sidecar_idle_unload_minutes ?? 0);
  const imageStatus = useStudioStore((s) => s.imageStatus);
  const rerankStatus = useStudioStore((s) => s.rerankStatus);
  const embeddingStatus = useStudioStore((s) => s.embeddingStatus);
  const asrStatus = useStudioStore((s) => s.asrStatus);
  const ttsStatus = useStudioStore((s) => s.ttsStatus);
  const musicStatus = useStudioStore((s) => s.musicStatus);
  const sidecarStatusMap: Record<string, SidecarIdleInfo> = {
    image: imageStatus,
    rerank: rerankStatus,
    embedding: embeddingStatus,
    asr: asrStatus,
    tts: ttsStatus,
    music: musicStatus,
  };
  const [expanded, setExpanded] = useState(true);
  const [cacheStats, setCacheStats] = useState<DiskCacheStats | null>(null);
  const [loadingCache, setLoadingCache] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);

  const loadCacheStats = async () => {
    setLoadingCache(true);
    try {
      const stats = await invoke<DiskCacheStats>('get_disk_cache_stats');
      setCacheStats(stats);
    } catch {
      // 非 Tauri 環境略過
    } finally {
      setLoadingCache(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    invoke<DiskCacheStats>('get_disk_cache_stats')
      .then((stats) => {
        if (!cancelled) setCacheStats(stats);
      })
      .catch(() => {
        // 忽略
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleClearCache = async () => {
    if (primaryRunning) {
      toast.info('主引擎運行中，請先停止主引擎再清理 gufo-cache 磁碟快取。');
      return;
    }
    const ok = await confirm({
      title: '清理磁碟前綴快取 (gufo-cache)',
      message: `確定要清空「${cacheStats?.path || 'gufo-cache'}」內共 ${
        cacheStats?.file_count ?? 0
      } 個快取檔案 (${formatBytesCompact(cacheStats?.total_bytes ?? 0)}) 嗎？下次推論將重新計算前綴快取。`,
      confirmText: '清理快取',
      danger: true,
    });
    if (!ok) return;

    setClearingCache(true);
    try {
      const res = await invoke<ClearCacheResult>('clear_disk_cache');
      toast.success(
        `已清理 ${res.removed_files} 個快取檔，釋放 ${formatBytesCompact(res.freed_bytes)} 空間。`,
      );
      await loadCacheStats();
    } catch (err: unknown) {
      toast.error(`清理快取失敗：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setClearingCache(false);
    }
  };

  const pressureInfo =
    PRESSURE_LABEL_KEYS[telemetry?.memory_pressure || 'normal'] || PRESSURE_LABEL_KEYS.normal;

  const gpuUsedBytes =
    (telemetry?.gpu_dedicated_used_bytes || 0) + (telemetry?.gpu_shared_used_bytes || 0);
  const gpuTotalBytes = telemetry?.gpu_vram_total_bytes || 0;
  const gpuPct =
    gpuTotalBytes > 0 ? Math.min(100, (gpuUsedBytes / gpuTotalBytes) * 100) : 0;

  return (
    <div className="hardware-panel">
      <button
        type="button"
        className="metrics-panel-header"
        onClick={() => setExpanded((prev) => !prev)}
      >
        <div className="metrics-panel-title">
          <Cpu size={14} color="var(--text-sky)" />
          <span>{t('hardware.title')}</span>
          {telemetry && (
            <span className={`hw-pressure-pill ${pressureInfo.cls}`}>
              {t(pressureInfo.key)}
            </span>
          )}
          {telemetry?.gpu_utilization_pct != null && (
            <span className="metrics-summary-pill">
              {t('hardware.gpuUtil', { pct: telemetry.gpu_utilization_pct.toFixed(0) })}
            </span>
          )}
        </div>
        <span className="metrics-panel-toggle">
          {expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </span>
      </button>

      {expanded && (
        <div className="hw-panel-body">
          {/* 系統記憶體 & GPU UMA 顯存條 */}
          <div className="hw-meter-grid">
            <div className="hw-meter-card">
              <div className="hw-meter-head">
                <span>{t('hardware.ramLabel')}</span>
                <span className="hw-meter-val">
                  {telemetry
                    ? `${formatBytesCompact(telemetry.ram_used_bytes)} / ${formatBytesCompact(
                        telemetry.ram_total_bytes,
                      )} (${telemetry.ram_used_pct.toFixed(0)}%)`
                    : t('hardware.sampling')}
                </span>
              </div>
              <div className="hw-progress-track">
                <div
                  className={`hw-progress-fill ${
                    (telemetry?.ram_used_pct || 0) >= 88
                      ? 'danger'
                      : (telemetry?.ram_used_pct || 0) >= 74
                      ? 'warn'
                      : ''
                  }`}
                  style={{ width: `${Math.min(100, telemetry?.ram_used_pct || 0)}%` }}
                />
              </div>
              <div className="hw-meter-sub">
                <span>
                  {t('hardware.available', {
                    size: telemetry ? formatBytesCompact(telemetry.ram_available_bytes) : '—',
                  })}
                </span>
                <span>{telemetry?.memory_type || ''}</span>
              </div>
            </div>

            <div className="hw-meter-card">
              <div className="hw-meter-head">
                <span>
                  {telemetry?.is_unified_memory ? t('hardware.umaLabel') : t('hardware.vramLabel')}
                  {telemetry?.gpu_arch ? ` (${telemetry.gpu_arch})` : ''}
                </span>
                <span className="hw-meter-val">
                  {telemetry
                    ? gpuTotalBytes > 0
                      ? `${formatBytesCompact(gpuUsedBytes)} / ${formatBytesCompact(
                          gpuTotalBytes,
                        )} (${gpuPct.toFixed(0)}%)`
                      : formatBytesCompact(gpuUsedBytes)
                    : t('hardware.sampling')}
                </span>
              </div>
              <div className="hw-progress-track">
                <div
                  className={`hw-progress-fill ${
                    gpuPct >= 88 ? 'danger' : gpuPct >= 74 ? 'warn' : ''
                  }`}
                  style={{ width: `${gpuPct}%` }}
                />
              </div>
              <div className="hw-meter-sub">
                <span>
                  {t('hardware.dedicatedShared', {
                    dedicated: formatBytesCompact(telemetry?.gpu_dedicated_used_bytes || 0),
                    shared: formatBytesCompact(telemetry?.gpu_shared_used_bytes || 0),
                  })}
                </span>
                <span>{telemetry?.gpu_name || ''}</span>
              </div>
            </div>
          </div>

          {/* 引擎進程佔用 + 磁碟快取卡片 */}
          <div className="hw-lower-grid">
            <div className="hw-engines-box">
              <div className="hw-sub-header">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <Activity size={13} color="var(--text-green)" />
                  <span>{t('hardware.enginesTitle')}</span>
                </span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    {t('hardware.enginesTotal', {
                      size: formatBytesCompact(telemetry?.engines_total_bytes || 0),
                    })}
                  </span>
                  <button
                    type="button"
                    className="btn-secondary-sm"
                    onClick={onRefreshTelemetry}
                    title={t('hardware.refreshTitle')}
                  >
                    <RefreshCw size={11} />
                  </button>
                </div>
              </div>
              <div className="hw-engine-table">
                {(telemetry?.engines || []).map((eng) => {
                  const sidecarInfo = sidecarStatusMap[eng.role];
                  const standby = isSidecarStandby(sidecarInfo);
                  const countdown =
                    eng.role !== 'primary' && eng.state === 'running'
                      ? formatIdleRemaining(
                          sidecarInfo?.idle_secs,
                          sidecarIdleMinutes,
                          sidecarInfo?.in_flight_requests,
                          locale,
                        )
                      : null;
                  return (
                    <div key={eng.role} className="hw-engine-row">
                      <span className="hw-eng-name">
                        <span className={`status-dot ${standby ? 'standby' : eng.state}`} />
                        <span>{eng.label}</span>
                      </span>
                      <span className="hw-eng-port">:{eng.port}</span>
                      <span className="hw-eng-pid">
                        {standby
                          ? `💤 ${t('uma.standby')}`
                          : countdown
                          ? countdown
                          : eng.pid
                          ? `PID ${eng.pid}`
                          : eng.state === 'running'
                          ? t('hardware.external')
                          : t('hardware.stopped')}
                      </span>
                      <span className="hw-eng-mem">
                        {eng.working_set_bytes > 0 || eng.private_bytes > 0
                          ? formatBytesCompact(Math.max(eng.working_set_bytes, eng.private_bytes))
                          : '—'}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="hw-cache-box">
              <div className="hw-sub-header">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <HardDrive size={13} color="var(--text-amber)" />
                  <span>{t('hardware.cacheTitle')}</span>
                </span>
                <button
                  type="button"
                  className="btn-secondary-sm"
                  disabled={loadingCache}
                  onClick={() => void loadCacheStats()}
                  title={t('hardware.cacheRefreshTitle')}
                >
                  <RefreshCw size={11} className={loadingCache ? 'spin-icon' : ''} />
                </button>
              </div>
              <div className="hw-cache-details">
                <div className="hw-cache-size">
                  {cacheStats ? formatBytesCompact(cacheStats.total_bytes) : '—'}
                </div>
                <div className="hw-cache-meta">
                  {cacheStats?.exists
                    ? t('hardware.cacheMeta', {
                        files: cacheStats.file_count,
                        dirs: cacheStats.dir_count,
                      })
                    : t('hardware.cacheMissing')}
                </div>
                <div className="hw-cache-path" title={cacheStats?.path || ''}>
                  {cacheStats?.path || 'gufo-cache'}
                </div>
                <button
                  type="button"
                  className="btn-secondary-sm danger"
                  style={{ marginTop: 'auto', alignSelf: 'flex-start' }}
                  disabled={clearingCache || !cacheStats?.exists || cacheStats.file_count === 0}
                  onClick={() => void handleClearCache()}
                >
                  <Trash2 size={12} />
                  <span>{clearingCache ? t('hardware.clearingCache') : t('hardware.clearCache')}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
