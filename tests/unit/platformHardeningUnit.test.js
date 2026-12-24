/**
 * Platform Hardening Unit Tests (Zero-DB standalone)
 * Verifies:
 *  - validateProductionEnv fail-fast rules in env.js
 *  - Security headers middleware & X-Powered-By removal on app.js
 *  - Split /api/healthz, /api/readyz, backward-compatible /api/health, and admin-gated /api/health/metrics
 *  - diagnosticsController forwarding errors to next(err) (and diagnosticsRoutes passing next)
 *  - db.js TLS rejectUnauthorized defaults
 *  - server.js HTTP timeout settings
 */
process.env.NODE_ENV = 'test';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '../..');
const backendRoot = path.join(repoRoot, 'sedinco_backend');

const results = [];
async function runCase(id, name, fn) {
    try {
        await fn();
        results.push({ id, name, status: 'PASS' });
    } catch (err) {
        results.push({ id, name, status: 'FAIL', error: err.message });
    }
}

function httpGet(server, urlPath, headers = {}) {
    return new Promise((resolve, reject) => {
        const addr = server.address();
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port: addr.port,
                path: urlPath,
                method: 'GET',
                headers
            },
            (res) => {
                let raw = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => { raw += chunk; });
                res.on('end', () => {
                    let body = null;
                    try {
                        body = raw ? JSON.parse(raw) : null;
                    } catch {
                        body = raw;
                    }
                    resolve({ status: res.statusCode, headers: res.headers, body });
                });
            }
        );
        req.on('error', reject);
        req.end();
    });
}

