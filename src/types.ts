export type ServerState = 'stopped' | 'starting' | 'running' | 'error';

export type ModelFamily =
  | 'qwen3.8-flash-next'
  | 'inkling-2-mini'
  | 'qwen4-35b-a3b'
  | 'deepseek-v4-flash'
  | 'qwen3.8-27b'
  | 'nemochonk-nano-95b-a7b'
  | 'qwythos-9b'
  | 'qwen-image-2.1'
  | 'qwen-image-2.1-turbo'
  | 'flux-klein'
  | 'krea2'
  | 'custom-image'
  | 'custom';
export type YarnMode = 'auto' | 'on' | 'off';
export type SpeculativeMode = 'mtp' | 'dspark' | 'dflash2' | 'off';
export type ServerReasoningEffort =
  | 'auto'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';
export type ChatReasoningEffort = 'auto' | 'none' | Exclude<ServerReasoningEffort, 'auto'>;
export type PreserveThinkingMode = 'auto' | 'on' | 'off';

export interface GufoBinaryInfo {
  version: string | null;
  revision: string | null;
  extensions: string[];
  providers: string[];
  supports_inkling2: boolean;
  supports_qwen4: boolean;
  supports_qwen_image: boolean;
  supports_flux_klein?: boolean;
  supports_krea2?: boolean;
  supports_qwen3_reranker: boolean;
  supports_embedding_gemma2: boolean;
  supports_qwen3_asr: boolean;
  supports_qwen3_tts: boolean;
  supports_yue2: boolean;
  supports_deepseek4: boolean;
  supports_qwen27: boolean;
  supports_nemochonk?: boolean;
  supports_loom?: boolean;
  gpu_arch: string | null;
  gpu_name: string | null;
  gpu_family_label: string | null;
  raw_output: string;
}

export interface ModelProfile {
  id: string;
  name: string;
  model_family: ModelFamily;
  model_path: string;
  mtp_path: string;
  dspark_path: string;
  dflash_path?: string;
  vision_path: string;
  served_model_name: string;
  context: number;
  sessions: number;
  think: 'off' | 'on' | 'auto';
  reasoning_effort?: ServerReasoningEffort;
  reasoning_budget?: number;
  preserve_thinking?: PreserveThinkingMode;
  temperature: number;
  max_tokens: number;
  speculative: SpeculativeMode;
  yarn_mode: YarnMode;
  image_loras?: string;
  image_lora_defaults?: string;
  extra_args: string;
}

export interface GufoServerConfig {
  gufo_path: string;
  /** 自動偵測模型時搜尋的根目錄。 */
  models_root: string;
  /** 模型庫位置，即 `gufo model install` 的下載目錄；空字串由 gufo 決定。 */
  model_store_dir: string;
  model_family: ModelFamily;
  model_path: string;
  mtp_path: string;
  dspark_path: string;
  dflash_path: string;
  vision_path: string;
  served_model_name: string;
  host: string;
  port: number;
  context: number;
  sessions: number;
  max_request_bytes: number;
  max_output_bytes: number;
  think: 'off' | 'on' | 'auto';
  reasoning_effort: ServerReasoningEffort;
  reasoning_budget: number;
  preserve_thinking: PreserveThinkingMode;
  temperature: number;
  speculative: SpeculativeMode;
  mtp_policy: 'survival' | 'length';
  prompt_lookup: boolean;
  yarn_mode: YarnMode;
  image_loras: string;
  image_lora_defaults: string;
  extra_args: string;
  model_profiles: ModelProfile[];
  active_profile_id: string;
  api_key: string;
  auto_open_gui: boolean;
  auto_start_server: boolean;
  /** 請求未指定 max_tokens 時的預設生成上限 (0 = Gufo 預設，直到 EOS 或 context 用盡) */
  max_tokens: number;
  /** MTP 每輪草稿 token 數 (0 = Gufo 預設) */
  draft_tokens: number;
  mtp_draft_vocab: 'full' | 'latin';
  /** Prefill 分塊大小 (0 = Gufo 預設) */
  prefill_chunk: number;
  cache_disk: boolean;
  cache_disk_dir: string;
  /** 磁碟快取容量上限 bytes (0 = Gufo 預設) */
  cache_disk_bytes: number;
  https_enabled: boolean;
  https_port: number;
  https_cert_path: string;
  https_key_path: string;
  https_sans: string;
  image_server: ImageServerConfig;
  rerank_server: RerankServerConfig;
  embedding_server: EmbeddingServerConfig;
  asr_server: AsrServerConfig;
  tts_server: TtsServerConfig;
  music_server: MusicServerConfig;
  /** 副引擎閒置自動卸載分鐘數 (0 = 停用，永不自動卸載；主引擎不受影響) */
  sidecar_idle_unload_minutes: number;
  /** 用量接近 Context 上限時自動把較早的內容壓縮成摘要。 */
  context_auto_compact?: boolean;
  /** 觸發自動壓縮的 Context 使用百分比。 */
  context_compact_percent?: number;
  /** 偵測模型重複輸出並中止重試。 */
  thinking_loop_guard?: boolean;
  /** 單次思考的 Token 上限，超過時由引擎強制結束思考；0 = 不限制。 */
  thinking_max_tokens?: number;
  /** 請求命中已停止或待命的副引擎時，自動按需喚醒並等待就緒 */
  sidecar_on_demand_wake: boolean;
}

