import { describe, expect, it } from 'vitest';
import { FIT_ZOOM, ImageZoom, panBy, wheelFactor, ZoomArea, zoomAt, zoomTransform } from '../imageZoom';

const square: ZoomArea = { width: 800, height: 800, imageWidth: 800, imageHeight: 800 };
/** 橫向區域中的直式圖片，左右留白。 */
const tall: ZoomArea = { width: 1000, height: 800, imageWidth: 320, imageHeight: 800 };
const center = { x: 0, y: 0 };

/** 與區域中央距離 `offset` 的位置，對應到圖片的哪一處。 */
const pointAt = (zoom: ImageZoom, offset: number, imageSize: number) =>
  zoom.x + offset / (imageSize * zoom.scale);

describe('imageZoom 縮放', () => {
  it('游標下的位置在縮放前後不變', () => {
    const offset = { x: 200, y: -120 };
    const first = zoomAt(FIT_ZOOM, 2, offset, square);
    const second = zoomAt(first, 1.7, offset, square);
    expect(first.scale).toBe(2);
    expect(pointAt(first, 200, 800)).toBeCloseTo(0.75);
    expect(pointAt(second, 200, 800)).toBeCloseTo(0.75);
  });

  it('縮小時先停在符合視窗的大小，再繼續縮小並置中', () => {
    const zoomed = zoomAt(FIT_ZOOM, 1.1, { x: 300, y: 300 }, square);
    const fit = zoomAt(zoomed, 0.5, { x: 300, y: 300 }, square);
    expect(fit).toEqual(FIT_ZOOM);
    expect(zoomAt(fit, 0.5, { x: 300, y: 300 }, square)).toEqual({ scale: 0.5, x: 0.5, y: 0.5 });
  });

  it('觸控板每次只縮放一點點時不會卡在符合視窗的大小', () => {
    expect(zoomAt(FIT_ZOOM, 1.002, center, square).scale).toBeCloseTo(1.002);
    expect(zoomAt(FIT_ZOOM, 0.998, center, square).scale).toBeCloseTo(0.998);
  });

  it('倍率有上下限', () => {
    expect(zoomAt(FIT_ZOOM, 1e6, center, square).scale).toBe(40);
    expect(zoomAt({ ...FIT_ZOOM, scale: 0.5 }, 1e-6, center, square).scale).toBe(0.1);
  });

  it('無法取得大小時仍可縮放，位置維持在中央', () => {
    const empty = { width: 0, height: 0, imageWidth: 0, imageHeight: 0 };
    expect(zoomAt(FIT_ZOOM, 2, { x: 10, y: 10 }, empty)).toEqual({ scale: 2, x: 0.5, y: 0.5 });
    expect(panBy({ ...FIT_ZOOM, scale: 2 }, 10, 10, empty)).toEqual({ scale: 2, x: 0.5, y: 0.5 });
  });
});

describe('imageZoom 移動', () => {
  it('依拖曳的距離移動，到圖片邊緣為止', () => {
    const zoomed = { scale: 2, x: 0.5, y: 0.5 };
    expect(panBy(zoomed, 160, 0, square)).toEqual({ scale: 2, x: 0.4, y: 0.5 });
    expect(panBy(zoomed, 9999, -9999, square)).toEqual({ scale: 2, x: 0.25, y: 0.75 });
  });

  it('圖片仍比區域窄的方向固定置中，不會被拖出畫面', () => {
    const zoomed = zoomAt(FIT_ZOOM, 2, { x: 400, y: 0 }, tall);
    expect(zoomed.x).toBe(0.5);
    expect(panBy(zoomed, 500, 100, tall)).toEqual({ scale: 2, x: 0.5, y: 0.4375 });
  });

  it('以圖片符合視窗時的大小換算成 transform', () => {
    expect(zoomTransform(FIT_ZOOM)).toBe('translate(0%, 0%) scale(1)');
    expect(zoomTransform({ scale: 2, x: 0.25, y: 0.75 })).toBe('translate(50%, -50%) scale(2)');
  });
});

describe('imageZoom 滾輪', () => {
  const wheel = (deltaY: number, deltaMode = 0, ctrlKey = false) =>
    wheelFactor({ deltaY, deltaMode, ctrlKey });

  it('向上放大、向下縮小，一上一下回到原本的大小', () => {
    expect(wheel(-100)).toBeCloseTo(1.22, 2);
    expect(wheel(-100) * wheel(100)).toBeCloseTo(1);
    expect(wheel(-3, 1)).toBeCloseTo(wheel(-99));
  });

  it('單次事件的數值很大時限制幅度', () => {
    expect(wheel(-100000)).toBeCloseTo(Math.exp(0.6));
    expect(wheel(-100, 0, true)).toBeCloseTo(Math.exp(0.2));
  });
});
