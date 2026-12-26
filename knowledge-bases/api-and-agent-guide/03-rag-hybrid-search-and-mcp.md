# RAG 混合檢索調參與 MCP 工具安全模型

## 本地 RAG 兩階段混合檢索架構

Gufo Studio 的本地知識庫（`gufo-rag/rag-index.db`）採用 **SQLite + FTS5 + 可選向量 + 可選語意重排**：

1. **多格式解析與結構感知切塊**：支援 PDF、DOCX、XLSX、PPTX、HTML、Markdown、CSV/JSON 與各類程式碼。Markdown 與辦公文件會依標題階層切塊並附帶 `[來源：檔名 | 標題路徑]` 脈絡；程式碼則優先依函式與頂層符號切塊。
2. **FTS5 BM25 詞彙檢索**：內建繁簡中文 unigram + bigram 與英文/程式碼分詞，開箱即用，不需額外模型即可精準命中專有名詞、指令與埠號。
3. **可選向量混合檢索（Embedding）**：啟用本機嵌入引擎（預設 `http://127.0.0.1:12224/v1`，例如 `EmbeddingGemma-2`）後，以 `hybrid_alpha` 權重結合向量餘弦相似度與 BM25 分數；嵌入服務暫時離線時會**自動降級為 BM25** 並顯示警告。
4. **可選語意重排（Rerank）**：啟用本機重排引擎（預設 `http://127.0.0.1:12226/v1`，例如 `Qwen3-Reranker-0.6B`）後，先以粗召回取回前 `rerank_candidate_k` 筆切片，再交給 Reranker 精排選出最相關的前 `top_k` 筆。
5. **增量同步與資料夾監看**：透過 `mtime` 與 SHA-256 指紋只重建異動檔案，並可綁定本機資料夾自動背景監看同步。

## RAG 核心參數調校建議

| 參數 | 預設值 | 調校建議 |
|---|---|---|
| `chunk_size` | `800` | 技術文件／手冊建議 `600–1000`；短問答 FAQ 可降到 `400–600`；長篇敘述可升到 `1000–1500` |
| `chunk_overlap` | `120` | 建議維持 `chunk_size` 的 10%–20%，避免重要句子剛好被切斷（上限為一半） |
| `top_k` | `5` | 單一事實查詢 `3–5`；跨文件綜合比較可調高至 `6–10` |
| `min_score` | `0.05` | 過低易帶入雜訊，過高易漏掉同義表述 |
| `hybrid_alpha` | `0.6` | 偏重向量語意可調高至 `0.7–0.8`；偏重精確名詞與程式碼符號可調低至 `0.3–0.4` |
| `rerank_candidate_k` | `20` | 建議至少為 `top_k` 的 3–4 倍（`15–30`） |
| `rerank_min_score` | `0.1` | 過濾與問題明顯無關的候選片段 |

> **重要提醒**：更換 Embedding 模型後，舊向量維度與語意空間會不一致，請務必回到知識庫頁點擊「**重建向量索引**」。

## Agent 內建工具與 MCP 核准安全模型

### 內建工具清單（`src/utils/toolCalling.ts`）

- **通用工具**：`web_search`（網路搜尋）、`rag_search`（知識庫檢索）、`get_current_time`（目前時間）、`generate_image`（生圖）。
- **程式碼讀取工具**：`code_list_repos`、`code_list_files`、`code_read_file`、`code_search`、`code_semantic_search`、`code_git_info`、`code_run_diagnostics`。
- **程式碼變更與執行工具**：`code_edit_file`、`code_write_file`、`code_run_command`。

### 安全核准原則

- **外部 MCP 工具預設需核准**：所有外部 MCP Server 註冊的工具預設 `require_approval = true`，切勿無條件改成全面自動放行。
- **程式碼風險分級**：讀取類工具可選擇自動核准（`auto_approve_code_read`）；**寫入檔案（`auto_approve_code_write`）與執行終端命令（`auto_approve_code_exec`）預設關閉自動核准**，執行前會要求使用者確認。
- **輪次上限**：單次對話預設 `max_tool_rounds = 5`，防止模型陷入無限工具呼叫迴圈。
- **核准門檻**：所有工具在 `chatGeneration.ts` 必須先通過核准檢查才會呼叫執行，使用者按「停止」可立即中止等待。
