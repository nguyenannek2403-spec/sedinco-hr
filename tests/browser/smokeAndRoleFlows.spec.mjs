/**
 * Official Playwright E2E Smoke & Role-Flow Test Suite (Sedinco HR)
 *
 * Modes:
 *   - E2E_MODE=live : Real Express app + local MySQL `sedinco_hr_test` via TestHarness
 *   - E2E_MODE=mock : Compiled production bundle (`zalo-miniapp-frontend/www`) + deterministic API harness
 *   - unset         : Auto-selects `live` if 127.0.0.1:DB_PORT accepts TCP, otherwise `mock`
 *
 * Strict anti-hang guarantees: hard <= 25s watchdog, guaranteed cleanup in `finally`, explicit exit code.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../..');
const frontendDistDir = path.join(repoRoot, 'zalo-miniapp-frontend', 'www');

const HARD_TIMEOUT_MS = 25000;
const NOTIF_TOP_DRIFT_MAX_PX = 4;

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2'
};

function probeTcp(host, port, timeoutMs = 400) {
    return new Promise((resolve) => {
        const socket = net.createConnection({ host, port });
        let settled = false;
        const finish = (ok) => {
            if (settled) return;
            settled = true;
            socket.destroy();
            resolve(ok);
        };
        socket.setTimeout(timeoutMs);
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
        socket.once('timeout', () => finish(false));
    });
}

function findCachedChromiumInDir(baseDir) {
    if (!baseDir || !fs.existsSync(baseDir)) return null;
    let entries;
    try {
        entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch {
        return null;
    }

    const candidates = entries
        .filter((e) => e.isDirectory() && /^(chromium_headless_shell|chromium)-\d+/.test(e.name))
        .sort((a, b) => {
            const aShell = a.name.startsWith('chromium_headless_shell-') ? 0 : 1;
            const bShell = b.name.startsWith('chromium_headless_shell-') ? 0 : 1;
            if (aShell !== bShell) return aShell - bShell;
            const aRev = Number(a.name.split('-').pop()) || 0;
            const bRev = Number(b.name.split('-').pop()) || 0;
            return bRev - aRev;
        });

    const relBins = [
        'chrome-headless-shell-mac-arm64/chrome-headless-shell',
        'chrome-headless-shell-mac-x64/chrome-headless-shell',
        'chrome-headless-shell-linux64/chrome-headless-shell',
        'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
        'chrome-linux/chrome',
        'chrome-linux64/chrome'
    ];

    for (const dir of candidates) {
        for (const rel of relBins) {
            const full = path.join(baseDir, dir.name, rel);
            if (fs.existsSync(full)) return full;
        }
    }
    return null;
}

function resolveChromiumExecutable() {
    const envPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    if (envPath && fs.existsSync(envPath)) return envPath;

    try {
        const defaultPath = chromium.executablePath();
        if (defaultPath && fs.existsSync(defaultPath)) return defaultPath;
    } catch {
        // Fallback to cached browser scan below
    }

    const searchDirs = [
        process.env.PLAYWRIGHT_BROWSERS_PATH,
        path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
        path.join(os.homedir(), '.cache', 'ms-playwright')
    ].filter(Boolean);

    for (const dir of searchDirs) {
        const found = findCachedChromiumInDir(dir);
        if (found) return found;
    }
    return undefined;
}

function makeSyntheticJwt(sub, role) {
    const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    return `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ sub, role, exp: Math.floor(Date.now() / 1000) + 3600 })}.e2e_sig_${role}`;
}

function buildFixtures() {
    const now = new Date();
    const curYear = now.getFullYear();
    const curMonth = now.getMonth() + 1;
    const daysInMonth = new Date(Date.UTC(curYear, curMonth, 0)).getUTCDate();
    const todayIso = `${curYear}-${String(curMonth).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

    const departments = [
        { id: 1, name: 'Khối Công trình', is_default: 1 },
        { id: 2, name: 'Khối Văn phòng', is_default: 0 },
        { id: 3, name: 'Bộ phận Kế toán', is_default: 0 }
    ];

    const accountantPerms = {
        attendance_view_all: true,
        attendance_edit: true,
        attendance_lock: false,
        accountant_manual_checkin: false,
        leave_view_all: true,
        leave_approve: true,
        employee_view: true,
        employee_create: false,
        employee_edit: false,
        employee_delete: false,
        employee_status_manage: false,
        shift_manage: false,
        payroll_view_all: true,
        payroll_calculate: true,
        payroll_approve: false,
        payroll_payment_status_manage: false,
        payroll_export: true
    };

    const company = {
        id: 1,
        company_name: 'CÔNG TY CỔ PHẦN SEDINCO',
        phone: '02838221100',
        address: '123 Nguyễn Huệ, Quận 1, TP. Hồ Chí Minh',
        latitude: 10.776889,
        longitude: 106.700806,
        radius_meters: 200,
        allowed_locations: JSON.stringify([
            {
                id: 'loc_main',
                name: 'Trụ sở chính Sedinco',
                latitude: 10.776889,
                longitude: 106.700806,
                radius_meters: 200
            }
        ]),
        office_ip_whitelist: '[]',
        ot_calculation_mode: 'MULTIPLIER',
        late_policy_type: 'GRACE_PERIOD',
        monthly_paid_leave_limit: 1,
        announcement_text: 'Chấm công đúng giờ trước 08:00 để đảm bảo quyền lợi chuyên cần tháng.',
        work_start: '08:00',
        lunch_start: '12:00',
        lunch_end: '13:30',
        work_end: '17:30',
        grace_period_minutes: 10,
        early_penalty_per_minute: 2000,
        negative_salary_policy: 'CAP_ZERO',
        free_late_occurrences: 2,
        free_late_exempts_halfday: 1,
        probation_allowance_full: 0,
        insurance_rate: 10.5
    };

    const users = {
        NV001: {
            ma_nv: 'NV001',
            username: null,
            login_username: 'NV001',
            ho_ten: 'Nguyễn Văn An',
            chuc_danh: 'Kỹ sư công trường',
            department: 'Khối Công trình',
            role: 'worker',
            status: 'active',
            is_locked: 0,
            phone: '0901234567',
            email: 'an.nguyen@sedinco.vn',
            luong_cb: 12000000,
            shift_type: 'FULL_DAY',
            annual_leave_quota: 12,
            attendance_enabled: true,
            must_change_password: false,
            bound_device_id: 'dev_nv001_ios',
            bound_device_name: 'iPhone 15',
            device_binding_mode: 'recording',
            bank_code: 'VCB',
            bank_name: 'Vietcombank',
            bank_account_number: '0071001234567',
            bank_account_name: 'NGUYEN VAN AN',
            token: makeSyntheticJwt('NV001', 'worker')
        },
        KT001: {
            ma_nv: 'KT001',
            username: null,
            login_username: 'KT001',
            ho_ten: 'Trần Thị Bích',
            chuc_danh: 'Kế toán trưởng',
            department: 'Bộ phận Kế toán',
            role: 'accountant',
            status: 'active',
            is_locked: 0,
            phone: '0902234567',
            email: 'bich.tran@sedinco.vn',
            luong_cb: 18000000,
            shift_type: 'FULL_DAY',
            annual_leave_quota: 12,
            attendance_enabled: false,
            dynamic_permissions: accountantPerms,
            must_change_password: false,
            token: makeSyntheticJwt('KT001', 'accountant')
        },
        admin: {
            id: 1,
            ma_nv: 'ADMIN',
            username: 'admin',
            login_username: 'admin',
            ho_ten: 'Ban Giám Đốc',
            chuc_danh: 'Tổng Giám Đốc',
            department: 'Khối Văn phòng',
            role: 'admin',
            status: 'active',
            is_locked: 0,
            phone: '0903234567',
            email: 'admin@sedinco.vn',
            attendance_enabled: false,
            must_change_password: false,
            token: makeSyntheticJwt('admin', 'admin')
        }
    };

    const employees = [
        users.NV001,
        {
            ma_nv: 'NV002',
            login_username: 'NV002',
            ho_ten: 'Lê Minh Quân',
            chuc_danh: 'Công nhân kỹ thuật',
            department: 'Khối Công trình',
            role: 'worker',
            status: 'active',
            is_locked: 0,
            phone: '0904234567',
            email: 'quan.le@sedinco.vn',
            luong_cb: 10500000,
            shift_type: 'FULL_DAY',
            annual_leave_quota: 12
        },
        {
            ma_nv: 'NV003',
            login_username: 'NV003',
            ho_ten: 'Phạm Hoàng Nam',
            chuc_danh: 'Giám sát an toàn',
            department: 'Khối Văn phòng',
            role: 'worker',
            status: 'active',
            is_locked: 0,
            phone: '0905234567',
            email: 'nam.pham@sedinco.vn',
            luong_cb: 14000000,
            shift_type: 'FULL_DAY',
            annual_leave_quota: 12
        },
        users.KT001
    ];

    function makeAttendanceRow(emp, otDay) {
        const days = [];
        const dayDetails = [];
        for (let d = 1; d <= daysInMonth; d++) {
            const dow = new Date(Date.UTC(curYear, curMonth - 1, d)).getUTCDay();
            if (dow === 0) {
                days.push('CN');
                dayDetails.push({ day: d, status: 'CN', duration_status: 'SUNDAY' });
            } else if (d === otDay) {
                days.push('1/OT');
                dayDetails.push({
                    day: d,
                    status: '1/OT',
                    check_in_time: '07:55',
                    check_out_time: '19:30',
                    ot_hours: 2,
                    duration_status: 'FULL_DAY'
                });
            } else if (d <= Math.min(now.getDate(), 18)) {
                days.push('1');
                dayDetails.push({
                    day: d,
                    status: '1',
                    check_in_time: '07:58',
                    check_out_time: '17:32',
                    ot_hours: 0,
                    duration_status: 'FULL_DAY'
                });
            } else {
                days.push('');
                dayDetails.push(null);
            }
        }
        return {
            ma_nv: emp.ma_nv,
            ho_ten: emp.ho_ten,
            chuc_danh: emp.chuc_danh,
            department: emp.department,
            avatar_url: null,
            days,
            dayDetails
        };
    }

    const attendanceMatrix = [
        makeAttendanceRow(users.NV001, 5),
        makeAttendanceRow(employees[1], 8),
        makeAttendanceRow(employees[2], 10)
    ];

    const payrollRows = [
        {
            ma_nv: 'NV001',
            id_nhan_vien: 'NV001',
            ho_ten: 'Nguyễn Văn An',
            chuc_danh: 'Kỹ sư công trường',
            department: 'Khối Công trình',
            thang: curMonth,
            nam: curYear,
            luong_cb: 12000000,
            stdWorkdays: 26,
            actualWorkDays: 22,
            paidLeaveDays: 1,
            holidayDays: 0,
            otHours: 4,
            otAmount: 346000,
            allowanceTotal: 1500000,
            bonusAmount: 500000,
            penaltyAmount: 0,
            advanceDeduction: 0,
            insuranceAmount: 1260000,
            netSalary: 11701385,
            payout_status: 'CONFIRMED',
            bank_code: 'VCB',
            bank_account_number: '0071001234567',
            bank_account_name: 'NGUYEN VAN AN'
        },
        {
            ma_nv: 'NV002',
            id_nhan_vien: 'NV002',
            ho_ten: 'Lê Minh Quân',
            chuc_danh: 'Công nhân kỹ thuật',
            department: 'Khối Công trình',
            thang: curMonth,
            nam: curYear,
            luong_cb: 10500000,
            stdWorkdays: 26,
            actualWorkDays: 20,
            paidLeaveDays: 0,
            holidayDays: 0,
            otHours: 2,
            otAmount: 151000,
            allowanceTotal: 1000000,
            bonusAmount: 0,
            penaltyAmount: 50000,
            advanceDeduction: 1000000,
            insuranceAmount: 1102500,
            netSalary: 7075423,
            payout_status: 'PENDING_CONFIRM',
            bank_code: 'BIDV',
            bank_account_number: '3141000123456',
            bank_account_name: 'LE MINH QUAN'
        },
        {
            ma_nv: 'NV003',
            id_nhan_vien: 'NV003',
            ho_ten: 'Phạm Hoàng Nam',
            chuc_danh: 'Giám sát an toàn',
            department: 'Khối Văn phòng',
            thang: curMonth,
            nam: curYear,
            luong_cb: 14000000,
            stdWorkdays: 26,
            actualWorkDays: 24,
            paidLeaveDays: 0,
            holidayDays: 0,
            otHours: 0,
            otAmount: 0,
            allowanceTotal: 2000000,
            bonusAmount: 0,
            penaltyAmount: 0,
            advanceDeduction: 0,
            insuranceAmount: 1470000,
            netSalary: 13453077,
            payout_status: 'PAID',
            bank_code: 'TCB',
            bank_account_number: '19030001234567',
            bank_account_name: 'PHAM HOANG NAM'
        }
    ];

    const notificationsByToken = new Map();
    const baseNotifs = [
        {
            id: 101,
            title: 'Phiếu lương tháng trước đã sẵn sàng',
            message: 'Vui lòng kiểm tra và xác nhận phiếu lương kỳ gần nhất trước ngày 05.',
            category: 'salary_report',
            type: 'SALARY_REPORT',
            severity: 'info',
            is_read: 0,
            created_at: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
            ref_month: curMonth,
            ref_year: curYear
        },
        {
            id: 102,
            title: 'Đơn tăng ca đã được duyệt',
            message: 'Đơn tăng ca 2 giờ ngày làm việc gần nhất của bạn đã được chấp thuận.',
            category: 'request',
            type: 'REQUEST_APPROVED',
            target_tab: 'requests',
            severity: 'info',
            is_read: 0,
            created_at: new Date(Date.now() - 2 * 3600 * 1000).toISOString()
        },
        {
            id: 103,
            title: 'Nhắc nhở bảo mật định kỳ',
            message: 'Định kỳ đổi mật khẩu để bảo vệ tài khoản nhân sự Sedinco HR.',
            category: 'security',
            type: 'PASSWORD_CHANGE_REMINDER',
            target_tab: 'change_password',
            severity: 'medium',
            is_read: 1,
            created_at: new Date(Date.now() - 2 * 86400 * 1000).toISOString()
        },
        {
            id: 104,
            title: 'Lịch nghỉ lễ công ty đã cập nhật',
            message: 'Bộ phận Nhân sự đã cập nhật lịch nghỉ lễ năm hiện hành.',
            category: 'general',
            type: 'SYSTEM_ANNOUNCEMENT',
            severity: 'info',
            is_read: 1,
            created_at: new Date(Date.now() - 5 * 86400 * 1000).toISOString()
        },
        {
            id: 105,
            title: 'Xác nhận chấm công ca sáng hoàn tất',
            message: 'Hệ thống đã ghi nhận công ca sáng hợp lệ tại Trụ sở chính Sedinco.',
            category: 'general',
            type: 'ATTENDANCE_INFO',
            severity: 'info',
            is_read: 1,
            created_at: new Date(Date.now() - 7 * 86400 * 1000).toISOString()
        }
    ];
    for (const u of Object.values(users)) {
        notificationsByToken.set(u.token, baseNotifs.map((n) => ({ ...n })));
    }

    const requestsList = [
        {
            id: 201,
            employee_id: 'NV001',
            ma_nv: 'NV001',
            ho_ten: 'Nguyễn Văn An',
            department: 'Khối Công trình',
            request_type: 'ANNUAL_LEAVE',
            status: 'pending',
            request_date: todayIso,
            request_date_iso: todayIso,
            start_datetime: `${todayIso} 08:00`,
            end_datetime: `${todayIso} 17:30`,
            reason: 'Giải quyết việc gia đình',
            created_at: new Date(Date.now() - 3 * 3600 * 1000).toISOString()
        },
        {
            id: 202,
            employee_id: 'NV002',
            ma_nv: 'NV002',
            ho_ten: 'Lê Minh Quân',
            department: 'Khối Công trình',
            request_type: 'OVERTIME',
            status: 'approved',
            request_date: todayIso,
            request_date_iso: todayIso,
            start_datetime: `${todayIso} 17:30`,
            end_datetime: `${todayIso} 19:30`,
            reason: 'Hoàn thiện hạng mục điện tầng 3',
            created_at: new Date(Date.now() - 26 * 3600 * 1000).toISOString()
        }
    ];

    const holidays = [
        { id: 1, holiday_name: 'Tết Dương lịch', start_date: `${curYear}-01-01`, end_date: `${curYear}-01-01`, salary_multiplier: 3.0 },
        { id: 2, holiday_name: 'Ngày Giải phóng miền Nam', start_date: `${curYear}-04-30`, end_date: `${curYear}-04-30`, salary_multiplier: 3.0 },
        { id: 3, holiday_name: 'Quốc tế Lao động', start_date: `${curYear}-05-01`, end_date: `${curYear}-05-01`, salary_multiplier: 3.0 }
    ];

    const workerLogs = Array.from({ length: Math.min(now.getDate(), 10) }, (_, i) => {
        const d = i + 1;
        const dateStr = `${curYear}-${String(curMonth).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        return {
            id: 300 + d,
            employee_id: 'NV001',
            record_date: dateStr,
            day: d,
            status: d === 5 ? '1/OT' : '1',
            check_in_time: '07:56:00',
            check_out_time: d === 5 ? '19:30:00' : '17:32:00',
            duration_status: 'FULL_DAY',
            work_units: 1,
            ot_hours: d === 5 ? 2 : 0,
            work_location_name: 'Trụ sở chính Sedinco'
        };
    });

    return {
        curMonth,
        curYear,
        todayIso,
        departments,
        accountantPerms,
        company,
        users,
        employees,
        attendanceMatrix,
        payrollRows,
        notificationsByToken,
        requestsList,
        holidays,
        workerLogs
    };
}

function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store'
    });
    res.end(body);
}

function readJsonBody(req) {
    return new Promise((resolve) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            if (chunks.length === 0) return resolve({});
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
                resolve({});
            }
        });
        req.on('error', () => resolve({}));
    });
}

function assertFrontendBuilt() {
    if (!fs.existsSync(path.join(frontendDistDir, 'index.html'))) {
        throw new Error(`Missing built frontend at ${frontendDistDir}. Run frontend build first.`);
    }
}

function startMockServer() {
    assertFrontendBuilt();

    const fx = buildFixtures();
    const tokenToUser = new Map(Object.values(fx.users).map((u) => [u.token, u]));
    const unmatchedApiCalls = [];

    const server = http.createServer(async (req, res) => {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const pathname = reqUrl.pathname;
        const method = (req.method || 'GET').toUpperCase();

        if (pathname.startsWith('/api/')) {
            const authHeader = req.headers.authorization || '';
            const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
            const user = tokenToUser.get(token) || null;

            if (pathname === '/api/healthz' || pathname === '/api/health') {
                return sendJson(res, 200, { status: 'ok' });
            }

            if (pathname === '/api/login' && method === 'POST') {
                const body = await readJsonBody(req);
                const rawId = String(body.identifier || body.ma_nv || body.username || '').trim();
                const upper = rawId.toUpperCase();
                const matched = upper === 'ADMIN' ? fx.users.admin : fx.users[upper];
                if (!matched) {
                    return sendJson(res, 401, { success: false, message: 'Tài khoản hoặc mật khẩu không chính xác!' });
                }
                return sendJson(res, 200, { success: true, data: matched });
            }

            if (pathname === '/api/admin/login' && method === 'POST') {
                return sendJson(res, 200, { success: true, data: fx.users.admin });
            }

            if (pathname === '/api/auth/logout' && method === 'POST') {
                return sendJson(res, 200, { success: true });
            }

            if ((pathname === '/api/me' || pathname === '/api/auth/me') && method === 'GET') {
                if (!user) return sendJson(res, 401, { success: false, message: 'Unauthorized' });
                return sendJson(res, 200, { success: true, data: user });
            }

            if (pathname === '/api/company' && method === 'GET') {
                return sendJson(res, 200, { success: true, data: fx.company });
            }

            if (pathname === '/api/departments' && method === 'GET') {
                return sendJson(res, 200, { success: true, data: fx.departments });
            }

            if (pathname === '/api/holidays' && method === 'GET') {
                return sendJson(res, 200, { success: true, data: fx.holidays });
            }

            if (pathname === '/api/settings/accountant-permissions' && method === 'GET') {
                return sendJson(res, 200, { success: true, data: fx.accountantPerms });
            }

            if (pathname === '/api/settings/audit-logs' && method === 'GET') {
                return sendJson(res, 200, { success: true, data: [] });
            }

            if (pathname === '/api/notifications/summary' && method === 'GET') {
                return sendJson(res, 200, {
                    success: true,
                    data: {
                        fraud_count: 0,
                        fraud_alerts: [],
                        disputed_salary_count: 0,
                        salary_disputes: [],
                        pending_device_count: 0,
                        pending_device_alerts: [],
                        pending_requests_count: 1,
                        pending_requests: [fx.requestsList[0]],
                        total_red_alerts: 0,
                        total_actionable_count: 1,
                        actionable_alerts: []
                    }
                });
            }

            if (pathname === '/api/notifications/my' && method === 'GET') {
                const list = fx.notificationsByToken.get(token) || [];
                const filter = reqUrl.searchParams.get('filter') || 'all';
                const unreadCount = list.filter((n) => Number(n.is_read) === 0).length;
                const readCount = list.length - unreadCount;
                const filtered = filter === 'unread' ? list.filter((n) => Number(n.is_read) === 0) : list;
                return sendJson(res, 200, {
                    success: true,
                    data: {
                        notifications: filtered,
                        unread_count: unreadCount,
                        read_count: readCount,
                        total_count: list.length,
                        has_more: false
                    }
                });
            }

            const readMatch = pathname.match(/^\/api\/notifications\/(\d+)\/read$/);
            if (readMatch && method === 'PUT') {
                const list = fx.notificationsByToken.get(token) || [];
                const id = Number(readMatch[1]);
                const target = list.find((n) => n.id === id);
                if (target) {
                    target.is_read = 1;
                    target.read_at = new Date().toISOString();
                }
                return sendJson(res, 200, {
                    success: true,
                    data: {
                        unread_count: list.filter((n) => Number(n.is_read) === 0).length,
                        read_at: target?.read_at || new Date().toISOString()
                    }
                });
            }

            if (pathname === '/api/notifications/read-all' && method === 'PUT') {
                const list = fx.notificationsByToken.get(token) || [];
                for (const n of list) {
                    n.is_read = 1;
                    n.read_at = new Date().toISOString();
                }
                return sendJson(res, 200, { success: true, data: { unread_count: 0 } });
            }

            if (pathname === '/api/attendance/today' && method === 'GET') {
                return sendJson(res, 200, {
                    success: true,
                    data: {
                        shift_info: { shift_type: 'FULL_DAY', label: 'Ca hành chính', start: '08:00', end: '17:30' },
                        effective_shift_start: '08:00',
                        effective_shift_end: '17:30',
                        today_effective_status: 'NOT_CHECKED_IN',
                        today_record: null
                    }
                });
            }

            if (pathname === '/api/attendance/period-status' && method === 'GET') {
                return sendJson(res, 200, { success: true, data: { is_locked: false, month: fx.curMonth, year: fx.curYear } });
            }

            if (pathname === '/api/attendance/me' && method === 'GET') {
                return sendJson(res, 200, {
                    success: true,
                    data: {
                        logs: fx.workerLogs,
                        summary: { total_work_days: fx.workerLogs.length, total_ot_hours: 2, late_count: 0, absent_count: 0 },
                        unclosed_records: []
                    }
                });
            }

            if (pathname === '/api/attendance' && method === 'GET') {
                return sendJson(res, 200, { success: true, isLocked: false, data: fx.attendanceMatrix });
            }

            if (pathname === '/api/payroll/me' && method === 'GET') {
                return sendJson(res, 200, { success: true, data: fx.payrollRows[0] });
            }

            if (pathname === '/api/payroll' && method === 'GET') {
                return sendJson(res, 200, { success: true, data: fx.payrollRows });
            }

            if (pathname === '/api/requests/leave-balance' && method === 'GET') {
                return sendJson(res, 200, {
                    success: true,
                    data: { monthly_limit: 1, used_this_month: 0, remaining_this_month: 1, annual_quota: 12, annual_used: 2 }
                });
            }

            if (pathname === '/api/requests/me' && method === 'GET') {
                return sendJson(res, 200, {
                    success: true,
                    data: fx.requestsList.filter((r) => r.employee_id === 'NV001')
                });
            }

            if (pathname === '/api/requests/by-employees' && method === 'GET') {
                const grouped = [
                    {
                        ma_nv: 'NV001',
                        employee_id: 'NV001',
                        ho_ten: 'Nguyễn Văn An',
                        department: 'Khối Công trình',
                        pending_count: 1,
                        requests: [fx.requestsList[0]]
                    },
                    {
                        ma_nv: 'NV002',
                        employee_id: 'NV002',
                        ho_ten: 'Lê Minh Quân',
                        department: 'Khối Công trình',
                        pending_count: 0,
                        requests: [fx.requestsList[1]]
                    }
                ];
                return sendJson(res, 200, { success: true, data: grouped });
            }

            if (pathname === '/api/employees' && method === 'GET') {
                return sendJson(res, 200, { success: true, data: fx.employees });
            }

            if (pathname === '/api/media/config' && method === 'GET') {
                return sendJson(res, 200, { success: true, data: { enabled: false, max_size_bytes: 5242880 } });
            }

            if (pathname === '/api/account/theme' && method === 'PUT') {
                return sendJson(res, 200, { success: true });
            }

            unmatchedApiCalls.push(`${method} ${pathname}`);
            return sendJson(res, 404, { success: false, message: `No mock fixture for ${method} ${pathname}` });
        }

        // Serve static frontend build with SPA fallback
        let decodedPath;
        try {
            decodedPath = decodeURIComponent(pathname);
        } catch {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Bad Request');
            return;
        }
        const safeRel = path.normalize(decodedPath).replace(/^(\.\.(\/|\\|$))+/, '');
        let filePath = path.join(frontendDistDir, safeRel === '/' ? 'index.html' : safeRel);
        if (!filePath.startsWith(frontendDistDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
            filePath = path.join(frontendDistDir, 'index.html');
        }
        const ext = path.extname(filePath).toLowerCase();
        const data = fs.readFileSync(filePath);
        res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Content-Length': data.length,
            'Cache-Control': 'no-store'
        });
        res.end(data);
    });

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({
                mode: 'mock',
                baseUrl: `http://127.0.0.1:${addr.port}`,
                fixtures: fx,
                unmatchedApiCalls,
                async teardown() {
                    await new Promise((r) => server.close(() => r()));
                }
            });
        });
    });
}

async function startLiveServer() {
    assertFrontendBuilt();
    const { TestHarness, query } = require(path.join(repoRoot, 'tests/fixtures/testHarness.js'));
    const harness = new TestHarness();
    await harness.setup({ withMockCloudinary: true });
    const baseUrl = harness.baseUrl.replace(/\/api$/, '');

    const workers = await query("SELECT ma_nv, ho_ten FROM employees WHERE role = 'worker' AND status = 'active' AND is_locked = 0 LIMIT 1");
    const accountants = await query("SELECT ma_nv, ho_ten FROM employees WHERE role = 'accountant' AND status = 'active' AND is_locked = 0 LIMIT 1");
    const workerId = workers[0]?.ma_nv;
    const accountantId = accountants[0]?.ma_nv;

    const tokens = {
        worker: workerId ? await harness.tokenFor(workerId) : null,
        accountant: accountantId ? await harness.tokenFor(accountantId) : null,
        admin: await harness.tokenFor('admin')
    };

    return {
        mode: 'live',
        baseUrl,
        tokens,
        ids: { workerId, accountantId },
        unmatchedApiCalls: [],
        async teardown() {
            await harness.teardown({ closePool: true });
        }
    };
}

async function attachGuards(page) {
    const state = {
        consoleErrors: [],
        pageErrors: [],
        serverErrors: [],
        apiNotFound: []
    };

    await page.route('**/*', (route) => {
        const url = route.request().url();
        if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost') || url.startsWith('data:') || url.startsWith('blob:')) {
            return route.continue();
        }
        // Fulfill external font requests cleanly so offline/CI headless runs stay fast with 0 console noise
        if (url.includes('fonts.googleapis.com') || url.includes('fonts.gstatic.com')) {
            return route.fulfill({ status: 200, contentType: 'text/css; charset=utf-8', body: '' });
        }
        return route.fulfill({ status: 204, body: '' });
    });

    page.on('console', (msg) => {
        if (msg.type() === 'error') {
            state.consoleErrors.push(msg.text());
        }
    });
    page.on('pageerror', (err) => {
        state.pageErrors.push(err?.message || String(err));
    });
    page.on('response', (res) => {
        const status = res.status();
        const url = res.url();
        if (status >= 500) {
            state.serverErrors.push(`${status} ${url}`);
        } else if (status === 404 && url.includes('/api/')) {
            state.apiNotFound.push(`${status} ${url}`);
        }
    });

    return state;
}

