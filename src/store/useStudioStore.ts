import type { SetStateAction } from 'react';
import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import {
  ActiveInferenceRequest,
  ConfigResetResult,
  EngineStatus,
  GufoBinaryInfo,
  GufoServerConfig,
  HardwareTelemetrySnapshot,
  InferenceMetrics,
  KnowledgeBaseSummary,
  McpConfig,
  McpServerStatus,
  McpToolInfo,
  RagConfig,
  ServerStatus,
  SidecarRole,
  WebSearchConfig,
} from '../types';
import { ENGINES, SIDECAR_ROLES } from '../engines/registry';
import { ENGINE_HTTP_HOST } from '../utils/networkAccess';
import { DEFAULT_WEB_SEARCH_CONFIG } from '../utils/webSearchHelpers';
import type { LogEntry } from '../utils/observabilityHelpers';
import { DEFAULT_MCP_CONFIG } from '../utils/toolCalling';
import { isImageModelFamily } from '../utils/imageModels';
import { DEFAULT_RAG_PROMPT_TEMPLATE } from '../utils/modelHelpers';
import { applyProfileToConfig } from '../utils/modelProfiles';
import { diffFields, isSameValue, omitFields, pickPageFields, settleDraft } from '../utils/configDraft';
import {
  Locale,
  ThemeMode,
  readSavedThemeMode,
  saveThemeMode,
} from '../utils/i18n';
import { readWorkspaceTabPrefs, resolveFallbackProjectTab } from '../utils/workspaceTabPrefs';

export type MainTab =
  | 'project'
  | 'chat'
  | 'image'
  | 'audio'
  | 'music'
  | 'code'
  | 'writing'
  | 'rag'
  | 'config'
  | 'logs';
export type LogsSubTab = 'logs' | 'hardware' | 'benchmark';
export type ConfigSubTab =
  | 'model'
  | 'image_engine'
  | 'rerank_engine'
  | 'embedding_engine'
  | 'audio_engine'
  | 'music_engine'
  | 'mcp_tools'
  | 'model_hub'
  | 'server'
  | 'web_search'
  | 'preferences'
  | 'api_guide';

/** 可在表單中編輯、需要保留未儲存內容的設定。 */
export interface SettingsMap {
  config: GufoServerConfig;
  webSearch: WebSearchConfig;
  rag: RagConfig;
  mcp: McpConfig;
}
export type SettingsKey = keyof SettingsMap;
export type SettingsDrafts = { [K in SettingsKey]: Partial<SettingsMap[K]> };

/** 只寫入有變更的欄位；傳入函式時會取得輪到執行當下的最新設定。 */
export type ConfigPatch =
  | Partial<GufoServerConfig>
  | ((current: GufoServerConfig) => Partial<GufoServerConfig>);

const MAX_LOG_LINES = 1000;
/** 日誌密集時合併更新，避免每一行都重繪日誌頁。 */
const LOG_FLUSH_MS = 100;

let nextLogId = 0;
let pendingLogs: LogEntry[] = [];
let logFlushTimer: ReturnType<typeof setTimeout> | undefined;

const toLogEntry = (text: string): LogEntry => ({ id: nextLogId++, text });

function takePendingLogs(): LogEntry[] {
  clearTimeout(logFlushTimer);
  logFlushTimer = undefined;
  const batch = pendingLogs;
  pendingLogs = [];
  return batch;
}
const MAX_METRICS = 50;

export const INITIAL_RAG_CONFIG: RagConfig = {
  chunk_size: 800,
  chunk_overlap: 120,
  top_k: 5,
  min_score: 0.05,
  embedding_enabled: false,
  embedding_endpoint: 'http://127.0.0.1:12224/v1',
  embedding_model: '',
  embedding_api_key: '',
  hybrid_alpha: 0.6,
  rerank_enabled: false,
  rerank_endpoint: 'http://127.0.0.1:12226/v1',
  rerank_model: 'Qwen3-Reranker-0.6B',
  rerank_api_key: '',
  rerank_candidate_k: 20,
  rerank_min_score: 0.1,
  system_prompt_template: DEFAULT_RAG_PROMPT_TEMPLATE,
};

