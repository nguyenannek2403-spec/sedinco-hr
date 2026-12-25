const { query, withTransaction } = require('../config/db');
const attendanceService = require('./attendanceService');
const notificationService = require('./notificationService');
const { logAuditEvent } = require('../middlewares/authMiddleware');
const {
    getVietnamDateParts,
    getVietnamDateString,
    formatVietnamDateTime,
    getDaysInMonth,
    getMonthlyStandardWorkdays,
    isSundayIsoDate
} = require('../utils/timeHelper');
const {
    parseTimeToMinutes,
    formatTimeHHMMSS,
    overlapMinutes,
    computeLateAndEarlyMinutes,
    evaluateMisaDailyAttendance,
    classifyEngineRequestType
} = require('../utils/misaWorkdayEngine');
const { validateMediaReference } = require('../utils/mediaValidator');
const { assertPeriodUnlocked, listMonthsInDateRange } = require('../utils/periodLockGuard');

const REQUEST_LOCK_FIELDS = `
    r.id, r.employee_id, r.request_type, r.request_date, r.reason, r.status, r.created_at,
    r.advance_amount, r.correction_mode, r.check_in_time, r.check_out_time,
    r.processed_at, r.processed_by, r.reject_reason, r.start_datetime, r.end_datetime,
    r.estimated_units, r.estimated_hours, r.shift_scope, r.approved_by
`.replace(/\s+/g, ' ').trim();

const ALLOWED_SHIFT_SCOPES = ['MORNING', 'AFTERNOON', 'FULL_DAY', 'CUSTOM'];

function isValidCalendarDate(y, m, d) {
    if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
    if (y < 1970 || y > 2300 || m < 1 || m > 12 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && (dt.getUTCMonth() + 1) === m && dt.getUTCDate() === d;
}

function normalizeIsoDate(raw) {
    if (!raw) return null;
    if (raw instanceof Date) {
        return Number.isNaN(raw.getTime()) ? null : getVietnamDateString(raw);
    }
    const str = String(raw).trim();
    const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoMatch) {
        const y = Number(isoMatch[1]);
        const m = Number(isoMatch[2]);
        const d = Number(isoMatch[3]);
        if (isValidCalendarDate(y, m, d)) {
            return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
        }
        return null;
    }
    const dmyMatch = str.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (dmyMatch) {
        const d = Number(dmyMatch[1]);
        const m = Number(dmyMatch[2]);
        const y = Number(dmyMatch[3]);
        if (isValidCalendarDate(y, m, d)) {
            return `${dmyMatch[3]}-${dmyMatch[2]}-${dmyMatch[1]}`;
        }
    }
    return null;
}

/**
 * Parse datetime inputs cleanly in Vietnam timezone (+07:00).
 * Accepts 'YYYY-MM-DD HH:mm:ss', 'YYYY-MM-DD HH:mm', 'YYYY-MM-DDTHH:mm',
 * ISO-8601 strings with explicit timezone, 'DD/MM/YYYY HH:mm(:ss)?', or pure dates.
 */
function parseVnDatetimeInput(rawVal) {
    if (rawVal === undefined || rawVal === null || rawVal === '') return null;
    if (rawVal instanceof Date) {
        if (Number.isNaN(rawVal.getTime())) return { invalid: true };
        const p = getVietnamDateParts(rawVal);
        return {
            isoDate: p.dateStr,
            timeStr: p.timeStr,
            formatted: `${p.dateStr} ${p.timeStr}`,
            epochMs: rawVal.getTime(),
            hasExplicitTime: true
        };
    }
    const str = String(rawVal).trim();
    if (!str) return null;

    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(str)) {
        const d = new Date(str);
        if (Number.isNaN(d.getTime())) return { invalid: true };
        const p = getVietnamDateParts(d);
        return {
            isoDate: p.dateStr,
            timeStr: p.timeStr,
            formatted: `${p.dateStr} ${p.timeStr}`,
            epochMs: d.getTime(),
            hasExplicitTime: true
        };
    }

    const dtMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (dtMatch) {
        const y = Number(dtMatch[1]);
        const m = Number(dtMatch[2]);
        const d = Number(dtMatch[3]);
        const hh = Number(dtMatch[4]);
        const mm = Number(dtMatch[5]);
        const ss = dtMatch[6] !== undefined ? Number(dtMatch[6]) : 0;
        if (!isValidCalendarDate(y, m, d) || hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) {
            return { invalid: true };
        }
        const isoDate = `${dtMatch[1]}-${dtMatch[2]}-${dtMatch[3]}`;
        const timeStr = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
        return {
            isoDate,
            timeStr,
            formatted: `${isoDate} ${timeStr}`,
            epochMs: new Date(`${isoDate}T${timeStr}+07:00`).getTime(),
            hasExplicitTime: true
        };
    }

    const dmyDt = str.match(/^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (dmyDt) {
        const d = Number(dmyDt[1]);
        const m = Number(dmyDt[2]);
        const y = Number(dmyDt[3]);
        const hh = Number(dmyDt[4]);
        const mm = Number(dmyDt[5]);
        const ss = dmyDt[6] !== undefined ? Number(dmyDt[6]) : 0;
        if (!isValidCalendarDate(y, m, d) || hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) {
            return { invalid: true };
        }
        const isoDate = `${dmyDt[3]}-${dmyDt[2]}-${dmyDt[1]}`;
        const timeStr = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
        return {
            isoDate,
            timeStr,
            formatted: `${isoDate} ${timeStr}`,
            epochMs: new Date(`${isoDate}T${timeStr}+07:00`).getTime(),
            hasExplicitTime: true
        };
    }

    const dateOnlyIso = normalizeIsoDate(str);
    if (dateOnlyIso) {
        return {
            isoDate: dateOnlyIso,
            timeStr: null,
            formatted: null,
            epochMs: null,
            hasExplicitTime: false
        };
    }

    return { invalid: true };
}

function extractIsoDateStr(val) {
    if (!val) return null;
    const iso = normalizeIsoDate(val);
    if (iso) return iso;
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? null : getVietnamDateString(d);
}

function extractTimeFromDt(val) {
    const parsed = parseVnDatetimeInput(val);
    return parsed && !parsed.invalid && parsed.timeStr ? parsed.timeStr : null;
}

function expandDateRange(fromIso, toIso) {
    if (!fromIso) return [];
    if (!toIso || toIso === fromIso) return [fromIso];
    const start = new Date(`${fromIso}T00:00:00Z`);
    const end = new Date(`${toIso}T00:00:00Z`);
    if (end < start) return [];
    const diffDays = Math.round((end - start) / 86400000);
    if (diffDays > 31) return null; // Giới hạn an toàn tối đa 31 ngày/đơn
    const list = [];
    for (let i = 0; i <= diffDays; i++) {
        const cur = new Date(start.getTime() + i * 86400000);
        const y = cur.getUTCFullYear();
        const m = String(cur.getUTCMonth() + 1).padStart(2, '0');
        const d = String(cur.getUTCDate()).padStart(2, '0');
        list.push(`${y}-${m}-${d}`);
    }
    return list;
}

function formatDbDatetimeVn(isoDate, timeStr) {
    const cleanDate = normalizeIsoDate(isoDate);
    if (!cleanDate) return null;
    const cleanTime = formatTimeHHMMSS(timeStr, '08:00:00') || '08:00:00';
    return `${cleanDate} ${cleanTime}`;
}

function normalizeOptionalReqTime(val) {
    if (!val || typeof val !== 'string') return null;
    return formatTimeHHMMSS(val, null);
}

function classifyRequestCategory(requestType, shiftScope = '') {
    const raw = String(requestType || '').trim();
    const lower = raw.toLowerCase();
    const upper = raw.toUpperCase();
    const scopeUpper = String(shiftScope || '').trim().toUpperCase();

    if (!lower) return 'OTHER';

    if (
        upper === 'LATE_EARLY' ||
        upper === 'XIN_DI_MUON' ||
        upper === 'VE_SOM' ||
        scopeUpper === 'LATE_EARLY' ||
        lower.includes('xin_di_muon') ||
        lower.includes('ve_som') ||
        lower.includes('di muon') ||
        lower.includes('ve som')
    ) {
        return 'LATE_EARLY';
    }
    if (
        upper === 'ATTENDANCE_COMPENSATION' ||
        upper === 'ATTENDANCE_SUPPLEMENT' ||
        upper === 'SUPPLEMENT' ||
        upper === 'BS' ||
        lower.includes('supplement') ||
        lower.includes('quên chấm') ||
        lower.includes('quen cham')
    ) {
        return 'ATTENDANCE_COMPENSATION';
    }
    if (
        upper === 'OM' ||
        upper === 'SICK' ||
        upper === 'SICK_LEAVE' ||
        lower.includes('nghỉ ốm') ||
        lower.includes('nghi om')
    ) {
        return 'LEAVE';
    }

    return classifyEngineRequestType(requestType, shiftScope);
}

function isStatutoryLeaveRequestType(requestType) {
    const raw = String(requestType || '').trim();
    const lower = raw.toLowerCase();
    const upper = raw.toUpperCase();
    return (
        upper === 'VR' ||
        upper === 'VIEC_RIENG' ||
        upper === 'STATUTORY_LEAVE' ||
        upper === 'WEDDING_LEAVE' ||
        upper === 'BEREAVEMENT_LEAVE' ||
        lower.includes('việc riêng') ||
        lower.includes('viec rieng') ||
        lower.includes('kết hôn') ||
        lower.includes('ket hon') ||
        lower.includes('cưới') ||
        lower.includes('nghỉ tang') ||
        lower.includes('nghi tang')
    );
}

function isSickLeaveRequestType(requestType) {
    const raw = String(requestType || '').trim();
    const lower = raw.toLowerCase();
    const upper = raw.toUpperCase();
    return (
        upper === 'OM' ||
        upper === 'TS' ||
        upper === 'SICK' ||
        upper === 'SICK_LEAVE' ||
        upper === 'MATERNITY' ||
        lower.includes('ốm') ||
        lower.includes('nghi om') ||
        lower.includes('thai sản') ||
        lower.includes('thai san') ||
        lower.includes('sick')
    );
}

function isUnpaidLeaveRequestType(requestType) {
    const raw = String(requestType || '').trim();
    const lower = raw.toLowerCase();
    const upper = raw.toUpperCase();
    return (
        upper === 'KP' ||
        upper === 'KL' ||
        lower === 'unpaid' ||
        lower.includes('không lương') ||
        lower.includes('unpaid')
    );
}

function isPaidLeaveRequestType(requestType) {
    if (!requestType) return false;
    if (isUnpaidLeaveRequestType(requestType) || isSickLeaveRequestType(requestType) || isStatutoryLeaveRequestType(requestType)) {
        return false;
    }
    return classifyRequestCategory(requestType) === 'LEAVE';
}

function normalizeShiftScopeInput(rawScope) {
    if (!rawScope) return null;
    const upper = String(rawScope).trim().toUpperCase();
    if (upper === 'MORNING' || upper === 'MORNING_SHIFT') return 'MORNING';
    if (upper === 'AFTERNOON' || upper === 'AFTERNOON_SHIFT') return 'AFTERNOON';
    if (upper === 'FULL_DAY' || upper === 'FULL') return 'FULL_DAY';
    if (upper === 'CUSTOM' || upper === 'LATE_EARLY' || upper === 'HOURLY') return 'CUSTOM';
    return ALLOWED_SHIFT_SCOPES.includes(upper) ? upper : null;
}

function computeImpactedDates(startIso, endIso, category) {
    if (!startIso) return [];
    if (category === 'SALARY_ADVANCE' || category === 'ATTENDANCE_COMPENSATION') {
        return [startIso];
    }
    const all = expandDateRange(startIso, endIso || startIso);
    if (!all || all.length === 0) return [];
    if (all.length === 1) return all;
    const nonSundays = all.filter((iso) => !isSundayIsoDate(iso));
    return nonSundays.length > 0 ? nonSundays : all;
}

