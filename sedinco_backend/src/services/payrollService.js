const db = require('../config/db');
const { query, withTransaction } = db;
const disputeRepository = require('./payroll/disputeRepository');
const {
    formatViCurrencyServer,
    resolveIsOpenDispute,
    resolveEffectivePayoutStatus,
    updateEmployeePaymentStatus
} = require('./payroll/paymentStatusHelper');
const {
    calculateEmployeeSalary,
    parseEmployeeCustomAllowances,
    getMonthDateBounds
} = require('../utils/payrollCalculator');
const { logAuditEvent } = require('../middlewares/authMiddleware');
const { formatVietnamDateTime, getMonthlyStandardWorkdays } = require('../utils/timeHelper');
const { parseStrictVndAmount } = require('../utils/currencyHelper');
const { assertPeriodUnlocked } = require('../utils/periodLockGuard');
const { logWarning } = require('../utils/structuredLogger');

const PAYROLL_COMPANY_SETTINGS_FIELDS = `
    work_start, lunch_start, lunch_end, work_end, grace_period_minutes,
    penalty_per_minute, penalty_fixed_block, late_policy_type, free_late_occurrences,
    late_penalty_per_minute, early_penalty_per_minute, late_penalty_amount,
    max_late_minutes_for_half_day, free_late_exempts_halfday,
    probation_salary_percent, probation_allowance_full,
    ot_rate_weekday, ot_rate_weekend, ot_rate_holiday, custom_ot_hourly_rate,
    ot_calculation_mode, insurance_rate, monthly_paid_leave_limit, negative_salary_policy,
    standard_work_days, saturday_mode, standard_workdays_mode, workday_credit_mode,
    grace_mode, early_grace_minutes, forgot_checkout_policy, holiday_work_pay_mode,
    leave_quota_mode, bhxh_min_unpaid_exempt_days, night_shift_bonus_percent, allow_flexible_makeup
`.replace(/\s+/g, ' ').trim();

const PAYROLL_EMPLOYEE_FIELDS = `
    e.ma_nv, e.ho_ten, e.chuc_danh, e.department, e.role, e.avatar_url, e.status,
    DATE_FORMAT(e.ngay_bat_dau_lam, '%Y-%m-%d') as ngay_bat_dau_lam,
    DATE_FORMAT(e.termination_date, '%Y-%m-%d') as termination_date,
    e.ngay_chinh_thuc, e.luong_cb, e.phu_cap_an_trua, e.phu_cap_xang_xe, e.phu_cap_nha_o,
    e.thuong_htcv, e.phu_cap_trach_nhiem, e.phu_cap_tiep_khach, e.custom_allowances,
    e.has_insurance, e.shift_type, e.custom_start_time, e.custom_end_time,
    e.bank_code, e.bank_name, e.bank_account_number, e.bank_account_name
`.replace(/\s+/g, ' ').trim();

function overlayLivePayoutFields(frozenSlip, emp, periodRow, nameMap, notificationService) {
    return {
        ...frozenSlip,
        is_snapshot_frozen: true,
        salary_confirm_status: emp.salary_confirm_status || frozenSlip.salary_confirm_status || 'PENDING',
        payout_status: resolveEffectivePayoutStatus(emp, periodRow),
        dispute_status: resolveIsOpenDispute(emp) ? 'OPEN' : (emp.dispute_status || null),
        dispute_resolved_at: emp.dispute_resolved_at || null,
        dispute_resolved_note: emp.dispute_resolved_note || null,
        report_sent_at: emp.report_sent_at || null,
        report_sent_at_vn: formatVietnamDateTime(emp.report_sent_at),
        dispute_reason: resolveIsOpenDispute(emp) ? (emp.dispute_reason || emp.dispute_note || null) : null,
        dispute_note: resolveIsOpenDispute(emp) ? (emp.dispute_note || emp.dispute_reason || null) : null,
        dispute_evidence_media: resolveIsOpenDispute(emp) ? (emp.dispute_evidence_media || null) : null,
        admin_response: resolveIsOpenDispute(emp) ? (emp.admin_response || null) : null,
        confirmed_at: emp.confirmed_at || null,
        confirmed_at_vn: formatVietnamDateTime(emp.confirmed_at),
        received_at: emp.received_at || null,
        received_at_vn: formatVietnamDateTime(emp.received_at),
        transfer_note: emp.transfer_note || null,
        payroll_period_status: periodRow?.status || 'LOCKED',
        payment_status: periodRow?.payment_status || 'UNPAID',
        employee_payment_status:
            emp.employee_payment_status === 'PAID' || periodRow?.payment_status === 'PAID'
                ? 'PAID'
                : 'UNPAID',
        employee_paid_at: emp.employee_paid_at || null,
        employee_paid_at_vn: formatVietnamDateTime(emp.employee_paid_at),
        employee_paid_by: emp.employee_paid_by
            ? notificationService.resolveDisplayActorName(emp.employee_paid_by, nameMap, 'Quản trị viên')
            : null,
        employee_paid_by_name: emp.employee_paid_by
            ? notificationService.resolveDisplayActorName(emp.employee_paid_by, nameMap, 'Quản trị viên')
            : null
    };
}

