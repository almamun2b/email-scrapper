# Specification: Enterprise Next.js + Prisma (PostgreSQL) Starter

| | |
| --- | --- |
| Status | Draft for owner review |
| Date | 2026-11-17 |
| Audience | The engineers and coding agents who will scaffold and extend the project |
| Scope | A new, separate repository (not part of the email scraper). This file only specifies it. |

A production-grade, full-stack starter: a minimal landing site plus a minimal admin-managed user system. The product is small on purpose. The engineering around it is the deliverable: layering, error handling, auth, design system, SEO, accessibility, performance, testing, CI and agent workflow.

---

## 0. Decisions, verified facts and open points

### 0.1 Versions (checked against the npm registry and official docs on 2026-11-17)

| Area | Choice | Why |
| --- | --- | --- |
| Node.js | 24 LTS (`engines`: `>=22.12`) | Vitest 5 needs `^22.12 \|\| ^24`; Prisma 7 needs `^20.19 \|\| ^22.12 \|\| >=24`; Next 16 needs `>=20.9` |
| Package manager | pnpm 12 (pinned in `packageManager`) | Requested. pnpm blocks dependency install scripts by default, so approve the needed ones in `onlyBuiltDependencies` (`prisma`, `@prisma/engines`, `@node-rs/argon2`, `sharp`, `esbuild`, `@tailwindcss/oxide`) |
| Next.js / React | `next@^16.4`, `react@^19.3` | Turbopack default, `proxy.ts`, Cache Components, React Compiler stable, React 19.2 View Transitions |
| TypeScript | `typescript@~6.0.3` strict | `typescript-eslint@8.73` supports `<6.1.0` only. TS 7.0 is the npm `latest` tag but lint would break. Revisit when typescript-eslint adds 7 |
| Prisma | `prisma@~7.10`, `@prisma/client@~7.10`, `@prisma/adapter-pg@~7.10`, `pg` | **Prisma 7 as requested.** The npm `latest` tag is already an 8.0 release candidate, so never run `npm i prisma@latest`. Pin with `~` |
| Auth | `next-auth@5.0.0-beta.32` (Auth.js v5), exact pin | v5 is only on the `beta` tag. `latest` is v4. Its peers include Next 16. Exact-pin and upgrade deliberately (see risk R1) |
| Password hashing | `@node-rs/argon2` (argon2id) | Prebuilt binaries, no node-gyp |
| Styling | `tailwindcss@^4.3`, `@tailwindcss/postcss`, `tw-animate-css` | CSS-first v4 config |
| Class merging | `cn` (shadcn-ui/cn, `pnpm add cn`) | Drop-in for clsx + tailwind-merge. Re-exported from `src/lib/cn.ts` so it can be swapped in one line. Also add `class-variance-authority` |
| Validation | `zod@^4.6` | |
| Forms | `react-hook-form@^7.92`, `@hookform/resolvers@^7` | |
| Query building | `query-builder-prisma@0.3.2` (exact pin, 0.x) | Zero dependencies, imports nothing from Prisma, supports Prisma 7 |
| UI primitives | `radix-ui` (unified package) | Same base shadcn/ui uses: focus management, ARIA, keyboard |
| Theme | `next-themes` | |
| Motion | `motion` (with `LazyMotion`) plus CSS and React `<ViewTransition>` | |
| Env validation | `@t3-oss/env-nextjs` with zod | |
| Logging | `pino` | |
| Structured data | `schema-dts` | |
| Lint / format | `eslint@^10` (flat config), `eslint-config-next@16.4`, `typescript-eslint`, `prettier@^3.10`, `prettier-plugin-tailwindcss` | `next lint` is removed in Next 16. Use the ESLint CLI. `eslint-config-next` already bundles react, react-hooks and jsx-a11y |
| Git hooks | `husky@9`, `lint-staged@17`, `@commitlint/cli` + `config-conventional@21` | |
| Test | `vitest@5` + `@vitest/coverage-v8`, `@testing-library/react` + `user-event` + `jest-dom`, `jsdom`, `@playwright/test`, `@axe-core/playwright`, `@testcontainers/postgresql` (optional locally), `@lhci/cli` | |
| Dead-code | `knip` | |
| Agent tooling | `impeccable` (design skill and detector), `next-devtools-mcp`, `@playwright/mcp`, `@upstash/context7-mcp`, `shadcn` CLI (MCP + component reference) | |

Re-run `pnpm view <pkg> version` for every dependency in phase 1 and record the final versions in `ARCHITECTURE.md`.

### 0.2 Requirements that pull against each other, and how this spec resolves them

1. **"CRUD through a server API route" vs. "no client-side API calls, use Server Actions".** Resolved with one backend and two thin adapters:
   - The **controller layer** is the only backend entry point. Nothing touches the database except repositories, and nothing calls repositories except services.
   - **Server Actions** (`*.actions.ts`) are the only adapter the UI uses. Client components never `fetch`, never call `/api/*`, never use axios or SWR.
   - **Route Handlers** (`src/app/api/v1/**`) are the second adapter. They call the same controllers and exist for external consumers (mobile app, integrations, webhooks) and for health checks. The app's own UI does not call them. Both adapters share the same Zod schemas and the same error normalization.
   - The only allowed client-visible HTTP endpoint used by our own flow is Auth.js's `/api/auth/*` handler (the library requires it for OAuth callbacks and CSRF). Sign-in and sign-out are still triggered from Server Actions.
2. **"Client events must call Server Actions" vs. reads.** Reads happen in Server Components. Filters, sort and pagination are URL state: the client changes `searchParams` with `router.replace` (navigation, not an API call) and the Server Component re-renders. A client-initiated read that must not navigate (for example async option search in a select) goes through a Server Action wrapped by `useServerAction`.
3. **"Every page server-rendered and instant" vs. per-user pages.** Public pages are prerendered (static shell, Cache Components). Authenticated pages stream: static shell plus `<Suspense>` boundaries with skeletons, so the first byte and the layout arrive immediately and data fills in.
4. **"Lighthouse 100%" vs. real hosting.** The CI gate asserts 100 for Performance, Accessibility, Best Practices and SEO on `/` and `/login`, measured on a production build served locally with mobile emulation. Production hosting, CDN and network can lower the field score. Track field CWV separately (see §12).
5. **"Don't run lint/tsc in GitHub" vs. `next build`.** CI does not run ESLint or a separate `tsc`. `next build` still type-checks, and it must not be disabled (`ignoreBuildErrors` stays false). That is a side effect, not a lint job.
6. **"Impeccable".** Interpreted as the open-source Impeccable design skill and detector (`npx impeccable`, 62 deterministic UI anti-pattern rules). If another tool was meant, tell me.
7. **File names.** `DESIGN.md`, `ARCHITECTURE.md`, `AGENTS.md`, `CLAUDE.md` at the repo root (upper case is the convention that agent tools and Impeccable look for). You wrote `AGENT.md`. The standard name is `AGENTS.md`.

### 0.3 Open decisions for the owner (each has a default)

| # | Question | Default if you don't say |
| --- | --- | --- |
| D1 | Hosting target | Vercel-compatible, plus `output: 'standalone'` Dockerfile for self-hosting |
| D2 | Roles | `ADMIN` and `USER`. Only `ADMIN` manages users |
| D3 | Deletion | Soft delete (`deletedAt`) with audit log |
| D4 | Brand name, palette and typeface | Placeholder "Acme". Real tokens come from `/impeccable` during phase 4 and are written to `DESIGN.md`. Avoid Inter/Roboto, which Impeccable flags as overused |
| D5 | CSP on public pages | Nonce-based CSP forces dynamic rendering, which hurts the static landing page. Default: strict CSP with hashes/SRI on public pages if Next's stable support allows it at build time, otherwise nonce CSP only on authenticated routes and a tight static CSP on public ones. Record as an ADR |
| D6 | Rate limiter store | Postgres (`LoginAttempt` columns on `User`) to avoid extra infra. Upstash Redis behind the same interface if you want it |

---

## 1. Goals and non-goals

