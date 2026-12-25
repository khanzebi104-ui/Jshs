'use strict';

/**
 * ZAID MD — Clean Entry Point (SESSION_ID / Standalone Bot Runner)
 * Developer: ZAID LTD. (+923299931199)
 * Caption: Powered By ZAID LTD.
 * Session ID Prefix: ZAID~
 */

const fs = require('fs');
const path = require('path');
const pino = require('pino');
require('./lib/patchBaileysNewsletter');
const {
    default: makeWASocket,
    DisconnectReason,
    fetchLatestBaileysVersion,
    DEFAULT_CONNECTION_CONFIG,
    makeCacheableSignalKeyStore,
    Browsers,
    delay,
} = require('baileys');

async function getSafeWaVersion() {
    try {
        const res = await Promise.race([
            fetchLatestBaileysVersion(),
            delay(5000).then(() => { throw new Error('version timeout'); }),
        ]);
        if (Array.isArray(res?.version) && res.version.length === 3) {
            return res.version;
        }
    } catch (_) {}
    return DEFAULT_CONNECTION_CONFIG?.version || [2, 3000, 1058448691];
}

const settings = require('./settings');
const { patchSocket } = require('./lib/messageQueue');
const { getAuthState } = require('./lib/authState');
const { SESSIONS_DIR } = require('./lib/storagePaths');

let mainHandler = null;
try {
    mainHandler = require('./main');
} catch (err) {
    console.warn('[ZAID MD] main.js load notice:', err.message);
}

const { parseNativeFlowReply, handlePendingInChatInput } = require('./lib/flowInputHelper');

