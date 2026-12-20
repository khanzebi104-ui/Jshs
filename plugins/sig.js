'use strict';

const { bot } = require('../lib/pluginLoader');
const { sendButtonMessage } = require('../lib/buttonHelper');
const { WATCHLIST_PAIRS, getPairConfig, normalizeInterval } = require('../lib/prediction/config');
const { getSignalSettings } = require('../lib/prediction/database');
const {
    predictPair,
    evaluateWatchlist,
    formatSignalCard,
    formatMultiSignalDigest,
} = require('../lib/prediction/service');

function extractRawInput(args, query, message) {
    const q = String(query || '').trim();
    if (q) return q;
    const msg = message?.message || {};
    const inner = msg.ephemeralMessage?.message || msg;
    const text = String(
        inner.conversation ||
        inner.extendedTextMessage?.text ||
        inner.buttonsResponseMessage?.selectedButtonId ||
        inner.listResponseMessage?.singleSelectReply?.selectedRowId ||
        inner.templateButtonReplyMessage?.selectedId ||
        ''
    ).trim();
    const match = text.match(/^(?:[.!#/@])?(?:sig|signal|signals)(?:\s+([\s\S]*))?$/i);
    if (match && match[1]) return match[1].trim();
    if (Array.isArray(args) && args.length > 0) return args.join(' ').trim();
    return '';
}

function parsePairAndInterval(raw) {
    const tokens = String(raw || '').trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return { mode: 'menu' };

    const first = tokens[0].toLowerCase();
    const intervalToken = tokens.find((t) => /^(1m|5m|1min|5min)$/i.test(t));
    const interval = intervalToken ? normalizeInterval(intervalToken) : null;

    if (first === 'top' || first === 'best' || first === 'all' || first === 'scan') {
        return { mode: 'top', interval };
    }

    // Numeric selector fallback (1–8)
    if (/^[1-8]$/.test(first)) {
        const pair = WATCHLIST_PAIRS[Number(first) - 1];
        if (pair) return { mode: 'pair', pair, interval };
    }

    const pair = getPairConfig(tokens[0]);
    if (pair) {
        return { mode: 'pair', pair, interval };
    }

    // Allow two-token input like `.sig EUR USD`
    if (tokens.length >= 2) {
        const combined = getPairConfig(`${tokens[0]}/${tokens[1]}`);
        if (combined) {
            return { mode: 'pair', pair: combined, interval };
        }
    }

    return { mode: 'menu', invalid: tokens[0] };
}

bot({
    command: ['sig', 'signal', 'signals'],
    menuCommands: ['.sig', '.sig <pair>', '.sig top'],
    description: 'Zaid Prediction Tool v2.0 — Hybrid Twelve Data + Yahoo Finance OTC pair signals with interactive selector buttons',
    category: 'tools',
}, async (sock, chatId, message, args, query) => {
    const raw = extractRawInput(args, query, message);
    const parsed = parsePairAndInterval(raw);
    const settings = getSignalSettings();
    const activeInterval = parsed.interval || settings.interval;

    try {
        if (parsed.mode === 'menu') {
            const pairButtons = WATCHLIST_PAIRS.map((p, idx) => ({
                id: `.sig ${p.symbol} ${activeInterval}`,
                text: `${idx + 1}. ${p.otcLabel}`,
            }));

            const listRows = [
                {
                    id: `.sig top ${activeInterval}`,
                    title: 'Top High-Confidence',
                    description: `Scan all 8 pairs (${activeInterval}) and show best setups`,
                },
                ...WATCHLIST_PAIRS.map((p) => ({
                    id: `.sig ${p.symbol} ${activeInterval}`,
                    title: p.otcLabel,
                    description: `${p.name} · ${activeInterval.toUpperCase()} hybrid prediction`,
                })),
            ];

            const intro = [
                `*${settings.activePair} SIGNAL*`,
                parsed.invalid ? `_Pair "${parsed.invalid}" not found. Pick one below:_` : `Active: *${settings.activePair}* · ${activeInterval.toUpperCase()} · Auto: *${settings.enabled ? 'ON' : 'OFF'}*`,
                'Use *.sigset* to change default pair or caption.',
            ].join('\n');

            return await sendButtonMessage(sock, chatId, {
                text: intro,
                footer: 'Powered By ZAID LTD.',
                menuTitle: 'Select OTC Pair',
                buttons: [
                    { id: `.sig top ${activeInterval}`, text: 'Top High-Confidence' },
                    ...pairButtons,
                ],
                sections: [
                    {
                        title: `OTC Major Forex (${activeInterval.toUpperCase()})`,
                        rows: listRows,
                    },
                ],
            }, message);
        }

        if (parsed.mode === 'top') {
            await sock.sendMessage(chatId, {
                text: `Scanning 8 OTC Major Forex pairs (${activeInterval.toUpperCase()}) via hybrid Twelve Data + Yahoo Finance engine...`,
                _skipLegacySanitize: true,
            }, { quoted: message });

            const results = await evaluateWatchlist(activeInterval, {
                maxTwelveDataCalls: 3,
                persist: true,
            });

            if (results.length === 0) {
                return sock.sendMessage(chatId, {
                    text: 'No live candle data could be retrieved right now. Please try again in a moment.',
                    _skipLegacySanitize: true,
                }, { quoted: message });
            }

            const ranked = [...results]
                .sort((a, b) => {
                    const aQual = a.signal === 'CALL' || a.signal === 'PUT' ? 1 : 0;
                    const bQual = b.signal === 'CALL' || b.signal === 'PUT' ? 1 : 0;
                    if (aQual !== bQual) return bQual - aQual;
                    return b.confidence - a.confidence;
                })
                .slice(0, 4);

            return sock.sendMessage(chatId, {
                text: formatMultiSignalDigest(ranked),
                _skipLegacySanitize: true,
                _skipAutoCaption: true,
            }, { quoted: message });
        }

        if (parsed.mode === 'pair' && parsed.pair) {
            const pred = await predictPair(parsed.pair.symbol, activeInterval, {
                useTwelveData: true,
                persist: true,
            });
            return sock.sendMessage(chatId, {
                text: formatSignalCard(pred),
                _skipLegacySanitize: true,
                _skipAutoCaption: true,
            }, { quoted: message });
        }
    } catch (err) {
        console.error('[sig] command error:', err?.message || err);
        return sock.sendMessage(chatId, {
            text: `Could not generate prediction right now: ${err?.message || 'Market data error'}`,
            _skipLegacySanitize: true,
        }, { quoted: message });
    }
});
