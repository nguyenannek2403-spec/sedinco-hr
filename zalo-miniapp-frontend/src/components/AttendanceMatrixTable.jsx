import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  Calendar,
  Search,
  CheckCircle2,
  RefreshCw,
  Lock,
  AlertTriangle,
  ChevronRight,
  Clock
} from "lucide-react";
import { safeGet, safePost, generateIdempotencyKey } from "../utils/api";
import { useDebouncedValue } from "../hooks/useDebounce";
import useDepartments from "../hooks/useDepartments";
import { formatViWorkday, formatViCurrency, formatViNumber } from "../utils/viNumberFormat";
import { getMonthlyStandardWorkdays, isSundayDay } from "../utils/workdayUtils";
import { formatSignedCurrency, resolveDailyFinancials } from "../utils/payslipHelpers";
import { getRequestTypeLabel, getRequestStatusInfo } from "../utils/viLabels";
import { ROLES } from "../constants/roles";
import {
  AppButton,
  AppModal,
  EmptyState,
  MonthYearPicker,
  SkeletonList,
  UserAvatar
} from "./ui";

const WEEKDAYS = ["T2", "T3", "T4", "T5", "T6", "T7", "CN"];
const OT_QUICK_CHIPS = [0, 1, 2, 3, 4];

/**
 * Màu trạng thái trực quan trên lưới lịch tháng:
 * - Xanh lá: Đủ 1 công (1, 1/OT) / Nghỉ lễ (L)
 * - Xanh dương: Nửa công (0,5) / Nghỉ phép có lương (P)
 * - Đỏ nhạt: Vắng không phép / Nghỉ không lương (KL / KP)
 * - Xám: Chủ nhật (CN) / Ngày chưa tới
 */
const getBadgeStyle = (status, isSunday = false, detail = null) => {
  const s = String(status || "").trim().toUpperCase();
  const dur = String(detail?.duration_status || "").trim().toUpperCase();
  if (s === "WORKING" || dur === "WORKING_IN_PROGRESS") {
    return "bg-amber-100 dark:bg-amber-950/75 text-amber-900 dark:text-amber-200 border border-amber-400 dark:border-amber-600 font-black";
  }
  if (dur === "FORGOT_CHECKOUT_MORNING") {
    return "bg-sky-100 dark:bg-sky-950/75 text-sky-900 dark:text-sky-200 border border-sky-500/80 dark:border-sky-500/70 font-black";
  }
  if (dur === "FORGOT_CHECKOUT_AFTERNOON") {
    return "bg-rose-100 dark:bg-rose-950/75 text-rose-900 dark:text-rose-200 border border-rose-400 dark:border-rose-600 font-black";
  }
  if (s === "1" || s === "1/OT" || s === "L") {
    return "bg-emerald-100 dark:bg-emerald-950/75 text-emerald-900 dark:text-emerald-200 border border-emerald-500/80 dark:border-emerald-500/70 font-black";
  }
  if (s === "0.5" || s === "P") {
    return "bg-sky-100 dark:bg-sky-950/75 text-sky-900 dark:text-sky-200 border border-sky-500/80 dark:border-sky-500/70 font-black";
  }
  if (s === "OT") {
    return "bg-indigo-100 dark:bg-indigo-950/75 text-indigo-900 dark:text-indigo-200 border border-indigo-500/80 dark:border-indigo-500/70 font-black";
  }
  if (s === "KL" || s === "KP" || s === "0" || s === "V") {
    return "bg-rose-100 dark:bg-rose-950/75 text-rose-900 dark:text-rose-200 border border-rose-400 dark:border-rose-600 font-black";
  }
  if (isSunday) {
    return "text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700 bg-slate-100/80 dark:bg-slate-800/70 font-bold";
  }
  return "text-slate-400 dark:text-slate-400 border border-slate-200/80 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/50";
};

function computeEmployeeMonthlyStats(emp, month, year, daysInMonth) {
  const days = emp?.days || [];
  const dayDetails = emp?.dayDetails || [];
  let totalWorkDays = 0;
  let countHalf = 0;
  let countP = 0;
  let countL = 0;
  let countKL = 0;
  let countFieldWork = 0;
  let totalOtHours = 0;

  for (let d = 1; d <= daysInMonth; d++) {
    const raw = String(days[d - 1] || "").trim().toUpperCase();
    const detail = dayDetails[d - 1];
    const durStatus = String(detail?.duration_status || "").trim().toUpperCase();
    const isSun = isSundayDay(d, month, year);
    const isWorking = raw === "WORKING" || durStatus === "WORKING_IN_PROGRESS";
    const isForgotMorning = durStatus === "FORGOT_CHECKOUT_MORNING";
    const isForgotAfternoon = durStatus === "FORGOT_CHECKOUT_AFTERNOON";

    const detailOt = Number(detail?.ot_hours ?? detail?.hours ?? 0);
    if (detailOt > 0) {
      totalOtHours += detailOt;
    } else if (raw === "OT" || raw === "1/OT") {
      totalOtHours += 2;
    }

    if (
      detail &&
      (detail.is_field_work ||
        detail.work_location_type === "FIELD_WORK" ||
        detail.check_in_mode === "FIELD_WORK" ||
        detail.check_out_mode === "FIELD_WORK")
    ) {
      countFieldWork++;
    }

    if (isWorking) {
      // Đang trong ca làm việc hôm nay -> không tính công 1.0 trước khi tan ca
      continue;
    }

    if (isForgotMorning || raw === "0.5") countHalf++;
    if (raw === "P") countP++;
    if (raw === "L" && !(isSun && durStatus === "AUTO_HOLIDAY")) countL++;
    if (isForgotAfternoon || raw === "KP" || raw === "KL" || raw === "V" || raw === "0") countKL++;

    if (!raw && !isForgotMorning && !isForgotAfternoon) continue;
    if (raw === "L" && isSun && durStatus === "AUTO_HOLIDAY") continue;
    if (isForgotAfternoon) continue;

    const unclosed =
      Boolean(detail?.check_in_time && !detail?.check_out_time) &&
      !["ADMIN_ADJUSTED_FULL", "AUTO_ACCOUNTANT"].includes(durStatus) &&
      !["P", "L"].includes(raw);

    if (isForgotMorning) {
      totalWorkDays += 0.5;
    } else if (unclosed) {
      const explicitCredit = Number(detail?.work_credit ?? detail?.earned_units ?? 0);
      totalWorkDays += explicitCredit === 0.5 || raw === "0.5" ? 0.5 : 0;
    } else if (detail?.work_credit !== undefined && detail?.work_credit !== null) {
      totalWorkDays += Number(detail.work_credit) || 0;
    } else if (raw === "1" || raw === "1/OT" || raw === "P" || raw === "L") {
      totalWorkDays += 1;
    } else if (raw === "0.5") {
      totalWorkDays += 0.5;
    }
  }

  return {
    totalWorkDays,
    countHalf,
    countP,
    countL,
    countKL,
    countFieldWork,
    totalOtHours
  };
}

