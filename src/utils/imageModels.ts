import { ImageModelProfile, ImageServerConfig, ModelFamily } from '../types';

export interface ImageSizePreset {
  value: string;
  label: string;
}

export interface ImageFamilyCard {
  id: ModelFamily;
  title: string;
  subtitle: string;
  badge: string;
  requiredExtension: string | null;
  defaultSteps: number;
  defaultServedName: string;
  managedId: string | null;
  licenseNote?: string;
}

export const IMAGE_FAMILY_CARDS: ImageFamilyCard[] = [
  {
    id: 'qwen-image-2.1-turbo',
    title: 'Qwen-Image-2.1-Turbo（推薦並存）',
    subtitle: '8 步極速生成與多圖編輯 · 內建 qwen_image_21 引擎 · 約 32.5 GB',
    badge: '內建 · 8 步 · Diffusers',
    requiredExtension: 'qwen_image_21',
    defaultSteps: 8,
    defaultServedName: 'Qwen-Image-2.1-Turbo',
    managedId: 'qwen-image-2.1-turbo',
    licenseNote: 'Qwen Research License（非商業用途）',
  },
  {
    id: 'qwen-image-2.1',
    title: 'Qwen-Image-2.1 標準版',
    subtitle: '40 步高畫質生成與編輯 · 支援社群微調 Diffusers 目錄 · 約 33.1 GB',
    badge: '內建 · 40 步 · Diffusers',
    requiredExtension: 'qwen_image_21',
    defaultSteps: 40,
    defaultServedName: 'Qwen-Image-2.1',
    managedId: 'qwen-image-2.1',
    licenseNote: 'Qwen Research License（非商業用途）',
  },
  {
    id: 'flux-klein',
    title: 'FLUX.2 / 3 Klein（擴充）',
    subtitle: '支援 4B / 9B / 9B-KV / Base 與 ComfyUI 單檔 safetensors DiT',
    badge: '需 flux_klein 擴充',
    requiredExtension: 'flux_klein',
    defaultSteps: 0,
    defaultServedName: 'FLUX-Klein',
    managedId: null,
  },
  {
    id: 'krea2',
    title: 'Krea 2 Turbo / Raw（擴充）',
    subtitle: '16B DiT 文生圖與 img2img · 支援 PEFT / DoRA LoRA',
    badge: '需 krea2 擴充',
    requiredExtension: 'krea2',
    defaultSteps: 0,
    defaultServedName: 'Krea-2',
    managedId: null,
  },
  {
    id: 'custom-image',
    title: '自訂 Safetensors / 影像擴充',
    subtitle: '手動指定自訂微調 Diffusers 目錄或相容之單檔 .safetensors 權重',
    badge: '進階自訂 · 自由路徑',
    requiredExtension: null,
    defaultSteps: 0,
    defaultServedName: 'Custom-Image',
    managedId: null,
  },
];

export const IMAGE_SIZE_PRESETS: ImageSizePreset[] = [
  { value: 'auto', label: 'auto（預設 1024×1024，或沿用首張參考圖比例）' },
  { value: '1024x1024', label: '1024 × 1024（1:1 標準正方形）' },
  { value: '1344x768', label: '1344 × 768（16:9 寬螢幕）' },
  { value: '768x1344', label: '768 × 1344（9:16 直式海報）' },
  { value: '1152x896', label: '1152 × 896（4:3 橫向）' },
  { value: '896x1152', label: '896 × 1152（3:4 直向）' },
  { value: '1536x1024', label: '1536 × 1024（3:2 橫向高畫質）' },
  { value: '1024x1536', label: '1024 × 1536（2:3 直向高畫質）' },
  { value: '2048x2048', label: '2048 × 2048（2K 官方推薦高畫質，約 4.19 MP）' },
];

export const IMAGE_DIMENSION_SUGGESTIONS = [512, 768, 896, 1024, 1152, 1344, 1536, 2048] as const;

export const IMAGE_DIM_SLIDER_MIN = 256;
export const IMAGE_DIM_SLIDER_MAX = 2048;
export const IMAGE_DIM_SNAP_RADIUS = 40;
export const IMAGE_DIMENSION_SNAP_TICKS = IMAGE_DIMENSION_SUGGESTIONS;
export const IMAGE_DIM_MAJOR_TICKS = [512, 768, 1024, 1536, 2048] as const;