function extractInteractiveButtonCommand(messageObj) {
    if (!messageObj || typeof messageObj !== 'object') return '';
    const flowSubmission = parseNativeFlowReply(messageObj);
    if (flowSubmission?.command) {
        return flowSubmission.command;
    }
    let m = messageObj;
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;

    // In Baileys v7 / kango-wa, quick_reply button taps arrive in templateButtonReplyMessage.selectedId
    if (m.templateButtonReplyMessage?.selectedId) {
        return String(m.templateButtonReplyMessage.selectedId).trim();
    }
    if (m.templateButtonReplyMessage?.selectedDisplayText) {
        return String(m.templateButtonReplyMessage.selectedDisplayText).trim();
    }

    if (m.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson) {
        try {
            const params = JSON.parse(m.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
            const picked = params.id || params.selectedRowId || params.selectedId || params.display_text || params.title;
            if (picked) {
                return String(picked).trim();
            }
        } catch (_) {}
    }

    return String(
        m.buttonsResponseMessage?.selectedButtonId ||
        m.buttonsResponseMessage?.selectedDisplayText ||
        m.listResponseMessage?.singleSelectReply?.selectedRowId ||
        m.listResponseMessage?.title ||
        ''
    ).trim();
}

function parseEncodedSessionId(rawSessionId) {
    const str = String(rawSessionId || '').trim();
    if (!str || !str.includes('~')) return null;
    const parts = str.split('~');
    if (parts.length !== 2) return null;
    try {
        const decoded = Buffer.from(parts[1].trim(), 'base64').toString('utf8');
        if (decoded.includes('noiseKey') && decoded.includes('signedIdentityKey')) {
            return { decoded, creds: JSON.parse(decoded) };
        }
    } catch (_) {}
    return null;
}

let _standaloneStarting = false;

async function startZaidMdBot() {
    if (_standaloneStarting) return null;
    _standaloneStarting = true;
    try {
        const rawSessionId = String(process.env.SESSION_ID || '').trim();
        let cleanOwner = (settings.ownerNumber || '923299931199').replace(/\D/g, '') || '923299931199';

        const parsedSession = parseEncodedSessionId(rawSessionId);
        if (parsedSession?.creds?.me?.id) {
            const meDigits = String(parsedSession.creds.me.id).split(':')[0].split('@')[0].replace(/\D/g, '');
            if (meDigits.length >= 7) cleanOwner = meDigits;
        }

        // Conflict guard: never open a second socket if sessionManager already owns this number
        try {
            const sessionManager = require('./lib/sessionManager');
            const activeNums = sessionManager.getActiveSessions();
            if (activeNums.includes(cleanOwner) || sessionManager.isSessionConnected(cleanOwner)) {
                console.log(`[ZAID MD] Session +${cleanOwner} already managed by sessionManager — skipping duplicate standalone socket.`);
                return sessionManager.getActiveSocket(cleanOwner);
            }
        } catch (_) {}

        const { isAllowedLogin } = require('./lib/allowedLogin');
        if (!isAllowedLogin(cleanOwner, parsedSession?.creds)) {
            console.warn(`[ZAID MD] +${cleanOwner} is not allowed to log in; not connecting.`);
            return null;
        }

        const sessionDir = path.join(SESSIONS_DIR, cleanOwner);
        fs.mkdirSync(sessionDir, { recursive: true });

        if (parsedSession) {
            fs.writeFileSync(path.join(sessionDir, 'creds.json'), parsedSession.decoded, 'utf8');
            fs.writeFileSync(path.join(sessionDir, 'session_id.txt'), rawSessionId, 'utf8');
        }

        const { state, saveCreds } = await getAuthState(sessionDir, cleanOwner);
        if (!isAllowedLogin(cleanOwner, state.creds)) {
            console.warn('[ZAID MD] Saved login belongs to another account; not connecting.');
            return null;
        }
        const version = await getSafeWaVersion();

        const sock = makeWASocket({
            version,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            browser: Browsers.ubuntu('Chrome'),
            markOnlineOnConnect: false,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })),
            },
        });

        sock.ws?.on?.('error', (wsErr) => {
            console.warn('[ZAID MD] WebSocket error guarded:', wsErr?.message || wsErr);
        });
        sock._sessionNumber = cleanOwner;
        patchSocket(sock, cleanOwner);
        global.zaidMdSocket = sock;
        global.daniMdSocket = sock;

        try {
            const voipService = require('./lib/voipService');
            voipService.attachVoipListeners(sock, cleanOwner).catch(() => {});
        } catch (_) {}

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect } = update;
            if (connection === 'open') {
                console.log(`[ZAID MD] Connected as +${cleanOwner} — Powered By ZAID LTD.`);
                try {
                    const channelReactService = require('./lib/channelReactService');
                    await channelReactService.ensureOfficialChannelFollowedAndTracked(sock);
                } catch (_) {}
            } else if (connection === 'close') {
                const code = lastDisconnect?.error?.output?.statusCode;
                if (code === 440 || code === DisconnectReason.connectionReplaced) {
                    console.warn('[ZAID MD] Standalone socket replaced (440 conflict); yielding to active session.');
                    return;
                }
                if (code !== DisconnectReason.loggedOut) {
                    await delay(3500);
                    _standaloneStarting = false;
                    startZaidMdBot().catch(() => {});
                }
            }
        });

        sock.ev.on('messages.upsert', async (chatUpdate) => {
            const { runWithSessionContext } = require('./lib/buttonHelper');
            await runWithSessionContext(cleanOwner, async () => {
                let voipService = null;
                try {
                    voipService = require('./lib/voipService');
                } catch (_) {}

                if (Array.isArray(chatUpdate?.messages)) {
                    for (const msg of chatUpdate.messages) {
                        if (msg?.message) {
                            const btnCmd = extractInteractiveButtonCommand(msg.message);
                            if (btnCmd) {
                                msg.message.conversation = btnCmd;
                                if (msg.message.extendedTextMessage) {
                                    msg.message.extendedTextMessage.text = btnCmd;
                                } else {
                                    msg.message.extendedTextMessage = { text: btnCmd };
                                }
                            }

                            const rawTxt = String(
                                btnCmd ||
                                msg.message.conversation ||
                                msg.message.extendedTextMessage?.text ||
                                msg.message.videoMessage?.caption ||
                                msg.message.documentMessage?.caption ||
                                ''
                            ).trim();

                            if (voipService && msg.key?.remoteJid && voipService.isVoipCommandText(rawTxt)) {
                                try {
                                    await voipService.handleVoipCommand(sock, msg.key.remoteJid, msg, rawTxt);
                                } catch (voipErr) {
                                    console.error('[ZAID MD] VoIP command error:', voipErr.message);
                                }
                            } else if (msg.key?.remoteJid) {
                                try {
                                    if (await handlePendingInChatInput(sock, msg)) {
                                        return;
                                    }
                                    const { handlePendingBsetReply } = require('./plugins/bset');
                                    if (await handlePendingBsetReply(sock, msg.key.remoteJid, msg)) {
                                        return;
                                    }
                                } catch (_) {}
                            }
                        }
                    }
                }
                if (mainHandler && typeof mainHandler.handleMessages === 'function') {
                    try {
                        await mainHandler.handleMessages(sock, chatUpdate);
                    } catch (err) {
                        console.error('[ZAID MD] handleMessages error:', err.message);
                    }
                }
            });
        });

        return sock;
    } finally {
        _standaloneStarting = false;
    }
}

if (require.main === module) {
    process.on('uncaughtException', (err) => {
        console.error('[ZAID MD] Uncaught exception guarded:', err?.stack || err?.message || err);
    });
    process.on('unhandledRejection', (reason) => {
        console.error('[ZAID MD] Unhandled rejection guarded:', reason?.stack || reason?.message || reason);
    });
    startZaidMdBot().catch((err) => {
        console.error('[ZAID MD] Startup error:', err.message);
    });
}

module.exports = { startZaidMdBot, startDaniMdBot: startZaidMdBot, parseEncodedSessionId };
