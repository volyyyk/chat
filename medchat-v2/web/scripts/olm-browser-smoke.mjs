// Smoke в реальном браузере: node scripts/olm-browser-smoke.mjs
// Env: EDGE_PATH (путь к msedge/chrome), PUPPETEER_CORE (путь к папке пакета puppeteer-core).
// Поднимает статический сервер: /wasm/* из public/wasm, /olmCrypto.js из src/services,
// /vendor/tweetnacl.js (nacl-fast + ESM-экспорт) из node_modules. Сервер API подменён в странице.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, "..");
const edge =
  process.env.EDGE_PATH ||
  [
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  ].find((p) => fs.existsSync(p));
const pptrDir = process.env.PUPPETEER_CORE || path.join(process.env.WEBTEST_DIR || "C:/Users/volyy/webtest", "node_modules/puppeteer-core");
if (!edge) {
  console.log("FAIL: Edge not found (set EDGE_PATH)");
  process.exit(1);
}
const puppeteer = createRequire(import.meta.url)(pptrDir);

const PAGE = `<!doctype html><meta charset="utf-8"><title>olm smoke</title>
<script type="importmap">{"imports":{"tweetnacl":"/vendor/tweetnacl.js"}}</script>
<script type="module">
import { createOlmCrypto, createIndexedDbStore, initOlm } from "/olmCrypto.js";
window.runSmoke = async () => {
  const log = [];
  const wasm = await initOlm({ baseUrl: "/wasm/" });
  const devices = new Map();
  const apiFor = () => ({ async post(p, b) {
    if (p === "/api/keys/olm") {
      const id = b.keyId; const d = devices.get(id) || { identityKey: b.identityKey, otks: [] };
      for (const k of b.oneTimeKeys) if (!d.otks.some(o => o.key === k)) d.otks.push({ key: k, claimed: false });
      devices.set(id, d);
      return { data: { availableOneTimeKeys: d.otks.filter(o => !o.claimed).length } };
    }
    if (/olm-claim$/.test(p)) {
      const d = devices.get(b.keyId);
      const o = d.otks.find(x => !x.claimed);
      if (!o) throw new Error("no otk");
      o.claimed = true;
      return { data: { userId: b.userId, keyId: b.keyId, claimId: b.claimId, identityKey: d.identityKey, oneTimeKey: o.key } };
    }
    throw new Error("unexpected " + p);
  }});
  const dbName = "olm-smoke-" + Math.random().toString(36).slice(2);
  const mem = () => { const m = new Map(); return { get: async k => m.get(k), put: async (k, v) => { m.set(k, structuredClone(v)); }, delete: async k => { m.delete(k); } }; };
  const A = { uid: "alice", store: createIndexedDbStore(dbName) };   // IndexedDB
  const B = { uid: "bob", store: mem() };
  for (const x of [A, B]) {
    x.c = createOlmCrypto({ api: apiFor(), store: x.store, wasm });
    x.dev = await x.c.ensureOlmDevice(x.uid);
  }
  const parts = [A, B].map(x => ({ userId: x.uid, keyId: x.dev.keyId, identityKey: x.dev.identityKey }));
  const enc = (f, t) => f.c.encryptOlm(t, { chatId: "chat", myUserId: f.uid, participants: parts });
  const dec = (r, f, e) => r.c.decryptOlm(e, { myUserId: r.uid, senderUserId: f.uid, senderIdentityKey: f.dev.identityKey });
  const e1 = await enc(A, "привет из браузера");
  const p1 = await dec(B, A, e1);
  const e2 = await enc(B, "ответ Боба");
  const p2 = await dec(A, B, e2);
  const self = await dec(A, A, e1);
  // новый экземпляр на том же IndexedDB: сессия продолжается
  const A2 = createOlmCrypto({ api: apiFor(), store: createIndexedDbStore(dbName), wasm });
  const e3 = await A2.encryptOlm("после перезапуска", { chatId: "chat", myUserId: "alice", participants: parts });
  const p3 = await dec(B, A, e3);
  return { types: [e1.types.bob, e2.types.alice, e3.types.bob], p1, p2, self, p3 };
};
window.ready = true;
</script>`;

const types = { ".js": "text/javascript", ".wasm": "application/wasm", ".html": "text/html" };
const server = http.createServer((req, res) => {
  const url = req.url.split("?")[0];
  const send = (body, type) => { res.writeHead(200, { "Content-Type": type }); res.end(body); };
  try {
    if (url === "/favicon.ico") { res.writeHead(204); return res.end(); }
    if (url === "/" || url === "/index.html") return send(PAGE, types[".html"]);
    if (url === "/olmCrypto.js") return send(fs.readFileSync(path.join(webDir, "src/services/olmCrypto.js")), types[".js"]);
    if (url === "/vendor/tweetnacl.js") {
      const src = fs.readFileSync(path.join(webDir, "node_modules/tweetnacl/nacl-fast.js"), "utf8");
      return send(src + "\nexport default self.nacl;\n", types[".js"]);
    }
    if (url.startsWith("/wasm/")) {
      const f = path.join(webDir, "public/wasm", path.basename(url));
      return send(fs.readFileSync(f), types[path.extname(f)] || "application/octet-stream");
    }
  } catch (e) { /* падаем в 404 */ }
  res.writeHead(404); res.end("not found");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = "http://127.0.0.1:" + server.address().port;

let code = 1;
let browser;
try {
  browser = await puppeteer.launch({ executablePath: edge, headless: "new", args: ["--no-sandbox"] });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push("console: " + m.text()); });
  page.on("requestfailed", (r) => errors.push("requestfailed: " + r.url()));
  await page.goto(origin + "/", { waitUntil: "load" });
  await page.waitForFunction("window.ready === true", { timeout: 15000 });
  const r = await page.evaluate(() => window.runSmoke());
  console.log("result:", JSON.stringify(r));
  const ok = r.p1 === "привет из браузера" && r.p2 === "ответ Боба" && r.self === "привет из браузера" &&
    r.p3 === "после перезапуска" && r.types[0] === 0 && r.types[1] === 1 && r.types[2] === 1;
  if (errors.length) console.log("browser errors:", errors);
  console.log(ok ? "OK" : "FAIL");
  code = ok ? 0 : 1;
} catch (e) {
  console.log("FAIL:", e.message);
} finally {
  if (browser) await browser.close();
  server.close();
}
process.exit(code);
