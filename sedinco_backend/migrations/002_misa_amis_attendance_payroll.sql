-- Migration 002: V78 MISA AMIS Attendance Events, Compensation History, Leave Pool, Payroll Snapshots & Adjustments
-- Portable across BOTH MySQL 8 and TiDB Cloud. Purely additive & idempotent.

CREATE TABLE IF NOT EXISTS attendance_events (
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
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS compensation_history (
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
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payroll_items (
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
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payroll_adjustments (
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
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS employee_leave_balances (
    id INT AUTO_INCREMENT PRIMARY KEY,
    ma_nv VARCHAR(20) NOT NULL,
    year INT NOT NULL,
    entitled_days DECIMAL(5,2) NOT NULL DEFAULT 12.00,
    carry_over_days DECIMAL(5,2) NOT NULL DEFAULT 0.00,
    used_days DECIMAL(5,2) NOT NULL DEFAULT 0.00,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_elb_emp_year (ma_nv, year)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Additive MISA AMIS configuration & lifecycle columns
-- @ensure-column employees termination_date DATE NULL
-- @ensure-column public_holidays is_compensatory TINYINT(1) NOT NULL DEFAULT 0
-- @ensure-column company_settings saturday_mode VARCHAR(20) DEFAULT 'FULL'
-- @ensure-column company_settings standard_workdays_mode VARCHAR(30) DEFAULT 'CALENDAR'
-- @ensure-column company_settings workday_credit_mode VARCHAR(30) DEFAULT 'PROPORTIONAL_MINUTES'
-- @ensure-column company_settings grace_mode VARCHAR(20) DEFAULT 'DEDUCT_GRACE'
-- @ensure-column company_settings early_grace_minutes INT DEFAULT 0
-- @ensure-column company_settings forgot_checkout_policy VARCHAR(30) DEFAULT 'INCOMPLETE_ZERO'
-- @ensure-column company_settings holiday_work_pay_mode VARCHAR(30) DEFAULT 'BLLD_400'
-- @ensure-column company_settings leave_quota_mode VARCHAR(20) DEFAULT 'ANNUAL_POOL'
-- @ensure-column company_settings bhxh_min_unpaid_exempt_days INT DEFAULT 14
-- @ensure-column company_settings punch_debounce_minutes INT DEFAULT 3
-- @ensure-column company_settings punch_mode VARCHAR(20) DEFAULT 'TWO_PUNCH'
-- @ensure-column company_settings night_shift_bonus_percent DECIMAL(5,2) DEFAULT 30.00
-- @ensure-column company_settings allow_flexible_makeup TINYINT(1) DEFAULT 0
-- @ensure-column company_settings misa_v78_migrated TINYINT(1) NOT NULL DEFAULT 0