class PayrollService {
    async calculateMonthlyPayroll(month, year, pagination = {}) {
        const m = parseInt(month, 10) || (new Date().getMonth() + 1);
        const y = parseInt(year, 10) || new Date().getFullYear();
        const maxCap = pagination.exportAll ? 5000 : 200;
        const limit = Math.min(maxCap, Math.max(1, parseInt(pagination.limit, 10) || maxCap));
        const page = Math.max(1, parseInt(pagination.page, 10) || 1);
        const offset = (page - 1) * limit;
        const bypassSnapshot = Boolean(pagination.bypassSnapshot);

        const csRows = await query(`SELECT ${PAYROLL_COMPANY_SETTINGS_FIELDS} FROM company_settings LIMIT 1`).catch(() => []);
        const companySettings = (csRows && csRows[0]) ? csRows[0] : {};
        const defaultStandardDays = getMonthlyStandardWorkdays(m, y, companySettings);

        const sql = `
            SELECT ${PAYROLL_EMPLOYEE_FIELDS}, ? as cong_chuan,
                   COALESCE(a.salary_confirm_status, 'PENDING') as salary_confirm_status,
                   COALESCE(a.payout_status, 'DRAFT') as payout_status,
                   a.report_sent_at, a.dispute_note, a.transfer_note, a.received_at,
                   a.dispute_reason, a.dispute_evidence_media, a.admin_response, a.confirmed_at,
                   a.dispute_status, a.dispute_resolved_at, a.dispute_resolved_note,
                   COALESCE(a.bonus_amount, 0) as bonus_amount,
                   COALESCE(a.penalty_amount, 0) as penalty_amount,
                   COALESCE(a.advance_deduction, 0) as advance_deduction,
                   a.adjustment_note,
                   COALESCE(a.payment_status, 'UNPAID') as employee_payment_status,
                   a.paid_at as employee_paid_at,
                   a.paid_by as employee_paid_by
            FROM employees e 
            LEFT JOIN attendance a ON e.ma_nv = a.ma_nv AND a.thang = ? AND a.nam = ?
            WHERE (e.role IS NULL OR e.role != 'admin')
              AND e.deleted_at IS NULL
            ORDER BY e.ma_nv ASC
            LIMIT ? OFFSET ?
        `;
        const notificationService = require('./notificationService');
        const [emps, nameMap] = await Promise.all([
            query(sql, [defaultStandardDays, m, y, limit, offset]),
            notificationService.getPersonnelDisplayMap(query)
        ]);
        if (!emps || emps.length === 0) return [];

        const [periodRows, lockRows, snapshotRows] = await Promise.all([
            query('SELECT status, payment_status FROM payroll_periods WHERE month = ? AND year = ? LIMIT 1', [m, y]).catch(() => []),
            query('SELECT is_locked FROM period_locks WHERE month = ? AND year = ? LIMIT 1', [m, y]).catch(() => []),
            bypassSnapshot
                ? Promise.resolve([])
                : query('SELECT ma_nv, payload_json FROM payroll_items WHERE nam = ? AND thang = ? AND is_locked = 1', [y, m]).catch(() => [])
        ]);
        const periodRow = (periodRows && periodRows[0]) ? periodRows[0] : null;
        const isLockedPeriod = Boolean(lockRows && lockRows[0] && lockRows[0].is_locked);
        const snapshotByEmp = new Map();
        if (isLockedPeriod && !bypassSnapshot) {
            for (const sr of snapshotRows || []) {
                try {
                    const parsed = JSON.parse(sr.payload_json);
                    if (parsed && typeof parsed === 'object') snapshotByEmp.set(sr.ma_nv, parsed);
                } catch (err) {
                    logWarning('PAYROLL_SNAPSHOT_PARSE', 'Corrupt payroll_items payload_json skipped', err, { ma_nv: sr.ma_nv, month: m, year: y });
                }
            }
        }

        const holidays = await query("SELECT id, holiday_name, DATE_FORMAT(start_date, '%Y-%m-%d') as start_date, DATE_FORMAT(end_date, '%Y-%m-%d') as end_date, COALESCE(salary_multiplier, 3.00) as salary_multiplier, COALESCE(is_compensatory, 0) as is_compensatory FROM public_holidays ORDER BY start_date ASC");
        const safeHolidays = holidays || [];

        const { startDateStr, endDateStr, monthEndInclusive } = getMonthDateBounds(m, y);
        const maNvs = emps.map((e) => e.ma_nv);
        const placeholders = maNvs.map(() => '?').join(',');

        const [logs, otRegs, approvedReqs, compHistRows, leaveBalRows, adjRows] = await Promise.all([
            query(
                `SELECT employee_id, DATE_FORMAT(record_date, "%Y-%m-%d") as record_date_iso, record_date,
                        status, ot_hours, check_in_time, check_out_time, late_minutes, early_leave_minutes, work_hours,
                        COALESCE(morning_worked_minutes, 0) as morning_worked_minutes,
                        COALESCE(afternoon_worked_minutes, 0) as afternoon_worked_minutes,
                        COALESCE(shift_type, 'FULL_DAY') as shift_type, linked_request_ids,
                        work_credit, duration_status, location_name, work_location_type,
                        proxy_by, proxy_note,
                        DAYOFWEEK(record_date) as dow
                 FROM attendance_logs
                 WHERE employee_id IN (${placeholders}) AND record_date >= ? AND record_date < ?
                 ORDER BY record_date ASC`,
                [...maNvs, startDateStr, endDateStr]
            ),
            query(
                `SELECT employee_id, work_date, expected_hours, status FROM ot_registrations WHERE employee_id IN (${placeholders}) AND work_date >= ? AND work_date < ? AND status = ?`,
                [...maNvs, startDateStr, endDateStr, 'approved']
            ),
            query(
                `SELECT id, employee_id, request_type, reason, status,
                        correction_mode, check_in_time, check_out_time,
                        shift_scope, estimated_units, estimated_hours, approved_by,
                        DATE_FORMAT(request_date, '%Y-%m-%d') as request_date_iso,
                        DATE_FORMAT(start_datetime, '%Y-%m-%d %H:%i:%s') as start_datetime_str,
                        DATE_FORMAT(end_datetime, '%Y-%m-%d %H:%i:%s') as end_datetime_str
                 FROM requests
                 WHERE employee_id IN (${placeholders})
                   AND status = 'approved'
                   AND (
                       (start_datetime IS NOT NULL AND end_datetime IS NOT NULL AND start_datetime <= ? AND end_datetime >= ?)
                       OR (request_date >= ? AND request_date <= ?)
                   )
                 ORDER BY request_date ASC, id ASC`,
                [...maNvs, `${monthEndInclusive} 23:59:59`, `${startDateStr} 00:00:00`, startDateStr, monthEndInclusive]
            ).catch(() => []),
            query(
                `SELECT ma_nv, DATE_FORMAT(effective_from, '%Y-%m-%d') as effective_from,
                        DATE_FORMAT(effective_to, '%Y-%m-%d') as effective_to,
                        luong_cb, allowances_json, has_insurance
                 FROM compensation_history
                 WHERE ma_nv IN (${placeholders})
                 ORDER BY effective_from ASC, id ASC`,
                maNvs
            ).catch(() => []),
            query(
                `SELECT ma_nv, entitled_days, carry_over_days, used_days
                 FROM employee_leave_balances
                 WHERE ma_nv IN (${placeholders}) AND year = ?`,
                [...maNvs, y]
            ).catch(() => []),
            query(
                `SELECT ma_nv, amount, adjustment_type, reason
                 FROM payroll_adjustments
                 WHERE ma_nv IN (${placeholders}) AND target_year = ? AND target_month = ? AND status = 'PENDING'`,
                [...maNvs, y, m]
            ).catch(() => [])
        ]);
        const safeLogs = logs || [];
        const safeOtRegs = otRegs || [];
        const safeApprovedReqs = approvedReqs || [];
        const compByEmp = new Map();
        for (const ch of compHistRows || []) {
            if (!compByEmp.has(ch.ma_nv)) compByEmp.set(ch.ma_nv, []);
            compByEmp.get(ch.ma_nv).push(ch);
        }
        const leaveBalByEmp = new Map((leaveBalRows || []).map((b) => [b.ma_nv, b]));
        const adjByEmp = new Map();
        for (const a of adjRows || []) {
            if (!adjByEmp.has(a.ma_nv)) adjByEmp.set(a.ma_nv, []);
            adjByEmp.get(a.ma_nv).push(a);
        }

        const activeOrWorkedEmps = emps.filter((emp) => {
            if (snapshotByEmp.has(emp.ma_nv)) return true;
            const hasLogs = safeLogs.some((l) => l.employee_id === emp.ma_nv);
            if (hasLogs) return true;
            if (String(emp.status || 'active').toLowerCase() === 'inactive') {
                return Boolean(emp.termination_date && emp.termination_date >= startDateStr);
            }
            return true;
        });

        return activeOrWorkedEmps.map(emp => {
            if (snapshotByEmp.has(emp.ma_nv)) {
                return overlayLivePayoutFields(snapshotByEmp.get(emp.ma_nv), emp, periodRow, nameMap, notificationService);
            }

            const empLogs = safeLogs.filter(l => l.employee_id === emp.ma_nv);
            const allowances = {
                an_trua: emp.phu_cap_an_trua,
                xang_xe: emp.phu_cap_xang_xe,
                nha_o: emp.phu_cap_nha_o,
                thuong_htcv: emp.thuong_htcv,
                trach_nhiem: emp.phu_cap_trach_nhiem,
                tiep_khach: emp.phu_cap_tiep_khach
            };
            const bal = leaveBalByEmp.get(emp.ma_nv);
            const annualRemaining = bal
                ? Math.max(0, (Number(bal.entitled_days) || 12) + (Number(bal.carry_over_days) || 0))
                : 12;

            const calc = calculateEmployeeSalary({
                luong_cb: emp.luong_cb,
                cong_chuan: defaultStandardDays,
                month: m,
                year: y,
                ngay_bat_dau_lam: emp.ngay_bat_dau_lam,
                termination_date: emp.termination_date,
                ngay_chinh_thuc: emp.ngay_chinh_thuc,
                status: emp.status,
                chuc_danh: emp.chuc_danh,
                shift_type: emp.shift_type,
                custom_start_time: emp.custom_start_time,
                custom_end_time: emp.custom_end_time,
                logs: empLogs,
                holidays: safeHolidays,
                allowances: allowances,
                custom_allowances: parseEmployeeCustomAllowances(emp),
                has_insurance: emp.has_insurance,
                otRegistrations: safeOtRegs.filter(r => r.employee_id === emp.ma_nv),
                approvedRequests: safeApprovedReqs.filter(r => r.employee_id === emp.ma_nv),
                annualLeaveRemaining: annualRemaining,
                compensationHistory: compByEmp.get(emp.ma_nv) || [],
                carryOverAdjustments: adjByEmp.get(emp.ma_nv) || [],
                companySettings,
                bonusAmount: Number(emp.bonus_amount) || 0,
                penaltyAmount: Number(emp.penalty_amount) || 0,
                advanceDeduction: Number(emp.advance_deduction) || 0
            });

            const bonusAmount = Number(emp.bonus_amount) || 0;
            const penaltyAmount = Number(emp.penalty_amount) || 0;
            const advanceDeduction = Number(emp.advance_deduction) || 0;
            const hasManualNet = calc.bonusAmount !== undefined;
            const allowNegative = calc.negativeSalaryPolicy === 'SHOW_NEGATIVE';
            const fallbackRawNet = Math.round((calc.netSalary || 0) + bonusAmount - penaltyAmount - advanceDeduction);
            const finalNetSalary = hasManualNet
                ? calc.netSalary
                : (allowNegative ? fallbackRawNet : Math.max(0, fallbackRawNet));

            return {
                id_nhan_vien: emp.ma_nv,
                ma_nv: emp.ma_nv,
                ho_ten: emp.ho_ten,
                chuc_danh: emp.chuc_danh,
                department: emp.department || 'Khối Công trình',
                role: emp.role,
                avatar_url: emp.avatar_url || null,
                thang: m,
                nam: y,
                baseSalary: calc.baseSalary,
                standardWorkDays: calc.standardWorkDays,
                unitDailyWage: calc.unitDailyWage,
                probationPercent: calc.probationPercent,
                insuranceRatePercent: calc.insuranceRatePercent,
                otRateWeekday: calc.otRateWeekday,
                otRateWeekend: calc.otRateWeekend,
                congThuViec: calc.congThuViec,
                congChinhThuc: calc.congChinhThuc,
                workedDays: calc.workedDays,
                paidLeaveDays: calc.paidLeaveDays,
                holidayDays: calc.holidayDays,
                totalOtHours: calc.totalOtHours,
                totalWorkDays: calc.totalWorkDays,
                actualWorkDays: calc.actualWorkDays,
                daily_logs: calc.daily_breakdown || empLogs,
                daily_details: calc.daily_breakdown || empLogs,
                totalLateMinutes: calc.totalLateMinutes,
                totalEarlyMinutes: calc.totalEarlyMinutes || 0,
                lateOccurrences: calc.lateOccurrences || 0,
                billableLateOccurrences: calc.billableLateOccurrences || 0,
                latePolicyType: calc.latePolicyType || 'PER_MINUTE',
                latePenaltyAmount: calc.latePenaltyAmount || 0,
                earlyPenaltyPerMinute: calc.earlyPenaltyPerMinute || 0,
                earlyPenaltyAmount: calc.earlyPenaltyAmount || 0,
                salaryByWork: calc.salaryByWork,
                totalAllowance: calc.totalAllowance,
                total_allowance: calc.total_allowance ?? calc.totalAllowance ?? 0,
                allowances: calc.allowances || [],
                allowances_breakdown: calc.allowances_breakdown,
                holidayWorkAmount: calc.holidayWorkAmount || 0,
                holidayWorkDays: calc.holidayWorkDays || 0,
                holidayWorkBreakdown: calc.holidayWorkBreakdown || [],
                nightBonusAmount: calc.nightBonusAmount || 0,
                statutoryLeaveDays: calc.statutoryLeaveDays || 0,
                sickLeaveDays: calc.sickLeaveDays || 0,
                adjustmentLedgerAmount: calc.adjustmentLedgerAmount || 0,
                bhxhExemptBy14DayRule: Boolean(calc.bhxhExemptBy14DayRule),
                is_snapshot_frozen: false,
                otAmount: calc.otAmount,
                bonusAmount,
                penaltyAmount,
                advanceDeduction,
                adjustment_note: emp.adjustment_note || null,
                totalInsurance: calc.totalInsurance,
                grossSalary: calc.grossSalary,
                rawNetSalary: calc.rawNetSalary !== undefined ? calc.rawNetSalary : finalNetSalary,
                netSalary: finalNetSalary,
                carryOverDebt: calc.carryOverDebt || 0,
                carry_over_debt: calc.carry_over_debt || 0,
                probationAllowanceFull: calc.probationAllowanceFull,
                otCalculationMode: calc.otCalculationMode,
                freeLateExemptsHalfday: calc.freeLateExemptsHalfday,
                negativeSalaryPolicy: calc.negativeSalaryPolicy,
                salary_confirm_status: emp.salary_confirm_status || 'PENDING',
                payout_status: resolveEffectivePayoutStatus(emp, periodRow),
                dispute_status: resolveIsOpenDispute(emp) ? 'OPEN' : (emp.dispute_status || null),
                dispute_resolved_at: emp.dispute_resolved_at || null,
                dispute_resolved_note: emp.dispute_resolved_note || null,
                report_sent_at: emp.report_sent_at || null,
                report_sent_at_vn: formatVietnamDateTime(emp.report_sent_at),
                dispute_reason: resolveIsOpenDispute(emp) ? (emp.dispute_reason || emp.dispute_note || null) : null,
                dispute_note: resolveIsOpenDispute(emp) ? (emp.dispute_note || emp.dispute_reason || null) : null,
                dispute_evidence_media: resolveIsOpenDispute(emp) ? (emp.dispute_evidence_media || null) : null,
                admin_response: resolveIsOpenDispute(emp) ? (emp.admin_response || null) : null,
                confirmed_at: emp.confirmed_at || null,
                confirmed_at_vn: formatVietnamDateTime(emp.confirmed_at),
                received_at: emp.received_at || null,
                received_at_vn: formatVietnamDateTime(emp.received_at),
                transfer_note: emp.transfer_note || null,
                bank_code: emp.bank_code || null,
                bank_name: emp.bank_name || null,
                bank_account_number: emp.bank_account_number || null,
                bank_account_name: emp.bank_account_name || null,
                payroll_period_status: periodRow?.status || 'DRAFT',
                payment_status: periodRow?.payment_status || 'UNPAID',
                employee_payment_status:
                    emp.employee_payment_status === 'PAID' || periodRow?.payment_status === 'PAID'
                        ? 'PAID'
                        : 'UNPAID',
                employee_paid_at: emp.employee_paid_at || null,
                employee_paid_at_vn: formatVietnamDateTime(emp.employee_paid_at),
                employee_paid_by: emp.employee_paid_by
                    ? notificationService.resolveDisplayActorName(emp.employee_paid_by, nameMap, 'Quản trị viên')
                    : null,
                employee_paid_by_name: emp.employee_paid_by
                    ? notificationService.resolveDisplayActorName(emp.employee_paid_by, nameMap, 'Quản trị viên')
                    : null,
                warning: calc.warning || null
            };
        });
    }

