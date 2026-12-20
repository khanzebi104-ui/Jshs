'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { SlidingWindowRateLimiter } = require('../lib/prediction/rateLimiter');
const { bucketTimestamp, matchCandleSeries } = require('../lib/prediction/dataMatcher');
const {
    FEATURE_NAMES,
    computeFeatureMatrix,
    buildTrainingDataset,
} = require('../lib/prediction/features');
const {
    trainEnsembleFromCandlesByPair,
    predictProbabilityFromModel,
    predictSignal,
    evaluateConfluence,
    computeTargetExitPrice,
    runBacktest,
} = require('../lib/prediction/mlEngine');
const { formatSignalCard } = require('../lib/prediction/service');
const configMod = require('../lib/prediction/config');

function generateSyntheticCandles(count = 160, startPrice = 1.264, startTs = 1730000000, step = 60, drift = 0.00004, seedOffset = 0) {
    const candles = [];
    let price = startPrice;
    for (let i = 0; i < count; i++) {
        const wave = Math.sin((i + seedOffset) * 0.27) * 0.0006 + Math.cos((i + seedOffset) * 0.11) * 0.0003;
        const micro = (((i * 37 + seedOffset * 13) % 19) - 9) * 0.00005;
        const open = price;
        const close = Math.max(0.01, open + drift + wave * 0.25 + micro);
        const high = Math.max(open, close) + 0.0002;
        const low = Math.min(open, close) - 0.00018;
        candles.push({
            timestamp: startTs + i * step,
            open,
            high,
            low,
            close,
            volume: 100 + (i % 25) * 10,
            tdClose: close + 0.00002,
            yfClose: close,
            priceDiffPct: 0.0016,
            agreementFlag: true,
        });
        price = close;
    }
    return candles;
}

test('SlidingWindowRateLimiter strictly caps Twelve Data at 7 requests per 60s window', async () => {
    let fakeNow = 1_700_000_000_000;
    const dispatchedAt = [];

    const limiter = new SlidingWindowRateLimiter({
        maxPerWindow: 7,
        windowMs: 60_000,
        nowFn: () => fakeNow,
        sleepFn: async (ms) => {
            fakeNow += ms;
        },
    });

    const jobs = [];
    for (let i = 0; i < 12; i++) {
        jobs.push(
            limiter.schedule(async () => {
                dispatchedAt.push(fakeNow);
                return i;
            })
        );
    }

    const results = await Promise.all(jobs);
    assert.equal(results.length, 12);
    assert.equal(dispatchedAt.length, 12);

    for (let i = 0; i < dispatchedAt.length; i++) {
        const windowEnd = dispatchedAt[i];
        const countInWindow = dispatchedAt.filter((ts) => ts > windowEnd - 60_000 && ts <= windowEnd).length;
        assert.ok(countInWindow <= 7, `Expected <= 7 requests in any 60s window, got ${countInWindow}`);
    }

    const minSpacing = Math.ceil(60_000 / 7);
    for (let i = 1; i < dispatchedAt.length; i++) {
        assert.ok(dispatchedAt[i] - dispatchedAt[i - 1] >= minSpacing);
    }
});

test('matchCandleSeries reconciles Twelve Data and Yahoo Finance candles accurately', () => {
    assert.equal(bucketTimestamp(1730000037, '1m') % 60, 0);
    assert.equal(bucketTimestamp(1730000299, '5m') % 300, 0);

    const t0 = 1730000040;
    const td = [
        { timestamp: t0, open: 1.2640, high: 1.2650, low: 1.2638, close: 1.2648, volume: 100 },
        { timestamp: t0 + 60, open: 1.2648, high: 1.2652, low: 1.2642, close: 1.2643, volume: 110 },
    ];
    const yf = [
        { timestamp: t0 + 10, open: 1.2640, high: 1.2649, low: 1.2637, close: 1.2646, volume: 80 },
        { timestamp: t0 + 64, open: 1.2648, high: 1.2670, low: 1.2645, close: 1.2665, volume: 90 },
    ];

    const { matched, summary } = matchCandleSeries('GBP/USD', '1m', td, yf);
    assert.equal(summary.sourceMode, 'hybrid');
    assert.equal(summary.overlapCount, 2);
    assert.equal(summary.agreementCount, 1);
    assert.equal(summary.agreementScore, 50);
    assert.ok(Math.abs(matched[0].consensusPrice - (1.2648 * 0.6 + 1.2646 * 0.4)) < 1e-9);
});

