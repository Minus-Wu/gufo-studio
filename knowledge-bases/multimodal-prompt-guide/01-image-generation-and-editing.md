# 生圖模型參數、提示詞與多圖編修指南

## 支援的生圖模型家族與步數規則

Gufo Studio 的生圖引擎（預設 Port `12225`）支援多款本地生圖模型，不同家族的步數與擴充需求如下：

| 模型家族 | 對應擴充 | 預設步數 | 特色與說明 |
|---|---|---|---|
| `Qwen-Image-2.1-Turbo` | `qwen_image_21` | 固定 **8 步** | 極速文生圖與多圖編輯（約 13.7–18.6s），**不可傳其他步數**（可省略） |
| `Qwen-Image-2.1` | `qwen_image_21` | **40 步** | 高畫質生成與編修，支援社群微調 Diffusers 目錄 |
| `FLUX.2 / 3 Klein` | `flux_klein` | 依模型預設 | 支援 4B / 9B / 9B-KV / Base 與 ComfyUI 單檔 `.safetensors` |
| `Krea 2 Turbo / Raw` | `krea2` | 依模型預設 | 16B DiT 文生圖與 img2img，支援 PEFT / DoRA LoRA |
| 自訂 Safetensors | 依權重 | 自由指定 | 手動指定 Diffusers 目錄或相容單檔權重 |

> **授權提醒**：`Qwen-Image-2.1` 與 `Qwen-Image-2.1-Turbo` 權重採用非商業用途之 **Qwen Research License**，請勿用於未授權之商業用途。

## 輸出尺寸預設與驗證規則

所有生圖請求的寬度與高度必須符合以下規則：

- **32 的倍數**：合法範圍 `256` 至 `2048`，介面滑桿會自動磁吸至常用刻度。
- **像素上限**：總像素建議不超過 **4.5 MP**（`2048×2048` 約 4.19 MP）。
- **常用尺寸預設**：
  - `auto`：預設 `1024×1024`，或在參考圖編輯模式沿用首張參考圖比例。
  - `1024x1024`（1:1 正方形頭像／商品圖）
  - `1344x768`（16:9 寬螢幕桌布／簡報橫圖）
  - `768x1344`（9:16 直式手機海報／封面）
  - `1152x896`（4:3 橫向插畫）與 `896x1152`（3:4 直向人像）
  - `1536x1024`（3:2 相機橫幅）與 `1024x1536`（2:3 書封直幅）
  - `2048x2048`（2K 高畫質，注意虛擬記憶體需求約 53 GiB）

## 高品質文生圖 Prompt 結構公式

撰寫生圖提示詞時，建議採用「**五要素結構**」，由具體到氛圍依序描述：

1. **主體與動作（Subject & Action）**：主角是誰、外觀細節、姿態或互動。
2. **場景與構圖（Setting & Composition）**：前景／中景／背景、視角（特寫、仰角、俯拍、三分法）。
3. **光影與色調（Lighting & Palette）**：黃金時刻逆光、柔和漫射光、霓虹賽博冷暖對比。
4. **材質與藝術風格（Material & Style）**：釉面陶瓷、細膩紙紋、寫實攝影、厚塗插畫、3D 等距模型。
5. **鏡頭與品質細節（Camera & Mood）**：50mm f/1.8 淺景深、自然膠片顆粒、寧靜溫暖氛圍。

範例：

> `A red ceramic teapot on a weathered wooden table by a sunlit window, morning mist rising from the spout, soft natural side lighting, shallow depth of field, 50mm lens, warm earthy color palette, editorial still life photography, crisp glaze reflections`

善用生圖工作台的 **AI 潤飾 Prompt** 按鈕，可直接呼叫運行中的主對話引擎將簡短中文構想擴寫為完整描述。

### 常用控制參數

- **Negative Prompt（負向提示詞）**：排除不想要的瑕疵，例如 `blurry, low contrast, watermark, extra fingers, distorted text`。
- **CFG（導引強度）**：提高會更貼近提示詞但可能過飽和；降低則更自然柔和。
- **Seed（種子碼）**：鎖定相同 Seed 即可穩定重現構圖，方便微調單一關鍵字比較效果。
- **Transparent（透明背景）**：製作去背貼紙、UI 圖示或角色立繪時勾選。

## 多參考圖編輯、遮罩與進階工作流

- **多參考圖編輯（`/v1/images/edits`）**：最多支援拖放或貼上 **10 張參考圖**，並可在介面調整順序。提示詞中請明確以順序指稱（例如：`Place the object from the first image in the room from the second image`）。
- **重繪強度（`strength`）**：數值低保留原圖結構較多；數值高則允許更大幅度重繪。
- **局部重繪遮罩（Mask Canvas）**：在參考圖預覽區使用畫筆塗抹要修改的區域，配合明確的局部修改描述。
- **LoRA 適配器**：在生圖引擎設定中以 `--lora NAME=PATH` 註冊、以 `--lora-default NAME:SCALE` 指定預設權重，即可在工作台動態挑選與調整權重。
- **PNG Metadata 與檢視對比**：將 Studio 生成的 PNG 拖回生圖頁即可**一鍵還原 Prompt／Seed／Steps／CFG／LoRA**；開啟圖片檢視視窗可使用 `←` / `→` 切換、滾輪縮放、拖曳移動，並能將同一次生成的兩張圖片**並排對比**或以**分隔線重疊對比**。
