#!/usr/bin/env node
/**
 * Versioned SQL Migration Runner (MySQL 8 & TiDB Cloud portable).
 * Tracks applied migrations and SHA-256 checksums in `schema_migrations`.
 * Supports `--dry-run`, drift detection, and INFORMATION_SCHEMA-guarded directives:
 *   -- @ensure-column <table> <column> <definition>
 *   -- @ensure-index <table> <index_name> (<columns>)
 * Never swallows SQL errors and never drops existing data.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const INDEX_COL_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\s+(?:ASC|DESC))?$/i;

const SCHEMA_MIGRATIONS_DDL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
    version VARCHAR(128) PRIMARY KEY,
    checksum CHAR(64) NOT NULL,
    applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
`.trim();

function splitSqlStatements(sql) {
    const input = String(sql || '');
    const statements = [];
    let current = '';
    let i = 0;

    while (i < input.length) {
        const ch = input[i];
        const next = input[i + 1];

        // Single-line -- comment
        if (ch === '-' && next === '-') {
            while (i < input.length && input[i] !== '\n') i++;
            continue;
        }
        // Single-line # comment
        if (ch === '#') {
            while (i < input.length && input[i] !== '\n') i++;
            continue;
        }
        // Block /* ... */ comment
        if (ch === '/' && next === '*') {
            i += 2;
            while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i++;
            i += 2;
            continue;
        }
        // Quoted strings ('...' / "...")
        if (ch === "'" || ch === '"') {
            const quote = ch;
            current += ch;
            i++;
            while (i < input.length) {
                const c = input[i];
                current += c;
                if (c === '\\' && i + 1 < input.length) {
                    current += input[i + 1];
                    i += 2;
                    continue;
                }
                if (c === quote) {
                    if (input[i + 1] === quote) {
                        current += input[i + 1];
                        i += 2;
                        continue;
                    }
                    i++;
                    break;
                }
                i++;
            }
            continue;
        }
        // Backtick identifier `...`
        if (ch === '`') {
            current += ch;
            i++;
            while (i < input.length) {
                const c = input[i];
                current += c;
                if (c === '`') {
                    if (input[i + 1] === '`') {
                        current += input[i + 1];
                        i += 2;
                        continue;
                    }
                    i++;
                    break;
                }
                i++;
            }
            continue;
        }
        // Statement terminator
        if (ch === ';') {
            const trimmed = current.trim();
            if (trimmed) statements.push(trimmed);
            current = '';
            i++;
            continue;
        }

        current += ch;
        i++;
    }

    const tail = current.trim();
    if (tail) statements.push(tail);
    return statements;
}

function assertIdentifier(name, label) {
    if (!IDENT_RE.test(name)) {
        throw new Error(`Invalid SQL ${label} identifier in migration directive: "${name}"`);
    }
    return name;
}

function parseMigrationDirectives(sql) {
    const directives = [];
    const lines = String(sql || '').split(/\r?\n/);

    for (const rawLine of lines) {
        const match = rawLine.match(/^\s*--\s*@ensure-(column|index)\s+(.+?)\s*$/i);
        if (!match) continue;

        const kind = match[1].toLowerCase();
        const rest = match[2];

        if (kind === 'column') {
            const colMatch = rest.match(/^(\S+)\s+(\S+)\s+(.+)$/);
            if (!colMatch) {
                throw new Error(`Malformed @ensure-column directive: "${rawLine.trim()}"`);
            }
            const table = assertIdentifier(colMatch[1], 'table');
            const column = assertIdentifier(colMatch[2], 'column');
            const definition = colMatch[3].trim();
            if (!definition || /[;]|--|\/\*|\*\//.test(definition)) {
                throw new Error(`Unsafe column definition in @ensure-column directive: "${rawLine.trim()}"`);
            }
            directives.push({ type: 'ensure-column', table, column, definition });
        } else if (kind === 'index') {
            const idxMatch = rest.match(/^(\S+)\s+(\S+)\s+\(([^)]+)\)$/);
            if (!idxMatch) {
                throw new Error(`Malformed @ensure-index directive: "${rawLine.trim()}"`);
            }
            const table = assertIdentifier(idxMatch[1], 'table');
            const index = assertIdentifier(idxMatch[2], 'index');
            const colParts = idxMatch[3].split(',').map((s) => s.trim()).filter(Boolean);
            if (colParts.length === 0 || !colParts.every((c) => INDEX_COL_RE.test(c))) {
                throw new Error(`Unsafe index column list in @ensure-index directive: "${rawLine.trim()}"`);
            }
            directives.push({ type: 'ensure-index', table, index, columns: colParts.join(', ') });
        }
    }

    return directives;
}

