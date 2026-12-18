export type Locale = 'zh-TW' | 'en';
export type ThemeMode = 'dark' | 'light' | 'system';
export type EffectiveTheme = 'dark' | 'light';

export const STORAGE_KEYS = {
  theme: 'gufo_studio_theme',
  locale: 'gufo_studio_locale',
} as const;

const ZH_TW_MESSAGES = {
  // Navigation
  'nav.chat': '對話',
  'nav.chatSub': ' (Chat)',
  'nav.image': '生圖',
  'nav.imageSub': ' (Image)',
  'nav.audio': '語音',
  'nav.audioSub': ' (Audio)',
  'nav.rag': '知識庫',
  'nav.ragSub': ' (RAG)',
  'nav.config': '配置',
  'nav.configSub': ' (Config)',
  'nav.logs': '即時日誌',
  'nav.logsSub': ' (Logs)',
  'nav.ariaLabel': '主要導覽分頁',

  // Header
  'header.startServer': '啟動伺服器',
  'header.stopServer': '停止伺服器',
  'header.loading': '正在載入...',
  'header.modelLoading': '模型載入中...',
  'header.stopped': '已停止',
  'header.error': '發生錯誤',
  'header.commandPalette': '開啟快速命令面板 (Ctrl+K)',
  'header.themeDark': '外觀：深色主題（點擊切換）',
  'header.themeLight': '外觀：淺色主題（點擊切換）',
  'header.themeSystem': '外觀：跟隨系統主題（點擊切換）',
  'header.switchLanguage': '切換介面語言（目前：繁體中文）',
  'header.skipToContent': '跳至主要內容',

  // Preferences
  'prefs.appearanceTitle': '外觀主題與顯示語言',
  'prefs.appearanceDesc': '立即套用深色、淺色或跟隨系統主題，並切換主要介面的顯示語系。',
  'prefs.themeLabel': '外觀主題 (Theme)',
  'prefs.themeDark': '深色 Dark',
  'prefs.themeLight': '淺色 Light',
  'prefs.themeSystem': '跟隨系統 System',
  'prefs.languageLabel': '顯示語言 (Language)',
  'prefs.shortcutsTitle': '全域鍵盤快捷鍵',
  'prefs.shortcutsDesc': '支援免滑鼠快速切換工作區分頁、開啟命令面板與關閉彈窗。',

  // Logs & Observability
  'logs.tabLogs': '即時日誌與遙測',
  'logs.tabBenchmark': '效能基準測試 (Benchmark)',
  'logs.subTabAria': '日誌與基準測試切換',
  'logs.searchPlaceholder': '搜尋日誌關鍵字（例如 error、port、cache）...',
  'logs.searchAria': '搜尋日誌關鍵字',
  'logs.clearSearch': '清除搜尋關鍵字',
  'logs.sourceAria': '依引擎來源篩選日誌',
  'logs.levelAria': '依日誌等級篩選',
  'logs.sourceAll': '全部來源',
  'logs.sourcePrimary': '主引擎 (Primary)',
  'logs.sourceImage': '生圖 (Image)',
  'logs.sourceRerank': '重排 (Rerank)',
  'logs.sourceEmbedding': '嵌入 (Embedding)',
  'logs.sourceAsr': '語音辨識 (ASR)',
  'logs.sourceTts': '語音合成 (TTS)',
  'logs.sourceProxy': 'HTTPS 代理',
  'logs.sourceSystem': '系統 (System)',
  'logs.levelAll': '全部等級',
  'logs.levelError': '錯誤 (Error)',
  'logs.levelWarn': '警告 (Warn)',
  'logs.levelInfo': '資訊 (Info)',
  'logs.exportLog': '匯出 .log',
  'logs.exportCsv': '匯出 CSV',
  'logs.clear': '清除畫面',
  'logs.matchedCount': '顯示 {matched} / {total} 筆',
  'logs.noMatches': '目前篩選條件沒有符合的日誌記錄。',

  // Benchmark
  'bench.title': '自動化效能基準測試 (Benchmark)',
  'bench.subtitle': '對運行中的主推理引擎依序發送多梯度 Context 測試，量測 TTFT、Prefill/Decode tok/s 與 Prefix Cache 命中率。',
  'bench.runLabel': '測試標籤',
  'bench.runLabelPlaceholder': '例如：Qwen3.8 · MTP On（留空將自動命名）',
  'bench.contextTiers': 'Context 梯度（tokens）',
  'bench.maxTokens': '輸出上限 (max_tokens)',
  'bench.warmCacheRepeat': '啟用第二輪暖快取重試（量測 Cold vs Warm KV Cache 差異）',
  'bench.start': '開始基準測試',
  'bench.stop': '停止測試',
  'bench.running': '基準測試執行中...',
  'bench.serverRequired': '請先啟動主推理伺服器，才能執行自動化效能基準測試。',
  'bench.historyTitle': '歷史紀錄與多輪對照',
  'bench.compareTitle': '並排比較結果表',
  'bench.exportMd': '匯出 Markdown',
  'bench.exportJson': '匯出 JSON',
  'bench.clearHistory': '清空紀錄',
  'bench.noHistory': '尚無已儲存的基準測試紀錄，執行一次測試後即可在此比較不同模型或投機解碼設定。',
  'bench.coldPass': '冷啟動 (Cold)',
  'bench.warmPass': '暖快取 (Warm)',

  // Command Palette
  'cmd.placeholder': '輸入指令、分頁或設定名稱...',
  'cmd.empty': '找不到符合的指令或分頁。',
  'cmd.groupNav': '主要分頁',
  'cmd.groupConfig': '引擎與系統設定',
  'cmd.groupActions': '快速動作',
  'cmd.openBenchmark': '開啟效能基準測試 (Benchmark)',
  'cmd.toggleTheme': '切換外觀主題（深色 / 淺色 / 系統）',
  'cmd.toggleLocale': '切換顯示語言（繁體中文 / English）',
  'cmd.startServer': '啟動主推理伺服器',
  'cmd.stopServer': '停止主推理伺服器',
  'cmd.refreshHardware': '重新整理硬體與 UMA 遙測',
  'cmd.hintNavigate': '移動',
  'cmd.hintSelect': '執行',
  'cmd.hintClose': '關閉',
} as const;

