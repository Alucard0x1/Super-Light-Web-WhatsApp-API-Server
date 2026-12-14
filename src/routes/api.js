const express = require('express');
const { jidNormalizedUser } = require('@whiskeysockets/baileys');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { randomUUID } = require('crypto');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const validator = require('validator');
const User = require('../models/User');
const ActivityLog = require('../models/ActivityLog');
const {
    validateWebhookUrl,
    validateExternalUrl,
    setWebhookUrl,
    getWebhookUrl,
    removeWebhookUrl
} = require('../services/webhook');
const { isValidId, sanitizeId, isValidPhoneNumber } = require('../utils/validation');
const { resolvePrincipal } = require('../middleware/auth');
const { safeCompare } = require('../utils/crypto');
// Security: CSRF is handled at the server level via same-origin validation (see index.js)

// Multer setup for file uploads with security validation
const mediaDir = path.join(__dirname, '../../media');

fs.mkdirSync(mediaDir, { recursive: true });
const MIME_TO_EXTENSION = {
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'application/pdf': '.pdf',
    'application/msword': '.doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/vnd.ms-excel': '.xls',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx'
};
const ALLOWED_MIME_TYPES = Object.keys(MIME_TO_EXTENSION);
const MAX_MEDIA_SIZE = 25 * 1024 * 1024;

const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, mediaDir);
    },
    filename: (req, file, cb) => {
        // A verified type controls the final extension, never the client filename.
        cb(null, `${randomUUID()}.upload`);
    }
});

// File filter validates BEFORE saving to disk (security improvement)
const fileFilter = (req, file, cb) => {
    if (ALLOWED_MIME_TYPES.includes(file.mimetype)) {
        cb(null, true);
    } else {
        cb(new Error('Invalid file type. Allowed: JPEG, PNG, GIF, WebP, PDF, DOC, DOCX, XLS, XLSX.'), false);
    }
};

const upload = multer({
    storage,
    fileFilter,
    limits: { fileSize: MAX_MEDIA_SIZE }
});

