'use strict';

const { formatVietnamDateTime, getMonthlyStandardWorkdays } = require('../../utils/timeHelper');
const { logWarning } = require('../../utils/structuredLogger');
const { resolveIsOpenDispute } = require('./paymentStatusHelper');

function resolveDb(deps) {
    return (deps && deps.db) ? deps.db : require('../../config/db');
}

function resolveLogAuditEvent(deps) {
    return (deps && deps.logAuditEvent)
        ? deps.logAuditEvent
        : require('../../middlewares/authMiddleware').logAuditEvent;
}

async function confirmOrDisputeSalary({
    ma_nv,
    month,
    year,
    status,
    action,
    note,
    dispute_reason,
    dispute_evidence_media,
    stagedFiles = [],
    uploadMeta = null,
    current_user = null
}, deps = {}) {
    const db = resolveDb(deps);
    const logAuditEvent = resolveLogAuditEvent(deps);
    const m = parseInt(month, 10) || (new Date().getMonth() + 1);
    const y = parseInt(year, 10) || new Date().getFullYear();

    const targetEmpRows = await db.query('SELECT ma_nv, ho_ten, role FROM employees WHERE ma_nv = ? LIMIT 1', [ma_nv]);
    if (targetEmpRows && targetEmpRows[0] && targetEmpRows[0].role === 'admin') {
        const err = new Error('Tài khoản Quản trị viên không tham gia bảng lương cá nhân!');
        err.statusCode = 403;
        throw err;
    }
    const empName = (targetEmpRows && targetEmpRows[0] && targetEmpRows[0].ho_ten) || ma_nv;

    const rawAction = String(action || status || 'CONFIRM_REPORT').trim().toUpperCase();
    const isConfirmReceived = rawAction === 'CONFIRM_RECEIVED' || rawAction === 'RECEIVED';
    const isConfirmReport = rawAction === 'CONFIRM_REPORT' || rawAction === 'CONFIRM' || rawAction === 'CONFIRMED';
    const normalizedStatus = isConfirmReceived
        ? 'RECEIVED'
        : isConfirmReport
            ? 'CONFIRMED'
            : (rawAction === 'DISPUTE' || rawAction === 'DISPUTED')
                ? 'DISPUTED'
                : rawAction;

    if (!['CONFIRMED', 'DISPUTED', 'RECEIVED'].includes(normalizedStatus)) {
        const err = new Error('Trạng thái xác nhận lương không hợp lệ!');
        err.statusCode = 400;
        throw err;
    }

    const rawNoteText = (note !== undefined && note !== null && String(note).trim())
        ? String(note).trim()
        : (dispute_reason ? String(dispute_reason).trim() : '');

    if (normalizedStatus === 'DISPUTED' && !rawNoteText) {
        const err = new Error('Vui lòng nhập lý do khiếu nại sai lương!');
        err.statusCode = 400;
        throw err;
    }

    // Bảo vệ dung lượng TiDB Cloud & xác thực tệp minh chứng:
    // Video / ảnh / tài liệu phải đi qua /api/media/upload (Cloudinary hoặc compact image fallback), không lưu data:video thô vào DB.
    let validatedDisputeMedia = null;
    if (dispute_evidence_media && typeof dispute_evidence_media === 'string') {
        const { validateMediaReference } = require('../../utils/mediaValidator');
        validatedDisputeMedia = validateMediaReference(dispute_evidence_media, {
            maxInlineBytes: 185 * 1024,
            allowNull: true
        });
    }

    const hasStagedFiles = normalizedStatus === 'DISPUTED' && Array.isArray(stagedFiles) && stagedFiles.length > 0 && !validatedDisputeMedia;
    if (hasStagedFiles) {
        const preExistingRows = await db.query(
            'SELECT id, salary_confirm_status, payout_status, dispute_status, received_at FROM attendance WHERE ma_nv = ? AND thang = ? AND nam = ? LIMIT 1',
            [ma_nv, m, y]
        );
        const preExisting = preExistingRows?.[0] || null;
        if (preExisting && resolveIsOpenDispute(preExisting) && preExisting.salary_confirm_status === 'DISPUTED' && preExisting.payout_status === 'DISPUTED') {
            const err = new Error(`Bạn đã gửi khiếu nại bảng lương Tháng ${m}/${y} trước đó và đang chờ giải quyết. Vui lòng không gửi trùng!`);
            err.statusCode = 409;
            err.code = 'DUPLICATE_SALARY_DISPUTE';
            throw err;
        }
    }

    let uploadedDisputeMedia = null;
    const cloudinaryService = require('../cloudinaryService');
    if (hasStagedFiles) {
        uploadedDisputeMedia = await cloudinaryService.uploadFilesPipeline({
            files: stagedFiles,
            rawBodyParams: uploadMeta?.rawBodyParams || {},
            category: 'accounting_attachment',
            referenceDate: `${y}-${String(m).padStart(2, '0')}-01`,
            targetEmployeeId: ma_nv,
            currentUser: current_user,
            ipAddress: uploadMeta?.ipAddress || '',
            deviceId: uploadMeta?.deviceId || '',
            userAgent: uploadMeta?.userAgent || ''
        });
        validatedDisputeMedia = uploadedDisputeMedia?.primary?.url || null;
    }

    const stdDays = getMonthlyStandardWorkdays(m, y);

    let finalPayoutStatus = normalizedStatus;
    let savedReceivedAt = null;
    try {
        await db.withTransaction(async (txQuery) => {
            const existingRows = await txQuery(
                'SELECT id, salary_confirm_status, payout_status, payment_status, dispute_status, received_at FROM attendance WHERE ma_nv = ? AND thang = ? AND nam = ? FOR UPDATE',
                [ma_nv, m, y]
            );
            const existing = existingRows && existingRows[0] ? existingRows[0] : null;
            const periodRows = await txQuery('SELECT payment_status FROM payroll_periods WHERE month = ? AND year = ? LIMIT 1', [m, y]).catch((err) => {
                logWarning('PAYROLL_PERIOD_READ', 'Failed to read payroll_periods payment_status during confirm/dispute', err, { ma_nv, month: m, year: y });
                return [];
            });
            const periodPaid = Boolean(periodRows && periodRows[0] && periodRows[0].payment_status === 'PAID');
            const currentStatus = existing ? existing.salary_confirm_status : null;
            const currentPayout = existing ? existing.payout_status : null;
            const alreadyReceived = Boolean(existing && (existing.payout_status === 'RECEIVED' || existing.received_at));
            const alreadyPaid = Boolean(periodPaid || (existing && (existing.payout_status === 'PAID' || existing.payment_status === 'PAID' || alreadyReceived)));

            if (normalizedStatus === 'RECEIVED' && !alreadyPaid) {
                const err = new Error(`Khoản lương Tháng ${m}/${y} chưa được Quản trị viên xác nhận chuyển khoản!`);
                err.statusCode = 400;
                err.code = 'SALARY_NOT_PAID_YET';
                throw err;
            }

            if (normalizedStatus === 'DISPUTED' && resolveIsOpenDispute(existing || {}) && currentStatus === 'DISPUTED' && currentPayout === 'DISPUTED') {
                const err = new Error(`Bạn đã gửi khiếu nại bảng lương Tháng ${m}/${y} trước đó và đang chờ giải quyết. Vui lòng không gửi trùng!`);
                err.statusCode = 409;
                err.code = 'DUPLICATE_SALARY_DISPUTE';
                throw err;
            }

            const dbConfirmStatus = normalizedStatus === 'DISPUTED' ? 'DISPUTED' : 'CONFIRMED';
            finalPayoutStatus = normalizedStatus === 'RECEIVED'
                ? 'RECEIVED'
                : alreadyReceived
                    ? 'RECEIVED'
                    : alreadyPaid
                        ? 'PAID'
                        : normalizedStatus;
            const cleanDisputeNote = normalizedStatus === 'DISPUTED' ? rawNoteText : null;
            const nextDisputeStatus = normalizedStatus === 'DISPUTED' ? 'OPEN' : 'RESOLVED';
            const nowTs = new Date();
            if (normalizedStatus === 'RECEIVED') {
                savedReceivedAt = existing?.received_at || nowTs;
            } else if (existing?.received_at) {
                savedReceivedAt = existing.received_at;
            }

            await txQuery(`
                INSERT INTO attendance (
                    ma_nv, thang, nam, cong_chuan,
                    salary_confirm_status, payout_status,
                    dispute_status, dispute_resolved_at, dispute_resolved_note,
                    dispute_reason, dispute_note, dispute_evidence_media, confirmed_at, received_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?)
                ON DUPLICATE KEY UPDATE
                    cong_chuan = VALUES(cong_chuan),
                    salary_confirm_status = VALUES(salary_confirm_status),
                    payout_status = CASE
                        WHEN VALUES(payout_status) = 'RECEIVED' OR payout_status = 'RECEIVED' OR received_at IS NOT NULL THEN 'RECEIVED'
                        WHEN payout_status = 'PAID' OR payment_status = 'PAID' THEN 'PAID'
                        ELSE VALUES(payout_status)
                    END,
                    received_at = CASE
                        WHEN VALUES(received_at) IS NOT NULL THEN COALESCE(received_at, VALUES(received_at))
                        ELSE received_at
                    END,
                    dispute_status = CASE WHEN VALUES(salary_confirm_status) = 'DISPUTED' THEN 'OPEN' WHEN dispute_status = 'OPEN' THEN 'RESOLVED' ELSE dispute_status END,
                    dispute_resolved_at = CASE WHEN VALUES(salary_confirm_status) = 'DISPUTED' THEN NULL WHEN dispute_status = 'OPEN' THEN NOW() ELSE dispute_resolved_at END,
                    dispute_resolved_note = CASE WHEN VALUES(salary_confirm_status) = 'DISPUTED' THEN NULL ELSE dispute_resolved_note END,
                    dispute_reason = CASE WHEN VALUES(salary_confirm_status) = 'DISPUTED' THEN VALUES(dispute_reason) ELSE dispute_reason END,
                    dispute_note = CASE WHEN VALUES(salary_confirm_status) = 'DISPUTED' THEN VALUES(dispute_note) ELSE dispute_note END,
                    dispute_evidence_media = CASE WHEN VALUES(salary_confirm_status) = 'DISPUTED' THEN COALESCE(VALUES(dispute_evidence_media), dispute_evidence_media) ELSE dispute_evidence_media END,
                    confirmed_at = COALESCE(confirmed_at, NOW())
            `, [
                ma_nv,
                m,
                y,
                stdDays,
                dbConfirmStatus,
                finalPayoutStatus,
                nextDisputeStatus,
                normalizedStatus === 'DISPUTED' ? null : nowTs,
                normalizedStatus !== 'DISPUTED' && existing && resolveIsOpenDispute(existing) ? 'Nhân viên đã xác nhận lại bảng lương' : null,
                cleanDisputeNote,
                cleanDisputeNote,
                normalizedStatus === 'DISPUTED' ? (validatedDisputeMedia || null) : null,
                normalizedStatus === 'RECEIVED' ? savedReceivedAt : null
            ]);

            if (normalizedStatus === 'DISPUTED') {
                await txQuery(`
                    INSERT INTO payroll_disputes (
                        ma_nv, thang, nam, dispute_reason, dispute_note, dispute_evidence_media, status
                    )
                    VALUES (?, ?, ?, ?, ?, ?, 'OPEN')
                `, [
                    ma_nv,
                    m,
                    y,
                    cleanDisputeNote,
                    cleanDisputeNote,
                    validatedDisputeMedia || null
                ]);
            } else if (existing && resolveIsOpenDispute(existing)) {
                await txQuery(`
                    UPDATE payroll_disputes
                    SET status = 'RESOLVED',
                        admin_response = COALESCE(NULLIF(admin_response, ''), ?),
                        resolved_by = COALESCE(resolved_by, ?),
                        resolved_at = COALESCE(resolved_at, NOW())
                    WHERE ma_nv = ? AND thang = ? AND nam = ? AND status = 'OPEN'
                `, ['Nhân viên đã xác nhận lại bảng lương', ma_nv, ma_nv, m, y]);
            }

            if (normalizedStatus === 'DISPUTED' && validatedDisputeMedia) {
                const mediaLifecycleService = require('../mediaLifecycleService');
                await mediaLifecycleService.bindAssetToEntity({
                    mediaRef: validatedDisputeMedia,
                    entityType: 'salary_dispute',
                    entityId: `${ma_nv}_${y}_${m}`,
                    employeeId: ma_nv,
                    txQuery
                });
            }

            if (normalizedStatus !== 'DISPUTED' && existing?.id) {
                await txQuery(
                    `UPDATE user_notifications SET is_read = 1, read_at = NOW() WHERE alert_key IN (?, ?) AND is_read = 0`,
                    [`dispute:${existing.id}`, `salary_confirm_admin_${m}_${y}_${ma_nv}`]
                ).catch((err) => {
                    logWarning('PAYROLL_NOTIF_MARK_READ', 'Failed to mark dispute notifications read', err, { ma_nv, month: m, year: y });
                });
            }

            // V73: CHỈ bắn thông báo vào chuông Admin khi nhân viên gửi KHIẾU NẠI / BÁO SAI LỆCH LƯƠNG (cắt bỏ RECEIVED / CONFIRMED)
            if (normalizedStatus === 'DISPUTED') {
                const notifTitle = `⚠️ ${empName} báo sai sót lương T${m}/${y}`;
                const notifMessage = `${empName} báo sai sót lương Tháng ${m}/${y}: "${cleanDisputeNote}"`;
                await txQuery(`
                    INSERT INTO user_notifications (
                        recipient_ma_nv, alert_key, type, category, severity,
                        title, message, ref_month, ref_year,
                        target_ma_nv, target_tab, target_subtab, target_id, is_read, read_at, created_at
                    )
                    VALUES ('ADMIN', ?, 'SALARY_DISPUTED', 'salary_dispute', 'high', ?, ?, ?, ?, ?, 'management', 'payroll', ?, 0, NULL, NOW())
                    ON DUPLICATE KEY UPDATE
                        type = VALUES(type),
                        category = VALUES(category),
                        severity = VALUES(severity),
                        title = VALUES(title),
                        message = VALUES(message),
                        target_tab = VALUES(target_tab),
                        target_subtab = VALUES(target_subtab),
                        target_id = VALUES(target_id),
                        is_read = 0,
                        read_at = NULL,
                        created_at = NOW()
                `, [
                    `salary_confirm_admin_${m}_${y}_${ma_nv}`,
                    notifTitle.slice(0, 255),
                    notifMessage.slice(0, 1000),
                    m,
                    y,
                    ma_nv,
                    `${m}-${y}`
                ]);
            }
        });
    } catch (dbErr) {
        if (uploadedDisputeMedia?.files?.length > 0) {
            await cloudinaryService.rollbackUploadedAssets(uploadedDisputeMedia.files);
        }
        throw dbErr;
    }

    await logAuditEvent({
        actor_id: ma_nv,
        actor_role: current_user ? current_user.role : 'worker',
        action: normalizedStatus === 'RECEIVED'
            ? 'SALARY_RECEIVED'
            : normalizedStatus === 'DISPUTED'
                ? 'SALARY_DISPUTED'
                : 'SALARY_CONFIRMED',
        resource: 'payroll',
        details: {
            ma_nv,
            month: m,
            year: y,
            status: normalizedStatus,
            payout_status: finalPayoutStatus,
            dispute_reason: normalizedStatus === 'DISPUTED' ? rawNoteText : undefined,
            has_evidence_media: Boolean(validatedDisputeMedia)
        }
    });

    return {
        success: true,
        salary_confirm_status: normalizedStatus === 'DISPUTED' ? 'DISPUTED' : 'CONFIRMED',
        payout_status: finalPayoutStatus,
        received_at: savedReceivedAt || null,
        received_at_vn: formatVietnamDateTime(savedReceivedAt),
        message: normalizedStatus === 'RECEIVED'
            ? `Đã xác nhận nhận đủ lương Tháng ${m}/${y}!`
            : normalizedStatus === 'CONFIRMED'
                ? `Đã xác nhận đã đọc báo cáo lương Tháng ${m}/${y}!`
                : `Đã gửi báo cáo sai lương Tháng ${m}/${y} kèm minh chứng tới Phòng Kế Toán & Ban Giám Đốc!`
    };
}

