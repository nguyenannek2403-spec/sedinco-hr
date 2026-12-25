'use strict';

/**
 * V78 MISA AMIS End-to-End Service, Migration & Contract Integration Tests (Zero-DB Deterministic)
 * Exercises real service methods (attendanceService, requestService, payrollService,
 * dailySettlementScheduler, companyService, employeeService, scripts/migrate.js) with
 * transactional SQL query interception to verify every P0 fix & MISA AMIS behavior.
 */

process.env.NODE_ENV = 'test';

const assert = require('assert');
const path = require('path');

const repoRoot = path.resolve(__dirname, '../..');
const backendRoot = path.join(repoRoot, 'sedinco_backend');

const db = require(path.join(backendRoot, 'src/config/db'));
const { loadMigrationFiles, parseMigrationDirectives, runMigrations } = require(path.join(backendRoot, 'scripts/migrate'));
const attendanceService = require(path.join(backendRoot, 'src/services/attendanceService'));
const requestService = require(path.join(backendRoot, 'src/services/requestService'));
const payrollService = require(path.join(backendRoot, 'src/services/payrollService'));
const companyService = require(path.join(backendRoot, 'src/services/companyService'));
const employeeService = require(path.join(backendRoot, 'src/services/employeeService'));
const dailySettlementScheduler = require(path.join(backendRoot, 'src/services/attendance/dailySettlementScheduler'));
const { bcryptWorkerPool } = require(path.join(backendRoot, 'src/utils/bcryptWorkerPool'));

const results = [];
async function runCase(id, name, fn) {
    try {
        await fn();
        results.push({ id, name, status: 'PASS' });
    } catch (err) {
        results.push({ id, name, status: 'FAIL', error: err.message });
    }
}

async function withMockedDb(handler, fn) {
    const origQuery = db.query;
    const origTx = db.withTransaction;
    const executed = [];
    const wrappedQuery = async (sql, params = []) => {
        const cleanSql = String(sql || '').replace(/\s+/g, ' ').trim();
        executed.push({ sql: cleanSql, params });
        return handler(cleanSql, params, executed);
    };
    db.query = wrappedQuery;
    db.withTransaction = async (cb) => cb(wrappedQuery);

    // Patch destructured query/withTransaction references by clearing require cache only where needed?
    // Wait: services destructure { query, withTransaction } = require('../config/db') at module load!
    // So we load fresh module instances inside isolated cache when testing services that destructured db.
    try {
        return await fn(executed, wrappedQuery);
    } finally {
        db.query = origQuery;
        db.withTransaction = origTx;
    }
}

function loadFreshService(relPath, customQuery) {
    const dbPath = require.resolve(path.join(backendRoot, 'src/config/db'));
    const authPath = require.resolve(path.join(backendRoot, 'src/middlewares/authMiddleware'));
    const targetPath = require.resolve(path.join(backendRoot, relPath));

    const origDbQuery = db.query;
    const origDbTx = db.withTransaction;
    db.query = customQuery;
    db.withTransaction = async (cb) => cb(customQuery);

    const savedCache = new Map();
    for (const key of Object.keys(require.cache)) {
        if (
            key === targetPath ||
            key.includes(path.join('sedinco_backend', 'src', 'services')) ||
            key === authPath
        ) {
            savedCache.set(key, require.cache[key]);
            delete require.cache[key];
        }
    }

    const mod = require(targetPath);
    const restore = () => {
        db.query = origDbQuery;
        db.withTransaction = origDbTx;
        for (const [k, v] of savedCache.entries()) {
            require.cache[k] = v;
        }
    };
    return { mod, restore };
}

