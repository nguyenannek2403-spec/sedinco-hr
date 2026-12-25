/**
 * Thuật toán tính lương chuẩn (Sedinco HR Payroll Calculation Engine)
 * Đã xác minh qua bộ test tự động TC-PAY-01 đến TC-PAY-08 & V71 2-shift / Early Penalty / Request Effects
 */

const {
    calculateDailyEarnedAmount,
    buildDailyAttendanceNote,
    formatViDateWithWeekday,
    computeLateAndEarlyMinutes,
    settleForgotCheckOut,
    buildApprovedRequestEffectsByDate,
    parseTimeToMinutes,
    computeNightOverlapMinutes
} = require('./misaWorkdayEngine');
const {
    getDaysInMonth,
    getMonthlyStandardWorkdays,
    isSundayIsoDate,
    isWeeklyOffDate,
    getDayExpectedCredit,
    normalizePureIsoDate,
    getVietnamDateString
} = require('./timeHelper');
const {
    findHolidayForDate,
    expandHolidaysWithCompensatory,
    buildHolidayDateMap
} = require('./vnHolidaysCatalog');

const ALLOWANCE_DEFINITIONS = [
    { key: 'an_trua', label: 'Phụ cấp ăn trưa' },
    { key: 'xang_xe', label: 'Phụ cấp xăng xe' },
    { key: 'nha_o', label: 'Phụ cấp nhà ở' },
    { key: 'thuong_htcv', label: 'Thưởng hoàn thành công việc' },
    { key: 'trach_nhiem', label: 'Phụ cấp trách nhiệm' },
    { key: 'tiep_khach', label: 'Phụ cấp điện thoại / tiếp khách' }
];

function formatViMultiplier(m) {
    const n = Math.round((Number(m) || 3) * 100) / 100;
    return String(n).replace('.', ',');
}

function parseEmployeeCustomAllowances(emp) {
    if (!emp || emp.custom_allowances === undefined || emp.custom_allowances === null) return null;
    if (Array.isArray(emp.custom_allowances)) return emp.custom_allowances;
    if (typeof emp.custom_allowances === 'string' && emp.custom_allowances.trim()) {
        try {
            const parsed = JSON.parse(emp.custom_allowances);
            return Array.isArray(parsed) ? parsed : null;
        } catch {
            return null;
        }
    }
    return null;
}

function getMonthDateBounds(month, year) {
    const m = parseInt(month, 10);
    const y = parseInt(year, 10);
    const mm = String(m).padStart(2, '0');
    const startDateStr = `${y}-${mm}-01`;
    const nextM = m === 12 ? 1 : m + 1;
    const nextY = m === 12 ? y + 1 : y;
    const endDateStr = `${nextY}-${String(nextM).padStart(2, '0')}-01`;
    const daysInM = getDaysInMonth(m, y);
    const monthEndInclusive = `${y}-${mm}-${String(daysInM).padStart(2, '0')}`;
    return { startDateStr, endDateStr, monthEndInclusive };
}

function normalizeSettingHHMM(val, fallback) {
    if (!val || typeof val !== 'string') return fallback;
    const m = val.trim().match(/^(\d{1,2}):(\d{2})/);
    if (!m) return fallback;
    const hh = Math.min(23, Math.max(0, parseInt(m[1], 10)));
    return `${String(hh).padStart(2, '0')}:${m[2]}`;
}

function buildDailyStatusLabelVi({ status, workCredit = 0, isSunday = false } = {}) {
    const st = String(status || '').trim().toUpperCase();
    const credit = Number(workCredit) || 0;
    if (st === 'WORKING') return 'Đang làm việc';
    if (st === 'L' || st === 'HOLIDAY') return 'Nghỉ lễ hưởng lương';
    if (st === 'VR' || st === 'STATUTORY_LEAVE') return 'Nghỉ chế độ hưởng lương (VR)';
    if (st === 'OM' || st === 'SICK_LEAVE') return 'Nghỉ ốm BHXH (OM)';
    if (st === 'TS' || st === 'MATERNITY') return 'Nghỉ thai sản BHXH (TS)';
    if (st === 'P' || st === 'PAID_LEAVE') return 'Nghỉ phép có lương';
    if (st === 'KL' || st === 'KP' || st === 'V' || st === 'ABSENT' || st === '0') {
        return isSunday ? 'Chủ nhật' : 'Nghỉ không lương';
    }
    if (st === 'OT') {
        if (credit >= 1) return 'Đủ 1 công';
        if (credit === 0.5) return 'Làm nửa công (0,5)';
        return isSunday ? 'Chủ nhật' : 'Tăng ca OT';
    }
    if (st === '1/OT' || st === '1' || st === 'FULL' || st === 'PRESENT' || credit >= 1) {
        return 'Đủ 1 công';
    }
    if (st === '0.5' || st === 'HALF' || credit === 0.5) {
        return 'Làm nửa công (0,5)';
    }
    if (credit > 0 && credit < 1) {
        return `Làm ${String(credit).replace('.', ',')} công`;
    }
    return isSunday ? 'Chủ nhật' : 'Nghỉ không lương';
}

function resolveShiftLabelVi({
    effectiveStatus = '',
    effectiveDurStatus = '',
    appliedDayCredit = 0,
    workedDayCredit = 0,
    paidLeaveCredit = 0,
    morningWorkedMins = 0,
    afternoonWorkedMins = 0,
    isSunday = false,
    isHoliday = false,
    isWorkingInProgress = false
} = {}) {
    const st = String(effectiveStatus || '').trim().toUpperCase();
    const dur = String(effectiveDurStatus || '').trim().toUpperCase();
    if (isWorkingInProgress || st === 'WORKING' || dur === 'WORKING_IN_PROGRESS') return 'Đang làm việc';
    if (dur === 'INCOMPLETE_MISSING_CHECKOUT') return 'Thiếu giờ ra';
    if (dur === 'FORGOT_CHECKOUT_MORNING') return 'Quên chấm công ra';
    if (dur === 'FORGOT_CHECKOUT_AFTERNOON') return 'Quên chấm công ra ca chiều';
    if (st === 'L' || (isHoliday && st !== '1' && st !== '1/OT' && st !== '0.5' && st !== 'OT')) return 'Nghỉ lễ';
    if (st === 'VR' || dur === 'APPROVED_STATUTORY_LEAVE') return 'Nghỉ việc riêng hưởng lương';
    if (st === 'OM' || st === 'TS' || dur === 'APPROVED_SICK_LEAVE') return 'Nghỉ ốm / BHXH';
    if (st === 'P' || (paidLeaveCredit > 0 && workedDayCredit === 0)) return 'Nghỉ phép có lương';
    if (['KP', 'KL', 'V', 'ABSENT'].includes(st)) return isSunday ? 'Chủ nhật' : 'Nghỉ không lương';
    if (isSunday && appliedDayCredit === 0) return 'Chủ nhật';
    if (appliedDayCredit >= 1 || dur === 'FULL_DAY' || dur === 'AUTO_ACCOUNTANT' || dur === 'ADMIN_ADJUSTED_FULL') return 'Cả ngày';
    if (dur === 'MORNING_ONLY') return 'Ca sáng';
    if (dur === 'AFTERNOON_ONLY') return 'Ca chiều';
    if (appliedDayCredit === 0.5) {
        if (morningWorkedMins >= 120 && afternoonWorkedMins < 120) return 'Ca sáng';
        if (afternoonWorkedMins >= 120 && morningWorkedMins < 120) return 'Ca chiều';
        return 'Nửa công';
    }
    if (appliedDayCredit > 0 && appliedDayCredit < 1) return 'Làm theo giờ';
    if (st === 'OT' && appliedDayCredit === 0) return isSunday ? 'Chủ nhật' : 'Tăng ca OT';
    return isSunday ? 'Chủ nhật' : 'Chưa đủ công';
}

function reconcileDailyRoundingDelta(rows, field, targetTotal) {
    if (!Array.isArray(rows) || rows.length === 0) return;
    const sum = rows.reduce((acc, row) => acc + (Number(row[field]) || 0), 0);
    const delta = Math.round(targetTotal) - sum;
    if (delta === 0) return;
    for (let i = rows.length - 1; i >= 0; i--) {
        if ((Number(rows[i][field]) || 0) > 0) {
            rows[i][field] = Math.max(0, (Number(rows[i][field]) || 0) + delta);
            if (field === 'daily_base_amount') {
                rows[i].gross_day_wage = rows[i][field];
                if (Number(rows[i].earned_units) === 0.5 && !rows[i].holiday_name && !rows[i].is_sunday) {
                    rows[i].half_day_deduction = Math.max(0, (Number(rows[i].standard_day_wage) || 0) - rows[i][field]);
                }
            } else if (field === 'daily_penalty_amount') {
                rows[i].late_penalty_amount = rows[i][field];
            }
            const net =
                (Number(rows[i].daily_base_amount) || 0) +
                (Number(rows[i].daily_holiday_amount) || 0) +
                (Number(rows[i].daily_ot_amount) || 0) +
                (Number(rows[i].daily_night_bonus_amount) || 0) -
                (Number(rows[i].daily_penalty_amount) || 0) -
                (Number(rows[i].early_penalty_amount) || 0);
            rows[i].net_day_income = net;
            rows[i].daily_earned_amount = net;
            break;
        }
    }
}

