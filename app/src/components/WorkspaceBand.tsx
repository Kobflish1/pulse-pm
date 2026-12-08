import React, { useEffect, useMemo, useState } from 'react';
import type { EChartsCoreOption } from 'echarts';
import { ArrowUpRight, CheckCircle2, ExternalLink, X } from 'lucide-react';
import {
  MARKETS,
  explorerTxUrl,
  type MarketDefinition,
} from '@/data/frozenSnapshot';
import {
  buildMarketSeries,
  quotePerpOrder,
  quoteSpotWithDynamicFee,
} from '@/lib/sdkBridge';
import { buildNiceAxis } from '@/lib/niceAxis';
import {
  fmtBps,
  fmtHourLabel,
  fmtInt,
  fmtPct,
  fmtShares,
  fmtShortDate,
  fmtSpotPrice,
  fmtUsd,
  shortHash,
} from '@/lib/formatters';
import { EChartCanvas } from './EChartCanvas';
import { HairlineSlider } from './HairlineSlider';
import { SegmentedPicker } from './SegmentedPicker';

export type DeskMode = 'spot' | 'perp';

interface WorkspaceBandProps {
  activeMarket: MarketDefinition;
  deskMode: DeskMode;
  spotSide: 'yes' | 'no';
  spotSizeUsd: number;
  perpDir: 'long' | 'short';
  perpMarginUsd: number;
  perpLeverage: number;
  onSelectMarket: (marketId: number) => void;
  onChangeDeskMode: (mode: DeskMode) => void;
  onChangeSpotSide: (side: 'yes' | 'no') => void;
  onChangeSpotSize: (usd: number) => void;
  onChangePerpDir: (dir: 'long' | 'short') => void;
  onChangePerpMargin: (usd: number) => void;
  onChangePerpLeverage: (lev: number) => void;
}

interface SimulatedReceipt {
  id: string;
  headline: string;
  summary: string;
  cuText: string;
}

/**
 * Band 2 (layout signature: "42/58").
 * Live Trade & Price Desk combining deterministic Gaussian pm-AMM / 5x Perp
 * quoting on the left with a 96-hour ECharts probability + damped oracle chart.
 */
