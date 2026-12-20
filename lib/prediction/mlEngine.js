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

/**
 * Fits a single best decision stump on a subset of feature indices (used inside RandomForest and GBDT).
 */
function fitBestStump(samples, weights, featureIndices, targetResiduals = null) {
    let best = null;
    const totalSamples = samples.length;
    if (totalSamples < 8) return null;

    for (const fIdx of featureIndices) {
        const vals = samples.map((s) => s.vector[fIdx]).sort((a, b) => a - b);
        const quantiles = [0.2, 0.35, 0.5, 0.65, 0.8];
        const thresholds = Array.from(new Set(quantiles.map((q) => vals[Math.min(vals.length - 1, Math.floor(q * vals.length))])));

        for (const thr of thresholds) {
            let lW = 0; let lY = 0;
            let rW = 0; let rY = 0;

            for (let i = 0; i < totalSamples; i++) {
                const w = weights ? weights[i] : 1;
                const y = targetResiduals ? targetResiduals[i] : samples[i].label;
                if (samples[i].vector[fIdx] <= thr) {
                    lW += w;
                    lY += w * y;
                } else {
                    rW += w;
                    rY += w * y;
                }
            }

            if (lW <= 0 || rW <= 0) continue;
            const lVal = lY / lW;
            const rVal = rY / rW;

            let error = 0;
            for (let i = 0; i < totalSamples; i++) {
                const w = weights ? weights[i] : 1;
                const y = targetResiduals ? targetResiduals[i] : samples[i].label;
                const pred = samples[i].vector[fIdx] <= thr ? lVal : rVal;
                const diff = y - pred;
                error += w * diff * diff;
            }

            if (!best || error < best.error) {
                best = { featureIdx: fIdx, threshold: thr, leftValue: lVal, rightValue: rVal, error };
            }
        }
    }
    return best;
}

function predictTree(node, vector) {
    return vector[node.featureIdx] <= node.threshold ? node.leftValue : node.rightValue;
}

function computeScaler(samples) {
    const dim = FEATURE_NAMES.length;
    const means = new Array(dim).fill(0);
    const stds = new Array(dim).fill(1);
    if (samples.length === 0) return { means, stds };

    for (const s of samples) {
        for (let d = 0; d < dim; d++) means[d] += s.vector[d];
    }
    for (let d = 0; d < dim; d++) means[d] /= samples.length;

    const varAcc = new Array(dim).fill(0);
    for (const s of samples) {
        for (let d = 0; d < dim; d++) {
            const diff = s.vector[d] - means[d];
            varAcc[d] += diff * diff;
        }
    }
    for (let d = 0; d < dim; d++) {
        stds[d] = Math.sqrt(varAcc[d] / samples.length) || 1;
    }
    return { means, stds };
}

function scaleVector(vector, scaler) {
    return vector.map((v, i) => {
        const s = scaler.stds[i] || 1;
        return Math.max(-5, Math.min(5, (v - (scaler.means[i] || 0)) / s));
    });
}

function predictProbabilityFromModel(model, rawVector) {
    const scaled = scaleVector(rawVector, model.scaler);

    // RandomForest component (probability average across bagged stumps)
    let rfSum = 0;
    for (const stump of model.rfTrees) {
        rfSum += predictTree(stump, scaled);
    }
    const rfProb = model.rfTrees.length > 0 ? clampNumber(rfSum / model.rfTrees.length, 0.05, 0.95) : 0.5;

    // Gradient-Boosted log-odds component
    let logit = model.gbInitLogit || 0;
    const lr = model.gbLearningRate || 0.15;
    for (const stump of model.gbTrees) {
        logit += lr * predictTree(stump, scaled);
    }
    const gbProb = clampNumber(sigmoid(logit), 0.05, 0.95);

    // Weighted ensemble fusion
    return clampNumber(rfProb * 0.5 + gbProb * 0.5, 0.05, 0.95);
}

/**
 * Payout-aware backtester evaluating chronological out-of-sample predictions.
 */
