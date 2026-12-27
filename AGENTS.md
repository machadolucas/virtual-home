# Virtual Home agent guide

Virtual Home manages one household with owner-managed accounts. The Next.js web process and Node
worker share SQLite (Drizzle and better-sqlite3) and domain logic. The worker connects to Home
Assistant. The React Three Fiber workspace renders a supplied, immutable house-model package.

Start with [architecture](docs/architecture.md) and [decisions](docs/decisions.md). Use
[security](docs/security.md), [MCP](docs/mcp.md), [Home Assistant](docs/home-assistant.md),
[model contract](docs/model-contract.md), or [operations](docs/operations.md) for the corresponding
change. The [original design passes](docs/design-notes/README.md) are historical reference.

## Commands

- Use Node 24 or newer and the `packageManager` version in `package.json`.
- `pnpm dev` serves on `http://localhost:3010`. `pnpm worker:dev` runs the worker with tsx watch.
- `pnpm check` regenerates Next route types, typechecks, lints, and runs unit/integration tests before
  committing code. For documentation-only changes, check links, commands, and references.
- `pnpm exec vitest run <path>` runs focused tests. `pnpm test:e2e` starts the isolated Playwright
  harness with one worker. Follow the [browser suite guide](tests/e2e/README.md) and local resource
  policy. On the shared production Mac use only the [restricted test selection](tests/e2e/README.md#running-on-a-shared-16-gb-home-server)
  with one Chromium worker, WebGL disabled and the resource guard.
- `pnpm db:generate` generates migrations from `src/db/schema/`. `pnpm db:migrate` applies them.
  Back up production before applying a migration.
- `pnpm vh-admin <cmd>` is the server-side CLI for users, passwords, sessions, passkeys, model
  import, and diagnostics. `pnpm build` prepares the native OCR helper when supported, builds Next,
  and bundles the worker as `dist/worker/index.mjs`.

See [`.env.example`](.env.example). Set `VH_DATA_DIR` to a separate disposable directory for dev
and tests. Use `.env.local` for dev and `$VH_DATA_DIR/secrets/vh.env` (0600) for production.
`src/env.ts` validates startup configuration. If the dev page renders without hydrating, check for
blocked Next development requests and verify `allowedDevOrigins`. Keep `/_next/` excluded from both
the proxy matcher and the application security headers so the HMR WebSocket works.

## Hard rules (rule numbers are stable)

1. **Keep household data out of this public repository.** This includes photos, manuals, the real
   model package, databases, and secrets. Tests use synthetic inputs such as `tests/fixtures/model/`.
2. **Authorize every private route, server action, and page.** Use `requireSession()` directly or via
   `authed()`/`action()`, `requireSessionPage()` for page/layout redirects, and a fresh session for
   destructive or security operations. `src/proxy.ts` only checks cookie presence. `/mcp` checks a
   scoped bearer credential on each request, including uploads. Keep the public sign-in and Better
   Auth routes confined to authentication and `/api/health` confined to liveness. Serve private
   model files and attachments only through authenticated handlers, outside `public/`.
3. **Every write transaction uses `writeTx()` (BEGIN IMMEDIATE)** from `src/db/client.ts`. Keep
   transactions short and chunk bulk work.
4. **Time:** use epoch-millisecond integers (`*_ms`) for instants, `YYYY-MM-DD` text for household
   dates, and `HH:MM` for wall-clock time. Do calendar arithmetic in `src/domain/time.ts` with an
   injectable `Clock` and the household time zone. Better Auth adapter columns explicitly typed
   `timestamp_ms` are the exception to domain integer fields.
5. **Quantities** are integers in thousandths (`*_milli`, 2 pcs = 2000). Store money in cents.
6. **Never fabricate maintenance history.** Setup writes a schedule anchor. Snooze changes only
   reminders. Booking a professional and recovering telemetry cannot complete maintenance.
7. **The model package is immutable input.** Runtime data references `modelId`, semantic IDs such as
   `roomId` or `surfaceId`, and physical metre coordinates. Keep exploded/cutaway transforms in the
   presentation layer. Colouring mutates only the surface's own material.
8. **Home Assistant identities:** link by entity registry ID or device ID and platform plus unique
   ID. Keep display names descriptive. `unknown` and `unavailable` are missing readings and never
   become 0%. Use the constrained worker command path for controls and scenes.
9. **Notifications are idempotent.** Preserve tags, nonces, and `completion.request_id`. Record
   `sent` as the transport result. There is no delivery receipt.
10. Prefer explicit code. Owner/member authority is limited to account management for one household.

## Schema changes

- Use `newId()` from `src/db/ids.ts` for domain UUIDv7 primary keys. Prefer additive migrations.
- Never add or change a CHECK/UNIQUE on an existing table with children that use `ON DELETE CASCADE`.
  Drizzle can rebuild the parent, and its `DROP TABLE` cascades inside the transaction even with
  `PRAGMA foreign_keys=OFF`. See `drizzle/0002_sad_raza.sql`. Enforce those rules in code.
- Read generated SQL. Migrations are forward-only, with two-phase drops. Review the focused snapshot
  diff from `pnpm exec vitest run tests/integration/migrations.test.ts -u`.
- CLI/worker code that imports `src/server/**` must load `scripts/lib/serverOnly` first when running
  outside Next. The production worker bundle aliases `server-only` in `worker:build`.

## Implementation conventions

- `src/app` owns routes, `src/domain` pure logic, `src/db` storage, and `src/server` the authenticated
  adapters and the shared browser/MCP operations. `src/worker` owns HA, reminders, outbox, and jobs.
- Keep TypeScript strict with `noUncheckedIndexedAccess`. Validate HTTP, HA, and model inputs with
  Zod. Prefer server components and load the 3D viewer dynamically with `ssr: false` behind its
  error boundary. Use `src/ui` components and Tailwind tokens from `src/app/globals.css`.
- Test behavior with fake clocks, SQLite initialized through real migrations, and the fake HA
  WebSocket server. Use [verification](docs/verification.md) for coverage and recorded results.
- Use imperative, single-topic commit messages without attribution lines.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
