# AGENTS.md

給在此專案工作的 AI 代理與開發者。功能說明見 [README.md](README.md)，各模型細節見 [docs/MODELS.md](docs/MODELS.md)，待辦與已知問題見 [docs/IMPROVEMENT_PLAN.md](docs/IMPROVEMENT_PLAN.md)。

## 專案是什麼

Windows 桌面程式，用圖形介面管理本機推論引擎 `gufo.exe`（上游為 `gufo-org/gufo`，不在此 repo）。

- **後端**：Rust 2024 + Tauri v2，位於 `src-tauri/src/`。負責啟停引擎程序、HTTPS 代理、SQLite 儲存。
- **前端**：React 19 + TypeScript + Zustand，位於 `src/`。
- 前端透過 Tauri `invoke` 控制引擎，推論請求則直接以 `fetch` 送到引擎的 HTTP 埠。

## 資料安全（先讀）

程式把使用者資料存在**執行檔旁邊**，因此下列看似建置產物的目錄含有真實資料：

| 目錄 | 內容 |
|---|---|
| `dist-portable/` | 使用者日常使用的執行檔、對話與圖庫資料庫、設定、TLS 私鑰 |
| `src-tauri/target/debug/` | 開發模式的對話、圖庫、設定與憑證 |

- 不要刪除或清空這兩個目錄，也不要執行 `cargo clean`，除非使用者明確要求並已備份。
- 不要輸出 `gufo-studio.config.json`、`gufo-studio.mcp.json`、`gufo-websearch.json`、`*.key.pem`，以及設定檔備份（`*.bak-*`、`*.corrupt-*`）的內容，裡面可能有金鑰。
- `npm run build:portable` 會覆寫使用者正在用的執行檔，必要時還會關閉執行中的程式。**只在使用者要求時執行**，且不要自行加上 `--force`。
- 執行檔目錄不可寫入時，資料改存於 `%LOCALAPPDATA%\GufoStudio`。

## 指令

環境：Node 22（與 CI 相同）、Rust stable 1.88 以上（MSVC）、Windows 10/11。

```powershell
npm ci
npm run tauri dev
```

提交前要全部通過，內容與 CI 相同：

```powershell
npm run lint -- --max-warnings=0
npm test
npm run build
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

執行單一測試：

```powershell
npx vitest run src/utils/__tests__/chatHelpers.test.ts
cargo test --manifest-path src-tauri/Cargo.toml test_default_config
```

- 若 clippy 在你沒改動的檔案失敗，多半是 Rust 更新帶來的新檢查。請另開 commit 修正，不要混進無關的修改。
- `graceful_stop_delivers_ctrl_c_to_hidden_console_child` 需要可用的主控台，在背景 shell 會失敗。請在 PowerShell 前景重跑再判斷。
- 標記 `#[ignore]` 的測試需要網路或真實的 `gufo.exe`（以環境變數 `GUFO_BIN` 指定路徑），平常不執行。
- 前端測試在 jsdom 執行，沒有 Tauri。用到 `invoke` 時以 `vi.mock('@tauri-apps/api/core')` 模擬，範例見 `McpToolsConfigView.test.tsx`。

## 程式碼位置

