import { WritingWorkFormat } from '../types';
import { TranslationKey } from './i18n';

/**
 * 各作品格式的寫作指令。
 *
 * 動作指令會放在最後一則 user 訊息，對模型的影響比系統提示詞更直接，
 * 所以劇本格式除了在系統提示詞加入 `bodySpec`，每個動作也要有自己的版本，
 * 不能沿用「補上心理描寫」這類以小說為準的指令。
 */
export interface WritingFormatProfile {
  id: WritingWorkFormat;
  nameKey: TranslationKey;
  descKey: TranslationKey;
  /** 提示詞中的格式名稱。 */
  promptName: string;
  /** 寫入系統提示詞的正文格式規範；一般文稿沒有固定格式。 */
  bodySpec: string | null;
  /** 接在產生正文的動作指令之後，提醒模型遵守格式。 */
  bodyReminder: string;
  /** 撰寫設定卡時的額外要求。 */
  loreHint: string;
  /** 規劃章節時，對各章大綱內容的要求。 */
  chapterSynopsisHint: string;
  /** 「AI 建議風格」要涵蓋的項目。 */
  styleAspects: string;
  actions: {
    continue: string[];
    draft: string[];
    compose: string[];
    outline: string;
    enhanceOutline: string;
    critique: string;
    polish: string;
    expand: string;
    shorten: string;
    rewrite: string;
    directorPlot: string[];
    directorReview: string;
    directorConsistency: string;
  };
}

const PROSE: WritingFormatProfile = {
  id: 'prose',
  nameKey: 'writing.formatProse',
  descKey: 'writing.formatProseDesc',
  promptName: '一般文稿',
  bodySpec: null,
  bodyReminder: '',
  loreHint: '',
  chapterSynopsisHint: '',
  styleAspects: '敘事視角、節奏語氣、描寫重點與應避免的寫法',
  actions: {
    continue: [
      '請直接接續【目前編輯內容】的最後一段往下續寫約 400～700 字，保持一致的視角、語氣與設定集細節。',
      '請只輸出續寫的正文內容，不要重複原文結尾，也不要加上開場白或結語說明。',
    ],
    draft: [
      '請依據【本章大綱 / 備註】撰寫這一章的正文初稿（約 600～1000 字），並與設定集及前一章保持連貫。',
      '若尚未填寫大綱，請依作品簡介與目前脈絡合理起草。請直接輸出正文內容，不要加多餘說明。',
    ],
    compose: [
      '請依據【目前編輯內容】與以下創作指示，直接撰寫可直接放入正文的新段落。',
      '只輸出正文文字，不要加開場白、詢問句或說明。',
    ],
    outline: '請為目前章節規劃精簡清晰的劇情大綱（條列式，涵蓋場景目標、衝突轉折與結尾鉤子）。',
    enhanceOutline: '請強化並優化以下章節大綱，補強衝突、轉折與結尾鉤子，保持條列精簡好讀。',
    critique:
      '請擔任專業編輯，從「節奏與結構」、「人物與對話」、「文筆與畫面感」、「設定連貫性」四個面向審閱目前內容。',
    polish: '請潤飾以下選取段落，提升文筆流暢度、精準度與畫面感，保留原本的意思與視角。',
    expand:
      '請擴寫以下選取段落，補上更具體的動作、環境感官、心理描寫或對話細節，讓節奏更豐滿。',
    shorten: '請精簡以下選取段落，保留核心資訊與情緒張力，去除冗詞與重複句型。',
    rewrite: '請換一種更生動有力的表達方式改寫以下選取段落，保持核心意思與設定不變。',
    directorPlot: [
      '請為目前進度規劃接下來的故事走向。',
      '請用 `offer_choices` 提供 3 個有差異的劇情方案讓作者點擊挑選；若已有明確脈絡，也可以搭配 `propose_chapters` 建議章節。',
    ],
    directorReview: '',
    directorConsistency: '',
  },
};

