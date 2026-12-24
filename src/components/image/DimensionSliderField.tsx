import React from 'react';
import {
  IMAGE_DIM_MAJOR_TICKS,
  IMAGE_DIM_SLIDER_MAX,
  IMAGE_DIM_SLIDER_MIN,
  IMAGE_DIMENSION_SNAP_TICKS,
  snapImageDimension,
} from '../../utils/imageModels';

const DEFAULT_FALLBACK_DIM = 1024;
const MAJOR_TICK_SET = new Set<number>(IMAGE_DIM_MAJOR_TICKS);

interface DimensionSliderFieldProps {
  axisLabel: string;
  inputAriaLabel: string;
  sliderAriaLabel: string;
  value: string;
  disabled?: boolean;
  onInputChange: (next: string) => void;
  onSliderChange: (snapped: number) => void;
}

export const DimensionSliderField: React.FC<DimensionSliderFieldProps> = ({
  axisLabel,
  inputAriaLabel,
  sliderAriaLabel,
  value,
  disabled = false,
  onInputChange,
  onSliderChange,
}) => {
  const trimmed = value.trim();
  const parsed = trimmed ? Number.parseInt(trimmed, 10) : Number.NaN;
  const isAuto = !trimmed;
  const sliderValue = Number.isFinite(parsed)
    ? Math.min(IMAGE_DIM_SLIDER_MAX, Math.max(IMAGE_DIM_SLIDER_MIN, parsed))
    : DEFAULT_FALLBACK_DIM;
  const activeTick = Number.isFinite(parsed) ? parsed : null;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    let delta = 0;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') delta = -32;
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') delta = 32;
    if (delta === 0) return;

    e.preventDefault();
    const base = Number.isFinite(parsed) ? parsed : DEFAULT_FALLBACK_DIM;
    const roundedBase = Math.round(base / 32) * 32;
    const next = Math.min(IMAGE_DIM_SLIDER_MAX, Math.max(IMAGE_DIM_SLIDER_MIN, roundedBase + delta));
    onSliderChange(next);
  };

  return (
    <div className="image-dim-row">
      <span className="image-dim-axis">{axisLabel}</span>
      <div className="image-dim-slider-wrap">
        <input
          type="range"
          className={`image-dim-range ${isAuto ? 'is-auto' : ''}`}
          aria-label={sliderAriaLabel}
          min={IMAGE_DIM_SLIDER_MIN}
          max={IMAGE_DIM_SLIDER_MAX}
          step={1}
          value={sliderValue}
          disabled={disabled}
          onChange={(e) => onSliderChange(snapImageDimension(Number(e.target.value)))}
          onKeyDown={handleKeyDown}
        />
        <div className="image-dim-ticks">
          {IMAGE_DIMENSION_SNAP_TICKS.map((tick) => {
            const pct =
              ((tick - IMAGE_DIM_SLIDER_MIN) / (IMAGE_DIM_SLIDER_MAX - IMAGE_DIM_SLIDER_MIN)) * 100;
            const isMajor = MAJOR_TICK_SET.has(tick);
            const isActive = activeTick === tick;
            const isEnd = tick === IMAGE_DIM_SLIDER_MAX;
            return (
              <button
                key={tick}
                type="button"
                className={`image-dim-tick ${isMajor ? 'is-major' : ''} ${
                  isActive ? 'is-active' : ''
                } ${isEnd ? 'is-end' : ''}`}
                style={{ left: `${pct}%` }}
                disabled={disabled}
                title={`設為 ${tick} px`}
                aria-label={`${axisLabel}度設為 ${tick}`}
                onClick={() => onSliderChange(tick)}
              >
                <span className="image-dim-tick-mark" aria-hidden="true" />
                {isMajor && <span className="image-dim-tick-label">{tick}</span>}
              </button>
            );
          })}
        </div>
      </div>
      <input
        type="number"
        className="form-input image-dim-number"
        aria-label={inputAriaLabel}
        min={32}
        max={4096}
        step={32}
        placeholder="auto"
        value={value}
        disabled={disabled}
        onChange={(e) => onInputChange(e.target.value)}
      />
    </div>
  );
};
