const crypto = require('crypto');
const { query, withTransaction } = require('../config/db');
const { SAFE_EMPLOYEE_FIELDS, resolveUserRole, logAuditEvent, invalidateUserCache, getAccountantPermissions } = require('../middlewares/authMiddleware');
const { sanitizeBankCardInput } = require('../utils/bankValidator');
const { sanitizeAvatarInput } = require('../utils/avatarValidator');
const { hashPassword, validatePasswordPolicy } = require('../utils/passwordHelper');
const { parseStrictVndAmount } = require('../utils/currencyHelper');
const { logWarning } = require('../utils/structuredLogger');
const departmentService = require('./departmentService');
const {
    computeDeviceShortTag,
    resolveFriendlyDeviceName,
    normalizeCleanDeviceName,
    sanitizeSingleDeviceModelName,
    safeParseKnownDevices,
    formatVnDateTimeIso,
    getEmployeeDeviceSessions,
    resetSingleUserDevices
} = require('../utils/deviceIdentityHelper');

function normalizePhone(raw) {
    if (raw === undefined || raw === null) return null;
    const trimmed = String(raw).trim().replace(/\s+/g, '');
    if (!trimmed) return null;
    return trimmed.slice(0, 30);
}

function normalizeUsername(raw) {
    if (raw === undefined || raw === null) return null;
    const trimmed = String(raw).trim();
    if (!trimmed) return null;
    return trimmed.slice(0, 100);
}

async function assertUniqueLoginIdentity({ phone = null, login_username = null, excludeMaNv = null, excludeAdminUsername = null } = {}) {
    if (login_username) {
        const cleanU = login_username.trim();
        const empDup = await query(
            'SELECT ma_nv FROM employees WHERE (LOWER(login_username) = LOWER(?) OR LOWER(ma_nv) = LOWER(?) OR phone = ?) AND (? IS NULL OR ma_nv != ?) LIMIT 1',
            [cleanU, cleanU, cleanU, excludeMaNv, excludeMaNv]
        );
        if (empDup && empDup.length > 0) {
            const err = new Error(`Tài khoản đăng nhập "${cleanU}" đã được sử dụng bởi nhân viên ${empDup[0].ma_nv}!`);
            err.statusCode = 409;
            err.code = 'DUPLICATE_USERNAME';
            throw err;
        }
        const admDup = await query(
            'SELECT username FROM admins WHERE (LOWER(username) = LOWER(?) OR LOWER(login_username) = LOWER(?) OR phone = ?) AND (? IS NULL OR username != ?) LIMIT 1',
            [cleanU, cleanU, cleanU, excludeAdminUsername, excludeAdminUsername]
        );
        if (admDup && admDup.length > 0) {
            const err = new Error(`Tài khoản đăng nhập "${cleanU}" đã tồn tại trên hệ thống!`);
            err.statusCode = 409;
            err.code = 'DUPLICATE_USERNAME';
            throw err;
        }
    }

    if (phone) {
        const cleanP = phone.trim();
        const phoneEmpDup = await query(
            'SELECT ma_nv FROM employees WHERE (phone = ? OR LOWER(login_username) = LOWER(?)) AND (? IS NULL OR ma_nv != ?) LIMIT 1',
            [cleanP, cleanP, excludeMaNv, excludeMaNv]
        );
        if (phoneEmpDup && phoneEmpDup.length > 0) {
            const err = new Error(`Số điện thoại "${cleanP}" đã được gắn cho nhân viên ${phoneEmpDup[0].ma_nv}!`);
            err.statusCode = 409;
            err.code = 'DUPLICATE_PHONE';
            throw err;
        }
        const phoneAdmDup = await query(
            'SELECT username FROM admins WHERE (phone = ? OR LOWER(login_username) = LOWER(?) OR LOWER(username) = LOWER(?)) AND (? IS NULL OR username != ?) LIMIT 1',
            [cleanP, cleanP, cleanP, excludeAdminUsername, excludeAdminUsername]
        );
        if (phoneAdmDup && phoneAdmDup.length > 0) {
            const err = new Error(`Số điện thoại "${cleanP}" đã được sử dụng bởi tài khoản khác!`);
            err.statusCode = 409;
            err.code = 'DUPLICATE_PHONE';
            throw err;
        }
    }
}

function normalizeOptionalTime(rawVal, label = 'Giờ làm việc riêng') {
    if (rawVal === null || rawVal === '') return null;
    const trimmed = String(rawVal).trim();
    const match = trimmed.match(/^(\d{1,2}):(\d{2})/);
    if (!match) {
        const error = new Error(`${label} không đúng định dạng HH:mm!`);
        error.statusCode = 400;
        throw error;
    }
    const hh = parseInt(match[1], 10);
    const mm = parseInt(match[2], 10);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
        const error = new Error(`${label} không hợp lệ!`);
        error.statusCode = 400;
        throw error;
    }
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function parseCleanIntegerAmount(rawVal, fieldName = 'số tiền', { strict = true } = {}) {
    if (rawVal === undefined || rawVal === null || rawVal === '') return 0;
    try {
        return parseStrictVndAmount(rawVal, { fieldName, allowNegative: false });
    } catch (err) {
        if (strict) throw err;
        return 0;
    }
}

function normalizeCustomAllowances(rawVal, empFallback = null, { strict = true } = {}) {
    if (rawVal !== undefined && rawVal !== null) {
        let arr = [];
        if (Array.isArray(rawVal)) {
            arr = rawVal;
        } else if (typeof rawVal === 'string') {
            const trimmed = rawVal.trim();
            if (trimmed) {
                try {
                    const parsed = JSON.parse(trimmed);
                    if (Array.isArray(parsed)) arr = parsed;
                } catch {
                    arr = [];
                }
            }
        }
        return arr
            .map((item, idx) => {
                if (!item || typeof item !== 'object') return null;
                const name = String(item.name || item.label || '').trim().slice(0, 100);
                const amount = parseCleanIntegerAmount(item.amount, 'custom_allowances.amount', { strict });
                if (!name || amount <= 0) return null;
                return {
                    id: String(item.id || `alw_${idx + 1}`).trim().slice(0, 40),
                    name,
                    amount
                };
            })
            .filter(Boolean);
    }

    if (empFallback && typeof empFallback === 'object') {
        const legacyDefs = [
            { id: 'alw_an_trua', name: 'Phụ cấp ăn trưa', val: empFallback.phu_cap_an_trua },
            { id: 'alw_xang_xe', name: 'Phụ cấp xăng xe', val: empFallback.phu_cap_xang_xe },
            { id: 'alw_nha_o', name: 'Phụ cấp nhà ở', val: empFallback.phu_cap_nha_o },
            { id: 'alw_thuong_htcv', name: 'Thưởng hoàn thành công việc', val: empFallback.thuong_htcv },
            { id: 'alw_trach_nhiem', name: 'Phụ cấp trách nhiệm', val: empFallback.phu_cap_trach_nhiem },
            { id: 'alw_tiep_khach', name: 'Phụ cấp điện thoại / tiếp khách', val: empFallback.phu_cap_tiep_khach }
        ];
        return legacyDefs
            .map((d) => ({
                id: d.id,
                name: d.name,
                amount: parseCleanIntegerAmount(d.val, d.id, { strict })
            }))
            .filter((item) => item.amount > 0);
    }
    return [];
}

async function mergeAllowancePresetsIntoCompanySettings(customAllowances = []) {
    if (!Array.isArray(customAllowances) || customAllowances.length === 0) return;
    try {
        const csRows = await query('SELECT id, allowance_presets FROM company_settings LIMIT 1').catch(() => []);
        if (!csRows || csRows.length === 0) return;
        const cs = csRows[0];
        let currentPresets = [
            'Phụ cấp ăn trưa',
            'Phụ cấp xăng xe',
            'Phụ cấp nhà ở',
            'Phụ cấp điện thoại',
            'Phụ cấp công trình',
            'Phụ cấp trách nhiệm'
        ];
        if (cs.allowance_presets) {
            try {
                const parsed = JSON.parse(cs.allowance_presets);
                if (Array.isArray(parsed) && parsed.length > 0) {
                    currentPresets = parsed.map((x) => String(x || '').trim()).filter(Boolean);
                }
            } catch (err) {
                logWarning('EMP_ALLOWANCE_PRESETS_PARSE', 'Invalid allowance_presets JSON in company_settings', err);
            }
        }
        const existingLower = new Set(currentPresets.map((p) => p.toLowerCase()));
        let added = false;
        for (const item of customAllowances) {
            const name = String(item?.name || '').trim();
            if (name && !existingLower.has(name.toLowerCase())) {
                currentPresets.push(name);
                existingLower.add(name.toLowerCase());
                added = true;
            }
        }
        if (added) {
            await query('UPDATE company_settings SET allowance_presets = ? WHERE id = ?', [
                JSON.stringify(currentPresets.slice(0, 30)),
                cs.id
            ]).catch((err) => {
                logWarning('EMP_ALLOWANCE_PRESETS_SAVE', 'Failed to persist merged allowance presets', err);
            });
        }
    } catch (err) {
        logWarning('EMP_ALLOWANCE_PRESETS_SYNC', 'Failed to sync custom allowances to company presets', err);
    }
}

