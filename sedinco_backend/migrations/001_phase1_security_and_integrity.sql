-- Migration 001: Phase 1 Security & Payroll Integrity
-- Portable across BOTH MySQL 8 and TiDB Cloud (uses INFORMATION_SCHEMA directives instead of engine-specific IF NOT EXISTS DDL).
-- Purely additive & idempotent: never drops or truncates existing data.

CREATE TABLE IF NOT EXISTS revoked_tokens (
    token_hash CHAR(64) PRIMARY KEY,
    actor_id VARCHAR(64) NULL,
    expires_at DATETIME NOT NULL,
    revoked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_revoked_expires (expires_at)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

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
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Declarative INFORMATION_SCHEMA-guarded operations executed by scripts/migrate.js
-- @ensure-column employees deleted_at DATETIME NULL
-- @ensure-column attendance dispute_status VARCHAR(20) NULL
-- @ensure-column attendance payment_status VARCHAR(20) DEFAULT 'UNPAID'
-- @ensure-index attendance idx_att_dispute_period (dispute_status, nam, thang)
-- @ensure-index attendance idx_att_pay_period (nam, thang, payment_status)
