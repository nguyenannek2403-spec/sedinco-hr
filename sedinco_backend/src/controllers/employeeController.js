const employeeService = require('../services/employeeService');

class EmployeeController {
    async getEmployees(req, res, next) {
        try {
            const { page, limit } = req.query;
            const data = await employeeService.getAllEmployees({ page, limit });
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async getEmployeeById(req, res, next) {
        try {
            const data = await employeeService.getEmployeeById(req.params.id);
            if (!data) {
                return res.status(404).json({ success: false, message: 'Không tìm thấy nhân viên!' });
            }
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async createEmployee(req, res, next) {
        try {
            const result = await employeeService.createEmployee(req.body || {}, req.user);
            return res.status(201).json({ 
                success: true, 
                message: 'Tạo hồ sơ nhân viên thành công!',
                ma_nv: result.ma_nv,
                login_username: result.login_username,
                phone: result.phone,
                ...(result.one_time_password ? { one_time_password: result.one_time_password } : {})
            });
        } catch (err) {
            next(err);
        }
    }

    async updateEmployee(req, res, next) {
        try {
            const { resolveIncomingPayloadAndFiles, parseFormBoolean, parseFormJson } = require('../utils/multipartHelper');
            const { isMultipart, body: incomingBody, files, uploadMeta } = await resolveIncomingPayloadAndFiles(req, {
                allowedFieldNames: ['file', 'files', 'avatar', 'documents']
            });
            const payload = incomingBody && typeof incomingBody === 'object' ? { ...incomingBody } : {};
            if (isMultipart) {
                if (payload.has_insurance !== undefined) payload.has_insurance = parseFormBoolean(payload.has_insurance, true);
                if (payload.keep_logs !== undefined) payload.keep_logs = parseFormBoolean(payload.keep_logs, false);
                if (payload.is_locked !== undefined) payload.is_locked = parseFormBoolean(payload.is_locked, false);
                if (typeof payload.custom_allowances === 'string') {
                    payload.custom_allowances = parseFormJson(payload.custom_allowances, []);
                }
                if (payload.avatar_url === 'null') payload.avatar_url = null;
            }
            const avatarFiles = files.filter((f) => ['file', 'avatar'].includes(f.fieldname));
            const documentFiles = files.filter((f) => ['files', 'documents'].includes(f.fieldname));
            const result = await employeeService.updateEmployee(req.params.id, payload, req.user, {
                stagedAvatarFiles: avatarFiles,
                stagedDocumentFiles: documentFiles,
                uploadMeta
            });
            return res.json({
                success: true,
                message: 'Cập nhật thông tin nhân viên thành công!',
                ...(result?.data ? { data: result.data } : {})
            });
        } catch (err) {
            next(err);
        }
    }

    async uploadEmployeeDocuments(req, res, next) {
        try {
            const { resolveIncomingPayloadAndFiles } = require('../utils/multipartHelper');
            const { files, uploadMeta } = await resolveIncomingPayloadAndFiles(req, {
                allowedFieldNames: ['file', 'files', 'documents']
            });
            const result = await employeeService.uploadEmployeeDocuments(req.params.ma_nv, files, req.user, uploadMeta);
            return res.status(201).json({
                success: true,
                message: `Đã lưu ${result.count} giấy tờ vào hồ sơ nhân viên an toàn!`,
                data: result
            });
        } catch (err) {
            next(err);
        }
    }

    async updateEmployeeRole(req, res, next) {
        try {
            const { role } = req.body || {};
            await employeeService.updateEmployeeRole(req.params.ma_nv, role, req.user);
            return res.json({ success: true, message: 'Cập nhật phân quyền nhân viên thành công!' });
        } catch (err) {
            next(err);
        }
    }

    async updateEmployeeShift(req, res, next) {
        try {
            const { shift_type, annual_leave_quota, custom_start_time, custom_end_time } = req.body || {};
            const result = await employeeService.updateEmployeeShift(
                req.params.ma_nv,
                { shift_type, annual_leave_quota, custom_start_time, custom_end_time },
                req.user
            );
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async updateEmployeeStatus(req, res, next) {
        try {
            const ma_nv = req.params.ma_nv || req.params.id;
            const { status, is_locked } = req.body || {};
            await employeeService.updateEmployeeStatus(ma_nv, { status, is_locked }, req.user);
            return res.json({ success: true, message: 'Cập nhật trạng thái tài khoản thành công!' });
        } catch (err) {
            next(err);
        }
    }

    async deleteEmployee(req, res, next) {
        try {
            await employeeService.deleteEmployee(req.params.id, req.user);
            return res.json({ success: true, message: 'Xóa nhân viên thành công!' });
        } catch (err) {
            next(err);
        }
    }

    async requestDeviceChange(req, res, next) {
        try {
            const { new_device_id, device_name, reason } = req.body || {};
            const ma_nv = req.user ? req.user.ma_nv : null;
            if (!ma_nv) {
                return res.status(401).json({ success: false, message: 'Yêu cầu đăng nhập tài khoản nhân viên!' });
            }
            const result = await employeeService.requestDeviceChange(
                ma_nv,
                { new_device_id, device_name, reason },
                req.user,
                req.headers['user-agent'] || ''
            );
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async resolveDevices(req, res, next) {
        try {
            const { ma_nv } = req.params;
            const { target_device_id, target_device_name, action } = req.body || {};
            const result = await employeeService.resolveEmployeeDevices(
                ma_nv,
                { target_device_id, target_device_name, action },
                req.user
            );
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async getPendingDeviceChanges(req, res, next) {
        try {
            const data = await employeeService.getPendingDeviceChanges();
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async approveDeviceChange(req, res, next) {
        try {
            const ma_nv = req.params.ma_nv || req.params.id || req.body?.ma_nv || req.body?.employee_id;
            const result = await employeeService.approveDeviceChange(ma_nv, req.user);
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async rejectDeviceChange(req, res, next) {
        try {
            const ma_nv = req.params.ma_nv || req.params.id || req.body?.ma_nv || req.body?.employee_id;
            const result = await employeeService.rejectDeviceChange(ma_nv, req.user);
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async setDeviceBindingMode(req, res, next) {
        try {
            const { ma_nv } = req.params;
            const { mode } = req.body || {};
            const result = await employeeService.setDeviceBindingMode(ma_nv, mode, req.user);
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async getDeviceHistory(req, res, next) {
        try {
            const targetId = req.params.id || req.params.ma_nv;
            const data = await employeeService.getEmployeeDeviceHistory(targetId);
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async resetUserDevices(req, res, next) {
        try {
            const targetId = req.params.userId || req.params.id || req.params.ma_nv;
            const result = await employeeService.resetUserDevices(targetId, req.user);
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async resetAllDevices(req, res, next) {
        try {
            const currentDeviceId = req.body?.device_id || req.headers['x-device-id'] || null;
            const result = await employeeService.resetAllDevices(req.user, currentDeviceId);
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async stagedForcePasswordChange(req, res, next) {
        try {
            const { role, chuc_danh, ma_nv_list, limit, offset, dry_run } = req.body || {};
            const result = await employeeService.stagedForcePasswordChange({
                role,
                chuc_danh,
                ma_nv_list,
                limit,
                offset,
                dry_run,
                current_user: req.user
            });
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }
}

module.exports = new EmployeeController();
