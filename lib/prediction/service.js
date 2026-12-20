'use strict';

const axios = require('axios');
const {
    WATCHLIST_PAIRS,
    DISCLAIMER,
    STRICT_PAIR_RULES,
    getPairConfig,
    normalizeInterval,
    getEnvStatus,
    getTelegramConfig,
} = require('./config');
const { marketCache } = require('./cache');
const { twelveDataLimiter } = require('./rateLimiter');
const {
    getDb,
    getApiRequestSummary,
    recordPrediction,
    markPredictionBroadcasted,
    settlePendingPredictions,
    getPredictionHistory,
    computePerformanceStats,
    getStorageStats,
    getSignalSettings,
    saveSignalSettings,
    getAllMatchedCandles,
    pruneOldLogs,
} = require('./database');
const { syncAndMatchPair } = require('./dataMatcher');
const { fetchYahooCandles } = require('./yahooFinanceClient');
const { computeFeatureMatrix } = require('./features');
const { trainEnsembleFromCandlesByPair, predictSignal, getModelMetadata } = require('./mlEngine');
const { confirmSignal } = require('./aiConfirm');
const { parseChannelIdentifier } = require('../channelReactService');
const logger = require('./logger');

const latestSnapshots = new Map(); // key: `${symbol}:${interval}` -> full snapshot
const sseClients = new Set();

let schedulerTimer = null;
let schedulerRunning = false;
let tdRoundRobinIdx = 0;
let lastCycleAt = null;
let lastBroadcastAt = null;
let lastBroadcastSummary = null;
let getWhatsAppSocketFn = null;

function setSocketProvider(fn) {
    getWhatsAppSocketFn = typeof fn === 'function' ? fn : null;
}

function getConnectedSocket() {
    if (!getWhatsAppSocketFn) return null;
    try {
        return getWhatsAppSocketFn() || null;
    } catch (_) {
        return null;
    }
}

function addSseClient(res) {
    sseClients.add(res);
    return () => sseClients.delete(res);
}

function broadcastSse(event, data) {
    if (sseClients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
        try {
            res.write(payload);
        } catch (_) {
            sseClients.delete(res);
        }
    }
}

function formatPrice(val, decimals = 5) {
    if (!Number.isFinite(Number(val))) return '—';
    return Number(val).toFixed(decimals);
}

function pipSizeFor(decimals) {
    return decimals >= 5 ? 0.0001 : 0.01;
}

function formatSignalCard(pred) {
    const pair = getPairConfig(pred.symbol);
    const decimals = pair ? pair.decimals : 5;
    const isCall = pred.signal === 'CALL';
    const isPut = pred.signal === 'PUT';
    const head = isCall ? '🟢 *BUY / CALL  ⬆️ UP*' : isPut ? '🔴 *SELL / PUT  ⬇️ DOWN*' : '⚪ *HOLD — WAIT*';
    const entry = Number(pred.entryPrice);
    const atr = Number(pred.indicators?.atr14);
    const pip = pipSizeFor(decimals);
    const hasAtr = Number.isFinite(atr) && atr > 0 && Number.isFinite(entry);
    const movePts = hasAtr ? Math.max(1, Math.round((atr / pip) * 10) / 10) : null;
    const dir = isCall ? 1 : isPut ? -1 : 0;
    const targetStr = hasAtr && dir ? formatPrice(entry + dir * atr, decimals) : '—';
    const invalidStr = hasAtr && dir ? formatPrice(entry - dir * atr, decimals) : '—';
    const ind = pred.indicators || {};
    const expiryLabel = pred.interval === '5m' ? '5 min' : '1 min';
    const tsTime = new Date(pred.timestamp || Date.now()).toISOString().slice(11, 19) + ' UTC';
    const ai = pred.ai && pred.ai.used
        ? `${pred.ai.verdict === 'CONFIRM' ? '✅ Confirmed' : '❌ Vetoed'} (${pred.ai.confidence}%)${pred.ai.reason ? ` — ${pred.ai.reason}` : ''}`
        : 'Off (quant only)';
    const bar = (() => {
        const n = Math.round((Number(pred.confidencePct) || 0) / 10);
        return '█'.repeat(Math.max(0, Math.min(10, n))) + '░'.repeat(Math.max(0, 10 - n));
    })();

    return [
        '╔═══ *ZAID SIGNAL* ═══╗',
        `💱 *${pred.otcLabel}*  ·  Quotex`,
        '',
        head,
        `🎯 Strength: *${pred.confidencePct}%*  ${bar}`,
        '',
        `📍 Entry: *${formatPrice(entry, decimals)}*`,
        `⏱ Expiry: *${expiryLabel}*  (enter on next candle)`,
        `📏 Expected move: *${movePts !== null ? movePts + ' pts' : '—'}*`,
        `✅ Target: ${targetStr}`,
        `🛑 Invalid if price hits: ${invalidStr}`,
        '',
        `📊 RSI ${ind.rsi14 ?? '—'} · Stoch ${ind.stochK ?? '—'} · MACD ${ind.macdHist > 0 ? '+' : ind.macdHist < 0 ? '−' : '0'} · EMA ${ind.ema9 > ind.ema21 ? 'bull' : 'bear'}`,
        `🧠 Why: ${pred.driverSummary || 'Model ensemble'}`,
        `🤖 AI check: ${ai}`,
        `🕒 ${tsTime}`,
        '╚══════════════╝',
        '_Use small stake & money management. Not financial advice; broker OTC prices differ from live feeds._',
    ].join('\n');
}

