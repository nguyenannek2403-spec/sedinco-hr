import React, { useState, useEffect, useCallback, useRef } from "react";
import {
  FileText,
  AlertCircle,
  Trash2,
  Plus,
  Clock,
  Calendar,
  UserCheck
} from "lucide-react";
import { safeGet, safePut } from "../../utils/api";
import SmartLeaveRequestModal from "../../components/SmartLeaveRequestModal";
import ConfirmDialog from "../../components/ConfirmDialog";
import { AppButton, StatusBadge, SkeletonList, EmptyState, SecureMediaPreview } from "../../components/ui";
import {
  getRequestTypeLabel,
  getCorrectionModeLabel,
  getShiftScopeLabel,
  formatVnDateTimeRange,
  formatVnDateDisplay,
  formatEstimatedUnitsLabel,
  normalizeImpactedDates,
  resolveSafeActorName
} from "../../utils/viLabels";
import { formatViCurrency } from "../../utils/viNumberFormat";

function formatProcessedTimeVi(isoOrRaw, preformattedVn = null) {
  if (preformattedVn && /^\d{2}\/\d{2}\/\d{4}\s+\d{2}:\d{2}/.test(String(preformattedVn).trim())) {
    return String(preformattedVn).trim().slice(0, 16);
  }
  if (!isoOrRaw) return "";
  const d = new Date(isoOrRaw);
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(d);
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const hh = map.hour === "24" ? "00" : map.hour;
  return `${map.day}/${map.month}/${map.year} ${hh}:${map.minute}`;
}

function buildRequestTimeRangeText(req) {
  const fallback = req.request_date_iso || req.request_date || req.start_date || req.date || "";
  if (req.start_datetime || req.end_datetime) {
    return formatVnDateTimeRange(req.start_datetime, req.end_datetime, fallback);
  }
  const baseDate = formatVnDateDisplay(fallback);
  if (baseDate && (req.check_in_time || req.check_out_time)) {
    const startPseudo = req.check_in_time ? `${baseDate} ${String(req.check_in_time).slice(0, 5)}` : null;
    const endPseudo = req.check_out_time ? `${baseDate} ${String(req.check_out_time).slice(0, 5)}` : null;
    return formatVnDateTimeRange(startPseudo, endPseudo, fallback);
  }
  return baseDate || "Chưa rõ thời gian";
}

/**
 * WorkerRequestsTab — Trung tâm Đơn từ Nhân viên & Kế toán
 */
