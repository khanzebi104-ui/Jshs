'use strict';

const { bot } = require('../lib/pluginLoader');
const { checkOwnerOrSudo } = require('../lib/ownerSudoUtils');
const {
    WATCHLIST_PAIRS,
    getPairConfig,
    normalizeInterval,
} = require('../lib/prediction/config');
const {
    getSignalSettings,
    saveSignalSettings,
} = require('../lib/prediction/database');
const {
    resolveBroadcastTarget,
    broadcastSse,
    getDashboardOverview,
    predictPair,
    broadcastSignalsToTarget,
} = require('../lib/prediction/service');

function extractRawArgs(args, query, message) {
    const q = String(query || '').trim();
    if (q) return q;
    const msg = message?.message || {};
    const inner = msg.ephemeralMessage?.message || msg;
    const text = String(
        inner.conversation ||
        inner.extendedTextMessage?.text ||
        inner.buttonsResponseMessage?.selectedButtonId ||
        inner.listResponseMessage?.singleSelectReply?.selectedRowId ||
        ''
    ).trim();
    const match = text.match(/^(?:[.!#/@])?sigset(?:\s+([\s\S]*))?$/i);
    if (match && match[1]) return match[1].trim();
    if (Array.isArray(args) && args.length > 0) return args.join(' ').trim();
    return '';
}

function formatStatus(s) {
    const pairs = WATCHLIST_PAIRS.map((p) => p.symbol).join(', ');
    return [
        '*SIGNAL SETTINGS*',
        `Status: *${s.enabled ? 'ON (Auto)' : 'OFF (Paused)'}*`,
        `Pair: *${s.activePair}*`,
        `Interval: *${s.interval.toUpperCase()}*`,
        `Min Confidence: *${Math.round(s.confidenceThreshold * 100)}%*`,
        `Cooldown: *${s.cooldownMinutes} min*`,
        `Caption: ${s.caption}`,
        `Channel: ${s.resolvedJid || s.targetInput}`,
        '',
        '*Usage:*',
        '• .sigset on / off',
        '• .sigset pair EUR/USD',
        '• .sigset interval 1m / 5m',
        '• .sigset threshold 66',
        '• .sigset cooldown 3',
        '• .sigset caption Your Text',
        '• .sigset channel <link|jid>',
        '• .sigset test',
        '',
        `Pairs: ${pairs}`,
    ].join('\n');
}

bot({
    command: ['sigset'],
    menuCommands: ['.sigset', '.sigset pair <pair>', '.sigset on/off'],
    description: 'Configure auto-broadcast signal pair, caption, interval, threshold, and channel (Owner/Sudo only)',
    category: 'owner',
}, async (sock, chatId, message, args, query) => {
    const allowed = await checkOwnerOrSudo(sock, message);
    if (!allowed) {
        return sock.sendMessage(chatId, {
            text: 'Only owner or sudo users can run .sigset.',
            _skipLegacySanitize: true,
        }, { quoted: message });
    }

    const raw = extractRawArgs(args, query, message);
    const parts = raw.split(/\s+/).filter(Boolean);
    const reply = (text) => sock.sendMessage(chatId, {
        text,
        _skipLegacySanitize: true,
        _skipAutoCaption: true,
    }, { quoted: message });

    if (parts.length === 0 || parts[0].toLowerCase() === 'status') {
        return reply(formatStatus(getSignalSettings()));
    }

    const action = parts[0].toLowerCase();
    const rest = raw.slice(parts[0].length).trim();

    try {
        if (action === 'on' || action === 'enable' || action === 'start') {
            const updated = saveSignalSettings({ enabled: true });
            broadcastSse('update', getDashboardOverview(updated.interval));
            return reply(`Auto signals ENABLED for *${updated.activePair}* (${updated.interval.toUpperCase()}).`);
        }

        if (action === 'off' || action === 'disable' || action === 'stop' || action === 'pause') {
            const updated = saveSignalSettings({ enabled: false });
            broadcastSse('update', getDashboardOverview(updated.interval));
            return reply('Auto signals PAUSED.');
        }

        if (action === 'pair' || action === 'symbol') {
            const candidate = getPairConfig(rest);
            if (!candidate) {
                return reply(`Invalid pair "${rest}". Supported: ${WATCHLIST_PAIRS.map((p) => p.symbol).join(', ')}`);
            }
            const updated = saveSignalSettings({ activePair: candidate.symbol });
            broadcastSse('update', getDashboardOverview(updated.interval));
            return reply(`Active broadcast pair changed to *${updated.activePair}*.`);
        }

        if (action === 'interval' || action === 'tf' || action === 'timeframe') {
            if (!/^(1m|5m|1min|5min|1|5)$/i.test(rest)) {
                return reply('Invalid interval. Use: .sigset interval 1m  or  .sigset interval 5m');
            }
            const updated = saveSignalSettings({ interval: normalizeInterval(rest) });
            broadcastSse('update', getDashboardOverview(updated.interval));
            return reply(`Signal interval set to *${updated.interval.toUpperCase()}*.`);
        }

        if (action === 'threshold' || action === 'conf' || action === 'confidence') {
            const num = Number(rest.replace('%', ''));
            if (!Number.isFinite(num)) {
                return reply('Provide a number between 52 and 92. Example: .sigset threshold 68');
            }
            const pct = Math.min(92, Math.max(52, num > 1 ? num : num * 100));
            const updated = saveSignalSettings({ confidenceThreshold: pct / 100 });
            broadcastSse('update', getDashboardOverview(updated.interval));
            return reply(`Minimum confidence threshold set to *${Math.round(updated.confidenceThreshold * 100)}%*.`);
        }

        if (action === 'cooldown' || action === 'cd') {
            const mins = Number(rest);
            if (!Number.isFinite(mins)) {
                return reply('Provide cooldown in minutes (1–60). Example: .sigset cooldown 3');
            }
            const updated = saveSignalSettings({ cooldownMinutes: Math.min(60, Math.max(1, Math.round(mins))) });
            broadcastSse('update', getDashboardOverview(updated.interval));
            return reply(`Signal cooldown set to *${updated.cooldownMinutes} min*.`);
        }

        if (action === 'caption' || action === 'footer') {
            if (!rest) {
                return reply('Provide a caption. Example: .sigset caption Powered By ZAID LTD.');
            }
            const updated = saveSignalSettings({ caption: rest.slice(0, 120) });
            broadcastSse('update', getDashboardOverview(updated.interval));
            return reply(`Signal caption updated to:\n${updated.caption}`);
        }

        if (action === 'channel' || action === 'target' || action === 'group') {
            if (!rest) {
                return reply('Provide a WhatsApp Channel link, @newsletter JID, or @g.us Group JID.');
            }
            const resolved = await resolveBroadcastTarget(rest, sock);
            if (!resolved.ok) {
                return reply(resolved.error || 'Invalid channel/group target.');
            }
            const updated = saveSignalSettings({
                targetInput: resolved.targetInput,
                resolvedJid: resolved.resolvedJid || '',
                targetType: resolved.targetType,
                targetName: resolved.targetName,
            });
            broadcastSse('update', getDashboardOverview(updated.interval));
            return reply(
                resolved.resolvedJid
                    ? `Broadcast target set to *${updated.targetName || updated.targetType}* (${resolved.resolvedJid}).`
                    : `Target saved (${updated.targetInput}). ${resolved.warning || 'JID will auto-resolve when connected.'}`
            );
        }

        if (action === 'test') {
            const settings = getSignalSettings();
            const pred = await predictPair(settings.activePair, settings.interval, {
                useTwelveData: true,
                persist: false,
            });
            const res = await broadcastSignalsToTarget([pred], { isTest: true, sockOverride: sock });
            if (!res.ok) {
                return reply(`Test send failed: ${res.error}`);
            }
            return reply(`Test signal sent to ${res.targetJid}:\n\n${res.messageText}`);
        }

        // Shorthand: `.sigset EUR/USD` or `.sigset GBPUSD` switches pair directly
        const maybePair = getPairConfig(raw);
        if (maybePair) {
            const updated = saveSignalSettings({ activePair: maybePair.symbol });
            broadcastSse('update', getDashboardOverview(updated.interval));
            return reply(`Active broadcast pair changed to *${updated.activePair}*.`);
        }

        return reply(formatStatus(getSignalSettings()));
    } catch (err) {
        console.error('[sigset] error:', err?.message || err);
        return reply(`Failed to update signal settings: ${err?.message || 'Unknown error'}`);
    }
});
