import React from 'react';

export interface HairlineSliderProps {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  displayValue: string;
  secondaryLabel?: string;
  accent?: 'vermilion' | 'cobalt' | 'neutral';
  ticks?: readonly { value: number; label: string }[];
  disabled?: boolean;
  testId?: string;
  onChange: (value: number) => void;
}

export const HairlineSlider: React.FC<HairlineSliderProps> = ({
  id,
  label,
  value,
  min,
  max,
  step = 1,
  displayValue,
  secondaryLabel,
  accent = 'vermilion',
  ticks,
  disabled = false,
  testId,
  onChange,
}) => {
  const ratio = max > min ? Math.min(1, Math.max(0, (value - min) / (max - min))) : 0;
  const pct = `${(ratio * 100).toFixed(2)}%`;

  const fillColor =
    accent === 'cobalt' ? '#5E9ED6' : accent === 'neutral' ? '#A69086' : '#DE623D';

  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={id} className="text-[12px] font-medium text-muted tracking-[0.01em]">
          {label}
        </label>
        <div className="flex items-baseline gap-2">
          {secondaryLabel ? (
            <span className="text-[12px] text-muted">{secondaryLabel}</span>
          ) : null}
          <span
            className="tabular-nums-mono text-[13px] font-medium text-ink"
            data-testid={testId ? `${testId}-value` : undefined}
          >
            {displayValue}
          </span>
        </div>
      </div>

      <div className="relative flex h-6 items-center select-none">
        <input
          id={id}
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          disabled={disabled}
          data-custom-slider="true"
          data-styled="true"
          data-testid={testId}
          aria-label={label}
          aria-valuetext={displayValue}
          onChange={(e) => onChange(Number(e.target.value))}
          className="pulse-slider"
        />
        <div
          aria-hidden="true"
          className="pulse-slider-track pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 h-[2px] bg-rule"
        >
          <div
            className="h-full transition-[width] duration-75 ease-detent"
            style={{ width: pct, backgroundColor: fillColor }}
          />
          {/* Subtle vernier end markers */}
          <div className="absolute left-0 top-1/2 -translate-y-1/2 w-[1px] h-2 bg-muted/40" />
          <div className="absolute left-1/2 top-1/2 -translate-y-1/2 w-[1px] h-1.5 bg-muted/30" />
          <div className="absolute right-0 top-1/2 -translate-y-1/2 w-[1px] h-2 bg-muted/40" />
          {/* Precision vertical detent thumb */}
          <div
            className="pulse-slider-thumb-visual absolute top-1/2 h-4 w-[10px] -translate-x-1/2 -translate-y-1/2 rounded-[1px] bg-ink flex items-center justify-center"
            style={{ left: pct }}
          >
            <span
              className="block h-2.5 w-[2px]"
              style={{ backgroundColor: fillColor }}
            />
          </div>
        </div>
      </div>

      {ticks && ticks.length > 0 ? (
        <div className="flex items-center justify-between">
          {ticks.map((t) => {
            const active = Math.abs(t.value - value) < (step || 1) * 0.6;
            return (
              <button
                key={t.value}
                type="button"
                disabled={disabled}
                onClick={() => onChange(t.value)}
                className={`text-[12px] tabular-nums-sans transition-colors duration-150 ease-detent px-1 py-0.5 rounded-[2px] ${
                  active
                    ? 'text-ink font-medium bg-surface-alt'
                    : 'text-muted hover:text-ink'
                }`}
              >
                {t.label}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
};
