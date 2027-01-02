import React, { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  AlertCircle,
  BookOpen,
  Brain,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Download,
  ExternalLink,
  FastForward,
  FileCode,
  FileEdit,
  FileText,
  FolderOpen,
  GitBranch,
  Globe,
  Image as ImageIcon,
  ImagePlus,
  Layers,
  Loader2,
  Pencil,
  RotateCcw,
  Search,
  Send,
  Square,
  Terminal,
  Trash2,
  Volume2,
  Wrench,
  X,
  Zap,
  ZoomIn,
} from 'lucide-react';
import { ChatMessage, ChatMetrics, ToolCallTrace } from '../types';
import { describeCacheMissReason, formatCacheSourceLabel } from '../utils/metricsFormat';
import { formatWebProviderLabel, openSafeExternalUrl } from '../utils/webSearchHelpers';
import { formatDurationSeconds, formatFileSize, formatMs } from '../utils/chatHelpers';
import { extractImageBasename, makeChatImageId } from '../utils/chatImages';
import { CodeToolKind, parseCodeToolTrace } from '../utils/codeToolTrace';
import { CodeDiffView } from './code/CodeDiffView';
import { MarkdownRenderer } from './chat/MarkdownRenderer';
import { useT } from '../utils/useI18n';

interface ChatMessageItemProps {
  msg: ChatMessage;
  isCopied: boolean;
  isWebExpanded: boolean;
  isRagExpanded: boolean;
  isStreaming: boolean;
  liveReasoningMs?: number;
  /** 生成中的回覆可以略過思考時提供。 */
  onSkipThinking?: () => void;
  isSpeaking?: boolean;
  isTtsLoading?: boolean;
  canModify: boolean;
  canRegenerate: boolean;
  canResubmitEdit: boolean;
  speculativeLabel: string;
  onCopy: (id: string, text: string) => void;
  onSpeakToggle?: (id: string, content: string) => void;
  onToggleWebCitations: (id: string) => void;
  onToggleRagCitations: (id: string) => void;
  onEditSave: (id: string, newContent: string, resubmit: boolean) => void;
  onDelete: (id: string) => void;
  onRegenerate: (id: string) => void;
  /** 程式開發工具卡片點擊檔案路徑時，通知工作台開啟右側檢視器。 */
  onOpenWorkspaceFile?: (path: string, line?: number) => void;
  /** 點擊對話內圖片時，通知外層開啟側邊欄圖片檢視器並支援巡覽。 */
  onOpenImage?: (messageId: string, imageIndex: number) => void;
  /** 目前正在側邊欄顯示中的圖片 ID（用來高亮縮圖）。 */
  activeImageId?: string | null;
  /** 將對話內圖片加入專案圖片庫的回呼。 */
  onAddImageToGallery?: (messageId: string, imageIndex: number) => void;
  /** 已加入專案圖片庫的圖片 ID 集合。 */
  savedGalleryImageIds?: ReadonlySet<string>;
  /** 正在儲存進專案圖片庫的圖片 ID 集合。 */
  savingGalleryImageIds?: ReadonlySet<string>;
}

