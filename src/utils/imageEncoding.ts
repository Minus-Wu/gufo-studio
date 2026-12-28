import { parsePngDimensionsFromBase64 } from './imageImport';

export interface ImageLoraEntry {
  name: string;
  scale: number;
}

export interface GalleryReferenceImage {
  name: string;
  dataUrl: string;
  maskDataUrl?: string | null;
}

export interface ParsedImageBundle {
  base64Data: string;
  metadata: ImageMetadataPayload;
  elapsedMs: number;
  references: GalleryReferenceImage[];
  tags?: string[];
}

export interface ImageMetadataPayload {
  prompt: string;
  negativePrompt: string;
  modelName: string;
  mode: 'generate' | 'edit' | string;
  size: string;
  steps: number;
  seed?: number | null;
  guidanceScale: number;
  strength: number;
  background: 'auto' | 'opaque' | 'transparent' | string;
  loras: ImageLoraEntry[];
  createdAt?: number;
}

export interface ImageGallerySettings {
  outputDir: string;
  autoSave: boolean;
}

export interface GalleryFolder {
  id: string;
  parentId: string | null;
  name: string;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface GalleryFolderCounts {
  total: number;
  unclassified: number;
  byFolder: Record<string, number>;
}

export interface ImageGalleryItem {
  id: string;
  filePath: string;
  fileName: string;
  hasThumb: boolean;
  prompt: string;
  negativePrompt: string;
  modelName: string;
  mode: 'generate' | 'edit' | string;
  size: string;
  steps: number;
  seed?: number | null;
  guidanceScale: number;
  strength: number;
  background: 'auto' | 'opaque' | 'transparent' | string;
  loras: ImageLoraEntry[];
  elapsedMs: number;
  favorite: boolean;
  sourceRefThumb?: string | null;
  referenceCount?: number;
  tags?: string[];
  folderId?: string | null;
  projectIds?: (string | null)[];
  createdAt: number;
}

export interface ImageQueueJob {
  id: string;
  /** 加入佇列當下的專案；結果存到這裡，不受之後切換專案影響。 */
  projectId: string | null;
  /** 加入佇列當下的資料夾；結果存到這裡，不受之後切換資料夾影響。 */
  folderId?: string | null;
  prompt: string;
  negativePrompt: string;
  size: string;
  steps: number;
  batchN: number;
  seedInput: string;
  seedLocked: boolean;
  guidanceScale: number;
  strength: number;
  background: 'auto' | 'opaque' | 'transparent';
  status: 'pending' | 'running' | 'done' | 'error';
  error?: string;
}

export interface GeneratedImageEntry {
  id: string;
  projectId: string | null;
  dataUrl: string;
  base64: string;
  prompt: string;
  negativePrompt: string;
  size: string;
  steps: number;
  seed?: number;
  guidanceScale: number;
  strength: number;
  background: 'auto' | 'opaque' | 'transparent';
  mode: 'generate' | 'edit';
  modelName: string;
  elapsedMs: number;
  createdAt: number;
  loras?: ImageLoraEntry[];
  favorite?: boolean;
  filePath?: string;
  sourceRefThumb?: string;
  references?: GalleryReferenceImage[];
  /** 無痕暫存圖片已手動保存至非無痕圖庫。 */
  savedToGallery?: boolean;
}

export async function ensurePngOrJpegBlob(
  fileOrBlob: Blob,
  filename: string
): Promise<{ blob: Blob; dataUrl: string; name: string }> {
  const mime = (fileOrBlob.type || '').toLowerCase();
  const isNativeSupported = mime === 'image/png' || mime === 'image/jpeg';

  const readAsDataUrl = (blob: Blob): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('讀取圖片失敗'));
      reader.readAsDataURL(blob);
    });

  if (isNativeSupported) {
    const dataUrl = await readAsDataUrl(fileOrBlob);
    return { blob: fileOrBlob, dataUrl, name: filename };
  }

  // Gufo /v1/images/edits 僅支援 PNG 或 JPEG，其他格式（如 WebP/BMP）轉為 PNG
  const rawUrl = await readAsDataUrl(fileOrBlob);
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('無法解碼此圖片格式'));
    el.src = rawUrl;
  });

  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth || img.width;
  canvas.height = img.naturalHeight || img.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('無法建立 Canvas 進行圖片轉檔');
  }
  ctx.drawImage(img, 0, 0);
  const pngBlob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG 轉檔失敗'))), 'image/png');
  });
  const pngDataUrl = await readAsDataUrl(pngBlob);
  const baseName = filename.replace(/\.[^.]+$/, '') || 'reference';
  return { blob: pngBlob, dataUrl: pngDataUrl, name: `${baseName}.png` };
}

