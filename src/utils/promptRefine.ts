/** 「AI 潤飾」的對象：正向或反向提示詞。 */
export type RefineTarget = 'positive' | 'negative';

export interface RefineInput {
  target: RefineTarget;
  prompt: string;
  negativePrompt: string;
  /** 已加入的參考圖數量；大於 0 時正向提示詞以編輯指令處理。 */
  referenceCount: number;
}

export interface RefineRequest {
  system: string;
  user: string;
  maxTokens: number;
}

/** 反向提示詞最多保留的項目數；使用者原本列得很多時，改以原本的數量加上可新增的數量為準。 */
export const NEGATIVE_MAX_ITEMS = 20;

/** 改寫反向提示詞時，模型可以另外新增的項目數。 */
export const NEGATIVE_REWRITE_EXTRA_ITEMS = 6;

const POSITIVE_SYSTEM =
  'You are an expert text-to-image prompt writer for Qwen-Image-2.1. Expand the user idea into a vivid, detailed English image generation prompt with subject, lighting, composition, and style. Output ONLY the refined prompt text without quotes, markdown, or explanation.';

// 小模型會照抄規則中的句型，只給「換衣服」的範例時，會連「換人但保留衣服」也寫成換衣服，
// 所以換衣服、換人、對調圖片順序各給一個範例。
const EDIT_EXAMPLES_MULTIPLE = [
  'Examples:',
  '把第一張圖的人換成第二張圖的衣服 => Change the outfit of the person in the first image to the outfit from the second image. Keep everything else unchanged.',
  '把第一張圖的人換成第二張圖的人，衣服保留 => Replace the person in the first image with the person from the second image, preserving the original outfit. Keep everything else unchanged.',
  '讓第二張圖的人穿上第一張圖的衣服 => Change the outfit of the person in the second image to the outfit from the first image. Keep everything else unchanged.',
];

// 只有一張圖時不可提到「第一張圖的人」，否則整張圖的修改會被寫成只改人物。
const EDIT_EXAMPLE_SINGLE = [
  'Example:',
  "把他的衣服換成西裝 => Change the person's outfit to a suit. Keep everything else unchanged.",
];

function editSystem(referenceCount: number): string {
  const multiple = referenceCount > 1;
  return [
    'You are an expert image-editing prompt writer for Qwen-Image-2.1. Rewrite the user request into one precise English editing instruction of at most 80 words.',
    'Rules:',
    multiple
      ? `- The user uploaded ${referenceCount} images. Refer to them by order, such as "the first image" and "the second image", and follow the order the user gave.`
      : '- The user uploaded one image. Refer to it as "the image".',
    '- You cannot see the images. Do not describe or assume anything the user did not mention.',
    '- Make only the changes the user asked for, and name exactly what changes and what it changes into.',
    '- Changing clothes, hair, or accessories does not replace the person.',
    '- When the user changes the art style of the whole picture, write "Change the art style of the entire image to ...".',
    '- State what the user asked to keep, then end with "Keep everything else unchanged."',
    '- Keep text that should appear in the picture in its original language, inside double quotes.',
    ...(multiple ? EDIT_EXAMPLES_MULTIPLE : EDIT_EXAMPLE_SINGLE),
    'Output ONLY the editing instruction, without markdown or explanation.',
  ].join('\n');
}

// 小模型會一直列舉衣物、家具等物件直到長度上限，所以限制項目數與可列的類別，並附上範例。
const NEGATIVE_SUGGEST_SYSTEM = [
  'You are an expert image generation prompt engineer. Given the positive image prompt, write an English negative prompt of 10 to 15 short comma-separated items: things that would make this picture worse.',
  'Rules:',
  '- List only image quality defects, anatomy errors (only if people or animals appear), and art styles that conflict with the positive prompt.',
  '- If the positive prompt asks for a look, such as film grain, blur, or black and white, do not list that look.',
  '- Do not list good qualities such as "detailed" or "sharp", and do not list objects, clothing, furniture, or scenery.',
  '- Do not repeat an item. Stop after 15 items.',
  'Example for a realistic portrait: blurry, low quality, jpeg artifacts, bad anatomy, deformed hands, extra fingers, distorted face, cartoon, anime, 3d render, watermark, signature',
  'Output ONLY the comma-separated list, without quotes, markdown, or explanation.',
].join('\n');

