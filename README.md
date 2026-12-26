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

3. **專案與無痕模式**：
   - 一個專案包含自己的對話、圖片、語音與音樂，以及套用到所有對話的**專案指示**。不屬於任何專案的內容歸在「一般」。
   - 從左側的「專案」進入，再用上方的「總覽、對話、生圖、語音、音樂」切換。「總覽」（`Alt+0`）列出所有專案，以及目前專案最近的內容；在頂欄也可以切換專案。
   - 對話與作品可以移到其他專案。刪除專案時可選擇把內容移到「一般」，或一起刪除。
   - 合成的語音與生成的音樂會自動存進專案，音訊檔位於執行檔旁的 `gufo-audio`。語音辨識的逐字稿與編輯中的樂譜不會儲存，關閉程式後消失。
   - 按頂欄的「無痕」後，內容只留在畫面上，不寫入對話紀錄、圖庫與 `gufo-audio`，離開時捨棄。也可以設定進入某個專案時預設開啟。
   - 無痕模式管不到的部分：網路搜尋與 MCP 工具仍會把內容送到對應的服務；音樂引擎會在磁碟暫存作品，並依「檔案保留秒數」清除。

4. **多種模型與引擎**：
   - 對話、生圖、嵌入、重排、語音辨識、語音合成與音樂生成，各引擎使用獨立的埠，可以同時執行；內建 HTTPS 代理依路徑轉送到對應的引擎。
   - 在「配置 → 伺服器與網路」設定**模型根目錄**（預設 `D:\Models`）後，選擇模型家族或按「自動偵測」時會搜尋其中的模型，找不到再搜尋執行檔旁的 `models`。
   - 官方模型在「配置 → 模型庫」下載，**模型庫位置**也在同一頁設定，可以改到其他磁碟。
   - 主要模型的需求、參數與授權見 [docs/MODELS.md](docs/MODELS.md)。

5. **網路綁定、HTTPS 加密代理與 API Key 保護**：
   - 各引擎的 HTTP 埠固定只接受本機連線。區域網路的裝置一律由 HTTPS 埠 `12443` 連入，並且需要 API Key；未設定 API Key 時，HTTPS 也只接受本機連線。
   - HTTPS 預設監聽 `0.0.0.0`（可於「配置 → 伺服器與網路」切換為 `127.0.0.1`，完全不開放區域網路）。
   - 內建 TLS 反向代理（預設 Port `12443`）：未指定自訂憑證時會自動產生並保存自簽憑證（`gufo-studio.cert.pem` / `gufo-studio.key.pem`），亦支援載入自訂 PEM 憑證與私鑰。
   - 配合官方 `gufo-org/gufo` 將認證交由前置代理的設計，當設定 API Key（支援圖形化密碼顯示/隱藏與隨機生成 `sk-gufo-...`）時，由內建 HTTPS 反向代理強制驗證 `Authorization: Bearer <KEY>`；本機的 HTTP 埠不需要金鑰。
   - 內建 HTTPS 代理亦會針對 `POST /v1/chat/completions` 串流請求自動補齊 `stream_options.include_usage: true`（若使用端未指定），並於回應自動補齊 OpenAI 相容的 `usage.prompt_tokens_details.cache_write_tokens`、`usage.cache_write_tokens` 與 `usage.cache_creation_input_tokens`，確保 API 統計端能正確記錄快取寫入量與 token details。

6. **即時日誌流與狀態儀表板 (Live Logs & Dashboard)**：
   - 即時捕捉 Gufo 的 stdout / stderr。
   - 查看 AMD ROCm 初始化、GPU / NPU 狀態、記憶體佔用與請求級別 `timings` / 快取命中細節。

7. **可調整的進階推論參數**：
   - `--max-tokens`（預設生成上限）、`--speculative`（`mtp` / `dspark` / `off`）、預設 `--temperature`、`--think`、`--reasoning-effort`、`--reasoning-budget`、`--preserve-thinking`。
   - 磁碟 Prompt 快取：預設開啟 `--cache-disk <DIR>`（預設為執行檔旁的 `gufo-cache`）與 `--cache-disk-bytes`。
   - 數值為 0 表示不傳該參數、交給 Gufo 預設值。

8. **外部對話匯入與接續**：
   - 左側導覽「外部對話」可唯讀匯入 Antigravity（`%USERPROFILE%\.gemini\antigravity`）、OpenCode（`%USERPROFILE%\.local\share\opencode`）、Claude Code（`%USERPROFILE%\.claude`）、GitHub Copilot (VS Code)（`%APPDATA%\Code\User`）與 GitHub Copilot CLI（`%USERPROFILE%\.copilot`）的歷史對話紀錄（不更動原始檔），於專案外以樹狀資料夾分類、搜尋、批次管理與檢視工具呼叫紀錄。
   - 支援依來源篩選，並手動將對話配對至專案儲存庫（依原工作區路徑自動建議），一鍵產生交接摘要並在該專案建立接續對話繼續開發。

---

## ⚙️ 設定與程序管理

- **單一設定來源**：所有設定存於執行檔旁的 `gufo-studio.config.json`。舊版存在 WebView localStorage 的設定會在首次啟動時自動遷移，寫入成功後才清除；「還原預設配置」會先將原檔備份為 `*.bak-<時間>` 再寫回預設值；設定檔損毀時，原檔會保留為 `*.corrupt-<時間>`。要復原時，先關閉程式，再把備份檔改回原檔名。舊版設定檔缺少的新欄位會自動補上預設值。
- **升級注意**：首次啟動有專案功能的版本時，舊版的對話與圖庫紀錄會被清除。提示詞範本、圖庫設定與已輸出的圖片檔會保留。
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
- Node.js 22 與 npm
- Rust 1.88 以上（MSVC 工具鏈）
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
- **自動偵測**：啟動時自動尋找執行檔旁的 `gufo.exe` 與 `models/Qwen3.8-Flash-Next-GGUF`。
- **便攜設定**：設定將自動持久化於同目錄下的 `gufo-studio.config.json`，隨身碟即插即用。

### 建置正式發行安裝包
```powershell
npm run tauri build
```

---

## 📄 授權 (License)

本專案採用 [MIT License](LICENSE) 授權。
