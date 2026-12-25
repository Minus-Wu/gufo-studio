import {
  LoreCategory,
  PendingCodeToChat,
  WritingChapter,
  WritingLoreEntry,
  WritingWorkDetail,
} from '../types';
import { estimateTextTokens } from './chatHelpers';
import { LORE_CATEGORY_KEYS } from './writingHelpers';

export type WritingAiAction =
  | 'continue'
  | 'draft_from_synopsis'
  | 'outline'
  | 'extract_lore'
  | 'critique'
  | 'polish'
  | 'expand'
  | 'shorten'
  | 'rewrite'
  | 'custom';

export interface WritingAiContextOptions {
  includeProjectInstructions: boolean;
  includeWorkMeta: boolean;
  includeLore: boolean;
  includePrevChapter: boolean;
  includeCurrentChapter: boolean;
  /** null 代表帶入全部設定卡；陣列代表僅帶入指定 ID。 */
  selectedLoreIds: string[] | null;
}

export const DEFAULT_WRITING_AI_CONTEXT: WritingAiContextOptions = {
  includeProjectInstructions: true,
  includeWorkMeta: true,
  includeLore: true,
  includePrevChapter: true,
  includeCurrentChapter: true,
  selectedLoreIds: null,
};

export interface WritingStylePreset {
  id: string;
  label: string;
  prompt: string;
}

export const WRITING_STYLE_PRESETS: readonly WritingStylePreset[] = [
  {
    id: 'novel',
    label: '小說敘事',
    prompt: '使用繁體中文與第三人稱限知視角敘事，注重場景感官細節、角色心理與節奏張力；避免過度說教與重複用詞。',
  },
  {
    id: 'light-novel',
    label: '輕小說對話',
    prompt: '使用繁體中文，語氣生動明快，以角色對話推動情節，善用鮮明語氣與適度幽默感，段落短小易讀。',
  },
  {
    id: 'essay',
    label: '散文隨筆',
    prompt: '使用繁體中文，文字溫潤克制、具畫面感與餘韻，自然連結觀察與感悟，避免浮誇修辭。',
  },
  {
    id: 'column',
    label: '技術 / 知識專欄',
    prompt: '使用繁體中文，結構清晰、論點明確，善用小標題與具體範例說明抽象概念，兼顧專業度與可讀性。',
  },
] as const;

const LORE_LABELS: Record<LoreCategory, string> = {
  character: '角色',
  location: '地點',
  world: '世界觀',
  outline: '大綱',
  note: '筆記',
};

const MAX_PREV_CHAPTER_TAIL = 900;
const MAX_CURRENT_CHAPTER_CHARS = 8000;

/** 偵測本章文字或大綱中提及的設定卡 ID（比對標題與逗號分隔別名）。 */
export function findMentionedLoreIds(lore: WritingLoreEntry[], text: string): Set<string> {
  const result = new Set<string>();
  const hay = text.toLowerCase();
  if (!hay.trim()) return result;

  for (const entry of lore) {
    const terms = [
      entry.title.trim(),
      ...entry.aliases
        .split(/[,，、]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ].filter((t) => t.length >= 1);

    if (terms.some((term) => hay.includes(term.toLowerCase()))) {
      result.add(entry.id);
    }
  }
  return result;
}

/** 長章節保留開頭與結尾，避免無上限撐爆對話引擎的 context。 */
function trimChapterText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const headLen = Math.floor(maxChars * 0.25);
  const tailLen = maxChars - headLen;
  return `${trimmed.slice(0, headLen)}\n\n…（中段已節錄省略）…\n\n${trimmed.slice(-tailLen)}`;
}

