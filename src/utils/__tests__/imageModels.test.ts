import { describe, expect, it } from 'vitest';
import {
  isImageModelFamily,
  isTurboImageFamily,
  parseImageLoraDefaults,
  parseImageLoraSpecs,
  validateImageSize,
} from '../imageModels';

describe('imageModels', () => {
  it('detects image and turbo model families', () => {
    expect(isImageModelFamily('qwen-image-2.1')).toBe(true);
    expect(isImageModelFamily('qwen-image-2.1-turbo')).toBe(true);
    expect(isImageModelFamily('qwen4-35b-a3b')).toBe(false);
    expect(isTurboImageFamily('qwen-image-2.1-turbo')).toBe(true);
    expect(isTurboImageFamily('qwen-image-2.1')).toBe(false);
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

  it('parses LoRA specs and default scales', () => {
    expect(parseImageLoraSpecs('a=C:\\a.safetensors\nbadline\nb=D:\\b.safetensors')).toEqual([
      'a=C:\\a.safetensors',
      'b=D:\\b.safetensors',
    ]);
    expect(parseImageLoraDefaults('a:0.8, b:0.5; c:1.0')).toEqual(['a:0.8', 'b:0.5', 'c:1.0']);
  });
});
