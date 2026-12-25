const payrollService = require('../services/payrollService');
const { getAccountantPermissions } = require('../middlewares/authMiddleware');
const { getVietnamDateParts } = require('../utils/timeHelper');
const { logWarning } = require('../utils/structuredLogger');

class PayrollController {
    async getPayroll(req, res, next) {
        try {
            const { month, year, page, limit } = req.query;
            const data = await payrollService.calculateMonthlyPayroll(month, year, { page, limit });
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async getMyPayroll(req, res, next) {
        try {
            const { month, year } = req.query;
            const ma_nv = req.user ? req.user.ma_nv : null;
            if (!ma_nv) {
                return res.status(401).json({ success: false, message: 'Yêu cầu đăng nhập tài khoản nhân viên!' });
            }
            const data = await payrollService.getMyPayroll(ma_nv, month, year);
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async getEmployeePayrollDetail(req, res, next) {
        try {
            const { ma_nv } = req.params;
            const { month, year } = req.query;
            const data = await payrollService.getEmployeePayrollDetail(ma_nv, month, year);
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async getSlip(req, res, next) {
        try {
            const { month, year, ma_nv } = req.query;
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Yêu cầu đăng nhập!' });
            }
            const targetCode = ma_nv ? String(ma_nv).trim() : '';
            const userCode = String(req.user.ma_nv || '').trim();
            if (targetCode && targetCode.toLowerCase() !== userCode.toLowerCase()) {
                const userRole = req.user.role === 'employee' ? 'worker' : req.user.role;
                let canViewAll = userRole === 'admin';
                if (!canViewAll && userRole === 'accountant') {
                    const perms = await getAccountantPermissions();
                    canViewAll = Boolean(perms && (perms.payroll_view_all === true || perms.payroll_view_all === 1));
                }
                if (!canViewAll) {
                    return res.status(403).json({
                        success: false,
                        code: 'FORBIDDEN',
                        message: 'Bạn không có quyền xem phiếu lương của nhân viên khác!'
                    });
                }
                const data = await payrollService.getEmployeePayrollDetail(targetCode, month, year);
                return res.json({ success: true, data });
            }
            if (req.user.role === 'admin' && !targetCode) {
                return res.status(400).json({
                    success: false,
                    message: 'Vui lòng truyền tham số ma_nv để xem phiếu lương nhân viên!'
                });
            }
            const data = await payrollService.getMyPayroll(req.user.ma_nv, month, year);
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async calculatePayroll(req, res, next) {
        try {
            const month = req.body?.month || req.query?.month;
            const year = req.body?.year || req.query?.year;
            const vnNow = getVietnamDateParts();
            const m = parseInt(month, 10) || vnNow.month;
            const y = parseInt(year, 10) || vnNow.year;
            const attendanceService = require('../services/attendanceService');
            const isLocked = await attendanceService.isPeriodLocked(m, y);
            if (isLocked) {
                const err = new Error(`Kỳ công Tháng ${m}/${y} đã bị KHÓA SỔ. Không thể tính toán lại bảng lương!`);
                err.statusCode = 400;
                err.code = 'PERIOD_LOCKED';
                throw err;
            }
            await attendanceService.ensureAccountantAutoAttendanceForPeriod(m, y).catch((err) => {
                logWarning('PAYROLL_CALCULATE_PRE_STEP', 'Failed to ensure accountant auto attendance before payroll calculation', err, { month: m, year: y });
            });
            await attendanceService.ensurePastUnclosedCheckinsSettled(m, y).catch((err) => {
                logWarning('PAYROLL_CALCULATE_PRE_STEP', 'Failed to settle past unclosed check-ins before payroll calculation', err, { month: m, year: y });
            });
            await payrollService.autoResolveSalaryDisputes({
                month: m,
                year: y,
                resolved_note: `Quản trị viên / Kế toán đã tính toán lại bảng lương Tháng ${m}/${y}`,
                current_user: req.user
            }).catch((err) => {
                logWarning('PAYROLL_CALCULATE_PRE_STEP', 'Failed to auto-resolve salary disputes before payroll calculation', err, { month: m, year: y });
            });
            const data = await payrollService.calculateMonthlyPayroll(m, y, { exportAll: true });
            return res.json({ success: true, message: 'Tính toán bảng lương thành công!', data });
        } catch (err) {
            next(err);
        }
    }

    async confirmOrDisputeSalary(req, res, next) {
        try {
            const ma_nv = req.user ? req.user.ma_nv : null;
            if (!ma_nv) {
                return res.status(401).json({ success: false, message: 'Yêu cầu đăng nhập tài khoản nhân viên!' });
            }
            const { resolveIncomingPayloadAndFiles } = require('../utils/multipartHelper');
            const { body: incomingBody, files, uploadMeta } = await resolveIncomingPayloadAndFiles(req, {
                allowedFieldNames: ['file', 'files', 'evidence', 'attachment']
            });
            const { month, year, status, action, note, dispute_reason, dispute_evidence_media } = incomingBody || {};
            const result = await payrollService.confirmOrDisputeSalary({
                ma_nv,
                month,
                year,
                status,
                action,
                note,
                dispute_reason,
                dispute_evidence_media,
                stagedFiles: files,
                uploadMeta,
                current_user: req.user
            });
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async resolveSalaryDispute(req, res, next) {
        try {
            const { ma_nv, month, year, admin_response, new_status, status } = req.body || {};
            const resolvedStatus = new_status || status || 'CONFIRMED';
            const result = await payrollService.resolveSalaryDispute({
                ma_nv,
                month,
                year,
                admin_response,
                new_status: resolvedStatus,
                current_user: req.user
            });
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async adjustSalary(req, res, next) {
        try {
            const {
                ma_nv,
                month,
                year,
                bonus_amount,
                penalty_amount,
                advance_deduction,
                adjustment_note
            } = req.body || {};
            const result = await payrollService.adjustSalary({
                ma_nv,
                month,
                year,
                bonus_amount,
                penalty_amount,
                advance_deduction,
                adjustment_note,
                current_user: req.user
            });
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async sendSalaryReport(req, res, next) {
        try {
            const { month, year, ma_nv, send_all } = req.body || {};
            const result = await payrollService.sendSalaryReport({
                month,
                year,
                ma_nv,
                send_all: Boolean(send_all),
                current_user: req.user
            });
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async markPaid(req, res, next) {
        try {
            const ma_nv = req.body?.ma_nv || req.params?.ma_nv;
            const { month, year, transfer_note } = req.body || {};
            const result = await payrollService.updateEmployeePaymentStatus({
                ma_nv,
                month,
                year,
                status: 'PAID',
                transfer_note,
                current_user: req.user
            });
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async createPostLockAdjustment(req, res, next) {
        try {
            const result = await payrollService.createPostLockAdjustment({
                ...(req.body || {}),
                current_user: req.user
            });
            return res.status(201).json(result);
        } catch (err) {
            next(err);
        }
    }

    async updateEmployeePaymentStatus(req, res, next) {
        try {
            const ma_nv = req.body?.ma_nv || req.params?.ma_nv;
            const { month, year, status, transfer_note } = req.body || {};
            const result = await payrollService.updateEmployeePaymentStatus({
                ma_nv,
                month,
                year,
                status: status || 'PAID',
                transfer_note,
                current_user: req.user
            });
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }
}

module.exports = new PayrollController();
