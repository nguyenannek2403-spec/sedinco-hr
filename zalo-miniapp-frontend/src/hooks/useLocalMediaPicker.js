import { useCallback, useEffect, useRef, useState } from "react";

const ALLOWED_IMAGE_MIME = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp", "image/heic", "image/heif"]);
const ALLOWED_IMAGE_EXT = new Set(["jpg", "jpeg", "png", "webp", "heic", "heif"]);
const ALLOWED_DOC_MIME = new Set(["application/pdf"]);
const ALLOWED_VIDEO_MIME = new Set(["video/mp4", "video/webm", "video/quicktime"]);
const MAX_LOCAL_PICK_BYTES = 15 * 1024 * 1024;
const COMPRESS_SIZE_THRESHOLD_BYTES = 500 * 1024;

function replaceFileExtension(filename, newExt) {
  const base = String(filename || "evidence").replace(/\.[^.]+$/, "") || "evidence";
  return `${base}.${newExt}`;
}

function canvasToBlobAsync(canvas, mime, quality) {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== "function") {
      return resolve(null);
    }
    try {
      canvas.toBlob((blob) => resolve(blob || null), mime, quality);
    } catch {
      resolve(null);
    }
  });
}

/**
 * Chuẩn hóa, kiểm tra và nén ảnh hoàn toàn cục bộ trên trình duyệt/WebView:
 * - TUYỆT ĐỐI KHÔNG gọi bất kỳ API upload hay Cloudinary nào trong bước chọn/chụp ảnh.
 * - Tạo preview qua URL.createObjectURL() và trả hàm revoke() tránh rò rỉ RAM trên điện thoại.
 */
export async function prepareLocalMediaFile(
  rawFile,
  {
    allowPdf = false,
    allowVideo = false,
    squareCrop = false,
    maxEdge = 1600,
    quality = 0.82,
    preferredMime = "image/jpeg"
  } = {}
) {
  if (!rawFile) {
    throw new Error("Vui lòng chọn hoặc chụp một tệp hợp lệ.");
  }

  const mime = String(rawFile.type || "").toLowerCase();
  const name = String(rawFile.name || "").trim();
  const ext = name.split(".").pop()?.toLowerCase() || "";

  const isImage = ALLOWED_IMAGE_MIME.has(mime) || mime.startsWith("image/") || ALLOWED_IMAGE_EXT.has(ext);
  const isPdf = allowPdf && (ALLOWED_DOC_MIME.has(mime) || ext === "pdf");
  const isVideo = allowVideo && (ALLOWED_VIDEO_MIME.has(mime) || mime.startsWith("video/") || ["mp4", "webm", "mov"].includes(ext));

  if (!isImage && !isPdf && !isVideo) {
    const allowedLabel = allowVideo
      ? "JPEG, PNG, WebP, PDF hoặc Video MP4/WebM"
      : allowPdf
        ? "JPEG, PNG, WebP hoặc PDF"
        : "JPEG, PNG hoặc WebP";
    throw new Error(`Chỉ hỗ trợ định dạng ${allowedLabel}.`);
  }

  if (Number(rawFile.size) <= 0) {
    throw new Error("Tệp được chọn bị rỗng (0 byte).");
  }

  if (Number(rawFile.size) > MAX_LOCAL_PICK_BYTES) {
    throw new Error("Dung lượng tệp vượt quá giới hạn tối đa 15MB.");
  }

  // Giữ nguyên PDF và Video, chỉ tạo ObjectURL preview cục bộ
  if (isPdf || isVideo) {
    const previewUrl = URL.createObjectURL(rawFile);
    const resolvedMime = isPdf ? "application/pdf" : (mime || "video/mp4");
    return {
      file: rawFile,
      previewUrl,
      mimeType: resolvedMime,
      filename: name || (isPdf ? "document.pdf" : "evidence.mp4"),
      bytes: rawFile.size,
      isImage: false,
      isPdf,
      isVideo,
      revoke: () => {
        try {
          URL.revokeObjectURL(previewUrl);
        } catch {}
      }
    };
  }

  // Nén ảnh thông minh phía Client (Canvas maxEdge ~ 1600px, quality 0.82 nếu ảnh > 500KB hoặc kích thước lớn/cần crop vuông)
  let outputFile = rawFile;
  const sourceTempUrl = URL.createObjectURL(rawFile);
  const canvas = document.createElement("canvas");
  let ctx = null;

  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Không thể đọc nội dung ảnh vừa chụp/chọn."));
      el.src = sourceTempUrl;
    });

    const natW = img.naturalWidth || img.width || 0;
    const natH = img.naturalHeight || img.height || 0;
    const needsResize = natW > maxEdge || natH > maxEdge || rawFile.size > COMPRESS_SIZE_THRESHOLD_BYTES || squareCrop;

    if (natW > 0 && natH > 0 && needsResize) {
      let sx = 0;
      let sy = 0;
      let sw = natW;
      let sh = natH;
      let dw = natW;
      let dh = natH;

      if (squareCrop) {
        const cropSize = Math.min(natW, natH);
        sx = Math.max(0, Math.floor((natW - cropSize) / 2));
        sy = Math.max(0, Math.floor((natH - cropSize) / 2));
        sw = cropSize;
        sh = cropSize;
        const targetSide = Math.min(maxEdge, cropSize);
        dw = targetSide;
        dh = targetSide;
      } else if (natW > maxEdge || natH > maxEdge) {
        const ratio = Math.min(maxEdge / natW, maxEdge / natH);
        dw = Math.max(1, Math.round(natW * ratio));
        dh = Math.max(1, Math.round(natH * ratio));
      }

      canvas.width = dw;
      canvas.height = dh;
      ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, dw, dh);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);

        let compressedBlob = await canvasToBlobAsync(canvas, preferredMime, quality);
        if (!compressedBlob || (preferredMime === "image/webp" && compressedBlob.type !== "image/webp")) {
          compressedBlob = await canvasToBlobAsync(canvas, "image/jpeg", quality);
        }

        if (compressedBlob && compressedBlob.size > 0 && (compressedBlob.size < rawFile.size || natW > maxEdge || natH > maxEdge || squareCrop)) {
          const outMime = compressedBlob.type || "image/jpeg";
          const outExt = outMime === "image/webp" ? "webp" : (outMime === "image/png" ? "png" : "jpg");
          outputFile = new File([compressedBlob], replaceFileExtension(name || "photo", outExt), {
            type: outMime,
            lastModified: Date.now()
          });
        }
      }
    }
  } catch (err) {
    // Nếu tệp ảnh ở định dạng trình duyệt không decode qua Image được (vd HEIC trên Chrome desktop), giữ File gốc để backend kiểm tra
    if (!mime.startsWith("image/") && !ALLOWED_IMAGE_EXT.has(ext)) {
      throw err;
    }
  } finally {
    try {
      URL.revokeObjectURL(sourceTempUrl);
    } catch {}
    try {
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      canvas.width = 0;
      canvas.height = 0;
    } catch {}
  }

  const previewUrl = URL.createObjectURL(outputFile);
  return {
    file: outputFile,
    previewUrl,
    mimeType: outputFile.type || mime || "image/jpeg",
    filename: outputFile.name || name || "photo.jpg",
    bytes: outputFile.size,
    isImage: true,
    isPdf: false,
    isVideo: false,
    revoke: () => {
      try {
        URL.revokeObjectURL(previewUrl);
      } catch {}
    }
  };
}

