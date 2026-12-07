import React, { useState, useEffect, useCallback, useMemo } from "react";
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  AlertCircle,
  RefreshCw,
  FilePlus2,
  MapPin,
  FileSpreadsheet,
  CheckCircle2,
  Clock,
  AlertTriangle
} from "lucide-react";
import { safeGet } from "../../utils/api";
import SmartLeaveRequestModal from "../../components/SmartLeaveRequestModal";
import { formatViWorkday, formatViNumber, formatViCurrency } from "../../utils/viNumberFormat";
import {
  formatSignedCurrency,
  resolveDailyFinancials,
  getNoteBadgeClass
} from "../../utils/payslipHelpers";
import { getRequestTypeLabel, getRequestStatusInfo, resolveSafeActorName } from "../../utils/viLabels";
import {
  getMonthlyStandardWorkdays,
  getVietnamTodayIso,
  normalizePureIsoDate,
  resolveHeatmapCellMeta
} from "../../utils/workdayUtils";
import { AppButton, AppModal, StatusBadge, SkeletonList } from "../../components/ui";

const WEEKDAYS = ["T2", "T3", "T4", "T5", "T6", "T7", "CN"];

/**
 * WorkerHistoryTab — Google Stitch "Sedinco Pulse" Screen 3 (Lịch công & Bảng chấm công)
 * - Pill Month Navigator + "Chuẩn: 26 công" badge
 * - 3 KPI Summary Cards in a Row (Tổng công, Đúng giờ, Đi muộn)
 * - Heatmap Card with pulsing red dot header, 7-column grid, perforated cutout divider & 7-item legend
 * - Perforated Daily Attendance Ticket Cards ("Chi tiết ngày công gần nhất") + "Tạo giải trình ->"
 * - Bottom full-width Crimson CTA ("Xem Bảng lương & Bảng công chi tiết")
 */
