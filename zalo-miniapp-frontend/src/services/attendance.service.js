import { zmpAdapter } from "../adapters/zmp/sdkAdapter";
import { safeGet, safePost, generateIdempotencyKey } from "../utils/api";
import { getDeviceIdentity } from "../utils/deviceIdentity";
import {
  SDK_STATES,
  createServiceResult,
  ensureScopePermission,
  isZaloMiniAppRuntime
} from "./zalo-sdk-core";
import { acquireVerifiedLocation } from "./zalo-location.service";
import { silentResolveZaloToken } from "./zalo-auth.service";

const RETRYABLE_LOCATION_TOKEN_CODES = new Set([
  "ZALO_LOCATION_TOKEN_EXPIRED",
  "ZALO_TOKEN_EXPIRED",
  "ZALO_TOKEN_ALREADY_USED",
  "INVALID_ZALO_LOCATION_TOKEN",
  "LOCATION_PROOF_EXPIRED",
  "LOCATION_PROOF_REPLAYED",
  "INVALID_LOCATION_PROOF"
]);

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

export function isRetryableLocationTokenError(code = "", message = "") {
  const upperCode = String(code || "").trim().toUpperCase();
  if (upperCode === "LOCATION_PROOF_USER_MISMATCH") return false;
  if (RETRYABLE_LOCATION_TOKEN_CODES.has(upperCode)) return true;
  const lowerMsg = String(message || "").toLowerCase();
  return (
    lowerMsg.includes("mã định vị zalo đã hết hạn") ||
    lowerMsg.includes("token định vị zalo") ||
    lowerMsg.includes("đã được sử dụng trước đó") ||
    lowerMsg.includes("bấm thử lại để lấy vị trí mới") ||
    lowerMsg.includes("expired") ||
    lowerMsg.includes("already used")
  );
}

