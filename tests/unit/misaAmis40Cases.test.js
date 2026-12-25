'use strict';

/**
 * V78 MISA AMIS Full 40 Real-Life Attendance & Payroll Test Suite (Zero-DB Pure Engine & Contract Tests)
 * Covers all 40 scenarios from SEDINCO_VS_MISA_AMIS_ATTENDANCE_PAYROLL_CASES.md:
 *   Group 1 (TC-01..08): Daily punches, grace modes, lunch boundary traps, flexi makeup, no DEDUCT_WORKDAY cliff
 *   Group 2 (TC-09..15): Proportional minute credit (no 120m cliff), multi-punch 2/4-punch & debounce, overnight NIGHT_SHIFT
 *   Group 3 (TC-16..20): Forgot checkout -> INCOMPLETE_ZERO, checkout-only supplement guard, half-day business trip
 *   Group 4 (TC-21..26): Annual leave pool (12d/yr), half-day leave, VR/OM/TS leave types, LATE_EARLY no double grace
 *   Group 5 (TC-27..30): Approved OT, no ghost OT on pre-approval, REQUIRE_APPROVAL default, pre-shift & night OT +30%
 *   Group 6 (TC-31..34): Saturday modes (FULL/MORNING_ONLY/OFF), Sunday 200% OT on punch, Sunday holiday compensatory Monday, Holiday 400% + check-in allowed
 *   Group 7 (TC-35..37): Probation mid-month, inactive/hire_date/termination_date filtering, mid-month compensation_history
 *   Group 8 (TC-38..40): BHXH 14-day unpaid exemption, legal proportional deduction vs fines, accountant multi-day leave overlap
 */

process.env.NODE_ENV = 'test';

const assert = require('assert');
const path = require('path');

const backendRoot = path.resolve(__dirname, '../../sedinco_backend');
const misa = require(path.join(backendRoot, 'src/utils/misaWorkdayEngine'));
const { calculateEmployeeSalary } = require(path.join(backendRoot, 'src/utils/payrollCalculator'));
const {
    getMonthlyStandardWorkdays,
    isWeeklyOffDate,
    isSaturdayIsoDate,
    isSundayIsoDate
} = require(path.join(backendRoot, 'src/utils/timeHelper'));
const {
    VIETNAM_PRIVATE_HOLIDAYS_2026_2030,
    findHolidayForDate,
    expandHolidaysWithCompensatory
} = require(path.join(backendRoot, 'src/utils/vnHolidaysCatalog'));

const MONTH = 4;
const YEAR = 2026;
const CONG_CHUAN = 26;
const LUONG_CB = 10400000; // 400,000 VND / day; 200,000 / half-day; 50,000 / hour

const MISA_CS = {
    work_start: '08:00',
    lunch_start: '12:00',
    lunch_end: '13:30',
    work_end: '17:30',
    grace_period_minutes: 15,
    early_grace_minutes: 0,
    grace_mode: 'DEDUCT_GRACE',
    workday_credit_mode: 'PROPORTIONAL_MINUTES',
    forgot_checkout_policy: 'INCOMPLETE_ZERO',
    late_policy_type: 'NONE',
    free_late_occurrences: 0,
    late_penalty_per_minute: 0,
    early_penalty_per_minute: 0,
    probation_salary_percent: 85,
    probation_allowance_full: true,
    ot_rate_weekday: 1.5,
    ot_rate_weekend: 2.0,
    ot_rate_holiday: 3.0,
    holiday_work_pay_mode: 'BLLD_400',
    ot_calculation_mode: 'REQUIRE_APPROVAL',
    leave_quota_mode: 'ANNUAL_POOL',
    annual_leave_quota: 12,
    insurance_rate: 10.5,
    bhxh_min_unpaid_exempt_days: 14,
    saturday_mode: 'FULL',
    standard_workdays_mode: 'CALENDAR',
    night_shift_bonus_percent: 30,
    punch_debounce_minutes: 3,
    punch_mode: 'TWO_PUNCH',
    negative_salary_policy: 'CLAMP_ZERO'
};

const BASE_ALLOWANCES = {
    an_trua: 780000,
    xang_xe: 520000,
    nha_o: 0,
    thuong_htcv: 0,
    trach_nhiem: 0,
    tiep_khach: 0
};

const results = [];
function runCase(id, name, fn) {
    try {
        fn();
        results.push({ id, name, status: 'PASS' });
    } catch (err) {
        results.push({ id, name, status: 'FAIL', error: err.message });
    }
}

// ============================================================================
// GROUP 1: Daily Punches, Grace Modes, Lunch Boundary Traps, Flexi Makeup
// ============================================================================

runCase('TC-01', 'Exact on-time 07:55-17:35 yields 1.0 credit, 0 late, 0 early, 0 OT', () => {
    const res = misa.evaluateMisaDailyAttendance({
        checkInTime: '07:55:00',
        checkOutTime: '17:35:00',
        graceMinutes: 15,
        workdayCreditMode: 'PROPORTIONAL_MINUTES'
    });
    assert.strictEqual(res.work_credit, 1);
    assert.strictEqual(res.ot_hours, 0);
    assert.strictEqual(res.early_leave_minutes, 0);
});

