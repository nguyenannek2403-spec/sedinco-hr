/**
 * Phase 1A Security Controls Unit Tests (Zero-DB standalone)
 * Verifies:
 *  - P1A-REV-01: revoked_tokens DDL in initDatabase(), ensureProductionSchemaUpToDate(), and REQUIRED_TABLES
 *  - P1A-REV-02: revokeAuthToken stores full 64-char SHA-256 hash + JWT exp and cleans only expires_at < NOW()
 *  - P1A-REV-03: isTokenRevoked checks revoked_tokens >24h & fails closed with 503 AUTH_VERIFICATION_UNAVAILABLE
 *  - P1A-RBAC-01: getAccountantPermissions fails closed (503) on DB error across requirePermission, getSlip & services
 *  - P1A-SLIP-01: payrollController.getSlip enforces case-insensitive trim ownership check (nv01 vs NV01)
 *  - P1A-QR-01: POST /api/attendance/qr-session gated by requirePermission('attendance_edit')
 *  - P1A-CI-01: checkInMultiFactor rejects action_type OUT with 400 INVALID_ACTION_TYPE while /check-out still works
 *  - P1A-SCOPE-01: employeeService & controller strip 12 compensation/bank fields for accountant without payroll_view_all
 *  - P1A-BANK-01: updateBankCard logs before/after diff and ip_address without altering DEC-12 self-edit policy
 */
process.env.NODE_ENV = 'test';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const repoRoot = path.resolve(__dirname, '../..');
const backendRoot = path.join(repoRoot, 'sedinco_backend');
const express = require(path.join(backendRoot, 'node_modules/express'));

const dbPath = path.join(backendRoot, 'src/config/db.js');
const authMiddlewarePath = path.join(backendRoot, 'src/middlewares/authMiddleware.js');
const payrollControllerPath = path.join(backendRoot, 'src/controllers/payrollController.js');
const payrollServicePath = path.join(backendRoot, 'src/services/payrollService.js');
const attendanceRoutesPath = path.join(backendRoot, 'src/routes/attendanceRoutes.js');
const attendanceControllerPath = path.join(backendRoot, 'src/controllers/attendanceController.js');
const attendanceServicePath = path.join(backendRoot, 'src/services/attendanceService.js');
const employeeControllerPath = path.join(backendRoot, 'src/controllers/employeeController.js');
const employeeServicePath = path.join(backendRoot, 'src/services/employeeService.js');
const authControllerPath = path.join(backendRoot, 'src/controllers/authController.js');
const authServicePath = path.join(backendRoot, 'src/services/authService.js');
const notificationServicePath = path.join(backendRoot, 'src/services/notificationService.js');
const permissionServicePath = path.join(backendRoot, 'src/services/permissionService.js');
const initDbPath = path.join(backendRoot, 'src/database/initDb.js');
const serverPath = path.join(backendRoot, 'src/server.js');
const errorHandlerPath = path.join(backendRoot, 'src/middlewares/errorHandler.js');

const SENSITIVE_FIELDS = [
    'luong_cb',
    'phu_cap_an_trua',
    'phu_cap_xang_xe',
    'phu_cap_nha_o',
    'thuong_htcv',
    'phu_cap_trach_nhiem',
    'phu_cap_tiep_khach',
    'custom_allowances',
    'bank_code',
    'bank_name',
    'bank_account_number',
    'bank_account_name'
];

const MANAGED_PATHS = [
    dbPath,
    authMiddlewarePath,
    payrollControllerPath,
    payrollServicePath,
    attendanceRoutesPath,
    attendanceControllerPath,
    attendanceServicePath,
    employeeControllerPath,
    employeeServicePath,
    authControllerPath,
    authServicePath,
    notificationServicePath,
    permissionServicePath,
    initDbPath
];

function createMockRes() {
    return {
        statusCode: 200,
        headers: {},
        body: null,
        locals: {},
        headersSent: false,
        setHeader(k, v) {
            this.headers[String(k).toLowerCase()] = v;
        },
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            this.headersSent = true;
            return this;
        }
    };
}

async function withMockedDb(mockQueryFn, fn) {
    const saved = new Map();
    for (const p of MANAGED_PATHS) {
        saved.set(p, require.cache[p]);
        delete require.cache[p];
    }
    require.cache[dbPath] = {
        id: dbPath,
        filename: dbPath,
        loaded: true,
        exports: {
            query: mockQueryFn,
            pool: {
                promise() {
                    return {
                        async query(sql, params) {
                            return [await mockQueryFn(sql, params)];
                        }
                    };
                },
                async query(sql, params) {
                    return [await mockQueryFn(sql, params)];
                }
            },
            withTransaction: async (cb) => cb({ query: mockQueryFn }),
            closePool: async () => {}
        }
    };
    try {
        return await fn();
    } finally {
        for (const p of MANAGED_PATHS) {
            if (saved.get(p)) {
                require.cache[p] = saved.get(p);
            } else {
                delete require.cache[p];
            }
        }
    }
}

