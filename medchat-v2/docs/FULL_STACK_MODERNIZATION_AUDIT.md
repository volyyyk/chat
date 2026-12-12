# Full-stack modernization audit (2026-12)

## Scope and baseline

This branch starts directly from `main` at `69bff66aa18a239db02203cb6d5e855b5ab589a7`. It is intentionally separate from the narrow Dependabot PR #56. The goal is to modernize the complete repository, not just the currently active server and web packages.

The repository contains multiple generations of clients and build systems. Every one must be classified, upgraded, or explicitly documented as archived; silently leaving old runtime requirements in secondary directories is not acceptable.

## Findings confirmed from the main tree

| Area | Current baseline | Modernization work |
|---|---|---|
| Server runtime | Node.js 22 in CI and Docker; `engines >=22.13` | **Branch target:** Node.js 26.14.0 LTS, npm 12.2.3; CI, Docker, engines and packageManager pins updated; native bcrypt/server checks run on Node 26 |
| Server npm | Express 5, Redis 6 client, bcrypt 6, MinIO JS SDK 8, ESLint 10/Jest 30; `@types/node` still 22 | CI refreshes direct dependencies to latest stable, pins TypeScript 6 for the current typescript-eslint peer range, regenerates lockfile; replaces the legacy MinIO SDK (stale `stream-json`/ESM transitive chain) with current `@aws-sdk/client-s3`; production requires explicit MinIO endpoint and credentials, private in-network HTTP is configured explicitly; uuid usage moved to `node:crypto` |
| Web | React 19.3, React Router 7, Vite 8.4; Node 22 in CI | CI refreshes direct dependencies and lockfile to latest stable; production build and UI contract tests run on Node 26 |
| Primary Android | compileSdk/targetSdk 34, Java 17, Kotlin 2.2.20, AGP 8.13.0, Gradle 9.1.0 | **Branch target:** Android 17 API 37.0, targetSdk 37, JDK 25, Kotlin 2.4.21, AGP 9.3.1, Gradle 9.7.1, NDK r30; runtime ACCESS_LOCAL_NETWORK permission + edge-to-edge safe insets; CI runs compile/unit tests only, no APK |
| Android ServerMock | Same AGP/Kotlin declarations, independent Gradle project | Aligned to API 37.0, JDK 25, Kotlin 2.4.21, AGP 9.3.1 and Gradle 9.7.1; JSON/JNA updated; compile/unit tests only, no APK |
| Rust crypto core | Rust edition 2021, declared MSRV 1.88; crypto_box 0.9 and rand_core 0.6 are intentionally coupled | **Branch target:** MSRV 1.89; vodozemac 0.11.2 (security-patched); CI refreshes core/fuzz/WASM manifests and lockfiles; cargo-audit covers core, fuzz, WASM and Tauri desktop lockfiles; preserve the crypto_box/rand_core 0.6 compatibility boundary |
| Tauri desktop | Tauri 2; crate declares Rust 1.77 while core needs 1.88 | **Branch target:** Tauri 2.13.0, Rust MSRV 1.92; explicit `keyring-core` + platform-specific Windows Credential Manager / Linux Secret Service stores; Cargo lock generated in CI; new ratchet snapshots use postcard with bincode 1 read fallback for old sessions |
| Expo/React Native client | Expo 48 / React Native 0.71.8 / React 18; Dependabot explicitly excludes it | **Branch target:** Expo SDK 58 / React Native 0.88 / React 19.3; migrate audio, camera, picker, notifications and FileSystem APIs; modernize the local `medcore-crypto` Android module for AGP 9 and iOS podspec for iOS 16.4 / Swift 5.9; CI runs Expo Doctor plus Android Kotlin and iOS simulator compile gates (no APK/IPA) |
| Older legacy directories | `medchat/` contains the original Node 18 / RN 0.72 prototype | Explicitly archived and isolated with notices in both legacy READMEs; not part of the active v2 production/runtime matrix, so its old dependency manifests are intentionally not used for current builds |
| Containers | PostgreSQL 14, Redis 7, nginx 1.27; Node 22 base images | **Branch target:** PostgreSQL 19, Redis 8.12, nginx 1.29, Node 26; PG16→19 gets a new data volume, explicit backup/restore and rollback procedure, plus a CI dump/restore smoke with JSONB, UUID and bytea verification |
| Automation | CI contains Node 22 and Node 20 setup steps; Dependabot covers core, server and Actions only | Node 26.14.0/npm 12.2.3 baseline, npm audit for every active npm lockfile, cargo-audit for all active Rust crates, automated npm/Cargo lock refresh, Expo Doctor, Android/iOS JS bundle export plus native compile gates, API 37 Android SDK provisioning, k6 2.4.0, and Dependabot coverage for active npm/Cargo/Gradle/Docker/Actions ecosystems including the local Expo crypto module and server Dockerfile |

