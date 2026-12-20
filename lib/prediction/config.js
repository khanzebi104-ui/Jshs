'use strict';

const DEFAULT_CHANNEL_URL = 'https://whatsapp.com/channel/0029VbDrzIw5K3zThk4N2u0A';
const DEFAULT_CHANNEL_INVITE = '0029VbDrzIw5K3zThk4N2u0A';
const DEFAULT_ACTIVE_PAIR = 'GBP/USD';
const DEFAULT_CAPTION = 'Powered By ZAID LTD.';

const WATCHLIST_PAIRS = [
    { symbol: 'GBP/USD', otcLabel: 'GBP/USD OTC', yfSymbol: 'GBPUSD=X', name: 'British Pound / US Dollar', decimals: 5 },
    { symbol: 'EUR/USD', otcLabel: 'EUR/USD OTC', yfSymbol: 'EURUSD=X', name: 'Euro / US Dollar', decimals: 5 },
    { symbol: 'USD/JPY', otcLabel: 'USD/JPY OTC', yfSymbol: 'USDJPY=X', name: 'US Dollar / Japanese Yen', decimals: 3 },
    { symbol: 'USD/CHF', otcLabel: 'USD/CHF OTC', yfSymbol: 'USDCHF=X', name: 'US Dollar / Swiss Franc', decimals: 5 },
    { symbol: 'AUD/USD', otcLabel: 'AUD/USD OTC', yfSymbol: 'AUDUSD=X', name: 'Australian Dollar / US Dollar', decimals: 5 },
    { symbol: 'USD/CAD', otcLabel: 'USD/CAD OTC', yfSymbol: 'USDCAD=X', name: 'US Dollar / Canadian Dollar', decimals: 5 },
    { symbol: 'EUR/GBP', otcLabel: 'EUR/GBP OTC', yfSymbol: 'EURGBP=X', name: 'Euro / British Pound', decimals: 5 },
    { symbol: 'EUR/JPY', otcLabel: 'EUR/JPY OTC', yfSymbol: 'EURJPY=X', name: 'Euro / Japanese Yen', decimals: 3 },
];

const PAIR_MAP = new Map(WATCHLIST_PAIRS.map((p) => [p.symbol, p]));

const RATE_LIMIT = {
    MAX_TWELVE_DATA_PER_MIN: 7,
    WINDOW_MS: 60 * 1000,
    MIN_SPACING_MS: Math.ceil((60 * 1000) / 7), // ~8572ms between calls
    DAILY_SOFT_CAP: 800,
    BACKOFF_BASE_MS: 2500,
    BACKOFF_MAX_MS: 30000,
};

const CACHE_TTL = {
    LIVE_1M_MS: 45 * 1000,
    LIVE_5M_MS: 2 * 60 * 1000,
    HISTORICAL_MS: 15 * 60 * 1000,
};

const DEFAULT_SIGNAL_SETTINGS = {
    enabled: true, // Auto-start ON: sends only strong qualifying signals to the configured WhatsApp channel
    activePair: process.env.SIGNALS_ACTIVE_PAIR || DEFAULT_ACTIVE_PAIR,
    caption: process.env.SIGNALS_CAPTION || process.env.BOT_CAPTION || DEFAULT_CAPTION,
    targetInput: process.env.SIGNALS_DEFAULT_CHANNEL || DEFAULT_CHANNEL_URL,
    resolvedJid: '',
    targetType: 'channel',
    targetName: 'ZAID Signals Channel',
    interval: '1m',
    confidenceThreshold: clampNumber(Number(process.env.SIGNALS_CONFIDENCE_THRESHOLD || 0.66), 0.52, 0.92),
    payoutPct: clampNumber(Number(process.env.SIGNALS_PAYOUT_PCT || 85), 50, 99),
    cooldownMinutes: clampNumber(Number(process.env.SIGNALS_COOLDOWN_MINUTES || 3), 1, 60),
    maxSignalsPerMinute: 1,
    // Signal members: WhatsApp numbers that receive signals directly (managed in web Settings).
    // mode: 'all' = every minute, one message with a signal (entry + exit) for each of the 8 pairs, strong or not;
    // 'both' = strong signals instantly + the 5-minute best-N digest, 'strong' = strong only, 'batch' = digest only
    members: String(process.env.SIGNALS_EXTRA_RECIPIENTS || '923479634416')
        .split(',').map((n) => n.replace(/\D/g, '')).filter(Boolean)
        .map((number) => ({ number, name: 'Owner', mode: 'all', enabled: true })),
    strongThreshold: clampNumber(Number(process.env.SIGNALS_STRONG_THRESHOLD || 0.70), 0.60, 0.95),
    memberBatchMinutes: 5,
    memberBatchSize: 2,
    // Pairs (besides the active pair) also analysed for members and held to the stricter STRICT_PAIR_RULES
    strictPairs: ['USD/CAD'],
};

const STRICT_PAIR_RULES = {
    minConfidence: 0.70,
    minConfluence: 4, // of 5 indicators must agree
    requireAi: false, // AI veto applies whenever GEMINI_API_KEY is set
};

const DISCLAIMER =
    'Educational & Demo Testing Only. Real-market Twelve Data and Yahoo Finance feeds do not match broker OTC charts.';

function clampNumber(val, min, max) {
    if (!Number.isFinite(val)) return min;
    return Math.min(max, Math.max(min, val));
}

function getPairConfig(rawSymbol) {
    const cleaned = String(rawSymbol || '').trim().toUpperCase().replace(/\s*OTC$/i, '');
    if (PAIR_MAP.has(cleaned)) return PAIR_MAP.get(cleaned);
    const compact = cleaned.replace(/[^A-Z]/g, '');
    if (compact.length === 6) {
        const formatted = `${compact.slice(0, 3)}/${compact.slice(3)}`;
        if (PAIR_MAP.has(formatted)) return PAIR_MAP.get(formatted);
    }
    return null;
}

function normalizeInterval(raw) {
    const v = String(raw || '1m').trim().toLowerCase();
    if (v === '5m' || v === '5min' || v === '5') return '5m';
    return '1m';
}

function toTwelveDataInterval(interval) {
    return normalizeInterval(interval) === '5m' ? '5min' : '1min';
}

function getEnvStatus() {
    const tdKey = String(process.env.TWELVE_DATA_API_KEY || '').trim();
    return {
        twelveDataConfigured: Boolean(tdKey),
        geminiConfigured: Boolean(String(process.env.GEMINI_API_KEY || '').trim()),
        rateLimitPerMin: RATE_LIMIT.MAX_TWELVE_DATA_PER_MIN,
        dailySoftCap: RATE_LIMIT.DAILY_SOFT_CAP,
    };
}

function getTwelveDataApiKey() {
    return String(process.env.TWELVE_DATA_API_KEY || '').trim();
}

module.exports = {
    DEFAULT_CHANNEL_URL,
    DEFAULT_CHANNEL_INVITE,
    DEFAULT_ACTIVE_PAIR,
    DEFAULT_CAPTION,
    WATCHLIST_PAIRS,
    RATE_LIMIT,
    CACHE_TTL,
    DEFAULT_SIGNAL_SETTINGS,
    DISCLAIMER,
    STRICT_PAIR_RULES,
    clampNumber,
    getPairConfig,
    normalizeInterval,
    toTwelveDataInterval,
    getEnvStatus,
    getTwelveDataApiKey,
};
