import { canRoleSelfCheckIn } from "../constants/roles";

/**
 * V76 Dynamic Per-User Shift Notification Engine (Pure Logic)
 * - Tính toán động 100% theo khung giờ T_vào / T_ra riêng của từng nhân sự (1 ca / 2 ca sáng-chiều / ca tối / giờ tùy chỉnh).
 * - Đồng bộ đồng hồ Server (`server_now_ms`) theo múi giờ Việt Nam GMT+7.
 * - 3 khung giờ kích hoạt:
 *   1. Sắp vào ca (`UPCOMING`): [T_vào - preShiftMinutes, T_vào) khi chưa check-in (mặc định 15 phút).
 *   2. Đang trễ ca (`LATE`): [T_vào, T_vào + 90 phút] (trong giờ ca) khi chưa check-in và không nằm trong khung đơn xin đi muộn đã duyệt.
 *   3. Giờ tan làm (`CHECKOUT_DUE`): [T_ra, T_ra + 120 phút] khi đã check-in nhưng chưa check-out (hỗ trợ cả ca đêm vắt qua 00:00).
 * - Chống lặp khi bấm "Để sau" bằng khóa `YYYY-MM-DD_<SHIFT>_<IN|OUT>` trong `sessionStorage`,
 *   kèm ngoại lệ nâng cấp đúng 1 lần nếu bấm "Để sau" lúc còn sớm (`UPCOMING`) nhưng sau đó chuyển sang trễ giờ (`LATE`).
 */

const VIETNAM_UTC_OFFSET_MS = 7 * 3600 * 1000;
export const DEFAULT_PRE_SHIFT_MINUTES = 15;
export const LATE_SHIFT_WINDOW_SECONDS = 90 * 60;
export const CHECKOUT_SHIFT_WINDOW_SECONDS = 120 * 60;
export const SHIFT_ACK_STORAGE_PREFIX = "sedinco_shift_modal_ack:";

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

export function formatShiftDisplayLabel(rawLabel, shiftKey = "") {
  const key = String(shiftKey || "").trim().toUpperCase();
  const label = String(rawLabel || "").trim();
  if (key === "MORNING" || /^ca\s*s[áa]ng$/i.test(label)) return "Ca Sáng";
  if (key === "AFTERNOON" || /^ca\s*chi[ềe]u$/i.test(label)) return "Ca Chiều";
  if (key === "NIGHT" || /^ca\s*t[ốo]i$/i.test(label)) return "Ca Tối";
  return label || "Ca Làm Việc";
}

