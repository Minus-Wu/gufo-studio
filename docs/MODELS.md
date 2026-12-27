# 支援的模型

主要模型的需求、啟動參數與授權。這裡沒有列出所有支援的模型，例如 DeepSeek-V4 Flash、Qwen3.8-27B、EmbeddingGemma 2 與語音模型，請以各引擎設定頁的說明為準。程式的整體說明見 [README](../README.md)。

模型有兩種來源：

- **官方模型**：在「配置 → 模型庫」下載，設定頁填模型 ID（例如 `qwen3-asr`）即可使用。檔案存放在「模型庫位置」，留空時使用 gufo 的預設位置，變更後在下次啟動引擎時生效。
- **自行下載的模型**：放在「模型根目錄」（在「配置 → 伺服器與網路」設定，預設 `D:\Models`）或執行檔旁的 `models`。

變更模型庫位置不會搬移已安裝的模型。要沿用時，把原資料夾的 `installed.json` 與各模型資料夾複製到新位置，不需要複製 `blobs`。若自行在終端機執行 `gufo model install`，要先把環境變數 `GUFO_MODELS_DIR` 設為相同位置。

生圖、重排、嵌入、語音與音樂引擎填官方模型 ID、但模型尚未安裝時，會改用模型根目錄中的同款模型。自動偵測會依序搜尋：

1. 模型根目錄本身
2. 根目錄下的 `GGUF`、`Diffusers`、`Safetensors`、`Embedding`、`Reranker`、`GGUF\gufo-models`
3. 執行檔旁的 `models`

其他位置的模型可以直接在各引擎的設定頁指定路徑。

## Qwen3.8-Flash-Next-GGUF

對話引擎的預設模型，預設從 `models\Qwen3.8-Flash-Next-GGUF` 載入。

- MTP 投機解碼加速（`--speculative mtp --mtp-model ...`，官方已內建動態草稿長度控制與最長 64-token Prompt Lookup）
- 128K / 256K 原生與 400K YaRN 超長上下文（`--context 131072`，超過 262,144 時自動附加 `--enable-yarn`）
- 雙路並發與按需映射 KV（`--sessions 2`）
- 視覺側車側載（`--mmproj mmproj-BF16.gguf`）
- 零採樣貪婪解碼（`--temperature 0 --think off`）

## Inkling 2 Mini

官方 `gufo-org/gufo` `v0.37.0+` 原生內建 `inkling2` 引擎

- 原生支援最高 **1M (1,048,576)** 上下文視窗（按需映射，`--context 0` 表原生上限，無須 `--enable-yarn`）
- 官方於 `v0.40.0` 起已移除 DSpark 草稿模型並全面改以 DFlash2 取代；若在 v0.40+ 仍選用 `dspark`，Studio 啟動時會自動忽略並改以自迴歸 (AR) 模式啟動（亦支援視覺多模態 `--mmproj mmproj-BF16.gguf`）
- 支援 `gufo model install inkling-2-mini` 後直接於主模型欄位指定官方模型 ID `inkling-2-mini`
- 支援 `--reasoning-effort`（`minimal`～`max`）、`--reasoning-budget`、`--preserve-thinking` 與一鍵套用官方推薦參數
- 自動執行 `gufo.exe --version` 偵測本機 Gufo 版本與內建擴充狀態，啟動前即檢查是否支援 `inkling2`

## Qwen4-35B-A3B

官方 `gufo-org/gufo` `v0.40.0+` 原生內建 `qwen4_35b_a3b` 引擎

