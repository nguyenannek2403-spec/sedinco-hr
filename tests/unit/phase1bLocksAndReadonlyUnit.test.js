/**
 * Phase 1B-2 Unit Tests (Zero-DB standalone)
 * Verifies:
 *  - Shared assertPeriodUnlocked(txQuery, month, year) & listMonthsInDateRange
 *  - Locked period blocks cancelRequest, createOtPreRegistration, adjustSalary,
 *    updateAttendanceDaily, holiday create/update/delete, and payroll-affecting company settings
 *  - Non-payroll company settings remain editable when current month is locked;
 *    payroll settings remain editable when only a past month is locked
 *  - Holiday date-range overlap check returns 409 HOLIDAY_OVERLAP
 *  - Soft-delete employees.deleted_at (DDL + indexes + deleteEmployee + getAllEmployees + getEmployeeById + auth revocation)
 *  - Zero-write GET paths across payroll, attendance, and employee services (including no runtime ALTER TABLE)
 *  - MySQL GET_LOCK/RELEASE_LOCK connection-scoped schedulerLock helper & scheduler wiring
 *  - Distributed tiered createRateLimiter using login_rate_limits (429 + Retry-After + fail-open + route wiring)
 */
process.env.NODE_ENV = 'test';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '../..');
const backendRoot = path.join(repoRoot, 'sedinco_backend');

const dbPath = path.join(backendRoot, 'src/config/db.js');
const periodLockGuardPath = path.join(backendRoot, 'src/utils/periodLockGuard.js');
const schedulerLockPath = path.join(backendRoot, 'src/utils/schedulerLock.js');
const rateLimitMiddlewarePath = path.join(backendRoot, 'src/middlewares/rateLimitMiddleware.js');
const authMiddlewarePath = path.join(backendRoot, 'src/middlewares/authMiddleware.js');
const employeeServicePath = path.join(backendRoot, 'src/services/employeeService.js');
const payrollServicePath = path.join(backendRoot, 'src/services/payrollService.js');
const attendanceServicePath = path.join(backendRoot, 'src/services/attendanceService.js');
const requestServicePath = path.join(backendRoot, 'src/services/requestService.js');
const holidayServicePath = path.join(backendRoot, 'src/services/holidayService.js');
const companyServicePath = path.join(backendRoot, 'src/services/companyService.js');
const departmentServicePath = path.join(backendRoot, 'src/services/departmentService.js');
const notificationServicePath = path.join(backendRoot, 'src/services/notificationService.js');
const mediaLifecycleServicePath = path.join(backendRoot, 'src/services/mediaLifecycleService.js');
const cloudinaryMonitorPath = path.join(backendRoot, 'src/services/cloudinaryUsageMonitor.js');
const payrollControllerPath = path.join(backendRoot, 'src/controllers/payrollController.js');
const initDbPath = path.join(backendRoot, 'src/database/initDb.js');
const authRoutesPath = path.join(backendRoot, 'src/routes/authRoutes.js');
const payrollRoutesPath = path.join(backendRoot, 'src/routes/payrollRoutes.js');
const employeeRoutesPath = path.join(backendRoot, 'src/routes/employeeRoutes.js');

const MANAGED_PATHS = [
    dbPath,
    periodLockGuardPath,
    schedulerLockPath,
    rateLimitMiddlewarePath,
    authMiddlewarePath,
    employeeServicePath,
    payrollServicePath,
    attendanceServicePath,
    requestServicePath,
    holidayServicePath,
    companyServicePath,
    departmentServicePath,
    notificationServicePath,
    mediaLifecycleServicePath,
    cloudinaryMonitorPath,
    payrollControllerPath,
    initDbPath
];

