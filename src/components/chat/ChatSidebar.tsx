import React, { useState } from 'react';
import {
  Check,
  Download,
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

interface ChatSidebarProps {
  sessions: ChatSessionSummary[];
  activeSessionId: string | null;
  searchQuery: string;
  isGenerating: boolean;
  onSearchChange: (q: string) => void;
  onSelectSession: (id: string) => void;
  onNewChat: () => void;
  onRenameSession: (id: string, newTitle: string) => void;
  onTogglePinSession: (id: string, pinned: boolean) => void;
  onDeleteSession: (id: string) => void;
  onExportSession: (id: string, format: 'markdown' | 'json') => void;
  onCollapse: () => void;
}

function formatRelativeTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export const ChatSidebar: React.FC<ChatSidebarProps> = ({
  sessions,
  activeSessionId,
  searchQuery,
  isGenerating,
  onSearchChange,
  onSelectSession,
  onNewChat,
  onRenameSession,
  onTogglePinSession,
  onDeleteSession,
  onExportSession,
  onCollapse,
}) => {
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
    <aside className="chat-sidebar" aria-label="對話管理側邊欄">
      <div className="chat-sidebar-header">
        <button
          type="button"
          className="btn btn-primary chat-new-btn"
          onClick={onNewChat}
          disabled={isGenerating}
          title="建立新對話"
        >
          <Plus size={14} />
          <span>新對話</span>
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-icon"
          onClick={onCollapse}
          title="收合對話列表"
          aria-label="收合對話列表"
        >
          <PanelLeftClose size={15} />
        </button>
      </div>

      <div className="chat-sidebar-search">
        <Search size={13} className="chat-search-icon" />
        <input
          type="text"
          className="chat-search-input"
          placeholder="搜尋對話標題或內容..."
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
        />
        {searchQuery && (
          <button
            type="button"
            className="chat-search-clear"
            onClick={() => onSearchChange('')}
            aria-label="清除搜尋"
          >
            <X size={12} />
          </button>
        )}
      </div>

      <div className="chat-session-list">
        {sessions.length === 0 ? (
          <div className="chat-sidebar-empty">
            <MessageSquare size={22} opacity={0.4} />
            <span>{searchQuery ? '找不到符合的對話' : '尚無儲存的對話紀錄'}</span>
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
                        title="確認"
                      >
                        <Check size={12} />
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="chat-session-title" title={s.title}>
                        {s.pinned && <Pin size={11} className="chat-pin-icon" />}
                        <span>{s.title}</span>
                      </div>
                      <span className="chat-session-time">{formatRelativeTime(s.updatedAt)}</span>
                    </>
                  )}
                </div>

                {!isEditing && (
                  <div className="chat-session-row-bottom">
                    <span className="chat-session-preview" title={s.preview}>
                      {s.preview || `${s.messageCount} 則訊息`}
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
                        title={s.pinned ? '取消釘選' : '釘選置頂'}
                      >
                        {s.pinned ? <PinOff size={12} /> : <Pin size={12} />}
                      </button>
                      <button
                        type="button"
                        className="chat-session-action-btn"
                        onClick={() => beginRename(s)}
                        disabled={isGenerating}
                        title="重新命名"
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        type="button"
                        className="chat-session-action-btn"
                        onClick={() => onExportSession(s.id, 'markdown')}
                        title="匯出 Markdown"
                      >
                        <Download size={12} />
                      </button>
                      <button
                        type="button"
                        className="chat-session-action-btn danger"
                        onClick={() => onDeleteSession(s.id)}
                        disabled={isGenerating}
                        title="刪除對話"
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
