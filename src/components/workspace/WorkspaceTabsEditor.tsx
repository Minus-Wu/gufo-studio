import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowUp, GripVertical, RotateCcw } from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useT } from '../../utils/useI18n';
import {
  isDefaultWorkspaceTabPrefs,
  resolveFallbackProjectTab,
  toggleWorkspaceTabVisibility as computeToggledPrefs,
} from '../../utils/workspaceTabPrefs';
import { PROJECT_TAB_META } from './workspaceTabMeta';
import { WorkspaceTab } from './workspaceTabs';

/** 可自由拖曳／箭頭排序與切換顯示的創作項目清單（共用於分頁列彈窗與偏好設定）。 */
export const WorkspaceTabsEditor: React.FC<{ compact?: boolean }> = ({ compact = false }) => {
  const { t } = useT();
  const prefs = useWorkspaceStore((s) => s.workspaceTabPrefs);
  const moveWorkspaceTab = useWorkspaceStore((s) => s.moveWorkspaceTab);
  const reorderWorkspaceTab = useWorkspaceStore((s) => s.reorderWorkspaceTab);
  const toggleWorkspaceTabVisibility = useWorkspaceStore((s) => s.toggleWorkspaceTabVisibility);
  const resetWorkspaceTabPrefs = useWorkspaceStore((s) => s.resetWorkspaceTabPrefs);

  const [draggingTab, setDraggingTab] = useState<WorkspaceTab | null>(null);
  const [dragOverTab, setDragOverTab] = useState<WorkspaceTab | null>(null);

  const isDefault = isDefaultWorkspaceTabPrefs(prefs);
  const hiddenCount = prefs.hidden.length;

  const handleToggle = (tab: WorkspaceTab) => {
    const nextPrefs = computeToggledPrefs(prefs, tab);
    toggleWorkspaceTabVisibility(tab);
    const studio = useStudioStore.getState();
    const fallback = resolveFallbackProjectTab(studio.activeTab, nextPrefs);
    if (fallback !== studio.activeTab) {
      studio.setActiveTab(fallback);
    }
  };

  return (
    <div className={`workspace-tabs-editor ${compact ? 'is-compact' : ''}`}>
      <p className="workspace-tabs-editor-hint">{t('workspace.customizeTabsHint')}</p>

      <div className="workspace-tabs-editor-list" role="list">
        {prefs.order.map((tab, idx) => {
          const meta = PROJECT_TAB_META[tab];
          const label = t(meta.labelKey);
          const isHidden = prefs.hidden.includes(tab);
          const isDragging = draggingTab === tab;
          const isDragOver = dragOverTab === tab && draggingTab !== null && draggingTab !== tab;

          return (
            <div
              key={tab}
              role="listitem"
              draggable
              className={`workspace-tabs-editor-row ${isHidden ? 'is-hidden' : ''} ${
                isDragging ? 'is-dragging' : ''
              } ${isDragOver ? 'is-drag-over' : ''}`}
              onDragStart={(e) => {
                setDraggingTab(tab);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', tab);
              }}
              onDragOver={(e) => {
                if (!draggingTab || draggingTab === tab) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dragOverTab !== tab) setDragOverTab(tab);
              }}
              onDragLeave={() => {
                if (dragOverTab === tab) setDragOverTab(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                const from = draggingTab ?? (e.dataTransfer.getData('text/plain') as WorkspaceTab);
                if (from && from !== tab) {
                  reorderWorkspaceTab(from, tab);
                }
                setDraggingTab(null);
                setDragOverTab(null);
              }}
              onDragEnd={() => {
                setDraggingTab(null);
                setDragOverTab(null);
              }}
            >
              <span className="workspace-tabs-drag-handle" aria-hidden="true">
                <GripVertical size={14} />
              </span>
              <span className="workspace-tabs-item-icon">{meta.icon}</span>
              <span className="workspace-tabs-item-name">{label}</span>

              <div className="workspace-tabs-row-controls">
                <button
                  type="button"
                  className="workspace-tabs-order-btn"
                  disabled={idx === 0}
                  title={t('workspace.tabMoveUp', { name: label })}
                  aria-label={t('workspace.tabMoveUp', { name: label })}
                  onClick={() => moveWorkspaceTab(tab, -1)}
                >
                  <ArrowUp size={13} />
                </button>
                <button
                  type="button"
                  className="workspace-tabs-order-btn"
                  disabled={idx === prefs.order.length - 1}
                  title={t('workspace.tabMoveDown', { name: label })}
                  aria-label={t('workspace.tabMoveDown', { name: label })}
                  onClick={() => moveWorkspaceTab(tab, 1)}
                >
                  <ArrowDown size={13} />
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={!isHidden}
                  aria-label={t('workspace.tabToggleVisibility', { name: label })}
                  className={`workspace-switch ${!isHidden ? 'is-on' : ''}`}
                  onClick={() => handleToggle(tab)}
                >
                  <span className="workspace-switch-thumb" />
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <div className="workspace-tabs-editor-footer">
        <span className="workspace-tabs-hidden-summary">
          {hiddenCount > 0 ? t('workspace.tabsHiddenCount', { count: hiddenCount }) : ''}
        </span>
        <button
          type="button"
          className="btn-secondary-sm"
          disabled={isDefault}
          onClick={resetWorkspaceTabPrefs}
        >
          <RotateCcw size={12} />
          <span>{t('workspace.resetTabs')}</span>
        </button>
      </div>
    </div>
  );
};

interface WorkspaceTabsPopoverProps {
  anchor: HTMLElement;
  onClose: () => void;
}

/** 分頁列右側開啟的自訂創作項目浮動面板。 */
export const WorkspaceTabsPopover: React.FC<WorkspaceTabsPopoverProps> = ({ anchor, onClose }) => {
  const { t } = useT();
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || anchor.contains(target)) return;
      onClose();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        anchor.focus();
      }
    };
    const handleResize = () => onClose();
    const handleScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && popoverRef.current?.contains(target)) return;
      onClose();
    };

    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleResize);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [anchor, onClose]);

  const rect = anchor.getBoundingClientRect();
  const top = rect.bottom + 6;
  const right = Math.max(8, window.innerWidth - rect.right);

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={t('workspace.customizeTabs')}
      className="workspace-tabs-popover"
      style={{ top, right }}
    >
      <div className="workspace-tabs-popover-title">{t('workspace.customizeTabs')}</div>
      <WorkspaceTabsEditor compact />
    </div>,
    document.body,
  );
};
