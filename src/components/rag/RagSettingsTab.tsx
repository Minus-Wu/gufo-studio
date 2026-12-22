import React from 'react';
import {
  ArrowUpDown,
  Eye,
  EyeOff,
  FileText,
  Layers,
  Loader2,
  Save,
  Sparkles,
  Zap,
} from 'lucide-react';
import { EmbeddingServerStatus, RagConfig, RerankServerStatus } from '../../types';
import { DEFAULT_RAG_PROMPT_TEMPLATE } from '../../utils/modelHelpers';

interface RagSettingsTabProps {
  cfgForm: RagConfig;
  setCfgForm: React.Dispatch<React.SetStateAction<RagConfig>>;
  showEmbedKey: boolean;
  onToggleShowEmbedKey: () => void;
  testingEmbed: boolean;
  embedTestResult: { ok: boolean; message: string } | null;
  onTestEmbedding: () => void;
  showRerankKey: boolean;
  onToggleShowRerankKey: () => void;
  testingRerank: boolean;
  rerankTestResult: { ok: boolean; message: string } | null;
  onTestRerank: () => void;
  rerankStatus?: RerankServerStatus;
  onApplyLocalRerank: () => void;
  onOpenRerankConfig?: () => void;
  embeddingStatus?: EmbeddingServerStatus;
  onApplyLocalEmbedding: () => void;
  onOpenEmbeddingConfig?: () => void;
  savingCfg: boolean;
  savedCfgOk: boolean;
  onSubmit: (e: React.FormEvent) => void;
}