function createEmptyEffect() {
    return {
        hasMorningPaidHalfLeave: false,
        hasAfternoonPaidHalfLeave: false,
        hasFullPaidLeave: false,
        hasFullStatutoryLeave: false,
        hasSickLeave: false,
        hasApprovedUnpaidHalfMorning: false,
        hasApprovedUnpaidHalfAfternoon: false,
        hasFullUnpaidLeave: false,
        hasBusinessTrip: false,
        hasMorningBusinessTrip: false,
        hasAfternoonBusinessTrip: false,
        otHours: 0,
        waiverWindows: [],
        compensationRequests: [],
        linkedRequests: []
    };
}

function resolveDailySalaryRate(isoDate, defaultBase, compensationHistory = []) {
    if (!isoDate || !Array.isArray(compensationHistory) || compensationHistory.length === 0) {
        return defaultBase;
    }
    // Chọn mốc diễn biến lương mới nhất có effective_from <= isoDate và (effective_to IS NULL hoặc effective_to >= isoDate)
    let matched = null;
    for (const row of compensationHistory) {
        if (!row) continue;
        const fromIso = normalizePureIsoDate(row.effective_from);
        const toIso = row.effective_to ? normalizePureIsoDate(row.effective_to) : null;
        if (!fromIso) continue;
        if (isoDate >= fromIso && (!toIso || isoDate <= toIso)) {
            if (!matched || fromIso >= matched.fromIso) {
                matched = { fromIso, luong_cb: Number(row.luong_cb) };
            }
        }
    }
    return matched && Number.isFinite(matched.luong_cb) && matched.luong_cb >= 0
        ? matched.luong_cb
        : defaultBase;
}

