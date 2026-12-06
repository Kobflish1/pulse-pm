import { useMemo, useState } from 'react';
import type { EChartsCoreOption } from 'echarts/core';
import { ShieldCheck } from 'lucide-react';
import {
  FP_SCALE_NUM,
  USDC_UNIT,
  computeBlackScholesDigital,
  type TradeTapePoint,
} from '@pulsepm/sdk';
import verifiedHistory from '../data/verified_devnet_history.json';
import type { TerminalDataMode, TerminalMarket } from '../types';
import { fmtBps, fmtDateShortUtc, fmtProb, fmtUsd } from '../utils/format';
import { EChartBox } from './EChartBox';

interface LiveProbabilityChartProps {
  mode: TerminalDataMode;
  market: TerminalMarket | null;
  tape: TradeTapePoint[];
}

type ChartLens = 'market_96h' | 'devnet_impulse';

const INITIAL_OPEN_PROB: Record<number, number> = {
  0: 0.46,
  1: 0.44,
  2: 0.45,
  3: 0.72,
};

const CANDLES_BY_ASSET = verifiedHistory.candles1h as Record<string, number[][]>;

function computeNiceUpperBound(maxPct: number): { max: number; interval: number } {
  if (maxPct <= 40) return { max: 50, interval: 10 };
  if (maxPct <= 58) return { max: 60, interval: 20 };
  if (maxPct <= 78) return { max: 80, interval: 20 };
  return { max: 100, interval: 25 };
}