async function autoResolveSalaryDisputes({
    ma_nv = null,
    month,
    year,
    resolved_note = null,
    notifyEmployee = true,
    nextPayoutStatus = 'DRAFT',
    current_user = null,
    txQuery: externalTxQuery = null
} = {}, deps = {}) {
    const db = resolveDb(deps);
    const logAuditEvent = resolveLogAuditEvent(deps);
    const m = parseInt(month, 10);
    const y = parseInt(year, 10);
    if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y) || y < 2000 || y > 2200) {
        return { resolvedCount: 0, affectedEmployees: [] };
    }
    const cleanMaNv = ma_nv ? String(ma_nv).trim() : null;
    const cleanNote = (resolved_note && String(resolved_note).trim())
        ? String(resolved_note).trim().slice(0, 255)
        : `Phản ánh sai lệch lương/công Tháng ${m}/${y} đã được Quản trị viên kiểm tra và cập nhật.`;
    const cleanNextPayout = ['DRAFT', 'REPORT_SENT', 'CONFIRMED'].includes(String(nextPayoutStatus || '').toUpperCase())
        ? String(nextPayoutStatus).toUpperCase()
        : 'DRAFT';
    const resolvedBy = current_user ? (current_user.ma_nv || current_user.username) : 'system';

    const readRunner = externalTxQuery || db.query;
    const openRows = await readRunner(
        cleanMaNv
            ? `SELECT id, ma_nv FROM attendance WHERE ma_nv = ? AND thang = ? AND nam = ? AND (dispute_status = 'OPEN' OR salary_confirm_status = 'DISPUTED' OR payout_status = 'DISPUTED')`
            : `SELECT id, ma_nv FROM attendance WHERE thang = ? AND nam = ? AND (dispute_status = 'OPEN' OR salary_confirm_status = 'DISPUTED' OR payout_status = 'DISPUTED')`,
        cleanMaNv ? [cleanMaNv, m, y] : [m, y]
    ).catch((err) => {
        logWarning('PAYROLL_DISPUTE_OPEN_READ', 'Failed to query open salary disputes during auto-resolve', err, { ma_nv: cleanMaNv, month: m, year: y });
        return [];
    });

    if (!openRows || openRows.length === 0) {
        return { resolvedCount: 0, affectedEmployees: [] };
    }

    const runUpdates = async (txQuery) => {
        await txQuery(
            cleanMaNv
                ? `UPDATE attendance
                   SET dispute_status = 'RESOLVED',
                       dispute_resolved_at = NOW(),
                       dispute_resolved_note = ?,
                       salary_confirm_status = CASE WHEN payout_status IN ('PAID', 'RECEIVED') OR payment_status = 'PAID' OR received_at IS NOT NULL THEN 'CONFIRMED' ELSE 'PENDING' END,
                       payout_status = CASE WHEN payout_status = 'RECEIVED' OR received_at IS NOT NULL THEN 'RECEIVED' WHEN payout_status = 'PAID' OR payment_status = 'PAID' THEN 'PAID' ELSE ? END
                   WHERE ma_nv = ? AND thang = ? AND nam = ?
                     AND (dispute_status = 'OPEN' OR salary_confirm_status = 'DISPUTED' OR payout_status = 'DISPUTED')`
                : `UPDATE attendance
                   SET dispute_status = 'RESOLVED',
                       dispute_resolved_at = NOW(),
                       dispute_resolved_note = ?,
                       salary_confirm_status = CASE WHEN payout_status IN ('PAID', 'RECEIVED') OR payment_status = 'PAID' OR received_at IS NOT NULL THEN 'CONFIRMED' ELSE 'PENDING' END,
                       payout_status = CASE WHEN payout_status = 'RECEIVED' OR received_at IS NOT NULL THEN 'RECEIVED' WHEN payout_status = 'PAID' OR payment_status = 'PAID' THEN 'PAID' ELSE ? END
                   WHERE thang = ? AND nam = ?
                     AND (dispute_status = 'OPEN' OR salary_confirm_status = 'DISPUTED' OR payout_status = 'DISPUTED')`,
            cleanMaNv ? [cleanNote, cleanNextPayout, cleanMaNv, m, y] : [cleanNote, cleanNextPayout, m, y]
        );

        await txQuery(
            cleanMaNv
                ? `UPDATE payroll_disputes
                   SET status = 'RESOLVED',
                       admin_response = COALESCE(NULLIF(admin_response, ''), ?),
                       resolved_by = COALESCE(resolved_by, ?),
                       resolved_at = COALESCE(resolved_at, NOW())
                   WHERE ma_nv = ? AND thang = ? AND nam = ? AND status = 'OPEN'`
                : `UPDATE payroll_disputes
                   SET status = 'RESOLVED',
                       admin_response = COALESCE(NULLIF(admin_response, ''), ?),
                       resolved_by = COALESCE(resolved_by, ?),
                       resolved_at = COALESCE(resolved_at, NOW())
                   WHERE thang = ? AND nam = ? AND status = 'OPEN'`,
            cleanMaNv ? [cleanNote, resolvedBy, cleanMaNv, m, y] : [cleanNote, resolvedBy, m, y]
        );

        for (const row of openRows) {
            await txQuery(
                `UPDATE user_notifications SET is_read = 1, read_at = NOW() WHERE alert_key IN (?, ?) AND is_read = 0`,
                [`dispute:${row.id}`, `salary_confirm_admin_${m}_${y}_${row.ma_nv}`]
            ).catch((err) => {
                logWarning('PAYROLL_NOTIF_MARK_READ', 'Failed to mark dispute notifications read during auto-resolve', err, { ma_nv: row.ma_nv, month: m, year: y });
            });

            if (notifyEmployee) {
                const notifTitle = `✅ Đã cập nhật phản ánh lương/công T${m}/${y}`;
                const notifMsg = `Phản ánh sai lệch lương/công Tháng ${m}/${y} đã được Quản trị viên kiểm tra và cập nhật.`;
                await txQuery(`
                    INSERT INTO user_notifications (
                        recipient_ma_nv, alert_key, type, category, severity,
                        title, message, ref_month, ref_year,
                        target_ma_nv, target_tab, target_subtab, target_id, is_read, read_at, created_at
                    )
                    VALUES (?, ?, 'SALARY_DISPUTE_RESOLVED', 'salary_report', 'info', ?, ?, ?, ?, ?, 'payslip', NULL, ?, 0, NULL, NOW())
                    ON DUPLICATE KEY UPDATE
                        type = VALUES(type),
                        category = VALUES(category),
                        title = VALUES(title),
                        message = VALUES(message),
                        is_read = 0,
                        read_at = NULL,
                        created_at = NOW()
                `, [
                    row.ma_nv,
                    `salary_dispute_resolved_${m}_${y}_${row.ma_nv}`,
                    notifTitle.slice(0, 255),
                    notifMsg.slice(0, 1000),
                    m,
                    y,
                    row.ma_nv,
                    `${m}-${y}`
                ]).catch((err) => {
                    logWarning('PAYROLL_NOTIF_INSERT', 'Failed to insert dispute-resolved notification', err, { ma_nv: row.ma_nv, month: m, year: y });
                });
            }
        }
    };

    if (externalTxQuery) {
        await runUpdates(externalTxQuery);
    } else {
        await db.withTransaction(runUpdates);
    }

    if (!externalTxQuery) {
        await logAuditEvent({
            actor_id: resolvedBy,
            actor_role: current_user ? current_user.role : 'admin',
            action: 'AUTO_RESOLVE_SALARY_DISPUTES',
            resource: 'payroll',
            details: {
                month: m,
                year: y,
                ma_nv: cleanMaNv,
                resolved_count: openRows.length,
                affected_employees: openRows.map((r) => r.ma_nv),
                resolved_note: cleanNote
            }
        }).catch((err) => {
            logWarning('PAYROLL_AUDIT_LOG', 'Failed to write auto-resolve salary dispute audit log', err, { month: m, year: y, ma_nv: cleanMaNv });
        });
    }

    return {
        resolvedCount: openRows.length,
        affectedEmployees: openRows.map((r) => r.ma_nv)
    };
}

