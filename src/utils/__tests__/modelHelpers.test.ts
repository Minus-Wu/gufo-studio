import { describe, expect, it } from 'vitest';
import {
  clampInt,
  clampNumber,
  isManagedModelId,
  isOlderVersion,
  quoteCliArg,
  resolveSpeculativeLabel,
} from '../modelHelpers';

describe('modelHelpers', () => {
  it('recognizes managed model ids vs local paths', () => {
    expect(isManagedModelId('inkling-2-mini')).toBe(true);
    expect(isManagedModelId('  qwen3-reranker-0.6b  ')).toBe(true);
    expect(isManagedModelId('Qwen-Image-2.1-Turbo')).toBe(true);
    expect(isManagedModelId('')).toBe(false);
    expect(isManagedModelId('D:\\Models\\Qwen4.gguf')).toBe(false);
    expect(isManagedModelId('models/inkling-2-mini')).toBe(false);
    expect(isManagedModelId('model.gguf')).toBe(false);
    expect(isManagedModelId('custom-dit.safetensors')).toBe(false);
    expect(isManagedModelId('checkpoint.ckpt')).toBe(false);
    expect(isManagedModelId('weights.pt')).toBe(false);
    expect(isManagedModelId('model.bin')).toBe(false);
  });

  it('resolves speculative decoding labels across families', () => {
    expect(resolveSpeculativeLabel('dspark')).toBe('DSpark');
    expect(resolveSpeculativeLabel('dflash2')).toBe('DFlash2');
    expect(resolveSpeculativeLabel('mtp')).toBe('MTP');
    expect(resolveSpeculativeLabel('off', 'qwen4-35b-a3b')).toBe('MTP');
    expect(resolveSpeculativeLabel('off', 'qwythos-9b')).toBe('MTP');
    expect(resolveSpeculativeLabel('off', 'deepseek-v4-flash')).toBe('DSpark');
    expect(resolveSpeculativeLabel('off', 'qwen3.8-27b')).toBe('DFlash2');
    expect(resolveSpeculativeLabel('off', 'inkling-2-mini')).toBe('DFlash2');
    expect(resolveSpeculativeLabel('off', 'custom', '草稿')).toBe('草稿');
  });

  it('quotes CLI arguments with spaces', () => {
    expect(quoteCliArg('--port')).toBe('--port');
    expect(quoteCliArg('C:\\Program Files\\gufo.exe')).toBe('"C:\\Program Files\\gufo.exe"');
  });

  it('clamps numeric and integer inputs safely', () => {
    expect(clampNumber('1.5', 0, 2, 0.5)).toBe(1.5);
    expect(clampNumber('-5', 0, 2, 0.5)).toBe(0);
    expect(clampNumber('9', 0, 2, 0.5)).toBe(2);
    expect(clampNumber('abc', 0, 2, 0.5)).toBe(0.5);
    expect(clampInt('128.9', 1, 65535)).toBe(128);
    expect(clampInt('70000', 1, 65535)).toBe(65535);
    expect(clampInt('bad', 1, 65535)).toBe(1);
  });

  it('比較 gufo 版本，無法判斷時不視為較舊', () => {
    expect(isOlderVersion('0.39.2', '0.40.0')).toBe(true);
    expect(isOlderVersion('v0.9.0', '0.40.0')).toBe(true);
    expect(isOlderVersion('0.40.0', '0.40.0')).toBe(false);
    expect(isOlderVersion('0.43.0', '0.40.0')).toBe(false);
    expect(isOlderVersion('1.0', '0.40.0')).toBe(false);
    expect(isOlderVersion('0.40', '0.40.1')).toBe(true);
    expect(isOlderVersion(null, '0.40.0')).toBe(false);
    expect(isOlderVersion('dev', '0.40.0')).toBe(false);
  });
});
