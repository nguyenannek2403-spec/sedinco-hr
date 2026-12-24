const { query, withTransaction } = require('../config/db');
const { logAuditEvent } = require('../middlewares/authMiddleware');
const { assertPeriodUnlocked, listMonthsInDateRange } = require('../utils/periodLockGuard');

function parseHolidayMultiplier(raw, fallback = 3.0) {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return fallback;
    }
    const normalized = String(raw).trim().replace(/^x/i, '').replace(',', '.');
    const num = Number(normalized);
    if (!Number.isFinite(num) || num < 1.0 || num > 10.0) {
        const err = new Error('Hệ số lương ngày lễ phải nằm trong khoảng từ 1,0 đến 10,0!');
        err.statusCode = 400;
        throw err;
    }
    return Math.round(num * 100) / 100;
}

async function assertHolidayRangeUnlocked(txQuery, startIso, endIso) {
    const months = listMonthsInDateRange(startIso, endIso);
    for (const { month, year } of months) {
        await assertPeriodUnlocked(
            txQuery,
            month,
            year,
            `Kỳ công Tháng ${month}/${year} đã bị KHÓA SỔ. Không thể thay đổi ngày nghỉ lễ!`
        );
    }
}

class HolidayService {
    async getAllHolidays() {
        const results = await query(
            "SELECT id, holiday_name, DATE_FORMAT(start_date, '%Y-%m-%d') as start_date, DATE_FORMAT(end_date, '%Y-%m-%d') as end_date, COALESCE(salary_multiplier, 3.00) as salary_multiplier FROM public_holidays ORDER BY start_date ASC"
        );
        return (results || []).map((row) => {
            const mult = Number(row.salary_multiplier) || 3.0;
            return {
                ...row,
                salary_multiplier: mult,
                multiplier: mult
            };
        });
    }

    async createHoliday(holiday_name, start_date, end_date, salary_multiplier, current_user = null) {
        const cleanName = String(holiday_name || '').trim();
        const s = String(start_date || '').trim().slice(0, 10);
        const e = String(end_date || start_date || '').trim().slice(0, 10);
        if (!cleanName || !/^\d{4}-\d{2}-\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2}$/.test(e) || s > e) {
            const err = new Error('Tên ngày lễ và khoảng ngày (YYYY-MM-DD) không hợp lệ!');
            err.statusCode = 400;
            throw err;
        }
        const mult = parseHolidayMultiplier(salary_multiplier, 3.0);

        const res = await withTransaction(async (txQuery) => {
            await assertHolidayRangeUnlocked(txQuery, s, e);

            // Kiểm tra chồng lấn khoảng ngày lễ (không chỉ so khớp chính xác)
            const overlapRows = await txQuery(
                "SELECT id, holiday_name, DATE_FORMAT(start_date, '%Y-%m-%d') as start_date, DATE_FORMAT(end_date, '%Y-%m-%d') as end_date FROM public_holidays WHERE NOT (end_date < ? OR start_date > ?) LIMIT 1 FOR UPDATE",
                [s, e]
            );
            if (overlapRows && overlapRows.length > 0) {
                const err = new Error(
                    `Khoảng ngày lễ ${s} – ${e} bị trùng/chồng lấn với dịp lễ "${overlapRows[0].holiday_name}"!`
                );
                err.statusCode = 409;
                err.code = 'HOLIDAY_OVERLAP';
                throw err;
            }

            return txQuery(
                'INSERT INTO public_holidays (holiday_name, start_date, end_date, salary_multiplier) VALUES (?, ?, ?, ?)',
                [cleanName, s, e, mult]
            );
        });