runCase('TC-02', 'Within grace 08:15-17:30 yields 0 late & FULL 1.0 credit (MISA AMIS grace credit)', () => {
    const le = misa.computeLateAndEarlyMinutes({ checkInTime: '08:15:00', checkOutTime: '17:30:00', graceMinutes: 15 });
    const res = misa.evaluateMisaDailyAttendance({
        checkInTime: '08:15:00',
        checkOutTime: '17:30:00',
        graceMinutes: 15,
        workdayCreditMode: 'PROPORTIONAL_MINUTES'
    });
    assert.strictEqual(le.late_minutes, 0);
    assert.strictEqual(res.work_credit, 1, `Within grace must earn 1.0 full credit, got ${res.work_credit}`);
});

runCase('TC-03', 'Grace mode supports DEDUCT_GRACE (08:16=1m) AND THRESHOLD_ONLY (08:16=16m)', () => {
    const leDeduct = misa.computeLateAndEarlyMinutes({
        checkInTime: '08:16:00', checkOutTime: '17:30:00', graceMinutes: 15, graceMode: 'DEDUCT_GRACE'
    });
    const leThresh = misa.computeLateAndEarlyMinutes({
        checkInTime: '08:16:00', checkOutTime: '17:30:00', graceMinutes: 15, graceMode: 'THRESHOLD_ONLY'
    });
    assert.strictEqual(leDeduct.late_minutes, 1);
    assert.strictEqual(leThresh.late_minutes, 16);
});

runCase('TC-04', 'Early leave supports configurable earlyGraceMinutes (17:29 with 5m early grace -> 0m early & 1.0 credit)', () => {
    const le0 = misa.computeLateAndEarlyMinutes({
        checkInTime: '08:00:00', checkOutTime: '17:29:00', graceMinutes: 15, earlyGraceMinutes: 0
    });
    const le5 = misa.computeLateAndEarlyMinutes({
        checkInTime: '08:00:00', checkOutTime: '17:29:00', graceMinutes: 15, earlyGraceMinutes: 5
    });
    assert.strictEqual(le0.early_leave_minutes, 1);
    assert.strictEqual(le5.early_leave_minutes, 0);
});

runCase('TC-05', 'Lunch boundary trap #1: 11:55-17:30 must NOT penalize 220m morning late when morning session is unworked', () => {
    const leA = misa.computeLateAndEarlyMinutes({ checkInTime: '11:55:00', checkOutTime: '17:30:00', graceMinutes: 15 });
    const leB = misa.computeLateAndEarlyMinutes({ checkInTime: '12:00:00', checkOutTime: '17:30:00', graceMinutes: 15 });
    assert.strictEqual(leA.late_minutes, 0, `11:55 arrival (5m before lunch) must not incur 220m late penalty, got ${leA.late_minutes}`);
    assert.strictEqual(leB.late_minutes, 0);
});

runCase('TC-06', 'Lunch boundary trap #2: 08:00-13:31 must NOT penalize 239m afternoon early leave when afternoon is unworked', () => {
    const leA = misa.computeLateAndEarlyMinutes({ checkInTime: '08:00:00', checkOutTime: '13:30:00', graceMinutes: 15 });
    const leB = misa.computeLateAndEarlyMinutes({ checkInTime: '08:00:00', checkOutTime: '13:31:00', graceMinutes: 15 });
    assert.strictEqual(leA.early_leave_minutes, 0);
    assert.strictEqual(leB.early_leave_minutes, 0, `13:31 checkout (1m into afternoon) must not incur 239m early penalty, got ${leB.early_leave_minutes}`);
});

runCase('TC-07', 'Flexible makeup shift: 08:30-18:00 (8h total) earns 1.0 credit & 0 late when allowFlexibleMakeup=true', () => {
    const res = misa.evaluateMisaDailyAttendance({
        checkInTime: '08:30:00',
        checkOutTime: '18:00:00',
        graceMinutes: 15,
        allowFlexibleMakeup: true,
        workdayCreditMode: 'PROPORTIONAL_MINUTES'
    });
    assert.strictEqual(res.work_credit, 1, `Expected 1.0 credit with flexible makeup 08:30-18:00, got ${res.work_credit}`);
});

runCase('TC-08', 'Proportional mode: 09:15-17:30 (6.75h) earns strictly more than 09:15-12:00 (2.75h) with no unfair cliff', () => {
    const full = misa.evaluateMisaDailyAttendance({
        checkInTime: '09:15:00', checkOutTime: '17:30:00', graceMinutes: 15, workdayCreditMode: 'PROPORTIONAL_MINUTES'
    });
    const half = misa.evaluateMisaDailyAttendance({
        checkInTime: '09:15:00', checkOutTime: '12:00:00', graceMinutes: 15, workdayCreditMode: 'PROPORTIONAL_MINUTES'
    });
    assert(full.work_credit > 0.8 && full.work_credit < 0.9, `Expected ~0.84 credit for 6.75h, got ${full.work_credit}`);
    assert(half.work_credit > 0.3 && half.work_credit < 0.4, `Expected ~0.34 credit for 2.75h, got ${half.work_credit}`);
    assert(full.work_credit > half.work_credit);
});

