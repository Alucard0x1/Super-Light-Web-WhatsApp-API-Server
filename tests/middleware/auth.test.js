/**
 * Authentication Middleware Unit Tests
 *
 * resolvePrincipal() is the single source of truth for request identity, so
 * these tests also pin the hardened contract: a session that claims
 * adminAuthed WITHOUT an identity (no userEmail, and not the legacy env-password
 * admin) is rejected. That case used to be let straight through.
 */

jest.mock('../../src/models/User', () => ({
    findByEmail: jest.fn()
}));

jest.mock('../../src/models/Session', () => ({
    findByToken: jest.fn()
}));

jest.mock('../../src/utils/response', () => ({
    unauthorized: jest.fn(),
    forbidden: jest.fn()
}));

const {
    resolvePrincipal,
    requireAuth,
    requireAdmin,
    getCurrentUser,
    attachUser
} = require('../../src/middleware/auth');
const response = require('../../src/utils/response');
const User = require('../../src/models/User');
const Session = require('../../src/models/Session');

describe('Auth Middleware', () => {
    let mockRes, mockNext;

    beforeEach(() => {
        jest.clearAllMocks();
        mockRes = { clearCookie: jest.fn() };
        mockNext = jest.fn();
    });

    describe('requireAuth', () => {
        test('rejects missing session', () => {
            requireAuth({}, mockRes, mockNext);
            expect(response.unauthorized).toHaveBeenCalledWith(mockRes, 'Login required');
            expect(mockNext).not.toHaveBeenCalled();
        });

        test('rejects unauthenticated session', () => {
            requireAuth({ session: {} }, mockRes, mockNext);
            expect(response.unauthorized).toHaveBeenCalledWith(mockRes, 'Login required');
            expect(mockNext).not.toHaveBeenCalled();
        });

        test('allows legacy-admin session without user row', () => {
            const req = { session: { adminAuthed: true, userId: 'legacy-admin' } };
            requireAuth(req, mockRes, mockNext);
            expect(mockNext).toHaveBeenCalled();
            expect(User.findByEmail).not.toHaveBeenCalled();
        });

        test('HARDENING: rejects adminAuthed session with no identity', () => {
            // No userEmail and not legacy-admin: previously passed straight
            // through without any database re-validation.
            const req = {
                session: {
                    adminAuthed: true,
                    userRole: 'admin',
                    userId: 'u1',
                    destroy: jest.fn((cb) => cb())
                }
            };
            requireAuth(req, mockRes, mockNext);
            expect(User.findByEmail).not.toHaveBeenCalled();
            expect(req.session.destroy).toHaveBeenCalled();
            expect(response.unauthorized).toHaveBeenCalledWith(mockRes, 'Login required');
            expect(mockNext).not.toHaveBeenCalled();
        });

        test('allows active user', () => {
            User.findByEmail.mockReturnValue({ is_active: 1, role: 'admin', email: 'a@b.com' });
            const req = {
                session: { adminAuthed: true, userId: 'u1', userEmail: 'a@b.com', userRole: 'admin' }
            };
            requireAuth(req, mockRes, mockNext);
            expect(User.findByEmail).toHaveBeenCalledWith('a@b.com');
            expect(mockNext).toHaveBeenCalled();
        });

        test('destroys session for inactive user', () => {
            User.findByEmail.mockReturnValue({ is_active: 0 });
            const req = {
                session: {
                    adminAuthed: true,
                    userId: 'u1',
                    userEmail: 'a@b.com',
                    destroy: jest.fn((cb) => cb())
                }
            };
            requireAuth(req, mockRes, mockNext);
            expect(req.session.destroy).toHaveBeenCalled();
            expect(mockRes.clearCookie).toHaveBeenCalledWith('connect.sid');
            expect(response.unauthorized).toHaveBeenCalledWith(mockRes, 'Login required');
            expect(mockNext).not.toHaveBeenCalled();
        });

        test('destroys session when user row is missing', () => {
            User.findByEmail.mockReturnValue(null);
            const req = {
                session: {
                    adminAuthed: true,
                    userId: 'u1',
                    userEmail: 'a@b.com',
                    destroy: jest.fn((cb) => cb())
                }
            };
            requireAuth(req, mockRes, mockNext);
            expect(req.session.destroy).toHaveBeenCalled();
            expect(response.unauthorized).toHaveBeenCalled();
        });

        test('syncs role changes without re-login', () => {
            User.findByEmail.mockReturnValue({ is_active: 1, role: 'user', email: 'a@b.com' });
            const req = {
                session: {
                    adminAuthed: true,
                    userId: 'u1',
                    userEmail: 'a@b.com',
                    userRole: 'admin',
                    save: jest.fn((cb) => cb && cb())
                }
            };
            requireAuth(req, mockRes, mockNext);
            expect(req.session.userRole).toBe('user');
            expect(req.session.save).toHaveBeenCalled();
            expect(mockNext).toHaveBeenCalled();
        });
    });

    describe('requireAdmin', () => {
        test('rejects unauthenticated session', () => {
            requireAdmin({ session: {} }, mockRes, mockNext);
            expect(response.unauthorized).toHaveBeenCalledWith(mockRes, 'Login required');
            expect(mockNext).not.toHaveBeenCalled();
        });

        test('rejects non-admin role', () => {
            User.findByEmail.mockReturnValue({ is_active: 1, role: 'user', email: 'a@b.com' });
            const req = {
                session: { adminAuthed: true, userRole: 'user', userEmail: 'a@b.com', userId: 'u1' }
            };
            requireAdmin(req, mockRes, mockNext);
            expect(response.forbidden).toHaveBeenCalledWith(mockRes, 'Admin access required');
            expect(mockNext).not.toHaveBeenCalled();
        });

        test('allows admin role', () => {
            User.findByEmail.mockReturnValue({ is_active: 1, role: 'admin', email: 'a@b.com' });
            const req = {
                session: { adminAuthed: true, userRole: 'admin', userEmail: 'a@b.com', userId: 'u1' }
            };
            requireAdmin(req, mockRes, mockNext);
            expect(mockNext).toHaveBeenCalled();
        });
    });

    describe('resolvePrincipal', () => {
        test('returns null for an anonymous request', () => {
            expect(resolvePrincipal({})).toBeNull();
            expect(resolvePrincipal({ session: {} })).toBeNull();
        });

        test('resolves a session bearer token to its session', () => {
            Session.findByToken.mockReturnValue({ id: 'sess-1', owner_email: 'o@b.com' });
            const principal = resolvePrincipal({ headers: { authorization: 'Bearer tok-1' } });

            expect(Session.findByToken).toHaveBeenCalledWith('tok-1');
            expect(principal).toEqual({
                email: 'o@b.com',
                role: 'user',
                sessionId: 'sess-1',
                legacy: false
            });
        });

        test('an unknown token resolves to null', () => {
            Session.findByToken.mockReturnValue(null);
            expect(resolvePrincipal({ headers: { authorization: 'Bearer nope' } })).toBeNull();
        });
    });

    describe('getCurrentUser / attachUser', () => {
        test('getCurrentUser returns null when not authed', () => {
            expect(getCurrentUser({ session: {} })).toBeNull();
            expect(getCurrentUser({})).toBeNull();
        });

        test('getCurrentUser returns user info when authed', () => {
            User.findByEmail.mockReturnValue({ is_active: 1, role: 'admin', email: 'a@b.com' });
            const info = getCurrentUser({
                session: { adminAuthed: true, userEmail: 'a@b.com', userRole: 'admin', userId: 'u1' }
            });
            expect(info).toEqual({ email: 'a@b.com', role: 'admin', id: 'u1' });
        });

        test('attachUser sets req.user and continues', () => {
            User.findByEmail.mockReturnValue({ is_active: 1, role: 'user', email: 'a@b.com' });
            const req = {
                session: { adminAuthed: true, userEmail: 'a@b.com', userRole: 'user', userId: 'u2' }
            };
            attachUser(req, mockRes, mockNext);
            expect(req.user).toEqual({ email: 'a@b.com', role: 'user', id: 'u2' });
            expect(mockNext).toHaveBeenCalled();
        });
    });
});
