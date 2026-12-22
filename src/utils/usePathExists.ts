import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

/** 檢查本機路徑是否存在；輸入途中沿用前一次的結果，避免標示閃爍。 */
export function usePathExists(path: string): boolean {
  const [exists, setExists] = useState(false);
  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    invoke<boolean>('check_path_exists', { path })
      .catch(() => false)
      .then((result) => {
        if (!cancelled) setExists(result);
      });
    return () => {
      cancelled = true;
    };
  }, [path]);
  return Boolean(path) && exists;
}