    async getMyPayroll(ma_nv, month, year) {
        const m = parseInt(month, 10) || (new Date().getMonth() + 1);
        const y = parseInt(year, 10) || new Date().getFullYear();

        const csRows = await query(`SELECT ${PAYROLL_COMPANY_SETTINGS_FIELDS} FROM company_settings LIMIT 1`).catch(() => []);
        const companySettings = (csRows && csRows[0]) ? csRows[0] : {};
        const defaultStandardDays = getMonthlyStandardWorkdays(m, y, companySettings);

        const sql = `
            SELECT ${PAYROLL_EMPLOYEE_FIELDS}, ? as cong_chuan,
                   COALESCE(a.salary_confirm_status, 'PENDING') as salary_confirm_status,
                   COALESCE(a.payout_status, 'DRAFT') as payout_status,
                   a.report_sent_at, a.dispute_note, a.transfer_note, a.received_at,
                   a.dispute_reason, a.dispute_evidence_media, a.admin_response, a.confirmed_at,
                   a.dispute_status, a.dispute_resolved_at, a.dispute_resolved_note,
                   COALESCE(a.bonus_amount, 0) as bonus_amount,
                   COALESCE(a.penalty_amount, 0) as penalty_amount,
                   COALESCE(a.advance_deduction, 0) as advance_deduction,
                   a.adjustment_note,
                   COALESCE(a.payment_status, 'UNPAID') as employee_payment_status,
                   a.paid_at as employee_paid_at,
                   a.paid_by as employee_paid_by
            FROM employees e 
            LEFT JOIN attendance a ON e.ma_nv = a.ma_nv AND a.thang = ? AND a.nam = ?
            WHERE e.ma_nv = ?
            LIMIT 1
        `;
        const emps = await query(sql, [defaultStandardDays, m, y, ma_nv]);
        if (!emps || emps.length === 0) return null;

        const emp = emps[0];
        if (emp.role === 'admin') return null;
        const holidays = await query("SELECT id, holiday_name, DATE_FORMAT(start_date, '%Y-%m-%d') as start_date, DATE_FORMAT(end_date, '%Y-%m-%d') as end_date, COALESCE(salary_multiplier, 3.00) as salary_multiplier, COALESCE(is_compensatory, 0) as is_compensatory FROM public_holidays ORDER BY start_date ASC");
        const safeHolidays = holidays || [];

        const { startDateStr, endDateStr, monthEndInclusive } = getMonthDateBounds(m, y);

        const notificationService = require('./notificationService');
        const [logs, otRegs, approvedReqs, lockRows, periodRows, nameMap, snapRows, compHistRows, leaveBalRows, adjRows] = await Promise.all([
            query(
                `SELECT employee_id, DATE_FORMAT(record_date, "%Y-%m-%d") as record_date_iso, record_date,
                        status, ot_hours, check_in_time, check_out_time, late_minutes, early_leave_minutes, work_hours,
                        COALESCE(morning_worked_minutes, 0) as morning_worked_minutes,
                        COALESCE(afternoon_worked_minutes, 0) as afternoon_worked_minutes,
                        COALESCE(shift_type, 'FULL_DAY') as shift_type, linked_request_ids,
                        work_credit, duration_status, location_name, work_location_type,
                        proxy_by, proxy_note,
                        DAYOFWEEK(record_date) as dow
                 FROM attendance_logs
                 WHERE employee_id = ? AND record_date >= ? AND record_date < ?
                 ORDER BY record_date ASC`,
                [ma_nv, startDateStr, endDateStr]
            ),
            query(
                'SELECT employee_id, work_date, expected_hours, status FROM ot_registrations WHERE employee_id = ? AND work_date >= ? AND work_date < ? AND status = ?',
                [ma_nv, startDateStr, endDateStr, 'approved']
            ),
            query(
                `SELECT id, employee_id, request_type, reason, status,
                        correction_mode, check_in_time, check_out_time,
                        shift_scope, estimated_units, estimated_hours, approved_by,
                        DATE_FORMAT(request_date, '%Y-%m-%d') as request_date_iso,
                        DATE_FORMAT(start_datetime, '%Y-%m-%d %H:%i:%s') as start_datetime_str,
                        DATE_FORMAT(end_datetime, '%Y-%m-%d %H:%i:%s') as end_datetime_str
                 FROM requests
                 WHERE employee_id = ?
                   AND status = 'approved'
                   AND (
                       (start_datetime IS NOT NULL AND end_datetime IS NOT NULL AND start_datetime <= ? AND end_datetime >= ?)
                       OR (request_date >= ? AND request_date <= ?)
                   )
                 ORDER BY request_date ASC, id ASC`,
                [ma_nv, `${monthEndInclusive} 23:59:59`, `${startDateStr} 00:00:00`, startDateStr, monthEndInclusive]
            ).catch(() => []),
            query('SELECT is_locked, locked_by, locked_at FROM period_locks WHERE month = ? AND year = ? LIMIT 1', [m, y]).catch(() => []),
            query('SELECT status, payment_status FROM payroll_periods WHERE month = ? AND year = ? LIMIT 1', [m, y]).catch(() => []),
            notificationService.getPersonnelDisplayMap(query),
            query('SELECT payload_json FROM payroll_items WHERE ma_nv = ? AND nam = ? AND thang = ? AND is_locked = 1 LIMIT 1', [ma_nv, y, m]).catch(() => []),
            query(
                `SELECT ma_nv, DATE_FORMAT(effective_from, '%Y-%m-%d') as effective_from,
                        DATE_FORMAT(effective_to, '%Y-%m-%d') as effective_to,
                        luong_cb, allowances_json, has_insurance
                 FROM compensation_history WHERE ma_nv = ? ORDER BY effective_from ASC, id ASC`,
                [ma_nv]
            ).catch(() => []),
            query('SELECT entitled_days, carry_over_days, used_days FROM employee_leave_balances WHERE ma_nv = ? AND year = ? LIMIT 1', [ma_nv, y]).catch(() => []),
            query(
                `SELECT amount, adjustment_type, reason FROM payroll_adjustments
                 WHERE ma_nv = ? AND target_year = ? AND target_month = ? AND status = 'PENDING'`,
                [ma_nv, y, m]
            ).catch(() => [])
        ]);
        const safeLogs = logs || [];
        const safeOtRegs = otRegs || [];
        const safeApprovedReqs = approvedReqs || [];
        const lockRow = (lockRows && lockRows[0]) ? lockRows[0] : null;
        const periodRow = (periodRows && periodRows[0]) ? periodRows[0] : null;

        // V78 MISA AMIS: Nếu kỳ đã KHÓA SỔ và có snapshot bất biến trong payroll_items -> trả về bản chụp đóng băng
        if (lockRow && lockRow.is_locked && snapRows && snapRows[0]?.payload_json) {
            try {
                const frozen = JSON.parse(snapRows[0].payload_json);
                if (frozen && typeof frozen === 'object') {
                    return {
                        ...overlayLivePayoutFields(frozen, emp, periodRow, nameMap, notificationService),
                        period_locked: true
                    };
                }
            } catch (err) {
                logWarning('PAYROLL_MY_SNAPSHOT_PARSE', 'Corrupt single payroll_items payload_json skipped', err, { ma_nv, month: m, year: y });
            }
        }

        const allowances = {
            an_trua: emp.phu_cap_an_trua,
            xang_xe: emp.phu_cap_xang_xe,
            nha_o: emp.phu_cap_nha_o,
            thuong_htcv: emp.thuong_htcv,
            trach_nhiem: emp.phu_cap_trach_nhiem,
            tiep_khach: emp.phu_cap_tiep_khach
        };
        const bal = leaveBalRows?.[0] || null;
        const annualRemaining = bal
            ? Math.max(0, (Number(bal.entitled_days) || 12) + (Number(bal.carry_over_days) || 0))
            : 12;

        const calc = calculateEmployeeSalary({
            luong_cb: emp.luong_cb,
            cong_chuan: defaultStandardDays,
            month: m,
            year: y,
            ngay_bat_dau_lam: emp.ngay_bat_dau_lam,
            termination_date: emp.termination_date,
            ngay_chinh_thuc: emp.ngay_chinh_thuc,
            status: emp.status,
            chuc_danh: emp.chuc_danh,
            shift_type: emp.shift_type,
            custom_start_time: emp.custom_start_time,
            custom_end_time: emp.custom_end_time,
            logs: safeLogs,
            holidays: safeHolidays,
            allowances: allowances,
            custom_allowances: parseEmployeeCustomAllowances(emp),
            has_insurance: emp.has_insurance,
            otRegistrations: safeOtRegs,
            approvedRequests: safeApprovedReqs,
            annualLeaveRemaining: annualRemaining,
            compensationHistory: compHistRows || [],
            carryOverAdjustments: adjRows || [],
            companySettings,
            bonusAmount: Number(emp.bonus_amount) || 0,
            penaltyAmount: Number(emp.penalty_amount) || 0,
            advanceDeduction: Number(emp.advance_deduction) || 0
        });

        const bonusAmount = Number(emp.bonus_amount) || 0;
        const penaltyAmount = Number(emp.penalty_amount) || 0;
        const advanceDeduction = Number(emp.advance_deduction) || 0;
        const hasManualNet = calc.bonusAmount !== undefined;
        const allowNegative = calc.negativeSalaryPolicy === 'SHOW_NEGATIVE';
        const fallbackRawNet = Math.round((calc.netSalary || 0) + bonusAmount - penaltyAmount - advanceDeduction);
        const finalNetSalary = hasManualNet
            ? calc.netSalary
            : (allowNegative ? fallbackRawNet : Math.max(0, fallbackRawNet));

        return {
            id_nhan_vien: emp.ma_nv,
            ma_nv: emp.ma_nv,
            ho_ten: emp.ho_ten,
            chuc_danh: emp.chuc_danh,
            department: emp.department || 'Khối Công trình',
            avatar_url: emp.avatar_url || null,
            thang: m,
            nam: y,
            baseSalary: calc.baseSalary,
            standardWorkDays: calc.standardWorkDays,
            unitDailyWage: calc.unitDailyWage,
            probationPercent: calc.probationPercent,
            insuranceRatePercent: calc.insuranceRatePercent,
            congThuViec: calc.congThuViec,
            congChinhThuc: calc.congChinhThuc,
            workedDays: calc.workedDays,
            paidLeaveDays: calc.paidLeaveDays,
            holidayDays: calc.holidayDays,
            totalOtHours: calc.totalOtHours,
            totalWorkDays: calc.totalWorkDays,
            actualWorkDays: calc.actualWorkDays,
            totalLateMinutes: calc.totalLateMinutes,
            totalEarlyMinutes: calc.totalEarlyMinutes || 0,
            lateOccurrences: calc.lateOccurrences || 0,
            billableLateOccurrences: calc.billableLateOccurrences || 0,
            latePolicyType: calc.latePolicyType || 'PER_MINUTE',
            latePenaltyAmount: calc.latePenaltyAmount || 0,
            earlyPenaltyPerMinute: calc.earlyPenaltyPerMinute || 0,
            earlyPenaltyAmount: calc.earlyPenaltyAmount || 0,
            salaryByWork: calc.salaryByWork,
            totalAllowance: calc.totalAllowance,
            total_allowance: calc.total_allowance ?? calc.totalAllowance ?? 0,
            allowances: calc.allowances || [],
            allowances_breakdown: calc.allowances_breakdown,
            holidayWorkAmount: calc.holidayWorkAmount || 0,
            holidayWorkDays: calc.holidayWorkDays || 0,
            holidayWorkBreakdown: calc.holidayWorkBreakdown || [],
            nightBonusAmount: calc.nightBonusAmount || 0,
            statutoryLeaveDays: calc.statutoryLeaveDays || 0,
            sickLeaveDays: calc.sickLeaveDays || 0,
            adjustmentLedgerAmount: calc.adjustmentLedgerAmount || 0,
            bhxhExemptBy14DayRule: Boolean(calc.bhxhExemptBy14DayRule),
            is_snapshot_frozen: false,
            period_locked: Boolean(lockRow && lockRow.is_locked),
            payroll_period_status: periodRow?.status || 'DRAFT',
            payment_status: periodRow?.payment_status || 'UNPAID',
            otAmount: calc.otAmount,
            bonusAmount,
            penaltyAmount,
            advanceDeduction,
            adjustment_note: emp.adjustment_note || null,
            totalInsurance: calc.totalInsurance,
            grossSalary: calc.grossSalary,
            rawNetSalary: calc.rawNetSalary !== undefined ? calc.rawNetSalary : finalNetSalary,
            netSalary: finalNetSalary,
            carryOverDebt: calc.carryOverDebt || 0,
            carry_over_debt: calc.carry_over_debt || 0,
            probationAllowanceFull: calc.probationAllowanceFull,
            otCalculationMode: calc.otCalculationMode,
            freeLateExemptsHalfday: calc.freeLateExemptsHalfday,
            negativeSalaryPolicy: calc.negativeSalaryPolicy,
            salary_confirm_status: emp.salary_confirm_status || 'PENDING',
            payout_status: resolveEffectivePayoutStatus(emp, periodRow),
            dispute_status: resolveIsOpenDispute(emp) ? 'OPEN' : (emp.dispute_status || null),
            dispute_resolved_at: emp.dispute_resolved_at || null,
            dispute_resolved_note: emp.dispute_resolved_note || null,
            report_sent_at: emp.report_sent_at || null,
            report_sent_at_vn: formatVietnamDateTime(emp.report_sent_at),
            dispute_reason: resolveIsOpenDispute(emp) ? (emp.dispute_reason || emp.dispute_note || null) : null,
            dispute_note: resolveIsOpenDispute(emp) ? (emp.dispute_note || emp.dispute_reason || null) : null,
            dispute_evidence_media: resolveIsOpenDispute(emp) ? (emp.dispute_evidence_media || null) : null,
            admin_response: resolveIsOpenDispute(emp) ? (emp.admin_response || null) : null,
            confirmed_at: emp.confirmed_at || null,
            confirmed_at_vn: formatVietnamDateTime(emp.confirmed_at),
            received_at: emp.received_at || null,
            received_at_vn: formatVietnamDateTime(emp.received_at),
            transfer_note: emp.transfer_note || null,
            bank_code: emp.bank_code || null,
            bank_name: emp.bank_name || null,
            bank_account_number: emp.bank_account_number || null,
            bank_account_name: emp.bank_account_name || null,
            employee_payment_status:
                emp.employee_payment_status === 'PAID' || periodRow?.payment_status === 'PAID'
                    ? 'PAID'
                    : 'UNPAID',
            employee_paid_at: emp.employee_paid_at || null,
            employee_paid_at_vn: formatVietnamDateTime(emp.employee_paid_at),
            employee_paid_by: emp.employee_paid_by
                ? notificationService.resolveDisplayActorName(emp.employee_paid_by, nameMap, 'Quản trị viên')
                : null,
            employee_paid_by_name: emp.employee_paid_by
                ? notificationService.resolveDisplayActorName(emp.employee_paid_by, nameMap, 'Quản trị viên')
                : null,
            warning: calc.warning || null,
            daily_logs: (calc.daily_breakdown || safeLogs).map((d) => ({
                ...d,
                proxy_by: d.proxy_by ? notificationService.resolveDisplayActorName(d.proxy_by, nameMap, 'Quản trị viên') : null,
                proxy_by_name: d.proxy_by ? notificationService.resolveDisplayActorName(d.proxy_by, nameMap, 'Quản trị viên') : null,
                linked_requests: Array.isArray(d.linked_requests)
                    ? d.linked_requests.map((lr) => {
                          const appName = lr.approved_by
                              ? notificationService.resolveDisplayActorName(lr.approved_by, nameMap, 'Quản trị viên')
                              : null;
                          return { ...lr, approved_by: appName, approved_by_name: appName, approver_name: appName };
                      })
                    : []
            })),
            daily_details: (calc.daily_breakdown || safeLogs).map((d) => ({
                ...d,
                proxy_by: d.proxy_by ? notificationService.resolveDisplayActorName(d.proxy_by, nameMap, 'Quản trị viên') : null,
                proxy_by_name: d.proxy_by ? notificationService.resolveDisplayActorName(d.proxy_by, nameMap, 'Quản trị viên') : null,
                linked_requests: Array.isArray(d.linked_requests)
                    ? d.linked_requests.map((lr) => {
                          const appName = lr.approved_by
                              ? notificationService.resolveDisplayActorName(lr.approved_by, nameMap, 'Quản trị viên')
                              : null;
                          return { ...lr, approved_by: appName, approved_by_name: appName, approver_name: appName };
                      })
                    : []
            }))
        };
    }

