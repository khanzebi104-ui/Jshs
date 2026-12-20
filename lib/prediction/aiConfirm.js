'use strict';

/**
 * Optional Gemini second opinion. The AI can only CONFIRM or VETO a signal the quant/ML
 * engine already produced; it never creates one. No GEMINI_API_KEY => returns { used: false }.
 */
const logger = require('./logger');

let client = null;
function getClient() {
    const key = String(process.env.GEMINI_API_KEY || '').trim();
    if (!key) return null;
    if (client) return client;
    try {
        const { GoogleGenAI } = require('@google/genai');
        client = new GoogleGenAI({ apiKey: key });
    } catch (_) {
        client = null;
    }
    return client;
}

async function confirmSignal(candidate, recentCloses = []) {
    const ai = getClient();
    if (!ai) return { used: false };
    const prompt = [
        'You are a strict binary-options risk reviewer for short-expiry forex trades.',
        'A quantitative model proposes a trade. Reply ONLY with JSON {"verdict":"CONFIRM"|"VETO","confidence":0-100,"reason":"<=12 words"}.',
        'VETO unless trend, momentum and mean-reversion risk clearly support the direction.',
        `Pair: ${candidate.symbol} Interval: ${candidate.interval} Proposed: ${candidate.signal} (model confidence ${candidate.confidencePct}%)`,
        `Indicators: ${JSON.stringify(candidate.indicators)}`,
        `Last closes (oldest to newest): ${recentCloses.join(', ')}`,
    ].join('\n');
    try {
        const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('AI timeout')), 12000));
        const res = await Promise.race([
            ai.models.generateContent({
                model: process.env.SIGNALS_AI_MODEL || 'gemini-2.5-flash',
                contents: prompt,
                config: { responseMimeType: 'application/json', temperature: 0 },
            }),
            timeout,
        ]);
        const parsed = JSON.parse(res?.text || '{}');
        const verdict = parsed.verdict === 'CONFIRM' ? 'CONFIRM' : 'VETO';
        return {
            used: true,
            verdict,
            confidence: Number(parsed.confidence) || 0,
            reason: String(parsed.reason || '').slice(0, 120),
        };
    } catch (err) {
        logger.warn('AI confirmation failed; falling back to quant-only', { error: err?.message });
        return { used: false, error: err?.message };
    }
}

module.exports = { confirmSignal };
