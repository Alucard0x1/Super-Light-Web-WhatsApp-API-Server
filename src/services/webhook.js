/**
 * Webhook Service
 * - Persistent per-session webhook configuration (webhook_configs table)
 * - SSRF-guarded URL validation (shared with media link validation)
 * - Dispatch with retry/backoff
 */

const axios = require('axios');
const dns = require('dns').promises;
const http = require('http');
const https = require('https');
const net = require('net');
const { db } = require('../config/database');

function isPrivateAddress(address) {
    if (net.isIP(address) === 4) {
        const [a, b] = address.split('.').map(Number);
        return a === 0 || a === 10 || a === 127 ||
            (a === 100 && b >= 64 && b <= 127) ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 198 && (b === 18 || b === 19)) ||
            // Documentation / reserved ranges (RFC 5737, 6890)
            (a === 192 && (b === 0 || b === 2)) ||
            (a === 198 && b === 51) ||
            (a === 203 && b === 0) ||
            a >= 224;
    }

    if (net.isIP(address) === 6) {
        return isPrivateIpv6(address);
    }

    return true;
}

/**
 * Expand an IPv6 address into exactly 8 hex groups, so prefixes and embedded
 * IPv4 addresses can be inspected positionally.
 * Handles '::' compression, a trailing dotted-quad (e.g. ::ffff:127.0.0.1) and
 * a zone index (fe80::1%eth0).
 * @returns {string[]} 8 lowercase hex groups, or [] when unparsable
 */
function expandGroups(address) {
    let addr = address.toLowerCase();
    const pct = addr.indexOf('%');
    if (pct !== -1) addr = addr.slice(0, pct);

    // A trailing dotted-quad occupies the final two groups.
    let v4Tail = null;
    const lastColon = addr.lastIndexOf(':');
    if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
        const octets = addr.slice(lastColon + 1).split('.').map(Number);
        if (octets.length !== 4 || octets.some(o => !Number.isInteger(o) || o < 0 || o > 255)) {
            return [];
        }
        v4Tail = [
            ((octets[0] << 8) | octets[1]).toString(16),
            ((octets[2] << 8) | octets[3]).toString(16)
        ];
        addr = addr.slice(0, lastColon + 1);
    }

    const [head, tail] = addr.split('::');
    const headGroups = head ? head.split(':').filter(g => g !== '') : [];
    const hasCompression = tail !== undefined;
    const tailGroups = hasCompression && tail ? tail.split(':').filter(g => g !== '') : [];

    let groups;
    if (!hasCompression) {
        groups = headGroups;
    } else {
        const trailing = tailGroups.length + (v4Tail ? v4Tail.length : 0);
        const fill = 8 - headGroups.length - trailing;
        if (fill < 0) return [];
        groups = [...headGroups, ...Array(fill).fill('0'), ...tailGroups];
    }

    if (v4Tail) groups = [...groups.slice(0, 6), ...v4Tail];

    if (groups.length !== 8) return [];
    if (groups.some(g => !/^[0-9a-f]{1,4}$/.test(g))) return [];
    return groups;
}

/**
 * Convert two hex groups into a dotted-quad IPv4 address.
 * @returns {string|null} null when the groups are not valid hex
 */
