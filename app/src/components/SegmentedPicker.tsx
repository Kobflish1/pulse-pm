import React from 'react';

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  hint?: string;
  accent?: 'vermilion' | 'cobalt' | 'ink';
  disabled?: boolean;
  testId?: string;
}

interface SegmentedPickerProps<T extends string> {
  ariaLabel: string;
  value: T;
  options: readonly SegmentOption<T>[];
  onChange: (value: T) => void;
  size?: 'sm' | 'md';
  className?: string;
  testId?: string;
}

export function SegmentedPicker<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  size = 'md',
  className = '',
  testId,
}: SegmentedPickerProps<T>): React.ReactElement {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      data-custom-select="true"
      data-styled="true"
      data-testid={testId}
      className={`grid rounded-[2px] bg-canvas p-[3px] gap-[3px] ${className}`}
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
    >
      {options.map((opt) => {
        const selected = opt.value === value;
        const barColor =
          opt.accent === 'vermilion'
            ? '#DE623D'
            : opt.accent === 'cobalt'
              ? '#5E9ED6'
              : '#F3F2EE';

        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={selected}
            disabled={opt.disabled}
            data-testid={opt.testId}
            onClick={() => onChange(opt.value)}
            className={`relative flex items-center justify-center gap-1.5 rounded-[1px] font-medium transition-colors duration-150 ease-detent ${
              size === 'sm' ? 'h-8 px-2.5 text-[12px]' : 'h-9 px-3 text-[13px]'
            } ${
              selected
                ? 'bg-surface-alt text-ink'
                : 'bg-transparent text-muted hover:text-ink hover:bg-surface/60'
            } ${opt.disabled ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer'}`}
          >
            <span className="whitespace-nowrap">{opt.label}</span>
            {opt.hint ? (
              <span
                className={`text-[12px] tabular-nums-sans whitespace-nowrap ${
                  opt.hint.length > 6 ? 'hidden sm:inline' : ''
                } ${selected ? 'text-muted' : 'text-muted/75'}`}
              >
                {opt.hint}
              </span>
            ) : null}
            {selected ? (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px]"
                style={{ backgroundColor: barColor }}
              />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
