<!--
檔案用途：公開作品集的完整工程導覽，承接 README 的架構、測試與快照邊界說明。
所在層：docs/architecture；此目錄已在作品集 allowlist，隨既有產線輸出。
主要關聯：根目錄 README.md（公開版入口）、overview.md、auth-and-rls.md、data-model.md。
為什麼獨立成篇：讓首頁先展示產品與三項工程決策，深入內容仍可從相對連結找到；不搬動執行設定。
-->

# Family Health Note — Engineering guide

Start with the [portfolio README](../../README.md) for the product preview, local demo and three engineering highlights.
This guide describes the full application's design; backend and native implementation boundaries are listed below.

## What problem it solves

A family caring for an elderly relative at home has a coordination problem, not a data-entry problem:

- The person taking the readings (often a live-in caregiver) needs a form that works one-handed on a phone, in her own language, with a clear "measure again in 60 seconds" flow.
- Family members elsewhere need trends, not raw rows: is the evening blood pressure drifting low again, did this morning's medication get taken, what changed since the last clinic visit.
- Everyone involved needs to be certain that a value they are looking at belongs to *this* patient, even when the same account also cares for a second person or a pet.

The app is built around that last point. `patient_id` is the only identity a health record can belong to, the database enforces who may read or write each patient, and the front end is treated as convenience, not as a security boundary.

## Architecture at a glance

```mermaid
flowchart TD
    GIS["Google Identity Services<br/>(ID token + nonce)"] --> Auth["Supabase Auth Session<br/>(JWT)"]
    Auth --> Access["profiles / households / care_access<br/><b>The Authorization Truth</b>"]
    Access --> Patient["Authorized Patient UUID<br/>(never an email, name or 'self' shortcut)"]
    Patient --> Records["vitals · medication · care timeline · nutrition · pets · reminders · labs"]
    Records --> Outputs["Dashboard · Daily-care Hub · Pre-visit Brief · Handover · Read-only Share"]
```

| Layer | Where | Role |
| --- | --- | --- |
| App shell | `src/App.tsx`, `src/components/system/` | login, public routes, bottom navigation, consent gates, PWA/update prompts |
| Features | `src/features/*` (12 domains) | one folder per care domain: `vitals`, `medication`, `care-family`, `nutrition`, `pet-care`, `postop-care`, `reminders`, `labs`, `dementia-care`, `today`, `visit`, `system-admin` |
| Shared UI | `src/components/` | tab headers, pickers, subject switcher, settings panels, tutorial overlay |
| Domain & data | `src/lib/` | Supabase adapters, blood-pressure rules, care-day logic, i18n, caches, demo data |
| Rules as data | `src/config/` | blood-pressure alert levels and named standards (general adult, elderly, post-op, CKD/diabetes) as JSON |
| Design docs | `docs/architecture/`, `docs/features/` | why each boundary exists, what was rejected, incident-driven rules |

Start with [`docs/architecture/overview.md`](overview.md), then
[`auth-and-rls.md`](auth-and-rls.md) and [`data-model.md`](data-model.md).

## Things worth a closer look

**Every health value is bound to a patient, and the database enforces it.**
Authorization lives in one table, `care_access(user_id, patient_id, can_record, can_manage_medication, …)`, whose own
policy only ever returns the caller's rows. Roughly a hundred downstream policies check `access.user_id = auth.uid()`
through that table; the migration that switched them from email matching to `auth.uid()` verifies itself via `pg_depend`
and fails the deploy if any policy still compares emails. Because RLS cannot express "this row must not move to
another patient", a `BEFORE UPDATE` trigger rejects any change to `patient_id` on every patient-scoped table, and a
catalog-level test fails if a new table forgets it. "Self" is also a patient: the logged-in user's UUID is never used as
the measured person. Design: [`docs/architecture/auth-and-rls.md`](auth-and-rls.md),
[`care-access-identity-binding.md`](care-access-identity-binding.md).

**Login is Google Identity Services into Supabase Auth, with the allowlist in the database.**
The official Google button returns an ID token; the app calls `signInWithIdToken()` with a per-login nonce
(SHA-256 to Google, raw value to Supabase). Only accounts present in `profiles` can do anything, and that is enforced
by RLS, not by the route guard. The native shell uses PKCE through the system browser with a strict callback parser
(`src/lib/nativeAuth.ts`); the LINE in-app browser is detected and redirected out because it cannot complete GIS.

