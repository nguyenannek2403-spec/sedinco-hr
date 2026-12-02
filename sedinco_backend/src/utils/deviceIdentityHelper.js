const crypto = require('crypto');
const { query } = require('../config/db');
const { logAuditEvent, invalidateUserCache } = require('../middlewares/authMiddleware');
const { getVietnamDateString } = require('./timeHelper');

const MAX_DEVICES_PER_USER = 5;
const DEVICE_ONLINE_WINDOW_MINUTES = 15;
const SHARED_DEVICE_LOOKBACK_DAYS = 7;

/**
 * Bảng ánh xạ thông số màn hình vật lý + DPR -> 1 Tên đời máy Apple iPhone duy nhất cố định (CẤM gộp dấu /).
 */
const IOS_SCREEN_MODEL_MAP = {
    '320x568@2': 'iPhone SE',
    '375x667@2': 'iPhone 8',
    '414x736@3': 'iPhone 8 Plus',
    '375x812@3': 'iPhone 11 Pro',
    '414x896@2': 'iPhone 11',
    '414x896@3': 'iPhone 11 Pro Max',
    '360x780@3': 'iPhone 13 mini',
    '390x844@3': 'iPhone 13',
    '428x926@3': 'iPhone 14 Plus',
    '393x852@3': 'iPhone 15',
    '430x932@3': 'iPhone 15 Pro Max',
    '402x874@3': 'iPhone 16 Pro',
    '440x956@3': 'iPhone 16 Pro Max'
};

const APPLE_HARDWARE_CODES = {
    'iPhone8,4': 'iPhone SE',
    'iPhone9,1': 'iPhone 7',
    'iPhone9,2': 'iPhone 7 Plus',
    'iPhone9,3': 'iPhone 7',
    'iPhone9,4': 'iPhone 7 Plus',
    'iPhone10,1': 'iPhone 8',
    'iPhone10,2': 'iPhone 8 Plus',
    'iPhone10,3': 'iPhone X',
    'iPhone10,4': 'iPhone 8',
    'iPhone10,5': 'iPhone 8 Plus',
    'iPhone10,6': 'iPhone X',
    'iPhone11,2': 'iPhone XS',
    'iPhone11,4': 'iPhone XS Max',
    'iPhone11,6': 'iPhone XS Max',
    'iPhone11,8': 'iPhone XR',
    'iPhone12,1': 'iPhone 11',
    'iPhone12,3': 'iPhone 11 Pro',
    'iPhone12,5': 'iPhone 11 Pro Max',
    'iPhone12,8': 'iPhone SE',
    'iPhone13,1': 'iPhone 12 mini',
    'iPhone13,2': 'iPhone 12',
    'iPhone13,3': 'iPhone 12 Pro',
    'iPhone13,4': 'iPhone 12 Pro Max',
    'iPhone14,2': 'iPhone 13 Pro',
    'iPhone14,3': 'iPhone 13 Pro Max',
    'iPhone14,4': 'iPhone 13 mini',
    'iPhone14,5': 'iPhone 13',
    'iPhone14,6': 'iPhone SE',
    'iPhone14,7': 'iPhone 14',
    'iPhone14,8': 'iPhone 14 Plus',
    'iPhone15,2': 'iPhone 14 Pro',
    'iPhone15,3': 'iPhone 14 Pro Max',
    'iPhone15,4': 'iPhone 15',
    'iPhone15,5': 'iPhone 15 Plus',
    'iPhone16,1': 'iPhone 15 Pro',
    'iPhone16,2': 'iPhone 15 Pro Max',
    'iPhone17,1': 'iPhone 16 Pro',
    'iPhone17,2': 'iPhone 16 Pro Max',
    'iPhone17,3': 'iPhone 16',
    'iPhone17,4': 'iPhone 16 Plus'
};

/**
 * Bảng ánh xạ mã máy Android phổ biến tại Việt Nam sang tên thương mại duy nhất.
 */
const ANDROID_MODEL_PATTERNS = [
    { re: /SM-S928/i, name: 'Samsung Galaxy S24 Ultra' },
    { re: /SM-S921/i, name: 'Samsung Galaxy S24' },
    { re: /SM-S918/i, name: 'Samsung Galaxy S23 Ultra' },
    { re: /SM-S911/i, name: 'Samsung Galaxy S23' },
    { re: /SM-S908/i, name: 'Samsung Galaxy S22 Ultra' },
    { re: /SM-A556/i, name: 'Samsung Galaxy A55' },
    { re: /SM-A546/i, name: 'Samsung Galaxy A54' },
    { re: /SM-A346/i, name: 'Samsung Galaxy A34' },
    { re: /SM-A155/i, name: 'Samsung Galaxy A15' },
    { re: /SM-[A-Z0-9]+/i, prefix: 'Samsung Galaxy' },
    { re: /CPH\d+/i, prefix: 'OPPO' },
    { re: /PG[A-Z]\d+/i, prefix: 'OPPO' },
    { re: /RMX\d+/i, prefix: 'Realme' },
    { re: /2[234]\d{2,}[A-Z0-9]*/i, prefix: 'Xiaomi' },
    { re: /V\d{4}[A-Z]?/i, prefix: 'vivo' }
];

