# Dependency update checklist

Use this checklist for every dependency update PR touching a Node, React, React Native,
Rust, Kotlin, Swift, or Tauri dependency.

## Node / npm packages

- [ ] Explain why the dependency changes and identify direct vs transitive updates.
- [ ] Keep Node at the supported project engine (maintained Node workspaces: Node 26.14+); verify the CI runtime.
- [ ] Review package peer dependency ranges; do not use `--force` or
      `--legacy-peer-deps` to bypass conflicts.
- [ ] Check CommonJS/ESM compatibility and native-module install scripts.
- [ ] Commit the matching `package-lock.json`; verify clean `npm ci` for the
      affected workspace. Never hand-edit resolved versions or integrity hashes.
- [ ] Review the lockfile diff for unexpected major-version or registry changes.
- [ ] Run lint, unit/integration tests, web build and the relevant mobile/native compile and unit-test jobs (APK packaging is not part of CI).
- [ ] Review `npm audit` output and document accepted transitive advisories with
      an owner and follow-up; do not silently suppress vulnerabilities.

## React Native / Expo

- [ ] Target the latest stable Expo SDK and its matching React Native/React versions (current branch: SDK 58 / RN 0.88 / React 19.3).
- [ ] Run `npx expo install --fix` and `npx expo-doctor`; review all SDK migration notes.
- [ ] Replace removed Expo APIs in application code; do not bypass peer conflicts.
- [ ] Validate the native module, UniFFI bindings, camera, notifications and file-system APIs.

## Android / Gradle

- [ ] Keep AGP, Gradle, Kotlin, Compose compiler and JDK within their published compatibility matrix.
- [ ] Verify stable Android API 37.0, targetSdk 37, ACCESS_LOCAL_NETWORK manifest/runtime request, AGP 9.3.1, Gradle 9.7.1, Kotlin 2.4.21, JDK 25, NDK r30 and AndroidX/Compose/JNA dependencies.
- [ ] Compile/test both the primary client and ServerMock without packaging APKs; verify generated JNI/UniFFI artifacts.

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
