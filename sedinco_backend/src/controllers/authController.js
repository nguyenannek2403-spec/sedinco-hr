const authService = require('../services/authService');
const { sendSuccess, sendError } = require('../utils/responseHelper');

const bankLookupRateWindow = new Map();
function checkBankLookupRateLimit(actorKey, maxPerMinute = 25) {
    const now = Date.now();
    const windowStart = now - 60000;
    if (bankLookupRateWindow.size > 500) {
        for (const [k, stamps] of bankLookupRateWindow.entries()) {
            const active = stamps.filter((t) => t > windowStart);
            if (active.length === 0) bankLookupRateWindow.delete(k);
            else bankLookupRateWindow.set(k, active);
        }
    }
    const existing = (bankLookupRateWindow.get(actorKey) || []).filter((t) => t > windowStart);
    if (existing.length >= maxPerMinute) {
        bankLookupRateWindow.set(actorKey, existing);
        return false;
    }
    existing.push(now);
    bankLookupRateWindow.set(actorKey, existing);
    return true;
}

function safeDecodeHeaderValue(rawVal) {
    if (!rawVal) return null;
    try {
        return decodeURIComponent(String(rawVal));
    } catch {
        return String(rawVal);
    }
}

class AuthController {
    async login(req, res, next) {
        try {
            const body = req.body || {};
            const identifier = body.identifier || body.phone || body.login_username || body.username || body.ma_nv;
            const { password, device_id, device_name, device_info } = body;
            const ip = req.clientIp || req.ip || (req.socket && req.socket.remoteAddress) || '127.0.0.1';
            const result = await authService.employeeLogin(identifier, password, ip, {
                device_id: device_id || req.headers['x-device-id'] || null,
                device_name: device_name || safeDecodeHeaderValue(req.headers['x-device-name']),
                device_info,
                user_agent: req.headers['user-agent'] || ''
            });
            if (!result.success) {
                const status = result.statusCode || 401;
                return res.status(status).json({ success: false, message: result.message, statusCode: status, request_id: req.id });
            }
            return res.json({
                success: true,
                device_warning: null,
                data: result.data
            });
        } catch (err) {
            next(err);
        }
    }

    async adminLogin(req, res, next) {
        try {
            const body = req.body || {};
            const { username, password, device_id, device_name, device_info } = body;
            const ip = req.clientIp || req.ip || (req.socket && req.socket.remoteAddress) || '127.0.0.1';
            const result = await authService.adminLogin(username, password, ip, {
                device_id: device_id || req.headers['x-device-id'] || null,
                device_name: device_name || safeDecodeHeaderValue(req.headers['x-device-name']),
                device_info,
                user_agent: req.headers['user-agent'] || ''
            });
            if (!result.success) {
                const status = result.statusCode || 401;
                return res.status(status).json({ success: false, message: result.message, statusCode: status, request_id: req.id });
            }
            return res.json({ success: true, data: result.data });
        } catch (err) {
            next(err);
        }
    }

    async adminRegister(req, res, next) {
        try {
            const { username, password, ho_ten } = req.body || {};
            const result = await authService.adminRegister(username, password, ho_ten, req.user);
            if (!result.success) {
                const code = result.statusCode || 400;
                return res.status(code).json({ success: false, message: result.message });
            }
            return res.json({ success: true, message: 'Tạo tài khoản quản trị thành công!' });
        } catch (err) {
            next(err);
        }
    }

    async changePassword(req, res, next) {
        try {
            const body = req.body || {};
            const targetMaNv = body.ma_nv || req.user?.ma_nv || req.user?.username;
            const oldPass = body.old_password ?? body.oldPassword;
            const newPass = body.new_password ?? body.newPassword;
            const newUsername = body.new_username ?? body.login_username ?? body.username;
            const phone = body.phone;
            const result = await authService.changePassword(targetMaNv, oldPass, newPass, req.user, {
                new_username: newUsername,
                phone
            });
            if (!result.success) {
                return res.status(result.statusCode || 400).json({ success: false, message: result.message });
            }
            return res.json({
                success: true,
                message: result.message,
                ...(result.data ? { data: result.data } : {}),
                ...(result.token ? { token: result.token } : {})
            });
        } catch (err) {
            next(err);
        }
    }

    async updateAccountCredentials(req, res, next) {
        try {
            const body = req.body || {};
            const oldPass = body.old_password ?? body.oldPassword;
            const newPass = body.new_password ?? body.newPassword;
            const newUsername = body.new_username ?? body.login_username ?? body.username;
            const phone = body.phone;
            const result = await authService.updateAccountCredentials(req.user, {
                old_password: oldPass,
                new_password: newPass,
                new_username: newUsername,
                phone
            });
            if (!result.success) {
                return res.status(result.statusCode || 400).json({ success: false, message: result.message });
            }
            return res.json({
                success: true,
                message: result.message,
                data: result.data,
                ...(result.token ? { token: result.token } : {})
            });
        } catch (err) {
            next(err);
        }
    }

