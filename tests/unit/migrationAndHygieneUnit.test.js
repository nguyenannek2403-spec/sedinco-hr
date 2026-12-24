/**
 * Task 7: Versioned SQL Migrations & Code Hygiene Unit Tests
 * Zero-DB standalone test suite.
 */
process.env.NODE_ENV = 'test';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const repoRoot = path.resolve(__dirname, '../..');
const backendRoot = path.join(repoRoot, 'sedinco_backend');
const migrationsDir = path.join(backendRoot, 'migrations');

const results = [];
async function runCase(id, name, fn) {
    try {
        await fn();
        results.push({ id, name, status: 'PASS' });
    } catch (err) {
        results.push({ id, name, status: 'FAIL', error: err.message });
    }
}

function readSrc(relPath) {
    return fs.readFileSync(path.join(backendRoot, relPath), 'utf8');
}

function findAllMatches(src, regex) {
    const matches = [];
    const lines = src.split(/\r?\n/);
    let m;
    const globalRe = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
    while ((m = globalRe.exec(src))) {
        const line = src.slice(0, m.index).split(/\r?\n/).length;
        matches.push({ line, text: (lines[line - 1] || '').trim(), match: m[0].replace(/\s+/g, ' ') });
    }
    return matches;
}

(async () => {
    const migrateModPath = path.join(backendRoot, 'scripts/migrate.js');

    await runCase('MIG-01', 'migrate.js exports splitSqlStatements, parseMigrationDirectives, loadMigrationFiles, runMigrations', () => {
        const mod = require(migrateModPath);
        assert.strictEqual(typeof mod.splitSqlStatements, 'function');
        assert.strictEqual(typeof mod.parseMigrationDirectives, 'function');
        assert.strictEqual(typeof mod.loadMigrationFiles, 'function');
        assert.strictEqual(typeof mod.runMigrations, 'function');
    });

    await runCase('MIG-02', 'splitSqlStatements handles comments, quotes, escaped quotes, backticks, and empty chunks', () => {
        const { splitSqlStatements } = require(migrateModPath);
        const sql = `
            -- leading comment; with semicolon
            # hash comment; ignored
            /* block comment;
               multi-line */
            CREATE TABLE IF NOT EXISTS t1 (
                id INT PRIMARY KEY,
                note VARCHAR(100) DEFAULT 'a;b''c\\';d',
                label VARCHAR(50) DEFAULT "x;y""z"
            );
            ;
            -- trailing comment only
            CREATE INDEX \`idx;odd\` ON t1 (id);
        `;
        const stmts = splitSqlStatements(sql);
        assert.strictEqual(stmts.length, 2, `Expected 2 statements, got ${stmts.length}: ${JSON.stringify(stmts)}`);
        assert(stmts[0].startsWith('CREATE TABLE IF NOT EXISTS t1'));
        assert(stmts[0].includes("'a;b''c\\';d'"));
        assert(stmts[0].includes('"x;y""z"'));
        assert(!stmts[0].endsWith(';'));
        assert(stmts[1].includes('`idx;odd`'));
    });

    await runCase('MIG-03', 'parseMigrationDirectives parses @ensure-column and @ensure-index and rejects unsafe identifiers', () => {
        const { parseMigrationDirectives } = require(migrateModPath);
        const directives = parseMigrationDirectives(`
            -- @ensure-column employees deleted_at DATETIME NULL
            -- @ensure-index attendance idx_att_dispute_period (dispute_status, nam, thang)
            -- @ensure-index attendance idx_att_pay_period (nam, thang, payment_status)
        `);
        assert.strictEqual(directives.length, 3);
        assert.deepStrictEqual(directives[0], {
            type: 'ensure-column',
            table: 'employees',
            column: 'deleted_at',
            definition: 'DATETIME NULL'
        });
        assert.deepStrictEqual(directives[1], {
            type: 'ensure-index',
            table: 'attendance',
            index: 'idx_att_dispute_period',
            columns: 'dispute_status, nam, thang'
        });
        assert.throws(() => parseMigrationDirectives('-- @ensure-column employees;DROP deleted_at DATETIME NULL'));
        assert.throws(() => parseMigrationDirectives('-- @ensure-column employees deleted_at DATETIME NULL; DROP TABLE x'));
        assert.throws(() => parseMigrationDirectives('-- @ensure-index attendance idx_bad (col; DROP TABLE x)'));
    });

    await runCase('MIG-04', '001_phase1_security_and_integrity.sql exists, is idempotent, portable across MySQL 8 and TiDB Cloud, and never drops data', () => {
        const { loadMigrationFiles, parseMigrationDirectives, splitSqlStatements } = require(migrateModPath);
        const files = loadMigrationFiles(migrationsDir);
        const first = files.find((f) => f.filename === '001_phase1_security_and_integrity.sql');
        assert(first, 'Expected 001_phase1_security_and_integrity.sql in sedinco_backend/migrations/');
        assert(/^[a-f0-9]{64}$/.test(first.checksum), 'Expected 64-char SHA-256 hex checksum');

        const sql = first.sql;
        const execSql = splitSqlStatements(sql).join('\n');
        assert(/CREATE TABLE IF NOT EXISTS revoked_tokens/i.test(execSql));
        assert(/CREATE TABLE IF NOT EXISTS payroll_disputes/i.test(execSql));
        assert(/ma_nv\s+VARCHAR\(20\)\s+NOT NULL/i.test(execSql));
        assert(/resolved_by\s+VARCHAR\(50\)\s+NULL/i.test(execSql));

        // MySQL 8 portability & non-destructive guarantees (checked on executable SQL, not comments)
        assert(!/ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS/i.test(execSql), 'MySQL 8 does not support ADD COLUMN IF NOT EXISTS');
        assert(!/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS/i.test(execSql), 'MySQL 8 does not support CREATE INDEX IF NOT EXISTS');
        assert(!/\bDROP\s+TABLE\b|\bDROP\s+COLUMN\b|\bTRUNCATE\b/i.test(execSql), 'Migration must never drop data');

        const directives = parseMigrationDirectives(sql);
        assert(directives.some((d) => d.type === 'ensure-column' && d.table === 'employees' && d.column === 'deleted_at'));
        assert(directives.some((d) => d.type === 'ensure-index' && d.table === 'attendance' && d.index === 'idx_att_dispute_period'));
        assert(directives.some((d) => d.type === 'ensure-index' && d.table === 'attendance' && d.index === 'idx_att_pay_period'));
    });

    await runCase('MIG-05', 'runMigrations applies once, skips on rerun, uses INFORMATION_SCHEMA guards, and detects checksum drift', async () => {
        const { runMigrations } = require(migrateModPath);
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sedinco-mig-test-'));
        try {
            const migFile = path.join(tmpDir, '001_test.sql');
            const sqlV1 = [
                'CREATE TABLE IF NOT EXISTS foo (id INT PRIMARY KEY);',
                '-- @ensure-column foo deleted_at DATETIME NULL',
                '-- @ensure-index foo idx_foo_del (deleted_at)'
            ].join('\n');
            fs.writeFileSync(migFile, sqlV1, 'utf8');

            const appliedRows = new Map();
            const cols = new Set();
            const idxs = new Set();
            const executed = [];

            const mockQuery = async (sql, params = []) => {
                executed.push({ sql, params });
                if (/CREATE TABLE IF NOT EXISTS schema_migrations/i.test(sql)) return {};
                if (/SELECT version, checksum/i.test(sql)) {
                    return [...appliedRows.entries()].map(([version, checksum]) => ({ version, checksum }));
                }
                if (/INSERT INTO schema_migrations/i.test(sql)) {
                    appliedRows.set(params[0], params[1]);
                    return { affectedRows: 1 };
                }
                if (/INFORMATION_SCHEMA\.COLUMNS/i.test(sql)) {
                    return cols.has(`${params[0]}.${params[1]}`) ? [{ COLUMN_NAME: params[1] }] : [];
                }
                if (/INFORMATION_SCHEMA\.STATISTICS/i.test(sql)) {
                    return idxs.has(`${params[0]}.${params[1]}`) ? [{ INDEX_NAME: params[1] }] : [];
                }
                if (/ALTER TABLE `foo` ADD COLUMN `deleted_at`/i.test(sql)) {
                    cols.add('foo.deleted_at');
                    return {};
                }
                if (/CREATE INDEX `idx_foo_del`/i.test(sql)) {
                    idxs.add('foo.idx_foo_del');
                    return {};
                }
                return {};
            };

            const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };
            const r1 = await runMigrations({ queryFn: mockQuery, migrationsDir: tmpDir, logger: silentLogger });
            assert.deepStrictEqual(r1.applied, ['001_test.sql']);
            assert.deepStrictEqual(r1.skipped, []);
            assert(cols.has('foo.deleted_at'));
            assert(idxs.has('foo.idx_foo_del'));
            assert.strictEqual(appliedRows.get('001_test.sql'), crypto.createHash('sha256').update(sqlV1, 'utf8').digest('hex'));

            // Second run must skip
            executed.length = 0;
            const r2 = await runMigrations({ queryFn: mockQuery, migrationsDir: tmpDir, logger: silentLogger });
            assert.deepStrictEqual(r2.applied, []);
            assert.deepStrictEqual(r2.skipped, ['001_test.sql']);
            assert(!executed.some((e) => /ALTER TABLE|CREATE INDEX `idx_foo_del`/i.test(e.sql)));

            // Drift must fail fast
            fs.writeFileSync(migFile, `${sqlV1}\n-- tampered`, 'utf8');
            await assert.rejects(
                () => runMigrations({ queryFn: mockQuery, migrationsDir: tmpDir, logger: silentLogger }),
                (err) => err.code === 'MIGRATION_CHECKSUM_MISMATCH'
            );
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    await runCase('MIG-06', 'runMigrations fails fast on SQL errors and supports --dry-run without mutating DB', async () => {
        const { runMigrations } = require(migrateModPath);
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sedinco-mig-err-'));
        try {
            fs.writeFileSync(path.join(tmpDir, '001_bad.sql'), 'CREATE TABLE IF NOT EXISTS a (id INT); BROKEN SQL;', 'utf8');
            const recorded = [];
            const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };

            // Dry-run when schema_migrations does not exist yet (ER_NO_SUCH_TABLE)
            const dryExecuted = [];
            const dryRes = await runMigrations({
                queryFn: async (sql) => {
                    dryExecuted.push(sql);
                    if (/SELECT version, checksum/i.test(sql)) {
                        const err = new Error("Table 'schema_migrations' doesn't exist");
                        err.code = 'ER_NO_SUCH_TABLE';
                        throw err;
                    }
                    return {};
                },
                migrationsDir: tmpDir,
                dryRun: true,
                logger: silentLogger
            });
            assert.strictEqual(dryRes.dryRun, true);
            assert.deepStrictEqual(dryRes.pending, ['001_bad.sql']);
            assert(!dryExecuted.some((s) => /CREATE TABLE|INSERT INTO|ALTER TABLE/i.test(s)));

            // Dry-run must still fail fast on unexpected DB error
            await assert.rejects(
                () => runMigrations({
                    queryFn: async () => {
                        const err = new Error('Access denied');
                        err.code = 'ER_ACCESS_DENIED_ERROR';
                        throw err;
                    },
                    migrationsDir: tmpDir,
                    dryRun: true,
                    logger: silentLogger
                }),
                /Access denied/
            );

            // Real run fails fast and never records failed migration
            await assert.rejects(
                () => runMigrations({
                    queryFn: async (sql, params) => {
                        if (/SELECT version, checksum/i.test(sql)) return [];
                        if (/BROKEN SQL/i.test(sql)) {
                            const err = new Error('You have an error in your SQL syntax');
                            err.code = 'ER_PARSE_ERROR';
                            throw err;
                        }
                        if (/INSERT INTO schema_migrations/i.test(sql)) recorded.push(params[0]);
                        return {};
                    },
                    migrationsDir: tmpDir,
                    logger: silentLogger
                }),
                /SQL syntax/
            );
            assert.deepStrictEqual(recorded, []);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    await runCase('MIG-07', 'sedinco_backend/package.json registers migrate and migrate:dry-run scripts', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(backendRoot, 'package.json'), 'utf8'));
        assert.strictEqual(pkg.scripts.migrate, 'node scripts/migrate.js');
        assert.strictEqual(pkg.scripts['migrate:dry-run'], 'node scripts/migrate.js --dry-run');
    });

    await runCase('HYG-01', 'structuredLogger.logWarning outputs sanitized JSON warning without leaking secrets', () => {
        const logger = require(path.join(backendRoot, 'src/utils/structuredLogger'));
        assert.strictEqual(typeof logger.logWarning, 'function');
        const captured = [];
        const origWarn = console.warn;
        console.warn = (msg) => captured.push(msg);
        try {
            const entry = logger.logWarning(
                'UNIT_TEST_TAG',
                'Best-effort op failed',
                new Error('boom'),
                { password: 'secret-value', token: 'abcdefghijklmnop', safe: 42 }
            );
            assert.strictEqual(entry.level, 'WARN');
            assert.strictEqual(entry.tag, 'UNIT_TEST_TAG');
            assert.strictEqual(entry.error, 'boom');
            assert.strictEqual(entry.details.password, '[REDACTED_SECRET]');
            assert(!String(entry.details.token).includes('abcdefghijklmnop'));
            assert.strictEqual(entry.details.safe, 42);
            assert.strictEqual(captured.length, 1);
            assert.strictEqual(JSON.parse(captured[0]).tag, 'UNIT_TEST_TAG');

            assert.strictEqual(
                logger.sanitizeErrorMessage('password="my secret phrase"'),
                'password="[REDACTED]"'
            );
            assert.strictEqual(
                logger.sanitizeErrorMessage("token='a b c' ok=1"),
                "token='[REDACTED]' ok=1"
            );
            assert.strictEqual(
                logger.sanitizeErrorMessage('api_key=rawvalue123&next=ok'),
                'api_key=[REDACTED]&next=ok'
            );
            const quotedEntry = logger.logWarning(
                'UNIT_TEST_QUOTED',
                'Quoted secret error',
                new Error('login failed password="my secret phrase"')
            );
            assert.strictEqual(quotedEntry.error, 'login failed password="[REDACTED]"');
            assert(!quotedEntry.error.includes('secret'));
            assert(!quotedEntry.error.includes('phrase'));
        } finally {
            console.warn = origWarn;
        }
    });

    await runCase('HYG-02', 'Zero SELECT * / alias.* hotspots across sedinco_backend/src/services/*.js', () => {
        const servicesDir = path.join(backendRoot, 'src/services');
        const hits = [];
        for (const f of fs.readdirSync(servicesDir).sort()) {
            if (!f.endsWith('.js')) continue;
            const src = fs.readFileSync(path.join(servicesDir, f), 'utf8');
            for (const m of findAllMatches(src, /SELECT\s+(?:[A-Za-z0-9_]+\.)?\*/i)) {
                hits.push(`${f}:${m.line}: ${m.text}`);
            }
        }
        assert.strictEqual(hits.length, 0, `Remaining SELECT * / alias.* hotspots:\n${hits.join('\n')}`);
    });

    await runCase('HYG-03', 'Zero silent empty catch {} or .catch(() => {}) in authMiddleware and core services', () => {
        const targets = [
            'src/middlewares/authMiddleware.js',
            'src/services/payrollService.js',
            'src/services/employeeService.js',
            'src/services/attendanceService.js',
            'src/services/authService.js',
            'src/services/requestService.js'
        ];
        const hits = [];
        for (const rel of targets) {
            const src = readSrc(rel);
            for (const m of findAllMatches(src, /catch\s*(\([^)]*\))?\s*\{\s*\}/)) {
                hits.push(`${rel}:${m.line}: ${m.match}`);
            }
            for (const m of findAllMatches(src, /\.catch\(\s*(\([^)]*\)|[A-Za-z0-9_]+)?\s*=>\s*\{\s*\}\s*\)/)) {
                hits.push(`${rel}:${m.line}: ${m.match}`);
            }
        }
        assert.strictEqual(hits.length, 0, `Remaining silent catch blocks:\n${hits.join('\n')}`);
    });

    const failed = results.filter((r) => r.status === 'FAIL');
    for (const r of results) {
        if (r.status === 'PASS') {
            console.log(`✅ [PASS] ${r.id}: ${r.name}`);
        } else {
            console.error(`❌ [FAIL] ${r.id}: ${r.name}\n   -> ${r.error}`);
        }
    }
    console.log(`\nMigration & Hygiene Unit Summary: ${results.length - failed.length}/${results.length} PASS`);
    if (failed.length > 0) process.exit(1);
})();
