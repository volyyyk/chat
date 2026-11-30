// Статический хостинг для клиентского роутера.
// `npm run build` (CRA) кладёт в build/ только index.html, поэтому статический
// сервер отвечает 404 на /login, /settings и остальные маршруты. Этот шаг
// пишет по входному файлу на каждый статический маршрут и файлы-заглушки,
// которые читают распространённые хостинги (200.html, 404.html, _redirects).
// Запускается автоматически как postbuild.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, "..");
const srcDir = path.join(webRoot, "src");
const appFile = path.join(srcDir, "App.js");
const buildDir = path.join(webRoot, "build");

export function routesFromApp(source) {
  const routes = new Set(["/"]);
  for (const match of source.matchAll(/<Route\s+path="([^"]*)"/g)) {
    if (match[1] !== "*") routes.add(match[1]);
  }
  return [...routes].sort();
}

export function matchingRoute(route, target) {
  const pattern = new RegExp(
    "^" + route.replace(/:[^/]+/g, "[^/]+").replace(/\//g, "\\/") + "$"
  );
  return pattern.test(target);
}

function collectFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return collectFiles(full);
    return /\.jsx?$/.test(entry.name) ? [full] : [];
  });
}

export function linkTargets(files) {
  const targets = new Set();
  const linkRe = /(?:to|href)=\{?["'](\/[^"'#?]*)["']\}?/g;
  for (const file of files) {
    const source = fs.readFileSync(file, "utf8");
    for (const match of source.matchAll(linkRe)) targets.add(match[1]);
  }
  return [...targets].sort();
}

function main() {
  const indexHtml = path.join(buildDir, "index.html");
  if (!fs.existsSync(indexHtml)) {
    throw new Error("spa-routes: " + indexHtml + " is missing, run the build first");
  }

  const routes = routesFromApp(fs.readFileSync(appFile, "utf8"));

  const deadLinks = linkTargets(collectFiles(srcDir)).filter((target) => {
    const candidates = [target, target.replace(/\/$/, "") + "/x"]; // "/chats/" + id
    return !candidates.some((candidate) =>
      routes.some((route) => matchingRoute(route, candidate))
    );
  });
  if (deadLinks.length) {
    throw new Error(
      "spa-routes: links point at routes the app does not define: " + deadLinks.join(", ")
    );
  }

  const html = fs.readFileSync(indexHtml);
  const written = [];
  for (const route of routes) {
    if (route === "/" || route.includes(":")) continue;
    const dir = path.join(buildDir, route.slice(1));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "index.html"), html);
    written.push(route);
  }

  fs.writeFileSync(path.join(buildDir, "200.html"), html);
  fs.writeFileSync(path.join(buildDir, "404.html"), html);
  fs.writeFileSync(path.join(buildDir, "_redirects"), "/*  /index.html  200\n");

  for (const route of written) {
    const file = path.join(buildDir, route.slice(1), "index.html");
    if (!fs.existsSync(file)) throw new Error("spa-routes: failed to write " + file);
  }
  console.log("spa-routes: " + written.join(", ") + " + 200.html, 404.html, _redirects");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