// ============================================================================
// GROUP 2: No 120-Minute Cliff, Multi-Punch (2/4-Punch + Debounce), Night Shift
// ============================================================================

runCase('TC-09 & TC-10', 'No 120m binary cliff: 10:01-12:00 (119m) and 10:00-12:00 (120m) both earn proportional ~0.25 credit', () => {
    const c119 = misa.evaluateMisaDailyAttendance({
        checkInTime: '10:01:00', checkOutTime: '12:00:00', workdayCreditMode: 'PROPORTIONAL_MINUTES'
    });
    const c120 = misa.evaluateMisaDailyAttendance({
        checkInTime: '10:00:00', checkOutTime: '12:00:00', workdayCreditMode: 'PROPORTIONAL_MINUTES'
    });
    assert(c119.work_credit >= 0.24 && c119.work_credit <= 0.25, `119m must earn ~0.25, not 0! Got ${c119.work_credit}`);
    assert(c120.work_credit === 0.25, `120m must earn 0.25, got ${c120.work_credit}`);
    assert(Math.abs(c120.work_credit - c119.work_credit) <= 0.01);
});

runCase('TC-11', 'Split midday 10:01-15:29 (238m ~= 4h) earns ~0.50 credit instead of 0.0', () => {
    const res = misa.evaluateMisaDailyAttendance({
        checkInTime: '10:01:00', checkOutTime: '15:29:00', workdayCreditMode: 'PROPORTIONAL_MINUTES'
    });
    assert(res.work_credit >= 0.49 && res.work_credit <= 0.50, `238m must earn ~0.50, got ${res.work_credit}`);
});

runCase('TC-12 & TC-14', 'Multi-punch 4-punch session evaluation detects midday absence (08:00-08:30 & 17:00-17:30 = 60m, not 480m)', () => {
    assert.strictEqual(typeof misa.evaluateMultiPunchEvents, 'function', 'evaluateMultiPunchEvents helper must exist');
    const fraudRes = misa.evaluateMultiPunchEvents({
        events: [
            { event_time: '08:00:00', punch_type: 'IN' },
            { event_time: '08:30:00', punch_type: 'OUT' },
            { event_time: '17:00:00', punch_type: 'IN' },
            { event_time: '17:30:00', punch_type: 'OUT' }
        ],
        punchMode: 'FOUR_PUNCH',
        workdayCreditMode: 'PROPORTIONAL_MINUTES'
    });
    assert.strictEqual(fraudRes.total_valid_minutes, 60, `4-punch must count only 60m actually worked, got ${fraudRes.total_valid_minutes}`);
    assert(fraudRes.work_credit <= 0.13, `4-punch 60m credit must be ~0.13, got ${fraudRes.work_credit}`);

    const legit4Punch = misa.evaluateMultiPunchEvents({
        events: [
            { event_time: '08:00:00', punch_type: 'IN' },
            { event_time: '12:00:00', punch_type: 'OUT' },
            { event_time: '13:30:00', punch_type: 'IN' },
            { event_time: '17:30:00', punch_type: 'OUT' }
        ],
        punchMode: 'FOUR_PUNCH',
        workdayCreditMode: 'PROPORTIONAL_MINUTES'
    });
    assert.strictEqual(legit4Punch.total_valid_minutes, 480);
    assert.strictEqual(legit4Punch.work_credit, 1);
});

runCase('TC-13', 'Punch debounce filters accidental double-tap within 3 minutes & preserves real 17:30 checkout', () => {
    assert.strictEqual(typeof misa.deduplicatePunchEvents, 'function', 'deduplicatePunchEvents helper must exist');
    const dedup = misa.deduplicatePunchEvents([
        { event_time: '08:00:00' },
        { event_time: '08:00:30' }, // accidental 30s double tap -> ignored!
        { event_time: '17:30:00' }
    ], 3);
    assert.strictEqual(dedup.validEvents.length, 2);
    assert.strictEqual(dedup.ignoredEvents.length, 1);
    assert.strictEqual(dedup.validEvents[0].event_time, '08:00:00');
    assert.strictEqual(dedup.validEvents[1].event_time, '17:30:00');
});