/**
 * 將尺寸滑桿原始數值轉為合法的 32 倍數；
 * 落在預設指定刻度 ±snapRadius 範圍內時自動磁吸貼近該刻度。
 */
export function snapImageDimension(
  rawValue: number,
  ticks: readonly number[] = IMAGE_DIMENSION_SNAP_TICKS,
  snapRadius: number = IMAGE_DIM_SNAP_RADIUS,
): number {
  const clamped = Math.min(IMAGE_DIM_SLIDER_MAX, Math.max(IMAGE_DIM_SLIDER_MIN, rawValue));
  let bestTick: number | null = null;
  let bestDist = Infinity;
  for (const tick of ticks) {
    const dist = Math.abs(clamped - tick);
    if (dist <= snapRadius && dist < bestDist) {
      bestDist = dist;
      bestTick = tick;
    }
  }
  if (bestTick !== null) return bestTick;
  const rounded = Math.round(clamped / 32) * 32;
  return Math.min(IMAGE_DIM_SLIDER_MAX, Math.max(IMAGE_DIM_SLIDER_MIN, rounded));
}

/** 將寬高兩個輸入欄組合成 API 使用的 `size` 字串並驗證。兩欄皆空代表 `auto`。 */
export function combineImageDimensions(
  widthInput: string,
  heightInput: string,
): { size: string; error: string | null } {
  const w = widthInput.trim();
  const h = heightInput.trim();
  if (!w && !h) return { size: 'auto', error: null };
  if (!w || !h) {
    return {
      size: `${w}x${h}`,
      error: '請同時填寫寬度與高度，或兩欄皆留空使用 auto。',
    };
  }
  const size = `${w}x${h}`;
  return { size, error: validateImageSize(size) };
}

/** 將 `WxH` 字串拆回寬高輸入欄內容；`auto` 或無效格式回傳空字串。 */
export function splitImageSize(size: string): { width: string; height: string } {
  const match = /^(\d+)\s*[x×]\s*(\d+)$/i.exec((size || '').trim());
  if (!match) return { width: '', height: '' };
  return { width: match[1], height: match[2] };
}

export function isImageModelFamily(family?: string | null): boolean {
  return (
    family === 'qwen-image-2.1' ||
    family === 'qwen-image-2.1-turbo' ||
    family === 'flux-klein' ||
    family === 'krea2' ||
    family === 'custom-image'
  );
}

export function isTurboImageFamily(family?: string | null): boolean {
  return family === 'qwen-image-2.1-turbo';
}

export function getImageFamilyLabel(family?: string | null): string {
  switch (family) {
    case 'qwen-image-2.1-turbo':
      return 'Qwen-Image-2.1-Turbo';
    case 'qwen-image-2.1':
      return 'Qwen-Image-2.1';
    case 'flux-klein':
      return 'FLUX Klein';
    case 'krea2':
      return 'Krea 2';
    case 'custom-image':
      return '自訂影像模型';
    default:
      return family || 'Qwen-Image-2.1-Turbo';
  }
}

/** 驗證官方 Qwen-Image-2.1 尺寸格式：auto 或 WxH（須為 32 倍數、32..4096、總像素 <= 4.5 MP）。 */
export function validateImageSize(size: string): string | null {
  const trimmed = (size || '').trim().toLowerCase();
  if (!trimmed || trimmed === 'auto') return null;

  const match = /^(\d+)x(\d+)$/.exec(trimmed);
  if (!match) {
    return '尺寸格式須為「auto」或「寬x高」（例如 1024x1024）。';
  }
  const width = parseInt(match[1], 10);
  const height = parseInt(match[2], 10);
  if (width < 32 || height < 32 || width > 4096 || height > 4096) {
    return '寬度與高度皆須介於 32 與 4096 之間。';
  }
  if (width % 32 !== 0 || height % 32 !== 0) {
    return '寬度與高度必須為 32 的倍數。';
  }
  if (width * height > 4_500_000) {
    return `總像素 (${((width * height) / 1_000_000).toFixed(2)} MP) 超過官方上限 4.5 MP（例如 2048x2048）。`;
  }
  return null;
}

