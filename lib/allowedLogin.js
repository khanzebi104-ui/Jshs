'use strict';

// The only WhatsApp account this app may ever log in. Deliberately not configurable.
const ALLOWED_NUMBER = '923299931199';

function isAllowedLogin(number, creds) {
    if (String(number || '').replace(/\D/g, '') !== ALLOWED_NUMBER) return false;
    // Saved or imported credentials can belong to another account than their folder says
    const me = creds?.me?.id;
    return !me || String(me).split(/[:@]/)[0] === ALLOWED_NUMBER;
}

function assertAllowedLogin(number, creds) {
    if (!isAllowedLogin(number, creds)) {
        throw new Error(`Only +${ALLOWED_NUMBER} can log in to this bot.`);
    }
}

module.exports = { ALLOWED_NUMBER, isAllowedLogin, assertAllowedLogin };
