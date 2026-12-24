const express = require('express');
const router = express.Router();
const requestController = require('../controllers/requestController');
const { idempotencyMiddleware } = require('../middlewares/idempotencyMiddleware');
const { validateRequest } = require('../middlewares/schemaValidator');
const {
    getRequestsSchema,
    getLeaveBalanceSchema,
    getOtRegistrationsSchema,
    requestIdParamSchema,
    createRequestSchema,
    createOtPreRegisterSchema,
    batchApproveRequestsSchema,
    updateRequestStatusSchema,
    updateOtStatusSchema
} = require('../validators/coreSchemas');
const { 
    authenticateToken, 
    requireAuth, 
    requirePermission 
} = require('../middlewares/authMiddleware');

// 1. Xem đơn cá nhân & Quỹ phép năm cá nhân (Công nhân, Kế toán, Admin)
router.get('/leave-balance', authenticateToken, requireAuth, validateRequest(getLeaveBalanceSchema), (req, res, next) => requestController.getLeaveBalance(req, res, next));
router.get('/me', authenticateToken, requireAuth, validateRequest(getRequestsSchema), (req, res, next) => requestController.getMyRequests(req, res, next));
router.get('/my', authenticateToken, requireAuth, validateRequest(getRequestsSchema), (req, res, next) => requestController.getMyRequests(req, res, next));

// 2. Xem toàn bộ đơn từ công ty (Yêu cầu permission: leave_view_all)
router.get('/', authenticateToken, requirePermission('leave_view_all'), validateRequest(getRequestsSchema), (req, res, next) => requestController.getRequests(req, res, next));
router.get('/all', authenticateToken, requirePermission('leave_view_all'), validateRequest(getRequestsSchema), (req, res, next) => requestController.getRequests(req, res, next));
router.get('/by-employees', authenticateToken, requirePermission('leave_view_all'), (req, res, next) => requestController.getRequestsGroupedByEmployee(req, res, next));

// 3. Tạo đơn từ mới (Yêu cầu đăng nhập, công nhân chỉ tạo đơn cho chính mình)
router.post('/', authenticateToken, requireAuth, validateRequest(createRequestSchema), idempotencyMiddleware(), (req, res, next) => requestController.createRequest(req, res, next));

// 4. Đăng ký làm thêm giờ duyệt trước (Pre-Approval OT)
router.post('/ot-pre-register', authenticateToken, requireAuth, validateRequest(createOtPreRegisterSchema), idempotencyMiddleware(), (req, res, next) => requestController.createOtPreRegistration(req, res, next));
router.get('/ot-registrations', authenticateToken, requirePermission('leave_view_all'), validateRequest(getOtRegistrationsSchema), (req, res, next) => requestController.getOtRegistrations(req, res, next));
router.put('/ot-registrations/:id', authenticateToken, requirePermission('leave_approve'), validateRequest(updateOtStatusSchema), idempotencyMiddleware(), (req, res, next) => requestController.updateOtRegistrationStatus(req, res, next));

// 5. Phê duyệt hoặc từ chối đơn từ (Yêu cầu permission: leave_approve, cấm tự phê duyệt)
router.post('/batch-approve', authenticateToken, requirePermission('leave_approve'), validateRequest(batchApproveRequestsSchema), idempotencyMiddleware(), (req, res, next) => requestController.batchApproveRequests(req, res, next));
router.put('/:id', authenticateToken, requirePermission('leave_approve'), validateRequest(updateRequestStatusSchema), idempotencyMiddleware(), (req, res, next) => requestController.updateRequestStatus(req, res, next));

// 6. Hủy đơn từ (Yêu cầu đăng nhập, chỉ hủy đơn pending của chính mình hoặc Admin)
router.put('/:id/cancel', authenticateToken, requireAuth, validateRequest(requestIdParamSchema), (req, res, next) => requestController.cancelRequest(req, res, next));
router.delete('/:id', authenticateToken, requireAuth, validateRequest(requestIdParamSchema), (req, res, next) => requestController.cancelRequest(req, res, next));

module.exports = router;
