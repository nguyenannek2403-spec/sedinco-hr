'use strict';

const { logWarning } = require('../../utils/structuredLogger');

function resolveDb(deps) {
    return (deps && deps.db) ? deps.db : require('../../config/db');
}

function resolveLogAuditEvent(deps) {
    return (deps && deps.logAuditEvent)
        ? deps.logAuditEvent
        : require('../../middlewares/authMiddleware').logAuditEvent;
}

function resolveGetAccountantPermissions(deps) {
    return (deps && deps.getAccountantPermissions)
        ? deps.getAccountantPermissions
        : require('../../middlewares/authMiddleware').getAccountantPermissions;
}

async function isPeriodLocked(month, year, deps = {}) {
    if (!month || !year) return false;
    const db = resolveDb(deps);
    const res = await db.query('SELECT is_locked FROM period_locks WHERE month = ? AND year = ? LIMIT 1', [month, year]);
    if (res && res.length > 0) {
        return Boolean(res[0].is_locked);
    }
    return false;
}

async function getPeriodLockStatus(month, year, currentUser = null, deps = {}) {
    if (!month || !year) return { is_locked: false, low_trust_count: 0, low_trust_logs: [] };
    const db = resolveDb(deps);
    const getAccountantPermissions = resolveGetAccountantPermissions(deps);
    const res = await db.query(
        'SELECT month, year, is_locked, locked_by, locked_at, reason FROM period_locks WHERE month = ? AND year = ? LIMIT 1',
        [month, year]
    );

    let canViewLowTrust = false;
    if (currentUser) {
        const role = String(currentUser.role || '').toLowerCase();
        if (role === 'admin') {
            canViewLowTrust = true;
        } else if (role === 'accountant') {
            const perms = await getAccountantPermissions();
            canViewLowTrust = Boolean(perms?.attendance_view_all || perms?.attendance_lock);
        }
    }

    let low_trust_logs = [];
    if (canViewLowTrust) {
        const lowTrustRows = await db.query(
            `SELECT employee_id, record_date, location_source, is_low_trust, suspicious_reason
             FROM attendance_logs 
             WHERE MONTH(record_date) = ? AND YEAR(record_date) = ? AND is_low_trust > 0`,
            [month, year]
        );

        low_trust_logs = (lowTrustRows || []).map(r => ({
            employee_id: r.employee_id,
            record_date: r.record_date,
            location_source: r.location_source,
            is_low_trust: Number(r.is_low_trust),
            reason: Number(r.is_low_trust) === 2
                ? 'Hạ cấp phương thức (gửi tọa độ không khớp nguồn định vị)'
                : (r.suspicious_reason || 'Tọa độ GPS chưa xác thực')
        }));
    }

    const base = {
        month: Number(month),
        year: Number(year),
        is_locked: false,
        low_trust_count: low_trust_logs.length,
        low_trust_logs
    };

    if (res && res.length > 0) {
        return {
            ...base,
            month: Number(res[0].month),
            year: Number(res[0].year),
            is_locked: Boolean(res[0].is_locked),
            locked_by: canViewLowTrust ? res[0].locked_by : null,
            locked_at: res[0].locked_at,
            reason: canViewLowTrust ? res[0].reason : null
        };
    }
    return base;
}