/** 依換行拆分 `NAME=PATH` 格式的 LoRA 設定（與後端 `parse_image_lora_specs` 一致）。 */
export function parseImageLoraSpecs(raw?: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.includes('='));
}

/** 依換行、逗號、分號或空白拆分 `NAME:SCALE` 格式的預設 LoRA 設定（與後端一致）。 */
export function parseImageLoraDefaults(raw?: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(/[,;\s]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export interface ImageLoraRow {
  name: string;
  path: string;
  enabledByDefault: boolean;
  defaultScale: number;
}

/** 清理 LoRA Alias 名稱，避免空白或 CLI 分隔字元影響 `--lora` / `--lora-default`。 */
export function sanitizeLoraAlias(raw: string): string {
  const withoutExt = raw.trim().replace(/\.safetensors$/i, '');
  const cleaned = withoutExt
    .replace(/[\s=:,;"']+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'lora';
}

/** 將 `loras` (`NAME=PATH`) 與 `lora_defaults` (`NAME:SCALE`) 解析為結構化管理列。 */
export function parseImageLoraRows(
  lorasRaw?: string | null,
  defaultsRaw?: string | null
): ImageLoraRow[] {
  const defaultsMap = new Map<string, number>();
  for (const item of parseImageLoraDefaults(defaultsRaw)) {
    const colonIdx = item.lastIndexOf(':');
    if (colonIdx > 0) {
      const name = item.slice(0, colonIdx).trim();
      const parsedScale = parseFloat(item.slice(colonIdx + 1).trim());
      if (name) {
        defaultsMap.set(name, Number.isFinite(parsedScale) ? parsedScale : 1);
      }
    } else if (item.trim()) {
      defaultsMap.set(item.trim(), 1);
    }
  }

  const rows: ImageLoraRow[] = [];
  for (const spec of parseImageLoraSpecs(lorasRaw)) {
    const eqIdx = spec.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = spec.slice(0, eqIdx).trim();
    const path = spec.slice(eqIdx + 1).trim();
    if (!name || !path) continue;
    const hasDefault = defaultsMap.has(name);
    rows.push({
      name,
      path,
      enabledByDefault: hasDefault,
      defaultScale: hasDefault ? defaultsMap.get(name) ?? 1 : 0.8,
    });
  }
  return rows;
}

/** 將結構化 LoRA 管理列序列化回 CLI 使用之 `loras` 與 `lora_defaults` 字串。 */
export function serializeImageLoraRows(rows: ImageLoraRow[]): {
  loras: string;
  lora_defaults: string;
} {
  const loraLines: string[] = [];
  const defaultItems: string[] = [];
  for (const row of rows) {
    const name = row.name.trim();
    const path = row.path.trim();
    if (!name || !path) continue;
    loraLines.push(`${name}=${path}`);
    if (row.enabledByDefault) {
      const clampedScale = Number.isFinite(row.defaultScale)
        ? Math.min(2, Math.max(0.05, Math.round(row.defaultScale * 100) / 100))
        : 0.8;
      defaultItems.push(`${name}:${clampedScale}`);
    }
  }
  return {
    loras: loraLines.join('\n'),
    lora_defaults: defaultItems.join(', '),
  };
}

/** 將目前生圖引擎設定擷取為可儲存的 `ImageModelProfile` 快照。 */
export function toImageProfileSnapshot(
  img: ImageServerConfig,
  id: string,
  name: string
): ImageModelProfile {
  return {
    id,
    name: name.trim(),
    model_family: img.model_family,
    model_path: img.model_path,
    served_model_name: img.served_model_name,
    steps_default: img.steps_default ?? 0,
    loras: img.loras || '',
    lora_defaults: img.lora_defaults || '',
    extra_args: img.extra_args || '',
  };
}

/** 將選取的 `ImageModelProfile` 套用至目前 `ImageServerConfig`（保留 port / auto_start / profiles）。 */
export function applyImageProfileToConfig(
  img: ImageServerConfig,
  profile: ImageModelProfile
): ImageServerConfig {
  return {
    ...img,
    model_family: profile.model_family,
    model_path: profile.model_path,
    served_model_name: profile.served_model_name,
    steps_default: profile.steps_default ?? 0,
    loras: profile.loras || '',
    lora_defaults: profile.lora_defaults || '',
    extra_args: profile.extra_args || '',
    active_profile_id: profile.id,
  };
}