export type TranslationKey = keyof typeof ZH_TW_MESSAGES;

const EN_MESSAGES: Record<TranslationKey, string> = {
  // Navigation
  'nav.chat': 'Chat',
  'nav.chatSub': '',
  'nav.image': 'Image',
  'nav.imageSub': '',
  'nav.audio': 'Audio',
  'nav.audioSub': '',
  'nav.rag': 'RAG',
  'nav.ragSub': '',
  'nav.config': 'Config',
  'nav.configSub': '',
  'nav.logs': 'Logs',
  'nav.logsSub': '',
  'nav.ariaLabel': 'Main Navigation Tabs',

  // Header
  'header.startServer': 'Start Server',
  'header.stopServer': 'Stop Server',
  'header.loading': 'Starting...',
  'header.modelLoading': 'Loading model...',
  'header.stopped': 'Stopped',
  'header.error': 'Error',
  'header.commandPalette': 'Open Command Palette (Ctrl+K)',
  'header.themeDark': 'Theme: Dark (click to cycle)',
  'header.themeLight': 'Theme: Light (click to cycle)',
  'header.themeSystem': 'Theme: System (click to cycle)',
  'header.switchLanguage': 'Switch language (current: English)',
  'header.skipToContent': 'Skip to main content',

  // Preferences
  'prefs.appearanceTitle': 'Appearance & Language',
  'prefs.appearanceDesc': 'Switch between dark, light, or system theme and change the primary UI display language.',
  'prefs.themeLabel': 'Theme Mode',
  'prefs.themeDark': 'Dark',
  'prefs.themeLight': 'Light',
  'prefs.themeSystem': 'System',
  'prefs.languageLabel': 'Display Language',
  'prefs.shortcutsTitle': 'Global Keyboard Shortcuts',
  'prefs.shortcutsDesc': 'Navigate tabs, open the command palette, and dismiss dialogs without leaving the keyboard.',

  // Logs & Observability
  'logs.tabLogs': 'Live Logs & Telemetry',
  'logs.tabBenchmark': 'Benchmark Suite',
  'logs.subTabAria': 'Logs and Benchmark Switcher',
  'logs.searchPlaceholder': 'Search log lines (e.g. error, port, cache)...',
  'logs.searchAria': 'Search log keyword',
  'logs.clearSearch': 'Clear search query',
  'logs.sourceAria': 'Filter logs by engine source',
  'logs.levelAria': 'Filter logs by severity level',
  'logs.sourceAll': 'All Sources',
  'logs.sourcePrimary': 'Primary',
  'logs.sourceImage': 'Image',
  'logs.sourceRerank': 'Rerank',
  'logs.sourceEmbedding': 'Embedding',
  'logs.sourceAsr': 'ASR',
  'logs.sourceTts': 'TTS',
  'logs.sourceProxy': 'HTTPS Proxy',
  'logs.sourceSystem': 'System',
  'logs.levelAll': 'All Levels',
  'logs.levelError': 'Error',
  'logs.levelWarn': 'Warn',
  'logs.levelInfo': 'Info',
  'logs.exportLog': 'Export .log',
  'logs.exportCsv': 'Export CSV',
  'logs.clear': 'Clear',
  'logs.matchedCount': 'Showing {matched} / {total}',
  'logs.noMatches': 'No log lines match the current filter.',

  // Benchmark
  'bench.title': 'Automated Benchmark Suite',
  'bench.subtitle': 'Send calibrated prompts across context tiers to the running primary engine to measure TTFT, Prefill/Decode tok/s, and KV prefix cache hits.',
  'bench.runLabel': 'Run Label',
  'bench.runLabelPlaceholder': 'e.g. Qwen3.8 · MTP On (auto-named if empty)',
  'bench.contextTiers': 'Context Tiers (tokens)',
  'bench.maxTokens': 'Max Output Tokens',
  'bench.warmCacheRepeat': 'Run warm-cache repeat pass (compare Cold vs Warm KV Cache)',
  'bench.start': 'Start Benchmark',
  'bench.stop': 'Stop Benchmark',
  'bench.running': 'Benchmark running...',
  'bench.serverRequired': 'Start the primary inference server before running the benchmark suite.',
  'bench.historyTitle': 'Saved History & Multi-Run Comparison',
  'bench.compareTitle': 'Side-by-Side Comparison',
  'bench.exportMd': 'Export Markdown',
  'bench.exportJson': 'Export JSON',
  'bench.clearHistory': 'Clear History',
  'bench.noHistory': 'No saved benchmark runs yet. Execute a benchmark to compare models or speculative decoding settings here.',
  'bench.coldPass': 'Cold',
  'bench.warmPass': 'Warm',

  // Command Palette
  'cmd.placeholder': 'Type a command, tab, or setting...',
  'cmd.empty': 'No matching commands or tabs found.',
  'cmd.groupNav': 'Navigation',
  'cmd.groupConfig': 'Engine & System Config',
  'cmd.groupActions': 'Quick Actions',
  'cmd.openBenchmark': 'Open Benchmark Suite',
  'cmd.toggleTheme': 'Cycle Theme (Dark / Light / System)',
  'cmd.toggleLocale': 'Switch Language (繁體中文 / English)',
  'cmd.startServer': 'Start Primary Server',
  'cmd.stopServer': 'Stop Primary Server',
  'cmd.refreshHardware': 'Refresh Hardware & UMA Telemetry',
  'cmd.hintNavigate': 'navigate',
  'cmd.hintSelect': 'select',
  'cmd.hintClose': 'close',
};

