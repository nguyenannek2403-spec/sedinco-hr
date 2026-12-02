import { sanitizeFormula, formatCsvCellRFC4180 } from "./api";
import { formatViCurrency, formatViNumber, formatViWorkday } from "./viNumberFormat";
import { getMonthlyStandardWorkdays } from "./workdayUtils";

/**
 * Định dạng tiền tệ VNĐ có giữ nguyên dấu âm (-150.000 đ) để tránh mất dấu hoặc chặn về 0.
 */
export function formatSignedCurrency(amount, { showPlus = false, showUnit = true } = {}) {
  const n = Number(amount);
  const safe = Number.isFinite(n) ? Math.round(n) : 0;
  const normalized = Object.is(safe, -0) ? 0 : safe;
  if (normalized < 0) {
    return `-${formatViCurrency(Math.abs(normalized), showUnit)}`;
  }
  if (normalized > 0 && showPlus) {
    return `+${formatViCurrency(normalized, showUnit)}`;
  }
  return formatViCurrency(normalized, showUnit);
}

/**
 * Chuẩn hóa số liệu công & thu nhập chi tiết 1 ngày (hỗ trợ net_day_income âm).
 */
export function resolveDailyFinancials(log = null, unitDailyWage = 0, fallbackCredit = 0) {
  const durStatus = String(log?.duration_status || "").trim().toUpperCase();
  const status = String(log?.status || "").trim().toUpperCase();

  let rawEarned =
    log && log.earned_units !== undefined && log.earned_units !== null
      ? Number(log.earned_units)
      : log && log.work_credit !== undefined && log.work_credit !== null
      ? Number(log.work_credit)
      : Number(fallbackCredit ?? 0);
  if (!Number.isFinite(rawEarned)) rawEarned = 0;

  if (durStatus === "WORKING_IN_PROGRESS" || status === "WORKING") {
    rawEarned = 0;
  } else if (durStatus === "FORGOT_CHECKOUT_AFTERNOON" && !(Number(log?.paid_leave_units) > 0)) {
    rawEarned = 0;
  } else if (durStatus === "FORGOT_CHECKOUT_MORNING" && !(Number(log?.paid_leave_units) > 0)) {
    rawEarned = 0.5;
  }

  const standardDayWage =
    log && log.standard_day_wage !== undefined && log.standard_day_wage !== null
      ? Number(log.standard_day_wage) || 0
      : Number(unitDailyWage) || 0;

  const hasExplicitGross =
    (log && log.gross_day_wage !== undefined && log.gross_day_wage !== null) ||
    (log && log.daily_base_amount !== undefined && log.daily_base_amount !== null);
  const grossDayWage = hasExplicitGross
    ? Number(log.gross_day_wage ?? log.daily_base_amount) || 0
    : rawEarned > 0 && standardDayWage > 0
    ? Math.round(standardDayWage * rawEarned)
    : 0;

  const halfDayDeduction =
    log && log.half_day_deduction !== undefined && log.half_day_deduction !== null
      ? Math.max(0, Number(log.half_day_deduction) || 0)
      : rawEarned === 0.5 && standardDayWage > 0
      ? Math.max(0, Math.round(standardDayWage - grossDayWage))
      : 0;

  const isAdminAdjustedFull = durStatus === "ADMIN_ADJUSTED_FULL";
  const lateMinutes = isAdminAdjustedFull ? 0 : Math.max(0, Math.round(Number(log?.late_minutes) || 0));
  const earlyMinutes = isAdminAdjustedFull
    ? 0
    : Math.max(0, Math.round(Number(log?.early_minutes ?? log?.early_leave_minutes) || 0));

  const earlyPenaltyAmount = Math.max(0, Number(log?.early_penalty_amount) || 0);
  const hasExplicitLatePenalty = log && log.late_penalty_amount !== undefined && log.late_penalty_amount !== null;
  const latePenaltyAmount = hasExplicitLatePenalty
    ? Math.max(0, Number(log.late_penalty_amount) || 0)
    : Math.max(0, (Number(log?.daily_penalty_amount) || 0) - earlyPenaltyAmount);
  const totalPenaltyAmount =
    log && log.daily_penalty_amount !== undefined && log.daily_penalty_amount !== null
      ? Math.max(Number(log.daily_penalty_amount) || 0, latePenaltyAmount + earlyPenaltyAmount)
      : latePenaltyAmount + earlyPenaltyAmount;

  const dailyHolidayAmount = Number(log?.daily_holiday_amount) || 0;
  const dailyOtAmount = Number(log?.daily_ot_amount) || 0;

  const rawNet =
    log && log.net_day_income !== undefined && log.net_day_income !== null
      ? Number(log.net_day_income)
      : log && log.daily_earned_amount !== undefined && log.daily_earned_amount !== null
      ? Number(log.daily_earned_amount)
      : grossDayWage + dailyHolidayAmount + dailyOtAmount - totalPenaltyAmount;
  const netDayIncome = Number.isFinite(rawNet) ? Math.round(rawNet) : 0;

  const linkedRequests = Array.isArray(log?.linked_requests) ? log.linked_requests.filter(Boolean) : [];

  return {
    earnedUnits: rawEarned,
    standardDayWage,
    grossDayWage,
    halfDayDeduction,
    lateMinutes,
    earlyMinutes,
    latePenaltyAmount,
    earlyPenaltyAmount,
    totalPenaltyAmount,
    dailyHolidayAmount,
    dailyOtAmount,
    netDayIncome,
    linkedRequests
  };
}

