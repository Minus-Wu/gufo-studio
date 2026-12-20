import React, { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  FileBox,
  FolderOpen,
  Image as ImageIcon,
  Info,
  Package,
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
  ImageModelInspectResult,
  ImageServerConfig,
  ImageServerStatus,
  ModelFamily,
} from '../types';
import {
  IMAGE_FAMILY_CARDS,
  parseImageLoraDefaults,
  parseImageLoraSpecs,
} from '../utils/imageModels';
import { formatBytes } from '../utils/modelHub';
import { engineHttpBindHost, isManagedModelId, quoteCliArg } from '../utils/modelHelpers';
import { splitCliArgsPreview } from '../utils/modelProfiles';
import { ImageLoraManager } from './image/ImageLoraManager';
import { ImageModelProfilesBar } from './image/ImageModelProfilesBar';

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
  onOpenModelHub?: () => void;
  savedSuccess: boolean;
  onSave: (overrideConfig?: GufoServerConfig) => void;
}

const hintStyle: React.CSSProperties = { fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 };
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
  const rawSteps = img.steps_default ?? 0;
  if (rawSteps >= 2) {
    const clampedSteps = Math.min(100, Math.max(2, Math.trunc(rawSteps)));
    args.push('--steps-default', String(clampedSteps));
  }
  for (const spec of parseImageLoraSpecs(img.loras)) {
    args.push('--lora', spec);
  }
  for (const spec of parseImageLoraDefaults(img.lora_defaults)) {
    args.push('--lora-default', spec);
  }
  if (img.extra_args?.trim()) {
    args.push(...splitCliArgsPreview(img.extra_args));
  }
  return args.map(quoteCliArg).join(' ');
}

