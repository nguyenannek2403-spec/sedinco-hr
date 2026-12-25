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
    'revoked_tokens',
    'payroll_disputes',
    'media_assets',
    'media_upload_events',
    'media_usage_snapshots',
    'user_device_logs',
    'user_device_sessions',
    'attendance_events',
    'compensation_history',
    'payroll_items',
    'payroll_adjustments',
    'employee_leave_balances'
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

    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;
    server.requestTimeout = 30000;

    let shuttingDown = false;
    const shutdown = async (signal = 'SIGTERM', { exitProcess = true } = {}) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`🛑 [SHUTDOWN] Nhận tín hiệu ${signal}, bắt đầu đóng máy chủ an toàn...`);

        const forceTimer = setTimeout(() => {
            console.error('❌ [SHUTDOWN] Quá thời gian chờ đóng kết nối, thoát cưỡng bức.');
            if (exitProcess) process.exit(1);
        }, 10000);
        if (typeof forceTimer.unref === 'function') forceTimer.unref();

        try {
            try {
                const attendanceService = require('./services/attendanceService');
                if (typeof attendanceService.stopDailyAttendanceSettlementScheduler === 'function') {
                    attendanceService.stopDailyAttendanceSettlementScheduler();
                }
            } catch {}
            try {
                const cloudinaryUsageMonitor = require('./services/cloudinaryUsageMonitor');
                if (typeof cloudinaryUsageMonitor.stopBackgroundSyncScheduler === 'function') {
                    cloudinaryUsageMonitor.stopBackgroundSyncScheduler();
                }
            } catch {}

            if (server && typeof server.close === 'function') {
                await new Promise((resolve) => server.close(() => resolve()));
            }
            try {
                const bcryptWorkerPool = require('./utils/bcryptWorkerPool');
                if (typeof bcryptWorkerPool.terminate === 'function') {
                    await bcryptWorkerPool.terminate();
                }
            } catch {}
            try {
                const { closePool } = require('./config/db');
                if (typeof closePool === 'function') {
                    await closePool();
                } else if (pool && typeof pool.end === 'function') {
                    await new Promise((resolve) => pool.end(() => resolve()));
                }
            } catch {}

            clearTimeout(forceTimer);
            console.log('✅ [SHUTDOWN] Đã đóng HTTP Server, Worker Pool và MySQL Pool an toàn.');
            if (exitProcess) process.exit(0);
        } catch (err) {
            clearTimeout(forceTimer);
            console.error('❌ [SHUTDOWN ERROR]', err?.message || err);
            if (exitProcess) process.exit(1);
        }
    };

    server.gracefulShutdown = shutdown;
    process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
    process.once('SIGINT', () => { void shutdown('SIGINT'); });

    return server;
}

const serverPromise = bootstrapServer();
module.exports = serverPromise;
