import { useState, useEffect, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { LAN_ACCESS_TEXT, lanAccess, lanHttpsUrl } from '../utils/networkAccess';
import { useT } from '../utils/useI18n';
import {
  Save,
  RotateCcw,
  CheckCircle2,
  AlertCircle,
  HardDrive,
  Cpu,
  Shield,
  Eye,
  EyeOff,
  Sparkles,
  FolderOpen,
  SlidersHorizontal,
  Info,
  Check,
  Terminal,
  Lock,
  Globe,
  RefreshCw,
  Layers,
  Package,
  Pencil,
  Wrench,
} from 'lucide-react';
import {
  GufoBinaryInfo,
  GufoServerConfig,
  RagConfig,
  ServerStatus,
  WebSearchConfig,
} from '../types';
import { ModelConfigView } from './ModelConfigView';
import { ImageEngineConfigView } from './ImageEngineConfigView';
import { RerankEngineConfigView } from './RerankEngineConfigView';
import { EmbeddingEngineConfigView } from './EmbeddingEngineConfigView';
import { AudioEngineConfigView } from './AudioEngineConfigView';
import { MusicEngineConfigView } from './MusicEngineConfigView';
import { ModelHubView } from './ModelHubView';
import { McpToolsConfigView } from './McpToolsConfigView';
import { WebSearchSettingsView } from './WebSearchSettingsView';
import { PreferencesView } from './PreferencesView';
import { ApiGuideView } from './ApiGuideView';
import { clampInt, clampNumber } from '../utils/modelHelpers';
import { ENGINE_PAGE_TABS, ENGINE_PAGES, rolesOnPage } from '../engines/registry';
import type { EnginePageProps } from '../engines/enginePage';
import { combineVisualStates, engineVisualState, EngineVisualState } from '../utils/idleSchedule';
import { useConfirm, useToast } from './ToastProvider';
import { SettingsActionBar } from './SettingsActionBar';
import { ConfigPatch, ConfigSubTab, SettingsKey, useStudioStore } from '../store/useStudioStore';
import { dirtyConfigPages, pickPageFields } from '../utils/configDraft';
import { SettingsPageContext } from '../utils/settingsPage';
import { useHubModels } from '../utils/useHubModels';
import { useSettingsDraft } from '../utils/useSettingsDraft';

export type { ConfigSubTab };

interface ConfigViewProps {
  config: GufoServerConfig;
  status: ServerStatus;
  isStarting: boolean;
  onStartServer: () => void;
  onStopServer: () => void;
  /** 回傳是否已成功寫入磁碟。 */
  onSaveConfig: (patch: ConfigPatch) => Promise<boolean>;
  onResetDefaults: () => void;
  isRunning: boolean;
  ragConfig: RagConfig;
  onSaveRagConfig: (cfg: RagConfig) => Promise<void>;
  onSaveWebSearchConfig: (cfg: WebSearchConfig) => Promise<void>;
  activeSubTab?: ConfigSubTab;
  onSubTabChange?: (tab: ConfigSubTab) => void;
}

const GIB = 1024 ** 3;
const round2 = (n: number) => Math.round(n * 100) / 100;

const hintStyle: React.CSSProperties = { fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 };
const checkboxLabelStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  fontSize: 13,
  cursor: 'pointer',
};