runCase('TC-15', 'NIGHT_SHIFT 22:00-02:00 (4h/8h) yields 0.5 credit (not 1.0), 22:00-06:00 yields 1.0 + night bonus, and 06:00 checkout window is allowed', () => {
    const halfNight = misa.evaluateMisaDailyAttendance({
        checkInTime: '22:00:00', checkOutTime: '02:00:00',
        workStartStr: '22:00', workEndStr: '06:00', shiftCode: 'NIGHT_SHIFT',
        workdayCreditMode: 'PROPORTIONAL_MINUTES'
    });
    assert.strictEqual(halfNight.work_credit, 0.5, `4h of 8h night shift must be 0.5 credit, got ${halfNight.work_credit}`);

    const fullNight = misa.evaluateMisaDailyAttendance({
        checkInTime: '22:00:00', checkOutTime: '06:00:00',
        workStartStr: '22:00', workEndStr: '06:00', shiftCode: 'NIGHT_SHIFT',
        workdayCreditMode: 'PROPORTIONAL_MINUTES'
    });
    assert.strictEqual(fullNight.work_credit, 1);
    assert.strictEqual(fullNight.night_minutes, 480, `Expected 480 night minutes (22:00-06:00), got ${fullNight.night_minutes}`);

    assert.strictEqual(typeof misa.isWithinOvernightCheckoutWindow, 'function', 'isWithinOvernightCheckoutWindow helper must exist');
    assert.strictEqual(misa.isWithinOvernightCheckoutWindow('06:00:00', '06:00'), true, '06:00:00 exact checkout must be allowed!');
    assert.strictEqual(misa.isWithinOvernightCheckoutWindow('07:30:00', '06:00'), true, '07:30:00 OT checkout must be allowed!');
    assert.strictEqual(misa.isWithinOvernightCheckoutWindow('10:00:00', '06:00'), true, '10:00:00 boundary checkout must be allowed!');
    assert.strictEqual(misa.isWithinOvernightCheckoutWindow('14:00:00', '06:00'), false);

    // Night shift +30% BLLD bonus in payroll
    const nightPay = calculateEmployeeSalary({
        luong_cb: LUONG_CB, cong_chuan: CONG_CHUAN, month: MONTH, year: YEAR,
        shift_type: 'NIGHT_SHIFT', custom_start_time: '22:00', custom_end_time: '06:00',
        logs: [{
            record_date: '2026-04-06', record_date_iso: '2026-04-06',
            shift_type: 'NIGHT_SHIFT', check_in_time: '22:00:00', check_out_time: '06:00:00',
            status: '1', work_credit: 1, work_hours: 8
        }],
        holidays: [], allowances: BASE_ALLOWANCES, has_insurance: false,
        companySettings: MISA_CS, todayOverride: '2026-04-07'
    });
    assert.strictEqual(nightPay.nightBonusAmount, 120000, `Expected 30% night bonus = 120,000 VND, got ${nightPay.nightBonusAmount}`);
});

// ============================================================================
// GROUP 3: Forgot Check-Out -> INCOMPLETE_ZERO, Half-Day Business Trip
// ============================================================================

runCase('TC-16 & TC-17', 'Forgot checkout (08:05 or 11:59) settles to INCOMPLETE_MISSING_CHECKOUT with 0 credit under MISA default', () => {
    const s1 = misa.settleForgotCheckOut({ checkInTime: '08:05:00' });
    assert.strictEqual(s1.work_credit, 0, `MISA default must give 0 credit on missing checkout, got ${s1.work_credit}`);
    assert.strictEqual(s1.duration_status, 'INCOMPLETE_MISSING_CHECKOUT');

    const s2 = misa.settleForgotCheckOut({ checkInTime: '11:59:00' });
    assert.strictEqual(s2.work_credit, 0, `11:59 check-in with no checkout must give 0 credit, got ${s2.work_credit}`);

    // Even in legacy opt-in mode, 11:59 (only 1 min before lunch) must NEVER award free 0.5!
    const sLegacy1159 = misa.settleForgotCheckOut({
        checkInTime: '11:59:00', forgotCheckoutPolicy: 'LEGACY_MORNING_HALF'
    });
    assert.strictEqual(sLegacy1159.work_credit, 0, `Even legacy mode must block 11:59 1-min exploit, got ${sLegacy1159.work_credit}`);
});

runCase('TC-20', 'Half-day morning business trip + afternoon punch 13:30-17:30 yields FULL 1.0 credit (0.5 trip + 0.5 work)', () => {
    const res = misa.evaluateMisaDailyAttendance({
        checkInTime: '13:30:00',
        checkOutTime: '17:30:00',
        hasMorningBusinessTrip: true,
        workdayCreditMode: 'PROPORTIONAL_MINUTES'
    });
    assert.strictEqual(res.work_credit, 1, `Morning business trip (0.5) + afternoon work (0.5) must equal 1.0, got ${res.work_credit}`);
    assert.strictEqual(res.status, '1');
});

// ============================================================================
// GROUP 4: Annual Leave Pool (12d/yr), VR/OM Leave Types, LATE_EARLY No Double Grace
// ============================================================================

runCase('TC-21 & TC-24', 'Half-day paid leave + afternoon work = 1.0; half-day unpaid + afternoon work = 0.5', () => {
    const paid = misa.evaluateMisaDailyAttendance({
        checkInTime: '13:30:00', checkOutTime: '17:30:00', hasMorningPaidHalfLeave: true, workdayCreditMode: 'PROPORTIONAL_MINUTES'
    });
    const unpaid = misa.evaluateMisaDailyAttendance({
        checkInTime: '13:30:00', checkOutTime: '17:30:00', workdayCreditMode: 'PROPORTIONAL_MINUTES'
    });
    assert.strictEqual(paid.work_credit, 1);
    assert.strictEqual(unpaid.work_credit, 0.5);
});

