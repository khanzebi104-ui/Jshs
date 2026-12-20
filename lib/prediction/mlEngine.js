'use strict';

const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('../storagePaths');
const { clampNumber } = require('./config');
const { FEATURE_NAMES, buildTrainingDataset } = require('./features');

const MODEL_DIR = path.join(DATA_DIR, 'models');
const MODEL_FILE = path.join(MODEL_DIR, 'zaid_ensemble.json');

let cachedModel = null;

function ensureModelDir() {
    try {
        if (!fs.existsSync(MODEL_DIR)) {
            fs.mkdirSync(MODEL_DIR, { recursive: true });
        }
    } catch (_) {}
}

function sigmoid(x) {
    const clamped = Math.max(-18, Math.min(18, x));
    return 1 / (1 + Math.exp(-clamped));
}

function createSeededRng(seed = 20261219) {
    let s = seed >>> 0;
    return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 4294967296;
    };
}

function meanTarget(samples, targetResiduals, indices) {
    if (!indices.length) return 0;
    let sum = 0;
    for (let i = 0; i < indices.length; i++) {
        const idx = indices[i];
        sum += targetResiduals ? targetResiduals[idx] : samples[idx].label;
    }
    return sum / indices.length;
}

/**
 * Fits a regularized decision tree (depth 1 or depth 2) over a subset of features.
 * Depth-2 trees capture indicator interactions (e.g., RSI zone + ADX trend strength).
 */
function fitTree(samples, indices, featureIndices, targetResiduals = null, depth = 0, maxDepth = 2, minLeaf = 8) {
    const n = indices.length;
    const nodeMean = meanTarget(samples, targetResiduals, indices);
    if (depth >= maxDepth || n < minLeaf * 2) {
        return { leaf: true, value: nodeMean };
    }

    let best = null;
    const quantiles = [0.18, 0.34, 0.5, 0.66, 0.82];

    for (const fIdx of featureIndices) {
        const vals = indices.map((i) => samples[i].vector[fIdx]).sort((a, b) => a - b);
        const thresholds = Array.from(
            new Set(quantiles.map((q) => vals[Math.min(vals.length - 1, Math.floor(q * vals.length))]))
        );

        for (const thr of thresholds) {
            let lCount = 0;
            let lSum = 0;
            let rCount = 0;
            let rSum = 0;

            for (let k = 0; k < n; k++) {
                const idx = indices[k];
                const y = targetResiduals ? targetResiduals[idx] : samples[idx].label;
                if (samples[idx].vector[fIdx] <= thr) {
                    lCount++;
                    lSum += y;
                } else {
                    rCount++;
                    rSum += y;
                }
            }

            if (lCount < minLeaf || rCount < minLeaf) continue;
            const lMean = lSum / lCount;
            const rMean = rSum / rCount;

            let error = 0;
            for (let k = 0; k < n; k++) {
                const idx = indices[k];
                const y = targetResiduals ? targetResiduals[idx] : samples[idx].label;
                const pred = samples[idx].vector[fIdx] <= thr ? lMean : rMean;
                const diff = y - pred;
                error += diff * diff;
            }

            if (!best || error < best.error) {
                best = { featureIdx: fIdx, threshold: thr, error, lMean, rMean };
            }
        }
    }

    if (!best) {
        return { leaf: true, value: nodeMean };
    }

    const leftIndices = [];
    const rightIndices = [];
    for (let k = 0; k < n; k++) {
        const idx = indices[k];
        if (samples[idx].vector[best.featureIdx] <= best.threshold) leftIndices.push(idx);
        else rightIndices.push(idx);
    }

    return {
        leaf: false,
        featureIdx: best.featureIdx,
        threshold: best.threshold,
        left: fitTree(samples, leftIndices, featureIndices, targetResiduals, depth + 1, maxDepth, minLeaf),
        right: fitTree(samples, rightIndices, featureIndices, targetResiduals, depth + 1, maxDepth, minLeaf),
    };
}

function predictTree(node, vector) {
    if (!node) return 0;
    if (node.leaf) return node.value;
    // Support legacy depth-1 stump shape if an older saved model is loaded
    if (node.leftValue !== undefined && node.rightValue !== undefined) {
        return vector[node.featureIdx] <= node.threshold ? node.leftValue : node.rightValue;
    }
    return vector[node.featureIdx] <= node.threshold
        ? predictTree(node.left, vector)
        : predictTree(node.right, vector);
}

