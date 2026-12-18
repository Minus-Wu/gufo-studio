# 🦉 Gufo Studio 功能檢視、架構健檢與後續擴展規劃書

> **文件版本**：v1.0  
> **基準時間**：2026-12-14  
> **適用專案**：`gufo-studio`（對接上游 `gufo-org/gufo` `v0.35.0` ～ `v0.42.0+`，針對 AMD Strix Halo `gfx1151` / Strix Point `gfx1150` 優化）

---

## 1. 專案現況與功能盤點 (Current Architecture & Feature Inventory)

### 1.1 技術棧與程式碼規模摘要
- **桌面框架與後端**：Rust 2024 + Tauri v2 + Tokio 非同步執行期（`src-tauri/src/` 共 10 個核心原始檔，約 11,781 行，內建 72 個單元測試，含 1 個 `#[ignore]` 連網測試）。
- **前端介面**：React 19 + TypeScript 6 + Vite 8 + `lucide-react` + `react-markdown` + `remark-gfm`（`src/` 共 18 個原始檔，約 416 KB）。
- **發行與部署**：支援 `npm run build:portable`（`scripts/build-portable.mjs`）將前端資產靜態內嵌產出單一免安裝執行檔 `dist-portable/gufo-studio.exe`，並於執行檔同目錄持久化 `gufo-studio.config.json`。

### 1.2 現有核心功能總表

| 功能域 | 對應前端檢視 | 對應後端模組 | 目前已實作能力 |
|---|---|---|---|
| **多引擎生命週期管理** | `Header.tsx`<br>`ConfigView.tsx`<br>`ModelConfigView.tsx`<br>`ImageEngineConfigView.tsx`<br>`RerankEngineConfigView.tsx` | `gufo_manager.rs`<br>`process_control.rs`<br>`tray.rs`<br>`window_state.rs` | 1. 支援 **Primary 主引擎**（預設 Port `12223`，可跑 LLM 或 Image）、**Image Sidecar**（預設 Port `12225`）、**Rerank Sidecar**（預設 Port `12226`）三引擎並存與開機自動啟動。<br>2. 支援外部已運行 Gufo 實例自動接管（Adopt）與跨語系 `netstat -ano` + 映像名稱驗證 + `Ctrl+C` 優雅釋放顯存（15s 逾時後強制終止）。<br>3. 支援 `gufo.exe --version` 自動解析（`inspect_gufo_binary`）偵測引擎版本與擴充支援（`inkling2`、`qwen4`、`qwen_image`、`qwen3_reranker`），於 `v0.40+` 自動停用 Inkling DSpark。<br>4. 支援 6 種模型家族（`qwen3.8-flash-next`、`inkling-2-mini`、`qwen4-35b-a3b`、`qwen-image-2.1`、`qwen-image-2.1-turbo`、`custom`）、家族參數快照與自訂 Profile CRUD、CLI 指令預覽。 |
| **統一 HTTPS 反向代理** | `ConfigView.tsx`（Server & API Guide 子分頁） | `https_proxy.rs` | 1. 內建 `tokio-rustls` TLS 反向代理（預設 Port `12443`），自動掃描多網卡 IP（`if_addrs`）與主機名稱產生自簽憑證（`gufo-studio.cert.pem` / `gufo-studio.key.pem`），亦支援自訂 PEM。<br>2. 單一入口自動依路徑分流三引擎（`/v1/images/*`、`/sdapi/*` → Image；`/v1/rerank*`、`/v2/rerank` → Rerank；其餘 → Primary），多引擎在線時自動合併 `/v1/models`。<br>3. 強制驗證 `Authorization: Bearer <KEY>`，對 `POST /v1/chat/completions` 自動補齊 `stream_options.include_usage` 與 `cache_write_tokens` / `cache_creation_input_tokens`，並於接管模式提供 `ProxyObserver` 即時指標。 |
| **對話工作區 (Chat)** | `ChatView.tsx` | 直連本地/代理 `/v1/chat/completions` | 1. SSE 串流輸出（`rAF` 節流）、思考鏈（`reasoning_content` / `reasoning`）獨立顯示、依模型家族切換 `enable_thinking` 與 `reasoning_effort`、三段 Temperature 切換與請求中止。<br>2. 支援多模態圖片上傳與 `Ctrl+V` 貼上截圖。<br>3. 回覆後呈現伺服器量測之 Decode/Prefill tok/s、TTFT、RAM/Disk Cache 命中率與 Rewind 斷點診斷、MTP/DSpark 採納率。<br>4. 並行整合本地 RAG 與網路搜尋，僅於最新一輪注入檢索內容以保護前序 KV Cache。 |
| **生圖工作區 (Image)** | `ImageView.tsx` | 透過 `/v1/images/*` 與 `/sdapi/v1/loras` | 1. 支援文生圖（`/v1/images/generations`）與最多 10 張參考圖編輯（`/v1/images/edits`，自動 Canvas 轉 PNG/JPEG、拖放與排序）。<br>2. 支援 **AI 潤飾 Prompt**（呼叫運行中主 LLM）、動態 LoRA 查詢與權重覆寫、9 種比例預設與 32 倍數／4.5 MP 驗證、透明背景、批次張數（1–10）、Seed、燈箱預覽與一鍵另存 PNG。 |
| **本地混合知識庫 (RAG)** | `RagView.tsx` | `rag.rs` | 1. 多知識庫 CRUD、純文字與程式碼檔案／資料夾（最多 500 檔）批次匯入、手動筆記匯入、切片預覽與全庫向量重建。<br>2. 實作 CJK unigram/bigram + ASCII Okapi BM25，可選外部 HTTP `/v1/embeddings` 向量混合加權（`hybrid_alpha`），並支援串接 `Qwen3-Reranker-0.6B` 進行兩階段語意精排與離線自動降級。<br>3. 內建即時檢索測試工作台與引用來源展收。 |
| **多源網路搜尋 (WebSearch)** | `WebSearchSettingsView.tsx` | `web_search.rs` | 1. 支援 7 種模式：`auto`（並行聚合 DuckDuckGo HTML + Bing 網頁/新聞 RSS，含 DDG 冷卻保護與時效加權）、`duckduckgo`、`bing_rss`、`searxng`、`tavily`、`brave`、`serper`。<br>2. 支援並行擷取前 N 筆網頁正文與基礎 SSRF 防護（阻擋內網網段、單標籤主機與非公開 IP）。 |
| **可觀測性與系統常駐** | `Header.tsx`<br>`LogsView.tsx` | `gufo_manager.rs`<br>`tray.rs`<br>`window_state.rs` | 1. 頂欄全域即時推論狀態徽章（推論中 Payload 大小、Decode/Prefill/Cache/TTFT/投機採納率）。<br>2. 日誌頁保留最近 1,000 行終端日誌與最近 50 筆 API 請求 KV Cache 命中明細表。<br>3. 系統匣快速啟停主伺服器、視窗關閉縮小至托盤、視窗座標記憶與離螢幕回正。 |