function calculateEmployeeSalary({
    luong_cb,
    cong_chuan = null,
    month = null,
    year = null,
    ngay_bat_dau_lam = null,
    termination_date = null,
    ngay_chinh_thuc,
    status = 'active',
    chuc_danh = '',
    shift_type = 'FULL_DAY',
    custom_start_time = null,
    custom_end_time = null,
    logs = [],
    holidays = [],
    allowances = {},
    custom_allowances = null,
    has_insurance = true,
    otRegistrations = null,
    approvedRequests = [],
    annualLeaveRemaining = null,
    compensationHistory = [],
    carryOverAdjustments = [],
    companySettings = {},
    bonusAmount = 0,
    penaltyAmount = 0,
    advanceDeduction = 0,
    todayOverride = null
}) {
    const luongCb = Number(luong_cb) || 0;
    const hasExplicitPeriod = Boolean(month && year);
    const congChuan = hasExplicitPeriod
        ? getMonthlyStandardWorkdays(month, year, companySettings)
        : (Number(cong_chuan) || getMonthlyStandardWorkdays(null, null, companySettings));
    const parseSettingRate = (val, fallback) => {
        if (val === undefined || val === null || val === '') return fallback;
        const n = Number(String(val).trim().replace(',', '.'));
        return Number.isFinite(n) && n >= 0 ? n : fallback;
    };
    const probationPercent = parseSettingRate(companySettings.probation_salary_percent, 85);
    const probationRatio = probationPercent / 100;
    const otWeekday = parseSettingRate(companySettings.ot_rate_weekday, 1.5);
    const otWeekend = parseSettingRate(companySettings.ot_rate_weekend, 2.0);
    const otHoliday = parseSettingRate(companySettings.ot_rate_holiday, 3.0);
    const customOtHourly = parseSettingRate(companySettings.custom_ot_hourly_rate, 0);
    const insuranceRatePercent = parseSettingRate(companySettings.insurance_rate, 10.5);
    const insuranceRatio = insuranceRatePercent / 100;
    const bhxhMinUnpaidExemptDays = parseSettingRate(companySettings.bhxh_min_unpaid_exempt_days, 14);
    const nightShiftBonusPercent = parseSettingRate(companySettings.night_shift_bonus_percent, 30);

    // Chế độ phép có lương: ANNUAL_POOL (chuẩn MISA AMIS 12 ngày/năm) vs MONTHLY_CAP (cũ)
    const explicitLeaveMode = companySettings.leave_quota_mode
        ? String(companySettings.leave_quota_mode).trim().toUpperCase()
        : null;
    const leaveQuotaMode = explicitLeaveMode === 'MONTHLY_CAP'
        ? 'MONTHLY_CAP'
        : (explicitLeaveMode === 'ANNUAL_POOL' || annualLeaveRemaining !== null
            ? 'ANNUAL_POOL'
            : (companySettings.monthly_paid_leave_limit !== undefined && companySettings.monthly_paid_leave_limit !== null
                ? 'MONTHLY_CAP'
                : 'ANNUAL_POOL'));

    const rawMonthlyLeaveLimit = companySettings.monthly_paid_leave_limit;
    const monthlyPaidLeaveLimit = (rawMonthlyLeaveLimit !== undefined && rawMonthlyLeaveLimit !== null && rawMonthlyLeaveLimit !== '')
        ? Math.max(0, Math.min(31, Number(rawMonthlyLeaveLimit) || 0))
        : 1;
    const effectivePaidLeaveCap = leaveQuotaMode === 'ANNUAL_POOL'
        ? Math.max(0, Number(annualLeaveRemaining ?? companySettings.annual_leave_quota ?? 12))
        : monthlyPaidLeaveLimit;

    const holidayWorkPayMode = String(companySettings.holiday_work_pay_mode || 'BLLD_400').trim().toUpperCase();
    const graceMode = String(companySettings.grace_mode || 'DEDUCT_GRACE').trim().toUpperCase();
    const earlyGraceMinutes = Math.max(0, Number(companySettings.early_grace_minutes) || 0);
    const allowFlexibleMakeup = Boolean(companySettings.allow_flexible_makeup);

    const workStartStr = normalizeSettingHHMM(companySettings.work_start, '08:00');
    const lunchStartStr = normalizeSettingHHMM(companySettings.lunch_start, '12:00');
    const lunchEndStr = normalizeSettingHHMM(companySettings.lunch_end, '13:30');
    const workEndStr = normalizeSettingHHMM(companySettings.work_end, '17:30');
    const graceMinutes = (companySettings.grace_period_minutes !== undefined && companySettings.grace_period_minutes !== null)
        ? Math.max(0, Number(companySettings.grace_period_minutes) || 0)
        : 15;
    const earlyPenaltyPerMinute = Math.max(0, parseSettingRate(companySettings.early_penalty_per_minute, 0));

    let warning = null;
    const isProbationProfile = (status === 'probation' || String(chuc_danh).toLowerCase().includes('thử việc'));
    if (isProbationProfile && !ngay_chinh_thuc) {
        warning = 'CẢNH BÁO: Nhân viên đang ở trạng thái thử việc nhưng thiếu ngày chính thức (ngay_chinh_thuc). Hệ thống đang tính 100% lương theo mặc định!';
    }

    const ngayChinhThucIso = ngay_chinh_thuc ? normalizePureIsoDate(ngay_chinh_thuc) : null;
    const hireDateIso = ngay_bat_dau_lam ? normalizePureIsoDate(ngay_bat_dau_lam) : null;
    const termDateIso = termination_date ? normalizePureIsoDate(termination_date) : null;
    const isInactiveStatus = String(status || 'active').trim().toLowerCase() === 'inactive';

    const isEmployedOnDate = (iso) => {
        if (!iso) return !isInactiveStatus;
        if (isInactiveStatus && !termDateIso) return false;
        if (hireDateIso && iso < hireDateIso) return false;
        if (termDateIso && iso > termDateIso) return false;
        return true;
    };

    let rangeStartIso = null;
    let rangeEndIso = null;
    if (month && year) {
        const mm = String(month).padStart(2, '0');
        rangeStartIso = `${year}-${mm}-01`;
        rangeEndIso = `${year}-${mm}-${String(getDaysInMonth(month, year)).padStart(2, '0')}`;
    }

    // Tự động mở rộng ngày lễ trùng Chủ Nhật / ngày nghỉ tuần sang Thứ 2 nghỉ bù (Điều 111.3 BLLĐ 2019)
    const expandedHolidays = expandHolidaysWithCompensatory(Array.isArray(holidays) ? holidays : [], companySettings);
    const monthHolidayMap = (month && year)
        ? buildHolidayDateMap(Array.isArray(holidays) ? holidays : [], month, year, companySettings)
        : {};

    const effectsByDate = buildApprovedRequestEffectsByDate({
        requests: Array.isArray(approvedRequests) ? approvedRequests : [],
        rangeStartIso,
        rangeEndIso,
        workStartStr,
        lunchStartStr,
        lunchEndStr,
        workEndStr
    });

    const approvedOtByIso = new Map();
    if (Array.isArray(otRegistrations)) {
        for (const r of otRegistrations) {
            if (r && r.status === 'approved') {
                const rIso = normalizePureIsoDate(r.work_date);
                if (rIso && !approvedOtByIso.has(rIso)) {
                    approvedOtByIso.set(rIso, r);
                }
            }
        }
    }
    for (const [iso, eff] of effectsByDate.entries()) {
        if (eff.otHours > 0 && !approvedOtByIso.has(iso)) {
            approvedOtByIso.set(iso, { work_date: iso, expected_hours: eff.otHours, status: 'approved' });
        }
    }

    let congThuViec = 0;
    let congChinhThuc = 0;
    let rawSalaryByWork = 0;
    let tienLamNgayLe = 0;
    let congLamNgayLe = 0;
    let tienOt = 0;
    let tienLamDem = 0;
    let totalLateMinutes = 0;
    let totalEarlyMinutes = 0;
    let lateOccurrences = 0;
    let workedDays = 0;
    let paidLeaveDays = 0;
    let statutoryLeaveDays = 0;
    let sickLeaveDays = 0;
    let unpaidLoggedDays = 0;
    let holidayDays = 0;
    let totalOtHours = 0;
    let totalEarlyPenaltyAmount = 0;
    const daily_breakdown = [];

    // Chính sách đi trễ chuẩn hóa (MISA AMIS Smart Policy — mặc định NONE để tuân thủ Điều 127 BLLĐ 2019)
    const validLatePolicies = ['NONE', 'PER_MINUTE', 'PER_OCCURRENCE', 'DEDUCT_WORKDAY'];
    const rawPolicy = String(companySettings.late_policy_type || 'NONE').toUpperCase();
    const latePolicyType = validLatePolicies.includes(rawPolicy) ? rawPolicy : 'NONE';
    const freeLateOccurrences = companySettings.free_late_occurrences !== undefined && companySettings.free_late_occurrences !== null
        ? Math.max(0, Math.round(Number(companySettings.free_late_occurrences)))
        : 0;
    const perMinRate = Math.max(
        0,
        Number(
            companySettings.late_penalty_per_minute !== undefined && companySettings.late_penalty_per_minute !== null
                ? companySettings.late_penalty_per_minute
                : (companySettings.penalty_per_minute ?? 0)
        ) || 0
    );
    const perOccurrenceAmount = Math.max(
        0,
        Number(
            companySettings.late_penalty_amount !== undefined && companySettings.late_penalty_amount !== null
                ? companySettings.late_penalty_amount
                : (companySettings.penalty_fixed_block ?? 0)
        ) || 0
    );
    const maxLateHalfDay = Math.max(
        1,
        Math.round(Number(companySettings.max_late_minutes_for_half_day ?? 60) || 60)
    );
    const rawProbAllow = companySettings.probation_allowance_full;
    const probationAllowanceFull = (rawProbAllow === undefined || rawProbAllow === null)
        ? true
        : !(rawProbAllow === false || rawProbAllow === 0 || String(rawProbAllow) === '0' || String(rawProbAllow).toLowerCase() === 'false');
    // Chuẩn MISA AMIS: Mặc định REQUIRE_APPROVAL (bắt buộc có đơn duyệt OT mới trả tiền)
    const validOtModes = ['APPROVED_OR_AUTO', 'REQUIRE_APPROVAL', 'AUTO_ACTUAL'];
    const rawOtMode = String(companySettings.ot_calculation_mode || 'REQUIRE_APPROVAL').trim().toUpperCase();
    const otCalculationMode = validOtModes.includes(rawOtMode) ? rawOtMode : 'REQUIRE_APPROVAL';
    const rawFreeExemptsHalfDay = companySettings.free_late_exempts_halfday;
    const freeLateExemptsHalfday = Boolean(
        rawFreeExemptsHalfDay === true ||
        rawFreeExemptsHalfDay === 1 ||
        String(rawFreeExemptsHalfDay) === '1' ||
        String(rawFreeExemptsHalfDay).toLowerCase() === 'true'
    );
    const validNegPolicies = ['CLAMP_ZERO', 'SHOW_NEGATIVE'];
    const rawNegPolicy = String(companySettings.negative_salary_policy || 'CLAMP_ZERO').trim().toUpperCase();
    const negativeSalaryPolicy = validNegPolicies.includes(rawNegPolicy) ? rawNegPolicy : 'CLAMP_ZERO';
    let billableLateMinutes = 0;
    let billableLateOccurrences = 0;
    const seenIsoDates = new Set();
    const todayVnIso = todayOverride || companySettings?.today_vn_override || getVietnamDateString(new Date());

    const sortedLogs = Array.isArray(logs)
        ? [...logs].sort((a, b) => {
            const isoA = normalizePureIsoDate(a.record_date_iso || a.record_date) || String(a.record_date || '');
            const isoB = normalizePureIsoDate(b.record_date_iso || b.record_date) || String(b.record_date || '');
            return isoA.localeCompare(isoB);
        })
        : [];

    const processDayRow = (log) => {
        const cleanIsoDate = normalizePureIsoDate(log.record_date_iso || log.record_date);
        const rawLogStatusUpper = String(log.status || '').trim().toUpperCase();
        const rawDurStatusUpper = String(log.duration_status || '').trim().toUpperCase();
        const isAdminAdjustedRecord =
            rawDurStatusUpper.startsWith('ADMIN_ADJUSTED') ||
            rawDurStatusUpper.startsWith('MANUAL') ||
            rawDurStatusUpper === 'AUTO_ACCOUNTANT' ||
            Boolean(log.proxy_by && String(log.proxy_by).trim());

        // V65 Guardrail: Không bao giờ tự chấm Nghỉ không lương cho ngày hôm nay (cleanIsoDate >= todayVnIso) nếu chưa hết ngày và không phải Admin chỉnh tay
        if (
            cleanIsoDate &&
            cleanIsoDate >= todayVnIso &&
            ['0', 'KP', 'KL', 'V', 'ABSENT'].includes(rawLogStatusUpper) &&
            !isAdminAdjustedRecord &&
            !log.check_in_time
        ) {
            return;
        }
        if (cleanIsoDate) seenIsoDates.add(cleanIsoDate);
        const logDate = cleanIsoDate ? new Date(`${cleanIsoDate}T00:00:00+07:00`) : new Date(log.record_date);
        const eff = (cleanIsoDate && effectsByDate.get(cleanIsoDate)) || createEmptyEffect();

        const isSunday = cleanIsoDate ? isSundayIsoDate(cleanIsoDate) : (log.dow === 1);
        const isWeeklyOff = cleanIsoDate ? isWeeklyOffDate(cleanIsoDate, companySettings) : isSunday;
        const matchedHoliday = (cleanIsoDate && monthHolidayMap[cleanIsoDate])
            || findHolidayForDate(expandedHolidays, cleanIsoDate || logDate);
        const isHoliday = Boolean(matchedHoliday);
        const holidayMultiplier = isHoliday
            ? Math.max(1, Number(matchedHoliday?.salary_multiplier ?? matchedHoliday?.multiplier ?? otHoliday ?? 3.0) || 3.0)
            : 0;

        const dayLuongCb = resolveDailySalaryRate(cleanIsoDate, luongCb, compensationHistory);
        const isProbation = Boolean(ngayChinhThucIso && cleanIsoDate && (cleanIsoDate < ngayChinhThucIso));
        const effectiveDailyRate = isProbation
            ? ((dayLuongCb / congChuan) * probationRatio)
            : (dayLuongCb / congChuan);
        const unitDailyRateForDay = (!probationAllowanceFull && isProbation)
            ? ((dayLuongCb / congChuan) * probationRatio)
            : (dayLuongCb / congChuan);
        const standardDayWage = Math.round(effectiveDailyRate);
        const dayLuong1Gio = customOtHourly > 0 ? customOtHourly : ((dayLuongCb / congChuan) / 8);

        const isExplicitForgotStatus =
            rawDurStatusUpper === 'INCOMPLETE_MISSING_CHECKOUT' ||
            rawDurStatusUpper === 'FORGOT_CHECKOUT_MORNING' ||
            rawDurStatusUpper === 'FORGOT_CHECKOUT_AFTERNOON';
        const isWorkingInProgress = Boolean(
            cleanIsoDate &&
            cleanIsoDate >= todayVnIso &&
            !isExplicitForgotStatus &&
            !isAdminAdjustedRecord &&
            !['P', 'VR', 'OM', 'TS', 'L', 'KP', 'V', 'OT'].includes(rawLogStatusUpper) &&
            (
                rawLogStatusUpper === 'WORKING' ||
                rawDurStatusUpper === 'WORKING_IN_PROGRESS' ||
                (log.check_in_time && !log.check_out_time)
            )
        );
        const isPastForgotCheckout = Boolean(
            cleanIsoDate &&
            (isExplicitForgotStatus || cleanIsoDate < todayVnIso) &&
            !isAdminAdjustedRecord &&
            !['P', 'VR', 'OM', 'TS', 'L', 'KP', 'KL', 'V', 'OT', '1/OT'].includes(rawLogStatusUpper) &&
            log.check_in_time &&
            !log.check_out_time
        );

        const isAdminAdjustedFull = rawDurStatusUpper === 'ADMIN_ADJUSTED_FULL';
        const effectiveShiftCode = log.shift_type || shift_type || 'FULL_DAY';
        const empCustomStart = custom_start_time ? normalizeSettingHHMM(String(custom_start_time), null) : null;
        const empCustomEnd = custom_end_time ? normalizeSettingHHMM(String(custom_end_time), null) : null;
        const hasExplicitCreditPre = log.work_credit !== undefined && log.work_credit !== null && log.work_credit !== '';
        const effectiveForgotPolicy = companySettings.forgot_checkout_policy
            ? String(companySettings.forgot_checkout_policy).trim().toUpperCase()
            : ((rawDurStatusUpper === 'FORGOT_CHECKOUT_MORNING' && hasExplicitCreditPre && Number(log.work_credit) > 0)
                ? 'LEGACY_MORNING_HALF'
                : 'INCOMPLETE_ZERO');

        let forgotSettlement = null;
        let lateMins = 0;
        let earlyMins = 0;

        if (
            isAdminAdjustedFull ||
            rawDurStatusUpper === 'ADMIN_ADJUSTED_HALF' ||
            rawDurStatusUpper === 'ADMIN_ADJUSTED_ABSENT' ||
            rawDurStatusUpper === 'AUTO_ACCOUNTANT'
        ) {
            lateMins = 0;
            earlyMins = 0;
        } else if (isPastForgotCheckout) {
            forgotSettlement = settleForgotCheckOut({
                checkInTime: log.check_in_time,
                workStartStr,
                lunchStartStr,
                lunchEndStr,
                workEndStr,
                shiftCode: effectiveShiftCode,
                customStartStr: empCustomStart,
                customEndStr: empCustomEnd,
                graceMinutes,
                graceMode,
                forgotCheckoutPolicy: effectiveForgotPolicy,
                approvedWaiverWindows: eff.waiverWindows,
                existingLateMinutes: log.late_minutes,
                hasMorningPaidLeave: eff.hasMorningPaidHalfLeave,
                hasAfternoonPaidLeave: eff.hasAfternoonPaidHalfLeave,
                hasMorningUnpaidLeave: eff.hasApprovedUnpaidHalfMorning,
                hasAfternoonUnpaidLeave: eff.hasApprovedUnpaidHalfAfternoon,
                hasMorningBusinessTrip: eff.hasMorningBusinessTrip,
                hasAfternoonBusinessTrip: eff.hasAfternoonBusinessTrip
            });
            lateMins = forgotSettlement.late_minutes;
            earlyMins = 0;
        } else if (log.check_in_time) {
            const leRes = computeLateAndEarlyMinutes({
                checkInTime: log.check_in_time,
                checkOutTime: log.check_out_time || null,
                morningStartStr: workStartStr,
                morningEndStr: lunchStartStr,
                afternoonStartStr: lunchEndStr,
                afternoonEndStr: workEndStr,
                shiftCode: effectiveShiftCode,
                customStartStr: empCustomStart,
                customEndStr: empCustomEnd,
                graceMinutes,
                earlyGraceMinutes,
                graceMode,
                allowFlexibleMakeup,
                approvedWaiverWindows: eff.waiverWindows,
                hasMorningPaidLeave: eff.hasMorningPaidHalfLeave,
                hasAfternoonPaidLeave: eff.hasAfternoonPaidHalfLeave,
                hasMorningLeave: eff.hasApprovedUnpaidHalfMorning,
                hasAfternoonLeave: eff.hasApprovedUnpaidHalfAfternoon,
                hasMorningBusinessTrip: eff.hasMorningBusinessTrip,
                hasAfternoonBusinessTrip: eff.hasAfternoonBusinessTrip
            });
            lateMins = leRes.late_minutes;
            earlyMins = log.check_out_time ? leRes.early_leave_minutes : 0;
        } else {
            lateMins = Math.max(0, Number(log.late_minutes) || 0);
            earlyMins = Math.max(0, Number(log.early_leave_minutes) || 0);
        }

        let isExcessiveLateHalfDay = false;
        let dailyPenaltyAmount = 0;
        let dailyPenaltyReason = null;
        if (lateMins > 0) {
            totalLateMinutes += lateMins;
            lateOccurrences += 1;
            const withinFreeQuota = lateOccurrences <= freeLateOccurrences;
            if (!withinFreeQuota) {
                billableLateOccurrences += 1;
                billableLateMinutes += lateMins;
                if (latePolicyType === 'PER_MINUTE' && perMinRate > 0) {
                    dailyPenaltyAmount = Math.round(lateMins * perMinRate);
                    dailyPenaltyReason = `Đi muộn ${lateMins} phút`;
                } else if (latePolicyType === 'PER_OCCURRENCE' && perOccurrenceAmount > 0) {
                    dailyPenaltyAmount = Math.round(perOccurrenceAmount);
                    dailyPenaltyReason = `Đi muộn ${lateMins} phút (quá ${freeLateOccurrences} lần miễn)`;
                }
            }
            if (latePolicyType === 'DEDUCT_WORKDAY' && lateMins > maxLateHalfDay) {
                if (!withinFreeQuota || !freeLateExemptsHalfday) {
                    isExcessiveLateHalfDay = true;
                }
            }
        }

        const dailyEarlyPenaltyAmount = (earlyPenaltyPerMinute > 0 && earlyMins > 0)
            ? Math.round(earlyMins * earlyPenaltyPerMinute)
            : 0;
        totalEarlyMinutes += earlyMins;
        totalEarlyPenaltyAmount += dailyEarlyPenaltyAmount;

        const dayCredit = (unit) => (isExcessiveLateHalfDay && unit > 0.5 ? 0.5 : unit);
        const hasExplicitCredit = log.work_credit !== undefined && log.work_credit !== null && log.work_credit !== '';

        let workedDayCreditForRow = 0;
        let paidLeaveCreditForRow = 0;
        let appliedDayCredit = 0;
        let appliedOtHours = 0;
        let dailyOtMultiplier = 0;
        let dailyOtAmount = 0;
        let dailyHolidayWorkCredit = 0;
        let dailyHolidayAmount = 0;
        let dailyNightBonusAmount = 0;

        let effectiveStatus = log.status;
        let effectiveDurStatus = log.duration_status || null;
        let customAttendanceNote = null;

        const matchedReg = cleanIsoDate ? (approvedOtByIso.get(cleanIsoDate) || null) : null;
        const resolveAllowedOtHours = (rawHrs) => {
            if (otCalculationMode === 'REQUIRE_APPROVAL') {
                return matchedReg ? Math.min(rawHrs, Number(matchedReg.expected_hours)) : 0;
            }
            if (otCalculationMode === 'APPROVED_OR_AUTO' && matchedReg) {
                return Math.min(rawHrs, Number(matchedReg.expected_hours));
            }
            return rawHrs;
        };
        const otBaseHourly = (!probationAllowanceFull && isProbation && customOtHourly <= 0)
            ? (dayLuong1Gio * probationRatio)
            : dayLuong1Gio;

        const resolveHolidayExtraFactor = (mult, onWeeklyOff) => {
            // Điều 98.1.c BLLĐ 2019 (BLLD_400): NV lương tháng đi làm ngày lễ trong ngày làm việc hưởng
            // 100% lương ngày lễ sẵn có + 300% lương làm thêm ngày lễ = 400% tổng.
            if (holidayWorkPayMode === 'BLLD_400' && !onWeeklyOff) {
                return Math.max(0, mult);
            }
            return Math.max(0, mult - 1);
        };

        const consumePaidLeaveQuota = (requestedUnits) => {
            if (requestedUnits <= 0 || isWeeklyOff) return 0;
            const remainCap = Math.max(0, Number((effectivePaidLeaveCap - paidLeaveDays).toFixed(2)));
            const granted = Math.min(requestedUnits, remainCap);
            paidLeaveDays += granted;
            return granted;
        };

        if (isWorkingInProgress) {
            effectiveStatus = 'WORKING';
            effectiveDurStatus = 'WORKING_IN_PROGRESS';
            workedDayCreditForRow = 0;
            const requestedPaid = eff.hasFullPaidLeave
                ? 1
                : ((eff.hasMorningPaidHalfLeave ? 0.5 : 0) + (eff.hasAfternoonPaidHalfLeave ? 0.5 : 0));
            paidLeaveCreditForRow = consumePaidLeaveQuota(requestedPaid);
            appliedDayCredit = paidLeaveCreditForRow;
            if (paidLeaveCreditForRow > 0) {
                if (isProbation) congThuViec += paidLeaveCreditForRow; else congChinhThuc += paidLeaveCreditForRow;
            }
            customAttendanceNote = 'Đang trong ca làm việc';
        } else if (isPastForgotCheckout && forgotSettlement) {
            effectiveDurStatus = forgotSettlement.duration_status;
            const rawWorked = forgotSettlement.worked_credit;
            const requestedPaid = (eff.hasMorningPaidHalfLeave ? 0.5 : 0) + (eff.hasAfternoonPaidHalfLeave ? 0.5 : 0);
            paidLeaveCreditForRow = consumePaidLeaveQuota(requestedPaid);
            workedDayCreditForRow = dayCredit(rawWorked);

            if (!isHoliday) {
                appliedDayCredit = Math.min(1, workedDayCreditForRow + paidLeaveCreditForRow);
                workedDays += workedDayCreditForRow;
                if (isProbation) congThuViec += appliedDayCredit; else congChinhThuc += appliedDayCredit;
                if (appliedDayCredit === 0 && !isWeeklyOff) unpaidLoggedDays += 1;
            } else {
                appliedDayCredit = !isWeeklyOff ? Math.max(1, Math.min(1, workedDayCreditForRow + paidLeaveCreditForRow)) : Math.min(1, workedDayCreditForRow + paidLeaveCreditForRow);
                workedDays += workedDayCreditForRow;
                if (!isWeeklyOff) {
                    holidayDays += Math.max(0, 1 - workedDayCreditForRow - paidLeaveCreditForRow);
                }
                if (isProbation) congThuViec += appliedDayCredit; else congChinhThuc += appliedDayCredit;
                if (workedDayCreditForRow > 0) {
                    dailyHolidayWorkCredit = workedDayCreditForRow;
                    congLamNgayLe += workedDayCreditForRow;
                    const rawHolExtra = resolveHolidayExtraFactor(holidayMultiplier, isWeeklyOff) * workedDayCreditForRow * effectiveDailyRate;
                    tienLamNgayLe += rawHolExtra;
                    dailyHolidayAmount = Math.round(rawHolExtra);
                }
            }
            effectiveStatus = appliedDayCredit >= 1 ? '1' : (appliedDayCredit === 0.5 ? '0.5' : '0');
        } else if (rawLogStatusUpper === 'VR' || rawDurStatusUpper === 'APPROVED_STATUTORY_LEAVE') {
            // Điều 115 BLLĐ 2019: Nghỉ việc riêng hưởng nguyên lương (Cưới/Tang) KHÔNG trừ quỹ phép năm
            effectiveStatus = 'VR';
            effectiveDurStatus = 'APPROVED_STATUTORY_LEAVE';
            const vrUnits = hasExplicitCredit && Number(log.work_credit) > 0 ? Math.min(1, Number(log.work_credit)) : 1;
            statutoryLeaveDays += vrUnits;
            appliedDayCredit = vrUnits;
            if (isProbation) congThuViec += vrUnits; else congChinhThuc += vrUnits;
            customAttendanceNote = 'Nghỉ chế độ việc riêng hưởng nguyên lương (VR)';
        } else if (rawLogStatusUpper === 'OM' || rawLogStatusUpper === 'TS' || rawDurStatusUpper === 'APPROVED_SICK_LEAVE') {
            // Nghỉ ốm / Thai sản hưởng BHXH: 0% lương doanh nghiệp, tách riêng khỏi KP/KL
            effectiveStatus = rawLogStatusUpper === 'TS' ? 'TS' : 'OM';
            effectiveDurStatus = 'APPROVED_SICK_LEAVE';
            sickLeaveDays += 1;
            appliedDayCredit = 0;
            customAttendanceNote = effectiveStatus === 'TS' ? 'Nghỉ thai sản chế độ BHXH (TS)' : 'Nghỉ ốm chế độ BHXH (OM)';
        } else if (
            rawLogStatusUpper === '0' ||
            rawDurStatusUpper === 'INVALID_SHORT_DURATION' ||
            rawLogStatusUpper === 'KP' ||
            rawLogStatusUpper === 'KL' ||
            rawLogStatusUpper === 'V'
        ) {
            const requestedPaid = (!eff.hasFullUnpaidLeave && !isAdminAdjustedRecord)
                ? ((eff.hasMorningPaidHalfLeave ? 0.5 : 0) + (eff.hasAfternoonPaidHalfLeave ? 0.5 : 0))
                : 0;
            paidLeaveCreditForRow = consumePaidLeaveQuota(requestedPaid);
            workedDayCreditForRow = 0;
            appliedDayCredit = paidLeaveCreditForRow;
            if (appliedDayCredit > 0) {
                effectiveStatus = appliedDayCredit >= 1 ? '1' : '0.5';
                if (isProbation) congThuViec += appliedDayCredit; else congChinhThuc += appliedDayCredit;
            } else {
                appliedDayCredit = 0;
                if (!isWeeklyOff && !isHoliday) unpaidLoggedDays += 1;
            }
        } else if (isHoliday && rawDurStatusUpper === 'AUTO_ACCOUNTANT') {
            // V66 Guardrail: Ngày lễ khi Kế toán ở chế độ tự động vẫn hưởng nguyên lương chuẩn (1 công), KHÔNG cộng nhầm hệ số đi làm ngày lễ
            appliedDayCredit = 1;
            holidayDays += 1;
            if (isProbation) congThuViec += 1; else congChinhThuc += 1;
            effectiveStatus = 'L';
            customAttendanceNote = `Nghỉ lễ hưởng nguyên lương (${matchedHoliday.holiday_name})`;
        } else if ((rawLogStatusUpper === '1' || rawLogStatusUpper === '0.5') && isWeeklyOff && !isHoliday) {
            // V78 MISA AMIS (TC-32): Chấm công IN/OUT vào ngày nghỉ hàng tuần (Chủ nhật / T7 nghỉ)
            // -> toàn bộ giờ làm hợp lệ quy đổi sang OT ngày nghỉ 200%, KHÔNG cộng nhầm vào công thường 100%!
            const rawWorkedHours = Number(log.work_hours) > 0
                ? Number(log.work_hours)
                : Math.max(0, (hasExplicitCredit ? Number(log.work_credit) : (rawLogStatusUpper === '0.5' ? 0.5 : 1)) * 8);
            const soGioOT = resolveAllowedOtHours(rawWorkedHours);
            effectiveStatus = 'OT';
            appliedDayCredit = 0;
            workedDayCreditForRow = 0;
            appliedOtHours = soGioOT;
            totalOtHours += soGioOT;
            const rawDayOt = otBaseHourly * soGioOT * otWeekend;
            tienOt += rawDayOt;
            dailyOtMultiplier = soGioOT > 0 ? otWeekend : 0;
            dailyOtAmount = Math.round(rawDayOt);
            customAttendanceNote = soGioOT > 0
                ? `Làm thêm ngày nghỉ tuần (${soGioOT}h x${formatViMultiplier(otWeekend)})`
                : 'Làm ngày nghỉ tuần (chưa có đơn OT duyệt)';
        } else if (rawLogStatusUpper === '1' || rawLogStatusUpper === '0.5') {
            const hasApprovedHalfPaid = eff.hasMorningPaidHalfLeave || eff.hasAfternoonPaidHalfLeave;
            if (log.check_in_time && log.check_out_time && (hasApprovedHalfPaid || eff.hasFullPaidLeave)) {
                const mWorked = (Number(log.morning_worked_minutes) || 0) >= 120 ? 0.5 : 0;
                const aWorked = (Number(log.afternoon_worked_minutes) || 0) >= 120 ? 0.5 : 0;
                let rawWorked = mWorked + aWorked;
                const requestedPaid = eff.hasFullPaidLeave
                    ? 1
                    : ((eff.hasMorningPaidHalfLeave ? 0.5 : 0) + (eff.hasAfternoonPaidHalfLeave ? 0.5 : 0));
                if (rawWorked === 0 && hasExplicitCredit && Number(log.work_credit) > requestedPaid) {
                    rawWorked = Math.max(0, Number(log.work_credit) - requestedPaid);
                }
                paidLeaveCreditForRow = consumePaidLeaveQuota(requestedPaid);
                workedDayCreditForRow = dayCredit(rawWorked);
            } else if (!log.check_in_time && !log.check_out_time && rawLogStatusUpper === '0.5' && hasApprovedHalfPaid) {
                workedDayCreditForRow = 0;
                paidLeaveCreditForRow = consumePaidLeaveQuota(0.5);
                if (paidLeaveCreditForRow === 0) {
                    effectiveStatus = 'KL';
                    customAttendanceNote = 'Nghỉ không lương (vượt định mức phép)';
                }
            } else {
                const rawCredit = rawLogStatusUpper === '1'
                    ? (hasExplicitCredit ? dayCredit(Math.max(0, Number(log.work_credit) || 0)) : dayCredit(1))
                    : (hasExplicitCredit ? dayCredit(Math.max(0, Number(log.work_credit) || 0)) : 0.5);
                workedDayCreditForRow = rawCredit;
                paidLeaveCreditForRow = 0;
            }

            const credit = Math.min(1, workedDayCreditForRow + paidLeaveCreditForRow);
            if (!isHoliday) {
                appliedDayCredit = credit;
                workedDays += workedDayCreditForRow;
                if (isProbation) congThuViec += credit; else congChinhThuc += credit;
            } else {
                appliedDayCredit = !isWeeklyOff ? Math.max(1, credit) : credit;
                workedDays += workedDayCreditForRow;
                if (!isWeeklyOff) {
                    holidayDays += Math.max(0, 1 - credit);
                }
                if (isProbation) congThuViec += appliedDayCredit; else congChinhThuc += appliedDayCredit;
                if (workedDayCreditForRow > 0) {
                    dailyHolidayWorkCredit = workedDayCreditForRow;
                    congLamNgayLe += workedDayCreditForRow;
                    const rawHolExtra = resolveHolidayExtraFactor(holidayMultiplier, isWeeklyOff) * workedDayCreditForRow * effectiveDailyRate;
                    tienLamNgayLe += rawHolExtra;
                    dailyHolidayAmount = Math.round(rawHolExtra);
                    customAttendanceNote = `Đi làm ngày lễ (x${formatViMultiplier(holidayMultiplier)}) • ${matchedHoliday.holiday_name}`;
                }
            }
            const extraOtOnWorkday = resolveAllowedOtHours(Math.max(0, Number(log.ot_hours) || 0));
            if (extraOtOnWorkday > 0) {
                const heSo = isHoliday ? holidayMultiplier : (isWeeklyOff ? otWeekend : otWeekday);
                appliedOtHours = extraOtOnWorkday;
                totalOtHours += extraOtOnWorkday;
                const rawDayOt = otBaseHourly * extraOtOnWorkday * heSo;
                tienOt += rawDayOt;
                dailyOtMultiplier = heSo;
                dailyOtAmount = Math.round(rawDayOt);
            }
        } else if (rawLogStatusUpper === 'P') {
            const requestedUnits = hasExplicitCredit && Number(log.work_credit) > 0 && Number(log.work_credit) < 1
                ? Number(log.work_credit)
                : ((eff.hasMorningPaidHalfLeave !== eff.hasAfternoonPaidHalfLeave && !eff.hasFullPaidLeave) ? 0.5 : 1);
            const granted = consumePaidLeaveQuota(requestedUnits);
            if (granted > 0) {
                paidLeaveCreditForRow = granted;
                appliedDayCredit = granted;
                if (isProbation) congThuViec += granted; else congChinhThuc += granted;
            } else {
                effectiveStatus = 'KL';
                appliedDayCredit = 0;
                if (!isWeeklyOff && !isHoliday) unpaidLoggedDays += 1;
                customAttendanceNote = leaveQuotaMode === 'ANNUAL_POOL'
                    ? 'Nghỉ không lương (hết quỹ phép năm)'
                    : 'Nghỉ không lương (vượt định mức phép tháng)';
            }
        } else if (rawLogStatusUpper === 'L') {
            appliedDayCredit = 1;
            holidayDays += 1;
            if (isProbation) congThuViec += 1; else congChinhThuc += 1;
        } else if (rawLogStatusUpper === 'OT' || rawLogStatusUpper === '1/OT') {
            if (!isHoliday) {
                if (rawLogStatusUpper === '1/OT' && !isWeeklyOff) {
                    const credit = hasExplicitCredit ? dayCredit(Math.max(0, Number(log.work_credit) || 0)) : dayCredit(1);
                    workedDayCreditForRow = credit;
                    appliedDayCredit = credit;
                    workedDays += credit;
                    if (isProbation) congThuViec += credit; else congChinhThuc += credit;
                }
                const heSo = isWeeklyOff ? otWeekend : otWeekday;
                const rawSoGioOT = Number(log.ot_hours) > 0
                    ? Number(log.ot_hours)
                    : (otCalculationMode === 'REQUIRE_APPROVAL' ? 0 : (isWeeklyOff ? 8 : 4));
                const soGioOT = resolveAllowedOtHours(rawSoGioOT);

                appliedOtHours = soGioOT;
                totalOtHours += soGioOT;

                const rawDayOt = otBaseHourly * soGioOT * heSo;
                tienOt += rawDayOt;
                dailyOtMultiplier = soGioOT > 0 ? heSo : 0;
                dailyOtAmount = Math.round(rawDayOt);
            } else if (rawLogStatusUpper === '1/OT') {
                const credit = hasExplicitCredit ? dayCredit(Math.max(0, Number(log.work_credit) || 0)) : dayCredit(1);
                workedDayCreditForRow = credit;
                appliedDayCredit = !isWeeklyOff ? Math.max(1, credit) : credit;
                workedDays += credit;
                if (!isWeeklyOff) {
                    holidayDays += Math.max(0, 1 - credit);
                }
                if (isProbation) congThuViec += appliedDayCredit; else congChinhThuc += appliedDayCredit;

                if (credit > 0) {
                    dailyHolidayWorkCredit = credit;
                    congLamNgayLe += credit;
                    const rawHolExtra = resolveHolidayExtraFactor(holidayMultiplier, isWeeklyOff) * credit * effectiveDailyRate;
                    tienLamNgayLe += rawHolExtra;
                    dailyHolidayAmount = Math.round(rawHolExtra);
                    customAttendanceNote = `Đi làm ngày lễ (x${formatViMultiplier(holidayMultiplier)}) • ${matchedHoliday.holiday_name}`;
                }

                const extraOtHrs = resolveAllowedOtHours(Math.max(0, Number(log.ot_hours) || 0));
                if (extraOtHrs > 0) {
                    appliedOtHours = extraOtHrs;
                    totalOtHours += extraOtHrs;
                    const rawDayOt = otBaseHourly * extraOtHrs * holidayMultiplier;
                    tienOt += rawDayOt;
                    dailyOtMultiplier = holidayMultiplier;
                    dailyOtAmount = Math.round(rawDayOt);
                }
            } else {
                const rawSoGioOT = Number(log.ot_hours) > 0
                    ? Number(log.ot_hours)
                    : (otCalculationMode === 'REQUIRE_APPROVAL' ? 0 : 8);
                const soGioOT = resolveAllowedOtHours(rawSoGioOT);
                const credit = Math.min(1, Math.max(0, Number((soGioOT / 8).toFixed(4))));
                const extraOtHrs = Math.max(0, soGioOT - 8);

                workedDayCreditForRow = credit;
                appliedDayCredit = !isWeeklyOff ? 1 : credit;
                workedDays += credit;
                if (!isWeeklyOff) {
                    holidayDays += Math.max(0, 1 - credit);
                }
                if (isProbation) congThuViec += appliedDayCredit; else congChinhThuc += appliedDayCredit;

                if (credit > 0) {
                    dailyHolidayWorkCredit = credit;
                    congLamNgayLe += credit;
                    const rawHolExtra = resolveHolidayExtraFactor(holidayMultiplier, isWeeklyOff) * credit * effectiveDailyRate;
                    tienLamNgayLe += rawHolExtra;
                    dailyHolidayAmount = Math.round(rawHolExtra);
                    customAttendanceNote = `Đi làm ngày lễ (x${formatViMultiplier(holidayMultiplier)}) • ${matchedHoliday.holiday_name}`;
                }

                if (extraOtHrs > 0) {
                    appliedOtHours = extraOtHrs;
                    totalOtHours += extraOtHrs;
                    const rawDayOt = otBaseHourly * extraOtHrs * holidayMultiplier;
                    tienOt += rawDayOt;
                    dailyOtMultiplier = holidayMultiplier;
                    dailyOtAmount = Math.round(rawDayOt);
                }
            }
        }

        // Phụ cấp làm việc ban đêm +30% (Điều 98.2 BLLĐ 2019: khung 22:00 - 06:00)
        if (nightShiftBonusPercent > 0 && workedDayCreditForRow > 0 && log.check_in_time && log.check_out_time) {
            let nIn = parseTimeToMinutes(log.check_in_time, null);
            let nOut = parseTimeToMinutes(log.check_out_time, null);
            if (nIn !== null && nOut !== null) {
                if (effectiveShiftCode === 'NIGHT_SHIFT' && nIn < 600) nIn += 1440;
                if (nOut < nIn) nOut += 1440;
                const nightMins = computeNightOverlapMinutes(nIn, nOut);
                if (nightMins > 0) {
                    const rawNight = (effectiveDailyRate / 8) * (nightMins / 60) * (nightShiftBonusPercent / 100);
                    tienLamDem += rawNight;
                    dailyNightBonusAmount = Math.round(rawNight);
                }
            }
        }

        const dailyBaseRaw = effectiveDailyRate * appliedDayCredit;
        rawSalaryByWork += dailyBaseRaw;
        const dailyBaseAmount = calculateDailyEarnedAmount({
            luong_cb: dayLuongCb,
            cong_chuan: congChuan,
            probationRatio: isProbation ? probationRatio : 1,
            workCredit: appliedDayCredit
        });
        // Tuyệt đối không clamp Math.max(0, ...): cho phép ngày có thực nhận âm khi phạt > công ngày
        const dailyEarnedAmount = dailyBaseAmount + dailyHolidayAmount + dailyOtAmount + dailyNightBonusAmount - dailyPenaltyAmount - dailyEarlyPenaltyAmount;

        const recordDateIso = cleanIsoDate || normalizePureIsoDate(log.record_date_iso || log.record_date);
        const computedStatusLabelVi = dailyHolidayWorkCredit > 0
            ? (dailyHolidayWorkCredit >= 1
                ? `Đi làm ngày lễ (x${formatViMultiplier(holidayMultiplier)})`
                : `Làm ngày lễ ${String(Number(dailyHolidayWorkCredit.toFixed(2))).replace('.', ',')} công (x${formatViMultiplier(holidayMultiplier)})`)
            : buildDailyStatusLabelVi({
                status: effectiveStatus,
                workCredit: appliedDayCredit,
                isSunday
            });

        const shiftLabel = resolveShiftLabelVi({
            effectiveStatus,
            effectiveDurStatus,
            appliedDayCredit,
            workedDayCredit: workedDayCreditForRow,
            paidLeaveCredit: paidLeaveCreditForRow,
            morningWorkedMins: forgotSettlement ? forgotSettlement.morning_worked_minutes : (Number(log.morning_worked_minutes) || 0),
            afternoonWorkedMins: forgotSettlement ? forgotSettlement.afternoon_worked_minutes : (Number(log.afternoon_worked_minutes) || 0),
            isSunday,
            isHoliday,
            isWorkingInProgress
        });

        const earnedUnits = Number(appliedDayCredit.toFixed(2));
        const halfDayDeduction = (earnedUnits === 0.5 && !isHoliday && !isSunday)
            ? Math.max(0, standardDayWage - dailyBaseAmount)
            : 0;

        const resolvedAttendanceNote = customAttendanceNote || (
            matchedHoliday && effectiveStatus === 'L'
                ? `Nghỉ lễ hưởng nguyên lương (${matchedHoliday.holiday_name})`
                : buildDailyAttendanceNote(
                    {
                        ...log,
                        status: effectiveStatus,
                        duration_status: effectiveDurStatus,
                        late_minutes: lateMins,
                        early_leave_minutes: earlyMins,
                        paid_leave_credit: paidLeaveCreditForRow,
                        morning_worked_minutes: forgotSettlement ? forgotSettlement.morning_worked_minutes : log.morning_worked_minutes,
                        afternoon_worked_minutes: forgotSettlement ? forgotSettlement.afternoon_worked_minutes : log.afternoon_worked_minutes
                    },
                    { ...companySettings, today_vn_override: todayVnIso }
                )
        );

        daily_breakdown.push({
            ...log,
            status: effectiveStatus,
            duration_status: effectiveDurStatus,
            status_label_vi: computedStatusLabelVi,
            shift_label: shiftLabel,
            record_date_iso: recordDateIso,
            date_label: formatViDateWithWeekday(recordDateIso),
            holiday_name: matchedHoliday ? matchedHoliday.holiday_name : null,
            holiday_multiplier: isHoliday ? holidayMultiplier : null,
            holiday_work_credit: dailyHolidayWorkCredit,
            is_sunday: isSunday,
            attendance_note: resolvedAttendanceNote,
            note: resolvedAttendanceNote,
            standard_day_wage: standardDayWage,
            attendance_units: Number((workedDayCreditForRow).toFixed(2)),
            paid_leave_units: Number((paidLeaveCreditForRow).toFixed(2)),
            earned_units: earnedUnits,
            work_credit: earnedUnits,
            gross_day_wage: dailyBaseAmount,
            half_day_deduction: halfDayDeduction,
            late_minutes: lateMins,
            early_minutes: earlyMins,
            early_leave_minutes: earlyMins,
            late_penalty_amount: dailyPenaltyAmount,
            early_penalty_amount: dailyEarlyPenaltyAmount,
            daily_early_penalty_amount: dailyEarlyPenaltyAmount,
            ot_hours_applied: appliedOtHours,
            ot_multiplier: dailyOtMultiplier,
            is_probation_day: Boolean(isProbation),
            daily_base_amount: dailyBaseAmount,
            daily_holiday_amount: dailyHolidayAmount,
            daily_ot_amount: dailyOtAmount,
            daily_night_bonus_amount: dailyNightBonusAmount,
            daily_penalty_amount: dailyPenaltyAmount,
            daily_penalty_reason: dailyPenaltyAmount > 0 ? dailyPenaltyReason : null,
            net_day_income: dailyEarnedAmount,
            daily_earned_amount: dailyEarnedAmount,
            linked_requests: eff.linkedRequests
        });
    };

    sortedLogs.forEach(processDayRow);

    // Tổng hợp các ngày có đơn duyệt (P, VR, OM, nửa phép, công tác, KP) nhưng chưa có log trong attendance_logs
    if (effectsByDate.size > 0) {
        const sortedEffectDates = [...effectsByDate.keys()].sort();
        for (const iso of sortedEffectDates) {
            if (seenIsoDates.has(iso)) continue;
            if (!isEmployedOnDate(iso)) continue;
            if (isWeeklyOffDate(iso, companySettings)) continue;
            const eff = effectsByDate.get(iso);
            if (eff.hasBusinessTrip) {
                processDayRow({ record_date: iso, record_date_iso: iso, status: '1', work_credit: 1, duration_status: 'APPROVED_BUSINESS_TRIP' });
            } else if (eff.hasMorningBusinessTrip || eff.hasAfternoonBusinessTrip) {
                processDayRow({ record_date: iso, record_date_iso: iso, status: '0.5', work_credit: 0.5, duration_status: 'APPROVED_BUSINESS_TRIP' });
            } else if (eff.hasFullStatutoryLeave) {
                processDayRow({ record_date: iso, record_date_iso: iso, status: 'VR', work_credit: 1, duration_status: 'APPROVED_STATUTORY_LEAVE' });
            } else if (eff.hasSickLeave) {
                processDayRow({ record_date: iso, record_date_iso: iso, status: 'OM', work_credit: 0, duration_status: 'APPROVED_SICK_LEAVE' });
            } else if (eff.hasFullPaidLeave) {
                processDayRow({ record_date: iso, record_date_iso: iso, status: 'P', work_credit: 1, duration_status: 'APPROVED_PAID_LEAVE' });
            } else if (eff.hasMorningPaidHalfLeave || eff.hasAfternoonPaidHalfLeave) {
                processDayRow({
                    record_date: iso,
                    record_date_iso: iso,
                    status: '0.5',
                    work_credit: 0.5,
                    duration_status: eff.hasMorningPaidHalfLeave ? 'MORNING_PAID_LEAVE' : 'AFTERNOON_PAID_LEAVE'
                });
            } else if (eff.hasFullUnpaidLeave && iso < todayVnIso) {
                processDayRow({ record_date: iso, record_date_iso: iso, status: 'KP', work_credit: 0, duration_status: 'APPROVED_UNPAID_LEAVE' });
            }
        }
    }

    // Tự động áp dụng công nghỉ lễ hưởng nguyên lương (gồm cả ngày nghỉ bù Thứ 2 khi lễ trùng CN)
    // CHỈ áp dụng cho nhân sự đang trong thời gian công tác (isEmployedOnDate) và ngày không phải ngày nghỉ tuần!
    if (month && year && expandedHolidays.length > 0) {
        const totalDaysInMonth = getDaysInMonth(month, year);
        for (let d = 1; d <= totalDaysInMonth; d++) {
            const iso = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
            if (seenIsoDates.has(iso)) continue;
            if (!isEmployedOnDate(iso)) continue;
            const hol = monthHolidayMap[iso];
            if (!hol) continue;
            if (!isWeeklyOffDate(iso, companySettings)) {
                seenIsoDates.add(iso);
                const dayHolBase = resolveDailySalaryRate(iso, luongCb, compensationHistory);
                const expectedCredit = getDayExpectedCredit(iso, companySettings);
                const isProbHol = Boolean(ngayChinhThucIso && iso < ngayChinhThucIso);
                const effHol = effectsByDate.get(iso) || createEmptyEffect();
                const holEffRate = isProbHol ? ((dayHolBase / congChuan) * probationRatio) : (dayHolBase / congChuan);
                const holUnitWage = Math.round(holEffRate);
                holidayDays += expectedCredit;
                if (isProbHol) congThuViec += expectedCredit; else congChinhThuc += expectedCredit;
                rawSalaryByWork += holEffRate * expectedCredit;
                const earnedAmt = calculateDailyEarnedAmount({
                    luong_cb: dayHolBase,
                    cong_chuan: congChuan,
                    probationRatio: isProbHol ? probationRatio : 1,
                    workCredit: expectedCredit
                });
                const holNote = hol.is_compensatory
                    ? `Nghỉ bù lễ hưởng nguyên lương (${hol.holiday_name})`
                    : `Nghỉ lễ hưởng nguyên lương (${hol.holiday_name})`;
                daily_breakdown.push({
                    record_date: iso,
                    record_date_iso: iso,
                    status: 'L',
                    duration_status: 'AUTO_HOLIDAY',
                    status_label_vi: 'Nghỉ lễ hưởng lương',
                    shift_label: 'Nghỉ lễ',
                    ot_hours: 0,
                    standard_day_wage: holUnitWage,
                    attendance_units: 0,
                    paid_leave_units: 0,
                    earned_units: expectedCredit,
                    work_credit: expectedCredit,
                    gross_day_wage: earnedAmt,
                    half_day_deduction: 0,
                    late_minutes: 0,
                    early_minutes: 0,
                    early_leave_minutes: 0,
                    late_penalty_amount: 0,
                    early_penalty_amount: 0,
                    daily_early_penalty_amount: 0,
                    ot_hours_applied: 0,
                    ot_multiplier: 0,
                    holiday_name: hol.holiday_name,
                    holiday_multiplier: Number(hol.salary_multiplier) || 3.0,
                    holiday_work_credit: 0,
                    is_sunday: false,
                    is_compensatory_holiday: Boolean(hol.is_compensatory),
                    date_label: formatViDateWithWeekday(iso),
                    attendance_note: holNote,
                    note: holNote,
                    is_probation_day: isProbHol,
                    is_auto_holiday: true,
                    daily_base_amount: earnedAmt,
                    daily_holiday_amount: 0,
                    daily_ot_amount: 0,
                    daily_night_bonus_amount: 0,
                    daily_penalty_amount: 0,
                    daily_penalty_reason: null,
                    net_day_income: earnedAmt,
                    daily_earned_amount: earnedAmt,
                    linked_requests: effHol.linkedRequests
                });
            }
        }
    }

    daily_breakdown.sort((a, b) => String(a.record_date_iso || '').localeCompare(String(b.record_date_iso || '')));

    // V65 + V78: Tổng hợp ngày cũ (< todayVnIso) trong thời gian công tác không có công/phép/lễ -> chốt Nghỉ không lương
    const settled_unpaid_dates = [];
    if (month && year) {
        const totalDaysInM = getDaysInMonth(month, year);
        for (let d = 1; d <= totalDaysInM; d++) {
            const iso = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
            if (iso >= todayVnIso) continue;
            if (!isEmployedOnDate(iso)) continue;
            if (seenIsoDates.has(iso)) continue;
            if (isWeeklyOffDate(iso, companySettings)) continue;
            if (monthHolidayMap[iso]) continue;
            settled_unpaid_dates.push(iso);
        }
    }

    const actualWorkDays = Number((congThuViec + congChinhThuc).toFixed(2));
    const effectiveDays = (congThuViec * probationRatio) + congChinhThuc;
    const allowanceWorkDays = probationAllowanceFull ? actualWorkDays : effectiveDays;
    const workRatio = congChuan > 0 ? (allowanceWorkDays / congChuan) : 0;

    let tongPhuCapCoDinh = 0;
    let allowances_breakdown = {};
    let activeAllowances = [];

    if (Array.isArray(custom_allowances)) {
        const validDynamic = custom_allowances
            .map((item, idx) => {
                if (!item || typeof item !== 'object') return null;
                const name = String(item.name || item.label || '').trim();
                const baseAmt = Math.max(0, Math.round(Number(item.amount) || 0));
                if (!name || baseAmt <= 0) return null;
                const key = String(item.id || item.key || `alw_${idx + 1}`).trim();
                return { id: key, key, name, label: name, base_amount: baseAmt };
            })
            .filter(Boolean);

        tongPhuCapCoDinh = validDynamic.reduce((sum, item) => sum + item.base_amount, 0);
        activeAllowances = validDynamic
            .map((item) => {
                const earnedAmt = Math.round(item.base_amount * workRatio);
                allowances_breakdown[item.key] = earnedAmt;
                return {
                    id: item.id,
                    key: item.key,
                    name: item.name,
                    label: item.label,
                    base_amount: item.base_amount,
                    amount: earnedAmt
                };
            })
            .filter((item) => item.amount > 0);
    } else {
        tongPhuCapCoDinh = (Number(allowances.an_trua) || 0) +
                           (Number(allowances.xang_xe) || 0) +
                           (Number(allowances.nha_o) || 0) +
                           (Number(allowances.thuong_htcv) || 0) +
                           (Number(allowances.trach_nhiem) || 0) +
                           (Number(allowances.tiep_khach) || 0);

        allowances_breakdown = {
            an_trua: Math.round((Number(allowances.an_trua) || 0) * workRatio),
            xang_xe: Math.round((Number(allowances.xang_xe) || 0) * workRatio),
            nha_o: Math.round((Number(allowances.nha_o) || 0) * workRatio),
            thuong_htcv: Math.round((Number(allowances.thuong_htcv) || 0) * workRatio),
            trach_nhiem: Math.round((Number(allowances.trach_nhiem) || 0) * workRatio),
            tiep_khach: Math.round((Number(allowances.tiep_khach) || 0) * workRatio)
        };
        activeAllowances = ALLOWANCE_DEFINITIONS
            .map((def) => ({
                id: def.key,
                key: def.key,
                name: def.label,
                label: def.label,
                amount: Number(allowances_breakdown[def.key]) || 0
            }))
            .filter((item) => item.amount > 0);
    }

    const hasCompHistory = Array.isArray(compensationHistory) && compensationHistory.length > 0;
    const salaryByWork = hasCompHistory ? rawSalaryByWork : ((luongCb / congChuan) * effectiveDays);
    const allowanceByWork = (tongPhuCapCoDinh / congChuan) * allowanceWorkDays;
    const totalAllowance = activeAllowances.length === 0 ? 0 : Math.round(allowanceByWork);

    const grossSalary = salaryByWork + totalAllowance + tienLamNgayLe + tienOt + tienLamDem;
    const cleanBonus = Math.max(0, Math.round(Number(bonusAmount) || 0));
    const cleanPenalty = Math.max(0, Math.round(Number(penaltyAmount) || 0));
    const cleanAdvance = Math.max(0, Math.round(Number(advanceDeduction) || 0));
    const adjustmentLedgerAmount = Array.isArray(carryOverAdjustments)
        ? carryOverAdjustments.reduce((acc, item) => acc + (Number(item?.amount) || 0), 0)
        : 0;

    let latePenaltyAmount = 0;
    if (latePolicyType === 'PER_MINUTE') {
        latePenaltyAmount = Math.round(billableLateMinutes * perMinRate);
    } else if (latePolicyType === 'PER_OCCURRENCE') {
        latePenaltyAmount = Math.round(billableLateOccurrences * perOccurrenceAmount);
    }
    const earlyPenaltyAmount = Math.round(totalEarlyPenaltyAmount);

    reconcileDailyRoundingDelta(daily_breakdown, 'daily_base_amount', salaryByWork);
    reconcileDailyRoundingDelta(daily_breakdown, 'daily_holiday_amount', tienLamNgayLe);
    reconcileDailyRoundingDelta(daily_breakdown, 'daily_ot_amount', tienOt);
    reconcileDailyRoundingDelta(daily_breakdown, 'daily_night_bonus_amount', tienLamDem);
    reconcileDailyRoundingDelta(daily_breakdown, 'daily_penalty_amount', latePenaltyAmount);

    const holidayWorkBreakdown = daily_breakdown
        .filter((r) => (Number(r.holiday_work_credit) || 0) > 0 || (Number(r.daily_holiday_amount) || 0) > 0)
        .map((r) => {
            const mult = Number(r.holiday_multiplier) || 3.0;
            return {
                date: r.record_date_iso,
                holiday_name: r.holiday_name || 'Ngày nghỉ lễ',
                work_credit: Number(r.holiday_work_credit) || 0,
                multiplier: mult,
                multiplier_label: `x${formatViMultiplier(mult)}`,
                amount: Number(r.daily_holiday_amount) || 0
            };
        });

    // Điều 42 QĐ 595/QĐ-BHXH (Chuẩn MISA AMIS):
    // Nếu không có ngày công nào HOẶC tổng số ngày nghỉ không hưởng lương trong tháng >= 14 ngày làm việc
    // -> KHÔNG trích đóng BHXH tháng đó (tránh lương âm & sai luật BHXH).
    const totalUnpaidForBhxh = settled_unpaid_dates.length + unpaidLoggedDays + sickLeaveDays;
    const isBhxhExemptBy14DayRule = Boolean(
        bhxhMinUnpaidExemptDays > 0 &&
        totalUnpaidForBhxh >= bhxhMinUnpaidExemptDays
    );

    let baoHiem = 0;
    let rawNetSalary = 0;
    if (actualWorkDays === 0 || isBhxhExemptBy14DayRule) {
        baoHiem = 0;
        rawNetSalary = Math.round(grossSalary + cleanBonus + adjustmentLedgerAmount - cleanPenalty - latePenaltyAmount - earlyPenaltyAmount - cleanAdvance);
    } else {
        baoHiem = (has_insurance !== false && has_insurance !== 0) ? (luongCb * insuranceRatio) : 0;
        rawNetSalary = Math.round(grossSalary - baoHiem + cleanBonus + adjustmentLedgerAmount - cleanPenalty - latePenaltyAmount - earlyPenaltyAmount - cleanAdvance);
    }

    const netSalary = negativeSalaryPolicy === 'SHOW_NEGATIVE'
        ? rawNetSalary
        : Math.max(0, rawNetSalary);
    const carryOverDebt = (negativeSalaryPolicy === 'CLAMP_ZERO' && rawNetSalary < 0)
        ? Math.abs(rawNetSalary)
        : 0;

    const unitDailyWage = congChuan > 0 ? Math.round(luongCb / congChuan) : 0;

    return {
        baseSalary: luongCb,
        standardWorkDays: congChuan,
        unitDailyWage,
        probationPercent: isProbationProfile || congThuViec > 0 ? probationPercent : 100,
        insuranceRatePercent,
        otRateWeekday: otWeekday,
        otRateWeekend: otWeekend,
        congThuViec: Number(congThuViec.toFixed(2)),
        congChinhThuc: Number(congChinhThuc.toFixed(2)),
        workedDays: Number(workedDays.toFixed(2)),
        paidLeaveDays: Number(paidLeaveDays.toFixed(2)),
        statutoryLeaveDays: Number(statutoryLeaveDays.toFixed(2)),
        sickLeaveDays: Number(sickLeaveDays.toFixed(2)),
        holidayDays: Number(holidayDays.toFixed(2)),
        totalOtHours: Number(totalOtHours.toFixed(2)),
        totalWorkDays: actualWorkDays,
        actualWorkDays,
        effectiveDays: Number(effectiveDays.toFixed(2)),
        totalLateMinutes,
        totalEarlyMinutes,
        lateOccurrences,
        billableLateOccurrences,
        latePolicyType,
        latePenaltyAmount,
        earlyPenaltyPerMinute,
        earlyPenaltyAmount,
        salaryByWork: Math.round(salaryByWork),
        totalAllowance,
        total_allowance: totalAllowance,
        allowances: activeAllowances,
        allowances_breakdown,
        holidayWorkAmount: Math.round(tienLamNgayLe),
        holidayWorkDays: Number(congLamNgayLe.toFixed(2)),
        holidayWorkBreakdown,
        holidayWorkPayMode,
        otAmount: Math.round(tienOt),
        nightBonusAmount: Math.round(tienLamDem),
        adjustmentLedgerAmount: Math.round(adjustmentLedgerAmount),
        bonusAmount: cleanBonus,
        penaltyAmount: cleanPenalty,
        advanceDeduction: cleanAdvance,
        totalInsurance: Math.round(baoHiem),
        bhxhExemptBy14DayRule: isBhxhExemptBy14DayRule,
        grossSalary: Math.round(grossSalary),
        rawNetSalary,
        netSalary,
        carryOverDebt,
        carry_over_debt: carryOverDebt,
        probationAllowanceFull,
        otCalculationMode,
        leaveQuotaMode,
        freeLateExemptsHalfday,
        negativeSalaryPolicy,
        unpaidLeaveDays: settled_unpaid_dates.length,
        settled_unpaid_dates,
        daily_breakdown,
        warning
    };
}

module.exports = {
    calculateEmployeeSalary,
    parseEmployeeCustomAllowances,
    getMonthDateBounds
};
