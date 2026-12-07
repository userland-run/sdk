// SPDX-License-Identifier: MPL-2.0 OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
//
// Integration test for the catalog client: signs real (gzipped, chunked,
// content-addressed, Ed25519-signed) artifacts with a throwaway key, serves them
// through a local fetch shim, and drives the SDK's fetch → verify → assemble →
// install path. Covers the trust chain (index + manifest signatures, chunk and
// file hashes), cache reuse, and rejection of tampered bytes. Booting the VM is
// out of scope here (needs a cross-origin-isolated context); that's covered by
// the nano conformance pipeline.
//
// Run after `npm run build`:  node test/catalog-install.test.mjs

import { generateKeyPairSync, sign as edSign, createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { Catalog, canonicalize, manifestKind, isWasmKind } from "../dist/index.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.error(`  FAIL: ${m}`); } };
const sha = (b) => createHash("sha256").update(b).digest("hex");

// --- throwaway signing key (mirrors catalog/tools) ---
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const pubRawB64 = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64");

function finalize(core) {
  const base = { ...core }; delete base.sha256; delete base.signature;
  const sha256 = sha(canonicalize(base));
  const withHash = { ...base, sha256 };
  const signature = edSign(null, Buffer.from(canonicalize(withHash)), privateKey).toString("base64");
  return { ...withHash, signature };
}

// --- build a fake app artifact set ---
const original = Buffer.from("\x7fELF demo binary payload — not a real ELF, just bytes.\n".repeat(20));
const gz = gzipSync(original, { level: 9 });
const chunkSha = sha(gz);
const fileEntry = {
  path: "/usr/bin/demo", mode: "0755", compression: "gzip",
  size: original.length, sha256: sha(gz), chunks: [chunkSha],
};
const manifest = finalize({
  name: "demo", version: "1.0.0", abi: "riscv64gc-linux-musl",
  entrypoint: { argv: ["demo"], env: {} },
  files: [fileEntry],
  conformance: { nano_min_version: "0.1.0", syscalls_used: [64, 93], golden_sha256: "deadbeef", instructions: 123, tested: true },
  size: gz.length,
});
const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
const manifestSha = sha(manifestBytes);
const index = finalize({ generation: 1, nano_min_version: "0.1.0", apps: { "demo@1.0.0": manifestSha } });

// --- local CDN over a fetch shim, with fetch accounting + a tamper toggle ---
function makeCdn({ tamperChunk = false } = {}) {
  const blobs = new Map();
  blobs.set("/index.json", Buffer.from(JSON.stringify(index)));
  blobs.set(`/cas/${manifestSha}`, manifestBytes);
  const served = tamperChunk ? Buffer.concat([gz.subarray(0, gz.length - 1), Buffer.from([gz[gz.length - 1] ^ 0xff])]) : gz;
  blobs.set(`/cas/${chunkSha}`, served);
  const counts = {};
  const fetchFn = async (url) => {
    const key = url.replace("local://catalog", "");
    counts[key] = (counts[key] || 0) + 1;
    if (!blobs.has(key)) return { ok: false, status: 404 };
    const buf = blobs.get(key);
    return {
      ok: true, status: 200,
      json: async () => JSON.parse(buf.toString("utf8")),
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    };
  };
  return { fetchFn, counts };
}

class FakeTarget {
  writes = [];
  writeFile(path, content, mode) { this.writes.push({ path, content, mode }); }
}

// --- 1. happy path: verify + assemble + install ---
{
  const { fetchFn, counts } = makeCdn();
  const catalog = new Catalog({ cdn: { baseUrl: "local://catalog", fetchFn }, publicKeyB64: pubRawB64 });
  const target = new FakeTarget();
  const m = await catalog.install(target, "demo");
  ok(m.name === "demo" && m.version === "1.0.0", "install: returns the verified manifest");
  ok(target.writes.length === 1, "install: wrote exactly one file");
  const w = target.writes[0];
  ok(w.path === "/usr/bin/demo", "install: correct install path");
  ok(w.mode === 0o755, "install: executable mode set");
  ok(Buffer.from(w.content).equals(original), "install: decompressed bytes equal the original");
  ok(counts[`/cas/${chunkSha}`] === 1, "install: fetched the chunk once");
}

// --- 2. cache reuse: a second install hits the cache, no refetch ---
{
  const { fetchFn, counts } = makeCdn();
  const cdn = { baseUrl: "local://catalog", fetchFn };
  const catalog = new Catalog({ cdn, publicKeyB64: pubRawB64 }); // shared cache across installs
  await catalog.install(new FakeTarget(), "demo");
  await catalog.install(new FakeTarget(), "demo");
  ok(counts[`/cas/${chunkSha}`] === 1, "cache: chunk fetched once across two installs");
}

// --- 3. tampered chunk is rejected ---
{
  const { fetchFn } = makeCdn({ tamperChunk: true });
  const catalog = new Catalog({ cdn: { baseUrl: "local://catalog", fetchFn }, publicKeyB64: pubRawB64 });
  let threw = null;
  try { await catalog.install(new FakeTarget(), "demo"); } catch (e) { threw = e; }
  ok(threw && /chunk hash mismatch/.test(threw.message), "tamper: chunk hash mismatch rejected");
}

// --- 4. wrong key rejects the index signature ---
{
  const { fetchFn } = makeCdn();
  const { publicKey: other } = generateKeyPairSync("ed25519");
  const otherB64 = Buffer.from(other.export({ format: "jwk" }).x, "base64url").toString("base64");
  const catalog = new Catalog({ cdn: { baseUrl: "local://catalog", fetchFn }, publicKeyB64: otherB64 });
  let threw = null;
  try { await catalog.install(new FakeTarget(), "demo"); } catch (e) { threw = e; }
  ok(threw && /index signature invalid/.test(threw.message), "wrong key: index signature rejected");
}

// --- 5. resolve by bare name picks the listed version ---
{
  const { fetchFn } = makeCdn();
  const catalog = new Catalog({ cdn: { baseUrl: "local://catalog", fetchFn }, publicKeyB64: pubRawB64 });
  const m = await catalog.manifest("demo");
  ok(m.version === "1.0.0", "resolve: bare name resolves to the published version");
}

// --- 6. wasm-app artifact kind (wasm-tier D1): signed, verified, installed ---
{
  // A minimal but valid wasm module (magic + version) as the artifact payload.
  const wasmBin = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const wgz = gzipSync(wasmBin, { level: 9 });
  const wChunkSha = sha(wgz);
  const wManifest = finalize({
    name: "wtool", version: "2.0.0", kind: "wasm-app", abi: "wasm32-wasip1",
    entrypoint: { argv: ["wtool.wasm"], env: {} },
    files: [{ path: "/usr/bin/wtool.wasm", mode: "0755", compression: "gzip", size: wasmBin.length, sha256: wChunkSha, chunks: [wChunkSha] }],
    conformance: { nano_min_version: "0.1.0", syscalls_used: [], golden_sha256: "cafe", instructions: 1, tested: true },
    size: wgz.length,
  });
  const wBytes = Buffer.from(JSON.stringify(wManifest, null, 2) + "\n");
  const wSha = sha(wBytes);
  const wIndex = finalize({ generation: 1, nano_min_version: "0.1.0", apps: { "wtool@2.0.0": wSha } });

  const blobs = new Map([
    ["/index.json", Buffer.from(JSON.stringify(wIndex))],
    [`/cas/${wSha}`, wBytes],
    [`/cas/${wChunkSha}`, wgz],
  ]);
  const fetchFn = async (url) => {
    const key = url.replace("local://catalog", "");
    if (!blobs.has(key)) return { ok: false, status: 404 };
    const buf = blobs.get(key);
    return { ok: true, status: 200, json: async () => JSON.parse(buf.toString("utf8")), arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
  };
  const catalog = new Catalog({ cdn: { baseUrl: "local://catalog", fetchFn }, publicKeyB64: pubRawB64 });
  const target = new FakeTarget();
  const m = await catalog.install(target, "wtool");
  ok(m.kind === "wasm-app", "wasm-app: kind survives sign/verify round-trip");
  ok(manifestKind(m) === "wasm-app", "wasm-app: manifestKind() reads it");
  ok(isWasmKind(manifestKind(m)), "wasm-app: classified as a wasm tier");
  ok(m.abi === "wasm32-wasip1", "wasm-app: wasip1 abi");
  ok(target.writes.length === 1 && target.writes[0].path === "/usr/bin/wtool.wasm", "wasm-app: .wasm installed onto PATH");
  ok(Buffer.from(target.writes[0].content).equals(wasmBin), "wasm-app: bytes decompress to the wasm module (unstripped)");
  // Back-compat: a kind-less manifest defaults to elf-app.
  ok(manifestKind({}) === "elf-app", "default: absent kind ⇒ elf-app");
  ok(manifestKind(manifest) === "elf-app", "default: the demo (no kind) is elf-app");
  ok(!isWasmKind("elf-app"), "elf-app is not a wasm tier");
}

// --- 7. delta generations on jsDelivr: each app from the nano-cas version the
// signed index's `locations` names; legacy 0.0.x indexes keep working ---
{
  const CDN = "https://cdn.jsdelivr.net/npm";
  const VERSIONS_API = "https://data.jsdelivr.com/v1/packages/npm/@userland-run/nano-catalog";
  const mkApp = (name, version, text) => {
    const bin = Buffer.from(text.repeat(10));
    const g = gzipSync(bin);
    const m = finalize({
      name, version, abi: "riscv64gc-linux-musl", entrypoint: { argv: [name], env: {} },
      files: [{ path: `/usr/bin/${name}`, mode: "0755", compression: "gzip", size: bin.length, sha256: sha(g), chunks: [sha(g)] }],
      conformance: { nano_min_version: "0.1.0", syscalls_used: [], golden_sha256: "00", instructions: 1, tested: true },
      size: g.length,
    });
    const bytes = Buffer.from(JSON.stringify(m, null, 2) + "\n");
    return { ref: `${name}@${version}`, bin, chunk: g, chunkSha: sha(g), bytes, sha: sha(bytes) };
  };
  const oldApp = mkApp("old", "1.0.0", "published in the cumulative generation 12\n");
  const newApp = mkApp("new", "2.0.0", "published in the first delta generation\n");
  const bundle = finalize({ name: "tools", kind: "bundle", topic: "Tools", generation: 13, apps: [oldApp.ref, newApp.ref] });
  const bundleBytes = Buffer.from(JSON.stringify(bundle));
  const index12 = finalize({ generation: 12, nano_min_version: "0.1.0", apps: { [oldApp.ref]: oldApp.sha } });
  const index13 = finalize({
    generation: 13, nano_min_version: "0.1.0",
    apps: { [oldApp.ref]: oldApp.sha, [newApp.ref]: newApp.sha },
    locations: { [oldApp.ref]: "0.0.12", [newApp.ref]: "1.0.13" },
    bundles: { tools: sha(bundleBytes) },
  });

  // The fake jsDelivr: each nano-cas version serves only its own blobs.
  const site = (versions, extra = {}) => {
    const urls = new Map(Object.entries({
      [VERSIONS_API]: Buffer.from(JSON.stringify({ versions: versions.map((version) => ({ version })) })),
      [`${CDN}/@userland-run/nano-catalog@0.0.12/index.json`]: Buffer.from(JSON.stringify(index12)),
      [`${CDN}/@userland-run/nano-catalog@1.0.13/index.json`]: Buffer.from(JSON.stringify(index13)),
      [`${CDN}/@userland-run/nano-cas@0.0.12/cas/${oldApp.sha}`]: oldApp.bytes,
      [`${CDN}/@userland-run/nano-cas@0.0.12/cas/${oldApp.chunkSha}`]: oldApp.chunk,
      [`${CDN}/@userland-run/nano-cas@1.0.13/cas/${newApp.sha}`]: newApp.bytes,
      [`${CDN}/@userland-run/nano-cas@1.0.13/cas/${newApp.chunkSha}`]: newApp.chunk,
      [`${CDN}/@userland-run/nano-cas@1.0.13/cas/${sha(bundleBytes)}`]: bundleBytes,
      ...extra,
    }));
    const requested = [];
    const fetchFn = async (url) => {
      requested.push(url);
      const buf = urls.get(url);
      if (!buf) return { ok: false, status: 404 };
      return { ok: true, status: 200, json: async () => JSON.parse(buf.toString("utf8")), arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    };
    return { fetchFn, requested };
  };
  const memStore = (highest = null) => {
    const m = new Map();
    return { get: (s) => m.get(s) ?? highest, set: (s, g) => void m.set(s, g) };
  };
  const catalogOn = (s, store = memStore()) =>
    new Catalog({ cdn: { fetchFn: s.fetchFn }, publicKeyB64: pubRawB64, generations: store });

  {
    const s = site(["0.0.11", "0.0.12", "1.0.13"]);
    const catalog = catalogOn(s);
    const tOld = new FakeTarget(), tNew = new FakeTarget();
    await catalog.install(tOld, "old");
    await catalog.install(tNew, "new");
    ok(s.requested.includes(`${CDN}/@userland-run/nano-catalog@1.0.13/index.json`), "delta: resolves the newest generation across both lines (1.0.13)");
    ok(Buffer.from(tOld.writes[0].content).equals(oldApp.bin), "delta: an app located at 0.0.12 installs from the cumulative package");
    ok(Buffer.from(tNew.writes[0].content).equals(newApp.bin), "delta: an app located at 1.0.13 installs from the delta package");
    ok(s.requested.every((u) => !u.includes("/nano-cas@1.0.13/cas/" + oldApp.chunkSha)), "delta: never asks the delta package for an earlier app's chunk");
    const r = await catalog.installBundle(new FakeTarget(), "tools");
    ok(r.installed.length === 2 && r.failed.length === 0, "delta: a bundle (at the index's version) installs members from both versions");
  }
  {
    const s = site(["0.0.12", "1.0.13"]);
    const files = [];
    const lazyTarget = { writeFile() {}, registerLazyFile: (path, meta) => files.push(meta) };
    await catalogOn(s).install(lazyTarget, "old", { lazy: true });
    const bytes = await files[0].resolve();
    ok(Buffer.from(bytes).equals(oldApp.bin), "delta: a lazy file fetches its chunks from the app's location later");
  }
  {
    const s = site(["0.0.11", "0.0.12"]);
    const t = new FakeTarget();
    await catalogOn(s).install(t, "old");
    ok(s.requested.includes(`${CDN}/@userland-run/nano-catalog@0.0.12/index.json`) && t.writes.length === 1, "legacy: a 0.0.x-only catalog still installs (no locations)");
  }
  {
    // The versions API lags behind a generation this client already verified.
    const s = site(["0.0.12"]);
    let err = null;
    try { await catalogOn(s, memStore(14)).index(); } catch (e) { err = e; }
    ok(s.requested.includes(`${CDN}/@userland-run/nano-catalog@1.0.14/index.json`) && err, "pin: a generation past the API's list is addressed on the 1.0 line");
    const s2 = site(["0.0.11"]);
    await catalogOn(s2, memStore(12)).index();
    ok(s2.requested.includes(`${CDN}/@userland-run/nano-catalog@0.0.12/index.json`), "pin: generation 12 stays on the 0.0 line");
  }
  {
    const tampered = JSON.parse(JSON.stringify(index13));
    tampered.locations[newApp.ref] = "0.0.12";
    const s = site(["1.0.13"], { [`${CDN}/@userland-run/nano-catalog@1.0.13/index.json`]: Buffer.from(JSON.stringify(tampered)) });
    let err = null;
    try { await catalogOn(s).install(new FakeTarget(), "new"); } catch (e) { err = e; }
    ok(err && /index signature invalid/.test(err.message), "delta: a tampered `locations` breaks the index signature");
  }
  {
    const noLoc = finalize({ ...stripSig(index13), locations: { [oldApp.ref]: "0.0.12" } });
    const s = site(["1.0.13"], { [`${CDN}/@userland-run/nano-catalog@1.0.13/index.json`]: Buffer.from(JSON.stringify(noLoc)) });
    let err = null;
    try { await catalogOn(s).install(new FakeTarget(), "new"); } catch (e) { err = e; }
    ok(err && /no location for new@2\.0\.0/.test(err.message), "delta: an index with locations but none for the app fails closed");
    const badLoc = finalize({ ...stripSig(index13), locations: { [oldApp.ref]: "0.0.12", [newApp.ref]: "../../evil" } });
    const s2 = site(["1.0.13"], { [`${CDN}/@userland-run/nano-catalog@1.0.13/index.json`]: Buffer.from(JSON.stringify(badLoc)) });
    err = null;
    try { await catalogOn(s2).install(new FakeTarget(), "new"); } catch (e) { err = e; }
    ok(err && /invalid cas location/.test(err.message), "delta: a location that isn't a catalog version is refused");
  }
}

function stripSig(o) { const c = { ...o }; delete c.sha256; delete c.signature; return c; }

console.log(`\ncatalog install tests: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
