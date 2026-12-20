import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Database,
  Download,
  Loader2,
  Minus,
  RefreshCw,
  Settings as SettingsIcon,
  Sliders,
} from 'lucide-react';
import SignalsBroadcastSettings from './SignalsBroadcastSettings';

interface IndicatorsData {
  ema9: number | null;
  ema21: number | null;
  ema50: number | null;
  rsi14: number | null;
  macdLine: number | null;
  macdSignal: number | null;
  macdHist: number | null;
  bbUpper: number | null;
  bbMid: number | null;
  bbLower: number | null;
  bbPos: number;
  stochK: number | null;
  stochD: number | null;
  atr14: number | null;
  adx14?: number | null;
  sourceDeltaPct: number;
  agreementFlag: boolean;
}

interface ChartPoint {
  timestamp: number;
  tdClose: number | null;
  yfClose: number | null;
  consensusPrice: number;
  priceDiffPct: number | null;
  agreementFlag: boolean;
}

interface PairSnapshot {
  symbol: string;
  otcLabel: string;
  name: string;
  yfSymbol: string;
  decimals: number;
  interval: '1m' | '5m';
  signal: 'CALL' | 'PUT' | 'HOLD';
  confidence: number;
  confidencePct: number;
  probUp: number;
  probDown: number;
  thresholdPct: number;
  modelVersion: string;
  driverSummary: string;
  entryPrice: number;
  tdClose: number | null;
  yfClose: number | null;
  priceDiffPct: number | null;
  agreementScore: number | null;
  sourceMode: string;
  fallbackActive: boolean;
  tdSkippedReason: string | null;
  indicators: IndicatorsData | null;
  candleCount: number;
  timestamp: string;
  chart?: ChartPoint[];
}

interface PairEntry {
  symbol: string;
  otcLabel: string;
  yfSymbol: string;
  name: string;
  decimals: number;
  snapshot: PairSnapshot | null;
}

interface HistoryRow {
  id: number;
  symbol: string;
  otc_label: string;
  interval: string;
  signal: 'CALL' | 'PUT' | 'HOLD';
  confidence: number;
  entry_price: number;
  exit_price: number | null;
  td_yf_agreement: number | null;
  price_diff_pct: number | null;
  source_mode: string;
  model_version: string;
  outcome: 'PENDING' | 'WIN' | 'LOSS' | 'DRAW';
  broadcast_sent: number;
  created_at: string;
}

interface OverviewPayload {
  interval: '1m' | '5m';
  disclaimer: string;
  settings: {
    enabled: boolean;
    activePair?: string;
    caption?: string;
    targetInput: string;
    resolvedJid: string;
    targetType: string;
    interval: '1m' | '5m';
    confidenceThreshold: number;
    payoutPct: number;
    cooldownMinutes?: number;
    maxSignalsPerMinute: number;
  };
  envStatus: {
    twelveDataConfigured: boolean;
    rateLimitPerMin: number;
    dailySoftCap: number;
  };
  apiHealth: {
    limiter: {
      usedThisMinute: number;
      limitPerMinute: number;
      dailyUsed: number;
      dailySoftCap: number;
      queuedCount: number;
      inBackoff: boolean;
      nextSlotInMs: number;
    };
    summary: {
      tdUsedTodayDb: number;
      cacheHitRatioPct: number;
      totalRequestsToday: number;
      fallbacksToday: number;
    };
    cache: {
      entries: number;
      hitRatioPct: number;
    };
    fallbackActive: boolean;
  };
  performance: {
    totalTrades: number;
    decidedTrades: number;
    pendingTrades: number;
    wins: number;
    losses: number;
    draws: number;
    winRatePct: number;
    payoutPct: number;
    netUnits: number;
    maxDrawdown: number;
  };
  model: {
    loaded: boolean;
    version: string;
    trainedAt: string | null;
    trainSamples: number;
    testSamples: number;
    rfTrees: number;
    gbTrees: number;
    metrics: {
      testAccuracyPct: number;
      backtest: {
        winRatePct: number;
        totalTrades: number;
        netUnits: number;
        maxDrawdown: number;
      };
    } | null;
  };
  storage: {
    sizeBytes: number;
    tables: Record<string, number>;
  };
  pairs: PairEntry[];
  recentHistory: HistoryRow[];
  scheduler: {
    running: boolean;
    enabled: boolean;
    whatsappConnected: boolean;
    lastCycleAt: string | null;
    lastBroadcastAt: string | null;
  };
}

function formatNum(val: number | null | undefined, decimals = 5) {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return val.toFixed(decimals);
}

function formatTimeShort(isoOrSec: string | number) {
  const d = typeof isoOrSec === 'number' ? new Date(isoOrSec * 1000) : new Date(isoOrSec);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toISOString().slice(11, 19);
}

