// SPDX-License-Identifier: MPL-2.0 OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of the userland.run SDK; dual-licensed - see LICENSE.md.
//
// Stage the NanoVM worker trees the SDK loads at runtime (the node and wasm
// runners and the kernel they import), copied from the installed
// @userland-run/nano package. They can't be bundled: they spawn workers and
// read the node-lib blob next to themselves.
//
//   node scripts/stage-nano.mjs          → src/vendor/   (source layout; gitignored)
//   node scripts/stage-nano.mjs --dist   → dist/vendor/  (after a build)
//
// src/node/node-engine.ts resolves ../vendor (source), ./vendor (dist) or
// /vendor (site root). This replaces the old hand-maintained vendored copy and
// its drift check: what's staged is always the installed package version.

import { cpSync, existsSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const pkg = dirname(require.resolve("@userland-run/nano/package.json"));
const dest = join(here, "..", process.argv.includes("--dist") ? "dist" : "src", "vendor");
for (const tree of ["kernel", "runners/node", "runners/wasm"]) {
  const from = join(pkg, tree);
  if (!existsSync(from)) throw new Error(`stage-nano: ${from} missing in @userland-run/nano`);
  const to = join(dest, tree);
  if (existsSync(to)) rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true });
}
const { version } = require("@userland-run/nano/package.json");
console.error(`stage-nano: @userland-run/nano ${version} → ${dest}/{kernel,runners/node,runners/wasm}`);
