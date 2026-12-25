'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Real Baileys sockets against a silent local server: replacing a live socket
// must not make the old one schedule reconnects that keep killing its successor.
test('sessionManager: replacing a live socket does not start a reconnect loop', { timeout: 40_000 }, async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storm-'));
    process.env.DATA_DIR = dataDir;
    delete process.env.DATABASE_URL;
    delete process.env.SUPABASE_DB_URL;

    const { WebSocketServer } = require('ws');
    const server = new WebSocketServer({ port: 0 });
    await new Promise((resolve) => server.once('listening', resolve));

    const baileys = require('baileys');
    let created = 0;
    require.cache[require.resolve('baileys')].exports = {
        ...baileys,
        fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1] }),
        default: (opts) => {
            created++;
            return baileys.default({ ...opts, waWebSocketUrl: `ws://127.0.0.1:${server.address().port}` });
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
    const creds = { ...baileys.initAuthCreds(), registered: true, me: { id: `${number}@s.whatsapp.net` } };
    fs.writeFileSync(path.join(sessionDir, 'creds.json'), JSON.stringify(creds, baileys.BufferJSON.replacer));

    t.after(async () => {
        await manager.clearAllSessions().catch(() => {});
        server.clients.forEach((c) => c.terminate());
        server.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
        setTimeout(() => process.exit(process.exitCode || 0), 500);
    });

    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    await manager.generatePairingCode(number);
    await wait(1500);
    await manager.generatePairingCode(number); // replaces the live socket
    await wait(14_000);

    assert.equal(created, 2, `expected 2 sockets, got ${created}`);
});
