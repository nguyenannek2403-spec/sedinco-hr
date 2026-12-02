const { query } = require('../config/db');
const { getAccountantPermissions } = require('../middlewares/authMiddleware');
const { getVietnamDateParts } = require('../utils/timeHelper');

const REQUEST_TYPE_LABELS = {
    leave: 'Xin nghỉ phép',
    p: 'Xin nghỉ phép',
    paid_leave: 'Xin nghỉ phép có lương',
    nghi_phep: 'Xin nghỉ phép có lương',
    leave_annual: 'Xin nghỉ phép năm',
    kp: 'Xin nghỉ không lương',
    kl: 'Xin nghỉ không lương',
    unpaid: 'Xin nghỉ không lương',
    om: 'Xin nghỉ ốm',
    sick: 'Xin nghỉ ốm',
    sick_leave: 'Xin nghỉ ốm',
    late_early: 'Đi muộn / Về sớm',
    xin_di_muon: 'Xin đi muộn',
    ve_som: 'Xin về sớm',
    attendance_compensation: 'Bổ sung công',
    attendance_supplement: 'Bổ sung công',
    supplement: 'Bổ sung công',
    bs: 'Bổ sung công',
    ct: 'Bổ sung công',
    cong_tac: 'Đi công tác',
    business_trip: 'Đi công tác',
    ot: 'Đăng ký tăng ca',
    salary_advance: 'Đề nghị tạm ứng',
    advance: 'Đề nghị tạm ứng',
    tam_ung: 'Đề nghị tạm ứng'
};

function resolveRequestTypeLabel(requestType) {
    const raw = String(requestType || '').trim();
    if (!raw) return 'Đơn từ nhân sự';
    const lower = raw.toLowerCase();
    if (REQUEST_TYPE_LABELS[lower]) return REQUEST_TYPE_LABELS[lower];
    if (lower.includes('đi muộn') || lower.includes('về sớm') || lower.includes('late_early') || lower.includes('di_muon') || lower.includes('ve_som')) {
        return 'Đi muộn / Về sớm';
    }
    if (lower.includes('bổ sung') || lower.includes('quên chấm') || lower.includes('compensation') || lower.includes('supplement') || lower.includes('cập nhật công')) {
        return 'Bổ sung công';
    }
    if (lower.includes('công tác') || lower.includes('business_trip')) return 'Đi công tác';
    if (lower.includes('tăng ca') || lower.includes('làm thêm') || lower.includes('overtime')) return 'Đăng ký tăng ca';
    if (lower.includes('ứng lương') || lower.includes('tạm ứng') || lower.includes('advance')) return 'Đề nghị tạm ứng';
    if (lower.includes('không lương') || lower.includes('unpaid')) return 'Xin nghỉ không lương';
    if (lower.includes('ốm') || lower.includes('sick')) return 'Xin nghỉ ốm';
    if (lower.includes('phép') || lower.includes('nghỉ') || lower.includes('leave')) return 'Xin nghỉ phép';
    return raw;
}

function parseVnDatetimeParts(val) {
    if (!val) return null;
    if (val instanceof Date) {
        if (Number.isNaN(val.getTime())) return null;
        const p = getVietnamDateParts(val);
        return {
            dateStr: p.dateStr,
            dmy: `${String(p.day).padStart(2, '0')}/${String(p.month).padStart(2, '0')}/${p.year}`,
            hhmm: `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`,
            month: p.month,
            year: p.year
        };
    }
    const str = String(val).trim();
    if (!str) return null;
    const m = str.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/);
    if (m) {
        const year = Number(m[1]);
        const month = Number(m[2]);
        const day = Number(m[3]);
        const hh = m[4] !== undefined ? String(Number(m[4])).padStart(2, '0') : null;
        const mm = m[5] !== undefined ? String(Number(m[5])).padStart(2, '0') : null;
        return {
            dateStr: `${m[1]}-${m[2]}-${m[3]}`,
            dmy: `${m[3]}/${m[2]}/${m[1]}`,
            hhmm: hh !== null && mm !== null ? `${hh}:${mm}` : null,
            month,
            year
        };
    }
    const d = new Date(str);
    if (!Number.isNaN(d.getTime())) {
        return parseVnDatetimeParts(d);
    }
    return null;
}

