/*
 * Super-Light-Web-WhatsApp-API-Server
 *
 * Original Creator: Alucard0x1
 * Original Repository:
 * https://github.com/Alucard0x1/Super-Light-Web-WhatsApp-API-Server
 *
 * Copyright (c) 2026 Alucard0x1
 * Licensed under the MIT License.
 * See LICENSE for details.
 */

/**
 * WhatsApp Service
 * Handles Baileys WhatsApp connection logic
 */

const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    makeCacheableSignalKeyStore,
    isJidBroadcast,
    downloadMediaMessage,
    Browsers,
    DisconnectReason
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const Session = require('../models/Session');
const ActivityLog = require('../models/ActivityLog');

// Logger configuration
const defaultLogLevel = process.env.NODE_ENV === 'production' ? 'silent' : 'warn';
const logger = pino({ level: process.env.LOG_LEVEL || defaultLogLevel });

// Active socket connections (in-memory)
const activeSockets = new Map();
const activeQrCodes = new Map();
const retryCounters = new Map();
const reconnectTimeouts = new Map();

// Per-session connect mutex: serializes connect() calls for the same session so
// two overlapping connects cannot both create a socket (double-connect / stale
// close clobber). A concurrent connect() returns the in-flight promise instead
// of starting a second socket. This closes the TOCTOU window between the
// "clean up existing socket" check and activeSockets.set() where awaits
// (useMultiFileAuthState / fetchLatestWaWebVersion) let another connect interleave.
const connectInProgress = new Map(); // sessionId -> Promise<Socket|null>

/**
 * Guarded connect entry point. Deduplicates concurrent connects for the same
 * session and surfaces a single in-flight promise.
 * @returns {Promise<object|null>} Socket connection (or null on failure)
 */
function connect(sessionId, onUpdate, onMessage) {
    if (connectInProgress.has(sessionId)) {
        return connectInProgress.get(sessionId);
    }
    const p = connectImpl(sessionId, onUpdate, onMessage)
        .catch((err) => {
            console.error(`[${sessionId}] connect failed:`, err?.message || err);
            return null;
        })
        .finally(() => connectInProgress.delete(sessionId));
    connectInProgress.set(sessionId, p);
    return p;
}

// Auth directory
const AUTH_DIR = path.join(__dirname, '../../auth_info_baileys');

/**
 * Ensure auth directory exists
 */
function ensureAuthDir() {
    if (!fs.existsSync(AUTH_DIR)) {
        fs.mkdirSync(AUTH_DIR, { recursive: true });
    }
}

/**
 * Connect to WhatsApp
 * @param {string} sessionId - Session ID
 * @param {function} onUpdate - Callback for status updates
 * @param {function} onMessage - Callback for incoming messages
 * @returns {object} Socket connection
 */
