/**
 * Động cơ Tính Công 8 Giờ Chuẩn MISA AMIS (Buổi Sáng 0,5 + Buổi Chiều 0,5 = 1,0 công)
 * - Khung Buổi Sáng: work_start_time -> lunch_start_time (mặc định 08:00 - 12:00 = 240 phút = 0,5 công)
 * - Khung Nghỉ Trưa: lunch_start_time -> lunch_end_time (mặc định 12:00 - 13:30, không tính công)
 * - Khung Buổi Chiều: lunch_end_time -> work_end_time (mặc định 13:30 - 17:30 = 240 phút = 0,5 công)
 * - Chặn tuyệt đối lỗi chấm công vài phút (< 15 phút hoặc < 120 phút/buổi) nhưng vẫn cộng 0,5 công/tiền
 * - Chặn tuyệt đối tự cộng OT khống khi quên check-out rồi tối quay lại công ty bấm ra mà chưa có đơn OT duyệt
 * - V71: Hỗ trợ 2 ca động từ company_settings, miễn trễ/sớm theo đơn duyệt, và chốt Quên chấm công ra (0,5 sáng / 0 chiều)
 */

const {
    getVietnamDateParts,
    getVietnamDateString,
    normalizePureIsoDate,
    isSundayIsoDate
} = require('./timeHelper');

const MIN_VALID_CHECK_MINUTES = 15;
const MIN_SESSION_MINUTES = 120;