**Four small primitives keep the read layer honest** ([`overview.md`](overview.md) §讀取層):

| Problem | Module |
| --- | --- |
| A slow response from the *previous* patient must not overwrite the screen after switching | `src/hooks/useLatestRequest.ts` — each query takes a token; stale results are dropped |
| Supabase, network and browser errors arrive in different shapes | `src/lib/dataErrors.ts` — one extractor, and messages are returned as `LocalizedText`, so a caller cannot show an untranslated string |
| Offline cache must never mix patients or crash on broken storage | `src/lib/localCache.ts` — `patientScopedCacheKey()` puts the patient in the key; storage failures degrade to "no offline copy" |
| A blood-pressure write that times out must not create a duplicate on retry | `src/lib/bloodPressurePendingQueue.ts` + `bloodPressureRecords.ts` — client-side UUID, `23505` is read back as `already-existed`, only transient errors are queued |

**A failed notification never rolls back a health record.**
After a successful insert the browser sends only `recordId` and `patientId` to an Edge Function, which re-reads the row
through the caller's own RLS context and requires `recorded_by` to match the JWT. Deliveries go through a ledger with
five states (`pending → sending → sent | delivery_unknown | failed_terminal`): a conditional `UPDATE` claims the row and
returns a `claim_token`, the message is sent only when the claim succeeded, and the resolve step is one-way and
token-checked so a late retry cannot overwrite a newer outcome. `delivery_unknown` is never retried blindly, because the
message may already be on someone's phone. Specs: [`docs/features/vitals.md`](../features/vitals.md),
[`notifications.md`](../features/notifications.md), [`personal-notifications.md`](../features/personal-notifications.md).

**Trilingual UI, enforced at the type level and by a test.**
`LocalizedText = Record<'zh' | 'id' | 'en', string>`; data-boundary functions return `LocalizedText`, so a missing
locale is a compile error. `tests/unit/i18n.test.ts` scans every file under `src/` for placeholder translations,
Chinese fallbacks inside English strings, and language mixing between Indonesian and English (with an explicit
allowlist for shared loanwords and brand names).

**Offline and update behaviour are designed together.**
The PWA uses `registerType: 'prompt'`; an update is never applied while any mounted form, including a hidden tab,
still has unsaved input (`src/lib/pwaUpdateGuard.tsx`). Supabase endpoints and `/version.json` are network-only, so a
stale service worker can never serve old data or hide which build is running. Build provenance (version, commit, build
time) is injected by `vite.config.ts` and shown in the app.

**Native shell without a native rewrite.**
Capacitor wraps the same Vite build. The TypeScript side of the iOS lock-screen countdown
(`src/lib/bloodPressureLiveActivity.ts`) allowlists the payload so the lock screen never shows a name, patient ID or
reading; the optional Face ID app lock (`src/hooks/useAppLock.ts`, `AppLockGate.tsx`) fails closed when it cannot prove
how long the app was in the background. The Swift side is private; its review notes are in
[`docs/features/native-app-lock.md`](../features/native-app-lock.md) and
[`blood-pressure-live-activity.md`](../features/blood-pressure-live-activity.md).

**The pipeline that produced this repo is itself a security-engineering exercise** (`scripts/portfolio/`).
Default-deny allowlist (a new CSV or SQL dump can never leak by omission), fail-closed configuration (a missing or
template-only replacement/forbidden list is an error, not an empty scan), case-insensitive and regex-escaped literal
replacement with a function replacer so a `$` in a value cannot re-inject the original, automatic pruning of tests that
reference private paths, a check step that hard-rejects `.csv`/`.sql`/`.env*`/`.git` and then runs install, lint,
typecheck, tests and build on the *output* directory in a minimal environment, and a release step that refuses to run
if the private repo has a remote pointing at the public one and never force-pushes. The identity scan runs only on the
private side because the forbidden list is itself sensitive; this repo's CI runs lint, typecheck, tests, build and
gitleaks. The pipeline's logic has its own unit tests (`tests/unit/portfolio*.test.ts`).

## Testing strategy

