/**
 * Tenant isolation for the session bearer-token guard (validateToken)
 *
 * These tests assert the SECURE expectation: a bearer token issued for one
 * session must never grant access to another session's data or controls.
 *
 * WHY THIS IS DRIVEN OVER REAL HTTP (not router.handle() with fake req/res):
 * the bug under test is a property of express middleware SEMANTICS, namely that
 * `req.params` is EMPTY inside middleware registered with `router.use()` — it is
 * only populated once a route layer matches. api.js:1373 applies the token guard
 * with `router.use(validateToken)`, while validateToken (api.js:145) reads its
 * scope from `req.params.sessionId`. A fake-req unit test would set req.params
 * by hand and therefore SILENTLY PASS. Only a real listener reproduces it.
 *
 * Verified express behaviour (express 4.22):
 *   router.use(fn)            -> fn sees req.params = {}
 *   router.delete('/x/:id')   -> handler sees req.params = { id: '...' }
 *
 * CONSEQUENCE: for any protected route that takes its session id from the URL
 * path, validateToken resolves `sessionId` as undefined, skips its per-session
 * ownership check, and its "any known token is valid" fallback then admits an
 * arbitrary tenant's token.
 *
 * The harness mirrors production: index.js:162 body-parses globally, so
 * `req.body` is an object by the time validateToken runs.
 */

const os = require('os');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const express = require('express');

// The DB module opens (and migrates) a file at load time — keep it in the OS
// temp dir so the test never touches the repo's data/ directory.
const TMP_DB = path.join(os.tmpdir(), `wa-audit-tenant-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = TMP_DB;
// initializeApi() refuses to build the campaign manager without a valid key.
process.env.TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);

jest.mock('sanitize-html', () => jest.fn((html) => html)); // transitive ESM dep of campaigns.js
jest.mock('@whiskeysockets/baileys', () => ({
    jidNormalizedUser: jest.fn(jid => jid.toLowerCase())
}));

jest.mock('../../src/services/whatsapp', () => ({
    getJoinedGroups: jest.fn()
}));

const whatsappService = require('../../src/services/whatsapp');
const { initializeApi } = require('../../src/routes/api');
const { db } = require('../../src/config/database');

const OWNER_TOKEN = 'token-for-tenant-A';
const VICTIM_TOKEN = 'token-for-tenant-B';
const VICTIM_SESSION = 'tenantB-session';
const OWNER_SESSION = 'tenantA-session';

let server;
let base;
let deletedSessions;

beforeAll(done => {
    const sessionTokens = new Map([
        [OWNER_SESSION, OWNER_TOKEN],
        [VICTIM_SESSION, VICTIM_TOKEN]
    ]);

    deletedSessions = [];

    // API surface the routes under test do not need; stubbed to keep focus.
    const sessions = {
        get: () => null,
        has: () => false,
        keys: () => [],
        forEach: () => {}
    };

    const apiRouter = initializeApi(
        sessions,
        sessionTokens,
        async () => {},                            // createSession
        () => [],                                  // getSessionsDetails
        async id => { deletedSessions.push(id); }, // deleteSession
        () => {},                                  // log
        {},                                        // userManager
        { logLogin: async () => {} },              // activityLogger
        null                                       // broadcast
    );

    const app = express();
    app.use(express.json());                  // mirrors index.js:162
    app.use(express.urlencoded({ extended: true })); // mirrors index.js:163
    app.use('/api/v1', apiRouter);

    server = app.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${server.address().port}`;
        done();
    });
});

