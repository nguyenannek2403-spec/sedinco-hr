const attendanceService = require('../services/attendanceService');

class AttendanceController {
    async getAttendance(req, res, next) {
        try {
            const { month, year, page, limit } = req.query;
            const data = await attendanceService.getAttendanceMatrix(month, year, { page, limit });
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async getMyAttendance(req, res, next) {
        try {
            const { month, year } = req.query;
            const ma_nv = req.user ? req.user.ma_nv : null;
            if (!ma_nv) {
                return res.status(401).json({ success: false, message: 'Yêu cầu đăng nhập tài khoản nhân viên!' });
            }
            const data = await attendanceService.getMyAttendance(ma_nv, month, year);
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async getTodayAttendance(req, res, next) {
        try {
            const ma_nv = req.user ? req.user.ma_nv : null;
            if (!ma_nv) {
                return res.status(401).json({ success: false, message: 'Yêu cầu đăng nhập tài khoản nhân viên!' });
            }
            const data = await attendanceService.getTodayEffectiveStatus(ma_nv);
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async updateAttendance(req, res, next) {
        try {
            const { ma_nv, check_in_time, check_out_time, reason } = req.body || {};
            const { dateStr, status, hours, isDelete } = req.validatedAttendance;

            await attendanceService.updateAttendanceDaily({
                ma_nv,
                dateStr,
                status,
                hours,
                isDelete,
                check_in_time,
                check_out_time,
                reason,
                current_user: req.user
            });

            return res.json({ success: true, message: 'Cập nhật chấm công thành công!' });
        } catch (err) {
            next(err);
        }
    }

    async lockPeriod(req, res, next) {
        try {
            const { month, year, reason, locked_by, confirm_low_trust } = req.body || {};
            const user = req.user ? (req.user.ma_nv || req.user.username) : (locked_by || 'admin');
            const result = await attendanceService.lockPeriod({ 
                month, 
                year, 
                reason, 
                locked_by: user,
                confirm_low_trust: Boolean(confirm_low_trust),
                current_user: req.user 
            });
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async unlockPeriod(req, res, next) {
        try {
            const { month, year, reason, unlocked_by } = req.body || {};
            const user = req.user ? (req.user.ma_nv || req.user.username) : (unlocked_by || 'admin');
            const result = await attendanceService.unlockPeriod({ 
                month, 
                year, 
                reason, 
                unlocked_by: user,
                current_user: req.user 
            });
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async getPeriodStatus(req, res, next) {
        try {
            const { month, year } = req.query;
            const data = await attendanceService.getPeriodLockStatus(month, year, req.user || null);
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async generateQrSession(req, res, next) {
        try {
            const { branch_id, ttl_seconds } = req.body || {};
            const data = await attendanceService.generateDynamicBranchQr({
                branch_id,
                ttl_seconds,
                current_user: req.user
            });
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async precheckCheckIn(req, res, next) {
        try {
            const {
                lat,
                lng,
                zalo_location_token,
                location_token,
                zalo_access_token,
                access_token,
                work_location_type,
                work_mode,
                field_note,
                device_id,
                device_name
            } = req.body || {};
            const ip = req.clientIp || req.ip || (req.socket && req.socket.remoteAddress) || '';
            const data = await attendanceService.precheckAttendanceBranch({
                lat,
                lng,
                zalo_location_token: zalo_location_token || location_token,
                zalo_access_token: zalo_access_token || access_token,
                work_location_type: work_location_type || work_mode,
                field_note,
                device_id: device_id || req.headers['x-device-id'] || null,
                device_name: device_name || null,
                current_user: req.user,
                ip_address: ip
            });
            if (data && data.error_code === 'ZALO_LOCATION_TOKEN_EXPIRED') {
                return res.status(400).json({
                    success: false,
                    code: 'ZALO_LOCATION_TOKEN_EXPIRED',
                    message:
                        data.block_reason ||
                        'Mã định vị Zalo đã hết hạn hoặc đã được sử dụng, vui lòng bấm thử lại để lấy vị trí mới',
                    data
                });
            }
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async checkInMultiFactor(req, res, next) {
        try {
            const {
                lat,
                lng,
                location_proof_token,
                zalo_location_token,
                location_token,
                zalo_access_token,
                access_token,
                qr_token,
                client_nonce,
                attendance_mode,
                image_snapshot,
                device_id,
                device_info,
                device_name,
                is_fake_gps,
                is_fake_device,
                gps_accuracy,
                work_location_type,
                work_mode,
                field_note,
                shift_type,
                action_type,
                check_type
            } = req.body || {};
            // Chỉ sử dụng IP đã được app middleware chuẩn hóa (tuân thủ TRUST_PROXY)
            const ip = req.clientIp || req.ip || (req.socket && req.socket.remoteAddress) || '';
            const result = await attendanceService.checkInMultiFactor({
                lat,
                lng,
                location_proof_token,
                zalo_location_token: zalo_location_token || location_token,
                zalo_access_token: zalo_access_token || access_token,
                qr_token,
                client_nonce,
                attendance_mode,
                image_snapshot,
                device_id,
                device_info,
                device_name,
                user_agent: req.headers['user-agent'] || '',
                is_fake_gps,
                is_fake_device,
                gps_accuracy,
                work_location_type: work_location_type || work_mode,
                field_note,
                shift_type,
                action_type: action_type || check_type || 'IN',
                current_user: req.user,
                ip_address: ip
            });
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async checkOutMultiFactor(req, res, next) {
        try {
            const {
                lat,
                lng,
                location_proof_token,
                zalo_location_token,
                location_token,
                zalo_access_token,
                access_token,
                qr_token,
                client_nonce,
                attendance_mode,
                image_snapshot,
                device_id,
                device_info,
                device_name,
                is_fake_gps,
                is_fake_device,
                gps_accuracy,
                work_location_type,
                work_mode,
                field_note,
                shift_type
            } = req.body || {};
            const ip = req.clientIp || req.ip || (req.socket && req.socket.remoteAddress) || '';
            const result = await attendanceService.checkInMultiFactor({
                lat,
                lng,
                location_proof_token,
                zalo_location_token: zalo_location_token || location_token,
                zalo_access_token: zalo_access_token || access_token,
                qr_token,
                client_nonce,
                attendance_mode,
                image_snapshot,
                device_id,
                device_info,
                device_name,
                user_agent: req.headers['user-agent'] || '',
                is_fake_gps,
                is_fake_device,
                gps_accuracy,
                work_location_type: work_location_type || work_mode,
                field_note,
                shift_type,
                action_type: 'OUT',
                current_user: req.user,
                ip_address: ip
            });
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async getSuspiciousLogs(req, res, next) {
        try {
            const limit = parseInt(req.query.limit, 10) || 100;
            const data = await attendanceService.getSuspiciousLogs(limit);
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async getAttendanceImage(req, res, next) {
        try {
            const logId = parseInt(req.params.id, 10);
            const image = await attendanceService.getAttendanceImageById(logId);
            if (!image) {
                return res.status(404).json({ success: false, message: 'Không tìm thấy ảnh chụp chấm công của bản ghi này!' });
            }
            return res.json({ success: true, data: { image } });
        } catch (err) {
            next(err);
        }
    }

    async getAttendanceStats(req, res, next) {
        try {
            const { date } = req.query;
            const data = await attendanceService.getAttendanceStats(date);
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }
}

module.exports = new AttendanceController();