// 反向提示詞直接寫出不要的東西；寫成「no glasses」會變成雙重否定。
const NEGATIVE_REWRITE_SYSTEM = [
  'You are an expert image generation prompt engineer. The user lists what to avoid in a picture. Rewrite it as an English negative prompt of short comma-separated items.',
  'Rules:',
  '- Translate every item the user listed and put them first. Keep all of them, even when the list is long.',
  '- A negative prompt names the unwanted thing itself: write "glasses", never "no glasses" or "without glasses".',
  `- After the user items, add at most ${NEGATIVE_REWRITE_EXTRA_ITEMS} new related image quality defects. Do not add objects, clothing, furniture, or scenery the user did not list.`,
  '- Do not repeat an item.',
  'Example: for "不要帽子，模糊" write: hat, blurry, out of focus, low quality, jpeg artifacts',
  'Output ONLY the comma-separated list, without quotes, markdown, or explanation.',
].join('\n');

/** 組成潤飾請求；沒有可潤飾的內容時回傳 null。反向提示詞留空時，依正向提示詞產生建議。 */
export function buildRefineRequest(input: RefineInput): RefineRequest | null {
  const prompt = input.prompt.trim();
  const negativePrompt = input.negativePrompt.trim();
  if (input.target === 'negative') {
    if (negativePrompt) {
      // 使用者原本列得很多時放寬上限，避免後面的項目被切掉。
      const maxTokens = Math.max(180, splitItems(negativePrompt).length * 12);
      return { system: NEGATIVE_REWRITE_SYSTEM, user: negativePrompt, maxTokens };
    }
    return prompt ? { system: NEGATIVE_SUGGEST_SYSTEM, user: prompt, maxTokens: 180 } : null;
  }
  if (!prompt) return null;
  return {
    system: input.referenceCount > 0 ? editSystem(input.referenceCount) : POSITIVE_SYSTEM,
    user: prompt,
    maxTokens: 300,
  };
}

function splitItems(text: string): string[] {
  return text
    .split(/[,，、;；\n]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * 使用者已經寫成英文的反向項目，整理時直接保留，因為模型遇到長清單時可能漏掉。
 * 排除「no hat」這類否定寫法與整句說明，它們要由模型改寫。
 */
function ownEnglishItems(original: string): string[] {
  return splitItems(original).filter(
    (item) =>
      /^[\x20-\x7e]+$/.test(item) &&
      item.split(/\s+/).length <= 4 &&
      !/\b(?:no|not|without|avoid|never|don't|remove)\b/i.test(item),
  );
}

/** 補回使用者的英文項目，並移除重複項目與過長的部分；`truncated` 表示回覆在長度上限被切斷，最後一項可能不完整。 */
function tidyNegativePrompt(text: string, original: string, truncated: boolean): string {
  const reply = splitItems(text);
  if (truncated && reply.length > 1) reply.pop();
  if (reply.length === 0) return '';
  const items = [...ownEnglishItems(original), ...reply];
  const seen = new Set<string>();
  const unique = items.filter((item) => {
    const key = item.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  // 模型不一定把翻譯後的使用者項目排在前面，所以要留下可新增的數量，才不會切掉它們。
  const limit = Math.max(
    NEGATIVE_MAX_ITEMS,
    splitItems(original).length + NEGATIVE_REWRITE_EXTRA_ITEMS,
  );
  return unique.slice(0, limit).join(', ').replace(/\.$/, '');
}

/** 去除包住整段文字的引號；只出現在結尾的引號屬於畫面文字（例如 to "深夜食堂"），要保留。 */
function stripOuterQuotes(text: string): string {
  const quote = text.charAt(0);
  const wrapped =
    text.length > 1 &&
    ['"', "'", '`'].includes(quote) &&
    text.endsWith(quote) &&
    !text.slice(1, -1).includes(quote);
  return wrapped ? text.slice(1, -1).trim() : text;
}

/** 整理模型的回覆，去除思考內容與外層引號；沒有有效內容時回傳空字串。 */
export function cleanRefinedPrompt(
  raw: string,
  input: Pick<RefineInput, 'target' | 'negativePrompt'>,
  finishReason?: string | null,
): string {
  const answer = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  // Qwen4 偶爾會把結果包成工具呼叫（<invoke><parameter name="prompt">…），只取其中的內容。
  const wrapped = /<parameter\b[^>]*>([\s\S]*?)<\/parameter>/i.exec(answer);
  const text = stripOuterQuotes((wrapped ? wrapped[1] : answer).trim());
  return input.target === 'negative'
    ? tidyNegativePrompt(text, input.negativePrompt, finishReason === 'length')
    : text;
}
