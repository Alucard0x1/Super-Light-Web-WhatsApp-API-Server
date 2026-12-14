/**
 * MediaObject Model
 *
 * Tracks ownership of files stored in media/, so that serving a file can be
 * authorised per file instead of allowing any authenticated caller to read any
 * file whose (random) name it happens to know.
 *
 * Two writers register ownership:
 *   - POST /api/v1/media          dashboard upload, or upload via session token
 *   - services/whatsapp.js        incoming WhatsApp media auto-download
 *
 * Files created before this table existed have no row. resolveOwnership() then
 * falls back to chat_messages, which has always recorded '/media/<name>'
 * together with its session_id, so existing chat media keeps working without a
 * migration. A file that is still unresolved is treated as ownerless, which
 * only an admin may read.
 */

const { db } = require('../config/database');
const Session = require('./Session');

class MediaObject {
    /**
     * Record (or refresh) ownership for a stored file.
     * Existing non-null values are preserved, so a later reference cannot
     * silently clear a known owner.
     */
    static register(fileName, { ownerEmail = null, sessionId = null, source = 'upload' } = {}) {
        if (!fileName) return null;

        const stmt = db.prepare(`
            INSERT INTO media_objects (file_name, owner_email, session_id, source, created_at)
            VALUES (?, ?, ?, ?, datetime('now'))
            ON CONFLICT(file_name) DO UPDATE SET
                owner_email = COALESCE(excluded.owner_email, media_objects.owner_email),
                session_id = COALESCE(excluded.session_id, media_objects.session_id)
        `);
        stmt.run(fileName, ownerEmail || null, sessionId || null, source);

        return this.find(fileName);
    }

    static find(fileName) {
        if (!fileName) return null;
        const stmt = db.prepare('SELECT * FROM media_objects WHERE file_name = ?');
        return stmt.get(fileName) || null;
    }

    /**
     * Ownership of a stored media file.
     * @param {string} fileName - bare file name (no directory component)
     * @returns {{owner_email: string|null, session_id: string|null, source: string}|null}
     *          null when ownership cannot be established (ownerless/legacy file)
     */
    static resolveOwnership(fileName) {
        if (!fileName) return null;

        const direct = this.find(fileName);
        if (direct) {
            return {
                owner_email: direct.owner_email || null,
                session_id: direct.session_id || null,
                source: direct.source || 'registry'
            };
        }

        // Pre-registry files: chat_messages stores '/media/<name>' with its session.
        const stmt = db.prepare(`
            SELECT session_id FROM chat_messages
            WHERE media_url = ? AND session_id IS NOT NULL
            LIMIT 1
        `);
        const row = stmt.get(`/media/${fileName}`);
        if (row && row.session_id) {
            return { owner_email: null, session_id: row.session_id, source: 'chat_history' };
        }

        return null;
    }

    /**
     * Decide whether an authenticated principal may read a stored file.
     *
     * @param {object|null} ownership - result of resolveOwnership()
     * @param {{email?: string|null, role?: string, sessionId?: string|null}} principal
     * @returns {boolean}
     */
    static canAccess(ownership, principal) {
        if (!principal) return false;

        // Dashboard admins keep full access (they can already browse every session).
        if (principal.role === 'admin') return true;

        // Ownerless file (legacy/orphaned): admin-only, because ownership of a
        // non-admin caller cannot be proven.
        if (!ownership) return false;

        // The caller's token was issued for the session that owns the file.
        if (principal.sessionId && ownership.session_id &&
            principal.sessionId === ownership.session_id) {
            return true;
        }

        // The caller uploaded the file themselves (dashboard upload, or an upload
        // made with a session token from the same account).
        if (principal.email && ownership.owner_email &&
            principal.email === ownership.owner_email) {
            return true;
        }

        // The file belongs to a session this user owns.
        if (principal.email && ownership.session_id) {
            const session = Session.findById(ownership.session_id);
            if (session && session.owner_email === principal.email) return true;
        }

        return false;
    }
}

module.exports = MediaObject;
