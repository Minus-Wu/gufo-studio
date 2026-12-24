import { describe, expect, it } from 'vitest';
import {
  buildImportedImageMetadata,
  isZipHeaderFromBase64,
  parsePngDimensions,
  parsePngDimensionsFromBase64,
} from '../imageImport';

function makePngHeaderBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13, false);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

describe('imageImport', () => {
  it('從合法 PNG 的 IHDR 解析寬高', () => {
    const bytes = makePngHeaderBytes(1344, 768);
    expect(parsePngDimensions(bytes)).toEqual({ width: 1344, height: 768 });

    const b64 = bytesToBase64(bytes);
    expect(parsePngDimensionsFromBase64(b64)).toEqual({ width: 1344, height: 768 });
    expect(parsePngDimensionsFromBase64(`data:image/png;base64,${b64}`)).toEqual({
      width: 1344,
      height: 768,
    });
  });

  it('非 PNG、尺寸為零或截斷資料回傳 null', () => {
    expect(parsePngDimensions(new Uint8Array([0xff, 0xd8, 0xff]))).toBeNull();
    expect(parsePngDimensions(makePngHeaderBytes(0, 512))).toBeNull();
    expect(parsePngDimensions(makePngHeaderBytes(512, 0))).toBeNull();
    expect(parsePngDimensionsFromBase64('not-valid-base64!!!')).toBeNull();
    expect(parsePngDimensionsFromBase64('YWJj')).toBeNull();
  });

  it('可辨識 ZIP（.gufopkg）開頭 magic bytes', () => {
    const zipB64 = bytesToBase64(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]));
    expect(isZipHeaderFromBase64(zipB64)).toBe(true);
    expect(isZipHeaderFromBase64(`data:application/octet-stream;base64,${zipB64}`)).toBe(true);
    expect(isZipHeaderFromBase64(bytesToBase64(makePngHeaderBytes(64, 64)))).toBe(false);
    expect(isZipHeaderFromBase64('abc')).toBe(false);
  });

  it('含 Metadata 時保留完整欄位並補上缺漏的 size 與 createdAt', () => {
    const parsed = {
      prompt: 'a cute cat',
      negativePrompt: 'blurry',
      modelName: 'Qwen-Image-2.1-Turbo',
      mode: 'generate',
      size: '',
      steps: 8,
      seed: 42,
      guidanceScale: 1.0,
      strength: 1.0,
      background: 'auto',
      loras: [{ name: 'lighting', scale: 0.5 }],
    };

    const result = buildImportedImageMetadata(parsed, {
      width: 1024,
      height: 1024,
      lastModified: 1_750_000_000_000,
    });
    expect(result.hasMetadata).toBe(true);
    expect(result.metadata).toEqual({
      ...parsed,
      size: '1024x1024',
      createdAt: 1_750_000_000_000,
    });
  });

  it('無 Metadata 時建立乾淨的預設欄位並填入實際尺寸', () => {
    const result = buildImportedImageMetadata(null, {
      width: 800,
      height: 600,
      lastModified: 1_760_000_000_000,
    });
    expect(result.hasMetadata).toBe(false);
    expect(result.metadata).toEqual({
      prompt: '',
      negativePrompt: '',
      modelName: '',
      mode: 'generate',
      size: '800x600',
      steps: 0,
      seed: null,
      guidanceScale: 0,
      strength: 1,
      background: 'auto',
      loras: [],
      createdAt: 1_760_000_000_000,
    });
  });
});
