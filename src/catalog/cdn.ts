// SPDX-License-Identifier: MPL-2.0 OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of the userland.run SDK; dual-licensed - see LICENSE.md.

/**
 * Resolves catalog URLs. The default origin is jsDelivr over npm, which serves
 * immutable, content-addressed objects with a near-100% cache hit rate. The
 * newest generation is resolved through the jsDelivr **versions API** (not
 * permanently cached), then every other fetch uses an immutable `@<gen>` URL —
 * so no mutable file ever lives on the immutable CDN (spec §7.2).
 *
 * Any origin works because every object is content-addressed and
 * signature-verified (spec §7.4); pass `baseUrl` to point at an R2 mirror or a
 * local static dir (tests).
 *
 * Two version lines: up to generation 12 each generation was `0.0.<gen>` and its
 * `nano-cas` package carried every blob forward; from then on each generation is
 * `1.0.<gen>` and its `nano-cas` package holds only that generation's new blobs.
 * The signed index's `locations` names the `nano-cas` version holding each app;
 * {@link CdnClient.locate} records it, and {@link CdnClient.casUrl} serves the
 * app's manifest and chunks from there.
 */

export interface CdnOptions {
  /**
   * Override the CDN. When set, the client treats it as a flat, immutable origin:
   *   <baseUrl>/index.json   and   <baseUrl>/cas/<sha256>
   * (no generation resolution). Used for R2 mirrors and local testing.
   */
  baseUrl?: string;
  /** Override fetch (tests / custom transports). */
  fetchFn?: typeof fetch;
}

const JSDELIVR_CDN = "https://cdn.jsdelivr.net/npm";
const JSDELIVR_DATA = "https://data.jsdelivr.com/v1/packages/npm";
const INDEX_PKG = "@userland-run/nano-catalog";
const CAS_PKG = "@userland-run/nano-cas";

/** A catalog package version: `0.0.<gen>` (cumulative line) or `1.0.<gen>` (delta line). */
const VERSION_RE = /^(0\.0|1\.0)\.(\d+)$/;
/** The cumulative 0.0.x line ended here; every later generation is 1.0.<gen>. */
const LAST_CUMULATIVE_GENERATION = 12;

/** True for a `nano-cas` / `nano-catalog` version string this client can address. */
export function isCatalogVersion(v: unknown): v is string {
  return typeof v === "string" && VERSION_RE.test(v);
}

export class CdnClient {
  private readonly baseUrl?: string;
  private readonly fetchFn: typeof fetch;
  private genPromise?: Promise<number>;
  /** Version strings the versions API listed, by generation. */
  private readonly versions = new Map<number, string>();
  /** blob sha256 → the nano-cas version holding it (from verified indexes + manifests). */
  private readonly located = new Map<string, string>();

  constructor(opts: CdnOptions = {}) {
    this.baseUrl = opts.baseUrl?.replace(/\/$/, "");
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  /**
   * Resolve the newest catalog generation (memoized). jsDelivr-only. A failed
   * lookup is not memoized, so the next call retries.
   */
  async generation(): Promise<number> {
    if (this.baseUrl) return 0; // flat origin: no generations
    if (!this.genPromise) {
      const p = (async () => {
        const r = await this.fetchFn(`${JSDELIVR_DATA}/${INDEX_PKG}`);
        if (!r.ok) throw new Error(`catalog: versions API ${r.status}`);
        const data = (await r.json()) as { versions?: Array<{ version?: unknown }> };
        // Versions are 0.0.<gen> or 1.0.<gen>; newest gen = max over both lines.
        // Ignore anything else (pre-releases, junk).
        for (const entry of data.versions ?? []) {
          const v = typeof entry?.version === "string" ? entry.version : "";
          const m = VERSION_RE.exec(v);
          const g = m ? Number(m[2]) : NaN;
          if (Number.isSafeInteger(g) && g >= 0) this.versions.set(g, v);
        }
        if (this.versions.size === 0) throw new Error("catalog: no published generations");
        return Math.max(...this.versions.keys());
      })();
      this.genPromise = p;
      p.catch(() => {
        if (this.genPromise === p) this.genPromise = undefined;
      });
    }
    return this.genPromise;
  }

  /**
   * The generation the next index fetch is pinned to, or null for a flat
   * `baseUrl` origin (which has no generation addressing).
   */
  async expectedGeneration(): Promise<number | null> {
    return this.baseUrl ? null : this.generation();
  }

  /**
   * Pin the generation (e.g. to a newer one already verified, when the
   * versions API answers from a stale edge). No-op for a flat origin.
   */
  pinGeneration(generation: number): void {
    if (!this.baseUrl) this.genPromise = Promise.resolve(generation);
  }

  /** Stable identity of this origin (for per-origin rollback state). */
  get originId(): string {
    return this.baseUrl ?? `${JSDELIVR_CDN}/${INDEX_PKG}`;
  }

  /**
   * The version string of the resolved generation: as the versions API listed
   * it, or — for a generation pinned past what the API listed — by line.
   */
  private async versionString(): Promise<string> {
    const gen = await this.generation();
    return this.versions.get(gen) ?? (gen <= LAST_CUMULATIVE_GENERATION ? `0.0.${gen}` : `1.0.${gen}`);
  }

  async indexUrl(): Promise<string> {
    if (this.baseUrl) return `${this.baseUrl}/index.json`;
    return `${JSDELIVR_CDN}/${INDEX_PKG}@${await this.versionString()}/index.json`;
  }

  /**
   * Record that `shas` (an app's manifest and chunks) live in the `nano-cas`
   * version `at`, as the verified index's `locations` and the verified manifest
   * say. Versions are immutable, so a location never goes stale.
   */
  locate(shas: Iterable<string>, at: string): void {
    if (!isCatalogVersion(at)) throw new Error(`catalog: invalid cas location ${JSON.stringify(at)}`);
    for (const sha of shas) this.located.set(sha, at);
  }

  /**
   * URL of a cas blob: from the version {@link locate} recorded for it, else
   * from the resolved generation's own version (bundles; apps of an index
   * without `locations`). A flat `baseUrl` origin holds every blob.
   */
  async casUrl(sha256: string): Promise<string> {
    if (this.baseUrl) return `${this.baseUrl}/cas/${sha256}`;
    const at = this.located.get(sha256) ?? (await this.versionString());
    return `${JSDELIVR_CDN}/${CAS_PKG}@${at}/cas/${sha256}`;
  }

  async fetchJson<T>(url: string): Promise<T> {
    const r = await this.fetchFn(url);
    if (!r.ok) throw new Error(`catalog: GET ${url} → ${r.status}`);
    return (await r.json()) as T;
  }

  async fetchBytes(url: string): Promise<Uint8Array> {
    const r = await this.fetchFn(url);
    if (!r.ok) throw new Error(`catalog: GET ${url} → ${r.status}`);
    return new Uint8Array(await r.arrayBuffer());
  }
}