### 1.3 架構演進總覽圖

```mermaid
flowchart LR
    subgraph Current["現有架構 (v0.1 基準)"]
        UI1["前端 React 19 (5 個大型單體元件 + 記憶體狀態)"]
        Proxy1["手工 HTTP/1.1 + rustls 代理 (12443)"]
        M1["Primary LLM/Img (12223)"]
        M2["Image Sidecar (12225)"]
        M3["Rerank Sidecar (12226)"]
        Rag1["純文字 JSON RAG (全量載入與掃描)"]
        UI1 --> Proxy1
        UI1 --> Rag1
        Proxy1 --> M1
        Proxy1 --> M2
        Proxy1 --> M3
    end

    subgraph Target["目標擴展架構 (v0.2 - v1.0 演進)"]
        UI2["模組化前端 (Zustand + Chat 2.0 + Image Pro + Model Hub)"]
        Proxy2["hyper HTTPS 統一閘道 (Keep-Alive / OpenAI / Anthropic / Responses)"]
        Orchestrator["統一 Sidecar 調度器 + 硬體 UMA/GPU 遙測"]
        E1["LLM 主引擎 (12223)"]
        E2["Image Sidecar (12225)"]
        E3["Rerank Sidecar (12226)"]
        E4["Embedding Sidecar (12224)"]
        E5["Audio ASR/TTS Sidecar (12227)"]
        Store["SQLite + FTS5 + 向量索引 + 會話/圖庫持久層"]
        MCP["Tool Calling 與 MCP Client 層"]

        UI2 --> Proxy2
        UI2 --> Store
        UI2 --> MCP
        Proxy2 --> E1
        Proxy2 --> E2
        Proxy2 --> E3
        Proxy2 --> E4
        Proxy2 --> E5
        Orchestrator --> E1
        Orchestrator --> E2
        Orchestrator --> E3
        Orchestrator --> E4
        Orchestrator --> E5
        Store --> E4
        Store --> E3
    end
```

---

## 2. 深度健檢：現存核心缺口、安全風險與架構債 (Gap, Risk & Tech Debt Audit)

經全面檢視後端 `src-tauri/src/` 與前端 `src/`，現階段雖然已經具備三引擎並存與 RAG／生圖／WebSearch 的完整骨架，但在**安全性、上游能力對齊、日常主力體驗、資料持久化與程式碼維護性**上存在明顯瓶頸。

### 2.1 安全與穩定性紅線（需優先止血）

1. **裸 HTTP 引擎預設綁定 `0.0.0.0` 且未啟用認證（高風險）**：
   `GufoServerConfig::default`（`gufo_manager.rs:249`）預設將 `host` 設為 `0.0.0.0`，且啟動 `gufo` 時不傳遞金鑰驗證參數（設計上由 HTTPS 代理驗證）。當使用者啟用 `api_key` 時，區網內客戶端仍可直接連線裸 HTTP 埠 `12223` / `12225` / `12226` 繞過驗證。
2. **HTTPS 反向代理 HTTP/1.1 Keep-Alive 繞過漏洞（高風險）**：
   在 `https_proxy.rs:1620-1633`，非 `POST /v1/chat/completions` 的連線在處理完第一筆請求標頭後即進入 `tokio::io::copy_bidirectional` 裸透傳。同一條 Keep-Alive TLS 連線上的第二筆請求將**完全繞過 API Key 驗證、動態三引擎分流與 `/v1/models` 合併**；此外，`proxy_chat_completions` 在處理完畢直接 `shutdown()` TLS 連線卻未補上 `Connection: close`，可能造成連線池客戶端發生預期外 EOF。
3. **HTTPS 代理資源耗盡與憑證生命週期缺口（中風險）**：
   - `read_next_http_chunk`（`https_proxy.rs:992-996`）配置 `vec![0u8; chunk_size]` 前未設單塊上限，存在異常或惡意分塊導致 OOM 的風險；`read_crlf_line` 採逐 byte 讀取無緩衝。
   - `acceptor.accept` 缺乏 TLS Handshake 逾時，無最大並發連線數限制，亦無存取日誌或 Rate Limiting。
   - `is_authorized_bearer`（`https_proxy.rs:874-895`）採一般字串比對而非 Constant-time 比對；且金鑰於代理啟動時快照，執行中修改 `api_key` 無法即時生效。
   - `cert_contains_all_sans` 只檢查 SAN 是否齊備，未檢查憑證 `not_after` 是否過期。
4. **SSRF DNS Rebinding 與重導向漏檢（中風險）**：
   `web_search.rs:990-1029` 在發起請求前才做 `host_resolves_to_public_ips`，但 `reqwest` 實際連線會二次 DNS 解析（TOCTOU），且 `redirect::Policy::custom` 僅檢查重導向目標 URL 字串是否為公開格式（`is_safe_public_url`），未對重導向後的新網域重新驗證 DNS 解析結果。
