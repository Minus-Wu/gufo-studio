import React, { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  AlertCircle,
  CheckCircle2,
  FolderOpen,
  Info,
  Loader2,
  Music,
  Package,
  Play,
  RefreshCw,
  Save,
  Square,
} from 'lucide-react';
import {
  GufoBinaryInfo,
  GufoServerConfig,
  MusicServerConfig,
  MusicServerStatus,
} from '../types';
import { CopyButton } from './CopyButton';
import { buildMusicSidecarCliPreview } from '../utils/musicHelpers';
import { isManagedModelId } from '../utils/modelHelpers';

interface MusicEngineConfigViewProps {
  form: GufoServerConfig;
  musicStatus: MusicServerStatus;
  isMusicRunning: boolean;
  isMusicStarting: boolean;
  modelPathExists: boolean;
  gufoInfo: GufoBinaryInfo | null;
  gufoInfoLoading: boolean;
  onRefreshGufoInfo: () => void;
  onUpdateMusicServer: (next: MusicServerConfig) => void;
  onSaveConfig: (nextConfig: GufoServerConfig) => void;
  onStartMusicServer: (overrideCfg?: MusicServerConfig) => void;
  onStopMusicServer: () => void;
  savedSuccess: boolean;
  onSave: (overrideConfig?: GufoServerConfig) => void;
  onOpenMusicStudio?: () => void;
  onOpenModelHub?: () => void;
}

const hintStyle: React.CSSProperties = { fontSize: 11.5, color: '#64748b', marginTop: 2 };
const checkboxLabelStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  fontSize: 13,
  cursor: 'pointer',
};