        await logAuditEvent({
            actor_id: current_user ? (current_user.ma_nv || current_user.username) : 'admin',
            actor_role: current_user ? current_user.role : 'admin',
            action: 'CREATE_HOLIDAY',
            resource: 'public_holidays',
            details: { id: res?.insertId || null, holiday_name: cleanName, start_date: s, end_date: e, salary_multiplier: mult }
        });
        return { success: true, id: res?.insertId || null, salary_multiplier: mult };
    }

    async updateHoliday(id, holiday_name, start_date, end_date, salary_multiplier, current_user = null) {
        const cleanId = Number(id);
        const cleanName = String(holiday_name || '').trim();
        const s = String(start_date || '').trim().slice(0, 10);
        const e = String(end_date || start_date || '').trim().slice(0, 10);
        if (!cleanId || !cleanName || !/^\d{4}-\d{2}-\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2}$/.test(e) || s > e) {
            const err = new Error('Dữ liệu cập nhật ngày lễ không hợp lệ!');
            err.statusCode = 400;
            throw err;
        }

        const mult = await withTransaction(async (txQuery) => {
            const existing = await txQuery(
                "SELECT id, DATE_FORMAT(start_date, '%Y-%m-%d') as start_date, DATE_FORMAT(end_date, '%Y-%m-%d') as end_date, COALESCE(salary_multiplier, 3.00) as salary_multiplier FROM public_holidays WHERE id = ? LIMIT 1 FOR UPDATE",
                [cleanId]
            );
            if (!existing || existing.length === 0) {
                const err = new Error('Không tìm thấy ngày lễ cần cập nhật!');
                err.statusCode = 404;
                throw err;
            }
            const oldRow = existing[0];
            const affectedMonths = new Map();
            for (const m of [
                ...listMonthsInDateRange(oldRow.start_date, oldRow.end_date),
                ...listMonthsInDateRange(s, e)
            ]) {
                affectedMonths.set(`${m.year}-${m.month}`, m);
            }
            for (const { month, year } of affectedMonths.values()) {
                await assertPeriodUnlocked(
                    txQuery,
                    month,
                    year,
                    `Kỳ công Tháng ${month}/${year} đã bị KHÓA SỔ. Không thể cập nhật ngày nghỉ lễ!`
                );
            }

            const existingMult = Number(oldRow.salary_multiplier) || 3.0;
            const nextMult = salary_multiplier !== undefined
                ? parseHolidayMultiplier(salary_multiplier, existingMult)
                : existingMult;

            const overlapRows = await txQuery(
                "SELECT id, holiday_name FROM public_holidays WHERE NOT (end_date < ? OR start_date > ?) AND id != ? LIMIT 1 FOR UPDATE",
                [s, e, cleanId]
            );
            if (overlapRows && overlapRows.length > 0) {
                const err = new Error(
                    `Khoảng ngày lễ ${s} – ${e} bị trùng/chồng lấn với dịp lễ "${overlapRows[0].holiday_name}"!`
                );
                err.statusCode = 409;
                err.code = 'HOLIDAY_OVERLAP';
                throw err;
            }

            await txQuery(
                'UPDATE public_holidays SET holiday_name = ?, start_date = ?, end_date = ?, salary_multiplier = ? WHERE id = ?',
                [cleanName, s, e, nextMult, cleanId]
            );
            return nextMult;
        });

        await logAuditEvent({
            actor_id: current_user ? (current_user.ma_nv || current_user.username) : 'admin',
            actor_role: current_user ? current_user.role : 'admin',
            action: 'UPDATE_HOLIDAY',
            resource: 'public_holidays',
            details: { id: cleanId, holiday_name: cleanName, start_date: s, end_date: e, salary_multiplier: mult }
        });
        return { success: true, salary_multiplier: mult };
    }

    async deleteHoliday(id, current_user = null) {
        const deletedHoliday = await withTransaction(async (txQuery) => {
            const existing = await txQuery(
                "SELECT id, holiday_name, DATE_FORMAT(start_date, '%Y-%m-%d') as start_date, DATE_FORMAT(end_date, '%Y-%m-%d') as end_date FROM public_holidays WHERE id = ? LIMIT 1 FOR UPDATE",
                [id]
            );
            if (!existing || existing.length === 0) {
                const err = new Error('Không tìm thấy ngày lễ cần xóa!');
                err.statusCode = 404;
                err.code = 'NOT_FOUND';
                throw err;
            }
            const oldRow = existing[0];
            await assertHolidayRangeUnlocked(txQuery, oldRow.start_date, oldRow.end_date);

            const delRes = await txQuery('DELETE FROM public_holidays WHERE id = ?', [id]);
            if (!delRes || delRes.affectedRows === 0) {
                const err = new Error('Không tìm thấy ngày lễ cần xóa!');
                err.statusCode = 404;
                err.code = 'NOT_FOUND';
                throw err;
            }
            return oldRow;
        });

        await logAuditEvent({
            actor_id: current_user ? (current_user.ma_nv || current_user.username) : 'admin',
            actor_role: current_user ? current_user.role : 'admin',
            action: 'DELETE_HOLIDAY',
            resource: 'public_holidays',
            details: { id: Number(id), holiday: deletedHoliday }
        });
        return { success: true };
    }
}

module.exports = new HolidayService();