function runBacktest(testSamples, probabilities, threshold = 0.62, payoutPct = 85) {
    const payout = clampNumber(Number(payoutPct) || 85, 50, 99) / 100;
    let wins = 0;
    let losses = 0;
    let holds = 0;
    let equity = 0;
    let peak = 0;
    let maxDrawdown = 0;

    for (let i = 0; i < testSamples.length; i++) {
        const pUp = probabilities[i];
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
 * Trains the RandomForest + Gradient-Boosted tree ensemble using a strict chronological 75/25 split.
 * Never shuffles across time boundaries (zero look-ahead bias).
 */
function trainEnsembleFromCandlesByPair(candlesByPair, options = {}) {
    const horizon = Number(options.horizon) || 1;
    const threshold = clampNumber(Number(options.confidenceThreshold ?? 0.62), 0.52, 0.92);
    const payoutPct = clampNumber(Number(options.payoutPct ?? 85), 50, 99);
    const rfTreeCount = Number(options.rfTreeCount) || 24;
    const gbTreeCount = Number(options.gbTreeCount) || 20;
    const learningRate = 0.16;

    const allSamples = [];
    for (const candles of Object.values(candlesByPair)) {
        if (!Array.isArray(candles) || candles.length < 60) continue;
        allSamples.push(...buildTrainingDataset(candles, horizon));
    }

    // Sort globally by timestamp for strict chronological train/test separation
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
    const featureSampleSize = Math.max(4, Math.floor(Math.sqrt(dim)) + 1);

    // 1. Bagged RandomForest stumps
    const rfTrees = [];
    for (let t = 0; t < rfTreeCount; t++) {
        const bag = [];
        for (let i = 0; i < trainScaled.length; i++) {
            bag.push(trainScaled[Math.floor(rng() * trainScaled.length)]);
        }
        const fIndices = [];
        while (fIndices.length < featureSampleSize) {
            const idx = Math.floor(rng() * dim);
            if (!fIndices.includes(idx)) fIndices.push(idx);
        }
        const stump = fitBestStump(bag, null, fIndices);
        if (stump) rfTrees.push(stump);
    }

    // 2. Gradient-Boosted log-odds stumps
    const posRate = trainScaled.reduce((acc, s) => acc + s.label, 0) / trainScaled.length;
    const safeRate = clampNumber(posRate, 0.05, 0.95);
    const initLogit = Math.log(safeRate / (1 - safeRate));
    const currentLogits = new Array(trainScaled.length).fill(initLogit);
    const gbTrees = [];
    const allFeatureIndices = Array.from({ length: dim }, (_, i) => i);

    for (let m = 0; m < gbTreeCount; m++) {
        const residuals = new Array(trainScaled.length);
        for (let i = 0; i < trainScaled.length; i++) {
            const p = sigmoid(currentLogits[i]);
            residuals[i] = trainScaled[i].label - p;
        }
        const fSub = [];
        for (let k = 0; k < Math.min(8, dim); k++) {
            fSub.push(allFeatureIndices[Math.floor(rng() * dim)]);
        }
        const stump = fitBestStump(trainScaled, null, Array.from(new Set(fSub)), residuals);
        if (!stump) break;
        gbTrees.push(stump);
        for (let i = 0; i < trainScaled.length; i++) {
            currentLogits[i] += learningRate * predictTree(stump, trainScaled[i].vector);
        }
    }

    const version = `v2.0-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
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

/**
 * Quantitative multi-indicator fallback scorer when no trained model artifact exists yet.
 */
function scoreQuantFallback(indicators) {
    if (!indicators) return { pUp: 0.5, reason: 'Insufficient indicators' };
    let score = 0;
    const reasons = [];

    if (indicators.ema9 !== null && indicators.ema21 !== null) {
        if (indicators.ema9 > indicators.ema21) { score += 0.45; reasons.push('EMA9 > EMA21'); }
        else { score -= 0.45; reasons.push('EMA9 < EMA21'); }
    }
    if (indicators.ema21 !== null && indicators.ema50 !== null) {
        if (indicators.ema21 > indicators.ema50) score += 0.35;
        else score -= 0.35;
    }
    if (indicators.rsi14 !== null) {
        if (indicators.rsi14 <= 32) { score += 0.55; reasons.push(`RSI oversold (${indicators.rsi14})`); }
        else if (indicators.rsi14 >= 68) { score -= 0.55; reasons.push(`RSI overbought (${indicators.rsi14})`); }
        else if (indicators.rsi14 > 54) score += 0.18;
        else if (indicators.rsi14 < 46) score -= 0.18;
    }
    if (indicators.macdHist !== null) {
        if (indicators.macdHist > 0) { score += 0.3; reasons.push('MACD+'); }
        else if (indicators.macdHist < 0) { score -= 0.3; reasons.push('MACD-'); }
    }
    if (indicators.stochK !== null && indicators.stochD !== null) {
        if (indicators.stochK < 25 && indicators.stochK > indicators.stochD) score += 0.3;
        else if (indicators.stochK > 75 && indicators.stochK < indicators.stochD) score -= 0.3;
    }
    if (indicators.bbPos <= 0.15) score += 0.25;
    else if (indicators.bbPos >= 0.85) score -= 0.25;

    const pUp = clampNumber(sigmoid(score * 0.72), 0.12, 0.88);
    return { pUp, reason: reasons.slice(0, 3).join(' · ') || 'Neutral confluence' };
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
 * Produces final CALL / PUT / HOLD signal and confidence % using confidence threshold filtering.
 */
function predictSignal(latestVector, latestIndicators, options = {}) {
    const threshold = clampNumber(Number(options.confidenceThreshold ?? 0.62), 0.52, 0.92);
    const minAgree = Number(options.minConfluence) || 3;
    const model = loadModel();

    let pUp;
    let modelVersion;
    let driverSummary = '';

    if (model && Array.isArray(latestVector) && latestVector.length === FEATURE_NAMES.length) {
        const modelP = predictProbabilityFromModel(model, latestVector);
        // Blend with the rule-based scorer so the ML output must be backed by indicators
        pUp = clampNumber(modelP * 0.7 + scoreQuantFallback(latestIndicators).pUp * 0.3, 0.05, 0.95);
        modelVersion = model.version;
        driverSummary = 'RF + GBDT Ensemble';
    } else {
        const fb = scoreQuantFallback(latestIndicators);
        pUp = fb.pUp;
        modelVersion = 'v2.0-quant-baseline';
        driverSummary = fb.reason;
    }

    const pDown = 1 - pUp;
    let signal = 'HOLD';
    let confidence = Math.max(pUp, pDown);

    if (pUp >= threshold) {
        signal = 'CALL';
        confidence = pUp;
    } else if (pDown >= threshold) {
        signal = 'PUT';
        confidence = pDown;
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
    };
}

function getModelMetadata() {
    const model = loadModel();
    if (!model) {
        return {
            loaded: false,
            version: 'v2.0-quant-baseline',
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
        metrics: model.metrics || null,
    };
}

module.exports = {
    MODEL_FILE,
    trainEnsembleFromCandlesByPair,
    predictProbabilityFromModel,
    runBacktest,
    predictSignal,
    qualityGate,
    loadModel,
    getModelMetadata,
};
