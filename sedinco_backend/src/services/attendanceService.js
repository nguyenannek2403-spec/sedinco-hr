const crypto = require('crypto');
const { query, withTransaction } = require('../config/db');
const { logAuditEvent, getAccountantPermissions } = require('../middlewares/authMiddleware');
const { calculateDistanceMeters } = require('../utils/geoHelper');
const { logWarning } = require('../utils/structuredLogger');

const ATTENDANCE_COMPANY_SETTINGS_FIELDS = `
    work_start, lunch_start, lunch_end, work_end, grace_period_minutes,
    penalty_per_minute, penalty_fixed_block, late_policy_type, free_late_occurrences,
    late_penalty_per_minute, early_penalty_per_minute, late_penalty_amount,
    max_late_minutes_for_half_day, free_late_exempts_halfday,
    probation_salary_percent, probation_allowance_full,
    ot_rate_weekday, ot_rate_weekend, ot_rate_holiday, custom_ot_hourly_rate,
    ot_calculation_mode, insurance_rate, monthly_paid_leave_limit, negative_salary_policy,
    allowed_locations, latitude, longitude, radius_meters, office_ip_whitelist
`.replace(/\s+/g, ' ').trim();

const ATTENDANCE_LOG_FIELDS = `
    id, employee_id, record_date, status, ot_hours, check_in_time, check_out_time,
    check_in_lat, check_in_lng, check_in_method, is_suspicious, suspicious_reason,
    device_fingerprint, morning_worked_minutes, afternoon_worked_minutes, work_credit,
    duration_status, check_in_device_id, check_in_device_name, check_in_device_warning,
    check_out_device_id, check_out_device_name, check_out_device_warning, device_warning_note,
    location_source, is_low_trust, late_minutes, early_leave_minutes, work_hours,
    location_name, field_note, work_location_type, shift_type, proxy_by, proxy_note, linked_request_ids
`.replace(/\s+/g, ' ').trim();
const { parseAllowedLocations, normalizeIp } = require('./companyService');
const { parseDeviceIdentity, normalizeCleanDeviceName, recordEmployeeDeviceActivity } = require('../utils/deviceIdentityHelper');
const {
    evaluateMisaDailyAttendance,
    calculateDailyEarnedAmount,
    buildDailyAttendanceNote,
    formatViDateWithWeekday,
    computeLateAndEarlyMinutes,
    settleForgotCheckOut,
    buildApprovedRequestEffectsByDate,
    formatTimeHHMMSS
} = require('../utils/misaWorkdayEngine');
const {
    calculateEmployeeSalary,
    parseEmployeeCustomAllowances,
    getMonthDateBounds
} = require('../utils/payrollCalculator');
const {
    getVietnamDateParts,
    getVietnamDateString,
    getDaysInMonth,
    getMonthlyStandardWorkdays,
    isSundayIsoDate,
    normalizePureIsoDate
} = require('../utils/timeHelper');
const { findHolidayForDate, buildHolidayDateMap } = require('../utils/vnHolidaysCatalog');
const { assertPeriodUnlocked } = require('../utils/periodLockGuard');
const { withAdvisoryLock } = require('../utils/schedulerLock');
const { generateAttendanceQrToken, verifyAttendanceQrToken } = require('../utils/qrTokenHelper');

function normalizeWorkMode(rawMode) {
    const val = String(rawMode || '').trim().toUpperCase();
    if (val === 'FIELD_WORK' || val === 'FIELD' || val === 'CONG_TRINH') {
        return 'FIELD_WORK';
    }
    return 'OFFICE';
}

function encodeCheckModes(inMode, outMode = null) {
    const cleanIn = normalizeWorkMode(inMode);
    if (!outMode) {
        return cleanIn === 'FIELD_WORK' ? 'FIELD_WORK_IN' : 'OFFICE_IN';
    }
    const cleanOut = normalizeWorkMode(outMode);
    return `${cleanIn}_IN__${cleanOut}_OUT`;
}

function parseAttendanceModes(log = {}) {
    if (!log || typeof log !== 'object') {
        return {
            check_in_mode: null,
            check_out_mode: null,
            work_mode: 'OFFICE',
            is_field_work: false
        };
    }
    const methodStr = String(log.check_in_method || '').trim().toUpperCase();
    const locTypeStr = String(log.work_location_type || '').trim().toUpperCase();
    const locNameStr = String(log.location_name || '').trim();
    const hasFieldNote = Boolean(log.field_note && String(log.field_note).trim());

    let check_in_mode = null;
    let check_out_mode = null;

    if (methodStr.includes('__')) {
        const [inPart, outPart] = methodStr.split('__');
        check_in_mode = inPart.startsWith('FIELD') ? 'FIELD_WORK' : 'OFFICE';
        if (log.check_out_time) {
            check_out_mode = outPart && outPart.startsWith('FIELD') ? 'FIELD_WORK' : 'OFFICE';
        }
    } else if (methodStr === 'FIELD_WORK_IN' || methodStr === 'FIELD_CHECKIN') {
        check_in_mode = 'FIELD_WORK';
        if (log.check_out_time) {
            check_out_mode = locTypeStr === 'FIELD_WORK' ? 'FIELD_WORK' : 'OFFICE';
        }
    } else if (methodStr === 'OFFICE_IN' || methodStr === 'ONE_TOUCH_GPS' || methodStr === 'WIFI_OFFICE' || methodStr === 'DYNAMIC_QR') {
        check_in_mode = 'OFFICE';
        if (log.check_out_time) {
            check_out_mode = locTypeStr === 'FIELD_WORK' ? 'FIELD_WORK' : 'OFFICE';
        }
    } else if (log.check_in_time) {
        check_in_mode = (locTypeStr === 'FIELD_WORK' || hasFieldNote || locNameStr.startsWith('Công trình'))
            ? 'FIELD_WORK'
            : 'OFFICE';
        if (log.check_out_time) {
            check_out_mode = check_in_mode;
        }
    }

    const is_field_work = Boolean(
        check_in_mode === 'FIELD_WORK' ||
        check_out_mode === 'FIELD_WORK' ||
        locTypeStr === 'FIELD_WORK' ||
        hasFieldNote
    );

    return {
        check_in_mode,
        check_out_mode,
        work_mode: is_field_work ? 'FIELD_WORK' : 'OFFICE',
        is_field_work
    };
}

function computeTodayEffectiveStatus({ todayStr, todayLog = null, holidays = [] } = {}) {
    const holidayMatch = findHolidayForDate(holidays, todayStr);
    if (!todayLog) {
        if (holidayMatch) {
            return {
                date: todayStr,
                effective_code: 'L',
                label: 'Nghỉ lễ hưởng lương',
                is_admin_adjusted: false,
                is_holiday: true,
                holiday_name: holidayMatch.holiday_name,
                work_credit: 1,
                ot_hours: 0,
                check_in_time: null,
                check_out_time: null,
                duration_status: null,
                note: `Nghỉ lễ hưởng nguyên lương (${holidayMatch.holiday_name})`
            };
        }
        return {
            date: todayStr,
            effective_code: 'NONE',
            label: 'Chưa chấm công hôm nay',
            is_admin_adjusted: false,
            is_holiday: false,
            holiday_name: null,
            work_credit: 0,
            ot_hours: 0,
            check_in_time: null,
            check_out_time: null,
            duration_status: null,
            note: 'Chưa chấm công hôm nay'
        };
    }

    const rawStatus = String(todayLog.status || '').trim().toUpperCase();
    const durStatus = String(todayLog.duration_status || '').trim().toUpperCase();
    const credit = todayLog.work_credit !== undefined && todayLog.work_credit !== null
        ? Number(todayLog.work_credit)
        : null;
    const otHours = Number(todayLog.ot_hours) || 0;
    const isAdminFlag = durStatus.startsWith('ADMIN_ADJUSTED') || Boolean(todayLog.proxy_by);
    const isApprovedUnpaid = ['APPROVED_UNPAID_LEAVE', 'APPROVED_SICK_LEAVE', 'APPROVED_UNPAID_HALF'].includes(durStatus);

    // V65: Ngày hôm nay chưa kết thúc — nếu bản ghi có status '0' / 'KL' tự động mà chưa chấm công và không phải Admin chỉnh tay hay đơn nghỉ đã duyệt -> giữ trạng thái trung tính NONE
    if (['KL', 'KP', '0', 'V', 'ABSENT'].includes(rawStatus) && !isAdminFlag && !isApprovedUnpaid && !todayLog.check_in_time) {
        return {
            date: todayStr,
            effective_code: 'NONE',
            label: 'Chưa chấm công hôm nay',
            is_admin_adjusted: false,
            is_holiday: Boolean(holidayMatch),
            holiday_name: holidayMatch ? holidayMatch.holiday_name : null,
            work_credit: 0,
            ot_hours: 0,
            check_in_time: null,
            check_out_time: null,
            duration_status: null,
            note: 'Chưa chấm công hôm nay'
        };
    }

    // V71: Đã chấm vào ca hôm nay nhưng chưa tan ca -> WORKING (0 công thực tế cho đến khi checkout)
    if (
        !isAdminFlag &&
        (
            rawStatus === 'WORKING' ||
            durStatus === 'WORKING_IN_PROGRESS' ||
            (todayLog.check_in_time && !todayLog.check_out_time && !['P', 'L', 'KL', 'KP', 'V', 'OT', '1/OT'].includes(rawStatus))
        )
    ) {
        return {
            date: todayStr,
            effective_code: 'WORKING',
            label: 'Đang làm việc',
            is_admin_adjusted: false,
            is_auto_accountant: false,
            is_holiday: Boolean(holidayMatch),
            holiday_name: holidayMatch ? holidayMatch.holiday_name : null,
            work_credit: 0,
            ot_hours: otHours,
            check_in_time: todayLog.check_in_time || null,
            check_out_time: null,
            duration_status: todayLog.duration_status || 'WORKING_IN_PROGRESS',
            note: 'Đang trong ca làm việc'
        };
    }

    let effective_code = 'NONE';
    let label = 'Chưa chấm công hôm nay';
    let is_admin_adjusted = isAdminFlag;
    let is_holiday = Boolean(holidayMatch);
    let holiday_name = holidayMatch ? holidayMatch.holiday_name : null;
    let work_credit = credit !== null ? credit : 0;
    let note = '';

    if (rawStatus === '1/OT' || rawStatus === '1+OT') {
        effective_code = '1+OT';
        label = 'Đủ công + Tăng ca';
        is_admin_adjusted = isAdminFlag || !todayLog.check_in_time;
        work_credit = credit !== null ? credit : 1;
        note = `Đủ công + Tăng ca (${otHours || 0}h OT)`;
    } else if (rawStatus === 'OT') {
        effective_code = 'OT';
        label = 'Tăng ca OT';
        is_admin_adjusted = isAdminFlag || !todayLog.check_in_time;
        work_credit = credit !== null ? credit : 0;
        note = `Tăng ca (${otHours || 0}h OT)`;
    } else if (rawStatus === 'L') {
        effective_code = 'L';
        label = 'Nghỉ lễ hưởng lương';
        is_holiday = true;
        holiday_name = holiday_name || 'Ngày nghỉ lễ';
        is_admin_adjusted = isAdminFlag || !todayLog.check_in_time;
        work_credit = 1;
        note = `Nghỉ lễ hưởng nguyên lương (${holiday_name})`;
    } else if (rawStatus === 'P') {
        effective_code = 'P';
        label = 'Nghỉ phép có lương';
        is_admin_adjusted = isAdminFlag || !todayLog.check_in_time;
        work_credit = credit !== null ? credit : 1;
        note = work_credit === 0.5 ? 'Nghỉ phép có lương (0,5 công)' : 'Nghỉ phép có lương (1 công)';
    } else if (['KL', 'KP', '0', 'V', 'ABSENT'].includes(rawStatus)) {
        if (durStatus === 'APPROVED_UNPAID_HALF' && Number(credit || 0) === 0) {
            effective_code = 'KP_HALF';
            label = 'Nghỉ không lương nửa ca';
            is_admin_adjusted = false;
            work_credit = 0;
            note = 'Nghỉ không lương nửa ca — có thể chấm công ca còn lại';
        } else if (isAdminFlag || isApprovedUnpaid || ['KL', 'KP', 'V', 'ABSENT'].includes(rawStatus)) {
            effective_code = 'KL';
            label = 'Nghỉ không lương';
            is_admin_adjusted = isAdminFlag || isApprovedUnpaid || !todayLog.check_in_time;
            work_credit = 0;
            note = isApprovedUnpaid ? 'Nghỉ không lương đã duyệt (0 công)' : 'Nghỉ không lương (0 công)';
        } else {
            effective_code = todayLog.check_out_time ? 'COMPLETED' : 'NONE';
            label = todayLog.check_out_time ? 'Chưa đủ công' : 'Chưa chấm công hôm nay';
            is_admin_adjusted = false;
            work_credit = 0;
            note = durStatus === 'INVALID_SHORT_DURATION'
                ? 'Đã chấm công ra (Thời gian làm việc ngắn)'
                : 'Chưa chấm công hôm nay';
        }
    } else if (rawStatus === '0.5') {
        effective_code = '0.5';
        label = 'Nửa công (0,5)';
        is_admin_adjusted = isAdminFlag || (!todayLog.check_in_time && !todayLog.check_out_time);
        work_credit = credit !== null ? credit : 0.5;
        note = 'Ghi nhận nửa công (0,5 công)';
    } else if (rawStatus === '1') {
        if (durStatus === 'AUTO_ACCOUNTANT') {
            effective_code = 'AUTO_ACCOUNTANT';
            label = 'Tự động tính công Kế toán';
            is_admin_adjusted = false;
            work_credit = credit !== null ? credit : 1;
            note = 'Tự động tính công Kế toán (1 công)';
        } else {
            effective_code = '1';
            label = 'Đủ 1 công';
            is_admin_adjusted = isAdminFlag || (!todayLog.check_in_time && !todayLog.check_out_time);
            work_credit = credit !== null ? credit : 1;
            note = is_admin_adjusted ? 'Đã được Quản trị viên xác nhận đủ 1 công' : 'Đủ 1 công';
        }
    }

    return {
        date: todayStr,
        effective_code,
        label,
        is_admin_adjusted: Boolean(is_admin_adjusted),
        is_auto_accountant: durStatus === 'AUTO_ACCOUNTANT',
        is_holiday,
        holiday_name,
        work_credit,
        ot_hours: otHours,
        check_in_time: todayLog.check_in_time || null,
        check_out_time: todayLog.check_out_time || null,
        duration_status: todayLog.duration_status || null,
        note
    };
}

const SHIFT_DEFINITIONS = {
    FULL_DAY: { code: 'FULL_DAY', label: 'Ca hành chính', start: '08:00', end: '17:30' },
    MORNING_SHIFT: { code: 'MORNING_SHIFT', label: 'Ca sáng', start: '07:30', end: '12:00' },
    AFTERNOON_SHIFT: { code: 'AFTERNOON_SHIFT', label: 'Ca chiều', start: '13:30', end: '17:30' },
    NIGHT_SHIFT: { code: 'NIGHT_SHIFT', label: 'Ca tối', start: '18:00', end: '22:00' }
};

function normalizeTimeHHMM(val, fallback) {
    if (!val || typeof val !== 'string') return fallback;
    const m = val.trim().match(/^(\d{1,2}):(\d{2})/);
    if (!m) return fallback;
    const hh = Math.min(23, Math.max(0, parseInt(m[1], 10)));
    return `${String(hh).padStart(2, '0')}:${m[2]}`;
}

function resolveEmployeeWorkSchedule({
    emp = {},
    cs = {},
    activeShiftCode = 'FULL_DAY',
    hasMorningHalfLeave = false,
    hasAfternoonHalfLeave = false,
    hasRequestedShift = false
} = {}) {
    const def = SHIFT_DEFINITIONS[activeShiftCode] || SHIFT_DEFINITIONS.FULL_DAY;
    const morningStartStr = normalizeTimeHHMM(cs.work_start, '08:00');
    const lunchStartStr = normalizeTimeHHMM(cs.lunch_start, '12:00');
    const lunchEndStr = normalizeTimeHHMM(cs.lunch_end, '13:30');
    const afternoonEndStr = normalizeTimeHHMM(cs.work_end, '17:30');

    let baseStart = morningStartStr;
    let baseEnd = afternoonEndStr;
    if (activeShiftCode === 'NIGHT_SHIFT') {
        baseStart = def.start;
        baseEnd = def.end;
    } else if (activeShiftCode === 'MORNING_SHIFT') {
        baseStart = morningStartStr;
        baseEnd = lunchStartStr;
    } else if (activeShiftCode === 'AFTERNOON_SHIFT') {
        baseStart = lunchEndStr;
        baseEnd = afternoonEndStr;
    } else {
        baseStart = (hasMorningHalfLeave && !hasRequestedShift) ? lunchEndStr : morningStartStr;
        baseEnd = (hasAfternoonHalfLeave && !hasRequestedShift) ? lunchStartStr : afternoonEndStr;
    }

    const hasCustomStart = Boolean(emp.custom_start_time && String(emp.custom_start_time).trim());
    const hasCustomEnd = Boolean(emp.custom_end_time && String(emp.custom_end_time).trim());

    const workStartStr = (!hasMorningHalfLeave && !hasRequestedShift && hasCustomStart)
        ? normalizeTimeHHMM(emp.custom_start_time, baseStart)
        : baseStart;
    const workEndStr = (!hasAfternoonHalfLeave && !hasRequestedShift && hasCustomEnd)
        ? normalizeTimeHHMM(emp.custom_end_time, baseEnd)
        : baseEnd;

    return {
        morningStartStr,
        afternoonEndStr,
        workStartStr,
        workEndStr,
        lunchStartStr,
        lunchEndStr,
        hasCustomSchedule: Boolean((!hasMorningHalfLeave && !hasRequestedShift && hasCustomStart) || (!hasAfternoonHalfLeave && !hasRequestedShift && hasCustomEnd))
    };
}

