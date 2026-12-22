import type { GufoServerConfig } from '../types';
import type { TranslationKey } from './i18n';

export type EngineKey = 'chat' | 'image' | 'rerank' | 'embedding' | 'asr' | 'tts' | 'music';

const ENGINES: ReadonlyArray<{
  key: EngineKey;
  labelKey: TranslationKey;
  port: (config: GufoServerConfig) => number;
}> = [
  { key: 'chat', labelKey: 'configNavShort.model', port: (c) => c.port },
  { key: 'image', labelKey: 'configNavShort.image', port: (c) => c.image_server.port },
  { key: 'rerank', labelKey: 'configNavShort.rerank', port: (c) => c.rerank_server.port },
  { key: 'embedding', labelKey: 'configNavShort.embedding', port: (c) => c.embedding_server.port },
  { key: 'asr', labelKey: 'portConflict.asr', port: (c) => c.asr_server.port },
  { key: 'tts', labelKey: 'portConflict.tts', port: (c) => c.tts_server.port },
  { key: 'music', labelKey: 'configNavShort.music', port: (c) => c.music_server.port },
];

export type PortConflict =
  | { kind: 'zero' }
  | { kind: 'https'; port: number }
  | { kind: 'engine'; port: number; labelKey: TranslationKey };

/** 檢查引擎埠號，規則與後端的 `find_sidecar_port_conflict` 相同。 */
export function findPortConflict(config: GufoServerConfig, engine: EngineKey): PortConflict | null {
  const port = ENGINES.find((e) => e.key === engine)!.port(config);
  if (port === 0) return { kind: 'zero' };
  if (config.https_enabled && port === config.https_port) return { kind: 'https', port };
  const other = ENGINES.find((e) => e.key !== engine && e.port(config) === port);
  return other ? { kind: 'engine', port, labelKey: other.labelKey } : null;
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
