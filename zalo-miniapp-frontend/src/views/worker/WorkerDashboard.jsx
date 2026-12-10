import React, { useState, useCallback, useEffect } from "react";
import { Clock, Calendar, FileText, User, Bell } from "lucide-react";
import OneTouchCheckIn from "../../components/OneTouchCheckIn";
import RealtimeAttendanceAlertCard from "../../components/RealtimeAttendanceAlertCard";
import WorkerHistoryTab from "./WorkerHistoryTab";
import WorkerRequestsTab from "./WorkerRequestsTab";
import WorkerProfileTab from "./WorkerProfileTab";
import SmartLeaveRequestModal from "../../components/SmartLeaveRequestModal";
import SalarySlipModal from "../../components/SalarySlipModal";
import CompanyLogo from "../../components/CompanyLogo";
import { ThemeToggleButton, useTheme } from "../../context/ThemeContext";
import { useNotifications } from "../../hooks/useNotifications";
import NotificationCenterPanel from "../../components/NotificationCenterPanel";
import { UnifiedBottomNav } from "../../components/layout/UniversalAppShell";
import MobileAppShell from "../../layouts/MobileAppShell";
import WorkerHeader from "../../layouts/WorkerHeader";

const TAB_TITLES = {
  checkin: "Chấm Công",
  history: "Lịch Công",
  requests: "Đơn Từ",
  profile: "Tài Khoản"
};

/**
 * WorkerDashboard — Google Stitch "Sedinco Pulse" Architecture (Screens 2–5)
 * - Single-row Top Glass Header (shrink-0) with SEDINCO brand mark, micro-header, active screen title,
 *   Theme Toggle, Notification Bell, Avatar quick-profile trigger, and 96x44px Zalo capsule safe zone.
 * - Independent scroll container <main data-scroll-container="worker" className="flex-1 min-h-0 overflow-y-auto">
 * - In-flow 4-Tab Bottom Navigation Bar (shrink-0) so content never overlaps navigation controls.
 */
