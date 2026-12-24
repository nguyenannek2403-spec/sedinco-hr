#!/usr/bin/env node
/**
 * Zero-dependency deterministic lint & hygiene verifier for Sedinco HR.
 * Wired to root `npm run lint` to avoid bloating root devDependencies.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const errors = [];
const warnings = [];

function rel(absPath) {
    return path.relative(repoRoot, absPath);
}

function collectFiles(dirAbs, exts, out = []) {
    if (!fs.existsSync(dirAbs)) return out;
    const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'www' || entry.name === 'dist') {
            continue;
        }
        const full = path.join(dirAbs, entry.name);
        if (entry.isDirectory()) {
            collectFiles(full, exts, out);
        } else if (exts.some((ext) => entry.name.endsWith(ext))) {
            out.push(full);
        }
    }
    return out;
}

function findMatches(src, regex) {
    const matches = [];
    const lines = src.split(/\r?\n/);
    const globalRe = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
    let m;
    while ((m = globalRe.exec(src))) {
        const line = src.slice(0, m.index).split(/\r?\n/).length;
        matches.push({ line, text: (lines[line - 1] || '').trim(), match: m[0].replace(/\s+/g, ' ') });
    }
    return matches;
}

// 1. Node syntax check (`node --check`) across backend, scripts, tests, and eslint.config.mjs
const syntaxTargets = [
    ...collectFiles(path.join(repoRoot, 'sedinco_backend/src'), ['.js', '.mjs']),
    ...collectFiles(path.join(repoRoot, 'sedinco_backend/scripts'), ['.js', '.mjs']),
    ...collectFiles(path.join(repoRoot, 'scripts'), ['.js', '.mjs']),
    ...collectFiles(path.join(repoRoot, 'tests'), ['.js', '.mjs']),
    path.join(repoRoot, 'sedinco_backend/server.js'),
    path.join(repoRoot, 'eslint.config.mjs')
].filter((f) => fs.existsSync(f)).sort();

for (const file of syntaxTargets) {
    const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (res.status !== 0) {
        errors.push(`[SYNTAX] ${rel(file)}: ${(res.stderr || res.stdout || 'node --check failed').trim()}`);
    }
}

// 2. Zero SELECT * / alias.* in sedinco_backend/src/{services,middlewares,controllers,utils}/
const selectStarDirs = ['services', 'middlewares', 'controllers', 'utils'].map((d) =>
    path.join(repoRoot, 'sedinco_backend/src', d)
);
const selectStarRe = /\bSELECT\s+(?:[A-Za-z0-9_]+\.)?\*/i;
for (const dir of selectStarDirs) {
    for (const file of collectFiles(dir, ['.js']).sort()) {
        const src = fs.readFileSync(file, 'utf8');
        for (const m of findMatches(src, selectStarRe)) {
            errors.push(`[SELECT_STAR] ${rel(file)}:${m.line}: ${m.text}`);
        }
    }
}

// 3. Zero bare catch {} or .catch(() => {}) in core backend files and extracted attendance/payroll submodules
const coreSubmoduleDirs = [
    'sedinco_backend/src/services/attendance',
    'sedinco_backend/src/services/payroll'
];
const coreFiles = [
    'sedinco_backend/src/middlewares/authMiddleware.js',
    'sedinco_backend/src/controllers/payrollController.js',
    'sedinco_backend/src/utils/zaloAdapter.js',
    'sedinco_backend/src/services/payrollService.js',
    'sedinco_backend/src/services/employeeService.js',
    'sedinco_backend/src/services/attendanceService.js',
    'sedinco_backend/src/services/authService.js',
    'sedinco_backend/src/services/requestService.js',
    ...coreSubmoduleDirs.flatMap((dir) =>
        collectFiles(path.join(repoRoot, dir), ['.js']).map(rel).sort()
    )
];
const emptyCatchRe = /catch\s*(\([^)]*\))?\s*\{\s*\}/;
const emptyPromiseCatchRe = /\.catch\(\s*(\([^)]*\)|[A-Za-z0-9_]+)?\s*=>\s*\{\s*\}\s*\)/;
for (const relPath of coreFiles) {
    const absPath = path.join(repoRoot, relPath);
    if (!fs.existsSync(absPath)) {
        errors.push(`[SILENT_CATCH] Missing expected core file: ${relPath}`);
        continue;
    }
    const src = fs.readFileSync(absPath, 'utf8');
    for (const m of findMatches(src, emptyCatchRe)) {
        errors.push(`[SILENT_CATCH] ${relPath}:${m.line}: ${m.match}`);
    }
    for (const m of findMatches(src, emptyPromiseCatchRe)) {
        errors.push(`[SILENT_CATCH] ${relPath}:${m.line}: ${m.match}`);
    }
}