async function lockPeriod({ month, year, reason, locked_by = 'admin', current_user = null, confirm_low_trust = false }, deps = {}) {
    const db = resolveDb(deps);
    const logAuditEvent = resolveLogAuditEvent(deps);
    const m = parseInt(month, 10);
    const y = parseInt(year, 10);
    if (isNaN(m) || isNaN(y)) {
        const error = new Error('Tháng và năm không hợp lệ!');
        error.statusCode = 400;
        throw error;
    }

    const lowTrustRows = await db.query(
        'SELECT COUNT(*) as count FROM attendance_logs WHERE MONTH(record_date) = ? AND YEAR(record_date) = ? AND is_low_trust > 0',
        [m, y]
    );
    const low_trust_count = lowTrustRows && lowTrustRows[0] ? Number(lowTrustRows[0].count) : 0;

    if (low_trust_count > 0 && confirm_low_trust !== true) {
        const error = new Error(`Kỳ công Tháng ${m}/${y} hiện có ${low_trust_count} lượt chấm công cần rà soát lại. Vui lòng kiểm tra và xác nhận trước khi chốt sổ.`);
        error.statusCode = 400;
        error.requires_confirmation = true;
        error.low_trust_count = low_trust_count;
        throw error;
    }

    const sql = `
        INSERT INTO period_locks (month, year, is_locked, locked_by, reason)
        VALUES (?, ?, 1, ?, ?)
        ON DUPLICATE KEY UPDATE 
            is_locked = 1, 
            locked_by = VALUES(locked_by), 
            reason = VALUES(reason), 
            locked_at = CURRENT_TIMESTAMP
    `;
    await db.query(sql, [m, y, locked_by, reason || 'Khóa kỳ công']);

    const actorId = current_user
        ? (current_user.ma_nv || current_user.username || locked_by)
        : locked_by;

    if (current_user) {
        await logAuditEvent({
            actor_id: actorId,
            actor_role: current_user.role || 'admin',
            action: 'LOCK_ATTENDANCE_PERIOD',
            resource: 'attendance',
            details: { month: m, year: y, reason, confirm_low_trust }
        });
    }

    // V25 + V78: Đóng băng bảng lương Snapshot bất biến (payroll_items) & gửi thông báo chốt sổ
    const payrollService = require('../payrollService');
    const notificationService = require('../notificationService');
    await payrollService.snapshotPeriodPayroll(m, y, actorId).catch((err) => {
        logWarning('PERIOD_LOCK_PAYROLL_SNAPSHOT', 'Failed to freeze immutable payroll_items snapshot after locking period', err, { month: m, year: y });
        return { snapshotted: 0 };
    });
    const notifSummary = await notificationService.broadcastPeriodLockNotifications({
        month: m,
        year: y,
        lockedBy: actorId
    });

    return {
        success: true,
        message: `Đã chốt sổ kỳ công Tháng ${m}/${y} thành công!`,
        notifications_sent: notifSummary.notified_employees
    };
}

async function unlockPeriod({ month, year, reason, unlocked_by = 'admin', current_user = null }, deps = {}) {
    const db = resolveDb(deps);
    const logAuditEvent = resolveLogAuditEvent(deps);
    const m = parseInt(month, 10);
    const y = parseInt(year, 10);
    if (isNaN(m) || isNaN(y)) {
        const error = new Error('Tháng và năm không hợp lệ!');
        error.statusCode = 400;
        throw error;
    }

    if (!reason || !reason.trim()) {
        const error = new Error('Bắt buộc phải cung cấp lý do mở lại kỳ công đã chốt!');
        error.statusCode = 400;
        throw error;
    }

    const sql = `
        INSERT INTO period_locks (month, year, is_locked, locked_by, reason)
        VALUES (?, ?, 0, ?, ?)
        ON DUPLICATE KEY UPDATE 
            is_locked = 0, 
            locked_by = VALUES(locked_by), 
            reason = VALUES(reason), 
            locked_at = CURRENT_TIMESTAMP
    `;
    await db.query(sql, [m, y, unlocked_by, reason]);

    if (current_user) {
        await logAuditEvent({
            actor_id: current_user.ma_nv || current_user.username || unlocked_by,
            actor_role: current_user.role || 'admin',
            action: 'UNLOCK_ATTENDANCE_PERIOD',
            resource: 'attendance',
            details: { month: m, year: y, reason }
        });
    }

    return { success: true, message: `Đã mở lại kỳ công Tháng ${m}/${y} thành công!` };
}

module.exports = {
    isPeriodLocked,
    getPeriodLockStatus,
    lockPeriod,
    unlockPeriod
};
