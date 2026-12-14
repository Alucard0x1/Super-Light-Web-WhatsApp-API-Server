/**
 * Per-file media authorisation.
 *
 * Serves over real HTTP against the real router, so the middleware chain and the
 * ownership lookup are both exercised. Ownership comes from media_objects, with
 * a chat_messages fallback for files written before that table existed.
 *
 * The secure expectation is asserted throughout: a caller may only read a file
 * it owns (or, for admins, any file).
 */

const os = require('os');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const express = require('express');

const TMP_DB = path.join(os.tmpdir(), `wa-media-access-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = TMP_DB;

jest.mock('sanitize-html', () => jest.fn((html) => html));
jest.mock('@whiskeysockets/baileys', () => ({ jidNormalizedUser: jest.fn(jid => jid.toLowerCase()) }));

const mediaRouter = require('../../src/routes/media');
const MediaObject = require('../../src/models/MediaObject');
const { db } = require('../../src/config/database');

const MEDIA_DIR = path.join(__dirname, '../../media');

// Tenant A owns session A; tenant B owns session B. adminUser is an admin with
// no sessions of its own.
const OWNER_A = 'owner-a@example.com';
const OWNER_B = 'owner-b@example.com';
const ADMIN = 'admin@example.com';
const SESSION_A = 'sess-a';
const SESSION_B = 'sess-b';
const TOKEN_A = 'token-session-a';
const TOKEN_B = 'token-session-b';

const UPLOADED_BY_A = 'test-media-uploaded-by-a.png';
const UPLOADED_BY_B = 'test-media-uploaded-by-b.png';
const CHAT_MEDIA_OF_A = 'test-media-chat-of-a.jpg';
const OWNERLESS = 'test-media-ownerless.png';

const createdFiles = [];
let server;
let base;
let injectedSession = null;

function writeMediaFile(name, bytes = [0x89, 0x50, 0x4e, 0x47]) {
    const filePath = path.join(MEDIA_DIR, name);
    fs.writeFileSync(filePath, Buffer.from(bytes));
    createdFiles.push(filePath);
    return filePath;
}

function insertUser(email, role) {
    db.prepare(`
        INSERT INTO users (id, email, password, role, created_at, is_active)
        VALUES (?, ?, 'x', ?, datetime('now'), 1)
    `).run(`id-${email}`, email, role);
}

beforeAll(done => {
    insertUser(OWNER_A, 'user');
    insertUser(OWNER_B, 'user');
    insertUser(ADMIN, 'admin');

    db.prepare(`
        INSERT INTO whatsapp_sessions (id, owner_email, token, status, created_at, updated_at)
        VALUES (?, ?, ?, 'CONNECTED', datetime('now'), datetime('now'))
    `).run(SESSION_A, OWNER_A, TOKEN_A);
    db.prepare(`
        INSERT INTO whatsapp_sessions (id, owner_email, token, status, created_at, updated_at)
        VALUES (?, ?, ?, 'CONNECTED', datetime('now'), datetime('now'))
    `).run(SESSION_B, OWNER_B, TOKEN_B);

    writeMediaFile(UPLOADED_BY_A);
    writeMediaFile(UPLOADED_BY_B);
    writeMediaFile(CHAT_MEDIA_OF_A);
    writeMediaFile(OWNERLESS);

    // Registry-based ownership (uploads).
    MediaObject.register(UPLOADED_BY_A, { ownerEmail: OWNER_A, source: 'upload' });
    MediaObject.register(UPLOADED_BY_B, { ownerEmail: OWNER_B, source: 'upload' });

    // Pre-registry file: ownership only discoverable via chat_messages.
    db.prepare(`
        INSERT INTO chat_messages (id, session_id, remote_jid, from_me, message_type, body, media_url)
        VALUES ('msg-chat-a', ?, '628111@s.whatsapp.net', 0, 'image', '[Image]', ?)
    `).run(SESSION_A, `/media/${CHAT_MEDIA_OF_A}`);

    const app = express();
    app.use((req, res, next) => { req.session = injectedSession; next(); });
    app.use('/media', mediaRouter);

    server = app.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${server.address().port}`;
        done();
    });
});

afterAll(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    try {
        db.close();
    } catch (err) {
        // already closed
    }
    for (const file of createdFiles) {
        try {
            fs.unlinkSync(file);
        } catch (err) {
            // best effort
        }
    }
    for (const suffix of ['', '-wal', '-shm']) {
        try {
            fs.unlinkSync(TMP_DB + suffix);
        } catch (err) {
            // best effort
        }
    }
});

beforeEach(() => {
    injectedSession = null;
});

