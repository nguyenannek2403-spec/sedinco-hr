/**
 * Centralized Request Schemas for Core API Route Groups
 * Preserves all legacy & Zalo Mini App field aliases while enforcing strict bounds,
 * real calendar dates, finite numeric amounts, and pagination limits.
 */

const {
    isPlainObject,
    isValidIsoDate,
    parseComparableDateTime,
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
} = require('../middlewares/schemaValidator');

function hasNonEmptyString(val) {
    return typeof val === 'string' && val.trim().length > 0;
}

const deviceInfoField = customField((val, field) => {
    if (val === undefined || val === null) return null;
    if (typeof val === 'string') {
        return val.length <= 2000 ? null : `Trường ${field} không được vượt quá 2000 ký tự.`;
    }
    if (isPlainObject(val)) return null;
    return `Trường ${field} phải là đối tượng JSON hoặc chuỗi ký tự.`;
});

const holidayMultiplierField = customField((val, field) => {
    if (val === undefined || val === null) return null;
    if (typeof val === 'string' && val.trim() === '') return null;
    if (typeof val === 'boolean' || Array.isArray(val) || isPlainObject(val)) {
        return `Trường ${field} phải là số hệ số lương từ 1.0 đến 10.0.`;
    }
    const normalized = typeof val === 'string'
        ? val.trim().replace(/^x/i, '').replace(',', '.')
        : val;
    const num = parseFiniteNumber(normalized);
    if (!Number.isFinite(num) || num < 1.0 || num > 10.0) {
        return `Trường ${field} phải nằm trong khoảng từ 1.0 đến 10.0.`;
    }
    return null;
});

const mediaEvidenceField = customField((val, field) => {
    if (val === undefined || val === null) return null;
    if (typeof val === 'string') {
        return val.length <= 300000 ? null : `Trường ${field} vượt quá dung lượng cho phép.`;
    }
    if (isPlainObject(val) || Array.isArray(val)) return null;
    return `Trường ${field} không hợp lệ.`;
});

const customAllowancesField = customField((val, field) => {
    if (val === undefined || val === null) return null;
    if (typeof val === 'string') {
        return val.length <= 10000 ? null : `Trường ${field} không được vượt quá 10000 ký tự.`;
    }
    if (Array.isArray(val)) {
        return val.length <= 50 ? null : `Trường ${field} không được vượt quá 50 khoản phụ cấp.`;
    }
    return `Trường ${field} phải là mảng hoặc chuỗi JSON.`;
});

const allowedLocationItem = customField((val, field) => {
    if (!isPlainObject(val)) {
        return `Trường ${field} phải là đối tượng địa điểm hợp lệ.`;
    }
    if (val.name !== undefined && val.name !== null) {
        if (typeof val.name !== 'string' || val.name.trim().length > 200) {
            return `Trường ${field}.name không được vượt quá 200 ký tự.`;
        }
    }
    if (val.lat !== undefined && val.lat !== null) {
        const lat = parseFiniteNumber(val.lat, { allowCommaDecimal: true });
        if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
            return `Trường ${field}.lat phải nằm trong khoảng -90 đến 90.`;
        }
    }
    if (val.lng !== undefined && val.lng !== null) {
        const lng = parseFiniteNumber(val.lng, { allowCommaDecimal: true });
        if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
            return `Trường ${field}.lng phải nằm trong khoảng -180 đến 180.`;
        }
    }
    if (val.radius !== undefined && val.radius !== null) {
        const r = parseFiniteNumber(val.radius, { allowCommaDecimal: true });
        if (!Number.isFinite(r) || r <= 0 || r > 50000) {
            return `Trường ${field}.radius phải nằm trong khoảng 1 đến 50000 mét.`;
        }
    }
    return null;
});

const paginationQuery = {
    page: integer({ min: 1, max: 100000, allowEmptyString: true }),
    limit: integer({ min: 1, max: 500, allowEmptyString: true })
};

const monthYearQuery = {
    month: integer({ min: 1, max: 12, allowEmptyString: true }),
    year: integer({ min: 2000, max: 2100, allowEmptyString: true })
};

// ── 1. Auth Schemas ──────────────────────────────────────────────────────────
const loginSchema = {
    body: {
        identifier: string({ max: 120 }),
        phone: string({ max: 120 }),
        login_username: string({ max: 120 }),
        username: string({ max: 120 }),
        ma_nv: string({ max: 120 }),
        password: string({ required: true, min: 1, max: 256, trim: false }),
        device_id: string({ nullable: true, allowEmpty: true, max: 256 }),
        device_name: string({ nullable: true, allowEmpty: true, max: 256 }),
        device_info: deviceInfoField
    },
    custom({ body, isMultipart, addError }) {
        if (isMultipart) return;
        const hasId = ['identifier', 'phone', 'login_username', 'username', 'ma_nv']
            .some((k) => hasNonEmptyString(body[k]));
        if (!hasId) {
            addError('identifier', 'Vui lòng nhập tài khoản, số điện thoại hoặc mã nhân viên.');
        }
    }
};