export const MESSAGES: Record<Locale, Record<TranslationKey, string>> = {
  'zh-TW': ZH_TW_MESSAGES,
  en: EN_MESSAGES,
};

export function translate(
  locale: Locale,
  key: TranslationKey,
  params?: Record<string, string | number>,
): string {
  const dict = MESSAGES[locale] ?? MESSAGES['zh-TW'];
  let text = dict[key] ?? MESSAGES['zh-TW'][key] ?? key;
  if (params) {
    for (const [paramKey, paramValue] of Object.entries(params)) {
      text = text.replace(new RegExp(`\\{${paramKey}\\}`, 'g'), String(paramValue));
    }
  }
  return text;
}

function getSafeStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readSavedLocale(): Locale {
  const storage = getSafeStorage();
  if (!storage) return 'zh-TW';
  try {
    const raw = storage.getItem(STORAGE_KEYS.locale);
    return raw === 'en' ? 'en' : 'zh-TW';
  } catch {
    return 'zh-TW';
  }
}

export function saveLocale(locale: Locale): void {
  const storage = getSafeStorage();
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEYS.locale, locale);
  } catch {
    // 忽略儲存空間寫入失敗
  }
}

export function readSavedThemeMode(): ThemeMode {
  const storage = getSafeStorage();
  if (!storage) return 'dark';
  try {
    const raw = storage.getItem(STORAGE_KEYS.theme);
    if (raw === 'light' || raw === 'system' || raw === 'dark') return raw;
    return 'dark';
  } catch {
    return 'dark';
  }
}

export function saveThemeMode(mode: ThemeMode): void {
  const storage = getSafeStorage();
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEYS.theme, mode);
  } catch {
    // 忽略儲存空間寫入失敗
  }
}

export function resolveEffectiveTheme(
  mode: ThemeMode,
  systemPrefersLight: boolean,
): EffectiveTheme {
  if (mode === 'light') return 'light';
  if (mode === 'dark') return 'dark';
  return systemPrefersLight ? 'light' : 'dark';
}
