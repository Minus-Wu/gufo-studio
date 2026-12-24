import type { ImageMetadataPayload } from './imageEncoding';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** 從 PNG 位元組的 IHDR Chunk 讀取圖片實際寬高；不是合法 PNG 時回傳 null。 */
export function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }
  // 8-byte signature + 4-byte length + 4-byte "IHDR" + 4-byte width + 4-byte height
  if (
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width === 0 || height === 0) return null;
  return { width, height };
}

/** 僅解碼 Base64 開頭 32 字元（24 位元組）以取得 PNG 寬高，避免複製整張圖。 */
export function parsePngDimensionsFromBase64(
  base64: string,
): { width: number; height: number } | null {
  const clean = base64.includes(';base64,') ? base64.split(';base64,')[1] || '' : base64;
  if (clean.length < 32) return null;
  try {
    const binary = atob(clean.slice(0, 32));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return parsePngDimensions(bytes);
  } catch {
    return null;
  }
}

/** 整理匯入圖庫時寫入的 Metadata；無參數的純圖片會以預設欄位與實際尺寸補齊。 */
export function buildImportedImageMetadata(
  parsed: ImageMetadataPayload | null,
  fallback: { width: number; height: number; lastModified?: number },
): { metadata: ImageMetadataPayload; hasMetadata: boolean } {
  const sizeStr = `${fallback.width}x${fallback.height}`;
  const fallbackCreatedAt = fallback.lastModified || Date.now();

  if (parsed) {
    return {
      metadata: {
        ...parsed,
        size: parsed.size?.trim() || sizeStr,
        loras: parsed.loras ?? [],
        createdAt: parsed.createdAt ?? fallbackCreatedAt,
      },
      hasMetadata: true,
    };
  }

  return {
    metadata: {
      prompt: '',
      negativePrompt: '',
      modelName: '',
      mode: 'generate',
      size: sizeStr,
      steps: 0,
      seed: null,
      guidanceScale: 0,
      strength: 1,
      background: 'auto',
      loras: [],
      createdAt: fallbackCreatedAt,
    },
    hasMetadata: false,
  };
}
