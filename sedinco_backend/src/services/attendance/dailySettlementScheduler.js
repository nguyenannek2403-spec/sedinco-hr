'use strict';

const { logWarning } = require('../../utils/structuredLogger');
const {
    settleForgotCheckOut,
    buildApprovedRequestEffectsByDate
} = require('../../utils/misaWorkdayEngine');
const {
    getVietnamDateString,
    getDaysInMonth,
    isSundayIsoDate,
    isWeeklyOffDate
} = require('../../utils/timeHelper');
const { findHolidayForDate, expandHolidaysWithCompensatory } = require('../../utils/vnHolidaysCatalog');

function resolveDb(deps) {
    return (deps && deps.db) ? deps.db : require('../../config/db');
}

function resolveGetAccountantPermissions(deps) {
    return (deps && deps.getAccountantPermissions)
        ? deps.getAccountantPermissions
        : require('../../middlewares/authMiddleware').getAccountantPermissions;
}

function resolveWithAdvisoryLock(deps) {
    return (deps && deps.withAdvisoryLock)
        ? deps.withAdvisoryLock
        : require('../../utils/schedulerLock').withAdvisoryLock;
}

/**
 * V65 Next-Day Unpaid-Leave Settlement ("Sang ngày mới mới chốt ngày cũ" theo GMT+7):
 * - Với ngày hôm nay (targetDateStr >= todayVN): KHÔNG BAO GIỜ tự động đánh dấu Nghỉ không lương.
 * - Chỉ khi bước sang ngày mới (targetDateStr < todayVN):
 *   Nếu ngày cũ đó là ngày làm việc bình thường (không phải Chủ nhật, không phải Ngày lễ,
 *   không có đơn nghỉ có lương đã duyệt, không có dữ liệu chấm công hợp lệ và chưa bị Admin chỉnh công tay)
 *   -> Tự động tính / chốt là Nghỉ không lương ('KL', 0 công).
 */
