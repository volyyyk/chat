# Dependency update checklist

Use this checklist for every dependency update PR touching a Node, React, React Native,
Rust, Kotlin, Swift, or Tauri dependency.

## Node / npm packages

- [ ] Explain why the dependency changes and identify direct vs transitive updates.
- [ ] Keep Node at the supported project engine (server: Node 22.13+); verify the CI runtime.
- [ ] Review package peer dependency ranges; do not use `--force` or
      `--legacy-peer-deps` to bypass conflicts.
- [ ] Check CommonJS/ESM compatibility and native-module install scripts.
- [ ] Commit the matching `package-lock.json`; verify clean `npm ci` for the
      affected workspace. Never hand-edit resolved versions or integrity hashes.
- [ ] Review the lockfile diff for unexpected major-version or registry changes.
- [ ] Run lint, unit/integration tests, web build and the relevant mobile/native
      compile or APK jobs.
- [ ] Review `npm audit` output and document accepted transitive advisories with
      an owner and follow-up; do not silently suppress vulnerabilities.

## Rust / native dependencies

- [ ] Review crate version changes and feature flags; avoid enabling default
      features without a reason.
- [ ] Regenerate and commit `Cargo.lock` for shipped binaries/applications.
- [ ] Run `cargo test`, `cargo clippy`, `cargo audit`, fuzz smoke and the
      relevant N-API/UniFFI platform builds.
- [ ] Verify ABI/wire compatibility and shared cross-client test vectors.

## Release decision

- [ ] CI is green on the final PR head SHA (not an earlier commit).
- [ ] No production signing keys, credentials or generated secrets entered the diff.
- [ ] Update dependency/security documentation and release notes when runtime
      behavior or minimum platform versions change.
