# Multi-Branch Inventory and Reporting System (RBAC)

A secure web-based multi-branch inventory and reporting system with **Role-Based Access Control (RBAC)** designed as a thesis prototype, scalable for police or government use.

## Features

- **Three user roles** with strict permissions:
  - **Super Admin**: Full control — user/branch management, system config, audit logs, backup
  - **Main Office**: Oversight — view all branches, approve/reject reports, analytics, summaries
  - **Branch User**: Submit inventory reports, edit own records, attach files, view history (scoped to ~41 branches)
- **Security**: bcrypt password hashing, password strength rules, JWT auth, RBAC on all APIs, input validation (express-validator), audit trail
- **Modules**: User Management, Branch Management, Inventory Submission, Reports & Dashboard (charts), Audit Logs, Notifications (alerts main office on submission), Backup simulation

## Quick Start

### Prerequisites

- Node.js 18+
- npm
- **Windows**: For the server database (better-sqlite3), you may need [Build Tools for Visual Studio](https://visualstudio.microsoft.com/visual-cpp-build-tools/) or run `npm rebuild better-sqlite3` after `npm install` in the `server` folder.

### Setup

```bash
# Install root and server dependencies
npm install
cd server && npm install && cd ..

# Initialize database and seed demo data
cd server
npm run init-db
npm run seed
cd ..

# Install client dependencies
cd client && npm install && cd ..

# Run backend and frontend (from repo root)
npm run dev
```

- **Backend**: http://localhost:4000  
- **Frontend**: http://localhost:3000 (proxies `/api` to backend)

### Demo logins (password for all: `SecurePass123!`)

| Role         | Username    |
|-------------|-------------|
| Super Admin | `superadmin`|
| Main Office | `mainoffice`|
| Branch User | `branch1` … `branch5` |

---

## System Design

### Architecture

- **Backend**: Node.js, Express, SQLite (better-sqlite3). REST API with JWT in `Authorization: Bearer <token>`.
- **Frontend**: React 18, Vite, React Router, Tailwind CSS, Recharts. Single-page app with role-based navigation and dashboards.
- **Database**: SQLite for prototype; schema is straightforward to port to PostgreSQL/MySQL for production.

### Data model (summary)

- **roles**: super_admin, main_office, branch_user
- **branches**: code, name, region, address, contact_phone, is_active
- **users**: username, email, password_hash, full_name, role_id, branch_id (nullable for non–branch users)
- **inventory_reports**: branch_id, submitted_by, report_period_start/end, status (draft | submitted | approved | rejected), approved_by, notes
- **inventory_items**: report_id, item_name, category, quantity, unit, notes
- **report_attachments**: report_id, file_name, file_path, uploaded_by
- **audit_logs**: user_id, action, resource_type, resource_id, details, ip_address, user_agent
- **notifications**: user_id, title, message, type, related_type, related_id, read_at
- **backup_logs**: triggered_by, backup_type, path, status

### API overview

| Area        | Endpoints (examples)        | Auth / role          |
|------------|-----------------------------|----------------------|
| Auth       | POST /api/auth/login, GET /api/auth/me | Public / JWT        |
| Users      | GET/POST /api/users, PATCH/DELETE /api/users/:id | JWT, super_admin for create/delete |
| Branches   | GET/POST /api/branches, PATCH/DELETE /api/branches/:id | JWT, super_admin for create/delete |
| Inventory  | GET/POST /api/inventory, GET/PATCH/DELETE /api/inventory/:id, approve/reject, items, attachments | JWT, branch-scoped / main_office approve |
| Audit      | GET /api/audit?action=&resource_type= | JWT, super_admin only |
| Backup     | POST /api/backup/trigger, GET /api/backup/logs | JWT, super_admin only |
| Notifications | GET /api/notifications, PATCH :id/read, POST mark-all-read | JWT |

---

## Security Features

1. **Authentication**
   - Passwords hashed with **bcrypt** (cost 12).
   - **Password rules**: min 10 characters, uppercase, lowercase, number, special character (enforced on create/change password).
   - **JWT** with configurable expiry (e.g. 7d); stored in frontend localStorage; sent as `Authorization: Bearer <token>`.

2. **Authorization (RBAC)**
   - Every protected route checks JWT and then role:
     - Super Admin: users, branches CRUD, audit, backup.
     - Main Office: list users/branches, list all reports, approve/reject, dashboard across branches.
     - Branch User: only own branch’s reports, own records, submit/edit draft, view own history.
   - Branch-scoped APIs validate `branch_id` against `req.user.branchId` for branch users.

3. **Audit trail**
   - Logins (success/failure), user/branch/report create/update/delete, report submit/approve/reject, password change, backup trigger.
   - Stored in `audit_logs` with user_id, action, resource_type, resource_id, details, IP, user-agent.

4. **Input validation**
   - express-validator on login, user create, branch create, report create (dates, lengths, formats).
   - Parameterized SQL (better-sqlite3 prepared statements) to avoid SQL injection.

5. **HTTPS / deployment**
   - App is HTTPS-ready: run behind a reverse proxy (e.g. nginx) with TLS; set `NODE_ENV=production` and a strong `JWT_SECRET`. Optional: encrypt sensitive fields at rest (e.g. PII) in a future enhancement.

---

## Notifications

- When a branch user **submits** a report (status → submitted), the backend creates a notification for all active **Main Office** users.
- Frontend shows unread count and list in the header; “Mark all read” and per-notification read are supported.

---

## Backup (simulation)

- **Manual backup**: Super Admin can trigger a one-shot DB copy via “Create backup now”; path and status are stored in `backup_logs`.
- For production: use OS/cron or a job queue to run periodic copies (or use managed DB backups); the same `backup_logs` table can record scheduled runs if desired.

---

## Future Enhancements for Real-World Deployment

- **Database**: Move to PostgreSQL/MySQL with connection pooling and migrations.
- **2FA**: Optional TOTP (e.g. speakeasy) — schema already has `two_factor_secret` and `two_factor_enabled` on users.
- **Field-level encryption**: Encrypt PII/sensitive fields in DB with a KMS or app-level key.
- **Rate limiting**: Apply per-IP/per-user limits on login and sensitive endpoints.
- **Session management**: Optional refresh tokens and server-side session revocation.
- **Scheduled backups**: Cron or job runner calling backup API or direct DB dump.
- **Reporting**: Export to PDF/Excel, more dashboard filters and date ranges.
- **Multi-tenancy**: If needed, add an organization/agency layer above branches.

---

## License

This project is for thesis/prototype use. Adapt and license as needed for your institution.