// 4. Zero git conflict markers across backend, frontend, and tests
const conflictDirs = [
    'sedinco_backend/src',
    'zalo-miniapp-frontend/src',
    'tests'
].map((d) => path.join(repoRoot, d));
const conflictRe = /^(?:<{7}(?: |$)|={7}$|>{7}(?: |$))/m;
for (const dir of conflictDirs) {
    for (const file of collectFiles(dir, ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.css', '.scss', '.json']).sort()) {
        const src = fs.readFileSync(file, 'utf8');
        for (const m of findMatches(src, conflictRe)) {
            errors.push(`[CONFLICT_MARKER] ${rel(file)}:${m.line}: ${m.text}`);
        }
    }
}

// 5. YAML syntax validation for docs/openapi.yaml, .github/workflows/ci.yml, docker-compose.yml
const yamlTargets = [
    'docs/openapi.yaml',
    '.github/workflows/ci.yml',
    'docker-compose.yml'
];

function detectYamlParser() {
    const rubyCheck = spawnSync('ruby', ['-ryaml', '-e', 'exit 0'], { encoding: 'utf8' });
    if (rubyCheck.status === 0) {
        return {
            name: 'ruby',
            validate(absPath) {
                const script = `
                    require 'yaml'
                    content = File.read(ARGV[0], encoding: 'UTF-8')
                    begin
                        YAML.safe_load(content, permitted_classes: [], aliases: true)
                    rescue ArgumentError
                        YAML.safe_load(content)
                    end
                `;
                return spawnSync('ruby', ['-e', script, absPath], { encoding: 'utf8' });
            }
        };
    }
    const pyCheck = spawnSync('python3', ['-c', 'import yaml'], { encoding: 'utf8' });
    if (pyCheck.status === 0) {
        return {
            name: 'python3-yaml',
            validate(absPath) {
                return spawnSync(
                    'python3',
                    ['-c', "import sys, yaml; yaml.safe_load(open(sys.argv[1], encoding='utf-8'))", absPath],
                    { encoding: 'utf8' }
                );
            }
        };
    }
    return null;
}

const yamlParser = detectYamlParser();
if (!yamlParser) {
    warnings.push('[YAML] Neither ruby YAML nor python3 PyYAML is available; skipped YAML syntax validation.');
} else {
    for (const relPath of yamlTargets) {
        const absPath = path.join(repoRoot, relPath);
        if (!fs.existsSync(absPath)) {
            errors.push(`[YAML] Missing required YAML file: ${relPath}`);
            continue;
        }
        const res = yamlParser.validate(absPath);
        if (res.status !== 0) {
            errors.push(`[YAML] ${relPath} (${yamlParser.name}): ${(res.stderr || res.stdout || 'Invalid YAML').trim()}`);
        }
    }
}

// 6. Zero "latest" (or "*") floating versions in backend and frontend package.json
const pkgTargets = [
    'sedinco_backend/package.json',
    'zalo-miniapp-frontend/package.json'
];
const depSections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
for (const relPath of pkgTargets) {
    const absPath = path.join(repoRoot, relPath);
    let pkg;
    try {
        pkg = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    } catch (err) {
        errors.push(`[PACKAGE_JSON] ${relPath}: ${err.message}`);
        continue;
    }
    for (const section of depSections) {
        const deps = pkg[section];
        if (!deps || typeof deps !== 'object') continue;
        for (const [name, version] of Object.entries(deps)) {
            const normalized = String(version).trim().toLowerCase();
            if (normalized === 'latest' || normalized === '*') {
                errors.push(`[FLOATING_VERSION] ${relPath} ${section}.${name} uses "${version}"`);
            }
        }
    }
}

for (const w of warnings) {
    console.warn(`WARN ${w}`);
}

if (errors.length > 0) {
    for (const e of errors) {
        console.error(`ERROR ${e}`);
    }
    console.error(`\nLint FAILED: ${errors.length} error(s), ${warnings.length} warning(s).`);
    process.exit(1);
}

console.log(
    `Lint PASSED: ${syntaxTargets.length} JS/MJS syntax checks, SELECT * check, ` +
    `${coreFiles.length} core silent-catch checks, conflict-marker scan, ` +
    `${yamlParser ? yamlTargets.length : 0} YAML checks (${yamlParser ? yamlParser.name : 'skipped'}), ` +
    `${pkgTargets.length} package.json version checks. Warnings: ${warnings.length}.`
);