async function withMockedDb(mockQueryFn, fn, { onTransaction = null, mockPool = null } = {}) {
    const saved = new Map();
    for (const p of MANAGED_PATHS) {
        saved.set(p, require.cache[p]);
        delete require.cache[p];
    }

    const txRunner = async (cb) => {
        if (typeof onTransaction === 'function') onTransaction();
        const txQuery = (sql, params = []) => mockQueryFn(sql, params, { inTx: true });
        return cb(txQuery, { query: txQuery });
    };

    const defaultPool = mockPool || {
        getConnection(cb) {
            const conn = {
                query(sql, params, qCb) {
                    const callback = typeof params === 'function' ? params : qCb;
                    const args = typeof params === 'function' ? [] : params;
                    Promise.resolve(mockQueryFn(sql, args, { inTx: false, connection: conn }))
                        .then((rows) => callback(null, rows))
                        .catch((err) => callback(err));
                },
                release() {}
            };
            cb(null, conn);
        },
        promise() {
            return {
                async query(sql, params = []) {
                    return [await mockQueryFn(sql, params, { inTx: false })];
                }
            };
        },
        async query(sql, params = []) {
            return [await mockQueryFn(sql, params, { inTx: false })];
        }
    };

    require.cache[dbPath] = {
        id: dbPath,
        filename: dbPath,
        loaded: true,
        exports: {
            query: (sql, params = []) => mockQueryFn(sql, params, { inTx: false }),
            pool: defaultPool,
            withTransaction: txRunner,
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

function createMockRes() {
    const res = {
        statusCode: 200,
        headers: {},
        body: null,
        setHeader(k, v) {
            this.headers[String(k).toLowerCase()] = v;
        },
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        }
    };
    return res;
}

const WRITE_SQL_RE = /^\s*(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE|REPLACE)\b/i;

function assertZeroWrites(queries, label) {
    const writes = queries.filter((q) => WRITE_SQL_RE.test(q.sql));
    assert.strictEqual(
        writes.length,
        0,
        `${label}: expected 0 write/DDL queries, found ${writes.length}: ${writes.map((w) => w.sql.trim().slice(0, 80)).join(' | ')}`
    );
}

async function runTests() {
    let passed = 0;
    const test = async (name, fn) => {
        await fn();
        passed++;
        console.log(`  PASS: ${name}`);
    };

    console.log('Running Phase 1B-2 Locks, Soft-Delete & Read-Only GET Unit Tests...');

    // 1. periodLockGuard helper
    await test('P1B2-LOCK-01: assertPeriodUnlocked uses period_locks (month, year) FOR UPDATE and throws 400 PERIOD_LOCKED', async () => {
        const { assertPeriodUnlocked, listMonthsInDateRange, parseIsoMonthYear } = require(periodLockGuardPath);
        assert.deepStrictEqual(
            parseIsoMonthYear(new Date('2026-04-01T00:00:00+07:00')),
            { year: 2026, month: 4 },
            'Date at VN midnight on 1st of month must resolve to April, not March (UTC)'
        );
        assert.deepStrictEqual(
            listMonthsInDateRange('2026-11-28', '2027-01-03'),
            [
                { month: 11, year: 2026 },
                { month: 12, year: 2026 },
                { month: 1, year: 2027 }
            ]
        );

        const seen = [];
        await assertPeriodUnlocked(async (sql, params) => {
            seen.push({ sql, params });
            return [{ is_locked: 0 }];
        }, 11, 2026);
        assert(/FROM\s+period_locks/i.test(seen[0].sql));
        assert(/WHERE\s+month\s*=\s*\?\s+AND\s+year\s*=\s*\?/i.test(seen[0].sql));
        assert(/FOR\s+UPDATE/i.test(seen[0].sql));
        assert.deepStrictEqual(seen[0].params, [11, 2026]);

        await assert.rejects(
            () => assertPeriodUnlocked(async () => [{ is_locked: 1 }], 11, 2026),
            (err) => err.statusCode === 400 && err.code === 'PERIOD_LOCKED'
        );
    });

    // 2. requestService.cancelRequest checks period lock inside withTransaction
    await test('P1B2-REQ-01: cancelRequest checks period_locks inside withTransaction across multi-month range', async () => {
        const queries = [];
        let txCount = 0;
        await withMockedDb(
            async (sql, params, meta) => {
                queries.push({ sql, params, inTx: meta.inTx });
                if (/SELECT\s+.*FROM requests WHERE id = \? FOR UPDATE/i.test(sql)) {
                    return [{
                        id: 99,
                        employee_id: 'NV001',
                        status: 'pending',
                        request_date: '2026-10-30',
                        start_datetime: '2026-10-30 08:00:00',
                        end_datetime: '2026-11-02 17:30:00'
                    }];
                }
                if (/FROM period_locks/i.test(sql)) {
                    return params[0] === 11 && params[1] === 2026 ? [{ is_locked: 1 }] : [{ is_locked: 0 }];
                }
                return { affectedRows: 1 };
            },
            async () => {
                const requestService = require(requestServicePath);
                await assert.rejects(
                    () => requestService.cancelRequest(99, { ma_nv: 'NV001', role: 'worker' }),
                    (err) => err.statusCode === 400 && err.code === 'PERIOD_LOCKED'
                );
                assert.strictEqual(txCount, 1);
                const lockChecks = queries.filter((q) => /FROM period_locks/i.test(q.sql));
                assert(lockChecks.length >= 2, 'must check both start month and end month');
                assert(lockChecks.every((q) => q.inTx), 'all period_locks checks must run inside withTransaction');
                assert(!queries.some((q) => /UPDATE requests SET status = 'cancelled'/i.test(q.sql)), 'must not cancel when locked');
            },
            { onTransaction: () => { txCount++; } }
        );
    });

    // 3. requestService.createOtPreRegistration checks period lock inside withTransaction
    await test('P1B2-REQ-02: createOtPreRegistration checks period_locks inside withTransaction (no racy pre-check)', async () => {
        const queries = [];
        let txCount = 0;
        await withMockedDb(
            async (sql, params, meta) => {
                queries.push({ sql, params, inTx: meta.inTx });
                if (/FROM period_locks/i.test(sql)) return [{ is_locked: 1 }];
                return [];
            },
            async () => {
                const requestService = require(requestServicePath);
                await assert.rejects(
                    () => requestService.createOtPreRegistration({
                        employee_id: 'NV001',
                        work_date: '2026-11-15',
                        expected_hours: 2,
                        reason: 'OT',
                        current_user: { ma_nv: 'NV001', role: 'worker' }
                    }),
                    (err) => err.statusCode === 400 && err.code === 'PERIOD_LOCKED'
                );
                assert.strictEqual(txCount, 1);
                const lockChecks = queries.filter((q) => /FROM period_locks/i.test(q.sql));
                assert.strictEqual(lockChecks.length, 1);
                assert(lockChecks[0].inTx, 'period_locks check must be inside withTransaction');
                assert(!queries.some((q) => /INSERT INTO ot_registrations/i.test(q.sql)));
            },
            { onTransaction: () => { txCount++; } }
        );
    });

    // 4. payrollService.adjustSalary + attendanceService.updateAttendanceDaily lock checks inside tx
    await test('P1B2-PAY-01: adjustSalary and updateAttendanceDaily enforce PERIOD_LOCKED inside withTransaction', async () => {
        const payQueries = [];
        let payTx = 0;
        await withMockedDb(
            async (sql, params, meta) => {
                payQueries.push({ sql, params, inTx: meta.inTx });
                if (/FROM employees WHERE ma_nv = \?/i.test(sql)) return [{ ma_nv: 'NV001', role: 'worker' }];
                if (/FROM period_locks/i.test(sql)) return [{ is_locked: 1 }];
                return { affectedRows: 1 };
            },
            async () => {
                const payrollService = require(payrollServicePath);
                await assert.rejects(
                    () => payrollService.adjustSalary({
                        ma_nv: 'NV001', month: 11, year: 2026, bonus_amount: 500000,
                        current_user: { username: 'admin', role: 'admin' }
                    }),
                    (err) => err.statusCode === 400 && err.code === 'PERIOD_LOCKED'
                );
                assert.strictEqual(payTx, 1);
                assert(payQueries.some((q) => /FROM period_locks/i.test(q.sql) && q.inTx && /FOR UPDATE/i.test(q.sql)));
            },
            { onTransaction: () => { payTx++; } }
        );

        const attQueries = [];
        let attTx = 0;
        await withMockedDb(
            async (sql, params, meta) => {
                attQueries.push({ sql, params, inTx: meta.inTx });
                if (/FROM period_locks/i.test(sql)) return [{ is_locked: 1 }];
                if (/FROM employees WHERE ma_nv = \?/i.test(sql)) return [{ is_locked: 0, status: 'active' }];
                return { affectedRows: 1 };
            },
            async () => {
                const attendanceService = require(attendanceServicePath);
                await assert.rejects(
                    () => attendanceService.updateAttendanceDaily({
                        ma_nv: 'NV001', dateStr: '2026-11-12', status: '1', hours: 0,
                        current_user: { username: 'admin', role: 'admin' }
                    }),
                    (err) => err.statusCode === 400 && err.code === 'PERIOD_LOCKED'
                );
                assert.strictEqual(attTx, 1);
                assert(attQueries.some((q) => /FROM period_locks/i.test(q.sql) && q.inTx && /FOR UPDATE/i.test(q.sql)));
                assert(!attQueries.some((q) => /INSERT INTO attendance_logs|DELETE FROM attendance_logs/i.test(q.sql)));
            },
            { onTransaction: () => { attTx++; } }
        );
    });

    // 5. holidayService period lock + date-range overlap check returning 409 HOLIDAY_OVERLAP
    await test('P1B2-HOL-01: holidayService enforces period lock in tx and rejects overlapping ranges with 409 HOLIDAY_OVERLAP', async () => {
        const lockQueries = [];
        await withMockedDb(
            async (sql, params, meta) => {
                lockQueries.push({ sql, params, inTx: meta.inTx });
                if (/FROM period_locks/i.test(sql)) return [{ is_locked: 1 }];
                if (/FROM public_holidays WHERE id = \?/i.test(sql)) {
                    return [{ id: 5, holiday_name: 'Old', start_date: '2026-11-01', end_date: '2026-11-02', salary_multiplier: 3 }];
                }
                return [];
            },
            async () => {
                const holidayService = require(holidayServicePath);
                await assert.rejects(
                    () => holidayService.createHoliday('Test', '2026-11-01', '2026-11-02', 3, { username: 'admin', role: 'admin' }),
                    (err) => err.statusCode === 400 && err.code === 'PERIOD_LOCKED'
                );
                await assert.rejects(
                    () => holidayService.updateHoliday(5, 'Test', '2026-12-01', '2026-12-02', 3, { username: 'admin', role: 'admin' }),
                    (err) => err.statusCode === 400 && err.code === 'PERIOD_LOCKED'
                );
                await assert.rejects(
                    () => holidayService.deleteHoliday(5, { username: 'admin', role: 'admin' }),
                    (err) => err.statusCode === 400 && err.code === 'PERIOD_LOCKED'
                );
                assert(lockQueries.filter((q) => /FROM period_locks/i.test(q.sql)).every((q) => q.inTx));
            }
        );

        const overlapQueries = [];
        await withMockedDb(
            async (sql, params, meta) => {
                overlapQueries.push({ sql, params, inTx: meta.inTx });
                if (/FROM period_locks/i.test(sql)) return [{ is_locked: 0 }];
                if (/FROM public_holidays WHERE id = \?/i.test(sql)) {
                    return [{ id: 10, holiday_name: 'Existing', start_date: '2026-04-20', end_date: '2026-04-20', salary_multiplier: 3 }];
                }
                if (/NOT\s*\(\s*end_date\s*<\s*\?\s*OR\s*start_date\s*>\s*\?\s*\)/i.test(sql)) {
                    return [{ id: 2, holiday_name: '30/4 - 1/5', start_date: '2026-04-30', end_date: '2026-05-01' }];
                }
                return { insertId: 11, affectedRows: 1 };
            },
            async () => {
                const holidayService = require(holidayServicePath);
                await assert.rejects(
                    () => holidayService.createHoliday('Partial Overlap', '2026-04-29', '2026-04-30', 3, { username: 'admin', role: 'admin' }),
                    (err) => err.statusCode === 409 && err.code === 'HOLIDAY_OVERLAP'
                );
                await assert.rejects(
                    () => holidayService.updateHoliday(10, 'Partial Overlap', '2026-05-01', '2026-05-03', 3, { username: 'admin', role: 'admin' }),
                    (err) => err.statusCode === 409 && err.code === 'HOLIDAY_OVERLAP'
                );
                assert(overlapQueries.some((q) => /NOT\s*\(\s*end_date\s*<\s*\?\s*OR\s*start_date\s*>\s*\?\s*\)/i.test(q.sql) && q.inTx));
            }
        );
    });

    // 6. companyService.updateCompanyConfig selective lock guard
    await test('P1B2-CMP-01: companyService blocks payroll-field mutations only when current month is locked, allows GPS/name & past-locked months', async () => {
        const { getVietnamDateParts } = require(path.join(backendRoot, 'src/utils/timeHelper.js'));
        const vnNow = getVietnamDateParts();
        const baseRow = {
            id: 1,
            company_name: 'Sedinco Old',
            work_start: '08:00',
            lunch_start: '12:00',
            lunch_end: '13:30',
            work_end: '17:30',
            grace_period_minutes: 15,
            ot_rate_weekday: 1.5,
            insurance_rate: 10.5,
            latitude: 16.0544,
            longitude: 108.2022,
            radius_meters: 100
        };

        // Case A: Current month locked -> changing ot_rate_weekday blocked with 400 PERIOD_LOCKED
        await withMockedDb(
            async (sql, params) => {
                if (/FROM company_settings/i.test(sql) && /SELECT/i.test(sql)) return [baseRow];
                if (/FROM period_locks/i.test(sql)) {
                    return params[0] === vnNow.month && params[1] === vnNow.year ? [{ is_locked: 1 }] : [{ is_locked: 0 }];
                }
                return { affectedRows: 1 };
            },
            async () => {
                const companyService = require(companyServicePath);
                await assert.rejects(
                    () => companyService.updateCompanyConfig({ ot_rate_weekday: 2.0 }, { username: 'admin', role: 'admin' }),
                    (err) => err.statusCode === 400 && err.code === 'PERIOD_LOCKED'
                );

                // Updating non-payroll fields MUST succeed even when current month is locked
                const nonPayrollRes = await companyService.updateCompanyConfig(
                    { company_name: 'Sedinco New', latitude: 16.06, longitude: 108.21, office_ip_whitelist: '1.2.3.4' },
                    { username: 'admin', role: 'admin' }
                );
                assert.strictEqual(nonPayrollRes.success, true);

                // Re-submitting unchanged payroll field alongside company_name MUST NOT falsely block
                const unchangedRes = await companyService.updateCompanyConfig(
                    { company_name: 'Sedinco New 2', work_start: '08:00', ot_rate_weekday: 1.5 },
                    { username: 'admin', role: 'admin' }
                );
                assert.strictEqual(unchangedRes.success, true);
            }
        );

        // Case B: Only a past month is locked (current month unlocked) -> payroll field mutation succeeds
        await withMockedDb(
            async (sql, params) => {
                if (/FROM company_settings/i.test(sql) && /SELECT/i.test(sql)) return [baseRow];
                if (/FROM period_locks/i.test(sql)) {
                    return params[0] === vnNow.month && params[1] === vnNow.year ? [{ is_locked: 0 }] : [{ is_locked: 1 }];
                }
                return { affectedRows: 1 };
            },
            async () => {
                const companyService = require(companyServicePath);
                const res = await companyService.updateCompanyConfig({ ot_rate_weekday: 2.0 }, { username: 'admin', role: 'admin' });
                assert.strictEqual(res.success, true);
            }
        );
    });

    // 7. initDb DDL: employees.deleted_at + indexes
    await test('P1B2-DDL-01: initDb declares employees.deleted_at (1-column) and idx_att_dispute_period / idx_att_pay_period', async () => {
        const initSrc = fs.readFileSync(initDbPath, 'utf8');
        assert(/employees[\s\S]*deleted_at/.test(initSrc), 'initDatabase must add employees.deleted_at');
        assert(/name:\s*'deleted_at',\s*definition:\s*'DATETIME NULL'/.test(initSrc), 'ensureProductionSchemaUpToDate must declare deleted_at 1-column');
        assert(initSrc.includes("ensureTableIndex('attendance', 'idx_att_dispute_period', 'dispute_status, nam, thang')"), 'must ensure idx_att_dispute_period');
        assert(initSrc.includes("ensureTableIndex('attendance', 'idx_att_pay_period', 'nam, thang, payment_status')"), 'must ensure idx_att_pay_period');

        const executed = [];
        const mockDbPool = {
            promise() {
                return {
                    async query(sql, params = []) {
                        executed.push({ sql, params });
                        if (/SELECT DATABASE\(\)/i.test(sql)) return [[{ db_name: 'sedinco_test' }]];
                        if (/FROM INFORMATION_SCHEMA\.TABLES/i.test(sql)) {
                            return [[{ TABLE_NAME: 'employees' }, { TABLE_NAME: 'attendance' }]];
                        }
                        if (/FROM INFORMATION_SCHEMA\.COLUMNS/i.test(sql)) {
                            return [[]];
                        }
                        if (/FROM INFORMATION_SCHEMA\.STATISTICS/i.test(sql)) {
                            return [[]];
                        }
                        return [[]];
                    }
                };
            }
        };
        await withMockedDb(async () => [], async () => {
            const { ensureProductionSchemaUpToDate } = require(initDbPath);
            const summary = await ensureProductionSchemaUpToDate(mockDbPool);
            assert(summary.addedColumns.includes('employees.deleted_at'));
            assert(summary.addedIndexes.includes('attendance.idx_att_dispute_period'));
            assert(summary.addedIndexes.includes('attendance.idx_att_pay_period'));
        });
    });

    // 8. Soft-delete employee with history, hard-delete without history, getAllEmployees filter, getEmployeeById preserves archived
    await test('P1B2-EMP-01: deleteEmployee soft-deletes employees with history and hard-deletes employees without history', async () => {
        const queriesWithHistory = [];
        await withMockedDb(
            async (sql, params, meta) => {
                queriesWithHistory.push({ sql, params, inTx: meta.inTx });
                if (/FROM employees WHERE ma_nv = \?/i.test(sql)) {
                    return [{ ma_nv: 'NV_HIST', role: 'worker', avatar_url: 'https://res.cloudinary.com/x/a.png', deleted_at: null }];
                }
                if (/FROM attendance WHERE ma_nv = \?/i.test(sql)) return [{ 1: 1 }];
                return { affectedRows: 1 };
            },
            async () => {
                const employeeService = require(employeeServicePath);
                const res = await employeeService.deleteEmployee('NV_HIST', { username: 'admin', role: 'admin' });
                assert.strictEqual(res.success, true);
                assert.strictEqual(res.soft_deleted, true);
                assert(queriesWithHistory.some((q) => /UPDATE employees SET deleted_at = NOW\(\), status = 'inactive', is_locked = 1, token_version = COALESCE\(token_version, 1\) \+ 1 WHERE ma_nv = \?/i.test(q.sql) && q.inTx));
                assert(!queriesWithHistory.some((q) => /DELETE FROM employees/i.test(q.sql)), 'must NOT hard-delete employee with history');
            }
        );

        const queriesOtHistory = [];
        await withMockedDb(
            async (sql, params, meta) => {
                queriesOtHistory.push({ sql, params, inTx: meta.inTx });
                if (/FROM employees WHERE ma_nv = \?/i.test(sql)) {
                    return [{ ma_nv: 'NV_OT', role: 'worker', avatar_url: null, deleted_at: null }];
                }
                if (/FROM ot_registrations WHERE employee_id = \?/i.test(sql)) return [{ 1: 1 }];
                return { affectedRows: 1 };
            },
            async () => {
                const employeeService = require(employeeServicePath);
                const res = await employeeService.deleteEmployee('NV_OT', { username: 'admin', role: 'admin' });
                assert.strictEqual(res.soft_deleted, true, 'ot_registrations history must trigger soft-delete');
                await employeeService.getPendingDeviceChanges();
                const devQ = queriesOtHistory.find((q) => /pending_device_id/i.test(q.sql));
                assert(/deleted_at\s+IS\s+NULL/i.test(devQ.sql), 'getPendingDeviceChanges must filter deleted_at IS NULL');
            }
        );

        const queriesNoHistory = [];
        await withMockedDb(
            async (sql, params, meta) => {
                queriesNoHistory.push({ sql, params, inTx: meta.inTx });
                if (/FROM employees WHERE ma_nv = \?/i.test(sql)) {
                    return [{ ma_nv: 'NV_NEW', role: 'worker', avatar_url: null, deleted_at: null }];
                }
                if (/FROM (attendance|attendance_logs|requests|payroll_disputes)/i.test(sql)) return [];
                return { affectedRows: 1 };
            },
            async () => {
                const employeeService = require(employeeServicePath);
                const res = await employeeService.deleteEmployee('NV_NEW', { username: 'admin', role: 'admin' });
                assert.strictEqual(res.success, true);
                assert.strictEqual(res.soft_deleted, false);
                assert(queriesNoHistory.some((q) => /DELETE FROM employees WHERE ma_nv\s*=\s*\?/i.test(q.sql) && q.inTx));
            }
        );

        // getAllEmployees filters deleted_at IS NULL by default, includeDeleted bypasses filter, getEmployeeById still returns archived
        const readQueries = [];
        await withMockedDb(
            async (sql, params) => {
                readQueries.push({ sql, params });
                if (/FROM employees/i.test(sql)) return [{ ma_nv: 'NV_ARCH', ho_ten: 'Archived', role: 'worker', deleted_at: '2026-11-01 10:00:00' }];
                return [];
            },
            async () => {
                const employeeService = require(employeeServicePath);
                await employeeService.getAllEmployees({}, { username: 'admin', role: 'admin' });
                await employeeService.getAllEmployees({ includeDeleted: true }, { username: 'admin', role: 'admin' });
                const byId = await employeeService.getEmployeeById('NV_ARCH', { username: 'admin', role: 'admin' });
                assert.strictEqual(byId.ma_nv, 'NV_ARCH');

                const empSelects = readQueries.filter((q) => /FROM employees/i.test(q.sql) && !/WHERE ma_nv = \?/i.test(q.sql));
                assert(/WHERE\s+deleted_at\s+IS\s+NULL/i.test(empSelects[0].sql), 'default getAllEmployees must filter deleted_at IS NULL');
                assert(!/deleted_at\s+IS\s+NULL/i.test(empSelects[1].sql), 'includeDeleted=true must include soft-deleted employees');
                assertZeroWrites(readQueries, 'employeeService GET');
            }
        );
    });

    // 9. authMiddleware treats employees.deleted_at IS NOT NULL as revoked
    await test('P1B2-AUTH-01: authenticateToken rejects soft-deleted employee with 403 ACCOUNT_REVOKED', async () => {
        await withMockedDb(
            async (sql) => {
                if (/FROM revoked_tokens/i.test(sql)) return [];
                if (/FROM employees WHERE ma_nv = \?/i.test(sql)) {
                    return [{ ma_nv: 'NV_DEL', role: 'worker', status: 'active', is_locked: 0, deleted_at: '2026-12-01 09:00:00', token_version: 1 }];
                }
                return [];
            },
            async () => {
                const { generateToken, authenticateToken } = require(authMiddlewarePath);
                const token = generateToken({ ma_nv: 'NV_DEL', role: 'worker', token_version: 1 });
                const req = { headers: { authorization: `Bearer ${token}` } };
                const res = createMockRes();
                let nextCalled = false;
                await authenticateToken(req, res, () => { nextCalled = true; });
                assert.strictEqual(nextCalled, false);
                assert.strictEqual(res.statusCode, 403);
                assert.strictEqual(res.body.code, 'ACCOUNT_REVOKED');
            }
        );
    });

    // 10. Zero-write GET verification across payroll & attendance services
    await test('P1B2-RO-01: all payroll and attendance GET methods execute 0 write/DDL queries', async () => {
        const queries = [];
        await withMockedDb(
            async (sql, params) => {
                queries.push({ sql, params });
                if (/FROM accountant_permissions/i.test(sql)) {
                    return [{ permission_key: 'accountant_manual_checkin', is_enabled: 0 }];
                }
                if (/FROM company_settings/i.test(sql)) return [{ id: 1, work_start: '08:00', lunch_start: '12:00', lunch_end: '13:30', work_end: '17:30' }];
                if (/FROM employees/i.test(sql)) {
                    const isAcct = params && params[0] === 'KT01';
                    return [{
                        ma_nv: isAcct ? 'KT01' : 'NV001',
                        ho_ten: isAcct ? 'Ke Toan' : 'Worker',
                        role: isAcct ? 'accountant' : 'worker',
                        status: 'active',
                        luong_cb: 10000000,
                        shift_type: 'FULL_DAY'
                    }];
                }
                if (/FROM period_locks/i.test(sql)) return [{ month: 11, year: 2026, is_locked: 0 }];
                if (/FROM payroll_periods/i.test(sql)) return [{ status: 'DRAFT', payment_status: 'UNPAID' }];
                return [];
            },
            async () => {
                const payrollService = require(payrollServicePath);
                const attendanceService = require(attendanceServicePath);

                await payrollService.calculateMonthlyPayroll(11, 2026);
                await payrollService.getMyPayroll('NV001', 11, 2026);
                await payrollService.getMyPayroll('KT01', 11, 2026);
                await payrollService.getEmployeePayrollDetail('NV001', 11, 2026);

                await attendanceService.getTodayEffectiveStatus('NV001');
                await attendanceService.getTodayEffectiveStatus('KT01', null, { ma_nv: 'KT01', role: 'accountant' });
                await attendanceService.getMyAttendance('NV001', 11, 2026);
                await attendanceService.getMyAttendance('KT01', 11, 2026);
                await attendanceService.getAttendanceMatrix(11, 2026);
                await attendanceService.getPeriodLockStatus(11, 2026, { username: 'admin', role: 'admin' });

                assertZeroWrites(queries, 'payroll + attendance GET');
            }
        );
    });

    // 11. schedulerLock connection-scoped GET_LOCK / RELEASE_LOCK
    await test('P1B2-SCH-01: withAdvisoryLock runs GET_LOCK, fn, RELEASE_LOCK on SAME connection and releases on success/skip/error', async () => {
        const events = [];
        const makePool = (acquiredVal) => ({
            getConnection(cb) {
                const connId = Symbol('conn');
                const conn = {
                    connId,
                    query(sql, params, qCb) {
                        const callback = typeof params === 'function' ? params : qCb;
                        const args = typeof params === 'function' ? [] : params;
                        events.push({ type: 'query', connId, sql, args });
                        if (/GET_LOCK/i.test(sql)) return callback(null, [{ acquired: acquiredVal }]);
                        if (/RELEASE_LOCK/i.test(sql)) return callback(null, [{ released: 1 }]);
                        return callback(null, []);
                    },
                    release() {
                        events.push({ type: 'release', connId });
                    }
                };
                cb(null, conn);
            }
        });

        await withMockedDb(async () => [], async () => {
            const { withAdvisoryLock } = require(schedulerLockPath);

            // Acquired = 1
            events.length = 0;
            const ok = await withAdvisoryLock('job_a', async () => {
                events.push({ type: 'fn' });
                return 42;
            }, { timeoutSeconds: 0, poolOverride: makePool(1) });
            assert.deepStrictEqual(ok, { acquired: true, skipped: false, result: 42 });
            assert.strictEqual(events.length, 4);
            assert.strictEqual(events[0].connId, events[2].connId, 'RELEASE_LOCK must use SAME connection as GET_LOCK');
            assert.strictEqual(events[0].connId, events[3].connId, 'release must be on SAME connection');
            assert(/GET_LOCK/i.test(events[0].sql));
            assert.strictEqual(events[1].type, 'fn');
            assert(/RELEASE_LOCK/i.test(events[2].sql));
            assert.strictEqual(events[3].type, 'release');

            // Acquired = 0 (skip cleanly)
            events.length = 0;
            const skipped = await withAdvisoryLock('job_a', async () => {
                events.push({ type: 'fn' });
                return 99;
            }, { poolOverride: makePool(0) });
            assert.deepStrictEqual(skipped, { acquired: false, skipped: true });
            assert(!events.some((e) => e.type === 'fn'), 'fn must not run when lock not acquired');
            assert(!events.some((e) => e.type === 'query' && /RELEASE_LOCK/i.test(e.sql)), 'must not release unacquired lock');
            assert.strictEqual(events[events.length - 1].type, 'release');

            // fn throws -> still RELEASE_LOCK and release connection
            events.length = 0;
            await assert.rejects(
                () => withAdvisoryLock('job_a', async () => { throw new Error('boom'); }, { poolOverride: makePool(1) }),
                /boom/
            );
            assert.strictEqual(events[0].connId, events[1].connId);
            assert(/RELEASE_LOCK/i.test(events[1].sql));
            assert.strictEqual(events[2].type, 'release');
        });

        const attSrc = fs.readFileSync(attendanceServicePath, 'utf8');
        const cloudSrc = fs.readFileSync(cloudinaryMonitorPath, 'utf8');
        assert(attSrc.includes('withAdvisoryLock'), 'attendance scheduler must use withAdvisoryLock');
        assert(cloudSrc.includes('withAdvisoryLock'), 'cloudinary scheduler must use withAdvisoryLock');
    });

    // 12. rateLimitMiddleware: login_rate_limits store, 429 + Retry-After, key truncation, fail-open, route wiring
    await test('P1B2-RL-01: createRateLimiter enforces 429 + Retry-After via login_rate_limits and fails open on DB error', async () => {
        const { createRateLimiter } = require(rateLimitMiddlewarePath);
        const store = new Map();
        const mockStoreQuery = async (sql, params) => {
            if (/INSERT INTO login_rate_limits/i.test(sql)) {
                const key = params[0];
                const cur = store.get(key) || { count: 0, elapsed: 12 };
                cur.count += 1;
                store.set(key, cur);
                return { affectedRows: 1 };
            }
            if (/SELECT attempt_count/i.test(sql)) {
                const cur = store.get(params[0]);
                return cur ? [{ attempt_count: cur.count, elapsed_sec: cur.elapsed }] : [];
            }
            return [];
        };

        const mw = createRateLimiter({
            scope: 'test_burst',
            windowSeconds: 60,
            maxRequests: 2,
            storeQuery: mockStoreQuery
        });

        const longUser = 'U'.repeat(250);
        const req = { user: { ma_nv: longUser }, ip: '127.0.0.1' };
        let nextCalls = 0;

        const r1 = createMockRes();
        await mw(req, r1, () => { nextCalls++; });
        const r2 = createMockRes();
        await mw(req, r2, () => { nextCalls++; });
        const r3 = createMockRes();
        await mw(req, r3, () => { nextCalls++; });

        assert.strictEqual(nextCalls, 2);
        assert.strictEqual(r3.statusCode, 429);
        assert.strictEqual(r3.body.code, 'RATE_LIMITED');
        assert.strictEqual(r3.headers['retry-after'], '48');
        const storedKey = [...store.keys()][0];
        assert(storedKey.length <= 191, `key_name length ${storedKey.length} must fit VARCHAR(191)`);

        // Fail-open when DB throws
        const failOpenMw = createRateLimiter({
            scope: 'fail_open',
            windowSeconds: 60,
            maxRequests: 1,
            storeQuery: async () => { throw new Error('ER_NO_SUCH_TABLE'); }
        });
        let failOpenNext = false;
        const rFail = createMockRes();
        await failOpenMw({ ip: '1.1.1.1' }, rFail, () => { failOpenNext = true; });
        assert.strictEqual(failOpenNext, true, 'must fail open on rate-limit store error');

        // Route wiring verification
        const authSrc = fs.readFileSync(authRoutesPath, 'utf8');
        const paySrc = fs.readFileSync(payrollRoutesPath, 'utf8');
        const empSrc = fs.readFileSync(employeeRoutesPath, 'utf8');
        assert(authSrc.includes('createRateLimiter') && /\/change-password[\s\S]*createRateLimiter|createRateLimiter[\s\S]*\/change-password/.test(authSrc));
        assert(paySrc.includes('createRateLimiter') && paySrc.includes("'/calculate'") && paySrc.includes("'/adjustments'"));
        assert(empSrc.includes('createRateLimiter'));
    });

    // 13. payrollController.calculatePayroll rejects locked periods before any settlement/dispute write
    await test('P1B2-PAY-02: payrollController.calculatePayroll returns 400 PERIOD_LOCKED with 0 writes on locked month', async () => {
        const queries = [];
        await withMockedDb(
            async (sql, params, meta) => {
                queries.push({ sql, params, inTx: meta.inTx });
                if (/FROM period_locks/i.test(sql)) return [{ is_locked: 1 }];
                return [];
            },
            async () => {
                const payrollController = require(payrollControllerPath);
                const req = { body: { month: 11, year: 2026 }, query: {}, user: { username: 'admin', role: 'admin' } };
                const res = createMockRes();
                let capturedErr = null;
                await payrollController.calculatePayroll(req, res, (err) => { capturedErr = err; });
                assert(capturedErr, 'expected next(err) to be called for locked period');
                assert.strictEqual(capturedErr.statusCode, 400);
                assert.strictEqual(capturedErr.code, 'PERIOD_LOCKED');
                assertZeroWrites(queries, 'POST /api/payroll/calculate on locked period');
            }
        );
    });

    console.log(`\nALL ${passed} Phase 1B-2 unit tests passed!`);
}

runTests().catch((err) => {
    console.error('\nFAIL:', err);
    process.exit(1);
});
