import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { HubModel, ModelListResult } from '../types';

/**
 * 讀取模型庫清單，用來顯示官方模型是否已安裝。`scope` 變更時重新讀取；
 * null 代表目前不需要，讀取失敗時也回傳 null。
 */
export function useHubModels(scope: string | null): HubModel[] | null {
  const [loaded, setLoaded] = useState<{ scope: string; models: HubModel[] } | null>(null);
  useEffect(() => {
    if (scope === null) return;
    let cancelled = false;
    invoke<ModelListResult | null>('hub_list_models')
      .then((result) => {
        if (!cancelled) setLoaded(result ? { scope, models: result.models } : null);
      })
      .catch(() => {
        if (!cancelled) setLoaded(null);
      });
    return () => {
      cancelled = true;
    };
  }, [scope]);
  return loaded?.scope === scope ? loaded.models : null;
}
