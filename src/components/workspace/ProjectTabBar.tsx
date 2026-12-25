import React from 'react';
import { Code2, Feather, Image as ImageIcon, LayoutGrid, MessageSquare, Mic, Music } from 'lucide-react';
import { TranslationKey } from '../../utils/i18n';
import { useT } from '../../utils/useI18n';
import { PROJECT_TABS, ProjectTab } from './workspaceTabs';

const TABS: Record<ProjectTab, { labelKey: TranslationKey; icon: React.ReactNode }> = {
  project: { labelKey: 'workspace.overview', icon: <LayoutGrid size={14} /> },
  chat: { labelKey: 'nav.chat', icon: <MessageSquare size={14} /> },
  image: { labelKey: 'nav.image', icon: <ImageIcon size={14} /> },
  audio: { labelKey: 'nav.audio', icon: <Mic size={14} /> },
  music: { labelKey: 'nav.music', icon: <Music size={14} /> },
  code: { labelKey: 'nav.code', icon: <Code2 size={14} /> },
  writing: { labelKey: 'nav.writing', icon: <Feather size={14} /> },
};

/** 目前專案底下的分頁：總覽與各種創作。 */
export const ProjectTabBar: React.FC<{
  activeTab: ProjectTab;
  onSelect: (tab: ProjectTab) => void;
}> = ({ activeTab, onSelect }) => {
  const { t } = useT();
  return (
    <nav className="workspace-tabs" aria-label={t('workspace.tabsAria')}>
      {PROJECT_TABS.map((tab) => (
        <button
          key={tab}
          type="button"
          className={`workspace-tab ${tab === activeTab ? 'active' : ''}`}
          aria-current={tab === activeTab ? 'page' : undefined}
          onClick={() => onSelect(tab)}
        >
          {TABS[tab].icon}
          <span>{t(TABS[tab].labelKey)}</span>
        </button>
      ))}
    </nav>
  );
};