export interface EmbeddingServerConfig {
  auto_start: boolean;
  model_path: string;
  served_model_name: string;
  port: number;
  max_request_bytes: number;
  default_prompt_name: string;
  npu: boolean;
  extra_args: string;
}

export interface AsrServerConfig {
  auto_start: boolean;
  model_path: string;
  mmproj_path: string;
  served_model_name: string;
  port: number;
  context: number;
  max_request_bytes: number;
  npu: boolean;
  extra_args: string;
}

export interface TtsServerConfig {
  auto_start: boolean;
  model_path: string;
  mmproj_path: string;
  served_model_name: string;
  port: number;
  context: number;
  max_request_bytes: number;
  default_voice: string;
  voices: string;
  voice_langs: string;
  voice_texts: string;
  npu: boolean;
  extra_args: string;
}

export interface MusicServerConfig {
  auto_start: boolean;
  model_path: string;
  vae_path: string;
  served_model_name: string;
  port: number;
  max_request_bytes: number;
  job_root: string;
  job_ttl_secs: number;
  extra_args: string;
}

export interface HubComponent {
  role: string;
  option: string;
  install: string;
  source: string;
  bytes: number;
  installed: boolean;
}

export interface HubModel {
  id: string;
  extension: string;
  description: string;
  status: string;
  downloadable: boolean;
  extension_status: string;
  extension_version: string;
  provider: string;
  license: string;
  default_bytes: number;
  components: HubComponent[];
}

export interface ModelListResult {
  store: string;
  problems: unknown[];
  models: HubModel[];
}

export interface HubExtension {
  name: string;
  version: string;
  description: string;
  builtin: boolean;
  installed: boolean;
  status: string;
  newest: string;
  reason: string;
}

export interface ExtensionListResult {
  build_id: string;
  store: string;
  registry: string;
  registry_error: string;
  extensions: HubExtension[];
}

export type HubAction =
  | 'model_install'
  | 'model_remove'
  | 'model_update'
  | 'model_verify'
  | 'extension_install'
  | 'extension_update'
  | 'extension_remove';

export interface HubLogEvent {
  task_id: string;
  line: string;
  stream: 'stdout' | 'stderr';
}

export interface HubDoneEvent {
  task_id: string;
  success: boolean;
  exit_code: number | null;
  cancelled: boolean;
}

export interface RerankServerConfig {
  auto_start: boolean;
  model_path: string;
  served_model_name: string;
  port: number;
  max_request_bytes: number;
  extra_args: string;
}

export interface ConfigResetResult {
  config: GufoServerConfig;
  /** 原設定的備份檔名；原本沒有設定檔時為 null。 */
  backup_name: string | null;
}

/** 啟動時損毀或無法讀取的設定檔。 */
export interface ConfigFileIssue {
  file_name: string;
  /** 損毀的原檔改名後的檔名；null 表示原檔未變更，但本次執行期間無法儲存。 */
  backup_name: string | null;
}

export interface ImageModelProfile {
  id: string;
  name: string;
  model_family: ModelFamily;
  model_path: string;
  served_model_name: string;
  steps_default: number;
  loras: string;
  lora_defaults: string;
  extra_args: string;
}

export interface ImageModelInspectResult {
  exists: boolean;
  is_dir: boolean;
  is_file: boolean;
  is_managed_id: boolean;
  kind:
    | 'diffusers_dir'
    | 'single_safetensors'
    | 'managed_id'
    | 'directory_other'
    | 'file_other'
    | 'missing';
  display_name: string;
  pipeline_class: string | null;
  safetensors_count: number;
  total_bytes: number;
  components: string[];
  dtypes: string[];
  tensor_count: number;
  is_lora: boolean;
  detected_family: ModelFamily | null;
  compatibility: 'compatible' | 'extension_required' | 'lora_only' | 'unsupported' | 'unknown';
  required_extension: string | null;
  summary: string;
}

export interface ScannedImageModel {
  name: string;
  path: string;
  inspect: ImageModelInspectResult;
}

export interface ScannedLoraFile {
  alias: string;
  file_name: string;
  path: string;
  bytes: number;
  dtypes: string[];
}

export interface ImageServerConfig {
  auto_start: boolean;
  model_family: ModelFamily;
  model_path: string;
  served_model_name: string;
  port: number;
  max_request_bytes: number;
  steps_default?: number;
  loras: string;
  lora_defaults: string;
  extra_args: string;
  profiles?: ImageModelProfile[];
  active_profile_id?: string;
}

/** 主引擎以外的引擎；名稱與後端的 `EngineRole` 相同，資料見 `src/engines/registry.ts`。 */
export type SidecarRole = 'image' | 'rerank' | 'embedding' | 'asr' | 'tts' | 'music';
export type EngineRole = 'primary' | SidecarRole;