/** 兩種劇本格式共用的規則。 */
const SCRIPT_COMMON_RULES = [
  '每段台詞、演出與場景資訊之間空一行。',
  '寫作風格若指定人稱或敘事方式，只套用在旁白與獨白；與本格式衝突時，以本格式為準。',
  '既有正文若是小說敘述，只沿用其中的劇情事實，不要模仿它的文體。',
];

function buildBodySpec(name: string, sample: string[], rules: string[]): string {
  return [
    `【正文格式：${name}】`,
    `這部作品是${name}，不是小說。章節正文（包含續寫、起草、改寫，以及修改建議中的新文字）都必須使用以下格式。大綱、設定卡與討論回覆不適用此格式。`,
    '格式範例：',
    sample.join('\n\n'),
    `規則：\n${[...rules, ...SCRIPT_COMMON_RULES].map((rule, i) => `${i + 1}. ${rule}`).join('\n')}`,
  ].join('\n\n');
}

const SCRIPT_LORE_HINT = '角色設定請寫明口吻、常用語與對其他角色的稱呼，方便撰寫台詞。';

const GAME_SCRIPT: WritingFormatProfile = {
  id: 'game_script',
  nameKey: 'writing.formatGameScript',
  descKey: 'writing.formatGameScriptDesc',
  promptName: '遊戲劇本',
  bodySpec: buildBodySpec(
    '遊戲劇本',
    [
      // 場景標題用三級標題：匯出與匯入以一、二級標題切分章節
      '### 場景 1｜地點｜時間',
      '- 觸發：什麼情況下開始這個場景\n- 玩家目標：玩家在這個場景要完成的事\n- 登場：角色名單',
      '【演出】鏡頭、動作、音效或戰鬥指示',
      '角色名（情緒）：台詞',
      '旁白：旁白文字',
      '▶ 選項 A：玩家看到的選項文字 → 立即結果與後續影響（旗標：flag_name = 1）',
      '▶ 選項 B：玩家看到的選項文字 → 立即結果與後續影響（旗標：flag_name = 0）',
      '- 場景結束：結束條件與下一個場景',
    ],
    [
      '資訊由台詞、演出與玩法傳達，不寫敘述段落與心理描寫；內心想法寫成「角色名（獨白）：台詞」。',
      '台詞要口語、簡短，每句約 40 字以內，較長的內容拆成多句；不同角色的用詞與語氣要能區分。',
      '演出只寫玩家看得到或聽得到的內容，一段只寫一件事。',
      '不同的玩家選擇要有不同結果；沒有合理選擇的場景可以省略選項。',
      '旗標名稱使用小寫英文與底線，並沿用前文已出現的旗標。',
    ],
  ),
  bodyReminder: '輸出必須符合【正文格式：遊戲劇本】，不要寫成小說敘述。',
  loreHint: SCRIPT_LORE_HINT,
  chapterSynopsisHint: '各章的 `synopsis` 請寫明主要場景、玩家目標、關鍵選擇與結果。',
  styleAspects: '台詞語氣、角色口吻的差異、場景節奏、玩家體驗與應避免的寫法；不必重複說明劇本格式',
  actions: {
    continue: [
      '請接續【目前編輯內容】的結尾往下寫：先完成尚未結束的場景，再寫 1～2 個新場景，保持角色口吻、旗標名稱與設定集細節一致。',
      '場景編號請接續前文。請只輸出劇本內容，不要重複原文結尾，也不要加上開場白或結語說明。',
    ],
    draft: [
      '請依據【本章大綱 / 備註】撰寫這一章的遊戲劇本初稿（約 3～5 個場景），並與設定集及前一章的劇情保持連貫。',
      '請在關鍵轉折安排玩家選擇，並寫出各選項的結果。',
      '若尚未填寫大綱，請依作品簡介與目前脈絡合理起草。請直接輸出劇本內容，不要加多餘說明。',
    ],
    compose: [
      '請依據【目前編輯內容】與以下創作指示，撰寫可直接放入正文的遊戲劇本內容。',
      '只輸出劇本內容，不要加開場白、詢問句或說明。',
    ],
    outline:
      '請為目前章節規劃精簡清晰的遊戲劇本大綱（條列式，逐一列出場景，涵蓋玩家目標、衝突轉折、關鍵選擇與結果）。',
    enhanceOutline:
      '請強化並優化以下章節大綱，補強玩家目標、衝突、關鍵選擇的後果與結尾鉤子，保持條列精簡好讀。',
    critique:
      '請擔任專業遊戲編劇，從「玩家目標與場景節奏」、「台詞與角色口吻」、「選擇與後果」、「設定與旗標連貫性」四個面向審閱目前內容。',
    polish: '請潤飾以下選取段落，讓台詞更口語、更符合角色口吻，演出指示更具體，保留原本的意思。',
    expand: '請擴寫以下選取段落，補上更具體的演出指示、往返台詞或玩家選擇，讓場景更完整。',
    shorten: '請精簡以下選取段落，保留關鍵台詞、玩家目標與選項結果，去除冗詞與重複的演出。',
    rewrite: '請換一種更有張力的方式改寫以下選取段落，保持核心意思與設定不變。',
    directorPlot: [
      '請為目前進度規劃接下來的劇情與關卡走向。',
      '請用 `offer_choices` 提供 3 個有差異的方案讓作者點擊挑選，說明各方案的玩家目標、關鍵選擇與後果；若已有明確脈絡，也可以搭配 `propose_chapters` 建議章節。',
    ],
    directorReview:
      '請特別檢查：是否仍有小說式敘述段落、台詞是否口語並能區分角色、玩家目標與選項後果是否清楚。',
    directorConsistency: '也請檢查旗標名稱、選項結果與後續場景是否互相矛盾。',
  },
};

