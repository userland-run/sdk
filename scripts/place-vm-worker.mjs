// SPDX-License-Identifier: MPL-2.0 OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of the userland.run SDK; dual-licensed - see LICENSE.md.
//
// Post-build: NanoVM (bundled into index.js, terminal.js, tools.js and
// worker/worker.js) runs forked processes in Workers it starts with
// `new Worker(new URL("./vm-worker.mjs", import.meta.url), { type: "module" })`.
// esbuild leaves that URL verbatim, so the worker has to exist at that path
// next to each bundle: tsup emits nano's worker as the "vm-worker" entry
// (dist/vm-worker.js); this names it dist/vm-worker.mjs and rewrites the
// reference in bundles below dist/ (worker/worker.js → "../vm-worker.mjs").
// Without it a Vite consumer's build fails ("Could not resolve entry module
// .../dist/vm-worker.mjs") and other bundlers lose parallel processes.

import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const built = join(dist, "vm-worker.js");
const worker = join(dist, "vm-worker.mjs");
const needle = '"./vm-worker.mjs"';

if (existsSync(built)) {
  const src = readFileSync(built, "utf8").replace(
    /\/\/# sourceMappingURL=vm-worker\.js\.map\s*$/,
    "//# sourceMappingURL=vm-worker.mjs.map\n",
  );
  writeFileSync(worker, src);
  unlinkSync(built);
  if (existsSync(built + ".map")) {
    const map = JSON.parse(readFileSync(built + ".map", "utf8"));
    map.file = "vm-worker.mjs";
    writeFileSync(worker + ".map", JSON.stringify(map));
    unlinkSync(built + ".map");
  }
}

/** Every bundle under dist/, minus the staged nano source trees (dist/vendor). */
function* bundles(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (p !== join(dist, "vendor")) yield* bundles(p); }
    else if (e.name.endsWith(".js") && p !== worker) yield p;
  }
}

let refs = 0, rewritten = 0;
for (const file of bundles(dist)) {
  const src = readFileSync(file, "utf8");
  const n = src.split(needle).length - 1;
  if (n === 0) continue;
  refs += n;
  const rel = relative(dirname(file), worker).split(sep).join("/");
  const to = `"${rel.startsWith(".") ? rel : "./" + rel}"`;
  if (to !== needle) {
    writeFileSync(file, src.split(needle).join(to));
    rewritten += n;
  }
}
if (refs > 0 && !existsSync(worker)) {
  console.error("place-vm-worker: bundles reference ./vm-worker.mjs but dist/vm-worker.js wasn't built (the tsup \"vm-worker\" entry)");
  process.exit(1);
}
console.error(`place-vm-worker: dist/vm-worker.mjs for ${refs} reference(s), ${rewritten} rewritten`);
