'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// Dead credentials get 401 "Connection Failure" on every attempt; the session
// has to stop instead of reconnecting until the heap runs out.
test('sessionManager: stops reconnecting a login WhatsApp keeps rejecting', { timeout: 60_000 }, async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rejected-'));
    process.env.DATA_DIR = dataDir;
    delete process.env.DATABASE_URL;
    delete process.env.SUPABASE_DB_URL;

    const baileys = require('baileys');
    let created = 0;
    require.cache[require.resolve('baileys')].exports = {
        ...baileys,
        fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1] }),
        default: () => {
            created++;
            const ev = new EventEmitter();
            setTimeout(() => ev.emit('connection.update', {
                connection: 'close',
                lastDisconnect: { error: Object.assign(new Error('Connection Failure'), { output: { statusCode: 401 } }) },
            }), 50);
            return { ev, ws: new EventEmitter(), sendMessage: async () => {}, end: () => {} };
        },
    };

    const realSetInterval = global.setInterval;
    global.setInterval = (...args) => realSetInterval(...args).unref();
    const manager = require('../lib/sessionManager');
    const { SESSIONS_DIR } = require('../lib/storagePaths');
    global.setInterval = realSetInterval;

    const number = '923299931199';
    const sessionDir = path.join(SESSIONS_DIR, number);
    fs.mkdirSync(sessionDir, { recursive: true });
    const creds = { ...baileys.initAuthCreds(), registered: true };
    fs.writeFileSync(path.join(sessionDir, 'creds.json'), JSON.stringify(creds, baileys.BufferJSON.replacer));

    t.after(async () => {
        await manager.clearAllSessions().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true });
        setTimeout(() => process.exit(process.exitCode || 0), 500);
    });

    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    await manager.rehydrateSessions();
    await wait(25_000);
    assert.equal(created, 5);

    await manager.rehydrateSessions(); // the cron job must not revive it
    await wait(5_000);
    assert.equal(created, 5);
});
