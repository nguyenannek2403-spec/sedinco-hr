import React, { useState, useEffect, useCallback, useRef } from "react";
import { Clock, AlertTriangle, ArrowRight, CheckCircle2 } from "lucide-react";
import { safeGet } from "../utils/api";
import {
  canRoleUseAttendanceAlert,
  evaluateRealtimeAttendanceAlert
} from "../utils/attendanceAlertEngine";

/**
 * V75 Permission-Gated Hero Real-Time Attendance Alert Card:
 * - Chỉ hiển thị cho role có bật quyền chấm công (worker mặc định bật; accountant CHỈ khi Admin bật `accountant_manual_checkin`; admin KHÔNG BAO GIỜ hiển thị).
 * - Đồng bộ đồng hồ theo Server (server_now_ms), cập nhật từng giây (1000ms) và dọn sạch `clearInterval` khi unmount.
 * - Typography cỡ lớn, tương phản cao, `whitespace-normal break-words` chống cắt chữ trên màn hình 360px.
 */
export default function RealtimeAttendanceAlertCard({
  currentUser = null,
  dynamicPermissions = null,
  refreshSignal = 0,
  onActionClick = null,
  initialTodayData = null,
  initialNowMs = null,
  className = ""
}) {
  const isRoleEnabled = canRoleUseAttendanceAlert(currentUser, dynamicPermissions);
  const [todayData, setTodayData] = useState(initialTodayData);
  const [nowMs, setNowMs] = useState(() =>
    Number.isFinite(Number(initialNowMs)) ? Number(initialNowMs) : Date.now()
  );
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
      // Giữ trạng thái hiện tại nếu mất mạng tạm thời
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

  useEffect(() => {
    if (!isRoleEnabled || Number.isFinite(Number(initialNowMs))) {
      return undefined;
    }
    const timerId = setInterval(() => {
      setNowMs(Date.now() + clockOffsetMsRef.current);
    }, 1000);
    return () => clearInterval(timerId);
  }, [isRoleEnabled, initialNowMs]);

  if (!isRoleEnabled) {
    return null;
  }

  const alert = evaluateRealtimeAttendanceAlert({
    todayData,
    user: currentUser,
    dynamicPermissions,
    nowMs
  });

  if (!alert.visible) {
    return null;
  }

  const isLate = alert.state === "LATE";
  const isCheckout = alert.state === "CHECKOUT_REMINDER";

  const cardToneClass = isLate
    ? "bg-gradient-to-br from-rose-50 via-red-50 to-rose-100/95 border-2 border-rose-500 text-rose-950 dark:from-rose-950/75 dark:via-red-950/60 dark:to-rose-900/50 dark:border-rose-500 dark:text-rose-50"
    : isCheckout
    ? "bg-gradient-to-br from-sky-50 via-blue-50 to-indigo-50/90 border-2 border-[#0068FF]/50 text-slate-900 dark:from-blue-950/60 dark:via-slate-900 dark:to-indigo-950/50 dark:border-blue-500/60 dark:text-slate-100"
    : "bg-gradient-to-br from-amber-50 via-orange-50 to-amber-100/90 border-2 border-amber-400 text-amber-950 dark:from-amber-950/70 dark:via-orange-950/55 dark:to-amber-900/45 dark:border-amber-500/70 dark:text-amber-50";

  const iconBgClass = isLate
    ? "bg-[#E11D48] text-white shadow-md shadow-rose-500/30"
    : isCheckout
    ? "bg-[#0068FF] text-white shadow-md shadow-blue-500/25"
    : "bg-amber-500 text-white shadow-md shadow-amber-500/30";

  const badgeClass = isLate
    ? "bg-rose-100 text-rose-800 border border-rose-300 dark:bg-rose-900/60 dark:text-rose-200 dark:border-rose-700"
    : isCheckout
    ? "bg-blue-100 text-[#0068FF] border border-blue-200 dark:bg-blue-900/60 dark:text-blue-200 dark:border-blue-700"
    : "bg-amber-100 text-amber-900 border border-amber-300 dark:bg-amber-900/60 dark:text-amber-200 dark:border-amber-700";

  const timerTextClass = isLate
    ? "text-[#BE123C] dark:text-rose-200"
    : isCheckout
    ? "text-[#0068FF] dark:text-blue-200"
    : "text-amber-900 dark:text-amber-200";

  const ctaBtnClass = isLate
    ? "bg-[#E11D48] hover:bg-rose-700 active:scale-[0.99] text-white shadow-md shadow-rose-500/25"
    : isCheckout
    ? "bg-[#0068FF] hover:bg-blue-700 active:scale-[0.99] text-white shadow-md shadow-blue-500/25"
    : "bg-amber-600 hover:bg-amber-700 active:scale-[0.99] text-white shadow-md shadow-amber-600/25";

  const IconComponent = isLate ? AlertTriangle : isCheckout ? CheckCircle2 : Clock;

  return (
    <section
      role={isLate ? "alert" : "status"}
      aria-live={isLate ? "assertive" : "polite"}
      data-testid="realtime-attendance-alert-card"
      data-alert-state={alert.state}
      className={`rounded-2xl p-4 sm:p-5 shadow-lg transition-colors ${cardToneClass} ${className}`.trim()}
    >
      <div className="flex items-start gap-3.5">
        <div
          className={`w-12 h-12 rounded-2xl flex items-center justify-center shrink-0 ${iconBgClass}`}
          aria-hidden="true"
        >
          <IconComponent className={`w-6 h-6 ${isLate ? "animate-pulse" : ""}`} />
        </div>

        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-extrabold whitespace-normal break-words ${badgeClass}`}
            >
              {alert.subtitle}
            </span>
          </div>

          <h2
            data-testid="realtime-attendance-alert-title"
            className="text-base sm:text-lg font-extrabold leading-snug tracking-tight whitespace-normal break-words"
          >
            {alert.title}
          </h2>

          <p
            data-testid="realtime-attendance-alert-message"
            className={`text-base sm:text-lg font-black leading-snug tabular-nums whitespace-normal break-words ${timerTextClass}`}
          >
            {alert.message}
          </p>
        </div>
      </div>

      {typeof onActionClick === "function" && (
        <div className="mt-3.5">
          <button
            type="button"
            data-testid="realtime-attendance-alert-cta"
            onClick={() => onActionClick(alert)}
            className={`w-full min-h-[48px] px-4 py-3 rounded-xl text-base font-extrabold inline-flex items-center justify-center gap-2 transition cursor-pointer whitespace-normal break-words ${ctaBtnClass}`}
          >
            <span className="whitespace-normal break-words">{alert.ctaLabel}</span>
            <ArrowRight className="w-5 h-5 shrink-0" />
          </button>
        </div>
      )}
    </section>
  );
}
