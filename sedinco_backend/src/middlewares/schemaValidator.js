/**
 * Zero-dependency Centralized Request Schema Validator
 * Matches errorHandler.js envelope: HTTP 400 VALIDATION_ERROR with field-level details.
 * Skips body validation automatically for multipart/form-data (parsed downstream by Busboy)
 * while still validating params and query.
 */

const { parseStrictVndAmount } = require('../utils/currencyHelper');
const { logRejection } = require('../utils/structuredLogger');

function isPlainObject(val) {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function isValidIsoDate(val, { minYear = 2000, maxYear = 2100 } = {}) {
    if (typeof val !== 'string') return false;
    const trimmed = val.trim();
    const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return false;
    const y = Number(match[1]);
    const m = Number(match[2]);
    const d = Number(match[3]);
    if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
    if (y < minYear || y > maxYear || m < 1 || m > 12 || d < 1 || d > 31) return false;
    const utcCheck = new Date(Date.UTC(y, m - 1, d));
    return (
        utcCheck.getUTCFullYear() === y &&
        utcCheck.getUTCMonth() + 1 === m &&
        utcCheck.getUTCDate() === d
    );
}

function isValidDateOrDateTime(val, { minYear = 2000, maxYear = 2100 } = {}) {
    if (typeof val !== 'string') return false;
    const trimmed = val.trim();
    if (isValidIsoDate(trimmed, { minYear, maxYear })) return true;
    const dtMatch = trimmed.match(
        /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?$/
    );
    if (!dtMatch) return false;
    if (!isValidIsoDate(dtMatch[1], { minYear, maxYear })) return false;
    const hh = Number(dtMatch[2]);
    const mm = Number(dtMatch[3]);
    const ss = dtMatch[4] !== undefined ? Number(dtMatch[4]) : 0;
    return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && ss >= 0 && ss <= 59;
}

function parseComparableDateTime(val, { minYear = 1900, maxYear = 2200 } = {}) {
    if (typeof val !== 'string') return NaN;
    const trimmed = val.trim();
    if (isValidIsoDate(trimmed, { minYear, maxYear })) {
        const ms = Date.parse(`${trimmed}T00:00:00+07:00`);
        return Number.isFinite(ms) ? ms : NaN;
    }
    if (!isValidDateOrDateTime(trimmed, { minYear, maxYear })) return NaN;
    const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/.test(trimmed);
    let iso = trimmed.replace(' ', 'T');
    if (!hasTz) {
        iso = iso.match(/T\d{2}:\d{2}$/) ? `${iso}:00+07:00` : `${iso}+07:00`;
    } else {
        iso = iso.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
    }
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : NaN;
}

function isValidTime(val) {
    if (typeof val !== 'string') return false;
    const trimmed = val.trim();
    const match = trimmed.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!match) return false;
    const hh = Number(match[1]);
    const mm = Number(match[2]);
    const ss = match[3] !== undefined ? Number(match[3]) : 0;
    return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && ss >= 0 && ss <= 59;
}

function parseFiniteInteger(val) {
    if (typeof val === 'number') {
        return Number.isSafeInteger(val) ? val : NaN;
    }
    if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!/^[+-]?\d+$/.test(trimmed)) return NaN;
        const n = Number(trimmed);
        return Number.isSafeInteger(n) ? n : NaN;
    }
    return NaN;
}

function parseFiniteNumber(val, { allowCommaDecimal = false } = {}) {
    if (typeof val === 'number') {
        return Number.isFinite(val) ? val : NaN;
    }
    if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!trimmed) return NaN;
        const normalized = allowCommaDecimal ? trimmed.replace(',', '.') : trimmed;
        if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(normalized)) return NaN;
        const n = Number(normalized);
        return Number.isFinite(n) ? n : NaN;
    }
    return NaN;
}

function extractIsoDatePrefix(val) {
    if (typeof val !== 'string') return '';
    const trimmed = val.trim();
    const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
    return match && isValidIsoDate(match[1], { minYear: 1900, maxYear: 2200 }) ? match[1] : '';
}

function checkPresence(val, field, opts = {}) {
    const { required = false, nullable = false, allowEmptyString = false } = opts;
    if (val === undefined) {
        if (required) {
            return { done: true, error: `Trường ${field} là bắt buộc.` };
        }
        return { done: true, error: null };
    }
    if (val === null) {
        if (nullable) return { done: true, error: null };
        return { done: true, error: `Trường ${field} không được để null.` };
    }
    if (val === '' || (typeof val === 'string' && val.trim() === '' && opts.trimEmptyAsEmpty !== false)) {
        if (allowEmptyString) return { done: true, error: null };
    }
    return { done: false, error: null };
}

