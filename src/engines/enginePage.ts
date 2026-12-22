import type { GufoBinaryInfo, GufoServerConfig } from '../types';

/** `ConfigView` 傳給每個引擎設定頁的內容；引擎狀態與開關由各頁以 `useEngine` 取得。 */
export interface EnginePageProps {
  /** 已儲存的設定加上本頁草稿。 */
  form: GufoServerConfig;
  /** 更新本頁的草稿；其他頁的欄位會被忽略。 */
  onUpdateForm: (patch: Partial<GufoServerConfig>) => void;
  gufoInfo: GufoBinaryInfo | null;
  gufoInfoLoading: boolean;
  onRefreshGufoInfo: () => void;
  /** 寫入本頁欄位，回傳是否成功；啟動引擎前必須先成功。 */
  onSaveConfig: (nextConfig: GufoServerConfig) => Promise<boolean>;
  savedSuccess: boolean;
  /** 與 `onSaveConfig` 相同，但會顯示已儲存的標示。 */
  onSave: (overrideConfig?: GufoServerConfig) => Promise<boolean>;
  onOpenModelHub: () => void;
}
