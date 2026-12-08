import { PROTOCOL_FACTS } from '@/data/frozenSnapshot';

export interface ChartTelemetryEntry {
  id: string;
  title: string;
  renderer: 'canvas';
  width_px: number;
  height_px: number;
  min_font_px: number;
  y_ticks: number[];
  series_count: number;
  point_count: number;
  has_non_flat_series: boolean;
  legend_icon: 'rect';
  snapshot_slot: number;
}

declare global {
  interface Window {
    __GUARD_CHART_TELEMETRY__?: {
      charts: ChartTelemetryEntry[];
      byId: Record<string, ChartTelemetryEntry>;
      snapshot_slot: number;
    };
  }
}

const registry = new Map<string, ChartTelemetryEntry>();

export function publishChartTelemetry(
  container: HTMLElement | null,
  entry: Omit<ChartTelemetryEntry, 'renderer' | 'legend_icon' | 'snapshot_slot'>,
): void {
  const full: ChartTelemetryEntry = {
    ...entry,
    renderer: 'canvas',
    legend_icon: 'rect',
    snapshot_slot: PROTOCOL_FACTS.snapshotSlot,
  };

  registry.set(full.id, full);

  if (typeof window !== 'undefined') {
    const charts = Array.from(registry.values());
    const byId: Record<string, ChartTelemetryEntry> = {};
    for (const c of charts) {
      byId[c.id] = c;
    }
    window.__GUARD_CHART_TELEMETRY__ = {
      charts,
      byId,
      snapshot_slot: PROTOCOL_FACTS.snapshotSlot,
    };
  }

  if (container) {
    container.setAttribute('data-craft-chart-meta', JSON.stringify(full));
    container.setAttribute('data-echarts-legend', 'rect');
  }
}

export function unpublishChartTelemetry(id: string): void {
  registry.delete(id);
  if (typeof window !== 'undefined') {
    const charts = Array.from(registry.values());
    const byId: Record<string, ChartTelemetryEntry> = {};
    for (const c of charts) {
      byId[c.id] = c;
    }
    window.__GUARD_CHART_TELEMETRY__ = {
      charts,
      byId,
      snapshot_slot: PROTOCOL_FACTS.snapshotSlot,
    };
  }
}