const fetchMedia = (name, { token, session } = {}) => {
    injectedSession = session || null;
    return axios.get(`${base}/media/${name}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        validateStatus: () => true,
        responseType: 'arraybuffer'
    });
};

describe('media files are authorised per file', () => {
    test('anonymous request is rejected', async () => {
        const res = await fetchMedia(UPLOADED_BY_A);
        expect(res.status).toBe(401);
    });

    test('an unknown bearer token is rejected', async () => {
        const res = await fetchMedia(UPLOADED_BY_A, { token: 'not-a-real-token' });
        expect(res.status).toBe(401);
    });

    test("a session may read a file it uploaded", async () => {
        const res = await fetchMedia(UPLOADED_BY_A, { token: TOKEN_A });
        expect(res.status).toBe(200);
    });

    test('a session may NOT read another session\'s upload', async () => {
        const res = await fetchMedia(UPLOADED_BY_B, { token: TOKEN_A });
        expect(res.status).toBe(403);
    });

    test('both directions are blocked (symmetric)', async () => {
        const res = await fetchMedia(UPLOADED_BY_A, { token: TOKEN_B });
        expect(res.status).toBe(403);
    });

    test('chat media is readable by the session that received it (chat_messages fallback)', async () => {
        const res = await fetchMedia(CHAT_MEDIA_OF_A, { token: TOKEN_A });
        expect(res.status).toBe(200);
    });

    test('chat media is NOT readable by another session', async () => {
        const res = await fetchMedia(CHAT_MEDIA_OF_A, { token: TOKEN_B });
        expect(res.status).toBe(403);
    });

    test('a dashboard user may read media of the session they own', async () => {
        const res = await fetchMedia(CHAT_MEDIA_OF_A, {
            session: { adminAuthed: true, userEmail: OWNER_A, userRole: 'user', userId: 'id-a' }
        });
        expect(res.status).toBe(200);
    });

    test('a dashboard user may NOT read another user\'s media', async () => {
        const res = await fetchMedia(UPLOADED_BY_B, {
            session: { adminAuthed: true, userEmail: OWNER_A, userRole: 'user', userId: 'id-a' }
        });
        expect(res.status).toBe(403);
    });

    test('an admin may read any file', async () => {
        const res = await fetchMedia(UPLOADED_BY_B, {
            session: { adminAuthed: true, userEmail: ADMIN, userRole: 'admin', userId: 'id-admin' }
        });
        expect(res.status).toBe(200);
    });

    test('an ownerless file is admin-only', async () => {
        const asUser = await fetchMedia(OWNERLESS, { token: TOKEN_A });
        expect(asUser.status).toBe(403);

        const asAdmin = await fetchMedia(OWNERLESS, {
            session: { adminAuthed: true, userEmail: ADMIN, userRole: 'admin', userId: 'id-admin' }
        });
        expect(asAdmin.status).toBe(200);
    });

    test('a missing file does not reveal whether it exists to a non-admin', async () => {
        // 403 (not 404) for non-admins: an unknown name is treated as
        // unowned, so the response does not disclose file existence.
        const asUser = await fetchMedia('does-not-exist.png', { token: TOKEN_A });
        expect(asUser.status).toBe(403);

        // An admin clears the ownership gate and then gets a real 404.
        const asAdmin = await fetchMedia('does-not-exist.png', {
            session: { adminAuthed: true, userEmail: ADMIN, userRole: 'admin', userId: 'id-admin' }
        });
        expect(asAdmin.status).toBe(404);
    });

    test('deactivated dashboard users lose access', async () => {
        db.prepare('UPDATE users SET is_active = 0 WHERE email = ?').run(OWNER_A);
        try {
            const res = await fetchMedia(UPLOADED_BY_A, {
                session: { adminAuthed: true, userEmail: OWNER_A, userRole: 'user', userId: 'id-a' }
            });
            expect(res.status).toBe(401);
        } finally {
            db.prepare('UPDATE users SET is_active = 1 WHERE email = ?').run(OWNER_A);
        }
    });

    test('traversal in the file name is refused', async () => {
        injectedSession = null;
        const attempts = [
            '/media/..%2F..%2Fpackage.json',
            '/media/%2Fetc%2Fpasswd',
            '/media/..%5Cpackage.json'
        ];
        for (const url of attempts) {
            const res = await axios.get(base + url, {
                headers: { Authorization: `Bearer ${TOKEN_A}` },
                validateStatus: () => true
            });
            expect([400, 404]).toContain(res.status);
            expect(JSON.stringify(res.data)).not.toContain('"name": "super-light');
        }
    });
});