## Runtime selection

- Node.js 26 is the Active LTS line as of this audit; Node 27 is Alpha and is not the production target.
- React Native 0.88 / Expo SDK 58 are the current stable line surfaced by the official release documentation for this audit. Expo packages must be aligned using the Expo SDK compatibility installer rather than arbitrary version bumps.
- Rust stable is 1.100 at the audit date. CI follows stable; the active core MSRV is 1.89 because patched vodozemac 0.11.2 requires at least that version.
- Android target: stable Android 17 API 37.0, AGP 9.3.1, Gradle 9.7.1, Kotlin 2.4.21, JDK 25 and NDK r30; these are selected as a compatible set, not independent maxima.

## Required validation gates

1. Fresh lockfile generation using the selected runtime/package-manager versions; never hand-edit integrity hashes or resolved package versions.
2. Clean install from every committed lockfile.
3. Lint, unit, integration, API smoke, E2E, web production build and UI contracts.
4. Rust tests, clippy, cargo-audit across core/fuzz/WASM/Tauri desktop, fuzz smoke, N-API, UniFFI, WASM and shared cryptographic test vectors.
5. `npm audit --audit-level=low` for the v2 root, server, web and mobile lockfiles; the dependency-refresh run reported zero vulnerabilities in every npm audit pass.
6. Android primary client and ServerMock Gradle build/test, including generated UniFFI bindings and ABI checks. APK release packaging is not part of this task.
7. Expo SDK 58 local native module compile on Android and iOS simulator, with generated UniFFI bindings and the Rust XCFramework staged from CI artifacts. No APK, AAB, IPA or App Store archive is produced.
8. Tauri desktop builds/tests on supported Linux/Windows targets.
9. PostgreSQL 16→19 dump/restore smoke on a separate fresh target volume; Docker Compose validation, production image build, DB/cache/storage smoke tests and container checks.
10. Review every CI failure against the final PR head SHA; no merge based on an earlier green run.

## Security audit findings and accepted compatibility debt

