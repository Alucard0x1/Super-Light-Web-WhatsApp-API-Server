/**
 * Media Serving Route
 *
 * Serves files from media/ (campaign uploads + incoming WhatsApp media) with
 * PER-FILE authorisation.
 *
 * Previously any dashboard session or any session bearer token could read any
 * file whose (random) name it knew. Access is now decided by the ownership
 * recorded in media_objects (see models/MediaObject):
 *   - admins                 -> any file
 *   - session bearer token   -> only files owned by that session
 *   - dashboard user         -> only files of sessions they own, or that they
 *                               uploaded themselves
 *   - ownerless/legacy files -> admins only
 *
 * Kept in its own module (rather than inline in index.js) so the authorisation
 * path can be tested over real HTTP.
 */

const express = require('express');
const path = require('path');
const router = express.Router();
const response = require('../utils/response');
const MediaObject = require('../models/MediaObject');
// Shared identity resolver, so media access cannot drift from the dashboard
// middleware or the API router.
const { resolvePrincipal } = require('../middleware/auth');

const MEDIA_ROOT = path.join(__dirname, '../../media');

router.get('/:fileName', (req, res) => {
    const principal = resolvePrincipal(req);
    if (!principal) {
        return response.error(res, 'Authentication required', 401);
    }

    // A media id is a single path segment: reject separators/traversal outright.
    // res.sendFile({ root }) contains the path as a second line of defence.
    const fileName = req.params.fileName;
    if (!fileName || fileName !== path.basename(fileName) || fileName.includes('..')) {
        return response.error(res, 'Invalid media reference', 400);
    }

    const ownership = MediaObject.resolveOwnership(fileName);
    if (!MediaObject.canAccess(ownership, principal)) {
        return response.forbidden(res, 'Access denied for this media file');
    }

    // sendFile keeps Range / conditional-GET support, which the Live Inbox needs
    // for inline <video> and <audio> seeking.
    return res.sendFile(fileName, {
        root: MEDIA_ROOT,
        maxAge: '1h',
        headers: { 'Content-Disposition': 'inline' }
    }, (err) => {
        if (!err || res.headersSent) return;
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
            return response.notFound(res, 'Media not found');
        }
        return response.serverError(res, 'Failed to serve media', err);
    });
});

// Nested paths and other methods are not media ids.
router.use((req, res) => response.notFound(res, `Route ${req.method} ${req.path} not found`));

module.exports = router;
module.exports.MEDIA_ROOT = MEDIA_ROOT;
module.exports.resolvePrincipal = resolvePrincipal;