test('Upgraded 28-feature matrix includes ADX/DI/slopes with zero look-ahead bias', () => {
    assert.equal(FEATURE_NAMES.length, 28);
    const candles = generateSyntheticCandles(140, 1.265);
    const { rows, latestIndicators, latestVector } = computeFeatureMatrix(candles);

    assert.equal(latestVector.length, 28);
    for (const v of latestVector) {
        assert.ok(Number.isFinite(v), `Feature must be finite, got ${v}`);
    }
    assert.ok(latestIndicators.adx14 !== null && latestIndicators.adx14 >= 0);
    assert.ok(latestIndicators.plusDi !== null && latestIndicators.minusDi !== null);
    assert.ok(typeof latestIndicators.ema9SlopePct === 'number');
    assert.ok(typeof latestIndicators.candleStreak === 'number');

    // Mutate future bars >= 100 and ensure earlier feature rows stay identical
    const mutated = candles.map((c, idx) =>
        idx >= 100 ? { ...c, open: c.open * 1.12, high: c.high * 1.18, low: c.low * 1.08, close: c.close * 1.15 } : c
    );
    const mutatedMatrix = computeFeatureMatrix(mutated);
    for (let i = 0; i < 100; i++) {
        assert.deepEqual(mutatedMatrix.rows[i].vector, rows[i].vector);
    }

    const ds = buildTrainingDataset(candles, 1, { minMovePct: 0.002 });
    assert.ok(ds.length > 20);
});

test('Depth-2 RF+GBDT ensemble, confluence chop gating, and ATR exit target work cleanly', () => {
    const candlesByPair = {
        'GBP/USD': generateSyntheticCandles(180, 1.265, 1730000000, 60, 0.00005, 1),
        'EUR/USD': generateSyntheticCandles(180, 1.085, 1730000000, 60, -0.00004, 7),
    };

    const trainRes = trainEnsembleFromCandlesByPair(candlesByPair, {
        payoutPct: 85,
        confidenceThreshold: 0.66,
        rfTrees: 12,
        gbTrees: 10,
        persist: false,
    });

    assert.ok(trainRes.trained && trainRes.model);
    assert.equal(trainRes.model.treeDepth, 2);
    assert.equal(trainRes.model.splitType, 'chronological_75_25');
    assert.ok(trainRes.model.trainSamples > trainRes.model.testSamples);
    assert.ok(Number.isFinite(trainRes.model.metrics.backtest.winRatePct));

    const { latestVector, latestIndicators } = computeFeatureMatrix(candlesByPair['GBP/USD']);
    const pUp = predictProbabilityFromModel(trainRes.model, latestVector);
    assert.ok(pUp >= 0.05 && pUp <= 0.95);

    const choppyConf = evaluateConfluence({ ...latestIndicators, adx14: 10 });
    assert.equal(choppyConf.choppy, true);

    const pred = predictSignal(latestVector, latestIndicators, { confidenceThreshold: 0.66 });
    assert.ok(['CALL', 'PUT', 'HOLD'].includes(pred.signal));

    const exitUp = computeTargetExitPrice(1.2645, 'CALL', latestIndicators, '1m', 5);
    const exitDown = computeTargetExitPrice(1.2645, 'PUT', latestIndicators, '1m', 5);
    assert.ok(exitUp > 1.2645);
    assert.ok(exitDown < 1.2645);

    const bt = runBacktest([{ label: 1 }, { label: 0 }, { label: 1 }], [0.75, 0.25, 0.55], 0.66, 85);
    assert.equal(bt.totalTrades, 2);
    assert.equal(bt.wins, 2);
});

test('Compact WhatsApp signal message format shows GBP/USD SIGNAL, circle emoji, UP/DOWN, Entry & Exit prices+times, and caption', () => {
    const upMsg = formatSignalCard(
        {
            symbol: 'GBP/USD',
            interval: '1m',
            signal: 'CALL',
            entryPrice: 1.2645,
            targetExitPrice: 1.26512,
            entryTimeLabel: '20:55:00',
            exitTimeLabel: '20:56:00',
            probUp: 0.74,
            probDown: 0.26,
        },
        { caption: 'Powered By ZAID LTD.', interval: '1m' }
    );

    assert.equal(
        upMsg,
        'GBP/USD SIGNAL\n🟢 UP\nEntry: 1.26450 (20:55:00)\nExit: 1.26512 (20:56:00)\nPowered By ZAID LTD.'
    );

    const downMsg = formatSignalCard(
        {
            symbol: 'GBP/USD',
            interval: '1m',
            signal: 'PUT',
            entryPrice: 1.2645,
            targetExitPrice: 1.26388,
            entryTimeLabel: '20:55:00',
            exitTimeLabel: '20:56:00',
            probUp: 0.22,
            probDown: 0.78,
        },
        { caption: 'ZAID FX', interval: '1m' }
    );

    assert.equal(
        downMsg,
        'GBP/USD SIGNAL\n🔴 DOWN\nEntry: 1.26450 (20:55:00)\nExit: 1.26388 (20:56:00)\nZAID FX'
    );
    assert.ok(!upMsg.includes('Educational'), 'Compact channel signal must not include long disclaimer');
});

