# Sedinco HR — Production Runbook

Operational guide for deploying, migrating, backing up, monitoring, and rolling back Sedinco HR. **Never store secret values in this file or in git.**

---

## 1. Required Environment Variables (Names Only)

Configure via your secret manager / platform environment settings. The backend fails fast on startup if production invariants are violated.

### Core Runtime & Security (Fail-Fast Enforced)
| Variable | Requirement / Notes |
| :--- | :--- |
| `NODE_ENV` | Set to `production` (or `staging`). Triggers `validateProductionEnv` in `sedinco_backend/src/config/env.js`. |
| `PORT` | HTTP listen port (default `5000`). |
| `TRUST_PROXY` | Set to `1` behind a single reverse proxy (Render / Nginx). `TRUST_PROXY=true` is rejected in `production`/`staging`. |
| `CORS_ORIGIN` | **Fail-fast:** Explicit comma-separated origin allowlist (no empty value, no `*`) in `production`/`staging`. |
| `JWT_SECRET` | **Fail-fast:** Mandatory outside `test`; must be at least 32 characters of CSPRNG entropy. |
| `JWT_EXPIRES_IN` | Optional JWT lifetime override. |
| `ENABLE_DIAGNOSTICS` | **Fail-fast:** Must NOT be `true` when `NODE_ENV=production`. |
| `ENABLE_CLIENT_ERROR_REPORTING` | Optional boolean (`false` by default in prod unless explicitly needed). |
| `ALLOW_RUNTIME_DDL` | Keep `false` in production; use versioned migrations instead. |
| `BCRYPT_WORKER_POOL_SIZE` | Worker thread count for password hashing (default `2`). |
| `DEVICE_BINDING_MODE` | Device binding enforcement mode (e.g., `recording` or stricter approved mode). |
| `LOCATION_MODE` | Attendance location check mode (e.g., `WARN` or stricter approved mode). |
| `REJECT_DOWNGRADE_TO_RAW` | Boolean flag controlling raw-payload fallback rejection. |
| `IPV6_SUBNET_MASK` | Optional IPv6 prefix mask for rate-limiting / IP grouping. |
| `GIT_COMMIT` | Optional build SHA for deployment traceability. |

### Database & TLS
| Variable | Requirement / Notes |
| :--- | :--- |
| `DB_HOST` | **Fail-fast:** Required, non-empty in `production`/`staging`. |
| `DB_PORT` | MySQL/TiDB port (default `3306`). |
| `DB_USER` | Dedicated least-privilege application DB user (not `root`). |
| `DB_PASSWORD` | **Fail-fast:** Required, non-empty, and must NOT be the weak default placeholder in `production`/`staging`. |
| `DB_NAME` | **Fail-fast:** Required, non-empty in `production`/`staging`. Test runs refuse names without `test`. |
| `DB_POOL_LIMIT` | Connection pool size (minimum enforced at `10`, default `20`). |
| `DB_SSL` | Set `true` for managed DBs (auto-enabled when `DB_HOST` matches `tidbcloud.com` or `aivencloud.com`). |
| `DB_SSL_CA` | Path to mounted root CA PEM file for TiDB Cloud / Aiven TLS verification. |
| `DB_SSL_REJECT_UNAUTHORIZED` | Omit (defaults to `true`) whenever `DB_SSL_CA` is mounted. See Section 2 for temporary rollout caveat. |

### Optional Integrations (Names Only)
- QR / Webhooks / Banking: `QR_SECRET`, `ZALO_APP_ID`, `ZALO_APP_SECRET`, `ZALO_OPEN_API_KEY`, `ZALO_WEBHOOK_SECRET`, `CASSO_APP_ID`, `CASSO_APP_SECRET`.
- Cloudinary & Upload Guardrails: `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`, `CLOUDINARY_API_KEY_NAME`, `CLOUDINARY_FOLDER`, `CLOUDINARY_FOLDER_MODE`, `CLOUDINARY_PRIVATE_DELIVERY_TYPE`, `CLOUDINARY_STORAGE_BUDGET_BYTES`, `CLOUDINARY_USAGE_WARNING_PERCENT`, `CLOUDINARY_USAGE_CRITICAL_PERCENT`, `CLOUDINARY_USAGE_BLOCK_PERCENT`, `CLOUDINARY_USAGE_SYNC_ENABLED`, `UPLOAD_MAX_FILES_PER_REQUEST`, `UPLOAD_MAX_IMAGE_SIZE_BYTES`, `UPLOAD_MAX_DOCUMENT_SIZE_BYTES`, `UPLOAD_MAX_VIDEO_SIZE_BYTES`, `UPLOAD_RATE_LIMIT_WINDOW_SECONDS`, `UPLOAD_RATE_LIMIT_MAX_REQUESTS`, `UPLOAD_DAILY_MAX_FILES_PER_USER`, `UPLOAD_DAILY_MAX_BYTES_PER_USER`, `UPLOAD_MAX_CONCURRENT_PER_USER`, `UPLOAD_GLOBAL_MAX_CONCURRENT`, `UPLOAD_DUPLICATE_CHECK_ENABLED`, `UPLOAD_ORPHAN_CLEANUP_ENABLED`, `UPLOAD_ORPHAN_RETENTION_HOURS`.

