import { describe, expect, it } from 'vitest';
import {
  clampInt,
  clampNumber,
  engineHttpBindHost,
  isManagedModelId,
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

  it('locks bare HTTP engine bind host to loopback when API key and HTTPS are active on wildcard host', () => {
    expect(engineHttpBindHost('0.0.0.0', '', true)).toBe('0.0.0.0');
    expect(engineHttpBindHost('0.0.0.0', 'sk-test', true)).toBe('127.0.0.1');
    expect(engineHttpBindHost('[::]', 'sk-test', true)).toBe('::1');
    expect(engineHttpBindHost('0.0.0.0', 'sk-test', false)).toBe('0.0.0.0');
    expect(engineHttpBindHost('192.168.1.50', 'sk-test', true)).toBe('192.168.1.50');
  });
});