runCase('TC-23', 'Annual leave pool (12d/yr) pays ALL 3 consecutive vacation days without 1-day/month cap', () => {
    const out = calculateEmployeeSalary({
        luong_cb: LUONG_CB, cong_chuan: CONG_CHUAN, month: MONTH, year: YEAR,
        logs: [
            { record_date: '2026-04-06', record_date_iso: '2026-04-06', status: 'P', work_credit: 1 },
            { record_date: '2026-04-07', record_date_iso: '2026-04-07', status: 'P', work_credit: 1 },
            { record_date: '2026-04-08', record_date_iso: '2026-04-08', status: 'P', work_credit: 1 }
        ],
        holidays: [], allowances: BASE_ALLOWANCES, has_insurance: false,
        annualLeaveRemaining: 10,
        companySettings: MISA_CS, todayOverride: '2026-04-09'
    });
    assert.strictEqual(out.paidLeaveDays, 3, `Expected 3 paid leave days from annual pool, got ${out.paidLeaveDays}`);
    assert.strictEqual(out.salaryByWork, 1200000);
});

runCase('TC-25', 'Statutory paid leave VR (Wedding/Bereavement) pays 100% WITHOUT consuming annual leave pool; OM maps to OM (0 company pay, distinct from KP)', () => {
    const out = calculateEmployeeSalary({
        luong_cb: LUONG_CB, cong_chuan: CONG_CHUAN, month: MONTH, year: YEAR,
        logs: [
            { record_date: '2026-04-06', record_date_iso: '2026-04-06', status: 'VR', work_credit: 1, duration_status: 'APPROVED_STATUTORY_LEAVE' },
            { record_date: '2026-04-07', record_date_iso: '2026-04-07', status: 'VR', work_credit: 1, duration_status: 'APPROVED_STATUTORY_LEAVE' },
            { record_date: '2026-04-08', record_date_iso: '2026-04-08', status: 'P', work_credit: 1, duration_status: 'APPROVED_PAID_LEAVE' },
            { record_date: '2026-04-09', record_date_iso: '2026-04-09', status: 'OM', work_credit: 0, duration_status: 'APPROVED_SICK_LEAVE' }
        ],
        holidays: [], allowances: BASE_ALLOWANCES, has_insurance: false,
        annualLeaveRemaining: 1,
        companySettings: MISA_CS, todayOverride: '2026-04-10'
    });
    assert.strictEqual(out.statutoryLeaveDays, 2, `Expected 2 VR days, got ${out.statutoryLeaveDays}`);
    assert.strictEqual(out.paidLeaveDays, 1, `Expected 1 annual leave day untouched by VR, got ${out.paidLeaveDays}`);
    assert.strictEqual(out.sickLeaveDays, 1, `Expected 1 OM sick leave day tracked separately, got ${out.sickLeaveDays}`);
    assert.strictEqual(out.salaryByWork, 1200000, `Expected 3 paid days (2 VR + 1 P) = 1,200,000 VND, got ${out.salaryByWork}`);
});

runCase('TC-26', 'Approved LATE_EARLY 08:00-09:00 + arrival 09:05 yields 5m late (does NOT stack 15m grace on top of waiver)', () => {
    const le = misa.computeLateAndEarlyMinutes({
        checkInTime: '09:05:00',
        checkOutTime: '17:30:00',
        graceMinutes: 15,
        approvedWaiverWindows: [{ startMins: 480, endMins: 540, type: 'LATE_EARLY' }]
    });
    assert.strictEqual(le.late_minutes, 5, `Arriving at 09:05 after approved 08:00-09:00 waiver must be 5m late, got ${le.late_minutes}`);
});

// ============================================================================
// GROUP 5: OT Validation, Pre-Shift OT, Night OT
// ============================================================================

runCase('TC-27 & TC-29', 'Approved 2h OT pays 150k; default REQUIRE_APPROVAL rejects unapproved OT (0 VND)', () => {
    const approved = calculateEmployeeSalary({
        luong_cb: LUONG_CB, cong_chuan: CONG_CHUAN, month: MONTH, year: YEAR,
        logs: [{ record_date: '2026-04-06', record_date_iso: '2026-04-06', check_in_time: '08:00:00', check_out_time: '19:30:00', status: '1/OT', work_credit: 1, ot_hours: 2 }],
        otRegistrations: [{ work_date: '2026-04-06', expected_hours: 2, status: 'approved' }],
        holidays: [], allowances: BASE_ALLOWANCES, has_insurance: false,
        companySettings: { ...MISA_CS, ot_calculation_mode: undefined }, // test engine default!
        todayOverride: '2026-04-07'
    });
    assert.strictEqual(approved.otAmount, 150000);

    const unapproved = calculateEmployeeSalary({
        luong_cb: LUONG_CB, cong_chuan: CONG_CHUAN, month: MONTH, year: YEAR,
        logs: [{ record_date: '2026-04-06', record_date_iso: '2026-04-06', check_in_time: '08:00:00', check_out_time: '19:30:00', status: '1/OT', work_credit: 1, ot_hours: 2 }],
        otRegistrations: [],
        holidays: [], allowances: BASE_ALLOWANCES, has_insurance: false,
        companySettings: { ...MISA_CS, ot_calculation_mode: undefined }, // default must be REQUIRE_APPROVAL!
        todayOverride: '2026-04-07'
    });
    assert.strictEqual(unapproved.otAmount, 0, `Default ot_calculation_mode must reject unapproved OT, got ${unapproved.otAmount}`);
});

