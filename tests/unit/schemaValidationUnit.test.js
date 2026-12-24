/**
 * Task 6: Centralized Request Schema Validation & OpenAPI 3.1 Contract Unit Tests
 * Zero-DB standalone test suite.
 */
process.env.NODE_ENV = 'test';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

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

function createMockReq({ body = {}, query = {}, params = {}, headers = {}, id = 'req-test-1234', originalUrl = '/api/test', method = 'POST', setCorsSpy = null } = {}) {
    return {
        body,
        query,
        params,
        headers,
        id,
        originalUrl,
        method,
        ip: '127.0.0.1',
        app: setCorsSpy ? { setCorsHeadersIfAllowed: setCorsSpy } : {}
    };
}

function createMockRes() {
    const res = {
        statusCode: 200,
        body: null,
        headers: {},
        locals: {},
        setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; }
    };
    return res;
}

function runMiddleware(middleware, reqOpts = {}) {
    return new Promise((resolve) => {
        const req = createMockReq(reqOpts);
        const res = createMockRes();
        let nextCalled = false;
        middleware(req, res, (err) => {
            nextCalled = true;
            resolve({ nextCalled, err: err || null, req, res });
        });
        if (!nextCalled && res.body !== null) {
            resolve({ nextCalled, err: null, req, res });
        }
    });
}

function httpRequest(server, method, urlPath, { body = null, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const addr = server.address();
        const payload = body !== null ? JSON.stringify(body) : null;
        const reqHeaders = { ...headers };
        if (payload !== null && !reqHeaders['Content-Type']) {
            reqHeaders['Content-Type'] = 'application/json';
            reqHeaders['Content-Length'] = Buffer.byteLength(payload);
        }
        const req = http.request(
            { hostname: '127.0.0.1', port: addr.port, path: urlPath, method, headers: reqHeaders },
            (res) => {
                let raw = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => { raw += chunk; });
                res.on('end', () => {
                    let parsed = raw;
                    try { parsed = raw ? JSON.parse(raw) : null; } catch { /* leave string */ }
                    resolve({ status: res.statusCode, headers: res.headers, body: parsed });
                });
            }
        );
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
    });
}

function assertValidationError(outcome, expectedField = null) {
    assert.strictEqual(outcome.nextCalled, false, 'Expected middleware to reject instead of calling next()');
    assert.strictEqual(outcome.res.statusCode, 400, `Expected HTTP 400, got ${outcome.res.statusCode}: ${JSON.stringify(outcome.res.body)}`);
    assert.strictEqual(outcome.res.body.success, false);
    assert.strictEqual(outcome.res.body.code, 'VALIDATION_ERROR');
    assert.strictEqual(typeof outcome.res.body.message, 'string');
    assert(outcome.res.body.message.length > 0, 'Error message must be non-empty');
    assert(Array.isArray(outcome.res.body.details) && outcome.res.body.details.length > 0, 'details must be a non-empty array');
    for (const d of outcome.res.body.details) {
        assert.strictEqual(typeof d.field, 'string');
        assert.strictEqual(typeof d.message, 'string');
    }
    assert.strictEqual(outcome.res.body.request_id, outcome.req.id);
    assert.strictEqual(outcome.res.locals.rejection_code, 'VALIDATION_ERROR');
    if (expectedField) {
        assert(
            outcome.res.body.details.some((d) => d.field === expectedField),
            `Expected field "${expectedField}" in details: ${JSON.stringify(outcome.res.body.details)}`
        );
    }
}