const adminLoginSchema = {
    body: {
        username: string({ required: true, min: 1, max: 120 }),
        password: string({ required: true, min: 1, max: 256, trim: false }),
        device_id: string({ nullable: true, allowEmpty: true, max: 256 }),
        device_name: string({ nullable: true, allowEmpty: true, max: 256 }),
        device_info: deviceInfoField
    }
};

const adminRegisterSchema = {
    body: {
        username: string({ required: true, min: 1, max: 100 }),
        password: string({ required: true, min: 1, max: 256, trim: false }),
        ho_ten: string({ nullable: true, allowEmpty: true, max: 150 })
    }
};

const changePasswordSchema = {
    body: {
        ma_nv: string({ nullable: true, allowEmpty: true, max: 64 }),
        old_password: string({ nullable: true, allowEmpty: true, max: 256, trim: false }),
        oldPassword: string({ nullable: true, allowEmpty: true, max: 256, trim: false }),
        current_password: string({ nullable: true, allowEmpty: true, max: 256, trim: false }),
        new_password: string({ nullable: true, allowEmpty: true, max: 256, trim: false }),
        newPassword: string({ nullable: true, allowEmpty: true, max: 256, trim: false }),
        new_username: string({ nullable: true, allowEmpty: true, max: 100 }),
        login_username: string({ nullable: true, allowEmpty: true, max: 100 }),
        username: string({ nullable: true, allowEmpty: true, max: 100 }),
        phone: string({ nullable: true, allowEmpty: true, max: 30 })
    },
    custom({ body, isMultipart, addError }) {
        if (isMultipart) return;
        const hasNewPass = hasNonEmptyString(body.new_password) || hasNonEmptyString(body.newPassword);
        const alreadyErrored =
            (body.new_password !== undefined && body.new_password !== null && typeof body.new_password !== 'string') ||
            (body.newPassword !== undefined && body.newPassword !== null && typeof body.newPassword !== 'string');
        if (!hasNewPass && !alreadyErrored) {
            addError('new_password', 'Vui lòng nhập mật khẩu mới.');
        }
    }
};

const updateCredentialsSchema = {
    body: {
        old_password: string({ nullable: true, allowEmpty: true, max: 256, trim: false }),
        oldPassword: string({ nullable: true, allowEmpty: true, max: 256, trim: false }),
        current_password: string({ nullable: true, allowEmpty: true, max: 256, trim: false }),
        new_password: string({ nullable: true, allowEmpty: true, max: 256, trim: false }),
        newPassword: string({ nullable: true, allowEmpty: true, max: 256, trim: false }),
        new_username: string({ nullable: true, allowEmpty: true, max: 100 }),
        login_username: string({ nullable: true, allowEmpty: true, max: 100 }),
        username: string({ nullable: true, allowEmpty: true, max: 100 }),
        phone: string({ nullable: true, allowEmpty: true, max: 30 })
    }
};

const updateThemeSchema = {
    body: {
        theme_preference: enumValue(['light', 'dark'], { caseInsensitive: true }),
        theme: enumValue(['light', 'dark'], { caseInsensitive: true })
    },
    custom({ body, isMultipart, addError }) {
        if (isMultipart) return;
        if (body.theme_preference === undefined && body.theme === undefined) {
            addError('theme_preference', 'Vui lòng chọn giao diện (light hoặc dark).');
        }
    }
};

