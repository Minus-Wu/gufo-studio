import React, { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  AlertCircle,
  ArrowUpDown,
  CheckCircle2,
  FolderOpen,
  Info,
  Loader2,
  Package,
  Play,
  RefreshCw,
  Save,
  Search,
  Settings2,
  Sparkles,
  Square,
  Wand2,
} from 'lucide-react';
import {
  GufoBinaryInfo,
  GufoServerConfig,
  RagConfig,
  RerankDocumentsResult,
  RerankServerConfig,
  RerankServerStatus,
} from '../types';
import { CopyButton } from './CopyButton';
import { engineHttpBindHost, isManagedModelId, quoteCliArg } from '../utils/modelHelpers';
import { useToast } from './ToastProvider';

interface RerankEngineConfigViewProps {
  form: GufoServerConfig;
  rerankStatus: RerankServerStatus;
  isRerankRunning: boolean;
  isRerankStarting: boolean;
  modelPathExists: boolean;
  gufoInfo: GufoBinaryInfo | null;
  gufoInfoLoading: boolean;
  onRefreshGufoInfo: () => void;
  onUpdateRerankServer: (next: RerankServerConfig) => void;
  onSaveConfig: (nextConfig: GufoServerConfig) => void;
  onStartRerankServer: (overrideCfg?: RerankServerConfig) => void;
  onStopRerankServer: () => void;
  savedSuccess: boolean;
  onSave: (overrideConfig?: GufoServerConfig) => void;
  ragConfig: RagConfig;
  onApplyToRag: (rerankCfg: RerankServerConfig) => Promise<void>;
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

const DEFAULT_PLAYGROUND_DOCS = [
  'Qwen3-Reranker-0.6B 是針對多語言與中英文語意精排優化的交叉編碼器，支援 /v1/rerank 端點。',
  'AMD Strix Halo (Ryzen AI MAX+ 395) 具備最高 96GB UMA 統一記憶體，可同時常駐對話與重排模型。',
  '今天台北的天氣晴朗微風，適合午後到河濱公園散步。',
].join('\n');

export function buildRerankSidecarCliPreview(form: GufoServerConfig): string {
  const rr = form.rerank_server;
  const bindHost = engineHttpBindHost(form.host, form.api_key, form.https_enabled);
  const args: string[] = [
    form.gufo_path || 'gufo.exe',
    'serve',
    'rerank',
    '--host',
    bindHost,
    '--port',
    String(rr.port || 12226),
    '--max-request-bytes',
    String(rr.max_request_bytes || 16777216),
    '--model',
    rr.model_path || 'qwen3-reranker-0.6b',
    '--served-model-name',
    rr.served_model_name || 'Qwen3-Reranker-0.6B',
  ];
  if (rr.extra_args?.trim()) {
    args.push(rr.extra_args.trim());
  }
  return args.map(quoteCliArg).join(' ');
}

export const RerankEngineConfigView: React.FC<RerankEngineConfigViewProps> = ({
  form,
  rerankStatus,
  isRerankRunning,
  isRerankStarting,
  modelPathExists,
  gufoInfo,
  gufoInfoLoading,
  onRefreshGufoInfo,
  onUpdateRerankServer,
  onSaveConfig,
  onStartRerankServer,
  onStopRerankServer,
  savedSuccess,
  onSave,
  ragConfig,
  onApplyToRag,
  onOpenModelHub,
}) => {
  const toast = useToast();
  const [notice, setNotice] = useState<string | null>(null);
  const [applyingRag, setApplyingRag] = useState(false);

  // Rerank Playground 狀態
  const [pgQuery, setPgQuery] = useState('AMD Strix Halo 的記憶體特性是什麼？');
  const [pgDocsText, setPgDocsText] = useState(DEFAULT_PLAYGROUND_DOCS);
  const [pgLoading, setPgLoading] = useState(false);
  const [pgError, setPgError] = useState<string | null>(null);
  const [pgResult, setPgResult] = useState<RerankDocumentsResult | null>(null);

  const rr = form.rerank_server;
  const imagePort = form.image_server?.port || 12225;

  const portConflict =
    rr.port === 0
      ? 'Port 不可為 0'
      : rr.port === form.port
      ? `與主引擎 HTTP Port (${form.port}) 衝突`
      : rr.port === imagePort
      ? `與生圖副引擎 HTTP Port (${imagePort}) 衝突`
      : form.https_enabled && rr.port === form.https_port
      ? `與 HTTPS 代理 Port (${form.https_port}) 衝突`
      : null;

  const updateRr = <K extends keyof RerankServerConfig>(field: K, value: RerankServerConfig[K]) => {
    onUpdateRerankServer({ ...rr, [field]: value });
  };

  const showNotice = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 4000);
  };

  const handleAutoDetectFolder = async () => {
    if (isRerankRunning) return;
    const candidates = [
      'D:\\Models\\Qwen3-Reranker-0.6B',
      'D:\\Models\\Safetensors\\Qwen3-Reranker-0.6B',
      'D:\\Models\\Reranker\\Qwen3-Reranker-0.6B',
      'models\\Qwen3-Reranker-0.6B',
    ];
    for (const candidate of candidates) {
      try {
        if (await invoke<boolean>('check_path_exists', { path: candidate })) {
          updateRr('model_path', candidate);
          showNotice(`已偵測到本機重排模型目錄：${candidate}`);
          return;
        }
      } catch {
        // 忽略檢查錯誤
      }
    }
    updateRr('model_path', 'qwen3-reranker-0.6b');
    showNotice('未偵測到自訂本機目錄，已維持官方託管模型 ID：qwen3-reranker-0.6b');
  };

  const handleBrowseFolder = async () => {
    try {
      const selected = await invoke<string | null>('select_folder', {
        title: '選擇 Qwen3-Reranker-0.6B 模型目錄 (Safetensors 目錄)',
        defaultPath: rr.model_path || undefined,
      });
      if (selected) {
        updateRr('model_path', selected);
      }
    } catch (err) {
      console.error('選擇資料夾失敗:', err);
    }
  };

  const handleSaveAndToggle = () => {
    const updatedCfg: GufoServerConfig = { ...form, rerank_server: rr };
    onSaveConfig(updatedCfg);
    if (isRerankRunning) {
      onStopRerankServer();
    } else {
      onStartRerankServer(rr);
    }
  };

  const handleApplyToRag = async () => {
    setApplyingRag(true);
    try {
      await onApplyToRag(rr);
      showNotice(
        `已套用至知識庫 (RAG)：端點 http://127.0.0.1:${rr.port}/v1，模型 ${rr.served_model_name}，並已開啟語意精排重排序。`
      );
    } catch (err: unknown) {
      toast.error(`套用至 RAG 設定失敗：${err}`);
    } finally {
      setApplyingRag(false);
    }
  };

  const handleRunPlayground = async (e: React.FormEvent) => {
    e.preventDefault();
    const docs = pgDocsText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (!pgQuery.trim() || docs.length === 0 || pgLoading) return;
    setPgLoading(true);
    setPgError(null);
    try {
      const endpoint =
        rerankStatus.state === 'running'
          ? rerankStatus.endpoint
          : `http://127.0.0.1:${rr.port || 12226}/v1`;
      const res = await invoke<RerankDocumentsResult>('rag_rerank_documents', {
        endpoint,
        apiKey: '',
        model: rr.served_model_name || 'Qwen3-Reranker-0.6B',
        query: pgQuery.trim(),
        documents: docs,
        topN: docs.length,
      });
      setPgResult(res);
    } catch (err: unknown) {
      setPgError(String(err));
      setPgResult(null);
    } finally {
      setPgLoading(false);
    }
  };

  const installCmd = 'gufo model install qwen3-reranker-0.6b';
  const ragAlreadyLinked =
    ragConfig.rerank_enabled &&
    ragConfig.rerank_endpoint.includes(`:${rr.port}`) &&
    ragConfig.rerank_model === rr.served_model_name;

  return (
    <>
      {isRerankRunning && (
        <div className="server-running-banner">
          <Info size={16} />
          <span>
            重排副引擎目前運行中 (Port {rerankStatus.port} · {rerankStatus.served_model_name})。若需調整模型路徑或埠號，請先停止重排副引擎。
          </span>
        </div>
      )}

      <div className="config-card">
        <div className="card-title" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ArrowUpDown size={18} color="#34d399" />
            <span>獨立重排副引擎 (Qwen3-Reranker-0.6B · 與 LLM / 生圖並存)</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ fontSize: 12, padding: '5px 12px' }}
              disabled={applyingRag}
              onClick={handleApplyToRag}
              title="將此重排副引擎的端點與模型自動填入「知識庫 (RAG)」並啟用精排重排序"
            >
              <Sparkles size={12} color="#34d399" />
              <span>
                {applyingRag
                  ? '套用中...'
                  : ragAlreadyLinked
                  ? '已套用至 RAG 重排'
                  : '套用至知識庫 (RAG) 重排'}
              </span>
            </button>
            {isRerankRunning ? (
              <button
                type="button"
                className="btn btn-danger"
                style={{ fontSize: 12, padding: '5px 12px' }}
                onClick={onStopRerankServer}
              >
                <Square size={12} />
                <span>停止重排副引擎</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-emerald"
                style={{ fontSize: 12, padding: '5px 12px' }}
                disabled={isRerankStarting || !!portConflict}
                onClick={handleSaveAndToggle}
              >
                <Play size={12} />
                <span>{isRerankStarting ? '正在啟動...' : '儲存並啟動重排副引擎'}</span>
              </button>
            )}
          </div>
        </div>
        <div className="card-subtitle">
          開啟後會在獨立連接埠（預設 <code>12226</code>）運行 <code>gufo serve rerank</code>，提供{' '}
          <code>/v1/rerank</code>、<code>/v1/reranking</code>、<code>/rerank</code> 與{' '}
          <code>/v2/rerank</code> 端點，並透過統一 HTTPS 代理（Port <code>{form.https_port}</code>）自動依路徑分流。
        </div>

        {/* 相容性與模型安裝提示 */}
        <div
          className={`gufo-compat-banner ${
            gufoInfo && !gufoInfo.supports_qwen3_reranker ? 'warn' : 'ready'
          }`}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flex: 1 }}>
            {gufoInfo && !gufoInfo.supports_qwen3_reranker ? (
              <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            ) : (
              <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            )}
            <div style={{ fontSize: 12.5, lineHeight: 1.55 }}>
              {gufoInfoLoading ? (
                <span>正在檢查本機 Gufo 執行檔之 qwen3_reranker 支援狀態...</span>
              ) : gufoInfo?.supports_qwen3_reranker ? (
                <>
                  <strong>
                    Gufo {gufoInfo.version ? `v${gufoInfo.version}` : ''} 已內建 <code>qwen3_reranker</code> 引擎
                  </strong>
                  <div style={{ marginTop: 2, opacity: 0.9 }}>
                    Qwen3-Reranker-0.6B（BF16 safetensors，約 1.2 GB，Apache 2.0 授權）記憶體佔用極低，可與主 LLM 及生圖引擎長期同時常駐。
                  </div>
                </>
              ) : (
                <span>
                  請確認「伺服器與網路」已指向官方 <code>gufo-org/gufo</code> <code>v0.39.0+</code>（支援 <code>qwen3_reranker</code>）。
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

        {notice && <div style={{ marginBottom: 12, fontSize: 12, color: '#34d399' }}>{notice}</div>}

        <div className="form-grid single-col" style={{ marginBottom: 16 }}>
          <div className="form-group">
            <div className="form-label">
              <span>重排模型目錄 (Gufo 託管 ID 或本機 Safetensors 目錄)</span>
              {isManagedModelId(rr.model_path) ? (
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
                value={rr.model_path}
                placeholder="qwen3-reranker-0.6b 或 D:\Models\Qwen3-Reranker-0.6B"
                disabled={isRerankRunning}
                onChange={(e) => updateRr('model_path', e.target.value)}
              />
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flexShrink: 0, padding: '7px 12px' }}
                disabled={isRerankRunning}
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
                disabled={isRerankRunning}
                onClick={() => updateRr('model_path', 'qwen3-reranker-0.6b')}
              >
                <span>使用託管 ID</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flexShrink: 0, padding: '7px 12px' }}
                disabled={isRerankRunning}
                onClick={handleBrowseFolder}
              >
                <FolderOpen size={14} />
                <span>瀏覽...</span>
              </button>
            </div>
            <div style={hintStyle}>
              若已透過 <code>gufo model install qwen3-reranker-0.6b</code> 下載，可直接保留預設託管 ID{' '}
              <code>qwen3-reranker-0.6b</code>。
            </div>
          </div>
        </div>

        <div className="form-grid" style={{ marginBottom: 16 }}>
          <div className="form-group">
            <div className="form-label">
              <span>重排 HTTP 埠號 (Port)</span>
            </div>
            <input
              type="number"
              className="form-input"
              min={1}
              max={65535}
              value={rr.port}
              disabled={isRerankRunning}
              onChange={(e) =>
                updateRr('port', Math.min(65535, Math.max(1, parseInt(e.target.value || '12226', 10))))
              }
            />
            {portConflict ? (
              <div style={{ fontSize: 11.5, color: '#fb7185', marginTop: 2 }}>{portConflict}</div>
            ) : (
              <div style={hintStyle}>
                預設 12226；須與主引擎 ({form.port})、生圖副引擎 ({imagePort}) 及 HTTPS ({form.https_port}) 不同。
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
              value={rr.served_model_name}
              disabled={isRerankRunning}
              onChange={(e) => updateRr('served_model_name', e.target.value)}
            />
            <div style={hintStyle}>API 請求中的 model 欄位識別名稱（預設 Qwen3-Reranker-0.6B）。</div>
          </div>
        </div>

        <div className="form-grid single-col" style={{ gap: 12 }}>
          <label style={checkboxLabelStyle}>
            <input
              type="checkbox"
              checked={rr.auto_start}
              disabled={isRerankRunning}
              onChange={(e) => updateRr('auto_start', e.target.checked)}
            />
            <span>開啟 Gufo Studio 時自動同時啟動重排副引擎</span>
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
              value={rr.extra_args}
              disabled={isRerankRunning}
              onChange={(e) => updateRr('extra_args', e.target.value)}
            />
          </div>

          <div className="form-group">
            <div className="form-label">
              <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <Wand2 size={13} color="#34d399" />
                <span>重排副引擎啟動指令預覽</span>
              </span>
            </div>
            <div className="cli-preview-box">{buildRerankSidecarCliPreview(form)}</div>
          </div>
        </div>

        <div style={{ marginTop: 20, display: 'flex', justifyContent: 'flex-end', gap: 12 }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={isRerankRunning || !!portConflict}
            onClick={() => onSave({ ...form, rerank_server: rr })}
          >
            <Save size={14} />
            <span>{savedSuccess ? '已儲存！' : '儲存重排副引擎設定'}</span>
          </button>
        </div>
      </div>

      {/* 即時重排測試工作台 */}
      <div className="config-card">
        <div className="card-title">
          <Search size={18} color="#38bdf8" />
          <span>即時重排測試工作台 (Rerank Playground)</span>
        </div>
        <div className="card-subtitle">
          直接對運行中的重排副引擎（<code>{rerankStatus.state === 'running' ? rerankStatus.endpoint : `http://127.0.0.1:${rr.port}/v1`}</code>）發送{' '}
          <code>POST /v1/rerank</code> 請求，檢視各候選片段的相關度分數排序。
        </div>

        <form onSubmit={handleRunPlayground} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="form-group">
            <label className="form-label">查詢問題 (Query)</label>
            <input
              type="text"
              className="form-input"
              style={{ fontFamily: 'var(--font-sans)' }}
              value={pgQuery}
              onChange={(e) => setPgQuery(e.target.value)}
              placeholder="輸入要評分的查詢問題..."
            />
          </div>

          <div className="form-group">
            <label className="form-label">候選文件清單 (Documents，每行一筆)</label>
            <textarea
              className="form-input"
              rows={5}
              style={{ resize: 'vertical', fontFamily: 'var(--font-sans)', fontSize: 12.5 }}
              value={pgDocsText}
              onChange={(e) => setPgDocsText(e.target.value)}
              placeholder="每行輸入一段候選文字..."
            />
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <span style={{ fontSize: 12, color: '#94a3b8' }}>
              目前副引擎狀態：
              <strong style={{ color: rerankStatus.state === 'running' ? '#34d399' : '#fbbf24' }}>
                {rerankStatus.state === 'running' ? `運行中 (Port ${rerankStatus.port})` : '尚未啟動（或已有外部服務）'}
              </strong>
            </span>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={pgLoading || !pgQuery.trim() || !pgDocsText.trim()}
            >
              {pgLoading ? <Loader2 size={14} className="spin-icon" /> : <ArrowUpDown size={14} />}
              <span>{pgLoading ? '重排評分中...' : '執行重排測試'}</span>
            </button>
          </div>
        </form>

        {pgError && (
          <div className="rag-banner error" style={{ marginTop: 14 }}>
            <AlertCircle size={15} />
            <span>{pgError}</span>
          </div>
        )}

        {pgResult && (
          <div style={{ marginTop: 14 }}>
            <div className="rag-stats-bar" style={{ marginBottom: 10 }}>
              <span>模型：{pgResult.model}</span>
              <span>筆數：{pgResult.results.length}</span>
              <span>耗時：{pgResult.latency_ms} ms</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {pgResult.results.map((item, rank) => {
                const pct = Math.max(0, Math.min(100, item.relevance_score * 100));
                return (
                  <div
                    key={`${item.index}-${rank}`}
                    style={{
                      background: 'var(--bg-primary)',
                      border: '1px solid var(--border-color)',
                      borderRadius: 8,
                      padding: '10px 12px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        marginBottom: 6,
                        gap: 8,
                      }}
                    >
                      <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>
                        #{rank + 1}（原文第 {item.index + 1} 行）
                      </span>
                      <span className="cache-badge ram">
                        相關度 {pct.toFixed(2)}% ({item.relevance_score.toFixed(4)})
                      </span>
                    </div>
                    <div
                      style={{
                        height: 4,
                        background: 'rgba(148, 163, 184, 0.15)',
                        borderRadius: 999,
                        overflow: 'hidden',
                        marginBottom: 8,
                      }}
                    >
                      <div
                        style={{
                          width: `${pct}%`,
                          height: '100%',
                          background: pct >= 50 ? '#10b981' : pct >= 20 ? '#38bdf8' : '#64748b',
                        }}
                      />
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                      {item.text}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </>
  );
};
