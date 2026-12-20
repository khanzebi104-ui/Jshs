'use strict';

/**
 * Pure, look-ahead-free technical indicator and dual-source feature engineering pipeline.
 * Every feature at index `i` uses ONLY candles `[0..i]`.
 */

const FEATURE_NAMES = [
    'ema9_21_diff_pct',
    'ema21_50_diff_pct',
    'price_ema9_pct',
    'rsi14',
    'macd_line_pct',
    'macd_signal_pct',
    'macd_hist_pct',
    'bb_pos',
    'bb_width_pct',
    'stoch_k',
    'stoch_d',
    'atr14_pct',
    'body_pct',
    'upper_wick_pct',
    'lower_wick_pct',
    'ret1_pct',
    'ret3_pct',
    'ret5_pct',
    'vol10_pct',
    'source_delta_pct',
    'agreement_flag',
    // Upgraded accuracy & regime features
    'adx14',
    'di_diff',
    'ema9_slope_pct',
    'ema21_slope_pct',
    'macd_accel_pct',
    'candle_streak',
    'ret1_atr_ratio',
];

function computeEmaSeries(values, period) {
    const out = new Array(values.length).fill(NaN);
    if (values.length < period) return out;
    let sum = 0;
    for (let i = 0; i < period; i++) sum += values[i];
    let prev = sum / period;
    out[period - 1] = prev;
    const k = 2 / (period + 1);
    for (let i = period; i < values.length; i++) {
        prev = values[i] * k + prev * (1 - k);
        out[i] = prev;
    }
    return out;
}

function computeSmaSeries(values, period) {
    const out = new Array(values.length).fill(NaN);
    if (values.length < period) return out;
    let sum = 0;
    for (let i = 0; i < values.length; i++) {
        sum += values[i];
        if (i >= period) sum -= values[i - period];
        if (i >= period - 1) out[i] = sum / period;
    }
    return out;
}

function computeStdSeries(values, period) {
    const out = new Array(values.length).fill(NaN);
    const sma = computeSmaSeries(values, period);
    for (let i = period - 1; i < values.length; i++) {
        const mean = sma[i];
        let sq = 0;
        for (let j = i - period + 1; j <= i; j++) {
            const d = values[j] - mean;
            sq += d * d;
        }
        out[i] = Math.sqrt(sq / period);
    }
    return out;
}

function computeRsiSeries(closes, period = 14) {
    const out = new Array(closes.length).fill(NaN);
    if (closes.length <= period) return out;

    let gainSum = 0;
    let lossSum = 0;
    for (let i = 1; i <= period; i++) {
        const delta = closes[i] - closes[i - 1];
        if (delta >= 0) gainSum += delta;
        else lossSum += -delta;
    }
    let avgGain = gainSum / period;
    let avgLoss = lossSum / period;
    out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

    for (let i = period + 1; i < closes.length; i++) {
        const delta = closes[i] - closes[i - 1];
        const gain = delta > 0 ? delta : 0;
        const loss = delta < 0 ? -delta : 0;
        avgGain = (avgGain * (period - 1) + gain) / period;
        avgLoss = (avgLoss * (period - 1) + loss) / period;
        out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    }
    return out;
}

function computeMacd(closes, fast = 12, slow = 26, signal = 9) {
    const emaFast = computeEmaSeries(closes, fast);
    const emaSlow = computeEmaSeries(closes, slow);
    const macdLine = new Array(closes.length).fill(NaN);
    for (let i = 0; i < closes.length; i++) {
        if (Number.isFinite(emaFast[i]) && Number.isFinite(emaSlow[i])) {
            macdLine[i] = emaFast[i] - emaSlow[i];
        }
    }

    const macdSignal = new Array(closes.length).fill(NaN);
    const validStart = macdLine.findIndex((v) => Number.isFinite(v));
    if (validStart >= 0 && closes.length - validStart >= signal) {
        const sub = macdLine.slice(validStart);
        const sigSub = computeEmaSeries(sub, signal);
        for (let i = 0; i < sigSub.length; i++) {
            macdSignal[validStart + i] = sigSub[i];
        }
    }

    const macdHist = macdLine.map((v, i) =>
        Number.isFinite(v) && Number.isFinite(macdSignal[i]) ? v - macdSignal[i] : NaN
    );
    return { macdLine, macdSignal, macdHist };
}