function parseTimeToMinutes(timeStr, fallback = null) {
    if (timeStr === null || timeStr === undefined) return fallback;
    if (typeof timeStr === 'number' && Number.isFinite(timeStr)) return Math.round(timeStr);
    if (typeof timeStr !== 'string') return fallback;
    const match = timeStr.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!match) return fallback;
    const hh = parseInt(match[1], 10);
    const mm = parseInt(match[2], 10);
    if (Number.isNaN(hh) || Number.isNaN(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return fallback;
    return hh * 60 + mm;
}

function formatTimeHHMMSS(timeStr, fallback = null) {
    const str = String(timeStr || '').trim();
    const match = str.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!match) return fallback;
    const hh = parseInt(match[1], 10);
    const mm = parseInt(match[2], 10);
    const ss = match[3] ? parseInt(match[3], 10) : 0;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return fallback;
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

function overlapMinutes(startA, endA, startB, endB) {
    if (startA === null || endA === null || startB === null || endB === null) return 0;
    const s = Math.max(startA, startB);
    const e = Math.min(endA, endB);
    return Math.max(0, e - s);
}

function formatViWorkdayText(val) {
    const num = Number(val) || 0;
    if (num === 0.5) return '0,5';
    if (Number.isInteger(num)) return String(num);
    return String(num).replace('.', ',');
}

/**
 * Tính tổng số phút được miễn trong khoảng [boundaryStartMins, boundaryEndMins]
 * từ danh sách khung giờ đơn từ đã duyệt (hợp nhất các khoảng chồng lấn để không trừ trùng).
 */
function computeWaivedMinutesInWindow(boundaryStartMins, boundaryEndMins, approvedWaiverWindows = []) {
    const bStart = parseTimeToMinutes(boundaryStartMins, null);
    const bEnd = parseTimeToMinutes(boundaryEndMins, null);
    if (bStart === null || bEnd === null || bEnd <= bStart) return 0;
    if (!Array.isArray(approvedWaiverWindows) || approvedWaiverWindows.length === 0) return 0;

    const clipped = [];
    for (const w of approvedWaiverWindows) {
        if (!w || typeof w !== 'object') continue;
        const wStart = parseTimeToMinutes(w.startMins ?? w.start_mins ?? w.start, null);
        const wEnd = parseTimeToMinutes(w.endMins ?? w.end_mins ?? w.end, null);
        if (wStart === null || wEnd === null || wEnd <= wStart) continue;
        const s = Math.max(bStart, wStart);
        const e = Math.min(bEnd, wEnd);
        if (e > s) clipped.push([s, e]);
    }
    if (clipped.length === 0) return 0;

    clipped.sort((a, b) => a[0] - b[0]);
    let total = 0;
    let curStart = clipped[0][0];
    let curEnd = clipped[0][1];
    for (let i = 1; i < clipped.length; i++) {
        const [s, e] = clipped[i];
        if (s <= curEnd) {
            curEnd = Math.max(curEnd, e);
        } else {
            total += curEnd - curStart;
            curStart = s;
            curEnd = e;
        }
    }
    total += curEnd - curStart;
    return total;
}

/**
 * Tính phút đi muộn và về sớm chuẩn MISA AMIS 2 ca động theo company_settings & đơn miễn trừ.
 */
function computeLateAndEarlyMinutes({
    checkInTime,
    checkOutTime = null,
    morningStartStr = '08:00',
    morningEndStr = '12:00',
    afternoonStartStr = '13:30',
    afternoonEndStr = '17:30',
    shiftCode = 'FULL_DAY',
    customStartStr = null,
    customEndStr = null,
    graceMinutes = 15,
    approvedWaiverWindows = [],
    hasMorningPaidLeave = false,
    hasAfternoonPaidLeave = false,
    hasMorningLeave = false,
    hasAfternoonLeave = false
} = {}) {
    let rawInMins = parseTimeToMinutes(checkInTime, null);
    const rawOutMins = parseTimeToMinutes(checkOutTime, null);

    const morningStartMins = parseTimeToMinutes(morningStartStr, 480);
    const morningEndMins = parseTimeToMinutes(morningEndStr, 720);
    const afternoonStartMins = parseTimeToMinutes(afternoonStartStr, 810);
    const afternoonEndMins = parseTimeToMinutes(afternoonEndStr, 1050);
    const customStartMins = customStartStr ? parseTimeToMinutes(customStartStr, null) : null;
    const customEndMins = customEndStr ? parseTimeToMinutes(customEndStr, null) : null;
    const cleanGrace = Math.max(0, Number(graceMinutes) || 0);

    const anyMorningLeave = Boolean(hasMorningPaidLeave || hasMorningLeave);
    const anyAfternoonLeave = Boolean(hasAfternoonPaidLeave || hasAfternoonLeave);
    const normShift = String(shiftCode || 'FULL_DAY').trim().toUpperCase();

    let targetStart = morningStartMins;
    let isAfternoonArrival = false;
    let effectiveInMins = rawInMins;

    if (normShift === 'NIGHT_SHIFT') {
        const defaultNightStart = morningStartMins >= 1080 ? morningStartMins : 1080;
        targetStart = customStartMins !== null ? customStartMins : defaultNightStart;
        if (effectiveInMins !== null && effectiveInMins < 360 && targetStart >= 1080) {
            effectiveInMins += 1440;
        }
    } else if (normShift === 'MORNING_SHIFT') {
        targetStart = customStartMins !== null ? customStartMins : morningStartMins;
    } else if (
        normShift === 'AFTERNOON_SHIFT' ||
        anyMorningLeave ||
        (normShift === 'FULL_DAY' && rawInMins !== null && rawInMins >= morningEndMins)
    ) {
        targetStart = afternoonStartMins;
        isAfternoonArrival = true;
    } else {
        targetStart = customStartMins !== null ? customStartMins : morningStartMins;
    }

    const waivedLateMins = (effectiveInMins !== null && effectiveInMins > targetStart)
        ? computeWaivedMinutesInWindow(targetStart, effectiveInMins, approvedWaiverWindows)
        : 0;
    const late_minutes = effectiveInMins !== null
        ? Math.max(0, effectiveInMins - targetStart - cleanGrace - waivedLateMins)
        : 0;

    const defaultEndMins = (normShift === 'NIGHT_SHIFT' && afternoonEndMins <= 1080)
        ? 1320
        : afternoonEndMins;
    let targetEnd = customEndMins !== null ? customEndMins : defaultEndMins;
    let isMorningOnlyCheckout = false;
    let effectiveOutMins = rawOutMins;

    if (normShift === 'NIGHT_SHIFT') {
        if (targetEnd < targetStart) targetEnd += 1440;
        if (effectiveOutMins !== null && effectiveInMins !== null && effectiveOutMins < effectiveInMins) {
            effectiveOutMins += 1440;
        }
    } else if (
        normShift === 'MORNING_SHIFT' ||
        anyAfternoonLeave ||
        (rawInMins !== null && rawOutMins !== null && rawInMins < morningEndMins && rawOutMins <= afternoonStartMins)
    ) {
        targetEnd = morningEndMins;
        isMorningOnlyCheckout = true;
    }

    const waivedEarlyMins = (effectiveOutMins !== null && effectiveOutMins < targetEnd)
        ? computeWaivedMinutesInWindow(effectiveOutMins, targetEnd, approvedWaiverWindows)
        : 0;
    const early_leave_minutes = (effectiveOutMins !== null && effectiveOutMins < targetEnd)
        ? Math.max(0, targetEnd - effectiveOutMins - waivedEarlyMins)
        : 0;

    return {
        late_minutes,
        early_leave_minutes,
        waived_late_minutes: waivedLateMins,
        waived_early_minutes: waivedEarlyMins,
        target_start_minutes: targetStart,
        target_end_minutes: targetEnd,
        is_afternoon_arrival: isAfternoonArrival,
        is_morning_only_checkout: isMorningOnlyCheckout
    };
}

/**
 * Chốt công cho bản ghi Quên chấm công ra (chỉ có check_in_time, không có check_out_time qua 00:00 GMT+7).
 * - Vào ca sáng: 0,5 công sáng (FORGOT_CHECKOUT_MORNING), cộng thêm 0,5 nếu có đơn phép chiều.
 * - Vào ca chiều: 0 công (FORGOT_CHECKOUT_AFTERNOON), cộng 0,5 nếu có đơn phép sáng.
 */
function settleForgotCheckOut({
    checkInTime,
    workStartStr = '08:00',
    lunchStartStr = '12:00',
    lunchEndStr = '13:00',
    workEndStr = '17:00',
    shiftCode = 'FULL_DAY',
    customStartStr = null,
    customEndStr = null,
    graceMinutes = 15,
    approvedWaiverWindows = [],
    existingLateMinutes = null,
    hasMorningPaidLeave = false,
    hasAfternoonPaidLeave = false,
    hasMorningUnpaidLeave = false,
    hasAfternoonUnpaidLeave = false
} = {}) {
    const inMins = parseTimeToMinutes(checkInTime, null);
    const lunchStartMins = parseTimeToMinutes(lunchStartStr, 720);
    const normShift = String(shiftCode || 'FULL_DAY').trim().toUpperCase();
    const anyMorningLeave = Boolean(hasMorningPaidLeave || hasMorningUnpaidLeave);

    const lateEval = computeLateAndEarlyMinutes({
        checkInTime,
        checkOutTime: null,
        morningStartStr: workStartStr,
        morningEndStr: lunchStartStr,
        afternoonStartStr: lunchEndStr,
        afternoonEndStr: workEndStr,
        shiftCode: normShift,
        customStartStr,
        customEndStr,
        graceMinutes,
        approvedWaiverWindows,
        hasMorningPaidLeave,
        hasAfternoonPaidLeave,
        hasMorningLeave: hasMorningUnpaidLeave,
        hasAfternoonLeave: hasAfternoonUnpaidLeave
    });

    const late_minutes = inMins !== null
        ? lateEval.late_minutes
        : Math.max(0, Number(existingLateMinutes) || 0);

    const nightEffectiveIn = (normShift === 'NIGHT_SHIFT' && inMins !== null && inMins < 360 && lateEval.target_start_minutes >= 1080)
        ? inMins + 1440
        : inMins;
    const isMorningEntry = inMins !== null && !anyMorningLeave && (
        normShift === 'NIGHT_SHIFT'
            ? (nightEffectiveIn < lateEval.target_start_minutes + 240)
            : (inMins < lunchStartMins && normShift !== 'AFTERNOON_SHIFT')
    );

    const paid_leave_credit = (hasMorningPaidLeave ? 0.5 : 0) + (hasAfternoonPaidLeave ? 0.5 : 0);

    if (isMorningEntry) {
        const work_credit = Math.min(1, 0.5 + (hasAfternoonPaidLeave ? 0.5 : 0));
        const morning_worked_minutes = normShift === 'NIGHT_SHIFT'
            ? Math.max(0, 240 - Math.max(0, nightEffectiveIn - lateEval.target_start_minutes))
            : Math.max(0, lunchStartMins - inMins);
        return {
            morning_worked_minutes,
            afternoon_worked_minutes: 0,
            total_valid_minutes: morning_worked_minutes,
            morning_credit: 0.5,
            afternoon_credit: 0,
            worked_credit: 0.5,
            paid_leave_credit: Math.min(0.5, paid_leave_credit),
            work_credit,
            work_hours: Number((morning_worked_minutes / 60).toFixed(2)),
            late_minutes,
            early_leave_minutes: 0,
            ot_hours: 0,
            status: work_credit >= 1 ? '1' : '0.5',
            duration_status: 'FORGOT_CHECKOUT_MORNING',
            shift_label: 'Quên chấm công ra',
            session_summary: 'Quên chấm công ra (tính nửa công sáng)'
        };
    }

    const work_credit = Math.min(1, 0 + (hasMorningPaidLeave ? 0.5 : 0));
    return {
        morning_worked_minutes: 0,
        afternoon_worked_minutes: 0,
        total_valid_minutes: 0,
        morning_credit: 0,
        afternoon_credit: 0,
        worked_credit: 0,
        paid_leave_credit: Math.min(1, paid_leave_credit),
        work_credit,
        work_hours: 0,
        late_minutes,
        early_leave_minutes: 0,
        ot_hours: 0,
        status: work_credit >= 1 ? '1' : work_credit === 0.5 ? '0.5' : '0',
        duration_status: 'FORGOT_CHECKOUT_AFTERNOON',
        shift_label: 'Quên chấm công ra ca chiều',
        session_summary: 'Quên chấm công ra ca chiều (cần làm đơn bổ sung công)'
    };
}

function resolveEvaluatedShiftLabel({
    duration_status,
    work_credit,
    morning_credit,
    afternoon_credit
}) {
    if (duration_status === 'FULL_DAY' || work_credit >= 1) return 'Cả ngày';
    if (duration_status === 'MORNING_ONLY' || (morning_credit === 0.5 && afternoon_credit === 0)) return 'Ca sáng';
    if (duration_status === 'AFTERNOON_ONLY' || (afternoon_credit === 0.5 && morning_credit === 0)) return 'Ca chiều';
    if (work_credit === 0) return 'Chưa đủ công';
    return 'Nửa công';
}

function evaluateMisaDailyAttendance({
    checkInTime,
    checkOutTime,
    workStartStr = '08:00',
    lunchStartStr = '12:00',
    lunchEndStr = '13:30',
    workEndStr = '17:30',
    morningEndStr = null,
    shiftCode = 'FULL_DAY',
    hasMorningPaidHalfLeave = false,
    hasAfternoonPaidHalfLeave = false,
    wasDeductedHalfDayLate = false,
    hasApprovedOt = false,
    approvedOtHours = 0,
    existingOtHours = 0,
    earlyLeaveMinutesOverride = undefined,
    approvedWaiverWindows = []
} = {}) {
    let rawInMins = parseTimeToMinutes(checkInTime, null);
    let rawOutMins = parseTimeToMinutes(checkOutTime, null);

    if (rawInMins === null || rawOutMins === null) {
        return {
            morning_worked_minutes: 0,
            afternoon_worked_minutes: 0,
            total_valid_minutes: 0,
            morning_credit: 0,
            afternoon_credit: 0,
            worked_credit: 0,
            paid_leave_credit: 0,
            work_credit: 0,
            work_hours: 0,
            early_leave_minutes: earlyLeaveMinutesOverride !== undefined && earlyLeaveMinutesOverride !== null
                ? Math.max(0, Math.round(Number(earlyLeaveMinutesOverride) || 0))
                : 0,
            ot_hours: Number(existingOtHours) || 0,
            status: '0',
            duration_status: 'INVALID_SHORT_DURATION',
            shift_label: 'Chưa đủ công',
            session_summary: 'Chưa đủ dữ liệu giờ vào/ra',
            shift_evaluation: 'Chưa đủ dữ liệu giờ vào/ra'
        };
    }

    const workStartMins = parseTimeToMinutes(workStartStr, 480);
    const lunchStartMins = parseTimeToMinutes(lunchStartStr, 720);
    const effectiveMorningEndMins = morningEndStr ? parseTimeToMinutes(morningEndStr, lunchStartMins) : lunchStartMins;
    const lunchEndMins = parseTimeToMinutes(lunchEndStr, 810);
    const workEndMins = parseTimeToMinutes(workEndStr, 1050);

    // Nếu là Ca Tối (NIGHT_SHIFT) qua nửa đêm (VD 18:00 -> 22:00 hoặc 22:00 -> 02:00)
    if (shiftCode === 'NIGHT_SHIFT') {
        if (rawInMins < 360 && workStartMins >= 1080) {
            rawInMins += 1440;
        }
        if (rawOutMins < rawInMins) {
            rawOutMins += 1440;
        }
    }

    const rawSpanMinutes = Math.max(0, rawOutMins - rawInMins);

    let morning_worked_minutes = 0;
    let afternoon_worked_minutes = 0;
    let effectiveWorkEndMins = workEndMins;

    if (shiftCode === 'MORNING_SHIFT') {
        morning_worked_minutes = overlapMinutes(rawInMins, rawOutMins, workStartMins, Math.min(workEndMins, effectiveMorningEndMins));
        if (morning_worked_minutes === 0 && workEndMins <= effectiveMorningEndMins) {
            morning_worked_minutes = overlapMinutes(rawInMins, rawOutMins, workStartMins, workEndMins);
        }
        afternoon_worked_minutes = 0;
    } else if (shiftCode === 'AFTERNOON_SHIFT') {
        const aftStart = Math.max(workStartMins, lunchEndMins);
        const aftEnd = Math.max(aftStart, workEndMins);
        morning_worked_minutes = 0;
        afternoon_worked_minutes = overlapMinutes(rawInMins, rawOutMins, aftStart, aftEnd);
    } else if (shiftCode === 'NIGHT_SHIFT') {
        const shiftEnd = workEndMins < workStartMins ? workEndMins + 1440 : workEndMins;
        effectiveWorkEndMins = shiftEnd;
        const nightMins = overlapMinutes(rawInMins, rawOutMins, workStartMins, shiftEnd);
        morning_worked_minutes = Math.min(240, nightMins);
        afternoon_worked_minutes = Math.max(0, nightMins - 240);
    } else {
        // FULL_DAY: tách rõ Buổi Sáng (08:00-12:00) & Buổi Chiều (13:30-17:30), bỏ qua giờ nghỉ trưa
        const mStart = workStartMins;
        const mEnd = Math.max(mStart, lunchStartMins);
        const aStart = Math.max(mEnd, lunchEndMins);
        const aEnd = Math.max(aStart, workEndMins);
        morning_worked_minutes = overlapMinutes(rawInMins, rawOutMins, mStart, mEnd);
        afternoon_worked_minutes = overlapMinutes(rawInMins, rawOutMins, aStart, aEnd);
    }

    const total_valid_minutes = morning_worked_minutes + afternoon_worked_minutes;
    const paid_leave_credit = (hasMorningPaidHalfLeave ? 0.5 : 0) + (hasAfternoonPaidHalfLeave ? 0.5 : 0);

    // Chặn tuyệt đối thao tác bấm nhầm < 15 phút (VD 5 phút, 14 phút)
    if (rawSpanMinutes < MIN_VALID_CHECK_MINUTES || total_valid_minutes < MIN_VALID_CHECK_MINUTES) {
        const workCreditOnlyLeave = Math.min(1, paid_leave_credit);
        const shortTargetEnd = (shiftCode !== 'NIGHT_SHIFT' && (shiftCode === 'MORNING_SHIFT' || hasAfternoonPaidHalfLeave || rawOutMins <= lunchEndMins))
            ? effectiveMorningEndMins
            : effectiveWorkEndMins;
        const shortEarly = (earlyLeaveMinutesOverride !== undefined && earlyLeaveMinutesOverride !== null)
            ? Math.max(0, Math.round(Number(earlyLeaveMinutesOverride) || 0))
            : Math.max(0, shortTargetEnd - rawOutMins - computeWaivedMinutesInWindow(rawOutMins, shortTargetEnd, approvedWaiverWindows));
        const durationText = `Thời gian làm việc quá ngắn (${Math.min(rawSpanMinutes, total_valid_minutes)} phút), chưa đủ điều kiện tính công`;
        return {
            morning_worked_minutes: 0,
            afternoon_worked_minutes: 0,
            total_valid_minutes: 0,
            morning_credit: 0,
            afternoon_credit: 0,
            worked_credit: 0,
            paid_leave_credit,
            work_credit: workCreditOnlyLeave,
            work_hours: 0,
            early_leave_minutes: shortEarly,
            ot_hours: 0,
            status: workCreditOnlyLeave >= 1 ? '1' : workCreditOnlyLeave === 0.5 ? '0.5' : '0',
            duration_status: 'INVALID_SHORT_DURATION',
            shift_label: workCreditOnlyLeave >= 1 ? 'Cả ngày' : workCreditOnlyLeave === 0.5 ? 'Nửa công' : 'Chưa đủ công',
            session_summary: `0 công (${durationText})`,
            shift_evaluation: durationText
        };
    }

    let morning_credit = 0;
    let afternoon_credit = 0;

    if (shiftCode === 'NIGHT_SHIFT') {
        const totalNight = morning_worked_minutes + afternoon_worked_minutes;
        if (totalNight >= 240) {
            morning_credit = 0.5;
            afternoon_credit = 0.5;
        } else if (totalNight >= MIN_SESSION_MINUTES) {
            morning_credit = 0.5;
        }
    } else {
        if (morning_worked_minutes >= MIN_SESSION_MINUTES) {
            morning_credit = 0.5;
        }
        if (afternoon_worked_minutes >= MIN_SESSION_MINUTES) {
            afternoon_credit = 0.5;
        }
    }

    const worked_credit = Math.min(1, morning_credit + afternoon_credit);
    let work_credit = Math.min(1, worked_credit + paid_leave_credit);

    if (wasDeductedHalfDayLate && work_credit > 0.5) {
        work_credit = 0.5;
    }

    const work_hours = Number((total_valid_minutes / 60).toFixed(2));

    let early_leave_minutes = 0;
    if (earlyLeaveMinutesOverride !== undefined && earlyLeaveMinutesOverride !== null) {
        early_leave_minutes = Math.max(0, Math.round(Number(earlyLeaveMinutesOverride) || 0));
    } else {
        const isMorningOnlyCheckout = shiftCode !== 'NIGHT_SHIFT' && (
            shiftCode === 'MORNING_SHIFT' ||
            hasAfternoonPaidHalfLeave ||
            (morning_credit === 0.5 && afternoon_credit === 0 && rawOutMins <= lunchEndMins)
        );
        const targetEndMins = isMorningOnlyCheckout
            ? (shiftCode === 'MORNING_SHIFT' ? Math.min(effectiveWorkEndMins, effectiveMorningEndMins) : effectiveMorningEndMins)
            : effectiveWorkEndMins;
        if (rawOutMins < targetEndMins) {
            const waived = computeWaivedMinutesInWindow(rawOutMins, targetEndMins, approvedWaiverWindows);
            early_leave_minutes = Math.max(0, targetEndMins - rawOutMins - waived);
        }
    }

    // Chỉ tính OT khi có đơn OT đã được duyệt cho ngày đó (chống ăn gian OT khi quên check-out tối quay lại bấm)
    let ot_hours = 0;
    const baseExistingOt = Number(existingOtHours) || 0;
    if (hasApprovedOt) {
        const extraMins = Math.max(0, rawOutMins - effectiveWorkEndMins);
        const capApproved = Math.max(0, Number(approvedOtHours) || 0);
        if (extraMins >= 30 && capApproved > 0) {
            ot_hours = Math.min(capApproved, Number((extraMins / 60).toFixed(2)));
        } else {
            ot_hours = baseExistingOt;
        }
    } else if (baseExistingOt > 0) {
        ot_hours = baseExistingOt;
    }

    let status = '0';
    if (work_credit >= 1) {
        status = ot_hours > 0 ? '1/OT' : '1';
    } else if (work_credit === 0.5) {
        status = '0.5';
    } else {
        status = ot_hours > 0 ? 'OT' : '0';
    }

    let duration_status = 'INSUFFICIENT_SESSION_DURATION';
    if (work_credit >= 1) {
        duration_status = 'FULL_DAY';
    } else if (morning_credit === 0.5 && afternoon_credit === 0) {
        duration_status = 'MORNING_ONLY';
    } else if (afternoon_credit === 0.5 && morning_credit === 0) {
        duration_status = 'AFTERNOON_ONLY';
    }

    const shift_label = resolveEvaluatedShiftLabel({
        duration_status,
        work_credit,
        morning_credit,
        afternoon_credit
    });

    let sessionDetail = '';
    if (work_credit === 0) {
        sessionDetail = `Chưa đủ ngưỡng tối thiểu ${MIN_SESSION_MINUTES} phút/buổi (${total_valid_minutes} phút hợp lệ)`;
    } else if (wasDeductedHalfDayLate) {
        sessionDetail = 'Giữ 0,5 công do đi trễ vượt ngưỡng';
    } else if (hasMorningPaidHalfLeave && afternoon_credit === 0.5) {
        sessionDetail = 'Nghỉ phép sáng (0,5) + Ca chiều (0,5)';
    } else if (hasAfternoonPaidHalfLeave && morning_credit === 0.5) {
        sessionDetail = 'Ca sáng (0,5) + Nghỉ phép chiều (0,5)';
    } else if (morning_credit === 0.5 && afternoon_credit === 0.5) {
        sessionDetail = `Cả ngày (${work_hours}h)`;
    } else if (morning_credit === 0.5) {
        sessionDetail = `Ca sáng (${Math.round((morning_worked_minutes / 60) * 10) / 10}h)`;
    } else if (afternoon_credit === 0.5) {
        sessionDetail = `Ca chiều (${Math.round((afternoon_worked_minutes / 60) * 10) / 10}h)`;
    } else {
        sessionDetail = `${total_valid_minutes} phút hợp lệ`;
    }

    const session_summary = `${formatViWorkdayText(work_credit)} công (${sessionDetail})`;
    const shift_evaluation = early_leave_minutes > 0
        ? `Về sớm ${early_leave_minutes} phút • ${session_summary}`
        : ot_hours > 0
            ? `${session_summary} • +${formatViWorkdayText(ot_hours)}h OT`
            : session_summary;

    return {
        morning_worked_minutes,
        afternoon_worked_minutes,
        total_valid_minutes,
        morning_credit,
        afternoon_credit,
        worked_credit,
        paid_leave_credit,
        work_credit,
        work_hours,
        early_leave_minutes,
        ot_hours,
        status,
        duration_status,
        shift_label,
        session_summary,
        shift_evaluation
    };
}

function calculateDailyEarnedAmount({
    luong_cb = 0,
    cong_chuan = 26,
    congChuan = null,
    probationRatio = 1,
    workCredit = 0
} = {}) {
    const base = Number(luong_cb) || 0;
    const stdDays = Math.max(1, Number(cong_chuan || congChuan) || 26);
    const ratio = Number.isFinite(Number(probationRatio)) ? Number(probationRatio) : 1;
    const credit = Math.max(0, Number(workCredit) || 0);
    return Math.round(((base * ratio) / stdDays) * credit);
}

const VI_WEEKDAYS = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];

