'use strict';

const {
    WATCHLIST_PAIRS,
    DEFAULT_ACTIVE_PAIR,
    DEFAULT_CAPTION,
    DISCLAIMER,
    STRICT_PAIR_RULES,
    getPairConfig,
    normalizeInterval,
    getEnvStatus,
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
const {
    trainEnsembleFromCandlesByPair,
    computeTargetExitPrice,
    predictSignal,
    getModelMetadata,
} = require('./mlEngine');
const { confirmSignal } = require('./aiConfirm');
const { parseChannelIdentifier } = require('../channelReactService');
const logger = require('./logger');

const latestSnapshots = new Map(); // key: `${symbol}:${interval}` -> full snapshot
const lastBroadcastByPair = new Map(); // key: symbol -> { atMs, direction }
const sseClients = new Set();

let schedulerTimer = null;
let warmupDone = false;
let warmupRunning = false;
let schedulerRunning = false;
let tdRoundRobinIdx = 0;
let lastCycleAt = null;
let lastBroadcastAt = null;
let lastBroadcastSummary = null;
let lastRetrainAt = 0;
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

function formatClock(tsMs) {
    const d = new Date(tsMs);
    const tz = process.env.TIMEZONE || 'Asia/Karachi';
    try {
        return new Intl.DateTimeFormat('en-GB', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
            timeZone: tz,
        }).format(d);
    } catch (_) {
        return d.toISOString().slice(11, 19);
    }
}

function computeEntryExitWindow(interval = '1m', nowMs = Date.now()) {
    const stepMs = normalizeInterval(interval) === '5m' ? 5 * 60 * 1000 : 60 * 1000;
    const entryMs = Math.floor(nowMs / 1000) * 1000;
    const exitMs = entryMs + stepMs;
    return {
        entryTime: new Date(entryMs).toISOString(),
        exitTime: new Date(exitMs).toISOString(),
        entryTimeLabel: formatClock(entryMs),
        exitTimeLabel: formatClock(exitMs),
    };
}

/**
 * Formats a concise, zero-clutter WhatsApp signal message matching the user's exact layout:
 *
 * GBP/USD SIGNAL
 * 🟢 UP
 * Entry: 1.26450 (20:55:00)
 * Exit: 1.26512 (20:56:00)
 * Powered By ZAID LTD.
 */
function formatSignalCard(pred, settingsOverride = null) {
    const settings = settingsOverride || getSignalSettings();
    const pair = getPairConfig(pred.symbol);
    const symbolLabel = pair ? pair.symbol : String(pred.symbol || DEFAULT_ACTIVE_PAIR).replace(/\s*OTC$/i, '');
    const decimals = pair ? pair.decimals : 5;
    const caption = String(settings.caption || DEFAULT_CAPTION).trim() || DEFAULT_CAPTION;

    const isUp = pred.signal === 'CALL' || (pred.signal === 'HOLD' && Number(pred.probUp) >= Number(pred.probDown));
    const dirLine = pred.signal === 'HOLD'
        ? (isUp ? '🟢 UP (WAIT)' : '🔴 DOWN (WAIT)')
        : (isUp ? '🟢 UP' : '🔴 DOWN');

    const win = pred.entryTimeLabel && pred.exitTimeLabel
        ? { entryTimeLabel: pred.entryTimeLabel, exitTimeLabel: pred.exitTimeLabel }
        : computeEntryExitWindow(pred.interval || settings.interval, Date.parse(pred.entryTime || pred.timestamp || '') || Date.now());

    const entryPriceStr = formatPrice(pred.entryPrice, decimals);
    const computedExit = Number.isFinite(Number(pred.targetExitPrice))
        ? Number(pred.targetExitPrice)
        : computeTargetExitPrice(pred.entryPrice, isUp ? 'CALL' : 'PUT', pred.indicators, pred.interval || settings.interval, decimals);
    const exitPriceStr = formatPrice(computedExit, decimals);

    return [
        `${symbolLabel} SIGNAL`,
        dirLine,
        `Entry: ${entryPriceStr} (${win.entryTimeLabel})`,
        `Exit: ${exitPriceStr} (${win.exitTimeLabel})`,
        caption,
    ].join('\n');
}

function formatMultiSignalDigest(signals, settingsOverride = null) {
    const settings = settingsOverride || getSignalSettings();
    return signals.map((s) => formatSignalCard(s, settings)).join('\n\n');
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
        warning: sock
            ? 'Could not resolve channel JID right now. Verify the linked number owns or can view this channel.'
            : 'Link a WhatsApp session to auto-resolve the channel JID.',
    };
}

