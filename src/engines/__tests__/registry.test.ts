import { describe, expect, it } from 'vitest';
import engineRoleSource from '../../../src-tauri/src/engine_role.rs?raw';
import sidecarsSource from '../../../src-tauri/src/gufo_manager/sidecars.rs?raw';
import { INITIAL_CONFIG, INITIAL_ENGINES } from '../../store/useStudioStore';
import { configPageOf } from '../../utils/configDraft';
import { classifyLogSource } from '../../utils/observabilityHelpers';
import {
  ENGINE_PAGE_TABS,
  ENGINE_ROLES,
  ENGINES,
  enginePort,
  rolesOnPage,
  SIDECAR_ROLES,
} from '../registry';

/** 後端 `EngineRole::info` 的內容：`Self::Image => ("image", "生圖", "生圖", ...)`。 */
const backendRoles = [
  ...engineRoleSource.matchAll(/Self::\w+ => \("([^"]+)", "[^"]+", "([^"]+)"/g),
].map(([, key, logTag]) => ({ key, logTag: `[${logTag}]` }));

describe('引擎登錄表', () => {
  it('引擎名稱、順序與日誌標籤和後端的 EngineRole 一致', () => {
    expect(backendRoles.map(({ key }) => key)).toEqual(ENGINE_ROLES);
    // 漏列在 `ALL` 時 Rust 不會有編譯錯誤，但執行時會以超出範圍的索引存取狀態
    const all = engineRoleSource.slice(engineRoleSource.indexOf('const ALL'));
    expect(all.slice(0, all.indexOf('];')).match(/Self::\w+/g)).toHaveLength(ENGINE_ROLES.length);
    expect(backendRoles.slice(1).map(({ logTag }) => logTag)).toEqual(
      SIDECAR_ROLES.map((role) => ENGINES[role].logTags[0]),
    );
  });

  it('每座引擎都屬於一個設定頁，且該頁負責儲存它的設定', () => {
    expect(ENGINE_PAGE_TABS.flatMap(rolesOnPage).sort()).toEqual([...SIDECAR_ROLES].sort());
    for (const role of SIDECAR_ROLES) {
      expect(configPageOf(ENGINES[role].configField)).toBe(ENGINES[role].configTab);
    }
    expect(rolesOnPage('audio_engine')).toEqual(['asr', 'tts']);
  });

  it('官方模型是預設模型，未安裝時改用的資料夾名稱與後端一致', () => {
    for (const role of SIDECAR_ROLES) {
      const { configField, officialModel } = ENGINES[role];
      expect(INITIAL_CONFIG[configField].model_path).toBe(officialModel.id);
      expect(sidecarsSource).toMatch(
        new RegExp(`"${officialModel.id}"[^\\n]*=> Some\\("${officialModel.folder}"\\)`),
      );
      const [, prepare] = sidecarsSource.split(`fn prepare_${role}(`);
      expect(prepare.match(/resolve_model\([^"]*"([^"]+)"/)?.[1]).toBe(officialModel.marker);
    }
  });

  it('預設埠號不重複，初始狀態取自預設設定', () => {
    const ports = ENGINE_ROLES.map((role) => enginePort(INITIAL_CONFIG, role));
    expect(new Set(ports).size).toBe(ENGINE_ROLES.length);
    expect(INITIAL_ENGINES.tts).toMatchObject({
      role: 'tts',
      state: 'stopped',
      port: 12228,
      served_model_name: 'Qwen3-TTS-1.7B',
      endpoint: 'http://127.0.0.1:12228/v1',
      https_endpoint: 'https://127.0.0.1:12443/v1',
    });
    expect(INITIAL_ENGINES.image.model_family).toBe('qwen-image-2.1-turbo');
    expect(INITIAL_ENGINES.tts).not.toHaveProperty('model_family');
  });

  it('日誌依標籤歸類到對應的引擎', () => {
    for (const role of SIDECAR_ROLES) {
      for (const tag of ENGINES[role].logTags) {
        expect(classifyLogSource(`${tag} 已就緒`)).toBe(role);
      }
    }
    expect(classifyLogSource('ready')).toBe('primary');
  });
});
