import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import './styles.css';

import { Header } from './components/Header';
import { NavRail } from './components/NavRail';
import { StatusBar } from './components/StatusBar';
import { ChatView } from './components/ChatView';
import { useConfirm, useToast } from './components/ToastProvider';
import {
  ActiveInferenceRequest,
  ConfigFileIssue,
  GufoServerConfig,
  InferenceMetrics,
} from './types';
import { ConfigPatch, MainTab, useStudioStore } from './store/useStudioStore';
import { dirtyConfigPages } from './utils/configDraft';
import { resolveEffectiveTheme, translate } from './utils/i18n';

const ImageView = lazy(() =>
  import('./components/ImageView').then((m) => ({ default: m.ImageView }))
);
const AudioView = lazy(() =>
  import('./components/AudioView').then((m) => ({ default: m.AudioView }))
);
const MusicView = lazy(() =>
  import('./components/MusicView').then((m) => ({ default: m.MusicView }))
);
const RagView = lazy(() =>
  import('./components/RagView').then((m) => ({ default: m.RagView }))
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
  const confirm = useConfirm();
  const toastRef = useRef(toast);
  useEffect(() => {
    toastRef.current = toast;
  }, [toast]);

  const activeTab = useStudioStore((s) => s.activeTab);
  const configSubTab = useStudioStore((s) => s.configSubTab);
  const logsSubTab = useStudioStore((s) => s.logsSubTab);
  const themeMode = useStudioStore((s) => s.themeMode);
  const locale = useStudioStore((s) => s.locale);
  const isStarting = useStudioStore((s) => s.isStarting);
  const isImageStarting = useStudioStore((s) => s.isImageStarting);
  const isRerankStarting = useStudioStore((s) => s.isRerankStarting);
  const isEmbeddingStarting = useStudioStore((s) => s.isEmbeddingStarting);
  const isAsrStarting = useStudioStore((s) => s.isAsrStarting);
  const isTtsStarting = useStudioStore((s) => s.isTtsStarting);
  const isMusicStarting = useStudioStore((s) => s.isMusicStarting);
  const isSwitchingProfile = useStudioStore((s) => s.isSwitchingProfile);
  const gufoInfo = useStudioStore((s) => s.gufoInfo);
  const config = useStudioStore((s) => s.config);
  const status = useStudioStore((s) => s.status);
  const imageStatus = useStudioStore((s) => s.imageStatus);
  const rerankStatus = useStudioStore((s) => s.rerankStatus);
  const embeddingStatus = useStudioStore((s) => s.embeddingStatus);
  const asrStatus = useStudioStore((s) => s.asrStatus);
  const ttsStatus = useStudioStore((s) => s.ttsStatus);
  const musicStatus = useStudioStore((s) => s.musicStatus);
  const hardwareTelemetry = useStudioStore((s) => s.hardwareTelemetry);
  const logs = useStudioStore((s) => s.logs);
  const metricsHistory = useStudioStore((s) => s.metricsHistory);
  const activeRequest = useStudioStore((s) => s.activeRequest);
  const kbList = useStudioStore((s) => s.kbList);
  const ragEnabled = useStudioStore((s) => s.ragEnabled);
  const selectedKbIds = useStudioStore((s) => s.selectedKbIds);
  const ragConfig = useStudioStore((s) => s.ragConfig);
  const webSearchEnabled = useStudioStore((s) => s.webSearchEnabled);
  const webSearchConfig = useStudioStore((s) => s.webSearchConfig);

  const setActiveTab = useStudioStore((s) => s.setActiveTab);
  const setConfigSubTab = useStudioStore((s) => s.setConfigSubTab);
  const setLogsSubTab = useStudioStore((s) => s.setLogsSubTab);
  const openHardwareTelemetry = useStudioStore((s) => s.openHardwareTelemetry);
  const openBenchmark = useStudioStore((s) => s.openBenchmark);
  const cycleThemeMode = useStudioStore((s) => s.cycleThemeMode);
  const toggleLocale = useStudioStore((s) => s.toggleLocale);
  const setRagEnabled = useStudioStore((s) => s.setRagEnabled);
  const toggleKbId = useStudioStore((s) => s.toggleKbId);
  const setWebSearchEnabled = useStudioStore((s) => s.setWebSearchEnabled);
  const clearLogs = useStudioStore((s) => s.clearLogs);
  const openWebSearchSettings = useStudioStore((s) => s.openWebSearchSettings);
  const openRerankConfig = useStudioStore((s) => s.openRerankConfig);
  const openEmbeddingConfig = useStudioStore((s) => s.openEmbeddingConfig);
  const openAudioConfig = useStudioStore((s) => s.openAudioConfig);
  const openMusicConfig = useStudioStore((s) => s.openMusicConfig);
  const openImageEngineConfig = useStudioStore((s) => s.openImageEngineConfig);
  const openModelConfig = useStudioStore((s) => s.openModelConfig);
  const refreshRagKbs = useStudioStore((s) => s.refreshRagKbs);
  const saveRagConfig = useStudioStore((s) => s.saveRagConfig);
  const saveWebSearchConfig = useStudioStore((s) => s.saveWebSearchConfig);

  const [pendingAudioTranscript, setPendingAudioTranscript] = useState<{
    id: number;
    text: string;
  } | null>(null);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [visitedTabs, setVisitedTabs] = useState<Partial<Record<MainTab, boolean>>>({
    chat: true,
  });

  if (!visitedTabs[activeTab]) {
    setVisitedTabs((prev) => ({ ...prev, [activeTab]: true }));
  }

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

  // 全域鍵盤快捷鍵：Ctrl+K 開啟命令面板、Alt+1..6 切換分頁、Esc 關閉面板
  useEffect(() => {
    const tabOrder: MainTab[] = ['chat', 'image', 'audio', 'music', 'rag', 'config', 'logs'];
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsCommandPaletteOpen((prev) => !prev);
        return;
      }
      if (e.key === 'Escape' && isCommandPaletteOpen) {
        e.preventDefault();
        setIsCommandPaletteOpen(false);
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        const idx = Number(e.key) - 1;
        if (idx >= 0 && idx < tabOrder.length) {
          e.preventDefault();
          useStudioStore.getState().setActiveTab(tabOrder[idx]);
        }
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [isCommandPaletteOpen]);

  const latestMetrics =
    metricsHistory.length > 0 ? metricsHistory[metricsHistory.length - 1] : null;

  useEffect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    useStudioStore
      .getState()
      .initFromBackend()
      .catch((err) => console.error('初始化失敗:', err));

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
    register<string>('gufo-status-changed', () => {
      useStudioStore
        .getState()
        .refreshPrimaryStatus()
        .catch((e) => console.error(e));
    });
    register<string>('gufo-image-status-changed', () => {
      useStudioStore
        .getState()
        .refreshImageStatus()
        .catch((e) => console.error(e));
    });
    register<string>('gufo-rerank-status-changed', () => {
      useStudioStore
        .getState()
        .refreshRerankStatus()
        .catch((e) => console.error(e));
    });
    register<string>('gufo-embedding-status-changed', () => {
      useStudioStore
        .getState()
        .refreshEmbeddingStatus()
        .catch((e) => console.error(e));
    });
    register<string>('gufo-asr-status-changed', () => {
      useStudioStore
        .getState()
        .refreshAsrStatus()
        .catch((e) => console.error(e));
    });
    register<string>('gufo-tts-status-changed', () => {
      useStudioStore
        .getState()
        .refreshTtsStatus()
        .catch((e) => console.error(e));
    });
    register<string>('gufo-music-status-changed', () => {
      useStudioStore
        .getState()
        .refreshMusicStatus()
        .catch((e) => console.error(e));
    });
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

  const handleStartImageServer = async (
    overrideImageCfg?: GufoServerConfig['image_server']
  ) => {
    try {
      await useStudioStore.getState().startImageServer(overrideImageCfg);
    } catch (err) {
      toast.error(`啟動生圖引擎失敗：${err}`);
    }
  };

  const handleStopImageServer = async () => {
    try {
      await useStudioStore.getState().stopImageServer();
    } catch (err) {
      toast.error(`停止生圖引擎失敗：${err}`);
    }
  };

  const handleStartRerankServer = async (
    overrideRerankCfg?: GufoServerConfig['rerank_server']
  ) => {
    try {
      await useStudioStore.getState().startRerankServer(overrideRerankCfg);
    } catch (err) {
      toast.error(`啟動重排引擎失敗：${err}`);
    }
  };

  const handleStopRerankServer = async () => {
    try {
      await useStudioStore.getState().stopRerankServer();
    } catch (err) {
      toast.error(`停止重排引擎失敗：${err}`);
    }
  };

  const handleStartEmbeddingServer = async (
    overrideEmbeddingCfg?: GufoServerConfig['embedding_server']
  ) => {
    try {
      await useStudioStore.getState().startEmbeddingServer(overrideEmbeddingCfg);
    } catch (err) {
      toast.error(`啟動嵌入引擎失敗：${err}`);
    }
  };

  const handleStopEmbeddingServer = async () => {
    try {
      await useStudioStore.getState().stopEmbeddingServer();
    } catch (err) {
      toast.error(`停止嵌入引擎失敗：${err}`);
    }
  };

  const handleStartAsrServer = async (
    overrideAsrCfg?: GufoServerConfig['asr_server']
  ) => {
    try {
      await useStudioStore.getState().startAsrServer(overrideAsrCfg);
    } catch (err) {
      toast.error(`啟動語音辨識引擎失敗：${err}`);
    }
  };

  const handleStopAsrServer = async () => {
    try {
      await useStudioStore.getState().stopAsrServer();
    } catch (err) {
      toast.error(`停止語音辨識引擎失敗：${err}`);
    }
  };

  const handleStartTtsServer = async (
    overrideTtsCfg?: GufoServerConfig['tts_server']
  ) => {
    try {
      await useStudioStore.getState().startTtsServer(overrideTtsCfg);
    } catch (err) {
      toast.error(`啟動語音合成引擎失敗：${err}`);
    }
  };

  const handleStopTtsServer = async () => {
    try {
      await useStudioStore.getState().stopTtsServer();
    } catch (err) {
      toast.error(`停止語音合成引擎失敗：${err}`);
    }
  };

  const handleStartMusicServer = async (
    overrideMusicCfg?: GufoServerConfig['music_server']
  ) => {
    try {
      await useStudioStore.getState().startMusicServer(overrideMusicCfg);
    } catch (err) {
      toast.error(`啟動音樂生成引擎失敗：${err}`);
    }
  };

  const handleStopMusicServer = async () => {
    try {
      await useStudioStore.getState().stopMusicServer();
    } catch (err) {
      toast.error(`停止音樂生成引擎失敗：${err}`);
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

  const handleSwitchProfile = async (profileId: string) => {
    const profile = (config.model_profiles || []).find(
      (p) => !p.id.startsWith('__family_') && p.id === profileId
    );
    if (!profile) return;
    const isActive = status.state === 'running' || status.state === 'starting';
    const isDirty = dirtyConfigPages(useStudioStore.getState().settingsDrafts.config).has('model');
    if (isActive || isDirty) {
      const ok = await confirm({
        title: translate(locale, 'config.switchProfileTitle', { name: profile.name }),
        message: [
          isDirty && translate(locale, 'config.switchProfileDiscards', {
              page: translate(locale, 'configNavShort.model'),
            }),
          isActive && translate(locale, 'config.switchProfileRestarts'),
        ]
          .filter(Boolean)
          .join('\n'),
        confirmText: translate(
          locale,
          isDirty ? 'config.discardAndSwitch' : 'config.switchAndRestart',
        ),
        cancelText: translate(locale, 'common.cancel'),
        danger: isDirty,
      });
      if (!ok) return;
    }
    try {
      const res = await useStudioStore.getState().switchProfileAndRestart(profileId);
      toast.success(
        res.restarted
          ? `已切換至「${res.profileName}」並重啟主伺服器`
          : `已切換至模型設定檔「${res.profileName}」`
      );
    } catch (err) {
      toast.error(`切換設定檔失敗：${err}`);
    }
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
          locale={locale}
          themeMode={themeMode}
          onCycleTheme={cycleThemeMode}
          onToggleLocale={toggleLocale}
          onOpenCommandPalette={() => setIsCommandPaletteOpen(true)}
        />

        <div className="app-main-col">
          <Header
            activeTab={activeTab}
            status={status}
            imageStatus={imageStatus}
            rerankStatus={rerankStatus}
            embeddingStatus={embeddingStatus}
            asrStatus={asrStatus}
            ttsStatus={ttsStatus}
            musicStatus={musicStatus}
            modelProfiles={config.model_profiles}
            activeProfileId={config.active_profile_id}
            isSwitchingProfile={isSwitchingProfile}
            onSwitchProfile={(id) => void handleSwitchProfile(id)}
            onOpenEngineConfig={(sub) => {
              setConfigSubTab(sub);
              setActiveTab('config');
            }}
            locale={locale}
          />

          <main id="main-content" className="app-body">
        <div
          style={{
            display: activeTab === 'chat' ? 'flex' : 'none',
            flex: 1,
            minWidth: 0,
            height: '100%',
          }}
        >
          <ChatView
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
            onOpenModelConfig={openModelConfig}
            asrStatus={asrStatus}
            ttsStatus={ttsStatus}
            defaultTtsVoice={config.tts_server.default_voice}
            onOpenAudioConfig={openAudioConfig}
            pendingAudioTranscript={pendingAudioTranscript}
            onConsumedAudioTranscript={() => setPendingAudioTranscript(null)}
          />
        </div>
        <div
          style={{
            display: activeTab === 'image' ? 'flex' : 'none',
            flex: 1,
            minWidth: 0,
            height: '100%',
          }}
        >
          {visitedTabs.image && (
            <Suspense fallback={tabFallback}>
              <ImageView
                status={status}
                imageStatus={imageStatus}
                configuredModelFamily={config.model_family}
                configuredImageFamily={config.image_server.model_family}
                isImageStarting={isImageStarting}
                onStartImageServer={() => handleStartImageServer()}
                onStopImageServer={handleStopImageServer}
                onOpenImageEngineConfig={openImageEngineConfig}
                onOpenModelConfig={openModelConfig}
              />
            </Suspense>
          )}
        </div>
        <div
          style={{
            display: activeTab === 'audio' ? 'flex' : 'none',
            flex: 1,
            minWidth: 0,
            height: '100%',
          }}
        >
          {visitedTabs.audio && (
            <Suspense fallback={tabFallback}>
              <AudioView
                status={status}
                asrStatus={asrStatus}
                ttsStatus={ttsStatus}
                defaultTtsVoice={config.tts_server.default_voice}
                isAsrStarting={isAsrStarting}
                isTtsStarting={isTtsStarting}
                onStartAsrServer={() => handleStartAsrServer()}
                onStopAsrServer={handleStopAsrServer}
                onStartTtsServer={() => handleStartTtsServer()}
                onStopTtsServer={handleStopTtsServer}
                onOpenAudioConfig={openAudioConfig}
                onSendTextToChat={(text) => {
                  setPendingAudioTranscript({ id: Date.now(), text });
                  setActiveTab('chat');
                }}
              />
            </Suspense>
          )}
        </div>
        <div
          style={{
            display: activeTab === 'music' ? 'flex' : 'none',
            flex: 1,
            minWidth: 0,
            height: '100%',
          }}
        >
          {visitedTabs.music && (
            <Suspense fallback={tabFallback}>
              <MusicView
                status={status}
                musicStatus={musicStatus}
                isMusicStarting={isMusicStarting}
                onStartMusicServer={() => handleStartMusicServer()}
                onStopMusicServer={handleStopMusicServer}
                onOpenMusicConfig={openMusicConfig}
              />
            </Suspense>
          )}
        </div>
        {activeTab === 'rag' && (
          <Suspense fallback={tabFallback}>
            <RagView
              kbList={kbList}
              ragConfig={ragConfig}
              onKbsChanged={refreshRagKbs}
              onSaveConfig={saveRagConfig}
              rerankStatus={rerankStatus}
              rerankConfigPort={config.rerank_server.port}
              rerankServedModel={config.rerank_server.served_model_name}
              onOpenRerankConfig={openRerankConfig}
              embeddingStatus={embeddingStatus}
              embeddingConfigPort={config.embedding_server.port}
              embeddingServedModel={config.embedding_server.served_model_name}
              onOpenEmbeddingConfig={openEmbeddingConfig}
            />
          </Suspense>
        )}
        {activeTab === 'config' && (
          <Suspense fallback={tabFallback}>
            <ConfigView
              config={config}
              status={status}
              imageStatus={imageStatus}
              rerankStatus={rerankStatus}
              embeddingStatus={embeddingStatus}
              asrStatus={asrStatus}
              ttsStatus={ttsStatus}
              musicStatus={musicStatus}
              isImageStarting={isImageStarting}
              isRerankStarting={isRerankStarting}
              isEmbeddingStarting={isEmbeddingStarting}
              isAsrStarting={isAsrStarting}
              isTtsStarting={isTtsStarting}
              isMusicStarting={isMusicStarting}
              isStarting={isStarting}
              onStartServer={handleStartServer}
              onStopServer={handleStopServer}
              onStartImageServer={handleStartImageServer}
              onStopImageServer={handleStopImageServer}
              onStartRerankServer={handleStartRerankServer}
              onStopRerankServer={handleStopRerankServer}
              onStartEmbeddingServer={handleStartEmbeddingServer}
              onStopEmbeddingServer={handleStopEmbeddingServer}
              onStartAsrServer={handleStartAsrServer}
              onStopAsrServer={handleStopAsrServer}
              onStartTtsServer={handleStartTtsServer}
              onStopTtsServer={handleStopTtsServer}
              onStartMusicServer={handleStartMusicServer}
              onStopMusicServer={handleStopMusicServer}
              onSaveConfig={handleSaveConfig}
              onResetDefaults={handleResetDefaults}
              isRunning={status.state === 'running' || status.state === 'starting'}
              isImageRunning={
                imageStatus.state === 'running' || imageStatus.state === 'starting'
              }
              isRerankRunning={
                rerankStatus.state === 'running' || rerankStatus.state === 'starting'
              }
              isEmbeddingRunning={
                embeddingStatus.state === 'running' || embeddingStatus.state === 'starting'
              }
              isAsrRunning={
                asrStatus.state === 'running' || asrStatus.state === 'starting'
              }
              isTtsRunning={
                ttsStatus.state === 'running' || ttsStatus.state === 'starting'
              }
              isMusicRunning={
                musicStatus.state === 'running' || musicStatus.state === 'starting'
              }
              onOpenAudioStudio={() => setActiveTab('audio')}
              onOpenMusicStudio={() => setActiveTab('music')}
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
              logs={logs}
              metricsHistory={metricsHistory}
              activeRequest={activeRequest}
              speculativeMode={status.speculative || config.speculative}
              modelFamily={status.model_family || config.model_family}
              hardwareTelemetry={hardwareTelemetry}
              onRefreshTelemetry={() => void useStudioStore.getState().refreshHardwareTelemetry()}
              primaryRunning={status.state === 'running' || status.state === 'starting'}
              onClearLogs={clearLogs}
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
        imageStatus={imageStatus}
        rerankStatus={rerankStatus}
        embeddingStatus={embeddingStatus}
        asrStatus={asrStatus}
        ttsStatus={ttsStatus}
        musicStatus={musicStatus}
        hardwareTelemetry={hardwareTelemetry}
        gufoInfo={gufoInfo}
        latestMetrics={latestMetrics}
        activeRequest={activeRequest}
        locale={locale}
        onOpenHardware={openHardwareTelemetry}
        onOpenImageTab={() => setActiveTab('image')}
        onOpenRerankConfig={openRerankConfig}
        onOpenEmbeddingConfig={openEmbeddingConfig}
        onOpenAudioConfig={openAudioConfig}
        onOpenMusicConfig={openMusicConfig}
      />

      {isCommandPaletteOpen && (
        <Suspense fallback={null}>
          <CommandPaletteModal
            onClose={() => setIsCommandPaletteOpen(false)}
            locale={locale}
            themeMode={themeMode}
            serverRunning={status.state === 'running' || status.state === 'starting'}
            onSelectTab={setActiveTab}
            onSelectConfigSubTab={(sub) => {
              setConfigSubTab(sub);
              setActiveTab('config');
            }}
            onOpenBenchmark={openBenchmark}
            onCycleTheme={cycleThemeMode}
            onToggleLocale={toggleLocale}
            onStartServer={() => void handleStartServer()}
            onStopServer={() => void handleStopServer()}
            onRefreshHardware={() => void useStudioStore.getState().refreshHardwareTelemetry()}
          />
        </Suspense>
      )}
    </>
  );
}

export default App;
