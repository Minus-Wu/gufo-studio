import React, { useEffect, useRef, useState } from 'react';
import {
  DOUBLE_CLICK_ZOOM,
  FIT_ZOOM,
  ImageZoom,
  panBy,
  wheelFactor,
  ZoomArea,
  zoomAt,
  zoomTransform,
} from '../../utils/imageZoom';
import { useStableCallback } from '../../utils/useStableCallback';

export type UpdateZoom = (update: (zoom: ImageZoom) => ImageZoom) => void;

/** 讀取顯示區域與其中圖片的大小；`offsetWidth` 不受 transform 影響，就是符合視窗時的大小。 */
export function measureZoomArea(pane: Element | null | undefined): ZoomArea {
  const image = pane?.querySelector<HTMLElement>('.image-zoom-img');
  return {
    width: pane?.clientWidth ?? 0,
    height: pane?.clientHeight ?? 0,
    imageWidth: image?.offsetWidth ?? 0,
    imageHeight: image?.offsetHeight ?? 0,
  };
}

const offsetFromCenter = (pane: Element, event: { clientX: number; clientY: number }) => {
  const rect = pane.getBoundingClientRect();
  return {
    x: event.clientX - rect.left - rect.width / 2,
    y: event.clientY - rect.top - rect.height / 2,
  };
};

interface ZoomPaneProps {
  zoom: ImageZoom;
  onZoom: UpdateZoom;
  onPress?: () => void;
  /** 圖片沒有放大、不需要移動時，拖曳改為執行這個動作。 */
  onDragAtFit?: (clientX: number) => void;
  children: React.ReactNode;
}

/** 可用滾輪縮放、拖曳移動的區域，內容為一或多個 `ZoomLayer`。 */
export const ZoomPane: React.FC<ZoomPaneProps> = ({
  zoom,
  onZoom,
  onPress,
  onDragAtFit,
  children,
}) => {
  const paneRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ x: number; y: number } | null>(null);
  const canPan = zoom.scale > 1;

  const handleWheel = useStableCallback((e: WheelEvent) => {
    const pane = paneRef.current;
    if (!pane) return;
    e.preventDefault();
    const [offset, area] = [offsetFromCenter(pane, e), measureZoomArea(pane)];
    onZoom((current) => zoomAt(current, wheelFactor(e), offset, area));
  });
  // React 的 onWheel 是 passive，無法阻止頁面捲動
  useEffect(() => {
    const pane = paneRef.current;
    pane?.addEventListener('wheel', handleWheel, { passive: false });
    return () => pane?.removeEventListener('wheel', handleWheel);
  }, [handleWheel]);

  return (
    <div
      ref={paneRef}
      className={`image-zoom-pane ${canPan ? 'can-pan' : onDragAtFit ? 'can-split' : ''}`}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        onPress?.();
        e.currentTarget.setPointerCapture(e.pointerId);
        dragRef.current = { x: e.clientX, y: e.clientY };
        if (!canPan) onDragAtFit?.(e.clientX);
      }}
      onPointerMove={(e) => {
        const from = dragRef.current;
        if (!from) return;
        dragRef.current = { x: e.clientX, y: e.clientY };
        if (!canPan) {
          onDragAtFit?.(e.clientX);
          return;
        }
        const area = measureZoomArea(e.currentTarget);
        onZoom((current) => panBy(current, e.clientX - from.x, e.clientY - from.y, area));
      }}
      onLostPointerCapture={() => {
        dragRef.current = null;
      }}
      onDoubleClick={(e) => {
        const [offset, area] = [
          offsetFromCenter(e.currentTarget, e),
          measureZoomArea(e.currentTarget),
        ];
        onZoom((current) =>
          current.scale === 1 ? zoomAt(current, DOUBLE_CLICK_ZOOM, offset, area) : FIT_ZOOM,
        );
      }}
    >
      {children}
    </div>
  );
};

const ratioFromSize = (size: string | undefined) => {
  const match = /^(\d+)x(\d+)$/.exec(size ?? '');
  return match ? Number(match[1]) / Number(match[2]) : null;
};

interface ZoomLayerProps {
  src: string;
  alt: string;
  zoom: ImageZoom;
  onZoom: UpdateZoom;
  /** 例如 `1024x1536`；由引擎決定大小時是 `auto`。 */
  size?: string;
}

export const ZoomLayer: React.FC<ZoomLayerProps> = ({ src, alt, zoom, onZoom, size }) => {
  const imageRef = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState<{ src: string; ratio: number } | null>(null);
  // 讀到圖片前還不知道比例，先沿用前一張的，否則放大時切換圖片會跳動一下
  const ratio =
    loaded?.src === src ? loaded.ratio : (ratioFromSize(size) ?? loaded?.ratio ?? null);

  // 切換版面、調整視窗大小或得知圖片比例後，原本的位置可能會露出空白
  useEffect(() => {
    const image = imageRef.current;
    const pane = image?.closest('.image-zoom-pane');
    if (!image || !pane || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const area = measureZoomArea(pane);
      onZoom((current) => panBy(current, 0, 0, area));
    });
    observer.observe(pane);
    observer.observe(image);
    return () => observer.disconnect();
  }, [onZoom]);

  return (
    <img
      ref={imageRef}
      className={`image-zoom-img ${ratio ? 'has-ratio' : ''}`}
      src={src}
      alt={alt}
      draggable={false}
      // 解碼完成才換圖，來回切換比較時不會閃爍
      decoding="sync"
      style={
        {
          transform: zoomTransform(zoom),
          '--image-ratio': ratio ?? undefined,
        } as React.CSSProperties
      }
      onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) => {
        if (naturalWidth && naturalHeight) setLoaded({ src, ratio: naturalWidth / naturalHeight });
      }}
    />
  );
};