| 要改的東西 | 位置 |
|---|---|
| 引擎角色與名稱 | 後端 `src-tauri/src/engine_role.rs`、前端 `src/engines/registry.ts`（名稱、圖示、日誌標籤、設定頁、搜尋關鍵字） |
| 引擎啟停、狀態、設定存取 | `src-tauri/src/gufo_manager/`：`mod.rs` 主引擎與共用流程、`sidecars.rs` 副引擎、`runtime.rs` 角色與監控、`config.rs` 結構與預設值、`cli_args.rs` 啟動參數 |
| 設定檔讀寫與備份 | `src-tauri/src/config_file.rs` |
| 引擎設定頁的共用元件 | `src/components/engine/`：`EngineSettingsCard.tsx` 整張設定卡、`EngineHeader.tsx` 狀態與啟停、`SupportBanner.tsx` 支援檢查、`ModelPathField.tsx` 模型欄位、`fields.tsx` 一般欄位 |
| 啟動指令預覽 | `src/engines/cliPreview.ts`（對話引擎在 `src/utils/modelProfiles.ts`），內容要與 `cli_args.rs` 一致 |
| 模型庫（官方模型的下載與清單） | 後端 `src-tauri/src/model_hub.rs`、前端 `src/components/ModelHubView.tsx` |
| 送出生圖請求、取消或失敗後重新啟動引擎 | 前端 `src/utils/imageRequest.ts`、後端 `src-tauri/src/gufo_manager/image_recovery.rs` |
| 生圖提示詞的「AI 潤飾」 | `src/utils/promptRefine.ts`：各情況的指示與回覆整理。指示以 9B 小模型也能遵守為準，修改後要用小模型實測 |
| 生圖前的虛擬記憶體檢查 | 後端 `src-tauri/src/hardware_monitor.rs` 的 `check_image_memory`（依輸出尺寸估算，數值來自實測）、前端判斷 `src/utils/imageMemory.ts`、詢問視窗 `src/components/image/useImageMemoryGuard.ts` |
| 圖片檢視視窗（切換、縮放、並排、重疊對比） | 狀態、切換規則與同一次生成的判斷 `src/utils/imagePreview.ts`、縮放計算 `src/utils/imageZoom.ts`、介面 `src/components/image/ImagePreviewModal.tsx`、縮放區域 `ZoomPane.tsx`、分隔線對比 `CompareSlider.tsx` |
| 尋找本機模型 | 後端 `src-tauri/src/gufo_manager/model_paths.rs`、前端 `src/utils/localModels.ts` |
| HTTPS 代理 | `src-tauri/src/https_proxy/`：`router.rs` 路徑分流、`server.rs` 連線處理、`http_codec.rs` 解析與驗證 |
| Tauri 指令 | `src-tauri/src/commands.rs`，在 `lib.rs` 註冊 |
| 程序終止 | `src-tauri/src/process_control.rs` |
| 前端全域狀態與初始設定 | `src/store/useStudioStore.ts` |
| 元件讀取引擎狀態、啟停引擎 | `src/engines/useEngine.ts` 的 `useEngine(role)` |
| 前後端共用型別 | `src/types.ts`（手動對應 Rust 結構） |
| 環境的密碼、切換與自動上鎖 | 後端 `src-tauri/src/environment_lock.rs`（資料表在 `environments.rs`，最小化的觸發在 `lib.rs` 的 `trigger_auto_lock_on_hide`）、前端狀態 `src/store/useWorkspaceStore.ts`、閒置計時 `App.tsx`、上鎖但工作仍在進行時的畫面 `src/components/workspace/EnvironmentCover.tsx` |
| 專案與無痕模式 | 後端 `src-tauri/src/projects.rs`、前端狀態 `src/store/useWorkspaceStore.ts`、介面 `src/components/workspace/`（總覽 `ProjectHomeView.tsx`、分頁列 `ProjectTabBar.tsx`）；兩份工作台的掛載在 `App.tsx` 的 `workspaceTab` |
| 對話與圖庫的資料表 | 主索引 `src-tauri/src/chat_store.rs`、`src-tauri/src/image_gallery.rs`；依專案切分的資料庫分片 `src-tauri/src/project_shards.rs`（`gufo-projects/<shard_key>/workspace.db`、`gallery.db`）；對話外部圖片 `src-tauri/src/chat_media.rs`（`gufo-projects/<shard_key>/chat-media/<session_id>/`） |
| 語音與音樂作品 | 後端 `src-tauri/src/media_store.rs`（資料表在對話資料庫，音訊檔在 `gufo-audio/`）、前端 `useMediaItems.ts` 與 `MediaList.tsx`（`src/components/workspace/`）、`src/utils/mediaItems.ts` |
| 外部對話匯入與接續 | 後端 `src-tauri/src/agent_import.rs`、`src-tauri/src/agent_sources.rs`（資料表 `agent_conversations`、`agent_folders` 在對話資料庫；唯讀讀取 Antigravity `%USERPROFILE%\.gemini\antigravity`、OpenCode `%USERPROFILE%\.local\share\opencode`、Claude Code `%USERPROFILE%\.claude`、GitHub Copilot VS Code `%APPDATA%\Code\User` 與 Copilot CLI `%USERPROFILE%\.copilot`，絕不寫入）、前端 `src/components/AgentHistoryView.tsx`、`src/components/agentHistory/`、`src/utils/agentHistory.ts` |
| 文本創作 | 後端 `src-tauri/src/writing_store.rs`、共用設定集 `src-tauri/src/writing_shared_lore.rs`（資料表都在對話資料庫）、前端 `src/components/WritingView.tsx` 與 `src/components/writing/`；AI 提示詞 `src/utils/writingAi.ts`、各作品格式（一般文稿、遊戲劇本、影視劇本）的指令 `src/utils/writingFormats.ts` |
| 對話畫面與對話管理 | `src/components/ChatView.tsx` |
| 生成流程 | `src/components/chat/useChatGeneration.ts` 鎖定與儲存、`src/utils/chatGeneration.ts` 整體流程、`chatRequest.ts` 請求內容、`chatStream.ts` SSE 解析、`chatRetrieval.ts` 送出前檢索 |
| Agent 工具 | `src/utils/toolCalling.ts` 工具定義、`src/utils/chatTools.ts` 執行 |
| Context 壓縮（對話、程式開發） | 範圍與裁減規則 `src/utils/contextCompaction.ts`、呼叫模型摘要 `chatCompaction.ts`、摘要標記 `compactionMarker.ts`；訊息的 `compaction` 欄位存於各專案分片與備份 |
| 思考迴圈偵測與重試（對話、程式開發、文本創作） | 偵測 `src/utils/loopDetector.ts`、中止重送與略過思考 `chatRound.ts`；偏好設定帶入 `useGenerationSafeguards.ts` |
| 翻譯與主題 | `src/utils/i18n.ts`、`src/styles.css` |
| 區域網路能否連入的判斷與網址 | `src/utils/networkAccess.ts`，規則要與 Rust 的 `check_access` 一致 |
| 埠號衝突檢查 | `src/utils/portConflict.ts`，規則要與 Rust 的 `find_sidecar_port_conflict` 一致 |