function createEmptyDateRequestEffect() {
    return {
        hasMorningPaidHalfLeave: false,
        hasAfternoonPaidHalfLeave: false,
        hasFullPaidLeave: false,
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

async function fetchCompanyShiftSettings(dbQuery = query) {
    const csRows = await dbQuery(
        'SELECT work_start, lunch_start, lunch_end, work_end, grace_period_minutes, late_policy_type, free_late_occurrences, max_late_minutes_for_half_day, free_late_exempts_halfday FROM company_settings LIMIT 1'
    ).catch(() => []);
    return (csRows && csRows[0]) ? csRows[0] : {};
}

async function getApprovedRequestEffectsForEmployeeMonth(employeeId, month, year, dbQuery = query, companySettings = null) {
    const m = parseInt(month, 10);
    const y = parseInt(year, 10);
    if (!employeeId || !Number.isInteger(m) || !Number.isInteger(y)) {
        const emptyMap = new Map();
        emptyMap.rawRequests = [];
        return emptyMap;
    }
    const { startDateStr, monthEndInclusive } = getMonthDateBounds(m, y);
    const cs = companySettings || await fetchCompanyShiftSettings(dbQuery);
    const rows = await dbQuery(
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
        [employeeId, `${monthEndInclusive} 23:59:59`, `${startDateStr} 00:00:00`, startDateStr, monthEndInclusive]
    ).catch(() => []);

    const effectsMap = buildApprovedRequestEffectsByDate({
        requests: rows || [],
        rangeStartIso: startDateStr,
        rangeEndIso: monthEndInclusive,
        workStartStr: normalizeTimeHHMM(cs.work_start, '08:00'),
        lunchStartStr: normalizeTimeHHMM(cs.lunch_start, '12:00'),
        lunchEndStr: normalizeTimeHHMM(cs.lunch_end, '13:30'),
        workEndStr: normalizeTimeHHMM(cs.work_end, '17:30')
    });
    effectsMap.rawRequests = rows || [];
    return effectsMap;
}

async function getApprovedRequestEffectsForDate(employeeId, dateIso, dbQuery = query, companySettings = null) {
    const cleanIso = normalizePureIsoDate(dateIso);
    if (!employeeId || !cleanIso) return createEmptyDateRequestEffect();
    const cs = companySettings || await fetchCompanyShiftSettings(dbQuery);
    const rows = await dbQuery(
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
               OR request_date = ?
           )
         ORDER BY request_date ASC, id ASC`,
        [employeeId, `${cleanIso} 23:59:59`, `${cleanIso} 00:00:00`, cleanIso]
    ).catch(() => []);

    const effectsMap = buildApprovedRequestEffectsByDate({
        requests: rows || [],
        rangeStartIso: cleanIso,
        rangeEndIso: cleanIso,
        workStartStr: normalizeTimeHHMM(cs.work_start, '08:00'),
        lunchStartStr: normalizeTimeHHMM(cs.lunch_start, '12:00'),
        lunchEndStr: normalizeTimeHHMM(cs.lunch_end, '13:30'),
        workEndStr: normalizeTimeHHMM(cs.work_end, '17:30')
    });
    return effectsMap.get(cleanIso) || createEmptyDateRequestEffect();
}

class AttendanceService {
    async getApprovedRequestEffectsForEmployeeMonth(employeeId, month, year, dbQuery = query, companySettings = null) {
        return getApprovedRequestEffectsForEmployeeMonth(employeeId, month, year, dbQuery, companySettings);
    }

    async getApprovedRequestEffectsForDate(employeeId, dateIso, dbQuery = query, companySettings = null) {
        return getApprovedRequestEffectsForDate(employeeId, dateIso, dbQuery, companySettings);
    }

    async ensurePastUnclosedCheckinsSettled(month = null, year = null, { todayOverride = null, employeeId = null } = {}) {
        const todayVN = todayOverride || getVietnamDateString(new Date());
        const params = [todayVN];
        let sql = `
            SELECT id, employee_id, DATE_FORMAT(record_date, '%Y-%m-%d') as record_date_iso,
                   status, check_in_time, check_out_time, late_minutes, work_credit, duration_status,
                   COALESCE(shift_type, 'FULL_DAY') as shift_type, proxy_by
            FROM attendance_logs
            WHERE record_date < ?
              AND check_in_time IS NOT NULL AND TRIM(check_in_time) != ''
              AND (check_out_time IS NULL OR TRIM(check_out_time) = '')
              AND (duration_status IS NULL OR (
                  duration_status NOT LIKE 'ADMIN_ADJUSTED%'
                  AND duration_status NOT LIKE 'MANUAL%'
                  AND duration_status NOT LIKE 'APPROVED%'
                  AND duration_status NOT IN ('AUTO_ACCOUNTANT', 'AUTO_SETTLED_NEXT_DAY', 'FORGOT_CHECKOUT_MORNING', 'FORGOT_CHECKOUT_AFTERNOON')
              ))
              AND status NOT IN ('P', 'L', 'KP', 'KL', 'V', 'OT', '1/OT')
              AND (proxy_by IS NULL OR TRIM(proxy_by) = '')
              AND (proxy_note IS NULL OR TRIM(proxy_note) = '')
        `;
        if (month && year) {
            const m = parseInt(month, 10);
            const y = parseInt(year, 10);
            if (Number.isInteger(m) && Number.isInteger(y)) {
                const { startDateStr, endDateStr } = getMonthDateBounds(m, y);
                sql += ' AND record_date >= ? AND record_date < ?';
                params.push(startDateStr, endDateStr);
            }
        }
        if (employeeId) {
            sql += ' AND employee_id = ?';
            params.push(employeeId);
        }
        const unclosedRows = await query(sql, params).catch(() => []);
        if (!unclosedRows || unclosedRows.length === 0) {
            return { settled_count: 0 };
        }

        const cs = await fetchCompanyShiftSettings(query);
        const workStartStr = normalizeTimeHHMM(cs.work_start, '08:00');
        const lunchStartStr = normalizeTimeHHMM(cs.lunch_start, '12:00');
        const lunchEndStr = normalizeTimeHHMM(cs.lunch_end, '13:30');
        const workEndStr = normalizeTimeHHMM(cs.work_end, '17:30');
        const graceMinutes = (cs.grace_period_minutes !== undefined && cs.grace_period_minutes !== null)
            ? Math.max(0, Number(cs.grace_period_minutes) || 0)
            : 15;

        const empIds = [...new Set(unclosedRows.map((r) => r.employee_id).filter(Boolean))];
        const minDate = unclosedRows.reduce((acc, r) => (r.record_date_iso < acc ? r.record_date_iso : acc), unclosedRows[0].record_date_iso);
        const maxDate = unclosedRows.reduce((acc, r) => (r.record_date_iso > acc ? r.record_date_iso : acc), unclosedRows[0].record_date_iso);
        const empPh = empIds.map(() => '?').join(',');

        const [empRows, reqRows] = await Promise.all([
            query(
                `SELECT ma_nv, COALESCE(shift_type, 'FULL_DAY') as shift_type, custom_start_time, custom_end_time
                 FROM employees WHERE ma_nv IN (${empPh})`,
                empIds
            ).catch(() => []),
            query(
                `SELECT id, employee_id, request_type, reason, status,
                        correction_mode, check_in_time, check_out_time,
                        shift_scope, estimated_units, estimated_hours, approved_by,
                        DATE_FORMAT(request_date, '%Y-%m-%d') as request_date_iso,
                        DATE_FORMAT(start_datetime, '%Y-%m-%d %H:%i:%s') as start_datetime_str,
                        DATE_FORMAT(end_datetime, '%Y-%m-%d %H:%i:%s') as end_datetime_str
                 FROM requests
                 WHERE employee_id IN (${empPh})
                   AND status = 'approved'
                   AND (
                       (start_datetime IS NOT NULL AND end_datetime IS NOT NULL AND start_datetime <= ? AND end_datetime >= ?)
                       OR (request_date >= ? AND request_date <= ?)
                   )`,
                [...empIds, `${maxDate} 23:59:59`, `${minDate} 00:00:00`, minDate, maxDate]
            ).catch(() => [])
        ]);

        const empById = new Map((empRows || []).map((e) => [e.ma_nv, e]));
        const reqsByEmp = new Map();
        for (const r of reqRows || []) {
            if (!reqsByEmp.has(r.employee_id)) reqsByEmp.set(r.employee_id, []);
            reqsByEmp.get(r.employee_id).push(r);
        }

        const effectsByEmp = new Map();
        for (const id of empIds) {
            effectsByEmp.set(
                id,
                buildApprovedRequestEffectsByDate({
                    requests: reqsByEmp.get(id) || [],
                    rangeStartIso: minDate,
                    rangeEndIso: maxDate,
                    workStartStr,
                    lunchStartStr,
                    lunchEndStr,
                    workEndStr
                })
            );
        }

        let settledCount = 0;
        for (const row of unclosedRows) {
            const emp = empById.get(row.employee_id) || {};
            const empEffects = effectsByEmp.get(row.employee_id);
            const eff = (empEffects && empEffects.get(row.record_date_iso)) || createEmptyDateRequestEffect();
            const settled = settleForgotCheckOut({
                checkInTime: row.check_in_time,
                workStartStr,
                lunchStartStr,
                lunchEndStr,
                workEndStr,
                shiftCode: row.shift_type || emp.shift_type || 'FULL_DAY',
                customStartStr: emp.custom_start_time ? normalizeTimeHHMM(emp.custom_start_time, null) : null,
                customEndStr: emp.custom_end_time ? normalizeTimeHHMM(emp.custom_end_time, null) : null,
                graceMinutes,
                approvedWaiverWindows: eff.waiverWindows,
                existingLateMinutes: row.late_minutes,
                hasMorningPaidLeave: eff.hasMorningPaidHalfLeave,
                hasAfternoonPaidLeave: eff.hasAfternoonPaidHalfLeave,
                hasMorningUnpaidLeave: eff.hasApprovedUnpaidHalfMorning,
                hasAfternoonUnpaidLeave: eff.hasApprovedUnpaidHalfAfternoon
            });
            const linkedIdsStr = eff.linkedRequests.length > 0
                ? eff.linkedRequests.map((x) => x.id).filter(Boolean).join(',').slice(0, 255)
                : '';

            const upd = await query(
                `UPDATE attendance_logs
                 SET status = ?,
                     work_credit = ?,
                     duration_status = ?,
                     morning_worked_minutes = ?,
                     afternoon_worked_minutes = ?,
                     work_hours = ?,
                     late_minutes = ?,
                     early_leave_minutes = 0,
                     linked_request_ids = COALESCE(NULLIF(?, ''), linked_request_ids)
                 WHERE id = ?
                   AND (check_out_time IS NULL OR TRIM(check_out_time) = '')
                   AND (duration_status IS NULL OR (
                       duration_status NOT LIKE 'ADMIN_ADJUSTED%'
                       AND duration_status NOT LIKE 'MANUAL%'
                       AND duration_status NOT LIKE 'APPROVED%'
                       AND duration_status != 'AUTO_ACCOUNTANT'
                   ))`,
                [
                    settled.status,
                    settled.work_credit,
                    settled.duration_status,
                    settled.morning_worked_minutes,
                    settled.afternoon_worked_minutes,
                    settled.work_hours,
                    settled.late_minutes,
                    linkedIdsStr,
                    row.id
                ]
            ).catch(() => ({ affectedRows: 0 }));
            if (Number(upd?.affectedRows) > 0) settledCount += 1;
        }
        return { settled_count: settledCount };
    }

    async recalculateAttendanceRowWithApprovedRequests(employeeId, dateIso, { txQuery = query, currentUser = null } = {}) {
        const cleanIso = normalizePureIsoDate(dateIso);
        if (!employeeId || !cleanIso) return null;

        const todayVN = getVietnamDateString(new Date());
        const empRows = await txQuery(
            "SELECT ma_nv, role, COALESCE(shift_type, 'FULL_DAY') as shift_type, custom_start_time, custom_end_time FROM employees WHERE ma_nv = ? LIMIT 1",
            [employeeId]
        );
        const emp = (empRows && empRows[0]) ? empRows[0] : {};
        const cs = await fetchCompanyShiftSettings(txQuery);
        const attRows = await txQuery(
            `SELECT ${ATTENDANCE_LOG_FIELDS} FROM attendance_logs WHERE employee_id = ? AND record_date = ? FOR UPDATE`,
            [employeeId, cleanIso]
        );
        const att = (attRows && attRows[0]) ? attRows[0] : null;
        const otRegRows = await txQuery(
            "SELECT expected_hours FROM ot_registrations WHERE employee_id = ? AND work_date = ? AND status = 'approved' LIMIT 1",
            [employeeId, cleanIso]
        ).catch(() => []);

        const effects = await getApprovedRequestEffectsForDate(employeeId, cleanIso, txQuery, cs);
        const linkedIdsStr = effects.linkedRequests.length > 0
            ? effects.linkedRequests.map((x) => x.id).filter(Boolean).join(',').slice(0, 255)
            : null;

        const workStartStr = normalizeTimeHHMM(cs.work_start, '08:00');
        const lunchStartStr = normalizeTimeHHMM(cs.lunch_start, '12:00');
        const lunchEndStr = normalizeTimeHHMM(cs.lunch_end, '13:30');
        const workEndStr = normalizeTimeHHMM(cs.work_end, '17:30');
        const graceMinutes = (cs.grace_period_minutes !== undefined && cs.grace_period_minutes !== null)
            ? Math.max(0, Number(cs.grace_period_minutes) || 0)
            : 15;
        const shiftCode = att?.shift_type || emp.shift_type || 'FULL_DAY';
        const customStartStr = emp.custom_start_time ? normalizeTimeHHMM(emp.custom_start_time, null) : null;
        const customEndStr = emp.custom_end_time ? normalizeTimeHHMM(emp.custom_end_time, null) : null;

        const regOtHours = (otRegRows && otRegRows[0]) ? (Number(otRegRows[0].expected_hours) || 0) : 0;
        const hasApprovedOt = Boolean((otRegRows && otRegRows.length > 0) || effects.otHours > 0);
        const approvedOtHours = Math.max(regOtHours, effects.otHours || 0);

        // Nếu có đơn Công tác cả ngày đã duyệt -> đảm bảo đủ 1 công hiện trường
        if (effects.hasBusinessTrip) {
            const nextStatus = hasApprovedOt || (Number(att?.ot_hours) || 0) > 0 ? '1/OT' : '1';
            const nextOt = Math.max(Number(att?.ot_hours) || 0, approvedOtHours);
            await txQuery(
                `INSERT INTO attendance_logs (
                    employee_id, record_date, status, ot_hours, work_credit, duration_status,
                    work_location_type, location_name, late_minutes, early_leave_minutes,
                    linked_request_ids, is_suspicious, is_low_trust
                 ) VALUES (?, ?, ?, ?, 1.00, 'APPROVED_BUSINESS_TRIP', 'FIELD_WORK', 'Đi công tác (Đơn đã duyệt)', 0, 0, ?, 0, 0)
                 ON DUPLICATE KEY UPDATE
                    status = VALUES(status),
                    ot_hours = GREATEST(COALESCE(ot_hours, 0), VALUES(ot_hours)),
                    work_credit = GREATEST(COALESCE(work_credit, 0), 1.00),
                    duration_status = COALESCE(NULLIF(duration_status, ''), 'APPROVED_BUSINESS_TRIP'),
                    work_location_type = 'FIELD_WORK',
                    late_minutes = 0,
                    early_leave_minutes = 0,
                    linked_request_ids = VALUES(linked_request_ids),
                    is_suspicious = 0,
                    is_low_trust = 0`,
                [employeeId, cleanIso, nextStatus, nextOt, linkedIdsStr]
            );
            return { employee_id: employeeId, record_date: cleanIso, status: nextStatus, work_credit: 1, linked_request_ids: linkedIdsStr };
        }

        // Xác định giờ vào / giờ ra hiệu lực (kết hợp log thực tế + đơn bổ sung công đã duyệt)
        let effectiveIn = att?.check_in_time || null;
        let effectiveOut = att?.check_out_time || null;
        if (effects.compensationRequests.length > 0) {
            const latestComp = effects.compensationRequests[effects.compensationRequests.length - 1];
            const mode = String(latestComp.correction_mode || '').toUpperCase();
            const reqIn = latestComp.check_in_time || null;
            const reqOut = latestComp.check_out_time || null;
            if (mode === 'BOTH' || mode === 'SHIFT_CHANGE') {
                effectiveIn = reqIn || effectiveIn || `${workStartStr}:00`;
                effectiveOut = reqOut || effectiveOut || `${workEndStr}:00`;
            } else if (mode === 'CHECK_IN') {
                effectiveIn = reqIn || effectiveIn || `${workStartStr}:00`;
            } else if (mode === 'CHECK_OUT') {
                effectiveOut = reqOut || effectiveOut || `${workEndStr}:00`;
            } else {
                if (reqIn) effectiveIn = reqIn;
                if (reqOut) effectiveOut = reqOut;
            }
        }

        // Trường hợp có cả Giờ Vào & Giờ Ra
        if (effectiveIn && effectiveOut) {
            const lateAndEarly = computeLateAndEarlyMinutes({
                checkInTime: effectiveIn,
                checkOutTime: effectiveOut,
                morningStartStr: shiftCode === 'NIGHT_SHIFT' ? SHIFT_DEFINITIONS.NIGHT_SHIFT.start : workStartStr,
                morningEndStr: lunchStartStr,
                afternoonStartStr: lunchEndStr,
                afternoonEndStr: shiftCode === 'NIGHT_SHIFT' ? SHIFT_DEFINITIONS.NIGHT_SHIFT.end : workEndStr,
                shiftCode,
                customStartStr,
                customEndStr,
                graceMinutes,
                approvedWaiverWindows: effects.waiverWindows,
                hasMorningPaidLeave: effects.hasMorningPaidHalfLeave,
                hasAfternoonPaidLeave: effects.hasAfternoonPaidHalfLeave,
                hasMorningLeave: effects.hasApprovedUnpaidHalfMorning,
                hasAfternoonLeave: effects.hasApprovedUnpaidHalfAfternoon
            });

            const policyType = String(cs.late_policy_type || 'PER_MINUTE').toUpperCase();
            const maxLateHalfDay = Math.max(1, Number(cs.max_late_minutes_for_half_day ?? 60) || 60);
            let wasDeductedHalfDayLate = false;
            if (policyType === 'DEDUCT_WORKDAY' && lateAndEarly.late_minutes > maxLateHalfDay) {
                const freeLateCount = cs.free_late_occurrences !== undefined && cs.free_late_occurrences !== null
                    ? Math.max(0, Number(cs.free_late_occurrences))
                    : 3;
                const freeExemptsHalfday = Boolean(
                    cs.free_late_exempts_halfday === true ||
                    cs.free_late_exempts_halfday === 1 ||
                    String(cs.free_late_exempts_halfday) === '1'
                );
                if (!freeExemptsHalfday) {
                    wasDeductedHalfDayLate = true;
                } else {
                    const [cY, cM] = cleanIso.split('-').map(Number);
                    const priorRows = await txQuery(
                        'SELECT COUNT(*) as cnt FROM attendance_logs WHERE employee_id = ? AND MONTH(record_date) = ? AND YEAR(record_date) = ? AND record_date != ? AND late_minutes > 0',
                        [employeeId, cM, cY, cleanIso]
                    ).catch(() => []);
                    if (Number(priorRows?.[0]?.cnt || 0) >= freeLateCount) {
                        wasDeductedHalfDayLate = true;
                    }
                }
            }

            const misaEval = evaluateMisaDailyAttendance({
                checkInTime: effectiveIn,
                checkOutTime: effectiveOut,
                workStartStr: shiftCode === 'NIGHT_SHIFT' ? (customStartStr || SHIFT_DEFINITIONS.NIGHT_SHIFT.start) : workStartStr,
                lunchStartStr,
                lunchEndStr,
                workEndStr: shiftCode === 'NIGHT_SHIFT' ? (customEndStr || SHIFT_DEFINITIONS.NIGHT_SHIFT.end) : workEndStr,
                shiftCode,
                hasMorningPaidHalfLeave: effects.hasMorningPaidHalfLeave,
                hasAfternoonPaidHalfLeave: effects.hasAfternoonPaidHalfLeave,
                wasDeductedHalfDayLate,
                hasApprovedOt,
                approvedOtHours,
                existingOtHours: Number(att?.ot_hours) || 0,
                earlyLeaveMinutesOverride: lateAndEarly.early_leave_minutes,
                approvedWaiverWindows: effects.waiverWindows
            });

            const finalStatus = effects.hasFullPaidLeave ? 'P' : misaEval.status;
            const finalCredit = effects.hasFullPaidLeave ? 1 : misaEval.work_credit;
            const finalDurStatus = effects.hasFullPaidLeave ? 'APPROVED_PAID_LEAVE' : misaEval.duration_status;

            await txQuery(
                `INSERT INTO attendance_logs (
                    employee_id, record_date, status, check_in_time, check_out_time,
                    late_minutes, early_leave_minutes, work_hours,
                    morning_worked_minutes, afternoon_worked_minutes, work_credit, duration_status,
                    ot_hours, linked_request_ids, is_suspicious, is_low_trust
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)
                 ON DUPLICATE KEY UPDATE
                    status = VALUES(status),
                    check_in_time = VALUES(check_in_time),
                    check_out_time = VALUES(check_out_time),
                    late_minutes = VALUES(late_minutes),
                    early_leave_minutes = VALUES(early_leave_minutes),
                    work_hours = VALUES(work_hours),
                    morning_worked_minutes = VALUES(morning_worked_minutes),
                    afternoon_worked_minutes = VALUES(afternoon_worked_minutes),
                    work_credit = VALUES(work_credit),
                    duration_status = VALUES(duration_status),
                    ot_hours = VALUES(ot_hours),
                    linked_request_ids = VALUES(linked_request_ids),
                    is_suspicious = 0,
                    is_low_trust = 0`,
                [
                    employeeId,
                    cleanIso,
                    finalStatus,
                    effectiveIn,
                    effectiveOut,
                    effects.hasFullPaidLeave ? 0 : lateAndEarly.late_minutes,
                    effects.hasFullPaidLeave ? 0 : misaEval.early_leave_minutes,
                    misaEval.work_hours,
                    misaEval.morning_worked_minutes,
                    misaEval.afternoon_worked_minutes,
                    finalCredit,
                    finalDurStatus,
                    misaEval.ot_hours,
                    linkedIdsStr
                ]
            );
            return {
                employee_id: employeeId,
                record_date: cleanIso,
                status: finalStatus,
                work_credit: finalCredit,
                duration_status: finalDurStatus,
                late_minutes: effects.hasFullPaidLeave ? 0 : lateAndEarly.late_minutes,
                early_leave_minutes: effects.hasFullPaidLeave ? 0 : misaEval.early_leave_minutes,
                linked_request_ids: linkedIdsStr
            };
        }

        // Trường hợp chỉ có Giờ Vào (chưa có Giờ Ra)
        if (effectiveIn && !effectiveOut) {
            if (cleanIso < todayVN && !effects.hasFullPaidLeave) {
                const settled = settleForgotCheckOut({
                    checkInTime: effectiveIn,
                    workStartStr,
                    lunchStartStr,
                    lunchEndStr,
                    workEndStr,
                    shiftCode,
                    customStartStr,
                    customEndStr,
                    graceMinutes,
                    approvedWaiverWindows: effects.waiverWindows,
                    existingLateMinutes: att?.late_minutes,
                    hasMorningPaidLeave: effects.hasMorningPaidHalfLeave,
                    hasAfternoonPaidLeave: effects.hasAfternoonPaidHalfLeave,
                    hasMorningUnpaidLeave: effects.hasApprovedUnpaidHalfMorning,
                    hasAfternoonUnpaidLeave: effects.hasApprovedUnpaidHalfAfternoon
                });
                await txQuery(
                    `INSERT INTO attendance_logs (
                        employee_id, record_date, status, check_in_time,
                        late_minutes, early_leave_minutes, work_hours,
                        morning_worked_minutes, afternoon_worked_minutes, work_credit, duration_status,
                        linked_request_ids, is_suspicious, is_low_trust
                     ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 0, 0)
                     ON DUPLICATE KEY UPDATE
                        status = VALUES(status),
                        check_in_time = VALUES(check_in_time),
                        late_minutes = VALUES(late_minutes),
                        early_leave_minutes = 0,
                        work_hours = VALUES(work_hours),
                        morning_worked_minutes = VALUES(morning_worked_minutes),
                        afternoon_worked_minutes = VALUES(afternoon_worked_minutes),
                        work_credit = VALUES(work_credit),
                        duration_status = VALUES(duration_status),
                        linked_request_ids = VALUES(linked_request_ids),
                        is_suspicious = 0,
                        is_low_trust = 0`,
                    [
                        employeeId,
                        cleanIso,
                        settled.status,
                        effectiveIn,
                        settled.late_minutes,
                        settled.work_hours,
                        settled.morning_worked_minutes,
                        settled.afternoon_worked_minutes,
                        settled.work_credit,
                        settled.duration_status,
                        linkedIdsStr
                    ]
                );
                return { ...settled, employee_id: employeeId, record_date: cleanIso, linked_request_ids: linkedIdsStr };
            }

            if (effects.hasFullPaidLeave) {
                await txQuery(
                    `INSERT INTO attendance_logs (employee_id, record_date, status, work_credit, duration_status, late_minutes, early_leave_minutes, linked_request_ids)
                     VALUES (?, ?, 'P', 1.00, 'APPROVED_PAID_LEAVE', 0, 0, ?)
                     ON DUPLICATE KEY UPDATE status = 'P', work_credit = 1.00, duration_status = 'APPROVED_PAID_LEAVE', late_minutes = 0, early_leave_minutes = 0, linked_request_ids = VALUES(linked_request_ids)`,
                    [employeeId, cleanIso, linkedIdsStr]
                );
                return { employee_id: employeeId, record_date: cleanIso, status: 'P', work_credit: 1, linked_request_ids: linkedIdsStr };
            }

            const lateOnly = computeLateAndEarlyMinutes({
                checkInTime: effectiveIn,
                checkOutTime: null,
                morningStartStr: workStartStr,
                morningEndStr: lunchStartStr,
                afternoonStartStr: lunchEndStr,
                afternoonEndStr: workEndStr,
                shiftCode,
                customStartStr,
                customEndStr,
                graceMinutes,
                approvedWaiverWindows: effects.waiverWindows,
                hasMorningPaidLeave: effects.hasMorningPaidHalfLeave,
                hasAfternoonPaidLeave: effects.hasAfternoonPaidHalfLeave,
                hasMorningLeave: effects.hasApprovedUnpaidHalfMorning,
                hasAfternoonLeave: effects.hasApprovedUnpaidHalfAfternoon
            });
            await txQuery(
                `INSERT INTO attendance_logs (
                    employee_id, record_date, status, check_in_time,
                    late_minutes, work_credit, duration_status, linked_request_ids, is_suspicious, is_low_trust
                 ) VALUES (?, ?, 'WORKING', ?, ?, 0.00, 'WORKING_IN_PROGRESS', ?, 0, 0)
                 ON DUPLICATE KEY UPDATE
                    status = 'WORKING',
                    check_in_time = VALUES(check_in_time),
                    late_minutes = VALUES(late_minutes),
                    work_credit = 0.00,
                    duration_status = 'WORKING_IN_PROGRESS',
                    linked_request_ids = VALUES(linked_request_ids),
                    is_suspicious = 0,
                    is_low_trust = 0`,
                [employeeId, cleanIso, effectiveIn, lateOnly.late_minutes, linkedIdsStr]
            );
            return {
                employee_id: employeeId,
                record_date: cleanIso,
                status: 'WORKING',
                work_credit: 0,
                duration_status: 'WORKING_IN_PROGRESS',
                late_minutes: lateOnly.late_minutes,
                linked_request_ids: linkedIdsStr
            };
        }

        // Trường hợp không có giờ vào/ra (chỉ có đơn phép / không lương / OT / chỉ có check-out bổ sung)
        if (effectiveOut && !effectiveIn) {
            await txQuery(
                `INSERT INTO attendance_logs (employee_id, record_date, status, work_credit, check_out_time, linked_request_ids, is_suspicious, is_low_trust)
                 VALUES (?, ?, '1', 1.00, ?, ?, 0, 0)
                 ON DUPLICATE KEY UPDATE status = '1', work_credit = 1.00, check_out_time = VALUES(check_out_time), linked_request_ids = VALUES(linked_request_ids), is_suspicious = 0, is_low_trust = 0`,
                [employeeId, cleanIso, effectiveOut, linkedIdsStr]
            );
            return { employee_id: employeeId, record_date: cleanIso, status: '1', work_credit: 1, linked_request_ids: linkedIdsStr };
        }

        if (effects.hasFullPaidLeave) {
            await txQuery(
                `INSERT INTO attendance_logs (employee_id, record_date, status, work_credit, duration_status, late_minutes, early_leave_minutes, linked_request_ids)
                 VALUES (?, ?, 'P', 1.00, 'APPROVED_PAID_LEAVE', 0, 0, ?)
                 ON DUPLICATE KEY UPDATE status = 'P', work_credit = 1.00, duration_status = 'APPROVED_PAID_LEAVE', late_minutes = 0, early_leave_minutes = 0, linked_request_ids = VALUES(linked_request_ids)`,
                [employeeId, cleanIso, linkedIdsStr]
            );
            return { employee_id: employeeId, record_date: cleanIso, status: 'P', work_credit: 1, linked_request_ids: linkedIdsStr };
        }
        if (effects.hasMorningPaidHalfLeave || effects.hasAfternoonPaidHalfLeave) {
            const halfDur = effects.hasMorningPaidHalfLeave ? 'MORNING_PAID_LEAVE' : 'AFTERNOON_PAID_LEAVE';
            await txQuery(
                `INSERT INTO attendance_logs (employee_id, record_date, status, work_credit, duration_status, late_minutes, early_leave_minutes, linked_request_ids)
                 VALUES (?, ?, '0.5', 0.50, ?, 0, 0, ?)
                 ON DUPLICATE KEY UPDATE status = '0.5', work_credit = 0.50, duration_status = VALUES(duration_status), late_minutes = 0, early_leave_minutes = 0, linked_request_ids = VALUES(linked_request_ids)`,
                [employeeId, cleanIso, halfDur, linkedIdsStr]
            );
            return { employee_id: employeeId, record_date: cleanIso, status: '0.5', work_credit: 0.5, duration_status: halfDur, linked_request_ids: linkedIdsStr };
        }
        if (effects.hasFullUnpaidLeave) {
            await txQuery(
                `INSERT INTO attendance_logs (employee_id, record_date, status, work_credit, duration_status, late_minutes, early_leave_minutes, linked_request_ids)
                 VALUES (?, ?, 'KP', 0.00, 'APPROVED_UNPAID_LEAVE', 0, 0, ?)
                 ON DUPLICATE KEY UPDATE status = 'KP', work_credit = 0.00, duration_status = 'APPROVED_UNPAID_LEAVE', late_minutes = 0, early_leave_minutes = 0, linked_request_ids = VALUES(linked_request_ids)`,
                [employeeId, cleanIso, linkedIdsStr]
            );
            return { employee_id: employeeId, record_date: cleanIso, status: 'KP', work_credit: 0, linked_request_ids: linkedIdsStr };
        }
        if (effects.hasApprovedUnpaidHalfMorning || effects.hasApprovedUnpaidHalfAfternoon) {
            if (cleanIso < todayVN) {
                await txQuery(
                    `INSERT INTO attendance_logs (employee_id, record_date, status, work_credit, duration_status, linked_request_ids)
                     VALUES (?, ?, 'KP', 0.00, 'APPROVED_UNPAID_HALF', ?)
                     ON DUPLICATE KEY UPDATE status = 'KP', work_credit = 0.00, duration_status = 'APPROVED_UNPAID_HALF', linked_request_ids = VALUES(linked_request_ids)`,
                    [employeeId, cleanIso, linkedIdsStr]
                );
                return { employee_id: employeeId, record_date: cleanIso, status: 'KP', work_credit: 0, linked_request_ids: linkedIdsStr };
            }
            if (att) {
                await txQuery('UPDATE attendance_logs SET linked_request_ids = ? WHERE employee_id = ? AND record_date = ?', [linkedIdsStr, employeeId, cleanIso]);
            }
            return { employee_id: employeeId, record_date: cleanIso, linked_request_ids: linkedIdsStr };
        }
        if (hasApprovedOt) {
            const nextStatus = att && ['1', '1/OT'].includes(String(att.status || '').toUpperCase()) ? '1/OT' : 'OT';
            const nextOt = Math.max(Number(att?.ot_hours) || 0, approvedOtHours);
            await txQuery(
                `INSERT INTO attendance_logs (employee_id, record_date, status, ot_hours, linked_request_ids)
                 VALUES (?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE status = VALUES(status), ot_hours = GREATEST(COALESCE(ot_hours, 0), VALUES(ot_hours)), linked_request_ids = VALUES(linked_request_ids)`,
                [employeeId, cleanIso, nextStatus, nextOt, linkedIdsStr]
            );
            return { employee_id: employeeId, record_date: cleanIso, status: nextStatus, ot_hours: nextOt, linked_request_ids: linkedIdsStr };
        }
        if (att && linkedIdsStr) {
            await txQuery(
                'UPDATE attendance_logs SET linked_request_ids = ? WHERE employee_id = ? AND record_date = ?',
                [linkedIdsStr, employeeId, cleanIso]
            );
        }
        return att ? { ...att, linked_request_ids: linkedIdsStr } : null;
    }

    async getAttendanceMatrix(month, year, pagination = {}) {
        const limit = Math.min(200, Math.max(1, parseInt(pagination.limit, 10) || 200));
        const page = Math.max(1, parseInt(pagination.page, 10) || 1);
        const offset = (page - 1) * limit;
        const todayStr = pagination?.todayOverride || getVietnamDateString(new Date());
        const m = parseInt(month, 10) || Number(todayStr.split('-')[1]);
        const y = parseInt(year, 10) || Number(todayStr.split('-')[0]);

        const emps = await query(
            `SELECT ma_nv, ho_ten, avatar_url, luong_cb, ngay_chinh_thuc, chuc_danh, status, has_insurance,
                    COALESCE(shift_type, 'FULL_DAY') as shift_type, custom_start_time, custom_end_time,
                    phu_cap_an_trua, phu_cap_xang_xe, phu_cap_nha_o, thuong_htcv, phu_cap_trach_nhiem, phu_cap_tiep_khach, custom_allowances,
                    COALESCE(NULLIF(department, ''), 'Khối Công trình') as department
             FROM employees
             WHERE (role IS NULL OR role != 'admin')
             ORDER BY ma_nv ASC LIMIT ? OFFSET ?`,
            [limit, offset]
        );
        if (!emps || emps.length === 0) return [];

        const { startDateStr, endDateStr, monthEndInclusive } = getMonthDateBounds(m, y);
        const empIds = emps.map((e) => e.ma_nv);
        const empPh = empIds.map(() => '?').join(',');

        const notificationService = require('./notificationService');
        const [csRows, logs, holidays, otRegs, approvedReqs, nameMap] = await Promise.all([
            query(`SELECT ${ATTENDANCE_COMPANY_SETTINGS_FIELDS} FROM company_settings LIMIT 1`).catch(() => []),
            query(
                `SELECT employee_id, DAY(record_date) as day,
                        DATE_FORMAT(record_date, '%Y-%m-%d') as record_date,
                        DATE_FORMAT(record_date, '%Y-%m-%d') as record_date_iso,
                        status, ot_hours, check_in_time, check_out_time,
                        late_minutes, early_leave_minutes, work_hours, work_credit, duration_status,
                        COALESCE(morning_worked_minutes, 0) as morning_worked_minutes,
                        COALESCE(afternoon_worked_minutes, 0) as afternoon_worked_minutes,
                        COALESCE(shift_type, 'FULL_DAY') as shift_type, linked_request_ids,
                        work_location_type, field_note, location_name, check_in_method,
                        check_in_device_id, check_in_device_name, check_in_device_warning,
                        check_out_device_id, check_out_device_name, check_out_device_warning,
                        device_warning_note, proxy_by, DAYOFWEEK(record_date) as dow
                 FROM attendance_logs
                 WHERE employee_id IN (${empPh}) AND record_date >= ? AND record_date < ?
                 ORDER BY record_date ASC`,
                [...empIds, startDateStr, endDateStr]
            ),
            query(
                "SELECT id, holiday_name, DATE_FORMAT(start_date, '%Y-%m-%d') as start_date, DATE_FORMAT(end_date, '%Y-%m-%d') as end_date, COALESCE(salary_multiplier, 3.00) as salary_multiplier FROM public_holidays ORDER BY start_date ASC"
            ).catch(() => []),
            query(
                `SELECT employee_id, work_date, expected_hours, status
                 FROM ot_registrations
                 WHERE employee_id IN (${empPh}) AND work_date >= ? AND work_date < ? AND status = 'approved'`,
                [...empIds, startDateStr, endDateStr]
            ).catch(() => []),
            query(
                `SELECT id, employee_id, request_type, reason, status,
                        correction_mode, check_in_time, check_out_time,
                        shift_scope, estimated_units, estimated_hours, approved_by,
                        DATE_FORMAT(request_date, '%Y-%m-%d') as request_date_iso,
                        DATE_FORMAT(start_datetime, '%Y-%m-%d %H:%i:%s') as start_datetime_str,
                        DATE_FORMAT(end_datetime, '%Y-%m-%d %H:%i:%s') as end_datetime_str
                 FROM requests
                 WHERE employee_id IN (${empPh})
                   AND status = 'approved'
                   AND (
                       (start_datetime IS NOT NULL AND end_datetime IS NOT NULL AND start_datetime <= ? AND end_datetime >= ?)
                       OR (request_date >= ? AND request_date <= ?)
                   )
                 ORDER BY request_date ASC, id ASC`,
                [...empIds, `${monthEndInclusive} 23:59:59`, `${startDateStr} 00:00:00`, startDateStr, monthEndInclusive]
            ).catch(() => []),
            notificationService.getPersonnelDisplayMap(query)
        ]);

        const companySettings = { ...((csRows && csRows[0]) ? csRows[0] : {}), today_vn_override: todayStr };
        const safeLogs = logs || [];
        const safeHolidays = holidays || [];
        const safeOtRegs = otRegs || [];
        const safeApprovedReqs = approvedReqs || [];
        const holidayMap = buildHolidayDateMap(safeHolidays, m, y);
        const daysInMonth = getDaysInMonth(m, y);

        return emps.map(emp => {
            const empLogs = safeLogs.filter(l => l.employee_id === emp.ma_nv);
            const empOtRegs = safeOtRegs.filter(r => r.employee_id === emp.ma_nv);
            const empReqs = safeApprovedReqs.filter(r => r.employee_id === emp.ma_nv);
            const calc = calculateEmployeeSalary({
                luong_cb: emp.luong_cb,
                month: m,
                year: y,
                ngay_chinh_thuc: emp.ngay_chinh_thuc,
                status: emp.status,
                chuc_danh: emp.chuc_danh,
                shift_type: emp.shift_type,
                custom_start_time: emp.custom_start_time,
                custom_end_time: emp.custom_end_time,
                logs: empLogs,
                holidays: safeHolidays,
                allowances: {
                    an_trua: emp.phu_cap_an_trua,
                    xang_xe: emp.phu_cap_xang_xe,
                    nha_o: emp.phu_cap_nha_o,
                    thuong_htcv: emp.thuong_htcv,
                    trach_nhiem: emp.phu_cap_trach_nhiem,
                    tiep_khach: emp.phu_cap_tiep_khach
                },
                custom_allowances: parseEmployeeCustomAllowances(emp),
                has_insurance: emp.has_insurance,
                otRegistrations: empOtRegs,
                approvedRequests: empReqs,
                companySettings
            });
            const calcByIso = new Map((calc.daily_breakdown || []).map((d) => [d.record_date_iso, d]));

            const days = Array(daysInMonth).fill('');
            const dayDetails = Array(daysInMonth).fill(null);
            empLogs.forEach(log => {
                if (log.day > 0 && log.day <= daysInMonth) {
                    const rawSt = String(log.status || '').trim().toUpperCase();
                    const rawDur = String(log.duration_status || '').trim().toUpperCase();
                    const isAdminAdj = rawDur.startsWith('ADMIN_ADJUSTED') || Boolean(log.proxy_by);
                    // V65: Không hiển thị Nghỉ không lương cho ngày hôm nay (>= todayStr) nếu chưa kết thúc ngày và không phải Admin chỉnh tay
                    if (
                        log.record_date >= todayStr &&
                        ['0', 'KL', 'KP', 'V', 'ABSENT'].includes(rawSt) &&
                        !isAdminAdj &&
                        !log.check_in_time
                    ) {
                        return;
                    }
                    const modes = parseAttendanceModes(log);
                    const c = calcByIso.get(log.record_date);
                    const finalStatus = c ? c.status : log.status;
                    days[log.day - 1] = finalStatus;
                    const resolvedLinkedReqs = (c ? c.linked_requests : []).map((lr) => {
                        const appName = lr.approved_by
                            ? notificationService.resolveDisplayActorName(lr.approved_by, nameMap, 'Quản trị viên')
                            : null;
                        return { ...lr, approved_by: appName, approved_by_name: appName, approver_name: appName };
                    });
                    const isSharedIn = String(log.check_in_device_warning || '').toUpperCase().includes('SHARED');
                    const isSharedOut = String(log.check_out_device_warning || '').toUpperCase().includes('SHARED');
                    const proxyByName = log.proxy_by
                        ? notificationService.resolveDisplayActorName(log.proxy_by, nameMap, 'Quản trị viên')
                        : null;
                    dayDetails[log.day - 1] = {
                        status: finalStatus,
                        check_in_time: log.check_in_time || null,
                        check_out_time: log.check_out_time || null,
                        late_minutes: c ? c.late_minutes : (Number(log.late_minutes) || 0),
                        early_minutes: c ? c.early_minutes : (Number(log.early_leave_minutes) || 0),
                        early_leave_minutes: c ? c.early_leave_minutes : (Number(log.early_leave_minutes) || 0),
                        ot_hours: Number(log.ot_hours) || 0,
                        duration_status: c ? c.duration_status : (log.duration_status || null),
                        shift_label: c ? c.shift_label : null,
                        standard_day_wage: c ? c.standard_day_wage : calc.unitDailyWage,
                        attendance_units: c ? c.attendance_units : 0,
                        paid_leave_units: c ? c.paid_leave_units : 0,
                        earned_units: c ? c.earned_units : (log.work_credit !== null ? Number(log.work_credit) : 0),
                        work_credit: c ? c.work_credit : (log.work_credit !== undefined && log.work_credit !== null ? Number(log.work_credit) : null),
                        gross_day_wage: c ? c.gross_day_wage : 0,
                        half_day_deduction: c ? c.half_day_deduction : 0,
                        late_penalty_amount: c ? c.late_penalty_amount : 0,
                        early_penalty_amount: c ? c.early_penalty_amount : 0,
                        net_day_income: c ? c.net_day_income : 0,
                        daily_earned_amount: c ? c.daily_earned_amount : 0,
                        linked_requests: resolvedLinkedReqs,
                        work_location_type: modes.is_field_work ? 'FIELD_WORK' : (log.work_location_type || 'OFFICE'),
                        check_in_mode: modes.check_in_mode,
                        check_out_mode: modes.check_out_mode,
                        work_mode: modes.work_mode,
                        is_field_work: modes.is_field_work,
                        is_auto_accountant: rawDur === 'AUTO_ACCOUNTANT',
                        field_note: log.field_note || null,
                        location_name: log.location_name || null,
                        proxy_by: proxyByName,
                        proxy_by_name: proxyByName,
                        actor_name: proxyByName,
                        check_in_device_id: log.check_in_device_id || null,
                        check_in_device_name: log.check_in_device_name ? normalizeCleanDeviceName(log.check_in_device_name) : null,
                        check_in_device_warning: isSharedIn ? log.check_in_device_warning : null,
                        check_out_device_id: log.check_out_device_id || null,
                        check_out_device_name: log.check_out_device_name ? normalizeCleanDeviceName(log.check_out_device_name) : null,
                        check_out_device_warning: isSharedOut ? log.check_out_device_warning : null,
                        device_warning_note: (isSharedIn || isSharedOut) && log.device_warning_note
                            ? notificationService.sanitizeDisplayText(log.device_warning_note, nameMap)
                            : null,
                        has_device_warning: Boolean(isSharedIn || isSharedOut),
                        attendance_note: c ? c.attendance_note : buildDailyAttendanceNote(log, companySettings)
                    };
                }
            });

            // Áp dụng các ngày lễ / đơn đã duyệt chưa có log trong attendance_logs
            for (let d = 1; d <= daysInMonth; d++) {
                if (days[d - 1]) continue;
                const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
                const c = calcByIso.get(iso);
                const hol = holidayMap[iso];
                if (c && (c.is_auto_holiday || (c.linked_requests && c.linked_requests.length > 0))) {
                    days[d - 1] = c.status;
                    const resolvedLinkedReqs = (c ? c.linked_requests : []).map((lr) => {
                        const appName = lr.approved_by
                            ? notificationService.resolveDisplayActorName(lr.approved_by, nameMap, 'Quản trị viên')
                            : null;
                        return { ...lr, approved_by: appName, approved_by_name: appName, approver_name: appName };
                    });
                    dayDetails[d - 1] = {
                        status: c.status,
                        check_in_time: null,
                        check_out_time: null,
                        late_minutes: 0,
                        early_minutes: 0,
                        early_leave_minutes: 0,
                        ot_hours: Number(c.ot_hours) || 0,
                        duration_status: c.duration_status || (hol ? 'AUTO_HOLIDAY' : null),
                        shift_label: c.shift_label,
                        standard_day_wage: c.standard_day_wage,
                        attendance_units: c.attendance_units,
                        paid_leave_units: c.paid_leave_units,
                        earned_units: c.earned_units,
                        work_credit: c.work_credit,
                        gross_day_wage: c.gross_day_wage,
                        half_day_deduction: c.half_day_deduction,
                        late_penalty_amount: c.late_penalty_amount,
                        early_penalty_amount: c.early_penalty_amount,
                        net_day_income: c.net_day_income,
                        daily_earned_amount: c.daily_earned_amount,
                        linked_requests: resolvedLinkedReqs,
                        is_holiday: Boolean(hol),
                        holiday_name: hol ? hol.holiday_name : null,
                        attendance_note: c.attendance_note
                    };
                } else if (hol) {
                    days[d - 1] = 'L';
                    dayDetails[d - 1] = {
                        status: 'L',
                        check_in_time: null,
                        check_out_time: null,
                        late_minutes: 0,
                        early_minutes: 0,
                        early_leave_minutes: 0,
                        ot_hours: 0,
                        duration_status: 'AUTO_HOLIDAY',
                        shift_label: 'Nghỉ lễ',
                        work_credit: 1,
                        earned_units: 1,
                        is_holiday: true,
                        holiday_name: hol.holiday_name,
                        attendance_note: `Nghỉ lễ hưởng nguyên lương (${hol.holiday_name})`
                    };
                }
            }
            return {
                ma_nv: emp.ma_nv,
                ho_ten: emp.ho_ten,
                avatar_url: emp.avatar_url || null,
                department: emp.department || 'Khối Công trình',
                total_work_days: calc.totalWorkDays,
                late_penalty_amount: calc.latePenaltyAmount,
                early_penalty_amount: calc.earlyPenaltyAmount,
                days: days,
                dayDetails
            };
        });
    }

    async getMyAttendance(ma_nv, month, year, nowOverride = null) {
        const refDate = nowOverride instanceof Date ? nowOverride : new Date();
        const todayStr = getVietnamDateString(refDate);
        const [todayY, todayM] = todayStr.split('-').map(Number);
        const m = parseInt(month, 10) || todayM;
        const y = parseInt(year, 10) || todayY;

        const empShiftRows = await query(
            `SELECT role, luong_cb, ngay_chinh_thuc, chuc_danh, status, has_insurance,
                    COALESCE(shift_type, 'FULL_DAY') as shift_type, custom_start_time, custom_end_time,
                    phu_cap_an_trua, phu_cap_xang_xe, phu_cap_nha_o, thuong_htcv, phu_cap_trach_nhiem, phu_cap_tiep_khach, custom_allowances
             FROM employees WHERE ma_nv = ? LIMIT 1`,
            [ma_nv]
        ).catch(() => []);
        const empRow = (empShiftRows && empShiftRows[0]) ? empShiftRows[0] : {};
        if (empRow.role === 'admin') {
            return {
                logs: [],
                days: [],
                today_record: null,
                forgotten_checkout: null,
                unclosed_previous_record: null,
                excluded_admin: true,
                shift_type: 'FULL_DAY',
                shift_info: { ...SHIFT_DEFINITIONS.FULL_DAY },
                summary: {
                    total_work_days: 0,
                    total_ot_hours: 0,
                    total_leave_days: 0,
                    late_count: 0,
                    total_late_minutes: 0,
                    on_time_count: 0
                }
            };
        }

        let accountantManualCheckin = null;
        if (empRow.role === 'accountant') {
            const perms = await getAccountantPermissions();
            accountantManualCheckin = Boolean(perms?.accountant_manual_checkin);
        }

        const { startDateStr, endDateStr, monthEndInclusive } = getMonthDateBounds(m, y);
        const notificationService = require('./notificationService');
        const [csRows, logs, holidays, otRegs, todayLogRows, nameMap, monthNonApprovedReqs] = await Promise.all([
            query(`SELECT ${ATTENDANCE_COMPANY_SETTINGS_FIELDS} FROM company_settings LIMIT 1`).catch(() => []),
            query(
                `SELECT DATE_FORMAT(record_date, '%Y-%m-%d') as record_date,
                        DATE_FORMAT(record_date, '%Y-%m-%d') as record_date_iso,
                        DATE_FORMAT(record_date, '%Y-%m-%d') as work_date,
                        status, ot_hours, check_in_time, check_out_time, late_minutes, early_leave_minutes, work_hours,
                        COALESCE(morning_worked_minutes, 0) as morning_worked_minutes,
                        COALESCE(afternoon_worked_minutes, 0) as afternoon_worked_minutes,
                        work_credit, duration_status, linked_request_ids,
                        is_suspicious, suspicious_reason, location_name, field_note, work_location_type, check_in_method,
                        check_in_device_id, check_in_device_name, check_in_device_warning,
                        check_out_device_id, check_out_device_name, check_out_device_warning, device_warning_note,
                        COALESCE(shift_type, 'FULL_DAY') as shift_type, proxy_by, proxy_note,
                        DAYOFWEEK(record_date) as dow
                 FROM attendance_logs
                 WHERE employee_id = ? AND record_date >= ? AND record_date < ?
                 ORDER BY record_date ASC`,
                [ma_nv, startDateStr, endDateStr]
            ),
            query(
                "SELECT id, holiday_name, DATE_FORMAT(start_date, '%Y-%m-%d') as start_date, DATE_FORMAT(end_date, '%Y-%m-%d') as end_date, COALESCE(salary_multiplier, 3.00) as salary_multiplier FROM public_holidays ORDER BY start_date ASC"
            ).catch(() => []),
            query(
                'SELECT employee_id, work_date, expected_hours, status FROM ot_registrations WHERE employee_id = ? AND work_date >= ? AND work_date < ? AND status = ?',
                [ma_nv, startDateStr, endDateStr, 'approved']
            ).catch(() => []),
            query(
                `SELECT id, employee_id,
                        DATE_FORMAT(record_date, '%Y-%m-%d') as record_date,
                        DATE_FORMAT(record_date, '%Y-%m-%d') as work_date,
                        check_in_time, check_out_time, status, ot_hours,
                        late_minutes, early_leave_minutes, work_hours,
                        COALESCE(morning_worked_minutes, 0) as morning_worked_minutes,
                        COALESCE(afternoon_worked_minutes, 0) as afternoon_worked_minutes,
                        work_credit, duration_status, linked_request_ids,
                        is_suspicious, suspicious_reason, location_name, field_note, work_location_type, check_in_method,
                        check_in_device_id, check_in_device_name, check_in_device_warning,
                        check_out_device_id, check_out_device_name, check_out_device_warning, device_warning_note,
                        COALESCE(shift_type, 'FULL_DAY') as shift_type, proxy_by, proxy_note
                 FROM attendance_logs
                 WHERE employee_id = ? AND record_date = ?
                 LIMIT 1`,
                [ma_nv, todayStr]
            ),
            notificationService.getPersonnelDisplayMap(query),
            query(
                `SELECT id, employee_id, request_type, reason, status,
                        correction_mode, check_in_time, check_out_time,
                        shift_scope, estimated_units, estimated_hours, approved_by,
                        DATE_FORMAT(request_date, '%Y-%m-%d') as request_date_iso,
                        DATE_FORMAT(start_datetime, '%Y-%m-%d') as start_date_iso,
                        DATE_FORMAT(end_datetime, '%Y-%m-%d') as end_date_iso
                 FROM requests
                 WHERE employee_id = ?
                   AND status IN ('pending', 'rejected')
                   AND (
                       (start_datetime IS NOT NULL AND end_datetime IS NOT NULL AND start_datetime <= ? AND end_datetime >= ?)
                       OR (request_date >= ? AND request_date < ?)
                   )
                 ORDER BY id DESC`,
                [ma_nv, `${monthEndInclusive} 23:59:59`, `${startDateStr} 00:00:00`, startDateStr, endDateStr]
            ).catch(() => [])
        ]);

        const cs = (csRows && csRows[0]) ? csRows[0] : {};
        const empShiftCode = (empRow.shift_type && SHIFT_DEFINITIONS[empRow.shift_type])
            ? empRow.shift_type
            : 'FULL_DAY';
        const shiftInfo = SHIFT_DEFINITIONS[empShiftCode];
        const schedule = resolveEmployeeWorkSchedule({ emp: empRow, cs, activeShiftCode: empShiftCode });

        const effectsMap = await getApprovedRequestEffectsForEmployeeMonth(ma_nv, m, y, query, cs);
        const approvedRequests = effectsMap.rawRequests || [];

        const calc = calculateEmployeeSalary({
            luong_cb: empRow.luong_cb,
            month: m,
            year: y,
            ngay_chinh_thuc: empRow.ngay_chinh_thuc,
            status: empRow.status,
            chuc_danh: empRow.chuc_danh,
            shift_type: empShiftCode,
            custom_start_time: empRow.custom_start_time,
            custom_end_time: empRow.custom_end_time,
            logs: logs || [],
            holidays: holidays || [],
            allowances: {
                an_trua: empRow.phu_cap_an_trua,
                xang_xe: empRow.phu_cap_xang_xe,
                nha_o: empRow.phu_cap_nha_o,
                thuong_htcv: empRow.thuong_htcv,
                trach_nhiem: empRow.phu_cap_trach_nhiem,
                tiep_khach: empRow.phu_cap_tiep_khach
            },
            custom_allowances: parseEmployeeCustomAllowances(empRow),
            has_insurance: empRow.has_insurance,
            otRegistrations: otRegs || [],
            approvedRequests,
            companySettings: { ...cs, today_vn_override: todayStr }
        });
        const calcByIso = new Map((calc.daily_breakdown || []).map((d) => [d.record_date_iso, d]));

        const holidayMap = buildHolidayDateMap(holidays || [], m, y);
        const todayRaw = todayLogRows && todayLogRows.length > 0 ? todayLogRows[0] : null;
        const today_effective_status = computeTodayEffectiveStatus({
            todayStr,
            todayLog: todayRaw,
            holidays: holidays || []
        });

        const validLogs = (logs || []).filter((l) => {
            const iso = String(l.record_date || '').slice(0, 10);
            const rawSt = String(l.status || '').trim().toUpperCase();
            const rawDur = String(l.duration_status || '').trim().toUpperCase();
            const isAdminAdj = rawDur.startsWith('ADMIN_ADJUSTED') || Boolean(l.proxy_by);
            if (iso >= todayStr && ['0', 'KL', 'KP', 'V', 'ABSENT'].includes(rawSt) && !isAdminAdj && !l.check_in_time) {
                return false;
            }
            return true;
        });

        const isCompensationReqType = (rawType) => {
            const up = String(rawType || '').trim().toUpperCase();
            return (
                up === 'ATTENDANCE_COMPENSATION' ||
                up === 'SUPPLEMENT' ||
                up === 'FIX_CHECKOUT' ||
                up.includes('BỔ SUNG CÔNG') ||
                up.includes('BO SUNG CONG') ||
                up.includes('QUÊN CHẤM') ||
                up.includes('QUEN CHAM')
            );
        };

        const nonApprovedByIso = new Map();
        (monthNonApprovedReqs || []).forEach((r) => {
            const sIso = r.start_date_iso || r.request_date_iso;
            const eIso = r.end_date_iso || sIso;
            if (!sIso) return;
            const cleanItem = {
                id: r.id,
                request_type: r.request_type,
                status: r.status,
                shift_scope: r.shift_scope || null,
                correction_mode: r.correction_mode || null,
                reason: r.reason || '',
                approved_by: r.approved_by || null
            };
            const pushDate = (isoKey) => {
                if (!isoKey || isoKey < startDateStr || isoKey >= endDateStr) return;
                if (!nonApprovedByIso.has(isoKey)) nonApprovedByIso.set(isoKey, []);
                nonApprovedByIso.get(isoKey).push(cleanItem);
            };
            if (!eIso || eIso <= sIso) {
                pushDate(sIso);
            } else {
                const startD = new Date(`${sIso}T00:00:00Z`);
                const endD = new Date(`${eIso}T00:00:00Z`);
                if (!Number.isNaN(startD.getTime()) && !Number.isNaN(endD.getTime())) {
                    const maxSpan = 31;
                    for (let step = 0; step <= maxSpan; step += 1) {
                        const cur = new Date(startD.getTime() + step * 86400000);
                        if (cur > endD) break;
                        pushDate(cur.toISOString().slice(0, 10));
                    }
                } else {
                    pushDate(sIso);
                }
            }
        });

        const existingDates = new Set(validLogs.map((l) => String(l.record_date || '').slice(0, 10)).filter(Boolean));
        const mapLinkedRequestsClean = (list, extraList = []) => {
            const seen = new Set();
            const merged = [];
            [...(list || []), ...(extraList || [])].forEach((lr) => {
                if (!lr) return;
                const dedupKey = lr.id !== undefined && lr.id !== null
                    ? `id:${lr.id}`
                    : `${lr.request_type || ''}:${lr.status || ''}:${lr.reason || ''}`;
                if (seen.has(dedupKey)) return;
                seen.add(dedupKey);
                const appName = lr.approved_by
                    ? notificationService.resolveDisplayActorName(lr.approved_by, nameMap, 'Quản trị viên')
                    : null;
                merged.push({ ...lr, approved_by: appName, approved_by_name: appName, approver_name: appName });
            });
            return merged;
        };
        const enrichedLogs = validLogs.map((l) => {
            const iso = String(l.record_date || '').slice(0, 10);
            const matchedHol = holidayMap[iso] || findHolidayForDate(holidays || [], iso);
            const modes = parseAttendanceModes(l);
            const c = calcByIso.get(iso);
            const mergedLinked = mapLinkedRequestsClean(c ? c.linked_requests : [], nonApprovedByIso.get(iso) || []);
            const hasPendingComp = mergedLinked.some(
                (r) => String(r.status || '').toLowerCase() === 'pending' && isCompensationReqType(r.request_type)
            );
            const noteText = c
                ? c.attendance_note
                : (matchedHol && String(l.status || '').toUpperCase() === 'L'
                    ? `Nghỉ lễ hưởng nguyên lương (${matchedHol.holiday_name})`
                    : buildDailyAttendanceNote(l, { ...cs, today_vn_override: todayStr }));
            const proxyByName = l.proxy_by
                ? notificationService.resolveDisplayActorName(l.proxy_by, nameMap, 'Quản trị viên')
                : null;
            return {
                ...l,
                proxy_by: proxyByName,
                proxy_by_name: proxyByName,
                actor_name: proxyByName,
                proxy_note: l.proxy_note ? notificationService.sanitizeDisplayText(l.proxy_note, nameMap) : null,
                check_in_device_name: l.check_in_device_name ? normalizeCleanDeviceName(l.check_in_device_name) : null,
                check_out_device_name: l.check_out_device_name ? normalizeCleanDeviceName(l.check_out_device_name) : null,
                device_warning_note: l.device_warning_note ? notificationService.sanitizeDisplayText(l.device_warning_note, nameMap) : null,
                status: c ? c.status : l.status,
                duration_status: c ? c.duration_status : l.duration_status,
                shift_label: c ? c.shift_label : null,
                standard_day_wage: c ? c.standard_day_wage : calc.unitDailyWage,
                attendance_units: c ? c.attendance_units : 0,
                paid_leave_units: c ? c.paid_leave_units : 0,
                earned_units: c ? c.earned_units : (l.work_credit !== null ? Number(l.work_credit) : 0),
                work_credit: c ? c.work_credit : (l.work_credit !== undefined && l.work_credit !== null ? Number(l.work_credit) : 0),
                gross_day_wage: c ? c.gross_day_wage : 0,
                half_day_deduction: c ? c.half_day_deduction : 0,
                late_minutes: c ? c.late_minutes : (Number(l.late_minutes) || 0),
                early_minutes: c ? c.early_minutes : (Number(l.early_leave_minutes) || 0),
                early_leave_minutes: c ? c.early_leave_minutes : (Number(l.early_leave_minutes) || 0),
                late_penalty_amount: c ? c.late_penalty_amount : 0,
                early_penalty_amount: c ? c.early_penalty_amount : 0,
                net_day_income: c ? c.net_day_income : 0,
                daily_earned_amount: c ? c.daily_earned_amount : 0,
                linked_requests: mergedLinked,
                has_pending_compensation: hasPendingComp,
                work_location_type: modes.is_field_work ? 'FIELD_WORK' : (l.work_location_type || 'OFFICE'),
                check_in_mode: modes.check_in_mode,
                check_out_mode: modes.check_out_mode,
                work_mode: modes.work_mode,
                is_field_work: modes.is_field_work,
                holiday_name: matchedHol ? matchedHol.holiday_name : null,
                date_label: formatViDateWithWeekday(l.record_date),
                attendance_note: noteText,
                note: noteText
            };
        });

        const totalDaysInM = getDaysInMonth(m, y);
        for (let d = 1; d <= totalDaysInM; d++) {
            const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
            if (existingDates.has(iso)) continue;
            const c = calcByIso.get(iso);
            const hol = holidayMap[iso];
            if (c && (c.is_auto_holiday || (c.linked_requests && c.linked_requests.length > 0))) {
                enrichedLogs.push({
                    record_date: iso,
                    record_date_iso: iso,
                    work_date: iso,
                    status: c.status,
                    ot_hours: Number(c.ot_hours) || 0,
                    check_in_time: null,
                    check_out_time: null,
                    late_minutes: 0,
                    early_minutes: 0,
                    early_leave_minutes: 0,
                    duration_status: c.duration_status || (hol ? 'AUTO_HOLIDAY' : null),
                    shift_label: c.shift_label,
                    standard_day_wage: c.standard_day_wage,
                    attendance_units: c.attendance_units,
                    paid_leave_units: c.paid_leave_units,
                    earned_units: c.earned_units,
                    work_credit: c.work_credit,
                    gross_day_wage: c.gross_day_wage,
                    half_day_deduction: c.half_day_deduction,
                    late_penalty_amount: c.late_penalty_amount,
                    early_penalty_amount: c.early_penalty_amount,
                    net_day_income: c.net_day_income,
                    daily_earned_amount: c.daily_earned_amount,
                    linked_requests: mapLinkedRequestsClean(c.linked_requests || []),
                    is_auto_holiday: Boolean(c.is_auto_holiday),
                    holiday_name: hol ? hol.holiday_name : null,
                    date_label: formatViDateWithWeekday(iso),
                    attendance_note: c.attendance_note,
                    note: c.attendance_note
                });
            } else if (hol) {
                const holNote = `Nghỉ lễ hưởng nguyên lương (${hol.holiday_name})`;
                enrichedLogs.push({
                    record_date: iso,
                    record_date_iso: iso,
                    work_date: iso,
                    status: 'L',
                    ot_hours: 0,
                    check_in_time: null,
                    check_out_time: null,
                    late_minutes: 0,
                    early_minutes: 0,
                    early_leave_minutes: 0,
                    work_credit: 1,
                    earned_units: 1,
                    shift_label: 'Nghỉ lễ',
                    duration_status: 'AUTO_HOLIDAY',
                    is_auto_holiday: true,
                    holiday_name: hol.holiday_name,
                    date_label: formatViDateWithWeekday(iso),
                    attendance_note: holNote,
                    note: holNote
                });
            }
        }
        enrichedLogs.sort((a, b) => String(a.record_date || '').localeCompare(String(b.record_date || '')));

        const todayRawModes = todayRaw ? parseAttendanceModes(todayRaw) : null;
        const todayCalcRow = todayRaw ? calcByIso.get(todayStr) : null;
        const todayRawProxyName = todayRaw?.proxy_by
            ? notificationService.resolveDisplayActorName(todayRaw.proxy_by, nameMap, 'Quản trị viên')
            : null;
        const today_record = todayRaw && (todayRaw.check_in_time || String(todayRaw.duration_status || '').toUpperCase().startsWith('ADMIN_ADJUSTED') || !['0', 'KL', 'KP', 'V', 'ABSENT'].includes(String(todayRaw.status || '').toUpperCase()))
            ? {
                  ...todayRaw,
                  proxy_by: todayRawProxyName,
                  proxy_by_name: todayRawProxyName,
                  check_in_device_name: todayRaw.check_in_device_name ? normalizeCleanDeviceName(todayRaw.check_in_device_name) : null,
                  check_out_device_name: todayRaw.check_out_device_name ? normalizeCleanDeviceName(todayRaw.check_out_device_name) : null,
                  device_warning_note: todayRaw.device_warning_note ? notificationService.sanitizeDisplayText(todayRaw.device_warning_note, nameMap) : null,
                  status: todayCalcRow ? todayCalcRow.status : todayRaw.status,
                  work_credit: todayCalcRow ? todayCalcRow.work_credit : (todayRaw.work_credit !== null ? Number(todayRaw.work_credit) : 0),
                  duration_status: todayCalcRow ? todayCalcRow.duration_status : todayRaw.duration_status,
                  shift_label: todayCalcRow ? todayCalcRow.shift_label : null,
                  linked_requests: mapLinkedRequestsClean(todayCalcRow ? todayCalcRow.linked_requests : []),
                  work_location_type: todayRawModes.is_field_work ? 'FIELD_WORK' : (todayRaw.work_location_type || 'OFFICE'),
                  check_in_mode: todayRawModes.check_in_mode,
                  check_out_mode: todayRawModes.check_out_mode,
                  work_mode: todayRawModes.work_mode,
                  is_field_work: todayRawModes.is_field_work,
                  matched_location_name: todayRaw.location_name || (todayRawModes.is_field_work ? 'Đi công trình (GPS)' : 'Văn phòng SEDINCO'),
                  date_label: formatViDateWithWeekday(todayRaw.record_date),
                  attendance_note: buildDailyAttendanceNote(todayRaw, { ...cs, today_vn_override: todayStr })
              }
            : null;

        // V76: Phát hiện toàn bộ các ngày trước hôm nay bị Quên Bấm Giờ Ra (loại trừ ngày Admin đã chốt đủ công / kế toán tự động)
        // kèm kiểm tra xem đã có đơn bổ sung đang chờ duyệt hay chưa để chống gửi trùng
        const unclosedPrevRows = await query(
            `SELECT id,
                    DATE_FORMAT(record_date, '%Y-%m-%d') as record_date,
                    DATE_FORMAT(record_date, '%Y-%m-%d') as work_date,
                    DATE_FORMAT(record_date, '%Y-%m-%d') as iso_date,
                    DATE_FORMAT(record_date, '%d/%m') as short_date,
                    check_in_time, status, duration_status, work_credit
             FROM attendance_logs
             WHERE employee_id = ?
               AND record_date < ?
               AND check_in_time IS NOT NULL
               AND (check_out_time IS NULL OR check_out_time = '')
               AND COALESCE(UPPER(duration_status), '') NOT IN ('ADMIN_ADJUSTED_FULL', 'AUTO_ACCOUNTANT')
             ORDER BY record_date DESC
             LIMIT 10`,
            [ma_nv, todayStr]
        );

        const pendingCompByIso = new Map();
        if (unclosedPrevRows && unclosedPrevRows.length > 0) {
            const unclosedDates = unclosedPrevRows.map((r) => r.iso_date).filter(Boolean);
            if (unclosedDates.length > 0) {
                const placeholders = unclosedDates.map(() => '?').join(',');
                const pendingRows = await query(
                    `SELECT id, request_type, status,
                            DATE_FORMAT(request_date, '%Y-%m-%d') as request_date_iso,
                            DATE_FORMAT(start_datetime, '%Y-%m-%d') as start_date_iso
                     FROM requests
                     WHERE employee_id = ?
                       AND status = 'pending'
                       AND (request_date IN (${placeholders}) OR DATE(start_datetime) IN (${placeholders}))
                     ORDER BY id DESC`,
                    [ma_nv, ...unclosedDates, ...unclosedDates]
                ).catch(() => []);
                (pendingRows || []).forEach((pr) => {
                    if (!isCompensationReqType(pr.request_type)) return;
                    const key = pr.request_date_iso || pr.start_date_iso;
                    if (key && !pendingCompByIso.has(key)) {
                        pendingCompByIso.set(key, pr);
                    }
                });
            }
        }

        const unclosedRecords = (unclosedPrevRows || []).map((row) => {
            const pendingReq = pendingCompByIso.get(row.iso_date) || null;
            return {
                ...row,
                work_credit: row.work_credit !== null && row.work_credit !== undefined
                    ? Number(row.work_credit)
                    : null,
                has_pending_request: Boolean(pendingReq),
                pending_request_id: pendingReq ? pendingReq.id : null,
                pending_request_status: pendingReq ? pendingReq.status : null
            };
        });

        const unclosedPreviousRecord =
            unclosedRecords.find((r) => !r.has_pending_request) ||
            (unclosedRecords.length > 0 ? unclosedRecords[0] : null);
        const forgottenCheckout = unclosedPreviousRecord
            ? {
                  iso_date: unclosedPreviousRecord.iso_date,
                  short_date: unclosedPreviousRecord.short_date,
                  check_in_time: unclosedPreviousRecord.check_in_time,
                  duration_status: unclosedPreviousRecord.duration_status || null,
                  work_credit: unclosedPreviousRecord.work_credit,
                  has_pending_request: Boolean(unclosedPreviousRecord.has_pending_request),
                  pending_request_id: unclosedPreviousRecord.pending_request_id || null,
                  pending_request_status: unclosedPreviousRecord.pending_request_status || null
              }
            : null;

        let on_time_count = 0;
        (calc.daily_breakdown || []).forEach((d) => {
            const st = String(d.status || '').toUpperCase();
            const dur = String(d.duration_status || '').toUpperCase();
            if (st === 'WORKING' || dur === 'WORKING_IN_PROGRESS') return;
            if ((Number(d.late_minutes) || 0) === 0 && !['0', 'KP', 'KL', 'V'].includes(st) && (d.check_in_time || Number(d.attendance_units) > 0 || ['1', '1/OT', '0.5', 'OT'].includes(st))) {
                on_time_count += 1;
            }
        });

        const standardDays = getMonthlyStandardWorkdays(m, y);
        const freeLateOccurrences = cs.free_late_occurrences !== undefined && cs.free_late_occurrences !== null
            ? Number(cs.free_late_occurrences)
            : 3;

        return {
            logs: enrichedLogs,
            days: enrichedLogs,
            today_record,
            today_effective_status,
            forgotten_checkout: forgottenCheckout,
            unclosed_previous_record: unclosedPreviousRecord,
            unclosed_records: unclosedRecords,
            accountant_manual_checkin: empRow.role === 'accountant' ? Boolean(accountantManualCheckin) : null,
            shift_type: empShiftCode,
            shift_info: {
                ...shiftInfo,
                start: schedule.workStartStr,
                end: schedule.workEndStr,
                effective_start: schedule.workStartStr,
                effective_end: schedule.workEndStr,
                is_custom: schedule.hasCustomSchedule
            },
            effective_shift_start: schedule.workStartStr,
            effective_shift_end: schedule.workEndStr,
            summary: {
                total_work_days: Number((calc.totalWorkDays || 0).toFixed(2)),
                total_ot_hours: Number((calc.totalOtHours || 0).toFixed(2)),
                total_leave_days: Number((calc.paidLeaveDays || 0).toFixed(2)),
                late_count: calc.lateOccurrences || 0,
                total_late_minutes: calc.totalLateMinutes || 0,
                total_early_minutes: calc.totalEarlyMinutes || 0,
                late_penalty_amount: calc.latePenaltyAmount || 0,
                early_penalty_amount: calc.earlyPenaltyAmount || 0,
                on_time_count,
                free_late_occurrences: freeLateOccurrences,
                late_policy_type: cs.late_policy_type || 'PER_MINUTE',
                effective_shift_start: schedule.workStartStr,
                effective_shift_end: schedule.workEndStr,
                standard_days: standardDays
            }
        };
    }

    async getTodayEffectiveStatus(ma_nv, nowOverride = null, currentUser = null) {
        const refDate = nowOverride instanceof Date ? nowOverride : new Date();
        const vnParts = getVietnamDateParts(refDate);
        const todayStr = vnParts.dateStr;
        const [todayY, todayM] = todayStr.split('-').map(Number);
        const serverNowMs = refDate.getTime();
        const isTodaySunday = isSundayIsoDate(todayStr);

        if (!ma_nv && currentUser && currentUser.role === 'admin') {
            return {
                date: todayStr,
                role: 'admin',
                excluded_admin: true,
                attendance_enabled: false,
                server_now_ms: serverNowMs,
                server_date_vn: vnParts.dateStr,
                server_time_vn: vnParts.timeStr,
                today_record: null,
                today_effective_status: computeTodayEffectiveStatus({ todayStr, todayLog: null, holidays: [] }),
                is_period_locked: false,
                alert_context: {
                    attendance_enabled: false,
                    reason: 'ADMIN_EXCLUDED',
                    role: 'admin',
                    date: todayStr,
                    sessions: [],
                    is_sunday: isTodaySunday,
                    is_holiday: false
                }
            };
        }

        const empRows = await query(
            "SELECT ma_nv, role, COALESCE(shift_type, 'FULL_DAY') as shift_type, custom_start_time, custom_end_time FROM employees WHERE ma_nv = ? LIMIT 1",
            [ma_nv]
        ).catch(() => []);
        const empRow = (empRows && empRows[0]) ? empRows[0] : {};
        if (empRow.role === 'admin' || (currentUser && currentUser.role === 'admin' && !empRow.role)) {
            return {
                date: todayStr,
                role: 'admin',
                excluded_admin: true,
                attendance_enabled: false,
                server_now_ms: serverNowMs,
                server_date_vn: vnParts.dateStr,
                server_time_vn: vnParts.timeStr,
                today_record: null,
                today_effective_status: computeTodayEffectiveStatus({ todayStr, todayLog: null, holidays: [] }),
                is_period_locked: false,
                alert_context: {
                    attendance_enabled: false,
                    reason: 'ADMIN_EXCLUDED',
                    role: 'admin',
                    date: todayStr,
                    sessions: [],
                    is_sunday: isTodaySunday,
                    is_holiday: false
                }
            };
        }

        const effectiveRole = empRow.role || (currentUser && currentUser.role) || 'worker';
        let accountantManualCheckin = null;
        if (effectiveRole === 'accountant') {
            const perms = await getAccountantPermissions();
            accountantManualCheckin = Boolean(perms?.accountant_manual_checkin);
        }
        const attendanceEnabled = effectiveRole === 'worker'
            ? true
            : (effectiveRole === 'accountant' ? Boolean(accountantManualCheckin) : false);

        const [todayLogRows, holidays, csRows, lockRows] = await Promise.all([
            query(
                `SELECT id, employee_id,
                        DATE_FORMAT(record_date, '%Y-%m-%d') as record_date,
                        DATE_FORMAT(record_date, '%Y-%m-%d') as work_date,
                        check_in_time, check_out_time, status, ot_hours,
                        late_minutes, early_leave_minutes, work_hours,
                        COALESCE(morning_worked_minutes, 0) as morning_worked_minutes,
                        COALESCE(afternoon_worked_minutes, 0) as afternoon_worked_minutes,
                        work_credit, duration_status,
                        is_suspicious, suspicious_reason, location_name, field_note, work_location_type, check_in_method,
                        COALESCE(shift_type, 'FULL_DAY') as shift_type, proxy_by, proxy_note
                 FROM attendance_logs
                 WHERE employee_id = ? AND record_date = ?
                 LIMIT 1`,
                [ma_nv, todayStr]
            ),
            query(
                "SELECT id, holiday_name, DATE_FORMAT(start_date, '%Y-%m-%d') as start_date, DATE_FORMAT(end_date, '%Y-%m-%d') as end_date, COALESCE(salary_multiplier, 3.00) as salary_multiplier FROM public_holidays ORDER BY start_date ASC"
            ).catch(() => []),
            query(
                'SELECT work_start, work_end, lunch_start, lunch_end, grace_period_minutes FROM company_settings LIMIT 1'
            ).catch(() => []),
            query(
                'SELECT is_locked FROM period_locks WHERE month = ? AND year = ? LIMIT 1',
                [todayM, todayY]
            ).catch(() => [])
        ]);

        const cs = (csRows && csRows[0]) ? csRows[0] : {};
        const reqEffects = await getApprovedRequestEffectsForDate(ma_nv, todayStr, query, cs).catch(() => createEmptyDateRequestEffect());
        const todayRaw = todayLogRows && todayLogRows[0] ? todayLogRows[0] : null;
        const todayRawModes = todayRaw ? parseAttendanceModes(todayRaw) : null;
        const today_record = todayRaw && (todayRaw.check_in_time || String(todayRaw.duration_status || '').toUpperCase().startsWith('ADMIN_ADJUSTED') || !['0', 'KL', 'KP', 'V', 'ABSENT'].includes(String(todayRaw.status || '').toUpperCase()))
            ? {
                  ...todayRaw,
                  work_location_type: todayRawModes.is_field_work ? 'FIELD_WORK' : (todayRaw.work_location_type || 'OFFICE'),
                  check_in_mode: todayRawModes.check_in_mode,
                  check_out_mode: todayRawModes.check_out_mode,
                  work_mode: todayRawModes.work_mode,
                  is_field_work: todayRawModes.is_field_work,
                  matched_location_name: todayRaw.location_name || (todayRawModes.is_field_work ? 'Đi công trình (GPS)' : 'Văn phòng SEDINCO'),
                  date_label: formatViDateWithWeekday(todayRaw.record_date),
                  attendance_note: buildDailyAttendanceNote(todayRaw, cs)
              }
            : null;
        const today_effective_status = computeTodayEffectiveStatus({
            todayStr,
            todayLog: todayRaw,
            holidays: holidays || []
        });

        const hasMorningLeave = Boolean(
            reqEffects.hasMorningPaidHalfLeave ||
            reqEffects.hasApprovedUnpaidHalfMorning ||
            reqEffects.hasMorningBusinessTrip
        );
        const hasAfternoonLeave = Boolean(
            reqEffects.hasAfternoonPaidHalfLeave ||
            reqEffects.hasApprovedUnpaidHalfAfternoon ||
            reqEffects.hasAfternoonBusinessTrip
        );
        const hasApprovedFullLeave = Boolean(
            reqEffects.hasFullPaidLeave ||
            reqEffects.hasFullUnpaidLeave ||
            reqEffects.hasBusinessTrip ||
            (hasMorningLeave && hasAfternoonLeave)
        );

        const empShiftCode = (empRow.shift_type && SHIFT_DEFINITIONS[empRow.shift_type])
            ? empRow.shift_type
            : 'FULL_DAY';
        const schedule = resolveEmployeeWorkSchedule({
            emp: empRow,
            cs,
            activeShiftCode: empShiftCode,
            hasMorningHalfLeave: hasMorningLeave,
            hasAfternoonHalfLeave: hasAfternoonLeave
        });

        const sessions = [];
        if (!hasApprovedFullLeave) {
            if (empShiftCode === 'FULL_DAY') {
                const morningStart = (!hasMorningLeave && empRow.custom_start_time && String(empRow.custom_start_time).trim())
                    ? normalizeTimeHHMM(empRow.custom_start_time, schedule.morningStartStr)
                    : schedule.morningStartStr;
                const afternoonEnd = (!hasAfternoonLeave && empRow.custom_end_time && String(empRow.custom_end_time).trim())
                    ? normalizeTimeHHMM(empRow.custom_end_time, schedule.afternoonEndStr)
                    : schedule.afternoonEndStr;
                if (!hasMorningLeave) {
                    sessions.push({
                        key: 'MORNING',
                        label: 'Ca sáng',
                        start: morningStart,
                        end: schedule.lunchStartStr
                    });
                }
                if (!hasAfternoonLeave) {
                    sessions.push({
                        key: 'AFTERNOON',
                        label: 'Ca chiều',
                        start: schedule.lunchEndStr,
                        end: afternoonEnd
                    });
                }
            } else if (empShiftCode === 'MORNING_SHIFT') {
                if (!hasMorningLeave) {
                    sessions.push({
                        key: 'MORNING',
                        label: 'Ca sáng',
                        start: schedule.workStartStr,
                        end: schedule.workEndStr
                    });
                }
            } else if (empShiftCode === 'AFTERNOON_SHIFT') {
                if (!hasAfternoonLeave) {
                    sessions.push({
                        key: 'AFTERNOON',
                        label: 'Ca chiều',
                        start: schedule.workStartStr,
                        end: schedule.workEndStr
                    });
                }
            } else if (empShiftCode === 'NIGHT_SHIFT') {
                sessions.push({
                    key: 'NIGHT',
                    label: 'Ca tối',
                    start: schedule.workStartStr,
                    end: schedule.workEndStr
                });
            }
        }

        const isPeriodLocked = Boolean(lockRows && lockRows[0] && lockRows[0].is_locked);
        const shiftDef = SHIFT_DEFINITIONS[empShiftCode] || SHIFT_DEFINITIONS.FULL_DAY;

        // V76: Hỗ trợ ca đêm vắt qua 00:00 (VD 22:00–06:00) — kiểm tra bản ghi ca đêm mở từ hôm qua
        let overnightOpenShift = null;
        if (empShiftCode === 'NIGHT_SHIFT' && !(todayRaw && todayRaw.check_in_time)) {
            const parseHHMMToMins = (hhmm) => {
                const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
                return m ? Number(m[1]) * 60 + Number(m[2]) : null;
            };
            const nsStart = parseHHMMToMins(schedule.workStartStr);
            const nsEnd = parseHHMMToMins(schedule.workEndStr);
            const nowVnMins = vnParts.hour * 60 + vnParts.minute;
            if (nsStart !== null && nsEnd !== null && nsEnd <= nsStart && nowVnMins <= nsEnd + 120) {
                const prevDate = new Date(refDate.getTime() - 24 * 3600 * 1000);
                const prevStr = getVietnamDateString(prevDate);
                const prevRows = await query(
                    `SELECT DATE_FORMAT(record_date, '%Y-%m-%d') as record_date, check_in_time, check_out_time
                     FROM attendance_logs
                     WHERE employee_id = ? AND record_date = ?
                       AND check_in_time IS NOT NULL AND (check_out_time IS NULL OR check_out_time = '')
                     LIMIT 1`,
                    [ma_nv, prevStr]
                ).catch(() => []);
                if (prevRows && prevRows[0]) {
                    overnightOpenShift = {
                        record_date: prevRows[0].record_date,
                        check_in_time: prevRows[0].check_in_time,
                        shift_end: schedule.workEndStr
                    };
                }
            }
        }

        const waiverWindows = (reqEffects.waiverWindows || [])
            .filter((w) => Number.isFinite(Number(w?.startMins)) && Number.isFinite(Number(w?.endMins)))
            .map((w) => ({
                start_mins: Number(w.startMins),
                end_mins: Number(w.endMins),
                type: String(w.type || 'WAIVER')
            }));

        const effectiveHasCheckedIn = Boolean((todayRaw && todayRaw.check_in_time) || overnightOpenShift);
        const effectiveHasCheckedOut = overnightOpenShift
            ? false
            : Boolean(todayRaw && todayRaw.check_out_time);

        return {
            date: todayStr,
            role: effectiveRole,
            excluded_admin: false,
            attendance_enabled: attendanceEnabled,
            accountant_manual_checkin: effectiveRole === 'accountant' ? Boolean(accountantManualCheckin) : null,
            server_now_ms: serverNowMs,
            server_date_vn: vnParts.dateStr,
            server_time_vn: vnParts.timeStr,
            today_record,
            today_effective_status,
            is_period_locked: isPeriodLocked,
            shift_type: empShiftCode,
            shift_info: {
                ...shiftDef,
                start: schedule.workStartStr,
                end: schedule.workEndStr,
                effective_start: schedule.workStartStr,
                effective_end: schedule.workEndStr,
                is_custom: schedule.hasCustomSchedule
            },
            effective_shift_start: schedule.workStartStr,
            effective_shift_end: schedule.workEndStr,
            alert_context: {
                attendance_enabled: attendanceEnabled,
                reason: attendanceEnabled ? 'ENABLED' : 'ACCOUNTANT_AUTO_ATTENDANCE',
                role: effectiveRole,
                date: todayStr,
                shift_type: empShiftCode,
                shift_label: shiftDef.label,
                sessions,
                waiver_windows: waiverWindows,
                overnight_open_shift: overnightOpenShift,
                grace_period_minutes: Number(cs.grace_period_minutes) || 0,
                is_sunday: isTodaySunday,
                is_holiday: Boolean(today_effective_status?.is_holiday),
                holiday_name: today_effective_status?.holiday_name || null,
                is_period_locked: isPeriodLocked,
                has_approved_full_leave: hasApprovedFullLeave,
                has_morning_leave: hasMorningLeave,
                has_afternoon_leave: hasAfternoonLeave,
                has_checked_in: effectiveHasCheckedIn,
                has_checked_out: effectiveHasCheckedOut,
                check_in_time: overnightOpenShift?.check_in_time || todayRaw?.check_in_time || null,
                check_out_time: overnightOpenShift ? null : (todayRaw?.check_out_time || null),
                effective_code: today_effective_status?.effective_code || 'NONE'
            }
        };
    }

    async isPeriodLocked(month, year) {
        if (!month || !year) return false;
        const res = await query('SELECT is_locked FROM period_locks WHERE month = ? AND year = ? LIMIT 1', [month, year]);
        if (res && res.length > 0) {
            return Boolean(res[0].is_locked);
        }
        return false;
    }

    async getPeriodLockStatus(month, year, currentUser = null) {
        if (!month || !year) return { is_locked: false, low_trust_count: 0, low_trust_logs: [] };
        const res = await query(
            'SELECT month, year, is_locked, locked_by, locked_at, reason FROM period_locks WHERE month = ? AND year = ? LIMIT 1',
            [month, year]
        );

        let canViewLowTrust = false;
        if (currentUser) {
            const role = String(currentUser.role || '').toLowerCase();
            if (role === 'admin') {
                canViewLowTrust = true;
            } else if (role === 'accountant') {
                const perms = await getAccountantPermissions();
                canViewLowTrust = Boolean(perms?.attendance_view_all || perms?.attendance_lock);
            }
        }

        let low_trust_logs = [];
        if (canViewLowTrust) {
            const lowTrustRows = await query(
                `SELECT employee_id, record_date, location_source, is_low_trust, suspicious_reason
                 FROM attendance_logs 
                 WHERE MONTH(record_date) = ? AND YEAR(record_date) = ? AND is_low_trust > 0`,
                [month, year]
            );

            low_trust_logs = (lowTrustRows || []).map(r => ({
                employee_id: r.employee_id,
                record_date: r.record_date,
                location_source: r.location_source,
                is_low_trust: Number(r.is_low_trust),
                reason: Number(r.is_low_trust) === 2 
                    ? 'Hạ cấp phương thức (gửi tọa độ không khớp nguồn định vị)' 
                    : (r.suspicious_reason || 'Tọa độ GPS chưa xác thực')
            }));
        }

        const base = {
            month: Number(month),
            year: Number(year),
            is_locked: false,
            low_trust_count: low_trust_logs.length,
            low_trust_logs
        };

        if (res && res.length > 0) {
            return {
                ...base,
                month: Number(res[0].month),
                year: Number(res[0].year),
                is_locked: Boolean(res[0].is_locked),
                locked_by: canViewLowTrust ? res[0].locked_by : null,
                locked_at: res[0].locked_at,
                reason: canViewLowTrust ? res[0].reason : null
            };
        }
        return base;
    }

    async lockPeriod({ month, year, reason, locked_by = 'admin', current_user = null, confirm_low_trust = false }) {
        const m = parseInt(month, 10);
        const y = parseInt(year, 10);
        if (isNaN(m) || isNaN(y)) {
            const error = new Error('Tháng và năm không hợp lệ!');
            error.statusCode = 400;
            throw error;
        }

        const lowTrustRows = await query(
            'SELECT COUNT(*) as count FROM attendance_logs WHERE MONTH(record_date) = ? AND YEAR(record_date) = ? AND is_low_trust > 0',
            [m, y]
        );
        const low_trust_count = lowTrustRows && lowTrustRows[0] ? Number(lowTrustRows[0].count) : 0;

        if (low_trust_count > 0 && confirm_low_trust !== true) {
            const error = new Error(`Kỳ công Tháng ${m}/${y} hiện có ${low_trust_count} lượt chấm công cần rà soát lại. Vui lòng kiểm tra và xác nhận trước khi chốt sổ.`);
            error.statusCode = 400;
            error.requires_confirmation = true;
            error.low_trust_count = low_trust_count;
            throw error;
        }

        const sql = `
            INSERT INTO period_locks (month, year, is_locked, locked_by, reason)
            VALUES (?, ?, 1, ?, ?)
            ON DUPLICATE KEY UPDATE 
                is_locked = 1, 
                locked_by = VALUES(locked_by), 
                reason = VALUES(reason), 
                locked_at = CURRENT_TIMESTAMP
        `;
        await query(sql, [m, y, locked_by, reason || 'Khóa kỳ công']);

        const actorId = current_user
            ? (current_user.ma_nv || current_user.username || locked_by)
            : locked_by;

        if (current_user) {
            await logAuditEvent({
                actor_id: actorId,
                actor_role: current_user.role || 'admin',
                action: 'LOCK_ATTENDANCE_PERIOD',
                resource: 'attendance',
                details: { month: m, year: y, reason, confirm_low_trust }
            });
        }

        // V25: Tự động đồng bộ bảng lương tháng & gửi thông báo tới toàn bộ nhân viên + Admin
        const payrollService = require('./payrollService');
        const notificationService = require('./notificationService');
        await payrollService.calculateMonthlyPayroll(m, y, { exportAll: true }).catch(() => []);
        const notifSummary = await notificationService.broadcastPeriodLockNotifications({
            month: m,
            year: y,
            lockedBy: actorId
        });

        return {
            success: true,
            message: `Đã chốt sổ kỳ công Tháng ${m}/${y} thành công!`,
            notifications_sent: notifSummary.notified_employees
        };
    }

    async unlockPeriod({ month, year, reason, unlocked_by = 'admin', current_user = null }) {
        const m = parseInt(month, 10);
        const y = parseInt(year, 10);
        if (isNaN(m) || isNaN(y)) {
            const error = new Error('Tháng và năm không hợp lệ!');
            error.statusCode = 400;
            throw error;
        }

        if (!reason || !reason.trim()) {
            const error = new Error('Bắt buộc phải cung cấp lý do mở lại kỳ công đã chốt!');
            error.statusCode = 400;
            throw error;
        }

        const sql = `
            INSERT INTO period_locks (month, year, is_locked, locked_by, reason)
            VALUES (?, ?, 0, ?, ?)
            ON DUPLICATE KEY UPDATE 
                is_locked = 0, 
                locked_by = VALUES(locked_by), 
                reason = VALUES(reason), 
                locked_at = CURRENT_TIMESTAMP
        `;
        await query(sql, [m, y, unlocked_by, reason]);

        if (current_user) {
            await logAuditEvent({
                actor_id: current_user.ma_nv || current_user.username || unlocked_by,
                actor_role: current_user.role || 'admin',
                action: 'UNLOCK_ATTENDANCE_PERIOD',
                resource: 'attendance',
                details: { month: m, year: y, reason }
            });
        }

        return { success: true, message: `Đã mở lại kỳ công Tháng ${m}/${y} thành công!` };
    }

    async updateAttendanceDaily({ ma_nv, dateStr, status, hours, isDelete, check_in_time, check_out_time, reason = null, current_user = null }) {
        // 1. Phân tách nhiệm vụ (SoD P0): Không vai trò nào (worker, accountant, admin) được tự sửa công của chính mình!
        if (current_user) {
            const userRole = current_user.role;
            const actorUpper = String(current_user.ma_nv || current_user.username || '').trim().toUpperCase();
            const targetUpper = String(ma_nv || '').trim().toUpperCase();
            const isSelf = Boolean(actorUpper && targetUpper && actorUpper === targetUpper);

            if (userRole === 'worker' && isDelete) {
                const error = new Error('Bảo mật: Công nhân không thể tự ý xóa bản ghi chấm công của chính mình hoặc người khác!');
                error.statusCode = 403;
                throw error;
            }

            if (isSelf) {
                const error = new Error('Theo quy định kiểm soát nội bộ, bạn không thể tự chỉnh sửa ngày công của chính mình.');
                error.statusCode = 403;
                throw error;
            }

            if (userRole === 'worker') {
                const error = new Error('Bạn không có quyền chỉnh sửa dữ liệu chấm công của nhân viên khác.');
                error.statusCode = 403;
                throw error;
            }

            if (userRole === 'accountant') {
                const permissions = await getAccountantPermissions();
                if (!permissions['attendance_edit']) {
                    const error = new Error('Tài khoản Kế toán hiện chưa được Quản trị viên cấp quyền chỉnh sửa chấm công.');
                    error.statusCode = 403;
                    throw error;
                }
            }
        }

        const cleanReason = (reason && String(reason).trim())
            ? String(reason).trim().slice(0, 255)
            : 'Quản trị viên cập nhật bảng công';

        const rawStatusUpper = String(status || '').trim().toUpperCase();
        const dbStatus = rawStatusUpper === 'FULL_DAY'
            ? '1'
            : rawStatusUpper === '1+OT'
                ? '1/OT'
                : rawStatusUpper === '0.5'
                    ? '0.5'
                    : (rawStatusUpper || String(status || '').trim());
        const isFullWorkday = ['1', '1/OT', 'P', 'L'].includes(dbStatus);
        const isHalfWorkday = dbStatus === '0.5';
        const isZeroWorkday = ['0', 'KP', 'KL', 'V'].includes(dbStatus);

        await withTransaction(async (txQuery) => {
            // 2. Kiểm tra xem kỳ công của tháng này có bị đóng băng / khóa sổ không (FOR UPDATE trong transaction)
            if (dateStr) {
                const parts = dateStr.split('-');
                if (parts.length >= 2) {
                    const y = parseInt(parts[0], 10);
                    const m = parseInt(parts[1], 10);
                    await assertPeriodUnlocked(
                        txQuery,
                        m,
                        y,
                        `Kỳ công Tháng ${m}/${y} đã bị KHÓA SỔ để tính lương. Không thể thêm/sửa/xóa dữ liệu chấm công!`
                    );
                }
            }

            // 3. Kiểm tra xem nhân viên có tồn tại / đang bị TẠM KHÓA tài khoản không
            if (ma_nv) {
                const empCheck = await txQuery('SELECT is_locked, status FROM employees WHERE ma_nv = ?', [ma_nv]);
                if (!empCheck || empCheck.length === 0) {
                    const error = new Error(`Không tìm thấy nhân viên ${ma_nv}!`);
                    error.statusCode = 404;
                    throw error;
                }
                const emp = empCheck[0];
                if (emp.status === 'inactive' || emp.is_locked === 1 || emp.is_locked === true) {
                    const error = new Error(`Tài khoản nhân viên ${ma_nv} đang bị TẠM KHÓA. Không thể thực hiện chấm công!`);
                    error.statusCode = 403;
                    throw error;
                }
            }

            if (isDelete) {
                await txQuery('DELETE FROM attendance_logs WHERE employee_id=? AND record_date=?', [ma_nv, dateStr]);
                if (dateStr) {
                    const parts = String(dateStr).split('-');
                    if (parts.length >= 2) {
                        const yDel = parseInt(parts[0], 10);
                        const mDel = parseInt(parts[1], 10);
                        if (yDel && mDel) {
                            await require('./payrollService').autoResolveSalaryDisputes({
                                ma_nv,
                                month: mDel,
                                year: yDel,
                                resolved_note: `Quản trị viên đã cập nhật bảng công ngày ${dateStr}`,
                                current_user,
                                txQuery
                            }).catch((err) => {
                                logWarning('ATT_DISPUTE_AUTO_RESOLVE', 'Failed to auto-resolve salary disputes after attendance delete', err, { ma_nv, date: dateStr });
                            });
                        }
                    }
                }
                return;
            }

            if (isFullWorkday) {
                const sql = `
                    INSERT INTO attendance_logs (
                        employee_id, record_date, status, ot_hours, check_in_time, check_out_time,
                        late_minutes, early_leave_minutes, work_credit, duration_status
                    )
                    VALUES (?, ?, ?, ?, ?, ?, 0, 0, 1.00, 'ADMIN_ADJUSTED_FULL')
                    ON DUPLICATE KEY UPDATE
                        status = VALUES(status),
                        ot_hours = VALUES(ot_hours),
                        check_in_time = COALESCE(VALUES(check_in_time), check_in_time),
                        check_out_time = COALESCE(VALUES(check_out_time), check_out_time),
                        late_minutes = 0,
                        early_leave_minutes = 0,
                        work_credit = 1.00,
                        duration_status = 'ADMIN_ADJUSTED_FULL',
                        proxy_note = CASE
                            WHEN proxy_note IS NOT NULL AND (LOWER(proxy_note) LIKE '%vào muộn%' OR LOWER(proxy_note) LIKE '%ra sớm%')
                            THEN 'Đã điều chỉnh đủ 1 công'
                            ELSE proxy_note
                        END
                `;
                await txQuery(sql, [ma_nv, dateStr, dbStatus, hours, check_in_time || null, check_out_time || null]);
            } else if (isHalfWorkday) {
                const sql = `
                    INSERT INTO attendance_logs (
                        employee_id, record_date, status, ot_hours, check_in_time, check_out_time,
                        late_minutes, early_leave_minutes, work_credit, duration_status
                    )
                    VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0.50, 'ADMIN_ADJUSTED_HALF')
                    ON DUPLICATE KEY UPDATE
                        status = VALUES(status),
                        ot_hours = VALUES(ot_hours),
                        check_in_time = COALESCE(VALUES(check_in_time), check_in_time),
                        check_out_time = COALESCE(VALUES(check_out_time), check_out_time),
                        late_minutes = 0,
                        early_leave_minutes = 0,
                        work_credit = 0.50,
                        duration_status = 'ADMIN_ADJUSTED_HALF'
                `;
                await txQuery(sql, [ma_nv, dateStr, dbStatus, hours, check_in_time || null, check_out_time || null]);
            } else if (isZeroWorkday) {
                const sql = `
                    INSERT INTO attendance_logs (
                        employee_id, record_date, status, ot_hours, check_in_time, check_out_time,
                        late_minutes, early_leave_minutes, work_credit, duration_status
                    )
                    VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0.00, 'ADMIN_ADJUSTED_ABSENT')
                    ON DUPLICATE KEY UPDATE
                        status = VALUES(status),
                        ot_hours = VALUES(ot_hours),
                        check_in_time = COALESCE(VALUES(check_in_time), check_in_time),
                        check_out_time = COALESCE(VALUES(check_out_time), check_out_time),
                        late_minutes = 0,
                        early_leave_minutes = 0,
                        work_credit = 0.00,
                        duration_status = 'ADMIN_ADJUSTED_ABSENT'
                `;
                await txQuery(sql, [ma_nv, dateStr, dbStatus, hours, check_in_time || null, check_out_time || null]);
            } else {
                const sql = `
                    INSERT INTO attendance_logs (employee_id, record_date, status, ot_hours, check_in_time, check_out_time, work_credit, duration_status)
                    VALUES (?, ?, ?, ?, ?, ?, 0.00, 'ADMIN_ADJUSTED_OT')
                    ON DUPLICATE KEY UPDATE
                        status = VALUES(status),
                        ot_hours = VALUES(ot_hours),
                        check_in_time = COALESCE(VALUES(check_in_time), check_in_time),
                        check_out_time = COALESCE(VALUES(check_out_time), check_out_time),
                        work_credit = 0.00,
                        duration_status = 'ADMIN_ADJUSTED_OT'
                `;
                await txQuery(sql, [ma_nv, dateStr, dbStatus, hours, check_in_time || null, check_out_time || null]);
            }

            if (dateStr) {
                const parts = String(dateStr).split('-');
                if (parts.length >= 2) {
                    const yUpd = parseInt(parts[0], 10);
                    const mUpd = parseInt(parts[1], 10);
                    if (yUpd && mUpd) {
                        await require('./payrollService').autoResolveSalaryDisputes({
                            ma_nv,
                            month: mUpd,
                            year: yUpd,
                            resolved_note: `Quản trị viên đã cập nhật bảng công ngày ${dateStr}`,
                            current_user,
                            txQuery
                        }).catch((err) => {
                            logWarning('ATT_DISPUTE_AUTO_RESOLVE', 'Failed to auto-resolve salary disputes after attendance update', err, { ma_nv, date: dateStr });
                        });
                    }
                }
            }
        });

        if (current_user) {
            await logAuditEvent({
                actor_id: current_user.ma_nv || current_user.username || 'unknown',
                actor_role: current_user.role || 'unknown',
                action: isDelete ? 'DELETE_ATTENDANCE' : 'UPDATE_ATTENDANCE',
                resource: 'attendance',
                details: isDelete
                    ? { ma_nv, record_date: dateStr, reason: cleanReason }
                    : { target_ma_nv: ma_nv, dateStr, status: dbStatus, hours, reason: cleanReason }
            });
        }

        return { success: true };
    }

    validateImageSnapshot(image_snapshot) {
        if (!image_snapshot || typeof image_snapshot !== 'string') {
            const error = new Error('Ảnh chụp chấm công không hợp lệ!');
            error.statusCode = 400;
            throw error;
        }

        const match = image_snapshot.match(/^data:([^;]+);base64,(.+)$/);
        let mimeType = '';
        let base64Content = image_snapshot;

        if (match) {
            mimeType = match[1];
            base64Content = match[2];
            if (!mimeType.startsWith('image/')) {
                const error = new Error('Định dạng tệp không phải là ảnh hợp lệ!');
                error.statusCode = 400;
                throw error;
            }
        }

        let buffer;
        try {
            buffer = Buffer.from(base64Content, 'base64');
        } catch {
            const error = new Error('Chuỗi dữ liệu ảnh Base64 không hợp lệ!');
            error.statusCode = 400;
            throw error;
        }

        // Giới hạn dung lượng tối đa 150KB để bảo vệ CSDL Aiven MySQL không bị phình to
        if (buffer.length > 150 * 1024) {
            const error = new Error('Ảnh vượt quá dung lượng tối đa cho phép (150KB)! Vui lòng nén ảnh trước khi tải lên.');
            error.statusCode = 400;
            throw error;
        }

        // Magic bytes check:
        // WebP: RIFF (bytes 0-3: 0x52, 0x49, 0x46, 0x46) & WEBP (bytes 8-11: 0x57, 0x45, 0x42, 0x50)
        const isWebP = buffer.length >= 12 &&
            buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
            buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50;

        // JPEG: 0xFF, 0xD8, 0xFF
        const isJPEG = buffer.length >= 3 &&
            buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF;

        // PNG: 0x89, 0x50, 0x4E, 0x47
        const isPNG = buffer.length >= 4 &&
            buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47;

        if (!isWebP && !isJPEG && !isPNG) {
            const error = new Error('Ảnh chụp chấm công không hợp lệ: Thiếu chữ ký định dạng magic bytes hợp lệ!');
            error.statusCode = 400;
            throw error;
        }

        return true;
    }

    parseTimeToMinutes(timeStr, defaultMins = 480) {
        if (!timeStr || typeof timeStr !== 'string') return defaultMins;
        const parts = timeStr.trim().split(':').map(Number);
        if (parts.length >= 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
            return parts[0] * 60 + parts[1];
        }
        return defaultMins;
    }

    parseTimeToSeconds(timeStr) {
        if (!timeStr || typeof timeStr !== 'string') return null;
        const parts = timeStr.trim().split(':').map(Number);
        if (parts.length >= 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
            const sec = parts.length >= 3 && !isNaN(parts[2]) ? parts[2] : 0;
            return parts[0] * 3600 + parts[1] * 60 + sec;
        }
        return null;
    }

    async generateDynamicBranchQr({ branch_id = null, ttl_seconds = 90, current_user = null } = {}) {
        const { getVietnamDateString, getVietnamTimeString } = require('../utils/timeHelper');
        const companySettingsRows = await query('SELECT allowed_locations, latitude, longitude, radius_meters FROM company_settings LIMIT 1');
        const cs = (companySettingsRows && companySettingsRows[0]) ? companySettingsRows[0] : {};
        const allowedLocations = parseAllowedLocations(
            cs.allowed_locations,
            cs.latitude,
            cs.longitude,
            cs.radius_meters
        );

        const targetBranch = branch_id
            ? allowedLocations.find((loc) => String(loc.id) === String(branch_id).trim())
            : allowedLocations[0];

        if (!targetBranch) {
            const err = new Error('Không tìm thấy chi nhánh / điểm chấm công hợp lệ để tạo mã QR!');
            err.statusCode = 404;
            err.code = 'BRANCH_NOT_FOUND';
            throw err;
        }

        const actorId = current_user ? (current_user.ma_nv || current_user.username || 'admin') : 'admin';
        const qrData = generateAttendanceQrToken({
            branchId: targetBranch.id,
            branchName: targetBranch.name,
            ttlSeconds: ttl_seconds,
            issuedBy: actorId
        });

        await logAuditEvent({
            actor_id: actorId,
            actor_role: current_user ? current_user.role : 'admin',
            action: 'GENERATE_ATTENDANCE_QR_SESSION',
            resource: 'attendance_qr',
            details: {
                branch_id: targetBranch.id,
                branch_name: targetBranch.name,
                ttl_seconds: qrData.ttl_seconds,
                exp: qrData.exp,
                server_date_vn: getVietnamDateString(new Date()),
                server_time_vn: getVietnamTimeString(new Date())
            }
        });

        return {
            ...qrData,
            attendance_method: targetBranch.attendance_method || 'GPS'
        };
    }

    async precheckAttendanceBranch({
        lat = null,
        lng = null,
        zalo_location_token = null,
        zalo_access_token = '',
        work_location_type = 'OFFICE',
        field_note = '',
        current_user = null,
        ip_address = '',
        currentTime = null
    } = {}) {
        if (!current_user || !current_user.ma_nv) {
            const error = new Error('Yêu cầu đăng nhập tài khoản nhân viên để kiểm tra chấm công!');
            error.statusCode = 401;
            throw error;
        }

        const ma_nv = current_user.ma_nv;
        const { getVietnamDateString, getVietnamTimeString } = require('../utils/timeHelper');

        const today = currentTime instanceof Date ? currentTime : new Date();
        const dateStr = getVietnamDateString(today);
        const timeStr = getVietnamTimeString(today);
        const [currentYear, currentMonth] = dateStr.split('-').map(Number);

        const [empRows, companyRows, todayLogRows, holRows, isLocked] = await Promise.all([
            query(
                "SELECT ma_nv, ho_ten, role, is_locked, status, COALESCE(shift_type, 'FULL_DAY') as shift_type, custom_start_time, custom_end_time FROM employees WHERE ma_nv = ? LIMIT 1",
                [ma_nv]
            ),
            query('SELECT allowed_locations, latitude, longitude, radius_meters, office_ip_whitelist, work_start, lunch_start, lunch_end, work_end FROM company_settings LIMIT 1'),
            query(`SELECT ${ATTENDANCE_LOG_FIELDS} FROM attendance_logs WHERE employee_id = ? AND record_date = ? LIMIT 1`, [ma_nv, dateStr]),
            query(
                "SELECT id, holiday_name, DATE_FORMAT(start_date, '%Y-%m-%d') as start_date, DATE_FORMAT(end_date, '%Y-%m-%d') as end_date, COALESCE(salary_multiplier, 3.00) as salary_multiplier FROM public_holidays WHERE start_date <= ? AND end_date >= ? LIMIT 1",
                [dateStr, dateStr]
            ).catch(() => []),
            this.isPeriodLocked(currentMonth, currentYear)
        ]);

        const emp = empRows && empRows[0];
        if (!emp) {
            const err = new Error('Mã nhân viên không tồn tại!');
            err.statusCode = 404;
            throw err;
        }
        if (emp.role === 'accountant' || current_user.role === 'accountant') {
            const perms = await getAccountantPermissions();
            if (!perms?.accountant_manual_checkin) {
                const err = new Error('Tài khoản Kế toán đang ở chế độ tự động tính công, không cần chấm công thủ công.');
                err.statusCode = 403;
                err.code = 'ACCOUNTANT_AUTO_ATTENDANCE_MODE';
                throw err;
            }
        }

        const cs = (companyRows && companyRows[0]) ? companyRows[0] : {};
        const allowedLocations = parseAllowedLocations(
            cs.allowed_locations,
            cs.latitude,
            cs.longitude,
            cs.radius_meters
        );

        const cleanClientIp = normalizeIp(ip_address);
        const ipWhitelist = String(cs.office_ip_whitelist || '')
            .split(',')
            .map((s) => normalizeIp(s))
            .filter(Boolean);
        const matchedWifi = Boolean(cleanClientIp && ipWhitelist.includes(cleanClientIp));
        const isFieldWork = normalizeWorkMode(work_location_type) === 'FIELD_WORK';

        const numLat = lat !== null && lat !== undefined && lat !== '' && Number.isFinite(Number(lat)) ? Number(lat) : null;
        const numLng = lng !== null && lng !== undefined && lng !== '' && Number.isFinite(Number(lng)) ? Number(lng) : null;
        const resolvedSource = matchedWifi ? 'wifi' : ((numLat !== null && numLng !== null) ? 'gps' : 'none');

        let matchedBranch = null;
        let nearestBranch = allowedLocations[0] || { id: 'loc_hq_1', name: 'Trụ sở chính Đà Nẵng', lat: 16.0544, lng: 108.2022, radius: 500, attendance_method: 'GPS' };
        let minDistanceMeters = Infinity;

        if (numLat !== null && numLng !== null) {
            for (const loc of allowedLocations) {
                const dist = calculateDistanceMeters(numLat, numLng, Number(loc.lat), Number(loc.lng));
                if (dist < minDistanceMeters) {
                    minDistanceMeters = dist;
                    nearestBranch = loc;
                }
                if (dist <= (Number(loc.radius) || 500) && !matchedBranch) {
                    matchedBranch = loc;
                }
            }
        }

        const todayLog = todayLogRows && todayLogRows[0] ? todayLogRows[0] : null;
        const todayHoliday = holRows && holRows[0] ? holRows[0] : null;
        const effToday = computeTodayEffectiveStatus({
            todayStr: dateStr,
            todayLog,
            holidays: todayHoliday ? [todayHoliday] : []
        });
        const reqEffects = await getApprovedRequestEffectsForDate(ma_nv, dateStr, query, cs);
        const isHalfDayLeaveToday = !reqEffects.hasFullPaidLeave && (
            reqEffects.hasMorningPaidHalfLeave ||
            reqEffects.hasAfternoonPaidHalfLeave ||
            reqEffects.hasApprovedUnpaidHalfMorning ||
            reqEffects.hasApprovedUnpaidHalfAfternoon ||
            Number(effToday.work_credit) < 1
        );

        const isAdmin = emp.role === 'admin' || current_user.role === 'admin';
        const isAccountLocked = emp.status === 'inactive' || emp.is_locked === 1 || emp.is_locked === true;
        const lockedCodes = ['L', 'KL', 'OT', '1+OT'];
        const isStatusLocked = lockedCodes.includes(effToday.effective_code) ||
            (effToday.effective_code === 'P' && !isHalfDayLeaveToday) ||
            (effToday.effective_code === '1' && effToday.is_admin_adjusted);
        const alreadyCheckedOut = Boolean(todayLog && todayLog.check_in_time && todayLog.check_out_time);

        let blockReason = null;
        let errorCode = null;
        if (isAdmin) {
            blockReason = 'Tài khoản Quản trị viên không tham gia chấm công cá nhân.';
            errorCode = 'ADMIN_EXCLUDED';
        } else if (isAccountLocked) {
            blockReason = 'Tài khoản nhân sự đang bị tạm khóa.';
            errorCode = 'ACCOUNT_LOCKED';
        } else if (isLocked) {
            blockReason = `Kỳ công Tháng ${currentMonth}/${currentYear} đã bị khóa sổ.`;
            errorCode = 'PERIOD_LOCKED';
        } else if (isStatusLocked) {
            blockReason = effToday.note || 'Trạng thái công hôm nay đã được chốt.';
            errorCode = 'EFFECTIVE_STATUS_LOCKED';
        } else if (alreadyCheckedOut) {
            blockReason = 'Bạn đã hoàn tất cả vào ca và tan ca hôm nay.';
            errorCode = 'ALREADY_CHECKED_OUT';
        } else if (!isFieldWork && !matchedBranch && !matchedWifi && numLat !== null && numLng !== null) {
            const distRounded = Number.isFinite(minDistanceMeters) ? Math.round(minDistanceMeters) : 999999;
            blockReason = `Bạn đang ngoài phạm vi các điểm chấm công văn phòng (Cách ${nearestBranch.name} ${distRounded}m, cho phép ${nearestBranch.radius}m). Vui lòng tới gần công ty, kết nối Wi-Fi công ty hoặc chọn mục "Đi công trình"!`;
            errorCode = 'OUT_OF_GEOFENCE';
        } else if (!isFieldWork && !matchedBranch && !matchedWifi && (numLat === null || numLng === null)) {
            blockReason = 'Chưa bật định vị GPS và chưa kết nối Wi-Fi công ty. Vui lòng bật vị trí trên điện thoại hoặc kết nối Wi-Fi văn phòng để chấm công.';
            errorCode = 'EMPTY_LOCATION';
        }

        const checkType = (todayLog && todayLog.check_in_time && !todayLog.check_out_time) ? 'OUT' : 'IN';
        const activeShiftCode = (emp.shift_type && SHIFT_DEFINITIONS[String(emp.shift_type).trim().toUpperCase()])
            ? String(emp.shift_type).trim().toUpperCase()
            : 'FULL_DAY';

        const distanceMetersRounded = Number.isFinite(minDistanceMeters) ? Math.round(minDistanceMeters) : null;
        const isAllowed = !blockReason;

        return {
            ready: isAllowed,
            allowed: isAllowed,
            can_check_in: isAllowed,
            block_reason: blockReason,
            error_code: errorCode,
            location_proof_token: null,
            verified_lat: numLat,
            verified_lng: numLng,
            resolved_lat: numLat,
            resolved_lng: numLng,
            location_source: resolvedSource,
            check_type: checkType,
            shift_type: activeShiftCode,
            shift_label: (SHIFT_DEFINITIONS[activeShiftCode] || SHIFT_DEFINITIONS.FULL_DAY).label,
            today_effective_status: effToday,
            matched_branch: matchedBranch ? { id: matchedBranch.id, name: matchedBranch.name, radius: matchedBranch.radius, attendance_method: 'GPS' } : null,
            nearest_branch: nearestBranch ? { id: nearestBranch.id, name: nearestBranch.name, radius: nearestBranch.radius, attendance_method: 'GPS' } : null,
            distance_meters: distanceMetersRounded,
            in_geofence: isFieldWork ? true : Boolean(matchedBranch || matchedWifi),
            matched_wifi: matchedWifi,
            work_location_type: isFieldWork ? 'FIELD_WORK' : 'OFFICE',
            required_method: 'GPS',
            requires_qr: false,
            period_locked: Boolean(isLocked),
            server_date_vn: dateStr,
            server_time_vn: timeStr,
            timezone: 'Asia/Ho_Chi_Minh'
        };
    }

    async checkInMultiFactor({ lat, lng, location_proof_token = null, zalo_location_token, zalo_access_token = '', qr_token = null, client_nonce = null, attendance_mode = null, image_snapshot, device_id = null, device_info, device_name = null, user_agent = '', is_fake_gps = false, is_fake_device = false, gps_accuracy = null, work_location_type = 'OFFICE', field_note = '', shift_type = null, action_type = 'IN', allowCheckout = false, current_user = null, ip_address = '', currentTime = null, faultInjectionHook = null }) {
        if (!current_user || !current_user.ma_nv) {
            const error = new Error('Yêu cầu đăng nhập tài khoản nhân viên để chấm công!');
            error.statusCode = 401;
            throw error;
        }

        const ma_nv = current_user.ma_nv;
        const requestedActionRaw = String(action_type || 'IN').trim().toUpperCase();
        const isOutAction = requestedActionRaw.includes('OUT');
        if (isOutAction && !allowCheckout) {
            const error = new Error('Không được gửi action_type OUT qua endpoint check-in. Vui lòng sử dụng POST /api/attendance/check-out!');
            error.statusCode = 400;
            error.code = 'INVALID_ACTION_TYPE';
            throw error;
        }
        const requestedAction = isOutAction ? 'OUT' : 'IN';
        const { getVietnamDateString, getVietnamTimeString } = require('../utils/timeHelper');
        const today = currentTime instanceof Date ? currentTime : new Date();
        const dateStr = getVietnamDateString(today);
        const timeStr = getVietnamTimeString(today);

        // 1. Kiểm tra tài khoản có bị tạm khóa không & lấy thông tin ràng buộc thiết bị + ca làm việc riêng
        const empCheck = await query("SELECT ma_nv, ho_ten, role, is_locked, status, luong_cb, ngay_chinh_thuc, chuc_danh, bound_device_id, bound_device_name, primary_device_set_at, device_binding_mode, known_devices_json, COALESCE(multi_device_alert, 0) as multi_device_alert, COALESCE(shift_type, 'FULL_DAY') as shift_type, custom_start_time, custom_end_time FROM employees WHERE ma_nv = ?", [ma_nv]);
        if (!empCheck || empCheck.length === 0) {
            const error = new Error('Mã nhân viên không tồn tại trong hệ thống!');
            error.statusCode = 404;
            throw error;
        }
        const emp = empCheck[0];
        if (emp.role === 'admin' || current_user.role === 'admin') {
            const error = new Error('Tài khoản Quản trị viên chỉ dùng để quản lý hệ thống, không tham gia chấm công cá nhân!');
            error.statusCode = 403;
            throw error;
        }
        if (emp.role === 'accountant' || current_user.role === 'accountant') {
            const perms = await getAccountantPermissions();
            if (!perms?.accountant_manual_checkin) {
                const error = new Error('Tài khoản Kế toán đang ở chế độ tự động tính công, không cần chấm công thủ công.');
                error.statusCode = 403;
                error.code = 'ACCOUNTANT_AUTO_ATTENDANCE_MODE';
                throw error;
            }
        }
        if (emp.status === 'inactive' || emp.is_locked === 1 || emp.is_locked === true) {
            const error = new Error(`Tài khoản nhân viên ${ma_nv} đang bị TẠM KHÓA. Không thể thực hiện chấm công!`);
            error.statusCode = 403;
            throw error;
        }

        // 2. Xác thực trước định dạng ảnh (chỉ upload Cloudinary SAU KHI đạt mọi điều kiện vị trí & ca làm)
        let resolvedCheckInImageRef = null;
        let pendingRawImageDataUrl = null;
        if (image_snapshot && typeof image_snapshot === 'string' && image_snapshot.trim()) {
            const trimmedImg = image_snapshot.trim();
            if (trimmedImg.startsWith('/api/media/') || trimmedImg.startsWith('https://res.cloudinary.com/')) {
                const { validateMediaReference } = require('../utils/mediaValidator');
                resolvedCheckInImageRef = validateMediaReference(trimmedImg, { maxInlineBytes: 155 * 1024, allowNull: true });
            } else {
                const { parseBase64ImageDataUrl } = require('../utils/mediaValidator');
                const { getUploadSecurityConfig } = require('../config/cloudinaryConfig');
                parseBase64ImageDataUrl(trimmedImg, {
                    maxDecodedBytes: getUploadSecurityConfig().maxDocumentSizeBytes
                });
                pendingRawImageDataUrl = trimmedImg;
            }
        }

        // Chuẩn hóa chuỗi định danh & tên thương mại thiết bị
        const deviceIdentity = parseDeviceIdentity({ device_id, device_name, device_info, user_agent });
        const deviceStr = deviceIdentity.deviceId || null;

        // Đọc cấu hình công ty (tọa độ GPS + bán kính + danh sách Wi-Fi công ty)
        const companySettingsRows = await query(`SELECT ${ATTENDANCE_COMPANY_SETTINGS_FIELDS} FROM company_settings LIMIT 1`);
        const cs = (companySettingsRows && companySettingsRows[0]) ? companySettingsRows[0] : {};
        const allowedLocations = parseAllowedLocations(
            cs.allowed_locations,
            cs.latitude,
            cs.longitude,
            cs.radius_meters
        );
        const cleanClientIp = normalizeIp(ip_address);
        const ipWhitelist = String(cs.office_ip_whitelist || '')
            .split(',')
            .map(s => normalizeIp(s))
            .filter(Boolean);
        const matchedWifiIp = Boolean(cleanClientIp && ipWhitelist.includes(cleanClientIp));

        // 3. V75: Chấm công nhẹ nhàng qua tọa độ GPS trực tiếp hoặc Wi-Fi công ty (không dùng token định vị xoay vòng)
        let location_source = matchedWifiIp ? 'wifi' : 'gps';
        let is_low_trust = 0;
        let finalLat = lat;
        let finalLng = lng;
        let numLat = (lat !== null && lat !== undefined && lat !== '' && Number.isFinite(Number(lat))) ? Number(lat) : null;
        let numLng = (lng !== null && lng !== undefined && lng !== '' && Number.isFinite(Number(lng))) ? Number(lng) : null;

        // Helper kích hoạt Cảnh báo Đỏ 2 chiều (CRITICAL_FRAUD)
        // V65: Tuyệt đối KHÔNG tự động INSERT status = '0' (Nghỉ không lương) vào attendance_logs khi phát sinh lỗi thao tác / bảo mật!
        const triggerCriticalFraud = async (fraudType, fraudReason) => {
            await logAuditEvent({
                actor_id: ma_nv,
                actor_role: current_user.role || 'worker',
                action: 'CRITICAL_FRAUD',
                resource: 'attendance_security',
                details: {
                    fraud_type: fraudType,
                    reason: fraudReason,
                    device_fingerprint: deviceStr,
                    lat: numLat,
                    lng: numLng,
                    date: dateStr,
                    time: timeStr
                },
                ip_address
            });

            const error = new Error('⚠️ Không thể xác nhận chấm công do phát hiện tín hiệu vị trí giả lập (Mock Location). Vui lòng tắt ứng dụng giả lập GPS và thử lại!');
            error.statusCode = 403;
            error.code = 'SECURITY_VIOLATION_FRAUD';
            error.fraud_type = fraudType;
            error.fraud_reason = fraudReason;
            throw error;
        };

        const isFieldWorkReq = normalizeWorkMode(work_location_type) === 'FIELD_WORK';
        if (isFieldWorkReq) {
            location_source = numLat !== null && numLng !== null ? 'gps' : 'field_fallback';
        }

        const hasRawCoords = finalLat !== null && finalLat !== undefined && finalLat !== '' &&
            finalLng !== null && finalLng !== undefined && finalLng !== '';

        // 3.0 Kiểm tra Nonce chống Replay Request & Dynamic QR Token (nếu có)
        let verifiedQrInfo = null;
        let qrVerifiedBranch = null;
        let qrNonceHash = null;
        let clientNonceHash = null;

        if (client_nonce && typeof client_nonce === 'string' && client_nonce.trim()) {
            const cleanNonce = client_nonce.trim().slice(0, 128);
            clientNonceHash = `CLI_NONCE_${crypto.createHash('sha256').update(`${ma_nv}:${cleanNonce}`).digest('hex').slice(0, 50)}`;
            const existingClientNonce = await query(
                'SELECT key_hash FROM idempotency_keys WHERE key_hash = ? AND created_at >= NOW() - INTERVAL 15 MINUTE LIMIT 1',
                [clientNonceHash]
            ).catch(() => []);
            if (existingClientNonce && existingClientNonce.length > 0) {
                const err = new Error('Yêu cầu chấm công trùng lặp hoặc có dấu hiệu gửi lại (Replay Request). Vui lòng thử lại!');
                err.statusCode = 409;
                err.code = 'NONCE_REPLAYED';
                throw err;
            }
        }

        if (qr_token && typeof qr_token === 'string' && qr_token.trim()) {
            const qrEpoch = Math.floor(today.getTime() / 1000);
            verifiedQrInfo = verifyAttendanceQrToken(qr_token, qrEpoch);
            qrNonceHash = `QR_NONCE_${crypto.createHash('sha256').update(verifiedQrInfo.nonce).digest('hex').slice(0, 52)}`;
            const existingQrNonce = await query(
                'SELECT key_hash FROM idempotency_keys WHERE key_hash = ? AND created_at >= NOW() - INTERVAL 15 MINUTE LIMIT 1',
                [qrNonceHash]
            ).catch(() => []);
            if (existingQrNonce && existingQrNonce.length > 0) {
                const err = new Error('Mã QR chấm công này đã được sử dụng trước đó (chống replay attack). Vui lòng quét mã QR mới nhất!');
                err.statusCode = 403;
                err.code = 'QR_TOKEN_REPLAYED';
                throw err;
            }
            qrVerifiedBranch = allowedLocations.find((loc) => String(loc.id) === String(verifiedQrInfo.branch_id)) || null;
            if (!qrVerifiedBranch) {
                const err = new Error('Mã QR không thuộc chi nhánh hoặc địa điểm hợp lệ của Sedinco!');
                err.statusCode = 400;
                err.code = 'INVALID_QR_BRANCH';
                throw err;
            }
        }

        if (!hasRawCoords && !matchedWifiIp && !qrVerifiedBranch && !isFieldWorkReq) {
            const error = new Error('Không thể xác định tọa độ GPS hiện tại. Vui lòng bật GPS trên điện thoại, kết nối Wi-Fi Công ty hoặc bật chế độ Đi Công Trình và thử lại!');
            error.statusCode = 400;
            throw error;
        }

        if (hasRawCoords) {
            numLat = Number(finalLat);
            numLng = Number(finalLng);
            if (isNaN(numLat) || isNaN(numLng) || numLat < -90 || numLat > 90 || numLng < -180 || numLng > 180) {
                if (!matchedWifiIp) {
                    const error = new Error('Tọa độ GPS ngoài phạm vi hợp lệ (Vĩ độ: [-90, 90], Kinh độ: [-180, 180])!');
                    error.statusCode = 400;
                    throw error;
                }
                numLat = null;
                numLng = null;
            }
        }

        // 3.1 Kiểm tra cờ Fake GPS trực tiếp hoặc độ chính xác giả mạo
        if (is_fake_gps === true || is_fake_gps === 'true' || (gps_accuracy !== null && Number(gps_accuracy) < 0)) {
            await triggerCriticalFraud('FAKE_GPS', 'Phát hiện phần mềm giả mạo vị trí (Mock Location / Fake GPS)');
        }

        // 3.2 Ghi nhận hoạt động thiết bị (không chặn cứng khi nhân viên di chuyển giữa Văn phòng và Công trình hoặc dùng Zalo WebView)
        let is_suspicious = false;
        let suspicious_reason = null;

        if (is_fake_device === true || is_fake_device === 'true') {
            await triggerCriticalFraud('UNREGISTERED_DEVICE', `Phát hiện thiết bị giả mạo (${deviceStr || 'Unknown Device'})`);
        }

        // 4. Đối soát Geofence Đa chi nhánh (allowed_locations) + IP Wi-Fi Nội bộ + Chế độ Đi Công Trình (Tự do mọi nơi, không cần đăng ký trước)
        let matchedLocation = null;
        let nearestLocation = allowedLocations[0] || { name: 'Trụ sở chính Đà Nẵng', lat: 16.0544, lng: 108.2022, radius: 500 };
        let minDistanceMeters = Infinity;

        if (numLat !== null && numLng !== null) {
            for (const loc of allowedLocations) {
                const dist = calculateDistanceMeters(numLat, numLng, Number(loc.lat), Number(loc.lng));
                if (dist < minDistanceMeters) {
                    minDistanceMeters = dist;
                    nearestLocation = loc;
                }
                if (dist <= (Number(loc.radius) || 500) && !matchedLocation) {
                    matchedLocation = loc;
                }
            }
        }

        const distanceMeters = Number.isFinite(minDistanceMeters) ? Math.round(minDistanceMeters) : 999999;
        const isFieldWork = isFieldWorkReq;
        let finalLocationType = 'OFFICE';
        let locationName = nearestLocation.name || 'Trụ sở chính';
        let cleanFieldNote = field_note ? String(field_note).trim().slice(0, 400) : '';
        const targetBranchPolicy = String((qrVerifiedBranch || matchedLocation || nearestLocation)?.attendance_method || 'GPS').toUpperCase();

        if (!isFieldWork && targetBranchPolicy === 'GPS_AND_QR' && !qrVerifiedBranch) {
            const err = new Error(`Chi nhánh ${(matchedLocation || nearestLocation)?.name || 'hiện tại'} yêu cầu quét mã QR động kết hợp định vị GPS để chấm công!`);
            err.statusCode = 400;
            err.code = 'QR_REQUIRED';
            throw err;
        }
        if (!isFieldWork && targetBranchPolicy === 'QR_ONLY' && !qrVerifiedBranch) {
            const err = new Error(`Chi nhánh ${(matchedLocation || nearestLocation)?.name || 'hiện tại'} yêu cầu quét mã QR động tại điểm chấm công!`);
            err.statusCode = 400;
            err.code = 'QR_REQUIRED';
            throw err;
        }

        if (isFieldWork) {
            // V65: Đi công trình KHÔNG cần đăng ký trước, lấy GPS ở bất cứ đâu và luôn được phép chấm công Vào / Ra
            finalLocationType = 'FIELD_WORK';
            locationName = cleanFieldNote
                ? `Công trình: ${cleanFieldNote.slice(0, 80)}`
                : 'Đi công trình (GPS)';
            location_source = numLat !== null && numLng !== null ? 'gps' : 'field_fallback';
            is_low_trust = 0;
        } else if (matchedLocation) {
            if (targetBranchPolicy === 'GPS_AND_QR' && qrVerifiedBranch && String(matchedLocation.id) !== String(qrVerifiedBranch.id)) {
                const err = new Error('Vị trí GPS và mã QR động không khớp cùng một chi nhánh!');
                err.statusCode = 400;
                err.code = 'QR_BRANCH_MISMATCH';
                throw err;
            }
            finalLocationType = 'OFFICE';
            locationName = qrVerifiedBranch ? `${qrVerifiedBranch.name} (QR + GPS)` : matchedLocation.name;
            location_source = qrVerifiedBranch ? 'qr_verified' : 'gps';
            is_low_trust = 0;
        } else if (qrVerifiedBranch && (targetBranchPolicy === 'QR_ONLY' || String(attendance_mode || '').toUpperCase() === 'QR_FALLBACK')) {
            if (targetBranchPolicy === 'GPS_AND_QR') {
                const err = new Error(
                    `Chi nhánh ${qrVerifiedBranch.name} yêu cầu ở trong vùng GPS (Cách ${distanceMeters}m, cho phép ${qrVerifiedBranch.radius}m) cùng với mã QR!`
                );
                err.statusCode = 400;
                err.code = 'OUT_OF_GEOFENCE';
                throw err;
            }
            finalLocationType = 'QR_BRANCH';
            locationName = `${qrVerifiedBranch.name} (QR Động)`;
            location_source = 'qr_verified';
            is_low_trust = 0;
        } else if (matchedWifiIp) {
            finalLocationType = 'WIFI_OFFICE';
            locationName = qrVerifiedBranch
                ? `${qrVerifiedBranch.name} (QR + Wi-Fi Nội bộ)`
                : `Wi-Fi Nội bộ (${cleanClientIp})`;
            location_source = 'wifi';
            is_low_trust = 0;
        } else {
            const error = new Error(
                `Bạn đang ngoài phạm vi các điểm chấm công văn phòng (Cách ${nearestLocation.name} ${distanceMeters}m, cho phép ${nearestLocation.radius}m) và chưa kết nối Wi-Fi công ty. Vui lòng tới gần công ty, kết nối Wi-Fi văn phòng hoặc chọn mục "Đi công trình"!`
            );
            error.statusCode = 400;
            error.code = 'OUT_OF_GEOFENCE';
            error.nearest_location = nearestLocation.name;
            error.distance_meters = distanceMeters;
            throw error;
        }

        // 6. Kiểm tra kỳ công có bị khóa sổ không
        const [currentYear, currentMonth] = dateStr.split('-').map(Number);
        const isLocked = await this.isPeriodLocked(currentMonth, currentYear);
        if (isLocked) {
            const error = new Error(`Kỳ công Tháng ${currentMonth}/${currentYear} đã bị KHÓA SỔ. Không thể chấm công!`);
            error.statusCode = 400;
            error.code = 'PERIOD_LOCKED';
            throw error;
        }

        // 7. Phân tích Giờ Vào / Giờ Ra theo Giờ Riêng của Nhân Viên -> Ca làm việc -> Cấu hình Công ty
        const requestedShift = shift_type && SHIFT_DEFINITIONS[String(shift_type).trim().toUpperCase()]
            ? String(shift_type).trim().toUpperCase()
            : null;
        const empAssignedShift = emp.shift_type && SHIFT_DEFINITIONS[String(emp.shift_type).trim().toUpperCase()]
            ? String(emp.shift_type).trim().toUpperCase()
            : 'FULL_DAY';
        const activeShiftCode = requestedShift || empAssignedShift;
        const preReqEffects = await getApprovedRequestEffectsForDate(ma_nv, dateStr, query, cs);
        const hasMorningHalfLeave = preReqEffects.hasMorningPaidHalfLeave || preReqEffects.hasApprovedUnpaidHalfMorning;
        const hasAfternoonHalfLeave = preReqEffects.hasAfternoonPaidHalfLeave || preReqEffects.hasApprovedUnpaidHalfAfternoon;

        const activeShiftDef = SHIFT_DEFINITIONS[activeShiftCode] || SHIFT_DEFINITIONS.FULL_DAY;
        const resolvedSchedule = resolveEmployeeWorkSchedule({
            emp,
            cs,
            activeShiftCode,
            hasMorningHalfLeave,
            hasAfternoonHalfLeave,
            hasRequestedShift: Boolean(requestedShift)
        });

        const workStartStr = resolvedSchedule.workStartStr;
        const lunchStartStr = resolvedSchedule.lunchStartStr;
        const lunchEndStr = resolvedSchedule.lunchEndStr;
        const workEndStr = resolvedSchedule.workEndStr;
        const graceMinutes = cs.grace_period_minutes !== undefined && cs.grace_period_minutes !== null ? Number(cs.grace_period_minutes) : 15;

        const currentMins = this.parseTimeToMinutes(timeStr, 480);
        const shortTime = timeStr.slice(0, 5);
        const prevDateStr = getVietnamDateString(new Date(today.getTime() - 24 * 3600 * 1000));

        const checkInMethod = finalLocationType === 'FIELD_WORK'
            ? 'field_checkin'
            : finalLocationType === 'WIFI_OFFICE'
            ? 'wifi_office'
            : qrVerifiedBranch
            ? 'dynamic_qr'
            : 'one_touch_gps';

        let cloudinaryService = null;
        let uploadedAsset = null;
        if (pendingRawImageDataUrl) {
            cloudinaryService = require('./cloudinaryService');
            const uploaded = await cloudinaryService.uploadEvidenceMedia({
                file_data_url: pendingRawImageDataUrl,
                category: 'attendance_evidence',
                reference_date: currentTime ? undefined : getVietnamDateString(new Date()),
                current_user,
                ip_address
            });
            uploadedAsset = uploaded || null;
            resolvedCheckInImageRef = uploaded?.url || null;
        }

        let txOutcome;
        try {
        txOutcome = await withTransaction(async (txQuery) => {
            if (faultInjectionHook && process.env.NODE_ENV === 'test') {
                await faultInjectionHook(txQuery);
            }

            // Khóa dòng nhân viên trong Transaction để serialize mọi cú bấm chấm công đồng thời
            await txQuery('SELECT ma_nv FROM employees WHERE ma_nv = ? FOR UPDATE', [ma_nv]);

            let targetRecordDate = dateStr;
            const existingRows = await txQuery(
                `SELECT ${ATTENDANCE_LOG_FIELDS} FROM attendance_logs WHERE employee_id = ? AND record_date = ? FOR UPDATE`,
                [ma_nv, targetRecordDate]
            );
            let existingLog = existingRows && existingRows.length > 0 ? existingRows[0] : null;

            // Xử lý ranh giới qua đêm dành riêng cho NIGHT_SHIFT (trước 06:00 sáng đóng ca đêm ngày hôm trước)
            if (!existingLog && activeShiftCode === 'NIGHT_SHIFT' && currentMins < 360) {
                const prevNightRows = await txQuery(
                    `SELECT ${ATTENDANCE_LOG_FIELDS} FROM attendance_logs WHERE employee_id = ? AND record_date = ? AND shift_type = 'NIGHT_SHIFT' AND check_in_time IS NOT NULL AND (check_out_time IS NULL OR check_out_time = '') FOR UPDATE`,
                    [ma_nv, prevDateStr]
                );
                if (prevNightRows && prevNightRows.length > 0) {
                    existingLog = prevNightRows[0];
                    targetRecordDate = prevDateStr;
                    const [prevY, prevM] = prevDateStr.split('-').map(Number);
                    if (prevM !== currentMonth || prevY !== currentYear) {
                        const prevLockRows = await txQuery(
                            'SELECT is_locked FROM period_locks WHERE month = ? AND year = ? LIMIT 1',
                            [prevM, prevY]
                        );
                        if (prevLockRows?.[0]?.is_locked) {
                            const err = new Error(`Kỳ công Tháng ${prevM}/${prevY} của ca đêm đã bị KHÓA SỔ. Không thể chấm ra!`);
                            err.statusCode = 400;
                            err.code = 'PERIOD_LOCKED';
                            throw err;
                        }
                    }
                }
            }
            const [targetYear, targetMonth] = targetRecordDate.split('-').map(Number);

            const hasExistingCheckIn = Boolean(existingLog && existingLog.check_in_time);
            const hasExistingCheckOut = Boolean(existingLog && existingLog.check_out_time);

            // V65 Unified State Machine Guardrails (ưu tiên kiểm tra trạng thái Vào/Ra trước):
            if (requestedAction === 'IN') {
                if (hasExistingCheckIn) {
                    const err = new Error('Bạn đã chấm công vào ca hôm nay rồi.');
                    err.statusCode = 409;
                    err.code = 'ALREADY_CHECKED_IN';
                    throw err;
                }
            } else if (requestedAction === 'OUT') {
                if (!hasExistingCheckIn) {
                    const err = new Error('Bạn chưa chấm công vào ca hôm nay.');
                    err.statusCode = 400;
                    err.code = 'NOT_CHECKED_IN_YET';
                    throw err;
                }
                if (hasExistingCheckOut) {
                    const err = new Error('Bạn đã hoàn tất chấm công ra ca hôm nay rồi.');
                    err.statusCode = 409;
                    err.code = 'ALREADY_CHECKED_OUT';
                    throw err;
                }
            }

            const targetReqEffects = await getApprovedRequestEffectsForDate(ma_nv, targetRecordDate, txQuery, cs);
            const targetLinkedReqIdsStr = targetReqEffects.linkedRequests.length > 0
                ? targetReqEffects.linkedRequests.map((r) => r.id).filter(Boolean).join(',').slice(0, 255)
                : null;
            const targetHalfLeave = !targetReqEffects.hasFullPaidLeave && (
                targetReqEffects.hasMorningPaidHalfLeave ||
                targetReqEffects.hasAfternoonPaidHalfLeave ||
                targetReqEffects.hasApprovedUnpaidHalfMorning ||
                targetReqEffects.hasApprovedUnpaidHalfAfternoon
            );

            const holRows = await txQuery(
                "SELECT id, holiday_name, DATE_FORMAT(start_date, '%Y-%m-%d') as start_date, DATE_FORMAT(end_date, '%Y-%m-%d') as end_date, COALESCE(salary_multiplier, 3.00) as salary_multiplier FROM public_holidays WHERE start_date <= ? AND end_date >= ? LIMIT 1",
                [targetRecordDate, targetRecordDate]
            ).catch(() => []);
            const todayHoliday = holRows && holRows[0] ? holRows[0] : null;
            const effToday = computeTodayEffectiveStatus({
                todayStr: targetRecordDate,
                todayLog: existingLog,
                holidays: todayHoliday ? [todayHoliday] : []
            });
            const lockedCodes = ['L', 'KL', 'OT', '1+OT'];
            if (
                lockedCodes.includes(effToday.effective_code) ||
                (effToday.effective_code === 'P' && !targetHalfLeave && Number(effToday.work_credit) >= 1) ||
                (effToday.effective_code === '1' && effToday.is_admin_adjusted)
            ) {
                const err = new Error(effToday.note || 'Hôm nay đã được ghi nhận công hoặc nghỉ theo quy định, không thể chấm công thêm!');
                err.statusCode = 400;
                err.code = 'EFFECTIVE_STATUS_LOCKED';
                throw err;
            }

            const isCheckOut = requestedAction === 'OUT';
            const checkType = isCheckOut ? 'OUT' : 'IN';
            let devActivity = null;
            if ((current_user.role === 'worker' || current_user.role === 'accountant') && deviceStr) {
                devActivity = await recordEmployeeDeviceActivity(emp, {
                    device_id: deviceStr,
                    device_name: deviceIdentity.deviceName,
                    device_info,
                    user_agent,
                    ip_address: cleanClientIp,
                    source: isCheckOut ? 'check_out' : 'check_in',
                    action_type: isCheckOut ? 'CHECK_OUT' : 'CHECK_IN',
                    dbQuery: txQuery
                }).catch(() => null);
            }
            const devWarnType = devActivity?.warningType && devActivity.warningType !== 'NONE' ? devActivity.warningType : null;
            const devWarnObj = null;
            const devNameSaved = devActivity?.parsed?.deviceName || deviceIdentity.deviceName || null;
            const peerLabel = devActivity?.sharedPeer?.ho_ten ? String(devActivity.sharedPeer.ho_ten).trim() : null;
            const singleDevNote = devWarnType === 'SHARED_DEVICE' && peerLabel
                ? `${isCheckOut ? 'Ra ca' : 'Vào ca'}: Thiết bị dùng chung với ${peerLabel}`.slice(0, 480)
                : null;
            const resolvedWarnNote = singleDevNote
                ? (existingLog?.device_warning_note && isCheckOut
                    ? `${existingLog.device_warning_note} | ${singleDevNote}`.slice(0, 500)
                    : singleDevNote)
                : (existingLog?.device_warning_note || null);
            let resolvedCheckInMode = isFieldWork ? 'FIELD_WORK' : 'OFFICE';
            let resolvedCheckOutMode = null;
            let resolvedWorkLocationType = finalLocationType;
            let resolvedFieldNote = cleanFieldNote || null;
            let late_minutes = existingLog ? (Number(existingLog.late_minutes) || 0) : 0;
            let early_leave_minutes = 0;
            let work_hours = existingLog ? (Number(existingLog.work_hours) || 0) : 0;
            let ot_hours = existingLog ? (Number(existingLog.ot_hours) || 0) : 0;
            let morning_worked_minutes = existingLog ? (Number(existingLog.morning_worked_minutes) || 0) : 0;
            let afternoon_worked_minutes = existingLog ? (Number(existingLog.afternoon_worked_minutes) || 0) : 0;
            let work_credit = (existingLog && existingLog.work_credit !== null && existingLog.work_credit !== undefined)
                ? Number(existingLog.work_credit)
                : 0;
            let duration_status = existingLog ? (existingLog.duration_status || null) : null;
            let session_summary = '';
            let newStatus = existingLog && existingLog.status && existingLog.status !== '0' ? existingLog.status : 'WORKING';
            let shiftEvaluation = '';
            let detailedMessage = '';

            const empCustomStart = (!requestedShift && emp.custom_start_time) ? normalizeTimeHHMM(emp.custom_start_time, null) : null;
            const empCustomEnd = (!requestedShift && emp.custom_end_time) ? normalizeTimeHHMM(emp.custom_end_time, null) : null;
            const companyMorningStart = activeShiftCode === 'NIGHT_SHIFT'
                ? SHIFT_DEFINITIONS.NIGHT_SHIFT.start
                : resolvedSchedule.morningStartStr;
            const companyAfternoonEnd = activeShiftCode === 'NIGHT_SHIFT'
                ? SHIFT_DEFINITIONS.NIGHT_SHIFT.end
                : resolvedSchedule.afternoonEndStr;

            if (!isCheckOut) {
                // LẦN BẤM 1 TRONG NGÀY -> CHECK-IN (VÀO CA): ghi nhận status = 'WORKING', work_credit = 0, duration_status = 'WORKING_IN_PROGRESS'
                const lateCalc = computeLateAndEarlyMinutes({
                    checkInTime: timeStr,
                    checkOutTime: null,
                    morningStartStr: companyMorningStart,
                    morningEndStr: lunchStartStr,
                    afternoonStartStr: lunchEndStr,
                    afternoonEndStr: companyAfternoonEnd,
                    shiftCode: activeShiftCode,
                    customStartStr: empCustomStart,
                    customEndStr: empCustomEnd,
                    graceMinutes,
                    approvedWaiverWindows: targetReqEffects.waiverWindows,
                    hasMorningPaidLeave: targetReqEffects.hasMorningPaidHalfLeave,
                    hasAfternoonPaidLeave: targetReqEffects.hasAfternoonPaidHalfLeave,
                    hasMorningLeave: targetReqEffects.hasApprovedUnpaidHalfMorning,
                    hasAfternoonLeave: targetReqEffects.hasApprovedUnpaidHalfAfternoon
                });
                late_minutes = lateCalc.late_minutes;
                newStatus = 'WORKING';
                work_credit = 0;
                duration_status = 'WORKING_IN_PROGRESS';
                shiftEvaluation = 'Đang trong ca làm việc';
                detailedMessage = `Đã ghi nhận giờ vào: ${shortTime}. Chúc bạn một ngày làm việc hiệu quả!`;

                const encodedInMethod = encodeCheckModes(resolvedCheckInMode, null);

                const insertSql = `
                    INSERT INTO attendance_logs (
                        employee_id, record_date, status, ot_hours, check_in_time,
                        check_in_lat, check_in_lng, check_in_method, check_in_image,
                        is_suspicious, suspicious_reason, device_fingerprint,
                        check_in_device_id, check_in_device_name, check_in_device_warning, device_warning_note,
                        location_source, is_low_trust, late_minutes, early_leave_minutes, work_hours,
                        morning_worked_minutes, afternoon_worked_minutes, work_credit, duration_status,
                        location_name, field_note, work_location_type, shift_type, linked_request_ids
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?)
                    ON DUPLICATE KEY UPDATE
                        status = VALUES(status),
                        check_in_time = COALESCE(check_in_time, VALUES(check_in_time)),
                        check_in_lat = COALESCE(VALUES(check_in_lat), check_in_lat),
                        check_in_lng = COALESCE(VALUES(check_in_lng), check_in_lng),
                        check_in_method = VALUES(check_in_method),
                        check_in_image = COALESCE(VALUES(check_in_image), check_in_image),
                        is_suspicious = CASE WHEN VALUES(is_suspicious) = 1 THEN 1 ELSE is_suspicious END,
                        suspicious_reason = COALESCE(VALUES(suspicious_reason), suspicious_reason),
                        device_fingerprint = COALESCE(VALUES(device_fingerprint), device_fingerprint),
                        check_in_device_id = COALESCE(VALUES(check_in_device_id), check_in_device_id),
                        check_in_device_name = COALESCE(VALUES(check_in_device_name), check_in_device_name),
                        check_in_device_warning = COALESCE(VALUES(check_in_device_warning), check_in_device_warning),
                        device_warning_note = COALESCE(VALUES(device_warning_note), device_warning_note),
                        location_source = COALESCE(VALUES(location_source), location_source),
                        late_minutes = VALUES(late_minutes),
                        work_credit = VALUES(work_credit),
                        duration_status = VALUES(duration_status),
                        location_name = VALUES(location_name),
                        field_note = COALESCE(VALUES(field_note), field_note),
                        work_location_type = VALUES(work_location_type),
                        shift_type = VALUES(shift_type),
                        linked_request_ids = COALESCE(VALUES(linked_request_ids), linked_request_ids)
                `;
                await txQuery(insertSql, [
                    ma_nv,
                    targetRecordDate,
                    newStatus,
                    ot_hours,
                    timeStr,
                    numLat,
                    numLng,
                    encodedInMethod,
                    resolvedCheckInImageRef,
                    is_suspicious ? 1 : 0,
                    suspicious_reason || null,
                    deviceStr,
                    deviceStr,
                    devNameSaved,
                    devWarnType,
                    resolvedWarnNote,
                    location_source,
                    is_low_trust,
                    late_minutes,
                    work_credit,
                    duration_status,
                    locationName,
                    resolvedFieldNote,
                    resolvedWorkLocationType,
                    activeShiftCode,
                    targetLinkedReqIdsStr
                ]);
                if (resolvedCheckInImageRef) {
                    const mediaLifecycleService = require('./mediaLifecycleService');
                    await mediaLifecycleService.bindAssetToEntity({
                        mediaRef: resolvedCheckInImageRef,
                        entityType: 'attendance_log',
                        entityId: `${ma_nv}_${targetRecordDate}`,
                        employeeId: ma_nv,
                        txQuery
                    });
                }
            } else {
                // LẦN BẤM 2 TRỞ ĐI TRONG NGÀY -> CHECK-OUT (ĐỘNG CƠ MISA 8H: SÁNG 0,5 + CHIỀU 0,5)
                const logShiftCode = (existingLog.shift_type && SHIFT_DEFINITIONS[existingLog.shift_type]) ? existingLog.shift_type : activeShiftCode;
                const checkoutSchedule = resolveEmployeeWorkSchedule({
                    emp,
                    cs,
                    activeShiftCode: logShiftCode,
                    hasMorningHalfLeave: targetReqEffects.hasMorningPaidHalfLeave || targetReqEffects.hasApprovedUnpaidHalfMorning,
                    hasAfternoonHalfLeave: targetReqEffects.hasAfternoonPaidHalfLeave || targetReqEffects.hasApprovedUnpaidHalfAfternoon,
                    hasRequestedShift: Boolean(requestedShift)
                });
                const logMorningStart = logShiftCode === 'NIGHT_SHIFT'
                    ? (empCustomStart || SHIFT_DEFINITIONS.NIGHT_SHIFT.start)
                    : checkoutSchedule.morningStartStr;
                const logAfternoonEnd = logShiftCode === 'NIGHT_SHIFT'
                    ? (empCustomEnd || SHIFT_DEFINITIONS.NIGHT_SHIFT.end)
                    : checkoutSchedule.afternoonEndStr;

                const leOut = computeLateAndEarlyMinutes({
                    checkInTime: existingLog.check_in_time,
                    checkOutTime: timeStr,
                    morningStartStr: logMorningStart,
                    morningEndStr: checkoutSchedule.lunchStartStr,
                    afternoonStartStr: checkoutSchedule.lunchEndStr,
                    afternoonEndStr: logAfternoonEnd,
                    shiftCode: logShiftCode,
                    customStartStr: empCustomStart,
                    customEndStr: empCustomEnd,
                    graceMinutes,
                    approvedWaiverWindows: targetReqEffects.waiverWindows,
                    hasMorningPaidLeave: targetReqEffects.hasMorningPaidHalfLeave,
                    hasAfternoonPaidLeave: targetReqEffects.hasAfternoonPaidHalfLeave,
                    hasMorningLeave: targetReqEffects.hasApprovedUnpaidHalfMorning,
                    hasAfternoonLeave: targetReqEffects.hasApprovedUnpaidHalfAfternoon
                });
                late_minutes = leOut.late_minutes;

                const policyTypeOut = String(cs.late_policy_type || 'PER_MINUTE').toUpperCase();
                const maxLateHalfDayOut = Math.max(1, Number(cs.max_late_minutes_for_half_day ?? 60) || 60);
                let wasDeductedHalfDayCheckIn = false;
                if (policyTypeOut === 'DEDUCT_WORKDAY' && late_minutes > maxLateHalfDayOut) {
                    const freeLateCount = cs.free_late_occurrences !== undefined && cs.free_late_occurrences !== null
                        ? Math.max(0, Number(cs.free_late_occurrences))
                        : 3;
                    const freeExemptsHalfday = Boolean(
                        cs.free_late_exempts_halfday === true ||
                        cs.free_late_exempts_halfday === 1 ||
                        String(cs.free_late_exempts_halfday) === '1'
                    );
                    if (!freeExemptsHalfday) {
                        wasDeductedHalfDayCheckIn = true;
                    } else {
                        const priorLateRows = await txQuery(
                            'SELECT COUNT(*) as cnt FROM attendance_logs WHERE employee_id = ? AND MONTH(record_date) = ? AND YEAR(record_date) = ? AND record_date != ? AND late_minutes > 0',
                            [ma_nv, targetMonth, targetYear, targetRecordDate]
                        );
                        if (Number(priorLateRows?.[0]?.cnt || 0) >= freeLateCount) {
                            wasDeductedHalfDayCheckIn = true;
                        }
                    }
                }

                const approvedOtRows = await txQuery(
                    "SELECT expected_hours FROM ot_registrations WHERE employee_id = ? AND work_date = ? AND status = 'approved' LIMIT 1",
                    [ma_nv, targetRecordDate]
                );
                const regOtHours = (approvedOtRows && approvedOtRows[0]) ? (Number(approvedOtRows[0].expected_hours) || 0) : 0;
                const hasApprovedOt = Boolean((approvedOtRows && approvedOtRows.length > 0) || targetReqEffects.otHours > 0);
                const approvedOtHours = Math.max(regOtHours, targetReqEffects.otHours || 0);

                const misaEval = evaluateMisaDailyAttendance({
                    checkInTime: existingLog.check_in_time,
                    checkOutTime: timeStr,
                    workStartStr: logShiftCode === 'NIGHT_SHIFT'
                        ? logMorningStart
                        : (empCustomStart || checkoutSchedule.morningStartStr),
                    lunchStartStr: checkoutSchedule.lunchStartStr,
                    lunchEndStr: checkoutSchedule.lunchEndStr,
                    workEndStr: logShiftCode === 'NIGHT_SHIFT'
                        ? logAfternoonEnd
                        : (empCustomEnd || checkoutSchedule.afternoonEndStr),
                    shiftCode: logShiftCode,
                    hasMorningPaidHalfLeave: targetReqEffects.hasMorningPaidHalfLeave,
                    hasAfternoonPaidHalfLeave: targetReqEffects.hasAfternoonPaidHalfLeave,
                    wasDeductedHalfDayLate: wasDeductedHalfDayCheckIn,
                    hasApprovedOt,
                    approvedOtHours,
                    existingOtHours: Number(existingLog.ot_hours) || 0,
                    earlyLeaveMinutesOverride: leOut.early_leave_minutes,
                    approvedWaiverWindows: targetReqEffects.waiverWindows
                });

                morning_worked_minutes = misaEval.morning_worked_minutes;
                afternoon_worked_minutes = misaEval.afternoon_worked_minutes;
                work_credit = misaEval.work_credit;
                work_hours = misaEval.work_hours;
                early_leave_minutes = misaEval.early_leave_minutes;
                ot_hours = misaEval.ot_hours;
                newStatus = misaEval.status;
                duration_status = misaEval.duration_status;
                session_summary = misaEval.session_summary;
                shiftEvaluation = misaEval.shift_evaluation;
                detailedMessage = `Đã ghi nhận giờ ra: ${shortTime} (${misaEval.session_summary})`;

                const prevModes = parseAttendanceModes(existingLog);
                resolvedCheckInMode = prevModes.check_in_mode || (existingLog.work_location_type === 'FIELD_WORK' ? 'FIELD_WORK' : 'OFFICE');
                resolvedCheckOutMode = isFieldWork ? 'FIELD_WORK' : 'OFFICE';
                const encodedOutMethod = encodeCheckModes(resolvedCheckInMode, resolvedCheckOutMode);
                resolvedWorkLocationType = (resolvedCheckInMode === 'FIELD_WORK' || resolvedCheckOutMode === 'FIELD_WORK')
                    ? 'FIELD_WORK'
                    : finalLocationType;
                resolvedFieldNote = cleanFieldNote
                    ? (existingLog.field_note && existingLog.field_note !== cleanFieldNote
                        ? `${existingLog.field_note} • ${cleanFieldNote}`
                        : cleanFieldNote)
                    : (existingLog.field_note || null);

                const updateOutSql = `
                    UPDATE attendance_logs
                    SET check_out_time = ?,
                        status = ?,
                        ot_hours = ?,
                        late_minutes = ?,
                        early_leave_minutes = ?,
                        work_hours = ?,
                        morning_worked_minutes = ?,
                        afternoon_worked_minutes = ?,
                        work_credit = ?,
                        duration_status = ?,
                        check_in_method = ?,
                        linked_request_ids = COALESCE(?, linked_request_ids),
                        location_name = COALESCE(?, location_name),
                        field_note = COALESCE(?, field_note),
                        work_location_type = ?,
                        check_in_image = COALESCE(?, check_in_image),
                        is_suspicious = CASE WHEN ? = 1 THEN 1 ELSE is_suspicious END,
                        suspicious_reason = COALESCE(?, suspicious_reason),
                        device_fingerprint = COALESCE(?, device_fingerprint),
                        check_out_device_id = COALESCE(?, check_out_device_id),
                        check_out_device_name = COALESCE(?, check_out_device_name),
                        check_out_device_warning = COALESCE(?, check_out_device_warning),
                        device_warning_note = COALESCE(?, device_warning_note)
                    WHERE employee_id = ? AND record_date = ?
                `;
                await txQuery(updateOutSql, [
                    timeStr,
                    newStatus,
                    ot_hours,
                    late_minutes,
                    early_leave_minutes,
                    work_hours,
                    morning_worked_minutes,
                    afternoon_worked_minutes,
                    work_credit,
                    duration_status,
                    encodedOutMethod,
                    targetLinkedReqIdsStr,
                    locationName,
                    resolvedFieldNote,
                    resolvedWorkLocationType,
                    resolvedCheckInImageRef,
                    is_suspicious ? 1 : 0,
                    suspicious_reason || null,
                    deviceStr,
                    deviceStr,
                    devNameSaved,
                    devWarnType,
                    resolvedWarnNote,
                    ma_nv,
                    targetRecordDate
                ]);
                if (resolvedCheckInImageRef) {
                    const mediaLifecycleService = require('./mediaLifecycleService');
                    await mediaLifecycleService.bindAssetToEntity({
                        mediaRef: resolvedCheckInImageRef,
                        entityType: 'attendance_log',
                        entityId: `${ma_nv}_${targetRecordDate}`,
                        employeeId: ma_nv,
                        txQuery
                    });
                }
            }

            // Ghi nhận atomic QR nonce & client nonce sau khi xử lý chấm công thành công (tránh tiêu thụ nonce nếu bị từ chối ở bước trên)
            if (qrNonceHash) {
                try {
                    await txQuery(
                        `INSERT INTO idempotency_keys (key_hash, actor_id, endpoint, response_status, response_body)
                         VALUES (?, ?, 'QR_NONCE_REPLAY_GUARD', 200, NULL)`,
                        [qrNonceHash, ma_nv.slice(0, 50)]
                    );
                } catch (nonceErr) {
                    if (nonceErr && (nonceErr.code === 'ER_DUP_ENTRY' || nonceErr.errno === 1062)) {
                        const err = new Error('Mã QR chấm công này đã được sử dụng trước đó (chống replay attack). Vui lòng quét mã QR mới!');
                        err.statusCode = 403;
                        err.code = 'QR_TOKEN_REPLAYED';
                        throw err;
                    }
                    throw nonceErr;
                }
            }
            if (clientNonceHash) {
                try {
                    await txQuery(
                        `INSERT INTO idempotency_keys (key_hash, actor_id, endpoint, response_status, response_body)
                         VALUES (?, ?, 'CLIENT_NONCE_GUARD', 200, NULL)`,
                        [clientNonceHash, ma_nv.slice(0, 50)]
                    );
                } catch (cErr) {
                    if (cErr && (cErr.code === 'ER_DUP_ENTRY' || cErr.errno === 1062)) {
                        const err = new Error('Yêu cầu chấm công bị trùng nonce. Vui lòng thử lại!');
                        err.statusCode = 409;
                        err.code = 'NONCE_REPLAYED';
                        throw err;
                    }
                    throw cErr;
                }
            }

            return {
                isCheckOut,
                checkType,
                targetRecordDate,
                existingLog,
                late_minutes,
                early_leave_minutes,
                work_hours,
                ot_hours,
                morning_worked_minutes,
                afternoon_worked_minutes,
                work_credit,
                duration_status,
                session_summary,
                newStatus,
                shiftEvaluation,
                detailedMessage,
                resolvedCheckInMode,
                resolvedCheckOutMode,
                resolvedWorkLocationType,
                resolvedFieldNote,
                deviceId: devActivity?.parsed?.deviceId || deviceStr || null,
                deviceName: devNameSaved,
                deviceWarning: devWarnObj
            };
        });
        } catch (txErr) {
            if (cloudinaryService && uploadedAsset) {
                await cloudinaryService.rollbackUploadedAssets([uploadedAsset]).catch((err) => {
                    logWarning('ATT_MEDIA_ROLLBACK', 'Failed to rollback uploaded attendance image after TX failure', err, { ma_nv });
                });
            }
            throw txErr;
        }

        const {
            isCheckOut,
            checkType,
            targetRecordDate,
            existingLog,
            late_minutes,
            early_leave_minutes,
            work_hours,
            ot_hours,
            morning_worked_minutes,
            afternoon_worked_minutes,
            work_credit,
            duration_status,
            session_summary,
            newStatus,
            shiftEvaluation,
            detailedMessage,
            resolvedCheckInMode,
            resolvedCheckOutMode,
            resolvedWorkLocationType,
            resolvedFieldNote,
            deviceId: recordedDeviceId,
            deviceName: recordedDeviceName,
            deviceWarning: recordedDeviceWarning
        } = txOutcome;

        const isProbationWorker = Boolean(
            emp.ngay_chinh_thuc && new Date(targetRecordDate) < new Date(emp.ngay_chinh_thuc)
        );
        const probationRatio = isProbationWorker
            ? ((Number(cs.probation_salary_percent) || 85) / 100)
            : 1;
        const [checkOutY, checkOutM] = String(targetRecordDate || '').split('-').map(Number);
        const { getMonthlyStandardWorkdays } = require('../utils/timeHelper');
        const daily_wage = isCheckOut
            ? calculateDailyEarnedAmount({
                  luong_cb: emp.luong_cb,
                  cong_chuan: getMonthlyStandardWorkdays(checkOutM, checkOutY),
                  probationRatio,
                  workCredit: work_credit
              })
            : null;

        await logAuditEvent({
            actor_id: ma_nv,
            actor_role: current_user.role,
            action: isCheckOut ? 'CHECK_OUT_1TOUCH' : 'CHECK_IN_1TOUCH',
            resource: 'attendance',
            details: {
                check_type: checkType,
                location_name: locationName,
                work_location_type: finalLocationType,
                field_note: cleanFieldNote || null,
                date: targetRecordDate,
                time: timeStr,
                late_minutes,
                early_leave_minutes,
                work_hours,
                work_credit,
                duration_status,
                ot_hours,
                shift_evaluation: shiftEvaluation,
                shift_type: activeShiftCode,
                shift_label: activeShiftDef.label,
                distanceMeters,
                is_suspicious,
                suspicious_reason,
                device_fingerprint: deviceStr,
                location_source
            },
            ip_address
        });

        return {
            success: true,
            message: detailedMessage,
            server_time: timeStr,
            device_warning: recordedDeviceWarning || null,
            data: {
                employee_id: ma_nv,
                record_date: targetRecordDate,
                work_date: targetRecordDate,
                check_type: checkType,
                location_name: locationName,
                work_location_type: resolvedWorkLocationType,
                work_mode: resolvedWorkLocationType,
                check_in_mode: resolvedCheckInMode,
                check_out_mode: resolvedCheckOutMode,
                is_field_work: resolvedWorkLocationType === 'FIELD_WORK',
                field_note: resolvedFieldNote,
                check_in_time: isCheckOut ? existingLog.check_in_time : timeStr,
                check_out_time: isCheckOut ? timeStr : null,
                server_time: timeStr,
                late_minutes,
                early_leave_minutes,
                work_hours,
                morning_worked_minutes,
                afternoon_worked_minutes,
                work_credit,
                duration_status,
                session_summary,
                daily_wage,
                ot_hours,
                status: newStatus,
                shift_evaluation: shiftEvaluation,
                shift_type: activeShiftCode,
                shift_label: activeShiftDef.label,
                distanceMeters,
                is_suspicious,
                suspicious_reason,
                location_source,
                is_low_trust,
                device_id: recordedDeviceId || null,
                device_name: recordedDeviceName || null,
                device_warning: recordedDeviceWarning || null
            }
        };
    }

    async getSuspiciousLogs(limit = 100) {
        const sql = `
            SELECT a.id, a.employee_id, e.ho_ten, e.chuc_danh, 
                   DATE_FORMAT(a.record_date, '%d/%m/%Y') as record_date, 
                   a.check_in_time, a.check_out_time, a.check_in_lat, a.check_in_lng, 
                   a.check_in_method, a.is_suspicious, a.suspicious_reason, a.device_fingerprint,
                   a.location_source, a.is_low_trust
            FROM attendance_logs a
            LEFT JOIN employees e ON a.employee_id = e.ma_nv
            WHERE a.is_suspicious = 1
            ORDER BY a.record_date DESC, a.check_in_time DESC
            LIMIT ?
        `;
        const rows = await query(sql, [parseInt(limit, 10) || 100]);
        return rows || [];
    }

    async getAttendanceImageById(logId) {
        if (!logId) return null;
        const rows = await query('SELECT check_in_image FROM attendance_logs WHERE id = ? LIMIT 1', [logId]);
        return rows && rows.length > 0 ? rows[0].check_in_image : null;
    }

    async getAttendanceStats(dateStr = null) {
        const { getVietnamDateString } = require('../utils/timeHelper');
        const targetDate = dateStr || getVietnamDateString(new Date());
        const [totalEmpRow] = await query('SELECT COUNT(*) as total FROM employees WHERE status != "inactive" AND (role IS NULL OR role != "admin")');
        const totalEmployees = totalEmpRow ? Number(totalEmpRow.total) : 0;

        const logs = await query(
            "SELECT a.status, a.check_in_time, a.late_minutes, a.work_location_type, COALESCE(a.shift_type, 'FULL_DAY') as shift_type FROM attendance_logs a LEFT JOIN employees e ON a.employee_id = e.ma_nv WHERE a.record_date = ? AND (e.role IS NULL OR e.role != 'admin')",
            [targetDate]
        );

        let present = 0;
        let late = 0;
        let leave = 0;
        let fieldWork = 0;

        (logs || []).forEach(l => {
            const stUpper = String(l.status || '').trim().toUpperCase();
            if (stUpper === 'P') {
                leave++;
            } else if (!['0', 'KP', 'KL', 'V', 'ABSENT'].includes(stUpper)) {
                present++;
                if ((Number(l.late_minutes) || 0) > 0 || (l.shift_type === 'FULL_DAY' && l.late_minutes == null && l.check_in_time && l.check_in_time > '08:15:00')) {
                    late++;
                }
                if (l.work_location_type === 'FIELD_WORK') {
                    fieldWork++;
                }
            }
        });

        const attendanceRate = totalEmployees > 0 ? Number(((present / totalEmployees) * 100).toFixed(1)) : 0;

        return {
            date: targetDate,
            totalEmployees,
            present,
            late,
            fieldWork,
            leave,
            absent: Math.max(0, totalEmployees - present - leave),
            attendanceRate
        };
    }

    /**
     * V65 Next-Day Unpaid-Leave Settlement ("Sang ngày mới mới chốt ngày cũ" theo GMT+7):
     * - Với ngày hôm nay (targetDateStr >= todayVN): KHÔNG BAO GIỜ tự động đánh dấu Nghỉ không lương.
     * - Chỉ khi bước sang ngày mới (targetDateStr < todayVN):
     *   Nếu ngày cũ đó là ngày làm việc bình thường (không phải Chủ nhật, không phải Ngày lễ,
     *   không có đơn nghỉ có lương đã duyệt, không có dữ liệu chấm công hợp lệ và chưa bị Admin chỉnh công tay)
     *   -> Tự động tính / chốt là Nghỉ không lương ('KL', 0 công).
     */
    async settlePastUnpaidLeaveDays({
        targetDateStr = null,
        todayOverride = null,
        ma_nv = null,
        persist = false,
        forceManualSettle = false
    } = {}) {
        const todayVN = todayOverride || getVietnamDateString(new Date());

        let targetIso = targetDateStr ? String(targetDateStr).trim().slice(0, 10) : null;
        if (!targetIso) {
            const todayEpoch = new Date(`${todayVN}T00:00:00+07:00`).getTime();
            targetIso = getVietnamDateString(new Date(todayEpoch - 24 * 3600 * 1000));
        }

        // Guardrail tuyệt đối: Không bao giờ chốt Nghỉ không lương cho ngày hiện tại hoặc tương lai
        if (targetIso >= todayVN) {
            return {
                settled_count: 0,
                auto_accountant_count: 0,
                settled_records: [],
                skipped_reason: 'CURRENT_OR_FUTURE_DAY_NOT_ENDED',
                today_vn: todayVN,
                target_date: targetIso
            };
        }

        const settleForgotCheckinsForDate = async () => {
            if (!persist) return [];
            const res = await this.ensurePastUnclosedCheckinsSettled(null, null, {
                todayOverride: todayVN,
                employeeId: ma_nv || null
            }).catch(() => ({ settled_count: 0 }));
            return res;
        };

        if (isSundayIsoDate(targetIso)) {
            await settleForgotCheckinsForDate();
            return {
                settled_count: 0,
                auto_accountant_count: 0,
                settled_records: [],
                skipped_reason: 'SUNDAY_NON_WORKING_DAY',
                today_vn: todayVN,
                target_date: targetIso
            };
        }

        const holidays = await query(
            "SELECT id, holiday_name, DATE_FORMAT(start_date, '%Y-%m-%d') as start_date, DATE_FORMAT(end_date, '%Y-%m-%d') as end_date FROM public_holidays WHERE start_date <= ? AND end_date >= ? LIMIT 1",
            [targetIso, targetIso]
        ).catch(() => []);
        if (holidays && holidays.length > 0) {
            await settleForgotCheckinsForDate();
            return {
                settled_count: 0,
                auto_accountant_count: 0,
                settled_records: [],
                skipped_reason: 'PUBLIC_HOLIDAY',
                holiday_name: holidays[0].holiday_name,
                today_vn: todayVN,
                target_date: targetIso
            };
        }

        let perms;
        if (forceManualSettle) {
            perms = { accountant_manual_checkin: true };
        } else {
            try {
                perms = await getAccountantPermissions();
            } catch {
                return {
                    settled_count: 0,
                    auto_accountant_count: 0,
                    settled_records: [],
                    skipped_reason: 'PERMISSIONS_UNAVAILABLE',
                    today_vn: todayVN,
                    target_date: targetIso
                };
            }
        }
        const accountantManualEnabled = Boolean(perms?.accountant_manual_checkin);

        const empParams = [];
        let empSql = "SELECT ma_nv, ho_ten, role, status, is_locked, COALESCE(shift_type, 'FULL_DAY') as shift_type, custom_start_time, custom_end_time FROM employees WHERE status != 'inactive' AND (is_locked = 0 OR is_locked IS NULL) AND (role IS NULL OR role != 'admin')";
        if (ma_nv) {
            empSql += ' AND ma_nv = ?';
            empParams.push(ma_nv);
        }
        const [activeEmps, existingLogs, approvedLeaves, cs] = await Promise.all([
            query(empSql, empParams),
            query(
                `SELECT employee_id, status, check_in_time, check_out_time, late_minutes,
                        work_credit, duration_status, COALESCE(shift_type, 'FULL_DAY') as shift_type, proxy_by
                 FROM attendance_logs
                 WHERE record_date = ?${ma_nv ? ' AND employee_id = ?' : ''}`,
                ma_nv ? [targetIso, ma_nv] : [targetIso]
            ),
            query(
                `SELECT id, employee_id, request_type, reason, status,
                        correction_mode, check_in_time, check_out_time,
                        shift_scope, estimated_units, estimated_hours, approved_by,
                        DATE_FORMAT(request_date, '%Y-%m-%d') as request_date_iso,
                        DATE_FORMAT(start_datetime, '%Y-%m-%d %H:%i:%s') as start_datetime_str,
                        DATE_FORMAT(end_datetime, '%Y-%m-%d %H:%i:%s') as end_datetime_str
                 FROM requests
                 WHERE status = 'approved'
                   AND (
                       (start_datetime IS NOT NULL AND end_datetime IS NOT NULL AND start_datetime <= ? AND end_datetime >= ?)
                       OR request_date = ?
                   )${ma_nv ? ' AND employee_id = ?' : ''}`,
                ma_nv ? [`${targetIso} 23:59:59`, `${targetIso} 00:00:00`, targetIso, ma_nv] : [`${targetIso} 23:59:59`, `${targetIso} 00:00:00`, targetIso]
            ).catch(() => []),
            fetchCompanyShiftSettings(query)
        ]);

        const workStartStr = normalizeTimeHHMM(cs.work_start, '08:00');
        const lunchStartStr = normalizeTimeHHMM(cs.lunch_start, '12:00');
        const lunchEndStr = normalizeTimeHHMM(cs.lunch_end, '13:30');
        const workEndStr = normalizeTimeHHMM(cs.work_end, '17:30');
        const graceMinutes = (cs.grace_period_minutes !== undefined && cs.grace_period_minutes !== null)
            ? Math.max(0, Number(cs.grace_period_minutes) || 0)
            : 15;

        const logByEmp = new Map();
        for (const l of existingLogs || []) {
            logByEmp.set(l.employee_id, l);
        }
        const reqsByEmp = new Map();
        for (const r of approvedLeaves || []) {
            if (!reqsByEmp.has(r.employee_id)) reqsByEmp.set(r.employee_id, []);
            reqsByEmp.get(r.employee_id).push(r);
        }

        const settledRecords = [];
        let autoAccountantCount = 0;
        for (const emp of activeEmps || []) {
            const log = logByEmp.get(emp.ma_nv);
            const empEffectsMap = buildApprovedRequestEffectsByDate({
                requests: reqsByEmp.get(emp.ma_nv) || [],
                rangeStartIso: targetIso,
                rangeEndIso: targetIso,
                workStartStr,
                lunchStartStr,
                lunchEndStr,
                workEndStr
            });
            const eff = empEffectsMap.get(targetIso) || createEmptyDateRequestEffect();

            if (log) {
                const durStatus = String(log.duration_status || '').trim().toUpperCase();
                const rawSt = String(log.status || '').trim().toUpperCase();
                const isProtectedRecord =
                    durStatus.startsWith('ADMIN_ADJUSTED') ||
                    durStatus.startsWith('MANUAL') ||
                    durStatus.startsWith('APPROVED') ||
                    durStatus === 'AUTO_ACCOUNTANT' ||
                    Boolean(log.proxy_by && String(log.proxy_by).trim());
                // Tôn trọng 100% kết quả Admin đã chỉnh công tay & Kế toán tự động (AUTO_ACCOUNTANT)
                if (isProtectedRecord) continue;

                // V71 CRITICAL FIX: Chốt các bản ghi đã check-in nhưng quên check-out (0.5 sáng / 0 chiều)
                const hasOpenCheckIn = Boolean(
                    log.check_in_time &&
                    (!log.check_out_time || String(log.check_out_time).trim() === '') &&
                    !['P', 'L', 'KP', 'KL', 'V', 'OT', '1/OT'].includes(rawSt)
                );
                if (hasOpenCheckIn) {
                    const settled = settleForgotCheckOut({
                        checkInTime: log.check_in_time,
                        workStartStr,
                        lunchStartStr,
                        lunchEndStr,
                        workEndStr,
                        shiftCode: log.shift_type || emp.shift_type || 'FULL_DAY',
                        customStartStr: emp.custom_start_time ? normalizeTimeHHMM(emp.custom_start_time, null) : null,
                        customEndStr: emp.custom_end_time ? normalizeTimeHHMM(emp.custom_end_time, null) : null,
                        graceMinutes,
                        approvedWaiverWindows: eff.waiverWindows,
                        existingLateMinutes: log.late_minutes,
                        hasMorningPaidLeave: eff.hasMorningPaidHalfLeave,
                        hasAfternoonPaidLeave: eff.hasAfternoonPaidHalfLeave,
                        hasMorningUnpaidLeave: eff.hasApprovedUnpaidHalfMorning,
                        hasAfternoonUnpaidLeave: eff.hasApprovedUnpaidHalfAfternoon
                    });
                    const linkedIdsStr = eff.linkedRequests.length > 0
                        ? eff.linkedRequests.map((x) => x.id).filter(Boolean).join(',').slice(0, 255)
                        : '';
                    settledRecords.push({
                        employee_id: emp.ma_nv,
                        record_date: targetIso,
                        status: settled.status,
                        work_credit: settled.work_credit,
                        duration_status: settled.duration_status,
                        morning_worked_minutes: settled.morning_worked_minutes,
                        afternoon_worked_minutes: settled.afternoon_worked_minutes,
                        late_minutes: settled.late_minutes,
                        early_leave_minutes: 0,
                        attendance_note: settled.session_summary
                    });
                    if (persist) {
                        await query(
                            `UPDATE attendance_logs
                             SET status = ?,
                                 work_credit = ?,
                                 duration_status = ?,
                                 morning_worked_minutes = ?,
                                 afternoon_worked_minutes = ?,
                                 work_hours = ?,
                                 late_minutes = ?,
                                 early_leave_minutes = 0,
                                 linked_request_ids = COALESCE(NULLIF(?, ''), linked_request_ids)
                             WHERE employee_id = ? AND record_date = ?
                               AND (check_out_time IS NULL OR TRIM(check_out_time) = '')
                               AND (duration_status IS NULL OR duration_status NOT LIKE 'ADMIN_ADJUSTED%')`,
                            [
                                settled.status,
                                settled.work_credit,
                                settled.duration_status,
                                settled.morning_worked_minutes,
                                settled.afternoon_worked_minutes,
                                settled.work_hours,
                                settled.late_minutes,
                                linkedIdsStr,
                                emp.ma_nv,
                                targetIso
                            ]
                        ).catch((err) => {
                            logWarning('ATT_AUTO_SETTLE_UPDATE', 'Failed to settle existing unclosed check-in log', err, { ma_nv: emp.ma_nv, date: targetIso });
                        });
                    }
                    continue;
                }

                // Nếu đã có dữ liệu chấm công hợp lệ
                if (log.check_in_time || ['1', '0.5', '1/OT', 'OT', 'P', 'L'].includes(rawSt)) continue;
            }

            if (eff.hasFullPaidLeave || eff.hasMorningPaidHalfLeave || eff.hasAfternoonPaidHalfLeave || eff.hasBusinessTrip) {
                continue;
            }

            // V66: Khi Kế toán đang ở chế độ tự động tính công (công tắc TẮT), ngày công T2-T7 tạo 1.0 công thực thay vì chốt KL
            if (emp.role === 'accountant' && !accountantManualEnabled) {
                if (persist && !log) {
                    const syncRes = await this.syncAccountantAutoAttendance({
                        ma_nv: emp.ma_nv,
                        startDateStr: targetIso,
                        endDateStr: targetIso,
                        todayOverride: todayVN,
                        forceRun: true
                    }).catch(() => null);
                    autoAccountantCount += Number(syncRes?.inserted_count) || 0;
                }
                continue;
            }

            const settledItem = {
                employee_id: emp.ma_nv,
                record_date: targetIso,
                status: 'KL',
                work_credit: 0,
                duration_status: 'AUTO_SETTLED_NEXT_DAY',
                attendance_note: 'Nghỉ không lương (0 công)'
            };
            settledRecords.push(settledItem);

            if (persist) {
                await query(
                    `INSERT INTO attendance_logs (
                        employee_id, record_date, status, ot_hours, work_credit, duration_status
                     ) VALUES (?, ?, 'KL', 0, 0.00, 'AUTO_SETTLED_NEXT_DAY')
                     ON DUPLICATE KEY UPDATE
                        status = CASE
                            WHEN duration_status LIKE 'ADMIN_ADJUSTED%' OR check_in_time IS NOT NULL THEN status
                            ELSE 'KL'
                        END,
                        work_credit = CASE
                            WHEN duration_status LIKE 'ADMIN_ADJUSTED%' OR check_in_time IS NOT NULL THEN work_credit
                            ELSE 0.00
                        END,
                        duration_status = CASE
                            WHEN duration_status LIKE 'ADMIN_ADJUSTED%' OR check_in_time IS NOT NULL THEN duration_status
                            ELSE 'AUTO_SETTLED_NEXT_DAY'
                        END`,
                    [emp.ma_nv, targetIso]
                ).catch((err) => {
                    logWarning('ATT_AUTO_SETTLE_INSERT', 'Failed to auto-settle absent attendance log', err, { ma_nv: emp.ma_nv, date: targetIso });
                });
            }
        }

        return {
            settled_count: settledRecords.length,
            auto_accountant_count: autoAccountantCount,
            settled_records: settledRecords,
            skipped_reason: null,
            today_vn: todayVN,
            target_date: targetIso
        };
    }

    /**
     * V67: Chỉ tự động tạo và lưu 1 công thực (Thứ 2 – Thứ 7, trừ Chủ nhật & Ngày lễ)
     * cho các ngày ĐÃ KẾT THÚC (date < todayVN, tức từ 00:00 GMT+7 ngày hôm sau) khi `accountant_manual_checkin` TẮT.
     * Guardrail tuyệt đối: KHÔNG BAO GIỜ tự tạo bản ghi cho hôm nay (todayVN) hay tương lai (date >= todayVN),
     * và KHÔNG ghi đè bản ghi đã tồn tại (chấm công tay, Admin chỉnh công, đơn phép, KL đã chốt).
     */
    async syncAccountantAutoAttendance({
        ma_nv = null,
        startDateStr = null,
        endDateStr = null,
        todayOverride = null,
        excludeDates = [],
        forceRun = false
    } = {}) {
        const todayVN = todayOverride || getVietnamDateString(new Date());
        if (!forceRun) {
            let perms;
            try {
                perms = await getAccountantPermissions();
            } catch {
                return { inserted_count: 0, skipped_reason: 'PERMISSIONS_UNAVAILABLE', today_vn: todayVN };
            }
            if (perms?.accountant_manual_checkin) {
                return { inserted_count: 0, skipped_reason: 'MANUAL_CHECKIN_ENABLED', today_vn: todayVN };
            }
        }

        const todayEpoch = new Date(`${todayVN}T00:00:00+07:00`).getTime();
        const yesterdayVN = getVietnamDateString(new Date(todayEpoch - 24 * 3600 * 1000));
        const startIso = startDateStr ? String(startDateStr).slice(0, 10) : yesterdayVN;
        let endIso = endDateStr ? String(endDateStr).slice(0, 10) : yesterdayVN;
        if (endIso >= todayVN) endIso = yesterdayVN;
        if (startIso > endIso) {
            return { inserted_count: 0, skipped_reason: 'NO_ENDED_WORKING_DAY', today_vn: todayVN };
        }

        const empParams = [];
        let empSql = "SELECT ma_nv FROM employees WHERE role = 'accountant' AND status != 'inactive' AND (is_locked = 0 OR is_locked IS NULL)";
        if (ma_nv) {
            empSql += ' AND ma_nv = ?';
            empParams.push(ma_nv);
        }
        const accountants = await query(empSql, empParams).catch(() => []);
        if (!accountants || accountants.length === 0) {
            return { inserted_count: 0, skipped_reason: 'NO_ACTIVE_ACCOUNTANT', today_vn: todayVN };
        }

        const excludedSet = new Set((excludeDates || []).map((d) => String(d).slice(0, 10)));
        const holidays = await query(
            "SELECT id, holiday_name, DATE_FORMAT(start_date, '%Y-%m-%d') as start_date, DATE_FORMAT(end_date, '%Y-%m-%d') as end_date FROM public_holidays WHERE start_date <= ? AND end_date >= ?",
            [endIso, startIso]
        ).catch(() => []);

        const workingDates = [];
        let cursorMs = new Date(`${startIso}T00:00:00+07:00`).getTime();
        const endMs = new Date(`${endIso}T00:00:00+07:00`).getTime();
        while (cursorMs <= endMs) {
            const iso = getVietnamDateString(new Date(cursorMs));
            if (!excludedSet.has(iso) && !isSundayIsoDate(iso)) {
                const hol = findHolidayForDate(holidays || [], iso);
                if (!hol) {
                    workingDates.push(iso);
                }
            }
            cursorMs += 24 * 3600 * 1000;
        }

        if (workingDates.length === 0) {
            return { inserted_count: 0, skipped_reason: 'NO_WORKING_DATES', today_vn: todayVN };
        }

        const empIds = accountants.map((a) => a.ma_nv);
        const placeholders = empIds.map(() => '?').join(',');
        const [existingRows, approvedReqRows] = await Promise.all([
            query(
                `SELECT employee_id, DATE_FORMAT(record_date, '%Y-%m-%d') as record_date
                 FROM attendance_logs
                 WHERE employee_id IN (${placeholders}) AND record_date >= ? AND record_date <= ?`,
                [...empIds, startIso, endIso]
            ).catch(() => []),
            query(
                `SELECT employee_id, DATE_FORMAT(request_date, '%Y-%m-%d') as request_date
                 FROM requests
                 WHERE employee_id IN (${placeholders}) AND status = 'approved' AND request_date >= ? AND request_date <= ?`,
                [...empIds, startIso, endIso]
            ).catch(() => [])
        ]);

        const existingKey = new Set((existingRows || []).map((r) => `${r.employee_id}::${r.record_date}`));
        const reqKey = new Set((approvedReqRows || []).map((r) => `${r.employee_id}::${r.request_date}`));

        let insertedCount = 0;
        for (const emp of accountants) {
            for (const iso of workingDates) {
                const key = `${emp.ma_nv}::${iso}`;
                if (existingKey.has(key) || reqKey.has(key)) continue;
                const result = await query(
                    `INSERT IGNORE INTO attendance_logs (
                        employee_id, record_date, status, ot_hours,
                        late_minutes, early_leave_minutes, work_hours,
                        work_credit, duration_status, location_name
                     ) VALUES (?, ?, '1', 0, 0, 0, 8.00, 1.00, 'AUTO_ACCOUNTANT', 'Tự động tính công Kế toán')`,
                    [emp.ma_nv, iso]
                ).catch(() => ({ affectedRows: 0 }));
                if (Number(result?.affectedRows) > 0) {
                    insertedCount += 1;
                }
            }
        }

        return {
            inserted_count: insertedCount,
            accountant_count: accountants.length,
            date_range: { start: startIso, end: endIso },
            today_vn: todayVN
        };
    }

    /**
     * V67: Đồng bộ bù toàn bộ ngày làm việc ĐÃ KẾT THÚC (T2-T7, strictly < todayVN) trong tháng
     * nếu chế độ Kế toán tự động tính công ĐANG TẮT. Không bao giờ chấm trước cho todayVN.
     */
    async ensureAccountantAutoAttendanceForPeriod(month, year, { ma_nv = null, todayOverride = null } = {}) {
        const m = parseInt(month, 10);
        const y = parseInt(year, 10);
        if (!Number.isFinite(m) || !Number.isFinite(y) || m < 1 || m > 12) {
            return { inserted_count: 0, skipped_reason: 'INVALID_PERIOD' };
        }
        const todayVN = todayOverride || getVietnamDateString(new Date());
        const todayEpoch = new Date(`${todayVN}T00:00:00+07:00`).getTime();
        const yesterdayVN = getVietnamDateString(new Date(todayEpoch - 24 * 3600 * 1000));
        const padM = String(m).padStart(2, '0');
        const startIso = `${y}-${padM}-01`;
        if (startIso > yesterdayVN) {
            return { inserted_count: 0, skipped_reason: 'NO_ENDED_WORKING_DAY_IN_PERIOD', today_vn: todayVN };
        }
        const daysInMonth = getDaysInMonth(m, y);
        const monthEndIso = `${y}-${padM}-${String(daysInMonth).padStart(2, '0')}`;
        const endIso = monthEndIso < yesterdayVN ? monthEndIso : yesterdayVN;

        return this.syncAccountantAutoAttendance({
            ma_nv,
            startDateStr: startIso,
            endDateStr: endIso,
            todayOverride: todayVN
        });
    }

    /**
     * V67: Hook chuyển đổi tức thì khi Admin bật/tắt `accountant_manual_checkin`:
     * - OFF -> ON: Bảo toàn mọi ngày T2-T7 đã qua (< todayVN) trong tháng hiện tại bằng AUTO_ACCOUNTANT nếu chưa có log,
     *   và dọn dòng AUTO_ACCOUNTANT chưa chấm công của riêng hôm nay (todayVN, nếu còn sót từ phiên bản cũ) để Kế toán chấm hôm nay.
     * - ON -> OFF: Chốt các ngày làm việc còn trống trước hôm nay (< todayVN) về KL để không ghi đè quá khứ lúc đang bật thủ công,
     *   giữ nguyên toàn bộ lịch sử cũ và KHÔNG tạo trước bản ghi cho hôm nay (todayVN sẽ chốt lúc 00:00 ngày mai).
     */
    async handleAccountantManualCheckinTransition({ enabled, todayOverride = null } = {}) {
        const todayVN = todayOverride || getVietnamDateString(new Date());
        const [todayY, todayM] = todayVN.split('-').map(Number);
        const padM = String(todayM).padStart(2, '0');
        const monthStartIso = `${todayY}-${padM}-01`;
        const todayEpoch = new Date(`${todayVN}T00:00:00+07:00`).getTime();
        const yesterdayIso = getVietnamDateString(new Date(todayEpoch - 24 * 3600 * 1000));

        if (enabled) {
            if (yesterdayIso >= monthStartIso) {
                await this.syncAccountantAutoAttendance({
                    startDateStr: monthStartIso,
                    endDateStr: yesterdayIso,
                    todayOverride: todayVN,
                    forceRun: true
                }).catch(() => null);
            }
            const cleared = await query(
                `DELETE al FROM attendance_logs al
                 INNER JOIN employees e ON e.ma_nv = al.employee_id
                 WHERE e.role = 'accountant'
                   AND al.record_date = ?
                   AND al.duration_status = 'AUTO_ACCOUNTANT'
                   AND al.check_in_time IS NULL
                   AND (al.proxy_by IS NULL OR al.proxy_by = '')`,
                [todayVN]
            ).catch(() => ({ affectedRows: 0 }));

            return {
                mode: 'MANUAL_CHECKIN_ON',
                today_vn: todayVN,
                cleared_today_auto_count: Number(cleared?.affectedRows) || 0
            };
        }

        const accountants = await query(
            "SELECT ma_nv FROM employees WHERE role = 'accountant' AND status != 'inactive' AND (is_locked = 0 OR is_locked IS NULL)"
        ).catch(() => []);
        if (yesterdayIso >= monthStartIso && accountants.length > 0) {
            let cursorMs = new Date(`${monthStartIso}T00:00:00+07:00`).getTime();
            const yesterdayMs = new Date(`${yesterdayIso}T00:00:00+07:00`).getTime();
            while (cursorMs <= yesterdayMs) {
                const iso = getVietnamDateString(new Date(cursorMs));
                for (const acc of accountants) {
                    await this.settlePastUnpaidLeaveDays({
                        targetDateStr: iso,
                        todayOverride: todayVN,
                        ma_nv: acc.ma_nv,
                        persist: true,
                        forceManualSettle: true
                    }).catch(() => null);
                }
                cursorMs += 24 * 3600 * 1000;
            }
        }

        return {
            mode: 'AUTO_ACCOUNTANT_OFF',
            today_vn: todayVN,
            inserted_today_count: 0
        };
    }

    /**
     * V67: Thực thi 1 chu kỳ chốt ngày mới lúc 00:00 GMT+7 cho ngày hôm qua (date < todayVN).
     * Có thể gọi trực tiếp trong test mô phỏng bước qua 00:00 hoặc từ cron scheduler.
     */
    async runDailyNextDaySettlementTick({ todayOverride = null } = {}) {
        const todayVN = todayOverride || getVietnamDateString(new Date());
        const todayEpoch = new Date(`${todayVN}T00:00:00+07:00`).getTime();
        const yesterdayVN = getVietnamDateString(new Date(todayEpoch - 24 * 3600 * 1000));
        const [todayY, todayM] = todayVN.split('-').map(Number);
        const [yestY, yestM] = yesterdayVN.split('-').map(Number);

        const unpaidRes = await this.settlePastUnpaidLeaveDays({
            targetDateStr: yesterdayVN,
            todayOverride: todayVN,
            persist: true
        }).catch(() => null);

        const forgotHealRes = await this.ensurePastUnclosedCheckinsSettled(null, null, {
            todayOverride: todayVN
        }).catch(() => null);

        const currPeriodRes = await this.ensureAccountantAutoAttendanceForPeriod(todayM, todayY, {
            todayOverride: todayVN
        }).catch(() => null);

        let prevPeriodRes = null;
        if (yestM !== todayM || yestY !== todayY) {
            prevPeriodRes = await this.ensureAccountantAutoAttendanceForPeriod(yestM, yestY, {
                todayOverride: todayVN
            }).catch(() => null);
        }

        return {
            today_vn: todayVN,
            yesterday_vn: yesterdayVN,
            unpaid_settlement: unpaidRes,
            forgot_checkout_heal: forgotHealRes,
            accountant_sync_current: currPeriodRes,
            accountant_sync_previous: prevPeriodRes
        };
    }

    /**
     * V67 Scheduler: Tự động kích hoạt đúng mốc 00:00 GMT+7 mỗi ngày mới để chốt công cho ngày hôm qua (date < todayVN),
     * đồng thời chạy bù an toàn ngay khi khởi động nếu server từng ngủ qua mốc 00:00.
     */
    startDailyAttendanceSettlementScheduler() {
        if (process.env.NODE_ENV === 'test') return null;
        if (this._dailySchedulerTimer) return this._dailySchedulerTimer;

        let lastRunDateVN = null;
        const runDailyTick = async () => {
            try {
                const now = new Date();
                const { getVietnamTimeString } = require('../utils/timeHelper');
                const todayVN = getVietnamDateString(now);
                const timeVN = getVietnamTimeString(now);
                if (lastRunDateVN === todayVN) return;
                if (timeVN < '00:00:00') return;
                const lockRes = await withAdvisoryLock(
                    'sedinco:daily_attendance_settlement',
                    () => this.runDailyNextDaySettlementTick({ todayOverride: todayVN }),
                    { timeoutSeconds: 0 }
                );
                if (lockRes && lockRes.acquired) {
                    lastRunDateVN = todayVN;
                }
            } catch (e) {
                console.warn('[V67-Scheduler] Daily attendance tick warning:', e?.message || e);
            }
        };

        void runDailyTick();
        this._dailySchedulerTimer = setInterval(runDailyTick, 30 * 1000);
        if (typeof this._dailySchedulerTimer.unref === 'function') {
            this._dailySchedulerTimer.unref();
        }
        return this._dailySchedulerTimer;
    }

    stopDailyAttendanceSettlementScheduler() {
        if (this._dailySchedulerTimer) {
            clearInterval(this._dailySchedulerTimer);
            this._dailySchedulerTimer = null;
        }
    }
}

const attendanceService = new AttendanceService();
const boundRecalculateAttendanceRowWithApprovedRequests =
    attendanceService.recalculateAttendanceRowWithApprovedRequests.bind(attendanceService);
const boundEnsurePastUnclosedCheckinsSettled =
    attendanceService.ensurePastUnclosedCheckinsSettled.bind(attendanceService);

module.exports = attendanceService;
module.exports.getApprovedRequestEffectsForEmployeeMonth = getApprovedRequestEffectsForEmployeeMonth;
module.exports.getApprovedRequestEffectsForDate = getApprovedRequestEffectsForDate;
module.exports.recalculateAttendanceRowWithApprovedRequests = boundRecalculateAttendanceRowWithApprovedRequests;
module.exports.ensurePastUnclosedCheckinsSettled = boundEnsurePastUnclosedCheckinsSettled;