function ipv4FromTwoGroups(pair) {
    if (!pair || pair.length !== 2) return null;
    if (!pair.every(g => /^[0-9a-f]{1,4}$/.test(g))) return null;
    const high = Number.parseInt(pair[0], 16);
    const low = Number.parseInt(pair[1], 16);
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

/**
 * @returns {boolean} true when the IPv4 embedded in these two groups is private
 */
function embeddedIsPrivate(pair, twosComplement = false) {
    let v4 = ipv4FromTwoGroups(pair);
    if (!v4) return false;
    if (twosComplement) {
        v4 = v4.split('.').map(o => 255 - Number(o)).join('.');
    }
    return isPrivateAddress(v4);
}

function isPrivateIpv6(address) {
    const g = expandGroups(address);
    // Unparsable input must fail closed.
    if (g.length !== 8) return true;

    // :: (unspecified) and ::1 (loopback)
    if (g.every(x => x === '0')) return true;
    if (g.slice(0, 7).every(x => x === '0') && g[7] === '1') return true;

    // fc00::/7 unique-local
    if (g[0].startsWith('fc') || g[0].startsWith('fd')) return true;

    // fe80::/10 link-local
    if (/^fe[89ab]/.test(g[0])) return true;

    // ff00::/8 multicast
    if (g[0].startsWith('ff')) return true;

    // 2001:db8::/32 documentation
    if (g[0] === '2001' && g[1] === 'db8') return true;

    // IPv4-mapped ::ffff:0:0/96
    if (g.slice(0, 5).every(x => x === '0') && g[5] === 'ffff') {
        return embeddedIsPrivate(g.slice(-2));
    }

    // NAT64 64:ff9b::/96 (and the local-use 64:ff9b:1::/48): IPv4 in the last 32 bits.
    // e.g. 64:ff9b::7f00:1 -> 127.0.0.1
    if (g[0] === '64' && g[1] === 'ff9b') {
        return embeddedIsPrivate(g.slice(-2));
    }

    // 6to4 2002::/16: IPv4 is groups 1-2, e.g. 2002:7f00:1:: -> 127.0.0.1
    if (g[0] === '2002') {
        return embeddedIsPrivate(g.slice(1, 3));
    }

    // Teredo 2001:0::/32: the CLIENT IPv4 is the final 32 bits, stored
    // one's-complemented (RFC 4380). That is the host the address reaches.
    if (g[0] === '2001' && g[1] === '0') {
        return embeddedIsPrivate(g.slice(-2), true);
    }

    return false;
}

function isLocalHostname(hostname) {
    const lower = hostname.toLowerCase().replace(/\.$/, '');
    return lower === 'localhost' || lower.endsWith('.localhost') ||
        lower.endsWith('.local') || lower.endsWith('.internal') ||
        lower.endsWith('.lan') || lower.endsWith('.home.arpa');
}

/**
 * Validate an HTTPS webhook URL (no credentials, no private/reserved targets)
 */
async function validateWebhookUrl(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new Error('Webhook URL must be a valid HTTPS URL');
    }

    if (url.protocol !== 'https:' || url.username || url.password) {
        throw new Error('Webhook URL must be a credential-free HTTPS URL');
    }

    return validateResolvedTarget(url, 'Webhook URL');
}

/**
 * Validate a URL that the server will fetch (media links, webhooks).
 * Allows http/https but blocks private, reserved, and local addresses.
 */
async function validateExternalUrl(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new Error('URL must be a valid http(s) URL');
    }

    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('URL must be a credential-free http(s) URL');
    }

    return validateResolvedTarget(url, 'URL');
}

async function validateResolvedTarget(url, label) {
    const hostname = url.hostname;

    // Literal IP targets: check directly
    if (net.isIP(hostname)) {
        if (isPrivateAddress(hostname)) {
            throw new Error(`${label} must not point to a private or reserved address`);
        }
        return url.toString();
    }

    if (isLocalHostname(hostname)) {
        throw new Error(`${label} must not point to a local address`);
    }

    // DNS resolution (best-effort; on failure the request itself will fail)
    try {
        const addresses = await dns.lookup(hostname, { all: true, verbatim: true });
        if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
            throw new Error(`${label} must not resolve to a private or reserved address`);
        }
    } catch (err) {
        if (err instanceof Error && err.message.includes('must not')) {
            throw err;
        }
        // DNS failure: let the actual request fail with a normal error
    }

    return url.toString();
}

/**
 * Build an http(s) agent whose DNS lookup always answers with ONE already
 * validated address.
 *
 * This closes the check-then-use gap (DNS rebinding): resolving a name to verify
 * it, then handing the same name to the HTTP client, lets an attacker-controlled
 * DNS server answer with a public address for the check and a private one for
 * the actual connection. Pinning makes the connection go to the address that was
 * checked.
 */
function buildPinnedAgent(protocol, address, family) {
    const AgentCtor = protocol === 'https:' ? https.Agent : http.Agent;
    const pinned = { address, family };
    return new AgentCtor({
        keepAlive: false,
        lookup: (hostname, options, callback) => {
            // Node calls lookup with { all: true } when happy-eyeballs is enabled.
            if (options && options.all) {
                return callback(null, [pinned]);
            }
            return callback(null, pinned.address, pinned.family);
        }
    });
}

