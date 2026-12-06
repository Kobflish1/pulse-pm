import { useEffect, useRef } from 'react';
import * as echarts from 'echarts/core';
import { BarChart, LineChart, ScatterChart } from 'echarts/charts';
import {
  GridComponent,
  MarkAreaComponent,
  MarkLineComponent,
  MarkPointComponent,
  TooltipComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsCoreOption } from 'echarts/core';

echarts.use([
  LineChart,
  BarChart,
  ScatterChart,
  GridComponent,
  TooltipComponent,
  MarkLineComponent,
  MarkPointComponent,
  MarkAreaComponent,
  CanvasRenderer,
]);

interface EChartBoxProps {
  option: EChartsCoreOption;
  className?: string;
  heightPx?: number;
  heroChart?: boolean;
  ariaLabel?: string;
}

export function EChartBox({
  option,
  className = '',
  heightPx,
  heroChart = false,
  ariaLabel = 'Interactive quantitative chart',
}: EChartBoxProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
    const instance = echarts.init(el, undefined, {
      renderer: 'canvas',
      devicePixelRatio: dpr,
    });
    chartRef.current = instance;

    const ro = new ResizeObserver(() => {
      if (chartRef.current && !chartRef.current.isDisposed()) {
        chartRef.current.resize();
      }
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      instance.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const inst = chartRef.current;
    if (!inst || inst.isDisposed()) return;
    inst.setOption(option, { notMerge: true, lazyUpdate: false });
  }, [option]);

  return (
    <div
      ref={hostRef}
      style={heightPx ? { height: `${heightPx}px`, width: '100%' } : { width: '100%' }}
      className={className}
      role="img"
      aria-label={ariaLabel}
      {...(heroChart ? { 'data-hero-chart': 'true', 'data-insight': 'true' } : { 'data-insight': 'true' })}
    />
  );
}