    async updateTheme(req, res, next) {
        try {
            const body = req.body || {};
            const theme = body.theme_preference ?? body.theme;
            const result = await authService.updateThemePreference(req.user, theme);
            if (!result.success) {
                return res.status(result.statusCode || 400).json({ success: false, message: result.message });
            }
            return res.json({ success: true, data: result.data });
        } catch (err) {
            next(err);
        }
    }

    async updatePreferences(req, res, next) {
        try {
            const body = req.body || {};
            const theme_preference = body.theme_preference ?? body.theme;
            const font_scale = body.font_scale;
            const result = await authService.updateUserPreferences(req.user, { theme_preference, font_scale });
            if (!result.success) {
                return res.status(result.statusCode || 400).json({ success: false, message: result.message });
            }
            return res.json({ success: true, data: result.data });
        } catch (err) {
            next(err);
        }
    }

    async updateBankCard(req, res, next) {
        try {
            const result = await authService.updateBankCard(req.user, req.body || {}, {
                ip_address: req.clientIp || req.ip || ''
            });
            return res.json({
                success: true,
                message: result.message,
                data: result.data
            });
        } catch (err) {
            next(err);
        }
    }

    async lookupBankAccount(req, res, next) {
        try {
            const actorKey = String(req.user?.ma_nv || req.user?.username || req.ip || 'anon');
            if (!checkBankLookupRateLimit(actorKey)) {
                res.setHeader('Retry-After', '60');
                return res.status(429).json({
                    success: false,
                    code: '429',
                    message: 'Bạn tra cứu quá nhanh! Vui lòng đợi ít phút hoặc nhập họ tên chủ thẻ bằng tay.'
                });
            }
            const { bin, accountNumber } = req.body || {};
            const bankLookupService = require('../services/bankLookupService');
            const result = await bankLookupService.lookupBankAccount({ bin, accountNumber });
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }

    async updateSelfAvatar(req, res, next) {
        try {
            const { resolveIncomingPayloadAndFiles } = require('../utils/multipartHelper');
            const { body: incomingBody, files, uploadMeta } = await resolveIncomingPayloadAndFiles(req, {
                allowedFieldNames: ['file', 'files', 'avatar']
            });
            const rawAvatarUrl = incomingBody?.avatar_url === 'null' ? null : incomingBody?.avatar_url;
            const result = await authService.updateSelfAvatar(req.user, rawAvatarUrl, {
                stagedFiles: files,
                uploadMeta
            });
            return res.json({
                success: true,
                message: result.message,
                data: result.data
            });
        } catch (err) {
            next(err);
        }
    }

    async updateAvatar(req, res, next) {
        try {
            const { resolveIncomingPayloadAndFiles } = require('../utils/multipartHelper');
            const { body: incomingBody, files, uploadMeta } = await resolveIncomingPayloadAndFiles(req, {
                allowedFieldNames: ['file', 'files', 'avatar']
            });
            const { ma_nv, avatar_url } = incomingBody || {};
            const rawAvatarUrl = avatar_url === 'null' ? null : avatar_url;
            if (!ma_nv) {
                const result = await authService.updateSelfAvatar(req.user, rawAvatarUrl, {
                    stagedFiles: files,
                    uploadMeta
                });
                return res.json({ success: true, message: result.message, data: result.data });
            }
            const result = await authService.updateAvatar(ma_nv, rawAvatarUrl, req.user, {
                stagedFiles: files,
                uploadMeta
            });
            if (!result.success) {
                return res.status(403).json({ success: false, message: result.message });
            }
            return res.json({ success: true, data: result.data });
        } catch (err) {
            next(err);
        }
    }

    async getProfile(req, res, next) {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Chưa đăng nhập!' });
            }
            const rawHeaderName = req.headers['x-device-name'];
            let decodedHeaderName = null;
            if (rawHeaderName) {
                try {
                    decodedHeaderName = decodeURIComponent(String(rawHeaderName));
                } catch {
                    decodedHeaderName = String(rawHeaderName);
                }
            }
            const data = await authService.getProfile(req.user, {
                device_id: req.query?.device_id || req.headers['x-device-id'] || null,
                device_name: req.query?.device_name || decodedHeaderName || null,
                user_agent: req.headers['user-agent'] || '',
                ip_address: req.clientIp || req.ip || ''
            });
            return res.json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    async logout(req, res, next) {
        try {
            const body = req.body || {};
            const deviceId = body.device_id || req.headers['x-device-id'] || null;
            const authHeader = req.headers['authorization'];
            const token = authHeader && authHeader.startsWith('Bearer ')
                ? authHeader.substring(7).trim()
                : (req.headers['x-access-token'] || null);
            const result = await authService.logout(req.user, {
                device_id: deviceId,
                ip_address: req.clientIp || req.ip || '',
                token
            });
            return res.json(result);
        } catch (err) {
            next(err);
        }
    }
}

module.exports = new AuthController();
