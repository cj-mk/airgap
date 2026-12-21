import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { qrMatrix, qrSvg } from "../src/qr.js";

const root = new URL("../", import.meta.url);
const hash = t => createHash("sha256").update(qrMatrix(t).map(r => r.join("")).join("\n")).digest("hex");

// These exact grids were read back correctly by an independent decoder (jsQR), and match the ones the
// "qrcode" npm package draws. They cover version 3, 8 and 10.
test("QR codes match known-good ones", () => {
  assert.equal(hash("https://cj-mk.github.io/airgap/"), "0a66a6cd7716bfc2fb4b22719203934eb40fef0e6809c6d8a22e951f2ea17450");
  assert.equal(hash("A".repeat(130)), "416d0136b9d84fc72aec022ac372a0a466439c96ddc5dbc217ee0e7f72f2d36c");
  assert.equal(hash("A".repeat(213)), "8dac1222425d443a7a95a5b9aaac3fdda1206fa4f149363e5987ab516e76f15e");
});

test("QR size grows with the text, and too much text is refused", () => {
  assert.equal(qrMatrix("hi").length, 21);
  assert.equal(qrMatrix("A".repeat(213)).length, 57);
  assert.throws(() => qrMatrix("A".repeat(214)), RangeError);
});

test("QR picture has the blank border scanners need", () => {
  assert.match(qrSvg("hi"), /viewBox="0 0 29 29"/); // 21 modules + 4 each side
  assert.match(qrSvg("hi"), /M4 4h1v1h-1z/);
});

test("offline: every file the service worker saves exists, and no source file is forgotten", () => {
  const list = readFileSync(new URL("sw.js", root), "utf8").match(/const FILES = \[([\s\S]*?)\];/)[1];
  const files = [...list.matchAll(/"([^"]+)"/g)].map(m => m[1]);
  for (const f of files) assert.ok(existsSync(new URL(f, root)), `${f} is listed in sw.js but missing`);
  for (const f of readdirSync(new URL("src/", root))) if (f.endsWith(".js")) assert.ok(files.includes(`src/${f}`), `src/${f} is missing from sw.js`);
});

test("manifest: relative addresses (it lives at /airgap/) and icons that exist", () => {
  const m = JSON.parse(readFileSync(new URL("manifest.webmanifest", root), "utf8"));
  assert.equal(m.start_url, "./");
  assert.equal(m.scope, "./");
  for (const i of m.icons) {
    const png = readFileSync(new URL(i.src, root));
    assert.equal(i.sizes, `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`);
  }
});