function mediaTypeFromSignature(filePath, declaredMime) {
    // The path is generated server-side by multer (randomUUID in mediaDir),
    // but contain it anyway: never open a file that resolves outside mediaDir.
    const baseDir = path.resolve(mediaDir);
    const resolvedPath = path.resolve(filePath);
    if (!resolvedPath.startsWith(baseDir + path.sep)) {
        return null;
    }
    const fd = fs.openSync(resolvedPath, 'r');
    const header = Buffer.alloc(16);
    let bytesRead;
    try {
        bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    } finally {
        fs.closeSync(fd);
    }
    const startsWith = (bytes) => bytesRead >= bytes.length && header.subarray(0, bytes.length).equals(Buffer.from(bytes));

    if (startsWith([0xff, 0xd8, 0xff])) return { extension: '.jpg', kind: 'image' };
    if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { extension: '.png', kind: 'image' };
    if (header.subarray(0, 6).toString('ascii') === 'GIF87a' || header.subarray(0, 6).toString('ascii') === 'GIF89a') return { extension: '.gif', kind: 'image' };
    if (header.subarray(0, 4).toString('ascii') === 'RIFF' && header.subarray(8, 12).toString('ascii') === 'WEBP') return { extension: '.webp', kind: 'image' };
    if (header.subarray(0, 5).toString('ascii') === '%PDF-') return { extension: '.pdf', kind: 'document' };
    const isOle = startsWith([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    if (isOle && ['application/msword', 'application/vnd.ms-excel'].includes(declaredMime)) {
        return { extension: MIME_TO_EXTENSION[declaredMime], kind: 'document' };
    }
    const isZip = startsWith([0x50, 0x4b, 0x03, 0x04]) || startsWith([0x50, 0x4b, 0x05, 0x06]) || startsWith([0x50, 0x4b, 0x07, 0x08]);
    if (isZip && ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'].includes(declaredMime)) {
        return { extension: MIME_TO_EXTENSION[declaredMime], kind: 'document' };
    }
    return null;
}

function initializeApi(sessions, sessionTokens, createSession, getSessionsDetails, deleteSession, log, userManager, activityLogger, broadcast = null) {
    const router = express.Router();

    // Helper to sanitize sensitive data from logs
    const sanitizeBody = (body) => {
        if (!body || typeof body !== 'object') return body;
        const sanitized = { ...body };
        const sensitiveKeys = ['password', 'token', 'access_token', 'auth', 'credit_card', 'ssn', 'email', 'phone', 'recipient', 'message', 'content', 'file'];

        Object.keys(sanitized).forEach(key => {
            if (sensitiveKeys.some(s => key.toLowerCase().includes(s))) {
                sanitized[key] = '[REDACTED]';
            }
        });
        return sanitized;
    };

    // Security middlewares
    router.use(helmet());

    // More lenient rate limiter for authenticated dashboard requests
    const apiLimiter = rateLimit({
        windowMs: 1 * 60 * 1000,
        max: 100, // Increased from 30 to 100 requests per minute
        message: { status: 'error', message: 'Too many requests, please try again later.' },
        skip: (req) => {
            // Skip rate limiting for authenticated admin users
            return req.session && req.session.adminAuthed;
        },
        // Do not trust proxy headers unless express 'trust proxy' is configured
        validate: { trustProxy: false },
        standardHeaders: true,
        legacyHeaders: false
    });

    router.use(apiLimiter);

    // Builds a bearer-token guard for ONE specific session scope.
    //
    // A token is only ever valid for the session it was issued for. The previous
    // implementation fell back to "any known token is valid" whenever it could
    // not resolve a session id, which let one tenant's token act on another
    // tenant's session (read another session's groups, delete another session).
    // There is deliberately no wildcard branch here.
    //
    // `getSessionId(req)` MUST return the same session id that the route handler
    // will act on, so the token is checked against the session actually affected.
    const checkSessionToken = (getSessionId) => (req, res, next) => {
        const authHeader = req.headers['authorization'];
        const token = authHeader && authHeader.split(' ')[1];

        if (token == null) {
            return res.status(401).json({ status: 'error', message: 'No token provided' });
        }

        const sessionId = getSessionId(req);

        if (sessionId && !isValidId(sessionId)) {
            return res.status(400).json({ status: 'error', message: 'Invalid session ID format' });
        }

        // Deny by default: an unresolvable scope is a denial, never a wildcard.
        if (!sessionId) {
            return res.status(400).json({ status: 'error', message: 'sessionId is required' });
        }

        const expectedToken = sessionTokens.get(sessionId);
        if (expectedToken && safeCompare(token, expectedToken)) {
            return next();
        }

        return res.status(403).json({ status: 'error', message: `Invalid token for session ${sessionId}` });
    };

    // Scope carried as a request field: `?sessionId=` in the query, or
    // `sessionId` in a parsed JSON body.
    const validateToken = checkSessionToken(req =>
        (req.query && req.query.sessionId) || (req.body && req.body.sessionId) || null
    );

    // Scope taken strictly from the URL path.
    //
    // NOTE: `req.params` is EMPTY inside middleware registered with
    // `router.use()` — it is only populated once a route layer matches. A route
    // addressed by a path parameter must therefore apply this guard INLINE in
    // its own route chain. The path value is authoritative: it is not
    // overridable by a self-referencing `?sessionId=` query parameter.
    const validateTokenForParam = paramName => checkSessionToken(req =>
        (req.params && req.params[paramName]) || null
    );

    // Resolve the authenticated dashboard user via the SHARED resolver, so this
    // router and the dashboard middleware cannot disagree about who is
    // authenticated. Previously this copy crashed (undefined bind parameter) on
    // a session that middleware/auth.js was letting through.
    const resolveCurrentUser = (req) => {
        const principal = resolvePrincipal(req);
        // Only dashboard sessions count as "current user" here; a session bearer
        // token is handled by validateToken on the routes that accept one.
        if (!principal || principal.sessionId) return null;
        return { email: principal.email, role: principal.role };
    };

    // Unprotected routes
    router.post('/sessions', async (req, res) => {
        log('API request', 'SYSTEM', { event: 'api-request', method: req.method, endpoint: req.originalUrl, body: req.body });

        // Get current user from session
        const currentUser = resolveCurrentUser(req);

        // Check if user is authenticated or has master API key
        if (!currentUser) {
            const masterKey = req.headers['x-master-key'];
            const requiredMasterKey = process.env.MASTER_API_KEY;

            if (!requiredMasterKey) {
                log('Session creation rejected: MASTER_API_KEY not configured', 'SYSTEM', {
                    event: 'auth-failed',
                    endpoint: req.originalUrl,
                    ip: req.ip
                });
                return res.status(503).json({
                    status: 'error',
                    message: 'MASTER_API_KEY is not configured on the server'
                });
            }

            if (!safeCompare(masterKey, requiredMasterKey)) {
                log('Unauthorized session creation attempt', 'SYSTEM', {
                    event: 'auth-failed',
                    endpoint: req.originalUrl,
                    ip: req.ip
                });
                return res.status(401).json({
                    status: 'error',
                    message: 'Master API key required for session creation'
                });
            }
        }

        const { sessionId } = req.body;
        if (!sessionId) {
            log('API error', 'SYSTEM', { event: 'api-error', error: 'sessionId is required', endpoint: req.originalUrl });
            return res.status(400).json({ status: 'error', message: 'sessionId is required' });
        }

        // Sanitize and validate session ID
        const sanitizedSessionId = sanitizeId(sessionId);

        if (!isValidId(sanitizedSessionId)) {
            return res.status(400).json({ status: 'error', message: 'Invalid session ID format' });
        }

        const SessionModel = require('../models/Session');
        const existingSessionRecord = SessionModel.findById(sanitizedSessionId);

        // Check session limit for new sessions
        if (!existingSessionRecord) {
            const maxSessions = parseInt(process.env.MAX_SESSIONS || '10', 10);
            if (SessionModel.countActive() >= maxSessions) {
                return res.status(400).json({
                    status: 'error',
                    message: `Maximum active session limit reached (${maxSessions})`
                });
            }
        }

        // Ownership check for existing sessions
        if (existingSessionRecord && currentUser && currentUser.role !== 'admin') {
            if (existingSessionRecord.owner_email && existingSessionRecord.owner_email !== currentUser.email) {
                return res.status(403).json({
                    status: 'error',
                    message: 'Session ID belongs to another user'
                });
            }
        }

        try {
            // Pass the creator email to createSession
            const creatorEmail = currentUser ? currentUser.email : null;
            await createSession(sanitizedSessionId, creatorEmail);
            const token = sessionTokens.get(sanitizedSessionId);

            // Log activity
            if (currentUser && activityLogger) {
                await activityLogger.logSessionCreate(
                    currentUser.email,
                    sanitizedSessionId,
                    req.ip,
                    req.headers['user-agent']
                );
            }

            log('Session created', sanitizedSessionId, {
                event: 'session-created',
                sessionId: sanitizedSessionId,
                createdBy: currentUser ? currentUser.email : 'api-key'
            });
            res.status(201).json({ status: 'success', message: `Session ${sanitizedSessionId} created.`, token: token });
        } catch (error) {
            log('API error', 'SYSTEM', { event: 'api-error', error: error.message, endpoint: req.originalUrl });
            res.status(500).json({ status: 'error', message: `Failed to create session: ${error.message}` });
        }
    });

    router.get('/sessions', (req, res) => {
        log('API request', 'SYSTEM', { event: 'api-request', method: req.method, endpoint: req.originalUrl });

        // Get current user from session
        const currentUser = resolveCurrentUser(req);

        if (currentUser) {
            // If authenticated, filter sessions based on role
            return res.status(200).json(getSessionsDetails(currentUser.email, currentUser.role === 'admin'));
        }

        // API access with a valid session bearer token: scope the listing to
        // the token's own session (least privilege; tokens never echoed back)
        const authHeader = req.headers['authorization'];
        const token = authHeader && authHeader.split(' ')[1];
        if (token && Array.from(sessionTokens.values()).includes(token)) {
            const Session = require('../models/Session');
            const owned = Session.findByToken(token);
            if (owned) {
                const live = sessions.get(owned.id);
                const enriched = {
                    ...owned,
                    sessionId: owned.id,
                    isConnected: live ? live.status === 'CONNECTED' : false
                };
                delete enriched.token;
                return res.status(200).json([enriched]);
            }
            return res.status(200).json([]);
        }

        return res.status(401).json({ status: 'error', message: 'Authentication required' });
    });

    // QR Code endpoint - triggers reconnection to generate new QR
    router.get('/sessions/:sessionId/qr', async (req, res) => {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        log('API request', 'SYSTEM', { event: 'api-request', method: req.method, endpoint: req.originalUrl, params: req.params });

        // Get current user from session
        const currentUser = resolveCurrentUser(req);

        if (!currentUser) {
            return res.status(401).json({ status: 'error', message: 'Authentication required' });
        }

        const { sessionId } = req.params;

        if (!isValidId(sessionId)) {
            return res.status(400).json({ status: 'error', message: 'Invalid session ID format' });
        }

        // Check if session exists in database
        const Session = require('../models/Session');
        const session = Session.findById(sessionId);
        if (!session) {
            return res.status(404).json({ status: 'error', message: 'Session not found' });
        }

        // Check if already connected or currently connecting
        const existingSession = sessions.get(sessionId);
        const whatsappService = require('../services/whatsapp');
        const activeQr = whatsappService.getQr(sessionId);

        if (existingSession) {
            if (existingSession.status === 'CONNECTED') {
                return res.status(400).json({ status: 'error', message: 'Session is already connected' });
            }
            if (existingSession.status === 'CONNECTING' || existingSession.status === 'GENERATING_QR') {
                return res.status(200).json({
                    status: 'success',
                    message: activeQr ? 'QR code available' : 'QR code generation in progress',
                    qr: activeQr || null
                });
            }
        }

        try {
            // Reconnect to trigger QR generation
            await createSession(sessionId, currentUser.email);

            // Log activity
            if (activityLogger) {
                await activityLogger.logSessionCreate(
                    currentUser.email,
                    sessionId,
                    req.ip,
                    req.headers['user-agent']
                );
            }

            return res.status(200).json({ status: 'success', message: 'QR code generation started' });
        } catch (err) {
            log('API error', 'SYSTEM', { event: 'api-error', error: err.message, endpoint: req.originalUrl });
            return res.status(500).json({ status: 'error', message: `Failed to generate QR code: ${err.message}` });
        }
    });

    // Campaign Management Endpoints (Session-based auth, not token-based)
    const CampaignManager = require('../services/campaigns');
    const CampaignSender = require('../services/campaign-sender');
    const RecipientListManager = require('../services/recipient-lists');

    // Initialize campaign manager and sender
    const encryptionKey = process.env.TOKEN_ENCRYPTION_KEY;
    if (!encryptionKey || encryptionKey === 'your_generated_64_character_hex_key') {
        console.error('[API] FATAL: TOKEN_ENCRYPTION_KEY is not properly configured in .env');
        console.error('[API] Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
        throw new Error('TOKEN_ENCRYPTION_KEY must be set to a valid 64-character hex key');
    }

    const campaignManager = new CampaignManager(encryptionKey);
    const campaignSender = new CampaignSender(campaignManager, sessions, activityLogger);
    const recipientListManager = new RecipientListManager(encryptionKey);

    // Broadcast campaign progress/status to authenticated WebSocket clients
    if (typeof broadcast === 'function') {
        campaignSender.on('progress', (data) => {
            const status = campaignSender.getCampaignStatus(data.campaignId);
            broadcast({
                type: 'campaign-progress',
                campaignId: data.campaignId,
                statistics: status ? status.statistics : null
            });
        });
        campaignSender.on('status', (data) => {
            broadcast({
                type: 'campaign-status',
                campaignId: data.campaignId,
                status: data.status
            });
        });
    }

    // Middleware to check campaign access (session-based)
    const checkCampaignAccess = async (req, res, next) => {
        const currentUser = resolveCurrentUser(req);

        if (!currentUser) {
            return res.status(401).json({ status: 'error', message: 'Authentication required' });
        }

        req.currentUser = currentUser;
        next();
    };

    // Campaign routes - these use session auth, not token auth
    router.get('/campaigns', checkCampaignAccess, (req, res) => {
        const campaigns = campaignManager.getAllCampaigns(
            req.currentUser.email,
            req.currentUser.role === 'admin'
        );
        res.json(campaigns);
    });

    // ============================================
    // USER MANAGEMENT & ACTIVITIES (Session Auth)
    // ============================================

    // Middleware to require Admin role
    const requireAdminRole = (req, res, next) => {
        if (!req.currentUser || req.currentUser.role !== 'admin') {
            return res.status(403).json({ status: 'error', message: 'Admin access required' });
        }
        next();
    };

    // Users Endpoints
    router.get('/users', checkCampaignAccess, async (req, res) => {
        // Users can usually only see themselves, Admin can see all
        if (req.currentUser.role === 'admin') {
            const users = User.getAll();
            res.json({ status: 'success', data: users });
        } else {
            const user = User.findByEmail(req.currentUser.email);
            // Hide sensitive data if any not sanitized
            res.json({ status: 'success', data: [user] });
        }
    });

    router.post('/users', checkCampaignAccess, requireAdminRole, async (req, res) => {
        try {
            const newUser = await User.create({
                ...req.body,
                createdBy: req.currentUser.email
            });

            ActivityLog.logUserAction(req.currentUser.email, 'create_user', 'user', newUser.id, {
                newUserEmail: newUser.email,
                role: newUser.role
            });

            res.status(201).json({ status: 'success', data: newUser });
        } catch (error) {
            res.status(400).json({ status: 'error', error: error.message });
        }
    });

    router.put('/users/:email', checkCampaignAccess, requireAdminRole, async (req, res) => {
        const targetEmail = decodeURIComponent(req.params.email);
        if (!validator.isEmail(targetEmail)) {
            return res.status(400).json({ status: 'error', error: 'Invalid email format' });
        }
        const user = User.findByEmail(targetEmail);

        if (!user) {
            return res.status(404).json({ status: 'error', error: 'User not found' });
        }

        try {
            const updatedUser = await User.update(user.id, req.body);

            ActivityLog.logUserAction(req.currentUser.email, 'update_user', 'user', user.id, {
                targetEmail: targetEmail,
                changes: req.body
            });

            res.json({ status: 'success', data: updatedUser });
        } catch (error) {
            res.status(400).json({ status: 'error', error: error.message });
        }
    });

    router.delete('/users/:email', checkCampaignAccess, requireAdminRole, async (req, res) => {
        const targetEmail = decodeURIComponent(req.params.email);
        if (!validator.isEmail(targetEmail)) {
            return res.status(400).json({ status: 'error', error: 'Invalid email format' });
        }
        const user = User.findByEmail(targetEmail);

        if (!user) {
            return res.status(404).json({ status: 'error', error: 'User not found' });
        }

        if (user.email === req.currentUser.email) {
            return res.status(400).json({ status: 'error', error: 'Cannot delete your own account' });
        }

        try {
            User.delete(user.id);

            ActivityLog.logUserAction(req.currentUser.email, 'delete_user', 'user', user.id, {
                targetEmail: targetEmail
            });

            res.json({ status: 'success', message: 'User deleted' });
        } catch (error) {
            res.status(500).json({ status: 'error', error: error.message });
        }
    });

    // Activities Endpoints
    router.get('/activities', checkCampaignAccess, async (req, res) => {
        // Admin sees all, Users see only theirs? For now assuming admin tool.
        // But dashboard.html allows loading activities for current user?
        // activities.html seems to restrict page to Admin.

        if (req.currentUser.role !== 'admin') {
            return res.status(403).json({ status: 'error', message: 'Admin access required' });
        }

        const limit = parseInt(req.query.limit) || 50;
        // ActivityLog.getRecent(limit) - need to check ActivityLog model methods
        // Assuming ActivityLog has getRecent or getAll
        const logs = ActivityLog.getAll ? ActivityLog.getAll({ limit }) : [];
        res.json({ status: 'success', data: logs });
    });

    router.get('/activities/summary', checkCampaignAccess, requireAdminRole, async (req, res) => {
        const days = parseInt(req.query.days) || 7;
        // Correctly pass (userEmail, days) to getSummary
        const summary = ActivityLog.getSummary ? ActivityLog.getSummary(null, days) : { totalActivities: 0 };
        res.json({ status: 'success', data: summary });
    });

    // Clear all activity logs (Admin only)
    router.delete('/activities', checkCampaignAccess, requireAdminRole, async (req, res) => {
        try {
            const deletedCount = ActivityLog.clearAll();
            
            // Log the clear action
            ActivityLog.logUserAction(
                req.currentUser.email,
                'CLEAR_LOGS',
                'activity_logs',
                null,
                { deletedCount },
                req.ip,
                req.headers['user-agent']
            );
            
            res.json({ 
                status: 'success', 
                message: `Deleted ${deletedCount} activity log(s)`,
                deletedCount 
            });
        } catch (error) {
            res.status(500).json({ 
                status: 'error', 
                message: error.message 
            });
        }
    });

    // Function to check and start campaigns (shared with scheduler and API endpoints)
    async function checkAndStartScheduledCampaigns() {
        try {
            if (!campaignManager || !campaignSender) {
                return { error: 'Campaign services not initialized' };
            }

            const now = new Date();
            const campaigns = campaignManager.getAllCampaigns();

            // Find campaigns that should be started
            const campaignsToStart = campaigns.filter(campaign => {
                return (
                    campaign.status === 'ready' &&
                    campaign.scheduledAt &&
                    new Date(campaign.scheduledAt) <= now
                );
            });

            console.log(`📋 Scheduler check: Found ${campaignsToStart.length} campaigns to start out of ${campaigns.length} total campaigns`);

            // Start each campaign
            for (const campaign of campaignsToStart) {
                try {
                    console.log(`🚀 Auto-starting scheduled campaign: ${campaign.name} (${campaign.id})`);

                    // Find the user who created the campaign
                    const createdBy = campaign.createdBy || 'scheduler';

                    // Start the campaign
                    const startResult = await campaignSender.startCampaign(campaign.id, createdBy);

                    // Idempotency: a concurrent scheduler tick / manual /send /
                    // /retry may have already started it — do not log as started.
                    if (startResult && startResult.status === 'already-running') {
                        console.log(`⏭️ Campaign ${campaign.name} already running; skipping`);
                        continue;
                    }

                    log(`Scheduled campaign started: ${campaign.name}`, 'SCHEDULER', {
                        event: 'campaign-auto-start',
                        campaignId: campaign.id,
                        campaignName: campaign.name,
                        scheduledAt: campaign.scheduledAt,
                        startedAt: now.toISOString()
                    });

                } catch (error) {
                    console.error(`❌ Error auto-starting campaign ${campaign.id}:`, error);
                    log(`Failed to auto-start campaign: ${campaign.name} - ${error.message}`, 'SCHEDULER', {
                        event: 'campaign-auto-start-error',
                        campaignId: campaign.id,
                        error: error.message
                    });
                }
            }

            return {
                totalCampaigns: campaigns.length,
                campaignsToStart: campaignsToStart.length,
                campaigns: campaignsToStart.map(c => ({
                    id: c.id,
                    name: c.name,
                    status: c.status,
                    scheduledAt: c.scheduledAt
                }))
            };

        } catch (error) {
            console.error('❌ Campaign scheduler error:', error);
            return { error: error.message };
        }
    }

    router.get('/campaigns/csv-template', checkCampaignAccess, (req, res) => {
        const csvContent = `WhatsApp Number,Name,Job Title,Company Name
+1234567890,John Doe,Sales Manager,ABC Corporation
+0987654321,Jane Smith,Marketing Director,XYZ Company
+1122334455,Bob Johnson,CEO,Startup Inc
+5544332211,Alice Brown,CTO,Tech Solutions
+9988776655,Charlie Davis,Product Manager,Innovation Labs`;

        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename="whatsapp_campaign_template.csv"');
        res.send(csvContent);
    });

    // Manual trigger endpoint for checking scheduled campaigns (MUST be before /:id route)
    router.get('/campaigns/check-scheduled', checkCampaignAccess, async (req, res) => {
        console.log('🔍 Manual scheduler check triggered by:', req.currentUser.email);
        try {
            const result = await checkAndStartScheduledCampaigns();
            res.json({
                status: 'success',
                message: 'Scheduler check completed',
                ...result
            });
        } catch (error) {
            res.status(500).json({
                status: 'error',
                message: error.message
            });
        }
    });

    // Endpoint to get campaigns that should have been started but are still in ready status (MUST be before /:id route)
    router.get('/campaigns/overdue', checkCampaignAccess, (req, res) => {
        try {
            if (!campaignManager) {
                return res.status(503).json({ error: 'Campaign manager not initialized' });
            }

            const now = new Date();
            const campaigns = campaignManager.getAllCampaigns();

            const overdueCampaigns = campaigns.filter(campaign => {
                return (
                    campaign.status === 'ready' &&
                    campaign.scheduledAt &&
                    new Date(campaign.scheduledAt) <= now
                );
            });

            res.json({
                totalCampaigns: campaigns.length,
                overdueCampaigns: overdueCampaigns.length,
                campaigns: overdueCampaigns.map(c => ({
                    id: c.id,
                    name: c.name,
                    status: c.status,
                    scheduledAt: c.scheduledAt,
                    createdAt: c.createdAt,
                    minutesOverdue: Math.floor((now - new Date(c.scheduledAt)) / 60000)
                }))
            });

        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });

    router.get('/campaigns/:id', checkCampaignAccess, (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid campaign ID format' });
        }
        const campaign = campaignManager.loadCampaign(req.params.id);
        if (!campaign) {
            return res.status(404).json({ status: 'error', message: 'Campaign not found' });
        }

        // Check access
        if (req.currentUser.role !== 'admin' && campaign.createdBy !== req.currentUser.email) {
            return res.status(403).json({ status: 'error', message: 'Access denied' });
        }

        res.json(campaign);
    });

    router.post('/campaigns', checkCampaignAccess, async (req, res) => {
        try {
            console.log('Campaign POST request received:', {
                name: req.body.name,
                recipientsCount: req.body.recipients ? req.body.recipients.length : 0,
                user: req.currentUser.email
            });

            const campaignData = {
                ...req.body,
                createdBy: req.currentUser.email
            };

            // SSRF guard: media URLs are fetched server-side by Baileys
            if (campaignData.message?.mediaUrl) {
                campaignData.message.mediaUrl = await validateExternalUrl(campaignData.message.mediaUrl);
            }

            const campaign = campaignManager.createCampaign(campaignData);
            console.log('Campaign object created successfully:', campaign.id);

            // Log activity
            if (activityLogger && activityLogger.logCampaignCreate) {
                await activityLogger.logCampaignCreate(
                    req.currentUser.email,
                    campaign.id,
                    campaign.name,
                    campaign.recipients.length
                );
                console.log('Activity log entry created for campaign creation');
            } else if (activityLogger && activityLogger.logCampaign) {
                await activityLogger.logCampaign(
                    req.currentUser.email,
                    'create',
                    campaign.id,
                    { name: campaign.name, recipientCount: campaign.recipients.length }
                );
                console.log('Activity log entry created (CAMPAIGN_CREATE)');
            }

            res.status(201).json(campaign);
        } catch (error) {
            console.error('ERROR in POST /campaigns:', error);
            log(`Error creating campaign: ${error.message}`, 'SYSTEM', {
                error: error.message,
                stack: error.stack,
                body: sanitizeBody(req.body)
            }, 'ERROR');
            res.status(400).json({ status: 'error', message: error.message });
        }
    });

    router.put('/campaigns/:id', checkCampaignAccess, async (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid campaign ID format' });
        }
        try {
            console.log(`Campaign PUT request received for ${req.params.id}`);
            const campaign = campaignManager.loadCampaign(req.params.id);
            if (!campaign) {
                return res.status(404).json({ status: 'error', message: 'Campaign not found' });
            }

            // Check access
            if (req.currentUser.role !== 'admin' && campaign.createdBy !== req.currentUser.email) {
                return res.status(403).json({ status: 'error', message: 'Access denied' });
            }

            // SSRF guard: media URLs are fetched server-side by Baileys
            if (req.body.message?.mediaUrl) {
                req.body.message.mediaUrl = await validateExternalUrl(req.body.message.mediaUrl);
            }

            const updated = campaignManager.updateCampaign(req.params.id, req.body);
            console.log('Campaign updated successfully:', updated.id);
            res.json(updated);
        } catch (error) {
            console.error(`ERROR in PUT /campaigns/${req.params.id}:`, error);
            log(`Error updating campaign ${req.params.id}: ${error.message}`, 'SYSTEM', {
                error: error.message,
                stack: error.stack,
                body: sanitizeBody(req.body)
            }, 'ERROR');
            res.status(400).json({ status: 'error', message: error.message });
        }
    });

    router.delete('/campaigns/:id', checkCampaignAccess, async (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid campaign ID format' });
        }
        const campaign = campaignManager.loadCampaign(req.params.id);
        if (!campaign) {
            return res.status(404).json({ status: 'error', message: 'Campaign not found' });
        }

        // Check access
        if (req.currentUser.role !== 'admin' && campaign.createdBy !== req.currentUser.email) {
            return res.status(403).json({ status: 'error', message: 'Access denied' });
        }

        campaignManager.deleteCampaign(req.params.id);

        // Log activity
        await activityLogger.logCampaignDelete(
            req.currentUser.email,
            req.params.id,
            campaign.name
        );

        res.json({ status: 'success', message: 'Campaign deleted' });
    });

    router.post('/campaigns/:id/clone', checkCampaignAccess, async (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid campaign ID format' });
        }
        const campaign = campaignManager.loadCampaign(req.params.id);
        if (!campaign) {
            return res.status(404).json({ status: 'error', message: 'Campaign not found' });
        }
        if (req.currentUser.role !== 'admin' && campaign.createdBy !== req.currentUser.email) {
            return res.status(403).json({ status: 'error', message: 'Access denied' });
        }
        try {
            const cloned = campaignManager.cloneCampaign(req.params.id, req.currentUser.email);
            res.status(201).json(cloned);
        } catch (error) {
            res.status(400).json({ status: 'error', message: error.message });
        }
    });

    router.post('/campaigns/:id/send', checkCampaignAccess, async (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid campaign ID format' });
        }
        const campaign = campaignManager.loadCampaign(req.params.id);
        if (!campaign) {
            return res.status(404).json({ status: 'error', message: 'Campaign not found' });
        }
        if (req.currentUser.role !== 'admin' && campaign.createdBy !== req.currentUser.email) {
            return res.status(403).json({ status: 'error', message: 'Access denied' });
        }
        try {
            console.log(`Starting campaign ${req.params.id} via API request by ${req.currentUser.email}`);
            const result = await campaignSender.startCampaign(req.params.id, req.currentUser.email);
            res.json(result);
        } catch (error) {
            console.error(`ERROR starting campaign ${req.params.id}:`, error);
            log(`Failed to start campaign ${req.params.id}: ${error.message}`, 'SYSTEM', {
                error: error.message,
                stack: error.stack,
                campaignId: req.params.id
            }, 'ERROR');
            res.status(400).json({ status: 'error', message: error.message });
        }
    });

    router.post('/campaigns/:id/pause', checkCampaignAccess, async (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid campaign ID format' });
        }
        const campaign = campaignManager.loadCampaign(req.params.id);
        if (!campaign) {
            return res.status(404).json({ status: 'error', message: 'Campaign not found' });
        }
        if (req.currentUser.role !== 'admin' && campaign.createdBy !== req.currentUser.email) {
            return res.status(403).json({ status: 'error', message: 'Access denied' });
        }
        const result = campaignSender.pauseCampaign(req.params.id);
        if (result) {
            await activityLogger.logCampaignPause(
                req.currentUser.email,
                req.params.id,
                'Campaign paused by user'
            );
            res.json({ status: 'success', message: 'Campaign paused' });
        } else {
            res.status(400).json({ status: 'error', message: 'Campaign not running' });
        }
    });

    router.post('/campaigns/:id/resume', checkCampaignAccess, async (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid campaign ID format' });
        }
        const campaign = campaignManager.loadCampaign(req.params.id);
        if (!campaign) {
            return res.status(404).json({ status: 'error', message: 'Campaign not found' });
        }
        if (req.currentUser.role !== 'admin' && campaign.createdBy !== req.currentUser.email) {
            return res.status(403).json({ status: 'error', message: 'Access denied' });
        }
        try {
            const result = await campaignSender.resumeCampaign(req.params.id, req.currentUser.email);
            res.json({ status: 'success', message: 'Campaign resumed' });
        } catch (error) {
            res.status(400).json({ status: 'error', message: error.message });
        }
    });

    router.post('/campaigns/:id/retry', checkCampaignAccess, async (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid campaign ID format' });
        }
        const campaign = campaignManager.loadCampaign(req.params.id);
        if (!campaign) {
            return res.status(404).json({ status: 'error', message: 'Campaign not found' });
        }
        if (req.currentUser.role !== 'admin' && campaign.createdBy !== req.currentUser.email) {
            return res.status(403).json({ status: 'error', message: 'Access denied' });
        }
        try {
            const result = await campaignSender.retryFailed(req.params.id, req.currentUser.email);
            res.json(result);
        } catch (error) {
            res.status(400).json({ status: 'error', message: error.message });
        }
    });

    router.get('/campaigns/:id/status', checkCampaignAccess, (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid campaign ID format' });
        }
        const campaign = campaignManager.loadCampaign(req.params.id);
        if (!campaign) {
            return res.status(404).json({ status: 'error', message: 'Campaign not found' });
        }
        if (req.currentUser.role !== 'admin' && campaign.createdBy !== req.currentUser.email) {
            return res.status(403).json({ status: 'error', message: 'Access denied' });
        }
        const status = campaignSender.getCampaignStatus(req.params.id);
        if (!status) {
            return res.status(404).json({ status: 'error', message: 'Campaign not found' });
        }
        res.json(status);
    });

    router.get('/campaigns/:id/export', checkCampaignAccess, (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid campaign ID format' });
        }
        const campaign = campaignManager.loadCampaign(req.params.id);
        if (!campaign) {
            return res.status(404).json({ status: 'error', message: 'Campaign not found' });
        }

        // Check access
        if (req.currentUser.role !== 'admin' && campaign.createdBy !== req.currentUser.email) {
            return res.status(403).json({ status: 'error', message: 'Access denied' });
        }

        const csv = campaignManager.exportResults(req.params.id);
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="${campaign.name}_results.csv"`);
        res.send(csv);
    });

    router.post('/campaigns/preview-csv', checkCampaignAccess, upload.single('file'), async (req, res) => {
        if (!req.file) {
            return res.status(400).json({ status: 'error', message: 'No file uploaded' });
        }

        try {
            // Async read: a CSV upload may be up to 25MB, and readFileSync would
            // block the event loop for the whole read.
            const csvContent = await fs.promises.readFile(req.file.path, 'utf-8');
            const result = campaignManager.parseCSV(csvContent);

            // Clean up uploaded file
            await fs.promises.unlink(req.file.path);

            res.json(result);
        } catch (error) {
            // Clean up uploaded file
            try {
                if (req.file && fs.existsSync(req.file.path)) {
                    await fs.promises.unlink(req.file.path);
                }
            } catch (cleanupErr) {
                console.error('[API] Failed to remove temp upload:', cleanupErr.message);
            }
            res.status(400).json({ status: 'error', message: error.message });
        }
    });



    // Export the function for use by the main scheduler
    router.checkAndStartScheduledCampaigns = checkAndStartScheduledCampaigns;

    // Recipient List Management Endpoints (Session-based auth, not token-based)

    // Get all recipient lists
    router.get('/recipient-lists', checkCampaignAccess, (req, res) => {
        const lists = recipientListManager.getAllLists(
            req.currentUser.email,
            req.currentUser.role === 'admin'
        );
        res.json(lists);
    });

    // Get specific recipient list
    router.get('/recipient-lists/:id', checkCampaignAccess, (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid list ID format' });
        }
        const list = recipientListManager.loadList(req.params.id);
        if (!list) {
            return res.status(404).json({ status: 'error', message: 'Recipient list not found' });
        }

        // Check access
        if (req.currentUser.role !== 'admin' && list.createdBy !== req.currentUser.email) {
            return res.status(403).json({ status: 'error', message: 'Access denied' });
        }

        res.json(list);
    });

    // Create new recipient list
    router.post('/recipient-lists', checkCampaignAccess, (req, res) => {
        try {
            const listData = {
                ...req.body,
                createdBy: req.currentUser.email
            };

            const list = recipientListManager.createList(listData);
            res.status(201).json(list);
        } catch (error) {
            res.status(400).json({ status: 'error', message: error.message });
        }
    });

    // Update recipient list
    router.put('/recipient-lists/:id', checkCampaignAccess, (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid list ID format' });
        }
        try {
            const list = recipientListManager.loadList(req.params.id);
            if (!list) {
                return res.status(404).json({ status: 'error', message: 'Recipient list not found' });
            }

            // Check access
            if (req.currentUser.role !== 'admin' && list.createdBy !== req.currentUser.email) {
                return res.status(403).json({ status: 'error', message: 'Access denied' });
            }

            const updated = recipientListManager.updateList(req.params.id, req.body);
            res.json(updated);
        } catch (error) {
            res.status(400).json({ status: 'error', message: error.message });
        }
    });

    // Delete recipient list
    router.delete('/recipient-lists/:id', checkCampaignAccess, (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid list ID format' });
        }
        const list = recipientListManager.loadList(req.params.id);
        if (!list) {
            return res.status(404).json({ status: 'error', message: 'Recipient list not found' });
        }

        // Check access
        if (req.currentUser.role !== 'admin' && list.createdBy !== req.currentUser.email) {
            return res.status(403).json({ status: 'error', message: 'Access denied' });
        }

        const success = recipientListManager.deleteList(req.params.id);
        if (success) {
            res.json({ status: 'success', message: 'Recipient list deleted' });
        } else {
            res.status(500).json({ status: 'error', message: 'Failed to delete recipient list' });
        }
    });

    // Clone recipient list
    router.post('/recipient-lists/:id/clone', checkCampaignAccess, (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid list ID format' });
        }
        try {
            const list = recipientListManager.loadList(req.params.id);
            if (!list) {
                return res.status(404).json({ status: 'error', message: 'Recipient list not found' });
            }
            if (req.currentUser.role !== 'admin' && list.createdBy !== req.currentUser.email) {
                return res.status(403).json({ status: 'error', message: 'Access denied' });
            }
            const cloned = recipientListManager.cloneList(req.params.id, req.currentUser.email, req.body.name);
            res.status(201).json(cloned);
        } catch (error) {
            res.status(400).json({ status: 'error', message: error.message });
        }
    });

    // Add recipient to list
    router.post('/recipient-lists/:id/recipients', checkCampaignAccess, (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid list ID format' });
        }
        try {
            const list = recipientListManager.loadList(req.params.id);
            if (!list) {
                return res.status(404).json({ status: 'error', message: 'Recipient list not found' });
            }

            // Check access
            if (req.currentUser.role !== 'admin' && list.createdBy !== req.currentUser.email) {
                return res.status(403).json({ status: 'error', message: 'Access denied' });
            }

            const updated = recipientListManager.addRecipient(req.params.id, req.body);
            res.status(201).json(updated);
        } catch (error) {
            res.status(400).json({ status: 'error', message: error.message });
        }
    });

    // Update recipient in list
    router.put('/recipient-lists/:id/recipients/:number', checkCampaignAccess, (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid list ID format' });
        }
        // Basic number format check (allow +, digits, and reasonable length)
        if (!/^\+?\d{5,15}$/.test(req.params.number)) {
            return res.status(400).json({ status: 'error', message: 'Invalid recipient number format' });
        }
        try {
            const list = recipientListManager.loadList(req.params.id);
            if (!list) {
                return res.status(404).json({ status: 'error', message: 'Recipient list not found' });
            }

            // Check access
            if (req.currentUser.role !== 'admin' && list.createdBy !== req.currentUser.email) {
                return res.status(403).json({ status: 'error', message: 'Access denied' });
            }

            const updated = recipientListManager.updateRecipient(req.params.id, req.params.number, req.body);
            res.json(updated);
        } catch (error) {
            res.status(400).json({ status: 'error', message: error.message });
        }
    });

    // Remove recipient from list
    router.delete('/recipient-lists/:id/recipients/:number', checkCampaignAccess, (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid list ID format' });
        }
        if (!/^\+?\d{5,15}$/.test(req.params.number)) {
            return res.status(400).json({ status: 'error', message: 'Invalid recipient number format' });
        }
        try {
            const list = recipientListManager.loadList(req.params.id);
            if (!list) {
                return res.status(404).json({ status: 'error', message: 'Recipient list not found' });
            }

            // Check access
            if (req.currentUser.role !== 'admin' && list.createdBy !== req.currentUser.email) {
                return res.status(403).json({ status: 'error', message: 'Access denied' });
            }

            const updated = recipientListManager.removeRecipient(req.params.id, req.params.number);
            res.json(updated);
        } catch (error) {
            res.status(400).json({ status: 'error', message: error.message });
        }
    });

    // Search recipients across all lists
    router.get('/recipient-lists/search/:query', checkCampaignAccess, (req, res) => {
        const results = recipientListManager.searchRecipients(
            req.params.query,
            req.currentUser.email,
            req.currentUser.role === 'admin'
        );
        res.json(results);
    });

    // Get recipient lists statistics
    router.get('/recipient-lists-stats', checkCampaignAccess, (req, res) => {
        const stats = recipientListManager.getStatistics(
            req.currentUser.email,
            req.currentUser.role === 'admin'
        );
        res.json(stats);
    });

    // Mark recipient list as used
    router.post('/recipient-lists/:id/mark-used', checkCampaignAccess, (req, res) => {
        if (!isValidId(req.params.id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid list ID format' });
        }
        const list = recipientListManager.loadList(req.params.id);
        if (!list) {
            return res.status(404).json({ status: 'error', message: 'Recipient list not found' });
        }

        // Check access
        if (req.currentUser.role !== 'admin' && list.createdBy !== req.currentUser.email) {
            return res.status(403).json({ status: 'error', message: 'Access denied' });
        }

        recipientListManager.markAsUsed(req.params.id);
        res.json({ status: 'success', message: 'List marked as used' });
    });

    // Debug endpoint to check session status
    router.get('/debug/sessions', checkCampaignAccess, (req, res) => {
        const debugInfo = {};
        sessions.forEach((session, sessionId) => {
            debugInfo[sessionId] = {
                status: session.status,
                hasSock: !!session.sock,
                sockConnected: session.sock ? 'yes' : 'no',
                owner: session.owner,
                detail: session.detail
            };
        });
        res.json(debugInfo);
    });

    // AI Chatbot Configuration Endpoints
    const aiChatbot = require('../services/aiChatbot');

    router.get('/ai-config', checkCampaignAccess, (req, res) => {
        try {
            const settings = aiChatbot.getSettings();
            // Mask API key for client display security
            const maskedKey = settings.apiKey ? (settings.apiKey.substring(0, 7) + '...' + settings.apiKey.slice(-4)) : '';
            res.json({
                status: 'success',
                data: {
                    ...settings,
                    apiKeyMasked: maskedKey
                }
            });
        } catch (error) {
            res.status(500).json({ status: 'error', message: error.message });
        }
    });

    router.post('/ai-config', checkCampaignAccess, (req, res) => {
        try {
            const updated = aiChatbot.updateSettings(req.body);
            res.json({ status: 'success', message: 'AI Chatbot configuration updated', data: updated });
        } catch (error) {
            res.status(400).json({ status: 'error', message: error.message });
        }
    });

    router.post('/ai-chatbot/test', checkCampaignAccess, async (req, res) => {
        try {
            const { userPrompt, systemPrompt, model, apiKey, apiBaseUrl, temperature } = req.body;
            if (!userPrompt) {
                return res.status(400).json({ status: 'error', message: 'userPrompt is required' });
            }
            const output = await aiChatbot.testPlayground({
                userPrompt,
                systemPrompt,
                model,
                apiKey,
                apiBaseUrl,
                temperature
            });
            res.json({ status: 'success', data: { response: output } });
        } catch (error) {
            res.status(400).json({ status: 'error', message: error.message });
        }
    });

    // Hardened media upload endpoint: accepts either dashboard session auth OR API bearer token.
    // Magic-byte signature verification determines the real file type and extension.
    router.post('/media', upload.single('file'), (req, res) => {
        log('API request', 'SYSTEM', { event: 'api-request', method: req.method, endpoint: req.originalUrl, body: req.body });

        // Authenticate: require active dashboard session OR valid API bearer token
        const currentUser = resolveCurrentUser(req);
        const authHeader = req.headers['authorization'];
        const token = authHeader && authHeader.split(' ')[1];
        const isValidToken = token && Array.from(sessionTokens.values()).includes(token);

        if (!currentUser && !isValidToken) {
            if (req.file && fs.existsSync(req.file.path)) {
                fs.unlinkSync(req.file.path);
            }
            return res.status(401).json({ status: 'error', message: 'Authentication required' });
        }

        if (!req.file) {
            log('API error', 'SYSTEM', { event: 'api-error', error: 'No file uploaded or invalid file type.', endpoint: req.originalUrl });
            return res.status(400).json({ status: 'error', message: 'No file uploaded or invalid file type. Allowed: JPEG, PNG, GIF, WebP, PDF, DOC, DOCX, XLS, XLSX. Max size: 25MB.' });
        }
        try {
            const detected = mediaTypeFromSignature(req.file.path, req.file.mimetype);
            if (!detected) {
                fs.unlinkSync(req.file.path);
                return res.status(400).json({ status: 'error', message: 'File content does not match an allowed file type.' });
            }
            const finalName = `${req.file.filename}${detected.extension}`;
            fs.renameSync(req.file.path, path.join(mediaDir, finalName));

            // Record ownership so GET /media/<name> can be authorised per file
            // instead of trusting any authenticated caller that knows the name.
            const MediaObject = require('../models/MediaObject');
            const SessionModel = require('../models/Session');
            const bearerToken = (req.headers['authorization'] || '').split(' ')[1];
            const tokenSession = bearerToken ? SessionModel.findByToken(bearerToken) : null;
            MediaObject.register(finalName, {
                ownerEmail: currentUser ? currentUser.email : (tokenSession ? tokenSession.owner_email : null),
                sessionId: tokenSession ? tokenSession.id : null,
                source: 'upload'
            });

            const mediaId = finalName;
            log('File uploaded', mediaId, { event: 'file-uploaded', mediaId });
            res.status(201).json({
                status: 'success',
                message: 'File uploaded successfully.',
                mediaId: mediaId,
                url: `/media/${mediaId}`
            });
        } catch (err) {
            if (req.file && fs.existsSync(req.file.path)) {
                fs.unlinkSync(req.file.path);
            }
            log('API error', 'SYSTEM', { event: 'api-error', error: err.message, endpoint: req.originalUrl });
            res.status(500).json({ status: 'error', message: 'Failed to process upload' });
        }
    });

    // Every route below acts on a specific session, so each names its token
    // guard EXPLICITLY in its own route chain:
    //   - validateTokenForParam('...') for routes addressed by a path parameter
    //     (a blanket router.use() guard cannot see path params)
    //   - validateToken for routes carrying the session id in query/body
    // Do NOT reintroduce a router.use(validateToken) blanket here: it cannot
    // scope a path-param route and would silently re-open cross-tenant access.
    router.delete('/sessions/:sessionId', validateTokenForParam('sessionId'), async (req, res) => {
        log('API request', 'SYSTEM', { event: 'api-request', method: req.method, endpoint: req.originalUrl, params: req.params });
        const { sessionId } = req.params;

        // Get current user from session
        const currentUser = resolveCurrentUser(req);

        try {
            // Check ownership if user is authenticated
            if (currentUser && currentUser.role !== 'admin' && userManager) {
                const sessionOwner = userManager.getSessionOwner(sessionId);
                if (sessionOwner && sessionOwner.email !== currentUser.email) {
                    return res.status(403).json({
                        status: 'error',
                        message: 'You can only delete your own sessions'
                    });
                }
            }

            await deleteSession(sessionId);

            // Log activity
            if (currentUser && activityLogger) {
                await activityLogger.logSessionDelete(
                    currentUser.email,
                    sessionId,
                    req.ip,
                    req.headers['user-agent']
                );
            }

            log('Session deleted', sessionId, { event: 'session-deleted', sessionId });
            res.status(200).json({ status: 'success', message: `Session ${sessionId} deleted.` });
        } catch (error) {
            log('API error', 'SYSTEM', { event: 'api-error', error: error.message, endpoint: req.originalUrl });
            res.status(500).json({ status: 'error', message: `Failed to delete session: ${error.message}` });
        }
    });

    async function sendMessage(sock, to, message) {
        try {
            const jid = jidNormalizedUser(to);
            const result = await sock.sendMessage(jid, message);
            return { status: 'success', message: `Message sent to ${to}`, messageId: result.key.id };
        } catch (error) {
            console.error(`Failed to send message to ${to}:`, error);
            return { status: 'error', message: `Failed to send message to ${to}. Reason: ${error.message}` };
        }
    }

    // Webhook setup endpoint (persisted in the database, SSRF-guarded)
    router.post('/webhook', validateToken, async (req, res) => {
        log('API request', 'SYSTEM', { event: 'api-request', method: req.method, endpoint: req.originalUrl, body: req.body });
        const { url, sessionId } = req.body;
        if (!url || !sessionId) {
            log('API error', 'SYSTEM', { event: 'api-error', error: 'URL and sessionId are required.', endpoint: req.originalUrl });
            return res.status(400).json({ status: 'error', message: 'URL and sessionId are required.' });
        }
        if (!isValidId(sessionId)) {
            return res.status(400).json({ status: 'error', message: 'Invalid session ID format' });
        }
        try {
            const validatedUrl = await validateWebhookUrl(url);
            setWebhookUrl(sessionId, validatedUrl);
            log('Webhook URL updated', sessionId, { event: 'webhook-updated', sessionId, url: validatedUrl });
            res.status(200).json({ status: 'success', message: `Webhook URL for session ${sessionId} updated` });
        } catch (err) {
            log('API error', 'SYSTEM', { event: 'api-error', error: err.message, endpoint: req.originalUrl });
            res.status(400).json({ status: 'error', message: err.message });
        }
    });

    // Add GET and DELETE endpoints for webhook management
    router.get('/webhook', validateToken, (req, res) => {
        const { sessionId } = req.query;
        if (!sessionId) {
            return res.status(400).json({ status: 'error', message: 'sessionId is required.' });
        }
        const url = getWebhookUrl(sessionId) || null;
        res.status(200).json({ status: 'success', sessionId, url });
    });

    router.delete('/webhook', validateToken, (req, res) => {
        const { sessionId } = req.body;
        if (!sessionId) {
            return res.status(400).json({ status: 'error', message: 'sessionId is required.' });
        }
        removeWebhookUrl(sessionId);
        log('Webhook URL deleted', '', { event: 'webhook-deleted', sessionId });
        res.status(200).json({ status: 'success', message: `Webhook for session ${sessionId} deleted.` });
    });

    // Main message sending endpoint
    router.post('/messages', validateToken, async (req, res) => {
        log('API request', 'SYSTEM', { event: 'api-request', method: req.method, endpoint: req.originalUrl, query: req.query });
        const { sessionId } = req.query;
        if (!sessionId) {
            log('API error', 'SYSTEM', { event: 'api-error', error: 'sessionId query parameter is required', endpoint: req.originalUrl });
            return res.status(400).json({ status: 'error', message: 'sessionId query parameter is required' });
        }
        const session = sessions.get(sessionId);
        if (!session || !session.sock || session.status !== 'CONNECTED') {
            log('API error', 'SYSTEM', { event: 'api-error', error: `Session ${sessionId} not found or not connected.`, endpoint: req.originalUrl });
            return res.status(404).json({ status: 'error', message: `Session ${sessionId} not found or not connected.` });
        }
        const messages = Array.isArray(req.body) ? req.body : [req.body];
        if (messages.length > 100) {
            return res.status(400).json({ status: 'error', message: 'Maximum 100 messages per request' });
        }
        const results = [];
        const phoneNumbers = []; // Track all phone numbers for logging
        const messageContents = []; // Track message contents with formatting

        for (const msg of messages) {
            const { recipient_type, to, type, text, image, document } = msg;
            // Input validation
            if (!to || !type) {
                results.push({ status: 'error', message: 'Invalid message format. "to" and "type" are required.' });
                continue;
            }
            if (!isValidPhoneNumber(to)) {
                results.push({ status: 'error', message: 'Invalid recipient format. Use E.164 format (e.g., 6281234567890) or JID format (e.g., 6281234567890@s.whatsapp.net).' });
                continue;
            }

            // Add phone number to the list for logging
            phoneNumbers.push(to);

            // Track message content based on type
            let messageContent = {
                type: type,
                to: to
            };

            if (type === 'text') {
                if (!text || typeof text.body !== 'string' || text.body.length === 0 || text.body.length > 4096) {
                    results.push({ status: 'error', message: 'Invalid text message content.' });
                    continue;
                }
                messageContent.text = text.body; // Preserve formatting
            }
            if (type === 'image' && image) {
                if (image.id && !validator.isAlphanumeric(image.id.replace(/[\.\-]/g, ''))) {
                    results.push({ status: 'error', message: 'Invalid image ID.' });
                    continue;
                }
                if (image.link) {
                    try {
                        await validateExternalUrl(image.link);
                    } catch (err) {
                        results.push({ status: 'error', message: `Invalid image URL: ${err.message}` });
                        continue;
                    }
                }
                messageContent.image = {
                    caption: image.caption || '',
                    url: image.link || `/media/${image.id}` // Convert media ID to URL for display
                };
            }
            if (type === 'document' && document) {
                if (document.id && !validator.isAlphanumeric(document.id.replace(/[\.\-]/g, ''))) {
                    results.push({ status: 'error', message: 'Invalid document ID.' });
                    continue;
                }
                if (document.link) {
                    try {
                        await validateExternalUrl(document.link);
                    } catch (err) {
                        results.push({ status: 'error', message: `Invalid document URL: ${err.message}` });
                        continue;
                    }
                }
                messageContent.document = {
                    filename: document.filename || 'document',
                    url: document.link || `/media/${document.id}` // Convert media ID to URL for display
                };
            }

            messageContents.push(messageContent);

            let destination;
            if (recipient_type === 'group') {
                destination = to.endsWith('@g.us') ? to : `${to}@g.us`;
            } else {
                destination = jidNormalizedUser(to.includes('@') ? to : `${to.replace(/^\+/, '')}@s.whatsapp.net`);
            }

            let messagePayload;
            let options = {};

            try {
                switch (type) {
                    case 'text':
                        if (!text || !text.body) {
                            throw new Error('For "text" type, "text.body" is required.');
                        }
                        messagePayload = { text: text.body };
                        break;

                    case 'image':
                        if (!image || (!image.link && !image.id)) {
                            throw new Error('For "image" type, "image.link" or "image.id" is required.');
                        }
                        const imageUrl = image.id ? path.join(mediaDir, image.id) : image.link;
                        messagePayload = { image: { url: imageUrl }, caption: image.caption };
                        break;

                    case 'document':
                        if (!document || (!document.link && !document.id)) {
                            throw new Error('For "document" type, "document.link" or "document.id" is required.');
                        }
                        const docUrl = document.id ? path.join(mediaDir, document.id) : document.link;
                        messagePayload = { document: { url: docUrl }, mimetype: document.mimetype, fileName: document.filename };
                        break;

                    default:
                        throw new Error(`Unsupported message type: ${type}`);
                }

                const result = await sendMessage(session.sock, destination, messagePayload);
                results.push(result);

            } catch (error) {
                results.push({ status: 'error', message: `Failed to process message for ${to}: ${error.message}` });
            }
        }

        // Log activity for each successful message
        if (activityLogger) {
            const currentUser = resolveCurrentUser(req);
            const userEmail = currentUser ? currentUser.email : null;
            const sessionOwner = userManager ? userManager.getSessionOwner(sessionId) : null;
            const logUserEmail = userEmail || (sessionOwner ? sessionOwner.email : 'api-user');

            for (let i = 0; i < results.length; i++) {
                if (results[i].status === 'success') {
                    await activityLogger.logMessageSend(
                        logUserEmail,
                        sessionId,
                        phoneNumbers[i],
                        messages[i].type,
                        req.ip,
                        req.headers['user-agent']
                    );
                }
            }
        }

        log('Messages sent', sessionId, {
            event: 'messages-sent',
            sessionId,
            count: results.length,
            phoneNumbers: phoneNumbers,
            messages: messageContents
        });
        res.status(200).json(results);
    });

    router.delete('/message', validateToken, async (req, res) => {
        log('API request', 'SYSTEM', { event: 'api-request', method: req.method, endpoint: req.originalUrl, body: req.body });
        const { sessionId, messageId, remoteJid } = req.body;

        if (!sessionId || !messageId || !remoteJid) {
            log('API error', 'SYSTEM', { event: 'api-error', error: 'sessionId, messageId, and remoteJid are required.', endpoint: req.originalUrl });
            return res.status(400).json({ status: 'error', message: 'sessionId, messageId, and remoteJid are required.' });
        }

        const session = sessions.get(sessionId);
        if (!session || !session.sock || session.status !== 'CONNECTED') {
            log('API error', 'SYSTEM', { event: 'api-error', error: `Session ${sessionId} not found or not connected.`, endpoint: req.originalUrl });
            return res.status(404).json({ status: 'error', message: `Session ${sessionId} not found or not connected.` });
        }

        try {
            await session.sock.chatModify({
                clear: { messages: [{ id: messageId, fromMe: true, timestamp: 0 }] }
            }, remoteJid);

            // The above is for clearing. For actual deletion:
            await session.sock.sendMessage(remoteJid, { delete: { remoteJid: remoteJid, fromMe: true, id: messageId } });

            log('Message deleted', messageId, { event: 'message-deleted', messageId, sessionId });
            res.status(200).json({ status: 'success', message: `Attempted to delete message ${messageId}` });
        } catch (error) {
            log('API error', 'SYSTEM', { event: 'api-error', error: error.message, endpoint: req.originalUrl });
            console.error(`Failed to delete message ${messageId}:`, error);
            res.status(500).json({ status: 'error', message: `Failed to delete message. Reason: ${error.message}` });
        }
    });

    // Group Scraper Endpoint: GET /api/v1/sessions/:id/groups
    router.get('/sessions/:id/groups', validateTokenForParam('id'), async (req, res) => {
        try {
            const whatsappService = require('../services/whatsapp');
            const sessionId = req.params.id;
            const groups = await whatsappService.getJoinedGroups(sessionId);
            res.status(200).json({ status: 'success', data: groups });
        } catch (error) {
            res.status(500).json({ status: 'error', message: error.message });
        }
    });

    // Make campaign sender available for WebSocket updates
    router.campaignSender = campaignSender;

    // ============================================
    // LEGACY API ENDPOINTS (merged from legacy_api.js)
    // ============================================

    // Legacy rate limiter (stricter for these endpoints)
    const legacyLimiter = rateLimit({
        windowMs: 1 * 60 * 1000,
        max: 10,
        message: { status: 'error', message: 'Too many requests, please try again later.' },
        standardHeaders: true,
        legacyHeaders: false,
        validate: { trustProxy: false }
    });

    // POST /legacy/message falls back to this session when the caller omits
    // sessionId, so the token guard must scope against the SAME session the
    // handler will act on (otherwise the guard and the handler disagree).
    const LEGACY_DEFAULT_SESSION_ID = 'putra';
    const validateLegacyMessageToken = checkSessionToken(req =>
        (req.body && req.body.sessionId) || LEGACY_DEFAULT_SESSION_ID
    );

    // Form fields for the legacy form-data endpoint. Parsed BEFORE the token
    // guard because the guard needs `sessionId` out of the body; bounded so an
    // unauthenticated caller cannot use this parser as a memory amplifier.
    const legacyFormFields = multer({
        limits: { fieldSize: 64 * 1024, fields: 20, files: 0 }
    }).none();

    // Legacy JSON endpoint: POST /legacy/send-message
    router.post('/legacy/send-message', legacyLimiter, validateToken, express.json(), async (req, res) => {
        const { sessionId, number, message } = req.body;

        if (!sessionId || !number || !message) {
            return res.status(400).json({ status: 'error', message: 'sessionId, number, and message are required.' });
        }

        // Input validation using E.164 phone validation
        if (!isValidPhoneNumber(number)) {
            return res.status(400).json({ status: 'error', message: 'Invalid phone number format. Use 8-15 digits.' });
        }
        if (typeof message !== 'string' || message.length === 0 || message.length > 4096) {
            return res.status(400).json({ status: 'error', message: 'Invalid message content.' });
        }

        const session = sessions.get(sessionId);
        if (!session || !session.sock || session.status !== 'CONNECTED') {
            return res.status(404).json({ status: 'error', message: `Session ${sessionId} not found or not connected.` });
        }

        try {
            const destination = `${number}@s.whatsapp.net`;
            const result = await sendMessage(session.sock, destination, { text: message });
            res.status(200).json(result);
        } catch (error) {
            console.error(`Failed to send legacy message to ${number}:`, error);
            res.status(500).json({ status: 'error', message: `Failed to send message: ${error.message}` });
        }
    });

    // Legacy form-data endpoint: POST /legacy/message
    // Fields are parsed first (bounded) so the token guard can scope against the
    // session this handler will actually use, including its 'putra' default.
    router.post('/legacy/message', legacyLimiter, legacyFormFields, validateLegacyMessageToken, async (req, res) => {
        const { phone, message, sessionId } = req.body;
        const targetSessionId = sessionId || LEGACY_DEFAULT_SESSION_ID;

        if (!phone || !message) {
            return res.status(400).json({ status: 'error', message: 'phone and message are required.' });
        }

        // Input validation using E.164 phone validation
        if (!isValidPhoneNumber(phone)) {
            return res.status(400).json({ status: 'error', message: 'Invalid phone number format. Use 8-15 digits.' });
        }
        if (typeof message !== 'string' || message.length === 0 || message.length > 4096) {
            return res.status(400).json({ status: 'error', message: 'Invalid message content.' });
        }

        const session = sessions.get(targetSessionId);
        if (!session || !session.sock || session.status !== 'CONNECTED') {
            return res.status(404).json({ status: 'error', message: `Session ${targetSessionId} not found or not connected.` });
        }

        try {
            const destination = `${phone}@s.whatsapp.net`;
            const result = await sendMessage(session.sock, destination, { text: message });
            res.status(200).json(result);
        } catch (error) {
            console.error(`Failed to send legacy message to ${phone}:`, error);
            res.status(500).json({ status: 'error', message: `Failed to send message: ${error.message}` });
        }
    });

    return router;
}

module.exports = { initializeApi, getWebhookUrl, mediaTypeFromSignature }; 