const LEGACY_MULTI_MODEL_REPLACEMENTS = [
    [/iPhone\s*12\s*\/\s*13\s*\/\s*14/i, 'iPhone 13'],
    [/iPhone\s*14\s*Pro\s*\/\s*15\s*\/\s*16/i, 'iPhone 15'],
    [/iPhone\s*14\s*\/\s*15\s*Pro\s*Max\s*\/\s*16\s*Plus/i, 'iPhone 15 Pro Max'],
    [/iPhone\s*12\s*\/\s*13\s*Pro\s*Max\s*\/\s*14\s*Plus/i, 'iPhone 14 Plus'],
    [/iPhone\s*12\s*\/\s*13\s*mini/i, 'iPhone 13 mini'],
    [/iPhone\s*11\s*Pro\s*Max\s*\/\s*XS\s*Max/i, 'iPhone 11 Pro Max'],
    [/iPhone\s*11\s*\/\s*XR/i, 'iPhone 11'],
    [/iPhone\s*X\s*\/\s*XS\s*\/\s*11\s*Pro/i, 'iPhone 11 Pro'],
    [/iPhone\s*8\s*\/\s*SE/i, 'iPhone 8'],
    [/iPhone\s*6\s*\/\s*7\s*\/\s*8/i, 'iPhone 8'],
    [/iPhone\s*SE\s*\/\s*5s/i, 'iPhone SE'],
    [/Xiaomi\s*\/\s*Redmi/i, 'Xiaomi']
];

const UNKNOWN_DEVICE_LABEL = 'Thiết bị không rõ';

