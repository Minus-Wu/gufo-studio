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
  'header.engineStatusAria': '各引擎即時狀態',
  'header.engineChat': '對話',
  'header.engineImage': '生圖',
  'header.engineRerank': '重排',
  'header.engineEmbedding': '嵌入',
  'header.engineAudio': '語音',
  'header.engineRunning': '運行中',
  'header.engineClickToConfig': '點擊前往引擎設定與開關',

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
  'logs.sourcePrimary': '對話引擎 (LLM)',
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

  // Common
  'common.copy': '複製',
  'common.copied': '已複製',
  'common.cancel': '取消',
  'common.confirm': '確定',
  'common.confirmTitle': '確認操作',
  'common.close': '關閉',
  'common.add': '新增',
  'common.create': '建立',
  'common.creating': '建立中...',
  'common.refresh': '重新整理',
  'common.loading': '讀取中...',
  'common.notificationsAria': '系統通知',
  'common.closeNotification': '關閉通知',
  'common.instantSaved': '已即時保存',

  // Error Boundary
  'errorBoundary.title': '介面發生未預期錯誤',
  'errorBoundary.desc': 'Gufo 背景推論伺服器不受影響。你可以重新載入介面，或複製下方錯誤訊息進行排查。',
  'errorBoundary.reload': '重新載入介面',
  'errorBoundary.copyError': '複製錯誤訊息',

  // Markdown Renderer
  'markdown.copyCode': '複製程式碼',
  'markdown.copyMermaid': '複製 Mermaid 語法',
  'markdown.streamingHint': '· 串流完成後渲染圖表',
  'markdown.viewDiagram': '檢視圖表',
  'markdown.viewSource': '原始碼',
  'markdown.mermaidError': 'Mermaid 語法渲染失敗，已切換顯示原始碼：{error}',

  // Chat Sidebar
  'chat.sidebarAria': '對話管理側邊欄',
  'chat.newChat': '新對話',
  'chat.newChatTitle': '建立新對話',
  'chat.collapseSidebar': '收合對話列表',
  'chat.searchPlaceholder': '搜尋對話標題或內容...',
  'chat.clearSearch': '清除搜尋',
  'chat.emptySearch': '找不到符合的對話',
  'chat.emptyList': '尚無儲存的對話紀錄',
  'chat.messageCount': '{count} 則訊息',
  'chat.pin': '釘選置頂',
  'chat.unpin': '取消釘選',
  'chat.rename': '重新命名',
  'chat.exportMarkdown': '匯出 Markdown',
  'chat.deleteSession': '刪除對話',

  // System Prompt Modal
  'promptModal.title': '系統提示詞 (System Prompt) 與範本庫',
  'promptModal.aria': '系統提示詞與範本庫',
  'promptModal.builtinTitle': '內建預設範本',
  'promptModal.customTitle': '自訂範本 ({count})',
  'promptModal.emptyCustom': '尚未儲存自訂範本，可在右側編輯後點擊「另存為範本」。',
  'promptModal.deleteTemplate': '刪除自訂範本',
  'promptModal.editorHint': '編輯目前對話的 System Prompt（將在每輪推論注入對話開頭）',
  'promptModal.tokenEstimate': '約 {count} tokens',
  'promptModal.placeholder': '輸入系統指示，例如：你是一位嚴謹的 Rust 架構師，回答一律使用繁體中文...',
  'promptModal.tplNamePlaceholder': '範本名稱（必填）',
  'promptModal.tplDescPlaceholder': '簡短說明（選填）',
  'promptModal.saveTemplateConfirm': '確認儲存範本',
  'promptModal.saveAsTemplate': '另存為範本',
  'promptModal.clearDisable': '清除並停用',
  'promptModal.apply': '套用至目前對話',

  // Hardware Panel
  'hardware.title': '系統硬體 / UMA 顯存遙測與快取管理',
  'hardware.pressureNormal': '餘裕充沛',
  'hardware.pressureElevated': '用量偏高',
  'hardware.pressureCritical': '記憶體緊張',
  'hardware.gpuUtil': 'GPU 負載 {pct}%',
  'hardware.ramLabel': '系統記憶體 (RAM)',
  'hardware.umaLabel': 'GPU UMA 統一顯存',
  'hardware.vramLabel': 'GPU 顯存 (VRAM)',
  'hardware.sampling': '採樣中...',
  'hardware.available': '可用餘裕：{size}',
  'hardware.dedicatedShared': '專用 {dedicated} · 共享 {shared}',
  'hardware.enginesTitle': '各引擎記憶體佔用',
  'hardware.enginesTotal': '引擎總計：{size}',
  'hardware.refreshTitle': '立即重新採樣硬體數據',
  'hardware.external': '外部',
  'hardware.stopped': '未啟動',
  'hardware.cacheTitle': 'gufo-cache 磁碟快取',
  'hardware.cacheRefreshTitle': '重新計算快取空間',
  'hardware.cacheMeta': '{files} 個檔案 · {dirs} 個子目錄',
  'hardware.cacheMissing': '尚未建立快取目錄',
  'hardware.clearCache': '清理磁碟快取',
  'hardware.clearingCache': '清理中...',

  // Config Sub-navigation
  'configNav.model': '對話引擎配置 (LLM)',
  'configNav.image': '生圖引擎 (Image)',
  'configNav.rerank': '重排引擎 (Rerank)',
  'configNav.embedding': '嵌入引擎 (Embedding)',
  'configNav.audio': '語音引擎 (ASR/TTS)',
  'configNav.mcpTools': '工具與 MCP (Tools)',
  'configNav.hub': '模型庫 (Hub)',
  'configNav.server': '伺服器與網路 (Server)',
  'configNav.webSearch': '網路搜尋 (WebSearch)',
  'configNav.preferences': '系統偏好 (Preferences)',
  'configNav.apiGuide': 'API 指南 (API & Metrics)',

  // RAG Sub-navigation & Sidebar
  'ragNav.kbs': '知識庫管理',
  'ragNav.search': '檢索測試',
  'ragNav.settings': '檢索、向量與重排設定',
  'ragNav.listTitle': '知識庫清單 ({count})',
  'ragNav.namePlaceholder': '知識庫名稱 (例如：專案文件)',
  'ragNav.descPlaceholder': '說明 (選填)',
  'ragNav.emptyList': '尚未建立任何知識庫。點擊上方「新增」建立第一個本地知識庫。',
  'ragNav.emptyMainTitle': '開始使用本地 RAG 知識庫',
  'ragNav.createFirst': '建立第一個知識庫',

  // Audio Studio
  'audio.asrLabel': 'ASR 語音辨識：',
  'audio.ttsLabel': 'TTS 語音合成：',
  'audio.runningPort': '運行中 (:{port})',
  'audio.startAsr': '啟動 ASR',
  'audio.stopAsr': '停止 ASR',
  'audio.loadingAsr': '載入 ASR...',
  'audio.startTts': '啟動 TTS',
  'audio.stopTts': '停止 TTS',
  'audio.loadingTts': '載入 TTS...',
  'audio.engineSettings': '語音引擎設定',
  'audio.asrTitle': '語音轉文字 (Qwen3-ASR)',
  'audio.ttsTitle': '文字轉語音 (Qwen3-TTS)',
  'audio.dropzoneHint': '拖放 .wav / .mp3 / .m4a / .ogg / .flac 檔案至此立即轉錄',
  'audio.transcribing': '辨識中 ({name})...',
  'audio.langLabel': '語音語言 (Language)',
  'audio.langAuto': '自動偵測語言',
  'audio.promptHintLabel': '術語提示 (Prompt Hint)',
  'audio.promptHintPlaceholder': '選填，例如專有名詞或繁體中文',
  'audio.transcriptResult': '辨識逐字稿結果',
  'audio.sendToChat': '帶入對話',
  'audio.ttsInputLabel': '要合成的文字內容',
  'audio.ttsInputPlaceholder': '輸入要合成語音的文字...',
  'audio.voiceLabel': '聲線 (Voice)',
  'audio.voicePlaceholder': '留空 = 伺服器預設',

  // Model Hub
  'hub.title': 'Gufo 模型與擴充套件中心 (Model & Extension Hub)',
  'hub.modelsStore': '模型儲存目錄 (Models Store)',
  'hub.extensionsStore': '擴充套件目錄 (Extensions Store)',
  'hub.notLoaded': '尚未讀取',
  'hub.modelsTitle': '官方模型清單 ({count})',
  'hub.extensionsTitle': '擴充模組清單 ({count})',
  'hub.diagnoseTitle': '系統與硬體診斷 (gufo diagnose)',
  'hub.runDiagnose': '執行診斷',
  'hub.diagnosing': '診斷中...',

  // MCP & Agent Tools
  'mcp.builtinTitle': '內建 Agent 工具與執行策略',
  'mcp.builtinDesc': '在對話頁開啟「工具/MCP」模式後，模型可依問題自主呼叫下列內建工具與已連線 MCP Server 工具。',
  'mcp.builtinWebDesc': '自主決定何時搜尋最新網路資訊並擷取正文',
  'mcp.builtinRagDesc': '自主查詢已啟用的本地知識庫 (RAG) 切片',
  'mcp.builtinTimeDesc': '取得本機目前日期、時間與時區資訊',
  'mcp.builtinImageDesc': '透過本機生圖引擎直接於對話生成圖片（支援按需喚醒與自動存入圖庫）',
  'mcp.autoApproveBuiltin': '自動核准內建工具',
  'mcp.autoApproveBuiltinDesc': '關閉後每次呼叫 web_search / rag_search 皆需確認',
  'mcp.maxRounds': '單次對話最多工具迴圈輪數 (1–12)',
  'mcp.savePolicy': '儲存工具策略',
  'mcp.savedToast': '已儲存工具與 MCP 策略設定',
  'mcp.serversTitle': 'MCP Server 連線管理',
  'mcp.serversDesc': '支援本機 Stdio 子程序與 Streamable HTTP 遠端 MCP Server，連線後自動探索工具並提供試跑測試。',
  'mcp.toolsLoadedCount': '{count} 個工具',
  'mcp.presetFs': '+ Filesystem 範本',
  'mcp.presetHttp': '+ HTTP 範本',
  'mcp.addServer': '新增 Server',
  'mcp.serverName': '顯示名稱',
  'mcp.transport': '傳輸協定',
  'mcp.command': '啟動指令 (Command)',
  'mcp.args': '參數 (空白分隔)',
  'mcp.envJson': '環境變數 (JSON Object)',
  'mcp.url': '端點 URL',
  'mcp.headersJson': '自訂標頭 (JSON Object)',
  'mcp.requireApproval': '呼叫此 Server 工具前需手動核准',
  'mcp.approvalOn': '需核准',
  'mcp.approvalOff': '自動執行',
  'mcp.saveServer': '儲存 Server',
  'mcp.serverSavedToast': '已儲存 MCP Server 設定',
  'mcp.emptyServers': '尚未新增任何外部 MCP Server。可使用上方按鈕快速套用範本或自行新增。',
  'mcp.connect': '連線',
  'mcp.disconnect': '中斷連線',
  'mcp.connectedToast': '已連線「{name}」，載入 {count} 個工具',
  'mcp.disconnectedToast': '已中斷「{name}」連線',
  'mcp.refreshedToast': '已重新整理工具清單（共 {count} 項）',
  'mcp.edit': '編輯',
  'mcp.deleteTitle': '刪除 MCP Server',
  'mcp.deleteConfirm': '確定要刪除「{name}」嗎？若已連線將會同步中斷。',
  'mcp.noTools': '此 Server 未回報任何可用工具。',
  'mcp.testTool': '試跑',
  'mcp.runTest': '執行測試',
  'mcp.errMissingCommand': '請輸入 Stdio 啟動指令。',
  'mcp.errMissingUrl': '請輸入 HTTP MCP 端點 URL。',

  // UMA Smart Scheduling (Auto-Idle Unload / On-Demand Wake)
  'uma.title': 'UMA 記憶體智慧調度（引擎自動卸載／按需喚醒）',
  'uma.desc': '生圖／重排／嵌入／語音引擎閒置超過指定時間後自動釋放統一記憶體，並在收到 API 或內建工作區請求時自動喚醒。變更立即自動儲存，無須停止引擎。',
  'uma.wakeLabel': '啟用引擎按需喚醒 (On-Demand Wake)',
  'uma.wakeDesc': '當統一 HTTPS 代理、RAG 檢索、生圖或語音工作台發出請求且對應引擎未運行時，自動啟動該引擎並等待就緒後無縫轉發。',
  'uma.idleLabel': '引擎閒置自動卸載時間 (分鐘)',
  'uma.idleDesc': '設為 0 代表停用自動卸載。僅作用於由 Gufo Studio 啟動的生圖／重排／嵌入／語音引擎，對話引擎 (LLM) 與外部接管程序永不自動卸載；進行中請求會自動延後卸載。',
  'uma.presetOff': '停用',
  'uma.customMinutes': '自訂分鐘數',
  'uma.standby': '待命',
  'uma.standbyTooltip': '已閒置自動卸載，收到請求時將按需喚醒',
  'uma.wakingToast': '正在按需喚醒{name}，就緒後將自動執行...',

  // App Shell (Option A: NavRail + Compact Header + StatusBar)
  'header.pageTitleChat': '對話',
  'header.pageTitleImage': '生圖工作台',
  'header.pageTitleAudio': '語音工作台',
  'header.pageTitleRag': '知識庫',
  'header.pageTitleConfig': '系統配置',
  'header.pageTitleLogs': '日誌與監控',

  // Config Sidebar Groups & Short Labels
  'configGroup.engines': '引擎與模型',
  'configGroup.capabilities': '能力擴充',
  'configGroup.system': '系統與連線',
  'configNavShort.model': '對話引擎',
  'configNavShort.image': '生圖引擎',
  'configNavShort.rerank': '重排引擎',
  'configNavShort.embedding': '嵌入引擎',
  'configNavShort.audio': '語音引擎',
  'configNavShort.mcpTools': '工具與 MCP',
  'configNavShort.hub': '模型庫',
  'configNavShort.server': '伺服器與網路',
  'configNavShort.webSearch': '網路搜尋',
  'configNavShort.preferences': '系統偏好',
  'configNavShort.apiGuide': 'API 指南',

  // Logs & Hardware Tab
  'logs.tabHardware': '硬體與快取',

  // Audio Status & Empty State
  'audio.stateStopped': '已停止',
  'audio.stateStarting': '載入中…',
  'audio.stateError': '錯誤',
  'audio.ttsEmptyHistory': '尚無合成紀錄。輸入文字並點擊上方「開始合成語音」即可試聽與下載音訊。',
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
  'header.engineStatusAria': 'Live engine statuses',
  'header.engineChat': 'Chat',
  'header.engineImage': 'Image',
  'header.engineRerank': 'Rerank',
  'header.engineEmbedding': 'Embed',
  'header.engineAudio': 'Audio',
  'header.engineRunning': 'Running',
  'header.engineClickToConfig': 'Click to open engine settings & controls',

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
  'logs.sourcePrimary': 'Chat Engine (LLM)',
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

  // Common
  'common.copy': 'Copy',
  'common.copied': 'Copied',
  'common.cancel': 'Cancel',
  'common.confirm': 'Confirm',
  'common.confirmTitle': 'Confirm Action',
  'common.close': 'Close',
  'common.add': 'Add',
  'common.create': 'Create',
  'common.creating': 'Creating...',
  'common.refresh': 'Refresh',
  'common.loading': 'Loading...',
  'common.notificationsAria': 'Notifications',
  'common.closeNotification': 'Dismiss notification',
  'common.instantSaved': 'Saved',

  // Error Boundary
  'errorBoundary.title': 'Unexpected Interface Error',
  'errorBoundary.desc': 'The background Gufo inference server is unaffected. Reload the interface or copy the error details below for troubleshooting.',
  'errorBoundary.reload': 'Reload UI',
  'errorBoundary.copyError': 'Copy Error Details',

  // Markdown Renderer
  'markdown.copyCode': 'Copy code',
  'markdown.copyMermaid': 'Copy Mermaid source',
  'markdown.streamingHint': '· renders after streaming',
  'markdown.viewDiagram': 'View diagram',
  'markdown.viewSource': 'Source',
  'markdown.mermaidError': 'Mermaid render failed; showing source: {error}',

  // Chat Sidebar
  'chat.sidebarAria': 'Chat sessions sidebar',
  'chat.newChat': 'New Chat',
  'chat.newChatTitle': 'Start a new conversation',
  'chat.collapseSidebar': 'Collapse sidebar',
  'chat.searchPlaceholder': 'Search chat titles or content...',
  'chat.clearSearch': 'Clear search',
  'chat.emptySearch': 'No matching conversations',
  'chat.emptyList': 'No saved conversations yet',
  'chat.messageCount': '{count} messages',
  'chat.pin': 'Pin to top',
  'chat.unpin': 'Unpin',
  'chat.rename': 'Rename',
  'chat.exportMarkdown': 'Export Markdown',
  'chat.deleteSession': 'Delete chat',

  // System Prompt Modal
  'promptModal.title': 'System Prompt & Template Library',
  'promptModal.aria': 'System Prompt and template library',
  'promptModal.builtinTitle': 'Built-in Presets',
  'promptModal.customTitle': 'Custom Templates ({count})',
  'promptModal.emptyCustom': 'No custom templates yet. Edit on the right and click "Save as Template".',
  'promptModal.deleteTemplate': 'Delete custom template',
  'promptModal.editorHint': 'Edit the System Prompt for this chat (injected at the start of every turn)',
  'promptModal.tokenEstimate': '~{count} tokens',
  'promptModal.placeholder': 'Enter system instructions, e.g., You are a senior Rust architect...',
  'promptModal.tplNamePlaceholder': 'Template name (required)',
  'promptModal.tplDescPlaceholder': 'Short description (optional)',
  'promptModal.saveTemplateConfirm': 'Save Template',
  'promptModal.saveAsTemplate': 'Save as Template',
  'promptModal.clearDisable': 'Clear & Disable',
  'promptModal.apply': 'Apply to Chat',

  // Hardware Panel
  'hardware.title': 'Hardware / UMA Memory Telemetry & Cache',
  'hardware.pressureNormal': 'Healthy',
  'hardware.pressureElevated': 'Elevated',
  'hardware.pressureCritical': 'Critical',
  'hardware.gpuUtil': 'GPU Load {pct}%',
  'hardware.ramLabel': 'System Memory (RAM)',
  'hardware.umaLabel': 'GPU Unified Memory (UMA)',
  'hardware.vramLabel': 'GPU Memory (VRAM)',
  'hardware.sampling': 'Sampling...',
  'hardware.available': 'Available: {size}',
  'hardware.dedicatedShared': 'Dedicated {dedicated} · Shared {shared}',
  'hardware.enginesTitle': 'Engine Memory Usage',
  'hardware.enginesTotal': 'Total: {size}',
  'hardware.refreshTitle': 'Sample hardware telemetry now',
  'hardware.external': 'External',
  'hardware.stopped': 'Stopped',
  'hardware.cacheTitle': 'gufo-cache Disk Cache',
  'hardware.cacheRefreshTitle': 'Recalculate cache size',
  'hardware.cacheMeta': '{files} files · {dirs} directories',
  'hardware.cacheMissing': 'Cache directory not created yet',
  'hardware.clearCache': 'Clear Disk Cache',
  'hardware.clearingCache': 'Clearing...',

  // Config Sub-navigation
  'configNav.model': 'Chat Engine (LLM)',
  'configNav.image': 'Image Engine',
  'configNav.rerank': 'Rerank Engine',
  'configNav.embedding': 'Embedding Engine',
  'configNav.audio': 'Audio Engines (ASR/TTS)',
  'configNav.mcpTools': 'Tools & MCP',
  'configNav.hub': 'Model Hub',
  'configNav.server': 'Server & Network',
  'configNav.webSearch': 'Web Search',
  'configNav.preferences': 'Preferences',
  'configNav.apiGuide': 'API Guide & Metrics',

  // RAG Sub-navigation & Sidebar
  'ragNav.kbs': 'Knowledge Bases',
  'ragNav.search': 'Search Playground',
  'ragNav.settings': 'Retrieval, Embedding & Rerank',
  'ragNav.listTitle': 'Knowledge Bases ({count})',
  'ragNav.namePlaceholder': 'Knowledge base name (e.g. Project Docs)',
  'ragNav.descPlaceholder': 'Description (optional)',
  'ragNav.emptyList': 'No knowledge bases yet. Click "Add" above to create one.',
  'ragNav.emptyMainTitle': 'Get Started with Local RAG',
  'ragNav.createFirst': 'Create First Knowledge Base',

  // Audio Studio
  'audio.asrLabel': 'ASR: ',
  'audio.ttsLabel': 'TTS: ',
  'audio.runningPort': 'Running (:{port})',
  'audio.startAsr': 'Start ASR',
  'audio.stopAsr': 'Stop ASR',
  'audio.loadingAsr': 'Starting ASR...',
  'audio.startTts': 'Start TTS',
  'audio.stopTts': 'Stop TTS',
  'audio.loadingTts': 'Starting TTS...',
  'audio.engineSettings': 'Audio Engine Config',
  'audio.asrTitle': 'Speech to Text (Qwen3-ASR)',
  'audio.ttsTitle': 'Text to Speech (Qwen3-TTS)',
  'audio.dropzoneHint': 'Drop .wav / .mp3 / .m4a / .ogg / .flac files here to transcribe',
  'audio.transcribing': 'Transcribing ({name})...',
  'audio.langLabel': 'Language',
  'audio.langAuto': 'Auto-detect',
  'audio.promptHintLabel': 'Prompt Hint',
  'audio.promptHintPlaceholder': 'Optional domain terms or language hint',
  'audio.transcriptResult': 'Transcript',
  'audio.sendToChat': 'Send to Chat',
  'audio.ttsInputLabel': 'Text to Synthesize',
  'audio.ttsInputPlaceholder': 'Enter text to synthesize into speech...',
  'audio.voiceLabel': 'Voice',
  'audio.voicePlaceholder': 'Empty = server default',

  // Model Hub
  'hub.title': 'Model & Extension Hub',
  'hub.modelsStore': 'Models Store',
  'hub.extensionsStore': 'Extensions Store',
  'hub.notLoaded': 'Not loaded yet',
  'hub.modelsTitle': 'Official Models ({count})',
  'hub.extensionsTitle': 'Extensions ({count})',
  'hub.diagnoseTitle': 'System & Hardware Diagnostics (gufo diagnose)',
  'hub.runDiagnose': 'Run Diagnostics',
  'hub.diagnosing': 'Running...',

  // MCP & Agent Tools
  'mcp.builtinTitle': 'Built-in Agent Tools & Policy',
  'mcp.builtinDesc': 'When Tools/MCP mode is enabled in Chat, the model can autonomously invoke these built-in tools and connected MCP server tools.',
  'mcp.builtinWebDesc': 'Search live web information and fetch article content on demand',
  'mcp.builtinRagDesc': 'Query enabled local RAG knowledge bases on demand',
  'mcp.builtinTimeDesc': 'Get the local device date, time, weekday, and timezone',
  'mcp.builtinImageDesc': 'Generate images directly in chat via the local image engine (with on-demand wake and auto-gallery save)',
  'mcp.autoApproveBuiltin': 'Auto-approve built-in tools',
  'mcp.autoApproveBuiltinDesc': 'When off, web_search and rag_search require confirmation',
  'mcp.maxRounds': 'Max tool rounds per turn (1–12)',
  'mcp.savePolicy': 'Save Policy',
  'mcp.savedToast': 'Saved tools & MCP policy',
  'mcp.serversTitle': 'MCP Server Connections',
  'mcp.serversDesc': 'Supports local Stdio processes and Streamable HTTP MCP servers with automatic tool discovery and test calls.',
  'mcp.toolsLoadedCount': '{count} tools',
  'mcp.presetFs': '+ Filesystem Preset',
  'mcp.presetHttp': '+ HTTP Preset',
  'mcp.addServer': 'Add Server',
  'mcp.serverName': 'Display Name',
  'mcp.transport': 'Transport',
  'mcp.command': 'Command',
  'mcp.args': 'Arguments (space-separated)',
  'mcp.envJson': 'Environment (JSON Object)',
  'mcp.url': 'Endpoint URL',
  'mcp.headersJson': 'Custom Headers (JSON Object)',
  'mcp.requireApproval': 'Require manual approval before invoking tools',
  'mcp.approvalOn': 'Approval On',
  'mcp.approvalOff': 'Auto Run',
  'mcp.saveServer': 'Save Server',
  'mcp.serverSavedToast': 'Saved MCP server configuration',
  'mcp.emptyServers': 'No external MCP servers configured yet. Add one or use a preset above.',
  'mcp.connect': 'Connect',
  'mcp.disconnect': 'Disconnect',
  'mcp.connectedToast': 'Connected "{name}" ({count} tools loaded)',
  'mcp.disconnectedToast': 'Disconnected "{name}"',
  'mcp.refreshedToast': 'Refreshed tool list ({count} tools)',
  'mcp.edit': 'Edit',
  'mcp.deleteTitle': 'Delete MCP Server',
  'mcp.deleteConfirm': 'Delete "{name}"? Active connections will be closed.',
  'mcp.noTools': 'This server reported no tools.',
  'mcp.testTool': 'Test',
  'mcp.runTest': 'Run Test',
  'mcp.errMissingCommand': 'Please enter a stdio command.',
  'mcp.errMissingUrl': 'Please enter an HTTP MCP endpoint URL.',

  // UMA Smart Scheduling (Auto-Idle Unload / On-Demand Wake)
  'uma.title': 'UMA Smart Memory Scheduling (Auto-Idle Unload / On-Demand Wake)',
  'uma.desc': 'Automatically unload idle Image / Rerank / Embedding / ASR / TTS engines to reclaim unified memory and wake them on demand when requests arrive. Changes save immediately without stopping servers.',
  'uma.wakeLabel': 'Enable on-demand engine wake',
  'uma.wakeDesc': 'Automatically start stopped or standby engines and wait until ready when requests arrive via the HTTPS proxy, RAG, Image, or Audio studio.',
  'uma.idleLabel': 'Engine idle auto-unload timeout (minutes)',
  'uma.idleDesc': 'Set to 0 to disable auto-unload. Applies only to Studio-managed Image / Rerank / Embedding / Audio engines; the Chat (LLM) engine and externally adopted processes are never unloaded, and active requests delay unloading.',
  'uma.presetOff': 'Off',
  'uma.customMinutes': 'Custom (min)',
  'uma.standby': 'Standby',
  'uma.standbyTooltip': 'Idle-unloaded; will wake automatically on next request',
  'uma.wakingToast': 'Waking {name} on demand; request will run once ready...',

  // App Shell (Option A: NavRail + Compact Header + StatusBar)
  'header.pageTitleChat': 'Chat',
  'header.pageTitleImage': 'Image Studio',
  'header.pageTitleAudio': 'Audio Studio',
  'header.pageTitleRag': 'Knowledge Base',
  'header.pageTitleConfig': 'Settings',
  'header.pageTitleLogs': 'Logs & Monitor',

  // Config Sidebar Groups & Short Labels
  'configGroup.engines': 'Engines & Models',
  'configGroup.capabilities': 'Capabilities',
  'configGroup.system': 'System & Network',
  'configNavShort.model': 'Chat Engine',
  'configNavShort.image': 'Image Engine',
  'configNavShort.rerank': 'Rerank Engine',
  'configNavShort.embedding': 'Embedding Engine',
  'configNavShort.audio': 'Audio Engine',
  'configNavShort.mcpTools': 'Tools & MCP',
  'configNavShort.hub': 'Model Hub',
  'configNavShort.server': 'Server & Network',
  'configNavShort.webSearch': 'Web Search',
  'configNavShort.preferences': 'Preferences',
  'configNavShort.apiGuide': 'API Guide',

  // Logs & Hardware Tab
  'logs.tabHardware': 'Hardware & Cache',

  // Audio Status & Empty State
  'audio.stateStopped': 'Stopped',
  'audio.stateStarting': 'Starting…',
  'audio.stateError': 'Error',
  'audio.ttsEmptyHistory': 'No synthesis history yet. Enter text and click synthesize to play and download audio.',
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
