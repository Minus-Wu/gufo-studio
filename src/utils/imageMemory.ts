import { invoke } from '@tauri-apps/api/core';
import type { ImageMemoryCheck } from '../types';

export interface MemoryShortage {
  available: number;
  required: number;
  /** 停止對話引擎可釋放的量；0 代表沒有執行。 */
  freeable: number;
  /** 停止對話引擎後是否就足夠。 */
  enoughAfterStop: boolean;
  primaryPid: number | null;
}

/** 記憶體足夠或無法判斷時回傳 null。 */
export function findShortage(check: ImageMemoryCheck | null): MemoryShortage | null {
  if (!check || check.available_bytes >= check.required_bytes) return null;
  const freeable = check.primary_pid === null ? 0 : check.primary_bytes;
  return {
    available: check.available_bytes,
    required: check.required_bytes,
    freeable,
    enoughAfterStop: check.available_bytes + freeable >= check.required_bytes,
    primaryPid: check.primary_pid,
  };
}

/** 尺寸為 auto 時，引擎輸出約一百萬像素的圖片。 */
const AUTO_PIXELS = 1024 * 1024;

export function sizeToPixels(size: string): number {
  const match = /^(\d+)x(\d+)$/i.exec(size.trim());
  return match ? Number(match[1]) * Number(match[2]) : AUTO_PIXELS;
}

/** 輸出圖片的像素數。有起始圖（局部重繪或降低重繪強度）且尺寸為 auto 時，引擎沿用起始圖的尺寸。 */
export async function outputPixels(size: string, startImage?: Blob): Promise<number> {
  if (startImage && size.trim().toLowerCase() === 'auto') {
    try {
      const bitmap = await createImageBitmap(startImage);
      const pixels = bitmap.width * bitmap.height;
      bitmap.close();
      return pixels;
    } catch {
      // 讀不到尺寸時以一般情形估算
    }
  }
  return sizeToPixels(size);
}

/** 檢查生圖引擎所需的虛擬記憶體，用量隨輸出尺寸增加。檢查失敗時不阻擋生圖。 */
export const checkImageMemory = async (pixels: number): Promise<MemoryShortage | null> =>
  findShortage(
    await invoke<ImageMemoryCheck | null>('check_image_memory', { pixels }).catch(() => null),
  );

/** 使用者選擇「仍要生成」時的對話引擎程序與圖片像素數；null 代表尚未選擇。 */
let accepted: { primaryPid: number | null; pixels: number } | null = null;

/**
 * 是否要詢問使用者。Windows 只會逐步加大分頁檔，剩餘量會一直偏低，
 * 所以選擇「仍要生成」後，要等對話引擎啟動、停止或重新啟動，或生圖失敗後才再詢問。
 * 更大的圖片需要更多記憶體，不適用先前的選擇。
 */
export const shouldAskAbout = (
  shortage: MemoryShortage | null,
  pixels: number,
): shortage is MemoryShortage =>
  shortage !== null &&
  (accepted === null || shortage.primaryPid !== accepted.primaryPid || pixels > accepted.pixels);

export const acceptShortage = (shortage: MemoryShortage, pixels: number) => {
  accepted = { primaryPid: shortage.primaryPid, pixels };
};

export const forgetAcceptedShortage = () => {
  accepted = null;
};
