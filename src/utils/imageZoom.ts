/**
 * 圖片檢視的縮放與位置。
 *
 * 位置以圖片座標記錄，與顯示區域的大小無關，所以兩張圖片可以共用同一個值，
 * 切換版面或調整視窗大小後也仍停在圖片的同一處。
 */
export interface ImageZoom {
  /** 相對於「符合視窗」的倍率。 */
  scale: number;
  /** 顯示在區域正中央的圖片位置，0 到 1。 */
  x: number;
  y: number;
}

/** 顯示區域的大小，以及圖片在符合視窗時的大小（像素）。 */
export interface ZoomArea {
  width: number;
  height: number;
  imageWidth: number;
  imageHeight: number;
}

export const FIT_ZOOM: ImageZoom = { scale: 1, x: 0.5, y: 0.5 };
export const ZOOM_STEP = 1.25;
export const DOUBLE_CLICK_ZOOM = 3;

const MIN_SCALE = 0.1;
const MAX_SCALE = 40;

/** 圖片比區域大時不露出空白，比區域小時置中，因此不會被拖出畫面。 */
const clampAxis = (position: number, area: number, scaledImage: number) => {
  const halfVisible = scaledImage > 0 ? area / (2 * scaledImage) : 0.5;
  if (halfVisible >= 0.5) return 0.5;
  return Math.min(1 - halfVisible, Math.max(halfVisible, position));
};

/** 縮放 `factor` 倍，並讓游標下的位置不動。`offset` 是游標與區域中央的距離。 */
export function zoomAt(
  zoom: ImageZoom,
  factor: number,
  offset: { x: number; y: number },
  area: ZoomArea,
): ImageZoom {
  let scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, zoom.scale * factor));
  // 經過符合視窗的大小時停一下，否則很難剛好回到這個大小
  if ((zoom.scale - 1) * (scale - 1) < 0 || Math.abs(scale - 1) < 1e-6) scale = 1;

  const axis = (position: number, distance: number, size: number, image: number) =>
    clampAxis(
      position + distance / (image * zoom.scale) - distance / (image * scale),
      size,
      image * scale,
    );
  return {
    scale,
    x: axis(zoom.x, offset.x, area.width, area.imageWidth),
    y: axis(zoom.y, offset.y, area.height, area.imageHeight),
  };
}

/** 將圖片拖曳 `dx`、`dy` 像素。 */
export function panBy(zoom: ImageZoom, dx: number, dy: number, area: ZoomArea): ImageZoom {
  const width = area.imageWidth * zoom.scale;
  const height = area.imageHeight * zoom.scale;
  return {
    scale: zoom.scale,
    x: clampAxis(zoom.x - dx / width, area.width, width),
    y: clampAxis(zoom.y - dy / height, area.height, height),
  };
}

/** 滾輪一格約 1.2 倍。觸控板的雙指縮放以 Ctrl＋滾輪事件送出，每次的數值小很多。 */
export function wheelFactor(event: Pick<WheelEvent, 'deltaY' | 'deltaMode' | 'ctrlKey'>): number {
  const pixels = event.deltaY * [1, 33, 300][event.deltaMode];
  const [limit, speed] = event.ctrlKey ? [20, 0.01] : [300, 0.002];
  return Math.exp(-Math.min(limit, Math.max(-limit, pixels)) * speed);
}

/** 套用在圖片上的 CSS transform；百分比以圖片符合視窗時的大小為準。 */
export const zoomTransform = ({ scale, x, y }: ImageZoom): string =>
  `translate(${(0.5 - x) * scale * 100}%, ${(0.5 - y) * scale * 100}%) scale(${scale})`;
