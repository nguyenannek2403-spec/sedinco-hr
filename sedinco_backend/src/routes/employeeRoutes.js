const express = require('express');
const router = express.Router();
const employeeController = require('../controllers/employeeController');
const permissionController = require('../controllers/permissionController');
const { 
    authenticateToken, 
    requireAuth,
    requirePermission, 
    requireRole 
} = require('../middlewares/authMiddleware');
const { createRateLimiter } = require('../middlewares/rateLimitMiddleware');
const { validateRequest } = require('../middlewares/schemaValidator');
const {
    getEmployeesSchema,
    employeeIdParamSchema,
    employeeMaNvParamSchema,
    createEmployeeSchema,
    updateEmployeeSchema,
    updateEmployeeRoleSchema,
    updateEmployeeShiftSchema,
    updateEmployeeStatusSchema,
    requestDeviceChangeSchema,
    approveOrRejectDeviceSchema,
    deviceBindingModeSchema,
    resolveDevicesSchema,
    stagedForcePasswordSchema,
    updateAccountantPermissionsSchema
} = require('../validators/coreSchemas');

const employeeWriteLimiter = createRateLimiter({ scope: 'employee_write', windowSeconds: 60, maxRequests: 60 });

// 1. Xem danh sách nhân viên (Yêu cầu permission: employee_view)
router.get('/', authenticateToken, requirePermission('employee_view'), validateRequest(getEmployeesSchema), (req, res, next) => employeeController.getEmployees(req, res, next));

// 1.1 Danh sách yêu cầu đổi thiết bị chờ duyệt (Chỉ Admin)
router.get('/pending-device-changes', authenticateToken, requireRole(['admin']), (req, res, next) => employeeController.getPendingDeviceChanges(req, res, next));
router.get('/pending-device-requests', authenticateToken, requireRole(['admin']), (req, res, next) => employeeController.getPendingDeviceChanges(req, res, next));

// 1.2 Yêu cầu đổi thiết bị (Dành cho Worker)
router.post('/request-device-change', authenticateToken, requireAuth, validateRequest(requestDeviceChangeSchema), (req, res, next) => employeeController.requestDeviceChange(req, res, next));

// 1.4 Phê duyệt đổi thiết bị (hỗ trợ cả param trong body lẫn URL path)
router.post('/approve-device-change', authenticateToken, requireRole(['admin']), validateRequest(approveOrRejectDeviceSchema), (req, res, next) => employeeController.approveDeviceChange(req, res, next));
router.post('/reject-device-change', authenticateToken, requireRole(['admin']), validateRequest(approveOrRejectDeviceSchema), (req, res, next) => employeeController.rejectDeviceChange(req, res, next));

// 1.5 Phân quyền kế toán (Endpoint 38 & 39 trong DOCS/PROJECT.MD)
router.get('/:id/permissions', authenticateToken, requireRole(['admin', 'accountant']), validateRequest(employeeIdParamSchema), (req, res, next) => permissionController.getAccountantPermissions(req, res, next));
router.put('/:id/permissions', authenticateToken, requireRole(['admin']), validateRequest(updateAccountantPermissionsSchema), (req, res, next) => permissionController.updateAccountantPermissions(req, res, next));

// 2. Xem chi tiết một nhân viên (Yêu cầu permission: employee_view)
router.get('/:id', authenticateToken, requirePermission('employee_view'), validateRequest(employeeIdParamSchema), (req, res, next) => employeeController.getEmployeeById(req, res, next));

// 3. Thêm mới nhân sự (Yêu cầu permission: employee_create)
router.post('/', authenticateToken, requirePermission('employee_create'), employeeWriteLimiter, validateRequest(createEmployeeSchema), (req, res, next) => employeeController.createEmployee(req, res, next));

// 4. Thay đổi phân quyền vai trò Role (Chỉ Quản trị viên - Admin)
router.put('/:ma_nv/role', authenticateToken, requireRole(['admin']), employeeWriteLimiter, validateRequest(updateEmployeeRoleSchema), (req, res, next) => employeeController.updateEmployeeRole(req, res, next));
router.put('/:ma_nv/shift', authenticateToken, requirePermission('shift_manage'), validateRequest(updateEmployeeShiftSchema), (req, res, next) => employeeController.updateEmployeeShift(req, res, next));