function formatMultiSignalDigest(signals) {
    const header = [
        '*ZAID PREDICTION TOOL v2.0 — OTC TOP SIGNALS*',
        `High-confidence qualifying pairs (${signals.length})`,
        '────────────────────────',
    ];
    const blocks = signals.map((p, idx) => {
        const pair = getPairConfig(p.symbol);
        const decimals = pair ? pair.decimals : 5;
        const dir = p.signal === 'CALL' ? '▲ CALL (UP)' : p.signal === 'PUT' ? '▼ PUT (DOWN)' : '◆ HOLD';
        const agree = p.agreementScore !== null && p.agreementScore !== undefined ? `${p.agreementScore}%` : 'YF';
        return `${idx + 1}. *${p.otcLabel}* (${p.interval}) — *${dir}*\n   Conf: ${p.confidencePct}% · Entry: ${formatPrice(p.entryPrice, decimals)} · Match: ${agree}`;
    });
    return [
        ...header,
        blocks.join('\n\n'),
        '────────────────────────',
        `_${DISCLAIMER}_`,
    ].join('\n');
}

/**
 * Resolves a WhatsApp Channel URL, @newsletter JID, or @g.us group JID using the active socket.
 */
async function resolveBroadcastTarget(rawInput, sockOverride = null) {
    const str = String(rawInput || '').trim();
    if (!str) {
        return { ok: false, error: 'Please enter a WhatsApp Channel URL, @newsletter JID, or @g.us Group JID.' };
    }

    if (str.endsWith('@g.us')) {
        return { ok: true, targetInput: str, resolvedJid: str, targetType: 'group', targetName: 'WhatsApp Group' };
    }

    if (str.endsWith('@newsletter')) {
        return { ok: true, targetInput: str, resolvedJid: str.toLowerCase(), targetType: 'channel', targetName: 'WhatsApp Channel' };
    }

    const parsed = parseChannelIdentifier(str);
    if (!parsed) {
        return {
            ok: false,
            error: 'Invalid target. Provide a WhatsApp Channel link (https://whatsapp.com/channel/...), @newsletter JID, or @g.us Group JID.',
        };
    }

    if (parsed.type === 'jid') {
        return {
            ok: true,
            targetInput: str,
            resolvedJid: parsed.channelJid,
            targetType: 'channel',
            targetName: 'WhatsApp Channel',
        };
    }

    const sock = sockOverride || getConnectedSocket();
    if (sock && typeof sock.newsletterMetadata === 'function') {
        try {
            const meta = await sock.newsletterMetadata('invite', parsed.inviteCode);
            if (meta?.id) {
                return {
                    ok: true,
                    targetInput: parsed.inviteUrl || str,
                    resolvedJid: String(meta.id).toLowerCase(),
                    targetType: 'channel',
                    targetName: meta.name || meta.thread_metadata?.name?.text || 'WhatsApp Channel',
                };
            }
        } catch (err) {
            logger.warn(`Could not resolve channel invite ${parsed.inviteCode}: ${err?.message || err}`);
        }
    }

    return {
        ok: true,
        targetInput: parsed.inviteUrl || str,
        resolvedJid: '',
        targetType: 'channel',
        targetName: 'Pending WhatsApp resolution',
        warning: sock ? 'Could not resolve channel JID right now. Verify the linked number owns or can view this channel.' : 'Link a WhatsApp session to auto-resolve the channel JID.',
    };
}

