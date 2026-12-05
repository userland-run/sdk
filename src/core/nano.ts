// SPDX-License-Identifier: MPL-2.0 OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of the userland.run SDK; dual-licensed - see LICENSE.md.

import { NanoVM } from "../runtime/nanovm.mjs";
import type { BoaRuntime } from "../runtime/boa.mjs";
import type {
  BinarySource,
  ConnectionInjector,
  ExecOptions,
  ExecResult,
  NanoConfig,
  ScriptEngine,
  ScriptEngineOptions,
  ServerLaunch,
  ShellHost,
  ShellOptions,
  WasmAppExecOptions,
  WasmAppExecResult,
} from "../types";
import { toRuntimeOpts, NODE_DEFAULT_MAX_STEPS } from "./exec-opts";
import { resolveImage } from "./images";
import { Vfs } from "./vfs";
import { Shell } from "../shell/shell";
import { NodeRuntime } from "../node/node-runtime";
import { createLocalEngine, loadBoaRuntime, type ScriptVmDriver } from "../scripting/script-engine";
import { Catalog, type CatalogOptions, type BundleInstallResult } from "../catalog/catalog";
import type { InstallOptions, Manifest } from "../catalog/types";
import { isWasmKind, manifestKind } from "../catalog/types";
import { loadNodertEngine, loadWasiServiceRunner, loadWasmAppRunner, isRuntimeUnavailable, type NodertEngine } from "../node/node-engine";
import { injectLoopback, type LoopbackKernel, type PortListener } from "../serve/loopback";

/**
 * The slice of the vendored Kernel the SDK touches (process table + spawn
 * router). Typed here so call sites don't need `as unknown as { _kernel: any }`.
 */
interface KernelHandle extends Partial<LoopbackKernel> {
  router: { delegateFor(tier: string): ((req: Record<string, unknown>) => Promise<unknown>) | undefined };
  registerProcess(spec: { kind: string; argv: string[] }): { caps: unknown };
}

