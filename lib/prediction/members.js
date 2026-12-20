'use strict';

const MODES = new Set(['all', 'both', 'strong', 'batch']);

/** Digits only, country code first. 03xx... (Pakistan local format) becomes 923xx... */
function normalizeNumber(raw) {
    let d = String(raw || '').replace(/\D/g, '');
    if (d.startsWith('00')) d = d.slice(2);
    if (d.length === 11 && d.startsWith('03')) d = `92${d.slice(1)}`;
    return d.length >= 8 && d.length <= 15 ? d : '';
}

function sanitizeMembers(list) {
    const seen = new Set();
    const out = [];
    for (const m of Array.isArray(list) ? list : []) {
        const number = normalizeNumber(m && m.number);
        if (!number || seen.has(number)) continue;
        seen.add(number);
        out.push({
            number,
            name: String((m && m.name) || '').trim().slice(0, 40),
            mode: MODES.has(m && m.mode) ? m.mode : 'both',
            enabled: m && m.enabled === false ? false : true,
        });
    }
    return out.slice(0, 50);
}

module.exports = { normalizeNumber, sanitizeMembers, MODES };