function computeScaler(samples) {
    const dim = FEATURE_NAMES.length;
    const means = new Array(dim).fill(0);
    const stds = new Array(dim).fill(1);
    if (samples.length === 0) return { means, stds };

    for (const s of samples) {
        for (let d = 0; d < dim; d++) means[d] += s.vector[d] || 0;
    }
    for (let d = 0; d < dim; d++) means[d] /= samples.length;

    const varAcc = new Array(dim).fill(0);
    for (const s of samples) {
        for (let d = 0; d < dim; d++) {
            const diff = (s.vector[d] || 0) - means[d];
            varAcc[d] += diff * diff;
        }
    }
    for (let d = 0; d < dim; d++) {
        stds[d] = Math.sqrt(varAcc[d] / samples.length) || 1;
    }
    return { means, stds };
}

function scaleVector(vector, scaler) {
    const dim = scaler.means.length;
    const out = new Array(dim);
    for (let i = 0; i < dim; i++) {
        const s = scaler.stds[i] || 1;
        const v = Number.isFinite(vector[i]) ? vector[i] : scaler.means[i] || 0;
        out[i] = Math.max(-5, Math.min(5, (v - (scaler.means[i] || 0)) / s));
    }
    return out;
}

function predictProbabilityFromModel(model, rawVector) {
    const scaled = scaleVector(rawVector, model.scaler);

    let rfSum = 0;
    for (const tree of model.rfTrees) {
        rfSum += predictTree(tree, scaled);
    }
    const rfProb = model.rfTrees.length > 0 ? clampNumber(rfSum / model.rfTrees.length, 0.05, 0.95) : 0.5;

    let logit = model.gbInitLogit || 0;
    const lr = model.gbLearningRate || 0.12;
    for (const tree of model.gbTrees) {
        logit += lr * predictTree(tree, scaled);
    }
    const gbProb = clampNumber(sigmoid(logit), 0.05, 0.95);

    return clampNumber(rfProb * 0.48 + gbProb * 0.52, 0.05, 0.95);
}

/**
 * Evaluates multi-factor trend, momentum, and regime confluence to suppress weak/whipsaw calls.
 * Returns score (-1..+1), bullish/bearish votes, and chop penalty flag.
 */
function evaluateConfluence(indicators) {
    if (!indicators) {
        return { score: 0, bullVotes: 0, bearVotes: 0, choppy: true, summary: 'No indicators' };
    }

    let bullVotes = 0;
    let bearVotes = 0;
    const tags = [];

    if (indicators.ema9 !== null && indicators.ema21 !== null) {
        if (indicators.ema9 > indicators.ema21) {
            bullVotes++;
            if (indicators.ema9SlopePct > 0) bullVotes += 0.5;
            tags.push('EMA9>21');
        } else if (indicators.ema9 < indicators.ema21) {
            bearVotes++;
            if (indicators.ema9SlopePct < 0) bearVotes += 0.5;
            tags.push('EMA9<21');
        }
    }

    if (indicators.ema21 !== null && indicators.ema50 !== null) {
        if (indicators.ema21 > indicators.ema50) bullVotes += 0.75;
        else if (indicators.ema21 < indicators.ema50) bearVotes += 0.75;
    }

    if (indicators.macdHist !== null) {
        if (indicators.macdHist > 0) {
            bullVotes += indicators.macdAccel !== null && indicators.macdAccel > 0 ? 1 : 0.5;
            tags.push('MACD+');
        } else if (indicators.macdHist < 0) {
            bearVotes += indicators.macdAccel !== null && indicators.macdAccel < 0 ? 1 : 0.5;
            tags.push('MACD-');
        }
    }

    if (indicators.rsi14 !== null) {
        if (indicators.rsi14 <= 30) {
            bullVotes += 1.1;
            tags.push(`RSI ${indicators.rsi14.toFixed(0)}`);
        } else if (indicators.rsi14 >= 70) {
            bearVotes += 1.1;
            tags.push(`RSI ${indicators.rsi14.toFixed(0)}`);
        } else if (indicators.rsi14 >= 54 && indicators.rsi14 < 68) {
            bullVotes += 0.5;
        } else if (indicators.rsi14 <= 46 && indicators.rsi14 > 32) {
            bearVotes += 0.5;
        }
    }

    if (indicators.plusDi !== null && indicators.minusDi !== null) {
        if (indicators.plusDi > indicators.minusDi + 3) bullVotes += 0.75;
        else if (indicators.minusDi > indicators.plusDi + 3) bearVotes += 0.75;
    }

    if (indicators.stochK !== null && indicators.stochD !== null) {
        if (indicators.stochK < 25 && indicators.stochK > indicators.stochD) bullVotes += 0.6;
        else if (indicators.stochK > 75 && indicators.stochK < indicators.stochD) bearVotes += 0.6;
    }

    const adx = Number(indicators.adx14);
    const choppy = Number.isFinite(adx) && adx < 14;
    if (choppy) {
        tags.push(`ADX ${adx.toFixed(0)} chop`);
    } else if (Number.isFinite(adx) && adx >= 22) {
        tags.push(`ADX ${adx.toFixed(0)}`);
    }

    // Penalize stretched exhaustion bars chasing after 5+ consecutive same-color candles
    const streak = Number(indicators.candleStreak || 0);
    if (streak >= 5) bearVotes += 0.5;
    else if (streak <= -5) bullVotes += 0.5;

    const total = bullVotes + bearVotes;
    const score = total > 0 ? (bullVotes - bearVotes) / Math.max(3.5, total) : 0;

    return {
        score: Math.max(-1, Math.min(1, score)),
        bullVotes: Math.round(bullVotes * 100) / 100,
        bearVotes: Math.round(bearVotes * 100) / 100,
        choppy,
        summary: tags.slice(0, 3).join(' · ') || 'Neutral confluence',
    };
}