export const INITIAL_STATUS: ServerStatus = {
  state: 'stopped',
  pid: null,
  port: 12223,
  host: '127.0.0.1',
  served_model_name: 'flash-next',
  model_family: 'qwen3.8-flash-next',
  speculative: 'mtp',
  endpoint: 'http://127.0.0.1:12223/v1',
  uptime_secs: 0,
  error_message: null,
  https_enabled: true,
  https_port: 12443,
  https_running: false,
  https_endpoint: 'https://127.0.0.1:12443/v1',
  https_cert_path: null,
  lan_ip: null,
};

/** 修改預設值時，要一併更新 Rust 的 `Default` 與 `__tests__/default-config.json`。 */
export const INITIAL_CONFIG: GufoServerConfig = {
  gufo_path: 'build\\release\\gufo.exe',
  models_root: 'D:\\Models',
  model_store_dir: '',
  model_family: 'qwen3.8-flash-next',
  model_path:
    'models\\Qwen3.8-Flash-Next-GGUF\\Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf',
  mtp_path:
    'models\\Qwen3.8-Flash-Next-GGUF\\mtp-Qwen3.8-Flash-Next-shared-Q8_0.gguf',
  dspark_path: '',
  dflash_path: '',
  vision_path: 'models\\Qwen3.8-Flash-Next-GGUF\\mmproj-BF16.gguf',
  served_model_name: 'flash-next',
  host: '0.0.0.0',
  port: 12223,
  context: 131072,
  sessions: 2,
  max_request_bytes: 67108864,
  max_output_bytes: 8388608,
  think: 'off',
  reasoning_effort: 'auto',
  reasoning_budget: -1,
  preserve_thinking: 'auto',
  temperature: 0.0,
  speculative: 'mtp',
  mtp_policy: 'survival',
  prompt_lookup: true,
  yarn_mode: 'auto',
  image_loras: '',
  image_lora_defaults: '',
  extra_args: '',
  model_profiles: [],
  active_profile_id: '',
  api_key: '',
  auto_open_gui: true,
  auto_start_server: false,
  max_tokens: 32768,
  draft_tokens: 0,
  mtp_draft_vocab: 'full',
  prefill_chunk: 0,
  cache_disk: true,
  cache_disk_dir: 'gufo-cache',
  cache_disk_bytes: 0,
  https_enabled: true,
  https_port: 12443,
  https_cert_path: '',
  https_key_path: '',
  https_sans: '',
  image_server: {
    auto_start: false,
    model_family: 'qwen-image-2.1-turbo',
    model_path: 'qwen-image-2.1-turbo',
    served_model_name: 'Qwen-Image-2.1-Turbo',
    port: 12225,
    max_request_bytes: 67108864,
    steps_default: 0,
    loras: '',
    lora_defaults: '',
    extra_args: '',
    profiles: [],
    active_profile_id: '',
  },
  rerank_server: {
    auto_start: false,
    model_path: 'qwen3-reranker-0.6b',
    served_model_name: 'Qwen3-Reranker-0.6B',
    port: 12226,
    max_request_bytes: 16777216,
    extra_args: '',
  },
  embedding_server: {
    auto_start: false,
    model_path: 'embeddinggemma-2',
    served_model_name: 'EmbeddingGemma-2',
    port: 12224,
    max_request_bytes: 16777216,
    default_prompt_name: '',
    npu: false,
    extra_args: '',
  },
  asr_server: {
    auto_start: false,
    model_path: 'qwen3-asr',
    mmproj_path: '',
    served_model_name: 'Qwen3-ASR-1.7B',
    port: 12227,
    context: 1024,
    max_request_bytes: 67108864,
    npu: false,
    extra_args: '',
  },
  tts_server: {
    auto_start: false,
    model_path: 'qwen3-tts',
    mmproj_path: '',
    served_model_name: 'Qwen3-TTS-1.7B',
    port: 12228,
    context: 4096,
    max_request_bytes: 16777216,
    default_voice: '',
    voices: '',
    voice_langs: '',
    voice_texts: '',
    npu: false,
    extra_args: '',
  },
  music_server: {
    auto_start: false,
    model_path: 'yue2-3b',
    vae_path: '',
    served_model_name: 'yue2-3b',
    port: 12229,
    max_request_bytes: 16777216,
    job_root: 'gufo-media-jobs',
    job_ttl_secs: 3600,
    extra_args: '',
  },
  sidecar_idle_unload_minutes: 0,
  sidecar_on_demand_wake: true,
};