function formatRequestWindowVi(startDatetime, endDatetime) {
    const s = parseVnDatetimeParts(startDatetime);
    const e = parseVnDatetimeParts(endDatetime);
    if (!s && !e) return '';
    if (s && !e) return s.hhmm ? `${s.dmy} ${s.hhmm}` : s.dmy;
    if (!s && e) return e.hhmm ? `${e.dmy} ${e.hhmm}` : e.dmy;
    if (s.dateStr === e.dateStr) {
        if (s.hhmm && e.hhmm) return `${s.dmy} ${s.hhmm} - ${e.hhmm}`;
        return s.dmy;
    }
    const sLabel = s.hhmm ? `${s.dmy} ${s.hhmm}` : s.dmy;
    const eLabel = e.hhmm ? `${e.dmy} ${e.hhmm}` : e.dmy;
    return `${sLabel} → ${eLabel}`;
}

function parseJsonDetails(raw) {
    if (!raw) return {};
    if (typeof raw === 'object') return raw;
    try {
        return JSON.parse(raw);
    } catch {
        return {};
    }
}

class NotificationService {
    resolveRecipientKey(user) {
        if (!user) {
            const err = new Error('Yêu cầu đăng nhập để xem thông báo!');
            err.statusCode = 401;
            throw err;
        }
        if (String(user.role || '').toLowerCase() === 'admin') {
            return 'ADMIN';
        }
        const maNv = String(user.ma_nv || '').trim();
        if (!maNv) {
            const err = new Error('Không xác định được mã nhân viên nhận thông báo!');
            err.statusCode = 401;
            throw err;
        }
        return maNv;
    }