async function waitForSettled(page) {
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    );
}

async function checkLayoutAndTypography(page, label, typographyReport) {
    await waitForSettled(page);
    const metrics = await page.evaluate(() => {
        const overflowX = document.documentElement.scrollWidth - window.innerWidth;
        const textSizes = [];
        const sub12 = [];
        let svgTextSkipped = 0;
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
            const text = (node.nodeValue || '').trim();
            if (!text) continue;
            const el = node.parentElement;
            if (!el) continue;
            const tag = el.tagName;
            if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'OPTION') continue;
            // Skip inline SVG artwork labels (e.g. SedincoMascot hard-hat wordmark in SVG viewBox coords)
            if (el.closest('svg')) {
                svgTextSkipped++;
                continue;
            }
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            const px = parseFloat(style.fontSize);
            if (!Number.isFinite(px) || px <= 0) continue;
            textSizes.push(px);
            if (px < 11.9 && sub12.length < 5) {
                sub12.push({ px: Number(px.toFixed(2)), text: text.slice(0, 40), tag });
            }
        }
        const minPx = textSizes.length ? Math.min(...textSizes) : 0;
        const maxPx = textSizes.length ? Math.max(...textSizes) : 0;
        return {
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            overflowX,
            textNodes: textSizes.length,
            svgTextSkipped,
            minPx: Number(minPx.toFixed(2)),
            maxPx: Number(maxPx.toFixed(2)),
            sub12Count: textSizes.filter((n) => n < 11.9).length,
            sub12Samples: sub12,
            hasBodyText: (document.body.innerText || '').trim().length > 0
        };
    });

    assert.equal(metrics.hasBodyText, true, `[${label}] Page body rendered empty`);
    assert.ok(
        metrics.scrollWidth <= metrics.innerWidth + 1,
        `[${label}] Horizontal overflow detected: scrollWidth=${metrics.scrollWidth}, innerWidth=${metrics.innerWidth}`
    );

    typographyReport.push({ label, ...metrics });
    return metrics;
}