export function base64ToPngBlob(base64: string): Blob {
  const clean = base64.includes(';base64,') ? base64.split(';base64,')[1] || '' : base64;
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: 'image/png' });
}

/** 依 Data URL 實際 MIME 建立 Blob（保留 JPEG／PNG 格式）。 */
export function dataUrlToBlob(dataUrl: string): Blob {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(dataUrl);
  const mime = match?.[1] || 'image/png';
  const clean = match?.[2] ?? (dataUrl.includes(';base64,') ? dataUrl.split(';base64,')[1] || '' : dataUrl);
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const idx = result.indexOf(';base64,');
      resolve(idx >= 0 ? result.slice(idx + 8) : result);
    };
    reader.onerror = () => reject(new Error('轉換圖片為 Base64 失敗'));
    reader.readAsDataURL(blob);
  });
}

/** 產生輕量 JPEG 縮圖 Base64（不帶 data URL 前綴），降低畫廊記憶體與磁碟開銷 */
export async function createJpegThumbnailBase64(
  dataUrlOrBase64: string,
  maxEdge = 360,
  quality = 0.82
): Promise<string> {
  const src = dataUrlOrBase64.startsWith('data:')
    ? dataUrlOrBase64
    : `data:image/png;base64,${dataUrlOrBase64}`;

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('無法讀取圖片以產生縮圖'));
    el.src = src;
  });

  const w = img.naturalWidth || img.width || maxEdge;
  const h = img.naturalHeight || img.height || maxEdge;
  const scale = Math.min(1, maxEdge / Math.max(w, h));
  const targetW = Math.max(1, Math.round(w * scale));
  const targetH = Math.max(1, Math.round(h * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('無法建立 Canvas');
  }
  ctx.fillStyle = '#0f1218';
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(img, 0, 0, targetW, targetH);

  const outUrl = canvas.toDataURL('image/jpeg', quality);
  const idx = outUrl.indexOf(';base64,');
  return idx >= 0 ? outUrl.slice(idx + 8) : '';
}

/**
 * 將任意圖片 Data URL 轉為純 PNG Base64（不帶 data URL 前綴）並回傳寬高。
 * 若原圖已是合法 PNG（依 MIME 或檔案標頭判斷），直接回傳原始 Base64 避免重編碼與 Canvas 依賴。
 */
export async function convertDataUrlToPngBase64(
  dataUrl: string,
): Promise<{ base64: string; width: number | null; height: number | null }> {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(dataUrl);
  const mime = (match?.[1] || '').toLowerCase();
  const cleanBase64 = match?.[2] ?? (dataUrl.includes(';base64,') ? dataUrl.split(';base64,')[1] || '' : dataUrl);
  const pngDims = parsePngDimensionsFromBase64(cleanBase64);

  if (mime === 'image/png' || pngDims !== null) {
    return {
      base64: cleanBase64,
      width: pngDims?.width ?? null,
      height: pngDims?.height ?? null,
    };
  }

  const src = dataUrl.startsWith('data:') ? dataUrl : `data:image/png;base64,${cleanBase64}`;
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('無法解碼圖片以轉存 PNG'));
    el.src = src;
  });

  const width = img.naturalWidth || img.width || 0;
  const height = img.naturalHeight || img.height || 0;
  if (width <= 0 || height <= 0) {
    throw new Error('圖片尺寸無效');
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('無法建立 Canvas 進行 PNG 轉檔');
  }
  ctx.drawImage(img, 0, 0, width, height);
  const outUrl = canvas.toDataURL('image/png');
  const idx = outUrl.indexOf(';base64,');
  return {
    base64: idx >= 0 ? outUrl.slice(idx + 8) : outUrl,
    width,
    height,
  };
}
