import React, { useRef, useState } from 'react';
import { MoveHorizontal } from 'lucide-react';
import type { ImageZoom } from '../../utils/imageZoom';
import { useT } from '../../utils/useI18n';
import { UpdateZoom, ZoomPane } from './ZoomPane';

interface CompareSliderProps {
  left: React.ReactNode;
  right: React.ReactNode;
  leftLabel: string;
  rightLabel: string;
  zoom: ImageZoom;
  onZoom: UpdateZoom;
}

const KEY_STEPS: Record<string, number> = { ArrowLeft: -2, ArrowRight: 2 };

/** 兩張圖片重疊，以分隔線左右對比。分隔線固定在畫面上，縮放與移動圖片時不會跟著動。 */
export const CompareSlider: React.FC<CompareSliderProps> = ({
  left,
  right,
  leftLabel,
  rightLabel,
  zoom,
  onZoom,
}) => {
  const { t } = useT();
  const stageRef = useRef<HTMLDivElement>(null);
  const [split, setSplit] = useState(50);

  const moveTo = (clientX: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect?.width) return;
    setSplit(Math.min(100, Math.max(0, ((clientX - rect.left) / rect.width) * 100)));
  };

  return (
    <div ref={stageRef} className="image-compare">
      <ZoomPane zoom={zoom} onZoom={onZoom} onDragAtFit={moveTo}>
        {/* 兩張都要裁切，否則透明或比例不同的圖片會露出另一張 */}
        <div className="image-zoom-layer" style={{ clipPath: `inset(0 0 0 ${split}%)` }}>
          {right}
        </div>
        <div className="image-zoom-layer" style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}>
          {left}
        </div>

        <span className="image-compare-label left">{leftLabel}</span>
        <span className="image-compare-label right">{rightLabel}</span>

        <div
          className="image-compare-divider"
          style={{ left: `${split}%` }}
          role="slider"
          tabIndex={0}
          aria-label={t('image.splitPosition')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(split)}
          // 以滑鼠拖曳時不取得焦點，之後的方向鍵才會切換圖片
          onMouseDown={(e) => e.preventDefault()}
          onPointerDown={(e) => {
            // 只移動分隔線，不可同時拖曳圖片
            e.stopPropagation();
            if (e.button === 0) e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) moveTo(e.clientX);
          }}
          onKeyDown={(e) => {
            const step = KEY_STEPS[e.key];
            if (!step) return;
            e.preventDefault();
            setSplit((current) => Math.min(100, Math.max(0, current + step)));
          }}
        >
          <span className="image-compare-handle">
            <MoveHorizontal size={14} />
          </span>
        </div>
      </ZoomPane>
    </div>
  );
};