function string(opts = {}) {
    const {
        required = false,
        nullable = false,
        allowEmpty = false,
        min = 0,
        max = 500,
        pattern = null,
        trim = true,
        enumValues = null,
        caseInsensitiveEnum = false,
        message = null
    } = opts;
    return (val, field) => {
        if (val === undefined) {
            return required ? `Trường ${field} là bắt buộc.` : null;
        }
        if (val === null) {
            return nullable ? null : `Trường ${field} không được để null.`;
        }
        if (typeof val !== 'string') {
            return `Trường ${field} phải là chuỗi ký tự.`;
        }
        const checked = trim ? val.trim() : val;
        if (checked.length === 0) {
            if (allowEmpty) return null;
            if (required || min > 0) return message || `Trường ${field} không được để trống.`;
            return null;
        }
        if (min > 0 && checked.length < min) {
            return message || `Trường ${field} phải có tối thiểu ${min} ký tự.`;
        }
        if (checked.length > max) {
            return message || `Trường ${field} không được vượt quá ${max} ký tự.`;
        }
        if (pattern && !pattern.test(checked)) {
            return message || `Trường ${field} không đúng định dạng.`;
        }
        if (Array.isArray(enumValues)) {
            const cmp = caseInsensitiveEnum ? checked.toLowerCase() : checked;
            const allowed = caseInsensitiveEnum ? enumValues.map((x) => String(x).toLowerCase()) : enumValues;
            if (!allowed.includes(cmp)) {
                return message || `Trường ${field} chỉ chấp nhận một trong: ${enumValues.join(', ')}.`;
            }
        }
        return null;
    };
}

function enumValue(values, opts = {}) {
    return string({
        ...opts,
        enumValues: values,
        caseInsensitiveEnum: Boolean(opts.caseInsensitive),
        min: opts.allowEmptyString ? 0 : 1,
        allowEmpty: Boolean(opts.allowEmptyString),
        max: opts.max || 64
    });
}

function integer(opts = {}) {
    const { min, max, message = null } = opts;
    return (val, field) => {
        const pre = checkPresence(val, field, opts);
        if (pre.done) return pre.error;
        if (typeof val === 'boolean' || Array.isArray(val) || isPlainObject(val)) {
            return message || `Trường ${field} phải là số nguyên hợp lệ.`;
        }
        const num = parseFiniteInteger(val);
        if (!Number.isSafeInteger(num)) {
            return message || `Trường ${field} phải là số nguyên hợp lệ.`;
        }
        if (min !== undefined && num < min) {
            return message || `Trường ${field} phải lớn hơn hoặc bằng ${min}.`;
        }
        if (max !== undefined && num > max) {
            return message || `Trường ${field} không được vượt quá ${max}.`;
        }
        return null;
    };
}

function number(opts = {}) {
    const { min, max, allowCommaDecimal = false, message = null } = opts;
    return (val, field) => {
        const pre = checkPresence(val, field, opts);
        if (pre.done) return pre.error;
        if (typeof val === 'boolean' || Array.isArray(val) || isPlainObject(val)) {
            return message || `Trường ${field} phải là số hợp lệ.`;
        }
        const num = parseFiniteNumber(val, { allowCommaDecimal });
        if (!Number.isFinite(num)) {
            return message || `Trường ${field} phải là số hữu hạn hợp lệ.`;
        }
        if (min !== undefined && num < min) {
            return message || `Trường ${field} phải lớn hơn hoặc bằng ${min}.`;
        }
        if (max !== undefined && num > max) {
            return message || `Trường ${field} không được vượt quá ${max}.`;
        }
        return null;
    };
}

function vndAmount(opts = {}) {
    const { allowNegative = false } = opts;
    return (val, field) => {
        const pre = checkPresence(val, field, opts);
        if (pre.done) return pre.error;
        try {
            parseStrictVndAmount(val, { fieldName: field, allowNegative });
            return null;
        } catch (err) {
            return err.message;
        }
    };
}

function boolean(opts = {}) {
    const { coerce = false } = opts;
    return (val, field) => {
        const pre = checkPresence(val, field, { ...opts, trimEmptyAsEmpty: true });
        if (pre.done) return pre.error;
        if (typeof val === 'boolean') return null;
        if (coerce) {
            if (val === 0 || val === 1) return null;
            if (typeof val === 'string') {
                const lower = val.trim().toLowerCase();
                if (lower === 'true' || lower === 'false' || lower === '1' || lower === '0') return null;
            }
        }
        return `Trường ${field} phải là giá trị boolean hợp lệ.`;
    };
}

function isoDate(opts = {}) {
    const { minYear = 2000, maxYear = 2100 } = opts;
    return (val, field) => {
        const pre = checkPresence(val, field, opts);
        if (pre.done) return pre.error;
        if (typeof val !== 'string' || !isValidIsoDate(val, { minYear, maxYear })) {
            return `Trường ${field} phải là ngày lịch hợp lệ theo định dạng YYYY-MM-DD.`;
        }
        return null;
    };
}