/**
 * Predicts a single Forex OTC-labeled pair, saves matched candles + prediction row to SQLite.
 */
async function predictPair(symbol, intervalOverride = null, options = {}) {
    const pair = getPairConfig(symbol);
    if (!pair) {
        throw new Error(`Unsupported pair: ${symbol}`);
    }
    const settings = getSignalSettings();
    const interval = normalizeInterval(intervalOverride || settings.interval);
    const requestId = logger.createRequestId('pred');

    const { candles, summary } = await syncAndMatchPair(pair.symbol, interval, {
        requestId,
        useTwelveData: options.useTwelveData !== false,
        forceRefresh: options.forceRefresh,
        tdFailFastMs: options.tdFailFastMs ?? 11000,
    });

    if (!candles || candles.length === 0) {
        throw new Error(`No market data available for ${pair.symbol} (${interval}).`);
    }

    const { latestIndicators, latestVector } = computeFeatureMatrix(candles);
    const isStrict = (settings.strictPairs || []).includes(pair.symbol);
    const modelOut = predictSignal(latestVector, latestIndicators, {
        confidenceThreshold: isStrict
            ? Math.max(settings.confidenceThreshold, STRICT_PAIR_RULES.minConfidence)
            : settings.confidenceThreshold,
        minConfluence: isStrict ? STRICT_PAIR_RULES.minConfluence : 3,
    });

    // AI second opinion: can only veto a signal the engine already produced (strict pairs only)
    let ai = null;
    if (isStrict && modelOut.signal !== 'HOLD') {
        ai = await confirmSignal(
            { symbol: pair.symbol, interval, signal: modelOut.signal, confidencePct: modelOut.confidencePct, indicators: latestIndicators },
            candles.slice(-20).map((c) => Number(c.consensusPrice ?? c.close)),
        );
        if (ai.used && ai.verdict === 'VETO') {
            modelOut.driverSummary = `AI veto: ${ai.reason || 'conditions unclear'}`;
            modelOut.signal = 'HOLD';
        } else if (!ai.used && STRICT_PAIR_RULES.requireAi) {
            modelOut.driverSummary = 'AI unavailable';
            modelOut.signal = 'HOLD';
        }
    }

    const latestCandle = candles[candles.length - 1];
    const snapshot = {
        symbol: pair.symbol,
        otcLabel: pair.otcLabel,
        name: pair.name,
        yfSymbol: pair.yfSymbol,
        decimals: pair.decimals,
        interval,
        signal: modelOut.signal,
        confidence: modelOut.confidence,
        confidencePct: modelOut.confidencePct,
        probUp: modelOut.probUp,
        probDown: modelOut.probDown,
        thresholdPct: modelOut.thresholdPct,
        modelVersion: modelOut.modelVersion,
        driverSummary: modelOut.driverSummary,
        entryPrice: Number(latestCandle.consensusPrice ?? latestCandle.close),
        tdClose: latestCandle.tdClose ?? null,
        yfClose: latestCandle.yfClose ?? null,
        priceDiffPct: latestCandle.priceDiffPct ?? summary.avgDiffPct ?? null,
        agreementScore: summary.agreementScore,
        sourceMode: summary.sourceMode,
        fallbackActive: summary.fallbackActive,
        tdSkippedReason: summary.tdSkippedReason || null,
        indicators: latestIndicators,
        ai,
        strict: isStrict,
        candleCount: candles.length,
        timestamp: new Date().toISOString(),
        disclaimer: DISCLAIMER,
    };

    latestSnapshots.set(`${pair.symbol}:${interval}`, snapshot);

    if (options.persist !== false) {
        const predId = recordPrediction({
            ...snapshot,
            broadcastSent: false,
        });
        snapshot.predictionId = predId;
    }

    // Include recent chart series for single-pair callers
    const chartPoints = candles.slice(-80).map((c) => ({
        timestamp: c.timestamp,
        tdClose: c.tdClose ?? null,
        yfClose: c.yfClose ?? null,
        consensusPrice: c.consensusPrice ?? c.close,
        priceDiffPct: c.priceDiffPct ?? null,
        agreementFlag: Boolean(c.agreementFlag),
    }));

    return {
        ...snapshot,
        chart: chartPoints,
        matchSummary: summary,
    };
}

