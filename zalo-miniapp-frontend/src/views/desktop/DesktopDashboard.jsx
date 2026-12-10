import React, { useState, useEffect, useCallback, useMemo, useRef, lazy, Suspense } from "react";
import DesktopSidebar, { DesktopMobileBottomNav } from "../../components/DesktopSidebar";
import DesktopHeader from "../../components/DesktopHeader";
import AdminLayout from "../../layouts/AdminLayout";
import AccountantLayout from "../../layouts/AccountantLayout";
import RequestsManagementTab from "./RequestsManagementTab";
import EmployeeManagementTab from "./EmployeeManagementTab";
import CompanySettingsTab from "./CompanySettingsTab";
import HolidaysTab from "./HolidaysTab";
import WorkerProfileTab from "../worker/WorkerProfileTab";
import WorkerHistoryTab from "../worker/WorkerHistoryTab";
import WorkerRequestsTab from "../worker/WorkerRequestsTab";
import OneTouchCheckIn from "../../components/OneTouchCheckIn";
import RealtimeAttendanceAlertCard from "../../components/RealtimeAttendanceAlertCard";
import SmartLeaveRequestModal from "../../components/SmartLeaveRequestModal";
import SalarySlipModal from "../../components/SalarySlipModal";
import { getDefaultTabForRole, isTabAllowedForRole, ROLES, ROLE_LABELS } from "../../constants/roles";
import { safeGet, safePut } from "../../utils/api";
import { useLocalMediaPicker } from "../../hooks/useLocalMediaPicker";
import { AppButton, UserAvatar, BottomSheet } from "../../components/ui";
import { FontScaleSelector } from "../../context/FontScaleContext";
import {
  RefreshCw,
  Building2,
  ShieldCheck,
  Gift,
  HardDrive,
  Key,
  LogOut,
  Camera,
  Trash2,
  Loader2,
  ChevronDown,
  Check,
  X,
  Clock,
  FileText
} from "lucide-react";

const SETTINGS_OPTIONS = [
  {
    id: "company",
    label: "Công ty & Vị trí",
    description: "Thông tin doanh nghiệp, tọa độ GPS/Wi-Fi & Khối làm việc",
    icon: Building2
  },
  {
    id: "permissions",
    label: "Phân quyền kế toán",
    description: "Cấp quyền thao tác cho vai trò Kế toán",
    icon: ShieldCheck
  },
  {
    id: "holidays",
    label: "Ngày lễ",
    description: "Lịch 11 ngày nghỉ lễ & hệ số lương ngày lễ",
    icon: Gift
  },
  {
    id: "media_storage",
    label: "Quản lý Media",
    description: "Dung lượng Cloudinary & dọn tệp mồ côi",
    icon: HardDrive
  }
];

// Lazy-load các phân hệ quản trị
const AttendanceMatrixTable = lazy(() => import("../../components/AttendanceMatrixTable"));
const PayrollGridTable = lazy(() => import("../../components/PayrollGridTable"));
const AccountantPermissionView = lazy(() => import("../../components/AccountantPermissionView"));
const MediaStorageManagementTab = lazy(() => import("./MediaStorageManagementTab"));

