import React, { useState } from 'react';
import {
  Check,
  Copy,
  Download,
  FolderInput,
  FolderPlus,
  MessageSquare,
  PanelLeftClose,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { ChatSessionSummary } from '../../types';
import { formatRelativeTime } from '../../utils/formatTime';
import { useT } from '../../utils/useI18n';
import { isImeComposing } from '../../utils/keyboard';
import { isSharedAcrossProjects } from '../../utils/projectMembers';

interface ChatSidebarProps {
  sessions: ChatSessionSummary[];
  activeSessionId: string | null;
  searchQuery: string;
  isGenerating: boolean;
  /** 目前位於專案中，沒有對話時的說明不同。 */
  inProject?: boolean;
  onSearchChange: (q: string) => void;
  onSelectSession: (id: string) => void;
  onNewChat: () => void;
  onRenameSession: (id: string, newTitle: string) => void;
  onTogglePinSession: (id: string, pinned: boolean) => void;
  onDeleteSession: (id: string) => void;
  /** 沒有其他專案可以移動時不提供。 */
  onMoveSession?: (session: ChatSessionSummary) => void;
  /** 沒有其他專案可以複製時不提供。 */
  onCopySession?: (session: ChatSessionSummary) => void;
  /** 沒有其他專案可以共享時不提供。 */
  onManageProjectsSession?: (session: ChatSessionSummary) => void;
  onExportSession: (id: string, format: 'markdown' | 'json') => void;
  onCollapse: () => void;
}


export const ChatSidebar: React.FC<ChatSidebarProps> = ({
  sessions,
  activeSessionId,
  searchQuery,
  isGenerating,
  inProject = false,
  onSearchChange,
  onSelectSession,
  onNewChat,
  onRenameSession,
  onTogglePinSession,
  onDeleteSession,
  onMoveSession,
  onCopySession,
  onManageProjectsSession,
  onExportSession,
  onCollapse,
}) => {
  const { t } = useT();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');

  const beginRename = (s: ChatSessionSummary) => {
    setEditingId(s.id);
    setEditingTitle(s.title);
  };

  const commitRename = () => {
    if (editingId) {
      const trimmed = editingTitle.trim();
      if (trimmed) {
        onRenameSession(editingId, trimmed);
      }
      setEditingId(null);
      setEditingTitle('');
    }
  };

  return (
    <aside className="chat-sidebar" aria-label={t('chat.sidebarAria')}>
      <div className="chat-sidebar-header">
        <button
          type="button"
          className="btn btn-primary chat-new-btn"
          onClick={onNewChat}
          disabled={isGenerating}
          title={t('chat.newChatTitle')}
        >
          <Plus size={14} />
          <span>{t('chat.newChat')}</span>
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-icon"
          onClick={onCollapse}
          title={t('chat.collapseSidebar')}
          aria-label={t('chat.collapseSidebar')}
        >
          <PanelLeftClose size={15} />
        </button>
      </div>

      <div className="chat-sidebar-search">
        <Search size={13} className="chat-search-icon" />
        <input
          type="text"
          className="chat-search-input"
          placeholder={t('chat.searchPlaceholder')}
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
        />
        {searchQuery && (
          <button
            type="button"
            className="chat-search-clear"
            onClick={() => onSearchChange('')}
            aria-label={t('chat.clearSearch')}
          >
            <X size={12} />
          </button>
        )}
      </div>

      <div className="chat-session-list">
        {sessions.length === 0 ? (
          <div className="chat-sidebar-empty">
            <MessageSquare size={22} opacity={0.4} />
            <span>
              {t(
                searchQuery ? 'chat.emptySearch' : inProject ? 'chat.emptyProject' : 'chat.emptyList',
              )}
            </span>
          </div>
        ) : (
          sessions.map((s) => {
            const isActive = s.id === activeSessionId;
            const isEditing = editingId === s.id;
            return (
              <div
                key={s.id}
                className={`chat-session-item ${isActive ? 'active' : ''}`}
                onClick={() => {
                  if (!isEditing && !isGenerating && s.id !== activeSessionId) {
                    onSelectSession(s.id);
                  }
                }}
              >
                <div className="chat-session-row-top">
                  {isEditing ? (
                    <div
                      className="chat-session-rename"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="text"
                        className="chat-rename-input"
                        value={editingTitle}
                        autoFocus
                        onChange={(e) => setEditingTitle(e.target.value)}
                        onKeyDown={(e) => {
                          if (isImeComposing(e)) return;
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            commitRename();
                          } else if (e.key === 'Escape') {
                            setEditingId(null);
                          }
                        }}
                        onBlur={commitRename}
                      />
                      <button
                        type="button"
                        className="chat-session-action-btn"
                        onClick={commitRename}
                        title={t('common.confirm')}
                      >
                        <Check size={12} />
                      </button>
                    </div>
                  ) : (
                    <>
                      {/* 點擊會冒泡到外層選取對話，這裡不可再加 onClick */}
                      <button
                        type="button"
                        className="chat-session-title"
                        title={s.title}
                        aria-current={isActive ? 'true' : undefined}
                      >
                        {s.pinned && <Pin size={11} className="chat-pin-icon" />}
                        <span>{s.title}</span>
                      </button>
                      {isSharedAcrossProjects(s.projectIds) && (
                        <span
                          className="shared-project-badge"
                          title={t('workspace.sharedBadgeTooltip', {
                            count: s.projectIds!.length,
                          })}
                        >
                          {t('workspace.sharedBadge', { count: s.projectIds!.length })}
                        </span>
                      )}
                      <span className="chat-session-time">{formatRelativeTime(s.updatedAt)}</span>
                    </>
                  )}
                </div>

                {!isEditing && (
                  <div className="chat-session-row-bottom">
                    <span className="chat-session-preview" title={s.preview}>
                      {s.preview || t('chat.messageCount', { count: s.messageCount })}
                    </span>
                    <div
                      className="chat-session-actions"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="chat-session-action-btn"
                        onClick={() => onTogglePinSession(s.id, !s.pinned)}
                        disabled={isGenerating}
                        title={s.pinned ? t('chat.unpin') : t('chat.pin')}
                      >
                        {s.pinned ? <PinOff size={12} /> : <Pin size={12} />}
                      </button>
                      <button
                        type="button"
                        className="chat-session-action-btn"
                        onClick={() => beginRename(s)}
                        disabled={isGenerating}
                        title={t('chat.rename')}
                      >
                        <Pencil size={12} />
                      </button>
                      {onMoveSession && (
                        <button
                          type="button"
                          className="chat-session-action-btn"
                          onClick={() => onMoveSession(s)}
                          disabled={isGenerating}
                          title={t('workspace.move')}
                        >
                          <FolderInput size={12} />
                        </button>
                      )}
                      {onManageProjectsSession && (
                        <button
                          type="button"
                          className="chat-session-action-btn"
                          onClick={() => onManageProjectsSession(s)}
                          disabled={isGenerating}
                          title={t('workspace.addToProjects')}
                          aria-label={t('workspace.addToProjects')}
                        >
                          <FolderPlus size={12} />
                        </button>
                      )}
                      {onCopySession && (
                        <button
                          type="button"
                          className="chat-session-action-btn"
                          onClick={() => onCopySession(s)}
                          disabled={isGenerating}
                          title={t('workspace.copy')}
                          aria-label={t('workspace.copy')}
                        >
                          <Copy size={12} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="chat-session-action-btn"
                        onClick={() => onExportSession(s.id, 'markdown')}
                        title={t('chat.exportMarkdown')}
                      >
                        <Download size={12} />
                      </button>
                      <button
                        type="button"
                        className="chat-session-action-btn danger"
                        onClick={() => onDeleteSession(s.id)}
                        disabled={isGenerating}
                        title={t('chat.deleteSession')}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
};
