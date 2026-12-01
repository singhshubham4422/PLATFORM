# Unified Engineering College Platform

PLATFORM is a Tauri/React student desktop app plus a Vite staff dashboard, backed by Supabase (Postgres, RLS, edge functions) and a shared Python/C/C++/Java language registry. Students sign in with an emailed code and keep working offline; code runs locally and results sync when online.

## Requirements

- Node.js 24 and pnpm 12.18.0
- Rust stable for native Tauri checks/builds
- PostgreSQL 16.2 for the Supabase migration and RLS tests (local binaries or Docker)
- Docker Desktop with WSL2/Linux containers for the optional local Judge0 service

## Local start

1. Copy `.env.example` to `.env`, set the Supabase project values, and install with `pnpm install`.
2. Start local PostgreSQL with `pnpm dev:infra` (or `pnpm infra:up` for the Docker stack).
3. Run the Supabase schema, RLS and auth tests with `pnpm test:supabase` (creates and drops a disposable database).
4. Start the desktop app with `pnpm dev:desktop`; use `pnpm dev:desktop:tauri` for the native shell.
5. Start the staff dashboard with `pnpm --filter @platform/dashboard dev`.
6. For isolated execution, follow [Judge0 setup](infra/judge/README.md), then set the re-check worker's `JUDGE_PROVIDER=judge0`, URL, and token. The local unsandboxed fixture is restricted to explicit `NODE_ENV=development` or `test`; never expose it to students.
7. Stop services with `pnpm infra:down`; stop Judge0 separately with `pnpm judge:down`.

The root pnpm scripts run the corresponding app or infrastructure commands. Regular tests are not evidence of sandbox readiness.

## Packages

- `apps/student-desktop`: student Tauri app (email-code sign-in, offline sync, local JavaScript/Python/C/C++/Java runner).
- `apps/dashboard`: staff/platform-owner dashboard served from GitHub Pages.
- `packages/language-config`: shared language metadata and validation.
- `packages/supabase-tests`: Postgres RLS, auth-hook and verdict tests against the real migrations.
- `supabase/`: migrations and edge functions (attempt submission, invitations, re-check).
- `content/j-platform-question-bank`: imported practice problems marked unreviewed.

Security note: the recovered bank is in local-only `.local/j-platform-question-bank/questions.json` and is practice-only. Its solutions and all 248 hidden tests were published in repository history; treat them as public forever and never use them in graded exams. Graded exams need newly authored questions and tests stored privately.

See [local development](docs/development/local-development-guide.md), [production deployment](docs/deployment/production-deployment-guide.md), and [known limitations](docs/operations/known-limitations.md). Production readiness is not claimed until the real Judge0 acceptance suite, SQLite persistence, and visual browser review pass.