const sanitizeEmployeeRecord = (emp, monthlyQuota = 1, paidUsageMap = null) => {
    if (!emp) return emp;
    const base = {
        ...emp,
        phone: emp.phone || emp.dien_thoai || null,
        login_username: emp.login_username || emp.phone || emp.ma_nv,
        avatar_url: emp.avatar_url || null,
        theme_preference: emp.theme_preference === 'dark' ? 'dark' : 'light',
        bank_code: emp.bank_code || null,
        bank_name: emp.bank_name || null,
        bank_account_number: emp.bank_account_number || null,
        bank_account_name: emp.bank_account_name || null,
        custom_allowances: normalizeCustomAllowances(emp.custom_allowances, emp, { strict: false })
    };
    if (base.role === 'admin') {
        return {
            ...base,
            custom_allowances: [],
            bound_device_id: null,
            bound_device_name: null,
            current_device: null,
            pending_device_id: null,
            pending_device_name: null,
            device_change_reason: null,
            known_devices_json: null,
            device_history: [],
            multi_device_alert: 0,
            device_binding_mode: null,
            monthly_paid_leave_limit: 0,
            current_month_paid_leave_used: 0
        };
    }
    const rawHistory = safeParseKnownDevices(base.known_devices_json);
    const deviceHistory = rawHistory.slice(-5).map((d) => ({
        ...d,
        device_name: normalizeCleanDeviceName(d?.device_name || d?.device_id || '')
    }));
    const rawLastName = base.last_login_device_name || base.bound_device_name || null;
    const cleanLastName = rawLastName ? normalizeCleanDeviceName(rawLastName) : null;
    const latestHistName = deviceHistory.length > 0 && deviceHistory[deviceHistory.length - 1]?.device_name
        ? deviceHistory[deviceHistory.length - 1].device_name
        : null;
    base.bound_device_name = cleanLastName;
    base.last_login_device_id = base.last_login_device_id || null;
    base.last_login_device_name = cleanLastName;
    base.last_login_at = base.last_login_at || null;
    base.must_change_password = Boolean(base.must_change_password);
    base.device_history = deviceHistory;
    base.current_device = cleanLastName || latestHistName || null;
    base.monthly_paid_leave_limit = monthlyQuota;
    base.current_month_paid_leave_used = paidUsageMap ? (paidUsageMap.get(base.ma_nv) || 0) : 0;
    return base;
};

async function fetchCurrentMonthPaidLeaveUsageMap(maNvs = []) {
    const csRows = await query('SELECT monthly_paid_leave_limit FROM company_settings LIMIT 1').catch(() => []);
    const rawLimit = csRows?.[0]?.monthly_paid_leave_limit;
    const monthlyQuota = (rawLimit !== undefined && rawLimit !== null && rawLimit !== '')
        ? Math.max(0, Number(rawLimit) || 0)
        : 1;
    const usageByEmp = new Map();
    if (!Array.isArray(maNvs) || maNvs.length === 0) {
        return { monthlyQuota, usageByEmp };
    }
    const { getVietnamDateParts } = require('../utils/timeHelper');
    const vnNow = getVietnamDateParts(new Date());
    const requestService = require('./requestService');
    const fullMap = await requestService.getPaidLeaveUsageMap(maNvs).catch(() => new Map());
    for (const empId of maNvs) {
        const entry = fullMap.get(`${empId}|${vnNow.year}-${vnNow.month}`);
        if (entry && Number.isFinite(Number(entry.approvedCount)) && entry.approvedCount > 0) {
            usageByEmp.set(empId, entry.approvedCount);
        }
    }
    return { monthlyQuota, usageByEmp };
}

const SENSITIVE_COMPENSATION_FIELDS = [
    'luong_cb',
    'phu_cap_an_trua',
    'phu_cap_xang_xe',
    'phu_cap_nha_o',
    'thuong_htcv',
    'phu_cap_trach_nhiem',
    'phu_cap_tiep_khach',
    'custom_allowances',
    'bank_code',
    'bank_name',
    'bank_account_number',
    'bank_account_name'
];

async function shouldMaskCompensationFields(current_user) {
    if (!current_user) return false;
    const role = String(current_user.role === 'employee' ? 'worker' : (current_user.role || '')).toLowerCase();
    if (role !== 'accountant') return false;
    const perms = await getAccountantPermissions();
    return !(perms && (perms.payroll_view_all === true || perms.payroll_view_all === 1));
}

function stripSensitiveCompensationFields(record) {
    if (!record || typeof record !== 'object') return record;
    const scoped = { ...record };
    for (const field of SENSITIVE_COMPENSATION_FIELDS) {
        delete scoped[field];
    }
    return scoped;
}

class EmployeeService {
    async getAllEmployees(pagination = {}, current_user = null) {
        const maskSensitive = await shouldMaskCompensationFields(current_user);
        const limit = Math.min(200, Math.max(1, parseInt(pagination.limit, 10) || 200));
        const page = Math.max(1, parseInt(pagination.page, 10) || 1);
        const offset = (page - 1) * limit;
        const includeDeleted = Boolean(pagination && pagination.includeDeleted);

        const whereClause = includeDeleted ? '' : 'WHERE deleted_at IS NULL ';
        const sql = `SELECT ${SAFE_EMPLOYEE_FIELDS} FROM employees ${whereClause}ORDER BY ma_nv ASC LIMIT ? OFFSET ?`;
        const results = (await query(sql, [limit, offset])) || [];
        const { monthlyQuota, usageByEmp } = await fetchCurrentMonthPaidLeaveUsageMap(results.map((r) => r.ma_nv));
        return results.map((r) => {
            const sanitized = sanitizeEmployeeRecord(r, monthlyQuota, usageByEmp);
            return maskSensitive ? stripSensitiveCompensationFields(sanitized) : sanitized;
        });
    }

    async getEmployeeById(ma_nv, current_user = null) {
        const maskSensitive = await shouldMaskCompensationFields(current_user);
        const sql = `SELECT ${SAFE_EMPLOYEE_FIELDS} FROM employees WHERE ma_nv = ? LIMIT 1`;
        const results = await query(sql, [ma_nv]);
        if (!results || results.length === 0) return null;
        const { monthlyQuota, usageByEmp } = await fetchCurrentMonthPaidLeaveUsageMap([ma_nv]);
        const sanitized = sanitizeEmployeeRecord(results[0], monthlyQuota, usageByEmp);
        return maskSensitive ? stripSensitiveCompensationFields(sanitized) : sanitized;
    }

