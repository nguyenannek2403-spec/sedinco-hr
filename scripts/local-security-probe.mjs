#!/usr/bin/env node
/**
 * Safe, local-only endpoint & HTTP hygiene security probe for Sedinco HR.
 *
 * SAFETY:
 *   - Default mode boots the real `sedinco_backend/src/app.js` on ephemeral `127.0.0.1:0`
 *     with `NODE_ENV=test`, `DB_NAME=sedinco_hr_test`, `DB_HOST=127.0.0.1`, `DB_SSL=false`,
 *     and `CORS_ORIGIN=https://h5.zdn.vn`.
 *   - Optional `--url <http://127.0.0.1:PORT>` targets an already-running local instance,
 *     and strictly REJECTS any non-loopback host (`127.0.0.1`, `localhost`, `::1` only).
 *   - Never touches cloud/production databases or external hosts.
 *
 * Optional local-only fuzzing complement (if `ffuf` is installed locally):
 *   ffuf -ac -u http://127.0.0.1:5000/FUZZ -w /path/to/local-endpoints.txt \
 *     -mc all -fc 404 -t 10 -rate 50
 *   (Only ever point `ffuf` at loopback `127.0.0.1` / `localhost` / `[::1]`.)
 */

import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const GLOBAL_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 4_000;

const UNAUTH_SENSITIVE_PATHS = [
    '/.env',
    '/%2eenv',
    '/.git/HEAD',
    '/api/health/metrics',
    '/api/diagnostics/status',
    '/api/audit-logs',
    '/api/employees',
    '/api/payroll',
    '/api/attendance',
    '/api/requests',
    '/api/users/NV01/device-history',
    '/api/permissions/accountant-permissions'
];

function parseArgs(argv) {
    let targetUrl = null;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--url') {
            if (!argv[i + 1]) {
                throw new Error('Missing value for --url (expected http://127.0.0.1:<port>).');
            }
            targetUrl = argv[++i];
        } else if (arg.startsWith('--url=')) {
            targetUrl = arg.slice('--url='.length);
        } else if (arg === '--help' || arg === '-h') {
            console.log('Usage: node scripts/local-security-probe.mjs [--url http://127.0.0.1:<port>]');
            process.exit(0);
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    return { targetUrl };
}

function assertLoopbackUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new Error(`Invalid URL supplied to --url: "${rawUrl}"`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Unsupported protocol "${parsed.protocol}" in --url; only http/https are allowed.`);
    }
    const hostname = parsed.hostname.toLowerCase();
    if (!LOOPBACK_HOSTS.has(hostname)) {
        throw new Error(
            `SAFETY BLOCK: Refusing to probe non-loopback host "${hostname}". ` +
            'Allowed hosts: 127.0.0.1, localhost, ::1.'
        );
    }
    return parsed;
}

function sendRawRequest(baseUrl, { method = 'GET', path = '/', headers = {}, body = null }) {
    const target = new URL(path, baseUrl);
    const transport = target.protocol === 'https:' ? https : http;
    const reqHeaders = { ...headers };
    if (body !== null && reqHeaders['Content-Length'] === undefined) {
        reqHeaders['Content-Length'] = Buffer.byteLength(body, 'utf8');
    }

    return new Promise((resolve, reject) => {
        const req = transport.request(
            {
                hostname: target.hostname.replace(/^\[|\]$/g, ''),
                port: target.port || (target.protocol === 'https:' ? 443 : 80),
                path: `${target.pathname}${target.search}`,
                method,
                headers: reqHeaders
            },
            (res) => {
                let raw = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => {
                    raw += chunk;
                });
                res.on('end', () => {
                    let json = null;
                    try {
                        json = raw ? JSON.parse(raw) : null;
                    } catch {
                        json = null;
                    }
                    resolve({ status: res.statusCode || 0, headers: res.headers, raw, json });
                });
            }
        );

        req.setTimeout(REQUEST_TIMEOUT_MS, () => {
            req.destroy(new Error(`Request timeout (${method} ${path})`));
        });
        req.on('error', reject);

        if (body !== null) {
            req.write(body, 'utf8');
        }
        req.end();
    });
}

async function runProbes(baseUrl) {
    const checks = [];
    const record = (id, label, passed, detail) => {
        checks.push({ id, label, passed, detail });
    };

    // 1. Unauthenticated access to sensitive & protected endpoints (must never return 200 or 500)
    for (const endpoint of UNAUTH_SENSITIVE_PATHS) {
        const res = await sendRawRequest(baseUrl, { method: 'GET', path: endpoint });
        const ok = res.status !== 200 && res.status !== 500 && res.status > 0;
        const codeHint = res.json && res.json.code ? ` (${res.json.code})` : '';
        record(
            `UNAUTH ${endpoint}`,
            `GET ${endpoint} must not return 200 or 500`,
            ok,
            `status=${res.status}${codeHint}`
        );
    }

    // 2. HTTP method tampering
    const calcGet = await sendRawRequest(baseUrl, { method: 'GET', path: '/api/payroll/calculate' });
    record(
        'METHOD GET /api/payroll/calculate',
        'GET /api/payroll/calculate returns 401 (unauth) or 405 (method disallowed)',
        calcGet.status === 401 || calcGet.status === 405,
        `status=${calcGet.status}${calcGet.json?.code ? ` (${calcGet.json.code})` : ''}`
    );

    const traceHealth = await sendRawRequest(baseUrl, { method: 'TRACE', path: '/api/healthz' });
    record(
        'METHOD TRACE /api/healthz',
        'TRACE /api/healthz returns 404 or 405',
        traceHealth.status === 404 || traceHealth.status === 405,
        `status=${traceHealth.status}${traceHealth.json?.code ? ` (${traceHealth.json.code})` : ''}`
    );

    // 3. Security headers & minimal body hygiene on /api/healthz
    const health = await sendRawRequest(baseUrl, { method: 'GET', path: '/api/healthz' });
    const h = health.headers;
    const missingHeaders = [];
    if (h['x-powered-by'] !== undefined) missingHeaders.push('x-powered-by-present');
    if (h['x-content-type-options'] !== 'nosniff') missingHeaders.push('x-content-type-options!=nosniff');
    if (h['x-frame-options'] !== 'DENY') missingHeaders.push('x-frame-options!=DENY');
    if (!h['referrer-policy']) missingHeaders.push('missing-referrer-policy');
    if (!h['permissions-policy']) missingHeaders.push('missing-permissions-policy');
    const leaksMetrics = Boolean(health.json && Object.prototype.hasOwnProperty.call(health.json, 'rejection_metrics'));
    record(
        'HEADERS /api/healthz',
        'Health liveness returns 200 with security headers and no rejection_metrics',
        health.status === 200 && missingHeaders.length === 0 && !leaksMetrics,
        `status=${health.status}${missingHeaders.length ? ` issues=${missingHeaders.join(',')}` : ''}${leaksMetrics ? ' leaked=rejection_metrics' : ''}`
    );

    // 4. CORS evil-origin rejection
    const evilOrigin = 'https://evil.example';
    const corsRes = await sendRawRequest(baseUrl, {
        method: 'GET',
        path: '/api/healthz',
        headers: { Origin: evilOrigin }
    });
    const acao = corsRes.headers['access-control-allow-origin'];
    const corsOk =
        corsRes.status === 403 &&
        corsRes.json?.code === 'CORS_FORBIDDEN' &&
        acao !== evilOrigin;
    record(
        'CORS evil-origin',
        `Origin ${evilOrigin} rejected with 403 CORS_FORBIDDEN and no ACAO echo`,
        corsOk,
        `status=${corsRes.status} code=${corsRes.json?.code || 'none'} acao=${acao || 'absent'}`
    );

    // 5. Oversized JSON payload protection on /api/login (> 100kb)
    const bigBody = JSON.stringify({
        username: 'probe',
        password: 'x'.repeat(110 * 1024)
    });
    const bigRes = await sendRawRequest(baseUrl, {
        method: 'POST',
        path: '/api/login',
        headers: { 'Content-Type': 'application/json' },
        body: bigBody
    });
    record(
        'BODY >100kb POST /api/login',
        'Oversized JSON (>100kb) rejected with 413 PAYLOAD_TOO_LARGE',
        bigRes.status === 413 && bigRes.json?.code === 'PAYLOAD_TOO_LARGE',
        `status=${bigRes.status} code=${bigRes.json?.code || 'none'}`
    );

    return checks;
}

async function main() {
    const { targetUrl } = parseArgs(process.argv.slice(2));
    let server = null;
    let closePool = null;
    let timedOut = false;

    const timeoutHandle = setTimeout(() => {
        timedOut = true;
        console.error(`[security:probe] TIMEOUT after ${GLOBAL_TIMEOUT_MS}ms`);
        if (server) {
            server.close(() => {
                process.exit(1);
            });
        }
        setTimeout(() => process.exit(1), 500).unref();
    }, GLOBAL_TIMEOUT_MS);
    timeoutHandle.unref();

    try {
        let baseUrl;
        if (targetUrl) {
            baseUrl = assertLoopbackUrl(targetUrl);
            console.log(`[security:probe] Probing loopback target: ${baseUrl.origin}`);
        } else {
            // Explicit isolated test environment before loading Express app & DB pool
            process.env.NODE_ENV = 'test';
            process.env.DB_NAME = 'sedinco_hr_test';
            process.env.DB_HOST = '127.0.0.1';
            process.env.DB_SSL = 'false';
            process.env.CORS_ORIGIN = 'https://h5.zdn.vn';

            const require = createRequire(import.meta.url);
            const app = require('../sedinco_backend/src/app');
            const db = require('../sedinco_backend/src/config/db');
            closePool = db.closePool;

            server = http.createServer(app);
            await new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(0, '127.0.0.1', resolve);
            });
            const addr = server.address();
            baseUrl = new URL(`http://127.0.0.1:${addr.port}`);
            console.log(`[security:probe] Booted ephemeral app at ${baseUrl.origin}`);
        }

        const checks = await runProbes(baseUrl);
        let failed = 0;
        for (const c of checks) {
            const tag = c.passed ? 'PASS' : 'FAIL';
            if (!c.passed) failed++;
            console.log(`  [${tag}] ${c.id} -> ${c.detail}${c.passed ? '' : ` (${c.label})`}`);
        }
        console.log(`[security:probe] Summary: ${checks.length - failed}/${checks.length} passed, ${failed} failed`);
        if (failed > 0 || timedOut) {
            process.exitCode = 1;
        }
    } catch (err) {
        console.error(`[security:probe] ERROR: ${err.message}`);
        process.exitCode = 1;
    } finally {
        clearTimeout(timeoutHandle);
        if (server) {
            await new Promise((resolve) => {
                server.close(() => resolve());
                if (typeof server.closeAllConnections === 'function') {
                    server.closeAllConnections();
                }
            });
        }
        if (closePool) {
            await closePool().catch((err) => {
                console.warn(`[security:probe] closePool warning: ${err?.message || err}`);
            });
        }
    }
}

main();
