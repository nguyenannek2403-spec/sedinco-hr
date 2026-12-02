const Busboy = require('busboy');
const { getUploadSecurityConfig } = require('../config/cloudinaryConfig');

function sanitizeControlChars(val) {
    if (typeof val !== 'string') return val;
    return val.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

function parseFormBoolean(val, fallback = undefined) {
    if (val === undefined || val === null || val === '') return fallback;
    if (typeof val === 'boolean') return val;
    const s = String(val).trim().toLowerCase();
    if (['true', '1', 'yes'].includes(s)) return true;
    if (['false', '0', 'no'].includes(s)) return false;
    return fallback;
}

function parseFormJson(val, fallback = undefined) {
    if (val === undefined || val === null || val === '') return fallback;
    if (typeof val === 'object') return val;
    try {
        return JSON.parse(String(val));
    } catch {
        return fallback;
    }
}

/**
 * Shared Busboy multipart/form-data parser for Express routes (V72).
 * Streams files safely with strict size & count limits without buffering JSON payloads in RAM.
 */
function parseMultipartUpload(
    req,
    {
        allowedFieldNames = ['file', 'files', 'attachment', 'evidence', 'avatar', 'logo', 'documents'],
        maxFiles = null,
        maxFields = 60,
        maxFieldSize = 256 * 1024
    } = {}
) {
    const secCfg = getUploadSecurityConfig();
    const hardFileSizeCap = Math.max(
        secCfg.maxImageSizeBytes,
        secCfg.maxDocumentSizeBytes,
        secCfg.maxVideoSizeBytes
    );
    const effectiveMaxFiles = maxFiles || secCfg.maxFilesPerRequest;
    const allowedSet = new Set(allowedFieldNames);

    return new Promise((resolve, reject) => {
        const fields = {};
        const files = [];
        let abortedError = null;
        let finished = false;

        const fail = (err) => {
            if (abortedError || finished) return;
            abortedError = err;
            finished = true;
            reject(err);
        };

        let busboy;
        try {
            busboy = Busboy({
                headers: req.headers,
                limits: {
                    files: effectiveMaxFiles,
                    fileSize: hardFileSizeCap,
                    fields: maxFields,
                    fieldSize: maxFieldSize
                }
            });
        } catch (err) {
            err.statusCode = 400;
            err.code = 'INVALID_MULTIPART_REQUEST';
            return reject(err);
        }

        busboy.on('field', (name, val) => {
            if (abortedError) return;
            fields[name] = sanitizeControlChars(val);
        });

        busboy.on('file', (fieldname, fileStream, info) => {
            if (abortedError) {
                fileStream.resume();
                return;
            }

            if (!allowedSet.has(fieldname)) {
                fileStream.resume();
                const err = new Error(`Tên trường tệp không hợp lệ ("${fieldname}"). Yêu cầu fieldname="file"!`);
                err.statusCode = 400;
                err.code = 'INVALID_FILE_FIELDNAME';
                return fail(err);
            }

            const chunks = [];
            let truncated = false;
            let totalLen = 0;

            fileStream.on('data', (chunk) => {
                if (abortedError || truncated) return;
                totalLen += chunk.length;
                chunks.push(chunk);
            });

            fileStream.on('limit', () => {
                truncated = true;
                const maxMb = (hardFileSizeCap / (1024 * 1024)).toFixed(1);
                const err = new Error(`Dung lượng tệp vượt quá giới hạn tối đa ${maxMb}MB!`);
                err.statusCode = 413;
                err.code = 'MEDIA_TOO_LARGE';
                fail(err);
            });

            fileStream.on('end', () => {
                if (abortedError || truncated) return;
                files.push({
                    fieldname,
                    originalname: sanitizeControlChars(info?.filename || ''),
                    encoding: info?.encoding || '',
                    mimetype: info?.mimeType || info?.mime || '',
                    buffer: Buffer.concat(chunks, totalLen)
                });
            });
        });

        busboy.on('filesLimit', () => {
            const err = new Error(`Mỗi lần chỉ được tải lên tối đa ${effectiveMaxFiles} tệp!`);
            err.statusCode = 400;
            err.code = 'TOO_MANY_FILES_PER_REQUEST';
            fail(err);
        });

        busboy.on('error', (err) => {
            err.statusCode = err.statusCode || 400;
            err.code = err.code || 'MULTIPART_PARSE_ERROR';
            fail(err);
        });

        busboy.on('finish', () => {
            if (abortedError || finished) return;
            finished = true;
            resolve({ fields, files });
        });

        req.pipe(busboy);
    });
}

async function resolveIncomingPayloadAndFiles(req, options = {}) {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    const uploadMeta = {
        ipAddress: req.clientIp || req.ip || '',
        deviceId: req.headers['x-device-id'] || '',
        userAgent: req.headers['user-agent'] || ''
    };
    if (ct.startsWith('multipart/form-data')) {
        const { fields, files } = await parseMultipartUpload(req, options);
        const safeFields = fields && typeof fields === 'object' ? fields : {};
        req.body = safeFields;
        req.files = files;
        return {
            isMultipart: true,
            body: safeFields,
            files,
            uploadMeta: { ...uploadMeta, rawBodyParams: safeFields }
        };
    }
    const jsonBody = req.body && typeof req.body === 'object' ? req.body : {};
    if (!req.body || typeof req.body !== 'object') {
        req.body = jsonBody;
    }
    return {
        isMultipart: false,
        body: jsonBody,
        files: [],
        uploadMeta: { ...uploadMeta, rawBodyParams: jsonBody }
    };
}

module.exports = {
    parseMultipartUpload,
    resolveIncomingPayloadAndFiles,
    parseFormBoolean,
    parseFormJson
};