- 35B MoE（每 token 活躍 3B / 256 專家選 8），支援純文字與多模態視覺輸入（`--mmproj mmproj-BF16.gguf`）
- 可透過 `gufo model install qwen4-35b-a3b-q4` 安裝 UD-Q4_K_XL 雙分片權重與視覺投影器
- 權重內建 MTP head，啟用 `--speculative mtp` 無須額外指定 `--mtp-model`（亦支援選用外掛 MTP 模型）
- 原生 **256K (262,144)** 上下文視窗，無須開啟 YaRN（`--enable-yarn`）
- 支援推理深度對應：`low` / `high`（預設）/ `xhigh`，以及 `off`（關閉思考）；Gufo 會自動將 `minimal`/`low` 對應至 `low`、`medium`/`high` 對應至 `high`、`xhigh`/`max` 對應至 `xhigh`

## NemoChonk-Nano-95B-A7B

官方 `gufo-org/gufo` `v0.44.0+` 原生內建 `nemochonk_nano` 引擎

- 95B MoE（每 token 活躍 7B），支援純文字與 Pixtral 視覺輸入（`--mmproj mmproj-BF16.gguf`）
- 可透過 `gufo model install nemochonk-nano-95b-a7b-q4` 安裝（約 54 GB，含 MTP 與 3.4 GB 視覺投影器）；Gufo v0.45.0+ 以官方模型 ID 啟動時會自動載入伴隨的 MTP 與視覺元件
- 記憶體不足 64 GB 以上時，Gufo 會自動保留稠密權重（約 6 GB）並從 SSD 串流路由專家（也可透過額外參數加上 `--stream-experts`）
- 支援推理深度：`low` / `high`（預設）/ `max`（`minimal` 對應 `low`、`medium` 對應 `high`、`xhigh` 對應 `max`）

## Qwythos-9B（未審查）

以 gufo 內建的 `loom` 引擎執行的第三方套件，在 `v0.45.0` 實測

- 占用約 12–15 GiB（32K 上下文、單會話），約為 Qwen4-35B-A3B 的一半，適合只需要「AI 潤飾」提示詞、又要與生圖引擎同時使用時選用；回答品質不如 Qwen4
- 模型庫無法下載，要自行準備套件並放在模型根目錄的 `Loom\Qwythos-9B-abliterated-Q8_0`：
  1. 程式與設定取自 Hugging Face 的 `1bit-MONSTER/ornith-1.5-9b-loom`
  2. 主模型換成 `huihui-ai/Huihui-Qwythos-9B-Claude-Mythos-5-1M-abliterated-GGUF` 的 Q8_0，檔名必須維持 `parameter/Ornith-1.5-9B-Q8_0.gguf`。其他量化格式的張量大小不同，不能替換
- 模型路徑要填套件資料夾（包含 `model.json`），不是其中的 GGUF
- MTP 與視覺元件已包含在套件中，不需要 `--mtp-model` 與 `--mmproj`，可直接輸入圖片
- 建議參數含 `--cache-ram-bytes off`，避免 RAM 快取占用省下來的記憶體
- 思考只能開啟或關閉，沒有深度分級

## Qwen-Image-2.1 / Qwen-Image-2.1-Turbo

官方 `gufo-org/gufo` `v0.40.0+` 原生內建 `qwen_image_21` 引擎，`gufo serve image`

- 支援 **40 步高畫質 (`qwen-image-2.1`)** 與 **8 步極速 (`qwen-image-2.1-turbo`)** 文生圖（`/v1/images/generations`）、多參考圖編輯（`/v1/images/edits`，最多 10 張）與 Automatic1111 相容端點（`/sdapi/v1/*`）
- **Gufo v0.45.0 改進**：文生圖速度提升最高 37%、編輯提升最高 48%（`1024×1024` 約 13.7s），並已修復 Windows 取消生圖或一般失敗後鎖死引擎的問題（`#2377`）；Studio 在偵測到 `v0.45.0+` 時僅於 `503 device_lost`（GPU context 遺失）才自動重啟引擎，舊版維持完整重啟保護
- **生圖前的記憶體檢查**：GPU 記憶體也計入 Windows 的虛擬記憶體。生圖前若剩餘的量不足，會詢問要先停止對話引擎、仍要生成或取消；佇列在開始時以最大的尺寸檢查一次，生圖失敗後會再檢查。從對話中生圖時只顯示提醒，不會停止對話引擎
  - 用量在最後解碼成圖片時最高。以 v0.43.0 的 Turbo 模型編輯一張參考圖實測，1024×1024 約 39 GiB，2048×2048 約 53 GiB（含模型 30.8 GiB）
  - 要與對話引擎同時使用又不想停止它時，可在 Windows 將分頁檔的「初始大小」調高。只調高「最大值」並不可靠，因為 Windows 臨時加大期間，生圖仍可能取不到記憶體
