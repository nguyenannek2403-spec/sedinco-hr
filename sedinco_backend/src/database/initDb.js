const { pool, query } = require('../config/db');
const bcrypt = require('bcryptjs');

async function initDatabase() {
    try {
        // 1. Bảng Nhân sự (employees)
        await query(`CREATE TABLE IF NOT EXISTS employees (
            ma_nv VARCHAR(20) PRIMARY KEY,
            ho_ten VARCHAR(100),
            ngay_sinh DATE,
            dien_thoai VARCHAR(20),
            email VARCHAR(100),
            chuc_danh VARCHAR(100),
            ngay_bat_dau_lam DATE,
            ngay_chinh_thuc DATE,
            password VARCHAR(255) NULL,
            avatar_url TEXT NULL,
            luong_cb DECIMAL(15,2) DEFAULT 0,
            phu_cap_an_trua DECIMAL(15,2) DEFAULT 0,
            phu_cap_xang_xe DECIMAL(15,2) DEFAULT 0,
            phu_cap_nha_o DECIMAL(15,2) DEFAULT 0,
            thuong_htcv DECIMAL(15,2) DEFAULT 0,
            phu_cap_trach_nhiem DECIMAL(15,2) DEFAULT 0,
            phu_cap_tiep_khach DECIMAL(15,2) DEFAULT 0,
            has_insurance BOOLEAN DEFAULT TRUE,
            status VARCHAR(20) DEFAULT 'active',
            is_locked BOOLEAN DEFAULT FALSE,
            role VARCHAR(20) DEFAULT 'worker'
        )`);
        await query("ALTER TABLE employees MODIFY COLUMN avatar_url TEXT NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN status VARCHAR(20) DEFAULT 'active'").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN is_locked BOOLEAN DEFAULT FALSE").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN role VARCHAR(20) DEFAULT 'worker'").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN must_change_password BOOLEAN DEFAULT FALSE").catch(() => {});
        await query("ALTER TABLE employees MODIFY COLUMN password VARCHAR(255) NULL").catch(() => {});
        await query("ALTER TABLE employees ALTER COLUMN password DROP DEFAULT").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN zalo_id VARCHAR(100) NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN bound_device_id VARCHAR(100) NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN bound_device_name VARCHAR(150) NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN device_binding_mode VARCHAR(20) DEFAULT 'recording'").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN pending_device_id VARCHAR(100) NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN pending_device_name VARCHAR(150) NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN device_change_reason TEXT NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN known_devices_json TEXT NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN multi_device_alert TINYINT(1) DEFAULT 0").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN token_version INT NOT NULL DEFAULT 1").catch(() => {});
        // V70: Persistent Primary Device timestamps & Last Login Device tracking (reusing bound_device_id/name)
        await query("ALTER TABLE employees ADD COLUMN primary_device_set_at DATETIME NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN last_login_device_id VARCHAR(128) NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN last_login_device_name VARCHAR(255) NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN last_login_at DATETIME NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN deleted_at DATETIME NULL").catch(() => {});
        
        // Migrate dữ liệu role ban đầu từ chức danh (CHỈ thực hiện một lần khi role chưa được thiết lập)
        await query(`
            UPDATE employees 
            SET role = 'accountant' 
            WHERE (role IS NULL OR role = '') 
              AND (LOWER(chuc_danh) LIKE '%kế toán%' OR LOWER(chuc_danh) LIKE '%ke toan%')
        `).catch(() => {});
        await query(`
            UPDATE employees 
            SET role = 'admin' 
            WHERE (role IS NULL OR role = '') 
              AND (LOWER(chuc_danh) LIKE '%giám đốc%' OR LOWER(chuc_danh) LIKE '%giam doc%')
        `).catch(() => {});
        await query(`
            UPDATE employees 
            SET role = 'worker' 
            WHERE role IS NULL OR role = '' OR role NOT IN ('admin', 'accountant', 'worker')
        `).catch(() => {});

        // Đảm bảo nhân sự mẫu cốt lõi (NV001, NV002, NV003) CHỈ seed khi NODE_ENV=test
        if (process.env.NODE_ENV === 'test') {
            const empCount = await query("SELECT COUNT(*) as cnt FROM employees WHERE ma_nv IN ('NV001', 'NV002', 'NV003')");
            if (empCount && empCount[0].cnt < 3) {
                const hash123456 = bcrypt.hashSync('123456', 10);
                await query(`
                    INSERT INTO employees (ma_nv, ho_ten, chuc_danh, role, status, password, luong_cb, has_insurance) VALUES
                    ('NV001', 'Nguyễn Văn An', 'Kỹ sư công trường', 'worker', 'active', ?, 10000000, 1),
                    ('NV002', 'Trần Thị Bình', 'Kế toán viên', 'accountant', 'active', ?, 12000000, 1),
                    ('NV003', 'Lê Văn Cường', 'Công nhân vận hành', 'worker', 'active', ?, 8000000, 1)
                    ON DUPLICATE KEY UPDATE status = 'active', password = VALUES(password)
                `, [hash123456, hash123456, hash123456]).catch(() => {});
            }
        }

        // 2. Bảng Cấu hình thông tin công ty (company_settings)
        await query(`CREATE TABLE IF NOT EXISTS company_settings (
            id INT AUTO_INCREMENT PRIMARY KEY,
            company_name VARCHAR(255),
            phone VARCHAR(50),
            address TEXT,
            tax_code VARCHAR(50),
            logo_url LONGTEXT,
            work_start VARCHAR(10) DEFAULT '08:00',
            work_end VARCHAR(10) DEFAULT '17:00',
            lunch_start VARCHAR(10) DEFAULT '12:00',
            lunch_end VARCHAR(10) DEFAULT '13:00',
            grace_period_minutes INT DEFAULT 15,
            penalty_per_minute DECIMAL(15,2) DEFAULT 2000,
            penalty_fixed_block DECIMAL(15,2) DEFAULT 50000,
            penalty_salary_percent DECIMAL(5,2) DEFAULT 0
        )`);
        await query("ALTER TABLE company_settings MODIFY COLUMN logo_url LONGTEXT").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN work_start VARCHAR(10) DEFAULT '08:00'").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN work_end VARCHAR(10) DEFAULT '17:00'").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN lunch_start VARCHAR(10) DEFAULT '12:00'").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN lunch_end VARCHAR(10) DEFAULT '13:00'").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN grace_period_minutes INT DEFAULT 15").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN penalty_per_minute DECIMAL(15,2) DEFAULT 2000").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN penalty_fixed_block DECIMAL(15,2) DEFAULT 50000").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN penalty_salary_percent DECIMAL(5,2) DEFAULT 0").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN latitude DECIMAL(10,8) DEFAULT 16.054400").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN longitude DECIMAL(11,8) DEFAULT 108.202200").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN radius_meters INT DEFAULT 100").catch(() => {});
        const companyCount = await query('SELECT COUNT(*) as cnt FROM company_settings');
        if (companyCount && companyCount[0].cnt === 0) {
            await query(`INSERT INTO company_settings (company_name, phone, address, tax_code, logo_url, latitude, longitude, radius_meters) VALUES 
                ('Công ty Cổ phần Vật Liệu Xây Dựng Sedinco', '02363123456', 'Số 1 Nguyễn Văn Linh, Đà Nẵng', '0400123456', 'https://images.unsplash.com/photo-1599305445671-ac291c95aaa9?w=200', 16.054400, 108.202200, 100)`);
            console.warn('⚠️ [CẢNH BÁO TỌA ĐỘ MẪU] company_settings đang sử dụng tọa độ mẫu (16.054400, 108.202200, bán kính 100m). Phải thiết lập lại tọa độ thực tế qua tools/update_company_gps.js trước khi vận hành.');
        }

        // 3. Bảng Chấm công chuẩn tháng (attendance)
        await query(`CREATE TABLE IF NOT EXISTS attendance (
            id INT AUTO_INCREMENT PRIMARY KEY,
            ma_nv VARCHAR(20),
            thang INT,
            nam INT,
            cong_chuan DECIMAL(5,2) DEFAULT 26,
            cong_thu_viec DECIMAL(5,2) DEFAULT 0,
            cong_chinh_thuc DECIMAL(5,2) DEFAULT 0,
            ot_cn DECIMAL(5,2) DEFAULT 0,
            UNIQUE KEY unique_emp_month (ma_nv, thang, nam)
        )`);

        // 4. Bảng Nhật ký chấm công hàng ngày (attendance_logs)
        await query(`CREATE TABLE IF NOT EXISTS attendance_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            employee_id VARCHAR(20) NOT NULL,
            record_date DATE NOT NULL,
            status VARCHAR(10) NOT NULL,
            ot_hours DECIMAL(4,2) DEFAULT 0,
            check_in_time VARCHAR(20) DEFAULT NULL,
            check_out_time VARCHAR(20) DEFAULT NULL,
            check_in_lat DECIMAL(10,8) NULL,
            check_in_lng DECIMAL(11,8) NULL,
            check_in_method VARCHAR(30) DEFAULT 'dynamic_qr',
            check_in_image LONGTEXT NULL,
            is_suspicious BOOLEAN DEFAULT FALSE,
            suspicious_reason VARCHAR(255) NULL,
            device_fingerprint VARCHAR(150) NULL,
            INDEX idx_att_record_date (record_date),
            UNIQUE KEY unique_emp_date (employee_id, record_date)
        )`);
        await query("ALTER TABLE attendance_logs ADD COLUMN check_in_time VARCHAR(20) DEFAULT NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN check_out_time VARCHAR(20) DEFAULT NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN check_in_lat DECIMAL(10,8) NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN check_in_lng DECIMAL(11,8) NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN check_in_method VARCHAR(30) DEFAULT 'dynamic_qr'").catch(() => {});
        await query("ALTER TABLE attendance_logs MODIFY COLUMN check_in_image LONGTEXT NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN check_in_image LONGTEXT NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN suspicious_reason TEXT NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs MODIFY COLUMN suspicious_reason TEXT NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN device_fingerprint VARCHAR(150) NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN morning_worked_minutes INT DEFAULT 0").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN afternoon_worked_minutes INT DEFAULT 0").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN work_credit DECIMAL(4,2) DEFAULT NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN duration_status VARCHAR(40) DEFAULT NULL").catch(() => {});
        // V70: Separate check-in / check-out device tracking & soft warning metadata
        await query("ALTER TABLE attendance_logs ADD COLUMN check_in_device_id VARCHAR(128) NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN check_in_device_name VARCHAR(255) NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN check_in_device_warning VARCHAR(64) NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN check_out_device_id VARCHAR(128) NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN check_out_device_name VARCHAR(255) NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN check_out_device_warning VARCHAR(64) NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN device_warning_note VARCHAR(500) NULL").catch(() => {});
        await query("CREATE INDEX idx_att_record_date ON attendance_logs (record_date)").catch(() => {});

        // V70: Detailed device history & anomaly log table (user_device_logs)
        await query(`CREATE TABLE IF NOT EXISTS user_device_logs (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            employee_id VARCHAR(20) NOT NULL,
            device_id VARCHAR(128) NOT NULL,
            device_name VARCHAR(255) NULL,
            action_type VARCHAR(20) NOT NULL DEFAULT 'LOGIN',
            warning_type VARCHAR(40) NOT NULL DEFAULT 'NONE',
            shared_with_user_id VARCHAR(20) NULL,
            shared_with_user_label VARCHAR(255) NULL,
            ip_address VARCHAR(64) NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_udl_emp_created (employee_id, created_at),
            INDEX idx_udl_dev_created (device_id, created_at)
        ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

        // V73: Facebook-style deduplicated device sessions table (max 5 devices per user, ONLINE/OFFLINE)
        await query(`CREATE TABLE IF NOT EXISTS user_device_sessions (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            user_id VARCHAR(64) NOT NULL,
            user_role VARCHAR(20) NOT NULL DEFAULT 'worker',
            device_id VARCHAR(128) NOT NULL,
            device_name VARCHAR(255) NOT NULL,
            device_type VARCHAR(32) NULL,
            ip_address VARCHAR(64) NULL,
            last_action VARCHAR(32) NOT NULL DEFAULT 'LOGIN',
            warning_type VARCHAR(40) NOT NULL DEFAULT 'NONE',
            shared_with_user_id VARCHAR(64) NULL,
            shared_with_user_name VARCHAR(255) NULL,
            is_active TINYINT(1) NOT NULL DEFAULT 1,
            last_seen_at DATETIME NOT NULL,
            logged_out_at DATETIME NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            UNIQUE KEY uniq_uds_user_device (user_id, device_id),
            INDEX idx_uds_user_seen (user_id, last_seen_at),
            INDEX idx_uds_device_seen (device_id, last_seen_at)
        ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

        // 5. Bảng Đơn từ (requests)
        await query(`CREATE TABLE IF NOT EXISTS requests (
            id INT AUTO_INCREMENT PRIMARY KEY,
            employee_id VARCHAR(20) NOT NULL,
            request_type VARCHAR(50) NOT NULL,
            request_date DATE NOT NULL,
            reason TEXT,
            status VARCHAR(20) DEFAULT 'pending',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`);

        // 6. Bảng Ngày lễ (public_holidays)
        await query(`CREATE TABLE IF NOT EXISTS public_holidays (
            id INT AUTO_INCREMENT PRIMARY KEY,
            holiday_name VARCHAR(150) NOT NULL,
            start_date DATE NOT NULL,
            end_date DATE NOT NULL,
            salary_multiplier DECIMAL(4,2) NOT NULL DEFAULT 3.00
        )`);
        await query("ALTER TABLE public_holidays ADD COLUMN salary_multiplier DECIMAL(4,2) NOT NULL DEFAULT 3.00").catch(() => {});
        await query("UPDATE public_holidays SET salary_multiplier = 3.00 WHERE salary_multiplier IS NULL OR salary_multiplier < 1.00").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN holidays_v47_synced TINYINT(1) DEFAULT 0").catch(() => {});
        const holSyncRow = await query('SELECT holidays_v47_synced FROM company_settings LIMIT 1').catch(() => []);
        const alreadySyncedHolidays = holSyncRow && holSyncRow[0] && Number(holSyncRow[0].holidays_v47_synced) === 1;
        if (!alreadySyncedHolidays) {
            const { VIETNAM_PRIVATE_HOLIDAYS_2026_2030 } = require('../utils/vnHolidaysCatalog');
            // Loại bỏ các ngày kỷ niệm không áp dụng nghỉ cho doanh nghiệp tư nhân (20/11, 24/11) & seed cũ sai dải 2026
            await query(`
                DELETE FROM public_holidays
                WHERE (MONTH(start_date) = 11 AND DAY(start_date) IN (20, 24) AND start_date = end_date)
                   OR LOWER(holiday_name) LIKE '%nhà giáo%'
                   OR LOWER(holiday_name) LIKE '%văn hóa việt nam%'
                   OR (start_date = '2026-02-15' AND end_date = '2026-02-23')
                   OR (start_date = '2026-04-30' AND end_date = '2026-05-01')
                   OR (start_date = '2026-01-01' AND end_date = '2026-01-01')
                   OR (start_date = '2026-09-01' AND end_date = '2026-09-02')
            `).catch(() => {});
            for (const h of VIETNAM_PRIVATE_HOLIDAYS_2026_2030) {
                const dup = await query(
                    'SELECT id FROM public_holidays WHERE start_date = ? AND end_date = ? LIMIT 1',
                    [h.start_date, h.end_date]
                ).catch(() => []);
                if (!dup || dup.length === 0) {
                    await query(
                        'INSERT INTO public_holidays (holiday_name, start_date, end_date, salary_multiplier) VALUES (?, ?, ?, ?)',
                        [h.holiday_name, h.start_date, h.end_date, h.salary_multiplier || 3.00]
                    ).catch(() => {});
                }
            }
            await query('UPDATE company_settings SET holidays_v47_synced = 1').catch(() => {});
        }

        // 7. Bảng Admin (admins)
        await query(`CREATE TABLE IF NOT EXISTS admins (
            id INT AUTO_INCREMENT PRIMARY KEY,
            username VARCHAR(50) UNIQUE NOT NULL,
            password VARCHAR(100) NOT NULL,
            ho_ten VARCHAR(100),
            must_change_password BOOLEAN DEFAULT FALSE
        )`);
        await query("ALTER TABLE admins MODIFY COLUMN password VARCHAR(255) NOT NULL").catch(() => {});
        await query("ALTER TABLE admins ADD COLUMN must_change_password BOOLEAN DEFAULT FALSE").catch(() => {});
        await query("ALTER TABLE admins ADD COLUMN token_version INT NOT NULL DEFAULT 1").catch(() => {});
        await query("ALTER TABLE admins ADD COLUMN avatar_url TEXT NULL").catch(() => {});
        if (process.env.NODE_ENV === 'test') {
            const adminCount = await query('SELECT COUNT(*) as cnt FROM admins');
            if (adminCount && adminCount[0].cnt === 0) {
                const adminHash = bcrypt.hashSync('123456', 10);
                await query(`INSERT INTO admins (username, password, ho_ten) VALUES ('admin', ?, 'Giám đốc Điều hành')`, [adminHash]);
            }
        }

        // 8. Bảng Khóa/Mở Khóa Kỳ Công Tháng (period_locks)
        await query(`CREATE TABLE IF NOT EXISTS period_locks (
            id INT AUTO_INCREMENT PRIMARY KEY,
            month INT NOT NULL,
            year INT NOT NULL,
            is_locked BOOLEAN DEFAULT TRUE,
            locked_by VARCHAR(50) DEFAULT 'admin',
            locked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            reason TEXT,
            UNIQUE KEY unique_period (month, year)
        )`);

        // 9. Bảng Cấu hình Phân quyền Kế toán động (accountant_permissions)
        await query(`CREATE TABLE IF NOT EXISTS accountant_permissions (
            permission_key VARCHAR(100) PRIMARY KEY,
            permission_name VARCHAR(255) NOT NULL,
            category VARCHAR(50) NOT NULL,
            is_enabled BOOLEAN DEFAULT FALSE,
            description TEXT,
            updated_by VARCHAR(50) DEFAULT 'system',
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )`);

        // Seed cấu hình quyền mặc định cho Kế toán (Dùng INSERT IGNORE để bảo toàn cấu hình do Admin đã chỉnh)
        const defaultPermissions = [
            // Nhóm Chấm công
            ['attendance_view_all', 'Xem bảng chấm công toàn công ty', 'attendance', true, 'Cho phép xem dữ liệu chấm công của toàn bộ nhân viên'],
            ['attendance_summarize', 'Tổng hợp công tháng', 'attendance', true, 'Cho phép chạy tổng hợp công chuẩn và công thực tế theo tháng'],
            ['attendance_edit', 'Điều chỉnh chấm công', 'attendance', false, 'Cho phép sửa giờ vào ra và trạng thái chấm công của nhân viên'],
            ['attendance_lock', 'Khóa sổ kỳ chấm công', 'attendance', false, 'Cho phép khóa bảng chấm công tháng'],
            ['attendance_unlock', 'Mở khóa kỳ chấm công', 'attendance', false, 'Cho phép mở lại kỳ công đã khóa (ưu tiên chỉ Admin)'],
            ['attendance_request_approve', 'Duyệt yêu cầu chấm công', 'attendance', false, 'Cho phép phê duyệt yêu cầu quên chấm công / bổ sung công'],
            ['accountant_manual_checkin', 'Bật chấm công cho Kế toán', 'attendance', false, 'Mặc định tắt: hệ thống tự động lưu 1 công mỗi ngày làm việc (trừ Chủ nhật). Khi bật: Kế toán tự chấm công Vào/Ra như nhân viên bình thường và vẫn giữ nguyên toàn bộ ngày công tự động đã lưu trước đó.'],
            
            // Nhóm Đơn từ
            ['leave_view_all', 'Xem tất cả đơn từ', 'requests', true, 'Cho phép xem toàn bộ đơn xin nghỉ phép, công tác của nhân sự'],
            ['leave_approve', 'Phê duyệt đơn nghỉ phép', 'requests', false, 'Cho phép duyệt đơn xin nghỉ phép của nhân sự'],
            ['leave_reject', 'Từ chối đơn nghỉ phép', 'requests', false, 'Cho phép từ chối đơn xin nghỉ phép'],
            ['request_view_all', 'Xem danh sách yêu cầu', 'requests', true, 'Cho phép xem tất cả yêu cầu hỗ trợ và khiếu nại'],
            ['request_manage', 'Xử lý yêu cầu', 'requests', false, 'Cho phép xử lý và điều phối các yêu cầu nhân sự'],

            // Nhóm Tiền lương
            ['payroll_view_all', 'Xem bảng lương toàn công ty', 'payroll', true, 'Cho phép xem bảng tính lương tổng hợp của toàn bộ nhân viên'],
            ['payroll_calculate', 'Tính toán bảng lương', 'payroll', true, 'Cho phép chạy lệnh tính lương tự động theo công thức'],
            ['payroll_export', 'Xuất bảng lương Excel', 'payroll', true, 'Cho phép xuất dữ liệu bảng lương ra file Excel'],
            ['payroll_approve', 'Phê duyệt bảng lương', 'payroll', false, 'Cho phép duyệt và chốt bảng lương chính thức'],
            ['payroll_payment_status_manage', 'Cập nhật trạng thái chi trả', 'payroll', false, 'Cho phép đánh dấu đã thanh toán lương cho nhân viên'],

            // Nhóm Nhân viên
            ['employee_view', 'Xem danh sách nhân viên', 'employee', true, 'Cho phép xem danh sách và thông tin hồ sơ nhân viên'],
            ['employee_create', 'Thêm mới nhân viên', 'employee', false, 'Cho phép tạo hồ sơ nhân viên mới'],
            ['employee_edit', 'Chỉnh sửa thông tin nhân viên', 'employee', false, 'Cho phép cập nhật thông tin hồ sơ nhân sự'],
            ['employee_delete', 'Xóa hồ sơ nhân viên', 'employee', false, 'Cho phép xóa hoặc vô hiệu hóa nhân sự'],
            ['employee_status_manage', 'Khóa/mở khóa tài khoản nhân sự', 'employee', false, 'Cho phép tạm khóa hoặc kích hoạt lại tài khoản nhân viên'],

            // Nhóm Báo cáo & Cấu hình
            ['report_view', 'Xem báo cáo nhân sự & chi phí', 'reports', true, 'Cho phép xem biểu đồ và thống kê tổng hợp'],
            ['report_export', 'Xuất báo cáo tổng hợp', 'reports', true, 'Cho phép xuất các file báo cáo định kỳ'],
            ['company_settings_manage', 'Quản lý thông tin công ty', 'settings', false, 'Cho phép cập nhật thông tin pháp lý công ty'],
            ['shift_manage', 'Quản lý ca làm việc', 'settings', false, 'Cho phép cấu hình giờ làm việc, giờ nghỉ trưa'],
            ['holiday_manage', 'Quản lý ngày nghỉ lễ', 'settings', false, 'Cho phép thêm hoặc xóa ngày nghỉ lễ hưởng lương'],
            ['penalty_settings_manage', 'Quản lý thang phạt đi trễ', 'settings', false, 'Cho phép cấu hình mức phạt đi trễ về sớm'],

            // Nhóm Tài khoản & Bảo mật
            ['account_manage', 'Quản lý tài khoản quản trị', 'security', false, 'Cho phép quản lý tài khoản admin'],
            ['permission_manage', 'Cấu hình phân quyền kế toán', 'security', false, 'Cho phép thay đổi quyền hạn của kế toán'],
            ['audit_log_view', 'Xem nhật ký kiểm toán', 'security', false, 'Cho phép xem lịch sử thao tác nhạy cảm']
        ];

        for (const [key, name, cat, enabled, desc] of defaultPermissions) {
            await query(`
                INSERT INTO accountant_permissions (permission_key, permission_name, category, is_enabled, description, updated_by)
                VALUES (?, ?, ?, ?, ?, 'system')
                ON DUPLICATE KEY UPDATE permission_name = VALUES(permission_name), category = VALUES(category), description = VALUES(description)
            `, [key, name, cat, enabled ? 1 : 0, desc]).catch(() => {});
        }

        // 10. Bảng Nhật ký Kiểm toán (audit_logs)
        await query(`CREATE TABLE IF NOT EXISTS audit_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            actor_id VARCHAR(50) NOT NULL,
            actor_role VARCHAR(20) NOT NULL,
            action VARCHAR(100) NOT NULL,
            resource VARCHAR(100) NOT NULL,
            details TEXT,
            ip_address VARCHAR(50),
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`);

        // 11. Bảng Đăng Ký Làm Thêm Giờ Duyệt Trước (ot_registrations - Anti-OT Fraud)
        await query(`CREATE TABLE IF NOT EXISTS ot_registrations (
            id INT AUTO_INCREMENT PRIMARY KEY,
            employee_id VARCHAR(20) NOT NULL,
            work_date DATE NOT NULL,
            expected_hours DECIMAL(4,2) NOT NULL,
            reason TEXT NULL,
            approved_by VARCHAR(50) NULL,
            status VARCHAR(20) DEFAULT 'pending',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY unique_emp_ot_date (employee_id, work_date)
        ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
        await query('ALTER TABLE ot_registrations CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci').catch(() => {});

        // V6 Cleanup: Xóa bỏ 2 bảng Kiosk dư thừa không còn sử dụng để tiết kiệm dung lượng TiDB Cloud
        await query('DROP TABLE IF EXISTS dynamic_qr_sessions').catch(() => {});
        await query('DROP TABLE IF EXISTS kiosk_devices').catch(() => {});

        // 12. Bảng Bộ đếm Rate Limit Dùng Chung (login_rate_limits - Distributed / Multi-process Shared Store)
        await query(`CREATE TABLE IF NOT EXISTS login_rate_limits (
            key_name VARCHAR(191) PRIMARY KEY,
            target_type VARCHAR(20) NOT NULL,
            identifier VARCHAR(100) NOT NULL,
            attempt_count INT DEFAULT 1,
            first_attempt DATETIME NOT NULL,
            last_attempt DATETIME NOT NULL,
            locked_until DATETIME NULL,
            INDEX idx_rate_lookup (target_type, identifier),
            INDEX idx_rate_expires (locked_until)
        ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

        // 13. Bảng Idempotency Keys (Chống bấm đúp & replay trên đa tiến trình)
        await query(`CREATE TABLE IF NOT EXISTS idempotency_keys (
            key_hash VARCHAR(64) PRIMARY KEY,
            actor_id VARCHAR(50) NOT NULL,
            endpoint VARCHAR(150) NOT NULL,
            response_status INT NOT NULL DEFAULT 0,
            response_body MEDIUMTEXT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_idem_created (created_at)
        ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

        // 14. Bảng Revoked Tokens (Lưu JWT đã đăng xuất bền vững tới hết hạn expires_at)
        await query(`CREATE TABLE IF NOT EXISTS revoked_tokens (
            token_hash CHAR(64) PRIMARY KEY,
            actor_id VARCHAR(64) NULL,
            expires_at DATETIME NOT NULL,
            revoked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_revoked_expires (expires_at)
        ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

        // 15. Bảng Khiếu nại lương bền vững (payroll_disputes - không bao giờ xóa/NULL minh chứng)
        await query(`CREATE TABLE IF NOT EXISTS payroll_disputes (
            id INT AUTO_INCREMENT PRIMARY KEY,
            ma_nv VARCHAR(20) NOT NULL,
            thang INT NOT NULL,
            nam INT NOT NULL,
            dispute_reason TEXT NULL,
            dispute_note TEXT NULL,
            dispute_evidence_media MEDIUMTEXT NULL,
            status VARCHAR(20) NOT NULL DEFAULT 'OPEN',
            admin_response TEXT NULL,
            resolved_by VARCHAR(50) NULL,
            resolved_at DATETIME NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_pd_emp_period (ma_nv, nam, thang),
            INDEX idx_pd_status (status, nam, thang)
        ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

        await query("ALTER TABLE attendance_logs ADD COLUMN location_source VARCHAR(20) DEFAULT 'raw'").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN is_low_trust TINYINT(1) DEFAULT 0").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN late_minutes INT DEFAULT 0").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN early_leave_minutes INT DEFAULT 0").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN work_hours DECIMAL(5,2) DEFAULT 0").catch(() => {});

        // V5 Schema Additions: Employees, Audit Logs, Company Settings, Monthly Attendance/Payroll Confirmation
        await query("ALTER TABLE employees ADD COLUMN keep_logs TINYINT(1) DEFAULT 0").catch(() => {});
        await query("ALTER TABLE audit_logs ADD COLUMN is_pinned TINYINT(1) DEFAULT 0").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN standard_work_days DECIMAL(5,2) DEFAULT 26").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN probation_salary_percent DECIMAL(5,2) DEFAULT 85").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN ot_rate_weekday DECIMAL(4,2) DEFAULT 1.5").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN ot_rate_weekend DECIMAL(4,2) DEFAULT 2.0").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN ot_rate_holiday DECIMAL(4,2) DEFAULT 3.0").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN custom_ot_hourly_rate DECIMAL(15,2) DEFAULT 0").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN insurance_rate DECIMAL(5,2) DEFAULT 10.5").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN log_retention_days INT DEFAULT 30").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN salary_confirm_status VARCHAR(20) DEFAULT 'PENDING'").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN dispute_reason TEXT NULL").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN dispute_evidence_media MEDIUMTEXT NULL").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN admin_response TEXT NULL").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN confirmed_at DATETIME NULL").catch(() => {});

        // V6 Schema Additions: Zero-Password Zalo Auto-Login, Multi-Branch Locations, Office IP Whitelist & Field Work
        await query("ALTER TABLE employees ADD COLUMN zalo_user_id VARCHAR(100) NULL").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN allowed_locations TEXT NULL").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN office_ip_whitelist VARCHAR(500) DEFAULT ''").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN location_name VARCHAR(150) NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN field_note TEXT NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN work_location_type VARCHAR(30) DEFAULT 'OFFICE'").catch(() => {});
        // V7 / V10 Feature Upgrades: Leave Balance, Salary Advance & Adjustments, Flexible Shifts, Announcements
        await query("ALTER TABLE employees ADD COLUMN annual_leave_quota DECIMAL(4,1) DEFAULT 1.0").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN shift_type VARCHAR(30) DEFAULT 'FULL_DAY'").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN shift_type VARCHAR(30) DEFAULT 'FULL_DAY'").catch(() => {});
        await query("ALTER TABLE requests ADD COLUMN advance_amount DECIMAL(12,0) DEFAULT 0").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN advance_deduction DECIMAL(12,0) DEFAULT 0").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN bonus_amount DECIMAL(12,0) DEFAULT 0").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN penalty_amount DECIMAL(12,0) DEFAULT 0").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN adjustment_note VARCHAR(255) NULL").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN announcement_text TEXT NULL").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN announcement_updated_at DATETIME NULL").catch(() => {});

        // V11 MISA AMIS Smart Attendance: Custom Employee Hours + Late Policy Config
        await query("ALTER TABLE employees ADD COLUMN custom_start_time VARCHAR(10) NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN custom_end_time VARCHAR(10) NULL").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN late_policy_type VARCHAR(30) DEFAULT 'PER_MINUTE'").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN free_late_occurrences INT DEFAULT 3").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN late_penalty_per_minute DECIMAL(15,2) NULL").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN late_penalty_amount DECIMAL(15,2) NULL").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN max_late_minutes_for_half_day INT DEFAULT 60").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN probation_allowance_full TINYINT(1) DEFAULT 1").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN ot_calculation_mode VARCHAR(30) DEFAULT 'APPROVED_OR_AUTO'").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN free_late_exempts_halfday TINYINT(1) DEFAULT 0").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN negative_salary_policy VARCHAR(30) DEFAULT 'CLAMP_ZERO'").catch(() => {});

        // V12 MISA Parity & Comprehensive Requests: Department, Explanation Times/Evidence, Proxy Check-in
        await query("ALTER TABLE employees ADD COLUMN department VARCHAR(120) NULL DEFAULT 'Khối Công trình'").catch(() => {});
        await query("ALTER TABLE employees MODIFY COLUMN department VARCHAR(120) NULL DEFAULT 'Khối Công trình'").catch(() => {});
        await query(`CREATE TABLE IF NOT EXISTS departments (
            id INT AUTO_INCREMENT PRIMARY KEY,
            name VARCHAR(120) NOT NULL UNIQUE,
            is_default TINYINT(1) NOT NULL DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
        try {
            const existingDepts = await query('SELECT id, name, is_default FROM departments ORDER BY id ASC');
            const empDeptRows = await query("SELECT DISTINCT TRIM(department) AS dept FROM employees WHERE department IS NOT NULL AND TRIM(department) != ''").catch(() => []);
            if (!existingDepts || existingDepts.length === 0) {
                const seedNames = ['Khối Văn phòng', 'Khối Công trình', 'Khối Kho bãi', 'Khối Kinh doanh - Showroom'];
                const seenLower = new Set(seedNames.map((n) => n.toLowerCase()));
                for (const r of empDeptRows || []) {
                    const clean = String(r.dept || '').trim().replace(/\s+/g, ' ').slice(0, 120);
                    if (clean && !seenLower.has(clean.toLowerCase())) {
                        seenLower.add(clean.toLowerCase());
                        seedNames.push(clean);
                    }
                }
                for (let idx = 0; idx < seedNames.length; idx++) {
                    await query(
                        'INSERT IGNORE INTO departments (name, is_default) VALUES (?, ?)',
                        [seedNames[idx], idx === 0 ? 1 : 0]
                    ).catch(() => {});
                }
            } else {
                const seenLower = new Set(existingDepts.map((d) => String(d.name || '').trim().toLowerCase()));
                for (const r of empDeptRows || []) {
                    const clean = String(r.dept || '').trim().replace(/\s+/g, ' ').slice(0, 120);
                    if (clean && !seenLower.has(clean.toLowerCase())) {
                        seenLower.add(clean.toLowerCase());
                        await query('INSERT IGNORE INTO departments (name, is_default) VALUES (?, 0)', [clean]).catch(() => {});
                    }
                }
            }
            const refreshedDepts = await query('SELECT id, name, is_default FROM departments ORDER BY id ASC');
            const defaultDepts = (refreshedDepts || []).filter((d) => Number(d.is_default) === 1);
            let defaultDeptName = 'Khối Văn phòng';
            if (defaultDepts.length === 0 && refreshedDepts && refreshedDepts.length > 0) {
                await query('UPDATE departments SET is_default = 1 WHERE id = ?', [refreshedDepts[0].id]);
                defaultDeptName = refreshedDepts[0].name;
            } else if (defaultDepts.length > 1) {
                const keepId = defaultDepts[0].id;
                defaultDeptName = defaultDepts[0].name;
                await query('UPDATE departments SET is_default = 0 WHERE id != ? AND is_default = 1', [keepId]);
            } else if (defaultDepts.length === 1) {
                defaultDeptName = defaultDepts[0].name;
            }
            await query("UPDATE employees SET department = ? WHERE department IS NULL OR TRIM(department) = ''", [defaultDeptName]).catch(() => {});
        } catch (deptMigErr) {
            console.warn('⚠️ Lỗi khởi tạo bảng departments:', deptMigErr.message);
        }
        await query("ALTER TABLE requests ADD COLUMN correction_mode VARCHAR(30) NULL").catch(() => {});
        await query("ALTER TABLE requests ADD COLUMN check_in_time VARCHAR(10) NULL").catch(() => {});
        await query("ALTER TABLE requests ADD COLUMN check_out_time VARCHAR(10) NULL").catch(() => {});
        await query("ALTER TABLE requests ADD COLUMN evidence_image MEDIUMTEXT NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN proxy_by VARCHAR(50) NULL").catch(() => {});
        await query("ALTER TABLE attendance_logs ADD COLUMN proxy_note VARCHAR(255) NULL").catch(() => {});

        // V13 Production Release: Bảng lưu bền vững Trạng thái Kỳ lương & Chi trả lương (payroll_periods)
        await query(`CREATE TABLE IF NOT EXISTS payroll_periods (
            id INT AUTO_INCREMENT PRIMARY KEY,
            month INT NOT NULL,
            year INT NOT NULL,
            status VARCHAR(30) NOT NULL DEFAULT 'DRAFT',
            payment_status VARCHAR(30) NOT NULL DEFAULT 'UNPAID',
            approved_by VARCHAR(50) NULL,
            approved_at DATETIME NULL,
            rejected_by VARCHAR(50) NULL,
            rejected_reason TEXT NULL,
            rejected_at DATETIME NULL,
            paid_by VARCHAR(50) NULL,
            paid_at DATETIME NULL,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            UNIQUE KEY uniq_payroll_period (month, year)
        ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

        // V25: Bảng lưu thông báo bền vững tới từng Nhân viên & Quản trị viên (Chốt kỳ công, Bảng lương...)
        await query(`CREATE TABLE IF NOT EXISTS user_notifications (
            id INT AUTO_INCREMENT PRIMARY KEY,
            recipient_ma_nv VARCHAR(50) NOT NULL,
            alert_key VARCHAR(120) NULL,
            type VARCHAR(50) NOT NULL,
            category VARCHAR(50) NOT NULL DEFAULT 'general',
            severity VARCHAR(20) NOT NULL DEFAULT 'info',
            title VARCHAR(255) NOT NULL,
            message TEXT NOT NULL,
            ref_month INT NULL,
            ref_year INT NULL,
            target_ma_nv VARCHAR(50) NULL,
            target_tab VARCHAR(50) NULL,
            target_subtab VARCHAR(50) NULL,
            target_id VARCHAR(64) NULL,
            is_read TINYINT(1) NOT NULL DEFAULT 0,
            read_at DATETIME NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_notif_recipient_read (recipient_ma_nv, is_read, created_at),
            UNIQUE INDEX uniq_notif_recipient_alert_key (recipient_ma_nv, alert_key)
        ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
        await query('CREATE INDEX idx_notif_recipient_read ON user_notifications (recipient_ma_nv, is_read, created_at)').catch(() => {});

        // V29: Bổ sung cột vòng đời thông báo (alert_key, read_at, category, severity, target_tab/subtab/id) + font_scale + bảng qa_test_runs
        await query("ALTER TABLE user_notifications ADD COLUMN alert_key VARCHAR(120) NULL").catch(() => {});
        await query("ALTER TABLE user_notifications ADD COLUMN category VARCHAR(50) NOT NULL DEFAULT 'general'").catch(() => {});
        await query("ALTER TABLE user_notifications ADD COLUMN severity VARCHAR(20) NOT NULL DEFAULT 'info'").catch(() => {});
        await query("ALTER TABLE user_notifications ADD COLUMN target_tab VARCHAR(50) NULL").catch(() => {});
        await query("ALTER TABLE user_notifications ADD COLUMN target_subtab VARCHAR(50) NULL").catch(() => {});
        await query("ALTER TABLE user_notifications ADD COLUMN target_id VARCHAR(64) NULL").catch(() => {});
        await query("ALTER TABLE user_notifications ADD COLUMN read_at DATETIME NULL").catch(() => {});
        await query("CREATE UNIQUE INDEX uniq_notif_recipient_alert_key ON user_notifications (recipient_ma_nv, alert_key)").catch(() => {});

        await query("ALTER TABLE employees ADD COLUMN font_scale INT NOT NULL DEFAULT 100").catch(() => {});
        await query("ALTER TABLE admins ADD COLUMN font_scale INT NOT NULL DEFAULT 100").catch(() => {});
        await query('DROP TABLE IF EXISTS qa_test_runs').catch(() => {});

        // V40: Audit timestamps xử lý đơn + Thẻ ngân hàng nhận lương (chỉ lưu 4 trường text) + Trạng thái chi trả từng nhân viên
        await query("ALTER TABLE requests ADD COLUMN processed_at DATETIME NULL").catch(() => {});
        await query("ALTER TABLE requests ADD COLUMN processed_by VARCHAR(50) NULL").catch(() => {});
        await query("ALTER TABLE requests ADD COLUMN reject_reason TEXT NULL").catch(() => {});

        // V71: Full datetime range requests, linked attendance requests & early-leave penalty rate
        // Đã chuyển sang ensureProductionSchemaUpToDate(pool) chạy bằng INFORMATION_SCHEMA an toàn trên cả TiDB Production & Local MySQL (không nuốt lỗi .catch(() => {})).
        await query("ALTER TABLE employees ADD COLUMN bank_code VARCHAR(32) NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN bank_name VARCHAR(120) NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN bank_account_number VARCHAR(50) NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN bank_account_name VARCHAR(120) NULL").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN payment_status VARCHAR(20) DEFAULT 'UNPAID'").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN paid_at DATETIME NULL").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN paid_by VARCHAR(50) NULL").catch(() => {});

        // V45: Vòng đời Báo cáo Xác nhận Lương 4 bước (DRAFT -> REPORT_SENT -> CONFIRMED/DISPUTED -> PAID)
        await query("ALTER TABLE attendance ADD COLUMN payout_status VARCHAR(32) DEFAULT 'DRAFT'").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN report_sent_at DATETIME NULL").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN dispute_note TEXT NULL").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN transfer_note VARCHAR(255) NULL").catch(() => {});
        // V47: Xác nhận nhận đủ lương bước 5 (PAID -> RECEIVED)
        await query("ALTER TABLE attendance ADD COLUMN received_at DATETIME NULL").catch(() => {});

        // V46: Vòng đời xử lý & tự động dọn dẹp khiếu nại lương/công (OPEN -> RESOLVED)
        await query("ALTER TABLE attendance ADD COLUMN dispute_status VARCHAR(20) NULL").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN dispute_resolved_at DATETIME NULL").catch(() => {});
        await query("ALTER TABLE attendance ADD COLUMN dispute_resolved_note VARCHAR(255) NULL").catch(() => {});
        await query(`
            UPDATE attendance
            SET dispute_status = 'OPEN'
            WHERE (salary_confirm_status = 'DISPUTED' OR payout_status = 'DISPUTED')
              AND (dispute_status IS NULL OR dispute_status = '')
        `).catch(() => {});

        // V18: Account Phone/Custom Username & Persistent Theme Preference + Cleanup Legacy Multi-Model Device Names
        await query("ALTER TABLE employees ADD COLUMN phone VARCHAR(30) NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN login_username VARCHAR(100) NULL").catch(() => {});
        await query("ALTER TABLE employees ADD COLUMN theme_preference VARCHAR(15) NOT NULL DEFAULT 'light'").catch(() => {});
        await query("ALTER TABLE admins ADD COLUMN phone VARCHAR(30) NULL").catch(() => {});
        await query("ALTER TABLE admins ADD COLUMN login_username VARCHAR(100) NULL").catch(() => {});
        await query("ALTER TABLE admins ADD COLUMN theme_preference VARCHAR(15) NOT NULL DEFAULT 'light'").catch(() => {});
        await query("UPDATE employees SET phone = NULL WHERE phone = ''").catch(() => {});
        await query("UPDATE employees SET login_username = NULL WHERE login_username = ''").catch(() => {});
        await query("UPDATE admins SET phone = NULL WHERE phone = ''").catch(() => {});
        await query("UPDATE admins SET login_username = NULL WHERE login_username = ''").catch(() => {});
        await query("CREATE UNIQUE INDEX idx_emp_login_username ON employees (login_username)").catch(() => {});
        await query("CREATE UNIQUE INDEX idx_emp_phone ON employees (phone)").catch(() => {});
        await query("CREATE UNIQUE INDEX idx_adm_login_username ON admins (login_username)").catch(() => {});
        await query("CREATE UNIQUE INDEX idx_adm_phone ON admins (phone)").catch(() => {});

        // V18 Device Model Single-Name Normalization in DB
        try {
            const { sanitizeSingleDeviceModelName, safeParseKnownDevices } = require('../utils/deviceIdentityHelper');
            const dirtyRows = await query(
                "SELECT ma_nv, bound_device_name, pending_device_name, known_devices_json FROM employees WHERE bound_device_name LIKE '%/%' OR pending_device_name LIKE '%/%' OR known_devices_json LIKE '%/%' OR bound_device_name = 'Thiết bị di động' OR known_devices_json LIKE '%Thiết bị di động%'"
            ).catch(() => []);
            for (const row of dirtyRows || []) {
                const nextBound = row.bound_device_name ? sanitizeSingleDeviceModelName(row.bound_device_name) : row.bound_device_name;
                const nextPending = row.pending_device_name ? sanitizeSingleDeviceModelName(row.pending_device_name) : row.pending_device_name;
                let nextKnownJson = row.known_devices_json;
                if (row.known_devices_json) {
                    const arr = safeParseKnownDevices(row.known_devices_json);
                    if (arr.length > 0) {
                        const cleanedArr = arr.map((d) => ({
                            ...d,
                            device_name: d?.device_name ? sanitizeSingleDeviceModelName(d.device_name) : 'Thiết bị không rõ'
                        }));
                        nextKnownJson = JSON.stringify(cleanedArr);
                    }
                }
                await query(
                    'UPDATE employees SET bound_device_name = ?, pending_device_name = ?, known_devices_json = ? WHERE ma_nv = ?',
                    [nextBound, nextPending, nextKnownJson, row.ma_nv]
                ).catch(() => {});
            }
        } catch {}

        // V36: Phụ cấp động linh hoạt theo từng nhân viên (custom_allowances) & Danh mục gợi ý phụ cấp (allowance_presets)
        await query("ALTER TABLE employees ADD COLUMN custom_allowances TEXT NULL").catch(() => {});
        await query("ALTER TABLE company_settings ADD COLUMN allowance_presets TEXT NULL").catch(() => {});
        await query("UPDATE employees SET device_binding_mode = 'recording' WHERE device_binding_mode = 'enforced'").catch(() => {});

        // V39: Chuyển định mức nghỉ có lương từ phép năm (12 ngày) sang phép tháng (mặc định 1 lượt/tháng, không cộng dồn)
        await query("ALTER TABLE company_settings ADD COLUMN monthly_paid_leave_limit DECIMAL(4,1) NOT NULL DEFAULT 1.0").catch(() => {});
        await query("ALTER TABLE company_settings MODIFY COLUMN announcement_text MEDIUMTEXT NULL").catch(() => {});
        await query("ALTER TABLE employees MODIFY COLUMN annual_leave_quota DECIMAL(4,1) DEFAULT 1.0").catch(() => {});
        await query("UPDATE company_settings SET monthly_paid_leave_limit = 1.0 WHERE monthly_paid_leave_limit IS NULL").catch(() => {});
        await query("UPDATE employees SET annual_leave_quota = 1.0 WHERE annual_leave_quota = 12.0 OR annual_leave_quota IS NULL").catch(() => {});

        // Khởi tạo Điểm 1 mặc định trong allowed_locations và allowance_presets mặc định nếu chưa có
        const csRows = await query("SELECT id, latitude, longitude, radius_meters, allowed_locations, allowance_presets FROM company_settings LIMIT 1").catch(() => []);
        if (csRows && csRows.length > 0) {
            const cs = csRows[0];
            if (!cs.allowed_locations || String(cs.allowed_locations).trim() === '') {
                const defaultLocations = JSON.stringify([
                    {
                        id: 'loc_hq_1',
                        name: 'Trụ sở chính Đà Nẵng',
                        lat: Number(cs.latitude) || 16.0544,
                        lng: Number(cs.longitude) || 108.2022,
                        radius: Number(cs.radius_meters) || 500
                    }
                ]);
                await query("UPDATE company_settings SET allowed_locations = ? WHERE id = ?", [defaultLocations, cs.id]).catch(() => {});
            }
            if (!cs.allowance_presets || String(cs.allowance_presets).trim() === '') {
                const defaultPresets = JSON.stringify([
                    'Phụ cấp ăn trưa',
                    'Phụ cấp xăng xe',
                    'Phụ cấp nhà ở',
                    'Phụ cấp điện thoại',
                    'Phụ cấp công trình',
                    'Phụ cấp trách nhiệm'
                ]);
                await query("UPDATE company_settings SET allowance_presets = ? WHERE id = ?", [defaultPresets, cs.id]).catch(() => {});
            }
        }

        // V23 + V29: Composite Indexes & Auto-Prune để tối ưu hiệu năng và dung lượng TiDB Cloud
        const { ensureMediaSchema } = require('./mediaSchema');
        await ensureMediaSchema(query);
        await query("CREATE INDEX idx_att_logs_emp_date ON attendance_logs (employee_id, record_date)").catch(() => {});
        await query("CREATE INDEX idx_att_emp_period ON attendance (ma_nv, nam, thang)").catch(() => {});
        await query("CREATE INDEX idx_att_confirm_status ON attendance (salary_confirm_status, nam, thang)").catch(() => {});
        await query("CREATE INDEX idx_att_dispute_period ON attendance (dispute_status, nam, thang)").catch(() => {});
        await query("CREATE INDEX idx_att_pay_period ON attendance (nam, thang, payment_status)").catch(() => {});
        await query("CREATE INDEX idx_req_emp_status ON requests (employee_id, status, created_at)").catch(() => {});
        await query("CREATE INDEX idx_req_status_created ON requests (status, created_at)").catch(() => {});
        await query("CREATE INDEX idx_ot_status ON ot_registrations (status)").catch(() => {});
        await query("CREATE INDEX idx_audit_created ON audit_logs (created_at, is_pinned)").catch(() => {});
        await query("UPDATE attendance_logs SET check_in_image = NULL WHERE check_in_image IS NOT NULL").catch(() => {});
        await query("DELETE FROM idempotency_keys WHERE created_at < DATE_SUB(NOW(), INTERVAL 24 HOUR)").catch(() => {});
        await query("DELETE FROM revoked_tokens WHERE expires_at < NOW()").catch(() => {});

        // V71.1: Chạy idempotent auto-migration V70–V71 dựa trên INFORMATION_SCHEMA cho mọi môi trường
        await ensureProductionSchemaUpToDate();

        console.log('✅ Khởi tạo cấu trúc Database (12 bảng tinh gọn + V6 Enterprise Schema) thành công!');
    } catch (err) {
        console.error('❌ Lỗi khởi tạo cấu trúc Database:', err.message);
    }
}

function normalizeMigrationTimeHms(rawTime, fallbackHms) {
    if (rawTime === undefined || rawTime === null) return fallbackHms;
    const s = String(rawTime).trim();
    if (!s) return fallbackHms;
    const match = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!match) return fallbackHms;
    const hh = Number(match[1]);
    const mm = Number(match[2]);
    const ss = Number(match[3] || 0);
    if (!Number.isInteger(hh) || !Number.isInteger(mm) || !Number.isInteger(ss) || hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) {
        return fallbackHms;
    }
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

async function execMigrationSql(dbPool, sql, params = []) {
    const dbConfig = require('../config/db');
    const targetPool = dbPool || dbConfig.pool;
    if (!targetPool || targetPool === dbConfig.pool) {
        return query(sql, params);
    }
    if (typeof targetPool.promise === 'function') {
        const [rows] = await targetPool.promise().query(sql, params);
        return rows;
    }
    const res = await targetPool.query(sql, params);
    return Array.isArray(res) && Array.isArray(res[0]) ? res[0] : res;
}

/**
 * V71.1: Idempotent TiDB/MySQL Auto-Migration on Boot (NOT gated by ALLOW_RUNTIME_DDL).
 * Kiểm tra INFORMATION_SCHEMA trước khi ADD COLUMN từng cột đơn lẻ (tương thích TiDB Cloud)
 * và log đầy đủ mã lỗi SQL nếu xảy ra sự cố thực sự.
 */
async function ensureProductionSchemaUpToDate(dbPool = null) {
    const dbRows = await execMigrationSql(dbPool, 'SELECT DATABASE() AS db_name');
    const dbName = dbRows?.[0]?.db_name || 'unknown';

    const tableRows = await execMigrationSql(
        dbPool,
        'SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE()'
    );
    const existingTables = new Set((tableRows || []).map((r) => String(r.TABLE_NAME || '').toLowerCase()));

    const addedColumns = [];
    const modifiedColumns = [];
    const addedIndexes = [];

    const ensureTableColumns = async (tableName, columnSpecs) => {
        if (!existingTables.has(tableName.toLowerCase())) {
            return new Map();
        }
        const colRows = await execMigrationSql(
            dbPool,
            'SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
            [tableName]
        );
        const colMap = new Map();
        for (const r of colRows || []) {
            colMap.set(String(r.COLUMN_NAME).toLowerCase(), r);
        }

        for (const spec of columnSpecs) {
            if (!colMap.has(spec.name.toLowerCase())) {
                const sql = `ALTER TABLE \`${tableName}\` ADD COLUMN \`${spec.name}\` ${spec.definition}`;
                try {
                    await execMigrationSql(dbPool, sql);
                    addedColumns.push(`${tableName}.${spec.name}`);
                    colMap.set(spec.name.toLowerCase(), { COLUMN_NAME: spec.name });
                } catch (err) {
                    console.error('[MIGRATION ERROR]', {
                        dbName,
                        table: tableName,
                        column: spec.name,
                        sql,
                        code: err.code || null,
                        errno: err.errno || null,
                        sqlMessage: err.sqlMessage || err.message
                    });
                    throw err;
                }
            }
        }
        return colMap;
    };

    const ensureTableIndex = async (tableName, indexName, columnExpr) => {
        if (!existingTables.has(tableName.toLowerCase())) return;
        const idxRows = await execMigrationSql(
            dbPool,
            'SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?',
            [tableName, indexName]
        );
        if (!idxRows || idxRows.length === 0) {
            const sql = `CREATE INDEX \`${indexName}\` ON \`${tableName}\` (${columnExpr})`;
            try {
                await execMigrationSql(dbPool, sql);
                addedIndexes.push(`${tableName}.${indexName}`);
            } catch (err) {
                console.error('[MIGRATION ERROR]', {
                    dbName,
                    table: tableName,
                    index: indexName,
                    sql,
                    code: err.code || null,
                    errno: err.errno || null,
                    sqlMessage: err.sqlMessage || err.message
                });
                throw err;
            }
        }
    };

    // 1. Đảm bảo bảng revoked_tokens tồn tại (lưu JWT đã đăng xuất bền vững tới expires_at)
    if (!existingTables.has('revoked_tokens')) {
        const createRevokedSql = `
            CREATE TABLE IF NOT EXISTS revoked_tokens (
                token_hash CHAR(64) PRIMARY KEY,
                actor_id VARCHAR(64) NULL,
                expires_at DATETIME NOT NULL,
                revoked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                INDEX idx_revoked_expires (expires_at)
            ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
        `;
        try {
            await execMigrationSql(dbPool, createRevokedSql);
            existingTables.add('revoked_tokens');
            addedColumns.push('revoked_tokens (table)');
        } catch (err) {
            console.error('[MIGRATION ERROR]', {
                dbName,
                table: 'revoked_tokens',
                code: err.code || null,
                errno: err.errno || null,
                sqlMessage: err.sqlMessage || err.message
            });
            throw err;
        }
    }

    await ensureTableColumns('revoked_tokens', [
        { name: 'actor_id', definition: 'VARCHAR(64) NULL' },
        { name: 'expires_at', definition: 'DATETIME NOT NULL' },
        { name: 'revoked_at', definition: 'DATETIME DEFAULT CURRENT_TIMESTAMP' }
    ]);
    await ensureTableIndex('revoked_tokens', 'idx_revoked_expires', 'expires_at');

    // 1a. Đảm bảo bảng payroll_disputes tồn tại (lưu bền vững lịch sử khiếu nại & minh chứng lương)
    if (!existingTables.has('payroll_disputes')) {
        const createDisputesSql = `
            CREATE TABLE IF NOT EXISTS payroll_disputes (
                id INT AUTO_INCREMENT PRIMARY KEY,
                ma_nv VARCHAR(20) NOT NULL,
                thang INT NOT NULL,
                nam INT NOT NULL,
                dispute_reason TEXT NULL,
                dispute_note TEXT NULL,
                dispute_evidence_media MEDIUMTEXT NULL,
                status VARCHAR(20) NOT NULL DEFAULT 'OPEN',
                admin_response TEXT NULL,
                resolved_by VARCHAR(50) NULL,
                resolved_at DATETIME NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                INDEX idx_pd_emp_period (ma_nv, nam, thang),
                INDEX idx_pd_status (status, nam, thang)
            ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
        `;
        try {
            await execMigrationSql(dbPool, createDisputesSql);
            existingTables.add('payroll_disputes');
            addedColumns.push('payroll_disputes (table)');
        } catch (err) {
            console.error('[MIGRATION ERROR]', {
                dbName,
                table: 'payroll_disputes',
                code: err.code || null,
                errno: err.errno || null,
                sqlMessage: err.sqlMessage || err.message
            });
            throw err;
        }
    }

    await ensureTableColumns('payroll_disputes', [
        { name: 'dispute_reason', definition: 'TEXT NULL' },
        { name: 'dispute_note', definition: 'TEXT NULL' },
        { name: 'dispute_evidence_media', definition: 'MEDIUMTEXT NULL' },
        { name: 'status', definition: "VARCHAR(20) NOT NULL DEFAULT 'OPEN'" },
        { name: 'admin_response', definition: 'TEXT NULL' },
        { name: 'resolved_by', definition: 'VARCHAR(50) NULL' },
        { name: 'resolved_at', definition: 'DATETIME NULL' },
        { name: 'created_at', definition: 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP' }
    ]);
    await ensureTableIndex('payroll_disputes', 'idx_pd_emp_period', 'ma_nv, nam, thang');
    await ensureTableIndex('payroll_disputes', 'idx_pd_status', 'status, nam, thang');

    // 1. Đảm bảo bảng user_device_logs tồn tại (V70)
    if (!existingTables.has('user_device_logs')) {
        const createUdlSql = `
            CREATE TABLE IF NOT EXISTS user_device_logs (
                id BIGINT AUTO_INCREMENT PRIMARY KEY,
                employee_id VARCHAR(20) NOT NULL,
                device_id VARCHAR(128) NOT NULL,
                device_name VARCHAR(255) NULL,
                action_type VARCHAR(20) NOT NULL DEFAULT 'LOGIN',
                warning_type VARCHAR(40) NOT NULL DEFAULT 'NONE',
                shared_with_user_id VARCHAR(20) NULL,
                shared_with_user_label VARCHAR(255) NULL,
                ip_address VARCHAR(64) NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                INDEX idx_udl_emp_created (employee_id, created_at),
                INDEX idx_udl_device_created (device_id, created_at)
            ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
        `;
        try {
            await execMigrationSql(dbPool, createUdlSql);
            existingTables.add('user_device_logs');
            addedColumns.push('user_device_logs (table)');
        } catch (err) {
            console.error('[MIGRATION ERROR]', {
                dbName,
                table: 'user_device_logs',
                code: err.code || null,
                errno: err.errno || null,
                sqlMessage: err.sqlMessage || err.message
            });
            throw err;
        }
    }

    await ensureTableColumns('user_device_logs', [
        { name: 'device_name', definition: 'VARCHAR(255) NULL' },
        { name: 'action_type', definition: "VARCHAR(20) NOT NULL DEFAULT 'LOGIN'" },
        { name: 'warning_type', definition: "VARCHAR(40) NOT NULL DEFAULT 'NONE'" },
        { name: 'shared_with_user_id', definition: 'VARCHAR(20) NULL' },
        { name: 'shared_with_user_label', definition: 'VARCHAR(255) NULL' },
        { name: 'ip_address', definition: 'VARCHAR(64) NULL' },
        { name: 'created_at', definition: 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP' }
    ]);

    // 1b. Đảm bảo bảng user_device_sessions tồn tại (V73 Facebook-style sessions, max 5/user)
    if (!existingTables.has('user_device_sessions')) {
        const createUdsSql = `
            CREATE TABLE IF NOT EXISTS user_device_sessions (
                id BIGINT AUTO_INCREMENT PRIMARY KEY,
                user_id VARCHAR(64) NOT NULL,
                user_role VARCHAR(20) NOT NULL DEFAULT 'worker',
                device_id VARCHAR(128) NOT NULL,
                device_name VARCHAR(255) NOT NULL,
                device_type VARCHAR(32) NULL,
                ip_address VARCHAR(64) NULL,
                last_action VARCHAR(32) NOT NULL DEFAULT 'LOGIN',
                warning_type VARCHAR(40) NOT NULL DEFAULT 'NONE',
                shared_with_user_id VARCHAR(64) NULL,
                shared_with_user_name VARCHAR(255) NULL,
                is_active TINYINT(1) NOT NULL DEFAULT 1,
                last_seen_at DATETIME NOT NULL,
                logged_out_at DATETIME NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                UNIQUE KEY uniq_uds_user_device (user_id, device_id),
                INDEX idx_uds_user_seen (user_id, last_seen_at),
                INDEX idx_uds_device_seen (device_id, last_seen_at)
            ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
        `;
        try {
            await execMigrationSql(dbPool, createUdsSql);
            existingTables.add('user_device_sessions');
            addedColumns.push('user_device_sessions (table)');
        } catch (err) {
            console.error('[MIGRATION ERROR]', {
                dbName,
                table: 'user_device_sessions',
                code: err.code || null,
                errno: err.errno || null,
                sqlMessage: err.sqlMessage || err.message
            });
            throw err;
        }
    }

    await ensureTableColumns('user_device_sessions', [
        { name: 'user_role', definition: "VARCHAR(20) NOT NULL DEFAULT 'worker'" },
        { name: 'device_type', definition: 'VARCHAR(32) NULL' },
        { name: 'ip_address', definition: 'VARCHAR(64) NULL' },
        { name: 'last_action', definition: "VARCHAR(32) NOT NULL DEFAULT 'LOGIN'" },
        { name: 'warning_type', definition: "VARCHAR(40) NOT NULL DEFAULT 'NONE'" },
        { name: 'shared_with_user_id', definition: 'VARCHAR(64) NULL' },
        { name: 'shared_with_user_name', definition: 'VARCHAR(255) NULL' },
        { name: 'is_active', definition: 'TINYINT(1) NOT NULL DEFAULT 1' },
        { name: 'last_seen_at', definition: 'DATETIME NOT NULL' },
        { name: 'logged_out_at', definition: 'DATETIME NULL' }
    ]);

    // 2. Bảng requests (V71 full datetime, units/hours, shift_scope, approved_by + upgrade ENUM)
    const reqCols = await ensureTableColumns('requests', [
        { name: 'advance_amount', definition: 'DECIMAL(12,0) DEFAULT 0' },
        { name: 'correction_mode', definition: 'VARCHAR(30) NULL' },
        { name: 'check_in_time', definition: 'VARCHAR(10) NULL' },
        { name: 'check_out_time', definition: 'VARCHAR(10) NULL' },
        { name: 'evidence_image', definition: 'MEDIUMTEXT NULL' },
        { name: 'processed_at', definition: 'DATETIME NULL' },
        { name: 'processed_by', definition: 'VARCHAR(50) NULL' },
        { name: 'reject_reason', definition: 'TEXT NULL' },
        { name: 'start_datetime', definition: 'DATETIME NULL' },
        { name: 'end_datetime', definition: 'DATETIME NULL' },
        { name: 'estimated_units', definition: 'DECIMAL(4,2) DEFAULT NULL' },
        { name: 'estimated_hours', definition: 'DECIMAL(6,2) DEFAULT NULL' },
        { name: 'shift_scope', definition: 'VARCHAR(30) NULL' },
        { name: 'approved_by', definition: 'VARCHAR(50) NULL' }
    ]);

    for (const typeColName of ['request_type', 'type']) {
        const colInfo = reqCols.get(typeColName);
        if (colInfo && String(colInfo.DATA_TYPE || '').toLowerCase() === 'enum') {
            const isNullable = String(colInfo.IS_NULLABLE || '').toUpperCase() === 'YES';
            const alterTypeSql = `ALTER TABLE \`requests\` MODIFY COLUMN \`${typeColName}\` VARCHAR(50) ${isNullable ? 'NULL' : 'NOT NULL'}`;
            try {
                await execMigrationSql(dbPool, alterTypeSql);
                modifiedColumns.push(`requests.${typeColName}->VARCHAR(50)`);
            } catch (err) {
                console.error('[MIGRATION ERROR]', {
                    dbName,
                    table: 'requests',
                    column: typeColName,
                    sql: alterTypeSql,
                    code: err.code || null,
                    errno: err.errno || null,
                    sqlMessage: err.sqlMessage || err.message
                });
                throw err;
            }
        }
    }

    await ensureTableIndex('requests', 'idx_req_start_end', 'employee_id, start_datetime, end_datetime');

    // 3. Bảng attendance_logs
    await ensureTableColumns('attendance_logs', [
        { name: 'morning_worked_minutes', definition: 'INT DEFAULT 0' },
        { name: 'afternoon_worked_minutes', definition: 'INT DEFAULT 0' },
        { name: 'work_credit', definition: 'DECIMAL(4,2) NULL' },
        { name: 'duration_status', definition: 'VARCHAR(40) NULL' },
        { name: 'check_in_device_id', definition: 'VARCHAR(128) NULL' },
        { name: 'check_in_device_name', definition: 'VARCHAR(255) NULL' },
        { name: 'check_in_device_warning', definition: 'VARCHAR(64) NULL' },
        { name: 'check_out_device_id', definition: 'VARCHAR(128) NULL' },
        { name: 'check_out_device_name', definition: 'VARCHAR(255) NULL' },
        { name: 'check_out_device_warning', definition: 'VARCHAR(64) NULL' },
        { name: 'device_warning_note', definition: 'VARCHAR(500) NULL' },
        { name: 'location_source', definition: "VARCHAR(20) DEFAULT 'raw'" },
        { name: 'is_low_trust', definition: 'TINYINT(1) DEFAULT 0' },
        { name: 'late_minutes', definition: 'INT DEFAULT 0' },
        { name: 'early_leave_minutes', definition: 'INT DEFAULT 0' },
        { name: 'work_hours', definition: 'DECIMAL(5,2) DEFAULT 0' },
        { name: 'location_name', definition: 'VARCHAR(150) NULL' },
        { name: 'field_note', definition: 'TEXT NULL' },
        { name: 'work_location_type', definition: "VARCHAR(30) DEFAULT 'OFFICE'" },
        { name: 'shift_type', definition: "VARCHAR(30) DEFAULT 'FULL_DAY'" },
        { name: 'proxy_by', definition: 'VARCHAR(50) NULL' },
        { name: 'proxy_note', definition: 'VARCHAR(255) NULL' },
        { name: 'linked_request_ids', definition: 'VARCHAR(255) NULL' }
    ]);

    await ensureTableColumns('attendance', [
        { name: 'dispute_status', definition: 'VARCHAR(20) NULL' },
        { name: 'payment_status', definition: "VARCHAR(20) DEFAULT 'UNPAID'" }
    ]);
    await ensureTableIndex('attendance', 'idx_att_dispute_period', 'dispute_status, nam, thang');
    await ensureTableIndex('attendance', 'idx_att_pay_period', 'nam, thang, payment_status');

    // 4. Bảng company_settings
    await ensureTableColumns('company_settings', [
        { name: 'late_policy_type', definition: "VARCHAR(30) DEFAULT 'NONE'" },
        { name: 'free_late_occurrences', definition: 'INT DEFAULT 0' },
        { name: 'late_penalty_per_minute', definition: 'DECIMAL(15,2) NULL' },
        { name: 'late_penalty_amount', definition: 'DECIMAL(15,2) NULL' },
        { name: 'max_late_minutes_for_half_day', definition: 'INT DEFAULT 60' },
        { name: 'probation_allowance_full', definition: 'TINYINT(1) DEFAULT 1' },
        { name: 'ot_calculation_mode', definition: "VARCHAR(30) DEFAULT 'REQUIRE_APPROVAL'" },
        { name: 'free_late_exempts_halfday', definition: 'TINYINT(1) DEFAULT 0' },
        { name: 'negative_salary_policy', definition: "VARCHAR(30) DEFAULT 'CLAMP_ZERO'" },
        { name: 'allowance_presets', definition: 'TEXT NULL' },
        { name: 'monthly_paid_leave_limit', definition: 'DECIMAL(4,1) NOT NULL DEFAULT 1.0' },
        { name: 'early_penalty_per_minute', definition: 'DECIMAL(15,2) DEFAULT 0' },
        // V78 MISA AMIS Attendance & Payroll Policy Columns
        { name: 'saturday_mode', definition: "VARCHAR(20) DEFAULT 'FULL'" },
        { name: 'standard_workdays_mode', definition: "VARCHAR(30) DEFAULT 'CALENDAR'" },
        { name: 'workday_credit_mode', definition: "VARCHAR(30) DEFAULT 'PROPORTIONAL_MINUTES'" },
        { name: 'grace_mode', definition: "VARCHAR(20) DEFAULT 'DEDUCT_GRACE'" },
        { name: 'early_grace_minutes', definition: 'INT DEFAULT 0' },
        { name: 'forgot_checkout_policy', definition: "VARCHAR(30) DEFAULT 'INCOMPLETE_ZERO'" },
        { name: 'holiday_work_pay_mode', definition: "VARCHAR(30) DEFAULT 'BLLD_400'" },
        { name: 'leave_quota_mode', definition: "VARCHAR(20) DEFAULT 'ANNUAL_POOL'" },
        { name: 'bhxh_min_unpaid_exempt_days', definition: 'INT DEFAULT 14' },
        { name: 'punch_debounce_minutes', definition: 'INT DEFAULT 3' },
        { name: 'punch_mode', definition: "VARCHAR(20) DEFAULT 'TWO_PUNCH'" },
        { name: 'night_shift_bonus_percent', definition: 'DECIMAL(5,2) DEFAULT 30.00' },
        { name: 'allow_flexible_makeup', definition: 'TINYINT(1) DEFAULT 0' },
        { name: 'misa_v78_migrated', definition: 'TINYINT(1) NOT NULL DEFAULT 0' }
    ]);

    await ensureTableColumns('public_holidays', [
        { name: 'is_compensatory', definition: 'TINYINT(1) NOT NULL DEFAULT 0' }
    ]);

    // V78 MISA AMIS Tables: attendance_events, compensation_history, payroll_items, payroll_adjustments, employee_leave_balances
    const v78Tables = [
        {
            name: 'attendance_events',
            ddl: `CREATE TABLE IF NOT EXISTS attendance_events (
                id BIGINT AUTO_INCREMENT PRIMARY KEY,
                employee_id VARCHAR(20) NOT NULL,
                record_date DATE NOT NULL,
                event_time VARCHAR(20) NOT NULL,
                event_datetime DATETIME NOT NULL,
                punch_type VARCHAR(20) NOT NULL DEFAULT 'PUNCH',
                source VARCHAR(32) NOT NULL DEFAULT 'MOBILE_APP',
                work_location_type VARCHAR(30) DEFAULT 'OFFICE',
                location_name VARCHAR(150) NULL,
                lat DECIMAL(10,8) NULL,
                lng DECIMAL(11,8) NULL,
                device_id VARCHAR(128) NULL,
                device_name VARCHAR(255) NULL,
                is_ignored TINYINT(1) NOT NULL DEFAULT 0,
                ignore_reason VARCHAR(64) NULL,
                linked_request_id INT NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                INDEX idx_ae_emp_date (employee_id, record_date, event_datetime)
            ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
        },
        {
            name: 'compensation_history',
            ddl: `CREATE TABLE IF NOT EXISTS compensation_history (
                id INT AUTO_INCREMENT PRIMARY KEY,
                ma_nv VARCHAR(20) NOT NULL,
                effective_from DATE NOT NULL,
                effective_to DATE NULL,
                luong_cb DECIMAL(15,2) NOT NULL DEFAULT 0,
                allowances_json TEXT NULL,
                has_insurance TINYINT(1) NOT NULL DEFAULT 1,
                note VARCHAR(255) NULL,
                created_by VARCHAR(50) NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                INDEX idx_ch_emp_eff (ma_nv, effective_from, effective_to)
            ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
        },
        {
            name: 'payroll_items',
            ddl: `CREATE TABLE IF NOT EXISTS payroll_items (
                id BIGINT AUTO_INCREMENT PRIMARY KEY,
                ma_nv VARCHAR(20) NOT NULL,
                thang INT NOT NULL,
                nam INT NOT NULL,
                snapshot_version INT NOT NULL DEFAULT 1,
                is_locked TINYINT(1) NOT NULL DEFAULT 1,
                base_salary DECIMAL(15,2) NOT NULL DEFAULT 0,
                standard_work_days DECIMAL(5,2) NOT NULL DEFAULT 26,
                actual_work_days DECIMAL(6,2) NOT NULL DEFAULT 0,
                gross_salary DECIMAL(15,2) NOT NULL DEFAULT 0,
                total_insurance DECIMAL(15,2) NOT NULL DEFAULT 0,
                net_salary DECIMAL(15,2) NOT NULL DEFAULT 0,
                carry_over_debt DECIMAL(15,2) NOT NULL DEFAULT 0,
                payload_json LONGTEXT NOT NULL,
                locked_by VARCHAR(50) NULL,
                locked_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                UNIQUE KEY uniq_pi_emp_period (ma_nv, nam, thang),
                INDEX idx_pi_period (nam, thang)
            ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
        },
        {
            name: 'payroll_adjustments',
            ddl: `CREATE TABLE IF NOT EXISTS payroll_adjustments (
                id BIGINT AUTO_INCREMENT PRIMARY KEY,
                ma_nv VARCHAR(20) NOT NULL,
                source_month INT NOT NULL,
                source_year INT NOT NULL,
                target_month INT NOT NULL,
                target_year INT NOT NULL,
                adjustment_type VARCHAR(32) NOT NULL DEFAULT 'CORRECTION',
                amount DECIMAL(15,2) NOT NULL DEFAULT 0,
                reason VARCHAR(255) NULL,
                status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
                created_by VARCHAR(50) NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                INDEX idx_pa_emp_target (ma_nv, target_year, target_month, status)
            ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
        },
        {
            name: 'employee_leave_balances',
            ddl: `CREATE TABLE IF NOT EXISTS employee_leave_balances (
                id INT AUTO_INCREMENT PRIMARY KEY,
                ma_nv VARCHAR(20) NOT NULL,
                year INT NOT NULL,
                entitled_days DECIMAL(5,2) NOT NULL DEFAULT 12.00,
                carry_over_days DECIMAL(5,2) NOT NULL DEFAULT 0.00,
                used_days DECIMAL(5,2) NOT NULL DEFAULT 0.00,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                UNIQUE KEY uniq_elb_emp_year (ma_nv, year)
            ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
        }
    ];
    for (const tbl of v78Tables) {
        if (!existingTables.has(tbl.name)) {
            await execMigrationSql(dbPool, tbl.ddl);
            existingTables.add(tbl.name);
            addedColumns.push(`${tbl.name} (table)`);
        }
    }

    // 5. Bảng employees (và bảng users nếu có)
    const userDeviceAndAuthColumns = [
        { name: 'must_change_password', definition: 'TINYINT(1) DEFAULT 0' },
        { name: 'bound_device_id', definition: 'VARCHAR(100) NULL' },
        { name: 'bound_device_name', definition: 'VARCHAR(150) NULL' },
        { name: 'device_binding_mode', definition: "VARCHAR(20) DEFAULT 'recording'" },
        { name: 'pending_device_id', definition: 'VARCHAR(100) NULL' },
        { name: 'pending_device_name', definition: 'VARCHAR(150) NULL' },
        { name: 'device_change_reason', definition: 'TEXT NULL' },
        { name: 'known_devices_json', definition: 'TEXT NULL' },
        { name: 'multi_device_alert', definition: 'TINYINT(1) DEFAULT 0' },
        { name: 'token_version', definition: 'INT NOT NULL DEFAULT 1' },
        { name: 'primary_device_set_at', definition: 'DATETIME NULL' },
        { name: 'last_login_device_id', definition: 'VARCHAR(128) NULL' },
        { name: 'last_login_device_name', definition: 'VARCHAR(255) NULL' },
        { name: 'last_login_at', definition: 'DATETIME NULL' }
    ];

    await ensureTableColumns('employees', [
        ...userDeviceAndAuthColumns,
        { name: 'annual_leave_quota', definition: 'DECIMAL(4,1) DEFAULT 1.0' },
        { name: 'shift_type', definition: "VARCHAR(30) DEFAULT 'FULL_DAY'" },
        { name: 'custom_start_time', definition: 'VARCHAR(10) NULL' },
        { name: 'custom_end_time', definition: 'VARCHAR(10) NULL' },
        { name: 'department', definition: "VARCHAR(120) NULL DEFAULT 'Khối Công trình'" },
        { name: 'font_scale', definition: 'INT NOT NULL DEFAULT 100' },
        { name: 'phone', definition: 'VARCHAR(30) NULL' },
        { name: 'login_username', definition: 'VARCHAR(100) NULL' },
        { name: 'theme_preference', definition: "VARCHAR(15) NOT NULL DEFAULT 'light'" },
        { name: 'custom_allowances', definition: 'TEXT NULL' },
        { name: 'deleted_at', definition: 'DATETIME NULL' },
        { name: 'termination_date', definition: 'DATE NULL' }
    ]);

    if (existingTables.has('users')) {
        await ensureTableColumns('users', userDeviceAndAuthColumns);
    }

    // 6. Bảng admins
    await ensureTableColumns('admins', [
        { name: 'must_change_password', definition: 'TINYINT(1) DEFAULT 0' },
        { name: 'token_version', definition: 'INT NOT NULL DEFAULT 1' },
        { name: 'avatar_url', definition: 'TEXT NULL' },
        { name: 'font_scale', definition: 'INT NOT NULL DEFAULT 100' },
        { name: 'phone', definition: 'VARCHAR(30) NULL' },
        { name: 'login_username', definition: 'VARCHAR(100) NULL' },
        { name: 'theme_preference', definition: "VARCHAR(15) NOT NULL DEFAULT 'light'" }
    ]);

    // 7. Backfill requests cũ còn thiếu start_datetime / end_datetime / approved_by
    let backfilledCount = 0;
    if (existingTables.has('requests')) {
        let defaultWorkStart = '08:00:00';
        let defaultWorkEnd = '17:30:00';
        if (existingTables.has('company_settings')) {
            const csRows = await execMigrationSql(dbPool, 'SELECT work_start, work_end FROM company_settings LIMIT 1').catch(() => []);
            if (csRows && csRows[0]) {
                defaultWorkStart = normalizeMigrationTimeHms(csRows[0].work_start, '08:00:00');
                defaultWorkEnd = normalizeMigrationTimeHms(csRows[0].work_end, '17:30:00');
            }
        }

        const pendingBackfill = await execMigrationSql(
            dbPool,
            `SELECT id, DATE_FORMAT(request_date, '%Y-%m-%d') AS req_ymd, check_in_time, check_out_time,
                    start_datetime, end_datetime, status, processed_by, approved_by
             FROM requests
             WHERE (start_datetime IS NULL OR end_datetime IS NULL) AND request_date IS NOT NULL
                OR (status = 'approved' AND approved_by IS NULL AND processed_by IS NOT NULL)`
        );

        for (const row of pendingBackfill || []) {
            const sets = [];
            const vals = [];
            if (row.req_ymd && /^\d{4}-\d{2}-\d{2}$/.test(String(row.req_ymd))) {
                if (row.start_datetime == null) {
                    const startHms = normalizeMigrationTimeHms(row.check_in_time, defaultWorkStart);
                    sets.push('start_datetime = ?');
                    vals.push(`${row.req_ymd} ${startHms}`);
                }
                if (row.end_datetime == null) {
                    const endHms = normalizeMigrationTimeHms(row.check_out_time, defaultWorkEnd);
                    sets.push('end_datetime = ?');
                    vals.push(`${row.req_ymd} ${endHms}`);
                }
            }
            if (String(row.status || '').toLowerCase() === 'approved' && row.approved_by == null && row.processed_by != null) {
                sets.push('approved_by = ?');
                vals.push(row.processed_by);
            }
            if (sets.length > 0) {
                vals.push(row.id);
                await execMigrationSql(dbPool, `UPDATE requests SET ${sets.join(', ')} WHERE id = ?`, vals);
                backfilledCount++;
            }
        }
    }

    // 8. V73 Backfill sạch user_device_sessions nếu bảng mới tạo còn rỗng (rút gọn tên máy, max 5/user)
    if (existingTables.has('user_device_sessions') && existingTables.has('user_device_logs')) {
        try {
            const cntRows = await execMigrationSql(dbPool, 'SELECT COUNT(*) AS cnt FROM user_device_sessions').catch(() => []);
            const hasRows = Number(cntRows?.[0]?.cnt || 0) > 0;
            if (!hasRows) {
                const { normalizeCleanDeviceName, detectDeviceType } = require('../utils/deviceIdentityHelper');
                const recentLogs = await execMigrationSql(
                    dbPool,
                    `SELECT udl.employee_id, udl.device_id, udl.device_name, udl.action_type, udl.warning_type,
                            udl.shared_with_user_id, udl.shared_with_user_label, udl.ip_address, udl.created_at,
                            COALESCE(e.role, 'worker') AS user_role, pe.ho_ten AS peer_ho_ten
                     FROM user_device_logs udl
                     LEFT JOIN employees e ON e.ma_nv = udl.employee_id
                     LEFT JOIN employees pe ON pe.ma_nv = udl.shared_with_user_id
                     ORDER BY udl.created_at DESC, udl.id DESC
                     LIMIT 300`
                ).catch(() => []);
                const perUserCount = new Map();
                const seenPairs = new Set();
                for (const row of recentLogs || []) {
                    const uid = String(row.employee_id || '').trim();
                    const did = String(row.device_id || '').trim();
                    if (!uid || !did) continue;
                    const pairKey = `${uid}::${did}`;
                    if (seenPairs.has(pairKey)) continue;
                    const c = perUserCount.get(uid) || 0;
                    if (c >= 5) continue;
                    seenPairs.add(pairKey);
                    perUserCount.set(uid, c + 1);
                    const cleanName = normalizeCleanDeviceName(row.device_name || did);
                    const isShared = String(row.warning_type || '').includes('SHARED');
                    const sharedName = isShared ? (row.peer_ho_ten || null) : null;
                    await execMigrationSql(
                        dbPool,
                        `INSERT IGNORE INTO user_device_sessions
                         (user_id, user_role, device_id, device_name, device_type, ip_address, last_action, warning_type, shared_with_user_id, shared_with_user_name, is_active, last_seen_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
                        [
                            uid,
                            row.user_role || 'worker',
                            did.slice(0, 128),
                            cleanName.slice(0, 255),
                            detectDeviceType(cleanName),
                            row.ip_address ? String(row.ip_address).slice(0, 64) : null,
                            String(row.action_type || 'LOGIN').slice(0, 32),
                            isShared ? 'SHARED_DEVICE' : 'NONE',
                            isShared ? (row.shared_with_user_id || null) : null,
                            sharedName ? String(sharedName).slice(0, 255) : null,
                            row.created_at || new Date()
                        ]
                    ).catch(() => {});
                }
            }
        } catch {}
    }

    // 9. V78 One-Time Safe Migration to MISA AMIS Phương án A defaults + Seed compensation_history & employee_leave_balances
    if (existingTables.has('company_settings')) {
        try {
            const flagRows = await execMigrationSql(dbPool, 'SELECT id, COALESCE(misa_v78_migrated, 0) AS migrated FROM company_settings LIMIT 1');
            if (flagRows && flagRows[0] && Number(flagRows[0].migrated) === 0) {
                await execMigrationSql(
                    dbPool,
                    `UPDATE company_settings
                     SET late_policy_type = 'NONE',
                         free_late_occurrences = 0,
                         ot_calculation_mode = 'REQUIRE_APPROVAL',
                         workday_credit_mode = 'PROPORTIONAL_MINUTES',
                         forgot_checkout_policy = 'INCOMPLETE_ZERO',
                         holiday_work_pay_mode = 'BLLD_400',
                         leave_quota_mode = 'ANNUAL_POOL',
                         bhxh_min_unpaid_exempt_days = 14,
                         punch_debounce_minutes = COALESCE(punch_debounce_minutes, 3),
                         night_shift_bonus_percent = COALESCE(night_shift_bonus_percent, 30.00),
                         misa_v78_migrated = 1
                     WHERE id = ?`,
                    [flagRows[0].id]
                );
                if (existingTables.has('compensation_history') && existingTables.has('employees')) {
                    const compCnt = await execMigrationSql(dbPool, 'SELECT COUNT(*) AS cnt FROM compensation_history');
                    if (Number(compCnt?.[0]?.cnt || 0) === 0) {
                        await execMigrationSql(
                            dbPool,
                            `INSERT INTO compensation_history (ma_nv, effective_from, effective_to, luong_cb, allowances_json, has_insurance, note, created_by)
                             SELECT ma_nv, COALESCE(ngay_bat_dau_lam, CURDATE()), NULL, COALESCE(luong_cb, 0), custom_allowances, COALESCE(has_insurance, 1), 'Khởi tạo V78 MISA AMIS', 'system'
                             FROM employees
                             WHERE (role IS NULL OR role != 'admin') AND deleted_at IS NULL`
                        );
                    }
                }
                if (existingTables.has('employee_leave_balances') && existingTables.has('employees')) {
                    const curYear = new Date().getFullYear();
                    await execMigrationSql(
                        dbPool,
                        `INSERT IGNORE INTO employee_leave_balances (ma_nv, year, entitled_days, carry_over_days, used_days)
                         SELECT ma_nv, ?, 12.00, 0.00, 0.00
                         FROM employees
                         WHERE (role IS NULL OR role != 'admin') AND deleted_at IS NULL`,
                        [curYear]
                    );
                }
                backfilledCount += 1;
            }
        } catch (v78Err) {
            console.warn('[MIGRATION WARN] V78 one-time MISA AMIS seed skipped:', v78Err?.message || v78Err);
        }
    }

    const summaryParts = [...addedColumns, ...modifiedColumns, ...addedIndexes];
    console.log(
        `[MIGRATION] DB=${dbName} - Checked/Applied V70-V78 MISA AMIS schema OK (added: [${summaryParts.join(', ')}], backfilled: ${backfilledCount})`
    );
    return { dbName, addedColumns, modifiedColumns, addedIndexes, backfilledCount };
}

module.exports = {
    initDatabase,
    ensureProductionSchemaUpToDate
};
