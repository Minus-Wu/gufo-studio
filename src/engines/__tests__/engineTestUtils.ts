import { INITIAL_ENGINES } from '../../store/useStudioStore';
import type { EngineStatus, SidecarRole } from '../../types';

/** 以預設狀態為底，只覆寫指定引擎的欄位。 */
export function enginesWith(
  overrides: Partial<Record<SidecarRole, Partial<EngineStatus>>>,
): Record<SidecarRole, EngineStatus> {
  const engines = { ...INITIAL_ENGINES };
  for (const [role, patch] of Object.entries(overrides) as Array<
    [SidecarRole, Partial<EngineStatus>]
  >) {
    engines[role] = { ...engines[role], ...patch };
  }
  return engines;
}