### 引擎與預設埠

| 角色 | 埠 | `gufo serve` 子指令 |
|---|---|---|
| Primary（對話） | 12223 | （無） |
| Embedding | 12224 | `embedding` |
| Image | 12225 | `image` |
| Rerank | 12226 | `rerank` |
| ASR | 12227 | `asr` |
| TTS | 12228 | `tts` |
| Music | 12229 | `audio-generation` |
| HTTPS 代理 | 12443 | 依路徑轉送到上述引擎 |

## 不可破壞的規則

**程序管理**

- 不要用映像名稱終止程序（例如 `taskkill /IM gufo.exe`），會誤殺使用者自行啟動的引擎。只能處理自己啟動的子程序，或在設定埠上監聽且名稱相符的程序。
- 啟動引擎時不要加 `CREATE_NEW_PROCESS_GROUP`，否則 Ctrl+C 失效，引擎無法正常關閉並儲存快取。
- 啟動與停止都要先取得該角色的 `op_lock`；背景任務要比對 `generation`，不相符就結束。
- 生圖請求一律用 `sendImageRequest`（`src/utils/imageRequest.ts`）送出，送出前先 `waitForImageRecovery`。Windows 版 gufo 在生圖途中被取消或發生錯誤（例如記憶體不足）後會卡住，之後的生圖都不會完成或立刻失敗，必須重新啟動引擎；此時 `/health` 仍回報正常，不能用來判斷。
- 副引擎只有在 `Running` 時才能發布代理路由，否則「按需喚醒」無法等待引擎就緒。
- 判斷引擎是否閒置一律用 `role_in_flight`。工作台直接連到引擎，不經過代理，這些請求只能從引擎日誌得知；只看代理的計數會在生成途中卸載引擎。

**網路安全**

- 引擎不驗證 API Key，所以引擎的 HTTP 埠固定只綁本機（後端 `ENGINE_HTTP_HOST`、前端 `networkAccess.ts`），不受任何設定影響。新的引擎也要使用這個常數，額外參數中的 `--host` 會被拒絕。
- 區域網路只能經由 HTTPS 代理連入，而且必須設定 API Key；沒有金鑰時代理只接受本機連線，其他裝置收到 403（`https_proxy/server.rs` 的 `check_access`）。金鑰可在代理執行中變更，所以要在每個請求檢查，不能只靠啟動時的綁定位址。
- 設定欄位 `host` 只代表 HTTPS 代理的監聽位址，不可用來連線到引擎。
- 代理必須逐一驗證 keep-alive 連線上的每個請求，不能只驗第一個。
- MCP 工具預設需要使用者核准（`require_approval`），不要改成預設放行。

**資料**

