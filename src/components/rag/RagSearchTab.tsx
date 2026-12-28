import React from 'react';
import { AlertCircle, BookOpen, Loader2, Search } from 'lucide-react';
import { KnowledgeBaseSummary, RagSearchResponse } from '../../types';
import { formatMs } from '../../utils/chatHelpers';

interface RagSearchTabProps {
  kbList: KnowledgeBaseSummary[];
  testKbIds: string[];
  onToggleTestKb: (id: string) => void;
  testQuery: string;
  onChangeTestQuery: (query: string) => void;
  searching: boolean;
  searchResult: RagSearchResponse | null;
  onRunSearch: (e?: React.FormEvent) => void;
}

export const RagSearchTab: React.FC<RagSearchTabProps> = ({
  kbList,
  testKbIds,
  onToggleTestKb,
  testQuery,
  onChangeTestQuery,
  searching,
  searchResult,
  onRunSearch,
}) => (
  <div className="config-card">
    <div className="card-title">
      <Search size={18} color="var(--text-sky)" />
      <span>RAG 檢索測試工作台</span>
    </div>
    <div className="card-subtitle">
      直接測試查詢語句在知識庫中的切片召回效果，檢視 BM25 與向量語意分數分佈。
    </div>

    {kbList.length === 0 ? (
      <div className="rag-empty-docs">請先在「知識庫管理」建立知識庫並匯入文件。</div>
    ) : (
      <>
        <div style={{ marginBottom: 14 }}>
          <div className="form-label" style={{ marginBottom: 6 }}>
            選擇要檢索的知識庫
          </div>
          <div className="rag-kb-pills">
            {kbList.map((kb) => {
              const checked = testKbIds.includes(kb.id);
              return (
                <button
                  key={kb.id}
                  type="button"
                  className={`toggle-btn ${checked ? 'active' : ''}`}
                  onClick={() => onToggleTestKb(kb.id)}
                >
                  <BookOpen size={12} />
                  <span>
                    {kb.name} ({kb.chunk_count})
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <form onSubmit={onRunSearch} className="path-input-group" style={{ marginBottom: 16 }}>
          <input
            type="text"
            className="form-input"
            style={{ fontFamily: 'var(--font-sans)' }}
            placeholder="輸入測試問題或關鍵字，例如：如何啟用 HTTPS 自簽憑證？"
            value={testQuery}
            onChange={(e) => onChangeTestQuery(e.target.value)}
          />
          <button
            type="submit"
            className="btn btn-primary"
            disabled={searching || !testQuery.trim() || testKbIds.length === 0}
          >
            {searching ? <Loader2 size={14} className="spin-icon" /> : <Search size={14} />}
            <span>執行檢索</span>
          </button>
        </form>

        {searchResult && (
          <div>
            <div className="rag-stats-bar" style={{ marginBottom: 12 }}>
              <span>命中：{searchResult.hits.length} 筆</span>
              <span>
                模式：{searchResult.used_embedding ? '混合檢索 (Vector + BM25)' : 'BM25 關鍵字'}
                {searchResult.used_rerank ? ' + 重排 (Rerank)' : ''}
              </span>
              <span>耗時：{formatMs(searchResult.elapsed_ms)}</span>
            </div>

            {searchResult.warning && (
              <div className="rag-banner warning" style={{ marginBottom: 12 }}>
                <AlertCircle size={15} />
                <span>{searchResult.warning}</span>
              </div>
            )}

            {searchResult.hits.length === 0 ? (
              <div className="rag-empty-docs">沒有找到符合門檻的相關切片。</div>
            ) : (
              <div className="rag-hits-list">
                {searchResult.hits.map((hit, idx) => (
                  <div key={hit.chunk_id} className="rag-hit-card">
                    <div className="rag-hit-header">
                      <span className="rag-hit-title">
                        [{idx + 1}] {hit.doc_name} · {hit.kb_name} (#{hit.chunk_index + 1})
                      </span>
                      <div className="rag-hit-scores">
                        <span className="cache-badge ram">
                          {hit.rerank_score !== null && hit.rerank_score !== undefined
                            ? `重排 ${(hit.rerank_score * 100).toFixed(1)}%`
                            : `綜合 ${(hit.score * 100).toFixed(1)}%`}
                        </span>
                        {hit.vector_score !== null && (
                          <span className="cache-badge disk">
                            語意 {(hit.vector_score * 100).toFixed(1)}%
                          </span>
                        )}
                        <span className="rag-type-badge">BM25 {hit.bm25_score.toFixed(2)}</span>
                      </div>
                    </div>
                    <pre className="rag-hit-content">{hit.content}</pre>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </>
    )}
  </div>
);
