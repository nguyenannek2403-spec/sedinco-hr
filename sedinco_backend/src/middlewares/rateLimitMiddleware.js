/**
 * Distributed Tiered Rate Limiter reusing the existing `login_rate_limits` table.
 * Works across multiple Node.js instances without external Redis dependencies.
 * Fails open ONLY when the backing rate-limit store experiences an unexpected DB outage.
 */
const crypto = require('crypto');

const MAX_KEY_LENGTH = 191;

function defaultKeyGenerator(req) {
    if (req?.user?.ma_nv) return String(req.user.ma_nv);
    if (req?.user?.username) return String(req.user.username);
    return String(req?.clientIp || req?.ip || req?.socket?.remoteAddress || 'anon');
}

function buildBoundedKey(scope, rawIdentity) {
    const cleanScope = String(scope || 'api').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'api';
    const identity = String(rawIdentity || 'anon').trim() || 'anon';
    const candidate = `${cleanScope}:${identity}`;
    const keyName = candidate.length <= MAX_KEY_LENGTH
        ? candidate
        : `${cleanScope}:${crypto.createHash('sha256').update(identity).digest('hex')}`;
    return {
        keyName,
        targetType: cleanScope.slice(0, 20),
        identifier: identity.slice(0, 100)
    };
}

function createRateLimiter({
    scope = 'api',
    windowSeconds = 60,
    maxRequests = 30,
    keyGenerator = null,
    storeQuery = null
} = {}) {
    const winSec = Math.max(1, Math.floor(Number(windowSeconds) || 60));
    const maxReq = Math.max(1, Math.floor(Number(maxRequests) || 30));
    const resolveKey = typeof keyGenerator === 'function' ? keyGenerator : defaultKeyGenerator;

    return async function rateLimitMiddleware(req, res, next) {
        try {
            const execQuery = typeof storeQuery === 'function' ? storeQuery : require('../config/db').query;
            const rawIdentity = resolveKey(req);
            const { keyName, targetType, identifier } = buildBoundedKey(scope, rawIdentity);

            // Evaluate attempt_count BEFORE resetting first_attempt so MySQL & TiDB both read the prior window start.
            await execQuery(
                `INSERT INTO login_rate_limits (key_name, target_type, identifier, attempt_count, first_attempt, last_attempt, locked_until)
                 VALUES (?, ?, ?, 1, NOW(), NOW(), NULL)
                 ON DUPLICATE KEY UPDATE
                     attempt_count = IF(TIMESTAMPDIFF(SECOND, first_attempt, NOW()) >= ?, 1, attempt_count + 1),
                     first_attempt = IF(TIMESTAMPDIFF(SECOND, first_attempt, NOW()) >= ?, NOW(), first_attempt),
                     last_attempt = NOW()`,
                [keyName, targetType, identifier, winSec, winSec]
            );

            const rows = await execQuery(
                `SELECT attempt_count, GREATEST(0, TIMESTAMPDIFF(SECOND, first_attempt, NOW())) AS elapsed_sec
                 FROM login_rate_limits
                 WHERE key_name = ?
                 LIMIT 1`,
                [keyName]
            );
            const row = rows && rows[0] ? rows[0] : { attempt_count: 1, elapsed_sec: 0 };
            const count = Number(row.attempt_count) || 1;
            const elapsed = Math.max(0, Number(row.elapsed_sec) || 0);
            const retryAfter = Math.max(1, winSec - elapsed);

            res.setHeader('X-RateLimit-Limit', String(maxReq));
            res.setHeader('X-RateLimit-Remaining', String(Math.max(0, maxReq - count)));

            if (count > maxReq) {
                res.setHeader('Retry-After', String(retryAfter));
                return res.status(429).json({
                    success: false,
                    code: 'RATE_LIMITED',
                    message: 'Bạn thao tác quá nhanh. Vui lòng thử lại sau giây lát!',
                    retry_after: retryAfter
                });
            }
        } catch (err) {
            console.warn(`[RateLimit:${scope}] fail-open:`, err?.code || '', err?.message || err);
        }
        return next();
    };
}

module.exports = {
    createRateLimiter
};
