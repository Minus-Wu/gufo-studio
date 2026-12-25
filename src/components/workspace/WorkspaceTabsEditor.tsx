import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowUp, GripVertical, RotateCcw } from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import {
  selectActiveProjectTabPrefs,
  useWorkspaceStore,
} from '../../store/useWorkspaceStore';
import { ProjectTabPrefs } from '../../types';
import { useT } from '../../utils/useI18n';
import {
  DEFAULT_PROJECT_TAB_PREFS,
  getVisibleProjectTabs,
  isDefaultProjectTabPrefs,
  moveProjectTab as computeMovedPrefs,
  normalizeProjectTabPrefs,
  reorderProjectTab as computeReorderedPrefs,
  resolveFallbackProjectTab,
  toggleProjectTabVisibility as computeToggledPrefs,
} from '../../utils/workspaceTabPrefs';
import { useToast } from '../ToastProvider';
import { PROJECT_TAB_META } from './workspaceTabMeta';
import { ProjectTab } from './workspaceTabs';

interface WorkspaceTabsEditorProps {
  compact?: boolean;
  /** 受控模式：傳入 value/onChange 時不直接寫入後端（供 ProjectManagerModal 使用）。 */
  value?: ProjectTabPrefs;
  onChange?: (next: ProjectTabPrefs) => void;
}

/** 單一專案內 7 個分頁（含「總覽」）的自由拖曳／箭頭排序與顯示開關編輯器。 */
export const WorkspaceTabsEditor: React.FC<WorkspaceTabsEditorProps> = ({
  compact = false,
  value,
  onChange,
}) => {
  const { t } = useT();
  const toast = useToast();
  const projects = useWorkspaceStore((s) => s.projects);
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId);
  const generalTabPrefs = useWorkspaceStore((s) => s.generalTabPrefs);
  const setProjectTabPrefs = useWorkspaceStore((s) => s.setProjectTabPrefs);

  const isControlled = value !== undefined && onChange !== undefined;
  const prefs = normalizeProjectTabPrefs(
    isControlled
      ? value
      : selectActiveProjectTabPrefs({ projects, activeProjectId, generalTabPrefs }),
  );
  const visibleTabs = getVisibleProjectTabs(prefs);

  const [draggingTab, setDraggingTab] = useState<ProjectTab | null>(null);
  const [dragOverTab, setDragOverTab] = useState<ProjectTab | null>(null);

  const isDefault = isDefaultProjectTabPrefs(prefs);
  const hiddenCount = prefs.hidden.length;

  const commit = (next: ProjectTabPrefs) => {
    const normalized = normalizeProjectTabPrefs(next);
    if (isControlled) {
      onChange(normalized);
      return;
    }
    const studio = useStudioStore.getState();
    const fallback = resolveFallbackProjectTab(studio.activeTab, normalized);
    if (fallback !== studio.activeTab) {
      studio.setActiveTab(fallback);
    }
    void setProjectTabPrefs(normalized).catch((err: unknown) => {
      toast.error(t('workspace.saveTabPrefsFailed', { error: String(err) }));
    });
  };

  return (
    <div className={`workspace-tabs-editor ${compact ? 'is-compact' : ''}`}>
      <p className="workspace-tabs-editor-hint">{t('workspace.customizeTabsHint')}</p>

      <div className="workspace-tabs-editor-list" role="list">
        {prefs.order.map((tab, idx) => {
          const meta = PROJECT_TAB_META[tab];
          const label = t(meta.labelKey);
          const isHidden = prefs.hidden.includes(tab);
          const isLastVisible = !isHidden && visibleTabs.length <= 1;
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
                const from = draggingTab ?? (e.dataTransfer.getData('text/plain') as ProjectTab);
                if (from && from !== tab) {
                  commit(computeReorderedPrefs(prefs, from, tab));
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
                  onClick={() => commit(computeMovedPrefs(prefs, tab, -1))}
                >
                  <ArrowUp size={13} />
                </button>
                <button
                  type="button"
                  className="workspace-tabs-order-btn"
                  disabled={idx === prefs.order.length - 1}
                  title={t('workspace.tabMoveDown', { name: label })}
                  aria-label={t('workspace.tabMoveDown', { name: label })}
                  onClick={() => commit(computeMovedPrefs(prefs, tab, 1))}
                >
                  <ArrowDown size={13} />
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={!isHidden}
                  aria-label={t('workspace.tabToggleVisibility', { name: label })}
                  disabled={isLastVisible}
                  title={isLastVisible ? t('workspace.tabMinOneHint') : undefined}
                  className={`workspace-switch ${!isHidden ? 'is-on' : ''}`}
                  onClick={() => commit(computeToggledPrefs(prefs, tab))}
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
          onClick={() => commit(DEFAULT_PROJECT_TAB_PREFS)}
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

/** 分頁列右側開啟的單一專案分頁自訂浮動面板。 */
export const WorkspaceTabsPopover: React.FC<WorkspaceTabsPopoverProps> = ({ anchor, onClose }) => {
  const { t } = useT();
  const projects = useWorkspaceStore((s) => s.projects);
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId);
  const projectName =
    projects.find((p) => p.id === activeProjectId)?.name ?? t('workspace.general');
  const title = t('workspace.customizeTabsFor', { name: projectName });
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
      aria-label={title}
      className="workspace-tabs-popover"
      style={{ top, right }}
    >
      <div className="workspace-tabs-popover-title">{title}</div>
      <WorkspaceTabsEditor compact />
    </div>,
    document.body,
  );
};
