# RBAC Backend — Phase 1: Foundation & Database

Node.js + Express 5 + TypeScript + Prisma 6 + PostgreSQL.

## 1. What Phase 1 delivers

- Project setup: TypeScript strict mode, `tsx` hot reload in dev, `tsc` build for production.
- Validated configuration: the app refuses to start if `.env` is missing or invalid.
- Security middleware: Helmet, a CORS whitelist with credentials, rate limiting (a general limit and a stricter `authRateLimiter` that Phase 2 applies to the auth endpoints), 100 kb body limit, `x-powered-by` disabled, simple query parser (no nested-object injection).
- Observability: request ids (`X-Request-Id`), structured pino logs with secrets redacted.
- Centralized error handling: one consistent error shape. Prisma, Zod and JSON-parse errors are mapped to proper HTTP codes.
- Zod `validate()` middleware and reusable pagination/uuid schemas.
- Complete **Prisma schema for all 13 tables**, the initial migration (+ CHECK constraints) and **idempotent seeders**.
- Health endpoints, plus graceful shutdown on SIGINT/SIGTERM.

## 2. Folder structure

```
backend/
├── prisma/
│   ├── schema.prisma                     # all models, relations, indexes
│   ├── migrations/
│   │   ├── migration_lock.toml
│   │   └── 20261207000000_init/migration.sql
│   └── seeders/
│       ├── index.ts                      # idempotent seed runner (one transaction)
│       └── data/                         # actions, modules, roles, menus definitions
├── src/
│   ├── config/        env.ts (Zod-validated env) · cors.ts
│   ├── database/      prisma.ts (singleton client, DB ping)
│   ├── middleware/    requestId · httpLogger · rateLimiter · validate · notFound · errorHandler
│   ├── modules/health health.routes.ts
│   ├── shared/errors  AppError + BadRequest/Validation/Unauthorized/Forbidden/NotFound/Conflict/TooManyRequests
│   ├── types/         express.d.ts (req.id, req.validatedQuery)
│   ├── utils/         logger.ts · apiResponse.ts · password.ts
│   ├── routes.ts      root API router (feature modules plug in here)
│   ├── app.ts         builds the Express app (importable by tests)
│   └── server.ts      boots the HTTP server, DB check, graceful shutdown
├── prisma.config.ts   Prisma CLI config (schema, migrations, seed command)
├── .env.example
├── tsconfig.json / tsconfig.build.json
└── package.json
```

## 3. Important files

| File | Why it matters |
|---|---|
| `src/config/env.ts` | Every setting is typed and validated once. Bad config = clear error at boot, not a runtime surprise. |
| `src/app.ts` | Middleware order: helmet → requestId → logger → CORS → /health → rate limit → body parsers → cookies → API routes → 404 → error handler. |
| `src/middleware/errorHandler.ts` | The **only** place errors become HTTP responses. Unknown errors become a generic 500 (stack trace only outside production). Prisma `P2002` → 409, `P2025` → 404, `P2003` → 409. |
| `src/middleware/validate.ts` | `validate({ body, query, params })` with Zod. Unknown keys are stripped, and controllers only see clean data. |
| `src/utils/password.ts` | Password policy (8–128 chars, upper, lower, digit, symbol) and bcrypt hashing (`BCRYPT_SALT_ROUNDS`, default 12). |
| `prisma/schema.prisma` | Source of truth for the database. snake_case in PostgreSQL, camelCase in TypeScript. |
| `prisma/seeders/index.ts` | Creates actions → modules → permissions → roles → menus → Super Admin. Safe to re-run: it never overwrites changes made in the UI. |

## 4. Database

### Tables (13)

`users`, `roles`, `user_roles`, `modules`, `actions`, `permissions`, `role_permissions`, `menus`, `menu_permissions`, `refresh_tokens`, `password_reset_tokens`, `login_attempts`, `audit_logs`, plus the enum `permission_scope (ALL | OWN)`.

### Extra integrity rules in the migration (CHECK constraints)

- `users.email` must be lower-case; `failed_login_count >= 0`.
- Role codes look like `SUPER_ADMIN`; module/action codes look like `user_profiles`.
- Permission keys look like `module:action`.
- A module or menu cannot be its own parent.

### What the seeder creates

| Item | Count / content |
|---|---|
| Actions | 10: view, list, create, edit, delete, export, import, approve, reject, print |
| Modules | dashboard, access_control (group) → users, roles, permissions, modules, menus; audit_logs |
| Permissions | 34, generated as `module:action` (e.g. `users:create`) |
| Roles | `SUPER_ADMIN` (system, all permissions), `ADMIN` (system, everything except create/edit/delete on permissions, modules and menus), `VIEWER` (all `view` + `list`) |
| Menus | Dashboard · Access Control ▸ (Users, Roles, Permissions, Modules, Menus) · Audit Logs |
| User | Super Admin from `SEED_ADMIN_EMAIL` / `SEED_ADMIN_USERNAME` / `SEED_ADMIN_PASSWORD` |