export const RagSettingsTab: React.FC<RagSettingsTabProps> = ({
  cfgForm,
  setCfgForm,
  showEmbedKey,
  onToggleShowEmbedKey,
  testingEmbed,
  embedTestResult,
  onTestEmbedding,
  showRerankKey,
  onToggleShowRerankKey,
  testingRerank,
  rerankTestResult,
  onTestRerank,
  rerankStatus,
  onApplyLocalRerank,
  onOpenRerankConfig,
  embeddingStatus,
  onApplyLocalEmbedding,
  onOpenEmbeddingConfig,
  savingCfg,
  savedCfgOk,
  onSubmit,
}) => (
  <form onSubmit={onSubmit}>
    <div className="config-card">
      <div className="card-title">
        <Layers size={18} color="var(--text-sky)" />
        <span>文本切片與召回參數</span>
      </div>
      <div className="card-subtitle">
        調整文件匯入時的切片長度、重疊字元數，以及對話時注入模型的參考片段上限。
      </div>

      <div className="form-grid">
        <div className="form-group">
          <label className="form-label">切片長度 (Chunk Size / 字元)</label>
          <input
            type="number"
            className="form-input"
            min={150}
            max={8000}
            value={cfgForm.chunk_size}
            onChange={(e) =>
              setCfgForm((p) => ({ ...p, chunk_size: Number(e.target.value) || 800 }))
            }
          />
          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            建議 600–1200 字元，會自動優先於段落與句末邊界切割
          </span>
        </div>

        <div className="form-group">
          <label className="form-label">重疊長度 (Chunk Overlap / 字元)</label>
          <input
            type="number"
            className="form-input"
            min={0}
            max={4000}
            value={cfgForm.chunk_overlap}
            onChange={(e) =>
              setCfgForm((p) => ({ ...p, chunk_overlap: Number(e.target.value) || 0 }))
            }
          />
          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            相鄰切片保留的重疊字元數，避免語意被切斷（上限為切片長度一半）
          </span>
        </div>

        <div className="form-group">
          <label className="form-label">預設召回筆數 (Top-K)</label>
          <input
            type="number"
            className="form-input"
            min={1}
            max={30}
            value={cfgForm.top_k}
            onChange={(e) =>
              setCfgForm((p) => ({ ...p, top_k: Number(e.target.value) || 5 }))
            }
          />
          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            每次對話最多從知識庫檢索並注入的相關切片數
          </span>
        </div>

        <div className="form-group">
          <label className="form-label">最低分數門檻 (Min Score: 0.0–1.0)</label>
          <input
            type="number"
            step="0.05"
            className="form-input"
            min={0}
            max={1}
            value={cfgForm.min_score}
            onChange={(e) =>
              setCfgForm((p) => ({ ...p, min_score: parseFloat(e.target.value) || 0 }))
            }
          />
          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            低於此綜合分數的切片將被過濾，避免無關雜訊干擾回答
          </span>
        </div>
      </div>
    </div>

    <div className="config-card">
      <div className="card-title" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Sparkles size={18} color="var(--text-purple)" />
          <span>向量 Embedding 與混合檢索（選填）</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {embeddingStatus && (
            <span
              className={`cache-badge ${embeddingStatus.state === 'running' ? 'ram' : 'miss'}`}
              style={{ fontSize: 11.5 }}
            >
              本機嵌入引擎：
              {embeddingStatus.state === 'running'
                ? `運行中 (Port ${embeddingStatus.port})`
                : '未啟動'}
            </span>
          )}
          <button
            type="button"
            className="btn btn-secondary"
            style={{ fontSize: 12, padding: '4px 10px' }}
            onClick={onApplyLocalEmbedding}
          >
            <Sparkles size={12} color="var(--text-purple)" />
            <span>套用本機 Embedding</span>
          </button>
          {onOpenEmbeddingConfig && (
            <button
              type="button"
              className="btn btn-secondary"
              style={{ fontSize: 12, padding: '4px 10px' }}
              onClick={onOpenEmbeddingConfig}
            >
              <span>開啟嵌入引擎設定 →</span>
            </button>
          )}
        </div>
      </div>
      <div className="card-subtitle">
        未啟用時會使用純本地 BM25（支援中文 unigram/bigram 與英文關鍵字）；若另有啟動 Gufo /
        Ollama 等 OpenAI 相容 <code>/v1/embeddings</code> 服務，可開啟此項目升級為語意＋關鍵字混合檢索。
      </div>

      <div style={{ marginBottom: 16 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={cfgForm.embedding_enabled}
            onChange={(e) =>
              setCfgForm((p) => ({ ...p, embedding_enabled: e.target.checked }))
            }
          />
          <span style={{ fontWeight: 500 }}>啟用向量 Embedding 混合檢索</span>
        </label>
      </div>

      <div className="form-grid">
        <div className="form-group">
          <label className="form-label">Embedding API 端點</label>
          <input
            type="text"
            className="form-input"
            placeholder="http://127.0.0.1:12224/v1"
            value={cfgForm.embedding_endpoint}
            disabled={!cfgForm.embedding_enabled}
            onChange={(e) =>
              setCfgForm((p) => ({ ...p, embedding_endpoint: e.target.value }))
            }
          />
          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            自動正規化為 <code>/v1/embeddings</code>
          </span>
        </div>

        <div className="form-group">
          <label className="form-label">Embedding 模型名稱</label>
          <input
            type="text"
            className="form-input"
            placeholder="例如：embeddinggemma / bge-m3 / nomic-embed-text"
            value={cfgForm.embedding_model}
            disabled={!cfgForm.embedding_enabled}
            onChange={(e) =>
              setCfgForm((p) => ({ ...p, embedding_model: e.target.value }))
            }
          />
        </div>

        <div className="form-group">
          <label className="form-label">API Key (選填)</label>
          <div className="path-input-group">
            <input
              type={showEmbedKey ? 'text' : 'password'}
              className="form-input"
              placeholder="若無驗證可留空"
              value={cfgForm.embedding_api_key}
              disabled={!cfgForm.embedding_enabled}
              onChange={(e) =>
                setCfgForm((p) => ({ ...p, embedding_api_key: e.target.value }))
              }
            />
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onToggleShowEmbedKey}
              title={showEmbedKey ? '隱藏' : '顯示'}
            >
              {showEmbedKey ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
        </div>

        <div className="form-group">
          <label className="form-label">
            <span>混合權重 (Hybrid Alpha)</span>
            <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-sky)' }}>
              向量 {Math.round(cfgForm.hybrid_alpha * 100)}% / BM25{' '}
              {Math.round((1 - cfgForm.hybrid_alpha) * 100)}%
            </span>
          </label>
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={cfgForm.hybrid_alpha}
            disabled={!cfgForm.embedding_enabled}
            onChange={(e) =>
              setCfgForm((p) => ({ ...p, hybrid_alpha: parseFloat(e.target.value) }))
            }
          />
          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            0% 為純 BM25 關鍵字，100% 為純向量語意相似度（建議 60%）
          </span>
        </div>
      </div>

      {cfgForm.embedding_enabled && (
        <div style={{ marginTop: 14, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={testingEmbed}
            onClick={onTestEmbedding}
          >
            {testingEmbed ? <Loader2 size={14} className="spin-icon" /> : <Zap size={14} />}
            <span>測試 Embedding 連線</span>
          </button>
          {embedTestResult && (
            <span
              style={{
                fontSize: 12.5,
                color: embedTestResult.ok ? 'var(--text-green)' : 'var(--text-rose)',
              }}
            >
              {embedTestResult.message}
            </span>
          )}
        </div>
      )}
    </div>

    <div className="config-card">
      <div className="card-title" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ArrowUpDown size={18} color="var(--text-green)" />
          <span>Reranker 語意精排重排序（Qwen3-Reranker-0.6B）</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {rerankStatus && (
            <span
              className={`cache-badge ${rerankStatus.state === 'running' ? 'ram' : 'miss'}`}
              style={{ fontSize: 11.5 }}
            >
              本機重排引擎：{rerankStatus.state === 'running' ? `運行中 (Port ${rerankStatus.port})` : '未啟動'}
            </span>
          )}
          <button
            type="button"
            className="btn btn-secondary"
            style={{ fontSize: 12, padding: '4px 10px' }}
            onClick={onApplyLocalRerank}
          >
            <Sparkles size={12} color="var(--text-green)" />
            <span>套用本機重排引擎</span>
          </button>
          {onOpenRerankConfig && (
            <button
              type="button"
              className="btn btn-secondary"
              style={{ fontSize: 12, padding: '4px 10px' }}
              onClick={onOpenRerankConfig}
            >
              <span>前往重排引擎設定 →</span>
            </button>
          )}
        </div>
      </div>
      <div className="card-subtitle">
        採用兩階段檢索（Two-Stage Retrieval）：第一階段先以 BM25 / 向量混合檢索粗召回候選切片，第二階段呼叫{' '}
        <code>/v1/rerank</code>（如 Gufo 內建 <code>Qwen3-Reranker-0.6B</code>）以交叉編碼器精準評分並重新排序。若重排服務暫時離線會自動降級回第一階段結果。
      </div>

      <div style={{ marginBottom: 16 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={cfgForm.rerank_enabled}
            onChange={(e) =>
              setCfgForm((p) => ({ ...p, rerank_enabled: e.target.checked }))
            }
          />
          <span style={{ fontWeight: 500 }}>啟用 Reranker 第二階段語意精排</span>
        </label>
      </div>

      <div className="form-grid">
        <div className="form-group">
          <label className="form-label">Rerank API 端點</label>
          <input
            type="text"
            className="form-input"
            placeholder="http://127.0.0.1:12226/v1"
            value={cfgForm.rerank_endpoint}
            disabled={!cfgForm.rerank_enabled}
            onChange={(e) =>
              setCfgForm((p) => ({ ...p, rerank_endpoint: e.target.value }))
            }
          />
          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            自動正規化為 <code>/v1/rerank</code>（可填本機引擎或 HTTPS 代理位址）
          </span>
        </div>

        <div className="form-group">
          <label className="form-label">Rerank 模型名稱</label>
          <input
            type="text"
            className="form-input"
            placeholder="Qwen3-Reranker-0.6B"
            value={cfgForm.rerank_model}
            disabled={!cfgForm.rerank_enabled}
            onChange={(e) =>
              setCfgForm((p) => ({ ...p, rerank_model: e.target.value }))
            }
          />
        </div>

        <div className="form-group">
          <label className="form-label">API Key (選填)</label>
          <div className="path-input-group">
            <input
              type={showRerankKey ? 'text' : 'password'}
              className="form-input"
              placeholder="直連本機引擎可留空"
              value={cfgForm.rerank_api_key}
              disabled={!cfgForm.rerank_enabled}
              onChange={(e) =>
                setCfgForm((p) => ({ ...p, rerank_api_key: e.target.value }))
              }
            />
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onToggleShowRerankKey}
              title={showRerankKey ? '隱藏' : '顯示'}
            >
              {showRerankKey ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
        </div>

        <div className="form-group">
          <label className="form-label">第一階段粗召回候選數 (Candidate K: 5–100)</label>
          <input
            type="number"
            className="form-input"
            min={5}
            max={100}
            value={cfgForm.rerank_candidate_k}
            disabled={!cfgForm.rerank_enabled}
            onChange={(e) =>
              setCfgForm((p) => ({
                ...p,
                rerank_candidate_k: Math.min(100, Math.max(5, Number(e.target.value) || 20)),
              }))
            }
          />
          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            送給 Reranker 評分的最大候選切片數量（建議 15–30）
          </span>
        </div>

        <div className="form-group">
          <label className="form-label">重排最低分數門檻 (Rerank Min Score: 0.0–1.0)</label>
          <input
            type="number"
            step="0.05"
            className="form-input"
            min={0}
            max={1}
            value={cfgForm.rerank_min_score}
            disabled={!cfgForm.rerank_enabled}
            onChange={(e) =>
              setCfgForm((p) => ({
                ...p,
                rerank_min_score: Math.min(1, Math.max(0, parseFloat(e.target.value) || 0)),
              }))
            }
          />
          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            過濾低於此相關度分數的片段（Qwen3-Reranker 預設建議 0.1）
          </span>
        </div>
      </div>

      {cfgForm.rerank_enabled && (
        <div style={{ marginTop: 14, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={testingRerank}
            onClick={onTestRerank}
          >
            {testingRerank ? <Loader2 size={14} className="spin-icon" /> : <Zap size={14} />}
            <span>測試 Rerank 連線</span>
          </button>
          {rerankTestResult && (
            <span
              style={{
                fontSize: 12.5,
                color: rerankTestResult.ok ? 'var(--text-green)' : 'var(--text-rose)',
              }}
            >
              {rerankTestResult.message}
            </span>
          )}
        </div>
      )}
    </div>

    <div className="config-card">
      <div className="card-title">
        <FileText size={18} color="var(--text-green)" />
        <span>RAG 提示詞模板</span>
      </div>
      <div className="card-subtitle">
        請保留 <code>{'{{context}}'}</code> 佔位符，系統會於對話送出前自動填入檢索到的參考片段。
      </div>
      <div className="form-group">
        <textarea
          className="form-input"
          rows={5}
          style={{ resize: 'vertical', fontFamily: 'var(--font-sans)' }}
          value={cfgForm.system_prompt_template}
          onChange={(e) =>
            setCfgForm((p) => ({ ...p, system_prompt_template: e.target.value }))
          }
        />
      </div>

      <div
        style={{
          marginTop: 14,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
        }}
      >
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() =>
            setCfgForm((p) => ({ ...p, system_prompt_template: DEFAULT_RAG_PROMPT_TEMPLATE }))
          }
        >
          還原預設模板
        </button>

        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          {savedCfgOk && (
            <span style={{ color: 'var(--text-green)', fontSize: 13 }}>✅ 設定已儲存</span>
          )}
          <button type="submit" className="btn btn-primary" disabled={savingCfg}>
            <Save size={14} />
            <span>{savingCfg ? '儲存中...' : '儲存 RAG 設定'}</span>
          </button>
        </div>
      </div>
    </div>
  </form>
);