(async () => {
    const env = require(path.join(backendRoot, 'src/config/env'));
    const db = require(path.join(backendRoot, 'src/config/db'));
    const app = require(path.join(backendRoot, 'src/app'));
    const diagnosticsController = require(path.join(backendRoot, 'src/controllers/diagnosticsController'));
    const stagingLogStore = require(path.join(backendRoot, 'src/utils/stagingLogStore'));

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
        // 1. validateProductionEnv checks
        await runCase('HARDEN-ENV-01', 'validateProductionEnv rejects CORS_ORIGIN="*" in production', () => {
            assert.strictEqual(typeof env.validateProductionEnv, 'function', 'validateProductionEnv must be exported from env.js');
            assert.throws(
                () => env.validateProductionEnv({ NODE_ENV: 'production', CORS_ORIGIN: '*', DB_PASSWORD: 'strong-password' }),
                /CORS_ORIGIN/
            );
        });

        await runCase('HARDEN-ENV-02', 'validateProductionEnv rejects default DB_PASSWORD="123456" in production', () => {
            assert.strictEqual(typeof env.validateProductionEnv, 'function', 'validateProductionEnv must be exported from env.js');
            assert.throws(
                () => env.validateProductionEnv({ NODE_ENV: 'production', CORS_ORIGIN: 'https://h5.zdn.vn', DB_PASSWORD: '123456' }),
                /DB_PASSWORD/
            );
        });

        await runCase('HARDEN-ENV-03', 'validateProductionEnv rejects missing DB_HOST/DB_NAME and wildcard in staging', () => {
            assert.strictEqual(typeof env.validateProductionEnv, 'function', 'validateProductionEnv must be exported from env.js');
            assert.throws(
                () => env.validateProductionEnv({ NODE_ENV: 'staging', CORS_ORIGIN: '*', DB_PASSWORD: 'strong', DB_HOST: 'db.local', DB_NAME: 'sedinco' }),
                /CORS_ORIGIN/
            );
            assert.throws(
                () => env.validateProductionEnv({ NODE_ENV: 'production', CORS_ORIGIN: 'https://h5.zdn.vn', DB_PASSWORD: '', DB_HOST: 'db.local', DB_NAME: 'sedinco' }),
                /DB_PASSWORD/
            );
            assert.throws(
                () => env.validateProductionEnv({ NODE_ENV: 'production', CORS_ORIGIN: 'https://h5.zdn.vn', DB_PASSWORD: '   ', DB_HOST: 'db.local', DB_NAME: 'sedinco' }),
                /DB_PASSWORD/
            );
            assert.throws(
                () => env.validateProductionEnv({ NODE_ENV: 'production', CORS_ORIGIN: 'https://h5.zdn.vn', DB_PASSWORD: 'strong', DB_HOST: '', DB_NAME: 'sedinco' }),
                /DB_HOST/
            );
            assert.throws(
                () => env.validateProductionEnv({ NODE_ENV: 'production', CORS_ORIGIN: 'https://h5.zdn.vn', DB_PASSWORD: 'strong', DB_HOST: 'db.local', DB_NAME: '' }),
                /DB_NAME/
            );
            assert.doesNotThrow(() => env.validateProductionEnv({
                NODE_ENV: 'production',
                CORS_ORIGIN: 'https://h5.zdn.vn',
                DB_PASSWORD: 'strong-password',
                DB_HOST: 'db.local',
                DB_NAME: 'sedinco_hr'
            }));
            assert.doesNotThrow(() => env.validateProductionEnv({
                NODE_ENV: 'development',
                CORS_ORIGIN: '*',
                DB_PASSWORD: '123456'
            }));
            assert.doesNotThrow(() => env.validateProductionEnv({
                NODE_ENV: 'test',
                CORS_ORIGIN: '*',
                DB_PASSWORD: '123456'
            }));
        });

        await runCase('HARDEN-ENV-04', 'app.js fails fast on startup in production when raw DB_HOST, DB_NAME, or DB_PASSWORD is unset/empty', () => {
            const appModulePath = path.join(backendRoot, 'src/app.js');
            const loadApp = (extraEnv) => {
                const script = `require(${JSON.stringify(appModulePath)}); console.log('APP_LOADED_OK');`;
                return execFileSync(process.execPath, ['-e', script], {
                    cwd: os.tmpdir(),
                    env: {
                        PATH: process.env.PATH,
                        NODE_ENV: 'production',
                        JWT_SECRET: 'test-jwt-secret-at-least-32-characters-long',
                        CORS_ORIGIN: 'https://h5.zdn.vn',
                        ...extraEnv
                    },
                    encoding: 'utf8',
                    stdio: ['ignore', 'pipe', 'pipe']
                });
            };

            assert.throws(
                () => loadApp({ DB_PASSWORD: 'strong-password', DB_NAME: 'sedinco_hr' }),
                /DB_HOST/
            );
            assert.throws(
                () => loadApp({ DB_PASSWORD: 'strong-password', DB_HOST: 'db.example.com' }),
                /DB_NAME/
            );
            assert.throws(
                () => loadApp({ DB_PASSWORD: '', DB_HOST: 'db.example.com', DB_NAME: 'sedinco_hr' }),
                /DB_PASSWORD/
            );
            const okOut = loadApp({
                DB_PASSWORD: 'strong-password',
                DB_HOST: 'db.example.com',
                DB_NAME: 'sedinco_hr'
            });
            assert.ok(okOut.includes('APP_LOADED_OK'), `Expected APP_LOADED_OK, got: ${okOut}`);
        });

        // 2. Security headers & /api/healthz
        await runCase('HARDEN-HDR-01', 'GET /api/healthz returns 200, security headers, no x-powered-by, no rejection_metrics', async () => {
            const res = await httpGet(server, '/api/healthz');
            assert.strictEqual(res.status, 200, `Expected 200, got ${res.status}`);
            assert.strictEqual(res.headers['x-powered-by'], undefined, 'x-powered-by header must be disabled');
            assert.strictEqual(res.headers['x-content-type-options'], 'nosniff');
            assert.strictEqual(res.headers['x-frame-options'], 'DENY');
            assert.strictEqual(res.headers['referrer-policy'], 'no-referrer');
            assert.ok(res.headers['permissions-policy'], 'permissions-policy header must be set');
            assert.strictEqual(res.body.status, 'ok');
            assert.strictEqual(typeof res.body.uptime, 'number');
            assert.strictEqual(typeof res.body.timestamp, 'string');
            assert.strictEqual('rejection_metrics' in res.body, false, 'rejection_metrics must not be exposed on /api/healthz');
        });

        await runCase('HARDEN-HDR-02', 'HSTS header is enabled only when NODE_ENV=production', async () => {
            const prevEnv = process.env.NODE_ENV;
            try {
                process.env.NODE_ENV = 'test';
                const testRes = await httpGet(server, '/api/healthz');
                assert.strictEqual(testRes.headers['strict-transport-security'], undefined);

                process.env.NODE_ENV = 'production';
                const prodRes = await httpGet(server, '/api/healthz');
                assert.ok(
                    prodRes.headers['strict-transport-security'] && prodRes.headers['strict-transport-security'].includes('max-age='),
                    'Strict-Transport-Security must be set in production'
                );
            } finally {
                process.env.NODE_ENV = prevEnv;
            }
        });

        // 3. Backward-compatible /api/health & admin-gated /api/health/metrics
        await runCase('HARDEN-HLTH-01', 'GET /api/health stays healthy without public rejection_metrics', async () => {
            const res = await httpGet(server, '/api/health');
            assert.strictEqual(res.status, 200);
            assert.strictEqual(res.body.status, 'healthy');
            assert.strictEqual(typeof res.body.uptime, 'number');
            assert.strictEqual('rejection_metrics' in res.body, false, 'rejection_metrics must not be exposed on /api/health');
        });

        await runCase('HARDEN-HLTH-02', 'GET /api/health/metrics returns 401 without admin token', async () => {
            const res = await httpGet(server, '/api/health/metrics');
            assert.strictEqual(res.status, 401, `Expected 401 without token, got ${res.status}`);
        });

        // 4. /api/readyz DB probe with 2s timeout
        await runCase('HARDEN-RDY-01', 'GET /api/readyz returns 200 when SELECT 1 succeeds and 503 when DB fails', async () => {
            const origQuery = db.query;
            try {
                db.query = async () => [{ 1: 1 }];
                const okRes = await httpGet(server, '/api/readyz');
                assert.strictEqual(okRes.status, 200, `Expected 200, got ${okRes.status}`);
                assert.strictEqual(okRes.body.status, 'ready');

                db.query = async () => { throw new Error('SECRET_SQL_ERROR_PASSWORD_LEAK'); };
                const failRes = await httpGet(server, '/api/readyz');
                assert.strictEqual(failRes.status, 503, `Expected 503, got ${failRes.status}`);
                assert.strictEqual(failRes.body.status, 'not_ready');
                assert.strictEqual(failRes.body.code, 'DB_UNAVAILABLE');
                assert.strictEqual(JSON.stringify(failRes.body).includes('SECRET_SQL_ERROR'), false, 'must not leak SQL error');
            } finally {
                db.query = origQuery;
            }
        });

        // 5. diagnosticsController passes errors to next(err)
        await runCase('HARDEN-DIAG-01', 'diagnosticsController.getSystemStatus calls next(err) instead of res.status(500)', async () => {
            const origPoolQuery = db.pool.query;
            const boom = new Error('db status failure');
            let forwarded = null;
            let statusCalled = null;
            db.pool.query = (sql, params, cb) => { cb(boom); };
            try {
                await diagnosticsController.getSystemStatus(
                    { headers: {} },
                    {
                        status(code) { statusCalled = code; return this; },
                        json() { return this; }
                    },
                    (err) => { forwarded = err; }
                );
                assert.strictEqual(statusCalled, null, `Expected next(err), but res.status(${statusCalled}) was called`);
                assert.strictEqual(forwarded, boom);
            } finally {
                db.pool.query = origPoolQuery;
            }
        });

        await runCase('HARDEN-DIAG-02', 'diagnosticsController.getRecentLogs calls next(err) instead of res.status(500)', async () => {
            const origGetRecent = stagingLogStore.getRecentEvents;
            const boom = new Error('log store failure');
            let forwarded = null;
            let statusCalled = null;
            stagingLogStore.getRecentEvents = () => { throw boom; };
            try {
                await diagnosticsController.getRecentLogs(
                    { query: { hours: '1' } },
                    {
                        status(code) { statusCalled = code; return this; },
                        json() { return this; }
                    },
                    (err) => { forwarded = err; }
                );
                assert.strictEqual(statusCalled, null, `Expected next(err), but res.status(${statusCalled}) was called`);
                assert.strictEqual(forwarded, boom);
            } finally {
                stagingLogStore.getRecentEvents = origGetRecent;
            }
        });

        await runCase('HARDEN-DIAG-03', 'diagnosticsRoutes forwards next to getSystemStatus and getRecentLogs', () => {
            const routesSrc = fs.readFileSync(path.join(backendRoot, 'src/routes/diagnosticsRoutes.js'), 'utf8');
            assert.ok(/getSystemStatus\(req,\s*res,\s*next\)/.test(routesSrc), 'diagnosticsRoutes must forward next to getSystemStatus');
            assert.ok(/getRecentLogs\(req,\s*res,\s*next\)/.test(routesSrc), 'diagnosticsRoutes must forward next to getRecentLogs');
        });

        // 6. db.js TLS rejectUnauthorized behavior
        await runCase('HARDEN-DB-01', 'db.js defaults ssl.rejectUnauthorized to true and honors explicit false without CA', () => {
            const dbModulePath = path.join(backendRoot, 'src/config/db.js');
            const inspectSsl = (extraEnv) => {
                const script = `const { dbConfig } = require(${JSON.stringify(dbModulePath)}); console.log(JSON.stringify({ rejectUnauthorized: dbConfig.ssl && dbConfig.ssl.rejectUnauthorized, hasCa: Boolean(dbConfig.ssl && dbConfig.ssl.ca) }));`;
                const out = execFileSync(process.execPath, ['-e', script], {
                    env: {
                        PATH: process.env.PATH,
                        NODE_ENV: 'development',
                        DB_HOST: 'db.example.com',
                        DB_NAME: 'sedinco_hr',
                        DB_SSL: 'true',
                        ...extraEnv
                    },
                    encoding: 'utf8'
                }).trim();
                return JSON.parse(out);
            };

            const defaultSsl = inspectSsl({ DB_SSL_CA: '', DB_SSL_REJECT_UNAUTHORIZED: '' });
            assert.strictEqual(defaultSsl.rejectUnauthorized, true, `Expected default rejectUnauthorized=true, got ${defaultSsl.rejectUnauthorized}`);

            const optedOutSsl = inspectSsl({ DB_SSL_CA: '', DB_SSL_REJECT_UNAUTHORIZED: 'false' });
            assert.strictEqual(optedOutSsl.rejectUnauthorized, false, 'Expected rejectUnauthorized=false when explicitly set without CA');

            const tmpCaPath = path.join(os.tmpdir(), `sedinco-ca-test-${Date.now()}.pem`);
            fs.writeFileSync(tmpCaPath, 'DUMMY-CA');
            try {
                const withCaSsl = inspectSsl({ DB_SSL_CA: tmpCaPath, DB_SSL_REJECT_UNAUTHORIZED: 'false' });
                assert.strictEqual(withCaSsl.rejectUnauthorized, true, 'Expected rejectUnauthorized=true when DB_SSL_CA exists');
                assert.strictEqual(withCaSsl.hasCa, true, 'Expected ssl.ca buffer to be loaded');
            } finally {
                fs.rmSync(tmpCaPath, { force: true });
            }
        });

        // 7. server.js HTTP timeout settings
        await runCase('HARDEN-SRV-01', 'server.js sets keepAliveTimeout=65000, headersTimeout=66000, requestTimeout=30000', () => {
            const serverSrc = fs.readFileSync(path.join(backendRoot, 'src/server.js'), 'utf8');
            assert.ok(/server\.keepAliveTimeout\s*=\s*65000/.test(serverSrc), 'server.keepAliveTimeout = 65000 missing');
            assert.ok(/server\.headersTimeout\s*=\s*66000/.test(serverSrc), 'server.headersTimeout = 66000 missing');
            assert.ok(/server\.requestTimeout\s*=\s*30000/.test(serverSrc), 'server.requestTimeout = 30000 missing');
        });
    } finally {
        await new Promise((resolve) => server.close(resolve));
        if (typeof db.closePool === 'function') {
            await db.closePool().catch(() => {});
        }
    }

    const failed = results.filter((r) => r.status === 'FAIL');
    for (const r of results) {
        if (r.status === 'PASS') {
            console.log(`PASS ${r.id}: ${r.name}`);
        } else {
            console.error(`FAIL ${r.id}: ${r.name} -> ${r.error}`);
        }
    }
    console.log(`\nPlatform hardening unit tests: ${results.length - failed.length}/${results.length} passed.`);
    if (failed.length > 0) {
        process.exitCode = 1;
    }
})();