const SCREENPLAY: WritingFormatProfile = {
  id: 'screenplay',
  nameKey: 'writing.formatScreenplay',
  descKey: 'writing.formatScreenplayDesc',
  promptName: '影視劇本',
  bodySpec: buildBodySpec(
    '影視劇本',
    [
      '### 場 1｜內景｜地點｜日',
      '- 登場：角色名單',
      '△ 動作與畫面描述',
      '角色名（情緒或動作）：台詞',
      '角色名（OS）：內心獨白',
      '角色名（VO）：畫外音或旁白',
    ],
    [
      '場景標題依序寫場次、內景或外景、地點、日或夜；時間或地點改變就換場。',
      '「△」只寫觀眾看得到或聽得到的動作與畫面，不寫心理描寫與背景解說；內心想法用 OS 或動作表現。',
      '台詞要口語、符合角色身分；不同角色的用詞與語氣要能區分。',
    ],
  ),
  bodyReminder: '輸出必須符合【正文格式：影視劇本】，不要寫成小說敘述。',
  loreHint: SCRIPT_LORE_HINT,
  chapterSynopsisHint: '各章的 `synopsis` 請寫明主要場次、角色目標、衝突與轉折。',
  styleAspects: '台詞語氣、角色口吻的差異、場景節奏、畫面調性與應避免的寫法；不必重複說明劇本格式',
  actions: {
    continue: [
      '請接續【目前編輯內容】的結尾往下寫：先完成尚未結束的場次，再寫 1～2 場新的戲，保持角色口吻與設定集細節一致。',
      '場次編號請接續前文。請只輸出劇本內容，不要重複原文結尾，也不要加上開場白或結語說明。',
    ],
    draft: [
      '請依據【本章大綱 / 備註】撰寫這一章的影視劇本初稿（約 3～5 場戲），並與設定集及前一章的劇情保持連貫。',
      '若尚未填寫大綱，請依作品簡介與目前脈絡合理起草。請直接輸出劇本內容，不要加多餘說明。',
    ],
    compose: [
      '請依據【目前編輯內容】與以下創作指示，撰寫可直接放入正文的影視劇本內容。',
      '只輸出劇本內容，不要加開場白、詢問句或說明。',
    ],
    outline:
      '請為目前章節規劃精簡清晰的分場大綱（條列式，逐場列出地點、角色目標、衝突轉折與結尾鉤子）。',
    enhanceOutline: '請強化並優化以下分場大綱，補強衝突、轉折與結尾鉤子，保持條列精簡好讀。',
    critique:
      '請擔任專業編劇，從「場次節奏與結構」、「台詞與角色口吻」、「畫面與動作」、「設定連貫性」四個面向審閱目前內容。',
    polish: '請潤飾以下選取段落，讓台詞更口語、更符合角色口吻，動作與畫面更具體，保留原本的意思。',
    expand: '請擴寫以下選取段落，補上更具體的動作、畫面或往返台詞，讓這場戲更完整。',
    shorten: '請精簡以下選取段落，保留關鍵台詞與情緒張力，去除冗詞與重複的動作描述。',
    rewrite: '請換一種更有張力的方式改寫以下選取段落，保持核心意思與設定不變。',
    directorPlot: [
      '請為目前進度規劃接下來的劇情走向。',
      '請用 `offer_choices` 提供 3 個有差異的劇情方案讓作者點擊挑選，說明各方案的角色目標、衝突與轉折；若已有明確脈絡，也可以搭配 `propose_chapters` 建議章節。',
    ],
    directorReview: '請特別檢查：是否仍有小說式敘述段落、台詞是否口語並能區分角色、動作是否能實際拍攝。',
    directorConsistency: '',
  },
};