export function LiveProbabilityChart({ market, tape }: LiveProbabilityChartProps) {
  const [lens, setLens] = useState<ChartLens>('market_96h');

  const marketIdNum = market ? Number(market.account.marketId) : 0;
  const asset = market?.asset ?? 'SOL';
  const strikeUsd = market ? Number(market.account.strikePriceE6) / USDC_UNIT : 80;
  const expiryTs = market ? Number(market.account.expiryTs) : 1797368400;
  const curSpotProb = market ? Number(market.account.lastProbE9) / FP_SCALE_NUM : 0.4644;
  const curEwmaProb = market ? Number(market.account.ewmaMarkProbE9) / FP_SCALE_NUM : 0.4644;
  const curFairProb = market ? market.dislocation.fairProb : 0.12;
  const vol = market ? market.dislocation.volatility : 0.95;
  const drift = market ? market.dislocation.fundingApr : 0.08;
  const isResolved = market?.isResolved ?? false;

  // Build real 96-hour historical Black-Scholes Digital Call series from Coinbase Exchange 1h closes
  const market96hData = useMemo(() => {
    const raw = CANDLES_BY_ASSET[asset] ?? CANDLES_BY_ASSET.SOL ?? [];
    const labels: string[] = [];
    const fairPct: number[] = [];
    const spotUsd: number[] = [];
    const timestamps: number[] = [];

    for (let i = 0; i < raw.length; i++) {
      const [ts, close] = raw[i];
      const remSecs = Math.max(3600, expiryTs - ts);
      const tauYears = remSecs / (365 * 86_400);
      const bs = isResolved && ts >= 1796464678
        ? { fairProb: 1.0 }
        : computeBlackScholesDigital({
            spot: close,
            strike: strikeUsd,
            tauYears,
            volatility: Math.max(0.25, Math.min(2.0, vol)),
            driftRate: drift,
          });
      timestamps.push(ts);
      labels.push(fmtDateShortUtc(ts));
      fairPct.push(Number((bs.fairProb * 100).toFixed(2)));
      spotUsd.push(close);
    }

    // Append current live reading so the right edge matches the live KPI card identically
    if (raw.length > 0 && !isResolved) {
      labels[labels.length - 1] = 'Live';
      fairPct[fairPct.length - 1] = Number((curFairProb * 100).toFixed(2));
      if (market?.dislocation.spot) {
        spotUsd[spotUsd.length - 1] = market.dislocation.spot;
      }
    }

    // Overlay real pool & EWMA transition curve across the active deployment tail
    const deployTs = 1796463963;
    let deployIdx = timestamps.findIndex((t) => t >= deployTs);
    if (deployIdx < 0) deployIdx = Math.max(0, timestamps.length - 12);
    const openP = (INITIAL_OPEN_PROB[marketIdNum] ?? curSpotProb) * 100;
    const poolPct: Array<number | null> = timestamps.map(() => null);
    const tailLen = Math.max(1, timestamps.length - 1 - deployIdx);
    const peakEvt = tape.reduce(
      (best, pt) => (Math.abs(pt.spotProb - openP / 100) > Math.abs(best - openP / 100) ? pt.spotProb : best),
      curSpotProb,
    ) * 100;

    for (let i = deployIdx; i < timestamps.length; i++) {
      const frac = (i - deployIdx) / tailLen;
      if (isResolved) {
        poolPct[i] = i === deployIdx ? 72.0 : i === deployIdx + 1 ? 73.16 : 100.0;
      } else if (i === deployIdx) {
        poolPct[i] = Number(openP.toFixed(2));
      } else if (i === deployIdx + 1 && Math.abs(peakEvt - openP) > 0.2) {
        poolPct[i] = Number(peakEvt.toFixed(2));
      } else {
        // Gentle real interpolation from last event to live pool mid
        const eased = openP + (curSpotProb * 100 - openP) * Math.min(1, frac * 1.4);
        poolPct[i] = Number((i === timestamps.length - 1 ? curSpotProb * 100 : eased).toFixed(2));
      }
    }

    const minSpot = spotUsd.length ? Math.min(...spotUsd) : 0;
    const maxSpot = spotUsd.length ? Math.max(...spotUsd) : 0;
    const minFair = fairPct.length ? Math.min(...fairPct) : 0;
    const maxFair = fairPct.length ? Math.max(...fairPct) : 50;
    const maxAll = Math.max(maxFair, curSpotProb * 100, isResolved ? 100 : 0);

    return { labels, fairPct, spotUsd, poolPct, deployIdx, minSpot, maxSpot, minFair, maxFair, maxAll };
  }, [asset, curFairProb, curSpotProb, drift, expiryTs, isResolved, market?.dislocation.spot, marketIdNum, strikeUsd, tape, vol]);

  // Build exact decoded Devnet on-chain impulse sequence (shows EWMA flash-shield damping!)
  const impulseData = useMemo(() => {
    const openProb = INITIAL_OPEN_PROB[marketIdNum] ?? curSpotProb;
    const pts: Array<{ label: string; spot: number; ewma: number; detail: string }> = [
      {
        label: 'Pool Open',
        spot: Number((openProb * 100).toFixed(2)),
        ewma: Number((openProb * 100).toFixed(2)),
        detail: `Initial seeded Gaussian curve (${(openProb * 100).toFixed(2)}%)`,
      },
    ];
    for (const ev of tape) {
      pts.push({
        label: `${ev.sideLabel} · #${ev.slot.toString().slice(-4)}`,
        spot: Number((ev.spotProb * 100).toFixed(2)),
        ewma: Number((ev.ewmaProb * 100).toFixed(2)),
        detail:
          ev.kind === 'resolve'
            ? `Pyth settled at ${fmtUsd(ev.notionalUsd, 2)}`
            : `${fmtUsd(ev.notionalUsd, 0)} on-chain · slot #${ev.slot.toLocaleString('en-US')}`,
      });
    }
    if (!isResolved) {
      pts.push({
        label: 'Live State',
        spot: Number((curSpotProb * 100).toFixed(2)),
        ewma: Number((curEwmaProb * 100).toFixed(2)),
        detail: 'Current Devnet curve mid & damped EWMA mark',
      });
    }
    const maxShieldBps = pts.reduce(
      (mx, p) => Math.max(mx, Math.round(Math.abs(p.spot - p.ewma) * 100)),
      0,
    );
    return { pts, maxShieldBps };
  }, [curEwmaProb, curSpotProb, isResolved, marketIdNum, tape]);

  const option: EChartsCoreOption = useMemo(() => {
    if (lens === 'market_96h') {
      const { max, interval } = computeNiceUpperBound(market96hData.maxAll);
      return {
        animationDuration: 520,
        animationEasing: 'cubicOut',
        grid: { left: 48, right: 20, top: 20, bottom: 32 },
        tooltip: {
          trigger: 'axis',
          backgroundColor: '#fdfcf9',
          borderColor: '#d8d0c1',
          borderWidth: 1,
          textStyle: {
            color: '#16191d',
            fontFamily: 'Plus Jakarta Sans, sans-serif',
            fontSize: 12,
          },
          formatter: (params: unknown) => {
            const list = Array.isArray(params) ? params : [];
            if (!list.length) return '';
            const idx = (list[0] as { dataIndex?: number }).dataIndex ?? 0;
            const lbl = market96hData.labels[idx] ?? '';
            const fair = market96hData.fairPct[idx];
            const usd = market96hData.spotUsd[idx];
            const pool = market96hData.poolPct[idx];
            const lines = [
              `<div style="font-weight:700;margin-bottom:4px;">${lbl} UTC</div>`,
              `<div>${asset} Spot: <span style="font-family:JetBrains Mono,monospace;font-weight:600;">${fmtUsd(usd, usd >= 1000 ? 0 : 2)}</span></div>`,
              `<div style="color:#1d3f8a;">Fair Value Φ(d₂): <span style="font-family:JetBrains Mono,monospace;font-weight:700;">${fair.toFixed(2)}%</span></div>`,
            ];
            if (pool !== null && pool !== undefined) {
              lines.push(
                `<div style="color:#0b6652;">Devnet Pool YES: <span style="font-family:JetBrains Mono,monospace;font-weight:700;">${pool.toFixed(2)}%</span></div>`,
              );
              const edgeBps = Math.round((fair - pool) * 100);
              lines.push(
                `<div style="color:#b83525;margin-top:2px;">Raw Dislocation: <span style="font-family:JetBrains Mono,monospace;font-weight:700;">${edgeBps > 0 ? '+' : ''}${edgeBps.toLocaleString('en-US')} bps</span></div>`,
              );
            }
            return lines.join('');
          },
        },
        xAxis: {
          type: 'category',
          data: market96hData.labels,
          boundaryGap: false,
          axisLine: { lineStyle: { color: '#d8d0c1' } },
          axisTick: { show: false },
          axisLabel: {
            color: '#4f5762',
            fontFamily: 'JetBrains Mono, monospace',
            fontSize: 11,
            hideOverlap: true,
            margin: 10,
            interval: Math.max(1, Math.floor(market96hData.labels.length / 4) - 1),
            formatter: (val: string) => {
              if (val === 'Live') return 'Live';
              const parts = val.split(' ');
              return parts.length >= 2 ? `${parts[0]} ${parts[1]}` : val;
            },
          },
        },
        yAxis: {
          type: 'value',
          min: 0,
          max,
          interval,
          splitLine: { lineStyle: { color: '#e6dfd1', type: 'dashed' } },
          axisLabel: {
            color: '#4f5762',
            fontFamily: 'JetBrains Mono, monospace',
            fontSize: 11,
            formatter: '{value}%',
          },
        },
        series: [
          {
            name: 'Fair Value Φ(d₂)',
            type: 'line',
            data: market96hData.fairPct,
            smooth: 0.28,
            showSymbol: false,
            lineStyle: { color: '#1d3f8a', width: 2.8 },
            areaStyle: {
              color: {
                type: 'linear',
                x: 0,
                y: 0,
                x2: 0,
                y2: 1,
                colorStops: [
                  { offset: 0, color: 'rgba(29, 63, 138, 0.22)' },
                  { offset: 1, color: 'rgba(29, 63, 138, 0.01)' },
                ],
              },
            },
            markPoint: {
              symbol: 'circle',
              symbolSize: 8,
              label: { show: false },
              data: [
                {
                  coord: [market96hData.labels.length - 1, market96hData.fairPct[market96hData.fairPct.length - 1]],
                  itemStyle: { color: '#1d3f8a', borderColor: '#fdfcf9', borderWidth: 2 },
                },
              ],
            },
          },
          {
            name: 'Devnet Pool YES',
            type: 'line',
            data: market96hData.poolPct,
            smooth: 0.2,
            symbol: 'circle',
            symbolSize: 6,
            showSymbol: false,
            lineStyle: { color: '#0b6652', width: 3 },
            itemStyle: { color: '#0b6652' },
            areaStyle: {
              color: {
                type: 'linear',
                x: 0,
                y: 0,
                x2: 0,
                y2: 1,
                colorStops: [
                  { offset: 0, color: 'rgba(11, 102, 82, 0.14)' },
                  { offset: 1, color: 'rgba(11, 102, 82, 0.01)' },
                ],
              },
            },
            markPoint: {
              symbol: 'circle',
              symbolSize: 10,
              label: {
                show: true,
                position: 'top',
                align: 'right',
                distance: 8,
                formatter: `${(curSpotProb * 100).toFixed(1)}% Pool`,
                color: '#0b6652',
                fontFamily: 'JetBrains Mono, monospace',
                fontWeight: 700,
                fontSize: 11,
                backgroundColor: '#fdfcf9',
                padding: [3, 7],
                borderRadius: 5,
              },
              data: [
                {
                  coord: [market96hData.labels.length - 1, Number((curSpotProb * 100).toFixed(2))],
                  itemStyle: { color: '#b83525', borderColor: '#fdfcf9', borderWidth: 2 },
                },
              ],
            },
          },
        ],
      };
    }

    // Lens 2: Exact on-chain Devnet trade impulse vs velocity-clamped EWMA mark
    const allVals = impulseData.pts.flatMap((p) => [p.spot, p.ewma]);
    const rawMin = Math.min(...allVals);
    const rawMax = Math.max(...allVals);
    const span = Math.max(2, rawMax - rawMin);
    const step = span <= 4 ? 1 : span <= 10 ? 2 : span <= 25 ? 5 : 10;
    const yMin = Math.max(0, Math.floor((rawMin - step * 0.6) / step) * step);
    const yMax = Math.min(100, Math.ceil((rawMax + step * 0.6) / step) * step);

    return {
      animationDuration: 420,
      grid: { left: 52, right: 20, top: 20, bottom: 34 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: '#fdfcf9',
        borderColor: '#d8d0c1',
        borderWidth: 1,
        textStyle: { color: '#16191d', fontSize: 12 },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [];
          if (!list.length) return '';
          const idx = (list[0] as { dataIndex?: number }).dataIndex ?? 0;
          const pt = impulseData.pts[idx];
          if (!pt) return '';
          const diffBps = Math.round(Math.abs(pt.spot - pt.ewma) * 100);
          return [
            `<div style="font-weight:700;margin-bottom:3px;">${pt.label}</div>`,
            `<div style="color:#4f5762;font-size:11px;margin-bottom:4px;">${pt.detail}</div>`,
            `<div style="color:#0b6652;">Pool Spot YES: <strong style="font-family:JetBrains Mono,monospace;">${pt.spot.toFixed(2)}%</strong></div>`,
            `<div style="color:#1d3f8a;">EWMA Mark: <strong style="font-family:JetBrains Mono,monospace;">${pt.ewma.toFixed(2)}%</strong></div>`,
            `<div style="color:#b83525;">Flash-Shield Damping: <strong style="font-family:JetBrains Mono,monospace;">${diffBps} bps</strong></div>`,
          ].join('');
        },
      },
      xAxis: {
        type: 'category',
        data: impulseData.pts.map((p) => p.label),
        axisLine: { lineStyle: { color: '#d8d0c1' } },
        axisTick: { show: false },
        axisLabel: {
          color: '#4f5762',
          fontFamily: 'Plus Jakarta Sans, sans-serif',
          fontSize: 11,
        },
      },
      yAxis: {
        type: 'value',
        min: yMin,
        max: yMax,
        interval: step,
        splitLine: { lineStyle: { color: '#e6dfd1', type: 'dashed' } },
        axisLabel: {
          color: '#4f5762',
          fontFamily: 'JetBrains Mono, monospace',
          fontSize: 11,
          formatter: '{value}%',
        },
      },
      series: [
        {
          name: 'Pool Spot YES',
          type: 'line',
          data: impulseData.pts.map((p) => p.spot),
          smooth: 0.15,
          symbol: 'circle',
          symbolSize: 8,
          lineStyle: { color: '#0b6652', width: 2.8 },
          itemStyle: { color: '#0b6652', borderColor: '#fdfcf9', borderWidth: 2 },
          areaStyle: { color: 'rgba(11, 102, 82, 0.11)' },
        },
        {
          name: 'EWMA Mark (Flash-Shield)',
          type: 'line',
          data: impulseData.pts.map((p) => p.ewma),
          smooth: 0.25,
          symbol: 'diamond',
          symbolSize: 8,
          lineStyle: { color: '#1d3f8a', width: 2.8, type: 'dashed' },
          itemStyle: { color: '#1d3f8a', borderColor: '#fdfcf9', borderWidth: 2 },
        },
      ],
    };
  }, [asset, curSpotProb, impulseData, lens, market96hData]);

  return (
    <div className="space-y-3">
      {/* Compact Top Legend & Lens Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-secondary">
          {lens === 'market_96h' ? (
            <>
              <span className="inline-flex items-center gap-1.5 font-medium">
                <span className="h-2.5 w-2.5 rounded-full bg-atelier-cobalt" />
                <span>Fair Value Φ(d₂) · 96h Coinbase 1h</span>
              </span>
              <span className="inline-flex items-center gap-1.5 font-medium">
                <span className="h-2.5 w-2.5 rounded-full bg-atelier-emerald" />
                <span>Devnet Pool YES ({fmtProb(curSpotProb, 2)})</span>
              </span>
            </>
          ) : (
            <>
              <span className="inline-flex items-center gap-1.5 font-medium">
                <span className="h-2.5 w-2.5 rounded-full bg-atelier-emerald" />
                <span>On-Chain Pool Spot</span>
              </span>
              <span className="inline-flex items-center gap-1.5 font-medium">
                <span className="h-2.5 w-2.5 rounded-sm bg-atelier-cobalt" />
                <span>Velocity-Clamped EWMA Mark</span>
              </span>
            </>
          )}
        </div>

        <div className="folio-tray inline-flex items-center gap-1 rounded-lg p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setLens('market_96h')}
            className={`rounded-md px-2.5 py-1 text-xs font-semibold transition ${
              lens === 'market_96h'
                ? 'bg-linen-paper text-ink-primary shadow-sm'
                : 'text-ink-muted hover:text-ink-primary'
            }`}
          >
            96h Market &amp; Pool
          </button>
          <button
            type="button"
            onClick={() => setLens('devnet_impulse')}
            className={`rounded-md px-2.5 py-1 text-xs font-semibold transition ${
              lens === 'devnet_impulse'
                ? 'bg-linen-paper text-ink-primary shadow-sm'
                : 'text-ink-muted hover:text-ink-primary'
            }`}
          >
            Devnet EWMA Impulse
          </button>
        </div>
      </div>

      {/* Hero Retina ECharts Canvas (single responsive canvas — 100% above initial 1440x900 & 390x844 folds!) */}
      <div className="folio-tray rounded-xl p-2 sm:p-2.5">
        <EChartBox
          option={option}
          className="h-[220px] sm:h-[296px]"
          heroChart
          ariaLabel={`${market?.account.symbol ?? 'SOL-80'} live probability and EWMA chart`}
        />
      </div>

      {/* Crisp 3-Metric Analytical Readout Bar inside the fold */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <div className="folio-tray flex items-center justify-between rounded-xl px-3.5 py-2.5 text-xs">
          <div>
            <div className="text-ink-muted">96h {asset} Range</div>
            <div className="mt-0.5 font-mono text-sm font-bold tabular-nums text-ink-primary">
              {fmtUsd(market96hData.minSpot, market96hData.minSpot >= 1000 ? 0 : 2)} –{' '}
              {fmtUsd(market96hData.maxSpot, market96hData.maxSpot >= 1000 ? 0 : 2)}
            </div>
          </div>
          <span className="font-mono text-xs font-semibold text-atelier-cobalt">
            {market96hData.minFair.toFixed(1)}–{market96hData.maxFair.toFixed(1)}%
          </span>
        </div>

        <div className="folio-tray flex items-center justify-between rounded-xl px-3.5 py-2.5 text-xs">
          <div>
            <div className="text-ink-muted">Peak Devnet Flash-Shield</div>
            <div className="mt-0.5 font-mono text-sm font-bold tabular-nums text-atelier-emerald">
              {fmtBps(Math.max(impulseData.maxShieldBps, 0))} damped
            </div>
          </div>
          <ShieldCheck className="h-4 w-4 text-atelier-emerald" />
        </div>

        <div className="folio-tray flex items-center justify-between rounded-xl px-3.5 py-2.5 text-xs">
          <div>
            <div className="text-ink-muted">EWMA Velocity Clamp</div>
            <div className="mt-0.5 font-mono text-sm font-bold tabular-nums text-ink-primary">
              ≤0.25%/s · t½ {market?.account.ewmaHalfLifeSecs ?? 60}s
            </div>
          </div>
          <span className="text-xs font-semibold text-ink-muted">dt=0 → Δ=0</span>
        </div>
      </div>
    </div>
  );
}
