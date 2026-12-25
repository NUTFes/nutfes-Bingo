# Project agent guide

## Environment

- Use Node `26.2.0` and pnpm `11.2.2`, as defined in `mise.toml` and CI.
- Use pnpm only. Do not use npm or yarn.
- Add or remove dependencies with `mise run add <pkg>`, `mise run add -D <pkg>`, or `mise run remove <pkg>`.
- Dependency changes must update `pnpm-lock.yaml`.
- Keep `minimumReleaseAge` and `trustPolicy: no-downgrade` in `pnpm-workspace.yaml`.
  Fix vulnerable dependencies and rerun the audit. Never disable it or lower its severity threshold.

## Runtime assumptions

- The supported Cloudflare development runtime and Vite client/Worker build run through Docker.
- Do not run `pnpm dev` or `pnpm build` directly on the host.
- Wrangler CLI operations, tests, format, lint, typecheck, React Doctor, and knip may run on the host.
- Restrict local Admin/Screen bypasses and Turnstile test mode to loopback.

## Local development

- First checkout: `mise trust`, then `mise install` and `mise run install`
- Cloudflare dev: `mise run cloudflare:dev`
- Production artifact preview: `mise run cloudflare:preview` (same port as dev; run separately)
- Client/Worker artifact build: `mise run cloudflare:build`

## Validation

- For most code changes, run at least `pnpm fmt:check`, `pnpm lint`, `pnpm typecheck`,
  and `pnpm test` (Worker and Durable Object tests in the Workers Vitest runtime).
- Run `pnpm run doctor` when changing React, routing, UI components, hooks, or frontend-facing behavior.
- Run `pnpm knip` when changing dependencies, exports, entry points, or deleting code.
- Run `mise run cloudflare:check` when changes affect Worker runtime behavior, routing,
  bindings, Docker config, Vite config, or dependency resolution.
- For browser checks, install Chromium with `pnpm exec playwright install chromium`
  (Linux: `--with-deps` if needed). Run `pnpm test:e2e` and `pnpm perf` sequentially.
  Each starts an isolated Docker preview on `localhost:8788`. Keep that port free.
  Never run mutation E2E against production or reuse developer `.wrangler` state.
- Keep Chromium sandboxing and Lighthouse audits enabled. Do not lower thresholds or retry to hide failures.
- Run the local 1,000-socket capacity test at project completion or when changes affect
  realtime delivery, DO routing, fallback, connection limits, or expected attendance.
- If a check cannot be run, report which check was skipped and why.

See [development and testing](docs/development.md) for local setup and verification.

## Architecture boundaries

- Public pages are static Vite HTML entries. Dynamic access must go through the same-origin Worker API.
- Build exports `dist/client/` and `dist/worker/` together. Use generated `dist/worker/wrangler.json`
  for artifact validation and deploy; `wrangler.jsonc` remains the source of binding configuration.
- One SQLite `GameState` Durable Object named `game` owns event state and the bounded audit log.
  Keep loss-tolerant stamp reactions in `ReactionHub`.
- Use hibernating WebSockets without heartbeats and bounded HTTP fallback for public state.
  Include state content in ETags because PITR can reuse a revision number.
- Protect `/admin` (including `/admin/api/*`) and `/screen` and their subpaths with separate
  Cloudflare Access applications and audiences. Validate JWT signature, issuer, audience,
  expiry, `email`, and `sub` in the Worker. Manage membership through Access policies or their groups.
- Verify public reach submissions with Turnstile in the Worker. Keep both reach and stamp
  endpoints covered by the `optional-public-mutations` WAF rule.
- Enforce the 5 MiB limit and validate MIME type and file signature before storing prize
  images in R2 under content-hash keys.
- Use the atomic event reset command with an unused event ID for annual rollover.
  Do not create new generations or databases.
- No legacy database, container origin, logical snapshot, backup bucket, or generation directory is
  available. Use Worker version rollback for code-only regressions, PITR for recent data recovery,
  and fix-forward after Durable Object class or schema changes.

## Production

- Follow [Cloudflare operations](docs/cloudflare-operations.md) for releases, capacity tests, and recovery.
- Use the organization's Cloudflare account. Keep public production settings in
  `cloudflare.production.env` and the account ID, Worker name, and bindings in `wrangler.jsonc`.
  Never commit credentials, Access JWTs, or secrets. Store the production Turnstile secret only in Wrangler.
- Deploy only from a clean `develop` checkout whose HEAD matches `origin/develop`.
  Run `mise run preflight`, `mise run deploy`, then `mise run smoke`. Never bypass preflight.
- Confirm the PITR target with a second person before restoring. Never bypass Access during an outage.