export default function DesktopDashboard({
  currentUser,
  activeRole,
  onLogout,
  onClearCache,
  onUserUpdated,
  showToast,
  onChangePasswordRequest
}) {
  const [currentTab, setCurrentTab] = useState(() => {
    const r = activeRole || currentUser?.role;
    return getDefaultTabForRole(r, currentUser?.dynamic_permissions || {});
  });
  const [settingsSubTab, setSettingsSubTab] = useState("company");
  const [isSettingsPickerOpen, setIsSettingsPickerOpen] = useState(false);
  const [isMobileSettingsSheet, setIsMobileSettingsSheet] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth < 768 : false
  );
  const settingsDropdownRef = useRef(null);
  const [focusTarget, setFocusTarget] = useState(null);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const mql = window.matchMedia("(max-width: 767px)");
    const syncViewportMode = (e) => {
      setIsMobileSettingsSheet(Boolean(e?.matches ?? mql.matches));
    };
    syncViewportMode(mql);
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", syncViewportMode);
      return () => mql.removeEventListener("change", syncViewportMode);
    }
    mql.addListener(syncViewportMode);
    return () => mql.removeListener(syncViewportMode);
  }, []);

  useEffect(() => {
    if (!isSettingsPickerOpen || isMobileSettingsSheet) return undefined;
    const handleOutsideClick = (e) => {
      if (settingsDropdownRef.current && !settingsDropdownRef.current.contains(e.target)) {
        setIsSettingsPickerOpen(false);
      }
    };
    const handleEsc = (e) => {
      if (e.key === "Escape") setIsSettingsPickerOpen(false);
    };
    document.addEventListener("mousedown", handleOutsideClick);
    document.addEventListener("touchstart", handleOutsideClick, { passive: true });
    window.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
      document.removeEventListener("touchstart", handleOutsideClick);
      window.removeEventListener("keydown", handleEsc);
    };
  }, [isSettingsPickerOpen, isMobileSettingsSheet]);
  const [liveDynamicPerms, setLiveDynamicPerms] = useState(null);

  const [selectedMonth, setSelectedMonth] = useState(new Date().getMonth() + 1);
  const [selectedYear, setSelectedYear] = useState(new Date().getFullYear());
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [myAttendanceSubTab, setMyAttendanceSubTab] = useState("attendance");
  const [fixCheckoutInfo, setFixCheckoutInfo] = useState(null);
  const adminAvatarPicker = useLocalMediaPicker({
    allowPdf: false,
    squareCrop: true,
    maxEdge: 360,
    quality: 0.82,
    preferredMime: "image/webp",
    onError: (msg) => showToast?.(msg, "error")
  });
  const [adminAvatarSaving, setAdminAvatarSaving] = useState(false);
  const [personalPayslipModal, setPersonalPayslipModal] = useState({
    open: false,
    month: new Date().getMonth() + 1,
    year: new Date().getFullYear()
  });
  const [alertsLoading, setAlertsLoading] = useState(false);
  const [alertsSummary, setAlertsSummary] = useState({
    fraud_count: 0,
    fraud_alerts: [],
    disputed_salary_count: 0,
    salary_disputes: [],
    pending_device_count: 0,
    pending_device_alerts: [],
    pending_requests_count: 0,
    pending_requests: [],
    total_red_alerts: 0,
    total_actionable_count: 0,
    actionable_alerts: []
  });

  const fetchAlertsSummary = useCallback(async () => {
    setAlertsLoading(true);
    try {
      const res = await safeGet("/notifications/summary");
      if (res?.success && res.data) {
        setAlertsSummary(res.data);
      }
    } catch {
      // Bỏ qua lỗi mạng nền khi tải badge cảnh báo
    } finally {
      setAlertsLoading(false);
    }
  }, []);

  const resolvedRole = activeRole || currentUser?.role;
  const effectiveDynamicPerms = useMemo(() => ({
    ...(currentUser?.dynamic_permissions || {}),
    ...(liveDynamicPerms || {})
  }), [currentUser?.dynamic_permissions, liveDynamicPerms]);

  const fetchLiveDynamicPerms = useCallback(async () => {
    if (resolvedRole !== "accountant") return;
    try {
      const res = await safeGet("/settings/accountant-permissions");
      if (!res?.success) return;
      const raw = res.data;
      if (Array.isArray(raw)) {
        const map = {};
        for (const row of raw) {
          if (row?.permission_key) map[row.permission_key] = Boolean(row.is_enabled);
        }
        setLiveDynamicPerms(map);
      } else if (raw && typeof raw === "object") {
        setLiveDynamicPerms(raw);
      }
    } catch {
      // Bỏ qua lỗi tải nền phân quyền động
    }
  }, [resolvedRole]);

  useEffect(() => {
    fetchLiveDynamicPerms();
  }, [fetchLiveDynamicPerms, refreshTick, currentTab]);

  useEffect(() => {
    if (resolvedRole !== "accountant") return undefined;
    const handleVisibilityOrFocus = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        fetchLiveDynamicPerms();
      }
    };
    window.addEventListener("focus", handleVisibilityOrFocus);
    document.addEventListener("visibilitychange", handleVisibilityOrFocus);
    return () => {
      window.removeEventListener("focus", handleVisibilityOrFocus);
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
    };
  }, [resolvedRole, fetchLiveDynamicPerms]);

  const effectiveTab = isTabAllowedForRole(currentTab, resolvedRole, effectiveDynamicPerms)
    ? currentTab
    : getDefaultTabForRole(resolvedRole, effectiveDynamicPerms);

  useEffect(() => {
    if (!isTabAllowedForRole(currentTab, resolvedRole, effectiveDynamicPerms)) {
      setCurrentTab(getDefaultTabForRole(resolvedRole, effectiveDynamicPerms));
    }
  }, [currentTab, resolvedRole, effectiveDynamicPerms]);

  useEffect(() => {
    fetchAlertsSummary();
  }, [fetchAlertsSummary, refreshTick, effectiveTab]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const handleRequestsUpdated = (e) => {
      if (e?.detail?.source === "requests-management-tab") return;
      setRefreshTick((t) => t + 1);
      fetchAlertsSummary();
    };
    window.addEventListener("sedinco:requests-updated", handleRequestsUpdated);
    return () => window.removeEventListener("sedinco:requests-updated", handleRequestsUpdated);
  }, [fetchAlertsSummary]);

  const handleMonthChange = (m, y) => {
    if (m) setSelectedMonth(Number(m));
    if (y) setSelectedYear(Number(y));
  };

  const navigateToTarget = useCallback((rawTab, subTabOverride = null) => {
    let nextTab = rawTab || getDefaultTabForRole(resolvedRole, effectiveDynamicPerms);
    let nextSubTab = subTabOverride;

    if (nextTab === "management") {
      if (nextSubTab === "payroll") {
        nextTab = "payroll";
      } else {
        nextTab = "employees";
      }
    } else if (nextTab === "devices" || nextTab === "audit_logs") {
      nextTab = "employees";
    } else if (
      (nextTab === "company" || nextTab === "permissions" || nextTab === "holidays" || nextTab === "media_storage") &&
      resolvedRole === ROLES.ADMIN
    ) {
      nextSubTab = nextTab;
      nextTab = "settings";
    }

    if (!isTabAllowedForRole(nextTab, resolvedRole, effectiveDynamicPerms)) return;
    setCurrentTab(nextTab);
    if (nextTab === "settings" && nextSubTab) {
      setSettingsSubTab(nextSubTab);
    }
    setIsMobileMenuOpen(false);
  }, [resolvedRole, effectiveDynamicPerms]);

  const handleNavigateAlert = useCallback((alert) => {
    if (!alert) return;
    if (alert.notification_id && !alert._alreadyMarkedRead) {
      safePut(`/notifications/${alert.notification_id}/read`, {})
        .then(() => fetchAlertsSummary())
        .catch(() => {});
    } else if (alert._alreadyMarkedRead) {
      fetchAlertsSummary();
    }
    if (alert.month && alert.year) {
      setSelectedMonth(Number(alert.month));
      setSelectedYear(Number(alert.year));
    }
    const resolvedTab = alert.target_tab || "management";
    const resolvedSub = alert.target_subtab || null;
    if (resolvedTab === "payslip" && resolvedRole !== ROLES.ADMIN) {
      setPersonalPayslipModal({
        open: true,
        month: Number(alert.month || selectedMonth || new Date().getMonth() + 1),
        year: Number(alert.year || selectedYear || new Date().getFullYear())
      });
      setIsMobileMenuOpen(false);
      return;
    }
    if (resolvedTab === "my_attendance" && resolvedRole === ROLES.ACCOUNTANT) {
      navigateToTarget("my_attendance");
      setMyAttendanceSubTab(
        resolvedSub === "requests" || alert.category === "request" ? "requests" : "attendance"
      );
      return;
    }
    if (
      resolvedTab === "requests" &&
      resolvedRole === ROLES.ACCOUNTANT &&
      !isTabAllowedForRole("requests", resolvedRole, effectiveDynamicPerms) &&
      isTabAllowedForRole("my_attendance", resolvedRole, effectiveDynamicPerms)
    ) {
      navigateToTarget("my_attendance");
      setMyAttendanceSubTab("requests");
      return;
    }
    navigateToTarget(resolvedTab, resolvedSub);
    setFocusTarget({
      tab: resolvedTab,
      subTab: resolvedSub,
      ma_nv: alert.target_ma_nv || null,
      id: alert.target_id || null,
      category: alert.category || null,
      month: alert.month || null,
      year: alert.year || null,
      ts: Date.now()
    });
  }, [navigateToTarget, fetchAlertsSummary, resolvedRole, selectedMonth, selectedYear, effectiveDynamicPerms]);

  const handleQuickAttendanceFromAlert = useCallback(() => {
    if (resolvedRole !== ROLES.ACCOUNTANT || !effectiveDynamicPerms?.accountant_manual_checkin) return;
    setCurrentTab("my_attendance");
    setMyAttendanceSubTab("attendance");
    setIsMobileMenuOpen(false);
    if (typeof window !== "undefined" && typeof document !== "undefined") {
      window.setTimeout(() => {
        const btn = document.getElementById("btn-start-checkin");
        if (btn) {
          try {
            btn.scrollIntoView({ behavior: "smooth", block: "center" });
            btn.focus({ preventScroll: true });
          } catch {}
        }
      }, 100);
    }
  }, [resolvedRole, effectiveDynamicPerms?.accountant_manual_checkin]);

  const mgmtInitialFilter = focusTarget?.category === "device" ? "alerts" : "all";
  const RoleLayout = resolvedRole === ROLES.ACCOUNTANT ? AccountantLayout : AdminLayout;

  return (
    <>
      <RoleLayout
        role={resolvedRole}
        dataScrollContainer="desktop"
        mainClassName="p-3 sm:p-5 pb-8 bg-[#F1F5F9] dark:bg-[#0B1120]"
        sidebar={
          <DesktopSidebar
            currentTab={effectiveTab}
            setCurrentTab={(tabId) => {
              setFocusTarget(null);
              navigateToTarget(tabId);
            }}
            activeRole={resolvedRole}
            dynamicPerms={effectiveDynamicPerms}
            currentUser={currentUser}
            onLogout={onLogout}
            onClearCache={onClearCache}
            alertsSummary={alertsSummary}
            pendingRequestsCount={alertsSummary.pending_requests_count || 0}
            isMobileMenuOpen={isMobileMenuOpen}
            onCloseMobileMenu={() => setIsMobileMenuOpen(false)}
            onOpenMobileMenu={() => setIsMobileMenuOpen(true)}
            showMobileBottomNav={false}
          />
        }
        header={
          <DesktopHeader
            currentUser={currentUser}
            activeRole={resolvedRole}
            dynamicPerms={effectiveDynamicPerms}
            currentTab={effectiveTab}
            settingsSubTab={settingsSubTab}
            setCurrentTab={(tabId) => {
              setFocusTarget(null);
              navigateToTarget(tabId);
            }}
            onNavigateAlert={handleNavigateAlert}
            onLogout={onLogout}
            onChangePasswordRequest={onChangePasswordRequest}
            alertsSummary={alertsSummary}
            refreshSignal={refreshTick}
            isLoading={alertsLoading}
            onOpenMobileMenu={() => setIsMobileMenuOpen(true)}
            onRefresh={() => {
              setRefreshTick((t) => t + 1);
              fetchAlertsSummary();
            }}
          />
        }
        bottomNav={
          <DesktopMobileBottomNav
            activeRole={resolvedRole}
            dynamicPerms={effectiveDynamicPerms}
            alertsSummary={alertsSummary}
            pendingRequestsCount={alertsSummary.pending_requests_count || 0}
            currentTab={effectiveTab}
            setCurrentTab={(tabId) => {
              setFocusTarget(null);
              navigateToTarget(tabId);
            }}
            onOpenMobileMenu={() => setIsMobileMenuOpen(true)}
          />
        }
      >
        {resolvedRole === ROLES.ACCOUNTANT && Boolean(effectiveDynamicPerms?.accountant_manual_checkin) && (
          <div className="mb-4 max-w-2xl mx-auto empty:hidden">
            <RealtimeAttendanceAlertCard
              currentUser={currentUser}
              dynamicPermissions={effectiveDynamicPerms}
              refreshSignal={refreshTick}
              onActionClick={handleQuickAttendanceFromAlert}
            />
          </div>
        )}

        <div key={effectiveTab} className="animate-tab-enter">
          <Suspense
            fallback={
              <div className="h-full flex flex-col items-center justify-center text-slate-500 gap-3 py-12">
                <RefreshCw className="w-8 h-8 animate-spin text-[#E11D48]" />
                <span className="text-xs font-semibold">Đang tải phân hệ quản trị...</span>
              </div>
            }
          >
            {/* 1. Nhân sự */}
            {effectiveTab === "employees" && (
              <EmployeeManagementTab
                refreshSignal={refreshTick}
                currentUser={currentUser}
                activeRole={resolvedRole}
                dynamicPerms={effectiveDynamicPerms}
                showToast={showToast}
                initialFilter={resolvedRole === ROLES.ADMIN ? mgmtInitialFilter : "all"}
                focusTarget={focusTarget}
                alertsSummary={alertsSummary}
                pendingDeviceCount={alertsSummary?.pending_device_count || 0}
                onRefreshAlerts={fetchAlertsSummary}
              />
            )}

            {/* 2. Ma Trận Chấm Công Toàn Công Ty */}
            {effectiveTab === "matrix" && (
              <AttendanceMatrixTable
                key={`matrix-${selectedMonth}-${selectedYear}`}
                refreshSignal={refreshTick}
                currentUser={currentUser}
                activeRole={resolvedRole}
                userRole={resolvedRole}
                dynamicPerms={effectiveDynamicPerms}
                month={selectedMonth}
                year={selectedYear}
                onMonthChange={handleMonthChange}
                onRefresh={fetchAlertsSummary}
                showToast={showToast}
                onShowToast={showToast}
              />
            )}

            {/* 3. Xét Duyệt Đơn Từ */}
            {effectiveTab === "requests" && (
              <RequestsManagementTab
                currentUser={currentUser}
                activeRole={resolvedRole}
                dynamicPerms={effectiveDynamicPerms}
                focusTarget={focusTarget}
                refreshSignal={refreshTick}
                onRequestsChanged={() => {
                  setRefreshTick((t) => t + 1);
                  fetchAlertsSummary();
                }}
                showToast={showToast}
              />
            )}

            {/* 4. Bảng Lương (Admin & Kế toán truy cập trực tiếp) */}
            {effectiveTab === "payroll" && (
              <PayrollGridTable
                key={`payroll-${selectedMonth}-${selectedYear}`}
                refreshSignal={refreshTick}
                currentUser={currentUser}
                activeRole={resolvedRole}
                userRole={resolvedRole}
                dynamicPerms={effectiveDynamicPerms}
                month={selectedMonth}
                year={selectedYear}
                onMonthChange={handleMonthChange}
                focusTarget={focusTarget}
                onRefresh={fetchAlertsSummary}
                showToast={showToast}
                onShowToast={showToast}
              />
            )}

            {/* 4.5. Chấm công Kế toán (Render 100% cùng component Nhân viên khi bật quyền) */}
            {effectiveTab === "my_attendance" &&
              resolvedRole === ROLES.ACCOUNTANT &&
              Boolean(effectiveDynamicPerms?.accountant_manual_checkin) && (
              <div className="max-w-lg mx-auto space-y-4">
                <div
                  data-filter-group="accountant-my-attendance-subtabs"
                  className="grid grid-cols-2 gap-1.5 p-1 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 shadow-xs"
                >
                  <button
                    type="button"
                    data-testid="accountant-my-attendance-pill"
                    data-active={myAttendanceSubTab === "attendance" ? "true" : "false"}
                    onClick={() => setMyAttendanceSubTab("attendance")}
                    className={`min-h-[44px] px-3 py-2 rounded-xl text-xs font-extrabold inline-flex items-center justify-center gap-1.5 transition cursor-pointer ${
                      myAttendanceSubTab === "attendance"
                        ? "bg-[#E11D48] text-white dark:bg-rose-600 shadow-xs"
                        : "text-slate-600 hover:text-[#111C2D] dark:text-slate-300 dark:hover:text-white"
                    }`}
                  >
                    <Clock className="w-4 h-4 shrink-0" />
                    <span>Chấm công &amp; Lịch công</span>
                  </button>
                  <button
                    type="button"
                    data-testid="accountant-my-requests-pill"
                    data-active={myAttendanceSubTab === "requests" ? "true" : "false"}
                    onClick={() => setMyAttendanceSubTab("requests")}
                    className={`min-h-[44px] px-3 py-2 rounded-xl text-xs font-extrabold inline-flex items-center justify-center gap-1.5 transition cursor-pointer ${
                      myAttendanceSubTab === "requests"
                        ? "bg-[#E11D48] text-white dark:bg-rose-600 shadow-xs"
                        : "text-slate-600 hover:text-[#111C2D] dark:text-slate-300 dark:hover:text-white"
                    }`}
                  >
                    <FileText className="w-4 h-4 shrink-0" />
                    <span>Đơn từ cá nhân</span>
                  </button>
                </div>

                {myAttendanceSubTab === "requests" ? (
                  <WorkerRequestsTab
                    currentUser={currentUser}
                    showToast={showToast}
                    onRequestsChanged={() => {
                      setRefreshTick((t) => t + 1);
                      fetchAlertsSummary();
                    }}
                  />
                ) : (
                  <>
                    <OneTouchCheckIn
                      currentUser={currentUser}
                      showToast={showToast}
                      onCheckInSuccess={(res) => {
                        setRefreshTick((t) => t + 1);
                        if (showToast && res?.autoShiftMsg) {
                          showToast(res.autoShiftMsg, "success");
                        }
                      }}
                      onOpenFixCheckoutRequest={(record) => setFixCheckoutInfo(record)}
                    />
                    <WorkerHistoryTab
                      currentUser={currentUser}
                      showToast={showToast}
                      refreshSignal={refreshTick}
                      onOpenPayslip={(m, y) =>
                        setPersonalPayslipModal({
                          open: true,
                          month: Number(m) || selectedMonth,
                          year: Number(y) || selectedYear
                        })
                      }
                    />
                  </>
                )}
              </div>
            )}

            {/* 5. Cài Đặt Hệ Thống (Compact Enterprise Option Selector) */}
            {effectiveTab === "settings" && resolvedRole === ROLES.ADMIN && (() => {
              const activeSettingOpt =
                SETTINGS_OPTIONS.find((item) => item.id === settingsSubTab) || SETTINGS_OPTIONS[0];
              const ActiveSettingIcon = activeSettingOpt.icon;

              return (
                <div className="space-y-4">
                  {/* Thanh Option Selector Thống Nhất (Dropdown trên Desktop >= 768px & Bottom Sheet trên Mobile < 768px) */}
                  <div ref={settingsDropdownRef} className="relative max-w-3xl mx-auto">
                    <button
                      type="button"
                      data-testid="settings-option-selector-trigger"
                      aria-expanded={isSettingsPickerOpen}
                      aria-haspopup="listbox"
                      onClick={() => {
                        if (typeof window !== "undefined" && window.innerWidth < 768) {
                          setIsMobileSettingsSheet(true);
                        } else {
                          setIsMobileSettingsSheet(false);
                        }
                        setIsSettingsPickerOpen((prev) => !prev);
                      }}
                      className="w-full min-h-[60px] bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 hover:border-[#E11D48] dark:hover:border-rose-500/60 rounded-2xl p-3.5 sm:p-4 shadow-sm text-left transition active:scale-[0.99] cursor-pointer"
                    >
                      {/* Tầng 1: Icon + Tiêu đề phân mục bên trái, Nút mũi tên bên phải */}
                      <div className="flex items-start justify-between gap-2.5 w-full">
                        <div className="flex items-start gap-3 min-w-0 flex-1">
                          <div className="w-10 h-10 rounded-xl bg-[#FFE4E6] dark:bg-rose-950/70 text-[#E11D48] dark:text-rose-300 border border-rose-200/70 dark:border-rose-800/60 flex items-center justify-center shrink-0">
                            <ActiveSettingIcon className="w-5 h-5" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <span className="block text-[11px] font-extrabold uppercase tracking-wider text-[#E11D48] dark:text-rose-400 leading-snug">
                              Danh mục cài đặt
                            </span>
                            <div className="font-extrabold text-sm sm:text-base text-[#111C2D] dark:text-white whitespace-normal break-words overflow-visible leading-snug">
                              {activeSettingOpt.label}
                            </div>
                          </div>
                        </div>

                        <div className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-[#F0F3FF] dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700 text-xs font-extrabold text-[#111C2D] dark:text-slate-200 shrink-0 mt-0.5">
                          <span className="hidden sm:inline">Chọn mục</span>
                          <ChevronDown
                            className={`w-4 h-4 text-[#E11D48] dark:text-rose-400 transition-transform duration-200 ${
                              isSettingsPickerOpen ? "rotate-180" : ""
                            }`}
                          />
                        </div>
                      </div>

                      {/* Tầng 2: Dòng mô tả chức năng trải trọn 100% chiều rộng */}
                      <div className="w-full mt-1.5 text-xs text-slate-600 dark:text-slate-300 whitespace-normal break-words overflow-visible leading-snug">
                        {activeSettingOpt.description}
                      </div>
                    </button>

                    {/* Desktop Dropdown / Popover (>= 768px) */}
                    {isSettingsPickerOpen && !isMobileSettingsSheet && (
                      <div
                        role="listbox"
                        data-testid="settings-option-dropdown"
                        className="hidden md:block absolute left-0 right-0 top-full mt-2 z-50 bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-700 rounded-2xl shadow-2xl p-2 space-y-1 animate-fade-in"
                      >
                        {SETTINGS_OPTIONS.map((opt) => {
                          const OptIcon = opt.icon;
                          const isSelected = settingsSubTab === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              role="option"
                              aria-selected={isSelected}
                              data-subtab={opt.id}
                              data-active={isSelected ? "true" : "false"}
                              onClick={() => {
                                setSettingsSubTab(opt.id);
                                setIsSettingsPickerOpen(false);
                              }}
                              className={`w-full min-h-[54px] px-3.5 py-2.5 rounded-xl flex items-start justify-between gap-3 text-left transition cursor-pointer ${
                                isSelected
                                  ? "bg-[#FFE4E6]/70 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800/70"
                                  : "hover:bg-[#F0F3FF] dark:hover:bg-slate-800/80 border border-transparent"
                              }`}
                            >
                              <div className="flex items-start gap-3 min-w-0 flex-1">
                                <div
                                  className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                                    isSelected
                                      ? "bg-[#E11D48] text-white"
                                      : "bg-[#F0F3FF] dark:bg-slate-800 text-slate-700 dark:text-slate-300"
                                  }`}
                                >
                                  <OptIcon className="w-5 h-5" />
                                </div>
                                <div className="min-w-0 flex-1">
                                  <div
                                    className={`text-sm font-extrabold whitespace-normal break-words overflow-visible leading-snug ${
                                      isSelected
                                        ? "text-[#B80035] dark:text-rose-200"
                                        : "text-[#111C2D] dark:text-white"
                                    }`}
                                  >
                                    {opt.label}
                                  </div>
                                  <div className="text-xs text-slate-500 dark:text-slate-400 whitespace-normal break-words overflow-visible leading-snug mt-0.5">
                                    {opt.description}
                                  </div>
                                </div>
                              </div>

                              {isSelected && (
                                <span className="w-7 h-7 rounded-full bg-[#E11D48] text-white flex items-center justify-center shrink-0 mt-1">
                                  <Check className="w-4 h-4 stroke-[3]" />
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {/* Mobile Bottom Sheet Picker (< 768px) */}
                    <BottomSheet
                      open={isSettingsPickerOpen && isMobileSettingsSheet}
                      onClose={() => setIsSettingsPickerOpen(false)}
                      title="Chọn phân mục Cài đặt"
                      subtitle="Chạm vào phân mục cần cấu hình"
                      footer={null}
                    >
                      <div className="p-3.5 space-y-2" role="listbox">
                        {SETTINGS_OPTIONS.map((opt) => {
                          const OptIcon = opt.icon;
                          const isSelected = settingsSubTab === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              role="option"
                              aria-selected={isSelected}
                              data-subtab={opt.id}
                              data-active={isSelected ? "true" : "false"}
                              onClick={() => {
                                setSettingsSubTab(opt.id);
                                setIsSettingsPickerOpen(false);
                              }}
                              className={`w-full min-h-[56px] p-3 rounded-2xl border flex items-center justify-between gap-3 text-left transition active:scale-[0.99] cursor-pointer ${
                                isSelected
                                  ? "bg-[#FFE4E6]/80 dark:bg-rose-950/60 border-rose-300 dark:border-rose-700"
                                  : "bg-white dark:bg-slate-800/90 border-slate-200/80 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
                              }`}
                            >
                              <div className="flex items-center gap-3 min-w-0 flex-1">
                                <div
                                  className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                                    isSelected
                                      ? "bg-[#E11D48] text-white"
                                      : "bg-[#F0F3FF] dark:bg-slate-700 text-slate-700 dark:text-slate-200"
                                  }`}
                                >
                                  <OptIcon className="w-5 h-5" />
                                </div>
                                <div className="min-w-0 flex-1">
                                  <div
                                    className={`text-sm font-extrabold leading-snug ${
                                      isSelected
                                        ? "text-[#B80035] dark:text-rose-200"
                                        : "text-[#111C2D] dark:text-white"
                                    }`}
                                  >
                                    {opt.label}
                                  </div>
                                  <div className="text-xs text-slate-500 dark:text-slate-400 leading-snug mt-0.5">
                                    {opt.description}
                                  </div>
                                </div>
                              </div>

                              {isSelected && (
                                <span className="w-7 h-7 rounded-full bg-[#E11D48] text-white flex items-center justify-center shrink-0">
                                  <Check className="w-4 h-4 stroke-[3]" />
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </BottomSheet>
                  </div>

                  {settingsSubTab === "company" && (
                    <CompanySettingsTab
                      currentUser={currentUser}
                      showToast={showToast}
                    />
                  )}
                  {settingsSubTab === "permissions" && (
                    <AccountantPermissionView
                      currentUser={currentUser}
                      showToast={showToast}
                    />
                  )}
                  {settingsSubTab === "holidays" && (
                    <HolidaysTab
                      currentUser={currentUser}
                      showToast={showToast}
                    />
                  )}
                  {settingsSubTab === "media_storage" && (
                    <MediaStorageManagementTab
                      currentUser={currentUser}
                      showToast={showToast}
                    />
                  )}
                </div>
              );
            })()}

            {/* 6. Hồ Sơ Quản Trị (Tách biệt hoàn toàn khỏi chấm công/lương cá nhân) / Hồ Sơ Kế Toán */}
            {effectiveTab === "profile" && (
              resolvedRole === ROLES.ADMIN ? (
                <div className="max-w-lg mx-auto space-y-4">
                  <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-3xl p-5 sm:p-6 shadow-xl space-y-5">
                    <div className="flex items-start gap-4">
                      <div className="relative shrink-0 flex flex-col items-center gap-1.5">
                        <div className="relative">
                          <UserAvatar
                            name={currentUser?.ho_ten || "Ban Giám Đốc"}
                            avatarUrl={adminAvatarPicker.stagedMedia ? adminAvatarPicker.stagedMedia.previewUrl : currentUser?.avatar_url}
                            size="xl"
                          />
                          <input
                            ref={adminAvatarPicker.galleryInputRef}
                            type="file"
                            accept="image/*"
                            data-testid="admin-avatar-input"
                            className="hidden"
                            onChange={adminAvatarPicker.handleFileInputChange}
                          />
                          <button
                            type="button"
                            disabled={adminAvatarSaving || adminAvatarPicker.isPreparing}
                            data-testid="admin-avatar-upload-btn"
                            onClick={() => adminAvatarPicker.openGallery()}
                            aria-label="Đổi ảnh đại diện quản trị"
                            title="Đổi ảnh đại diện"
                            className="absolute -bottom-1.5 -right-1.5 w-11 h-11 min-w-[44px] min-h-[44px] rounded-full bg-[#E11D48] hover:bg-[#BE123C] text-white border-2 border-white dark:border-slate-900 shadow-sm flex items-center justify-center cursor-pointer disabled:opacity-60 transition-colors"
                          >
                            {adminAvatarSaving || adminAvatarPicker.isPreparing ? (
                              <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                              <Camera className="w-4 h-4" />
                            )}
                          </button>
                        </div>
                        {adminAvatarPicker.stagedMedia ? (
                          <div className="flex flex-col gap-1.5 w-full">
                            <button
                              type="button"
                              disabled={adminAvatarSaving}
                              data-testid="admin-avatar-save-btn"
                              onClick={async () => {
                                const file = adminAvatarPicker.stagedMedia?.file;
                                if (!file || adminAvatarSaving) return;
                                setAdminAvatarSaving(true);
                                try {
                                  const formData = new FormData();
                                  formData.append("file", file, adminAvatarPicker.stagedMedia.filename || "admin_avatar.webp");
                                  const res = await safePut("/account/avatar", formData);
                                  if (res?.success) {
                                    const finalUrl = res?.data?.avatar_url ?? null;
                                    adminAvatarPicker.clearStagedMedia();
                                    onUserUpdated?.({ avatar_url: finalUrl });
                                    showToast?.(res.message || "Đã cập nhật ảnh đại diện!", "success");
                                  } else {
                                    showToast?.(res?.message || "Không thể cập nhật ảnh đại diện.", "error");
                                  }
                                } catch (err) {
                                  showToast?.(err?.message || "Không thể cập nhật ảnh đại diện.", "error");
                                } finally {
                                  setAdminAvatarSaving(false);
                                }
                              }}
                              className="min-h-[44px] inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-xl bg-[#E11D48] hover:bg-[#BE123C] text-white text-xs font-bold shadow-xs cursor-pointer disabled:opacity-60 whitespace-nowrap transition-colors"
                            >
                              {adminAvatarSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                              <span>Lưu ảnh đại diện</span>
                            </button>
                            <button
                              type="button"
                              disabled={adminAvatarSaving}
                              data-testid="admin-avatar-cancel-btn"
                              onClick={() => adminAvatarPicker.clearStagedMedia()}
                              className="min-h-[44px] inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50 transition-colors"
                            >
                              <X className="w-3.5 h-3.5" />
                              <span>Hủy</span>
                            </button>
                          </div>
                        ) : currentUser?.avatar_url && (
                          <button
                            type="button"
                            disabled={adminAvatarSaving}
                            data-testid="admin-avatar-delete-btn"
                            onClick={async () => {
                              setAdminAvatarSaving(true);
                              try {
                                const res = await safePut("/account/avatar", { avatar_url: null });
                                if (res?.success) {
                                  onUserUpdated?.({ avatar_url: null });
                                  showToast?.(res.message || "Đã xóa ảnh đại diện!", "success");
                                }
                              } catch (err) {
                                showToast?.(err?.message || "Không thể xóa ảnh đại diện.", "error");
                              } finally {
                                setAdminAvatarSaving(false);
                              }
                            }}
                            className="min-h-[44px] inline-flex items-center gap-1 px-2.5 py-2 rounded-xl bg-slate-100 hover:bg-rose-50 dark:bg-slate-800 dark:hover:bg-rose-950/60 border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-600 hover:text-rose-700 dark:text-slate-300 dark:hover:text-rose-300 cursor-pointer disabled:opacity-50 transition-colors"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>Xóa ảnh</span>
                          </button>
                        )}
                      </div>
                      <div className="min-w-0 flex-1 space-y-1">
                        <h3 className="text-lg font-black text-slate-900 dark:text-white break-words leading-snug">
                          {currentUser?.ho_ten || "Ban Giám Đốc"}
                        </h3>
                        <div className="text-xs font-mono font-bold text-emerald-700 dark:text-emerald-400">
                          Tài khoản: {currentUser?.login_username || currentUser?.username || currentUser?.ma_nv || "admin"}
                        </div>
                        {currentUser?.phone && (
                          <div className="text-xs text-slate-600 dark:text-slate-300 font-semibold">
                            SĐT: {currentUser.phone}
                          </div>
                        )}
                        <span className="inline-block px-2.5 py-0.5 rounded-lg bg-amber-400 text-slate-950 text-xs font-black">
                          {ROLE_LABELS[ROLES.ADMIN]}
                        </span>
                      </div>
                    </div>

                    <div className="p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-950/70 border border-slate-200 dark:border-slate-800 text-xs sm:text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                      Tài khoản Quản trị viên chỉ dùng để điều hành, duyệt công/đơn từ và cấu hình hệ thống; không tính lương, không chấm công và không khóa thiết bị cá nhân.
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                      {typeof onChangePasswordRequest === "function" && (
                        <AppButton
                          variant="secondary"
                          icon={Key}
                          onClick={onChangePasswordRequest}
                        >
                          Tài khoản &amp; Mật khẩu
                        </AppButton>
                      )}
                      {typeof onLogout === "function" && (
                        <AppButton
                          variant="danger"
                          icon={LogOut}
                          onClick={onLogout}
                        >
                          Đăng xuất an toàn
                        </AppButton>
                      )}
                    </div>
                    {Boolean(currentUser?.must_change_password) && (
                      <div
                        data-testid="admin-temp-pw-reminder"
                        className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-700/60 text-xs text-amber-800 dark:text-amber-200 whitespace-normal break-words"
                      >
                        Bạn đang dùng mật khẩu tạm — bấm &ldquo;Tài khoản &amp; Mật khẩu&rdquo; ở trên để đổi bất cứ lúc nào.
                      </div>
                    )}
                  </div>
                  <FontScaleSelector />
                </div>
              ) : (
                <div className="max-w-lg mx-auto space-y-4">
                  {resolvedRole === ROLES.ACCOUNTANT &&
                    !["matrix", "payroll", "requests", "employees", "my_attendance"].some((t) =>
                      isTabAllowedForRole(t, ROLES.ACCOUNTANT, effectiveDynamicPerms)
                    ) && (
                      <div
                        data-testid="accountant-no-permissions-empty"
                        className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs sm:text-sm text-slate-600 dark:text-slate-300 leading-relaxed whitespace-normal break-words"
                      >
                        Tài khoản Kế toán hiện chưa được cấp quyền thao tác nghiệp vụ nào. Bạn vẫn có thể xem thông tin hồ sơ, phiếu lương cá nhân hoặc liên hệ Quản trị viên để kích hoạt quyền hạn.
                      </div>
                    )}
                  <WorkerProfileTab
                    currentUser={currentUser}
                    onLogout={onLogout}
                    onUserUpdated={onUserUpdated}
                    showToast={showToast}
                    onChangePasswordRequest={onChangePasswordRequest}
                  />
                </div>
              )
            )}
          </Suspense>
        </div>
      </RoleLayout>

      {personalPayslipModal.open && resolvedRole !== ROLES.ADMIN && (
        <SalarySlipModal
          month={personalPayslipModal.month}
          year={personalPayslipModal.year}
          targetMaNv={currentUser?.ma_nv}
          isAdminOrAccountant={false}
          showToast={showToast}
          onStatusUpdated={() => {
            fetchAlertsSummary();
            setRefreshTick((t) => t + 1);
          }}
          onClose={() => setPersonalPayslipModal((p) => ({ ...p, open: false }))}
        />
      )}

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
            setRefreshTick((t) => t + 1);
            fetchAlertsSummary();
            if (showToast) showToast("Đã gửi đơn bổ sung giờ ra thành công!", "success");
          }}
        />
      )}
    </>
  );
}