---

## 2. TiDB Cloud / Aiven TLS CA Setup

1. Download the provider root CA certificate (e.g., TiDB Cloud ISRG Root X1 or Aiven Project CA PEM) from the database console.
2. Mount it read-only into the runtime container (or platform secret file path) and set `DB_SSL_CA` to that path (e.g., `/etc/ssl/certs/db-ca.pem`).
3. Confirm `sedinco_backend/src/config/db.js` loads the file: when `DB_SSL_CA` exists on disk, `rejectUnauthorized` is forced `true` with `minVersion: 'TLSv1.2'`.
4. **Temporary Rollout Note:** Only if deploying before the CA file is mounted, `DB_SSL_REJECT_UNAUTHORIZED=false` temporarily prevents TLS handshake failure. Track this as a high-priority follow-up, mount the CA certificate, and remove `DB_SSL_REJECT_UNAUTHORIZED` immediately after verification. Do not leave certificate verification disabled long-term.

---

## 3. Database Backup & Restore Drill

Use `scripts/backup_db.sh` (uses `MYSQL_PWD` env, `--single-transaction`, `--quick`, `--routines`, `--triggers`, gzip compression, and `gzip -t` integrity check).

### Backup
```bash
# Prompt for the DB password without echoing to the terminal or shell history
read -rsp "DB password: " DB_PASSWORD && echo
export DB_PASSWORD

DB_HOST=<host> DB_PORT=<port> DB_USER=<user> DB_NAME=<db_name> \
  BACKUP_DIR=./backups ./scripts/backup_db.sh

unset DB_PASSWORD
```
Store the resulting `.sql.gz` artifact in encrypted, access-controlled off-host storage and verify `gzip -t` passes.

### Restore Drill (Always into a Scratch Non-Prod DB First)
```bash
# Export non-prod DB password without placing it inline in shell history or process args
read -rsp "Non-prod DB password: " MYSQL_PWD && echo
export MYSQL_PWD

# 1. Verify archive integrity
gzip -t ./backups/<archive>.sql.gz

# 2. Restore into a dedicated scratch database (never overwrite production directly)
mysql -h <nonprod_host> -P <port> -u <user> -e "CREATE DATABASE IF NOT EXISTS sedinco_hr_restore_drill CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
gzip -dc ./backups/<archive>.sql.gz | mysql -h <nonprod_host> -P <port> -u <user> sedinco_hr_restore_drill

# 3. Spot-check table presence and row counts
mysql -h <nonprod_host> -P <port> -u <user> sedinco_hr_restore_drill \
  -e "SHOW TABLES; SELECT COUNT(*) AS employees_cnt FROM employees; SELECT COUNT(*) AS attendance_cnt FROM attendance;"

# 4. Drop scratch DB once drill evidence is recorded
mysql -h <nonprod_host> -P <port> -u <user> -e "DROP DATABASE sedinco_hr_restore_drill;"

unset MYSQL_PWD
```

---

## 4. Versioned SQL Migration Procedure

Migrations live in `sedinco_backend/migrations/` and are tracked with SHA-256 checksums in `schema_migrations` via `sedinco_backend/scripts/migrate.js`. Directives (`-- @ensure-column`, `-- @ensure-index`) use `INFORMATION_SCHEMA` guards so they are portable across MySQL 8 and TiDB Cloud.

> **Prerequisite:** `001_phase1_security_and_integrity.sql` is additive and idempotent, and **assumes base tables (`employees`, `attendance`, etc.) already exist**. Do not run it against an empty database without first initializing/restoring the base schema.

1. Take and verify a pre-migration backup (Section 3).
2. Preview pending migrations without executing DDL:
   ```bash
   npm --prefix sedinco_backend run migrate:dry-run
   ```
3. Apply migrations:
   ```bash
   npm --prefix sedinco_backend run migrate
   ```
4. Re-run `migrate:dry-run` and confirm `pending=0`. Never edit an already-applied `.sql` file in place; checksum drift triggers `MIGRATION_CHECKSUM_MISMATCH`.

---

## 5. Healthcheck Endpoints & Alert Playbook

