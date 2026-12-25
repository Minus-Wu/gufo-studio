import React, { useCallback, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import {
  selectActiveProjectTabPrefs,
  useWorkspaceStore,
} from '../../store/useWorkspaceStore';
import { useT } from '../../utils/useI18n';
import { getVisibleProjectTabs } from '../../utils/workspaceTabPrefs';
import { useToast } from '../ToastProvider';
import { PROJECT_TAB_META } from './workspaceTabMeta';
import { ProjectTab } from './workspaceTabs';
import { WorkspaceTabsPopover } from './WorkspaceTabsEditor';

/** 目前專案底下的分頁：包含「總覽」在內全部 7 項皆支援拖曳排序與自訂顯示開關。 */
export const ProjectTabBar: React.FC<{
  activeTab: ProjectTab;
  onSelect: (tab: ProjectTab) => void;
}> = ({ activeTab, onSelect }) => {
  const { t } = useT();
  const toast = useToast();
  const projects = useWorkspaceStore((s) => s.projects);
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId);
  const generalTabPrefs = useWorkspaceStore((s) => s.generalTabPrefs);
  const reorderProjectTab = useWorkspaceStore((s) => s.reorderProjectTab);

  const prefs = selectActiveProjectTabPrefs({ projects, activeProjectId, generalTabPrefs });
  const visibleTabs = getVisibleProjectTabs(prefs);
  const hiddenCount = prefs.hidden.length;

  const [draggingTab, setDraggingTab] = useState<ProjectTab | null>(null);
  const [dragOverTab, setDragOverTab] = useState<ProjectTab | null>(null);
  const [customizeAnchor, setCustomizeAnchor] = useState<HTMLElement | null>(null);

  const closePopover = useCallback(() => setCustomizeAnchor(null), [setCustomizeAnchor]);

  return (
    <div className="workspace-tabbar">
      <nav className="workspace-tabs" aria-label={t('workspace.tabsAria')}>
        {visibleTabs.map((tab) => {
          const meta = PROJECT_TAB_META[tab];
          const isDragging = draggingTab === tab;
          const isDragOver = dragOverTab === tab && draggingTab !== null && draggingTab !== tab;
          return (
            <button
              key={tab}
              type="button"
              draggable
              title={t('workspace.customizeTabsDragHint')}
              className={`workspace-tab ${tab === activeTab ? 'active' : ''} ${
                isDragging ? 'is-dragging' : ''
              } ${isDragOver ? 'is-drag-over' : ''}`}
              aria-current={tab === activeTab ? 'page' : undefined}
              onClick={() => onSelect(tab)}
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
                  void reorderProjectTab(from, tab).catch((err: unknown) => {
                    toast.error(t('workspace.saveTabPrefsFailed', { error: String(err) }));
                  });
                }
                setDraggingTab(null);
                setDragOverTab(null);
              }}
              onDragEnd={() => {
                setDraggingTab(null);
                setDragOverTab(null);
              }}
            >
              {meta.icon}
              <span>{t(meta.labelKey)}</span>
            </button>
          );
        })}
      </nav>

      <button
        type="button"
        className={`workspace-tab-customize-btn ${customizeAnchor ? 'active' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={Boolean(customizeAnchor)}
        aria-label={t('workspace.customizeTabs')}
        title={t('workspace.customizeTabs')}
        onClick={(e) => {
          const anchor = e.currentTarget;
          setCustomizeAnchor((prev) => (prev ? null : anchor));
        }}
      >
        <SlidersHorizontal size={14} />
        {hiddenCount > 0 && (
          <span
            className="workspace-tab-hidden-badge"
            aria-label={t('workspace.tabsHiddenCount', { count: hiddenCount })}
          >
            {hiddenCount}
          </span>
        )}
      </button>

      {customizeAnchor && (
        <WorkspaceTabsPopover anchor={customizeAnchor} onClose={closePopover} />
      )}
    </div>
  );
};
