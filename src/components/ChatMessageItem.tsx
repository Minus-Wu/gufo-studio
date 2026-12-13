import React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertCircle,
  BookOpen,
  Brain,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  ExternalLink,
  Globe,
  Loader2,
  Zap,
} from 'lucide-react';
import { ChatMessage, ChatMetrics } from '../types';
import { describeCacheMissReason, formatCacheSourceLabel } from '../utils/metricsFormat';
import { formatWebProviderLabel, openSafeExternalUrl } from '../utils/webSearchHelpers';
import { round1 } from '../utils/chatHelpers';

interface ChatMessageItemProps {
  msg: ChatMessage;
  isCopied: boolean;
  isWebExpanded: boolean;
  isRagExpanded: boolean;
  speculativeLabel: string;
  onCopy: (id: string, text: string) => void;
  onToggleWebCitations: (id: string) => void;
  onToggleRagCitations: (id: string) => void;
}

const renderMetrics = (m: ChatMetrics, speculativeLabel: string) => {
  const items: React.ReactNode[] = [];
  if (m.tokensPerSec !== undefined) {
    items.push(
      <span
        key="tps"
        style={{ display: 'flex', alignContent: 'center', gap: 3 }}
        title={
          m.approximate
            ? '串流中前端估算 (以 SSE chunk 數計，非精確 token 數)'
            : '伺服器量測的解碼速度 (decode tok/s)'
        }
      >
        <Zap size={11} color="#06b6d4" />
        {m.approximate ? '≈' : ''}
        {m.tokensPerSec} tok/s
      </span>
    );
  }
  if (m.ttftMs !== undefined) {
    items.push(
      <span key="ttft" style={{ display: 'flex', alignContent: 'center', gap: 3 }}>
        <Clock size={11} color="#f59e0b" />
        首字延遲 {Math.round(m.ttftMs)}ms
      </span>
    );
  }
  if (!m.approximate) {
    if (m.prefillTokens === 0 && (m.cachedTokens ?? 0) > 0) {
      items.push(
        <span key="prefill" title="100% 命中快取，無須重新 Prefill">
          Prefill 0 tok (快取跳過)
        </span>
      );
    } else if (m.prefillTps !== undefined) {
      items.push(
        <span
          key="prefill"
          title={
            m.prefillMs !== undefined
              ? `實際 prefill ${m.prefillTokens ?? '?'} tokens，耗時 ${round1(m.prefillMs)}ms`
              : `實際 prefill ${m.prefillTokens ?? '?'} tokens`
          }
        >
          Prefill {m.prefillTps} tok/s ({m.prefillTokens ?? '?'} tok)
        </span>
      );
    }
  }
  if (m.completionTokens !== undefined) {
    items.push(
      <span key="tokens">
        {m.approximate
          ? `≈ ${m.completionTokens} chunks`
          : `${m.promptTokens !== undefined ? `輸入 ${m.promptTokens} / ` : ''}輸出 ${m.completionTokens} tokens`}
      </span>
    );
  }
  if (!m.approximate && m.cachedTokens && m.cachedTokens > 0) {
    const sourceLabel = formatCacheSourceLabel(m.cacheSource);
    const hitSuffix =
      m.cacheHitPct !== undefined ? ` (${m.cacheHitPct}% · ${sourceLabel})` : ` (${sourceLabel})`;
    items.push(
      <span
        key="cache"
        title={
          m.cacheRestoreMs !== undefined
            ? `快取來源：${sourceLabel}，還原耗時 ${round1(m.cacheRestoreMs)}ms`
            : undefined
        }
      >
        快取命中 {m.cachedTokens}
        {m.promptTokens !== undefined ? `/${m.promptTokens}` : ''}
        {hitSuffix}
      </span>
    );
  } else if (!m.approximate && m.cachedTokens === 0 && m.cacheMissReason) {
    items.push(
      <span
        key="cache"
        title={describeCacheMissReason(
          m.cacheMissReason,
          m.commonPrefixTokens,
          m.nearestCheckpointTokens
        )}
      >
        {m.commonPrefixTokens !== undefined && m.commonPrefixTokens > 0
          ? `快取未命中 (共同前綴 ${m.commonPrefixTokens} tok)`
          : '快取未命中'}
      </span>
    );
  }
  if (!m.approximate && m.draftTokens && m.draftAccepted !== undefined) {
    items.push(
      <span
        key="mtp"
        title={
          `${speculativeLabel} 草稿接受 ${m.draftAccepted}/${m.draftTokens}` +
          (m.lookupTokens && m.lookupTokens > 0
            ? `\nPrompt Lookup 接受 ${m.lookupAccepted ?? 0}/${m.lookupTokens}`
            : '')
        }
      >
        {speculativeLabel} 接受率 {Math.round((m.draftAccepted / m.draftTokens) * 100)}%
      </span>
    );
  }
  return items.length > 0 ? <div className="message-metrics">{items}</div> : null;
};

