// napi-rs: флаги линковки cdylib-аддона (на Linux — фактически no-op;
// cargo test и rlib-пути не затрагивает).
//
// На windows-gnu napi_build::setup() требует libnode.dll (napi-build
// src/windows.rs:15 паникует без него). Дистрибутив Node.js libnode.dll не
// содержит, а клиенты без napi-биндингов (desktop — Rust->Rust path-деп;
// cargo test --no-default-features) не должны от него зависеть. Поэтому
// setup() вызываем только когда аддон действительно собирается: не-Windows
// тулчейн (Linux/macOS) или когда пользователь явно дал LIBNODE_PATH.
// На Windows-gnu сборка .node-аддона остаётся за CI (Linux-джоба napi).
extern crate napi_build;

fn main() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let libnode_given = std::env::var_os("LIBNODE_PATH").is_some();
    if target_os != "windows" || libnode_given {
        napi_build::setup();
    }
}