/**
 * Predicts a single Forex pair, computes exact Entry/Exit timestamps & ATR exit target,
 * and saves matched candles + prediction row to SQLite.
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

    // AI second opinion: can only veto a signal the engine already produced (needs GEMINI_API_KEY)
    let ai = null;
    if (modelOut.signal !== 'HOLD') {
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
    const entryPrice = Number(latestCandle.consensusPrice ?? latestCandle.close);
    const targetDir = modelOut.signal === 'HOLD'
        ? (modelOut.probUp >= modelOut.probDown ? 'CALL' : 'PUT')
        : modelOut.signal;
    const targetExitPrice = computeTargetExitPrice(entryPrice, targetDir, latestIndicators, interval, pair.decimals);
    const win = computeEntryExitWindow(interval, Date.now());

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
        confluence: modelOut.confluence || null,
        entryPrice,
        targetExitPrice,
        entryTime: win.entryTime,
        exitTime: win.exitTime,
        entryTimeLabel: win.entryTimeLabel,
        exitTimeLabel: win.exitTimeLabel,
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
 * Evaluates all 8 watchlist pairs while prioritizing the active broadcast pair for Twelve Data quota.
 */
async function evaluateWatchlist(intervalOverride = null, options = {}) {
    const settings = getSignalSettings();
    const interval = normalizeInterval(intervalOverride || settings.interval);
    const results = [];

    const tdQuotaThisCycle = Math.min(
        options.maxTwelveDataCalls ?? 3,
        Math.max(0, 7 - twelveDataLimiter.getStats().usedThisMinute)
    );
    const tdChosen = new Set();
    if (tdQuotaThisCycle > 0) {
        tdChosen.add(settings.activePair);
    }
    for (let k = 0; k < tdQuotaThisCycle - 1; k++) {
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
 * Broadcasts compact UP/DOWN signals to the configured WhatsApp Channel or Group.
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

    const messageText = signals.length === 1
        ? formatSignalCard(signals[0], settings)
        : formatMultiSignalDigest(signals, settings);

    await sock.sendMessage(targetJid, {
        text: messageText,
        _skipLegacySanitize: true,
        _skipAutoCaption: true,
    });

    const nowMs = Date.now();
    if (!isTest) {
        for (const s of signals) {
            if (s.predictionId) markPredictionBroadcasted(s.predictionId);
            lastBroadcastByPair.set(s.symbol, { atMs: nowMs, direction: s.signal });
        }
    }

    lastBroadcastAt = new Date(nowMs).toISOString();
    lastBroadcastSummary = {
        targetJid,
        count: signals.length,
        symbols: signals.map((s) => s.symbol),
        isTest,
        at: lastBroadcastAt,
    };

    return { ok: true, targetJid, count: signals.length, at: lastBroadcastAt, messageText };
}

function pipSizeFor(decimals) {
    return decimals >= 5 ? 0.0001 : 0.01;
}

/** Rich card (strength, points, target/invalidation, AI verdict) used for direct personal sends. */
function formatDetailedSignalCard(pred) {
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

const memberDelivery = new Map(); // number -> { at, ok, detail, kind }
let memberBuffer = []; // recent CALL/PUT predictions awaiting the periodic digest
let lastBatchAt = Date.now();

function getMemberDelivery() {
    return Object.fromEntries(memberDelivery);
}

/** Resolves the real WhatsApp JID (verifies the number is registered), falling back to the plain JID. */
async function resolveMemberJid(sock, number) {
    try {
        if (typeof sock.onWhatsApp === 'function') {
            const res = await sock.onWhatsApp(`${number}@s.whatsapp.net`);
            const hit = Array.isArray(res) ? res[0] : null;
            if (hit && hit.exists === false) return { jid: null, reason: 'Number is not on WhatsApp' };
            if (hit && hit.jid) return { jid: hit.jid };
        }
    } catch (_) {}
    return { jid: `${number}@s.whatsapp.net` };
}

async function sendTextToMember(sock, member, text, kind) {
    const { jid, reason } = await resolveMemberJid(sock, member.number);
    if (!jid) {
        memberDelivery.set(member.number, { at: new Date().toISOString(), ok: false, detail: reason, kind });
        return false;
    }
    try {
        await sock.sendMessage(jid, { text, _skipLegacySanitize: true, _skipAutoCaption: true });
        memberDelivery.set(member.number, { at: new Date().toISOString(), ok: true, detail: 'Delivered', kind });
        return true;
    } catch (err) {
        logger.warn('Member signal send failed', { to: member.number, error: err?.message });
        memberDelivery.set(member.number, { at: new Date().toISOString(), ok: false, detail: err?.message || 'Send failed', kind });
        return false;
    }
}

function formatBatchDigest(signals, minutes) {
    const blocks = signals.map((p, i) => {
        const pair = getPairConfig(p.symbol);
        const decimals = pair ? pair.decimals : 5;
        const up = p.signal === 'CALL';
        const expiry = p.interval === '5m' ? '5 min' : '1 min';
        return [
            `${i + 1}. *${p.otcLabel || p.symbol}* — ${up ? '🟢 UP ⬆️' : '🔴 DOWN ⬇️'}`,
            `   Entry ${formatPrice(p.entryPrice, decimals)} · Expiry ${expiry} · Strength ${p.confidencePct}%`,
        ].join('\n');
    });
    return [
        `*ZAID SIGNALS — best ${signals.length} of last ${minutes} min*`,
        '',
        blocks.join('\n\n'),
        '',
        '_Small stake, strict money management. Not financial advice._',
    ].join('\n');
}

/**
 * Delivers one message (built by `build`) to every enabled member whose mode accepts `kind` ('strong' | 'batch').
 */
async function sendToMembers(sock, kind, text) {
    const settings = getSignalSettings();
    const targets = (settings.members || []).filter(
        (m) => m.enabled && (m.mode === 'both' || m.mode === kind),
    );
    let sent = 0;
    for (const m of targets) {
        if (await sendTextToMember(sock, m, text, kind)) sent++;
    }
    return { targets: targets.length, sent };
}

/**
 * Member delivery for one scheduler tick:
 *  - strong signals go out immediately (every minute if needed)
 *  - every memberBatchMinutes the best memberBatchSize not-yet-sent signals go out as one digest
 */
async function deliverToMembers(preds, sock) {
    const settings = getSignalSettings();
    if (!sock || !(settings.members || []).some((m) => m.enabled)) return;
    const now = Date.now();

    for (const pred of preds) {
        if (pred.signal !== 'CALL' && pred.signal !== 'PUT') continue;
        const entry = { pred, at: now, sentStrong: false };
        if (pred.confidence >= settings.strongThreshold) {
            const r = await sendToMembers(sock, 'strong', formatDetailedSignalCard(pred));
            entry.sentStrong = r.sent > 0;
            logger.info(`Strong ${pred.symbol} ${pred.signal} ${pred.confidencePct}% -> ${r.sent}/${r.targets} members`);
        }
        memberBuffer.push(entry);
    }
    memberBuffer = memberBuffer.filter((e) => now - e.at < 15 * 60 * 1000);

    const windowMs = settings.memberBatchMinutes * 60 * 1000;
    if (now - lastBatchAt >= windowMs) {
        const since = lastBatchAt;
        lastBatchAt = now;
        const best = new Map();
        for (const e of memberBuffer) {
            if (e.sentStrong || e.at < since) continue;
            const key = `${e.pred.symbol}:${e.pred.signal}`;
            if (!best.has(key) || e.pred.confidence > best.get(key).pred.confidence) best.set(key, e);
        }
        const top = [...best.values()]
            .sort((a, b) => b.pred.confidence - a.pred.confidence)
            .slice(0, settings.memberBatchSize)
            .map((e) => e.pred);
        if (top.length > 0) {
            const r = await sendToMembers(sock, 'batch', formatBatchDigest(top, settings.memberBatchMinutes));
            logger.info(`Member digest (${top.length} signals) -> ${r.sent}/${r.targets} members`);
        }
    }
}

function formatMinutePack(preds) {
    const settings = getSignalSettings();
    const lines = preds.map((p, i) => {
        const pair = getPairConfig(p.symbol);
        const decimals = pair ? pair.decimals : 5;
        const isUp = p.signal === 'CALL' || (p.signal === 'HOLD' && Number(p.probUp) >= Number(p.probDown));
        const weak = p.signal === 'HOLD' ? ' (weak)' : '';
        const win = p.entryTimeLabel && p.exitTimeLabel
            ? p
            : computeEntryExitWindow(p.interval || settings.interval);
        const exitPrice = Number.isFinite(Number(p.targetExitPrice))
            ? Number(p.targetExitPrice)
            : computeTargetExitPrice(p.entryPrice, isUp ? 'CALL' : 'PUT', p.indicators, p.interval || settings.interval, decimals);
        return [
            `${i + 1}. *${p.symbol}*  ${isUp ? '🟢 UP' : '🔴 DOWN'}${weak}  ${p.confidencePct}%`,
            `   Entry ${formatPrice(p.entryPrice, decimals)} (${win.entryTimeLabel}) → Exit ${formatPrice(exitPrice, decimals)} (${win.exitTimeLabel})`,
        ].join('\n');
    });
    const caption = String(settings.caption || DEFAULT_CAPTION).trim() || DEFAULT_CAPTION;
    return [`*SIGNALS · ${preds.length} pairs · ${formatClock(Date.now())}*`, '', lines.join('\n\n'), '', caption].join('\n');
}

/** Every-minute pack: one signal per pair (all 8), sent to members in mode 'all'. */
async function sendMinutePack(sock) {
    const settings = getSignalSettings();
    const targets = (settings.members || []).filter((m) => m.enabled && m.mode === 'all');
    if (!sock || targets.length === 0) return { sent: 0, targets: 0 };
    const preds = await evaluateWatchlist(settings.interval, { maxTwelveDataCalls: 2, persist: false });
    if (preds.length === 0) return { sent: 0, targets: targets.length };
    preds.sort((a, b) => b.confidence - a.confidence);
    const text = formatMinutePack(preds);
    let sent = 0;
    for (const m of targets) {
        if (await sendTextToMember(sock, m, text, 'minute')) sent++;
    }
    logger.info(`Minute pack (${preds.length} signals) -> ${sent}/${targets.length} members`);
    return { sent, targets: targets.length };
}

async function sendTestToMember(number) {
    const sock = getConnectedSocket();
    if (!sock) return { ok: false, error: 'No connected WhatsApp session.' };
    const { normalizeNumber } = require('./members');
    const digits = normalizeNumber(number);
    if (!digits) return { ok: false, error: 'Invalid phone number.' };
    const settings = getSignalSettings();
    const pred = await predictPair(settings.activePair, settings.interval, { useTwelveData: false, persist: false });
    const ok = await sendTextToMember(
        sock,
        { number: digits },
        `*[TEST]*\n${formatDetailedSignalCard(pred)}`,
        'test',
    );
    const detail = memberDelivery.get(digits)?.detail;
    return ok ? { ok: true } : { ok: false, error: detail || 'Send failed' };
}

/**
 * Retrains the depth-2 RF + GBDT ensemble strictly chronologically using Yahoo historical backfill
 * combined with all stored matched candles in SQLite (zero Twelve Data quota consumed).
 */
async function retrainEnsemble(intervalOverride = null, options = {}) {
    const settings = getSignalSettings();
    const interval = normalizeInterval(intervalOverride || settings.interval);
    const candlesByPair = {};

    const pairsToTrain = options.activePairOnly
        ? WATCHLIST_PAIRS.filter((p) => p.symbol === settings.activePair)
        : WATCHLIST_PAIRS;

    for (const pair of pairsToTrain) {
        try {
            await fetchYahooCandles(pair.symbol, interval, {
                range: interval === '5m' ? '1mo' : '5d',
                historical: true,
            });
        } catch (err) {
            logger.warn(`Backfill skipped for ${pair.symbol}: ${err?.message || err}`);
        }
    }

    for (const pair of pairsToTrain) {
        try {
            const { candles } = await syncAndMatchPair(pair.symbol, interval, {
                useTwelveData: false,
            });
            candlesByPair[pair.symbol] = candles;
        } catch (_) {}
    }

    if (!options.activePairOnly) {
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
    }

    const result = trainEnsembleFromCandlesByPair(candlesByPair, {
        horizon: 1,
        confidenceThreshold: settings.confidenceThreshold,
        payoutPct: settings.payoutPct,
    });

    if (result.trained) {
        lastRetrainAt = Date.now();
    }

    broadcastSse('update', getDashboardOverview(interval));
    return result;
}

function canBroadcastWithCooldown(symbol, direction, cooldownMinutes = 3) {
    const prev = lastBroadcastByPair.get(symbol);
    if (!prev) return true;
    const elapsedMs = Date.now() - prev.atMs;
    const cooldownMs = Math.max(1, Number(cooldownMinutes) || 3) * 60 * 1000;
    if (elapsedMs < cooldownMs) return false;
    return true;
}

function getDashboardOverview(intervalOverride = null) {
    getDb();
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
            isActiveBroadcastPair: p.symbol === settings.activePair,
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
            activePair: settings.activePair,
            warmupDone,
            whatsappConnected: Boolean(getConnectedSocket()),
            lastCycleAt,
            lastBroadcastAt,
            lastBroadcastSummary,
        },
        logs: logger.getRecentLogs(20),
    };
}