export function buildHolidayWorkSummaryLabel(slip) {
  const breakdown = Array.isArray(slip?.holidayWorkBreakdown) ? slip.holidayWorkBreakdown : [];
  const multLabels = Array.from(
    new Set(
      breakdown
        .map((b) => b?.multiplier_label || (b?.multiplier ? `x${formatViNumber(b.multiplier, 2)}` : ""))
        .filter(Boolean)
    )
  );
  if (multLabels.length > 0) {
    return `Đi làm ngày lễ (${multLabels.join(" • ")})`;
  }
  return "Đi làm ngày lễ";
}

export const ALLOWANCE_DEFS = [
  { key: "an_trua", alt: "an_ca", label: "Phụ cấp ăn trưa" },
  { key: "xang_xe", alt: "xang", label: "Phụ cấp xăng xe" },
  { key: "nha_o", alt: "doc_hai", label: "Phụ cấp nhà ở" },
  { key: "thuong_htcv", label: "Thưởng hoàn thành công việc" },
  { key: "trach_nhiem", label: "Phụ cấp trách nhiệm" },
  { key: "tiep_khach", alt: "dien_thoai", label: "Phụ cấp điện thoại / tiếp khách" }
];

const VI_WEEKDAYS = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"];
const VI_WEEKDAYS_FULL = [
  "Chủ nhật",
  "Thứ Hai",
  "Thứ Ba",
  "Thứ Tư",
  "Thứ Năm",
  "Thứ Sáu",
  "Thứ Bảy"
];

export function formatDayWithWeekday(isoStr, fallbackLabel = "") {
  if (fallbackLabel) return fallbackLabel;
  const clean = String(isoStr || "").trim().slice(0, 10);
  const m = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return clean || "--/--";
  const y = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  const d = parseInt(m[3], 10);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  const wd = VI_WEEKDAYS[dt.getUTCDay()] || "";
  return `${String(d).padStart(2, "0")}/${String(mo).padStart(2, "0")} (${wd})`;
}

export function formatFullDateWithWeekday(isoStr) {
  const clean = String(isoStr || "").trim().slice(0, 10);
  const m = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return { ddmmyyyy: clean || "--/--/----", weekdayFull: "" };
  const y = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  const d = parseInt(m[3], 10);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  const weekdayFull = VI_WEEKDAYS_FULL[dt.getUTCDay()] || "";
  return {
    ddmmyyyy: `${String(d).padStart(2, "0")}/${String(mo).padStart(2, "0")}/${y}`,
    weekdayFull
  };
}

