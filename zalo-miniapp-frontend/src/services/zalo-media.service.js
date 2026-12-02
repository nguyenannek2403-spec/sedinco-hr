import apiClient, {
  safeGet,
  safePost,
  safeDelete,
  generateIdempotencyKey
} from "../utils/api";

/**
 * Zalo & Web Centralized Media Read / Management Service (V72):
 * - Chỉ phục vụ tải xem tài nguyên riêng tư có JWT (/api/media/:uuid/access),
 *   đọc danh sách giấy tờ nhân sự và quản trị dung lượng Cloudinary phía Admin.
 * - Mọi thao tác chọn/chụp ảnh hay tệp đều dùng local staging (useLocalMediaPicker)
 *   và gửi trực tiếp multipart/form-data theo nút chức năng chính, KHÔNG còn upload sớm.
 */

export async function fetchAuthorizedMediaBlobUrl(mediaRef) {
  if (!mediaRef || typeof mediaRef !== "string") return { url: "", mimeType: "", revoke: null };
  const trimmed = mediaRef.trim();
  if (!trimmed.startsWith("/api/media/")) {
    return { url: trimmed, mimeType: "", revoke: null };
  }

  const endpoint = trimmed.replace(/^\/api/, "");
  const res = await apiClient.get(endpoint, {
    responseType: "blob",
    timeout: 25000
  });
  const blob = res.data;
  const objectUrl = URL.createObjectURL(blob);
  return {
    url: objectUrl,
    mimeType: blob?.type || "",
    revoke: () => {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {}
    }
  };
}

export const getMediaConfig = () => safeGet("/media/config");
export const getEmployeeDocuments = (maNv) => safeGet(`/media/employee/${encodeURIComponent(maNv)}/documents`);
export const deleteMediaAsset = (assetUuid, reason = "MANUAL_DELETE") =>
  safeDelete(`/media/${encodeURIComponent(assetUuid)}`, { data: { reason } });
export const getAdminMediaDashboard = (params = {}) => safeGet("/media/admin/dashboard", params);
export const getAdminMediaAssets = (params = {}) => safeGet("/media/admin/assets", params);
export const syncAdminCloudinaryUsage = () =>
  safePost("/media/admin/sync-usage", {}, { idempotencyKey: generateIdempotencyKey("media_sync") });
export const cleanupAdminOrphanAssets = ({ dryRun = false, retentionHours = null } = {}) =>
  safePost(
    "/media/admin/cleanup-orphans",
    { dry_run: Boolean(dryRun), retention_hours: retentionHours },
    { idempotencyKey: generateIdempotencyKey("media_cleanup") }
  );

export const zaloMediaService = {
  fetchAuthorizedMediaBlobUrl,
  getMediaConfig,
  getEmployeeDocuments,
  deleteMediaAsset,
  getAdminMediaDashboard,
  getAdminMediaAssets,
  syncAdminCloudinaryUsage,
  cleanupAdminOrphanAssets
};

export default zaloMediaService;