export default function WorkerHistoryTab({
  currentUser,
  showToast,
  refreshSignal = 0,
  onOpenPayslip = null,
  onOpenPeriodPayslip = null
}) {
  const handleOpenPayslip = onOpenPayslip || onOpenPeriodPayslip;
  const [month, setMonth] = useState(new Date().getMonth() + 1);
  const [year, setYear] = useState(new Date().getFullYear());
  const [logs, setLogs] = useState([]);
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const [selectedDayDetail, setSelectedDayDetail] = useState(null);
  const [correctionModalDate, setCorrectionModalDate] = useState(null);

  const fetchHistory = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await safeGet("/attendance/me", { month, year });
      if (res?.success && res.data) {
        const list = Array.isArray(res.data)
          ? res.data
          : res.data.logs || res.data.days || [];
        setLogs(list);
        setSummary(res.data.summary || null);
      } else {
        setLogs([]);
        setSummary(null);
      }
    } catch (err) {
      setError(err.message || "Không thể tải lịch sử chấm công");
    } finally {
      setLoading(false);
    }
  }, [month, year]);

  useEffect(() => {
    fetchHistory();
  }, [fetchHistory, refreshSignal]);

  const prevMonth = () => {
    if (month === 1) {
      setMonth(12);
      setYear((y) => y - 1);
    } else {
      setMonth((m) => m - 1);
    }
  };

  const nextMonth = () => {
    if (month === 12) {
      setMonth(1);
      setYear((y) => y + 1);
    } else {
      setMonth((m) => m + 1);
    }
  };

  // Xây dựng lưới Heatmap 7 cột (T2 -> CN)
  const calendarCells = useMemo(() => {
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const firstDayJs = new Date(Date.UTC(year, month - 1, 1)).getUTCDay(); // 0 = CN, 1 = T2...
    const leadingEmpty = firstDayJs === 0 ? 6 : firstDayJs - 1;

    const mapByDate = {};
    logs.forEach((item) => {
      const iso = normalizePureIsoDate(item.record_date_iso || item.record_date || item.date);
      if (iso) mapByDate[iso] = item;
    });

    const todayIso = getVietnamTodayIso();
    const cells = [];
    for (let i = 0; i < leadingEmpty; i++) {
      cells.push({ empty: true, key: `empty-${i}` });
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const isoDate = `${year}-${String(month).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      const log = mapByDate[isoDate] || null;
      const isFuture = isoDate > todayIso;
      const isSunday = new Date(Date.UTC(year, month - 1, d)).getUTCDay() === 0;
      const style = resolveHeatmapCellMeta({ log, isoDate, todayIso, isSunday });
      cells.push({
        empty: false,
        key: isoDate,
        dayNum: d,
        isoDate,
        log,
        isToday: isoDate === todayIso,
        isFuture,
        isSunday,
        style
      });
    }
    return cells;
  }, [logs, month, year]);

  const stdDays = getMonthlyStandardWorkdays(month, year);
  const computedEarnedDays = useMemo(
    () =>
      calendarCells.reduce(
        (sum, c) => sum + (c.empty ? 0 : Number(c.style?.credit || 0)),
        0
      ),
    [calendarCells]
  );
  const forgotCheckoutCount = useMemo(
    () =>
      calendarCells.filter((c) => {
        if (c.empty || !c.log) return false;
        const dur = String(c.log.duration_status || "").toUpperCase();
        return (
          dur === "FORGOT_CHECKOUT_MORNING" ||
          dur === "FORGOT_CHECKOUT_AFTERNOON" ||
          Boolean(
            !c.isToday &&
              c.log.check_in_time &&
              !c.log.check_out_time &&
              dur !== "ADMIN_ADJUSTED_FULL" &&
              dur !== "AUTO_ACCOUNTANT"
          )
        );
      }).length,
    [calendarCells]
  );
  const earnedDays =
    summary?.total_work_days !== undefined && summary?.total_work_days !== null
      ? Number(summary.total_work_days) || 0
      : computedEarnedDays;
  const pctEarned = stdDays > 0 ? Math.min(100, Math.round((earnedDays / stdDays) * 100)) : 0;

  return (
    <div className="space-y-4 pb-8">
      {/* STITCH SCREEN 3 — SECTION 1: PILL MONTH NAVIGATOR & STANDARD WORKDAYS BADGE */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-full p-1 shadow-xs">
          <button
            type="button"
            onClick={prevMonth}
            aria-label="Tháng trước"
            className="min-w-[44px] min-h-[44px] p-2 rounded-full hover:bg-[#F0F3FF] dark:hover:bg-slate-800 text-[#111C2D] dark:text-slate-200 flex items-center justify-center cursor-pointer transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <div className="px-3 flex items-center gap-1.5">
            <Calendar className="w-4 h-4 text-[#E11D48] dark:text-rose-400 shrink-0" />
            <span className="text-sm font-extrabold text-[#111C2D] dark:text-white whitespace-nowrap">
              Tháng {month} / {year}
            </span>
          </div>
          <button
            type="button"
            onClick={nextMonth}
            aria-label="Tháng sau"
            className="min-w-[44px] min-h-[44px] p-2 rounded-full hover:bg-[#F0F3FF] dark:hover:bg-slate-800 text-[#111C2D] dark:text-slate-200 flex items-center justify-center cursor-pointer transition-colors"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="px-3 py-1.5 rounded-full bg-[#FFE4E6] dark:bg-rose-950/70 border border-rose-200/80 dark:border-rose-800/60 text-xs font-extrabold text-[#B80035] dark:text-rose-300">
            Chuẩn: {formatViWorkday(stdDays)} công
          </span>
          <AppButton
            variant="secondary"
            icon={RefreshCw}
            loading={loading}
            onClick={fetchHistory}
            aria-label="Làm mới lịch công"
            className="min-w-[44px] px-2.5 py-1.5 rounded-full"
          />
        </div>
      </div>

      {/* STITCH SCREEN 3 — SECTION 2: 3 KPI SUMMARY CARDS IN A ROW */}
      {error && (
        <div className="p-3.5 rounded-2xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-xs sm:text-sm font-bold flex flex-wrap items-center justify-between gap-2">
          <span>{error}</span>
          <AppButton variant="danger" size="compact" onClick={fetchHistory}>
            Thử lại
          </AppButton>
        </div>
      )}

      {summary && (
        <div className="grid grid-cols-3 gap-2.5">
          {/* Card 1: Tổng công */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-3 shadow-xs flex flex-col justify-between">
            <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">Tổng công</span>
            <div className="my-1 flex flex-wrap items-baseline gap-1 font-mono">
              <span className="text-xl font-black text-[#111C2D] dark:text-white">
                {formatViWorkday(earnedDays)}
              </span>
              <span
                data-testid="worker-history-std-days"
                className="text-xs font-bold text-slate-500 dark:text-slate-400"
              >
                / {formatViWorkday(stdDays)} ngày chuẩn
              </span>
            </div>
            <div className="inline-flex items-center gap-1 text-xs font-bold text-emerald-700 dark:text-emerald-300">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              <span>Đạt {pctEarned}%</span>
            </div>
          </div>

          {/* Card 2: Đúng giờ */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-3 shadow-xs flex flex-col justify-between">
            <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">Đúng giờ</span>
            <div className="my-1 flex items-baseline gap-1 font-mono">
              <span className="text-xl font-black text-[#111C2D] dark:text-white">
                {formatViNumber(summary.on_time_count || 0, 0)}
              </span>
              <span className="text-xs font-bold text-slate-500 dark:text-slate-400">ngày</span>
            </div>
            <div className="inline-flex items-center gap-1 text-xs font-bold text-[#0051CA] dark:text-blue-300">
              <Clock className="w-3.5 h-3.5 shrink-0" />
              <span>OT: {formatViNumber(summary.total_ot_hours || 0)}h</span>
            </div>
          </div>

          {/* Card 3: Đi muộn */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-3 shadow-xs flex flex-col justify-between">
            <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">Đi muộn</span>
            <div className="my-1 flex items-baseline gap-1 font-mono">
              <span className="text-xl font-black text-[#E11D48] dark:text-rose-400">
                {formatViNumber(summary.late_count || 0, 0)}
              </span>
              <span className="text-xs font-bold text-slate-500 dark:text-slate-400">lần</span>
            </div>
            <div className="inline-flex items-center gap-1 text-xs font-bold text-amber-700 dark:text-amber-300">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>{formatViNumber(summary.total_late_minutes || 0, 0)} phút</span>
            </div>
          </div>
        </div>
      )}

      {/* STITCH SCREEN 3 — SECTION 3: CALENDAR GRID HEATMAP (7 CỘT T2 -> CN) */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-4 shadow-sm space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-full bg-[#E11D48] shrink-0" />
            <h3 className="text-sm font-extrabold text-[#111C2D] dark:text-white tracking-tight">
              Bản đồ chấm công (Heatmap)
            </h3>
          </div>
          <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
            Chạm ô ngày để bù công
          </span>
        </div>

        {/* Header Thứ */}
        <div className="grid grid-cols-7 gap-1.5 text-center text-xs font-extrabold text-slate-500 dark:text-slate-300">
          {WEEKDAYS.map((w) => (
            <div
              key={w}
              className={`py-1 ${w === "CN" ? "text-[#E11D48] dark:text-rose-400" : ""}`}
            >
              {w}
            </div>
          ))}
        </div>

        {/* Lưới Ngày */}
        {loading ? (
          <SkeletonList rows={3} label="Đang tải Heatmap tháng..." />
        ) : error ? (
          <div className="p-3 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 rounded-xl text-rose-700 dark:text-rose-300 text-xs flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
            <AppButton
              variant="danger"
              onClick={fetchHistory}
              className="text-xs px-3 py-1.5 shrink-0"
            >
              Thử lại
            </AppButton>
          </div>
        ) : (
          <div className="grid grid-cols-7 gap-1.5">
            {calendarCells.map((cell) => {
              if (cell.empty) {
                return <div key={cell.key} className="min-h-[48px] rounded-xl" />;
              }
              const cellDur = String(cell.log?.duration_status || "").toUpperCase();
              const isForgotCell =
                cellDur === "FORGOT_CHECKOUT_MORNING" ||
                cellDur === "FORGOT_CHECKOUT_AFTERNOON" ||
                Boolean(
                  !cell.isToday &&
                    cell.log?.check_in_time &&
                    !cell.log?.check_out_time &&
                    cellDur !== "ADMIN_ADJUSTED_FULL" &&
                    cellDur !== "AUTO_ACCOUNTANT"
                );
              return (
                <button
                  key={cell.key}
                  type="button"
                  data-testid={`worker-heatmap-cell-${cell.isoDate}`}
                  data-heatmap-color={cell.style.colorName}
                  data-forgot-checkout={isForgotCell ? "true" : undefined}
                  onClick={() => setSelectedDayDetail(cell)}
                  aria-label={`Ngày ${cell.dayNum} tháng ${month}: ${cell.style.badgeText}`}
                  className={`min-h-[48px] py-1 px-0.5 rounded-xl border flex flex-col items-center justify-center relative transition active:scale-95 cursor-pointer ${
                    cell.style.cellClass
                  } ${cell.isToday ? "ring-2 ring-[#E11D48] dark:ring-rose-400" : ""}`}
                >
                  {cell.style.hasLateOrEarly && (
                    <span
                      aria-label={isForgotCell ? "Quên chấm công ra" : "Có ghi chú vào muộn hoặc ra sớm"}
                      className="absolute top-1 right-1 w-2 h-2 rounded-full bg-orange-500"
                    />
                  )}
                  <span className="text-xs font-black leading-none">{cell.dayNum}</span>
                  <span className="text-xs font-extrabold leading-tight mt-0.5 font-mono">
                    {cell.style.shortCode || "·"}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Perforated Ticket Cutout Divider */}
        <div className="sedinco-ticket-cutout">
          <div className="w-full border-t-2 border-dashed border-slate-200 dark:border-slate-700" />
        </div>

        {/* Unified Heatmap Legend matching SalarySlipModal */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs font-bold text-slate-700 dark:text-slate-200">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 shrink-0" />
            <span>Đủ công / Lễ / OT</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-sky-500 shrink-0" />
            <span>0,5 / Phép (P)</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-amber-500 shrink-0" />
            <span>Đang làm (ĐL)</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-orange-500 shrink-0" />
            <span>Muộn / Sớm / Quên chấm ra</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-rose-500 shrink-0" />
            <span>Vắng / KP / 0 công</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-slate-400 shrink-0" />
            <span>Chủ nhật / Chưa tới</span>
          </span>
        </div>

        {forgotCheckoutCount > 0 && (
          <div
            data-testid="worker-history-forgot-checkout-alert"
            className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/70 flex flex-wrap items-center gap-2 text-xs text-amber-900 dark:text-amber-200 whitespace-normal break-words"
          >
            <span className="px-2 py-0.5 rounded-full bg-amber-500 text-white text-xs font-extrabold shrink-0">
              Quên chấm ra
            </span>
            <span className="flex-1 min-w-0 font-semibold leading-snug">
              Có {forgotCheckoutCount} ngày thiếu giờ ra ca — chạm vào ô ngày để xem chi tiết &amp; tạo đơn bổ sung công.
            </span>
          </div>
        )}
      </div>

      {/* STITCH SCREEN 3 — SECTION 5: BOTTOM FULL-WIDTH CRIMSON PAYSLIP CTA */}
      {typeof handleOpenPayslip === "function" && (
        <AppButton
          data-testid="history-open-payslip-btn"
          variant="primary"
          fullWidth
          icon={FileSpreadsheet}
          onClick={() => handleOpenPayslip(month, year)}
          className="min-h-[52px] rounded-xl text-xs sm:text-sm font-extrabold shadow-[0_8px_20px_-4px_rgba(225,29,72,0.3)]"
        >
          Xem Bảng lương &amp; Bảng công chi tiết T{month}/{year}
        </AppButton>
      )}

      {/* MODAL CHI TIẾT 1 NGÀY + NÚT BỔ SUNG CÔNG 1 CHẠM */}
      {(() => {
        const detailLog = selectedDayDetail?.log || null;
        const detailStyle = selectedDayDetail?.style || null;
        const detailDur = String(detailLog?.duration_status || "").toUpperCase();
        const isForgotCheckout = Boolean(
          selectedDayDetail &&
            detailLog &&
            (detailDur === "FORGOT_CHECKOUT_MORNING" ||
              detailDur === "FORGOT_CHECKOUT_AFTERNOON" ||
              (!selectedDayDetail.isToday &&
                detailLog.check_in_time &&
                !detailLog.check_out_time &&
                detailDur !== "ADMIN_ADJUSTED_FULL" &&
                detailDur !== "AUTO_ACCOUNTANT"))
        );
        const unitDayWage = Number(summary?.unit_daily_wage || summary?.standard_day_wage || 0);
        const dayFin = selectedDayDetail
          ? resolveDailyFinancials(detailLog, unitDayWage, detailStyle?.credit || 0)
          : null;
        const showCorrectionBtn = Boolean(
          selectedDayDetail &&
            !selectedDayDetail.isFuture &&
            (detailStyle?.needsCorrection ||
              isForgotCheckout ||
              (detailStyle?.category !== "WORKING" &&
                detailStyle?.category !== "FUTURE" &&
                !(selectedDayDetail.isSunday && !detailLog)))
        );
        const shiftTitle = detailLog?.shift_label || detailStyle?.badgeText || "";
        const showBreakdownCard = Boolean(
          selectedDayDetail &&
            dayFin &&
            (detailLog ||
              dayFin.earnedUnits > 0 ||
              dayFin.grossDayWage > 0 ||
              dayFin.totalPenaltyAmount > 0 ||
              dayFin.netDayIncome !== 0 ||
              detailStyle?.needsCorrection)
        );

        return (
          <AppModal
            open={Boolean(selectedDayDetail)}
            variant="dialog"
            onClose={() => setSelectedDayDetail(null)}
            title={
              selectedDayDetail?.isoDate
                ? `Ngày ${String(selectedDayDetail.isoDate).slice(0, 10).split("-").reverse().join("/")}`
                : ""
            }
            subtitle="Chi tiết công ngày"
            maxWidthClass="max-w-sm"
            footer={
              <div className="space-y-2">
                {showCorrectionBtn && (
                  <AppButton
                    data-testid="worker-day-create-supplement-btn"
                    variant="warning"
                    fullWidth
                    icon={FilePlus2}
                    onClick={() => {
                      const iso = selectedDayDetail.isoDate;
                      const existingLog = selectedDayDetail.log;
                      setSelectedDayDetail(null);
                      setCorrectionModalDate({ iso, log: existingLog });
                    }}
                  >
                    Tạo đơn bổ sung công
                  </AppButton>
                )}
                <AppButton
                  variant="secondary"
                  fullWidth
                  onClick={() => setSelectedDayDetail(null)}
                >
                  Đóng / Quay lại
                </AppButton>
              </div>
            }
          >
            {selectedDayDetail && dayFin && (
              <div className="p-4 sm:p-5 space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 dark:bg-slate-950 p-3 rounded-2xl border border-slate-200 dark:border-slate-800">
                  <div className="min-w-0 flex-1 space-y-1">
                    <span className="text-slate-800 dark:text-slate-100 font-bold block whitespace-normal break-words leading-snug">
                      {shiftTitle}
                    </span>
                    {isForgotCheckout && (
                      <span
                        data-testid="worker-day-forgot-checkout-badge"
                        className="inline-flex items-center px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/70 border border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-200 text-xs font-extrabold whitespace-normal break-words"
                      >
                        Quên chấm ra
                      </span>
                    )}
                  </div>
                  <StatusBadge
                    type="attendance"
                    status={detailLog?.status || detailStyle.shortCode || "0"}
                    symbolOverride={detailStyle.shortCode || "·"}
                    labelOverride={
                      detailStyle.category === "WORKING"
                        ? "Đang làm việc"
                        : isForgotCheckout
                        ? `${formatViWorkday(dayFin.earnedUnits)} công`
                        : detailLog?.shift_label || null
                    }
                  />
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div className="bg-slate-50 dark:bg-slate-950 p-3 rounded-2xl border border-slate-200 dark:border-slate-800">
                    <span className="text-xs text-slate-500 dark:text-slate-400 block mb-0.5">Giờ vào ca</span>
                    <span className="text-base font-bold text-slate-900 dark:text-white font-mono">
                      {detailLog?.check_in_time ? String(detailLog.check_in_time).slice(0, 5) : "--:--"}
                    </span>
                  </div>
                  <div className="bg-slate-50 dark:bg-slate-950 p-3 rounded-2xl border border-slate-200 dark:border-slate-800">
                    <span className="text-xs text-slate-500 dark:text-slate-400 block mb-0.5">Giờ ra ca</span>
                    <span className="text-base font-bold text-slate-900 dark:text-white font-mono">
                      {detailLog?.check_out_time ? String(detailLog.check_out_time).slice(0, 5) : "--:--"}
                    </span>
                  </div>
                </div>

                {/* 2-Tier Transparent Financial Breakdown Card */}
                {showBreakdownCard && (
                  <div
                    data-testid="worker-day-financial-breakdown"
                    className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden"
                  >
                    <div className="p-3 space-y-2">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <span className="text-slate-700 dark:text-slate-200 font-semibold whitespace-normal break-words min-w-0 flex-1">
                          + Tiền công đạt được ({formatViWorkday(dayFin.earnedUnits)} công)
                        </span>
                        <span className="font-mono font-bold text-emerald-700 dark:text-emerald-300 whitespace-nowrap shrink-0">
                          {dayFin.grossDayWage > 0 ? `+${formatViCurrency(dayFin.grossDayWage)}` : formatViCurrency(0)}
                        </span>
                      </div>

                      {dayFin.dailyHolidayAmount > 0 && (
                        <div className="flex flex-wrap items-start justify-between gap-2 text-purple-700 dark:text-purple-300 font-semibold">
                          <span className="whitespace-normal break-words min-w-0 flex-1">Đi làm ngày lễ</span>
                          <span className="font-mono font-bold whitespace-nowrap shrink-0">
                            +{formatViCurrency(dayFin.dailyHolidayAmount)}
                          </span>
                        </div>
                      )}

                      {dayFin.dailyOtAmount > 0 && (
                        <div className="flex flex-wrap items-start justify-between gap-2 text-indigo-700 dark:text-indigo-300 font-semibold">
                          <span className="whitespace-normal break-words min-w-0 flex-1">Tăng ca (OT)</span>
                          <span className="font-mono font-bold whitespace-nowrap shrink-0">
                            +{formatViCurrency(dayFin.dailyOtAmount)}
                          </span>
                        </div>
                      )}

                      {dayFin.earnedUnits === 0.5 && dayFin.halfDayDeduction > 0 && (
                        <div className="p-2 rounded-xl bg-sky-50/80 dark:bg-sky-950/40 border border-sky-200/80 dark:border-sky-800/60 text-sky-900 dark:text-sky-200 font-semibold whitespace-normal break-words leading-snug">
                          Làm nửa ngày: giảm -{formatViCurrency(dayFin.halfDayDeduction)} so với 1 công chuẩn
                        </div>
                      )}

                      {(dayFin.lateMinutes > 0 || dayFin.latePenaltyAmount > 0) && (
                        <div className="flex flex-wrap items-start justify-between gap-2 text-rose-600 dark:text-rose-400 font-semibold">
                          <span className="whitespace-normal break-words min-w-0 flex-1">
                            Đi trễ {formatViNumber(dayFin.lateMinutes, 0)} phút
                          </span>
                          <span className="font-mono font-bold whitespace-nowrap shrink-0">
                            {dayFin.latePenaltyAmount > 0
                              ? `-${formatViCurrency(dayFin.latePenaltyAmount)}`
                              : "0 đ (miễn phạt)"}
                          </span>
                        </div>
                      )}

                      {(dayFin.earlyMinutes > 0 || dayFin.earlyPenaltyAmount > 0) && (
                        <div className="flex flex-wrap items-start justify-between gap-2 text-rose-600 dark:text-rose-400 font-semibold">
                          <span className="whitespace-normal break-words min-w-0 flex-1">
                            Về sớm {formatViNumber(dayFin.earlyMinutes, 0)} phút
                          </span>
                          <span className="font-mono font-bold whitespace-nowrap shrink-0">
                            {dayFin.earlyPenaltyAmount > 0
                              ? `-${formatViCurrency(dayFin.earlyPenaltyAmount)}`
                              : "0 đ"}
                          </span>
                        </div>
                      )}
                    </div>

                    <div
                      className={`p-3 space-y-1 ${
                        dayFin.netDayIncome < 0
                          ? "bg-rose-50/90 dark:bg-rose-950/40"
                          : "bg-slate-50/80 dark:bg-slate-950/60"
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-extrabold text-slate-900 dark:text-white whitespace-normal break-words">
                          Thực nhận trong ngày
                        </span>
                        <span
                          data-testid="worker-day-net-income"
                          className={`font-mono text-sm font-black whitespace-nowrap ${
                            dayFin.netDayIncome < 0
                              ? "text-rose-600 dark:text-rose-400"
                              : dayFin.netDayIncome > 0
                              ? "text-emerald-700 dark:text-emerald-300"
                              : "text-slate-600 dark:text-slate-400"
                          }`}
                        >
                          {formatSignedCurrency(dayFin.netDayIncome)}
                        </span>
                      </div>
                      {dayFin.netDayIncome < 0 && (
                        <div className="inline-flex items-center px-2 py-0.5 rounded-md bg-rose-100 dark:bg-rose-900/60 border border-rose-300 dark:border-rose-700 text-rose-700 dark:text-rose-200 text-xs font-bold whitespace-normal break-words">
                          Phạt đi trễ vượt tiền công ngày
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {dayFin.linkedRequests.length > 0 && (
                  <div
                    data-testid="worker-day-linked-requests"
                    className="bg-slate-50 dark:bg-slate-950 p-3 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-2"
                  >
                    <span className="font-bold text-slate-700 dark:text-slate-200 block">
                      Đơn từ liên quan trong ngày
                    </span>
                    <div className="space-y-1.5">
                      {dayFin.linkedRequests.map((req, idx) => {
                        const reqStatus = getRequestStatusInfo(req.status);
                        return (
                          <div
                            key={req.id || idx}
                            className="p-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 space-y-1"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <span className="font-bold text-slate-800 dark:text-slate-100 whitespace-normal break-words">
                                {getRequestTypeLabel(req.request_type)}
                                {req.shift_scope ? ` (${req.shift_scope})` : ""}
                              </span>
                              <span
                                className={`px-2 py-0.5 rounded-full border text-xs font-bold whitespace-nowrap ${reqStatus.bgClass}`}
                              >
                                {reqStatus.label}
                              </span>
                            </div>
                            {req.reason && (
                              <p className="text-slate-600 dark:text-slate-300 whitespace-normal break-words">
                                {req.reason}
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {detailLog?.attendance_note && (
                  <div
                    className={`p-3 rounded-2xl border text-xs font-semibold whitespace-normal break-words ${getNoteBadgeClass(
                      detailLog.attendance_note
                    )}`}
                  >
                    {detailLog.attendance_note}
                  </div>
                )}

                {detailLog?.location_name && (
                  <div className="bg-slate-50 dark:bg-slate-950 p-3 rounded-2xl border border-slate-200 dark:border-slate-800 flex items-start gap-2 text-slate-700 dark:text-slate-300">
                    <MapPin size={15} className="text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />
                    <span className="whitespace-normal break-words">{detailLog.location_name}</span>
                  </div>
                )}

                {(detailLog?.proxy_by_name || detailLog?.proxy_by) && (
                  <div className="bg-blue-50 dark:bg-blue-950/40 p-3 rounded-2xl border border-blue-200 dark:border-blue-500/30 text-blue-800 dark:text-blue-200 space-y-0.5">
                    <strong className="block text-xs whitespace-normal break-words">
                      Chấm công hộ bởi {resolveSafeActorName(detailLog.proxy_by_name || detailLog.actor_name || detailLog.proxy_by, "Quản trị viên")}
                    </strong>
                    {detailLog.proxy_note && (
                      <span className="text-xs block whitespace-normal break-words">{detailLog.proxy_note}</span>
                    )}
                  </div>
                )}

                {detailLog?.field_note && (
                  <div className="bg-amber-50 dark:bg-amber-950/40 p-3 rounded-2xl border border-amber-200 dark:border-amber-500/30 text-amber-800 dark:text-amber-200 whitespace-normal break-words">
                    <strong className="block text-xs mb-0.5">Ghi chú công trình:</strong>
                    <span>{detailLog.field_note}</span>
                  </div>
                )}
              </div>
            )}
          </AppModal>
        );
      })()}

      {/* MODAL BỔ SUNG CÔNG TỰ ĐỘNG ĐIỀN NGÀY TỪ HEATMAP */}
      {correctionModalDate && (
        <SmartLeaveRequestModal
          currentUser={currentUser}
          initialDate={typeof correctionModalDate === "string" ? correctionModalDate : correctionModalDate.iso}
          initialMode="ATTENDANCE_COMPENSATION"
          initialCorrectionMode={
            correctionModalDate?.log?.check_in_time && !correctionModalDate?.log?.check_out_time
              ? "CHECK_OUT"
              : !correctionModalDate?.log?.check_in_time && correctionModalDate?.log?.check_out_time
              ? "CHECK_IN"
              : "BOTH"
          }
          initialCheckInTime={
            correctionModalDate?.log?.check_in_time
              ? String(correctionModalDate.log.check_in_time).slice(0, 5)
              : "07:30"
          }
          initialCheckOutTime={
            correctionModalDate?.log?.check_out_time
              ? String(correctionModalDate.log.check_out_time).slice(0, 5)
              : "17:30"
          }
          initialReason={`Đề nghị bổ sung công ngày ${typeof correctionModalDate === "string" ? correctionModalDate : correctionModalDate.iso}`}
          onClose={() => setCorrectionModalDate(null)}
          onRequestSubmitted={() => {
            setCorrectionModalDate(null);
            fetchHistory();
            if (showToast) showToast("Đã gửi đơn bổ sung công thành công!", "success");
          }}
        />
      )}
    </div>
  );
}
