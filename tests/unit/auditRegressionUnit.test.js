/**
 * Audit Regression Unit Tests (Zero-DB, pure in-memory & static/module verification)
 * Reproduces confirmed defects before remediation and verifies regression after fixes.
 */
process.env.NODE_ENV = 'test';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const repoRoot = path.resolve(__dirname, '../..');
const backendRoot = path.join(repoRoot, 'sedinco_backend');
const frontendRoot = path.join(repoRoot, 'zalo-miniapp-frontend');

const {
    evaluateMisaDailyAttendance,
    computeLateAndEarlyMinutes,
    settleForgotCheckOut
} = require(path.join(backendRoot, 'src/utils/misaWorkdayEngine'));
const { calculateEmployeeSalary } = require(path.join(backendRoot, 'src/utils/payrollCalculator'));
const { comparePasswordAsync, hashPassword } = require(path.join(backendRoot, 'src/utils/passwordHelper'));
const { bcryptWorkerPool } = require(path.join(backendRoot, 'src/utils/bcryptWorkerPool'));
const bankLookupService = require(path.join(backendRoot, 'src/services/bankLookupService'));

function loadFrontendModuleForNode(relPath) {
    const esbuildPath = require.resolve('esbuild', { paths: [path.join(frontendRoot, 'node_modules')] });
    const esbuild = require(esbuildPath);
    const out = esbuild.buildSync({
        entryPoints: [path.join(frontendRoot, relPath)],
        bundle: true,
        write: false,
        format: 'cjs',
        platform: 'browser',
        loader: { '.js': 'jsx', '.jsx': 'jsx' },
        define: { 'import.meta.env': '{}' },
        banner: {
            js: 'var navigator = globalThis.navigator || { userAgent: "Mozilla/5.0 NodeTest" }; var document = globalThis.document || { documentElement: { style: {} }, createElement: function(){ return { style: {} }; } }; var window = globalThis.window || { navigator: navigator, document: document, location: { href: "http://localhost:5173/", hostname: "localhost", port: "5173", origin: "http://localhost:5173", pathname: "/", search: "" }, addEventListener: function(){} }; var localStorage = globalThis.localStorage || { getItem: function(){ return null; }, setItem: function(){}, removeItem: function(){} }; var sessionStorage = globalThis.sessionStorage || localStorage;'
        }
    });
    const code = out.outputFiles[0].text;
    const mod = { exports: {} };
    const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', code);
    fn(require, mod, mod.exports, path.join(frontendRoot, relPath), path.dirname(path.join(frontendRoot, relPath)));
    return mod.exports;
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
    // 1. AUD-C03: Approved OT with 0 extra minutes must yield 0 OT hours (not full approved cap!)
    await runCase('REG-AUD-C03', 'Approved 4h OT + on-time checkout 17:30 yields 0 OT hours (not 4h)', () => {
        const res = evaluateMisaDailyAttendance({
            checkInTime: '08:00:00',
            checkOutTime: '17:30:00',
            hasApprovedOt: true,
            approvedOtHours: 4,
            existingOtHours: 0
        });
        assert.strictEqual(res.ot_hours, 0, `Expected ot_hours=0 when leaving at 17:30, got ${res.ot_hours}`);
    });

    // 2. AUD-C04: NIGHT_SHIFT on payroll & forgot checkout & post-midnight check-in
    await runCase('REG-AUD-C04A', 'NIGHT_SHIFT 18:00-22:00 without custom_start yields 0 late minutes in payrollCalculator', () => {
        const out = calculateEmployeeSalary({
            luong_cb: 12500000,
            status: 'active',
            shift_type: 'NIGHT_SHIFT',
            cong_chuan: 25,
            logs: [
                {
                    record_date: '2026-11-02',
                    record_date_iso: '2026-11-02',
                    shift_type: 'NIGHT_SHIFT',
                    check_in_time: '18:00:00',
                    check_out_time: '22:00:00',
                    status: '1',
                    work_credit: 1
                }
            ],
            month: 11,
            year: 2026,
            companySettings: {
                work_start: '08:00',
                lunch_start: '12:00',
                lunch_end: '13:30',
                work_end: '17:30',
                grace_period_minutes: 15,
                late_policy_type: 'PER_MINUTE',
                late_penalty_per_minute: 2000,
                free_late_occurrences: 0
            }
        });
        assert.strictEqual(out.totalLateMinutes, 0, `Expected 0 late mins for NIGHT_SHIFT 18:00, got ${out.totalLateMinutes}`);
        assert.strictEqual(out.latePenaltyAmount, 0, `Expected 0 late penalty, got ${out.latePenaltyAmount}`);
    });

    await runCase('REG-AUD-C04B', 'NIGHT_SHIFT forgot-checkout at 18:00 yields 0 late mins, 0 credit in MISA default & 0.5 in legacy opt-in', () => {
        const resMisa = settleForgotCheckOut({
            checkInTime: '18:00:00',
            shiftCode: 'NIGHT_SHIFT',
            workStartStr: '08:00',
            lunchStartStr: '12:00',
            lunchEndStr: '13:30',
            workEndStr: '17:30'
        });
        assert.strictEqual(resMisa.late_minutes, 0, `Expected late_minutes=0, got ${resMisa.late_minutes}`);
        assert.strictEqual(resMisa.work_credit, 0, `Expected MISA default work_credit=0, got ${resMisa.work_credit}`);
        assert.strictEqual(resMisa.duration_status, 'INCOMPLETE_MISSING_CHECKOUT');

        const resLegacy = settleForgotCheckOut({
            checkInTime: '18:00:00',
            shiftCode: 'NIGHT_SHIFT',
            forgotCheckoutPolicy: 'LEGACY_MORNING_HALF',
            workStartStr: '08:00',
            lunchStartStr: '12:00',
            lunchEndStr: '13:30',
            workEndStr: '17:30'
        });
        assert.strictEqual(resLegacy.late_minutes, 0, `Expected legacy late_minutes=0, got ${resLegacy.late_minutes}`);
        assert.strictEqual(resLegacy.work_credit, 0.5, `Expected legacy opt-in work_credit=0.5, got ${resLegacy.work_credit}`);
    });

    await runCase('REG-AUD-C04C', 'NIGHT_SHIFT 22:00-06:00 with post-midnight punch 00:10 -> 06:00 handles overnight math', () => {
        const le = computeLateAndEarlyMinutes({
            checkInTime: '00:10:00',
            checkOutTime: '06:00:00',
            shiftCode: 'NIGHT_SHIFT',
            customStartStr: '22:00',
            customEndStr: '06:00',
            graceMinutes: 15
        });
        assert.strictEqual(le.early_leave_minutes, 0, `Expected early_leave_minutes=0 at 06:00, got ${le.early_leave_minutes}`);
        assert(le.late_minutes >= 110 && le.late_minutes <= 120, `Expected ~115 late mins for 00:10 vs 22:00, got ${le.late_minutes}`);

        const misa = evaluateMisaDailyAttendance({
            checkInTime: '00:10:00',
            checkOutTime: '06:00:00',
            workStartStr: '22:00',
            workEndStr: '06:00',
            shiftCode: 'NIGHT_SHIFT'
        });
        assert(misa.total_valid_minutes >= 340, `Expected ~350 valid minutes (00:10-06:00), got ${misa.total_valid_minutes}`);
    });

    // 3. AUD-C05: AFTERNOON_SHIFT must not count morning/lunch hours 11:00-13:30
    await runCase('REG-AUD-C05', 'AFTERNOON_SHIFT 11:00-13:30 yields 0 afternoon minutes and 0 credit', () => {
        const res = evaluateMisaDailyAttendance({
            checkInTime: '11:00:00',
            checkOutTime: '13:30:00',
            workStartStr: '08:00',
            lunchStartStr: '12:00',
            lunchEndStr: '13:30',
            workEndStr: '17:30',
            shiftCode: 'AFTERNOON_SHIFT'
        });
        assert.strictEqual(res.afternoon_worked_minutes, 0, `Expected 0 afternoon minutes, got ${res.afternoon_worked_minutes}`);
        assert.strictEqual(res.work_credit, 0, `Expected work_credit=0, got ${res.work_credit}`);
    });

    // 4. FIND-12: Non-string password in comparePasswordAsync must return false (never throw)
    await runCase('REG-FIND-12', 'comparePasswordAsync safely returns false for non-string passwords', async () => {
        const hash = hashPassword('ValidPass123');
        const rNum = await comparePasswordAsync(123456, hash);
        const rObj = await comparePasswordAsync({ $ne: 1 }, hash);
        assert.strictEqual(rNum, false);
        assert.strictEqual(rObj, false);
    });

    // 5. AUD-F03: Casso lookup single-flight concurrent 401 refresh + CASSO_NOT_CONFIGURED error code
    await runCase('REG-AUD-F03', 'Casso concurrent 401 refreshes OAuth once & preserves CASSO_NOT_CONFIGURED code', async () => {
        bankLookupService.invalidateTokenCache();
        const prevId = process.env.CASSO_APP_ID;
        const prevSec = process.env.CASSO_APP_SECRET;
        delete process.env.CASSO_APP_ID;
        delete process.env.CASSO_APP_SECRET;
        try {
            const noCredRes = await bankLookupService.lookupBankAccount({ bin: '970436', accountNumber: '123456789' });
            assert.strictEqual(noCredRes.success, false);
            assert.strictEqual(noCredRes.code, 'CASSO_NOT_CONFIGURED', `Expected CASSO_NOT_CONFIGURED, got ${noCredRes.code}`);

            process.env.CASSO_APP_ID = 'test_id';
            process.env.CASSO_APP_SECRET = 'test_secret';
            let oauthCount = 0;
            let lookupAttempt = 0;
            const fakeFetch = async (url) => {
                if (url.includes('/oauth/token')) {
                    oauthCount += 1;
                    await new Promise((r) => setTimeout(r, 20));
                    return { ok: true, status: 200, json: async () => ({ access_token: `tok_${oauthCount}` }) };
                }
                lookupAttempt += 1;
                if (lookupAttempt <= 4) {
                    return { ok: false, status: 401, json: async () => ({ message: 'expired' }) };
                }
                return { ok: true, status: 200, json: async () => ({ code: '00', data: { accountName: 'NGUYEN VAN A' } }) };
            };
            // Warm cache first
            await bankLookupService.getOAuthToken({ forceRefresh: false, fetchImpl: fakeFetch });
            assert.strictEqual(oauthCount, 1);
            oauthCount = 0;
            // Fire 4 concurrent lookups that all get HTTP 401 on the stale cached token
            const batch = await Promise.all([
                bankLookupService.lookupBankAccount({ bin: '970436', accountNumber: '123456' }, { fetchImpl: fakeFetch }),
                bankLookupService.lookupBankAccount({ bin: '970436', accountNumber: '123456' }, { fetchImpl: fakeFetch }),
                bankLookupService.lookupBankAccount({ bin: '970436', accountNumber: '123456' }, { fetchImpl: fakeFetch }),
                bankLookupService.lookupBankAccount({ bin: '970436', accountNumber: '123456' }, { fetchImpl: fakeFetch })
            ]);
            assert.strictEqual(oauthCount, 1, `Expected 1 single-flight refresh, got ${oauthCount}`);
            assert(batch.every((r) => r.success && r.accountName === 'NGUYEN VAN A'));
        } finally {
            bankLookupService.invalidateTokenCache();
            if (prevId !== undefined) process.env.CASSO_APP_ID = prevId;
            else delete process.env.CASSO_APP_ID;
            if (prevSec !== undefined) process.env.CASSO_APP_SECRET = prevSec;
            else delete process.env.CASSO_APP_SECRET;
        }
    });

    // 6. AUD-E01: grant_staging_app_user.sql grants DML for user_device_logs & user_device_sessions
    await runCase('REG-AUD-E01', 'grant_staging_app_user.sql includes user_device_logs & user_device_sessions', () => {
        const sql = fs.readFileSync(path.join(repoRoot, 'scripts/grant_staging_app_user.sql'), 'utf8');
        assert(sql.includes('user_device_logs'), 'Missing GRANT for user_device_logs');
        assert(sql.includes('user_device_sessions'), 'Missing GRANT for user_device_sessions');
    });

    // 7. FE-F6: Frontend Excel formula injection sanitization (-, \t, \r) & single CSV quote escaping
    await runCase('REG-FE-F6', 'Excel export neutralizes -, tab, CR formula triggers & CSV does not double-escape quotes', async () => {
        const modExcel = loadFrontendModuleForNode('src/utils/salaryExcelExport.js');
        const modHelpers = loadFrontendModuleForNode('src/utils/payslipHelpers.js');

        const { wb } = modExcel.buildEmployeeSalaryWorkbook(
            {
                ma_nv: '-NV01',
                ho_ten: '-2+3',
                chuc_danh: '\t=1+1',
                department: '\r@SUM(A1)',
                baseSalary: 10000000,
                salaryByWork: 10000000,
                netSalary: 10000000
            },
            { month: 11, year: 2026 }
        );
        const sheet = wb.Sheets.Phieu_Luong;
        const rows = Object.values(sheet).filter((c) => c && typeof c.v === 'string').map((c) => c.v);
        assert(!rows.includes('-2+3'), 'ho_ten starting with "-" was not sanitized');
        assert(!rows.includes('\t=1+1'), 'chuc_danh starting with tab was not sanitized');
        assert(!rows.includes('\r@SUM(A1)'), 'department starting with CR was not sanitized');
        assert(rows.includes("'-2+3"), 'Expected quote prefix on -2+3');

        const csv = modHelpers.buildSingleSlipCsv({
            item: { ho_ten: 'Nguyen "A"', chuc_danh: 'Worker', baseSalary: 10000000, salaryByWork: 10000000, netSalary: 10000000 },
            maNv: 'NV001',
            thang: 11,
            nam: 2026,
            confirmStatus: 'PENDING',
            dailyRows: [{ dateLabel: '02/11', credit: 1, otHours: 0, status: '1', note: 'Ghi "test" note' }]
        });
        assert(csv.includes('"Nguyen ""A"""'), `Expected RFC4180 single-escaped quotes in CSV, got: ${csv.slice(0, 300)}`);
        assert(!csv.includes('""""A""""'), 'Double quote-escaping bug detected in CSV');
    });

    // 8. FE-F3: attendanceService.fetchDynamicBranchQr must exist
    await runCase('REG-FE-F3', 'frontend attendanceService exports fetchDynamicBranchQr', async () => {
        const modAtt = loadFrontendModuleForNode('src/services/attendance.service.js');
        assert.strictEqual(typeof modAtt.attendanceService?.fetchDynamicBranchQr, 'function', 'attendanceService.fetchDynamicBranchQr missing');
    });

    // 9. FE-F2: DataState.jsx must export ErrorState matching ui/index.js & feedback/index.js
    await runCase('REG-FE-F2', 'DataState.jsx exports ErrorState symbol', () => {
        const content = fs.readFileSync(path.join(frontendRoot, 'src/components/ui/DataState.jsx'), 'utf8');
        assert(/export\s+function\s+ErrorState\b|export\s*\{[^}]*\bErrorState\b/.test(content), 'ErrorState not exported by DataState.jsx');
    });

    // 10. FE-F4: useAdaptiveViewport must not directly import zmp-sdk/apis
    await runCase('REG-FE-F4', 'useAdaptiveViewport routes through sdkAdapter without direct zmp-sdk import', () => {
        const content = fs.readFileSync(path.join(frontendRoot, 'src/hooks/useAdaptiveViewport.js'), 'utf8');
        assert(!content.includes('from "zmp-sdk'), 'useAdaptiveViewport directly imports zmp-sdk');
    });

    // 11. V71 Negative daily net & late/early penalty breakdown accuracy
    await runCase('REG-V71-NEG-NET', 'V71 allows negative daily net & half-day forgot-checkout settlement cleanly', () => {
        const out = calculateEmployeeSalary({
            luong_cb: 5000000,
            status: 'active',
            cong_chuan: 25,
            logs: [
                {
                    record_date: '2026-11-03',
                    record_date_iso: '2026-11-03',
                    shift_type: 'FULL_DAY',
                    check_in_time: '09:30:00',
                    check_out_time: null,
                    status: '0.5',
                    duration_status: 'FORGOT_CHECKOUT_MORNING',
                    work_credit: 0.5,
                    late_minutes: 75
                }
            ],
            month: 11,
            year: 2026,
            companySettings: {
                work_start: '08:00',
                lunch_start: '12:00',
                lunch_end: '13:30',
                work_end: '17:30',
                grace_period_minutes: 15,
                late_policy_type: 'PER_MINUTE',
                late_penalty_per_minute: 5000,
                free_late_occurrences: 0
            }
        });
        assert.strictEqual(out.totalWorkDays, 0.5);
        assert.strictEqual(out.latePenaltyAmount, 75 * 5000);
        const day03 = (out.daily_breakdown || out.dailyLogs || []).find((d) => d.record_date_iso === '2026-11-03');
        assert(day03, 'Expected day03 breakdown in daily_breakdown');
        assert(day03.net_day_income < 0, `Expected negative daily net when penalty 375k > 0.5 day wage 100k, got ${day03.net_day_income}`);
    });

    console.table(results);
    const failed = results.filter((r) => r.status === 'FAIL');
    await bcryptWorkerPool.terminate().catch(() => {});
    if (failed.length > 0) {
        console.log(`EXPECTED BASELINE REPRODUCTION FAILURES: ${failed.length}/${results.length}`);
        process.exit(1);
    }
    process.exit(0);
})();