function normalizeCleanDeviceName(rawName = '') {
    let text = String(rawName || '').trim();
    if (!text) return UNKNOWN_DEVICE_LABEL;

    // Map Apple hardware identifiers (e.g. iPhone14,5 -> iPhone 13)
    const cleanHwKey = text.split(/\s+/)[0];
    if (APPLE_HARDWARE_CODES[cleanHwKey]) {
        return APPLE_HARDWARE_CODES[cleanHwKey];
    }

    // Legacy multi-model labels with "/" -> keep 1 representative model
    for (const [re, replacement] of LEGACY_MULTI_MODEL_REPLACEMENTS) {
        if (re.test(text)) {
            text = text.replace(re, replacement).trim();
            break;
        }
    }
    if (text.includes('/') && !/Build\//i.test(text) && !/Mozilla\//i.test(text)) {
        const firstPart = text.split('/')[0].trim();
        text = firstPart || text;
    }

    // Strip OS versions, short hashes, build suffixes & browser tails
    text = text
        .replace(/\[(?:Máy\s*#)?[A-F0-9]{4,8}\]/gi, '')
        .replace(/\(\s*(?:iOS|Android|iPadOS|macOS|Windows|Linux)\b[^)]*\)/gi, '')
        .replace(/\(\s*[A-F0-9]{4,8}\s*\)/gi, '')
        .replace(/\(\s*Máy\s*#?[A-F0-9]{4,8}\s*\)/gi, '')
        .replace(/\s+Build\/[^\s)]+/gi, '')
        .replace(/\s+(?:Chrome|Safari|Edge|Edg|Firefox|OPR|Zalo|ZaloMiniApp|AppleWebKit|Mobile)\/\S+/gi, '')
        .replace(/;\s*wv\b/gi, '')
        .replace(/\s{2,}/g, ' ')
        .trim();

    if (/^Mozilla\//i.test(text)) {
        if (/iPad/i.test(text)) return 'iPad';
        if (/iPhone/i.test(text)) return 'iPhone';
        if (/Android/i.test(text)) return 'Điện thoại Android';
        if (/Macintosh|Mac OS/i.test(text)) return 'MacBook';
        if (/Windows/i.test(text)) return 'Windows PC';
    }

    const low = text.toLowerCase();
    if (!text || ['unknown', 'mobile', 'thiết bị di động', 'apple iphone', 'thiết bị không rõ'].includes(low)) {
        return UNKNOWN_DEVICE_LABEL;
    }
    if (['android', 'điện thoại android', 'thiết bị android'].includes(low)) {
        return 'Điện thoại Android';
    }
    if (low === 'ios') return 'iPhone';
    if (low === 'apple ipad' || low === 'ipad') return 'iPad';
    if (low === 'trình duyệt macos' || low === 'macos' || low === 'macbook') return 'MacBook';
    if (low === 'trình duyệt windows' || low === 'windows' || low === 'windows pc') return 'Windows PC';
    if (low === 'trình duyệt linux' || low === 'linux') return 'Linux PC';

    // Map SM-xxx / CPHxxx / etc. when raw code passed
    for (const p of ANDROID_MODEL_PATTERNS) {
        if (p.re.test(text)) {
            if (p.name) return p.name;
            if (!text.toLowerCase().startsWith(p.prefix.toLowerCase())) {
                return `${p.prefix} ${text}`.slice(0, 80);
            }
            break;
        }
    }

    return text.slice(0, 80);
}

function sanitizeSingleDeviceModelName(rawName = '') {
    return normalizeCleanDeviceName(rawName);
}

function detectDeviceType(rawName = '') {
    const t = String(rawName || '').toLowerCase();
    if (/ipad|tablet/.test(t)) return 'tablet';
    if (/macbook|windows pc|linux pc|desktop|trình duyệt/.test(t)) return 'desktop';
    return 'mobile';
}

function stripLeadingEmployeeCodeLabel(rawLabel = '') {
    const clean = String(rawLabel || '').trim();
    if (!clean) return null;
    // Strip legacy "NV001 - Nguyễn Văn An" -> "Nguyễn Văn An"
    const m = clean.match(/^[A-Z0-9_-]{2,20}\s*[-–:|]\s*(.+)$/i);
    if (m && m[1]) {
        return m[1].trim();
    }
    return clean;
}

/**
 * Tạo mã định danh ngắn 4 ký tự in hoa (VD: 8F2A) duy nhất theo deviceId.
 */
function computeDeviceShortTag(deviceId = '') {
    const clean = String(deviceId || '').trim();
    if (!clean) return '0000';
    const hash = crypto.createHash('sha256').update(clean).digest('hex').toUpperCase();
    return hash.slice(-4);
}

/**
 * Chuẩn hóa tên thương mại thiết bị ngắn gọn (KHÔNG gắn iOS/Android version hay mã hash).
 */
function resolveFriendlyDeviceName(input = {}) {
    const safeInput = input && typeof input === 'object' ? input : {};
    const { device_name = '', device_info = null, user_agent = '' } = safeInput;
    const infoObj = device_info && typeof device_info === 'object' ? device_info : safeInput;
    const ua = String(infoObj.userAgent || user_agent || '');

    const explicit = String(
        device_name ||
        infoObj.deviceName || infoObj.device_name || infoObj.deviceModel || ''
    ).trim();
    if (explicit) {
        const cleanedExplicit = normalizeCleanDeviceName(explicit);
        if (cleanedExplicit && cleanedExplicit !== UNKNOWN_DEVICE_LABEL) {
            return cleanedExplicit;
        }
    }

    const rawModel = String(infoObj.model || '').trim();
    if (rawModel && APPLE_HARDWARE_CODES[rawModel]) {
        return APPLE_HARDWARE_CODES[rawModel];
    }

    // 1. iOS
    if (/iPhone|iPad|iPod/i.test(ua) || /iOS/i.test(String(infoObj.platform || ''))) {
        if (/iPad/i.test(ua) || /iPad/i.test(rawModel)) {
            return 'iPad';
        }
        if (rawModel && /iPhone/i.test(rawModel) && !rawModel.includes(',')) {
            const clean = normalizeCleanDeviceName(rawModel);
            if (clean !== UNKNOWN_DEVICE_LABEL) return clean;
        }
        const sw = Number(infoObj.screenWidth || 0);
        const sh = Number(infoObj.screenHeight || 0);
        const dpr = Math.round(Number(infoObj.pixelRatio || 0));
        if (sw > 0 && sh > 0 && dpr > 0) {
            const minSide = Math.min(sw, sh);
            const maxSide = Math.max(sw, sh);
            const key = `${minSide}x${maxSide}@${dpr}`;
            if (IOS_SCREEN_MODEL_MAP[key]) {
                return IOS_SCREEN_MODEL_MAP[key];
            }
        }
        return 'iPhone';
    }

    // 2. Android
    const rawBrand = String(infoObj.brand || '').trim();
    const uaModelMatch = ua.match(/Android\s+[^;]+;\s*([^;)]+)/i);
    const candidateModel = rawModel || (uaModelMatch ? uaModelMatch[1].replace(/\s*Build\/.*$/i, '').trim() : '');

    if (candidateModel && !/^K$/i.test(candidateModel)) {
        for (const p of ANDROID_MODEL_PATTERNS) {
            if (p.re.test(candidateModel)) {
                return normalizeCleanDeviceName(p.name || `${p.prefix} ${candidateModel}`);
            }
        }
        if (rawBrand && !candidateModel.toLowerCase().startsWith(rawBrand.toLowerCase())) {
            return normalizeCleanDeviceName(`${rawBrand} ${candidateModel}`);
        }
        return normalizeCleanDeviceName(candidateModel);
    }

    if (/Android/i.test(ua)) return 'Điện thoại Android';
    if (/Macintosh|Mac OS/i.test(ua)) return 'MacBook';
    if (/Windows/i.test(ua)) return 'Windows PC';
    if (/Linux/i.test(ua)) return 'Linux PC';
    return UNKNOWN_DEVICE_LABEL;
}

/**
 * Phân tách payload định danh thiết bị từ login/check-in thành { deviceId, deviceName, shortTag }.
 */
function parseDeviceIdentity({ device_id = null, device_name = null, device_info = null, user_agent = '' } = {}) {
    let deviceId = '';
    if (device_id && typeof device_id === 'string' && device_id.trim()) {
        deviceId = device_id.trim();
    } else if (device_info && typeof device_info === 'object') {
        const raw = device_info.deviceId || device_info.device_id || '';
        if (raw && String(raw).trim()) {
            deviceId = String(raw).trim();
        } else {
            const joined = [device_info.platform, device_info.model, device_info.userAgent].filter(Boolean).join('|');
            deviceId = joined ? joined : '';
        }
    } else if (typeof device_info === 'string' && device_info.trim()) {
        deviceId = device_info.trim();
    }

    deviceId = deviceId.slice(0, 100);
    const deviceName = resolveFriendlyDeviceName({ device_name, device_info, user_agent });
    const explicitTag = (device_info && typeof device_info === 'object' && device_info.shortTag)
        ? String(device_info.shortTag).trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(-4)
        : '';
    const shortTag = explicitTag.length === 4 ? explicitTag : computeDeviceShortTag(deviceId);

    return {
        deviceId,
        deviceName,
        shortTag
    };
}

function safeParseKnownDevices(rawJson) {
    if (!rawJson) return [];
    if (Array.isArray(rawJson)) return rawJson;
    try {
        const parsed = JSON.parse(rawJson);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function formatVnDateTimeIso(dateVal) {
    if (!dateVal) return null;
    const d = dateVal instanceof Date ? dateVal : new Date(dateVal);
    if (Number.isNaN(d.getTime())) return String(dateVal);
    const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Ho_Chi_Minh',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    }).formatToParts(d);
    const get = (t) => (fmt.find((p) => p.type === t) || {}).value || '00';
    return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}+07:00`;
}

function buildDeviceWarningPayload({
    warningType = 'NONE',
    deviceId = '',
    deviceName = ''
} = {}) {
    // V73: Chỉ bật popup cảnh báo khi phát hiện gian lận dùng chung thiết bị (SHARED_DEVICE),
    // KHÔNG bao giờ bật popup cho NEW_DEVICE hay làm lộ mã tài khoản người kia.
    if (warningType !== 'SHARED_DEVICE') return null;
    const cleanDev = normalizeCleanDeviceName(deviceName || UNKNOWN_DEVICE_LABEL);
    const neutralMsg = `Thiết bị này (${cleanDev}) hiện được ghi nhận đang sử dụng cho hơn một tài khoản nhân sự trong hệ thống. Thao tác của bạn vẫn được ghi nhận; Quản trị viên sẽ đối soát khi cần.`;

    return {
        type: 'SHARED_DEVICE',
        title: 'Cảnh báo dùng chung thiết bị',
        device_id: deviceId || null,
        device_name: cleanDev,
        message: neutralMsg,
        user_message: neutralMsg
    };
}

/**
 * V73: Mô hình phiên thiết bị kiểu Facebook (Live/Off, tối đa 5 máy/người, cảnh báo gian lận SHARED_DEVICE 7 ngày + cooldown 1 lần/ngày).
 */
async function recordEmployeeDeviceActivity(emp, {
    device_id = null,
    device_name = null,
    device_info = null,
    user_agent = '',
    ip_address = '',
    source = 'login',
    action_type = null,
    notify_admin = true,
    dbQuery = query
} = {}) {
    const runQuery = typeof dbQuery === 'function' ? dbQuery : query;
    const parsed = parseDeviceIdentity({ device_id, device_name, device_info, user_agent });
    parsed.deviceName = normalizeCleanDeviceName(parsed.deviceName || UNKNOWN_DEVICE_LABEL);

    if (!parsed.deviceId || !emp || (!emp.ma_nv && !emp.username)) {
        return {
            tracked: false,
            blocked: false,
            warningType: 'NONE',
            deviceWarning: null,
            isMultiDevice: false,
            parsed
        };
    }

    const empKey = emp.ma_nv || emp.username;
    const roleStr = String(emp.role || '').toLowerCase();
    const isAdminActor = roleStr === 'admin' || (!emp.ma_nv && Boolean(emp.username));
    const resolvedActionType = String(
        action_type ||
        (source === 'check_out' ? 'CHECK_OUT' : source === 'check_in' ? 'CHECK_IN' : source === 'session_sync' ? 'SESSION_SYNC' : 'LOGIN')
    ).toUpperCase();

    const now = new Date();
    let warningType = 'NONE';
    let sharedPeer = null;
    let sessionList = [];

    try {
        if (!isAdminActor) {
            // V73 Fraud-Only: CHỈ cảnh báo khi cùng device_id được dùng cho >= 2 tài khoản nhân sự active khác nhau trong 7 ngày gần nhất
            const peerSessionRows = await runQuery(
                `SELECT s.user_id AS ma_nv, e.ho_ten
                 FROM user_device_sessions s
                 INNER JOIN employees e ON e.ma_nv = s.user_id
                 WHERE s.user_id != ?
                   AND s.device_id = ?
                   AND s.last_seen_at >= DATE_SUB(NOW(), INTERVAL ${SHARED_DEVICE_LOOKBACK_DAYS} DAY)
                   AND (e.status IS NULL OR e.status != 'inactive')
                   AND COALESCE(e.is_locked, 0) = 0
                   AND (e.role IS NULL OR e.role != 'admin')
                 ORDER BY s.last_seen_at DESC, s.id DESC
                 LIMIT 1`,
                [empKey, parsed.deviceId]
            ).catch(() => []);

            if (peerSessionRows && peerSessionRows.length > 0) {
                sharedPeer = peerSessionRows[0];
            } else {
                const peerLogRows = await runQuery(
                    `SELECT udl.employee_id AS ma_nv, e.ho_ten
                     FROM user_device_logs udl
                     INNER JOIN employees e ON e.ma_nv = udl.employee_id
                     WHERE udl.employee_id != ?
                       AND udl.device_id = ?
                       AND udl.created_at >= DATE_SUB(NOW(), INTERVAL ${SHARED_DEVICE_LOOKBACK_DAYS} DAY)
                       AND (e.status IS NULL OR e.status != 'inactive')
                       AND COALESCE(e.is_locked, 0) = 0
                       AND (e.role IS NULL OR e.role != 'admin')
                     ORDER BY udl.created_at DESC, udl.id DESC
                     LIMIT 1`,
                    [empKey, parsed.deviceId]
                ).catch(() => []);
                if (peerLogRows && peerLogRows.length > 0) {
                    sharedPeer = peerLogRows[0];
                }
            }

            if (sharedPeer && sharedPeer.ma_nv) {
                warningType = 'SHARED_DEVICE';
            }
        }

        const cleanPeerName = sharedPeer ? String(sharedPeer.ho_ten || '').trim() || null : null;
        const cleanDevType = detectDeviceType(parsed.deviceName);
        const sessionAction = resolvedActionType === 'SESSION_SYNC' ? 'SESSION_SYNC' : resolvedActionType;

        // UPSERT duy nhất theo (user_id, device_id) trong user_device_sessions
        await runQuery(
            `INSERT INTO user_device_sessions
             (user_id, user_role, device_id, device_name, device_type, ip_address, last_action, warning_type, shared_with_user_id, shared_with_user_name, is_active, last_seen_at, logged_out_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW(), NULL)
             ON DUPLICATE KEY UPDATE
                user_role = VALUES(user_role),
                device_name = VALUES(device_name),
                device_type = VALUES(device_type),
                ip_address = COALESCE(NULLIF(VALUES(ip_address), ''), ip_address),
                last_action = CASE WHEN VALUES(last_action) = 'SESSION_SYNC' THEN last_action ELSE VALUES(last_action) END,
                warning_type = CASE WHEN VALUES(warning_type) = 'SHARED_DEVICE' THEN 'SHARED_DEVICE' ELSE warning_type END,
                shared_with_user_id = COALESCE(VALUES(shared_with_user_id), shared_with_user_id),
                shared_with_user_name = COALESCE(VALUES(shared_with_user_name), shared_with_user_name),
                is_active = 1,
                last_seen_at = NOW(),
                logged_out_at = NULL`,
            [
                empKey,
                isAdminActor ? 'admin' : (roleStr || 'worker'),
                parsed.deviceId.slice(0, 128),
                parsed.deviceName.slice(0, 255),
                cleanDevType,
                ip_address ? String(ip_address).slice(0, 64) : null,
                sessionAction.slice(0, 32),
                isAdminActor ? 'NONE' : warningType,
                isAdminActor ? null : (sharedPeer?.ma_nv || null),
                isAdminActor ? null : (cleanPeerName ? cleanPeerName.slice(0, 255) : null)
            ]
        ).catch(() => {});

        // Chống tràn bộ nhớ DB: Giữ tối đa MAX_DEVICES_PER_USER = 5 thiết bị gần nhất cho user_id
        const overflowRows = await runQuery(
            `SELECT id FROM user_device_sessions
             WHERE user_id = ?
             ORDER BY last_seen_at DESC, id DESC
             LIMIT 50 OFFSET ?`,
            [empKey, MAX_DEVICES_PER_USER]
        ).catch(() => []);
        if (Array.isArray(overflowRows) && overflowRows.length > 0) {
            const overflowIds = overflowRows.map((r) => r.id).filter(Boolean);
            if (overflowIds.length > 0) {
                const ph = overflowIds.map(() => '?').join(',');
                await runQuery(`DELETE FROM user_device_sessions WHERE id IN (${ph})`, overflowIds).catch(() => {});
            }
        }

        if (!isAdminActor) {
            const currentSessions = await runQuery(
                `SELECT device_id, device_name, ip_address, last_action, warning_type, shared_with_user_id, shared_with_user_name, is_active, last_seen_at, created_at
                 FROM user_device_sessions
                 WHERE user_id = ?
                 ORDER BY last_seen_at DESC, id DESC
                 LIMIT ?`,
                [empKey, MAX_DEVICES_PER_USER]
            ).catch(() => []);

            sessionList = (currentSessions || []).map((s) => ({
                device_id: s.device_id,
                device_name: normalizeCleanDeviceName(s.device_name || s.device_id),
                short_tag: computeDeviceShortTag(s.device_id),
                first_seen: s.created_at ? new Date(s.created_at).toISOString() : now.toISOString(),
                last_seen: s.last_seen_at ? new Date(s.last_seen_at).toISOString() : now.toISOString(),
                ip: s.ip_address || '',
                source: String(s.last_action || 'login').toLowerCase(),
                is_active: Number(s.is_active) === 1
            }));

            const hasSharedAny = (currentSessions || []).some((s) => s.warning_type === 'SHARED_DEVICE') || warningType === 'SHARED_DEVICE';
            const nextMultiAlert = hasSharedAny ? 1 : 0;

            await runQuery(
                `UPDATE employees
                 SET last_login_device_id = ?,
                     last_login_device_name = ?,
                     last_login_at = ?,
                     known_devices_json = ?,
                     multi_device_alert = ?
                 WHERE ma_nv = ?`,
                [
                    parsed.deviceId,
                    parsed.deviceName,
                    now,
                    JSON.stringify(sessionList),
                    nextMultiAlert,
                    empKey
                ]
            ).catch(() => {});

            emp.last_login_device_id = parsed.deviceId;
            emp.last_login_device_name = parsed.deviceName;
            emp.last_login_at = now;
            emp.known_devices_json = JSON.stringify(sessionList);
            emp.multi_device_alert = nextMultiAlert;
            invalidateUserCache(empKey);

            // Lưu audit ngắn gọn vào user_device_logs (không lưu SESSION_SYNC trùng lặp & không lộ mã nhân sự trong label)
            if (resolvedActionType !== 'SESSION_SYNC') {
                await runQuery(
                    `INSERT INTO user_device_logs
                     (employee_id, device_id, device_name, action_type, warning_type, shared_with_user_id, shared_with_user_label, ip_address, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        empKey,
                        parsed.deviceId.slice(0, 128),
                        parsed.deviceName.slice(0, 255),
                        resolvedActionType,
                        warningType,
                        sharedPeer?.ma_nv || null,
                        cleanPeerName ? cleanPeerName.slice(0, 255) : null,
                        ip_address ? String(ip_address).slice(0, 64) : null,
                        now
                    ]
                ).catch(() => {});
            }

            // V73: CHỈ bắn thông báo Admin khi gian lận dùng chung thiết bị (SHARED_DEVICE),
            // dùng Họ tên đầy đủ + tên thiết bị rút gọn, cooldown tối đa 1 thông báo/ngày cho cặp (device_id, employee_id)
            if (notify_admin && resolvedActionType !== 'SESSION_SYNC' && warningType === 'SHARED_DEVICE' && sharedPeer) {
                const actionLabel =
                    resolvedActionType === 'CHECK_IN'
                        ? 'Chấm công Vào'
                        : resolvedActionType === 'CHECK_OUT'
                            ? 'Chấm công Ra'
                            : 'Đăng nhập';
                const empDisplayName = String(emp.ho_ten || 'Nhân viên').trim();
                const peerDisplayName = cleanPeerName || 'Nhân sự khác';
                const notifTitle = `Cảnh báo dùng chung thiết bị: ${empDisplayName}`.slice(0, 255);
                const notifMessage = `${empDisplayName} và ${peerDisplayName} cùng sử dụng thiết bị ${parsed.deviceName} (${actionLabel}).`.slice(0, 500);
                const vnDate = getVietnamDateString(now);
                const dailyKey = `shared_dev:${empKey}:${parsed.shortTag}:${vnDate}`.slice(0, 118);

                const existingRecentAlert = await runQuery(
                    `SELECT id FROM user_notifications
                     WHERE recipient_ma_nv = 'ADMIN'
                       AND category = 'device'
                       AND (
                         alert_key = ?
                         OR (target_ma_nv = ? AND target_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR))
                       )
                     LIMIT 1`,
                    [dailyKey, empKey, parsed.deviceId.slice(0, 64)]
                ).catch(() => []);

                if (!existingRecentAlert || existingRecentAlert.length === 0) {
                    await runQuery(
                        `INSERT IGNORE INTO user_notifications
                         (recipient_ma_nv, alert_key, type, category, severity, title, message, target_ma_nv, target_tab, target_subtab, target_id, is_read)
                         VALUES ('ADMIN', ?, 'DEVICE_SHARED_DEVICE', 'device', 'critical', ?, ?, ?, 'management', 'employees', ?, 0)`,
                        [
                            dailyKey,
                            notifTitle,
                            notifMessage,
                            empKey,
                            parsed.deviceId.slice(0, 64)
                        ]
                    ).catch(() => {});
                }
            }
        }
    } catch (err) {
        console.error('[DeviceIdentityHelper] Soft device tracking warning:', err.message);
    }

    const deviceWarning = !isAdminActor
        ? buildDeviceWarningPayload({
              warningType,
              deviceId: parsed.deviceId,
              deviceName: parsed.deviceName
          })
        : null;

    return {
        tracked: true,
        blocked: false,
        warningType: isAdminActor ? 'NONE' : warningType,
        deviceWarning,
        sharedPeer,
        isMultiDevice: Boolean(emp?.multi_device_alert),
        parsed,
        knownDevices: sessionList
    };
}

