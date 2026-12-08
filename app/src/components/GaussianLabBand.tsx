import React, { useMemo, useState } from 'react';
import type { EChartsCoreOption } from 'echarts';
import {
  compareCpmmVsPmAmm,
  computeDecaySnapshot,
  computeFeeBreakdown,
  simulateLvrComparison,
} from '@/lib/sdkBridge';
import { buildNiceAxis } from '@/lib/niceAxis';
import { fmtUsd } from '@/lib/formatters';
import { EChartCanvas } from './EChartCanvas';
import { HairlineSlider } from './HairlineSlider';
import { SegmentedPicker } from './SegmentedPicker';

interface GaussianLabBandProps {
  horizonDays?: number;
}

/**
 * Band 3 (layout signature: "64/36").
 * Dynamic Gaussian pm-AMM & LVR Mitigation Lab with interactive time-to-expiry,
 * volatility, and trade-size sliders updating the real SDK simulation live.
 */
export const GaussianLabBand: React.FC<GaussianLabBandProps> = ({ horizonDays = 14 }) => {
  const [viewMode, setViewMode] = useState<'lvr' | 'slippage'>('lvr');
  const [daysRemaining, setDaysRemaining] = useState<number>(6);
  const [volatilityPct, setVolatilityPct] = useState<number>(75);
  const [tradeSizeUsd, setTradeSizeUsd] = useState<number>(250);

  const lvrSim = useMemo(
    () =>
      simulateLvrComparison({
        volatility: volatilityPct / 100,
        horizonDays,
        steps: 48,
        paths: 120,
        seed: 20261208,
      }),
    [volatilityPct, horizonDays],
  );

  const slippageCurve = useMemo(
    () => compareCpmmVsPmAmm(10000, tradeSizeUsd, 49),
    [tradeSizeUsd],
  );

  const decaySnap = useMemo(
    () => computeDecaySnapshot(10000, horizonDays, daysRemaining, 0.4649),
    [horizonDays, daysRemaining],
  );

  const feeSample = useMemo(() => {
    const estMove = Math.min(0.18, tradeSizeUsd / Math.max(decaySnap.lActiveUsdc * 1.15, 1000));
    return computeFeeBreakdown(0.4649 + estMove, 0.4605, decaySnap.lActiveUsdc, 10000);
  }, [decaySnap.lActiveUsdc, tradeSizeUsd]);

  const elapsedIdx = useMemo(() => {
    const len = lvrSim.points.length;
    return Math.min(
      len - 1,
      Math.max(0, Math.round(((horizonDays - daysRemaining) / horizonDays) * (len - 1))),
    );
  }, [lvrSim.points.length, horizonDays, daysRemaining]);

  const activeShelteredPct = lvrSim.points[elapsedIdx]?.shelteredUsdcPct ?? 0;

  const DASHED_LEGEND_ICON = 'path://M0,0 H6 V3 H0 Z M9,0 H15 V3 H9 Z M18,0 H24 V3 H18 Z';

  const { chartOption, yTicks, pointCount, seriesCount } = useMemo(() => {
    if (viewMode === 'slippage') {
      const probs = slippageCurve.map((p) => `${Math.round(p.prob * 100)}%`);
      const pmSlip = slippageCurve.map((p) => Number(Math.min(1800, p.pmAmmSlippageBps).toFixed(1)));
      const cpSlip = slippageCurve.map((p) => Number(Math.min(1800, p.cpmmSlippageBps).toFixed(1)));
      const maxVal = Math.max(...cpSlip, ...pmSlip, 100);
      const axis = buildNiceAxis(0, maxVal * 1.05, 5, { clampMin: 0 });

      const option: EChartsCoreOption = {
        animationDuration: 220,
        backgroundColor: 'transparent',
        grid: { left: 78, right: 24, top: 48, bottom: 52 },
        legend: {
          top: 8,
          left: 8,
          itemWidth: 20,
          itemHeight: 3,
          itemGap: 18,
          textStyle: { color: '#9EA2AA', fontSize: 12, fontFamily: 'DM Sans, sans-serif' },
          data: [
            { name: 'Gaussian pm-AMM', icon: 'rect' },
            { name: 'Constant-Product (x*y=k)', icon: DASHED_LEGEND_ICON },
          ],
        },
        tooltip: {
          trigger: 'axis',
          backgroundColor: '#191B1E',
          borderColor: '#30343B',
          borderWidth: 1,
          textStyle: { color: '#F3F2EE', fontSize: 12, fontFamily: 'DM Sans, sans-serif' },
          formatter: (params: unknown) => {
            const arr = Array.isArray(params) ? params : [];
            const idx = arr[0]?.dataIndex ?? 0;
            const pt = slippageCurve[idx];
            if (!pt) return '';
            return [
              `<div style="font-weight:600;margin-bottom:4px">YES Probability ${(pt.prob * 100).toFixed(0)}%</div>`,
              `<div>Gaussian pm-AMM: <span style="font-family:'IBM Plex Mono',monospace;color:#DE623D">${pt.pmAmmSlippageBps.toFixed(1)} bps</span></div>`,
              `<div>Constant-Product: <span style="font-family:'IBM Plex Mono',monospace;color:#C2A28D">${pt.cpmmSlippageBps.toFixed(1)} bps</span></div>`,
              `<div>Depth / 1% move: <span style="font-family:'IBM Plex Mono',monospace;color:#5E9ED6">${fmtUsd(pt.pmAmmDepthUsd, 0)}</span></div>`,
            ].join('');
          },
        },
        xAxis: {
          type: 'category',
          data: probs,
          boundaryGap: false,
          name: 'YES Probability (%)',
          nameLocation: 'middle',
          nameGap: 30,
          nameTextStyle: { color: '#9EA2AA', fontSize: 12, fontFamily: 'DM Sans, sans-serif' },
          axisLine: { lineStyle: { color: '#30343B' } },
          axisTick: { show: false },
          axisLabel: {
            color: '#9EA2AA',
            fontSize: 12,
            fontFamily: 'IBM Plex Mono, monospace',
            interval: 7,
          },
        },
        yAxis: {
          type: 'value',
          min: axis.min,
          max: axis.max,
          interval: axis.interval,
          name: 'Slippage (bps)',
          nameLocation: 'middle',
          nameGap: 58,
          nameRotate: 90,
          nameTextStyle: { color: '#9EA2AA', fontSize: 12, fontFamily: 'DM Sans, sans-serif' },
          splitLine: { lineStyle: { color: '#24272C', width: 1 } },
          axisLabel: {
            color: '#9EA2AA',
            fontSize: 12,
            fontFamily: 'IBM Plex Mono, monospace',
            formatter: (v: number) => `${v} bps`,
          },
        },
        series: [
          {
            name: 'Constant-Product (x*y=k)',
            type: 'line',
            data: cpSlip,
            showSymbol: false,
            lineStyle: { color: '#C2A28D', width: 1.8, type: [6, 4] },
            itemStyle: { color: '#C2A28D' },
          },
          {
            name: 'Gaussian pm-AMM',
            type: 'line',
            data: pmSlip,
            showSymbol: false,
            lineStyle: { color: '#DE623D', width: 2.2 },
            itemStyle: { color: '#DE623D' },
          },
        ],
      };

      return {
        chartOption: option,
        yTicks: axis.ticks,
        pointCount: slippageCurve.length,
        seriesCount: 2,
      };
    }

    const pts = lvrSim.points;
    const xLabels = pts.map((p) => `${Math.round(p.progress * 100)}%`);
    const dynLvr = pts.map((p) => Number(p.cumLvrDynamicPct.toFixed(2)));
    const staticLvr = pts.map((p) => Number(p.cumLvrStaticPct.toFixed(2)));
    const cpmmLvr = pts.map((p) => Number(p.cumLvrCpmmPct.toFixed(2)));
    const sheltered = pts.map((p) => Number(p.shelteredUsdcPct.toFixed(2)));

    const maxVal = Math.max(...cpmmLvr, ...staticLvr, ...sheltered, ...dynLvr, 20);
    const axis = buildNiceAxis(0, Math.min(100, maxVal * 1.06), 5, { clampMin: 0 });

    const option: EChartsCoreOption = {
      animationDuration: 220,
      backgroundColor: 'transparent',
      grid: { left: 68, right: 24, top: 48, bottom: 52 },
      legend: {
        top: 8,
        left: 6,
        itemWidth: 20,
        itemHeight: 3,
        itemGap: 18,
        textStyle: { color: '#9EA2AA', fontSize: 12, fontFamily: 'DM Sans, sans-serif' },
        data: [
          { name: 'Dynamic Gaussian LVR', icon: 'rect' },
          { name: 'Sheltered USDC', icon: 'rect' },
          { name: 'Static Gaussian LVR', icon: 'rect' },
          { name: 'Constant-Product LVR', icon: DASHED_LEGEND_ICON },
        ],
      },
      tooltip: {
        trigger: 'axis',
        backgroundColor: '#191B1E',
        borderColor: '#30343B',
        borderWidth: 1,
        textStyle: { color: '#F3F2EE', fontSize: 12, fontFamily: 'DM Sans, sans-serif' },
        formatter: (params: unknown) => {
          const arr = Array.isArray(params) ? params : [];
          const idx = arr[0]?.dataIndex ?? 0;
          const pt = pts[idx];
          if (!pt) return '';
          return [
            `<div style="font-weight:600;margin-bottom:4px">Elapsed ${(pt.progress * 100).toFixed(0)}% (${pt.tauDays.toFixed(1)}d left)</div>`,
            `<div>Active L(t) / L0: <span style="font-family:'IBM Plex Mono',monospace">${(pt.lRatio * 100).toFixed(1)}%</span></div>`,
            `<div>Dynamic Gaussian LVR: <span style="font-family:'IBM Plex Mono',monospace;color:#DE623D">${pt.cumLvrDynamicPct.toFixed(1)}%</span></div>`,
            `<div>Sheltered USDC: <span style="font-family:'IBM Plex Mono',monospace;color:#5E9ED6">${pt.shelteredUsdcPct.toFixed(1)}%</span></div>`,
            `<div>Static Gaussian LVR: <span style="font-family:'IBM Plex Mono',monospace;color:#D8DBE2">${pt.cumLvrStaticPct.toFixed(1)}%</span></div>`,
            `<div>Constant-Product LVR: <span style="font-family:'IBM Plex Mono',monospace;color:#C2A28D">${pt.cumLvrCpmmPct.toFixed(1)}%</span></div>`,
          ].join('');
        },
      },
      xAxis: {
        type: 'category',
        data: xLabels,
        boundaryGap: false,
        name: 'Elapsed Market Lifetime (%)',
        nameLocation: 'middle',
        nameGap: 30,
        nameTextStyle: { color: '#9EA2AA', fontSize: 12, fontFamily: 'DM Sans, sans-serif' },
        axisLine: { lineStyle: { color: '#30343B' } },
        axisTick: { show: false },
        axisLabel: {
          color: '#9EA2AA',
          fontSize: 12,
          fontFamily: 'IBM Plex Mono, monospace',
          interval: 11,
        },
      },
      yAxis: {
        type: 'value',
        min: axis.min,
        max: axis.max,
        interval: axis.interval,
        name: 'Cumulative LVR / Reserve (%)',
        nameLocation: 'middle',
        nameGap: 48,
        nameRotate: 90,
        nameTextStyle: { color: '#9EA2AA', fontSize: 12, fontFamily: 'DM Sans, sans-serif' },
        splitLine: { lineStyle: { color: '#24272C', width: 1 } },
        axisLabel: {
          color: '#9EA2AA',
          fontSize: 12,
          fontFamily: 'IBM Plex Mono, monospace',
          formatter: (v: number) => `${v}%`,
        },
      },
      series: [
        {
          name: 'Constant-Product LVR',
          type: 'line',
          data: cpmmLvr,
          showSymbol: false,
          lineStyle: { color: '#C2A28D', width: 1.8, type: [6, 4] },
          itemStyle: { color: '#C2A28D' },
        },
        {
          name: 'Static Gaussian LVR',
          type: 'line',
          data: staticLvr,
          showSymbol: false,
          lineStyle: { color: '#D8DBE2', width: 1.6 },
          itemStyle: { color: '#D8DBE2' },
        },
        {
          name: 'Sheltered USDC',
          type: 'line',
          data: sheltered,
          showSymbol: false,
          lineStyle: { color: '#5E9ED6', width: 2 },
          itemStyle: { color: '#5E9ED6' },
          markPoint: {
            silent: true,
            symbol: 'circle',
            symbolSize: 7,
            itemStyle: { color: '#5E9ED6', borderColor: '#0E0F10', borderWidth: 1.5 },
            label: { show: false },
            data: [{ coord: [elapsedIdx, sheltered[elapsedIdx]] }],
          },
          areaStyle: {
            color: {
              type: 'linear',
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: 'rgba(94, 158, 214, 0.08)' },
                { offset: 1, color: 'rgba(94, 158, 214, 0.0)' },
              ],
            },
          },
        },
        {
          name: 'Dynamic Gaussian LVR',
          type: 'line',
          data: dynLvr,
          showSymbol: false,
          lineStyle: { color: '#DE623D', width: 2.2 },
          itemStyle: { color: '#DE623D' },
          markLine: {
            symbol: ['none', 'none'],
            silent: true,
            lineStyle: { color: '#F3F2EE', width: 1, type: 'dotted' },
            label: {
              color: '#F3F2EE',
              fontSize: 12,
              fontFamily: 'IBM Plex Mono, monospace',
              position: 'insideEndTop',
              formatter: `${daysRemaining}d left`,
            },
            data: [{ xAxis: elapsedIdx }],
          },
        },
      ],
    };

    return {
      chartOption: option,
      yTicks: axis.ticks,
      pointCount: pts.length,
      seriesCount: 4,
    };
  }, [daysRemaining, elapsedIdx, lvrSim, slippageCurve, viewMode]);

  return (
    <section
      id="lab"
      aria-label="Dynamic Gaussian AMM and LVR Mitigation Lab"
      data-band-signature="64/36"
      className="bg-canvas pt-14 md:pt-16"
    >
      <div className="mx-auto max-w-[1380px] px-4 md:px-7 space-y-5">
        <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-4">
          <div className="max-w-[680px] space-y-1.5">
            <span className="text-[13px] font-medium text-vermilion">
              Dynamic curve engine
            </span>
            <h2 className="font-display text-[28px] md:text-[34px] font-semibold tracking-[-0.025em] text-ink leading-[1.12]">
              Gaussian liquidity decay &amp; LVR mitigation
            </h2>
            <p className="text-[14px] text-muted leading-relaxed">
              As expiry approaches, PulsePM scales active liquidity by square-root time at constant probability, pulling matched YES and NO pairs off-curve into sheltered USDC with zero price impact.
            </p>
          </div>
          <div className="w-full sm:w-[290px] shrink-0">
            <SegmentedPicker
              ariaLabel="Gaussian lab chart view"
              size="sm"
              value={viewMode}
              onChange={setViewMode}
              testId="lab-view-picker"
              options={[
                { value: 'lvr', label: 'LVR & Decay', accent: 'cobalt' },
                { value: 'slippage', label: 'Slippage vs CPMM', accent: 'vermilion' },
              ]}
            />
          </div>
        </div>

        {/* 64 / 36 Split */}
        <div className="hairline-grid grid grid-cols-1 lg:grid-cols-[64fr_36fr] p-[1px] rounded-[2px]">
          {/* LEFT 64%: ECharts Canvas */}
          <div className="bg-surface p-4 md:p-6 flex flex-col justify-between gap-4">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 pb-3 border-b border-rule">
              <div data-kpi="true">
                <div className="text-[12px] text-muted">LVR Reduction vs CPMM</div>
                <div className="tabular-nums-mono text-[20px] font-semibold text-vermilion mt-0.5">
                  {lvrSim.reductionVsCpmmPct.toFixed(1)}%
                </div>
                <div className="text-[12px] text-muted mt-0.5">at expiry</div>
              </div>
              <div data-kpi="true">
                <div className="text-[12px] text-muted">LVR Reduction vs Static</div>
                <div className="tabular-nums-mono text-[20px] font-semibold text-ink mt-0.5">
                  {lvrSim.reductionVsStaticPct.toFixed(1)}%
                </div>
                <div className="text-[12px] text-muted mt-0.5">at expiry</div>
              </div>
              <div data-kpi="true">
                <div className="text-[12px] text-muted">Sheltered Reserve</div>
                <div
                  data-testid="lab-sheltered-pct"
                  className="tabular-nums-mono text-[20px] font-semibold text-cobalt mt-0.5"
                >
                  {activeShelteredPct.toFixed(1)}%
                </div>
                <div className="tabular-nums-mono text-[12px] text-muted mt-0.5">
                  {lvrSim.finalShelteredPct.toFixed(1)}% at expiry
                </div>
              </div>
              <div>
                <div className="text-[12px] text-muted">Active L(t) Ratio</div>
                <div className="tabular-nums-mono text-[20px] font-semibold text-ink mt-0.5">
                  {(decaySnap.lRatio * 100).toFixed(1)}%
                </div>
                <div className="tabular-nums-mono text-[12px] text-muted mt-0.5">
                  at {daysRemaining}d remaining
                </div>
              </div>
            </div>

            <EChartCanvas
              id="chart-lvr-decay"
              title="Dynamic Gaussian LVR vs Constant-Product Pool"
              option={chartOption}
              yTicks={yTicks}
              seriesCount={seriesCount}
              pointCount={pointCount}
              hasNonFlatSeries={true}
              minFontPx={12}
              className="h-[310px] sm:h-[360px] lg:h-[386px]"
            />

            <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-muted">
              <span>
                {viewMode === 'lvr'
                  ? `Deterministic 120-path Monte Carlo (${volatilityPct}% annualized volatility, ${horizonDays}-day binary horizon).`
                  : `Zero-fee curve geometry at identical $10,000 initial capital for a ${fmtUsd(tradeSizeUsd, 0)} Buy YES order.`}
              </span>
              <span className="tabular-nums-mono text-ink">1.57x mid-curve depth vs CPMM</span>
            </div>
          </div>

          {/* RIGHT 36%: Interactive Parameters + Formula + Fee Readout */}
          <div className="bg-surface p-4 md:p-6 flex flex-col justify-between gap-5">
            <div className="space-y-4">
              <h3 className="font-display text-[16px] font-semibold text-ink tracking-[-0.015em]">
                Curve &amp; Decay Controls
              </h3>

              <HairlineSlider
                id="lab-days-slider"
                testId="lab-days-slider"
                label="Days Remaining to Expiry"
                value={daysRemaining}
                min={1}
                max={horizonDays}
                step={1}
                accent="cobalt"
                displayValue={`${daysRemaining} of ${horizonDays} d`}
                ticks={[
                  { value: 1, label: '1d' },
                  { value: 5, label: '5d' },
                  { value: 10, label: '10d' },
                  { value: 14, label: '14d' },
                ]}
                onChange={setDaysRemaining}
              />

              <HairlineSlider
                id="lab-vol-slider"
                testId="lab-vol-slider"
                label="Annualized Volatility"
                value={volatilityPct}
                min={30}
                max={140}
                step={5}
                accent="vermilion"
                displayValue={`${volatilityPct}%`}
                ticks={[
                  { value: 30, label: '30%' },
                  { value: 75, label: '75%' },
                  { value: 110, label: '110%' },
                  { value: 140, label: '140%' },
                ]}
                onChange={setVolatilityPct}
              />

              <HairlineSlider
                id="lab-size-slider"
                testId="lab-size-slider"
                label="Simulated Trade Size"
                value={tradeSizeUsd}
                min={50}
                max={1500}
                step={50}
                accent="neutral"
                displayValue={fmtUsd(tradeSizeUsd, 0)}
                onChange={setTradeSizeUsd}
              />
            </div>

            {/* Invariant & Decay Schedule Specification */}
            <div className="bg-canvas rounded-[2px] p-4 space-y-2">
              <div className="text-[12px] text-muted font-medium">Pool Invariant</div>
              <div className="tabular-nums-mono text-[12px] md:text-[13px] text-ink leading-relaxed overflow-x-auto">
                F(x, y; L) = L (φ(z) + z Φ(z)) − y ≤ 0
              </div>
              <div className="text-[12px] text-muted leading-snug">
                where{' '}
                <span className="tabular-nums-mono text-ink">z = (y − x) / L</span>
                {' '}(NO minus YES reserve over depth), with φ, Φ standard normal PDF and CDF.
              </div>
              <div className="flex items-center justify-between text-[12px] text-muted pt-2 border-t border-rule">
                <span>Liquidity schedule</span>
                <span className="tabular-nums-mono text-cobalt">L(t) = L₀ √(τ / T)</span>
              </div>
            </div>

            {/* Live Harvest & Dynamic Fee Readout */}
            <div className="space-y-2.5 text-[12px]">
              <div className="flex items-center justify-between py-1.5 border-b border-rule">
                <span className="text-muted">Active Pool Depth L(t)</span>
                <span className="tabular-nums-mono text-ink font-medium">
                  {fmtUsd(decaySnap.lActiveUsdc, 0)}
                </span>
              </div>
              <div className="flex items-center justify-between py-1.5 border-b border-rule">
                <span className="text-muted">Harvestable Sheltered USDC</span>
                <span
                  data-testid="lab-sheltered-usdc"
                  className="tabular-nums-mono text-cobalt font-semibold"
                >
                  {fmtUsd(decaySnap.shelteredUsdc, 2)}
                </span>
              </div>
              <div className="flex items-center justify-between py-1.5 border-b border-rule">
                <span className="text-muted">Base / Toxicity / Gamma Fee</span>
                <span className="tabular-nums-mono text-ink">
                  {feeSample.baseBps} + {feeSample.toxicityBps} + {feeSample.expiryGammaBps} bps
                </span>
              </div>
              <div className="flex items-center justify-between pt-1">
                <span className="text-muted">Effective Total Spot Fee</span>
                <span className="tabular-nums-mono text-vermilion font-semibold">
                  {feeSample.totalBps} bps (cap 150)
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
