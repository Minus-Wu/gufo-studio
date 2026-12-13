export interface GeneratedImageEntry {
  id: string;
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
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: 'image/png' });
}