- 設定檔一律用 `config_file.rs` 的 `load` 與 `write_json_atomic` 讀寫，不要自行解析後以 `unwrap_or_default` 略過錯誤，否則損毀的原檔會在下次儲存時被覆寫。
- 資料庫與大量檔案操作放在 `spawn_blocking`。
- 程式或引擎會**寫入**的目錄用 `GufoManager::resolve_data_dir` 解析，以程式資料目錄為準。`resolve_path` 會先看目前工作目錄，只用於尋找使用者指定的既有檔案。
- 快取目錄一律由 `GufoManager::cache_dir` 取得，否則「清理快取」可能刪到引擎沒在用的目錄。`clear_cache_directory` 會拒絕清理包含使用者資料的目錄，不可移除這個檢查。
- 執行會用到官方模型的 `gufo` 指令（`serve`、`model`）時，用 `GufoManager::gufo_command` 建立指令，它會以環境變數 `GUFO_MODELS_DIR` 帶入設定的模型庫位置（`model_store_dir`）。漏掉時，引擎會到預設位置找官方模型。
- 讓使用者選擇程式會寫入的資料夾時，`select_folder` 要傳 `absolute: true`，否則相對路徑會被解析到不同位置。
- 不要在程式中寫死模型的完整路徑。以相對名稱呼叫 `findLocalModel`（前端）或 `model_candidates`（後端），由設定的 `models_root` 決定位置。
- 新增設定欄位要能讀取舊檔：結構保留 `#[serde(default)]` 並提供預設值。
- `chat_save_messages` 會**取代整個對話**。呼叫前確認訊息確實屬於該 `sessionId`。
- 對話生成一律透過 `useChatGeneration` 的 `withGenerationLock` 執行，並只儲存該次生成的 `runMessages`，不可儲存畫面上的 `messages`。刪除對話也共用這個鎖（`abortControllerRef`）。
- 生成流程只使用送出當下的 `GenerationSettings`，不要在途中讀取最新設定，否則同一則回覆的各輪請求會不一致。
- 對話請求一律經由 `streamRound`（`src/utils/chatRound.ts`），重試時要以 `checkpoint` 丟棄該次內容，不可把重複的思考接回下一次請求。
- 壓縮不刪除訊息，只在訊息上標記摘要（`ChatMessage.compaction`，代表該則與之前的內容）。修改或刪除較早的訊息時要呼叫 `dropCompactionsFrom`，否則會繼續送出過時的摘要。單次回覆內的工具輸出裁減只改送出的內容，不寫入資料庫。
- 工具必須先通過 `chatGeneration.ts` 的核准檢查，才能呼叫 `executeTool`。
- 變更對話或圖庫的資料表時，遞增該檔的 `SCHEMA_VERSION` 並加上遷移。只有版本 0（有專案功能之前）會清除舊資料，之後的版本不可清除。
- 專案內容儲存於 `gufo-projects/<shard_key>/`（公開「一般」為 `_general`、其他環境「一般」為 `_general_<env_id>`、具名專案為 `<project_id>`）內的 `workspace.db` 與 `gallery.db`，主資料庫僅保留路由索引（`*_index`）與跨專案共享關聯（`*_projects`）。跨分片搬移一律依序執行「複製媒體 → 寫入目標分片 → 更新主索引 → 刪除來源分片與舊媒體」，刪除分片目錄時使用非遞迴 `fs::remove_dir` 以免誤刪另一端開啟中的資料庫。
- 對話圖片一律透過 `chat_media.rs` 以外部內容雜湊檔存於 `chat-media/<session_id>/<sha256>.<ext>`，不可將 Base64 `data:` URL 直接寫入 SQLite。
- 對話、圖片與語音音樂作品的清單、搜尋、清空都要傳入 `projectId`；null 代表「一般」，不是全部。
- 新增一種屬於專案的內容時，`projects.rs` 的 `project_overview` 與 `delete_project` 都要處理，否則刪除專案後會留下找不到的內容。
- 音訊以二進位傳給後端，格式由前端 `encodeMediaUpload` 與後端 `parse_media_upload` 共同決定，兩邊要一起改。
- 非同步工作（生圖、語音、音樂、佇列）的結果要存到**開始當下**的專案，不可使用完成時的專案。
- 文本創作中產生正文的 AI 指令都要依作品格式取自 `writingFormats.ts`，不可在元件中寫死，否則劇本作品會產生小說敘述。
- 共用設定集屬於專案，前端以 `WritingView` 的 `sharedLore` 保存，不可併入 `activeWorkDetail.lore`，否則作品的設定數量、匯出與無痕保存都會出錯。作品有同名設定卡時以作品為準（`filterOverriddenSharedLore`）。AI 要覆寫共用設定卡時必須先詢問使用者，因為會影響同專案的所有作品。
- 無痕模式不可自動呼叫任何會寫入對話、圖庫或語音音樂作品的指令（只有使用者明確點擊「保存」到非無痕時才可寫入），送往對話引擎的請求要帶 `cache_prompt: false`。新增會留下內容的功能時，也要處理 `incognito`。
- 無痕內容以卸載元件的方式捨棄，所以工作台卸載時必須中止進行中的請求。一般內容的工作台則保持掛載。
- 關閉環境會卸載所有工作台，之後也無法再寫入該環境。會因此中斷的工作（生成、佇列、未存檔的修改）都要用 `useEnvironmentWork`（`src/utils/environmentWork.ts`）登記，並涵蓋到存檔完成。自動上鎖時若有登記的工作，只以密碼畫面遮住（`EnvironmentCover.tsx`、`environment_lock.rs` 的 `lock_on_hide`），不可關閉環境。
- 解除遮住的畫面一律用 `uncoverEnvironment`，不可用 `switchEnvironment`：後者會先退回「公開」並重新掛載工作台，使工作中斷。遮住期間不可顯示或播放環境內的內容。
- 介面切換專案或無痕模式一律用 `useWorkspaceActions`，才會在捨棄無痕內容前先確認。
- 載入既有對話到畫面一律用 `ChatView` 的 `showSession`，否則切換瞬間送出的訊息會寫進前一個對話。
- 從其他頁面開啟已儲存的對話或圖片，用 `useWorkspaceActions` 的 `openSaved`，它會先離開無痕模式再切換分頁。
- 設定一律透過 store 的 `saveConfig(patch)` 儲存，只傳有變更的欄位。它在寫入成功後才更新 store，呼叫端要等結果才能顯示成功或啟動引擎。
- 從設定頁以外的地方改設定時，要處理該欄位未儲存的草稿：先確認，寫入後以 `discardSettingsDraft` 捨棄。否則舊草稿下次儲存會蓋回去。範例見 `ImageView` 的 `handleSwitchImageProfile`。
- 設定表單用 `useSettingsDraft()`，不要用元件內的 `useState`，否則切換分頁會遺失未儲存的內容。
- `ConfigView` 傳給各頁的 `form` 是「已儲存的設定＋本頁草稿」，寫回時也只更新本頁欄位。不要改成傳入整份草稿，否則埠號檢查與指令預覽會和實際啟動不同。
- 設定頁的儲存按鈕放在 `SettingsActionBar`，且要在整頁內容的最後、卡片之外，才會固定在畫面底部。
- `tauri.conf.json` 的 `dragDropEnabled` 必須維持 `false`，否則 Tauri 會攔截從檔案總管拖入的檔案，工作台的 `onDrop` 收不到。