| Endpoint | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /api/healthz` | Public | Liveness probe (`status`, `uptime`, `timestamp`). Used by Docker `HEALTHCHECK` and orchestrators. Never includes `rejection_metrics`. |
| `GET /api/readyz` | Public | Readiness probe (`SELECT 1` with 2s timeout). Returns `503 DB_UNAVAILABLE` if DB is unreachable or slow. |
| `GET /api/health` | Public | Backward-compatible liveness alias. |
| `GET /api/health/metrics` | `admin` JWT only | Exposes structured `rejection_metrics` counters from `structuredLogger.js`. |

### Alert Triggers & First Response
- **`/api/readyz` returns `503` (>2 consecutive checks):** Check DB connectivity, TLS CA path/expiry, connection pool exhaustion (`DB_POOL_LIMIT`), and TiDB/Aiven maintenance status.
- **Spike in `CORS_FORBIDDEN` or `401`/`403` in structured JSON logs:** Verify `CORS_ORIGIN` matches the deployed frontend origin; inspect `actor_id` / `ip` fields for brute-force or misconfigured client builds.
- **Spike in `413 PAYLOAD_TOO_LARGE` or `429`:** Confirm clients are not sending oversized bodies to `/api/login` (`100kb` cap) and review rate-limiter pressure.
- **Startup crash (`FATAL:`):** Check `validateProductionEnv`, `JWT_SECRET` length, `TRUST_PROXY`, and `ENABLE_DIAGNOSTICS`.

---

## 6. Docker Multi-Stage Build & Local Compose

The root `Dockerfile` builds in 3 stages (`frontend-builder` → `backend-deps` → `runtime`), drops privileges to `USER node`, exposes port `5000`, and polls `/api/healthz`.

```bash
# Local MySQL 8 test database (127.0.0.1:3306, timezone +07:00)
docker compose up -d mysql-test

# Optional full containerized backend + frontend bundle against local mysql-test
docker compose --profile app up --build -d backend

# Check health status
docker compose ps

# Stop services (keeps mysql-test data volume)
docker compose down
```

---

## 7. Pre-Release Security Gate

Run the local loopback-only security probe before shipping:

```bash
npm run security:probe
```

To probe an already-running local server, pass `--url http://127.0.0.1:<port>` (non-loopback hosts are strictly rejected). If `ffuf` is installed locally, supplement with an auto-calibrated loopback scan:

```bash
ffuf -ac -u http://127.0.0.1:5000/FUZZ -w /path/to/local-endpoints.txt -mc all -fc 404 -t 10 -rate 50
```

---

## 8. Rollback Procedure

1. **Application rollback:** Redeploy the previous known-good container image / commit tag and verify `GET /api/healthz` and `GET /api/readyz` return `200`.
2. **Database compatibility:** Because `001_phase1_security_and_integrity.sql` is purely additive (`CREATE TABLE IF NOT EXISTS`, nullable/defaulted columns, additive indexes), the previous release normally continues operating without reverting schema changes.
3. **Emergency DB restore:** If data corruption occurred, pause app traffic, restore the pre-release `.sql.gz` snapshot to a recovery DB first, verify row counts and recent transactions, then switch traffic following owner approval. Never manually delete or rewrite `schema_migrations` checksums without documenting the reason.

---

## 9. Interim Payroll Operational Safeguards (`DEC-01` – `DEC-14`)

Until the owner and accounting/legal stakeholders sign off on `DEC-01` through `DEC-14` in `docs/implementation/attendance-payroll/05-business-decision-register.md` (currently `0/14` finalized):

> Note: `docs/implementation/attendance-payroll/05-business-decision-register.md` is maintained locally until committed, so it is referenced by path rather than a relative hyperlink.

- Treat automated payroll calculations as **provisional** — require manual dual review (Accountant + Owner/Admin) and sign-off against source attendance sheets before releasing bank transfers.
- Take a verified `scripts/backup_db.sh` snapshot before every payroll calculation lock and payout batch.
- Keep `attendance` and `payroll` period locks enforced; do **not** bypass locks or alter `PAID` historical periods directly — record corrections as explicit adjustment entries with supporting evidence.
- `PUT /api/employees/:id` remains intentionally unlocked during period locks so HR can prepare next-month compensation/profile changes; effective-dated compensation snapshots will be introduced in Phase 4 (`DEC-07`).
- Manually double-check edge cases covered by open decisions: monthly standard workdays (`DEC-01`), Hình thức trả lương (`DEC-02`: `MONTHLY`/`DAILY`/`HOURLY`/`PIECE_RATE`), session rates/rounding (`DEC-03`/`DEC-04`), missing `IN`/`OUT` punches (`DEC-05`), OT caps (`DEC-06`), mid-month grace/policy changes (`DEC-07`), sick leave (`DEC-08`), social insurance/negative net debt (`DEC-09`), allowances/advances (`DEC-10`), partial payouts (`DEC-11`), bank-card/lock permissions (`DEC-12`), legacy paid-period proofs (`DEC-13`), and holiday/weekend calendar multipliers (`DEC-14`).
- Once each `DEC-xx` is signed in the register, schedule the corresponding Phase 3/4 engine update rather than hot-patching formulas in production.
