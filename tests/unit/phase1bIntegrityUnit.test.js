/**
 * Phase 1B-1 Data Integrity Unit Tests (Zero-DB standalone)
 * Verifies:
 *  - P1B-CUR-01/02: parseStrictVndAmount parses VN/ISO amounts ("10000000.50" -> 10000001, never 1000000050) and rejects invalid values with 400 INVALID_AMOUNT
 *  - P1B-EMP-01: employeeService create/update/sanitize use parseStrictVndAmount cleanly
 *  - P1B-ADJ-01: payrollService.adjustSalary runs inside withTransaction, rejects Infinity/NaN/negative/null with 400, preserves omitted fields
 *  - P1B-DDL-01: payroll_disputes DDL in initDatabase + ensureProductionSchemaUpToDate + REQUIRED_TABLES; destructive boot wipe removed
 *  - P1B-DISP-01: confirmOrDisputeSalary persists durable row in payroll_disputes and never NULLs evidence on CONFIRMED/RECEIVED
 *  - P1B-DISP-02: resolveSalaryDispute preserves dispute_reason/dispute_note/dispute_evidence_media, updates payroll_disputes, never downgrades RECEIVED
 *  - P1B-DISP-03: autoResolveSalaryDisputes & sendSalaryReport preserve evidence and update payroll_disputes
 *  - P1B-PAY-01: updateEmployeePaymentStatus selects report_sent_at so reverting PAID -> UNPAID preserves REPORT_SENT
 *  - P1B-IDEM-01: idempotencyMiddleware supports Idempotency-Key / X-Idempotency-Key on multipart/form-data before Busboy parsing
 */
process.env.NODE_ENV = 'test';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '../..');
const backendRoot = path.join(repoRoot, 'sedinco_backend');

const dbPath = path.join(backendRoot, 'src/config/db.js');
const currencyHelperPath = path.join(backendRoot, 'src/utils/currencyHelper.js');
const authMiddlewarePath = path.join(backendRoot, 'src/middlewares/authMiddleware.js');
const idempotencyMiddlewarePath = path.join(backendRoot, 'src/middlewares/idempotencyMiddleware.js');
const employeeServicePath = path.join(backendRoot, 'src/services/employeeService.js');
const payrollServicePath = path.join(backendRoot, 'src/services/payrollService.js');
const departmentServicePath = path.join(backendRoot, 'src/services/departmentService.js');
const notificationServicePath = path.join(backendRoot, 'src/services/notificationService.js');
const attendanceServicePath = path.join(backendRoot, 'src/services/attendanceService.js');
const mediaLifecycleServicePath = path.join(backendRoot, 'src/services/mediaLifecycleService.js');
const initDbPath = path.join(backendRoot, 'src/database/initDb.js');
const serverPath = path.join(backendRoot, 'src/server.js');

const MANAGED_PATHS = [
    dbPath,
    currencyHelperPath,
    authMiddlewarePath,
    idempotencyMiddlewarePath,
    employeeServicePath,
    payrollServicePath,
    departmentServicePath,
    notificationServicePath,
    attendanceServicePath,
    mediaLifecycleServicePath,
    initDbPath
];