async function ensureModelWarmup(settings) {
    if (warmupRunning) return;
    const meta = getModelMetadata();
    const stale = Date.now() - lastRetrainAt > 6 * 60 * 60 * 1000;
    if (meta.loaded && !stale && warmupDone) return;

    warmupRunning = true;
    try {
        logger.info(`Warming up prediction model on ${settings.activePair} (${settings.interval}) historical data...`);
        await retrainEnsemble(settings.interval, { activePairOnly: false });
        warmupDone = true;
    } catch (err) {
        logger.warn(`Model warmup deferred: ${err?.message || err}`);
    } finally {
        warmupRunning = false;
    }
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

        // Automatically warm up and train the depth-2 ensemble in the background (uses Yahoo backfill only)
        if (!warmupDone || (!getModelMetadata().loaded && !warmupRunning)) {
            await ensureModelWarmup(settings);
        }

        const sock = getConnectedSocket();

        // Focus live prediction & Twelve Data budget on the configured active pair (default: GBP/USD)
        const activePred = await predictPair(settings.activePair, settings.interval, {
            useTwelveData: true,
            persist: true,
            tdFailFastMs: 9000,
        });

        lastCycleAt = new Date().toISOString();
        broadcastSse('update', getDashboardOverview(settings.interval));

        const qualifies =
            (activePred.signal === 'CALL' || activePred.signal === 'PUT') &&
            activePred.confidence >= settings.confidenceThreshold &&
            canBroadcastWithCooldown(activePred.symbol, activePred.signal, settings.cooldownMinutes);

        // Members: strong signals instantly + 5-minute best-N digest, for the active pair and strict pairs (USD/CAD)
        if (sock) {
            const memberPreds = [activePred];
            for (const sym of settings.strictPairs || []) {
                if (sym === activePred.symbol) continue;
                try {
                    memberPreds.push(await predictPair(sym, settings.interval, { useTwelveData: false, persist: true }));
                } catch (err) {
                    logger.warn(`Member prediction failed for ${sym}`, { error: err?.message });
                }
            }
            await deliverToMembers(memberPreds, sock).catch((err) => logger.warn('Member delivery failed', { error: err?.message }));
        }

        if (sock) {
            await sendMinutePack(sock).catch((err) => logger.warn('Minute pack failed', { error: err?.message }));
        }

        if (qualifies && sock) {
            const bRes = await broadcastSignalsToTarget([activePred], { sockOverride: sock });
            if (!bRes.ok) {
                logger.warn(`Auto-broadcast skipped: ${bRes.error}`);
            } else {
                logger.info(`Auto-broadcasted ${activePred.symbol} ${activePred.signal} (${activePred.confidencePct}%) to ${bRes.targetJid}`);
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
    const settings = getSignalSettings();
    schedulerTimer = setInterval(() => {
        runSchedulerTick().catch(() => {});
    }, 60 * 1000);
    if (typeof schedulerTimer.unref === 'function') {
        schedulerTimer.unref();
    }
    // Kick off non-blocking warmup shortly after startup so predictions don't sit on cold fallback
    setTimeout(() => {
        if (getSignalSettings().enabled) {
            ensureModelWarmup(getSignalSettings()).catch(() => {});
        }
    }, 4000).unref?.();
    logger.info(
        `Zaid Prediction Tool scheduler active (enabled=${settings.enabled}, pair=${settings.activePair}, interval=${settings.interval})`
    );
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
            activePair: settings.activePair,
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
    computeEntryExitWindow,
    canBroadcastWithCooldown,
    formatSignalCard,
    formatDetailedSignalCard,
    formatBatchDigest,
    formatMinutePack,
    sendMinutePack,
    deliverToMembers,
    sendTestToMember,
    getMemberDelivery,
    formatMultiSignalDigest,
    getDashboardOverview,
    startScheduler,
    stopScheduler,
    pruneCaches,
    getHealthTelemetry,
};