function initialEngineStatus(role: SidecarRole): EngineStatus {
  const engine = INITIAL_CONFIG[ENGINES[role].configField];
  return {
    role,
    state: 'stopped',
    pid: null,
    port: engine.port,
    host: ENGINE_HTTP_HOST,
    served_model_name: engine.served_model_name,
    ...('model_family' in engine ? { model_family: engine.model_family } : {}),
    endpoint: `http://127.0.0.1:${engine.port}/v1`,
    https_endpoint: `https://127.0.0.1:${INITIAL_CONFIG.https_port}/v1`,
    uptime_secs: 0,
    error_message: null,
    idle_secs: 0,
    idle_unloaded: false,
    in_flight_requests: 0,
  };
}

export const INITIAL_ENGINES = Object.fromEntries(
  SIDECAR_ROLES.map((role) => [role, initialEngineStatus(role)]),
) as Record<SidecarRole, EngineStatus>;

export interface StudioState {
  activeTab: MainTab;
  configSubTab: ConfigSubTab;
  logsSubTab: LogsSubTab;
  themeMode: ThemeMode;
  locale: Locale;
  isStarting: boolean;
  isSwitchingProfile: boolean;
  gufoInfo: GufoBinaryInfo | null;
  config: GufoServerConfig;
  /** 尚未儲存的設定欄位，只留在記憶體。 */
  settingsDrafts: SettingsDrafts;
  status: ServerStatus;
  /** 主引擎以外各引擎的狀態。 */
  engines: Record<SidecarRole, EngineStatus>;
  /** 已送出啟動指令、尚未得到結果的引擎。 */
  startingEngines: Partial<Record<SidecarRole, boolean>>;
  hardwareTelemetry: HardwareTelemetrySnapshot | null;
  logs: LogEntry[];
  metricsHistory: InferenceMetrics[];
  activeRequest: ActiveInferenceRequest | null;
  kbList: KnowledgeBaseSummary[];
  ragEnabled: boolean;
  selectedKbIds: string[];
  ragConfig: RagConfig;
  webSearchEnabled: boolean;
  webSearchConfig: WebSearchConfig;
  agentToolsEnabled: boolean;
  mcpConfig: McpConfig;
  mcpTools: McpToolInfo[];
  mcpStatuses: McpServerStatus[];

  setActiveTab: (tab: MainTab) => void;
  setConfigSubTab: (subTab: ConfigSubTab) => void;
  setLogsSubTab: (subTab: LogsSubTab) => void;
  openHardwareTelemetry: () => void;
  openBenchmark: () => void;
  setThemeMode: (mode: ThemeMode) => void;
  cycleThemeMode: () => void;
  setGufoInfo: (info: GufoBinaryInfo | null) => void;
  refreshGufoInfo: (gufoPathOverride?: string) => Promise<void>;
  switchProfileAndRestart: (
    profileId: string
  ) => Promise<{ restarted: boolean; profileName: string }>;
  openWebSearchSettings: () => void;
  openConfigPage: (subTab: ConfigSubTab) => void;
  openModelConfig: () => void;
  openModelHub: () => void;
  openMcpToolsConfig: () => void;

  appendLog: (line: string) => void;
  clearLogs: () => void;
  pushMetrics: (metric: InferenceMetrics) => void;
  setActiveRequest: (req: ActiveInferenceRequest | null) => void;
  clearActiveRequestIfMatch: (requestId: string) => void;

  setRagEnabled: (enabled: boolean) => void;
  toggleKbId: (id: string) => void;
  setWebSearchEnabled: (enabled: boolean) => void;
  setAgentToolsEnabled: (enabled: boolean) => void;
  applyKbList: (list: KnowledgeBaseSummary[]) => void;

