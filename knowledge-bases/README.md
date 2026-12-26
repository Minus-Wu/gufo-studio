# Gufo Studio 基礎知識庫 (Starter Knowledge Bases)

本目錄收錄依據 Gufo Studio 目前功能整理好的 4 套結構化 Markdown 基礎知識庫，作為「內建範本」與「磁碟可編輯來源」的單一真相來源（Single Source of Truth）。

## 收錄內容

| 資料夾 | 知識庫名稱 | 主要內容 |
|---|---|---|
| `gufo-studio-guide/` | Gufo Studio 操作手冊與排錯指南 | 7 座引擎與預設埠號、模型來源與家族參數、專案與無痕模式、外部對話匯入、安全網路邊界、虛擬記憶體與常見排錯 |
| `multimodal-prompt-guide/` | 多模態創作提示詞指南（生圖／音樂／語音） | Qwen-Image / FLUX Klein / Krea 2 參數與編修、YuE2 音樂 Prompt 與 ABC 記譜法、Qwen3-ASR / Qwen3-TTS 實務技巧 |
| `api-and-agent-guide/` | API 閘道與 Agent 整合速查 | HTTPS 代理分流與端點表、Claude Code / Continue / Open WebUI / OpenAI SDK 串接、RAG 混合檢索調參與 MCP 安全模型 |
| `writing-and-code-templates/` | 寫作與程式開發工作台範本 | 寫作設定集（Lorebook）與大綱範本、文風與修稿檢核、程式碼審查清單與跨工作階段交接摘要範本 |

## 兩種使用方式

### 方式一：在介面一鍵載入內建範本（推薦）

這批檔案已透過編譯期內嵌（`include_str!`）打包進 Gufo Studio 執行檔中（包含可攜版 `gufo-studio.exe`）。

1. 開啟 Gufo Studio，切換到左側「知識庫」。
2. 點擊空狀態畫面的「載入內建基礎知識庫」，或知識庫清單右上角的「內建範本」。
3. 勾選想要匯入的主題，點擊「一鍵匯入所選」。
4. 重新匯入已存在的內建知識庫時，只會冪等更新內建文件，**不會刪除**你自行加入該知識庫的其他檔案。

### 方式二：自行編輯後匯入或綁定監看

如果你想依自己的工作流程增刪內容，可以直接編輯本目錄下的 `.md` 檔案：

1. 在「知識庫」頁建立或選取目標知識庫。
2. 點擊「匯入資料夾」一次匯入指定主題資料夾（例如 `knowledge-bases/gufo-studio-guide`）。
3. 或點擊「綁定並監看資料夾」，之後修改 `.md` 檔時會自動依 `mtime` 與 SHA-256 進行增量同步。

> **小提醒**：檔案皆採用清晰的 `#` / `##` / `###` 標題階層撰寫，以利 Gufo Studio 的結構感知切塊器自動保留 `[來源：檔名 | 標題脈絡]`，並兼顧 SQLite FTS5 BM25 與 Embedding 向量混合檢索品質。