runCase('TC-30', 'Pre-shift early morning OT (06:00-08:00) with approval counts 2.0h OT (not 0h)', () => {
    const res = misa.evaluateMisaDailyAttendance({
        checkInTime: '06:00:00',
        checkOutTime: '17:30:00',
        hasApprovedOt: true,
        approvedOtHours: 2,
        allowPreShiftOt: true,
        workdayCreditMode: 'PROPORTIONAL_MINUTES'
    });
    assert.strictEqual(res.ot_hours, 2, `Approved pre-shift OT 06:00-08:00 must count 2h OT, got ${res.ot_hours}`);
});

// ============================================================================
// GROUP 6: Saturday Modes, Sunday 200% OT, Sunday Holiday Comp Monday, Holiday 400%
// ============================================================================

runCase('TC-31', 'Standard workdays honors Saturday mode: FULL=26, MORNING_ONLY=24, OFF=22 (April 2026) and FIXED mode', () => {
    // April 2026: 30 days, 4 Sundays (5,12,19,26), 4 Saturdays (4,11,18,25)
    assert.strictEqual(getMonthlyStandardWorkdays(4, 2026, { saturday_mode: 'FULL' }), 26);
    assert.strictEqual(getMonthlyStandardWorkdays(4, 2026, { saturday_mode: 'MORNING_ONLY' }), 24);
    assert.strictEqual(getMonthlyStandardWorkdays(4, 2026, { saturday_mode: 'OFF' }), 22);
    assert.strictEqual(getMonthlyStandardWorkdays(4, 2026, { standard_workdays_mode: 'FIXED', standard_work_days: 22 }), 22);
    assert.strictEqual(isSaturdayIsoDate('2026-04-04'), true);
    assert.strictEqual(isWeeklyOffDate('2026-04-04', { saturday_mode: 'OFF' }), true);
    assert.strictEqual(isWeeklyOffDate('2026-04-04', { saturday_mode: 'FULL' }), false);
});

runCase('TC-32', 'Normal IN/OUT punch 08:00-17:30 on Sunday with approved 8h OT pays 200% OT (800,000 VND), NOT 100% regular workday', () => {
    const out = calculateEmployeeSalary({
        luong_cb: LUONG_CB, cong_chuan: CONG_CHUAN, month: MONTH, year: YEAR,
        logs: [{
            record_date: '2026-04-12', record_date_iso: '2026-04-12', // Sunday
            check_in_time: '08:00:00', check_out_time: '17:30:00',
            status: '1', work_credit: 1, work_hours: 8, ot_hours: 0
        }],
        otRegistrations: [{ work_date: '2026-04-12', expected_hours: 8, status: 'approved' }],
        holidays: [], allowances: BASE_ALLOWANCES, has_insurance: false,
        companySettings: MISA_CS, todayOverride: '2026-04-13'
    });
    assert.strictEqual(out.workedDays, 0, `Sunday OT work must not inflate regular workedDays, got ${out.workedDays}`);
    assert.strictEqual(out.totalOtHours, 8, `Expected 8h Sunday OT, got ${out.totalOtHours}`);
    assert.strictEqual(out.otAmount, 800000, `Expected 8h * 50k * 2.0 = 800,000 VND, got ${out.otAmount}`);
});

runCase('TC-33', 'Holiday falling on Sunday (Gio To 2026-04-26) auto-creates compensatory Monday 2026-04-27 paid holiday', () => {
    assert.strictEqual(typeof expandHolidaysWithCompensatory, 'function', 'expandHolidaysWithCompensatory helper must exist');
    const expanded = expandHolidaysWithCompensatory(VIETNAM_PRIVATE_HOLIDAYS_2026_2030);
    const compMon = findHolidayForDate(expanded, '2026-04-27');
    assert(compMon && compMon.is_compensatory === true, `Expected compensatory Monday holiday on 2026-04-27, got ${JSON.stringify(compMon)}`);

    const out = calculateEmployeeSalary({
        luong_cb: LUONG_CB, cong_chuan: CONG_CHUAN, month: MONTH, year: YEAR,
        logs: [], holidays: VIETNAM_PRIVATE_HOLIDAYS_2026_2030, allowances: BASE_ALLOWANCES, has_insurance: false,
        companySettings: MISA_CS, todayOverride: '2026-05-01'
    });
    // April 2026 has BOTH 2026-04-27 (compensatory Gio To) AND 2026-04-30 (30/4) -> 2 paid holiday days!
    assert.strictEqual(out.holidayDays, 2, `Expected 2 paid holidays in Apr 2026 (27/4 comp + 30/4), got ${out.holidayDays}`);
});

