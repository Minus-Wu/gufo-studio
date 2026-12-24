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

/** 檢查生圖引擎所需的虛擬記憶體。檢查失敗時不阻擋生圖。 */
export const checkImageMemory = async (): Promise<MemoryShortage | null> =>
  findShortage(await invoke<ImageMemoryCheck | null>('check_image_memory').catch(() => null));

/** 使用者選擇「仍要生成」時的對話引擎程序；undefined 代表尚未選擇。 */
let acceptedPid: number | null | undefined;

/**
 * 是否要詢問使用者。Windows 只會逐步加大分頁檔，剩餘量會一直偏低，
 * 所以選擇「仍要生成」後，要等對話引擎啟動、停止或重新啟動才再詢問。
 */
export const shouldAskAbout = (
  shortage: MemoryShortage | null,
): shortage is MemoryShortage => shortage !== null && shortage.primaryPid !== acceptedPid;

export const acceptShortage = (shortage: MemoryShortage) => {
  acceptedPid = shortage.primaryPid;
};