function formatViDateWithWeekday(isoDateStr) {
    const raw = String(isoDateStr || '').trim().slice(0, 10);
    const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return raw;
    const year = parseInt(match[1], 10);
    const month = parseInt(match[2], 10);
    const day = parseInt(match[3], 10);
    const utcDate = new Date(Date.UTC(year, month - 1, day));
    if (Number.isNaN(utcDate.getTime())) return raw;
    const wd = VI_WEEKDAYS[utcDate.getUTCDay()] || '';
    return `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')} (${wd})`;
}

/**
 * Sinh chuỗi ghi chú chấm công tiếng Việt chuẩn hóa cho từng ngày làm việc.
 */
function buildDailyAttendanceNote(log = {}, settings = {}) {
    if (!log || typeof log !== 'object') return '';
    const status = String(log.status || '').trim().toUpperCase();
    const durationStatus = String(log.duration_status || '').trim().toUpperCase();
    const lateMins = Math.max(0, Math.round(Number(log.late_minutes) || 0));
    const earlyMins = Math.max(0, Math.round(Number(log.early_leave_minutes ?? log.early_minutes) || 0));
    const suppressEarly = Boolean(log.has_approved_half_leave || Number(log.paid_leave_credit) >= 0.5);

    const todayVn = settings?.today_vn_override || getVietnamDateString(new Date());
    const logDateIso = normalizePureIsoDate(log.record_date_iso || log.record_date) ||
        String(log.record_date_iso || log.record_date || '').trim().slice(0, 10);
    const isAdminAdjusted = durationStatus.startsWith('ADMIN_ADJUSTED') || Boolean(log.proxy_by);

    // Ca đang làm trong ngày (chưa tan ca): luôn hiển thị trung tính "Đang trong ca làm việc", KHÔNG lộ chữ "Đi trễ"
    const isExplicitForgot =
        durationStatus === 'FORGOT_CHECKOUT_MORNING' ||
        durationStatus === 'FORGOT_CHECKOUT_AFTERNOON';
    if (
        !isExplicitForgot &&
        (
            durationStatus === 'WORKING_IN_PROGRESS' ||
            (status === 'WORKING' && !log.check_out_time) ||
            (logDateIso && logDateIso >= todayVn && log.check_in_time && !log.check_out_time && !isAdminAdjusted && !['P', 'L', 'KP', 'V'].includes(status))
        )
    ) {
        return log.proxy_by ? 'Đang trong ca làm việc (Chấm công hộ)' : 'Đang trong ca làm việc';
    }

    let lateLabel = '';
    if (lateMins >= 60) {
        const h = Math.floor(lateMins / 60);
        const m = lateMins % 60;
        lateLabel = m > 0
            ? `Vào muộn ${h} giờ ${m} phút (${lateMins} phút)`
            : `Vào muộn ${h} giờ (${lateMins} phút)`;
    } else if (lateMins > 0) {
        lateLabel = `Vào muộn ${lateMins} phút`;
    }

    const earlyLabel = (earlyMins > 0 && !suppressEarly) ? `Ra sớm ${earlyMins} phút` : '';

    let baseNote = '';
    if (status === 'P') {
        baseNote = 'Nghỉ phép hưởng lương (P)';
    } else if (status === 'L') {
        baseNote = 'Nghỉ lễ hưởng lương (L)';
    } else if (status === 'KP' || status === 'V' || status === 'KL') {
        baseNote = 'Vắng / Nghỉ không lương';
    } else if (durationStatus === 'AUTO_ACCOUNTANT') {
        baseNote = 'Tự động tính công Kế toán (1 công)';
    } else if (durationStatus === 'FORGOT_CHECKOUT_MORNING') {
        baseNote = ['Quên chấm công ra (tính nửa công sáng)', lateLabel].filter(Boolean).join(' • ');
    } else if (durationStatus === 'FORGOT_CHECKOUT_AFTERNOON') {
        baseNote = ['Quên chấm công ra ca chiều (cần làm đơn bổ sung công)', lateLabel].filter(Boolean).join(' • ');
    } else if (durationStatus === 'ADMIN_ADJUSTED_FULL' && lateMins === 0 && earlyMins === 0) {
        baseNote = 'Đúng giờ • Đủ công';
    } else if (durationStatus === 'INVALID_SHORT_DURATION') {
        const inMins = parseTimeToMinutes(log.check_in_time, null);
        const outMins = parseTimeToMinutes(log.check_out_time, null);
        const rawSpan = (inMins !== null && outMins !== null) ? Math.max(0, outMins - inMins) : null;
        const workedSum = (Number(log.morning_worked_minutes) || 0) + (Number(log.afternoon_worked_minutes) || 0);
        const shortMins = rawSpan !== null ? rawSpan : Math.max(0, workedSum);
        baseNote = `Thời gian làm quá ngắn (${shortMins} phút) - Không tính công`;
    } else if (log.check_in_time && !log.check_out_time) {
        baseNote = [lateLabel, 'Chưa chấm công ra (Quên check-out)'].filter(Boolean).join(' • ');
    } else if (
        durationStatus === 'MORNING_ONLY' ||
        durationStatus === 'AFTERNOON_ONLY' ||
        (status === '0.5' && log.check_in_time && log.check_out_time)
    ) {
        const mornMins = Number(log.morning_worked_minutes) || 0;
        const aftMins = Number(log.afternoon_worked_minutes) || 0;
        const isMorningOnly = durationStatus === 'MORNING_ONLY' || (durationStatus !== 'AFTERNOON_ONLY' && mornMins >= 120 && aftMins < 120);
        const isAfternoonOnly = durationStatus === 'AFTERNOON_ONLY' || (durationStatus !== 'MORNING_ONLY' && aftMins >= 120 && mornMins < 120);
        const sessionLabel = isMorningOnly
            ? 'Làm ca sáng (0,5 công)'
            : isAfternoonOnly
                ? 'Làm ca chiều (0,5 công)'
                : 'Làm nửa ngày (0,5 công)';
        baseNote = [sessionLabel, lateLabel, earlyLabel].filter(Boolean).join(' • ');
    } else if (lateLabel || earlyLabel) {
        baseNote = [lateLabel, earlyLabel].filter(Boolean).join(' • ');
    } else if (status === '0') {
        baseNote = 'Chưa đủ thời gian tính công';
    } else {
        baseNote = 'Đúng giờ • Đủ công';
    }

    if (log.proxy_by) {
        baseNote = `${baseNote} (Chấm công hộ)`;
    }
    return baseNote;
}

