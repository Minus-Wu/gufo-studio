import { describe, expect, it } from 'vitest';
import { ImageServerConfig } from '../../types';
import {
  applyImageProfileToConfig,
  combineImageDimensions,
  getImageFamilyLabel,
  IMAGE_FAMILY_CARDS,
  isImageModelFamily,
  isTurboImageFamily,
  parseImageLoraDefaults,
  parseImageLoraRows,
  parseImageLoraSpecs,
  sanitizeLoraAlias,
  serializeImageLoraRows,
  snapImageDimension,
  splitImageSize,
  toImageProfileSnapshot,
  validateImageSize,
} from '../imageModels';

describe('imageModels', () => {
  it('detects image and turbo model families including custom extensions', () => {
    expect(isImageModelFamily('qwen-image-2.1')).toBe(true);
    expect(isImageModelFamily('qwen-image-2.1-turbo')).toBe(true);
    expect(isImageModelFamily('flux-klein')).toBe(true);
    expect(isImageModelFamily('krea2')).toBe(true);
    expect(isImageModelFamily('custom-image')).toBe(true);
    expect(isImageModelFamily('qwen4-35b-a3b')).toBe(false);
    expect(isTurboImageFamily('qwen-image-2.1-turbo')).toBe(true);
    expect(isTurboImageFamily('qwen-image-2.1')).toBe(false);
    expect(getImageFamilyLabel('flux-klein')).toBe('FLUX Klein');
    expect(IMAGE_FAMILY_CARDS.length).toBeGreaterThanOrEqual(5);
  });

  it('validates Qwen-Image-2.1 dimensions', () => {
    expect(validateImageSize('auto')).toBeNull();
    expect(validateImageSize('1024x1024')).toBeNull();
    expect(validateImageSize('2048x2048')).toBeNull();
    expect(validateImageSize('1000x1000')).toContain('32');
    expect(validateImageSize('16x1024')).toContain('32');
    expect(validateImageSize('4096x2048')).toContain('4.5 MP');
    expect(validateImageSize('invalid')).toContain('auto');
  });

  it('combines and splits width/height dimension inputs', () => {
    expect(combineImageDimensions('', '')).toEqual({ size: 'auto', error: null });
    expect(combineImageDimensions('1024', '')).toEqual({
      size: '1024x',
      error: '請同時填寫寬度與高度，或兩欄皆留空使用 auto。',
    });
    expect(combineImageDimensions('', '768')).toEqual({
      size: 'x768',
      error: '請同時填寫寬度與高度，或兩欄皆留空使用 auto。',
    });
    expect(combineImageDimensions('1344', '768')).toEqual({ size: '1344x768', error: null });
    expect(combineImageDimensions('1000', '1000').error).toContain('32');

    expect(splitImageSize('1344x768')).toEqual({ width: '1344', height: '768' });
    expect(splitImageSize('1024 × 1536')).toEqual({ width: '1024', height: '1536' });
    expect(splitImageSize('auto')).toEqual({ width: '', height: '' });
    expect(splitImageSize('')).toEqual({ width: '', height: '' });
  });

  it('snaps slider dimensions to preset ticks and 32px multiples', () => {
    // 靠近預設刻度 ±40 時自動貼近
    expect(snapImageDimension(1000)).toBe(1024);
    expect(snapImageDimension(1058)).toBe(1024);
    expect(snapImageDimension(2020)).toBe(2048);
    expect(snapImageDimension(530)).toBe(512);
    expect(snapImageDimension(780)).toBe(768);

    // 遠離刻度時四捨五入為 32 的倍數
    expect(snapImageDimension(960)).toBe(960);
    expect(snapImageDimension(1250)).toBe(1248);

    // 超出範圍會限制於滑桿上下限
    expect(snapImageDimension(100)).toBe(256);
    expect(snapImageDimension(3000)).toBe(2048);
  });

  it('parses LoRA specs and default scales', () => {
    expect(parseImageLoraSpecs('a=C:\\a.safetensors\nbadline\nb=D:\\b.safetensors')).toEqual([
      'a=C:\\a.safetensors',
      'b=D:\\b.safetensors',
    ]);
    expect(parseImageLoraDefaults('a:0.8, b:0.5; c:1.0')).toEqual(['a:0.8', 'b:0.5', 'c:1.0']);
  });

  it('sanitizes aliases and roundtrips structured LoRA rows', () => {
    expect(sanitizeLoraAlias('my style=v1:test.safetensors')).toBe('my_style_v1_test');
    const rows = parseImageLoraRows(
      'style=D:\\LoRAs\\style.safetensors\nfix=D:\\LoRAs\\fix.safetensors',
      'style:0.75'
    );
    expect(rows).toEqual([
      {
        name: 'style',
        path: 'D:\\LoRAs\\style.safetensors',
        enabledByDefault: true,
        defaultScale: 0.75,
      },
      {
        name: 'fix',
        path: 'D:\\LoRAs\\fix.safetensors',
        enabledByDefault: false,
        defaultScale: 0.8,
      },
    ]);
    expect(serializeImageLoraRows(rows)).toEqual({
      loras: 'style=D:\\LoRAs\\style.safetensors\nfix=D:\\LoRAs\\fix.safetensors',
      lora_defaults: 'style:0.75',
    });
  });

  it('snapshots and applies image model profiles while preserving port and auto_start', () => {
    const base: ImageServerConfig = {
      auto_start: true,
      model_family: 'qwen-image-2.1-turbo',
      model_path: 'D:\\Models\\Qwen-Image-2.1-Turbo',
      served_model_name: 'Qwen-Turbo',
      port: 12225,
      max_request_bytes: 67108864,
      steps_default: 8,
      loras: 'a=D:\\a.safetensors',
      lora_defaults: 'a:0.8',
      extra_args: '--log-level debug',
      profiles: [],
      active_profile_id: '',
    };
    const snap = toImageProfileSnapshot(base, 'img-1', 'Turbo Preset');
    const edited: ImageServerConfig = {
      ...base,
      port: 12230,
      auto_start: false,
      model_family: 'flux-klein',
      model_path: 'D:\\Models\\flux.safetensors',
      served_model_name: 'FLUX',
      steps_default: 20,
      loras: '',
      lora_defaults: '',
      extra_args: '',
    };
    const restored = applyImageProfileToConfig(edited, snap);
    expect(restored.port).toBe(12230);
    expect(restored.auto_start).toBe(false);
    expect(restored.model_family).toBe('qwen-image-2.1-turbo');
    expect(restored.served_model_name).toBe('Qwen-Turbo');
    expect(restored.steps_default).toBe(8);
    expect(restored.active_profile_id).toBe('img-1');
  });
});