async function withMockedDb(mockQueryFn, fn, { onTransaction = null } = {}) {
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

    require.cache[dbPath] = {
        id: dbPath,
        filename: dbPath,
        loaded: true,
        exports: {
            query: (sql, params = []) => mockQueryFn(sql, params, { inTx: false }),
            pool: {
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
            },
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
    let resolveDone;
    const done = new Promise((r) => { resolveDone = r; });
    const listeners = {};
    const res = {
        statusCode: 200,
        headers: {},
        body: null,
        headersSent: false,
        writableEnded: false,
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
            this.writableEnded = true;
            if (resolveDone) resolveDone(this);
            return this;
        },
        send(payload) {
            this.body = payload;
            this.headersSent = true;
            this.writableEnded = true;
            if (resolveDone) resolveDone(this);
            return this;
        },
        on(evt, cb) {
            listeners[evt] = listeners[evt] || [];
            listeners[evt].push(cb);
        },
        done
    };
    return res;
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
    // 1. parseStrictVndAmount valid inputs
    await runCase('P1B-CUR-01', 'parseStrictVndAmount parses VN thousand-separated & ISO decimal strings cleanly', () => {
        const { parseStrictVndAmount } = require(currencyHelperPath);
        assert.strictEqual(parseStrictVndAmount(10000000), 10000000);
        assert.strictEqual(parseStrictVndAmount(10000000.5), 10000001);
        assert.strictEqual(parseStrictVndAmount(0), 0);
        assert.strictEqual(parseStrictVndAmount(-0), 0);
        assert.strictEqual(parseStrictVndAmount('0'), 0);
        assert.strictEqual(parseStrictVndAmount('10.000.000'), 10000000);
        assert.strictEqual(parseStrictVndAmount('10,000,000'), 10000000);
        assert.strictEqual(parseStrictVndAmount('10.000.000 đ'), 10000000);
        assert.strictEqual(parseStrictVndAmount('10.000.000 VNĐ'), 10000000);
        assert.strictEqual(parseStrictVndAmount('10,000,000 VND'), 10000000);
        assert.strictEqual(parseStrictVndAmount('500.000'), 500000);
        assert.strictEqual(parseStrictVndAmount('500,000'), 500000);
        assert.strictEqual(parseStrictVndAmount('10.000.000,50'), 10000001);
        assert.strictEqual(parseStrictVndAmount('10,000,000.50'), 10000001);
        assert.strictEqual(parseStrictVndAmount('10000000.50'), 10000001, 'ISO decimal MUST NOT become 1000000050');
        assert.strictEqual(parseStrictVndAmount('10000000.50 đ'), 10000001);
        assert.strictEqual(parseStrictVndAmount('10000000.00'), 10000000);
        assert.strictEqual(parseStrictVndAmount('730000.00'), 730000);
        assert.strictEqual(parseStrictVndAmount('0.500'), 1);
        assert.strictEqual(parseStrictVndAmount('-5000', { allowNegative: true }), -5000);
        assert.strictEqual(parseStrictVndAmount('-10.000', { allowNegative: true }), -10000);
    });

    // 2. parseStrictVndAmount invalid inputs
    await runCase('P1B-CUR-02', 'parseStrictVndAmount rejects NaN, Infinity, negative, empty, non-numeric with 400 INVALID_AMOUNT', () => {
        const { parseStrictVndAmount } = require(currencyHelperPath);
        const invalidCases = [
            NaN,
            Infinity,
            -Infinity,
            'Infinity',
            '-Infinity',
            'NaN',
            'abc',
            '100 USD',
            '10.00.00',
            '10,00.000',
            '10..000',
            '1e5',
            '10 20',
            '--5000',
            '',
            '   ',
            null,
            undefined,
            {},
            [],
            true,
            -1,
            '-5000',
            '-0.4',
            1e20
        ];
        for (const bad of invalidCases) {
            assert.throws(
                () => parseStrictVndAmount(bad, { fieldName: 'bonus_amount' }),
                (err) => err && err.statusCode === 400 && err.code === 'INVALID_AMOUNT',
                `Expected 400 INVALID_AMOUNT for ${String(bad)}`
            );
        }
    });

    // 3. employeeService wiring
    await runCase('P1B-EMP-01', 'employeeService create/update/sanitize use parseStrictVndAmount cleanly', async () => {
        const captured = [];
        await withMockedDb(async (sql, params) => {
            captured.push({ sql: String(sql), params });
            if (/SELECT ma_nv, role, avatar_url/i.test(sql)) {
                return [{ ma_nv: 'NV01', role: 'worker', avatar_url: null, login_username: 'NV01', phone: null }];
            }
            if (/SELECT ma_nv FROM employees/i.test(sql)) return [];
            if (/SELECT username FROM admins/i.test(sql)) return [];
            if (/SELECT name FROM departments/i.test(sql)) return [{ name: 'Khối Văn phòng' }];
            if (/UPDATE employees/i.test(sql)) return { affectedRows: 1 };
            if (/INSERT INTO employees/i.test(sql)) return { affectedRows: 1 };
            return [];
        }, async () => {
            const employeeService = require(employeeServicePath);

            // sanitizeEmployeeRecord handles MySQL DECIMAL string "730000.00" -> 730000 (not 73000000!)
            const sanitized = employeeService.sanitizeEmployeeRecord({
                ma_nv: 'NV01',
                role: 'worker',
                phu_cap_an_trua: '730000.00',
                custom_allowances: null
            });
            assert.strictEqual(sanitized.custom_allowances[0].amount, 730000);

            // createEmployee parses "10000000.50" -> 10000001
            captured.length = 0;
            await employeeService.createEmployee(
                { ma_nv: 'NV99', ho_ten: 'Test Emp', luong_cb: '10000000.50', phu_cap_an_trua: '500.000 đ' },
                { username: 'admin', role: 'admin' }
            );
            const ins = captured.find((q) => /INSERT INTO employees/i.test(q.sql));
            assert(ins, 'Expected INSERT INTO employees');
            assert.strictEqual(ins.params[12], 10000001, `Expected luong_cb=10000001, got ${ins.params[12]}`);
            assert.strictEqual(ins.params[13], 500000, `Expected phu_cap_an_trua=500000, got ${ins.params[13]}`);

            // updateEmployee rejects Infinity / negative / invalid string
            for (const bad of [Infinity, 'Infinity', 'NaN', -1000, 'abc']) {
                await assert.rejects(
                    () => employeeService.updateEmployee('NV01', { luong_cb: bad }, { username: 'admin', role: 'admin' }),
                    (err) => err && err.statusCode === 400 && err.code === 'INVALID_AMOUNT',
                    `updateEmployee must reject luong_cb=${String(bad)} with 400 INVALID_AMOUNT`
                );
            }

            // updateEmployee parses "10000000.50" -> 10000001
            captured.length = 0;
            await employeeService.updateEmployee(
                'NV01',
                { luong_cb: '10000000.50', custom_allowances: [{ name: 'PC Xang', amount: '300.000 đ' }] },
                { username: 'admin', role: 'admin' }
            );
            const upd = captured.find((q) => /UPDATE employees SET/i.test(q.sql));
            assert(upd, 'Expected UPDATE employees');
            assert.strictEqual(upd.params[0], 10000001, `Expected updated luong_cb=10000001, got ${upd.params[0]}`);
            assert.deepStrictEqual(JSON.parse(upd.params[1]), [{ id: 'alw_1', name: 'PC Xang', amount: 300000 }]);
        });
    });

    // 4. adjustSalary validation + TX + partial update preservation
    await runCase('P1B-ADJ-01', 'payrollService.adjustSalary runs in withTransaction, rejects invalid/null inputs with 400, preserves omitted DB fields', async () => {
        let txCount = 0;
        const queries = [];
        const dbRow = { bonus_amount: 500000, penalty_amount: 100000, advance_deduction: 200000, adjustment_note: 'Existing' };

        await withMockedDb(async (sql, params, meta) => {
            queries.push({ sql: String(sql), params, inTx: meta.inTx });
            if (/SELECT ma_nv, role FROM employees/i.test(sql)) {
                return [{ ma_nv: 'NV01', role: 'worker' }];
            }
            if (/SELECT is_locked FROM period_locks/i.test(sql)) {
                return [{ is_locked: 0 }];
            }
            if (/INSERT INTO attendance/i.test(sql)) {
                // Simulate ON DUPLICATE KEY UPDATE IF(hasBonus, cleanBonus, COALESCE(bonus_amount, 0))
                if (params[8] === 1) dbRow.bonus_amount = params[9];
                if (params[10] === 1) dbRow.penalty_amount = params[11];
                if (params[12] === 1) dbRow.advance_deduction = params[13];
                if (params[14] === 1) dbRow.adjustment_note = params[15];
                return { affectedRows: 1 };
            }
            return [];
        }, async () => {
            const payrollService = require(payrollServicePath);
            payrollService.getMyPayroll = async () => ({
                ma_nv: 'NV01',
                ho_ten: 'Nguyen Van A',
                bonusAmount: dbRow.bonus_amount,
                penaltyAmount: dbRow.penalty_amount,
                advanceDeduction: dbRow.advance_deduction,
                adjustment_note: dbRow.adjustment_note
            });

            // Reject invalid numeric inputs including Infinity, NaN, negative, null, string
            for (const payload of [
                { ma_nv: 'NV01', month: 5, year: 2026, bonus_amount: Infinity },
                { ma_nv: 'NV01', month: 5, year: 2026, bonus_amount: -Infinity },
                { ma_nv: 'NV01', month: 5, year: 2026, bonus_amount: NaN },
                { ma_nv: 'NV01', month: 5, year: 2026, bonus_amount: 'Infinity' },
                { ma_nv: 'NV01', month: 5, year: 2026, bonus_amount: 'abc' },
                { ma_nv: 'NV01', month: 5, year: 2026, bonus_amount: -50000 },
                { ma_nv: 'NV01', month: 5, year: 2026, bonus_amount: null },
                { ma_nv: 'NV01', month: 5, year: 2026, penalty_amount: null },
                { ma_nv: 'NV01', month: 5, year: 2026, advance_deduction: -1 }
            ]) {
                queries.length = 0;
                await assert.rejects(
                    () => payrollService.adjustSalary({ ...payload, current_user: { username: 'admin', role: 'admin' } }),
                    (err) => err && err.statusCode === 400 && err.code === 'INVALID_AMOUNT',
                    `Expected 400 INVALID_AMOUNT for ${JSON.stringify(payload)}`
                );
                assert.strictEqual(dbRow.bonus_amount, 500000, 'Invalid adjustSalary must NOT overwrite existing bonus_amount');
                assert.strictEqual(queries.some((q) => /INSERT INTO attendance/i.test(q.sql)), false);
            }

            // Verify locked period rejects inside TX without updating attendance
            let lockBlocked = true;
            queries.length = 0;
            txCount = 0;
            await withMockedDb(async (sql, params, meta) => {
                queries.push({ sql: String(sql), params, inTx: meta.inTx });
                if (/SELECT ma_nv, role FROM employees/i.test(sql)) return [{ ma_nv: 'NV01', role: 'worker' }];
                if (/SELECT is_locked FROM period_locks/i.test(sql)) return [{ is_locked: lockBlocked ? 1 : 0 }];
                return { affectedRows: 1 };
            }, async () => {
                const ps = require(payrollServicePath);
                await assert.rejects(
                    () => ps.adjustSalary({ ma_nv: 'NV01', month: 5, year: 2026, bonus_amount: 100000, current_user: { username: 'admin', role: 'admin' } }),
                    (err) => err && err.statusCode === 400 && err.code === 'PERIOD_LOCKED'
                );
                assert.strictEqual(txCount, 1);
                assert.strictEqual(queries.some((q) => /INSERT INTO attendance/i.test(q.sql)), false);
            }, { onTransaction: () => { txCount += 1; } });

            // Omitting bonus_amount preserves existing bonus_amount=500000 while updating penalty_amount="10000000.50" -> 10000001 inside TX
            queries.length = 0;
            txCount = 0;
            await payrollService.adjustSalary({
                ma_nv: 'NV01',
                month: 5,
                year: 2026,
                penalty_amount: '10000000.50',
                current_user: { username: 'admin', role: 'admin' }
            });
            assert.strictEqual(txCount, 1, 'adjustSalary must execute inside withTransaction');
            const lockQ = queries.find((q) => /FROM period_locks/i.test(q.sql));
            assert(lockQ && lockQ.inTx, 'period_locks check must happen inside withTransaction');
            const attQ = queries.find((q) => /INSERT INTO attendance/i.test(q.sql));
            assert(attQ && attQ.inTx, 'attendance update must happen inside withTransaction');
            assert.strictEqual(dbRow.bonus_amount, 500000, 'Omitted bonus_amount must preserve existing DB value');
            assert.strictEqual(dbRow.penalty_amount, 10000001, 'ISO decimal string must parse to 10000001, never 1000000050');
            assert.strictEqual(dbRow.advance_deduction, 200000, 'Omitted advance_deduction must preserve existing DB value');
            assert.strictEqual(dbRow.adjustment_note, 'Existing', 'Omitted adjustment_note must preserve existing DB value');
        }, { onTransaction: () => { txCount += 1; } });
    });

    // 5. payroll_disputes DDL + REQUIRED_TABLES + no destructive boot wipe
    await runCase('P1B-DDL-01', 'payroll_disputes DDL exists in initDatabase, ensureProductionSchemaUpToDate, REQUIRED_TABLES and boot wipe removed', async () => {
        const serverSrc = fs.readFileSync(serverPath, 'utf8');
        const initDbSrc = fs.readFileSync(initDbPath, 'utf8');

        assert.match(serverSrc, /'payroll_disputes'/, 'server.js REQUIRED_TABLES must include payroll_disputes');
        assert.match(initDbSrc, /CREATE TABLE IF NOT EXISTS payroll_disputes/i, 'initDb.js must create payroll_disputes table');
        assert.strictEqual(
            /dispute_reason\s*=\s*NULL/i.test(initDbSrc),
            false,
            'initDb.js must NOT wipe dispute_reason = NULL on boot'
        );
        assert.strictEqual(
            /dispute_note\s*=\s*NULL/i.test(initDbSrc),
            false,
            'initDb.js must NOT wipe dispute_note = NULL on boot'
        );
        assert.strictEqual(
            /dispute_evidence_media\s*=\s*NULL/i.test(initDbSrc),
            false,
            'initDb.js must NOT wipe dispute_evidence_media = NULL on boot'
        );

        const executedSql = [];
        await withMockedDb(async (sql) => {
            executedSql.push(String(sql));
            if (/SELECT DATABASE\(\)/i.test(sql)) return [{ db_name: 'sedinco_hr_test' }];
            if (/INFORMATION_SCHEMA\.TABLES/i.test(sql)) return [{ TABLE_NAME: 'employees' }, { TABLE_NAME: 'revoked_tokens' }];
            if (/INFORMATION_SCHEMA\.COLUMNS/i.test(sql)) return [];
            if (/INFORMATION_SCHEMA\.STATISTICS/i.test(sql)) return [];
            return [];
        }, async () => {
            const { ensureProductionSchemaUpToDate } = require(initDbPath);
            await ensureProductionSchemaUpToDate();
        });
        assert(
            executedSql.some((s) => /CREATE TABLE IF NOT EXISTS payroll_disputes/i.test(s)),
            'ensureProductionSchemaUpToDate must create payroll_disputes when missing'
        );
    });

    // 6. confirmOrDisputeSalary persists durable row in payroll_disputes and never NULLs evidence
    await runCase('P1B-DISP-01', 'confirmOrDisputeSalary inserts into payroll_disputes and never NULLs evidence on attendance', async () => {
        const queries = [];
        await withMockedDb(async (sql, params) => {
            queries.push({ sql: String(sql), params });
            if (/SELECT ma_nv, ho_ten, role FROM employees/i.test(sql)) {
                return [{ ma_nv: 'NV01', ho_ten: 'Nguyen Van A', role: 'worker' }];
            }
            if (/SELECT id, salary_confirm_status, payout_status/i.test(sql)) {
                return [{ id: 10, salary_confirm_status: 'REPORT_SENT', payout_status: 'REPORT_SENT', payment_status: 'UNPAID', dispute_status: null, received_at: null }];
            }
            if (/SELECT payment_status FROM payroll_periods/i.test(sql)) return [];
            return { affectedRows: 1 };
        }, async () => {
            const payrollService = require(payrollServicePath);
            await payrollService.confirmOrDisputeSalary({
                ma_nv: 'NV01',
                month: 5,
                year: 2026,
                status: 'DISPUTED',
                dispute_reason: 'Thieu 1 ngay cong',
                dispute_evidence_media: 'https://res.cloudinary.com/demo/image/upload/v1/evidence.png',
                current_user: { ma_nv: 'NV01', role: 'worker' }
            });
            const pdInsert = queries.find((q) => /INSERT INTO payroll_disputes/i.test(q.sql));
            assert(pdInsert, 'confirmOrDisputeSalary must INSERT a durable row into payroll_disputes');
            assert.strictEqual(pdInsert.params[0], 'NV01');
            assert.strictEqual(pdInsert.params[1], 5);
            assert.strictEqual(pdInsert.params[2], 2026);
            assert.strictEqual(pdInsert.params[3], 'Thieu 1 ngay cong');
            assert.strictEqual(pdInsert.params[5], 'https://res.cloudinary.com/demo/image/upload/v1/evidence.png');

            const attUpsert = queries.find((q) => /INSERT INTO attendance/i.test(q.sql));
            assert(attUpsert, 'Expected attendance upsert');
            assert.strictEqual(
                /dispute_evidence_media\s*=\s*[\s\S]*?ELSE\s+NULL/i.test(attUpsert.sql),
                false,
                'attendance ON DUPLICATE KEY UPDATE must NOT NULL-out dispute_evidence_media'
            );
            assert.strictEqual(
                /dispute_reason\s*=\s*VALUES\(dispute_reason\)/i.test(attUpsert.sql),
                false,
                'attendance ON DUPLICATE KEY UPDATE must NOT unconditionally overwrite dispute_reason with NULL'
            );
        });
    });

    // 7. resolveSalaryDispute preserves evidence, updates payroll_disputes, never downgrades RECEIVED
    await runCase('P1B-DISP-02', 'resolveSalaryDispute preserves evidence, updates payroll_disputes, and never downgrades RECEIVED', async () => {
        const queries = [];
        await withMockedDb(async (sql, params) => {
            queries.push({ sql: String(sql), params });
            if (/SELECT ma_nv, ho_ten, role FROM employees/i.test(sql)) {
                return [{ ma_nv: 'NV01', ho_ten: 'Nguyen Van A', role: 'worker' }];
            }
            if (/SELECT id FROM attendance/i.test(sql)) {
                return [{ id: 77 }];
            }
            return { affectedRows: 1 };
        }, async () => {
            const payrollService = require(payrollServicePath);
            await payrollService.resolveSalaryDispute({
                ma_nv: 'NV01',
                month: 5,
                year: 2026,
                admin_response: 'Da bo sung 1 cong',
                new_status: 'RESOLVED',
                current_user: { username: 'admin', role: 'admin' }
            });
            const attUpsert = queries.find((q) => /INSERT INTO attendance/i.test(q.sql));
            assert(attUpsert, 'Expected attendance upsert in resolveSalaryDispute');
            assert.strictEqual(/dispute_reason\s*=\s*IF/i.test(attUpsert.sql), false, 'resolveSalaryDispute must NOT wipe dispute_reason');
            assert.strictEqual(/dispute_note\s*=\s*IF/i.test(attUpsert.sql), false, 'resolveSalaryDispute must NOT wipe dispute_note');
            assert.strictEqual(/dispute_evidence_media\s*=\s*IF/i.test(attUpsert.sql), false, 'resolveSalaryDispute must NOT wipe dispute_evidence_media');
            assert.match(
                attUpsert.sql,
                /payout_status\s*=\s*CASE[\s\S]*?WHEN\s+payout_status\s*=\s*'RECEIVED'\s+OR\s+received_at\s+IS\s+NOT\s+NULL\s+THEN\s+'RECEIVED'/i,
                'resolveSalaryDispute must NEVER downgrade RECEIVED payout_status'
            );

            const pdUpdate = queries.find((q) => /UPDATE payroll_disputes/i.test(q.sql));
            assert(pdUpdate, 'resolveSalaryDispute must UPDATE payroll_disputes status to RESOLVED');
            assert.match(pdUpdate.sql, /status\s*=\s*'RESOLVED'/i);
            assert.match(pdUpdate.sql, /resolved_by/i);
            assert.match(pdUpdate.sql, /resolved_at/i);
            assert.strictEqual(pdUpdate.params[0], 'Da bo sung 1 cong');
            assert.strictEqual(pdUpdate.params[1], 'admin');

            // Re-resolving with new_status: 'PENDING' on a RECEIVED row must NOT downgrade payout_status or salary_confirm_status
            queries.length = 0;
            const receivedRow = {
                payout_status: 'RECEIVED',
                payment_status: 'PAID',
                received_at: new Date('2026-05-30T09:00:00Z'),
                salary_confirm_status: 'CONFIRMED'
            };
            await payrollService.resolveSalaryDispute({
                ma_nv: 'NV01',
                month: 5,
                year: 2026,
                admin_response: 'Kiem tra lai',
                new_status: 'PENDING',
                current_user: { username: 'admin', role: 'admin' }
            });
            const pendingUpsert = queries.find((q) => /INSERT INTO attendance/i.test(q.sql));
            assert(pendingUpsert, 'Expected attendance upsert for PENDING transition');
            assert.match(
                pendingUpsert.sql,
                /salary_confirm_status\s*=\s*CASE[\s\S]*?VALUES\(salary_confirm_status\)\s*!=\s*'DISPUTED'[\s\S]*?payout_status\s+IN\s+\('PAID',\s*'RECEIVED'\)[\s\S]*?payment_status\s*=\s*'PAID'[\s\S]*?received_at\s+IS\s+NOT\s+NULL[\s\S]*?THEN\s+'CONFIRMED'/i,
                'resolveSalaryDispute must NEVER downgrade salary_confirm_status to PENDING when PAID/RECEIVED'
            );
            // Simulate MySQL CASE evaluation on the already-RECEIVED row
            const nextConfirm = pendingUpsert.params[4] !== 'DISPUTED' &&
                (['PAID', 'RECEIVED'].includes(receivedRow.payout_status) || receivedRow.payment_status === 'PAID' || receivedRow.received_at !== null)
                ? 'CONFIRMED'
                : pendingUpsert.params[4];
            const nextPayout = receivedRow.payout_status === 'RECEIVED' || receivedRow.received_at !== null
                ? 'RECEIVED'
                : pendingUpsert.params[5];
            assert.strictEqual(nextConfirm, 'CONFIRMED');
            assert.strictEqual(nextPayout, 'RECEIVED');
        });
    });

    // 8. autoResolveSalaryDisputes and sendSalaryReport preserve evidence and update payroll_disputes
    await runCase('P1B-DISP-03', 'autoResolveSalaryDisputes & sendSalaryReport preserve dispute evidence and update payroll_disputes', async () => {
        const queries = [];
        await withMockedDb(async (sql, params, meta) => {
            queries.push({ sql: String(sql), params, inTx: meta.inTx });
            if (/SELECT id, ma_nv FROM attendance/i.test(sql)) {
                return [{ id: 12, ma_nv: 'NV01' }];
            }
            if (/SELECT ma_nv, ho_ten, role FROM employees/i.test(sql)) {
                return [{ ma_nv: 'NV01', ho_ten: 'Nguyen Van A', role: 'worker' }];
            }
            return { affectedRows: 1 };
        }, async () => {
            const payrollService = require(payrollServicePath);
            await payrollService.autoResolveSalaryDisputes({
                ma_nv: 'NV01',
                month: 5,
                year: 2026,
                resolved_note: 'Recalculated',
                current_user: { username: 'admin', role: 'admin' }
            });
            const autoAtt = queries.find((q) => /UPDATE attendance/i.test(q.sql));
            assert(autoAtt, 'Expected UPDATE attendance in autoResolveSalaryDisputes');
            assert.strictEqual(/dispute_reason\s*=\s*NULL/i.test(autoAtt.sql), false);
            assert.strictEqual(/dispute_note\s*=\s*NULL/i.test(autoAtt.sql), false);
            assert.strictEqual(/dispute_evidence_media\s*=\s*NULL/i.test(autoAtt.sql), false);
            assert.match(autoAtt.sql, /WHEN\s+payout_status\s*=\s*'RECEIVED'\s+OR\s+received_at\s+IS\s+NOT\s+NULL\s+THEN\s+'RECEIVED'/i);
            assert(queries.some((q) => /UPDATE payroll_disputes/i.test(q.sql)), 'autoResolveSalaryDisputes must update payroll_disputes');

            queries.length = 0;
            payrollService.calculateMonthlyPayroll = async () => [{
                ma_nv: 'NV01',
                ho_ten: 'Nguyen Van A',
                role: 'worker',
                dispute_status: 'OPEN',
                payout_status: 'DISPUTED',
                netSalary: 10000000
            }];
            await payrollService.sendSalaryReport({
                month: 5,
                year: 2026,
                ma_nv: 'NV01',
                current_user: { username: 'admin', role: 'admin' }
            });
            const sendAtt = queries.find((q) => /INSERT INTO attendance/i.test(q.sql));
            assert(sendAtt, 'Expected INSERT INTO attendance in sendSalaryReport');
            assert.strictEqual(/dispute_reason\s*=\s*NULL/i.test(sendAtt.sql), false);
            assert.strictEqual(/dispute_note\s*=\s*NULL/i.test(sendAtt.sql), false);
            assert.strictEqual(/dispute_evidence_media\s*=\s*NULL/i.test(sendAtt.sql), false);
            assert(queries.some((q) => /UPDATE payroll_disputes/i.test(q.sql)), 'sendSalaryReport must update payroll_disputes when resolving open dispute');

            // TOCTOU fix: sendSalaryReport must update OPEN payroll_disputes inside TX even when pre-TX snapshot had hadOpenDispute=false
            queries.length = 0;
            payrollService.calculateMonthlyPayroll = async () => [{
                ma_nv: 'NV01',
                ho_ten: 'Nguyen Van A',
                role: 'worker',
                dispute_status: null,
                payout_status: 'REPORT_SENT',
                netSalary: 10000000
            }];
            await payrollService.sendSalaryReport({
                month: 5,
                year: 2026,
                ma_nv: 'NV01',
                current_user: { username: 'admin', role: 'admin' }
            });
            const uncondPdUpdate = queries.find((q) => /UPDATE payroll_disputes/i.test(q.sql));
            assert(uncondPdUpdate, 'sendSalaryReport must unconditionally UPDATE OPEN payroll_disputes inside TX');
            assert.strictEqual(uncondPdUpdate.inTx, true, 'payroll_disputes update must run inside withTransaction');
            assert.match(uncondPdUpdate.sql, /status\s*=\s*'RESOLVED'/i);
            assert.match(uncondPdUpdate.sql, /status\s*=\s*'OPEN'/i);
        });
    });

    // 9. updateEmployeePaymentStatus selects report_sent_at
    await runCase('P1B-PAY-01', 'updateEmployeePaymentStatus selects report_sent_at so PAID -> UNPAID preserves REPORT_SENT', async () => {
        const queries = [];
        await withMockedDb(async (sql, params) => {
            queries.push({ sql: String(sql), params });
            if (/SELECT ma_nv, ho_ten, role FROM employees/i.test(sql)) {
                return [{ ma_nv: 'NV01', ho_ten: 'Nguyen Van A', role: 'worker' }];
            }
            if (/SELECT id, payment_status/i.test(sql)) {
                assert.match(sql, /\breport_sent_at\b/i, 'Existing-row SELECT must include report_sent_at');
                return [{
                    id: 1,
                    payment_status: 'PAID',
                    payout_status: 'PAID',
                    paid_at: new Date(),
                    paid_by: 'admin',
                    transfer_note: 'CK',
                    salary_confirm_status: 'PENDING',
                    report_sent_at: new Date('2026-05-25T10:00:00Z'),
                    received_at: null
                }];
            }
            if (/SELECT payment_status, payout_status/i.test(sql)) {
                return [{ payment_status: 'UNPAID', payout_status: 'REPORT_SENT', paid_at: null, paid_by: null, transfer_note: null, received_at: null }];
            }
            if (/^\s*SELECT\b/i.test(sql)) {
                return [];
            }
            return { affectedRows: 1 };
        }, async () => {
            const payrollService = require(payrollServicePath);
            const res = await payrollService.updateEmployeePaymentStatus({
                ma_nv: 'NV01',
                month: 5,
                year: 2026,
                status: 'UNPAID',
                current_user: { username: 'admin', role: 'admin' }
            });
            const upd = queries.find((q) => /INSERT INTO attendance/i.test(q.sql));
            assert(upd, 'Expected UPDATE attendance when reverting to UNPAID');
            assert.strictEqual(upd.params[4], 'REPORT_SENT', `Expected fallbackPayout='REPORT_SENT', got '${upd.params[4]}'`);
            assert.strictEqual(upd.params[5], 'REPORT_SENT');
            assert.strictEqual(res.data.payout_status, 'REPORT_SENT');
        });
    });

    // 10. idempotencyMiddleware handles multipart/form-data with Idempotency-Key before Busboy
    await runCase('P1B-IDEM-01', 'idempotencyMiddleware handles Idempotency-Key on multipart/form-data before Busboy parsing', async () => {
        const store = new Map();
        await withMockedDb(async (sql, params) => {
            if (/INSERT INTO idempotency_keys/i.test(sql)) {
                const key = params[0];
                if (store.has(key)) {
                    const err = new Error('dup');
                    err.code = 'ER_DUP_ENTRY';
                    throw err;
                }
                store.set(key, { response_status: 0, response_body: '__IN_FLIGHT__', age_sec: 0 });
                return { affectedRows: 1 };
            }
            if (/SELECT response_status/i.test(sql)) {
                const row = store.get(params[0]);
                return row ? [row] : [];
            }
            if (/UPDATE idempotency_keys/i.test(sql)) {
                const row = store.get(params[2]);
                if (row) {
                    row.response_status = params[0];
                    row.response_body = params[1];
                }
                return { affectedRows: 1 };
            }
            return [];
        }, async () => {
            const { idempotencyMiddleware } = require(idempotencyMiddlewarePath);
            const mw = idempotencyMiddleware();

            // Case A: multipart with mixed-case Idempotency-Key and undefined req.body -> claims & replays
            const req1 = {
                method: 'POST',
                baseUrl: '/api/media',
                path: '/upload',
                headers: {
                    'Content-Type': 'Multipart/Form-Data; boundary=----Test',
                    'Idempotency-Key': 'mp-key-001'
                },
                user: { ma_nv: 'NV01', role: 'worker' },
                body: undefined
            };
            const res1 = createMockRes();
            let next1 = false;
            await mw(req1, res1, () => {
                next1 = true;
                res1.status(201).json({ success: true, asset_id: 'A1' });
            });
            await res1.done;
            assert.strictEqual(next1, true);
            assert.strictEqual(res1.statusCode, 201);
            assert.strictEqual(store.size, 1, 'Explicit Idempotency-Key on multipart must persist key in idempotency_keys');

            // Retry with same key -> replay 201 without calling next()
            const req2 = { ...req1, body: undefined };
            const res2 = createMockRes();
            let next2 = false;
            await mw(req2, res2, () => { next2 = true; });
            assert.strictEqual(next2, false, 'Replayed multipart request must NOT invoke handler again');
            assert.strictEqual(res2.statusCode, 201);
            assert.strictEqual(res2.headers['x-idempotency-replay'], 'true');
            assert.deepStrictEqual(res2.body, { success: true, asset_id: 'A1' });

            // Case B: multipart without explicit key -> skips auto-dedup safely
            const req3 = {
                method: 'POST',
                baseUrl: '/api/media',
                path: '/upload',
                headers: { 'content-type': ' multipart/form-data; boundary=----Other' },
                user: { ma_nv: 'NV01', role: 'worker' },
                body: undefined
            };
            const res3 = createMockRes();
            let next3 = false;
            await mw(req3, res3, () => { next3 = true; });
            assert.strictEqual(next3, true);
            assert.strictEqual(store.size, 1, 'Multipart without explicit key must NOT create auto key');

            // Case C: whitespace-only X-Idempotency-Key must NOT shadow a valid Idempotency-Key
            const req4 = {
                method: 'POST',
                baseUrl: '/api/media',
                path: '/upload',
                headers: {
                    'Content-Type': 'multipart/form-data; boundary=----Test2',
                    'X-Idempotency-Key': '   ',
                    'Idempotency-Key': 'mp-fallback-002'
                },
                user: { ma_nv: 'NV01', role: 'worker' },
                body: undefined
            };
            const res4 = createMockRes();
            let next4 = false;
            await mw(req4, res4, () => {
                next4 = true;
                res4.status(201).json({ success: true, asset_id: 'A2' });
            });
            await res4.done;
            assert.strictEqual(next4, true);
            assert.strictEqual(store.size, 2, 'Whitespace-only X-Idempotency-Key must fall back to Idempotency-Key');
        });
    });

    // 11. mediaLifecycleService.countLiveReferences protects payroll_disputes evidence media
    await runCase('P1B-MEDIA-01', 'mediaLifecycleService.countLiveReferences counts references in payroll_disputes.dispute_evidence_media', async () => {
        const queries = [];
        await withMockedDb(async (sql, params) => {
            queries.push({ sql: String(sql), params });
            if (/FROM\s+payroll_disputes\b/i.test(sql)) {
                return [{ cnt: 1 }];
            }
            return [{ cnt: 0 }];
        }, async () => {
            const { countLiveReferences } = require(mediaLifecycleServicePath);
            const refs = await countLiveReferences({
                asset_uuid: '11111111-2222-3333-4444-555555555555',
                secure_url: 'https://res.cloudinary.com/demo/image/upload/v1/old_dispute.png',
                upload_status: 'orphan_candidate',
                related_entity_type: 'salary_dispute',
                related_entity_id: 'NV01_2026_5'
            });
            assert.strictEqual(refs, 1, `Expected 1 live reference from payroll_disputes, got ${refs}`);
            const pdCheck = queries.find((q) => /FROM\s+payroll_disputes\b/i.test(q.sql));
            assert(pdCheck, 'countLiveReferences must query payroll_disputes');
            assert.match(pdCheck.sql, /dispute_evidence_media/i);
            assert(pdCheck.params.includes('/api/media/11111111-2222-3333-4444-555555555555/access'));
            assert(pdCheck.params.includes('https://res.cloudinary.com/demo/image/upload/v1/old_dispute.png'));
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
