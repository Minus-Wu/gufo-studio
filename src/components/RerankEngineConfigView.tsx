import React, { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { AlertCircle, ArrowUpDown, Loader2, Search } from 'lucide-react';
import type { EnginePageProps } from '../engines/enginePage';
import { useEngineSettings } from '../engines/useEngineSettings';
import { RagConfig, RerankDocumentsResult, RerankServerConfig } from '../types';
import { formatMs } from '../utils/chatHelpers';
import { useT } from '../utils/useI18n';
import { ApplyToRagButton } from './engine/ApplyToRagButton';
import { EngineSaveBar } from './engine/EngineSaveBar';
import { EngineSettingsCard } from './engine/EngineSettingsCard';

interface RerankEngineConfigViewProps extends EnginePageProps {
  ragConfig: RagConfig;
  onApplyToRag: (rerankCfg: RerankServerConfig) => Promise<void>;
}

const DEFAULT_PLAYGROUND_DOCS = [
  'Qwen3-Reranker-0.6B 是針對多語言與中英文語意精排優化的交叉編碼器，支援 /v1/rerank 端點。',
  'AMD Strix Halo (Ryzen AI MAX+ 395) 具備最高 96GB UMA 統一記憶體，可同時常駐對話與重排模型。',
  '今天台北的天氣晴朗微風，適合午後到河濱公園散步。',
].join('\n');

export const RerankEngineConfigView: React.FC<RerankEngineConfigViewProps> = ({
  ragConfig,
  onApplyToRag,
  ...page
}) => {
  const { t } = useT();
  const { server: rr, status } = useEngineSettings('rerank', page);

  // Rerank Playground 狀態
  const [pgQuery, setPgQuery] = useState('AMD Strix Halo 的記憶體特性是什麼？');
  const [pgDocsText, setPgDocsText] = useState(DEFAULT_PLAYGROUND_DOCS);
  const [pgLoading, setPgLoading] = useState(false);
  const [pgError, setPgError] = useState<string | null>(null);
  const [pgResult, setPgResult] = useState<RerankDocumentsResult | null>(null);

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
        status.state === 'running'
          ? status.endpoint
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

  const linkedToRag =
    ragConfig.rerank_enabled &&
    ragConfig.rerank_endpoint.includes(`:${rr.port}`) &&
    ragConfig.rerank_model === rr.served_model_name;

  return (
    <>
      <EngineSettingsCard
        role="rerank"
        page={page}
        icon={ArrowUpDown}
        description={t('engineDesc.rerank')}
        actions={<ApplyToRagButton linked={linkedToRag} onApply={() => onApplyToRag(rr)} />}
      />

      {/* 即時重排測試工作台 */}
      <div className="config-card">
        <div className="card-title">
          <Search size={18} color="var(--text-sky)" />
          <span>即時重排測試工作台 (Rerank Playground)</span>
        </div>
        <div className="card-subtitle">
          直接對運行中的重排引擎（<code>{status.state === 'running' ? status.endpoint : `http://127.0.0.1:${rr.port}/v1`}</code>）發送{' '}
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
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              目前引擎狀態：
              <strong style={{ color: status.state === 'running' ? 'var(--text-green)' : 'var(--text-amber)' }}>
                {status.state === 'running' ? `運行中 (Port ${status.port})` : '尚未啟動（或已有外部服務）'}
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
              <span>耗時：{formatMs(pgResult.latency_ms)}</span>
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
                          background: pct >= 50 ? 'var(--accent-emerald)' : pct >= 20 ? 'var(--accent-cyan)' : 'var(--text-muted)',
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

      <EngineSaveBar tab="rerank_engine" page={page} />
    </>
  );
};