/**
 * Đánh dấu 1 thiết bị chuyển ngay sang Ngoại tuyến (is_active = 0) khi người dùng bấm Đăng xuất.
 */
async function markDeviceSessionLoggedOut(user, deviceId = null) {
    if (!user || (!user.ma_nv && !user.username)) {
        return { updated: 0 };
    }
    const userId = String(user.ma_nv || user.username).trim();
    const cleanDevId = deviceId ? String(deviceId).trim().slice(0, 128) : '';

    const sql = cleanDevId
        ? `UPDATE user_device_sessions
           SET is_active = 0, logged_out_at = NOW(), last_action = 'LOGOUT'
           WHERE user_id = ? AND device_id = ?`
        : `UPDATE user_device_sessions
           SET is_active = 0, logged_out_at = NOW(), last_action = 'LOGOUT'
           WHERE user_id = ? AND is_active = 1`;
    const params = cleanDevId ? [userId, cleanDevId] : [userId];

    const res = await query(sql, params).catch(() => ({ affectedRows: 0 }));
    return { updated: Number(res?.affectedRows || 0) };
}

/**
 * Lấy danh sách tối đa 5 phiên thiết bị kiểu Facebook (ONLINE / OFFLINE) của nhân sự.
 */
async function getEmployeeDeviceSessions(empKey) {
    const cleanId = String(empKey || '').trim();
    if (!cleanId) return [];

    const rows = await query(
        `SELECT s.id, s.user_id, s.device_id, s.device_name, s.device_type,
                s.ip_address, s.last_action, s.warning_type,
                s.shared_with_user_id, s.shared_with_user_name,
                pe.ho_ten AS peer_ho_ten,
                s.is_active, s.last_seen_at, s.logged_out_at, s.created_at,
                CASE
                    WHEN COALESCE(s.is_active, 0) = 1
                     AND TIMESTAMPDIFF(SECOND, s.last_seen_at, NOW()) <= ?
                    THEN 1 ELSE 0
                END AS db_is_online
         FROM user_device_sessions s
         LEFT JOIN employees pe ON pe.ma_nv = s.shared_with_user_id
         WHERE s.user_id = ?
         ORDER BY s.last_seen_at DESC, s.id DESC
         LIMIT ?`,
        [DEVICE_ONLINE_WINDOW_MINUTES * 60, cleanId, MAX_DEVICES_PER_USER]
    ).catch(() => []);

    return (rows || []).map((row) => {
        const isOnline = Number(row.db_is_online) === 1;
        const cleanModel = normalizeCleanDeviceName(row.device_name || row.device_id);
        const isShared = String(row.warning_type || '').toUpperCase() === 'SHARED_DEVICE';
        const sharedName = isShared
            ? (row.peer_ho_ten || stripLeadingEmployeeCodeLabel(row.shared_with_user_name) || null)
            : null;
        return {
            id: row.id,
            device_id: row.device_id,
            device_name: cleanModel,
            device_type: row.device_type || detectDeviceType(cleanModel),
            short_tag: computeDeviceShortTag(row.device_id),
            action_type: row.last_action || 'LOGIN',
            last_action: row.last_action || 'LOGIN',
            warning_type: isShared ? 'SHARED_DEVICE' : 'NONE',
            shared_with_name: sharedName,
            shared_with_user_label: sharedName,
            ip_address: row.ip_address || null,
            status: isOnline ? 'ONLINE' : 'OFFLINE',
            is_online: isOnline,
            is_active: Number(row.is_active) === 1,
            status_label: isOnline ? 'Đang hoạt động' : 'Ngoại tuyến',
            last_seen_at: formatVnDateTimeIso(row.last_seen_at),
            logged_out_at: row.logged_out_at ? formatVnDateTimeIso(row.logged_out_at) : null,
            created_at: formatVnDateTimeIso(row.last_seen_at || row.created_at)
        };
    });
}