export function resolveDailyStatusLabelVi({ log = null, credit = 0, isSunday = false, isFutureOrTodayEmpty = false } = {}) {
  if (log?.status_label_vi) return String(log.status_label_vi);
  if (log?.shift_label) return String(log.shift_label);
  if (!log) {
    if (isSunday) return "Chủ nhật";
    return isFutureOrTodayEmpty ? "Chưa phát sinh" : "Nghỉ không lương";
  }
  const dur = String(log.duration_status || "").trim().toUpperCase();
  const st = String(log.status || "").trim().toUpperCase();
  if (st === "WORKING" || dur === "WORKING_IN_PROGRESS") return "Đang làm việc";
  if (dur === "FORGOT_CHECKOUT_MORNING") return "Quên chấm công ra";
  if (dur === "FORGOT_CHECKOUT_AFTERNOON") return "Quên chấm công ra ca chiều";
  if (dur === "INVALID_SHORT_DURATION") return "Chưa đủ công";
  if (st === "L" || st === "HOLIDAY") return "Nghỉ lễ hưởng lương";
  if (st === "P" || st === "PAID_LEAVE") return "Nghỉ phép có lương";
  if (["KL", "KP", "V", "ABSENT", "0"].includes(st)) return isSunday ? "Chủ nhật" : "Nghỉ không lương";
  if (st === "OT") {
    if (credit >= 1) return "Đủ 1 công";
    if (credit === 0.5) return "Làm nửa công (0,5)";
    return isSunday ? "Chủ nhật" : "Tăng ca OT";
  }
  if (st === "1/OT" || st === "1" || st === "FULL" || st === "PRESENT" || credit >= 1) return "Đủ 1 công";
  if (st === "0.5" || st === "HALF" || credit === 0.5) return "Làm nửa công (0,5)";
  return isSunday ? "Chủ nhật" : "Nghỉ không lương";
}

export function getPositiveAllowances(slip) {
  if (!slip) return [];
  if (Array.isArray(slip.allowances)) {
    return slip.allowances
      .map((a, idx) => ({
        key: a.key || a.id || `alw_${idx + 1}`,
        label: a.label || a.name || `Phụ cấp ${idx + 1}`,
        name: a.name || a.label || `Phụ cấp ${idx + 1}`,
        amount: Number(a.amount) || 0
      }))
      .filter((a) => a.amount > 0);
  }
  const b = slip.allowances_breakdown || {};
  return ALLOWANCE_DEFS.map((def) => ({
    key: def.key,
    label: def.label,
    name: def.label,
    amount: Number(b[def.key] ?? (def.alt ? b[def.alt] : 0)) || 0
  })).filter((a) => a.amount > 0);
}

export function resolveLogNote(log) {
  if (!log) return "";
  if (log.attendance_note && String(log.attendance_note).trim()) {
    return String(log.attendance_note).trim();
  }
  const late = Math.max(0, Math.round(Number(log.late_minutes) || 0));
  const early = Math.max(0, Math.round(Number(log.early_minutes ?? log.early_leave_minutes) || 0));
  const st = String(log.status || "").toUpperCase();
  const durStatus = String(log.duration_status || "").trim().toUpperCase();
  if (durStatus === "AUTO_ACCOUNTANT") {
    return "Tự động tính công Kế toán (1 công)";
  }
  if (durStatus === "WORKING_IN_PROGRESS" || st === "WORKING") {
    return "Đang trong ca làm việc (chưa chấm công ra)";
  }
  const isAdminAdjustedFull = durStatus === "ADMIN_ADJUSTED_FULL";
  if (isAdminAdjustedFull && late === 0 && early === 0) {
    if (st === "P") return "Nghỉ phép hưởng lương (P)";
    if (st === "L") return "Nghỉ lễ hưởng lương (L)";
    return "Đúng giờ • Đủ công";
  }
  const parts = [];
  if (durStatus === "FORGOT_CHECKOUT_MORNING") {
    parts.push("Quên chấm công ra — Tính nửa công ca sáng (0,5 công)");
  } else if (durStatus === "FORGOT_CHECKOUT_AFTERNOON") {
    parts.push("Quên chấm công ra ca chiều — Chưa đủ công (0 công)");
  } else if (durStatus === "INVALID_SHORT_DURATION") {
    parts.push("Thời gian làm việc quá ngắn — Chưa đủ công");
  }
  if (late > 0) parts.push(`Vào muộn ${late} phút`);
  if (early > 0) parts.push(`Ra sớm ${early} phút`);
  if (parts.length > 0) return parts.join(" • ");
  if (st === "P") return "Nghỉ phép hưởng lương (P)";
  if (st === "L") return "Nghỉ lễ hưởng lương (L)";
  if (log.check_in_time && !log.check_out_time) return "Chưa chấm công ra (Quên check-out)";
  if (st === "0" || st === "KP" || st === "V") return "Không tính công";
  return "Đúng giờ • Đủ công";
}

