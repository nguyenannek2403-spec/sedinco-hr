import React, { useState, useEffect, useMemo, useRef } from "react";
import {
  FileText,
  AlertCircle,
  Gift,
  Sparkles,
  Send,
  Wallet,
  Clock,
  Camera,
  Image as ImageIcon,
  Trash2,
  Loader2,
  Settings,
  Calendar,
  CalendarOff,
  AlarmClock,
  Briefcase,
  Zap,
  HeartPulse
} from "lucide-react";
import { safeGet, safePost, generateIdempotencyKey } from "../utils/api";
import { zaloMediaService } from "../services/zalo-media.service";
import { SDK_STATES, isZaloMiniAppRuntime, openZaloPermissionSettings } from "../services/zalo-sdk-core";
import { analyzeLeaveRequest, formatDateKey } from "../utils/holidayUtils";
import {
  CORRECTION_MODES,
  getRequestTypeLabel,
  formatVnDateDisplay,
  formatEstimatedUnitsLabel
} from "../utils/viLabels";
import { formatViCurrency, formatViNumber, parseViNumberInput } from "../utils/viNumberFormat";
import { AppButton, AppModal, FormRow, SecureMediaPreview } from "./ui";

const DEFAULT_SHIFT_CONFIG = {
  work_start: "08:00",
  lunch_start: "12:00",
  lunch_end: "13:30",
  work_end: "17:30"
};

const REQUEST_TYPE_CARDS = [
  {
    id: "P",
    title: "Nghỉ phép có lương",
    subtitle: "Hưởng nguyên lương",
    icon: Calendar
  },
  {
    id: "KP",
    title: "Nghỉ không lương",
    subtitle: "Việc riêng cá nhân",
    icon: CalendarOff
  },
  {
    id: "ATTENDANCE_COMPENSATION",
    title: "Bổ sung công / Quên chấm giờ ra",
    subtitle: "Quên vào/ra, đổi ca",
    icon: Clock
  },
  {
    id: "LATE_EARLY",
    title: "Xin đi muộn / Về sớm",
    subtitle: "Lệch giờ vào/ra ca",
    icon: AlarmClock
  },
  {
    id: "CONG_TAC",
    title: "Công tác",
    subtitle: "Ngoài công trình / gặp khách",
    icon: Briefcase
  },
  {
    id: "OT",
    title: "Tăng ca",
    subtitle: "Làm thêm giờ (OT)",
    icon: Zap
  },
  {
    id: "SALARY_ADVANCE",
    title: "Ứng lương",
    subtitle: "Tạm ứng trước kỳ",
    icon: Wallet
  },
  {
    id: "OM",
    title: "Nghỉ ốm đau",
    subtitle: "Chế độ BHXH",
    icon: HeartPulse
  }
];

const QUICK_ADVANCE_AMOUNTS = [500000, 1000000, 2000000, 5000000];

const formatVnd = (n) => formatViCurrency(n, true);

function normalizeHHmm(raw, fallback) {
  if (!raw || typeof raw !== "string") return fallback;
  const match = raw.trim().match(/^(\d{1,2}):(\d{2})/);
  if (!match) return fallback;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return fallback;
  }
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function toHHmmss(hhmm) {
  const clean = normalizeHHmm(hhmm, "08:00");
  return `${clean}:00`;
}

function toMinutes(hhmm) {
  const clean = normalizeHHmm(hhmm, "");
  if (!clean) return NaN;
  const [h, m] = clean.split(":").map(Number);
  return h * 60 + m;
}

function minutesToHHmm(totalMins) {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(totalMins)));
  const hh = Math.floor(clamped / 60);
  const mm = clamped % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function addMinutesToHHmm(hhmm, deltaMins, fallback = "17:30") {
  const base = toMinutes(hhmm);
  if (!Number.isFinite(base)) return fallback;
  return minutesToHHmm(base + deltaMins);
}

function extractShiftConfig(source) {
  if (!source || typeof source !== "object") return { ...DEFAULT_SHIFT_CONFIG };
  return {
    work_start: normalizeHHmm(source.work_start, DEFAULT_SHIFT_CONFIG.work_start),
    lunch_start: normalizeHHmm(source.lunch_start, DEFAULT_SHIFT_CONFIG.lunch_start),
    lunch_end: normalizeHHmm(source.lunch_end, DEFAULT_SHIFT_CONFIG.lunch_end),
    work_end: normalizeHHmm(source.work_end, DEFAULT_SHIFT_CONFIG.work_end)
  };
}

function normalizeInitialRequestType(initialMode, initialType) {
  const raw = String(initialMode || initialType || "P").trim();
  const upper = raw.toUpperCase();
  if (
    upper === "ATTENDANCE_COMPENSATION" ||
    upper === "ATTENDANCE_SUPPLEMENT" ||
    upper === "COMPENSATION" ||
    raw === "Bổ sung công / Quên chấm giờ ra"
  ) {
    return "ATTENDANCE_COMPENSATION";
  }
  if (upper === "LATE_EARLY" || upper === "XIN_DI_MUON" || upper === "VE_SOM") {
    return "LATE_EARLY";
  }
  if (["P", "KP", "CONG_TAC", "OT", "SALARY_ADVANCE", "OM"].includes(upper)) {
    return upper;
  }
  return "P";
}

function computeNetShiftMinutes(startMin, endMin, lunchStartMin, lunchEndMin) {
  if (!Number.isFinite(startMin) || !Number.isFinite(endMin) || endMin <= startMin) return 0;
  const raw = endMin - startMin;
  const lunchOverlap = Math.max(0, Math.min(endMin, lunchEndMin) - Math.max(startMin, lunchStartMin));
  return Math.max(0, raw - lunchOverlap);
}

function toSortableVnDateTime(raw) {
  if (!raw) return "";
  const str = String(raw).trim();
  if (!str) return "";
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(str)) {
    const d = new Date(str);
    if (!Number.isNaN(d.getTime())) {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Ho_Chi_Minh",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23"
      }).formatToParts(d);
      const map = {};
      for (const p of parts) map[p.type] = p.value;
      const hh = map.hour === "24" ? "00" : map.hour;
      return `${map.year}-${map.month}-${map.day} ${hh}:${map.minute}:${map.second}`;
    }
  }
  const isoMatch = str.match(/^(\d{4}-\d{2}-\d{2})(?:[T\s](\d{2}:\d{2}(?::\d{2})?))?/);
  if (isoMatch) {
    const timePart = isoMatch[2] ? (isoMatch[2].length === 5 ? `${isoMatch[2]}:00` : isoMatch[2]) : "00:00:00";
    return `${isoMatch[1]} ${timePart}`;
  }
  return str.slice(0, 19).replace("T", " ");
}

function toIsoDateSafe(raw) {
  if (!raw) return "";
  const str = String(raw).trim();
  const vnMatch = str.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (vnMatch) return `${vnMatch[3]}-${vnMatch[2]}-${vnMatch[1]}`;
  return formatDateKey(str);
}

