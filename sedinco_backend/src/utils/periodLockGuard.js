/**
 * Shared period-lock guard using row-level FOR UPDATE locking on period_locks (month, year).
 * Reuse inside withTransaction() on every mutation that can affect a closed payroll/attendance month.
 */

const { getVietnamDateParts } = require('./timeHelper');

function parseIsoMonthYear(rawDate) {
    if (!rawDate) return null;
    if (rawDate instanceof Date) {
        if (Number.isNaN(rawDate.getTime())) return null;
        const vnParts = getVietnamDateParts(rawDate);
        return { year: vnParts.year, month: vnParts.month };
    }
    const str = String(rawDate).trim();
    const match = str.match(/^(\d{4})-(\d{2})(?:-\d{2})?/);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return null;
    return { month, year };
}

function listMonthsInDateRange(startDate, endDate = startDate) {
    const start = parseIsoMonthYear(startDate);
    if (!start) return [];
    const end = parseIsoMonthYear(endDate) || start;

    let startIdx = start.year * 12 + (start.month - 1);
    let endIdx = end.year * 12 + (end.month - 1);
    if (endIdx < startIdx) {
        const tmp = startIdx;
        startIdx = endIdx;
        endIdx = tmp;
    }

    const months = [];
    const maxMonths = 120;
    for (let idx = startIdx; idx <= endIdx && months.length < maxMonths; idx++) {
        months.push({
            month: (idx % 12) + 1,
            year: Math.floor(idx / 12)
        });
    }
    return months;
}

async function assertPeriodUnlocked(txQuery, month, year, customMessage = null) {
    const m = parseInt(month, 10);
    const y = parseInt(year, 10);
    if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y) || y < 1970 || y > 2300) {
        const err = new Error('Tháng hoặc năm kỳ công không hợp lệ!');
        err.statusCode = 400;
        err.code = 'INVALID_PERIOD';
        throw err;
    }

    const execQuery = typeof txQuery === 'function' ? txQuery : require('../config/db').query;
    const lockRows = await execQuery(
        'SELECT is_locked FROM period_locks WHERE month = ? AND year = ? LIMIT 1 FOR UPDATE',
        [m, y]
    );

    if (lockRows && lockRows.length > 0 && Boolean(lockRows[0].is_locked)) {
        const err = new Error(
            customMessage || `Kỳ công Tháng ${m}/${y} đã bị KHÓA SỔ. Không thể thực hiện thao tác này!`
        );
        err.statusCode = 400;
        err.code = 'PERIOD_LOCKED';
        throw err;
    }
}

module.exports = {
    assertPeriodUnlocked,
    listMonthsInDateRange,
    parseIsoMonthYear
};
