# 引擎架構與模型設定指南

## 七座引擎與預設埠號對照

Gufo Studio 以單一桌面程式管理 `gufo.exe` 的多個引擎角色，各引擎使用獨立的本機 HTTP 埠號，可同時並存執行；外部或區域網路連線一律經由內建 HTTPS 反向代理（預設 `12443`）依路徑自動分流。

| 引擎角色 | 預設埠號 | 啟動子指令 (`gufo serve`) | 主要用途 |
|---|---|---|---|
| Primary（對話引擎） | `12223` | （無，直接執行） | LLM 對話、推理、多模態視覺、Agent 工具呼叫 |
| Embedding（嵌入引擎） | `12224` | `embedding` | 將文字轉為向量，供 RAG 混合檢索使用 |
| Image（生圖引擎） | `12225` | `image` | 文生圖、多參考圖編輯、A1111 相容 API |
| Rerank（重排引擎） | `12226` | `rerank` | RAG 兩階段檢索語意精排（Reranker） |
| ASR（語音辨識） | `12227` | `asr` | 語音轉文字（Whisper 相容端點） |
| TTS（語音合成） | `12228` | `tts` | 文字轉語音（`wav` / `mp3`） |
| Music（音樂引擎） | `12229` | `audio-generation` | YuE2 非同步音樂與 ABC 樂譜生成 |
| HTTPS 反向代理 | `12443` | 內建 TLS 代理 | 統一入口、API Key 驗證與路徑分流 |

所有引擎的 HTTP 埠號固定只綁定 `127.0.0.1`（`ENGINE_HTTP_HOST`），不會直接暴露給區域網路。

## 模型來源與搜尋順序

Gufo Studio 支援兩種模型來源，可在設定頁自由搭配：

1. **官方模型（Model Hub）**：在「配置 → 模型庫」下載，設定頁填入模型 ID（例如 `qwen3-asr`、`qwen3-reranker-0.6b`、`embeddinggemma-2`、`qwen-image-2.1-turbo`、`yue2-3b`）即可使用。檔案存放在「模型庫位置」（`model_store_dir`），執行 `gufo` 指令時會透過環境變數 `GUFO_MODELS_DIR` 傳遞。
2. **自行下載的模型（Local Models）**：放在「配置 → 伺服器與網路」設定的「模型根目錄」（`models_root`，預設 `D:\Models`）或執行檔旁的 `models`。

當生圖、重排、嵌入、語音或音樂引擎填寫官方模型 ID 但尚未安裝時，會自動改用模型根目錄中的同款模型。自動偵測的搜尋順序如下：

1. 模型根目錄本身（例如 `D:\Models`）
2. 根目錄下的子資料夾：`GGUF`、`Diffusers`、`Safetensors`、`Embedding`、`Reranker`、`GGUF\gufo-models`
3. 執行檔旁的 `models` 資料夾

## 主要對話模型家族與特性

以下整理目前 Gufo Studio 內建的主要對話模型家族與常見設定重點：

- **Qwen3.8-Flash-Next**：主力混合推論模型，預設從 `models\Qwen3.8-Flash-Next-GGUF` 載入。支援 MTP 投機解碼（`--speculative mtp`）、視覺側車（`--mmproj mmproj-BF16.gguf`）與 128K / 256K 原生上下文；當 `--context` 超過 `262144`（例如 `409600`）時會自動附加 `--enable-yarn`。
- **Inkling-2-Mini**：Thinking Machines 26B MoE（Gufo `v0.37.0+` 原生 `inkling2`），官方模型 ID `inkling-2-mini`。原生最高 **1M（1,048,576）** 上下文按需映射（`--context 0` 表示原生上限，無需 `--enable-yarn`）。支援 `--reasoning-effort`（`minimal`～`max`）、`--reasoning-budget`、`--preserve-thinking`。注意 `v0.40.0+` 已移除 DSpark 草稿模型，仍選 `dspark` 時會自動改為自迴歸（AR）模式啟動。
- **Qwen4-35B-A3B**：35B MoE（每 token 活躍 3B / 256 專家選 8，Gufo `v0.40.0+` 原生 `qwen4_35b_a3b`），官方模型 ID `qwen4-35b-a3b-q4`。權重內建 MTP head，啟用 `--speculative mtp` 無需額外 `--mtp-model`；支援原生 256K / 1M 上下文與推理深度分級（`low` / `high` / `xhigh` / `off`）。
- **DeepSeek-V4 / V4.1 Flash**：Gufo `v0.40.0+` 原生支援（官方模型 ID `deepseek41` / `deepseek41-q2`），MIT 授權，支援 DSpark 投機解碼。
- **Qwen3.8-27B**：稠密主力模型，支援 DFlash2 投機解碼與視覺輸入。
- **NemoChonk-Nano-95B-A7B**：95B MoE（每 token 活躍 7B，Gufo `v0.44.0+` 原生 `nemochonk_nano`），官方模型 ID `nemochonk-nano-95b-a7b-q4`（約 54 GB，含 MTP 與視覺投影器）。記憶體不足 64 GB 時，Gufo 會自動保留稠密權重並從 SSD 串流路由專家（也可透過額外參數加上 `--stream-experts`）。

## 推論參數、按需喚醒與閒置卸載

### 進階推論參數（`gufo serve`）

- `--speculative`：投機解碼策略，可選 `mtp`、`dspark`、`dflash2` 或 `off`。
- `--temperature`：預設採樣溫度（`0` 表示貪婪解碼，適合程式與工具呼叫；較高數值適合創意寫作）。
- `--think`、`--reasoning-effort`、`--reasoning-budget`、`--preserve-thinking`：控制思考鏈開關、推理深度、思考 token 上限與跨輪保留。
- `--max-tokens`：預設生成上限；數值設為 `0` 表示不傳該參數、交給 Gufo 預設值。
- `--cache-disk <DIR>` 與 `--cache-disk-bytes`：磁碟 Prompt 快取，預設指向執行檔旁的 `gufo-cache`，加速長對話與重複前綴的 Prefill。

### 按需喚醒與閒置自動卸載

- **按需喚醒（`sidecar_on_demand_wake`）**：呼叫生圖、語音、音樂、嵌入或重排引擎時，若該引擎尚未啟動，Gufo Studio 可自動喚醒並等待就緒後再轉送請求。只有在引擎狀態為 `Running` 時代理才會發布對應路由，確保請求能正確等待啟動。
- **閒置自動卸載**：後端一律使用 `role_in_flight` 統計進行中請求（包含工作台直連引擎與經由 HTTPS 代理的請求），不會在生成途中誤判閒置而卸載模型，幫助在有限記憶體下妥善釋放多引擎佔用的空間。
