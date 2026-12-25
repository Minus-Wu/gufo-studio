import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  GitBranch,
  History,
  Link2,
  Play,
  Search,
  Trash2,
  Wrench,
} from 'lucide-react';
import { useStudioStore } from '../store/useStudioStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import type {
  AgentContinueResult,
  AgentConversationDetail,
  AgentConversationSummary,
  AgentMessage,
} from '../types';
import {
  AGENT_MESSAGE_PAGE_SIZE,
  handoffBudgetChars,
  pathBasename,
  visibleMessageWindow,
} from '../utils/agentHistory';
import { formatRelativeTime } from '../utils/formatTime';
import { isImeComposing } from '../utils/keyboard';
import { useT } from '../utils/useI18n';
import { MarkdownRenderer } from './chat/MarkdownRenderer';
import { useConfirm, useToast } from './ToastProvider';
import { useWorkspaceActions } from './workspace/useWorkspaceActions';
import { AgentImportModal } from './agentHistory/AgentImportModal';
import { AgentLinkModal } from './agentHistory/AgentLinkModal';

type LinkFilter = 'all' | 'unlinked' | 'linked';

const AgentMessageBlock: React.FC<{ message: AgentMessage }> = ({ message }) => {
  const { t } = useT();
  const [showReasoning, setShowReasoning] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [showCheckpoint, setShowCheckpoint] = useState(false);

  if (message.role === 'checkpoint') {
    return (
      <div className="agent-history-checkpoint">
        <button
          type="button"
          className="agent-history-collapse-btn"
          onClick={() => setShowCheckpoint((v) => !v)}
          aria-expanded={showCheckpoint}
        >
          {showCheckpoint ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span>{t('agentHistory.checkpointTitle')}</span>
        </button>
        {showCheckpoint && (
          <div className="agent-history-checkpoint-body">
            <MarkdownRenderer content={message.content} />
          </div>
        )}
      </div>
    );
  }

  const isUser = message.role === 'user';
  return (
    <div
      className={`agent-history-msg ${isUser ? 'role-user' : 'role-assistant'} ${
        message.isError ? 'is-error' : ''
      }`}
    >
      <div className="agent-history-msg-meta">
        <span className="agent-history-msg-role">
          {isUser ? t('agentHistory.roleUser') : t('agentHistory.roleAssistant')}
        </span>
        {message.model && <span className="agent-history-msg-model">{message.model}</span>}
        {message.isError && (
          <span className="agent-history-badge badge-error">{t('agentHistory.errorBadge')}</span>
        )}
        {message.timestamp > 0 && (
          <span className="agent-history-msg-time">{formatRelativeTime(message.timestamp)}</span>
        )}
      </div>

      {isUser ? (
        <div className="agent-history-user-bubble">{message.content}</div>
      ) : (
        <>
          {message.reasoning && message.reasoning.trim() && (
            <div className="agent-history-collapsible">
              <button
                type="button"
                className="agent-history-collapse-btn"
                onClick={() => setShowReasoning((v) => !v)}
                aria-expanded={showReasoning}
              >
                {showReasoning ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span>{t('agentHistory.reasoningTitle')}</span>
              </button>
              {showReasoning && (
                <pre className="agent-history-reasoning-pre">{message.reasoning}</pre>
              )}
            </div>
          )}

          {message.toolCalls.length > 0 && (
            <div className="agent-history-collapsible">
              <button
                type="button"
                className="agent-history-collapse-btn"
                onClick={() => setShowTools((v) => !v)}
                aria-expanded={showTools}
              >
                {showTools ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <Wrench size={13} />
                <span>{t('agentHistory.toolsTitle', { count: message.toolCalls.length })}</span>
              </button>
              {showTools && (
                <div className="agent-history-tools-list">
                  {message.toolCalls.map((tc, idx) => (
                    <div
                      key={`${message.id}-tc-${idx}`}
                      className={`agent-history-tool-item ${tc.isError ? 'is-error' : ''}`}
                    >
                      <div className="agent-history-tool-head">
                        <code className="agent-history-tool-name">{tc.name}</code>
                        {tc.summary && (
                          <span className="agent-history-tool-summary">{tc.summary}</span>
                        )}
                      </div>
                      {tc.output && <pre className="agent-history-tool-output">{tc.output}</pre>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {message.content.trim() && (
            <div className="agent-history-assistant-content">
              <MarkdownRenderer content={message.content} />
            </div>
          )}
        </>
      )}

      {message.attachments.length > 0 && (
        <div className="agent-history-attachments">
          <span>{t('agentHistory.attachmentLabel')}:</span>
          {message.attachments.map((name, i) => (
            <span key={`${message.id}-att-${i}`} className="agent-history-badge">
              {name}
            </span>
          ))}
        </div>
      )}
    </div>
  );
};

export const AgentHistoryView: React.FC = () => {
  const { t } = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const { switchProject, toggleIncognito, openSaved } = useWorkspaceActions();

  const [items, setItems] = useState<AgentConversationSummary[]>([]);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [listRevision, setListRevision] = useState(0);
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [linkFilter, setLinkFilter] = useState<LinkFilter>('all');
  const [includeSubagents, setIncludeSubagents] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AgentConversationDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [shownState, setShownState] = useState<{ id: string | null; count: number }>({
    id: null,
    count: AGENT_MESSAGE_PAGE_SIZE,
  });
  const [showImportModal, setShowImportModal] = useState(false);
  const [showLinkModal, setShowLinkModal] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [copying, setCopying] = useState(false);

  const reloadList = useCallback(() => {
    setListRevision((r) => r + 1);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    let cancelled = false;
    const linkedParam =
      linkFilter === 'linked' ? true : linkFilter === 'unlinked' ? false : null;
    invoke<AgentConversationSummary[]>('agent_conversation_list', {
      query: debouncedQuery || null,
      linked: linkedParam,
      includeSubagents,
    })
      .then((list) => {
        if (cancelled) return;
        setItems(list);
        setLoadedOnce(true);
        setSelectedId((prev) => {
          if (prev && list.some((i) => i.id === prev)) return prev;
          return list[0]?.id ?? null;
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadedOnce(true);
        toast.error(t('agentHistory.loadListFailed', { error: String(err) }));
      });
    return () => {
      cancelled = true;
    };
  }, [debouncedQuery, includeSubagents, linkFilter, listRevision, t, toast]);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    invoke<AgentConversationDetail>('agent_conversation_get', { id: selectedId })
      .then((d) => {
        if (cancelled) return;
        setDetailError(null);
        setDetail(d);
      })
      .catch((err) => {
        if (cancelled) return;
        setDetailError(selectedId);
        toast.error(t('agentHistory.loadDetailFailed', { error: String(err) }));
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, t, toast]);

  const shownDetail = detail && detail.id === selectedId ? detail : null;
  const loadingDetail = selectedId !== null && shownDetail === null && detailError !== selectedId;
  const shownMessages =
    shownState.id === selectedId ? shownState.count : AGENT_MESSAGE_PAGE_SIZE;

  const selectedSummary = useMemo(
    () => items.find((i) => i.id === selectedId) ?? shownDetail ?? null,
    [items, selectedId, shownDetail],
  );

  const messageStartIndex = useMemo(
    () => visibleMessageWindow(shownDetail?.messages.length ?? 0, shownMessages),
    [shownDetail?.messages.length, shownMessages],
  );
  const visibleMessages = useMemo(
    () => (shownDetail ? shownDetail.messages.slice(messageStartIndex) : []),
    [messageStartIndex, shownDetail],
  );

  const handleCopyHandoff = async () => {
    if (!selectedSummary || copying) return;
    setCopying(true);
    try {
      const budget = handoffBudgetChars(useStudioStore.getState().config.context);
      const text = await invoke<string>('agent_conversation_handoff', {
        id: selectedSummary.id,
        budgetChars: budget,
      });
      await navigator.clipboard.writeText(text);
      toast.success(t('agentHistory.copyHandoffSuccess'));
    } catch (err) {
      toast.error(t('agentHistory.copyHandoffFailed', { error: String(err) }));
    } finally {
      setCopying(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedSummary) return;
    const ok = await confirm({
      title: t('agentHistory.deleteTitle'),
      message: t('agentHistory.deleteMessage', { title: selectedSummary.title }),
      confirmText: t('agentHistory.deleteConfirm'),
      danger: true,
    });
    if (!ok) return;
    try {
      await invoke('agent_conversation_delete', { id: selectedSummary.id });
      toast.success(t('agentHistory.deleteSuccess'));
      setSelectedId(null);
      setDetail(null);
      setDetailError(null);
      reloadList();
    } catch (err) {
      toast.error(t('agentHistory.deleteFailed', { error: String(err) }));
    }
  };

  const handleContinue = async () => {
    if (!selectedSummary || !selectedSummary.repoId || continuing) return;
    setContinuing(true);
    try {
      const projectId = selectedSummary.projectId ?? null;
      if (!(await switchProject(projectId))) return;
      if (useWorkspaceStore.getState().incognito && !(await toggleIncognito())) return;
      const budget = handoffBudgetChars(useStudioStore.getState().config.context);
      const res = await invoke<AgentContinueResult>('agent_conversation_continue', {
        id: selectedSummary.id,
        budgetChars: budget,
      });
      useWorkspaceStore.getState().setActiveRepoId(res.projectId, res.repoId);
      useWorkspaceStore.getState().notifyContentChanged();
      await openSaved({ tab: 'chat', sessionId: res.sessionId });
      toast.success(
        t('agentHistory.continueSuccess', {
          repo: selectedSummary.repoName ?? res.repoId,
        }),
      );
      reloadList();
    } catch (err) {
      toast.error(t('agentHistory.continueFailed', { error: String(err) }));
    } finally {
      setContinuing(false);
    }
  };

  const handleOpenContinued = async () => {
    if (!selectedSummary?.continuedSessionId) return;
    const projectId = selectedSummary.projectId ?? null;
    if (!(await switchProject(projectId))) return;
    await openSaved({ tab: 'chat', sessionId: selectedSummary.continuedSessionId });
  };

  const handleLinked = (updated: AgentConversationSummary) => {
    setItems((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
    setDetail((prev) => (prev && prev.id === updated.id ? { ...prev, ...updated } : prev));
    reloadList();
  };

  const formatPeriod = (start: number, end: number): string => {
    if (!start && !end) return t('agentHistory.workspaceNone');
    const s = start ? new Date(start).toLocaleString() : '';
    const e = end ? new Date(end).toLocaleString() : '';
    if (s && e && start !== end) return `${s} ～ ${e}`;
    return s || e;
  };

  const isGlobalEmpty =
    loadedOnce &&
    items.length === 0 &&
    !debouncedQuery &&
    linkFilter === 'all' &&
    !includeSubagents;

  return (
    <div className="agent-history-view">
      <aside className="agent-history-sidebar">
        <div className="agent-history-sidebar-header">
          <div className="agent-history-title-row">
            <History size={18} />
            <h2>{t('agentHistory.title')}</h2>
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => setShowImportModal(true)}
          >
            <Download size={14} />
            <span>{t('agentHistory.importBtn')}</span>
          </button>
        </div>

        <div className="agent-history-controls">
          <div className="agent-history-search-wrap">
            <Search size={14} className="agent-history-search-icon" />
            <input
              type="text"
              className="agent-history-input agent-history-search-input"
              placeholder={t('agentHistory.searchPlaceholder')}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isImeComposing(e)) {
                  setDebouncedQuery(searchInput.trim());
                }
              }}
            />
          </div>

          <div className="agent-history-filters">
            {(['all', 'unlinked', 'linked'] as LinkFilter[]).map((f) => (
              <button
                key={f}
                type="button"
                className={`agent-history-filter-btn ${linkFilter === f ? 'active' : ''}`}
                onClick={() => setLinkFilter(f)}
              >
                {f === 'all'
                  ? t('agentHistory.filterAll')
                  : f === 'unlinked'
                  ? t('agentHistory.filterUnlinked')
                  : t('agentHistory.filterLinked')}
              </button>
            ))}
          </div>

          <label className="agent-history-checkbox-label">
            <input
              type="checkbox"
              checked={includeSubagents}
              onChange={(e) => setIncludeSubagents(e.target.checked)}
            />
            <span>{t('agentHistory.showSubagents')}</span>
          </label>
        </div>

        <div className="agent-history-list">
          {items.length === 0 ? (
            <div className="agent-history-empty-inline">
              {isGlobalEmpty ? t('agentHistory.emptyTitle') : t('agentHistory.noMatchTitle')}
            </div>
          ) : (
            items.map((item) => {
              const isSelected = item.id === selectedId;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`agent-history-list-item ${isSelected ? 'active' : ''}`}
                  onClick={() => setSelectedId(item.id)}
                >
                  <div className="agent-history-item-title">{item.title}</div>
                  <div className="agent-history-item-meta">
                    {item.lastActivityAt > 0 && (
                      <span>{formatRelativeTime(item.lastActivityAt)}</span>
                    )}
                    {item.workspacePaths.length > 0 && (
                      <span className="agent-history-item-ws" title={item.workspacePaths[0]}>
                        {pathBasename(item.workspacePaths[0])}
                      </span>
                    )}
                    {item.repoName && (
                      <span className="agent-history-badge badge-linked">
                        <GitBranch size={11} />
                        {item.repoName}
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      <section className="agent-history-main">
        {isGlobalEmpty ? (
          <div className="agent-history-empty-state">
            <History size={36} />
            <h3>{t('agentHistory.emptyTitle')}</h3>
            <p>{t('agentHistory.emptyDesc')}</p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setShowImportModal(true)}
            >
              <Download size={16} />
              <span>{t('agentHistory.importFromAntigravity')}</span>
            </button>
          </div>
        ) : !selectedSummary ? (
          <div className="agent-history-empty-state">
            <p>{t('agentHistory.selectPrompt')}</p>
          </div>
        ) : (
          <>
            <header className="agent-history-detail-header">
              <div className="agent-history-detail-info">
                <h3>{selectedSummary.title}</h3>
                <div className="agent-history-detail-meta">
                  <span>
                    {t('agentHistory.periodLabel')}：
                    {formatPeriod(selectedSummary.startedAt, selectedSummary.lastActivityAt)}
                  </span>
                  <span>
                    {t('agentHistory.workspaceLabel')}：
                    {selectedSummary.workspacePaths.length > 0
                      ? selectedSummary.workspacePaths.join('、')
                      : t('agentHistory.workspaceNone')}
                  </span>
                  <span>
                    {t('agentHistory.linkStatusLabel')}：
                    {selectedSummary.repoName
                      ? t('agentHistory.linkedTo', { repo: selectedSummary.repoName })
                      : t('agentHistory.unlinkedBadge')}
                  </span>
                </div>
              </div>

              <div className="agent-history-detail-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setShowLinkModal(true)}
                >
                  <Link2 size={14} />
                  <span>{t('agentHistory.linkBtn')}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!selectedSummary.repoId || continuing}
                  title={
                    selectedSummary.repoId ? undefined : t('agentHistory.continueDisabledHint')
                  }
                  onClick={handleContinue}
                >
                  <Play size={14} />
                  <span>{t('agentHistory.continueBtn')}</span>
                </button>
                {selectedSummary.continuedSessionId && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={handleOpenContinued}
                  >
                    <ExternalLink size={14} />
                    <span>{t('agentHistory.openContinuedBtn')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={copying}
                  onClick={handleCopyHandoff}
                >
                  <Copy size={14} />
                  <span>{t('agentHistory.copyHandoffBtn')}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm agent-history-delete-btn"
                  onClick={handleDelete}
                >
                  <Trash2 size={14} />
                  <span>{t('agentHistory.deleteBtn')}</span>
                </button>
              </div>
            </header>

            <div className="agent-history-messages">
              {loadingDetail ? (
                <div className="agent-history-empty-inline">{t('header.loading')}</div>
              ) : (
                <>
                  {messageStartIndex > 0 && (
                    <div className="agent-history-load-older-wrap">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() =>
                          setShownState({
                            id: selectedId,
                            count: shownMessages + AGENT_MESSAGE_PAGE_SIZE,
                          })
                        }
                      >
                        {t('agentHistory.loadOlder', {
                          count: Math.min(AGENT_MESSAGE_PAGE_SIZE, messageStartIndex),
                        })}
                      </button>
                    </div>
                  )}
                  {visibleMessages.map((msg) => (
                    <AgentMessageBlock key={msg.id} message={msg} />
                  ))}
                </>
              )}
            </div>
          </>
        )}
      </section>

      {showImportModal && (
        <AgentImportModal
          onClose={() => setShowImportModal(false)}
          onImported={reloadList}
        />
      )}

      {showLinkModal && selectedSummary && (
        <AgentLinkModal
          conversation={selectedSummary}
          onClose={() => setShowLinkModal(false)}
          onLinked={handleLinked}
        />
      )}
    </div>
  );
};