5. **非同步執行緒阻塞與設定檔並發寫入競態（中風險）**：
   - `rag.rs::search`（`1508-1584`）在 Tokio async worker 內直接執行全量分詞、BM25 與 cosine similarity 運算；`add_files` / `add_folder` / `reindex_kb` 更在持有 `RwLock` 寫鎖時同步執行大檔 JSON 序列化與寫檔（未放入 `spawn_blocking`）。
   - `rag.rs::save_config` 與 `web_search.rs::save_config` 先寫入固定名稱的 `.json.tmp` 再取得寫鎖；`gufo_manager.rs` 則以非原子 `fs::write` 寫入設定檔。
   - `app_base_dir()` 預設寫入執行檔同目錄，若安裝於唯讀路徑（如 `C:\Program Files\`）將無法寫入設定、憑證與 RAG 資料。
6. **程序退出延遲與 Windows 主控台副作用（低／中風險）**：
   - `lib.rs:174-176` 在關閉程式時串行呼叫三引擎 `stop_all`，若三引擎皆等待 15 秒優雅停機，最長可能阻塞退出達 45 秒（應改為並行 `tokio::join!`）。
   - `tray.rs:89` 使用 `.unwrap()` 搭配 `Cargo.toml:42` 的 `panic = "abort"`；`process_control.rs:113-136` 送出 `CTRL_C_EVENT` 至接管的外部程序時，若該程序與其他程式共用終端主控台可能產生連帶中斷。

### 2.2 上游 `gufo-org/gufo` (v0.40–v0.42+) 生態對齊缺口

對照 `gufo-org/gufo` 最新能力，Gufo Studio 尚缺少多項關鍵整合：
1. **Embedding 副引擎 (`gufo serve embedding`) 缺席**：`rag.rs:77` 雖已預留 `embedding_endpoint: "http://127.0.0.1:12224/v1"`，但後端未建立第四座 Embedding Sidecar，導致 RAG 在無第三方伺服器的純本地環境無法開箱即用 `EmbeddingGemma 2` 等多模態／語意嵌入模型。
2. **語音副引擎 (`Qwen3-ASR` / `Qwen3-TTS`) 尚未接入**：Gufo `v0.42.0` 已大幅優化並行語音轉錄（STT）與語音合成（TTS）及聲音複製，目前 Studio 完全缺乏語音互動（麥克風輸入、對話朗讀）與 Audio Sidecar 管理。
3. **模型與擴充套件管理 CLI 缺席**：目前在 `ModelConfigView.tsx` 與 `RerankEngineConfigView.tsx` 僅能複製 `gufo model install ...` 指令請使用者自行開終端機執行，尚無圖形化介面對接 `gufo model list / install / remove`、`gufo extension list / install / update` 與 `gufo diagnose`。
4. **新模型家族、投機策略與硬體架構辨識待補齊**：
   - 未收錄上游已支援之 `DeepSeek V4.1 Flash`、`Qwen3.8 27B` 與實驗性影片生成 `MiniMax H3`。
   - `types.ts:11` 雖定義了 `dflash2`，且 `gufo_manager.rs:2305` 提示使用者在 v0.40+ 改用 DFlash2，但後端 `SpeculativeArg` 與前端參數選項皆未實作。
   - 頂欄寫死 `AMD Strix Halo (gfx1151)`（`Header.tsx:158`），尚未支援偵測 Strix Point (`gfx1150`) 或實際 ROCm 裝置型號。
5. **Agent 協定完整度不足**：許多開發者工具（如 Claude Code、Codex CLI、新版 OpenAI SDK）使用 Anthropic Messages API（`/v1/messages` + `x-api-key`）或 OpenAI Responses API（`/v1/responses`）；目前 `https_proxy.rs` 僅做透傳，未處理 `x-api-key` 認證與推論效能指標解析。

### 2.3 使用者日常工作流缺口

- **對話工作區 (`ChatView.tsx`)**：
  - `types.ts:227-233` 已定義 `ChatSession`，但完全未實作，所有對話關閉程式即歸零，無側欄歷史搜尋、重新命名、釘選或匯出（Markdown / JSON）。
  - 無 System Prompt 編輯器與角色預設範本（Prompt Library），無法編輯歷史訊息、重試生成（Regenerate）或建立分支。
  - `ReactMarkdown` 僅啟用 `remark-gfm`，缺乏程式碼區塊語法高亮與獨立複製按鈕、LaTeX 數學公式（KaTeX）與 Mermaid 圖表渲染；思考鏈區塊無法折疊，長推理時嚴重影響閱讀。
  - 輸入框無法直接拖放 `.txt`/`.md`/`.pdf`/程式碼作為單次對話附件，無 Context Window Token 消耗進度條，亦完全不支援 `tool_calls` 與 MCP 工具調用。
- **生圖工作區 (`ImageView.tsx`)**：
  - 生成結果以完整 Base64 存於 React 記憶體陣列，大量生圖會造成記憶體膨脹且重啟即失；缺少自動存檔資料夾、磁碟圖庫管理與單張刪除。
  - 另存 PNG 時未寫入 Prompt / Seed / Steps / CFG / LoRA 至 PNG `tEXt` / `iTXt` 中繼資料，也無法拖入舊圖一鍵還原參數；批次隨機 Seed 時未回報實際每張使用的 Seed。
  - 缺乏局部重繪（Inpainting Mask Canvas）、原圖／編修圖分割對比滑桿、風格預設庫與多任務生圖佇列。
- **知識庫 (`RagView.tsx` / `rag.rs`)**：
  - 僅支援純 UTF-8 文字與程式碼，完全不支援辦公文件（PDF、DOCX、XLSX、PPTX）與網頁 HTML 清洗。
  - 無倒排索引、無資料夾檔案變更監聽（Watcher）與 mtime/hash 增量更新，每次搜尋都需全量重新分詞計算。
- **系統與開發者工具**：
  - 缺乏即時系統記憶體（UMA / VRAM / RAM）與 GPU 負載監控（三引擎並存於 96–128 GiB 統一記憶體時極易發生過度配置）。
  - 缺乏自動化效能 Benchmark 工具（測試不同 Context 與投機模式之 Prefill/Decode 表現）、`gufo-cache` 磁碟快取空間檢視與清理、頂欄 Profile 一鍵熱切換、`LogsView` 搜尋／引擎篩選／匯出，以及淺色主題與多語系切換。

### 2.4 前後端程式碼品質與架構債

- **後端巨石檔案與複製貼上**：`gufo_manager.rs`（3,725 行）針對 Primary / Image / Rerank 重複撰寫了三套 `start_*` / `stop_*` / `get_*_status` / `sync_existing_*` 狀態機；`GufoServerConfig` 仍殘留 5 個已不再傳給 CLI 的廢棄欄位（`mtp_policy`、`prompt_lookup`、`draft_tokens`、`mtp_draft_vocab`、`prefill_chunk`）。
- **前端單體元件與狀態耦合**：前 5 大元件（`ModelConfigView` 1,737 行、`RagView` 1,401 行、`ConfigView` 1,364 行、`ImageView` 1,300 行、`ChatView` 1,207 行）佔全前端 80% 體積；單一 `styles.css` 達 2,266 行且與大量寫死深色色碼的 inline style 混用；`App.tsx` 需向下傳遞 16–23 個 Props 且切換分頁會直接卸載未儲存表單。
- **基礎工程缺失**：全前端存在 15 處原生 `window.alert()` / `confirm()`、無 React `ErrorBoundary`、無任何前端測試框架（Vitest）與 Linter（ESLint）、重複定義多個 Helper（如 `isManagedModelId`、`quoteArg`、`resolveSpeculativeLabel` 重複 3 次）、遺留死檔（`src/App.css`、`src/assets/react.svg`），以及嚴重缺乏鍵盤導覽與 ARIA 無障礙屬性（A11y）。

---

## 3. 六大建議擴展方向 (Strategic Expansion Pillars)

### 方向一：安全加固、代理升級與架構底盤重構
**目標**：消除區網裸奔與 Keep-Alive 繞過風險，將前後端巨石檔案模組化，建立自動化測試與品質防線。
- **安全加固**：
  - 啟用 `api_key` 且 `host` 為 `0.0.0.0` 時，強制將底層 `gufo` HTTP 引擎改綁 `127.0.0.1`（或對外明確警告僅保留 HTTPS `12443` 對外暴露），杜絕裸 HTTP 繞過驗證。
  - 將 `https_proxy.rs` 升級為 `hyper`（HTTP/1.1 + HTTP/2）實作：完整支援 Keep-Alive 多請求逐一路由與 Auth 檢查、Constant-time API Key 比對、動態熱更新金鑰（`Arc<RwLock<Option<String>>>`）、TLS Handshake 逾時、最大請求/分塊上限、統一 CORS 與憑證到期自動續簽。
  - `web_search.rs` 改用共享 `reqwest::Client` 連線池，並實作自訂 `DnsResolver` 確保連線 IP 與 SSRF 驗證 IP 一致（防禦 DNS Rebinding）與重導向逐跳檢查。
  - 支援安裝路徑唯讀時自動回退至 `%LOCALAPPDATA%\GufoStudio`（同時保留可攜模式優先偵測）。
- **前後端解耦與工程化**：
  - 後端將 `EngineRole` 抽象為共用 `ManagedEngine` 結構，消除 `gufo_manager.rs` 三套重複程式碼；清理 5 個廢棄欄位並提供向下相容反序列化；退出時並行停止所有引擎。
  - 前端導入 `zustand`（統一管理配置、三引擎狀態、工作區狀態）與統一 `Toast` / `ConfirmDialog` 元件（全面取代 `alert`/`confirm`）、加上 `ErrorBoundary`、清理死檔與重複工具函式、導入 `ESLint` + `Vitest` + React Testing Library。

### 方向二：補齊 Gufo v0.40–v0.42+ 全模態引擎與模型管理生態
**目標**：讓 Gufo Studio 從「LLM + Image + Rerank 三引擎外殼」升級為完整駕馭 `gufo-org/gufo` 單一二進位所有能力的控制中心。
- **新增 Embedding Sidecar（預設 Port `12224`）**：對接 `gufo serve embedding`（支援 `EmbeddingGemma 2` 等模型），使 RAG 向量索引無須依賴外部服務即可開箱即用，並由 HTTPS 代理 `/v1/embeddings` 統一分流與合併進 `/v1/models`。
- **新增 Audio Sidecar（預設 Port `12227`）**：對接 `Qwen3-ASR` 與 `Qwen3-TTS`（支援 `/v1/audio/transcriptions`、`/v1/audio/speech`），於對話頁增加麥克風語音輸入、回覆朗讀（TTS）與簡易語音工作室分頁。
- **內建 Model & Extension Hub**：在配置頁（或獨立「模型庫」抽屜）包裝 `gufo model list / install / remove`、`gufo extension list / install / update` 與 `gufo diagnose`，即時串流顯示下載進度與磁碟佔用，免除使用者開啟命令列的操作斷點。
- **補齊最新模型與快捷控制**：納入 `DeepSeek V4.1 Flash`、`Qwen3.8 27B`、`DFlash2` 投機解碼選項與 AMD `gfx1150` / `gfx1151` 自動偵測；於 `Header.tsx` 增加「快速切換 Model Profile 並重啟」下拉選單，並擴充 `tray.rs` 顯示副引擎狀態與一鍵全停／重啟。

### 方向三：對話工作區升級為日常主力 AI 工作台 (Chat Workbench 2.0)
**目標**：徹底解決單輪記憶體對話的限制，打造媲美現代桌面 AI 用戶端的對話與知識生產力工具。
- **SQLite 多會話持久化**：啟用並擴充 `ChatSession` 結構，將所有歷史對話、附件摘要與效能指標儲存於本地 SQLite；提供左側可收合會話列表（搜尋、置頂、重新命名、刪除、Markdown/JSON 匯出）。
- **System Prompt 與 Prompt Library**：支援全域預設、單會話自訂 System Prompt 及常用角色範本（程式審查、翻譯、寫作助手等）。
- **對話控制與富文本渲染**：
  - 支援訊息編輯、單則刪除、從任意節點「重新生成 (Regenerate)」與版本切換。
  - 升級 Markdown 管線：程式碼區塊語法高亮 + 語言標籤 + 一鍵複製、`remark-math` + `rehype-katex` 數學公式渲染、`mermaid` 流程圖／時序圖即時預覽、**可折疊且顯示思考秒數的思考鏈區塊**。
  - 輸入框自動增高、支援拖放文件（`.txt`/`.md`/`.pdf`/程式碼）作為臨時上下文附件、顯示**即時估算 Context Token 使用率進度條**。
- **Agentic Tool Calling & MCP 整合**：擴充 SSE 解析器支援 `tool_calls`，內建輕量 Tool Calling 迴圈（將現有 WebSearch 與 RAG 升級為模型自主決策呼叫的 Tools），並預留連接本機 MCP（Model Context Protocol）Server 的擴充介面。

### 方向四：企業級本地知識庫 (RAG 2.0) 與智慧檢索
**目標**：解決大知識庫效能瓶頸與純文字格式限制，實現高精度、低延遲的本地知識檢索。
- **多格式文件解析與智慧切塊**：整合純 Rust 解析器支援 **PDF、DOCX、XLSX/CSV、PPTX、HTML** 正文擷取；針對 Markdown 標題與程式碼函式邊界進行結構感知切塊（保留所屬標題/檔案路徑脈絡）。
- **SQLite + FTS5 + 向量索引引擎**：取代全量 JSON 讀寫；建立持久化倒排索引與二進位向量儲存，檢索與索引建置一律透過 `tokio::task::spawn_blocking` 執行，支援毫秒級混合檢索。
- **增量同步與資料夾監看 (Folder Watch)**：紀錄檔案 `mtime` 與 SHA-256 雜湊，僅對異動檔案重新切塊與計算向量，支援單一資料夾自動背景同步（`notify` crate）。
- **WebSearch 進階強化**：加入搜尋結果與網頁正文短期 TTL 快取、於 `web_search` 支援可選的「LLM 查詢改寫 (Query Rewriting)」（針對長問句精煉搜尋關鍵詞），並提供網域白名單／黑名單過濾。

### 方向五：生圖工作台進階化 (Image Studio Pro)
**目標**：將暫存記憶體式的生圖測試頁，轉化為可長期累積作品與精準迭代的本地 AI 繪圖工作室。
- **磁碟持久化畫廊與自動存檔**：生成圖片自動儲存至可設定的輸出目錄，搭配縮圖快取與 SQLite/JSON 索引；支援單張刪除、星號收藏、依 Prompt/模型/Seed 篩選歷史作品。
- **PNG Metadata (`tEXt` / `iTXt`) 雙向互通**：匯出圖片時將 Prompt、Negative Prompt、Seed、Steps、CFG、模型與 LoRA 寫入 PNG Chunk；拖入任何 Studio 生成的 PNG 即可「一鍵還原所有參數 (PNG Info)」。
- **專業編修與工作流增強**：
  - 於參考圖預覽區加入**塗抹遮罩畫筆 (Mask Canvas)** 與橡皮擦，支援局部重繪（Inpainting）體驗。
  - 在編修結果與原始參考圖之間提供**左右分割對比滑桿 (Before/After Slider)**。
  - 新增 Prompt 風格預設庫、Seed 隨機骰子與鎖定鈕、Batch 生成個別 Seed 紀錄，以及**背景生成任務佇列**（支援一次排入多組 Prompt 依序生圖）。

### 方向六：硬體可觀測性、Benchmark 與外部 Agent 開發者體驗
**目標**：充分發揮 AMD Strix Halo 大統一記憶體優勢，並成為 VS Code Copilot / Claude Code / Continue / Open WebUI 等外部工具的最佳本地閘道。
- **硬體與資源監控面板**：顯示系統實體記憶體、UMA VRAM 已配置/可用量、GPU 使用率與溫度、以及三座 Gufo 引擎各自 PID 的記憶體佔用，避免多引擎並行時發生 OOM Swap；同時提供 `gufo-cache` 磁碟快取大小統計與一鍵清理。
- **自動化 Benchmark 與診斷工具**：內建可重複執行的基準測試（固定 Prompt / 1K–128K Context 梯度 / MTP 開關對照），產出 Prefill/Decode/TTFT/Cache 命中率比較表並支援匯出 Markdown/JSON 報告，方便驗證驅動或 Gufo 版本升級成效。
- **多協定相容與生態無縫對接**：
  - HTTPS 代理擴充支援 `x-api-key` 標頭與 `/v1/messages`（Anthropic Messages API）、`/v1/responses`（OpenAI Responses API）之請求紀錄與效能指標追蹤（使 Claude Code 等外部 Agent 亦能完整顯示於 `LogsView` 與頂欄指標）。
  - 「API 指南」子分頁新增 OpenAI TS/Python SDK、Claude Code、Continue.dev、Open WebUI 一鍵複製設定片段，以及「端點連通測試」按鈕。
- **可觀測性與個人化體驗**：`LogsView` 增加關鍵字搜尋、引擎來源標籤（Primary/Image/Rerank/Proxy）、日誌等級篩選與匯出 `.log` / 指標 `.csv`；新增深淺色主題切換、繁體中文／英文 i18n 架構，並全面補齊 ARIA 屬性與鍵盤快捷鍵（`Ctrl+K` 快速切換、Esc 關閉彈窗）。

---

## 4. 分階段實施路線圖 (Phased Implementation Roadmap)

### Phase 0：安全止血、工程底盤與架構重整（預計 1 – 2 週）
- **核心目標**：修補安全漏洞與資料競態，拆解前後端巨石結構，建立測試與 Lint 護欄。
- **工作項目**：
  1. **後端安全修補**：
     - 啟用 `api_key` 時自動對裸 HTTP 端點提供強制 `127.0.0.1` 安全鎖定選項與明確警示；補上 `https_proxy.rs` 單塊大小上限、TLS Handshake 逾時與 `Connection: close`。
     - 將 `https_proxy.rs` 的 Keep-Alive 透傳改為逐請求解析（或評估引入 `hyper` + `hyper-util`），確保第 2 筆請求仍經由 Auth 與路由分流；支援 `api_key` 熱更新與 Constant-time 比對；檢查憑證到期時間。
     - 修復 `web_search.rs` 重導向 DNS 驗證與共用 `reqwest::Client`；修正 `rag.rs` 與 `gufo_manager.rs` 原子寫檔競態與退出並行 `stop_all`。
  2. **後端重構**：將 `gufo_manager.rs` 內三套引擎生命週期抽出共用 `EngineInstance` 狀態機；移除 5 個廢棄 CLI 欄位；加入 `app_base_dir()` 唯讀目錄回退機制。
  3. **前端底盤重整**：
     - 導入 `zustand` store 拆分 `App.tsx` props；新增 `Toast`、`ConfirmDialog` 取代 15 處 `alert`/`confirm`；加上 `ErrorBoundary`。
     - 將 `ModelConfigView`、`ConfigView`、`RagView`、`ImageView`、`ChatView` 拆分為「容器 + 子面板 + Hook」模組；抽出共用 `src/utils/cliPreview.ts`、`src/utils/speculative.ts`；移除 `App.css`、`react.svg`；CSS 抽出模組並消除固定色碼。
     - 建置 `ESLint` + `Vitest` 測試環境。
- **完成定義 (DoD)**：`cargo test` 新增 Keep-Alive 多請求、API Key 熱更新與原子寫檔測試且全數通過；`npm run lint`、`npm run test` 與 `npm run build` 全數通過。

### Phase 1：Gufo 生態補齊與開箱即用本地檢索（預計 2 週）
- **核心目標**：對齊 `gufo-org/gufo` `v0.40–v0.42+` 新能力，補上 Embedding Sidecar 與圖形化模型管理。
- **工作項目**：
  1. 新增第四座 **Embedding Sidecar (`12224`)**：實作 `gufo serve embedding` 生命週期、Config Sub-Tab、Header 徽章與 HTTPS 代理 `/v1/embeddings` 分流及 `/v1/models` 合併；RAG 設定頁提供一鍵套用本地 Embedding（`EmbeddingGemma 2` 等）。
  2. 新增 **Model & Extension Hub**：實作 `gufo model list / install / remove`、`gufo extension list / install / update` 與 `gufo diagnose` 後端非同步執行與 stdout 進度事件串流，前端提供視覺化模型清單與一鍵安裝卡片。
  3. 補齊模型家族與控制項：支援 `DeepSeek V4.1 Flash`、`Qwen3.8 27B`、`DFlash2` 投機模式；`inspect_gufo_binary` 識別 `gfx1150` / `gfx1151`；頂欄增加 Profile 一鍵切換重啟按鈕；系統匣補齊各引擎狀態顯示。
- **完成定義 (DoD)**：無須手動開終端機即可在 Studio 內完成模型安裝、啟用 Embedding + Rerank + LLM 四引擎協同檢索並通過端對端驗證。

### Phase 2：Chat Workbench 2.0 與 RAG 2.0 升級（預計 2 – 3 週）
- **核心目標**：將對話與知識庫升級為可長期累積與高精準檢索的日常主力工作台。
- **工作項目**：
  1. **Chat 2.0**：建立 SQLite 儲存層（`rusqlite`）持久化 `ChatSession`；實作左側對話管理列（搜尋、重新命名、釘選、匯出 Markdown/JSON）；新增 System Prompt 設定與範本庫；實作訊息編輯、重新生成、思考鏈折疊計時、Code Block 高亮與複製、`KaTeX` 數學與 `Mermaid` 圖表、檔案拖放附件、Context Token 用量條。
  2. **RAG 2.0**：將儲存遷移至 SQLite + FTS5 + 二進位向量索引，所有檢索與建索引移入 `spawn_blocking`；整合 PDF/DOCX/XLSX/PPTX 文件解析與結構感知切塊；實作 mtime/SHA-256 增量同步與資料夾變更自動監聽；WebSearch 加入 TTL 快取與可選 LLM Query Rewriting。
- **完成定義 (DoD)**：重啟程式對話歷史完整保留；匯入 100 頁以上 PDF 並進行混合 RAG 查詢耗時穩定低於 200ms 且不阻塞 UI；所有前端互動具對應單元測試。

### Phase 3：Image Studio Pro 與語音互動（預計 2 週）
- **核心目標**：完善多模態創作體驗，導入磁碟圖庫、PNG Metadata、遮罩編修與語音能力。
- **工作項目**：
  1. **Image Studio Pro**：實作生成圖自動存檔至輸出目錄與磁碟圖庫分頁（支援單刪、收藏、篩選與縮圖懶載）；實作 PNG `tEXt`/`iTXt` 中繼資料寫入及拖入圖片還原參數；新增前端 Mask Canvas 塗抹遮罩、Before/After 對比滑桿、風格預設與多 Prompt 生圖佇列；批次生成記錄每張實際 Seed。
  2. **Audio Sidecar (`12227`) 整合**：接入 `gufo serve` 語音引擎（`Qwen3-ASR` / `Qwen3-TTS`），HTTPS 代理分流 `/v1/audio/*`；對話頁加入麥克風語音輸入按鈕與 AI 回覆朗讀播放控制。
- **完成定義 (DoD)**：大量連續生圖記憶體佔用平穩、PNG 另存拖回可完整還原參數、語音轉文字與文字轉語音可透過本地代理穩定運作。

### Phase 4：硬體遙測、Agent 閘道、Benchmark 與體驗打磨（預計 2 週）
- **核心目標**：打造頂級本地 AI 開發者閘道與個人化介面細節。
- **工作項目**：
  1. **硬體與快取監控**：實作 Windows PDH / ROCm / WMI 系統與顯存（UMA）即時採樣，於頂欄或儀表板顯示記憶體餘裕與各引擎進程佔用；新增 `gufo-cache` 容量統計與一鍵清理。
  2. **自動化 Benchmark 模組**：提供一鍵多 Context／多模型基準測試與結果匯出對比。
  3. **Agent 生態對接**：代理支援 `x-api-key`、`/v1/messages` 與 `/v1/responses` 的 `RequestTracker` 效能指標擷取；API 指南加入 Claude Code / Continue / Open WebUI 設定產生器與一鍵測試按鈕。
  4. **可觀測性與個人化**：`LogsView` 新增搜尋、引擎來源篩選、等級過濾與匯出；實作深／淺色主題、繁體中文／英文 i18n 與全面 ARIA / 鍵盤無障礙優化。
- **完成定義 (DoD)**：Claude Code / 外部 SDK 呼叫 `/v1/messages` 可即時於 Logs 與 Header 呈現速度與快取指標；A11y 鍵盤操作與深淺色主題檢查無遺漏。

---

## 5. 優先級評估矩陣 (Priority & Impact/Effort Matrix)

| 項目 | 優先級 | 使用者價值 | 實作複雜度 | 風險等級 | 目標階段 |
|---|---|---|---|---|---|
| 修復裸 HTTP `0.0.0.0` 認證盲點與 Proxy Keep-Alive 繞過 | **P0** | 極高（安全性） | 中 | 高（現存漏洞） | Phase 0 |
| 後端三引擎抽象、原子寫檔與唯讀目錄回退 | **P0** | 高（穩定性） | 中 | 中 | Phase 0 |
| 前端 Zustand + Toast/Modal + 元件拆分 + Vitest/ESLint | **P0** | 高（可維護性） | 中高 | 低 | Phase 0 |
| Embedding Sidecar (`12224`) 全本地向量 RAG | **P1** | 極高 | 低中 | 低 | Phase 1 |
| `gufo model` / `extension` 圖形化管理與進度條 | **P1** | 極高 | 中 | 中 | Phase 1 |
| Chat 2.0（SQLite 持久會話、Code/KaTeX/Mermaid、折疊思考） | **P1** | 極高 | 中 | 低 | Phase 2 |
| RAG 2.0（PDF/Office 解析、SQLite+FTS5、`spawn_blocking`） | **P1** | 高 | 中高 | 中 | Phase 2 |
| Image Pro（磁碟圖庫、PNG Metadata 讀寫、對比滑桿） | **P2** | 高 | 中 | 低 | Phase 3 |
| Tool Calling 與 MCP Client 整合（含代理式檢索） | **P2** | 高 | 高 | 中 | Phase 2–3 |
| 硬體 UMA/VRAM 監控與 `gufo-cache` 管理 | **P2** | 高 | 中 | 中（Windows API 相容） | Phase 4 |
| Audio Sidecar (`Qwen3-ASR` / `TTS`) 語音對話 | **P2** | 中高 | 中 | 中（依賴 Gufo CLI 規格） | Phase 3 |
| Anthropic `/v1/messages` & Responses API 指標與金鑰相容 | **P2** | 高（開發者） | 中 | 低 | Phase 4 |
| Image Inpainting Mask Canvas 與生成佇列 | **P3** | 中高 | 中高 | 低 | Phase 3 |
| 自動化 Benchmark 與深淺主題 / i18n / A11y | **P3** | 中 | 中 | 低 | Phase 4 |

---

## 6. 建議立即啟動的切入點 (Recommended Next Steps)

若準備進入下一階段開發，建議從以下三個高投資報酬率切入點擇一啟動：

1. **路線 A｜穩健優先：立即執行 Phase 0（安全止血與架構底盤重構）**  
   優先解決 `https_proxy.rs` Keep-Alive 路由繞過與裸 HTTP 認證缺口，並導入 `zustand` + `Toast` + `Vitest`，為後續大功能擴充掃除技術債。
2. **路線 B｜RAG 體驗立竿見影：先行補齊 Embedding Sidecar (`12224`) + PDF 解析**  
   目前 `rag.rs` 已預留 `12224` 端點且 `RerankEngineConfigView` 已是現成範本，擴充 Embedding Sidecar 成本最低，能立刻實現「LLM + Embedding + Rerank」全離線混合檢索閉環。
3. **路線 C｜日常使用體感優先：先行推進 Chat Workbench 2.0（會話持久化 + 渲染升級）**  
   將已定義卻閒置的 `ChatSession` 串接至持久化儲存，加上可折疊思考鏈、程式碼高亮複製與系統提示詞範本，能立即讓每日對話工作體驗大幅躍升。

---

## 7. 實施進度 (Progress Log)

| 階段 / 工作項目 | 狀態 | 對應 Commit | 備註 |
|---|---|---|---|
| **Phase 0：安全止血、工程底盤與架構重整** | ✅ 已完成 | `fdf6d3b`<br>`52549f7` | 完成 HTTPS 代理 Keep-Alive 加固、裸 HTTP Loopback 鎖定、SSRF 與原子寫檔防護；後端 `EngineRole`/`EngineSlot` 抽象、前端 Zustand Store、Toast/Confirm、元件拆分與 ESLint + Vitest 建置。 |
| **Phase 1 — 項目 1：Embedding Sidecar (`12224`)** | ✅ 已完成 | `2c20553` | 實作 `gufo serve embedding` 生命週期管理（含 `--default-prompt-name` 與 `--npu`）、四方 Port 互斥檢查、HTTPS 代理 `/v1/embeddings` 分流與 `/v1/models` 合併、Header 徽章、API 指南範例及 RAG 一鍵套用。 |
| **Phase 1 — 項目 2：Model & Extension Hub** | ✅ 已完成 | `987f532` | 新增後端 `model_hub.rs` 與即時串流任務管理、前端 `ModelHubView`（模型清單安裝/驗證/更新/移除、擴充套件管理、`gufo diagnose` 硬體診斷），並於 Embedding / Rerank 設定頁提供快速導向按鈕。 |
| **Phase 1 — 項目 3：新模型家族、DFlash2、硬體偵測與快捷控制** | ✅ 已完成 | `5070cad` | Phase 1 全部完成：支援 `DeepSeek V4/V4.1 Flash`、`Qwen3.8-27B` 與 `DFlash2`（含託管元件與 `--dflash-model`）；透過 `gufo diagnose --json --section gpu` 自動識別 `gfx1150`/`gfx1151` 並動態顯示於頂欄；實作頂欄 Model Profile 快速切換重啟下拉選單與系統匣四引擎狀態／「停止全部引擎」。 |
| **Phase 2 — 項目 1：Chat Workbench 2.0** | ✅ 已完成 | `ca6e96d` | 建立後端 `chat_store.rs`（`rusqlite` SQLite + WAL 持久化與 Markdown/JSON 匯出）；前端新增可搜尋／釘選／改名／刪除的對話側邊欄、System Prompt 與範本庫、訊息編輯與重新生成、可折疊計時思考鏈、Code 高亮與複製、KaTeX 數學公式、Mermaid 圖表、拖放純文字／程式碼附件及 Context Token 用量條。 |
| **Phase 2 — 項目 2：RAG 2.0 與 WebSearch 2.0** | ✅ 已完成 | `8a79489` | Phase 2 全部完成：整合純 Rust 多格式解析（PDF / DOCX / XLSX / PPTX / HTML）與結構感知切塊；建立 SQLite + FTS5 + 二進位向量 BLOB 索引（`spawn_blocking` 執行、舊版 JSON 自動遷移、`mtime`/SHA-256 增量同步與 `notify` 資料夾自動監看）；WebSearch 新增搜尋／網頁正文 TTL 快取、網域白／黑名單過濾與可選本地 LLM 查詢改寫。 |
| **Phase 3 — 項目 1：Image Studio Pro** | ✅ 已完成 | `a4db99a` | 建立純 Rust PNG `iTXt`/`tEXt` Metadata 雙向讀寫與 SQLite WAL 磁碟圖庫（可設定輸出目錄、自動存檔、JPEG 縮圖懶載入、收藏／模型／Prompt／Seed 篩選、PNG 參數還原）；前端實作 Inpainting 遮罩畫布 (`/v1/images/edits` `mask`)、前後對比滑桿、風格預設、Seed 骰子／鎖定與多 Prompt 生成佇列。 |
| **Phase 3 — 項目 2：Audio Sidecar 整合與語音工作台** | ✅ 已完成 | `0e56550` | Phase 3 全部完成：整合雙語音副引擎 `gufo serve asr` (`12227`, Qwen3-ASR) 與 `gufo serve tts` (`12228`, Qwen3-TTS)、六方 Port 互斥檢查、HTTPS 代理 `/v1/audio/*` 分流與 `/v1/models` 六引擎合併、系統匣狀態、CSP `media-src` 支援；前端新增 `AudioEngineConfigView`、`AudioView`（麥克風錄音 16kHz PCM WAV 轉換、音訊檔拖放轉錄、聲線合成與下載）及對話頁麥克風語音輸入／AI 回覆朗讀切換。 |
| **Phase 4 — 項目 1：硬體／顯存遙測、快取管理與 Agent 閘道對接** | ✅ 已完成 | `b73d512` | 新增 Windows 原生 `hardware_monitor.rs`（系統 RAM、PDH GPU 專用/共享顯存與使用率、`gufo diagnose` UMA 規格及 6 引擎 PID 記憶體佔用）與 `gufo-cache` 容量統計／安全清理；HTTPS 代理新增 `x-api-key`、Anthropic `/v1/messages` 與 OpenAI `/v1/responses` 的 `RequestTracker` TTFT／快取／Token 統計追蹤；前端新增頂欄資源徽章、`HardwarePanel`、一鍵端點測試及 Claude Code / Continue / Open WebUI / Responses API 設定產生器。 |
| **Phase 4 — 項目 2：Benchmark、日誌觀測篩選、主題、i18n 與 A11y** | ✅ 已完成 | `7ec0f1c` | **Phase 0–4 全數完成**：新增 `BenchmarkPanel`（1K/4K/16K/32K 多梯度 Context 與 Cold/Warm KV Cache 重試、歷史紀錄並排比較、Markdown/JSON 匯出）；`LogsView` 新增子分頁、關鍵字／8 類來源／等級篩選、`.log` 與 RFC 4180 UTF-8 BOM 效能 `.csv` 匯出；新增 `dark`/`light`/`system` 主題切換、`zh-TW`/`en` 型別安全 i18n（`src/utils/i18n.ts`）、`Ctrl+K` 命令面板（`CommandPaletteModal`）、`Alt+1..6` 分頁快捷鍵、skip-to-content 與 `:focus-visible` ARIA 無障礙優化。 |