- npm: the current dependency-refresh run reports zero vulnerabilities in each active npm audit pass.
- File delivery: generic medical-file downloads now use attachment disposition and private/no-store caching; inline previews allow only JPEG/PNG/GIF/WebP/PDF, with SVG excluded to avoid same-origin script execution.
- Rust: cargo-audit found no known vulnerable Rust dependencies in the active core, fuzz, WASM or desktop lockfiles. It did report informational *unmaintained* advisories: `basic-toml` (RUSTSEC-2026-0374), `chrono` (RUSTSEC-2026-0543), `bincode` (RUSTSEC-2025-0141), and the `zbus_names` / `zvariant` / `zvariant_derive` family (RUSTSEC-2026-0371/-0370/-0372). These are maintenance-status notices, not CVEs or reported exploitable vulnerabilities; no patched releases are currently offered by those advisories.
- `bincode 1.3.3` is deliberately retained only as a read-only compatibility decoder for existing desktop Ratchet snapshots. New snapshots are always written as postcard. Removing this reader without a migration/retention policy would risk making existing encrypted sessions unreadable.
- The remaining warnings are transitive dependencies of the platform credential-store / Tauri build graph. CI now prints reverse dependency trees for each affected crate so that upstream replacement paths are visible rather than silently suppressed. Revisit these warnings when upstream releases migrate to maintained replacements (for example, `zbus` 6's integrated modules and `jiff` for chrono).
- The audit does not blanket-ignore unmaintained advisories. The only explicit RustSec ignore remains the narrowly scoped curve25519-dalek AVX-512 advisory documented in each crate's `.cargo/audit.toml`.

## Constraints and safety

- This is a healthcare messaging application: cryptographic protocol, wire formats, persisted ratchet state, native ABI, database migrations and encrypted backups require compatibility tests before dependency changes are accepted.
- Do not force npm peer resolution or manually rewrite lockfile integrity values.
- Database major upgrades require a tested backup/restore and migration path; changing an image tag alone is not sufficient.
- Legacy directories are not to be deleted merely because they are old. Their role must be established from references and CI usage first.
- Do not generate or publish APKs as part of this modernization.
- Keep this branch based on main and do not merge until all applicable gates pass.

## Status

### Verified CI baseline (2026-12-03)

The full-stack modernization PR is open and remains based directly on `main`:

- PR: [#57](https://github.com/volyyyk/chat/pull/57)
- Branch: `chore/full-stack-modernization-2026-12`
- Base SHA: `69bff66aa18a239db02203cb6d5e855b5ab589a7`
- Last fully validated PR head before the follow-up hardening edits: `050815056f01ad15453dff068f0be48aa63c4506`
- Main CI workflow run: `47080661084` — **26/26 jobs successful**
- Separate Olm core workflow run: `47080661078` — **1/1 job successful**
- PR state at that verification: open, not merged, mergeable; no submitted reviews or inline review threads.

The successful main CI jobs covered PostgreSQL 16→19 dump/restore smoke, deployment scripts/CSP/nginx, Rust fuzz smoke and dependency audit, npm/Cargo lock refresh, ServerMock Kotlin compile, desktop checks and installers, UniFFI generation, WASM, N-API, server tests, E2E smoke, local Docker Compose, server image, web build, k6 load smoke, Rust core/benchmarks, Android smoke and compile-only, Expo SDK 58 Android/iOS native module compile-only, and Olm web/mobile tests. The separate workflow passed vodozemac Olm unit tests. No APK, AAB or IPA was produced.

The previously failing N-API dependency-fetch step and Expo iOS XCFramework link step both passed in this successful run. The historical failures belong to the earlier run `46943455869` on pre-fix SHA `93aff2acf1efdce35af308698713d91e0d2d8cc2`; they are not current failures.

### Follow-up hardening found during pre-deployment review

A manual review found that the production guard accepted HTTPS URLs containing a path, query, or fragment as `PUBLIC_API_URL` and CORS origins. CORS compares browser origins, not arbitrary URLs; accepting paths could produce a configuration that passes startup validation but does not match browser Origin headers. The guard now requires canonical HTTPS origins (scheme + host + optional port, root path only) for `PUBLIC_API_URL` and each configured CORS origin. Legal-policy URLs continue to allow paths. A regression test covers path-bearing API and CORS values.

The follow-up review also found that refresh-token expiry used `parseInt()` on JWT-style duration strings. This treated values such as `12h` as 12 days and treated staging as development because only `NODE_ENV=production` selected the production TTL. Refresh expiry now uses a strict duration parser, treats staging as production-like, defaults production-like environments to 7 days when unset, and rejects malformed or greater-than-365-day values. Unit tests cover supported units and invalid values.

These follow-up edits were committed after the successful CI head above. **The CI results above do not yet validate the newest follow-up commits.** A fresh full run against the current PR head is required before merge.

### Remaining work before staging

The following cannot be proven by repository CI alone and must remain open until performed:

1. Re-run the complete CI on the latest PR head, including the new canonical-origin regression test.
2. Run a clean, reproducible local validation from the branch: lockfile-based installs, server/mobile/web tests, lint/build, Docker Compose config validation and production-image build.
3. Complete an independent security review of authentication/session lifecycle, authorization boundaries, Socket.IO room membership, file access, E2E key lifecycle, payment/webhook fail-closed behavior, backup/restore and secrets handling.
4. Verify all migrations from an empty database and from the supported prior schema; test restore into a separate disposable PostgreSQL volume. Never test destructive restore against real user data.
5. Complete a staging rehearsal using synthetic users and files: registration/login, doctor/patient roles, chat/message delivery, attachments, reconnect/offline behavior, backup/restore, readiness/liveness, logs and graceful shutdown.
6. Confirm the real hosting choices and operator-owned values: domain/TLS, secret generation/storage, firewall, reverse proxy hop count, backup destination/retention, monitoring/alert delivery and recovery access.
7. Keep payment, SMS, SMTP and push delivery explicitly marked unavailable until provider integrations and end-to-end delivery tests exist. Do not accept real money or real medical/personal data before independent security and legal review.

Do not merge PR #57 or describe the application as production-ready until the latest-head CI and the applicable staging/recovery gates above are complete.

## Mobile SQLite SDK 58 compatibility

The mobile client now imports the supported `expo-sqlite` entry point and uses its async database API. A compatibility adapter preserves the callback-style service contract used by existing screens without importing the removed `expo-sqlite/legacy` subpath.

- The existing `medchat.db` file and table schema are retained; this change does not reset or migrate user data.
- Statements are queued in order and executed within async SQLite transactions.
- Query and write results are mapped to the legacy `rows.item()`, `rows.length`, `insertId`, and `rowsAffected` shape.
- Undefined bind values are normalized to SQLite `NULL`; SQL values remain parameterized.
- Contract tests check the supported module entry point and placeholder/parameter counts.
- `expo-system-ui` is included and configured so `userInterfaceStyle: automatic` works on Android.

The SDK 58 SQLite migration and its native Android/iOS compile gates must pass on the exact PR head before merge. APK/AAB generation remains intentionally excluded.
