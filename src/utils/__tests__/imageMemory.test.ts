import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  acceptShortage,
  checkImageMemory,
  findShortage,
  MemoryShortage,
  outputPixels,
  shouldAskAbout,
  sizeToPixels,
} from '../imageMemory';

const invokeMock = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const GIB = 2 ** 30;
const check = (available: number, required: number, primary = 0) => ({
  available_bytes: available * GIB,
  required_bytes: required * GIB,
  primary_bytes: primary * GIB,
  primary_pid: primary > 0 ? 10 : null,
});

describe('findShortage', () => {
  // 數值取自實測：Qwen4-35B-A3B、Qwen-Image-2.1-Turbo、認可量上限 95.6 GiB
  it.each([
    ['已載入 Qwen4，生圖模型尚未載入', check(31.9, 39.5, 41.9), true],
    // 依當時的設定推算剩餘約 39 GiB，不分尺寸的舊估算（38.8）會剛好通過
    ['Qwen4 改用較小的 context，生成 1024×1024', check(39, 40.8, 33.3), true],
    ['兩者都已載入', check(0.4, 2.6, 41.9), true],
    ['沒有 Qwen4，生圖模型尚未載入', check(73, 39.5), false],
    ['沒有 Qwen4，生圖模型已載入且開著遊戲', check(35, 2.6), false],
  ])('%s', (_name, input, short) => {
    expect(findShortage(input) !== null).toBe(short);
  });

  it('計算停止對話引擎後是否足夠', () => {
    expect(findShortage(check(31.9, 39.5, 41.9))).toMatchObject({ enoughAfterStop: true });
    expect(findShortage(check(5, 39.5, 20))).toMatchObject({
      freeable: 20 * GIB,
      enoughAfterStop: false,
    });
    expect(findShortage(check(5, 39.5))).toMatchObject({ freeable: 0, enoughAfterStop: false });
  });
});

describe('checkImageMemory', () => {
  it('無法判斷或檢查失敗時視為足夠', async () => {
    invokeMock.mockResolvedValueOnce(null);
    expect(await checkImageMemory(1024 * 1024)).toBeNull();
    expect(invokeMock).toHaveBeenLastCalledWith('check_image_memory', { pixels: 1024 * 1024 });
    invokeMock.mockRejectedValueOnce('unknown command');
    expect(await checkImageMemory(1024 * 1024)).toBeNull();
  });
});

describe('輸出的像素數', () => {
  afterEach(() => vi.unstubAllGlobals());
  const photo = new Blob(['x']);

  it('依指定的尺寸計算，auto 視為一百萬像素', async () => {
    expect(sizeToPixels('2048x1024')).toBe(2048 * 1024);
    expect(sizeToPixels('auto')).toBe(1024 * 1024);
    expect(await outputPixels('2048x2048', photo)).toBe(2048 * 2048);
  });

  it('尺寸為 auto 且有起始圖時沿用起始圖的尺寸，讀取失敗時改用一般估算', async () => {
    const bitmap = { width: 2000, height: 1500, close: vi.fn() };
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));
    expect(await outputPixels('auto', photo)).toBe(3_000_000);
    expect(await outputPixels('auto')).toBe(1024 * 1024);
    vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error('decode')));
    expect(await outputPixels('auto', photo)).toBe(1024 * 1024);
  });
});

describe('shouldAskAbout', () => {
  const small = 1024 * 1024;
  const large = 2048 * 2048;
  const shortage = (primaryPid: number | null): MemoryShortage => ({
    available: 1,
    required: 2,
    freeable: 0,
    enoughAfterStop: false,
    primaryPid,
  });

  it('選擇仍要生成後不再詢問，直到對話引擎改變', () => {
    expect(shouldAskAbout(null, small)).toBe(false);
    expect(shouldAskAbout(shortage(null), small)).toBe(true);
    expect(shouldAskAbout(shortage(10), small)).toBe(true);
    acceptShortage(shortage(10), small);
    expect(shouldAskAbout(shortage(10), small)).toBe(false);
    expect(shouldAskAbout(shortage(11), small)).toBe(true);
    expect(shouldAskAbout(shortage(null), small)).toBe(true);
  });

  it('改為生成更大的圖片時再次詢問', () => {
    acceptShortage(shortage(10), small);
    expect(shouldAskAbout(shortage(10), large)).toBe(true);
    acceptShortage(shortage(10), large);
    expect(shouldAskAbout(shortage(10), large)).toBe(false);
    expect(shouldAskAbout(shortage(10), small)).toBe(false);
  });
});
