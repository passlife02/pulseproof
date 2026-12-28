#!/usr/bin/env node
/**
 * Inline the three local sources into one self-contained index.html.
 * No bundler, no network: the same bytes work from file://, a static host, or an air-gapped lab PC.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (name) => readFileSync(resolve(root, name), "utf8");
const template = read("src/index.template.html");
const css = read("src/styles.css");
const engine = read("src/engine.js");
const app = read("src/app.js");

for (const [token, source] of [["/*__STYLES__*/", css], ["/*__ENGINE__*/", engine], ["/*__APP__*/", app]]) {
  if (!template.includes(token)) throw new Error(`Template is missing ${token}`);
  if (source.includes("</script")) throw new Error("Inline script cannot contain a closing script tag");
}

const banner = `<!--
  PULSEPROOF · 脉证 — v1.0.0
  A self-contained, offline hardware timing verifier.
  Build: node tools/build.mjs (sources live in src/; this file is generated).
-->`;
let html = template
  .replace("/*__STYLES__*/", () => css)
  .replace("/*__ENGINE__*/", () => engine)
  .replace("/*__APP__*/", () => app)
  .replace("<!doctype html>", `<!doctype html>\n${banner}`);
if (/\/\*__(?:STYLES|ENGINE|APP)__\*\//.test(html)) throw new Error("An inline placeholder was left behind");

const outFile = resolve(root, "index.html");
writeFileSync(outFile, html, "utf8");
const bytes = Buffer.byteLength(html, "utf8");
const hash = createHash("sha256").update(html).digest("hex").slice(0, 12);
console.log(`built index.html · ${(bytes / 1024).toFixed(1)} KiB · sha256:${hash}`);
