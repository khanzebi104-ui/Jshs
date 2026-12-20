'use strict';

const express = require('express');
const { WATCHLIST_PAIRS, getPairConfig, normalizeInterval } = require('./config');
const {
    getSignalSettings,
    saveSignalSettings,
    getPredictionHistory,
    exportPredictionsCsv,
    exportMatchedCandlesCsv,
} = require('./database');
const {
    addSseClient,
    predictPair,
    evaluateWatchlist,
    retrainEnsemble,
    resolveBroadcastTarget,
    broadcastSignalsToTarget,
    getDashboardOverview,
    broadcastSse,
    sendTestToMember,
    getMemberDelivery,
} = require('./service');
const { sanitizeMembers } = require('./members');
const logger = require('./logger');

function normalizeRouteSymbol(raw) {
    const decoded = decodeURIComponent(String(raw || '')).replace(/-/g, '/').trim();
    const pair = getPairConfig(decoded);
    return pair ? pair.symbol : decoded.toUpperCase();
}

function createSignalsRouter() {
    const router = express.Router();

    router.get('/overview', (req, res) => {
        try {
            const interval = req.query.interval ? normalizeInterval(req.query.interval) : null;
            return res.json({ success: true, ...getDashboardOverview(interval) });
        } catch (err) {
            logger.error('GET /api/signals/overview failed', { error: err?.message || String(err) });
            return res.status(500).json({ success: false, error: err?.message || 'Failed to load signals overview' });
        }
    });

    router.get('/stream', (req, res) => {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        if (typeof res.flushHeaders === 'function') res.flushHeaders();

        const interval = req.query.interval ? normalizeInterval(req.query.interval) : null;
        try {
            res.write(`event: update\ndata: ${JSON.stringify(getDashboardOverview(interval))}\n\n`);
        } catch (_) {}

        const remove = addSseClient(res);
        const heartbeat = setInterval(() => {
            try {
                res.write(': ping\n\n');
            } catch (_) {
                clearInterval(heartbeat);
                remove();
            }
        }, 25000);
        if (typeof heartbeat.unref === 'function') heartbeat.unref();

        req.on('close', () => {
            clearInterval(heartbeat);
            remove();
        });
    });

    router.get('/pair/:symbol', async (req, res) => {
        try {
            const symbol = normalizeRouteSymbol(req.params.symbol);
            const pair = getPairConfig(symbol);
            if (!pair) {
                return res.status(400).json({
                    success: false,
                    error: `Unsupported symbol "${symbol}". Choose one of: ${WATCHLIST_PAIRS.map((p) => p.symbol).join(', ')}`,
                });
            }
            const interval = req.query.interval ? normalizeInterval(req.query.interval) : null;
            const forceRefresh = req.query.refresh === 'true';
            const data = await predictPair(pair.symbol, interval, {
                forceRefresh,
                useTwelveData: true,
                persist: req.query.persist !== 'false',
            });
            broadcastSse('update', getDashboardOverview(interval));
            return res.json({ success: true, pair: data });
        } catch (err) {
            logger.error('GET /api/signals/pair failed', { error: err?.message || String(err) });
            return res.status(500).json({ success: false, error: err?.message || 'Failed to analyze pair' });
        }
    });

    router.post('/scan', async (req, res) => {
        try {
            const interval = req.body?.interval ? normalizeInterval(req.body.interval) : null;
            const results = await evaluateWatchlist(interval, {
                maxTwelveDataCalls: 3,
                forceRefresh: Boolean(req.body?.forceRefresh),
                persist: true,
            });
            return res.json({
                success: true,
                count: results.length,
                results,
                overview: getDashboardOverview(interval),
            });
        } catch (err) {
            logger.error('POST /api/signals/scan failed', { error: err?.message || String(err) });
            return res.status(500).json({ success: false, error: err?.message || 'Watchlist scan failed' });
        }
    });

    router.post('/retrain', async (req, res) => {
        try {
            const interval = req.body?.interval ? normalizeInterval(req.body.interval) : null;
            const outcome = await retrainEnsemble(interval);
            return res.json({
                success: true,
                ...outcome,
                overview: getDashboardOverview(interval),
            });
        } catch (err) {
            logger.error('POST /api/signals/retrain failed', { error: err?.message || String(err) });
            return res.status(500).json({ success: false, error: err?.message || 'Model retraining failed' });
        }
    });

    router.get('/history', (req, res) => {
        try {
            const symbol = req.query.symbol ? normalizeRouteSymbol(req.query.symbol) : undefined;
            const signal = req.query.signal ? String(req.query.signal).toUpperCase() : undefined;
            const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 60));
            return res.json({
                success: true,
                history: getPredictionHistory({ symbol, signal, limit }),
            });
        } catch (err) {
            return res.status(500).json({ success: false, error: err?.message || 'Failed to load history' });
        }
    });

    router.get('/export', (req, res) => {
        try {
            const type = String(req.query.type || 'predictions').toLowerCase();
            if (type === 'candles') {
                const symbol = normalizeRouteSymbol(req.query.symbol || 'EUR/USD');
                const interval = normalizeInterval(req.query.interval || '1m');
                const csv = exportMatchedCandlesCsv(symbol, interval, 1000);
                const fileName = `zaid_matched_${symbol.replace('/', '')}_${interval}.csv`;
                res.setHeader('Content-Type', 'text/csv; charset=utf-8');
                res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
                return res.send(csv);
            }
            const csv = exportPredictionsCsv(1000);
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', 'attachment; filename="zaid_prediction_history.csv"');
            return res.send(csv);
        } catch (err) {
            return res.status(500).json({ success: false, error: err?.message || 'CSV export failed' });
        }
    });

    router.get('/settings', (_req, res) => {
        try {
            const overview = getDashboardOverview();
            return res.json({
                success: true,
                settings: overview.settings,
                delivery: getMemberDelivery(),
                envStatus: overview.envStatus,
                scheduler: overview.scheduler,
            });
        } catch (err) {
            return res.status(500).json({ success: false, error: err?.message || 'Failed to load settings' });
        }
    });

    router.post('/resolve-target', async (req, res) => {
        try {
            const result = await resolveBroadcastTarget(req.body?.targetInput);
            if (!result.ok) {
                return res.status(400).json({ success: false, ...result });
            }
            return res.json({ success: true, ...result });
        } catch (err) {
            return res.status(500).json({ success: false, error: err?.message || 'Target resolution failed' });
        }
    });

    router.post('/settings', async (req, res) => {
        try {
            const body = req.body || {};
            const current = getSignalSettings();
            const patch = {};

            if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
            if (body.activePair) {
                const pairCfg = getPairConfig(body.activePair);
                if (!pairCfg) {
                    return res.status(400).json({
                        success: false,
                        error: `Unsupported pair "${body.activePair}". Choose one of: ${WATCHLIST_PAIRS.map((p) => p.symbol).join(', ')}`,
                    });
                }
                patch.activePair = pairCfg.symbol;
            }
            if (typeof body.caption === 'string') {
                patch.caption = body.caption.trim().slice(0, 120) || 'Powered By ZAID LTD.';
            }
            if (body.interval) patch.interval = normalizeInterval(body.interval);
            if (body.confidenceThreshold !== undefined) {
                const rawThr = Number(body.confidenceThreshold);
                patch.confidenceThreshold = rawThr > 1 ? rawThr / 100 : rawThr;
            }
            if (body.payoutPct !== undefined) patch.payoutPct = Number(body.payoutPct);
            if (body.cooldownMinutes !== undefined) patch.cooldownMinutes = Number(body.cooldownMinutes);
            if (Array.isArray(body.members)) patch.members = sanitizeMembers(body.members);
            if (body.strongThreshold !== undefined) {
                const t = Number(body.strongThreshold);
                patch.strongThreshold = t > 1 ? t / 100 : t;
            }
            if (body.memberBatchMinutes !== undefined) patch.memberBatchMinutes = Number(body.memberBatchMinutes);
            if (body.memberBatchSize !== undefined) patch.memberBatchSize = Number(body.memberBatchSize);
            if (body.maxSignalsPerMinute !== undefined) patch.maxSignalsPerMinute = Number(body.maxSignalsPerMinute);

            if (typeof body.targetInput === 'string' && body.targetInput.trim()) {
                const trimmed = body.targetInput.trim();
                const resolved = await resolveBroadcastTarget(trimmed);
                if (!resolved.ok) {
                    return res.status(400).json({ success: false, error: resolved.error });
                }
                patch.targetInput = resolved.targetInput;
                patch.resolvedJid = resolved.resolvedJid || (trimmed === current.targetInput ? current.resolvedJid : '');
                patch.targetType = resolved.targetType;
                patch.targetName = resolved.targetName || current.targetName;
            }

            const updated = saveSignalSettings(patch);
            const overview = getDashboardOverview(updated.interval);
            broadcastSse('update', overview);
            return res.json({
                success: true,
                settings: updated,
                delivery: getMemberDelivery(),
                envStatus: overview.envStatus,
                scheduler: overview.scheduler,
            });
        } catch (err) {
            logger.error('POST /api/signals/settings failed', { error: err?.message || String(err) });
            return res.status(500).json({ success: false, error: err?.message || 'Failed to save signal settings' });
        }
    });

    router.get('/members', (_req, res) => {
        const s = getSignalSettings();
        return res.json({ success: true, members: s.members, delivery: getMemberDelivery() });
    });

    router.post('/members/test', async (req, res) => {
        try {
            const r = await sendTestToMember(req.body?.number);
            return res.status(r.ok ? 200 : 400).json({ success: r.ok, ...r, delivery: getMemberDelivery() });
        } catch (err) {
            return res.status(500).json({ success: false, error: err?.message || 'Test send failed' });
        }
    });

    router.post('/test-broadcast', async (req, res) => {
        try {
            const settings = getSignalSettings();
            const symbol = req.body?.symbol ? normalizeRouteSymbol(req.body.symbol) : settings.activePair;
            const pred = await predictPair(symbol, settings.interval, {
                useTwelveData: true,
                persist: false,
            });
            const sendRes = await broadcastSignalsToTarget([pred], { isTest: true });
            if (!sendRes.ok) {
                return res.status(400).json({ success: false, error: sendRes.error });
            }
            broadcastSse('update', getDashboardOverview(settings.interval));
            return res.json({ success: true, ...sendRes, prediction: pred });
        } catch (err) {
            logger.error('POST /api/signals/test-broadcast failed', { error: err?.message || String(err) });
            return res.status(500).json({ success: false, error: err?.message || 'Test broadcast failed' });
        }
    });

    return router;
}

module.exports = {
    createSignalsRouter,
};
