# 🦉 Gufo Studio

**Gufo Studio** 是專為高效能本地推論引擎官方版 [gufo-org/gufo](https://github.com/gufo-org/gufo)（`v0.35.0+` / `v0.37.0+` / `v0.40.0+`，針對 AMD Strix Halo / Ryzen AI MAX+ 395 / `gfx1151` 架構優化）打造的原生圖形介面包裝器（Desktop Wrapper）。

本專案提供輕量直覺的系統匣常駐圖示（System Tray）與現代化對話介面（Chat UI），以本機 HTTP (`12223`) 與內建 HTTPS (`12443`) 雙協定提供 OpenAI 相容 API 服務，設定 API Key 後即可由區域網路透過 HTTPS 連線，讓使用者無需繁瑣的命令列即可享受極速本地與區域網路推論。

---

## ✨ 核心特色

1. **系統匣常駐 (System Tray Icon)**：
   - 支援常駐於 Windows 工作列通知區。
   - 點擊托盤圖示可快速切換主視窗顯示 / 隱藏。
   - 提供右鍵選單快速啟動、停止推論引擎或優雅退出（自動釋放 GPU 顯存）。
   - 關閉主視窗時自動縮小至托盤，伺服器不中斷。

2. **極速對話介面 (Chat Interface)**：
   - 本機直連 OpenAI-compatible API (`http://127.0.0.1:12223/v1`)。
   - 支援 SSE 串流逐字輸出（Streaming Response），以 requestAnimationFrame 節流重繪。
   - 回覆完成後顯示**伺服器量測**的解碼速率、Prefill 速率、TTFT、輸入/輸出 tokens、快取命中與投機解碼（MTP / DSpark）接受率；串流中顯示的 `≈ tok/s` 為前端以 SSE chunk 數估算的近似值。
   - 思考鏈開關支援以 `chat_template_kwargs.enable_thinking` 及 `reasoning_effort`（適用 Inkling 2 Mini 等支援推理深度分級的模型）逐請求控制。
   - 歡迎訊息與錯誤提示不會送入模型對話歷史；先前回覆的 `reasoning_content` 會一併回傳。
   - 支援 Markdown 語法渲染、代碼語法高亮與一鍵複製。
   - 多模態視覺支援（Vision / mmproj）：可貼上截圖或上傳圖片。

3. **多模型家族與官方原生支援**：
   - **Qwen3.8-Flash-Next-GGUF**（預設對接 `D:\Models\GGUF\Qwen3.8-Flash-Next-GGUF`）：
     - MTP 投機解碼加速（`--speculative mtp --mtp-model ...`，官方已內建動態草稿長度控制與最長 64-token Prompt Lookup）
     - 128K / 256K 原生與 400K YaRN 超長上下文（`--context 131072`，超過 262,144 時自動附加 `--enable-yarn`）
     - 雙路並發與按需映射 KV（`--sessions 2`）
     - 視覺側車側載（`--mmproj mmproj-BF16.gguf`）
     - 零採樣貪婪解碼（`--temperature 0 --think off`）
   - **Inkling 2 Mini**（官方 `gufo-org/gufo` `v0.37.0+` 原生內建 `inkling2` 引擎）：
     - 原生支援最高 **1M (1,048,576)** 上下文視窗（按需映射，`--context 0` 表原生上限，無須 `--enable-yarn`）
     - 官方於 `v0.40.0` 起已移除 DSpark 草稿模型並全面改以 DFlash2 取代；若在 v0.40+ 仍選用 `dspark`，Studio 啟動時會自動忽略並改以自迴歸 (AR) 模式啟動（亦支援視覺多模態 `--mmproj mmproj-BF16.gguf`）
     - 支援 `gufo model install inkling-2-mini` 後直接於主模型欄位指定託管模型 ID `inkling-2-mini`
     - 支援 `--reasoning-effort`（`minimal`～`max`）、`--reasoning-budget`、`--preserve-thinking` 與一鍵套用官方推薦參數
     - 自動執行 `gufo.exe --version` 偵測本機 Gufo 版本與內建擴充狀態，啟動前即檢查是否支援 `inkling2`
   - **Qwen4-35B-A3B**（官方 `gufo-org/gufo` `v0.40.0+` 原生內建 `qwen4_35b_a3b` 引擎）：
     - 35B MoE（每 token 活躍 3B / 256 專家選 8），支援純文字與多模態視覺輸入（`--mmproj mmproj-BF16.gguf`）
     - 可透過 `gufo model install qwen4-35b-a3b-q4` 安裝 UD-Q4_K_XL 雙分片權重與視覺投影器
     - 權重內建 MTP head，啟用 `--speculative mtp` 無須額外指定 `--mtp-model`（亦支援選用外掛 MTP 模型）
     - 原生 **256K (262,144)** 上下文視窗，無須開啟 YaRN（`--enable-yarn`）
     - 支援推理深度對應：`low` / `high`（預設）/ `xhigh`，以及 `off`（關閉思考）；Gufo 會自動將 `minimal`/`low` 對應至 `low`、`medium`/`high` 對應至 `high`、`xhigh`/`max` 對應至 `xhigh`
   - **Qwen-Image-2.1 / Qwen-Image-2.1-Turbo**（官方 `gufo-org/gufo` `v0.40.0+` 原生內建 `qwen_image_21` 引擎，`gufo serve image`）：
     - 支援 **40 步高畫質 (`qwen-image-2.1`)** 與 **8 步極速 (`qwen-image-2.1-turbo`)** 文生圖（`/v1/images/generations`）、多參考圖編輯（`/v1/images/edits`，最多 10 張）與 Automatic1111 相容端點（`/sdapi/v1/*`）
     - **雙引擎並存（Image Sidecar）＋ 統一 HTTPS 分流**：可於「配置 → 生圖副引擎 (Image)」獨立 Port（預設 `12225`）與主 LLM（如 `Qwen4-35B-A3B`）同時運行；內建 HTTPS 反向代理（`12443`）會自動依路徑分流 `/v1/chat/completions` 與 `/v1/images/*`、`/sdapi/*`，並合併 `/v1/models`
     - 內建專屬「生圖 (Image)」工作區：支援 **AI 潤飾 Prompt**（呼叫運行中的主 LLM）、拖放/貼上多張參考圖並調整順序、尺寸比例預設與自訂驗證、種子重現、透明背景 (`transparent`)、CFG / 負向提示詞 / 重繪強度 (`strength`)、動態 LoRA 選擇器、燈箱預覽與一鍵另存 PNG
     - 支援 `--lora NAME=PATH` 與 `--lora-default NAME:SCALE` 適配器設定
     - ⚠️ 模型權重採用非商業用途之 **Qwen Research License**（非 MIT 授權）
   - **Qwen3-Reranker-0.6B**（官方 `gufo-org/gufo` `v0.39.0+` 原生內建 `qwen3_reranker` 引擎，`gufo serve rerank`）：
     - 獨立 **重排副引擎 (Rerank Sidecar)**（預設 Port `12226`），與主 LLM 及生圖引擎三引擎並存；可透過 `gufo model install qwen3-reranker-0.6b` 下載約 1.2 GB BF16 safetensors 權重（Apache 2.0 授權）
     - 內建 HTTPS 反向代理（`12443`）自動分流 `/v1/rerank`、`/v1/reranking`、`/rerank`、`/reranking` 與 `/v2/rerank`，並將執行中模型合併至 `/v1/models`
     - 深度整合「知識庫 (RAG)」兩階段檢索（BM25 / 向量粗召回 → Qwen3-Reranker 語意精排重排序，離線時自動降級），並於「配置 → 重排副引擎 (Rerank)」提供即時重排測試工作台 (Rerank Playground)
   - **YuE2 3B (Music)**（官方 `gufo-org/gufo` 原生內建 `yue2` 擴充，`gufo serve audio-generation`）：
     - 獨立 **音樂生成副引擎 (Music)**（預設 Port `12229`），採實驗性非同步 job API（`POST /v1/audio/music`、`GET /v1/audio/music/{id}`、`/content` WAV 下載、`/score` ABC 樂譜下載、`DELETE` 取消，佇列上限 4）
     - 可透過 `gufo model install yue2-3b`（或 `yue2-3b-legacy`）安裝模型與音訊解碼器 (`--vae-model`)；內建專屬「音樂 (Music)」工作台，支援風格 Prompt、歌詞分段標籤、純音樂模式、`plan_only` 先譜寫後編輯 ABC 樂譜再生成、以及生成紀錄試聽與下載
     - 內建 HTTPS 反向代理（`12443`）自動分流 `/v1/audio/music*` 與 `/v1/audio/sound-effects*` 並合併 `/v1/models`
     - ⚠️ 授權提醒：YuE2 程式碼為 Apache-2.0，但權重採 **CC BY-NC 4.0**（個人創作者可將生成歌曲營利；企業商用需另取得 HKUST / M-A-P 商業授權）

4. **網路綁定、HTTPS 加密代理與 API Key 保護**：
   - 各引擎的 HTTP 埠固定只接受本機連線。區域網路的裝置一律由 HTTPS 埠 `12443` 連入，並且需要 API Key；未設定 API Key 時，HTTPS 也只接受本機連線。
   - HTTPS 預設監聽 `0.0.0.0`（可於「配置 → 伺服器與網路」切換為 `127.0.0.1`，完全不開放區域網路）。
   - 內建 TLS 反向代理（預設 Port `12443`）：未指定自訂憑證時會自動產生並保存自簽憑證（`gufo-studio.cert.pem` / `gufo-studio.key.pem`），亦支援載入自訂 PEM 憑證與私鑰。
   - 配合官方 `gufo-org/gufo` 將認證交由前置代理的設計，當設定 API Key（支援圖形化密碼顯示/隱藏與隨機生成 `sk-gufo-...`）時，由內建 HTTPS 反向代理強制驗證 `Authorization: Bearer <KEY>`；本機的 HTTP 埠不需要金鑰。
   - 內建 HTTPS 代理亦會針對 `POST /v1/chat/completions` 串流請求自動補齊 `stream_options.include_usage: true`（若使用端未指定），並於回應自動補齊 OpenAI 相容的 `usage.prompt_tokens_details.cache_write_tokens`、`usage.cache_write_tokens` 與 `usage.cache_creation_input_tokens`，確保 API 統計端能正確記錄快取寫入量與 token details。

5. **即時日誌流與狀態儀表板 (Live Logs & Dashboard)**：
   - 即時捕捉 Gufo 的 stdout / stderr。
   - 查看 AMD ROCm 初始化、GPU / NPU 狀態、記憶體佔用與請求級別 `timings` / 快取命中細節。

6. **可調整的進階推論參數**：
   - `--max-tokens`（預設生成上限）、`--speculative`（`mtp` / `dspark` / `off`）、預設 `--temperature`、`--think`、`--reasoning-effort`、`--reasoning-budget`、`--preserve-thinking`。
   - 磁碟 Prompt 快取：預設開啟 `--cache-disk <DIR>`（預設目錄 `gufo-cache`）與 `--cache-disk-bytes`。
   - 數值為 0 表示不傳該參數、交給 Gufo 預設值。

---

## ⚙️ 設定與程序管理

- **單一設定來源**：所有設定存於執行檔旁的 `gufo-studio.config.json`。舊版存在 WebView localStorage 的設定會在首次啟動時自動遷移並清除；「還原預設配置」會先將原檔備份為 `*.bak-<時間>` 再寫回預設值；設定檔損毀時，原檔會保留為 `*.corrupt-<時間>`。要復原時，先關閉程式，再把備份檔改回原檔名。舊版設定檔缺少的新欄位會自動補上預設值。
- **就緒判斷**：以 Gufo 的 `/ready` 端點（舊版退回 `/health`）與日誌中的 `event=listening` 判斷模型載入完成，不設硬性啟動逾時（大型模型在較小 carve-out 下可能需數分鐘）。
- **安全停止**：只會停止由 Gufo Studio 啟動的子程序，或「在設定埠號上監聽、且映像檔名稱符合 gufo 的程序」，不再以 `taskkill /IM` 依名稱終止所有同名程序。停止時先送出 Ctrl+C 讓 Gufo 優雅釋放 GPU 記憶體，15 秒內未結束才強制終止。
- 視窗位置/大小的儲存已去抖動（debounce），不會在拖曳時持續寫檔。

## 📊 效能預期（與 Gufo 宣稱數據的差異）

Gufo README 的峰值數據（例如 prefill ≈ 1600 tok/s、單路 decode ≈ 59 tok/s、8 路並發總吞吐 ≈ 157 tok/s）是在 Linux、96GB carve-out、重複性高的基準文字下量測。Windows 上以一般中英文混合內容實測較常見的範圍為：

| 指標 | 典型範圍 (Windows, Flash-Next, MTP) |
|------|-------------------------------------|
| Prefill | 約 680–840 tok/s |
| 單路 Decode | 約 32–35 tok/s |

影響因素：
- **carve-out 或可用記憶體不足** 時，載入與運算會受影響（官方 `v0.35.0+` 已支援按需映射 KV 與記憶體壓力釋放，但大尺寸模型仍建議保留充足空間）。
- **context × sessions** 影響 KV 配置與並發排隊行為；超過 262,144 tokens 會自動啟用 YaRN 擴展（`--enable-yarn`）。
- 聊天頁面顯示的是伺服器回傳的 `timings` / `usage`，可直接與 Gufo 日誌中的 `decode_tps`、`prefill_tps` 對照。

---

## 🛠️ 技術架構

- **後端 (Backend)**：Rust 2024 + Tauri v2 + Tokio 非同步進程管理。
- **前端 (Frontend)**：React 19 + TypeScript + Vite + Lucide Icons + React-Markdown。
- **推論伺服器**：`gufo.exe`（AMD ROCm Windows 原生建置版）。

---

## 🚀 開發與建置

### 必備環境
- Node.js 20+ & npm
- Rust 1.80+ (MSVC 工具鏈)
- Windows 10/11 64-bit

### 啟動開發伺服器
```powershell
npm install
npm run tauri dev
```

### 建置單一執行檔便攜版 (Standalone Portable EXE)
本專案支援將前端 Web 介面完整靜態內嵌至單一二進制檔案中，免安裝即可直接執行：
```powershell
npm run build:portable
```
打包完成後將直接產出 `dist-portable/gufo-studio.exe`：
- **隨處可跑**：可直接將 `gufo-studio.exe` 拷貝放置於 Gufo 的 Release 資料夾（例如與 `gufo.exe` 同目錄）。
- **自動偵測**：啟動時自動探索同目錄或鄰近目錄的 `gufo.exe` 與 `models/Qwen3.8-Flash-Next-GGUF`。
- **便攜設定**：設定將自動持久化於同目錄下的 `gufo-studio.config.json`，隨身碟即插即用。

### 建置正式發行安裝包
```powershell
npm run tauri build
```

---

## 📄 授權 (License)

本專案採用 [MIT License](LICENSE) 授權。