function minutesToHHMMSS(totalMins) {
    const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(totalMins)));
    const hh = Math.floor(clamped / 60);
    const mm = clamped % 60;
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00`;
}

async function fetchCompanySchedule(dbQuery = query) {
    const csRows = await dbQuery(
        `SELECT work_start, lunch_start, lunch_end, work_end,
                grace_period_minutes, late_policy_type, free_late_occurrences,
                max_late_minutes_for_half_day, free_late_exempts_halfday,
                monthly_paid_leave_limit, leave_quota_mode
         FROM company_settings LIMIT 1`
    ).catch(() => []);
    const cs = (csRows && csRows[0]) ? csRows[0] : {};
    return {
        ...cs,
        workStartHHMMSS: formatTimeHHMMSS(cs.work_start, '08:00:00') || '08:00:00',
        lunchStartHHMMSS: formatTimeHHMMSS(cs.lunch_start, '12:00:00') || '12:00:00',
        lunchEndHHMMSS: formatTimeHHMMSS(cs.lunch_end, '13:30:00') || '13:30:00',
        workEndHHMMSS: formatTimeHHMMSS(cs.work_end, '17:30:00') || '17:30:00'
    };
}

function computeDayShiftOverlap({
    dayStartMins,
    dayEndMins,
    wsMins,
    lsMins,
    leMins,
    weMins,
    explicitScope = null
}) {
    const mornDur = Math.max(1, lsMins - wsMins);
    const aftDur = Math.max(1, weMins - leMins);
    const fullDur = mornDur + aftDur;

    if (explicitScope === 'MORNING') {
        return { hours: Number((mornDur / 60).toFixed(2)), unit: 0.5, morning: true, afternoon: false, scopeKind: 'MORNING' };
    }
    if (explicitScope === 'AFTERNOON') {
        return { hours: Number((aftDur / 60).toFixed(2)), unit: 0.5, morning: false, afternoon: true, scopeKind: 'AFTERNOON' };
    }
    if (explicitScope === 'FULL_DAY') {
        return { hours: Number((fullDur / 60).toFixed(2)), unit: 1.0, morning: true, afternoon: true, scopeKind: 'FULL_DAY' };
    }

    const mornOv = overlapMinutes(dayStartMins, dayEndMins, wsMins, lsMins);
    const aftOv = overlapMinutes(dayStartMins, dayEndMins, leMins, weMins);
    const workMins = mornOv + aftOv;
    const coversMorning = mornOv >= Math.min(180, mornDur * 0.75);
    const coversAfternoon = aftOv >= Math.min(180, aftDur * 0.75);

    if (coversMorning && coversAfternoon) {
        return { hours: Number((workMins / 60).toFixed(2)), unit: 1.0, morning: true, afternoon: true, scopeKind: 'FULL_DAY' };
    }
    if (coversMorning) {
        return { hours: Number((workMins / 60).toFixed(2)), unit: 0.5, morning: true, afternoon: false, scopeKind: 'MORNING' };
    }
    if (coversAfternoon) {
        return { hours: Number((workMins / 60).toFixed(2)), unit: 0.5, morning: false, afternoon: true, scopeKind: 'AFTERNOON' };
    }

    const effectiveMins = workMins > 0 ? workMins : Math.max(0, dayEndMins - dayStartMins);
    const hours = Number((effectiveMins / 60).toFixed(2));
    const unit = Number(Math.min(1, effectiveMins / Math.max(1, fullDur)).toFixed(2));
    return { hours, unit, morning: false, afternoon: false, scopeKind: 'CUSTOM' };
}

function computeRequestMetrics({
    reqCategory,
    startIso,
    endIso,
    impactedDates,
    startTimeStr,
    endTimeStr,
    requestedShiftScope = null,
    otHoursInput = null,
    reason = '',
    hasExplicitTimes = false,
    cs = {}
}) {
    if (reqCategory === 'SALARY_ADVANCE') {
        return {
            estimatedHours: 0,
            estimatedUnits: 0,
            shiftScope: null,
            perDateUnits: new Map()
        };
    }

    const wsMins = parseTimeToMinutes(cs.workStartHHMMSS || cs.work_start, 480);
    const lsMins = parseTimeToMinutes(cs.lunchStartHHMMSS || cs.lunch_start, 720);
    const leMins = parseTimeToMinutes(cs.lunchEndHHMMSS || cs.lunch_end, 810);
    const weMins = parseTimeToMinutes(cs.workEndHHMMSS || cs.work_end, 1050);
    const startMins = parseTimeToMinutes(startTimeStr, wsMins);
    const endMins = parseTimeToMinutes(endTimeStr, weMins);

    const perDateUnits = new Map();
    let totalHours = 0;
    let totalUnits = 0;

    if (reqCategory === 'OVERTIME') {
        const otNum = Number(otHoursInput);
        let otHrs = 0;
        if (Number.isFinite(otNum) && otNum > 0) {
            otHrs = Number(Math.min(24, otNum).toFixed(2));
        } else if (hasExplicitTimes) {
            const startMs = new Date(`${startIso}T${startTimeStr}+07:00`).getTime();
            const endMs = new Date(`${endIso}T${endTimeStr}+07:00`).getTime();
            otHrs = Number(Math.max(0, (endMs - startMs) / 3600000).toFixed(2));
        } else {
            const m = String(reason || '').match(/(\d+(?:\.\d+)?)\s*(?:giờ|h\b)/i);
            otHrs = m ? Math.min(12, Math.max(0.5, Number(m[1]))) : 4;
        }
        return {
            estimatedHours: otHrs,
            estimatedUnits: 0,
            shiftScope: requestedShiftScope || 'CUSTOM',
            perDateUnits
        };
    }

    if (reqCategory === 'LATE_EARLY') {
        for (const iso of impactedDates) {
            const dStart = iso === startIso ? startMins : wsMins;
            const dEnd = iso === endIso ? endMins : weMins;
            const mornOv = overlapMinutes(dStart, dEnd, wsMins, lsMins);
            const aftOv = overlapMinutes(dStart, dEnd, leMins, weMins);
            const spanMins = (mornOv + aftOv) > 0 ? (mornOv + aftOv) : Math.max(0, dEnd - dStart);
            totalHours += spanMins / 60;
            perDateUnits.set(iso, { hours: Number((spanMins / 60).toFixed(2)), unit: 0, morning: false, afternoon: false, scopeKind: 'CUSTOM' });
        }
        return {
            estimatedHours: Number(totalHours.toFixed(2)),
            estimatedUnits: 0,
            shiftScope: requestedShiftScope || 'CUSTOM',
            perDateUnits
        };
    }

    let allFullDay = impactedDates.length > 0;
    for (const iso of impactedDates) {
        const dStart = iso === startIso ? startMins : wsMins;
        const dEnd = iso === endIso ? endMins : weMins;
        const explicitForDay = impactedDates.length === 1
            ? requestedShiftScope
            : (requestedShiftScope === 'FULL_DAY' ? 'FULL_DAY' : null);
        const info = computeDayShiftOverlap({
            dayStartMins: dStart,
            dayEndMins: dEnd,
            wsMins,
            lsMins,
            leMins,
            weMins,
            explicitScope: explicitForDay
        });
        if (info.scopeKind !== 'FULL_DAY') allFullDay = false;
        totalHours += info.hours;
        totalUnits += info.unit;
        perDateUnits.set(iso, info);
    }

    let resolvedScope = requestedShiftScope;
    if (!resolvedScope) {
        if (impactedDates.length === 1) {
            resolvedScope = perDateUnits.get(impactedDates[0])?.scopeKind || 'FULL_DAY';
        } else {
            resolvedScope = allFullDay ? 'FULL_DAY' : 'CUSTOM';
        }
    }

    return {
        estimatedHours: Number(totalHours.toFixed(2)),
        estimatedUnits: Number(totalUnits.toFixed(2)),
        shiftScope: resolvedScope,
        perDateUnits
    };
}

/**
 * Compute per-date paid leave units of an existing or candidate request inside (targetMonth, targetYear).
 */
function computeRequestPaidUnitsInMonth(reqRow, targetMonth, targetYear, cs) {
    const startParsed = parseVnDatetimeInput(reqRow.start_datetime_str || reqRow.start_datetime);
    const endParsed = parseVnDatetimeInput(reqRow.end_datetime_str || reqRow.end_datetime);
    const reqDateIso = normalizeIsoDate(reqRow.request_date_iso || reqRow.request_date);
    const startIso = (startParsed && !startParsed.invalid && startParsed.isoDate) || reqDateIso;
    const endIso = (endParsed && !endParsed.invalid && endParsed.isoDate) || startIso;
    if (!startIso) return [];

    const wsMins = parseTimeToMinutes(cs.workStartHHMMSS || cs.work_start, 480);
    const lsMins = parseTimeToMinutes(cs.lunchStartHHMMSS || cs.lunch_start, 720);
    const leMins = parseTimeToMinutes(cs.lunchEndHHMMSS || cs.lunch_end, 810);
    const weMins = parseTimeToMinutes(cs.workEndHHMMSS || cs.work_end, 1050);

    const impacted = computeImpactedDates(startIso, endIso, 'LEAVE');
    const scopeUpper = normalizeShiftScopeInput(reqRow.shift_scope);
    const combinedText = `${String(reqRow.request_type || '')} ${String(reqRow.reason || '')}`.toLowerCase();
    const isLegacyHalf = impacted.length === 1 && (
        Number(reqRow.estimated_units) === 0.5 ||
        combinedText.includes('0.5') ||
        combinedText.includes('nửa ngày') ||
        combinedText.includes('buổi sáng') ||
        combinedText.includes('buổi chiều')
    );

    const items = [];
    for (const iso of impacted) {
        const [yStr, mStr] = iso.split('-');
        if (Number(yStr) !== Number(targetYear) || Number(mStr) !== Number(targetMonth)) continue;

        let explicitScope = impacted.length === 1 ? scopeUpper : (scopeUpper === 'FULL_DAY' ? 'FULL_DAY' : null);
        if (!explicitScope && isLegacyHalf && (!startParsed || !startParsed.hasExplicitTime)) {
            explicitScope = combinedText.includes('chiều') ? 'AFTERNOON' : 'MORNING';
        }
        const dStart = (iso === startIso && startParsed?.timeStr) ? parseTimeToMinutes(startParsed.timeStr, wsMins) : wsMins;
        const dEnd = (iso === endIso && endParsed?.timeStr) ? parseTimeToMinutes(endParsed.timeStr, weMins) : weMins;

        const info = computeDayShiftOverlap({
            dayStartMins: dStart,
            dayEndMins: dEnd,
            wsMins,
            lsMins,
            leMins,
            weMins,
            explicitScope
        });

        let unit = info.unit;
        if (impacted.length === 1 && reqRow.estimated_units !== null && reqRow.estimated_units !== undefined && Number.isFinite(Number(reqRow.estimated_units))) {
            unit = Math.min(1, Math.max(0, Number(reqRow.estimated_units)));
        }

        items.push({
            iso,
            unit,
            morning: info.morning,
            afternoon: info.afternoon
        });
    }
    return items;
}

function mergeSlotEntry(map, iso, { unit, morning, afternoon }) {
    const prev = map.get(iso);
    if (!prev) {
        map.set(iso, { morning: Boolean(morning), afternoon: Boolean(afternoon), units: Math.min(1, unit) });
        return;
    }
    const nextMorning = prev.morning || Boolean(morning);
    const nextAfternoon = prev.afternoon || Boolean(afternoon);
    let nextUnits = prev.units;
    if (nextMorning && nextAfternoon) {
        nextUnits = 1;
    } else if (nextMorning !== prev.morning || nextAfternoon !== prev.afternoon) {
        nextUnits = Math.min(1, prev.units + unit);
    } else if (!morning && !afternoon) {
        nextUnits = Math.min(1, prev.units + unit);
    } else {
        nextUnits = Math.max(prev.units, unit);
    }
    map.set(iso, { morning: nextMorning, afternoon: nextAfternoon, units: Number(nextUnits.toFixed(2)) });
}

function summarizePaidLeaveMaps(approvedByDate, pendingByDate) {
    let approvedCount = 0;
    for (const entry of approvedByDate.values()) {
        approvedCount += entry.units;
    }
    let pendingCount = 0;
    for (const [iso, pend] of pendingByDate.entries()) {
        const app = approvedByDate.get(iso);
        if (!app) {
            pendingCount += pend.units;
        } else {
            const availOnDate = Math.max(0, 1 - app.units);
            let nonOverlapping = 0;
            if (pend.morning && !app.morning) nonOverlapping += 0.5;
            if (pend.afternoon && !app.afternoon) nonOverlapping += 0.5;
            if (!pend.morning && !pend.afternoon) nonOverlapping = Math.min(availOnDate, pend.units);
            pendingCount += Math.min(availOnDate, nonOverlapping);
        }
    }
    const cleanApproved = Number(approvedCount.toFixed(2));
    const cleanPending = Number(pendingCount.toFixed(2));
    return {
        approvedCount: cleanApproved,
        pendingCount: cleanPending,
        committedCount: Number((cleanApproved + cleanPending).toFixed(2))
    };
}

function serializeRequestTimestamps(row, nameMap = null) {
    if (!row) return row;
    const createdAtIso = row.created_at instanceof Date
        ? row.created_at.toISOString()
        : (row.created_at ? String(row.created_at) : null);
    const processedAtIso = row.processed_at instanceof Date
        ? row.processed_at.toISOString()
        : (row.processed_at ? String(row.processed_at) : null);

    const startParsed = parseVnDatetimeInput(row.start_datetime);
    const endParsed = parseVnDatetimeInput(row.end_datetime);
    const startDatetimeStr = startParsed && !startParsed.invalid ? startParsed.formatted : null;
    const endDatetimeStr = endParsed && !endParsed.invalid ? endParsed.formatted : null;

    const reqDateIso = normalizeIsoDate(row.request_date_iso || row.request_date) ||
        (startParsed && !startParsed.invalid ? startParsed.isoDate : null);
    const startIso = (startParsed && !startParsed.invalid && startParsed.isoDate) || reqDateIso;
    const endIso = (endParsed && !endParsed.invalid && endParsed.isoDate) || startIso;
    const reqCat = classifyRequestCategory(row.request_type, row.shift_scope);
    const impacted_dates = computeImpactedDates(startIso, endIso, reqCat);

    const rawApprover = row.approved_by || row.processed_by || null;
    const resolvedApproverName = rawApprover
        ? (row.approver_ho_ten || notificationService.resolveDisplayActorName(rawApprover, nameMap, 'Quản trị viên'))
        : null;
    const resolvedProcessedName = row.processed_by
        ? (row.processed_by === row.approved_by && resolvedApproverName
            ? resolvedApproverName
            : notificationService.resolveDisplayActorName(row.processed_by, nameMap, resolvedApproverName || 'Quản trị viên'))
        : resolvedApproverName;
    const cleanRejectReason = row.reject_reason
        ? notificationService.sanitizeDisplayText(row.reject_reason, nameMap)
        : null;
    const stLower = String(row.status || 'pending').toLowerCase();
    const employeeDisplayName = row.ho_ten || row.employee_name || 'Nhân viên';
    const actionNote = resolvedApproverName
        ? (stLower === 'rejected'
            ? `${resolvedApproverName} đã từ chối`
            : stLower === 'approved'
                ? `${resolvedApproverName} đã duyệt`
                : stLower === 'cancelled'
                    ? `${employeeDisplayName} đã hủy`
                    : `${resolvedApproverName} đã xử lý`)
        : null;

    return {
        ...row,
        employee_name: employeeDisplayName,
        request_date_iso: reqDateIso || row.request_date_iso || null,
        start_datetime: startDatetimeStr,
        end_datetime: endDatetimeStr,
        estimated_units: row.estimated_units !== null && row.estimated_units !== undefined ? Number(row.estimated_units) : null,
        estimated_hours: row.estimated_hours !== null && row.estimated_hours !== undefined ? Number(row.estimated_hours) : null,
        shift_scope: row.shift_scope || null,
        approved_by: resolvedApproverName,
        processed_by: resolvedProcessedName,
        approved_by_name: resolvedApproverName,
        approver_name: resolvedApproverName,
        processed_by_name: resolvedProcessedName,
        actor_name: resolvedApproverName,
        action_note: actionNote,
        review_note: cleanRejectReason || actionNote,
        processed_at: processedAtIso,
        processed_at_vn: formatVietnamDateTime(row.processed_at),
        reject_reason: cleanRejectReason,
        correction_mode: row.correction_mode || null,
        check_in_time: row.check_in_time || null,
        check_out_time: row.check_out_time || null,
        advance_amount: Number(row.advance_amount) || 0,
        created_at: createdAtIso,
        created_at_vn: formatVietnamDateTime(row.created_at),
        impacted_dates
    };
}

async function getLeaveQuotaConfig(queryFn = query) {
    const rows = await queryFn('SELECT monthly_paid_leave_limit, leave_quota_mode FROM company_settings LIMIT 1').catch(() => []);
    const row = rows?.[0] || {};
    const rawMonthly = row.monthly_paid_leave_limit;
    const monthlyQuota = (rawMonthly === undefined || rawMonthly === null || rawMonthly === '')
        ? 1
        : (Number.isFinite(Number(rawMonthly)) ? Math.max(0, Math.min(31, Number(rawMonthly))) : 1);
    const leaveQuotaMode = String(row.leave_quota_mode || 'ANNUAL_POOL').trim().toUpperCase() === 'MONTHLY_CAP'
        ? 'MONTHLY_CAP'
        : 'ANNUAL_POOL';
    return { leaveQuotaMode, monthlyQuota };
}

async function getAnnualPaidLeaveUsage(queryFn, ma_nv, year, { lockRows = false, excludeReqId = null, cs = null } = {}) {
    const lockClause = lockRows ? ' FOR UPDATE' : '';
    const y = parseInt(year, 10);
    const schedule = cs || await fetchCompanySchedule(queryFn);
    const balRows = await queryFn(
        `SELECT entitled_days, carry_over_days, used_days FROM employee_leave_balances WHERE ma_nv = ? AND year = ? LIMIT 1${lockClause}`,
        [ma_nv, y]
    ).catch(() => []);
    const bal = balRows?.[0] || null;
    const entitled = bal ? Number(bal.entitled_days ?? 12) : 12;
    const carryOver = bal ? Number(bal.carry_over_days ?? 0) : 0;
    const annualQuota = Math.max(0, Number((entitled + carryOver).toFixed(2)));

    const logRows = await queryFn(
        `SELECT DATE_FORMAT(record_date, '%Y-%m-%d') as d, work_credit
         FROM attendance_logs
         WHERE employee_id = ? AND YEAR(record_date) = ? AND status = 'P'${lockClause}`,
        [ma_nv, y]
    );
    const reqRows = await queryFn(
        `SELECT id, request_type, status, shift_scope, estimated_units, estimated_hours, reason,
                DATE_FORMAT(request_date, '%Y-%m-%d') as request_date_iso,
                DATE_FORMAT(start_datetime, '%Y-%m-%d %H:%i:%s') as start_datetime_str,
                DATE_FORMAT(end_datetime, '%Y-%m-%d %H:%i:%s') as end_datetime_str
         FROM requests
         WHERE employee_id = ?
           AND status IN ('pending', 'approved')
           AND (
               (start_datetime IS NOT NULL AND end_datetime IS NOT NULL AND start_datetime <= ? AND end_datetime >= ?)
               OR YEAR(request_date) = ?
           )${lockClause}`,
        [ma_nv, `${y}-12-31 23:59:59`, `${y}-01-01 00:00:00`, y]
    );

    const approvedByDate = new Map();
    const pendingByDate = new Map();
    for (const r of reqRows || []) {
        if (excludeReqId && Number(r.id) === Number(excludeReqId)) continue;
        if (!isPaidLeaveRequestType(r.request_type)) continue;
        const st = String(r.status || '').toLowerCase();
        for (let m = 1; m <= 12; m++) {
            const items = computeRequestPaidUnitsInMonth(r, m, y, schedule);
            for (const item of items) {
                if (st === 'approved') mergeSlotEntry(approvedByDate, item.iso, item);
                else if (st === 'pending') mergeSlotEntry(pendingByDate, item.iso, item);
            }
        }
    }
    for (const row of logRows || []) {
        if (!row.d || approvedByDate.has(row.d)) continue;
        const unit = Number(row.work_credit) === 0.5 ? 0.5 : 1;
        mergeSlotEntry(approvedByDate, row.d, { unit, morning: true, afternoon: unit >= 1 });
    }
    const summary = summarizePaidLeaveMaps(approvedByDate, pendingByDate);
    return {
        ...summary,
        annualQuota,
        entitledDays: entitled,
        carryOverDays: carryOver
    };
}

async function getMonthlyLeaveQuota(queryFn = query) {
    const cfg = await getLeaveQuotaConfig(queryFn);
    return cfg.monthlyQuota;
}

async function getMonthlyPaidLeaveUsage(queryFn, ma_nv, month, year, { lockRows = false, excludeReqId = null, cs = null } = {}) {
    const lockClause = lockRows ? ' FOR UPDATE' : '';
    const m = parseInt(month, 10);
    const y = parseInt(year, 10);
    const totalDays = getDaysInMonth(m, y);
    const monthStart = `${y}-${String(m).padStart(2, '0')}-01`;
    const monthEnd = `${y}-${String(m).padStart(2, '0')}-${String(totalDays).padStart(2, '0')}`;
    const schedule = cs || await fetchCompanySchedule(queryFn);

    const logRows = await queryFn(
        `SELECT DATE_FORMAT(record_date, '%Y-%m-%d') as d, work_credit
         FROM attendance_logs
         WHERE employee_id = ? AND MONTH(record_date) = ? AND YEAR(record_date) = ? AND status = 'P'${lockClause}`,
        [ma_nv, m, y]
    );
    const reqRows = await queryFn(
        `SELECT id, request_type, status, shift_scope, estimated_units, estimated_hours, reason,
                DATE_FORMAT(request_date, '%Y-%m-%d') as request_date_iso,
                DATE_FORMAT(start_datetime, '%Y-%m-%d %H:%i:%s') as start_datetime_str,
                DATE_FORMAT(end_datetime, '%Y-%m-%d %H:%i:%s') as end_datetime_str
         FROM requests
         WHERE employee_id = ?
           AND status IN ('pending', 'approved')
           AND (
               (start_datetime IS NOT NULL AND end_datetime IS NOT NULL AND start_datetime <= ? AND end_datetime >= ?)
               OR (MONTH(request_date) = ? AND YEAR(request_date) = ?)
           )${lockClause}`,
        [ma_nv, `${monthEnd} 23:59:59`, `${monthStart} 00:00:00`, m, y]
    );

    const approvedByDate = new Map();
    const pendingByDate = new Map();
    for (const r of reqRows || []) {
        if (excludeReqId && Number(r.id) === Number(excludeReqId)) continue;
        if (!isPaidLeaveRequestType(r.request_type)) continue;
        const st = String(r.status || '').toLowerCase();
        const items = computeRequestPaidUnitsInMonth(r, m, y, schedule);
        for (const item of items) {
            if (st === 'approved') {
                mergeSlotEntry(approvedByDate, item.iso, item);
            } else if (st === 'pending') {
                mergeSlotEntry(pendingByDate, item.iso, item);
            }
        }
    }
    for (const row of logRows || []) {
        if (!row.d) continue;
        // Chỉ fallback log bảng công nếu ngày đó chưa có đơn phép đã duyệt chi tiết ca sáng/chiều
        if (!approvedByDate.has(row.d)) {
            const unit = Number(row.work_credit) === 0.5 ? 0.5 : 1;
            mergeSlotEntry(approvedByDate, row.d, { unit, morning: true, afternoon: unit >= 1 });
        }
    }

    return summarizePaidLeaveMaps(approvedByDate, pendingByDate);
}

async function buildPaidLeaveUsageMap(empIds = []) {
    const usageByKey = new Map();
    if (!Array.isArray(empIds) || empIds.length === 0) return usageByKey;
    const ph = empIds.map(() => '?').join(',');
    const [schedule, paidLogs, paidReqs] = await Promise.all([
        fetchCompanySchedule(query),
        query(
            `SELECT employee_id, MONTH(record_date) as m, YEAR(record_date) as y,
                    DATE_FORMAT(record_date, '%Y-%m-%d') as d, work_credit
             FROM attendance_logs
             WHERE employee_id IN (${ph}) AND status = 'P'`,
            empIds
        ).catch(() => []),
        query(
            `SELECT employee_id, request_type, status, shift_scope, estimated_units, estimated_hours, reason,
                    MONTH(request_date) as m, YEAR(request_date) as y,
                    DATE_FORMAT(request_date, '%Y-%m-%d') as request_date_iso,
                    DATE_FORMAT(start_datetime, '%Y-%m-%d %H:%i:%s') as start_datetime_str,
                    DATE_FORMAT(end_datetime, '%Y-%m-%d %H:%i:%s') as end_datetime_str
             FROM requests
             WHERE employee_id IN (${ph}) AND status IN ('approved', 'pending')`,
            empIds
        ).catch(() => [])
    ]);

    const getEntry = (empId, m, y) => {
        const k = `${empId}|${y}-${m}`;
        if (!usageByKey.has(k)) {
            usageByKey.set(k, { approvedByDate: new Map(), pendingByDate: new Map() });
        }
        return usageByKey.get(k);
    };

    for (const row of paidReqs || []) {
        if (!isPaidLeaveRequestType(row.request_type)) continue;
        const startIso = extractIsoDateStr(row.start_datetime_str || row.request_date_iso);
        const endIso = extractIsoDateStr(row.end_datetime_str || startIso);
        if (!startIso) continue;
        const impacted = computeImpactedDates(startIso, endIso, 'LEAVE');
        const monthsInReq = new Set();
        for (const iso of impacted) {
            const [yStr, mStr] = iso.split('-');
            monthsInReq.add(`${Number(yStr)}-${Number(mStr)}`);
        }
        const st = String(row.status || '').toLowerCase();
        for (const ym of monthsInReq) {
            const [yNum, mNum] = ym.split('-').map(Number);
            const items = computeRequestPaidUnitsInMonth(row, mNum, yNum, schedule);
            const entry = getEntry(row.employee_id, mNum, yNum);
            for (const item of items) {
                if (st === 'approved') {
                    mergeSlotEntry(entry.approvedByDate, item.iso, item);
                } else {
                    mergeSlotEntry(entry.pendingByDate, item.iso, item);
                }
            }
        }
    }

    for (const row of paidLogs || []) {
        if (!row.d) continue;
        const entry = getEntry(row.employee_id, row.m, row.y);
        if (!entry.approvedByDate.has(row.d)) {
            const unit = Number(row.work_credit) === 0.5 ? 0.5 : 1;
            mergeSlotEntry(entry.approvedByDate, row.d, {
                unit,
                morning: true,
                afternoon: unit >= 1
            });
        }
    }

    const summaryMap = new Map();
    for (const [k, { approvedByDate, pendingByDate }] of usageByKey.entries()) {
        summaryMap.set(k, summarizePaidLeaveMaps(approvedByDate, pendingByDate));
    }
    return summaryMap;
}

function attachMonthlyLeaveMeta(reqRow, usageByKey, monthlyQuota, nameMap = null) {
    const serialized = serializeRequestTimestamps(reqRow, nameMap);
    const k = `${reqRow.ma_nv}|${reqRow.request_year}-${reqRow.request_month}`;
    const entry = usageByKey.get(k);
    const approvedCount = entry ? entry.approvedCount : 0;
    const pendingCount = entry ? entry.pendingCount : 0;
    const committedCount = entry ? entry.committedCount : 0;
    return {
        ...serialized,
        monthly_paid_leave_used: approvedCount,
        monthly_paid_leave_pending: pendingCount,
        monthly_paid_leave_committed: committedCount,
        monthly_paid_leave_limit: monthlyQuota,
        is_paid_leave: isPaidLeaveRequestType(reqRow.request_type)
    };
}

function appendLinkedRequestId(existingStr, reqId) {
    const ids = new Set(
        String(existingStr || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
    );
    if (reqId !== undefined && reqId !== null && String(reqId).trim() !== '') {
        ids.add(String(reqId).trim());
    }
    const merged = [...ids].join(',').slice(0, 255);
    return merged || null;
}

function resolveRowWindowEpochRange(reqRow, cs) {
    const startParsed = parseVnDatetimeInput(reqRow.start_datetime_str || reqRow.start_datetime);
    const endParsed = parseVnDatetimeInput(reqRow.end_datetime_str || reqRow.end_datetime);
    const reqDateIso = normalizeIsoDate(reqRow.req_date || reqRow.request_date_iso || reqRow.request_date);
    const startIso = (startParsed && !startParsed.invalid && startParsed.isoDate) || reqDateIso;
    const endIso = (endParsed && !endParsed.invalid && endParsed.isoDate) || startIso;
    if (!startIso || !endIso) return null;

    let startTime = startParsed && startParsed.timeStr ? startParsed.timeStr : null;
    let endTime = endParsed && endParsed.timeStr ? endParsed.timeStr : null;
    if (!startTime || !endTime) {
        const scope = normalizeShiftScopeInput(reqRow.shift_scope);
        if (scope === 'MORNING') {
            startTime = startTime || cs.workStartHHMMSS;
            endTime = endTime || cs.lunchStartHHMMSS;
        } else if (scope === 'AFTERNOON') {
            startTime = startTime || cs.lunchEndHHMMSS;
            endTime = endTime || cs.workEndHHMMSS;
        } else {
            startTime = startTime || cs.workStartHHMMSS;
            endTime = endTime || cs.workEndHHMMSS;
        }
    }
    return {
        startMs: new Date(`${startIso}T${startTime}+07:00`).getTime(),
        endMs: new Date(`${endIso}T${endTime}+07:00`).getTime()
    };
}

const REQUEST_SELECT_COLUMNS = `
    r.id, r.employee_id as ma_nv, e.ho_ten, e.avatar_url,
    r.request_type as type, r.request_type,
    COALESCE(r.advance_amount, 0) as advance_amount,
    r.correction_mode, r.check_in_time, r.check_out_time, r.evidence_image,
    DATE_FORMAT(r.request_date, '%d/%m/%Y') as date,
    DATE_FORMAT(r.request_date, '%Y-%m-%d') as request_date_iso,
    MONTH(r.request_date) as request_month,
    YEAR(r.request_date) as request_year,
    DATE_FORMAT(r.start_datetime, '%Y-%m-%d %H:%i:%s') as start_datetime,
    DATE_FORMAT(r.end_datetime, '%Y-%m-%d %H:%i:%s') as end_datetime,
    r.estimated_units, r.estimated_hours, r.shift_scope,
    r.reason, r.status, r.created_at,
    r.processed_at, r.processed_by, r.approved_by, r.reject_reason,
    COALESCE(ae.ho_ten, aa.ho_ten) as approver_ho_ten
