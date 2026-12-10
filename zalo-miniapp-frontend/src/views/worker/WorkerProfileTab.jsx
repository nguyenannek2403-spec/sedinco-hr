import React, { useState, useEffect } from "react";
import {
  Smartphone,
  Lock,
  LogOut,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Phone,
  Mail,
  Clock,
  Building2,
  AlertTriangle,
  CreditCard,
  Edit3,
  Camera,
  Trash2,
  Loader2,
  Check,
  X
} from "lucide-react";
import { safeGet, safePut } from "../../utils/api";
import { useLocalMediaPicker } from "../../hooks/useLocalMediaPicker";
import BankCardModal from "../../components/BankCardModal";
import { BankBrandLogo } from "../../components/BankPickerDropdown";
import { findBankByCodeOrBin } from "../../utils/vietnamBanks";
import { getShiftLabel } from "../../utils/viLabels";
import {
  parseKnownDevices,
  sanitizeSingleDeviceModelName
} from "../../utils/deviceIdentity";
import { AppButton, UserAvatar } from "../../components/ui";

const SHIFT_DEFAULT_HOURS = {
  FULL_DAY: { start: "08:00", end: "17:30" },
  MORNING_SHIFT: { start: "07:30", end: "12:00" },
  AFTERNOON_SHIFT: { start: "13:30", end: "17:30" },
  NIGHT_SHIFT: { start: "18:00", end: "22:00" }
};