export function buildWritingSystemPrompt(params: {
  projectInstructions?: string;
  detail: WritingWorkDetail;
  activeChapter: WritingChapter | null;
  prevChapter: WritingChapter | null;
  contextOptions: WritingAiContextOptions;
}): { systemPrompt: string; estimatedTokens: number } {
  const { projectInstructions = '', detail, activeChapter, prevChapter, contextOptions } = params;
  const blocks: string[] = [
    '你是「Gufo Studio 文本創作工作台」中的專業寫作協作夥伴，協助作者構思、續寫、潤飾、審稿與維護設定集。',
    '除非作者另有指示，一律使用繁體中文（台灣）回覆。',
  ];

  if (contextOptions.includeProjectInstructions && projectInstructions.trim()) {
    blocks.push(`【專案指示】\n${projectInstructions.trim()}`);
  }

  if (contextOptions.includeWorkMeta) {
    const metaLines: string[] = [
      `標題：${detail.work.title}`,
      `類型：${detail.work.kind === 'book' ? '多章節作品' : '單篇文稿'}`,
    ];
    if (detail.work.tags.length > 0) {
      metaLines.push(`標籤：${detail.work.tags.join('、')}`);
    }
    if (detail.work.summary.trim()) {
      metaLines.push(`簡介：${detail.work.summary.trim()}`);
    }
    if (detail.work.stylePrompt?.trim()) {
      metaLines.push(`寫作風格與創作要求：\n${detail.work.stylePrompt.trim()}`);
    }
    blocks.push(`【作品資訊】\n${metaLines.join('\n')}`);
  }

  if (contextOptions.includeLore && detail.lore.length > 0) {
    const selectedSet =
      contextOptions.selectedLoreIds === null
        ? null
        : new Set(contextOptions.selectedLoreIds);
    const chosen = detail.lore.filter((l) => !selectedSet || selectedSet.has(l.id));
    if (chosen.length > 0) {
      const loreText = chosen
        .map((entry) => {
          const aliasPart = entry.aliases.trim() ? `（別名：${entry.aliases.trim()}）` : '';
          const body = entry.content.trim() || '（尚未填寫細節）';
          return `- [${LORE_LABELS[entry.category]}] ${entry.title}${aliasPart}：${body}`;
        })
        .join('\n');
      blocks.push(`【相關設定集】\n${loreText}`);
    }
  }

  if (contextOptions.includePrevChapter && prevChapter && detail.work.kind === 'book') {
    const parts: string[] = [`標題：${prevChapter.title}`];
    if (prevChapter.synopsis.trim()) {
      parts.push(`大綱：${prevChapter.synopsis.trim()}`);
    }
    if (prevChapter.content.trim()) {
      const tail =
        prevChapter.content.trim().length > MAX_PREV_CHAPTER_TAIL
          ? `…${prevChapter.content.trim().slice(-MAX_PREV_CHAPTER_TAIL)}`
          : prevChapter.content.trim();
      parts.push(`結尾銜接：\n${tail}`);
    }
    blocks.push(`【前一章銜接】\n${parts.join('\n')}`);
  }

  if (contextOptions.includeCurrentChapter && activeChapter) {
    const parts: string[] = [];
    if (detail.work.kind === 'book') {
      parts.push(`章節標題：${activeChapter.title}`);
    }
    if (activeChapter.synopsis.trim()) {
      parts.push(`本章大綱 / 備註：\n${activeChapter.synopsis.trim()}`);
    }
    if (activeChapter.content.trim()) {
      parts.push(`目前正文：\n${trimChapterText(activeChapter.content, MAX_CURRENT_CHAPTER_CHARS)}`);
    } else {
      parts.push('目前正文：（空白）');
    }
    blocks.push(`【目前編輯內容】\n${parts.join('\n\n')}`);
  }

  const systemPrompt = blocks.join('\n\n');
  return { systemPrompt, estimatedTokens: estimateTextTokens(systemPrompt) };
}

export function buildWritingActionPrompt(
  action: WritingAiAction,
  selectionText: string,
  customInstruction?: string,
): string {
  const selected = selectionText.trim();
  const extra = customInstruction?.trim() ?? '';

  switch (action) {
    case 'continue':
      return [
        '請直接接續【目前編輯內容】的最後一段往下續寫約 400～700 字，保持一致的視角、語氣與設定集細節。',
        '請只輸出續寫的正文內容，不要重複原文結尾，也不要加上開場白或結語說明。',
        extra && `補充要求：${extra}`,
      ]
        .filter(Boolean)
        .join('\n');
    case 'draft_from_synopsis':
      return [
        '請依據【本章大綱 / 備註】撰寫這一章的正文初稿（約 600～1000 字），並與設定集及前一章保持連貫。',
        '若尚未填寫大綱，請依作品簡介與目前脈絡合理起草。請直接輸出正文內容，不要加多餘說明。',
        extra && `補充要求：${extra}`,
      ]
        .filter(Boolean)
        .join('\n');
    case 'outline':
      return [
        '請為目前章節規劃清晰的劇情大綱／段落結構，包含：場景目標、衝突或轉折點、結尾鉤子（條列式精簡呈現）。',
        extra && `補充要求：${extra}`,
      ]
        .filter(Boolean)
        .join('\n');
    case 'extract_lore':
      return [
        '請從【目前編輯內容】中整理出值得加入「設定集」的重要角色、地點、名詞或規則。',
        '每筆請以「標題：...」與「分類：角色/地點/世界觀/大綱/筆記」格式簡明條列，方便直接存為設定卡。',
      ].join('\n');
    case 'critique':
      return [
        '請擔任專業編輯，從「節奏與結構」、「人物與對話」、「文筆與畫面感」、「設定連貫性」四個面向審閱目前內容，並提供具體可執行的改寫建議。',
        extra && `特別關注：${extra}`,
      ]
        .filter(Boolean)
        .join('\n');
    case 'polish':
      return [
        '請潤飾以下選取段落，提升文筆流暢度、精準度與畫面感，保留原本的意思與視角。',
        '請只輸出潤飾後的段落文字，不要加說明或引號。',
        extra && `補充要求：${extra}`,
        `【選取段落】\n${selected}`,
      ]
        .filter(Boolean)
        .join('\n\n');
    case 'expand':
      return [
        '請擴寫以下選取段落，補上更具體的動作、環境感官、心理描寫或對話細節，讓節奏更豐滿。',
        '請只輸出擴寫後的段落文字，不要加說明。',
        extra && `補充要求：${extra}`,
        `【選取段落】\n${selected}`,
      ]
        .filter(Boolean)
        .join('\n\n');
    case 'shorten':
      return [
        '請精簡以下選取段落，保留核心資訊與情緒張力，去除冗詞與重複句型。',
        '請只輸出精簡後的段落文字，不要加說明。',
        extra && `補充要求：${extra}`,
        `【選取段落】\n${selected}`,
      ]
        .filter(Boolean)
        .join('\n\n');
    case 'rewrite':
      return [
        extra
          ? `請依以下指示改寫選取段落：${extra}`
          : '請換一種更生動有力的表達方式改寫以下選取段落，保持核心意思與設定不變。',
        '請只輸出改寫後的段落文字，不要加說明。',
        `【選取段落】\n${selected}`,
      ].join('\n\n');
    case 'custom':
    default:
      if (selected) {
        return `${extra}\n\n【目前選取段落】\n${selected}`;
      }
      return extra;
  }
}