export const ConfigView: React.FC<ConfigViewProps> = ({
  config: savedConfig,
  status,
  isStarting,
  onStartServer,
  onStopServer,
  onSaveConfig,
  onResetDefaults,
  isRunning,
  ragConfig,
  onSaveRagConfig,
  onSaveWebSearchConfig,
  activeSubTab,
  onSubTabChange,
}) => {
  const { t } = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const [internalSubTab, setInternalSubTab] = useState<ConfigSubTab>('model');
  const subTab = activeSubTab ?? internalSubTab;
  const setSubTab = (tab: ConfigSubTab) => {
    setInternalSubTab(tab);
    onSubTabChange?.(tab);
  };
  const { form: draftForm, setForm: setDraftForm, draft } = useSettingsDraft('config');
  // 啟動引擎只會用到已儲存的設定，所以其他頁未儲存的修改不能影響本頁的檢查與指令預覽
  const form = useMemo<GufoServerConfig>(
    () => ({ ...savedConfig, ...pickPageFields(subTab, draft) }),
    [savedConfig, draft, subTab],
  );
  /** 只更新本頁的欄位；表單中其他頁的值是已儲存的設定，寫回會蓋掉它們的草稿。 */
  const setForm = (action: React.SetStateAction<GufoServerConfig>) =>
    setDraftForm((prev) => {
      const next =
        typeof action === 'function'
          ? action({ ...savedConfig, ...pickPageFields(subTab, prev) })
          : action;
      return { ...prev, ...pickPageFields(subTab, next) };
    });
  const access = lanAccess(form);
  const lanUrl = lanHttpsUrl(form, status.lan_ip);
  const webSearchDirty = useSettingsDraft('webSearch').isDirty;
  const mcpDirty = useSettingsDraft('mcp').isDirty;
  const [pathStatus, setPathStatus] = useState<{ [key: string]: boolean }>({});
  const [savedPage, setSavedPage] = useState<ConfigSubTab | null>(null);
  const [prefSaved, setPrefSaved] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [certRegenMsg, setCertRegenMsg] = useState<string | null>(null);
  const [gufoInfo, setGufoInfo] = useState<GufoBinaryInfo | null>(null);
  const [gufoInfoLoading, setGufoInfoLoading] = useState(false);

  const refreshGufoInfo = async (targetPath: string) => {
    const trimmed = targetPath.trim();
    if (!trimmed) {
      setGufoInfo(null);
      useStudioStore.getState().setGufoInfo(null);
      return;
    }
    setGufoInfoLoading(true);
    try {
      const info = await invoke<GufoBinaryInfo>('inspect_gufo_binary', { gufoPath: trimmed });
      setGufoInfo(info);
      useStudioStore.getState().setGufoInfo(info);
    } catch {
      setGufoInfo(null);
    } finally {
      setGufoInfoLoading(false);
    }
  };

  const handleRegenerateCert = async () => {
    try {
      const certPath = await invoke<string>('regenerate_https_cert', {
        host: form.host,
        httpsSans: form.https_sans,
      });
      setCertRegenMsg(`已重新產生自簽憑證：${certPath}`);
      setTimeout(() => setCertRegenMsg(null), 5000);
    } catch (err) {
      toast.error(`重新產生憑證失敗：${err}`);
    }
  };

  const generateApiKey = () => {
    const randomHex = Array.from(crypto.getRandomValues(new Uint8Array(16)))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    handleChange('api_key', `sk-gufo-${randomHex}`);
  };

  const handleBrowse = async (
    field: keyof GufoServerConfig,
    title: string,
    filterName: string,
    extensions: string[]
  ) => {
    try {
      const selected = await invoke<string | null>('select_file', {
        title,
        filterName,
        extensions,
        defaultPath: (form[field] as string) || undefined,
      });
      if (selected) {
        handleChange(field, selected);
      }
    } catch (err) {
      console.error('選擇檔案失敗:', err);
    }
  };

  const handleBrowseFolder = async (field: keyof GufoServerConfig, title: string) => {
    try {
      const selected = await invoke<string | null>('select_folder', {
        title,
        defaultPath: (form[field] as string) || undefined,
      });
      if (selected) {
        handleChange(field, selected);
      }
    } catch (err) {
      console.error('選擇資料夾失敗:', err);
    }
  };

  // 檢查路徑是否存在
  useEffect(() => {
    let cancelled = false;
    const checkPaths = async () => {
      const results: { [key: string]: boolean } = {};
      const pathsToCheck = [
        { key: 'gufo_path', path: form.gufo_path },
        { key: 'models_root', path: form.models_root },
        { key: 'model_path', path: draftForm.model_path },
        { key: 'mtp_path', path: draftForm.mtp_path },
        { key: 'dspark_path', path: draftForm.dspark_path },
        { key: 'dflash_path', path: draftForm.dflash_path },
        { key: 'vision_path', path: draftForm.vision_path },
      ];

      for (const item of pathsToCheck) {
        if (item.path) {
          try {
            results[item.key] = await invoke<boolean>('check_path_exists', { path: item.path });
          } catch {
            results[item.key] = false;
          }
        } else {
          results[item.key] = false;
        }
      }
      if (!cancelled) setPathStatus(results);
    };

    checkPaths();
    return () => {
      cancelled = true;
    };
  }, [
    form.gufo_path,
    form.models_root,
    draftForm.model_path,
    draftForm.mtp_path,
    draftForm.dspark_path,
    draftForm.dflash_path,
    draftForm.vision_path,
  ]);

  useEffect(() => {
    const trimmed = form.gufo_path.trim();
    if (!pathStatus.gufo_path || !trimmed) {
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const info = await invoke<GufoBinaryInfo>('inspect_gufo_binary', { gufoPath: trimmed });
        if (!cancelled) {
          setGufoInfo(info);
          useStudioStore.getState().setGufoInfo(info);
        }
      } catch {
        if (!cancelled) {
          setGufoInfo(null);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [form.gufo_path, pathStatus.gufo_path]);

  const effectiveGufoInfo = pathStatus.gufo_path ? gufoInfo : null;
  // 每次進入引擎頁都重新讀取，才會反映剛在模型庫安裝的模型
  const hubModels = useHubModels(
    subTab === 'model' || subTab.endsWith('_engine')
      ? [subTab, savedConfig.gufo_path, savedConfig.model_store_dir].join('|')
      : null,
  );

  const handleChange = <K extends keyof GufoServerConfig>(field: K, value: GufoServerConfig[K]) => {
    setForm((prev) => ({ ...prev, [field]: value }));
  };

  const discardDraft = useStudioStore((s) => s.discardSettingsDraft);
  const engines = useStudioStore((s) => s.engines);

  // 系統偏好與 UMA 智慧調度切換時立即自動儲存 (不受伺服器運行狀態限制)
  const handlePreferenceChange = async <
    K extends
      | 'auto_open_gui'
      | 'auto_start_server'
      | 'sidecar_on_demand_wake'
      | 'sidecar_idle_unload_minutes'
      | 'context_auto_compact'
      | 'context_compact_percent'
      | 'thinking_loop_guard'
      | 'thinking_max_tokens',
  >(
    field: K,
    value: GufoServerConfig[K],
  ) => {
    // 先更新草稿讓畫面立即反應，寫入失敗再還原
    setForm((prev) => ({ ...prev, [field]: value }));
    if (!(await onSaveConfig({ [field]: value }))) {
      discardDraft('config', [field]);
      return;
    }
    setPrefSaved(true);
    setTimeout(() => setPrefSaved(false), 2000);
  };

  /** 只儲存指定頁面的欄位，其他頁未儲存的修改會留在草稿。 */
  const savePage = (page: ConfigSubTab, source: Partial<GufoServerConfig>) =>
    onSaveConfig(pickPageFields(page, source));

  const handleSave = async (page: ConfigSubTab, source: GufoServerConfig = form) => {
    const ok = await savePage(page, source);
    if (ok) {
      setSavedPage(page);
      setTimeout(() => setSavedPage((prev) => (prev === page ? null : prev)), 2500);
    }
    return ok;
  };

  const handleResetDefaults = async () => {
    const ok = await confirm({
      title: t('config.resetTitle'),
      message: t('config.resetMessage', {
        chat: savedConfig.model_profiles.filter((p) => !p.id.startsWith('__family_')).length,
        image: savedConfig.image_server.profiles?.length ?? 0,
      }),
      confirmText: t('config.resetConfirm'),
      cancelText: t('common.cancel'),
      danger: true,
    });
    if (ok) onResetDefaults();
  };

  const dirtyPages = dirtyConfigPages(draft);
  dirtyPages.delete('preferences'); // 偏好會自動儲存，草稿只存在於寫入期間
  if (webSearchDirty) dirtyPages.add('web_search');
  if (mcpDirty) dirtyPages.add('mcp_tools');

  const handleDiscardPage = () => {
    const ownDraft: Partial<Record<ConfigSubTab, SettingsKey>> = {
      web_search: 'webSearch',
      mcp_tools: 'mcp',
    };
    const key = ownDraft[subTab];
    if (key) {
      discardDraft(key);
    } else {
      discardDraft(
        'config',
        Object.keys(pickPageFields(subTab, draft)) as Array<keyof GufoServerConfig>,
      );
    }
  };

  const onDemandWake = savedConfig.sidecar_on_demand_wake ?? true;
  /** 停止的引擎不顯示標示。 */
  const dotClassOf = (states: EngineVisualState[]) => {
    const state = combineVisualStates(states);
    return state === 'stopped' ? null : state;
  };

  /** 各引擎設定頁共用的內容。 */
  const enginePageProps: EnginePageProps = {
    form,
    onUpdateForm: (patch) => setForm((prev) => ({ ...prev, ...patch })),
    hubModels,
    gufoInfo: effectiveGufoInfo,
    gufoInfoLoading,
    onRefreshGufoInfo: () => void refreshGufoInfo(form.gufo_path),
    onSaveConfig: (patch) => savePage(subTab, patch),
    savedSuccess: savedPage === subTab,
    onSave: () => handleSave(subTab),
    onOpenModelHub: () => setSubTab('model_hub'),
  };

  const sidebarGroups: Array<{
    key: string;
    title: string;
    items: Array<{
      id: ConfigSubTab;
      label: string;
      icon: React.ReactNode;
      dotClass?: string | null;
      savedBadge?: boolean;
    }>;
  }> = [
    {
      key: 'engines',
      title: t('configGroup.engines'),
      items: [
        { id: 'model', label: t('configNavShort.model'), icon: <Layers size={15} />, dotClass: dotClassOf([status.state]) },
        ...ENGINE_PAGE_TABS.map((id) => {
          const { titleKey, icon: Icon } = ENGINE_PAGES[id];
          const states = rolesOnPage(id).map((role) => engineVisualState(engines[role], onDemandWake));
          return { id, label: t(titleKey), icon: <Icon size={15} />, dotClass: dotClassOf(states) };
        }),
        { id: 'model_hub', label: t('configNavShort.hub'), icon: <Package size={15} /> },
      ],
    },
    {
      key: 'capabilities',
      title: t('configGroup.capabilities'),
      items: [
        { id: 'mcp_tools', label: t('configNavShort.mcpTools'), icon: <Wrench size={15} /> },
        { id: 'web_search', label: t('configNavShort.webSearch'), icon: <Globe size={15} /> },
      ],
    },
    {
      key: 'system',
      title: t('configGroup.system'),
      items: [
        { id: 'server', label: t('configNavShort.server'), icon: <Cpu size={15} /> },
        { id: 'preferences', label: t('configNavShort.preferences'), icon: <SlidersHorizontal size={15} />, savedBadge: prefSaved },
        { id: 'api_guide', label: t('configNavShort.apiGuide'), icon: <Terminal size={15} /> },
      ],
    },
  ];

  return (
    <div className="config-layout">
      <aside className="config-sidebar" aria-label={t('header.pageTitleConfig')}>
        {sidebarGroups.map((group) => (
          <div key={group.key} className="config-sidebar-group">
            <div className="config-sidebar-group-title">{group.title}</div>
            {group.items.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`config-sidebar-btn ${subTab === item.id ? 'active' : ''}`}
                onClick={() => setSubTab(item.id)}
              >
                <span className="config-sidebar-btn-left">
                  {item.icon}
                  <span>{item.label}</span>
                </span>
                {dirtyPages.has(item.id) && (
                  <span
                    className="config-sidebar-unsaved"
                    role="img"
                    aria-label={t('config.unsavedBadge')}
                    title={t('config.unsavedBadge')}
                  >
                    <Pencil size={12} />
                  </span>
                )}
                {item.dotClass && <span className={`status-dot config-sidebar-dot ${item.dotClass}`} />}
                {item.savedBadge && (
                  <span className="config-sidebar-saved">
                    <Check size={12} />
                  </span>
                )}
              </button>
            ))}
          </div>
        ))}
      </aside>

      <div className="config-content">
        <div className="config-content-inner">
        <SettingsPageContext.Provider
          value={{ isDirty: dirtyPages.has(subTab), onDiscard: handleDiscardPage }}
        >

      {/* 分頁一：模型配置 (Model) */}
      {subTab === 'model' && (
        <ModelConfigView
          form={form}
          onChangeForm={setForm}
          onSaveConfig={(cfg) => savePage('model', cfg)}
          onResetDefaults={() => void handleResetDefaults()}
          isRunning={isRunning}
          pathStatus={pathStatus}
          onBrowse={handleBrowse}
          onBrowseFolder={handleBrowseFolder}
          savedSuccess={savedPage === 'model'}
          onSave={(cfg) => handleSave('model', cfg)}
          hubModels={hubModels}
          gufoInfo={effectiveGufoInfo}
          gufoInfoLoading={gufoInfoLoading}
          onRefreshGufoInfo={() => void refreshGufoInfo(form.gufo_path)}
          onOpenModelHub={() => setSubTab('model_hub')}
          onOpenImageEngine={() => setSubTab('image_engine')}
          status={status}
          isStarting={isStarting}
          onStartServer={onStartServer}
          onStopServer={onStopServer}
        />
      )}

      {subTab === 'image_engine' && <ImageEngineConfigView {...enginePageProps} />}

      {subTab === 'rerank_engine' && (
        <RerankEngineConfigView
          {...enginePageProps}
          ragConfig={ragConfig}
          onApplyToRag={async (rrCfg) => {
            await onSaveRagConfig({
              ...ragConfig,
              rerank_enabled: true,
              rerank_endpoint: `http://127.0.0.1:${rrCfg.port || 12226}/v1`,
              rerank_model: rrCfg.served_model_name || 'Qwen3-Reranker-0.6B',
            });
            discardDraft('rag', ['rerank_enabled', 'rerank_endpoint', 'rerank_model']);
          }}
        />
      )}

      {subTab === 'embedding_engine' && (
        <EmbeddingEngineConfigView
          {...enginePageProps}
          ragConfig={ragConfig}
          onApplyToRag={async (embCfg) => {
            await onSaveRagConfig({
              ...ragConfig,
              embedding_enabled: true,
              embedding_endpoint: `http://127.0.0.1:${embCfg.port || 12224}/v1`,
              embedding_model: embCfg.served_model_name || 'EmbeddingGemma-2',
            });
            discardDraft('rag', ['embedding_enabled', 'embedding_endpoint', 'embedding_model']);
          }}
        />
      )}

      {subTab === 'audio_engine' && <AudioEngineConfigView {...enginePageProps} />}

      {subTab === 'music_engine' && <MusicEngineConfigView {...enginePageProps} />}

      {/* 分頁一點七八：Agent 工具與 MCP Client */}
      {subTab === 'mcp_tools' && <McpToolsConfigView />}

      {/* 分頁一點八：模型與擴充套件中心 (Model & Extension Hub) */}
      {subTab === 'model_hub' && (
        <ModelHubView
          storeDir={form.model_store_dir}
          savedStoreDir={savedConfig.model_store_dir}
          onChangeStoreDir={(dir) => handleChange('model_store_dir', dir)}
          savedSuccess={savedPage === 'model_hub'}
          onSave={() => handleSave('model_hub')}
        />
      )}

      {/* 分頁二：伺服器與網路設定 (Server) */}
      {subTab === 'server' && (
        <>
          {isRunning && (
            <div
              className="server-running-banner"
              style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <Info size={16} />
                <span>
                  語言引擎目前正在運行中 (Port {form.port})。若需變更推論引擎路徑或網路安全設定，請先停止語言引擎。
                </span>
              </div>
              <button
                type="button"
                className="btn btn-danger"
                style={{ fontSize: 12, padding: '4px 10px' }}
                onClick={onStopServer}
              >
                停止語言引擎
              </button>
            </div>
          )}

          {/* 引擎執行檔與模型位置卡片 */}
          <div className="config-card">
            <div className="card-title">
              <HardDrive size={18} color="var(--text-cyan)" />
              <span>{t('models.cardTitle')}</span>
            </div>
            <div className="card-subtitle">
              {t('models.cardDesc')}
            </div>

            <div className="form-grid single-col">
              {/* Gufo 主程式路徑 */}
              <div className="form-group">
                <div className="form-label">
                  <span>Gufo 執行檔路徑 (gufo.exe)</span>
                  {pathStatus.gufo_path ? (
                    <span style={{ color: 'var(--text-green)', display: 'flex', alignItems: 'center', gap: 4 }}>
                      <CheckCircle2 size={13} /> 檔案存在
                    </span>
                  ) : (
                    <span style={{ color: 'var(--text-rose)', display: 'flex', alignItems: 'center', gap: 4 }}>
                      <AlertCircle size={13} /> 檔案不存在
                    </span>
                  )}
                </div>
                <div className="path-input-group">
                  <input
                    type="text"
                    className="form-input"
                    value={form.gufo_path}
                    placeholder="工作目錄相對路徑或絕對路徑，例如: build\release\gufo.exe 或 gufo.exe"
                    disabled={isRunning}
                    onChange={(e) => handleChange('gufo_path', e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ flexShrink: 0, padding: '7px 12px' }}
                    disabled={isRunning}
                    onClick={() =>
                      handleBrowse(
                        'gufo_path',
                        '選擇 Gufo 執行檔 (gufo.exe)',
                        'Gufo 執行檔 (*.exe)',
                        ['exe']
                      )
                    }
                    title="瀏覽選擇執行檔"
                  >
                    <FolderOpen size={14} />
                    <span>瀏覽...</span>
                  </button>
                </div>
                {pathStatus.gufo_path && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      marginTop: 6,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div
                      style={{
                        fontSize: 12,
                        color:
                          effectiveGufoInfo?.supports_qwen4 ||
                          effectiveGufoInfo?.supports_inkling2 ||
                          effectiveGufoInfo?.supports_qwen_image ||
                          effectiveGufoInfo?.supports_qwen3_reranker ||
                          effectiveGufoInfo?.supports_embedding_gemma2 ||
                          effectiveGufoInfo?.supports_deepseek4 ||
                          effectiveGufoInfo?.supports_qwen27 ||
                          effectiveGufoInfo?.supports_nemochonk ||
                          effectiveGufoInfo?.supports_loom
                            ? 'var(--text-green)'
                            : 'var(--text-amber)',
                      }}
                    >
                      {gufoInfoLoading
                        ? '正在偵測 Gufo 引擎版本與擴充能力...'
                        : effectiveGufoInfo
                        ? `偵測到 Gufo ${effectiveGufoInfo.version ? `v${effectiveGufoInfo.version}` : '未知版本'}${
                            effectiveGufoInfo.gpu_family_label ? ` · ${effectiveGufoInfo.gpu_family_label}` : ''
                          } · ${
                            effectiveGufoInfo.supports_inkling2
                              ? '已內建 inkling2'
                              : '尚未內建 inkling2（Inkling 2 Mini 需官方 v0.37.0+）'
                          } · ${
                            effectiveGufoInfo.supports_qwen4
                              ? '已內建 qwen4_35b_a3b 引擎'
                              : '尚未內建 qwen4_35b_a3b（Qwen4 需 v0.40.0+）'
                          } · ${
                            effectiveGufoInfo.supports_deepseek4
                              ? '已內建 deepseek41flash'
                              : '尚未內建 deepseek41flash'
                          } · ${
                            effectiveGufoInfo.supports_qwen27
                              ? '已內建 qwen (27B)'
                              : '尚未內建 qwen (27B)'
                          } · ${
                            effectiveGufoInfo.supports_nemochonk
                              ? '已內建 nemochonk_nano'
                              : '尚未內建 nemochonk_nano（NemoChonk 需 v0.44.0+）'
                          } · ${
                            effectiveGufoInfo.supports_loom
                              ? '已內建 loom'
                              : '尚未內建 loom（Qwythos 需 v0.45.0+）'
                          } · ${
                            effectiveGufoInfo.supports_qwen_image
                              ? '已內建 qwen_image_21 引擎'
                              : '尚未內建 qwen_image_21（生圖需 v0.40.0+）'
                          } · ${
                            effectiveGufoInfo.supports_qwen3_reranker
                              ? '已內建 qwen3_reranker 引擎'
                              : '尚未內建 qwen3_reranker（重排需 v0.39.0+）'
                          } · ${
                            effectiveGufoInfo.supports_embedding_gemma2
                              ? '已內建 embedding_gemma2 引擎'
                              : '尚未內建 embedding_gemma2（嵌入需 v0.40.0+）'
                          }`
                        : '無法讀取 gufo --version 輸出'}
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ fontSize: 11.5, padding: '4px 10px' }}
                      disabled={gufoInfoLoading}
                      onClick={() => refreshGufoInfo(form.gufo_path)}
                    >
                      <RefreshCw size={12} />
                      <span>重新偵測版本</span>
                    </button>
                  </div>
                )}
              </div>

              <div className="form-group">
                <div className="form-label">
                  <label htmlFor="models-root">{t('models.rootLabel')}</label>
                  <span
                    style={{
                      color: pathStatus.models_root ? 'var(--text-green)' : 'var(--text-amber)',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 4,
                    }}
                  >
                    {pathStatus.models_root ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}
                    {t(pathStatus.models_root ? 'models.rootFound' : 'models.rootMissing')}
                  </span>
                </div>
                <div className="path-input-group">
                  <input
                    id="models-root"
                    type="text"
                    className="form-input"
                    value={form.models_root}
                    placeholder="D:\Models"
                    disabled={isRunning}
                    onChange={(e) => handleChange('models_root', e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ flexShrink: 0, padding: '7px 12px' }}
                    disabled={isRunning}
                    onClick={() => void handleBrowseFolder('models_root', t('models.rootBrowse'))}
                    title={t('models.rootBrowse')}
                  >
                    <FolderOpen size={14} />
                    <span>瀏覽...</span>
                  </button>
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
                  {t('models.rootHint')}
                </div>
              </div>
            </div>
          </div>

          {/* 伺服器網路、磁碟快取與安全連線卡片 */}
          <div className="config-card">
            <div className="card-title">
              <Cpu size={18} color="var(--text-purple)" />
              <span>網路綁定、快取與安全連線 (Server &amp; Security)</span>
            </div>
            <div className="card-subtitle">
              管理 OpenAI API 監聽位址與埠號、磁碟 KV 快取、API Key 驗證與內建 HTTPS 代理。
            </div>

            <div className="form-grid">
              {/* 監聽位址 (Bind Host) */}
              <div className="form-group" style={{ gridColumn: 'span 2' }}>
                <div className="form-label">
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Globe size={14} color="var(--text-cyan)" />
                    <span>{t('network.hostLabel')}</span>
                  </span>
                  <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                    {t(LAN_ACCESS_TEXT[access])}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <input
                    type="text"
                    className="form-input"
                    style={{ flex: 1 }}
                    value={form.host}
                    placeholder="0.0.0.0 或 127.0.0.1"
                    disabled={isRunning}
                    onChange={(e) => handleChange('host', e.target.value)}
                  />
                  <button
                    type="button"
                    className={`btn ${form.host === '0.0.0.0' ? 'btn-primary' : 'btn-secondary'}`}
                    style={{ flexShrink: 0, padding: '7px 12px' }}
                    disabled={isRunning}
                    onClick={() => handleChange('host', '0.0.0.0')}
                    title="監聽所有 IPv4 網路介面"
                  >
                    0.0.0.0 (所有 IP)
                  </button>
                  <button
                    type="button"
                    className={`btn ${form.host === '127.0.0.1' ? 'btn-primary' : 'btn-secondary'}`}
                    style={{ flexShrink: 0, padding: '7px 12px' }}
                    disabled={isRunning}
                    onClick={() => handleChange('host', '127.0.0.1')}
                    title="僅允許本機連線"
                  >
                    127.0.0.1 (僅本機)
                  </button>
                </div>
                <div style={hintStyle}>
                  {t('network.hostHint')}
                  {status.https_running && !isRunning && (
                    <span style={{ color: 'var(--text-amber)', display: 'block', marginTop: 4 }}>
                      {t('network.restartNeeded')}
                    </span>
                  )}
                </div>
              </div>

              {/* OpenAI API Port */}
              <div className="form-group">
                <div className="form-label">
                  <span>OpenAI API HTTP 埠號 (Port)</span>
                </div>
                <input
                  type="number"
                  className="form-input"
                  value={form.port}
                  disabled={isRunning}
                  onChange={(e) => handleChange('port', clampInt(e.target.value, 1, 65535))}
                />
              </div>

              {/* 磁碟 Prompt 快取 */}
              <div className="form-group" style={{ gridColumn: 'span 2' }}>
                <div className="form-label">
                  <span>磁碟 Prompt 快取 (--cache-disk)</span>
                </div>
                <label style={checkboxLabelStyle}>
                  <input
                    type="checkbox"
                    checked={form.cache_disk}
                    disabled={isRunning}
                    onChange={(e) => handleChange('cache_disk', e.target.checked)}
                  />
                  <span>將 prompt KV 快取寫入磁碟，重啟後或長 system prompt 可跳過重新 prefill</span>
                </label>
                {form.cache_disk && (
                  <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                    <input
                      type="text"
                      className="form-input"
                      style={{ flex: 2 }}
                      placeholder="快取目錄 (相對路徑以執行檔所在資料夾為準)"
                      value={form.cache_disk_dir}
                      disabled={isRunning}
                      onChange={(e) => handleChange('cache_disk_dir', e.target.value)}
                    />
                    <input
                      type="number"
                      className="form-input"
                      style={{ flex: 1 }}
                      min={0}
                      step={1}
                      title="容量上限 (GiB)，0 = Gufo 預設"
                      placeholder="容量上限 GiB (0 = 預設)"
                      value={form.cache_disk_bytes ? round2(form.cache_disk_bytes / GIB) : 0}
                      disabled={isRunning}
                      onChange={(e) =>
                        handleChange('cache_disk_bytes', Math.round(clampNumber(e.target.value, 0, 4096, 0) * GIB))
                      }
                    />
                  </div>
                )}
              </div>

              {/* API Key 安全保護 */}
              <div className="form-group" style={{ gridColumn: 'span 2' }}>
                <div className="form-label">
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Shield size={14} color="var(--text-green)" />
                    <span>API Key 金鑰保護 (Authorization Bearer Token)</span>
                  </span>
                  <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                    {t(form.api_key.trim() ? 'network.keySet' : 'network.keyEmpty')}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <div style={{ position: 'relative', flex: 1 }}>
                    <input
                      type={showApiKey ? 'text' : 'password'}
                      className="form-input"
                      style={{ width: '100%', paddingRight: 36 }}
                      placeholder={t('network.keyPlaceholder')}
                      value={form.api_key || ''}
                      disabled={isRunning}
                      onChange={(e) => handleChange('api_key', e.target.value)}
                    />
                    <button
                      type="button"
                      style={{
                        position: 'absolute',
                        right: 8,
                        top: '50%',
                        transform: 'translateY(-50%)',
                        background: 'transparent',
                        border: 'none',
                        color: 'var(--text-secondary)',
                        cursor: 'pointer',
                      }}
                      onClick={() => setShowApiKey(!showApiKey)}
                      title={showApiKey ? '隱藏金鑰' : '顯示金鑰'}
                    >
                      {showApiKey ? <EyeOff size={15} /> : <Eye size={15} />}
                    </button>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={isRunning}
                    onClick={generateApiKey}
                    title="隨機生成高強度金鑰"
                  >
                    <Sparkles size={13} color="var(--text-cyan)" />
                    <span>隨機生成</span>
                  </button>
                  {form.api_key && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={isRunning}
                      onClick={() => handleChange('api_key', '')}
                      title="清除金鑰"
                    >
                      <span>清除</span>
                    </button>
                  )}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                  {t('network.keyHint', { port: form.https_port })}{' '}
                  <code>Authorization: Bearer &lt;KEY&gt;</code>
                  {access === 'open' && lanUrl && (
                    <span style={{ color: 'var(--text-green)', display: 'block', marginTop: 4 }}>
                      {t('network.lanUrl', { url: lanUrl })}
                    </span>
                  )}
                  {(access === 'noKey' || access === 'httpsOff') && (
                    <span style={{ color: 'var(--text-amber)', display: 'block', marginTop: 4 }}>
                      {t(LAN_ACCESS_TEXT[access])}
                    </span>
                  )}
                </div>
              </div>

              {/* HTTPS 安全連線設定 */}
              <div className="form-group" style={{ gridColumn: 'span 2' }}>
                <div className="form-label">
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Lock size={14} color="var(--text-sky)" />
                    <span>HTTPS 安全連線設定 (內建 TLS 反向代理)</span>
                  </span>
                  <span style={{ fontSize: 11, color: form.https_enabled ? 'var(--text-green)' : 'var(--text-secondary)' }}>
                    {form.https_enabled ? `已啟用 (Port ${form.https_port})` : '未啟用'}
                  </span>
                </div>
                <label style={checkboxLabelStyle}>
                  <input
                    type="checkbox"
                    checked={form.https_enabled}
                    disabled={isRunning}
                    onChange={(e) => handleChange('https_enabled', e.target.checked)}
                  />
                  <span>{t('network.httpsToggle')}</span>
                </label>
                {form.https_enabled && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
                    <div style={{ display: 'grid', gridTemplateColumns: '180px 1fr', gap: 8, alignItems: 'center' }}>
                      <div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginBottom: 4 }}>HTTPS 埠號</div>
                        <input
                          type="number"
                          className="form-input"
                          value={form.https_port}
                          min={1}
                          max={65535}
                          disabled={isRunning}
                          onChange={(e) => handleChange('https_port', clampInt(e.target.value, 1, 65535))}
                        />
                      </div>
                      <div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginBottom: 4 }}>
                          自訂 TLS 憑證 PEM（選填，留空將自動產生自簽憑證）
                        </div>
                        <div className="path-input-group">
                          <input
                            type="text"
                            className="form-input"
                            placeholder="留空 = 自動產生 gufo-studio.cert.pem"
                            value={form.https_cert_path || ''}
                            disabled={isRunning}
                            onChange={(e) => handleChange('https_cert_path', e.target.value)}
                          />
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ flexShrink: 0, padding: '7px 12px' }}
                            disabled={isRunning}
                            onClick={() =>
                              handleBrowse('https_cert_path', '選擇 TLS 憑證檔 (PEM / CRT)', '憑證檔案 (*.pem;*.crt;*.cer)', [
                                'pem',
                                'crt',
                                'cer',
                              ])
                            }
                          >
                            <FolderOpen size={14} />
                            <span>瀏覽...</span>
                          </button>
                        </div>
                      </div>
                    </div>

                    <div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginBottom: 4 }}>
                        自訂 TLS 私鑰 PEM（選填，需與上方憑證成對提供）
                      </div>
                      <div className="path-input-group">
                        <input
                          type="text"
                          className="form-input"
                          placeholder="留空 = 自動產生 gufo-studio.key.pem"
                          value={form.https_key_path || ''}
                          disabled={isRunning}
                          onChange={(e) => handleChange('https_key_path', e.target.value)}
                        />
                        <button
                          type="button"
                          className="btn btn-secondary"
                          style={{ flexShrink: 0, padding: '7px 12px' }}
                          disabled={isRunning}
                          onClick={() =>
                            handleBrowse('https_key_path', '選擇 TLS 私鑰檔 (PEM / KEY)', '私鑰檔案 (*.pem;*.key)', [
                              'pem',
                              'key',
                            ])
                          }
                        >
                          <FolderOpen size={14} />
                          <span>瀏覽...</span>
                        </button>
                      </div>
                    </div>

                    {!form.https_cert_path.trim() && !form.https_key_path.trim() && (
                      <>
                        <div>
                          <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginBottom: 4 }}>
                            額外憑證 SAN（IP / 網域，選填、逗號分隔）
                          </div>
                          <input
                            type="text"
                            className="form-input"
                            placeholder="例如: 192.168.122.122, gufo.local（留空仍會自動掃描本機介面 IP）"
                            value={form.https_sans || ''}
                            disabled={isRunning}
                            onChange={(e) => handleChange('https_sans', e.target.value)}
                          />
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                          <div style={hintStyle}>
                            未指定自訂憑證時，會自動建立包含 <code>localhost</code>、<code>127.0.0.1</code>、主機名稱、本機所有網路介面 IP 與上方 SAN 的自簽憑證
                            {status.https_cert_path ? <>（目前憑證：<code>{status.https_cert_path}</code>）</> : ''}。
                          </div>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ fontSize: 12, padding: '5px 10px' }}
                            disabled={isRunning}
                            onClick={handleRegenerateCert}
                            title="依目前設定與本機介面重新產生自簽憑證"
                          >
                            <RefreshCw size={12} />
                            <span>重新產生自簽憑證</span>
                          </button>
                        </div>
                      </>
                    )}
                    {certRegenMsg && (
                      <div style={{ fontSize: 12, color: 'var(--text-green)' }}>{certRegenMsg}</div>
                    )}
                  </div>
                )}
              </div>

            </div>

            {/* 底部按鈕區 */}
            <div style={{ marginTop: 24, display: 'flex', justifyContent: 'flex-end', gap: 12 }}>
              <button className="btn btn-secondary" onClick={() => void handleResetDefaults()} disabled={isRunning}>
                <RotateCcw size={14} />
                <span>還原預設配置</span>
              </button>
            </div>
          </div>

          <SettingsActionBar>
            <button className="btn btn-primary" onClick={() => void handleSave('server')} disabled={isRunning}>
              <Save size={14} />
              <span>{savedPage === 'server' ? '已儲存！' : '儲存伺服器配置'}</span>
            </button>
          </SettingsActionBar>
        </>
      )}

      {/* 分頁二：系統啟動偏好設定 (Preferences) - 永遠開放調整，不受 isRunning 限制 */}
      {subTab === 'preferences' && (
        <PreferencesView
          form={form}
          prefSaved={prefSaved}
          onPreferenceChange={(field, value) => void handlePreferenceChange(field, value)}
        />
      )}

      {/* 分頁三：網路搜尋設定 (WebSearch) */}
      {subTab === 'web_search' && (
        <WebSearchSettingsView
          onSaveConfig={onSaveWebSearchConfig}
        />
      )}

      {/* 分頁四：API 串接與效能速度指南 (API & Metrics) */}
      {subTab === 'api_guide' && <ApiGuideView form={savedConfig} status={status} />}

        </SettingsPageContext.Provider>
        </div>
      </div>
    </div>
  );
};
