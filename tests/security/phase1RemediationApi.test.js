/**
 * Phase 1 Critical Remediation Regression Suite (API + Lifecycle)
 * Targets local test DB (`sedinco_hr_test`) under NODE_ENV=test.
 * Verifies Items A–G:
 *  - P1-AUTH-01: token_version sync across 1st, 2nd+ password/username changes & non-string guard
 *  - P1-ATT-01: computeTodayEffectiveStatus KP_HALF vs approved full-day KP/KL & check-in gating
 *  - P1-SOD-01: Case-insensitive SoD & RBAC across worker / accountant / admin roles
 *  - P1-EXP-01: GET /attendance/period-status low_trust_logs / suspicious_reason RBAC gating
 *  - P1-NOTIF-01: Fail-closed notification permissions & cleanup after permission revocation
 *  - P1-REL-01: errorHandler res.headersSent guard & graceful shutdown / scheduler stop hooks
 *  - P1-ZWH-01: Zalo Webhook missing/invalid timestamp rejection, failure surfacing & persistent dedup
 */
process.env.NODE_ENV = 'test';

const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const { TestHarness, query } = require('../fixtures/testHarness');

const backendRoot = path.resolve(__dirname, '../../sedinco_backend');
const db = require(path.join(backendRoot, 'src/config/db'));
const { errorHandler } = require(path.join(backendRoot, 'src/middlewares/errorHandler'));
const attendanceService = require(path.join(backendRoot, 'src/services/attendanceService'));
const cloudinaryUsageMonitor = require(path.join(backendRoot, 'src/services/cloudinaryUsageMonitor'));
const notificationService = require(path.join(backendRoot, 'src/services/notificationService'));
const zaloWebhookService = require(path.join(backendRoot, 'src/services/zaloWebhookService'));
const { generateZEventSignature } = zaloWebhookService;
const { getVietnamDateString } = require(path.join(backendRoot, 'src/utils/timeHelper'));

