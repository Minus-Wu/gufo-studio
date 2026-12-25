import React, { useCallback, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useT } from '../../utils/useI18n';
import { getVisibleWorkspaceTabs } from '../../utils/workspaceTabPrefs';
import { PROJECT_TAB_META } from './workspaceTabMeta';
import { ProjectTab, WorkspaceTab } from './workspaceTabs';
import { WorkspaceTabsPopover } from './WorkspaceTabsEditor';

/** 目前專案底下的分頁：固定「總覽」，其餘創作項目支援拖曳排序與自訂顯示開關。 */
export const ProjectTabBar: React.FC<{
  activeTab: ProjectTab;
  onSelect: (tab: ProjectTab) => void;
}> = ({ activeTab, onSelect }) => {
  const { t } = useT();
  const prefs = useWorkspaceStore((s) => s.workspaceTabPrefs);
  const reorderWorkspaceTab = useWorkspaceStore((s) => s.reorderWorkspaceTab);

  const visibleTabs = getVisibleWorkspaceTabs(prefs);
  const hiddenCount = prefs.hidden.length;

  const [draggingTab, setDraggingTab] = useState<WorkspaceTab | null>(null);
  const [dragOverTab, setDragOverTab] = useState<WorkspaceTab | null>(null);
  const [customizeAnchor, setCustomizeAnchor] = useState<HTMLElement | null>(null);

  const closePopover = useCallback(() => setCustomizeAnchor(null), [setCustomizeAnchor]);

  return (
    <div className="workspace-tabbar">
      <nav className="workspace-tabs" aria-label={t('workspace.tabsAria')}>
        <button
          type="button"
          className={`workspace-tab ${activeTab === 'project' ? 'active' : ''}`}
          aria-current={activeTab === 'project' ? 'page' : undefined}
          onClick={() => onSelect('project')}
        >
          {PROJECT_TAB_META.project.icon}
          <span>{t(PROJECT_TAB_META.project.labelKey)}</span>
        </button>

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
          <span className="workspace-tab-hidden-badge" aria-label={t('workspace.tabsHiddenCount', { count: hiddenCount })}>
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
