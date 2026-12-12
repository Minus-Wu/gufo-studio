export interface ImageSizePreset {
  value: string;
  label: string;
}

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

export function isImageModelFamily(family?: string | null): boolean {
  return family === 'qwen-image-2.1' || family === 'qwen-image-2.1-turbo';
}

export function isTurboImageFamily(family?: string | null): boolean {
  return family === 'qwen-image-2.1-turbo';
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
    return `總像素 (${(width * height / 1_000_000).toFixed(2)} MP) 超過官方上限 4.5 MP（例如 2048x2048）。`;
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