/** 依介面顯示順序排列。 */
export const WRITING_FORMATS: readonly WritingFormatProfile[] = [PROSE, GAME_SCRIPT, SCREENPLAY];

/** 取得格式設定；缺值或未知格式視為一般文稿。 */
export function getWritingFormat(format?: WritingWorkFormat | null): WritingFormatProfile {
  return WRITING_FORMATS.find((profile) => profile.id === format) ?? PROSE;
}

export function isScriptFormat(format?: WritingWorkFormat | null): boolean {
  return getWritingFormat(format).bodySpec !== null;
}

export interface WritingStylePreset {
  id: string;
  label: string;
  prompt: string;
  formats: readonly WritingWorkFormat[];
}

const SCRIPT_FORMATS: readonly WritingWorkFormat[] = ['game_script', 'screenplay'];

export const WRITING_STYLE_PRESETS: readonly WritingStylePreset[] = [
  {
    id: 'novel',
    label: '小說敘事',
    prompt: '使用繁體中文與第三人稱限知視角敘事，注重場景感官細節、角色心理與節奏張力；避免過度說教與重複用詞。',
    formats: ['prose'],
  },
  {
    id: 'light-novel',
    label: '輕小說對話',
    prompt: '使用繁體中文，語氣生動明快，以角色對話推動情節，善用鮮明語氣與適度幽默感，段落短小易讀。',
    formats: ['prose'],
  },
  {
    id: 'essay',
    label: '散文隨筆',
    prompt: '使用繁體中文，文字溫潤克制、具畫面感與餘韻，自然連結觀察與感悟，避免浮誇修辭。',
    formats: ['prose'],
  },
  {
    id: 'column',
    label: '技術 / 知識專欄',
    prompt: '使用繁體中文，結構清晰、論點明確，善用小標題與具體範例說明抽象概念，兼顧專業度與可讀性。',
    formats: ['prose'],
  },
  {
    id: 'script-historical',
    label: '歷史正劇',
    prompt: '使用繁體中文，台詞淺白而帶時代感，人物稱謂、官職與年代符合史實，不使用現代流行語；虛構的情節標註［虛構］。',
    formats: SCRIPT_FORMATS,
  },
  {
    id: 'script-adventure',
    label: '熱血冒險',
    prompt: '使用繁體中文，台詞明快有活力，善用同伴之間的吐槽與鼓勵；衝突直接，場景節奏緊湊。',
    formats: SCRIPT_FORMATS,
  },
  {
    id: 'script-suspense',
    label: '懸疑推理',
    prompt: '使用繁體中文，台詞克制、話中有話；線索分散在對話與場景中，不直接說破，每個場景結尾留下疑問。',
    formats: SCRIPT_FORMATS,
  },
];

export function getStylePresets(format: WritingWorkFormat): WritingStylePreset[] {
  return WRITING_STYLE_PRESETS.filter((preset) => preset.formats.includes(format));
}
