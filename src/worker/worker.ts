// SPDX-License-Identifier: MPL-2.0 OR LicenseRef-UEL
// Copyright (C) 2026 And The Next GmbH - https://userland.run
// Part of the userland.run SDK; dual-licensed - see LICENSE.md.

/**
 * Worker host entry (the `./worker` export). Loaded via
 * `new Worker(new URL("@userland-run/nano-sdk/worker", import.meta.url), { type: "module" })`.
 * Hosts one VM and answers RPC from {@link NanoWorkerClient}.
 *
 * Scripting (spec §6.5): boa.wasm is loaded HERE, in the same worker as the VM,
 * so the `nano` bridge drives the VM directly with no extra thread hop. Only
 * eval calls + results cross the boundary. A script's `registerFunction`
 * callback lives on the main thread, so when the script calls it the worker
 * emits a `callback` message and parks until the main thread answers.
 */
import type { Req, Res } from "./protocol";
import { createNano, type Nano } from "../core/nano";
import { NodeRuntime } from "../node/node-runtime";
import { deserializeSnapshot } from "../runtime/nanovm.mjs";
import type { ScriptEngine, ScriptEngineOptions } from "../types";

/** gunzip a prebuilt snapshot artifact (works in browser workers + Node 18+). */
async function gunzip(gz: ArrayBuffer): Promise<Uint8Array> {
  const ds = new DecompressionStream("gzip");
  const stream = new Blob([gz]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

interface WorkerScope {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (ev: MessageEvent) => void): void;
}
const scope = globalThis as unknown as WorkerScope;

let nano: Nano | null = null;
let nodeRt: NodeRuntime | null = null;
// Generic app snapshot held worker-side (it can't cross the postMessage boundary).
// The warmup params + a shared in-flight promise serialize warmup vs. restore so
// a fire-and-forget prewarm never races the first run on the single VM.
let appWarmup: Record<string, unknown> | null = null;
let appSnap: unknown = null;
let appSnapPromise: Promise<unknown> | null = null;

/** Must be called under the VM lock (it may run a warmup build on the VM). */
function ensureAppSnap(
  raw: {
    snapshotApp: (o: unknown) => Promise<unknown>;
    snapshotAppReady: (o: unknown) => Promise<unknown>;
  },
): Promise<unknown> {
  if (appSnap) return Promise.resolve(appSnap);
  if (!appWarmup) return Promise.reject(new Error("nano-sdk worker: no warmup configured (call vm.setWarmup)"));
  if (!appSnapPromise) {
    // A `ready` probe → capture when the server answers (warm, serviceable) via
    // snapshotAppReady; otherwise the guest `/dev/__snapshot__` sentinel path.
    const w = appWarmup as { ready?: { port: number; path: string; status?: number } };
    const build = w.ready
      ? raw.snapshotAppReady({
          ...(appWarmup as object),
          readyPort: w.ready.port,
          readyRequest: `GET ${w.ready.path} HTTP/1.1\r\nHost: nano\r\nConnection: close\r\n\r\n`,
          readyStatus: w.ready.status,
        })
      : raw.snapshotApp(appWarmup);
    const p = build.then((s) => (appSnap = s));
    appSnapPromise = p;
    // A failed build must not poison every later restoreRun: allow a retry.
    p.catch(() => {
      if (appSnapPromise === p) appSnapPromise = null;
    });
  }
  return appSnapPromise;
}

/** Per-engine state: the engine plus its current console-stream poster (set per eval). */
interface EngineSlot {
  engine: ScriptEngine;
  post: ((chunk: string) => void) | null;
}
const engines = new Map<number, EngineSlot>();
let nextEngineId = 1;

/** Reverse-RPC (worker → main) for scripting registerFunction callbacks. */
let callbackSeq = 1;
const callbackPending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();

function post(res: Res): void {
  scope.postMessage(res);
}

scope.addEventListener("message", (event) => {
  const req = event.data as Req | undefined;
  if (!req || typeof req.id !== "number") return;
  if (req.kind === "callbackResult") {
    const p = callbackPending.get(req.id);
    if (p) {
      callbackPending.delete(req.id);
      if (req.ok) p.resolve(req.value);
      else p.reject(new Error(req.error ?? "callback failed"));
    }
    return;
  }
  void handle(req);
});

/** Invoke a main-thread registerFunction callback and await its result. */
function invokeMainCallback(callbackId: number, args: unknown[]): Promise<unknown> {
  const id = callbackSeq++;
  return new Promise((resolve, reject) => {
    callbackPending.set(id, { resolve, reject });
    post({ id, type: "callback", callbackId, args });
  });
}

async function handle(req: Req): Promise<void> {
  try {
    if (req.kind === "create") {
      nano = await createNano(req.config);
      nodeRt = nano.nodeRuntime();
      post({ id: req.id, type: "result", value: true });
      return;
    }
    if (req.kind !== "call") return;
    if (!nano || !nodeRt) throw new Error("nano-sdk worker: VM not created");
    const value =
      req.target === "script"
        ? await dispatchScript(req, nano)
        : await dispatch(req, nano, nodeRt);
    post({ id: req.id, type: "result", value });
  } catch (err) {
    post({ id: req.id, type: "error", error: err instanceof Error ? err.message : String(err) });
  }
}

/** Scripting RPC: engine lifecycle, eval, and registerFunction reverse-RPC. */
async function dispatchScript(req: Extract<Req, { kind: "call" }>, nanoInst: Nano): Promise<unknown> {
  const { method, args } = req;
  if (method === "createEngine") {
    const opts = (args[0] ?? {}) as ScriptEngineOptions;
    const slot: EngineSlot = { engine: null as unknown as ScriptEngine, post: null };
    // Console output is streamed (combined) to the active eval's data channel.
    const sink = (chunk: string): void => slot.post?.(chunk);
    slot.engine = await nanoInst.scripting({ ...opts, onStdout: sink, onStderr: sink });
    const id = nextEngineId++;
    engines.set(id, slot);
    return id;
  }

  const engineId = args[0] as number;
  const slot = engines.get(engineId);
  if (!slot) throw new Error(`nano-sdk worker: unknown script engine ${engineId}`);

  switch (method) {
    case "eval": {
      slot.post = req.stream ? (chunk): void => post({ id: req.id, type: "data", chunk }) : null;
      try {
        return await slot.engine.eval(args[1] as string);
      } finally {
        slot.post = null;
      }
    }
    case "evalModule": {
      slot.post = req.stream ? (chunk): void => post({ id: req.id, type: "data", chunk }) : null;
      try {
        return await slot.engine.evalModule(args[1] as string, args[2] as string | undefined);
      } finally {
        slot.post = null;
      }
    }
    case "registerFunction": {
      const name = args[1] as string;
      const callbackId = args[2] as number;
      slot.engine.registerFunction(name, (...cbArgs: unknown[]) =>
        invokeMainCallback(callbackId, cbArgs),
      );
      return true;
    }
    case "defineGlobal": {
      slot.engine.defineGlobal(args[1] as string, args[2]);
      return true;
    }
    case "disposeEngine": {
      slot.engine.dispose();
      engines.delete(engineId);
      return true;
    }
    default:
      throw new Error(`nano-sdk worker: script.${method} is not callable`);
  }
}

/** RPC allowlist per dispatch target (mirrors the NanoWorkerClient surface). */
const CALLABLE: Record<string, ReadonlySet<string>> = {
  nano: new Set([
    "run",
    "exec",
    "shExec",
    "node",
    "readText",
    "resolveNodeEngine",
    "installApp",
    "installBundle",
    "execWasmApp",
    "writeStdin",
    "setInteractiveStdin",
    "closeStdin",
    "cancel",
    "destroy",
  ]),
  fs: new Set([
    "writeFile",
    "readText",
    "readFile",
    "list",
    "exists",
    "walk",
    "mkdir",
    "remove",
    "move",
    "copy",
    "loadTarGz",
  ]),
  node: new Set(["warmup", "run", "reset"]),
};

/**
 * installApp/installBundle: the client can't send `onProgress` (functions don't
 * structured-clone), so it registers it as a main-thread callback and passes
 * `progressCallbackId`; re-create `onProgress` here as a fire-and-forget
 * reverse-RPC stub.
 */
function injectProgress(req: Extract<Req, { kind: "call" }>): void {
  if (req.target !== "nano" || (req.method !== "installApp" && req.method !== "installBundle")) return;
  const opts = req.args[1] as Record<string, unknown> | undefined;
  if (!opts || typeof opts.progressCallbackId !== "number") return;
  const callbackId = opts.progressCallbackId;
  delete opts.progressCallbackId;
  opts.onProgress = (e: unknown): void => {
    invokeMainCallback(callbackId, [e]).catch(() => undefined);
  };
}

/** For streaming calls, splice an onData poster into the trailing options object. */
function injectStream(req: Extract<Req, { kind: "call" }>): void {
  if (!req.stream) return;
  const onData = (chunk: string): void => post({ id: req.id, type: "data", chunk });
  const last = req.args[req.args.length - 1];
  if (last && typeof last === "object" && !Array.isArray(last)) {
    (last as Record<string, unknown>)["onData"] = onData;
  } else {
    req.args.push({ onData });
  }
}

async function dispatch(
  req: Extract<Req, { kind: "call" }>,
  nanoInst: Nano,
  nodeInst: NodeRuntime,
): Promise<unknown> {
  injectStream(req);
  injectProgress(req);
  const { target, method, args } = req;

  let host: object;
  switch (target) {
    case "nano":
      host = nanoInst;
      break;
    case "fs":
      host = nanoInst.fs;
      break;
    case "node":
      host = nodeInst;
      break;
    case "server":
      return nanoInst.injectConnection(args[0] as number, args[1] as string | Uint8Array);
    case "vm": {
      // Generic, runtime-agnostic snapshot/restore (recipe-driven warmup + run).
      const raw = (nanoInst as unknown as { raw: { snapshotApp: (o: unknown) => Promise<unknown>; snapshotAppReady: (o: unknown) => Promise<unknown>; restoreAndRun: (s: unknown, src: string, o: unknown) => Promise<unknown> } }).raw;
      if (method === "setWarmup") {
        appWarmup = args[0] as Record<string, unknown>;
        appSnap = null;
        appSnapPromise = null;
        return true;
      }
      if (method === "loadSnapshot") {
        // Shipped-snapshot path: adopt a prebuilt, gzipped snapshot instead of
        // building one at runtime. gunzip → deserialize → set it as the app
        // snapshot so restoreRun resolves instantly (no warmup build).
        const bytes = await gunzip(args[0] as ArrayBuffer);
        appSnap = deserializeSnapshot(bytes);
        appSnapPromise = Promise.resolve(appSnap);
        return true;
      }
      // Snapshot build + restore occupy the VM: run them under the Nano's VM
      // lock so they never overlap a run/shExec/node (or each other).
      if (method === "warmup") {
        // build the snapshot (or reuse the one built by an earlier holder)
        await nanoInst.withVmLock(() => ensureAppSnap(raw));
        return true;
      }
      if (method === "restoreRun" || method === "restoreServe") {
        // injectStream splices the stream poster in as `onData`; restoreAndRun
        // wants `onStdout` (mirrors NodeRuntime.run).
        const o = (args[1] ?? {}) as Record<string, unknown>;
        if (o.onData && !o.onStdout) o.onStdout = o.onData;
        // A served app never returns until cancelled: hold the VM as a server
        // so other calls fail fast instead of queueing forever.
        const lock = method === "restoreServe"
          ? <T>(fn: () => Promise<T>) => nanoInst.withVmServerLock(fn)
          : <T>(fn: () => Promise<T>) => nanoInst.withVmLock(fn);
        return lock(async () => {
          const snap = await ensureAppSnap(raw); // queued behind any warmup
          return raw.restoreAndRun(snap, args[0] as string, o);
        });
      }
      throw new Error(`nano-sdk worker: vm.${method} not supported`);
    }
    default:
      throw new Error(`nano-sdk worker: unknown target ${target}`);
  }

  // Only the documented RPC surface is callable — never arbitrary (private or
  // inherited) members of the host objects.
  const fn = CALLABLE[target]?.has(method) ? (host as Record<string, unknown>)[method] : undefined;
  if (typeof fn !== "function") {
    throw new Error(`nano-sdk worker: ${target}.${method} is not callable`);
  }
  return (fn as (...a: unknown[]) => unknown).apply(host, args);
}
