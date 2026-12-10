/**
 * Định nghĩa Vai Trò (Roles) & Ma Trận Phân Quyền (RBAC) duy nhất của Sedinco HR
 * Chuẩn hóa nghiêm ngặt ĐÚNG 3 ROLE NGHIỆP VỤ:
 * - worker: Công nhân / Nhân viên sử dụng các chức năng cá nhân
 * - accountant: Kế toán thực hiện nghiệp vụ chấm công, lương, báo cáo theo quyền được cấp
 * - admin: Quản trị viên / Ban Giám Đốc, cấp quyền cao nhất và quyết định toàn hệ thống
 */

export const ROLES = {
  WORKER: "worker",
  ACCOUNTANT: "accountant",
  ADMIN: "admin",
  // Alias tương thích ngược cho các component cũ
  EMPLOYEE: "worker"
};

export const ROLE_LABELS = {
  [ROLES.WORKER]: "Công Nhân / Nhân Viên",
  [ROLES.ACCOUNTANT]: "Kế Toán",
  [ROLES.ADMIN]: "Quản Trị Viên (Giám Đốc)"
};

// Cấu hình quyền mặc định ban đầu cho 3 role
export const ROLE_PERMISSIONS = {
  [ROLES.WORKER]: {
    name: "Công Nhân / Nhân Viên",
    allowedTabs: ["checkin", "history", "requests", "payroll", "profile"],
    defaultTab: "checkin",
    canCheckIn: true,
    canViewOwnAttendance: true,
    canViewAllAttendance: false,
    canEditAttendance: false,
    canLockPeriod: false,
    canUnlockPeriod: false,
    canCreateRequest: true,
    canCancelOwnRequest: true,
    canApproveRequests: false,
    canViewOwnPayroll: true,
    canViewCompanyPayroll: false,
    canManageEmployees: false,
    canIssueLinkCode: false,
    canManageHolidays: false,
    canManageCompany: false,
    canManageBiometricFlag: false,
    canViewAuditLogs: false,
    canManagePermissions: false
  },

  [ROLES.ACCOUNTANT]: {
    name: "Kế Toán",
    allowedTabs: ["matrix", "payroll", "requests", "employees", "profile"],
    defaultTab: "matrix",
    canCheckIn: false,
    canViewOwnAttendance: false,
    canViewAllAttendance: true, // Xem bảng công toàn công ty
    canEditAttendance: false, // Phụ thuộc dynamic permission
    canLockPeriod: false, // Phụ thuộc dynamic permission
    canUnlockPeriod: false, // Chỉ Admin mở khóa
    canCreateRequest: true,
    canCancelOwnRequest: true,
    canApproveRequests: false, // Phụ thuộc dynamic permission
    canViewOwnPayroll: false,
    canViewCompanyPayroll: true, // Bảng lương toàn công ty
    canExportPayrollExcel: true,
    canManageEmployees: false,
    canIssueLinkCode: false,
    canManageHolidays: false,
    canManageCompany: false,
    canManageBiometricFlag: false,
    canViewAuditLogs: false,
    canManagePermissions: false
  },

  [ROLES.ADMIN]: {
    name: "Quản Trị Viên (Giám Đốc)",
    allowedTabs: ["employees", "matrix", "requests", "payroll", "settings", "profile"],
    defaultTab: "employees",
    canCheckIn: false,
    canViewOwnAttendance: false,
    canViewAllAttendance: true,
    canEditAttendance: true,
    canLockPeriod: true,
    canUnlockPeriod: true,
    canCreateRequest: true,
    canCancelOwnRequest: true,
    canApproveRequests: true,
    canViewOwnPayroll: false,
    canViewCompanyPayroll: true,
    canExportPayrollExcel: true,
    canManageEmployees: true,
    canIssueLinkCode: true,
    canManageHolidays: true,
    canManageCompany: true,
    canManageBiometricFlag: true,
    canViewAuditLogs: true,
    canManagePermissions: true // Quyền cấu hình phân quyền Kế toán
  }
};

/**
 * Kiểm tra xem tab có được phép truy cập bởi role không
 */