function loadMigrationFiles(migrationsDir) {
    if (!fs.existsSync(migrationsDir)) {
        return [];
    }
    const entries = fs.readdirSync(migrationsDir)
        .filter((f) => f.endsWith('.sql'))
        .sort((a, b) => a.localeCompare(b));

    return entries.map((filename) => {
        const filepath = path.join(migrationsDir, filename);
        const sql = fs.readFileSync(filepath, 'utf8');
        const checksum = crypto.createHash('sha256').update(sql, 'utf8').digest('hex');
        return {
            version: filename,
            filename,
            filepath,
            sql,
            checksum
        };
    });
}

async function applyDirective(queryFn, directive, logger) {
    if (directive.type === 'ensure-column') {
        const rows = await queryFn(
            `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
            [directive.table, directive.column]
        );
        if (rows && rows.length > 0) {
            return false;
        }
        const alterSql = `ALTER TABLE \`${directive.table}\` ADD COLUMN \`${directive.column}\` ${directive.definition}`;
        await queryFn(alterSql);
        logger.log(`[migrate] added column ${directive.table}.${directive.column}`);
        return true;
    }

    if (directive.type === 'ensure-index') {
        const rows = await queryFn(
            `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
            [directive.table, directive.index]
        );
        if (rows && rows.length > 0) {
            return false;
        }
        const createIdxSql = `CREATE INDEX \`${directive.index}\` ON \`${directive.table}\` (${directive.columns})`;
        await queryFn(createIdxSql);
        logger.log(`[migrate] created index ${directive.table}.${directive.index}`);
        return true;
    }

    throw new Error(`Unsupported migration directive type: ${directive.type}`);
}

async function runMigrations({
    queryFn,
    migrationsDir = path.join(__dirname, '../migrations'),
    dryRun = false,
    logger = console
} = {}) {
    if (typeof queryFn !== 'function') {
        throw new Error('runMigrations requires a queryFn function');
    }

    const files = loadMigrationFiles(migrationsDir);
    if (!dryRun) {
        await queryFn(SCHEMA_MIGRATIONS_DDL);
    }

    let appliedRows = [];
    try {
        const rows = await queryFn('SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version ASC');
        appliedRows = Array.isArray(rows) ? rows : [];
    } catch (err) {
        const isMissingTable = err && (err.code === 'ER_NO_SUCH_TABLE' || err.errno === 1146);
        if (dryRun && isMissingTable) {
            appliedRows = [];
        } else {
            throw err;
        }
    }

    const appliedMap = new Map(appliedRows.map((r) => [String(r.version), String(r.checksum)]));

    // Drift protection: fail fast if any previously applied migration was modified on disk
    for (const file of files) {
        if (appliedMap.has(file.version) && appliedMap.get(file.version) !== file.checksum) {
            const err = new Error(
                `Migration checksum mismatch for ${file.version}: DB=${appliedMap.get(file.version)} disk=${file.checksum}`
            );
            err.code = 'MIGRATION_CHECKSUM_MISMATCH';
            throw err;
        }
    }

    const applied = [];
    const skipped = [];
    const pending = [];

    for (const file of files) {
        if (appliedMap.has(file.version)) {
            skipped.push(file.version);
            continue;
        }

        const statements = splitSqlStatements(file.sql);
        const directives = parseMigrationDirectives(file.sql);

        if (dryRun) {
            pending.push(file.version);
            logger.log(`[migrate:dry-run] pending ${file.version} (${statements.length} statements, ${directives.length} directives)`);
            continue;
        }

        logger.log(`[migrate] applying ${file.version}...`);
        for (const stmt of statements) {
            await queryFn(stmt);
        }
        for (const directive of directives) {
            await applyDirective(queryFn, directive, logger);
        }

        await queryFn(
            'INSERT INTO schema_migrations (version, checksum) VALUES (?, ?)',
            [file.version, file.checksum]
        );
        applied.push(file.version);
        logger.log(`[migrate] applied ${file.version}`);
    }

    return { applied, skipped, pending, dryRun: Boolean(dryRun), totalFiles: files.length };
}

async function main() {
    const dryRun = process.argv.includes('--dry-run');
    const { query, closePool } = require('../src/config/db');
    try {
        const result = await runMigrations({ queryFn: query, dryRun });
        if (dryRun) {
            console.log(`[migrate:dry-run] done (pending=${result.pending.length}, skipped=${result.skipped.length}, total=${result.totalFiles})`);
        } else {
            console.log(`[migrate] done (applied=${result.applied.length}, skipped=${result.skipped.length}, total=${result.totalFiles})`);
        }
    } catch (err) {
        console.error('[migrate] FAILED:', err.code || '', err.sqlMessage || err.message);
        process.exitCode = 1;
    } finally {
        await closePool().catch((err) => {
            console.warn('[migrate] failed to close DB pool cleanly:', err?.message || err);
        });
    }
}

if (require.main === module) {
    main();
}

module.exports = {
    SCHEMA_MIGRATIONS_DDL,
    splitSqlStatements,
    parseMigrationDirectives,
    loadMigrationFiles,
    runMigrations
};
