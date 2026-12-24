import { ImageMetadataPayload } from './imageEncoding';

export interface ImageStylePreset {
  id: string;
  label: string;
  promptSuffix: string;
  negativeSuffix?: string;
}

export interface ImageNegativeStylePreset {
  id: string;
  label: string;
  suffix: string;
}

export const IMAGE_NEGATIVE_STYLE_PRESETS: ImageNegativeStylePreset[] = [
  {
    id: 'general-quality',
    label: '通用畫質修正',
    suffix: 'blurry, lowres, low quality, jpeg artifacts, worst quality, noisy, grainy',
  },
  {
    id: 'portrait-anatomy',
    label: '人像與手部修正',
    suffix: 'bad anatomy, bad hands, extra fingers, missing fingers, fused fingers, deformed face, cross-eyed, extra limbs',
  },
  {
    id: 'no-text-watermark',
    label: '去除文字與浮水印',
    suffix: 'text, watermark, signature, logo, username, caption, subtitle, border, frame',
  },
  {
    id: 'avoid-anime-2d',
    label: '避開動漫 / 2D 插畫',
    suffix: 'anime, cartoon, illustration, cel shading, 2d, flat vector, comic, lineart',
  },
  {
    id: 'avoid-3d-cg',
    label: '避開 3D / 塑膠感',
    suffix: '3d render, cgi, plastic skin, doll-like, airbrushed, overly smooth, unreal engine',
  },
  {
    id: 'avoid-photo',
    label: '避開寫實攝影風',
    suffix: 'photorealistic, photograph, camera, raw photo, lens flare, film grain',
  },
  {
    id: 'clean-composition',
    label: '精簡乾淨構圖',
    suffix: 'cluttered background, messy, cropped, out of frame, tilted horizon, duplicate, distorted perspective',
  },
  {
    id: 'natural-color',
    label: '避開過曝與失真色彩',
    suffix: 'oversaturated, overexposed, underexposed, harsh shadow, neon glare, washed out, muddy colors',
  },
];

export const IMAGE_STYLE_PRESETS: ImageStylePreset[] = [
  {
    id: 'cinematic',
    label: '電影質感寫實',
    promptSuffix: 'cinematic photography, dramatic natural lighting, 35mm lens, shallow depth of field, sharp focus, rich texture',
    negativeSuffix: 'blurry, lowres, oversaturated, plastic skin, watermark',
  },
  {
    id: 'anime',
    label: '日系精緻動漫',
    promptSuffix: 'high-quality anime illustration, clean lineart, vibrant cel shading, expressive eyes, detailed background',
    negativeSuffix: '3d render, photo, blurry, extra fingers, bad anatomy',
  },
  {
    id: 'cyberpunk',
    label: '賽博龐克霓虹',
    promptSuffix: 'cyberpunk neon city, wet reflective pavement, volumetric fog, teal and magenta rim lighting, futuristic sci-fi',
    negativeSuffix: 'washed out, dull colors, lowres, text artifact',
  },
  {
    id: 'product',
    label: '極簡商業攝影',
    promptSuffix: 'minimalist studio product photography, softbox lighting, clean seamless backdrop, crisp reflections, commercial 8k',
    negativeSuffix: 'cluttered background, harsh shadow, noisy, distorted',
  },
  {
    id: 'watercolor',
    label: '手繪水彩插畫',
    promptSuffix: 'delicate watercolor painting on textured cold-press paper, soft pigment bleeding, airy composition, storybook art',
    negativeSuffix: 'digital plastic, harsh neon, heavy black outline, noisy',
  },
  {
    id: 'architecture',
    label: '建築室內美學',
    promptSuffix: 'architectural visualization, warm sunlight rays, timber and concrete textures, balanced wide-angle perspective',
    negativeSuffix: 'warped lines, tilted horizon, cluttered, lowres',
  },
  {
    id: 'isometric',
    label: '3D 等距模型',
    promptSuffix: 'cute isometric 3d diorama, clay and matte plastic material, soft global illumination, clean pastel palette',
    negativeSuffix: 'flat 2d, messy noise, blurry edges, dark muddy shadows',
  },
  {
    id: 'oil-painting',
    label: '油畫印象筆觸',
    promptSuffix: 'expressive impasto oil painting, visible canvas brushstrokes, warm golden hour palette, museum fine art style',
    negativeSuffix: 'smooth digital airbrush, flat vector, watermark',
  },
];

export function generateRandomSeed(): number {
  return Math.floor(Math.random() * 2_147_483_646) + 1;
}

function appendPromptTerms(current: string, suffix: string): string {
  const trimmedCurrent = current.trim();
  const trimmedSuffix = suffix.trim();
  if (!trimmedSuffix) return trimmedCurrent;
  if (!trimmedCurrent) return trimmedSuffix;
  return trimmedCurrent.toLowerCase().includes(trimmedSuffix.toLowerCase())
    ? trimmedCurrent
    : `${trimmedCurrent}, ${trimmedSuffix}`;
}

/** 套用風格詞彙，避免重複堆疊相同修飾詞 */
export function applyStylePreset(
  prompt: string,
  negativePrompt: string,
  preset: ImageStylePreset
): { prompt: string; negativePrompt: string } {
  return {
    prompt: appendPromptTerms(prompt, preset.promptSuffix),
    negativePrompt: appendPromptTerms(negativePrompt, preset.negativeSuffix || ''),
  };
}

/** 套用反向風格詞彙至反向提示詞，避免重複堆疊相同修飾詞 */
export function applyNegativeStylePreset(
  negativePrompt: string,
  preset: ImageNegativeStylePreset
): string {
  return appendPromptTerms(negativePrompt, preset.suffix);
}

/** 拆解多行批次佇列 Prompt，去除空行與多餘空白 */
export function parseBatchQueuePrompts(rawText: string): string[] {
  return rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** 決定本次請求的基準 Seed 與每張圖片個別實際 Seed（確保批次生成每張可追溯） */
export function resolveBatchSeeds(
  seedInput: string,
  seedLocked: boolean,
  count: number
): { baseSeed: number; seeds: number[] } {
  const safeCount = Math.max(1, Math.trunc(count || 1));
  const trimmed = seedInput.trim();
  const parsed = trimmed ? parseInt(trimmed, 10) : NaN;
  const baseSeed =
    seedLocked && Number.isFinite(parsed) && parsed >= 0
      ? parsed
      : !seedLocked && trimmed && Number.isFinite(parsed) && parsed >= 0
      ? parsed
      : generateRandomSeed();

  const seeds = Array.from({ length: safeCount }, (_, idx) => baseSeed + idx);
  return { baseSeed, seeds };
}

export function formatPngInfoSummary(meta: ImageMetadataPayload): string {
  const parts = [
    `模型：${meta.modelName || '未知'}`,
    `尺寸：${meta.size}`,
    `步數：${meta.steps}`,
  ];
  if (meta.seed !== undefined && meta.seed !== null) {
    parts.push(`Seed：${meta.seed}`);
  }
  if (meta.guidanceScale > 1) {
    parts.push(`CFG：${meta.guidanceScale}`);
  }
  if (meta.loras.length > 0) {
    parts.push(`LoRA：${meta.loras.map((l) => `${l.name}:${l.scale}`).join(', ')}`);
  }
  return parts.join(' · ');
}