/**
 * Validate a URL the server is about to fetch, returning the URL plus axios
 * config that PINS the connection to the validated address.
 *
 * @param {string} value
 * @param {string} label - used in error messages
 * @param {{requireHttps?: boolean}} [options]
 * @returns {Promise<{url: string, config: object}>} axios-compatible options
 */
async function validateAndPinUrl(value, label, { requireHttps = false } = {}) {
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new Error(requireHttps
            ? `${label} must be a valid HTTPS URL`
            : `${label} must be a valid http(s) URL`);
    }

    const allowedProtocols = requireHttps ? ['https:'] : ['http:', 'https:'];
    if (!allowedProtocols.includes(url.protocol) || url.username || url.password) {
        throw new Error(requireHttps
            ? `${label} must be a credential-free HTTPS URL`
            : `${label} must be a credential-free http(s) URL`);
    }

    const hostname = url.hostname;

    // Literal IP: validated directly, nothing to pin.
    if (net.isIP(hostname)) {
        if (isPrivateAddress(hostname)) {
            throw new Error(`${label} must not point to a private or reserved address`);
        }
        return { url: url.toString(), config: {} };
    }

    if (isLocalHostname(hostname)) {
        throw new Error(`${label} must not point to a local address`);
    }

    let addresses;
    try {
        addresses = await dns.lookup(hostname, { all: true, verbatim: true });
    } catch (err) {
        // DNS failure: let the actual request fail with its normal error.
        return { url: url.toString(), config: {} };
    }

    if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
        throw new Error(`${label} must not resolve to a private or reserved address`);
    }

    const { address, family } = addresses[0];
    const agent = buildPinnedAgent(url.protocol, address, family);
    const config = url.protocol === 'https:' ? { httpsAgent: agent } : { httpAgent: agent };

    return { url: url.toString(), config };
}

/**
 * Dispatch a webhook event with retry/backoff. Never throws.
 * @returns {Promise<boolean>} true if delivered
 */
async function dispatchWebhook(url, event, sessionId, data) {
    if (!url) return false;

    let target;
    let pinnedConfig = {};
    try {
        // Validates AND pins the connection to the address that was checked,
        // so the delivery cannot be rebound to an internal host.
        const pinned = await validateAndPinUrl(url, 'Webhook URL', { requireHttps: true });
        target = pinned.url;
        pinnedConfig = pinned.config;
    } catch (err) {
        console.error(`[Webhook] Invalid webhook URL for session ${sessionId}: ${err.message}`);
        return false;
    }

    const payload = {
        event,
        sessionId,
        data,
        timestamp: new Date().toISOString()
    };

    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            await axios.post(target, payload, {
                timeout: 10000,
                maxRedirects: 0,
                validateStatus: status => status >= 200 && status < 300,
                headers: { 'Content-Type': 'application/json' },
                ...pinnedConfig
            });
            return true;
        } catch (err) {
            if (attempt === maxAttempts) {
                console.error(`[Webhook] Delivery failed for session ${sessionId} (${event}):`, err.message);
                return false;
            }
            await new Promise(resolve => setTimeout(resolve, attempt * 1000));
        }
    }

    return false;
}

// --- Persistent configuration ---

function setWebhookUrl(sessionId, url) {
    const stmt = db.prepare(`
        INSERT INTO webhook_configs (session_id, url, created_at, updated_at)
        VALUES (?, ?, datetime('now'), datetime('now'))
        ON CONFLICT(session_id) DO UPDATE SET
            url = excluded.url,
            updated_at = datetime('now')
    `);
    stmt.run(sessionId, url);
}

function getWebhookUrl(sessionId) {
    const stmt = db.prepare('SELECT url FROM webhook_configs WHERE session_id = ?');
    const row = stmt.get(sessionId);
    return (row && row.url) || process.env.WEBHOOK_URL || '';
}

function removeWebhookUrl(sessionId) {
    const stmt = db.prepare('DELETE FROM webhook_configs WHERE session_id = ?');
    stmt.run(sessionId);
}

function getAllWebhookUrls() {
    const stmt = db.prepare('SELECT session_id, url FROM webhook_configs');
    return stmt.all();
}

module.exports = {
    dispatchWebhook,
    validateWebhookUrl,
    validateExternalUrl,
    validateAndPinUrl,
    isPrivateAddress,
    setWebhookUrl,
    getWebhookUrl,
    removeWebhookUrl,
    getAllWebhookUrls
};
