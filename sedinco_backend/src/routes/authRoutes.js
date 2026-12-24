const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const { authenticateToken, requireAuth, requireRole } = require('../middlewares/authMiddleware');
const { createRateLimiter } = require('../middlewares/rateLimitMiddleware');

const changePasswordLimiter = createRateLimiter({ scope: 'change_password', windowSeconds: 60, maxRequests: 20 });

// Public & Protected auth endpoints (Xác thực nội bộ duy nhất bằng Tài khoản / SĐT / Mã NV + Mật khẩu)
router.post('/login', (req, res, next) => authController.login(req, res, next));
router.post('/auth/login', (req, res, next) => authController.login(req, res, next));
router.post('/logout', authenticateToken, requireAuth, (req, res, next) => authController.logout(req, res, next));
router.post('/auth/logout', authenticateToken, requireAuth, (req, res, next) => authController.logout(req, res, next));
router.post('/admin/login', (req, res, next) => authController.adminLogin(req, res, next));
router.post('/admin/register', authenticateToken, requireAuth, requireRole('admin'), (req, res, next) => authController.adminRegister(req, res, next));

// Protected endpoints
router.get('/me', authenticateToken, requireAuth, (req, res, next) => authController.getProfile(req, res, next));
router.get('/auth/me', authenticateToken, requireAuth, (req, res, next) => authController.getProfile(req, res, next));
router.get('/profile', authenticateToken, requireAuth, (req, res, next) => authController.getProfile(req, res, next));
router.post('/change-password', authenticateToken, requireAuth, changePasswordLimiter, (req, res, next) => authController.changePassword(req, res, next));
router.post('/auth/change-password', authenticateToken, requireAuth, changePasswordLimiter, (req, res, next) => authController.changePassword(req, res, next));
router.put('/account/credentials', authenticateToken, requireAuth, (req, res, next) => authController.updateAccountCredentials(req, res, next));
router.put('/account/theme', authenticateToken, requireAuth, (req, res, next) => authController.updateTheme(req, res, next));
router.put('/account/preferences', authenticateToken, requireAuth, (req, res, next) => authController.updatePreferences(req, res, next));
router.put('/account/bank-card', authenticateToken, requireAuth, (req, res, next) => authController.updateBankCard(req, res, next));
router.post('/account/lookup-bank', authenticateToken, requireAuth, (req, res, next) => authController.lookupBankAccount(req, res, next));
router.put('/account/avatar', authenticateToken, requireAuth, (req, res, next) => authController.updateSelfAvatar(req, res, next));
router.post('/update-avatar', authenticateToken, requireAuth, (req, res, next) => authController.updateAvatar(req, res, next));

module.exports = router;
