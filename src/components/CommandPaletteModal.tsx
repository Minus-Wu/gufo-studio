import React, { useMemo, useState } from 'react';
import {
  Search,
  MessageSquare,
  Image as ImageIcon,
  Mic,
  Music,
  Code2,
  Feather,
  BookOpen,
  History,
  Settings,
  Terminal,
  Gauge,
  Sun,
  Moon,
  Monitor,
  Play,
  Square,
  Cpu,
  Columns2,
  EyeOff,
  Folder,
  Layers,
  Lock,
  LockOpen,
  X,
} from 'lucide-react';
import { EnvironmentSummary, Project } from '../types';
import { ConfigSubTab, MainTab } from '../store/useStudioStore';
import { ENGINE_PAGE_TABS, ENGINE_PAGES } from '../engines/registry';
import { Locale, ThemeMode, translate } from '../utils/i18n';
import { isImeComposing } from '../utils/keyboard';
import { PROJECT_TABS, ProjectTab, WorkspaceTab } from './workspace/workspaceTabs';

interface CommandPaletteModalProps {
  onClose: () => void;
  locale: Locale;
  themeMode: ThemeMode;
  serverRunning: boolean;
  onSelectTab: (tab: MainTab) => void;
  onSelectConfigSubTab: (subTab: ConfigSubTab) => void;
  onOpenBenchmark: () => void;
  onCycleTheme: () => void;
  onStartServer: () => void;
  onStopServer: () => void;
  onRefreshHardware: () => void;
  projects: Project[];
  activeProjectId: string | null;
  incognito: boolean;
  onSwitchProject: (id: string | null) => void;
  onToggleIncognito: () => void;
  environments?: EnvironmentSummary[];
  activeEnvironmentId?: string;
  onOpenEnvironmentManager?: () => void;
  onSwitchEnvironment?: (targetId: string) => void;
  onLockCurrentEnvironment?: () => void;
  visibleProjectTabs?: ProjectTab[];
  codeSplitView?: boolean;
  onToggleCodeSplitView?: () => void;
}