// 4.1 Phê duyệt đổi thiết bị cho nhân viên (Chỉ Admin)
router.put('/:ma_nv/approve-device-change', authenticateToken, requireRole(['admin']), validateRequest(employeeMaNvParamSchema), (req, res, next) => employeeController.approveDeviceChange(req, res, next));
router.post('/:ma_nv/approve-device-change', authenticateToken, requireRole(['admin']), validateRequest(employeeMaNvParamSchema), (req, res, next) => employeeController.approveDeviceChange(req, res, next));
router.post('/:ma_nv/approve-device', authenticateToken, requireRole(['admin']), validateRequest(employeeMaNvParamSchema), (req, res, next) => employeeController.approveDeviceChange(req, res, next));

// 4.2 Từ chối yêu cầu đổi thiết bị (Chỉ Admin)
router.put('/:ma_nv/reject-device-change', authenticateToken, requireRole(['admin']), validateRequest(employeeMaNvParamSchema), (req, res, next) => employeeController.rejectDeviceChange(req, res, next));
router.post('/:ma_nv/reject-device-change', authenticateToken, requireRole(['admin']), validateRequest(employeeMaNvParamSchema), (req, res, next) => employeeController.rejectDeviceChange(req, res, next));
router.post('/:ma_nv/reject-device', authenticateToken, requireRole(['admin']), validateRequest(employeeMaNvParamSchema), (req, res, next) => employeeController.rejectDeviceChange(req, res, next));

// 4.3 Lịch sử phiên thiết bị kiểu Facebook & Admin Reset thiết bị V73 (Chỉ Admin)
router.get('/:id/device-history', authenticateToken, requireRole(['admin']), validateRequest(employeeIdParamSchema), (req, res, next) => employeeController.getDeviceHistory(req, res, next));
router.put('/:ma_nv/device-binding-mode', authenticateToken, requireRole(['admin']), validateRequest(deviceBindingModeSchema), (req, res, next) => employeeController.setDeviceBindingMode(req, res, next));
router.post('/:ma_nv/resolve-devices', authenticateToken, requireRole(['admin']), validateRequest(resolveDevicesSchema), (req, res, next) => employeeController.resolveDevices(req, res, next));

// 5. Khóa hoặc kích hoạt lại tài khoản nhân viên (Yêu cầu permission: employee_status_manage)
router.put('/:ma_nv/status', authenticateToken, requirePermission('employee_status_manage'), employeeWriteLimiter, validateRequest(updateEmployeeStatusSchema), (req, res, next) => employeeController.updateEmployeeStatus(req, res, next));
router.post('/:id/toggle-lock', authenticateToken, requirePermission('employee_status_manage'), employeeWriteLimiter, validateRequest(updateEmployeeStatusSchema), (req, res, next) => employeeController.updateEmployeeStatus(req, res, next));

// 6. Cập nhật hồ sơ nhân sự (Yêu cầu permission: employee_edit, hỗ trợ multipart/form-data)
router.put('/:id', authenticateToken, requirePermission('employee_edit'), employeeWriteLimiter, validateRequest(updateEmployeeSchema), (req, res, next) => employeeController.updateEmployee(req, res, next));
router.post('/:ma_nv/documents', authenticateToken, requirePermission('employee_edit'), employeeWriteLimiter, validateRequest(employeeMaNvParamSchema), (req, res, next) => employeeController.uploadEmployeeDocuments(req, res, next));

// 7. Xóa hồ sơ nhân sự (Yêu cầu permission: employee_delete)
router.delete('/:id', authenticateToken, requirePermission('employee_delete'), employeeWriteLimiter, validateRequest(employeeIdParamSchema), (req, res, next) => employeeController.deleteEmployee(req, res, next));

// 8. B2 (G5): Kích hoạt đổi mật khẩu theo đợt (Chỉ Admin)
router.post('/staged-force-password', authenticateToken, requireRole(['admin']), validateRequest(stagedForcePasswordSchema), (req, res, next) => employeeController.stagedForcePasswordChange(req, res, next));
router.post('/batch-require-password-change', authenticateToken, requireRole(['admin']), validateRequest(stagedForcePasswordSchema), (req, res, next) => employeeController.stagedForcePasswordChange(req, res, next));

module.exports = router;