export function buildShiftAckKey(dateStr, shiftKey, actionType) {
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

export function getShiftAckStage(ackKey, storageOverride = null) {
  if (!ackKey) return "";
  try {
    const store = resolveSessionStorage(storageOverride);
    if (!store) return "";
    return String(store.getItem(`${SHIFT_ACK_STORAGE_PREFIX}${ackKey}`) || "").trim().toUpperCase();
  } catch {
    return "";
  }
}

export function acknowledgeShiftNotification(ackKey, stage, storageOverride = null) {
  if (!ackKey) return false;
  const normalizedStage = String(stage || "OUT").trim().toUpperCase();
  try {
    const store = resolveSessionStorage(storageOverride);
    if (!store) return false;
    store.setItem(`${SHIFT_ACK_STORAGE_PREFIX}${ackKey}`, normalizedStage);
    return true;
  } catch {
    return false;
  }
}

/**
 * Quy tắc chống lặp thông minh (Edge Case 6):
 * - Đã bấm "Để sau" lúc UPCOMING -> ẩn suốt giai đoạn UPCOMING,
 *   nhưng nếu bước sang LATE mà vẫn chưa check-in -> cho phép nhắc lại đúng 1 lần!
 * - Đã bấm "Để sau" lúc LATE hoặc OUT -> tắt hẳn trong lượt ca đó.
 */
export function isSuppressedByAck(ackKey, currentState, storageOverride = null) {
  const ackStage = getShiftAckStage(ackKey, storageOverride);
  if (!ackStage) return false;
  if (ackStage === "LATE" || ackStage === "OUT" || ackStage === "CHECKOUT_DUE") {
    return true;
  }
  if (ackStage === "UPCOMING") {
    return currentState === "UPCOMING";
  }
  return false;
}

function isNowCoveredByWaiver(nowSec, waiverWindows = []) {
  if (!Array.isArray(waiverWindows) || waiverWindows.length === 0) return false;
  return waiverWindows.some((w) => {
    const startMins = Number(w?.start_mins ?? w?.startMins);
    const endMins = Number(w?.end_mins ?? w?.endMins);
    if (!Number.isFinite(startMins) || !Number.isFinite(endMins) || endMins <= startMins) {
      return false;
    }
    return nowSec >= startMins * 60 && nowSec < endMins * 60;
  });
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

export function evaluateShiftNotification({
  todayData = null,
  user = null,
  dynamicPermissions = null,
  nowMs = Date.now(),
  preShiftMinutes = DEFAULT_PRE_SHIFT_MINUTES,
  storage = null
} = {}) {
  // Edge Case 1: Phân quyền Role
  if (!canRoleSelfCheckIn(user, dynamicPermissions)) {
    return { shouldShow: false, state: "HIDDEN", reason: "ROLE_DISABLED" };
  }
  if (!todayData) {
    return { shouldShow: false, state: "HIDDEN", reason: "NO_DATA" };
  }

  const ctx = todayData.alert_context || {};
  if (
    todayData.excluded_admin === true ||
    todayData.attendance_enabled === false ||
    ctx.attendance_enabled === false
  ) {
    return { shouldShow: false, state: "HIDDEN", reason: "BACKEND_DISABLED" };
  }

  // Edge Case 2: Ngày nghỉ, lễ, khóa kỳ, nghỉ phép cả ngày
  if (ctx.is_sunday) {
    return { shouldShow: false, state: "HIDDEN", reason: "SUNDAY_OFF" };
  }
  if (ctx.is_holiday || String(ctx.effective_code || "").toUpperCase() === "L") {
    return { shouldShow: false, state: "HIDDEN", reason: "PUBLIC_HOLIDAY" };
  }
  if (ctx.is_period_locked || todayData.is_period_locked) {
    return { shouldShow: false, state: "HIDDEN", reason: "PERIOD_LOCKED" };
  }
  if (ctx.has_approved_full_leave) {
    return { shouldShow: false, state: "HIDDEN", reason: "APPROVED_FULL_LEAVE" };
  }

  const hasCheckedIn = Boolean(ctx.has_checked_in || todayData.today_record?.check_in_time);
  const hasCheckedOut = Boolean(ctx.has_checked_out || todayData.today_record?.check_out_time);
  const effCode = String(
    ctx.effective_code || todayData.today_effective_status?.effective_code || ""
  )
    .trim()
    .toUpperCase();

  if (!hasCheckedIn && FULL_DAY_COVERED_CODES.has(effCode)) {
    return { shouldShow: false, state: "HIDDEN", reason: "FULL_DAY_COVERED" };
  }

  // Edge Case 3: Đã hoàn thành cả check-in & check-out
  if (hasCheckedIn && hasCheckedOut) {
    return { shouldShow: false, state: "COMPLETED", reason: "DAY_COMPLETED" };
  }

  const clock = parseVietnamClockFromMs(nowMs);
  const nowSec = clock.secondsOfDay;
  const activeDateStr = String(ctx.date || todayData.date || clock.dateStr);
  const sessions = normalizeSessions(ctx, todayData);

  // Edge Case 3 & 5: Đã check-in, chưa check-out -> CHỈ xét khung giờ tan làm [T_ra, T_ra + 120 phút]
  if (hasCheckedIn) {
    // 5a) Ca đêm vắt qua nửa đêm mở từ ngày hôm qua
    if (ctx.overnight_open_shift && ctx.overnight_open_shift.shift_end) {
      const endSec = hhmmToSecondsOfDay(ctx.overnight_open_shift.shift_end, null);
      if (endSec !== null) {
        const diffSec = nowSec - endSec;
        if (diffSec >= 0 && diffSec <= CHECKOUT_SHIFT_WINDOW_SECONDS) {
          const ackKey = buildShiftAckKey(ctx.overnight_open_shift.record_date || activeDateStr, "NIGHT", "OUT");
          if (isSuppressedByAck(ackKey, "CHECKOUT_DUE", storage)) {
            return { shouldShow: false, state: "DEFERRED", reason: "USER_DEFERRED", ackKey };
          }
          const formatted = formatDurationVi(diffSec);
          return {
            shouldShow: true,
            state: "CHECKOUT_DUE",
            ackStage: "OUT",
            ackKey,
            actionType: "OUT",
            shiftKey: "NIGHT",
            shiftLabel: "Ca Tối",
            shiftStart: String(ctx.overnight_open_shift.check_in_time || "").slice(0, 5),
            shiftEnd: String(ctx.overnight_open_shift.shift_end),
            diffSeconds: diffSec,
            formattedDuration: formatted,
            title: "Đã đến giờ tan ca đêm",
            subtitle: `Giờ tan ca: ${ctx.overnight_open_shift.shift_end}`,
            message: `Ca đêm đã kết thúc lúc ${ctx.overnight_open_shift.shift_end}. Vui lòng chấm công ra trước khi nghỉ.`,
            ctaLabel: "Đi tới chấm công ra"
          };
        }
      }
      return { shouldShow: false, state: "WORKING", reason: "OUTSIDE_CHECKOUT_WINDOW" };
    }

    if (sessions.length === 0) {
      return { shouldShow: false, state: "HIDDEN", reason: "NO_ACTIVE_SESSION" };
    }

    const lastSession = sessions[sessions.length - 1];
    const diffSec = nowSec - lastSession.endSec;
    if (diffSec >= 0 && diffSec <= CHECKOUT_SHIFT_WINDOW_SECONDS) {
      const ackKey = buildShiftAckKey(activeDateStr, lastSession.key, "OUT");
      if (isSuppressedByAck(ackKey, "CHECKOUT_DUE", storage)) {
        return { shouldShow: false, state: "DEFERRED", reason: "USER_DEFERRED", ackKey };
      }
      const formatted = formatDurationVi(diffSec);
      return {
        shouldShow: true,
        state: "CHECKOUT_DUE",
        ackStage: "OUT",
        ackKey,
        actionType: "OUT",
        shiftKey: lastSession.key,
        shiftLabel: lastSession.label,
        shiftStart: lastSession.start,
        shiftEnd: lastSession.end,
        diffSeconds: diffSec,
        formattedDuration: formatted,
        title: `Đã đến giờ tan làm (${lastSession.end})`,
        subtitle: `${lastSession.label} • ${lastSession.start} – ${lastSession.end}`,
        message:
          diffSec >= 60
            ? `Đã qua giờ tan ca ${formatted}. Hãy bấm chấm công ra để ghi nhận đủ công hôm nay.`
            : `Đã đến giờ tan ca (${lastSession.end}). Hãy bấm chấm công ra trước khi về.`,
        ctaLabel: "Đi tới chấm công ra"
      };
    }

    return {
      shouldShow: false,
      state: "WORKING",
      reason: diffSec < 0 ? "WORKING_IN_SHIFT" : "OUTSIDE_CHECKOUT_WINDOW"
    };
  }

  // Edge Case 4 & 5: Chưa check-in -> quét theo từng ca động (Ca 1 Sáng -> Ca 2 Chiều / Ca Tối)
  if (sessions.length === 0) {
    return { shouldShow: false, state: "HIDDEN", reason: "NO_ACTIVE_SESSION" };
  }

  const preShiftSec = Math.max(60, Number(preShiftMinutes || DEFAULT_PRE_SHIFT_MINUTES) * 60);

  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i];
    const ackKey = buildShiftAckKey(activeDateStr, session.key, "IN");

    // Khung 1 — Sắp vào ca: [T_vào - preShiftMinutes, T_vào)
    if (nowSec < session.startSec) {
      const diffSec = session.startSec - nowSec;
      if (diffSec <= preShiftSec) {
        if (isSuppressedByAck(ackKey, "UPCOMING", storage)) {
          return { shouldShow: false, state: "DEFERRED", reason: "USER_DEFERRED", ackKey };
        }
        const formatted = formatDurationVi(diffSec);
        return {
          shouldShow: true,
          state: "UPCOMING",
          ackStage: "UPCOMING",
          ackKey,
          actionType: "IN",
          shiftKey: session.key,
          shiftLabel: session.label,
          shiftStart: session.start,
          shiftEnd: session.end,
          diffSeconds: diffSec,
          formattedDuration: formatted,
          title: `Sắp đến giờ vào ${session.label} (${session.start})`,
          subtitle: `Khung giờ làm việc: ${session.start} – ${session.end}`,
          message: `Còn ${formatted} nữa là đến giờ bắt đầu ca làm việc.`,
          ctaLabel: "Đi tới chấm công"
        };
      }
      return { shouldShow: false, state: "BEFORE_WINDOW", reason: "OUTSIDE_PRE_SHIFT_WINDOW" };
    }

    // Khung 2 — Đang trễ ca: [T_vào, T_vào + 90 phút] trong giờ ca
    if (nowSec >= session.startSec && nowSec < session.endSec) {
      const diffSec = nowSec - session.startSec;
      if (diffSec <= LATE_SHIFT_WINDOW_SECONDS) {
        if (isNowCoveredByWaiver(nowSec, ctx.waiver_windows)) {
          return { shouldShow: false, state: "WAIVED", reason: "APPROVED_WAIVER" };
        }
        if (isSuppressedByAck(ackKey, "LATE", storage)) {
          return { shouldShow: false, state: "DEFERRED", reason: "USER_DEFERRED", ackKey };
        }
        const formatted = formatDurationVi(diffSec);
        return {
          shouldShow: true,
          state: "LATE",
          ackStage: "LATE",
          ackKey,
          actionType: "IN",
          shiftKey: session.key,
          shiftLabel: session.label,
          shiftStart: session.start,
          shiftEnd: session.end,
          diffSeconds: diffSec,
          formattedDuration: formatted,
          title: `Bạn đang trễ giờ vào ${session.label}`,
          subtitle: `Giờ quy định: ${session.start} – ${session.end}`,
          message: `Bạn đã trễ ${formatted} so với giờ vào ca (${session.start}) và chưa chấm công vào.`,
          ctaLabel: "Đi tới chấm công"
        };
      }
      // Quá +90p cho ca hiện tại -> chuyển sang theo dõi ca tiếp theo (VD: Ca Chiều)
      continue;
    }
  }

  return { shouldShow: false, state: "AFTER_HOURS", reason: "OUTSIDE_ALL_WINDOWS" };
}