const updatePreferencesSchema = {
    body: {
        theme_preference: enumValue(['light', 'dark'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        theme: enumValue(['light', 'dark'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        font_scale: integer({ nullable: true, min: 50, max: 200 })
    }
};

const updateBankCardSchema = {
    body: {
        bank_code: string({ nullable: true, allowEmpty: true, max: 32 }),
        bank_name: string({ nullable: true, allowEmpty: true, max: 120 }),
        bank_account_number: string({ nullable: true, allowEmpty: true, max: 64 }),
        bank_account_name: string({ nullable: true, allowEmpty: true, max: 150 }),
        qr_image: string({ nullable: true, allowEmpty: true, max: 500000 })
    }
};

const lookupBankAccountSchema = {
    body: {
        bin: string({ nullable: true, allowEmpty: true, max: 20 }),
        accountNumber: string({ nullable: true, allowEmpty: true, max: 40 })
    }
};

const updateAvatarSchema = {
    body: {
        ma_nv: string({ nullable: true, allowEmpty: true, max: 64 }),
        avatar_url: string({ nullable: true, allowEmpty: true, max: 300000 })
    }
};

const logoutSchema = {
    body: {
        device_id: string({ nullable: true, allowEmpty: true, max: 256 })
    }
};

// ── 2. Employee Schemas ──────────────────────────────────────────────────────
const employeeBodyFields = {
    ma_nv: string({ nullable: true, allowEmpty: true, max: 64 }),
    ho_ten: string({ nullable: true, allowEmpty: true, max: 150 }),
    ngay_sinh: dateOrDateTime({ nullable: true, allowEmptyString: true, minYear: 1920, maxYear: 2100 }),
    ngay_bat_dau_lam: dateOrDateTime({ nullable: true, allowEmptyString: true, minYear: 1980, maxYear: 2100 }),
    ngay_chinh_thuc: dateOrDateTime({ nullable: true, allowEmptyString: true, minYear: 1980, maxYear: 2100 }),
    termination_date: dateOrDateTime({ nullable: true, allowEmptyString: true, minYear: 1980, maxYear: 2100 }),
    salary_effective_from: isoDate({ nullable: true, allowEmptyString: true, minYear: 1980, maxYear: 2100 }),
    salary_change_note: string({ nullable: true, allowEmpty: true, max: 255 }),
    dien_thoai: string({ nullable: true, allowEmpty: true, max: 30 }),
    phone: string({ nullable: true, allowEmpty: true, max: 30 }),
    login_username: string({ nullable: true, allowEmpty: true, max: 100 }),
    username: string({ nullable: true, allowEmpty: true, max: 100 }),
    password: string({ nullable: true, allowEmpty: true, max: 256, trim: false }),
    email: string({ nullable: true, allowEmpty: true, max: 150 }),
    chuc_danh: string({ nullable: true, allowEmpty: true, max: 120 }),
    department: string({ nullable: true, allowEmpty: true, max: 120 }),
    phong_ban: string({ nullable: true, allowEmpty: true, max: 120 }),
    role: enumValue(['worker', 'accountant', 'admin', 'employee'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
    shift_type: string({ nullable: true, allowEmpty: true, max: 64 }),
    status: string({ nullable: true, allowEmpty: true, max: 32 }),
    luong_cb: vndAmount({ nullable: false, allowEmptyString: false, allowNegative: false }),
    phu_cap: vndAmount({ nullable: true, allowEmptyString: true, allowNegative: false }),
    phu_cap_an_trua: vndAmount({ nullable: false, allowEmptyString: true, allowNegative: false }),
    phu_cap_xang_xe: vndAmount({ nullable: false, allowEmptyString: true, allowNegative: false }),
    phu_cap_nha_o: vndAmount({ nullable: false, allowEmptyString: true, allowNegative: false }),
    phu_cap_chuyen_can: vndAmount({ nullable: true, allowEmptyString: true, allowNegative: false }),
    phu_cap_trach_nhiem: vndAmount({ nullable: false, allowEmptyString: true, allowNegative: false }),
    phu_cap_tiep_khach: vndAmount({ nullable: false, allowEmptyString: true, allowNegative: false }),
    phu_cap_khac: vndAmount({ nullable: true, allowEmptyString: true, allowNegative: false }),
    thuong_htcv: vndAmount({ nullable: false, allowEmptyString: true, allowNegative: false }),
    custom_allowances: customAllowancesField,
    has_insurance: boolean({ nullable: true, coerce: true, allowEmptyString: true }),
    keep_logs: boolean({ nullable: true, coerce: true, allowEmptyString: true }),
    is_locked: boolean({ nullable: true, coerce: true, allowEmptyString: true }),
    custom_start_time: time({ nullable: true, allowEmptyString: true }),
    custom_end_time: time({ nullable: true, allowEmptyString: true }),
    annual_leave_quota: number({ nullable: true, allowEmptyString: true, min: 0, max: 365, allowCommaDecimal: true }),
    cccd: string({ nullable: true, allowEmpty: true, max: 50 }),
    cmnd: string({ nullable: true, allowEmpty: true, max: 50 }),
    id_number: string({ nullable: true, allowEmpty: true, max: 50 }),
    dia_chi: string({ nullable: true, allowEmpty: true, max: 500 }),
    address: string({ nullable: true, allowEmpty: true, max: 500 }),
    ghi_chu: string({ nullable: true, allowEmpty: true, max: 1000 }),
    note: string({ nullable: true, allowEmpty: true, max: 1000 }),
    bank_code: string({ nullable: true, allowEmpty: true, max: 32 }),
    bank_name: string({ nullable: true, allowEmpty: true, max: 120 }),
    bank_account_number: string({ nullable: true, allowEmpty: true, max: 64 }),
    bank_account_name: string({ nullable: true, allowEmpty: true, max: 150 }),
    avatar_url: string({ nullable: true, allowEmpty: true, max: 300000 })
};

const getEmployeesSchema = { query: paginationQuery };
const employeeIdParamSchema = { params: { id: string({ required: true, min: 1, max: 64 }) } };
const employeeMaNvParamSchema = { params: { ma_nv: string({ required: true, min: 1, max: 64 }) } };
const createEmployeeSchema = { body: employeeBodyFields };
const updateEmployeeSchema = { params: { id: string({ required: true, min: 1, max: 64 }) }, body: employeeBodyFields };

const updateEmployeeRoleSchema = {
    params: { ma_nv: string({ required: true, min: 1, max: 64 }) },
    body: {
        role: enumValue(['worker', 'accountant', 'admin', 'employee'], { required: true, caseInsensitive: true })
    }
};

const updateEmployeeShiftSchema = {
    params: { ma_nv: string({ required: true, min: 1, max: 64 }) },
    body: {
        shift_type: string({ nullable: true, allowEmpty: true, max: 64 }),
        annual_leave_quota: number({ nullable: true, allowEmptyString: true, min: 0, max: 365, allowCommaDecimal: true }),
        custom_start_time: time({ nullable: true, allowEmptyString: true }),
        custom_end_time: time({ nullable: true, allowEmptyString: true })
    }
};

const updateEmployeeStatusSchema = {
    body: {
        status: string({ nullable: true, allowEmpty: true, max: 32 }),
        is_locked: boolean({ nullable: true, coerce: true, allowEmptyString: true })
    }
};

const requestDeviceChangeSchema = {
    body: {
        new_device_id: string({ nullable: true, allowEmpty: true, max: 256 }),
        device_name: string({ nullable: true, allowEmpty: true, max: 256 }),
        reason: string({ nullable: true, allowEmpty: true, max: 500 })
    }
};

const approveOrRejectDeviceSchema = {
    body: {
        ma_nv: string({ nullable: true, allowEmpty: true, max: 64 }),
        employee_id: string({ nullable: true, allowEmpty: true, max: 64 })
    }
};

const deviceBindingModeSchema = {
    params: { ma_nv: string({ required: true, min: 1, max: 64 }) },
    body: {
        mode: enumValue(['recording', 'enforced'], { required: true })
    }
};

const resolveDevicesSchema = {
    params: { ma_nv: string({ required: true, min: 1, max: 64 }) },
    body: {
        target_device_id: string({ nullable: true, allowEmpty: true, max: 256 }),
        target_device_name: string({ nullable: true, allowEmpty: true, max: 256 }),
        action: string({ nullable: true, allowEmpty: true, max: 64 })
    }
};

const stagedForcePasswordSchema = {
    body: {
        role: string({ nullable: true, allowEmpty: true, max: 32 }),
        chuc_danh: string({ nullable: true, allowEmpty: true, max: 120 }),
        ma_nv_list: array({ nullable: true, max: 1000, item: string({ min: 1, max: 64 }) }),
        limit: integer({ nullable: true, min: 1, max: 500 }),
        offset: integer({ nullable: true, min: 0, max: 100000 }),
        dry_run: boolean({ nullable: true, coerce: true })
    }
};

const accountantPermissionsField = customField((val, field) => {
    const isPermBool = (v) => typeof v === 'boolean' || v === 0 || v === 1;
    if (Array.isArray(val)) {
        if (val.length > 200) {
            return `Trường ${field} không được vượt quá 200 quyền.`;
        }
        for (let i = 0; i < val.length; i++) {
            const item = val[i];
            if (!isPlainObject(item)) {
                return `Trường ${field}[${i}] phải là đối tượng { permission_key, is_enabled }.`;
            }
            if (typeof item.permission_key !== 'string' || item.permission_key.trim().length === 0 || item.permission_key.trim().length > 100) {
                return `Trường ${field}[${i}].permission_key phải là chuỗi ký tự hợp lệ (1-100 ký tự).`;
            }
            if (!isPermBool(item.is_enabled)) {
                return `Trường ${field}[${i}].is_enabled phải là boolean hoặc 0/1.`;
            }
        }
        return null;
    }
    if (isPlainObject(val)) {
        const keys = Object.keys(val);
        if (keys.length > 200) {
            return `Trường ${field} không được vượt quá 200 quyền.`;
        }
        for (const k of keys) {
            if (!k.trim() || k.length > 100) {
                return `Khóa phân quyền "${k}" không hợp lệ.`;
            }
            if (!isPermBool(val[k])) {
                return `Giá trị phân quyền "${k}" phải là boolean hoặc 0/1.`;
            }
        }
        return null;
    }
    return `Trường ${field} phải là đối tượng JSON phân quyền hoặc mảng { permission_key, is_enabled }.`;
});

const updateAccountantPermissionsBodySchema = {
    body: {
        permissions: accountantPermissionsField
    }
};

const updateAccountantPermissionsSchema = {
    params: { id: string({ required: true, min: 1, max: 64 }) },
    body: {
        permissions: accountantPermissionsField
    }
};

// ── 3. Payroll Schemas ───────────────────────────────────────────────────────
const payrollQuerySchema = {
    query: {
        ...monthYearQuery,
        ...paginationQuery,
        ma_nv: string({ nullable: true, allowEmpty: true, max: 64 })
    }
};

const payrollCalculateSchema = {
    query: monthYearQuery,
    body: {
        month: integer({ min: 1, max: 12 }),
        year: integer({ min: 2000, max: 2100 })
    }
};

const payrollAdjustSchema = {
    body: {
        ma_nv: string({ required: true, min: 1, max: 64 }),
        month: integer({ min: 1, max: 12 }),
        year: integer({ min: 2000, max: 2100 }),
        bonus_amount: vndAmount({ allowNegative: false }),
        penalty_amount: vndAmount({ allowNegative: false }),
        advance_deduction: vndAmount({ allowNegative: false }),
        adjustment_note: string({ nullable: true, allowEmpty: true, max: 255 })
    }
};

const PAYROLL_CONFIRM_ACTIONS = [
    'CONFIRMED', 'CONFIRM', 'CONFIRM_REPORT',
    'DISPUTED', 'DISPUTE',
    'RECEIVED', 'CONFIRM_RECEIVED'
];

const payrollConfirmSchema = {
    body: {
        month: integer({ min: 1, max: 12 }),
        year: integer({ min: 2000, max: 2100 }),
        status: enumValue(PAYROLL_CONFIRM_ACTIONS, { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        action: enumValue(PAYROLL_CONFIRM_ACTIONS, { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        note: string({ nullable: true, allowEmpty: true, max: 1000 }),
        dispute_reason: string({ nullable: true, allowEmpty: true, max: 1000 }),
        dispute_evidence_media: mediaEvidenceField
    }
};

const payrollResolveDisputeSchema = {
    body: {
        ma_nv: string({ required: true, min: 1, max: 64 }),
        month: integer({ min: 1, max: 12 }),
        year: integer({ min: 2000, max: 2100 }),
        admin_response: string({ nullable: true, allowEmpty: true, max: 1000 }),
        new_status: enumValue(['PENDING', 'CONFIRMED', 'DISPUTED', 'RESOLVED'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        status: enumValue(['PENDING', 'CONFIRMED', 'DISPUTED', 'RESOLVED'], { nullable: true, allowEmptyString: true, caseInsensitive: true })
    }
};

const payrollSendReportSchema = {
    body: {
        month: integer({ min: 1, max: 12 }),
        year: integer({ min: 2000, max: 2100 }),
        ma_nv: string({ nullable: true, allowEmpty: true, max: 64 }),
        send_all: boolean({ nullable: true, coerce: true })
    }
};

const payrollPaymentStatusSchema = {
    body: {
        ma_nv: string({ required: true, min: 1, max: 64 }),
        month: integer({ required: true, min: 1, max: 12 }),
        year: integer({ required: true, min: 2000, max: 2100 }),
        status: enumValue(['PAID', 'UNPAID'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        transfer_note: string({ nullable: true, allowEmpty: true, max: 500 })
    }
};

const payrollPostLockAdjustmentSchema = {
    body: {
        ma_nv: string({ required: true, min: 1, max: 64 }),
        source_month: integer({ required: true, min: 1, max: 12 }),
        source_year: integer({ required: true, min: 2000, max: 2100 }),
        target_month: integer({ nullable: true, min: 1, max: 12 }),
        target_year: integer({ nullable: true, min: 2000, max: 2100 }),
        adjustment_type: enumValue(['CORRECTION', 'RETRO_PAY', 'CARRY_OVER_DEBT', 'BONUS', 'DEDUCTION'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        amount: vndAmount({ required: true, allowNegative: true }),
        reason: string({ nullable: true, allowEmpty: true, max: 255 })
    }
};

// ── 4. Request Schemas ───────────────────────────────────────────────────────
const getRequestsSchema = { query: paginationQuery };
const getLeaveBalanceSchema = {
    query: {
        ...monthYearQuery,
        ma_nv: string({ nullable: true, allowEmpty: true, max: 64 })
    }
};
const getOtRegistrationsSchema = { query: monthYearQuery };
const requestIdParamSchema = { params: { id: integer({ required: true, min: 1 }) } };

const createRequestSchema = {
    body: {
        employee_id: string({ nullable: true, allowEmpty: true, max: 64 }),
        request_type: string({ nullable: true, allowEmpty: true, max: 80 }),
        type: string({ nullable: true, allowEmpty: true, max: 80 }),
        start_datetime: dateOrDateTime({ nullable: true, allowEmptyString: true }),
        end_datetime: dateOrDateTime({ nullable: true, allowEmptyString: true }),
        request_date: dateOrDateTime({ nullable: true, allowEmptyString: true }),
        from_date: dateOrDateTime({ nullable: true, allowEmptyString: true }),
        to_date: dateOrDateTime({ nullable: true, allowEmptyString: true }),
        start_date: dateOrDateTime({ nullable: true, allowEmptyString: true }),
        end_date: dateOrDateTime({ nullable: true, allowEmptyString: true }),
        tu_ngay: dateOrDateTime({ nullable: true, allowEmptyString: true }),
        den_ngay: dateOrDateTime({ nullable: true, allowEmptyString: true }),
        date: dateOrDateTime({ nullable: true, allowEmptyString: true }),
        shift_scope: string({ nullable: true, allowEmpty: true, max: 32 }),
        reason: string({ nullable: true, allowEmpty: true, max: 2000 }),
        advance_amount: vndAmount({ nullable: true, allowEmptyString: true, allowNegative: false }),
        correction_mode: string({ nullable: true, allowEmpty: true, max: 32 }),
        check_in_time: time({ nullable: true, allowEmptyString: true }),
        check_out_time: time({ nullable: true, allowEmptyString: true }),
        start_time: time({ nullable: true, allowEmptyString: true }),
        end_time: time({ nullable: true, allowEmptyString: true }),
        ot_hours: number({ nullable: true, allowEmptyString: true, min: 0, max: 24, allowCommaDecimal: true }),
        evidence_image: mediaEvidenceField,
        media_category: string({ nullable: true, allowEmpty: true, max: 64 }),
        category: string({ nullable: true, allowEmpty: true, max: 64 })
    },
    custom({ body, isMultipart, addError }) {
        if (isMultipart) return;
        const hasType = hasNonEmptyString(body.request_type) || hasNonEmptyString(body.type);
        if (!hasType) {
            addError('request_type', 'Vui lòng chọn loại đơn từ.');
        }
        const sDate = extractIsoDatePrefix(body.start_date || body.from_date || body.tu_ngay);
        const eDate = extractIsoDatePrefix(body.end_date || body.to_date || body.den_ngay);
        if (sDate && eDate && eDate < sDate) {
            addError('end_date', 'Ngày kết thúc không được nhỏ hơn ngày bắt đầu.');
        }
        const sDt = parseComparableDateTime(body.start_datetime);
        const eDt = parseComparableDateTime(body.end_datetime);
        if (Number.isFinite(sDt) && Number.isFinite(eDt) && eDt < sDt) {
            addError('end_datetime', 'Thời gian kết thúc không được nhỏ hơn thời gian bắt đầu.');
        }
    }
};

const createOtPreRegisterSchema = {
    body: {
        employee_id: string({ nullable: true, allowEmpty: true, max: 64 }),
        work_date: isoDate({ required: true, minYear: 2000, maxYear: 2100 }),
        expected_hours: number({ required: true, min: 0.1, max: 24, allowCommaDecimal: true }),
        reason: string({ nullable: true, allowEmpty: true, max: 1000 })
    }
};

const batchApproveRequestsSchema = {
    body: {
        request_ids: array({ required: true, min: 1, max: 500, item: integer({ min: 1 }) })
    }
};

const updateRequestStatusSchema = {
    params: { id: integer({ required: true, min: 1 }) },
    body: {
        status: enumValue(['approved', 'rejected'], { required: true, caseInsensitive: true }),
        reject_reason: string({ nullable: true, allowEmpty: true, max: 500 }),
        reason: string({ nullable: true, allowEmpty: true, max: 500 })
    }
};

const updateOtStatusSchema = {
    params: { id: integer({ required: true, min: 1 }) },
    body: {
        status: enumValue(['approved', 'rejected'], { required: true, caseInsensitive: true })
    }
};

// ── 5. Holiday Schemas ───────────────────────────────────────────────────────
const holidayBody = {
    holiday_name: string({ nullable: true, allowEmpty: true, max: 150 }),
    name: string({ nullable: true, allowEmpty: true, max: 150 }),
    start_date: isoDate({ required: true, minYear: 2000, maxYear: 2100 }),
    end_date: isoDate({ nullable: true, allowEmptyString: true, minYear: 2000, maxYear: 2100 }),
    salary_multiplier: holidayMultiplierField,
    multiplier: holidayMultiplierField
};

function validateHolidayCrossFields({ body, isMultipart, addError }) {
    if (isMultipart) return;
    if (!hasNonEmptyString(body.holiday_name) && !hasNonEmptyString(body.name)) {
        addError('holiday_name', 'Tên ngày lễ không được để trống.');
    }
    const s = typeof body.start_date === 'string' ? body.start_date.trim() : '';
    const e = typeof body.end_date === 'string' ? body.end_date.trim() : '';
    if (s && e && isValidIsoDate(s) && isValidIsoDate(e) && e < s) {
        addError('end_date', 'Ngày kết thúc nghỉ lễ không được trước ngày bắt đầu.');
    }
}

const createHolidaySchema = { body: holidayBody, custom: validateHolidayCrossFields };
const updateHolidaySchema = {
    params: { id: integer({ required: true, min: 1 }) },
    body: holidayBody,
    custom: validateHolidayCrossFields
};
const deleteHolidaySchema = { params: { id: integer({ required: true, min: 1 }) } };

// ── 6. Company Settings Schemas ──────────────────────────────────────────────
const updateCompanySchema = {
    body: {
        company_name: string({ min: 1, max: 200 }),
        name: string({ min: 1, max: 200 }),
        phone: string({ nullable: true, allowEmpty: true, max: 30 }),
        address: string({ nullable: true, allowEmpty: true, max: 500 }),
        tax_code: string({ nullable: true, allowEmpty: true, max: 50 }),
        logo_url: string({ nullable: true, allowEmpty: true, max: 300000 }),
        announcement_text: string({ nullable: true, allowEmpty: true, max: 50000 }),
        work_start: time({ nullable: true, allowEmptyString: true }),
        lunch_start: time({ nullable: true, allowEmptyString: true }),
        lunch_end: time({ nullable: true, allowEmptyString: true }),
        work_end: time({ nullable: true, allowEmptyString: true }),
        grace_period_minutes: integer({ nullable: true, allowEmptyString: true, min: 0, max: 240 }),
        late_policy_type: enumValue(['NONE', 'PER_MINUTE', 'PER_OCCURRENCE', 'DEDUCT_WORKDAY'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        free_late_occurrences: integer({ nullable: true, allowEmptyString: true, min: 0, max: 31 }),
        late_penalty_per_minute: integer({ nullable: true, allowEmptyString: true, min: 0, max: 10000000 }),
        penalty_per_minute: integer({ nullable: true, allowEmptyString: true, min: 0, max: 10000000 }),
        early_penalty_per_minute: number({ nullable: true, allowEmptyString: true, min: 0, max: 10000000, allowCommaDecimal: true }),
        late_penalty_amount: integer({ nullable: true, allowEmptyString: true, min: 0, max: 50000000 }),
        penalty_fixed_block: integer({ nullable: true, allowEmptyString: true, min: 0, max: 50000000 }),
        penalty_salary_percent: number({ nullable: true, allowEmptyString: true, min: 0, max: 100, allowCommaDecimal: true }),
        max_late_minutes_for_half_day: integer({ nullable: true, allowEmptyString: true, min: 1, max: 480 }),
        free_late_exempts_halfday: boolean({ nullable: true, coerce: true, allowEmptyString: true }),
        probation_allowance_full: boolean({ nullable: true, coerce: true, allowEmptyString: true }),
        monthly_paid_leave_limit: number({ nullable: true, allowEmptyString: true, min: 0, max: 31, allowCommaDecimal: true }),
        probation_salary_percent: number({ nullable: true, allowEmptyString: true, min: 0, max: 100, allowCommaDecimal: true }),
        ot_rate_weekday: number({ nullable: true, allowEmptyString: true, min: 1, max: 10, allowCommaDecimal: true }),
        ot_rate_weekend: number({ nullable: true, allowEmptyString: true, min: 1, max: 10, allowCommaDecimal: true }),
        ot_rate_holiday: number({ nullable: true, allowEmptyString: true, min: 1, max: 10, allowCommaDecimal: true }),
        custom_ot_hourly_rate: number({ nullable: true, allowEmptyString: true, min: 0, max: 50000000, allowCommaDecimal: true }),
        ot_calculation_mode: enumValue(['APPROVED_OR_AUTO', 'REQUIRE_APPROVAL', 'AUTO_ACTUAL'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        insurance_rate: number({ nullable: true, allowEmptyString: true, min: 0, max: 100, allowCommaDecimal: true }),
        negative_salary_policy: enumValue(['CLAMP_ZERO', 'SHOW_NEGATIVE'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        log_retention_days: integer({ nullable: true, allowEmptyString: true, min: 1, max: 365 }),
        standard_work_days: number({ nullable: true, allowEmptyString: true, min: 1, max: 31, allowCommaDecimal: true }),
        saturday_mode: enumValue(['FULL', 'MORNING_ONLY', 'OFF'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        standard_workdays_mode: enumValue(['CALENDAR', 'FIXED'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        workday_credit_mode: enumValue(['PROPORTIONAL_MINUTES', 'SESSION_THRESHOLD'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        grace_mode: enumValue(['DEDUCT_GRACE', 'THRESHOLD_ONLY'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        early_grace_minutes: integer({ nullable: true, allowEmptyString: true, min: 0, max: 120 }),
        forgot_checkout_policy: enumValue(['INCOMPLETE_ZERO', 'LEGACY_MORNING_HALF'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        holiday_work_pay_mode: enumValue(['BLLD_400', 'TOTAL_300'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        leave_quota_mode: enumValue(['ANNUAL_POOL', 'MONTHLY_CAP'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        bhxh_min_unpaid_exempt_days: integer({ nullable: true, allowEmptyString: true, min: 0, max: 31 }),
        punch_debounce_minutes: integer({ nullable: true, allowEmptyString: true, min: 0, max: 60 }),
        punch_mode: enumValue(['TWO_PUNCH', 'FOUR_PUNCH'], { nullable: true, allowEmptyString: true, caseInsensitive: true }),
        night_shift_bonus_percent: number({ nullable: true, allowEmptyString: true, min: 0, max: 200, allowCommaDecimal: true }),
        allow_flexible_makeup: boolean({ nullable: true, coerce: true, allowEmptyString: true }),
        latitude: number({ nullable: true, allowEmptyString: true, min: -90, max: 90, allowCommaDecimal: true }),
        longitude: number({ nullable: true, allowEmptyString: true, min: -180, max: 180, allowCommaDecimal: true }),
        radius_meters: number({ nullable: true, allowEmptyString: true, min: 1, max: 50000, allowCommaDecimal: true }),
        geofence_radius: number({ nullable: true, allowEmptyString: true, min: 1, max: 50000, allowCommaDecimal: true }),
        office_ip_whitelist: string({ nullable: true, allowEmpty: true, max: 2000 }),
        allowed_locations: array({ min: 1, max: 50, item: allowedLocationItem })
    }
};

const saveWifiIpSchema = {
    body: {
        ip: string({ nullable: true, allowEmpty: true, max: 64 })
    }
};

// ── 7. Attendance Update Schema ──────────────────────────────────────────────
const attendanceUpdateSchema = {
    body: {
        ma_nv: string({ required: true, min: 1, max: 64 }),
        date: isoDate({ nullable: true, allowEmptyString: true, minYear: 2000, maxYear: 2100 }),
        dateStr: isoDate({ nullable: true, allowEmptyString: true, minYear: 2000, maxYear: 2100 }),
        day: integer({ nullable: true, allowEmptyString: true, min: 1, max: 31 }),
        month: integer({ nullable: true, allowEmptyString: true, min: 1, max: 12 }),
        year: integer({ nullable: true, allowEmptyString: true, min: 2000, max: 2100 }),
        status: string({ nullable: true, allowEmpty: true, max: 32 }),
        ot_hours: number({ nullable: true, allowEmptyString: true, min: 0, max: 24, allowCommaDecimal: true }),
        isDelete: boolean({ nullable: true, coerce: true }),
        check_in_time: time({ nullable: true, allowEmptyString: true }),
        check_out_time: time({ nullable: true, allowEmptyString: true }),
        reason: string({ nullable: true, allowEmpty: true, max: 500 })
    },
    custom({ body, isMultipart, addError }) {
        if (isMultipart) return;
        const hasIso = hasNonEmptyString(body.date) || hasNonEmptyString(body.dateStr);
        const hasParts = body.day !== undefined && body.month !== undefined && body.year !== undefined;
        if (!hasIso && !hasParts) {
            addError('date', 'Vui lòng cung cấp ngày chấm công (date hoặc day/month/year).');
        }
        if (!hasIso && hasParts) {
            const iso = `${String(body.year).padStart(4, '0')}-${String(body.month).padStart(2, '0')}-${String(body.day).padStart(2, '0')}`;
            if (!isValidIsoDate(iso)) {
                addError('date', 'Ngày tháng năm chấm công không hợp lệ.');
            }
        }
    }
};

module.exports = {
    loginSchema,
    adminLoginSchema,
    adminRegisterSchema,
    changePasswordSchema,
    updateCredentialsSchema,
    updateThemeSchema,
    updatePreferencesSchema,
    updateBankCardSchema,
    lookupBankAccountSchema,
    updateAvatarSchema,
    logoutSchema,
    getEmployeesSchema,
    employeeIdParamSchema,
    employeeMaNvParamSchema,
    createEmployeeSchema,
    updateEmployeeSchema,
    updateEmployeeRoleSchema,
    updateEmployeeShiftSchema,
    updateEmployeeStatusSchema,
    requestDeviceChangeSchema,
    approveOrRejectDeviceSchema,
    deviceBindingModeSchema,
    resolveDevicesSchema,
    stagedForcePasswordSchema,
    updateAccountantPermissionsBodySchema,
    updateAccountantPermissionsSchema,
    payrollQuerySchema,
    payrollCalculateSchema,
    payrollAdjustSchema,
    payrollConfirmSchema,
    payrollResolveDisputeSchema,
    payrollSendReportSchema,
    payrollPaymentStatusSchema,
    payrollPostLockAdjustmentSchema,
    getRequestsSchema,
    getLeaveBalanceSchema,
    getOtRegistrationsSchema,
    requestIdParamSchema,
    createRequestSchema,
    createOtPreRegisterSchema,
    batchApproveRequestsSchema,
    updateRequestStatusSchema,
    updateOtStatusSchema,
    createHolidaySchema,
    updateHolidaySchema,
    deleteHolidaySchema,
    updateCompanySchema,
    saveWifiIpSchema,
    updatePenaltiesSchema: updateCompanySchema,
    attendanceUpdateSchema
};