**Goals**
- Login-only authentication. Admin accounts are created by a seed script. Admins then create, edit, suspend and delete users.
- Strict layering (modular MVC), strict TypeScript, no business logic in components.
- A reusable, accessible, themeable component library under `src/components/ui`.
- Public site: landing page, header, footer, `robots.txt`, sitemap, JSON-LD, Open Graph.
- Enforced quality gates: format and lint on save and commit, type-check on commit, Conventional Commits, tests in CI.

**Non-goals (v1)**
- Self-registration, password-reset email, OAuth, MFA (the layering must allow adding them; list in the backlog).
- Multi-tenancy, i18n, payments.
- A separate REST client SDK.

---

## 2. Architecture: modular MVC

### 2.1 Mapping

| MVC role | Where | Rules |
| --- | --- | --- |
| **Model** | `modules/<x>/<x>.repository.ts`, `<x>.schema.ts`, `<x>.types.ts`, `prisma/schema.prisma` | Repositories are the only code that imports the Prisma client. They return plain domain objects, never raw Prisma payloads with secrets |
| **Controller** | `modules/<x>/<x>.controller.ts` | Authenticates and authorizes, validates input with Zod, calls services, maps to DTOs. No JSX, no Prisma |
| **Service** | `modules/<x>/<x>.service.ts` | Business rules, transactions, audit entries. Throws `AppError` subclasses |
| **View** | `app/**` (routes), `modules/<x>/components/**`, `components/**` | Server Components by default. `'use client'` only for interactivity. Views call actions (writes) or queries (reads), never services or repositories |
| **Adapters** | `modules/<x>/<x>.actions.ts` (Server Actions), `app/api/v1/**/route.ts` | Thin: parse request → call controller → shape response. Under ~30 lines each |

### 2.2 Dependency rule (enforced by ESLint `no-restricted-imports` and `server-only`)

```
app/ (routes)  →  modules/*/components, components/*
modules/*/components (server)  →  modules/*/queries  →  controller
modules/*/components (client)  →  modules/*/actions  →  controller
route handlers                 →  controller
controller → service → repository → core/db
```

- `repository` may only be imported by `service`. `service` only by `controller`. `controller` only by `actions`, `queries`, route handlers, `seed`.
- Files in `core/**`, `*.service.ts`, `*.repository.ts`, `*.controller.ts`, `*.queries.ts` start with `import 'server-only'`. A client component importing them fails the build.
- A module exposes its public surface only through `modules/<x>/index.ts` (types, schemas, actions, components). Cross-module imports use that barrel, never deep paths.
- Client components import types and Zod schemas (shared) from `*.schema.ts`, which must stay free of `server-only` code.

### 2.3 Directory layout

```
.
├── AGENTS.md  CLAUDE.md  ARCHITECTURE.md  DESIGN.md  README.md  CHANGELOG.md
├── .claude/            settings.json, skills/, agents/ (optional)
├── .mcp.json
├── .github/            workflows/, ISSUE_TEMPLATE/, PULL_REQUEST_TEMPLATE.md, CODEOWNERS, dependabot.yml
├── .husky/             pre-commit, commit-msg, pre-push
├── .vscode/            settings.json, extensions.json, launch.json
├── prisma/             schema.prisma, migrations/, seed.ts
├── prisma.config.ts
├── public/             images, icons, og assets (no robots/sitemap: generated)
├── tests/              e2e/, integration/, setup/, factories/
├── docker-compose.yml  Dockerfile
├── eslint.config.mjs  prettier.config.mjs  commitlint.config.mjs  lint-staged.config.mjs
├── next.config.ts  postcss.config.mjs  tsconfig.json  vitest.config.ts  playwright.config.ts  lighthouserc.json
└── src/
    ├── proxy.ts                      optimistic auth redirect + security headers only
    ├── app/
    │   ├── (marketing)/              layout.tsx (header+footer), page.tsx, privacy/, terms/
    │   ├── (auth)/login/             page.tsx
    │   ├── (dashboard)/dashboard/    layout.tsx (shell), page.tsx, users/, users/new/, users/[id]/, profile/
    │   ├── api/auth/[...nextauth]/route.ts
    │   ├── api/v1/health/route.ts    api/v1/users/route.ts  api/v1/users/[id]/route.ts
    │   ├── error.tsx  global-error.tsx  not-found.tsx  loading.tsx  forbidden.tsx  unauthorized.tsx
    │   ├── layout.tsx  robots.ts  sitemap.ts  manifest.ts  opengraph-image.tsx  icon.tsx
    │   └── globals.css
    ├── modules/
    │   ├── auth/   auth.config.ts auth.ts auth.schema.ts auth.service.ts auth.controller.ts
    │   │           auth.actions.ts auth.dal.ts components/ hooks/ index.ts
    │   ├── users/  user.schema.ts user.types.ts user.dto.ts user.repository.ts user.service.ts
    │   │           user.controller.ts user.actions.ts user.queries.ts components/ hooks/ index.ts
    │   └── audit/  audit.repository.ts audit.service.ts
    ├── core/                         server-only infrastructure
    │   ├── db/prisma.ts              singleton client (adapter-pg)
    │   ├── errors/                   app-error.ts codes.ts normalize.ts prisma-errors.ts zod-errors.ts
    │   ├── http/                     problem.ts route-handler.ts (withErrorHandling) request-id.ts
    │   ├── actions/                  create-action.ts action-result.ts
    │   ├── security/                 password.ts rate-limit.ts headers.ts csp.ts
    │   ├── query/                    list-query.ts (Zod → QueryBuilder bridge)
    │   ├── logger.ts  env.ts  config.ts
    ├── components/
    │   ├── ui/                       design-system primitives (§9)
    │   ├── layout/                   header, footer, nav, mobile-nav, dashboard-shell, skip-link
    │   └── seo/                      json-ld.tsx
    ├── hooks/                        generic hooks (§9.4)
    ├── lib/                          cn.ts, format.ts, constants.ts, routes.ts, utils
    ├── styles/                       tokens.css (imported by globals.css)
    └── generated/prisma/             Prisma client output (git-ignored)
```

Path alias: `@/*` → `src/*`. No relative imports that climb out of a folder (`../../`). Lint rule.

---

## 3. Data model (Prisma 7 + PostgreSQL)

### 3.1 Prisma 7 setup (from the official Next.js guide)

`prisma.config.ts` holds the connection and seed command. `schema.prisma` has no `url`:

```ts
import 'dotenv/config';
import { defineConfig, env } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations', seed: 'tsx prisma/seed.ts' },
  datasource: { url: env('DATABASE_URL') },
});
```

```prisma
generator client {
  provider = "prisma-client"            // never "prisma-client-js"
  output   = "../src/generated/prisma"  // required in v7, git-ignored
}
datasource db { provider = "postgresql" }
```

- Import from `@/generated/prisma/client`, never from `@prisma/client`.
- `src/core/db/prisma.ts`: `new PrismaClient({ adapter: new PrismaPg({ connectionString, max }) , omit: { user: { passwordHash: true } } })`, cached on `globalThis` outside production. `omit` makes the hash opt-in on every query. Only the auth service asks for it explicitly.
- `PrismaClient` without an adapter throws in v7. Migrations use `DATABASE_URL`; if a pooler is used at runtime, add `DIRECT_URL` for migrations through the config.
- `pnpm db:generate` runs on `postinstall` and before `dev`, `build` and `test`.
- Seeding is no longer automatic in v7. Run `pnpm db:seed` explicitly. Because the seed is a CLI script, it imports from `src/core/db` with a relative-safe tsconfig path (`tsx` handles `paths`).

### 3.2 Schema (v1)

```prisma
enum Role { ADMIN USER }
enum UserStatus { ACTIVE SUSPENDED }

model User {
  id               String     @id @default(uuid(7))
  email            String     @unique            // stored lower-cased and trimmed
  name             String
  passwordHash     String
  role             Role       @default(USER)
  status           UserStatus @default(ACTIVE)
  sessionVersion   Int        @default(0)        // bump to revoke every session of this user
  failedLoginCount Int        @default(0)
  lockedUntil      DateTime?
  lastLoginAt      DateTime?
  avatarUrl        String?
  createdAt        DateTime   @default(now())
  updatedAt        DateTime   @updatedAt
  deletedAt        DateTime?
  auditLogs        AuditLog[] @relation("Actor")

  @@index([role, status])
  @@index([createdAt])
  @@index([deletedAt])
  @@map("users")
}

model AuditLog {
  id        String   @id @default(uuid(7))
  actorId   String?
  actor     User?    @relation("Actor", fields: [actorId], references: [id], onDelete: SetNull)
  action    String                       // "user.create", "auth.login.failed", ...
  entity    String
  entityId  String?
  metadata  Json?                        // never secrets or full PII
  ip        String?
  requestId String?
  createdAt DateTime @default(now())

  @@index([entity, entityId])
  @@index([actorId, createdAt])
  @@map("audit_logs")
}
```

