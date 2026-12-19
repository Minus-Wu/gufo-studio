import React, { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  AlertCircle,
  CheckCircle2,
  FolderOpen,
  Image as ImageIcon,
  Info,
  Layers,
  Play,
  RefreshCw,
  Save,
  Settings2,
  Square,
  Wand2,
} from 'lucide-react';
import {
  GufoBinaryInfo,
  GufoServerConfig,
  ImageServerConfig,
  ImageServerStatus,
  ModelFamily,
} from '../types';
import { parseImageLoraDefaults, parseImageLoraSpecs } from '../utils/imageModels';
import { engineHttpBindHost, isManagedModelId, quoteCliArg } from '../utils/modelHelpers';

interface ImageEngineConfigViewProps {
  form: GufoServerConfig;
  imageStatus: ImageServerStatus;
  isImageRunning: boolean;
  isImageStarting: boolean;
  modelPathExists: boolean;
  gufoInfo: GufoBinaryInfo | null;
  gufoInfoLoading: boolean;
  onRefreshGufoInfo: () => void;
  onUpdateImageServer: (next: ImageServerConfig) => void;
  onSaveConfig: (nextConfig: GufoServerConfig) => void;
  onStartImageServer: (overrideCfg?: ImageServerConfig) => void;
  onStopImageServer: () => void;
  savedSuccess: boolean;
  onSave: (overrideConfig?: GufoServerConfig) => void;
}

const hintStyle: React.CSSProperties = { fontSize: 11.5, color: '#64748b', marginTop: 2 };
const checkboxLabelStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  fontSize: 13,
  cursor: 'pointer',
};

export function buildImageSidecarCliPreview(form: GufoServerConfig): string {
  const img = form.image_server;
  const bindHost = engineHttpBindHost(form.host, form.api_key, form.https_enabled);
  const args: string[] = [
    form.gufo_path || 'gufo.exe',
    'serve',
    'image',
    '--host',
    bindHost,
    '--port',
    String(img.port || 12225),
    '--max-request-bytes',
    String(img.max_request_bytes || 67108864),
    '--model',
    img.model_path || 'qwen-image-2.1-turbo',
    '--served-model-name',
    img.served_model_name || 'Qwen-Image-2.1-Turbo',
  ];
  for (const spec of parseImageLoraSpecs(img.loras)) {
    args.push('--lora', spec);
  }
  for (const spec of parseImageLoraDefaults(img.lora_defaults)) {
    args.push('--lora-default', spec);
  }
  if (img.extra_args?.trim()) {
    args.push(img.extra_args.trim());
  }
  return args.map(quoteCliArg).join(' ');
}

