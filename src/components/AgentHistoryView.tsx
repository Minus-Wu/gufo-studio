import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  History,
  Link2,
  Pencil,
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
  AgentFolder,
  AgentMessage,
} from '../types';
import {
  AGENT_MESSAGE_PAGE_SIZE,
  type AgentFolderTreeNode,
  buildFolderTree,
  flattenFolderOptions,
  handoffBudgetChars,
  isDescendantFolder,
  pathBasename,
  visibleMessageWindow,
} from '../utils/agentHistory';
import { formatRelativeTime } from '../utils/formatTime';
import { isImeComposing } from '../utils/keyboard';
import { useT } from '../utils/useI18n';
import { MarkdownRenderer } from './chat/MarkdownRenderer';
import { useConfirm, useToast } from './ToastProvider';
import { useWorkspaceActions } from './workspace/useWorkspaceActions';
import { AgentFolderModal } from './agentHistory/AgentFolderModal';
import { AgentImportModal } from './agentHistory/AgentImportModal';
import { AgentLinkModal } from './agentHistory/AgentLinkModal';

const COLLAPSED_FOLDERS_KEY = 'gufo.agentHistory.collapsedFolders';
const ROOT_DROP_ID = '__root__';

type LinkFilter = 'all' | 'unlinked' | 'linked';
type DragPayload =
  | { kind: 'conv'; id: string }
  | { kind: 'folder'; id: string };
type FolderModalState =
  | { mode: 'create'; parentId: string | null }
  | { mode: 'edit'; folder: AgentFolder };

function loadCollapsedIds(): Set<string> {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_FOLDERS_KEY);
    if (!raw) return new Set();
    const arr: unknown = JSON.parse(raw);
    if (Array.isArray(arr)) {
      return new Set(arr.filter((v): v is string => typeof v === 'string'));
    }
  } catch {
    // 忽略 localStorage 讀取失敗
  }
  return new Set();
}