export const MusicEngineConfigView: React.FC<MusicEngineConfigViewProps> = ({
  form,
  musicStatus,
  isMusicRunning,
  isMusicStarting,
  modelPathExists,
  gufoInfo,
  gufoInfoLoading,
  onRefreshGufoInfo,
  onUpdateMusicServer,
  onSaveConfig,
  onStartMusicServer,
  onStopMusicServer,
  savedSuccess,
  onSave,
  onOpenMusicStudio,
  onOpenModelHub,
}) => {
  const [notice, setNotice] = useState<string | null>(null);
  const music = form.music_server;

  const otherPorts: Array<[number, string]> = [
    [form.port, '對話引擎'],
    [form.image_server?.port || 12225, '生圖引擎'],
    [form.rerank_server?.port || 12226, '重排引擎'],
    [form.embedding_server?.port || 12224, '嵌入引擎'],
    [form.asr_server?.port || 12227, '語音辨識引擎'],
    [form.tts_server?.port || 12228, '語音合成引擎'],
  ];

  const conflictEntry = otherPorts.find(([p]) => p === music.port);
  const portConflict =
    music.port === 0
      ? 'Port 不可為 0'
      : conflictEntry
      ? `與${conflictEntry[1]} HTTP Port (${conflictEntry[0]}) 衝突`
      : form.https_enabled && music.port === form.https_port
      ? `與 HTTPS 代理 Port (${form.https_port}) 衝突`
      : null;

  const updateMusic = <K extends keyof MusicServerConfig>(
    field: K,
    value: MusicServerConfig[K]
  ) => {
    onUpdateMusicServer({ ...music, [field]: value });
  };

  const presetValue =
    music.model_path === 'yue2-3b' || music.model_path === 'yue2-3b-legacy'
      ? music.model_path
      : 'custom';

  const handleBrowseFolder = async (
    title: string,
    defaultPath: string,
    field: 'model_path' | 'vae_path' | 'job_root'
  ) => {
    try {
      const selected = await invoke<string | null>('select_folder', {
        title,
        defaultPath: defaultPath || undefined,
      });
      if (selected) {
        updateMusic(field, selected);
      }
    } catch (err) {
      console.error('選擇資料夾失敗:', err);
    }
  };

  const handleSaveAndToggle = () => {
    const updatedCfg: GufoServerConfig = { ...form, music_server: music };
    onSaveConfig(updatedCfg);
    if (isMusicRunning) {
      onStopMusicServer();
    } else {
      onStartMusicServer(music);
    }
  };

  const cliPreview = buildMusicSidecarCliPreview(form);
  const installCmd = 'gufo model install yue2-3b';
  const showManagedNotice = isManagedModelId(music.model_path);

  return (
    <>
      {isMusicRunning && (
        <div className="server-running-banner">
          <Info size={16} />
          <span>
            音樂生成引擎目前運行中 (Port {musicStatus.port} · {musicStatus.served_model_name})。若需調整模型路徑、VAE 或埠號，請先停止音樂生成引擎。
          </span>
        </div>
      )}

      <div className="config-card">
        <div
          className="card-title"
          style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Music size={18} color="#a78bfa" />
            <span>音樂生成引擎 (YuE2 3B · Port {music.port})</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {onOpenMusicStudio && (
              <button
                type="button"
                className="btn btn-secondary"
                style={{ fontSize: 12, padding: '4px 10px' }}
                onClick={onOpenMusicStudio}
              >
                <Music size={12} />
                <span>前往音樂工作台</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary"
              style={{ fontSize: 12, padding: '4px 10px' }}
              onClick={onRefreshGufoInfo}
              disabled={gufoInfoLoading}
            >
              {gufoInfoLoading ? (
                <Loader2 size={12} className="spin" />
              ) : (
                <RefreshCw size={12} />
              )}
              <span>重新偵測 Gufo</span>
            </button>
          </div>
        </div>

        {/* Gufo 支援能力徽章 */}
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
          {gufoInfo ? (
            gufoInfo.supports_yue2 ? (
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 12,
                  color: '#34d399',
                  background: 'rgba(16, 185, 129, 0.12)',
                  border: '1px solid rgba(16, 185, 129, 0.3)',
                  borderRadius: 6,
                  padding: '4px 10px',
                }}
              >
                <CheckCircle2 size={13} />
                <span>
                  Gufo v{gufoInfo.version || '?'} 已內建官方 `yue2` 引擎
                </span>
              </span>
            ) : (
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 12,
                  color: '#fbbf24',
                  background: 'rgba(245, 158, 11, 0.12)',
                  border: '1px solid rgba(245, 158, 11, 0.3)',
                  borderRadius: 6,
                  padding: '4px 10px',
                }}
              >
                <AlertCircle size={13} />
                <span>
                  Gufo v{gufoInfo.version || '?'} 尚未內建 `yue2` 擴充（需支援 `serve audio-generation` 的官方版本）
                </span>
              </span>
            )
          ) : (
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              尚未取得 Gufo 版本資訊
            </span>
          )}
        </div>

        {notice && (
          <div
            style={{
              marginBottom: 12,
              padding: '8px 12px',
              borderRadius: 6,
              background: 'rgba(56, 189, 248, 0.12)',
              border: '1px solid rgba(56, 189, 248, 0.3)',
              fontSize: 12,
              color: '#7dd3fc',
            }}
          >
            {notice}
          </div>
        )}

        <div className="form-row">
          <div className="form-group">
            <label htmlFor="music-model-preset">模型預設 (YuE2 變體)</label>
            <select
              id="music-model-preset"
              className="form-input"
              disabled={isMusicRunning}
              value={presetValue}
              onChange={(e) => {
                const v = e.target.value;
                if (v === 'yue2-3b' || v === 'yue2-3b-legacy') {
                  updateMusic('model_path', v);
                  updateMusic('served_model_name', v);
                  setNotice(`已切換為官方託管模型 ID：${v}`);
                }
              }}
            >
              <option value="yue2-3b">yue2-3b（建議 · 聆聽用 decoder）</option>
              <option value="yue2-3b-legacy">yue2-3b-legacy（WildSongBench legacy decoder）</option>
              <option value="custom">自訂本機模型目錄</option>
            </select>
          </div>
          <div className="form-group">
            <label htmlFor="music-served-name">對外模型名稱 (--served-model-name)</label>
            <input
              id="music-served-name"
              type="text"
              className="form-input"
              disabled={isMusicRunning}
              value={music.served_model_name}
              onChange={(e) => updateMusic('served_model_name', e.target.value)}
              placeholder="yue2-3b"
            />
          </div>
        </div>

        <div className="form-group">
          <label htmlFor="music-model-path">模型 ID 或本機目錄 (--model)</label>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              id="music-model-path"
              type="text"
              className="form-input"
              disabled={isMusicRunning}
              value={music.model_path}
              onChange={(e) => updateMusic('model_path', e.target.value)}
              placeholder="yue2-3b"
            />
            <button
              type="button"
              className="btn btn-secondary"
              disabled={isMusicRunning}
              onClick={() =>
                void handleBrowseFolder(
                  '選擇 YuE2 3B 模型目錄',
                  music.model_path,
                  'model_path'
                )
              }
            >
              <FolderOpen size={14} />
              <span>瀏覽</span>
            </button>
          </div>
          {!showManagedNotice && !modelPathExists && (
            <div style={{ fontSize: 11.5, color: '#fca5a5', marginTop: 4 }}>
              找不到指定的本機目錄，啟動前請確認路徑存在。
            </div>
          )}
          <div style={{ ...hintStyle, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
            <span>下載指令：</span>
            <code>{installCmd}</code>
            <CopyButton text={installCmd} label="複製" title="複製安裝指令" />
            {onOpenModelHub && (
              <button
                type="button"
                className="btn btn-secondary"
                style={{ fontSize: 11, padding: '2px 8px' }}
                onClick={onOpenModelHub}
              >
                <Package size={12} />
                <span>開啟模型中心</span>
              </button>
            )}
          </div>
        </div>

        <div className="form-group">
          <label htmlFor="music-vae-path">音訊解碼器目錄 (--vae-model，選填)</label>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              id="music-vae-path"
              type="text"
              className="form-input"
              disabled={isMusicRunning}
              value={music.vae_path}
              onChange={(e) => updateMusic('vae_path', e.target.value)}
              placeholder="留空 = 自動使用模型內 vae/ 或相鄰 YuE2-Vae"
            />
            <button
              type="button"
              className="btn btn-secondary"
              disabled={isMusicRunning}
              onClick={() =>
                void handleBrowseFolder('選擇 YuE2-Vae 目錄', music.vae_path, 'vae_path')
              }
            >
              <FolderOpen size={14} />
              <span>瀏覽</span>
            </button>
          </div>
        </div>

        <div className="form-row">
          <div className="form-group">
            <label htmlFor="music-port">HTTP 監聽埠 (--port)</label>
            <input
              id="music-port"
              type="number"
              className="form-input"
              disabled={isMusicRunning}
              min={1}
              max={65535}
              value={music.port}
              onChange={(e) => updateMusic('port', Number(e.target.value) || 0)}
            />
            {portConflict && (
              <div style={{ fontSize: 11.5, color: '#fca5a5', marginTop: 4 }}>
                {portConflict}
              </div>
            )}
          </div>
          <div className="form-group">
            <label htmlFor="music-max-bytes">請求上限 Bytes (--max-request-bytes)</label>
            <input
              id="music-max-bytes"
              type="number"
              className="form-input"
              disabled={isMusicRunning}
              min={1024}
              value={music.max_request_bytes}
              onChange={(e) =>
                updateMusic('max_request_bytes', Number(e.target.value) || 16_777_216)
              }
            />
          </div>
        </div>

        <div className="form-row">
          <div className="form-group">
            <label htmlFor="music-job-root">工作目錄 (--root)</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                id="music-job-root"
                type="text"
                className="form-input"
                disabled={isMusicRunning}
                value={music.job_root}
                onChange={(e) => updateMusic('job_root', e.target.value)}
                placeholder="gufo-media-jobs"
              />
              <button
                type="button"
                className="btn btn-secondary"
                disabled={isMusicRunning}
                onClick={() =>
                  void handleBrowseFolder('選擇音樂工作目錄', music.job_root, 'job_root')
                }
              >
                <FolderOpen size={14} />
              </button>
            </div>
            <div style={hintStyle}>實驗性媒體伺服器不同實例不可共用同一個 --root 目錄。</div>
          </div>
          <div className="form-group">
            <label htmlFor="music-job-ttl">檔案保留秒數 (--ttl)</label>
            <input
              id="music-job-ttl"
              type="number"
              className="form-input"
              disabled={isMusicRunning}
              min={1}
              max={31_536_000}
              value={music.job_ttl_secs}
              onChange={(e) => updateMusic('job_ttl_secs', Number(e.target.value) || 3600)}
            />
            <div style={hintStyle}>預設 3600 秒（1 小時），範圍 1～31536000 秒。</div>
          </div>
        </div>

        <div className="form-group">
          <label htmlFor="music-extra-args">額外 CLI 參數</label>
          <input
            id="music-extra-args"
            type="text"
            className="form-input"
            disabled={isMusicRunning}
            value={music.extra_args}
            onChange={(e) => updateMusic('extra_args', e.target.value)}
            placeholder="例如：--log-level debug"
          />
        </div>

        <div className="form-group">
          <label style={checkboxLabelStyle}>
            <input
              type="checkbox"
              checked={music.auto_start}
              onChange={(e) => updateMusic('auto_start', e.target.checked)}
            />
            <span>隨 Gufo Studio 啟動時自動啟動音樂生成引擎</span>
          </label>
        </div>

        <div
          style={{
            padding: '10px 12px',
            borderRadius: 6,
            border: '1px solid rgba(245, 158, 11, 0.3)',
            background: 'rgba(245, 158, 11, 0.08)',
            fontSize: 12,
            color: '#fcd34d',
            marginBottom: 14,
          }}
        >
          授權提醒：YuE2 程式碼為 Apache-2.0，但權重為 <strong>CC BY-NC 4.0</strong>（個人創作者可將生成歌曲營利；企業商用需另取得 HKUST / M-A-P 商業授權）。
        </div>

        {/* CLI 預覽 */}
        <div className="form-group">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
            <label style={{ marginBottom: 0 }}>啟動指令預覽</label>
            <CopyButton text={cliPreview} label="複製指令" title="複製 CLI 指令" />
          </div>
          <pre
            className="selectable"
            style={{
              background: 'var(--bg-secondary)',
              padding: '10px 12px',
              borderRadius: 6,
              fontSize: 11.5,
              fontFamily: 'var(--font-mono)',
              overflowX: 'auto',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
            }}
          >
            {cliPreview}
          </pre>
        </div>

        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => onSave({ ...form, music_server: music })}
            disabled={Boolean(portConflict)}
          >
            <Save size={14} />
            <span>{savedSuccess ? '已儲存設定' : '儲存設定'}</span>
          </button>

          <button
            type="button"
            className={`btn ${isMusicRunning ? 'btn-danger' : 'btn-emerald'}`}
            onClick={handleSaveAndToggle}
            disabled={Boolean(portConflict) || isMusicStarting || musicStatus.state === 'starting'}
          >
            {isMusicRunning ? (
              <>
                <Square size={13} />
                <span>停止音樂生成引擎</span>
              </>
            ) : (
              <>
                <Play size={13} />
                <span>{isMusicStarting ? '載入 YuE2 中...' : '儲存並啟動引擎'}</span>
              </>
            )}
          </button>
        </div>
      </div>
    </>
  );
};
