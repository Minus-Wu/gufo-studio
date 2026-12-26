# HTTPS 反向代理、路徑分流與端點速查

## 統一入口與直連本機端點

Gufo Studio 內建基於 `tokio-rustls` 的 HTTPS 反向代理（預設 Port `12443`），讓外部用戶端只需設定一個 Base URL，即可同時存取所有運行中的引擎：

- **統一 HTTPS 閘道（推薦）**：`https://127.0.0.1:12443/v1`（區域網路裝置請改用主機 LAN IP，且必須先設定 API Key）。
- **本機 HTTP 直連（僅限本機免金鑰）**：各引擎分別監聽 `http://127.0.0.1:<PORT>/v1`。

## 完整路徑分流對照表

以下路由規則與後端 `src-tauri/src/https_proxy/router.rs` 保持一致：

| API 路徑 | 轉送目標引擎 | 預設本機埠 | 說明 |
|---|---|---|---|
| `/v1/chat/completions`、`/v1/messages`、`/v1/responses` 等 | Primary（對話） | `12223` | OpenAI Chat / Responses、Anthropic Messages 相容 API |
| `/v1/images/*`、`/sdapi/*` | Image（生圖） | `12225` | 文生圖、多圖編輯與 Automatic1111 相容端點 |
| `/v1/embeddings`、`/embeddings` | Embedding（嵌入） | `12224` | OpenAI 相容文字向量化 |
| `/v1/rerank`、`/v1/reranking`、`/rerank`、`/reranking`、`/v2/rerank` | Rerank（重排） | `12226` | 文件語意重排序 |
| `/v1/audio/transcriptions*`、`/v1/audio/translations*` | ASR（語音辨識） | `12227` | 語音轉逐字稿／翻譯 |
| `/v1/audio/speech*`、`/v1/audio/voices*` | TTS（語音合成） | `12228` | 文字轉語音與聲線查詢 |
| `/v1/audio/music*`、`/v1/audio/sound-effects*` | Music（音樂） | `12229` | YuE2 非同步音樂／樂譜／音效 |
| `GET /v1/models` | 全部運行中引擎 | 合併回應 | 自動彙整所有在線引擎的模型清單並依 `id` 去重 |

若某路徑對應的引擎尚未發布路由，代理會依優先序回退（例如 ASR 與 TTS 互為備援、其他優先回退至 Primary）。

## 認證標頭、Usage 補齊與 `timings` 指標

### 認證標頭

設定 API Key 後，HTTPS 代理會逐一驗證每一筆請求（包含 Keep-Alive 連線的後續請求），支援以下任一格式：

- OpenAI 慣例：`Authorization: Bearer <API_KEY>`
- Anthropic 慣例：`x-api-key: <API_KEY>`

### 自動補齊串流 Usage 與快取寫入量

當客戶端發送 `POST /v1/chat/completions` 串流請求且未指定 `stream_options.include_usage` 時，HTTPS 代理會自動補齊 `stream_options.include_usage: true`，並於回應自動補齊以下 OpenAI 相容欄位，方便外部統計工具正確追蹤 KV 快取寫入量：

- `usage.prompt_tokens_details.cache_write_tokens`
- `usage.cache_write_tokens`
- `usage.cache_creation_input_tokens`

### 讀取 Gufo 原生 `timings` 效能指標

無論非串流回應或串流最後一個 chunk，Gufo 都會附帶 `timings` 物件：

- `prompt_per_second`：Prefill 處理速度（tok/s）
- `predicted_per_second`：Decode 生成速度（tok/s）
- `prompt_ms`：Prefill 耗時（ms）
- `predicted_ms`：Decode 生成耗時（ms）