test('SQLite database defaults auto-start ON for GBP/USD with zero Telegram settings and supports tight settlement', () => {
    const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaid-db-test-'));
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tmpDataDir;

    delete require.cache[require.resolve('../lib/storagePaths')];
    delete require.cache[require.resolve('../lib/prediction/config')];
    delete require.cache[require.resolve('../lib/prediction/database')];
    const dbMod = require('../lib/prediction/database');

    try {
        const defaults = dbMod.getSignalSettings();
        assert.equal(defaults.enabled, true, 'Auto-broadcast MUST default to enabled');
        assert.equal(defaults.activePair, 'GBP/USD');
        assert.equal(defaults.caption, 'Powered By ZAID LTD.');
        assert.equal(defaults.targetInput, 'https://whatsapp.com/channel/0029VbDrzIw5K3zThk4N2u0A');
        assert.equal('telegramEnabled' in defaults, false, 'telegramEnabled must be removed');
        assert.equal('getTelegramConfig' in configMod, false, 'getTelegramConfig must be removed');

        const updated = dbMod.saveSignalSettings({ activePair: 'EUR/USD', caption: 'Custom Cap', telegramEnabled: true });
        assert.equal(updated.activePair, 'EUR/USD');
        assert.equal(updated.caption, 'Custom Cap');
        assert.equal('telegramEnabled' in updated, false);

        const id = dbMod.recordPrediction({
            symbol: 'GBP/USD',
            otcLabel: 'GBP/USD OTC',
            interval: '1m',
            signal: 'CALL',
            confidence: 0.72,
            entryPrice: 1.2645,
            targetExitPrice: 1.2651,
            entryTime: '2026-12-19T20:55:00.000Z',
            exitTime: '2026-12-19T20:56:00.000Z',
            sourceMode: 'hybrid',
            modelVersion: 'v2.1-test',
        });
        assert.ok(id > 0);

        const csv = dbMod.exportPredictionsCsv();
        assert.ok(csv.includes('target_exit_price'));
        assert.ok(csv.includes('entry_time'));
        assert.ok(csv.includes('exit_time'));
        assert.ok(csv.includes('GBP/USD'));
    } finally {
        dbMod.closeDb();
        if (prevDataDir === undefined) delete process.env.DATA_DIR;
        else process.env.DATA_DIR = prevDataDir;
        fs.rmSync(tmpDataDir, { recursive: true, force: true });
        delete require.cache[require.resolve('../lib/storagePaths')];
        delete require.cache[require.resolve('../lib/prediction/config')];
        delete require.cache[require.resolve('../lib/prediction/database')];
    }
});

test('plugins/sig.js and plugins/sigset.js register cleanly; .sigset enforces owner/sudo and Telegram plugins are deleted', async () => {
    assert.equal(fs.existsSync(path.join(__dirname, '..', 'plugins', 'tgsearch.js')), false);
    assert.equal(fs.existsSync(path.join(__dirname, '..', 'plugins', 'tgsticker.js')), false);

    const pluginLoader = require('../lib/pluginLoader');
    delete require.cache[require.resolve('../plugins/sig.js')];
    delete require.cache[require.resolve('../plugins/sigset.js')];
    require('../plugins/sig.js');
    require('../plugins/sigset.js');

    assert.ok(pluginLoader.pluginMap.has('sig'));
    assert.ok(pluginLoader.pluginMap.has('sigset'));

    const sigsetEntry = pluginLoader.pluginMap.get('sigset');
    const handler = typeof sigsetEntry === 'function' ? sigsetEntry : sigsetEntry.execute || sigsetEntry.handler;

    const sent = [];
    const mockSock = {
        _sessionNumber: '923299931199',
        user: { id: '923299931199@s.whatsapp.net' },
        sendMessage: async (jid, payload) => {
            sent.push({ jid, text: payload?.text || '' });
            return { key: { id: 'm-1' } };
        },
    };

    const nonOwnerMsg = {
        key: { remoteJid: '923001112223@s.whatsapp.net', fromMe: false, id: 'm-non' },
        message: { conversation: '.sigset pair EUR/USD' },
    };
    await handler(mockSock, '923001112223@s.whatsapp.net', nonOwnerMsg, ['pair', 'EUR/USD'], 'pair EUR/USD');
    assert.ok(sent[0].text.toLowerCase().includes('only owner or sudo'));

    const ownerMsg = {
        key: { remoteJid: '923299931199@s.whatsapp.net', fromMe: true, id: 'm-own' },
        message: { conversation: '.sigset' },
    };
    await handler(mockSock, '923299931199@s.whatsapp.net', ownerMsg, [], '');
    assert.ok(sent[1].text.includes('SIGNAL SETTINGS'));
});