/** Single-quote-escape one argv element for safe sh interpolation. */
function singleQuote(arg: string): string {
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

/**
 * Pin-lookup keys for a node() argv (which omits the leading "node"): the entry
 * script/bin basename (e.g. `node_modules/.bin/jest` → "jest"). Inline eval
 * (`-e`/`-p`) has no entry, so routing falls through to the default engine.
 */
function nodeEngineKeys(args: string[]): string[] {
  for (const a of args) {
    if (a === "-e" || a === "--eval" || a === "-p" || a === "--print" || a === "-") return [];
    if (a.startsWith("-")) continue; // unary flag (best-effort)
    return [a.slice(a.lastIndexOf("/") + 1)];
  }
  return [];
}

/**
 * Pick a guest-RAM size when the caller doesn't specify one.
 *
 * Node's V8 needs ~1.8GB of guest RAM to initialize its sandbox/code range —
 * 512MB OOMs at startup (`SegmentedTable::InitializeTable`). We mirror the nano
 * CLI runner's heuristic: target ~2GB of linear memory total, subtracting the
 * wasm's own static data (bundled builds embed ~130MB of binaries) so guest RAM
 * plus that data stays under the 2GB ceiling. For a URL source (size unknown)
 * we assume the bundled build. BusyBox-only callers can pass a smaller `ramMB`.
 */
function defaultRamMB(wasm: unknown): number {
  const bytes =
    wasm instanceof Uint8Array || wasm instanceof ArrayBuffer ? wasm.byteLength : undefined;
  const wasmMB = bytes !== undefined ? bytes / (1024 * 1024) : 138; // URL: assume bundled
  return wasmMB > 1 ? Math.floor(2000 - wasmMB - 20) : 2000;
}

/**
 * Main-thread host for a NanoVM instance. Adds types, ergonomics, and safe
 * defaults over the vendored runtime; the raw instance is always reachable via
 * {@link Nano.raw}. Implements {@link ShellHost} and {@link ConnectionInjector}
 * so it drops directly into `Shell` and `ServeBridge`.
 */
export class Nano implements ShellHost, ConnectionInjector {
  /** Escape hatch: the underlying NanoVM instance. */
  readonly raw: NanoVM;
  readonly fs: Vfs;

  private execSeq = 0;
  /** boa.wasm source from NanoConfig.scripting (lazy-loaded on first scripting()). */
  private scriptingWasm?: BinarySource;
  private boaRuntime: BoaRuntime | null = null;
  /** Engine backing node() and per-program tier pins (spec §14). */
  private nodeEngine: "vm" | "host" | "auto" = "vm";
  private nodeRouting: Record<string, "vm" | "host"> = {};
  /** Lazily-loaded vendored nodert engine bound to the shared Kernel (K9). */
  private nodertEngine: Promise<NodertEngine> | null = null;
  /** Cached parent process for direct wasm-app spawns (see {@link execWasmApp}). */
  private _wasmAppParent: { caps: unknown } | null = null;
  /**
   * Tail of the VM mutex chain. NanoVM is single-threaded per instance: every
   * run resets the VM state, so two overlapping runs would clobber each other.
   * All VM-occupying ops (run/shExec/node/fs mutations/snapshots) chain here.
   */
  private vmLock: Promise<unknown> = Promise.resolve();
  /** True while a long-lived server launch (startServer) holds the VM. */
  private serverHeld = false;

  private constructor(raw: NanoVM) {
    this.raw = raw;
    this.fs = new Vfs(raw, (fn) => this.withVmLock(fn));
  }

  /** The VM's shared Kernel (process table, router, VFS) — typed escape hatch. */
  private get kernel(): KernelHandle {
    return (this.raw as unknown as { _kernel: KernelHandle })._kernel;
  }

  /**
   * Run `fn` with exclusive use of the VM. Ops are serialized FIFO (a promise-
   * chain mutex), so overlapping run/shExec/node/fs-mutation/snapshot calls
   * queue instead of resetting each other's VM state. Use this to wrap direct
   * {@link Nano.raw} execution so it composes with SDK calls. Not re-entrant:
   * don't call another VM-occupying Nano method from inside `fn`.
   *
   * While a server started via {@link startServer} holds the VM (its run never
   * resolves until `stop()`), new ops reject immediately with a clear error
   * instead of queueing forever.
   */
  withVmLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.acquireVm(fn, false);
  }

  /**
   * Like {@link withVmLock}, for a long-lived server run (`fn` settles only
   * when the server exits or is cancelled): until then, other VM ops reject
   * fast instead of queueing behind it. Used by {@link launchServer} and the
   * worker's snapshot-restored serve path.
   */
  withVmServerLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.acquireVm(fn, true);
  }

  private acquireVm<T>(fn: () => Promise<T>, server: boolean): Promise<T> {
    if (this.serverHeld) {
      return Promise.reject(
        new Error(
          "nano-sdk: the VM is busy serving (a startServer() launch holds it until stop()); " +
            "stop the server, or use a second Nano / worker instance for concurrent runs.",
        ),
      );
    }
    if (server) this.serverHeld = true;
    // (`??` tolerates instances built off the prototype, e.g. test doubles.)
    const result = (this.vmLock ?? Promise.resolve()).then(fn);
    this.vmLock = result.then(
      () => undefined,
      () => undefined,
    );
    if (server) {
      void this.vmLock.then(() => {
        this.serverHeld = false;
      });
    }
    return result;
  }

  /**
   * Launch a long-lived in-VM server (used by {@link startServer}). It takes the
   * VM lock like any run, and marks the VM server-held so later runs fail fast
   * rather than queue behind a run that never resolves. Released when the run
   * settles (process exit or {@link cancel}).
   */
  launchServer(launch: ServerLaunch, opts?: ExecOptions): Promise<ExecResult> {
    if ("node" in launch) {
      // A host-engine (nodert) server doesn't occupy the VM; only pin the VM path.
      if (this.resolveNodeEngine(launch.node) !== "vm") return this.node(launch.node, opts);
      return this.withVmServerLock(() => this.vmNodeUnlocked(launch.node, opts));
    }
    return this.withVmServerLock(() => this.shExecUnlocked(launch.command, opts));
  }

  /** The in-VM HTTP connection injector (for serve mode). */
  get virtualServer(): ConnectionInjector {
    return this;
  }

  static async create(config: NanoConfig): Promise<Nano> {
    if (config.crossOriginIsolation !== "ignore" && !globalThis.crossOriginIsolated) {
      throw new Error(
        "nano-sdk: this context is not cross-origin isolated, so the shared WebAssembly.Memory " +
          "NanoVM requires is unavailable. Serve with `Cross-Origin-Opener-Policy: same-origin` + " +
          "`Cross-Origin-Embedder-Policy: require-corp` (or register the shipped service worker), " +
          'or pass `crossOriginIsolation: "ignore"` to bypass this check.',
      );
    }

    const { createOpts, overlays, revoke } = await resolveImage(config.image);
    const ramMB = config.ramMB ?? defaultRamMB(createOpts.wasm);
    let raw: NanoVM | undefined;
    try {
      raw = await NanoVM.create({ ...createOpts, ramMB });
      for (const ov of overlays) await raw.loadTarGz(ov);
    } catch (e) {
      // Don't leak a half-initialized VM (its guest RAM) when an overlay fails.
      try {
        raw?.destroy();
      } catch {
        /* ignore */
      }
      throw e;
    } finally {
      revoke();
    }

    const nano = new Nano(raw);
    nano.scriptingWasm = config.scripting?.wasm;
    nano.nodeEngine = config.engines?.node ?? "vm";
    nano.nodeRouting = { ...config.engines?.routing };
    if (config.warmup !== false) {
      // Pre-JIT exec() with a no-op; best-effort.
      try {
        await raw.run("true");
      } catch {
        /* ignore warmup failures */
      }
    }
    return nano;
  }

  // --- execution ---

  /**
   * Raw BusyBox run; whitespace-split argv, no shell parsing (§2.4). A program
   * registered on another tier (e.g. a wasm-app installed from the catalog, such
   * as `photon`) is routed there: `run("photon in.jpg out.png")` runs it on the
   * host wasm engine, from "/", with stdout+stderr combined like a VM run.
   * Inside {@link shExec} lines, such programs are exec'd from the shell with
   * real pipes/redirects/exit codes.
   */
  run(command: string, opts?: ExecOptions): Promise<ExecResult> {
    return this.withVmLock(() => this.raw.run(command, toRuntimeOpts(opts)));
  }

  /**
   * Run node with an explicit argv, on the engine chosen by {@link NanoConfig.engines}
   * (spec §14). `"vm"` (default) runs the RISC-V node ELF. `"host"` runs on
   * the host JS engine (JIT speed) over the shared Kernel/VFS. `"auto"` runs on
   * nodert and falls back to the VM on a documented `ERR_NODE_HOST_UNSUPPORTED`
   * (or if the nodert runtime isn't reachable in this build). A `routing` pin
   * forces a specific program to a tier.
   *
   * `opts.cwd` / `opts.env` set the working directory and extra environment.
   * On the host engine they are passed straight through; on the VM they are
   * applied via a one-shot sh wrapper (which needs `/usr/bin/node` in the VFS —
   * with only an embedded node ELF they are ignored).
   */
  async node(args: string[], opts?: ExecOptions): Promise<ExecResult> {
    const engine = this.resolveNodeEngine(args);
    if (engine === "vm") return this.vmNode(args, opts);

    let nodert: NodertEngine;
    try {
      nodert = await this.getNodertEngine();
    } catch (e) {
      // The host-engine runtime isn't reachable (e.g. a bundled build without
      // the copied vendor tree). "auto" degrades to the VM; explicit "host"
      // surfaces the documented error.
      if (engine === "auto" && isRuntimeUnavailable(e)) return this.vmNode(args, opts);
      throw e;
    }

    // nodert wants the full argv INCLUDING "node" so pins can inspect the entry.
    // ExecOptions streams a single combined channel (onData); tap both nodert
    // streams into it, decoding the raw bytes.
    const dec = new TextDecoder();
    const onData = opts?.onData;
    const r = await nodert.node(["node", ...args], {
      engine,
      ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(opts?.env !== undefined ? { env: opts.env } : {}),
      onStdout: onData ? (b: Uint8Array) => onData(dec.decode(b)) : undefined,
      onStderr: onData ? (b: Uint8Array) => onData(dec.decode(b)) : undefined,
    });
    // ExecResult.stdout is the combined stream (the VM merges the two).
    return { exitCode: r.exitCode, stdout: r.stdout + (r.stderr ?? "") };
  }

  /** The VM node path (the RISC-V ELF). Also the nodert `auto` fallback. */
  private vmNode(args: string[], opts?: ExecOptions): Promise<ExecResult> {
    return this.withVmLock(() => this.vmNodeUnlocked(args, opts));
  }

  private vmNodeUnlocked(args: string[], opts?: ExecOptions): Promise<ExecResult> {
    const hasCtx = opts?.cwd !== undefined || (opts?.env && Object.keys(opts.env).length > 0);
    if (hasCtx && this.fs.readFile("/usr/bin/node")) {
      // raw.node() always starts at "/" with a fixed env; honor cwd/env via a
      // sh wrapper that execs the VFS node (same ELF, same argv).
      const lines = Object.entries(opts?.env ?? {}).map(([k, v]) => `export ${k}=${singleQuote(v)}`);
      if (opts?.cwd !== undefined) lines.push(`cd ${singleQuote(opts.cwd)} 2>/dev/null || cd /`);
      lines.push(`UV_THREADPOOL_SIZE=0 exec /usr/bin/node ${args.map(singleQuote).join(" ")}`);
      return this.shExecUnlocked(lines.join("\n"), {
        ...opts,
        maxSteps: opts?.maxSteps ?? NODE_DEFAULT_MAX_STEPS,
      });
    }
    return this.raw.node(...args, toRuntimeOpts(opts, NODE_DEFAULT_MAX_STEPS));
  }

  /**
   * Lazily load + cache the vendored nodert engine, bound to the VM's shared
   * Kernel (so both tiers see one VFS). `vmRun` is the VM node path, used for
   * the engine selector's `auto` → VM fallback on ERR_NODE_HOST_UNSUPPORTED.
   */
  private getNodertEngine(): Promise<NodertEngine> {
    if (this.nodertEngine) return this.nodertEngine;
    const loading = loadNodertEngine(this.kernel, {
      engine: this.nodeEngine,
      routing: this.nodeRouting,
      vmRun: async (argv: string[]) => {
        // argv includes "node"; the VM path takes the args after it. The VM
        // merges stdout+stderr into ExecResult.stdout.
        const res = await this.vmNode(argv.slice(1));
        return { exitCode: res.exitCode, stdout: res.stdout, stderr: "", signal: null };
      },
    });
    this.nodertEngine = loading;
    // Don't cache a failed load forever (e.g. a transient network error).
    loading.catch(() => {
      if (this.nodertEngine === loading) this.nodertEngine = null;
    });
    return loading;
  }

  /**
   * Resolve which engine serves a node() call: a `routing` pin on the program
   * (argv0) or entry-bin basename wins; otherwise the configured default.
   * Pure — safe for embedders to call for introspection.
   */
  resolveNodeEngine(args: string[]): "vm" | "host" | "auto" {
    for (const key of nodeEngineKeys(args)) {
      const pinned = this.nodeRouting[key];
      if (pinned) return pinned;
    }
    return this.nodeEngine;
  }

  /** Exact program + args, quoted, executed via sh (no shell operators). */
  exec(argv: string[], opts?: ExecOptions): Promise<ExecResult> {
    return this.shExec(argv.map(singleQuote).join(" "), opts);
  }

  /** Full sh line/script, one-shot: written to a file and run as `sh <file>`. */
  shExec(line: string, opts?: ExecOptions): Promise<ExecResult> {
    return this.withVmLock(() => this.shExecUnlocked(line, opts));
  }

  private async shExecUnlocked(line: string, opts?: ExecOptions): Promise<ExecResult> {
    const path = `/tmp/.nano-exec-${(this.execSeq++).toString(36)}.sh`;
    this.raw.addFile(path, line.endsWith("\n") ? line : line + "\n");
    try {
      return await this.raw.run(`sh ${path}`, toRuntimeOpts(opts));
    } finally {
      // Remove the one-shot script so /tmp doesn't accumulate them.
      try {
        this.raw._memfs.unlink(path, 0);
      } catch {
        /* ignore */
      }
    }
  }

  /** {@link ShellHost} member — synchronous text read. */
  readText(path: string): string | null {
    return this.raw.readFileString(path);
  }

  /**
   * {@link ConnectionInjector} member — used by the serve bridge. Routes by the
   * Kernel port table: a server listening on another runner (e.g. a Node
   * server started with {@link node} on the host engine) is reached over a
   * Kernel loopback connection; everything else — including VM servers the
   * table hasn't seen yet — goes to the in-VM VirtualServer. So one
   * `ServeBridge.register({ injector: nano })` previews both kinds of server.
   */
  injectConnection(port: number, httpRequest: string | Uint8Array): Promise<Uint8Array> {
    const k = this.loopbackKernel();
    const listener = k?.ports.lookup(port);
    if (k && listener && listener.kind !== "vm") return injectLoopback(k, port, httpRequest);
    return this.raw.virtualServer.injectConnection(port, httpRequest);
  }

  /**
   * Servers currently listening in the shared Kernel port table, with the
   * runner that owns each (`kind`: `"vm"` for the RISC-V VM, `"node"` for
   * the host engine). VM listeners appear once the VM has served on the port.
   */
  listeners(): PortListener[] {
    return this.loopbackKernel()?.ports.list() ?? [];
  }

  private loopbackKernel(): LoopbackKernel | null {
    const k = this.kernel as KernelHandle | undefined;
    return k?.ports && k.pipes && k.hub ? (k as LoopbackKernel) : null;
  }

  // --- factories ---

  shell(opts?: ShellOptions): Shell {
    return new Shell(this, opts);
  }

  nodeRuntime(): NodeRuntime {
    return new NodeRuntime(this);
  }

  // --- scripting (host-side Boa engine) ---

  /**
   * Create a sandboxed Boa scripting engine that can drive this VM. boa.wasm is
   * loaded lazily on first use, so callers who never script pay nothing
   * (spec §6.2). Requires `scripting.wasm` in the {@link NanoConfig}.
   */
  async scripting(opts?: ScriptEngineOptions): Promise<ScriptEngine> {
    if (!this.scriptingWasm) {
      throw new Error(
        "nano-sdk: scripting is not configured. Pass `scripting: { wasm }` to createNano().",
      );
    }
    if (!this.boaRuntime) this.boaRuntime = await loadBoaRuntime(this.scriptingWasm);
    return createLocalEngine(this.boaRuntime, this.scriptDriver(), opts);
  }

  /** One-shot: create an engine, evaluate `source`, dispose, return the value. */
  async script(source: string, opts?: ScriptEngineOptions): Promise<unknown> {
    const engine = await this.scripting(opts);
    try {
      return await engine.eval(source);
    } finally {
      engine.dispose();
    }
  }

  /** Bridge driver: synchronous MemFS + this Nano's async exec surface. */
  private scriptDriver(): ScriptVmDriver {
    return {
      fs: {
        readText: (p) => this.fs.readText(p),
        readFile: (p) => this.fs.readFile(p),
        list: (p) => this.fs.list(p),
        exists: (p) => this.fs.exists(p),
        writeFile: (p, bytes) => this.fs.writeFile(p, bytes),
      },
      run: (cmd) => this.run(cmd),
      exec: (argv) => this.exec(argv),
      sh: (line) => this.shExec(line),
      node: (args) => this.node(args),
    };
  }

  // --- catalog (install signed apps from the CDN) ---

  private _catalog?: Catalog;
  private _catalogOpts?: CatalogOptions;

  /**
   * The lazily-created {@link Catalog} (default: bundled key, OPFS cache,
   * jsDelivr). Calling with no options returns the current instance; passing
   * options different from the current instance's creates (and caches) a new one.
   */
  catalog(opts?: CatalogOptions): Catalog {
    if (!this._catalog || (opts !== undefined && !sameCatalogOpts(opts, this._catalogOpts))) {
      this._catalog = new Catalog(opts);
      this._catalogOpts = opts;
    }
    return this._catalog;
  }

  /**
   * Fetch, verify, and install a catalog app into this VM's filesystem. Every
   * byte is checked against the bundled catalog key before it touches MemFS
   * (spec §7.4). Returns the installed app's verified manifest.
   *
   * A `kind:"wasm-service"` app additionally auto-registers with the Kernel
   * service registry (W-3), so it is immediately reachable over the `svc.*` bus
   * (not PATH) — no separate wiring step. A `kind:"wasm-app"` app (a
   * wasm32-wasip1 command, e.g. `photon`) auto-registers on the `wasm-app` tier,
   * so `nano.run("photon …")` runs it on the host wasm engine.
   *
   * ```ts
   * await nano.installApp("ripgrep");                 // eager
   * await nano.installApp("ripgrep@14.1.0", { lazy: true });
   * await nano.run("rg --version");
   * ```
   */
  async installApp(ref: string, opts?: InstallOptions): Promise<Manifest> {
    const catalog = this.catalog();
    // wasm-app / wasm-service modules are registered from their bytes right
    // after install, so a lazy (demand-fetched) install would leave nothing to
    // read. Resolve the manifest first and install wasm kinds eagerly.
    let installOpts = opts;
    if (opts?.lazy) {
      const peek = await catalog.manifest(ref);
      if (isWasmKind(manifestKind(peek))) installOpts = { ...opts, lazy: false };
    }
    const manifest = await catalog.install(this.fs, ref, installOpts);
    const kind = manifestKind(manifest);
    if (kind === "wasm-service") await this.registerWasmService(manifest);
    else if (kind === "wasm-app") await this.registerWasmAppFromManifest(manifest);
    return manifest;
  }

  /**
   * Register an installed wasm-service module with the Kernel service registry
   * (W-3). Reads the .wasm from the VFS and wraps it via the vendored WASI
   * service runner. Returns the unregister fn, or throws if the runtime isn't
   * reachable in this build.
   */
  async registerWasmService(manifest: Manifest, opts?: { methods?: string[] }): Promise<() => void> {
    const file = manifest.files.find((f) => f.path.endsWith(".wasm")) ?? manifest.files[0];
    if (!file) throw new Error(`nano-sdk: wasm-service '${manifest.name}' has no files to register`);
    const bytes = this.fs.readFile(file.path);
    if (!bytes) throw new Error(`nano-sdk: wasm-service '${manifest.name}' file ${file.path} not readable`);
    const { registerWasmServiceFromManifest } = await loadWasiServiceRunner();
    return registerWasmServiceFromManifest(
      this.kernel,
      manifest,
      bytes,
      opts,
    ) as () => void;
  }

  /**
   * Register a `kind:"wasm-app"` catalog module as a PATH command on the
   * Kernel's `wasm-app` tier. Reads the installed `.wasm` from the VFS and pins
   * the manifest's entrypoint name to the host wasm engine, so
   * `nano.run("photon …")` runs on the wasm runner. Called automatically by
   * {@link installApp} for wasm-app manifests.
   */
  async registerWasmAppFromManifest(manifest: Manifest): Promise<() => void> {
    const file = manifest.files.find((f) => f.path.endsWith(".wasm")) ?? manifest.files[0];
    if (!file) throw new Error(`nano-sdk: wasm-app '${manifest.name}' has no files to register`);
    const bytes = this.fs.readFile(file.path);
    if (!bytes) throw new Error(`nano-sdk: wasm-app '${manifest.name}' file ${file.path} not readable`);
    const argv = manifest.entrypoint?.argv ?? [];
    const name = argv[0] ?? file.path.slice(file.path.lastIndexOf("/") + 1).replace(/\.wasm$/, "");
    return this.registerWasmApp(name, bytes);
  }

  /**
   * Register a wasm32-wasip1 module as a named PATH command on the `wasm-app`
   * tier from raw bytes (no catalog needed). `nano.run([name, …])` then runs it
   * on the host wasm engine. Returns an unregister fn. Throws if the vendored
   * wasm runner isn't reachable in this build (serve `dist/vendor/runners/wasm`
   * — see the consumer setup checklist).
   */
  async registerWasmApp(name: string, wasmBytes: Uint8Array): Promise<() => void> {
    const runner = await loadWasmAppRunner(this.kernel);
    return runner.register(name, wasmBytes);
  }

  /**
   * Run a registered wasm-app command directly on the `wasm-app` tier (host wasm
   * engine), bypassing the guest shell, with the VM's capabilities. The app sees
   * the filesystem like a normal process: relative paths resolve against
   * `opts.cwd` (default "/") and absolute paths (e.g. `/work/in.jpg`) reach the
   * VFS root. `stdin` is fed then EOF'd (EOF right away without it); `env` is
   * passed through (`PWD` = cwd). Returns the decoded text and the raw bytes of
   * stdout/stderr (binary-safe). Default timeout: 15 minutes (exit 124).
   *
   * Shell lines can use the same apps directly — `nano.shExec("photon a.jpg b.png && ls")`
   * — the guest shell exec()s them with real pipes, redirects and exit codes.
   */
  async execWasmApp(argv: string[], opts: WasmAppExecOptions = {}): Promise<WasmAppExecResult> {
    const k = this.kernel;
    const delegate = k.router.delegateFor("wasm-app");
    if (!delegate) {
      throw new Error("nano-sdk: no wasm-app is registered — call installApp() for a kind:\"wasm-app\" app or registerWasmApp(name, bytes) first");
    }
    this._wasmAppParent ??= k.registerProcess({ kind: "wasm", argv: ["nano-wasm-app"] });
    const parent = this._wasmAppParent;
    const r = (await delegate({
      parent,
      argv,
      cwd: opts.cwd ?? "/",
      env: { ...(opts.env ?? {}) },
      caps: parent.caps,
      wait: true,
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    })) as Partial<WasmAppExecResult>;
    const enc = new TextEncoder();
    const stdout = r.stdout ?? "", stderr = r.stderr ?? "";
    return {
      exitCode: r.exitCode ?? 0,
      stdout,
      stderr,
      stdoutBytes: r.stdoutBytes ?? enc.encode(stdout),
      stderrBytes: r.stderrBytes ?? enc.encode(stderr),
    };
  }

  /**
   * Install a whole topic bundle (e.g. "data", "text") into this VM's filesystem
   * — every app the catalog tags with that topic, deduped via the shared CAS.
   */
  installBundle(slug: string, opts?: InstallOptions): Promise<BundleInstallResult> {
    return this.catalog().installBundle(this.fs, slug, opts);
  }

  // --- interactive stdin (extension beyond spec §2.3) ---

  writeStdin(data: Uint8Array | string): void {
    this.raw.writeStdin(data);
  }
  setInteractiveStdin(on: boolean = true): void {
    this.raw.setInteractiveStdin(on);
  }
  closeStdin(): void {
    this.raw.closeStdin();
  }

  // --- lifecycle ---

  cancel(): void {
    this.raw.cancelRun();
  }
  destroy(): void {
    this.raw.destroy();
  }
}

/** Shallow structural compare of two CatalogOptions (cdn/cache/key identity). */
function sameCatalogOpts(a?: CatalogOptions, b?: CatalogOptions): boolean {
  return (
    a?.cache === b?.cache &&
    a?.publicKeyB64 === b?.publicKeyB64 &&
    a?.generations === b?.generations &&
    a?.cdn?.baseUrl === b?.cdn?.baseUrl &&
    a?.cdn?.fetchFn === b?.cdn?.fetchFn
  );
}

export function createNano(config: NanoConfig): Promise<Nano> {
  return Nano.create(config);
}
