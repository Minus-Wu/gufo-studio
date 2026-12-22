import { useToast } from '../components/ToastProvider';
import { useStudioStore } from '../store/useStudioStore';
import type { SidecarRole } from '../types';
import { useT } from '../utils/useI18n';
import { ENGINES } from './registry';

/** 主引擎以外各引擎的狀態與開關；失敗時顯示提示，不會拋出錯誤。 */
export function useEngine(role: SidecarRole) {
  const { t } = useT();
  const toast = useToast();
  const status = useStudioStore((s) => s.engines[role]);
  const isStarting = useStudioStore((s) => s.startingEngines[role] ?? false);
  const startEngine = useStudioStore((s) => s.startEngine);
  const stopEngine = useStudioStore((s) => s.stopEngine);
  const engine = t(ENGINES[role].nameKey);

  return {
    status,
    /** 運行中或載入中；此時不可修改設定。 */
    isRunning: status.state === 'running' || status.state === 'starting',
    /** 啟動指令已送出，尚未得到結果。 */
    isStarting,
    start: () =>
      startEngine(role).catch((error) => {
        toast.error(t('engine.startFailed', { engine, error: String(error) }));
      }),
    stop: () =>
      stopEngine(role).catch((error) => {
        toast.error(t('engine.stopFailed', { engine, error: String(error) }));
      }),
  };
}
