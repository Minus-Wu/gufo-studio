import React from 'react';
import {
  BookOpen,
  Image as ImageIcon,
  Languages,
  MessageSquare,
  Mic,
  Music,
  Monitor,
  Moon,
  Search,
  Settings,
  Sun,
  Terminal,
} from 'lucide-react';
import { MainTab } from '../store/useStudioStore';
import { Locale, ThemeMode, translate } from '../utils/i18n';

interface NavRailProps {
  activeTab: MainTab;
  setActiveTab: (tab: MainTab) => void;
  locale: Locale;
  themeMode: ThemeMode;
  onCycleTheme: () => void;
  onToggleLocale: () => void;
  onOpenCommandPalette: () => void;
}

const NAV_ITEMS: Array<{
  id: MainTab;
  labelKey:
    | 'nav.chat'
    | 'nav.image'
    | 'nav.audio'
    | 'nav.music'
    | 'nav.rag'
    | 'nav.config'
    | 'nav.logs';
  icon: React.ReactNode;
}> = [
  { id: 'chat', labelKey: 'nav.chat', icon: <MessageSquare size={18} /> },
  { id: 'image', labelKey: 'nav.image', icon: <ImageIcon size={18} /> },
  { id: 'audio', labelKey: 'nav.audio', icon: <Mic size={18} /> },
  { id: 'music', labelKey: 'nav.music', icon: <Music size={18} /> },
  { id: 'rag', labelKey: 'nav.rag', icon: <BookOpen size={18} /> },
  { id: 'config', labelKey: 'nav.config', icon: <Settings size={18} /> },
  { id: 'logs', labelKey: 'nav.logs', icon: <Terminal size={18} /> },
];

export const NavRail: React.FC<NavRailProps> = ({
  activeTab,
  setActiveTab,
  locale,
  themeMode,
  onCycleTheme,
  onToggleLocale,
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
        onClick={() => setActiveTab('chat')}
      >
        <span role="img" aria-hidden="true">
          🦉
        </span>
      </button>

      <nav className="nav-rail-tabs" role="tablist" aria-label={translate(locale, 'nav.ariaLabel')}>
        {NAV_ITEMS.map((item) => {
          const isActive = activeTab === item.id;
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
              onClick={() => setActiveTab(item.id)}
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
        <button
          type="button"
          className="nav-rail-util-btn nav-rail-locale-btn"
          onClick={onToggleLocale}
          title={translate(locale, 'prefs.languageLabel')}
          aria-label={translate(locale, 'prefs.languageLabel')}
        >
          <Languages size={14} />
          <span>{locale === 'en' ? '繁' : 'EN'}</span>
        </button>
      </div>
    </aside>
  );
};
