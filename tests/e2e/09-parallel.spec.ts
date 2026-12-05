// SPDX-License-Identifier: MPL-2.0 OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of the userland.run SDK; dual-licensed - see LICENSE.md.

// Parallel processes: NanoVM runs a forked guest process in a Worker started
// from dist/vm-worker.mjs (scripts/place-vm-worker.mjs puts it there). If the
// worker is missing, a Vite build fails or NanoVM falls back to the main thread
// with a "parallel processes unavailable" warning; either fails this spec.

import { test, expect } from "@playwright/test";
import { gotoHarness } from "./_harness";

test("forked processes run in the bundled vm-worker", async ({ page }) => {
  const warnings: string[] = [];
  const workers: string[] = [];
  page.on("console", (m) => { if (/parallel processes unavailable/.test(m.text())) warnings.push(m.text()); });
  page.on("worker", (w) => workers.push(w.url()));
  await gotoHarness(page);
  const r = await page.evaluate(async () => {
    const nano = await (window as Record<string, any>).boot();
    try {
      const sh = nano.shell({ cwd: "/" });
      const a = await sh.run("echo one two three | wc -w");
      const b = await sh.run("sh -c 'ls / | sort | head -1'");
      return { a: a.stdout.trim(), b: b.stdout.trim() };
    } finally {
      nano.destroy();
    }
  });
  expect(r.a).toBe("3");
  expect(r.b.length).toBeGreaterThan(0);
  expect(warnings).toEqual([]);
  expect(workers.some((u) => /vm-worker/.test(u))).toBe(true);
});
