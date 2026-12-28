import { ReactNode, Suspense, lazy, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import './styles.css';

import { Header } from './components/Header';
import { NavRail } from './components/NavRail';
import { StatusBar } from './components/StatusBar';
import { ChatView } from './components/ChatView';
import { useToast } from './components/ToastProvider';
import { useWorkspaceActions } from './components/workspace/useWorkspaceActions';
import { EnvironmentCover } from './components/workspace/EnvironmentCover';
import { EnvironmentManagerModal } from './components/workspace/EnvironmentManagerModal';
import { EnvironmentPasswordModal } from './components/workspace/EnvironmentPasswordModal';
import { WorkspaceSwitcher } from './components/workspace/WorkspaceSwitcher';
import { ProjectTabBar } from './components/workspace/ProjectTabBar';
import {
  isProjectTab,
  isWorkspaceTab,
  ProjectTab,
  WorkspaceScope,
  WorkspaceTab,
} from './components/workspace/workspaceTabs';
import {
  ActiveInferenceRequest,
  ConfigFileIssue,
  EngineRole,
  InferenceMetrics,
  MessageImage,
  PendingCodeToChat,
} from './types';
import { ConfigPatch, MainTab, useStudioStore } from './store/useStudioStore';
import {
  PUBLIC_ENVIRONMENT_ID,
  selectActiveEnvironment,
  selectActiveProjectTabPrefs,
  useWorkspaceStore,
} from './store/useWorkspaceStore';
import { hasEnvironmentWork } from './utils/environmentWork';
import { resolveEffectiveTheme, translate } from './utils/i18n';
import {
  getVisibleProjectTabs,
  resolveFallbackProjectTab,
} from './utils/workspaceTabPrefs';

const ImageView = lazy(() =>
  import('./components/ImageView').then((m) => ({ default: m.ImageView }))
);
const AudioView = lazy(() =>
  import('./components/AudioView').then((m) => ({ default: m.AudioView }))
);
const MusicView = lazy(() =>
  import('./components/MusicView').then((m) => ({ default: m.MusicView }))
);
const CodeView = lazy(() =>
  import('./components/CodeView').then((m) => ({ default: m.CodeView }))
);
const WritingView = lazy(() =>
  import('./components/WritingView').then((m) => ({ default: m.WritingView }))
);
const ProjectHomeView = lazy(() =>
  import('./components/workspace/ProjectHomeView').then((m) => ({ default: m.ProjectHomeView }))
);
const RagView = lazy(() =>
  import('./components/RagView').then((m) => ({ default: m.RagView }))
);
const AgentHistoryView = lazy(() =>
  import('./components/AgentHistoryView').then((m) => ({ default: m.AgentHistoryView }))
);
const ConfigView = lazy(() =>
  import('./components/ConfigView').then((m) => ({ default: m.ConfigView }))
);
const LogsView = lazy(() =>
  import('./components/LogsView').then((m) => ({ default: m.LogsView }))
);
const CommandPaletteModal = lazy(() =>
  import('./components/CommandPaletteModal').then((m) => ({
    default: m.CommandPaletteModal,
  }))
);

export function App() {
  const toast = useToast();
  const toastRef = useRef(toast);
  useEffect(() => {
    toastRef.current = toast;
  }, [toast]);

  // 日誌、遙測與請求狀態更新頻繁，由使用的元件自行訂閱；在此訂閱會連帶重繪所有分頁
  const activeTab = useStudioStore((s) => s.activeTab);
  const configSubTab = useStudioStore((s) => s.configSubTab);
  const logsSubTab = useStudioStore((s) => s.logsSubTab);
  const themeMode = useStudioStore((s) => s.themeMode);
  const locale = useStudioStore((s) => s.locale);
  const isStarting = useStudioStore((s) => s.isStarting);
  const gufoInfo = useStudioStore((s) => s.gufoInfo);
  const config = useStudioStore((s) => s.config);
  const status = useStudioStore((s) => s.status);
  const kbList = useStudioStore((s) => s.kbList);
  const ragEnabled = useStudioStore((s) => s.ragEnabled);
  const selectedKbIds = useStudioStore((s) => s.selectedKbIds);
  const ragConfig = useStudioStore((s) => s.ragConfig);
  const webSearchEnabled = useStudioStore((s) => s.webSearchEnabled);
  const webSearchConfig = useStudioStore((s) => s.webSearchConfig);

  const projects = useWorkspaceStore((s) => s.projects);
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId);
  const contentRevision = useWorkspaceStore((s) => s.contentRevision);
  const projectRepos = useWorkspaceStore((s) => s.projectRepos);
  const activeRepoIdByProject = useWorkspaceStore((s) => s.activeRepoIdByProject);
  const incognito = useWorkspaceStore((s) => s.incognito);
  const codeSplitView = useWorkspaceStore((s) => s.codeSplitView);
  const toggleCodeSplitView = useWorkspaceStore((s) => s.toggleCodeSplitView);
  const generalTabPrefs = useWorkspaceStore((s) => s.generalTabPrefs);
  const environments = useWorkspaceStore((s) => s.environments);
  const activeEnvironmentId = useWorkspaceStore((s) => s.activeEnvironmentId);
  const autoLockMinutes = useWorkspaceStore((s) => s.autoLockMinutes);
  const environmentRevision = useWorkspaceStore((s) => s.environmentRevision);
  const activeEnv = selectActiveEnvironment({ environments, activeEnvironmentId });
  const activeTabPrefs = selectActiveProjectTabPrefs({
    projects,
    activeProjectId,
    generalTabPrefs,
  });
  const visibleProjectTabs = getVisibleProjectTabs(activeTabPrefs);
  const { switchProject, toggleIncognito } = useWorkspaceActions();
  const activeProject = projects.find((p) => p.id === activeProjectId);
  const activeRepo =
    projectRepos.find((r) => r.id === activeRepoIdByProject[activeProjectId ?? '']) ??
    projectRepos[0] ??
    null;
  const canSplitChatCode =
    !activeTabPrefs.hidden.includes('chat') && !activeTabPrefs.hidden.includes('code');
  const isSplitActive =
    canSplitChatCode && codeSplitView && (activeTab === 'chat' || activeTab === 'code');

  const setActiveTab = useStudioStore((s) => s.setActiveTab);
  const setConfigSubTab = useStudioStore((s) => s.setConfigSubTab);
  const setLogsSubTab = useStudioStore((s) => s.setLogsSubTab);
  const openHardwareTelemetry = useStudioStore((s) => s.openHardwareTelemetry);
  const openBenchmark = useStudioStore((s) => s.openBenchmark);
  const cycleThemeMode = useStudioStore((s) => s.cycleThemeMode);
  const setRagEnabled = useStudioStore((s) => s.setRagEnabled);
  const toggleKbId = useStudioStore((s) => s.toggleKbId);
  const setWebSearchEnabled = useStudioStore((s) => s.setWebSearchEnabled);
  const openWebSearchSettings = useStudioStore((s) => s.openWebSearchSettings);
  const openConfigPage = useStudioStore((s) => s.openConfigPage);
  const refreshRagKbs = useStudioStore((s) => s.refreshRagKbs);
  const saveRagConfig = useStudioStore((s) => s.saveRagConfig);
  const saveWebSearchConfig = useStudioStore((s) => s.saveWebSearchConfig);

  const [pendingAudioTranscript, setPendingAudioTranscript] = useState<{
    id: number;
    text: string;
  } | null>(null);
  const [pendingCodeToChat, setPendingCodeToChat] = useState<PendingCodeToChat | null>(null);
  const [pendingImageToCode, setPendingImageToCode] = useState<{
    id: number;
    image: MessageImage;
  } | null>(null);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [envManagerOpen, setEnvManagerOpen] = useState(false);
  const [unlockEnvTarget, setUnlockEnvTarget] = useState<{ id: string; name: string } | null>(null);
  const [visitedTabs, setVisitedTabs] = useState<Partial<Record<MainTab, boolean>>>({
    chat: true,
  });

  const returnToPublicTabIfNeeded = () => {
    const st = useStudioStore.getState();
    const fallback = resolveFallbackProjectTab(
      st.activeTab,
      useWorkspaceStore.getState().generalTabPrefs,
    );
    if (fallback !== st.activeTab) st.setActiveTab(fallback);
  };

  const triggerLockToPublic = (
    toastKey: 'env.lockedToPublicToast' | 'env.autoLockedToPublicToast',
  ) => {
    void useWorkspaceStore
      .getState()
      .closeCurrentEnvironment()
      .then(() => {
        returnToPublicTabIfNeeded();
        toastRef.current.info(translate(useStudioStore.getState().locale, toastKey));
      });
  };

  const handleRequestSwitchEnvironment = (targetId: string) => {
    const ws = useWorkspaceStore.getState();
    if (!targetId || targetId === ws.activeEnvironmentId) return;
    const target = ws.environments.find((e) => e.id === targetId);
    if (!target) return;
    const proceed = async () => {
      if (ws.activeEnvironmentId !== PUBLIC_ENVIRONMENT_ID) {
        await ws.closeCurrentEnvironment();
        returnToPublicTabIfNeeded();
      }
      if (target.hasPassword) {
        setUnlockEnvTarget({ id: target.id, name: target.name });
        return;
      }
      try {
        await ws.switchEnvironment(target.id);
        returnToPublicTabIfNeeded();
        if (target.id !== PUBLIC_ENVIRONMENT_ID) {
          toastRef.current.success(
            translate(useStudioStore.getState().locale, 'env.switchedToast', { name: target.name }),
          );
        }
      } catch (err) {
        toastRef.current.error(
          translate(useStudioStore.getState().locale, 'env.opFailed', { error: String(err) }),
        );
      }
    };
    void proceed();
  };

  if (!visitedTabs[activeTab]) {
    setVisitedTabs((prev) => ({ ...prev, [activeTab]: true }));
  }

  /** 最近使用的專案分頁；從知識庫、配置等頁面回到專案時使用。 */
  const [lastProjectTab, setLastProjectTab] = useState<ProjectTab>('chat');
  if (isProjectTab(activeTab) && activeTab !== lastProjectTab) setLastProjectTab(activeTab);

  // 依目前專案載入受控／連結 Git 儲存庫清單（低頻狀態）
  useEffect(() => {
    void useWorkspaceStore
      .getState()
      .loadProjectRepos(activeProjectId)
      .catch(() => {
        // 測試環境未模擬 code_list_repos 時安全略過
      });
  }, [activeProjectId, contentRevision]);

  const tabFallback = (
    <div className="tab-loading-fallback" role="status" aria-live="polite">
      {locale === 'en' ? 'Loading module...' : '載入模組中...'}
    </div>
  );

  // 套用深／淺色主題至 document root（並跟隨系統主題變化）
  useEffect(() => {
    const media =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: light)')
        : null;
    const apply = () => {
      document.documentElement.dataset.theme = resolveEffectiveTheme(
        themeMode,
        media ? media.matches : false,
      );
    };
    apply();
    if (themeMode === 'system' && media) {
      media.addEventListener('change', apply);
      return () => media.removeEventListener('change', apply);
    }
    return undefined;
  }, [themeMode]);

  // 同步 HTML lang 屬性以提升無障礙螢幕閱讀器支援
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  // 全域鍵盤快捷鍵：Ctrl+K 開啟命令面板、Ctrl+Shift+L 鎖定目前環境／開啟環境管理、Alt+0..9 切換可見分頁、Esc 關閉面板
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        const ws = useWorkspaceStore.getState();
        const curEnv = selectActiveEnvironment(ws);
        if (curEnv.hasPassword) {
          void ws.closeCurrentEnvironment().then(() => {
            const st = useStudioStore.getState();
            const fallback = resolveFallbackProjectTab(
              st.activeTab,
              useWorkspaceStore.getState().generalTabPrefs,
            );
            if (fallback !== st.activeTab) st.setActiveTab(fallback);
            toastRef.current.info(translate(st.locale, 'env.lockedToPublicToast'));
          });
        } else {
          setEnvManagerOpen(true);
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsCommandPaletteOpen((prev) => !prev);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === '\\') {
        const ws = useWorkspaceStore.getState();
        const prefs = selectActiveProjectTabPrefs(ws);
        if (prefs.hidden.includes('chat') || prefs.hidden.includes('code')) {
          return;
        }
        e.preventDefault();
        const st = useStudioStore.getState();
        if (st.activeTab === 'chat' || st.activeTab === 'code') {
          ws.toggleCodeSplitView();
        } else {
          ws.setCodeSplitView(true);
          st.setActiveTab('chat');
        }
        return;
      }
      if (e.key === 'Escape' && isCommandPaletteOpen) {
        e.preventDefault();
        setIsCommandPaletteOpen(false);
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        const visible = getVisibleProjectTabs(
          selectActiveProjectTabPrefs(useWorkspaceStore.getState()),
        );
        const tabOrder: MainTab[] = [...visible, 'rag', 'agent_history', 'config', 'logs'];
        const tab = /^\d$/.test(e.key) ? tabOrder[Number(e.key)] : undefined;
        if (tab) {
          e.preventDefault();
          useStudioStore.getState().setActiveTab(tab);
        }
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [isCommandPaletteOpen]);

  useEffect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    useStudioStore
      .getState()
      .initFromBackend()
      .catch((err) => console.error('初始化失敗:', err));

    useWorkspaceStore
      .getState()
      .loadProjects({ applyIncognitoDefault: true })
      .then(() => {
        if (disposed) return;
        const st = useStudioStore.getState();
        const prefs = selectActiveProjectTabPrefs(useWorkspaceStore.getState());
        const fallback = resolveFallbackProjectTab(st.activeTab, prefs);
        if (fallback !== st.activeTab) {
          st.setActiveTab(fallback);
        }
      })
      .catch((err) => {
        if (disposed) return;
        const { locale: currentLocale } = useStudioStore.getState();
        toastRef.current.error(
          translate(currentLocale, 'workspace.loadFailed', { error: String(err) }),
        );
      });

    // 提示不會自動消失：啟動時視窗可能隱藏在系統匣
    invoke<ConfigFileIssue[]>('get_config_file_issues')
      .then((issues) => {
        if (disposed) return;
        const { locale: currentLocale } = useStudioStore.getState();
        for (const { file_name: file, backup_name: backup } of issues) {
          toastRef.current.warning(
            backup
              ? translate(currentLocale, 'config.fileCorrupt', { file, backup })
              : translate(currentLocale, 'config.fileUnreadable', { file }),
            0,
          );
        }
      })
      .catch((err) => console.error('讀取設定檔狀態失敗:', err));

    const register = <T,>(event: string, handler: (payload: T) => void) => {
      listen<T>(event, (ev) => {
        if (!disposed) {
          handler(ev.payload);
        }
      })
        .then((unlisten) => {
          if (disposed) {
            unlisten();
          } else {
            unlisteners.push(unlisten);
          }
        })
        .catch((err) => console.error(`註冊事件 ${event} 失敗:`, err));
    };

    register<string>('gufo-log', (line) => useStudioStore.getState().appendLog(line));
    register<ActiveInferenceRequest>('gufo-request-active', (req) =>
      useStudioStore.getState().setActiveRequest(req)
    );
    register<string>('gufo-request-finished', (reqId) =>
      useStudioStore.getState().clearActiveRequestIfMatch(reqId)
    );
    register<InferenceMetrics>('gufo-metrics', (metric) =>
      useStudioStore.getState().pushMetrics(metric)
    );
    register<EngineRole>('engine-status-changed', (role) => {
      const store = useStudioStore.getState();
      const refresh = role === 'primary' ? store.refreshPrimaryStatus() : store.refreshEngine(role);
      refresh.catch((e) => console.error(e));
    });
    register<string>('environment-locked', () => {
      useWorkspaceStore.getState().applyEnvironmentClosedToPublic();
      void useWorkspaceStore.getState().loadProjects({ applyIncognitoDefault: false });
      const st = useStudioStore.getState();
      const fallback = resolveFallbackProjectTab(
        st.activeTab,
        useWorkspaceStore.getState().generalTabPrefs,
      );
      if (fallback !== st.activeTab) st.setActiveTab(fallback);
    });
    register<void>('environment-covered', () =>
      useWorkspaceStore.getState().applyEnvironmentCovered(),
    );
    register<{
      kb_id: string;
      imported_docs: number;
      replaced_docs: number;
      removed_docs: number;
    }>('rag-kb-synced', (ev) => {
      useStudioStore
        .getState()
        .refreshRagKbs()
        .catch((e) => console.error(e));
      toastRef.current.info(
        `監看資料夾已自動同步：更新 ${ev.imported_docs} 份、移除 ${ev.removed_docs} 份文件`
      );
    });

    const interval = setInterval(() => {
      const st = useStudioStore.getState();
      st.pollStatuses().catch(() => {
        // 忽略連線輪詢錯誤
      });
      void st.refreshHardwareTelemetry();
    }, 4000);

    return () => {
      disposed = true;
      clearInterval(interval);
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, []);

  // 受密碼保護環境的閒置自動鎖定。對話生成期間視為活躍，暫停計時；其他工作可能長時間無法結束
  // （例如佇列、等待使用者回答的詢問視窗），所以照常上鎖，但只遮住畫面而不中斷
  useEffect(() => {
    if (!activeEnv.hasPassword || autoLockMinutes <= 0) return;
    let lastActivity = Date.now();
    const markActive = () => {
      const now = Date.now();
      if (now - lastActivity > 1000) lastActivity = now;
    };
    window.addEventListener('pointerdown', markActive, { passive: true });
    window.addEventListener('keydown', markActive, { passive: true });
    window.addEventListener('wheel', markActive, { passive: true });

    const limitMs = autoLockMinutes * 60_000;
    const timer = setInterval(() => {
      const ws = useWorkspaceStore.getState();
      if (!selectActiveEnvironment(ws).hasPassword) return;
      if (ws.chatGenerating || ws.environmentCovered) {
        lastActivity = Date.now();
        return;
      }
      if (Date.now() - lastActivity >= limitMs) {
        if (hasEnvironmentWork()) {
          void ws.coverEnvironment();
          return;
        }
        void useWorkspaceStore
          .getState()
          .closeCurrentEnvironment()
          .then(() => {
            const st = useStudioStore.getState();
            const fallback = resolveFallbackProjectTab(
              st.activeTab,
              useWorkspaceStore.getState().generalTabPrefs,
            );
            if (fallback !== st.activeTab) st.setActiveTab(fallback);
            toastRef.current.info(
              translate(st.locale, 'env.autoLockedToPublicToast'),
            );
          });
      }
    }, 15_000);

    return () => {
      clearInterval(timer);
      window.removeEventListener('pointerdown', markActive);
      window.removeEventListener('keydown', markActive);
      window.removeEventListener('wheel', markActive);
    };
  }, [activeEnv.hasPassword, autoLockMinutes]);

  const handleStartServer = async () => {
    try {
      await useStudioStore.getState().startServer();
    } catch (err) {
      toast.error(`啟動伺服器失敗：${err}`);
    }
  };

  const handleStopServer = async () => {
    try {
      await useStudioStore.getState().stopServer();
    } catch (err) {
      toast.error(`停止伺服器失敗：${err}`);
    }
  };

  /** 回傳是否已寫入磁碟，呼叫端必須依結果決定是否顯示成功或繼續啟動引擎。 */
  const handleSaveConfig = async (patch: ConfigPatch): Promise<boolean> => {
    try {
      await useStudioStore.getState().saveConfig(patch);
      return true;
    } catch (e) {
      toast.error(`無法儲存設定檔到磁碟：${e}`);
      return false;
    }
  };

  const handleResetDefaults = async () => {
    try {
      const backup = await useStudioStore.getState().resetDefaults();
      toast.success(
        backup
          ? translate(locale, 'config.resetDoneWithBackup', { backup })
          : translate(locale, 'config.resetDone'),
        10000,
      );
    } catch (err) {
      toast.error(`還原預設配置失敗：${err}`);
    }
  };

  /**
   * 工作台分頁。一般內容一旦開啟就保持掛載，切換分頁或進入無痕模式都不會中斷；
   * 無痕模式另外掛載一份，離開時卸載，內容隨之捨棄。
   */
  const workspaceTab = (
    tab: WorkspaceTab,
    render: (scope: Required<WorkspaceScope>) => ReactNode,
  ) => {
    const isVisible =
      activeTab === tab || (isSplitActive && (tab === 'chat' || tab === 'code'));
    const shouldMount = Boolean(visitedTabs[tab]) || isVisible;
    const splitClass =
      isSplitActive && tab === 'chat'
        ? 'split-pane split-left'
        : isSplitActive && tab === 'code'
        ? 'split-pane split-right'
        : '';
    return (
      <div
        className={splitClass || undefined}
        style={{
          display: isVisible ? 'flex' : 'none',
          flex: 1,
          minWidth: 0,
          height: '100%',
        }}
      >
        {shouldMount && (
          <Suspense fallback={tabFallback}>
            <div
              key={`normal-${environmentRevision}`}
              className="workspace-pane"
              style={{ display: incognito ? 'none' : 'flex' }}
            >
              {render({ projectId: activeProjectId, incognito: false })}
            </div>
            {incognito && (
              <div
                key={`incognito-${environmentRevision}-${activeProjectId ?? ''}`}
                className="workspace-pane"
              >
                {render({ projectId: activeProjectId, incognito: true })}
              </div>
            )}
          </Suspense>
        )}
      </div>
    );
  };

  return (
    <>
      <a href="#main-content" className="skip-to-content">
        {translate(locale, 'header.skipToContent')}
      </a>

      <div className="app-shell">
        <NavRail
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          onOpenProject={() =>
            setActiveTab(
              isProjectTab(activeTab)
                ? resolveFallbackProjectTab('project', activeTabPrefs)
                : resolveFallbackProjectTab(lastProjectTab, activeTabPrefs),
            )
          }
          onOpenHome={() => setActiveTab(resolveFallbackProjectTab('project', activeTabPrefs))}
          locale={locale}
          themeMode={themeMode}
          onCycleTheme={cycleThemeMode}
          onOpenCommandPalette={() => setIsCommandPaletteOpen(true)}
        />

        <div className="app-main-col">
          <Header
            activeTab={activeTab}
            status={status}
            onOpenEngineConfig={openConfigPage}
            locale={locale}
            workspaceControls={isProjectTab(activeTab) && <WorkspaceSwitcher />}
          />
          {isProjectTab(activeTab) && (
            <ProjectTabBar activeTab={activeTab} onSelect={setActiveTab} />
          )}

          <main id="main-content" className={`app-body ${isSplitActive ? 'split-view-active' : ''}`}>
        {activeTab === 'project' && (
          <Suspense fallback={tabFallback}>
            <ProjectHomeView key={environmentRevision} />
          </Suspense>
        )}
        {workspaceTab('chat', (scope) => (
          <ChatView
            key={scope.projectId}
            {...scope}
            projectInstructions={activeProject?.instructions}
            workspacePath={
              scope.incognito
                ? ''
                : activeRepo?.localPath ?? activeProject?.workspacePath ?? ''
            }
            workspaceRepos={scope.incognito ? [] : projectRepos}
            activeRepoId={scope.incognito ? null : activeRepo?.id ?? null}
            status={status}
            modelFamily={status.model_family || config.model_family}
            contextWindow={config.context}
            defaultThink={config.think}
            defaultReasoningEffort={config.reasoning_effort}
            defaultTemperature={config.temperature}
            kbList={kbList}
            ragConfig={ragConfig}
            ragEnabled={ragEnabled}
            onToggleRag={setRagEnabled}
            selectedKbIds={selectedKbIds}
            onToggleKbId={toggleKbId}
            onOpenRagTab={() => setActiveTab('rag')}
            webSearchConfig={webSearchConfig}
            webSearchEnabled={webSearchEnabled}
            onToggleWebSearch={setWebSearchEnabled}
            onOpenWebSearchSettings={openWebSearchSettings}
            onOpenImageTab={() => setActiveTab('image')}
            onOpenCodeTab={() => setActiveTab('code')}
            isSplitView={isSplitActive}
            onToggleSplitView={toggleCodeSplitView}
            defaultTtsVoice={config.tts_server.default_voice}
            pendingAudioTranscript={
              scope.incognito === incognito ? pendingAudioTranscript : null
            }
            onConsumedAudioTranscript={() => setPendingAudioTranscript(null)}
            pendingCodeToChat={scope.incognito === incognito ? pendingCodeToChat : null}
            onConsumedCodeToChat={() => setPendingCodeToChat(null)}
          />
        ))}
        {workspaceTab('image', (scope) => (
          <ImageView
            {...scope}
            status={status}
            configuredModelFamily={config.model_family}
            configuredImageFamily={config.image_server.model_family}
            onSendToCode={(image) => {
              setPendingImageToCode({ id: Date.now() + Math.random(), image });
              setActiveTab('code');
            }}
          />
        ))}
        {workspaceTab('audio', (scope) => (
          <AudioView
            {...scope}
            status={status}
            defaultTtsVoice={config.tts_server.default_voice}
            onSendTextToChat={(text) => {
              setPendingAudioTranscript({ id: Date.now(), text });
              setActiveTab('chat');
            }}
          />
        ))}
        {workspaceTab('music', (scope) => (
          <MusicView {...scope} status={status} />
        ))}
        {workspaceTab('code', (scope) => (
          <CodeView
            key={scope.projectId}
            {...scope}
            isSplitView={isSplitActive}
            onToggleSplitView={toggleCodeSplitView}
            status={status}
            modelFamily={status.model_family || config.model_family}
            contextWindow={config.context}
            defaultThink={config.think}
            defaultReasoningEffort={config.reasoning_effort}
            defaultTemperature={config.temperature}
            projectInstructions={activeProject?.instructions}
            kbList={kbList}
            ragConfig={ragConfig}
            webSearchConfig={webSearchConfig}
            onStartServer={() => void handleStartServer()}
            pendingImageToCode={scope.incognito === incognito ? pendingImageToCode : null}
            onConsumedImageToCode={() => setPendingImageToCode(null)}
            onSendToChat={(payload) => {
              setPendingCodeToChat({ id: Date.now(), ...payload });
              if (!isSplitActive) setActiveTab('chat');
            }}
          />
        ))}
        {workspaceTab('writing', (scope) => (
          <WritingView
            key={scope.projectId}
            {...scope}
            status={status}
            projectInstructions={activeProject?.instructions}
            modelFamily={status.model_family || config.model_family}
            defaultThink={config.think}
            defaultReasoningEffort={config.reasoning_effort}
            defaultTemperature={config.temperature}
            onSendToChat={(payload) => {
              setPendingCodeToChat({ id: Date.now(), ...payload });
              setActiveTab('chat');
            }}
          />
        ))}
        {activeTab === 'rag' && (
          <Suspense fallback={tabFallback}>
            <RagView
              kbList={kbList}
              ragConfig={ragConfig}
              onKbsChanged={refreshRagKbs}
              onSaveConfig={saveRagConfig}
            />
          </Suspense>
        )}
        {activeTab === 'agent_history' && (
          <Suspense fallback={tabFallback}>
            <AgentHistoryView />
          </Suspense>
        )}
        {activeTab === 'config' && (
          <Suspense fallback={tabFallback}>
            <ConfigView
              config={config}
              status={status}
              isStarting={isStarting}
              onStartServer={handleStartServer}
              onStopServer={handleStopServer}
              onSaveConfig={handleSaveConfig}
              onResetDefaults={handleResetDefaults}
              isRunning={status.state === 'running' || status.state === 'starting'}
              ragConfig={ragConfig}
              onSaveRagConfig={saveRagConfig}
              onSaveWebSearchConfig={saveWebSearchConfig}
              activeSubTab={configSubTab}
              onSubTabChange={setConfigSubTab}
            />
          </Suspense>
        )}
        {activeTab === 'logs' && (
          <Suspense fallback={tabFallback}>
            <LogsView
              speculativeMode={status.speculative || config.speculative}
              modelFamily={status.model_family || config.model_family}
              primaryRunning={status.state === 'running' || status.state === 'starting'}
              status={status}
              contextWindow={config.context}
              locale={locale}
              activeSubTab={logsSubTab}
              onSubTabChange={setLogsSubTab}
              onStartServer={() => void handleStartServer()}
            />
          </Suspense>
        )}
      </main>
        </div>
      </div>

      <StatusBar
        status={status}
        gufoInfo={gufoInfo}
        locale={locale}
        onOpenHardware={openHardwareTelemetry}
      />

      {isCommandPaletteOpen && (
        <Suspense fallback={null}>
          <CommandPaletteModal
            onClose={() => setIsCommandPaletteOpen(false)}
            locale={locale}
            themeMode={themeMode}
            serverRunning={status.state === 'running' || status.state === 'starting'}
            onSelectTab={setActiveTab}
            onSelectConfigSubTab={openConfigPage}
            onOpenBenchmark={openBenchmark}
            onCycleTheme={cycleThemeMode}
            onStartServer={() => void handleStartServer()}
            onStopServer={() => void handleStopServer()}
            onRefreshHardware={() => void useStudioStore.getState().refreshHardwareTelemetry()}
            projects={projects}
            activeProjectId={activeProjectId}
            incognito={incognito}
            onSwitchProject={(id) => {
              void switchProject(id).then((switched) => {
                if (switched && !isProjectTab(activeTab)) {
                  const prefs = selectActiveProjectTabPrefs(useWorkspaceStore.getState());
                  setActiveTab(resolveFallbackProjectTab('project', prefs));
                }
              });
            }}
            onToggleIncognito={() => {
              if (!isWorkspaceTab(activeTab)) {
                const firstCreation = visibleProjectTabs.find((t): t is WorkspaceTab => t !== 'project');
                setActiveTab(firstCreation ?? visibleProjectTabs[0] ?? 'project');
              }
              void toggleIncognito();
            }}
            environments={environments}
            activeEnvironmentId={activeEnvironmentId}
            onOpenEnvironmentManager={() => setEnvManagerOpen(true)}
            onSwitchEnvironment={handleRequestSwitchEnvironment}
            onLockCurrentEnvironment={
              activeEnv.hasPassword
                ? () => triggerLockToPublic('env.lockedToPublicToast')
                : undefined
            }
            visibleProjectTabs={visibleProjectTabs}
            codeSplitView={codeSplitView}
            onToggleCodeSplitView={
              canSplitChatCode
                ? () => {
                    if (activeTab !== 'chat' && activeTab !== 'code') {
                      useWorkspaceStore.getState().setCodeSplitView(true);
                      setActiveTab('chat');
                    } else {
                      toggleCodeSplitView();
                    }
                  }
                : undefined
            }
          />
        </Suspense>
      )}
      <EnvironmentCover onLeave={() => triggerLockToPublic('env.lockedToPublicToast')} />
      {envManagerOpen && (
        <EnvironmentManagerModal
          onClose={() => setEnvManagerOpen(false)}
          onRequestSwitch={handleRequestSwitchEnvironment}
        />
      )}
      {unlockEnvTarget && (
        <EnvironmentPasswordModal
          mode="unlock"
          environmentId={unlockEnvTarget.id}
          environmentName={unlockEnvTarget.name}
          onSuccess={returnToPublicTabIfNeeded}
          onCancel={() =>
            toastRef.current.info(translate(useStudioStore.getState().locale, 'env.cancelReturnPublicToast'))
          }
          onClose={() => setUnlockEnvTarget(null)}
        />
      )}
    </>
  );
}

export default App;
