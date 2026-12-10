import React, { useState, useEffect, useCallback, useRef } from "react";
import { Clock, AlertTriangle, LogOut, X } from "lucide-react";
import { safeGet } from "../utils/api";
import {
  canRoleUseAttendanceAlert,
  evaluateRealtimeAttendanceAlert,
  isReminderDismissed,
  dismissReminderForSession
} from "../utils/attendanceAlertEngine";

/**
 * V75.1 Tab-Aware Floating Attendance Reminder Pill (Single Responsibility UI):
 * - KHÔNG chứa form chấm công, KHÔNG gọi camera và KHÔNG gọi API check-in/check-out.
 * - Chỉ hiển thị thanh nhắc thời gian thực ngắn gọn phía trên Bottom Navigation Bar
 *   và điều hướng người dùng về thẳng tab Chấm công chính khi chạm vào.
 * - Tự động ẩn khi:
 *   + Role không được cấp quyền chấm công (admin, hoặc accountant khi tắt `accountant_manual_checkin`).
 *   + Đang đứng sẵn ở tab Chấm công chính (`isOnAttendanceTab === true`).
 *   + Người dùng bấm nút `✕` tạm ẩn trong cùng lượt ca (`sessionStorage` theo `YYYY-MM-DD_<SHIFT>_<IN|OUT>`).
 *   + Đã chấm công xong, ngày Chủ nhật, ngày lễ, hoặc có đơn nghỉ phép/công tác đã duyệt.
 */
export default function FloatingAttendanceReminder({
  currentUser = null,
  dynamicPermissions = null,
  isOnAttendanceTab = false,
  refreshSignal = 0,
  onNavigateToAttendance = null,
  initialTodayData = null,
  initialNowMs = null,
  storage = null
}) {
  const isRoleEnabled = canRoleUseAttendanceAlert(currentUser, dynamicPermissions);
  const [todayData, setTodayData] = useState(initialTodayData);
  const [nowMs, setNowMs] = useState(() =>
    Number.isFinite(Number(initialNowMs)) ? Number(initialNowMs) : Date.now()
  );
  const [dismissedKey, setDismissedKey] = useState("");
  const clockOffsetMsRef = useRef(
    initialTodayData && Number.isFinite(Number(initialTodayData.server_now_ms))
      ? Number(initialTodayData.server_now_ms) -
          (Number.isFinite(Number(initialNowMs)) ? Number(initialNowMs) : Date.now())
      : 0
  );

  const fetchTodayContext = useCallback(async () => {
    if (!isRoleEnabled || initialTodayData) return;
    try {
      const res = await safeGet("/attendance/today");
      if (res?.success && res.data) {
        const data = res.data;
        if (Number.isFinite(Number(data.server_now_ms))) {
          const offset = Number(data.server_now_ms) - Date.now();
          clockOffsetMsRef.current = offset;
          setNowMs(Date.now() + offset);
        }
        setTodayData(data);
      }
    } catch {
      // Giữ trạng thái gần nhất nếu mất mạng tạm thời
    }
  }, [isRoleEnabled, initialTodayData]);

  useEffect(() => {
    if (!isRoleEnabled) {
      setTodayData(null);
      return;
    }
    fetchTodayContext();
  }, [isRoleEnabled, fetchTodayContext, refreshSignal]);

  useEffect(() => {
    if (!isRoleEnabled || initialTodayData || typeof window === "undefined") {
      return undefined;
    }
    const handleRefreshEvent = () => {
      fetchTodayContext();
    };
    const handleVisibility = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        fetchTodayContext();
      }
    };
    window.addEventListener("sedinco:attendance-updated", handleRefreshEvent);
    window.addEventListener("sedinco:requests-updated", handleRefreshEvent);
    window.addEventListener("focus", handleRefreshEvent);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("sedinco:attendance-updated", handleRefreshEvent);
      window.removeEventListener("sedinco:requests-updated", handleRefreshEvent);
      window.removeEventListener("focus", handleRefreshEvent);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [isRoleEnabled, initialTodayData, fetchTodayContext]);

  const alert = evaluateRealtimeAttendanceAlert({
    todayData,
    user: currentUser,
    dynamicPermissions,
    isOnAttendanceTab,
    nowMs
  });

  const isCompleted = alert.state === "COMPLETED";

  useEffect(() => {
    if (
      !isRoleEnabled ||
      isOnAttendanceTab ||
      isCompleted ||
      Number.isFinite(Number(initialNowMs))
    ) {
      return undefined;
    }
    const timerId = setInterval(() => {
      setNowMs(Date.now() + clockOffsetMsRef.current);
    }, 1000);
    return () => clearInterval(timerId);
  }, [isRoleEnabled, isOnAttendanceTab, isCompleted, initialNowMs]);

  if (!isRoleEnabled || isOnAttendanceTab || !alert.visible) {
    return null;
  }

  if (
    alert.dismissKey &&
    (dismissedKey === alert.dismissKey || isReminderDismissed(alert.dismissKey, storage))
  ) {
    return null;
  }

  const isLate = alert.state === "LATE";
  const isCheckout = alert.state === "CHECKOUT_DUE";

  const pillToneClass = isLate
    ? "bg-[#E11D48] text-white border-rose-400/80 shadow-rose-600/35"
    : isCheckout
    ? "bg-[#0068FF] text-white border-blue-400/80 shadow-blue-600/30"
    : "bg-amber-500 text-white border-amber-400/80 shadow-amber-500/30";

  const IconComponent = isLate ? AlertTriangle : isCheckout ? LogOut : Clock;

  const handleDismiss = (e) => {
    e.stopPropagation();
    if (alert.dismissKey) {
      dismissReminderForSession(alert.dismissKey, storage);
      setDismissedKey(alert.dismissKey);
    }
  };

  const handleNavigate = () => {
    if (typeof onNavigateToAttendance === "function") {
      onNavigateToAttendance(alert);
    }
  };

  return (
    <div
      role={isLate ? "alert" : "status"}
      aria-live={isLate ? "assertive" : "polite"}
      data-testid="floating-attendance-reminder"
      data-reminder-state={alert.state}
      data-dismiss-key={alert.dismissKey || ""}
      className="fixed bottom-[calc(var(--zaui-safe-area-inset-bottom,0px)+68px)] left-3 right-3 max-w-[460px] mx-auto z-30 pointer-events-auto"
    >
      <div
        className={`rounded-2xl border shadow-xl flex items-center gap-2 p-2 pl-3.5 transition-colors ${pillToneClass}`}
      >
        <button
          type="button"
          data-testid="floating-attendance-reminder-cta"
          onClick={handleNavigate}
          className="flex-1 min-w-0 min-h-[40px] flex items-center gap-2.5 text-left cursor-pointer active:opacity-90"
        >
          <span
            className="w-8 h-8 rounded-xl bg-white/20 flex items-center justify-center shrink-0"
            aria-hidden="true"
          >
            <IconComponent className={`w-4 h-4 ${isLate ? "animate-pulse" : ""}`} />
          </span>
          <span
            data-testid="floating-attendance-reminder-message"
            className="text-[13px] sm:text-sm font-extrabold leading-snug tabular-nums whitespace-normal break-words"
          >
            {alert.message}
          </span>
        </button>

        <button
          type="button"
          data-testid="floating-attendance-reminder-dismiss"
          onClick={handleDismiss}
          aria-label="Tạm ẩn nhắc chấm công"
          title="Tạm ẩn trong ca này"
          className="w-9 h-9 rounded-xl bg-white/15 hover:bg-white/25 active:bg-white/30 text-white flex items-center justify-center shrink-0 cursor-pointer transition-colors"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}