/**
 * Evaluates all 8 watchlist pairs while strictly staying under Twelve Data's 7 req/min cap.
 * Uses round-robin allocation for Twelve Data when the limiter has headroom; Yahoo Finance + cache serve the rest.
 */
async function evaluateWatchlist(intervalOverride = null, options = {}) {
    const settings = getSignalSettings();
    const interval = normalizeInterval(intervalOverride || settings.interval);
    const results = [];

    // Decide which pairs get a live Twelve Data fetch attempt this cycle (max 7/min, capped cleanly)
    const tdQuotaThisCycle = Math.min(
        options.maxTwelveDataCalls ?? 3,
        Math.max(0, 7 - twelveDataLimiter.getStats().usedThisMinute)
    );
    const tdChosen = new Set();
    for (let k = 0; k < tdQuotaThisCycle; k++) {
        const idx = (tdRoundRobinIdx + k) % WATCHLIST_PAIRS.length;
        tdChosen.add(WATCHLIST_PAIRS[idx].symbol);
    }
    tdRoundRobinIdx = (tdRoundRobinIdx + Math.max(1, tdQuotaThisCycle)) % WATCHLIST_PAIRS.length;

    for (const pair of WATCHLIST_PAIRS) {
        try {
            const pred = await predictPair(pair.symbol, interval, {
                useTwelveData: tdChosen.has(pair.symbol) || options.forceAllTwelveData,
                forceRefresh: Boolean(options.forceRefresh),
                persist: options.persist !== false,
                tdFailFastMs: 9000,
            });
            results.push(pred);
        } catch (err) {
            logger.warn(`Watchlist evaluation skipped for ${pair.symbol}: ${err?.message || err}`);
        }
    }

    lastCycleAt = new Date().toISOString();
    settlePendingPredictions();
    broadcastSse('update', getDashboardOverview(interval));
    return results;
}

/**
 * Sends optional Telegram alert if TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID are configured in env.
 */
async function sendTelegramAlert(text) {
    const { token, chatId } = getTelegramConfig();
    if (!token || !chatId) return { ok: false, reason: 'not_configured' };
    try {
        const res = await axios.post(
            `https://api.telegram.org/bot${token}/sendMessage`,
            { chat_id: chatId, text: text.replace(/\*/g, '').replace(/_/g, ''), disable_web_page_preview: true },
            { timeout: 8000 }
        );
        return { ok: res.status >= 200 && res.status < 300 };
    } catch (err) {
        logger.warn(`Telegram alert failed: ${err?.message || err}`);
        return { ok: false, reason: err?.message || 'failed' };
    }
}

/**
 * Broadcasts top high-confidence qualifying signals to the configured WhatsApp Channel or Group.
 */
async function broadcastSignalsToTarget(signals, { isTest = false, sockOverride = null } = {}) {
    const settings = getSignalSettings();
    const sock = sockOverride || getConnectedSocket();
    if (!sock) {
        return { ok: false, error: 'No connected WhatsApp session available to send signals.' };
    }

    let targetJid = settings.resolvedJid;
    if (!targetJid) {
        const resolved = await resolveBroadcastTarget(settings.targetInput, sock);
        if (!resolved.ok || !resolved.resolvedJid) {
            return {
                ok: false,
                error: resolved.warning || resolved.error || 'Could not resolve target Channel or Group JID.',
            };
        }
        targetJid = resolved.resolvedJid;
        saveSignalSettings({
            resolvedJid: targetJid,
            targetType: resolved.targetType,
            targetName: resolved.targetName,
        });
    }

    const messageText = isTest
        ? `*[TEST SIGNAL]*\n${formatSignalCard(signals[0])}`
        : signals.length === 1
            ? formatSignalCard(signals[0])
            : formatMultiSignalDigest(signals);

    await sock.sendMessage(targetJid, {
        text: messageText,
        _skipLegacySanitize: true,
        _skipAutoCaption: true,
    });

    if (!isTest) {
        for (const s of signals) {
            if (s.predictionId) markPredictionBroadcasted(s.predictionId);
        }
        if (settings.telegramEnabled) {
            await sendTelegramAlert(messageText);
        }
    }

    lastBroadcastAt = new Date().toISOString();
    lastBroadcastSummary = {
        targetJid,
        count: signals.length,
        symbols: signals.map((s) => s.otcLabel),
        isTest,
        at: lastBroadcastAt,
    };

    return { ok: true, targetJid, count: signals.length, at: lastBroadcastAt };
}