/**
 * Shared Local Media Picker Hook (V72):
 * - Gỡ bỏ hoàn toàn cơ chế gọi openMediaPicker / chooseImage gây mở camera 2 lần.
 * - Tách riêng 1 <input capture="environment"> cho nút Chụp ảnh và 1 <input> không capture cho Thư viện/Tệp.
 * - Chỉ lưu File vào React state + preview qua URL.createObjectURL(); KHÔNG upload cho tới khi bấm nút Lưu chính.
 */
export function useLocalMediaPicker({
  allowPdf = false,
  allowVideo = false,
  squareCrop = false,
  maxEdge = 1600,
  quality = 0.82,
  preferredMime = "image/jpeg",
  onPicked = null,
  onError = null
} = {}) {
  const cameraInputRef = useRef(null);
  const galleryInputRef = useRef(null);
  const stagedRef = useRef(null);

  const [stagedMedia, setStagedMedia] = useState(null);
  const [isPreparing, setIsPreparing] = useState(false);
  const [mediaError, setMediaError] = useState("");

  const revokeCurrent = useCallback(() => {
    if (stagedRef.current?.revoke) {
      stagedRef.current.revoke();
    }
    stagedRef.current = null;
  }, []);

  useEffect(() => () => revokeCurrent(), [revokeCurrent]);

  const clearStagedMedia = useCallback(() => {
    revokeCurrent();
    setStagedMedia(null);
    setMediaError("");
  }, [revokeCurrent]);

  const openCamera = useCallback(() => {
    setMediaError("");
    if (cameraInputRef.current) {
      cameraInputRef.current.click();
    }
  }, []);

  const openGallery = useCallback(() => {
    setMediaError("");
    if (galleryInputRef.current) {
      galleryInputRef.current.click();
    }
  }, []);

  const handleFileInputChange = useCallback(
    async (e) => {
      const file = e?.target?.files?.[0];
      try {
        if (!file) return null;
        setIsPreparing(true);
        setMediaError("");

        const prepared = await prepareLocalMediaFile(file, {
          allowPdf,
          allowVideo,
          squareCrop,
          maxEdge,
          quality,
          preferredMime
        });

        revokeCurrent();
        stagedRef.current = prepared;
        setStagedMedia(prepared);
        if (typeof onPicked === "function") {
          onPicked(prepared);
        }
        return prepared;
      } catch (err) {
        const msg = err?.message || "Không thể đọc tệp đã chọn.";
        setMediaError(msg);
        if (typeof onError === "function") {
          onError(msg, err);
        }
        return null;
      } finally {
        setIsPreparing(false);
        try {
          if (e?.target) e.target.value = "";
        } catch {}
      }
    },
    [allowPdf, allowVideo, maxEdge, onError, onPicked, preferredMime, quality, revokeCurrent, squareCrop]
  );

  return {
    stagedMedia,
    isPreparing,
    mediaError,
    setMediaError,
    cameraInputRef,
    galleryInputRef,
    openCamera,
    openGallery,
    handleFileInputChange,
    clearStagedMedia
  };
}

export default useLocalMediaPicker;