/**
 * Admin Reset toàn bộ lịch sử & phiên thiết bị của 1 nhân sự + thu hồi JWT token cũ.
 */
async function resetSingleUserDevices(userId, currentUser = null) {
    const targetId = String(userId || '').trim();
    if (!targetId) {
        const err = new Error('Thiếu mã nhân sự cần reset thiết bị!');
        err.statusCode = 400;
        throw err;
    }

    const empRows = await query(
        'SELECT ma_nv, ho_ten, role FROM employees WHERE ma_nv = ? LIMIT 1',
        [targetId]
    );
    if (!empRows || empRows.length === 0) {
        const err = new Error('Không tìm thấy nhân viên!');
        err.statusCode = 404;
        throw err;
    }
    const emp = empRows[0];
    if (String(emp.role || '').toLowerCase() === 'admin') {
        const err = new Error('Không áp dụng reset thiết bị cá nhân cho tài khoản Quản trị viên!');
        err.statusCode = 400;
        throw err;
    }

    await query('DELETE FROM user_device_sessions WHERE user_id = ?', [emp.ma_nv]).catch(() => {});
    await query('DELETE FROM user_device_logs WHERE employee_id = ?', [emp.ma_nv]).catch(() => {});
    await query(
        `UPDATE employees
         SET bound_device_id = NULL,
             bound_device_name = NULL,
             primary_device_set_at = NULL,
             last_login_device_id = NULL,
             last_login_device_name = NULL,
             last_login_at = NULL,
             pending_device_id = NULL,
             pending_device_name = NULL,
             device_change_reason = NULL,
             known_devices_json = '[]',
             multi_device_alert = 0,
             token_version = COALESCE(token_version, 1) + 1
         WHERE ma_nv = ?`,
        [emp.ma_nv]
    );
    await query(
        `DELETE FROM user_notifications
         WHERE recipient_ma_nv = 'ADMIN' AND category = 'device' AND target_ma_nv = ?`,
        [emp.ma_nv]
    ).catch(() => {});
    invalidateUserCache(emp.ma_nv);

    await logAuditEvent({
        actor_id: currentUser?.username || currentUser?.ma_nv || 'admin',
        actor_role: 'admin',
        action: 'ADMIN_RESET_USER_DEVICES',
        resource: 'employee_device',
        details: { target_ma_nv: emp.ma_nv, target_name: emp.ho_ten, token_revoked: true }
    });

    return {
        success: true,
        data: { ma_nv: emp.ma_nv, ho_ten: emp.ho_ten, devices_cleared: true, token_revoked: true },
        message: `Đã xóa sạch danh sách thiết bị và đăng xuất toàn bộ phiên của ${emp.ho_ten}!`
    };
}