  initFromBackend: () => Promise<void>;
  pollStatuses: () => Promise<void>;
  refreshPrimaryStatus: () => Promise<void>;
  refreshEngine: (role: SidecarRole) => Promise<void>;
  refreshHardwareTelemetry: () => Promise<void>;
  startServer: () => Promise<void>;
  stopServer: () => Promise<void>;
  /** 以已儲存的設定啟動；失敗時切換到日誌頁並拋出錯誤。 */
  startEngine: (role: SidecarRole) => Promise<void>;
  stopEngine: (role: SidecarRole) => Promise<void>;
  /** 按需喚醒引擎，就緒後回傳最新狀態。 */
  wakeEngine: (role: SidecarRole) => Promise<EngineStatus>;
  saveConfig: (patch: ConfigPatch) => Promise<void>;
  updateSettingsDraft: <K extends SettingsKey>(
    key: K,
    action: SetStateAction<SettingsMap[K]>,
  ) => void;
  /** 捨棄未儲存的內容；未指定欄位時捨棄整份草稿。 */
  discardSettingsDraft: <K extends SettingsKey>(
    key: K,
    fields?: ReadonlyArray<keyof SettingsMap[K]>,
  ) => void;
  /** 備份後還原預設配置，回傳備份檔名。 */
  resetDefaults: () => Promise<string | null>;
  refreshRagKbs: () => Promise<void>;
  saveRagConfig: (newCfg: RagConfig) => Promise<void>;
  saveWebSearchConfig: (newCfg: WebSearchConfig) => Promise<void>;
  refreshMcpState: () => Promise<void>;
  saveMcpConfig: (newCfg: McpConfig) => Promise<McpConfig>;
}

export function getSavedSettings<K extends SettingsKey>(
  state: StudioState,
  key: K,
): SettingsMap[K] {
  const saved: SettingsMap = {
    config: state.config,
    webSearch: state.webSearchConfig,
    rag: state.ragConfig,
    mcp: state.mcpConfig,
  };
  return saved[key];
}

function withDraft<K extends SettingsKey>(
  state: StudioState,
  key: K,
  draft: Partial<SettingsMap[K]>,
): Pick<StudioState, 'settingsDrafts'> {
  return { settingsDrafts: { ...state.settingsDrafts, [key]: draft } };
}

/** 設定寫入成功後，移除草稿中已經儲存的欄位。 */
function withSettledDraft<K extends SettingsKey>(
  state: StudioState,
  key: K,
  submitted: SettingsMap[K],
  saved: SettingsMap[K],
): Pick<StudioState, 'settingsDrafts'> {
  const draft = state.settingsDrafts[key] as Partial<SettingsMap[K]>;
  return withDraft(state, key, settleDraft(draft, submitted, saved));
}

const fetchEngineStatus = (role: SidecarRole) =>
  invoke<EngineStatus>('get_engine_status', { role });

const fetchAllStatuses = () =>
  Promise.all([
    invoke<ServerStatus>('get_server_status'),
    Promise.all(SIDECAR_ROLES.map(fetchEngineStatus)),
  ]);

/** 內容相同的狀態保留原物件，輪詢時才不會重繪沒有變化的引擎。 */
function withEngineStatuses(
  state: StudioState,
  statuses: EngineStatus[],
): Pick<StudioState, 'engines'> {
  const changed = statuses.filter((st) => !isSameValue(st, state.engines[st.role]));
  if (changed.length === 0) return { engines: state.engines };
  return {
    engines: { ...state.engines, ...Object.fromEntries(changed.map((st) => [st.role, st])) },
  };
}

let configWrites: Promise<unknown> = Promise.resolve();

/** 設定檔寫入依序執行，避免連續儲存時以舊設定蓋掉前一次的結果。 */
function enqueueConfigWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = configWrites.then(task);
  configWrites = run.catch(() => {});
  return run;
}