Notes: email uniqueness is case-insensitive by normalizing on write (a `citext` extension is the alternative). A partial unique index excluding soft-deleted rows is needed if emails may be reused after deletion (raw SQL migration). Default: a deleted user's email stays reserved. Migrations are committed. `prisma migrate deploy` runs in deploy, `migrate dev` locally. Never edit an applied migration.

### 3.3 Seed

`prisma/seed.ts`, idempotent (`upsert` by email). Reads `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `SEED_ADMIN_NAME` from validated env. Refuses to run with the example password when `NODE_ENV=production`. Hashes with the same `password.ts`. Never logs the password. In development it may also create a few sample users (`SEED_SAMPLE_USERS=true`).

---

## 4. Backend: errors, validation and API contract

### 4.1 `AppError`

```ts
class AppError extends Error {
  readonly code: ErrorCode;          // stable machine code, e.g. 'USER_EMAIL_TAKEN'
  readonly status: number;           // HTTP status
  readonly isOperational: boolean;   // true = expected, safe to show; false = bug
  readonly details?: Record<string, unknown>;   // safe, client-visible
  readonly fieldErrors?: Record<string, string[]>;
  constructor(init: { code; message; status; isOperational?; details?; fieldErrors?; cause? })
}
```

Subclasses: `ValidationError` (400/422), `AuthenticationError` (401), `AuthorizationError` (403), `NotFoundError` (404), `ConflictError` (409), `RateLimitError` (429, `retryAfter`), `ServiceUnavailableError` (503), `InternalError` (500, `isOperational: false`). `ErrorCode` is a closed union in `codes.ts`. Codes are part of the public API contract and are never reused.

### 4.2 Normalization (`normalizeError(unknown): AppError`)

One function turns anything thrown into an `AppError`. Order of checks:

1. **Next control-flow errors** (`redirect`, `notFound`, `forbidden`, `unauthorized`): re-thrown untouched with `unstable_rethrow`. They are never caught and logged as failures.
2. `AppError` → as is.
3. **Zod** (`ZodError`) → `ValidationError` with `fieldErrors` from `z.flattenError()` and form-level errors kept separately. Messages are user-safe.
4. **Prisma**, by error class and `code`:

| Prisma | Maps to |
| --- | --- |
| `P2002` unique violation | `ConflictError` `*_ALREADY_EXISTS`, field taken from `meta.target` (guard for the driver-adapter shape: it may be `meta.driverAdapterError`) |
| `P2025` record not found | `NotFoundError` |
| `P2003` foreign key | `ConflictError` `RELATED_RECORD_EXISTS` or `ValidationError` |
| `P2000` value too long, `P2006`/`P2007` bad value | `ValidationError` |
| `P2034` write conflict / deadlock | `ConflictError` `RETRY`, flagged retryable |
| `P2024` pool timeout | `ServiceUnavailableError` |
| `PrismaClientValidationError` | `InternalError` (our bug, details only in logs) |
| `PrismaClientInitializationError` | `ServiceUnavailableError` |
| anything else | `InternalError` |

5. **Auth.js** (`AuthError`, `CredentialsSignin`) → `AuthenticationError` with one generic message (no account enumeration).
6. Everything else → `InternalError` (`isOperational: false`), original kept as `cause`.

Rules: non-operational errors are logged at `error` with stack and request id and shown to users as a generic message plus an error `digest`/request id. Operational errors log at `warn` or `info`. Raw Prisma messages, SQL and stack traces never reach the client.

### 4.3 Where errors are handled

| Surface | Handler | Result |
| --- | --- | --- |
| Server Action | `createAction()` wrapper | Returns `ActionResult<T>` = `{ ok: true; data } \| { ok: false; error: { code; message; fieldErrors?; requestId } }`. Expected failures never throw to the client |
| Route Handler | `withErrorHandling()` wrapper | RFC 9457 `application/problem+json` (`type`, `title`, `status`, `detail`, `code`, `errors`, `requestId`) |
| Server Component | Route `error.tsx` boundaries (`'use client'`, `reset()`), `not-found.tsx`, `forbidden.tsx`, `unauthorized.tsx` | Friendly page. The error `digest` is shown for support |
| Root | `global-error.tsx` | Last resort, includes its own `<html>` and minimal styles |
| Process | `instrumentation.ts` `onRequestError` | Logs and forwards unhandled request errors (Sentry-ready hook) |

### 4.4 `createAction()` pipeline

`createAction({ name, input: ZodSchema, auth: 'public' | 'user' | 'admin', handler })` runs, in order: request id → session check → role check → `safeParse` input → rate limit (if configured) → handler (calls controller) → audit → cache invalidation (`updateTag`/`revalidatePath` declared by the handler) → `normalizeError` on failure → `ActionResult`. Every Server Action in the repo is created through it. Lint rule: a file named `*.actions.ts` may only export values returned by `createAction`.

Server Actions are public HTTP endpoints. Authorization is therefore checked inside every action and controller, never only in the page or the proxy.

### 4.5 List queries with `query-builder-prisma`

- `core/query/list-query.ts` defines the Zod schema shared by URL params, actions and route handlers: `page` (≥1), `limit` (1..100, default 10), `q`, `sortBy` (enum of allowed fields), `sortOrder`, plus module filters (`role`, `status`).
- Repositories build queries like: `new QueryBuilder(prisma.user).search({ searchText: q, fields: ['name','email'] }).filter({ role, status }).sortBy({...}).paginate({ page, limit }).select(userListSelect).executeWithMeta()`.
- **Allow-lists only.** Searchable, filterable and sortable fields come from constants in the module, never straight from the request. Values pass Zod first.
- Soft-delete scope (`deletedAt: null`) is a seed `where` in the repository so no caller can forget it.
- Response shape is `{ data, meta: { page, limit, total, totalPage } }`. Cursor pagination (`cursorPaginate`) is used for the audit log feed.
- Pin the package exactly. It is `0.x`, so minor versions may break. Wrap it in `core/query` so only one place imports it.

### 4.6 Logging and observability

`pino` JSON logs with `requestId`, `userId`, `module`, `action`. Redaction list: `password`, `passwordHash`, `authorization`, `cookie`, `token`, `email` at `info` level and below (email hashed). `/api/v1/health` (liveness) and `/api/v1/health/ready` (DB `SELECT 1`). Optional Sentry via `instrumentation.ts`, off by default (privacy).

---

## 5. Authentication and session management

### 5.1 Model

- Auth.js v5, **Credentials provider only**, **JWT session strategy** (Credentials cannot use database sessions in Auth.js). No registration route exists.
- Cookie: `__Secure-authjs.session-token` in production (`httpOnly`, `secure`, `sameSite=lax`, path `/`). `AUTH_SECRET` required, 32+ bytes, documented rotation procedure. `trustHost` only behind a known proxy (`AUTH_TRUSTED_HOSTS`).
- JWT `maxAge` 8 h, `updateAge` 15 min (sliding). Absolute cap through an `iat`/`authTime` claim: re-login after 7 days.
- JWT carries only `sub`, `role`, `sessionVersion`, `authTime`. Everything else is read from the database.

### 5.2 Revocation and trust

JWTs cannot be revoked by themselves, so the data access layer re-checks them:

- `auth.dal.ts` exports `verifySession()` wrapped in React `cache()`: reads the session, loads `{ status, role, sessionVersion, deletedAt }` for the `sub`, and rejects if the user is gone, suspended, or `sessionVersion` differs. It is called by every controller, every layout that renders user data, and every Server Action. One cheap indexed query per request.
- Suspending a user, deleting a user, changing a role or a password bumps `sessionVersion`, which logs out every session at the next request.
- `proxy.ts` (Next 16 name for middleware, Node runtime) does only an optimistic check: no session cookie → redirect `/dashboard/**` to `/login?next=…`; session cookie present → redirect `/login` to `/dashboard`. It also sets the request id and security headers. It never calls the database and is not the security boundary.
- `next` redirect target is validated (relative paths only) to prevent open redirects.

### 5.3 Login

`auth.actions.ts#loginAction` → `auth.controller` → `auth.service.authenticate()`:
1. Zod: `email` (trim, lower-case, max 254), `password` (1..128).
2. Rate limit per IP and per email (Postgres counters or Upstash): 5 failures in 15 min → `lockedUntil` +15 min. Response is the same generic "Invalid email or password".
3. Lookup user. If absent, verify against a dummy argon2 hash anyway (constant-time, no user enumeration).
4. argon2id verify (parameters per OWASP: m=19 MiB, t=2, p=1 minimum, tuned on the target host). Rehash if parameters changed.
5. Reject suspended/deleted/locked users with the same generic message (audit log keeps the real reason).
6. Reset `failedLoginCount`, set `lastLoginAt`, audit `auth.login.success`. Sign in with `signIn('credentials', { redirect: false })` inside the action and return `ActionResult`, so the form shows errors inline. Navigate with `redirect()` only after success.

Logout: `logoutAction` (Server Action) calls `signOut`. Password change: current password required, bumps `sessionVersion`, re-issues the current session.

### 5.4 Client auth context

"No client-side API calls" means the stock `next-auth/react` `SessionProvider` (which fetches `/api/auth/session`) is **not** used.

- The root dashboard layout (a Server Component) calls `verifySession()` and passes a minimal `AuthUser` (`id`, `name`, `email`, `role`, `avatarUrl`) to `<AuthProvider user={…}>`.
- `AuthProvider` (client) exposes `useAuth()` → `{ user, isAdmin, can(permission) }`. A permissions map lives in `modules/auth/permissions.ts` and is shared by server checks and UI hiding.
- UI hiding is a convenience. The server always re-checks.
- After profile updates the action calls `refresh()` so the layout re-renders with the new user.

---

## 6. Data flow rules (Server Components, Server Actions, caching)

1. **Reads**: Server Component → `modules/x/x.queries.ts` → controller. Queries run in parallel (`Promise.all`) or stream through `<Suspense>`. No waterfall.
2. **Writes**: client form → `useServerAction` → `x.actions.ts` → controller. Forms use `action={formAction}` and `useActionState` (works before hydration where possible) plus React Hook Form for client validation UX. Server validation is authoritative and maps `fieldErrors` back onto RHF fields via `useZodForm`.
3. **Caching (Cache Components, `cacheComponents: true`)**:
   - Public data uses `'use cache'` with `cacheLife` and `cacheTag`.
   - User-specific reads authorize first, outside the cached scope, then call a cached function with explicit arguments, for example `getUsersPage(query)` tagged `users`. Never read `cookies()`/`headers()` inside `'use cache'`.
   - Mutations end with `updateTag('users')` / `updateTag('user:<id>')` (read-your-writes) and `refresh()` where the header counts change. `revalidateTag(tag, 'max')` for background refresh.
4. **Pending and optimistic UI**: `useTransition`/`useActionState` pending states, `useOptimistic` for switch/status toggles with rollback on error.
5. **Streaming**: every dashboard route has a `loading.tsx` skeleton that mirrors the final layout (zero layout shift).
6. **Params**: `await props.params`, `await props.searchParams`, `await cookies()`. Types come from `next typegen` (`PageProps<'/route'>`).
7. Typed routes on (`typedRoutes: true`), routes defined once in `lib/routes.ts`.

---

## 7. Features

### 7.1 Pages

| Route | Rendering | Content |
| --- | --- | --- |
| `/` | Static (prerendered) | Hero, features (3–4), how it works, CTA, FAQ. One `<h1>` |
| `/login` | Static shell + form | Login form, error summary, link back home. `noindex` |
| `/privacy`, `/terms` | Static | Placeholder legal copy |
| `/dashboard` | Streamed | Welcome, counts (total/active/suspended) |
| `/dashboard/users` | Streamed, admin only | Searchable, filterable, sortable, paginated table (URL state) |
| `/dashboard/users/new`, `/dashboard/users/[id]` | Streamed, admin only | Create / edit form, status switch, role select, delete in a confirm modal |
| `/dashboard/profile` | Streamed | Edit own name, change password, theme preference |
| `/api/v1/*` | Route Handlers | Same controllers, JSON problem details (§4.3). `users` CRUD, `health` |

### 7.2 User management rules

- Create: name, email, role, temporary password (generated or entered, ≥12 chars, strength meter) with "must change on first login" flag (`mustChangePassword`, add to schema in v1).
- Cannot delete or demote the last active admin, cannot suspend yourself (service-level `ConflictError`).
- Every mutation writes an `AuditLog` row in the same transaction.
- List table columns: avatar+name, email, role badge, status switch, last login, created, row actions (menu).

---

## 8. Design system (`src/components/ui`)

### 8.1 Principles

- shadcn/ui concepts: copy-in components you own (not a runtime dependency), `cva` for variants, Radix primitives for behavior, `cn()` for merging, `data-slot`/`data-state` attributes for styling hooks. `pnpm dlx shadcn@latest` can be used as a reference and to seed components, then adapted to project rules. The `components.json` uses Tailwind v4, RSC, `@/` aliases.
- Every component: typed props extending native element props, `ref` as a prop (React 19), `className` merged last, no hard-coded colors, all states handled (§8.5), documented in a short JSDoc and covered by a test.
- Limits: **a component file ≤ 200 lines, a function ≤ 150 lines.** Split into sub-components or hooks when approaching them.

### 8.2 Component inventory

Form: `Button`, `IconButton`, `Input`, `TextInput` (label + input + hint + error, wires `aria-describedby`/`aria-invalid`), `PasswordInput`, `Textarea`, `Checkbox`, `RadioGroup`/`Radio`, `Switch`, `RangeSlider`, `Select` (custom, Radix, searchable option), `NativeSelect` (styled `<select>`), `Label`, `FormField`/`Form` (RHF integration), `FormErrorSummary`.
Display: `Badge`, `Avatar` (image with fallback initials, `next/image`), `Card`, `Table` (semantic `<table>` primitives: `Table`, `TableHeader`, `TableRow`, `TableHead` with sortable `aria-sort`, `TableCell`, `TableCaption`, own implementation, **no TanStack Table**), `Pagination`, `Skeleton`, `Spinner`, `EmptyState`, `Alert`, `Separator`, `Kbd`.
Overlay: `Modal`/`Dialog`, `ConfirmDialog`, `Tooltip` (custom Radix wrapper: delay, hoverable, dismissible, keyboard focus), `DropdownMenu`, `Popover`, `Toast` (sonner, `role="status"`).
Navigation: `Link` (wraps `next/link`, external-link handling), `Breadcrumb`, `Tabs`, `SkipLink`.
Theme: `ThemeProvider`, `ThemeToggle` (light / dark / system, accessible labelled menu).
Motion: `Reveal` and `Stagger` wrappers built on `LazyMotion` (loaded only where used).

### 8.3 Tokens and Tailwind v4 (CSS-first, no `tailwind.config.js`)

`globals.css`:

```css
@import 'tailwindcss';
@import 'tw-animate-css';
@import './styles/tokens.css';
@custom-variant dark (&:is(.dark *));

:root { --background: oklch(...); --foreground: oklch(...); /* light values */ }
.dark { --background: oklch(...); --foreground: oklch(...); /* dark values */ }