export const isTabAllowedForRole = (tab, role, dynamicPermissions = {}) => {
  const normalizedRole = role === "employee" ? ROLES.WORKER : (role || ROLES.WORKER);
  const perm = ROLE_PERMISSIONS[normalizedRole] || ROLE_PERMISSIONS[ROLES.WORKER];

  if (normalizedRole === ROLES.ADMIN) {
    return ROLE_PERMISSIONS[ROLES.ADMIN].allowedTabs.includes(tab);
  }

  // Với Kế toán: Ràng buộc nghiêm ngặt 1-1 theo dynamic_permissions
  if (normalizedRole === ROLES.ACCOUNTANT) {
    const dp = dynamicPermissions || {};
    if (tab === "profile") return true;
    if (tab === "my_attendance") return Boolean(dp.accountant_manual_checkin);
    if (tab === "matrix") return dp.attendance_view_all !== false;
    if (tab === "payroll") return dp.payroll_view_all !== false;
    if (tab === "requests") return dp.leave_view_all !== false;
    if (tab === "employees") return Boolean(dp.employee_view);
    return false;
  }

  return perm.allowedTabs.includes(tab);
};

/**
 * Lấy tab mặc định của role
 */
export const getDefaultTabForRole = (role, dynamicPermissions = {}) => {
  const normalizedRole = role === "employee" ? ROLES.WORKER : (role || ROLES.WORKER);
  if (normalizedRole === ROLES.ACCOUNTANT) {
    const candidateTabs = ["matrix", "payroll", "requests", "employees", "my_attendance", "profile"];
    const firstAllowed = candidateTabs.find((t) => isTabAllowedForRole(t, ROLES.ACCOUNTANT, dynamicPermissions));
    return firstAllowed || "profile";
  }
  const perm = ROLE_PERMISSIONS[normalizedRole] || ROLE_PERMISSIONS[ROLES.WORKER];
  return perm.defaultTab;
};

export const ACCOUNTANT_ENFORCED_PERMISSION_KEYS = [
  "attendance_view_all",
  "attendance_edit",
  "attendance_lock",
  "accountant_manual_checkin",
  "leave_view_all",
  "leave_approve",
  "employee_view",
  "employee_create",
  "employee_edit",
  "employee_delete",
  "employee_status_manage",
  "shift_manage",
  "payroll_view_all",
  "payroll_calculate",
  "payroll_approve",
  "payroll_payment_status_manage",
  "payroll_export"
];

/**
 * Kiểm tra quyền cụ thể của role kết hợp dynamic permission
 */
export const hasPermission = (role, permissionKey, dynamicPermissions = {}) => {
  const normalizedRole = role === "employee" ? ROLES.WORKER : (role || ROLES.WORKER);
  if (normalizedRole === ROLES.ADMIN) return true;

  if (normalizedRole === ROLES.ACCOUNTANT && dynamicPermissions && dynamicPermissions[permissionKey] !== undefined) {
    return Boolean(dynamicPermissions[permissionKey]);
  }

  const perm = ROLE_PERMISSIONS[normalizedRole] || ROLE_PERMISSIONS[ROLES.WORKER];
  return !!perm[permissionKey];
};

/**
 * V76 Single Source of Truth — Kiểm tra tài khoản hiện tại có được bật chức năng tự chấm công không:
 * - worker: luôn bật (true)
 * - accountant: CHỈ bật khi Admin bật quyền động `accountant_manual_checkin === true`
 * - admin: tuyệt đối không tự chấm công (false)
 */
export const canRoleSelfCheckIn = (user, dynamicPermissions = null) => {
  if (!user) return false;
  const rawRole = String(user.role || "").trim().toLowerCase();
  const normalizedRole = rawRole === "employee" ? ROLES.WORKER : rawRole;
  if (normalizedRole === ROLES.ADMIN) return false;
  if (normalizedRole === ROLES.WORKER) return true;
  if (normalizedRole === ROLES.ACCOUNTANT) {
    if (
      dynamicPermissions &&
      Object.prototype.hasOwnProperty.call(dynamicPermissions, "accountant_manual_checkin")
    ) {
      return Boolean(dynamicPermissions.accountant_manual_checkin);
    }
    if (
      user.dynamic_permissions &&
      Object.prototype.hasOwnProperty.call(user.dynamic_permissions, "accountant_manual_checkin")
    ) {
      return Boolean(user.dynamic_permissions.accountant_manual_checkin);
    }
    return Boolean(user.attendance_enabled);
  }
  return Boolean(user.attendance_enabled);
};
