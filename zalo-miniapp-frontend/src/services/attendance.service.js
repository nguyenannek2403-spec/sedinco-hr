import { zmpAdapter } from "../adapters/zmp/sdkAdapter";
import { safeGet, safePost, generateIdempotencyKey } from "../utils/api";
import { getDeviceIdentity } from "../utils/deviceIdentity";
import { SDK_STATES, createServiceResult } from "./zalo-sdk-core";
import { acquireDirectDeviceGps } from "./zalo-location.service";

export function extractAttendanceErrorInfo(err) {
  const code =
    err?.code ||
    err?.data?.code ||
    err?.data?.error_code ||
    err?.data?.data?.error_code ||
    err?.rawError?.response?.data?.code ||
    err?.response?.data?.code ||
    "";
  const message =
    err?.data?.message ||
    err?.message ||
    err?.rawError?.response?.data?.message ||
    err?.response?.data?.message ||
    "";
  return { code: String(code || "").trim(), message: String(message || "").trim() };
}

function createFreshClientNonce() {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `nonce_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Smart Attendance Orchestrator Service (V75 Lightweight GPS / Wi-Fi):
 * - Chỉ cần thỏa 1 trong 2 điều kiện Admin cài đặt: GPS nằm trong bán kính công ty HOẶC đang dùng Wi-Fi công ty (hoặc chế độ Đi công trình).
 * - Không sử dụng locationToken xoay vòng hay API đổi token Zalo.
 */

export async function getAttendanceNetworkStatus() {
  return zmpAdapter.getNetworkType();
}

export async function setAttendanceKeepScreen(enabled) {
  return zmpAdapter.keepScreenOn(enabled);
}

export async function triggerAttendanceHaptic(type = "light") {
  return zmpAdapter.vibrate(type);
}

export async function executeSmartAttendanceFlow({
  isFieldWorkMode = false,
  fieldNote = "",
  actionType = "IN",
  imageSnapshot = null,
  onStageChange = null
} = {}) {
  const workLocationType = isFieldWorkMode ? "FIELD_WORK" : "OFFICE";
  const resolvedFieldNote = isFieldWorkMode ? String(fieldNote || "").trim() : "";
  const normalizedAction = String(actionType || "IN").toUpperCase() === "OUT" ? "OUT" : "IN";
  const stagedImage = typeof imageSnapshot === "string" && imageSnapshot.trim() ? imageSnapshot.trim() : null;

  if (typeof onStageChange === "function") {
    onStageChange(
      "LOCATING",
      workLocationType === "FIELD_WORK"
        ? "Đang lấy tọa độ GPS công trình..."
        : "Đang kiểm tra vị trí GPS & Wi-Fi công ty..."
    );
  }

  // Lấy GPS trực tiếp & thông tin thiết bị (kể cả khi GPS chưa bật vẫn cho Backend kiểm tra Wi-Fi công ty)
  const [locResult, devIdentity] = await Promise.all([
    acquireDirectDeviceGps({ requestPermissionIfNeeded: true, timeoutMs: 10000 }).catch((err) =>
      createServiceResult({
        state: SDK_STATES.ERROR,
        errorCode: "GPS_UNAVAILABLE",
        message: err?.message || "Chưa lấy được vị trí GPS.",
        canRetry: true
      })
    ),
    getDeviceIdentity()
  ]);

  const gpsGranted = Boolean(locResult?.ok && locResult?.data);
  const lat = gpsGranted ? locResult.data.latitude : null;
  const lng = gpsGranted ? locResult.data.longitude : null;
  const gpsAccuracy = gpsGranted ? locResult.data.accuracy : null;
  const isFakeGps = gpsGranted ? locResult.data.isMock : false;

  if (typeof onStageChange === "function") {
    onStageChange("SUBMITTING", "Đang ghi nhận chấm công...");
  }

  // Kiểm tra điều kiện hợp lệ (bán kính GPS hoặc Wi-Fi công ty) tại Backend
  let precheck = null;
  try {
    const preRes = await safePost(
      "/attendance/precheck",
      {
        lat,
        lng,
        work_location_type: workLocationType,
        field_note: resolvedFieldNote || undefined,
        device_id: devIdentity.device_id,
        device_name: devIdentity.device_model_name
      },
      { cancelPrevious: false }
    );
    precheck = preRes?.data || null;
  } catch (preErr) {
    const { code, message } = extractAttendanceErrorInfo(preErr);
    return createServiceResult({
      state: SDK_STATES.ERROR,
      errorCode: code || "PRECHECK_FAILED",
      message:
        message ||
        "Không thể kiểm tra điều kiện chấm công. Vui lòng kiểm tra kết nối mạng và thử lại.",
      canRetry: true
    });
  }

  if (!precheck || precheck.can_check_in === false || precheck.allowed === false) {
    const blockCode = precheck?.error_code || "ATTENDANCE_PRECHECK_BLOCKED";
    const isPermIssue =
      !isFieldWorkMode &&
      !precheck?.matched_wifi &&
      (locResult?.state === SDK_STATES.PERMISSION_DENIED ||
        locResult?.state === SDK_STATES.PENDING_ZALO_APPROVAL);

    const blockMsg = isPermIssue
      ? "Chưa bật quyền Vị trí trên điện thoại và chưa kết nối Wi-Fi công ty. Vui lòng bật GPS hoặc kết nối Wi-Fi văn phòng để chấm công."
      : precheck?.block_reason ||
        locResult?.message ||
        "Bạn chưa nằm trong phạm vi GPS công ty và chưa kết nối Wi-Fi văn phòng. Vui lòng bật vị trí hoặc kết nối Wi-Fi công ty.";

    return createServiceResult({
      state: isPermIssue ? SDK_STATES.PERMISSION_DENIED : SDK_STATES.ERROR,
      errorCode: blockCode,
      message: blockMsg,
      canRetry: true,
      canOpenSettings: Boolean(locResult?.canOpenSettings),
      data: { precheck }
    });
  }

  // Gửi chấm công vào / ra trực tiếp với GPS hoặc Wi-Fi đã xác nhận
  const idempotencyKey = generateIdempotencyKey(normalizedAction === "OUT" ? "checkout" : "checkin");
  const clientNonce = createFreshClientNonce();
  const resolvedLat =
    precheck.verified_lat !== undefined && precheck.verified_lat !== null
      ? precheck.verified_lat
      : lat;
  const resolvedLng =
    precheck.verified_lng !== undefined && precheck.verified_lng !== null
      ? precheck.verified_lng
      : lng;

  const targetEndpoint = normalizedAction === "OUT" ? "/attendance/check-out" : "/attendance/check-in";

  try {
    const result = await safePost(
      targetEndpoint,
      {
        lat: resolvedLat,
        lng: resolvedLng,
        client_nonce: clientNonce,
        device_id: devIdentity.device_id,
        device_name: devIdentity.device_model_name,
        device_info: devIdentity.device_info,
        gps_accuracy: gpsAccuracy,
        is_fake_gps: isFakeGps,
        work_location_type: workLocationType,
        action_type: normalizedAction,
        field_note: resolvedFieldNote || undefined,
        image_snapshot: stagedImage || undefined
      },
      { idempotencyKey }
    );

    return createServiceResult({
      state: SDK_STATES.SUCCESS,
      data: {
        response: result,
        precheck
      }
    });
  } catch (submitErr) {
    const { code } = extractAttendanceErrorInfo(submitErr);
    if (submitErr && typeof submitErr === "object" && !submitErr.code && code) {
      submitErr.code = code;
    }
    throw submitErr;
  }
}

export async function fetchDynamicBranchQr({ branchId = "loc_hq_1", ttlSeconds = 90 } = {}) {
  const res = await safePost("/attendance/qr-session", {
    branch_id: branchId || "loc_hq_1",
    ttl_seconds: ttlSeconds
  });
  return res?.data || res;
}

export async function fetchTodayAndMonthlyStatus(month, year) {
  const [todayRes, attRes, compRes] = await Promise.all([
    safeGet("/attendance/today").catch(() => null),
    safeGet("/attendance/me", { month, year }),
    safeGet("/company").catch(() => null)
  ]);
  return { todayRes, attRes, compRes };
}

export const attendanceService = {
  getAttendanceNetworkStatus,
  setAttendanceKeepScreen,
  triggerAttendanceHaptic,
  executeSmartAttendanceFlow,
  fetchDynamicBranchQr,
  fetchTodayAndMonthlyStatus
};

export default attendanceService;
