'use strict';

const { formatVietnamDateTime, getMonthlyStandardWorkdays } = require('../../utils/timeHelper');
const { logWarning } = require('../../utils/structuredLogger');

function resolveDb(deps) {
    return (deps && deps.db) ? deps.db : require('../../config/db');
}

function resolveLogAuditEvent(deps) {
    return (deps && deps.logAuditEvent)
        ? deps.logAuditEvent
        : require('../../middlewares/authMiddleware').logAuditEvent;
}

function formatViCurrencyServer(amount) {
    const rounded = Math.round(Number(amount) || 0);
    const sign = rounded < 0 ? '-' : '';
    const digits = String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    return `${sign}${digits} đ`;
}

function resolveIsOpenDispute(row = {}) {
    const disputeStatusRaw = String(row.dispute_status || '').trim().toUpperCase();
    if (disputeStatusRaw === 'RESOLVED') return false;
    if (disputeStatusRaw === 'OPEN') return true;
    const payoutRaw = String(row.payout_status || '').trim().toUpperCase();
    const confirmRaw = String(row.salary_confirm_status || '').trim().toUpperCase();
    return payoutRaw === 'DISPUTED' || confirmRaw === 'DISPUTED';
}

function resolveEffectivePayoutStatus(row = {}, periodRow = null) {
    const payoutRaw = String(row.payout_status || '').trim().toUpperCase();
    const payRaw = String(row.employee_payment_status || row.payment_status || '').trim().toUpperCase();
    const confirmRaw = String(row.salary_confirm_status || '').trim().toUpperCase();
    const isResolved = String(row.dispute_status || '').trim().toUpperCase() === 'RESOLVED';
    if (payoutRaw === 'RECEIVED' || Boolean(row.received_at)) return 'RECEIVED';
    if (payoutRaw === 'PAID' || payRaw === 'PAID' || periodRow?.payment_status === 'PAID') return 'PAID';
    if (!isResolved && (payoutRaw === 'DISPUTED' || confirmRaw === 'DISPUTED')) return 'DISPUTED';
    if (payoutRaw === 'CONFIRMED' || confirmRaw === 'CONFIRMED') return 'CONFIRMED';
    if (payoutRaw === 'REPORT_SENT') return 'REPORT_SENT';
    return 'DRAFT';
}