    async broadcastPeriodLockNotifications({ month, year, lockedBy = 'admin' } = {}) {
        const m = parseInt(month, 10);
        const y = parseInt(year, 10);
        if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y) || y < 2000 || y > 2200) {
            return { notified_employees: 0, notified_admin: false };
        }

        const activeEmployees = await query(
            "SELECT ma_nv, COALESCE(role, 'worker') as role FROM employees WHERE (status IS NULL OR status != 'inactive') AND (role IS NULL OR role != 'admin') ORDER BY ma_nv ASC"
        ).catch(() => []);
        const empList = Array.isArray(activeEmployees) ? activeEmployees : [];

        const workerTitle = `📢 Đã chốt kỳ công & Bảng lương Tháng ${m}/${y}`;
        const workerMsg = `Kỳ công và phiếu lương Tháng ${m}/${y} của bạn đã được chốt minh bạch. Bấm để xem chi tiết từng ngày công và bảng lương.`;
        const adminTitle = `✅ Đã chốt kỳ công Tháng ${m}/${y}`;
        const adminMsg = `Đã khóa sổ kỳ công Tháng ${m}/${y}${lockedBy ? ` (${lockedBy})` : ''} và gửi thông báo bảng công, bảng lương tới toàn bộ ${empList.length} nhân viên.`;

        const rows = empList.map((e) => [
            e.ma_nv,
            null,
            'PERIOD_LOCKED_PAYROLL',
            'period_locked',
            'info',
            workerTitle,
            workerMsg,
            m,
            y,
            e.ma_nv,
            'payroll',
            null,
            `${m}_${y}`,
            0
        ]);
        rows.push([
            'ADMIN',
            null,
            'PERIOD_LOCKED_PAYROLL',
            'period_locked',
            'info',
            adminTitle,
            adminMsg,
            m,
            y,
            null,
            'management',
            'payroll',
            `${m}_${y}`,
            0
        ]);

        if (rows.length > 0) {
            const placeholders = rows.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
            const params = rows.flat();
            await query(
                `INSERT INTO user_notifications
                 (recipient_ma_nv, alert_key, type, category, severity, title, message, ref_month, ref_year, target_ma_nv, target_tab, target_subtab, target_id, is_read)
                 VALUES ${placeholders}`,
                params
            );
        }

        return {
            notified_employees: empList.length,
            notified_admin: true
        };
    }

    /**
     * V29: Đồng bộ cảnh báo hệ thống (Gian lận GPS, Đa thiết bị, Khiếu nại lương, Đơn chờ duyệt)
     * thành bản ghi bền vững trong user_notifications theo (recipient_ma_nv, alert_key).
     * TUYỆT ĐỐI KHÔNG ghi đè is_read / read_at khi đã tồn tại để giữ nguyên trạng thái Đã đọc.
     */
    async syncSystemAlertsForUser(user) {
        if (!user) return { synced: 0 };
        const role = String(user.role || '').toLowerCase();
        if (role !== 'admin' && role !== 'accountant') {
            return { synced: 0 };
        }
        const recipient = this.resolveRecipientKey(user);

        let perms = {};
        if (role === 'accountant') {
            perms = await getAccountantPermissions().catch(() => ({}));
        }

        const allowDispute = role === 'admin' || perms.payroll_view_all !== false;
        const allowRequest = role === 'admin' || perms.leave_view_all !== false;

        const [fraudRows, deviceRows, disputedRows, reqRows] = await Promise.all([
            role === 'admin'
                ? query(`
                    SELECT a.id, a.actor_id, e.ho_ten, a.details
                    FROM audit_logs a
                    LEFT JOIN employees e ON a.actor_id = e.ma_nv
                    WHERE (a.action = 'CRITICAL_FRAUD' OR a.resource = 'attendance_security')
                      AND a.created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
                      AND (e.role IS NULL OR e.role != 'admin')
                    ORDER BY a.created_at DESC
                    LIMIT 15
                `).catch(() => [])
                : Promise.resolve([]),
            role === 'admin'
                ? query(`
                    SELECT ma_nv, ho_ten, pending_device_id, pending_device_name, device_change_reason,
                           COALESCE(multi_device_alert, 0) as multi_device_alert
                    FROM employees
                    WHERE ((pending_device_id IS NOT NULL AND pending_device_id != '') OR COALESCE(multi_device_alert, 0) = 1)
                      AND (role IS NULL OR role != 'admin')
                    ORDER BY COALESCE(multi_device_alert, 0) DESC, ma_nv ASC
                    LIMIT 50
                `).catch(() => [])
                : Promise.resolve([]),
            allowDispute
                ? query(`
                    SELECT att.id, att.ma_nv, e.ho_ten, att.thang, att.nam, att.dispute_reason
                    FROM attendance att
                    LEFT JOIN employees e ON att.ma_nv = e.ma_nv
                    WHERE (att.dispute_status = 'OPEN' OR (att.dispute_status IS NULL AND att.salary_confirm_status = 'DISPUTED'))
                      AND (e.role IS NULL OR e.role != 'admin')
                    ORDER BY att.nam DESC, att.thang DESC
                    LIMIT 20
                `).catch(() => [])
                : Promise.resolve([]),
            allowRequest
                ? query(`
                    SELECT r.id, r.employee_id as ma_nv, e.ho_ten, r.request_type,
                           DATE_FORMAT(r.request_date, '%Y-%m-%d') as request_date,
                           DATE_FORMAT(r.start_datetime, '%Y-%m-%d %H:%i:%s') as start_datetime,
                           DATE_FORMAT(r.end_datetime, '%Y-%m-%d %H:%i:%s') as end_datetime,
                           r.reason
                    FROM requests r
                    LEFT JOIN employees e ON r.employee_id = e.ma_nv
                    WHERE r.status = 'pending' AND (e.role IS NULL OR e.role != 'admin')
                    ORDER BY r.created_at DESC
                    LIMIT 15
                `).catch(() => [])
                : Promise.resolve([])
        ]);

        const upsertRows = [];

        for (const f of fraudRows || []) {
            const parsed = parseJsonDetails(f.details);
            const reasonText = parsed.reason || parsed.fraud_reason || parsed.fraud_type || 'Cảnh báo bất thường khi chấm công';
            upsertRows.push([
                recipient,
                `fraud:${f.id}`,
                'SYSTEM_ALERT_FRAUD',
                'fraud',
                'critical',
                `Cảnh báo an ninh: ${f.ho_ten || f.actor_id} (${f.actor_id})`,
                String(reasonText).slice(0, 500),
                null,
                null,
                f.actor_id,
                'management',
                'audit_logs',
                String(f.id),
                0
            ]);
        }

        for (const d of deviceRows || []) {
            const isMulti = Number(d.multi_device_alert) === 1;
            const hasPending = Boolean(d.pending_device_id);
            const deviceDesc = isMulti && hasPending
                ? `Phát hiện đăng nhập nhiều máy & chờ duyệt đổi sang ${d.pending_device_name || 'thiết bị mới'}`
                : isMulti
                    ? 'Phát hiện đăng nhập nhiều máy khác nhau — cần khóa cố định 1 máy'
                    : `Yêu cầu đổi sang ${d.pending_device_name || 'thiết bị mới'}: ${d.device_change_reason || 'Cập nhật thiết bị'}`;
            upsertRows.push([
                recipient,
                `device:${d.ma_nv}`,
                'SYSTEM_ALERT_DEVICE',
                'device',
                'high',
                `${isMulti ? 'Cảnh báo thiết bị' : 'Duyệt đổi thiết bị'}: ${d.ho_ten || d.ma_nv} (${d.ma_nv})`,
                deviceDesc.slice(0, 500),
                null,
                null,
                d.ma_nv,
                'management',
                'employees',
                String(d.ma_nv),
                0
            ]);
        }

        for (const s of disputedRows || []) {
            upsertRows.push([
                recipient,
                `dispute:${s.id}`,
                'SYSTEM_ALERT_DISPUTE',
                'salary_dispute',
                'high',
                `Khiếu nại lương T${s.thang}/${s.nam}: ${s.ho_ten || s.ma_nv} (${s.ma_nv})`,
                String(s.dispute_reason || 'Nhân viên báo sai số liệu bảng lương').slice(0, 500),
                s.thang || null,
                s.nam || null,
                s.ma_nv,
                role === 'admin' ? 'management' : 'payroll',
                role === 'admin' ? 'payroll' : null,
                String(s.id),
                0
            ]);
        }

        for (const r of reqRows || []) {
            const typeLabel = resolveRequestTypeLabel(r.request_type);
            const winText = formatRequestWindowVi(r.start_datetime, r.end_datetime);
            const fallbackMsg = winText ? `Thời gian: ${winText}` : `Ngày đề nghị: ${r.request_date || ''}`.trim();
            upsertRows.push([
                recipient,
                `request:${r.id}`,
                'SYSTEM_ALERT_REQUEST',
                'pending_request',
                'medium',
                `${typeLabel}: ${r.ho_ten || r.ma_nv} (${r.ma_nv})`,
                r.reason ? `${String(r.reason).slice(0, 160)}${winText ? ` (${winText})` : ''}` : fallbackMsg,
                null,
                null,
                r.ma_nv,
                'requests',
                null,
                String(r.id),
                0
            ]);
        }

        if (upsertRows.length > 0) {
            const placeholders = upsertRows.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
            await query(
                `INSERT INTO user_notifications
                 (recipient_ma_nv, alert_key, type, category, severity, title, message, ref_month, ref_year, target_ma_nv, target_tab, target_subtab, target_id, is_read)
                 VALUES ${placeholders}
                 ON DUPLICATE KEY UPDATE
                    title = VALUES(title),
                    message = VALUES(message),
                    category = VALUES(category),
                    severity = VALUES(severity),
                    ref_month = VALUES(ref_month),
                    ref_year = VALUES(ref_year),
                    target_ma_nv = VALUES(target_ma_nv),
                    target_tab = VALUES(target_tab),
                    target_subtab = VALUES(target_subtab),
                    target_id = VALUES(target_id)`,
                upsertRows.flat()
            );
        }

        return { synced: upsertRows.length };
    }

    async getMyNotifications(user, { limit = 20, offset = 0, filter = 'all', sync = true } = {}) {
        const recipient = this.resolveRecipientKey(user);
        const role = String(user.role || '').toLowerCase();
        if (sync !== false && (role === 'admin' || role === 'accountant')) {
            await this.syncSystemAlertsForUser(user).catch(() => {});
        }

        const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
        const safeOffset = Math.max(0, parseInt(offset, 10) || 0);
        const rawFilter = String(filter || 'all').trim().toLowerCase();
        const normalizedFilter = rawFilter === 'unread' || rawFilter === 'read' ? rawFilter : 'all';

        const whereParts = ['recipient_ma_nv = ?'];
        const whereParams = [recipient];
        if (normalizedFilter === 'unread') {
            whereParts.push('is_read = 0');
        } else if (normalizedFilter === 'read') {
            whereParts.push('is_read = 1');
        }
        const whereSql = whereParts.join(' AND ');

        const [rows, filteredCountRows, aggRows] = await Promise.all([
            query(
                `SELECT id, recipient_ma_nv, alert_key, type, category, severity, title, message,
                        ref_month, ref_year, target_ma_nv, target_tab, target_subtab, target_id,
                        is_read, read_at, created_at
                 FROM user_notifications
                 WHERE ${whereSql}
                 ORDER BY is_read ASC, created_at DESC, id DESC
                 LIMIT ? OFFSET ?`,
                [...whereParams, safeLimit, safeOffset]
            ),
            query(`SELECT COUNT(*) as cnt FROM user_notifications WHERE ${whereSql}`, whereParams),
            query(
                `SELECT COUNT(*) as total_cnt,
                        SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) as unread_cnt,
                        SUM(CASE WHEN is_read = 1 THEN 1 ELSE 0 END) as read_cnt
                 FROM user_notifications
                 WHERE recipient_ma_nv = ?`,
                [recipient]
            )
        ]);

        const notifications = (rows || []).map((r) => ({
            ...r,
            is_read: Number(r.is_read) === 1 ? 1 : 0,
            category: r.category || (r.type === 'PERIOD_LOCKED_PAYROLL' ? 'period_locked' : 'general'),
            severity: r.severity || 'info'
        }));

        const agg = aggRows && aggRows[0] ? aggRows[0] : {};
        const total_count = Number(agg.total_cnt) || 0;
        const unread_count = Number(agg.unread_cnt) || 0;
        const read_count = Number(agg.read_cnt) || 0;
        const filtered_total = filteredCountRows && filteredCountRows[0] ? Number(filteredCountRows[0].cnt) || 0 : 0;
        const has_more = safeOffset + notifications.length < filtered_total;

        return {
            notifications,
            unread_count,
            read_count,
            total_count,
            filtered_total,
            has_more,
            limit: safeLimit,
            offset: safeOffset,
            filter: normalizedFilter
        };
    }

    async markAsRead(notificationId, user) {
        const recipient = this.resolveRecipientKey(user);
        const idNum = parseInt(notificationId, 10);
        if (!Number.isInteger(idNum) || idNum <= 0) {
            const err = new Error('Mã thông báo không hợp lệ!');
            err.statusCode = 400;
            throw err;
        }

        const existing = await query(
            'SELECT id, recipient_ma_nv FROM user_notifications WHERE id = ? AND recipient_ma_nv = ? LIMIT 1',
            [idNum, recipient]
        );
        if (!existing || existing.length === 0) {
            const err = new Error('Không tìm thấy thông báo hoặc bạn không có quyền truy cập!');
            err.statusCode = 404;
            throw err;
        }

        await query(
            'UPDATE user_notifications SET is_read = 1, read_at = COALESCE(read_at, NOW()) WHERE id = ? AND recipient_ma_nv = ?',
            [idNum, recipient]
        );

        const [updatedRows, countRows] = await Promise.all([
            query('SELECT id, is_read, read_at FROM user_notifications WHERE id = ? LIMIT 1', [idNum]),
            query('SELECT COUNT(*) as cnt FROM user_notifications WHERE recipient_ma_nv = ? AND is_read = 0', [recipient])
        ]);

        const unread_count = countRows && countRows[0] ? Number(countRows[0].cnt) || 0 : 0;
        const updated = updatedRows && updatedRows[0] ? updatedRows[0] : {};

        return {
            id: idNum,
            is_read: 1,
            read_at: updated.read_at || new Date().toISOString(),
            unread_count
        };
    }

    async notifyRequestCreated({ requestIds, employeeId, employeeName, requestType, startDatetime, endDatetime } = {}, dbQuery = query) {
        try {
            const ids = Array.isArray(requestIds) ? requestIds.filter(Boolean) : (requestIds ? [requestIds] : []);
            const firstId = ids[0];
            if (!firstId || !employeeId) return { notified: 0 };

            let displayName = employeeName ? String(employeeName).trim() : '';
            if (!displayName) {
                const empRows = await dbQuery('SELECT ho_ten FROM employees WHERE ma_nv = ? LIMIT 1', [employeeId]).catch(() => []);
                displayName = empRows?.[0]?.ho_ten || employeeId;
            }

            const perms = await getAccountantPermissions().catch(() => ({}));
            const recipients = new Set(['ADMIN']);
            if (Boolean(perms.leave_view_all) || Boolean(perms.leave_approve)) {
                const accRows = await dbQuery(
                    "SELECT ma_nv FROM employees WHERE role = 'accountant' AND (status IS NULL OR status != 'inactive') AND COALESCE(is_locked, 0) = 0"
                ).catch(() => []);
                for (const acc of accRows || []) {
                    if (acc?.ma_nv) recipients.add(String(acc.ma_nv));
                }
            }

            const typeLabel = resolveRequestTypeLabel(requestType);
            const winText = formatRequestWindowVi(startDatetime, endDatetime);
            const startParts = parseVnDatetimeParts(startDatetime);
            const title = `${typeLabel}: ${displayName} (${employeeId})`.slice(0, 255);
            const message = `Nhân viên ${displayName} (${employeeId}) vừa gửi đơn ${typeLabel}${winText ? ` (${winText})` : ''}.`.slice(0, 500);
            const alertKey = `request:${firstId}`;

            const rows = [...recipients].map((recipient) => [
                recipient,
                alertKey,
                'SYSTEM_ALERT_REQUEST',
                'pending_request',
                'medium',
                title,
                message,
                startParts ? startParts.month : null,
                startParts ? startParts.year : null,
                employeeId,
                'requests',
                null,
                String(firstId),
                0
            ]);

            if (rows.length > 0) {
                const placeholders = rows.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
                await dbQuery(
                    `INSERT INTO user_notifications
                     (recipient_ma_nv, alert_key, type, category, severity, title, message, ref_month, ref_year, target_ma_nv, target_tab, target_subtab, target_id, is_read)
                     VALUES ${placeholders}
                     ON DUPLICATE KEY UPDATE
                        title = VALUES(title),
                        message = VALUES(message),
                        category = VALUES(category),
                        severity = VALUES(severity),
                        ref_month = VALUES(ref_month),
                        ref_year = VALUES(ref_year),
                        target_ma_nv = VALUES(target_ma_nv),
                        target_tab = VALUES(target_tab),
                        target_subtab = VALUES(target_subtab),
                        target_id = VALUES(target_id)`,
                    rows.flat()
                );
            }

            return { notified: rows.length };
        } catch (err) {
            console.error('[NotificationService] notifyRequestCreated failed (non-fatal):', err?.code || '', err?.sqlMessage || err?.message || err);
            return { notified: 0, error: err?.message };
        }
    }

    async notifyRequestProcessed({ requestId, employeeId, requestType, status, actorId, rejectReason, startDatetime, endDatetime } = {}, dbQuery = query) {
        try {
            if (!requestId || !employeeId) return { notified: false };

            const normalizedStatus = String(status || '').trim().toLowerCase();
            const isApproved = normalizedStatus === 'approved';
            const typeLabel = resolveRequestTypeLabel(requestType);
            const winText = formatRequestWindowVi(startDatetime, endDatetime);
            const startParts = parseVnDatetimeParts(startDatetime);

            await dbQuery(
                `UPDATE user_notifications
                 SET is_read = 1, read_at = COALESCE(read_at, NOW())
                 WHERE alert_key = ? AND is_read = 0`,
                [`request:${requestId}`]
            ).catch((e) => console.error('[NotificationService] mark request alert read failed:', e?.message || e));

            const notifType = isApproved ? 'REQUEST_APPROVED' : 'REQUEST_REJECTED';
            const severity = isApproved ? 'info' : 'high';
            const actorLabel = actorId || 'Quản lý';
            const title = isApproved
                ? `✅ Đơn ${typeLabel} đã được duyệt`.slice(0, 255)
                : `❌ Đơn ${typeLabel} đã bị từ chối`.slice(0, 255);
            const cleanReject = rejectReason ? String(rejectReason).trim() : '';
            const message = isApproved
                ? `Đơn ${typeLabel}${winText ? ` (${winText})` : ''} của bạn đã được ${actorLabel} phê duyệt.`
                : `Đơn ${typeLabel}${winText ? ` (${winText})` : ''} của bạn đã bị ${actorLabel} từ chối.${cleanReject ? ` Lý do: ${cleanReject}` : ''}`;

            await dbQuery(
                `INSERT INTO user_notifications
                 (recipient_ma_nv, alert_key, type, category, severity, title, message, ref_month, ref_year, target_ma_nv, target_tab, target_subtab, target_id, is_read, read_at, created_at)
                 VALUES (?, ?, ?, 'request', ?, ?, ?, ?, ?, ?, 'requests', NULL, ?, 0, NULL, NOW())
                 ON DUPLICATE KEY UPDATE
                    type = VALUES(type),
                    category = VALUES(category),
                    severity = VALUES(severity),
                    title = VALUES(title),
                    message = VALUES(message),
                    ref_month = VALUES(ref_month),
                    ref_year = VALUES(ref_year),
                    target_tab = VALUES(target_tab),
                    target_id = VALUES(target_id),
                    is_read = 0,
                    read_at = NULL,
                    created_at = NOW()`,
                [
                    employeeId,
                    `request_processed:${requestId}`,
                    notifType,
                    severity,
                    title,
                    message.slice(0, 1000),
                    startParts ? startParts.month : null,
                    startParts ? startParts.year : null,
                    employeeId,
                    String(requestId)
                ]
            );

            return { notified: true };
        } catch (err) {
            console.error('[NotificationService] notifyRequestProcessed failed (non-fatal):', err?.code || '', err?.sqlMessage || err?.message || err);
            return { notified: false, error: err?.message };
        }
    }

    async markAllAsRead(user) {
        const recipient = this.resolveRecipientKey(user);
        const role = String(user.role || '').toLowerCase();
        if (role === 'admin' || role === 'accountant') {
            await this.syncSystemAlertsForUser(user).catch(() => {});
        }
        const res = await query(
            'UPDATE user_notifications SET is_read = 1, read_at = COALESCE(read_at, NOW()) WHERE recipient_ma_nv = ? AND is_read = 0',
            [recipient]
        );
        return {
            updated_count: res && res.affectedRows ? res.affectedRows : 0,
            unread_count: 0
        };
    }
}

const notificationService = new NotificationService();
module.exports = notificationService;
module.exports.REQUEST_TYPE_LABELS = REQUEST_TYPE_LABELS;
module.exports.resolveRequestTypeLabel = resolveRequestTypeLabel;
module.exports.notifyRequestCreated = notificationService.notifyRequestCreated.bind(notificationService);
module.exports.notifyRequestProcessed = notificationService.notifyRequestProcessed.bind(notificationService);
