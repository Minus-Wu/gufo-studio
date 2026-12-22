import { invoke } from '@tauri-apps/api/core';

interface PickFolderOptions {
  title: string;
  /** 對話框開啟的位置。 */
  current?: string;
  /** 程式會寫入的目錄要用完整路徑，見後端的 `select_folder`。 */
  absolute?: boolean;
}

/** 選擇資料夾；取消或失敗時回傳 null。 */
export async function pickFolder({ title, current, absolute }: PickFolderOptions) {
  return pick('select_folder', { title, defaultPath: current || undefined, absolute });
}

/** 選擇檔案；取消或失敗時回傳 null。 */
export async function pickFile(options: {
  title: string;
  current?: string;
  filterName?: string;
  extensions?: string[];
}) {
  const { current, ...rest } = options;
  return pick('select_file', { ...rest, defaultPath: current || undefined });
}

async function pick(command: string, args: Record<string, unknown>): Promise<string | null> {
  try {
    return await invoke<string | null>(command, args);
  } catch (err) {
    console.error('開啟選擇視窗失敗:', err);
    return null;
  }
}