async function updateEmployeePaymentStatus(service, { ma_nv, month, year, status = 'PAID', transfer_note = null, current_user = null }, deps = {}) {
    const db = resolveDb(deps);
    const logAuditEvent = resolveLogAuditEvent(deps);
    const cleanMaNv = String(ma_nv || '').trim();
    if (!cleanMaNv) {
        const err = new Error('Thiếu mã nhân viên cần xác nhận chuyển khoản lương!');
        err.statusCode = 400;
        throw err;
    }
    const actorUpper = current_user
        ? String(current_user.ma_nv || current_user.username || '').trim().toUpperCase()
        : '';
    if (actorUpper && actorUpper === cleanMaNv.toUpperCase()) {
        const err = new Error('Theo quy định kiểm soát nội bộ, bạn không thể tự xác nhận hoặc thay đổi trạng thái thanh toán lương của chính mình!');
        err.statusCode = 403;
        err.code = 'FORBIDDEN_SELF_PRIVILEGE_EDIT';
        throw err;
    }
    const m = parseInt(month, 10);
    const y = parseInt(year, 10);
    if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y) || y < 2000 || y > 2200) {
        const err = new Error('Tháng hoặc năm kỳ lương không hợp lệ!');
        err.statusCode = 400;
        throw err;
    }
    const cleanStatus = String(status || 'PAID').trim().toUpperCase();
    if (!['PAID', 'UNPAID'].includes(cleanStatus)) {
        const err = new Error('Trạng thái chuyển khoản phải là PAID hoặc UNPAID!');
        err.statusCode = 400;
        throw err;
    }
    const actorId = current_user ? (current_user.ma_nv || current_user.username || 'admin') : 'admin';
    const defaultTransferNote = `SEDINCO TRA LUONG T${String(m).padStart(2, '0')} ${y} ${cleanMaNv}`;
    const cleanTransferNote = (transfer_note && String(transfer_note).trim())
        ? String(transfer_note).trim().slice(0, 255)
        : defaultTransferNote;

    const slipSnapshot = cleanStatus === 'PAID'
        ? await service.getMyPayroll(cleanMaNv, m, y).catch((err) => {
            logWarning('PAYROLL_PAID_SNAPSHOT', 'Failed to load payroll slip snapshot before marking paid', err, { ma_nv: cleanMaNv, month: m, year: y });
            return null;
        })
        : null;
    const paidAmountNum = slipSnapshot ? Math.max(0, Math.round(Number(slipSnapshot.netSalary) || 0)) : 0;

    const payoutRow = await db.withTransaction(async (txQuery) => {
        const empRows = await txQuery('SELECT ma_nv, ho_ten, role FROM employees WHERE ma_nv = ? FOR UPDATE', [cleanMaNv]);
        if (!empRows || empRows.length === 0) {
            const err = new Error(`Không tìm thấy nhân viên ${cleanMaNv}!`);
            err.statusCode = 404;
            throw err;
        }
        if (empRows[0].role === 'admin') {
            const err = new Error('Tài khoản Quản trị viên không thuộc danh sách chi trả lương!');
            err.statusCode = 400;
            throw err;
        }
        const stdDays = getMonthlyStandardWorkdays(m, y);

        const existingAtt = await txQuery(
            'SELECT id, payment_status, payout_status, paid_at, paid_by, transfer_note, salary_confirm_status, report_sent_at, received_at FROM attendance WHERE ma_nv = ? AND thang = ? AND nam = ? LIMIT 1 FOR UPDATE',
            [cleanMaNv, m, y]
        );
        const existingRow = existingAtt && existingAtt[0] ? existingAtt[0] : null;
        if (cleanStatus === 'PAID' && existingRow && existingRow.payment_status === 'PAID') {
            return {
                ma_nv: cleanMaNv,
                ho_ten: empRows[0].ho_ten,
                month: m,
                year: y,
                employee_payment_status: 'PAID',
                payout_status: existingRow.payout_status === 'RECEIVED' || existingRow.received_at ? 'RECEIVED' : 'PAID',
                transfer_note: existingRow.transfer_note || cleanTransferNote,
                employee_paid_at: existingRow.paid_at || null,
                employee_paid_at_vn: formatVietnamDateTime(existingRow.paid_at),
                employee_paid_by: existingRow.paid_by || actorId,
                received_at: existingRow.received_at || null,
                received_at_vn: formatVietnamDateTime(existingRow.received_at),
                already_paid: true
            };
        }

        if (cleanStatus === 'PAID') {
            await txQuery(`
                INSERT INTO attendance (ma_nv, thang, nam, cong_chuan, payment_status, payout_status, paid_at, paid_by, transfer_note)
                VALUES (?, ?, ?, ?, 'PAID', 'PAID', NOW(), ?, ?)
                ON DUPLICATE KEY UPDATE
                    cong_chuan = VALUES(cong_chuan),
                    payment_status = 'PAID',
                    payout_status = CASE WHEN payout_status = 'RECEIVED' OR received_at IS NOT NULL THEN 'RECEIVED' ELSE 'PAID' END,
                    paid_at = COALESCE(paid_at, NOW()),
                    paid_by = VALUES(paid_by),
                    transfer_note = VALUES(transfer_note)
            `, [cleanMaNv, m, y, stdDays, actorId, cleanTransferNote]);

            const paidAmtStr = formatViCurrencyServer(paidAmountNum);
            await txQuery(`
                INSERT INTO user_notifications (
                    recipient_ma_nv, alert_key, type, category, severity,
                    title, message, ref_month, ref_year,
                    target_ma_nv, target_tab, target_subtab, target_id, is_read, read_at, created_at
                )
                VALUES (?, ?, 'SALARY_PAID', 'salary_paid', 'info', ?, ?, ?, ?, ?, 'payslip', NULL, ?, 0, NULL, NOW())
                ON DUPLICATE KEY UPDATE
                    title = VALUES(title),
                    message = VALUES(message),
                    target_tab = VALUES(target_tab),
                    target_id = VALUES(target_id),
                    is_read = 0,
                    read_at = NULL,
                    created_at = NOW()
            `, [
                cleanMaNv,
                `salary_paid_${m}_${y}_${cleanMaNv}`,
                `💸 Đã chuyển khoản lương Tháng ${m}/${y}`,
                `Công ty SEDINCO đã chuyển khoản lương Tháng ${m}/${y} (Số tiền: ${paidAmtStr}). Vui lòng mở phiếu lương để bấm Xác nhận đã nhận lương.`,
                m,
                y,
                cleanMaNv,
                `${m}-${y}`
            ]);
        } else {
            const fallbackPayout = existingRow?.salary_confirm_status === 'CONFIRMED'
                ? 'CONFIRMED'
                : existingRow?.salary_confirm_status === 'DISPUTED'
                    ? 'DISPUTED'
                    : existingRow?.report_sent_at
                        ? 'REPORT_SENT'
                        : 'DRAFT';
            await txQuery(`
                INSERT INTO attendance (ma_nv, thang, nam, cong_chuan, payment_status, payout_status, paid_at, paid_by, transfer_note, received_at)
                VALUES (?, ?, ?, ?, 'UNPAID', ?, NULL, NULL, NULL, NULL)
                ON DUPLICATE KEY UPDATE
                    payment_status = 'UNPAID',
                    payout_status = ?,
                    paid_at = NULL,
                    paid_by = NULL,
                    transfer_note = NULL,
                    received_at = NULL
            `, [cleanMaNv, m, y, stdDays, fallbackPayout, fallbackPayout]);
        }

        const refreshed = await txQuery(
            'SELECT payment_status, payout_status, paid_at, paid_by, transfer_note, received_at FROM attendance WHERE ma_nv = ? AND thang = ? AND nam = ? LIMIT 1',
            [cleanMaNv, m, y]
        );
        const saved = refreshed && refreshed[0] ? refreshed[0] : {};
        return {
            ma_nv: cleanMaNv,
            ho_ten: empRows[0].ho_ten,
            month: m,
            year: y,
            employee_payment_status: saved.payment_status || cleanStatus,
            payout_status: saved.payout_status || (cleanStatus === 'PAID' ? 'PAID' : 'DRAFT'),
            transfer_note: saved.transfer_note || null,
            employee_paid_at: saved.paid_at || null,
            employee_paid_at_vn: formatVietnamDateTime(saved.paid_at),
            employee_paid_by: saved.paid_by || null,
            received_at: saved.received_at || null,
            received_at_vn: formatVietnamDateTime(saved.received_at),
            already_paid: false
        };
    });

    if (!payoutRow.already_paid) {
        await logAuditEvent({
            actor_id: actorId,
            actor_role: current_user ? current_user.role : 'admin',
            action: cleanStatus === 'PAID' ? 'MARK_EMPLOYEE_SALARY_PAID' : 'MARK_EMPLOYEE_SALARY_UNPAID',
            resource: 'payroll',
            details: {
                target_ma_nv: cleanMaNv,
                month: m,
                year: y,
                status: cleanStatus,
                transfer_note: cleanStatus === 'PAID' ? cleanTransferNote : null
            }
        });
    }

    const notificationService = require('../notificationService');
    const nameMap = await notificationService.getPersonnelDisplayMap(db.query);
    if (payoutRow && payoutRow.employee_paid_by) {
        const actorName = notificationService.resolveDisplayActorName(payoutRow.employee_paid_by, nameMap, 'Quản trị viên');
        payoutRow.employee_paid_by = actorName;
        payoutRow.employee_paid_by_name = actorName;
    }

    return {
        success: true,
        message: payoutRow.already_paid
            ? `Nhân viên ${payoutRow.ho_ten || 'này'} đã được xác nhận chuyển khoản lương tháng ${m}/${y} trước đó.`
            : cleanStatus === 'PAID'
                ? `Đã xác nhận chuyển khoản lương tháng ${m}/${y} cho ${payoutRow.ho_ten || 'nhân viên'}!`
                : `Đã đặt lại trạng thái chưa chuyển khoản cho ${payoutRow.ho_ten || 'nhân viên'}.`,
        data: payoutRow
    };
}

module.exports = {
    formatViCurrencyServer,
    resolveIsOpenDispute,
    resolveEffectivePayoutStatus,
    updateEmployeePaymentStatus
};
