/**
 * Heckbert nice-axis tick generator strictly using mantissas {1, 2, 2.5, 5} * 10^k
 * with exact integer multiples so axis ticks remain uniform and clean.
 */

export interface NiceAxisSpec {
  min: number;
  max: number;
  interval: number;
  ticks: number[];
}

const NICE_MANTISSAS = [1, 2, 2.5, 5, 10] as const;

function roundClean(val: number, step: number): number {
  const decimals = step >= 1 ? 0 : Math.min(6, Math.max(1, Math.ceil(-Math.log10(step)) + 1));
  return Number(val.toFixed(decimals));
}

export function buildNiceAxis(
  dataMin: number,
  dataMax: number,
  targetTickCount = 5,
  options?: { clampMin?: number; clampMax?: number; fixedStep?: number },
): NiceAxisSpec {
  if (options?.fixedStep && options.fixedStep > 0) {
    const step = options.fixedStep;
    const min = roundClean(Math.floor(dataMin / step) * step, step);
    const max = roundClean(Math.ceil(dataMax / step) * step, step);
    const ticks: number[] = [];
    for (let v = min; v <= max + step * 0.001; v += step) {
      ticks.push(roundClean(v, step));
    }
    return { min, max, interval: step, ticks };
  }

  const rawMin = Math.min(dataMin, dataMax);
  const rawMax = Math.max(dataMin, dataMax);
  const span = rawMax - rawMin || Math.abs(rawMax) * 0.2 || 1;
  const rawStep = span / Math.max(2, targetTickCount - 1);
  const exp = Math.floor(Math.log10(rawStep));
  const pow10 = Math.pow(10, exp);
  const frac = rawStep / pow10;

  let mantissa: number = 10;
  for (const m of NICE_MANTISSAS) {
    if (frac <= m + 1e-9) {
      mantissa = m;
      break;
    }
  }
  const interval = roundClean(mantissa * pow10, mantissa * pow10);
  let min = Math.floor((rawMin - 1e-9) / interval) * interval;
  let max = Math.ceil((rawMax + 1e-9) / interval) * interval;

  if (options?.clampMin !== undefined) {
    min = Math.max(options.clampMin, min);
  }
  if (options?.clampMax !== undefined) {
    max = Math.min(options.clampMax, max);
  }
  if (max <= min) {
    max = min + interval;
  }

  min = roundClean(min, interval);
  max = roundClean(max, interval);

  const ticks: number[] = [];
  const count = Math.round((max - min) / interval);
  for (let i = 0; i <= count; i++) {
    ticks.push(roundClean(min + i * interval, interval));
  }

  return { min, max, interval, ticks };
}