interface PaletteCommand {
  id: string;
  group: 'nav' | 'config' | 'actions';
  title: string;
  subtitle?: string;
  keywords: string;
  shortcut?: string;
  icon: React.ReactNode;
  run: () => void;
}

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  onClose,
  locale,
  themeMode,
  serverRunning,
  onSelectTab,
  onSelectConfigSubTab,
  onOpenBenchmark,
  onCycleTheme,
  onStartServer,
  onStopServer,
  onRefreshHardware,
  projects,
  activeProjectId,
  incognito,
  onSwitchProject,
  onToggleIncognito,
  environments = [],
  activeEnvironmentId = 'public',
  onOpenEnvironmentManager,
  onSwitchEnvironment,
  onLockCurrentEnvironment,
  visibleProjectTabs,
  codeSplitView = false,
  onToggleCodeSplitView,
}) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  const commands = useMemo<PaletteCommand[]>(() => {
    const themeIcon =
      themeMode === 'light' ? (
        <Sun size={15} />
      ) : themeMode === 'system' ? (
        <Monitor size={15} />
      ) : (
        <Moon size={15} />
      );
    const activeProjectTabs: readonly ProjectTab[] = visibleProjectTabs ?? PROJECT_TABS;
    const activeWorkspaceTabs = activeProjectTabs.filter(
      (tab): tab is WorkspaceTab => tab !== 'project',
    );
    const shortcutOrder: MainTab[] = [...activeProjectTabs, 'rag', 'agent_history', 'config', 'logs'];
    const shortcutOf = (tab: MainTab): string | undefined => {
      const idx = shortcutOrder.indexOf(tab);
      return idx >= 0 && idx <= 9 ? `Alt+${idx}` : undefined;
    };
    const workspaceNavMeta: Record<
      WorkspaceTab,
      { keywords: string; icon: React.ReactNode }
    > = {
      chat: { keywords: 'chat 對話 llm workbench', icon: <MessageSquare size={15} /> },
      image: { keywords: 'image 圖片 圖庫 生圖 studio qwen-image', icon: <ImageIcon size={15} /> },
      audio: { keywords: 'audio voice 語音 asr tts', icon: <Mic size={15} /> },
      music: { keywords: 'music yue2 song 音樂 12229', icon: <Music size={15} /> },
      code: {
        keywords: 'code workspace git diff editor terminal 程式 開發',
        icon: <Code2 size={15} />,
      },
      writing: {
        keywords: 'writing novel book article markdown lorebook 文本 小說 創作 章節 設定集 文稿',
        icon: <Feather size={15} />,
      },
    };

    return [
      ...activeWorkspaceTabs.map(
        (tab): PaletteCommand => ({
          id: `nav-${tab}`,
          group: 'nav',
          title: `${translate(locale, `nav.${tab}`)}${translate(locale, `nav.${tab}Sub`)}`,
          keywords: workspaceNavMeta[tab].keywords,
          shortcut: shortcutOf(tab),
          icon: workspaceNavMeta[tab].icon,
          run: () => onSelectTab(tab),
        }),
      ),
      ...(activeProjectTabs.includes('project')
        ? [
            {
              id: 'nav-project',
              group: 'nav' as const,
              title: translate(locale, 'cmd.projectOverview'),
              keywords: 'project workspace overview 專案 總覽',
              shortcut: shortcutOf('project'),
              icon: <Folder size={15} />,
              run: () => onSelectTab('project'),
            },
          ]
        : []),
      {
        id: 'nav-rag',
        group: 'nav',
        title: `${translate(locale, 'nav.rag')}${translate(locale, 'nav.ragSub')}`,
        keywords: 'rag 知識庫 knowledge base vector',
        shortcut: shortcutOf('rag'),
        icon: <BookOpen size={15} />,
        run: () => onSelectTab('rag'),
      },
      {
        id: 'nav-agent-history',
        group: 'nav',
        title: `${translate(locale, 'nav.agentHistory')}${translate(locale, 'nav.agentHistorySub')}`,
        keywords: 'antigravity import history 外部對話 匯入 交接 接續',
        shortcut: shortcutOf('agent_history'),
        icon: <History size={15} />,
        run: () => onSelectTab('agent_history'),
      },
      {
        id: 'nav-config',
        group: 'nav',
        title: `${translate(locale, 'nav.config')}${translate(locale, 'nav.configSub')}`,
        keywords: 'config settings 配置 設定',
        shortcut: shortcutOf('config'),
        icon: <Settings size={15} />,
        run: () => onSelectTab('config'),
      },
      {
        id: 'nav-logs',
        group: 'nav',
        title: `${translate(locale, 'nav.logs')}${translate(locale, 'nav.logsSub')}`,
        keywords: 'logs telemetry 日誌 遙測 硬體',
        shortcut: shortcutOf('logs'),
        icon: <Terminal size={15} />,
        run: () => onSelectTab('logs'),
      },
      {
        id: 'nav-benchmark',
        group: 'nav',
        title: translate(locale, 'cmd.openBenchmark'),
        keywords: 'benchmark bench 基準測試 ttft prefill decode speed',
        icon: <Gauge size={15} />,
        run: () => onOpenBenchmark(),
      },
      {
        id: 'cfg-model',
        group: 'config',
        title: locale === 'en' ? 'Language Engine Config (LLM)' : '語言引擎配置 (LLM)',
        keywords: 'model llm primary chat language 語言引擎 對話引擎 主引擎 主模型 mtp dflash',
        icon: <Settings size={15} />,
        run: () => onSelectConfigSubTab('model'),
      },
      ...ENGINE_PAGE_TABS.map((tab): PaletteCommand => {
        const { titleKey, icon: Icon, keywords } = ENGINE_PAGES[tab];
        return {
          id: `cfg-${tab}`,
          group: 'config',
          title: translate(locale, 'cmd.engineConfig', { engine: translate(locale, titleKey) }),
          keywords,
          icon: <Icon size={15} />,
          run: () => onSelectConfigSubTab(tab),
        };
      }),
      {
        id: 'cfg-mcp-tools',
        group: 'config',
        title: locale === 'en' ? 'Agent Tools & MCP Servers' : '工具與 MCP 連線管理 (Tools & MCP)',
        keywords: 'mcp tools agent tool calling stdio http 工具',
        icon: <Settings size={15} />,
        run: () => onSelectConfigSubTab('mcp_tools'),
      },
      {
        id: 'cfg-hub',
        group: 'config',
        title: locale === 'en' ? 'Model Hub & Downloader' : '模型中心與下載 (Model Hub)',
        keywords: 'model hub download 模型 下載 huggingface',
        icon: <BookOpen size={15} />,
        run: () => onSelectConfigSubTab('model_hub'),
      },
      {
        id: 'cfg-server',
        group: 'config',
        title: locale === 'en' ? 'Server, Cache & HTTPS Proxy' : '伺服器、快取與 HTTPS 代理',
        keywords: 'server https proxy cache gufo-cache 伺服器 快取',
        icon: <Terminal size={15} />,
        run: () => onSelectConfigSubTab('server'),
      },
      {
        id: 'cfg-api',
        group: 'config',
        title: locale === 'en' ? 'API Guide & Agent Gateway' : 'API 串接與 Agent 閘道指南',
        keywords: 'api guide gateway openai anthropic responses x-api-key',
        icon: <Cpu size={15} />,
        run: () => onSelectConfigSubTab('api_guide'),
      },
      {
        id: 'cfg-prefs',
        group: 'config',
        title: locale === 'en' ? 'Preferences (Theme & Shortcuts)' : '偏好設定（主題與快捷鍵）',
        keywords: 'preferences theme dark light shortcuts 偏好 主題 快捷鍵',
        icon: <Settings size={15} />,
        run: () => onSelectConfigSubTab('preferences'),
      },
      {
        id: 'act-incognito',
        group: 'actions',
        title: translate(locale, incognito ? 'workspace.incognitoOff' : 'cmd.incognitoOn'),
        keywords: 'incognito private 無痕 隱私',
        icon: <EyeOff size={15} />,
        run: () => onToggleIncognito(),
      },
      ...(onLockCurrentEnvironment
        ? [
            {
              id: 'act-env-lock',
              group: 'actions' as const,
              title: translate(locale, 'env.cmdLock'),
              keywords: 'environment lock public 環境 鎖定 公開 密碼',
              shortcut: 'Ctrl+Shift+L',
              icon: <LockOpen size={15} />,
              run: () => onLockCurrentEnvironment(),
            },
          ]
        : []),
      ...(onOpenEnvironmentManager
        ? [
            {
              id: 'act-env-manage',
              group: 'actions' as const,
              title: translate(locale, 'env.cmdManage'),
              keywords: 'environment manage create password 環境 管理 新增 密碼',
              icon: <Layers size={15} />,
              run: () => onOpenEnvironmentManager(),
            },
          ]
        : []),
      ...(onSwitchEnvironment
        ? environments
            .filter((env) => env.id !== activeEnvironmentId)
            .map(
              (env): PaletteCommand => ({
                id: `act-env-switch-${env.id}`,
                group: 'actions',
                title: translate(locale, 'env.cmdSwitchTo', { name: env.name }),
                keywords: 'environment switch 環境 切換',
                icon: env.hasPassword ? <Lock size={15} /> : <Layers size={15} />,
                run: () => onSwitchEnvironment(env.id),
              }),
            )
        : []),
      ...(onToggleCodeSplitView
        ? [
            {
              id: 'act-code-split',
              group: 'actions' as const,
              title: translate(locale, codeSplitView ? 'code.splitExit' : 'cmd.codeSplit'),
              keywords: 'split code chat 並排 分欄 雙欄',
              shortcut: 'Ctrl+\\',
              icon: <Columns2 size={15} />,
              run: () => onToggleCodeSplitView(),
            },
          ]
        : []),
      ...[{ id: null, name: translate(locale, 'workspace.general') }, ...projects]
        .filter((p) => p.id !== activeProjectId)
        .map(
          (p): PaletteCommand => ({
            id: `act-project-${p.id ?? 'general'}`,
            group: 'actions',
            title: translate(locale, 'workspace.switchTo', { name: p.name }),
            keywords: 'project workspace 專案 切換',
            icon: <Folder size={15} />,
            run: () => onSwitchProject(p.id),
          }),
        ),
      {
        id: 'act-theme',
        group: 'actions',
        title: translate(locale, 'cmd.toggleTheme'),
        subtitle: themeMode.toUpperCase(),
        keywords: 'theme dark light system 主題 深色 淺色',
        icon: themeIcon,
        run: () => onCycleTheme(),
      },
      {
        id: 'act-server',
        group: 'actions',
        title: serverRunning
          ? translate(locale, 'cmd.stopServer')
          : translate(locale, 'cmd.startServer'),
        keywords: 'server start stop 啟動 停止 伺服器',
        icon: serverRunning ? <Square size={15} /> : <Play size={15} />,
        run: () => (serverRunning ? onStopServer() : onStartServer()),
      },
      {
        id: 'act-hw',
        group: 'actions',
        title: translate(locale, 'cmd.refreshHardware'),
        keywords: 'hardware uma ram gpu telemetry 硬體 遙測 記憶體',
        icon: <Cpu size={15} />,
        run: () => onRefreshHardware(),
      },
    ];
  }, [
      locale,
      themeMode,
      serverRunning,
      onSelectTab,
      onSelectConfigSubTab,
      onOpenBenchmark,
      onCycleTheme,
      onStartServer,
      onStopServer,
      onRefreshHardware,
      codeSplitView,
      onToggleCodeSplitView,
      projects,
      activeProjectId,
      incognito,
      onSwitchProject,
      onToggleIncognito,
      environments,
      activeEnvironmentId,
      onOpenEnvironmentManager,
      onSwitchEnvironment,
      onLockCurrentEnvironment,
      visibleProjectTabs,
    ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (cmd) =>
        cmd.title.toLowerCase().includes(q) ||
        cmd.keywords.toLowerCase().includes(q) ||
        (cmd.subtitle?.toLowerCase().includes(q) ?? false),
    );
  }, [commands, query]);

  const safeActiveIndex = filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : 0;

  const executeItem = (item: PaletteCommand | undefined) => {
    if (!item) return;
    item.run();
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (isImeComposing(e)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex((safeActiveIndex + 1) % filtered.length);
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex((safeActiveIndex - 1 + filtered.length) % filtered.length);
      }
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      executeItem(filtered[safeActiveIndex]);
    }
  };

  const groupLabel = (group: PaletteCommand['group']) => {
    if (group === 'nav') return translate(locale, 'cmd.groupNav');
    if (group === 'config') return translate(locale, 'cmd.groupConfig');
    return translate(locale, 'cmd.groupActions');
  };

  return (
    <div
      className="cmd-palette-overlay"
      onClick={onClose}
      onKeyDown={handleKeyDown}
    >
      <div
        className="cmd-palette-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={translate(locale, 'header.commandPalette')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="cmd-palette-search-row">
          <Search size={16} className="cmd-palette-search-icon" />
          <input
            type="text"
            autoFocus
            className="cmd-palette-input"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            placeholder={translate(locale, 'cmd.placeholder')}
            aria-label={translate(locale, 'cmd.placeholder')}
          />
          <button
            type="button"
            className="cmd-palette-close-btn"
            onClick={onClose}
            aria-label={translate(locale, 'cmd.hintClose')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="cmd-palette-list" role="listbox">
          {filtered.length === 0 ? (
            <div className="cmd-palette-empty">{translate(locale, 'cmd.empty')}</div>
          ) : (
            filtered.map((item, idx) => {
              const showGroup = idx === 0 || filtered[idx - 1].group !== item.group;
              const isSelected = idx === safeActiveIndex;
              return (
                <React.Fragment key={item.id}>
                  {showGroup && (
                    <div className="cmd-palette-group-label">{groupLabel(item.group)}</div>
                  )}
                  <button
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`cmd-palette-item ${isSelected ? 'active' : ''}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => executeItem(item)}
                  >
                    <span className="cmd-palette-item-icon">{item.icon}</span>
                    <span className="cmd-palette-item-title">{item.title}</span>
                    {item.subtitle && (
                      <span className="cmd-palette-item-sub">{item.subtitle}</span>
                    )}
                    {item.shortcut && <kbd className="cmd-palette-kbd">{item.shortcut}</kbd>}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className="cmd-palette-footer">
          <span>
            <kbd className="cmd-palette-kbd">↑↓</kbd> {translate(locale, 'cmd.hintNavigate')}
          </span>
          <span>
            <kbd className="cmd-palette-kbd">Enter</kbd> {translate(locale, 'cmd.hintSelect')}
          </span>
          <span>
            <kbd className="cmd-palette-kbd">Esc</kbd> {translate(locale, 'cmd.hintClose')}
          </span>
        </div>
      </div>
    </div>
  );
};
