/**
 * Connection-scoped MySQL advisory lock helper (GET_LOCK / RELEASE_LOCK).
 * Ensures background schedulers never run concurrently across multiple replicas.
 *
 * CRITICAL: MySQL GET_LOCK is bound to a single connection/session, so acquire,
 * execute, and RELEASE_LOCK MUST all run on the exact same dedicated connection.
 */

function acquireConnection(pool) {
    if (pool && typeof pool.promise === 'function') {
        const pPool = pool.promise();
        if (pPool && typeof pPool.getConnection === 'function') {
            return pPool.getConnection();
        }
    }
    return new Promise((resolve, reject) => {
        if (!pool || typeof pool.getConnection !== 'function') {
            return reject(new Error('Database pool does not support getConnection()'));
        }
        pool.getConnection((err, conn) => {
            if (err) return reject(err);
            resolve(conn);
        });
    });
}

function queryOnConnection(connection, sql, params = []) {
    if (typeof connection.query === 'function' && connection.query.length < 3) {
        return Promise.resolve(connection.query(sql, params)).then((res) =>
            Array.isArray(res) && Array.isArray(res[0]) ? res[0] : res
        );
    }
    return new Promise((resolve, reject) => {
        connection.query(sql, params, (err, results) => {
            if (err) return reject(err);
            resolve(results);
        });
    });
}

async function withAdvisoryLock(lockName, fn, { timeoutSeconds = 0, poolOverride = null } = {}) {
    const cleanName = String(lockName || '').trim().slice(0, 64);
    if (!cleanName) {
        throw new Error('withAdvisoryLock requires a non-empty lockName');
    }
    if (typeof fn !== 'function') {
        throw new Error('withAdvisoryLock requires a function callback');
    }

    const waitSec = Math.max(0, Math.floor(Number(timeoutSeconds) || 0));
    const pool = poolOverride || require('../config/db').pool;
    const connection = await acquireConnection(pool);
    let acquired = false;

    try {
        const rows = await queryOnConnection(connection, 'SELECT GET_LOCK(?, ?) AS acquired', [cleanName, waitSec]);
        acquired = Number(rows?.[0]?.acquired) === 1;
        if (!acquired) {
            return { acquired: false, skipped: true };
        }
        const result = await fn();
        return { acquired: true, skipped: false, result };
    } finally {
        try {
            if (acquired) {
                await queryOnConnection(connection, 'SELECT RELEASE_LOCK(?) AS released', [cleanName]).catch((releaseErr) => {
                    console.warn('[SchedulerLock] RELEASE_LOCK warning:', cleanName, releaseErr?.message || releaseErr);
                });
            }
        } finally {
            try {
                connection.release();
            } catch {}
        }
    }
}

module.exports = {
    withAdvisoryLock
};
