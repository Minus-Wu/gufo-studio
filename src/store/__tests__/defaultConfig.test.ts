import { expect, it } from 'vitest';
import expected from './default-config.json';
import { INITIAL_CONFIG } from '../useStudioStore';

/** 後端會依電腦上的檔案決定這些路徑，因此只比對欄位是否存在。 */
const MACHINE_PATHS = ['gufo_path', 'model_path', 'mtp_path', 'vision_path'] as const;

// Rust 的 test_default_config_matches_shared_fixture 比對同一份檔案
it('前端初始設定與後端預設值一致', () => {
  const actual: Record<string, unknown> = { ...INITIAL_CONFIG };
  for (const key of MACHINE_PATHS) {
    expect(actual[key]).toEqual(expect.any(String));
    actual[key] = expected[key];
  }
  expect(actual).toEqual(expected);
});