export const ChatMessageItem: React.FC<ChatMessageItemProps> = ({
  msg,
  isCopied,
  isWebExpanded,
  isRagExpanded,
  speculativeLabel,
  onCopy,
  onToggleWebCitations,
  onToggleRagCitations,
}) => (
  <div className="message-row">
    <div className={`message-avatar ${msg.role}`}>
      {msg.role === 'user' ? '👤' : '🦉'}
    </div>
    <div className="message-content-wrapper">
      <div className="message-header">
        <span>{msg.role === 'user' ? '使用者' : 'Gufo AI'}</span>
        <span>{new Date(msg.timestamp).toLocaleTimeString()}</span>
        <button
          className="btn-icon"
          style={{ background: 'transparent', border: 'none', cursor: 'pointer' }}
          onClick={() => onCopy(msg.id, msg.content)}
          title="複製內容"
        >
          {isCopied ? (
            <Check size={12} color="#10b981" />
          ) : (
            <Copy size={12} color="#64748b" />
          )}
        </button>
      </div>

      <div className={`message-bubble ${msg.role === 'user' ? 'user-bubble' : ''}`}>
        {/* 檢索 / 搜尋進行中狀態提示 */}
        {msg.statusNote && !msg.content && !msg.reasoning && (
          <div className="chat-status-note">
            <Loader2 size={14} className="spin-icon" />
            <span>{msg.statusNote}</span>
          </div>
        )}

        {/* WebSearch 網路來源折疊區塊 */}
        {(msg.webHits?.length || msg.webWarning) && (
          <div className="web-citation-box">
            <button
              type="button"
              className="web-citation-toggle"
              onClick={() => onToggleWebCitations(msg.id)}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Globe size={13} color="#34d399" />
                <span>
                  {msg.webHits && msg.webHits.length > 0
                    ? `已搜尋 ${msg.webHits.length} 筆網路來源${
                        msg.webProviderUsed
                          ? ` · ${formatWebProviderLabel(msg.webProviderUsed)}`
                          : ''
                      }${msg.webElapsedMs !== undefined ? ` (${msg.webElapsedMs}ms)` : ''}`
                    : '網路搜尋提示'}
                </span>
              </div>
              {isWebExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>

            {msg.webWarning && (
              <div className="rag-citation-warn">
                <AlertCircle size={12} />
                <span>{msg.webWarning}</span>
              </div>
            )}

            {isWebExpanded && msg.webHits && (
              <div className="rag-citation-list">
                {msg.webHits.map((hit, idx) => (
                  <div key={`${hit.url}-${idx}`} className="rag-citation-item">
                    <div className="rag-citation-item-head">
                      <button
                        type="button"
                        className="web-hit-link"
                        onClick={() => openSafeExternalUrl(hit.url)}
                        title={hit.url}
                      >
                        <span>
                          [W{idx + 1}] {hit.title}
                        </span>
                        <ExternalLink size={11} />
                      </button>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                        {hit.domain && <span className="rag-type-badge">{hit.domain}</span>}
                        {hit.fetched_content && (
                          <span className="rag-citation-score">已擷取正文</span>
                        )}
                      </div>
                    </div>
                    <div className="rag-citation-snippet">
                      {hit.fetched_content || hit.snippet}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* RAG 檢索來源折疊區塊 */}
        {(msg.ragHits?.length || msg.ragWarning) && (
          <div className="rag-citation-box">
            <button
              type="button"
              className="rag-citation-toggle"
              onClick={() => onToggleRagCitations(msg.id)}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <BookOpen size={13} color="#38bdf8" />
                <span>
                  {msg.ragHits && msg.ragHits.length > 0
                    ? `已引用 ${msg.ragHits.length} 筆知識庫片段${
                        msg.ragElapsedMs !== undefined ? ` (${msg.ragElapsedMs}ms)` : ''
                      }`
                    : '知識庫檢索提示'}
                </span>
              </div>
              {isRagExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>

            {msg.ragWarning && (
              <div className="rag-citation-warn">
                <AlertCircle size={12} />
                <span>{msg.ragWarning}</span>
              </div>
            )}

            {isRagExpanded && msg.ragHits && (
              <div className="rag-citation-list">
                {msg.ragHits.map((hit, idx) => (
                  <div key={hit.chunk_id} className="rag-citation-item">
                    <div className="rag-citation-item-head">
                      <span>
                        [{idx + 1}] {hit.doc_name} · {hit.kb_name} (#{hit.chunk_index + 1})
                      </span>
                      <span className="rag-citation-score">
                        {hit.match_mode.includes('hybrid') ? '混合' : 'BM25'}
                        {hit.match_mode.includes('rerank') ? '+重排' : ''}{' '}
                        {(hit.score * 100).toFixed(0)}%
                      </span>
                    </div>
                    <div className="rag-citation-snippet">{hit.content}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 思考鏈展開區 */}
        {msg.reasoning && (
          <div className="reasoning-box">
            <div className="reasoning-title">
              <Brain size={13} />
              <span>思考推導過程</span>
            </div>
            <div style={{ whiteSpace: 'pre-wrap', fontFamily: 'var(--font-mono)' }}>
              {msg.reasoning}
            </div>
          </div>
        )}

        {/* 圖片展示 */}
        {msg.images && msg.images.length > 0 && (
          <div className="image-preview-strip" style={{ marginBottom: 10 }}>
            {msg.images.map((img, idx) => (
              <div key={idx} className="image-preview-card" style={{ width: 120, height: 120 }}>
                <img src={img.url} alt={`上傳圖片 ${idx + 1}`} />
              </div>
            ))}
          </div>
        )}

        {/* 文字 Markdown 內容 */}
        <div className="markdown-body">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{msg.content}</ReactMarkdown>
        </div>

        {/* 生成速率指標 */}
        {msg.metrics && renderMetrics(msg.metrics, speculativeLabel)}
      </div>
    </div>
  </div>
);