async function settlePastUnpaidLeaveDays(service, {
    targetDateStr = null,
    todayOverride = null,
    ma_nv = null,
    persist = false,
    forceManualSettle = false
} = {}, deps = {}) {
    const db = resolveDb(deps);
    const getAccountantPermissions = resolveGetAccountantPermissions(deps);
    const { fetchCompanyShiftSettings, normalizeTimeHHMM, createEmptyDateRequestEffect } = deps;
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
        const res = await service.ensurePastUnclosedCheckinsSettled(null, null, {
            todayOverride: todayVN,
            employeeId: ma_nv || null
        }).catch(() => ({ settled_count: 0 }));
        return res;
    };

    const csPre = await fetchCompanyShiftSettings(db.query).catch(() => ({}));
    if (isWeeklyOffDate(targetIso, csPre)) {
        await settleForgotCheckinsForDate();
        return {
            settled_count: 0,
            auto_accountant_count: 0,
            settled_records: [],
            skipped_reason: 'WEEKLY_OFF_NON_WORKING_DAY',
            today_vn: todayVN,
            target_date: targetIso
        };
    }

    const allHolidays = await db.query(
        "SELECT id, holiday_name, DATE_FORMAT(start_date, '%Y-%m-%d') as start_date, DATE_FORMAT(end_date, '%Y-%m-%d') as end_date, COALESCE(salary_multiplier, 3.00) as salary_multiplier, COALESCE(is_compensatory, 0) as is_compensatory FROM public_holidays"
    ).catch(() => []);
    const expandedHolidays = expandHolidaysWithCompensatory(allHolidays || [], csPre);
    const matchedHol = findHolidayForDate(expandedHolidays, targetIso);
    if (matchedHol) {
        await settleForgotCheckinsForDate();
        return {
            settled_count: 0,
            auto_accountant_count: 0,
            settled_records: [],
            skipped_reason: 'PUBLIC_HOLIDAY',
            holiday_name: matchedHol.holiday_name,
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
    let empSql = "SELECT ma_nv, ho_ten, role, status, is_locked, DATE_FORMAT(ngay_bat_dau_lam, '%Y-%m-%d') as ngay_bat_dau_lam, DATE_FORMAT(termination_date, '%Y-%m-%d') as termination_date, COALESCE(shift_type, 'FULL_DAY') as shift_type, custom_start_time, custom_end_time FROM employees WHERE status != 'inactive' AND deleted_at IS NULL AND (is_locked = 0 OR is_locked IS NULL) AND (role IS NULL OR role != 'admin')";
    if (ma_nv) {
        empSql += ' AND ma_nv = ?';
        empParams.push(ma_nv);
    }
    const [activeEmps, existingLogs, approvedLeaves, cs] = await Promise.all([
        db.query(empSql, empParams),
        db.query(
            `SELECT employee_id, status, check_in_time, check_out_time, late_minutes,
                    work_credit, duration_status, COALESCE(shift_type, 'FULL_DAY') as shift_type, proxy_by
             FROM attendance_logs
             WHERE record_date = ?${ma_nv ? ' AND employee_id = ?' : ''}`,
            ma_nv ? [targetIso, ma_nv] : [targetIso]
        ),
        db.query(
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
        fetchCompanyShiftSettings(db.query)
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
        // V78: Không chốt KL / quên checkout cho ngày nằm ngoài khoảng công tác (trước ngày nhận việc hoặc sau ngày nghỉ việc)
        if (emp.ngay_bat_dau_lam && targetIso < emp.ngay_bat_dau_lam) continue;
        if (emp.termination_date && targetIso > emp.termination_date) continue;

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
                    graceMode: cs.grace_mode || 'DEDUCT_GRACE',
                    forgotCheckoutPolicy: cs.forgot_checkout_policy || 'INCOMPLETE_ZERO',
                    approvedWaiverWindows: eff.waiverWindows,
                    existingLateMinutes: log.late_minutes,
                    hasMorningPaidLeave: eff.hasMorningPaidHalfLeave,
                    hasAfternoonPaidLeave: eff.hasAfternoonPaidHalfLeave,
                    hasMorningUnpaidLeave: eff.hasApprovedUnpaidHalfMorning,
                    hasAfternoonUnpaidLeave: eff.hasApprovedUnpaidHalfAfternoon,
                    hasMorningBusinessTrip: eff.hasMorningBusinessTrip,
                    hasAfternoonBusinessTrip: eff.hasAfternoonBusinessTrip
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
                    await db.query(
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

        if (
            eff.hasFullPaidLeave ||
            eff.hasMorningPaidHalfLeave ||
            eff.hasAfternoonPaidHalfLeave ||
            eff.hasFullStatutoryLeave ||
            eff.hasSickLeave ||
            eff.hasBusinessTrip ||
            eff.hasMorningBusinessTrip ||
            eff.hasAfternoonBusinessTrip
        ) {
            continue;
        }

        // V66: Khi Kế toán đang ở chế độ tự động tính công (công tắc TẮT), ngày công T2-T7 tạo 1.0 công thực thay vì chốt KL
        if (emp.role === 'accountant' && !accountantManualEnabled) {
            if (persist && !log) {
                const syncRes = await service.syncAccountantAutoAttendance({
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
            await db.query(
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
async function syncAccountantAutoAttendance(service, {
    ma_nv = null,
    startDateStr = null,
    endDateStr = null,
    todayOverride = null,
    excludeDates = [],
    forceRun = false
} = {}, deps = {}) {
    const db = resolveDb(deps);
    const getAccountantPermissions = resolveGetAccountantPermissions(deps);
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
    const accountants = await db.query(empSql, empParams).catch(() => []);
    if (!accountants || accountants.length === 0) {
        return { inserted_count: 0, skipped_reason: 'NO_ACTIVE_ACCOUNTANT', today_vn: todayVN };
    }

    const excludedSet = new Set((excludeDates || []).map((d) => String(d).slice(0, 10)));
    const csAuto = await db.query('SELECT saturday_mode, standard_workdays_mode FROM company_settings LIMIT 1').catch(() => []);
    const autoSettings = (csAuto && csAuto[0]) ? csAuto[0] : {};
    const rawHolidays = await db.query(
        "SELECT id, holiday_name, DATE_FORMAT(start_date, '%Y-%m-%d') as start_date, DATE_FORMAT(end_date, '%Y-%m-%d') as end_date, COALESCE(salary_multiplier, 3.00) as salary_multiplier, COALESCE(is_compensatory, 0) as is_compensatory FROM public_holidays"
    ).catch(() => []);
    const holidays = expandHolidaysWithCompensatory(rawHolidays || [], autoSettings);

    const workingDates = [];
    let cursorMs = new Date(`${startIso}T00:00:00+07:00`).getTime();
    const endMs = new Date(`${endIso}T00:00:00+07:00`).getTime();
    while (cursorMs <= endMs) {
        const iso = getVietnamDateString(new Date(cursorMs));
        if (!excludedSet.has(iso) && !isWeeklyOffDate(iso, autoSettings)) {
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
        db.query(
            `SELECT employee_id, DATE_FORMAT(record_date, '%Y-%m-%d') as record_date
             FROM attendance_logs
             WHERE employee_id IN (${placeholders}) AND record_date >= ? AND record_date <= ?`,
            [...empIds, startIso, endIso]
        ).catch(() => []),
        // V78 FIX (TC-40): Kiểm tra cả khoảng start_datetime..end_datetime cho đơn nghỉ nhiều ngày!
        db.query(
            `SELECT employee_id,
                    DATE_FORMAT(request_date, '%Y-%m-%d') as request_date,
                    DATE_FORMAT(start_datetime, '%Y-%m-%d') as start_iso,
                    DATE_FORMAT(end_datetime, '%Y-%m-%d') as end_iso
             FROM requests
             WHERE employee_id IN (${placeholders})
               AND status = 'approved'
               AND (
                   (start_datetime IS NOT NULL AND end_datetime IS NOT NULL AND start_datetime <= ? AND end_datetime >= ?)
                   OR (request_date >= ? AND request_date <= ?)
               )`,
            [...empIds, `${endIso} 23:59:59`, `${startIso} 00:00:00`, startIso, endIso]
        ).catch(() => [])
    ]);

    const existingKey = new Set((existingRows || []).map((r) => `${r.employee_id}::${r.record_date}`));
    const reqKey = new Set();
    for (const r of approvedReqRows || []) {
        const sIso = r.start_iso || r.request_date;
        const eIso = r.end_iso || sIso;
        if (!sIso) continue;
        let dMs = new Date(`${sIso}T00:00:00+07:00`).getTime();
        const dEndMs = new Date(`${eIso}T00:00:00+07:00`).getTime();
        let guard = 0;
        while (dMs <= dEndMs && guard < 62) {
            const iso = getVietnamDateString(new Date(dMs));
            reqKey.add(`${r.employee_id}::${iso}`);
            dMs += 24 * 3600 * 1000;
            guard += 1;
        }
    }

    let insertedCount = 0;
    for (const emp of accountants) {
        for (const iso of workingDates) {
            const key = `${emp.ma_nv}::${iso}`;
            if (existingKey.has(key) || reqKey.has(key)) continue;
            const result = await db.query(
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
async function ensureAccountantAutoAttendanceForPeriod(service, month, year, { ma_nv = null, todayOverride = null } = {}) {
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

    return service.syncAccountantAutoAttendance({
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
async function handleAccountantManualCheckinTransition(service, { enabled, todayOverride = null } = {}, deps = {}) {
    const db = resolveDb(deps);
    const todayVN = todayOverride || getVietnamDateString(new Date());
    const [todayY, todayM] = todayVN.split('-').map(Number);
    const padM = String(todayM).padStart(2, '0');
    const monthStartIso = `${todayY}-${padM}-01`;
    const todayEpoch = new Date(`${todayVN}T00:00:00+07:00`).getTime();
    const yesterdayIso = getVietnamDateString(new Date(todayEpoch - 24 * 3600 * 1000));

    if (enabled) {
        if (yesterdayIso >= monthStartIso) {
            await service.syncAccountantAutoAttendance({
                startDateStr: monthStartIso,
                endDateStr: yesterdayIso,
                todayOverride: todayVN,
                forceRun: true
            }).catch(() => null);
        }
        const cleared = await db.query(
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

    const accountants = await db.query(
        "SELECT ma_nv FROM employees WHERE role = 'accountant' AND status != 'inactive' AND (is_locked = 0 OR is_locked IS NULL)"
    ).catch(() => []);
    if (yesterdayIso >= monthStartIso && accountants.length > 0) {
        let cursorMs = new Date(`${monthStartIso}T00:00:00+07:00`).getTime();
        const yesterdayMs = new Date(`${yesterdayIso}T00:00:00+07:00`).getTime();
        while (cursorMs <= yesterdayMs) {
            const iso = getVietnamDateString(new Date(cursorMs));
            for (const acc of accountants) {
                await service.settlePastUnpaidLeaveDays({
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
async function runDailyNextDaySettlementTick(service, { todayOverride = null } = {}) {
    const todayVN = todayOverride || getVietnamDateString(new Date());
    const todayEpoch = new Date(`${todayVN}T00:00:00+07:00`).getTime();
    const yesterdayVN = getVietnamDateString(new Date(todayEpoch - 24 * 3600 * 1000));
    const [todayY, todayM] = todayVN.split('-').map(Number);
    const [yestY, yestM] = yesterdayVN.split('-').map(Number);

    const unpaidRes = await service.settlePastUnpaidLeaveDays({
        targetDateStr: yesterdayVN,
        todayOverride: todayVN,
        persist: true
    }).catch(() => null);

    const forgotHealRes = await service.ensurePastUnclosedCheckinsSettled(null, null, {
        todayOverride: todayVN
    }).catch(() => null);

    const currPeriodRes = await service.ensureAccountantAutoAttendanceForPeriod(todayM, todayY, {
        todayOverride: todayVN
    }).catch(() => null);

    let prevPeriodRes = null;
    if (yestM !== todayM || yestY !== todayY) {
        prevPeriodRes = await service.ensureAccountantAutoAttendanceForPeriod(yestM, yestY, {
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
function startDailyAttendanceSettlementScheduler(service, deps = {}) {
    if (process.env.NODE_ENV === 'test') return null;
    if (service._dailySchedulerTimer) return service._dailySchedulerTimer;

    const withAdvisoryLock = resolveWithAdvisoryLock(deps);
    let lastRunDateVN = null;
    const runDailyTick = async () => {
        try {
            const now = new Date();
            const { getVietnamTimeString } = require('../../utils/timeHelper');
            const todayVN = getVietnamDateString(now);
            const timeVN = getVietnamTimeString(now);
            if (lastRunDateVN === todayVN) return;
            if (timeVN < '00:00:00') return;
            const lockRes = await withAdvisoryLock(
                'sedinco:daily_attendance_settlement',
                () => service.runDailyNextDaySettlementTick({ todayOverride: todayVN }),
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
    service._dailySchedulerTimer = setInterval(runDailyTick, 30 * 1000);
    if (typeof service._dailySchedulerTimer.unref === 'function') {
        service._dailySchedulerTimer.unref();
    }
    return service._dailySchedulerTimer;
}

function stopDailyAttendanceSettlementScheduler(service) {
    if (service._dailySchedulerTimer) {
        clearInterval(service._dailySchedulerTimer);
        service._dailySchedulerTimer = null;
    }
}

module.exports = {
    settlePastUnpaidLeaveDays,
    syncAccountantAutoAttendance,
    ensureAccountantAutoAttendanceForPeriod,
    handleAccountantManualCheckinTransition,
    runDailyNextDaySettlementTick,
    startDailyAttendanceSettlementScheduler,
    stopDailyAttendanceSettlementScheduler
};