function renderNonZeroStatBadges(stats) {
  const badges = [];
  if (stats.countFieldWork > 0) {
    badges.push({
      key: "field_work",
      label: `Công trình: ${stats.countFieldWork} lượt`,
      cls: "bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200 border-amber-200/80 dark:border-amber-700/60"
    });
  }
  if (stats.countHalf > 0) {
    badges.push({
      key: "half",
      label: `Nửa công: ${stats.countHalf} lượt`,
      cls: "bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border-sky-200/80 dark:border-sky-800/60"
    });
  }
  if (stats.countP > 0) {
    badges.push({
      key: "paid_leave",
      label: `Nghỉ có lương: ${stats.countP} lượt`,
      cls: "bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border-sky-200/80 dark:border-sky-800/60"
    });
  }
  if (stats.countKL > 0) {
    badges.push({
      key: "unpaid_leave",
      label: `Nghỉ không lương: ${stats.countKL} lượt`,
      cls: "bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 border-rose-200/80 dark:border-rose-800/60"
    });
  }
  if (stats.totalOtHours > 0) {
    badges.push({
      key: "ot",
      label: `Tăng ca: ${formatViWorkday(stats.totalOtHours)} giờ`,
      cls: "bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border-indigo-200/80 dark:border-indigo-800/60"
    });
  }
  if (stats.countL > 0) {
    badges.push({
      key: "holiday",
      label: `Nghỉ lễ: ${stats.countL} ngày`,
      cls: "bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-200/80 dark:border-emerald-800/60"
    });
  }
  return badges;
}