    async createEmployee(data, current_user = null) {
        const {
            ma_nv, ho_ten, ngay_sinh, dien_thoai, phone, login_username, email, chuc_danh, department, role,
            ngay_bat_dau_lam, ngay_chinh_thuc, luong_cb,
            phu_cap_an_trua, phu_cap_xang_xe, phu_cap_nha_o,
            thuong_htcv, phu_cap_trach_nhiem, phu_cap_tiep_khach, custom_allowances, has_insurance,
            status, is_locked, custom_start_time, custom_end_time
        } = data;

        const cleanPhone = normalizePhone(phone !== undefined ? phone : dien_thoai);
        let finalMaNv = String(ma_nv || '').trim().toUpperCase().slice(0, 20);
        if (!finalMaNv && cleanPhone) {
            finalMaNv = `NV${cleanPhone.replace(/\D/g, '').slice(-6)}`.slice(0, 20);
        }
        if (!finalMaNv) {
            const err = new Error('Vui lòng nhập Mã nhân viên hoặc Số điện thoại!');
            err.statusCode = 400;
            throw err;
        }
        const finalLoginUsername = normalizeUsername(login_username) || cleanPhone || finalMaNv;

        await assertUniqueLoginIdentity({
            phone: cleanPhone,
            login_username: finalLoginUsername,
            excludeMaNv: null
        });

        const cleanCustomStart = custom_start_time !== undefined ? normalizeOptionalTime(custom_start_time, 'Giờ vào ca riêng') : null;
        const cleanCustomEnd = custom_end_time !== undefined ? normalizeOptionalTime(custom_end_time, 'Giờ tan ca riêng') : null;

        // Chỉ Quản trị viên (Admin) mới có quyền gán role 'accountant' hoặc 'admin' (Chống Mass Assignment & Privilege Escalation)
        let normalizedRole = 'worker';
        if (current_user && current_user.role === 'admin') {
            normalizedRole = ['worker', 'accountant', 'admin'].includes(role)
                ? role 
                : resolveUserRole({ chuc_danh });
        } else {
            normalizedRole = 'worker';
        }

        let rawPassword = data.password;
        let oneTimePassword = null;
        let mustChangePassword = 0;

        if (rawPassword && typeof rawPassword === 'string' && rawPassword.trim().length > 0) {
            rawPassword = rawPassword.trim();
            const policyCheck = validatePasswordPolicy(rawPassword);
            if (!policyCheck.valid) {
                const err = new Error(policyCheck.message);
                err.statusCode = 400;
                throw err;
            }
            mustChangePassword = normalizedRole === 'admin'
                ? 0
                : (data.must_change_password === false || data.must_change_password === 0 ? 0 : 1);
        } else {
            // Sinh ngẫu nhiên mật khẩu một lần an toàn (>= 16 ký tự)
            rawPassword = crypto.randomBytes(12).toString('base64url') + '!A9z';
            oneTimePassword = rawPassword;
            mustChangePassword = 1;
        }

        const hashedPassword = hashPassword(rawPassword);

        const cleanLuongCb = parseCleanIntegerAmount(luong_cb, 'luong_cb');
        const cleanAnTrua = parseCleanIntegerAmount(phu_cap_an_trua, 'phu_cap_an_trua');
        const cleanXangXe = parseCleanIntegerAmount(phu_cap_xang_xe, 'phu_cap_xang_xe');
        const cleanNhaO = parseCleanIntegerAmount(phu_cap_nha_o, 'phu_cap_nha_o');
        const cleanThuongHtcv = parseCleanIntegerAmount(thuong_htcv, 'thuong_htcv');
        const cleanTrachNhiem = parseCleanIntegerAmount(phu_cap_trach_nhiem, 'phu_cap_trach_nhiem');
        const cleanTiepKhach = parseCleanIntegerAmount(phu_cap_tiep_khach, 'phu_cap_tiep_khach');

        const cleanCustomAllowances = custom_allowances !== undefined
            ? normalizeCustomAllowances(custom_allowances)
            : normalizeCustomAllowances(null, {
                phu_cap_an_trua: cleanAnTrua,
                phu_cap_xang_xe: cleanXangXe,
                phu_cap_nha_o: cleanNhaO,
                thuong_htcv: cleanThuongHtcv,
                phu_cap_trach_nhiem: cleanTrachNhiem,
                phu_cap_tiep_khach: cleanTiepKhach
            });

        const sql = `
            INSERT INTO employees (
                ma_nv, ho_ten, ngay_sinh, dien_thoai, phone, login_username, email, chuc_danh, department, role,
                ngay_bat_dau_lam, ngay_chinh_thuc, luong_cb, 
                phu_cap_an_trua, phu_cap_xang_xe, phu_cap_nha_o, 
                thuong_htcv, phu_cap_trach_nhiem, phu_cap_tiep_khach, custom_allowances, has_insurance,
                status, is_locked, password, must_change_password, custom_start_time, custom_end_time
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
        const cleanDepartment = (department && String(department).trim())
            ? String(department).trim().slice(0, 120)
            : await departmentService.getDefaultDepartmentName();
        const values = [
            finalMaNv, ho_ten, ngay_sinh || null, cleanPhone || '', cleanPhone, finalLoginUsername, email || '', chuc_danh || '', cleanDepartment, normalizedRole,
            ngay_bat_dau_lam || null, ngay_chinh_thuc || null, cleanLuongCb,
            cleanAnTrua, cleanXangXe, cleanNhaO,
            cleanThuongHtcv, cleanTrachNhiem, cleanTiepKhach,
            JSON.stringify(cleanCustomAllowances),
            has_insurance ? 1 : 0,
            status || 'active',
            is_locked ? 1 : 0,
            hashedPassword,
            mustChangePassword,
            cleanCustomStart,
            cleanCustomEnd
        ];
        try {
            await query(sql, values);
        } catch (err) {
            if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062 || String(err.message || '').includes('Duplicate entry'))) {
                const dupErr = new Error(`Mã nhân viên "${finalMaNv}" hoặc Số điện thoại / Tài khoản đã tồn tại trên hệ thống!`);
                dupErr.statusCode = 409;
                dupErr.code = 'DUPLICATE_EMPLOYEE';
                throw dupErr;
            }
            throw err;
        }

        // V78 MISA AMIS: Khởi tạo diễn biến lương (compensation_history) & quỹ phép năm (employee_leave_balances)
        if (normalizedRole !== 'admin') {
            const { getVietnamDateString, getVietnamDateParts } = require('../utils/timeHelper');
            const effectiveFrom = (ngay_bat_dau_lam && /^\d{4}-\d{2}-\d{2}/.test(String(ngay_bat_dau_lam)))
                ? String(ngay_bat_dau_lam).slice(0, 10)
                : getVietnamDateString(new Date());
            const actorId = current_user ? (current_user.ma_nv || current_user.username || 'admin') : 'admin';
            await query(
                `INSERT INTO compensation_history (ma_nv, effective_from, effective_to, luong_cb, allowances_json, has_insurance, note, created_by)
                 VALUES (?, ?, NULL, ?, ?, ?, 'Mức lương khởi tạo', ?)`,
                [finalMaNv, effectiveFrom, cleanLuongCb, JSON.stringify(cleanCustomAllowances), has_insurance ? 1 : 0, actorId]
            ).catch((err) => logWarning('EMP_COMP_HISTORY_INIT', 'Failed to seed compensation_history', err, { ma_nv: finalMaNv }));

            const curYear = getVietnamDateParts().year;
            await query(
                `INSERT IGNORE INTO employee_leave_balances (ma_nv, year, entitled_days, carry_over_days, used_days)
                 VALUES (?, ?, 12.00, 0.00, 0.00)`,
                [finalMaNv, curYear]
            ).catch((err) => logWarning('EMP_LEAVE_BAL_INIT', 'Failed to seed employee_leave_balances', err, { ma_nv: finalMaNv }));
        }

        if (current_user) {
            await logAuditEvent({
                actor_id: current_user.ma_nv || current_user.username || 'admin',
                actor_role: current_user.role || 'admin',
                action: 'CREATE_EMPLOYEE',
                resource: 'employees',
                details: { ma_nv: finalMaNv, ho_ten, phone: cleanPhone, login_username: finalLoginUsername, role: normalizedRole }
            });
        }

        if (mustChangePassword === 1 && normalizedRole !== 'admin') {
            const notificationService = require('./notificationService');
            await notificationService.syncPasswordReminderNotification(
                { ma_nv: finalMaNv, role: normalizedRole },
                { resetUnread: true }
            ).catch((err) => {
                logWarning('EMP_NOTIF_PASSWORD_REMINDER', 'Failed to sync password reminder after employee creation', err, { ma_nv: finalMaNv });
            });
        }

        return { 
            success: true,
            ma_nv: finalMaNv,
            login_username: finalLoginUsername,
            phone: cleanPhone,
            ...(oneTimePassword ? { one_time_password: oneTimePassword } : {})
        };
    }

    async updateEmployee(id, data, current_user = null, { stagedAvatarFiles = [], stagedDocumentFiles = [], uploadMeta = null } = {}) {
        const actorId = current_user ? String(current_user.ma_nv || current_user.username || '').trim() : '';
        const isActorAdmin = Boolean(current_user && current_user.role === 'admin');
        const targetRows = await query(
            'SELECT ma_nv, role, avatar_url, login_username, phone, dien_thoai, shift_type, annual_leave_quota, custom_start_time, custom_end_time, luong_cb, has_insurance, custom_allowances FROM employees WHERE ma_nv = ? LIMIT 1',
            [id]
        );
        if (!targetRows || targetRows.length === 0) {
            const err = new Error('Không tìm thấy nhân viên!');
            err.statusCode = 404;
            throw err;
        }
        const existingTarget = targetRows[0];

        if (current_user && !isActorAdmin && existingTarget.role === 'admin') {
            const err = new Error('Bạn không có quyền chỉnh sửa tài khoản Quản trị viên!');
            err.statusCode = 403;
            err.code = 'FORBIDDEN';
            throw err;
        }

        const isSelfEdit = Boolean(current_user && actorId && actorId.toUpperCase() === String(id).trim().toUpperCase());
        const restrictedSelfFields = [
            'luong_cb', 'phu_cap_an_trua', 'phu_cap_xang_xe', 'phu_cap_nha_o',
            'thuong_htcv', 'phu_cap_trach_nhiem', 'phu_cap_tiep_khach', 'custom_allowances',
            'has_insurance', 'annual_leave_quota', 'status', 'is_locked', 'role',
            'keep_logs', 'shift_type', 'custom_start_time', 'custom_end_time', 'ngay_chinh_thuc'
        ];
        if (isSelfEdit && !isActorAdmin) {
            const hasRestrictedChange = restrictedSelfFields.some((f) => data && data[f] !== undefined);
            if (hasRestrictedChange) {
                const err = new Error('Theo nguyên tắc kiểm soát nội bộ, bạn không thể tự điều chỉnh lương, phụ cấp hoặc trạng thái tài khoản của chính mình!');
                err.statusCode = 403;
                err.code = 'FORBIDDEN_SELF_PRIVILEGE_EDIT';
                throw err;
            }
        }
        if (isSelfEdit && data && data.new_password !== undefined && data.new_password !== null && data.new_password !== '') {
            const err = new Error('Để tự đổi mật khẩu của chính mình, vui lòng sử dụng chức năng Đổi mật khẩu và xác thực mật khẩu hiện tại!');
            err.statusCode = 403;
            err.code = 'OLD_PASSWORD_REQUIRED';
            throw err;
        }

        const {
            ho_ten, ngay_sinh, dien_thoai, phone, login_username, email, chuc_danh, department, role,
            ngay_bat_dau_lam, ngay_chinh_thuc, luong_cb,
            phu_cap_an_trua, phu_cap_xang_xe, phu_cap_nha_o,
            thuong_htcv, phu_cap_trach_nhiem, phu_cap_tiep_khach, custom_allowances, has_insurance,
            status, is_locked, shift_type, annual_leave_quota, keep_logs, new_password,
            custom_start_time, custom_end_time,
            bank_code, bank_name, bank_account_number, bank_account_name,
            avatar_url
        } = data || {};

        const cleanPhone = phone !== undefined
            ? normalizePhone(phone)
            : (dien_thoai !== undefined ? normalizePhone(dien_thoai) : undefined);
        const cleanUsername = login_username !== undefined ? normalizeUsername(login_username) : undefined;

        if (isSelfEdit && cleanUsername !== undefined) {
            const existingEffectiveUsername = normalizeUsername(
                existingTarget.login_username || existingTarget.phone || existingTarget.ma_nv
            );
            const nextEffectiveUsername = cleanUsername || normalizeUsername(id);
            if (nextEffectiveUsername !== existingEffectiveUsername) {
                const err = new Error('Để tự đổi tên đăng nhập của chính mình, vui lòng sử dụng màn Đổi thông tin tài khoản và xác thực mật khẩu hiện tại!');
                err.statusCode = 403;
                err.code = 'FORBIDDEN_SELF_PRIVILEGE_EDIT';
                throw err;
            }
        }

        if (cleanPhone !== undefined || cleanUsername !== undefined) {
            await assertUniqueLoginIdentity({
                phone: cleanPhone || null,
                login_username: cleanUsername || null,
                excludeMaNv: id
            });
        }

        const setClauses = [];
        const values = [];
        const addField = (col, val) => {
            setClauses.push(`${col}=?`);
            values.push(val);
        };

        if (ho_ten !== undefined) addField('ho_ten', String(ho_ten || '').trim());
        if (ngay_sinh !== undefined) addField('ngay_sinh', ngay_sinh || null);
        if (cleanPhone !== undefined) {
            addField('phone', cleanPhone);
            addField('dien_thoai', cleanPhone || '');
        }
        let shouldBumpTokenVersion = false;
        if (cleanUsername !== undefined) {
            addField('login_username', cleanUsername || id);
            shouldBumpTokenVersion = true;
        }
        if (email !== undefined) addField('email', email || '');
        if (chuc_danh !== undefined) addField('chuc_danh', chuc_danh || '');
        if (ngay_bat_dau_lam !== undefined) addField('ngay_bat_dau_lam', ngay_bat_dau_lam || null);
        if (ngay_chinh_thuc !== undefined) addField('ngay_chinh_thuc', ngay_chinh_thuc || null);
        if (luong_cb !== undefined) addField('luong_cb', parseCleanIntegerAmount(luong_cb, 'luong_cb'));
        if (phu_cap_an_trua !== undefined) addField('phu_cap_an_trua', parseCleanIntegerAmount(phu_cap_an_trua, 'phu_cap_an_trua'));
        if (phu_cap_xang_xe !== undefined) addField('phu_cap_xang_xe', parseCleanIntegerAmount(phu_cap_xang_xe, 'phu_cap_xang_xe'));
        if (phu_cap_nha_o !== undefined) addField('phu_cap_nha_o', parseCleanIntegerAmount(phu_cap_nha_o, 'phu_cap_nha_o'));
        if (thuong_htcv !== undefined) addField('thuong_htcv', parseCleanIntegerAmount(thuong_htcv, 'thuong_htcv'));
        if (phu_cap_trach_nhiem !== undefined) addField('phu_cap_trach_nhiem', parseCleanIntegerAmount(phu_cap_trach_nhiem, 'phu_cap_trach_nhiem'));
        if (phu_cap_tiep_khach !== undefined) addField('phu_cap_tiep_khach', parseCleanIntegerAmount(phu_cap_tiep_khach, 'phu_cap_tiep_khach'));
        if (custom_allowances !== undefined) {
            const cleanAllowances = normalizeCustomAllowances(custom_allowances);
            const serializedAllowances = JSON.stringify(Array.isArray(cleanAllowances) ? cleanAllowances : []);
            addField('custom_allowances', serializedAllowances);
            if (cleanAllowances.length > 0) {
                await mergeAllowancePresetsIntoCompanySettings(cleanAllowances);
            }
        }
        if (has_insurance !== undefined) addField('has_insurance', has_insurance ? 1 : 0);

        if (department !== undefined) {
            const cleanDeptVal = department && String(department).trim()
                ? String(department).trim().slice(0, 120)
                : await departmentService.getDefaultDepartmentName();
            addField('department', cleanDeptVal);
        }
        if (role !== undefined && role !== null && String(role).trim() !== '') {
            const normalizedRole = String(role).trim().toLowerCase();
            if (!['worker', 'accountant', 'admin'].includes(normalizedRole)) {
                const err = new Error('Vai trò không hợp lệ! Chỉ chấp nhận worker, accountant hoặc admin.');
                err.statusCode = 400;
                err.code = 'INVALID_ROLE';
                throw err;
            }
            if (current_user && !isActorAdmin) {
                if (normalizedRole !== String(existingTarget.role || 'worker').trim().toLowerCase()) {
                    const err = new Error('Chỉ Quản trị viên mới có quyền thay đổi vai trò nhân sự!');
                    err.statusCode = 403;
                    err.code = 'FORBIDDEN';
                    throw err;
                }
            } else if (current_user && isActorAdmin) {
                addField('role', normalizedRole);
                shouldBumpTokenVersion = true;
            }
        }
        if (status !== undefined || is_locked !== undefined) {
            if (current_user && !isActorAdmin) {
                const perms = await getAccountantPermissions();
                if (!perms?.employee_status_manage) {
                    const err = new Error('Bạn không có quyền khóa/mở khóa hoặc thay đổi trạng thái nhân sự!');
                    err.statusCode = 403;
                    err.code = 'FORBIDDEN';
                    throw err;
                }
            }
        }
        if (status !== undefined) {
            addField('status', status);
            shouldBumpTokenVersion = true;
        }
        if (is_locked !== undefined) {
            addField('is_locked', is_locked ? 1 : 0);
            shouldBumpTokenVersion = true;
        }
        const hasShiftMutationField =
            (shift_type !== undefined && shift_type !== null) ||
            (annual_leave_quota !== undefined && annual_leave_quota !== null && annual_leave_quota !== '') ||
            custom_start_time !== undefined ||
            custom_end_time !== undefined;
        if (hasShiftMutationField && current_user && !isActorAdmin) {
            const perms = await getAccountantPermissions();
            if (!perms?.shift_manage) {
                const err = new Error('Bạn không có quyền cấu hình ca làm việc hoặc hạn mức phép của nhân sự!');
                err.statusCode = 403;
                err.code = 'FORBIDDEN';
                throw err;
            }
        }
        if (shift_type !== undefined && shift_type !== null) {
            const cleanShift = String(shift_type).trim().toUpperCase();
            if (!['FULL_DAY', 'MORNING_SHIFT', 'AFTERNOON_SHIFT', 'NIGHT_SHIFT'].includes(cleanShift)) {
                const err = new Error('Ca làm việc không hợp lệ!');
                err.statusCode = 400;
                throw err;
            }
            addField('shift_type', cleanShift);
        }
        if (annual_leave_quota !== undefined && annual_leave_quota !== null && annual_leave_quota !== '') {
            const cleanQuota = Math.max(0, Math.min(60, Number(annual_leave_quota)));
            if (!Number.isFinite(cleanQuota)) {
                const err = new Error('Hạn mức phép năm không hợp lệ!');
                err.statusCode = 400;
                throw err;
            }
            addField('annual_leave_quota', cleanQuota);
        }
        if ((current_user && current_user.role === 'admin') && keep_logs !== undefined) {
            addField('keep_logs', keep_logs ? 1 : 0);
        }
        if (new_password !== undefined && new_password !== null && new_password !== '') {
            if (current_user && !isActorAdmin) {
                const err = new Error('Chỉ Quản trị viên mới có quyền đặt lại mật khẩu nhân viên!');
                err.statusCode = 403;
                err.code = 'FORBIDDEN';
                throw err;
            }
            if (typeof new_password !== 'string') {
                const err = new Error('Mật khẩu mới phải là chuỗi ký tự hợp lệ!');
                err.statusCode = 400;
                throw err;
            }
            const cleanPw = new_password.trim();
            if (cleanPw.length > 0) {
                const policyCheck = validatePasswordPolicy(cleanPw, id);
                if (!policyCheck.valid) {
                    const err = new Error(policyCheck.message);
                    err.statusCode = 400;
                    throw err;
                }
                addField('password', hashPassword(cleanPw));
                addField('must_change_password', 1);
                shouldBumpTokenVersion = true;
            }
        }
        if (shouldBumpTokenVersion) {
            setClauses.push('token_version = COALESCE(token_version, 1) + 1');
        }
        if (custom_start_time !== undefined) addField('custom_start_time', normalizeOptionalTime(custom_start_time, 'Giờ vào ca riêng'));
        if (custom_end_time !== undefined) addField('custom_end_time', normalizeOptionalTime(custom_end_time, 'Giờ tan ca riêng'));
        let previousAvatarUrl = existingTarget.avatar_url || null;
        let sanitizedNextAvatar = undefined;
        const hasStagedAvatar = Array.isArray(stagedAvatarFiles) && stagedAvatarFiles.length > 0;
        const hasStagedDocuments = Array.isArray(stagedDocumentFiles) && stagedDocumentFiles.length > 0;

        if (!hasStagedAvatar && avatar_url !== undefined) {
            sanitizedNextAvatar = sanitizeAvatarInput(avatar_url);
            addField('avatar_url', sanitizedNextAvatar);
        }

        if (
            bank_code !== undefined ||
            bank_name !== undefined ||
            bank_account_number !== undefined ||
            bank_account_name !== undefined
        ) {
            const isClearingBank =
                !bank_code && !bank_name && !bank_account_number && !bank_account_name;
            if (isClearingBank) {
                addField('bank_code', null);
                addField('bank_name', null);
                addField('bank_account_number', null);
                addField('bank_account_name', null);
            } else {
                const cleanBank = sanitizeBankCardInput(data);
                addField('bank_code', cleanBank.bank_code);
                addField('bank_name', cleanBank.bank_name);
                addField('bank_account_number', cleanBank.bank_account_number);
                addField('bank_account_name', cleanBank.bank_account_name);
            }
        }

        if (setClauses.length === 0 && !hasStagedAvatar && !hasStagedDocuments) {
            const existsRows = await query('SELECT ma_nv FROM employees WHERE ma_nv = ? LIMIT 1', [id]);
            if (!existsRows || existsRows.length === 0) {
                const err = new Error('Không tìm thấy nhân viên!');
                err.statusCode = 404;
                throw err;
            }
            return { success: true };
        }

        // V72: Chỉ upload Avatar / Giấy tờ lên Cloudinary SAU KHI mọi validation đều hợp lệ 100%
        const cloudinaryService = require('./cloudinaryService');
        const allUploadedAssets = [];
        try {
            if (hasStagedAvatar) {
                const avatarUp = await cloudinaryService.uploadFilesPipeline({
                    files: stagedAvatarFiles,
                    rawBodyParams: uploadMeta?.rawBodyParams || {},
                    category: 'employee_avatar',
                    targetEmployeeId: id,
                    currentUser: current_user,
                    ipAddress: uploadMeta?.ipAddress || '',
                    deviceId: uploadMeta?.deviceId || '',
                    userAgent: uploadMeta?.userAgent || ''
                });
                if (Array.isArray(avatarUp?.files)) {
                    allUploadedAssets.push(...avatarUp.files);
                }
                sanitizedNextAvatar = avatarUp?.primary?.url || null;
                addField('avatar_url', sanitizedNextAvatar);
            }

            if (hasStagedDocuments) {
                const docUp = await cloudinaryService.uploadFilesPipeline({
                    files: stagedDocumentFiles,
                    rawBodyParams: uploadMeta?.rawBodyParams || {},
                    category: 'employee_document',
                    targetEmployeeId: id,
                    currentUser: current_user,
                    ipAddress: uploadMeta?.ipAddress || '',
                    deviceId: uploadMeta?.deviceId || '',
                    userAgent: uploadMeta?.userAgent || ''
                });
                if (Array.isArray(docUp?.files)) {
                    allUploadedAssets.push(...docUp.files);
                }
            }

            if (setClauses.length > 0) {
                values.push(id);
                const updRes = await query(`UPDATE employees SET ${setClauses.join(', ')} WHERE ma_nv=?`, values);
                if (!updRes || updRes.affectedRows === 0) {
                    const err = new Error('Không tìm thấy nhân viên!');
                    err.statusCode = 404;
                    throw err;
                }
            }
        } catch (err) {
            if (allUploadedAssets.length > 0) {
                await cloudinaryService.rollbackUploadedAssets(allUploadedAssets);
            }
            throw err;
        }
        invalidateUserCache(id);

        // V78 MISA AMIS: Tự động ghi nhận diễn biến lương (compensation_history) khi thay đổi lương cơ bản
        if (existingTarget.role !== 'admin' && data && data.luong_cb !== undefined) {
            const nextLuong = parseCleanIntegerAmount(data.luong_cb, 'luong_cb', { strict: false });
            const prevLuong = Number(existingTarget.luong_cb) || 0;
            if (nextLuong !== prevLuong) {
                const { getVietnamDateString, addDaysIso } = require('../utils/timeHelper');
                const effFrom = (data.salary_effective_from && /^\d{4}-\d{2}-\d{2}/.test(String(data.salary_effective_from)))
                    ? String(data.salary_effective_from).slice(0, 10)
                    : getVietnamDateString(new Date());
                const prevTo = addDaysIso(effFrom, -1);
                await query(
                    'UPDATE compensation_history SET effective_to = ? WHERE ma_nv = ? AND effective_to IS NULL AND effective_from < ?',
                    [prevTo, id, effFrom]
                ).catch((err) => logWarning('EMP_COMP_HISTORY_CLOSE', 'Failed to close prior compensation_history row', err, { ma_nv: id }));
                await query(
                    `INSERT INTO compensation_history (ma_nv, effective_from, effective_to, luong_cb, allowances_json, has_insurance, note, created_by)
                     VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`,
                    [
                        id,
                        effFrom,
                        nextLuong,
                        typeof data.custom_allowances === 'string' ? data.custom_allowances : (existingTarget.custom_allowances || null),
                        data.has_insurance !== undefined ? (data.has_insurance ? 1 : 0) : (existingTarget.has_insurance ? 1 : 0),
                        String(data.salary_change_note || 'Điều chỉnh mức lương cơ bản').slice(0, 255),
                        actorId || 'admin'
                    ]
                ).catch((err) => logWarning('EMP_COMP_HISTORY_UPDATE', 'Failed to append compensation_history row', err, { ma_nv: id }));
            }
        }

        if (hasStagedAvatar || avatar_url !== undefined) {
            const mediaLifecycleService = require('./mediaLifecycleService');
            if (sanitizedNextAvatar) {
                await mediaLifecycleService.bindAssetToEntity({
                    mediaRef: sanitizedNextAvatar,
                    entityType: 'employee_avatar',
                    entityId: id,
                    employeeId: id
                });
            }
            if (previousAvatarUrl && previousAvatarUrl !== sanitizedNextAvatar) {
                await mediaLifecycleService.handleMediaReplacement({
                    oldMediaRef: previousAvatarUrl,
                    newMediaRef: sanitizedNextAvatar,
                    actor: current_user
                });
            }
        }

        if (current_user) {
            await logAuditEvent({
                actor_id: current_user.ma_nv || current_user.username || 'admin',
                actor_role: current_user.role || 'admin',
                action: 'UPDATE_EMPLOYEE',
                resource: 'employees',
                details: { ma_nv: id, updated_fields: Object.keys(data || {}), docs_uploaded: hasStagedDocuments ? stagedDocumentFiles.length : 0 }
            });
        }

        if ((current_user && current_user.role === 'admin') && new_password && String(new_password).trim().length > 0) {
            const notificationService = require('./notificationService');
            await notificationService.syncPasswordReminderNotification(
                { ma_nv: id, role: existingTarget.role || 'worker' },
                { resetUnread: true }
            ).catch((err) => {
                logWarning('EMP_NOTIF_PASSWORD_REMINDER', 'Failed to sync password reminder after employee update', err, { ma_nv: id });
            });
        }

        return { success: true, data: { avatar_url: sanitizedNextAvatar !== undefined ? sanitizedNextAvatar : existingTarget.avatar_url } };
    }

    async uploadEmployeeDocuments(ma_nv, stagedFiles = [], current_user = null, uploadMeta = null) {
        const cleanId = String(ma_nv || '').trim();
        const targetRows = await query('SELECT ma_nv, role FROM employees WHERE ma_nv = ? LIMIT 1', [cleanId]);
        if (!targetRows || targetRows.length === 0) {
            const err = new Error('Không tìm thấy nhân viên!');
            err.statusCode = 404;
            throw err;
        }
        if (current_user && current_user.role !== 'admin' && targetRows[0].role === 'admin') {
            const err = new Error('Bạn không có quyền chỉnh sửa tài khoản Quản trị viên!');
            err.statusCode = 403;
            err.code = 'FORBIDDEN';
            throw err;
        }
        if (!Array.isArray(stagedFiles) || stagedFiles.length === 0) {
            const err = new Error('Vui lòng chọn ít nhất 1 tệp giấy tờ hợp lệ!');
            err.statusCode = 400;
            err.code = 'MISSING_FILE';
            throw err;
        }

        const cloudinaryService = require('./cloudinaryService');
        const uploadRes = await cloudinaryService.uploadFilesPipeline({
            files: stagedFiles,
            rawBodyParams: uploadMeta?.rawBodyParams || {},
            category: 'employee_document',
            targetEmployeeId: cleanId,
            currentUser: current_user,
            ipAddress: uploadMeta?.ipAddress || '',
            deviceId: uploadMeta?.deviceId || '',
            userAgent: uploadMeta?.userAgent || ''
        });

        try {
            if (current_user) {
                await logAuditEvent({
                    actor_id: current_user.ma_nv || current_user.username || 'admin',
                    actor_role: current_user.role || 'admin',
                    action: 'UPLOAD_EMPLOYEE_DOCUMENTS',
                    resource: 'media_assets',
                    details: { ma_nv: cleanId, count: uploadRes?.files?.length || 0 }
                });
            }
        } catch (err) {
            await cloudinaryService.rollbackUploadedAssets(uploadRes?.files || []);
            throw err;
        }

        return {
            count: uploadRes?.files?.length || 0,
            files: uploadRes?.files || []
        };
    }

    async updateEmployeeStatus(ma_nv, { status, is_locked }, current_user = null) {
        const actorId = current_user ? String(current_user.ma_nv || current_user.username || '').trim() : '';
        const isActorAdmin = Boolean(current_user && current_user.role === 'admin');
        if (current_user && !isActorAdmin) {
            if (actorId && actorId.toUpperCase() === String(ma_nv).trim().toUpperCase()) {
                const err = new Error('Bạn không thể tự khóa hoặc mở khóa tài khoản của chính mình!');
                err.statusCode = 403;
                err.code = 'FORBIDDEN';
                throw err;
            }
            const targetRows = await query('SELECT role FROM employees WHERE ma_nv = ? LIMIT 1', [ma_nv]);
            if (targetRows?.[0]?.role === 'admin') {
                const err = new Error('Bạn không có quyền thay đổi trạng thái tài khoản Quản trị viên!');
                err.statusCode = 403;
                err.code = 'FORBIDDEN';
                throw err;
            }
        }
        const isBlocked = status === 'inactive' || status === 'locked' || is_locked === 1 || is_locked === true;
        const newStatus = status ? status : (isBlocked ? 'inactive' : 'active');
        const newLocked = is_locked !== undefined ? (is_locked ? 1 : 0) : (isBlocked ? 1 : 0);
        const { getVietnamDateString } = require('../utils/timeHelper');
        const termDateVal = newStatus === 'inactive' ? getVietnamDateString(new Date()) : null;
        const updRes = await query(
            'UPDATE employees SET status = ?, is_locked = ?, termination_date = CASE WHEN ? = \'inactive\' THEN COALESCE(termination_date, ?) ELSE NULL END, token_version = COALESCE(token_version, 1) + 1 WHERE ma_nv = ?',
            [newStatus, newLocked, newStatus, termDateVal, ma_nv]
        );
        if (!updRes || updRes.affectedRows === 0) {
            const err = new Error('Không tìm thấy nhân viên!');
            err.statusCode = 404;
            throw err;
        }
        invalidateUserCache(ma_nv);

        if (current_user) {
            await logAuditEvent({
                actor_id: current_user.ma_nv || current_user.username || 'admin',
                actor_role: current_user.role || 'admin',
                action: 'UPDATE_EMPLOYEE_STATUS',
                resource: 'employees',
                details: { ma_nv, status: newStatus, is_locked: newLocked }
            });
        }

        return { success: true };
    }

    async toggleEmployeeLock(ma_nv, payload = {}, current_user = null) {
        return this.updateEmployeeStatus(ma_nv, payload, current_user);
    }

    async updateEmployeeRole(ma_nv, role, current_user = null) {
        const cleanRole = String(role || '').trim().toLowerCase();
        if (!['worker', 'accountant', 'admin', 'employee'].includes(cleanRole)) {
            const err = new Error('Vai trò phân quyền không hợp lệ! Chỉ chấp nhận worker, accountant hoặc admin.');
            err.statusCode = 400;
            err.code = 'INVALID_ROLE';
            throw err;
        }
        const validRole = cleanRole === 'employee' ? 'worker' : cleanRole;

        const updRes = await query(
            'UPDATE employees SET role = ?, token_version = COALESCE(token_version, 1) + 1 WHERE ma_nv = ?',
            [validRole, ma_nv]
        );
        if (!updRes || updRes.affectedRows === 0) {
            const err = new Error('Không tìm thấy nhân viên!');
            err.statusCode = 404;
            throw err;
        }
        invalidateUserCache(ma_nv);

        if (current_user) {
            await logAuditEvent({
                actor_id: current_user.ma_nv || current_user.username || 'admin',
                actor_role: current_user.role || 'admin',
                action: 'UPDATE_EMPLOYEE_ROLE',
                resource: 'employees',
                details: { ma_nv, new_role: validRole }
            });
        }

        return { success: true };
    }

    async updateEmployeeShift(ma_nv, { shift_type = null, annual_leave_quota = null, custom_start_time, custom_end_time } = {}, current_user = null) {
        const actorId = current_user ? String(current_user.ma_nv || current_user.username || '').trim() : '';
        const isActorAdmin = Boolean(current_user && current_user.role === 'admin');
        const targetRows = await query('SELECT ma_nv, role FROM employees WHERE ma_nv = ? LIMIT 1', [ma_nv]);
        if (!targetRows || targetRows.length === 0) {
            const err = new Error('Không tìm thấy nhân viên!');
            err.statusCode = 404;
            throw err;
        }
        if (current_user && !isActorAdmin && targetRows[0].role === 'admin') {
            const err = new Error('Bạn không có quyền chỉnh sửa cấu hình của tài khoản Quản trị viên!');
            err.statusCode = 403;
            err.code = 'FORBIDDEN';
            throw err;
        }
        if (current_user && !isActorAdmin && actorId && actorId.toUpperCase() === String(ma_nv).trim().toUpperCase()) {
            const err = new Error('Theo nguyên tắc kiểm soát nội bộ, bạn không thể tự điều chỉnh ca làm việc hoặc phép năm của chính mình!');
            err.statusCode = 403;
            err.code = 'FORBIDDEN_SELF_PRIVILEGE_EDIT';
            throw err;
        }
        const allowedShifts = ['FULL_DAY', 'MORNING_SHIFT', 'AFTERNOON_SHIFT', 'NIGHT_SHIFT'];
        const updates = [];
        const params = [];
        const details = { ma_nv };

        if (shift_type !== null && shift_type !== undefined) {
            const cleanShift = String(shift_type).trim().toUpperCase();
            if (!allowedShifts.includes(cleanShift)) {
                const error = new Error('Ca làm việc không hợp lệ!');
                error.statusCode = 400;
                throw error;
            }
            updates.push('shift_type = ?');
            params.push(cleanShift);
            details.shift_type = cleanShift;
        }

        if (annual_leave_quota !== null && annual_leave_quota !== undefined && annual_leave_quota !== '') {
            const cleanQuota = Math.max(0, Math.min(60, Number(annual_leave_quota)));
            if (!Number.isFinite(cleanQuota)) {
                const error = new Error('Hạn mức phép năm không hợp lệ!');
                error.statusCode = 400;
                throw error;
            }
            updates.push('annual_leave_quota = ?');
            params.push(cleanQuota);
            details.annual_leave_quota = cleanQuota;
        }

        if (custom_start_time !== undefined) {
            const cleanStart = normalizeOptionalTime(custom_start_time, 'Giờ vào ca riêng');
            updates.push('custom_start_time = ?');
            params.push(cleanStart);
            details.custom_start_time = cleanStart;
        }

        if (custom_end_time !== undefined) {
            const cleanEnd = normalizeOptionalTime(custom_end_time, 'Giờ tan ca riêng');
            updates.push('custom_end_time = ?');
            params.push(cleanEnd);
            details.custom_end_time = cleanEnd;
        }

        if (updates.length === 0) {
            return { success: true };
        }

        params.push(ma_nv);
        await query(`UPDATE employees SET ${updates.join(', ')} WHERE ma_nv = ?`, params);
        invalidateUserCache(ma_nv);

        if (current_user) {
            await logAuditEvent({
                actor_id: current_user.ma_nv || current_user.username || 'admin',
                actor_role: current_user.role || 'admin',
                action: 'UPDATE_EMPLOYEE_WORK_CONFIG',
                resource: 'employees',
                details
            });
        }

        return { success: true, message: 'Đã cập nhật ca làm việc & định mức phép!', data: details };
    }

    async deleteEmployee(id, current_user = null) {
        const actorId = current_user ? String(current_user.ma_nv || current_user.username || '').trim() : '';
        const isActorAdmin = Boolean(current_user && current_user.role === 'admin');
        if (current_user && actorId && actorId.toUpperCase() === String(id).trim().toUpperCase()) {
            const err = new Error('Bạn không thể tự xóa hồ sơ của chính mình!');
            err.statusCode = 403;
            err.code = 'FORBIDDEN';
            throw err;
        }

        const outcome = await withTransaction(async (txQuery) => {
            const existingRows = await txQuery(
                'SELECT ma_nv, role, avatar_url, deleted_at FROM employees WHERE ma_nv = ? LIMIT 1 FOR UPDATE',
                [id]
            );
            if (!existingRows || existingRows.length === 0) {
                const err = new Error('Không tìm thấy nhân viên!');
                err.statusCode = 404;
                throw err;
            }
            if (current_user && !isActorAdmin && existingRows[0].role === 'admin') {
                const err = new Error('Bạn không có quyền xóa tài khoản Quản trị viên!');
                err.statusCode = 403;
                err.code = 'FORBIDDEN';
                throw err;
            }

            const attRows = await txQuery('SELECT 1 FROM attendance WHERE ma_nv = ? LIMIT 1', [id]);
            const logRows = await txQuery('SELECT 1 FROM attendance_logs WHERE employee_id = ? LIMIT 1', [id]);
            const reqRows = await txQuery('SELECT 1 FROM requests WHERE employee_id = ? LIMIT 1', [id]);
            const dispRows = await txQuery('SELECT 1 FROM payroll_disputes WHERE ma_nv = ? LIMIT 1', [id]);
            const otRows = await txQuery('SELECT 1 FROM ot_registrations WHERE employee_id = ? LIMIT 1', [id]);
            const hasHistory =
                (attRows && attRows.length > 0) ||
                (logRows && logRows.length > 0) ||
                (reqRows && reqRows.length > 0) ||
                (dispRows && dispRows.length > 0) ||
                (otRows && otRows.length > 0);

            if (hasHistory) {
                await txQuery(
                    "UPDATE employees SET deleted_at = NOW(), status = 'inactive', is_locked = 1, token_version = COALESCE(token_version, 1) + 1 WHERE ma_nv = ?",
                    [id]
                );
                return { soft_deleted: true, previousAvatarUrl: existingRows[0].avatar_url || null };
            }

            const delRes = await txQuery('DELETE FROM employees WHERE ma_nv = ?', [id]);
            if (!delRes || delRes.affectedRows === 0) {
                const err = new Error('Không tìm thấy nhân viên!');
                err.statusCode = 404;
                throw err;
            }
            return { soft_deleted: false, previousAvatarUrl: existingRows[0].avatar_url || null };
        });

        invalidateUserCache(id);

        if (!outcome.soft_deleted && outcome.previousAvatarUrl) {
            try {
                const mediaLifecycleService = require('./mediaLifecycleService');
                await mediaLifecycleService.handleMediaReplacement({
                    oldMediaRef: outcome.previousAvatarUrl,
                    newMediaRef: null,
                    actor: current_user
                });
            } catch (mediaErr) {
                console.warn(`[EmployeeService] Không thể đánh dấu mồ côi avatar cũ khi xóa ${id}:`, mediaErr?.message || mediaErr);
            }
        }

        if (current_user) {
            await logAuditEvent({
                actor_id: current_user.ma_nv || current_user.username || 'admin',
                actor_role: current_user.role || 'admin',
                action: 'DELETE_EMPLOYEE',
                resource: 'employees',
                details: { ma_nv: id, soft_deleted: outcome.soft_deleted }
            });
        }

        return {
            success: true,
            soft_deleted: outcome.soft_deleted,
            ma_nv: id,
            ...(outcome.soft_deleted
                ? { message: 'Nhân viên đã có dữ liệu lịch sử công/lương nên được chuyển sang lưu trữ (ẩn khỏi danh sách hoạt động).' }
                : {})
        };
    }

    /**
     * Worker gửi yêu cầu đổi/mất thiết bị
     */
    async requestDeviceChange(ma_nv, { new_device_id, device_name = null, reason }, current_user = null, user_agent = '') {
        const empCheck = await query('SELECT ma_nv, role FROM employees WHERE ma_nv = ? LIMIT 1', [ma_nv]);
        if (empCheck && empCheck[0] && empCheck[0].role === 'admin') {
            const error = new Error('Tài khoản Quản trị viên không sử dụng ràng buộc thiết bị cá nhân!');
            error.statusCode = 403;
            throw error;
        }
        if (!new_device_id || typeof new_device_id !== 'string' || new_device_id.trim().length === 0) {
            const error = new Error('Vui lòng cung cấp mã định danh thiết bị mới!');
            error.statusCode = 400;
            throw error;
        }
        const cleanNewId = new_device_id.trim().slice(0, 100);
        const cleanNewName = resolveFriendlyDeviceName({ device_name, user_agent });

        await query(
            'UPDATE employees SET pending_device_id = ?, pending_device_name = ?, device_change_reason = ? WHERE ma_nv = ?',
            [cleanNewId, cleanNewName, reason || 'Đổi thiết bị mới', ma_nv]
        );
        invalidateUserCache(ma_nv);

        await logAuditEvent({
            actor_id: ma_nv,
            actor_role: current_user?.role || 'worker',
            action: 'REQUEST_DEVICE_CHANGE',
            resource: 'employee_device',
            details: { new_device_id: cleanNewId, device_name: cleanNewName, reason }
        });

        return { success: true, message: 'Đã gửi yêu cầu đổi thiết bị tới Quản trị viên!' };
    }

    /**
     * Danh sách yêu cầu đổi thiết bị chờ duyệt hoặc cảnh báo đa thiết bị (Chỉ Admin)
     */
    async getPendingDeviceChanges() {
        const rows = await query(`
            SELECT ma_nv, ho_ten, chuc_danh, bound_device_id, bound_device_name,
                   pending_device_id, pending_device_name, device_change_reason,
                   device_binding_mode, known_devices_json, COALESCE(multi_device_alert, 0) as multi_device_alert
            FROM employees 
            WHERE ((pending_device_id IS NOT NULL AND pending_device_id != '')
               OR COALESCE(multi_device_alert, 0) = 1)
              AND (role IS NULL OR role != 'admin')
              AND deleted_at IS NULL
            ORDER BY COALESCE(multi_device_alert, 0) DESC, ma_nv ASC
        `);
        return rows || [];
    }

    /**
     * Admin duyệt đổi thiết bị cho nhân viên
     */
    async approveDeviceChange(ma_nv, current_user = null) {
        const rows = await query('SELECT role, pending_device_id, pending_device_name, device_change_reason FROM employees WHERE ma_nv = ?', [ma_nv]);
        if (rows && rows[0] && rows[0].role === 'admin') {
            const error = new Error('Tài khoản Quản trị viên không áp dụng ràng buộc thiết bị cá nhân!');
            error.statusCode = 400;
            throw error;
        }
        if (!rows || rows.length === 0 || !rows[0].pending_device_id) {
            const error = new Error('Không tìm thấy yêu cầu đổi thiết bị của nhân viên này!');
            error.statusCode = 404;
            throw error;
        }

        const newDevice = rows[0].pending_device_id;
        const newDeviceName = rows[0].pending_device_name || resolveFriendlyDeviceName({ device_name: newDevice });
        const nowIso = new Date().toISOString();
        const freshKnown = [{
            device_id: newDevice,
            device_name: newDeviceName,
            short_tag: computeDeviceShortTag(newDevice),
            first_seen: nowIso,
            last_seen: nowIso,
            ip: '',
            login_count: 1
        }];

        await query(
            `UPDATE employees
             SET bound_device_id = pending_device_id,
                 bound_device_name = ?,
                 known_devices_json = ?,
                 multi_device_alert = 0,
                 pending_device_id = NULL,
                 pending_device_name = NULL,
                 device_change_reason = NULL,
                 token_version = COALESCE(token_version, 1) + 1
             WHERE ma_nv = ?`,
            [newDeviceName, JSON.stringify(freshKnown), ma_nv]
        );
        invalidateUserCache(ma_nv);

        await logAuditEvent({
            actor_id: current_user?.username || current_user?.ma_nv || 'admin',
            actor_role: 'admin',
            action: 'APPROVE_DEVICE_CHANGE',
            resource: 'employee_device',
            details: { target_ma_nv: ma_nv, approved_device: newDevice, approved_device_name: newDeviceName }
        });

        return { success: true, message: `Đã phê duyệt đổi sang máy mới (${newDeviceName}) cho ${ma_nv}!` };
    }

    /**
     * Admin từ chối đổi thiết bị
     */
    async rejectDeviceChange(ma_nv, current_user = null) {
        const rows = await query('SELECT role FROM employees WHERE ma_nv = ? LIMIT 1', [ma_nv]);
        if (rows && rows[0] && rows[0].role === 'admin') {
            const error = new Error('Tài khoản Quản trị viên không áp dụng ràng buộc thiết bị cá nhân!');
            error.statusCode = 400;
            throw error;
        }
        await query(
            'UPDATE employees SET pending_device_id = NULL, pending_device_name = NULL, device_change_reason = NULL WHERE ma_nv = ?',
            [ma_nv]
        );
        invalidateUserCache(ma_nv);

        await logAuditEvent({
            actor_id: current_user?.username || current_user?.ma_nv || 'admin',
            actor_role: 'admin',
            action: 'REJECT_DEVICE_CHANGE',
            resource: 'employee_device',
            details: { target_ma_nv: ma_nv }
        });

        return { success: true, message: `Đã từ chối yêu cầu đổi thiết bị của nhân viên ${ma_nv}!` };
    }

    /**
     * V16: Xử lý 1 chạm thiết bị & cảnh báo đa thiết bị cho Admin
     * - action = 'lock_primary': Chốt 1 thiết bị chính, xóa thiết bị phụ, đá văng token cũ & khóa cứng enforced
     * - action = 'reset_devices': Xóa toàn bộ liên kết để nhân viên đăng nhập lại từ đầu trên 1 máy sạch
     */
    async resolveEmployeeDevices(ma_nv, { target_device_id = null, target_device_name = null, action = 'lock_primary' } = {}, current_user = null) {
        const rows = await query(
            'SELECT ma_nv, ho_ten, role, bound_device_id, bound_device_name, known_devices_json FROM employees WHERE ma_nv = ? LIMIT 1',
            [ma_nv]
        );
        if (!rows || rows.length === 0) {
            const err = new Error('Không tìm thấy nhân viên!');
            err.statusCode = 404;
            throw err;
        }
        const emp = rows[0];
        if (emp.role === 'admin') {
            const err = new Error('Tài khoản Quản trị viên không áp dụng ràng buộc thiết bị cá nhân!');
            err.statusCode = 400;
            throw err;
        }
        const knownDevices = safeParseKnownDevices(emp.known_devices_json);

        if (action === 'reset_devices') {
            await query(
                `UPDATE employees
                 SET bound_device_id = NULL,
                     bound_device_name = NULL,
                     pending_device_id = NULL,
                     pending_device_name = NULL,
                     device_change_reason = NULL,
                     known_devices_json = '[]',
                     multi_device_alert = 0,
                     device_binding_mode = 'recording',
                     token_version = COALESCE(token_version, 1) + 1
                 WHERE ma_nv = ?`,
                [ma_nv]
            );
            invalidateUserCache(ma_nv);

            await logAuditEvent({
                actor_id: current_user?.username || current_user?.ma_nv || 'admin',
                actor_role: 'admin',
                action: 'RESET_EMPLOYEE_DEVICES',
                resource: 'employee_device',
                details: { target_ma_nv: ma_nv, token_revoked: true }
            });

            return {
                success: true,
                message: `Đã làm mới liên kết thiết bị và đăng xuất toàn bộ phiên của ${emp.ho_ten || ma_nv}!`
            };
        }

        const chosenDevice = knownDevices.find((d) => d.device_id === target_device_id) || knownDevices[0] || null;
        const finalDeviceId = String(target_device_id || chosenDevice?.device_id || emp.bound_device_id || '').trim();
        if (!finalDeviceId) {
            const err = new Error('Chưa có thiết bị nào được ghi nhận để khóa cố định!');
            err.statusCode = 400;
            throw err;
        }

        const finalDeviceName = String(
            target_device_name ||
            chosenDevice?.device_name ||
            emp.bound_device_name ||
            resolveFriendlyDeviceName({ device_name: finalDeviceId })
        ).trim().slice(0, 150);
        const nowIso = new Date().toISOString();
        const singleDeviceList = [{
            device_id: finalDeviceId,
            device_name: finalDeviceName,
            short_tag: chosenDevice?.short_tag || computeDeviceShortTag(finalDeviceId),
            first_seen: chosenDevice?.first_seen || nowIso,
            last_seen: nowIso,
            ip: chosenDevice?.ip || '',
            login_count: chosenDevice?.login_count || 1
        }];

        await query(
            `UPDATE employees
             SET bound_device_id = ?,
                 bound_device_name = ?,
                 pending_device_id = NULL,
                 pending_device_name = NULL,
                 device_change_reason = NULL,
                 known_devices_json = ?,
                 multi_device_alert = 0,
                 device_binding_mode = 'enforced',
                 token_version = COALESCE(token_version, 1) + 1
             WHERE ma_nv = ?`,
            [finalDeviceId, finalDeviceName, JSON.stringify(singleDeviceList), ma_nv]
        );
        invalidateUserCache(ma_nv);

        await logAuditEvent({
            actor_id: current_user?.username || current_user?.ma_nv || 'admin',
            actor_role: 'admin',
            action: 'RESOLVE_MULTI_DEVICE_LOCK',
            resource: 'employee_device',
            details: {
                target_ma_nv: ma_nv,
                locked_device_id: finalDeviceId,
                locked_device_name: finalDeviceName,
                short_tag: singleDeviceList[0].short_tag,
                token_revoked: true,
                device_binding_mode: 'enforced'
            }
        });

        return {
            success: true,
            data: {
                ma_nv,
                bound_device_id: finalDeviceId,
                bound_device_name: finalDeviceName,
                device_binding_mode: 'enforced',
                multi_device_alert: 0,
                known_devices: singleDeviceList
            },
            message: `Đã khóa cứng máy ${finalDeviceName} (#${singleDeviceList[0].short_tag}) cho ${emp.ho_ten || ma_nv} và đăng xuất toàn bộ máy khác!`
        };
    }

