import { useEffect, useState } from 'react';
import type { OfficialModel } from '../engines/registry';
import { findLocalModel } from './localModels';

/**
 * 官方模型尚未安裝時，後端是否會改用模型根目錄中的同款模型。
 * undefined 代表不需要檢查或還在檢查。
 */
export function useLocalCopy(official: OfficialModel | null): boolean | undefined {
  const file = official && `${official.folder}\\${official.marker}`;
  const [result, setResult] = useState<{ file: string; found: boolean } | null>(null);
  useEffect(() => {
    if (!file) return;
    let cancelled = false;
    void findLocalModel([file]).then((path) => {
      if (!cancelled) setResult({ file, found: path !== null });
    });
    return () => {
      cancelled = true;
    };
  }, [file]);
  return result?.file === file ? result?.found : undefined;
}