(async () => {
    const { validateRequest, isValidIsoDate } = require(path.join(backendRoot, 'src/middlewares/schemaValidator'));
    const schemas = require(path.join(backendRoot, 'src/validators/coreSchemas'));
    const app = require(path.join(backendRoot, 'src/app'));

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
        // 1. Auth: malformed login & valid aliases
        await runCase('VAL-AUTH-01', 'loginSchema rejects missing identifier, non-string/empty password, and oversized strings', async () => {
            const mw = validateRequest(schemas.loginSchema);
            assertValidationError(await runMiddleware(mw, { body: { password: 'secret' } }), 'identifier');
            assertValidationError(await runMiddleware(mw, { body: { identifier: 'NV001', password: 123456 } }), 'password');
            assertValidationError(await runMiddleware(mw, { body: { identifier: 'NV001', password: '' } }), 'password');
            assertValidationError(await runMiddleware(mw, { body: { identifier: 'A'.repeat(121), password: 'secret' } }), 'identifier');
            assertValidationError(await runMiddleware(mw, { body: { identifier: 'NV001', password: 'P'.repeat(257) } }), 'password');
        });

        await runCase('VAL-AUTH-02', 'loginSchema accepts all legacy identifier aliases and admin/change-password aliases', async () => {
            const loginMw = validateRequest(schemas.loginSchema);
            for (const key of ['identifier', 'phone', 'login_username', 'username', 'ma_nv']) {
                const out = await runMiddleware(loginMw, { body: { [key]: 'NV001', password: 'secret' } });
                assert.strictEqual(out.nextCalled, true, `Alias ${key} should be accepted`);
            }

            const cpMw = validateRequest(schemas.changePasswordSchema);
            for (const key of ['old_password', 'oldPassword', 'current_password']) {
                const out = await runMiddleware(cpMw, { body: { [key]: 'Old@123', new_password: 'New@1234' } });
                assert.strictEqual(out.nextCalled, true, `Password alias ${key} should be accepted`);
            }
            assertValidationError(await runMiddleware(cpMw, { body: { old_password: 'Old@123', new_password: 12345678 } }), 'new_password');
            assertValidationError(await runMiddleware(cpMw, { body: { old_password: 'Old@123', new_password: 'N'.repeat(257) } }), 'new_password');
            assertValidationError(await runMiddleware(cpMw, { body: { old_password: 'abc', new_password: null } }), 'new_password');
            assert.strictEqual((await runMiddleware(cpMw, { body: { old_password: 'abc', new_password: null, newPassword: 'ValidPassword1!' } })).nextCalled, true);
        });

        await runCase('VAL-PERM-01', 'updateAccountantPermissionsSchema accepts map and array formats and rejects malformed items and array bodies', async () => {
            const mw = validateRequest(schemas.updateAccountantPermissionsSchema);
            assert.strictEqual((await runMiddleware(mw, {
                params: { id: 'NV002' },
                body: { permissions: { payroll_view_all: true, employee_edit: false } }
            })).nextCalled, true);
            assert.strictEqual((await runMiddleware(mw, {
                params: { id: 'NV002' },
                body: { permissions: [{ permission_key: 'payroll_view_all', is_enabled: true }] }
            })).nextCalled, true);
            assertValidationError(await runMiddleware(mw, {
                params: { id: 'NV002' },
                body: { permissions: ['bad'] }
            }), 'permissions');
            assertValidationError(await runMiddleware(mw, {
                params: { id: 'NV002' },
                body: { permissions: [{ permission_key: '', is_enabled: true }] }
            }), 'permissions');
            assertValidationError(await runMiddleware(mw, {
                params: { id: 'NV002' },
                body: { permissions: [{ permission_key: 'payroll_view_all', is_enabled: 'yes' }] }
            }), 'permissions');

            const loginMw = validateRequest(schemas.loginSchema);
            const arrBodyOut = await runMiddleware(loginMw, { body: ['not-an-object'] });
            assertValidationError(arrBodyOut, 'body');
            assert.strictEqual(arrBodyOut.res.body.details.some((d) => d.field === 'identifier'), false, 'custom() must not run when body is not a plain object');
        });

        // 2. Payroll: month/year & adjustSalary
        await runCase('VAL-PAY-01', 'payroll schemas reject invalid month (0, 13, abc, null) and year (1999, 2101)', async () => {
            const queryMw = validateRequest(schemas.payrollQuerySchema);
            assertValidationError(await runMiddleware(queryMw, { query: { month: '13', year: '2026' } }), 'month');
            assertValidationError(await runMiddleware(queryMw, { query: { month: '0', year: '2026' } }), 'month');
            assertValidationError(await runMiddleware(queryMw, { query: { month: 'abc', year: '2026' } }), 'month');
            assertValidationError(await runMiddleware(queryMw, { query: { month: '6', year: '1999' } }), 'year');
            assertValidationError(await runMiddleware(queryMw, { query: { month: '6', year: '2101' } }), 'year');
            assert.strictEqual((await runMiddleware(queryMw, { query: { month: '12', year: '2026', page: '1', limit: '50' } })).nextCalled, true);

            const calcMw = validateRequest(schemas.payrollCalculateSchema);
            assertValidationError(await runMiddleware(calcMw, { body: { month: 13, year: 2026 } }), 'month');
            assertValidationError(await runMiddleware(calcMw, { body: { month: null, year: 2026 } }), 'month');
        });

        await runCase('VAL-PAY-02', 'payrollAdjustSchema rejects negative, NaN, Infinity, null, invalid strings and accepts valid VND amounts', async () => {
            const mw = validateRequest(schemas.payrollAdjustSchema);
            assertValidationError(await runMiddleware(mw, { body: { ma_nv: 'NV001', month: 5, year: 2026, bonus_amount: -50000 } }), 'bonus_amount');
            assertValidationError(await runMiddleware(mw, { body: { ma_nv: 'NV001', month: 5, year: 2026, penalty_amount: NaN } }), 'penalty_amount');
            assertValidationError(await runMiddleware(mw, { body: { ma_nv: 'NV001', month: 5, year: 2026, advance_deduction: Infinity } }), 'advance_deduction');
            assertValidationError(await runMiddleware(mw, { body: { ma_nv: 'NV001', month: 5, year: 2026, bonus_amount: null } }), 'bonus_amount');
            assertValidationError(await runMiddleware(mw, { body: { ma_nv: 'NV001', month: 5, year: 2026, bonus_amount: 'not-money' } }), 'bonus_amount');
            assertValidationError(await runMiddleware(mw, { body: { ma_nv: 'NV001', month: 5, year: 2026, adjustment_note: 'X'.repeat(256) } }), 'adjustment_note');
            assert.strictEqual((await runMiddleware(mw, {
                body: { ma_nv: 'NV001', month: 5, year: 2026, bonus_amount: '500.000', penalty_amount: 0, advance_deduction: '100,000', adjustment_note: 'Thưởng dự án' }
            })).nextCalled, true);
        });

        // 3. Holidays: real calendar dates & range
        await runCase('VAL-HOL-01', 'holidaySchema rejects impossible calendar dates (2026-02-31), end < start, missing name, bad multiplier', async () => {
            assert.strictEqual(isValidIsoDate('2026-02-31'), false);
            assert.strictEqual(isValidIsoDate('2024-02-29'), true);
            assert.strictEqual(isValidIsoDate('2026-02-29'), false);

            const mw = validateRequest(schemas.createHolidaySchema);
            assertValidationError(await runMiddleware(mw, { body: { holiday_name: 'Bad Feb', start_date: '2026-02-31', end_date: '2026-03-01' } }), 'start_date');
            assertValidationError(await runMiddleware(mw, { body: { holiday_name: 'Reversed', start_date: '2026-05-10', end_date: '2026-05-01' } }), 'end_date');
            assertValidationError(await runMiddleware(mw, { body: { start_date: '2026-05-01' } }), 'holiday_name');
            assertValidationError(await runMiddleware(mw, { body: { holiday_name: 'H'.repeat(151), start_date: '2026-05-01' } }), 'holiday_name');
            assertValidationError(await runMiddleware(mw, { body: { holiday_name: 'Low Mult', start_date: '2026-05-01', salary_multiplier: 0.5 } }), 'salary_multiplier');
            assertValidationError(await runMiddleware(mw, { body: { holiday_name: 'High Mult', start_date: '2026-05-01', multiplier: 15 } }), 'multiplier');

            assert.strictEqual((await runMiddleware(mw, {
                body: { name: 'Lễ lao động', start_date: '2026-05-01', end_date: '2026-05-02', multiplier: 'x1,5' }
            })).nextCalled, true);
        });

        // 4. Requests: legacy aliases, range checks, oversized fields
        await runCase('VAL-REQ-01', 'request schemas accept legacy aliases and reject bad ranges, ot_hours > 24, oversized reason', async () => {
            const mw = validateRequest(schemas.createRequestSchema);
            assert.strictEqual((await runMiddleware(mw, {
                body: { type: 'leave', tu_ngay: '2026-06-01', den_ngay: '2026-06-02', reason: 'Việc gia đình' }
            })).nextCalled, true);
            assert.strictEqual((await runMiddleware(mw, {
                body: { request_type: 'leave', start_date: '2026-06-01', end_date: '2026-06-01', reason: 'Nghỉ phép' }
            })).nextCalled, true);
            assertValidationError(await runMiddleware(mw, {
                body: { request_type: 'leave', start_date: '2026-06-10', end_date: '2026-06-01' }
            }), 'end_date');
            assertValidationError(await runMiddleware(mw, {
                body: { request_type: 'leave', start_datetime: '2026-06-10 14:00:00', end_datetime: '2026-06-10 12:00:00' }
            }), 'end_datetime');
            assert.strictEqual((await runMiddleware(mw, {
                body: { request_type: 'leave', start_datetime: '2026-06-10 08:00:00', end_datetime: '2026-06-10 12:00:00' }
            })).nextCalled, true);
            assertValidationError(await runMiddleware(mw, {
                body: { request_type: 'leave', request_date: '2026-06-01', reason: 'R'.repeat(2001) }
            }), 'reason');
            assertValidationError(await runMiddleware(mw, {
                body: { request_type: 'ot', request_date: '2026-06-01', ot_hours: 25 }
            }), 'ot_hours');

            const batchMw = validateRequest(schemas.batchApproveRequestsSchema);
            assertValidationError(await runMiddleware(batchMw, { body: { request_ids: [] } }), 'request_ids');
            assert.strictEqual((await runMiddleware(batchMw, { body: { request_ids: [1, 2, '3'] } })).nextCalled, true);
        });

        // 5. Pagination & oversized employee/company fields
        await runCase('VAL-PAG-01', 'pagination bounds enforce page >= 1 and 1 <= limit <= 500', async () => {
            const mw = validateRequest(schemas.getEmployeesSchema);
            assertValidationError(await runMiddleware(mw, { query: { page: '0', limit: '20' } }), 'page');
            assertValidationError(await runMiddleware(mw, { query: { page: '-1', limit: '20' } }), 'page');
            assertValidationError(await runMiddleware(mw, { query: { page: '1', limit: '0' } }), 'limit');
            assertValidationError(await runMiddleware(mw, { query: { page: '1', limit: '501' } }), 'limit');
            assertValidationError(await runMiddleware(mw, { query: { page: '1', limit: 'abc' } }), 'limit');
            assert.strictEqual((await runMiddleware(mw, { query: { page: '1', limit: '500' } })).nextCalled, true);
        });

        await runCase('VAL-EMP-CO-01', 'employee, company & attendanceUpdate schemas enforce field bounds & formats', async () => {
            const empMw = validateRequest(schemas.createEmployeeSchema);
            assertValidationError(await runMiddleware(empMw, { body: { ma_nv: 'NV9', ho_ten: 'T'.repeat(151) } }), 'ho_ten');
            assertValidationError(await runMiddleware(empMw, { body: { ma_nv: 'NV9', role: 'supergod' } }), 'role');
            assertValidationError(await runMiddleware(empMw, { body: { ma_nv: 'NV9', luong_cb: -1000 } }), 'luong_cb');
            assert.strictEqual((await runMiddleware(empMw, { body: { phone: '0901234567', ho_ten: 'Nguyen Van A', luong_cb: '12.000.000' } })).nextCalled, true);

            const empUpdMw = validateRequest(schemas.updateEmployeeSchema);
            assertValidationError(await runMiddleware(empUpdMw, { params: { id: 'NV001' }, body: { luong_cb: null } }), 'luong_cb');
            assertValidationError(await runMiddleware(empUpdMw, { params: { id: 'NV001' }, body: { luong_cb: '' } }), 'luong_cb');
            assertValidationError(await runMiddleware(empUpdMw, { params: { id: 'NV001' }, body: { phu_cap_an_trua: null } }), 'phu_cap_an_trua');
            assertValidationError(await runMiddleware(empUpdMw, { params: { id: 'NV001' }, body: { phu_cap_xang_xe: null } }), 'phu_cap_xang_xe');
            assertValidationError(await runMiddleware(empUpdMw, { params: { id: 'NV001' }, body: { phu_cap_nha_o: null } }), 'phu_cap_nha_o');
            assertValidationError(await runMiddleware(empUpdMw, { params: { id: 'NV001' }, body: { thuong_htcv: null } }), 'thuong_htcv');
            assertValidationError(await runMiddleware(empUpdMw, { params: { id: 'NV001' }, body: { phu_cap_trach_nhiem: null } }), 'phu_cap_trach_nhiem');
            assertValidationError(await runMiddleware(empUpdMw, { params: { id: 'NV001' }, body: { phu_cap_tiep_khach: null } }), 'phu_cap_tiep_khach');
            assert.strictEqual((await runMiddleware(empUpdMw, { params: { id: 'NV001' }, body: { ho_ten: 'Updated Name' } })).nextCalled, true);
            assert.strictEqual((await runMiddleware(empUpdMw, { params: { id: 'NV001' }, body: { phu_cap_an_trua: '' } })).nextCalled, true);

            const coMw = validateRequest(schemas.updateCompanySchema);
            assertValidationError(await runMiddleware(coMw, { body: { company_name: 'C'.repeat(201) } }), 'company_name');
            assertValidationError(await runMiddleware(coMw, { body: { work_start: '25:99' } }), 'work_start');
            assertValidationError(await runMiddleware(coMw, { body: { latitude: 95 } }), 'latitude');
            assertValidationError(await runMiddleware(coMw, { body: { radius_meters: 100000 } }), 'radius_meters');
            assertValidationError(await runMiddleware(coMw, { body: { late_policy_type: 'INVALID' } }), 'late_policy_type');
            assert.strictEqual((await runMiddleware(coMw, { body: { company_name: 'Sedinco', work_start: '08:00', ot_rate_weekday: '1,5' } })).nextCalled, true);

            const attMw = validateRequest(schemas.attendanceUpdateSchema);
            assertValidationError(await runMiddleware(attMw, { body: { ma_nv: 'NV001', date: '2026-02-31', status: '1' } }), 'date');
            assertValidationError(await runMiddleware(attMw, { body: { ma_nv: 'NV001', date: '2026-05-01', ot_hours: 25 } }), 'ot_hours');
            assert.strictEqual((await runMiddleware(attMw, { body: { ma_nv: 'NV001', date: '2026-05-01', status: '1', ot_hours: 2 } })).nextCalled, true);
        });

        // 6. Multipart bypass + CORS propagation
        await runCase('VAL-MP-01', 'validateRequest skips body validation for multipart/form-data while still validating params & query', async () => {
            const empUpdMw = validateRequest(schemas.updateEmployeeSchema);
            const okMp = await runMiddleware(empUpdMw, {
                headers: { 'content-type': 'multipart/form-data; boundary=----SedincoBoundary' },
                params: { id: 'NV001' },
                body: { luong_cb: 'NOT_PARSED_YET_INVALID' }
            });
            assert.strictEqual(okMp.nextCalled, true, 'Multipart request must skip body validation');

            const badParamMp = await runMiddleware(empUpdMw, {
                headers: { 'content-type': 'multipart/form-data; boundary=----SedincoBoundary' },
                params: { id: 'X'.repeat(65) },
                body: {}
            });
            assertValidationError(badParamMp, 'id');

            const confirmMw = validateRequest(schemas.payrollConfirmSchema);
            const okConfirmMp = await runMiddleware(confirmMw, {
                headers: { 'content-type': 'Multipart/Form-Data; boundary=abc' },
                body: {}
            });
            assert.strictEqual(okConfirmMp.nextCalled, true);

            const reqMw = validateRequest(schemas.createRequestSchema);
            const okReqMp = await runMiddleware(reqMw, {
                headers: { 'content-type': 'multipart/form-data; boundary=abc' },
                body: {}
            });
            assert.strictEqual(okReqMp.nextCalled, true, 'Multipart createRequest must skip body & body-required custom check');
        });

        await runCase('VAL-CORS-01', 'VALIDATION_ERROR response triggers setCorsHeadersIfAllowed on Express app', async () => {
            let corsCalled = false;
            const mw = validateRequest(schemas.loginSchema);
            const out = await runMiddleware(mw, {
                body: {},
                setCorsSpy: () => { corsCalled = true; }
            });
            assertValidationError(out, 'password');
            assert.strictEqual(corsCalled, true, 'Expected CORS header helper to be called on validation rejection');
        });

        // 7. Live Express route integration (zero-DB)
        await runCase('VAL-HTTP-01', 'Express app wires validation on /api/login (400 VALIDATION_ERROR) and keeps auth before validation (401)', async () => {
            const badLogin = await httpRequest(server, 'POST', '/api/login', {
                body: { identifier: 'NV001', password: 999 }
            });
            assert.strictEqual(badLogin.status, 400);
            assert.strictEqual(badLogin.body.code, 'VALIDATION_ERROR');
            assert(Array.isArray(badLogin.body.details) && badLogin.body.details.some((d) => d.field === 'password'));
            assert(badLogin.body.request_id, 'Expected request_id in live error response');

            const unauthAdj = await httpRequest(server, 'POST', '/api/payroll/adjustments', {
                body: { ma_nv: 'NV001', month: 13, bonus_amount: -1 }
            });
            assert.strictEqual(unauthAdj.status, 401, 'Auth middleware must run before schema validation on protected routes');

            const unauthHol = await httpRequest(server, 'POST', '/api/holidays', {
                body: { start_date: '2026-02-31' }
            });
            assert.strictEqual(unauthHol.status, 401, 'Auth middleware must run before schema validation on holidays');
        });

        // 8. OpenAPI 3.1 contract verification
        await runCase('VAL-OAS-01', 'docs/openapi.yaml exists, is valid OpenAPI 3.1.0 YAML without tabs/syntax issues, and documents all active endpoint groups & error envelopes', () => {
            const specPath = path.join(repoRoot, 'docs/openapi.yaml');
            assert(fs.existsSync(specPath), 'docs/openapi.yaml must exist');
            const raw = fs.readFileSync(specPath, 'utf8');
            const lines = raw.split(/\r?\n/);

            assert.strictEqual(lines[0].trim(), 'openapi: 3.1.0', 'Must declare openapi: 3.1.0');
            assert(!raw.includes('\t'), 'YAML must not contain tab indentation');
            assert(/^info:\s*$/m.test(raw), 'Missing info section');
            assert(/^paths:\s*$/m.test(raw), 'Missing paths section');
            assert(/^components:\s*$/m.test(raw), 'Missing components section');
            assert(/ValidationError:/m.test(raw), 'Missing ValidationError schema');
            assert(/ErrorResponse:/m.test(raw), 'Missing ErrorResponse schema');
            assert(/bearerAuth:/m.test(raw), 'Missing bearerAuth securityScheme');

            // Basic indentation sanity: even spaces for block keys & no broken colons
            const requiredPaths = [
                '/api/healthz:',
                '/api/readyz:',
                '/api/login:',
                '/api/admin/login:',
                '/api/change-password:',
                '/api/me:',
                '/api/attendance:',
                '/api/attendance/check-in:',
                '/api/attendance/update:',
                '/api/payroll:',
                '/api/payroll/calculate:',
                '/api/payroll/adjustments:',
                '/api/payroll/confirm:',
                '/api/payroll/slip:',
                '/api/payroll/my-payslip:',
                '/api/payroll/employee-paid:',
                '/api/employees:',
                '/api/employees/{id}/permissions:',
                '/api/employees/approve-device-change:',
                '/api/employees/reject-device-change:',
                '/api/employees/{ma_nv}/approve-device-change:',
                '/api/employees/{ma_nv}/reject-device-change:',
                '/api/employees/{ma_nv}/resolve-devices:',
                '/api/employees/{id}/toggle-lock:',
                '/api/employees/pending-device-requests:',
                '/api/employees/batch-require-password-change:',
                '/api/users/{id}/device-history:',
                '/api/requests:',
                '/api/requests/all:',
                '/api/requests/my:',
                '/api/requests/by-employees:',
                '/api/requests/{id}/cancel:',
                '/api/requests/ot-pre-register:',
                '/api/holidays:',
                '/api/company:',
                '/api/departments:',
                '/api/notifications/my:',
                '/api/media/upload:',
                '/api/webhooks/zalo:',
                '/api/settings/accountant-permissions:',
                '/api/audit-logs:',
                '/api/client-errors:',
                '/api/diagnostics/status:',
                '/api/attendance/dynamic-qr:',
                '/api/attendance/qr:',
                '/api/attendance/my-logs:',
                '/api/attendance/my-monthly:',
                '/api/attendance/period-lock-status:'
            ];
            for (const p of requiredPaths) {
                assert(raw.includes(`  ${p}`), `docs/openapi.yaml missing required path: ${p}`);
            }

            // Ensure no top-level indentation corruption (non-empty, non-comment lines with indent must be multiple of 2)
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                if (!line.trim() || line.trim().startsWith('#')) continue;
                const indent = line.match(/^ */)[0].length;
                assert.strictEqual(indent % 2, 0, `Odd indentation at line ${i + 1}: "${line}"`);
            }
        });

        console.table(results);
        const failed = results.filter((r) => r.status === 'FAIL');
        if (failed.length > 0) {
            console.error('SCHEMA VALIDATION UNIT FAILURES:', failed);
            process.exitCode = 1;
        }
    } finally {
        await new Promise((resolve) => server.close(resolve));
        process.exit(process.exitCode || 0);
    }
})();