function computeStochastic(highs, lows, closes, kPeriod = 14, dPeriod = 3) {
    const kSeries = new Array(closes.length).fill(NaN);
    for (let i = kPeriod - 1; i < closes.length; i++) {
        let hh = -Infinity;
        let ll = Infinity;
        for (let j = i - kPeriod + 1; j <= i; j++) {
            if (highs[j] > hh) hh = highs[j];
            if (lows[j] < ll) ll = lows[j];
        }
        const range = hh - ll;
        kSeries[i] = range > 0 ? ((closes[i] - ll) / range) * 100 : 50;
    }

    const dSeries = new Array(closes.length).fill(NaN);
    for (let i = kPeriod - 1 + dPeriod - 1; i < closes.length; i++) {
        let sum = 0;
        let ok = true;
        for (let j = i - dPeriod + 1; j <= i; j++) {
            if (!Number.isFinite(kSeries[j])) { ok = false; break; }
            sum += kSeries[j];
        }
        if (ok) dSeries[i] = sum / dPeriod;
    }
    return { kSeries, dSeries };
}

function computeAtrSeries(highs, lows, closes, period = 14) {
    const tr = new Array(closes.length).fill(0);
    for (let i = 1; i < closes.length; i++) {
        const hl = highs[i] - lows[i];
        const hc = Math.abs(highs[i] - closes[i - 1]);
        const lc = Math.abs(lows[i] - closes[i - 1]);
        tr[i] = Math.max(hl, hc, lc);
    }
    const atr = new Array(closes.length).fill(NaN);
    if (closes.length <= period) return atr;
    let sum = 0;
    for (let i = 1; i <= period; i++) sum += tr[i];
    let prev = sum / period;
    atr[period] = prev;
    for (let i = period + 1; i < closes.length; i++) {
        prev = (prev * (period - 1) + tr[i]) / period;
        atr[i] = prev;
    }
    return atr;
}

/**
 * Wilder's Directional Movement Index (ADX, +DI, -DI) for trend-strength & chop filtering.
 */
function computeAdxSeries(highs, lows, closes, period = 14) {
    const len = closes.length;
    const adx = new Array(len).fill(NaN);
    const plusDi = new Array(len).fill(NaN);
    const minusDi = new Array(len).fill(NaN);
    if (len <= period * 2) return { adx, plusDi, minusDi };

    const tr = new Array(len).fill(0);
    const dmPlus = new Array(len).fill(0);
    const dmMinus = new Array(len).fill(0);

    for (let i = 1; i < len; i++) {
        const upMove = highs[i] - highs[i - 1];
        const downMove = lows[i - 1] - lows[i];
        dmPlus[i] = upMove > downMove && upMove > 0 ? upMove : 0;
        dmMinus[i] = downMove > upMove && downMove > 0 ? downMove : 0;
        tr[i] = Math.max(
            highs[i] - lows[i],
            Math.abs(highs[i] - closes[i - 1]),
            Math.abs(lows[i] - closes[i - 1])
        );
    }

    let trSmooth = 0;
    let pSmooth = 0;
    let mSmooth = 0;
    for (let i = 1; i <= period; i++) {
        trSmooth += tr[i];
        pSmooth += dmPlus[i];
        mSmooth += dmMinus[i];
    }

    const dx = new Array(len).fill(NaN);
    for (let i = period; i < len; i++) {
        if (i > period) {
            trSmooth = trSmooth - trSmooth / period + tr[i];
            pSmooth = pSmooth - pSmooth / period + dmPlus[i];
            mSmooth = mSmooth - mSmooth / period + dmMinus[i];
        }
        const pdi = trSmooth > 0 ? (pSmooth / trSmooth) * 100 : 0;
        const mdi = trSmooth > 0 ? (mSmooth / trSmooth) * 100 : 0;
        plusDi[i] = pdi;
        minusDi[i] = mdi;
        const diSum = pdi + mdi;
        dx[i] = diSum > 0 ? (Math.abs(pdi - mdi) / diSum) * 100 : 0;
    }

    const adxStart = period * 2 - 1;
    let dxSum = 0;
    let validDx = 0;
    for (let i = period; i <= adxStart && i < len; i++) {
        if (Number.isFinite(dx[i])) {
            dxSum += dx[i];
            validDx++;
        }
    }
    if (validDx > 0 && adxStart < len) {
        let prevAdx = dxSum / validDx;
        adx[adxStart] = prevAdx;
        for (let i = adxStart + 1; i < len; i++) {
            const curDx = Number.isFinite(dx[i]) ? dx[i] : prevAdx;
            prevAdx = (prevAdx * (period - 1) + curDx) / period;
            adx[i] = prevAdx;
        }
    }

    return { adx, plusDi, minusDi };
}

