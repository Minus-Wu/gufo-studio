# YuE2 音樂生成、歌詞結構與 ABC 記譜法速查

## YuE2 3B 音樂引擎規格

Gufo Studio 透過獨立的音樂引擎（預設 Port `12229`，`gufo serve audio-generation`）整合 `yue2-3b` 模型：

- **非同步工作佇列**：採非同步 job API（`POST /v1/audio/music`、`GET /v1/audio/music/{id}`、`GET /content` 下載 WAV、`GET /score` 下載 ABC 樂譜、`DELETE` 取消），佇列上限 **4**。
- **單曲長度上限**：`duration` 最高 **360 秒（6 分鐘）**。
- **必要組件**：透過 `gufo model install yue2-3b`（或 `yue2-3b-legacy`）安裝模型與音訊解碼器（`--vae-model`）。
- **作品保存**：一般模式下生成的 WAV 會自動存進目前專案的 `gufo-audio/`；無痕模式不自動寫入作品庫，但請留意引擎磁碟暫存檔仍依保留秒數清除。

> **授權提醒**：YuE2 程式碼採用 Apache-2.0，但模型權重採用 **CC BY-NC 4.0**（個人創作者可將生成歌曲營利；企業商用需另取得 HKUST / M-A-P 商業授權）。

## 風格 Prompt 撰寫結構

撰寫 YuE2 風格提示詞（`prompt`）時，建議依序寫明 **語言 + 曲風 + 樂器編制 + 人聲特質 + 速度（BPM）+ 情緒氛圍**：

- **英語流行抒情**：`English, warm piano pop, acoustic piano and soft strings, expressive female voice, 88 BPM, nostalgic and hopeful`
- **華語獨立搖滾**：`Mandarin, indie rock, crunchy electric guitar, punchy live drums, warm male tenor vocal, 126 BPM, driving and uplifting`
- **Lo-fi 純音樂**：`Instrumental, lo-fi chillhop, dusty Rhodes electric piano, mellow vinyl crackle, soft boom-bap drums, 76 BPM, cozy late-night study`
- **電影配樂**：`Instrumental, cinematic orchestral, sweeping cello and French horn, slow crescendo percussion, 72 BPM, epic and mysterious`

提示詞越具體且彼此不矛盾，生成的編曲穩定度越高；若勾選「純音樂模式（`instrumental`）」，請求會自動省略歌詞欄位。

## 歌詞分段標籤

使用標準英文方括號分段標籤，有助於模型建立清晰的歌曲結構與副歌記憶點：

- `[Intro]`：前奏（建立調性、節奏與氛圍）
- `[Verse]`：主歌（敘事鋪陳，音區較平穩）
- `[Pre-Chorus]`：導歌（張力遞增，準備進入副歌）
- `[Chorus]`：副歌（全曲核心旋律與記憶點）
- `[Bridge]`：橋段（轉折或情緒最高點）
- `[Outro]`：尾奏（收斂或淡出）

範例結構：

```text
[Verse]
Neon fades along the quiet lane
Footsteps echo in the silver rain

[Chorus]
Let the morning light come into view
Every broken road leads back to you
```

## 兩階段譜曲工作流（先譜寫、後編輯、再合成）

YuE2 支援三種規劃模式（`gufo.planning`）：

- `full`（預設）：先完整規劃旋律與伴奏樂譜，再渲染音訊（完整度最高）。
- `melody`：僅規劃主旋律線，讓編曲保留更多自由度。
- `off`：跳過樂譜規劃直接生成音訊。

### 使用 `plan_only` 編輯 ABC 樂譜

1. 勾選「僅生成樂譜（`plan_only: true`）」並送出，引擎會快速回傳 ABC 文字樂譜（`/score`）。
2. 在音樂工作台的樂譜編輯區檢視並微調速度、調性、和弦或旋律音符。
3. 確認後將編輯好的 ABC 內容帶入 `score` 欄位並取消 `plan_only`，即可依照指定樂譜渲染成最終 WAV 音訊。

> 注意：編輯中的 ABC 樂譜不會自動持久化保存，重要草稿請另外複製或存成專案筆記。

## ABC 記譜法速查表

### 常用標頭欄位（Header）

```abc
X:1
T:Morning Rain
M:4/4
L:1/8
Q:1/4=88
K:C
```

- `X:`：曲目編號（必填，通常為 `1`）。
- `T:`：曲名標題。
- `M:`：拍號（例如 `4/4`、`3/4`、`6/8`）。
- `L:`：預設單位音符時值（例如 `1/8` 代表單一字母為八分音符）。
- `Q:`：速度（例如 `1/4=96` 代表每分鐘 96 個四分音符）。
- `K:`：調性（例如 `C` 大調、`G` 大調、`Am` 小調、`F#m`）。

### 音高、升降記號與時值

- **中音區（C4–B4）**：`C D E F G A B`；**高八度（C5–B5）**：`c d e f g a b`；**再高八度**：加 `'`（如 `c'`）；**低八度**：加 `,`（如 `G,`）。
- **臨時記號**：升號 `^`（`^F` = F#）、降號 `_`（`_B` = Bb）、還原 `=`（`=F`）。
- **時值倍率**：在音符後接數字或分數，如 `A2`（兩倍長）、`A4`（四倍長）、`A/2`（一半長）、`A3/2`（附點）。
- **休止符與和弦**：休止符為 `z`（如 `z2`）；方括號 `[CEG]` 表示同時發聲的和弦；小節線為 `|`，反覆記號為 `|:` 與 `:|`。