async function connectImpl(sessionId, onUpdate, onMessage) {
    if (!require('../utils/validation').isValidId(sessionId)) {
        throw new Error('Invalid session ID');
    }

    ensureAuthDir();

    const sessionDir = path.join(AUTH_DIR, sessionId);
    if (!fs.existsSync(sessionDir)) {
        fs.mkdirSync(sessionDir, { recursive: true });
    }

    // Clear any pending reconnection timer for this session
    if (reconnectTimeouts.has(sessionId)) {
        clearTimeout(reconnectTimeouts.get(sessionId));
        reconnectTimeouts.delete(sessionId);
    }

    // Clean up any existing socket for this session before creating a new one
    const existingSock = activeSockets.get(sessionId);
    if (existingSock) {
        console.log(`[${sessionId}] Cleaning up existing socket before reconnect`);
        try {
            existingSock.end();
        } catch (err) {
            // Socket may already be closed, ignore
        }
        activeSockets.delete(sessionId);
    }

    // Update session status
    Session.updateStatus(sessionId, 'CONNECTING', 'Initializing...');
    if (onUpdate) onUpdate(sessionId, 'CONNECTING', 'Initializing...', null);

    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);

    // Get latest WA version (with fallback)
    let version;
    try {
        const waVersion = await fetchLatestWaWebVersion({});
        version = waVersion.version;
        console.log(`[${sessionId}] Using WA Web version: ${version.join('.')}`);
    } catch (e) {
        const baileysVersion = await fetchLatestBaileysVersion();
        version = baileysVersion.version;
        console.log(`[${sessionId}] Using Baileys version: ${version.join('.')} (fallback)`);
    }

    const sock = makeWASocket({
        version,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        printQRInTerminal: false,
        logger,
        browser: Browsers.ubuntu('Chrome'),
        generateHighQualityLinkPreview: false,
        shouldIgnoreJid: (jid) => isJidBroadcast(jid),
        qrTimeout: 40000,
        markOnlineOnConnect: true,
        syncFullHistory: false,
        retryRequestDelayMs: 500,
        maxMsgRetryCount: 3,
        connectTimeoutMs: 60000,
        keepAliveIntervalMs: 25000,
        defaultQueryTimeoutMs: undefined,
        getMessage: async () => ({ conversation: 'hello' })
    });

    // Mark this socket as the current one for this session. Any later 'close'
    // from a superseded socket is ignored because isCurrentSocket() becomes
    // false once a newer connect has claimed the activeSockets slot (R1
    // stale-close clobber / phantom-disconnect protection).
    const isCurrentSocket = () => activeSockets.get(sessionId) === sock;

    // Store socket reference
    activeSockets.set(sessionId, sock);

    // R2 defense: if the session row was deleted (e.g. concurrent
    // deleteSessionData) while we were waiting on the auth-state/version awaits,
    // do not retain a zombie socket that is connected but has no DB record.
    if (!Session.findById(sessionId)) {
        console.log(`[${sessionId}] Session deleted during connect; aborting socket`);
        try { sock.end(); } catch (e) { /* already closed */ }
        activeSockets.delete(sessionId);
        return sock;
    }

    // Handle credentials update
    sock.ev.on('creds.update', saveCreds);

    // Handle connection updates
    sock.ev.on('connection.update', async (update) => {
        // A superseded socket (from an older/unfinished connect) must never
        // mutate shared state or session status. Bail out entirely.
        if (!isCurrentSocket()) return;

        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            activeQrCodes.set(sessionId, qr);
            Session.updateStatus(sessionId, 'GENERATING_QR', 'Scan QR code');
            if (onUpdate) onUpdate(sessionId, 'GENERATING_QR', 'Scan QR code', qr);
        }

        if (connection === 'connecting') {
            Session.updateStatus(sessionId, 'CONNECTING', 'Connecting...');
            if (onUpdate) onUpdate(sessionId, 'CONNECTING', 'Connecting...', null);
        }

        if (connection === 'open') {
            console.log(`[${sessionId}] Connected!`);
            activeQrCodes.delete(sessionId);
            retryCounters.delete(sessionId);

            const name = sock.user?.name || 'Unknown';
            Session.updateStatus(sessionId, 'CONNECTED', `Connected as ${name}`);
            if (onUpdate) onUpdate(sessionId, 'CONNECTED', `Connected as ${name}`, null);
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const reason = lastDisconnect?.error?.output?.payload?.message || 'Connection closed';

            console.log(`[${sessionId}] Disconnected: ${statusCode} - ${reason}`);
            Session.updateStatus(sessionId, 'DISCONNECTED', reason);
            if (onUpdate) onUpdate(sessionId, 'DISCONNECTED', reason, null);

            // Handle reconnection logic
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut &&
                statusCode !== DisconnectReason.connectionReplaced &&
                statusCode !== 401 &&
                statusCode !== 403 &&
                statusCode !== 440;

            if (shouldReconnect) {
                const retryCount = (retryCounters.get(sessionId) || 0) + 1;
                retryCounters.set(sessionId, retryCount);

                if (retryCount <= 5) {
                    console.log(`[${sessionId}] Reconnecting... (attempt ${retryCount})`);
                    const timerId = setTimeout(() => {
                        reconnectTimeouts.delete(sessionId);
                        connect(sessionId, onUpdate, onMessage);
                    }, 5000);
                    reconnectTimeouts.set(sessionId, timerId);
                } else {
                    console.log(`[${sessionId}] Max retries reached`);
                    retryCounters.delete(sessionId);
                }
            } else {
                // Clear session data on logout
                if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                    console.log(`[${sessionId}] Logged out, cleaning session data`);
                    if (fs.existsSync(sessionDir)) {
                        fs.rmSync(sessionDir, { recursive: true, force: true });
                    }
                }
            }

            activeSockets.delete(sessionId);
        }
    });

    // Handle incoming messages & auto-replies
    sock.ev.on('messages.upsert', async (m) => {
        const msg = m.messages[0];
        if (!msg || !msg.message) return;

        const remoteJid = msg.key.remoteJid;
        const fromMe = msg.key.fromMe ? 1 : 0;
        const senderName = msg.pushName || null;

        let textBody = '';
        let messageType = 'text';
        let mediaUrl = null;

        if (msg.message.conversation) {
            textBody = msg.message.conversation;
        } else if (msg.message.extendedTextMessage?.text) {
            textBody = msg.message.extendedTextMessage.text;
        } else if (msg.message.imageMessage) {
            messageType = 'image';
            textBody = msg.message.imageMessage.caption || '[Image]';
        } else if (msg.message.videoMessage) {
            messageType = 'video';
            textBody = msg.message.videoMessage.caption || '[Video]';
        } else if (msg.message.audioMessage) {
            messageType = 'audio';
            textBody = '[Voice / Audio Message]';
        } else if (msg.message.documentMessage) {
            messageType = 'document';
            textBody = msg.message.documentMessage.filename || msg.message.documentMessage.title || '[Document]';
        } else if (msg.message.stickerMessage) {
            messageType = 'sticker';
            textBody = '[Sticker]';
        } else if (msg.message.locationMessage) {
            messageType = 'location';
            textBody = `Location: ${msg.message.locationMessage.degreesLatitude}, ${msg.message.locationMessage.degreesLongitude}`;
        } else if (msg.message.contactMessage || msg.message.contactsArrayMessage) {
            messageType = 'contact';
            textBody = msg.message.contactMessage?.displayName || '[Contact Card]';
        }

        // Auto-download media files locally for 100% reliable Live Support Inbox rendering.
        // Streamed to disk (not fully buffered in RAM) and capped by size, so
        // oversized/abusive incoming media cannot exhaust the 1GB heap or fill
        // the disk (DoS).
        const isMedia = ['image', 'video', 'audio', 'document', 'sticker'].includes(messageType);
        if (isMedia) {
            let localFilePath = null;
            try {
                let ext = 'bin';
                if (messageType === 'image') ext = 'jpg';
                else if (messageType === 'video') ext = 'mp4';
                else if (messageType === 'audio') ext = 'mp3';
                else if (messageType === 'sticker') ext = 'webp';
                else if (messageType === 'document') {
                    const fname = msg.message.documentMessage?.filename || '';
                    ext = fname.includes('.') ? fname.split('.').pop() : 'pdf';
                }

                const mediaDir = path.join(__dirname, '../../media');
                if (!fs.existsSync(mediaDir)) fs.mkdirSync(mediaDir, { recursive: true });

                const localFileName = `${Date.now()}_${msg.key.id}.${ext}`;
                localFilePath = path.join(mediaDir, localFileName);

                const maxMediaBytes = 25 * 1024 * 1024; // 25MB cap (matches upload limit)
                const stream = await downloadMediaMessage(
                    msg,
                    'stream',
                    {},
                    { logger, reuploadRequest: sock.updateMediaMessage }
                );

                await new Promise((resolve, reject) => {
                    const out = fs.createWriteStream(localFilePath);
                    let size = 0;
                    let aborted = false;
                    stream.on('error', (e) => { if (!aborted) { aborted = true; out.destroy(); reject(e); } });
                    out.on('error', (e) => { if (!aborted) { aborted = true; reject(e); } });
                    out.on('drain', () => { if (!aborted) stream.resume(); });
                    stream.on('data', (chunk) => {
                        size += chunk.length;
                        if (size > maxMediaBytes) {
                            aborted = true;
                            stream.destroy();
                            out.destroy();
                            reject(new Error('Media exceeds size cap'));
                            return;
                        }
                        if (!out.write(chunk)) stream.pause();
                    });
                    stream.on('end', () => {
                        if (aborted) return;
                        out.end(() => resolve());
                    });
                });

                mediaUrl = `/media/${localFileName}`;

                // Record which session owns this file so GET /media/<name> can be
                // authorised per file. A failure here must not drop the message,
                // so it is logged and swallowed (the file stays admin-only).
                try {
                    const MediaObject = require('../models/MediaObject');
                    MediaObject.register(localFileName, { sessionId, source: 'chat-download' });
                } catch (regErr) {
                    console.error('[WhatsApp] Media ownership registration failed:', regErr.message);
                }
            } catch (mediaErr) {
                console.error(`[WhatsApp] Media download failed for msg ${msg.key.id}:`, mediaErr.message);
                // Remove any partial/oversized file so the disk is not filled.
                if (localFilePath && fs.existsSync(localFilePath)) {
                    try { fs.unlinkSync(localFilePath); } catch (e) { /* ignore */ }
                }
                mediaUrl = msg.message[messageType + 'Message']?.url || null;
            }
        }

        // 1. Cache message in database for Live Support Inbox
        try {
            const ChatMessage = require('../models/ChatMessage');
            ChatMessage.save({
                id: msg.key.id,
                sessionId,
                remoteJid,
                senderName,
                fromMe,
                messageType,
                body: textBody,
                mediaUrl
            });
        } catch (e) {
            console.error('[WhatsApp] ChatMessage save error:', e.message);
        }

        // 2. Auto-reply rule evaluation (supports external incoming AND self-testing on own number)
        const myNumber = sock.user?.id ? sock.user.id.split(':')[0].split('@')[0] : null;
        const isSelfChat = fromMe && myNumber && remoteJid.includes(myNumber);

        if ((!fromMe || isSelfChat) && textBody) {
            try {
                const AutoReply = require('../models/AutoReply');
                const rule = AutoReply.findMatchingReply(sessionId, textBody);
                let matchedRule = false;

                if (rule && rule.is_active) {
                    matchedRule = true;
                    console.log(`[AutoReply] Match found for keyword "${rule.keyword}" on session ${sessionId}`);

                    let replyPayload = rule.response_payload;
                    try {
                        replyPayload = JSON.parse(rule.response_payload);
                    } catch (e) {}

                    if (rule.response_type === 'image') {
                        const imgUrl = typeof replyPayload === 'object' ? (replyPayload.url || replyPayload.link) : String(replyPayload);
                        const caption = typeof replyPayload === 'object' ? (replyPayload.caption || replyPayload.body || '') : '';
                        const resolvedUrl = (typeof imgUrl === 'string' && imgUrl.startsWith('/media/')) ? path.join(__dirname, '../../media', path.basename(imgUrl)) : imgUrl;
                        if (resolvedUrl) {
                            await sock.sendMessage(remoteJid, { image: { url: resolvedUrl }, caption }, { quoted: msg });
                            const ChatMessage = require('../models/ChatMessage');
                            ChatMessage.save({
                                sessionId,
                                remoteJid,
                                senderName: 'AutoResponder',
                                fromMe: 1,
                                messageType: 'image',
                                body: caption || '[Image]',
                                mediaUrl: imgUrl
                            });
                        }
                    } else if (rule.response_type === 'document') {
                        const docUrl = typeof replyPayload === 'object' ? (replyPayload.url || replyPayload.link) : String(replyPayload);
                        const fileName = typeof replyPayload === 'object' ? (replyPayload.fileName || replyPayload.filename || 'document') : 'document';
                        const caption = typeof replyPayload === 'object' ? (replyPayload.caption || replyPayload.body || '') : '';
                        const resolvedUrl = (typeof docUrl === 'string' && docUrl.startsWith('/media/')) ? path.join(__dirname, '../../media', path.basename(docUrl)) : docUrl;
                        if (resolvedUrl) {
                            await sock.sendMessage(remoteJid, { document: { url: resolvedUrl }, fileName, caption }, { quoted: msg });
                            const ChatMessage = require('../models/ChatMessage');
                            ChatMessage.save({
                                sessionId,
                                remoteJid,
                                senderName: 'AutoResponder',
                                fromMe: 1,
                                messageType: 'document',
                                body: fileName || caption || '[Document]',
                                mediaUrl: docUrl
                            });
                        }
                    } else {
                        const replyText = typeof replyPayload === 'object' ? (replyPayload.body || replyPayload.text || String(replyPayload)) : String(replyPayload);
                        await sock.sendMessage(remoteJid, { text: replyText }, { quoted: msg });
                        
                        // Save auto-reply message into ChatMessage cache as outgoing
                        const ChatMessage = require('../models/ChatMessage');
                        ChatMessage.save({
                            sessionId,
                            remoteJid,
                            senderName: 'AutoResponder',
                            fromMe: 1,
                            messageType: 'text',
                            body: replyText
                        });
                    }
                }

                // AI Chatbot fallback if no keyword rule matched
                if (!matchedRule) {
                    const aiChatbot = require('./aiChatbot');
                    const aiReply = await aiChatbot.generateResponse({ sessionId, remoteJid, userText: textBody });
                    if (aiReply) {
                        console.log(`[AI Chatbot] Sending AI response for session ${sessionId} to ${remoteJid}`);
                        await sock.sendMessage(remoteJid, { text: aiReply }, { quoted: msg });

                        const ChatMessage = require('../models/ChatMessage');
                        ChatMessage.save({
                            sessionId,
                            remoteJid,
                            senderName: 'AI Assistant',
                            fromMe: 1,
                            messageType: 'text',
                            body: aiReply
                        });
                    }
                }
            } catch (err) {
                console.error(`[AutoReply/AI] Execution error:`, err.message);
            }
        }

        if (!fromMe && onMessage) {
            onMessage(sessionId, msg);
        }
    });

    return sock;
}