/**
 * Payout-aware backtester evaluating chronological out-of-sample predictions.
 */
function runBacktest(testSamples, probabilities, threshold = 0.66, payoutPct = 85) {
    const payout = clampNumber(Number(payoutPct) || 85, 50, 99) / 100;
    const list = Array.isArray(probabilities) ? probabilities : [];
    let wins = 0;
    let losses = 0;
    let holds = 0;
    let equity = 0;
    let peak = 0;
    let maxDrawdown = 0;

    for (let i = 0; i < testSamples.length; i++) {
        const pUp = typeof list[i] === 'number'
            ? list[i]
            : (testSamples && typeof testSamples === 'object' && probabilities?.rfTrees)
                ? predictProbabilityFromModel(probabilities, testSamples[i].vector)
                : 0.5;
        const actual = testSamples[i].label;
        let signal = 'HOLD';
        if (pUp >= threshold) signal = 'CALL';
        else if (1 - pUp >= threshold) signal = 'PUT';

        if (signal === 'HOLD') {
            holds++;
            continue;
        }
        const won = (signal === 'CALL' && actual === 1) || (signal === 'PUT' && actual === 0);
        if (won) {
            wins++;
            equity += payout;
        } else {
            losses++;
            equity -= 1;
        }
        if (equity > peak) peak = equity;
        const dd = peak - equity;
        if (dd > maxDrawdown) maxDrawdown = dd;
    }

    const totalTrades = wins + losses;
    return {
        totalSamples: testSamples.length,
        totalTrades,
        holds,
        wins,
        losses,
        winRatePct: totalTrades > 0 ? Math.round((wins / totalTrades) * 1000) / 10 : 0,
        payoutPct: Math.round(payout * 100),
        netUnits: Math.round(equity * 100) / 100,
        maxDrawdown: Math.round(maxDrawdown * 100) / 100,
    };
}

/**
 * Trains the depth-2 RandomForest + Gradient-Boosted tree ensemble using a strict chronological 75/25 split.
 * Filters flat micro-noise bars so trees learn actionable directional structure.
 */
