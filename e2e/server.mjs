// Serves the built app with the headers and addresses in vercel.json, so the
// browser tests meet the same rules as the live site. Demo data only.
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { pagePattern } from "../pwa/plugin.ts";

const root = resolve(process.argv[2]);
const port = Number(process.argv[3]);
const { headers, rewrites } = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
const rules = headers.map((rule) => ({ pattern: new RegExp(`^${rule.source}$`), headers: rule.headers }));
const pages = pagePattern(rewrites.map((rule) => rule.source));
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".txt": "text/plain", ".webmanifest": "application/manifest+json", ".wasm": "application/wasm" };

createServer(async (request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  for (const rule of rules) if (rule.pattern.test(pathname)) for (const { key, value } of rule.headers) response.setHeader(key, value);
  const send = async (file, status = 200) => {
    const body = await readFile(join(root, file));
    response.writeHead(status, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream" }).end(body);
  };
  try {
    if (pages.test(pathname)) return await send("index.html");
    await send(normalize(decodeURIComponent(pathname)));
  } catch {
    await send("404.html", 404);
  }
}).listen(port, "127.0.0.1");