export default function WorkerDashboard({
  currentUser,
  onLogout,
  showToast,
  onChangePasswordRequest,
  onUserUpdated
}) {
  const { isDark } = useTheme();
  const [activeTab, setActiveTab] = useState("checkin");
  const [fixCheckoutInfo, setFixCheckoutInfo] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [checkInSyncKey, setCheckInSyncKey] = useState(0);

  const {
    filter: notifFilter,
    changeFilter: changeNotifFilter,
    notifications,
    unreadCount,
    readCount,
    totalCount,
    hasMore: hasMoreNotifs,
    loading: loadingNotifs,
    loadingMore: loadingMoreNotifs,
    fetchNotifications,
    loadMore: loadMoreNotifs,
    markRead,
    markAllRead
  } = useNotifications({ limit: 50, autoFetch: true });
  const [isBellOpen, setIsBellOpen] = useState(false);

  const [payslipModal, setPayslipModal] = useState({
    open: false,
    month: new Date().getMonth() + 1,
    year: new Date().getFullYear()
  });

  const handleOpenBell = () => {
    setIsBellOpen(true);
    fetchNotifications({ filterOverride: notifFilter, offset: 0, append: false });
  };

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const handleRequestsUpdated = () => {
      setRefreshTick((t) => t + 1);
      fetchNotifications({ filterOverride: notifFilter, offset: 0, append: false });
    };
    const handleFocusSync = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        fetchNotifications({ filterOverride: notifFilter, offset: 0, append: false });
      }
    };
    window.addEventListener("sedinco:requests-updated", handleRequestsUpdated);
    window.addEventListener("focus", handleFocusSync);
    document.addEventListener("visibilitychange", handleFocusSync);
    return () => {
      window.removeEventListener("sedinco:requests-updated", handleRequestsUpdated);
      window.removeEventListener("focus", handleFocusSync);
      document.removeEventListener("visibilitychange", handleFocusSync);
    };
  }, [fetchNotifications, notifFilter]);

  const handleClickNotification = async (notif) => {
    if (!notif) return;
    await markRead(notif);
    setIsBellOpen(false);
    const cat = String(notif.category || "").toLowerCase();
    const targetTab = String(notif.target_tab || "").toLowerCase();
    const type = String(notif.type || "").toLowerCase();

    if (
      cat === "security" ||
      targetTab === "change_password" ||
      type === "password_change_reminder"
    ) {
      if (typeof onChangePasswordRequest === "function") {
        onChangePasswordRequest();
      } else {
        setActiveTab("profile");
      }
      return;
    }

    if (
      cat === "request" ||
      cat === "pending_request" ||
      cat.startsWith("request_") ||
      targetTab === "requests" ||
      type.includes("request")
    ) {
      setActiveTab("requests");
      setRefreshTick((t) => t + 1);
      return;
    }

    if (targetTab === "history" || targetTab === "checkin" || targetTab === "profile") {
      setActiveTab(targetTab);
      return;
    }

    const m = notif.ref_month || notif.period_month;
    const y = notif.ref_year || notif.period_year;
    if (m && y) {
      setPayslipModal({
        open: true,
        month: Number(m),
        year: Number(y)
      });
    } else {
      const now = new Date();
      setPayslipModal({
        open: true,
        month: now.getMonth() + 1,
        year: now.getFullYear()
      });
    }
  };

  const handleMarkAllRead = async () => {
    try {
      await markAllRead();
      if (showToast) showToast("Đã đánh dấu tất cả thông báo là đã đọc!", "success");
    } catch (err) {
      if (showToast) showToast(err?.message || "Không thể cập nhật thông báo.", "error");
    }
  };

  const openPayslip = useCallback((month, year) => {
    const now = new Date();
    setPayslipModal({
      open: true,
      month: Number(month) || now.getMonth() + 1,
      year: Number(year) || now.getFullYear()
    });
  }, []);

  const handleQuickAttendanceFromAlert = useCallback(() => {
    setActiveTab("checkin");
    if (typeof window !== "undefined" && typeof document !== "undefined") {
      window.setTimeout(() => {
        const btn = document.getElementById("btn-start-checkin");
        if (btn) {
          try {
            btn.scrollIntoView({ behavior: "smooth", block: "center" });
            btn.focus({ preventScroll: true });
          } catch {}
        }
      }, 80);
    }
  }, []);

  const navItems = [
    { id: "checkin", label: "Chấm công", icon: Clock },
    { id: "history", label: "Lịch công", icon: Calendar },
    { id: "requests", label: "Đơn từ", icon: FileText },
    { id: "profile", label: "Tài khoản", icon: User }
  ];

  return (
    <>
      <MobileAppShell
        role="worker"
        dataScrollContainer="worker"
        containerClassName="max-w-md mx-auto shadow-2xl"
        header={
          <WorkerHeader
            title={TAB_TITLES[activeTab] || "Chấm Công"}
            leftAddon={
              <div className="hidden sm:block shrink-0">
                <CompanyLogo size="compact" theme={isDark ? "dark" : "light"} iconOnly />
              </div>
            }
            avatarUser={currentUser}
            onAvatarClick={() => setActiveTab("profile")}
            actions={
              <>
                <ThemeToggleButton compact />

                <button
                  type="button"
                  data-testid="worker-bell-btn"
                  data-bell-button="true"
                  onClick={handleOpenBell}
                  aria-label={`Thông báo (${unreadCount} chưa đọc)`}
                  title="Thông báo & Bảng lương"
                  className="relative min-w-[40px] min-h-[40px] p-2 rounded-full bg-[#F0F3FF] hover:bg-rose-50 dark:bg-slate-800 dark:hover:bg-slate-700 text-[#111C2D] dark:text-slate-200 border border-slate-200/80 dark:border-slate-700 transition-colors cursor-pointer inline-flex items-center justify-center"
                >
                  <Bell className="w-4 h-4 text-[#E11D48] dark:text-rose-400" />
                  {unreadCount > 0 && (
                    <span
                      data-testid="worker-bell-badge"
                      className="absolute -top-1 -right-1 min-w-[16px] h-[16px] px-1 rounded-full bg-[#E11D48] text-white text-[11px] font-extrabold flex items-center justify-center shadow-sm"
                    >
                      {unreadCount > 99 ? "99+" : unreadCount}
                    </span>
                  )}
                </button>
              </>
            }
          />
        }
        bottomNav={
          <UnifiedBottomNav
            items={navItems}
            activeTab={activeTab}
            onSelectTab={setActiveTab}
            ariaLabel="Điều hướng chính nhân viên"
          />
        }
      >
        <div className="px-3.5 pt-3 empty:hidden">
          <RealtimeAttendanceAlertCard
            currentUser={currentUser}
            refreshSignal={refreshTick}
            onActionClick={handleQuickAttendanceFromAlert}
          />
        </div>

        <div key={activeTab} className="animate-tab-enter">
          {activeTab === "checkin" && (
            <OneTouchCheckIn
              key={`worker-checkin-${checkInSyncKey}`}
              currentUser={currentUser}
              showToast={showToast}
              onCheckInSuccess={(res) => {
                setRefreshTick((t) => t + 1);
                fetchNotifications({ filterOverride: notifFilter, offset: 0, append: false });
                if (showToast && res?.autoShiftMsg) {
                  showToast(res.autoShiftMsg, "success");
                }
              }}
              onOpenFixCheckoutRequest={(record) => setFixCheckoutInfo(record)}
            />
          )}

          {activeTab === "history" && (
            <div className="p-3.5">
              <WorkerHistoryTab
                currentUser={currentUser}
                showToast={showToast}
                refreshSignal={refreshTick}
                onOpenPayslip={openPayslip}
                onOpenPeriodPayslip={openPayslip}
              />
            </div>
          )}

          {activeTab === "requests" && (
            <div className="p-3.5">
              <WorkerRequestsTab
                currentUser={currentUser}
                showToast={showToast}
                onRequestsChanged={() => {
                  setRefreshTick((t) => t + 1);
                  fetchNotifications({ filterOverride: notifFilter, offset: 0, append: false });
                }}
              />
            </div>
          )}

          {activeTab === "profile" && (
            <div className="p-3.5">
              <WorkerProfileTab
                currentUser={currentUser}
                showToast={showToast}
                onChangePasswordRequest={onChangePasswordRequest}
                onUserUpdated={onUserUpdated}
                onLogout={onLogout}
                onOpenPayslip={openPayslip}
                onOpenPeriodPayslip={openPayslip}
              />
            </div>
          )}
        </div>
      </MobileAppShell>

      {/* Portal Notification Center (V74 ZaUI Fluid Popover) */}
      <NotificationCenterPanel
        open={isBellOpen}
        onClose={() => setIsBellOpen(false)}
        title="Thông báo"
        mode="worker"
        notifications={notifications}
        unreadCount={unreadCount}
        readCount={readCount}
        totalCount={totalCount}
        filter={notifFilter}
        onFilterChange={changeNotifFilter}
        hasMore={hasMoreNotifs}
        loading={loadingNotifs}
        loadingMore={loadingMoreNotifs}
        onLoadMore={loadMoreNotifs}
        onMarkAllRead={handleMarkAllRead}
        onMarkSingleRead={markRead}
        onClickItem={handleClickNotification}
      />

      {/* Stacked Payslip & Daily Attendance Modal (Stitch Screen 5) */}
      {payslipModal.open && (
        <SalarySlipModal
          key={`worker-payslip-${payslipModal.month}-${payslipModal.year}`}
          refreshKey={refreshTick}
          month={payslipModal.month}
          year={payslipModal.year}
          targetMaNv={currentUser?.ma_nv}
          isAdminOrAccountant={false}
          showToast={showToast}
          onStatusUpdated={() => {
            fetchNotifications({ filterOverride: notifFilter, offset: 0, append: false });
          }}
          onClose={() => setPayslipModal((p) => ({ ...p, open: false }))}
        />
      )}

      {/* Modal Bổ Sung Giờ Ra 1 Chạm khi phát hiện quên Check-out */}
      {fixCheckoutInfo && (
        <SmartLeaveRequestModal
          currentUser={currentUser}
          initialDate={fixCheckoutInfo.iso_date || fixCheckoutInfo.work_date || ""}
          initialMode="ATTENDANCE_COMPENSATION"
          initialCorrectionMode="CHECK_OUT"
          initialCheckInTime={fixCheckoutInfo.check_in_time ? String(fixCheckoutInfo.check_in_time).slice(0, 5) : ""}
          initialCheckOutTime=""
          initialReason={`Ngày ${fixCheckoutInfo.short_date} em đã chấm công Vào lúc ${String(fixCheckoutInfo.check_in_time || "").slice(0, 5)} nhưng quên bấm Giờ Ra. Kính mong Admin duyệt bổ sung giờ ra.`}
          onClose={() => setFixCheckoutInfo(null)}
          onRequestSubmitted={() => {
            setFixCheckoutInfo(null);
            setCheckInSyncKey((k) => k + 1);
            setRefreshTick((t) => t + 1);
            fetchNotifications({ filterOverride: notifFilter, offset: 0, append: false });
            if (showToast) showToast("Đã gửi đơn bổ sung giờ ra thành công!", "success");
          }}
        />
      )}
    </>
  );
}
