import React, { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  FolderOpen,
  Info,
  Mic,
  Package,
  Play,
  RefreshCw,
  Save,
  Square,
  Volume2,
  Wand2,
} from 'lucide-react';
import {
  AsrServerConfig,
  AsrServerStatus,
  GufoBinaryInfo,
  GufoServerConfig,
  TtsServerConfig,
  TtsServerStatus,
} from '../types';
import { CopyButton } from './CopyButton';
import {
  buildAsrSidecarCliPreview,
  buildTtsSidecarCliPreview,
} from '../utils/audioHelpers';
import { isManagedModelId } from '../utils/modelHelpers';

interface AudioEngineConfigViewProps {
  form: GufoServerConfig;
  asrStatus: AsrServerStatus;
  ttsStatus: TtsServerStatus;
  isAsrRunning: boolean;
  isTtsRunning: boolean;
  isAsrStarting: boolean;
  isTtsStarting: boolean;
  gufoInfo: GufoBinaryInfo | null;
  gufoInfoLoading: boolean;
  onRefreshGufoInfo: () => void;
  onUpdateAsrServer: (next: AsrServerConfig) => void;
  onUpdateTtsServer: (next: TtsServerConfig) => void;
  onSaveConfig: (nextConfig: GufoServerConfig) => Promise<boolean>;
  onStartAsrServer: (overrideCfg?: AsrServerConfig) => void;
  onStopAsrServer: () => void;
  onStartTtsServer: (overrideCfg?: TtsServerConfig) => void;
  onStopTtsServer: () => void;
  savedSuccess: boolean;
  onSave: (overrideConfig?: GufoServerConfig) => Promise<boolean>;
  onOpenModelHub?: () => void;
  onOpenAudioStudio?: () => void;
}

const hintStyle: React.CSSProperties = { fontSize: 11.5, color: '#64748b', marginTop: 2 };
const checkboxLabelStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  fontSize: 13,
  cursor: 'pointer',
};

function detectPortConflict(
  port: number,
  peers: Array<{ label: string; port: number }>,
  httpsEnabled: boolean,
  httpsPort: number,
): string | null {
  if (port === 0) return 'Port 不可為 0';
  for (const p of peers) {
    if (port === p.port) {
      return `與${p.label} HTTP Port (${p.port}) 衝突`;
    }
  }
  if (httpsEnabled && port === httpsPort) {
    return `與 HTTPS 代理 Port (${httpsPort}) 衝突`;
  }
  return null;
}

