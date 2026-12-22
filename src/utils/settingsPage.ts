import { createContext, useContext } from 'react';

/** 目前設定頁的未儲存狀態，供 `SettingsActionBar` 顯示提示與捨棄按鈕。 */
export interface SettingsPageState {
  isDirty: boolean;
  onDiscard: () => void;
}

export const SettingsPageContext = createContext<SettingsPageState>({
  isDirty: false,
  onDiscard: () => {},
});

export const useSettingsPage = () => useContext(SettingsPageContext);