(async () => {
    const harness = await new TestHarness().setup({ withMockCloudinary: true });
    const results = [];

    async function runCase(id, name, fn) {
        try {
            await fn();
            results.push({ id, status: 'PASS', name });
        } catch (err) {
            results.push({ id, status: 'FAIL', name, detail: err?.stack || err?.message });
        }
    }

    try {
        const adminToken = await harness.tokenFor('admin');

        // Seed dedicated Phase 1 test identities
        const seedEmps = [
            { ma_nv: 'TEST_P1_W1', ho_ten: 'Phase1 Worker One', phone: '0989111001', role: 'worker', luong_cb: 10000000 },
            { ma_nv: 'TEST_P1_W2', ho_ten: 'Phase1 Worker Two', phone: '0989111002', role: 'worker', luong_cb: 11000000 },
            { ma_nv: 'TEST_P1_W3', ho_ten: 'Phase1 Worker Three', phone: '0989111003', role: 'worker', luong_cb: 11000000 },
            { ma_nv: 'TEST_P1_KT', ho_ten: 'Phase1 Accountant', phone: '0989111004', role: 'accountant', luong_cb: 14000000 },
            { ma_nv: 'TEST_P1_ADM_EMP', ho_ten: 'Phase1 Admin Row', phone: '0989111005', role: 'admin', luong_cb: 20000000 }
        ];
        const passwords = {};
        for (const e of seedEmps) {
            const res = await harness.request('POST', '/employees', { token: adminToken, body: e });
            assert.strictEqual(res.status, 201, `Seed ${e.ma_nv} failed: ${res.status} ${JSON.stringify(res.body)}`);
            assert(res.body?.one_time_password, `Missing one_time_password for ${e.ma_nv}`);
            passwords[e.ma_nv] = res.body.one_time_password;
        }

        // ---------------------------------------------------------------------
        // A. Authentication: token_version sync on 1st, 2nd+ password/username changes
        // ---------------------------------------------------------------------
        await runCase('P1-AUTH-01', 'changePassword preserves DB token_version across multiple updates & rejects old JWTs', async () => {
            const l1 = await harness.request('POST', '/login', {
                body: { identifier: 'TEST_P1_W1', password: passwords.TEST_P1_W1 }
            });
            assert.strictEqual(l1.status, 200);
            const tok1 = l1.body.data.token;

            // Non-string new_password bundled with phone must be 400 (never silently ignored)
            const badType = await harness.request('POST', '/change-password', {
                token: tok1,
                body: { old_password: passwords.TEST_P1_W1, new_password: 123456, phone: '0989111001' }
            });
            assert.strictEqual(badType.status, 400, `Expected 400 for non-string new_password, got ${badType.status}`);

            // 1st password change: DB token_version 1 -> 2
            const cp1 = await harness.request('POST', '/change-password', {
                token: tok1,
                body: { old_password: passwords.TEST_P1_W1, new_password: 'p1_pass_stage_2' }
            });
            assert.strictEqual(cp1.status, 200, `1st change-password failed: ${cp1.status} ${JSON.stringify(cp1.body)}`);
            const tok2 = cp1.body.token;
            assert(tok2, '1st changePassword must return fresh token');

            const oldCheck1 = await harness.request('GET', '/me', { token: tok1 });
            assert.strictEqual(oldCheck1.status, 401, 'Old JWT tok1 must be revoked after 1st changePassword');
            const newCheck1 = await harness.request('GET', '/me', { token: tok2 });
            assert.strictEqual(newCheck1.status, 200, `Fresh JWT tok2 must succeed immediately (got ${newCheck1.status})`);

            // 2nd password change: DB token_version 2 -> 3 (previously broke due to missing token_version in SAFE_EMPLOYEE_FIELDS)
            const cp2 = await harness.request('POST', '/change-password', {
                token: tok2,
                body: { old_password: 'p1_pass_stage_2', new_password: 'p1_pass_stage_3' }
            });
            assert.strictEqual(cp2.status, 200, `2nd change-password failed: ${cp2.status} ${JSON.stringify(cp2.body)}`);
            const tok3 = cp2.body.token;
            assert(tok3, '2nd changePassword must return fresh token');

            const dbTv2 = await query('SELECT token_version FROM employees WHERE ma_nv = ?', ['TEST_P1_W1']);
            assert.strictEqual(Number(dbTv2[0].token_version), 3, `Expected DB token_version=3, got ${dbTv2[0].token_version}`);

            const oldCheck2 = await harness.request('GET', '/me', { token: tok2 });
            assert.strictEqual(oldCheck2.status, 401, 'Old JWT tok2 must be revoked after 2nd changePassword');
            const newCheck2 = await harness.request('GET', '/me', { token: tok3 });
            assert.strictEqual(newCheck2.status, 200, `Fresh JWT tok3 must match DB token_version=3 (got ${newCheck2.status})`);

            // 3rd credential update: username change -> token_version 3 -> 4
            const credUpd = await harness.request('PUT', '/account/credentials', {
                token: tok3,
                body: { old_password: 'p1_pass_stage_3', new_username: 'p1_worker_one_alias' }
            });
            assert.strictEqual(credUpd.status, 200, `Username update failed: ${credUpd.status} ${JSON.stringify(credUpd.body)}`);
            const tok4 = credUpd.body.token;
            assert(tok4);
            assert.strictEqual((await harness.request('GET', '/me', { token: tok3 })).status, 401);
            assert.strictEqual((await harness.request('GET', '/me', { token: tok4 })).status, 200);
        });

        // ---------------------------------------------------------------------
        // B. Attendance: KP_HALF, full-day KP/KL & remaining-shift check-in
        // ---------------------------------------------------------------------
        await runCase('P1-ATT-01', 'computeTodayEffectiveStatus handles KP_HALF vs full-day KP/KL correctly', async () => {
            const w2Token = await harness.tokenFor('TEST_P1_W2');
            const w3Token = await harness.tokenFor('TEST_P1_W3');
            const todayVn = getVietnamDateString(new Date());

            const co = await harness.request('GET', '/company', { token: w2Token });
            assert.strictEqual(co.status, 200);
            const branch = co.body.data.allowed_locations[0];
            const cs = co.body.data;
            const workStart = cs.work_start || '08:00';
            const lunchStart = cs.lunch_start || '12:00';
            const workEnd = cs.work_end || '17:30';

            // Case 1: Placeholder absent row ('0' without APPROVED_*) stays NONE and unlocked
            await query(
                `INSERT INTO attendance_logs (employee_id, record_date, status, work_credit, duration_status)
                 VALUES ('TEST_P1_W2', ?, '0', 0, NULL)
                 ON DUPLICATE KEY UPDATE status = '0', work_credit = 0, duration_status = NULL`,
                [todayVn]
            );
            const tPlaceholder = await harness.request('GET', '/attendance/today', { token: w2Token });
            assert.strictEqual(tPlaceholder.status, 200);
            assert.strictEqual(tPlaceholder.body.data.today_effective_status.effective_code, 'NONE');

            // Case 2: Half-day morning unpaid leave -> effective_code === 'KP_HALF' and check-in allowed
            const halfReq = await harness.request('POST', '/requests', {
                token: w2Token,
                body: {
                    request_type: 'kp',
                    start_datetime: `${todayVn} ${workStart}:00`,
                    end_datetime: `${todayVn} ${lunchStart}:00`,
                    shift_scope: 'MORNING',
                    reason: '[TEST] P1 morning unpaid half leave'
                }
            });
            assert.strictEqual(halfReq.status, 201, `Half KP create failed: ${halfReq.status} ${JSON.stringify(halfReq.body)}`);
            const halfApp = await harness.request('PUT', `/requests/${halfReq.body.data.id}`, {
                token: adminToken,
                body: { status: 'approved' }
            });
            assert.strictEqual(halfApp.status, 200, `Half KP approve failed: ${halfApp.status}`);

            const todayHalf = await harness.request('GET', '/attendance/today', { token: w2Token });
            assert.strictEqual(todayHalf.status, 200);
            assert.strictEqual(todayHalf.body.data.today_effective_status.effective_code, 'KP_HALF', `Expected KP_HALF, got ${JSON.stringify(todayHalf.body.data)}`);

            const preHalf = await harness.request('POST', '/attendance/precheck', {
                token: w2Token,
                body: { lat: branch.lat, lng: branch.lng, work_location_type: 'OFFICE' }
            });
            assert.strictEqual(preHalf.status, 200);
            assert.strictEqual(preHalf.body.data.allowed, true, `KP_HALF must allow remaining-shift check-in: ${JSON.stringify(preHalf.body.data)}`);

            const ciHalf = await harness.request('POST', '/attendance/check-in', {
                token: w2Token,
                body: { lat: branch.lat, lng: branch.lng, work_location_type: 'OFFICE', client_nonce: 'p1_kp_half_' + crypto.randomUUID() }
            });
            assert.strictEqual(ciHalf.status, 200, `Remaining-shift check-in on KP_HALF failed: ${ciHalf.status} ${JSON.stringify(ciHalf.body)}`);

            // Case 3: Full-day unpaid leave -> effective_code === 'KL' and check-in locked (precheck false + 400)
            const fullReq = await harness.request('POST', '/requests', {
                token: w3Token,
                body: {
                    request_type: 'kp',
                    start_datetime: `${todayVn} ${workStart}:00`,
                    end_datetime: `${todayVn} ${workEnd}:00`,
                    shift_scope: 'FULL_DAY',
                    reason: '[TEST] P1 full unpaid leave'
                }
            });
            assert.strictEqual(fullReq.status, 201);
            const fullApp = await harness.request('PUT', `/requests/${fullReq.body.data.id}`, {
                token: adminToken,
                body: { status: 'approved' }
            });
            assert.strictEqual(fullApp.status, 200);

            const todayFull = await harness.request('GET', '/attendance/today', { token: w3Token });
            assert.strictEqual(todayFull.status, 200);
            assert.strictEqual(todayFull.body.data.today_effective_status.effective_code, 'KL', `Expected KL for full unpaid leave, got ${JSON.stringify(todayFull.body.data)}`);

            const preFull = await harness.request('POST', '/attendance/precheck', {
                token: w3Token,
                body: { lat: branch.lat, lng: branch.lng, work_location_type: 'OFFICE' }
            });
            assert.strictEqual(preFull.status, 200);
            assert.strictEqual(preFull.body.data.allowed, false, 'Full-day approved KP must block precheck');
            assert.strictEqual(preFull.body.data.error_code, 'EFFECTIVE_STATUS_LOCKED');

            const ciFull = await harness.request('POST', '/attendance/check-in', {
                token: w3Token,
                body: { lat: branch.lat, lng: branch.lng, work_location_type: 'OFFICE', client_nonce: 'p1_kp_full_' + crypto.randomUUID() }
            });
            assert.strictEqual(ciFull.status, 400, `Full-day approved KP must reject check-in with 400, got ${ciFull.status}`);
            assert.strictEqual(ciFull.body.code, 'EFFECTIVE_STATUS_LOCKED');
        });

        // ---------------------------------------------------------------------
        // C. Separation of Duties & RBAC across all 3 roles (worker, accountant, admin)
        // ---------------------------------------------------------------------
        await runCase('P1-SOD-01', 'Case-insensitive SoD, payment status SoD, shift_manage & admin self-reset guards across all 3 roles', async () => {
            const w1Token = await harness.tokenFor('TEST_P1_W1');
            const ktToken = await harness.tokenFor('TEST_P1_KT');
            const admEmpToken = await harness.tokenFor('TEST_P1_ADM_EMP');

            // Grant broad accountant permissions to verify SoD & granular guards
            await harness.request('PUT', '/settings/accountant-permissions', {
                token: adminToken,
                body: {
                    permissions: {
                        attendance_edit: true,
                        payroll_approve: true,
                        payroll_payment_status_manage: true,
                        leave_approve: true,
                        employee_edit: true,
                        shift_manage: false
                    }
                }
            });

            // 1. updateAttendanceDaily case-insensitive SoD (worker=403, self-KT lowercase=403, KT on W2=200)
            const wAttUpd = await harness.request('POST', '/attendance/update', {
                token: w1Token,
                body: { ma_nv: 'TEST_P1_W2', date: '2096-03-10', status: '1' }
            });
            assert.strictEqual(wAttUpd.status, 403);

            const ktSelfAttLower = await harness.request('POST', '/attendance/update', {
                token: ktToken,
                body: { ma_nv: 'test_p1_kt', date: '2096-03-10', status: '1', reason: '[TEST] bypass check' }
            });
            assert.strictEqual(ktSelfAttLower.status, 403, `Case-insensitive self attendance edit must be 403, got ${ktSelfAttLower.status}`);

            const ktOtherAtt = await harness.request('POST', '/attendance/update', {
                token: ktToken,
                body: { ma_nv: 'TEST_P1_W2', date: '2096-03-10', status: '1', reason: '[TEST] authorized edit' }
            });
            assert.strictEqual(ktOtherAtt.status, 200);

            // 2. resolveSalaryDispute case-insensitive SoD + worker 403
            await query(
                `INSERT INTO attendance (ma_nv, thang, nam, cong_chuan, salary_confirm_status, dispute_status, dispute_reason)
                 VALUES ('TEST_P1_KT', 4, 2096, 26, 'DISPUTED', 'OPEN', '[TEST] self dispute'),
                        ('TEST_P1_W2', 4, 2096, 26, 'DISPUTED', 'OPEN', '[TEST] worker dispute')
                 ON DUPLICATE KEY UPDATE dispute_status = 'OPEN', salary_confirm_status = 'DISPUTED'`
            );
            const wDisputeRes = await harness.request('POST', '/payroll/resolve-dispute', {
                token: w1Token,
                body: { ma_nv: 'TEST_P1_W2', month: 4, year: 2096, admin_response: 'Unauthorized' }
            });
            assert.strictEqual(wDisputeRes.status, 403);

            const ktSelfDisputeLower = await harness.request('POST', '/payroll/resolve-dispute', {
                token: ktToken,
                body: { ma_nv: 'test_p1_kt', month: 4, year: 2096, admin_response: 'Self resolve' }
            });
            assert.strictEqual(ktSelfDisputeLower.status, 403, `Lowercase self resolve-dispute must be 403, got ${ktSelfDisputeLower.status}`);

            const ktOtherDispute = await harness.request('POST', '/payroll/resolve-dispute', {
                token: ktToken,
                body: { ma_nv: 'TEST_P1_W2', month: 4, year: 2096, admin_response: 'Checked by KT', new_status: 'RESOLVED' }
            });
            assert.strictEqual(ktOtherDispute.status, 200);

            // 3. updateEmployeePaymentStatus SoD (worker=403, self-KT normal/lowercase=403, KT on W2=200)
            const wPay = await harness.request('POST', '/payroll/employee-payment-status', {
                token: w1Token,
                body: { ma_nv: 'TEST_P1_W2', month: 4, year: 2096, status: 'PAID' }
            });
            assert.strictEqual(wPay.status, 403);

            const ktSelfPay = await harness.request('POST', '/payroll/employee-payment-status', {
                token: ktToken,
                body: { ma_nv: 'test_p1_kt', month: 4, year: 2096, status: 'PAID' }
            });
            assert.strictEqual(ktSelfPay.status, 403, `Self employee-payment-status must be 403, got ${ktSelfPay.status}`);

            const ktSelfPayAlias = await harness.request('POST', '/payroll/employee-paid', {
                token: ktToken,
                body: { ma_nv: 'TEST_P1_KT', month: 4, year: 2096, status: 'PAID' }
            });
            assert.strictEqual(ktSelfPayAlias.status, 403);

            const ktOtherPay = await harness.request('POST', '/payroll/employee-payment-status', {
                token: ktToken,
                body: { ma_nv: 'TEST_P1_W2', month: 4, year: 2096, status: 'PAID' }
            });
            assert.strictEqual(ktOtherPay.status, 200);

            // 4. updateRequestStatus & updateOtRegistrationStatus case-insensitive SoD
            const ktReq = await harness.request('POST', '/requests', {
                token: ktToken,
                body: { request_type: 'leave', request_date: '2096-05-12', reason: '[TEST] KT case SoD' }
            });
            assert.strictEqual(ktReq.status, 201);
            await query("UPDATE requests SET employee_id = 'test_p1_kt' WHERE id = ?", [ktReq.body.data.id]);
            const ktSelfReqApp = await harness.request('PUT', `/requests/${ktReq.body.data.id}`, {
                token: ktToken,
                body: { status: 'approved' }
            });
            assert.strictEqual(ktSelfReqApp.status, 403, `Case-variant request SoD must be 403, got ${ktSelfReqApp.status}`);

            const ktOt = await harness.request('POST', '/requests/ot-pre-register', {
                token: ktToken,
                body: { work_date: '2096-05-14', expected_hours: 2, reason: '[TEST] KT OT SoD' }
            });
            assert.strictEqual(ktOt.status, 201);
            await query("UPDATE ot_registrations SET employee_id = 'test_p1_kt' WHERE id = ?", [ktOt.body.data.id]);
            const ktSelfOtApp = await harness.request('PUT', `/requests/ot-registrations/${ktOt.body.data.id}`, {
                token: ktToken,
                body: { status: 'approved' }
            });
            assert.strictEqual(ktSelfOtApp.status, 403, `Case-variant OT SoD must be 403, got ${ktSelfOtApp.status}`);

            // 5. PUT /employees/:id shift_manage restriction + admin target guard + admin self-reset/identity restriction
            const ktShiftDenied = await harness.request('PUT', '/employees/TEST_P1_W2', {
                token: ktToken,
                body: { shift_type: 'NIGHT_SHIFT', annual_leave_quota: 2 }
            });
            assert.strictEqual(ktShiftDenied.status, 403, `Accountant without shift_manage must fail with 403, got ${ktShiftDenied.status}`);

            await harness.request('PUT', '/settings/accountant-permissions', {
                token: adminToken,
                body: { permissions: { shift_manage: true, employee_edit: true } }
            });
            const ktShiftAdmBlocked = await harness.request('PUT', '/employees/TEST_P1_ADM_EMP/shift', {
                token: ktToken,
                body: { shift_type: 'NIGHT_SHIFT' }
            });
            assert.strictEqual(ktShiftAdmBlocked.status, 403, `Accountant must not edit admin row shift (${ktShiftAdmBlocked.status})`);

            const ktShiftOk = await harness.request('PUT', '/employees/TEST_P1_W2', {
                token: ktToken,
                body: { shift_type: 'AFTERNOON_SHIFT', annual_leave_quota: 2 }
            });
            assert.strictEqual(ktShiftOk.status, 200);

            const admSelfPwBypass = await harness.request('PUT', '/employees/TEST_P1_ADM_EMP', {
                token: admEmpToken,
                body: { new_password: 'bypassed_pw_without_old' }
            });
            assert.strictEqual(admSelfPwBypass.status, 403, `Admin self new_password on PUT /employees/:id must be 403, got ${admSelfPwBypass.status}`);

            const admSelfUserBypass = await harness.request('PUT', '/employees/TEST_P1_ADM_EMP', {
                token: admEmpToken,
                body: { login_username: 'hijacked_admin_alias' }
            });
            assert.strictEqual(admSelfUserBypass.status, 403, `Admin self login_username change without old_password must be 403, got ${admSelfUserBypass.status}`);

            const admOtherResetOk = await harness.request('PUT', '/employees/TEST_P1_W2', {
                token: admEmpToken,
                body: { new_password: 'admin_reset_w2_ok' }
            });
            assert.strictEqual(admOtherResetOk.status, 200);
        });

        // ---------------------------------------------------------------------
        // D. Sensitive Data Exposure: GET /attendance/period-status
        // ---------------------------------------------------------------------
        await runCase('P1-EXP-01', 'GET /attendance/period-status hides company low_trust_logs & suspicious_reason from workers & unauthorized accountants', async () => {
            const w1Token = await harness.tokenFor('TEST_P1_W1');
            const ktToken = await harness.tokenFor('TEST_P1_KT');

            await query(
                `INSERT INTO attendance_logs (employee_id, record_date, status, is_low_trust, location_source, suspicious_reason)
                 VALUES ('TEST_P1_W2', '2096-06-15', '1', 1, 'raw', 'SECRET_GPS_SPOOF_REASON_P1')
                 ON DUPLICATE KEY UPDATE is_low_trust = 1, suspicious_reason = 'SECRET_GPS_SPOOF_REASON_P1'`
            );

            // Worker: must NOT see low_trust_logs or suspicious_reason
            const wRes = await harness.request('GET', '/attendance/period-status?month=6&year=2096', { token: w1Token });
            assert.strictEqual(wRes.status, 200);
            assert.strictEqual(wRes.body.data.low_trust_count, 0);
            assert.deepStrictEqual(wRes.body.data.low_trust_logs, []);
            assert.strictEqual(JSON.stringify(wRes.body).includes('SECRET_GPS_SPOOF_REASON_P1'), false);

            // Unauthorized accountant (no attendance_view_all & no attendance_lock)
            await harness.request('PUT', '/settings/accountant-permissions', {
                token: adminToken,
                body: { permissions: { attendance_view_all: false, attendance_lock: false } }
            });
            const ktDeniedRes = await harness.request('GET', '/attendance/period-lock-status?month=6&year=2096', { token: ktToken });
            assert.strictEqual(ktDeniedRes.status, 200);
            assert.strictEqual(ktDeniedRes.body.data.low_trust_count, 0);
            assert.strictEqual(JSON.stringify(ktDeniedRes.body).includes('SECRET_GPS_SPOOF_REASON_P1'), false);

            // Authorized accountant & Admin receive full low_trust_logs
            await harness.request('PUT', '/settings/accountant-permissions', {
                token: adminToken,
                body: { permissions: { attendance_view_all: true } }
            });
            const ktAuthRes = await harness.request('GET', '/attendance/period-status?month=6&year=2096', { token: ktToken });
            assert.strictEqual(ktAuthRes.status, 200);
            assert(ktAuthRes.body.data.low_trust_count >= 1);
            assert(ktAuthRes.body.data.low_trust_logs.some((x) => x.employee_id === 'TEST_P1_W2'));

            const admRes = await harness.request('GET', '/attendance/period-status?month=6&year=2096', { token: adminToken });
            assert.strictEqual(admRes.status, 200);
            assert(admRes.body.data.low_trust_logs.some((x) => x.employee_id === 'TEST_P1_W2'));
        });

        // ---------------------------------------------------------------------
        // E. Notification Permissions: fail-closed + cleanup after revocation
        // ---------------------------------------------------------------------
        await runCase('P1-NOTIF-01', 'Notification sync fails closed & revoked permissions purge inaccessible dispute/request alerts', async () => {
            const w1Token = await harness.tokenFor('TEST_P1_W1');
            const ktToken = await harness.tokenFor('TEST_P1_KT');

            // Seed open dispute + pending request in DB
            await query(
                `INSERT INTO attendance (ma_nv, thang, nam, cong_chuan, salary_confirm_status, dispute_status, dispute_reason)
                 VALUES ('TEST_P1_W3', 7, 2096, 26, 'DISPUTED', 'OPEN', '[TEST] Confidential payroll dispute')
                 ON DUPLICATE KEY UPDATE dispute_status = 'OPEN', salary_confirm_status = 'DISPUTED', dispute_reason = '[TEST] Confidential payroll dispute'`
            );
            await query(
                `INSERT INTO requests (employee_id, request_type, request_date, reason, status)
                 VALUES ('TEST_P1_W3', 'leave', '2096-07-20', '[TEST] Pending request alert', 'pending')`
            );

            // Grant permissions -> KT receives dispute + request alerts
            await harness.request('PUT', '/settings/accountant-permissions', {
                token: adminToken,
                body: { permissions: { payroll_view_all: true, leave_view_all: true } }
            });
            const ktBefore = await harness.request('GET', '/notifications/my', { token: ktToken });
            assert.strictEqual(ktBefore.status, 200);
            assert(
                ktBefore.body.data.notifications.some((n) => n.type === 'SYSTEM_ALERT_DISPUTE'),
                'Authorized KT should receive SYSTEM_ALERT_DISPUTE'
            );
            assert(
                ktBefore.body.data.notifications.some((n) => n.type === 'SYSTEM_ALERT_REQUEST'),
                'Authorized KT should receive SYSTEM_ALERT_REQUEST'
            );

            // Revoke both permissions -> stale sensitive alerts MUST be purged immediately (even with sync=false!)
            await harness.request('PUT', '/settings/accountant-permissions', {
                token: adminToken,
                body: { permissions: { payroll_view_all: false, leave_view_all: false } }
            });
            const ktAfterNoSync = await harness.request('GET', '/notifications/my?sync=false', { token: ktToken });
            assert.strictEqual(ktAfterNoSync.status, 200);
            assert.strictEqual(
                ktAfterNoSync.body.data.notifications.some((n) => ['SYSTEM_ALERT_DISPUTE', 'SYSTEM_ALERT_REQUEST', 'SYSTEM_ALERT_FRAUD'].includes(n.type)),
                false,
                'Revoked permissions must NOT retain dispute/request/fraud alerts'
            );

            const ktSummary = await harness.request('GET', '/notifications/summary', { token: ktToken });
            assert.strictEqual(ktSummary.status, 200);
            const notifKeys = Object.keys(ktSummary.body.data.synced_notifications || {});
            assert.strictEqual(notifKeys.some((k) => k.startsWith('dispute:') || k.startsWith('request:') || k.startsWith('fraud:')), false);

            // Worker sync call must never leak system alerts (fail-closed)
            await notificationService.syncSystemAlertsForUser({ ma_nv: 'TEST_P1_W1', role: 'worker' });
            const wNotifs = await harness.request('GET', '/notifications/my', { token: w1Token });
            assert.strictEqual(
                wNotifs.body.data.notifications.some((n) => ['SYSTEM_ALERT_DISPUTE', 'SYSTEM_ALERT_REQUEST', 'SYSTEM_ALERT_FRAUD'].includes(n.type)),
                false
            );
        });

        // ---------------------------------------------------------------------
        // F. Backend Reliability: errorHandler headersSent & shutdown/scheduler hooks
        // ---------------------------------------------------------------------
        await runCase('P1-REL-01', 'errorHandler respects res.headersSent and lifecycle shutdown hooks exist', async () => {
            let nextCalledWith = null;
            let statusCalled = false;
            const fakeReq = { originalUrl: '/api/media/test/access', method: 'GET', ip: '127.0.0.1', app: {} };
            const fakeRes = {
                headersSent: true,
                locals: {},
                setHeader() { statusCalled = true; },
                status() { statusCalled = true; return this; },
                json() { statusCalled = true; }
            };
            const testErr = new Error('Stream aborted mid-flight');
            errorHandler(testErr, fakeReq, fakeRes, (e) => { nextCalledWith = e; });
            assert.strictEqual(nextCalledWith, testErr, 'errorHandler must delegate to next(err) when res.headersSent is true');
            assert.strictEqual(statusCalled, false, 'errorHandler must not call res.status/setHeader when headersSent is true');

            assert.strictEqual(typeof db.closePool, 'function', 'db.closePool must be exported for graceful shutdown');
            assert.strictEqual(typeof attendanceService.stopDailyAttendanceSettlementScheduler, 'function');
            assert.strictEqual(typeof cloudinaryUsageMonitor.stopBackgroundSyncScheduler, 'function');
            attendanceService.stopDailyAttendanceSettlementScheduler();
            cloudinaryUsageMonitor.stopBackgroundSyncScheduler();
        });

        // ---------------------------------------------------------------------
        // G. Zalo Webhook: missing/invalid timestamp rejection, error handling, persistent dedup
        // ---------------------------------------------------------------------
        await runCase('P1-ZWH-01', 'Zalo webhook rejects missing/invalid timestamps, does not swallow failures, and persists dedup', async () => {
            const prevKey = process.env.ZALO_OPEN_API_KEY;
            process.env.ZALO_OPEN_API_KEY = 'test_p1_zalo_webhook_secret_key';
            try {
                // Missing timestamp -> 400
                const pMissing = { event: 'user.revoke.consent', userId: 'z_p1_missing' };
                const sMissing = generateZEventSignature(pMissing, process.env.ZALO_OPEN_API_KEY);
                const rMissing = await harness.request('POST', '/webhooks/zalo', {
                    headers: { 'X-ZEvent-Signature': sMissing },
                    body: pMissing
                });
                assert.strictEqual(rMissing.status, 400, `Missing timestamp must return 400, got ${rMissing.status}`);
                assert.strictEqual(rMissing.body.code, 'MISSING_ZEVENT_TIMESTAMP');

                // Malformed timestamp -> 400
                const pInvalid = { event: 'user.revoke.consent', userId: 'z_p1_invalid', timestamp: 'not_a_number' };
                const sInvalid = generateZEventSignature(pInvalid, process.env.ZALO_OPEN_API_KEY);
                const rInvalid = await harness.request('POST', '/webhooks/zalo', {
                    headers: { 'X-ZEvent-Signature': sInvalid },
                    body: pInvalid
                });
                assert.strictEqual(rInvalid.status, 400, `Invalid timestamp must return 400, got ${rInvalid.status}`);
                assert.strictEqual(rInvalid.body.code, 'INVALID_ZEVENT_TIMESTAMP');

                // Boolean timestamp -> 400
                const pBool = { event: 'user.revoke.consent', userId: 'z_p1_bool', timestamp: true };
                const sBool = generateZEventSignature(pBool, process.env.ZALO_OPEN_API_KEY);
                const rBool = await harness.request('POST', '/webhooks/zalo', {
                    headers: { 'X-ZEvent-Signature': sBool },
                    body: pBool
                });
                assert.strictEqual(rBool.status, 400);

                // Review notification event -> persistent dedup check (DB response_status=200)
                const pOk = { event: 'miniapp.review.result', appId: '', version: '73.9', status: 'approved', timestamp: Date.now() };
                const sOk = generateZEventSignature(pOk, process.env.ZALO_OPEN_API_KEY);
                const rOk1 = await harness.request('POST', '/webhooks/zalo', {
                    headers: { 'X-ZEvent-Signature': sOk },
                    body: pOk
                });
                assert.strictEqual(rOk1.status, 200);
                assert.strictEqual(rOk1.body?.data?.handled, true);

                const dedupRows = await query(
                    "SELECT response_status FROM idempotency_keys WHERE endpoint = 'ZALO_WEBHOOK_DEDUP' ORDER BY created_at DESC LIMIT 1"
                );
                assert(dedupRows.length >= 1 && Number(dedupRows[0].response_status) === 200, 'Completed webhook must persist response_status=200');

                const rOkReplay = await harness.request('POST', '/webhooks/zalo', {
                    headers: { 'X-ZEvent-Signature': sOk },
                    body: pOk
                });
                assert.strictEqual(rOkReplay.status, 200);
                assert.strictEqual(rOkReplay.body?.data?.deduplicated, true);

                // Failure surfacing: DB failure inside processZaloWebhookEvent must return HTTP 500 (not swallow) & release dedup key
                const pOversized = { event: 'miniapp.review.result', version: 'V'.repeat(120), status: 'pending', timestamp: Date.now() };
                const sOversized = generateZEventSignature(pOversized, process.env.ZALO_OPEN_API_KEY);
                const rOversized = await harness.request('POST', '/webhooks/zalo', {
                    headers: { 'X-ZEvent-Signature': sOversized },
                    body: pOversized
                });
                assert.strictEqual(rOversized.status, 500, `Failed webhook DB write must surface HTTP 500, got ${rOversized.status}`);

                const oversizedSeed = `miniapp.review.result||${pOversized.timestamp}|${pOversized.version}|${sOversized}`;
                const oversizedHash = `ZWH_${crypto.createHash('sha256').update(oversizedSeed).digest('hex').slice(0, 48)}`;
                const leftoverLock = await query('SELECT key_hash FROM idempotency_keys WHERE key_hash = ?', [oversizedHash]);
                assert.strictEqual(leftoverLock.length, 0, 'Failed webhook execution must release unfinished dedup lock');

                // Simulate persisted dedup row across process restart -> still deduplicated
                const pFail = { event: 'user.revoke.consent', userId: 'z_fail_retry', timestamp: Date.now() };
                const sFail = generateZEventSignature(pFail, process.env.ZALO_OPEN_API_KEY);
                const dedupSeed = `user.revoke.consent|z_fail_retry|${pFail.timestamp}||${sFail}`;
                const expectedHash = `ZWH_${crypto.createHash('sha256').update(dedupSeed).digest('hex').slice(0, 48)}`;
                await query(
                    `INSERT INTO idempotency_keys (key_hash, actor_id, endpoint, response_status, response_body)
                     VALUES (?, 'zalo_webhook', 'ZALO_WEBHOOK_DEDUP', 200, NULL)`,
                    [expectedHash]
                );
                const rPersistedReplay = await zaloWebhookService.processZaloWebhookEvent(pFail, { signature: sFail });
                assert.strictEqual(rPersistedReplay.deduplicated, true, 'Persistent idempotency_keys row must deduplicate even without prior in-memory state');
            } finally {
                if (prevKey !== undefined) process.env.ZALO_OPEN_API_KEY = prevKey;
                else delete process.env.ZALO_OPEN_API_KEY;
            }
        });

        // ---------------------------------------------------------------------
        // H. Phase 1A Security Controls (revoked_tokens, case-insensitive getSlip, qr-session, check-in OUT, salary scoping, bank audit)
        // ---------------------------------------------------------------------
        await runCase('P1A-API-01', 'Phase 1A controls hold end-to-end against MySQL API layer', async () => {
            const w1Token = await harness.tokenFor('TEST_P1_W1');
            const ktToken = await harness.tokenFor('TEST_P1_KT');
            const sensitiveFields = [
                'luong_cb', 'phu_cap_an_trua', 'phu_cap_xang_xe', 'phu_cap_nha_o',
                'thuong_htcv', 'phu_cap_trach_nhiem', 'phu_cap_tiep_khach', 'custom_allowances',
                'bank_code', 'bank_name', 'bank_account_number', 'bank_account_name'
            ];

            // 1. Case-insensitive getSlip ownership
            const ownSlipLower = await harness.request('GET', '/payroll/slip?ma_nv=test_p1_w1&month=4&year=2096', { token: w1Token });
            assert.strictEqual(ownSlipLower.status, 200, `Lowercase self getSlip must succeed, got ${ownSlipLower.status}`);
            const otherSlip = await harness.request('GET', '/payroll/slip?ma_nv=test_p1_w2&month=4&year=2096', { token: w1Token });
            assert.strictEqual(otherSlip.status, 403, `Other employee getSlip must return 403, got ${otherSlip.status}`);

            // 2. /qr-session gated by attendance_edit
            const co = await harness.request('GET', '/company', { token: adminToken });
            const branchId = co.body?.data?.allowed_locations?.[0]?.id || 1;
            await harness.request('PUT', '/settings/accountant-permissions', {
                token: adminToken,
                body: { permissions: { attendance_edit: false, employee_view: true, payroll_view_all: false } }
            });
            const qrDeny = await harness.request('POST', '/attendance/qr-session', { token: ktToken, body: { branch_id: branchId } });
            assert.strictEqual(qrDeny.status, 403, `Accountant without attendance_edit must get 403 on qr-session, got ${qrDeny.status}`);

            // 3. Employee compensation & bank scoping without payroll_view_all
            const empListScoped = await harness.request('GET', '/employees', { token: ktToken });
            assert.strictEqual(empListScoped.status, 200);
            const scopedW1 = empListScoped.body.data.find((e) => e.ma_nv === 'TEST_P1_W1');
            assert(scopedW1, 'Expected TEST_P1_W1 in employee list');
            for (const f of sensitiveFields) {
                assert.strictEqual(f in scopedW1, false, `Expected ${f} stripped from /employees for accountant lacking payroll_view_all`);
            }
            const empDetailScoped = await harness.request('GET', '/employees/TEST_P1_W1', { token: ktToken });
            assert.strictEqual(empDetailScoped.status, 200);
            for (const f of sensitiveFields) {
                assert.strictEqual(f in empDetailScoped.body.data, false, `Expected ${f} stripped from /employees/:id`);
            }

            await harness.request('PUT', '/settings/accountant-permissions', {
                token: adminToken,
                body: { permissions: { attendance_edit: true, employee_view: true, payroll_view_all: true } }
            });
            const qrAllow = await harness.request('POST', '/attendance/qr-session', { token: ktToken, body: { branch_id: branchId } });
            assert.strictEqual(qrAllow.status, 200, `Accountant with attendance_edit must get 200 on qr-session, got ${qrAllow.status}`);
            const empDetailFull = await harness.request('GET', '/employees/TEST_P1_W1', { token: ktToken });
            assert.strictEqual(Number(empDetailFull.body.data.luong_cb), 10000000);

            // 4. POST /attendance/check-in rejects action_type OUT with 400 INVALID_ACTION_TYPE
            const ciOut = await harness.request('POST', '/attendance/check-in', {
                token: w1Token,
                body: { lat: 10.7, lng: 106.7, action_type: 'OUT', client_nonce: 'p1a_out_' + crypto.randomUUID() }
            });
            assert.strictEqual(ciOut.status, 400, `Expected 400 on check-in with action_type OUT, got ${ciOut.status}`);
            assert.strictEqual(ciOut.body.code, 'INVALID_ACTION_TYPE');

            // 5. PUT /account/bank-card records before/after audit diff + ip_address
            const bankRes = await harness.request('PUT', '/account/bank-card', {
                token: w1Token,
                body: { bank_code: 'VCB', bank_name: 'Vietcombank', bank_account_number: '001122334455', bank_account_name: 'PHASE1 WORKER ONE' }
            });
            assert.strictEqual(bankRes.status, 200);
            const bankAudit = await query(
                "SELECT details, ip_address FROM audit_logs WHERE actor_id = 'TEST_P1_W1' AND action = 'UPDATE_BANK_CARD' ORDER BY id DESC LIMIT 1"
            );
            assert(bankAudit.length === 1);
            const parsedAudit = JSON.parse(bankAudit[0].details);
            assert('before' in parsedAudit && parsedAudit.after?.bank_code === 'VCB');

            // 6. POST /logout persists 64-char SHA-256 hash into revoked_tokens (not idempotency_keys)
            const expectedHash = crypto.createHash('sha256').update(w1Token).digest('hex');
            const logoutRes = await harness.request('POST', '/logout', { token: w1Token, body: {} });
            assert.strictEqual(logoutRes.status, 200);
            const revRows = await query('SELECT token_hash, expires_at FROM revoked_tokens WHERE token_hash = ?', [expectedHash]);
            assert.strictEqual(revRows.length, 1, 'Expected revoked token persisted in revoked_tokens');
            assert.strictEqual(revRows[0].token_hash.length, 64);
            const afterLogout = await harness.request('GET', '/me', { token: w1Token });
            assert.strictEqual(afterLogout.status, 401);
            assert.strictEqual(afterLogout.body.code, 'TOKEN_REVOKED');
        });

        console.table(results);
        const failed = results.filter((r) => r.status === 'FAIL');
        if (failed.length > 0) {
            for (const f of failed) {
                console.error(`❌ [${f.id}] ${f.name}\n${f.detail}`);
            }
            process.exitCode = 1;
        }
    } finally {
        await harness.teardown({ closePool: true });
        process.exit(process.exitCode || 0);
    }
})();
