import { SetStateAction, useCallback, useMemo } from 'react';
import {
  getSavedSettings,
  SettingsKey,
  SettingsMap,
  useStudioStore,
} from '../store/useStudioStore';

/** 可跨分頁保留未儲存內容的設定表單；用法與 useState 相同。 */
export function useSettingsDraft<K extends SettingsKey>(key: K) {
  const saved = useStudioStore((s) => getSavedSettings(s, key));
  const draft = useStudioStore((s) => s.settingsDrafts[key]) as Partial<SettingsMap[K]>;
  const isDirty = Object.keys(draft).length > 0;
  const form = useMemo<SettingsMap[K]>(
    () => (isDirty ? { ...saved, ...draft } : saved),
    [saved, draft, isDirty],
  );
  const setForm = useCallback(
    (action: SetStateAction<SettingsMap[K]>) =>
      useStudioStore.getState().updateSettingsDraft(key, action),
    [key],
  );
  return { form, setForm, draft, isDirty };
}
