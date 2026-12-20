'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { DATA_DIR } = require('../storagePaths');
const { sanitizeMembers } = require('./members');
const { DEFAULT_SIGNAL_SETTINGS, DEFAULT_ACTIVE_PAIR, DEFAULT_CAPTION, clampNumber, getPairConfig, normalizeInterval } = require('./config');

const DB_FILE = path.join(DATA_DIR, 'zaid_predictions.db');
const SETTINGS_KEY = 'broadcast_settings';

let dbInstance = null;

function ensureDir() {
    try {
        if (!fs.existsSync(DATA_DIR)) {
            fs.mkdirSync(DATA_DIR, { recursive: true });
        }
    } catch (_) {}
}

function getDb() {
    if (dbInstance) return dbInstance;
    ensureDir();
    const db = new DatabaseSync(DB_FILE);
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;

        CREATE TABLE IF NOT EXISTS candles_twelvedata (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            symbol TEXT NOT NULL,
            interval TEXT NOT NULL,
            timestamp INTEGER NOT NULL,
            open REAL NOT NULL,
            high REAL NOT NULL,
            low REAL NOT NULL,
            close REAL NOT NULL,
            volume REAL DEFAULT 0,
            fetched_at TEXT NOT NULL,
            UNIQUE(symbol, interval, timestamp)
        );
        CREATE INDEX IF NOT EXISTS idx_td_lookup ON candles_twelvedata(symbol, interval, timestamp DESC);

        CREATE TABLE IF NOT EXISTS candles_yfinance (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            symbol TEXT NOT NULL,
            interval TEXT NOT NULL,
            timestamp INTEGER NOT NULL,
            open REAL NOT NULL,
            high REAL NOT NULL,
            low REAL NOT NULL,
            close REAL NOT NULL,
            volume REAL DEFAULT 0,
            fetched_at TEXT NOT NULL,
            UNIQUE(symbol, interval, timestamp)
        );
        CREATE INDEX IF NOT EXISTS idx_yf_lookup ON candles_yfinance(symbol, interval, timestamp DESC);

        CREATE TABLE IF NOT EXISTS candles_matched (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp INTEGER NOT NULL,
            symbol TEXT NOT NULL,
            interval TEXT NOT NULL,
            td_close REAL,
            yf_close REAL,
            price_diff REAL,
            price_diff_pct REAL,
            consensus_price REAL NOT NULL,
            agreement_flag INTEGER NOT NULL DEFAULT 0,
            reconciled_open REAL NOT NULL,
            reconciled_high REAL NOT NULL,
            reconciled_low REAL NOT NULL,
            reconciled_close REAL NOT NULL,
            reconciled_volume REAL DEFAULT 0,
            updated_at TEXT NOT NULL,
            UNIQUE(symbol, interval, timestamp)
        );
        CREATE INDEX IF NOT EXISTS idx_matched_lookup ON candles_matched(symbol, interval, timestamp DESC);

        CREATE TABLE IF NOT EXISTS api_request_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            request_id TEXT,
            provider TEXT NOT NULL,
            endpoint TEXT NOT NULL,
            symbol TEXT,
            status_code INTEGER,
            latency_ms INTEGER,
            cached_hit INTEGER NOT NULL DEFAULT 0,
            fallback_used INTEGER NOT NULL DEFAULT 0,
            error_message TEXT,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_api_logs_time ON api_request_logs(created_at DESC);

        CREATE TABLE IF NOT EXISTS prediction_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            symbol TEXT NOT NULL,
            otc_label TEXT NOT NULL,
            interval TEXT NOT NULL,
            signal TEXT NOT NULL,
            confidence REAL NOT NULL,
            entry_price REAL NOT NULL,
            exit_price REAL,
            td_yf_agreement REAL,
            price_diff_pct REAL,
            source_mode TEXT,
            model_version TEXT,
            outcome TEXT NOT NULL DEFAULT 'PENDING',
            broadcast_sent INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            settled_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_pred_hist_time ON prediction_history(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_pred_hist_pair ON prediction_history(symbol, interval, created_at DESC);

        CREATE TABLE IF NOT EXISTS signal_kv_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
    `);

    // Safe additive migrations for existing SQLite databases
    try {
        const cols = db.prepare(`PRAGMA table_info(prediction_history)`).all().map((c) => c.name);
        if (!cols.includes('entry_time')) db.exec(`ALTER TABLE prediction_history ADD COLUMN entry_time TEXT`);
        if (!cols.includes('exit_time')) db.exec(`ALTER TABLE prediction_history ADD COLUMN exit_time TEXT`);
        if (!cols.includes('target_exit_price')) db.exec(`ALTER TABLE prediction_history ADD COLUMN target_exit_price REAL`);
    } catch (_) {}

    dbInstance = db;
    return db;
}

function saveCandles(provider, symbol, interval, candles) {
    if (!Array.isArray(candles) || candles.length === 0) return 0;
    const table = provider === 'twelvedata' ? 'candles_twelvedata' : 'candles_yfinance';
    const db = getDb();
    const nowIso = new Date().toISOString();
    const stmt = db.prepare(`
        INSERT INTO ${table} (symbol, interval, timestamp, open, high, low, close, volume, fetched_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(symbol, interval, timestamp) DO UPDATE SET
            open = excluded.open,
            high = excluded.high,
            low = excluded.low,
            close = excluded.close,
            volume = excluded.volume,
            fetched_at = excluded.fetched_at
    `);
    let count = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
        for (const c of candles) {
            if (!c || !Number.isFinite(c.timestamp) || !Number.isFinite(c.close)) continue;
            stmt.run(
                symbol,
                interval,
                Math.floor(c.timestamp),
                Number(c.open ?? c.close),
                Number(c.high ?? c.close),
                Number(c.low ?? c.close),
                Number(c.close),
                Number(c.volume ?? 0),
                nowIso
            );
            count++;
        }
        db.exec('COMMIT');
    } catch (err) {
        try { db.exec('ROLLBACK'); } catch (_) {}
        throw err;
    }
    return count;
}

function getCandles(provider, symbol, interval, limit = 300) {
    const table = provider === 'twelvedata' ? 'candles_twelvedata' : 'candles_yfinance';
    const db = getDb();
    const safeLimit = Math.max(10, Math.min(2000, Number(limit) || 300));
    const rows = db.prepare(`
        SELECT symbol, interval, timestamp, open, high, low, close, volume, fetched_at
        FROM ${table}
        WHERE symbol = ? AND interval = ?
        ORDER BY timestamp DESC
        LIMIT ?
    `).all(symbol, interval, safeLimit);
    return rows.reverse();
}

function saveMatchedCandles(matchedRows) {
    if (!Array.isArray(matchedRows) || matchedRows.length === 0) return 0;
    const db = getDb();
    const nowIso = new Date().toISOString();
    const stmt = db.prepare(`
        INSERT INTO candles_matched (
            timestamp, symbol, interval, td_close, yf_close,
            price_diff, price_diff_pct, consensus_price, agreement_flag,
            reconciled_open, reconciled_high, reconciled_low, reconciled_close, reconciled_volume, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(symbol, interval, timestamp) DO UPDATE SET
            td_close = excluded.td_close,
            yf_close = excluded.yf_close,
            price_diff = excluded.price_diff,
            price_diff_pct = excluded.price_diff_pct,
            consensus_price = excluded.consensus_price,
            agreement_flag = excluded.agreement_flag,
            reconciled_open = excluded.reconciled_open,
            reconciled_high = excluded.reconciled_high,
            reconciled_low = excluded.reconciled_low,
            reconciled_close = excluded.reconciled_close,
            reconciled_volume = excluded.reconciled_volume,
            updated_at = excluded.updated_at
    `);
    let count = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
        for (const m of matchedRows) {
            if (!m || !Number.isFinite(m.timestamp) || !Number.isFinite(m.consensusPrice)) continue;
            stmt.run(
                Math.floor(m.timestamp),
                m.symbol,
                m.interval,
                m.tdClose ?? null,
                m.yfClose ?? null,
                m.priceDiff ?? null,
                m.priceDiffPct ?? null,
                Number(m.consensusPrice),
                m.agreementFlag ? 1 : 0,
                Number(m.open),
                Number(m.high),
                Number(m.low),
                Number(m.close),
                Number(m.volume ?? 0),
                nowIso
            );
            count++;
        }
        db.exec('COMMIT');
    } catch (err) {
        try { db.exec('ROLLBACK'); } catch (_) {}
        throw err;
    }
    return count;
}

function getMatchedCandles(symbol, interval, limit = 300) {
    const db = getDb();
    const safeLimit = Math.max(10, Math.min(2000, Number(limit) || 300));
    const rows = db.prepare(`
        SELECT timestamp, symbol, interval, td_close, yf_close,
               price_diff, price_diff_pct, consensus_price, agreement_flag,
               reconciled_open, reconciled_high, reconciled_low, reconciled_close, reconciled_volume, updated_at
        FROM candles_matched
        WHERE symbol = ? AND interval = ?
        ORDER BY timestamp DESC
        LIMIT ?
    `).all(symbol, interval, safeLimit);
    return rows.reverse();
}

function getAllMatchedCandles(interval = '1m', limitPerPair = 600) {
    const db = getDb();
    return db.prepare(`
        SELECT timestamp, symbol, interval, td_close, yf_close,
               price_diff, price_diff_pct, consensus_price, agreement_flag,
               reconciled_open, reconciled_high, reconciled_low, reconciled_close, reconciled_volume
        FROM candles_matched
        WHERE interval = ?
        ORDER BY symbol ASC, timestamp ASC
        LIMIT ?
    `).all(interval, Math.max(500, limitPerPair * 10));
}

function logApiRequest({ requestId, provider, endpoint, symbol, statusCode, latencyMs, cachedHit, fallbackUsed, errorMessage }) {
    try {
        const db = getDb();
        db.prepare(`
            INSERT INTO api_request_logs (
                request_id, provider, endpoint, symbol, status_code, latency_ms, cached_hit, fallback_used, error_message, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            requestId || null,
            String(provider || 'unknown'),
            String(endpoint || ''),
            symbol || null,
            Number.isFinite(statusCode) ? statusCode : null,
            Number.isFinite(latencyMs) ? Math.round(latencyMs) : null,
            cachedHit ? 1 : 0,
            fallbackUsed ? 1 : 0,
            errorMessage ? String(errorMessage).slice(0, 300) : null,
            new Date().toISOString()
        );
    } catch (_) {}
}

function getApiRequestSummary() {
    const db = getDb();
    const todayPrefix = new Date().toISOString().slice(0, 10) + '%';
    const minuteAgoIso = new Date(Date.now() - 60 * 1000).toISOString();

    const tdMinRow = db.prepare(`
        SELECT COUNT(*) as c FROM api_request_logs
        WHERE provider = 'twelvedata' AND cached_hit = 0 AND created_at >= ?
    `).get(minuteAgoIso);

    const tdDayRow = db.prepare(`
        SELECT COUNT(*) as c FROM api_request_logs
        WHERE provider = 'twelvedata' AND cached_hit = 0 AND created_at LIKE ?
    `).get(todayPrefix);

    const totals = db.prepare(`
        SELECT COUNT(*) as total,
               SUM(CASE WHEN cached_hit = 1 THEN 1 ELSE 0 END) as cache_hits,
               SUM(CASE WHEN fallback_used = 1 THEN 1 ELSE 0 END) as fallbacks
        FROM api_request_logs
        WHERE created_at LIKE ?
    `).get(todayPrefix);

    const recent = db.prepare(`
        SELECT id, request_id, provider, endpoint, symbol, status_code, latency_ms, cached_hit, fallback_used, error_message, created_at
        FROM api_request_logs
        ORDER BY id DESC
        LIMIT 25
    `).all();

    const totalReqs = Number(totals?.total || 0);
    const cacheHits = Number(totals?.cache_hits || 0);

    return {
        tdUsedLastMinuteDb: Number(tdMinRow?.c || 0),
        tdUsedTodayDb: Number(tdDayRow?.c || 0),
        totalRequestsToday: totalReqs,
        cacheHitsToday: cacheHits,
        cacheHitRatioPct: totalReqs > 0 ? Math.round((cacheHits / totalReqs) * 1000) / 10 : 0,
        fallbacksToday: Number(totals?.fallbacks || 0),
        recentLogs: recent,
    };
}

function recordPrediction(pred) {
    const db = getDb();
    const createdAt = pred.createdAt || new Date().toISOString();
    const res = db.prepare(`
        INSERT INTO prediction_history (
            symbol, otc_label, interval, signal, confidence, entry_price, target_exit_price,
            entry_time, exit_time, td_yf_agreement, price_diff_pct, source_mode, model_version, outcome, broadcast_sent, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)
    `).run(
        pred.symbol,
        pred.otcLabel || `${pred.symbol} OTC`,
        pred.interval || '1m',
        pred.signal,
        Number(pred.confidence),
        Number(pred.entryPrice),
        Number.isFinite(Number(pred.targetExitPrice)) ? Number(pred.targetExitPrice) : null,
        pred.entryTime || createdAt,
        pred.exitTime || null,
        pred.agreementScore ?? null,
        pred.priceDiffPct ?? null,
        pred.sourceMode || 'hybrid',
        pred.modelVersion || 'v2.1-confluence',
        pred.broadcastSent ? 1 : 0,
        createdAt
    );
    return Number(res.lastInsertRowid);
}

function markPredictionBroadcasted(id) {
    if (!id) return;
    const db = getDb();
    db.prepare(`UPDATE prediction_history SET broadcast_sent = 1 WHERE id = ?`).run(id);
}

/**
 * Settles PENDING CALL/PUT predictions strictly against the matching expiry candle
 * within a tight tolerance window so stale gaps (weekends/downtime) never distort win rate.
 */
function settlePendingPredictions() {
    const db = getDb();
    const pending = db.prepare(`
        SELECT id, symbol, interval, signal, entry_price, entry_time, exit_time, created_at
        FROM prediction_history
        WHERE outcome = 'PENDING' AND signal IN ('CALL', 'PUT')
        ORDER BY id ASC
        LIMIT 120
    `).all();

    if (pending.length === 0) return 0;

    const updateStmt = db.prepare(`
        UPDATE prediction_history
        SET exit_price = ?, outcome = ?, settled_at = ?
        WHERE id = ?
    `);

    const nowSec = Math.floor(Date.now() / 1000);
    let settled = 0;

    for (const p of pending) {
        const entryMs = new Date(p.entry_time || p.created_at).getTime();
        const expirySec = p.interval === '5m' ? 300 : 60;
        const targetSec = p.exit_time
            ? Math.floor(new Date(p.exit_time).getTime() / 1000)
            : Math.floor(entryMs / 1000) + expirySec;

        if (!Number.isFinite(targetSec) || nowSec < targetSec) continue;

        const maxToleranceSec = expirySec * 3; // strict expiry window
        const targetCandle = db.prepare(`
            SELECT reconciled_close, timestamp
            FROM candles_matched
            WHERE symbol = ? AND interval = ? AND timestamp >= ? AND timestamp <= ?
            ORDER BY timestamp ASC
            LIMIT 1
        `).get(p.symbol, p.interval, targetSec, targetSec + maxToleranceSec);

        if (!targetCandle || !Number.isFinite(targetCandle.reconciled_close)) {
            // Mark very stale unsettled predictions as DRAW/EXPIRED if far past tolerance so they don't clog queue
            if (nowSec > targetSec + Math.max(1800, expirySec * 12)) {
                updateStmt.run(null, 'DRAW', new Date().toISOString(), p.id);
                settled++;
            }
            continue;
        }

        const exitPrice = Number(targetCandle.reconciled_close);
        const entryPrice = Number(p.entry_price);
        let outcome = 'DRAW';
        if (exitPrice > entryPrice) outcome = p.signal === 'CALL' ? 'WIN' : 'LOSS';
        else if (exitPrice < entryPrice) outcome = p.signal === 'PUT' ? 'WIN' : 'LOSS';

        updateStmt.run(exitPrice, outcome, new Date().toISOString(), p.id);
        settled++;
    }

    return settled;
}

function getPredictionHistory({ symbol, limit = 60, signal } = {}) {
    const db = getDb();
    const clauses = [];
    const params = [];
    if (symbol) {
        clauses.push('symbol = ?');
        params.push(symbol);
    }
    if (signal && ['CALL', 'PUT', 'HOLD'].includes(String(signal).toUpperCase())) {
        clauses.push('signal = ?');
        params.push(String(signal).toUpperCase());
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 60));
    params.push(safeLimit);
    return db.prepare(`
        SELECT id, symbol, otc_label, interval, signal, confidence, entry_price, target_exit_price, exit_price,
               entry_time, exit_time, td_yf_agreement, price_diff_pct, source_mode, model_version, outcome, broadcast_sent, created_at, settled_at
        FROM prediction_history
        ${where}
        ORDER BY id DESC
        LIMIT ?
    `).all(...params);
}

function computePerformanceStats(payoutPct = 85) {
    const db = getDb();
    const payout = clampNumber(Number(payoutPct) || 85, 50, 99) / 100;
    const settled = db.prepare(`
        SELECT outcome FROM prediction_history
        WHERE outcome IN ('WIN', 'LOSS', 'DRAW') AND signal IN ('CALL', 'PUT')
        ORDER BY id ASC
    `).all();

    let wins = 0;
    let losses = 0;
    let draws = 0;
    let equity = 0;
    let peak = 0;
    let maxDrawdown = 0;

    for (const row of settled) {
        if (row.outcome === 'WIN') {
            wins++;
            equity += payout;
        } else if (row.outcome === 'LOSS') {
            losses++;
            equity -= 1;
        } else {
            draws++;
        }
        if (equity > peak) peak = equity;
        const dd = peak - equity;
        if (dd > maxDrawdown) maxDrawdown = dd;
    }

    const totalDecided = wins + losses;
    const pendingRow = db.prepare(`SELECT COUNT(*) as c FROM prediction_history WHERE outcome = 'PENDING' AND signal IN ('CALL', 'PUT')`).get();

    return {
        totalTrades: settled.length,
        decidedTrades: totalDecided,
        pendingTrades: Number(pendingRow?.c || 0),
        wins,
        losses,
        draws,
        winRatePct: totalDecided > 0 ? Math.round((wins / totalDecided) * 1000) / 10 : 0,
        payoutPct: Math.round(payout * 100),
        netUnits: Math.round(equity * 100) / 100,
        maxDrawdown: Math.round(maxDrawdown * 100) / 100,
    };
}

function getStorageStats() {
    const db = getDb();
    const tdCandles = Number(db.prepare('SELECT COUNT(*) as c FROM candles_twelvedata').get()?.c || 0);
    const yfCandles = Number(db.prepare('SELECT COUNT(*) as c FROM candles_yfinance').get()?.c || 0);
    const matchedCandles = Number(db.prepare('SELECT COUNT(*) as c FROM candles_matched').get()?.c || 0);
    const apiLogs = Number(db.prepare('SELECT COUNT(*) as c FROM api_request_logs').get()?.c || 0);
    const predictions = Number(db.prepare('SELECT COUNT(*) as c FROM prediction_history').get()?.c || 0);
    let sizeBytes = 0;
    try {
        if (fs.existsSync(DB_FILE)) sizeBytes = fs.statSync(DB_FILE).size;
    } catch (_) {}
    return {
        dbFile: DB_FILE,
        sizeBytes,
        tables: {
            candles_twelvedata: tdCandles,
            candles_yfinance: yfCandles,
            candles_matched: matchedCandles,
            api_request_logs: apiLogs,
            prediction_history: predictions,
        },
    };
}

function getSignalSettings() {
    const db = getDb();
    const row = db.prepare('SELECT value FROM signal_kv_settings WHERE key = ?').get(SETTINGS_KEY);
    if (!row) return { ...DEFAULT_SIGNAL_SETTINGS };
    try {
        const parsed = JSON.parse(row.value);
        const pairCfg = getPairConfig(parsed.activePair || DEFAULT_SIGNAL_SETTINGS.activePair);
        const merged = {
            ...DEFAULT_SIGNAL_SETTINGS,
            ...parsed,
            activePair: pairCfg ? pairCfg.symbol : DEFAULT_ACTIVE_PAIR,
            caption: String(parsed.caption ?? DEFAULT_SIGNAL_SETTINGS.caption ?? DEFAULT_CAPTION).trim() || DEFAULT_CAPTION,
            enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_SIGNAL_SETTINGS.enabled,
            interval: normalizeInterval(parsed.interval || DEFAULT_SIGNAL_SETTINGS.interval),
            confidenceThreshold: clampNumber(Number(parsed.confidenceThreshold ?? DEFAULT_SIGNAL_SETTINGS.confidenceThreshold), 0.52, 0.92),
            payoutPct: clampNumber(Number(parsed.payoutPct ?? DEFAULT_SIGNAL_SETTINGS.payoutPct), 50, 99),
            cooldownMinutes: clampNumber(Math.round(Number(parsed.cooldownMinutes ?? DEFAULT_SIGNAL_SETTINGS.cooldownMinutes)), 1, 60),
            maxSignalsPerMinute: clampNumber(Math.round(Number(parsed.maxSignalsPerMinute ?? DEFAULT_SIGNAL_SETTINGS.maxSignalsPerMinute)), 1, 8),
        };
        delete merged.telegramEnabled;
        delete merged.extraRecipients;
        merged.members = sanitizeMembers(Array.isArray(parsed.members) ? parsed.members : DEFAULT_SIGNAL_SETTINGS.members);
        merged.strongThreshold = clampNumber(Number(merged.strongThreshold), 0.60, 0.95);
        merged.memberBatchMinutes = clampNumber(Math.round(Number(merged.memberBatchMinutes)), 1, 60);
        merged.memberBatchSize = clampNumber(Math.round(Number(merged.memberBatchSize)), 1, 5);
        return merged;
    } catch (_) {
        return { ...DEFAULT_SIGNAL_SETTINGS };
    }
}

function saveSignalSettings(patch = {}) {
    const current = getSignalSettings();
    const next = {
        ...current,
        ...patch,
    };
    const pairCfg = getPairConfig(next.activePair || DEFAULT_ACTIVE_PAIR);
    next.activePair = pairCfg ? pairCfg.symbol : DEFAULT_ACTIVE_PAIR;
    next.caption = String(next.caption ?? DEFAULT_CAPTION).trim().slice(0, 120) || DEFAULT_CAPTION;
    next.enabled = Boolean(next.enabled);
    next.interval = normalizeInterval(next.interval);
    next.confidenceThreshold = clampNumber(Number(next.confidenceThreshold), 0.52, 0.92);
    next.payoutPct = clampNumber(Number(next.payoutPct), 50, 99);
    next.cooldownMinutes = clampNumber(Math.round(Number(next.cooldownMinutes)), 1, 60);
    next.maxSignalsPerMinute = clampNumber(Math.round(Number(next.maxSignalsPerMinute)), 1, 8);
    next.targetInput = String(next.targetInput || DEFAULT_SIGNAL_SETTINGS.targetInput).trim();
    next.resolvedJid = String(next.resolvedJid || '').trim();
    next.targetName = String(next.targetName || '').trim();
    next.targetType = next.resolvedJid.endsWith('@g.us') || next.targetInput.endsWith('@g.us') ? 'group' : 'channel';
    delete next.telegramEnabled;
    delete next.extraRecipients;
    next.members = sanitizeMembers(next.members);
    next.strongThreshold = clampNumber(Number(next.strongThreshold), 0.60, 0.95);
    next.memberBatchMinutes = clampNumber(Math.round(Number(next.memberBatchMinutes)), 1, 60);
    next.memberBatchSize = clampNumber(Math.round(Number(next.memberBatchSize)), 1, 5);

    const db = getDb();
    db.prepare(`
        INSERT INTO signal_kv_settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(SETTINGS_KEY, JSON.stringify(next), new Date().toISOString());

    return next;
}

function csvEscape(val) {
    if (val === null || val === undefined) return '';
    const s = String(val);
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
}

function exportPredictionsCsv(limit = 500) {
    const rows = getPredictionHistory({ limit });
    const headers = ['id', 'symbol', 'otc_label', 'interval', 'signal', 'confidence', 'entry_price', 'target_exit_price', 'exit_price', 'entry_time', 'exit_time', 'td_yf_agreement', 'price_diff_pct', 'source_mode', 'model_version', 'outcome', 'broadcast_sent', 'created_at', 'settled_at'];
    const lines = [headers.join(',')];
    for (const r of rows) {
        lines.push(headers.map((h) => csvEscape(r[h])).join(','));
    }
    return lines.join('\n');
}

function exportMatchedCandlesCsv(symbol, interval = '1m', limit = 500) {
    const normInterval = normalizeInterval(interval);
    const rows = symbol
        ? getMatchedCandles(symbol, normInterval, limit)
        : getAllMatchedCandles(normInterval, Math.max(50, Math.min(2000, Number(limit) || 500)));
    const headers = ['timestamp', 'symbol', 'interval', 'td_close', 'yf_close', 'price_diff', 'price_diff_pct', 'consensus_price', 'agreement_flag', 'reconciled_open', 'reconciled_high', 'reconciled_low', 'reconciled_close', 'reconciled_volume', 'updated_at'];
    const lines = [headers.join(',')];
    for (const r of rows) {
        lines.push(headers.map((h) => csvEscape(r[h])).join(','));
    }
    return lines.join('\n');
}

function pruneOldLogs(maxDays = 14) {
    try {
        const db = getDb();
        const cutoffIso = new Date(Date.now() - maxDays * 24 * 60 * 60 * 1000).toISOString();
        db.prepare('DELETE FROM api_request_logs WHERE created_at < ?').run(cutoffIso);
    } catch (_) {}
}

function closeDb() {
    if (dbInstance) {
        try {
            dbInstance.close();
        } catch (_) {}
        dbInstance = null;
    }
}

module.exports = {
    DB_FILE,
    getDb,
    saveCandles,
    getCandles,
    saveMatchedCandles,
    getMatchedCandles,
    getAllMatchedCandles,
    logApiRequest,
    getApiRequestSummary,
    recordPrediction,
    markPredictionBroadcasted,
    settlePendingPredictions,
    getPredictionHistory,
    computePerformanceStats,
    getStorageStats,
    getSignalSettings,
    saveSignalSettings,
    exportPredictionsCsv,
    exportMatchedCandlesCsv,
    pruneOldLogs,
    closeDb,
};
