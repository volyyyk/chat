// Копирует готовую браузерную сборку olm-wasm (core/olm-wasm/pkg) в public/wasm.
// Rust не пересобирается: сначала wasm-pack build --target web в core/olm-wasm.
// Запуск: node scripts/copy-olm-wasm.mjs
// Папка pkg в .gitignore крейта, а web/.gitignore содержит "wasm", поэтому
// коммитить копию нужно через `git add -f public/wasm`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, "../../core/olm-wasm/pkg");
const dst = path.resolve(here, "../public/wasm");
const files = ["medchat_olm_wasm.js", "medchat_olm_wasm_bg.wasm", "medchat_olm_wasm.d.ts"];
fs.mkdirSync(dst, { recursive: true });
for (const f of files) {
  if (!fs.existsSync(path.join(src, f))) throw new Error("missing " + path.join(src, f));
  fs.copyFileSync(path.join(src, f), path.join(dst, f));
  console.log("copied", f);
}
