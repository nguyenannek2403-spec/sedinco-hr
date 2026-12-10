import React, { useState, useEffect, useCallback, useRef } from "react";
import { Clock, AlertTriangle, LogOut, ArrowRight } from "lucide-react";
import { safeGet } from "../utils/api";
import { canRoleSelfCheckIn } from "../constants/roles";
import { getActiveModalCount } from "../hooks/useLockBodyScroll";
import {
  DEFAULT_PRE_SHIFT_MINUTES,
  evaluateShiftNotification,
  acknowledgeShiftNotification
} from "../utils/shiftNotificationEngine";
import { AppModal } from "./ui";

/**
 * V76 ShiftNotificationModal — Single Responsibility UI (Chuẩn ZaUI):
 * - Chỉ hiển thị hộp thoại nhắc nhở theo khung giờ ca cá nhân (T_vào / T_ra) + đồng hồ thời gian thực
 *   cùng 2 nút: "Đi tới chấm công" (>= 48px) và "Để sau" (>= 44px).
 * - TUYỆT ĐỐI KHÔNG chứa camera selfie, kiểm tra GPS/Wi-Fi hay gọi API check-in/check-out.
 * - Không bật đè lên modal khác (kiểm tra `hasBlockingOverlay` + `getActiveModalCount()`).
 * - Chỉ chạy `setInterval(1000)` khi modal đang mở và `clearInterval` sạch khi đóng hoặc unmount.
 */
