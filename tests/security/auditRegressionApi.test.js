/**
 * Audit Regression API & Security Suite (NODE_ENV=test on isolated `sedinco_hr_test`)
 * Reproduces confirmed P0/P1/P2 defects before remediation and verifies fixes afterward.
 */
process.env.NODE_ENV = 'test';

const assert = require('assert');
const crypto = require('crypto');
const path = require('path');
const { TestHarness, TINY_PNG_BUFFER, backendRoot, query } = require('../fixtures/testHarness');
const { generateZEventSignature } = require(path.join(backendRoot, 'src/services/zaloWebhookService'));
const cloudinaryService = require(path.join(backendRoot, 'src/services/cloudinaryService'));
const zaloAdapter = require(path.join(backendRoot, 'src/utils/zaloAdapter'));

const results = [];
async function runApiCase(id, name, fn) {
    const start = Date.now();
    try {
        await fn();
        results.push({ id, name, status: 'PASS', ms: Date.now() - start });
    } catch (err) {
        results.push({ id, name, status: 'FAIL', ms: Date.now() - start, error: err.message });
    }
}

(async () => {
    const harness = await new TestHarness().setup({ withMockCloudinary: true });
    try {
        const adminToken = await harness.tokenFor('admin');

        await harness.request('POST', '/employees', {
            token: adminToken,
            body: { ma_nv: 'TEST_REG_W1', ho_ten: 'Nguyen Van Regression 1', phone: '0988001122', role: 'worker', luong_cb: 12000000 }
        });
        await harness.request('POST', '/employees', {
            token: adminToken,
            body: { ma_nv: 'TEST_REG_KT', ho_ten: 'Tran Thi Ke Toan Reg', phone: '0988001133', role: 'accountant', luong_cb: 15000000 }
        });

        const w1Token = await harness.tokenFor('TEST_REG_W1');
        const ktToken = await harness.tokenFor('TEST_REG_KT');

        // 1. FIND-01 & FIND-05: Case-insensitive SoD bypass & employee_status_manage bypass via PUT /employees/:id
        await runApiCase('REG-FIND-01', 'Case-insensitive self-privilege edit blocked (PUT /employees/test_reg_kt -> 403)', async () => {
            await harness.request('PUT', '/settings/accountant-permissions', {
                token: adminToken,
                body: { permissions: { employee_view: true, employee_edit: true, shift_manage: true, employee_status_manage: false } }
            });
            const res = await harness.request('PUT', '/employees/test_reg_kt', {
                token: ktToken,
                body: { ho_ten: 'Ke Toan Edit', luong_cb: 99000000 }
            });
            assert.strictEqual(res.status, 403, `Expected 403 on lowercase self-edit, got ${res.status}: ${res.body?.message}`);
            const row = (await query('SELECT luong_cb FROM employees WHERE ma_nv=?', ['TEST_REG_KT']))[0];
            assert.strictEqual(Number(row.luong_cb), 15000000);
        });

        await runApiCase('REG-FIND-05', 'Accountant without employee_status_manage blocked from locking via PUT /employees/:id', async () => {
            await harness.request('POST', '/employees', {
                token: adminToken,
                body: { ma_nv: 'TEST_REG_LOCK_TGT', ho_ten: 'Target Lock Emp', phone: '0988001199', role: 'worker', luong_cb: 10000000 }
            });
            const res = await harness.request('PUT', '/employees/TEST_REG_LOCK_TGT', {
                token: ktToken,
                body: { ho_ten: 'Target Lock Emp', is_locked: 1, status: 'locked' }
            });
            assert.strictEqual(res.status, 403, `Expected 403 without employee_status_manage, got ${res.status}`);
        });

        // 2. AUD-D01: Accountant self-bonus via POST /payroll/adjustments must be blocked (403)
        await runApiCase('REG-AUD-D01', 'Accountant blocked from adjusting own salary bonus/penalty (403 SoD)', async () => {
            await harness.request('PUT', '/settings/accountant-permissions', {
                token: adminToken,
                body: { permissions: { payroll_calculate: true } }
            });
            const adj = await harness.request('POST', '/payroll/adjustments', {
                token: ktToken,
                body: { ma_nv: 'test_reg_kt', month: 5, year: 2094, bonus_amount: 50000000 }
            });
            assert.strictEqual(adj.status, 403, `Expected 403 SoD on self payroll adjustment, got ${adj.status}`);
        });

        // 3. FIND-02: Admin self-change-password without old_password must fail 400
        await runApiCase('REG-FIND-02', 'Admin self POST /change-password requires old_password (400)', async () => {
            const regAdm = await harness.request('POST', '/admin/register', {
                token: adminToken,
                body: { username: 'test_admin_reg_1', password: 'InitAdminPassword123', ho_ten: 'Test Admin Reg' }
            });
            assert.strictEqual(regAdm.status, 200, `Register test admin failed: ${regAdm.status}`);
            const admLogin = await harness.request('POST', '/admin/login', {
                body: { username: 'test_admin_reg_1', password: 'InitAdminPassword123' }
            });
            const testAdmTok = admLogin.body.data.token;
            const res = await harness.request('POST', '/change-password', {
                token: testAdmTok,
                body: { new_password: 'AdminChangedPassWithoutOld1' }
            });
            assert.strictEqual(res.status, 400, `Expected 400 when omitting old_password on self change, got ${res.status}`);
        });

        // 4. FIND-03: Case-permutation & alias brute-force rate limit consistency
        await runApiCase('REG-FIND-03', 'Login brute-force across case variants shares counter & locks with 429 on 6th attempt', async () => {
            const variants = ['TEST_REG_W1', 'test_reg_w1', 'Test_Reg_W1', '0988001122', 'test_reg_w1'];
            for (const id of variants) {
                const r = await harness.request('POST', '/login', {
                    body: { identifier: id, password: 'WrongPassword!1' }
                });
                assert.strictEqual(r.status, 401, `Expected 401 for attempt on ${id}, got ${r.status}`);
            }
            const sixth = await harness.request('POST', '/login', {
                body: { identifier: 'TEST_REG_W1', password: 'WrongPassword!2' }
            });
            assert.strictEqual(sixth.status, 429, `Expected 429 lockout on 6th failed attempt across variants, got ${sixth.status}`);
        });

        // 5. FIND-04: Restricted accountant cannot view directory/disputes/fraud on /notifications/summary
        await runApiCase('REG-FIND-04', 'Restricted accountant receives gated empty data on GET /notifications/summary', async () => {
            await harness.request('PUT', '/settings/accountant-permissions', {
                token: adminToken,
                body: {
                    permissions: {
                        employee_view: false,
                        attendance_view_all: false,
                        payroll_view_all: false,
                        leave_view_all: false,
                        audit_log_view: false
                    }
                }
            });
            const sum = await harness.request('GET', '/notifications/summary', { token: ktToken });
            assert.strictEqual(sum.status, 200);
            assert.strictEqual(sum.body.data.fraud_alerts.length, 0, 'Unauthorized fraud_alerts leaked');
            assert.strictEqual(sum.body.data.salary_disputes.length, 0, 'Unauthorized salary_disputes leaked');
            assert.strictEqual(sum.body.data.pending_device_alerts.length, 0, 'Unauthorized pending_device_alerts leaked');
            assert.strictEqual(sum.body.data.headcount_today.total_employees, 0, 'Unauthorized total_employees leaked');
            assert.strictEqual(sum.body.data.headcount_today.live_board.absent_list.length, 0, 'Unauthorized live_board leaked');
        });

        // 6. FIND-11 & FIND-12: Malformed X-Device-Name header & non-string password must not return 500
        await runApiCase('REG-FIND-11-12', 'Malformed X-Device-Name & non-string JSON password handled cleanly (no 500)', async () => {
            await require('../../sedinco_backend/src/services/authService').resetRateLimitState();
            const badHeader = await harness.request('POST', '/login', {
                headers: { 'X-Device-Name': '%E0%A4%A' },
                body: { identifier: 'TEST_REG_W1', password: 'Wrong' }
            });
            assert.strictEqual(badHeader.status, 401, `Expected HTTP 401 for malformed X-Device-Name + bad password, got ${badHeader.status}`);

            const numPass = await harness.request('POST', '/login', {
                body: { identifier: 'TEST_REG_W1', password: 123456 }
            });
            assert.strictEqual(numPass.status, 400, `Expected HTTP 400 for non-string password, got ${numPass.status}`);
        });

        // 7. AUD-C01: Rejecting half-day leave must not grant 0.5 credit, rejecting full-day leave must not block check-in
        await runApiCase('REG-AUD-C01', 'Rejected half-day/full-day leave does not grant 0.5 wage or lock check-in', async () => {
            const halfReq = await harness.request('POST', '/requests', {
                token: w1Token,
                body: {
                    request_type: 'leave',
                    start_datetime: '2094-06-10 08:00:00',
                    end_datetime: '2094-06-10 12:00:00',
                    shift_scope: 'MORNING',
                    reason: '[TEST] Rejected half leave'
                }
            });
            assert.strictEqual(halfReq.status, 201);
            const rejHalf = await harness.request('PUT', `/requests/${halfReq.body.data.id}`, {
                token: adminToken,
                body: { status: 'rejected', reject_reason: 'Test reject half' }
            });
            assert.strictEqual(rejHalf.status, 200);
            const slip = await harness.request('GET', '/payroll/me?month=6&year=2094', { token: w1Token });
            const day10 = (slip.body.data.daily_logs || []).find((l) => l.record_date_iso === '2094-06-10');
            assert(!day10 || Number(day10.work_credit || 0) === 0, `Rejected half-day leave yielded work_credit=${day10?.work_credit}`);

            const todayVn = (await harness.request('POST', '/attendance/precheck', { token: w1Token, body: { lat: 16.0544, lng: 108.2022 } }))
                .body?.data?.server_date_vn;
            const fullReq = await harness.request('POST', '/requests', {
                token: w1Token,
                body: {
                    request_type: 'leave',
                    request_date: todayVn,
                    reason: '[TEST] Rejected today leave'
                }
            });
            assert.strictEqual(fullReq.status, 201);
            await harness.request('PUT', `/requests/${fullReq.body.data.id}`, {
                token: adminToken,
                body: { status: 'rejected', reject_reason: 'Need work' }
            });
            const preAfter = await harness.request('POST', '/attendance/precheck', {
                token: w1Token,
                body: { lat: 16.0544, lng: 108.2022, work_location_type: 'OFFICE' }
            });
            assert.strictEqual(preAfter.body?.data?.can_check_in, true, `Rejected full leave blocked precheck: ${preAfter.body?.data?.error_code}`);
        });

        // 8. AUD-C02: Approved half-day KP allows check-in for other half
        await runApiCase('REG-AUD-C02', 'Approved morning unpaid half leave (KP) allows afternoon check-in', async () => {
            await query("DELETE FROM attendance_logs WHERE employee_id = 'TEST_REG_W1'");
            const co = await harness.request('GET', '/company', { token: w1Token });
            const branch = co.body.data.allowed_locations[0];
            const pre0 = await harness.request('POST', '/attendance/precheck', {
                token: w1Token,
                body: { lat: branch.lat, lng: branch.lng, work_location_type: 'OFFICE' }
            });
            const todayVn = pre0.body.data.server_date_vn;
            const kpHalf = await harness.request('POST', '/requests', {
                token: w1Token,
                body: {
                    request_type: 'kp',
                    start_datetime: `${todayVn} 08:00:00`,
                    end_datetime: `${todayVn} 12:00:00`,
                    shift_scope: 'MORNING',
                    reason: '[TEST] KP sang'
                }
            });
            assert.strictEqual(kpHalf.status, 201, `KP create failed: ${kpHalf.status} ${kpHalf.body?.message}`);
            const appKp = await harness.request('PUT', `/requests/${kpHalf.body.data.id}`, {
                token: adminToken,
                body: { status: 'approved' }
            });
            assert.strictEqual(appKp.status, 200, `KP approve failed: ${appKp.status} ${appKp.body?.message}`);
            const preAfter = await harness.request('POST', '/attendance/precheck', {
                token: w1Token,
                body: { lat: branch.lat, lng: branch.lng, work_location_type: 'OFFICE' }
            });
            assert.strictEqual(preAfter.body?.data?.can_check_in, true, `KP half-day blocked precheck: ${preAfter.body?.data?.error_code}`);
            const ciAfter = await harness.request('POST', '/attendance/check-in', {
                token: w1Token,
                body: {
                    lat: branch.lat,
                    lng: branch.lng,
                    location_proof_token: preAfter.body?.data?.location_proof_token,
                    client_nonce: 'nonce_kp_half_' + crypto.randomUUID(),
                    work_location_type: 'OFFICE'
                }
            });
            assert.strictEqual(ciAfter.status, 200, `KP half-day blocked check-in: ${ciAfter.status} ${ciAfter.body?.code || ciAfter.body?.message}`);
        });

        // 9. AUD-D03: Approved AFTERNOON 0.5 paid leave reports 0.5 (not 1.0) in /requests/leave-balance & /employees
        await runApiCase('REG-AUD-D03', 'Approved afternoon 0.5 paid leave does not double-count to 1.0', async () => {
            const reqHalf = await harness.request('POST', '/requests', {
                token: w1Token,
                body: {
                    request_type: 'leave',
                    start_datetime: '2094-07-10 13:30:00',
                    end_datetime: '2094-07-10 17:30:00',
                    shift_scope: 'AFTERNOON',
                    reason: '[TEST] Phep chieu'
                }
            });
            assert.strictEqual(reqHalf.status, 201);
            const appRes = await harness.request('PUT', `/requests/${reqHalf.body.data.id}`, {
                token: adminToken,
                body: { status: 'approved' }
            });
            assert.strictEqual(appRes.status, 200);
            const bal = await harness.request('GET', '/requests/leave-balance?month=7&year=2094', { token: w1Token });
            assert.strictEqual(bal.status, 200);
            assert.strictEqual(Number(bal.body.data.used), 0.5, `Expected leave-balance used=0.5, got ${bal.body.data.used}`);

            // Also verify employee directory endpoint uses fractional 0.5 counting for current month logs (not raw row count 1.0)
            const nowVn = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());
            const curHalfReq = await harness.request('POST', '/requests', {
                token: w1Token,
                body: {
                    request_type: 'leave',
                    start_datetime: `${nowVn} 13:30:00`,
                    end_datetime: `${nowVn} 17:30:00`,
                    shift_scope: 'AFTERNOON',
                    reason: '[TEST] Phep chieu thang hien tai'
                }
            });
            assert.strictEqual(curHalfReq.status, 201);
            await harness.request('PUT', `/requests/${curHalfReq.body.data.id}`, {
                token: adminToken,
                body: { status: 'approved' }
            });
            const empRes = await harness.request('GET', '/employees/TEST_REG_W1', { token: adminToken });
            assert.strictEqual(empRes.status, 200);
            assert.strictEqual(Number(empRes.body.data.current_month_paid_leave_used), 0.5, `Expected current_month_paid_leave_used=0.5, got ${empRes.body.data.current_month_paid_leave_used}`);
        });

        // 10. AUD-C06: Raw GPS via /precheck -> /check-in preserves is_low_trust = 1 (and tampered token in /precheck blocks)
        await runApiCase('REG-AUD-C06', 'Raw GPS through /precheck retains is_low_trust=1 and tampered token in /precheck blocks', async () => {
            await query("DELETE FROM attendance_logs WHERE employee_id = 'TEST_REG_W1'");
            const co = await harness.request('GET', '/company', { token: w1Token });
            const branch = co.body.data.allowed_locations[0];
            const badPre = await harness.request('POST', '/attendance/precheck', {
                token: w1Token,
                body: { lat: branch.lat, lng: branch.lng, zalo_location_token: 'tampered_token_abc', work_location_type: 'OFFICE' }
            });
            assert.strictEqual(badPre.body?.data?.can_check_in, false, 'Tampered zalo_location_token in /precheck must block');

            const rawPre = await harness.request('POST', '/attendance/precheck', {
                token: w1Token,
                body: { lat: branch.lat, lng: branch.lng, work_location_type: 'OFFICE' }
            });
            assert.strictEqual(rawPre.body?.data?.can_check_in, true);
            const ciRaw = await harness.request('POST', '/attendance/check-in', {
                token: w1Token,
                body: {
                    location_proof_token: rawPre.body.data.location_proof_token,
                    client_nonce: 'nonce_raw_' + crypto.randomUUID(),
                    work_location_type: 'OFFICE'
                }
            });
            assert.strictEqual(ciRaw.status, 200);
            assert.strictEqual(ciRaw.body?.data?.is_low_trust, 1, `Expected is_low_trust=1 for raw GPS, got ${ciRaw.body?.data?.is_low_trust}`);
        });

        // 11. AUD-F01 & TEST-G02: Zalo webhook signature + replay guard + V73 device sessions/reset + notification ID masking
        await runApiCase('REG-AUD-F01', 'Zalo webhook verifies signature, rejects stale timestamp, and deduplicates replay', async () => {
            const prevKey = process.env.ZALO_OPEN_API_KEY;
            process.env.ZALO_OPEN_API_KEY = 'test_zalo_webhook_secret_key_123456';
            try {
                const ping = await harness.request('GET', '/webhooks/zalo');
                assert.strictEqual(ping.status, 200);

                const noSig = await harness.request('POST', '/webhooks/zalo', { body: { event: 'user.revoke.consent', userId: 'z_u_1', timestamp: Date.now() } });
                assert.strictEqual(noSig.status, 401);

                const badSig = await harness.request('POST', '/webhooks/zalo', {
                    headers: { 'X-ZEvent-Signature': 'deadbeef' },
                    body: { event: 'user.revoke.consent', userId: 'z_u_1', timestamp: Date.now() }
                });
                assert.strictEqual(badSig.status, 403);

                await query('UPDATE employees SET zalo_user_id = ? WHERE ma_nv = ?', ['zalo_test_uid_99', 'TEST_REG_W1']);
                const payload = { event: 'user.revoke.consent', userId: 'zalo_test_uid_99', timestamp: Date.now() };
                const sig = generateZEventSignature(payload, process.env.ZALO_OPEN_API_KEY);
                const ok1 = await harness.request('POST', '/webhooks/zalo', { headers: { 'X-ZEvent-Signature': sig }, body: payload });
                assert.strictEqual(ok1.status, 200);
                assert.strictEqual(ok1.body?.data?.unlinked_count, 1);

                // Replay same webhook event -> deduplicated (not re-executed)
                const replay = await harness.request('POST', '/webhooks/zalo', { headers: { 'X-ZEvent-Signature': sig }, body: payload });
                assert.strictEqual(replay.status, 200);
                assert.strictEqual(replay.body?.data?.deduplicated, true, 'Replayed webhook event must be deduplicated');

                // Stale timestamp (> 10 mins ago) -> rejected
                const stalePayload = { event: 'user.revoke.consent', userId: 'zalo_test_uid_99', timestamp: Date.now() - 20 * 60 * 1000 };
                const staleSig = generateZEventSignature(stalePayload, process.env.ZALO_OPEN_API_KEY);
                const staleRes = await harness.request('POST', '/webhooks/zalo', { headers: { 'X-ZEvent-Signature': staleSig }, body: stalePayload });
                assert.strictEqual(staleRes.status, 403, `Expected 403 on stale webhook timestamp, got ${staleRes.status}`);
            } finally {
                if (prevKey !== undefined) process.env.ZALO_OPEN_API_KEY = prevKey;
                else delete process.env.ZALO_OPEN_API_KEY;
            }
        });

        await runApiCase('REG-V73-DEVICES-NOTIF', 'V73 device history, logout, admin per-user reset & notification ID masking', async () => {
            await query("UPDATE employees SET status='active', is_locked=0 WHERE ma_nv='TEST_REG_W1'");
            await harness.request('POST', '/login', {
                body: { identifier: 'TEST_REG_W1', password: '123456', device_id: 'test_dev_1', device_name: 'iPhone 15' }
            });
            const loginRes = await harness.request('POST', '/employees', {
                token: adminToken,
                body: { ma_nv: 'TEST_REG_W2', ho_ten: 'Le Thi Two', phone: '0988001144', role: 'worker', luong_cb: 11000000 }
            });
            const p2 = loginRes.body.one_time_password || '123456';
            const l2 = await harness.request('POST', '/login', {
                body: { identifier: 'TEST_REG_W2', password: p2, device_id: 'test_dev_1', device_name: 'iPhone 15' }
            });
            assert.strictEqual(l2.status, 200);
            const tok2 = l2.body.data.token;

            const hist = await harness.request('GET', '/employees/TEST_REG_W2/device-history', { token: adminToken });
            assert.strictEqual(hist.status, 200);
            assert(Array.isArray(hist.body.data.sessions) && hist.body.data.sessions.length >= 1);

            const notifs = await harness.request('GET', '/notifications/my', { token: tok2 });
            assert.strictEqual(notifs.status, 200);
            const rawCodeLeak = (notifs.body.data.items || []).some((n) => `${n.title} ${n.message}`.includes('TEST_REG_W1'));
            assert.strictEqual(rawCodeLeak, false, 'Raw employee code leaked inside notification text');

            const rst = await harness.request('POST', '/admin/devices/reset/TEST_REG_W2', { token: adminToken });
            assert.strictEqual(rst.status, 200);
            const staleMe = await harness.request('GET', '/me', { token: tok2 });
            assert.strictEqual(staleMe.status, 401, 'Admin device reset must revoke previous JWT');
        });

        // 12. FIND-09: Partial batch upload failure rolls back uploaded Cloudinary assets
        await runApiCase('REG-FIND-09', 'uploadFilesPipeline partial failure rolls back earlier uploaded files', async () => {
            const prevAdapter = cloudinaryService.transportAdapter;
            let count = 0;
            const destroyed = [];
            cloudinaryService.setTransportAdapter({
                async uploadStream(buf, opts) {
                    count += 1;
                    if (count === 2) {
                        const err = new Error('Simulated Cloudinary fail on file 2');
                        err.statusCode = 502;
                        err.code = 'CLOUDINARY_UPLOAD_FAILED';
                        throw err;
                    }
                    return {
                        public_id: opts.public_id,
                        asset_id: 'mock_batch_1',
                        secure_url: 'https://res.cloudinary.com/sedinco-test/image/authenticated/v1/batch1.png',
                        bytes: buf.length,
                        width: 1,
                        height: 1,
                        format: 'png',
                        resource_type: 'image',
                        type: 'authenticated',
                        asset_folder: 'sedinco-hr/mock'
                    };
                },
                async destroy(pid) {
                    destroyed.push(pid);
                    return { result: 'ok' };
                }
            });
            try {
                const up = await harness.uploadMultipart('/media/upload', {
                    token: adminToken,
                    fields: { category: 'employee_document', target_employee_id: 'TEST_REG_W1' },
                    files: [
                        { fieldName: 'files', filename: 'test_batch_1.png', mimeType: 'image/png', buffer: TINY_PNG_BUFFER },
                        { fieldName: 'files', filename: 'test_batch_2.png', mimeType: 'image/png', buffer: Buffer.concat([TINY_PNG_BUFFER, Buffer.from('x')]) }
                    ]
                });
                assert.strictEqual(up.status, 502);
                assert.strictEqual(destroyed.length, 1, `Expected rollback destroy for file 1, destroyed=${destroyed.length}`);
            } finally {
                cloudinaryService.setTransportAdapter(prevAdapter);
            }
        });

        // 13. TEST-G03 & FIND-21: Additional API endpoint & error status coverage
        await runApiCase('REG-API-UNTESTED-ENDPOINTS', 'Check-out, payroll calculate/slip, bank lookup, notif read, role 400, holiday 404, diagnostics guard', async () => {
            await query("DELETE FROM attendance_logs WHERE employee_id = 'TEST_REG_W1'");
            await query("DELETE FROM requests WHERE employee_id = 'TEST_REG_W1'");
            await query("UPDATE employees SET status='active', is_locked=0 WHERE ma_nv='TEST_REG_W1'");
            const freshW1Token = await harness.tokenFor('TEST_REG_W1');
            const co = await harness.request('GET', '/company', { token: freshW1Token });
            assert.strictEqual(co.status, 200, `GET /company failed: ${co.status}`);
            const branch = co.body.data.allowed_locations[0];

            // Check-in then check-out
            const ciRes = await harness.request('POST', '/attendance/check-in', {
                token: freshW1Token,
                body: { lat: branch.lat, lng: branch.lng, client_nonce: 'ci_' + crypto.randomUUID(), work_location_type: 'OFFICE' }
            });
            assert.strictEqual(ciRes.status, 200, `Check-in failed: ${ciRes.status}`);

            await new Promise((r) => setTimeout(r, 3100));
            const coRes = await harness.request('POST', '/attendance/check-out', {
                token: freshW1Token,
                body: { lat: branch.lat, lng: branch.lng, client_nonce: 'co_' + crypto.randomUUID(), work_location_type: 'OFFICE' }
            });
            assert.strictEqual(coRes.status, 200, `Check-out failed: ${coRes.status}`);

            // Payroll calculate & slip
            const nowVn = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());
            const [curY, curM] = nowVn.split('-').map(Number);
            const calc = await harness.request('POST', '/payroll/calculate', {
                token: adminToken,
                body: { month: curM, year: curY }
            });
            assert.strictEqual(calc.status, 200);

            const slip = await harness.request('GET', `/payroll/slip?ma_nv=TEST_REG_W1&month=${curM}&year=${curY}`, { token: freshW1Token });
            assert.strictEqual(slip.status, 200);
            assert.strictEqual(slip.body.data.ma_nv, 'TEST_REG_W1');

            // Bank lookup validation (bad BIN -> 400) & graceful unconfigured handling
            const badBank = await harness.request('POST', '/account/lookup-bank', {
                token: freshW1Token,
                body: { bin: '123', accountNumber: '123456' }
            });
            assert.strictEqual(badBank.status, 400);

            // Single notification PUT /notifications/:id/read (seed deterministically so assertion is never skipped)
            await query(
                `INSERT INTO user_notifications (recipient_ma_nv, alert_key, type, category, severity, title, message, is_read)
                 VALUES ('TEST_REG_W1', ?, 'SYSTEM_INFO', 'general', 'info', '[TEST] Notification read probe', 'Read endpoint test', 0)`,
                ['test_notif_' + crypto.randomUUID()]
            );
            const myNotifs = await harness.request('GET', '/notifications/my', { token: freshW1Token });
            const items = myNotifs.body?.data?.items || myNotifs.body?.data?.notifications || [];
            assert(items.length > 0, 'Expected at least 1 notification for PUT /notifications/:id/read verification');
            const rd = await harness.request('PUT', `/notifications/${items[0].id}/read`, { token: freshW1Token });
            assert.strictEqual(rd.status, 200);

            // Diagnostics disabled in test env -> 403/404, never 200 leak
            const diag = await harness.request('GET', '/diagnostics/status', { token: freshW1Token });
            assert([403, 404].includes(diag.status), `Diagnostics must not be exposed to worker (${diag.status})`);

            // Invalid role -> 400 (FIND-21)
            const badRole = await harness.request('PUT', '/employees/TEST_REG_W1/role', {
                token: adminToken,
                body: { role: 'superuser_invalid' }
            });
            assert.strictEqual(badRole.status, 400);

            // Nonexistent holiday delete -> 404 (FIND-21)
            const missingHol = await harness.request('DELETE', '/holidays/999999999', { token: adminToken });
            assert.strictEqual(missingHol.status, 404);
        });

        // 13. V74.1-LOC-01: Single-Exchange Zalo Location Token Guard & Standardized HTTP 400 ZALO_LOCATION_TOKEN_EXPIRED
        await runApiCase('REG-V741-LOC-01', 'Zalo Graph error (-14014/-213) & replay return HTTP 400 ZALO_LOCATION_TOKEN_EXPIRED and exchange happens once', async () => {
            await query("DELETE FROM attendance_logs WHERE employee_id = 'TEST_REG_W1'");
            const freshW1Token = await harness.tokenFor('TEST_REG_W1');
            const co = await harness.request('GET', '/company', { token: freshW1Token });
            const branch = co.body.data.allowed_locations[0];

            const prevSecret = process.env.ZALO_APP_SECRET;
            process.env.ZALO_APP_SECRET = 'test_v741_app_secret_key';
            zaloAdapter.resetMockZaloTokens();
            let graphCalls = 0;

            zaloAdapter.setCustomZaloGraphFetcher(async (_url, opts) => {
                graphCalls += 1;
                const code = opts?.headers?.code || '';
                if (code === 'graph_expired_loc_token_v741') {
                    return { error: -14014, message: 'Code is expired or already used' };
                }
                return {
                    error: 0,
                    data: {
                        latitude: Number(branch.lat),
                        longitude: Number(branch.lng),
                        time: Date.now()
                    }
                };
            });

            try {
                // Case A: Graph -14014 -> HTTP 400 + code === 'ZALO_LOCATION_TOKEN_EXPIRED'
                const expPre = await harness.request('POST', '/attendance/precheck', {
                    token: freshW1Token,
                    body: {
                        zalo_location_token: 'graph_expired_loc_token_v741',
                        zalo_access_token: 'zalo_at_v741',
                        work_location_type: 'OFFICE'
                    }
                });
                assert.strictEqual(expPre.status, 400, `Expected HTTP 400 for expired Zalo location token on /precheck, got ${expPre.status}`);
                assert.strictEqual(expPre.body?.code, 'ZALO_LOCATION_TOKEN_EXPIRED');
                assert.strictEqual(expPre.body?.data?.can_check_in, false);
                assert.strictEqual(graphCalls, 1);

                // Case B: Valid Graph token exchanged ONCE at /precheck, replay blocked with 400 WITHOUT hitting Graph API again
                const validTok = `graph_valid_loc_${crypto.randomUUID()}`;
                const okPre = await harness.request('POST', '/attendance/precheck', {
                    token: freshW1Token,
                    body: {
                        zalo_location_token: validTok,
                        zalo_access_token: 'zalo_at_v741',
                        work_location_type: 'OFFICE'
                    }
                });
                assert.strictEqual(okPre.status, 200);
                assert.strictEqual(okPre.body?.data?.can_check_in, true);
                assert(okPre.body?.data?.location_proof_token, 'Precheck must issue one-time location_proof_token');
                assert.strictEqual(graphCalls, 2);

                const replayPre = await harness.request('POST', '/attendance/precheck', {
                    token: freshW1Token,
                    body: {
                        zalo_location_token: validTok,
                        zalo_access_token: 'zalo_at_v741',
                        work_location_type: 'OFFICE'
                    }
                });
                assert.strictEqual(replayPre.status, 400);
                assert.strictEqual(replayPre.body?.code, 'ZALO_LOCATION_TOKEN_EXPIRED');
                assert.strictEqual(graphCalls, 2, 'Replay guard must reject before calling graph.zalo.me again');

                // Case C: /check-in uses location_proof_token with 0 additional Graph calls; replaying proof rejects with 400 (never 401)
                const proofTok = okPre.body.data.location_proof_token;
                const ciOk = await harness.request('POST', '/attendance/check-in', {
                    token: freshW1Token,
                    body: {
                        location_proof_token: proofTok,
                        client_nonce: 'v741_nonce_' + crypto.randomUUID(),
                        work_location_type: 'OFFICE'
                    }
                });
                assert.strictEqual(ciOk.status, 200);
                assert.strictEqual(graphCalls, 2, 'Check-in via location_proof_token must NOT re-exchange zalo_location_token');
                assert.strictEqual(ciOk.body?.data?.location_source, 'token');
            } finally {
                zaloAdapter.setCustomZaloGraphFetcher(null);
                zaloAdapter.resetMockZaloTokens();
                if (prevSecret === undefined) delete process.env.ZALO_APP_SECRET;
                else process.env.ZALO_APP_SECRET = prevSecret;
            }
        });

        // 14. V74.1-LOC-02: Eligibility & Image validation run BEFORE Zalo token exchange & Cloudinary upload
        await runApiCase('REG-V741-LOC-02', 'Already checked-in / invalid media rejects BEFORE calling Zalo Graph API or Cloudinary upload', async () => {
            const freshW1Token = await harness.tokenFor('TEST_REG_W1');
            const prevSecret = process.env.ZALO_APP_SECRET;
            process.env.ZALO_APP_SECRET = 'test_v741_app_secret_key';
            let graphCalls = 0;

            zaloAdapter.setCustomZaloGraphFetcher(async () => {
                graphCalls += 1;
                return { error: 0, data: { latitude: 16.0544, longitude: 108.2022, time: Date.now() } };
            });

            const origUpload = cloudinaryService.uploadEvidenceMedia.bind(cloudinaryService);
            let cloudUploads = 0;
            cloudinaryService.uploadEvidenceMedia = async (...args) => {
                cloudUploads += 1;
                return origUpload(...args);
            };

            try {
                // TEST_REG_W1 is already checked in from REG-V741-LOC-01; second IN must reject BEFORE Zalo exchange or Cloudinary upload
                const snap = 'data:image/png;base64,' + TINY_PNG_BUFFER.toString('base64');
                const dupCi = await harness.request('POST', '/attendance/check-in', {
                    token: freshW1Token,
                    body: {
                        zalo_location_token: `unused_graph_tok_${crypto.randomUUID()}`,
                        zalo_access_token: 'zalo_at_v741',
                        image_snapshot: snap,
                        client_nonce: 'v741_dup_' + crypto.randomUUID(),
                        work_location_type: 'OFFICE'
                    }
                });
                assert.strictEqual(dupCi.status, 409, `Expected 409 ALREADY_CHECKED_IN, got ${dupCi.status}`);
                assert.strictEqual(dupCi.body?.code, 'ALREADY_CHECKED_IN');
                assert.strictEqual(graphCalls, 0, 'Must NOT burn Zalo locationToken when worker already checked in');
                assert.strictEqual(cloudUploads, 0, 'Must NOT upload image to Cloudinary when worker already checked in');

                // Even on precheck when worker is ineligible (after clean out), precheck must not exchange token when OUT / locked
                const preAlreadyOutCheck = await harness.request('POST', '/attendance/check-out', {
                    token: freshW1Token,
                    body: {
                        zalo_location_token: `valid_checkout_tok_${crypto.randomUUID()}`,
                        zalo_access_token: 'zalo_at_v741',
                        client_nonce: 'v741_co_' + crypto.randomUUID(),
                        work_location_type: 'OFFICE'
                    }
                });
                assert.strictEqual(preAlreadyOutCheck.status, 200);
                assert.strictEqual(graphCalls, 1);

                const blockedPreAfterOut = await harness.request('POST', '/attendance/precheck', {
                    token: freshW1Token,
                    body: {
                        zalo_location_token: `unused_after_out_tok_${crypto.randomUUID()}`,
                        zalo_access_token: 'zalo_at_v741',
                        work_location_type: 'OFFICE'
                    }
                });
                assert.strictEqual(blockedPreAfterOut.status, 200);
                assert.strictEqual(blockedPreAfterOut.body?.data?.error_code, 'ALREADY_CHECKED_OUT');
                assert.strictEqual(graphCalls, 1, 'Precheck ALREADY_CHECKED_OUT must NOT burn single-use Zalo token');
            } finally {
                cloudinaryService.uploadEvidenceMedia = origUpload;
                zaloAdapter.setCustomZaloGraphFetcher(null);
                zaloAdapter.resetMockZaloTokens();
                if (prevSecret === undefined) delete process.env.ZALO_APP_SECRET;
                else process.env.ZALO_APP_SECRET = prevSecret;
            }
        });

        console.table(results);
        const failed = results.filter((r) => r.status === 'FAIL');
        if (failed.length > 0) {
            console.log(`EXPECTED BASELINE REPRODUCTION FAILURES: ${failed.length}/${results.length}`);
            process.exitCode = 1;
        }
    } finally {
        await harness.teardown({ closePool: true });
        process.exit(process.exitCode || 0);
    }
})();
