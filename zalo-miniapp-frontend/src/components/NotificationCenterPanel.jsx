import React, { useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import {
  Bell,
  CheckCheck,
  Check,
  ChevronRight,
  ShieldAlert,
  Smartphone,
  DollarSign,
  FileText,
  CheckCircle2,
  AlertTriangle,
  KeyRound,
  X
} from "lucide-react";
import { useModalStack } from "../hooks/useLockBodyScroll";
import { useTheme } from "../context/ThemeContext";

const CATEGORY_META = {
  security: { Icon: KeyRound, iconColor: "text-amber-600 dark:text-amber-300", actionLabel: "Đổi mật khẩu" },
  fraud: { Icon: ShieldAlert, iconColor: "text-rose-600 dark:text-rose-400", actionLabel: "Xem & Khóa" },
  device: { Icon: Smartphone, iconColor: "text-indigo-600 dark:text-indigo-300", actionLabel: "Xem thiết bị" },
  salary_dispute: { Icon: DollarSign, iconColor: "text-amber-600 dark:text-amber-300", actionLabel: "Xem phiếu" },
  salary_report: { Icon: FileText, iconColor: "text-[#E11D48] dark:text-rose-400", actionLabel: "Xem & Xác nhận" },
  salary_confirm: { Icon: CheckCircle2, iconColor: "text-emerald-600 dark:text-emerald-400", actionLabel: "Xem bảng lương" },
  salary_paid: { Icon: DollarSign, iconColor: "text-emerald-600 dark:text-emerald-400", actionLabel: "Xem phiếu lương" },
  pending_request: { Icon: FileText, iconColor: "text-blue-600 dark:text-blue-300", actionLabel: "Duyệt đơn" },
  period_locked: { Icon: CheckCircle2, iconColor: "text-emerald-600 dark:text-emerald-400", actionLabel: "Xem phiếu lương" }
};

function formatRelativeTimeVi(val) {
  if (!val) return "";
  try {
    const dt = new Date(val);
    const ms = dt.getTime();
    if (!Number.isFinite(ms)) return String(val);
    const diffSec = Math.floor((Date.now() - ms) / 1000);
    if (diffSec >= 0 && diffSec < 60) return "Vừa xong";
    if (diffSec >= 60 && diffSec < 3600) return `${Math.floor(diffSec / 60)} phút trước`;
    if (diffSec >= 3600 && diffSec < 86400) return `${Math.floor(diffSec / 3600)} giờ trước`;
    if (diffSec >= 86400 && diffSec < 172800) {
      const hm = dt.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
      return `Hôm qua lúc ${hm}`;
    }
    return dt.toLocaleString("vi-VN", {
      hour: "2-digit",
      minute: "2-digit",
      day: "2-digit",
      month: "2-digit",
      year: "numeric"
    });
  } catch {
    return String(val);
  }
}

export default function NotificationCenterPanel({
  open = true,
  onClose = null,
  title = "Trung tâm Thông báo",
  subtitle = "",
  mode = "desktop",
  notifications = [],
  unreadCount = 0,
  readCount = 0,
  totalCount = 0,
  filter = "all",
  onFilterChange,
  hasMore = false,
  loading = false,
  loadingMore = false,
  onLoadMore,
  onMarkAllRead,
  onMarkSingleRead,
  onClickItem
}) {
  const isWorker = mode === "worker";
  const { isDark } = useTheme();
  const visible = Boolean(open);
  const { zIndex, isTopModal } = useModalStack(visible, 60);
  const cardRef = useRef(null);
  const previousFocusRef = useRef(null);

  useEffect(() => {
    if (visible) {
      previousFocusRef.current = typeof document !== "undefined" ? document.activeElement : null;
      const rafId =
        typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
          ? window.requestAnimationFrame(() => {
              const card = cardRef.current;
              if (!card) return;
              const active = typeof document !== "undefined" ? document.activeElement : null;
              if (!active || !card.contains(active)) {
                card.focus({ preventScroll: true });
              }
            })
          : null;
      return () => {
        if (rafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(rafId);
        }
      };
    }
    const prevEl = previousFocusRef.current;
    previousFocusRef.current = null;
    if (prevEl && prevEl.isConnected && typeof prevEl.focus === "function") {
      try {
        prevEl.focus({ preventScroll: true });
      } catch {
        // ignore focus errors
      }
    }
    return undefined;
  }, [visible]);

  useEffect(() => {
    if (!visible || !isTopModal || typeof window === "undefined") return undefined;
    const handleKeyDown = (e) => {
      if (e.key === "Escape" && typeof onClose === "function") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const card = cardRef.current;
      if (!card) return;
      const focusable = Array.from(
        card.querySelectorAll(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.getClientRects().length > 0 || el.offsetParent !== null);
      if (focusable.length === 0) {
        e.preventDefault();
        card.focus({ preventScroll: true });
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (!card.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus({ preventScroll: true });
      } else if (e.shiftKey && (active === first || active === card)) {
        e.preventDefault();
        last.focus({ preventScroll: true });
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [visible, isTopModal, onClose]);

  useEffect(() => {
    if (cardRef.current) {
      cardRef.current.inert = Boolean(visible && !isTopModal);
    }
  }, [visible, isTopModal]);

  // Ghim thẻ Nhắc đổi mật khẩu (V73) lên đầu nếu đang ở danh sách chưa đọc/tất cả
  const orderedNotifications = useMemo(() => {
    const list = Array.isArray(notifications) ? notifications : [];
    const filtered =
      filter === "unread" ? list.filter((n) => Number(n?.is_read || 0) === 0) : list;
    return [...filtered].sort((a, b) => {
      const aSec =
        a?.type === "PASSWORD_CHANGE_REMINDER" || a?.category === "security" ? 0 : 1;
      const bSec =
        b?.type === "PASSWORD_CHANGE_REMINDER" || b?.category === "security" ? 0 : 1;
      return aSec - bSec;
    });
  }, [notifications, filter]);

  if (!visible || typeof document === "undefined") return null;

  const effectiveZ = zIndex;
  const hasMarkAllAction = typeof onMarkAllRead === "function";
  const canMarkAllRead = unreadCount > 0 && hasMarkAllAction;

  const handleClose = () => {
    if (isTopModal && typeof onClose === "function") {
      onClose();
    }
  };

  return createPortal(
    <div
      data-modal-root="true"
      role="dialog"
      aria-modal="true"
      aria-label={`Thông báo (${unreadCount} chưa đọc)`}
      className={`fixed inset-0 ${isDark ? "dark" : ""}`}
      style={{ zIndex: effectiveZ }}
    >
      <div
        className="fixed inset-0 bg-slate-950/45 dark:bg-slate-950/65 animate-fade-in-backdrop"
        aria-hidden="true"
        onClick={handleClose}
      />

      <div
        ref={cardRef}
        tabIndex={-1}
        data-testid="notification-popover"
        onClick={(e) => e.stopPropagation()}
        className={`notification-center-panel fixed left-0 right-0 mx-auto w-[calc(100vw-24px)] max-w-[440px] bottom-auto min-h-[180px] max-h-[calc(100dvh-var(--zaui-safe-area-inset-top,0px)-var(--zaui-safe-area-inset-bottom,16px)-72px)] md:top-[calc(var(--sat,0px)+var(--header-min-h,56px)+8px)] md:left-auto md:right-4 md:mx-0 md:w-[420px] md:max-w-[420px] md:min-h-[200px] md:max-h-[min(520px,75dvh)] z-10 flex flex-col rounded-2xl shadow-2xl border border-slate-200/80 dark:border-slate-700 bg-white dark:bg-slate-900 overflow-hidden animate-fade-in outline-none ${
          !isTopModal ? "pointer-events-none select-none" : ""
        }`}
      >
        {/* HÀNG 1 — Header tối giản chuẩn ZaUI (zero truncate, zero status thừa) */}
        <div
          data-notif-tier="header"
          className="px-4 py-2.5 border-b border-slate-100 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-3 shrink-0"
        >
          <div className="flex items-center gap-2 min-w-0">
            <h3 className="text-base font-semibold text-slate-900 dark:text-white whitespace-nowrap leading-snug">
              {title && title !== "Trung tâm Thông báo" ? title : "Thông báo"}
            </h3>
            {unreadCount > 0 && (
              <span
                data-testid="notif-unread-badge"
                className="inline-flex items-center justify-center min-w-[22px] h-[22px] px-1.5 rounded-full bg-[#0068FF] text-white text-xs font-bold tabular-nums shrink-0"
              >
                {unreadCount > 99 ? "99+" : unreadCount}
              </span>
            )}
          </div>
          {typeof onClose === "function" && (
            <button
              type="button"
              onClick={handleClose}
              aria-label="Đóng thông báo"
              className="notif-close-btn w-10 h-10 rounded-full bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white flex items-center justify-center shrink-0 cursor-pointer transition-colors"
            >
              <X size={18} />
            </button>
          )}
        </div>

        <div
          data-testid={isWorker ? "worker-notification-modal" : undefined}
          className="flex-1 min-h-0 flex flex-col bg-white dark:bg-slate-900"
        >
          {/* HÀNG 2 — Thanh Segmented Tab (Tất cả / Chưa đọc) & nút Đọc tất cả gọn gàng */}
          <div
            data-notif-tier="tabs"
            className="px-4 py-2 border-b border-slate-100 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/50 flex items-center justify-between gap-2 shrink-0"
          >
            <div
              role="tablist"
              aria-label="Bộ lọc thông báo"
              data-filter-group="notification-filter"
              className="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-200/70 dark:bg-slate-800"
            >
              {[
                { key: "all", label: "Tất cả" },
                { key: "unread", label: "Chưa đọc" }
              ].map((tab) => {
                const active = filter === tab.key;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    data-testid={`notif-tab-${tab.key}`}
                    data-active={active ? "true" : "false"}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (onFilterChange) onFilterChange(tab.key);
                    }}
                    className={`notif-bar-btn px-3 py-1.5 text-xs font-semibold rounded-lg whitespace-nowrap inline-flex items-center justify-center cursor-pointer transition-colors ${
                      active
                        ? "bg-white dark:bg-slate-900 text-[#0068FF] dark:text-blue-400 shadow-xs"
                        : "text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white"
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              data-testid="notif-mark-all-read-btn"
              aria-hidden={!canMarkAllRead}
              tabIndex={canMarkAllRead ? 0 : -1}
              disabled={!canMarkAllRead}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (canMarkAllRead) onMarkAllRead();
              }}
              className={`notif-bar-btn px-2.5 py-1.5 rounded-lg text-xs font-medium text-[#0068FF] dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/50 inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors ${
                canMarkAllRead ? "cursor-pointer" : "invisible pointer-events-none select-none"
              }`}
            >
              <CheckCheck size={14} className="shrink-0" />
              <span>Đọc tất cả</span>
            </button>
          </div>

          {/* HÀNG 3 — Vùng danh sách cuộn độc lập co giãn tự nhiên theo nội dung */}
          <div
            data-notif-tier="list"
            className="flex-1 min-h-0 overflow-y-auto overscroll-contain touch-pan-y modal-scroll-area notification-scroll-area [scrollbar-gutter:stable]"
          >
            {loading && orderedNotifications.length === 0 ? (
              <div
                data-testid="notif-loading-state"
                className="py-8 px-6 text-center text-xs font-medium text-slate-500 dark:text-slate-400"
              >
                Đang tải thông báo...
              </div>
            ) : orderedNotifications.length === 0 ? (
              <div
                data-testid="notif-empty-state"
                className="py-8 px-6 text-center flex flex-col items-center justify-center gap-2"
              >
                <div className="w-10 h-10 rounded-full bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-slate-400 dark:text-slate-500">
                  <Bell className="w-5 h-5" />
                </div>
                <p className="text-sm font-medium text-slate-600 dark:text-slate-300 whitespace-normal break-words">
                  {filter === "unread" ? "Không có thông báo chưa đọc" : "Chưa có thông báo nào"}
                </p>
              </div>
            ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {orderedNotifications.map((notif) => {
                const isUnread = Number(notif.is_read || 0) === 0;
                const cat =
                  notif.category ||
                  (notif.type === "PERIOD_LOCKED_PAYROLL"
                    ? "period_locked"
                    : notif.type === "PASSWORD_CHANGE_REMINDER"
                      ? "security"
                      : "general");
                const meta = CATEGORY_META[cat] || {
                  Icon: AlertTriangle,
                  iconColor: "text-amber-600 dark:text-amber-300",
                  actionLabel: "Xem chi tiết"
                };
                const IconComp = meta.Icon;

                return (
                  <div
                    key={notif.id}
                    data-notif-unread={isUnread ? "true" : "false"}
                    className={`perf-list-item transition-colors ${
                      isUnread
                        ? "bg-blue-50/40 dark:bg-blue-950/20"
                        : "bg-white dark:bg-slate-900"
                    }`}
                  >
                    <button
                      type="button"
                      data-testid={isWorker ? `worker-notif-item-${notif.id}` : `desktop-notif-item-${notif.id}`}
                      data-alert-item={String(notif.id)}
                      data-alert-category={cat}
                      onClick={() => onClickItem && onClickItem(notif)}
                      className="w-full min-h-[48px] p-3.5 hover:bg-slate-50/90 dark:hover:bg-slate-800/60 text-left transition-colors cursor-pointer space-y-1.5"
                    >
                      <div className="flex items-start justify-between gap-2.5">
                        <div className="flex items-start gap-2.5 min-w-0 flex-1">
                          <div className="mt-1 shrink-0 flex items-center gap-1.5">
                            {isUnread ? (
                              <span
                                className="w-2 h-2 rounded-full bg-[#0068FF] shrink-0"
                                aria-label="Chưa đọc"
                              />
                            ) : (
                              <span className="w-2 h-2 rounded-full bg-transparent shrink-0" aria-hidden="true" />
                            )}
                            <IconComp size={16} className={`${meta.iconColor} shrink-0`} />
                          </div>
                          <span
                            className={`text-sm leading-snug whitespace-normal break-words flex-1 ${
                              isUnread
                                ? "font-semibold text-slate-900 dark:text-white"
                                : "font-medium text-slate-700 dark:text-slate-200"
                            }`}
                          >
                            {notif.title}
                          </span>
                        </div>
                        <ChevronRight className="w-4 h-4 text-slate-400 dark:text-slate-500 shrink-0 mt-0.5" />
                      </div>

                      {notif.message && (
                        <p className="text-xs sm:text-[13px] text-slate-600 dark:text-slate-300 leading-relaxed pl-[30px] whitespace-normal break-words">
                          {notif.message}
                        </p>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-2 pl-[30px] pt-0.5 text-xs text-slate-500 dark:text-slate-400">
                        <span>{formatRelativeTimeVi(notif.created_at)}</span>
                        <span className="font-semibold text-[#0068FF] dark:text-blue-400 whitespace-nowrap">
                          {meta.actionLabel} →
                        </span>
                      </div>
                    </button>

                    {isUnread && typeof onMarkSingleRead === "function" && (
                      <div className="px-3.5 pb-2.5 pl-[44px] flex justify-end">
                        <button
                          type="button"
                          data-testid={`notif-mark-read-${notif.id}`}
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            onMarkSingleRead(notif);
                          }}
                          className="notif-bar-btn px-2.5 py-1 rounded-lg bg-white hover:bg-blue-50 dark:bg-slate-800 dark:hover:bg-slate-700 text-[#0068FF] dark:text-blue-300 border border-slate-200 dark:border-slate-700 text-xs font-medium inline-flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap"
                        >
                          <Check size={13} />
                          <span>Đã đọc</span>
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}

              {hasMore && typeof onLoadMore === "function" && (
                <div className="p-3">
                  <button
                    type="button"
                    data-testid="notif-load-more-btn"
                    disabled={loadingMore}
                    onClick={(e) => {
                      e.stopPropagation();
                      onLoadMore();
                    }}
                    className="notif-bar-btn w-full py-2 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 border border-slate-200 dark:border-slate-700 text-xs font-semibold cursor-pointer transition-colors disabled:opacity-50"
                  >
                    {loadingMore ? "Đang tải thêm..." : "Xem thêm thông báo cũ"}
                  </button>
                </div>
              )}
            </div>
          )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