afterAll(async () => {
    whatsappService.getJoinedGroups.mockReset();
    // `server` is undefined if the suite failed to load; do not mask that error.
    if (server) await new Promise(resolve => server.close(resolve));
    try {
        db.close();
    } catch (err) {
        // already closed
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
    deletedSessions = [];
    whatsappService.getJoinedGroups.mockReset();
    whatsappService.getJoinedGroups.mockResolvedValue([{ id: 'group-owned-by-victim' }]);
});

const auth = token => ({ headers: { Authorization: `Bearer ${token}` }, validateStatus: () => true });
const get = (url, token) => axios.get(url, auth(token));

describe('validateToken / session bearer token isolation', () => {
    test('CONTROL: an unknown token is rejected', async () => {
        const res = await get(`${base}/api/v1/sessions/${VICTIM_SESSION}/groups`, 'not-a-real-token');

        expect(res.status).toBe(403);
        expect(whatsappService.getJoinedGroups).not.toHaveBeenCalled();
    });

    test('CONTROL: the legitimate owner can read their own groups', async () => {
        const res = await get(`${base}/api/v1/sessions/${VICTIM_SESSION}/groups`, VICTIM_TOKEN);

        expect(res.status).toBe(200);
        expect(whatsappService.getJoinedGroups).toHaveBeenCalledWith(VICTIM_SESSION);
    });

    test('CONTROL: scoping DOES hold when the id travels in query/body (visible to validateToken)', async () => {
        // POST /messages resolves its session from req.query.sessionId, which
        // validateToken can also see — so the ownership check applies correctly.
        // This isolates the defect to path-param routes.
        const res = await axios.post(
            `${base}/api/v1/messages?sessionId=${VICTIM_SESSION}`,
            { to: '6281234567890', type: 'text', text: 'x' },
            auth(OWNER_TOKEN)
        );

        expect(res.status).toBe(403);
    });

    // --- defect: session id taken from the URL path ------------------------

    test('tenant A token must not read tenant B groups (path param)', async () => {
        const res = await get(`${base}/api/v1/sessions/${VICTIM_SESSION}/groups`, OWNER_TOKEN);

        expect(res.status).toBe(403);
        expect(whatsappService.getJoinedGroups).not.toHaveBeenCalled();
    });

    test('tenant A token must not delete tenant B session (path param, destructive)', async () => {
        const res = await axios.delete(
            `${base}/api/v1/sessions/${VICTIM_SESSION}`,
            auth(OWNER_TOKEN)
        );

        expect(res.status).toBe(403);
        expect(deletedSessions).toEqual([]);
    });

    test('self-referencing ?sessionId= must not authorise a different :id', async () => {
        // Supplying the caller's OWN session id satisfies the scoped check,
        // while the handler still reads the victim id from req.params.
        const res = await get(
            `${base}/api/v1/sessions/${VICTIM_SESSION}/groups?sessionId=${OWNER_SESSION}`,
            OWNER_TOKEN
        );

        expect(res.status).toBe(403);
        expect(whatsappService.getJoinedGroups).not.toHaveBeenCalled();
    });
});

// The legacy form-data endpoint resolves its session from a body that is parsed
// AFTER the rate limiter, so its chain order is load-bearing: fields must be
// parsed before the guard, and the guard must scope against the same session the
// handler uses (including its 'putra' default). These lock in that wiring.
describe('legacy form-data endpoint token scoping', () => {
    const post = (data, token) => axios.post(
        `${base}/api/v1/legacy/message`,
        new URLSearchParams(data).toString(),
        {
            headers: {
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            validateStatus: () => true
        }
    );

    test('rejects an unauthenticated request', async () => {
        const res = await post({ phone: '6281234567890', message: 'hi' });

        expect(res.status).toBe(401);
    });

    test('rejects a token scoped to a different session named in the form body', async () => {
        const res = await post(
            { phone: '6281234567890', message: 'hi', sessionId: VICTIM_SESSION },
            OWNER_TOKEN
        );

        expect(res.status).toBe(403);
    });

    test('does not treat the implicit default session as a wildcard', async () => {
        // No sessionId supplied -> handler would use 'putra'. The token is not
        // 'putra's, so this must be a denial rather than a cross-session send.
        const res = await post({ phone: '6281234567890', message: 'hi' }, OWNER_TOKEN);

        expect(res.status).toBe(403);
    });
});