async function resolveSalaryDispute({ ma_nv, month, year, admin_response, new_status = 'RESOLVED', current_user = null }, deps = {}) {
    const db = resolveDb(deps);
    const logAuditEvent = resolveLogAuditEvent(deps);
    const cleanMaNv = String(ma_nv || '').trim();
    const actorUpper = current_user
        ? String(current_user.ma_nv || current_user.username || '').trim().toUpperCase()
        : '';
    if (actorUpper && cleanMaNv && actorUpper === cleanMaNv.toUpperCase()) {
        const error = new Error('Theo quy định kiểm soát nội bộ, bạn không thể tự xử lý khiếu nại lương của chính mình!');
        error.statusCode = 403;
        error.code = 'FORBIDDEN_SELF_PRIVILEGE_EDIT';
        throw error;
    }
    const rawInputStatus = String(new_status || 'RESOLVED').trim().toUpperCase();
    if (!['PENDING', 'CONFIRMED', 'DISPUTED', 'RESOLVED'].includes(rawInputStatus)) {
        const error = new Error('Trạng thái xác nhận lương không hợp lệ!');
        error.statusCode = 400;
        throw error;
    }
    const empRows = await db.query('SELECT ma_nv, ho_ten, role FROM employees WHERE ma_nv = ? LIMIT 1', [cleanMaNv]);
    if (!empRows || empRows.length === 0) {
        const error = new Error('Không tìm thấy nhân viên!');
        error.statusCode = 404;
        throw error;
    }
    const targetEmpName = empRows[0].ho_ten || 'nhân viên';
    if (empRows[0].role === 'admin') {
        const error = new Error('Tài khoản Quản trị viên không thuộc danh sách nhận lương!');
        error.statusCode = 400;
        throw error;
    }

    const m = parseInt(month, 10) || (new Date().getMonth() + 1);
    const y = parseInt(year, 10) || new Date().getFullYear();
    const stdDays = getMonthlyStandardWorkdays(m, y);

    const isKeepingDispute = rawInputStatus === 'DISPUTED';
    const cleanConfirmStatus = rawInputStatus === 'RESOLVED' ? 'CONFIRMED' : rawInputStatus;
    const mappedPayout = cleanConfirmStatus === 'PENDING' ? 'REPORT_SENT' : cleanConfirmStatus;
    const cleanResponse = (admin_response && String(admin_response).trim())
        ? String(admin_response).trim().slice(0, 255)
        : 'Quản trị viên đã kiểm tra và đánh dấu đã giải quyết';

    const resolvedBy = current_user ? (current_user.ma_nv || current_user.username) : 'admin';

    await db.withTransaction(async (txQuery) => {
        const existingRows = await txQuery(
            'SELECT id FROM attendance WHERE ma_nv = ? AND thang = ? AND nam = ? LIMIT 1 FOR UPDATE',
            [cleanMaNv, m, y]
        );
        const attId = existingRows && existingRows[0] ? existingRows[0].id : null;

        await txQuery(`
            INSERT INTO attendance (
                ma_nv, thang, nam, cong_chuan,
                salary_confirm_status, payout_status,
                dispute_status, dispute_resolved_at, dispute_resolved_note,
                admin_response
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
                cong_chuan = VALUES(cong_chuan),
                salary_confirm_status = CASE
                    WHEN VALUES(salary_confirm_status) != 'DISPUTED'
                         AND (payout_status IN ('PAID', 'RECEIVED') OR payment_status = 'PAID' OR received_at IS NOT NULL)
                    THEN 'CONFIRMED'
                    ELSE VALUES(salary_confirm_status)
                END,
                payout_status = CASE
                    WHEN payout_status = 'RECEIVED' OR received_at IS NOT NULL THEN 'RECEIVED'
                    WHEN payout_status = 'PAID' OR payment_status = 'PAID' THEN 'PAID'
                    ELSE VALUES(payout_status)
                END,
                dispute_status = VALUES(dispute_status),
                dispute_resolved_at = VALUES(dispute_resolved_at),
                dispute_resolved_note = VALUES(dispute_resolved_note),
                admin_response = VALUES(admin_response)
        `, [
            cleanMaNv,
            m,
            y,
            stdDays,
            cleanConfirmStatus,
            mappedPayout,
            isKeepingDispute ? 'OPEN' : 'RESOLVED',
            isKeepingDispute ? null : new Date(),
            isKeepingDispute ? null : cleanResponse,
            cleanResponse
        ]);

        if (!isKeepingDispute) {
            await txQuery(`
                UPDATE payroll_disputes
                SET status = 'RESOLVED',
                    admin_response = ?,
                    resolved_by = ?,
                    resolved_at = NOW()
                WHERE ma_nv = ? AND thang = ? AND nam = ? AND status = 'OPEN'
            `, [cleanResponse, resolvedBy, cleanMaNv, m, y]);

            if (attId) {
                await txQuery(
                    `UPDATE user_notifications SET is_read = 1, read_at = NOW() WHERE alert_key IN (?, ?) AND is_read = 0`,
                    [`dispute:${attId}`, `salary_confirm_admin_${m}_${y}_${cleanMaNv}`]
                ).catch((err) => {
                    logWarning('PAYROLL_NOTIF_MARK_READ', 'Failed to mark dispute notification read on resolve', err, { ma_nv: cleanMaNv, month: m, year: y });
                });
            }
            const notifTitle = `✅ Đã giải quyết phản ánh lương T${m}/${y}`;
            const notifMessage = `Phản ánh sai lệch lương/công Tháng ${m}/${y} đã được Quản trị viên kiểm tra và cập nhật.`;
            await txQuery(`
                INSERT INTO user_notifications (
                    recipient_ma_nv, alert_key, type, category, severity,
                    title, message, ref_month, ref_year,
                    target_ma_nv, target_tab, target_subtab, target_id, is_read, read_at, created_at
                )
                VALUES (?, ?, 'SALARY_DISPUTE_RESOLVED', 'salary_report', 'info', ?, ?, ?, ?, ?, 'payslip', NULL, ?, 0, NULL, NOW())
                ON DUPLICATE KEY UPDATE
                    type = VALUES(type),
                    category = VALUES(category),
                    title = VALUES(title),
                    message = VALUES(message),
                    is_read = 0,
                    read_at = NULL,
                    created_at = NOW()
            `, [
                cleanMaNv,
                `salary_dispute_resolved_${m}_${y}_${cleanMaNv}`,
                notifTitle.slice(0, 255),
                notifMessage.slice(0, 1000),
                m,
                y,
                cleanMaNv,
                `${m}-${y}`
            ]).catch((err) => {
                logWarning('PAYROLL_NOTIF_INSERT', 'Failed to insert salary dispute resolved notification', err, { ma_nv: cleanMaNv, month: m, year: y });
            });
        } else {
            await txQuery(`
                UPDATE payroll_disputes
                SET admin_response = ?
                WHERE ma_nv = ? AND thang = ? AND nam = ? AND status = 'OPEN'
            `, [cleanResponse, cleanMaNv, m, y]);
        }
    });

    await logAuditEvent({
        actor_id: current_user ? (current_user.ma_nv || current_user.username) : 'admin',
        actor_role: current_user ? current_user.role : 'admin',
        action: 'RESOLVE_SALARY_DISPUTE',
        resource: 'payroll',
        details: { target_ma_nv: cleanMaNv, month: m, year: y, new_status: cleanConfirmStatus, dispute_status: isKeepingDispute ? 'OPEN' : 'RESOLVED', admin_response: cleanResponse }
    });

    return {
        success: true,
        dispute_status: isKeepingDispute ? 'OPEN' : 'RESOLVED',
        salary_confirm_status: cleanConfirmStatus,
        message: isKeepingDispute
            ? `Đã gửi phản hồi xử lý cho ${targetEmpName} (Tháng ${m}/${y})!`
            : `Đã giải quyết khiếu nại lương của ${targetEmpName} (Tháng ${m}/${y})!`
    };
}

module.exports = {
    confirmOrDisputeSalary,
    autoResolveSalaryDisputes,
    resolveSalaryDispute
};