export const AudioEngineConfigView: React.FC<AudioEngineConfigViewProps> = ({
  form,
  asrStatus,
  ttsStatus,
  isAsrRunning,
  isTtsRunning,
  isAsrStarting,
  isTtsStarting,
  gufoInfo,
  gufoInfoLoading,
  onRefreshGufoInfo,
  onUpdateAsrServer,
  onUpdateTtsServer,
  onSaveConfig,
  onStartAsrServer,
  onStopAsrServer,
  onStartTtsServer,
  onStopTtsServer,
  savedSuccess,
  onSave,
  onOpenModelHub,
  onOpenAudioStudio,
}) => {
  const [notice, setNotice] = useState<string | null>(null);

  const asr = form.asr_server;
  const tts = form.tts_server;
  const imagePort = form.image_server?.port || 12225;
  const rerankPort = form.rerank_server?.port || 12226;
  const embPort = form.embedding_server?.port || 12224;

  const asrPortConflict = detectPortConflict(
    asr.port,
    [
      { label: '對話引擎', port: form.port },
      { label: '生圖引擎', port: imagePort },
      { label: '重排引擎', port: rerankPort },
      { label: '嵌入引擎', port: embPort },
      { label: '語音合成 (TTS)', port: tts.port },
    ],
    form.https_enabled,
    form.https_port,
  );

  const ttsPortConflict = detectPortConflict(
    tts.port,
    [
      { label: '對話引擎', port: form.port },
      { label: '生圖引擎', port: imagePort },
      { label: '重排引擎', port: rerankPort },
      { label: '嵌入引擎', port: embPort },
      { label: '語音辨識 (ASR)', port: asr.port },
    ],
    form.https_enabled,
    form.https_port,
  );

  const updateAsr = <K extends keyof AsrServerConfig>(
    field: K,
    value: AsrServerConfig[K],
  ) => {
    onUpdateAsrServer({ ...asr, [field]: value });
  };

  const updateTts = <K extends keyof TtsServerConfig>(
    field: K,
    value: TtsServerConfig[K],
  ) => {
    onUpdateTtsServer({ ...tts, [field]: value });
  };

  const showNotice = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 4000);
  };

  const browseFolder = async (title: string, defaultPath: string, onPick: (path: string) => void) => {
    try {
      const selected = await invoke<string | null>('select_folder', {
        title,
        defaultPath: defaultPath || undefined,
      });
      if (selected) onPick(selected);
    } catch (err) {
      console.error('選擇資料夾失敗:', err);
    }
  };

  const browseFile = async (title: string, defaultPath: string, onPick: (path: string) => void) => {
    try {
      const selected = await invoke<string | null>('select_file', {
        title,
        defaultPath: defaultPath || undefined,
      });
      if (selected) onPick(selected);
    } catch (err) {
      console.error('選擇檔案失敗:', err);
    }
  };

  const handleSaveAndToggleAsr = async () => {
    if (isAsrRunning) {
      onStopAsrServer();
    } else if (await onSaveConfig({ ...form, asr_server: asr })) {
      onStartAsrServer(asr);
    }
  };

  const handleSaveAndToggleTts = async () => {
    if (isTtsRunning) {
      onStopTtsServer();
    } else if (await onSaveConfig({ ...form, tts_server: tts })) {
      onStartTtsServer(tts);
    }
  };

  return (
    <>
      {(isAsrRunning || isTtsRunning) && (
        <div className="server-running-banner">
          <Info size={16} />
          <span>
            {isAsrRunning ? `ASR 辨識引擎運行中 (Port ${asrStatus.port}) ` : ''}
            {isAsrRunning && isTtsRunning ? '· ' : ''}
            {isTtsRunning ? `TTS 合成引擎運行中 (Port ${ttsStatus.port}) ` : ''}
            若需調整執行中的模型路徑或埠號，請先停止對應引擎。
          </span>
        </div>
      )}

      {/* ===================== 1. ASR 語音辨識引擎 ===================== */}
      <div className="config-card">
        <div
          className="card-title"
          style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Mic size={18} color="#38bdf8" />
            <span>語音辨識引擎 (Qwen3-ASR · /v1/audio/transcriptions)</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {onOpenAudioStudio && (
              <button
                type="button"
                className="btn btn-secondary"
                style={{ fontSize: 12, padding: '5px 12px' }}
                onClick={onOpenAudioStudio}
              >
                <Wand2 size={12} color="#38bdf8" />
                <span>前往語音工作台</span>
              </button>
            )}
            {isAsrRunning ? (
              <button
                type="button"
                className="btn btn-danger"
                style={{ fontSize: 12, padding: '5px 12px' }}
                onClick={onStopAsrServer}
              >
                <Square size={12} />
                <span>停止 ASR 引擎</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-emerald"
                style={{ fontSize: 12, padding: '5px 12px' }}
                disabled={isAsrStarting || Boolean(asrPortConflict)}
                onClick={handleSaveAndToggleAsr}
              >
                <Play size={12} />
                <span>{isAsrStarting ? '載入中...' : '啟動 ASR 引擎'}</span>
              </button>
            )}
          </div>
        </div>

        {/* Gufo 支援狀態 */}
        <div
          className={`image-support-banner ${
            gufoInfo && !gufoInfo.supports_qwen3_asr ? 'unsupported' : 'ok'
          }`}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {gufoInfo && !gufoInfo.supports_qwen3_asr ? (
              <AlertCircle size={15} color="#fb7185" />
            ) : (
              <CheckCircle2 size={15} color="#10b981" />
            )}
            <span>
              {gufoInfo ? (
                gufoInfo.supports_qwen3_asr ? (
                  <>
                    Gufo {gufoInfo.version ? `v${gufoInfo.version} ` : ''}支援{' '}
                    <code>qwen3_asr</code> 語音辨識引擎。
                  </>
                ) : (
                  <>
                    目前偵測到的 Gufo 尚未包含 <code>qwen3_asr</code> 擴充，請確認使用官方最新版
                    Gufo 或至「模型與擴充庫」查看。
                  </>
                )
              ) : (
                '尚未偵測 Gufo 版本，可點擊右側按鈕檢查能力。'
              )}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {onOpenModelHub && (
              <button
                type="button"
                className="btn btn-secondary"
                style={{ fontSize: 11.5, padding: '4px 10px' }}
                onClick={onOpenModelHub}
              >
                <Package size={12} />
                <span>模型庫下載 qwen3-asr</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary"
              style={{ fontSize: 11.5, padding: '4px 10px' }}
              disabled={gufoInfoLoading}
              onClick={onRefreshGufoInfo}
            >
              <RefreshCw size={12} className={gufoInfoLoading ? 'spin-icon' : ''} />
              <span>重新偵測</span>
            </button>
          </div>
        </div>

        <div className="form-grid" style={{ marginTop: 12 }}>
          <div className="form-group full-width">
            <label className="form-label">
              <span>ASR 模型路徑或 Gufo 託管 ID</span>
              {isManagedModelId(asr.model_path) ? (
                <span className="status-ok">將使用託管模型 ID（gufo model install qwen3-asr）</span>
              ) : (
                <span className="path-status" style={{ color: '#94a3b8' }}>
                  本機目錄路徑
                </span>
              )}
            </label>
            <div className="input-with-btn">
              <input
                type="text"
                className="form-input"
                value={asr.model_path}
                disabled={isAsrRunning}
                placeholder="例如 qwen3-asr 或 D:\Models\Qwen3-ASR-1.7B"
                onChange={(e) => updateAsr('model_path', e.target.value)}
              />
              <button
                type="button"
                className="btn-browse"
                disabled={isAsrRunning}
                onClick={() =>
                  void browseFolder('選擇 Qwen3-ASR 模型目錄', asr.model_path, (p) =>
                    updateAsr('model_path', p),
                  )
                }
              >
                <FolderOpen size={14} /> 瀏覽目錄
              </button>
            </div>
            <div className="input-with-btn" style={{ marginTop: 6 }}>
              <CopyButton text="gufo model install qwen3-asr" />
              <span style={hintStyle}>
                若尚未下載，可在終端機或「模型庫」安裝 <code>qwen3-asr</code>（約 4.4 GB）。
              </span>
            </div>
          </div>

          <div className="form-group">
            <label className="form-label">對外模型 ID (--served-model-name)</label>
            <input
              type="text"
              className="form-input"
              value={asr.served_model_name}
              disabled={isAsrRunning}
              onChange={(e) => updateAsr('served_model_name', e.target.value)}
            />
          </div>

          <div className="form-group">
            <label className="form-label">
              <span>ASR Port (--port)</span>
              {asrPortConflict && <span style={{ color: '#fb7185' }}>{asrPortConflict}</span>}
            </label>
            <input
              type="number"
              className="form-input"
              value={asr.port}
              min={1024}
              max={65535}
              disabled={isAsrRunning}
              onChange={(e) => updateAsr('port', Math.trunc(Number(e.target.value) || 12227))}
            />
          </div>

          <div className="form-group">
            <label className="form-label">音訊區塊 Context (--context)</label>
            <input
              type="number"
              className="form-input"
              value={asr.context}
              min={0}
              max={32768}
              disabled={isAsrRunning}
              onChange={(e) => updateAsr('context', Math.max(0, Math.trunc(Number(e.target.value) || 1024)))}
            />
          </div>

          <div className="form-group">
            <label className="form-label">最大請求體積 MB (--max-request-bytes)</label>
            <input
              type="number"
              className="form-input"
              value={Math.round((asr.max_request_bytes || 67108864) / (1024 * 1024))}
              min={1}
              max={512}
              disabled={isAsrRunning}
              onChange={(e) =>
                updateAsr(
                  'max_request_bytes',
                  Math.max(1, Math.trunc(Number(e.target.value) || 64)) * 1024 * 1024,
                )
              }
            />
          </div>

          <div className="form-group full-width">
            <label className="form-label">選填 Audio Projector GGUF (--mmproj)</label>
            <div className="input-with-btn">
              <input
                type="text"
                className="form-input"
                value={asr.mmproj_path}
                disabled={isAsrRunning}
                placeholder="留空由模型自行對應；僅少數 GGUF 變體需指定"
                onChange={(e) => updateAsr('mmproj_path', e.target.value)}
              />
              <button
                type="button"
                className="btn-browse"
                disabled={isAsrRunning}
                onClick={() =>
                  void browseFile('選擇 ASR mmproj GGUF 檔案', asr.mmproj_path, (p) =>
                    updateAsr('mmproj_path', p),
                  )
                }
              >
                <FolderOpen size={14} /> 選擇檔案
              </button>
            </div>
          </div>

          <div className="form-group full-width">
            <label className="form-label">額外 CLI 參數 (--extra-args)</label>
            <input
              type="text"
              className="form-input"
              value={asr.extra_args}
              disabled={isAsrRunning}
              placeholder="例如 --log-level debug"
              onChange={(e) => updateAsr('extra_args', e.target.value)}
            />
          </div>

          <div className="form-group full-width" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 18 }}>
            <label style={checkboxLabelStyle}>
              <input
                type="checkbox"
                checked={asr.npu}
                disabled={isAsrRunning}
                onChange={(e) => updateAsr('npu', e.target.checked)}
              />
              <span>使用 AMD XDNA NPU 進行辨識 (--npu)</span>
            </label>
            <label style={checkboxLabelStyle}>
              <input
                type="checkbox"
                checked={asr.auto_start}
                onChange={(e) => updateAsr('auto_start', e.target.checked)}
              />
              <span>啟動 Gufo Studio 時自動啟動 ASR 引擎</span>
            </label>
          </div>

          <div className="form-group full-width">
            <label className="form-label">
              <span>ASR CLI 預覽</span>
              <CopyButton text={buildAsrSidecarCliPreview(form)} />
            </label>
            <pre className="cli-preview">{buildAsrSidecarCliPreview(form)}</pre>
          </div>
        </div>
      </div>

      {/* ===================== 2. TTS 語音合成引擎 ===================== */}
      <div className="config-card">
        <div
          className="card-title"
          style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Volume2 size={18} color="#34d399" />
            <span>語音合成引擎 (Qwen3-TTS · /v1/audio/speech)</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {isTtsRunning ? (
              <button
                type="button"
                className="btn btn-danger"
                style={{ fontSize: 12, padding: '5px 12px' }}
                onClick={onStopTtsServer}
              >
                <Square size={12} />
                <span>停止 TTS 引擎</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-emerald"
                style={{ fontSize: 12, padding: '5px 12px' }}
                disabled={isTtsStarting || Boolean(ttsPortConflict)}
                onClick={handleSaveAndToggleTts}
              >
                <Play size={12} />
                <span>{isTtsStarting ? '載入中...' : '啟動 TTS 引擎'}</span>
              </button>
            )}
          </div>
        </div>

        <div
          className={`image-support-banner ${
            gufoInfo && !gufoInfo.supports_qwen3_tts ? 'unsupported' : 'ok'
          }`}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {gufoInfo && !gufoInfo.supports_qwen3_tts ? (
              <AlertCircle size={15} color="#fb7185" />
            ) : (
              <CheckCircle2 size={15} color="#10b981" />
            )}
            <span>
              {gufoInfo ? (
                gufoInfo.supports_qwen3_tts ? (
                  <>
                    Gufo {gufoInfo.version ? `v${gufoInfo.version} ` : ''}支援{' '}
                    <code>qwen3_tts</code> 語音合成與聲線複製引擎。
                  </>
                ) : (
                  <>
                    目前偵測到的 Gufo 尚未包含 <code>qwen3_tts</code> 擴充。
                  </>
                )
              ) : (
                '尚未偵測 Gufo 版本。'
              )}
            </span>
          </div>
          {gufoInfo?.version && (
            <span style={{ fontSize: 11.5, color: '#94a3b8' }}>
              <Cpu size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
              {gufoInfo.gpu_family_label || 'GPU/NPU'}
            </span>
          )}
        </div>

        <div className="form-grid" style={{ marginTop: 12 }}>
          <div className="form-group full-width">
            <label className="form-label">
              <span>TTS 模型路徑或 Gufo 託管 ID</span>
              {isManagedModelId(tts.model_path) ? (
                <span className="status-ok">將使用託管模型 ID（gufo model install qwen3-tts）</span>
              ) : (
                <span className="path-status" style={{ color: '#94a3b8' }}>
                  本機目錄路徑
                </span>
              )}
            </label>
            <div className="input-with-btn">
              <input
                type="text"
                className="form-input"
                value={tts.model_path}
                disabled={isTtsRunning}
                placeholder="例如 qwen3-tts 或 D:\Models\Qwen3-TTS-12Hz-1.7B-Base"
                onChange={(e) => updateTts('model_path', e.target.value)}
              />
              <button
                type="button"
                className="btn-browse"
                disabled={isTtsRunning}
                onClick={() =>
                  void browseFolder('選擇 Qwen3-TTS 模型目錄', tts.model_path, (p) =>
                    updateTts('model_path', p),
                  )
                }
              >
                <FolderOpen size={14} /> 瀏覽目錄
              </button>
            </div>
            <div className="input-with-btn" style={{ marginTop: 6 }}>
              <CopyButton text="gufo model install qwen3-tts" />
              <span style={hintStyle}>
                若使用 `Qwen3-TTS-12Hz-1.7B-Base` 零樣本複製模型，下方可註冊參考 WAV 聲線。
              </span>
            </div>
          </div>

          <div className="form-group">
            <label className="form-label">對外模型 ID (--served-model-name)</label>
            <input
              type="text"
              className="form-input"
              value={tts.served_model_name}
              disabled={isTtsRunning}
              onChange={(e) => updateTts('served_model_name', e.target.value)}
            />
          </div>

          <div className="form-group">
            <label className="form-label">
              <span>TTS Port (--port)</span>
              {ttsPortConflict && <span style={{ color: '#fb7185' }}>{ttsPortConflict}</span>}
            </label>
            <input
              type="number"
              className="form-input"
              value={tts.port}
              min={1024}
              max={65535}
              disabled={isTtsRunning}
              onChange={(e) => updateTts('port', Math.trunc(Number(e.target.value) || 12228))}
            />
          </div>

          <div className="form-group">
            <label className="form-label">生成 Context (--context)</label>
            <input
              type="number"
              className="form-input"
              value={tts.context}
              min={0}
              max={32768}
              disabled={isTtsRunning}
              onChange={(e) => updateTts('context', Math.max(0, Math.trunc(Number(e.target.value) || 4096)))}
            />
          </div>

          <div className="form-group">
            <label className="form-label">UI 預設聲線名稱 (Default Voice)</label>
            <input
              type="text"
              className="form-input"
              value={tts.default_voice}
              placeholder="例如 narrator（留空由伺服器自動選取）"
              onChange={(e) => updateTts('default_voice', e.target.value)}
            />
          </div>

          <div className="form-group full-width">
            <label className="form-label">預先註冊參考聲線 (--voice NAME=PATH，每行一筆)</label>
            <textarea
              className="form-input"
              rows={2}
              value={tts.voices}
              disabled={isTtsRunning}
              placeholder="例如：&#10;narrator=voices/narrator.wav"
              onChange={(e) => updateTts('voices', e.target.value)}
            />
          </div>

          <div className="form-group">
            <label className="form-label">聲線語言 (--voice-lang NAME=LANG)</label>
            <textarea
              className="form-input"
              rows={2}
              value={tts.voice_langs}
              disabled={isTtsRunning}
              placeholder="例如：&#10;narrator=zh"
              onChange={(e) => updateTts('voice_langs', e.target.value)}
            />
          </div>

          <div className="form-group">
            <label className="form-label">參考逐字稿 (--voice-text NAME=TEXT|PATH)</label>
            <textarea
              className="form-input"
              rows={2}
              value={tts.voice_texts}
              disabled={isTtsRunning}
              placeholder="留空則自動讀取同名 .txt 檔案"
              onChange={(e) => updateTts('voice_texts', e.target.value)}
            />
          </div>

          <div className="form-group full-width">
            <label className="form-label">額外 CLI 參數 (--extra-args)</label>
            <input
              type="text"
              className="form-input"
              value={tts.extra_args}
              disabled={isTtsRunning}
              placeholder="例如 --log-level debug"
              onChange={(e) => updateTts('extra_args', e.target.value)}
            />
          </div>

          <div className="form-group full-width" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 18 }}>
            <label style={checkboxLabelStyle}>
              <input
                type="checkbox"
                checked={tts.npu}
                disabled={isTtsRunning}
                onChange={(e) => updateTts('npu', e.target.checked)}
              />
              <span>使用 AMD XDNA NPU + CPU 合成 (--npu)</span>
            </label>
            <label style={checkboxLabelStyle}>
              <input
                type="checkbox"
                checked={tts.auto_start}
                onChange={(e) => updateTts('auto_start', e.target.checked)}
              />
              <span>啟動 Gufo Studio 時自動啟動 TTS 引擎</span>
            </label>
          </div>

          <div className="form-group full-width">
            <label className="form-label">
              <span>TTS CLI 預覽</span>
              <CopyButton text={buildTtsSidecarCliPreview(form)} />
            </label>
            <pre className="cli-preview">{buildTtsSidecarCliPreview(form)}</pre>
          </div>
        </div>
      </div>

      {notice && (
        <div className="image-notice-box" style={{ marginTop: 8 }}>
          {notice}
        </div>
      )}

      <div className="config-actions">
        <button
          type="button"
          className="btn btn-primary"
          onClick={async () => {
            if (await onSave(form)) {
              showNotice('已儲存語音引擎 (ASR / TTS) 設定。');
            }
          }}
        >
          <Save size={15} />
          <span>{savedSuccess ? '已儲存至磁碟！' : '儲存語音引擎設定'}</span>
        </button>
      </div>
    </>
  );
};