function dateOrDateTime(opts = {}) {
    const { minYear = 2000, maxYear = 2100 } = opts;
    return (val, field) => {
        const pre = checkPresence(val, field, opts);
        if (pre.done) return pre.error;
        if (typeof val !== 'string' || !isValidDateOrDateTime(val, { minYear, maxYear })) {
            return `Trường ${field} phải là ngày hoặc ngày giờ hợp lệ.`;
        }
        return null;
    };
}

function time(opts = {}) {
    return (val, field) => {
        const pre = checkPresence(val, field, opts);
        if (pre.done) return pre.error;
        if (typeof val !== 'string' || !isValidTime(val)) {
            return `Trường ${field} phải theo định dạng giờ HH:MM hợp lệ.`;
        }
        return null;
    };
}

function array(opts = {}) {
    const { min = 0, max = 500, item = null } = opts;
    return (val, field) => {
        if (val === undefined) {
            return opts.required ? `Trường ${field} là bắt buộc.` : null;
        }
        if (val === null) {
            return opts.nullable ? null : `Trường ${field} không được để null.`;
        }
        if (!Array.isArray(val)) {
            return `Trường ${field} phải là mảng.`;
        }
        if (val.length < min) {
            return `Trường ${field} phải có ít nhất ${min} phần tử.`;
        }
        if (val.length > max) {
            return `Trường ${field} không được vượt quá ${max} phần tử.`;
        }
        if (typeof item === 'function') {
            for (let i = 0; i < val.length; i++) {
                const err = item(val[i], `${field}[${i}]`);
                if (err) return err;
            }
        }
        return null;
    };
}

function customField(validator) {
    return (val, field) => validator(val, field);
}

function validateSection(sectionObj, rulesMap, details, sectionName = 'body') {
    if (!rulesMap || typeof rulesMap !== 'object') return true;
    if (!isPlainObject(sectionObj)) {
        details.push({ field: sectionName, message: 'Dữ liệu yêu cầu phải là đối tượng JSON hợp lệ.' });
        return false;
    }
    for (const [field, rule] of Object.entries(rulesMap)) {
        if (typeof rule !== 'function') continue;
        const errMsg = rule(sectionObj[field], field, sectionObj);
        if (errMsg) {
            details.push({ field, message: errMsg });
        }
    }
    return true;
}

function sendValidationError(req, res, details) {
    if (res.locals) {
        res.locals.rejection_code = 'VALIDATION_ERROR';
    }
    if (typeof req.app?.setCorsHeadersIfAllowed === 'function') {
        req.app.setCorsHeadersIfAllowed(req, res);
    }
    const primaryMsg = details[0]?.message || 'Dữ liệu đầu vào không hợp lệ.';
    logRejection({
        code: 'VALIDATION_ERROR',
        message: primaryMsg,
        actor_id: req.user ? (req.user.ma_nv || req.user.username) : null,
        ip: req.clientIp || req.ip,
        details: {
            path: req.originalUrl,
            method: req.method,
            statusCode: 400,
            request_id: req.id,
            fields: details.map((d) => d.field)
        }
    });
    return res.status(400).json({
        success: false,
        code: 'VALIDATION_ERROR',
        message: `Dữ liệu đầu vào không hợp lệ: ${primaryMsg}`,
        details,
        request_id: req.id || undefined
    });
}

function validateRequest(schema = {}) {
    return (req, res, next) => {
        const details = [];
        const ct = String(req.headers?.['content-type'] || '').toLowerCase();
        const isMultipart = ct.startsWith('multipart/form-data');

        if (schema.params) {
            validateSection(req.params || {}, schema.params, details, 'params');
        }
        if (schema.query) {
            validateSection(req.query || {}, schema.query, details, 'query');
        }
        let bodyIsValidObject = true;
        if (schema.body && !isMultipart) {
            const rawBody = req.body === undefined ? {} : req.body;
            bodyIsValidObject = validateSection(rawBody, schema.body, details, 'body');
        }
        if (typeof schema.custom === 'function' && (isMultipart || bodyIsValidObject)) {
            const addError = (field, message) => {
                details.push({ field, message });
            };
            schema.custom({
                params: req.params || {},
                query: req.query || {},
                body: isMultipart ? {} : (isPlainObject(req.body) ? req.body : {}),
                isMultipart,
                req,
                addError
            });
        }

        if (details.length > 0) {
            return sendValidationError(req, res, details);
        }
        return next();
    };
}

module.exports = {
    validateRequest,
    isPlainObject,
    isValidIsoDate,
    isValidDateOrDateTime,
    parseComparableDateTime,
    isValidTime,
    parseFiniteInteger,
    parseFiniteNumber,
    extractIsoDatePrefix,
    string,
    enumValue,
    integer,
    number,
    vndAmount,
    boolean,
    isoDate,
    dateOrDateTime,
    time,
    array,
    customField
};