export const ImageEngineConfigView: React.FC<ImageEngineConfigViewProps> = ({
  form,
  imageStatus,
  isImageRunning,
  isImageStarting,
  modelPathExists,
  gufoInfo,
  gufoInfoLoading,
  onRefreshGufoInfo,
  onUpdateImageServer,
  onSaveConfig,
  onStartImageServer,
  onStopImageServer,
  savedSuccess,
  onSave,
}) => {
  const [notice, setNotice] = useState<string | null>(null);
  const img = form.image_server;
  const isTurbo = img.model_family === 'qwen-image-2.1-turbo';

  const rrPort = form.rerank_server?.port || 12226;
  const portConflict =
    img.port === 0
      ? 'Port 不可為 0'
      : img.port === form.port
      ? `與對話引擎 HTTP Port (${form.port}) 衝突`
      : img.port === rrPort
      ? `與重排引擎 HTTP Port (${rrPort}) 衝突`
      : form.https_enabled && img.port === form.https_port
      ? `與 HTTPS 代理 Port (${form.https_port}) 衝突`
      : null;

  const updateImg = <K extends keyof ImageServerConfig>(field: K, value: ImageServerConfig[K]) => {
    onUpdateImageServer({ ...img, [field]: value });
  };

  const showNotice = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 4000);
  };

  const handleSelectFamily = async (target: ModelFamily) => {
    if (isImageRunning) return;
    const turbo = target === 'qwen-image-2.1-turbo';
    const managedId = turbo ? 'qwen-image-2.1-turbo' : 'qwen-image-2.1';
    const displayName = turbo ? 'Qwen-Image-2.1-Turbo' : 'Qwen-Image-2.1';
    const candidates = turbo
      ? [
          'D:\\Models\\Diffusers\\Qwen-Image-2.1-Turbo',
          'D:\\Models\\Qwen-Image-2.1-Turbo',
          'models\\Qwen-Image-2.1-Turbo',
        ]
      : [
          'D:\\Models\\Diffusers\\Qwen-Image-2.1',
          'D:\\Models\\Qwen-Image-2.1',
          'models\\Qwen-Image-2.1',
        ];

    let picked = managedId;
    for (const candidate of candidates) {
      try {
        if (await invoke<boolean>('check_path_exists', { path: candidate })) {
          picked = candidate;
          break;
        }
      } catch {
        // 忽略路徑檢查錯誤
      }
    }

    onUpdateImageServer({
      ...img,
      model_family: managedId,
      model_path: picked,
      served_model_name: displayName,
    });
    showNotice(`已切換至 ${displayName}，確認後請點擊「儲存生圖引擎設定」。`);
  };

  const handleBrowseFolder = async () => {
    try {
      const selected = await invoke<string | null>('select_folder', {
        title: '選擇 Qwen-Image-2.1 模型目錄 (Diffusers 目錄)',
        defaultPath: img.model_path || undefined,
      });
      if (selected) {
        updateImg('model_path', selected);
      }
    } catch (err) {
      console.error('選擇資料夾失敗:', err);
    }
  };

  const handleSaveAndToggle = () => {
    const updatedCfg: GufoServerConfig = { ...form, image_server: img };
    onSaveConfig(updatedCfg);
    if (isImageRunning) {
      onStopImageServer();
    } else {
      onStartImageServer(img);
    }
  };

  return (
    <>
      {isImageRunning && (
        <div className="server-running-banner">
          <Info size={16} />
          <span>
            生圖引擎目前運行中 (Port {imageStatus.port} · {imageStatus.served_model_name})。若需調整模型或埠號，請先停止生圖引擎。
          </span>
        </div>
      )}

      <div className="config-card">
        <div className="card-title" style={{ justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ImageIcon size={18} color="#f59e0b" />
            <span>生圖引擎 (Image · Port {img.port})</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {isImageRunning ? (
              <button
                type="button"
                className="btn btn-danger"
                style={{ fontSize: 12, padding: '5px 12px' }}
                onClick={onStopImageServer}
              >
                <Square size={12} />
                <span>停止生圖引擎</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-emerald"
                style={{ fontSize: 12, padding: '5px 12px' }}
                disabled={isImageStarting || !!portConflict}
                onClick={handleSaveAndToggle}
              >
                <Play size={12} />
                <span>{isImageStarting ? '正在啟動...' : '儲存並啟動生圖引擎'}</span>
              </button>
            )}
          </div>
        </div>
        <div className="card-subtitle">
          開啟後會在獨立連接埠（預設 <code>12225</code>）運行 <code>gufo serve image</code>，可與對話引擎（如 <code>Qwen4-35B-A3B</code>）同時常駐，並透過統一 HTTPS 代理（Port <code>{form.https_port}</code>）自動依請求路徑分流。
        </div>

        {/* 相容性與授權提示 */}
        <div
          className={`gufo-compat-banner ${
            gufoInfo && !gufoInfo.supports_qwen_image ? 'warn' : 'ready'
          }`}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flex: 1 }}>
            {gufoInfo && !gufoInfo.supports_qwen_image ? (
              <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            ) : (
              <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            )}
            <div style={{ fontSize: 12.5, lineHeight: 1.55 }}>
              {gufoInfoLoading ? (
                <span>正在檢查本機 Gufo 執行檔之 qwen_image_21 支援狀態...</span>
              ) : gufoInfo?.supports_qwen_image ? (
                <>
                  <strong>
                    Gufo {gufoInfo.version ? `v${gufoInfo.version}` : ''} 已內建 <code>qwen_image_21</code> 引擎
                  </strong>
                  <div style={{ marginTop: 2, opacity: 0.9 }}>
                    權重待機時僅採 <code>mapped / on-demand</code> 映射，與 Qwen4-35B-A3B 並存可穩定運作於 108 GiB 統一記憶體內。
                  </div>
                </>
              ) : (
                <span>
                  請確認「伺服器與網路」已指向官方 <code>gufo-org/gufo</code> <code>v0.40.0+</code>（支援 <code>qwen_image_21</code>）。
                </span>
              )}
              <div style={{ marginTop: 4, fontSize: 11.5, color: '#fcd34d' }}>
                ⚠️ 授權提醒：Qwen-Image-2.1 / Turbo 模型權重採用非商業用途之 <strong>Qwen Research License</strong>。
              </div>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ fontSize: 12, padding: '5px 10px' }}
            disabled={gufoInfoLoading}
            onClick={onRefreshGufoInfo}
          >
            <RefreshCw size={12} />
            <span>重新偵測</span>
          </button>
        </div>

        {/* 版本選擇 */}
        <div className="model-family-grid" style={{ marginBottom: 16 }}>
          <button
            type="button"
            className={`model-family-card ${isTurbo ? 'active' : ''}`}
            disabled={isImageRunning}
            onClick={() => handleSelectFamily('qwen-image-2.1-turbo')}
          >
            <div className="model-family-card-head">
              <span className="model-family-title">Qwen-Image-2.1-Turbo（推薦並存）</span>
              {isTurbo && <span className="model-family-active-dot">目前選擇</span>}
            </div>
            <div className="model-family-sub">8 步極速生成與編輯 · 約 32.5 GB</div>
            <span className="model-family-badge">8 步 · 與 LLM 並存首選</span>
          </button>

          <button
            type="button"
            className={`model-family-card ${!isTurbo ? 'active' : ''}`}
            disabled={isImageRunning}
            onClick={() => handleSelectFamily('qwen-image-2.1')}
          >
            <div className="model-family-card-head">
              <span className="model-family-title">Qwen-Image-2.1 標準版</span>
              {!isTurbo && <span className="model-family-active-dot">目前選擇</span>}
            </div>
            <div className="model-family-sub">40 步高畫質生成與編輯 · 約 33.1 GB</div>
            <span className="model-family-badge">40 步 · 高精度細節</span>
          </button>
        </div>

        {notice && <div style={{ marginBottom: 12, fontSize: 12, color: '#34d399' }}>{notice}</div>}

        <div className="form-grid single-col" style={{ marginBottom: 16 }}>
          <div className="form-group">
            <div className="form-label">
              <span>影像模型目錄 (Diffusers 目錄或託管 ID)</span>
              {isManagedModelId(img.model_path) ? (
                <span style={{ color: '#38bdf8', display: 'flex', alignItems: 'center', gap: 4 }}>
                  <CheckCircle2 size={13} /> Gufo 託管模型 ID（未安裝時啟動將自動偵測本機目錄）
                </span>
              ) : modelPathExists ? (
                <span style={{ color: '#10b981', display: 'flex', alignItems: 'center', gap: 4 }}>
                  <CheckCircle2 size={13} /> 目錄存在
                </span>
              ) : (
                <span style={{ color: '#f43f5e', display: 'flex', alignItems: 'center', gap: 4 }}>
                  <AlertCircle size={13} /> 目錄不存在
                </span>
              )}
            </div>
            <div className="path-input-group">
              <input
                type="text"
                className="form-input"
                value={img.model_path}
                placeholder="D:\Models\Diffusers\Qwen-Image-2.1-Turbo 或 qwen-image-2.1-turbo"
                disabled={isImageRunning}
                onChange={(e) => updateImg('model_path', e.target.value)}
              />
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flexShrink: 0, padding: '7px 12px' }}
                disabled={isImageRunning}
                title="自動掃描本機預設目錄並填入影像模型路徑"
                onClick={() => void handleSelectFamily(img.model_family || 'qwen-image-2.1-turbo')}
              >
                <RefreshCw size={14} />
                <span>自動偵測</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flexShrink: 0, padding: '7px 12px' }}
                disabled={isImageRunning}
                onClick={handleBrowseFolder}
              >
                <FolderOpen size={14} />
                <span>瀏覽...</span>
              </button>
            </div>
          </div>
        </div>

        <div className="form-grid" style={{ marginBottom: 16 }}>
          <div className="form-group">
            <div className="form-label">
              <span>生圖 HTTP 埠號 (Port)</span>
            </div>
            <input
              type="number"
              className="form-input"
              min={1}
              max={65535}
              value={img.port}
              disabled={isImageRunning}
              onChange={(e) =>
                updateImg('port', Math.min(65535, Math.max(1, parseInt(e.target.value || '12225', 10))))
              }
            />
            {portConflict ? (
              <div style={{ fontSize: 11.5, color: '#fb7185', marginTop: 2 }}>{portConflict}</div>
            ) : (
              <div style={hintStyle}>預設 12225；須與對話引擎 Port ({form.port})、重排引擎 Port ({rrPort}) 及 HTTPS Port ({form.https_port}) 不同。</div>
            )}
          </div>

          <div className="form-group">
            <div className="form-label">
              <span>公開模型識別名稱 (Served Model Name)</span>
            </div>
            <input
              type="text"
              className="form-input"
              value={img.served_model_name}
              disabled={isImageRunning}
              onChange={(e) => updateImg('served_model_name', e.target.value)}
            />
          </div>
        </div>

        <div className="form-grid single-col" style={{ gap: 12 }}>
          <label style={checkboxLabelStyle}>
            <input
              type="checkbox"
              checked={img.auto_start}
              disabled={isImageRunning}
              onChange={(e) => updateImg('auto_start', e.target.checked)}
            />
            <span>開啟 Gufo Studio 時自動啟動生圖引擎</span>
          </label>

          <div className="form-group">
            <div className="form-label">
              <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <Layers size={13} color="#38bdf8" />
                <span>LoRA 適配器清單 (--lora NAME=PATH，每行一筆，選填)</span>
              </span>
            </div>
            <textarea
              className="form-input"
              rows={2}
              style={{ fontFamily: 'var(--font-mono)', fontSize: 12, resize: 'vertical' }}
              placeholder="voxel=D:\Models\Loras\Qwen-Image-2.1-Voxel-Style.safetensors"
              value={img.loras}
              disabled={isImageRunning}
              onChange={(e) => updateImg('loras', e.target.value)}
            />
          </div>

          <div className="form-group">
            <div className="form-label">
              <span>預設套用 LoRA (--lora-default NAME:SCALE，選填)</span>
            </div>
            <input
              type="text"
              className="form-input"
              style={{ fontFamily: 'var(--font-mono)', fontSize: 12.5 }}
              placeholder="例如：voxel:0.8"
              value={img.lora_defaults}
              disabled={isImageRunning}
              onChange={(e) => updateImg('lora_defaults', e.target.value)}
            />
          </div>

          <div className="form-group">
            <div className="form-label">
              <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <Settings2 size={13} color="#94a3b8" />
                <span>額外 CLI 參數 (Extra Arguments，選填)</span>
              </span>
            </div>
            <input
              type="text"
              className="form-input"
              placeholder="例如：--log-level debug"
              value={img.extra_args}
              disabled={isImageRunning}
              onChange={(e) => updateImg('extra_args', e.target.value)}
            />
          </div>

          <div className="form-group">
            <div className="form-label">
              <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <Wand2 size={13} color="#38bdf8" />
                <span>生圖引擎啟動指令預覽</span>
              </span>
            </div>
            <div className="cli-preview-box">{buildImageSidecarCliPreview(form)}</div>
          </div>
        </div>

        <div style={{ marginTop: 20, display: 'flex', justifyContent: 'flex-end', gap: 12 }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={isImageRunning || !!portConflict}
            onClick={() => onSave({ ...form, image_server: img })}
          >
            <Save size={14} />
            <span>{savedSuccess ? '已儲存！' : '儲存生圖引擎設定'}</span>
          </button>
        </div>
      </div>
    </>
  );
};