function assertCleanGuards(guards, label) {
    assert.equal(
        guards.consoleErrors.length,
        0,
        `[${label}] console.error(s): ${guards.consoleErrors.join(' | ')}`
    );
    assert.equal(
        guards.pageErrors.length,
        0,
        `[${label}] pageerror(s): ${guards.pageErrors.join(' | ')}`
    );
    assert.equal(
        guards.serverErrors.length,
        0,
        `[${label}] HTTP 5xx response(s): ${guards.serverErrors.join(' | ')}`
    );
    assert.equal(
        guards.apiNotFound.length,
        0,
        `[${label}] API 404 response(s): ${guards.apiNotFound.join(' | ')}`
    );
}

async function seedSession(context, token) {
    await context.addInitScript((tok) => {
        try {
            window.localStorage.setItem('sedinco_auth_token', tok);
        } catch {
            // ignore storage errors
        }
    }, token);
}

async function clickByExactText(page, scopeSelector, label) {
    const target = page.locator(`${scopeSelector} button`).filter({ hasText: label }).first();
    await target.waitFor({ state: 'visible', timeout: 5000 });
    await target.click();
}

async function runSuite() {
    const startedAt = Date.now();
    const requestedMode = String(process.env.E2E_MODE || '').trim().toLowerCase();
    const dbPort = Number(process.env.DB_PORT || 3306);

    let useLive = false;
    if (requestedMode === 'live') {
        useLive = true;
    } else if (requestedMode === 'mock') {
        useLive = false;
    } else {
        useLive = await probeTcp('127.0.0.1', dbPort, 400);
    }

    const typographyReport = [];
    const results = [];

    const serverEnv = useLive ? await startLiveServer() : await startMockServer();
    activeServerEnv = serverEnv;
    if (serverEnv.mode === 'mock') {
        console.log('[E2E] Mode: built-frontend + deterministic API harness');
    } else {
        console.log('[E2E] Mode: live Express + sedinco_hr_test');
    }

    const executablePath = resolveChromiumExecutable();
    const browser = await chromium.launch({
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
        timeout: 12000
    });
    activeBrowser = browser;
    console.log(`[E2E] Chromium: ${executablePath || 'playwright-default'} (v${browser.version()})`);

    try {

        // 1. Auth / Login View (375x812)
        {
            const ctx = await browser.newContext({ viewport: { width: 375, height: 812 } });
            const page = await ctx.newPage();
            const guards = await attachGuards(page);
            try {
                await page.goto(serverEnv.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
                await page.getByTestId('auth-login-card').waitFor({ state: 'visible', timeout: 8000 });
                const m = await checkLayoutAndTypography(page, 'Auth/Login@375x812', typographyReport);
                assertCleanGuards(guards, 'Auth/Login');
                results.push(`PASS Auth/Login (375x812) minFont=${m.minPx}px overflow=${m.overflowX}px`);

                // Verify real form login path in mock mode before worker journey
                if (serverEnv.mode === 'mock') {
                    await page.getByTestId('auth-username-input').fill('NV001');
                    await page.getByTestId('auth-password-input').fill('demo-pass');
                    await page.locator('button[type="submit"]').click();
                    await page.getByTestId('worker-bell-btn').waitFor({ state: 'visible', timeout: 8000 });
                }
            } finally {
                await ctx.close();
            }
        }

        // 2. Worker Mobile Journey (375x812)
        {
            const workerToken = serverEnv.mode === 'mock'
                ? serverEnv.fixtures.users.NV001.token
                : serverEnv.tokens.worker;

            if (workerToken) {
                const ctx = await browser.newContext({ viewport: { width: 375, height: 812 } });
                await seedSession(ctx, workerToken);
                const page = await ctx.newPage();
                const guards = await attachGuards(page);
                try {
                    await page.goto(serverEnv.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
                    await page.getByTestId('worker-bell-btn').waitFor({ state: 'visible', timeout: 8000 });

                    // Attendance (default tab)
                    const mAtt = await checkLayoutAndTypography(page, 'Worker/Attendance@375x812', typographyReport);

                    // History ("Lịch công")
                    await clickByExactText(page, 'nav[aria-label="Điều hướng chính nhân viên"]', 'Lịch công');
                    await checkLayoutAndTypography(page, 'Worker/History@375x812', typographyReport);

                    // Requests ("Đơn từ")
                    await clickByExactText(page, 'nav[aria-label="Điều hướng chính nhân viên"]', 'Đơn từ');
                    await checkLayoutAndTypography(page, 'Worker/Requests@375x812', typographyReport);
                    if (serverEnv.mode === 'mock') {
                        await page.getByText('Giải quyết việc gia đình').first().waitFor({ state: 'visible', timeout: 4000 });
                    }

                    // Profile ("Tài khoản")
                    await clickByExactText(page, 'nav[aria-label="Điều hướng chính nhân viên"]', 'Tài khoản');
                    await checkLayoutAndTypography(page, 'Worker/Profile@375x812', typographyReport);
                    if (serverEnv.mode === 'mock') {
                        await page.getByText('Nguyễn Văn An').first().waitFor({ state: 'visible', timeout: 4000 });
                    }

                    // Notification Bell + Tab Switch Top-Coordinate Stability
                    await page.getByTestId('worker-bell-btn').click();
                    const panel = page.getByTestId('notification-popover');
                    await panel.waitFor({ state: 'visible', timeout: 5000 });
                    await panel.evaluate(async (el) => {
                        const anims = typeof el.getAnimations === 'function' ? el.getAnimations() : [];
                        await Promise.allSettled(anims.map((a) => a.finished));
                    });
                    await waitForSettled(page);

                    const topAll = await panel.evaluate((el) => el.getBoundingClientRect().top);
                    await page.getByTestId('notif-tab-unread').click();
                    await waitForSettled(page);
                    const topUnread = await panel.evaluate((el) => el.getBoundingClientRect().top);
                    await page.getByTestId('notif-tab-all').click();
                    await waitForSettled(page);
                    const topAllBack = await panel.evaluate((el) => el.getBoundingClientRect().top);

                    const drift1 = Math.abs(topUnread - topAll);
                    const drift2 = Math.abs(topAllBack - topAll);
                    assert.ok(
                        drift1 <= NOTIF_TOP_DRIFT_MAX_PX && drift2 <= NOTIF_TOP_DRIFT_MAX_PX,
                        `[Worker/Notifications] Panel top jumped: all=${topAll}px, unread=${topUnread}px, allBack=${topAllBack}px (max drift ${NOTIF_TOP_DRIFT_MAX_PX}px)`
                    );
                    await page.getByLabel('Đóng thông báo').click();
                    await panel.waitFor({ state: 'hidden', timeout: 5000 });

                    assertCleanGuards(guards, 'Worker@375x812');
                    results.push(
                        `PASS Worker (375x812) 4 tabs + Notifications topDrift=${Math.max(drift1, drift2).toFixed(2)}px minFont=${mAtt.minPx}px`
                    );
                } finally {
                    await ctx.close();
                }
            } else {
                results.push('SKIP Worker (no active worker seed user in live DB)');
            }
        }

        // 3. Accountant Desktop Journey (1280x800)
        {
            const accToken = serverEnv.mode === 'mock'
                ? serverEnv.fixtures.users.KT001.token
                : serverEnv.tokens.accountant;

            if (accToken) {
                const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
                await seedSession(ctx, accToken);
                const page = await ctx.newPage();
                const guards = await attachGuards(page);
                try {
                    await page.goto(serverEnv.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
                    await page.getByTestId('desktop-bell-btn').waitFor({ state: 'visible', timeout: 8000 });

                    // Default tab: Attendance Matrix ("matrix")
                    const mMatrix = await checkLayoutAndTypography(page, 'Accountant/Matrix@1280x800', typographyReport);
                    if (serverEnv.mode === 'mock') {
                        await page.getByText('Nguyễn Văn An').first().waitFor({ state: 'visible', timeout: 4000 });
                        await page.getByText('Lê Minh Quân').first().waitFor({ state: 'visible', timeout: 4000 });
                    }

                    // Payroll (if enabled)
                    const payrollBtn = page.locator('aside button[data-tab="payroll"]');
                    if (await payrollBtn.count()) {
                        await payrollBtn.click();
                        await page.getByTestId('payroll-search-input').waitFor({ state: 'visible', timeout: 5000 });
                        await checkLayoutAndTypography(page, 'Accountant/Payroll@1280x800', typographyReport);
                        if (serverEnv.mode === 'mock') {
                            await page.getByText('Nguyễn Văn An').first().waitFor({ state: 'visible', timeout: 4000 });
                        }
                    }

                    // Employees (if enabled)
                    const empBtn = page.locator('aside button[data-tab="employees"]');
                    if (await empBtn.count()) {
                        await empBtn.click();
                        await checkLayoutAndTypography(page, 'Accountant/Employees@1280x800', typographyReport);
                        if (serverEnv.mode === 'mock') {
                            await page.getByText('Nguyễn Văn An').first().waitFor({ state: 'visible', timeout: 4000 });
                        }
                    }

                    // Requests (if enabled)
                    const reqBtn = page.locator('aside button[data-tab="requests"]');
                    if (await reqBtn.count()) {
                        await reqBtn.click();
                        await checkLayoutAndTypography(page, 'Accountant/Requests@1280x800', typographyReport);
                        if (serverEnv.mode === 'mock') {
                            await page.getByText('Nguyễn Văn An').first().waitFor({ state: 'visible', timeout: 4000 });
                        }
                    }

                    assertCleanGuards(guards, 'Accountant@1280x800');
                    results.push(`PASS Accountant (1280x800) Matrix/Payroll/Employees/Requests minFont=${mMatrix.minPx}px`);
                } finally {
                    await ctx.close();
                }
            } else {
                results.push('SKIP Accountant (no active accountant seed user in live DB)');
            }
        }

        // 4. Admin Desktop Journey (1280x800)
        {
            const adminToken = serverEnv.mode === 'mock'
                ? serverEnv.fixtures.users.admin.token
                : serverEnv.tokens.admin;

            const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            await seedSession(ctx, adminToken);
            const page = await ctx.newPage();
            const guards = await attachGuards(page);
            try {
                await page.goto(serverEnv.baseUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
                await page.getByTestId('desktop-bell-btn').waitFor({ state: 'visible', timeout: 8000 });

                // Default tab: Employees ("employees")
                await checkLayoutAndTypography(page, 'Admin/Employees@1280x800', typographyReport);

                // Attendance Matrix
                await page.locator('aside button[data-tab="matrix"]').click();
                const mMatrix = await checkLayoutAndTypography(page, 'Admin/Matrix@1280x800', typographyReport);
                if (serverEnv.mode === 'mock') {
                    await page.getByText('Nguyễn Văn An').first().waitFor({ state: 'visible', timeout: 4000 });
                }

                // Payroll
                await page.locator('aside button[data-tab="payroll"]').click();
                await page.getByTestId('payroll-search-input').waitFor({ state: 'visible', timeout: 5000 });
                await checkLayoutAndTypography(page, 'Admin/Payroll@1280x800', typographyReport);

                // Requests
                await page.locator('aside button[data-tab="requests"]').click();
                await checkLayoutAndTypography(page, 'Admin/Requests@1280x800', typographyReport);

                // Company Settings
                await page.locator('aside button[data-tab="settings"]').click();
                await page.getByTestId('settings-option-selector-trigger').waitFor({ state: 'visible', timeout: 5000 });
                await checkLayoutAndTypography(page, 'Admin/Settings@1280x800', typographyReport);
                if (serverEnv.mode === 'mock') {
                    await page.getByText('CÔNG TY CỔ PHẦN SEDINCO').first().waitFor({ state: 'visible', timeout: 4000 });
                }

                assertCleanGuards(guards, 'Admin@1280x800');
                results.push(`PASS Admin (1280x800) Employees/Matrix/Payroll/Requests/Settings minFont=${mMatrix.minPx}px`);
            } finally {
                await ctx.close();
            }
        }

        // Ensure zero unmatched API routes in deterministic mock mode
        assert.equal(
            serverEnv.unmatchedApiCalls.length,
            0,
            `Unmatched mock API calls: ${serverEnv.unmatchedApiCalls.join(', ')}`
        );

        // Report real DOM typography measurements across all views
        const sub12Views = typographyReport.filter((v) => v.sub12Count > 0);
        const totalSvgSkipped = typographyReport.reduce((acc, v) => acc + (v.svgTextSkipped || 0), 0);
        const globalMinPx = typographyReport.length
            ? Math.min(...typographyReport.map((v) => v.minPx))
            : 0;
        console.log(`[E2E] DOM Typography Summary: ${typographyReport.length} views inspected, globalMinFont=${globalMinPx}px, viewsWithSub12=${sub12Views.length}, svgArtworkTextSkipped=${totalSvgSkipped}`);
        for (const v of sub12Views) {
            console.log(`[E2E]   Sub-12px in ${v.label}: count=${v.sub12Count} samples=${JSON.stringify(v.sub12Samples)}`);
        }
        assert.equal(
            sub12Views.length,
            0,
            `Detected visible text below 12px in rendered DOM: ${sub12Views.map((v) => `${v.label}(${v.sub12Count}:${v.minPx}px)`).join(', ')}`
        );

        for (const line of results) console.log(`[E2E] ${line}`);
        console.log(`[E2E] ALL BROWSER FLOWS PASSED in ${((Date.now() - startedAt) / 1000).toFixed(2)}s`);
        return 0;
    } finally {
        await cleanupAll();
    }
}

let activeBrowser = null;
let activeServerEnv = null;
let cleanupPromise = null;
let watchdog = null;
let exitCode = 1;

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanupAll() {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
        const browserToClose = activeBrowser;
        const serverToClose = activeServerEnv;
        activeBrowser = null;
        activeServerEnv = null;
        if (browserToClose) {
            await browserToClose.close().catch(() => {});
        }
        if (serverToClose) {
            await serverToClose.teardown().catch(() => {});
        }
    })();
    return cleanupPromise;
}

(async () => {
    watchdog = setTimeout(async () => {
        console.error(`[E2E] FATAL: Browser suite exceeded hard timeout (${HARD_TIMEOUT_MS}ms).`);
        await Promise.race([cleanupAll(), delay(1500)]);
        process.exit(1);
    }, HARD_TIMEOUT_MS);
    if (typeof watchdog.unref === 'function') watchdog.unref();

    try {
        exitCode = await runSuite();
    } catch (err) {
        console.error('[E2E] FAILED:', err?.stack || err?.message || err);
        exitCode = 1;
    } finally {
        if (watchdog) clearTimeout(watchdog);
        await cleanupAll();
        process.exit(exitCode);
    }
})();