function safeFinite(v, fallback = 0) {
    return Number.isFinite(v) ? v : fallback;
}

/**
 * Computes full indicator table and numeric feature vectors for a reconciled candle array.
 */
function computeFeatureMatrix(candles) {
    if (!Array.isArray(candles) || candles.length === 0) {
        return { rows: [], latestIndicators: null, latestVector: null, featureNames: FEATURE_NAMES };
    }

    const opens = candles.map((c) => Number(c.open ?? c.reconciled_open ?? c.close ?? c.reconciled_close));
    const highs = candles.map((c) => Number(c.high ?? c.reconciled_high ?? c.close ?? c.reconciled_close));
    const lows = candles.map((c) => Number(c.low ?? c.reconciled_low ?? c.close ?? c.reconciled_close));
    const closes = candles.map((c) => Number(c.close ?? c.reconciled_close ?? c.consensusPrice ?? c.consensus_price));

    const ema9 = computeEmaSeries(closes, 9);
    const ema21 = computeEmaSeries(closes, 21);
    const ema50 = computeEmaSeries(closes, 50);
    const rsi14 = computeRsiSeries(closes, 14);
    const { macdLine, macdSignal, macdHist } = computeMacd(closes, 12, 26, 9);
    const bbMid = computeSmaSeries(closes, 20);
    const bbStd = computeStdSeries(closes, 20);
    const { kSeries, dSeries } = computeStochastic(highs, lows, closes, 14, 3);
    const atr14 = computeAtrSeries(highs, lows, closes, 14);
    const { adx, plusDi, minusDi } = computeAdxSeries(highs, lows, closes, 14);

    const returns = closes.map((c, i) => (i > 0 && closes[i - 1] > 0 ? ((c - closes[i - 1]) / closes[i - 1]) * 100 : 0));
    const vol10 = computeStdSeries(returns, 10);

    const rows = [];
    let streak = 0;

    for (let i = 0; i < candles.length; i++) {
        const c = closes[i];
        const o = opens[i];
        const h = highs[i];
        const l = lows[i];
        if (!Number.isFinite(c) || c <= 0) continue;

        if (c > o) streak = streak > 0 ? streak + 1 : 1;
        else if (c < o) streak = streak < 0 ? streak - 1 : -1;
        else streak = 0;
        const clampedStreak = Math.max(-6, Math.min(6, streak));

        const barRange = Math.max(h - l, c * 1e-6);
        const bodyPct = ((c - o) / barRange) * 100;
        const upperWickPct = ((h - Math.max(o, c)) / barRange) * 100;
        const lowerWickPct = ((Math.min(o, c) - l) / barRange) * 100;

        const e9 = ema9[i];
        const e21 = ema21[i];
        const e50 = ema50[i];
        const mid = bbMid[i];
        const std = bbStd[i];
        const bbUpper = Number.isFinite(mid) && Number.isFinite(std) ? mid + 2 * std : NaN;
        const bbLower = Number.isFinite(mid) && Number.isFinite(std) ? mid - 2 * std : NaN;
        const bbPos = Number.isFinite(bbUpper) && bbUpper > bbLower ? (c - bbLower) / (bbUpper - bbLower) : 0.5;
        const bbWidthPct = Number.isFinite(mid) && mid > 0 && Number.isFinite(std) ? ((4 * std) / mid) * 100 : 0;

        const tdClose = candles[i].tdClose ?? candles[i].td_close ?? null;
        const yfClose = candles[i].yfClose ?? candles[i].yf_close ?? null;
        const sourceDeltaPct =
            tdClose !== null && yfClose !== null && (tdClose + yfClose) > 0
                ? ((Number(tdClose) - Number(yfClose)) / ((Number(tdClose) + Number(yfClose)) / 2)) * 100
                : 0;
        const agreementFlag = candles[i].agreementFlag ?? candles[i].agreement_flag ? 1 : 0;

        const ret1 = returns[i];
        const ret3 = i >= 3 && closes[i - 3] > 0 ? ((c - closes[i - 3]) / closes[i - 3]) * 100 : ret1;
        const ret5 = i >= 5 && closes[i - 5] > 0 ? ((c - closes[i - 5]) / closes[i - 5]) * 100 : ret3;
        const atrPct = Number.isFinite(atr14[i]) ? (atr14[i] / c) * 100 : 0;

        const ema9SlopePct =
            i >= 3 && Number.isFinite(e9) && Number.isFinite(ema9[i - 3]) && ema9[i - 3] > 0
                ? ((e9 - ema9[i - 3]) / ema9[i - 3]) * 100
                : 0;
        const ema21SlopePct =
            i >= 3 && Number.isFinite(e21) && Number.isFinite(ema21[i - 3]) && ema21[i - 3] > 0
                ? ((e21 - ema21[i - 3]) / ema21[i - 3]) * 100
                : 0;
        const macdAccelPct =
            i >= 1 && Number.isFinite(macdHist[i]) && Number.isFinite(macdHist[i - 1])
                ? ((macdHist[i] - macdHist[i - 1]) / c) * 100
                : 0;
        const diDiff = Number.isFinite(plusDi[i]) && Number.isFinite(minusDi[i]) ? plusDi[i] - minusDi[i] : 0;
        const ret1AtrRatio = atrPct > 1e-6 ? Math.max(-4, Math.min(4, ret1 / atrPct)) : 0;

        const vector = [
            safeFinite(Number.isFinite(e9) && Number.isFinite(e21) ? ((e9 - e21) / c) * 100 : 0),
            safeFinite(Number.isFinite(e21) && Number.isFinite(e50) ? ((e21 - e50) / c) * 100 : 0),
            safeFinite(Number.isFinite(e9) ? ((c - e9) / c) * 100 : 0),
            safeFinite(rsi14[i], 50),
            safeFinite(Number.isFinite(macdLine[i]) ? (macdLine[i] / c) * 100 : 0),
            safeFinite(Number.isFinite(macdSignal[i]) ? (macdSignal[i] / c) * 100 : 0),
            safeFinite(Number.isFinite(macdHist[i]) ? (macdHist[i] / c) * 100 : 0),
            safeFinite(bbPos, 0.5),
            safeFinite(bbWidthPct, 0),
            safeFinite(kSeries[i], 50),
            safeFinite(dSeries[i], 50),
            safeFinite(atrPct, 0),
            safeFinite(bodyPct, 0),
            safeFinite(upperWickPct, 0),
            safeFinite(lowerWickPct, 0),
            safeFinite(ret1, 0),
            safeFinite(ret3, 0),
            safeFinite(ret5, 0),
            safeFinite(vol10[i], 0),
            safeFinite(sourceDeltaPct, 0),
            agreementFlag,
            safeFinite(adx[i], 20),
            safeFinite(diDiff, 0),
            safeFinite(ema9SlopePct, 0),
            safeFinite(ema21SlopePct, 0),
            safeFinite(macdAccelPct, 0),
            clampedStreak,
            safeFinite(ret1AtrRatio, 0),
        ];

        rows.push({
            index: i,
            timestamp: Number(candles[i].timestamp),
            close: c,
            vector,
            ready: i >= 50 && Number.isFinite(e50) && Number.isFinite(rsi14[i]) && Number.isFinite(macdHist[i]),
            indicators: {
                ema9: Number.isFinite(e9) ? e9 : null,
                ema21: Number.isFinite(e21) ? e21 : null,
                ema50: Number.isFinite(e50) ? e50 : null,
                rsi14: Number.isFinite(rsi14[i]) ? Math.round(rsi14[i] * 100) / 100 : null,
                macdLine: Number.isFinite(macdLine[i]) ? macdLine[i] : null,
                macdSignal: Number.isFinite(macdSignal[i]) ? macdSignal[i] : null,
                macdHist: Number.isFinite(macdHist[i]) ? macdHist[i] : null,
                macdAccel: Number.isFinite(macdAccelPct) ? macdAccelPct : null,
                bbUpper: Number.isFinite(bbUpper) ? bbUpper : null,
                bbMid: Number.isFinite(mid) ? mid : null,
                bbLower: Number.isFinite(bbLower) ? bbLower : null,
                bbPos: Math.round(safeFinite(bbPos, 0.5) * 1000) / 1000,
                stochK: Number.isFinite(kSeries[i]) ? Math.round(kSeries[i] * 100) / 100 : null,
                stochD: Number.isFinite(dSeries[i]) ? Math.round(dSeries[i] * 100) / 100 : null,
                atr14: Number.isFinite(atr14[i]) ? atr14[i] : null,
                adx14: Number.isFinite(adx[i]) ? Math.round(adx[i] * 100) / 100 : null,
                plusDi: Number.isFinite(plusDi[i]) ? Math.round(plusDi[i] * 100) / 100 : null,
                minusDi: Number.isFinite(minusDi[i]) ? Math.round(minusDi[i] * 100) / 100 : null,
                ema9SlopePct: Math.round(safeFinite(ema9SlopePct, 0) * 10000) / 10000,
                ema21SlopePct: Math.round(safeFinite(ema21SlopePct, 0) * 10000) / 10000,
                candleStreak: clampedStreak,
                sourceDeltaPct: Math.round(safeFinite(sourceDeltaPct, 0) * 10000) / 10000,
                agreementFlag: Boolean(agreementFlag),
            },
        });
    }

    return {
        rows,
        latestIndicators: rows.length > 0 ? rows[rows.length - 1].indicators : null,
        latestVector: rows.length > 0 ? rows[rows.length - 1].vector : null,
        featureNames: FEATURE_NAMES,
    };
}

