import React from 'react';
import {
  BookOpen,
  Folder,
  History,
  Monitor,
  Moon,
  Search,
  Settings,
  Sun,
  Terminal,
} from 'lucide-react';
import { MainTab } from '../store/useStudioStore';
import { Locale, ThemeMode, translate } from '../utils/i18n';
import { isProjectTab } from './workspace/workspaceTabs';

interface NavRailProps {
  activeTab: MainTab;
  setActiveTab: (tab: MainTab) => void;
  /** 對話與創作都在專案底下，由上層決定要開啟哪個分頁。 */
  onOpenProject: () => void;
  onOpenHome?: () => void;
  locale: Locale;
  themeMode: ThemeMode;
  onCycleTheme: () => void;
  onOpenCommandPalette: () => void;
}

const NAV_ITEMS: Array<{
  id: MainTab;
  labelKey: 'nav.project' | 'nav.rag' | 'nav.agentHistory' | 'nav.config' | 'nav.logs';
  icon: React.ReactNode;
}> = [
  { id: 'project', labelKey: 'nav.project', icon: <Folder size={18} /> },
  { id: 'rag', labelKey: 'nav.rag', icon: <BookOpen size={18} /> },
  { id: 'agent_history', labelKey: 'nav.agentHistory', icon: <History size={18} /> },
  { id: 'config', labelKey: 'nav.config', icon: <Settings size={18} /> },
  { id: 'logs', labelKey: 'nav.logs', icon: <Terminal size={18} /> },
];

export const NavRail: React.FC<NavRailProps> = ({
  activeTab,
  setActiveTab,
  onOpenProject,
  onOpenHome,
  locale,
  themeMode,
  onCycleTheme,
  onOpenCommandPalette,
}) => {
  const themeIcon =
    themeMode === 'light' ? (
      <Sun size={16} />
    ) : themeMode === 'system' ? (
      <Monitor size={16} />
    ) : (
      <Moon size={16} />
    );

  const themeTitle =
    themeMode === 'light'
      ? translate(locale, 'prefs.themeLight')
      : themeMode === 'system'
      ? translate(locale, 'prefs.themeSystem')
      : translate(locale, 'prefs.themeDark');

  return (
    <aside className="nav-rail" aria-label={translate(locale, 'nav.ariaLabel')}>
      <button
        type="button"
        className="nav-rail-brand"
        title="Gufo Studio"
        aria-label="Gufo Studio"
        onClick={() => (onOpenHome ? onOpenHome() : setActiveTab('project'))}
      >
        <span role="img" aria-hidden="true">
          🦉
        </span>
      </button>

      <nav className="nav-rail-tabs" role="tablist" aria-label={translate(locale, 'nav.ariaLabel')}>
        {NAV_ITEMS.map((item) => {
          const isProject = item.id === 'project';
          const isActive = isProject ? isProjectTab(activeTab) : activeTab === item.id;
          const label = translate(locale, item.labelKey);
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              aria-label={label}
              title={label}
              className={`nav-rail-btn ${isActive ? 'active' : ''}`}
              onClick={() => (isProject ? onOpenProject() : setActiveTab(item.id))}
            >
              <span className="nav-rail-icon">{item.icon}</span>
              <span className="nav-rail-label">{label}</span>
            </button>
          );
        })}
      </nav>

      <div className="nav-rail-footer">
        <button
          type="button"
          className="nav-rail-util-btn"
          onClick={onOpenCommandPalette}
          title={translate(locale, 'header.commandPalette')}
          aria-label={translate(locale, 'header.commandPalette')}
        >
          <Search size={16} />
        </button>
        <button
          type="button"
          className="nav-rail-util-btn"
          onClick={onCycleTheme}
          title={themeTitle}
          aria-label={themeTitle}
        >
          {themeIcon}
        </button>
      </div>
    </aside>
  );
};