export default function WorkerRequestsTab({
  currentUser,
  showToast,
  prefillFixDate = "",
  prefillCheckInTime = "",
  onClearPrefill = null,
  onRequestsChanged = null
}) {
  const [requests, setRequests] = useState([]);
  const [leaveBalance, setLeaveBalance] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [filterStatus, setFilterStatus] = useState("all");
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [modalInitialType, setModalInitialType] = useState("P");
  const [confirmCancel, setConfirmCancel] = useState({ open: false, id: null });
  const [cancelling, setCancelling] = useState(false);
  const cancelInFlightRef = useRef(false);

  const fetchMyRequests = useCallback(async () => {
    setLoading(true);
    setError(null);
    const curNow = new Date();
    const curMonth = curNow.getMonth() + 1;
    const curYear = curNow.getFullYear();
    try {
      const [reqRes, balRes] = await Promise.all([
        safeGet("/requests/me"),
        safeGet("/requests/leave-balance", { month: curMonth, year: curYear }).catch(() => null)
      ]);
      if (reqRes?.success && Array.isArray(reqRes.data)) {
        setRequests(reqRes.data);
      } else {
        setRequests([]);
      }
      if (balRes?.success && balRes.data) {
        setLeaveBalance(balRes.data);
      }
    } catch (err) {
      setError(err.message || "Không thể tải danh sách đơn từ");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchMyRequests();
  }, [fetchMyRequests]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const handleSync = () => {
      fetchMyRequests();
    };
    const handleVisibility = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        fetchMyRequests();
      }
    };
    window.addEventListener("sedinco:requests-updated", handleSync);
    window.addEventListener("focus", handleSync);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("sedinco:requests-updated", handleSync);
      window.removeEventListener("focus", handleSync);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [fetchMyRequests]);

  useEffect(() => {
    if (prefillFixDate) {
      setModalInitialType("ATTENDANCE_COMPENSATION");
      setIsModalOpen(true);
    }
  }, [prefillFixDate]);

  const handleCancelRequest = (id) => {
    setConfirmCancel({ open: true, id });
  };

  const executeCancelRequest = async () => {
    if (cancelInFlightRef.current || !confirmCancel.id) return;
    cancelInFlightRef.current = true;
    setCancelling(true);
    try {
      const res = await safePut(`/requests/${confirmCancel.id}/cancel`, {});
      if (res?.success) {
        if (showToast) showToast("Đã hủy đơn thành công!", "success");
        setConfirmCancel({ open: false, id: null });
        await fetchMyRequests();
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("sedinco:requests-updated", {
              detail: { action: "cancelled", id: confirmCancel.id }
            })
          );
        }
        if (typeof onRequestsChanged === "function") {
          onRequestsChanged({ action: "cancelled", id: confirmCancel.id });
        }
      } else {
        if (showToast) showToast(res?.message || "Không thể hủy đơn này!", "error");
      }
    } catch (err) {
      if (showToast) showToast(err.message || "Lỗi kết nối hủy đơn.", "error");
    } finally {
      cancelInFlightRef.current = false;
      setCancelling(false);
    }
  };

  const filtered = requests.filter((req) => {
    if (filterStatus === "all") return true;
    return String(req.status).toUpperCase() === filterStatus.toUpperCase();
  });

  const curNow = new Date();
  const displayMonth = Number(leaveBalance?.month || curNow.getMonth() + 1);
  const displayYear = Number(leaveBalance?.year || curNow.getFullYear());
  const quota = Number(leaveBalance?.quota ?? 1);
  const used = Number(
    leaveBalance?.committed ?? Number(leaveBalance?.used || 0) + Number(leaveBalance?.pending || 0)
  );
  const remaining = Number(leaveBalance?.remaining ?? Math.max(0, quota - used));

  return (
    <div className="space-y-3.5 pb-8">
      {/* Header + 1 nút Tạo đơn duy nhất */}
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-lg font-extrabold text-[#111C2D] dark:text-white tracking-tight">
          Đơn từ
        </h2>
        <AppButton
          data-testid="create-request-btn"
          variant="primary"
          icon={Plus}
          onClick={() => {
            setModalInitialType("P");
            setIsModalOpen(true);
          }}
          className="shrink-0 whitespace-nowrap rounded-xl"
        >
          Tạo đơn
        </AppButton>
      </div>

      {/* Thẻ ngang siêu gọn: Quỹ phép Tháng M/YYYY */}
      {leaveBalance && (
        <div
          data-testid="leave-balance-compact"
          className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
        >
          <span className="font-extrabold text-[#111C2D] dark:text-white shrink-0">
            Quỹ phép Tháng {displayMonth}/{displayYear}
          </span>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-slate-600 dark:text-slate-300">
            <span>
              Phép tháng: <strong className="font-mono text-[#111C2D] dark:text-white">{quota}</strong>
            </span>
            <span className="text-slate-300 dark:text-slate-600">•</span>
            <span>
              Đã dùng: <strong className="font-mono text-[#E11D48] dark:text-rose-400">{used}</strong>
            </span>
            <span className="text-slate-300 dark:text-slate-600">•</span>
            <span>
              Còn lại: <strong className="font-mono text-[#16A34A] dark:text-emerald-400">{remaining}</strong>
            </span>
          </div>
        </div>
      )}

      {/* Filter trạng thái */}
      <div
        data-filter-group="worker-requests-filter"
        className="flex flex-wrap bg-[#F0F3FF] border border-slate-200/80 dark:bg-slate-900 dark:border-slate-800 p-1 rounded-2xl text-xs gap-1"
      >
        {["all", "PENDING", "APPROVED", "REJECTED"].map((st) => {
          const active = filterStatus === st;
          return (
            <button
              key={st}
              type="button"
              data-active={active ? "true" : "false"}
              onClick={() => setFilterStatus(st)}
              className={`flex-1 min-h-[40px] px-2.5 py-1.5 font-bold rounded-xl transition-colors whitespace-nowrap cursor-pointer ${
                active
                  ? "bg-[#E11D48] text-white dark:bg-rose-600 dark:text-white"
                  : "bg-transparent text-slate-600 hover:text-[#111C2D] dark:text-slate-400 dark:hover:text-slate-100"
              }`}
            >
              {st === "all" ? "Tất cả" : st === "PENDING" ? "Chờ duyệt" : st === "APPROVED" ? "Đã duyệt" : "Từ chối"}
            </button>
          );
        })}
      </div>

      {/* Danh sách đơn từ */}
      <div className="space-y-2.5">
        {loading ? (
          <SkeletonList rows={3} label="Đang tải danh sách đơn từ..." />
        ) : error ? (
          <div className="p-4 bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 rounded-2xl text-rose-700 dark:text-rose-400 text-xs flex items-center gap-2 whitespace-normal break-words">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={FileText}
            title="Chưa có đơn từ nào trong danh mục này."
            description="Bấm nút + Tạo đơn ở góc trên để gửi đơn mới."
          />
        ) : (
          filtered.map((req) => {
            const st = String(req.status || "pending").toLowerCase();
            const isPending = st === "pending";
            const isApproved = st === "approved";
            const isRejected = st === "rejected";
            const rangeText = buildRequestTimeRangeText(req);
            const unitsBadge = formatEstimatedUnitsLabel(
              req.estimated_units,
              req.estimated_hours || req.ot_hours
            );
            const shiftLabel = getShiftScopeLabel(req.shift_scope);
            const corrLabel = getCorrectionModeLabel(req.correction_mode);
            const impactedChips = normalizeImpactedDates(req.impacted_dates);
            const rawApprover = req.approved_by_name || req.approver_name || req.processed_by_name || req.approved_by || req.processed_by || "";
            const approverName = rawApprover ? resolveSafeActorName(rawApprover, "Quản trị viên") : "";
            const processedTimeText = formatProcessedTimeVi(req.processed_at, req.processed_at_vn);

            return (
              <div
                key={req.id}
                data-testid={`worker-req-card-${req.id}`}
                className="perf-list-item bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-3.5 space-y-2.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <span className="text-sm font-extrabold text-[#111C2D] dark:text-white leading-snug whitespace-normal break-words min-w-0 flex-1">
                    {getRequestTypeLabel(req.request_type)}
                  </span>
                  <StatusBadge type="request" status={req.status} />
                </div>

                {/* Khung thời gian đầy đủ + Ước tính công/giờ + Tiền ứng */}
                <div className="bg-[#F0F3FF] dark:bg-slate-800/80 border border-slate-200/70 dark:border-slate-700 rounded-xl px-3 py-2.5 space-y-2 text-xs">
                  <div className="flex items-start gap-2">
                    <Calendar className="w-3.5 h-3.5 text-[#E11D48] dark:text-rose-400 shrink-0 mt-0.5" />
                    <div className="min-w-0 flex-1">
                      <span className="block text-[11px] text-slate-500 dark:text-slate-400 font-semibold">
                        Thời gian áp dụng
                      </span>
                      <strong className="block text-[#111C2D] dark:text-white font-semibold leading-snug whitespace-normal break-words">
                        {rangeText}
                      </strong>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {unitsBadge && (
                      <span
                        data-testid={`worker-req-units-${req.id}`}
                        className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-600 text-[11px] font-extrabold text-[#0051CA] dark:text-blue-300"
                      >
                        <Clock className="w-3 h-3 shrink-0" />
                        <span>{unitsBadge}</span>
                      </span>
                    )}
                    {shiftLabel && req.shift_scope !== "CUSTOM" && (
                      <span className="px-2 py-0.5 rounded-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-[11px] font-bold text-slate-700 dark:text-slate-200">
                        {shiftLabel}
                      </span>
                    )}
                    {corrLabel && (
                      <span className="px-2 py-0.5 rounded-full bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 text-[11px] font-bold text-amber-800 dark:text-amber-200">
                        {corrLabel}
                      </span>
                    )}
                    {Number(req.advance_amount) > 0 && (
                      <span className="px-2.5 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 text-[11px] font-mono font-extrabold text-[#16A34A] dark:text-emerald-300">
                        Ứng: {formatViCurrency(req.advance_amount)}
                      </span>
                    )}
                  </div>

                  {impactedChips.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1 pt-0.5">
                      <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 mr-0.5">
                        Ngày ảnh hưởng:
                      </span>
                      {impactedChips.map((dLabel) => (
                        <span
                          key={dLabel}
                          className="px-2 py-0.5 rounded-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-[11px] font-mono font-bold text-slate-700 dark:text-slate-200"
                        >
                          {dLabel}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {req.reason && (
                  <p className="text-xs text-slate-700 dark:text-slate-200 leading-relaxed whitespace-normal break-words">
                    <span className="font-bold text-slate-500 dark:text-slate-400">Lý do: </span>
                    {req.reason}
                  </p>
                )}

                {!isPending && (approverName || processedTimeText) && (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/60 border border-slate-200/80 dark:border-slate-700/80 rounded-xl px-3 py-2 whitespace-normal break-words">
                    <UserCheck className="w-3.5 h-3.5 text-[#16A34A] dark:text-emerald-400 shrink-0" />
                    <span>
                      {isApproved
                        ? "Đã duyệt"
                        : isRejected
                          ? "Từ chối"
                          : "Đã xử lý"}
                      {approverName ? ` bởi ${approverName}` : ""}
                      {processedTimeText ? ` lúc ${processedTimeText}` : ""}
                    </span>
                  </div>
                )}

                {isRejected && req.reject_reason && (
                  <div className="px-3 py-2 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800/70 text-xs text-rose-800 dark:text-rose-200 font-semibold whitespace-normal break-words">
                    Lý do từ chối: {req.reject_reason}
                  </div>
                )}

                {req.evidence_image && (
                  <div>
                    <SecureMediaPreview
                      src={req.evidence_image}
                      alt="Tài liệu chứng minh đơn từ"
                      className="max-h-36 rounded-xl border border-slate-200 dark:border-slate-700 object-cover"
                    />
                  </div>
                )}

                {isPending && (
                  <div className="pt-1 flex justify-end">
                    <AppButton
                      variant="ghost"
                      icon={Trash2}
                      onClick={() => handleCancelRequest(req.id)}
                      className="text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-500/10 border-rose-200 dark:border-rose-500/20 px-3 py-1.5 text-xs rounded-full"
                    >
                      Hủy đơn
                    </AppButton>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Modal nộp đơn */}
      {isModalOpen && (
        <SmartLeaveRequestModal
          currentUser={currentUser}
          existingRequests={requests}
          leaveBalance={leaveBalance}
          initialMode={modalInitialType}
          initialDate={prefillFixDate || undefined}
          initialCorrectionMode={prefillCheckInTime ? "CHECK_OUT" : "CHECK_OUT"}
          initialCheckInTime={prefillCheckInTime || undefined}
          showToast={showToast}
          onClose={() => {
            setIsModalOpen(false);
            if (typeof onClearPrefill === "function") onClearPrefill();
          }}
          onRequestSubmitted={() => {
            setIsModalOpen(false);
            if (typeof onClearPrefill === "function") onClearPrefill();
            fetchMyRequests();
            if (typeof onRequestsChanged === "function") {
              onRequestsChanged({ action: "created" });
            }
            if (showToast) showToast("Nộp đơn mới thành công!", "success");
          }}
        />
      )}

      <ConfirmDialog
        open={confirmCancel.open}
        title="Xác nhận hủy đơn"
        message="Bạn có chắc chắn muốn hủy đơn này không?"
        confirmLabel="Xác nhận hủy"
        variant="danger"
        loading={cancelling}
        onCancel={() => {
          if (!cancelling) setConfirmCancel({ open: false, id: null });
        }}
        onConfirm={executeCancelRequest}
      />
    </div>
  );
}