    async getEmployeePayrollDetail(ma_nv, month, year) {
        const cleanMaNv = String(ma_nv || '').trim();
        if (!cleanMaNv) {
            const err = new Error('Thiếu mã nhân viên cần tra cứu phiếu lương!');
            err.statusCode = 400;
            throw err;
        }
        const empRows = await query('SELECT ma_nv, role FROM employees WHERE ma_nv = ? LIMIT 1', [cleanMaNv]);
        if (!empRows || empRows.length === 0) {
            const err = new Error(`Không tìm thấy nhân viên ${cleanMaNv}!`);
            err.statusCode = 404;
            throw err;
        }
        if (empRows[0].role === 'admin') {
            const err = new Error('Tài khoản Quản trị viên không tham gia bảng lương cá nhân!');
            err.statusCode = 400;
            throw err;
        }
        return this.getMyPayroll(cleanMaNv, month, year);
    }

    confirmOrDisputeSalary(params) {
        return disputeRepository.confirmOrDisputeSalary(params, { db, logAuditEvent });
    }

    autoResolveSalaryDisputes(params = {}) {
        return disputeRepository.autoResolveSalaryDisputes(params, { db, logAuditEvent });
    }

    resolveSalaryDispute(params) {
        return disputeRepository.resolveSalaryDispute(params, { db, logAuditEvent });
    }