export const WorkspaceBand: React.FC<WorkspaceBandProps> = ({
  activeMarket,
  deskMode,
  spotSide,
  spotSizeUsd,
  perpDir,
  perpMarginUsd,
  perpLeverage,
  onSelectMarket,
  onChangeDeskMode,
  onChangeSpotSide,
  onChangeSpotSize,
  onChangePerpDir,
  onChangePerpMargin,
  onChangePerpLeverage,
}) => {
  const [simReceipt, setSimReceipt] = useState<SimulatedReceipt | null>(null);
  const [showSpotOverlay, setShowSpotOverlay] = useState<'prob' | 'spot'>('prob');
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 520 : false,
  );

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(max-width: 519px)');
    const sync = () => setIsCompactViewport(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  const isSettled = activeMarket.status === 'settled_yes';

  const spotQuote = useMemo(
    () =>
      quoteSpotWithDynamicFee({
        market: activeMarket,
        outcome: spotSide === 'yes' ? 0 : 1,
        isBuy: true,
        amountIn: spotSizeUsd,
      }),
    [activeMarket, spotSide, spotSizeUsd],
  );

  const perpQuote = useMemo(
    () =>
      quotePerpOrder({
        market: activeMarket,
        direction: perpDir === 'long' ? 0 : 1,
        collateralUsdc: perpMarginUsd,
        leverageX: perpLeverage,
      }),
    [activeMarket, perpDir, perpMarginUsd, perpLeverage],
  );

  const history = useMemo(() => buildMarketSeries(activeMarket), [activeMarket]);

  const { chartOption, yTicks } = useMemo(() => {
    const pts = history.points;
    const xLabels = pts.map((p) => fmtShortDate(p.ts));
    const desktopTickIndices = new Set([0, 24, 48, 72, pts.length - 1]);
    const compactTickIndices = new Set([0, 48, pts.length - 1]);
    const xAxisInterval = (index: number) =>
      isCompactViewport ? compactTickIndices.has(index) : desktopTickIndices.has(index);

    if (showSpotOverlay === 'spot') {
      const prices = pts.map((p) => p.spotUsd);
      const minP = Math.min(...prices, activeMarket.strikeUsd * 0.92);
      const maxP = Math.max(...prices, activeMarket.strikeUsd * 1.03);
      const axis = buildNiceAxis(minP, maxP, 5);

      const option: EChartsCoreOption = {
        animationDuration: 260,
        animationEasing: 'cubicOut',
        backgroundColor: 'transparent',
        grid: isCompactViewport
          ? { left: 54, right: 14, top: 40, bottom: 28 }
          : { left: 64, right: 24, top: 44, bottom: 34 },
        legend: {
          top: 6,
          left: 10,
          icon: 'rect',
          itemWidth: 12,
          itemHeight: 3,
          itemGap: 18,
          textStyle: { color: '#9EA2AA', fontSize: 12, fontFamily: 'DM Sans, sans-serif' },
          data: [`${activeMarket.asset} Spot (USD)`],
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
              `<div style="font-weight:600;margin-bottom:4px">${fmtHourLabel(pt.ts)} UTC</div>`,
              `<div>Spot ${activeMarket.asset}: <span style="font-family:'IBM Plex Mono',monospace">${fmtSpotPrice(pt.spotUsd)}</span></div>`,
              `<div>Strike: <span style="font-family:'IBM Plex Mono',monospace">${fmtSpotPrice(activeMarket.strikeUsd)}</span></div>`,
              `<div>Implied YES: <span style="font-family:'IBM Plex Mono',monospace;color:#DE623D">${pt.spotProbPct.toFixed(1)}%</span></div>`,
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
            fontFamily: 'DM Sans, sans-serif',
            interval: xAxisInterval,
            alignMinLabel: 'left',
            alignMaxLabel: 'right',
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
            formatter: (v: number) => fmtSpotPrice(v),
          },
        },
        series: [
          {
            name: `${activeMarket.asset} Spot (USD)`,
            type: 'line',
            data: prices,
            showSymbol: false,
            smooth: 0.12,
            lineStyle: { color: '#F3F2EE', width: 2 },
            areaStyle: {
              color: {
                type: 'linear',
                x: 0,
                y: 0,
                x2: 0,
                y2: 1,
                colorStops: [
                  { offset: 0, color: 'rgba(243, 242, 238, 0.08)' },
                  { offset: 1, color: 'rgba(243, 242, 238, 0.0)' },
                ],
              },
            },
            markLine: {
              symbol: ['none', 'none'],
              silent: true,
              lineStyle: { color: '#5E9ED6', type: 'dashed', width: 1.2 },
              label: {
                color: '#5E9ED6',
                fontSize: 12,
                fontFamily: 'IBM Plex Mono, monospace',
                position: 'insideEndTop',
                formatter: `Strike ${fmtSpotPrice(activeMarket.strikeUsd)}`,
              },
              data: [{ yAxis: activeMarket.strikeUsd }],
            },
          },
        ],
      };

      return { chartOption: option, yTicks: axis.ticks };
    }

    const spotVals = pts.map((p) => p.spotProbPct);
    const ewmaVals = pts.map((p) => p.ewmaProbPct);
    const bandLow = pts.map((p) => p.bandLowPct);
    const bandSpread = pts.map((p) => Number((p.bandHighPct - p.bandLowPct).toFixed(2)));

    const allVals = [...spotVals, ...ewmaVals];
    if (!isSettled && deskMode === 'perp') {
      allVals.push(perpQuote.liquidationProb * 100);
    }
    const rawMin = Math.min(...allVals);
    const rawMax = Math.max(...allVals);
    const axis = isSettled
      ? buildNiceAxis(40, 100, 4, { fixedStep: 20 })
      : buildNiceAxis(Math.max(0, rawMin - 4), Math.min(100, rawMax + 6), 5, {
          clampMin: 0,
          clampMax: 100,
          fixedStep: 20,
        });

    const spotSeriesLabel = isCompactViewport
      ? 'Spot YES Prob (96h)'
      : 'Spot YES Prob (96h spot-anchored)';

    const postPct = Number((spotQuote.quote.postProbYes * 100).toFixed(2));
    const markPointData: Array<Record<string, unknown>> = history.markers.map((m) => {
      const displayLabel = isCompactViewport ? m.compactLabel : m.label;
      const closeToTop = m.valuePct > axis.max - 14;
      const closeToGuide =
        !isSettled && deskMode === 'spot' && postPct > m.valuePct && postPct - m.valuePct < 10;
      return {
        name: displayLabel,
        coord: [m.index, m.valuePct],
        symbol: 'circle',
        symbolSize: 8,
        itemStyle: {
          color: m.event.kind === 'resolve' ? '#5E9ED6' : '#DE623D',
          borderColor: '#F3F2EE',
          borderWidth: 1.5,
        },
        label: {
          show: true,
          formatter: displayLabel,
          color: '#F3F2EE',
          fontSize: 12,
          fontFamily: 'IBM Plex Mono, monospace',
          backgroundColor: '#121417',
          borderColor: '#30343B',
          borderWidth: 1,
          padding: [2, 6],
          borderRadius: 2,
          position: closeToTop ? 'bottom' : 'top',
          distance: isCompactViewport ? 8 : closeToGuide ? 7 : 10,
          offset: isCompactViewport ? [12, 0] : [0, 0],
        },
      };
    });

    if (!isSettled && pts.length > 0) {
      markPointData.push({
        name: 'Active Spot Anchor',
        coord: [pts.length - 1, spotVals[pts.length - 1]],
        symbol: 'circle',
        symbolSize: 7,
        itemStyle: {
          color: '#DE623D',
          borderColor: '#F3F2EE',
          borderWidth: 1.5,
        },
        label: { show: false },
      });
    }

    const activeGuideLines: Array<Record<string, unknown>> = [];
    if (!isSettled && deskMode === 'spot') {
      activeGuideLines.push({
        yAxis: postPct,
        lineStyle: { color: '#DE623D', width: 1, type: 'dotted' },
        label: {
          color: '#DE623D',
          backgroundColor: '#121417',
          borderColor: '#30343B',
          borderWidth: 1,
          padding: [2, 5],
          borderRadius: 2,
          fontSize: 12,
          fontFamily: 'IBM Plex Mono, monospace',
          position: 'insideStartBottom',
          distance: isCompactViewport ? [2, 5] : [4, 6],
          formatter: `Post-trade ${postPct.toFixed(1)}%`,
        },
      });
    } else if (!isSettled && deskMode === 'perp') {
      const liqPct = Number((perpQuote.liquidationProb * 100).toFixed(1));
      if (liqPct >= axis.min && liqPct <= axis.max) {
        activeGuideLines.push({
          yAxis: liqPct,
          lineStyle: { color: '#A69086', width: 1.2, type: 'dashed' },
          label: {
            color: '#A69086',
            backgroundColor: '#121417',
            borderColor: '#30343B',
            borderWidth: 1,
            padding: [2, 5],
            borderRadius: 2,
            fontSize: 12,
            fontFamily: 'IBM Plex Mono, monospace',
            position: 'insideStartBottom',
            distance: isCompactViewport ? [2, 5] : [4, 6],
            formatter: `Est. Liq ${liqPct.toFixed(1)}%`,
          },
        });
      }
    }

    const option: EChartsCoreOption = {
      animationDuration: 260,
      animationEasing: 'cubicOut',
      backgroundColor: 'transparent',
      grid: isCompactViewport
        ? { left: 42, right: 14, top: 34, bottom: 26 }
        : { left: 52, right: 26, top: 44, bottom: 34 },
      legend: {
        top: 6,
        left: isCompactViewport ? 0 : 6,
        icon: 'rect',
        itemWidth: 12,
        itemHeight: 3,
        itemGap: isCompactViewport ? 12 : 18,
        textStyle: { color: '#9EA2AA', fontSize: 12, fontFamily: 'DM Sans, sans-serif' },
        data: [spotSeriesLabel, 'Damped EWMA Oracle'],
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
          const matching = history.markers.find((m) => m.index === idx);
          const lines = [
            `<div style="font-weight:600;margin-bottom:4px">${fmtHourLabel(pt.ts)} UTC</div>`,
            `<div>Spot YES (96h curve): <span style="font-family:'IBM Plex Mono',monospace;color:#DE623D">${pt.spotProbPct.toFixed(2)}%</span></div>`,
            `<div>EWMA Oracle: <span style="font-family:'IBM Plex Mono',monospace;color:#5E9ED6">${pt.ewmaProbPct.toFixed(2)}%</span></div>`,
            `<div>${activeMarket.asset} Candle: <span style="font-family:'IBM Plex Mono',monospace">${fmtSpotPrice(pt.spotUsd)}</span></div>`,
          ];
          if (matching) {
            const txLines = matching.events.map((ev) => {
              const txTag =
                ev.kind === 'resolve'
                  ? 'PYTH YES $56.92'
                  : ev.kind === 'perp'
                    ? '5x LONG $500'
                    : `${ev.sideLabel} $${Math.round(ev.notionalUsd)}`;
              const probTxt =
                ev.kind === 'resolve' ? '100.00%' : `${(ev.spotProb * 100).toFixed(2)}%`;
              return `<div style="font-family:'IBM Plex Mono',monospace;font-size:12px;color:#F3F2EE">${txTag} (${probTxt} on-chain, slot ${fmtInt(ev.slot)})</div>`;
            });
            lines.push(
              `<div style="margin-top:4px;padding-top:4px;border-top:1px solid #30343B;color:#9EA2AA">Verified Devnet Execution:${txLines.join('')}</div>`,
            );
          }
          return lines.join('');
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
          fontFamily: 'DM Sans, sans-serif',
          interval: xAxisInterval,
          alignMinLabel: 'left',
          alignMaxLabel: 'right',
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
          name: 'Oracle Band Base',
          type: 'line',
          stack: 'oracle-band',
          data: bandLow,
          showSymbol: false,
          lineStyle: { opacity: 0 },
          silent: true,
          tooltip: { show: false },
        },
        {
          name: 'Oracle Band Envelope',
          type: 'line',
          stack: 'oracle-band',
          data: bandSpread,
          showSymbol: false,
          lineStyle: { opacity: 0 },
          areaStyle: { color: 'rgba(94, 158, 214, 0.09)' },
          silent: true,
          tooltip: { show: false },
        },
        {
          name: 'Damped EWMA Oracle',
          type: 'line',
          data: ewmaVals,
          showSymbol: false,
          smooth: 0.2,
          lineStyle: { color: '#5E9ED6', width: 1.75 },
          itemStyle: { color: '#5E9ED6' },
        },
        {
          name: spotSeriesLabel,
          type: 'line',
          data: spotVals,
          showSymbol: false,
          smooth: 0.08,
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
          markPoint: {
            data: markPointData,
            silent: false,
          },
          markLine: activeGuideLines.length
            ? {
                symbol: ['none', 'none'],
                silent: true,
                data: activeGuideLines,
              }
            : undefined,
        },
      ],
    };

    return { chartOption: option, yTicks: axis.ticks };
  }, [activeMarket, deskMode, history, isCompactViewport, isSettled, perpQuote.liquidationProb, showSpotOverlay, spotQuote.quote.postProbYes]);

  const handleSimulate = () => {
    if (isSettled) return;
    if (deskMode === 'spot') {
      const sideText = spotSide === 'yes' ? 'YES' : 'NO';
      setSimReceipt({
        id: `sim-spot-${Date.now()}`,
        headline: `Quoted Buy ${fmtUsd(spotSizeUsd, 0)} ${sideText}`,
        summary: `${fmtShares(spotQuote.quote.amountOut, 2)} ${sideText} shares at ${fmtPct(spotQuote.quote.effectivePrice, 2)} effective price (fee ${spotQuote.fees.totalBps} bps).`,
        cuText: `${fmtInt(spotQuote.quote.estimatedCu)} CU est.`,
      });
    } else {
      const dirText = perpDir === 'long' ? 'Long YES' : 'Short YES';
      setSimReceipt({
        id: `sim-perp-${Date.now()}`,
        headline: `Quoted ${perpLeverage}x ${dirText}`,
        summary: `${fmtUsd(perpQuote.notionalUsdc, 0)} notional on ${fmtUsd(perpMarginUsd, 0)} margin, entry ${fmtPct(perpQuote.fillProb, 2)}, fee ${perpQuote.feeBps} bps${perpQuote.reducesSkew ? ' (skew rebate)' : ''}.`,
        cuText: `${fmtInt(perpQuote.estimatedCu)} CU est.`,
      });
    }
  };

  return (
    <section
      id="trade"
      aria-label="Live Trade and Price Desk"
      data-band-signature="42/58"
      className="bg-canvas"
    >
      <div className="mx-auto max-w-[1380px] px-4 md:px-7">
        {/* Continuous 1px hairline architectural frame wrapping market bar + 42/58 split */}
        <div className="hairline-grid grid grid-cols-1 p-[1px] rounded-[2px]">
          {/* Market Tab Strip */}
          <div
            role="tablist"
            aria-label="Markets"
            className="grid grid-cols-2 lg:grid-cols-4 hairline-grid"
          >
            {MARKETS.map((m) => {
              const selected = m.marketId === activeMarket.marketId;
              return (
                <button
                  key={m.marketId}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-testid={`market-tab-${m.marketId}`}
                  onClick={() => {
                    onSelectMarket(m.marketId);
                    setSimReceipt(null);
                  }}
                  className={`relative flex items-center justify-between gap-2 px-3 sm:px-3.5 md:px-4 h-9 sm:h-11 text-left transition-colors duration-150 ease-detent ${
                    selected
                      ? 'bg-surface text-ink'
                      : 'bg-canvas text-muted hover:bg-surface/70 hover:text-ink'
                  }`}
                >
                  <div className="min-w-0 flex items-center gap-2">
                    <span className="font-display text-[13px] font-semibold tracking-[-0.01em] truncate">
                      {m.symbol}
                    </span>
                    {m.status === 'settled_yes' ? (
                      <span className="hidden sm:inline text-[12px] text-cobalt font-medium whitespace-nowrap">
                        Settled YES
                      </span>
                    ) : null}
                  </div>
                  <span
                    className={`tabular-nums-mono text-[13px] font-medium shrink-0 ${
                      m.status === 'settled_yes'
                        ? 'text-cobalt'
                        : selected
                          ? 'text-vermilion'
                          : 'text-ink'
                    }`}
                  >
                    {fmtPct(m.spotProb, 1)}
                  </span>
                  {selected ? (
                    <span
                      aria-hidden="true"
                      className={`pointer-events-none absolute inset-x-0 top-0 h-[2px] ${
                        m.status === 'settled_yes' ? 'bg-cobalt' : 'bg-vermilion'
                      }`}
                    />
                  ) : null}
                </button>
              );
            })}
          </div>

          {/* 42 / 58 Asymmetric Split Workspace */}
          <div className="grid grid-cols-1 lg:grid-cols-[42fr_58fr] hairline-grid">
            {/* LEFT 42%: Deterministic Spot / 5x Perp Order Ticket */}
            <div className="bg-surface p-4 md:p-5 flex flex-col justify-between gap-4 order-last lg:order-first">
              {isSettled ? (
                <div className="space-y-4">
                  <div className="space-y-1">
                    <span className="text-[12px] font-medium text-cobalt">
                      Pyth Settlement Finalized
                    </span>
                    <h2 className="font-display text-[22px] font-semibold text-ink tracking-[-0.02em]">
                      Market Resolved YES
                    </h2>
                    <p className="text-[13px] text-muted leading-relaxed">
                      Settled permissionlessly on Solana Devnet using the Pyth SOL/USD price feed above the $51.00 strike. Trading is closed and winning payouts are redeemable at $1.00 per share.
                    </p>
                  </div>

                  <div className="hairline-grid grid grid-cols-2 rounded-[2px] overflow-hidden">
                    <div className="bg-canvas p-3">
                      <div className="text-[12px] text-muted">Pyth Settlement Price</div>
                      <div className="tabular-nums-mono text-[18px] font-semibold text-ink mt-0.5">
                        $56.92
                      </div>
                    </div>
                    <div className="bg-canvas p-3">
                      <div className="text-[12px] text-muted">Compute Consumed</div>
                      <div className="tabular-nums-mono text-[18px] font-semibold text-ink mt-0.5">
                        27,156 CU
                      </div>
                    </div>
                    <div className="bg-canvas p-3">
                      <div className="text-[12px] text-muted">Pyth Posted Slot</div>
                      <div className="tabular-nums-mono text-[13px] text-ink mt-0.5">
                        529,705,880
                      </div>
                    </div>
                    <div className="bg-canvas p-3">
                      <div className="text-[12px] text-muted">Settled Slot</div>
                      <div className="tabular-nums-mono text-[13px] text-ink mt-0.5">
                        529,705,885
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
                    <a
                      href={explorerTxUrl(activeMarket.settlementTx ?? '')}
                      target="_blank"
                      rel="noreferrer"
                      className="flex-1 inline-flex items-center justify-center gap-2 h-10 rounded-[2px] bg-cobalt text-canvas text-[13px] font-semibold hover:brightness-110 transition-all"
                    >
                      <span>View Settlement Tx</span>
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                    <a
                      href="#proof"
                      className="inline-flex items-center justify-center gap-1.5 h-10 px-4 rounded-[2px] bg-surface-alt hover:bg-rule text-ink text-[13px] font-medium transition-colors"
                    >
                      <span>Full Ledger</span>
                    </a>
                  </div>
                </div>
              ) : (
                <>
                  <div className="space-y-3.5">
                    {/* Desk Mode: Spot Pool vs 5x Perp */}
                    <SegmentedPicker
                      ariaLabel="Trade instrument"
                      value={deskMode}
                      testId="desk-mode-picker"
                      onChange={(m) => {
                        onChangeDeskMode(m);
                        setSimReceipt(null);
                      }}
                      options={[
                        {
                          value: 'spot',
                          label: 'Spot Pool',
                          hint: 'Gaussian',
                          accent: 'vermilion',
                          testId: 'desk-tab-spot',
                        },
                        {
                          value: 'perp',
                          label: '5x Perpetual',
                          hint: 'EWMA mark',
                          accent: 'cobalt',
                          testId: 'desk-tab-perp',
                        },
                      ]}
                    />

                    {deskMode === 'spot' ? (
                      <>
                        {/* YES vs NO picker */}
                        <SegmentedPicker
                          ariaLabel="Outcome side"
                          value={spotSide}
                          testId="spot-side-picker"
                          onChange={(s) => {
                            onChangeSpotSide(s);
                            setSimReceipt(null);
                          }}
                          options={[
                            {
                              value: 'yes',
                              label: 'Buy YES',
                              hint: fmtPct(activeMarket.spotProb, 1),
                              accent: 'vermilion',
                              testId: 'spot-side-yes',
                            },
                            {
                              value: 'no',
                              label: 'Buy NO',
                              hint: fmtPct(1 - activeMarket.spotProb, 1),
                              accent: 'cobalt',
                              testId: 'spot-side-no',
                            },
                          ]}
                        />

                        {/* Size Slider */}
                        <HairlineSlider
                          id="spot-size-slider"
                          testId="spot-size-slider"
                          label="Order Size (Devnet test-USDC)"
                          value={spotSizeUsd}
                          min={25}
                          max={1000}
                          step={25}
                          accent={spotSide === 'yes' ? 'vermilion' : 'cobalt'}
                          displayValue={fmtUsd(spotSizeUsd, 0)}
                          ticks={[
                            { value: 25, label: '$25' },
                            { value: 150, label: '$150' },
                            { value: 500, label: '$500' },
                            { value: 1000, label: '$1,000' },
                          ]}
                          onChange={(v) => {
                            onChangeSpotSize(v);
                            setSimReceipt(null);
                          }}
                        />

                        {/* Primary Quote Output Block */}
                        <div className="bg-canvas rounded-[2px] p-3.5 space-y-2.5">
                          <div className="flex items-baseline justify-between">
                            <span className="text-[12px] text-muted">
                              Estimated {spotSide.toUpperCase()} Shares Out
                            </span>
                            <span
                              data-testid="spot-shares-out"
                              className="tabular-nums-mono text-[22px] font-semibold text-ink tracking-[-0.02em]"
                            >
                              {fmtShares(spotQuote.quote.amountOut, 2)}
                            </span>
                          </div>

                          <div className="grid grid-cols-2 gap-x-5 gap-y-1.5 pt-2 border-t border-rule text-[12px]">
                            <div className="flex justify-between gap-2">
                              <span className="text-muted">Post-Trade YES</span>
                              <span
                                data-testid="spot-post-prob"
                                className="tabular-nums-mono text-ink"
                              >
                                {fmtPct(spotQuote.quote.postProbYes, 2)}
                              </span>
                            </div>
                            <div className="flex justify-between gap-2">
                              <span className="text-muted">Price Impact</span>
                              <span className="tabular-nums-mono text-ink">
                                {fmtBps(spotQuote.quote.priceImpactBps, 0)}
                              </span>
                            </div>
                            <div className="flex justify-between gap-2">
                              <span className="text-muted">Effective Price</span>
                              <span className="tabular-nums-mono text-ink">
                                {fmtUsd(spotQuote.quote.effectivePrice, 4)}
                              </span>
                            </div>
                            <div className="flex justify-between gap-2">
                              <span className="text-muted">Max Payout</span>
                              <span className="tabular-nums-mono text-ink">
                                {fmtUsd(spotQuote.maxPayoutUsd, 2)}
                              </span>
                            </div>
                          </div>

                          {/* Dynamic Fee Composition Bar */}
                          <div className="pt-2 border-t border-rule space-y-1.5">
                            <div className="flex items-center justify-between text-[12px]">
                              <span className="text-muted">
                                Dynamic Fee ({spotQuote.isToxicPass ? 'double-pass' : 'equilibrium'})
                              </span>
                              <span
                                data-testid="spot-fee-bps"
                                className="tabular-nums-mono text-ink font-medium"
                              >
                                {spotQuote.fees.totalBps} bps ({fmtUsd(spotQuote.quote.feeUsdc, 2)})
                              </span>
                            </div>
                            <div className="flex h-[5px] w-full bg-surface-alt rounded-[1px] overflow-hidden gap-[1px]">
                              <div
                                className="bg-ink/70 anim-bar"
                                style={{
                                  width: `${Math.max(12, (spotQuote.fees.baseBps / 150) * 100)}%`,
                                }}
                              />
                              {spotQuote.fees.toxicityBps > 0 ? (
                                <div
                                  className="bg-vermilion anim-bar"
                                  style={{
                                    width: `${(spotQuote.fees.toxicityBps / 150) * 100}%`,
                                  }}
                                />
                              ) : null}
                              {spotQuote.fees.expiryGammaBps > 0 ? (
                                <div
                                  className="bg-cobalt anim-bar"
                                  style={{
                                    width: `${(spotQuote.fees.expiryGammaBps / 150) * 100}%`,
                                  }}
                                />
                              ) : null}
                            </div>
                            <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-muted">
                              <span>
                                Base{' '}
                                <span className="tabular-nums-mono text-ink">
                                  {spotQuote.fees.baseBps}
                                </span>
                              </span>
                              <span>
                                Toxicity{' '}
                                <span className="tabular-nums-mono text-vermilion">
                                  +{spotQuote.fees.toxicityBps}
                                </span>
                              </span>
                              <span>
                                Gamma{' '}
                                <span className="tabular-nums-mono text-cobalt">
                                  +{spotQuote.fees.expiryGammaBps}
                                </span>
                              </span>
                              <span className="tabular-nums-mono">
                                {fmtInt(spotQuote.quote.estimatedCu)} CU
                              </span>
                            </div>
                          </div>
                        </div>
                      </>
                    ) : (
                      <>
                        {/* Long vs Short picker */}
                        <SegmentedPicker
                          ariaLabel="Perpetual direction"
                          value={perpDir}
                          testId="perp-dir-picker"
                          onChange={(d) => {
                            onChangePerpDir(d);
                            setSimReceipt(null);
                          }}
                          options={[
                            {
                              value: 'long',
                              label: 'Long YES',
                              hint: '10 bps',
                              accent: 'vermilion',
                              testId: 'perp-dir-long',
                            },
                            {
                              value: 'short',
                              label: 'Short YES',
                              hint:
                                activeMarket.longOiUsdc > activeMarket.shortOiUsdc
                                  ? '5 bps rebate'
                                  : '10 bps',
                              accent: 'cobalt',
                              testId: 'perp-dir-short',
                            },
                          ]}
                        />

                        <HairlineSlider
                          id="perp-margin-slider"
                          testId="perp-margin-slider"
                          label="Isolated Margin (test-USDC)"
                          value={perpMarginUsd}
                          min={25}
                          max={1000}
                          step={25}
                          accent={perpDir === 'long' ? 'vermilion' : 'cobalt'}
                          displayValue={fmtUsd(perpMarginUsd, 0)}
                          onChange={(v) => {
                            onChangePerpMargin(v);
                            setSimReceipt(null);
                          }}
                        />

                        <HairlineSlider
                          id="perp-leverage-slider"
                          testId="perp-leverage-slider"
                          label="Leverage"
                          value={perpLeverage}
                          min={1}
                          max={5}
                          step={0.5}
                          accent="cobalt"
                          displayValue={`${perpLeverage.toFixed(1).replace(/\.0$/, '')}x`}
                          secondaryLabel={`Notional ${fmtUsd(perpQuote.notionalUsdc, 0)}`}
                          ticks={[
                            { value: 1, label: '1x' },
                            { value: 2, label: '2x' },
                            { value: 3, label: '3x' },
                            { value: 5, label: '5x' },
                          ]}
                          onChange={(v) => {
                            onChangePerpLeverage(v);
                            setSimReceipt(null);
                          }}
                        />

                        <div className="bg-canvas rounded-[2px] p-3.5 space-y-2.5">
                          <div className="flex items-baseline justify-between">
                            <span className="text-[12px] text-muted">
                              Dual-Fill Entry Mark
                            </span>
                            <span
                              data-testid="perp-entry-mark"
                              className="tabular-nums-mono text-[22px] font-semibold text-ink tracking-[-0.02em]"
                            >
                              {fmtPct(perpQuote.fillProb, 2)}
                            </span>
                          </div>

                          <div className="grid grid-cols-2 gap-x-5 gap-y-1.5 pt-2 border-t border-rule text-[12px]">
                            <div className="flex justify-between gap-2">
                              <span className="text-muted">Open Fee</span>
                              <span
                                data-testid="perp-fee-bps"
                                className={`tabular-nums-mono font-medium ${
                                  perpQuote.reducesSkew ? 'text-cobalt' : 'text-ink'
                                }`}
                              >
                                {perpQuote.feeBps} bps ({fmtUsd(perpQuote.openFeeUsdc, 2)})
                              </span>
                            </div>
                            <div className="flex justify-between gap-2">
                              <span className="text-muted">Est. Liquidation</span>
                              <span
                                data-testid="perp-liq-prob"
                                className="tabular-nums-mono text-umber font-medium"
                              >
                                {fmtPct(perpQuote.liquidationProb, 1)}
                              </span>
                            </div>
                            <div className="flex justify-between gap-2">
                              <span className="text-muted">Init / Maint Margin</span>
                              <span className="tabular-nums-mono text-ink">
                                {perpQuote.initialMarginPct.toFixed(0)}% / {perpQuote.maintMarginPct.toFixed(0)}%
                              </span>
                            </div>
                            <div className="flex justify-between gap-2">
                              <span className="text-muted">Funding Rate</span>
                              <span className="tabular-nums-mono text-ink">
                                {perpQuote.hourlyFundingBps >= 0 ? '+' : ''}
                                {perpQuote.hourlyFundingBps.toFixed(1)} bps/h
                              </span>
                            </div>
                          </div>

                          <div className="pt-2 border-t border-rule flex items-center justify-between text-[12px]">
                            <span className="text-muted">
                              {perpQuote.reducesSkew
                                ? 'Balances open interest (50% fee rebate applied)'
                                : `Skew spread +${perpQuote.skewSpreadBps.toFixed(1)} bps vs oracle`}
                            </span>
                            <a
                              href="#perps"
                              className="text-cobalt hover:underline inline-flex items-center gap-0.5 shrink-0 ml-2"
                            >
                              <span>Stress test</span>
                              <ArrowUpRight className="w-3 h-3" />
                            </a>
                          </div>
                        </div>
                      </>
                    )}
                  </div>

                  {/* Primary Action + Non-Destructive Receipt Preview */}
                  <div className="space-y-2">
                    <button
                      type="button"
                      data-testid="simulate-quote-btn"
                      onClick={handleSimulate}
                      className={`w-full h-10 rounded-[2px] text-[13px] font-semibold transition-all duration-150 ease-detent hover:brightness-110 ${
                        (deskMode === 'spot' && spotSide === 'no') ||
                        (deskMode === 'perp' && perpDir === 'short')
                          ? 'bg-cobalt text-canvas'
                          : 'bg-vermilion text-canvas'
                      }`}
                    >
                      {deskMode === 'spot'
                        ? `Simulate ${fmtUsd(spotSizeUsd, 0)} ${spotSide.toUpperCase()} Quote`
                        : `Simulate ${perpLeverage}x ${perpDir === 'long' ? 'Long' : 'Short'} Perp Quote`}
                    </button>

                    {simReceipt ? (
                      <div
                        data-testid="quote-receipt-banner"
                        className="bg-surface-alt rounded-[2px] px-3 py-2.5 flex items-start justify-between gap-2 anim-confirm"
                      >
                        <div className="flex items-start gap-2 min-w-0">
                          <CheckCircle2 className="w-4 h-4 text-cobalt shrink-0 mt-0.5" />
                          <div className="text-[12px] leading-snug">
                            <div className="font-semibold text-ink flex items-center gap-2">
                              <span>{simReceipt.headline}</span>
                              <span className="tabular-nums-mono text-muted font-normal">
                                {simReceipt.cuText}
                              </span>
                            </div>
                            <p className="text-muted mt-0.5">{simReceipt.summary}</p>
                          </div>
                        </div>
                        <button
                          type="button"
                          aria-label="Dismiss quote preview"
                          onClick={() => setSimReceipt(null)}
                          className="text-muted hover:text-ink p-0.5 shrink-0"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center justify-between text-[12px] text-muted px-0.5">
                        <span>Devnet test-USDC simulation</span>
                        <span className="tabular-nums-mono">
                          PDA {shortHash(activeMarket.marketPda, 4, 4)}
                        </span>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>

            {/* RIGHT 58%: High-Density ECharts 96h Probability & Damped Oracle Canvas */}
            <div className="bg-surface p-3.5 pb-6 sm:p-4 md:p-5 flex flex-col justify-between gap-3 order-first lg:order-last">
              <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2 sm:gap-3">
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-x-3.5 sm:gap-x-4 gap-y-1">
                    <div data-kpi="true" className="flex items-baseline gap-1.5">
                      <span className="text-[12px] text-muted">Spot YES</span>
                      <span className="tabular-nums-mono text-[21px] sm:text-[22px] md:text-[24px] font-semibold text-vermilion leading-none">
                        {fmtPct(activeMarket.spotProb, 2)}
                      </span>
                    </div>
                    <span className="hidden sm:inline-block h-4 w-px bg-rule" aria-hidden="true" />
                    <div data-kpi="true" className="flex items-baseline gap-1.5">
                      <span className="text-[12px] text-muted">EWMA Oracle</span>
                      <span className="tabular-nums-mono text-[15px] sm:text-[16px] font-medium text-cobalt leading-none">
                        {fmtPct(activeMarket.ewmaProb, 2)}
                      </span>
                    </div>
                    <span className="hidden sm:inline-block h-4 w-px bg-rule" aria-hidden="true" />
                    <div className="flex items-baseline gap-1.5">
                      <span className="text-[12px] text-muted">{activeMarket.asset} Spot</span>
                      <span className="tabular-nums-mono text-[13px] sm:text-[14px] text-ink leading-none">
                        {fmtSpotPrice(activeMarket.latestSpotUsd)}
                      </span>
                    </div>
                  </div>
                  <p className="text-[12px] sm:text-[13px] text-muted leading-snug">
                    {activeMarket.question}
                  </p>
                </div>

                <div className="w-[180px] shrink-0">
                  <SegmentedPicker
                    ariaLabel="Chart series mode"
                    size="sm"
                    value={showSpotOverlay}
                    onChange={setShowSpotOverlay}
                    options={[
                      { value: 'prob', label: 'Probability', accent: 'vermilion' },
                      { value: 'spot', label: 'Spot USD', accent: 'ink' },
                    ]}
                  />
                </div>
              </div>

              <EChartCanvas
                id="chart-hero-prob"
                title={`${activeMarket.symbol} Implied vs Damped Oracle Probability`}
                option={chartOption}
                yTicks={yTicks}
                seriesCount={showSpotOverlay === 'spot' ? 1 : 2}
                pointCount={history.points.length}
                hasNonFlatSeries={true}
                minFontPx={12}
                heroChart={true}
                className="h-[246px] sm:h-[320px] lg:h-[388px]"
              />

              <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-1.5 pt-2 pb-1 sm:pb-0 border-t border-rule text-[12px] text-muted">
                <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
                  <span>
                    Active Depth{' '}
                    <span className="tabular-nums-mono text-ink">
                      {activeMarket.lActiveUsdc > 0
                        ? fmtUsd(activeMarket.lActiveUsdc, 0)
                        : 'Settled'}
                    </span>
                  </span>
                  <span>
                    Sheltered Pool{' '}
                    <span className="tabular-nums-mono text-cobalt">
                      {fmtUsd(activeMarket.shelteredUsdc, 2)}
                    </span>
                  </span>
                  <span>
                    Open Interest{' '}
                    <span className="tabular-nums-mono text-ink">
                      {fmtUsd(activeMarket.longOiUsdc + activeMarket.shortOiUsdc, 0)}
                    </span>
                  </span>
                </div>
                <span>96h Coinbase 1h feed, anchored to Devnet slot 530,127,536</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