## 常見修改清單

**新增 Tauri 指令**

1. 在 `commands.rs` 加入函式，錯誤以 `Result<_, String>` 回傳。
2. 在 `lib.rs` 的 `generate_handler!` 註冊。
3. 前端以 camelCase 傳參數（Rust 的 `session_id` 對應 `sessionId`）。

**新增設定欄位**

1. `config.rs` 的結構與 `Default`。
2. `src/types.ts` 的介面。
3. `useStudioStore.ts` 的 `INITIAL_CONFIG`，以及 `src/store/__tests__/default-config.json`。前後端的測試都比對這個檔案，數值不同會失敗；預設值為 0 的浮點數欄位要寫成 `0.0`。
4. 若欄位不在「對話引擎」頁編輯，在 `src/utils/configDraft.ts` 的 `PAGE_FIELDS` 登記所屬頁面，否則該頁的儲存按鈕不會寫入它。各引擎的設定（如 `image_server`）由登錄表自動登記。
5. 若會影響啟動參數，更新 `cli_args.rs` 並補測試。

**新增引擎**

先加入角色，再依編譯錯誤與測試補齊。頂欄狀態、設定側欄、命令面板、日誌篩選、埠號衝突、閒置卸載與系統匣都由角色清單產生，不需要個別修改。