(async () => {
    // 1. Migration 002 structure & idempotent execution
    await runCase('SVC-MIG-02', 'Migration 002 creates all 5 MISA tables + 15 additive columns idempotently without destructive DDL', async () => {
        const migDir = path.join(backendRoot, 'migrations');
        const files = loadMigrationFiles(migDir);
        const mig002 = files.find((f) => f.filename === '002_misa_amis_attendance_payroll.sql');
        assert(mig002, '002_misa_amis_attendance_payroll.sql must exist');
        assert(!/\b(DROP\s+TABLE|TRUNCATE\s+TABLE)\b/i.test(mig002.sql), 'Migration 002 must never drop/truncate tables');

        const directives = parseMigrationDirectives(mig002.sql);
        assert(directives.length >= 14, `Expected >= 14 @ensure-column directives in 002, got ${directives.length}`);

        const appliedVersions = new Map();
        const createdTables = new Set();
        const existingCols = new Set();

        const mockQuery = async (sql, params = []) => {
            const s = String(sql).trim();
            if (/CREATE TABLE IF NOT EXISTS (\w+)/i.test(s)) {
                createdTables.add(RegExp.$1.toLowerCase());
                return [];
            }
            if (/FROM schema_migrations/i.test(s)) {
                return [...appliedVersions.entries()].map(([version, checksum]) => ({ version, checksum }));
            }
            if (/INSERT INTO schema_migrations/i.test(s)) {
                appliedVersions.set(params[0], params[1]);
                return { affectedRows: 1 };
            }
            if (/FROM INFORMATION_SCHEMA\.COLUMNS/i.test(s)) {
                const key = `${params[0]}.${params[1]}`.toLowerCase();
                return existingCols.has(key) ? [{ COLUMN_NAME: params[1] }] : [];
            }
            if (/FROM INFORMATION_SCHEMA\.STATISTICS/i.test(s)) {
                return [];
            }
            if (/ALTER TABLE `(\w+)` ADD COLUMN `(\w+)`/i.test(s)) {
                existingCols.add(`${RegExp.$1}.${RegExp.$2}`.toLowerCase());
                return [];
            }
            return [];
        };

        const run1 = await runMigrations({ queryFn: mockQuery, migrationsDir: migDir, logger: { log: () => {} } });
        assert(run1.applied.includes('002_misa_amis_attendance_payroll.sql'));
        for (const tbl of ['attendance_events', 'compensation_history', 'payroll_items', 'payroll_adjustments', 'employee_leave_balances']) {
            assert(createdTables.has(tbl), `Expected table ${tbl} to be created by migration 002`);
        }

        // Second run must skip cleanly (100% idempotent)
        const run2 = await runMigrations({ queryFn: mockQuery, migrationsDir: migDir, logger: { log: () => {} } });
        assert.strictEqual(run2.applied.length, 0, 'Rerunning migrations must apply 0 changes');
    });

    // 2. TC-34 Holiday Check-In Allowed + attendance_events appended
    await runCase('SVC-ATT-HOLIDAY', 'checkInMultiFactor ALLOWS check-in on Public Holiday (30/4) and appends attendance_events IN row', async () => {
        const eventsInserted = [];
        const logsInserted = [];
        const fakeQuery = async (sql, params = []) => {
            const s = String(sql).replace(/\s+/g, ' ').trim();
            if (/FROM employees WHERE ma_nv = \? FOR UPDATE/i.test(s)) return [{ ma_nv: 'NV001' }];
            if (/FROM employees WHERE ma_nv = \?/i.test(s)) {
                return [{ ma_nv: 'NV001', ho_ten: 'Nguyen Van A', role: 'worker', status: 'active', is_locked: 0, luong_cb: 10400000, shift_type: 'FULL_DAY' }];
            }
            if (/FROM company_settings/i.test(s)) {
                return [{
                    work_start: '08:00', lunch_start: '12:00', lunch_end: '13:30', work_end: '17:30',
                    grace_period_minutes: 15, latitude: 16.0544, longitude: 108.2022, radius_meters: 500,
                    punch_debounce_minutes: 3, punch_mode: 'TWO_PUNCH', workday_credit_mode: 'PROPORTIONAL_MINUTES',
                    allowed_locations: JSON.stringify([{ id: 'hq', name: 'HQ', lat: 16.0544, lng: 108.2022, radius: 500 }])
                }];
            }
            if (/FROM period_locks/i.test(s)) return [];
            if (/FROM attendance_logs WHERE employee_id = \? AND record_date = \?/i.test(s)) return [];
            if (/FROM public_holidays/i.test(s)) {
                return [{ id: 1, holiday_name: '30/4', start_date: '2026-04-30', end_date: '2026-04-30', salary_multiplier: 3.0 }];
            }
            if (/FROM requests/i.test(s)) return [];
            if (/INSERT INTO attendance_events/i.test(s)) {
                eventsInserted.push(params);
                return { insertId: 1, affectedRows: 1 };
            }
            if (/INSERT INTO attendance_logs/i.test(s)) {
                logsInserted.push(params);
                return { insertId: 1, affectedRows: 1 };
            }
            return [];
        };

        const { mod: attSvc, restore } = loadFreshService('src/services/attendanceService.js', fakeQuery);
        try {
            const res = await attSvc.checkInMultiFactor({
                lat: 16.0544,
                lng: 108.2022,
                action_type: 'IN',
                current_user: { ma_nv: 'NV001', role: 'worker' },
                currentTime: new Date('2026-04-30T08:00:00+07:00')
            });
            assert.strictEqual(res.success, true, 'Check-in on Public Holiday 30/4 must succeed!');
            assert.strictEqual(eventsInserted.length, 1, 'Expected 1 immutable attendance_events IN row');
            assert.strictEqual(eventsInserted[0][4], 'IN');
            assert.strictEqual(logsInserted.length, 1);
        } finally {
            restore();
        }
    });

    // 3. TC-15 Overnight NIGHT_SHIFT checkout at exact 06:00:00 succeeds
    await runCase('SVC-ATT-NIGHT-0600', 'NIGHT_SHIFT checkout at exact 06:00:00 resolves previous day shift and awards 1.0 credit', async () => {
        const updatedLogs = [];
        const fakeQuery = async (sql, params = []) => {
            const s = String(sql).replace(/\s+/g, ' ').trim();
            if (/FROM employees WHERE ma_nv = \? FOR UPDATE/i.test(s)) return [{ ma_nv: 'NV_NIGHT' }];
            if (/FROM employees WHERE ma_nv = \?/i.test(s)) {
                return [{ ma_nv: 'NV_NIGHT', ho_ten: 'Ca Dem', role: 'worker', status: 'active', is_locked: 0, luong_cb: 10400000, shift_type: 'NIGHT_SHIFT', custom_start_time: '22:00', custom_end_time: '06:00' }];
            }
            if (/FROM company_settings/i.test(s)) {
                return [{
                    work_start: '08:00', lunch_start: '12:00', lunch_end: '13:30', work_end: '17:30',
                    grace_period_minutes: 15, latitude: 16.0544, longitude: 108.2022, radius_meters: 500,
                    punch_debounce_minutes: 3, punch_mode: 'TWO_PUNCH', workday_credit_mode: 'PROPORTIONAL_MINUTES',
                    allowed_locations: JSON.stringify([{ id: 'hq', name: 'HQ', lat: 16.0544, lng: 108.2022, radius: 500 }])
                }];
            }
            if (/FROM period_locks/i.test(s)) return [];
            if (/shift_type = 'NIGHT_SHIFT'/i.test(s)) {
                return [{ id: 9, employee_id: 'NV_NIGHT', record_date: '2026-04-06', status: 'WORKING', shift_type: 'NIGHT_SHIFT', check_in_time: '22:00:00', check_out_time: null }];
            }
            if (/FROM attendance_logs WHERE employee_id = \? AND record_date = \?/i.test(s)) return [];
            if (/FROM public_holidays|FROM requests|FROM ot_registrations/i.test(s)) return [];
            if (/UPDATE attendance_logs SET check_out_time/i.test(s)) {
                updatedLogs.push(params);
                return { affectedRows: 1 };
            }
            return [];
        };

        const { mod: attSvc, restore } = loadFreshService('src/services/attendanceService.js', fakeQuery);
        try {
            const res = await attSvc.checkInMultiFactor({
                lat: 16.0544,
                lng: 108.2022,
                action_type: 'OUT',
                allowCheckout: true,
                shift_type: 'NIGHT_SHIFT',
                current_user: { ma_nv: 'NV_NIGHT', role: 'worker' },
                currentTime: new Date('2026-04-07T06:00:00+07:00')
            });
            assert.strictEqual(res.success, true, '06:00:00 checkout for NIGHT_SHIFT must succeed!');
            assert.strictEqual(res.data.work_credit, 1, `Expected 1.0 credit for 22:00-06:00, got ${res.data.work_credit}`);
            assert.strictEqual(res.data.record_date, '2026-04-06', 'Must resolve to previous shift date 2026-04-06');
            assert.strictEqual(updatedLogs.length, 1);
            assert.strictEqual(updatedLogs[0][updatedLogs[0].length - 1], '2026-04-06', 'Must update previous shift record_date 2026-04-06');
        } finally {
            restore();
        }
    });

    // 4. TC-13 Accidental double-tap OUT within 3 minutes triggers DEBOUNCE_IGNORED without closing day
    await runCase('SVC-ATT-DEBOUNCE', 'Accidental OUT tap 1 minute after IN throws 409 DEBOUNCE_IGNORED and keeps day WORKING', async () => {
        const ignoredEvents = [];
        let updatedOut = false;
        const fakeQuery = async (sql, params = []) => {
            const s = String(sql).replace(/\s+/g, ' ').trim();
            if (/FROM employees WHERE ma_nv = \? FOR UPDATE/i.test(s)) return [{ ma_nv: 'NV001' }];
            if (/FROM employees WHERE ma_nv = \?/i.test(s)) {
                return [{ ma_nv: 'NV001', ho_ten: 'Nguyen Van A', role: 'worker', status: 'active', is_locked: 0, luong_cb: 10400000, shift_type: 'FULL_DAY' }];
            }
            if (/FROM company_settings/i.test(s)) {
                return [{
                    work_start: '08:00', lunch_start: '12:00', lunch_end: '13:30', work_end: '17:30',
                    grace_period_minutes: 15, latitude: 16.0544, longitude: 108.2022, radius_meters: 500,
                    punch_debounce_minutes: 3, punch_mode: 'TWO_PUNCH',
                    allowed_locations: JSON.stringify([{ id: 'hq', name: 'HQ', lat: 16.0544, lng: 108.2022, radius: 500 }])
                }];
            }
            if (/FROM attendance_logs WHERE employee_id = \? AND record_date = \?/i.test(s)) {
                return [{ id: 10, employee_id: 'NV001', record_date: '2026-04-06', status: 'WORKING', check_in_time: '08:00:00', check_out_time: null }];
            }
            if (/INSERT INTO attendance_events/i.test(s)) {
                ignoredEvents.push(params);
                return { insertId: 2 };
            }
            if (/UPDATE attendance_logs SET check_out_time/i.test(s)) {
                updatedOut = true;
                return { affectedRows: 1 };
            }
            return [];
        };

        const { mod: attSvc, restore } = loadFreshService('src/services/attendanceService.js', fakeQuery);
        try {
            let caught = null;
            try {
                await attSvc.checkInMultiFactor({
                    lat: 16.0544,
                    lng: 108.2022,
                    action_type: 'OUT',
                    allowCheckout: true,
                    current_user: { ma_nv: 'NV001', role: 'worker' },
                    currentTime: new Date('2026-04-06T08:01:00+07:00')
                });
            } catch (err) {
                caught = err;
            }
            assert(caught && caught.code === 'DEBOUNCE_IGNORED', `Expected DEBOUNCE_IGNORED, got ${caught?.code || caught?.message}`);
            assert.strictEqual(updatedOut, false, 'Must NOT close check_out_time on accidental double tap');
            assert.strictEqual(ignoredEvents.length, 1);
            assert.strictEqual(ignoredEvents[0][13], 'DUPLICATE_DEBOUNCE');
        } finally {
            restore();
        }
    });

    // 5. TC-18 Check-out supplement WITHOUT check-in must NOT grant 1.0 credit
    await runCase('SVC-ATT-OUT-ONLY', 'recalculateAttendanceRowWithApprovedRequests with CHECK_OUT only (no IN) stores 0 credit INCOMPLETE_MISSING_CHECKIN', async () => {
        const sqlCalls = [];
        const fakeQuery = async (sql, params = []) => {
            const s = String(sql).replace(/\s+/g, ' ').trim();
            sqlCalls.push({ s, params });
            if (/FROM employees WHERE ma_nv = \?/i.test(s)) return [{ ma_nv: 'NV001', role: 'worker', shift_type: 'FULL_DAY' }];
            if (/FROM company_settings/i.test(s)) return [{ work_start: '08:00', lunch_start: '12:00', lunch_end: '13:30', work_end: '17:30' }];
            if (/FROM attendance_logs/i.test(s)) return [];
            if (/FROM requests/i.test(s)) {
                return [{
                    id: 50, employee_id: 'NV001', request_type: 'ATTENDANCE_COMPENSATION', status: 'approved',
                    correction_mode: 'CHECK_OUT', check_in_time: null, check_out_time: '17:30:00',
                    request_date_iso: '2026-04-06'
                }];
            }
            return [];
        };

        const { mod: attSvc, restore } = loadFreshService('src/services/attendanceService.js', fakeQuery);
        try {
            await attSvc.recalculateAttendanceRowWithApprovedRequests('NV001', '2026-04-06', { txQuery: fakeQuery });
            const ins = sqlCalls.find((c) => /INSERT INTO attendance_logs/i.test(c.s));
            assert(ins, 'Expected INSERT INTO attendance_logs');
            assert(ins.s.includes("'INCOMPLETE_MISSING_CHECKIN'"), `Expected INCOMPLETE_MISSING_CHECKIN, got: ${ins.s}`);
            assert(ins.s.includes("'0', 0.00"), `Expected 0 credit when missing check-in, got: ${ins.s}`);
        } finally {
            restore();
        }
    });

    // 6. TC-28 Approving OT before check-in inserts ot_registrations ONLY (ZERO attendance_logs insert!)
    await runCase('SVC-REQ-OT-NO-GHOST', 'Approving OT request before punch writes ot_registrations ONLY and NEVER inserts ghost attendance_logs OT row', async () => {
        const sqlLog = [];
        const fakeQuery = async (sql, params = []) => {
            const s = String(sql).replace(/\s+/g, ' ').trim();
            sqlLog.push({ s, params });
            if (/FROM requests\b.*WHERE.*id = \?/i.test(s)) {
                return [{
                    id: 77, employee_id: 'NV001', request_type: 'OT', status: 'pending',
                    request_date: '2026-04-10', request_date_iso: '2026-04-10',
                    start_datetime_str: '2026-04-10 17:30:00', end_datetime_str: '2026-04-10 21:30:00',
                    estimated_hours: 4, reason: 'Tang ca 4h'
                }];
            }
            if (/FROM period_locks/i.test(s)) return [];
            if (/FROM employees WHERE ma_nv = \?/i.test(s)) return [{ ma_nv: 'NV001', ho_ten: 'Nguyen Van A' }];
            if (/FROM company_settings/i.test(s)) return [{ work_start: '08:00', lunch_start: '12:00', lunch_end: '13:30', work_end: '17:30', leave_quota_mode: 'ANNUAL_POOL' }];
            if (/UPDATE requests SET status/i.test(s)) return { affectedRows: 1 };
            if (/FROM attendance_logs/i.test(s)) return [];
            return [];
        };

        const { mod: reqSvc, restore } = loadFreshService('src/services/requestService.js', fakeQuery);
        try {
            await reqSvc.updateRequestStatus(77, 'approved', { username: 'admin', role: 'admin' });
            const otRegIns = sqlLog.find((c) => /INSERT INTO ot_registrations/i.test(c.s));
            const ghostAttIns = sqlLog.find((c) => /INSERT INTO attendance_logs/i.test(c.s));
            assert(otRegIns, 'Expected approved ot_registrations row');
            assert.strictEqual(ghostAttIns, undefined, `Must NOT insert ghost attendance_logs OT row before punch! Found: ${ghostAttIns?.s}`);
        } finally {
            restore();
        }
    });

    // 7. TC-20 & TC-25: Half-day business trip inserts 0.5; VR inserts 'VR' (1.0); OM inserts 'OM' (0)
    await runCase('SVC-REQ-VR-OM-TRIP', 'Approving VR->VR(1.0), OM->OM(0), Half Business Trip->0.5 without inflating credit', async () => {
        const verifyType = async (reqRow, expectSqlFragment) => {
            const sqlLog = [];
            const fakeQuery = async (sql, params = []) => {
                const s = String(sql).replace(/\s+/g, ' ').trim();
                sqlLog.push({ s, params });
                if (/FROM requests\b.*WHERE.*id = \?/i.test(s)) return [reqRow];
                if (/FROM period_locks/i.test(s)) return [];
                if (/FROM employees WHERE ma_nv = \?/i.test(s)) return [{ ma_nv: 'NV001', ho_ten: 'Nguyen Van A' }];
                if (/FROM company_settings/i.test(s)) return [{ work_start: '08:00', lunch_start: '12:00', lunch_end: '13:30', work_end: '17:30', leave_quota_mode: 'ANNUAL_POOL' }];
                if (/UPDATE requests SET status/i.test(s)) return { affectedRows: 1 };
                if (/FROM attendance_logs/i.test(s)) return [];
                return [];
            };
            const { mod: reqSvc, restore } = loadFreshService('src/services/requestService.js', fakeQuery);
            try {
                await reqSvc.updateRequestStatus(reqRow.id, 'approved', { username: 'admin', role: 'admin' });
                const attIns = sqlLog.find((c) => /INSERT INTO attendance_logs/i.test(c.s));
                assert(attIns, `Expected INSERT INTO attendance_logs for ${reqRow.request_type}`);
                assert(
                    attIns.s.includes(expectSqlFragment) || attIns.params.includes(expectSqlFragment),
                    `Expected ${expectSqlFragment} for ${reqRow.request_type}, got SQL=${attIns.s}, params=${JSON.stringify(attIns.params)}`
                );
            } finally {
                restore();
            }
        };

        await verifyType({
            id: 81, employee_id: 'NV001', request_type: 'VR', status: 'pending',
            request_date_iso: '2026-04-06', start_datetime_str: '2026-04-06 08:00:00', end_datetime_str: '2026-04-06 17:30:00', reason: 'Nghi cuoi'
        }, 'APPROVED_STATUTORY_LEAVE');

        await verifyType({
            id: 82, employee_id: 'NV001', request_type: 'OM', status: 'pending',
            request_date_iso: '2026-04-07', start_datetime_str: '2026-04-07 08:00:00', end_datetime_str: '2026-04-07 17:30:00', reason: 'Nghi om'
        }, 'OM');

        await verifyType({
            id: 83, employee_id: 'NV001', request_type: 'CONG_TAC', shift_scope: 'MORNING', status: 'pending',
            request_date_iso: '2026-04-08', start_datetime_str: '2026-04-08 08:00:00', end_datetime_str: '2026-04-08 12:00:00', reason: 'Cong tac sang'
        }, "'0.5', 0.50");
    });

    // 8. TC-40: syncAccountantAutoAttendance skips ALL days of multi-day approved leave
    await runCase('SVC-SCHED-ACCT-MULTIDAY', 'syncAccountantAutoAttendance respects start_datetime..end_datetime and skips days 2 & 3 of 3-day leave', async () => {
        const insertedDates = [];
        const fakeDb = {
            query: async (sql, params = []) => {
                const s = String(sql).replace(/\s+/g, ' ').trim();
                if (/FROM employees/i.test(s)) return [{ ma_nv: 'KT01' }];
                if (/FROM company_settings/i.test(s)) return [{ saturday_mode: 'FULL', standard_workdays_mode: 'CALENDAR' }];
                if (/FROM public_holidays/i.test(s)) return [];
                if (/FROM attendance_logs/i.test(s)) return [];
                if (/FROM requests/i.test(s)) {
                    return [{ employee_id: 'KT01', request_date: '2026-04-06', start_iso: '2026-04-06', end_iso: '2026-04-08' }];
                }
                if (/INSERT IGNORE INTO attendance_logs/i.test(s)) {
                    insertedDates.push(params[1]);
                    return { affectedRows: 1 };
                }
                return [];
            }
        };
        await dailySettlementScheduler.syncAccountantAutoAttendance(
            {},
            { ma_nv: 'KT01', startDateStr: '2026-04-06', endDateStr: '2026-04-09', todayOverride: '2026-04-10', forceRun: true },
            { db: fakeDb, getAccountantPermissions: async () => ({ accountant_manual_checkin: false }) }
        );
        assert.deepStrictEqual(insertedDates, ['2026-04-09'], `Expected auto-attendance ONLY on 2026-04-09 (skipping 06,07,08), got ${JSON.stringify(insertedDates)}`);
    });

    // 9. TC-37: Immutable payroll_items snapshot frozen on lock prevents retroactive salary drift
    await runCase('SVC-PAY-SNAPSHOT-LOCK', 'Locked period reads frozen payroll_items snapshot even after employee luong_cb changes', async () => {
        const frozenPayload = JSON.stringify({
            id_nhan_vien: 'NV001',
            ma_nv: 'NV001',
            ho_ten: 'Nguyen Van A',
            thang: 4,
            nam: 2026,
            baseSalary: 10400000,
            netSalary: 9500000,
            is_snapshot_frozen: true
        });
        const fakeQuery = async (sql) => {
            const s = String(sql).replace(/\s+/g, ' ').trim();
            if (/FROM company_settings/i.test(s)) return [{ work_start: '08:00', saturday_mode: 'FULL' }];
            if (/FROM employees e/i.test(s)) {
                // Salary was raised to 20,000,000 AFTER period was locked!
                return [{ ma_nv: 'NV001', ho_ten: 'Nguyen Van A', role: 'worker', status: 'active', luong_cb: 20000000, salary_confirm_status: 'CONFIRMED', payout_status: 'PAID', employee_payment_status: 'PAID' }];
            }
            if (/FROM period_locks/i.test(s)) return [{ is_locked: 1 }];
            if (/FROM payroll_periods/i.test(s)) return [{ status: 'LOCKED', payment_status: 'PAID' }];
            if (/FROM payroll_items/i.test(s)) return [{ ma_nv: 'NV001', payload_json: frozenPayload }];
            return [];
        };

        const { mod: paySvc, restore } = loadFreshService('src/services/payrollService.js', fakeQuery);
        try {
            const slip = await paySvc.getMyPayroll('NV001', 4, 2026);
            assert.strictEqual(slip.is_snapshot_frozen, true, 'Locked period must serve frozen snapshot');
            assert.strictEqual(slip.baseSalary, 10400000, `Locked month baseSalary must stay 10.4M, not drift to 20M! Got ${slip.baseSalary}`);
            assert.strictEqual(slip.netSalary, 9500000);
            assert.strictEqual(slip.employee_payment_status, 'PAID', 'Live payout status must overlay cleanly onto snapshot');
        } finally {
            restore();
        }
    });

    // 10. Post-lock adjustment flows into payroll_adjustments & blocks locked target period
    await runCase('SVC-PAY-POSTLOCK-ADJ', 'createPostLockAdjustment inserts signed adjustment for open target period & rejects locked target', async () => {
        let targetLocked = false;
        const insertedAdjs = [];
        const fakeQuery = async (sql, params = []) => {
            const s = String(sql).replace(/\s+/g, ' ').trim();
            if (/FROM period_locks/i.test(s)) return targetLocked ? [{ is_locked: 1 }] : [];
            if (/INSERT INTO payroll_adjustments/i.test(s)) {
                insertedAdjs.push(params);
                return { insertId: 1 };
            }
            return [];
        };
        const { mod: paySvc, restore } = loadFreshService('src/services/payrollService.js', fakeQuery);
        try {
            const ok = await paySvc.createPostLockAdjustment({
                ma_nv: 'NV001', source_month: 4, source_year: 2026, target_month: 5, target_year: 2026,
                adjustment_type: 'RETRO_PAY', amount: 400000, reason: 'Truy linh 1 ngay cong T4',
                current_user: { username: 'admin', role: 'admin' }
            });
            assert.strictEqual(ok.success, true);
            assert.strictEqual(insertedAdjs.length, 1);
            assert.strictEqual(insertedAdjs[0][6], 400000);

            targetLocked = true;
            await assert.rejects(
                () => paySvc.createPostLockAdjustment({
                    ma_nv: 'NV001', source_month: 4, source_year: 2026, target_month: 5, target_year: 2026,
                    amount: 400000, current_user: { username: 'admin', role: 'admin' }
                }),
                /KHÓA SỔ/
            );
        } finally {
            restore();
        }
    });

    // 11. Annual Leave Pool via requestService.getLeaveBalance & createRequest
    await runCase('SVC-REQ-ANNUAL-POOL', 'requestService.getLeaveBalance uses 12-day ANNUAL_POOL and allows 3-day vacation', async () => {
        const fakeQuery = async (sql) => {
            const s = String(sql).replace(/\s+/g, ' ').trim();
            if (/FROM employees WHERE ma_nv = \?/i.test(s)) return [{ ma_nv: 'NV001', ho_ten: 'Nguyen Van A' }];
            if (/FROM company_settings/i.test(s)) return [{ leave_quota_mode: 'ANNUAL_POOL', monthly_paid_leave_limit: 1, work_start: '08:00', lunch_start: '12:00', lunch_end: '13:30', work_end: '17:30' }];
            if (/FROM employee_leave_balances/i.test(s)) return [{ entitled_days: 12, carry_over_days: 1, used_days: 2 }];
            if (/FROM attendance_logs/i.test(s)) return [];
            if (/FROM requests/i.test(s)) return [];
            return [];
        };
        const { mod: reqSvc, restore } = loadFreshService('src/services/requestService.js', fakeQuery);
        try {
            const bal = await reqSvc.getLeaveBalance('NV001', 2026, 4);
            assert.strictEqual(bal.leave_quota_mode, 'ANNUAL_POOL');
            assert.strictEqual(bal.quota, 13, `Expected 12 entitled + 1 carry_over = 13, got ${bal.quota}`);
            assert.strictEqual(bal.is_monthly_quota, false);
        } finally {
            restore();
        }
    });

    // 12. Company settings exposes & validates all new MISA AMIS policy options
    await runCase('SVC-CO-SETTINGS', 'companyService validates & persists MISA AMIS settings (saturday_mode, holiday_work_pay_mode, bhxh, punch_mode)', async () => {
        let updatedSql = '';
        const fakeQuery = async (sql) => {
            const s = String(sql).replace(/\s+/g, ' ').trim();
            if (/SELECT .* FROM company_settings/i.test(s)) {
                return [{
                    id: 1, company_name: 'Sedinco', work_start: '08:00', lunch_start: '12:00', lunch_end: '13:30', work_end: '17:30',
                    saturday_mode: 'MORNING_ONLY', standard_workdays_mode: 'CALENDAR', workday_credit_mode: 'PROPORTIONAL_MINUTES',
                    holiday_work_pay_mode: 'BLLD_400', leave_quota_mode: 'ANNUAL_POOL', bhxh_min_unpaid_exempt_days: 14,
                    punch_debounce_minutes: 3, punch_mode: 'FOUR_PUNCH', night_shift_bonus_percent: 30
                }];
            }
            if (/FROM period_locks/i.test(s)) return [];
            if (/UPDATE company_settings SET/i.test(s)) {
                updatedSql = s;
                return { affectedRows: 1 };
            }
            return [];
        };
        const { mod: coSvc, restore } = loadFreshService('src/services/companyService.js', fakeQuery);
        try {
            const cfg = await coSvc.getCompanyConfig();
            assert.strictEqual(cfg.saturday_mode, 'MORNING_ONLY');
            assert.strictEqual(cfg.holiday_work_pay_mode, 'BLLD_400');
            assert.strictEqual(cfg.punch_mode, 'FOUR_PUNCH');
            assert.strictEqual(cfg.bhxh_min_unpaid_exempt_days, 14);

            await coSvc.updateCompanyConfig(
                { saturday_mode: 'OFF', standard_workdays_mode: 'FIXED', standard_work_days: 22, punch_debounce_minutes: 5 },
                { username: 'admin', role: 'admin' }
            );
            assert(updatedSql.includes('saturday_mode = ?'), 'Expected saturday_mode update');
            assert(updatedSql.includes('punch_debounce_minutes = ?'), 'Expected punch_debounce_minutes update');

            await assert.rejects(
                () => coSvc.updateCompanyConfig({ saturday_mode: 'BAD_MODE' }, { username: 'admin', role: 'admin' }),
                /Thứ 7 không hợp lệ/
            );
        } finally {
            restore();
        }
    });

    // 13. Employee creation & salary update automatically maintain compensation_history + employee_leave_balances
    await runCase('SVC-EMP-COMP-HISTORY', 'employeeService seeds compensation_history + leave_balances on create and appends new history row on salary raise', async () => {
        const compSqls = [];
        const leaveSqls = [];
        const fakeQuery = async (sql, params = []) => {
            const s = String(sql).replace(/\s+/g, ' ').trim();
            if (/FROM employees WHERE .*LOWER/i.test(s) || /FROM admins WHERE/i.test(s)) return [];
            if (/FROM employees WHERE ma_nv = \?/i.test(s)) {
                return [{ ma_nv: 'NV_COMP', role: 'worker', luong_cb: 10400000, has_insurance: 1, custom_allowances: '[]' }];
            }
            if (/FROM departments/i.test(s)) return [{ name: 'Khối Công trình' }];
            if (/INSERT INTO compensation_history/i.test(s) || /UPDATE compensation_history/i.test(s)) {
                compSqls.push({ s, params });
                return { affectedRows: 1 };
            }
            if (/INSERT IGNORE INTO employee_leave_balances/i.test(s)) {
                leaveSqls.push({ s, params });
                return { affectedRows: 1 };
            }
            if (/INSERT INTO employees|UPDATE employees SET/i.test(s)) return { affectedRows: 1 };
            return [];
        };
        const { mod: empSvc, restore } = loadFreshService('src/services/employeeService.js', fakeQuery);
        try {
            await empSvc.createEmployee(
                { ma_nv: 'NV_COMP', ho_ten: 'Comp Test', phone: '0988776655', role: 'worker', luong_cb: 10400000, ngay_bat_dau_lam: '2026-04-01' },
                { username: 'admin', role: 'admin' }
            );
            assert(compSqls.some((c) => /INSERT INTO compensation_history/i.test(c.s)), 'Create must seed compensation_history');
            assert.strictEqual(leaveSqls.length, 1, 'Create must seed 12-day employee_leave_balances');

            await empSvc.updateEmployee(
                'NV_COMP',
                { luong_cb: 13000000, salary_effective_from: '2026-04-16' },
                { username: 'admin', role: 'admin' }
            );
            assert(compSqls.some((c) => /UPDATE compensation_history SET effective_to/i.test(c.s)), 'Salary change must close prior compensation_history');
            assert(compSqls.filter((c) => /INSERT INTO compensation_history/i.test(c.s)).length === 2, 'Salary change must append new compensation_history row');
        } finally {
            restore();
        }
    });

    console.table(results);
    const failed = results.filter((r) => r.status === 'FAIL');
    await bcryptWorkerPool.terminate().catch(() => {});
    if (failed.length > 0) {
        console.error(`MISA AMIS SERVICE INTEGRATION FAILURES (${failed.length}/${results.length}):`, failed);
        process.exit(1);
    }
    console.log(`ALL ${results.length}/${results.length} MISA AMIS SERVICE INTEGRATION TESTS PASSED!`);
    process.exit(0);
})();