/** 打包作品設定與目前章節／選段，送到主「對話」頁繼續深度討論或使用工具。 */
export function formatWritingForChat(
  detail: WritingWorkDetail,
  chapter: WritingChapter | null,
  selectionText: string,
): Omit<PendingCodeToChat, 'id'> {
  const isBook = detail.work.kind === 'book';
  const fileBase = isBook && chapter ? `${detail.work.title}-${chapter.title}` : detail.work.title;
  const contentLines: string[] = [`# ${detail.work.title}`];
  if (detail.work.summary.trim()) contentLines.push(`簡介：${detail.work.summary.trim()}`);
  if (detail.work.stylePrompt?.trim()) {
    contentLines.push(`寫作風格：${detail.work.stylePrompt.trim()}`);
  }
  if (chapter) {
    contentLines.push(isBook ? `\n## ${chapter.title}` : '\n## 正文');
    if (chapter.synopsis.trim()) contentLines.push(`> 大綱：${chapter.synopsis.trim()}\n`);
    contentLines.push(chapter.content.trim() || '（空白）');
  }

  const rawText = contentLines.join('\n');
  const trimmedSel = selectionText.trim();
  const prompt = trimmedSel
    ? `我正在創作「${detail.work.title}」${isBook && chapter ? `的《${chapter.title}》` : ''}，請協助討論並改進以下段落：\n\n> ${trimmedSel.replace(/\n/g, '\n> ')}`
    : `我正在創作「${detail.work.title}」${isBook && chapter ? `的《${chapter.title}》` : ''}，請先閱讀附件內容並與我討論後續方向。`;

  return {
    prompt,
    attachments: [
      {
        id: `writing-${Date.now()}`,
        name: `${fileBase}.md`,
        mimeType: 'text/markdown',
        size: rawText.length,
        content: rawText,
      },
    ],
  };
}

/** 從 AI 回覆萃取簡單的設定卡草稿（分類、標題與內文）。 */
export function parseExtractedLoreDraft(
  aiText: string,
  fallbackTitle: string,
): { category: LoreCategory; title: string; aliases: string; content: string } {
  const text = aiText.trim();
  let category: LoreCategory = 'note';
  let title = fallbackTitle.trim() || 'AI 整理設定';
  let aliases = '';

  const catMatch = /(?:分類|類別)[：:]\s*(角色|地點|世界觀|大綱|筆記)/.exec(text);
  if (catMatch) {
    const map: Record<string, LoreCategory> = {
      角色: 'character',
      地點: 'location',
      世界觀: 'world',
      大綱: 'outline',
      筆記: 'note',
    };
    category = map[catMatch[1]] ?? 'note';
  } else if (text.includes('角色')) {
    category = 'character';
  }

  const titleMatch = /^(?:#{1,4}\s*|\*\*|-\s*)?(?:標題|名稱)[：:]\s*(.+?)(?:\*\*)?$/m.exec(text);
  const headingMatch = /^#{1,3}\s+(.+)$/m.exec(text);
  if (titleMatch?.[1]?.trim()) {
    title = titleMatch[1].trim().slice(0, 60);
  } else if (headingMatch?.[1]?.trim()) {
    title = headingMatch[1].trim().slice(0, 60);
  }

  const aliasMatch = /(?:別名|關鍵字)[：:]\s*(.+)$/m.exec(text);
  if (aliasMatch?.[1]?.trim()) {
    aliases = aliasMatch[1].trim().slice(0, 80);
  }

  return { category, title, aliases, content: text };
}

export { LORE_CATEGORY_KEYS };