function SignalBadgeText({ signal }: { signal: 'CALL' | 'PUT' | 'HOLD' }) {
  if (signal === 'CALL') {
    return (
      <span className="inline-flex items-center gap-1 font-semibold text-[#15803D] dark:text-[#4ADE80]">
        <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
        CALL (UP)
      </span>
    );
  }
  if (signal === 'PUT') {
    return (
      <span className="inline-flex items-center gap-1 font-semibold text-[#B91C1C] dark:text-[#F87171]">
        <ArrowDownRight className="w-3.5 h-3.5" aria-hidden="true" />
        PUT (DOWN)
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 font-semibold text-[#B45309] dark:text-[#FBBF24]">
      <Minus className="w-3.5 h-3.5" aria-hidden="true" />
      HOLD
    </span>
  );
}

function DualSourceChart({ points, decimals }: { points: ChartPoint[]; decimals: number }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const geometry = useMemo(() => {
    if (!points || points.length < 2) return null;
    const width = 760;
    const height = 240;
    const padL = 16;
    const padR = 64;
    const padT = 18;
    const padB = 26;
    const innerW = width - padL - padR;
    const innerH = height - padT - padB;

    let minP = Infinity;
    let maxP = -Infinity;
    for (const pt of points) {
      for (const v of [pt.consensusPrice, pt.tdClose, pt.yfClose]) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          if (v < minP) minP = v;
          if (v > maxP) maxP = v;
        }
      }
    }
    if (!Number.isFinite(minP) || !Number.isFinite(maxP)) return null;
    if (maxP === minP) {
      minP -= minP * 0.0005 || 0.0001;
      maxP += maxP * 0.0005 || 0.0001;
    } else {
      const margin = (maxP - minP) * 0.1;
      minP -= margin;
      maxP += margin;
    }

    const xOf = (i: number) => padL + (i / Math.max(1, points.length - 1)) * innerW;
    const yOf = (p: number) => padT + (1 - (p - minP) / (maxP - minP)) * innerH;

    const buildPath = (picker: (pt: ChartPoint) => number | null) => {
      let d = '';
      let penDown = false;
      points.forEach((pt, i) => {
        const val = picker(pt);
        if (val === null || !Number.isFinite(val)) {
          penDown = false;
          return;
        }
        const cmd = penDown ? 'L' : 'M';
        d += `${cmd}${xOf(i).toFixed(1)},${yOf(val).toFixed(1)} `;
        penDown = true;
      });
      return d.trim();
    };

    const gridTicks = [0, 0.25, 0.5, 0.75, 1].map((r) => ({
      y: padT + r * innerH,
      price: maxP - r * (maxP - minP),
    }));

    return {
      width,
      height,
      padL,
      padR,
      padT,
      padB,
      innerW,
      innerH,
      xOf,
      yOf,
      gridTicks,
      consensusPath: buildPath((p) => p.consensusPrice),
      tdPath: buildPath((p) => p.tdClose),
      yfPath: buildPath((p) => p.yfClose),
      hasTd: points.some((p) => p.tdClose !== null),
      hasYf: points.some((p) => p.yfClose !== null),
    };
  }, [points]);

  if (!geometry) {
    return (
      <div className="h-[240px] flex items-center justify-center rounded-lg bg-[var(--bg-well)] text-sm text-[var(--ink-muted)]">
        Select a pair and run analysis to compare Twelve Data and Yahoo Finance price series.
      </div>
    );
  }

  const activePoint = hoverIdx !== null && points[hoverIdx] ? points[hoverIdx] : points[points.length - 1];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-[var(--ink-secondary)]">
        <div className="flex flex-wrap items-center gap-4">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-0.5 bg-[#0E6B47] dark:bg-[#5FD1A2] inline-block" />
            Consensus
          </span>
          {geometry.hasTd && (
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-0.5 bg-[#2563EB] dark:bg-[#60A5FA] inline-block" />
              Twelve Data
            </span>
          )}
          {geometry.hasYf && (
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-0.5 border-t border-dashed border-[#D97706] dark:border-[#FBBF24] inline-block" />
              Yahoo Finance
            </span>
          )}
        </div>
        {activePoint && (
          <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums text-[11px] text-[var(--ink-muted)]">
            <span>{formatTimeShort(activePoint.timestamp)} UTC</span>
            <span aria-hidden="true">·</span>
            <span>Consensus {formatNum(activePoint.consensusPrice, decimals)}</span>
            {activePoint.tdClose !== null && (
              <>
                <span aria-hidden="true">·</span>
                <span>TD {formatNum(activePoint.tdClose, decimals)}</span>
              </>
            )}
            {activePoint.yfClose !== null && (
              <>
                <span aria-hidden="true">·</span>
                <span>YF {formatNum(activePoint.yfClose, decimals)}</span>
              </>
            )}
            {activePoint.priceDiffPct !== null && (
              <>
                <span aria-hidden="true">·</span>
                <span>Δ {activePoint.priceDiffPct.toFixed(4)}%</span>
              </>
            )}
          </div>
        )}
      </div>

      <div className="w-full overflow-hidden">
        <svg
          viewBox={`0 0 ${geometry.width} ${geometry.height}`}
          className="w-full h-[220px] sm:h-[240px] select-none"
          onMouseLeave={() => setHoverIdx(null)}
          onMouseMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const relX = ((e.clientX - rect.left) / rect.width) * geometry.width;
            const ratio = Math.max(0, Math.min(1, (relX - geometry.padL) / geometry.innerW));
            setHoverIdx(Math.round(ratio * (points.length - 1)));
          }}
        >
          {geometry.gridTicks.map((t, idx) => (
            <g key={idx}>
              <line
                x1={geometry.padL}
                x2={geometry.width - geometry.padR}
                y1={t.y}
                y2={t.y}
                stroke="currentColor"
                className="text-[var(--border-hairline)]"
                strokeWidth="1"
              />
              <text
                x={geometry.width - geometry.padR + 6}
                y={t.y + 3}
                className="fill-[var(--ink-muted)] font-mono text-[10px]"
              >
                {t.price.toFixed(decimals)}
              </text>
            </g>
          ))}

          {geometry.yfPath && (
            <path
              d={geometry.yfPath}
              fill="none"
              stroke="#D97706"
              strokeWidth="1.5"
              strokeDasharray="4 3"
              opacity="0.85"
            />
          )}
          {geometry.tdPath && (
            <path
              d={geometry.tdPath}
              fill="none"
              stroke="#2563EB"
              strokeWidth="1.6"
              opacity="0.9"
            />
          )}
          <path
            d={geometry.consensusPath}
            fill="none"
            stroke="#0E6B47"
            strokeWidth="2.1"
          />

          {hoverIdx !== null && points[hoverIdx] && (
            <line
              x1={geometry.xOf(hoverIdx)}
              x2={geometry.xOf(hoverIdx)}
              y1={geometry.padT}
              y2={geometry.padT + geometry.innerH}
              stroke="currentColor"
              className="text-[var(--border-strong)]"
              strokeWidth="1"
              strokeDasharray="2 2"
            />
          )}

          <text x={geometry.padL} y={geometry.height - 6} className="fill-[var(--ink-muted)] font-mono text-[10px]">
            {formatTimeShort(points[0].timestamp)}
          </text>
          <text
            x={geometry.width - geometry.padR}
            y={geometry.height - 6}
            textAnchor="end"
            className="fill-[var(--ink-muted)] font-mono text-[10px]"
          >
            {formatTimeShort(points[points.length - 1].timestamp)} UTC
          </text>
        </svg>
      </div>
    </div>
  );
}

