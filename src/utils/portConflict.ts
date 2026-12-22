import { ENGINE_ROLES, engineNameKey, enginePort } from '../engines/registry';
import type { EngineRole, GufoServerConfig } from '../types';
import type { TranslationKey } from './i18n';

export type PortConflict =
  | { kind: 'zero' }
  | { kind: 'https'; port: number }
  | { kind: 'engine'; port: number; labelKey: TranslationKey };

/** 檢查引擎埠號，規則與後端的 `find_sidecar_port_conflict` 相同。 */
export function findPortConflict(config: GufoServerConfig, role: EngineRole): PortConflict | null {
  const port = enginePort(config, role);
  if (port === 0) return { kind: 'zero' };
  if (config.https_enabled && port === config.https_port) return { kind: 'https', port };
  const other = ENGINE_ROLES.find((r) => r !== role && enginePort(config, r) === port);
  return other ? { kind: 'engine', port, labelKey: engineNameKey(other) } : null;
}

export function describePortConflict(
  conflict: PortConflict | null,
  t: (key: TranslationKey, params?: Record<string, string | number>) => string,
): string | null {
  if (!conflict) return null;
  if (conflict.kind === 'zero') return t('portConflict.zero');
  if (conflict.kind === 'https') return t('portConflict.https', { port: conflict.port });
  return t('portConflict.engine', { engine: t(conflict.labelKey), port: conflict.port });
}
