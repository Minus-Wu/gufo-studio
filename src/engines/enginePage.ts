import type { GufoBinaryInfo, GufoServerConfig, HubModel } from '../types';

/** `ConfigView` 傳給每個引擎設定頁的內容；引擎狀態與開關由各頁以 `useEngine` 取得。 */
export interface EnginePageProps {
  /** 已儲存的設定加上本頁草稿。 */
  form: GufoServerConfig;
  /** 更新本頁的草稿；其他頁的欄位會被忽略。 */
  onUpdateForm: (patch: Partial<GufoServerConfig>) => void;
  gufoInfo: GufoBinaryInfo | null;
  gufoInfoLoading: boolean;
  onRefreshGufoInfo: () => void;
  /** 模型庫清單；尚未讀取或讀取失敗時為 null。 */
  hubModels: HubModel[] | null;
  /** 只寫入傳入的本頁欄位，回傳是否成功；啟動引擎前必須先成功。 */
  onSaveConfig: (patch: Partial<GufoServerConfig>) => Promise<boolean>;
  savedSuccess: boolean;
  /** 儲存整頁，成功後顯示已儲存的標示。 */
  onSave: () => Promise<boolean>;
  onOpenModelHub: () => void;
}