function makeJwtWithExp(payload, expSeconds) {
    const secret = 'sedinco-secret-key-test-environment-min-32-chars!';
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ ...payload, exp: expSeconds })).toString('base64url');
    const signature = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
    return `${header}.${body}.${signature}`;
}

function httpPostJson(server, urlPath, { token = null, body = {} } = {}) {
    return new Promise((resolve, reject) => {
        const addr = server.address();
        const payload = JSON.stringify(body);
        const headers = {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload)
        };
        if (token) headers.Authorization = `Bearer ${token}`;
        const req = http.request(
            { hostname: '127.0.0.1', port: addr.port, path: urlPath, method: 'POST', headers },
            (res) => {
                let raw = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => { raw += chunk; });
                res.on('end', () => {
                    let parsed = null;
                    try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = raw; }
                    resolve({ status: res.statusCode, headers: res.headers, body: parsed });
                });
            }
        );
        req.on('error', reject);
        req.write(payload);
        req.end();
    });
}

const results = [];
async function runCase(id, name, fn) {
    try {
        await fn();
        results.push({ id, name, status: 'PASS' });
    } catch (err) {
        results.push({ id, name, status: 'FAIL', error: err.message });
    }
}

(async () => {
    // 1. revoked_tokens DDL + REQUIRED_TABLES + ensureProductionSchemaUpToDate
    await runCase('P1A-REV-01', 'revoked_tokens DDL exists in initDatabase, ensureProductionSchemaUpToDate, and REQUIRED_TABLES', async () => {
        const serverSrc = fs.readFileSync(serverPath, 'utf8');
        const initDbSrc = fs.readFileSync(initDbPath, 'utf8');

        assert.match(serverSrc, /'revoked_tokens'/, 'server.js REQUIRED_TABLES must include revoked_tokens');
        assert.match(initDbSrc, /CREATE TABLE IF NOT EXISTS revoked_tokens[\s\S]*?token_hash\s+CHAR\(64\)\s+PRIMARY KEY/i, 'initDb.js must create revoked_tokens with CHAR(64) PK');
        assert.match(initDbSrc, /idx_revoked_expires/i, 'initDb.js must define idx_revoked_expires index');

        const executedSql = [];
        await withMockedDb(async (sql, params) => {
            executedSql.push({ sql: String(sql), params });
            if (/SELECT DATABASE\(\)/i.test(sql)) return [{ db_name: 'sedinco_hr_test' }];
            if (/INFORMATION_SCHEMA\.TABLES/i.test(sql)) return [{ TABLE_NAME: 'employees' }, { TABLE_NAME: 'user_device_logs' }, { TABLE_NAME: 'user_device_sessions' }];
            if (/INFORMATION_SCHEMA\.COLUMNS/i.test(sql)) return [];
            if (/INFORMATION_SCHEMA\.STATISTICS/i.test(sql)) return [];
            return [];
        }, async () => {
            const { ensureProductionSchemaUpToDate } = require(initDbPath);
            await ensureProductionSchemaUpToDate();
        });

        const createRevoked = executedSql.find((q) => /CREATE TABLE IF NOT EXISTS revoked_tokens/i.test(q.sql));
        assert(createRevoked, 'ensureProductionSchemaUpToDate must create revoked_tokens when missing');
    });

    // 2. revokeAuthToken writes full 64-char SHA-256 + JWT exp, cleans only expires_at < NOW()
    await runCase('P1A-REV-02', 'revokeAuthToken inserts full 64-char SHA-256 hash into revoked_tokens with JWT exp and cleans only expired rows', async () => {
        const queries = [];
        await withMockedDb(async (sql, params) => {
            queries.push({ sql: String(sql), params });
            return { affectedRows: 1 };
        }, async () => {
            const { revokeAuthToken, generateToken } = require(authMiddlewarePath);
            const futureToken = generateToken({ ma_nv: 'NV01', role: 'worker' }, 30 * 86400);
            const expectedHash = crypto.createHash('sha256').update(futureToken).digest('hex');
            assert.strictEqual(expectedHash.length, 64);

            await revokeAuthToken(futureToken, 'NV01');

            assert.strictEqual(
                queries.some((q) => /idempotency_keys/i.test(q.sql)),
                false,
                'revokeAuthToken must NOT write to idempotency_keys'
            );
            const insertQ = queries.find((q) => /INSERT INTO revoked_tokens/i.test(q.sql));
            assert(insertQ, 'revokeAuthToken must INSERT INTO revoked_tokens');
            assert.strictEqual(insertQ.params[0], expectedHash, 'token_hash must be full 64-char SHA-256 hex');
            assert.strictEqual(insertQ.params[1], 'NV01');
            assert(insertQ.params[2] instanceof Date, 'expires_at should be derived from JWT exp');
            assert(insertQ.params[2].getTime() > Date.now() + 25 * 86400 * 1000, 'expires_at must survive >24h until JWT exp');

            const deleteQ = queries.find((q) => /DELETE FROM revoked_tokens/i.test(q.sql));
            assert(deleteQ, 'revokeAuthToken should clean expired rows in revoked_tokens');
            assert.match(deleteQ.sql, /expires_at\s*<\s*NOW\(\)/i, 'Cleanup must only delete WHERE expires_at < NOW()');
            assert.strictEqual(/24\s*HOUR/i.test(deleteQ.sql), false, 'Cleanup must NOT purge on 24-hour age');

            // Already-expired JWT should still extract payload exp via base64url decode
            queries.length = 0;
            const pastExp = Math.floor(Date.now() / 1000) - 3600;
            const expiredToken = makeJwtWithExp({ ma_nv: 'NV01', role: 'worker' }, pastExp);
            await revokeAuthToken(expiredToken, 'NV01');
            const expiredInsert = queries.find((q) => /INSERT INTO revoked_tokens/i.test(q.sql));
            assert(expiredInsert, 'Expired JWT must still insert into revoked_tokens');
            assert(expiredInsert.params[2] instanceof Date, 'Expired JWT exp must be decoded via base64url');
            assert(Math.abs(expiredInsert.params[2].getTime() - pastExp * 1000) < 2000);

            // Token with no exp falls back to NOW() + INTERVAL 365 DAY
            queries.length = 0;
            await revokeAuthToken('opaque.noexp.token', 'NV01');
            const fallbackInsert = queries.find((q) => /INSERT INTO revoked_tokens/i.test(q.sql));
            assert(fallbackInsert, 'Token without exp must still insert into revoked_tokens');
            assert.match(fallbackInsert.sql, /INTERVAL\s+365\s+DAY/i, 'Missing exp must fallback to NOW() + INTERVAL 365 DAY');

            // Malformed huge exp (> year 2100) falls back safely to NOW() + INTERVAL 365 DAY
            queries.length = 0;
            const hugeExpToken = makeJwtWithExp({ ma_nv: 'NV01', role: 'worker' }, 1e15);
            await revokeAuthToken(hugeExpToken, 'NV01');
            const hugeInsert = queries.find((q) => /INSERT INTO revoked_tokens/i.test(q.sql));
            assert(hugeInsert, 'Token with huge exp must still insert into revoked_tokens');
            assert.match(hugeInsert.sql, /INTERVAL\s+365\s+DAY/i, 'Huge exp (> year 2100) must fallback to NOW() + INTERVAL 365 DAY');
        });
    });

    // 3. isTokenRevoked checks revoked_tokens >24h & fails closed 503 on DB error
    await runCase('P1A-REV-03', 'isTokenRevoked reads revoked_tokens after restart and fails closed with 503 on DB error', async () => {
        const queries = [];
        const testToken = 'header.payload.signature_persisted_24h';
        const expectedHash = crypto.createHash('sha256').update(testToken).digest('hex');

        // Fresh module load simulates process restart (empty memory cache)
        await withMockedDb(async (sql, params) => {
            queries.push({ sql: String(sql), params });
            if (/FROM revoked_tokens/i.test(sql) && params[0] === expectedHash) {
                return [{ token_hash: expectedHash }];
            }
            return [];
        }, async () => {
            const { isTokenRevoked } = require(authMiddlewarePath);
            const revoked = await isTokenRevoked(testToken);
            assert.strictEqual(revoked, true, 'Must detect revocation persisted in revoked_tokens');
            const selectQ = queries.find((q) => /FROM revoked_tokens/i.test(q.sql));
            assert(selectQ, 'Must query revoked_tokens table');
            assert.match(selectQ.sql, /expires_at\s*>\s*NOW\(\)/i, 'Must check expires_at > NOW()');
            assert.strictEqual(selectQ.params[0], expectedHash);
        });

        // DB error path must fail closed with 503 AUTH_VERIFICATION_UNAVAILABLE
        await withMockedDb(async () => {
            throw new Error('DB connection lost');
        }, async () => {
            const { isTokenRevoked, authenticateToken, generateToken } = require(authMiddlewarePath);
            const freshToken = generateToken({ ma_nv: 'NV01', role: 'worker', token_version: 1 }, 3600);

            await assert.rejects(
                () => isTokenRevoked(freshToken),
                (err) => err.statusCode === 503 && err.code === 'AUTH_VERIFICATION_UNAVAILABLE',
                'isTokenRevoked must throw 503 AUTH_VERIFICATION_UNAVAILABLE on DB error'
            );

            let corsCalled = false;
            let nextCalled = false;
            const req = {
                headers: { authorization: `Bearer ${freshToken}` },
                app: { setCorsHeadersIfAllowed: () => { corsCalled = true; } }
            };
            const res = createMockRes();
            await authenticateToken(req, res, () => { nextCalled = true; });
            assert.strictEqual(nextCalled, false, 'authenticateToken must NOT call next() on DB failure');
            assert.strictEqual(res.statusCode, 503);
            assert.strictEqual(res.body.code, 'AUTH_VERIFICATION_UNAVAILABLE');
            assert.strictEqual(corsCalled, true, '503 response must include CORS headers when allowed');
        });
    });

    // 4. getAccountantPermissions fails closed (503) across middleware, controller & services
    await runCase('P1A-RBAC-01', 'getAccountantPermissions fails closed with 503 on DB error instead of permissive defaults', async () => {
        await withMockedDb(async (sql) => {
            if (/accountant_permissions/i.test(sql)) {
                throw new Error('ER_CONN_LOST');
            }
            if (/FROM employees/i.test(sql)) {
                return [{ ma_nv: 'KT01', role: 'accountant', status: 'active', is_locked: 0 }];
            }
            if (/FROM company_settings/i.test(sql)) {
                return [{ latitude: 10.7, longitude: 106.7, radius_meters: 100 }];
            }
            return [];
        }, async () => {
            const { getAccountantPermissions, requirePermission } = require(authMiddlewarePath);
            await assert.rejects(
                () => getAccountantPermissions(true),
                (err) => err.statusCode === 503 && err.code === 'AUTH_VERIFICATION_UNAVAILABLE',
                'getAccountantPermissions must throw 503 AUTH_VERIFICATION_UNAVAILABLE on DB error'
            );

            // requirePermission propagates 503 via next(err)
            let forwardedErr = null;
            let nextCalls = 0;
            const res = createMockRes();
            await requirePermission('employee_view')(
                { user: { ma_nv: 'KT01', role: 'accountant' }, app: {} },
                res,
                (err) => { nextCalls += 1; forwardedErr = err; }
            );
            assert.strictEqual(nextCalls, 1);
            assert(forwardedErr && forwardedErr.statusCode === 503 && forwardedErr.code === 'AUTH_VERIFICATION_UNAVAILABLE');

            // payrollController.getSlip propagates 503 via next(err)
            const payrollController = require(payrollControllerPath);
            let slipErr = null;
            await payrollController.getSlip(
                { user: { ma_nv: 'KT01', role: 'accountant' }, query: { ma_nv: 'NV01', month: 1, year: 2026 } },
                createMockRes(),
                (err) => { slipErr = err; }
            );
            assert(slipErr && slipErr.statusCode === 503 && slipErr.code === 'AUTH_VERIFICATION_UNAVAILABLE');

            // attendanceService checkInMultiFactor & precheck propagate 503 instead of masking as 403
            const attendanceService = require(attendanceServicePath);
            await assert.rejects(
                () => attendanceService.precheckAttendanceBranch({
                    lat: 10.7, lng: 106.7, current_user: { ma_nv: 'KT01', role: 'accountant' }
                }),
                (err) => err.statusCode === 503 && err.code === 'AUTH_VERIFICATION_UNAVAILABLE'
            );
            await assert.rejects(
                () => attendanceService.checkInMultiFactor({
                    lat: 10.7, lng: 106.7, current_user: { ma_nv: 'KT01', role: 'accountant' }
                }),
                (err) => err.statusCode === 503 && err.code === 'AUTH_VERIFICATION_UNAVAILABLE'
            );

            // employeeService propagates 503 when scoping accountant read
            const employeeService = require(employeeServicePath);
            await assert.rejects(
                () => employeeService.getAllEmployees({}, { ma_nv: 'KT01', role: 'accountant' }),
                (err) => err.statusCode === 503 && err.code === 'AUTH_VERIFICATION_UNAVAILABLE'
            );

            // Settlement helpers skip safely instead of assuming accountant_manual_checkin=false
            const syncRes = await attendanceService.syncAccountantAutoAttendance({ todayOverride: '2026-12-24' });
            assert.strictEqual(syncRes.inserted_count, 0);
            assert.strictEqual(syncRes.skipped_reason, 'PERMISSIONS_UNAVAILABLE');

            const settleRes = await attendanceService.settlePastUnpaidLeaveDays({ targetDateStr: '2026-12-23', todayOverride: '2026-12-24' });
            assert.strictEqual(settleRes.settled_count, 0);
            assert.strictEqual(settleRes.skipped_reason, 'PERMISSIONS_UNAVAILABLE');
        });
    });

    // 5. payrollController.getSlip case-insensitive & trimmed ownership
    await runCase('P1A-SLIP-01', 'payrollController.getSlip normalizes ma_nv with trim().toLowerCase() for self vs other access', async () => {
        await withMockedDb(async () => [], async () => {
            const payrollService = require(payrollServicePath);
            const calls = [];
            payrollService.getMyPayroll = async (ma_nv, m, y) => {
                calls.push({ fn: 'getMyPayroll', ma_nv, m, y });
                return { owner: ma_nv };
            };
            payrollService.getEmployeePayrollDetail = async (ma_nv, m, y) => {
                calls.push({ fn: 'getEmployeePayrollDetail', ma_nv, m, y });
                return { other: ma_nv };
            };
            const payrollController = require(payrollControllerPath);

            // NV01 requesting nv01 (with whitespace) -> self access
            const resSelf = createMockRes();
            await payrollController.getSlip(
                { user: { ma_nv: 'NV01', role: 'worker' }, query: { ma_nv: ' nv01 ', month: 5, year: 2026 } },
                resSelf,
                (err) => { throw err; }
            );
            assert.strictEqual(resSelf.statusCode, 200);
            assert.deepStrictEqual(resSelf.body.data, { owner: 'NV01' });

            // nv01 requesting NV01 -> self access
            const resSelfRev = createMockRes();
            await payrollController.getSlip(
                { user: { ma_nv: 'nv01', role: 'worker' }, query: { ma_nv: 'NV01', month: 5, year: 2026 } },
                resSelfRev,
                (err) => { throw err; }
            );
            assert.strictEqual(resSelfRev.statusCode, 200);
            assert.deepStrictEqual(resSelfRev.body.data, { owner: 'nv01' });

            // NV01 requesting nv02 -> 403 FORBIDDEN
            const resOther = createMockRes();
            await payrollController.getSlip(
                { user: { ma_nv: 'NV01', role: 'worker' }, query: { ma_nv: 'nv02', month: 5, year: 2026 } },
                resOther,
                (err) => { throw err; }
            );
            assert.strictEqual(resOther.statusCode, 403);
            assert.strictEqual(resOther.body.code, 'FORBIDDEN');
            assert.strictEqual(calls.filter((c) => c.fn === 'getEmployeePayrollDetail').length, 0);
        });
    });

    // 6. POST /api/attendance/qr-session gated by requirePermission('attendance_edit')
    await runCase('P1A-QR-01', 'POST /api/attendance/qr-session requires attendance_edit permission', async () => {
        const routesSrc = fs.readFileSync(attendanceRoutesPath, 'utf8');
        assert.match(
            routesSrc,
            /router\.post\('\/qr-session'[\s\S]*?requirePermission\('attendance_edit'\)/,
            'qr-session route must use requirePermission("attendance_edit")'
        );

        let allowAttendanceEdit = false;
        await withMockedDb(async (sql, params) => {
            if (/FROM revoked_tokens/i.test(sql)) return [];
            if (/FROM employees/i.test(sql)) {
                const role = params[0] === 'KT01' ? 'accountant' : 'worker';
                return [{ ma_nv: params[0], role, status: 'active', is_locked: 0, token_version: 1 }];
            }
            if (/FROM admins/i.test(sql)) {
                return [{ id: 1, username: 'admin', token_version: 1 }];
            }
            if (/accountant_permissions/i.test(sql)) {
                return [{ permission_key: 'attendance_edit', is_enabled: allowAttendanceEdit ? 1 : 0 }];
            }
            return [];
        }, async () => {
            const { generateToken, invalidatePermissionCache } = require(authMiddlewarePath);
            const attendanceService = require(attendanceServicePath);
            attendanceService.generateDynamicBranchQr = async () => ({ qr_token: 'mock-qr' });
            const attendanceRoutes = require(attendanceRoutesPath);
            const { errorHandler } = require(errorHandlerPath);

            const miniApp = express();
            miniApp.use(express.json());
            miniApp.use('/api/attendance', attendanceRoutes);
            miniApp.use(errorHandler);
            const server = http.createServer(miniApp);
            await new Promise((r) => server.listen(0, '127.0.0.1', r));
            try {
                const ktToken = generateToken({ ma_nv: 'KT01', role: 'accountant', token_version: 1 }, 3600);
                const wToken = generateToken({ ma_nv: 'NV01', role: 'worker', token_version: 1 }, 3600);
                const admToken = generateToken({ id: 1, username: 'admin', role: 'admin', token_version: 1 }, 3600);

                // Accountant WITHOUT attendance_edit -> 403
                allowAttendanceEdit = false;
                invalidatePermissionCache();
                const rKtDeny = await httpPostJson(server, '/api/attendance/qr-session', { token: ktToken, body: { branch_id: 1 } });
                assert.strictEqual(rKtDeny.status, 403, `Expected 403 for accountant without attendance_edit, got ${rKtDeny.status}`);

                // Accountant WITH attendance_edit -> 200
                allowAttendanceEdit = true;
                invalidatePermissionCache();
                const rKtOk = await httpPostJson(server, '/api/attendance/qr-session', { token: ktToken, body: { branch_id: 1 } });
                assert.strictEqual(rKtOk.status, 200, `Expected 200 for accountant with attendance_edit, got ${rKtOk.status}`);

                // Worker -> 403
                const rWorker = await httpPostJson(server, '/api/attendance/qr-session', { token: wToken, body: { branch_id: 1 } });
                assert.strictEqual(rWorker.status, 403);

                // Admin -> 200
                const rAdm = await httpPostJson(server, '/api/attendance/qr-session', { token: admToken, body: { branch_id: 1 } });
                assert.strictEqual(rAdm.status, 200);
            } finally {
                await new Promise((r) => server.close(r));
            }
        });
    });

    // 7. checkInMultiFactor rejects action_type OUT while /check-out passes allowCheckout: true
    await runCase('P1A-CI-01', 'checkInMultiFactor rejects action_type OUT with 400 INVALID_ACTION_TYPE while checkOutMultiFactor stays enabled', async () => {
        await withMockedDb(async () => [], async () => {
            const attendanceService = require(attendanceServicePath);
            const attendanceController = require(attendanceControllerPath);

            // Direct service call with OUT (without allowCheckout) -> 400 INVALID_ACTION_TYPE
            for (const badAction of ['OUT', 'out', 'CHECK_OUT']) {
                await assert.rejects(
                    () => attendanceService.checkInMultiFactor({
                        lat: 10.7,
                        lng: 106.7,
                        action_type: badAction,
                        current_user: { ma_nv: 'NV01', role: 'worker' }
                    }),
                    (err) => err.statusCode === 400 && err.code === 'INVALID_ACTION_TYPE',
                    `action_type=${badAction} must be rejected with 400 INVALID_ACTION_TYPE`
                );
            }

            // Controller checkInMultiFactor with action_type / check_type = OUT -> next(400 INVALID_ACTION_TYPE)
            let ciErr = null;
            await attendanceController.checkInMultiFactor(
                { body: { lat: 10.7, lng: 106.7, action_type: 'OUT' }, headers: {}, user: { ma_nv: 'NV01', role: 'worker' } },
                createMockRes(),
                (err) => { ciErr = err; }
            );
            assert(ciErr && ciErr.statusCode === 400 && ciErr.code === 'INVALID_ACTION_TYPE');

            let ctErr = null;
            await attendanceController.checkInMultiFactor(
                { body: { lat: 10.7, lng: 106.7, check_type: 'OUT' }, headers: {}, user: { ma_nv: 'NV01', role: 'worker' } },
                createMockRes(),
                (err) => { ctErr = err; }
            );
            assert(ctErr && ctErr.statusCode === 400 && ctErr.code === 'INVALID_ACTION_TYPE');

            // Controller checkOutMultiFactor passes allowCheckout: true and action_type: 'OUT'
            let capturedArgs = null;
            attendanceService.checkInMultiFactor = async (args) => {
                capturedArgs = args;
                return { success: true };
            };
            const outRes = createMockRes();
            await attendanceController.checkOutMultiFactor(
                { body: { lat: 10.7, lng: 106.7 }, headers: {}, user: { ma_nv: 'NV01', role: 'worker' } },
                outRes,
                (err) => { throw err; }
            );
            assert.strictEqual(outRes.statusCode, 200);
            assert.strictEqual(capturedArgs.action_type, 'OUT');
            assert.strictEqual(capturedArgs.allowCheckout, true);
        });
    });

    // 8. Salary & bank field scoping for accountant lacking payroll_view_all
    await runCase('P1A-SCOPE-01', 'employeeService & controller strip compensation and bank fields for accountant without payroll_view_all', async () => {
        let payrollViewAll = false;
        const sampleEmp = {
            ma_nv: 'NV01',
            ho_ten: 'Nguyen Van A',
            role: 'worker',
            chuc_danh: 'Ky su',
            luong_cb: 12000000,
            phu_cap_an_trua: 730000,
            phu_cap_xang_xe: 500000,
            phu_cap_nha_o: 1000000,
            thuong_htcv: 1500000,
            phu_cap_trach_nhiem: 400000,
            phu_cap_tiep_khach: 300000,
            custom_allowances: JSON.stringify([{ id: 'c1', name: 'PC Cong trinh', amount: 600000 }]),
            bank_code: 'VCB',
            bank_name: 'Vietcombank',
            bank_account_number: '001100223344',
            bank_account_name: 'NGUYEN VAN A'
        };

        await withMockedDb(async (sql) => {
            if (/accountant_permissions/i.test(sql)) {
                return [{ permission_key: 'payroll_view_all', is_enabled: payrollViewAll ? 1 : 0 }];
            }
            if (/FROM company_settings/i.test(sql)) return [{ monthly_paid_leave_limit: 1 }];
            if (/FROM requests/i.test(sql)) return [];
            if (/FROM employees/i.test(sql)) return [sampleEmp];
            return [];
        }, async () => {
            const { invalidatePermissionCache } = require(authMiddlewarePath);
            const employeeController = require(employeeControllerPath);

            // Accountant WITHOUT payroll_view_all -> all 12 fields stripped on list and detail
            payrollViewAll = false;
            invalidatePermissionCache();

            const ktListRes = createMockRes();
            await employeeController.getEmployees(
                { query: {}, user: { ma_nv: 'KT01', role: 'accountant' } },
                ktListRes,
                (err) => { throw err; }
            );
            assert.strictEqual(ktListRes.statusCode, 200);
            assert.strictEqual(ktListRes.body.data[0].ho_ten, 'Nguyen Van A');
            for (const field of SENSITIVE_FIELDS) {
                assert.strictEqual(field in ktListRes.body.data[0], false, `List response must strip ${field} for accountant without payroll_view_all`);
            }

            const ktDetailRes = createMockRes();
            await employeeController.getEmployeeById(
                { params: { id: 'NV01' }, user: { ma_nv: 'KT01', role: 'accountant' } },
                ktDetailRes,
                (err) => { throw err; }
            );
            assert.strictEqual(ktDetailRes.statusCode, 200);
            for (const field of SENSITIVE_FIELDS) {
                assert.strictEqual(field in ktDetailRes.body.data, false, `Detail response must strip ${field} for accountant without payroll_view_all`);
            }

            // Accountant WITH payroll_view_all -> all 12 fields retained
            payrollViewAll = true;
            invalidatePermissionCache();
            const ktAuthRes = createMockRes();
            await employeeController.getEmployeeById(
                { params: { id: 'NV01' }, user: { ma_nv: 'KT01', role: 'accountant' } },
                ktAuthRes,
                (err) => { throw err; }
            );
            assert.strictEqual(ktAuthRes.body.data.luong_cb, 12000000);
            assert.strictEqual(ktAuthRes.body.data.bank_account_number, '001100223344');
            assert.strictEqual(ktAuthRes.body.data.custom_allowances.length, 1);

            // Admin -> all 12 fields retained
            const admRes = createMockRes();
            await employeeController.getEmployeeById(
                { params: { id: 'NV01' }, user: { id: 1, username: 'admin', role: 'admin' } },
                admRes,
                (err) => { throw err; }
            );
            assert.strictEqual(admRes.body.data.luong_cb, 12000000);
            assert.strictEqual(admRes.body.data.bank_code, 'VCB');
            assert.strictEqual(admRes.body.data.phu_cap_an_trua, 730000);
        });
    });

    // 9. updateBankCard records before/after audit diff and ip_address (DEC-12 policy unchanged)
    await runCase('P1A-BANK-01', 'updateBankCard logs before/after diff and ip_address without changing self-edit policy', async () => {
        const auditRows = [];
        await withMockedDb(async (sql, params) => {
            if (/SELECT bank_code/i.test(sql)) {
                return [{
                    bank_code: 'MB',
                    bank_name: 'MB Bank',
                    bank_account_number: '111122223333',
                    bank_account_name: 'NGUYEN VAN A'
                }];
            }
            if (/UPDATE employees/i.test(sql)) {
                return { affectedRows: 1 };
            }
            if (/INSERT INTO audit_logs/i.test(sql)) {
                auditRows.push(params);
                return { affectedRows: 1 };
            }
            return [];
        }, async () => {
            const authController = require(authControllerPath);
            const res = createMockRes();
            await authController.updateBankCard(
                {
                    user: { ma_nv: 'NV01', role: 'worker' },
                    clientIp: '203.0.113.10',
                    body: {
                        bank_code: 'VCB',
                        bank_name: 'Vietcombank',
                        bank_account_number: '999988887777',
                        bank_account_name: 'NGUYEN VAN A'
                    }
                },
                res,
                (err) => { throw err; }
            );
            assert.strictEqual(res.statusCode, 200);
            assert.strictEqual(auditRows.length, 1);
            const details = JSON.parse(auditRows[0][4]);
            assert.strictEqual(details.before.bank_code, 'MB');
            assert.strictEqual(details.before.bank_account_number, '111122223333');
            assert.strictEqual(details.after.bank_code, 'VCB');
            assert.strictEqual(details.after.bank_account_number, '999988887777');
            assert.strictEqual(auditRows[0][5], '203.0.113.10');
        });
    });

    // 10. notificationService skips DELETE pruning when getAccountantPermissions fails transiently
    await runCase('P1A-NOTIF-01', 'pruneRevokedRoleAlertsForUser and syncSystemAlertsForUser do not DELETE alerts on permissions DB error', async () => {
        const executed = [];
        await withMockedDb(async (sql) => {
            executed.push(String(sql));
            if (/accountant_permissions/i.test(sql)) {
                throw new Error('ER_CONN_RESET');
            }
            return [];
        }, async () => {
            const notificationService = require(notificationServicePath);
            const user = { ma_nv: 'KT01', role: 'accountant' };

            const pruned = await notificationService.pruneRevokedRoleAlertsForUser(user);
            assert.strictEqual(pruned, 0);
            assert.strictEqual(
                executed.some((s) => /DELETE\s+FROM\s+user_notifications/i.test(s)),
                false,
                'pruneRevokedRoleAlertsForUser must NOT DELETE notifications on DB error'
            );

            executed.length = 0;
            const syncRes = await notificationService.syncSystemAlertsForUser(user);
            assert.strictEqual(syncRes.synced, 0);
            assert.strictEqual(syncRes.skipped_reason, 'PERMISSIONS_UNAVAILABLE');
            assert.strictEqual(
                executed.some((s) => /DELETE\s+FROM\s+user_notifications/i.test(s)),
                false,
                'syncSystemAlertsForUser must NOT DELETE notifications on DB error'
            );
        });
    });

    // 11. permissionService.getAlertsSummary propagates 503 AUTH_VERIFICATION_UNAVAILABLE on DB error
    await runCase('P1A-ALERT-01', 'permissionService.getAlertsSummary propagates 503 when getAccountantPermissions fails', async () => {
        await withMockedDb(async (sql) => {
            if (/accountant_permissions/i.test(sql)) {
                throw new Error('ER_CONN_RESET');
            }
            return [];
        }, async () => {
            const permissionService = require(permissionServicePath);
            await assert.rejects(
                () => permissionService.getAlertsSummary({ ma_nv: 'KT01', role: 'accountant' }),
                (err) => err.statusCode === 503 && err.code === 'AUTH_VERIFICATION_UNAVAILABLE',
                'getAlertsSummary must propagate 503 AUTH_VERIFICATION_UNAVAILABLE instead of returning 200 empty summary'
            );
        });
    });

    // 12. authService.logout fails 503 & does not populate memory cache when revoked_tokens INSERT fails
    await runCase('P1A-LOGOUT-01', 'authService.logout propagates 503 and skips memory cache when revoked_tokens INSERT fails', async () => {
        let failRevokeInsert = true;
        await withMockedDb(async (sql) => {
            if (/INSERT INTO revoked_tokens/i.test(sql) && failRevokeInsert) {
                throw new Error('ER_TABLE_LOCK_TIMEOUT');
            }
            if (/FROM revoked_tokens/i.test(sql)) {
                return [];
            }
            return { affectedRows: 1 };
        }, async () => {
            const { generateToken, isTokenRevoked } = require(authMiddlewarePath);
            const authService = require(authServicePath);
            const tok = generateToken({ ma_nv: 'NV01', role: 'worker', token_version: 1 }, 3600);

            await assert.rejects(
                () => authService.logout({ ma_nv: 'NV01', role: 'worker' }, { token: tok }),
                (err) => err.statusCode === 503 && err.code === 'AUTH_VERIFICATION_UNAVAILABLE',
                'authService.logout must fail with 503 when durable revocation INSERT fails'
            );

            // Anonymous logout path must also propagate 503 on DB error
            await assert.rejects(
                () => authService.logout(null, { token: tok }),
                (err) => err.statusCode === 503 && err.code === 'AUTH_VERIFICATION_UNAVAILABLE',
                'anonymous authService.logout must fail with 503 when durable revocation INSERT fails'
            );

            // DB recovers returning no row -> token must NOT have been cached in memory
            failRevokeInsert = false;
            const cachedAfterFailure = await isTokenRevoked(tok);
            assert.strictEqual(cachedAfterFailure, false, 'Memory revocation cache must NOT be populated when DB INSERT failed');
        });
    });

    console.table(results);
    const failed = results.filter((r) => r.status === 'FAIL');
    if (failed.length > 0) {
        for (const f of failed) {
            console.error(`❌ [${f.id}] ${f.name}: ${f.error}`);
        }
        process.exit(1);
    }
})();
