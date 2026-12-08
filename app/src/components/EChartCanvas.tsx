import React, { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import type { ECharts, EChartsCoreOption } from 'echarts';
import { publishChartTelemetry, unpublishChartTelemetry } from '@/lib/chartTelemetry';

export interface EChartCanvasProps {
  id: string;
  title: string;
  option: EChartsCoreOption;
  yTicks: number[];
  seriesCount: number;
  pointCount: number;
  hasNonFlatSeries?: boolean;
  minFontPx?: number;
  className?: string;
  heroChart?: boolean;
}

export const EChartCanvas: React.FC<EChartCanvasProps> = ({
  id,
  title,
  option,
  yTicks,
  seriesCount,
  pointCount,
  hasNonFlatSeries = true,
  minFontPx = 12,
  className = '',
  heroChart = false,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<ECharts | null>(null);
  const metaRef = useRef({ title, yTicks, seriesCount, pointCount, hasNonFlatSeries, minFontPx });
  metaRef.current = { title, yTicks, seriesCount, pointCount, hasNonFlatSeries, minFontPx };

  const syncTelemetry = () => {
    const el = hostRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cv = el.querySelector('canvas');
    if (cv) {
      cv.setAttribute('data-chart-id', id);
      cv.setAttribute('aria-label', metaRef.current.title);
    }
    publishChartTelemetry(el, {
      id,
      title: metaRef.current.title,
      width_px: Math.max(1, Math.round(rect.width)),
      height_px: Math.max(1, Math.round(rect.height)),
      min_font_px: Math.max(12, metaRef.current.minFontPx),
      y_ticks: metaRef.current.yTicks,
      series_count: metaRef.current.seriesCount,
      point_count: metaRef.current.pointCount,
      has_non_flat_series: metaRef.current.hasNonFlatSeries,
    });
  };

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const instance = echarts.init(el, undefined, {
      renderer: 'canvas',
      devicePixelRatio: Math.min(window.devicePixelRatio || 1, 2),
    });
    chartRef.current = instance;

    const observer = new ResizeObserver(() => {
      if (!chartRef.current) return;
      chartRef.current.resize();
      syncTelemetry();
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      instance.dispose();
      chartRef.current = null;
      unpublishChartTelemetry(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    const instance = chartRef.current;
    if (!instance) return;
    instance.setOption(option, { notMerge: true, lazyUpdate: false });
    syncTelemetry();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [option, title, seriesCount, pointCount, hasNonFlatSeries, minFontPx, yTicks.join(',')]);

  return (
    <div
      ref={hostRef}
      id={id}
      role="img"
      aria-label={title}
      data-hero-chart={heroChart ? 'true' : undefined}
      data-echarts-legend="rect"
      className={`w-full ${className}`}
    />
  );
};
