const app = require('./app');
const env = require('./config/env');
const { pool, dbConfig } = require('./config/db');
const { initDatabase, ensureProductionSchemaUpToDate } = require('./database/initDb');

const REQUIRED_TABLES = [
    'employees',
    'company_settings',
    'attendance',
    'attendance_logs',
    'requests',
    'public_holidays',
    'admins',
    'departments',
    'period_locks',
    'payroll_periods',
    'accountant_permissions',
    'audit_logs',
    'user_notifications',
    'ot_registrations',
    'login_rate_limits',
    'idempotency_keys',
    'media_assets',
    'media_upload_events',
    'media_usage_snapshots',
    'user_device_logs',
    'user_device_sessions'
];

function toPromiseClient(client) {
    return typeof client?.promise === 'function' ? client.promise() : client;
}

async function verifySchemaReadiness(conn) {
    const pConn = toPromiseClient(conn);
    const [rows] = await pConn.query('SHOW TABLES');
    const existingTables = rows.map(r => Object.values(r)[0].toLowerCase());
    const missingTables = REQUIRED_TABLES.filter(t => !existingTables.includes(t.toLowerCase()));
    if (missingTables.length > 0) {
        console.error('=============================================================================');
        console.error(`❌ [LỖI KHỞI ĐỘNG CSDL] THIẾU BẢNG BẮT BUỘC TRÊN MÔI TRƯỜNG ${String(env.NODE_ENV).toUpperCase()}`);
        console.error(`   Các bảng còn thiếu (${missingTables.length}/${REQUIRED_TABLES.length}): ${missingTables.join(', ')}`);
        console.error('=============================================================================');
        throw new Error(`Missing required tables: ${missingTables.join(', ')}`);
    }
    console.log(`✅ [SCHEMA READY] CSDL hợp lệ: Đủ ${REQUIRED_TABLES.length}/${REQUIRED_TABLES.length} bảng quan hệ.`);
}

async function bootstrapServer() {
    let conn = null;
    try {
        const pPool = toPromiseClient(pool);
        conn = await pPool.getConnection();
        console.log(`✅ Đã kết nối MySQL Pool thành công (${dbConfig.host}:${dbConfig.port}/${dbConfig.database})!`);

        // Luôn chạy kiểm tra & nâng cấp schema TiDB/MySQL tự động TRƯỚC KHI mở cổng app.listen()
        await ensureProductionSchemaUpToDate(pool);

        if (env.NODE_ENV === 'staging' || env.NODE_ENV === 'production') {
            await verifySchemaReadiness(conn);
        } else {
            conn.release();
            conn = null;
            await initDatabase();
        }
    } catch (bootErr) {
        console.error('❌ [BOOT ERROR] Khởi tạo CSDL thất bại:', bootErr?.code || '', bootErr?.sqlMessage || bootErr?.message || bootErr);
        if (env.NODE_ENV === 'staging' || env.NODE_ENV === 'production') {
            process.exit(1);
        }
    } finally {
        if (conn) {
            try { conn.release(); } catch {}
        }
    }

    const server = app.listen(env.PORT, () => {
        console.log(`🚀 Sedinco HR Backend API đang chạy tại cổng ${env.PORT} [${env.NODE_ENV}]`);
        try {
            const cloudinaryUsageMonitor = require('./services/cloudinaryUsageMonitor');
            cloudinaryUsageMonitor.startBackgroundSyncScheduler();
        } catch {}
        try {
            const attendanceService = require('./services/attendanceService');
            attendanceService.startDailyAttendanceSettlementScheduler();
        } catch {}
    });

    return server;
}

const serverPromise = bootstrapServer();
module.exports = serverPromise;