| Layer | What | Notes |
| --- | --- | --- |
| Unit | `bun test --isolate tests/unit` | `bun:test`, no network — Supabase is always mocked. `--isolate` is required: since Bun 1.4 test files share globals by default and the React hook harness (`tests/unit/helpers/`) leaked state between files. |
| Rules | `tests/unit/contract.test.ts` + `tests/bp-contract-tests.json` | 28 frozen (systolic, diastolic, pulse) → alert-level cases. The JSON is never edited; it is the proof that the nine-level table has not drifted. |
| i18n | `tests/unit/i18n.test.ts` | source scan described above |
| Render | `*Render.test.ts` | component output checked through a small element-tree helper, no DOM library |
| E2E | `bun run test:e2e` (Playwright, Chromium) | 7 specs against the demo mode and public routes; starts its own dev server |
| CI | `.github/workflows/portfolio-ci.yml` | lint → `tsc --noEmit` → unit tests → build → gitleaks |

Private-only tests are stripped from this snapshot by the pipeline: migration replay assertions, the SQL authorization
suite that runs every RLS policy as the `authenticated` role with test JWT claims, Edge Function tests, native-shell
tests and ops-script tests. Their existence is documented in the architecture docs; their code is not here.

## Scripts

| Command | Purpose |
| --- | --- |
| `bun run dev` | Vite dev server on port 5100 (`PORT` to override) |
| `bun run build` | `tsc -b && vite build` |
| `bun run lint` | ESLint (`react-hooks/rules-of-hooks` is an error) |
| `bun run test:unit` | unit tests |
| `bun run test:coverage` | unit tests with coverage |
| `bun run test:e2e` | Playwright |
| `bun run preview` | serve the production build |

Bun version is pinned in `.bun-version` (1.4.4); Node is pinned in `.node-version` (24.22.1). Run `bun run check:runtime` before local development or building. Environment variables are documented in `.env.example`.

## What this snapshot intentionally leaves out

- **Supabase migrations, seed data and the RLS test suite.** The schema and policy design is described in
  `docs/architecture/`; the executable history stays private because it also encodes the real household's history.
- **Edge Function source** (notifier, calendar agenda, share links, admin tools, AI medication draft). Their contracts
  and boundaries are in `docs/features/`.
- **Ops tooling**: deploy workflows, database backup and restore, data-import scripts for the official drug catalog,
  staging seeders.
- **Native projects** (`ios/`, `android/`) and the agent-collaboration rules the private repo is developed under.
- Any real identifier: accounts, domains, project refs, chat IDs, calendar IDs. Where a doc needs an example it uses
  `example.com`-style placeholders or the fixed fictional demo family.

Links in `CHANGELOG.md` point at the private repository and will 404; the file is kept because the in-app release
notes page imports it at build time.

## Repository map

```text
src/
  App.tsx                 shell: session, consent gates, tabs
  components/             shared UI (auth, settings, system, tutorial, ui)
  config/                 blood-pressure rules and standards as JSON
  features/<domain>/      pages, components, hooks per care domain
  hooks/                  cross-feature hooks (auth, subject, save status, latest-request)
  lib/                    data adapters, domain rules, i18n, caches, demo mode
  types/database/         table types split by domain
tests/
  unit/                   bun:test suites (+ helpers/, fixtures/)
  *.spec.ts               Playwright
  bp-contract-tests.json  frozen alert-level contract
docs/
  architecture/           layering, auth & RLS, data model, audit design, maintainability reviews
  features/               per-feature specs and boundaries
scripts/portfolio/        the sanitization pipeline (build / check / release / publish)
public/                   PWA icons, share image, demo illustrations — all generated from fictional data
```

## About this public snapshot

> **This is a sanitized snapshot of a private repository, not the full source.** It is produced by an automated,
> reproducible pipeline (`scripts/portfolio/`) that copies only an explicit allowlist, rewrites identifiers, strips
> tests that depend on private files, and refuses to publish if anything on a private forbidden-string list survives.
> Personal data, production keys, infrastructure identifiers and private ops tooling are removed or replaced with
> synthetic values. Some design docs still reference private paths (`supabase/migrations/…`, `AGENTS.md`);
> those describe the private repo and are kept because the design reasoning is the point.
>
> Most code comments and design docs are in Traditional Chinese. This guide is in English; the portfolio README also includes a short Chinese introduction.