function createFreshClientNonce() {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `nonce_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Smart Attendance Orchestrator Service (V74.1 JIT Token & Auto-Refresh Retry):
 * Step 1: Resolve Zalo Access Token + Device Identity + scope.userLocation TRƯỚC khi xin GPS token.
 * Step 2: acquireVerifiedLocation() ngay trước lúc bấm gửi (just-in-time, không cache token cũ).
 * Step 3: POST /api/attendance/precheck -> giải mã zalo_location_token DUY NHẤT 1 LẦN, cấp location_proof_token (60s).
 * Step 4: POST /api/attendance/check-in (hoặc /check-out) kèm clientNonce + idempotencyKey mới.
 * Auto-Retry (tối đa 1 lần): Nếu Backend trả ZALO_LOCATION_TOKEN_EXPIRED, tự hủy token cũ, gọi getLocation() mới và gửi lại không mất dữ liệu hiện có.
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

async function runSingleAttendanceAttempt({
  workLocationType,
  resolvedFieldNote,
  normalizedAction,
  imageSnapshot,
  accessToken,
  devIdentity,
  onStageChange
}) {
  // Step 2: Chỉ gọi getLocation() ngay lúc chuẩn bị gửi API (token tươi < 1s)
  if (typeof onStageChange === "function") {
    onStageChange("LOCATING", isFieldWorkModeLabel(workLocationType));
  }

  const locResult = await acquireVerifiedLocation({
    requestPermissionIfNeeded: true,
    skipScopeCheck: true,
    timeoutMs: 9000
  });

  if (
    !locResult.ok &&
    (locResult.state === SDK_STATES.PERMISSION_DENIED ||
      locResult.state === SDK_STATES.PENDING_ZALO_APPROVAL)
  ) {
    return {
      done: true,
      result: createServiceResult({
        state: locResult.state,
        errorCode: locResult.errorCode || "LOCATION_PERMISSION_DENIED",
        message:
          locResult.message ||
          "Ứng dụng chưa được cấp quyền truy cập vị trí trên Zalo. Vui lòng bật quyền Vị trí để chấm công.",
        canRetry: locResult.canRetry,
        canOpenSettings: locResult.canOpenSettings
      })
    };
  }

  const gpsGranted = Boolean(locResult.ok && locResult.data);
  const lat = gpsGranted ? locResult.data.latitude : null;
  const lng = gpsGranted ? locResult.data.longitude : null;
  const gpsAccuracy = gpsGranted ? locResult.data.accuracy : null;
  const isFakeGps = gpsGranted ? locResult.data.isMock : false;
  let freshLocationToken = gpsGranted ? String(locResult.data.locationToken || "").trim() : "";

  if (typeof onStageChange === "function") {
    onStageChange("SUBMITTING");
  }

  // Step 3: POST /api/attendance/precheck — Giải mã zalo_location_token DUY NHẤT 1 LẦN và cấp location_proof_token
  let precheck = null;
  try {
    const preRes = await safePost(
      "/attendance/precheck",
      {
        lat,
        lng,
        zalo_location_token: freshLocationToken || undefined,
        zalo_access_token: accessToken || undefined,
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
    // Hủy bỏ reference token đã tiêu thụ hoặc hết hạn ngay lập tức
    freshLocationToken = "";
    if (isRetryableLocationTokenError(code, message)) {
      return {
        done: false,
        retryableTokenError: true,
        errorCode: code || "ZALO_LOCATION_TOKEN_EXPIRED",
        errorMessage:
          message ||
          "Mã định vị Zalo đã hết hạn hoặc đã được sử dụng, vui lòng bấm thử lại để lấy vị trí mới"
      };
    }

    const preBlockCode = code || "PRECHECK_FAILED";
    const blockData = preErr?.data?.data || null;
    return {
      done: true,
      result: createServiceResult({
        state:
          preBlockCode === "ZALO_PERMISSION_DENIED"
            ? SDK_STATES.PERMISSION_DENIED
            : SDK_STATES.ERROR,
        errorCode: preBlockCode,
        message:
          message ||
          "Không thể kiểm tra điều kiện chấm công. Vui lòng kiểm tra kết nối mạng và thử lại.",
        canRetry: true,
        canOpenSettings: preBlockCode === "ZALO_PERMISSION_DENIED",
        data: blockData ? { precheck: blockData } : undefined
      })
    };
  }

  // Nếu precheck không cho phép -> kiểm tra xem có phải lỗi token vị trí để retry hay dừng ngay
  if (!precheck || precheck.can_check_in === false || precheck.allowed === false) {
    const blockCode = precheck?.error_code || "ATTENDANCE_PRECHECK_BLOCKED";
    const blockMsg =
      precheck?.block_reason ||
      locResult?.message ||
      "Chưa đủ điều kiện vị trí để chấm công. Nếu bạn đang đi công trình, hãy chọn mục Đi công trình.";
    freshLocationToken = "";
    if (isRetryableLocationTokenError(blockCode, blockMsg)) {
      return {
        done: false,
        retryableTokenError: true,
        errorCode: blockCode,
        errorMessage: blockMsg
      };
    }

    return {
      done: true,
      result: createServiceResult({
        state:
          blockCode === "ZALO_PERMISSION_DENIED"
            ? SDK_STATES.PERMISSION_DENIED
            : SDK_STATES.ERROR,
        errorCode: blockCode,
        message: blockMsg,
        canRetry: precheck?.can_check_in !== false,
        canOpenSettings: blockCode === "ZALO_PERMISSION_DENIED",
        data: { precheck }
      })
    };
  }

  // Step 4: Gọi POST /api/attendance/check-in hoặc /check-out với location_proof_token & clientNonce mới tinh
  const idempotencyKey = generateIdempotencyKey(normalizedAction === "OUT" ? "checkout" : "checkin");
  const clientNonce = createFreshClientNonce();
  const proofToken = precheck.location_proof_token || undefined;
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
        location_proof_token: proofToken,
        client_nonce: clientNonce,
        device_id: devIdentity.device_id,
        device_name: devIdentity.device_model_name,
        device_info: devIdentity.device_info,
        gps_accuracy: gpsAccuracy,
        is_fake_gps: isFakeGps,
        work_location_type: workLocationType,
        action_type: normalizedAction,
        field_note: resolvedFieldNote || undefined,
        image_snapshot: imageSnapshot || undefined
      },
      { idempotencyKey }
    );

    return {
      done: true,
      result: createServiceResult({
        state: SDK_STATES.SUCCESS,
        data: {
          response: result,
          precheck
        }
      })
    };
  } catch (submitErr) {
    freshLocationToken = "";
    const { code, message } = extractAttendanceErrorInfo(submitErr);
    if (isRetryableLocationTokenError(code, message)) {
      return {
        done: false,
        retryableTokenError: true,
        errorCode: code || "ZALO_LOCATION_TOKEN_EXPIRED",
        errorMessage:
          message ||
          "Mã định vị Zalo đã hết hạn hoặc đã được sử dụng, vui lòng bấm thử lại để lấy vị trí mới",
        rawErr: submitErr
      };
    }

    if (submitErr && typeof submitErr === "object" && !submitErr.code && code) {
      submitErr.code = code;
    }
    throw submitErr;
  }
}

function isFieldWorkModeLabel(workLocationType) {
  return workLocationType === "FIELD_WORK"
    ? "Đang lấy tọa độ GPS công trình mới..."
    : "Đang lấy vị trí GPS Zalo mới nhất...";
}

export async function executeSmartAttendanceFlow({
  isFieldWorkMode = false,
  fieldNote = "",
  actionType = "IN",
  imageSnapshot = null,
  onTokenRefreshing = null,
  onStageChange = null
} = {}) {
  const workLocationType = isFieldWorkMode ? "FIELD_WORK" : "OFFICE";
  const resolvedFieldNote = isFieldWorkMode ? String(fieldNote || "").trim() : "";
  const normalizedAction = String(actionType || "IN").toUpperCase() === "OUT" ? "OUT" : "IN";
  const stagedImage = typeof imageSnapshot === "string" && imageSnapshot.trim() ? imageSnapshot.trim() : null;

  // Step 1: Kiểm tra quyền Vị trí & giải quyết Zalo Access Token + Device Identity TRƯỚC khi xin getLocation()
  if (isZaloMiniAppRuntime()) {
    const scopeCheck = await ensureScopePermission("scope.userLocation", {
      requestIfNeeded: true
    });
    if (!scopeCheck.ok && scopeCheck.state !== SDK_STATES.FALLBACK) {
      return createServiceResult({
        state: scopeCheck.state,
        errorCode: scopeCheck.errorCode || "LOCATION_PERMISSION_DENIED",
        message:
          scopeCheck.message ||
          "Ứng dụng chưa được cấp quyền truy cập vị trí trên Zalo. Vui lòng bật quyền Vị trí để chấm công.",
        canRetry: scopeCheck.canRetry,
        canOpenSettings: scopeCheck.canOpenSettings
      });
    }
  }

  const MAX_TOKEN_ATTEMPTS = 2;
  let lastOutcome = null;

  for (let attempt = 0; attempt < MAX_TOKEN_ATTEMPTS; attempt++) {
    const [accessToken, devIdentity] = await Promise.all([
      silentResolveZaloToken(),
      getDeviceIdentity()
    ]);

    lastOutcome = await runSingleAttendanceAttempt({
      workLocationType,
      resolvedFieldNote,
      normalizedAction,
      imageSnapshot: stagedImage,
      accessToken,
      devIdentity,
      onStageChange
    });

    if (lastOutcome.done) {
      return lastOutcome.result;
    }

    // Lần 1 gặp lỗi token hết hạn/đã sử dụng -> tự động silent refresh & gọi getLocation() mới tinh 1 lần nữa
    if (attempt === 0 && lastOutcome.retryableTokenError) {
      if (typeof onTokenRefreshing === "function") {
        try {
          onTokenRefreshing("Đang làm mới vị trí Zalo...");
        } catch {}
      }
      continue;
    }
  }

  return createServiceResult({
    state: SDK_STATES.ERROR,
    errorCode: lastOutcome?.errorCode || "ZALO_LOCATION_TOKEN_EXPIRED",
    message:
      lastOutcome?.errorMessage ||
      "Mã định vị Zalo đã hết hạn hoặc đã được sử dụng, vui lòng bấm thử lại để lấy vị trí mới",
    canRetry: true
  });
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
