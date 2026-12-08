import React, { useMemo, useState } from 'react';
import type { EChartsCoreOption } from 'echarts';
import { ShieldCheck, AlertTriangle } from 'lucide-react';
import { CU_BENCHMARKS, PROTOCOL_FACTS } from '@/data/frozenSnapshot';
import { simulateFlashSpike } from '@/lib/sdkBridge';
import { buildNiceAxis } from '@/lib/niceAxis';
import { fmtInt, fmtUsd } from '@/lib/formatters';
import { EChartCanvas } from './EChartCanvas';
import { HairlineSlider } from './HairlineSlider';

/**
 * Band 4 (layout signature: "34/66").
 * Manipulation-Proof 5x Perpetuals, EWMA Velocity-Clamped Oracle Stress Test,
 * 4-tier partial liquidation margin bar, and live Compute Unit profile chart.
 */
export const PerpOracleBand: React.FC = () => {
  const [shockPct, setShockPct] = useState<number>(18);
  const [shockDurationSec, setShockDurationSec] = useState<number>(24);
  const [leverageX, setLeverageX] = useState<number>(5);

  const sim = useMemo(
    () =>
      simulateFlashSpike({
        shockPct,
        shockDurationSec,
        leverageX,
        collateralUsdc: 100,
        baseProb: 0.46,
      }),
    [shockPct, shockDurationSec, leverageX],
  );

  const { oracleOption, oracleYTicks } = useMemo(() => {
    const pts = sim.points;
    const xLabels = pts.map((p) => `${p.sec}s`);
    const rawSpot = pts.map((p) => p.rawSpotPct);
    const ewma = pts.map((p) => p.ewmaMarkPct);
    const maxY = Math.max(...rawSpot, ...ewma, sim.liqThresholdPct + 3, 68);
    const axis = buildNiceAxis(40, Math.min(100, maxY + 2), 5, {
      clampMin: 30,
      clampMax: 100,
      fixedStep: 10,
    });

    const option: EChartsCoreOption = {
      animationDuration: 220,
      backgroundColor: 'transparent',
      grid: { left: 52, right: 24, top: 44, bottom: 34 },
      legend: {
        top: 6,
        left: 6,
        icon: 'rect',
        itemWidth: 12,
        itemHeight: 3,
        itemGap: 18,
        textStyle: { color: '#9EA2AA', fontSize: 12, fontFamily: 'DM Sans, sans-serif' },
        data: ['Raw Spot Spike', 'Damped EWMA Mark'],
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
            `<div style="font-weight:600;margin-bottom:4px">t = ${pt.sec}s</div>`,
            `<div>Raw Spot: <span style="font-family:'IBM Plex Mono',monospace;color:#DE623D">${pt.rawSpotPct.toFixed(1)}%</span></div>`,
            `<div>EWMA Mark: <span style="font-family:'IBM Plex Mono',monospace;color:#5E9ED6">${pt.ewmaMarkPct.toFixed(1)}%</span></div>`,
            `<div>Liq Threshold: <span style="font-family:'IBM Plex Mono',monospace;color:#A69086">${pt.liqThresholdPct.toFixed(1)}%</span></div>`,
            `<div>Margin (EWMA): <span style="font-family:'IBM Plex Mono',monospace">${pt.marginRatioPct.toFixed(1)}%</span></div>`,
          ].join('');
        },
      },
      xAxis: {
        type: 'category',
        data: xLabels,
        boundaryGap: false,
        axisLine: { lineStyle: { color: '#30343B' } },
        axisTick: { show: false },
        axisLabel: {
          color: '#9EA2AA',
          fontSize: 12,
          fontFamily: 'IBM Plex Mono, monospace',
          interval: 9,
        },
      },
      yAxis: {
        type: 'value',
        min: axis.min,
        max: axis.max,
        interval: axis.interval,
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
          name: 'Raw Spot Spike',
          type: 'line',
          data: rawSpot,
          showSymbol: false,
          lineStyle: { color: '#DE623D', width: 2 },
          itemStyle: { color: '#DE623D' },
          areaStyle: {
            color: {
              type: 'linear',
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: 'rgba(222, 98, 61, 0.08)' },
                { offset: 1, color: 'rgba(222, 98, 61, 0.0)' },
              ],
            },
          },
          markLine: {
            symbol: ['none', 'none'],
            silent: true,
            lineStyle: { color: '#A69086', width: 1.5, type: 'dashed' },
            label: {
              color: '#F3F2EE',
              backgroundColor: '#24272C',
              padding: [2, 6],
              borderRadius: 2,
              fontSize: 12,
              fontFamily: 'IBM Plex Mono, monospace',
              position: 'insideEndTop',
              formatter: `Maint. Liq ${sim.liqThresholdPct.toFixed(1)}%`,
            },
            data: [{ yAxis: Number(sim.liqThresholdPct.toFixed(2)) }],
          },
        },
        {
          name: 'Damped EWMA Mark',
          type: 'line',
          data: ewma,
          showSymbol: false,
          smooth: 0.12,
          lineStyle: { color: '#5E9ED6', width: 2.4 },
          itemStyle: { color: '#5E9ED6' },
        },
      ],
    };

    return { oracleOption: option, oracleYTicks: axis.ticks };
  }, [sim]);

  const topBenchmarks = useMemo(() => CU_BENCHMARKS.slice(0, 7), []);
  const { cuOption, cuYTicks } = useMemo(() => {
    const names = topBenchmarks.map((b) => b.shortName);
    const sbfVals = topBenchmarks.map((b) => b.sbfCu);
    const devVals = topBenchmarks.map((b) => b.devnetCu ?? 0);
    const ticks = [0, 20000, 40000, 60000, 80000];

    const option: EChartsCoreOption = {
      animationDuration: 240,
      backgroundColor: 'transparent',
      grid: { left: 56, right: 20, top: 38, bottom: 28 },
      legend: {
        top: 4,
        left: 4,
        icon: 'rect',
        itemWidth: 10,
        itemHeight: 8,
        itemGap: 16,
        textStyle: { color: '#9EA2AA', fontSize: 12, fontFamily: 'DM Sans, sans-serif' },
        data: ['Local SBF CU', 'Live Devnet CU'],
      },
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        backgroundColor: '#191B1E',
        borderColor: '#30343B',
        borderWidth: 1,
        textStyle: { color: '#F3F2EE', fontSize: 12, fontFamily: 'DM Sans, sans-serif' },
        formatter: (params: unknown) => {
          const arr = Array.isArray(params) ? params : [];
          const idx = arr[0]?.dataIndex ?? 0;
          const b = topBenchmarks[idx];
          if (!b) return '';
          return [
            `<div style="font-weight:600;margin-bottom:3px">${b.instruction}</div>`,
            `<div>Agave SBF: <span style="font-family:'IBM Plex Mono',monospace;color:#5E9ED6">${fmtInt(b.sbfCu)} CU</span></div>`,
            b.devnetCu !== null
              ? `<div>Live Devnet: <span style="font-family:'IBM Plex Mono',monospace;color:#DE623D">${fmtInt(b.devnetCu)} CU</span></div>`
              : '',
            `<div>Budget Ceiling: <span style="font-family:'IBM Plex Mono',monospace">${fmtInt(PROTOCOL_FACTS.cuCeiling)} CU</span></div>`,
          ].join('');
        },
      },
      xAxis: {
        type: 'category',
        data: names,
        axisLine: { lineStyle: { color: '#30343B' } },
        axisTick: { show: false },
        axisLabel: {
          color: '#9EA2AA',
          fontSize: 12,
          fontFamily: 'DM Sans, sans-serif',
          interval: 0,
        },
      },
      yAxis: {
        type: 'value',
        min: 0,
        max: 80000,
        interval: 20000,
        splitLine: { lineStyle: { color: '#24272C', width: 1 } },
        axisLabel: {
          color: '#9EA2AA',
          fontSize: 12,
          fontFamily: 'IBM Plex Mono, monospace',
          formatter: (v: number) => `${v / 1000}k`,
        },
      },
      series: [
        {
          name: 'Local SBF CU',
          type: 'bar',
          data: sbfVals,
          barMaxWidth: 18,
          itemStyle: { color: '#5E9ED6', borderRadius: [1, 1, 0, 0] },
          markLine: {
            symbol: ['none', 'none'],
            silent: true,
            lineStyle: { color: '#A69086', type: 'dashed', width: 1.2 },
            label: {
              color: '#A69086',
              fontSize: 12,
              fontFamily: 'IBM Plex Mono, monospace',
              position: 'insideEndTop',
              formatter: '68k CU ceiling',
            },
            data: [{ yAxis: PROTOCOL_FACTS.cuCeiling }],
          },
        },
        {
          name: 'Live Devnet CU',
          type: 'bar',
          data: devVals,
          barMaxWidth: 18,
          itemStyle: { color: '#DE623D', borderRadius: [1, 1, 0, 0] },
        },
      ],
    };

    return { cuOption: option, cuYTicks: ticks };
  }, [topBenchmarks]);

  const marginToBarPct = (m: number) => Math.min(100, Math.max(0, (m / 25) * 100));

  return (
    <section
      id="perps"
      aria-label="Manipulation-Proof 5x Perpetuals and Oracle Stress Test"
      data-band-signature="34/66"
      className="bg-canvas pt-14 md:pt-16"
    >
      <div className="mx-auto max-w-[1380px] px-4 md:px-7 space-y-5">
        <div className="max-w-[700px] space-y-1.5">
          <span className="text-[13px] font-medium text-cobalt">
            Oracle and risk engine
          </span>
          <h2 className="font-display text-[28px] md:text-[34px] font-semibold tracking-[-0.025em] text-ink leading-[1.12]">
            Velocity-clamped 5x perpetuals &amp; partial liquidation
          </h2>
          <p className="text-[14px] text-muted leading-relaxed">
            Perpetuals mark against an exact exponential average with a 60-second half-life and a 0.25%/s velocity clamp. Same-slot flash swaps produce zero mark movement, preventing unfair liquidations.
          </p>
        </div>

        {/* 34 / 66 Split */}
        <div className="hairline-grid grid grid-cols-1 lg:grid-cols-[34fr_66fr] p-[1px] rounded-[2px]">
          {/* LEFT 34%: Flash-Spike Controls + Verdict + Margin Waterfall */}
          <div className="bg-surface p-4 md:p-6 flex flex-col justify-between gap-5">
            <div className="space-y-4">
              <div>
                <h3 className="font-display text-[16px] font-semibold text-ink tracking-[-0.015em]">
                  Flash-Spike Stress Test
                </h3>
                <p className="text-[12px] text-muted mt-0.5">
                  Adverse upward shock against a $100 margin Short YES entered at 46.0%.
                </p>
              </div>

              <HairlineSlider
                id="perp-shock-slider"
                testId="perp-shock-slider"
                label="Simulated Spot Shock"
                value={shockPct}
                min={2}
                max={35}
                step={1}
                accent="vermilion"
                displayValue={`+${shockPct}%`}
                ticks={[
                  { value: 5, label: '+5%' },
                  { value: 18, label: '+18%' },
                  { value: 28, label: '+28%' },
                  { value: 35, label: '+35%' },
                ]}
                onChange={setShockPct}
              />

              <HairlineSlider
                id="perp-duration-slider"
                testId="perp-duration-slider"
                label="Spike Duration"
                value={shockDurationSec}
                min={5}
                max={120}
                step={1}
                accent="cobalt"
                displayValue={`${shockDurationSec}s`}
                ticks={[
                  { value: 5, label: '5s' },
                  { value: 24, label: '24s' },
                  { value: 60, label: '60s' },
                  { value: 120, label: '120s' },
                ]}
                onChange={setShockDurationSec}
              />

              <HairlineSlider
                id="perp-stress-lev-slider"
                testId="perp-stress-lev-slider"
                label="Position Leverage"
                value={leverageX}
                min={1}
                max={5}
                step={0.5}
                accent="neutral"
                displayValue={`${leverageX.toFixed(1).replace(/\.0$/, '')}x`}
                secondaryLabel={fmtUsd(100 * leverageX, 0)}
                onChange={setLeverageX}
              />
            </div>

            {/* Oracle Verdict Comparison */}
            <div className="bg-canvas rounded-[2px] p-4 space-y-3">
              <div className="flex items-start gap-2.5">
                {sim.ewmaOutcome === 'Healthy' ? (
                  <ShieldCheck className="w-4 h-4 text-cobalt shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-vermilion shrink-0 mt-0.5" />
                )}
                <div className="text-[12px] leading-snug">
                  <div
                    data-testid="oracle-verdict-title"
                    className="font-semibold text-ink text-[13px]"
                  >
                    {sim.shieldSavedTrader
                      ? 'Velocity clamp prevented liquidation'
                      : sim.ewmaOutcome === 'Healthy'
                        ? 'Position remained healthy'
                        : sim.ewmaOutcome === 'Partial'
                          ? `Partial deleverage closed ${sim.partialClosePct.toFixed(0)}%`
                          : 'Sustained breach triggered full close'}
                  </div>
                  <p className="text-muted mt-0.5">
                    {sim.ewmaOutcome === 'Partial'
                      ? `Restored remaining ${fmtUsd(sim.remainingSizeUsd, 0)} position to 12.0% target margin.`
                      : `Peak EWMA moved only +${(sim.peakEwmaMarkPct - sim.entryProbPct).toFixed(1)}% vs +${shockPct}% raw spot.`}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 pt-2 border-t border-rule text-[12px]">
                <div>
                  <div className="text-muted">Unguarded Spot</div>
                  <div
                    className={`tabular-nums-mono font-semibold mt-0.5 ${
                      sim.rawSpotOutcome === 'Healthy' ? 'text-ink' : 'text-vermilion'
                    }`}
                  >
                    {sim.rawSpotOutcome === 'Healthy'
                      ? 'Healthy'
                      : `${sim.rawSpotOutcome} Liq`}
                  </div>
                  <div className="tabular-nums-mono text-muted">
                    Min {sim.minRawMarginPct.toFixed(1)}%
                  </div>
                </div>
                <div className="pl-3 border-l border-rule">
                  <div className="text-muted">PulsePM EWMA</div>
                  <div
                    className={`tabular-nums-mono font-semibold mt-0.5 ${
                      sim.ewmaOutcome === 'Healthy' ? 'text-cobalt' : 'text-vermilion'
                    }`}
                  >
                    {sim.ewmaOutcome === 'Healthy' ? 'Protected' : `${sim.ewmaOutcome} Liq`}
                  </div>
                  <div className="tabular-nums-mono text-muted">
                    Min {sim.minEwmaMarginPct.toFixed(1)}%
                  </div>
                </div>
              </div>
            </div>

            {/* 4-Tier Partial Liquidation Margin Rail */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-[12px]">
                <span className="text-muted font-medium">Margin Waterfall (0% to 25%)</span>
                <span className="tabular-nums-mono text-cobalt">
                  EWMA {sim.minEwmaMarginPct.toFixed(1)}%
                </span>
              </div>

              <div className="relative h-6 bg-canvas rounded-[2px] overflow-hidden flex">
                {/* 0-3% Full close floor */}
                <div className="h-full bg-vermilion/25" style={{ width: '12%' }} />
                {/* 3-8% Partial liquidation band */}
                <div className="h-full bg-umber/25" style={{ width: '20%' }} />
                {/* 8-12% Recovery target zone */}
                <div className="h-full bg-cobalt/15" style={{ width: '16%' }} />
                {/* 12-25% Healthy margin zone */}
                <div className="h-full bg-[#2B3038] flex-1" />

                {/* Raw spot marker */}
                <div
                  title="Minimum raw spot margin"
                  className="absolute top-0 bottom-0 w-[2px] bg-vermilion"
                  style={{ left: `${marginToBarPct(sim.minRawMarginPct)}%` }}
                />
                {/* EWMA marker */}
                <div
                  title="Minimum EWMA margin"
                  className="absolute top-0 bottom-0 w-[3px] bg-cobalt"
                  style={{ left: `${marginToBarPct(sim.minEwmaMarginPct)}%` }}
                />
              </div>

              <div className="flex items-center justify-between text-[12px] text-muted tabular-nums-mono">
                <span>3% Full</span>
                <span>8% Maint</span>
                <span>12% Target</span>
                <span>20% Init</span>
              </div>
            </div>
          </div>

          {/* RIGHT 66%: Stacked ECharts Flash-Spike Trajectory + SBF Compute Unit Profile */}
          <div className="hairline-grid grid grid-cols-1">
            <div className="bg-surface p-4 md:p-5 space-y-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="font-display text-[15px] font-semibold text-ink">
                  120-Second Flash-Spike Response
                </h3>
                <div className="flex items-center gap-4 text-[12px] text-muted">
                  <span>
                    Half-life <span className="tabular-nums-mono text-ink">60s</span>
                  </span>
                  <span>
                    Clamp <span className="tabular-nums-mono text-cobalt">0.25%/s</span>
                  </span>
                  <span>
                    Peak EWMA{' '}
                    <span className="tabular-nums-mono text-cobalt">
                      {sim.peakEwmaMarkPct.toFixed(1)}%
                    </span>
                  </span>
                </div>
              </div>

              <EChartCanvas
                id="chart-perp-oracle"
                title="Flash-Spike Spot vs Velocity-Clamped EWMA Oracle Mark"
                option={oracleOption}
                yTicks={oracleYTicks}
                seriesCount={2}
                pointCount={sim.points.length}
                hasNonFlatSeries={true}
                minFontPx={12}
                className="h-[265px] sm:h-[290px]"
              />
            </div>

            <div className="bg-surface p-4 md:p-5 space-y-1.5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="font-display text-[15px] font-semibold text-ink">
                  Compute Unit Profile vs Ceiling
                </h3>
                <span className="text-[12px] text-muted">
                  Peak single instruction{' '}
                  <span className="tabular-nums-mono text-ink">57,034 CU</span> (10,966 CU headroom)
                </span>
              </div>

              <EChartCanvas
                id="chart-cu-profile"
                title="Verified Instruction Compute Units vs 68,000 CU Ceiling"
                option={cuOption}
                yTicks={cuYTicks}
                seriesCount={2}
                pointCount={topBenchmarks.length}
                hasNonFlatSeries={true}
                minFontPx={12}
                className="h-[185px] sm:h-[195px]"
              />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