> Soft-deleted rows keep their unique values (email, username, codes). This keeps the audit history unambiguous; a deleted record is restored rather than re-created.

## 5. Setup & run

```powershell
cd D:\soilcharger\rbac-system\backend
npm install
```

1. Edit `.env` and replace `CHANGE_ME` in `DATABASE_URL` with your PostgreSQL `postgres` password.
   (`JWT_ACCESS_SECRET` and `SEED_ADMIN_PASSWORD` were generated randomly when the project was created.)
2. Create the database and apply the migration. `migrate dev` creates `rbac_db` if it does not exist:

```powershell
npx prisma migrate dev
```

3. Seed:

```powershell
npm run db:seed
```

4. Start the API:

```powershell
npm run dev
```

### Option B: Prisma local dev database (no PostgreSQL password needed)

This is the setup currently in `.env`. Prisma runs a local Postgres server named `rbac` on port 51214.

```powershell
npx prisma dev start rbac
```

Run that after every reboot, before `npm run dev`. Its connection string must keep `connection_limit=1&pgbouncer=true`: the local server shares sessions between connections, and without those flags you get `prepared statement "s0" already exists`. Apply migrations with `npx prisma migrate deploy` (not `migrate dev`, whose shadow database writes into the same local database). To move to the installed PostgreSQL 17, swap the two `DATABASE_URL` lines in `.env`, then run `npx prisma migrate dev` and `npm run db:seed`.

Other scripts: `npm run build` / `npm start` (production), `npm run typecheck`, `npm run prisma:studio` (browse the data), `npm run db:reset` (drop, migrate and re-seed: **destroys data**).

## 6. Endpoints available in Phase 1

| Method | URL | Description |
|---|---|---|
| GET | `/health` | Liveness check |
| GET | `/health/ready` | Readiness check (pings PostgreSQL) |
| GET | `/api/v1` | API info |

### Sample responses

`GET /health` → 200
```json
{ "success": true, "data": { "status": "ok", "uptime": 12, "timestamp": "2026-12-07T09:49:17.882Z" } }
```

`GET /health/ready` → 200 (or 503 when the DB is unreachable)
```json
{ "success": true, "data": { "status": "ready", "database": "up" } }
```

Unknown route → 404
```json
{ "success": false, "error": { "code": "NOT_FOUND", "message": "Route GET /api/v1/nope not found", "requestId": "60a20a4d-..." } }
```

Malformed JSON → 400 `INVALID_JSON` · Origin not in `CORS_ORIGINS` → 403 `FORBIDDEN` · Rate limit exceeded → 429 `TOO_MANY_REQUESTS`.

## 7. How to test Phase 1

```powershell
curl.exe -i http://localhost:5000/health
```

```powershell
curl.exe -i http://localhost:5000/health/ready
```

```powershell
curl.exe -i http://localhost:5000/api/v1/does-not-exist
```

```powershell
curl.exe -i -H "Origin: http://evil.com" http://localhost:5000/api/v1
```

Check that:
- every response has an `X-Request-Id` header and Helmet headers (`X-Content-Type-Options: nosniff`, ...);
- `npx prisma studio` shows 10 actions, 8 modules, 34 permissions, 3 roles, 8 menus and 1 user;
- running `npm run db:seed` a second time reports "already present" / "menus created: 0" and creates no duplicates.

---

## Phase 2: Authentication

Login, refresh-token rotation with reuse detection, logout/logout-all, sessions, lockout, forgot/reset/change password and profile. Full details, endpoint samples and test steps: [../docs/phase-2-authentication.md](../docs/phase-2-authentication.md).

## Phase 3: Access Control Core

Permission resolver (multi-role union, cached by `perm_version`), `authorize()` middleware, OWN/ALL data scope, privilege-escalation guard, dynamic menu filtering, `/me/permissions`, `/me/menus` and `/me/access`. Details and integration guide: [../docs/phase-3-access-control.md](../docs/phase-3-access-control.md).

## Phase 4: Admin APIs

Users, Roles (with permission assignment), Actions, Modules (auto-generated permissions), Permissions (with matrix) and Menus (tree, reorder): all with authorization, escalation rules, data scope, audit logging and permission invalidation. Endpoints and samples: [../docs/phase-4-admin-apis.md](../docs/phase-4-admin-apis.md).

## Phase 5: Dashboard & Audit Logs

Dashboard stats, time-zone-aware login chart, recent activity, audit log list/detail/filters, streamed CSV export (formula-injection safe) and login attempts. Details: [../docs/phase-5-dashboard-audit.md](../docs/phase-5-dashboard-audit.md).
