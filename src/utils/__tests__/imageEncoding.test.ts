import { describe, expect, it } from 'vitest';
import { convertDataUrlToPngBase64 } from '../imageEncoding';

/** 產生含合法 IHDR（16x24）的最小 PNG 位元組並轉為 Base64。 */
function makeMinimalPngBase64(width: number, height: number): string {
  const bytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // signature
    0x00, 0x00, 0x00, 0x0d, // IHDR length = 13
    0x49, 0x48, 0x44, 0x52, // "IHDR"
    (width >>> 24) & 0xff,
    (width >>> 16) & 0xff,
    (width >>> 8) & 0xff,
    width & 0xff,
    (height >>> 24) & 0xff,
    (height >>> 16) & 0xff,
    (height >>> 8) & 0xff,
    height & 0xff,
    0x08, 0x06, 0x00, 0x00, 0x00, // bit depth, RGBA, etc.
  ]);
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

describe('convertDataUrlToPngBase64', () => {
  it('returns raw base64 and parsed dimensions directly for PNG data URLs', async () => {
    const rawPngB64 = makeMinimalPngBase64(320, 180);
    const result = await convertDataUrlToPngBase64(`data:image/png;base64,${rawPngB64}`);
    expect(result).toEqual({
      base64: rawPngB64,
      width: 320,
      height: 180,
    });
  });

  it('detects PNG header even when MIME label is omitted or inaccurate', async () => {
    const rawPngB64 = makeMinimalPngBase64(64, 48);
    const result = await convertDataUrlToPngBase64(`data:application/octet-stream;base64,${rawPngB64}`);
    expect(result).toEqual({
      base64: rawPngB64,
      width: 64,
      height: 48,
    });
  });
});
