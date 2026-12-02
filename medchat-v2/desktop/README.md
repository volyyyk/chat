# MedChat Desktop

Tauri 2 desktop client for Windows and Linux. The Rust application uses the
shared `medchat-core` directly, without an FFI hop, and serves the client
UI from `ui/index.html`.

## Implemented

- Core envelope and Double Ratchet smoke commands.
- Ratchet persistence using the shared `postcard` format.
- Backward-compatible read migration for existing `bincode 1` snapshots;
  all newly written snapshots use postcard.
- System credential storage for Ratchet state and Olm/E2E secrets:
  - Windows Credential Manager through `keyring-core` and
    `windows-native-keyring-store`.
  - Linux Secret Service (GNOME Keyring / compatible providers) through
    `keyring-core` and `zbus-secret-service-keyring-store`.
- The selected platform store is initialized lazily on first secret access. If
  the Linux Secret Service is unavailable or locked, the desktop UI can still
  start; initialization errors are returned to the caller and retried on the
  next secure-storage operation. Secret values are never written to files or logs.
- CI validates Tauri on Linux and builds Linux (`.deb`/AppImage) and Windows
  (NSIS) installers. Release signing and auto-update publication remain
  separate release-operations tasks.

## Local development

    cd medchat-v2/desktop/src-tauri
    cargo run

Linux system dependencies:

    sudo apt-get install -y libwebkit2gtk-4.1-dev

Windows requires the Tauri 2 / WebView2 toolchain.

## Security and compatibility

- New Ratchet snapshots use postcard; the bincode dependency exists only to
  read already persisted legacy sessions. Do not remove it until a deliberate
  migration/retention policy has been completed and tested.
- Secrets are stored only in OS credential stores. The Linux Secret Service
  must be available and unlocked in the user session.
- Desktop CI builds and compile/tests are not a substitute for manual
  end-to-end checks against the actual Windows Credential Manager and Linux
  Secret Service on supported desktop distributions.
