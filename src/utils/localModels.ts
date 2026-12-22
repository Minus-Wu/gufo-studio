import { invoke } from '@tauri-apps/api/core';

/**
 * 在「模型根目錄」（含 GGUF、Diffusers 等分類資料夾）與執行檔旁的 `models` 中尋找模型。
 * `names` 為相對路徑，依順序回傳第一個存在的；找不到或無法檢查時回傳 null。
 */
export async function findLocalModel(names: string[]): Promise<string | null> {
  try {
    return await invoke<string | null>('find_local_model', { names });
  } catch (err) {
    console.warn('尋找本機模型失敗:', err);
    return null;
  }
}

/** 找不到時預設回傳執行檔旁 `models` 中的第一個名稱，作為待下載的位置。 */
export async function pickLocalModel(
  names: string[],
  fallback = `models\\${names[0]}`,
): Promise<string> {
  return (await findLocalModel(names)) ?? fallback;
}