function formatDeviceSeenShort(isoStr) {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "";
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${dd}/${mm} ${hh}:${mi}`;
}

export default function WorkerProfileTab({
  currentUser,
  onLogout,
  onUserUpdated,
  showToast,
  onChangePasswordRequest
}) {
  const avatarPicker = useLocalMediaPicker({
    allowPdf: false,
    squareCrop: true,
    maxEdge: 360,
    quality: 0.82,
    preferredMime: "image/webp",
    onError: (msg) => {
      if (typeof showToast === "function") showToast(msg, "error");
    }
  });
  const [bankModalOpen, setBankModalOpen] = useState(false);
  const [avatarSaving, setAvatarSaving] = useState(false);
  const [showDeviceHistory, setShowDeviceHistory] = useState(false);
  const [syncedUser, setSyncedUser] = useState(null);

  useEffect(() => {
    if (currentUser?.role === "admin") return undefined;
    let active = true;
    safeGet("/auth/me", {}, { cancelPrevious: false })
      .then((meRes) => {
        if (!active) return;
        if (meRes?.success && meRes?.data) {
          setSyncedUser(meRes.data);
        }
      })
      .catch(() => null);
    return () => {
      active = false;
    };
  }, [currentUser?.ma_nv, currentUser?.role]);

  const profileUser = syncedUser ? { ...currentUser, ...syncedUser } : currentUser;

  const handleSaveStagedAvatar = async () => {
    const file = avatarPicker.stagedMedia?.file;
    if (!file || avatarSaving) return;
    setAvatarSaving(true);
    try {
      const formData = new FormData();
      formData.append("file", file, avatarPicker.stagedMedia.filename || "avatar.webp");
      const res = await safePut("/account/avatar", formData);
      if (res?.success) {
        const finalUrl = res?.data?.avatar_url ?? null;
        avatarPicker.clearStagedMedia();
        setSyncedUser((prev) => ({ ...(prev || currentUser || {}), avatar_url: finalUrl }));
        if (typeof onUserUpdated === "function") onUserUpdated({ avatar_url: finalUrl });
        if (typeof showToast === "function") showToast(res.message || "Đã cập nhật ảnh đại diện!", "success");
      } else if (typeof showToast === "function") {
        showToast(res?.message || "Không thể cập nhật ảnh đại diện.", "error");
      }
    } catch (err) {
      if (typeof showToast === "function") showToast(err?.message || "Không thể tải lên ảnh đại diện.", "error");
    } finally {
      setAvatarSaving(false);
    }
  };

  const handleDeleteAvatar = async () => {
    if (avatarSaving) return;
    setAvatarSaving(true);
    try {
      const res = await safePut("/account/avatar", { avatar_url: null });
      if (res?.success) {
        setSyncedUser((prev) => ({ ...(prev || currentUser || {}), avatar_url: null }));
        if (typeof onUserUpdated === "function") onUserUpdated({ avatar_url: null });
        if (typeof showToast === "function") showToast(res.message || "Đã xóa ảnh đại diện!", "success");
      } else if (typeof showToast === "function") {
        showToast(res?.message || "Không thể xóa ảnh đại diện.", "error");
      }
    } catch (err) {
      if (typeof showToast === "function") showToast(err?.message || "Lỗi kết nối máy chủ.", "error");
    } finally {
      setAvatarSaving(false);
    }
  };

  const activeShiftCode = String(profileUser?.shift_type || "FULL_DAY").trim().toUpperCase();
  const activeShiftLabel = getShiftLabel(activeShiftCode);
  const shiftDefault = SHIFT_DEFAULT_HOURS[activeShiftCode] || SHIFT_DEFAULT_HOURS.FULL_DAY;
  const effStart = String(profileUser?.custom_start_time || shiftDefault.start).slice(0, 5);
  const effEnd = String(profileUser?.custom_end_time || shiftDefault.end).slice(0, 5);
  const displayPhone = profileUser?.phone || profileUser?.dien_thoai || currentUser?.phone || currentUser?.dien_thoai || "";

  const knownDevicesRaw = Array.isArray(profileUser?.device_history)
    ? profileUser.device_history
    : parseKnownDevices(profileUser?.known_devices_json);
  const sortedDeviceHistory = [...knownDevicesRaw]
    .filter((item) => item && (item.device_id || item.device_name || item.model))
    .sort((a, b) => {
      const ta = new Date(a?.last_seen || a?.first_seen || 0).getTime() || 0;
      const tb = new Date(b?.last_seen || b?.first_seen || 0).getTime() || 0;
      return tb - ta;
    })
    .map((item) => {
      const rawModel = String(item?.device_name || item?.model || "").trim();
      return {
        ...item,
        cleanModel: rawModel ? sanitizeSingleDeviceModelName(rawModel) : "Thiết bị không rõ",
        seenLabel: formatDeviceSeenShort(item?.last_seen || item?.first_seen)
      };
    });

  const dbBoundRaw = String(profileUser?.current_device || profileUser?.bound_device_name || "").trim();
  const dbCurrentModel = dbBoundRaw ? sanitizeSingleDeviceModelName(dbBoundRaw) : "";
  const hasDeviceData = sortedDeviceHistory.length > 0 || Boolean(dbCurrentModel);
  const latestDeviceModel = hasDeviceData ? (sortedDeviceHistory[0]?.cleanModel || dbCurrentModel) : "";
  const secondDeviceModel = hasDeviceData ? (sortedDeviceHistory[1]?.cleanModel || "") : "";
  const hasMultiDeviceAlert =
    hasDeviceData &&
    (Boolean(profileUser?.multi_device_alert) ||
      new Set(sortedDeviceHistory.map((d) => d.device_id || d.cleanModel).filter(Boolean)).size >= 2);
  const hasLongDeviceHistory = hasDeviceData && sortedDeviceHistory.length > 2;

  return (
    <div className="space-y-3.5 pb-8">
      {/* Thông tin nhân sự */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-4 space-y-3">
        <div className="flex items-start gap-3.5">
          <div className="relative shrink-0 flex flex-col items-center gap-1.5">
            <div className="relative">
              <UserAvatar
                name={profileUser?.ho_ten || profileUser?.ma_nv}
                avatarUrl={avatarPicker.stagedMedia ? avatarPicker.stagedMedia.previewUrl : profileUser?.avatar_url}
                size="xl"
              />
              <input
                ref={avatarPicker.galleryInputRef}
                type="file"
                accept="image/*"
                data-testid="profile-avatar-input"
                onChange={avatarPicker.handleFileInputChange}
                className="hidden"
              />
              <button
                type="button"
                disabled={avatarSaving || avatarPicker.isPreparing}
                data-testid="profile-avatar-upload-btn"
                onClick={() => avatarPicker.openGallery()}
                aria-label="Đổi ảnh đại diện"
                title="Đổi ảnh đại diện"
                className="absolute -bottom-1.5 -right-1.5 w-11 h-11 min-w-[44px] min-h-[44px] rounded-full bg-[#E11D48] hover:bg-[#BE123C] text-white border-2 border-white dark:border-slate-900 shadow-sm flex items-center justify-center cursor-pointer disabled:opacity-60 transition-colors"
              >
                {avatarSaving || avatarPicker.isPreparing ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Camera className="w-4 h-4" />
                )}
              </button>
            </div>
            {avatarPicker.stagedMedia ? (
              <div className="flex flex-col gap-1.5 w-full">
                <button
                  type="button"
                  disabled={avatarSaving}
                  data-testid="profile-avatar-save-btn"
                  onClick={handleSaveStagedAvatar}
                  className="min-h-[44px] inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-xl bg-[#E11D48] hover:bg-[#BE123C] text-white text-xs font-bold shadow-xs cursor-pointer disabled:opacity-60 whitespace-nowrap transition-colors"
                >
                  {avatarSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                  <span>Lưu ảnh đại diện</span>
                </button>
                <button
                  type="button"
                  disabled={avatarSaving}
                  data-testid="profile-avatar-cancel-btn"
                  onClick={() => avatarPicker.clearStagedMedia()}
                  className="min-h-[44px] inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50 transition-colors"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Hủy</span>
                </button>
              </div>
            ) : profileUser?.avatar_url && (
              <button
                type="button"
                disabled={avatarSaving}
                data-testid="profile-avatar-delete-btn"
                onClick={handleDeleteAvatar}
                className="min-h-[44px] inline-flex items-center gap-1 px-2.5 py-2 rounded-xl bg-slate-100 hover:bg-rose-50 dark:bg-slate-800 dark:hover:bg-rose-950/60 border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-600 hover:text-rose-700 dark:text-slate-300 dark:hover:text-rose-300 cursor-pointer disabled:opacity-50 transition-colors"
              >
                <Trash2 className="w-3 h-3" />
                <span>Xóa ảnh</span>
              </button>
            )}
          </div>

          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="text-base sm:text-lg font-extrabold text-[#111C2D] dark:text-white leading-snug break-words">
                {profileUser?.ho_ten || currentUser?.ho_ten || "Cán bộ công nhân viên"}
              </h3>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-700 text-xs font-extrabold text-[#16A34A] dark:text-emerald-300 shrink-0 whitespace-nowrap">
                <span className="w-2 h-2 rounded-full bg-[#16A34A] shrink-0" />
                <span className="whitespace-nowrap">Đang hoạt động</span>
              </span>
            </div>
            <p className="text-xs sm:text-sm font-bold text-[#E11D48] dark:text-rose-400">
              {profileUser?.chuc_danh || currentUser?.chuc_danh || "Nhân viên Sedinco"}
            </p>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600 dark:text-slate-300">
              <span className="inline-flex items-center gap-1">
                <Building2 className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <span>{profileUser?.department || currentUser?.department || "Khối Công trình"}</span>
              </span>
              {displayPhone && (
                <span className="inline-flex items-center gap-1 font-mono">
                  <Phone className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span>{displayPhone}</span>
                </span>
              )}
            </div>
            {(profileUser?.email || currentUser?.email) && (
              <div className="text-xs text-slate-500 dark:text-slate-400 inline-flex items-center gap-1">
                <Mail className="w-3.5 h-3.5 shrink-0" />
                <span className="break-all">{profileUser?.email || currentUser?.email}</span>
              </div>
            )}
          </div>
        </div>

        <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2 text-xs">
          <div className="px-3 py-2 rounded-xl bg-[#F0F3FF] dark:bg-slate-800/80 border border-slate-200/70 dark:border-slate-700 flex items-center justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0">
              <Clock className="w-4 h-4 text-[#E11D48] dark:text-rose-400 shrink-0 mt-0.5" />
              <div className="min-w-0 flex-1 whitespace-normal break-words leading-snug">
                <span className="text-slate-600 dark:text-slate-300 font-semibold mr-1">Ca làm việc:</span>
                <strong className="text-[#111C2D] dark:text-white">
                  {effStart} – {effEnd} ({activeShiftLabel})
                </strong>
              </div>
            </div>
          </div>

          {/* 1 dòng thông báo / cảnh báo thiết bị đăng nhập gọn nhẹ (100% từ DB, không tự suy đoán User-Agent) */}
          <div
            data-testid="device-login-alert"
            className={`px-3 py-2 rounded-xl border space-y-2 ${
              hasMultiDeviceAlert
                ? "bg-amber-50/80 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800/70 text-amber-900 dark:text-amber-200"
                : "bg-[#F0F3FF] dark:bg-slate-800/80 border-slate-200/70 dark:border-slate-700 text-[#111C2D] dark:text-slate-200"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-start gap-2 min-w-0 flex-1">
                {!hasDeviceData ? (
                  <Smartphone className="w-4 h-4 text-slate-400 dark:text-slate-400 shrink-0 mt-0.5" />
                ) : hasMultiDeviceAlert ? (
                  <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                ) : (
                  <Smartphone className="w-4 h-4 text-[#16A34A] dark:text-emerald-400 shrink-0 mt-0.5" />
                )}
                <span className="whitespace-normal break-words leading-snug">
                  Thiết bị:{" "}
                  <strong className="font-bold">
                    {!hasDeviceData ? (
                      "Chưa ghi nhận"
                    ) : (
                      <>
                        {latestDeviceModel}
                        {sortedDeviceHistory.length === 2 && secondDeviceModel && secondDeviceModel !== latestDeviceModel
                          ? ` • ${secondDeviceModel}`
                          : ""}
                      </>
                    )}
                  </strong>
                </span>
              </div>

              {hasLongDeviceHistory && (
                <button
                  type="button"
                  data-testid="device-history-toggle-btn"
                  onClick={() => setShowDeviceHistory((prev) => !prev)}
                  className="inline-flex items-center gap-1 min-h-[40px] px-2.5 py-1.5 rounded-lg text-xs font-bold text-[#0051CA] dark:text-blue-300 hover:bg-white/70 dark:hover:bg-slate-700/60 shrink-0 cursor-pointer whitespace-nowrap"
                >
                  <span>{showDeviceHistory ? "Thu gọn" : "Xem chi tiết"}</span>
                  {showDeviceHistory ? (
                    <ChevronUp className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5" />
                  )}
                </button>
              )}
            </div>

            {hasLongDeviceHistory && showDeviceHistory && (
              <div className="pt-2 border-t border-amber-200/70 dark:border-slate-700 space-y-1">
                {sortedDeviceHistory.map((item, idx) => (
                  <div
                    key={`${item.device_id || item.cleanModel}-${idx}`}
                    className="flex items-start justify-between gap-2 text-xs"
                  >
                    <span className="font-semibold whitespace-normal break-words min-w-0 flex-1">{item.cleanModel}</span>
                    {item.seenLabel && (
                      <span className="font-mono text-slate-500 dark:text-slate-400 shrink-0 whitespace-nowrap">
                        {item.seenLabel}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Thẻ ngân hàng nhận lương (Hạng mục 3 - V40) */}
      {profileUser?.role !== "admin" && (
        <div
          data-testid="profile-bank-card-section"
          className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-4 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-9 h-9 rounded-xl bg-blue-50 dark:bg-blue-500/15 border border-blue-200 dark:border-blue-500/30 text-[#0051CA] dark:text-blue-400 flex items-center justify-center shrink-0">
                <CreditCard className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-extrabold text-[#111C2D] dark:text-white whitespace-normal break-words">
                  Thẻ ngân hàng nhận lương
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 whitespace-normal break-words">
                  Dùng để nhận chuyển khoản lương hàng tháng
                </p>
              </div>
            </div>
          </div>

          {profileUser?.bank_account_number && profileUser?.bank_code ? (
            <div className="rounded-xl bg-[#F4F6F9] dark:bg-slate-800/85 border border-slate-200/80 dark:border-slate-700 p-3 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500 dark:text-slate-400 font-semibold">Ngân hàng:</span>
                <div className="flex items-center gap-2 min-w-0">
                  {(() => {
                    const bankMeta = findBankByCodeOrBin(profileUser.bank_code || profileUser.bank_name);
                    return bankMeta ? <BankBrandLogo bank={bankMeta} sizeClass="w-7 h-7" /> : null;
                  })()}
                  <span
                    data-testid="profile-bank-name"
                    className="font-extrabold text-[#111C2D] dark:text-white text-right whitespace-normal break-words"
                  >
                    {profileUser.bank_name || profileUser.bank_code}
                  </span>
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500 dark:text-slate-400 font-semibold">Số TK / Nickname:</span>
                <span
                  data-testid="profile-bank-acct"
                  className="font-mono font-black text-sm text-[#0051CA] dark:text-blue-300 break-all text-right"
                >
                  {profileUser.bank_account_number}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500 dark:text-slate-400 font-semibold">Chủ tài khoản:</span>
                <span
                  data-testid="profile-bank-holder"
                  className="font-bold uppercase text-[#111C2D] dark:text-slate-100 text-right"
                >
                  {profileUser.bank_account_name || "Chưa cập nhật"}
                </span>
              </div>
            </div>
          ) : (
            <div className="rounded-xl bg-[#F4F6F9] dark:bg-slate-800/60 border border-dashed border-slate-300 dark:border-slate-700 px-3 py-2.5 text-xs text-slate-600 dark:text-slate-300">
              Chưa liên kết tài khoản ngân hàng nhận lương.
            </div>
          )}

          <AppButton
            variant={profileUser?.bank_account_number ? "secondary" : "primary"}
            fullWidth
            icon={profileUser?.bank_account_number ? Edit3 : CreditCard}
            data-testid="open-bank-card-modal-btn"
            onClick={() => setBankModalOpen(true)}
            className="min-h-[44px] rounded-xl font-bold"
          >
            {profileUser?.bank_account_number ? "Cập nhật thẻ ngân hàng" : "+ Thêm thẻ ngân hàng"}
          </AppButton>
        </div>
      )}

      {/* Tài khoản & Mật khẩu */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-1.5">
        <button
          type="button"
          onClick={onChangePasswordRequest}
          className="perf-list-item w-full p-3 flex items-center justify-between text-left hover:bg-[#F0F3FF]/60 dark:hover:bg-slate-800/80 rounded-xl transition-colors group cursor-pointer"
        >
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <div className="w-9 h-9 rounded-xl bg-amber-50 dark:bg-amber-500/15 border border-amber-200 dark:border-amber-500/30 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
              <Lock className="w-4 h-4" />
            </div>
            <div className="min-w-0 flex-1">
              <span className="block text-sm font-bold text-[#111C2D] dark:text-white">
                Tài khoản &amp; Mật khẩu
              </span>
              {Boolean(profileUser?.must_change_password) && (
                <span
                  data-testid="profile-temp-pw-reminder"
                  className="block text-[11px] font-semibold text-amber-700 dark:text-amber-300 mt-0.5 whitespace-normal break-words"
                >
                  Đang dùng mật khẩu tạm — chạm để đổi khi rảnh
                </span>
              )}
            </div>
          </div>
          <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-slate-700 dark:text-slate-400 dark:group-hover:text-slate-200 transition-colors shrink-0" />
        </button>
      </div>

      {/* Nút Đăng Xuất */}
      <AppButton
        variant="danger"
        fullWidth
        icon={LogOut}
        onClick={onLogout}
        className="rounded-2xl"
      >
        Đăng xuất
      </AppButton>

      {/* Modal Thẻ ngân hàng nhận lương */}
      <BankCardModal
        open={bankModalOpen}
        onClose={() => setBankModalOpen(false)}
        currentUser={profileUser}
        showToast={showToast}
        onSaved={(savedBank) => {
          setSyncedUser((prev) => ({ ...(prev || currentUser || {}), ...savedBank }));
          if (typeof onUserUpdated === "function") {
            onUserUpdated(savedBank);
          }
        }}
      />
    </div>
  );
}