`;

const REQUEST_APPROVER_JOINS = `
    LEFT JOIN employees e ON r.employee_id = e.ma_nv
    LEFT JOIN employees ae ON ae.ma_nv = COALESCE(r.approved_by, r.processed_by)
    LEFT JOIN admins aa ON aa.username = COALESCE(r.approved_by, r.processed_by)
`;

class RequestService {
    async getAllRequests(pagination = {}) {
        const limit = Math.min(200, Math.max(1, parseInt(pagination.limit, 10) || 100));
        const page = Math.max(1, parseInt(pagination.page, 10) || 1);
        const offset = (page - 1) * limit;

        const sql = `
            SELECT ${REQUEST_SELECT_COLUMNS}
            FROM requests r
            ${REQUEST_APPROVER_JOINS}
            ORDER BY r.created_at DESC, r.id DESC
            LIMIT ? OFFSET ?
        `;
        const [results, nameMap] = await Promise.all([
            query(sql, [limit, offset]),
            notificationService.getPersonnelDisplayMap(query)
        ]);
        if (!results || results.length === 0) return [];

        const monthlyQuota = await getMonthlyLeaveQuota(query);
        const empIds = [...new Set(results.map((r) => r.ma_nv).filter(Boolean))];
        const usageByKey = await buildPaidLeaveUsageMap(empIds);

        return results.map((r) => attachMonthlyLeaveMeta(r, usageByKey, monthlyQuota, nameMap));
    }

    async getRequestsGroupedByEmployee() {
        const [employeesRows, requestRows, monthlyQuota, nameMap] = await Promise.all([
            query(
                `SELECT ma_nv, ho_ten, chuc_danh,
                        COALESCE(NULLIF(department, ''), 'Khối Công trình') as department,
                        avatar_url, status, is_locked
                 FROM employees
                 WHERE (role IS NULL OR role != 'admin')
                 ORDER BY ma_nv ASC`
            ).catch(() => []),
            query(
                `SELECT ${REQUEST_SELECT_COLUMNS}
                 FROM requests r
                 ${REQUEST_APPROVER_JOINS}
                 ORDER BY r.created_at DESC, r.id DESC
                 LIMIT 600`
            ).catch(() => []),
            getMonthlyLeaveQuota(query),
            notificationService.getPersonnelDisplayMap(query)
        ]);

        const empIds = (employeesRows || []).map((e) => e.ma_nv).filter(Boolean);
        const usageByKey = await buildPaidLeaveUsageMap(empIds);
        const { month: curMonth, year: curYear } = getVietnamDateParts(new Date());

        const requestsByEmp = new Map();
        for (const r of requestRows || []) {
            if (!r.ma_nv) continue;
            const enriched = attachMonthlyLeaveMeta(r, usageByKey, monthlyQuota, nameMap);
            if (!requestsByEmp.has(r.ma_nv)) requestsByEmp.set(r.ma_nv, []);
            requestsByEmp.get(r.ma_nv).push(enriched);
        }

        const grouped = (employeesRows || []).map((emp) => {
            const empReqs = requestsByEmp.get(emp.ma_nv) || [];
            let pendingCount = 0;
            let approvedCount = 0;
            let rejectedCount = 0;
            let latestPendingTs = 0;
            let latestAnyTs = 0;
            for (const reqItem of empReqs) {
                const st = String(reqItem.status || '').toLowerCase();
                const ts = reqItem.created_at ? new Date(reqItem.created_at).getTime() || 0 : 0;
                if (ts > latestAnyTs) latestAnyTs = ts;
                if (st === 'pending') {
                    pendingCount++;
                    if (ts > latestPendingTs) latestPendingTs = ts;
                } else if (st === 'approved') {
                    approvedCount++;
                } else if (st === 'rejected') {
                    rejectedCount++;
                }
            }
            const curKey = `${emp.ma_nv}|${curYear}-${curMonth}`;
            const curEntry = usageByKey.get(curKey);
            const curApproved = curEntry ? curEntry.approvedCount : 0;
            const curPending = curEntry ? curEntry.pendingCount : 0;

            return {
                ma_nv: emp.ma_nv,
                ho_ten: emp.ho_ten,
                chuc_danh: emp.chuc_danh || '',
                department: emp.department || 'Khối Công trình',
                avatar_url: emp.avatar_url || null,
                status: emp.status || 'active',
                is_locked: Boolean(emp.is_locked),
                total_requests: empReqs.length,
                pending_count: pendingCount,
                approved_count: approvedCount,
                rejected_count: rejectedCount,
                latest_request: empReqs[0] || null,
                requests: empReqs,
                monthly_paid_leave_limit: monthlyQuota,
                current_month_paid_leave_used: curApproved,
                current_month_paid_leave_pending: curPending,
                _latestPendingTs: latestPendingTs,
                _latestAnyTs: latestAnyTs
            };
        });

        grouped.sort((a, b) => {
            if ((b.pending_count > 0) !== (a.pending_count > 0)) {
                return b.pending_count > 0 ? 1 : -1;
            }
            if (b.pending_count > 0 && a.pending_count > 0 && b._latestPendingTs !== a._latestPendingTs) {
                return b._latestPendingTs - a._latestPendingTs;
            }
            if ((b.total_requests > 0) !== (a.total_requests > 0)) {
                return b.total_requests > 0 ? 1 : -1;
            }
            if (b._latestAnyTs !== a._latestAnyTs) {
                return b._latestAnyTs - a._latestAnyTs;
            }
            return String(a.ma_nv).localeCompare(String(b.ma_nv));
        });

        return grouped.map(({ _latestPendingTs, _latestAnyTs, ...item }) => item);
    }

    async getMyRequests(employee_id, pagination = {}) {
        if (!employee_id) return [];
        const limit = Math.min(200, Math.max(1, parseInt(pagination.limit, 10) || 100));
        const page = Math.max(1, parseInt(pagination.page, 10) || 1);
        const offset = (page - 1) * limit;

        const sql = `
            SELECT ${REQUEST_SELECT_COLUMNS}
            FROM requests r
            ${REQUEST_APPROVER_JOINS}
            WHERE r.employee_id = ?
            ORDER BY r.created_at DESC, r.id DESC
            LIMIT ? OFFSET ?
        `;
        const [results, nameMap] = await Promise.all([
            query(sql, [employee_id, limit, offset]),
            notificationService.getPersonnelDisplayMap(query)
        ]);
        return (results || []).map((r) => serializeRequestTimestamps(r, nameMap));
    }

    async getLeaveBalance(ma_nv, year = null, month = null) {
        const vnNow = getVietnamDateParts(new Date());
        const targetYear = parseInt(year, 10) || vnNow.year;
        const targetMonth = parseInt(month, 10) || vnNow.month;
        const empRows = await query(
            'SELECT ma_nv, ho_ten FROM employees WHERE ma_nv = ? LIMIT 1',
            [ma_nv]
        );
        if (!empRows || empRows.length === 0) {
            const error = new Error(`Không tìm thấy nhân viên ${ma_nv}!`);
            error.statusCode = 404;
            throw error;
        }
        const { leaveQuotaMode, monthlyQuota } = await getLeaveQuotaConfig(query);
        const monthlyUsage = await getMonthlyPaidLeaveUsage(query, ma_nv, targetMonth, targetYear);
        const annualUsage = await getAnnualPaidLeaveUsage(query, ma_nv, targetYear);

        if (leaveQuotaMode === 'ANNUAL_POOL') {
            const remaining = Number(Math.max(0, annualUsage.annualQuota - annualUsage.committedCount).toFixed(2));
            return {
                employee_id: ma_nv,
                month: targetMonth,
                year: targetYear,
                leave_quota_mode: 'ANNUAL_POOL',
                quota: annualUsage.annualQuota,
                used: annualUsage.approvedCount,
                pending: annualUsage.pendingCount,
                committed: annualUsage.committedCount,
                remaining,
                approved_remaining: Number(Math.max(0, annualUsage.annualQuota - annualUsage.approvedCount).toFixed(2)),
                annual_entitled: annualUsage.entitledDays,
                annual_carry_over: annualUsage.carryOverDays,
                monthly_used: monthlyUsage.approvedCount,
                is_monthly_quota: false
            };
        }

        const remaining = Number(Math.max(0, monthlyQuota - monthlyUsage.committedCount).toFixed(2));
        return {
            employee_id: ma_nv,
            month: targetMonth,
            year: targetYear,
            leave_quota_mode: 'MONTHLY_CAP',
            quota: monthlyQuota,
            used: monthlyUsage.approvedCount,
            pending: monthlyUsage.pendingCount,
            committed: monthlyUsage.committedCount,
            remaining,
            approved_remaining: Number(Math.max(0, monthlyQuota - monthlyUsage.approvedCount).toFixed(2)),
            annual_entitled: annualUsage.entitledDays,
            annual_remaining: Number(Math.max(0, annualUsage.annualQuota - annualUsage.committedCount).toFixed(2)),
            is_monthly_quota: true
        };
    }

    async createRequest({
        employee_id,
        request_type,
        start_datetime = null,
        end_datetime = null,
        shift_scope = null,
        request_date,
        from_date,
        to_date,
        reason,
        advance_amount = 0,
        correction_mode = null,
        check_in_time = null,
        check_out_time = null,
        ot_hours = null,
        evidence_image = null,
        stagedFiles = [],
        media_category = null,
        uploadMeta = null,
        current_user = null
    }) {
        // Chỉ Admin mới được tạo đơn hộ nhân viên khác
        const targetId = (current_user && current_user.role !== 'admin')
            ? current_user.ma_nv
            : (employee_id || current_user?.ma_nv);

        if (!targetId) {
            const error = new Error('Thiếu mã nhân viên nộp đơn!');
            error.statusCode = 400;
            throw error;
        }

        const empTargetRows = await query('SELECT role FROM employees WHERE ma_nv = ? LIMIT 1', [targetId]);
        if (empTargetRows && empTargetRows[0] && empTargetRows[0].role === 'admin') {
            const error = new Error('Tài khoản Quản trị viên chỉ dùng để điều hành, không tạo đơn từ chấm công cá nhân!');
            error.statusCode = 403;
            throw error;
        }

        const cleanType = String(request_type || '').trim().slice(0, 50);
        if (!cleanType) {
            const error = new Error('Vui lòng chọn loại đơn từ!');
            error.statusCode = 400;
            throw error;
        }

        const rawStartDt = parseVnDatetimeInput(start_datetime);
        const rawEndDt = parseVnDatetimeInput(end_datetime);
        if (rawStartDt?.invalid || rawEndDt?.invalid) {
            const error = new Error('Thời gian bắt đầu hoặc kết thúc đơn từ không hợp lệ!');
            error.statusCode = 400;
            throw error;
        }

        const requestedShiftScope = normalizeShiftScopeInput(shift_scope);
        const reqCategory = classifyRequestCategory(cleanType, shift_scope);

        if (reqCategory !== 'SALARY_ADVANCE' && rawStartDt?.hasExplicitTime && rawEndDt?.hasExplicitTime) {
            if (rawEndDt.epochMs <= rawStartDt.epochMs) {
                const error = new Error('Thời gian kết thúc phải lớn hơn thời gian bắt đầu!');
                error.statusCode = 400;
                throw error;
            }
        }

        const startIso = rawStartDt?.isoDate || normalizeIsoDate(from_date || request_date);
        const endIso = rawEndDt?.isoDate || normalizeIsoDate(to_date || from_date || request_date) || startIso;
        if (!startIso || !endIso) {
            const error = new Error('Ngày nộp đơn không hợp lệ (định dạng chuẩn YYYY-MM-DD)!');
            error.statusCode = 400;
            throw error;
        }

        const datesList = expandDateRange(startIso, endIso);
        if (datesList === null) {
            const error = new Error('Khoảng ngày xin nghỉ trong một đơn không được vượt quá 31 ngày!');
            error.statusCode = 400;
            throw error;
        }
        if (datesList.length === 0) {
            const error = new Error('Ngày kết thúc phải lớn hơn hoặc bằng ngày bắt đầu!');
            error.statusCode = 400;
            throw error;
        }

        const cleanReason = String(reason || '').trim().slice(0, 1000);
        const parsedAdvanceAmount = reqCategory === 'SALARY_ADVANCE' ? Math.round(Number(advance_amount) || 0) : 0;

        const allowedModes = ['CHECK_IN', 'CHECK_OUT', 'BOTH', 'SHIFT_CHANGE'];
        const rawMode = correction_mode ? String(correction_mode).trim().toUpperCase() : null;
        const cleanCorrectionMode = (reqCategory === 'ATTENDANCE_COMPENSATION' && rawMode && allowedModes.includes(rawMode))
            ? rawMode
            : null;
        const inputCheckIn = normalizeOptionalReqTime(check_in_time);
        const inputCheckOut = normalizeOptionalReqTime(check_out_time);

        if (
            reqCategory === 'ATTENDANCE_COMPENSATION' &&
            cleanCorrectionMode === 'BOTH' &&
            startIso === endIso &&
            inputCheckIn &&
            inputCheckOut &&
            parseTimeToMinutes(inputCheckOut, 0) <= parseTimeToMinutes(inputCheckIn, 0)
        ) {
            const error = new Error('Giờ ra phải lớn hơn giờ vào!');
            error.statusCode = 400;
            throw error;
        }

        const cleanEvidenceImageInput = validateMediaReference(evidence_image, {
            maxInlineBytes: 185 * 1024,
            allowNull: true
        });
        if (reqCategory === 'SALARY_ADVANCE') {
            if (!Number.isFinite(parsedAdvanceAmount) || parsedAdvanceAmount < 10000 || parsedAdvanceAmount > 500000000) {
                const error = new Error('Vui lòng nhập số tiền xin ứng lương hợp lệ (tối thiểu 10.000 đ)!');
                error.statusCode = 400;
                throw error;
            }
            datesList.splice(1);
        }

        const effectiveEndIso = reqCategory === 'SALARY_ADVANCE' ? startIso : endIso;
        const impactedDates = computeImpactedDates(startIso, effectiveEndIso, reqCategory);

        // Kiểm tra kỳ công đã khóa cho từng tháng trong khoảng ngày đơn
        const checkedMonths = new Set();
        for (const iso of (reqCategory === 'SALARY_ADVANCE' ? [startIso] : datesList)) {
            const [yStr, mStr] = iso.split('-');
            const ymKey = `${yStr}-${mStr}`;
            if (!checkedMonths.has(ymKey)) {
                checkedMonths.add(ymKey);
                const isLocked = await attendanceService.isPeriodLocked(Number(mStr), Number(yStr));
                if (isLocked) {
                    const error = new Error(`Kỳ công Tháng ${Number(mStr)}/${yStr} đã bị KHÓA SỔ. Không thể gửi đơn vào tháng đã khóa!`);
                    error.statusCode = 400;
                    error.code = 'PERIOD_LOCKED';
                    throw error;
                }
            }
        }

        const schedule = await fetchCompanySchedule(query);

        // Chuẩn hóa hoặc tổng hợp start_datetime & end_datetime theo múi giờ +07:00
        let startDatetimeVal = null;
        let endDatetimeVal = null;
        let startTimeStr = schedule.workStartHHMMSS;
        let endTimeStr = schedule.workEndHHMMSS;
        let cleanCheckIn = null;
        let cleanCheckOut = null;

        if (reqCategory === 'SALARY_ADVANCE') {
            startTimeStr = rawStartDt?.timeStr || schedule.workStartHHMMSS;
            endTimeStr = rawEndDt?.timeStr || schedule.workEndHHMMSS;
            startDatetimeVal = formatDbDatetimeVn(startIso, startTimeStr);
            endDatetimeVal = formatDbDatetimeVn(startIso, endTimeStr);
        } else {
            if (reqCategory === 'ATTENDANCE_COMPENSATION') {
                let existingAtt = null;
                if (!rawStartDt?.hasExplicitTime || !rawEndDt?.hasExplicitTime) {
                    const existingAttRows = await query(
                        'SELECT check_in_time, check_out_time FROM attendance_logs WHERE employee_id = ? AND record_date = ? LIMIT 1',
                        [targetId, startIso]
                    ).catch(() => []);
                    existingAtt = existingAttRows?.[0] || null;
                }
                const existingIn = formatTimeHHMMSS(existingAtt?.check_in_time, null);
                const existingOut = formatTimeHHMMSS(existingAtt?.check_out_time, null);

                if (cleanCorrectionMode === 'CHECK_OUT' || (!cleanCorrectionMode && inputCheckOut && !inputCheckIn)) {
                    endTimeStr = rawEndDt?.timeStr || inputCheckOut || existingOut || schedule.workEndHHMMSS;
                    startTimeStr = rawStartDt?.timeStr || inputCheckIn || existingIn || schedule.workStartHHMMSS;
                    if (!rawStartDt?.hasExplicitTime && parseTimeToMinutes(startTimeStr, 0) >= parseTimeToMinutes(endTimeStr, 0)) {
                        const eMins = parseTimeToMinutes(endTimeStr, 1050);
                        startTimeStr = minutesToHHMMSS(Math.max(0, eMins - 60));
                    }
                    cleanCheckIn = inputCheckIn || null;
                    cleanCheckOut = inputCheckOut || endTimeStr;
                } else if (cleanCorrectionMode === 'CHECK_IN') {
                    startTimeStr = rawStartDt?.timeStr || inputCheckIn || schedule.workStartHHMMSS;
                    endTimeStr = rawEndDt?.timeStr || inputCheckOut || existingOut || schedule.workEndHHMMSS;
                    if (!rawEndDt?.hasExplicitTime && parseTimeToMinutes(endTimeStr, 0) <= parseTimeToMinutes(startTimeStr, 0)) {
                        const sMins = parseTimeToMinutes(startTimeStr, 480);
                        endTimeStr = minutesToHHMMSS(Math.min(23 * 60 + 59, sMins + 240));
                    }
                    cleanCheckIn = inputCheckIn || startTimeStr;
                    cleanCheckOut = inputCheckOut || null;
                } else {
                    startTimeStr = rawStartDt?.timeStr || inputCheckIn || schedule.workStartHHMMSS;
                    endTimeStr = rawEndDt?.timeStr || inputCheckOut || schedule.workEndHHMMSS;
                    cleanCheckIn = inputCheckIn || startTimeStr;
                    cleanCheckOut = inputCheckOut || endTimeStr;
                }
            } else if (reqCategory === 'LATE_EARLY') {
                if (rawStartDt?.hasExplicitTime && rawEndDt?.hasExplicitTime) {
                    startTimeStr = rawStartDt.timeStr;
                    endTimeStr = rawEndDt.timeStr;
                } else if (rawStartDt?.hasExplicitTime && !rawEndDt?.hasExplicitTime) {
                    startTimeStr = rawStartDt.timeStr;
                    endTimeStr = inputCheckOut || schedule.workEndHHMMSS;
                } else if (!rawStartDt?.hasExplicitTime && rawEndDt?.hasExplicitTime) {
                    startTimeStr = inputCheckIn || schedule.workStartHHMMSS;
                    endTimeStr = rawEndDt.timeStr;
                } else if (inputCheckIn && !inputCheckOut) {
                    startTimeStr = schedule.workStartHHMMSS;
                    endTimeStr = inputCheckIn;
                } else if (inputCheckOut && !inputCheckIn) {
                    startTimeStr = inputCheckOut;
                    endTimeStr = schedule.workEndHHMMSS;
                } else {
                    startTimeStr = inputCheckIn || schedule.workStartHHMMSS;
                    endTimeStr = inputCheckOut || minutesToHHMMSS(parseTimeToMinutes(startTimeStr, 480) + 60);
                }
                cleanCheckIn = inputCheckIn || null;
                cleanCheckOut = inputCheckOut || null;
            } else if (reqCategory === 'OVERTIME') {
                const otParsed = Number(ot_hours);
                const reasonMatch = cleanReason.match(/(\d+(?:\.\d+)?)\s*(?:giờ|h\b)/i);
                const fallbackOtHrs = Number.isFinite(otParsed) && otParsed > 0
                    ? Math.min(12, otParsed)
                    : (reasonMatch ? Math.min(12, Math.max(0.5, Number(reasonMatch[1]))) : 4);
                startTimeStr = rawStartDt?.timeStr || schedule.workEndHHMMSS;
                if (rawEndDt?.hasExplicitTime) {
                    endTimeStr = rawEndDt.timeStr;
                } else {
                    const sMins = parseTimeToMinutes(startTimeStr, 1050);
                    endTimeStr = minutesToHHMMSS(Math.min(23 * 60 + 59, sMins + Math.round(fallbackOtHrs * 60)));
                }
            } else {
                const combinedHint = `${cleanType} ${cleanReason}`.toLowerCase();
                const isHalfHint = combinedHint.includes('0.5') || combinedHint.includes('nửa ngày') || combinedHint.includes('buổi sáng') || combinedHint.includes('buổi chiều');
                const isAftHint = combinedHint.includes('chiều');
                let defaultStart = schedule.workStartHHMMSS;
                let defaultEnd = schedule.workEndHHMMSS;
                if (requestedShiftScope === 'MORNING' || (!requestedShiftScope && isHalfHint && !isAftHint)) {
                    defaultStart = schedule.workStartHHMMSS;
                    defaultEnd = schedule.lunchStartHHMMSS;
                } else if (requestedShiftScope === 'AFTERNOON' || (!requestedShiftScope && isHalfHint && isAftHint)) {
                    defaultStart = schedule.lunchEndHHMMSS;
                    defaultEnd = schedule.workEndHHMMSS;
                }
                startTimeStr = rawStartDt?.timeStr || defaultStart;
                endTimeStr = rawEndDt?.timeStr || defaultEnd;
            }

            const startEpoch = new Date(`${startIso}T${startTimeStr}+07:00`).getTime();
            const endEpoch = new Date(`${effectiveEndIso}T${endTimeStr}+07:00`).getTime();
            if (endEpoch <= startEpoch) {
                const error = new Error('Thời gian kết thúc phải lớn hơn thời gian bắt đầu!');
                error.statusCode = 400;
                throw error;
            }

            startDatetimeVal = formatDbDatetimeVn(startIso, startTimeStr);
            endDatetimeVal = formatDbDatetimeVn(effectiveEndIso, endTimeStr);
        }

        const metrics = computeRequestMetrics({
            reqCategory,
            startIso,
            endIso: effectiveEndIso,
            impactedDates,
            startTimeStr,
            endTimeStr,
            requestedShiftScope,
            otHoursInput: ot_hours,
            reason: cleanReason,
            hasExplicitTimes: Boolean(rawStartDt?.hasExplicitTime && rawEndDt?.hasExplicitTime),
            cs: schedule
        });

        const candidateStartMs = startDatetimeVal ? new Date(startDatetimeVal.replace(' ', 'T') + '+07:00').getTime() : null;
        const candidateEndMs = endDatetimeVal ? new Date(endDatetimeVal.replace(' ', 'T') + '+07:00').getTime() : null;

        // V72: Kiểm tra trước trạng thái tài khoản, trùng giờ & hạn mức phép TRƯỚC KHI upload lên Cloudinary
        const hasStagedFiles = Array.isArray(stagedFiles) && stagedFiles.length > 0;
        if (hasStagedFiles) {
            const preEmpRows = await query(
                'SELECT ho_ten, is_locked, status FROM employees WHERE ma_nv = ? LIMIT 1',
                [targetId]
            );
            if (!preEmpRows || preEmpRows.length === 0) {
                const error = new Error(`Không tìm thấy nhân viên ${targetId}!`);
                error.statusCode = 404;
                throw error;
            }
            const preEmp = preEmpRows[0];
            if (preEmp.status === 'inactive' || preEmp.is_locked === 1 || preEmp.is_locked === true) {
                const error = new Error(`Tài khoản nhân viên ${targetId} đang bị TẠM KHÓA. Không thể tạo đơn!`);
                error.statusCode = 403;
                throw error;
            }

            const preOverlaps = await query(
                `SELECT id, request_type, status, shift_scope, estimated_units,
                        DATE_FORMAT(request_date, '%Y-%m-%d') as req_date,
                        DATE_FORMAT(start_datetime, '%Y-%m-%d %H:%i:%s') as start_datetime_str,
                        DATE_FORMAT(end_datetime, '%Y-%m-%d %H:%i:%s') as end_datetime_str
                 FROM requests
                 WHERE employee_id = ?
                   AND status IN ('pending', 'approved')
                   AND (
                       (start_datetime IS NOT NULL AND end_datetime IS NOT NULL AND start_datetime <= ? AND end_datetime >= ?)
                       OR (request_date >= ? AND request_date <= ?)
                   )`,
                [targetId, `${effectiveEndIso} 23:59:59`, `${startIso} 00:00:00`, startIso, effectiveEndIso]
            );
            for (const row of preOverlaps || []) {
                const existingCat = classifyRequestCategory(row.request_type, row.shift_scope);
                const isAdvanceDuplicate =
                    reqCategory === 'SALARY_ADVANCE' &&
                    existingCat === 'SALARY_ADVANCE' &&
                    row.req_date === startIso &&
                    String(row.status || '').toLowerCase() === 'pending';

                let hasTimeOverlap = true;
                if (reqCategory !== 'SALARY_ADVANCE' && candidateStartMs !== null && candidateEndMs !== null) {
                    const exRange = resolveRowWindowEpochRange(row, schedule);
                    if (exRange) {
                        hasTimeOverlap = candidateStartMs < exRange.endMs && exRange.startMs < candidateEndMs;
                    }
                }
                const isRegularConflict =
                    reqCategory !== 'SALARY_ADVANCE' &&
                    hasTimeOverlap &&
                    (existingCat === reqCategory ||
                        (reqCategory === 'OTHER' && String(row.request_type || '').toLowerCase() === cleanType.toLowerCase()));
                if (isAdvanceDuplicate || isRegularConflict) {
                    const error = new Error(
                        isAdvanceDuplicate
                            ? 'Bạn đang có một đơn xin ứng lương ngày này chờ duyệt, vui lòng chờ xử lý trước khi gửi thêm!'
                            : 'Bạn đã có đơn trùng khung thời gian này đang chờ duyệt hoặc đã được duyệt, không thể gửi trùng!'
                    );
                    error.statusCode = 409;
                    error.code = 'DUPLICATE_REQUEST';
                    throw error;
                }
            }

            if (isPaidLeaveRequestType(cleanType)) {
                const { leaveQuotaMode, monthlyQuota } = await getLeaveQuotaConfig(query);
                if (leaveQuotaMode === 'ANNUAL_POOL') {
                    const unitsByYear = new Map();
                    for (const iso of impactedDates) {
                        const yNum = Number(iso.slice(0, 4));
                        const dateInfo = metrics.perDateUnits.get(iso);
                        const dayUnit = dateInfo ? dateInfo.unit : 1;
                        unitsByYear.set(yNum, (unitsByYear.get(yNum) || 0) + dayUnit);
                    }
                    for (const [yNum, addUnits] of unitsByYear.entries()) {
                        const usage = await getAnnualPaidLeaveUsage(query, targetId, yNum, { lockRows: false, cs: schedule });
                        if (usage.committedCount >= usage.annualQuota - 1e-6 || (usage.committedCount + addUnits) > usage.annualQuota + 1e-6) {
                            const error = new Error(
                                `Bạn đã dùng hết quỹ phép năm ${yNum} (${usage.annualQuota} ngày). Vui lòng chọn Nghỉ không lương nếu cần nghỉ thêm.`
                            );
                            error.statusCode = 400;
                            error.code = 'ANNUAL_PAID_LEAVE_EXCEEDED';
                            throw error;
                        }
                    }
                } else {
                    const unitsByMonth = new Map();
                    for (const iso of impactedDates) {
                        const [yStr, mStr] = iso.split('-');
                        const ymKey = `${yStr}-${mStr}`;
                        const dateInfo = metrics.perDateUnits.get(iso);
                        const dayUnit = dateInfo ? dateInfo.unit : 1;
                        if (!unitsByMonth.has(ymKey)) {
                            unitsByMonth.set(ymKey, { y: Number(yStr), m: Number(mStr), addUnits: 0 });
                        }
                        unitsByMonth.get(ymKey).addUnits += dayUnit;
                    }
                    for (const { y, m, addUnits } of unitsByMonth.values()) {
                        const usage = await getMonthlyPaidLeaveUsage(query, targetId, m, y, { lockRows: false, cs: schedule });
                        if (usage.committedCount >= monthlyQuota - 1e-6 || (usage.committedCount + addUnits) > monthlyQuota + 1e-6) {
                            const error = new Error(
                                `Bạn đã dùng hết ${monthlyQuota} lượt nghỉ có lương trong tháng ${m}/${y}. Vui lòng chọn Nghỉ không lương nếu cần nghỉ thêm.`
                            );
                            error.statusCode = 400;
                            error.code = 'MONTHLY_PAID_LEAVE_EXCEEDED';
                            throw error;
                        }
                    }
                }
            }
        }

        // Upload tệp đính kèm lên Cloudinary CHỈ SAU KHI toàn bộ validation đã hợp lệ
        let cleanEvidenceImage = cleanEvidenceImageInput;
        let uploadedMediaResult = null;
        const cloudinaryService = require('./cloudinaryService');
        if (hasStagedFiles && !cleanEvidenceImage) {
            const defaultCat =
                reqCategory === 'ATTENDANCE_COMPENSATION'
                    ? (cleanCorrectionMode === 'SHIFT_CHANGE' ? 'shift_change_evidence' : 'attendance_adjustment')
                    : reqCategory === 'OVERTIME'
                        ? 'overtime_evidence'
                        : reqCategory === 'BUSINESS_TRIP'
                            ? 'business_trip_document'
                            : ['PAID_LEAVE', 'KP_LEAVE', 'SICK_LEAVE'].includes(reqCategory)
                                ? 'leave_evidence'
                                : 'employee_attachment';

            uploadedMediaResult = await cloudinaryService.uploadFilesPipeline({
                files: stagedFiles,
                rawBodyParams: uploadMeta?.rawBodyParams || {},
                category: media_category || defaultCat,
                referenceDate: startIso,
                targetEmployeeId: targetId,
                currentUser: current_user,
                ipAddress: uploadMeta?.ipAddress || '',
                deviceId: uploadMeta?.deviceId || '',
                userAgent: uploadMeta?.userAgent || ''
            });
            cleanEvidenceImage = uploadedMediaResult?.primary?.url || null;
        }

        let txResult;
        try {
            txResult = await withTransaction(async (txQuery) => {
            // Khóa dòng nhân viên để serialize mọi request tạo đơn đồng thời của cùng 1 người
            const empRows = await txQuery(
                'SELECT ho_ten, is_locked, status FROM employees WHERE ma_nv = ? FOR UPDATE',
                [targetId]
            );
            if (!empRows || empRows.length === 0) {
                const error = new Error(`Không tìm thấy nhân viên ${targetId}!`);
                error.statusCode = 404;
                throw error;
            }
            const emp = empRows[0];
            if (emp.status === 'inactive' || emp.is_locked === 1 || emp.is_locked === true) {
                const error = new Error(`Tài khoản nhân viên ${targetId} đang bị TẠM KHÓA. Không thể tạo đơn!`);
                error.statusCode = 403;
                throw error;
            }

            // Kiểm tra khóa sổ trong transaction (chống race với lock-period)
            for (const ymKey of checkedMonths) {
                const [yStr, mStr] = ymKey.split('-');
                const lockRows = await txQuery(
                    'SELECT is_locked FROM period_locks WHERE month = ? AND year = ? LIMIT 1',
                    [Number(mStr), Number(yStr)]
                );
                if (lockRows && lockRows.length > 0 && Boolean(lockRows[0].is_locked)) {
                    const error = new Error(`Kỳ công Tháng ${Number(mStr)}/${yStr} đã bị KHÓA SỔ. Không thể gửi đơn!`);
                    error.statusCode = 400;
                    error.code = 'PERIOD_LOCKED';
                    throw error;
                }
            }

            // Kiểm tra trùng ngày / chồng lấn khung giờ với các đơn đang pending hoặc approved
            const existingOverlaps = await txQuery(
                `SELECT id, request_type, status, shift_scope, estimated_units,
                        DATE_FORMAT(request_date, '%Y-%m-%d') as req_date,
                        DATE_FORMAT(start_datetime, '%Y-%m-%d %H:%i:%s') as start_datetime_str,
                        DATE_FORMAT(end_datetime, '%Y-%m-%d %H:%i:%s') as end_datetime_str
                 FROM requests
                 WHERE employee_id = ?
                   AND status IN ('pending', 'approved')
                   AND (
                       (start_datetime IS NOT NULL AND end_datetime IS NOT NULL AND start_datetime <= ? AND end_datetime >= ?)
                       OR (request_date >= ? AND request_date <= ?)
                   )
                 FOR UPDATE`,
                [targetId, `${effectiveEndIso} 23:59:59`, `${startIso} 00:00:00`, startIso, effectiveEndIso]
            );

            for (const row of existingOverlaps || []) {
                const existingCat = classifyRequestCategory(row.request_type, row.shift_scope);
                const isAdvanceDuplicate =
                    reqCategory === 'SALARY_ADVANCE' &&
                    existingCat === 'SALARY_ADVANCE' &&
                    row.req_date === startIso &&
                    String(row.status || '').toLowerCase() === 'pending';

                let hasTimeOverlap = true;
                if (reqCategory !== 'SALARY_ADVANCE' && candidateStartMs !== null && candidateEndMs !== null) {
                    const exRange = resolveRowWindowEpochRange(row, schedule);
                    if (exRange) {
                        hasTimeOverlap = candidateStartMs < exRange.endMs && exRange.startMs < candidateEndMs;
                    }
                }

                const isRegularConflict =
                    reqCategory !== 'SALARY_ADVANCE' &&
                    hasTimeOverlap &&
                    (existingCat === reqCategory ||
                        (reqCategory === 'OTHER' && String(row.request_type || '').toLowerCase() === cleanType.toLowerCase()));

                if (isAdvanceDuplicate || isRegularConflict) {
                    const error = new Error(
                        isAdvanceDuplicate
                            ? 'Bạn đang có một đơn xin ứng lương ngày này chờ duyệt, vui lòng chờ xử lý trước khi gửi thêm!'
                            : 'Bạn đã có đơn trùng khung thời gian này đang chờ duyệt hoặc đã được duyệt, không thể gửi trùng!'
                    );
                    error.statusCode = 409;
                    error.code = 'DUPLICATE_REQUEST';
                    throw error;
                }
            }

            // Khóa hạn mức nghỉ có lương (Hỗ trợ cả ANNUAL_POOL 12 ngày/năm chuẩn MISA AMIS & MONTHLY_CAP)
            if (isPaidLeaveRequestType(cleanType)) {
                const { leaveQuotaMode, monthlyQuota } = await getLeaveQuotaConfig(txQuery);
                if (leaveQuotaMode === 'ANNUAL_POOL') {
                    const unitsByYear = new Map();
                    for (const iso of impactedDates) {
                        const yNum = Number(iso.slice(0, 4));
                        const dateInfo = metrics.perDateUnits.get(iso);
                        const dayUnit = dateInfo ? dateInfo.unit : 1;
                        unitsByYear.set(yNum, (unitsByYear.get(yNum) || 0) + dayUnit);
                    }
                    for (const [yNum, addUnits] of unitsByYear.entries()) {
                        const usage = await getAnnualPaidLeaveUsage(txQuery, targetId, yNum, { lockRows: true, cs: schedule });
                        if (usage.committedCount >= usage.annualQuota - 1e-6 || (usage.committedCount + addUnits) > usage.annualQuota + 1e-6) {
                            const error = new Error(
                                `Bạn đã dùng hết quỹ phép năm ${yNum} (${usage.annualQuota} ngày). Vui lòng chọn Nghỉ không lương nếu cần nghỉ thêm.`
                            );
                            error.statusCode = 400;
                            error.code = 'ANNUAL_PAID_LEAVE_EXCEEDED';
                            throw error;
                        }
                    }
                } else {
                    const unitsByMonth = new Map();
                    for (const iso of impactedDates) {
                        const [yStr, mStr] = iso.split('-');
                        const ymKey = `${yStr}-${mStr}`;
                        const dateInfo = metrics.perDateUnits.get(iso);
                        const dayUnit = dateInfo ? dateInfo.unit : 1;
                        if (!unitsByMonth.has(ymKey)) {
                            unitsByMonth.set(ymKey, { y: Number(yStr), m: Number(mStr), addUnits: 0 });
                        }
                        unitsByMonth.get(ymKey).addUnits += dayUnit;
                    }
                    for (const { y, m, addUnits } of unitsByMonth.values()) {
                        const usage = await getMonthlyPaidLeaveUsage(txQuery, targetId, m, y, { lockRows: true, cs: schedule });
                        if (usage.committedCount >= monthlyQuota - 1e-6 || (usage.committedCount + addUnits) > monthlyQuota + 1e-6) {
                            const error = new Error(
                                `Bạn đã dùng hết ${monthlyQuota} lượt nghỉ có lương trong tháng ${m}/${y}. Vui lòng chọn Nghỉ không lương nếu cần nghỉ thêm.`
                            );
                            error.statusCode = 400;
                            error.code = 'MONTHLY_PAID_LEAVE_EXCEEDED';
                            throw error;
                        }
                    }
                }
            }

            // Lưu 1 dòng duy nhất cho mỗi đơn (kể cả đơn nhiều ngày)
            const insertRes = await txQuery(
                `INSERT INTO requests (
                    employee_id, request_type, request_date,
                    start_datetime, end_datetime, estimated_units, estimated_hours, shift_scope,
                    reason, status, advance_amount, correction_mode, check_in_time, check_out_time, evidence_image
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    targetId,
                    cleanType,
                    startIso,
                    startDatetimeVal,
                    endDatetimeVal,
                    metrics.estimatedUnits,
                    metrics.estimatedHours,
                    metrics.shiftScope,
                    cleanReason,
                    'pending',
                    parsedAdvanceAmount,
                    cleanCorrectionMode,
                    cleanCheckIn,
                    cleanCheckOut,
                    cleanEvidenceImage
                ]
            );
            const insertedId = insertRes && insertRes.insertId ? insertRes.insertId : null;
            const insertedIds = insertedId ? [insertedId] : [];

            if (cleanEvidenceImage && insertedId) {
                const mediaLifecycleService = require('./mediaLifecycleService');
                await mediaLifecycleService.bindAssetToEntity({
                    mediaRef: cleanEvidenceImage,
                    entityType: 'request',
                    entityId: String(insertedId),
                    employeeId: targetId,
                    txQuery
                });
            }

            return {
                id: insertedId,
                ids: insertedIds,
                dates: impactedDates,
                impacted_dates: impactedDates,
                start_datetime: startDatetimeVal,
                end_datetime: endDatetimeVal,
                estimated_units: metrics.estimatedUnits,
                estimated_hours: metrics.estimatedHours,
                shift_scope: metrics.shiftScope,
                advance_amount: parsedAdvanceAmount,
                correction_mode: cleanCorrectionMode,
                check_in_time: cleanCheckIn,
                check_out_time: cleanCheckOut,
                employee_name: emp.ho_ten || targetId
            };
        });
        } catch (dbErr) {
            if (uploadedMediaResult?.files?.length > 0) {
                await cloudinaryService.rollbackUploadedAssets(uploadedMediaResult.files);
            }
            throw dbErr;
        }

        if (current_user) {
            await logAuditEvent({
                actor_id: current_user.ma_nv || current_user.username || targetId,
                actor_role: current_user.role || 'worker',
                action: 'CREATE_REQUEST',
                resource: 'requests',
                details: {
                    target_id: targetId,
                    request_type: cleanType,
                    request_date: startIso,
                    start_datetime: startDatetimeVal,
                    end_datetime: endDatetimeVal,
                    estimated_units: metrics.estimatedUnits,
                    days_count: impactedDates.length
                }
            });
        }

        // Gửi thông báo tức thì cho Admin & Kế toán có quyền xem/duyệt đơn (ngoài TX, cô lập lỗi tuyệt đối)
        try {
            await notificationService.notifyRequestCreated({
                requestIds: txResult.ids,
                employeeId: targetId,
                employeeName: txResult.employee_name,
                requestType: cleanType,
                startDatetime: startDatetimeVal,
                endDatetime: endDatetimeVal
            });
        } catch (notifErr) {
            console.error('[RequestService] notifyRequestCreated failed (non-fatal):', notifErr?.code || '', notifErr?.message || notifErr);
        }

        const { employee_name, ...publicData } = txResult;
        return { success: true, data: publicData };
    }

    async updateRequestStatus(reqId, status, current_user = null, reject_reason = null) {
        const normalizedStatus = String(status || '').trim().toLowerCase();
        if (!['approved', 'rejected'].includes(normalizedStatus)) {
            const error = new Error('Trạng thái xử lý đơn không hợp lệ!');
            error.statusCode = 400;
            throw error;
        }

        const actorId = current_user ? (current_user.ma_nv || current_user.username) : null;
        const cleanRejectReason = normalizedStatus === 'rejected' && reject_reason
            ? String(reject_reason).trim().slice(0, 500)
            : null;

        const reqData = await withTransaction(async (txQuery) => {
            const results = await txQuery(
                `SELECT ${REQUEST_LOCK_FIELDS},
                        DATE_FORMAT(r.request_date, '%Y-%m-%d') as request_date_iso,
                        DATE_FORMAT(r.start_datetime, '%Y-%m-%d %H:%i:%s') as start_datetime_str,
                        DATE_FORMAT(r.end_datetime, '%Y-%m-%d %H:%i:%s') as end_datetime_str
                 FROM requests r WHERE r.id = ? FOR UPDATE`,
                [reqId]
            );
            if (!results || results.length === 0) {
                const error = new Error('Không tìm thấy đơn từ yêu cầu!');
                error.statusCode = 404;
                throw error;
            }

            const row = results[0];

            // 1. Ngăn chặn tự phê duyệt hoặc tự từ chối đơn của chính mình (Separation of Duties - case-insensitive)
            const targetEmpUpper = String(row.employee_id || '').trim().toUpperCase();
            const currentMaUpper = current_user?.ma_nv ? String(current_user.ma_nv).trim().toUpperCase() : '';
            const actorUpper = actorId ? String(actorId).trim().toUpperCase() : '';
            const isSelfAction = Boolean(
                targetEmpUpper && (
                    (currentMaUpper && currentMaUpper === targetEmpUpper) ||
                    (actorUpper && actorUpper === targetEmpUpper)
                )
            );
            if (isSelfAction) {
                const error = new Error(
                    normalizedStatus === 'approved'
                        ? 'Theo quy định kiểm soát nội bộ, bạn không thể tự phê duyệt đơn từ của chính mình!'
                        : 'Theo quy định kiểm soát nội bộ, bạn không thể tự từ chối đơn từ của chính mình!'
                );
                error.statusCode = 403;
                throw error;
            }

            // 2. Chống duyệt 2 lần (Double-Approval Guard)
            if (String(row.status || '').toLowerCase() !== 'pending') {
                const error = new Error('Đơn từ này đã được xử lý trước đó. Không thể thao tác lại!');
                error.statusCode = 409;
                error.code = 'ALREADY_PROCESSED';
                throw error;
            }

            const reqCategory = classifyRequestCategory(row.request_type, row.shift_scope);
            const startIso = extractIsoDateStr(row.start_datetime_str || row.start_datetime || row.request_date_iso || row.request_date);
            const endIso = extractIsoDateStr(row.end_datetime_str || row.end_datetime) || startIso;
            const impactedDates = computeImpactedDates(startIso, endIso, reqCategory);
            if (impactedDates.length === 0 && startIso) {
                impactedDates.push(startIso);
            }

            // 3. Kiểm tra khóa sổ kỳ công trên MỌI tháng bị ảnh hưởng
            const checkedMonths = new Set();
            for (const dIso of impactedDates) {
                const [y, m] = dIso.split('-').map(Number);
                const ym = `${y}-${m}`;
                if (!checkedMonths.has(ym)) {
                    checkedMonths.add(ym);
                    const lockRows = await txQuery(
                        'SELECT is_locked FROM period_locks WHERE month = ? AND year = ? LIMIT 1',
                        [m, y]
                    );
                    if (lockRows && lockRows.length > 0 && Boolean(lockRows[0].is_locked)) {
                        const error = new Error(`Kỳ công Tháng ${m}/${y} đã bị KHÓA SỔ. Không thể duyệt đơn làm thay đổi công!`);
                        error.statusCode = 400;
                        error.code = 'PERIOD_LOCKED';
                        throw error;
                    }
                }
            }

            // Khóa hàng nhân viên để serialize phê duyệt đơn và kiểm tra hạn mức phép tháng
            const lockedEmpRows = await txQuery('SELECT ma_nv, ho_ten FROM employees WHERE ma_nv = ? FOR UPDATE', [row.employee_id]);
            const targetEmpName = lockedEmpRows?.[0]?.ho_ten || 'Nhân viên';
            const schedule = await fetchCompanySchedule(txQuery);

            if (normalizedStatus === 'approved' && isPaidLeaveRequestType(row.request_type)) {
                const { leaveQuotaMode, monthlyQuota } = await getLeaveQuotaConfig(txQuery);
                if (leaveQuotaMode === 'ANNUAL_POOL') {
                    const reqUnitsByYear = new Map();
                    for (const ym of checkedMonths) {
                        const [y, m] = ym.split('-').map(Number);
                        const items = computeRequestPaidUnitsInMonth(row, m, y, schedule);
                        const addUnits = items.reduce((sum, it) => sum + it.unit, 0);
                        reqUnitsByYear.set(y, (reqUnitsByYear.get(y) || 0) + addUnits);
                    }
                    for (const [y, addUnits] of reqUnitsByYear.entries()) {
                        const usage = await getAnnualPaidLeaveUsage(txQuery, row.employee_id, y, {
                            lockRows: true,
                            excludeReqId: row.id,
                            cs: schedule
                        });
                        if (usage.approvedCount >= usage.annualQuota - 1e-6 || (usage.approvedCount + addUnits) > usage.annualQuota + 1e-6) {
                            const error = new Error(
                                `${targetEmpName} đã sử dụng hết quỹ phép năm ${y} (${usage.annualQuota} ngày). Chỉ có thể duyệt Nghỉ không lương!`
                            );
                            error.statusCode = 400;
                            error.code = 'ANNUAL_PAID_LEAVE_EXCEEDED';
                            throw error;
                        }
                        await txQuery(
                            `INSERT INTO employee_leave_balances (ma_nv, year, entitled_days, carry_over_days, used_days)
                             VALUES (?, ?, ?, ?, ?)
                             ON DUPLICATE KEY UPDATE used_days = VALUES(used_days)`,
                            [row.employee_id, y, usage.entitledDays, usage.carryOverDays, Number((usage.approvedCount + addUnits).toFixed(2))]
                        ).catch((err) => {
                            logWarning('REQ_LEAVE_BAL_SYNC', 'Failed to update employee_leave_balances used_days', err, { ma_nv: row.employee_id, year: y });
                        });
                    }
                } else {
                    const reqUnitsByMonth = new Map();
                    for (const ym of checkedMonths) {
                        const [y, m] = ym.split('-').map(Number);
                        const items = computeRequestPaidUnitsInMonth(row, m, y, schedule);
                        const addUnits = items.reduce((sum, it) => sum + it.unit, 0);
                        reqUnitsByMonth.set(ym, { y, m, addUnits });
                    }
                    for (const { y, m, addUnits } of reqUnitsByMonth.values()) {
                        const usage = await getMonthlyPaidLeaveUsage(txQuery, row.employee_id, m, y, {
                            lockRows: true,
                            excludeReqId: row.id,
                            cs: schedule
                        });
                        if (usage.approvedCount >= monthlyQuota - 1e-6 || (usage.approvedCount + addUnits) > monthlyQuota + 1e-6) {
                            const error = new Error(
                                `${targetEmpName} đã sử dụng hết ${monthlyQuota} lượt nghỉ có lương trong tháng ${m}/${y}. Chỉ có thể duyệt Nghỉ không lương!`
                            );
                            error.statusCode = 400;
                            error.code = 'MONTHLY_PAID_LEAVE_EXCEEDED';
                            throw error;
                        }
                    }
                }
            }

            const approvedByVal = normalizedStatus === 'approved' ? (actorId || null) : null;
            const updateRes = await txQuery(
                "UPDATE requests SET status = ?, processed_at = NOW(), processed_by = ?, approved_by = ?, reject_reason = ? WHERE id = ? AND status = 'pending'",
                [normalizedStatus, actorId || null, approvedByVal, cleanRejectReason, reqId]
            );
            if (!updateRes || updateRes.affectedRows === 0) {
                const error = new Error('Đơn từ này vừa được xử lý trước đó!');
                error.statusCode = 409;
                error.code = 'ALREADY_PROCESSED';
                throw error;
            }

            const isUnpaidLeave = isUnpaidLeaveRequestType(row.request_type);
            const isSickLeave = isSickLeaveRequestType(row.request_type);
            const isStatutoryLeave = isStatutoryLeaveRequestType(row.request_type);
            const isPaidLeave = isPaidLeaveRequestType(row.request_type);

            if (normalizedStatus === 'approved') {
                if (reqCategory === 'SALARY_ADVANCE') {
                    const [year, month] = startIso.split('-').map(Number);
                    const advAmt = Math.max(0, Math.round(Number(row.advance_amount) || 0));
                    if (advAmt > 0) {
                        const stdDays = getMonthlyStandardWorkdays(month, year);
                        await txQuery(
                            `INSERT INTO attendance (ma_nv, thang, nam, cong_chuan, advance_deduction, adjustment_note)
                             VALUES (?, ?, ?, ?, ?, ?)
                             ON DUPLICATE KEY UPDATE
                                 advance_deduction = COALESCE(advance_deduction, 0) + VALUES(advance_deduction),
                                 adjustment_note = CASE
                                     WHEN adjustment_note IS NULL OR adjustment_note = '' THEN VALUES(adjustment_note)
                                     ELSE CONCAT(LEFT(adjustment_note, 180), '; ', VALUES(adjustment_note))
                                 END`,
                            [row.employee_id, month, year, stdDays, advAmt, `Ứng lương (${startIso}): ${advAmt.toLocaleString('vi-VN')}đ`]
                        );
                    }
                } else if (reqCategory === 'ATTENDANCE_COMPENSATION') {
                    const targetDate = impactedDates[0] || startIso;
                    const mode = String(row.correction_mode || '').toUpperCase();
                    const reqIn = formatTimeHHMMSS(row.check_in_time, null) ||
                        (['CHECK_IN', 'BOTH', 'SHIFT_CHANGE'].includes(mode) ? extractTimeFromDt(row.start_datetime_str || row.start_datetime) : null);
                    const reqOut = formatTimeHHMMSS(row.check_out_time, null) ||
                        (['CHECK_OUT', 'BOTH', 'SHIFT_CHANGE'].includes(mode) ? extractTimeFromDt(row.end_datetime_str || row.end_datetime) : null);

                    const existingRows = await txQuery(
                        'SELECT check_in_time, check_out_time, linked_request_ids FROM attendance_logs WHERE employee_id = ? AND record_date = ? FOR UPDATE',
                        [row.employee_id, targetDate]
                    );
                    const existingAtt = existingRows?.[0] || null;
                    let finalIn = existingAtt?.check_in_time || null;
                    let finalOut = existingAtt?.check_out_time || null;

                    if (mode === 'BOTH' || mode === 'SHIFT_CHANGE') {
                        finalIn = reqIn || finalIn || schedule.workStartHHMMSS;
                        finalOut = reqOut || finalOut || schedule.workEndHHMMSS;
                    } else if (mode === 'CHECK_IN' || (!mode && String(row.request_type || '').toLowerCase().includes('giờ vào'))) {
                        finalIn = reqIn || extractTimeFromDt(row.start_datetime_str || row.start_datetime) || finalIn || schedule.workStartHHMMSS;
                    } else if (mode === 'CHECK_OUT') {
                        // Bảo toàn check_in_time hiện có nếu chỉ bổ sung giờ ra
                        finalOut = reqOut || extractTimeFromDt(row.end_datetime_str || row.end_datetime) || finalOut || schedule.workEndHHMMSS;
                    } else {
                        finalIn = reqIn || finalIn || extractTimeFromDt(row.start_datetime_str || row.start_datetime) || schedule.workStartHHMMSS;
                        finalOut = reqOut || finalOut || extractTimeFromDt(row.end_datetime_str || row.end_datetime) || schedule.workEndHHMMSS;
                    }

                    const mergedLinks = appendLinkedRequestId(existingAtt?.linked_request_ids, row.id);
                    await txQuery(
                        `INSERT INTO attendance_logs (employee_id, record_date, status, check_in_time, check_out_time, linked_request_ids, is_suspicious, is_low_trust)
                         VALUES (?, ?, '1', ?, ?, ?, 0, 0)
                         ON DUPLICATE KEY UPDATE
                            check_in_time = COALESCE(VALUES(check_in_time), check_in_time),
                            check_out_time = COALESCE(VALUES(check_out_time), check_out_time),
                            linked_request_ids = VALUES(linked_request_ids),
                            is_suspicious = 0,
                            is_low_trust = 0`,
                        [row.employee_id, targetDate, finalIn, finalOut, mergedLinks]
                    );

                    await attendanceService.recalculateAttendanceRowWithApprovedRequests(
                        row.employee_id,
                        targetDate,
                        { txQuery, currentUser: current_user }
                    );

                    // Đảm bảo linked_request_ids luôn chứa row.id ngay cả với alias bổ sung chưa nằm trong engine
                    const afterRows = await txQuery(
                        'SELECT linked_request_ids FROM attendance_logs WHERE employee_id = ? AND record_date = ? LIMIT 1',
                        [row.employee_id, targetDate]
                    );
                    if (afterRows?.[0]) {
                        const ensuredLinks = appendLinkedRequestId(afterRows[0].linked_request_ids, row.id);
                        if (ensuredLinks !== afterRows[0].linked_request_ids) {
                            await txQuery(
                                'UPDATE attendance_logs SET linked_request_ids = ? WHERE employee_id = ? AND record_date = ?',
                                [ensuredLinks, row.employee_id, targetDate]
                            );
                        }
                    }
                } else if (reqCategory === 'BUSINESS_TRIP') {
                    const scopeUpper = normalizeShiftScopeInput(row.shift_scope);
                    const isHalfTrip = scopeUpper === 'MORNING' || scopeUpper === 'AFTERNOON';
                    for (const dateIso of impactedDates) {
                        const attRows = await txQuery(
                            'SELECT status, check_in_time, check_out_time, linked_request_ids FROM attendance_logs WHERE employee_id = ? AND record_date = ? FOR UPDATE',
                            [row.employee_id, dateIso]
                        );
                        const existingAtt = attRows?.[0] || null;
                        const mergedLinks = appendLinkedRequestId(existingAtt?.linked_request_ids, row.id);

                        if (isHalfTrip && existingAtt && (existingAtt.check_in_time || existingAtt.check_out_time)) {
                            await attendanceService.recalculateAttendanceRowWithApprovedRequests(
                                row.employee_id,
                                dateIso,
                                { txQuery, currentUser: current_user }
                            );
                            await txQuery(
                                `UPDATE attendance_logs
                                 SET work_location_type = 'FIELD_WORK',
                                     field_note = COALESCE(NULLIF(?, ''), field_note),
                                     location_name = COALESCE(NULLIF(location_name, ''), 'Đi công tác (Đơn đã duyệt)'),
                                     linked_request_ids = ?,
                                     is_suspicious = 0,
                                     is_low_trust = 0
                                 WHERE employee_id = ? AND record_date = ?`,
                                [String(row.reason || '').slice(0, 350), mergedLinks, row.employee_id, dateIso]
                            );
                        } else if (isHalfTrip) {
                            // V78 FIX (TC-20): Công tác nửa buổi khi chưa có chấm công buổi còn lại CHỈ ghi nhận 0.5 công (không tặng 1.0!)
                            await txQuery(
                                `INSERT INTO attendance_logs (
                                    employee_id, record_date, status, work_credit, duration_status, work_location_type,
                                    field_note, location_name, late_minutes, early_leave_minutes,
                                    linked_request_ids, is_suspicious, is_low_trust
                                 ) VALUES (?, ?, '0.5', 0.50, 'APPROVED_BUSINESS_TRIP', 'FIELD_WORK', ?, 'Đi công tác nửa buổi (Đơn đã duyệt)', 0, 0, ?, 0, 0)
                                 ON DUPLICATE KEY UPDATE
                                    status = CASE WHEN status IN ('1', '1/OT', 'P', 'L') THEN status ELSE '0.5' END,
                                    work_credit = GREATEST(COALESCE(work_credit, 0), 0.50),
                                    work_location_type = 'FIELD_WORK',
                                    field_note = COALESCE(NULLIF(?, ''), field_note),
                                    location_name = COALESCE(NULLIF(location_name, ''), 'Đi công tác nửa buổi (Đơn đã duyệt)'),
                                    linked_request_ids = VALUES(linked_request_ids),
                                    is_suspicious = 0,
                                    is_low_trust = 0`,
                                [
                                    row.employee_id,
                                    dateIso,
                                    String(row.reason || 'Đi công tác nửa buổi').slice(0, 350),
                                    mergedLinks,
                                    String(row.reason || '').slice(0, 350)
                                ]
                            );
                        } else {
                            await txQuery(
                                `INSERT INTO attendance_logs (
                                    employee_id, record_date, status, work_credit, work_location_type,
                                    field_note, location_name, late_minutes, early_leave_minutes,
                                    linked_request_ids, is_suspicious, is_low_trust
                                 ) VALUES (?, ?, '1', 1, 'FIELD_WORK', ?, 'Đi công tác (Đơn đã duyệt)', 0, 0, ?, 0, 0)
                                 ON DUPLICATE KEY UPDATE
                                    status = CASE WHEN status IN ('1/OT', 'P', 'L') THEN status ELSE '1' END,
                                    work_credit = GREATEST(COALESCE(work_credit, 0), 1),
                                    work_location_type = 'FIELD_WORK',
                                    field_note = COALESCE(NULLIF(?, ''), field_note),
                                    location_name = COALESCE(NULLIF(location_name, ''), 'Đi công tác (Đơn đã duyệt)'),
                                    late_minutes = 0,
                                    early_leave_minutes = 0,
                                    linked_request_ids = VALUES(linked_request_ids),
                                    is_suspicious = 0,
                                    is_low_trust = 0`,
                                [
                                    row.employee_id,
                                    dateIso,
                                    String(row.reason || 'Đi công tác').slice(0, 350),
                                    mergedLinks,
                                    String(row.reason || '').slice(0, 350)
                                ]
                            );
                        }
                    }
                } else if (reqCategory === 'OVERTIME') {
                    const estHrs = Number(row.estimated_hours);
                    const otMatch = String(row.reason || '').match(/(\d+(?:\.\d+)?)\s*(?:giờ|h\b)/i);
                    const approvedOtHours = Number.isFinite(estHrs) && estHrs > 0
                        ? Math.min(12, Math.max(0.5, estHrs))
                        : (otMatch ? Math.min(12, Math.max(0.5, Number(otMatch[1]))) : 4);

                    for (const dateIso of impactedDates) {
                        await txQuery(
                            `INSERT INTO ot_registrations (employee_id, work_date, expected_hours, reason, approved_by, status)
                             VALUES (?, ?, ?, ?, ?, 'approved')
                             ON DUPLICATE KEY UPDATE status = 'approved', expected_hours = GREATEST(expected_hours, VALUES(expected_hours)), approved_by = VALUES(approved_by)`,
                            [row.employee_id, dateIso, approvedOtHours, row.reason || 'Duyệt từ đơn tăng ca', actorId || 'admin']
                        );

                        const logRes = await txQuery(
                            'SELECT status, check_in_time, check_out_time, linked_request_ids FROM attendance_logs WHERE employee_id = ? AND record_date = ? FOR UPDATE',
                            [row.employee_id, dateIso]
                        );
                        const existingAtt = logRes?.[0] || null;
                        // V78 P0 FIX (TC-28): CHỈ tính lại attendance_logs khi ĐÃ có dữ liệu chấm công thực tế!
                        // Tuyệt đối KHÔNG chèn sẵn status='OT' khi nhân viên chưa chấm công (gây khóa check-in & trả tiền OT ma!).
                        if (existingAtt && (existingAtt.check_in_time || existingAtt.check_out_time)) {
                            await attendanceService.recalculateAttendanceRowWithApprovedRequests(
                                row.employee_id,
                                dateIso,
                                { txQuery, currentUser: current_user }
                            );
                        }
                    }
                } else if (reqCategory === 'LATE_EARLY') {
                    for (const dateIso of impactedDates) {
                        const attRows = await txQuery(
                            'SELECT check_in_time, check_out_time, shift_type, linked_request_ids FROM attendance_logs WHERE employee_id = ? AND record_date = ? FOR UPDATE',
                            [row.employee_id, dateIso]
                        );
                        const existingAtt = attRows?.[0] || null;
                        if (!existingAtt) continue;

                        if (existingAtt.check_in_time || existingAtt.check_out_time) {
                            await attendanceService.recalculateAttendanceRowWithApprovedRequests(
                                row.employee_id,
                                dateIso,
                                { txQuery, currentUser: current_user }
                            );
                            // Nếu alias (vd XIN_DI_MUON, VE_SOM) chưa được misaWorkdayEngine nhận diện trực tiếp -> miễn trừ trực tiếp bằng misaWorkdayEngine
                            if (classifyEngineRequestType(row.request_type, row.shift_scope) !== 'LATE_EARLY' && existingAtt.check_in_time) {
                                const wsMins = parseTimeToMinutes(schedule.workStartHHMMSS, 480);
                                const weMins = parseTimeToMinutes(schedule.workEndHHMMSS, 1050);
                                const wStart = parseTimeToMinutes(extractTimeFromDt(row.start_datetime_str || row.start_datetime), wsMins);
                                const wEnd = parseTimeToMinutes(extractTimeFromDt(row.end_datetime_str || row.end_datetime), weMins);
                                const waivers = wEnd > wStart ? [{ startMins: wStart, endMins: wEnd, type: 'LATE_EARLY', request_id: row.id }] : [];
                                const grace = Math.max(0, Number(schedule.grace_period_minutes ?? 15) || 0);
                                const lateEarly = computeLateAndEarlyMinutes({
                                    checkInTime: existingAtt.check_in_time,
                                    checkOutTime: existingAtt.check_out_time,
                                    morningStartStr: schedule.workStartHHMMSS.slice(0, 5),
                                    morningEndStr: schedule.lunchStartHHMMSS.slice(0, 5),
                                    afternoonStartStr: schedule.lunchEndHHMMSS.slice(0, 5),
                                    afternoonEndStr: schedule.workEndHHMMSS.slice(0, 5),
                                    shiftCode: existingAtt.shift_type || 'FULL_DAY',
                                    graceMinutes: grace,
                                    approvedWaiverWindows: waivers
                                });
                                await txQuery(
                                    `UPDATE attendance_logs
                                     SET late_minutes = LEAST(COALESCE(late_minutes, ?), ?),
                                         early_leave_minutes = LEAST(COALESCE(early_leave_minutes, ?), ?),
                                         linked_request_ids = ?
                                     WHERE employee_id = ? AND record_date = ?`,
                                    [
                                        lateEarly.late_minutes,
                                        lateEarly.late_minutes,
                                        lateEarly.early_leave_minutes,
                                        lateEarly.early_leave_minutes,
                                        appendLinkedRequestId(existingAtt.linked_request_ids, row.id),
                                        row.employee_id,
                                        dateIso
                                    ]
                                );
                            }
                        } else {
                            await txQuery(
                                'UPDATE attendance_logs SET linked_request_ids = ? WHERE employee_id = ? AND record_date = ?',
                                [appendLinkedRequestId(existingAtt.linked_request_ids, row.id), row.employee_id, dateIso]
                            );
                        }
                    }
                } else if (isStatutoryLeave) {
                    // Điều 115 BLLĐ 2019: Nghỉ việc riêng hưởng nguyên lương (Cưới/Tang) -> status='VR', 1.0 công, KHÔNG trừ phép năm
                    for (const dateIso of impactedDates) {
                        const attRows = await txQuery(
                            'SELECT linked_request_ids FROM attendance_logs WHERE employee_id = ? AND record_date = ? FOR UPDATE',
                            [row.employee_id, dateIso]
                        );
                        const mergedLinks = appendLinkedRequestId(attRows?.[0]?.linked_request_ids, row.id);
                        await txQuery(
                            `INSERT INTO attendance_logs (employee_id, record_date, status, work_credit, duration_status, late_minutes, early_leave_minutes, linked_request_ids)
                             VALUES (?, ?, 'VR', 1.00, 'APPROVED_STATUTORY_LEAVE', 0, 0, ?)
                             ON DUPLICATE KEY UPDATE status = 'VR', work_credit = 1.00, duration_status = 'APPROVED_STATUTORY_LEAVE', late_minutes = 0, early_leave_minutes = 0, linked_request_ids = VALUES(linked_request_ids)`,
                            [row.employee_id, dateIso, mergedLinks]
                        );
                    }
                } else if (isSickLeave) {
                    const rawTypeUp = String(row.request_type || '').trim().toUpperCase();
                    const sickCode = (rawTypeUp === 'TS' || rawTypeUp === 'MATERNITY' || String(row.request_type || '').toLowerCase().includes('thai'))
                        ? 'TS'
                        : 'OM';
                    for (const dateIso of impactedDates) {
                        const attRows = await txQuery(
                            'SELECT status, check_in_time, check_out_time, linked_request_ids FROM attendance_logs WHERE employee_id = ? AND record_date = ? FOR UPDATE',
                            [row.employee_id, dateIso]
                        );
                        const existingAtt = attRows?.[0] || null;
                        const mergedLinks = appendLinkedRequestId(existingAtt?.linked_request_ids, row.id);
                        const stUpper = String(existingAtt?.status || '').toUpperCase();
                        if (existingAtt && (existingAtt.check_in_time || existingAtt.check_out_time) && ['1', '1/OT', 'OT', 'P', 'L', 'VR'].includes(stUpper)) {
                            await txQuery(
                                'UPDATE attendance_logs SET linked_request_ids = ? WHERE employee_id = ? AND record_date = ?',
                                [mergedLinks, row.employee_id, dateIso]
                            );
                        } else {
                            await txQuery(
                                `INSERT INTO attendance_logs (employee_id, record_date, status, work_credit, duration_status, late_minutes, early_leave_minutes, linked_request_ids)
                                 VALUES (?, ?, ?, 0, 'APPROVED_SICK_LEAVE', 0, 0, ?)
                                 ON DUPLICATE KEY UPDATE status = VALUES(status), work_credit = 0, duration_status = 'APPROVED_SICK_LEAVE', late_minutes = 0, early_leave_minutes = 0, linked_request_ids = VALUES(linked_request_ids)`,
                                [row.employee_id, dateIso, sickCode, mergedLinks]
                            );
                        }
                    }
                } else if (isUnpaidLeave) {
                    for (const dateIso of impactedDates) {
                        const attRows = await txQuery(
                            'SELECT status, check_in_time, check_out_time, work_credit, linked_request_ids FROM attendance_logs WHERE employee_id = ? AND record_date = ? FOR UPDATE',
                            [row.employee_id, dateIso]
                        );
                        const existingAtt = attRows?.[0] || null;
                        const mergedLinks = appendLinkedRequestId(existingAtt?.linked_request_ids, row.id);
                        const dateItems = computeRequestPaidUnitsInMonth(row, Number(dateIso.split('-')[1]), Number(dateIso.split('-')[0]), schedule);
                        const dayUnit = dateItems.find((x) => x.iso === dateIso)?.unit ?? (Number(row.estimated_units) || 1);
                        const isHalfDayUnpaid = dayUnit > 0 && dayUnit < 1;

                        if (isHalfDayUnpaid) {
                            if (existingAtt && (existingAtt.check_in_time || existingAtt.check_out_time)) {
                                await attendanceService.recalculateAttendanceRowWithApprovedRequests(
                                    row.employee_id,
                                    dateIso,
                                    { txQuery, currentUser: current_user }
                                );
                            } else {
                                await txQuery(
                                    `INSERT INTO attendance_logs (employee_id, record_date, status, work_credit, duration_status, linked_request_ids)
                                     VALUES (?, ?, 'KP', 0, 'APPROVED_UNPAID_HALF', ?)
                                     ON DUPLICATE KEY UPDATE
                                        status = CASE
                                            WHEN check_in_time IS NOT NULL AND check_out_time IS NOT NULL AND status IN ('0.5', '1', '1/OT') THEN status
                                            ELSE 'KP'
                                        END,
                                        work_credit = CASE
                                            WHEN check_in_time IS NOT NULL AND check_out_time IS NOT NULL AND COALESCE(work_credit, 0) > 0 THEN work_credit
                                            ELSE 0
                                        END,
                                        duration_status = CASE
                                            WHEN check_in_time IS NOT NULL AND check_out_time IS NOT NULL AND COALESCE(work_credit, 0) > 0 THEN duration_status
                                            ELSE 'APPROVED_UNPAID_HALF'
                                        END,
                                        linked_request_ids = VALUES(linked_request_ids)`,
                                    [row.employee_id, dateIso, mergedLinks]
                                );
                            }
                        } else {
                            const stUpper = String(existingAtt?.status || '').toUpperCase();
                            if (existingAtt && existingAtt.check_in_time && existingAtt.check_out_time && ['1', '1/OT'].includes(stUpper)) {
                                await txQuery(
                                    'UPDATE attendance_logs SET linked_request_ids = ? WHERE employee_id = ? AND record_date = ?',
                                    [mergedLinks, row.employee_id, dateIso]
                                );
                            } else {
                                await txQuery(
                                    `INSERT INTO attendance_logs (employee_id, record_date, status, work_credit, duration_status, late_minutes, early_leave_minutes, linked_request_ids)
                                     VALUES (?, ?, 'KP', 0, 'APPROVED_UNPAID_LEAVE', 0, 0, ?)
                                     ON DUPLICATE KEY UPDATE status = 'KP', work_credit = 0, duration_status = 'APPROVED_UNPAID_LEAVE', late_minutes = 0, early_leave_minutes = 0, linked_request_ids = VALUES(linked_request_ids)`,
                                    [row.employee_id, dateIso, mergedLinks]
                                );
                            }
                        }
                    }
                } else if (isPaidLeave) {
                    for (const dateIso of impactedDates) {
                        await attendanceService.recalculateAttendanceRowWithApprovedRequests(
                            row.employee_id,
                            dateIso,
                            { txQuery, currentUser: current_user }
                        );
                        // Nếu 2 đơn nửa ca P (sáng + chiều) cùng duyệt trên 1 ngày không có chấm công -> tổng hợp thành 1 ngày P (1.0)
                        const [dY, dM] = dateIso.split('-').map(Number);
                        const effects = await attendanceService.getApprovedRequestEffectsForDate(row.employee_id, dateIso, txQuery, schedule);
                        const attCheck = await txQuery(
                            'SELECT check_in_time, check_out_time FROM attendance_logs WHERE employee_id = ? AND record_date = ? LIMIT 1',
                            [row.employee_id, dateIso]
                        );
                        const hasPunch = Boolean(attCheck?.[0]?.check_in_time || attCheck?.[0]?.check_out_time);
                        if (!hasPunch && !effects.hasFullPaidLeave && effects.hasMorningPaidHalfLeave && effects.hasAfternoonPaidHalfLeave) {
                            const allLinks = effects.linkedRequests.map((x) => x.id).filter(Boolean).join(',').slice(0, 255) || String(row.id);
                            await txQuery(
                                `INSERT INTO attendance_logs (employee_id, record_date, status, work_credit, duration_status, late_minutes, early_leave_minutes, linked_request_ids)
                                 VALUES (?, ?, 'P', 1.00, 'APPROVED_PAID_LEAVE', 0, 0, ?)
                                 ON DUPLICATE KEY UPDATE status = 'P', work_credit = 1.00, duration_status = 'APPROVED_PAID_LEAVE', late_minutes = 0, early_leave_minutes = 0, linked_request_ids = VALUES(linked_request_ids)`,
                                [row.employee_id, dateIso, allLinks]
                            );
                        }
                        void dY;
                        void dM;
                    }
                }
            } else if (normalizedStatus === 'rejected') {
                // Từ chối đơn nghỉ không tự ghi công phạt/vắng ('0.5' hoặc 'V') vào attendance_logs để giữ nguyên trạng thái thực tế và không khóa chấm công.
            }

            return {
                ...row,
                startDatetimeStr: row.start_datetime_str || (startIso ? `${startIso} 08:00:00` : null),
                endDatetimeStr: row.end_datetime_str || (endIso ? `${endIso} 17:30:00` : null)
            };
        });

        if (current_user) {
            await logAuditEvent({
                actor_id: current_user.ma_nv || current_user.username || 'unknown',
                actor_role: current_user.role || 'unknown',
                action: normalizedStatus === 'approved' ? 'APPROVE_REQUEST' : 'REJECT_REQUEST',
                resource: 'requests',
                details: {
                    request_id: reqId,
                    target_employee: reqData.employee_id,
                    status: normalizedStatus,
                    ...(cleanRejectReason ? { reject_reason: cleanRejectReason } : {})
                }
            });
        }

        // Gửi thông báo kết quả duyệt/từ chối tức thì tới nhân viên tạo đơn (ngoài TX, cô lập lỗi tuyệt đối)
        try {
            await notificationService.notifyRequestProcessed({
                requestId: reqId,
                employeeId: reqData.employee_id,
                requestType: reqData.request_type,
                status: normalizedStatus,
                actorId,
                rejectReason: cleanRejectReason,
                startDatetime: reqData.startDatetimeStr,
                endDatetime: reqData.endDatetimeStr
            });
        } catch (notifErr) {
            console.error('[RequestService] notifyRequestProcessed failed (non-fatal):', notifErr?.code || '', notifErr?.message || notifErr);
        }

        return { success: true };
    }

    async cancelRequest(reqId, current_user = null) {
        if (!current_user) {
            const error = new Error('Yêu cầu đăng nhập để hủy đơn!');
            error.statusCode = 401;
            throw error;
        }

        const reqData = await withTransaction(async (txQuery) => {
            const results = await txQuery(
                'SELECT id, employee_id, status, request_date, start_datetime, end_datetime FROM requests WHERE id = ? FOR UPDATE',
                [reqId]
            );
            if (!results || results.length === 0) {
                const error = new Error('Không tìm thấy đơn từ yêu cầu!');
                error.statusCode = 404;
                throw error;
            }

            const row = results[0];

            // Quyền sở hữu: Chỉ người tạo đơn hoặc Admin mới được hủy
            if (current_user.role !== 'admin' && current_user.ma_nv !== row.employee_id) {
                const error = new Error('Bảo mật: Bạn không có quyền hủy đơn từ của nhân viên khác!');
                error.statusCode = 403;
                throw error;
            }

            // Chỉ được hủy đơn khi còn ở trạng thái 'pending'
            if (String(row.status || '').toLowerCase() !== 'pending') {
                const error = new Error(`Chỉ có thể hủy đơn đang ở trạng thái 'pending'. Đơn này hiện là '${row.status}'!`);
                error.statusCode = 400;
                throw error;
            }

            const startIso = normalizeIsoDate(row.start_datetime || row.request_date);
            const endIso = normalizeIsoDate(row.end_datetime || row.start_datetime || row.request_date);
            for (const { month, year } of listMonthsInDateRange(startIso, endIso)) {
                await assertPeriodUnlocked(
                    txQuery,
                    month,
                    year,
                    `Kỳ công Tháng ${month}/${year} đã bị KHÓA SỔ. Không thể hủy đơn thuộc kỳ này!`
                );
            }

            await txQuery("UPDATE requests SET status = 'cancelled' WHERE id = ? AND status = 'pending'", [reqId]);
            return row;
        });

        await logAuditEvent({
            actor_id: current_user.ma_nv || current_user.username,
            actor_role: current_user.role,
            action: 'CANCEL_REQUEST',
            resource: 'requests',
            details: { request_id: reqId, target_employee: reqData.employee_id }
        });

        return { success: true, message: 'Hủy đơn thành công!' };
    }

    async createOtPreRegistration({ employee_id, work_date, expected_hours, reason, current_user = null }) {
        if (!current_user) {
            const error = new Error('Yêu cầu đăng nhập!');
            error.statusCode = 401;
            throw error;
        }

        const targetId = (current_user.role !== 'admin')
            ? current_user.ma_nv
            : (employee_id || current_user.ma_nv);
        const hours = Number(expected_hours);
        if (isNaN(hours) || hours <= 0 || hours > 8) {
            const error = new Error('Số giờ làm thêm dự kiến phải từ 0.5 đến 8.0 giờ/ngày!');
            error.statusCode = 400;
            throw error;
        }

        const cleanDate = normalizeIsoDate(work_date);
        if (!cleanDate) {
            const error = new Error('Vui lòng chọn ngày làm thêm giờ hợp lệ!');
            error.statusCode = 400;
            throw error;
        }

        const [yStr, mStr] = cleanDate.split('-');
        const otId = await withTransaction(async (txQuery) => {
            await assertPeriodUnlocked(
                txQuery,
                Number(mStr),
                Number(yStr),
                `Kỳ công Tháng ${Number(mStr)}/${yStr} đã bị KHÓA SỔ. Không thể đăng ký OT!`
            );

            const existing = await txQuery(
                "SELECT id, status FROM ot_registrations WHERE employee_id = ? AND work_date = ? AND status IN ('pending', 'approved') FOR UPDATE",
                [targetId, cleanDate]
            );
            if (existing && existing.length > 0) {
                const error = new Error('Bạn đã có đơn đăng ký làm thêm giờ cho ngày này đang chờ duyệt hoặc đã được duyệt!');
                error.statusCode = 409;
                error.code = 'DUPLICATE_REQUEST';
                throw error;
            }

            const sql = `
                INSERT INTO ot_registrations (employee_id, work_date, expected_hours, reason, status)
                VALUES (?, ?, ?, ?, 'pending')
                ON DUPLICATE KEY UPDATE
                    expected_hours = VALUES(expected_hours),
                    reason = VALUES(reason),
                    status = 'pending'
            `;
            const insertRes = await txQuery(sql, [targetId, cleanDate, hours, String(reason || '').trim().slice(0, 500)]);
            return insertRes ? insertRes.insertId : null;
        });

        await logAuditEvent({
            actor_id: current_user.ma_nv || current_user.username,
            actor_role: current_user.role,
            action: 'REGISTER_PRE_OT',
            resource: 'ot_registrations',
            details: { employee_id: targetId, work_date: cleanDate, expected_hours: hours, reason }
        });

        return {
            success: true,
            message: 'Đăng ký làm thêm giờ thành công, đang chờ quản lý phê duyệt!',
            data: { id: otId, employee_id: targetId, work_date: cleanDate, expected_hours: hours }
        };
    }

    async getOtRegistrations(month, year, pagination = {}) {
        const vnNow = getVietnamDateParts(new Date());
        const m = parseInt(month, 10) || vnNow.month;
        const y = parseInt(year, 10) || vnNow.year;
        const limit = Math.min(200, Math.max(1, parseInt(pagination.limit, 10) || 100));
        const page = Math.max(1, parseInt(pagination.page, 10) || 1);
        const offset = (page - 1) * limit;

        const sql = `
            SELECT o.id, o.employee_id, e.ho_ten, e.ho_ten as employee_name, e.chuc_danh,
                   DATE_FORMAT(o.work_date, '%d/%m/%Y') as work_date_display,
                   o.work_date, o.expected_hours, o.reason, o.approved_by, o.status, o.created_at,
                   COALESCE(ae.ho_ten, aa.ho_ten) as approver_ho_ten
            FROM ot_registrations o
            LEFT JOIN employees e ON o.employee_id COLLATE utf8mb4_unicode_ci = e.ma_nv COLLATE utf8mb4_unicode_ci
            LEFT JOIN employees ae ON ae.ma_nv COLLATE utf8mb4_unicode_ci = o.approved_by COLLATE utf8mb4_unicode_ci
            LEFT JOIN admins aa ON aa.username COLLATE utf8mb4_unicode_ci = o.approved_by COLLATE utf8mb4_unicode_ci
            WHERE MONTH(o.work_date) = ? AND YEAR(o.work_date) = ?
            ORDER BY o.work_date DESC, o.created_at DESC
            LIMIT ? OFFSET ?
        `;
        const [rows, nameMap] = await Promise.all([
            query(sql, [m, y, limit, offset]),
            notificationService.getPersonnelDisplayMap(query)
        ]);
        return (rows || []).map((row) => {
            const approverName = row.approved_by
                ? (row.approver_ho_ten || notificationService.resolveDisplayActorName(row.approved_by, nameMap, 'Quản trị viên'))
                : null;
            return {
                ...row,
                approved_by: approverName,
                approved_by_name: approverName,
                approver_name: approverName,
                actor_name: approverName
            };
        });
    }

    async updateOtRegistrationStatus(id, status, current_user = null) {
        const normalizedStatus = String(status || '').trim().toLowerCase();
        if (!['approved', 'rejected'].includes(normalizedStatus)) {
            const error = new Error('Trạng thái phê duyệt không hợp lệ!');
            error.statusCode = 400;
            throw error;
        }

        const actorId = current_user ? (current_user.ma_nv || current_user.username) : null;
        const approver = current_user ? (current_user.username || current_user.ma_nv) : 'admin';

        const reg = await withTransaction(async (txQuery) => {
            const rows = await txQuery(
                'SELECT id, employee_id, status, work_date, expected_hours FROM ot_registrations WHERE id = ? FOR UPDATE',
                [id]
            );
            if (!rows || rows.length === 0) {
                const error = new Error('Không tìm thấy đơn đăng ký làm thêm giờ!');
                error.statusCode = 404;
                throw error;
            }

            const row = rows[0];

            // Ngăn chặn tự phê duyệt hoặc tự từ chối đơn OT của chính mình (Separation of Duties - case-insensitive)
            const targetEmpUpper = String(row.employee_id || '').trim().toUpperCase();
            const currentMaUpper = current_user?.ma_nv ? String(current_user.ma_nv).trim().toUpperCase() : '';
            const actorUpper = actorId ? String(actorId).trim().toUpperCase() : '';
            const isSelfAction = Boolean(
                targetEmpUpper && (
                    (currentMaUpper && currentMaUpper === targetEmpUpper) ||
                    (actorUpper && actorUpper === targetEmpUpper)
                )
            );
            if (isSelfAction) {
                const error = new Error(
                    normalizedStatus === 'approved'
                        ? 'Bảo mật: Bạn không thể tự phê duyệt đơn đăng ký làm thêm giờ của chính mình!'
                        : 'Bảo mật: Bạn không thể tự từ chối đơn đăng ký làm thêm giờ của chính mình!'
                );
                error.statusCode = 403;
                throw error;
            }

            if (String(row.status || '').toLowerCase() !== 'pending') {
                const error = new Error(`Đơn đăng ký OT này đã được xử lý (trạng thái: '${row.status}')!`);
                error.statusCode = 409;
                error.code = 'ALREADY_PROCESSED';
                throw error;
            }

            if (row.work_date) {
                const wdStr = extractIsoDateStr(row.work_date);
                const [y, m] = wdStr.split('-').map(Number);
                const lockRows = await txQuery('SELECT is_locked FROM period_locks WHERE month = ? AND year = ? LIMIT 1', [m, y]);
                if (lockRows && lockRows.length > 0 && Boolean(lockRows[0].is_locked)) {
                    const error = new Error(`Kỳ công Tháng ${m}/${y} đã bị KHÓA SỔ. Không thể duyệt đơn OT!`);
                    error.statusCode = 400;
                    error.code = 'PERIOD_LOCKED';
                    throw error;
                }
            }

            const upd = await txQuery(
                "UPDATE ot_registrations SET status = ?, approved_by = ? WHERE id = ? AND status = 'pending'",
                [normalizedStatus, approver, id]
            );
            if (!upd || upd.affectedRows === 0) {
                const error = new Error('Đơn OT này đã được xử lý trước đó!');
                error.statusCode = 409;
                throw error;
            }

            if (normalizedStatus === 'approved' && row.work_date) {
                const dateStr = extractIsoDateStr(row.work_date);
                await attendanceService.recalculateAttendanceRowWithApprovedRequests(
                    row.employee_id,
                    dateStr,
                    { txQuery, currentUser: current_user }
                );
            }

            return row;
        });

        await logAuditEvent({
            actor_id: approver,
            actor_role: current_user ? current_user.role : 'admin',
            action: normalizedStatus === 'approved' ? 'APPROVE_OT_REGISTRATION' : 'REJECT_OT_REGISTRATION',
            resource: 'ot_registrations',
            details: { ot_reg_id: id, employee_id: reg.employee_id, status: normalizedStatus }
        });

        return { success: true, message: `Cập nhật trạng thái đăng ký OT thành '${normalizedStatus}' thành công!` };
    }

    async batchApproveRequests({ request_ids = [], current_user = null }) {
        if (!Array.isArray(request_ids) || request_ids.length === 0) {
            const error = new Error('Vui lòng chọn ít nhất 1 đơn cần duyệt!');
            error.statusCode = 400;
            throw error;
        }

        const uniqueIds = [...new Set(request_ids.map((v) => parseInt(v, 10)).filter((n) => !isNaN(n) && n > 0))];
        let approvedCount = 0;
        const skipped = [];

        for (const id of uniqueIds) {
            try {
                await this.updateRequestStatus(id, 'approved', current_user);
                approvedCount++;
            } catch (err) {
                skipped.push({ id, reason: err.message });
            }
        }

        return {
            success: true,
            approved_count: approvedCount,
            skipped_count: skipped.length,
            skipped,
            message: approvedCount > 0
                ? `Đã duyệt nhanh ${approvedCount} đơn hợp lệ${skipped.length > 0 ? ` (bỏ qua ${skipped.length} đơn trùng, đã xử lý hoặc khóa sổ)` : ''}!`
                : 'Không có đơn nào đủ điều kiện duyệt tự động!'
        };
    }
    async getPaidLeaveUsageMap(empIds = []) {
        return buildPaidLeaveUsageMap(empIds);
    }
}

module.exports = new RequestService();