export const useStudioStore = create<StudioState>((set, get) => ({
  activeTab: resolveFallbackProjectTab('chat', readWorkspaceTabPrefs()),
  configSubTab: 'model',
  logsSubTab: 'logs',
  themeMode: readSavedThemeMode(),
  // 英文翻譯尚未完成，因此不提供切換，也忽略舊版儲存的選擇
  locale: 'zh-TW',
  isStarting: false,
  isSwitchingProfile: false,
  gufoInfo: null,
  config: INITIAL_CONFIG,
  settingsDrafts: { config: {}, webSearch: {}, rag: {}, mcp: {} },
  status: INITIAL_STATUS,
  engines: INITIAL_ENGINES,
  startingEngines: {},
  hardwareTelemetry: null,
  logs: [],
  metricsHistory: [],
  activeRequest: null,
  kbList: [],
  ragEnabled: false,
  selectedKbIds: [],
  ragConfig: INITIAL_RAG_CONFIG,
  webSearchEnabled: false,
  webSearchConfig: DEFAULT_WEB_SEARCH_CONFIG,
  agentToolsEnabled: false,
  mcpConfig: DEFAULT_MCP_CONFIG,
  mcpTools: [],
  mcpStatuses: [],

  setActiveTab: (activeTab) => set({ activeTab }),
  setConfigSubTab: (configSubTab) => set({ configSubTab }),
  setLogsSubTab: (logsSubTab) => set({ logsSubTab }),
  openHardwareTelemetry: () => set({ activeTab: 'logs', logsSubTab: 'hardware' }),
  openBenchmark: () => set({ activeTab: 'logs', logsSubTab: 'benchmark' }),
  setThemeMode: (themeMode) => {
    saveThemeMode(themeMode);
    set({ themeMode });
  },
  cycleThemeMode: () => {
    const current = get().themeMode;
    const next: ThemeMode =
      current === 'dark' ? 'light' : current === 'light' ? 'system' : 'dark';
    saveThemeMode(next);
    set({ themeMode: next });
  },
  setGufoInfo: (gufoInfo) => set({ gufoInfo }),
  refreshGufoInfo: async (gufoPathOverride) => {
    const targetPath = (gufoPathOverride ?? get().config.gufo_path ?? '').trim();
    if (!targetPath) {
      set({ gufoInfo: null });
      return;
    }
    try {
      const info = await invoke<GufoBinaryInfo>('inspect_gufo_binary', { gufoPath: targetPath });
      set({ gufoInfo: info });
    } catch {
      // 忽略版本或 GPU 探測失敗
    }
  },
  switchProfileAndRestart: async (profileId) => {
    const { config, status } = get();
    const found = (config.model_profiles || []).find(
      (p) => !p.id.startsWith('__family_') && p.id === profileId
    );
    if (!found) {
      throw new Error('找不到指定的模型設定檔');
    }
    set({ isSwitchingProfile: true });
    try {
      const profilePatch = (current: GufoServerConfig) =>
        pickPageFields('model', applyProfileToConfig(current, found));
      await get().saveConfig(profilePatch);
      // 切換設定檔即取代整個對話引擎頁，未儲存的編輯不再適用
      get().discardSettingsDraft(
        'config',
        Object.keys(profilePatch(config)) as Array<keyof GufoServerConfig>,
      );
      const wasActive = status.state === 'running' || status.state === 'starting';
      if (wasActive) {
        await get().stopServer();
        await get().startServer();
      }
      return { restarted: wasActive, profileName: found.name };
    } finally {
      set({ isSwitchingProfile: false });
    }
  },
  openWebSearchSettings: () => set({ configSubTab: 'web_search', activeTab: 'config' }),
  openConfigPage: (configSubTab) => set({ configSubTab, activeTab: 'config' }),
  openModelConfig: () => set({ configSubTab: 'model', activeTab: 'config' }),
  openModelHub: () => set({ configSubTab: 'model_hub', activeTab: 'config' }),

  appendLog: (line) => {
    pendingLogs.push(toLogEntry(line));
    if (pendingLogs.length > MAX_LOG_LINES) pendingLogs.shift();
    // 視窗隱藏在系統匣時 requestAnimationFrame 不會執行，因此用 setTimeout
    logFlushTimer ??= setTimeout(() => {
      const batch = takePendingLogs();
      set((state) => ({ logs: [...state.logs, ...batch].slice(-MAX_LOG_LINES) }));
    }, LOG_FLUSH_MS);
  },

  clearLogs: () => {
    takePendingLogs();
    set({ logs: [] });
  },

  pushMetrics: (metric) =>
    set((state) => ({
      metricsHistory: [...state.metricsHistory.slice(-(MAX_METRICS - 1)), metric],
      activeRequest:
        state.activeRequest && state.activeRequest.request_id === metric.request_id
          ? null
          : state.activeRequest,
    })),

  setActiveRequest: (activeRequest) => set({ activeRequest }),

  clearActiveRequestIfMatch: (requestId) =>
    set((state) => ({
      activeRequest:
        state.activeRequest && state.activeRequest.request_id === requestId
          ? null
          : state.activeRequest,
    })),

  setRagEnabled: (ragEnabled) => set({ ragEnabled }),

  toggleKbId: (id) =>
    set((state) => ({
      selectedKbIds: state.selectedKbIds.includes(id)
        ? state.selectedKbIds.filter((item) => item !== id)
        : [...state.selectedKbIds, id],
    })),

  setWebSearchEnabled: (webSearchEnabled) => set({ webSearchEnabled }),
  setAgentToolsEnabled: (agentToolsEnabled) => set({ agentToolsEnabled }),
  openMcpToolsConfig: () => set({ configSubTab: 'mcp_tools', activeTab: 'config' }),

  applyKbList: (list) =>
    set((state) => {
      const prevIds = new Set(state.kbList.map((k) => k.id));
      const validSet = new Set(list.map((k) => k.id));
      const newlyAdded = list.filter((k) => !prevIds.has(k.id)).map((k) => k.id);
      const kept = state.selectedKbIds.filter((id) => validSet.has(id));
      return {
        kbList: list,
        selectedKbIds: Array.from(new Set([...kept, ...newlyAdded])),
      };
    }),

  initFromBackend: async () => {
    let cfg = await invoke<GufoServerConfig>('get_config');

    // 一次性遷移：舊版把設定存在 localStorage，若磁碟尚無設定檔則沿用並寫回磁碟
    const legacy = localStorage.getItem('gufo_studio_config');
    if (legacy) {
      try {
        if (!(await invoke<boolean>('has_saved_config'))) {
          const parsed = JSON.parse(legacy);
          const isStaleAbsolute =
            typeof parsed?.gufo_path === 'string' &&
            (parsed.gufo_path.includes('D:\\Agents\\gufo') ||
              parsed.gufo_path.includes('D:/Agents/gufo'));
          if (parsed && typeof parsed === 'object' && !isStaleAbsolute) {
            const migrated = { ...cfg, ...parsed };
            await invoke('save_config', { config: migrated });
            cfg = migrated;
          }
        }
        localStorage.removeItem('gufo_studio_config');
      } catch (e) {
        // 保留原資料，下次啟動再試
        console.warn('舊版設定遷移失敗，改用磁碟設定:', e);
      }
    }

    const [
      [currentStatus, engineStatuses],
      recentLogs,
      recentMetrics,
      loadedRagCfg,
      loadedKbs,
      loadedWebCfg,
    ] = await Promise.all([
      fetchAllStatuses(),
      invoke<string[]>('get_recent_logs'),
      invoke<InferenceMetrics[]>('get_recent_metrics'),
      invoke<RagConfig>('rag_get_config'),
      invoke<KnowledgeBaseSummary[]>('rag_list_kbs'),
      invoke<WebSearchConfig>('web_search_get_config'),
    ]);

    // recentLogs 已包含等待中的日誌，不捨棄會重複顯示
    takePendingLogs();
    set((state) => ({
      config: cfg,
      status: currentStatus,
      ...withEngineStatuses(state, engineStatuses),
      logs: recentLogs.map(toLogEntry),
      metricsHistory: recentMetrics && recentMetrics.length > 0 ? recentMetrics : [],
      ragConfig: loadedRagCfg,
      kbList: loadedKbs,
      selectedKbIds: loadedKbs.map((k) => k.id),
      webSearchConfig: loadedWebCfg,
    }));
    void get().refreshGufoInfo(cfg.gufo_path);
    void get().refreshHardwareTelemetry();
    void get().refreshMcpState();
  },

  refreshMcpState: async () => {
    try {
      const [mcpConfig, mcpStatuses, mcpTools] = await Promise.all([
        invoke<McpConfig>('mcp_get_config'),
        invoke<McpServerStatus[]>('mcp_list_servers_status'),
        invoke<McpToolInfo[]>('mcp_list_all_tools'),
      ]);
      set((s) => ({
        mcpConfig,
        mcpStatuses,
        mcpTools,
        ...withSettledDraft(s, 'mcp', mcpConfig, mcpConfig),
      }));
    } catch {
      // 非 Tauri 環境或 MCP 尚未就緒時略過
    }
  },

  saveMcpConfig: async (newCfg) => {
    const saved = await invoke<McpConfig>('mcp_save_config', { config: newCfg });
    set((s) => ({ mcpConfig: saved, ...withSettledDraft(s, 'mcp', newCfg, saved) }));
    await get().refreshMcpState();
    return saved;
  },

  pollStatuses: async () => {
    const [s, engineStatuses] = await fetchAllStatuses();
    set((state) => ({
      status: s,
      ...withEngineStatuses(state, engineStatuses),
      activeRequest: s.state !== 'running' ? null : state.activeRequest,
    }));
  },

  refreshPrimaryStatus: async () => {
    const s = await invoke<ServerStatus>('get_server_status');
    set((state) => ({
      status: s,
      activeRequest: s.state !== 'running' ? null : state.activeRequest,
    }));
  },

  refreshEngine: async (role) => {
    const engineStatus = await fetchEngineStatus(role);
    set((state) => withEngineStatuses(state, [engineStatus]));
  },

  refreshHardwareTelemetry: async () => {
    try {
      const telemetry = await invoke<HardwareTelemetrySnapshot>('get_hardware_telemetry');
      set({ hardwareTelemetry: telemetry });
    } catch {
      // 忽略遙測採樣錯誤
    }
  },

  startServer: async () => {
    const { config, activeTab, appendLog } = get();
    set({ isStarting: true });
    try {
      appendLog('[系統] 收到啟動指令，正在配置伺服器...');
      const res = await invoke<ServerStatus>('start_server', { config });
      set({
        status: res,
        activeTab:
          isImageModelFamily(res.model_family || config.model_family) && activeTab === 'chat'
            ? 'image'
            : activeTab,
      });
    } catch (err) {
      const current = await invoke<ServerStatus>('get_server_status');
      set({ status: current, activeTab: 'logs' });
      throw err;
    } finally {
      set({ isStarting: false });
    }
  },

  stopServer: async () => {
    const res = await invoke<ServerStatus>('stop_server');
    set({ status: res, activeRequest: null });
  },

  startEngine: async (role) => {
    const setStarting = (starting: boolean) =>
      set((s) => ({ startingEngines: { ...s.startingEngines, [role]: starting } }));
    const { logTags, configField } = ENGINES[role];
    const { config, appendLog } = get();
    setStarting(true);
    try {
      appendLog(
        `${logTags[0]} 收到啟動指令，正在載入 ${config[configField].served_model_name}...`,
      );
      const engineStatus = await invoke<EngineStatus>('start_engine', { role });
      set((s) => withEngineStatuses(s, [engineStatus]));
    } catch (err) {
      await get()
        .refreshEngine(role)
        .catch(() => {});
      set({ activeTab: 'logs' });
      throw err;
    } finally {
      setStarting(false);
    }
  },

  stopEngine: async (role) => {
    const engineStatus = await invoke<EngineStatus>('stop_engine', { role });
    set((s) => withEngineStatuses(s, [engineStatus]));
  },

  wakeEngine: async (role) => {
    await invoke('wake_sidecar_engine', { role });
    await get().refreshEngine(role);
    return get().engines[role];
  },

  updateSettingsDraft: (key, action) =>
    set((s) => {
      const saved = getSavedSettings(s, key);
      const next =
        typeof action === 'function' ? action({ ...saved, ...s.settingsDrafts[key] }) : action;
      return withDraft(s, key, diffFields(saved, next));
    }),

  discardSettingsDraft: (key, fields) =>
    set((s) => withDraft(s, key, fields ? omitFields(s.settingsDrafts[key], fields) : {})),

  // 寫入成功才更新 store，失敗時畫面與磁碟才不會不一致
  saveConfig: (patch) =>
    enqueueConfigWrite(async () => {
      const current = get().config;
      const next = { ...current, ...(typeof patch === 'function' ? patch(current) : patch) };
      await invoke('save_config', { config: next });
      set((s) => ({ config: next, ...withSettledDraft(s, 'config', next, next) }));
    }),

  resetDefaults: () =>
    enqueueConfigWrite(async () => {
      const { config, backup_name } = await invoke<ConfigResetResult>('reset_config');
      set((s) => ({ config, ...withDraft(s, 'config', {}) }));
      return backup_name;
    }),

  refreshRagKbs: async () => {
    try {
      const list = await invoke<KnowledgeBaseSummary[]>('rag_list_kbs');
      get().applyKbList(list);
    } catch (err) {
      console.error('載入知識庫列表失敗:', err);
    }
  },

  saveRagConfig: async (newCfg) => {
    const saved = await invoke<RagConfig>('rag_save_config', { config: newCfg });
    set((s) => ({ ragConfig: saved, ...withSettledDraft(s, 'rag', newCfg, saved) }));
  },

  saveWebSearchConfig: async (newCfg) => {
    const saved = await invoke<WebSearchConfig>('web_search_save_config', { config: newCfg });
    set((s) => ({ webSearchConfig: saved, ...withSettledDraft(s, 'webSearch', newCfg, saved) }));
  },
}));
