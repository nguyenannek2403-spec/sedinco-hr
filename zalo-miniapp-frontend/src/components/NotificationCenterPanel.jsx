import React, { useEffect, useRef } from "react";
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

function formatTimeVi(val) {
  if (!val) return "";
  try {
    return new Date(val).toLocaleString("vi-VN", {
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

  if (!visible || typeof document === "undefined") return null;

  const effectiveZ = zIndex;
  const resolvedStatusText =
    unreadCount > 0 ? `${unreadCount} thông báo chưa đọc` : "Đã xem tất cả thông báo";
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
      aria-label={`${title} (${unreadCount} chưa đọc)`}
      className={`fixed top-0 left-0 right-0 ${isDark ? "dark" : ""}`}
      style={{ zIndex: effectiveZ, height: "var(--visual-vh, 100dvh)" }}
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
        className={`notification-center-panel fixed left-3 right-3 mx-auto max-w-[440px] bottom-auto top-[max(calc(var(--sat,0px)+12px),calc(var(--sat,0px)+var(--zalo-capsule-h,0px)+8px))] h-[min(620px,calc(var(--visual-vh,100vh)*0.78))] sm:top-[calc(var(--sat,0px)+var(--header-min-h,56px)+10px)] sm:left-auto sm:right-4 sm:mx-0 sm:max-w-none sm:w-[420px] sm:h-[520px] z-10 flex flex-col rounded-[24px] sm:rounded-2xl shadow-2xl border bg-white dark:bg-slate-900 border-slate-200/90 dark:border-slate-700 overflow-hidden animate-fade-in outline-none ${
          !isTopModal ? "pointer-events-none select-none" : ""
        }`}
      >
        {/* TẦNG 1: Header cố định (shrink-0), khóa chiều cao bất biến kể cả khi unreadCount = 0 */}
        <div
          data-notif-tier="header"
          className="shrink-0 bg-[#F0F3FF] dark:bg-slate-800/95 border-b border-slate-200/80 dark:border-slate-800"
        >
          <div className="px-3.5 py-2 min-h-[56px] flex items-center justify-between gap-2.5">
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              <div className="w-9 h-9 rounded-xl bg-rose-50 dark:bg-rose-500/15 border border-rose-200 dark:border-rose-500/30 flex items-center justify-center shrink-0">
                <Bell className="w-4 h-4 text-[#E11D48] dark:text-rose-400 shrink-0" />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="text-sm sm:text-base font-black text-[#111C2D] dark:text-white leading-tight truncate">
                  {title}
                </h3>
                {subtitle ? (
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-snug truncate">
                    {subtitle}
                  </p>
                ) : null}
              </div>
            </div>
            {typeof onClose === "function" && (
              <button
                type="button"
                onClick={handleClose}
                aria-label="Đóng"
                className="min-w-[44px] min-h-[44px] p-2 rounded-full bg-white/90 hover:bg-slate-200 dark:bg-slate-700/80 dark:hover:bg-slate-700 text-slate-600 hover:text-slate-900 dark:text-slate-200 dark:hover:text-white flex items-center justify-center shrink-0 cursor-pointer transition-colors"
              >
                <X size={18} />
              </button>
            )}
          </div>

          <div className="h-[48px] min-h-[48px] px-3.5 border-t border-slate-200/60 dark:border-slate-700/70 bg-[#F8FAFF] dark:bg-slate-800/70 flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 min-w-0 truncate">
              {unreadCount > 0 ? (
                <span className="w-2 h-2 rounded-full bg-[#E11D48] shrink-0" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
              )}
              <span className="truncate">{resolvedStatusText}</span>
            </span>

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
              className={`min-h-[44px] h-[44px] px-3 rounded-xl bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/60 dark:hover:bg-emerald-900/70 text-emerald-800 dark:text-emerald-200 border border-emerald-200 dark:border-emerald-700 text-xs font-bold inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap transition-colors ${
                canMarkAllRead ? "cursor-pointer" : "invisible pointer-events-none select-none"
              }`}
            >
              <CheckCheck size={14} className="shrink-0" />
              <span>Đánh dấu tất cả đã đọc</span>
            </button>
          </div>
        </div>

        <div
          data-testid={isWorker ? "worker-notification-modal" : undefined}
          className="flex-1 min-h-0 flex flex-col bg-[#F9F9FF] dark:bg-slate-900"
        >
          {/* TẦNG 2: Thanh Tab Bộ lọc cố định (shrink-0), chiều cao & độ rộng 3 tab bất biến */}
          <div
            data-notif-tier="tabs"
            className="shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200/80 dark:border-slate-800"
          >
            <div
              role="tablist"
              aria-label="Bộ lọc thông báo"
              data-filter-group="notification-filter"
              className="grid grid-cols-3 h-[46px] min-h-[46px]"
            >
              {[
                { key: "all", label: "Tất cả", count: totalCount },
                { key: "unread", label: "Chưa đọc", count: unreadCount },
                { key: "read", label: "Đã đọc", count: readCount }
              ].map((tab) => {
                const active = filter === tab.key;
                const showCount = tab.count > 0 || tab.key === "unread";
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
                    className={`h-[46px] min-h-[44px] px-1.5 inline-flex items-center justify-center gap-1.5 border-b-2 text-xs font-bold cursor-pointer transition-colors whitespace-nowrap ${
                      active
                        ? "border-[#E11D48] dark:border-rose-400 text-[#E11D48] dark:text-rose-400 bg-rose-50/50 dark:bg-rose-950/30"
                        : "border-transparent text-slate-600 hover:text-[#111C2D] dark:text-slate-300 dark:hover:text-white hover:bg-slate-50 dark:hover:bg-slate-800/60"
                    }`}
                  >
                    <span>{tab.label}</span>
                    {showCount && (
                      <span
                        className={`inline-flex items-center justify-center min-w-[20px] px-1.5 py-0.5 rounded-full text-[11px] leading-none font-bold tabular-nums ${
                          active
                            ? "bg-[#E11D48] text-white dark:bg-rose-500"
                            : "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300"
                        }`}
                      >
                        {tab.count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* TẦNG 3: Vùng danh sách cuộn độc lập (flex-1 min-h-0 + scrollbar-gutter: stable) */}
          <div
            data-notif-tier="list"
            className="flex-1 min-h-0 overflow-y-auto overscroll-contain touch-pan-y modal-scroll-area notification-scroll-area [scrollbar-gutter:stable] p-3.5"
          >
            {loading && notifications.length === 0 ? (
              <div
                data-testid="notif-loading-state"
                className="h-full min-h-[160px] flex flex-col items-center justify-center text-center px-6 text-xs font-medium text-slate-600 dark:text-slate-300"
              >
                Đang tải thông báo...
              </div>
            ) : notifications.length === 0 ? (
              <div
                data-testid="notif-empty-state"
                className="h-full min-h-[160px] flex flex-col items-center justify-center text-center px-6 py-6 space-y-2 rounded-2xl bg-slate-50/90 dark:bg-slate-800/50 border border-slate-200/80 dark:border-slate-700/70"
              >
                <div className="w-12 h-12 rounded-2xl bg-white dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700 flex items-center justify-center shadow-xs">
                  <Bell className="w-6 h-6 text-slate-400 dark:text-slate-400" />
                </div>
                <p className="text-sm font-bold text-slate-800 dark:text-slate-100">
                  {filter === "unread"
                    ? "Bạn đã đọc tất cả thông báo"
                    : filter === "read"
                    ? "Chưa có thông báo đã đọc"
                    : "Chưa có thông báo nào"}
                </p>
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed max-w-[280px]">
                  {filter === "unread"
                    ? "Mọi thông báo mới hoặc cảnh báo bảo mật chưa xem sẽ hiển thị tại đây."
                    : isWorker
                    ? "Khi Quản trị viên chốt kỳ công hoặc có phiếu lương mới, thông báo sẽ hiển thị đầy đủ tại đây."
                    : "Cảnh báo thiết bị, khiếu nại lương, đơn từ và xác nhận chốt kỳ công sẽ lưu lại tại đây."}
                </p>
              </div>
            ) : (
            <div className="space-y-2.5">
              {notifications.map((notif) => {
                const isUnread = Number(notif.is_read || 0) === 0;
                const cat = notif.category || (notif.type === "PERIOD_LOCKED_PAYROLL" ? "period_locked" : "general");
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
                    className={`perf-list-item relative rounded-2xl border overflow-hidden transition-colors flex ${
                      isUnread
                        ? "bg-white dark:bg-slate-800/90 border-rose-300 dark:border-rose-500/60 shadow-sm"
                        : "bg-white dark:bg-slate-900 border-slate-200/80 dark:border-slate-700"
                    }`}
                  >
                    <div
                      aria-hidden="true"
                      className={`w-1.5 shrink-0 ${
                        isUnread ? "bg-[#E11D48] dark:bg-rose-500" : "bg-[#16A34A]/60 dark:bg-emerald-600/60"
                      }`}
                    />
                    <div className="flex-1 min-w-0">
                    <button
                      type="button"
                      data-testid={isWorker ? `worker-notif-item-${notif.id}` : `desktop-notif-item-${notif.id}`}
                      data-alert-item={String(notif.id)}
                      data-alert-category={cat}
                      onClick={() => onClickItem && onClickItem(notif)}
                      className="w-full min-h-[52px] text-left p-3.5 hover:bg-black/[0.02] dark:hover:bg-white/[0.03] transition cursor-pointer space-y-1.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-start gap-2 min-w-0 flex-1">
                          <IconComp size={16} className={`${meta.iconColor} shrink-0 mt-0.5`} />
                          <span
                            className={`text-sm leading-snug whitespace-normal break-words ${
                              isUnread
                                ? "font-bold text-[#111C2D] dark:text-white"
                                : "font-medium text-slate-700 dark:text-slate-200"
                            }`}
                          >
                            {notif.title}
                          </span>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {isUnread ? (
                            <span
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#E11D48] text-white text-xs font-bold whitespace-nowrap"
                              aria-label="Chưa đọc"
                            >
                              <span className="w-1.5 h-1.5 rounded-full bg-white" />
                              <span>Chưa đọc</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-700 text-xs font-semibold whitespace-nowrap">
                              <Check size={12} />
                              <span>Đã đọc</span>
                            </span>
                          )}
                          <ChevronRight className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
                        </div>
                      </div>

                      {notif.message && (
                        <p className="text-xs sm:text-sm text-slate-700 dark:text-slate-200 leading-relaxed pl-6 whitespace-normal break-words">
                          {notif.message}
                        </p>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-2 pl-6 pt-0.5 text-xs text-slate-600 dark:text-slate-300">
                        <span>{formatTimeVi(notif.created_at)}</span>
                        <span className="font-bold text-[#E11D48] dark:text-rose-300">
                          {meta.actionLabel} →
                        </span>
                      </div>
                    </button>

                    {(isUnread && typeof onMarkSingleRead === "function") || (!isUnread && notif.read_at) ? (
                      <div className="px-3.5 py-2 border-t border-dashed border-slate-200/90 dark:border-slate-800 flex items-center justify-between gap-2 bg-[#F0F3FF]/45 dark:bg-slate-950/40">
                        {!isUnread && notif.read_at ? (
                          <span className="text-xs text-slate-600 dark:text-slate-300">
                            ✓ Đã đọc lúc {formatTimeVi(notif.read_at)}
                          </span>
                        ) : (
                          <span className="text-xs font-semibold text-[#B80035] dark:text-rose-300">
                            Thông báo mới chưa xem
                          </span>
                        )}

                        {isUnread && typeof onMarkSingleRead === "function" && (
                          <button
                            type="button"
                            data-testid={`notif-mark-read-${notif.id}`}
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              onMarkSingleRead(notif);
                            }}
                            className="min-h-[44px] px-3 py-1.5 rounded-xl bg-white hover:bg-rose-50 dark:bg-slate-800 dark:hover:bg-slate-700 text-[#111C2D] dark:text-slate-100 border border-slate-300 dark:border-slate-600 text-xs font-bold inline-flex items-center gap-1 cursor-pointer transition-colors shrink-0"
                          >
                            <Check size={13} />
                            <span>Đánh dấu đã đọc</span>
                          </button>
                        )}
                      </div>
                    ) : null}
                    </div>
                  </div>
                );
              })}

              {hasMore && typeof onLoadMore === "function" && (
                <button
                  type="button"
                  data-testid="notif-load-more-btn"
                  disabled={loadingMore}
                  onClick={(e) => {
                    e.stopPropagation();
                    onLoadMore();
                  }}
                  className="w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-600 text-xs font-bold cursor-pointer transition-colors disabled:opacity-50"
                >
                  {loadingMore ? "Đang tải thêm..." : "Xem thêm thông báo cũ"}
                </button>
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
