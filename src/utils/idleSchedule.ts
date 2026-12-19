import { ServerState } from '../types';
import { Locale } from './i18n';

export const IDLE_UNLOAD_PRESETS = [0, 5, 10, 15, 30, 60] as const;

export interface SidecarIdleInfo {
  state: ServerState;
  idle_secs?: number;
  idle_unloaded?: boolean;
  in_flight_requests?: number;
}

/** 判斷副引擎是否處於「閒置卸載後待命」狀態。 */
export function isSidecarStandby(status?: SidecarIdleInfo | null): boolean {
  return Boolean(status && status.state === 'stopped' && status.idle_unloaded);
}

/** 格式化副引擎距離閒置自動卸載的剩餘時間提示。 */
export function formatIdleRemaining(
  idleSecs: number | undefined,
  timeoutMinutes: number,
  inFlight: number | undefined,
  locale: Locale = 'zh-TW',
): string | null {
  if ((inFlight ?? 0) > 0) {
    return locale === 'en' ? 'Active' : '推論中';
  }
  if (!timeoutMinutes || timeoutMinutes <= 0) {
    return null;
  }
  const totalSecs = timeoutMinutes * 60;
  const remaining = Math.max(0, totalSecs - Math.max(0, Math.floor(idleSecs ?? 0)));
  if (remaining === 0) {
    return locale === 'en' ? 'Unloading soon' : '即將卸載';
  }
  if (remaining >= 60) {
    const mins = Math.ceil(remaining / 60);
    return locale === 'en' ? `Unload in ${mins}m` : `${mins}m 後卸載`;
  }
  return locale === 'en' ? `Unload in ${remaining}s` : `${remaining}s 後卸載`;
}