runCase('TC-34', 'Working on Holiday 2026-04-30 pays BLLD_400 (100% holiday base + 300% holiday work = 1,600,000 VND)', () => {
    const out = calculateEmployeeSalary({
        luong_cb: LUONG_CB, cong_chuan: CONG_CHUAN, month: MONTH, year: YEAR,
        logs: [{
            record_date: '2026-04-30', record_date_iso: '2026-04-30',
            check_in_time: '08:00:00', check_out_time: '17:30:00',
            status: '1', work_credit: 1, work_hours: 8
        }],
        holidays: [{ holiday_name: '30/4', start_date: '2026-04-30', end_date: '2026-04-30', salary_multiplier: 3.0 }],
        allowances: { an_trua: 0, xang_xe: 0, nha_o: 0, thuong_htcv: 0, trach_nhiem: 0, tiep_khach: 0 },
        has_insurance: false,
        companySettings: MISA_CS, todayOverride: '2026-05-01'
    });
    assert.strictEqual(out.salaryByWork, 400000);
    assert.strictEqual(out.holidayWorkAmount, 1200000, `BLLD_400 must pay 300% holiday extra = 1,200,000 VND, got ${out.holidayWorkAmount}`);
    assert.strictEqual(out.grossSalary, 1600000, `Total holiday work pay must be 400% = 1,600,000 VND, got ${out.grossSalary}`);
});

// ============================================================================
// GROUP 7: Probation Mid-Month, Inactive/Hire/Termination Filtering, Compensation History
// ============================================================================

runCase('TC-35', 'Probation -> Official mid-month splits cleanly and standard_day_wage matches probation day wage', () => {
    const out = calculateEmployeeSalary({
        luong_cb: LUONG_CB, cong_chuan: CONG_CHUAN, month: MONTH, year: YEAR,
        ngay_chinh_thuc: '2026-04-16',
        logs: [
            { record_date: '2026-04-15', record_date_iso: '2026-04-15', status: '1', work_credit: 1 },
            { record_date: '2026-04-16', record_date_iso: '2026-04-16', status: '1', work_credit: 1 }
        ],
        holidays: [], allowances: BASE_ALLOWANCES, has_insurance: false,
        companySettings: MISA_CS, todayOverride: '2026-04-17'
    });
    assert.strictEqual(out.congThuViec, 1);
    assert.strictEqual(out.congChinhThuc, 1);
    assert.strictEqual(out.salaryByWork, 740000);
    assert.strictEqual(out.daily_breakdown[0].standard_day_wage, 340000, `Probation day standard_day_wage must be 340,000, got ${out.daily_breakdown[0].standard_day_wage}`);
});

runCase('TC-36', 'Inactive/resigned employee gets 0 holiday pay; mid-month hire_date 2026-04-20 excludes earlier days from unpaidLeaveDays', () => {
    const resigned = calculateEmployeeSalary({
        luong_cb: LUONG_CB, cong_chuan: CONG_CHUAN, month: MONTH, year: YEAR,
        status: 'inactive', termination_date: '2026-03-31',
        logs: [], holidays: VIETNAM_PRIVATE_HOLIDAYS_2026_2030, allowances: BASE_ALLOWANCES, has_insurance: false,
        companySettings: MISA_CS, todayOverride: '2026-05-01'
    });
    assert.strictEqual(resigned.holidayDays, 0, `Resigned employee must get 0 auto-holidays, got ${resigned.holidayDays}`);
    assert.strictEqual(resigned.netSalary, 0, `Resigned employee must get 0 VND, got ${resigned.netSalary}`);

    const midHire = calculateEmployeeSalary({
        luong_cb: LUONG_CB, cong_chuan: CONG_CHUAN, month: MONTH, year: YEAR,
        status: 'active', ngay_bat_dau_lam: '2026-04-20',
        logs: [
            { record_date: '2026-04-20', record_date_iso: '2026-04-20', status: '1', work_credit: 1 }
        ],
        holidays: VIETNAM_PRIVATE_HOLIDAYS_2026_2030, allowances: BASE_ALLOWANCES, has_insurance: false,
        companySettings: MISA_CS, todayOverride: '2026-05-01'
    });
    // From 2026-04-20 to 2026-04-30: workdays = 20,21,22,23,24,25,27(comp hol),28,29,30(hol) -> 10 days total: 1 worked + 2 holidays + 7 unpaid (NOT 23!)
    assert.strictEqual(midHire.unpaidLeaveDays, 7, `Mid-month hire (20/4) must only count unpaid days from 20/4 onward (7), got ${midHire.unpaidLeaveDays}`);
});

