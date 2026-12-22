import { describe, expect, it } from 'vitest';
import { INITIAL_CONFIG } from '../../store/useStudioStore';
import type { GufoServerConfig } from '../../types';
import { translate } from '../i18n';
import { describePortConflict, EngineKey, findPortConflict } from '../portConflict';

const setPort: Record<EngineKey, (c: GufoServerConfig, port: number) => GufoServerConfig> = {
  chat: (c, port) => ({ ...c, port }),
  image: (c, port) => ({ ...c, image_server: { ...c.image_server, port } }),
  rerank: (c, port) => ({ ...c, rerank_server: { ...c.rerank_server, port } }),
  embedding: (c, port) => ({ ...c, embedding_server: { ...c.embedding_server, port } }),
  asr: (c, port) => ({ ...c, asr_server: { ...c.asr_server, port } }),
  tts: (c, port) => ({ ...c, tts_server: { ...c.tts_server, port } }),
  music: (c, port) => ({ ...c, music_server: { ...c.music_server, port } }),
};
const engines = Object.keys(setPort) as EngineKey[];

describe('findPortConflict', () => {
  it.each(engines)('%s 使用預設埠號時沒有衝突', (engine) => {
    expect(findPortConflict(INITIAL_CONFIG, engine)).toBeNull();
  });

  it.each(engines.flatMap((a) => engines.filter((b) => b !== a).map((b) => [a, b] as const)))(
    '%s 與 %s 使用相同埠號時回報衝突',
    (a, b) => {
      const config = setPort[b](setPort[a](INITIAL_CONFIG, 20000), 20000);
      expect(findPortConflict(config, a)).toMatchObject({ kind: 'engine', port: 20000 });
    },
  );

  it.each(engines)('%s 埠號為 0 或與啟用中的 HTTPS 代理相同時回報衝突', (engine) => {
    expect(findPortConflict(setPort[engine](INITIAL_CONFIG, 0), engine)).toEqual({ kind: 'zero' });
    const same = setPort[engine]({ ...INITIAL_CONFIG, https_enabled: true }, INITIAL_CONFIG.https_port);
    expect(findPortConflict(same, engine)).toEqual({ kind: 'https', port: INITIAL_CONFIG.https_port });
    expect(findPortConflict({ ...same, https_enabled: false }, engine)).toBeNull();
  });

  it('說明文字包含對方引擎名稱與埠號', () => {
    const config = setPort.rerank(INITIAL_CONFIG, INITIAL_CONFIG.music_server.port);
    const text = describePortConflict(findPortConflict(config, 'rerank'), (key, params) =>
      translate('zh-TW', key, params),
    );
    expect(text).toBe('與音樂引擎的埠號 (12229) 衝突');
  });
});
