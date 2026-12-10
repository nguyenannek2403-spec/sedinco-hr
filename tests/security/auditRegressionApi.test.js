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

        // 10. V75 Attendance GPS / Wi-Fi Precheck & Check-in (Replaces old token-downgrade check)
        await runApiCase('REG-AUD-C06', 'V75 GPS/Wi-Fi precheck -> check-in succeeds inside geofence & blocks outside geofence without Wi-Fi', async () => {
            await query("DELETE FROM attendance_logs WHERE employee_id = 'TEST_REG_W1'");
            const co = await harness.request('GET', '/company', { token: w1Token });
            const branch = co.body.data.allowed_locations[0];
            const farPre = await harness.request('POST', '/attendance/precheck', {
                token: w1Token,
                body: { lat: 10.7769, lng: 106.7009, work_location_type: 'OFFICE' }
            });
            assert.strictEqual(farPre.body?.data?.can_check_in, false, 'Out-of-geofence without Wi-Fi in /precheck must block');
            assert.strictEqual(farPre.body?.data?.error_code, 'OUT_OF_GEOFENCE');

            const gpsPre = await harness.request('POST', '/attendance/precheck', {
                token: w1Token,
                body: { lat: branch.lat, lng: branch.lng, work_location_type: 'OFFICE' }
            });
            assert.strictEqual(gpsPre.body?.data?.can_check_in, true);
            const ciGps = await harness.request('POST', '/attendance/check-in', {
                token: w1Token,
                body: {
                    lat: branch.lat,
                    lng: branch.lng,
                    client_nonce: 'nonce_gps_' + crypto.randomUUID(),
                    work_location_type: 'OFFICE'
                }
            });
            assert.strictEqual(ciGps.status, 200);
            assert.strictEqual(ciGps.body?.data?.location_source, 'gps');
            assert.strictEqual(ciGps.body?.data?.is_low_trust, 0);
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

        // 13. V75 Testcase 1 & 2: Admin configures GPS & Wi-Fi -> Worker checks in/out via GPS or company Wi-Fi with zero token expiration errors
        await runApiCase('REG-V75-E2E-GPS-WIFI', 'Admin saves GPS & Wi-Fi; worker checks in/out cleanly via GPS radius or company Wi-Fi', async () => {
            await query("DELETE FROM attendance_logs WHERE employee_id = 'TEST_REG_W1'");
            const freshW1Token = await harness.tokenFor('TEST_REG_W1');
            const origCompany = await harness.request('GET', '/company', { token: adminToken });
            const prevLocations = origCompany.body?.data?.allowed_locations || [];
            const prevWhitelist = origCompany.body?.data?.office_ip_whitelist || '';

            try {
                // Admin saves branch GPS coordinates + radius via PUT /company
                const branch = prevLocations[0] || { id: 'loc_hq_1', name: 'Trụ sở chính Đà Nẵng', lat: 16.0544, lng: 108.2022, radius: 500 };
                const saveLocRes = await harness.request('PUT', '/company', {
                    token: adminToken,
                    body: {
                        allowed_locations: [{ ...branch, lat: 16.0544, lng: 108.2022, radius: 300 }],
                        office_ip_whitelist: ''
                    }
                });
                assert.strictEqual(saveLocRes.status, 200, `Admin save GPS failed: ${saveLocRes.status}`);

                // Worker inside GPS radius checks IN cleanly without any Zalo token
                const ciGps = await harness.request('POST', '/attendance/check-in', {
                    token: freshW1Token,
                    body: {
                        lat: 16.0544,
                        lng: 108.2022,
                        client_nonce: 'v75_gps_in_' + crypto.randomUUID(),
                        work_location_type: 'OFFICE'
                    }
                });
                assert.strictEqual(ciGps.status, 200, `Worker GPS check-in failed: ${ciGps.status} ${ciGps.body?.message}`);
                assert.strictEqual(ciGps.body?.data?.location_source, 'gps');

                // Admin saves current company Wi-Fi IP via /company/save-wifi-ip
                const saveWifiRes = await harness.request('POST', '/company/save-wifi-ip', {
                    token: adminToken,
                    body: {}
                });
                assert.strictEqual(saveWifiRes.status, 200, `Admin save Wi-Fi failed: ${saveWifiRes.status}`);
                assert(saveWifiRes.body?.saved_ip, 'Expected saved_ip from /company/save-wifi-ip');

                // Worker outside GPS (HCMC coords or no GPS) checks OUT using company Wi-Fi IP seamlessly
                const preWifi = await harness.request('POST', '/attendance/precheck', {
                    token: freshW1Token,
                    body: { lat: 10.7769, lng: 106.7009, work_location_type: 'OFFICE' }
                });
                assert.strictEqual(preWifi.status, 200);
                assert.strictEqual(preWifi.body?.data?.can_check_in, true);
                assert.strictEqual(preWifi.body?.data?.matched_wifi, true);

                const coWifi = await harness.request('POST', '/attendance/check-out', {
                    token: freshW1Token,
                    body: {
                        lat: 10.7769,
                        lng: 106.7009,
                        client_nonce: 'v75_wifi_out_' + crypto.randomUUID(),
                        work_location_type: 'OFFICE'
                    }
                });
                assert.strictEqual(coWifi.status, 200, `Worker Wi-Fi check-out failed: ${coWifi.status} ${coWifi.body?.message}`);
                assert.strictEqual(coWifi.body?.data?.location_source, 'wifi');
            } finally {
                await harness.request('PUT', '/company', {
                    token: adminToken,
                    body: {
                        allowed_locations: prevLocations,
                        office_ip_whitelist: prevWhitelist
                    }
                });
            }
        });

        // 14. V75 Testcase 3 & 4: Persistent 365d session + Logout/Admin-Reset revocation & Bell-only Shared-Device notice (No Popup, Full Name Only)
        await runApiCase('REG-V75-E2E-PERSISTENT-BELL', '365d persistent login revoked only on logout or admin device reset; shared device sends bell-only full-name alert', async () => {
            await query("DELETE FROM user_notifications WHERE recipient_ma_nv IN ('TEST_V75_A', 'TEST_V75_B') OR target_ma_nv IN ('TEST_V75_A', 'TEST_V75_B')");
            await query("DELETE FROM user_device_sessions WHERE user_id IN ('TEST_V75_A', 'TEST_V75_B')");
            await query("DELETE FROM user_device_logs WHERE employee_id IN ('TEST_V75_A', 'TEST_V75_B')");
            await query("DELETE FROM attendance_logs WHERE employee_id IN ('TEST_V75_A', 'TEST_V75_B')");
            await query("DELETE FROM employees WHERE ma_nv IN ('TEST_V75_A', 'TEST_V75_B')");

            const crA = await harness.request('POST', '/employees', {
                token: adminToken,
                body: { ma_nv: 'TEST_V75_A', ho_ten: 'Nguyen Van An V75', phone: '0977551101', role: 'worker', luong_cb: 10000000 }
            });
            assert.strictEqual(crA.status, 201);
            const passA = crA.body?.one_time_password || '123456';

            const crB = await harness.request('POST', '/employees', {
                token: adminToken,
                body: { ma_nv: 'TEST_V75_B', ho_ten: 'Tran Thi Binh V75', phone: '0977551102', role: 'worker', luong_cb: 10000000 }
            });
            assert.strictEqual(crB.status, 201);
            const passB = crB.body?.one_time_password || '123456';

            const sharedDevId = 'dev_v75_shared_' + crypto.randomUUID().slice(0, 12);

            const loginA1 = await harness.request('POST', '/login', {
                body: { identifier: '0977551101', password: passA, device_id: sharedDevId, device_name: 'iPhone 15 Pro' }
            });
            assert.strictEqual(loginA1.status, 200, `Login A1 failed: ${loginA1.status} ${loginA1.body?.message}`);
            const tokA1 = loginA1.body?.data?.token;
            assert(tokA1, 'Expected JWT token on login A1');
            assert.strictEqual(loginA1.body?.device_warning, null, 'V75 must not emit popup device_warning on login');

            // Verify 365d JWT TTL
            const jwtPayload = JSON.parse(Buffer.from(tokA1.split('.')[1], 'base64url').toString('utf8'));
            const ttlSec = Number(jwtPayload.exp) - Math.floor(Date.now() / 1000);
            assert(ttlSec >= 364 * 86400, `Expected ~365d persistent JWT TTL, got ${ttlSec}s`);

            // Second session login for A (simulates second device or re-open)
            const loginA2 = await harness.request('POST', '/login', {
                body: { identifier: '0977551101', password: passA, device_id: 'dev_v75_second_' + crypto.randomUUID().slice(0, 8), device_name: 'Samsung S24' }
            });
            assert.strictEqual(loginA2.status, 200, `Login A2 failed: ${loginA2.status}`);
            const tokA2 = loginA2.body?.data?.token;

            // Repeated /me hydration works seamlessly without rotating/expiring token
            const me1 = await harness.request('GET', '/me', { token: tokA1 });
            const me2 = await harness.request('GET', '/me', { token: tokA1 });
            assert.strictEqual(me1.status, 200);
            assert.strictEqual(me2.status, 200);

            // Employee B logs in on the SAME sharedDevId -> no blocking, no popup, gentle bell notice for B with A's full name only!
            const loginB = await harness.request('POST', '/login', {
                body: { identifier: '0977551102', password: passB, device_id: sharedDevId, device_name: 'iPhone 15 Pro' }
            });
            assert.strictEqual(loginB.status, 200, `Login B failed: ${loginB.status}`);
            assert.strictEqual(loginB.body?.device_warning, null, 'Shared device login must NOT trigger popup');
            const tokB = loginB.body?.data?.token;

            const co = await harness.request('GET', '/company', { token: tokB });
            const branch = co.body.data.allowed_locations[0];
            const ciB = await harness.request('POST', '/attendance/check-in', {
                token: tokB,
                body: {
                    lat: branch.lat,
                    lng: branch.lng,
                    device_id: sharedDevId,
                    device_name: 'iPhone 15 Pro',
                    client_nonce: 'v75_shared_ci_' + crypto.randomUUID(),
                    work_location_type: 'OFFICE'
                }
            });
            assert.strictEqual(ciB.status, 200, `Shared device check-in must remain unblocked: ${ciB.status}`);
            assert.strictEqual(ciB.body?.device_warning, null, 'Shared device check-in must NOT emit popup device_warning');

            const notifB = await harness.request('GET', '/notifications/my', { token: tokB });
            assert.strictEqual(notifB.status, 200);
            const bellItemsB = notifB.body?.data?.notifications || [];
            const sharedBellB = bellItemsB.find((n) => n.type === 'DEVICE_SHARED_NOTICE');
            assert(sharedBellB, `Expected gentle DEVICE_SHARED_NOTICE in worker Bell, got ${JSON.stringify(bellItemsB)}`);
            assert(sharedBellB.message.includes('Nguyen Van An V75'), 'Bell notice must use peer full name');
            assert(!sharedBellB.message.includes('TEST_V75_A') && !sharedBellB.title.includes('TEST_V75_A'), 'Bell notice must NOT expose peer login ID');

            // Logout A1 -> revokes ONLY A1 token, A2 stays valid until Admin device reset
            const logoutRes = await harness.request('POST', '/auth/logout', {
                token: tokA1,
                body: { device_id: sharedDevId }
            });
            assert.strictEqual(logoutRes.status, 200);
            const revokedMe1 = await harness.request('GET', '/me', { token: tokA1 });
            assert.strictEqual(revokedMe1.status, 401, 'Token after explicit logout must return 401');
            const stillAliveA2 = await harness.request('GET', '/me', { token: tokA2 });
            assert.strictEqual(stillAliveA2.status, 200, 'Second session must remain logged in until Admin resets devices or it logs out');

            // Admin per-user Reset Devices -> revokes A2 token via token_version++
            const adminResetA = await harness.request('POST', '/admin/devices/reset/TEST_V75_A', {
                token: adminToken,
                body: {}
            });
            assert.strictEqual(adminResetA.status, 200);
            const revokedMe2 = await harness.request('GET', '/me', { token: tokA2 });
            assert.strictEqual(revokedMe2.status, 401, 'Token after Admin Reset Devices must be revoked (401)');

            // Cleanup extra seeded employees cleanly
            await query("DELETE FROM user_notifications WHERE recipient_ma_nv IN ('TEST_V75_A', 'TEST_V75_B') OR target_ma_nv IN ('TEST_V75_A', 'TEST_V75_B')");
            await query("DELETE FROM user_device_sessions WHERE user_id IN ('TEST_V75_A', 'TEST_V75_B')");
            await query("DELETE FROM user_device_logs WHERE employee_id IN ('TEST_V75_A', 'TEST_V75_B')");
            await query("DELETE FROM attendance_logs WHERE employee_id IN ('TEST_V75_A', 'TEST_V75_B')");
            await query("DELETE FROM employees WHERE ma_nv IN ('TEST_V75_A', 'TEST_V75_B')");
        });

        // 19. V75 TC4 & TC5: Permission-gated real-time attendance alert context across Worker / Accountant (off vs on) / Admin + Leave & Check-in suppression
        await runApiCase('REG-V75-E2E-ALERT-ROLE-PERMS', 'V75 TC4/TC5: Real-time attendance alert payload gated by role permissions, leave and check-in', async () => {
            const { getVietnamDateString } = require(path.join(backendRoot, 'src/utils/timeHelper'));
            const todayIso = getVietnamDateString(new Date());
            const prevPermRes = await harness.request('GET', '/settings/accountant-permissions', { token: adminToken });
            const prevManual = Boolean(
                Array.isArray(prevPermRes.body?.data)
                    ? prevPermRes.body.data.find((p) => p.permission_key === 'accountant_manual_checkin')?.is_enabled
                    : prevPermRes.body?.data?.accountant_manual_checkin
            );

            try {
                // 1) Worker always has attendance_enabled = true + server_now_ms + shift sessions
                const wTok = await harness.tokenFor('TEST_REG_W1');
                const wMe = await harness.request('GET', '/me', { token: wTok });
                assert.strictEqual(wMe.status, 200);
                assert.strictEqual(wMe.body?.data?.attendance_enabled, true, 'Worker /me must have attendance_enabled=true');

                const wToday = await harness.request('GET', '/attendance/today', { token: wTok });
                assert.strictEqual(wToday.status, 200);
                assert.strictEqual(wToday.body?.data?.attendance_enabled, true, 'Worker /attendance/today must enable alert');
                assert(Math.abs(Number(wToday.body?.data?.server_now_ms) - Date.now()) < 15000, 'server_now_ms must be synchronized with server time');
                assert.strictEqual(wToday.body?.data?.alert_context?.attendance_enabled, true);
                assert(Array.isArray(wToday.body?.data?.alert_context?.sessions) && wToday.body.data.alert_context.sessions.length >= 1, 'Worker must receive shift sessions');

                // 2) Accountant when accountant_manual_checkin is OFF -> attendance_enabled MUST be false
                await harness.request('PUT', '/settings/accountant-permissions', {
                    token: adminToken,
                    body: { permissions: { accountant_manual_checkin: false } }
                });
                const ktMeOff = await harness.request('GET', '/me', { token: ktToken });
                assert.strictEqual(ktMeOff.status, 200);
                assert.strictEqual(ktMeOff.body?.data?.attendance_enabled, false, 'Accountant with manual check-in OFF must have attendance_enabled=false');

                const ktTodayOff = await harness.request('GET', '/attendance/today', { token: ktToken });
                assert.strictEqual(ktTodayOff.status, 200);
                assert.strictEqual(ktTodayOff.body?.data?.attendance_enabled, false, 'Accountant /attendance/today must disable alert when permission is OFF');
                assert.strictEqual(ktTodayOff.body?.data?.alert_context?.attendance_enabled, false);

                // 3) Admin turns ON accountant_manual_checkin -> Accountant receives full real-time alert context identical to Worker
                const enableRes = await harness.request('PUT', '/settings/accountant-permissions', {
                    token: adminToken,
                    body: { permissions: { accountant_manual_checkin: true } }
                });
                assert.strictEqual(enableRes.status, 200);

                const ktMeOn = await harness.request('GET', '/me', { token: ktToken });
                assert.strictEqual(ktMeOn.status, 200);
                assert.strictEqual(ktMeOn.body?.data?.attendance_enabled, true, 'Accountant with manual check-in ON must have attendance_enabled=true');
                assert.strictEqual(ktMeOn.body?.data?.dynamic_permissions?.accountant_manual_checkin, true);

                const ktTodayOn = await harness.request('GET', '/attendance/today', { token: ktToken });
                assert.strictEqual(ktTodayOn.status, 200);
                assert.strictEqual(ktTodayOn.body?.data?.attendance_enabled, true, 'Accountant /attendance/today must enable alert when permission is ON');
                assert.strictEqual(ktTodayOn.body?.data?.alert_context?.attendance_enabled, true);
                assert(Array.isArray(ktTodayOn.body?.data?.alert_context?.sessions) && ktTodayOn.body.data.alert_context.sessions.length >= 1, 'Enabled Accountant must receive shift sessions');

                // 4) Admin NEVER receives worker attendance alert
                const admMe = await harness.request('GET', '/me', { token: adminToken });
                assert.strictEqual(admMe.status, 200);
                assert.strictEqual(admMe.body?.data?.attendance_enabled, false, 'Admin /me must have attendance_enabled=false');

                const admToday = await harness.request('GET', '/attendance/today', { token: adminToken });
                assert.strictEqual(admToday.status, 200, `Admin /attendance/today should return 200 excluded payload, got ${admToday.status}`);
                assert.strictEqual(admToday.body?.data?.excluded_admin, true);
                assert.strictEqual(admToday.body?.data?.attendance_enabled, false);
                assert.strictEqual(admToday.body?.data?.alert_context?.attendance_enabled, false);

                // 5) Approved full-day leave suppresses alert_context (has_approved_full_leave = true, sessions = [])
                await harness.request('POST', '/employees', {
                    token: adminToken,
                    body: { ma_nv: 'TEST_V75_LEAVE', ho_ten: 'Le Van Nghi Phep V75', phone: '0977551109', role: 'worker', luong_cb: 11000000 }
                });
                const leaveTok = await harness.tokenFor('TEST_V75_LEAVE');
                await query(
                    `INSERT INTO requests (employee_id, request_type, request_date, start_datetime, end_datetime, shift_scope, estimated_units, reason, status, approved_by)
                     VALUES ('TEST_V75_LEAVE', 'leave', ?, ?, ?, 'FULL_DAY', 1, 'Nghi phep nam V75', 'approved', 'admin')`,
                    [todayIso, `${todayIso} 08:00:00`, `${todayIso} 17:30:00`]
                );
                const leaveToday = await harness.request('GET', '/attendance/today', { token: leaveTok });
                assert.strictEqual(leaveToday.status, 200);
                assert.strictEqual(leaveToday.body?.data?.alert_context?.has_approved_full_leave, true, 'Approved full-day leave must set has_approved_full_leave=true');
                assert.deepStrictEqual(leaveToday.body?.data?.alert_context?.sessions, [], 'Approved full-day leave must have zero active shift sessions');

                // 6) Check-in flips has_checked_in from false -> true immediately
                await harness.request('POST', '/employees', {
                    token: adminToken,
                    body: { ma_nv: 'TEST_V75_CI', ho_ten: 'Pham Thi Cham Cong V75', phone: '0977551110', role: 'worker', luong_cb: 11000000 }
                });
                const ciTok = await harness.tokenFor('TEST_V75_CI');
                const beforeCi = await harness.request('GET', '/attendance/today', { token: ciTok });
                assert.strictEqual(beforeCi.status, 200);
                assert.strictEqual(beforeCi.body?.data?.alert_context?.has_checked_in, false);

                const co = await harness.request('GET', '/company', { token: ciTok });
                const branch = co.body.data.allowed_locations[0];
                const ciRes = await harness.request('POST', '/attendance/check-in', {
                    token: ciTok,
                    body: {
                        lat: branch.lat,
                        lng: branch.lng,
                        client_nonce: 'v75_alert_ci_' + crypto.randomUUID(),
                        work_location_type: 'OFFICE'
                    }
                });
                assert.strictEqual(ciRes.status, 200, `Check-in failed: ${ciRes.status} ${JSON.stringify(ciRes.body)}`);

                const afterCi = await harness.request('GET', '/attendance/today', { token: ciTok });
                assert.strictEqual(afterCi.status, 200);
                assert.strictEqual(afterCi.body?.data?.alert_context?.has_checked_in, true, 'After check-in, alert_context.has_checked_in must immediately become true');
                assert(Boolean(afterCi.body?.data?.today_record?.check_in_time), 'today_record.check_in_time must be present');
            } finally {
                await harness.request('PUT', '/settings/accountant-permissions', {
                    token: adminToken,
                    body: { permissions: { accountant_manual_checkin: prevManual } }
                }).catch(() => {});
                await query("DELETE FROM requests WHERE employee_id IN ('TEST_V75_LEAVE', 'TEST_V75_CI')").catch(() => {});
                await query("DELETE FROM attendance_logs WHERE employee_id IN ('TEST_V75_LEAVE', 'TEST_V75_CI')").catch(() => {});
                await query("DELETE FROM employees WHERE ma_nv IN ('TEST_V75_LEAVE', 'TEST_V75_CI')").catch(() => {});
            }
        });

        // 20. V76: getMyAttendance excludes ADMIN_ADJUSTED_FULL from unclosed_records and tracks pending compensation requests to prevent duplicate submissions
        await runApiCase('REG-V76-HISTORY-UNCLOSED-PENDING', 'V76: GET /attendance/me filters unclosed_records & surfaces pending compensation status', async () => {
            try {
                await harness.request('POST', '/employees', {
                    token: adminToken,
                    body: { ma_nv: 'TEST_V76_HIST', ho_ten: 'Nguyen Van Lich Cong V76', phone: '0977551176', role: 'worker', luong_cb: 12000000 }
                });
                const histTok = await harness.tokenFor('TEST_V76_HIST');

                await query(
                    `INSERT INTO attendance_logs (employee_id, record_date, check_in_time, check_out_time, status, duration_status, work_credit, morning_worked_minutes, afternoon_worked_minutes)
                     VALUES
                       ('TEST_V76_HIST', '2026-11-10', '08:02:00', NULL, '0.5', 'FORGOT_CHECKOUT_MORNING', 0.5, 238, 0),
                       ('TEST_V76_HIST', '2026-11-11', '08:00:00', NULL, '1', 'ADMIN_ADJUSTED_FULL', 1.0, 240, 240)`
                );

                const beforeRes = await harness.request('GET', '/attendance/me?month=11&year=2026', { token: histTok });
                assert.strictEqual(beforeRes.status, 200);
                const unclosedBefore = beforeRes.body?.data?.unclosed_records || [];
                assert(unclosedBefore.some((r) => r.iso_date === '2026-11-10' && r.has_pending_request === false), `Expected 2026-11-10 unclosed with has_pending_request=false, got ${JSON.stringify(unclosedBefore)}`);
                assert(!unclosedBefore.some((r) => r.iso_date === '2026-11-11'), 'ADMIN_ADJUSTED_FULL day must NOT appear in unclosed_records');

                // Submit pending compensation request for 2026-11-10
                const reqRes = await harness.request('POST', '/requests', {
                    token: histTok,
                    body: {
                        request_type: 'ATTENDANCE_COMPENSATION',
                        request_date: '2026-11-10',
                        correction_mode: 'CHECK_OUT',
                        check_in_time: '08:02',
                        check_out_time: '17:30',
                        reason: 'Quen cham gio ra ngay 10/11 V76'
                    }
                });
                assert(reqRes.status === 200 || reqRes.status === 201, `Expected 200/201 creating compensation request, got ${reqRes.status}: ${JSON.stringify(reqRes.body)}`);

                const afterRes = await harness.request('GET', '/attendance/me?month=11&year=2026', { token: histTok });
                assert.strictEqual(afterRes.status, 200);
                const unclosedAfter = afterRes.body?.data?.unclosed_records || [];
                const item10 = unclosedAfter.find((r) => r.iso_date === '2026-11-10');
                assert(item10 && item10.has_pending_request === true && item10.pending_request_status === 'pending', `Expected has_pending_request=true after submission, got ${JSON.stringify(item10)}`);

                const log10 = (afterRes.body?.data?.logs || []).find((l) => String(l.record_date_iso || l.record_date).slice(0, 10) === '2026-11-10');
                assert(log10 && log10.has_pending_compensation === true, 'Day log must set has_pending_compensation=true');
                assert(
                    Array.isArray(log10.linked_requests) &&
                        log10.linked_requests.some((r) => String(r.status).toLowerCase() === 'pending'),
                    'Day log linked_requests must surface pending request status'
                );
            } finally {
                await query("DELETE FROM requests WHERE employee_id = 'TEST_V76_HIST'").catch(() => {});
                await query("DELETE FROM attendance_logs WHERE employee_id = 'TEST_V76_HIST'").catch(() => {});
                await query("DELETE FROM employees WHERE ma_nv = 'TEST_V76_HIST'").catch(() => {});
            }
        });

        // 21. V76 Shift Modal Context: custom shift T_vào/T_ra, waiver_windows, shift_info, and overnight NIGHT_SHIFT lookup
        await runApiCase('REG-V76-SHIFT-MODAL-WAIVER-NIGHT', 'V76: GET /attendance/today exposes custom shift_info, waiver_windows & overnight NIGHT_SHIFT state', async () => {
            const { getVietnamDateString } = require(path.join(backendRoot, 'src/utils/timeHelper'));
            const attendanceService = require(path.join(backendRoot, 'src/services/attendanceService'));
            const todayIso = getVietnamDateString(new Date());
            try {
                await harness.request('POST', '/employees', {
                    token: adminToken,
                    body: { ma_nv: 'TEST_V76_CUSTOM', ho_ten: 'Tran Custom Ca V76', phone: '0977551177', role: 'worker', luong_cb: 12000000 }
                });
                await query(
                    "UPDATE employees SET shift_type = 'FULL_DAY', custom_start_time = '08:30', custom_end_time = '17:00' WHERE ma_nv = 'TEST_V76_CUSTOM'"
                );
                await query(
                    `INSERT INTO requests (employee_id, request_type, request_date, start_datetime, end_datetime, shift_scope, estimated_units, reason, status, approved_by)
                     VALUES ('TEST_V76_CUSTOM', 'CONG_TAC', ?, ?, ?, 'MORNING', 0.5, 'Cong tac sang V76', 'approved', 'admin')`,
                    [todayIso, `${todayIso} 08:30:00`, `${todayIso} 12:00:00`]
                );

                const customTok = await harness.tokenFor('TEST_V76_CUSTOM');
                const customRes = await harness.request('GET', '/attendance/today', { token: customTok });
                assert.strictEqual(customRes.status, 200);
                assert.strictEqual(customRes.body?.data?.shift_info?.effective_end, '17:00', 'shift_info.effective_end must reflect custom_end_time');
                assert(Array.isArray(customRes.body?.data?.alert_context?.waiver_windows) && customRes.body.data.alert_context.waiver_windows.length >= 1, 'Approved waiver/business-trip must populate waiver_windows');
                assert.strictEqual(customRes.body?.data?.alert_context?.has_morning_leave, true, 'Morning business trip must set has_morning_leave=true');
                assert.strictEqual(customRes.body?.data?.alert_context?.sessions?.length, 1, 'Only afternoon session remains active');
                assert.strictEqual(customRes.body?.data?.alert_context?.sessions?.[0]?.end, '17:00', 'Remaining afternoon session must use custom end 17:00');

                // Overnight NIGHT_SHIFT open from yesterday (22:00 - 06:00) queried at 06:15 next morning
                await harness.request('POST', '/employees', {
                    token: adminToken,
                    body: { ma_nv: 'TEST_V76_NIGHT', ho_ten: 'Le Ca Dem V76', phone: '0977551178', role: 'worker', luong_cb: 12000000 }
                });
                await query(
                    "UPDATE employees SET shift_type = 'NIGHT_SHIFT', custom_start_time = '22:00', custom_end_time = '06:00' WHERE ma_nv = 'TEST_V76_NIGHT'"
                );
                await query(
                    `INSERT INTO attendance_logs (employee_id, record_date, check_in_time, check_out_time, status, shift_type)
                     VALUES ('TEST_V76_NIGHT', '2026-12-09', '22:01:00', NULL, 'WORKING', 'NIGHT_SHIFT')`
                );
                const nightCtx = await attendanceService.getTodayEffectiveStatus(
                    'TEST_V76_NIGHT',
                    new Date('2026-12-10T06:15:00+07:00')
                );
                assert(nightCtx.alert_context?.overnight_open_shift, 'Overnight NIGHT_SHIFT open from yesterday must be detected at 06:15');
                assert.strictEqual(nightCtx.alert_context.overnight_open_shift.shift_end, '06:00');
                assert.strictEqual(nightCtx.alert_context.has_checked_in, true);
                assert.strictEqual(nightCtx.alert_context.has_checked_out, false);
            } finally {
                await query("DELETE FROM requests WHERE employee_id IN ('TEST_V76_CUSTOM', 'TEST_V76_NIGHT')").catch(() => {});
                await query("DELETE FROM attendance_logs WHERE employee_id IN ('TEST_V76_CUSTOM', 'TEST_V76_NIGHT')").catch(() => {});
                await query("DELETE FROM employees WHERE ma_nv IN ('TEST_V76_CUSTOM', 'TEST_V76_NIGHT')").catch(() => {});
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