function parseRequestDatetimeValue(val) {
    if (!val) return { isoDate: '', mins: null, formatted: null };
    if (val instanceof Date) {
        if (Number.isNaN(val.getTime())) return { isoDate: '', mins: null, formatted: null };
        const p = getVietnamDateParts(val);
        const hhmmss = `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}:${String(p.second).padStart(2, '0')}`;
        return {
            isoDate: p.dateStr,
            mins: p.hour * 60 + p.minute,
            formatted: `${p.dateStr} ${hhmmss}`
        };
    }
    const str = String(val).trim();
    if (!str) return { isoDate: '', mins: null, formatted: null };
    if (str.includes('T') && /(?:Z|[+-]\d{2}:?\d{2})$/.test(str)) {
        const d = new Date(str);
        if (!Number.isNaN(d.getTime())) {
            const p = getVietnamDateParts(d);
            const hhmmss = `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}:${String(p.second).padStart(2, '0')}`;
            return { isoDate: p.dateStr, mins: p.hour * 60 + p.minute, formatted: `${p.dateStr} ${hhmmss}` };
        }
    }
    const dtMatch = str.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (dtMatch) {
        const hh = Math.min(23, Math.max(0, parseInt(dtMatch[2], 10)));
        const mm = Math.min(59, Math.max(0, parseInt(dtMatch[3], 10)));
        const ss = dtMatch[4] ? Math.min(59, Math.max(0, parseInt(dtMatch[4], 10))) : 0;
        const hhmmss = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
        return {
            isoDate: dtMatch[1],
            mins: hh * 60 + mm,
            formatted: `${dtMatch[1]} ${hhmmss}`
        };
    }
    const dmyMatch = str.match(/^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    if (dmyMatch) {
        const isoDate = `${dmyMatch[3]}-${dmyMatch[2]}-${dmyMatch[1]}`;
        if (dmyMatch[4] !== undefined) {
            const hh = Math.min(23, Math.max(0, parseInt(dmyMatch[4], 10)));
            const mm = Math.min(59, Math.max(0, parseInt(dmyMatch[5], 10)));
            const ss = dmyMatch[6] ? Math.min(59, Math.max(0, parseInt(dmyMatch[6], 10))) : 0;
            const hhmmss = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
            return { isoDate, mins: hh * 60 + mm, formatted: `${isoDate} ${hhmmss}` };
        }
        return { isoDate, mins: null, formatted: null };
    }
    const pureIso = normalizePureIsoDate(str);
    return { isoDate: pureIso, mins: null, formatted: null };
}

function classifyEngineRequestType(requestType, shiftScope = '') {
    const raw = String(requestType || '').trim();
    const lower = raw.toLowerCase();
    const upper = raw.toUpperCase();
    const scopeUpper = String(shiftScope || '').trim().toUpperCase();

    if (!lower) return 'OTHER';
    if (lower === 'salary_advance' || lower === 'advance' || lower.includes('ứng lương') || lower.includes('tạm ứng')) {
        return 'SALARY_ADVANCE';
    }
    if (upper === 'CONG_TAC' || upper === 'BUSINESS_TRIP' || lower.includes('công tác')) {
        return 'BUSINESS_TRIP';
    }
    if (upper === 'OT' || lower.includes('overtime') || lower.includes('tăng ca') || lower.includes('làm thêm')) {
        return 'OVERTIME';
    }
    if (
        upper === 'LATE_EARLY' ||
        scopeUpper === 'LATE_EARLY' ||
        lower.includes('late_early') ||
        lower.includes('đi muộn') ||
        lower.includes('về sớm')
    ) {
        return 'LATE_EARLY';
    }
    if (
        upper === 'CT' ||
        upper === 'ATTENDANCE_COMPENSATION' ||
        lower.includes('compensation') ||
        lower.includes('cập nhật công') ||
        lower.includes('quên chấm công') ||
        lower.includes('bổ sung') ||
        lower.includes('giờ ra') ||
        lower.includes('forgot_checkin')
    ) {
        return 'ATTENDANCE_COMPENSATION';
    }
    if (
        upper === 'P' ||
        upper === 'KP' ||
        upper === 'KL' ||
        lower === 'leave' ||
        lower === 'unpaid' ||
        lower === 'paid_leave' ||
        lower === 'nghi_phep' ||
        lower === 'leave_annual' ||
        lower === '0.5' ||
        lower.includes('leave') ||
        lower.includes('phép') ||
        lower.includes('nghỉ') ||
        lower.includes('không lương') ||
        lower.includes('có lương')
    ) {
        return 'LEAVE';
    }
    return 'OTHER';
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

/**
 * Tổng hợp hiệu lực các đơn từ đã duyệt theo từng ngày YYYY-MM-DD (dùng chung cho Chấm công, Tính lương & Phê duyệt đơn).
 */
function buildApprovedRequestEffectsByDate({
    requests = [],
    rangeStartIso = null,
    rangeEndIso = null,
    workStartStr = '08:00',
    lunchStartStr = '12:00',
    lunchEndStr = '13:30',
    workEndStr = '17:30'
} = {}) {
    const map = new Map();
    if (!Array.isArray(requests) || requests.length === 0) return map;

    const wsMins = parseTimeToMinutes(workStartStr, 480);
    const lsMins = parseTimeToMinutes(lunchStartStr, 720);
    const leMins = parseTimeToMinutes(lunchEndStr, 810);
    const weMins = parseTimeToMinutes(workEndStr, 1050);

    const ensureEntry = (iso) => {
        if (!map.has(iso)) map.set(iso, createEmptyDateRequestEffect());
        return map.get(iso);
    };

    for (const r of requests) {
        if (!r || String(r.status || '').toLowerCase() !== 'approved') continue;
        const shiftScope = String(r.shift_scope || '').trim().toUpperCase();
        const cat = classifyEngineRequestType(r.request_type, shiftScope);
        if (cat === 'SALARY_ADVANCE') continue;

        const reqDateIso = normalizePureIsoDate(r.request_date_iso || r.request_date);
        const startParsed = parseRequestDatetimeValue(r.start_datetime_str || r.start_datetime);
        const endParsed = parseRequestDatetimeValue(r.end_datetime_str || r.end_datetime);

        const startIso = startParsed.isoDate || reqDateIso;
        const endIso = endParsed.isoDate || startIso;
        if (!startIso) continue;

        const effectiveStartIso = (rangeStartIso && startIso < rangeStartIso) ? rangeStartIso : startIso;
        const effectiveEndIso = (rangeEndIso && endIso > rangeEndIso) ? rangeEndIso : endIso;
        if (effectiveStartIso > effectiveEndIso) continue;

        const isMultiDay = startIso !== endIso;
        const startMs = new Date(`${effectiveStartIso}T00:00:00Z`).getTime();
        const endMs = new Date(`${effectiveEndIso}T00:00:00Z`).getTime();
        const totalSpanDays = Math.min(62, Math.round((endMs - startMs) / 86400000));

        const lowerType = String(r.request_type || '').trim().toLowerCase();
        const lowerReason = String(r.reason || '').trim().toLowerCase();
        const combinedText = `${lowerType} ${lowerReason}`;
        const correctionMode = String(r.correction_mode || '').trim().toUpperCase();

        for (let dIdx = 0; dIdx <= totalSpanDays; dIdx++) {
            const cur = new Date(startMs + dIdx * 86400000);
            const iso = `${cur.getUTCFullYear()}-${String(cur.getUTCMonth() + 1).padStart(2, '0')}-${String(cur.getUTCDate()).padStart(2, '0')}`;
            if (isMultiDay && isSundayIsoDate(iso) && cat === 'LEAVE') {
                continue;
            }

            const entry = ensureEntry(iso);
            if (!entry.linkedRequests.some((x) => x.id === r.id && r.id !== undefined && r.id !== null)) {
                entry.linkedRequests.push({
                    id: r.id ?? null,
                    request_type: r.request_type,
                    shift_scope: r.shift_scope || null,
                    start_datetime: startParsed.formatted || (startIso ? `${startIso} 08:00:00` : null),
                    end_datetime: endParsed.formatted || (endIso ? `${endIso} 17:00:00` : null),
                    status: r.status || 'approved',
                    reason: r.reason || null
                });
            }

            const dayStartMins = (iso === startIso && startParsed.mins !== null) ? startParsed.mins : wsMins;
            const dayEndMins = (iso === endIso && endParsed.mins !== null) ? endParsed.mins : weMins;

            if (cat === 'OVERTIME') {
                const estHrs = Number(r.estimated_hours);
                const otMatch = String(r.reason || '').match(/(\d+(?:\.\d+)?)\s*(?:giờ|h\b)/i);
                const hrs = Number.isFinite(estHrs) && estHrs > 0
                    ? estHrs
                    : (otMatch ? Math.min(12, Math.max(0.5, Number(otMatch[1]))) : 4);
                entry.otHours = Math.max(entry.otHours, hrs);
                continue;
            }

            if (cat === 'BUSINESS_TRIP') {
                if (shiftScope === 'MORNING' || shiftScope === 'MORNING_SHIFT') {
                    entry.hasMorningBusinessTrip = true;
                    entry.waiverWindows.push({ startMins: wsMins, endMins: lsMins, type: 'CONG_TAC', request_id: r.id ?? null });
                } else if (shiftScope === 'AFTERNOON' || shiftScope === 'AFTERNOON_SHIFT') {
                    entry.hasAfternoonBusinessTrip = true;
                    entry.waiverWindows.push({ startMins: leMins, endMins: weMins, type: 'CONG_TAC', request_id: r.id ?? null });
                } else {
                    entry.hasBusinessTrip = true;
                    entry.waiverWindows.push({ startMins: wsMins, endMins: weMins, type: 'CONG_TAC', request_id: r.id ?? null });
                }
                continue;
            }

            if (cat === 'LATE_EARLY') {
                const reqInMins = parseTimeToMinutes(r.check_in_time, null);
                const reqOutMins = parseTimeToMinutes(r.check_out_time, null);
                let wStart = dayStartMins;
                let wEnd = dayEndMins;
                if (reqInMins !== null && reqOutMins === null && startParsed.mins === 480 && endParsed.mins === 1020) {
                    wStart = wsMins;
                    wEnd = reqInMins;
                } else if (reqOutMins !== null && reqInMins === null && startParsed.mins === 480 && endParsed.mins === 1020) {
                    wStart = reqOutMins;
                    wEnd = weMins;
                }
                if (wStart !== null && wEnd !== null && wEnd > wStart) {
                    entry.waiverWindows.push({
                        startMins: wStart,
                        endMins: wEnd,
                        type: 'LATE_EARLY',
                        request_id: r.id ?? null
                    });
                }
                continue;
            }

            if (cat === 'ATTENDANCE_COMPENSATION') {
                entry.compensationRequests.push({
                    id: r.id ?? null,
                    correction_mode: correctionMode || null,
                    check_in_time: formatTimeHHMMSS(r.check_in_time, null),
                    check_out_time: formatTimeHHMMSS(r.check_out_time, null),
                    start_mins: startParsed.mins,
                    end_mins: endParsed.mins,
                    shift_scope: shiftScope || null
                });
                const isExplicitSubDayWindow = Boolean(
                    (r.start_datetime_str || r.start_datetime) &&
                    (r.end_datetime_str || r.end_datetime) &&
                    dayStartMins !== null &&
                    dayEndMins !== null &&
                    dayEndMins > dayStartMins &&
                    (dayEndMins - dayStartMins) <= 240 &&
                    correctionMode !== 'CHECK_OUT'
                );
                if (isExplicitSubDayWindow) {
                    entry.waiverWindows.push({
                        startMins: dayStartMins,
                        endMins: dayEndMins,
                        type: 'ATTENDANCE_COMPENSATION',
                        request_id: r.id ?? null
                    });
                }
                continue;
            }

            if (cat === 'LEAVE') {
                const isUnpaid = lowerType === 'kp' || lowerType === 'kl' || lowerType === 'unpaid' ||
                    combinedText.includes('không lương') || combinedText.includes('unpaid');
                const mornDur = Math.max(1, lsMins - wsMins);
                const aftDur = Math.max(1, weMins - leMins);
                const mornOv = overlapMinutes(dayStartMins, dayEndMins, wsMins, lsMins);
                const aftOv = overlapMinutes(dayStartMins, dayEndMins, leMins, weMins);
                const legacyHalfHint = combinedText.includes('0.5') || combinedText.includes('nửa ngày') ||
                    combinedText.includes('buổi sáng') || combinedText.includes('buổi chiều') ||
                    Number(r.estimated_units) === 0.5;

                let scopeKind = 'HOURLY';
                if (shiftScope === 'FULL_DAY') {
                    scopeKind = 'FULL_DAY';
                } else if (shiftScope === 'MORNING' || shiftScope === 'MORNING_SHIFT') {
                    scopeKind = 'MORNING';
                } else if (shiftScope === 'AFTERNOON' || shiftScope === 'AFTERNOON_SHIFT') {
                    scopeKind = 'AFTERNOON';
                } else if (!isMultiDay && legacyHalfHint && dayStartMins <= wsMins && dayEndMins >= Math.min(weMins, 1020)) {
                    scopeKind = combinedText.includes('chiều') ? 'AFTERNOON' : 'MORNING';
                } else {
                    const coversMorning = mornOv >= Math.min(180, mornDur * 0.75);
                    const coversAfternoon = aftOv >= Math.min(180, aftDur * 0.75);
                    if (coversMorning && coversAfternoon) scopeKind = 'FULL_DAY';
                    else if (coversMorning) scopeKind = 'MORNING';
                    else if (coversAfternoon) scopeKind = 'AFTERNOON';
                }

                if (scopeKind === 'FULL_DAY') {
                    if (isUnpaid) {
                        entry.hasFullUnpaidLeave = true;
                    } else {
                        entry.hasFullPaidLeave = true;
                        entry.waiverWindows.push({ startMins: wsMins, endMins: weMins, type: 'P', request_id: r.id ?? null });
                    }
                } else if (scopeKind === 'MORNING') {
                    if (isUnpaid) {
                        entry.hasApprovedUnpaidHalfMorning = true;
                    } else {
                        entry.hasMorningPaidHalfLeave = true;
                        entry.waiverWindows.push({ startMins: wsMins, endMins: lsMins, type: 'P', request_id: r.id ?? null });
                    }
                } else if (scopeKind === 'AFTERNOON') {
                    if (isUnpaid) {
                        entry.hasApprovedUnpaidHalfAfternoon = true;
                    } else {
                        entry.hasAfternoonPaidHalfLeave = true;
                        entry.waiverWindows.push({ startMins: leMins, endMins: weMins, type: 'P', request_id: r.id ?? null });
                    }
                } else if (dayStartMins !== null && dayEndMins !== null && dayEndMins > dayStartMins) {
                    entry.waiverWindows.push({
                        startMins: dayStartMins,
                        endMins: dayEndMins,
                        type: isUnpaid ? 'KP' : 'P',
                        request_id: r.id ?? null
                    });
                }
            }
        }
    }

    return map;
}

module.exports = {
    MIN_VALID_CHECK_MINUTES,
    MIN_SESSION_MINUTES,
    parseTimeToMinutes,
    formatTimeHHMMSS,
    overlapMinutes,
    computeWaivedMinutesInWindow,
    computeLateAndEarlyMinutes,
    settleForgotCheckOut,
    evaluateMisaDailyAttendance,
    calculateDailyEarnedAmount,
    formatViDateWithWeekday,
    buildDailyAttendanceNote,
    classifyEngineRequestType,
    buildApprovedRequestEffectsByDate
};