/**
 * Disconnect a session
 * @param {string} sessionId - Session ID
 */
function disconnect(sessionId) {
    if (reconnectTimeouts.has(sessionId)) {
        clearTimeout(reconnectTimeouts.get(sessionId));
        reconnectTimeouts.delete(sessionId);
    }
    const sock = activeSockets.get(sessionId);
    if (sock) {
        // Remove from the map BEFORE ending so the socket's late 'close' event
        // sees isCurrentSocket() === false and does not schedule a reconnect.
        activeSockets.delete(sessionId);
        try {
            sock.end();
        } catch (e) {}
    }
    activeQrCodes.delete(sessionId);
    retryCounters.delete(sessionId);
}

/**
 * Get socket for a session
 * @param {string} sessionId - Session ID
 * @returns {object|null} Socket or null
 */
function getSocket(sessionId) {
    return activeSockets.get(sessionId) || null;
}

/**
 * Get active QR code string for a session
 * @param {string} sessionId - Session ID
 * @returns {string|null} QR code or null
 */
function getQr(sessionId) {
    return activeQrCodes.get(sessionId) || null;
}

/**
 * Check if session is connected
 * @param {string} sessionId - Session ID
 * @returns {boolean} True if connected
 */
function isConnected(sessionId) {
    const sock = activeSockets.get(sessionId);
    return sock?.user != null;
}