/**
 * Admin Reset sạch toàn bộ phiên thiết bị của tất cả nhân viên (loại trừ Admin hiện tại để không tự văng).
 */
async function resetAllEmployeesDevices(currentUser = null, currentDeviceId = null) {
    const adminId = String(currentUser?.username || currentUser?.ma_nv || 'admin').trim();
    const cleanAdminDevId = currentDeviceId ? String(currentDeviceId).trim().slice(0, 128) : '';

    if (cleanAdminDevId) {
        await query(
            `DELETE FROM user_device_sessions
             WHERE NOT (user_role = 'admin' AND user_id = ? AND device_id = ?)`,
            [adminId, cleanAdminDevId]
        ).catch(() => {});
    } else {
        await query(
            `DELETE FROM user_device_sessions
             WHERE user_role != 'admin' AND user_id != ?`,
            [adminId]
        ).catch(() => {});
    }

    await query(
        `DELETE FROM user_device_logs
         WHERE employee_id IN (SELECT ma_nv FROM employees WHERE role IS NULL OR role != 'admin')`
    ).catch(() => {});

    const updRes = await query(
        `UPDATE employees
         SET bound_device_id = NULL,
             bound_device_name = NULL,
             primary_device_set_at = NULL,
             last_login_device_id = NULL,
             last_login_device_name = NULL,
             last_login_at = NULL,
             pending_device_id = NULL,
             pending_device_name = NULL,
             device_change_reason = NULL,
             known_devices_json = '[]',
             multi_device_alert = 0,
             token_version = COALESCE(token_version, 1) + 1
         WHERE role IS NULL OR role != 'admin'`
    );

    await query(
        `DELETE FROM user_notifications WHERE recipient_ma_nv = 'ADMIN' AND category = 'device'`
    ).catch(() => {});
    invalidateUserCache();

    const affected = Number(updRes?.affectedRows || 0);
    await logAuditEvent({
        actor_id: adminId,
        actor_role: 'admin',
        action: 'ADMIN_RESET_ALL_DEVICES',
        resource: 'employee_device',
        details: { affected_employees: affected, excluded_admin: adminId, token_revoked: true }
    });

    return {
        success: true,
        data: { affected_employees: affected, admin_session_preserved: true },
        message: `Đã xóa sạch lịch sử thiết bị và đăng xuất toàn bộ ${affected} tài khoản nhân sự!`
    };
}

module.exports = {
    UNKNOWN_DEVICE_LABEL,
    MAX_DEVICES_PER_USER,
    DEVICE_ONLINE_WINDOW_MINUTES,
    SHARED_DEVICE_LOOKBACK_DAYS,
    normalizeCleanDeviceName,
    sanitizeSingleDeviceModelName,
    detectDeviceType,
    stripLeadingEmployeeCodeLabel,
    computeDeviceShortTag,
    resolveFriendlyDeviceName,
    parseDeviceIdentity,
    safeParseKnownDevices,
    formatVnDateTimeIso,
    buildDeviceWarningPayload,
    recordEmployeeDeviceActivity,
    markDeviceSessionLoggedOut,
    getEmployeeDeviceSessions,
    resetSingleUserDevices,
    resetAllEmployeesDevices
};