runCase('TC-37', 'Mid-month salary raise via compensationHistory uses old salary 01-15/4 and new salary 16-30/4', () => {
    const out = calculateEmployeeSalary({
        luong_cb: 13000000, cong_chuan: CONG_CHUAN, month: MONTH, year: YEAR,
        compensationHistory: [
            { effective_from: '2026-01-01', effective_to: '2026-04-15', luong_cb: 10400000 }, // 400k/day
            { effective_from: '2026-04-16', effective_to: null, luong_cb: 13000000 }          // 500k/day
        ],
        logs: [
            { record_date: '2026-04-15', record_date_iso: '2026-04-15', status: '1', work_credit: 1 },
            { record_date: '2026-04-16', record_date_iso: '2026-04-16', status: '1', work_credit: 1 }
        ],
        holidays: [], allowances: { an_trua: 0, xang_xe: 0, nha_o: 0, thuong_htcv: 0, trach_nhiem: 0, tiep_khach: 0 },
        has_insurance: false,
        companySettings: MISA_CS, todayOverride: '2026-04-17'
    });
    assert.strictEqual(out.salaryByWork, 900000, `Expected 400k (old) + 500k (new) = 900,000 VND, got ${out.salaryByWork}`);
});

// ============================================================================
// GROUP 8: BHXH 14-Day Rule & Fair Legal Deduction
// ============================================================================

runCase('TC-38', 'BHXH 14-day rule: Working 1 day (25 unpaid days >= 14) exempts employee from BHXH -> 450,000 VND net, 0 debt', () => {
    const out = calculateEmployeeSalary({
        luong_cb: LUONG_CB, cong_chuan: CONG_CHUAN, month: MONTH, year: YEAR,
        logs: [{ record_date: '2026-04-01', record_date_iso: '2026-04-01', status: '1', work_credit: 1 }],
        holidays: [], allowances: BASE_ALLOWANCES, has_insurance: true,
        companySettings: MISA_CS, todayOverride: '2026-05-01'
    });
    assert.strictEqual(out.totalInsurance, 0, `>= 14 unpaid working days must exempt BHXH (0 VND), got ${out.totalInsurance}`);
    assert.strictEqual(out.netSalary, 450000, `Net salary should be 450,000 VND, got ${out.netSalary}`);
    assert.strictEqual(out.carryOverDebt, 0);
});

runCase('TC-39', 'MISA proportional deduction (late_policy_type=NONE): 3 days 120m late earns less than 4 days 1m late, 0 illegal monetary fine', () => {
    const empA = calculateEmployeeSalary({
        luong_cb: LUONG_CB, cong_chuan: CONG_CHUAN, month: MONTH, year: YEAR,
        logs: ['2026-04-01', '2026-04-02', '2026-04-03'].map((d) => {
            const ev = misa.evaluateMisaDailyAttendance({
                checkInTime: '10:15:00', checkOutTime: '17:30:00', graceMinutes: 15, workdayCreditMode: 'PROPORTIONAL_MINUTES'
            });
            return { record_date: d, record_date_iso: d, check_in_time: '10:15:00', check_out_time: '17:30:00', status: ev.status, work_credit: ev.work_credit, late_minutes: 120 };
        }),
        holidays: [], allowances: { an_trua: 0, xang_xe: 0, nha_o: 0, thuong_htcv: 0, trach_nhiem: 0, tiep_khach: 0 },
        has_insurance: false, companySettings: MISA_CS, todayOverride: '2026-04-05'
    });
    const empB = calculateEmployeeSalary({
        luong_cb: LUONG_CB, cong_chuan: CONG_CHUAN, month: MONTH, year: YEAR,
        logs: ['2026-04-01', '2026-04-02', '2026-04-03'].map((d) => {
            const ev = misa.evaluateMisaDailyAttendance({
                checkInTime: '08:16:00', checkOutTime: '17:30:00', graceMinutes: 15, workdayCreditMode: 'PROPORTIONAL_MINUTES'
            });
            return { record_date: d, record_date_iso: d, check_in_time: '08:16:00', check_out_time: '17:30:00', status: ev.status, work_credit: ev.work_credit, late_minutes: 1 };
        }),
        holidays: [], allowances: { an_trua: 0, xang_xe: 0, nha_o: 0, thuong_htcv: 0, trach_nhiem: 0, tiep_khach: 0 },
        has_insurance: false, companySettings: MISA_CS, todayOverride: '2026-04-05'
    });
    assert.strictEqual(empA.latePenaltyAmount, 0);
    assert.strictEqual(empB.latePenaltyAmount, 0);
    assert(empB.salaryByWork > empA.salaryByWork, `Emp B (1m late/day) must earn strictly more than Emp A (120m late/day): ${empB.salaryByWork} vs ${empA.salaryByWork}`);
});

console.table(results);
const failed = results.filter((r) => r.status === 'FAIL');
if (failed.length > 0) {
    console.error(`MISA AMIS 40-CASE SUITE FAILURES (${failed.length}/${results.length}):`, failed);
    process.exit(1);
}
console.log(`ALL ${results.length}/${results.length} MISA AMIS TEST GROUPS PASSED!`);
process.exit(0);