    /**
     * Admin thay đổi chế độ liên kết thiết bị ('recording' | 'enforced')
     */
    async setDeviceBindingMode(ma_nv, mode, current_user = null) {
        if (!['recording', 'enforced'].includes(mode)) {
            const error = new Error("Chế độ ràng buộc thiết bị phải là 'recording' hoặc 'enforced'!");
            error.statusCode = 400;
            throw error;
        }
        const rows = await query('SELECT role FROM employees WHERE ma_nv = ? LIMIT 1', [ma_nv]);
        if (rows && rows[0] && rows[0].role === 'admin') {
            const error = new Error('Tài khoản Quản trị viên không áp dụng ràng buộc thiết bị cá nhân!');
            error.statusCode = 400;
            throw error;
        }

        await query('UPDATE employees SET device_binding_mode = ? WHERE ma_nv = ?', [mode, ma_nv]);

        await logAuditEvent({
            actor_id: current_user?.username || current_user?.ma_nv || 'admin',
            actor_role: 'admin',
            action: 'SET_DEVICE_BINDING_MODE',
            resource: 'employee_device',
            details: { target_ma_nv: ma_nv, mode }
        });

        return { success: true, message: `Đã cập nhật chế độ liên kết thiết bị thành ${mode}!` };
    }

    /**
     * V73 Admin: Xem danh sách phiên thiết bị kiểu Facebook (ONLINE/OFFLINE, tối đa 5 máy, tên rút gọn)
     */
    async getEmployeeDeviceHistory(ma_nv) {
        const cleanId = String(ma_nv || '').trim();
        if (!cleanId) {
            const err = new Error('Thiếu mã nhân viên!');
            err.statusCode = 400;
            throw err;
        }
        const empRows = await query(
            `SELECT ma_nv, ho_ten, role, last_login_device_id, last_login_device_name, last_login_at
             FROM employees WHERE ma_nv = ? LIMIT 1`,
            [cleanId]
        );
        if (!empRows || empRows.length === 0) {
            const err = new Error('Không tìm thấy nhân viên!');
            err.statusCode = 404;
            throw err;
        }
        const emp = empRows[0];
        const sessions = await getEmployeeDeviceSessions(emp.ma_nv);

        return {
            ma_nv: emp.ma_nv,
            ho_ten: emp.ho_ten,
            last_login: emp.last_login_device_id
                ? {
                      device_id: emp.last_login_device_id,
                      device_name: normalizeCleanDeviceName(emp.last_login_device_name || emp.last_login_device_id),
                      at: formatVnDateTimeIso(emp.last_login_at)
                  }
                : null,
            sessions,
            history: sessions
        };
    }

