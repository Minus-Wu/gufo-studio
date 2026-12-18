import React, { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  AlertCircle,
  Binary,
  CheckCircle2,
  Cpu,
  FolderOpen,
  Info,
  Package,
  Play,
  RefreshCw,
  Save,
  Settings2,
  Sparkles,
  Square,
  Wand2,
} from 'lucide-react';
import {
  EmbeddingServerConfig,
  EmbeddingServerStatus,
  GufoBinaryInfo,
  GufoServerConfig,
  RagConfig,
} from '../types';
import { CopyButton } from './CopyButton';
import { engineHttpBindHost, isManagedModelId, quoteCliArg } from '../utils/modelHelpers';
import { useToast } from './ToastProvider';

interface EmbeddingEngineConfigViewProps {
  form: GufoServerConfig;
  embeddingStatus: EmbeddingServerStatus;
  isEmbeddingRunning: boolean;
  isEmbeddingStarting: boolean;
  modelPathExists: boolean;
  gufoInfo: GufoBinaryInfo | null;
  gufoInfoLoading: boolean;
  onRefreshGufoInfo: () => void;
  onUpdateEmbeddingServer: (next: EmbeddingServerConfig) => void;
  onSaveConfig: (nextConfig: GufoServerConfig) => void;
  onStartEmbeddingServer: (overrideCfg?: EmbeddingServerConfig) => void;
  onStopEmbeddingServer: () => void;
  savedSuccess: boolean;
  onSave: (overrideConfig?: GufoServerConfig) => void;
  ragConfig: RagConfig;
  onApplyToRag: (embCfg: EmbeddingServerConfig) => Promise<void>;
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

export function buildEmbeddingSidecarCliPreview(form: GufoServerConfig): string {
  const emb = form.embedding_server;
  const bindHost = engineHttpBindHost(form.host, form.api_key, form.https_enabled);
  const args: string[] = [
    form.gufo_path || 'gufo.exe',
    'serve',
    'embedding',
    '--host',
    bindHost,
    '--port',
    String(emb.port || 12224),
    '--max-request-bytes',
    String(emb.max_request_bytes || 16777216),
    '--model',
    emb.model_path || 'embeddinggemma-2',
    '--served-model-name',
    emb.served_model_name || 'EmbeddingGemma-2',
  ];
  if (emb.default_prompt_name?.trim()) {
    args.push('--default-prompt-name', emb.default_prompt_name.trim());
  }
  if (emb.npu) {
    args.push('--npu');
  }
  if (emb.extra_args?.trim()) {
    args.push(emb.extra_args.trim());
  }
  return args.map(quoteCliArg).join(' ');
}

export const EmbeddingEngineConfigView: React.FC<EmbeddingEngineConfigViewProps> = ({
  form,
  embeddingStatus,
  isEmbeddingRunning,
  isEmbeddingStarting,
  modelPathExists,
  gufoInfo,
  gufoInfoLoading,
  onRefreshGufoInfo,
  onUpdateEmbeddingServer,
  onSaveConfig,
  onStartEmbeddingServer,
  onStopEmbeddingServer,
  savedSuccess,
  onSave,
  ragConfig,
  onApplyToRag,
  onOpenModelHub,
}) => {
  const toast = useToast();
  const [notice, setNotice] = useState<string | null>(null);
  const [applyingRag, setApplyingRag] = useState(false);

  const emb = form.embedding_server;
  const imagePort = form.image_server?.port || 12225;
  const rerankPort = form.rerank_server?.port || 12226;

  const portConflict =
    emb.port === 0
      ? 'Port 不可為 0'
      : emb.port === form.port
      ? `與主引擎 HTTP Port (${form.port}) 衝突`
      : emb.port === imagePort
      ? `與生圖副引擎 HTTP Port (${imagePort}) 衝突`
      : emb.port === rerankPort
      ? `與重排副引擎 HTTP Port (${rerankPort}) 衝突`
      : form.https_enabled && emb.port === form.https_port
      ? `與 HTTPS 代理 Port (${form.https_port}) 衝突`
      : null;

  const updateEmb = <K extends keyof EmbeddingServerConfig>(
    field: K,
    value: EmbeddingServerConfig[K]
  ) => {
    onUpdateEmbeddingServer({ ...emb, [field]: value });
  };

  const showNotice = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 4000);
  };

  const handleAutoDetectFolder = async () => {
    if (isEmbeddingRunning) return;
    const candidates = [
      'D:\\Models\\EmbeddingGemma-2',
      'D:\\Models\\Safetensors\\EmbeddingGemma-2',
      'D:\\Models\\Embedding\\EmbeddingGemma-2',
      'models\\EmbeddingGemma-2',
    ];
    for (const candidate of candidates) {
      try {
        if (await invoke<boolean>('check_path_exists', { path: candidate })) {
          updateEmb('model_path', candidate);
          showNotice(`已偵測到本機嵌入模型目錄：${candidate}`);
          return;
        }
      } catch {
        // 忽略檢查錯誤
      }
    }
    updateEmb('model_path', 'embeddinggemma-2');
    showNotice('未偵測到自訂本機目錄，已維持官方託管模型 ID：embeddinggemma-2');
  };

  const handleBrowseFolder = async () => {
    try {
      const selected = await invoke<string | null>('select_folder', {
        title: '選擇 EmbeddingGemma 2 模型目錄 (Safetensors 目錄)',
        defaultPath: emb.model_path || undefined,
      });
      if (selected) {
        updateEmb('model_path', selected);
      }
    } catch (err) {
      console.error('選擇資料夾失敗:', err);
    }
  };

  const handleSaveAndToggle = () => {
    const updatedCfg: GufoServerConfig = { ...form, embedding_server: emb };
    onSaveConfig(updatedCfg);
    if (isEmbeddingRunning) {
      onStopEmbeddingServer();
    } else {
      onStartEmbeddingServer(emb);
    }
  };

  const handleApplyToRag = async () => {
    setApplyingRag(true);
    try {
      await onApplyToRag(emb);
      const msg = `已套用至知識庫 (RAG)：端點 http://127.0.0.1:${emb.port}/v1，模型 ${emb.served_model_name}。既有知識庫請執行全庫向量重建才會生效。`;
      showNotice(msg);
      toast.info('既有知識庫需執行全庫向量重建才會生效');
    } catch (err: unknown) {
      toast.error(`套用至 RAG 設定失敗：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setApplyingRag(false);
    }
  };

  const installCmd = 'gufo model install embeddinggemma-2';
  const ragAlreadyLinked =
    ragConfig.embedding_enabled &&
    ragConfig.embedding_endpoint.includes(`:${emb.port}`) &&
    ragConfig.embedding_model === emb.served_model_name;

  return (
    <>
      {isEmbeddingRunning && (
        <div className="server-running-banner">
          <Info size={16} />
          <span>
            嵌入副引擎目前運行中 (Port {embeddingStatus.port} · {embeddingStatus.served_model_name})。若需調整模型路徑或埠號，請先停止嵌入副引擎。
          </span>
        </div>
      )}

      <div className="config-card">
        <div
          className="card-title"
          style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Binary size={18} color="#c084fc" />
            <span>獨立嵌入副引擎 (EmbeddingGemma 2 · 與 LLM / 生圖 / 重排並存)</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ fontSize: 12, padding: '5px 12px' }}
              disabled={applyingRag}
              onClick={handleApplyToRag}
              title="將此嵌入副引擎的端點與模型自動填入「知識庫 (RAG)」並啟用向量混合檢索"
            >
              <Sparkles size={12} color="#c084fc" />
              <span>
                {applyingRag
                  ? '套用中...'
                  : ragAlreadyLinked
                  ? '已套用至 RAG 嵌入'
                  : '一鍵套用至知識庫 (RAG)'}
              </span>
            </button>
            {isEmbeddingRunning ? (
              <button
                type="button"
                className="btn btn-danger"
                style={{ fontSize: 12, padding: '5px 12px' }}
                onClick={onStopEmbeddingServer}
              >
                <Square size={12} />
                <span>停止嵌入副引擎</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-emerald"
                style={{ fontSize: 12, padding: '5px 12px' }}
                disabled={isEmbeddingStarting || !!portConflict}
                onClick={handleSaveAndToggle}
              >
                <Play size={12} />
                <span>{isEmbeddingStarting ? '正在啟動...' : '儲存並啟動嵌入副引擎'}</span>
              </button>
            )}
          </div>
        </div>
        <div className="card-subtitle">
          開啟後會在獨立連接埠（預設 <code>12224</code>）運行 <code>gufo serve embedding</code>，提供{' '}
          <code>/v1/embeddings</code> 端點（支援文字、圖片與音訊嵌入），並透過統一 HTTPS 代理（Port{' '}
          <code>{form.https_port}</code>）自動分流與合併進 <code>/v1/models</code>。
        </div>

        {/* 相容性與模型安裝提示 */}
        <div
          className={`gufo-compat-banner ${
            gufoInfo && !gufoInfo.supports_embedding_gemma2 ? 'warn' : 'ready'
          }`}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flex: 1 }}>
            {gufoInfo && !gufoInfo.supports_embedding_gemma2 ? (
              <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            ) : (
              <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            )}
            <div style={{ fontSize: 12.5, lineHeight: 1.55 }}>
              {gufoInfoLoading ? (
                <span>正在檢查本機 Gufo 執行檔之 embedding_gemma2 支援狀態...</span>
              ) : gufoInfo?.supports_embedding_gemma2 ? (
                <>
                  <strong>
                    Gufo {gufoInfo.version ? `v${gufoInfo.version}` : ''} 已內建{' '}
                    <code>embedding_gemma2</code> 引擎
                  </strong>
                  <div style={{ marginTop: 2, opacity: 0.9 }}>
                    EmbeddingGemma 2（BF16 safetensors，約 1.5 GB，Apache 2.0 授權）支援純本地 RAG 向量混合檢索，亦可選用 XDNA NPU 卸載文字嵌入運算。
                  </div>
                </>
              ) : (
                <span>
                  請確認「伺服器與網路」已指向官方 <code>gufo-org/gufo</code> <code>v0.40.0+</code>（支援{' '}
                  <code>embedding_gemma2</code>）。
                </span>
              )}
              <div
                style={{
                  marginTop: 6,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  flexWrap: 'wrap',
                  fontSize: 11.5,
                }}
              >
                <span style={{ color: '#94a3b8' }}>首次下載權重可執行：</span>
                <code
                  className="selectable"
                  style={{
                    background: 'rgba(15, 23, 42, 0.7)',
                    padding: '2px 8px',
                    borderRadius: 4,
                    color: '#38bdf8',
                  }}
                >
                  {installCmd}
                </code>
                <CopyButton text={installCmd} label="複製指令" title="複製安裝指令" />
                {onOpenModelHub && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ fontSize: 11.5, padding: '3px 8px' }}
                    onClick={onOpenModelHub}
                  >
                    <Package size={12} />
                    <span>在模型庫安裝</span>
                  </button>
                )}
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

        {notice && <div style={{ marginBottom: 12, fontSize: 12, color: '#c084fc' }}>{notice}</div>}

        <div className="form-grid single-col" style={{ marginBottom: 16 }}>
          <div className="form-group">
            <div className="form-label">
              <span>嵌入模型目錄 (Gufo 託管 ID 或本機 Safetensors 目錄)</span>
              {isManagedModelId(emb.model_path) ? (
                <span style={{ color: '#38bdf8', display: 'flex', alignItems: 'center', gap: 4 }}>
                  <CheckCircle2 size={13} /> Gufo 託管模型 ID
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
                value={emb.model_path}
                placeholder="embeddinggemma-2 或 D:\Models\EmbeddingGemma-2"
                disabled={isEmbeddingRunning}
                onChange={(e) => updateEmb('model_path', e.target.value)}
              />
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flexShrink: 0, padding: '7px 12px' }}
                disabled={isEmbeddingRunning}
                onClick={handleAutoDetectFolder}
                title="搜尋常見本機目錄，若無則使用官方託管 ID"
              >
                <Sparkles size={14} />
                <span>自動偵測</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flexShrink: 0, padding: '7px 12px' }}
                disabled={isEmbeddingRunning}
                onClick={() => updateEmb('model_path', 'embeddinggemma-2')}
              >
                <span>使用託管 ID</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flexShrink: 0, padding: '7px 12px' }}
                disabled={isEmbeddingRunning}
                onClick={handleBrowseFolder}
              >
                <FolderOpen size={14} />
                <span>瀏覽...</span>
              </button>
            </div>
            <div style={hintStyle}>
              若已透過 <code>gufo model install embeddinggemma-2</code> 下載，可直接保留預設託管 ID{' '}
              <code>embeddinggemma-2</code>。
            </div>
          </div>
        </div>

        <div className="form-grid" style={{ marginBottom: 16 }}>
          <div className="form-group">
            <div className="form-label">
              <span>嵌入 HTTP 埠號 (Port)</span>
            </div>
            <input
              type="number"
              className="form-input"
              min={1}
              max={65535}
              value={emb.port}
              disabled={isEmbeddingRunning}
              onChange={(e) =>
                updateEmb('port', Math.min(65535, Math.max(1, parseInt(e.target.value || '12224', 10))))
              }
            />
            {portConflict ? (
              <div style={{ fontSize: 11.5, color: '#fb7185', marginTop: 2 }}>{portConflict}</div>
            ) : (
              <div style={hintStyle}>
                預設 12224；須與主引擎 ({form.port})、生圖 ({imagePort})、重排 ({rerankPort}) 及 HTTPS ({form.https_port}) 不同。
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
              value={emb.served_model_name}
              disabled={isEmbeddingRunning}
              onChange={(e) => updateEmb('served_model_name', e.target.value)}
            />
            <div style={hintStyle}>API 請求中的 model 欄位識別名稱（預設 EmbeddingGemma-2）。</div>
          </div>

          <div className="form-group">
            <div className="form-label">
              <span>最大請求大小 (Max Request Bytes)</span>
            </div>
            <input
              type="number"
              className="form-input"
              min={1024}
              step={1048576}
              value={emb.max_request_bytes}
              disabled={isEmbeddingRunning}
              onChange={(e) =>
                updateEmb('max_request_bytes', Math.max(1024, parseInt(e.target.value || '16777216', 10)))
              }
            />
            <div style={hintStyle}>預設 16 MiB (16777216 bytes)。</div>
          </div>

          <div className="form-group">
            <div className="form-label">
              <span>預設 Prompt 名稱 (--default-prompt-name，選填)</span>
            </div>
            <input
              type="text"
              className="form-input"
              placeholder="例如：Retrieval-document（留空則不指定）"
              value={emb.default_prompt_name}
              disabled={isEmbeddingRunning}
              onChange={(e) => updateEmb('default_prompt_name', e.target.value)}
            />
            <div style={hintStyle}>當文字輸入未提供 prompt_name 時預設套用的 checkpoint prompt。</div>
          </div>
        </div>

        <div className="form-grid single-col" style={{ gap: 12 }}>
          <label style={checkboxLabelStyle}>
            <input
              type="checkbox"
              checked={emb.auto_start}
              disabled={isEmbeddingRunning}
              onChange={(e) => updateEmb('auto_start', e.target.checked)}
            />
            <span>開啟 Gufo Studio 時自動同時啟動嵌入副引擎</span>
          </label>

          <label style={checkboxLabelStyle}>
            <input
              type="checkbox"
              checked={emb.npu}
              disabled={isEmbeddingRunning}
              onChange={(e) => updateEmb('npu', e.target.checked)}
            />
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Cpu size={13} color="#c084fc" />
              <span>使用 AMD XDNA NPU 進行文字嵌入（--npu，節省 GPU 計算負載）</span>
            </span>
          </label>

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
              value={emb.extra_args}
              disabled={isEmbeddingRunning}
              onChange={(e) => updateEmb('extra_args', e.target.value)}
            />
          </div>

          <div className="form-group">
            <div className="form-label">
              <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <Wand2 size={13} color="#c084fc" />
                <span>嵌入副引擎啟動指令預覽</span>
              </span>
            </div>
            <div className="cli-preview-box">{buildEmbeddingSidecarCliPreview(form)}</div>
          </div>
        </div>

        <div style={{ marginTop: 20, display: 'flex', justifyContent: 'flex-end', gap: 12 }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={isEmbeddingRunning || !!portConflict}
            onClick={() => onSave({ ...form, embedding_server: emb })}
          >
            <Save size={14} />
            <span>{savedSuccess ? '已儲存！' : '儲存嵌入副引擎設定'}</span>
          </button>
        </div>
      </div>
    </>
  );
};
