import type { GufoServerConfig, SidecarRole } from '../types';
import { describePortConflict, findPortConflict } from '../utils/portConflict';
import { useT } from '../utils/useI18n';
import type { EnginePageProps } from './enginePage';
import { useEngine } from './useEngine';

/** 引擎設定頁讀寫自己的設定，以及啟停引擎。 */
export function useEngineSettings<R extends SidecarRole>(role: R, page: EnginePageProps) {
  const { t } = useT();
  const engine = useEngine(role);
  const field: `${R}_server` = `${role}_server`;
  type Server = GufoServerConfig[`${R}_server`];
  const server: Server = page.form[field];

  return {
    ...engine,
    server,
    portConflict: describePortConflict(findPortConflict(page.form, role), t),
    /** 一次更新多個欄位時要放在同一次呼叫，分開呼叫會互相蓋掉。 */
    update: (patch: Partial<Server>) => page.onUpdateForm({ [field]: { ...server, ...patch } }),
    /** 只儲存這座引擎的設定再啟動；同一頁其他引擎的草稿保持不變。 */
    saveAndStart: async () => {
      if (await page.onSaveConfig({ [field]: server })) await engine.start();
    },
  };
}
