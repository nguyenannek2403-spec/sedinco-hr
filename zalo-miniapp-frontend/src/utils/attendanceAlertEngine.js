/**
 * V75.1 Tab-Aware Real-Time Attendance Reminder Engine (Pure Logic)
 * - Phân quyền nghiêm ngặt theo Role:
 *   + worker: luôn bật (attendance_enabled = true).
 *   + accountant: CHỈ bật khi Admin bật quyền `accountant_manual_checkin === true`.
 *   + admin: TUYỆT ĐỐI KHÔNG hiển thị.
 * - Ẩn tự động khi người dùng đang đứng ở tab Chấm công chính (`isOnAttendanceTab === true`).
 * - Đồng bộ đồng hồ theo Server (`server_now_ms`) theo múi giờ Việt Nam GMT+7.
 * - 3 mốc kích hoạt chính xác:
 *   + Mốc 1 (UPCOMING): Từ -5 phút trước giờ vào ca đến trước giờ vào ca (chưa check-in).
 *   + Mốc 2 (LATE): Từ 0 phút đến +60 phút sau giờ vào ca (chưa check-in, trong khung giờ ca).
 *   + Mốc 3 (CHECKOUT_DUE): Từ 0 phút đến +120 phút sau giờ tan ca (đã check-in, chưa check-out).
 * - Loại trừ tuyệt đối Chủ nhật, Ngày lễ, Kỳ đã khóa và Đơn nghỉ phép / công tác đã duyệt.
 */

const VIETNAM_UTC_OFFSET_MS = 7 * 3600 * 1000;
export const UPCOMING_REMINDER_WINDOW_SECONDS = 5 * 60; // -5 phút trước giờ vào ca
export const LATE_REMINDER_WINDOW_SECONDS = 60 * 60; // +60 phút sau giờ vào ca
export const CHECKOUT_REMINDER_WINDOW_SECONDS = 120 * 60; // +120 phút sau giờ tan ca
export const DISMISS_STORAGE_PREFIX = "sedinco_att_reminder_dismissed:";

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

export function formatCompactDurationVi(totalSeconds) {
  const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  const pad2 = (n) => String(n).padStart(2, "0");
  return `${pad2(mins)}p ${pad2(secs)}s`;
}

export function formatShiftDisplayLabel(rawLabel, shiftKey = "") {
  const key = String(shiftKey || "").trim().toUpperCase();
  const label = String(rawLabel || "").trim();
  if (key === "MORNING" || /^ca\s*s[áa]ng$/i.test(label)) return "Ca Sáng";
  if (key === "AFTERNOON" || /^ca\s*chi[ềe]u$/i.test(label)) return "Ca Chiều";
  if (key === "NIGHT" || /^ca\s*t[ốo]i$/i.test(label)) return "Ca Tối";
  return label || "Ca Làm Việc";
}

export function buildReminderDismissKey(dateStr, shiftKey, actionType) {
  const cleanDate = String(dateStr || "").trim() || "UNKNOWN_DATE";
  const cleanShift = String(shiftKey || "SHIFT").trim().toUpperCase();
  const cleanAction = String(actionType || "IN").trim().toUpperCase() === "OUT" ? "OUT" : "IN";
  return `${cleanDate}_${cleanShift}_${cleanAction}`;
}

function resolveSessionStorage(storageOverride = null) {
  if (storageOverride) return storageOverride;
  if (typeof window !== "undefined" && window.sessionStorage) {
    return window.sessionStorage;
  }
  return null;
}

export function isReminderDismissed(dismissKey, storageOverride = null) {
  if (!dismissKey) return false;
  try {
    const store = resolveSessionStorage(storageOverride);
    if (!store) return false;
    return store.getItem(`${DISMISS_STORAGE_PREFIX}${dismissKey}`) === "1";
  } catch {
    return false;
  }
}