/** 主引擎以外各引擎的狀態。 */
export interface EngineStatus {
  role: SidecarRole;
  state: ServerState;
  pid: number | null;
  port: number;
  host: string;
  served_model_name: string;
  /** 只有生圖引擎有值。 */
  model_family?: ModelFamily;
  endpoint: string;
  https_endpoint: string | null;
  uptime_secs: number;
  error_message: string | null;
  idle_secs: number;
  idle_unloaded: boolean;
  in_flight_requests: number;
}

export interface ServerStatus {
  state: ServerState;
  pid: number | null;
  port: number;
  host: string;
  served_model_name: string;
  model_family?: ModelFamily;
  speculative?: SpeculativeMode;
  endpoint: string;
  uptime_secs: number;
  error_message: string | null;
  api_key?: string;
  https_enabled: boolean;
  https_port: number;
  https_running: boolean;
  https_endpoint: string | null;
  https_cert_path: string | null;
  lan_ip: string | null;
}

export interface MessageImage {
  /** 內嵌的 base64 data URL（隨對話訊息儲存於 SQLite，不依賴原始檔案）。 */
  url: string;
  name?: string;
  /** 若來自工作區圖片（例如 `code_show_image`），記錄當下的相對路徑供資訊顯示。 */
  sourcePath?: string;
}

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  content: string;
  truncated?: boolean;
}

export interface ChatMetrics {
  /** true 表示串流中的前端估算值 (以 SSE chunk 數計算，非精確 token 數) */
  approximate?: boolean;
  completionTokens?: number;
  /** 解碼速度 tok/s (完成後為伺服器量測值) */
  tokensPerSec?: number;
  ttftMs?: number;
  promptTokens?: number;
  /** 實際執行 prefill 的 token 數 (扣除快取命中) */
  prefillTokens?: number;
  prefillTps?: number;
  prefillMs?: number;
  cachedTokens?: number;
  cacheSource?: 'memory' | 'disk' | 'miss';
  cacheHitPct?: number;
  cacheRestoreMs?: number;
  cacheMissReason?: string;
  commonPrefixTokens?: number;
  nearestCheckpointTokens?: number;
  draftTokens?: number;
  draftAccepted?: number;
  lookupTokens?: number;
  lookupAccepted?: number;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  reasoning?: string;
  reasoningDurationMs?: number;
  images?: MessageImage[];
  attachments?: ChatAttachment[];
  timestamp: number;
  /** 歡迎訊息、錯誤提示等不送入模型的對話歷史 */
  excludeFromContext?: boolean;
  isError?: boolean;
  metrics?: ChatMetrics;
  ragHits?: RagSearchHit[];
  ragWarning?: string;
  ragElapsedMs?: number;
  webHits?: WebSearchHit[];
  webProviderUsed?: string;
  webWarning?: string;
  webElapsedMs?: number;
  toolTraces?: ToolCallTrace[];
  statusNote?: string;
  /** 暫態停止原因（不寫入資料庫），用於提示為何中止並提供一鍵繼續。 */
  stopReason?: 'max_tool_rounds' | 'length' | 'loop_guard' | 'reasoning_loop';
  /** 這一則與之前的訊息已壓縮成摘要；送給模型時只送摘要與之後的訊息。 */
  compaction?: ContextCompaction;
}

export interface ContextCompaction {
  summary: string;
  createdAt: number;
  /** 壓縮前後的估算 Token 數。 */
  tokensBefore: number;
  tokensAfter: number;
  /** 模型產生摘要失敗，改用各訊息節錄。 */
  fallback?: boolean;
  /** 壓縮當下最後一則既有訊息；它及之前訊息記錄的伺服器用量已過時。 */
  staleThroughId?: string;
}