/**
 * Sends strong signals for strict pairs (default USD/CAD) straight to personal WhatsApp numbers.
 */
async function sendToPersonalRecipients(signals, sock) {
    const settings = getSignalSettings();
    const recipients = settings.extraRecipients || [];
    const strongSignals = signals.filter((s) => s.strict && (s.signal === 'CALL' || s.signal === 'PUT'));
    if (!sock || recipients.length === 0 || strongSignals.length === 0) return { ok: true, sent: 0 };
    let sent = 0;
    for (const sig of strongSignals) {
        for (const num of recipients) {
            try {
                await sock.sendMessage(`${num}@s.whatsapp.net`, {
                    text: formatSignalCard(sig),
                    _skipLegacySanitize: true,
                    _skipAutoCaption: true,
                });
                sent++;
            } catch (err) {
                logger.warn('Personal signal send failed', { to: num, error: err?.message });
            }
        }
    }
    return { ok: true, sent };
}

/**
 * Retrains the RandomForest + GBDT ensemble strictly chronologically using historical Yahoo backfill
 * combined with all stored matched candles in SQLite.
 */
async function retrainEnsemble(intervalOverride = null) {
    const settings = getSignalSettings();
    const interval = normalizeInterval(intervalOverride || settings.interval);
    const candlesByPair = {};

    // Pull historical Yahoo Finance backfill for all 8 pairs (does NOT consume Twelve Data quota!)
    for (const pair of WATCHLIST_PAIRS) {
        try {
            await fetchYahooCandles(pair.symbol, interval, {
                range: interval === '5m' ? '1mo' : '5d',
                historical: true,
            });
        } catch (err) {
            logger.warn(`Backfill skipped for ${pair.symbol}: ${err?.message || err}`);
        }
    }

    // Re-match stored TD + YF candles per pair
    for (const pair of WATCHLIST_PAIRS) {
        try {
            const { candles } = await syncAndMatchPair(pair.symbol, interval, {
                useTwelveData: false,
            });
            candlesByPair[pair.symbol] = candles;
        } catch (_) {}
    }

    // Also include any historical matched rows persisted previously
    const allStored = getAllMatchedCandles(interval, 600);
    for (const row of allStored) {
        if (!candlesByPair[row.symbol]) candlesByPair[row.symbol] = [];
        if (candlesByPair[row.symbol].length < 40) {
            candlesByPair[row.symbol].push({
                timestamp: row.timestamp,
                symbol: row.symbol,
                interval: row.interval,
                tdClose: row.td_close,
                yfClose: row.yf_close,
                priceDiffPct: row.price_diff_pct,
                consensusPrice: row.consensus_price,
                agreementFlag: Boolean(row.agreement_flag),
                open: row.reconciled_open,
                high: row.reconciled_high,
                low: row.reconciled_low,
                close: row.reconciled_close,
                volume: row.reconciled_volume,
            });
        }
    }

    const result = trainEnsembleFromCandlesByPair(candlesByPair, {
        horizon: 1,
        confidenceThreshold: settings.confidenceThreshold,
        payoutPct: settings.payoutPct,
    });

    broadcastSse('update', getDashboardOverview(interval));
    return result;
}