export function dismissReminderForSession(dismissKey, storageOverride = null) {
  if (!dismissKey) return false;
  try {
    const store = resolveSessionStorage(storageOverride);
    if (!store) return false;
    store.setItem(`${DISMISS_STORAGE_PREFIX}${dismissKey}`, "1");
    return true;
  } catch {
    return false;
  }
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
        const key = String(s.key || "SHIFT").toUpperCase();
        return {
          key,
          label: formatShiftDisplayLabel(s.label, key),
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
        label: "Ca Làm Việc",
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
  isOnAttendanceTab = false,
  nowMs = Date.now()
} = {}) {
  if (!canRoleUseAttendanceAlert(user, dynamicPermissions)) {
    return { visible: false, state: "HIDDEN", suppressReason: "ROLE_DISABLED" };
  }
  if (isOnAttendanceTab) {
    return { visible: false, state: "ON_ATTENDANCE_TAB", suppressReason: "ALREADY_ON_ATTENDANCE_TAB" };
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
  const activeDateStr = String(ctx.date || todayData.date || clock.dateStr);

  // MỐC 3 — Đã check-in, chưa check-out: kích hoạt từ 0 phút đến +120 phút sau giờ tan ca
  if (hasCheckedIn) {
    const lastSession = sessions[sessions.length - 1];
    const secondsPastEnd = nowSec - lastSession.endSec;
    if (secondsPastEnd >= 0 && secondsPastEnd <= CHECKOUT_REMINDER_WINDOW_SECONDS) {
      return {
        visible: true,
        state: "CHECKOUT_DUE",
        actionType: "OUT",
        shiftKey: lastSession.key,
        shiftLabel: lastSession.label,
        shiftStart: lastSession.start,
        shiftEnd: lastSession.end,
        diffSeconds: secondsPastEnd,
        formattedDuration: formatCompactDurationVi(secondsPastEnd),
        dismissKey: buildReminderDismissKey(activeDateStr, lastSession.key, "OUT"),
        message: `Đã đến giờ tan làm (${lastSession.end}) · Chạm để chấm công ra →`
      };
    }
    return {
      visible: false,
      state: "CHECKED_IN",
      suppressReason: secondsPastEnd < 0 ? "WORKING_IN_SHIFT" : "CHECKOUT_WINDOW_EXPIRED"
    };
  }

  // CHƯA CHECK-IN -> Quét từng ca theo thứ tự (hỗ trợ đầy đủ Ca 1 sáng & Ca 2 chiều)
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i];

    // MỐC 1 — Trước 5 phút giờ vào làm (-5p -> trước 0p)
    if (nowSec < session.startSec) {
      const diffSec = session.startSec - nowSec;
      if (diffSec <= UPCOMING_REMINDER_WINDOW_SECONDS) {
        const compact = formatCompactDurationVi(diffSec);
        return {
          visible: true,
          state: "UPCOMING",
          actionType: "IN",
          shiftKey: session.key,
          shiftLabel: session.label,
          shiftStart: session.start,
          shiftEnd: session.end,
          diffSeconds: diffSec,
          formattedDuration: compact,
          dismissKey: buildReminderDismissKey(activeDateStr, session.key, "IN"),
          message: `Sắp vào ${session.label} · Còn ${compact} · Chạm để chấm công →`
        };
      }
      return {
        visible: false,
        state: "BEFORE_WINDOW",
        suppressReason: "OUTSIDE_UPCOMING_WINDOW"
      };
    }

    // MỐC 2 — Đã quá giờ vào ca (0p -> +60p) trong khung giờ ca
    if (nowSec >= session.startSec && nowSec < session.endSec) {
      const diffSec = nowSec - session.startSec;
      if (diffSec <= LATE_REMINDER_WINDOW_SECONDS) {
        const compact = formatCompactDurationVi(diffSec);
        return {
          visible: true,
          state: "LATE",
          actionType: "IN",
          shiftKey: session.key,
          shiftLabel: session.label,
          shiftStart: session.start,
          shiftEnd: session.end,
          diffSeconds: diffSec,
          formattedDuration: compact,
          dismissKey: buildReminderDismissKey(activeDateStr, session.key, "IN"),
          message: `Bạn đang trễ ${compact} (${session.label} ${session.start}) · Chạm để chấm công →`
        };
      }
      // Quá +60p cho ca hiện tại -> không spam thêm, tiếp tục xét ca tiếp theo nếu có (VD Ca Chiều)
      continue;
    }
  }

  return {
    visible: false,
    state: "AFTER_HOURS",
    suppressReason: "OUTSIDE_ACTIVE_WINDOWS"
  };
}