const renderCodeToolIcon = (kind: CodeToolKind) => {
  switch (kind) {
    case 'list_repos':
    case 'git':
      return <GitBranch size={12} color="var(--text-cyan)" />;
    case 'list_files':
      return <FolderOpen size={12} color="var(--text-amber)" />;
    case 'read_file':
      return <FileCode size={12} color="var(--text-sky)" />;
    case 'show_image':
    case 'generate_image':
      return <ImageIcon size={12} color="var(--text-purple)" />;
    case 'search':
      return <Search size={12} color="var(--text-cyan)" />;
    case 'edit_file':
    case 'write_file':
      return <FileEdit size={12} color="var(--text-green)" />;
    case 'run_command':
    case 'run_diagnostics':
      return <Terminal size={12} color="var(--text-amber)" />;
  }
};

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
        <Zap size={11} color="var(--text-cyan)" />
        {m.approximate ? '≈' : ''}
        {m.tokensPerSec} tok/s
      </span>
    );
  }
  if (m.ttftMs !== undefined) {
    items.push(
      <span key="ttft" style={{ display: 'flex', alignContent: 'center', gap: 3 }}>
        <Clock size={11} color="var(--text-amber)" />
        首字延遲 {formatMs(m.ttftMs)}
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
              ? `實際 prefill ${m.prefillTokens ?? '?'} tokens，耗時 ${formatMs(m.prefillMs, 1)}`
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
            ? `快取來源：${sourceLabel}，還原耗時 ${formatMs(m.cacheRestoreMs, 1)}`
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

/** 以 memo 避免輸入文字與串流時重繪所有訊息；傳入的函式必須參考固定。 */
export const ChatMessageItem: React.FC<ChatMessageItemProps> = React.memo(({
  msg,
  isCopied,
  isWebExpanded,
  isRagExpanded,
  isStreaming,
  liveReasoningMs,
  onSkipThinking,
  isSpeaking = false,
  isTtsLoading = false,
  canModify,
  canRegenerate,
  canResubmitEdit,
  speculativeLabel,
  onCopy,
  onSpeakToggle,
  onToggleWebCitations,
  onToggleRagCitations,
  onEditSave,
  onDelete,
  onRegenerate,
  onOpenWorkspaceFile,
  onOpenImage,
  activeImageId,
  onAddImageToGallery,
  savedGalleryImageIds,
  savingGalleryImageIds,
}) => {
  const { t } = useT();
  const [reasoningOverride, setReasoningOverride] = useState<boolean | null>(null);
  const [expandedToolIds, setExpandedToolIds] = useState<Record<string, boolean>>({});
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(msg.content);

  const handleSaveGeneratedImage = async (url: string, name: string | undefined, idx: number) => {
    try {
      const baseName = name ? name.split(/[\\/]/).pop() : undefined;
      await invoke('save_base64_image', {
        defaultFilename: baseName || `gufo-chat-${msg.timestamp}-${idx + 1}.png`,
        base64Data: url,
      });
    } catch (err) {
      console.error('儲存圖片失敗:', err);
    }
  };

  const toggleToolTrace = (traceId: string) => {
    setExpandedToolIds((prev) => ({ ...prev, [traceId]: !prev[traceId] }));
  };

  const renderToolStatusLabel = (status: ToolCallTrace['status']) => {
    switch (status) {
      case 'pending_approval':
        return '等待核准';
      case 'running':
        return '執行中...';
      case 'completed':
        return '完成';
      case 'denied':
        return '已拒絕';
      case 'error':
        return '失敗';
      default:
        return status;
    }
  };

  const formatPrettyJson = (raw: string) => {
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw || '{}';
    }
  };

  const isReasoningActive = Boolean(isStreaming && !msg.content && msg.reasoning);
  const isReasoningOpen = reasoningOverride ?? isReasoningActive;

  const durationLabel = isReasoningActive && liveReasoningMs !== undefined
    ? `思考中 ${formatDurationSeconds(liveReasoningMs)}...`
    : msg.reasoningDurationMs !== undefined
    ? `已思考 ${formatDurationSeconds(msg.reasoningDurationMs)}`
    : '思考推導過程';

  const startEditing = () => {
    setEditDraft(msg.content);
    setIsEditing(true);
  };

  const cancelEditing = () => {
    setIsEditing(false);
    setEditDraft(msg.content);
  };

  const commitEdit = (resubmit: boolean) => {
    const trimmed = editDraft.trim();
    if (!trimmed && (!msg.images || msg.images.length === 0) && (!msg.attachments || msg.attachments.length === 0)) {
      return;
    }
    setIsEditing(false);
    onEditSave(msg.id, editDraft, resubmit);
  };

  return (
    <>
    <div
      className={`message-row ${msg.role === 'user' ? 'is-user' : 'is-assistant'}${
        isEditing ? ' is-editing' : ''
      }`}
    >
      <div className="message-content-wrapper">
        <div className="message-header">
          <span>{msg.role === 'user' ? '使用者' : 'Gufo AI'}</span>
          <span>{new Date(msg.timestamp).toLocaleTimeString()}</span>

          <div className="message-actions">
            <button
              type="button"
              className="message-action-btn"
              onClick={() => onCopy(msg.id, msg.content)}
              title="複製內容"
            >
              {isCopied ? <Check size={12} color="var(--text-green)" /> : <Copy size={12} />}
            </button>

            {msg.role === 'assistant' && msg.content.trim() && !isStreaming && onSpeakToggle && (
              <button
                type="button"
                className={`message-action-btn ${isSpeaking ? 'active' : ''}`}
                onClick={() => onSpeakToggle(msg.id, msg.content)}
                disabled={isTtsLoading}
                title={
                  isTtsLoading
                    ? '正在合成語音...'
                    : isSpeaking
                    ? '停止朗讀'
                    : '朗讀此回覆 (TTS)'
                }
              >
                {isTtsLoading ? (
                  <Loader2 size={12} className="spin-icon" />
                ) : isSpeaking ? (
                  <Square size={11} color="var(--text-green)" />
                ) : (
                  <Volume2 size={12} />
                )}
              </button>
            )}

            {canModify && !isEditing && (
              <button
                type="button"
                className="message-action-btn"
                onClick={startEditing}
                title="編輯訊息"
              >
                <Pencil size={12} />
              </button>
            )}

            {canRegenerate && !isEditing && (
              <button
                type="button"
                className="message-action-btn"
                onClick={() => onRegenerate(msg.id)}
                title="重新生成此回覆"
              >
                <RotateCcw size={12} />
              </button>
            )}

            {canModify && !isEditing && (
              <button
                type="button"
                className="message-action-btn danger"
                onClick={() => onDelete(msg.id)}
                title="刪除此訊息"
              >
                <Trash2 size={12} />
              </button>
            )}
          </div>
        </div>

        <div className={`message-bubble ${msg.role === 'user' ? 'user-bubble' : ''}`}>
          {/* 檢索 / 搜尋 / 工具進行中狀態提示 */}
          {msg.statusNote && !msg.content && !msg.reasoning && (
            <div className="chat-status-note">
              <Loader2 size={14} className="spin-icon" />
              <span>{msg.statusNote}</span>
            </div>
          )}

          {/* Agentic Tool Calls 追蹤折疊卡片（程式工具採 OpenCode 精簡卡片與內嵌 Diff） */}
          {msg.toolTraces && msg.toolTraces.length > 0 && (
            <div className="tool-traces-wrap">
              {msg.toolTraces.map((trace) => {
                const isOpen = Boolean(expandedToolIds[trace.id]);
                const parsedCode = parseCodeToolTrace(trace);
                if (parsedCode) {
                  const hasStats =
                    parsedCode.addedLines !== undefined || parsedCode.removedLines !== undefined;
                  return (
                    <div
                      key={trace.id}
                      className={`tool-trace-item code-tool-trace status-${trace.status}`}
                    >
                      <div className="code-tool-trace-row">
                        <button
                          type="button"
                          className="tool-trace-toggle code-tool-trace-toggle"
                          aria-expanded={isOpen}
                          onClick={() => toggleToolTrace(trace.id)}
                        >
                          <div className="tool-trace-head">
                            {renderCodeToolIcon(parsedCode.kind)}
                            <span className="code-tool-action">{parsedCode.actionLabel}</span>
                            {parsedCode.target && (
                              <code className="code-tool-target" title={parsedCode.target}>
                                {parsedCode.target}
                              </code>
                            )}
                          </div>
                          <div className="tool-trace-meta">
                            {hasStats && (
                              <span className="code-tool-diff-stats">
                                <span className="code-stat-add">+{parsedCode.addedLines ?? 0}</span>
                                <span className="code-stat-del">
                                  -{parsedCode.removedLines ?? 0}
                                </span>
                              </span>
                            )}
                            {parsedCode.exitCode !== undefined && (
                              <span
                                className={`code-tool-exit ${
                                  parsedCode.exitCode === 0 ? 'is-ok' : 'is-err'
                                }`}
                              >
                                {parsedCode.timedOut ? 'Timeout' : `Exit ${parsedCode.exitCode}`}
                              </span>
                            )}
                            {parsedCode.matchCount !== undefined && (
                              <span className="tool-trace-elapsed">
                                {parsedCode.matchCount} 項
                              </span>
                            )}
                            {parsedCode.errorCount !== undefined && (
                              <span
                                className={`code-tool-exit ${
                                  parsedCode.errorCount === 0 ? 'is-ok' : 'is-err'
                                }`}
                              >
                                {parsedCode.errorCount} 錯
                                {parsedCode.warningCount ? ` · ${parsedCode.warningCount} 警` : ''}
                              </span>
                            )}
                            <span className={`tool-trace-badge ${trace.status}`}>
                              {trace.status === 'running' && (
                                <Loader2 size={10} className="spin-icon" />
                              )}
                              {trace.status === 'completed' && <Check size={10} />}
                              {trace.status === 'error' && <AlertCircle size={10} />}
                            </span>
                            {trace.elapsedMs !== undefined && (
                              <span className="tool-trace-elapsed">{formatMs(trace.elapsedMs)}</span>
                            )}
                            {isOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                          </div>
                        </button>
                        {parsedCode.filePath && onOpenWorkspaceFile && (
                          <button
                            type="button"
                            className="code-tool-open-btn"
                            title={`在右側開啟 ${parsedCode.filePath}`}
                            aria-label={`在右側開啟 ${parsedCode.filePath}`}
                            onClick={() =>
                              onOpenWorkspaceFile(parsedCode.filePath!, parsedCode.line)
                            }
                          >
                            <ExternalLink size={12} />
                          </button>
                        )}
                      </div>
                      {isOpen && (
                        <div className="tool-trace-detail">
                          {parsedCode.diff ? (
                            <CodeDiffView
                              path={parsedCode.filePath}
                              diff={parsedCode.diff}
                              addedLines={parsedCode.addedLines}
                              removedLines={parsedCode.removedLines}
                              maxHeight={280}
                            />
                          ) : parsedCode.kind === 'run_command' ||
                            parsedCode.kind === 'run_diagnostics' ? (
                            <>
                              {parsedCode.stdout && (
                                <>
                                  <div className="tool-trace-section-label">stdout</div>
                                  <pre className="code-terminal-output selectable">
                                    {parsedCode.stdout.length > 4000
                                      ? `${parsedCode.stdout.slice(0, 4000)}\n... [truncated]`
                                      : parsedCode.stdout}
                                  </pre>
                                </>
                              )}
                              {parsedCode.stderr && (
                                <>
                                  <div className="tool-trace-section-label">stderr</div>
                                  <pre className="code-terminal-output is-stderr selectable">
                                    {parsedCode.stderr.length > 4000
                                      ? `${parsedCode.stderr.slice(0, 4000)}\n... [truncated]`
                                      : parsedCode.stderr}
                                  </pre>
                                </>
                              )}
                              {!parsedCode.stdout && !parsedCode.stderr && trace.result && (
                                <pre className="tool-trace-pre selectable">
                                  {trace.result.length > 4000
                                    ? `${trace.result.slice(0, 4000)}\n... [truncated]`
                                    : trace.result}
                                </pre>
                              )}
                            </>
                          ) : (
                            <>
                              <div className="tool-trace-section-label">輸入參數 (Arguments)</div>
                              <pre className="tool-trace-pre selectable">
                                {formatPrettyJson(trace.argumentsJson)}
                              </pre>
                              {trace.result !== undefined && (
                                <>
                                  <div className="tool-trace-section-label">回傳結果 (Result)</div>
                                  <pre className="tool-trace-pre selectable">
                                    {trace.result.length > 4000
                                      ? `${trace.result.slice(0, 4000)}\n... [truncated]`
                                      : trace.result}
                                  </pre>
                                </>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  );
                }

                return (
                  <div key={trace.id} className={`tool-trace-item status-${trace.status}`}>
                    <button
                      type="button"
                      className="tool-trace-toggle"
                      onClick={() => toggleToolTrace(trace.id)}
                    >
                      <div className="tool-trace-head">
                        <Wrench size={12} color="var(--text-cyan)" />
                        <span className="tool-trace-name">{trace.name}</span>
                        <span className="tool-trace-source">{trace.source}</span>
                      </div>
                      <div className="tool-trace-meta">
                        <span className={`tool-trace-badge ${trace.status}`}>
                          {trace.status === 'running' && (
                            <Loader2 size={10} className="spin-icon" />
                          )}
                          {trace.status === 'completed' && <Check size={10} />}
                          {trace.status === 'error' && <AlertCircle size={10} />}
                          <span>{renderToolStatusLabel(trace.status)}</span>
                        </span>
                        {trace.elapsedMs !== undefined && (
                          <span className="tool-trace-elapsed">{formatMs(trace.elapsedMs)}</span>
                        )}
                        {isOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                      </div>
                    </button>
                    {isOpen && (
                      <div className="tool-trace-detail">
                        <div className="tool-trace-section-label">輸入參數 (Arguments)</div>
                        <pre className="tool-trace-pre selectable">
                          {formatPrettyJson(trace.argumentsJson)}
                        </pre>
                        {trace.result !== undefined && (
                          <>
                            <div className="tool-trace-section-label">回傳結果 (Result)</div>
                            <pre className="tool-trace-pre selectable">
                              {trace.result.length > 4000
                                ? `${trace.result.slice(0, 4000)}\n... [truncated]`
                                : trace.result}
                            </pre>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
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
                  <Globe size={13} color="var(--text-green)" />
                  <span>
                    {msg.webHits && msg.webHits.length > 0
                      ? `已搜尋 ${msg.webHits.length} 筆網路來源${
                          msg.webProviderUsed
                            ? ` · ${formatWebProviderLabel(msg.webProviderUsed)}`
                            : ''
                        }${msg.webElapsedMs !== undefined ? ` (${formatMs(msg.webElapsedMs)})` : ''}`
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
                          onClick={() => void openSafeExternalUrl(hit.url)}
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
                  <BookOpen size={13} color="var(--text-sky)" />
                  <span>
                    {msg.ragHits && msg.ragHits.length > 0
                      ? `已引用 ${msg.ragHits.length} 筆知識庫片段${
                          msg.ragElapsedMs !== undefined ? ` (${formatMs(msg.ragElapsedMs)})` : ''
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

          {/* 可折疊計時思考鏈 */}
          {msg.reasoning && (
            <div className="reasoning-box">
              <div className="reasoning-header">
                <button
                  type="button"
                  className="reasoning-toggle-btn"
                  onClick={() => setReasoningOverride(!isReasoningOpen)}
                  aria-expanded={isReasoningOpen}
                >
                  <span className="reasoning-title">
                    {isReasoningActive ? (
                      <Loader2 size={13} className="spin-icon" />
                    ) : (
                      <Brain size={13} />
                    )}
                    <span>{durationLabel}</span>
                  </span>
                  {isReasoningOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                </button>
                {isReasoningActive && onSkipThinking && (
                  <button
                    type="button"
                    className="btn btn-secondary reasoning-skip-btn"
                    onClick={onSkipThinking}
                    title={t('chat.skipThinkingHint')}
                  >
                    <FastForward size={12} />
                    <span>{t('chat.skipThinking')}</span>
                  </button>
                )}
              </div>
              {isReasoningOpen && (
                <div className="reasoning-content">{msg.reasoning}</div>
              )}
            </div>
          )}

          {/* 檔案附件顯示 */}
          {msg.attachments && msg.attachments.length > 0 && (
            <div className="attachment-strip" style={{ marginBottom: 8 }}>
              {msg.attachments.map((att) => (
                <span key={att.id} className="attachment-chip" title={att.name}>
                  <FileText size={12} />
                  <span>{att.name}</span>
                  <span className="attachment-size">
                    {formatFileSize(att.size)}
                    {att.truncated ? ' · 截斷' : ''}
                  </span>
                </span>
              ))}
            </div>
          )}

          {/* 圖片展示（精簡 1/3 縮圖，點擊於側邊欄放大並可巡覽整個對話） */}
          {msg.images && msg.images.length > 0 && msg.role === 'assistant' && (
            <div className="chat-generated-gallery">
              {msg.images.map((img, idx) => {
                const imgId = makeChatImageId(msg.id, idx);
                const isActive = activeImageId === imgId;
                const displayName = extractImageBasename(
                  img.name || img.sourcePath,
                  `generated-${idx + 1}.png`,
                );
                return (
                  <div
                    key={`${displayName}-${idx}`}
                    className={`chat-generated-card ${isActive ? 'is-active' : ''}`}
                  >
                    <button
                      type="button"
                      className="chat-generated-img-btn"
                      onClick={() =>
                        onOpenImage ? onOpenImage(msg.id, idx) : setLightboxUrl(img.url)
                      }
                      title={img.sourcePath ? `${img.sourcePath}（點擊在側邊欄檢視）` : '點擊在側邊欄放大檢視'}
                    >
                      <img src={img.url} alt={displayName} />
                      <span className="chat-generated-zoom-hint">
                        <ZoomIn size={12} />
                      </span>
                    </button>
                    <div className="chat-generated-actions">
                      <span className="chat-generated-name" title={img.sourcePath || displayName}>
                        {displayName}
                      </span>
                      <div className="chat-generated-btn-group">
                        {onAddImageToGallery && (() => {
                          const isSaved = Boolean(savedGalleryImageIds?.has(imgId));
                          const isSaving = Boolean(savingGalleryImageIds?.has(imgId));
                          const label = t(
                            isSaved ? 'chatImages.addedToGallery' : 'chatImages.addToGallery',
                          );
                          return (
                            <button
                              type="button"
                              className={`chat-generated-save-btn ${isSaved ? 'is-saved' : ''}`}
                              disabled={isSaving}
                              title={label}
                              aria-label={label}
                              onClick={() => onAddImageToGallery(msg.id, idx)}
                            >
                              {isSaving ? (
                                <Loader2 size={12} className="spin-icon" />
                              ) : isSaved ? (
                                <Check size={12} />
                              ) : (
                                <ImagePlus size={12} />
                              )}
                            </button>
                          );
                        })()}
                        <button
                          type="button"
                          className="chat-generated-save-btn"
                          title="另存圖片"
                          aria-label="另存圖片"
                          onClick={() => void handleSaveGeneratedImage(img.url, displayName, idx)}
                        >
                          <Download size={12} />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {msg.images && msg.images.length > 0 && msg.role !== 'assistant' && (
            <div className="image-preview-strip" style={{ marginBottom: 8 }}>
              {msg.images.map((img, idx) => {
                const imgId = makeChatImageId(msg.id, idx);
                const isActive = activeImageId === imgId;
                const isSaved = Boolean(savedGalleryImageIds?.has(imgId));
                const isSaving = Boolean(savingGalleryImageIds?.has(imgId));
                const galleryLabel = t(
                  isSaved ? 'chatImages.addedToGallery' : 'chatImages.addToGallery',
                );
                const thumbButton = (
                  <button
                    key={onAddImageToGallery ? undefined : idx}
                    type="button"
                    className={`image-preview-card chat-user-thumb ${isActive ? 'is-active' : ''}`}
                    onClick={() =>
                      onOpenImage ? onOpenImage(msg.id, idx) : setLightboxUrl(img.url)
                    }
                    title="點擊在側邊欄放大檢視"
                  >
                    <img src={img.url} alt={img.name || `上傳圖片 ${idx + 1}`} />
                  </button>
                );
                if (!onAddImageToGallery) {
                  return thumbButton;
                }
                return (
                  <div key={idx} className="chat-user-thumb-wrap">
                    {thumbButton}
                    <button
                      type="button"
                      className={`chat-user-thumb-gallery-btn ${isSaved ? 'is-saved' : ''}`}
                      disabled={isSaving}
                      title={galleryLabel}
                      aria-label={galleryLabel}
                      onClick={() => onAddImageToGallery(msg.id, idx)}
                    >
                      {isSaving ? (
                        <Loader2 size={10} className="spin-icon" />
                      ) : isSaved ? (
                        <Check size={10} />
                      ) : (
                        <ImagePlus size={10} />
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {lightboxUrl && (
            <div
              className="chat-lightbox-backdrop"
              role="dialog"
              aria-modal="true"
              onClick={() => setLightboxUrl(null)}
            >
              <button
                type="button"
                className="chat-lightbox-close"
                aria-label="關閉預覽"
                onClick={() => setLightboxUrl(null)}
              >
                <X size={20} />
              </button>
              <img
                src={lightboxUrl}
                alt="放大檢視生成圖片"
                className="chat-lightbox-img"
                onClick={(e) => e.stopPropagation()}
              />
            </div>
          )}

          {/* 文字 Markdown 內容或行內編輯框 */}
          {isEditing ? (
            <div className="message-edit-box">
              <textarea
                className="form-input message-edit-textarea"
                rows={4}
                value={editDraft}
                autoFocus
                onChange={(e) => setEditDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    cancelEditing();
                  }
                }}
              />
              <div className="message-edit-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={cancelEditing}
                >
                  <X size={13} />
                  <span>取消</span>
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => commitEdit(false)}
                >
                  <Check size={13} />
                  <span>僅儲存</span>
                </button>
                {msg.role === 'user' && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!canResubmitEdit}
                    onClick={() => commitEdit(true)}
                  >
                    <Send size={13} />
                    <span>儲存並重新生成</span>
                  </button>
                )}
              </div>
            </div>
          ) : (
            <MarkdownRenderer content={msg.content} isStreaming={isStreaming} />
          )}

          {!isStreaming && msg.role === 'assistant' && msg.stopReason && (
            <div className="chat-stop-reason-note" role="status">
              <AlertCircle size={13} />
              <span>
                {msg.stopReason === 'max_tool_rounds'
                  ? t('chat.stopReasonMaxRounds')
                  : msg.stopReason === 'length'
                  ? t('chat.stopReasonLength')
                  : msg.stopReason === 'reasoning_loop'
                  ? t('chat.stopReasonReasoningLoop')
                  : t('chat.stopReasonLoopGuard')}
              </span>
            </div>
          )}

          {/* 生成速率指標 */}
          {msg.metrics && renderMetrics(msg.metrics, speculativeLabel)}
        </div>
      </div>
    </div>
    {msg.compaction && (
      <details className="chat-compaction-note">
        <summary>
          <Layers size={13} />
          <span>
            {t('chat.compactionDivider', {
              before: msg.compaction.tokensBefore.toLocaleString(),
              after: msg.compaction.tokensAfter.toLocaleString(),
            })}
          </span>
        </summary>
        {msg.compaction.fallback && (
          <div className="chat-compaction-warning">{t('chat.compactionFallback')}</div>
        )}
        <div className="chat-compaction-summary">{msg.compaction.summary}</div>
      </details>
    )}
    </>
  );
});
