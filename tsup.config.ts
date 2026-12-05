// SPDX-License-Identifier: MPL-2.0 OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of the userland.run SDK; dual-licensed - see LICENSE.md.

import { defineConfig } from "tsup";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
const nanoPkg = path.dirname(createRequire(import.meta.url).resolve("@userland-run/nano/package.json"));

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "worker/worker": "src/worker/worker.ts",
    // The terminal DISPLAY service (UI: <nano-terminal> + createTerminal),
    // bundled from the sibling @userland-run/terminal source.
    terminal: "src/terminal.ts",
    // Agent tools + WebMCP adapter (type-only against the core, so it stays tiny).
    agent: "src/agent/index.ts",
    // Local folder bridge (mount / diff / write back / zip); structural types only.
    folder: "src/folder/index.ts",
    // Tools: definitions, templating, runTool and the <nano-tool> web component.
    tools: "src/tools/index.ts",
    // The on-device-AI assistant's WebGPU model worker. The terminal source
    // spawns it via `new Worker(new URL("./local-worker.ts", import.meta.url))`
    // (Vite's worker syntax); esbuild/tsup leaves that URL verbatim, so we emit
    // the worker as its own standalone entry (dist/local-worker.js) and the
    // onSuccess step rewrites terminal.js's `.ts` reference to `.js`. Without
    // this, a webpack/Next consumer can't resolve "./local-worker.ts".
    "local-worker": "../terminal/src/assistant/local-worker.ts",
    // NanoVM runs forked processes in Workers (parallel processes, nano >= 0.8):
    // the bundled runtime spawns `new Worker(new URL("./vm-worker.mjs", import.meta.url))`.
    // Emit that worker next to the bundles that reference it; the onSuccess
    // step names it dist/vm-worker.mjs and points dist/worker/worker.js at it.
    "vm-worker": path.join(nanoPkg, "runners/riscv/host/vm-worker.mjs"),
  },
  format: ["esm"],
  target: "es2022",
  platform: "browser",
  // Types only for the headless entries here; the terminal entry ships a
  // hand-authored types/terminal.d.ts (its source pulls @webgpu/@container
  // ambient types that needn't be threaded through this build).
  dts: {
    entry: {
      index: "src/index.ts",
      "worker/worker": "src/worker/worker.ts",
      agent: "src/agent/index.ts",
      folder: "src/folder/index.ts",
      tools: "src/tools/index.ts",
    },
  },
  bundle: true,
  // Each entry is self-contained (no shared chunks) so the worker entry can be
  // loaded standalone via `new Worker(new URL(".../worker", import.meta.url))`.
  splitting: false,
  sourcemap: true,
  clean: true,
  // K9: the nodert host-engine runtime can't be flattened into the bundle
  // (workers + a node-lib blob loaded at runtime). Copy the package's worker
  // trees next to dist so node-engine.ts resolves dist/vendor/{runners,kernel}.
  onSuccess: "node scripts/stage-nano.mjs --dist && node scripts/patch-terminal-worker.mjs && node scripts/place-vm-worker.mjs",
  // The NanoVM runtime (@userland-run/nano) + the terminal's UI deps (codemirror/lucide) are
  // bundled in; nothing is left external.
  noExternal: [/.*/],
  esbuildOptions(options) {
    // The terminal source addresses the runtime + core through aliases; point
    // them at the SDK's own vendored NanoVM and its public entry.
    options.alias = {
      ...(options.alias ?? {}),
      "@container/nanovm.mjs": path.resolve(here, "src/runtime/nanovm.mjs"),
      "@sdk/agent": path.resolve(here, "src/agent/index.ts"),
      "@sdk/folder": path.resolve(here, "src/folder/index.ts"),
      "@sdk": path.resolve(here, "src/index.ts"),
    };
  },
});
