const requestService = require('../services/requestService');
const { getVietnamDateParts } = require('../utils/timeHelper');

class RequestController {
    async getRequests(req, res, next) {
        try {
            const { page, limit } = req.query;
            const data = await requestService.getAllRequests({ page, limit });
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async getRequestsGroupedByEmployee(req, res, next) {
        try {
            const data = await requestService.getRequestsGroupedByEmployee();
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async getMyRequests(req, res, next) {
        try {
            const employee_id = req.user ? req.user.ma_nv : null;
            if (!employee_id) {
                return res.status(401).json({ success: false, message: 'Yêu cầu đăng nhập tài khoản nhân viên!' });
            }
            const { page, limit } = req.query;
            const data = await requestService.getMyRequests(employee_id, { page, limit });
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async getLeaveBalance(req, res, next) {
        try {
            const targetId = (req.user && req.user.role !== 'worker' && req.query.ma_nv)
                ? req.query.ma_nv
                : (req.user ? req.user.ma_nv : null);
            if (!targetId) {
                return res.status(401).json({ success: false, message: 'Yêu cầu đăng nhập tài khoản nhân viên!' });
            }
            const vnNow = getVietnamDateParts(new Date());
            const year = parseInt(req.query.year, 10) || vnNow.year;
            const month = parseInt(req.query.month, 10) || vnNow.month;
            const data = await requestService.getLeaveBalance(targetId, year, month);
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async createRequest(req, res, next) {
        try {
            const { resolveIncomingPayloadAndFiles } = require('../utils/multipartHelper');
            const { body: incomingBody, files, uploadMeta } = await resolveIncomingPayloadAndFiles(req, {
                allowedFieldNames: ['file', 'files', 'evidence', 'attachment']
            });
            const {
                employee_id,
                request_type,
                type,
                start_datetime,
                end_datetime,
                shift_scope,
                request_date,
                from_date,
                to_date,
                start_date,
                end_date,
                date,
                reason,
                advance_amount,
                correction_mode,
                check_in_time,
                check_out_time,
                start_time,
                end_time,
                ot_hours,
                evidence_image,
                media_category,
                category
            } = incomingBody || {};
            const result = await requestService.createRequest({
                employee_id: employee_id || (req.user ? req.user.ma_nv : null),
                request_type: request_type || type,
                start_datetime,
                end_datetime,
                shift_scope,
                request_date: request_date || date,
                from_date: from_date || start_date || date,
                to_date: to_date || end_date,
                reason,
                advance_amount,
                correction_mode,
                check_in_time: check_in_time || start_time,
                check_out_time: check_out_time || end_time,
                ot_hours,
                evidence_image,
                stagedFiles: files,
                media_category: media_category || category || null,
                uploadMeta,
                current_user: req.user
            });
            return res.status(201).json({ success: true, message: 'Tạo đơn thành công!', data: result.data });
        } catch (err) {
            next(err);
        }
    }

    async updateRequestStatus(req, res, next) {
        try {
            const { status, reject_reason, reason } = req.body || {};
            const reqId = req.params.id;
            const rejectReason = status === 'rejected' ? (reject_reason ?? reason ?? null) : null;
            await requestService.updateRequestStatus(reqId, status, req.user, rejectReason);
            return res.json({ success: true, message: 'Cập nhật trạng thái đơn thành công!' });
        } catch (err) {
            next(err);
        }
    }

    async batchApproveRequests(req, res, next) {
        try {
            const { request_ids } = req.body || {};
            const result = await requestService.batchApproveRequests({
                request_ids,
                current_user: req.user
            });
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async cancelRequest(req, res, next) {
        try {
            const reqId = req.params.id;
            const result = await requestService.cancelRequest(reqId, req.user);
            return res.json({ success: true, message: result.message || 'Hủy đơn thành công!' });
        } catch (err) {
            next(err);
        }
    }

    async createOtPreRegistration(req, res, next) {
        try {
            const { employee_id, work_date, expected_hours, reason } = req.body || {};
            const result = await requestService.createOtPreRegistration({
                employee_id,
                work_date,
                expected_hours,
                reason,
                current_user: req.user
            });
            return res.status(201).json(result);
        } catch (err) {
            next(err);
        }
    }

    async getOtRegistrations(req, res, next) {
        try {
            const { month, year } = req.query;
            const data = await requestService.getOtRegistrations(month, year);
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async updateOtRegistrationStatus(req, res, next) {
        try {
            const { status } = req.body || {};
            const { id } = req.params;
            const result = await requestService.updateOtRegistrationStatus(id, status, req.user);
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }
}

module.exports = new RequestController();