/**
 * Builds chronologically ordered (features, label) pairs with strict zero look-ahead bias.
 * Optionally filters flat/micro-noise moves below `minMovePct` so the ensemble learns meaningful moves.
 */
function buildTrainingDataset(candles, horizon = 1, options = {}) {
    const { rows } = computeFeatureMatrix(candles);
    const minMovePct = Math.max(0, Number(options.minMovePct || 0));
    const samples = [];
    for (let i = 0; i < rows.length - horizon; i++) {
        const cur = rows[i];
        if (!cur.ready) continue;
        const future = rows[i + horizon];
        if (!future || future.timestamp <= cur.timestamp) continue;
        if (future.close === cur.close) continue;
        if (minMovePct > 0 && cur.close > 0) {
            const absMovePct = (Math.abs(future.close - cur.close) / cur.close) * 100;
            if (absMovePct < minMovePct) continue;
        }
        samples.push({
            timestamp: cur.timestamp,
            vector: cur.vector,
            label: future.close > cur.close ? 1 : 0,
            entryClose: cur.close,
            exitClose: future.close,
        });
    }
    return samples;
}

module.exports = {
    FEATURE_NAMES,
    computeEmaSeries,
    computeSmaSeries,
    computeRsiSeries,
    computeMacd,
    computeStochastic,
    computeAtrSeries,
    computeAdxSeries,
    computeFeatureMatrix,
    buildTrainingDataset,
};