function isExtensionAvailable(
  ext: string | null,
  gufoInfo: GufoBinaryInfo | null
): boolean | null {
  if (!ext || !gufoInfo) return null;
  if (ext === 'qwen_image_21') return !!gufoInfo.supports_qwen_image;
  if (ext === 'flux_klein') return !!gufoInfo.supports_flux_klein;
  if (ext === 'krea2') return !!gufoInfo.supports_krea2;
  return gufoInfo.extensions.some((e) => e.toLowerCase() === ext.toLowerCase());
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
  onOpenModelHub,
  savedSuccess,
  onSave,
}) => {
  const [notice, setNotice] = useState<string | null>(null);
  const [inspectResult, setInspectResult] = useState<ImageModelInspectResult | null>(null);
  const [inspecting, setInspecting] = useState(false);

  const img = form.image_server;
  const currentFamily: ModelFamily = img.model_family || 'qwen-image-2.1-turbo';
  const isTurbo = currentFamily === 'qwen-image-2.1-turbo';

  const rrPort = form.rerank_server?.port || 12226;
  const embPort = form.embedding_server?.port || 12224;
  const asrPort = form.asr_server?.port || 12227;
  const ttsPort = form.tts_server?.port || 12228;
  const musicPort = form.music_server?.port || 12229;

  const portConflict =
    img.port === 0
      ? 'Port 不可為 0'
      : img.port === form.port
      ? `與對話引擎 HTTP Port (${form.port}) 衝突`
      : img.port === rrPort
      ? `與重排引擎 HTTP Port (${rrPort}) 衝突`
      : img.port === embPort
      ? `與嵌入引擎 HTTP Port (${embPort}) 衝突`
      : img.port === asrPort
      ? `與語音辨識引擎 HTTP Port (${asrPort}) 衝突`
      : img.port === ttsPort
      ? `與語音合成引擎 HTTP Port (${ttsPort}) 衝突`
      : img.port === musicPort
      ? `與音樂生成引擎 HTTP Port (${musicPort}) 衝突`
      : form.https_enabled && img.port === form.https_port
      ? `與 HTTPS 代理 Port (${form.https_port}) 衝突`
      : null;

  // Debounced safetensors 結構與相容性診斷
  useEffect(() => {
    const rawPath = (img.model_path || '').trim();
    let cancelled = false;
    const timer = setTimeout(() => {
      if (!rawPath) {
        if (!cancelled) {
          setInspectResult(null);
          setInspecting(false);
        }
        return;
      }
      if (!cancelled) setInspecting(true);
      invoke<ImageModelInspectResult>('inspect_image_model_path', { path: rawPath })
        .then((res) => {
          if (!cancelled) setInspectResult(res);
        })
        .catch(() => {
          if (!cancelled) setInspectResult(null);
        })
        .finally(() => {
          if (!cancelled) setInspecting(false);
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [img.model_path]);

  const updateImg = <K extends keyof ImageServerConfig>(field: K, value: ImageServerConfig[K]) => {
    onUpdateImageServer({ ...img, [field]: value });
  };

  const showNotice = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 4500);
  };

  const handleSelectFamily = async (target: ModelFamily) => {
    if (isImageRunning) return;
    const card = IMAGE_FAMILY_CARDS.find((c) => c.id === target);
    const displayName = card?.defaultServedName || target;

    if (target === 'qwen-image-2.1-turbo' || target === 'qwen-image-2.1') {
      const turbo = target === 'qwen-image-2.1-turbo';
      const managedId = turbo ? 'qwen-image-2.1-turbo' : 'qwen-image-2.1';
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
        steps_default: turbo ? 8 : 40,
        active_profile_id: '',
      });
      showNotice(`已切換至 ${displayName}，確認後請點擊「儲存生圖引擎設定」。`);
      return;
    }

    onUpdateImageServer({
      ...img,
      model_family: target,
      served_model_name:
        img.model_family === target ? img.served_model_name : displayName,
      steps_default: 0,
      active_profile_id: '',
    });
    showNotice(
      `已切換至「${card?.title || displayName}」，請選擇對應的 Diffusers 目錄或 .safetensors 檔案。`
    );
  };

  const handleBrowseFolder = async () => {
    try {
      const selected = await invoke<string | null>('select_folder', {
        title: '選擇影像模型目錄 (Diffusers safetensors 目錄)',
        defaultPath: img.model_path || undefined,
      });
      if (selected) {
        updateImg('model_path', selected);
      }
    } catch (err) {
      console.error('選擇資料夾失敗:', err);
    }
  };

  const handleBrowseSafetensors = async () => {
    try {
      const selected = await invoke<string | null>('select_file', {
        title: '選擇單檔 .safetensors 影像模型權重',
        filterName: 'Safetensors 模型',
        extensions: ['safetensors'],
        defaultPath: img.model_path || undefined,
      });
      if (selected) {
        updateImg('model_path', selected);
      }
    } catch (err) {
      console.error('選擇 safetensors 檔案失敗:', err);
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

  const renderInspectCard = () => {
    if (!img.model_path.trim()) return null;
    if (inspecting && !inspectResult) {
      return (
        <div className="image-inspect-card neutral">
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            正在分析 safetensors 模型結構與相容性...
          </span>
        </div>
      );
    }
    if (!inspectResult) return null;

    const reqExt = inspectResult.required_extension;
    const extReady = isExtensionAvailable(reqExt, gufoInfo);
    const toneClass =
      inspectResult.compatibility === 'unsupported'
        ? 'danger'
        : inspectResult.compatibility === 'lora_only'
        ? 'warn'
        : inspectResult.compatibility === 'compatible' && extReady !== false
        ? 'ok'
        : inspectResult.compatibility === 'extension_required' && extReady === true
        ? 'ok'
        : inspectResult.compatibility === 'extension_required' && extReady === false
        ? 'warn'
        : 'neutral';

    const statusLabel =
      inspectResult.compatibility === 'compatible'
        ? '相容內建 qwen_image_21'
        : inspectResult.compatibility === 'extension_required'
        ? extReady === true
          ? `已安裝 ${reqExt} 擴充`
          : `需要 ${reqExt || '影像'} 擴充`
        : inspectResult.compatibility === 'lora_only'
        ? '偵測為 LoRA 適配器'
        : inspectResult.compatibility === 'unsupported'
        ? '不支援的模型架構'
        : '自訂 / 待確認架構';

    return (
      <div className={`image-inspect-card ${toneClass}`}>
        <div className="image-inspect-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {toneClass === 'ok' ? (
              <CheckCircle2 size={14} />
            ) : toneClass === 'danger' ? (
              <AlertCircle size={14} />
            ) : (
              <AlertTriangle size={14} />
            )}
            <strong>Safetensors 診斷：{statusLabel}</strong>
            <span className="image-inspect-kind-tag">
              {inspectResult.kind === 'diffusers_dir'
                ? 'Diffusers 目錄'
                : inspectResult.kind === 'single_safetensors'
                ? '單檔 .safetensors'
                : inspectResult.kind === 'managed_id'
                ? 'Gufo 託管 ID'
                : inspectResult.kind === 'missing'
                ? '路徑不存在'
                : '其他'}
            </span>
          </div>
          {inspectResult.detected_family &&
            inspectResult.detected_family !== currentFamily &&
            !isImageRunning &&
            !inspectResult.is_lora && (
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => updateImg('model_family', inspectResult.detected_family!)}
              >
                切換家族為 {inspectResult.detected_family}
              </button>
            )}
        </div>

        <div className="image-inspect-summary">{inspectResult.summary}</div>

        {(inspectResult.pipeline_class ||
          inspectResult.safetensors_count > 0 ||
          inspectResult.dtypes.length > 0 ||
          inspectResult.components.length > 0) && (
          <div className="image-inspect-meta">
            {inspectResult.pipeline_class && (
              <span>
                Pipeline：<code>{inspectResult.pipeline_class}</code>
              </span>
            )}
            {inspectResult.safetensors_count > 0 && (
              <span>
                權重檔：<code>{inspectResult.safetensors_count}</code> 檔（
                {formatBytes(inspectResult.total_bytes)}）
              </span>
            )}
            {inspectResult.dtypes.length > 0 && (
              <span>
                精度：<code>{inspectResult.dtypes.join(', ')}</code>
              </span>
            )}
            {inspectResult.tensor_count > 0 && (
              <span>
                Tensors：<code>{inspectResult.tensor_count}</code>
              </span>
            )}
            {inspectResult.components.length > 0 && (
              <span>
                元件：<code>{inspectResult.components.join(', ')}</code>
              </span>
            )}
          </div>
        )}
      </div>
    );
  };

  const hasQwenImage = !!gufoInfo?.supports_qwen_image;
  const hasFluxKlein = !!gufoInfo?.supports_flux_klein;
  const hasKrea2 = !!gufoInfo?.supports_krea2;

  return (
    <>
      {isImageRunning && (
        <div className="server-running-banner">
          <Info size={16} />
          <span>
            生圖引擎目前運行中 (Port {imageStatus.port} · {imageStatus.served_model_name}
            )。若需調整模型、LoRA 或埠號，請先停止生圖引擎。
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
          開啟後會在獨立連接埠（預設 <code>12225</code>）運行 <code>gufo serve image</code>
          ，支援內建 <code>qwen_image_21</code>、擴充影像引擎（如 <code>flux_klein</code>、
          <code>krea2</code>）與多組 <code>.safetensors</code> LoRA / 模型設定檔管理，並透過統一 HTTPS 代理（Port <code>{form.https_port}</code>）分流。
        </div>

        {/* 擴充能力與相容性橫幅 */}
        <div
          className={`gufo-compat-banner ${
            gufoInfo && !hasQwenImage && !hasFluxKlein && !hasKrea2 ? 'warn' : 'ready'
          }`}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flex: 1 }}>
            {gufoInfo && !hasQwenImage && !hasFluxKlein && !hasKrea2 ? (
              <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            ) : (
              <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            )}
            <div style={{ fontSize: 12.5, lineHeight: 1.55 }}>
              {gufoInfoLoading ? (
                <span>正在檢查本機 Gufo 執行檔之影像引擎與擴充支援狀態...</span>
              ) : gufoInfo ? (
                <>
                  <strong>
                    Gufo {gufoInfo.version ? `v${gufoInfo.version}` : ''} 影像擴充支援狀態：
                  </strong>
                  <div className="image-ext-chip-row">
                    <span className={`image-ext-chip ${hasQwenImage ? 'ok' : 'off'}`}>
                      qwen_image_21：{hasQwenImage ? '內建可用' : '未支援'}
                    </span>
                    <span className={`image-ext-chip ${hasFluxKlein ? 'ok' : 'off'}`}>
                      flux_klein：{hasFluxKlein ? '已安裝' : '未安裝'}
                    </span>
                    <span className={`image-ext-chip ${hasKrea2 ? 'ok' : 'off'}`}>
                      krea2：{hasKrea2 ? '已安裝' : '未安裝'}
                    </span>
                  </div>
                  <div style={{ marginTop: 4, fontSize: 11.5, opacity: 0.9 }}>
                    ℹ️ <code>gufo serve image</code> 原生支援對應引擎的 Diffusers safetensors 目錄、微調權重與 <code>.safetensors</code> LoRA；無對應擴充之架構（如 SD 1.5 / SDXL）無法直接載入。
                  </div>
                </>
              ) : (
                <span>
                  請確認「伺服器與網路」已指向官方 <code>gufo-org/gufo</code> <code>v0.40.0+</code>。
                </span>
              )}
              {(currentFamily === 'qwen-image-2.1' || currentFamily === 'qwen-image-2.1-turbo') && (
                <div style={{ marginTop: 4, fontSize: 11.5, color: '#fcd34d' }}>
                  ⚠️ 授權提醒：Qwen-Image-2.1 / Turbo 模型權重採用非商業用途之 <strong>Qwen Research License</strong>。
                </div>
              )}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {onOpenModelHub && (
              <button
                type="button"
                className="btn btn-secondary"
                style={{ fontSize: 12, padding: '5px 10px' }}
                onClick={onOpenModelHub}
              >
                <Package size={12} />
                <span>模型與擴充庫</span>
              </button>
            )}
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
        </div>

        {/* 多組生圖模型設定檔 + 本機掃描 */}
        <ImageModelProfilesBar
          img={img}
          disabled={isImageRunning}
          gufoInfo={gufoInfo}
          onUpdateImageServer={onUpdateImageServer}
          onNotice={showNotice}
        />

        {/* 模型家族卡片選擇 */}
        <div className="model-family-grid" style={{ marginBottom: 16 }}>
          {IMAGE_FAMILY_CARDS.map((card) => {
            const active = currentFamily === card.id;
            const extAvail = isExtensionAvailable(card.requiredExtension, gufoInfo);
            const badgeText =
              extAvail === true
                ? `${card.badge} · 可用`
                : extAvail === false
                ? `${card.badge} · 未安裝`
                : card.badge;
            return (
              <button
                key={card.id}
                type="button"
                className={`model-family-card ${active ? 'active' : ''}`}
                disabled={isImageRunning}
                onClick={() => void handleSelectFamily(card.id)}
              >
                <div className="model-family-card-head">
                  <span className="model-family-title">{card.title}</span>
                  {active && <span className="model-family-active-dot">目前選擇</span>}
                </div>
                <div className="model-family-sub">{card.subtitle}</div>
                <span className="model-family-badge">{badgeText}</span>
              </button>
            );
          })}
        </div>

        {notice && (
          <div style={{ marginBottom: 12, fontSize: 12, color: '#34d399' }}>{notice}</div>
        )}

        {/* 模型路徑與診斷 */}
        <div className="form-grid single-col" style={{ marginBottom: 16 }}>
          <div className="form-group">
            <div className="form-label" style={{ flexWrap: 'wrap', gap: 6 }}>
              <span>影像模型路徑 (Diffusers 目錄、單檔 .safetensors 或託管 ID)</span>
              {isManagedModelId(img.model_path) ? (
                <span style={{ color: '#38bdf8', display: 'flex', alignItems: 'center', gap: 4 }}>
                  <CheckCircle2 size={13} /> Gufo 託管模型 ID（未安裝時啟動將自動偵測本機目錄）
                </span>
              ) : modelPathExists || inspectResult?.exists ? (
                <span style={{ color: '#10b981', display: 'flex', alignItems: 'center', gap: 4 }}>
                  <CheckCircle2 size={13} /> 路徑存在
                </span>
              ) : (
                <span style={{ color: '#f43f5e', display: 'flex', alignItems: 'center', gap: 4 }}>
                  <AlertCircle size={13} /> 路徑不存在
                </span>
              )}
            </div>
            <div className="path-input-group" style={{ flexWrap: 'wrap' }}>
              <input
                type="text"
                className="form-input"
                style={{ minWidth: 260, flex: 1 }}
                value={img.model_path}
                placeholder="D:\Models\Diffusers\Qwen-Image-2.1-Turbo 或自訂 model.safetensors"
                disabled={isImageRunning}
                onChange={(e) => updateImg('model_path', e.target.value)}
              />
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flexShrink: 0, padding: '7px 11px' }}
                disabled={isImageRunning}
                title="自動掃描本機預設目錄並填入影像模型路徑"
                onClick={() => void handleSelectFamily(currentFamily)}
              >
                <RefreshCw size={13} />
                <span>自動偵測</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flexShrink: 0, padding: '7px 11px' }}
                disabled={isImageRunning}
                onClick={() => void handleBrowseFolder()}
              >
                <FolderOpen size={13} />
                <span>選擇目錄...</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flexShrink: 0, padding: '7px 11px' }}
                disabled={isImageRunning}
                onClick={() => void handleBrowseSafetensors()}
              >
                <FileBox size={13} />
                <span>選擇 .safetensors...</span>
              </button>
            </div>
            {renderInspectCard()}
          </div>
        </div>

        {/* 埠號、模型名稱與預設步數 */}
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
              <div style={hintStyle}>
                預設 12225；須與主引擎 ({form.port})、嵌入 ({embPort})、重排 ({rrPort})、語音 ({asrPort}/{ttsPort})、音樂 ({musicPort}) 及 HTTPS ({form.https_port}) 不同。
              </div>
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

          <div className="form-group">
            <div className="form-label">
              <span>預設去噪步數 (--steps-default，選填)</span>
            </div>
            <input
              type="number"
              className="form-input"
              min={0}
              max={100}
              value={img.steps_default ?? 0}
              disabled={isImageRunning}
              onChange={(e) => {
                const raw = parseInt(e.target.value || '0', 10);
                const next = Number.isFinite(raw) ? Math.min(100, Math.max(0, raw)) : 0;
                updateImg('steps_default', next);
              }}
            />
            <div style={hintStyle}>
              <code>0</code> 表示沿用模型預設（{isTurbo ? 'Turbo 固定 8 步' : '例如標準版 40 步'}）；填入 <code>2–100</code> 會傳遞給 <code>gufo serve image --steps-default</code>。
            </div>
          </div>
        </div>

        <div className="form-grid single-col" style={{ gap: 14 }}>
          <label style={checkboxLabelStyle}>
            <input
              type="checkbox"
              checked={img.auto_start}
              disabled={isImageRunning}
              onChange={(e) => updateImg('auto_start', e.target.checked)}
            />
            <span>開啟 Gufo Studio 時自動啟動生圖引擎</span>
          </label>

          {/* 結構化 LoRA .safetensors 管理器 */}
          <ImageLoraManager
            loras={img.loras}
            loraDefaults={img.lora_defaults}
            disabled={isImageRunning}
            onChange={({ loras, lora_defaults }) =>
              onUpdateImageServer({ ...img, loras, lora_defaults })
            }
          />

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
              placeholder="例如：--log-level debug --max-connections 8"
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