function trainEnsembleFromCandlesByPair(candlesByPair, options = {}) {
    const horizon = Number(options.horizon) || 1;
    const threshold = clampNumber(Number(options.confidenceThreshold ?? 0.66), 0.52, 0.92);
    const payoutPct = clampNumber(Number(options.payoutPct ?? 85), 50, 99);
    const rfTreeCount = Number(options.rfTreeCount || options.rfTrees) || 32;
    const gbTreeCount = Number(options.gbTreeCount || options.gbTrees) || 24;
    const learningRate = 0.12;
    const minMovePct = Number(options.minMovePct ?? 0.002);

    let allSamples = [];
    for (const candles of Object.values(candlesByPair)) {
        if (!Array.isArray(candles) || candles.length < 60) continue;
        allSamples.push(...buildTrainingDataset(candles, horizon, { minMovePct }));
    }

    // If noise filter pruned too aggressively on low-volatility feeds, gracefully fall back to unfiltered moves
    if (allSamples.length < 100) {
        allSamples = [];
        for (const candles of Object.values(candlesByPair)) {
            if (!Array.isArray(candles) || candles.length < 60) continue;
            allSamples.push(...buildTrainingDataset(candles, horizon, { minMovePct: 0 }));
        }
    }

    allSamples.sort((a, b) => a.timestamp - b.timestamp);

    if (allSamples.length < 80) {
        return {
            trained: false,
            reason: `Need at least 80 aligned training samples (currently ${allSamples.length}).`,
            sampleCount: allSamples.length,
        };
    }

    const splitIdx = Math.floor(allSamples.length * 0.75);
    const trainRaw = allSamples.slice(0, splitIdx);
    const testRaw = allSamples.slice(splitIdx);

    const scaler = computeScaler(trainRaw);
    const trainScaled = trainRaw.map((s) => ({ ...s, vector: scaleVector(s.vector, scaler) }));
    const testScaled = testRaw.map((s) => ({ ...s, vector: scaleVector(s.vector, scaler) }));

    const rng = createSeededRng();
    const dim = FEATURE_NAMES.length;
    const featureSampleSize = Math.max(5, Math.floor(Math.sqrt(dim)) + 2);
    const minLeaf = Math.max(6, Math.floor(trainScaled.length * 0.04));

    // 1. Bagged depth-2 RandomForest trees
    const rfTrees = [];
    for (let t = 0; t < rfTreeCount; t++) {
        const bagIndices = new Array(trainScaled.length);
        for (let i = 0; i < trainScaled.length; i++) {
            bagIndices[i] = Math.floor(rng() * trainScaled.length);
        }
        const fIndices = [];
        while (fIndices.length < featureSampleSize) {
            const idx = Math.floor(rng() * dim);
            if (!fIndices.includes(idx)) fIndices.push(idx);
        }
        const tree = fitTree(trainScaled, bagIndices, fIndices, null, 0, 2, minLeaf);
        if (tree) rfTrees.push(tree);
    }

    // 2. Gradient-Boosted depth-2 log-odds trees
    const posRate = trainScaled.reduce((acc, s) => acc + s.label, 0) / trainScaled.length;
    const safeRate = clampNumber(posRate, 0.05, 0.95);
    const initLogit = Math.log(safeRate / (1 - safeRate));
    const currentLogits = new Array(trainScaled.length).fill(initLogit);
    const fullTrainIndices = Array.from({ length: trainScaled.length }, (_, i) => i);
    const gbTrees = [];

    for (let m = 0; m < gbTreeCount; m++) {
        const residuals = new Array(trainScaled.length);
        for (let i = 0; i < trainScaled.length; i++) {
            residuals[i] = trainScaled[i].label - sigmoid(currentLogits[i]);
        }
        const fSub = [];
        const targetSub = Math.min(10, dim);
        while (fSub.length < targetSub) {
            const idx = Math.floor(rng() * dim);
            if (!fSub.includes(idx)) fSub.push(idx);
        }
        const tree = fitTree(trainScaled, fullTrainIndices, fSub, residuals, 0, 2, minLeaf);
        if (!tree) break;
        gbTrees.push(tree);
        for (let i = 0; i < trainScaled.length; i++) {
            currentLogits[i] += learningRate * predictTree(tree, trainScaled[i].vector);
        }
    }

    const version = `v2.1-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
    const model = {
        version,
        trainedAt: new Date().toISOString(),
        featureNames: FEATURE_NAMES,
        scaler,
        rfTrees,
        gbTrees,
        gbInitLogit: initLogit,
        gbLearningRate: learningRate,
        trainSamples: trainRaw.length,
        testSamples: testRaw.length,
        splitType: 'chronological_75_25',
        treeDepth: 2,
    };

    const testProbs = testRaw.map((s) => predictProbabilityFromModel(model, s.vector));
    let correct = 0;
    for (let i = 0; i < testScaled.length; i++) {
        const predLabel = testProbs[i] >= 0.5 ? 1 : 0;
        if (predLabel === testScaled[i].label) correct++;
    }
    const backtest = runBacktest(testRaw, testProbs, threshold, payoutPct);

    model.metrics = {
        testAccuracyPct: testRaw.length > 0 ? Math.round((correct / testRaw.length) * 1000) / 10 : 0,
        backtest,
    };

    if (options.persist !== false) {
        saveModel(model);
    }
    return { trained: true, model };
}

function saveModel(model) {
    ensureModelDir();
    fs.writeFileSync(MODEL_FILE, JSON.stringify(model, null, 2), 'utf8');
    cachedModel = model;
}

function loadModel() {
    if (cachedModel) return cachedModel;
    try {
        if (fs.existsSync(MODEL_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(MODEL_FILE, 'utf8'));
            if (parsed && Array.isArray(parsed.rfTrees) && Array.isArray(parsed.gbTrees)) {
                cachedModel = parsed;
                return cachedModel;
            }
        }
    } catch (_) {}
    return null;
}

function clearModelCache() {
    cachedModel = null;
}

/**
 * Counts independent indicator votes for a direction (+1 up, -1 down) to demand confluence
 * before a model probability is allowed to become a CALL/PUT signal.
 */
function countConfluence(ind, dir) {
    if (!ind) return { agree: 0, against: 0, total: 0 };
    let agree = 0;
    let against = 0;
    const vote = (v) => {
        if (v === 0) return;
        if (v === dir) agree++; else against++;
    };
    if (ind.ema9 !== null && ind.ema21 !== null) vote(ind.ema9 > ind.ema21 ? 1 : -1);
    if (ind.ema21 !== null && ind.ema50 !== null) vote(ind.ema21 > ind.ema50 ? 1 : -1);
    if (ind.macdHist !== null) vote(ind.macdHist > 0 ? 1 : ind.macdHist < 0 ? -1 : 0);
    if (ind.rsi14 !== null) vote(ind.rsi14 > 52 ? 1 : ind.rsi14 < 48 ? -1 : 0);
    if (ind.stochK !== null && ind.stochD !== null) vote(ind.stochK > ind.stochD ? 1 : -1);
    return { agree, against, total: agree + against };
}

/**
 * Returns a reason string when a candidate signal must be blocked, else null.
 */
function qualityGate(signal, ind, minAgree = 3) {
    if (!ind) return 'No indicator data';
    const dir = signal === 'CALL' ? 1 : -1;
    const c = countConfluence(ind, dir);
    if (c.agree < minAgree || c.against > (minAgree >= 4 ? 1 : 2)) return `Weak confluence (${c.agree}/${c.total} indicators agree)`;
    // Don't buy into exhaustion / sell into oversold: mean-reversion risk
    if (dir === 1 && ((ind.rsi14 !== null && ind.rsi14 >= 75) || ind.bbPos >= 0.97)) return 'Overbought - CALL blocked';
    if (dir === -1 && ((ind.rsi14 !== null && ind.rsi14 <= 25) || ind.bbPos <= 0.03)) return 'Oversold - PUT blocked';
    // Dead/flat market: indicators are noise
    if (ind.atr14 !== null && ind.bbUpper !== null && ind.bbLower !== null && ind.bbMid) {
        const widthPct = ((ind.bbUpper - ind.bbLower) / ind.bbMid) * 100;
        if (widthPct < 0.01) return 'Market too flat';
    }
    // Two data sources disagreeing on price means unreliable candle
    if (ind.agreementFlag === false && Math.abs(ind.sourceDeltaPct || 0) > 0.05) return 'Data sources disagree';
    return null;
}

/**
 * Calibrated quantitative multi-indicator scorer used as baseline or confluence check.
 */
function scoreQuantFallback(indicators) {
    const conf = evaluateConfluence(indicators);
    const shrink = conf.choppy ? 0.55 : 1.0;
    const pUp = clampNumber(sigmoid(conf.score * 2.15 * shrink), 0.14, 0.86);
    return { pUp, reason: conf.summary, confluence: conf };
}

/**
 * Computes an ATR-calibrated target exit price for compact signal messages.
 */
function computeTargetExitPrice(entryPrice, signal, indicators, interval = '1m', decimals = 5) {
    const entry = Number(entryPrice);
    if (!Number.isFinite(entry) || entry <= 0) return null;
    const rawAtr = Number(indicators?.atr14);
    const fallbackStep = entry * (interval === '5m' ? 0.0007 : 0.00035);
    const move = Number.isFinite(rawAtr) && rawAtr > 0
        ? Math.max(rawAtr * (interval === '5m' ? 0.9 : 0.55), fallbackStep * 0.6)
        : fallbackStep;
    const signed = signal === 'PUT' ? -move : move;
    return Number((entry + signed).toFixed(decimals));
}

/**
 * Produces final CALL / PUT / HOLD signal and confidence % using ensemble + confluence & chop gating.
 */
function predictSignal(latestVector, latestIndicators, options = {}) {
    const threshold = clampNumber(Number(options.confidenceThreshold ?? 0.66), 0.52, 0.92);
    const minAgree = Number(options.minConfluence) || 3;
    const model = loadModel();
    const confluence = evaluateConfluence(latestIndicators);

    let pUp;
    let modelVersion;
    let driverSummary = '';

    const vectorMatchesModel =
        model &&
        Array.isArray(latestVector) &&
        Array.isArray(model.scaler?.means) &&
        latestVector.length === model.scaler.means.length;

    if (vectorMatchesModel) {
        const mlProb = predictProbabilityFromModel(model, latestVector);
        const quantProb = clampNumber(sigmoid(confluence.score * 1.9), 0.18, 0.82);
        // Fuse ML ensemble with multi-indicator structure; dampen aggressively in choppy markets
        let fused = mlProb * 0.68 + quantProb * 0.32;
        if (confluence.choppy) {
            fused = 0.5 + (fused - 0.5) * 0.65;
        }
        pUp = clampNumber(fused, 0.08, 0.92);
        modelVersion = model.version;
        driverSummary = `RF+GBDT · ${confluence.summary}`;
    } else {
        const fb = scoreQuantFallback(latestIndicators);
        pUp = fb.pUp;
        modelVersion = 'v2.1-confluence';
        driverSummary = fb.reason;
    }

    const pDown = 1 - pUp;
    let signal = 'HOLD';
    let confidence = Math.max(pUp, pDown);

    const bullAligned = confluence.bullVotes >= confluence.bearVotes + 0.5;
    const bearAligned = confluence.bearVotes >= confluence.bullVotes + 0.5;

    if (pUp >= threshold && (!confluence.choppy || pUp >= threshold + 0.06) && bullAligned) {
        signal = 'CALL';
        confidence = pUp;
    } else if (pDown >= threshold && (!confluence.choppy || pDown >= threshold + 0.06) && bearAligned) {
        signal = 'PUT';
        confidence = pDown;
    } else if (pUp >= threshold || pDown >= threshold) {
        // Confidence was high enough but regime/confluence disagreed: gently shrink toward neutral
        confidence = Math.min(confidence, Math.max(0.51, threshold - 0.02));
    }

    let filteredReason = null;
    if (signal !== 'HOLD') {
        filteredReason = qualityGate(signal, latestIndicators, minAgree);
        if (filteredReason) {
            signal = 'HOLD';
            driverSummary = `Filtered: ${filteredReason}`;
        }
    }

    return {
        signal,
        confidence: Math.round(confidence * 1000) / 1000,
        confidencePct: Math.round(confidence * 1000) / 10,
        probUp: Math.round(pUp * 1000) / 1000,
        probDown: Math.round(pDown * 1000) / 1000,
        thresholdPct: Math.round(threshold * 100),
        modelVersion,
        driverSummary,
        confluence,
    };
}

function getModelMetadata() {
    const model = loadModel();
    if (!model) {
        return {
            loaded: false,
            version: 'v2.1-confluence',
            trainedAt: null,
            splitType: 'chronological_75_25',
            trainSamples: 0,
            testSamples: 0,
            rfTrees: 0,
            gbTrees: 0,
            metrics: null,
        };
    }
    return {
        loaded: true,
        version: model.version,
        trainedAt: model.trainedAt,
        splitType: model.splitType,
        trainSamples: model.trainSamples,
        testSamples: model.testSamples,
        rfTrees: model.rfTrees.length,
        gbTrees: model.gbTrees.length,
        treeDepth: model.treeDepth || 1,
        metrics: model.metrics || null,
    };
}

module.exports = {
    MODEL_FILE,
    trainEnsembleFromCandlesByPair,
    predictProbabilityFromModel,
    evaluateConfluence,
    computeTargetExitPrice,
    runBacktest,
    predictSignal,
    qualityGate,
    loadModel,
    clearModelCache,
    getModelMetadata,
};