    async adjustSalary({ ma_nv, month, year, bonus_amount, penalty_amount, advance_deduction, adjustment_note, current_user = null }) {
        if (!ma_nv) {
            const err = new Error('Thiếu mã nhân viên cần điều chỉnh lương!');
            err.statusCode = 400;
            throw err;
        }
        const m = parseInt(month, 10) || (new Date().getMonth() + 1);
        const y = parseInt(year, 10) || new Date().getFullYear();

        const hasBonus = bonus_amount !== undefined ? 1 : 0;
        const hasPenalty = penalty_amount !== undefined ? 1 : 0;
        const hasAdvance = advance_deduction !== undefined ? 1 : 0;
        const hasNote = adjustment_note !== undefined ? 1 : 0;

        // Validate explicitly provided numeric fields strictly (reject null, NaN, Infinity, negative, invalid strings)
        const cleanBonus = hasBonus ? parseStrictVndAmount(bonus_amount, { fieldName: 'bonus_amount', allowNegative: false }) : 0;
        const cleanPenalty = hasPenalty ? parseStrictVndAmount(penalty_amount, { fieldName: 'penalty_amount', allowNegative: false }) : 0;
        const cleanAdvance = hasAdvance ? parseStrictVndAmount(advance_deduction, { fieldName: 'advance_deduction', allowNegative: false }) : 0;
        const cleanNote = adjustment_note ? String(adjustment_note).trim().slice(0, 255) : null;

        const stdDays = getMonthlyStandardWorkdays(m, y);

        await withTransaction(async (txQuery) => {
            const empRows = await txQuery('SELECT ma_nv, role FROM employees WHERE ma_nv = ? LIMIT 1', [ma_nv]);
            if (!empRows || empRows.length === 0) {
                const err = new Error(`Không tìm thấy nhân viên ${ma_nv}!`);
                err.statusCode = 404;
                throw err;
            }
            if (empRows[0].role === 'admin') {
                const err = new Error('Tài khoản Quản trị viên không thuộc danh sách tính lương!');
                err.statusCode = 400;
                throw err;
            }
            const actorId = current_user ? String(current_user.ma_nv || current_user.username || '').trim().toUpperCase() : '';
            if (current_user && current_user.role !== 'admin' && actorId && actorId === String(empRows[0].ma_nv).trim().toUpperCase()) {
                const err = new Error('Theo nguyên tắc kiểm soát nội bộ, bạn không thể tự điều chỉnh thưởng, phạt hoặc tạm ứng lương của chính mình!');
                err.statusCode = 403;
                err.code = 'FORBIDDEN_SELF_PRIVILEGE_EDIT';
                throw err;
            }

            await assertPeriodUnlocked(
                txQuery,
                m,
                y,
                `Kỳ công Tháng ${m}/${y} đã bị KHÓA SỔ. Không thể điều chỉnh thưởng/phạt!`
            );

            // Bảo toàn các khoản điều chỉnh/tạm ứng đã duyệt trước đó nếu client chỉ gửi cập nhật một phần
            await txQuery(`
                INSERT INTO attendance (ma_nv, thang, nam, cong_chuan, bonus_amount, penalty_amount, advance_deduction, adjustment_note)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON DUPLICATE KEY UPDATE
                    cong_chuan = VALUES(cong_chuan),
                    bonus_amount = IF(?, ?, COALESCE(bonus_amount, 0)),
                    penalty_amount = IF(?, ?, COALESCE(penalty_amount, 0)),
                    advance_deduction = IF(?, ?, COALESCE(advance_deduction, 0)),
                    adjustment_note = IF(?, ?, adjustment_note)
            `, [
                ma_nv, m, y, stdDays, cleanBonus, cleanPenalty, cleanAdvance, cleanNote,
                hasBonus, cleanBonus,
                hasPenalty, cleanPenalty,
                hasAdvance, cleanAdvance,
                hasNote, cleanNote
            ]);

            await this.autoResolveSalaryDisputes({
                ma_nv,
                month: m,
                year: y,
                resolved_note: 'Đã điều chỉnh thưởng / phạt / tạm ứng kỳ lương',
                current_user,
                txQuery
            });
        });

        const updatedSlip = await this.getMyPayroll(ma_nv, m, y);

        await logAuditEvent({
            actor_id: current_user ? (current_user.ma_nv || current_user.username) : 'admin',
            actor_role: current_user ? current_user.role : 'admin',
            action: 'ADJUST_PAYROLL_ITEM',
            resource: 'payroll',
            details: {
                target_ma_nv: ma_nv,
                month: m,
                year: y,
                bonus_amount: updatedSlip ? updatedSlip.bonusAmount : cleanBonus,
                penalty_amount: updatedSlip ? updatedSlip.penaltyAmount : cleanPenalty,
                advance_deduction: updatedSlip ? updatedSlip.advanceDeduction : cleanAdvance,
                adjustment_note: updatedSlip ? updatedSlip.adjustment_note : cleanNote
            }
        });

        return {
            success: true,
            message: `Đã lưu điều chỉnh lương cho ${updatedSlip?.ho_ten || 'nhân viên'} (Tháng ${m}/${y})!`,
            data: updatedSlip
        };
    }

