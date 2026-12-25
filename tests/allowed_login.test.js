'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('only +923299931199 can ever open a WhatsApp socket', { timeout: 60_000 }, async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'allowed-'));
    process.env.DATA_DIR = dataDir;
    delete process.env.DATABASE_URL;
    delete process.env.SUPABASE_DB_URL;

    const baileys = require('baileys');
    let created = 0;
    require.cache[require.resolve('baileys')].exports = {
        ...baileys,
        fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1] }),
        default: () => { created++; throw new Error('a socket was opened'); },
    };

    const realSetInterval = global.setInterval;
    global.setInterval = (...args) => realSetInterval(...args).unref();
    const manager = require('../lib/sessionManager');
    const { SESSIONS_DIR } = require('../lib/storagePaths');
    global.setInterval = realSetInterval;
    t.after(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
        setTimeout(() => process.exit(process.exitCode || 0), 500);
    });

    const other = '923134827606';
    const creds = (number) => JSON.stringify(
        { ...baileys.initAuthCreds(), registered: true, me: { id: `${number}:3@s.whatsapp.net` } },
        baileys.BufferJSON.replacer,
    );
    const save = (folder, owner) => {
        fs.mkdirSync(path.join(SESSIONS_DIR, folder), { recursive: true });
        fs.writeFileSync(path.join(SESSIONS_DIR, folder, 'creds.json'), creds(owner));
    };

    // Another number's saved session is never rehydrated
    save(other, other);
    // Nor is another account's login sitting in the allowed number's folder
    save('923299931199', other);
    await manager.rehydrateSessions();

    await assert.rejects(manager.generatePairingCode(other), /Only \+923299931199/);
    await assert.rejects(manager.activateSession(`ZAID~${other}~abc`), /Only \+923299931199/);
    const imported = `ZAID~${Buffer.from(creds(other)).toString('base64')}`;
    await assert.rejects(manager.activateSession(imported, '923299931199'), /Only \+923299931199/);

    await new Promise((resolve) => setTimeout(resolve, 4000));
    assert.equal(created, 0);
});