/**
 * Delete session data
 * @param {string} sessionId - Session ID
 */
function deleteSessionData(sessionId) {
    if (!require('../utils/validation').isValidId(sessionId)) {
        return;
    }

    disconnect(sessionId);
    activeQrCodes.delete(sessionId);

    const sessionDir = path.join(AUTH_DIR, sessionId);
    if (fs.existsSync(sessionDir)) {
        fs.rmSync(sessionDir, { recursive: true, force: true });
    }

    Session.delete(sessionId);
}

/**
 * Get all active sessions
 * @returns {Map} Active sockets
 */
function getActiveSessions() {
    return activeSockets;
}

/**
 * Get all joined WhatsApp groups and participants for a session
 * @param {string} sessionId - Session ID
 */
async function getJoinedGroups(sessionId) {
    const sock = activeSockets.get(sessionId);
    if (!sock) throw new Error('Session is not connected');
    const groupMap = await sock.groupFetchAllParticipating();
    return Object.values(groupMap).map(g => ({
        id: g.id,
        subject: g.subject,
        owner: g.owner,
        creation: g.creation,
        participantsCount: g.participants?.length || 0,
        participants: g.participants?.map(p => ({
            id: p.id,
            number: p.id.split('@')[0],
            admin: p.admin || null
        })) || []
    }));
}

/**
 * Send a text message using an active session socket
 * @param {string} sessionId - Session ID
 * @param {string} toJid - Target JID (e.g., number@s.whatsapp.net)
 * @param {string} text - Message content
 */
async function sendTextMessage(sessionId, toJid, text) {
    const { jidNormalizedUser } = require('@whiskeysockets/baileys');
    const sock = activeSockets.get(sessionId);
    if (!sock) throw new Error(`Session ${sessionId} is not connected`);
    const jid = jidNormalizedUser(toJid);
    return await sock.sendMessage(jid, { text });
}

module.exports = {
    connect,
    disconnect,
    getSocket,
    getQr,
    isConnected,
    deleteSessionData,
    getActiveSessions,
    getJoinedGroups,
    sendTextMessage,
    AUTH_DIR
};