export default function SignalsPage() {
  const [overview, setOverview] = useState<OverviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeInterval, setActiveInterval] = useState<'1m' | '5m'>('1m');
  const [selectedSymbol, setSelectedSymbol] = useState('GBP/USD');
  const [selectedDetail, setSelectedDetail] = useState<PairSnapshot | null>(null);
  const [pairLoading, setPairLoading] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [retraining, setRetraining] = useState(false);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [historyFilter, setHistoryFilter] = useState<'ALL' | 'CALL' | 'PUT' | 'HOLD'>('ALL');
  const [showSettingsDrawer, setShowSettingsDrawer] = useState(false);

  const loadOverview = useCallback(async (intervalOverride?: '1m' | '5m') => {
    try {
      const q = intervalOverride || activeInterval;
      const res = await fetch(`/api/signals/overview?interval=${encodeURIComponent(q)}`);
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to load signals dashboard.');
      }
      setOverview(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reach signals API.');
    } finally {
      setLoading(false);
    }
  }, [activeInterval]);

  const loadPair = useCallback(async (symbol: string, intervalOverride?: '1m' | '5m', forceRefresh = false) => {
    setPairLoading(true);
    setSelectedSymbol(symbol);
    setError(null);
    try {
      const encoded = encodeURIComponent(symbol.replace('/', '-'));
      const q = intervalOverride || activeInterval;
      const res = await fetch(`/api/signals/pair/${encoded}?interval=${q}${forceRefresh ? '&refresh=true' : ''}`);
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || `Failed to analyze ${symbol}.`);
      }
      setSelectedDetail(data.pair);
      await loadOverview(q);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to analyze ${symbol}.`);
    } finally {
      setPairLoading(false);
    }
  }, [activeInterval, loadOverview]);

  useEffect(() => {
    loadOverview(activeInterval);
    let es: EventSource | null = null;
    try {
      es = new EventSource(`/api/signals/stream?interval=${activeInterval}`);
      es.addEventListener('update', (evt) => {
        try {
          const parsed = JSON.parse((evt as MessageEvent).data) as OverviewPayload;
          if (parsed && parsed.apiHealth) {
            setOverview(parsed);
            setLoading(false);
          }
        } catch {
          // Ignore malformed SSE chunks
        }
      });
    } catch {
      // Fallback polling below keeps stats fresh
    }

    const poll = window.setInterval(() => {
      loadOverview(activeInterval);
    }, 30000);

    return () => {
      if (es) es.close();
      window.clearInterval(poll);
    };
  }, [activeInterval, loadOverview]);

  async function handleScanAll() {
    setScanning(true);
    setActionMsg(null);
    setError(null);
    try {
      const res = await fetch('/api/signals/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ interval: activeInterval }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Watchlist scan failed.');
      }
      if (data.overview) setOverview(data.overview);
      const match = Array.isArray(data.results) ? data.results.find((r: PairSnapshot) => r.symbol === selectedSymbol) : null;
      if (match) setSelectedDetail(match);
      setActionMsg(`Evaluated ${data.count} Major Forex OTC pairs while respecting the 7 req/min Twelve Data cap.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Scan failed.');
    } finally {
      setScanning(false);
    }
  }

  async function handleRetrain() {
    setRetraining(true);
    setActionMsg(null);
    setError(null);
    try {
      const res = await fetch('/api/signals/retrain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ interval: activeInterval }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Model retraining failed.');
      }
      if (data.overview) setOverview(data.overview);
      if (data.trained && data.model) {
        setActionMsg(
          `Retrained ${data.model.version} on ${data.model.trainSamples} train / ${data.model.testSamples} test chronological samples (acc ${data.model.metrics?.testAccuracyPct ?? 0}%).`
        );
      } else {
        setActionMsg(data.reason || 'Insufficient matched samples for retraining right now.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Retrain failed.');
    } finally {
      setRetraining(false);
    }
  }

  const filteredHistory = useMemo(() => {
    const list = overview?.recentHistory || [];
    if (historyFilter === 'ALL') return list;
    return list.filter((r) => r.signal === historyFilter);
  }, [overview, historyFilter]);

  const activeSnap =
    (selectedDetail && selectedDetail.symbol === selectedSymbol ? selectedDetail : null) ||
    overview?.pairs.find((p) => p.symbol === selectedSymbol)?.snapshot ||
    null;

  const limiter = overview?.apiHealth?.limiter;
  const cacheHit = overview?.apiHealth?.summary?.cacheHitRatioPct ?? overview?.apiHealth?.cache?.hitRatioPct ?? 0;
  const perf = overview?.performance;

  return (
    <main className="max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-10 space-y-8">
      {/* Header & Workspace Controls */}
      <section className="flex flex-col lg:flex-row lg:items-end justify-between gap-5 border-b border-[var(--border-hairline)] pb-6">
        <div className="space-y-2 max-w-2xl">
          <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-muted)]">
            <span>Zaid Prediction Tool v2.0</span>
            <span aria-hidden="true">·</span>
            <span>Hybrid Twelve Data + Yahoo Finance</span>
            <span aria-hidden="true">·</span>
            <span>{overview?.scheduler?.enabled ? 'Auto-Broadcast Active' : 'Broadcast Paused'}</span>
          </div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-[var(--ink-primary)] text-balance">
            OTC Major Forex Signals &amp; Cross-Source Telemetry
          </h1>
          <p className="text-sm text-[var(--ink-secondary)]">
            Fuses live candles under a strict 7 requests/minute Twelve Data cap with Yahoo Finance fallback,
            persistent SQLite audit logs, and chronological tree-ensemble scoring.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <div className="inline-flex items-center p-1 rounded-lg bg-[var(--bg-well)] border border-[var(--border-hairline)]">
            {(['1m', '5m'] as const).map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => {
                  setActiveInterval(tf);
                  setSelectedDetail(null);
                }}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                  activeInterval === tf
                    ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-sm'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                {tf.toUpperCase()}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={handleScanAll}
            disabled={scanning}
            className="h-9 px-4 rounded-lg text-xs swiss-btn-primary inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            {scanning ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Activity className="w-3.5 h-3.5" aria-hidden="true" />}
            Scan 8 Pairs
          </button>
          <button
            type="button"
            onClick={handleRetrain}
            disabled={retraining}
            className="h-9 px-3.5 rounded-lg text-xs swiss-btn-secondary inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            {retraining ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />}
            Retrain Model
          </button>
          <button
            type="button"
            onClick={() => setShowSettingsDrawer((v) => !v)}
            className="h-9 px-3.5 rounded-lg text-xs swiss-btn-secondary inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <SettingsIcon className="w-3.5 h-3.5" aria-hidden="true" />
            Broadcast Target
          </button>
        </div>
      </section>

      {/* Educational / OTC Disclaimer */}
      <div className="flex items-start gap-2.5 px-4 py-3 rounded-lg bg-[var(--bg-well)] border border-[var(--border-hairline)] text-xs text-[var(--ink-secondary)]">
        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#B45309] dark:text-[#FBBF24]" aria-hidden="true" />
        <p>
          <strong className="font-semibold text-[var(--ink-primary)]">Educational, Research &amp; Demo Testing Only.</strong>{' '}
          Real-market Twelve Data and Yahoo Finance interbank feeds do not match proprietary broker OTC charts. Never treat signals as financial advice.
        </p>
      </div>

      {error && (
        <div className="px-4 py-3 rounded-lg bg-[var(--danger-bg)] border border-[var(--danger-border)] text-xs text-[var(--danger-text)]">
          {error}
        </div>
      )}

      {actionMsg && (
        <div className="px-4 py-3 rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-primary)]/30 text-xs text-[var(--accent-text)]">
          {actionMsg}
        </div>
      )}

      {showSettingsDrawer && (
        <section>
          <SignalsBroadcastSettings />
        </section>
      )}

      {/* 4-Column Quantitative KPI Strip */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="swiss-surface rounded-xl p-5 space-y-1.5">
          <p className="text-xs text-[var(--ink-muted)]">Twelve Data Quota</p>
          <p className="font-mono text-2xl font-bold tabular-nums text-[var(--ink-primary)]">
            {limiter ? `${limiter.usedThisMinute} / ${limiter.limitPerMinute}` : '—'}
          </p>
          <p className="text-xs text-[var(--ink-secondary)] font-mono tabular-nums">
            Daily: {overview?.apiHealth?.summary?.tdUsedTodayDb ?? limiter?.dailyUsed ?? 0} ·{' '}
            {overview?.apiHealth?.fallbackActive ? 'YF Fallback' : 'Live Hybrid'}
          </p>
        </div>

        <div className="swiss-surface rounded-xl p-5 space-y-1.5">
          <p className="text-xs text-[var(--ink-muted)]">Cache Hit Ratio</p>
          <p className="font-mono text-2xl font-bold tabular-nums text-[var(--ink-primary)]">
            {cacheHit.toFixed(1)}%
          </p>
          <p className="text-xs text-[var(--ink-secondary)] font-mono tabular-nums">
            {overview?.apiHealth?.summary?.totalRequestsToday ?? 0} reqs today · {overview?.storage?.tables?.candles_matched ?? 0} matched
          </p>
        </div>

        <div className="swiss-surface rounded-xl p-5 space-y-1.5">
          <p className="text-xs text-[var(--ink-muted)]">Win Rate (Settled)</p>
          <p className="font-mono text-2xl font-bold tabular-nums text-[var(--ink-primary)]">
            {perf ? `${perf.winRatePct.toFixed(1)}%` : '0.0%'}
          </p>
          <p className="text-xs text-[var(--ink-secondary)] font-mono tabular-nums">
            {perf ? `${perf.wins}W / ${perf.losses}L · ${perf.pendingTrades} pending` : '0W / 0L'}
          </p>
        </div>

        <div className="swiss-surface rounded-xl p-5 space-y-1.5">
          <p className="text-xs text-[var(--ink-muted)]">Simulated Net Units</p>
          <p
            className={`font-mono text-2xl font-bold tabular-nums ${
              (perf?.netUnits ?? 0) > 0
                ? 'text-[#15803D] dark:text-[#4ADE80]'
                : (perf?.netUnits ?? 0) < 0
                  ? 'text-[#B91C1C] dark:text-[#F87171]'
                  : 'text-[var(--ink-primary)]'
            }`}
          >
            {perf ? `${perf.netUnits > 0 ? '+' : ''}${perf.netUnits.toFixed(2)}` : '0.00'}
          </p>
          <p className="text-xs text-[var(--ink-secondary)] font-mono tabular-nums">
            Payout {perf?.payoutPct ?? 85}% · Max DD {(perf?.maxDrawdown ?? 0).toFixed(2)}u
          </p>
        </div>
      </section>

      {/* Main Split: Live Signal Spotlight + Dual-Source Chart */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        <div className="lg:col-span-4 swiss-surface rounded-xl p-6 flex flex-col justify-between gap-6">
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-[var(--ink-muted)] font-mono">{selectedSymbol} OTC · {activeInterval.toUpperCase()}</span>
              <button
                type="button"
                onClick={() => loadPair(selectedSymbol, activeInterval, true)}
                disabled={pairLoading}
                className="text-xs text-[var(--accent-text)] hover:underline inline-flex items-center gap-1 cursor-pointer"
              >
                {pairLoading ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : <RefreshCw className="w-3 h-3" aria-hidden="true" />}
                Analyze
              </button>
            </div>

            {activeSnap ? (
              <>
                <div className="space-y-1">
                  <div className="font-display text-3xl font-bold tracking-tight">
                    <SignalBadgeText signal={activeSnap.signal} />
                  </div>
                  <p className="text-xs text-[var(--ink-secondary)]">
                    {activeSnap.driverSummary} · {activeSnap.modelVersion}
                  </p>
                </div>

                {/* Confidence Gauge */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs font-mono tabular-nums">
                    <span className="text-[var(--ink-secondary)]">Confidence</span>
                    <span className="font-semibold text-[var(--ink-primary)]">
                      {activeSnap.confidencePct.toFixed(1)}% (min {activeSnap.thresholdPct}%)
                    </span>
                  </div>
                  <div className="h-2.5 w-full rounded-full bg-[var(--bg-well)] overflow-hidden">
                    <div
                      className={`h-full transition-all duration-300 ${
                        activeSnap.signal === 'CALL'
                          ? 'bg-[#16A34A]'
                          : activeSnap.signal === 'PUT'
                            ? 'bg-[#DC2626]'
                            : 'bg-[#D97706]'
                      }`}
                      style={{ width: `${Math.min(100, Math.max(8, activeSnap.confidencePct))}%` }}
                    />
                  </div>
                </div>

                <dl className="grid grid-cols-2 gap-x-4 gap-y-3 pt-2 border-t border-[var(--border-hairline)] text-xs">
                  <div>
                    <dt className="text-[var(--ink-muted)]">Consensus Entry</dt>
                    <dd className="font-mono font-semibold text-sm tabular-nums text-[var(--ink-primary)]">
                      {formatNum(activeSnap.entryPrice, activeSnap.decimals)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[var(--ink-muted)]">TD / YF Match</dt>
                    <dd className="font-mono font-semibold text-sm tabular-nums text-[var(--ink-primary)]">
                      {activeSnap.agreementScore !== null ? `${activeSnap.agreementScore}%` : 'YF Only'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[var(--ink-muted)]">Source Delta</dt>
                    <dd className="font-mono tabular-nums text-[var(--ink-primary)]">
                      {activeSnap.priceDiffPct !== null ? `${activeSnap.priceDiffPct.toFixed(4)}%` : 'N/A'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[var(--ink-muted)]">Active Feed</dt>
                    <dd className="font-mono text-[var(--ink-primary)]">{activeSnap.sourceMode}</dd>
                  </div>
                </dl>
              </>
            ) : (
              <div className="py-10 text-center space-y-3">
                <p className="text-sm text-[var(--ink-secondary)]">No live analysis loaded for {selectedSymbol} OTC yet.</p>
                <button
                  type="button"
                  onClick={() => loadPair(selectedSymbol, activeInterval, true)}
                  disabled={pairLoading}
                  className="h-9 px-4 rounded-lg text-xs swiss-btn-primary inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {pairLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Activity className="w-3.5 h-3.5" aria-hidden="true" />}
                  Run First Analysis
                </button>
              </div>
            )}
          </div>

          <div className="border-t border-[var(--border-hairline)] pt-3 text-[11px] text-[var(--ink-muted)] flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1">
              <Database className="w-3 h-3" aria-hidden="true" />
              SQLite: {overview ? `${overview.storage.tables.candles_twelvedata} TD · ${overview.storage.tables.candles_yfinance} YF` : '—'}
            </span>
            <span className="font-mono tabular-nums">
              {overview?.model?.loaded ? `Acc ${overview.model.metrics?.testAccuracyPct ?? 0}%` : 'Quant Baseline'}
            </span>
          </div>
        </div>

        <div className="lg:col-span-8 swiss-surface rounded-xl p-6 flex flex-col justify-between gap-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
                Dual-Source Comparison Chart
              </h2>
              <p className="text-xs text-[var(--ink-secondary)] mt-0.5">
                Overlaid Twelve Data vs. Yahoo Finance close prices with consensus line and exact spread delta.
              </p>
            </div>
            <span className="text-xs text-[var(--ink-muted)] font-mono tabular-nums">
              {activeSnap ? `${activeSnap.candleCount} candles` : '0 candles'}
            </span>
          </div>

          <DualSourceChart
            points={activeSnap?.chart || []}
            decimals={activeSnap?.decimals ?? 5}
          />

          {activeSnap?.indicators && (
            <div className="grid grid-cols-3 sm:grid-cols-6 gap-3 pt-4 border-t border-[var(--border-hairline)] text-xs">
              <div>
                <p className="text-[var(--ink-muted)]">EMA 9 / 21</p>
                <p className="font-mono tabular-nums text-[var(--ink-primary)] mt-0.5">
                  {activeSnap.indicators.ema9 !== null && activeSnap.indicators.ema21 !== null
                    ? activeSnap.indicators.ema9 > activeSnap.indicators.ema21 ? 'Bull' : 'Bear'
                    : '—'}
                </p>
              </div>
              <div>
                <p className="text-[var(--ink-muted)]">RSI (14)</p>
                <p className="font-mono tabular-nums text-[var(--ink-primary)] mt-0.5">
                  {activeSnap.indicators.rsi14 !== null ? activeSnap.indicators.rsi14.toFixed(1) : '—'}
                </p>
              </div>
              <div>
                <p className="text-[var(--ink-muted)]">MACD Hist</p>
                <p className="font-mono tabular-nums text-[var(--ink-primary)] mt-0.5">
                  {activeSnap.indicators.macdHist !== null ? activeSnap.indicators.macdHist.toExponential(1) : '—'}
                </p>
              </div>
              <div>
                <p className="text-[var(--ink-muted)]">BB Pos</p>
                <p className="font-mono tabular-nums text-[var(--ink-primary)] mt-0.5">
                  {(activeSnap.indicators.bbPos * 100).toFixed(0)}%
                </p>
              </div>
              <div>
                <p className="text-[var(--ink-muted)]">Stoch K/D</p>
                <p className="font-mono tabular-nums text-[var(--ink-primary)] mt-0.5">
                  {activeSnap.indicators.stochK !== null ? `${activeSnap.indicators.stochK.toFixed(0)}/${(activeSnap.indicators.stochD ?? 50).toFixed(0)}` : '—'}
                </p>
              </div>
              <div>
                <p className="text-[var(--ink-muted)]">Source Δ</p>
                <p className="font-mono tabular-nums text-[var(--ink-primary)] mt-0.5">
                  {activeSnap.indicators.sourceDeltaPct.toFixed(4)}%
                </p>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* 8-Pair Watchlist Matrix */}
      <section className="swiss-surface rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[var(--border-hairline)] flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
              Major Forex OTC Watchlist (8 Pairs)
            </h2>
            <p className="text-xs text-[var(--ink-secondary)] mt-0.5">
              Click any pair to inspect live hybrid pricing, indicators, and dual-source reconciliation. WhatsApp shortcut: <code className="font-mono">.sig</code>
            </p>
          </div>
          <span className="text-xs text-[var(--ink-muted)] inline-flex items-center gap-1">
            <Sliders className="w-3.5 h-3.5" aria-hidden="true" />
            Threshold ≥ {Math.round((overview?.settings?.confidenceThreshold ?? 0.62) * 100)}%
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-[var(--border-hairline)] text-left text-xs text-[var(--ink-muted)] font-medium">
                <th className="py-3 px-6">Pair</th>
                <th className="py-3 px-4">Signal</th>
                <th className="py-3 px-4 text-right">Confidence</th>
                <th className="py-3 px-4 text-right">Consensus Entry</th>
                <th className="py-3 px-4 text-right">TD / YF Match</th>
                <th className="py-3 px-6 text-right">Action</th>
              </tr>
            </thead>
            <tbody>
              {(overview?.pairs || []).map((p) => {
                const isActive = p.symbol === selectedSymbol;
                const snap = p.snapshot;
                return (
                  <tr
                    key={p.symbol}
                    onClick={() => loadPair(p.symbol, activeInterval)}
                    className={`border-b last:border-b-0 border-[var(--border-hairline)] transition-colors cursor-pointer ${
                      isActive ? 'bg-[var(--accent-soft)]/50' : 'hover:bg-[var(--bg-well)]/70'
                    }`}
                  >
                    <td className="py-3 px-6">
                      <p className="font-medium text-[var(--ink-primary)] whitespace-nowrap">{p.otcLabel}</p>
                      <p className="text-xs text-[var(--ink-muted)] font-mono">{p.yfSymbol}</p>
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap text-xs">
                      {snap ? <SignalBadgeText signal={snap.signal} /> : <span className="text-[var(--ink-muted)]">Not scanned</span>}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-[var(--ink-primary)]">
                      {snap ? `${snap.confidencePct.toFixed(1)}%` : '—'}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-[var(--ink-primary)]">
                      {snap ? formatNum(snap.entryPrice, p.decimals) : '—'}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-[var(--ink-secondary)]">
                      {snap ? (snap.agreementScore !== null ? `${snap.agreementScore}%` : 'YF fallback') : '—'}
                    </td>
                    <td className="py-3 px-6 text-right">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          loadPair(p.symbol, activeInterval, true);
                        }}
                        className="text-xs font-medium text-[var(--accent-text)] hover:underline whitespace-nowrap cursor-pointer"
                      >
                        Analyze
                      </button>
                    </td>
                  </tr>
                );
              })}
              {loading && (!overview || overview.pairs.length === 0) && (
                <tr>
                  <td colSpan={6} className="py-8 px-6 text-center text-sm text-[var(--ink-muted)]">
                    Loading watchlist telemetry...
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Prediction History Log & CSV Exports */}
      <section className="swiss-surface rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[var(--border-hairline)] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-semibold text-[var(--ink-primary)]">
              Prediction History &amp; Audit Log
            </h2>
            <p className="text-xs text-[var(--ink-secondary)] mt-0.5">
              Every prediction is logged in SQLite and auto-settled against subsequent closed candles.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center p-1 rounded-lg bg-[var(--bg-well)] border border-[var(--border-hairline)]">
              {(['ALL', 'CALL', 'PUT', 'HOLD'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setHistoryFilter(f)}
                  className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors cursor-pointer ${
                    historyFilter === f
                      ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-sm'
                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                  }`}
                >
                  {f}
                </button>
              ))}
            </div>
            <a
              href="/api/signals/export?type=predictions"
              className="h-8 px-3 rounded-lg text-xs swiss-btn-secondary inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Predictions CSV
            </a>
            <a
              href={`/api/signals/export?type=candles&symbol=${encodeURIComponent(selectedSymbol)}&interval=${activeInterval}`}
              className="h-8 px-3 rounded-lg text-xs swiss-btn-secondary inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Matched CSV
            </a>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-[var(--border-hairline)] text-left text-[var(--ink-muted)] font-medium">
                <th className="py-2.5 px-6">Time (UTC)</th>
                <th className="py-2.5 px-4">Pair</th>
                <th className="py-2.5 px-4">Signal</th>
                <th className="py-2.5 px-4 text-right">Confidence</th>
                <th className="py-2.5 px-4 text-right">Entry</th>
                <th className="py-2.5 px-4 text-right">Exit</th>
                <th className="py-2.5 px-4">Outcome</th>
                <th className="py-2.5 px-6 text-right">Channel</th>
              </tr>
            </thead>
            <tbody>
              {filteredHistory.map((row) => (
                <tr key={row.id} className="border-b last:border-b-0 border-[var(--border-hairline)] hover:bg-[var(--bg-well)]/50">
                  <td className="py-2.5 px-6 font-mono tabular-nums text-[var(--ink-secondary)] whitespace-nowrap">
                    {formatTimeShort(row.created_at)}
                  </td>
                  <td className="py-2.5 px-4 font-medium text-[var(--ink-primary)] whitespace-nowrap">
                    {row.otc_label} · {row.interval}
                  </td>
                  <td className="py-2.5 px-4 whitespace-nowrap">
                    <SignalBadgeText signal={row.signal} />
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[var(--ink-primary)]">
                    {(row.confidence * 100).toFixed(1)}%
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[var(--ink-primary)]">
                    {formatNum(row.entry_price, row.symbol.includes('JPY') ? 3 : 5)}
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[var(--ink-secondary)]">
                    {row.exit_price !== null ? formatNum(row.exit_price, row.symbol.includes('JPY') ? 3 : 5) : '—'}
                  </td>
                  <td className="py-2.5 px-4 whitespace-nowrap font-medium">
                    <span
                      className={
                        row.outcome === 'WIN'
                          ? 'text-[#15803D] dark:text-[#4ADE80]'
                          : row.outcome === 'LOSS'
                            ? 'text-[#B91C1C] dark:text-[#F87171]'
                            : 'text-[var(--ink-muted)]'
                      }
                    >
                      {row.outcome}
                    </span>
                  </td>
                  <td className="py-2.5 px-6 text-right text-[var(--ink-muted)] whitespace-nowrap">
                    {row.broadcast_sent ? 'Sent' : 'Logged'}
                  </td>
                </tr>
              ))}
              {filteredHistory.length === 0 && (
                <tr>
                  <td colSpan={8} className="py-8 px-6 text-center text-sm text-[var(--ink-muted)]">
                    No predictions recorded yet. Click <strong className="font-medium text-[var(--ink-primary)]">Scan 8 Pairs</strong> to generate your first cross-source audit batch.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}
