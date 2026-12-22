import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { findLocalModel, pickLocalModel } from '../localModels';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const NAMES = ['Demo-GGUF\\demo-xl.gguf', 'Demo-GGUF\\demo-m.gguf'];

describe('尋找本機模型', () => {
  beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  it('由後端搜尋，並採用找到的路徑', async () => {
    vi.mocked(invoke).mockResolvedValue('E:\\AI\\Demo-GGUF\\demo-m.gguf');
    expect(await pickLocalModel(NAMES)).toBe('E:\\AI\\Demo-GGUF\\demo-m.gguf');
    expect(invoke).toHaveBeenCalledWith('find_local_model', { names: NAMES });
  });

  it('找不到時使用執行檔旁的 models，或呼叫端指定的值', async () => {
    vi.mocked(invoke).mockResolvedValue(null);
    expect(await pickLocalModel(NAMES)).toBe('models\\Demo-GGUF\\demo-xl.gguf');
    expect(await pickLocalModel(NAMES, '')).toBe('');
  });

  it('檢查失敗時視為找不到', async () => {
    vi.mocked(invoke).mockRejectedValue(new Error('磁碟離線'));
    expect(await findLocalModel(NAMES)).toBeNull();
  });
});
