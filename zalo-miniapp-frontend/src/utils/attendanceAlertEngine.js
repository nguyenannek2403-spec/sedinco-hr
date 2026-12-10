/**
 * V75 Real-Time Attendance Alert Engine (Pure Logic)
 * - Phân quyền nghiêm ngặt theo Role:
 *   + worker: luôn bật (attendance_enabled = true).
 *   + accountant: CHỈ bật khi Admin bật quyền `accountant_manual_checkin === true`.
 *   + admin: TUYỆT ĐỐI KHÔNG hiển thị.
 * - Đồng bộ đồng hồ theo Server (server_now_ms) theo múi giờ Việt Nam GMT+7.
 * - Hỗ trợ đầy đủ 2 ca MISA (Ca sáng / Ca chiều), nghỉ nửa ngày, nghỉ phép cả ngày, ngày lễ, Chủ nhật và sau khi đã check-in.
 */

const VIETNAM_UTC_OFFSET_MS = 7 * 3600 * 1000;
export const UPCOMING_ALERT_WINDOW_SECONDS = 4 * 3600; // Hiển thị đếm ngược từ 4 giờ trước giờ vào ca
export const CHECKOUT_REMINDER_WINDOW_SECONDS = 15 * 60; // Nhắc nhẹ 15 phút trước giờ tan ca

const FULL_DAY_COVERED_CODES = new Set([
  "P",
  "KL",
  "L",
  "CT",
  "AUTO_ACCOUNTANT",
  "1",
  "1+OT",
  "OT"
]);

export function canRoleUseAttendanceAlert(user, dynamicPermissions = null) {
  if (!user) return false;
  const role = String(user.role || "").trim().toLowerCase();
  if (role === "admin") return false;
  if (role === "worker") return true;
  if (role === "accountant") {
    if (
      dynamicPermissions &&
      Object.prototype.hasOwnProperty.call(dynamicPermissions, "accountant_manual_checkin")
    ) {
      return Boolean(dynamicPermissions.accountant_manual_checkin);
    }
    if (
      user.dynamic_permissions &&
      Object.prototype.hasOwnProperty.call(user.dynamic_permissions, "accountant_manual_checkin")
    ) {
      return Boolean(user.dynamic_permissions.accountant_manual_checkin);
    }
    return Boolean(user.attendance_enabled);
  }
  return Boolean(user.attendance_enabled);
}

export function hhmmToSecondsOfDay(hhmm, fallbackSeconds = null) {
  if (typeof hhmm !== "string") return fallbackSeconds;
  const match = hhmm.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return fallbackSeconds;
  const h = Math.min(23, Math.max(0, Number(match[1])));
  const m = Math.min(59, Math.max(0, Number(match[2])));
  const s = match[3] !== undefined ? Math.min(59, Math.max(0, Number(match[3]))) : 0;
  return h * 3600 + m * 60 + s;
}

export function parseVietnamClockFromMs(nowMs) {
  const safeMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const vnDate = new Date(safeMs + VIETNAM_UTC_OFFSET_MS);
  const year = vnDate.getUTCFullYear();
  const month = String(vnDate.getUTCMonth() + 1).padStart(2, "0");
  const day = String(vnDate.getUTCDate()).padStart(2, "0");
  const hours = vnDate.getUTCHours();
  const minutes = vnDate.getUTCMinutes();
  const seconds = vnDate.getUTCSeconds();
  return {
    dateStr: `${year}-${month}-${day}`,
    hours,
    minutes,
    seconds,
    secondsOfDay: hours * 3600 + minutes * 60 + seconds
  };
}

export function formatDurationVi(totalSeconds) {
  const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad2 = (n) => String(n).padStart(2, "0");
  if (hrs > 0) {
    return `${hrs} giờ ${pad2(mins)} phút ${pad2(secs)} giây`;
  }
  return `${pad2(mins)} phút ${pad2(secs)} giây`;
}

function normalizeSessions(alertContext, todayData) {
  const rawSessions = Array.isArray(alertContext?.sessions) ? alertContext.sessions : null;
  let list = [];
  if (rawSessions && rawSessions.length > 0) {
    list = rawSessions
      .map((s) => {
        const startSec = hhmmToSecondsOfDay(s?.start, null);
        let endSec = hhmmToSecondsOfDay(s?.end, null);
        if (startSec === null || endSec === null) return null;
        if (endSec <= startSec) endSec += 86400;
        return {
          key: String(s.key || "SHIFT"),
          label: String(s.label || "Ca làm việc"),
          start: String(s.start),
          end: String(s.end),
          startSec,
          endSec
        };
      })
      .filter(Boolean);
  } else if (todayData?.effective_shift_start && todayData?.effective_shift_end) {
    const startSec = hhmmToSecondsOfDay(todayData.effective_shift_start, 8 * 3600);
    let endSec = hhmmToSecondsOfDay(todayData.effective_shift_end, 17 * 3600 + 30 * 60);
    if (endSec <= startSec) endSec += 86400;
    list = [
      {
        key: "SHIFT",
        label: "Ca làm việc",
        start: String(todayData.effective_shift_start),
        end: String(todayData.effective_shift_end),
        startSec,
        endSec
      }
    ];
  }

  return list.sort((a, b) => a.startSec - b.startSec);
}

