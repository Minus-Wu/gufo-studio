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
import { useConfirm, useToast } from './ToastProvider';

interface HardwarePanelProps {
  telemetry: HardwareTelemetrySnapshot | null;
  onRefreshTelemetry: () => void;
  primaryRunning: boolean;
}

const PRESSURE_LABELS: Record<string, { label: string; cls: string }> = {
  normal: { label: '餘裕充沛', cls: 'ok' },
  elevated: { label: '用量偏高', cls: 'warn' },
  critical: { label: '記憶體緊張', cls: 'danger' },
};

export const HardwarePanel: React.FC<HardwarePanelProps> = ({
  telemetry,
  onRefreshTelemetry,
  primaryRunning,
}) => {
  const toast = useToast();
  const confirm = useConfirm();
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
    PRESSURE_LABELS[telemetry?.memory_pressure || 'normal'] || PRESSURE_LABELS.normal;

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
          <Cpu size={14} color="#38bdf8" />
          <span>系統硬體 / UMA 顯存遙測與快取管理</span>
          {telemetry && (
            <span className={`hw-pressure-pill ${pressureInfo.cls}`}>
              {pressureInfo.label}
            </span>
          )}
          {telemetry?.gpu_utilization_pct != null && (
            <span className="metrics-summary-pill">
              GPU 負載 {telemetry.gpu_utilization_pct.toFixed(0)}%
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
                <span>系統記憶體 (RAM)</span>
                <span className="hw-meter-val">
                  {telemetry
                    ? `${formatBytesCompact(telemetry.ram_used_bytes)} / ${formatBytesCompact(
                        telemetry.ram_total_bytes,
                      )} (${telemetry.ram_used_pct.toFixed(0)}%)`
                    : '採樣中...'}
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
                  可用餘裕：{telemetry ? formatBytesCompact(telemetry.ram_available_bytes) : '—'}
                </span>
                <span>{telemetry?.memory_type || ''}</span>
              </div>
            </div>

            <div className="hw-meter-card">
              <div className="hw-meter-head">
                <span>
                  {telemetry?.is_unified_memory ? 'GPU UMA 統一顯存' : 'GPU 顯存 (VRAM)'}
                  {telemetry?.gpu_arch ? ` (${telemetry.gpu_arch})` : ''}
                </span>
                <span className="hw-meter-val">
                  {telemetry
                    ? gpuTotalBytes > 0
                      ? `${formatBytesCompact(gpuUsedBytes)} / ${formatBytesCompact(
                          gpuTotalBytes,
                        )} (${gpuPct.toFixed(0)}%)`
                      : `已用 ${formatBytesCompact(gpuUsedBytes)}`
                    : '採樣中...'}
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
                  專用 {formatBytesCompact(telemetry?.gpu_dedicated_used_bytes || 0)} · 共享{' '}
                  {formatBytesCompact(telemetry?.gpu_shared_used_bytes || 0)}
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
                  <Activity size={13} color="#34d399" />
                  <span>各引擎記憶體佔用</span>
                </span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    引擎總計：{formatBytesCompact(telemetry?.engines_total_bytes || 0)}
                  </span>
                  <button
                    type="button"
                    className="btn-secondary-sm"
                    onClick={onRefreshTelemetry}
                    title="立即重新採樣硬體數據"
                  >
                    <RefreshCw size={11} />
                  </button>
                </div>
              </div>
              <div className="hw-engine-table">
                {(telemetry?.engines || []).map((eng) => (
                  <div key={eng.role} className="hw-engine-row">
                    <span className="hw-eng-name">
                      <span className={`status-dot ${eng.state}`} />
                      <span>{eng.label}</span>
                    </span>
                    <span className="hw-eng-port">:{eng.port}</span>
                    <span className="hw-eng-pid">
                      {eng.pid ? `PID ${eng.pid}` : eng.state === 'running' ? '外部' : '未啟動'}
                    </span>
                    <span className="hw-eng-mem">
                      {eng.working_set_bytes > 0 || eng.private_bytes > 0
                        ? formatBytesCompact(Math.max(eng.working_set_bytes, eng.private_bytes))
                        : '—'}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="hw-cache-box">
              <div className="hw-sub-header">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <HardDrive size={13} color="#fbbf24" />
                  <span>gufo-cache 磁碟快取</span>
                </span>
                <button
                  type="button"
                  className="btn-secondary-sm"
                  disabled={loadingCache}
                  onClick={() => void loadCacheStats()}
                  title="重新計算快取空間"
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
                    ? `${cacheStats.file_count} 個檔案 · ${cacheStats.dir_count} 個子目錄`
                    : '尚未建立快取目錄'}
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
                  <span>{clearingCache ? '清理中...' : '清理磁碟快取'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