1. 後端：
   - `engine_role.rs`：列舉、`ALL`、`info`。
   - `config.rs`：設定結構與預設值，並加入 `engine()`。
   - `cli_args.rs`：啟動參數。
   - `sidecars.rs`：`prepare_sidecar` 的準備函式，檢查引擎是否支援（`binary_info.rs` 的 `GufoBinaryInfo`）與模型路徑；`official_model_local_name` 加入官方模型 ID 對應的資料夾名稱。
   - `https_proxy/router.rs`：代理的路徑分流。**漏掉不會有任何錯誤**，請求會被送到主引擎。
2. 前端：
   - `types.ts`：`SidecarRole` 與設定介面。
   - `useStudioStore.ts`：`INITIAL_CONFIG`；需要新的設定頁時加入 `ConfigSubTab`（名稱以 `_engine` 結尾）。
   - `engines/registry.ts`：`ENGINES`（官方模型要與 `official_model_local_name` 一致）；有新的設定頁時加入 `ENGINE_PAGES`。
   - `engines/cliPreview.ts`：該引擎專屬的啟動參數。
   - `i18n.ts`：引擎名稱與日誌來源名稱。
   - 設定頁元件：接收 `EnginePageProps`，在 `ConfigView` 顯示。使用 `EngineSettingsCard` 與 `EngineSaveBar`，只寫該引擎專屬的欄位，不要自行製作啟停按鈕、模型路徑、埠號等共通項目。
3. 需要工作台時，加入 `workspaceTabs.ts`、接收 `WorkspaceScope`，並另外修改 `App.tsx`、`ProjectTabBar.tsx`、`ProjectHomeView.tsx` 與 `CommandPaletteModal.tsx` 的導覽項目。`ApiGuideView.tsx` 的說明也要手動補上。
4. 測試：`portConflict.test.ts`、`ConfigView.test.tsx` 的啟停案例，以及後端的 `test_role_texts`、路徑分流與啟動參數。

設定檔的欄位名稱（如 `image_server`）與角色名稱都已寫進使用者的檔案或前後端介面，不可改名。

## 撰寫慣例

- **語言**：註解、介面文字與文件用繁體中文；識別字與 commit 訊息用英文。
- **用詞**：介面稱「生圖引擎」、「重排引擎」等，不用「副引擎」或 Sidecar。程式碼中的 `sidecar` 名稱維持不變。
- **翻譯**：新的介面文字加入 `i18n.ts` 的 `zh-TW` 與 `en`，元件內用 `useT()`。英文介面尚未完成，目前固定使用中文，沒有語言切換；補齊之前不要恢復。
- **樣式**：顏色用 `styles.css` 的 CSS 變數，不寫死色碼，並檢查深色與淺色主題。文字與圖示用 `--text-*`，`--accent-*` 只用於底色與邊框，否則對比度不足。兩種主題都是深底的區塊，要加進 `styles.css` 開頭的深色選擇器清單。
- **輸入框**：以 Enter 觸發動作時，先用 `isImeComposing`（`src/utils/keyboard.ts`）略過輸入法組字中的按鍵。
- **提示**：用 `useToast()` 與 `useConfirm()`（三個以上的選項用 `useChoice()`），不用 `alert` 或 `confirm`。非同步操作成功後才顯示成功訊息。
- **狀態**：元件只訂閱需要的 store 欄位，避免在 `App.tsx` 增加訂閱與 props。`logs`、`hardwareTelemetry`、`metricsHistory`、`activeRequest` 更新頻繁，不可在 `App.tsx` 訂閱。
- **重繪**：傳給 `ChatMessageItem` 的函式要用 `useStableCallback` 包裝，否則每次輸入都會重繪所有訊息。
- **測試**：純邏輯放在 `src/utils/` 並附測試；修正錯誤時加入能重現問題的測試。對話頁的測試使用 `chatTestHarness.tsx` 的模擬後端。
- **Commit**：採 Conventional Commits，例如 `fix(chat): keep session history after stop`。

## 完成前確認

- 上述 CI 指令全部通過；未執行的項目要明確說明。
- 介面改動已在深色與淺色主題，以及最小視窗 900×640 下檢查。
- 需要真實引擎或模型才能驗證的部分，註明尚未驗證。
- 沒有提交 `gufo-cache/`、資料庫、憑證或設定檔。
- 新檔案都出現在 `git status`。`.gitignore` 會忽略任何名為 `logs`、`dist`、`debug`、`target` 的資料夾，包含 `src/` 內的。