export interface ChatSessionSummary {
  id: string;
  title: string;
  systemPrompt: string;
  modelName: string;
  pinned: boolean;
  messageCount: number;
  preview: string;
  projectIds?: (string | null)[];
  sessionKind?: 'chat' | 'code';
  repoId?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ChatSessionDetail {
  id: string;
  title: string;
  systemPrompt: string;
  modelName: string;
  pinned: boolean;
  sessionKind?: 'chat' | 'code';
  repoId?: string | null;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
}

export type ProjectTabId =
  | 'project'
  | 'chat'
  | 'image'
  | 'audio'
  | 'music'
  | 'code'
  | 'writing';

export interface ProjectTabPrefs {
  order: ProjectTabId[];
  hidden: ProjectTabId[];
}

/** 對話、圖片、語音、音樂、程式與文本的分組。 */
export interface Project {
  id: string;
  name: string;
  /** 加在專案內每個對話的系統提示詞之前。 */
  instructions: string;
  /** 進入專案時預設開啟無痕模式。 */
  incognitoDefault: boolean;
  /** 綁定的本機程式碼目錄（選填，完整路徑）；空字串代表未綁定。 */
  workspacePath?: string;
  /** 該專案專屬的分頁順序與隱藏設定；null/undefined 代表預設順序與全部顯示。 */
  tabPrefs?: ProjectTabPrefs | null;
  /** 歸屬的環境 ID；預設為 `"public"`。 */
  environmentId?: string;
  createdAt: number;
  updatedAt: number;
}

export type ProjectInput = Pick<
  Project,
  'name' | 'instructions' | 'incognitoDefault' | 'workspacePath' | 'tabPrefs'
>;

/** 單一環境摘要。 */
export interface EnvironmentSummary {
  id: string;
  name: string;
  isDefault: boolean;
  hasPassword: boolean;
  projectCount: number;
  createdAt: number;
  updatedAt: number;
}

/** 目前多環境與自動上鎖狀態。 */
export interface EnvironmentState {
  activeEnvironmentId: string;
  environments: EnvironmentSummary[];
  autoLockMinutes: number;
  lockOnMinimize: boolean;
  /** 目前環境以密碼畫面遮住。 */
  covered: boolean;
}

export type MediaKind = 'speech' | 'music';
export type AudioFormat = 'wav' | 'mp3';

/** 語音合成或音樂生成的結果，尚未儲存。 */
export interface MediaDraft {
  kind: MediaKind;
  /** null 代表不屬於任何專案。 */
  projectId: string | null;
  /** 合成的文字，或音樂的風格描述。 */
  prompt: string;
  /** null 代表沒有音訊，例如只譜寫樂譜。 */
  format: AudioFormat | null;
  /** 後端原樣儲存，新增欄位不需要修改資料表。 */
  details: {
    voice?: string;
    lyrics?: string;
    score?: string;
    seed?: number;
    truncated?: boolean;
  };
  elapsedMs: number;
}

export interface MediaItem extends MediaDraft {
  id: string;
  createdAt: number;
  /** 所屬的專案 ID 清單（含 null 代表「一般」）。 */
  projectIds?: (string | null)[];
  /** 只存在記憶體：無痕模式的作品，或儲存失敗。 */
  unsaved?: boolean;
  /** 無痕作品已手動保存至非無痕；仍維持 `unsaved` 避免在無痕移除時誤刪磁碟副本。 */
  persisted?: boolean;
  audio?: Blob;
}

export interface PromptTemplate {
  id: string;
  name: string;
  description: string;
  content: string;
  createdAt?: number;
  updatedAt?: number;
  isBuiltin?: boolean;
}

export interface ChatSession {
  id: string;
  title: string;
  messages: ChatMessage[];
  createdAt: number;
  updatedAt: number;
}

export interface ActiveInferenceRequest {
  request_id: string;
  method: string;
  path: string;
  body_bytes: number;
  timestamp: number;
}

export interface InferenceMetrics {
  request_id: string;
  method: string;
  path: string;
  status: number;
  duration_ms: number;
  prompt_tokens: number;
  prefill_tokens: number;
  generated_tokens: number;
  ttft_ms: number;
  prefill_tps: number;
  decode_tps: number;
  draft_accepted: number;
  draft_proposed: number;
  acceptance_pct?: number;
  outcome?: string;
  finish?: string;
  cache: 'memory' | 'disk' | 'miss' | string;
  cached_tokens: number;
  cache_hit_pct: number;
  cache_restore_ms: number;
  cache_miss_reason?: string;
  common_prefix_tokens?: number;
  nearest_checkpoint_tokens?: number;
  lookup_accepted?: number;
  lookup_proposed?: number;
  timestamp: number;
}

export interface RagConfig {
  chunk_size: number;
  chunk_overlap: number;
  top_k: number;
  min_score: number;
  embedding_enabled: boolean;
  embedding_endpoint: string;
  embedding_model: string;
  embedding_api_key: string;
  hybrid_alpha: number;
  rerank_enabled: boolean;
  rerank_endpoint: string;
  rerank_model: string;
  rerank_api_key: string;
  rerank_candidate_k: number;
  rerank_min_score: number;
  system_prompt_template: string;
}

export interface KnowledgeBaseSummary {
  id: string;
  name: string;
  description: string;
  created_at: number;
  updated_at: number;
  doc_count: number;
  chunk_count: number;
  embedded_chunk_count: number;
  embedding_model_tag: string | null;
  watch_folder?: string | null;
  watch_enabled?: boolean;
}

export interface RagDocument {
  id: string;
  name: string;
  source_path: string;
  file_type: string;
  char_count: number;
  chunk_count: number;
  embedded_chunk_count: number;
  added_at: number;
  file_mtime_ms?: number | null;
  content_sha256?: string | null;
}

export interface KnowledgeBaseDetail {
  summary: KnowledgeBaseSummary;
  documents: RagDocument[];
}

export interface RagChunkPreview {
  id: string;
  chunk_index: number;
  content: string;
  char_count: number;
  has_embedding: boolean;
}

export interface RagImportItemError {
  file: string;
  reason: string;
}

export interface RagImportResult {
  imported_docs: number;
  replaced_docs: number;
  added_chunks: number;
  embedded_chunks: number;
  skipped_files: number;
  errors: RagImportItemError[];
  embedding_warning: string | null;
  unchanged_docs?: number;
  removed_docs?: number;
}

export interface RagReindexResult {
  total_chunks: number;
  embedded_chunks: number;
  embedding_model_tag: string | null;
}

export interface EmbeddingTestResult {
  ok: boolean;
  endpoint_url: string;
  model: string;
  dimension: number;
  latency_ms: number;
}

export interface RerankTestResult {
  ok: boolean;
  endpoint_url: string;
  model: string;
  top_score: number;
  latency_ms: number;
}

export interface RerankDocScore {
  index: number;
  text: string;
  relevance_score: number;
}

export interface RerankDocumentsResult {
  endpoint_url: string;
  model: string;
  results: RerankDocScore[];
  latency_ms: number;
}

export interface RagSearchHit {
  chunk_id: string;
  kb_id: string;
  kb_name: string;
  doc_id: string;
  doc_name: string;
  chunk_index: number;
  content: string;
  score: number;
  bm25_score: number;
  vector_score: number | null;
  rerank_score?: number | null;
  match_mode: 'hybrid' | 'bm25' | string;
}

export interface RagSearchResponse {
  hits: RagSearchHit[];
  used_embedding: boolean;
  used_rerank?: boolean;
  warning: string | null;
  elapsed_ms: number;
}

export interface StarterKbPresetInfo {
  id: string;
  name: string;
  description: string;
  category: string;
  doc_count: number;
  total_chars: number;
  folder_rel_path: string;
  doc_names: string[];
  installed: boolean;
}

export interface StarterKbInstallResult {
  installed_kbs: KnowledgeBaseSummary[];
  total_docs: number;
  total_chunks: number;
  embedded_chunks: number;
  embedding_warning: string | null;
}

export type WebSearchProvider =
  | 'auto'
  | 'duckduckgo'
  | 'bing_rss'
  | 'searxng'
  | 'tavily'
  | 'brave'
  | 'serper';

export interface WebSearchConfig {
  provider: WebSearchProvider;
  api_key: string;
  searxng_url: string;
  max_results: number;
  fetch_page_content: boolean;
  fetch_top_n: number;
  max_page_chars: number;
  timeout_secs: number;
  region: string;
  prompt_template: string;
  cache_ttl_secs: number;
  domain_allowlist: string[];
  domain_blocklist: string[];
  query_rewrite_enabled: boolean;
  query_rewrite_min_chars: number;
}

export interface WebSearchHit {
  title: string;
  url: string;
  domain: string;
  snippet: string;
  fetched_content?: string | null;
  published_date?: string | null;
}

export interface WebSearchResponse {
  query: string;
  provider_used: string;
  hits: WebSearchHit[];
  warning: string | null;
  elapsed_ms: number;
  from_cache?: boolean;
  rewritten_query?: string | null;
}

export interface EngineProcessMemory {
  role: string;
  label: string;
  pid: number | null;
  state: string;
  port: number;
  working_set_bytes: number;
  private_bytes: number;
}

/** 生圖前的虛擬記憶體狀況。 */
export interface ImageMemoryCheck {
  available_bytes: number;
  /** 生圖引擎還需要的量，已扣除它目前的用量。 */
  required_bytes: number;
  primary_bytes: number;
  /** 對話引擎未執行時為 null。 */
  primary_pid: number | null;
}

export interface HardwareTelemetrySnapshot {
  timestamp_ms: number;
  ram_total_bytes: number;
  ram_used_bytes: number;
  ram_available_bytes: number;
  ram_used_pct: number;
  gpu_name: string | null;
  gpu_arch: string | null;
  gpu_compute_units: number | null;
  is_unified_memory: boolean;
  memory_type: string | null;
  gpu_vram_total_bytes: number | null;
  gpu_dedicated_used_bytes: number;
  gpu_shared_used_bytes: number;
  gpu_utilization_pct: number | null;
  engines: EngineProcessMemory[];
  engines_total_bytes: number;
  memory_pressure: 'normal' | 'elevated' | 'critical' | string;
}

export interface DiskCacheStats {
  path: string;
  exists: boolean;
  total_bytes: number;
  file_count: number;
  dir_count: number;
}

export interface ClearCacheResult {
  path: string;
  removed_files: number;
  freed_bytes: number;
}

export interface EndpointTestResult {
  ok: boolean;
  status: number | null;
  latency_ms: number;
  models_count: number | null;
  message: string;
}

export type McpTransport = 'stdio' | 'http';

export interface McpServerConfig {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransport;
  command: string;
  args: string[];
  env: Record<string, string>;
  url: string;
  headers: Record<string, string>;
  require_approval: boolean;
}

export interface McpConfig {
  builtin_web_search: boolean;
  builtin_rag_search: boolean;
  builtin_datetime: boolean;
  builtin_image_gen?: boolean;
  builtin_code_tools?: boolean;
  auto_approve_builtin: boolean;
  auto_approve_code_read?: boolean;
  auto_approve_code_write?: boolean;
  auto_approve_code_exec?: boolean;
  max_tool_rounds: number;
  servers: McpServerConfig[];
}

export interface McpToolInfo {
  server_id: string;
  server_name: string;
  tool_name: string;
  qualified_name: string;
  description: string;
  input_schema: Record<string, unknown>;
  require_approval: boolean;
}

export interface McpServerStatus {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransport;
  connected: boolean;
  tools_count: number;
  last_error: string | null;
}

export interface McpToolCallResult {
  content: string;
  is_error: boolean;
  elapsed_ms: number;
}

export type ToolCallTraceStatus =
  | 'pending_approval'
  | 'running'
  | 'completed'
  | 'denied'
  | 'error';

export interface ToolCallTrace {
  id: string;
  name: string;
  source: string;
  argumentsJson: string;
  result?: string;
  status: ToolCallTraceStatus;
  elapsedMs?: number;
  diff?: string;
  filePath?: string;
}

// ── 程式開發工作區（Code Workspace）型別 ──

export interface CodeFileEntry {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  depth: number;
}

export interface CodeListFilesResult {
  root: string;
  entries: CodeFileEntry[];
  truncated: boolean;
}

export interface CodeReadFileResult {
  path: string;
  content: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  sizeBytes: number;
}

export interface CodeReadImageResult {
  path: string;
  name: string;
  mime: string;
  sizeBytes: number;
  dataUrl: string;
}

export interface CodeWriteImageResult {
  path: string;
  name: string;
  mime: string;
  bytesWritten: number;
  created: boolean;
}

export interface CodeSearchMatch {
  path: string;
  line: number;
  column: number;
  preview: string;
}

export interface CodeSearchResult {
  query: string;
  matches: CodeSearchMatch[];
  truncated: boolean;
  filesSearched: number;
}

export interface CodeEditPreview {
  path: string;
  diff: string;
  addedLines: number;
  removedLines: number;
  created: boolean;
  replacements: number;
}

export interface CodeWriteResult {
  path: string;
  bytesWritten: number;
  addedLines: number;
  removedLines: number;
  created: boolean;
  replacements: number;
  diff: string;
}

export interface CodeGitEntry {
  path: string;
  status: string;
}

export interface CodeGitInfo {
  isGitRepo: boolean;
  branch: string;
  entries: CodeGitEntry[];
  diff: string | null;
  diffTruncated: boolean;
}

export interface CodeCommandResult {
  command: string;
  cwd: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  elapsedMs: number;
}

export interface PendingCodeToChat {
  id: number;
  prompt?: string;
  attachments?: ChatAttachment[];
}

// ── Phase 2：Repo 級語意索引與工作區變更快照型別 ──

export interface CodeIndexStatus {
  indexed: boolean;
  kbId: string;
  docCount: number;
  chunkCount: number;
  embeddedChunkCount: number;
  embeddingModelTag: string | null;
  watchEnabled: boolean;
  updatedAt: number | null;
  embeddingEnabled: boolean;
  rerankEnabled: boolean;
}

export interface CodeIndexSyncResult {
  status: CodeIndexStatus;
  importResult: RagImportResult;
}

export interface CheckpointFileMeta {
  path: string;
  existed: boolean;
  originalBytes: number;
}

export interface CodeCheckpointSummary {
  id: string;
  label: string;
  source: string;
  createdAt: number;
  fileCount: number;
  files: CheckpointFileMeta[];
}

export interface CodeCheckpointRestorePreview {
  path: string;
  action: 'restore' | 'delete' | 'unchanged';
  diff: string;
  addedLines: number;
  removedLines: number;
}

export interface CodeCheckpointRestoreResult {
  restoredFiles: number;
  deletedFiles: number;
  unchangedFiles: number;
  backupCheckpointId: string | null;
}

// ── Phase 3：互動式串流終端任務與多語言診斷解析型別 ──

export type CodeTaskStream = 'stdout' | 'stderr' | 'stdin' | 'system';

export interface CodeTaskSummary {
  taskId: string;
  label: string;
  command: string;
  workspaceRoot: string;
  running: boolean;
  exitCode: number | null;
  stoppedByUser: boolean;
  startedAtMs: number;
  endedAtMs: number | null;
  elapsedMs: number;
  lineCount: number;
}

export interface CodeTaskLine {
  seq: number;
  stream: CodeTaskStream;
  text: string;
}

export interface CodeTaskOutputEvent {
  taskId: string;
  seq: number;
  stream: CodeTaskStream;
  text: string;
}

export interface CodeTaskExitEvent {
  taskId: string;
  exitCode: number | null;
  stoppedByUser: boolean;
  elapsedMs: number;
}

export interface CodeTaskOutputPage {
  taskId: string;
  lines: CodeTaskLine[];
  nextSeq: number;
  truncated: boolean;
  running: boolean;
  exitCode: number | null;
  stoppedByUser: boolean;
}

export interface TerminalShellProfile {
  id: string;
  label: string;
  program: string;
  args: string[];
  isDefault: boolean;
}

export interface PtySessionSummary {
  sessionId: string;
  shellId: string;
  shellLabel: string;
  workspaceRoot: string;
  cols: number;
  rows: number;
  running: boolean;
  exitCode: number | null;
  startedAtMs: number;
}

export interface PtyOutputEvent {
  sessionId: string;
  data: string;
}

export interface PtyExitEvent {
  sessionId: string;
  exitCode: number | null;
}

export type CodeDiagnosticSeverity = 'error' | 'warning' | 'info';

export interface CodeDiagnostic {
  file: string;
  line: number;
  column: number | null;
  severity: CodeDiagnosticSeverity;
  code: string | null;
  message: string;
  source: string;
}

export interface CodeCheckerOption {
  id: string;
  label: string;
  command: string;
}

export interface CodeDiagnosticsReport {
  checker: string;
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  elapsedMs: number;
  errorCount: number;
  warningCount: number;
  diagnostics: CodeDiagnostic[];
  rawOutputPreview: string;
}

// ── 專案受控多 Git Repo 型別 ──

export type RepoStorageMode = 'managed' | 'linked';

export interface RemoteUrlHistoryEntry {
  url: string;
  changedAt: number;
}

export interface ProjectRepo {
  id: string;
  projectId: string | null;
  displayName: string;
  storageMode: RepoStorageMode;
  localPath: string;
  remoteName: string;
  remoteUrl: string;
  remoteHistory: RemoteUrlHistoryEntry[];
  defaultBranch: string;
  createdAt: number;
  updatedAt: number;
}

export interface GitRemoteSyncResult {
  repo: ProjectRepo;
  action: string;
  branch: string;
  stdout: string;
  stderr: string;
  suggestedRemoteUrl: string | null;
  suggestedDisplayName: string | null;
}

export interface GitBranchListResult {
  current: string;
  local: string[];
  remote: string[];
}

export interface RepoRemovalCheck {
  isManaged: boolean;
  hasUncommitted: boolean;
  dirtyCount: number;
  aheadCommits: number;
}

// ── 文本創作管理（Writing Studio）型別 ──

export type WritingWorkKind = 'book' | 'article';
/** 作品格式：決定正文的寫法與 AI 使用的指令，與章節結構（`WritingWorkKind`）無關。 */
export type WritingWorkFormat = 'prose' | 'game_script' | 'screenplay';
export type WritingStatus = 'draft' | 'revising' | 'completed';
export type LoreCategory = 'character' | 'location' | 'world' | 'outline' | 'note';

export interface WritingWorkSummary {
  id: string;
  projectId: string | null;
  projectIds?: (string | null)[];
  title: string;
  kind: WritingWorkKind;
  format: WritingWorkFormat;
  summary: string;
  stylePrompt?: string;
  tags: string[];
  status: WritingStatus;
  pinned: boolean;
  chapterCount: number;
  loreCount: number;
  totalWords: number;
  totalChars: number;
  preview: string;
  createdAt: number;
  updatedAt: number;
}

export interface WritingChapter {
  id: string;
  workId: string;
  title: string;
  content: string;
  synopsis: string;
  status: WritingStatus;
  seq: number;
  createdAt: number;
  updatedAt: number;
}

export interface WritingLoreEntry {
  id: string;
  workId: string;
  category: LoreCategory;
  title: string;
  aliases: string;
  content: string;
  seq: number;
  createdAt: number;
  updatedAt: number;
}

/** 設定卡內容，不分屬於作品或共用設定集。 */
export type WritingLoreCard = Omit<WritingLoreEntry, 'workId'>;

/** 共用設定卡：屬於專案（null 代表「一般」），同專案的所有作品都能參考。 */
export interface WritingSharedLoreEntry extends WritingLoreCard {
  projectId: string | null;
}

export interface WritingWorkDetail {
  work: WritingWorkSummary;
  chapters: WritingChapter[];
  lore: WritingLoreEntry[];
}

export interface WritingSearchHit {
  /** 共用設定卡不屬於任何作品，為 null。 */
  workId: string | null;
  workTitle: string;
  workKind: WritingWorkKind | null;
  targetKind: 'work' | 'chapter' | 'lore' | 'shared_lore';
  targetId: string;
  targetTitle: string;
  loreCategory?: LoreCategory;
  snippet: string;
  updatedAt: number;
}

export interface WritingImportedFile {
  filename: string;
  stem: string;
  content: string;
}

export interface WritingWorkInput {
  projectId: string | null;
  title: string;
  kind: WritingWorkKind;
  format: WritingWorkFormat;
  summary: string;
  stylePrompt?: string;
  tags: string[];
  status: WritingStatus;
  initialContent?: string;
}

export interface WritingFullChapterInput {
  title: string;
  content: string;
  synopsis: string;
  status: WritingStatus;
}

export interface WritingFullLoreInput {
  category: LoreCategory;
  title: string;
  aliases: string;
  content: string;
}

export interface WritingFullWorkInput {
  projectId: string | null;
  title: string;
  kind: WritingWorkKind;
  format: WritingWorkFormat;
  summary: string;
  stylePrompt?: string;
  tags: string[];
  status: WritingStatus;
  pinned: boolean;
  chapters: WritingFullChapterInput[];
  lore: WritingFullLoreInput[];
}

export interface WritingWorkUpdateInput {
  title?: string;
  kind?: WritingWorkKind;
  format?: WritingWorkFormat;
  summary?: string;
  stylePrompt?: string;
  tags?: string[];
  status?: WritingStatus;
  pinned?: boolean;
}

export interface WritingChapterInput {
  workId: string;
  title: string;
  content: string;
  synopsis: string;
  status: WritingStatus;
}

export interface WritingChapterUpdateInput {
  title?: string;
  content?: string;
  synopsis?: string;
  status?: WritingStatus;
}

export interface WritingLoreInput {
  workId: string;
  category: LoreCategory;
  title: string;
  aliases: string;
  content: string;
}

export interface WritingLoreUpdateInput {
  category?: LoreCategory;
  title?: string;
  aliases?: string;
  content?: string;
}

// ── 外部代理（Antigravity / OpenCode / Claude Code / GitHub Copilot）對話匯入與接續 ──

export type AgentSource =
  | 'antigravity'
  | 'opencode'
  | 'claude_code'
  | 'copilot_vscode'
  | 'copilot_cli';

export interface AgentImageRef {
  id: string;
  mimeType: string;
  label?: string;
}

export interface AgentToolCall {
  name: string;
  summary: string;
  input?: string;
  output?: string;
  images?: AgentImageRef[];
  isError: boolean;
}

export interface AgentMessage {
  id: string;
  role: 'user' | 'assistant' | 'checkpoint';
  content: string;
  reasoning?: string;
  toolCalls: AgentToolCall[];
  attachments: string[];
  images?: AgentImageRef[];
  timestamp: number;
  model?: string;
  isError: boolean;
}

export interface AgentFolder {
  id: string;
  parentId: string | null;
  name: string;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface AgentConversationSummary {
  id: string;
  source: string;
  sourceId: string;
  title: string;
  preview: string;
  workspacePaths: string[];
  parentSourceId: string;
  messageCount: number;
  startedAt: number;
  lastActivityAt: number;
  importedAt: number;
  repoId: string | null;
  repoName: string | null;
  projectId: string | null;
  projectName: string | null;
  continuedSessionId: string | null;
  hasHandoffSummary: boolean;
  folderId: string | null;
}

export interface AgentConversationDetail extends AgentConversationSummary {
  messages: AgentMessage[];
  handoffSummary: string;
}

export interface AgentImportCandidate {
  sourceId: string;
  title: string;
  workspacePaths: string[];
  lastActivityAt: number;
  size: number;
  isSubagent: boolean;
  alreadyImported: boolean;
  needsUpdate: boolean;
  sourceKind?: 'transcript' | 'db' | 'fts' | 'jsonl' | 'json' | 'events';
}

export interface AgentImportScan {
  source?: AgentSource;
  sourceDir: string;
  candidates: AgentImportCandidate[];
  warning: string | null;
}

export interface AgentImportResult {
  imported: number;
  updated: number;
  unchanged: number;
  failed: string[];
}

export type AgentMatchKind = 'exact' | 'contains' | 'name';

export interface AgentLinkTarget {
  repo: ProjectRepo;
  projectName: string | null;
  matchKind: AgentMatchKind | null;
}

export interface AgentContinueResult {
  sessionId: string;
  projectId: string | null;
  repoId: string;
}

export interface BackupExportOptions {
  includeProjects: boolean;
  includeGeneral: boolean;
  projectIds: string[] | null;
  includeChat: boolean;
  includeImages: boolean;
  includeMedia: boolean;
  includeWriting: boolean;
  includeRepos: boolean;
  includePromptTemplates: boolean;
  includeAgentHistory: boolean;
}

export interface BackupIncludes {
  projects: boolean;
  general: boolean;
  chat: boolean;
  images: boolean;
  media: boolean;
  writing: boolean;
  repos: boolean;
  promptTemplates: boolean;
  agentHistory: boolean;
}

export interface BackupCounts {
  projects: number;
  privateProjects?: number;
  chatSessions: number;
  chatMessages: number;
  galleryImages: number;
  mediaItems: number;
  writingWorks: number;
  writingChapters: number;
  writingLoreEntries: number;
  writingSharedLore: number;
  projectRepos: number;
  promptTemplates: number;
  agentFolders: number;
  agentConversations: number;
}

export interface BackupProjectSummary {
  id: string;
  name: string;
  isPrivate?: boolean;
}

export interface BackupManifest {
  formatVersion: number;
  createdAt: number;
  environmentName?: string | null;
  includes: BackupIncludes;
  counts: BackupCounts;
  projects: BackupProjectSummary[];
}

export interface BackupExportResult {
  filePath: string;
  fileSizeBytes: number;
  manifest: BackupManifest;
  warnings: string[];
}

export interface BackupInspectResult {
  filePath: string;
  fileSizeBytes: number;
  manifest: BackupManifest;
}

export interface BackupRestoreOptions {
  includeProjects: boolean;
  includeAgentHistory: boolean;
}

export interface BackupRestoreResult {
  projectsImported: number;
  projectsSkipped: number;
  chatSessionsImported: number;
  chatSessionsSkipped: number;
  galleryImagesImported: number;
  galleryImagesSkipped: number;
  mediaItemsImported: number;
  mediaItemsSkipped: number;
  writingWorksImported: number;
  writingWorksSkipped: number;
  writingSharedLoreImported: number;
  writingSharedLoreSkipped: number;
  projectReposImported: number;
  projectReposSkipped: number;
  promptTemplatesImported: number;
  promptTemplatesSkipped: number;
  agentFoldersImported: number;
  agentFoldersSkipped: number;
  agentConversationsImported: number;
  agentConversationsSkipped: number;
  warnings: string[];
}