function parseIsoParts(iso) {
  const m = String(iso || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

function calculateRequestTimeSummary({
  startDate,
  startTime,
  endDate,
  endTime,
  shiftConfig,
  holidaysList,
  requestType
}) {
  const startParts = parseIsoParts(startDate);
  const endParts = parseIsoParts(endDate);
  const sMin = toMinutes(startTime);
  const eMin = toMinutes(endTime);

  if (!startParts || !endParts || !Number.isFinite(sMin) || !Number.isFinite(eMin)) {
    return { valid: false, hours: 0, units: 0, holidaysCount: 0, sundaysCount: 0 };
  }

  if (endDate < startDate || (endDate === startDate && eMin <= sMin)) {
    return { valid: false, hours: 0, units: 0, holidaysCount: 0, sundaysCount: 0 };
  }

  const wsMin = toMinutes(shiftConfig.work_start);
  const lsMin = toMinutes(shiftConfig.lunch_start);
  const leMin = toMinutes(shiftConfig.lunch_end);
  const weMin = toMinutes(shiftConfig.work_end);
  const morningDur = Math.max(60, lsMin - wsMin);
  const afternoonDur = Math.max(60, weMin - leMin);
  const fullDayMinutes = Math.max(120, morningDur + afternoonDur);
  const halfDayMinThreshold = Math.min(morningDur, afternoonDur);
  const halfDayMaxThreshold = Math.max(morningDur, afternoonDur);

  const isOtType = requestType === "OT";
  const isLeaveType = requestType === "P" || requestType === "KP" || requestType === "OM";

  if (startDate === endDate) {
    const dayAnalysis = analyzeLeaveRequest(startDate, startDate, holidaysList);
    if (isLeaveType && dayAnalysis.actualDeductedDays === 0) {
      return {
        valid: true,
        hours: 0,
        units: 0,
        holidaysCount: dayAnalysis.holidaysEncountered.length,
        sundaysCount: dayAnalysis.weekendDaysEncountered.length
      };
    }

    const netMinutes = computeNetShiftMinutes(sMin, eMin, lsMin, leMin);
    const hours = Math.round((netMinutes / 60) * 100) / 100;
    if (isOtType) {
      return { valid: true, hours, units: 0, holidaysCount: 0, sundaysCount: 0 };
    }

    let units = 0;
    if (netMinutes >= fullDayMinutes - 15) {
      units = 1;
    } else if (netMinutes >= halfDayMinThreshold - 15 && netMinutes <= halfDayMaxThreshold + 30) {
      units = 0.5;
    } else if (netMinutes > 0) {
      units = Math.round((netMinutes / fullDayMinutes) * 100) / 100;
    }
    return {
      valid: true,
      hours,
      units,
      holidaysCount: dayAnalysis.holidaysEncountered.length,
      sundaysCount: dayAnalysis.weekendDaysEncountered.length
    };
  }

  const startUtc = Date.UTC(startParts.y, startParts.m - 1, startParts.d);
  const endUtc = Date.UTC(endParts.y, endParts.m - 1, endParts.d);
  const totalSpanDays = Math.round((endUtc - startUtc) / 86400000) + 1;
  const safeSpan = Math.min(60, Math.max(1, totalSpanDays));

  let totalMinutes = 0;
  let totalUnits = 0;
  let holidaysCount = 0;
  let sundaysCount = 0;

  for (let i = 0; i < safeSpan; i++) {
    const dt = new Date(startUtc + i * 86400000);
    const iso = dt.toISOString().slice(0, 10);
    const dayAnalysis = analyzeLeaveRequest(iso, iso, holidaysList);
    const isHoliday = dayAnalysis.holidaysEncountered.length > 0;
    const isSunday = dayAnalysis.weekendDaysEncountered.length > 0;

    if (!isOtType && (isHoliday || isSunday)) {
      if (isHoliday) holidaysCount++;
      else sundaysCount++;
      continue;
    }

    const dayStart = i === 0 ? sMin : wsMin;
    const dayEnd = i === safeSpan - 1 ? eMin : weMin;
    const dayNet = computeNetShiftMinutes(dayStart, dayEnd, lsMin, leMin);
    if (dayNet <= 0) continue;

    totalMinutes += dayNet;
    if (!isOtType) {
      if (dayNet >= fullDayMinutes - 15) {
        totalUnits += 1;
      } else if (dayNet >= halfDayMinThreshold - 15 && dayNet <= halfDayMaxThreshold + 30) {
        totalUnits += 0.5;
      } else {
        totalUnits += Math.round((dayNet / fullDayMinutes) * 100) / 100;
      }
    }
  }

  return {
    valid: true,
    hours: Math.round((totalMinutes / 60) * 100) / 100,
    units: isOtType ? 0 : Math.round(totalUnits * 100) / 100,
    holidaysCount,
    sundaysCount
  };
}

/**
 * Modal Tạo Đơn Xin Nghỉ / Tăng Ca / Bổ Sung Công / Đi Muộn Về Sớm / Xin Ứng Lương
 */
export default function SmartLeaveRequestModal({
  currentUser,
  holidaysList = [],
  existingRequests = [],
  leaveBalance = null,
  companySettings = null,
  initialDate = null,
  initialType = "P",
  initialMode = null,
  initialReason = "",
  initialCorrectionMode = "CHECK_OUT",
  initialCheckInTime = "",
  initialCheckOutTime = "",
  showToast = null,
  onClose,
  onRequestCreated,
  onRequestSubmitted
}) {
  const defaultDate = initialDate || formatDateKey(new Date());
  const resolvedInitialType = normalizeInitialRequestType(initialMode, initialType);
  const [shiftConfig, setShiftConfig] = useState(() => extractShiftConfig(companySettings));

  const getInitialTimesForType = (typeVal, cfg) => {
    const cleanIn = normalizeHHmm(initialCheckInTime, "");
    const cleanOut = normalizeHHmm(initialCheckOutTime, "");
    if (typeVal === "ATTENDANCE_COMPENSATION") {
      return {
        startTime: cleanIn || cfg.work_start,
        endTime: cleanOut || cfg.work_end,
        scope: "CUSTOM"
      };
    }
    if (typeVal === "LATE_EARLY") {
      return {
        startTime: cleanIn || cfg.work_start,
        endTime: cleanOut || addMinutesToHHmm(cfg.work_start, 60, "09:00"),
        scope: "CUSTOM"
      };
    }
    if (typeVal === "OT") {
      return {
        startTime: cleanIn || cfg.work_end,
        endTime: cleanOut || addMinutesToHHmm(cfg.work_end, 180, "20:30"),
        scope: "CUSTOM"
      };
    }
    return {
      startTime: cleanIn || cfg.work_start,
      endTime: cleanOut || cfg.work_end,
      scope: cleanIn || cleanOut ? "CUSTOM" : "FULL_DAY"
    };
  };

  const initialWindow = getInitialTimesForType(resolvedInitialType, shiftConfig);

  const [requestType, setRequestType] = useState(resolvedInitialType);
  const [startDate, setStartDate] = useState(defaultDate);
  const [endDate, setEndDate] = useState(defaultDate);
  const [startTime, setStartTime] = useState(initialWindow.startTime);
  const [endTime, setEndTime] = useState(initialWindow.endTime);
  const [shiftScope, setShiftScope] = useState(initialWindow.scope);

  const [advanceAmount, setAdvanceAmount] = useState("1000000");
  const [otHours, setOtHours] = useState("3");
  const [correctionMode, setCorrectionMode] = useState(initialCorrectionMode || "CHECK_OUT");
  const [evidenceImage, setEvidenceImage] = useState("");
  const [evidenceMeta, setEvidenceMeta] = useState({ mime: "", filename: "" });
  const [mediaUploadStatus, setMediaUploadStatus] = useState(null);
  const [isUploadingMedia, setIsUploadingMedia] = useState(false);
  const [reason, setReason] = useState(initialReason || "");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [monthBalance, setMonthBalance] = useState(null);

  const isSubmittingRef = useRef(false);
  const proofInputRef = useRef(null);
  const userEditedTimeRef = useRef(false);

  const isSalaryAdvance = requestType === "SALARY_ADVANCE";
  const isOt = requestType === "OT";
  const isBusinessTrip = requestType === "CONG_TAC";
  const isLateEarly = requestType === "LATE_EARLY";
  const isCompensation =
    requestType === "ATTENDANCE_COMPENSATION" ||
    requestType === "Bổ sung công / Quên chấm giờ ra";
  const supportsEvidenceAttachment = !isSalaryAdvance;
  const mediaCategory = isCompensation
    ? correctionMode === "SHIFT_CHANGE"
      ? "shift_change_evidence"
      : "attendance_adjustment"
    : isOt
      ? "overtime_evidence"
      : isBusinessTrip
        ? "business_trip_document"
        : requestType === "P" || requestType === "KP" || requestType === "OM"
          ? "leave_evidence"
          : "employee_attachment";

  const needsCheckIn =
    isCompensation &&
    (correctionMode === "CHECK_IN" || correctionMode === "BOTH" || correctionMode === "SHIFT_CHANGE");
  const needsCheckOut =
    isCompensation &&
    (correctionMode === "CHECK_OUT" || correctionMode === "BOTH" || correctionMode === "SHIFT_CHANGE");

  useEffect(() => {
    if (companySettings) {
      setShiftConfig(extractShiftConfig(companySettings));
      return undefined;
    }
    let active = true;
    safeGet("/company", {}, { cancelPrevious: false })
      .then((res) => {
        if (!active || !res?.success || !res?.data) return;
        const nextCfg = extractShiftConfig(res.data);
        setShiftConfig(nextCfg);
        if (!userEditedTimeRef.current) {
          const hasExplicitIn = Boolean(normalizeHHmm(initialCheckInTime, ""));
          const hasExplicitOut = Boolean(normalizeHHmm(initialCheckOutTime, ""));
          if (requestType === "OT") {
            if (!hasExplicitIn) setStartTime(nextCfg.work_end);
            if (!hasExplicitOut) {
              const h = Number(otHours) || 3;
              setEndTime(addMinutesToHHmm(nextCfg.work_end, Math.round(h * 60), "20:30"));
            }
          } else if (requestType === "LATE_EARLY") {
            if (!hasExplicitIn) setStartTime(nextCfg.work_start);
            if (!hasExplicitOut) setEndTime(addMinutesToHHmm(nextCfg.work_start, 60, "09:00"));
          } else if (shiftScope === "MORNING") {
            setStartTime(nextCfg.work_start);
            setEndTime(nextCfg.lunch_start);
          } else if (shiftScope === "AFTERNOON") {
            setStartTime(nextCfg.lunch_end);
            setEndTime(nextCfg.work_end);
          } else {
            if (!hasExplicitIn) setStartTime(nextCfg.work_start);
            if (!hasExplicitOut) setEndTime(nextCfg.work_end);
          }
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
    // Chỉ fetch cấu hình công ty 1 lần khi mở modal nếu chưa truyền prop
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companySettings]);

  const [selYear, selMonth] = useMemo(() => {
    const parts = String(startDate || "").split("-").map(Number);
    if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1]) && parts[1] >= 1 && parts[1] <= 12) {
      return [parts[0], parts[1]];
    }
    const n = new Date();
    return [n.getFullYear(), n.getMonth() + 1];
  }, [startDate]);

  useEffect(() => {
    let active = true;
    safeGet("/requests/leave-balance", { month: selMonth, year: selYear }, { cancelPrevious: false })
      .then((res) => {
        if (active && res?.success && res?.data) {
          setMonthBalance(res.data);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [selMonth, selYear]);

  const effectiveMonthBalance = useMemo(() => {
    if (monthBalance && Number(monthBalance.month) === selMonth && Number(monthBalance.year) === selYear) {
      return monthBalance;
    }
    if (
      leaveBalance &&
      typeof leaveBalance === "object" &&
      Number(leaveBalance.month) === selMonth &&
      Number(leaveBalance.year) === selYear
    ) {
      return leaveBalance;
    }
    return null;
  }, [monthBalance, leaveBalance, selMonth, selYear]);

  const monthlyQuotaLimit = Number(
    effectiveMonthBalance?.quota ?? (leaveBalance && typeof leaveBalance === "object" ? leaveBalance.quota : 1) ?? 1
  );

  const existingMonthPaidCount = useMemo(() => {
    return (existingRequests || []).filter((req) => {
      const st = String(req.status || "").toLowerCase();
      if (st === "rejected" || st === "cancelled") return false;
      const rawType = String(req.request_type || req.type || "").trim().toLowerCase();
      const isPaid =
        (rawType === "p" ||
          rawType === "paid_leave" ||
          rawType === "nghi_phep" ||
          rawType === "leave" ||
          rawType === "leave_annual" ||
          rawType === "0.5" ||
          rawType.includes("phép") ||
          rawType.includes("có lương")) &&
        !rawType.includes("không lương") &&
        !rawType.includes("unpaid") &&
        rawType !== "kp";
      if (!isPaid) return false;
      const iso = toIsoDateSafe(req.request_date_iso || req.start_date || req.request_date || req.date);
      if (!iso) return false;
      const [y, m] = iso.split("-").map(Number);
      return y === selYear && m === selMonth;
    }).length;
  }, [existingRequests, selMonth, selYear]);

  const availableLeaveDays = useMemo(() => {
    if (effectiveMonthBalance) {
      return Math.max(0, Number(effectiveMonthBalance.remaining ?? 0));
    }
    if (typeof leaveBalance === "number" && Number.isFinite(leaveBalance)) {
      return Math.max(0, Math.min(monthlyQuotaLimit, leaveBalance) - existingMonthPaidCount);
    }
    return Math.max(0, monthlyQuotaLimit - existingMonthPaidCount);
  }, [effectiveMonthBalance, leaveBalance, monthlyQuotaLimit, existingMonthPaidCount]);

  // Phân tích thông minh ngày nghỉ và ngày lễ
  const analysis = useMemo(() => {
    return analyzeLeaveRequest(startDate, endDate, holidaysList);
  }, [startDate, endDate, holidaysList]);

  // Tính toán tổng giờ & số công ước tính theo thời gian thực
  const timeSummary = useMemo(() => {
    return calculateRequestTimeSummary({
      startDate,
      startTime,
      endDate,
      endTime,
      shiftConfig,
      holidaysList,
      requestType
    });
  }, [startDate, startTime, endDate, endTime, shiftConfig, holidaysList, requestType]);

  const isTimeRangeInvalid = !isSalaryAdvance && !timeSummary.valid;

  // Kiểm tra cảnh báo trùng đơn đã nộp
  const overlappingRequest = useMemo(() => {
    if (!startDate) return null;
    if (isSalaryAdvance) {
      return (
        existingRequests.find((req) => {
          const st = String(req.status || "").toLowerCase();
          if (st !== "pending") return false;
          const rt = String(req.request_type || "").toLowerCase();
          return rt === "salary_advance" || rt.includes("ứng lương");
        }) || null
      );
    }
    if (!endDate) return null;
    const currStartKey = `${startDate} ${toHHmmss(startTime || shiftConfig.work_start)}`;
    const currEndKey = `${endDate} ${toHHmmss(endTime || shiftConfig.work_end)}`;
    return (
      existingRequests.find((req) => {
        const st = String(req.status || "").toLowerCase();
        if (st === "rejected" || st === "cancelled") return false;
        const rt = String(req.request_type || "").toLowerCase();
        if (rt === "salary_advance" || rt.includes("ứng lương")) return false;
        if (req.start_datetime && req.end_datetime) {
          const exStart = toSortableVnDateTime(req.start_datetime);
          const exEnd = toSortableVnDateTime(req.end_datetime);
          if (exStart && exEnd && currStartKey < exEnd && currEndKey > exStart) {
            return rt === String(requestType).toLowerCase() || (requestType === "P" || requestType === "KP" || requestType === "OM");
          }
          return false;
        }
        const reqStart = toIsoDateSafe(req.request_date_iso || req.start_date || req.request_date || req.date);
        const reqEnd = toIsoDateSafe(req.end_date || req.request_date_iso || req.request_date || req.start_date || req.date);
        return startDate <= reqEnd && endDate >= reqStart && rt === String(requestType).toLowerCase();
      }) || null
    );
  }, [startDate, endDate, startTime, endTime, shiftConfig, existingRequests, isSalaryAdvance, requestType]);

  const isMonthOutOfLeave = availableLeaveDays <= 0;
  const isOutOfLeave = requestType === "P" && isMonthOutOfLeave;
  const requestedPaidUnits = timeSummary.valid && timeSummary.units > 0 ? timeSummary.units : analysis.actualDeductedDays;
  const isExceedingBalance =
    requestType === "P" && (isMonthOutOfLeave || requestedPaidUnits > availableLeaveDays);

  const parsedAdvanceNum = Math.max(0, Math.round(parseViNumberInput(advanceAmount)));

  const applyShiftPreset = (presetKey) => {
    setErrorMessage("");
    userEditedTimeRef.current = true;
    setShiftScope(presetKey);
    if (presetKey === "MORNING") {
      setStartTime(shiftConfig.work_start);
      setEndTime(shiftConfig.lunch_start);
      setEndDate(startDate);
      if (isOt) {
        const mins = computeNetShiftMinutes(
          toMinutes(shiftConfig.work_start),
          toMinutes(shiftConfig.lunch_start),
          toMinutes(shiftConfig.lunch_start),
          toMinutes(shiftConfig.lunch_end)
        );
        setOtHours(String(Math.max(0.5, Math.round((mins / 60) * 2) / 2)));
      }
    } else if (presetKey === "AFTERNOON") {
      setStartTime(shiftConfig.lunch_end);
      setEndTime(shiftConfig.work_end);
      setEndDate(startDate);
      if (isOt) {
        const mins = computeNetShiftMinutes(
          toMinutes(shiftConfig.lunch_end),
          toMinutes(shiftConfig.work_end),
          toMinutes(shiftConfig.lunch_start),
          toMinutes(shiftConfig.lunch_end)
        );
        setOtHours(String(Math.max(0.5, Math.round((mins / 60) * 2) / 2)));
      }
    } else if (presetKey === "FULL_DAY") {
      setStartTime(shiftConfig.work_start);
      setEndTime(shiftConfig.work_end);
      if (isOt) {
        const mins = computeNetShiftMinutes(
          toMinutes(shiftConfig.work_start),
          toMinutes(shiftConfig.work_end),
          toMinutes(shiftConfig.lunch_start),
          toMinutes(shiftConfig.lunch_end)
        );
        setOtHours(String(Math.max(0.5, Math.round((mins / 60) * 2) / 2)));
      }
    }
  };

  const handleSelectRequestType = (nextType) => {
    setErrorMessage("");
    setRequestType(nextType);
    userEditedTimeRef.current = false;

    if (nextType === "SALARY_ADVANCE") return;

    if (nextType === "OT") {
      const parsedOt = Math.min(12, Math.max(0.5, Number(otHours) || 3));
      const baseStartMin = toMinutes(shiftConfig.work_end);
      if (baseStartMin + parsedOt * 60 <= 23 * 60 + 59) {
        setStartTime(shiftConfig.work_end);
        setEndTime(minutesToHHmm(baseStartMin + parsedOt * 60));
      } else {
        setStartTime(shiftConfig.work_start);
        setEndTime(shiftConfig.work_end);
      }
      setEndDate(startDate);
      setShiftScope("CUSTOM");
      return;
    }

    if (nextType === "LATE_EARLY") {
      setStartTime(shiftConfig.work_start);
      setEndTime(addMinutesToHHmm(shiftConfig.work_start, 60, "09:00"));
      setEndDate(startDate);
      setShiftScope("CUSTOM");
      return;
    }

    if (nextType === "ATTENDANCE_COMPENSATION") {
      setStartTime(normalizeHHmm(initialCheckInTime, "") || shiftConfig.work_start);
      setEndTime(normalizeHHmm(initialCheckOutTime, "") || shiftConfig.work_end);
      setEndDate(startDate);
      setShiftScope("CUSTOM");
      return;
    }

    setStartTime(shiftConfig.work_start);
    setEndTime(shiftConfig.work_end);
    setShiftScope("FULL_DAY");
  };

  const applyOtHoursSync = (rawHours) => {
    setOtHours(String(rawHours));
    const num = Number(rawHours);
    if (!Number.isFinite(num) || num <= 0 || num > 12) return;
    userEditedTimeRef.current = true;
    const baseStartMin = toMinutes(startTime || shiftConfig.work_end);
    if (Number.isFinite(baseStartMin) && baseStartMin + num * 60 <= 23 * 60 + 59) {
      setEndDate(startDate);
      setEndTime(minutesToHHmm(baseStartMin + num * 60));
      setShiftScope("CUSTOM");
    } else {
      setStartTime(shiftConfig.work_start);
      setEndDate(startDate);
      if (num >= 8) {
        setEndTime(shiftConfig.work_end);
        setShiftScope("FULL_DAY");
      } else {
        const ws = toMinutes(shiftConfig.work_start);
        setEndTime(minutesToHHmm(ws + num * 60));
        setShiftScope("CUSTOM");
      }
    }
  };

  const handleManualTimeChange = (which, value) => {
    setErrorMessage("");
    userEditedTimeRef.current = true;
    setShiftScope("CUSTOM");
    const nextStart = which === "start" ? value : startTime;
    const nextEnd = which === "end" ? value : endTime;
    if (which === "start") setStartTime(value);
    else setEndTime(value);

    if (isOt && startDate === endDate) {
      const sMin = toMinutes(nextStart);
      const eMin = toMinutes(nextEnd);
      if (Number.isFinite(sMin) && Number.isFinite(eMin) && eMin > sMin) {
        const netMins = computeNetShiftMinutes(
          sMin,
          eMin,
          toMinutes(shiftConfig.lunch_start),
          toMinutes(shiftConfig.lunch_end)
        );
        const rounded = Math.max(0.5, Math.min(12, Math.round((netMins / 60) * 2) / 2));
        setOtHours(String(rounded));
      }
    }
  };

  // Xử lý chọn & xác thực ảnh / PDF minh chứng qua Backend (/api/media/upload)
  const handlePickEvidence = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMessage("");
    setMediaUploadStatus(null);
    setIsUploadingMedia(true);
    try {
      const res = await zaloMediaService.uploadBrowserEvidenceFile(file, {
        category: mediaCategory,
        referenceDate: startDate,
        allowPdf: true
      });
      if (res.ok && res.data?.url) {
        setEvidenceImage(res.data.url);
        setEvidenceMeta({
          mime: res.data.mime || file.type || "",
          filename: res.data.original_filename || file.name || ""
        });
        setMediaUploadStatus({
          state: "success",
          message: res.message || "Đã đính kèm tài liệu minh chứng an toàn."
        });
      } else {
        setErrorMessage(res.message || "Không thể xử lý tệp đính kèm.");
        setMediaUploadStatus({ state: res.state, message: res.message });
      }
    } catch (err) {
      setErrorMessage(err.message || "Không thể xử lý tệp đính kèm.");
    } finally {
      setIsUploadingMedia(false);
      e.target.value = "";
    }
  };

  const handlePickEvidenceSdk = async (sourceType) => {
    setErrorMessage("");
    setMediaUploadStatus(null);
    const preferredSource = sourceType?.[0] === "camera" ? "camera" : "album";

    if (isZaloMiniAppRuntime()) {
      setIsUploadingMedia(true);
      try {
        const res = await zaloMediaService.pickZaloMediaAndUpload({
          preferredSource,
          category: mediaCategory,
          referenceDate: startDate
        });
        if (res.ok && res.data?.url) {
          setEvidenceImage(res.data.url);
          setMediaUploadStatus({
            state: "success",
            message: res.message || "Đã đính kèm ảnh minh chứng an toàn."
          });
          return;
        }
        if (
          res.state === SDK_STATES.PERMISSION_DENIED ||
          res.state === SDK_STATES.PENDING_ZALO_APPROVAL
        ) {
          setMediaUploadStatus({
            state: res.state,
            message: res.message,
            canOpenSettings: res.canOpenSettings
          });
          return;
        }
      } finally {
        setIsUploadingMedia(false);
      }
    }

    if (proofInputRef.current) {
      if (preferredSource === "camera") {
        proofInputRef.current.setAttribute("capture", "environment");
      } else {
        proofInputRef.current.removeAttribute("capture");
      }
      proofInputRef.current.click();
    }
  };

  // Xử lý gửi đơn
  const handleSubmit = async (e) => {
    e.preventDefault();
    if (isSubmittingRef.current) return;

    if (isSalaryAdvance) {
      if (!Number.isFinite(parsedAdvanceNum) || parsedAdvanceNum < 10000 || parsedAdvanceNum > 500000000) {
        const msg = "Số tiền xin ứng lương phải từ 10.000 đ đến 500.000.000 đ.";
        setErrorMessage(msg);
        if (showToast) showToast(msg, "warning");
        return;
      }
    } else {
      if (!startDate || !endDate || !startTime || !endTime || isTimeRangeInvalid) {
        const msg = "Thời điểm kết thúc phải sau thời điểm bắt đầu. Vui lòng kiểm tra lại ngày và giờ.";
        setErrorMessage(msg);
        if (showToast) showToast(msg, "warning");
        return;
      }
    }

    if (isOt) {
      const parsedOt = Number(otHours);
      if (!Number.isFinite(parsedOt) || parsedOt < 0.5 || parsedOt > 12) {
        const msg = "Số giờ tăng ca dự kiến phải từ 0.5 đến 12 giờ.";
        setErrorMessage(msg);
        if (showToast) showToast(msg, "warning");
        return;
      }
    }

    if (isCompensation) {
      if (needsCheckIn && !startTime) {
        setErrorMessage("Vui lòng chọn Giờ vào thực tế cần bổ sung.");
        return;
      }
      if (needsCheckOut && !endTime) {
        setErrorMessage("Vui lòng chọn Giờ ra thực tế cần bổ sung.");
        return;
      }
    }

    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      const msg = isSalaryAdvance ? "Vui lòng nhập lý do xin ứng lương." : "Vui lòng nhập lý do cụ thể.";
      setErrorMessage(msg);
      if (showToast) showToast(msg, "warning");
      return;
    }

    if (trimmedReason.length < 5) {
      const msg = "Lý do phải có tối thiểu 5 ký tự.";
      setErrorMessage(msg);
      if (showToast) showToast(msg, "warning");
      return;
    }

    if (isExceedingBalance) {
      const msg = isOutOfLeave
        ? `Bạn đã dùng hết ${monthlyQuotaLimit} lượt nghỉ có lương trong tháng ${selMonth}/${selYear}. Vui lòng chọn Nghỉ không lương nếu cần nghỉ thêm.`
        : `Định mức phép có lương tối đa ${monthlyQuotaLimit} lượt/tháng (${selMonth}/${selYear}). Số công xin nghỉ vượt quá hạn mức còn lại (${availableLeaveDays}).`;
      setErrorMessage(msg);
      if (showToast) showToast(msg, "warning");
      return;
    }

    if (overlappingRequest && !isCompensation) {
      setErrorMessage(
        isSalaryAdvance
          ? "Bạn đang có 1 đơn xin ứng lương chờ duyệt. Vui lòng đợi xử lý trước khi tạo đơn mới."
          : `Bạn đã có "${getRequestTypeLabel(overlappingRequest.request_type)}" đang trong khoảng thời gian này.`
      );
      return;
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setErrorMessage("");

    try {
      const idempotencyKey = generateIdempotencyKey("req");
      const effectiveEndDate = isSalaryAdvance ? startDate : endDate;
      const otHoursNum = isOt ? Number(otHours) || 3 : 0;
      const finalReason =
        isOt && !/\d+(?:\.\d+)?\s*(?:giờ|h\b)/i.test(trimmedReason)
          ? `${trimmedReason} (${otHoursNum} giờ)`
          : trimmedReason;
      const normalizedType =
        requestType === "Bổ sung công / Quên chấm giờ ra" ? "ATTENDANCE_COMPENSATION" : requestType;
      const startDt = isSalaryAdvance
        ? `${startDate} ${toHHmmss(shiftConfig.work_start)}`
        : `${startDate} ${toHHmmss(startTime)}`;
      const endDt = isSalaryAdvance
        ? `${startDate} ${toHHmmss(shiftConfig.work_end)}`
        : `${effectiveEndDate} ${toHHmmss(endTime)}`;

      const payload = {
        employee_id: currentUser?.ma_nv,
        request_type: normalizedType,
        start_datetime: startDt,
        end_datetime: endDt,
        shift_scope: isSalaryAdvance ? "FULL_DAY" : shiftScope,
        from_date: startDate,
        to_date: effectiveEndDate,
        start_date: startDate,
        end_date: effectiveEndDate,
        request_date: startDate,
        correction_mode: isCompensation ? correctionMode : null,
        check_in_time: isCompensation && needsCheckIn ? toHHmmss(startTime) : null,
        check_out_time: isCompensation && needsCheckOut ? toHHmmss(endTime) : null,
        ot_hours: isOt ? otHoursNum : 0,
        advance_amount: isSalaryAdvance ? parsedAdvanceNum : 0,
        calculated_days:
          isSalaryAdvance || isCompensation || isOt || isBusinessTrip || isLateEarly
            ? 0
            : timeSummary.units,
        reason: finalReason,
        evidence_image: supportsEvidenceAttachment ? evidenceImage || null : null
      };

      const res = await safePost("/requests", payload, { idempotencyKey });
      if (!res?.success) {
        setErrorMessage(res?.message || "Không thể gửi đơn lên máy chủ.");
        return;
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("sedinco:requests-updated", {
            detail: { action: "created", data: res?.data || payload }
          })
        );
      }
      if (onRequestCreated) {
        onRequestCreated(res?.data || payload);
      }
      if (onRequestSubmitted) {
        onRequestSubmitted(res?.data || payload);
      }
      onClose();
    } catch (err) {
      setErrorMessage(err.message || "Lỗi nộp đơn lên máy chủ.");
    } finally {
      setIsSubmitting(false);
      isSubmittingRef.current = false;
    }
  };

  const submitVariant = isSalaryAdvance ? "success" : isCompensation ? "warning" : "primary";
  const modalTitle = isSalaryAdvance
    ? "Đề nghị xin ứng lương"
    : isCompensation
      ? "Bổ sung công / Quên chấm giờ ra"
      : isLateEarly
        ? "Xin đi muộn / Về sớm"
        : isBusinessTrip
          ? "Đăng ký Đi công tác"
          : isOt
            ? "Đăng ký Tăng ca"
            : "Tạo đơn từ mới";
  const modalSubtitle = isSalaryAdvance
    ? "Khấu trừ tự động vào kỳ lương tháng"
    : isCompensation
      ? "Quên chấm vào/ra hoặc đổi ca làm việc"
      : isLateEarly
        ? "Chọn khung giờ đi muộn hoặc về sớm cụ thể"
        : isBusinessTrip
          ? "Công tác ngoài công trình • Đính kèm giấy đi đường"
          : "Chọn khung ngày giờ cụ thể — Tự động đối soát ngày lễ";

  const modalIcon = (
    <div
      className={`w-10 h-10 rounded-xl flex items-center justify-center font-bold border shrink-0 ${
        isSalaryAdvance
          ? "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70"
          : isCompensation
            ? "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/70"
            : "bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/60 dark:text-blue-300 dark:border-blue-800/70"
      }`}
    >
      {isSalaryAdvance ? <Wallet size={20} /> : isCompensation ? <Clock size={20} /> : <FileText size={20} />}
    </div>
  );

  const summaryUnitsLabel = formatEstimatedUnitsLabel(timeSummary.units, timeSummary.hours);
  const startVnLabel = `${startTime || "--:--"} ${formatVnDateDisplay(startDate)}`;
  const endVnLabel = `${endTime || "--:--"} ${formatVnDateDisplay(endDate)}`;

  return (
    <AppModal
      isOpen
      onClose={onClose}
      disableClose={isSubmitting}
      showCloseX={false}
      title={modalTitle}
      subtitle={modalSubtitle}
      icon={modalIcon}
      maxWidthClass="max-w-lg"
      footer={
        <div className="flex gap-2.5">
          <AppButton
            variant="secondary"
            disabled={isSubmitting}
            onClick={onClose}
            className="flex-1"
          >
            Đóng / Quay lại
          </AppButton>
          <AppButton
            type="submit"
            form="smart-leave-request-form"
            data-testid="submit-request-btn"
            variant={submitVariant}
            icon={Send}
            loading={isSubmitting}
            loadingText="Đang gửi đơn..."
            className="flex-1"
          >
            {isSalaryAdvance
              ? "Gửi đơn ứng lương"
              : isCompensation
                ? "Gửi giải trình công"
                : "Nộp đơn xét duyệt"}
          </AppButton>
        </div>
      }
    >
      <form
        id="smart-leave-request-form"
        onSubmit={handleSubmit}
        className="p-3.5 sm:p-4 space-y-4 text-slate-800 dark:text-slate-100"
      >
        {errorMessage && (
          <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/60 border-2 border-rose-300 dark:border-rose-700 text-rose-900 dark:text-rose-200 text-xs font-semibold flex items-start gap-2.5 leading-relaxed whitespace-normal break-words">
            <AlertCircle size={18} className="text-rose-600 dark:text-rose-300 shrink-0 mt-0.5" />
            <span>{errorMessage}</span>
          </div>
        )}

        {/* 1. Touch-friendly Request Type Cards (320px-390px friendly) */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="block text-sm font-extrabold text-[#111C2D] dark:text-slate-100">
              Chọn loại đơn từ
            </label>
            <span
              data-testid="modal-monthly-leave-quota"
              className={`px-2.5 py-0.5 rounded-full text-xs font-bold border whitespace-nowrap ${
                isMonthOutOfLeave
                  ? "bg-rose-50 dark:bg-rose-950/60 border-rose-200 dark:border-rose-700 text-[#B80035] dark:text-rose-300"
                  : "bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-700 text-[#16A34A] dark:text-emerald-300"
              }`}
            >
              Phép T{selMonth}/{selYear}: {availableLeaveDays}/{monthlyQuotaLimit} lượt
            </span>
          </div>

          <div
            data-testid="request-type-cards"
            className="grid grid-cols-2 gap-2"
          >
            {REQUEST_TYPE_CARDS.map((card) => {
              const IconComp = card.icon;
              const isSelected =
                requestType === card.id ||
                (card.id === "ATTENDANCE_COMPENSATION" && isCompensation);
              const isPaidExhausted = card.id === "P" && isMonthOutOfLeave;

              return (
                <button
                  key={card.id}
                  type="button"
                  data-testid={`req-type-card-${card.id}`}
                  data-active={isSelected ? "true" : "false"}
                  onClick={() => handleSelectRequestType(card.id)}
                  className={`min-h-[64px] p-2.5 rounded-2xl border-2 text-left transition active:scale-[0.98] cursor-pointer flex items-start gap-2 ${
                    isSelected
                      ? "bg-[#E11D48] text-white border-[#BE123C] shadow-sm dark:bg-rose-600 dark:border-rose-400"
                      : "bg-white dark:bg-slate-800/90 border-slate-200 dark:border-slate-700 text-[#111C2D] dark:text-slate-100 hover:border-rose-300 dark:hover:border-rose-500/60"
                  }`}
                >
                  <div
                    className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 mt-0.5 ${
                      isSelected
                        ? "bg-white/20 text-white"
                        : "bg-[#F0F3FF] dark:bg-slate-900 text-[#E11D48] dark:text-rose-300"
                    }`}
                  >
                    <IconComp className="w-4 h-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-extrabold leading-snug whitespace-normal break-words">
                      {card.title}
                    </div>
                    <div
                      className={`text-[11px] leading-snug mt-0.5 whitespace-normal break-words ${
                        isSelected ? "text-rose-100" : "text-slate-500 dark:text-slate-400"
                      }`}
                    >
                      {isPaidExhausted ? `Hết lượt T${selMonth}` : card.subtitle}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* 2. Khối nhập dữ liệu theo loại đơn */}
        {isSalaryAdvance ? (
          <div className="space-y-3">
            <div>
              <label className="block text-sm font-semibold text-slate-800 dark:text-slate-100 mb-1.5">
                Số tiền muốn ứng (VNĐ)
              </label>
              <input
                type="text"
                inputMode="numeric"
                value={parsedAdvanceNum > 0 ? formatViNumber(parsedAdvanceNum, 0) : ""}
                onChange={(e) => setAdvanceAmount(String(Math.max(0, Math.round(parseViNumberInput(e.target.value)))))}
                placeholder="Ví dụ: 2.000.000"
                className="w-full min-h-[46px] px-3.5 py-2.5 rounded-xl border-2 border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 text-base font-bold focus:outline-none focus:border-emerald-600 dark:focus:border-emerald-400"
              />
              <div className="mt-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                Bằng số: {formatVnd(parsedAdvanceNum)}
              </div>
              <div
                data-filter-group="quick-advance-amounts"
                className="grid grid-cols-2 gap-2 mt-2 p-1.5 rounded-xl bg-slate-100 border border-slate-200/80 dark:bg-slate-950 dark:border-slate-800"
              >
                {QUICK_ADVANCE_AMOUNTS.map((amt) => {
                  const active = parsedAdvanceNum === amt;
                  return (
                    <button
                      key={amt}
                      type="button"
                      data-active={active ? "true" : "false"}
                      onClick={() => setAdvanceAmount(String(amt))}
                      className={`min-h-[44px] px-3 py-2 rounded-xl text-xs font-semibold border transition cursor-pointer whitespace-nowrap ${
                        active
                          ? "bg-[#E11D48] text-white border-[#BE123C] shadow-sm dark:bg-rose-600 dark:text-white ring-1 ring-rose-500/50"
                          : "bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700 hover:text-slate-900 dark:hover:text-slate-100"
                      }`}
                    >
                      {formatViCurrency(amt)}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="bg-slate-50 dark:bg-slate-800/70 rounded-xl border border-slate-200 dark:border-slate-700/80">
              <FormRow label="Ngày đề nghị">
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => {
                    setStartDate(e.target.value);
                    setEndDate(e.target.value);
                  }}
                  className="w-36 min-h-[44px] px-2.5 py-1.5 rounded-lg border-2 border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 text-sm font-semibold focus:outline-none focus:border-emerald-600"
                />
              </FormRow>
            </div>
          </div>
        ) : (
          <div className="space-y-3.5">
            {/* Sub-control cho Giải trình Bổ sung công */}
            {isCompensation && (
              <div>
                <label className="block text-sm font-semibold text-slate-800 dark:text-slate-100 mb-2">
                  Tình huống cần giải trình
                </label>
                <div
                  data-filter-group="correction-modes"
                  className="grid grid-cols-2 gap-2 p-1.5 rounded-xl bg-slate-100 border border-slate-200/80 dark:bg-slate-950 dark:border-slate-800"
                >
                  {CORRECTION_MODES.map((m) => {
                    const active = correctionMode === m.value;
                    return (
                      <button
                        key={m.value}
                        type="button"
                        data-active={active ? "true" : "false"}
                        onClick={() => {
                          setErrorMessage("");
                          setCorrectionMode(m.value);
                        }}
                        className={`min-h-[60px] p-2.5 rounded-xl border-2 text-left transition active:scale-[0.98] cursor-pointer ${
                          active
                            ? "bg-[#E11D48] text-white border-[#BE123C] shadow-sm dark:bg-rose-600 dark:text-white ring-1 ring-rose-500/50"
                            : "bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                        }`}
                      >
                        <div className="text-xs font-bold leading-snug whitespace-normal break-words">{m.label}</div>
                        <div
                          className={`text-xs mt-0.5 leading-snug whitespace-normal break-words ${
                            active ? "text-rose-100" : "text-slate-500 dark:text-slate-400"
                          }`}
                        >
                          {m.desc}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Sub-control cho Tăng ca OT */}
            {isOt && (
              <div className="space-y-2">
                <div className="bg-slate-50 dark:bg-slate-800/70 rounded-xl border border-slate-200 dark:border-slate-700/80">
                  <FormRow label="Số giờ tăng ca dự kiến" description="Đơn giá 1.5x ngày thường • 2.0x CN • 3.0x Lễ">
                    <input
                      type="number"
                      min={0.5}
                      max={12}
                      step={0.5}
                      value={otHours}
                      onChange={(e) => applyOtHoursSync(e.target.value)}
                      className="w-24 min-h-[44px] px-2.5 py-1.5 rounded-lg border-2 border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 text-sm font-bold text-center focus:outline-none focus:border-violet-600"
                    />
                  </FormRow>
                </div>
                <div
                  data-filter-group="quick-ot-hours"
                  className="grid grid-cols-4 gap-2 p-1.5 rounded-xl bg-slate-100 border border-slate-200/80 dark:bg-slate-950 dark:border-slate-800"
                >
                  {[2, 3, 4, 8].map((h) => {
                    const active = Number(otHours) === h;
                    return (
                      <button
                        key={h}
                        type="button"
                        data-active={active ? "true" : "false"}
                        onClick={() => applyOtHoursSync(h)}
                        className={`min-h-[44px] px-2 py-2 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                          active
                            ? "bg-[#E11D48] text-white border-[#BE123C] shadow-sm dark:bg-rose-600 dark:text-white ring-1 ring-rose-500/50"
                            : "bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700 hover:text-slate-900 dark:hover:text-slate-100"
                        }`}
                      >
                        {h} giờ
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Chọn nhanh Ca sáng / Ca chiều / Cả ngày / Tùy chỉnh giờ phút */}
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <label className="text-xs font-extrabold uppercase tracking-wide text-slate-600 dark:text-slate-300">
                  Chọn nhanh khung giờ ca
                </label>
                <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                  Ca chuẩn: {shiftConfig.work_start} – {shiftConfig.work_end}
                </span>
              </div>
              <div
                data-testid="request-shift-presets"
                className="grid grid-cols-2 sm:grid-cols-4 gap-2 p-1.5 rounded-2xl bg-[#F0F3FF] dark:bg-slate-950 border border-slate-200/80 dark:border-slate-800"
              >
                {[
                  {
                    key: "MORNING",
                    label: "Ca sáng",
                    sub: `${shiftConfig.work_start}–${shiftConfig.lunch_start}`
                  },
                  {
                    key: "AFTERNOON",
                    label: "Ca chiều",
                    sub: `${shiftConfig.lunch_end}–${shiftConfig.work_end}`
                  },
                  {
                    key: "FULL_DAY",
                    label: "Cả ngày",
                    sub: `${shiftConfig.work_start}–${shiftConfig.work_end}`
                  },
                  {
                    key: "CUSTOM",
                    label: "Tùy chỉnh giờ phút",
                    sub: "Tự chọn giờ"
                  }
                ].map((preset) => {
                  const active = shiftScope === preset.key;
                  return (
                    <button
                      key={preset.key}
                      type="button"
                      data-testid={`shift-preset-${preset.key}`}
                      data-active={active ? "true" : "false"}
                      onClick={() => applyShiftPreset(preset.key)}
                      className={`min-h-[48px] px-2.5 py-2 rounded-xl border text-center transition cursor-pointer flex flex-col items-center justify-center ${
                        active
                          ? "bg-[#E11D48] text-white border-[#BE123C] shadow-xs dark:bg-rose-600 dark:border-rose-400"
                          : "bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:border-rose-300"
                      }`}
                    >
                      <span className="text-xs font-extrabold leading-snug whitespace-normal break-words">
                        {preset.label}
                      </span>
                      <span
                        className={`text-[11px] font-mono leading-snug ${
                          active ? "text-rose-100" : "text-slate-500 dark:text-slate-400"
                        }`}
                      >
                        {preset.sub}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Khối 1: Từ thời điểm (Ngày + Giờ) */}
            <div className="p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/75 border border-slate-200 dark:border-slate-700 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-extrabold text-[#111C2D] dark:text-white whitespace-normal break-words">
                  {isCompensation && needsCheckIn
                    ? "Từ thời điểm (Giờ vào thực tế)"
                    : "Từ thời điểm"}
                </span>
                <span
                  data-testid="req-start-badge"
                  className="px-2.5 py-1 rounded-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-600 text-xs font-mono font-extrabold text-[#0051CA] dark:text-blue-300 whitespace-normal break-words"
                >
                  {formatVnDateDisplay(startDate)} - {startTime || "--:--"}
                </span>
              </div>

              <div className="grid grid-cols-1 min-[340px]:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] font-bold text-slate-500 dark:text-slate-400 mb-1">
                    Ngày bắt đầu
                  </label>
                  <input
                    type="date"
                    data-testid="req-start-date-input"
                    value={startDate}
                    onChange={(e) => {
                      const nextStart = e.target.value;
                      const wasSameDay = startDate === endDate;
                      setErrorMessage("");
                      setStartDate(nextStart);
                      if (endDate < nextStart || wasSameDay || shiftScope === "MORNING" || shiftScope === "AFTERNOON") {
                        setEndDate(nextStart);
                      }
                    }}
                    className="w-full min-h-[44px] px-3 py-2 rounded-xl border-2 border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-[#111C2D] dark:text-slate-100 text-sm font-bold focus:outline-none focus:border-[#E11D48] dark:focus:border-rose-400"
                    required
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-500 dark:text-slate-400 mb-1">
                    Giờ : Phút bắt đầu
                  </label>
                  <input
                    type="time"
                    data-testid="req-start-time-input"
                    value={startTime}
                    onChange={(e) => handleManualTimeChange("start", e.target.value)}
                    className="w-full min-h-[44px] px-3 py-2 rounded-xl border-2 border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-[#111C2D] dark:text-slate-100 text-sm font-bold focus:outline-none focus:border-[#E11D48] dark:focus:border-rose-400"
                    required
                  />
                </div>
              </div>
            </div>

            {/* Khối 2: Đến thời điểm (Ngày + Giờ) */}
            <div className="p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/75 border border-slate-200 dark:border-slate-700 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-extrabold text-[#111C2D] dark:text-white whitespace-normal break-words">
                  {isCompensation && needsCheckOut
                    ? "Đến thời điểm (Giờ ra thực tế)"
                    : "Đến thời điểm"}
                </span>
                <span
                  data-testid="req-end-badge"
                  className="px-2.5 py-1 rounded-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-600 text-xs font-mono font-extrabold text-[#E11D48] dark:text-rose-300 whitespace-normal break-words"
                >
                  {formatVnDateDisplay(endDate)} - {endTime || "--:--"}
                </span>
              </div>

              <div className="grid grid-cols-1 min-[340px]:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] font-bold text-slate-500 dark:text-slate-400 mb-1">
                    Ngày kết thúc
                  </label>
                  <input
                    type="date"
                    data-testid="req-end-date-input"
                    value={endDate}
                    min={startDate}
                    onChange={(e) => {
                      setErrorMessage("");
                      setEndDate(e.target.value);
                    }}
                    className="w-full min-h-[44px] px-3 py-2 rounded-xl border-2 border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-[#111C2D] dark:text-slate-100 text-sm font-bold focus:outline-none focus:border-[#E11D48] dark:focus:border-rose-400"
                    required
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-500 dark:text-slate-400 mb-1">
                    Giờ : Phút kết thúc
                  </label>
                  <input
                    type="time"
                    data-testid="req-end-time-input"
                    value={endTime}
                    onChange={(e) => handleManualTimeChange("end", e.target.value)}
                    className="w-full min-h-[44px] px-3 py-2 rounded-xl border-2 border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-[#111C2D] dark:text-slate-100 text-sm font-bold focus:outline-none focus:border-[#E11D48] dark:focus:border-rose-400"
                    required
                  />
                </div>
              </div>
            </div>

            {/* BANNER THÔNG MINH: TỰ LOẠI TRỪ NGÀY LỄ */}
            {!isOt && !isCompensation && !isLateEarly && analysis.holidaysEncountered.length > 0 && (
              <div className="p-4 rounded-2xl bg-amber-50 dark:bg-amber-950/60 border-2 border-amber-300 dark:border-amber-700/80 text-amber-950 dark:text-amber-200 text-xs space-y-2">
                <div className="flex items-center gap-2 font-bold text-sm text-amber-900 dark:text-amber-200">
                  <Gift size={18} className="shrink-0" />
                  <span>Khoảng ngày này trùng với Ngày Lễ quy định</span>
                </div>
                <ul className="list-disc list-inside text-xs text-amber-900 dark:text-amber-200 font-medium space-y-1">
                  {analysis.holidaysEncountered.map((h, i) => (
                    <li key={i}>
                      Ngày <span className="font-bold">{formatVnDateDisplay(h.date)}</span>: {h.name} (Miễn trừ phép)
                    </li>
                  ))}
                </ul>
                <p className="text-xs text-amber-800 dark:text-amber-300 leading-relaxed">
                  Theo Điều 112 BLLĐ, ngày nghỉ lễ được hưởng nguyên lương, không trừ vào lượt phép tháng.
                </p>
              </div>
            )}

            {/* BANNER GỢI Ý NGÀY CẦU NỐI */}
            {!isOt && !isCompensation && !isLateEarly && analysis.bridgeSuggestions.length > 0 && (
              <div className="p-3.5 rounded-2xl bg-indigo-50 dark:bg-indigo-950/60 border-2 border-indigo-200 dark:border-indigo-700/80 text-indigo-950 dark:text-indigo-200 text-xs flex items-start gap-2.5">
                <Sparkles size={18} className="text-indigo-600 dark:text-indigo-300 shrink-0 mt-0.5" />
                <div className="leading-relaxed">
                  <span className="font-bold text-sm block mb-0.5">Gợi ý kỳ nghỉ liền kề</span>
                  <span className="text-xs text-indigo-900 dark:text-indigo-200">
                    {analysis.bridgeSuggestions[0].message} Bạn có thể sắp xếp công việc để có kỳ nghỉ dài.
                  </span>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Smart Media: Đính kèm ảnh minh chứng */}
        {supportsEvidenceAttachment && (
          <div
            data-testid="smart-media-evidence-box"
            className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700/80 space-y-2"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                Ảnh minh chứng / Giấy tờ đính kèm (tùy chọn)
              </span>
              {evidenceImage && (
                <button
                  type="button"
                  onClick={() => {
                    setEvidenceImage("");
                    setEvidenceMeta({ mime: "", filename: "" });
                    setMediaUploadStatus(null);
                  }}
                  className="text-xs font-semibold text-rose-600 dark:text-rose-300 flex items-center gap-1 px-2 py-1 rounded-lg bg-rose-50 dark:bg-rose-950/60 hover:bg-rose-100 dark:hover:bg-rose-900/60 cursor-pointer"
                >
                  <Trash2 size={13} />
                  <span>Xóa tệp</span>
                </button>
              )}
            </div>

            {isUploadingMedia ? (
              <div className="py-3 flex items-center justify-center gap-2 text-xs font-semibold text-slate-600 dark:text-slate-300">
                <Loader2 className="w-4 h-4 animate-spin text-[#E11D48]" />
                <span>Đang kiểm tra &amp; tải tệp minh chứng an toàn...</span>
              </div>
            ) : evidenceImage ? (
              <SecureMediaPreview
                src={evidenceImage}
                alt="Tài liệu minh chứng đơn từ"
                mimeType={evidenceMeta.mime}
                filename={evidenceMeta.filename}
                className="w-full max-h-40 object-cover rounded-xl border border-slate-300 dark:border-slate-600"
              />
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <AppButton
                  type="button"
                  variant="secondary"
                  icon={Camera}
                  onClick={() => handlePickEvidenceSdk(["camera"])}
                  className="text-xs font-semibold"
                >
                  Chụp ảnh Camera
                </AppButton>
                <AppButton
                  type="button"
                  variant="secondary"
                  icon={ImageIcon}
                  onClick={() => handlePickEvidenceSdk(["album"])}
                  className="text-xs font-semibold"
                >
                  Chọn từ thư viện
                </AppButton>
              </div>
            )}

            {mediaUploadStatus?.message && (
              <div
                className={`p-2.5 rounded-xl text-xs border space-y-1.5 ${
                  mediaUploadStatus.state === "success"
                    ? "bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 font-semibold"
                    : "bg-amber-50 dark:bg-amber-950/50 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200"
                }`}
              >
                <p>{mediaUploadStatus.message}</p>
                {mediaUploadStatus.canOpenSettings && isZaloMiniAppRuntime() && (
                  <button
                    type="button"
                    onClick={() => openZaloPermissionSettings()}
                    className="inline-flex items-center gap-1 font-bold underline text-[#0051CA] dark:text-blue-300 cursor-pointer"
                  >
                    <Settings size={12} />
                    <span>Mở cài đặt quyền Zalo</span>
                  </button>
                )}
              </div>
            )}

            <input
              ref={proofInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,application/pdf"
              onChange={handlePickEvidence}
              className="hidden"
            />
          </div>
        )}

        {/* Lý do */}
        <div>
          <label className="block text-sm font-semibold text-slate-800 dark:text-slate-100 mb-1.5">
            Lý do cụ thể <span className="text-rose-600 dark:text-rose-400">*</span>
          </label>
          <textarea
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={
              isSalaryAdvance
                ? "Ghi rõ lý do cần tạm ứng lương..."
                : isLateEarly
                  ? "Ví dụ: Đưa con đi khám / Xe hỏng trên đường đi làm..."
                  : "Ghi rõ lý do xin nghỉ, bổ sung công hoặc công việc tăng ca để quản lý xét duyệt..."
            }
            className="w-full px-3.5 py-2.5 rounded-xl border-2 border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:border-[#E11D48] dark:focus:border-rose-400 leading-relaxed"
          />
        </div>

        {/* Live Summary Card ngay trên nút Submit */}
        {!isSalaryAdvance && (
          <div
            data-testid="request-time-summary-card"
            className={`p-3.5 rounded-2xl border space-y-2 text-xs sm:text-sm ${
              isTimeRangeInvalid
                ? "bg-rose-50 dark:bg-rose-950/50 border-rose-300 dark:border-rose-700 text-rose-900 dark:text-rose-200"
                : "bg-[#F0F3FF] dark:bg-slate-800/90 border-slate-200/90 dark:border-slate-700 text-[#111C2D] dark:text-slate-100"
            }`}
          >
            {isTimeRangeInvalid ? (
              <div className="font-bold flex items-start gap-2 whitespace-normal break-words">
                <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-300 shrink-0 mt-0.5" />
                <span>Thời điểm kết thúc phải sau thời điểm bắt đầu.</span>
              </div>
            ) : (
              <div className="font-extrabold leading-relaxed whitespace-normal break-words">
                Tổng thời gian:{" "}
                <span className="text-[#E11D48] dark:text-rose-300">
                  {summaryUnitsLabel || "0 giờ"}
                </span>{" "}
                — Từ {startVnLabel} đến {endVnLabel}
              </div>
            )}

            {(timeSummary.holidaysCount > 0 || timeSummary.sundaysCount > 0) && (
              <div className="flex flex-wrap gap-2 text-xs font-semibold">
                {timeSummary.holidaysCount > 0 && (
                  <span className="px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-200">
                    Miễn trừ {timeSummary.holidaysCount} ngày lễ
                  </span>
                )}
                {timeSummary.sundaysCount > 0 && (
                  <span className="px-2 py-0.5 rounded-full bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200">
                    Trừ {timeSummary.sundaysCount} Chủ nhật
                  </span>
                )}
              </div>
            )}

            {requestType === "P" && (
              <div className="pt-1 space-y-2 border-t border-dashed border-slate-300/80 dark:border-slate-700">
                <p className="text-xs text-slate-600 dark:text-slate-300 font-medium">
                  Phép có lương Tháng {selMonth}/{selYear} còn lại:{" "}
                  <span className="font-bold text-slate-900 dark:text-white">
                    {availableLeaveDays}/{monthlyQuotaLimit} lượt
                  </span>
                </p>
                {isExceedingBalance && (
                  <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-300 dark:border-rose-700 space-y-2">
                    <p className="text-xs text-rose-700 dark:text-rose-200 font-semibold leading-relaxed whitespace-normal break-words">
                      {isOutOfLeave
                        ? `Bạn đã dùng hết ${monthlyQuotaLimit} lượt nghỉ có lương trong tháng ${selMonth}/${selYear}. Vui lòng chọn Nghỉ không lương nếu cần nghỉ thêm.`
                        : `Định mức nghỉ có lương tối đa ${monthlyQuotaLimit} lượt/tháng (${selMonth}/${selYear}). Số công xin nghỉ vượt quá lượt còn lại (${availableLeaveDays}).`}
                    </p>
                    <button
                      type="button"
                      onClick={() => handleSelectRequestType("KP")}
                      className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-slate-950 font-semibold text-xs cursor-pointer transition whitespace-normal break-words"
                    >
                      Chuyển sang Nghỉ Không Lương (KP)
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </form>
    </AppModal>
  );
}