function saveCollapsedIds(ids: Set<string>): void {
  try {
    window.localStorage.setItem(COLLAPSED_FOLDERS_KEY, JSON.stringify(Array.from(ids)));
  } catch {
    // 忽略 localStorage 寫入失敗
  }
}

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
  const [folders, setFolders] = useState<AgentFolder[]>([]);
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
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => loadCollapsedIds());
  const [showImportModal, setShowImportModal] = useState(false);
  const [importDefaultFolderId, setImportDefaultFolderId] = useState<string | null>(null);
  const [folderModalState, setFolderModalState] = useState<FolderModalState | null>(null);
  const [showLinkModal, setShowLinkModal] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [copying, setCopying] = useState(false);
  const [dragPayload, setDragPayload] = useState<DragPayload | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  const reloadList = useCallback(() => {
    setListRevision((r) => r + 1);
  }, []);

  const toggleFolderCollapse = useCallback((id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      saveCollapsedIds(next);
      return next;
    });
  }, []);

  const expandAllFolders = useCallback(() => {
    const next = new Set<string>();
    setCollapsedIds(next);
    saveCollapsedIds(next);
  }, []);

  const collapseAllFolders = useCallback(() => {
    const next = new Set(folders.map((f) => f.id));
    next.add(ROOT_DROP_ID);
    setCollapsedIds(next);
    saveCollapsedIds(next);
  }, [folders]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    let cancelled = false;
    invoke<AgentFolder[]>('agent_folder_list')
      .then((list) => {
        if (cancelled) return;
        setFolders(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        // 資料夾清單讀取失敗時保留既有狀態，避免干擾瀏覽對話
      });
    return () => {
      cancelled = true;
    };
  }, [listRevision]);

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

  const handleMoveConversations = async (ids: string[], folderId: string | null) => {
    if (ids.length === 0) return;
    try {
      await invoke<number>('agent_conversation_move', { ids, folderId });
      setItems((prev) =>
        prev.map((item) => (ids.includes(item.id) ? { ...item, folderId } : item)),
      );
      setDetail((prev) =>
        prev && ids.includes(prev.id) ? { ...prev, folderId } : prev,
      );
      toast.success(t('agentHistory.moveConvSuccess'));
      reloadList();
    } catch (err) {
      toast.error(t('agentHistory.moveConvFailed', { error: String(err) }));
    }
  };

  const handleMoveFolder = async (folderId: string, parentId: string | null) => {
    if (parentId && isDescendantFolder(folders, parentId, folderId)) {
      toast.error(t('agentHistory.moveFolderCycleError'));
      return;
    }
    try {
      await invoke<AgentFolder>('agent_folder_move', { id: folderId, parentId });
      toast.success(t('agentHistory.folderUpdateSuccess'));
      reloadList();
    } catch (err) {
      toast.error(t('agentHistory.folderSaveFailed', { error: String(err) }));
    }
  };

  const handleDeleteFolder = async (folder: AgentFolder) => {
    const ok = await confirm({
      title: t('agentHistory.folderDeleteTitle'),
      message: t('agentHistory.folderDeleteMessage', { name: folder.name }),
      confirmText: t('agentHistory.deleteConfirm'),
      danger: true,
    });
    if (!ok) return;
    try {
      await invoke('agent_folder_delete', { id: folder.id });
      toast.success(t('agentHistory.folderDeleteSuccess'));
      reloadList();
    } catch (err) {
      toast.error(t('agentHistory.folderDeleteFailed', { error: String(err) }));
    }
  };

  const handleDropOnTarget = (targetFolderId: string | null) => {
    const payload = dragPayload;
    setDragPayload(null);
    setDropTargetId(null);
    if (!payload) return;
    if (payload.kind === 'conv') {
      const current = items.find((i) => i.id === payload.id);
      if (current && (current.folderId ?? null) === targetFolderId) return;
      void handleMoveConversations([payload.id], targetFolderId);
    } else if (payload.kind === 'folder') {
      const current = folders.find((f) => f.id === payload.id);
      if (current && (current.parentId ?? null) === targetFolderId) return;
      void handleMoveFolder(payload.id, targetFolderId);
    }
  };

  const folderTree = useMemo(() => buildFolderTree(folders, items), [folders, items]);
  const folderOptions = useMemo(() => flattenFolderOptions(folders), [folders]);
  const hasActiveFilter = Boolean(debouncedQuery) || linkFilter !== 'all';

  const openImportModal = (folderId: string | null = null) => {
    setImportDefaultFolderId(folderId);
    setShowImportModal(true);
  };

  const renderConversationRow = (item: AgentConversationSummary, depth: number) => {
    const isSelected = item.id === selectedId;
    return (
      <button
        key={item.id}
        type="button"
        draggable
        style={depth > 0 ? { paddingLeft: `${10 + depth * 14}px` } : undefined}
        className={`agent-history-list-item ${isSelected ? 'active' : ''}`}
        onClick={() => setSelectedId(item.id)}
        onDragStart={(e) => {
          setDragPayload({ kind: 'conv', id: item.id });
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', item.id);
        }}
        onDragEnd={() => {
          setDragPayload(null);
          setDropTargetId(null);
        }}
      >
        <div className="agent-history-item-title">{item.title}</div>
        <div className="agent-history-item-meta">
          {item.lastActivityAt > 0 && <span>{formatRelativeTime(item.lastActivityAt)}</span>}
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
  };

  const renderFolderNode = (node: AgentFolderTreeNode, depth: number): React.ReactNode => {
    if (hasActiveFilter && node.totalCount === 0) return null;
    const isCollapsed = !hasActiveFilter && collapsedIds.has(node.folder.id);
    const isDropOver = dropTargetId === node.folder.id;

    return (
      <div key={node.folder.id} className="agent-history-tree-group">
        <div
          draggable
          style={{ paddingLeft: `${6 + depth * 14}px` }}
          className={`agent-history-folder-row ${isDropOver ? 'is-drop-target' : ''}`}
          onDragStart={(e) => {
            setDragPayload({ kind: 'folder', id: node.folder.id });
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', node.folder.id);
          }}
          onDragEnd={() => {
            setDragPayload(null);
            setDropTargetId(null);
          }}
          onDragOver={(e) => {
            if (!dragPayload) return;
            if (
              dragPayload.kind === 'folder' &&
              isDescendantFolder(folders, node.folder.id, dragPayload.id)
            ) {
              return;
            }
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            if (dropTargetId !== node.folder.id) setDropTargetId(node.folder.id);
          }}
          onDragLeave={() => {
            if (dropTargetId === node.folder.id) setDropTargetId(null);
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            handleDropOnTarget(node.folder.id);
          }}
        >
          <button
            type="button"
            className="agent-history-folder-toggle"
            aria-expanded={!isCollapsed}
            onClick={() => toggleFolderCollapse(node.folder.id)}
          >
            {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
            {isCollapsed ? <Folder size={13} /> : <FolderOpen size={13} />}
            <span className="agent-history-folder-name">{node.folder.name}</span>
            <span className="agent-history-folder-count">{node.totalCount}</span>
          </button>
          <div className="agent-history-folder-actions">
            <button
              type="button"
              className="agent-history-folder-act-btn"
              title={t('agentHistory.importIntoFolderTitle', { name: node.folder.name })}
              aria-label={t('agentHistory.importIntoFolderTitle', { name: node.folder.name })}
              onClick={(e) => {
                e.stopPropagation();
                openImportModal(node.folder.id);
              }}
            >
              <Download size={12} />
            </button>
            <button
              type="button"
              className="agent-history-folder-act-btn"
              title={t('agentHistory.createSubfolderTitle')}
              aria-label={t('agentHistory.createSubfolderTitle')}
              onClick={(e) => {
                e.stopPropagation();
                setFolderModalState({ mode: 'create', parentId: node.folder.id });
              }}
            >
              <FolderPlus size={12} />
            </button>
            <button
              type="button"
              className="agent-history-folder-act-btn"
              title={t('agentHistory.folderEditTitle')}
              aria-label={t('agentHistory.folderEditTitle')}
              onClick={(e) => {
                e.stopPropagation();
                setFolderModalState({ mode: 'edit', folder: node.folder });
              }}
            >
              <Pencil size={12} />
            </button>
            <button
              type="button"
              className="agent-history-folder-act-btn is-danger"
              title={t('agentHistory.folderDeleteTitle')}
              aria-label={t('agentHistory.folderDeleteTitle')}
              onClick={(e) => {
                e.stopPropagation();
                void handleDeleteFolder(node.folder);
              }}
            >
              <Trash2 size={12} />
            </button>
          </div>
        </div>
        {!isCollapsed && (
          <div className="agent-history-tree-children">
            {node.children.map((child) => renderFolderNode(child, depth + 1))}
            {node.items.map((item) => renderConversationRow(item, depth + 1))}
          </div>
        )}
      </div>
    );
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
            onClick={() => openImportModal(null)}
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

          <div className="agent-history-tree-toolbar">
            <label className="agent-history-checkbox-label">
              <input
                type="checkbox"
                checked={includeSubagents}
                onChange={(e) => setIncludeSubagents(e.target.checked)}
              />
              <span>{t('agentHistory.showSubagents')}</span>
            </label>
            <div className="agent-history-tree-toolbar-btns">
              {folders.length > 0 && (
                <>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm agent-history-mini-btn"
                    title={t('agentHistory.expandAllFolders')}
                    aria-label={t('agentHistory.expandAllFolders')}
                    onClick={expandAllFolders}
                  >
                    <ChevronDown size={13} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm agent-history-mini-btn"
                    title={t('agentHistory.collapseAllFolders')}
                    aria-label={t('agentHistory.collapseAllFolders')}
                    onClick={collapseAllFolders}
                  >
                    <ChevronRight size={13} />
                  </button>
                </>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm agent-history-mini-btn"
                title={t('agentHistory.newFolderBtn')}
                aria-label={t('agentHistory.newFolderBtn')}
                onClick={() => setFolderModalState({ mode: 'create', parentId: null })}
              >
                <FolderPlus size={14} />
              </button>
            </div>
          </div>
        </div>

        <div className="agent-history-list">
          {items.length === 0 && folders.length === 0 ? (
            <div className="agent-history-empty-inline">
              {isGlobalEmpty ? t('agentHistory.emptyTitle') : t('agentHistory.noMatchTitle')}
            </div>
          ) : folders.length === 0 ? (
            items.map((item) => renderConversationRow(item, 0))
          ) : (
            <>
              {folderTree.roots.map((node) => renderFolderNode(node, 0))}
              {(folderTree.unclassified.length > 0 || dragPayload !== null) && (
                <div className="agent-history-tree-group">
                  <div
                    className={`agent-history-folder-row is-unclassified ${
                      dropTargetId === ROOT_DROP_ID ? 'is-drop-target' : ''
                    }`}
                    onDragOver={(e) => {
                      if (!dragPayload) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      if (dropTargetId !== ROOT_DROP_ID) setDropTargetId(ROOT_DROP_ID);
                    }}
                    onDragLeave={() => {
                      if (dropTargetId === ROOT_DROP_ID) setDropTargetId(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      handleDropOnTarget(null);
                    }}
                  >
                    <button
                      type="button"
                      className="agent-history-folder-toggle"
                      aria-expanded={hasActiveFilter || !collapsedIds.has(ROOT_DROP_ID)}
                      onClick={() => toggleFolderCollapse(ROOT_DROP_ID)}
                    >
                      {!hasActiveFilter && collapsedIds.has(ROOT_DROP_ID) ? (
                        <ChevronRight size={13} />
                      ) : (
                        <ChevronDown size={13} />
                      )}
                      <span className="agent-history-folder-name">
                        {t('agentHistory.unclassifiedLabel')}
                      </span>
                      <span className="agent-history-folder-count">
                        {folderTree.unclassified.length}
                      </span>
                    </button>
                  </div>
                  {(hasActiveFilter || !collapsedIds.has(ROOT_DROP_ID)) && (
                    <div className="agent-history-tree-children">
                      {folderTree.unclassified.map((item) => renderConversationRow(item, 1))}
                    </div>
                  )}
                </div>
              )}
              {items.length === 0 && hasActiveFilter && (
                <div className="agent-history-empty-inline">{t('agentHistory.noMatchTitle')}</div>
              )}
            </>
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
              onClick={() => openImportModal(null)}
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
                {folders.length > 0 && (
                  <select
                    className="agent-history-folder-select"
                    aria-label={t('agentHistory.moveToFolderLabel')}
                    title={t('agentHistory.moveToFolderLabel')}
                    value={selectedSummary.folderId ?? ''}
                    onChange={(e) =>
                      void handleMoveConversations([selectedSummary.id], e.target.value || null)
                    }
                  >
                    <option value="">{t('agentHistory.unclassifiedOption')}</option>
                    {folderOptions.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.pathLabel}
                      </option>
                    ))}
                  </select>
                )}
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
          folders={folders}
          defaultFolderId={importDefaultFolderId}
          onFoldersChanged={reloadList}
          onClose={() => setShowImportModal(false)}
          onImported={reloadList}
        />
      )}

      {folderModalState && (
        <AgentFolderModal
          folders={folders}
          editingFolder={folderModalState.mode === 'edit' ? folderModalState.folder : null}
          defaultParentId={folderModalState.mode === 'create' ? folderModalState.parentId : null}
          onClose={() => setFolderModalState(null)}
          onSaved={reloadList}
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