    /**
     * V73 Admin: Reset thiết bị của 1 nhân sự & thu hồi token cũ
     */
    async resetUserDevices(userId, current_user = null) {
        return resetSingleUserDevices(userId, current_user);
    }

    /**
     * B2 (G5): Kích hoạt đổi mật khẩu theo đợt (Staged Rollout)
     * Hỗ trợ dry-run, chọn theo vai trò (role), chức danh (chuc_danh/tổ/ca), hoặc danh sách mã nhân viên
     */
    async stagedForcePasswordChange({
        role = null,
        chuc_danh = null,
        ma_nv_list = null,
        limit = 50,
        offset = 0,
        dry_run = false,
        current_user = null
    } = {}) {
        const conditions = ["status = 'active'", "is_locked = 0"];
        const params = [];

        if (role) {
            conditions.push("role = ?");
            params.push(role);
        }

        if (chuc_danh) {
            conditions.push("chuc_danh LIKE ?");
            params.push(`%${chuc_danh}%`);
        }

        if (Array.isArray(ma_nv_list) && ma_nv_list.length > 0) {
            const placeholders = ma_nv_list.map(() => '?').join(', ');
            conditions.push(`ma_nv IN (${placeholders})`);
            params.push(...ma_nv_list);
        }

        const safeLimit = Math.max(1, Math.min(500, parseInt(limit, 10) || 50));
        const safeOffset = Math.max(0, parseInt(offset, 10) || 0);

        const selectSql = `
            SELECT ma_nv, ho_ten, role, chuc_danh, must_change_password
            FROM employees
            WHERE ${conditions.join(' AND ')}
            ORDER BY ma_nv ASC
            LIMIT ? OFFSET ?
        `;
        params.push(safeLimit, safeOffset);

        const targetEmployees = await query(selectSql, params);

        if (!targetEmployees || targetEmployees.length === 0) {
            return {
                success: true,
                dry_run: Boolean(dry_run),
                target_count: 0,
                target_employees: [],
                message: 'Không tìm thấy nhân viên nào phù hợp với tiêu chí lọc.'
            };
        }

        const targetIds = targetEmployees.map(e => e.ma_nv);

        if (dry_run) {
            return {
                success: true,
                dry_run: true,
                target_count: targetEmployees.length,
                target_employees: targetEmployees.map(e => ({
                    ma_nv: e.ma_nv,
                    ho_ten: e.ho_ten,
                    role: e.role,
                    chuc_danh: e.chuc_danh,
                    current_must_change: Boolean(e.must_change_password)
                })),
                message: `[DRY-RUN] Dự kiến đặt cờ must_change_password=1 cho ${targetEmployees.length} nhân viên (Không thay đổi DB thật).`
            };
        }

        // Thực thi cập nhật thực tế & tăng token_version để thu hồi JWT cũ
        const idPlaceholders = targetIds.map(() => '?').join(', ');
        const updateSql = `UPDATE employees SET must_change_password = 1, token_version = COALESCE(token_version, 1) + 1 WHERE ma_nv IN (${idPlaceholders})`;
        await query(updateSql, targetIds);
        for (const tid of targetIds) {
            invalidateUserCache(tid);
        }

        // Ghi nhận Audit Log
        await logAuditEvent({
            actor_id: current_user?.username || current_user?.ma_nv || 'system',
            actor_role: current_user?.role || 'admin',
            action: 'STAGED_FORCE_PASSWORD_CHANGE',
            resource: 'employees',
            details: {
                target_count: targetIds.length,
                target_ids: targetIds,
                filter: { role, chuc_danh, limit: safeLimit, offset: safeOffset }
            }
        });

        return {
            success: true,
            dry_run: false,
            updated_count: targetIds.length,
            target_employees: targetIds,
            message: `Đã kích hoạt đổi mật khẩu bắt buộc cho ${targetIds.length} nhân viên thành công!`
        };
    }
}

const employeeServiceInstance = new EmployeeService();
employeeServiceInstance.normalizePhone = normalizePhone;
employeeServiceInstance.normalizeUsername = normalizeUsername;
employeeServiceInstance.assertUniqueLoginIdentity = assertUniqueLoginIdentity;
employeeServiceInstance.sanitizeEmployeeRecord = sanitizeEmployeeRecord;

module.exports = employeeServiceInstance;

