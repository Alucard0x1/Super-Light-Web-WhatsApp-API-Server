/**
 * Authentication Middleware
 * Handles session-based authentication for admin dashboard.
 *
 * `resolvePrincipal()` is the single source of truth for "who is this request?".
 * The dashboard middleware, the API router, the chats router and the media route
 * all use it, so they cannot drift apart — previously each had its own copy and
 * they disagreed (e.g. a session with adminAuthed but no userEmail was let
 * through by this middleware while the API path crashed on it).
 */

const response = require('../utils/response');
const User = require('../models/User');
const Session = require('../models/Session');

/**
 * Resolve the caller.
 *
 * Accepts an authenticated dashboard session or a session bearer token, and
 * re-validates sessions against the users table so deactivated users and role
 * downgrades take effect immediately. Legacy env-password sessions are exempt
 * (there is no user row to re-validate), as before.
 *
 * @returns {{email: string|null, role: string, sessionId: string|null,
 *            legacy: boolean}|null} null when unauthenticated
 */
function resolvePrincipal(req) {
    // 1. Dashboard session
    if (req.session && req.session.adminAuthed) {
        // Legacy env-password admin: no user row to re-validate.
        if (req.session.userId === 'legacy-admin') {
            return {
                email: req.session.userEmail || null,
                role: 'admin',
                sessionId: null,
                legacy: true
            };
        }

        // A session claiming to be authenticated with no identity is not trusted.
        if (!req.session.userEmail) return null;

        const user = User.findByEmail(req.session.userEmail);
        if (!user || !user.is_active) return null;

        // Sync role changes (e.g. an admin demoted this user) without a re-login.
        if (user.role !== req.session.userRole) {
            req.session.userRole = user.role;
            req.session.save(() => {});
        }

        return { email: user.email, role: user.role, sessionId: null, legacy: false };
    }

    // 2. Session bearer token: acts as the session it was issued for.
    const authHeader = req.headers && req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (token) {
        const sessionRecord = Session.findByToken(token);
        if (sessionRecord) {
            return {
                email: sessionRecord.owner_email || null,
                role: 'user',
                sessionId: sessionRecord.id,
                legacy: false
            };
        }
    }

    return null;
}

/**
 * Require authentication.
 * Re-validates against the users table on every request so that deactivated
 * users and role downgrades take effect immediately.
 */
function requireAuth(req, res, next) {
    const principal = resolvePrincipal(req);

    if (!principal) {
        if (req.session && req.session.adminAuthed) {
            // Session existed but is no longer valid: clear it before rejecting.
            return req.session.destroy(() => {
                res.clearCookie('connect.sid');
                return response.unauthorized(res, 'Login required');
            });
        }
        return response.unauthorized(res, 'Login required');
    }

    req.principal = principal;
    return next();
}

/**
 * Require admin role
 * Used for admin-only operations
 */
function requireAdmin(req, res, next) {
    requireAuth(req, res, () => {
        if (!req.principal || req.principal.role !== 'admin') {
            return response.forbidden(res, 'Admin access required');
        }
        return next();
    });
}

/**
 * Get current user from session
 * @param {object} req - Express request
 * @returns {object|null} Current user info
 */
function getCurrentUser(req) {
    const principal = req.principal || resolvePrincipal(req);
    if (!principal) return null;

    return {
        email: principal.email,
        role: principal.role,
        id: principal.sessionId || (req.session && req.session.userId) || null
    };
}

/**
 * Attach user to request
 * Adds req.user for convenience
 */
function attachUser(req, res, next) {
    req.user = getCurrentUser(req);
    next();
}

module.exports = {
    resolvePrincipal,
    requireAuth,
    requireAdmin,
    getCurrentUser,
    attachUser
};