function getDashboardOverview(intervalOverride = null) {
    getDb(); // ensure initialized
    const settings = getSignalSettings();
    const interval = normalizeInterval(intervalOverride || settings.interval);
    const limiterStats = twelveDataLimiter.getStats();
    const apiSummary = getApiRequestSummary();
    const cacheStats = marketCache.getStats();
    const perfStats = computePerformanceStats(settings.payoutPct);
    const storageStats = getStorageStats();
    const modelMeta = getModelMetadata();
    const envStatus = getEnvStatus();

    const pairs = WATCHLIST_PAIRS.map((p) => {
        const snap = latestSnapshots.get(`${p.symbol}:${interval}`) || null;
        return {
            symbol: p.symbol,
            otcLabel: p.otcLabel,
            yfSymbol: p.yfSymbol,
            name: p.name,
            decimals: p.decimals,
            snapshot: snap,
        };
    });

    const recentHistory = getPredictionHistory({ limit: 40 });

    return {
        interval,
        disclaimer: DISCLAIMER,
        settings,
        envStatus,
        apiHealth: {
            limiter: limiterStats,
            summary: apiSummary,
            cache: cacheStats,
            fallbackActive: !envStatus.twelveDataConfigured || limiterStats.inBackoff || limiterStats.usedThisMinute >= limiterStats.limitPerMinute,
        },
        performance: perfStats,
        model: modelMeta,
        storage: storageStats,
        pairs,
        recentHistory,
        scheduler: {
            running: Boolean(schedulerTimer),
            enabled: settings.enabled,
            whatsappConnected: Boolean(getConnectedSocket()),
            lastCycleAt,
            lastBroadcastAt,
            lastBroadcastSummary,
        },
        logs: logger.getRecentLogs(20),
    };
}

async function runSchedulerTick() {
    if (schedulerRunning) return;
    schedulerRunning = true;
    try {
        const settings = getSignalSettings();
        settlePendingPredictions();

        if (!settings.enabled) {
            return;
        }

        const sock = getConnectedSocket();
        const results = await evaluateWatchlist(settings.interval, {
            maxTwelveDataCalls: 2,
            persist: true,
        });

        // Filter strictly to high-confidence qualifying CALL / PUT signals (top N per minute)
        const qualifying = results
            .filter((r) => (r.signal === 'CALL' || r.signal === 'PUT') && r.confidence >= settings.confidenceThreshold)
            .sort((a, b) => b.confidence - a.confidence)
            .slice(0, settings.maxSignalsPerMinute);

        if (qualifying.length > 0 && sock) {
            await sendToPersonalRecipients(qualifying, sock);
            const bRes = await broadcastSignalsToTarget(qualifying, { sockOverride: sock });
            if (!bRes.ok) {
                logger.warn(`Auto-broadcast skipped: ${bRes.error}`);
            }
        }
    } catch (err) {
        logger.error('Scheduler tick failed', { error: err?.message || String(err) });
    } finally {
        schedulerRunning = false;
    }
}

function startScheduler() {
    if (schedulerTimer) return;
    getDb();
    schedulerTimer = setInterval(() => {
        runSchedulerTick().catch(() => {});
    }, 60 * 1000);
    if (typeof schedulerTimer.unref === 'function') {
        schedulerTimer.unref();
    }
    logger.info('Zaid Prediction Tool v2.0 scheduler initialized (starts paused unless enabled in Settings)');
}

function stopScheduler() {
    if (schedulerTimer) {
        clearInterval(schedulerTimer);
        schedulerTimer = null;
    }
}

function pruneCaches() {
    marketCache.prune();
    pruneOldLogs(14);
}

function getHealthTelemetry() {
    try {
        const settings = getSignalSettings();
        const limiter = twelveDataLimiter.getStats();
        const model = getModelMetadata();
        const storage = getStorageStats();
        return {
            enabled: settings.enabled,
            interval: settings.interval,
            twelveDataConfigured: getEnvStatus().twelveDataConfigured,
            rateLimitUsedPerMin: limiter.usedThisMinute,
            rateLimitCapPerMin: limiter.limitPerMinute,
            modelVersion: model.version,
            matchedCandlesCount: storage.tables.candles_matched,
            predictionsCount: storage.tables.prediction_history,
        };
    } catch (_) {
        return { enabled: false, error: 'unavailable' };
    }
}

module.exports = {
    setSocketProvider,
    addSseClient,
    broadcastSse,
    predictPair,
    evaluateWatchlist,
    retrainEnsemble,
    resolveBroadcastTarget,
    broadcastSignalsToTarget,
    formatSignalCard,
    sendToPersonalRecipients,
    formatMultiSignalDigest,
    getDashboardOverview,
    startScheduler,
    stopScheduler,
    pruneCaches,
    getHealthTelemetry,
};
