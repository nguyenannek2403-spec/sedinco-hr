import { zmpAdapter } from "../adapters/zmp/sdkAdapter";
import {
  SDK_STATES,
  createServiceResult,
  isZaloMiniAppRuntime,
  withSdkTimeout,
  mapZaloSdkError,
  checkScopePermission,
  ensureScopePermission
} from "./zalo-sdk-core";

/**
 * Zalo Location Service (V75 Direct GPS without expiring tokens):
 * - Lấy trực tiếp tọa độ GPS chuẩn của thiết bị (latitude, longitude) hoặc fallback Wi-Fi công ty tại Backend.
 * - KHÔNG dùng cơ chế locationToken hết hạn hay gọi API đổi token phức tạp.
 */

export async function getLocationPermissionStatus() {
  return checkScopePermission("scope.userLocation");
}

export async function acquireDirectDeviceGps({ requestPermissionIfNeeded = true, timeoutMs = 10000 } = {}) {
  const insideZalo = isZaloMiniAppRuntime();

  if (insideZalo) {
    const scopeCheck = await ensureScopePermission("scope.userLocation", {
      requestIfNeeded: requestPermissionIfNeeded
    });
    if (!scopeCheck.ok && scopeCheck.state !== SDK_STATES.FALLBACK) {
      return scopeCheck;
    }
  }

  // Luôn ưu tiên lấy trực tiếp từ navigator.geolocation (enableHighAccuracy: true, timeout: 10000ms)
  if (typeof navigator !== "undefined" && navigator.geolocation) {
    try {
      const pos = await new Promise((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: true,
          timeout: timeoutMs,
          maximumAge: 0
        });
      });
      const lat = Number(pos?.coords?.latitude);
      const lng = Number(pos?.coords?.longitude);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        return createServiceResult({
          state: SDK_STATES.SUCCESS,
          data: {
            latitude: lat,
            longitude: lng,
            accuracy: pos?.coords?.accuracy !== undefined && pos?.coords?.accuracy !== null
              ? Number(pos.coords.accuracy)
              : null,
            isMock: Boolean(pos?.coords?.accuracy !== undefined && Number(pos.coords.accuracy) < 0),
            source: "browser_geolocation"
          }
        });
      }
    } catch (geoErr) {
      if (geoErr?.code === 1) {
        return createServiceResult({
          state: SDK_STATES.PERMISSION_DENIED,
          errorCode: "LOCATION_PERMISSION_DENIED",
          message: "Trình duyệt hoặc thiết bị đã từ chối quyền vị trí. Vui lòng bật GPS để lấy tọa độ.",
          canRetry: true
        });
      }
      // Tiếp tục thử fallback qua zmpAdapter.getLocation() bên dưới
    }
  }

  try {
    const loc = await withSdkTimeout(() => zmpAdapter.getLocation(), timeoutMs, "getLocation");
    const lat = loc?.latitude !== undefined && loc?.latitude !== null && Number.isFinite(Number(loc.latitude))
      ? Number(loc.latitude)
      : null;
    const lng = loc?.longitude !== undefined && loc?.longitude !== null && Number.isFinite(Number(loc.longitude))
      ? Number(loc.longitude)
      : null;

    if (lat === null || lng === null) {
      return createServiceResult({
        state: SDK_STATES.ERROR,
        errorCode: "EMPTY_LOCATION",
        message: "Thiết bị chưa trả về tọa độ GPS. Vui lòng bật Vị trí trên điện thoại hoặc nhập tay tọa độ.",
        canRetry: true
      });
    }

    return createServiceResult({
      state: SDK_STATES.SUCCESS,
      data: {
        latitude: lat,
        longitude: lng,
        accuracy: loc?.accuracy !== undefined && loc?.accuracy !== null ? Number(loc.accuracy) : null,
        isMock: Boolean(loc?.mocked === true || loc?.isMock === true || (loc?.accuracy !== undefined && Number(loc.accuracy) < 0)),
        source: loc?.source || (insideZalo ? "zmp" : "browser_geolocation")
      }
    });
  } catch (err) {
    return createServiceResult(mapZaloSdkError(err, "Chưa lấy được tọa độ GPS hiện tại. Vui lòng bật Vị trí trên thiết bị."));
  }
}

export async function acquireVerifiedLocation(options = {}) {
  return acquireDirectDeviceGps(options);
}

export const zaloLocationService = {
  getLocationPermissionStatus,
  acquireDirectDeviceGps,
  acquireVerifiedLocation
};

export default zaloLocationService;
