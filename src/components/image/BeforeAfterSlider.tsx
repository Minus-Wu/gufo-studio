import React, { useRef, useState } from 'react';
import { MoveHorizontal } from 'lucide-react';

interface BeforeAfterSliderProps {
  beforeUrl: string;
  afterUrl: string;
  beforeLabel?: string;
  afterLabel?: string;
}

export const BeforeAfterSlider: React.FC<BeforeAfterSliderProps> = ({
  beforeUrl,
  afterUrl,
  beforeLabel = '原始參考圖 (Before)',
  afterLabel = '編修結果 (After)',
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [splitPct, setSplitPct] = useState(50);
  const draggingRef = useRef(false);

  const updateSplitFromClientX = (clientX: number) => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pct = ((clientX - rect.left) / Math.max(1, rect.width)) * 100;
    setSplitPct(Math.max(0, Math.min(100, Math.round(pct))));
  };

  return (
    <div className="ba-wrapper">
      <div
        ref={containerRef}
        className="ba-stage"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          draggingRef.current = true;
          updateSplitFromClientX(e.clientX);
        }}
        onPointerMove={(e) => {
          if (draggingRef.current) {
            updateSplitFromClientX(e.clientX);
          }
        }}
        onPointerUp={() => {
          draggingRef.current = false;
        }}
        onPointerCancel={() => {
          draggingRef.current = false;
        }}
      >
        <img
          src={afterUrl}
          alt={afterLabel}
          className="ba-img ba-after"
          draggable={false}
        />
        <img
          src={beforeUrl}
          alt={beforeLabel}
          className="ba-img ba-before"
          style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
          draggable={false}
        />

        <span className="ba-badge ba-badge-left">{beforeLabel}</span>
        <span className="ba-badge ba-badge-right">{afterLabel}</span>

        <div className="ba-divider" style={{ left: `${splitPct}%` }}>
          <div className="ba-handle">
            <MoveHorizontal size={14} />
          </div>
        </div>
      </div>

      <div className="ba-controls">
        <input
          type="range"
          min={0}
          max={100}
          value={splitPct}
          aria-label="左右對比位置"
          onChange={(e) => setSplitPct(Number(e.target.value))}
        />
        <div className="ba-presets">
          {[25, 50, 75].map((pct) => (
            <button
              key={pct}
              type="button"
              className={`toggle-btn ${splitPct === pct ? 'active' : ''}`}
              onClick={() => setSplitPct(pct)}
            >
              {pct}%
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};