export default function AttendanceMatrixTable({
  attendanceData,
  month = new Date().getMonth() + 1,
  year = new Date().getFullYear(),
  onMonthChange,
  onRefresh,
  userRole = "admin",
  activeRole,
  dynamicPerms = {},
  isLocked: propIsLocked,
  onShowToast,
  showToast,
  onRecordAuditLog,
  refreshSignal = 0
}) {
  const effectiveRole = activeRole || userRole || "admin";
  const notify = onShowToast || showToast;
  const [searchQuery, setSearchQuery] = useState("");
  const debouncedSearch = useDebouncedValue(searchQuery, 300);
  const [selectedDepartment, setSelectedDepartment] = useState("ALL");
  const [detailEmpCode, setDetailEmpCode] = useState(null);
  const [editingCell, setEditingCell] = useState(null); // { emp, dayNum, currentStatus }
  const [selectedStatus, setSelectedStatus] = useState("1");
  const [otHours, setOtHours] = useState(0);
  const [editError, setEditError] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const savingCellRef = useRef(false);
  const [internalData, setInternalData] = useState([]);
  const [optimisticOverrides, setOptimisticOverrides] = useState({});
  const [loadingCards, setLoadingCards] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [internalLocked, setInternalLocked] = useState(false);

  const fetchAttendanceFromApi = useCallback(
    async ({ silent = false } = {}) => {
      if (Array.isArray(attendanceData)) return;
      if (!silent) setLoadingCards(true);
      setLoadError("");
      try {
        const [res, lockRes] = await Promise.all([
          safeGet("/attendance", { month, year }, { cancelPrevious: true }),
          safeGet("/attendance/period-status", { month, year }, { cancelPrevious: false }).catch(
            () => null
          )
        ]);
        if (Array.isArray(res?.data)) {
          setInternalData(res.data);
        } else if (Array.isArray(res)) {
          setInternalData(res);
        } else {
          setInternalData([]);
        }
        if (lockRes?.data && lockRes.data.is_locked !== undefined) {
          setInternalLocked(Boolean(lockRes.data.is_locked));
        } else if (res?.isLocked !== undefined) {
          setInternalLocked(Boolean(res.isLocked));
        } else {
          setInternalLocked(false);
        }
      } catch (e) {
        console.warn("Lỗi tải bảng chấm công:", e);
        if (!silent) {
          setLoadError(e?.message || "Không thể tải bảng chấm công. Vui lòng thử lại.");
        }
      } finally {
        if (!silent) setLoadingCards(false);
      }
    },
    [attendanceData, month, year]
  );

  useEffect(() => {
    setOptimisticOverrides({});
    fetchAttendanceFromApi();
  }, [fetchAttendanceFromApi, refreshSignal]);

  const isLocked = propIsLocked !== undefined ? propIsLocked : internalLocked;

  // Tách quyền: Admin luôn được sửa; Kế toán chỉ được sửa khi được cấp quyền attendance_edit (và kỳ chưa chốt)
  const canEdit =
    !isLocked &&
    (effectiveRole === ROLES.ADMIN ||
      (effectiveRole === ROLES.ACCOUNTANT && dynamicPerms?.attendance_edit === true));

  // Số ngày trong tháng & Số ngày công chuẩn tự động (trừ Chủ nhật)
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const dayNumbers = Array.from({ length: daysInMonth }, (_, i) => i + 1);
  const firstDayUtc = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const leadingEmptyDays = firstDayUtc === 0 ? 6 : firstDayUtc - 1;
  const stdWorkdays = getMonthlyStandardWorkdays(month, year);

  const rawSourceList = Array.isArray(attendanceData) ? attendanceData : internalData;
  const sourceList = useMemo(
    () =>
      (rawSourceList || []).map((emp) => {
        const ov = optimisticOverrides[emp.ma_nv];
        if (!ov) return emp;
        return {
          ...emp,
          days: ov.days || emp.days,
          dayDetails: ov.dayDetails || emp.dayDetails
        };
      }),
    [rawSourceList, optimisticOverrides]
  );

  const { departmentNames, defaultDepartmentName } = useDepartments();

  const availableDepartments = useMemo(
    () =>
      Array.from(
        new Set([
          ...departmentNames,
          ...(sourceList || []).map((item) => item.department).filter(Boolean)
        ])
      ),
    [departmentNames, sourceList]
  );

  useEffect(() => {
    if (
      selectedDepartment !== "ALL" &&
      availableDepartments.length > 0 &&
      !availableDepartments.includes(selectedDepartment)
    ) {
      setSelectedDepartment("ALL");
    }
  }, [selectedDepartment, availableDepartments]);

  // Lọc nhân sự theo từ khóa tìm kiếm + khối/bộ phận
  const filteredData = useMemo(() => {
    const q = (debouncedSearch || "").toLowerCase();
    return (sourceList || []).filter((item) => {
      if (item.role === "admin") return false;
      const matchText =
        !q ||
        item.ho_ten?.toLowerCase().includes(q) ||
        item.ma_nv?.toLowerCase().includes(q) ||
        item.department?.toLowerCase().includes(q);
      const empDept = item.department || defaultDepartmentName;
      const matchDept = selectedDepartment === "ALL" || empDept === selectedDepartment;
      return matchText && matchDept;
    });
  }, [sourceList, debouncedSearch, defaultDepartmentName, selectedDepartment]);

  const handleOpenEmployeeAttendance = useCallback((emp) => {
    if (!emp?.ma_nv) return;
    setDetailEmpCode(emp.ma_nv);
  }, []);

  const handleCellClick = (emp, dayIndex) => {
    if (isLocked) {
      if (notify) {
        notify(
          `Kỳ công tháng ${month}/${year} đã chốt sổ tại Bảng lương. Chỉ Quản trị viên mới có quyền mở khóa.`,
          "warning"
        );
      }
      return;
    }
    if (!canEdit) {
      if (effectiveRole === ROLES.ACCOUNTANT && notify) {
        notify("Tách quyền: Kế toán chỉ có quyền xem công (chưa được cấp quyền sửa công).", "warning");
      }
      return;
    }

    const dayNum = dayIndex + 1;
    const isSun = isSundayDay(dayNum, month, year);
    const rawVal = String((emp.days && emp.days[dayIndex]) || "").trim().toUpperCase();
    const detail = emp.dayDetails && emp.dayDetails[dayIndex];
    const existingOt = Number(detail?.ot_hours ?? detail?.hours ?? 0);

    let initialStatus = "1";
    let initialOt = existingOt > 0 ? existingOt : 0;

    if (rawVal === "1/OT") {
      initialStatus = "1";
      initialOt = existingOt > 0 ? existingOt : 2;
    } else if (rawVal === "OT") {
      initialStatus = "";
      initialOt = existingOt > 0 ? existingOt : 2;
    } else if (rawVal === "1" || rawVal === "L" || rawVal === "WORKING") {
      initialStatus = "1";
    } else if (rawVal === "0.5" || detail?.duration_status === "FORGOT_CHECKOUT_MORNING") {
      initialStatus = "0.5";
    } else if (rawVal === "P") {
      initialStatus = "P";
    } else if (
      rawVal === "KL" ||
      rawVal === "KP" ||
      rawVal === "0" ||
      rawVal === "V" ||
      detail?.duration_status === "FORGOT_CHECKOUT_AFTERNOON"
    ) {
      initialStatus = "KL";
      initialOt = 0;
    } else if (!rawVal) {
      initialStatus = isSun ? "" : "1";
      initialOt = 0;
    }

    setEditingCell({
      emp,
      dayNum,
      currentStatus: rawVal
    });
    setSelectedStatus(initialStatus);
    setOtHours(initialOt);
    setEditError("");
  };

  const applyUpdatedDayToEmp = (empRow, targetDayIdx, resolvedStatus, nextOtHours) => {
    const nextDays = Array.isArray(empRow.days) ? [...empRow.days] : [];
    const nextDetails = Array.isArray(empRow.dayDetails) ? [...empRow.dayDetails] : [];
    nextDays[targetDayIdx] = resolvedStatus;
    if (!resolvedStatus) {
      nextDetails[targetDayIdx] = null;
    } else {
      const upperSt = String(resolvedStatus).trim().toUpperCase();
      const isFullAdj = ["1", "1/OT", "P", "L"].includes(upperSt);
      const prevDetail = nextDetails[targetDayIdx] || {};
      const cleanNote =
        upperSt === "P"
          ? "Nghỉ có lương (P)"
          : upperSt === "L"
            ? "Nghỉ lễ hưởng lương (L)"
            : upperSt === "KL"
              ? "Nghỉ không lương (KL)"
              : upperSt === "OT"
                ? `Tăng ca ${formatViWorkday(nextOtHours)}h (Công ngày = 0)`
                : isFullAdj
                  ? nextOtHours > 0
                    ? `Đúng giờ • Đủ 1 công + Tăng ca ${formatViWorkday(nextOtHours)}h`
                    : "Đúng giờ • Đủ 1 công"
                  : prevDetail.attendance_note;
      nextDetails[targetDayIdx] = {
        ...prevDetail,
        status: resolvedStatus,
        ot_hours: nextOtHours,
        hours: nextOtHours,
        work_credit: isFullAdj ? 1 : upperSt === "0.5" ? 0.5 : 0,
        ...(isFullAdj
          ? {
              late_minutes: 0,
              early_leave_minutes: 0,
              duration_status: "ADMIN_ADJUSTED_FULL",
              attendance_note: cleanNote
            }
          : { attendance_note: cleanNote })
      };
    }
    return { ...empRow, days: nextDays, dayDetails: nextDetails };
  };

  const handleSaveCellAttendance = async () => {
    if (!editingCell || savingCellRef.current) return;

    const cleanOtHours = Math.max(0, Math.min(24, Number(otHours) || 0));
    let resolvedStatus = String(selectedStatus || "").trim();

    if (resolvedStatus === "1" && cleanOtHours > 0) {
      resolvedStatus = "1/OT";
    } else if (!resolvedStatus && cleanOtHours > 0) {
      resolvedStatus = "OT";
    }

    const isDeleteAction = !resolvedStatus && cleanOtHours === 0;
    const finalOtHours =
      resolvedStatus === "KL" || isDeleteAction ? 0 : cleanOtHours;

    savingCellRef.current = true;
    setIsSubmitting(true);
    setEditError("");
    try {
      const idempotencyKey = generateIdempotencyKey("att_edit");
      const targetMaNv = editingCell.emp.ma_nv;
      const targetDayNum = editingCell.dayNum;
      const targetDayIdx = targetDayNum - 1;
      const dateStr = `${year}-${String(month).padStart(2, "0")}-${String(targetDayNum).padStart(
        2,
        "0"
      )}`;
      await safePost(
        "/attendance/update",
        {
          ma_nv: targetMaNv,
          dateStr,
          day: targetDayNum,
          month,
          year,
          status: resolvedStatus,
          hours: finalOtHours,
          ot_hours: finalOtHours,
          isDelete: isDeleteAction
        },
        { idempotencyKey }
      );

      // Cập nhật tức thì cả lưới lịch bên trong lẫn số công & huy hiệu trên thẻ ngoài
      const targetEmpCurrent =
        sourceList.find((e) => e.ma_nv === targetMaNv) || editingCell.emp;
      const updatedEmp = applyUpdatedDayToEmp(
        targetEmpCurrent,
        targetDayIdx,
        resolvedStatus,
        finalOtHours
      );

      setOptimisticOverrides((prev) => ({
        ...prev,
        [targetMaNv]: {
          days: updatedEmp.days,
          dayDetails: updatedEmp.dayDetails
        }
      }));

      setInternalData((prev) => {
        if (!Array.isArray(prev) || prev.length === 0) return prev;
        return prev.map((empRow) =>
          empRow.ma_nv === targetMaNv
            ? applyUpdatedDayToEmp(empRow, targetDayIdx, resolvedStatus, finalOtHours)
            : empRow
        );
      });

      if (onRecordAuditLog) {
        onRecordAuditLog(
          "Điều chỉnh ngày công",
          `Sửa công ngày ${targetDayNum}/${month}/${year} của ${editingCell.emp.ho_ten} thành [${
            resolvedStatus || "Xóa công"
          }${finalOtHours > 0 ? ` • OT ${finalOtHours}h` : ""}]`,
          "Quản trị viên cập nhật bảng công"
        );
      }

      if (notify) {
        notify(
          `Đã cập nhật công ngày ${targetDayNum}/${month} cho ${editingCell.emp.ho_ten}!`,
          "success"
        );
      }
      setEditingCell(null);
      await fetchAttendanceFromApi({ silent: true });
      if (onRefresh) onRefresh();
    } catch (err) {
      setEditError(err.message || "Không thể cập nhật ngày công.");
    } finally {
      savingCellRef.current = false;
      setIsSubmitting(false);
    }
  };

  const activeDetailEmp = detailEmpCode
    ? filteredData.find((e) => e.ma_nv === detailEmpCode) ||
      (sourceList || []).find((e) => e.ma_nv === detailEmpCode) ||
      null
    : null;

  return (
    <div className="space-y-4 mb-6">
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-[0_4px_20px_-2px_rgba(15,23,42,0.06)]">
        {/* Header Điều Khiển Tinh Gọn: MonthYearPicker + Bộ phận + Công chuẩn + Tìm kiếm */}
        <div className="p-3 sm:p-4 border-b border-slate-100 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/90 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <MonthYearPicker
                month={month}
                year={year}
                onChange={onMonthChange}
                testIdPrefix="matrix-month-picker"
              />

              <select
                value={selectedDepartment}
                data-testid="matrix-department-filter"
                aria-label="Lọc theo bộ phận"
                onChange={(e) => setSelectedDepartment(e.target.value)}
                className="min-h-[44px] max-w-[210px] px-3 py-1.5 text-base sm:text-sm font-semibold bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 rounded-xl outline-none focus:border-[#E11D48] shadow-sm text-slate-800 dark:text-slate-100"
              >
                <option value="ALL">🏢 Tất cả bộ phận</option>
                {availableDepartments.map((dept) => (
                  <option key={dept} value={dept}>
                    {dept}
                  </option>
                ))}
              </select>

              <span
                data-testid="matrix-standard-workdays-badge"
                className="min-h-[40px] inline-flex items-center px-3 py-1.5 rounded-xl bg-[#FFE4E6] dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800/70 text-xs font-extrabold text-[#B80035] dark:text-rose-200 whitespace-nowrap"
              >
                Công chuẩn: {stdWorkdays} ngày
              </span>

              {isLocked && (
                <span
                  data-testid="matrix-locked-indicator"
                  className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-50 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-700 text-xs font-bold text-amber-800 dark:text-amber-200 whitespace-nowrap"
                  title="Kỳ công này đã được chốt tại mục Bảng lương"
                >
                  <Lock size={13} className="shrink-0" />
                  <span>Đã chốt kỳ tại Bảng lương</span>
                </span>
              )}
            </div>

            <div className="flex items-center gap-2 w-full sm:w-auto">
              <div className="relative flex-1 sm:w-52">
                <Search
                  size={15}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
                />
                <input
                  type="text"
                  data-testid="matrix-search-input"
                  placeholder="Tìm tên nhân viên..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="w-full min-h-[44px] pl-9 pr-3 py-1.5 text-base sm:text-sm font-semibold bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder-slate-400 border border-slate-300 dark:border-slate-600 rounded-xl outline-none focus:border-[#E11D48] shadow-sm"
                />
              </div>

              <AppButton
                variant="secondary"
                icon={RefreshCw}
                loading={loadingCards}
                onClick={() => {
                  fetchAttendanceFromApi();
                  if (onRefresh) onRefresh();
                }}
                aria-label="Làm mới dữ liệu"
                title="Làm mới dữ liệu"
                className="min-w-[44px] h-[44px] px-3"
              />
            </div>
          </div>
        </div>

        {loadError && (
          <div className="mx-4 mt-3 p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/60 border-2 border-rose-300 dark:border-rose-700 text-rose-800 dark:text-rose-200 text-xs sm:text-sm font-bold flex items-center justify-between gap-2">
            <span>{loadError}</span>
            <AppButton
              variant="danger"
              onClick={() => fetchAttendanceFromApi()}
              className="text-xs px-3.5 py-2 shrink-0"
            >
              Thử lại
            </AppButton>
          </div>
        )}

        {/* DANH SÁCH THẺ NHÂN SỰ GỌN THOÁNG (Chỉ hiện các lượt phát sinh > 0) */}
        <div
          data-testid="attendance-card-list"
          className="p-3 sm:p-4 bg-slate-50/70 dark:bg-slate-950/40"
        >
          {loadingCards && filteredData.length === 0 ? (
            <SkeletonList rows={4} label="Đang tải dữ liệu bảng chấm công..." />
          ) : filteredData.length === 0 ? (
            <EmptyState icon={Calendar} title="Không tìm thấy nhân viên nào khớp bộ lọc." />
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
              {filteredData.map((emp, empIdx) => {
                const stats = computeEmployeeMonthlyStats(emp, month, year, daysInMonth);
                const deptLabel = emp.department || defaultDepartmentName;
                const nonZeroBadges = renderNonZeroStatBadges(stats);

                return (
                  <button
                    key={emp.ma_nv || empIdx}
                    type="button"
                    data-testid={`attendance-emp-card-${emp.ma_nv}`}
                    onClick={() => handleOpenEmployeeAttendance(emp)}
                    className="perf-list-item w-full text-left bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/90 dark:border-slate-800 p-4 shadow-xs hover:border-rose-400 dark:hover:border-rose-500 active:scale-[0.99] transition flex flex-col justify-between gap-3 cursor-pointer"
                  >
                    {/* 3 Thông tin bắt buộc: Avatar + Họ và tên + Khối làm việc & Công thực tế / Công chuẩn */}
                    <div className="flex items-center justify-between gap-2.5 w-full">
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <UserAvatar
                          name={emp.ho_ten || emp.ma_nv}
                          avatarUrl={emp.avatar_url}
                          size="md"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="font-extrabold text-[#111C2D] dark:text-white text-sm sm:text-base whitespace-normal break-words leading-snug">
                            {emp.ho_ten}
                          </div>
                          <div className="text-xs text-slate-600 dark:text-slate-300 font-semibold whitespace-normal break-words mt-0.5">
                            {deptLabel}
                          </div>
                        </div>
                      </div>

                      <span
                        data-testid={`attendance-card-summary-${emp.ma_nv}`}
                        className="inline-flex items-center px-3 py-1.5 rounded-full bg-[#FFE4E6] dark:bg-rose-950/70 border border-rose-200/80 dark:border-rose-800/70 text-xs font-extrabold text-[#B80035] dark:text-rose-200 shrink-0 font-mono whitespace-nowrap"
                      >
                        {formatViWorkday(stats.totalWorkDays)} / {stdWorkdays} công
                      </span>
                    </div>

                    {/* Các chỉ số phát sinh (CHỈ hiển thị khi > 0) + Gợi ý thao tác "Xem & chỉnh công ›" */}
                    <div className="pt-2.5 border-t border-slate-100 dark:border-slate-800/90 flex items-center justify-between gap-2 w-full">
                      <div className="flex flex-wrap items-center gap-1.5 text-xs font-bold min-w-0">
                        {nonZeroBadges.map((b) => (
                          <span
                            key={b.key}
                            className={`px-2 py-0.5 rounded-lg border ${b.cls}`}
                          >
                            {b.label}
                          </span>
                        ))}
                      </div>

                      <span className="inline-flex items-center gap-0.5 text-xs font-extrabold text-[#E11D48] dark:text-rose-400 shrink-0 ml-auto">
                        <span>Xem &amp; chỉnh công</span>
                        <ChevronRight size={15} className="shrink-0" />
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Cửa sổ Chi tiết Bảng công tháng M/YYYY của Nhân viên */}
        {activeDetailEmp &&
          (() => {
            const days = activeDetailEmp.days || [];
            const activeStats = computeEmployeeMonthlyStats(
              activeDetailEmp,
              month,
              year,
              daysInMonth
            );
            const deptLabel = activeDetailEmp.department || defaultDepartmentName;
            const activeNonZeroBadges = renderNonZeroStatBadges(activeStats);

            return (
              <AppModal
                open={true}
                variant="dialog"
                onClose={() => setDetailEmpCode(null)}
                icon={
                  <UserAvatar
                    name={activeDetailEmp.ho_ten || activeDetailEmp.ma_nv}
                    avatarUrl={activeDetailEmp.avatar_url}
                    size="sm"
                  />
                }
                title={`Bảng công chi tiết tháng ${month}/${year} của ${activeDetailEmp.ho_ten}`}
                subtitle={`${deptLabel} • ${formatViWorkday(activeStats.totalWorkDays)} / ${stdWorkdays} ngày công chuẩn`}
                maxWidthClass="max-w-xl"
              >
                <div
                  data-testid="attendance-emp-calendar-modal"
                  className="p-3.5 sm:p-4 space-y-3.5 bg-slate-50 dark:bg-slate-900"
                >
                  {/* Đầu trang tóm tắt */}
                  <div className="p-3 rounded-2xl bg-white dark:bg-slate-800/90 border border-slate-200/80 dark:border-slate-700 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <UserAvatar
                          name={activeDetailEmp.ho_ten || activeDetailEmp.ma_nv}
                          avatarUrl={activeDetailEmp.avatar_url}
                          size="sm"
                        />
                        <div className="min-w-0">
                          <div className="text-sm font-extrabold text-[#111C2D] dark:text-white whitespace-normal break-words">
                            {activeDetailEmp.ho_ten}
                          </div>
                          <div className="text-xs font-semibold text-slate-500 dark:text-slate-400 whitespace-normal break-words">
                            {deptLabel} • Tháng {String(month).padStart(2, "0")}/{year}
                          </div>
                        </div>
                      </div>

                      <span className="px-2.5 py-1 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800/70 text-xs font-extrabold text-emerald-800 dark:text-emerald-200 font-mono">
                        {formatViWorkday(activeStats.totalWorkDays)} / {stdWorkdays} ngày công chuẩn
                      </span>
                    </div>

                    {activeNonZeroBadges.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-100 dark:border-slate-700/70 text-xs font-bold">
                        {activeNonZeroBadges.map((b) => (
                          <span
                            key={b.key}
                            className={`px-2 py-0.5 rounded-lg border ${b.cls}`}
                          >
                            {b.label}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Thông báo trạng thái khóa kỳ công hoặc hướng dẫn chạm */}
                  {isLocked ? (
                    <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200 text-xs font-bold flex items-center gap-2">
                      <Lock size={15} className="shrink-0 text-amber-600 dark:text-amber-400" />
                      <span>
                        Kỳ công Tháng {month}/{year} đã chốt sổ tại mục Bảng lương. Vui lòng mở khóa kỳ lương nếu cần chỉnh sửa.
                      </span>
                    </div>
                  ) : (
                    <p className="text-xs text-slate-600 dark:text-slate-300 font-semibold text-center">
                      {canEdit
                        ? "Chạm vào bất kỳ ngày nào bên dưới để chỉnh sửa công 1 chạm"
                        : "Chế độ chỉ xem chi tiết công theo ngày"}
                    </p>
                  )}

                  {/* Hàng thứ T2 -> CN */}
                  <div className="grid grid-cols-7 gap-1 sm:gap-1.5 text-center text-xs font-extrabold text-slate-500 dark:text-slate-400">
                    {WEEKDAYS.map((wd) => (
                      <div key={wd} className={wd === "CN" ? "text-rose-600 dark:text-rose-400" : ""}>
                        {wd}
                      </div>
                    ))}
                  </div>

                  {/* Lưới lịch tháng 1..31 (Chỉ hiển thị số ngày thuần 1..31) */}
                  <div className="grid grid-cols-7 gap-1 sm:gap-1.5">
                    {Array.from({ length: leadingEmptyDays }, (_, idx) => (
                      <div key={`empty-${idx}`} className="min-h-[62px]" />
                    ))}

                    {dayNumbers.map((d, dIdx) => {
                      const val = String(days[dIdx] || "").trim().toUpperCase();
                      const detail = activeDetailEmp.dayDetails?.[dIdx];
                      const durStatus = String(detail?.duration_status || "").trim().toUpperCase();
                      const dayOt = Number(detail?.ot_hours ?? detail?.hours ?? 0);
                      const isForgotOut =
                        durStatus === "FORGOT_CHECKOUT_MORNING" ||
                        durStatus === "FORGOT_CHECKOUT_AFTERNOON" ||
                        Boolean(
                          detail?.check_in_time &&
                            !detail?.check_out_time &&
                            !["ADMIN_ADJUSTED_FULL", "AUTO_ACCOUNTANT", "WORKING_IN_PROGRESS"].includes(durStatus) &&
                            !["P", "L", "WORKING"].includes(val)
                        );
                      const hasLateEarly = Boolean(
                        detail &&
                          ((Number(detail.late_minutes) || 0) > 0 ||
                            (Number(detail.early_minutes ?? detail.early_leave_minutes) || 0) > 0 ||
                            isForgotOut ||
                            /vào muộn|ra sớm|quên check-out|quên chấm|quá ngắn/i.test(
                              detail.attendance_note || ""
                            ))
                      );
                      const isSunday = isSundayDay(d, month, year);
                      const badgeClass = getBadgeStyle(val, isSunday, detail);
                      const displayCode =
                        val === "WORKING" || durStatus === "WORKING_IN_PROGRESS"
                          ? "ĐL"
                          : durStatus === "FORGOT_CHECKOUT_MORNING" || val === "0.5"
                            ? "0,5"
                            : durStatus === "FORGOT_CHECKOUT_AFTERNOON" ||
                                (val === "0" &&
                                  (durStatus === "INVALID_SHORT_DURATION" || Boolean(detail?.check_in_time)))
                              ? "0"
                              : val === "KP"
                                ? "KL"
                                : val === "1/OT"
                                  ? dayOt > 0
                                    ? `1+${formatViWorkday(dayOt)}h`
                                    : "1+OT"
                                  : val === "OT"
                                    ? dayOt > 0
                                      ? `OT ${formatViWorkday(dayOt)}h`
                                      : "OT"
                                    : val || (isSunday ? "CN" : "·");

                      const checkInShort = detail?.check_in_time
                        ? String(detail.check_in_time).slice(0, 5)
                        : "";
                      const checkOutShort = detail?.check_out_time
                        ? String(detail.check_out_time).slice(0, 5)
                        : "";
                      const isFieldWorkDay = Boolean(
                        detail &&
                          (detail.is_field_work ||
                            detail.work_location_type === "FIELD_WORK" ||
                            detail.check_in_mode === "FIELD_WORK" ||
                            detail.check_out_mode === "FIELD_WORK")
                      );

                      const timeRangeTitle =
                        checkInShort || checkOutShort
                          ? `${checkInShort || "--:--"}${checkOutShort ? `-${checkOutShort}` : ""}`
                          : "";
                      const dayTitleParts = [`Ngày ${d}/${month}: ${displayCode}`];
                      if (timeRangeTitle) dayTitleParts.push(timeRangeTitle);
                      if (isFieldWorkDay) {
                        dayTitleParts.push(
                          `[Công trình] ${detail?.field_note || detail?.attendance_note || "Chấm công đi công trình"}`
                        );
                      } else if (detail?.attendance_note) {
                        dayTitleParts.push(detail.attendance_note);
                      }
                      const dayTitle = dayTitleParts.join(" • ");

                      return (
                        <button
                          key={d}
                          type="button"
                          data-testid={`att-cal-day-${d}`}
                          onClick={() => handleCellClick(activeDetailEmp, dIdx)}
                          title={dayTitle}
                          className={`relative min-h-[68px] rounded-xl border p-0.5 sm:p-1 flex flex-col items-center justify-between gap-0.5 transition active:scale-95 cursor-pointer ${
                            isSunday
                              ? "bg-slate-100/80 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700"
                              : "bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700 hover:border-rose-400"
                          }`}
                        >
                          <div className="w-full flex flex-wrap items-center justify-center sm:justify-between gap-0.5 min-h-[16px]">
                            {(isFieldWorkDay || detail?.duration_status === "AUTO_ACCOUNTANT") && (
                              <span className="flex items-center shrink-0">
                                {isFieldWorkDay && (
                                  <span
                                    data-testid={`att-cal-field-badge-${d}`}
                                    className="px-1 py-0.5 rounded bg-amber-500 text-white text-xs font-black leading-none"
                                  >
                                    CT
                                  </span>
                                )}
                                {!isFieldWorkDay && detail?.duration_status === "AUTO_ACCOUNTANT" && (
                                  <span
                                    data-testid={`att-cal-auto-acc-badge-${d}`}
                                    className="px-1 py-0.5 rounded bg-blue-600 text-white text-xs font-black leading-none"
                                  >
                                    TĐ
                                  </span>
                                )}
                              </span>
                            )}
                            <span className="text-xs font-extrabold text-slate-700 dark:text-slate-200 leading-none">
                              {d}
                            </span>
                            {(hasLateEarly || (effectiveRole === ROLES.ADMIN && detail?.has_device_warning)) && (
                              <span className="flex items-center gap-0.5 shrink-0">
                                {hasLateEarly && (
                                  <span
                                    aria-hidden="true"
                                    className="w-2 h-2 rounded-full bg-amber-500"
                                  />
                                )}
                                {effectiveRole === ROLES.ADMIN && detail?.has_device_warning && (
                                  <span
                                    data-testid={`att-cal-device-warn-${d}`}
                                    aria-label={detail.device_warning_note || "Cảnh báo thiết bị"}
                                    title={detail.device_warning_note || "Cảnh báo thiết bị"}
                                    className={`w-2 h-2 rounded-full ${
                                      String(detail.check_in_device_warning || "").includes("SHARED") ||
                                      String(detail.check_out_device_warning || "").includes("SHARED")
                                        ? "bg-rose-500"
                                        : "bg-orange-500"
                                    }`}
                                  />
                                )}
                              </span>
                            )}
                          </div>
                          <div
                            className={`w-full py-0.5 rounded-lg text-xs font-black text-center whitespace-normal break-words leading-tight px-0.5 ${badgeClass}`}
                          >
                            {displayCode}
                          </div>
                          {(checkInShort || checkOutShort) && (
                            <div className="w-full text-xs font-mono font-semibold text-slate-500 dark:text-slate-400 leading-tight text-center flex flex-col items-center">
                              <span className="whitespace-nowrap">{checkInShort || "--:--"}</span>
                              {checkOutShort && (
                                <span className="whitespace-nowrap">{checkOutShort}</span>
                              )}
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </AppModal>
            );
          })()}

        {/* Modal Chỉnh Sửa Công 1 Chạm (5 Nút Trạng Thái Cốt Lõi + Khu Vực Giờ Tăng Ca Độc Lập) */}
        {editingCell && (
          <AppModal
            open={true}
            variant="dialog"
            nested={true}
            onClose={() => setEditingCell(null)}
            title={`Sửa công ngày ${editingCell.dayNum}/${month}`}
            subtitle={`${editingCell.emp.ho_ten} • ${editingCell.emp.department || defaultDepartmentName}`}
            maxWidthClass="max-w-md"
            disableClose={isSubmitting}
            footer={
              <div className="flex gap-3">
                <AppButton
                  variant="secondary"
                  fullWidth
                  disabled={isSubmitting}
                  onClick={() => setEditingCell(null)}
                >
                  Đóng / Quay lại
                </AppButton>
                <AppButton
                  variant="primary"
                  fullWidth
                  loading={isSubmitting}
                  data-testid="att-save-cell-btn"
                  icon={CheckCircle2}
                  onClick={handleSaveCellAttendance}
                >
                  Lưu thay đổi
                </AppButton>
              </div>
            }
          >
            <div className="p-4 sm:p-5 space-y-4 text-sm text-slate-800 dark:text-slate-100">
              {(() => {
                const cellDetail = editingCell.emp?.dayDetails?.[editingCell.dayNum - 1];
                const durStatus = String(cellDetail?.duration_status || "").trim().toUpperCase();
                const cellFin = cellDetail
                  ? resolveDailyFinancials(cellDetail, 0, cellDetail.work_credit ?? 0)
                  : null;
                const hasFinancialOrShiftInfo = Boolean(
                  cellDetail &&
                    (cellDetail.shift_label ||
                      cellDetail.work_credit !== undefined ||
                      cellDetail.earned_units !== undefined ||
                      cellDetail.net_day_income !== undefined ||
                      cellDetail.daily_earned_amount !== undefined ||
                      (cellFin && (cellFin.lateMinutes > 0 || cellFin.earlyMinutes > 0 || cellFin.linkedRequests.length > 0)))
                );
                const hasDeviceInfo =
                  effectiveRole === ROLES.ADMIN &&
                  Boolean(
                    cellDetail?.check_in_device_name ||
                      cellDetail?.check_out_device_name ||
                      cellDetail?.device_warning_note ||
                      cellDetail?.has_device_warning
                  );
                if (
                  !cellDetail?.attendance_note &&
                  !cellDetail?.check_in_time &&
                  !cellDetail?.field_note &&
                  !hasFinancialOrShiftInfo &&
                  !hasDeviceInfo
                ) {
                  return null;
                }
                const isForgotOut =
                  durStatus === "FORGOT_CHECKOUT_MORNING" ||
                  durStatus === "FORGOT_CHECKOUT_AFTERNOON" ||
                  Boolean(
                    cellDetail?.check_in_time &&
                      !cellDetail?.check_out_time &&
                      !["ADMIN_ADJUSTED_FULL", "AUTO_ACCOUNTANT", "WORKING_IN_PROGRESS"].includes(durStatus) &&
                      !["P", "L", "WORKING"].includes(String(cellDetail?.status || "").toUpperCase())
                  );
                const isWarn =
                  isForgotOut ||
                  (cellFin && cellFin.netDayIncome < 0) ||
                  /vào muộn|ra sớm|quên check-out|quên chấm|quá ngắn/i.test(
                    cellDetail?.attendance_note || ""
                  );
                const isFieldWorkCell = Boolean(
                  cellDetail &&
                    (cellDetail.is_field_work ||
                      cellDetail.work_location_type === "FIELD_WORK" ||
                      cellDetail.check_in_mode === "FIELD_WORK" ||
                      cellDetail.check_out_mode === "FIELD_WORK")
                );
                const inModeLabel =
                  cellDetail?.check_in_mode === "FIELD_WORK"
                    ? "Công trình"
                    : cellDetail?.check_in_time
                      ? "Văn phòng"
                      : "";
                const outModeLabel =
                  cellDetail?.check_out_mode === "FIELD_WORK"
                    ? "Công trình"
                    : cellDetail?.check_out_time
                      ? "Văn phòng"
                      : "";
                const hasNetIncomeField =
                  cellDetail?.net_day_income !== undefined ||
                  cellDetail?.daily_earned_amount !== undefined;

                return (
                  <div
                    data-testid="att-detail-info-box"
                    className={`p-3 rounded-xl border text-xs space-y-2 whitespace-normal break-words ${
                      isWarn
                        ? "bg-amber-50 text-amber-900 border-amber-200 dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-800/70"
                        : "bg-emerald-50 text-emerald-900 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-200 dark:border-emerald-800/60"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="font-bold">
                        Vào{" "}
                        {cellDetail.check_in_time
                          ? String(cellDetail.check_in_time).slice(0, 5)
                          : "--:--"}
                        {inModeLabel ? ` (${inModeLabel})` : ""} • Ra{" "}
                        {cellDetail.check_out_time
                          ? String(cellDetail.check_out_time).slice(0, 5)
                          : "--:--"}
                        {outModeLabel ? ` (${outModeLabel})` : ""}
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        {isFieldWorkCell && (
                          <span
                            data-testid="att-detail-fieldwork-badge"
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500 text-white text-xs font-extrabold"
                          >
                            👷 Công trình
                          </span>
                        )}
                        {cellDetail?.duration_status === "AUTO_ACCOUNTANT" && (
                          <span
                            data-testid="att-detail-auto-accountant-badge"
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-blue-600 text-white text-xs font-extrabold"
                          >
                            ✓ Tự động tính công Kế toán
                          </span>
                        )}
                        {isForgotOut && (
                          <span
                            data-testid="att-detail-forgot-checkout-badge"
                            className="inline-flex items-center px-2 py-0.5 rounded-full bg-rose-600 text-white text-xs font-extrabold"
                          >
                            Quên chấm công ra
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Shift label, work_credit & daily net */}
                    {cellFin && (
                      <div className="p-2.5 rounded-lg bg-white/85 dark:bg-slate-900/80 border border-black/10 dark:border-white/10 space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-bold text-slate-800 dark:text-slate-100">
                            {cellDetail.shift_label ||
                              (durStatus === "WORKING_IN_PROGRESS"
                                ? "Đang làm việc"
                                : durStatus === "FORGOT_CHECKOUT_MORNING"
                                  ? "Quên chấm công ra"
                                  : durStatus === "FORGOT_CHECKOUT_AFTERNOON"
                                    ? "Quên chấm công ra ca chiều"
                                    : "Trạng thái ca")}
                          </span>
                          <span className="font-mono font-extrabold text-sky-700 dark:text-sky-300">
                            {formatViWorkday(cellFin.earnedUnits)} công
                          </span>
                        </div>

                        {(cellFin.lateMinutes > 0 || cellFin.latePenaltyAmount > 0) && (
                          <div className="flex flex-wrap items-center justify-between gap-2 text-rose-600 dark:text-rose-400 font-semibold">
                            <span>Đi trễ {formatViNumber(cellFin.lateMinutes, 0)} phút</span>
                            <span className="font-mono">
                              {cellFin.latePenaltyAmount > 0
                                ? `-${formatViCurrency(cellFin.latePenaltyAmount)}`
                                : "0 đ (miễn phạt)"}
                            </span>
                          </div>
                        )}

                        {(cellFin.earlyMinutes > 0 || cellFin.earlyPenaltyAmount > 0) && (
                          <div className="flex flex-wrap items-center justify-between gap-2 text-rose-600 dark:text-rose-400 font-semibold">
                            <span>Về sớm {formatViNumber(cellFin.earlyMinutes, 0)} phút</span>
                            <span className="font-mono">
                              {cellFin.earlyPenaltyAmount > 0
                                ? `-${formatViCurrency(cellFin.earlyPenaltyAmount)}`
                                : "0 đ"}
                            </span>
                          </div>
                        )}

                        {hasNetIncomeField && (
                          <div className="pt-1 border-t border-slate-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-2">
                            <span className="font-bold text-slate-700 dark:text-slate-200">Thực nhận ngày</span>
                            <span
                              data-testid="att-detail-net-day-income"
                              className={`font-mono font-extrabold ${
                                cellFin.netDayIncome < 0
                                  ? "text-rose-600 dark:text-rose-400"
                                  : cellFin.netDayIncome > 0
                                    ? "text-emerald-700 dark:text-emerald-300"
                                    : "text-slate-600 dark:text-slate-300"
                              }`}
                            >
                              {formatSignedCurrency(cellFin.netDayIncome)}
                            </span>
                          </div>
                        )}

                        {cellFin.linkedRequests.length > 0 && (
                          <div className="pt-1 border-t border-slate-200 dark:border-slate-700 space-y-1">
                            <span className="font-bold text-slate-700 dark:text-slate-200 block">
                              Đơn liên quan:
                            </span>
                            <div className="flex flex-wrap gap-1">
                              {cellFin.linkedRequests.map((req, idx) => {
                                const rInfo = getRequestStatusInfo(req.status);
                                return (
                                  <span
                                    key={req.id || idx}
                                    className={`inline-flex items-center px-2 py-0.5 rounded-md border text-xs font-semibold ${rInfo.bgClass}`}
                                  >
                                    {getRequestTypeLabel(req.request_type)}
                                    {req.shift_scope ? ` (${req.shift_scope})` : ""} • {rInfo.label}
                                  </span>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    {cellDetail.field_note && (
                      <div
                        data-testid="att-detail-fieldwork-note"
                        className="font-bold text-amber-900 dark:text-amber-200 bg-white/80 dark:bg-slate-900/70 px-2.5 py-1 rounded-lg border border-amber-200 dark:border-amber-700/60"
                      >
                        📍 Ghi chú công trình: {cellDetail.field_note}
                      </div>
                    )}
                    {cellDetail.attendance_note && (
                      <div className="font-semibold whitespace-normal break-words">
                        Chi tiết ca: {cellDetail.attendance_note}
                      </div>
                    )}
                    {hasDeviceInfo && (
                      <div className="pt-2 mt-1 border-t border-black/10 dark:border-white/10 space-y-1.5">
                        {cellDetail.check_in_device_name && (
                          <div
                            data-testid="att-detail-checkin-device"
                            className="whitespace-normal break-words"
                          >
                            📱 Thiết bị Vào ca:{" "}
                            <span className="font-bold">{cellDetail.check_in_device_name}</span>
                          </div>
                        )}
                        {cellDetail.check_out_device_name && (
                          <div
                            data-testid="att-detail-checkout-device"
                            className="whitespace-normal break-words"
                          >
                            📱 Thiết bị Tan ca:{" "}
                            <span className="font-bold">{cellDetail.check_out_device_name}</span>
                          </div>
                        )}
                        {(cellDetail.device_warning_note || cellDetail.has_device_warning) && (
                          <div
                            data-testid="att-detail-device-warning"
                            className="font-bold text-rose-700 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/60 px-2.5 py-1.5 rounded-lg border border-rose-200 dark:border-rose-700/60 whitespace-normal break-words"
                          >
                            ⚠️ Cảnh báo thiết bị:{" "}
                            {cellDetail.device_warning_note || "Phát hiện dùng chung thiết bị"}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* 5 Nút Trạng Thái Cốt Lõi */}
              <div>
                <label className="block text-slate-800 dark:text-slate-100 font-black mb-2">
                  Trạng thái ngày công
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    {
                      code: "1",
                      label: "Đủ 1 công",
                      activeClass: "bg-emerald-600 text-white border-emerald-700"
                    },
                    {
                      code: "0.5",
                      label: "Nửa công (0,5)",
                      activeClass: "bg-sky-600 text-white border-sky-700"
                    },
                    {
                      code: "P",
                      label: "Nghỉ có lương",
                      activeClass: "bg-sky-600 text-white border-sky-700"
                    },
                    {
                      code: "KL",
                      label: "Nghỉ không lương",
                      activeClass: "bg-rose-600 text-white border-rose-700"
                    },
                    {
                      code: "",
                      label: "Xóa công",
                      spanFull: true,
                      activeClass: "bg-slate-700 text-white border-slate-800"
                    }
                  ].map((opt) => {
                    const isClearBtn = opt.code === "";
                    const isSelected = isClearBtn
                      ? selectedStatus === "" && Number(otHours || 0) === 0
                      : selectedStatus === opt.code;

                    return (
                      <button
                        key={opt.code || "clear"}
                        type="button"
                        data-testid={`att-opt-${opt.code || "clear"}`}
                        onClick={() => {
                          setSelectedStatus(opt.code);
                          if (isClearBtn || opt.code === "KL") {
                            setOtHours(0);
                          }
                        }}
                        className={`min-h-[44px] px-3 py-2 rounded-xl border text-xs font-extrabold text-left transition cursor-pointer ${
                          opt.spanFull ? "col-span-2 text-center" : ""
                        } ${
                          isSelected
                            ? `${opt.activeClass} shadow-sm`
                            : "bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-100 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Khu vực nhập Giờ tăng ca (OT) độc lập */}
              <div className="p-3.5 rounded-2xl bg-[#F0F3FF]/80 dark:bg-slate-800/80 border border-slate-200/80 dark:border-slate-700 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="att-ot-hours-input"
                    className="text-xs sm:text-sm font-black text-[#111C2D] dark:text-white flex items-center gap-1.5"
                  >
                    <Clock size={15} className="text-indigo-600 dark:text-indigo-400 shrink-0" />
                    <span>Giờ tăng ca (OT)</span>
                  </label>
                  <div className="flex items-center gap-1.5">
                    <input
                      id="att-ot-hours-input"
                      data-testid="att-ot-hours-input"
                      type="number"
                      min="0"
                      max="24"
                      step="0.5"
                      value={otHours}
                      onChange={(e) => {
                        const val = Math.max(0, Math.min(24, Number(e.target.value) || 0));
                        setOtHours(val);
                        if (val > 0 && selectedStatus === "KL") {
                          setSelectedStatus("");
                        }
                      }}
                      className="w-20 min-h-[40px] px-2.5 py-1.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 rounded-xl outline-none font-black text-sm text-indigo-700 dark:text-indigo-300 text-center focus:border-indigo-600"
                    />
                    <span className="text-xs font-bold text-slate-600 dark:text-slate-300">giờ</span>
                  </div>
                </div>

                {/* Các chip chọn nhanh 0h, 1h, 2h, 3h, 4h */}
                <div className="grid grid-cols-5 gap-1.5">
                  {OT_QUICK_CHIPS.map((h) => {
                    const activeChip = Number(otHours || 0) === h;
                    return (
                      <button
                        key={h}
                        type="button"
                        data-testid={`att-ot-chip-${h}`}
                        onClick={() => {
                          setOtHours(h);
                          if (h > 0 && selectedStatus === "KL") {
                            setSelectedStatus("");
                          }
                        }}
                        className={`min-h-[44px] rounded-xl border text-xs font-extrabold transition-colors cursor-pointer ${
                          activeChip
                            ? "bg-indigo-600 text-white border-indigo-700 shadow-xs"
                            : "bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                        }`}
                      >
                        {h}h
                      </button>
                    );
                  })}
                </div>

                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  Ngày thường có tăng ca → chọn <strong>Đủ 1 công</strong> + nhập số giờ OT; Chủ nhật đi làm thêm → chỉ cần nhập số giờ OT (công ngày = 0).
                </p>
              </div>

              {editError && (
                <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/50 border-2 border-rose-300 dark:border-rose-700 text-rose-800 dark:text-rose-200 text-xs flex items-center gap-2 font-bold">
                  <AlertTriangle size={16} className="shrink-0 text-rose-600 dark:text-rose-400" />
                  <span>{editError}</span>
                </div>
              )}
            </div>
          </AppModal>
        )}
      </div>
    </div>
  );
}
