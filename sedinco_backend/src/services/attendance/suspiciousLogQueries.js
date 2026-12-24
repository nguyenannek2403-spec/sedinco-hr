'use strict';

function resolveDb(deps) {
    return (deps && deps.db) ? deps.db : require('../../config/db');
}

async function getSuspiciousLogs(limit = 100, deps = {}) {
    const db = resolveDb(deps);
    const sql = `
        SELECT a.id, a.employee_id, e.ho_ten, e.chuc_danh, 
               DATE_FORMAT(a.record_date, '%d/%m/%Y') as record_date, 
               a.check_in_time, a.check_out_time, a.check_in_lat, a.check_in_lng, 
               a.check_in_method, a.is_suspicious, a.suspicious_reason, a.device_fingerprint,
               a.location_source, a.is_low_trust
        FROM attendance_logs a
        LEFT JOIN employees e ON a.employee_id = e.ma_nv
        WHERE a.is_suspicious = 1
        ORDER BY a.record_date DESC, a.check_in_time DESC
        LIMIT ?
    `;
    const rows = await db.query(sql, [parseInt(limit, 10) || 100]);
    return rows || [];
}

async function getAttendanceImageById(logId, deps = {}) {
    if (!logId) return null;
    const db = resolveDb(deps);
    const rows = await db.query('SELECT check_in_image FROM attendance_logs WHERE id = ? LIMIT 1', [logId]);
    return rows && rows.length > 0 ? rows[0].check_in_image : null;
}

async function getAttendanceStats(dateStr = null, deps = {}) {
    const db = resolveDb(deps);
    const { getVietnamDateString } = require('../../utils/timeHelper');
    const targetDate = dateStr || getVietnamDateString(new Date());
    const [totalEmpRow] = await db.query('SELECT COUNT(*) as total FROM employees WHERE status != "inactive" AND deleted_at IS NULL AND (role IS NULL OR role != "admin")');
    const totalEmployees = totalEmpRow ? Number(totalEmpRow.total) : 0;

    const logs = await db.query(
        "SELECT a.status, a.check_in_time, a.late_minutes, a.work_location_type, COALESCE(a.shift_type, 'FULL_DAY') as shift_type FROM attendance_logs a LEFT JOIN employees e ON a.employee_id = e.ma_nv WHERE a.record_date = ? AND (e.role IS NULL OR e.role != 'admin')",
        [targetDate]
    );

    let present = 0;
    let late = 0;
    let leave = 0;
    let fieldWork = 0;

    (logs || []).forEach(l => {
        const stUpper = String(l.status || '').trim().toUpperCase();
        if (stUpper === 'P') {
            leave++;
        } else if (!['0', 'KP', 'KL', 'V', 'ABSENT'].includes(stUpper)) {
            present++;
            if ((Number(l.late_minutes) || 0) > 0 || (l.shift_type === 'FULL_DAY' && l.late_minutes == null && l.check_in_time && l.check_in_time > '08:15:00')) {
                late++;
            }
            if (l.work_location_type === 'FIELD_WORK') {
                fieldWork++;
            }
        }
    });

    const attendanceRate = totalEmployees > 0 ? Number(((present / totalEmployees) * 100).toFixed(1)) : 0;

    return {
        date: targetDate,
        totalEmployees,
        present,
        late,
        fieldWork,
        leave,
        absent: Math.max(0, totalEmployees - present - leave),
        attendanceRate
    };
}

module.exports = {
    getSuspiciousLogs,
    getAttendanceImageById,
    getAttendanceStats
};