export function getNoteBadgeClass(noteText) {
  const lower = String(noteText || "").toLowerCase();
  if (
    lower.includes("0 công") ||
    lower.includes("không tính công") ||
    lower.includes("không lương") ||
    lower.includes("vắng") ||
    lower.includes("chưa đủ")
  ) {
    return "bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800/70";
  }
  if (
    lower.includes("vào muộn") ||
    lower.includes("ra sớm") ||
    lower.includes("quên check-out") ||
    lower.includes("quên chấm công") ||
    lower.includes("quá ngắn") ||
    lower.includes("đang trong ca")
  ) {
    return "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/70";
  }
  if (lower.includes("nghỉ phép") || lower.includes("nghỉ lễ") || lower.includes("ngày lễ")) {
    return "bg-purple-50 text-purple-800 border-purple-200 dark:bg-purple-950/60 dark:text-purple-200 dark:border-purple-800/70";
  }
  return "bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70";
}

export function buildSingleSlipCsv({
  item,
  maNv,
  thang,
  nam,
  confirmStatus,
  positiveAllowances = [],
  totalPositiveAllowance = 0,
  showAllowancesBlock = false,
  dailyRows = []
}) {
  const rows = [
    ["PHIẾU LƯƠNG & BẢNG CÔNG ĐIỆN TỬ SEDINCO", `Kỳ lương: Tháng ${thang}/${nam}`],
    ["Mã nhân viên", sanitizeFormula(maNv)],
    ["Họ và tên", sanitizeFormula(item.ho_ten || "")],
    ["Chức danh", sanitizeFormula(item.chuc_danh || "Nhân viên")],
    ["Ngày công thực tế", `${item.totalWorkDays || 0} / ${item.standardWorkDays || item.standardDays || getMonthlyStandardWorkdays(thang, nam)}`],
    ["Lương cơ bản HĐ", Number(item.baseSalary || 0)],
    ["Lương theo ngày công", Number(item.salaryByWork || 0)],
    ...(showAllowancesBlock
      ? [
          ["Tổng phụ cấp", Number(totalPositiveAllowance || 0)],
          ...positiveAllowances.map((a) => [a.label, a.amount])
        ]
      : []),
    ...(Number(item.holidayWorkAmount || 0) > 0
      ? [[buildHolidayWorkSummaryLabel(item), Number(item.holidayWorkAmount || 0)]]
      : []),
    ["Lương tăng ca (OT)", Number(item.otAmount || 0)],
    ["Thưởng thêm", Number(item.bonusAmount || 0)],
    ["Khấu trừ BHXH", -Number(item.totalInsurance || item.insuranceDeduction || 0)],
    ["Phạt đi muộn", -Number(item.latePenaltyAmount || 0)],
    ...(Number(item.earlyPenaltyAmount || 0) > 0
      ? [["Phạt về sớm", -Number(item.earlyPenaltyAmount || 0)]]
      : []),
    ["Phạt / Khấu trừ khác", -Number(item.penaltyAmount || 0)],
    ["Trừ tạm ứng lương", -Number(item.advanceDeduction || 0)],
    ["THỰC LĨNH (NET)", Number(item.netSalary || 0)],
    ...(Number(item.carryOverDebt || item.carry_over_debt || 0) > 0
      ? [["Khoản nợ chuyển kỳ lương sau", Number(item.carryOverDebt || item.carry_over_debt || 0)]]
      : []),
    ["Trạng thái xác nhận", confirmStatus],
    [],
    ["BẢNG CÔNG CHI TIẾT TỪNG NGÀY"],
    ["Ngày", "Giờ vào", "Giờ ra", "Ngày công", "Giờ OT", "Trạng thái", "Ghi chú"]
  ];

  for (const r of dailyRows || []) {
    rows.push([
      sanitizeFormula(r.dateLabel || r.iso),
      r.log?.check_in_time ? String(r.log.check_in_time).slice(0, 5) : "--:--",
      r.log?.check_out_time ? String(r.log.check_out_time).slice(0, 5) : "--:--",
      formatViWorkday(r.credit || 0),
      Number(r.otHours || 0),
      sanitizeFormula(r.status || "0"),
      sanitizeFormula(r.note || "")
    ]);
  }

  return "\uFEFF" + rows.map((r) => r.map((c) => formatCsvCellRFC4180(c)).join(",")).join("\r\n");
}