export function evaluateRealtimeAttendanceAlert({
  todayData = null,
  user = null,
  dynamicPermissions = null,
  nowMs = Date.now()
} = {}) {
  if (!canRoleUseAttendanceAlert(user, dynamicPermissions)) {
    return { visible: false, state: "HIDDEN", suppressReason: "ROLE_DISABLED" };
  }
  if (!todayData) {
    return { visible: false, state: "HIDDEN", suppressReason: "NO_DATA" };
  }

  const ctx = todayData.alert_context || {};
  if (
    todayData.excluded_admin === true ||
    todayData.attendance_enabled === false ||
    ctx.attendance_enabled === false
  ) {
    return { visible: false, state: "HIDDEN", suppressReason: "BACKEND_DISABLED" };
  }

  if (ctx.is_sunday) {
    return { visible: false, state: "HIDDEN", suppressReason: "SUNDAY_OFF" };
  }
  if (ctx.is_holiday || String(ctx.effective_code || "").toUpperCase() === "L") {
    return { visible: false, state: "HIDDEN", suppressReason: "PUBLIC_HOLIDAY" };
  }
  if (ctx.is_period_locked || todayData.is_period_locked) {
    return { visible: false, state: "HIDDEN", suppressReason: "PERIOD_LOCKED" };
  }
  if (ctx.has_approved_full_leave) {
    return { visible: false, state: "HIDDEN", suppressReason: "APPROVED_FULL_LEAVE" };
  }

  const hasCheckedIn = Boolean(ctx.has_checked_in || todayData.today_record?.check_in_time);
  const hasCheckedOut = Boolean(ctx.has_checked_out || todayData.today_record?.check_out_time);
  const effCode = String(
    ctx.effective_code || todayData.today_effective_status?.effective_code || ""
  )
    .trim()
    .toUpperCase();

  if (!hasCheckedIn && FULL_DAY_COVERED_CODES.has(effCode)) {
    return { visible: false, state: "HIDDEN", suppressReason: "FULL_DAY_COVERED" };
  }

  if (hasCheckedIn && hasCheckedOut) {
    return { visible: false, state: "COMPLETED", suppressReason: "DAY_COMPLETED" };
  }

  const sessions = normalizeSessions(ctx, todayData);
  if (sessions.length === 0) {
    return { visible: false, state: "HIDDEN", suppressReason: "NO_ACTIVE_SESSION" };
  }

  const clock = parseVietnamClockFromMs(nowMs);
  const nowSec = clock.secondsOfDay;

  // Đã chấm công vào ca -> NGỪNG NGAY cảnh báo trễ / đếm ngược vào ca!
  if (hasCheckedIn) {
    const lastSession = sessions[sessions.length - 1];
    const secondsToEnd = lastSession.endSec - nowSec;
    if (secondsToEnd > 0 && secondsToEnd <= CHECKOUT_REMINDER_WINDOW_SECONDS) {
      return {
        visible: true,
        state: "CHECKOUT_REMINDER",
        isLateWarning: false,
        isCheckInCountdown: false,
        actionType: "OUT",
        shiftKey: lastSession.key,
        shiftLabel: lastSession.label,
        shiftStart: lastSession.start,
        shiftEnd: lastSession.end,
        diffSeconds: secondsToEnd,
        formattedDuration: formatDurationVi(secondsToEnd),
        title: `SẮP TỚI GIỜ TAN CA (${lastSession.end})`,
        subtitle: `Đã vào ca • ${lastSession.label} (${lastSession.start} – ${lastSession.end})`,
        message: `Còn ${formatDurationVi(secondsToEnd)} nữa là hết giờ làm việc`,
        ctaLabel: "Chấm công ra ca"
      };
    }
    return {
      visible: false,
      state: "CHECKED_IN",
      isLateWarning: false,
      isCheckInCountdown: false,
      suppressReason: "ALREADY_CHECKED_IN"
    };
  }

  // Chưa chấm công vào ca -> Quét từng ca theo thứ tự (hỗ trợ đầy đủ 2 ca sáng / chiều)
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i];

    // Trước giờ vào ca
    if (nowSec < session.startSec) {
      const diffSec = session.startSec - nowSec;
      if (diffSec <= UPCOMING_ALERT_WINDOW_SECONDS) {
        const formatted = formatDurationVi(diffSec);
        const upperShiftLabel = session.label.toUpperCase();
        return {
          visible: true,
          state: "UPCOMING",
          isLateWarning: false,
          isCheckInCountdown: true,
          actionType: "IN",
          shiftKey: session.key,
          shiftLabel: session.label,
          shiftStart: session.start,
          shiftEnd: session.end,
          diffSeconds: diffSec,
          formattedDuration: formatted,
          title: `SẮP TỚI GIỜ LÀM VIỆC (${upperShiftLabel} ${session.start})`,
          subtitle: `${session.label}: ${session.start} – ${session.end}`,
          message: `Còn ${formatted} nữa là tới giờ chấm công`,
          ctaLabel: "Chấm công ngay"
        };
      }
      return {
        visible: false,
        state: "BEFORE_WINDOW",
        suppressReason: "TOO_EARLY"
      };
    }

    // Đang trong khung giờ của ca mà chưa check-in -> CẢNH BÁO TRỄ GIỜ THỜI GIAN THỰC
    if (nowSec >= session.startSec && nowSec < session.endSec) {
      const diffSec = nowSec - session.startSec;
      const formatted = formatDurationVi(diffSec);
      return {
        visible: true,
        state: "LATE",
        isLateWarning: true,
        isCheckInCountdown: false,
        actionType: "IN",
        shiftKey: session.key,
        shiftLabel: session.label,
        shiftStart: session.start,
        shiftEnd: session.end,
        diffSeconds: diffSec,
        formattedDuration: formatted,
        title: "CẢNH BÁO TRỄ GIỜ CHẤM CÔNG",
        subtitle: `${session.label}: ${session.start} – ${session.end}`,
        message: `Bạn đã trễ ${formatted} so với giờ vào ca (${session.start})`,
        ctaLabel: "Chấm công vào ca ngay"
      };
    }
  }

  return {
    visible: false,
    state: "AFTER_HOURS",
    suppressReason: "SHIFT_ENDED"
  };
}