export default function ShiftNotificationModal({
  currentUser = null,
  dynamicPermissions = null,
  isOnAttendanceTab = false,
  hasBlockingOverlay = false,
  refreshSignal = 0,
  preShiftMinutes = DEFAULT_PRE_SHIFT_MINUTES,
  onGoToAttendance = null,
  initialTodayData = null,
  initialNowMs = null,
  storage = null
}) {
  const isRoleAllowed = canRoleSelfCheckIn(currentUser, dynamicPermissions);
  const [todayData, setTodayData] = useState(initialTodayData);
  const [nowMs, setNowMs] = useState(() =>
    Number.isFinite(Number(initialNowMs)) ? Number(initialNowMs) : Date.now()
  );
  const [isOpen, setIsOpen] = useState(() => Boolean(initialTodayData));
  const [ackVersion, setAckVersion] = useState(0);
  const clockOffsetMsRef = useRef(
    initialTodayData && Number.isFinite(Number(initialTodayData.server_now_ms))
      ? Number(initialTodayData.server_now_ms) -
          (Number.isFinite(Number(initialNowMs)) ? Number(initialNowMs) : Date.now())
      : 0
  );
  const navigatedAckRef = useRef("");

  const fetchTodayContext = useCallback(async () => {
    if (!isRoleAllowed || initialTodayData) return;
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
      // Bỏ qua lỗi mạng nền, không làm gián đoạn trải nghiệm mở app
    }
  }, [isRoleAllowed, initialTodayData]);

  useEffect(() => {
    if (!isRoleAllowed) {
      setTodayData(null);
      setIsOpen(false);
      return;
    }
    fetchTodayContext();
  }, [isRoleAllowed, fetchTodayContext, refreshSignal]);

  useEffect(() => {
    if (!isRoleAllowed || initialTodayData || typeof window === "undefined") {
      return undefined;
    }
    const handleFocusSync = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        navigatedAckRef.current = "";
        fetchTodayContext();
      }
    };
    window.addEventListener("focus", handleFocusSync);
    document.addEventListener("visibilitychange", handleFocusSync);
    window.addEventListener("sedinco:requests-updated", handleFocusSync);
    return () => {
      window.removeEventListener("focus", handleFocusSync);
      document.removeEventListener("visibilitychange", handleFocusSync);
      window.removeEventListener("sedinco:requests-updated", handleFocusSync);
    };
  }, [isRoleAllowed, initialTodayData, fetchTodayContext]);

  const evalResult = evaluateShiftNotification({
    todayData,
    user: currentUser,
    dynamicPermissions,
    nowMs,
    preShiftMinutes,
    storage
  });

  // Đánh giá mở/đóng modal an toàn, chống chồng chéo với modal khác (Edge Case 7)
  useEffect(() => {
    if (!isRoleAllowed || !evalResult.shouldShow) {
      if (isOpen) setIsOpen(false);
      return;
    }
    const navToken = `${evalResult.ackKey}:${evalResult.state}`;
    if (navigatedAckRef.current === navToken) {
      if (isOpen) setIsOpen(false);
      return;
    }
    if (!isOpen) {
      if (hasBlockingOverlay || getActiveModalCount() > 0) {
        return;
      }
      setIsOpen(true);
    }
  }, [
    isRoleAllowed,
    evalResult.shouldShow,
    evalResult.ackKey,
    evalResult.state,
    hasBlockingOverlay,
    isOpen,
    ackVersion
  ]);

  // Chỉ chạy bộ đếm 1 giây/lần KHI modal đang hiển thị (Edge Case 9)
  useEffect(() => {
    if (!isOpen || Number.isFinite(Number(initialNowMs))) {
      return undefined;
    }
    const timerId = setInterval(() => {
      setNowMs(Date.now() + clockOffsetMsRef.current);
    }, 1000);
    return () => clearInterval(timerId);
  }, [isOpen, initialNowMs]);

  const shouldRenderDialog =
    isRoleAllowed &&
    evalResult.shouldShow &&
    (initialTodayData ? !hasBlockingOverlay : isOpen);

  if (!shouldRenderDialog) {
    return null;
  }

  const isLate = evalResult.state === "LATE";
  const isCheckout = evalResult.state === "CHECKOUT_DUE";

  const badgeTone = isLate
    ? "bg-rose-100 text-rose-800 border-rose-300 dark:bg-rose-950/70 dark:text-rose-200 dark:border-rose-700"
    : isCheckout
    ? "bg-blue-100 text-[#0051CA] border-blue-200 dark:bg-blue-950/70 dark:text-blue-200 dark:border-blue-700"
    : "bg-amber-100 text-amber-900 border-amber-300 dark:bg-amber-950/70 dark:text-amber-200 dark:border-amber-700";

  const iconBoxTone = isLate
    ? "bg-[#E11D48] text-white shadow-md shadow-rose-500/30"
    : isCheckout
    ? "bg-[#0068FF] text-white shadow-md shadow-blue-500/30"
    : "bg-amber-500 text-white shadow-md shadow-amber-500/30";

  const clockBoxTone = isLate
    ? "bg-rose-50/90 border-rose-200 text-[#BE123C] dark:bg-rose-950/50 dark:border-rose-800 dark:text-rose-200"
    : isCheckout
    ? "bg-blue-50/90 border-blue-200 text-[#0051CA] dark:bg-blue-950/50 dark:border-blue-800 dark:text-blue-200"
    : "bg-amber-50/90 border-amber-200 text-amber-900 dark:bg-amber-950/50 dark:border-amber-800 dark:text-amber-200";

  const primaryBtnTone = isLate
    ? "bg-[#E11D48] hover:bg-rose-700 text-white shadow-md shadow-rose-500/25"
    : isCheckout
    ? "bg-[#0068FF] hover:bg-blue-700 text-white shadow-md shadow-blue-500/25"
    : "bg-amber-600 hover:bg-amber-700 text-white shadow-md shadow-amber-500/25";

  const IconComponent = isLate ? AlertTriangle : isCheckout ? LogOut : Clock;

  const handleDefer = () => {
    if (evalResult.ackKey) {
      acknowledgeShiftNotification(evalResult.ackKey, evalResult.ackStage || evalResult.state, storage);
    }
    setIsOpen(false);
    setAckVersion((v) => v + 1);
  };

  const handleGoToAttendance = () => {
    navigatedAckRef.current = `${evalResult.ackKey}:${evalResult.state}`;
    setIsOpen(false);
    // Edge Case 8: Nếu đang ở sẵn tab Chấm công -> chỉ đóng modal êm mượt, không reload
    if (!isOnAttendanceTab && typeof onGoToAttendance === "function") {
      onGoToAttendance(evalResult);
    }
  };

  return (
    <AppModal
      open={shouldRenderDialog}
      variant="dialog"
      align="center"
      maxWidthClass="max-w-sm"
      testId="shift-notification-modal"
      onClose={handleDefer}
      title="Nhắc nhở chấm công"
      subtitle={evalResult.subtitle}
      icon={
        <span
          className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${iconBoxTone}`}
          aria-hidden="true"
        >
          <IconComponent className={`w-5 h-5 ${isLate ? "animate-pulse" : ""}`} />
        </span>
      }
      footer={
        <div className="space-y-2.5">
          <button
            type="button"
            data-testid="shift-modal-go-checkin-btn"
            onClick={handleGoToAttendance}
            className={`w-full min-h-[48px] px-4 py-3 rounded-xl text-base font-extrabold inline-flex items-center justify-center gap-2 transition active:scale-[0.99] cursor-pointer whitespace-normal break-words ${primaryBtnTone}`}
          >
            <span className="whitespace-normal break-words">{evalResult.ctaLabel}</span>
            <ArrowRight className="w-5 h-5 shrink-0" />
          </button>

          <button
            type="button"
            data-testid="shift-modal-defer-btn"
            onClick={handleDefer}
            className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-sm font-bold transition cursor-pointer whitespace-normal break-words"
          >
            Để sau
          </button>
        </div>
      }
    >
      <div
        data-testid="shift-notification-modal-body"
        data-shift-state={evalResult.state}
        data-ack-key={evalResult.ackKey || ""}
        className="p-4 sm:p-5 space-y-3.5"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center px-2.5 py-1 rounded-full border text-xs font-extrabold whitespace-normal break-words ${badgeTone}`}
          >
            {evalResult.shiftLabel}: {evalResult.shiftStart} – {evalResult.shiftEnd}
          </span>
        </div>

        <h3
          data-testid="shift-modal-title"
          className="text-lg font-extrabold text-slate-900 dark:text-white leading-snug whitespace-normal break-words"
        >
          {evalResult.title}
        </h3>

        <div
          data-testid="shift-modal-timer-box"
          className={`p-3.5 rounded-2xl border space-y-1 ${clockBoxTone}`}
        >
          <p className="text-base sm:text-lg font-black tabular-nums leading-snug whitespace-normal break-words">
            {isLate
              ? `Đã trễ ${evalResult.formattedDuration}`
              : isCheckout
              ? `Giờ tan ca: ${evalResult.shiftEnd}`
              : `Còn ${evalResult.formattedDuration}`}
          </p>
          <p className="text-sm font-semibold leading-relaxed whitespace-normal break-words opacity-95">
            {evalResult.message}
          </p>
        </div>
      </div>
    </AppModal>
  );
}