    async sendSalaryReport({ month, year, ma_nv = null, send_all = false, current_user = null } = {}) {
        if (current_user && current_user.role !== 'admin') {
            const err = new Error('Chỉ Quản trị viên mới có quyền gửi báo cáo xác nhận lương!');
            err.statusCode = 403;
            throw err;
        }
        const m = parseInt(month, 10) || (new Date().getMonth() + 1);
        const y = parseInt(year, 10) || new Date().getFullYear();
        if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y) || y < 2000 || y > 2200) {
            const err = new Error('Tháng hoặc năm kỳ lương không hợp lệ!');
            err.statusCode = 400;
            throw err;
        }

        const isBatch = Boolean(send_all);
        const cleanMaNv = String(ma_nv || '').trim();
        if (!isBatch && !cleanMaNv) {
            const err = new Error('Vui lòng chọn nhân viên nhận báo cáo hoặc chọn gửi tất cả!');
            err.statusCode = 400;
            throw err;
        }

        const allPayrollRows = await this.calculateMonthlyPayroll(m, y, { exportAll: true });
        let targets = [];

        if (isBatch) {
            targets = (allPayrollRows || []).filter((r) => r && r.role !== 'admin');
        } else {
            const empRows = await query('SELECT ma_nv, ho_ten, role FROM employees WHERE ma_nv = ? LIMIT 1', [cleanMaNv]);
            if (!empRows || empRows.length === 0) {
                const err = new Error(`Không tìm thấy nhân viên ${cleanMaNv}!`);
                err.statusCode = 404;
                throw err;
            }
            if (empRows[0].role === 'admin') {
                const err = new Error('Tài khoản Quản trị viên không tham gia nhận báo cáo lương!');
                err.statusCode = 400;
                throw err;
            }
            const found = (allPayrollRows || []).find((r) => (r.ma_nv || r.id_nhan_vien) === cleanMaNv);
            if (found) {
                targets = [found];
            } else {
                const single = await this.getMyPayroll(cleanMaNv, m, y);
                if (single) targets = [single];
            }
        }

        if (targets.length === 0) {
            const err = new Error(`Chưa có dữ liệu nhân viên trong bảng lương Tháng ${m}/${y}!`);
            err.statusCode = 404;
            throw err;
        }

        const stdDays = getMonthlyStandardWorkdays(m, y);
        const actorId = current_user ? (current_user.ma_nv || current_user.username || 'admin') : 'admin';

        await withTransaction(async (txQuery) => {
            for (const row of targets) {
                const targetId = row.ma_nv || row.id_nhan_vien;
                const hadOpenDispute = resolveIsOpenDispute(row);
                await txQuery(`
                    INSERT INTO attendance (ma_nv, thang, nam, cong_chuan, payout_status, salary_confirm_status, report_sent_at)
                    VALUES (?, ?, ?, ?, 'REPORT_SENT', 'PENDING', NOW())
                    ON DUPLICATE KEY UPDATE
                        cong_chuan = VALUES(cong_chuan),
                        payout_status = CASE
                            WHEN payout_status = 'RECEIVED' OR received_at IS NOT NULL THEN 'RECEIVED'
                            WHEN payout_status = 'PAID' OR payment_status = 'PAID' THEN 'PAID'
                            ELSE 'REPORT_SENT'
                        END,
                        salary_confirm_status = CASE
                            WHEN payout_status IN ('PAID', 'RECEIVED') OR payment_status = 'PAID' THEN salary_confirm_status
                            ELSE 'PENDING'
                        END,
                        dispute_status = CASE
                            WHEN dispute_status = 'OPEN' OR salary_confirm_status = 'DISPUTED' OR payout_status = 'DISPUTED' THEN 'RESOLVED'
                            ELSE dispute_status
                        END,
                        dispute_resolved_at = CASE
                            WHEN dispute_status = 'OPEN' OR salary_confirm_status = 'DISPUTED' OR payout_status = 'DISPUTED' THEN NOW()
                            ELSE dispute_resolved_at
                        END,
                        dispute_resolved_note = CASE
                            WHEN dispute_status = 'OPEN' OR salary_confirm_status = 'DISPUTED' OR payout_status = 'DISPUTED' THEN 'Đã gửi lại báo cáo lương mới sau khi kiểm tra'
                            ELSE dispute_resolved_note
                        END,
                        report_sent_at = NOW()
                `, [targetId, m, y, stdDays]);

                // Luôn đóng mọi bản ghi payroll_disputes đang OPEN bên trong cùng transaction để tránh TOCTOU
                await txQuery(`
                    UPDATE payroll_disputes
                    SET status = 'RESOLVED',
                        admin_response = COALESCE(NULLIF(admin_response, ''), ?),
                        resolved_by = COALESCE(resolved_by, ?),
                        resolved_at = COALESCE(resolved_at, NOW())
                    WHERE ma_nv = ? AND thang = ? AND nam = ? AND status = 'OPEN'
                `, ['Đã gửi lại báo cáo lương mới sau khi kiểm tra', actorId, targetId, m, y]);

                if (hadOpenDispute) {
                    const attRows = await txQuery('SELECT id FROM attendance WHERE ma_nv = ? AND thang = ? AND nam = ? LIMIT 1', [targetId, m, y]).catch(() => []);
                    const attId = attRows && attRows[0] ? attRows[0].id : null;
                    await txQuery(
                        `UPDATE user_notifications SET is_read = 1, read_at = NOW() WHERE alert_key IN (?, ?) AND is_read = 0`,
                        [attId ? `dispute:${attId}` : '', `salary_confirm_admin_${m}_${y}_${targetId}`]
                    ).catch((err) => {
                        logWarning('PAYROLL_NOTIF_MARK_READ', 'Failed to mark dispute notifications read on salary report resend', err, { ma_nv: targetId, month: m, year: y });
                    });
                }

                const netStr = formatViCurrencyServer(row.netSalary || 0);
                const notifTitle = hadOpenDispute
                    ? `📩 Đã cập nhật & gửi lại báo cáo lương T${m}/${y}`
                    : `📩 Báo cáo lương Tháng ${m}/${y} đang chờ xác nhận`;
                const notifMessage = hadOpenDispute
                    ? `Phản ánh sai lệch lương/công Tháng ${m}/${y} đã được Quản trị viên kiểm tra và cập nhật (Thực lĩnh mới: ${netStr}). Vui lòng kiểm tra và xác nhận.`
                    : `Báo cáo lương Tháng ${m}/${y} đã sẵn sàng (Thực lĩnh: ${netStr}). Vui lòng kiểm tra và xác nhận.`;

                await txQuery(`
                    INSERT INTO user_notifications (
                        recipient_ma_nv, alert_key, type, category, severity,
                        title, message, ref_month, ref_year,
                        target_ma_nv, target_tab, target_subtab, target_id, is_read, read_at, created_at
                    )
                    VALUES (?, ?, 'SALARY_REPORT_SENT', 'salary_report', 'info', ?, ?, ?, ?, ?, 'payslip', NULL, ?, 0, NULL, NOW())
                    ON DUPLICATE KEY UPDATE
                        type = VALUES(type),
                        category = VALUES(category),
                        severity = VALUES(severity),
                        title = VALUES(title),
                        message = VALUES(message),
                        target_tab = VALUES(target_tab),
                        target_id = VALUES(target_id),
                        is_read = 0,
                        read_at = NULL,
                        created_at = NOW()
                `, [
                    targetId,
                    `salary_report_${m}_${y}_${targetId}`,
                    notifTitle.slice(0, 255),
                    notifMessage.slice(0, 1000),
                    m,
                    y,
                    targetId,
                    `${m}-${y}`
                ]);
            }
        });

        await logAuditEvent({
            actor_id: actorId,
            actor_role: current_user ? current_user.role : 'admin',
            action: 'SEND_SALARY_REPORT',
            resource: 'payroll',
            details: {
                month: m,
                year: y,
                send_all: isBatch,
                ma_nv: isBatch ? null : cleanMaNv,
                sent_count: targets.length
            }
        });

        const sentNowVn = formatVietnamDateTime(new Date());
        return {
            success: true,
            message: isBatch
                ? `Đã gửi báo cáo xác nhận lương Tháng ${m}/${y} tới tất cả ${targets.length} nhân viên & kế toán!`
                : `Đã gửi báo cáo xác nhận lương Tháng ${m}/${y} cho ${targets[0].ho_ten || cleanMaNv}!`,
            data: {
                month: m,
                year: y,
                send_all: isBatch,
                sent_count: targets.length,
                report_sent_at_vn: sentNowVn,
                recipients: targets.map((t) => ({
                    ma_nv: t.ma_nv || t.id_nhan_vien,
                    ho_ten: t.ho_ten,
                    payout_status: t.payout_status === 'RECEIVED' ? 'RECEIVED' : (t.employee_payment_status === 'PAID' || t.payout_status === 'PAID' ? 'PAID' : 'REPORT_SENT')
                }))
            }
        };
    }

    /**
     * V78 MISA AMIS: Đóng băng bảng lương tháng vào bảng payroll_items khi khóa sổ kỳ công
     * và tự động ghi nhận công nợ chuyển kỳ (carryOverDebt) vào payroll_adjustments cho tháng sau.
     */
    async snapshotPeriodPayroll(month, year, lockedBy = 'admin') {
        const m = parseInt(month, 10);
        const y = parseInt(year, 10);
        if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y)) return { snapshotted: 0 };

        const rows = await this.calculateMonthlyPayroll(m, y, { exportAll: true, bypassSnapshot: true });
        if (!Array.isArray(rows) || rows.length === 0) return { snapshotted: 0 };

        const nextM = m === 12 ? 1 : m + 1;
        const nextY = m === 12 ? y + 1 : y;

        await withTransaction(async (txQuery) => {
            for (const slip of rows) {
                const empId = slip.ma_nv || slip.id_nhan_vien;
                if (!empId) continue;
                const frozenPayload = JSON.stringify({ ...slip, is_snapshot_frozen: true });
                await txQuery(
                    `INSERT INTO payroll_items (
                        ma_nv, thang, nam, snapshot_version, is_locked,
                        base_salary, standard_work_days, actual_work_days,
                        gross_salary, total_insurance, net_salary, carry_over_debt,
                        payload_json, locked_by, locked_at
                     ) VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
                     ON DUPLICATE KEY UPDATE
                        snapshot_version = snapshot_version + 1,
                        is_locked = 1,
                        base_salary = VALUES(base_salary),
                        standard_work_days = VALUES(standard_work_days),
                        actual_work_days = VALUES(actual_work_days),
                        gross_salary = VALUES(gross_salary),
                        total_insurance = VALUES(total_insurance),
                        net_salary = VALUES(net_salary),
                        carry_over_debt = VALUES(carry_over_debt),
                        payload_json = VALUES(payload_json),
                        locked_by = VALUES(locked_by),
                        locked_at = NOW()`,
                    [
                        empId,
                        m,
                        y,
                        Number(slip.baseSalary) || 0,
                        Number(slip.standardWorkDays) || 26,
                        Number(slip.actualWorkDays) || 0,
                        Number(slip.grossSalary) || 0,
                        Number(slip.totalInsurance) || 0,
                        Number(slip.netSalary) || 0,
                        Number(slip.carryOverDebt) || 0,
                        frozenPayload,
                        String(lockedBy || 'admin').slice(0, 50)
                    ]
                );

                // Đánh dấu các điều chỉnh chờ kỳ này là đã áp dụng (APPLIED)
                await txQuery(
                    `UPDATE payroll_adjustments
                     SET status = 'APPLIED'
                     WHERE ma_nv = ? AND target_year = ? AND target_month = ? AND status = 'PENDING'`,
                    [empId, y, m]
                );

                // Nếu còn nợ chuyển kỳ (do tạm ứng > lương), ghi sổ cái sang tháng sau
                if ((Number(slip.carryOverDebt) || 0) > 0) {
                    const existingDebt = await txQuery(
                        `SELECT id FROM payroll_adjustments
                         WHERE ma_nv = ? AND source_year = ? AND source_month = ? AND adjustment_type = 'CARRY_OVER_DEBT' AND status = 'PENDING' LIMIT 1`,
                        [empId, y, m]
                    );
                    if (!existingDebt || existingDebt.length === 0) {
                        await txQuery(
                            `INSERT INTO payroll_adjustments (
                                ma_nv, source_month, source_year, target_month, target_year,
                                adjustment_type, amount, reason, status, created_by
                             ) VALUES (?, ?, ?, ?, ?, 'CARRY_OVER_DEBT', ?, ?, 'PENDING', ?)`,
                            [
                                empId,
                                m,
                                y,
                                nextM,
                                nextY,
                                -Math.abs(Number(slip.carryOverDebt)),
                                `Khấu trừ công nợ chuyển từ kỳ lương T${m}/${y}`,
                                String(lockedBy || 'admin').slice(0, 50)
                            ]
                        );
                    }
                }
            }
        });

        return { snapshotted: rows.length, month: m, year: y };
    }

    /**
     * V78 MISA AMIS: Ghi nhận bút toán điều chỉnh sau chốt (truy lĩnh / khấu trừ bổ sung) sang kỳ mở kế tiếp
     * thay vì mở khóa sửa đè số liệu kỳ lịch sử đã chốt.
     */
    async createPostLockAdjustment({
        ma_nv,
        source_month,
        source_year,
        target_month,
        target_year,
        adjustment_type = 'CORRECTION',
        amount,
        reason,
        current_user = null
    } = {}) {
        const cleanMaNv = String(ma_nv || '').trim();
        const sm = parseInt(source_month, 10);
        const sy = parseInt(source_year, 10);
        const tm = parseInt(target_month, 10) || (sm === 12 ? 1 : sm + 1);
        const ty = parseInt(target_year, 10) || (sm === 12 ? sy + 1 : sy);
        const cleanAmount = parseStrictVndAmount(amount, { fieldName: 'amount', allowNegative: true });
        if (!cleanMaNv || !Number.isInteger(sm) || sm < 1 || sm > 12 || !Number.isInteger(sy) || cleanAmount === 0) {
            const err = new Error('Thông tin bút toán điều chỉnh sau chốt không hợp lệ!');
            err.statusCode = 400;
            throw err;
        }
        const validTypes = ['CORRECTION', 'RETRO_PAY', 'CARRY_OVER_DEBT', 'BONUS', 'DEDUCTION'];
        const cleanType = validTypes.includes(String(adjustment_type || '').toUpperCase())
            ? String(adjustment_type).toUpperCase()
            : 'CORRECTION';
        const actorId = current_user ? (current_user.ma_nv || current_user.username || 'admin') : 'admin';

        await withTransaction(async (txQuery) => {
            await assertPeriodUnlocked(
                txQuery,
                tm,
                ty,
                `Kỳ đích Tháng ${tm}/${ty} đã bị KHÓA SỔ. Vui lòng chọn kỳ mở để ghi nhận bút toán điều chỉnh!`
            );
            await txQuery(
                `INSERT INTO payroll_adjustments (
                    ma_nv, source_month, source_year, target_month, target_year,
                    adjustment_type, amount, reason, status, created_by
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
                [cleanMaNv, sm, sy, tm, ty, cleanType, cleanAmount, String(reason || `Điều chỉnh kỳ T${sm}/${sy}`).slice(0, 255), actorId]
            );
        });

        await logAuditEvent({
            actor_id: actorId,
            actor_role: current_user ? current_user.role : 'admin',
            action: 'CREATE_POST_LOCK_ADJUSTMENT',
            resource: 'payroll_adjustments',
            details: { ma_nv: cleanMaNv, source_month: sm, source_year: sy, target_month: tm, target_year: ty, adjustment_type: cleanType, amount: cleanAmount }
        });

        return {
            success: true,
            message: `Đã ghi nhận bút toán điều chỉnh ${cleanAmount.toLocaleString('vi-VN')}đ cho ${cleanMaNv} vào kỳ T${tm}/${ty}!`
        };
    }

    updateEmployeePaymentStatus(params) {
        return updateEmployeePaymentStatus(this, params, { db, logAuditEvent });
    }
}

module.exports = new PayrollService();