- **與對話引擎並存**：可於「配置 → 生圖引擎」使用獨立 Port（預設 `12225`）與主 LLM（如 `Qwen4-35B-A3B`）同時運行；內建 HTTPS 反向代理（`12443`）會自動依路徑分流 `/v1/chat/completions` 與 `/v1/images/*`、`/sdapi/*`，並合併 `/v1/models`
- 內建專屬「生圖 (Image)」工作區：支援 **AI 潤飾 Prompt**（呼叫運行中的主 LLM）、拖放/貼上多張參考圖並調整順序、尺寸比例預設與自訂驗證、種子重現、透明背景 (`transparent`)、CFG / 負向提示詞 / 重繪強度 (`strength`)、動態 LoRA 選擇器、圖片檢視（以 ←／→ 切換上一張與下一張、滾輪縮放與拖曳移動、從同一次生成的圖片中任選兩張並排或重疊對比、與參考原圖前後對比）與一鍵另存 PNG
- 支援 `--lora NAME=PATH` 與 `--lora-default NAME:SCALE` 適配器設定
- ⚠️ 模型權重採用非商業用途之 **Qwen Research License**（非 MIT 授權）

## Qwen3-Reranker-0.6B

官方 `gufo-org/gufo` `v0.39.0+` 原生內建 `qwen3_reranker` 引擎，`gufo serve rerank`

- 獨立的**重排引擎**（預設 Port `12226`），可與對話及生圖引擎同時執行；可透過 `gufo model install qwen3-reranker-0.6b` 下載約 1.2 GB BF16 safetensors 權重（Apache 2.0 授權）
- 內建 HTTPS 反向代理（`12443`）自動分流 `/v1/rerank`、`/v1/reranking`、`/rerank`、`/reranking` 與 `/v2/rerank`，並將執行中模型合併至 `/v1/models`
- 深度整合「知識庫 (RAG)」兩階段檢索（BM25 / 向量粗召回 → Qwen3-Reranker 語意精排重排序，離線時自動降級），並於「配置 → 重排引擎」提供即時重排測試工作台 (Rerank Playground)

## YuE2 3B (Music)

官方 `gufo-org/gufo` 原生內建 `yue2` 擴充，`gufo serve audio-generation`

- 獨立的**音樂引擎**（預設 Port `12229`），採實驗性非同步 job API（`POST /v1/audio/music`、`GET /v1/audio/music/{id}`、`/content` WAV 下載、`/score` ABC 樂譜下載、`DELETE` 取消，佇列上限 4）
- 可透過 `gufo model install yue2-3b`（或 `yue2-3b-legacy`）安裝模型與音訊解碼器 (`--vae-model`)；內建專屬「音樂 (Music)」工作台，支援風格 Prompt、歌詞分段標籤、純音樂模式、`plan_only` 先譜寫後編輯 ABC 樂譜再生成、以及生成紀錄試聽與下載
- 內建 HTTPS 反向代理（`12443`）自動分流 `/v1/audio/music*` 與 `/v1/audio/sound-effects*` 並合併 `/v1/models`
- ⚠️ 授權提醒：YuE2 程式碼為 Apache-2.0，但權重採 **CC BY-NC 4.0**（個人創作者可將生成歌曲營利；企業商用需另取得 HKUST / M-A-P 商業授權）