@theme inline {
  --color-background: var(--background);
  --color-foreground: var(--foreground);
  /* primary, secondary, muted, accent, destructive, success, warning, info, border, input, ring, card, popover (+ -foreground each) */
  --font-sans: var(--font-sans-face);
  --radius-sm: calc(var(--radius) - 4px);
  --radius-md: calc(var(--radius) - 2px);
  --radius-lg: var(--radius);
  --ease-out-quart: cubic-bezier(0.25, 1, 0.5, 1);
}
```

- All colors are semantic CSS variables in OKLCH, defined for `:root` (light) and `.dark`, then mapped with `@theme inline` so utilities like `bg-primary` follow the theme without `dark:` prefixes in components.
- Required token groups: color (surface, content, brand, status), radius, shadow, spacing scale, type scale (fluid with `clamp`), z-index, motion (durations 100/150/250 ms, easings), focus ring.
- Contrast is verified by test: body text ≥ 4.5:1, large text and UI boundaries ≥ 3:1 in both themes, for every token pair used.
- Use v4 features: container queries (`@container`, `@sm:`), `size-*`, `text-balance`, `starting:` variants for enter animations, `field-sizing-content`, `inert`, `@utility` for repeated patterns, `@source` only when needed, CSS `color-mix`. Native cascade layers.
- `prettier-plugin-tailwindcss` sorts classes with `tailwindStylesheet: './src/app/globals.css'` and `tailwindFunctions: ['cn', 'cva']`.
- Theme: `next-themes` with `attribute="class"`, `defaultTheme="system"`, `enableSystem`, `disableTransitionOnChange`, `<html suppressHydrationWarning>`, `color-scheme` set in CSS so native controls and scrollbars match. No flash of wrong theme (the provider injects a blocking script; confirm it passes the CSP, see D5).

### 8.4 Reusable hooks (`src/hooks`, generic) and module hooks

`useServerAction` (transition + pending + toast + field error mapping), `useZodForm` (RHF + `zodResolver` + `applyServerErrors`), `useAuth`, `useDebounce`, `useDebouncedCallback`, `useMediaQuery`, `useDisclosure`, `useControllableState`, `useLocalStorage` (SSR-safe), `useCopyToClipboard`, `useUrlState`/`useQueryParams` (typed `searchParams` updates with `router.replace` in a transition), `usePrefersReducedMotion`, `useIsHydrated`, `useEventCallback`, `useOnKeyDown`. Hooks are pure and tested with `renderHook`.

### 8.5 Interaction states (every interactive component)

default → `hover` (only on hover-capable devices; Tailwind v4 does this) → `focus-visible` (2 px ring, offset, ≥ 3:1 contrast, never removed) → `active` (pressed, `scale` or shade) → `disabled` (`disabled:` + `aria-disabled`, no pointer events, not just opacity: also a different cursor and text contrast kept readable) → `loading` (spinner, `aria-busy`, width does not jump, still focusable via `aria-disabled`) → `invalid` (`aria-invalid`, color + icon + text, never color alone) → `selected`/`checked`/`current` (`aria-current`, `data-state`). Touch targets ≥ 44×44 px on touch devices (minimum 24×24 for WCAG 2.2). Transitions only on `transform`, `opacity`, `color`, `background-color`, `box-shadow`.

### 8.6 Motion

CSS first (transitions, `starting:`, `@keyframes`). `motion` only for orchestrated sequences and layout animation, via `LazyMotion` + `m.*` with `domAnimation`. React `<ViewTransition>` for route transitions. Everything respects `prefers-reduced-motion: reduce` (global CSS rule plus `useReducedMotion`). No bounce/elastic easing, no layout-property animation (Impeccable rules). Animations never delay LCP: hero content renders visible on the server.

### 8.7 Layout components

`Header` (logo, primary nav, theme toggle, login/dashboard button, mobile drawer with focus trap), `Footer` (nav groups, legal links, year computed on the server), `DashboardShell` (sidebar collapsing to a bottom/drawer nav on mobile, user menu), `Container`, `PageHeader`, `Section`. Mobile-first breakpoints, tested at 320, 375, 768, 1024, 1440 px. No horizontal scroll at 320 px and 400 % zoom.

---

## 9. SEO, discoverability and structured data

- **Metadata API**: `metadataBase` from `NEXT_PUBLIC_SITE_URL`, title template (`%s | Acme`), description, canonical (`alternates.canonical`), Open Graph and Twitter cards, `viewport` and `themeColor` (light/dark), `generator: false`, `formatDetection`. Per-page `generateMetadata` for dynamic routes.
- `app/robots.ts`: allow `/`, disallow `/dashboard`, `/api`, `/login`; reference the sitemap and host. In non-production environments return `disallow: /` for everything (plus `X-Robots-Tag: noindex` on preview deployments).
- `app/sitemap.ts`: public routes only, with `lastModified` and `changeFrequency`. Uses `generateSitemaps` if it ever grows.
- `app/manifest.ts`, `icon.tsx`/`apple-icon`, `opengraph-image.tsx` (generated with `next/og`) at 1200×630.
- **JSON-LD** (`components/seo/JsonLd`): typed with `schema-dts`, rendered as `<script type="application/ld+json">` with every `<` in the JSON replaced by its unicode escape, backslash-u003c (XSS-safe) and a CSP nonce when used. Landing: `Organization`, `WebSite` (with `SearchAction` only if search exists), `WebPage`, `FAQPage` (if FAQ is real content), `BreadcrumbList` on nested public pages. Validate in CI with a test that parses every emitted block.
- `noindex, nofollow` (via `metadata.robots`) on `/login` and the dashboard.
- Semantic HTML: `header`, `nav` (labelled), `main` (one per page, `id="main"`), `section` with headings, `article`, `footer`, `ul/li` for lists, `button` for actions and `a` for navigation, never the reverse. One `h1` per page, heading levels not skipped, descriptive link text, `lang="en"`.
- Images: `next/image` only. Explicit `width`/`height` or `fill` + `sizes`, `priority` + `fetchPriority` on the LCP image only, descriptive `alt` (empty `alt=""` for decoration), AVIF/WebP, blur placeholders for large photos. `images.remotePatterns` (never `domains`), `qualities` listed explicitly (default is `[75]`). SVG icons inline or as components.

---

## 10. Performance and Core Web Vitals

Targets (p75, mobile): LCP ≤ 1.8 s (hard limit 2.5 s), INP ≤ 150 ms (hard 200 ms), CLS ≤ 0.02 (hard 0.1), TTFB ≤ 600 ms. Lighthouse (mobile preset, production build, local): 100 / 100 / 100 / 100 on `/` and `/login`; ≥ 95 performance on dashboard routes.

Techniques (also the review checklist):
- **Server first**: Server Components, static prerender of public pages, streaming for dashboards. Smallest possible client islands (`'use client'` leaves, not layouts).
- **JS budget**: landing page first-load JS ≤ 90 kB gzip (asserted in Lighthouse CI with `resource-summary:script:size`; Next 16 no longer prints sizes in `next build`). Analyze with `@next/bundle-analyzer` (or Next's built-in analyzer if the installed version has one). Heavy client code (`motion`, modal content, charts) loads with `next/dynamic` or `LazyMotion`.
- **React Compiler** (`reactCompiler: true` + `babel-plugin-react-compiler`): no manual `useMemo`/`useCallback` unless measured.
- **Fonts**: `next/font` (self-hosted, `display: 'swap'`, subset, preload only the used weights, `adjustFontFallback` for zero shift). At most two families.
- **CSS**: Tailwind v4 emits only used utilities, no CSS-in-JS, no runtime style libs.
- **Images and media**: see §9. LCP image preloaded, below-the-fold `loading="lazy"`.
- **Third parties**: none by default. If analytics is added, privacy-friendly and loaded with `@next/third-parties` / `next/script` `strategy="lazyOnload"`.
- **Navigation**: `next/link` prefetching, `loading.tsx`, skeletons sized exactly like content, `<Activity>`/View Transitions for smoothness.
- **Caching headers**: immutable hashed assets (default), `images.minimumCacheTTL` kept at the 4 h default or higher, gzip/brotli at the host, HTTP/2+.
- **Database**: indexed query columns, `select` only needed fields, `Promise.all`, connection pool sized to the host (`max` tuned), no N+1 (use `include`/`select` or batched queries).
- **No layout shift**: reserve space for images, fonts with fallback metrics, skeletons mirror layout, no late-injected banners.
- **Measurement**: Lighthouse CI on every PR (assert), `useReportWebVitals`-compatible reporting to a server action/endpoint disabled by default, Chrome DevTools/CrUX after launch.

---

## 11. Accessibility (WCAG 2.2 AA minimum, AAA where cheap)

- **Perceivable**: text alternatives, captions if media is added, contrast per §8.3 in both themes, forced-colors and `prefers-contrast` support, no information by color alone, reflow at 320 px, text resize to 200 %, text spacing override safe, `prefers-reduced-motion`.
- **Operable**: everything usable by keyboard, visible focus, logical tab order (no positive `tabindex`), `SkipLink` as first focusable element, no keyboard traps (modals trap on purpose and restore focus), Escape closes overlays, target size (§8.5), tooltips are hoverable, persistent and dismissible (WCAG 1.4.13) and also open on keyboard focus, timeouts warned (session expiry shows a notice).
- **Understandable**: `lang`, consistent navigation, labels and instructions on every field, errors identified in text and linked (`aria-describedby`), error summary focused on submit failure, `autocomplete` tokens (`email`, `current-password`, `new-password`), confirmation for destructive actions, predictable focus (the new route moves focus to `h1`).
- **Robust**: valid, semantic HTML first, ARIA only when native elements cannot do the job, Radix for composite widgets, live regions for toasts and async results, `aria-sort` on sortable headers, `aria-current="page"`, `aria-busy` on loading regions, unique page titles.
- **Verification**: `eslint-config-next` (jsx-a11y rules) at lint, `@axe-core/playwright` scan of every route in light and dark in e2e (zero violations gate), keyboard-only e2e for login, user create, delete confirm, and the select/tooltip/modal components, manual screen-reader pass (NVDA + VoiceOver) before launch, recorded in `docs/accessibility-statement.md`.

---

## 12. Security and privacy

- **Headers** (`next.config.ts` `headers()` + `proxy.ts` for nonce): `Content-Security-Policy` (default-src 'self', no `unsafe-eval`, `frame-ancestors 'none'`, `base-uri 'self'`, `form-action 'self'`, `object-src 'none'`, `upgrade-insecure-requests`; see D5), `Strict-Transport-Security` (2 years, preload when the domain is ready), `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` (camera, microphone, geolocation, payment off), `Cross-Origin-Opener-Policy: same-origin`, no `X-Powered-By` (`poweredByHeader: false`).
- **Server Actions**: `experimental.serverActions.allowedOrigins` limited to our domains, `bodySizeLimit` kept small, action IDs are not a security boundary, authorize inside each action.
- **Input**: every external input parsed by Zod, `.strict()` objects (no mass assignment), length caps, normalized email. Output encoding by React; no `dangerouslySetInnerHTML` except the escaped JSON-LD helper (lint-banned elsewhere).
- **Secrets**: only in env, validated at boot by `core/env.ts` (server and client schemas separated, only `NEXT_PUBLIC_*` reaches the browser). `.env*` git-ignored except `.env.example`. `passwordHash` is `omit`ted by default. `import 'server-only'` on secret-bearing modules, and `taintObjectReference` is an optional extra.
- **Passwords**: argon2id, min 12 chars, check against a small common-password list, no composition rules theatre, max 128. Never logged, never in audit metadata.
- **Abuse**: login and action rate limits, lockout, generic error messages, audit trail for auth and admin mutations.
- **Supply chain**: lockfile committed, `pnpm install --frozen-lockfile` in CI, `onlyBuiltDependencies` allow-list, Dependabot (weekly, grouped), `pnpm audit` as a scheduled workflow (not a PR gate), GitHub secret scanning and push protection, CodeQL workflow (security analysis, not lint), `SECURITY.md` with a disclosure contact, `minimumReleaseAge` in pnpm config to avoid day-zero malicious releases.
- **Privacy**: no third-party trackers or fonts from external CDNs, only strictly necessary cookies (session + theme preference in `localStorage`), so no consent banner is required; if analytics is added later it must be consent-gated. Privacy policy and terms pages exist. PII minimized (name, email). Right to erasure: soft delete plus a documented hard-purge script that anonymizes audit rows. Logs carry no raw PII.

---

## 13. Testing

| Layer | Tool | What | Gate |
| --- | --- | --- | --- |
| Unit (backend) | Vitest (`node` env) | `AppError`, `normalizeError` (every Prisma code, Zod, Auth.js), password hashing, permissions, list-query schema, services with mocked repositories | CI |
| Unit (frontend) | Vitest (`jsdom`) + Testing Library + user-event + jest-dom | Every `ui` component: roles, labels, keyboard, states, variants, controlled/uncontrolled. Hooks via `renderHook`. Forms: validation and server-error mapping | CI |
| Integration | Vitest (`node`) against a **real PostgreSQL** | Repositories, services and controllers: migrations applied, unique violations, soft-delete scope, last-admin rule, audit rows, session revocation. Each test file gets its own schema or uses transaction rollback; seeded by factories in `tests/factories` | CI (Postgres service container) |
| Contract | Vitest | Route Handlers return problem+json with correct status and codes; Server Actions return `ActionResult` for every failure path | CI |
| E2E | Playwright (chromium, firefox, webkit; desktop + mobile projects) | Login/logout, admin creates/edits/suspends/deletes a user, suspended user is rejected, access control (USER cannot reach `/dashboard/users`), theme switch persists, responsive nav, SEO endpoints (`/robots.txt`, `/sitemap.xml`, JSON-LD parses), axe scan per route and theme | CI |
| Performance | Lighthouse CI (`@lhci/cli`) | Scores and budgets in §10 on `/` and `/login`, ≥ 0.95 for authenticated pages | CI (non-blocking on forks) |
| Visual (optional) | Playwright screenshots | Component gallery `/dev/ui` (dev only, `notFound()` in production) | Local |

Conventions: unit tests colocated as `*.test.ts(x)`; integration/e2e under `tests/`. Async Server Components cannot be unit-tested in Vitest, so they are covered by e2e and by testing the queries and components separately. Coverage (v8): ≥ 85 % lines for `core/**` and `modules/**/*.{service,controller,repository}.ts`, ≥ 80 % for `components/ui`. Tests are deterministic (fake timers, seeded data), isolated, and run in parallel. `MSW` is added only if an external HTTP dependency appears.

---

## 14. Developer workflow, quality gates and tooling

### 14.1 Scripts (`package.json`)

```
dev                next dev
build              prisma generate && next build
start              next start
lint               eslint .
lint:fix           eslint . --fix
format             prettier --write .
format:check       prettier --check .
typecheck          tsc --noEmit --incremental
test               vitest run
test:watch         vitest
test:unit          vitest run --project unit
test:integration   vitest run --project integration
test:e2e           playwright test
test:coverage      vitest run --coverage
lighthouse         lhci autorun
db:generate        prisma generate
db:migrate         prisma migrate dev
db:deploy          prisma migrate deploy
db:seed            prisma db seed
db:studio          prisma studio
db:reset           prisma migrate reset (blocked in production by a guard script)
db:up / db:down    docker compose up -d db / down
knip               knip
prepare            husky
postinstall        prisma generate
```

### 14.2 Git hooks (Husky) and what runs where

| Hook | Runs | Notes |
| --- | --- | --- |
| `pre-commit` | `lint-staged` (`eslint --fix --max-warnings=0` then `prettier --write` on staged files), then `pnpm typecheck` | Format, lint and type-check happen **at commit**, as requested. The type-check is whole-project (tsc cannot check single files) and incremental, so it stays fast |
| `commit-msg` | `commitlint --edit` | Conventional Commits. Types: feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert. Scopes limited to modules (`auth`, `users`, `ui`, `db`, `seo`, `deps`, `ci`, …). Header ≤ 100 chars, lower-case subject, no trailing period |
| `pre-push` | `vitest related --run` on changed files | Fast safety net. Skippable in emergencies with `--no-verify`, but CI is the final gate for tests |

### 14.3 ESLint (flat config, `eslint.config.mjs`)

- `eslint-config-next` (core-web-vitals + typescript), `typescript-eslint` `strictTypeChecked` + `stylisticTypeChecked` (project service), `eslint-config-prettier` last.
- Project rules: `max-lines-per-function` 150 (skip blanks and comments), `max-lines` 200 for `**/*.tsx` and 300 for other files, `complexity` 12, `max-depth` 4, `max-params` 4, `@typescript-eslint/consistent-type-imports`, `no-restricted-imports` for the dependency rule (§2.2) and for `@prisma/client`, `console` banned (use `logger`), `no-restricted-syntax` against `fetch(` in client files and `dangerouslySetInnerHTML`, `react-hooks` strict, `eqeqeq`, `no-floating-promises`, `no-misused-promises`, `switch-exhaustiveness-check`.
- Overrides: tests may exceed size limits; `prisma/seed.ts` and config files may use `console`.

### 14.4 Prettier

`prettier.config.mjs`: `semi`, `singleQuote`, `trailingComma: 'all'`, `printWidth: 100`, `plugins: ['prettier-plugin-tailwindcss']` (must be last), `tailwindStylesheet`, `tailwindFunctions: ['cn','cva']`. `.prettierignore` covers `src/generated`, `.next`, `pnpm-lock.yaml`, migrations. `.editorconfig` mirrors it (LF, 2 spaces, final newline).

### 14.5 TypeScript (`tsconfig.json`)

`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noPropertyAccessFromIndexSignature`, `verbatimModuleSyntax`, `isolatedModules`, `forceConsistentCasingInFileNames`, `moduleResolution: bundler`, `paths: { "@/*": ["./src/*"] }`, Next plugin. If `exactOptionalPropertyTypes` fights a dependency's types, keep it on and add narrow adapters rather than turning it off. `any` is lint-banned (`no-explicit-any`) and `@ts-expect-error` needs a description.

### 14.6 VS Code (`.vscode/`)

`settings.json` (committed):
```jsonc
{
  "editor.formatOnSave": true,
  "editor.defaultFormatter": "esbenp.prettier-vscode",
  "editor.codeActionsOnSave": { "source.fixAll.eslint": "explicit", "source.organizeImports": "never" },
  "eslint.useFlatConfig": true,
  "eslint.validate": ["javascript", "javascriptreact", "typescript", "typescriptreact"],
  "prettier.requireConfig": true,
  "typescript.tsdk": "node_modules/typescript/lib",
  "typescript.enablePromptUsesWorkspaceTsdk": true,
  "typescript.preferences.importModuleSpecifier": "non-relative",
  "typescript.preferences.autoImportFileExcludePatterns": ["**/generated/**"],
  "files.associations": { "*.css": "tailwindcss" },
  "tailwindCSS.classFunctions": ["cn", "cva"],
  "editor.quickSuggestions": { "strings": "on" },
  "css.lint.unknownAtRules": "ignore",
  "files.eol": "\n",
  "files.insertFinalNewline": true,
  "search.exclude": { "**/.next": true, "**/src/generated": true, "pnpm-lock.yaml": true },
  "[prisma]": { "editor.defaultFormatter": "Prisma.prisma" },
  "[json]": { "editor.defaultFormatter": "esbenp.prettier-vscode" }
}
```
`extensions.json` recommends: Prettier, ESLint, Tailwind CSS IntelliSense, Prisma, Vitest Explorer, Playwright Test, EditorConfig, Error Lens, Conventional Commits, Code Spell Checker, Pretty TypeScript Errors. `launch.json`: Next server-side and client-side debug, Vitest debug.

---

## 15. CI/CD and release (GitHub)

Principle: **lint and type-check run locally at commit; GitHub runs tests.**

`.github/workflows/ci.yml` (on `pull_request` and push to `main`, concurrency group cancels superseded runs, `permissions: contents: read`, Node from `.nvmrc`, pnpm cache, `--frozen-lockfile`):
1. `unit` job: `pnpm test:unit --coverage`, uploads coverage.
2. `integration` job: `services.postgres` (postgres:18), `DATABASE_URL`, `pnpm db:deploy`, `pnpm test:integration`.
3. `e2e` job: build (`next build` type-checks implicitly), `pnpm db:deploy && pnpm db:seed`, Playwright with browsers cached, uploads traces/report on failure.
4. `lighthouse` job: build, `next start`, `lhci autorun` with assertions (§10).
5. Final `ci-ok` job aggregates required checks for branch protection.

No ESLint, Prettier or standalone `tsc` job in GitHub (they run in hooks).

Other workflows and files:
- `codeql.yml` (weekly + PR), `audit.yml` (scheduled `pnpm audit`, opens an issue), `dependabot.yml` (npm + github-actions, grouped weekly, ignores Prisma majors: stay on 7 until deliberately migrated).
- `release.yml`: Release Please (or Changesets) creates release PRs and tags from Conventional Commits, updates `CHANGELOG.md` and version. No human edits to the changelog.
- `deploy` workflow (or the host's Git integration): `prisma migrate deploy` as a release step before the new version receives traffic. Migrations must be backwards compatible (expand/contract).
- `PULL_REQUEST_TEMPLATE.md` (what/why/test/screenshots/a11y/perf checklist), issue forms, `CODEOWNERS`, `SECURITY.md`, `CONTRIBUTING.md`.
- Branch protection (documented, set by the owner): `main` protected, PR required, `ci-ok` required, linear history, signed commits optional, no force-push.
- Docker: multi-stage `Dockerfile` (`output: 'standalone'`, non-root user, `HEALTHCHECK` on `/api/v1/health`), `docker-compose.yml` with Postgres 18 for local dev.

**Launch checklist** (`docs/launch-checklist.md`): env vars set and validated, migrations applied, admin seeded and the seed password rotated, `AUTH_SECRET` unique per environment, domain + HTTPS + HSTS, `robots.txt` and sitemap submitted to Search Console, JSON-LD validated (Rich Results Test), OG image preview, Lighthouse/CWV on the production URL, axe + manual screen-reader pass, backup and restore tested, error reporting and alerting, rollback plan, privacy and terms reviewed.

---

## 16. AI-agent workflow (project files)

### 16.1 Files

| File | Purpose |
| --- | --- |
| `AGENTS.md` | Canonical, tool-neutral instructions: commands, layout, rules below, links to `ARCHITECTURE.md` and `DESIGN.md`. Keep under ~200 lines |
| `CLAUDE.md` | Starts with `@AGENTS.md`, `@ARCHITECTURE.md`, `@DESIGN.md`, then Claude-specific notes only (no duplication) |
| `ARCHITECTURE.md` | Layers and dependency rule (§2), data flow (§6), error model (§4), auth/session (§5), directory map, ADR index, final dependency versions |
| `DESIGN.md` | Brand, tokens (light and dark), type scale, spacing, radius, motion, component rules, states, a11y rules, do/don't. Generated and kept current with Impeccable (`/impeccable init` → review → commit) |
| `docs/adr/NNNN-*.md` | One page per significant decision (D1–D6 above, auth strategy, cache strategy) |

### 16.2 Hard rules written into `AGENTS.md` and `CLAUDE.md`

1. **Function ≤ 150 lines. Component file ≤ 200 lines.** Split earlier. ESLint enforces it.
2. Follow the layer rule: UI → actions/queries → controller → service → repository → Prisma. No Prisma outside repositories. No `fetch` or `/api` calls from client code. Client events call Server Actions.
3. Validate every input with Zod. Return `ActionResult`, throw `AppError` subclasses, never raw errors. Authorize inside every action/controller.
4. Use design tokens and `ui` components. No hex colors, no inline `style`, no `dark:` overrides for token colors, no new primitive without checking `components/ui`.
5. Strict TypeScript: no `any`, no non-null `!` without a comment, no `@ts-ignore`.
6. Every change ships with tests. Run `pnpm typecheck && pnpm test` before declaring done. Verify UI changes in the browser (desktop and 375 px, light and dark).
7. Use `pnpm`. Do not edit `src/generated/`, applied migrations, `pnpm-lock.yaml` by hand, or `.env*`. Never run `prisma migrate reset` or `db push` against a non-local database.
8. Prisma stays on **7.x**. Do not upgrade to 8 or switch to `prisma-client-js`. Read the Next.js docs bundled in `node_modules/next/dist/docs/` before using a Next API you are unsure of (Next 16 changed several).
9. **Git: never add Claude (or any AI) as author or co-author.** No `Co-Authored-By: Claude…`, no "Generated with Claude Code" line, in commits, PR descriptions or tags. Commit with the user's own git identity already configured (global `user.name`/`user.email`). Never pass `--author`, never run `git config user.*`, never use `-c user.name=…`. Conventional Commits, small and scoped.

### 16.3 `.claude/settings.json`

```jsonc
{
  "attribution": { "commit": "", "pr": "" },
  "includeCoAuthoredBy": false,
  "permissions": {
    "allow": [
      "Bash(pnpm:*)", "Bash(pnpm dlx:*)", "Bash(npx impeccable:*)", "Bash(git status:*)", "Bash(git diff:*)",
      "Bash(git log:*)", "Bash(git add:*)", "Bash(git commit:*)", "Bash(docker compose:*)"
    ],
    "ask": ["Bash(git push:*)", "Bash(pnpm db:migrate:*)", "Bash(pnpm add:*)"],
    "deny": [
      "Bash(git config user.*)", "Bash(git config --global:*)", "Bash(git * --author*)",
      "Bash(git -c user.*)", "Bash(git push --force*)", "Bash(git push -f*)", "Bash(git reset --hard*)",
      "Bash(prisma migrate reset*)", "Bash(pnpm prisma migrate reset*)", "Bash(rm -rf*)",
      "Read(.env)", "Read(.env.*)", "Edit(src/generated/**)", "Edit(prisma/migrations/**)", "Edit(pnpm-lock.yaml)"
    ]
  },
  "hooks": {
    "PostToolUse": [{ "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": ".claude/hooks/format.sh" }] }]
  },
  "enableAllProjectMcpServers": false,
  "enabledMcpjsonServers": ["next-devtools", "prisma", "context7", "playwright", "shadcn"]
}
```
(`.claude/hooks/format.sh` reads the hook's JSON from stdin, takes `tool_input.file_path` and runs Prettier on it when the file type is supported. The exact hook input format and the `attribution` keys are confirmed against the Claude Code settings docs when the file is written. `.env.example` stays readable. A reviewed `Edit(prisma/migrations/**)` deny means new migrations are created by the Prisma CLI, never hand-written, except when a human overrides.) Personal overrides go in the git-ignored `.claude/settings.local.json`.

### 16.4 `.mcp.json` (project-scoped, reviewed before use)

| Server | Command | Why |
| --- | --- | --- |
| `next-devtools` | `npx -y next-devtools-mcp@latest` | Live dev-server errors, routes, page metadata, upgrade helpers |
| `prisma` | `npx -y prisma mcp` | Local Prisma: migrate status, Studio |
| `context7` | `npx -y @upstash/context7-mcp` | Current library docs (Next, Tailwind, Zod, RHF) in prompts |
| `playwright` | `npx -y @playwright/mcp@latest` | Agent-driven browser checks and screenshots |
| `shadcn` | `npx shadcn@latest mcp` | Browse reference component registry |
| `figma` (optional) | remote Figma MCP | Only if a Figma file exists |

None of them receive secrets. Database MCP access points at the local Docker database only.

### 16.5 Skills and plugins

- **Impeccable**: `npx impeccable install -y --providers=claude --scope=project`, then `/impeccable init` (writes the design context into `DESIGN.md`), and during work `/impeccable audit`, `/impeccable polish`. `pnpm exec impeccable detect src --json` runs in the pre-push hook and in CI as an advisory step, and the detector's exit code 2 (primary findings) fails the PR checklist but not the test job.
- **Project skills** in `.claude/skills/`: `new-module` (scaffold a module with schema/repository/service/controller/actions/queries/tests), `new-ui-component` (cva + Radix + states + test + a11y checklist), `add-migration` (schema change, migration, seed, tests), `release` (changelog and tag).
- **Optional community skills** to evaluate in phase 0 (verify provenance first): React/Next performance best-practices skills, a web-interface-guidelines review skill.
- **Plugins** (Claude Code): Prisma, Context7 and Playwright plugins are optional equivalents of the MCP servers above. Use one or the other, not both.

---

## 17. Environment variables (`.env.example`, validated in `core/env.ts`)

```
NODE_ENV=development
NEXT_PUBLIC_SITE_URL=http://localhost:3000
DATABASE_URL=postgresql://app:app@localhost:5432/app
DB_POOL_MAX=10
AUTH_SECRET=                       # openssl rand -base64 32
AUTH_URL=http://localhost:3000
SEED_ADMIN_EMAIL=admin@example.com
SEED_ADMIN_PASSWORD=               # required, no default
SEED_ADMIN_NAME=Admin
LOG_LEVEL=info
```
Missing or invalid values stop the server at boot with a clear message. Client-exposed values are `NEXT_PUBLIC_*` only.

---

## 18. Delivery plan and acceptance criteria

| Phase | Deliverable | Done when |
| --- | --- | --- |
| 0 | Repo, docs skeleton, tooling | `pnpm i` clean; hooks, VS Code settings, Claude settings, `.mcp.json`, `AGENTS.md`/`CLAUDE.md` in place; Impeccable installed; versions re-verified and recorded |
| 1 | Next 16 + Tailwind v4 + Prisma 7 foundation | `pnpm dev` and `build` work; DB up via Docker; first migration; env validation; singleton client; health endpoint |
| 2 | Core backend | `AppError`, `normalizeError` (tested for every mapped code), `createAction`, `withErrorHandling`, logger, list-query bridge |
| 3 | Auth | Seeded admin can log in/out; lockout and revocation work; proxy redirects; `AuthProvider`/`useAuth`; all auth tests green |
| 4 | Design system | Tokens (light and dark), theme switch, every component in §8.2 with states, tests and an axe-clean `/dev/ui` gallery; `DESIGN.md` written |
| 5 | Public site | Header, footer, landing, legal pages, `robots`, sitemap, manifest, OG image, JSON-LD; Lighthouse 100 ×4 |
| 6 | User management | Full CRUD with table, filters, pagination, audit, last-admin guard; Route Handler parity |
| 7 | Hardening | CSP decision (D5), rate limits, security headers, a11y manual pass, coverage thresholds met |
| 8 | CI and launch | Workflows green, Docker image builds, release automation, launch checklist complete |

**Definition of done (every PR):** type-check and lint clean at commit; tests added and green in CI; no function > 150 or component > 200 lines; no client-side API calls; new UI has all states, keyboard support, both themes, 375 px and desktop checked; axe clean; no Lighthouse budget regression; docs (`ARCHITECTURE.md`/`DESIGN.md`/ADR) updated when a rule or pattern changes; Conventional Commit messages with no AI attribution.

---

## 19. Risks

| # | Risk | Mitigation |
| --- | --- | --- |
| R1 | Auth.js v5 is still a beta, and its maintenance was reported to have moved to another team (check the current status before phase 3) | Exact-pin `5.0.0-beta.32`. All auth code sits behind `modules/auth` (service/DAL/`AuthProvider`), so replacing it (for example with Better Auth) touches one module. Record in an ADR. Credentials+JWT only, which is the most exercised path |
| R2 | Prisma 8 is the npm `latest` | Pin `~7.10` and ignore majors in Dependabot. Plan the 7→8 move as its own task |
| R3 | `query-builder-prisma` is 0.x | Exact pin, single wrapper in `core/query`, contract tests in the repository integration suite |
| R4 | TypeScript 7 vs typescript-eslint | Stay on `~6.0.3` until typescript-eslint supports 7 |
| R5 | Cache Components is new and stricter (dynamic data outside `<Suspense>` fails the build) | Adopt in phase 1 rather than retrofitting. Cache only non-user data directly, user data through argument-keyed cached functions |
| R6 | Perfect Lighthouse scores can regress from one image or script | Budgets in CI on PRs, a rule against third-party scripts without an ADR |
| R7 | Strict CSP vs static rendering vs theme script | Decide D5 early (phase 1) with a measured prototype |
| R8 | `exactOptionalPropertyTypes` and library types | Narrow adapter types; do not disable the flag |
| R9 | Husky `pre-commit` type-check slows commits as the repo grows | `tsc --incremental`; if it exceeds ~10 s consistently, move the type-check to `pre-push` and tell the owner (this changes the "at commit" requirement) |

---

## 20. Out of scope for the first release (backlog)

Password reset by email, MFA/passkeys, OAuth providers, self-registration with email verification, user avatars upload (needs storage), i18n, organization/team model, API keys for the REST API, background jobs, full-text search, feature flags.
