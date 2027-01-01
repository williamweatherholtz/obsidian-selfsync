import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
// "obsidian" is aliased to test/obsidian-stub.ts (see vitest.config.mts).
import SelfSyncPlugin, { ApiClient } from "../src/main";
import { VaultIo, SyncApi } from "../src/sync";
import { CLIENT_API_VERSION, FileMeta } from "../src/protocol";
import { ConnError, Endpoint } from "../src/connstate";
import { EMBEDDED_SIGNATURE, Signature } from "../src/wiresignature";
import { TFile, TFolder } from "obsidian";
import { mountKey as mountKeyOf } from "../src/mountengine";
import { isConflictCopy, keptBothName } from "../src/base"; // fixture-name sanity for the conflict-sweep tests
import { identityKey, pathViolation, PathIdentityError } from "../src/pathidentity";
// The claim map is keyed by path IDENTITY on this device's rules (issue005), not by the raw spelling.
const claimKey = (p: unknown, path: string) => identityKey(path, (p as { pathFs(): Parameters<typeof identityKey>[1] }).pathFs());
import { __notices } from "./obsidian-stub"; // Notice-message record (same module instance as the "obsidian" alias)

// In-memory VaultIo (enough for reconcile to run).
function memIo(seed: Record<string, string> = {}): VaultIo & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  for (const [k, v] of Object.entries(seed)) files.set(k, new TextEncoder().encode(v));
  return {
    async list() { const m = new Map<string, { mtime: number; size: number }>(); for (const [k, b] of files) m.set(k, { mtime: 0, size: b.length }); return m; },
    async read(p) { const b = files.get(p); if (!b) throw new Error("ENOENT " + p); return b; },
    async write(p, b) { files.set(p, b.slice()); },
    async remove(p) { files.delete(p); },
    files, // exposed so the vault stub can project the file list (see makeApp/bootPlugin)
  };
}

// A spy ApiClient: records method calls, returns benign canned data, and exposes the WS onChanged
// callback so a test can simulate a server poke. Backed by no real server.
function spyApi() {
  const calls: Record<string, any[][]> = {};
  const rec = (name: string, args: any[]) => { (calls[name] ??= []).push(args); };
  let failChanges = false;
  let changesError: string | null = null; // D0021: settable custom error (e.g. an HTTP 404) from changes()
  let changesResp: any = { version: 0, upserts: [], deletes: [] }; // D0019: settable so a test can advance history_floor / rewind version
  let wsOnChanged: (() => void) | null = null;
  const wsSockets: any[] = []; // each fake WS connectWs() hands out, so a test can fire open/error/close on a superseded one
  // Default to the client's version — a real current server ALWAYS advertises api_version, and the
  // client now fails CLOSED on an absent/mismatched one (R12-PB2). Tests override for the mismatch case.
  let statusApiVersion: number | undefined = CLIENT_API_VERSION;
  let failStatusAuthTimes = 0;                 // number of leading status() calls that 401
  let failChangesAuthTimes = 0;                // number of leading changes() calls that 401 (a MID-SESSION token expiry on the poll path)
  let failStatus404 = false;                   // vault-gone: the status probe 404s (typed ConnError, endpoint=vaultStatus)
  let status503Body: string | undefined;       // the status probe 503s with this plain-text body (server can't open the vault — e.g. a schema-downgrade rollback)
  let statusHealth = "ready";                  // server vault health reported by status() ("error" => degraded/reindex-needed)
  // D0042: a real current server advertises schemaHash + serves /schema; the client fails CLOSED on an absent
  // hash and refuses on a breaking signature diff. Default to a compatible pair (own embedded signature).
  let statusSchemaHash: string | undefined = "sha256:test-compat";
  let schemaSig: Signature = EMBEDDED_SIGNATURE;
  let schemaBodyHash: string | undefined; // undefined => /schema self-declares statusSchemaHash (they match); set to simulate F1 skew
  const api: ApiClient & {
    __calls: typeof calls; __poke: () => void; __failChanges: (v: boolean) => void;
    __setApiVersion: (v: number | undefined) => void; __failStatusAuth: (n: number) => void;
    __setChanges: (r: any) => void;
    __failChangesWith: (msg: string) => void;
    __failChangesAuth: (n: number) => void;
    __failStatus404: () => void;
    __setStatus503: (b: string | undefined) => void;
    __setStatusHealth: (s: string) => void;
    __setSchemaHash: (v: string | undefined) => void;
    __setSchema: (s: Signature) => void;
    __setSchemaBodyHash: (v: string | undefined) => void;
    __wsSockets: any[];
  } = {
    __calls: calls,
    __poke: () => wsOnChanged?.(),
    __failChanges: (v) => { failChanges = v; },
    __setApiVersion: (v) => { statusApiVersion = v; },
    __failStatusAuth: (n) => { failStatusAuthTimes = n; },
    __setChanges: (r: any) => { changesResp = r; },
    __failChangesWith: (msg: string) => { changesError = msg; },
    __failChangesAuth: (n: number) => { failChangesAuthTimes = n; },
    __failStatus404: () => { failStatus404 = true; },
    __setStatusHealth: (s: string) => { statusHealth = s; },
    __setStatus503: (b: string | undefined) => { status503Body = b; },
    __setSchemaHash: (v) => { statusSchemaHash = v; },
    __setSchema: (s) => { schemaSig = s; },
    __setSchemaBodyHash: (v) => { schemaBodyHash = v; },
    async status() {
      rec("status", []);
      if (failStatusAuthTimes > 0) { failStatusAuthTimes--; throw new Error("status: HTTP 401"); }
      if (failStatus404) throw new ConnError("not found", { status: 404, endpoint: Endpoint.VaultStatus, wasLogin: false }); // vault gone (status probe)
      if (status503Body) throw new ConnError(status503Body, { status: 503, endpoint: Endpoint.VaultStatus, wasLogin: false }); // server can't open the vault (rollback / poisoned lock) — body is the operator message
      return { status: statusHealth, detail: "", version: 0, apiVersion: statusApiVersion, schemaHash: statusSchemaHash };
    },
    async schema() { rec("schema", []); return { hash: schemaBodyHash ?? statusSchemaHash ?? "sha256:test-compat", signature: schemaSig }; },
    async changes(since) { rec("changes", [since]); if (failChangesAuthTimes > 0) { failChangesAuthTimes--; throw new ConnError("unauthorized", { status: 401, endpoint: Endpoint.Other, wasLogin: false }); } if (changesError) throw new Error(changesError); if (failChanges) throw new Error("server down"); return changesResp; },
    async fileMeta(p) { rec("fileMeta", [p]); return null; },
    async missing(h) { rec("missing", [h]); return h; },
    async getChunk(h) { rec("getChunk", [h]); return new Uint8Array(0); },
    async putChunk(h, b) { rec("putChunk", [h, b]); },
    async commit(r) { rec("commit", [r]); return { ...r, version: 1 } as FileMeta; },
    async deleteFile(p) { rec("deleteFile", [p]); },
    connectWs(onChanged) {
      rec("connectWs", []); wsOnChanged = onChanged;
      const listeners: Record<string, Function[]> = {};
      const ws = {
        addEventListener(type: string, cb: Function) { (listeners[type] ??= []).push(cb); },
        close() {},
        __fire(type: string) { for (const cb of [...(listeners[type] ?? [])]) cb(); }, // test hook: dispatch a WS event
      };
      wsSockets.push(ws);
      return ws as unknown as WebSocket;
    },
    __wsSockets: wsSockets,
  };
  return api;
}

// A test plugin that injects the in-memory io + spy api + stubbed auth (no Obsidian, no server).
class TestPlugin extends SelfSyncPlugin {
  api_ = spyApi();
  io_: VaultIo & { files: Map<string, Uint8Array> } = memIo();
  loginCount = 0;
  writes_ = 0; // data.json write COUNT — the hang was write volume, so the count is the thing to pin
  protected buildIo() { return this.io_; }
  protected buildApi() { return this.api_; }
  protected loginRemote() { this.loginCount++; return Promise.resolve("test-token"); }
  async saveData(d: any) { this.writes_++; return super.saveData(d); }
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => { for (let i = 0; i < 6; i++) await tick(); };

function makeApp() {
  const events: Record<string, Function[]> = {};
  const app: any = {
    vault: {
      on: (name: string, cb: Function) => { (events[name] ??= []).push(cb); return {}; },
      getAbstractFileByPath: (p: string) => { const f = new TFile(); f.path = p; return f; },
      // Projected from the plugin's in-memory io by bootPlugin (below), so listNoteConflicts — which
      // DERIVES the conflict set from the vault file list — sees the files a test actually wrote.
      getFiles: () => [] as { path: string }[],
      adapter: {},
    },
    workspace: {
      onLayoutReady: (cb: Function) => cb(), // fire immediately so onload connects
      on: (name: string, cb: Function) => { (events[name] ??= []).push(cb); return {}; }, // capture so fire() can trigger UI events
      getActiveViewOfType: () => null,
      trigger: () => {},
    },
  };
  const fire = (name: string, ...args: any[]) => (events[name] ?? []).forEach((cb) => cb(...args));
  return { app, fire };
}

async function bootPlugin(configured = true, opts: { preOnload?: (p: TestPlugin) => void; settings?: Record<string, unknown> } = {}) {
  const { app, fire } = makeApp();
  const p = new TestPlugin(app, { id: "obsidian-selfsync", dir: ".obsidian/plugins/obsidian-selfsync" } as any);
  // Make the vault index reflect the in-memory io, so conflict DERIVATION works for real in tests.
  app.vault.getFiles = () => [...p.io_.files.keys()].map((path) => { const f = new TFile(); f.path = path; return f; });
  // Pre-seed configured settings via loadData so onLayoutReady connects instead of opening setup.
  (p as any)._data = configured ? { settings: { serverUrl: "http://x", username: "u", password: "p", vaultId: "default", ...(opts.settings ?? {}) } } : {};
  opts.preOnload?.(p); // configure the spy api before onload triggers the connect
  await p.onload();
  await flush(); // let the connect effect settle
  return { p, fire, api: p.api_ };
}

// Track EVERY window timer a test schedules so afterEach can force-clear any the plugin's onunload
// missed — a leaked reconnect-backoff setTimeout or poll setInterval would otherwise fire during a
// LATER test (real Node timers persist across tests) and mutate its state. That cross-test leak is the
// root cause of the intermittent "D0047 guard is SERVER-qualified" flake: a stray reconnect re-stamped
// baseVaultKey mid-assertion. (issuePluginWiringTimerLeak, D0047 — a correction becomes a guard.)
let liveTimers = new Set<any>();
beforeEach(() => {
  liveTimers = new Set();
  // main.ts uses window.setTimeout/setInterval; provide them in the node test env, tracking live ids.
  const track = (fn: (...a: any[]) => any, oneShot: boolean) => (cb: (...a: any[]) => void, ms?: number, ...rest: any[]) => {
    const id = fn((...a: any[]) => { if (oneShot) liveTimers.delete(id); cb(...a); }, ms, ...rest);
    liveTimers.add(id);
    return id;
  };
  (globalThis as any).window = {
    setTimeout: track(setTimeout.bind(globalThis), true),
    clearTimeout: (id: any) => { liveTimers.delete(id); clearTimeout(id); },
    setInterval: track(setInterval.bind(globalThis), false),
    clearInterval: (id: any) => { liveTimers.delete(id); clearInterval(id); },
  };
});
afterEach(() => {
  // Force-clear anything a test left scheduled (Node's clearTimeout/clearInterval both accept a Timeout
  // handle, so clearing both ways is safe) — guarantees timer isolation between tests regardless of
  // whether every code path's onunload cleared its own timers.
  for (const id of liveTimers) { clearTimeout(id); clearInterval(id); }
  liveTimers.clear();
});

describe("plugin wiring — producers → engine → effects", () => {
  it("configured onload connects: status-checked, initial reconcile, WS opened, phase idle", async () => {
    const { p, api } = await bootPlugin();
    expect(api.__calls.status?.length).toBe(1);      // health-checked before reconciling
    expect(api.__calls.changes?.length ?? 0).toBeGreaterThanOrEqual(1); // initial reconcileAll
    expect(api.__calls.connectWs?.length).toBe(1);   // spun up the WS
    expect(p.statusText()).toBe("idle");
    p.onunload();
  });

  // CRITIQUE F1 (2026-09-15, UX-honesty lens): the settings status hero paints its DOT from lightPhase()
  // and its LABEL from statusText(). When localWork started counting toward the light's pending total but
  // not statusText's, the card showed a YELLOW dot beside the words "Fully synced" - the card-vs-light
  // dual truth that syncstate.ts:45-50 and main.ts's own comment say must not exist.
  it("the status CARD phase and the ribbon light AGREE while a local edit is in flight", async () => {
    const { p } = await bootPlugin();
    (p as any).engine.beginReconcile();               // engine is working…
    (p as any).notePathWork(true);                    // …on a single local path (your own save)
    expect(p.statusText()).toBe("syncing");           // the card must not say "Fully synced"
    expect((p as any).lightPhase()).toBe(p.statusText());
    (p as any).notePathWork(false);
    expect((p as any).lightDisplay.shown).toBe(p.statusText()); // and they still agree once it lands
    p.onunload();
  });

  // OWNER REPORT 2026-09-16: "Obsidian keeps hanging with our plugin. i've never seen that before."
  // data.json carries the WHOLE base — BaseStore.toJSON() copies every mergeable file's full text (≤1 MiB
  // each) — so one write is megabytes on a real vault (measured in perf/persist.perf.ts: ~10.5 MB for
  // 2,000 notes × 5 KB). Every reconcile pass ended with an immediate saveSettings() for the cosmetic
  // lastSyncedAt, so an idle poll rewrote all of it; on Windows with AV, or a cloud-synced vault, that is
  // the stall. A write now happens only when something actually asked for one.
  it("an IDLE reconcile pass writes data.json ZERO times (no megabyte write per poll)", async () => {
    const { p } = await bootPlugin();
    await flush();
    const before = (p as TestPlugin).writes_;
    (p as any).engine.enqueue({ kind: "remote" });          // a poll tick with nothing to do
    await flush();
    expect((p as TestPlugin).writes_).toBe(before);          // …and nothing was written
    p.onunload();
  });

  it("closing the settings tab flushes a PENDING write once, then a second close writes nothing", async () => {
    const { p } = await bootPlugin();
    await flush();
    // Connect stamps lastSyncedAt on the lazy carrier, so there IS one pending write to flush.
    const before = (p as TestPlugin).writes_;
    await (p as any).flushSettings();
    expect((p as TestPlugin).writes_).toBe(before + 1);
    await (p as any).flushSettings();                      // nothing dirty now
    expect((p as TestPlugin).writes_).toBe(before + 1);     // …so closing again is free
    p.onunload();
  });

  it("a real settings change still writes exactly once", async () => {
    const { p } = await bootPlugin();
    await flush();
    const before = (p as TestPlugin).writes_;
    p.settings.deviceName = "laptop";
    await p.saveSettings();
    expect((p as TestPlugin).writes_).toBe(before + 1);
    p.onunload();
  });

  // The minimum-show hold defers the return to a resting state, and the card now renders the same held
  // value the glyph paints - so a test that wants to see green must let the window elapse, exactly as the
  // user does by pausing. Releases via the wall clock, the path dispatchLight uses.
  const afterHold = (p: any) => { p.heldSince = 0; p.renderLight(); };

  // OWNER REPORT 2026-09-16: "colour indication is quite latent — takes a second or two when typing."
  // Obsidian autosaves ~2s after you stop, so a light driven only by transfers cannot react sooner. An
  // in-scope keystroke is itself proof the edit is not on the server, so it raises the phase at once —
  // and is cleared by the pass that settles the path, never by a guess at timing.
  it("an in-scope keystroke raises the indicator IMMEDIATELY, before Obsidian's autosave", async () => {
    const { p, fire } = await bootPlugin();
    expect(p.statusText()).toBe("idle");
    fire("editor-change", {}, { file: { path: "Notes/n.md" } });
    expect(p.statusText()).toBe("syncing");              // yellow at the keystroke, no vault event yet
    expect((p as any).lightPhase()).toBe("syncing");      // card and light agree
    p.onunload();
  });

  // st001/us001 (owner, 2026-09-16): "I just want the UI to be null or honest, not inaccurate." A local
  // change from ANY producer — a vault write by another plugin, a rename, a config write — leaves the
  // server not yet holding it, so green would be a false claim for the whole pre-flight, not just for
  // keystrokes. Remote-driven passes are NOT marked: nothing local is outstanding for them.
  it("a local vault write with NO keystroke also raises the indicator (any local producer)", async () => {
    const { p } = await bootPlugin();
    const f = new TFile(); f.path = "Notes/written-by-another-plugin.md"; (f as any).stat = { size: 3, mtime: 0 };
    (p as any).onLocalEvent(f);
    expect(p.statusText()).toBe("syncing");
    p.onunload();
  });

  it("a local DELETE and a RENAME raise it too", async () => {
    const { p } = await bootPlugin();
    (p as any).onLocalDelete("Notes/gone.md");
    expect(p.statusText()).toBe("syncing");
    (p as any).notePathSettled("Notes/gone.md");
    afterHold(p);
    expect(p.statusText()).toBe("idle");
    const f = new TFile(); f.path = "Notes/new.md"; (f as any).stat = { size: 1, mtime: 0 };
    (p as any).onLocalRename(f, "Notes/old.md");
    expect(p.statusText()).toBe("syncing");
    expect((p as any).unsyncedEdits.has(claimKey(p, "Notes/old.md"))).toBe(true); // both ends of the rename
    expect((p as any).unsyncedEdits.has(claimKey(p, "Notes/new.md"))).toBe(true);
    p.onunload();
  });

  it("an OUT-OF-SCOPE keystroke raises nothing (excluded folder)", async () => {
    const { p, fire } = await bootPlugin(true, { settings: { excludedFolders: ["Private"] } });
    fire("editor-change", {}, { file: { path: "Private/secret.md" } });
    expect(p.statusText()).toBe("idle");
    p.onunload();
  });

  it("the reconciled path CLEARS the unsynced-edit fact (settled by a fact, not a timer)", async () => {
    const { p, fire } = await bootPlugin();
    fire("editor-change", {}, { file: { path: "Notes/n.md" } });
    expect(p.statusText()).toBe("syncing");
    (p as any).notePathSettled("Notes/n.md");             // what reconcilePath's finally calls
    expect((p as any).unsyncedEdits.size).toBe(0);        // the claim is gone at once…
    afterHold(p);
    expect(p.statusText()).toBe("idle");                  // …and green follows once the hold elapses
    p.onunload();
  });

  it("a BUFFER-only claim expires on read, so a keystroke Obsidian never writes cannot latch yellow", async () => {
    const { p, fire } = await bootPlugin();
    fire("editor-change", {}, { file: { path: "Notes/n.md" } });
    (p as any).unsyncedEdits.set(claimKey(p, "Notes/n.md"), { at: Date.now() - 60_000, onDisk: false }); // typed, never saved
    afterHold(p);
    expect(p.statusText()).toBe("idle");
    expect((p as any).unsyncedEdits.size).toBe(0);         // pruned, not merely ignored
    p.onunload();
  });

  // Expiring a claim the FILESYSTEM confirmed would put the light back to green over a change that really
  // is unsynced — the inaccuracy st001/us001 forbids. A disk claim is cleared by evidence, never a clock.
  it("a path-identity violation on a device is an ERROR every time and a Notice once; unload restores the throw", async () => {
    const { p } = await bootPlugin();
    const errors: string[] = [];
    const log = (p as any).fileLog;
    expect(log).toBeDefined(); // the ERROR half of the assertion must not be vacuous
    const orig = log.error.bind(log); log.error = (m: string) => { errors.push(m); orig(m); };
    __notices.length = 0;
    const v = { kind: "duplicate-identity" as const, site: "test", paths: ["Note.md", "note.md"] };
    expect(() => pathViolation(v)).not.toThrow();                 // the plugin's handler, not the default throw
    pathViolation({ ...v, paths: ["note.md", "Note.md"] });        // the same pair in another order: not a second Notice
    expect(__notices.filter((n) => n.includes("Note.md"))).toHaveLength(1);
    expect(errors).toHaveLength(2);
    p.onunload();
    expect(() => pathViolation(v)).toThrow(PathIdentityError);   // restored: a later unconfigured caller fails loud
  });

  it("a DISK-confirmed claim never expires on a clock — only evidence clears it", async () => {
    const { p } = await bootPlugin();
    const f = new TFile(); f.path = "Notes/n.md"; (f as any).stat = { size: 3, mtime: 0 };
    (p as any).onLocalEvent(f);
    (p as any).unsyncedEdits.set(claimKey(p, "Notes/n.md"), { at: Date.now() - 600_000, onDisk: true }); // ten minutes old
    (p as any).renderLight();
    expect(p.statusText()).toBe("syncing");                // still true: the server has not seen it
    expect((p as any).unsyncedEdits.size).toBe(1);
    (p as any).notePathSettled("Notes/n.md");              // evidence: the pass compared it
    afterHold(p);
    expect(p.statusText()).toBe("idle");
    p.onunload();
  });

  it("a keystroke claim is UPGRADED to disk-confirmed when Obsidian writes the file", async () => {
    const { p, fire } = await bootPlugin();
    fire("editor-change", {}, { file: { path: "Notes/n.md" } });
    expect((p as any).unsyncedEdits.get(claimKey(p, "Notes/n.md")).onDisk).toBe(false);
    const f = new TFile(); f.path = "Notes/n.md"; (f as any).stat = { size: 3, mtime: 0 };
    (p as any).onLocalEvent(f);                            // autosave landed
    expect((p as any).unsyncedEdits.get(claimKey(p, "Notes/n.md")).onDisk).toBe(true); // no longer expirable
    p.onunload();
  });

  // THE STUCK GLYPH (owner report 2026-09-16): a path event is DROPPED while disconnected, and a failed
  // pass deliberately does not settle. Recovery is a reconcileAll, which never called onPathSettled — so
  // the claim outlived the sync and, once idle again, raised a permanent "Syncing…" over a synced vault.
  it("a whole-vault pass SETTLES claims it visited (no permanently stuck syncing)", async () => {
    const { p } = await bootPlugin();
    (p as any).unsyncedEdits.set(claimKey(p, "Notes/dropped-while-offline.md"), { at: Date.now() - 5_000, onDisk: true });
    (p as any).renderLight();                              // the claim survived a drop/failure; paint it
    expect(p.statusText()).toBe("syncing");
    (p as any).settleUnsyncedBefore(Date.now());           // what a mode==="full" pass calls on success
    expect((p as any).unsyncedEdits.size).toBe(0);
    afterHold(p);
    expect(p.statusText()).toBe("idle");
    p.onunload();
  });

  it("a claim made DURING a pass survives it (the scan may have listed the file first)", async () => {
    const { p } = await bootPlugin();
    const passStart = Date.now() - 1_000;
    (p as any).unsyncedEdits.set(claimKey(p, "Notes/edited-mid-pass.md"), { at: Date.now(), onDisk: true });
    (p as any).settleUnsyncedBefore(passStart);
    expect((p as any).unsyncedEdits.size).toBe(1);
    p.onunload();
  });

  // The two surfaces are one state: the card renders what the light paints, so a minimum-show hold cannot
  // leave the glyph on "Syncing…" while the settings pane says "Fully synced".
  it("the settings card renders the DISPLAYED state, so it cannot disagree with the glyph mid-hold", async () => {
    const { p } = await bootPlugin();
    (p as any).engine.beginReconcile();
    (p as any).notePathWork(true);
    expect(p.statusText()).toBe("syncing");
    (p as any).notePathWork(false);                        // transfer done, but the hold still paints yellow
    expect((p as any).lightDisplay.shown).toBe("syncing");
    expect(p.statusText()).toBe("syncing");                // the card follows the paint, not a live recompute
    p.onunload();
  });

  it("a keystroke while the link is DOWN does not claim syncing (the down link is the truer state)", async () => {
    const { p, api, fire } = await bootPlugin();
    api.__failChanges(true);
    api.__poke(); await flush();
    expect((p as any).engine.getState()).toBe("disconnected");
    fire("editor-change", {}, { file: { path: "Notes/n.md" } });
    expect(p.statusText()).not.toBe("syncing");
    p.onunload();
  });

  // OWNER, 2026-09-18: repeated "too large to sync" toasts on mobile, wanted gone by default. The skip is
  // a standing condition — the same file trips the cap on every pass — so the LOG always records it and the
  // toast is policy: never (default) / once per file per session / always.
  it("a size skip is LOGGED but does not toast by default", async () => {
    const { p } = await bootPlugin();
    __notices.length = 0;
    (p as any).deps().onSkip("Big/video.mp4", 250 * 1024 * 1024);
    (p as any).deps().onSkip("Big/video.mp4", 250 * 1024 * 1024);
    expect(__notices).toEqual([]);                                  // silent by default…
    expect(p.getLogText()).toContain("Big/video.mp4");              // …but never hidden
    p.onunload();
  });

  it("'once' toasts the first skip of a file only; 'always' toasts every time", async () => {
    const { p } = await bootPlugin(true, { settings: { sizeSkipNotice: "once" } });
    __notices.length = 0;
    (p as any).deps().onSkip("Big/a.mp4", 250 * 1024 * 1024);
    (p as any).deps().onSkip("Big/a.mp4", 250 * 1024 * 1024);
    expect(__notices.length).toBe(1);                               // once per file, not per pass
    (p as any).deps().onSkip("Big/b.mp4", 250 * 1024 * 1024);
    expect(__notices.length).toBe(2);                               // a DIFFERENT file is its own first time
    p.onunload();

    const { p: loud } = await bootPlugin(true, { settings: { sizeSkipNotice: "always" } });
    __notices.length = 0;
    (loud as any).deps().onSkip("Big/a.mp4", 250 * 1024 * 1024);
    (loud as any).deps().onSkip("Big/a.mp4", 250 * 1024 * 1024);
    expect(__notices.length).toBe(2);
    loud.onunload();
  });

  // CRITIQUE F1 (HIGH, state-machine lens): the minimum-show hold gates every resting repaint, and its only
  // release was a window.setTimeout — which Obsidian mobile PAUSES while backgrounded (the same mechanism
  // this file already covers for the backoff timer above). Background the app within the hold and the light
  // latched on "Syncing…" over a fully-synced vault. Two independent releases now exist: the wall clock on
  // the next dispatch, and an explicit release on resume.
  it("a hold whose timer was frozen by a background suspend is RELEASED on resume (no latched yellow)", async () => {
    const { p } = await bootPlugin();
    (p as any).engine.beginReconcile();
    (p as any).notePathWork(true);                       // a save starts → yellow, hold armed
    expect((p as any).lightDisplay.held).toBe(true);
    (p as any).notePathWork(false);                      // the save lands while backgrounded…
    expect((p as any).lightDisplay.shown).toBe("syncing"); // …still yellow (deferred behind the hold)
    (p as any).onResume();                                // foreground again; the frozen timer never fired
    await flush();
    expect((p as any).lightDisplay.held).toBe(false);     // hold released, not waiting on a dead timer
    expect((p as any).lightDisplay.shown).not.toBe("syncing");
    p.onunload();
  });

  it("the wall clock releases the hold even if the timer never fires", async () => {
    const { p } = await bootPlugin();
    (p as any).engine.beginReconcile();
    (p as any).notePathWork(true);
    (p as any).heldSince = Date.now() - 60_000;           // pretend the hold was armed a minute ago
    (p as any).notePathWork(false);                       // any later dispatch must notice the clock
    expect((p as any).lightDisplay.held).toBe(false);
    expect((p as any).lightDisplay.shown).not.toBe("syncing");
    p.onunload();
  });

  // CRITIQUE F4 (UX-honesty lens): a down mount was only escalated over a RESTING primary, so each autosave
  // made the red alert-triangle flash to the yellow spinner and back — motion-as-state.
  it("an unhealthy mount still outranks a local save in the indicator", async () => {
    const { p } = await bootPlugin();
    (p as any).mountStatusSummary = () => ({ health: "error", reason: "a mount failed" });
    (p as any).engine.beginReconcile();
    (p as any).notePathWork(true);
    expect((p as any).lightPhase()).toBe("blocked");       // the mount problem, not "Syncing…"
    p.onunload();
  });

  it("a SUPERSEDED WS socket's late open/error does NOT disturb the current live socket (issueWsSupersededOpenError)", async () => {
    const { p, api } = await bootPlugin();
    const ws1 = api.__wsSockets[0];
    ws1.__fire("open");                                   // ws1 opens → transport live
    expect(p.realtimeConnected).toBe(true);
    (p as any).spinUpWs();                                 // supersede: this.ws is now ws2 (ws1 closed + orphaned)
    const ws2 = api.__wsSockets[api.__wsSockets.length - 1];
    expect(ws2).not.toBe(ws1);
    ws2.__fire("open");                                    // ws2 opens → still live
    expect(p.realtimeConnected).toBe(true);
    // A LATE error from the SUPERSEDED ws1 (racing the abort) must be IGNORED — it must NOT degrade the
    // current live ws2 (which would give a false "Synced (polling)" + pin the poll to 4s). Fail-first:
    // without the this.ws!==ws guard on the error handler, this flips realtimeConnected to false.
    ws1.__fire("error");
    expect(p.realtimeConnected).toBe(true);
    ws1.__fire("open");                                    // a late open from the superseded socket is likewise ignored
    expect(p.realtimeConnected).toBe(true);
    p.onunload();
  });

  it("unconfigured onload does NOT connect (routes to setup)", async () => {
    const { p, api } = await bootPlugin(false);
    expect(api.__calls.status?.length ?? 0).toBe(0);
    expect(p.statusText()).toBe("off");
    p.onunload();
  });

  it("plugin autopilot: auto-syncs YOUR OWN new plugins (local + own-server), GATES a peer's for approval", async () => {
    const { p, api } = await bootPlugin(true, { settings: { autoSyncNewPlugins: true, configSync: { enabled: true, community: true, pluginAllow: [] } } });
    const anyp = p as any;
    // A plugin installed HERE, and two on the server: one YOU added (author "u" = this account), one a PEER added.
    (p.app as any).plugins = { manifests: { localplug: { id: "localplug" } }, plugins: {} };
    anyp.serverPluginIds = new Set(["mineplug", "peerplug"]);
    anyp.serverPluginAuthors = new Map([["mineplug", "u"], ["peerplug", "alice"]]); // main.js committer per plugin (from the manifest)
    anyp.vaultIsPrivate = false; // shared vault → the author decides own-vs-peer
    await anyp.runPluginAutopilot();
    const allow = p.settings.configSync.pluginAllow;
    expect(allow).toContain("localplug"); // installed here → auto-uploaded
    expect(allow).toContain("mineplug");  // your own server plugin → auto-adopted
    expect(allow).not.toContain("peerplug"); // a peer's → NOT adopted; awaits approval
    expect(anyp.getPendingPeerPlugins()).toEqual([{ id: "peerplug", author: "alice" }]);
    p.onunload();
  });

  it("plugin autopilot: a CAPITALIZED username still matches its own (server-lowercased) plugin author (issueUsernameNotCanonicalized)", async () => {
    const { p } = await bootPlugin(true, { settings: { autoSyncNewPlugins: true, configSync: { enabled: true, community: true, pluginAllow: [] } } });
    const anyp = p as any;
    p.settings.username = "Alice";                 // as-typed (capitalized)
    (p.app as any).plugins = { manifests: {}, plugins: {} };
    anyp.serverPluginIds = new Set(["mineplug", "peerplug"]);
    anyp.serverPluginAuthors = new Map([["mineplug", "alice"], ["peerplug", "bob"]]); // server authors are lowercase
    anyp.vaultIsPrivate = false;
    await anyp.runPluginAutopilot();
    const allow = p.settings.configSync.pluginAllow;
    expect(allow).toContain("mineplug");           // "alice" === isOwnAccount("Alice") → adopted (was gated before the fix)
    expect(allow).not.toContain("peerplug");       // a real peer is still gated
    p.onunload();
  });

  it("plugin autopilot is a NO-OP when the setting is off (nothing auto-synced)", async () => {
    const { p } = await bootPlugin(true, { settings: { autoSyncNewPlugins: false, configSync: { enabled: true, community: true, pluginAllow: [] } } });
    const anyp = p as any;
    (p.app as any).plugins = { manifests: { localplug: { id: "localplug" } }, plugins: {} };
    anyp.serverPluginIds = new Set(["mineplug"]);
    await anyp.runPluginAutopilot();
    expect(p.settings.configSync.pluginAllow).toEqual([]); // opt-in: off → untouched
    p.onunload();
  });

  it("plugin autopilot respects an un-tick — a manually-removed plugin is NOT re-added on the next pass", async () => {
    const { p } = await bootPlugin(true, { settings: { autoSyncNewPlugins: true, configSync: { enabled: true, community: true, pluginAllow: [] } } });
    const anyp = p as any;
    (p.app as any).plugins = { manifests: { localplug: { id: "localplug" } }, plugins: {} };
    anyp.serverPluginIds = new Set();
    await anyp.runPluginAutopilot();
    expect(p.settings.configSync.pluginAllow).toContain("localplug"); // NEW → auto-added
    p.settings.configSync.pluginAllow = []; // user un-ticks it
    await anyp.runPluginAutopilot();
    expect(p.settings.configSync.pluginAllow).not.toContain("localplug"); // seen → NOT re-added (manual choice wins)
    p.onunload();
  });

  it("statusDisplay gives actionable status — a PURE projection of Phase (no setting/flag can latch a label)", async () => {
    const { p } = await bootPlugin();
    (p as any).syncPending = 3;
    expect(p.statusDisplay("syncing")).toEqual({ label: "Syncing…", detail: "3 pending" });
    // A syncing phase with nothing pending is a CHECK, not a state (issueStatusLightFlicker): no
    // "checking for changes" detail — and the light never even paints it (effectivePhase collapses it to idle).
    (p as any).syncPending = 0;
    expect(p.statusDisplay("syncing")).toEqual({ label: "Syncing…", detail: "" });
    (p as any).transport = "live"; // realtimeConnected is now a computed getter (transport === "live")
    expect(p.statusDisplay("idle").label).toBe("Fully synced");
    (p as any).transport = "offline";
    expect(p.statusDisplay("idle").label).toBe("Synced (polling)");
    // Read-only vault: idle must NOT read a plain green "Fully synced" (edits there never upload).
    (p as any).settings.vaultReadOnly = true;
    expect(p.statusDisplay("idle")).toEqual({ label: "Synced (read-only)", detail: "your edits stay on this device" });
    (p as any).settings.vaultReadOnly = false;
    // PURE PROJECTION (field bug 2026-08-02): a persisted pendingSwitch (a SETTING) must NOT change the
    // label — a switch is transient and shows as the normal syncing/idle projection, so it can't latch a
    // stale "Switching vault… applying your choice" while actually synced.
    (p as any).settings.pendingSwitch = "download";
    (p as any).syncPending = 2;
    expect(p.statusDisplay("syncing")).toEqual({ label: "Syncing…", detail: "2 pending" }); // NOT "Switching vault…"
    expect(p.statusDisplay("idle").label).toBe("Synced (polling)");                          // NOT "Switching vault…"
    (p as any).settings.pendingSwitch = undefined;
    p.onunload();
  });

  it("surfaces the live connect sub-phase as the 'Connecting…' detail, cleared after connect (L-5)", async () => {
    const { p } = await bootPlugin();
    // A COMPLETED connect leaves no stale stage → no detail latches under "Connecting…".
    expect(p.statusDisplay("connecting")).toEqual({ label: "Connecting…", detail: "" });
    // MID-connect the live sub-phase shows as the DETAIL; the label stays the pure FSM projection.
    (p as any).connectStage = "fetching changes from the server";
    expect(p.statusDisplay("connecting")).toEqual({ label: "Connecting…", detail: "fetching changes from the server" });
    p.onunload();
  });

  it("a config-related UI event (css-change) triggers a config scan — event-driven, not just polled", async () => {
    const { p, fire, api } = await bootPlugin(true, { settings: { configSync: { enabled: true } } });
    const before = api.__calls.changes?.length ?? 0;
    fire("css-change");   // theme/snippet/appearance edit proxy; first event schedules with ~0 delay
    await flush();
    expect(api.__calls.changes?.length ?? 0).toBeGreaterThan(before); // a reconcile (config scan) fired on the event
    p.onunload();
  });

  it("a config UI event does NOTHING when config sync is OFF (no needless scans)", async () => {
    const { p, fire, api } = await bootPlugin(); // configSync default OFF
    const before = api.__calls.changes?.length ?? 0;
    fire("layout-change");
    await flush();
    expect(api.__calls.changes?.length ?? 0).toBe(before); // gated on configSync.enabled
    p.onunload();
  });

  it("a local file modify → reconcilePath for that path (fileMeta probed)", async () => {
    const { p, fire, api } = await bootPlugin();
    const f = new TFile(); f.path = "note.md"; f.stat = { size: 3, mtime: 0, ctime: 0 };
    fire("modify", f);
    await flush();
    expect(api.__calls.fileMeta?.some((c) => c[0] === "note.md")).toBe(true);
    p.onunload();
  });

  // mountNudgeHardening F4: a user edit UNDER a live mount folder forces that mount's scope to run a full
  // local-scanning pass NOW (scope.forceFull) instead of waiting for the ~60s poll — the push-back nudge.
  // Drives the REAL onLocalEvent → nudgeMountForLocalPath wiring over the plugin (no live source transport
  // needed: a minimal fake scope stands in, and reconcileMounts is stubbed so nothing tries to run it).
  it("a local edit under a mount forces that mount's scope full (push nudge); an echo or an outside path does NOT", async () => {
    const { p, fire } = await bootPlugin();
    const anyp = p as any;
    const mount = { source: { owner: "will", vaultId: "asi", sourcePath: "" }, mountPoint: "Work/ASI", direction: "sync" };
    p.settings.mounts = [mount as any];
    const key = mountKeyOf(mount as any);
    const scope: any = { runtime: { key, mount }, state: "idle", fails: 0, forceFull: false };
    anyp.mountScopes = [scope];
    anyp.reconcileMounts = () => {}; // don't actually run the fake scope
    const edit = (path: string) => { const f = new TFile(); f.path = path; f.stat = { size: 1, mtime: 0, ctime: 0 }; fire("modify", f); };

    edit("Inbox/out.md");                 // outside every mount → primary owns it
    expect(scope.forceFull).toBe(false);
    edit("Work/ASI/note.md");             // a user edit under the mount → nudge
    expect(scope.forceFull).toBe(true);

    scope.forceFull = false;
    anyp.recentSelfWrites.set("Work/ASI/pulled.md", Date.now()); // mark as our own pull-write
    edit("Work/ASI/pulled.md");           // the echo of our write → NOT a user edit → no nudge
    expect(scope.forceFull).toBe(false);
    p.onunload();
  });

  // mountNudgeHardening F7: activeMounts() is memoized (it runs on every file event) and self-invalidates when
  // the mount set changes — the same result identity on repeat, a fresh compute after an edit.
  it("activeMounts() memoizes and invalidates on a mount-set change (F7)", async () => {
    const { p } = await bootPlugin();
    p.settings.mounts = [{ source: { owner: "will", vaultId: "asi", sourcePath: "" }, mountPoint: "Work/ASI", direction: "sync" } as any];
    const a = p.activeMounts();
    expect(a).toHaveLength(1);
    expect(p.activeMounts()).toBe(a);               // cache hit → same array reference (no recompute)
    p.settings.mounts = [...p.settings.mounts, { source: { owner: "will", vaultId: "asi", sourcePath: "Refs" }, mountPoint: "Docs", direction: "pull" } as any];
    const b = p.activeMounts();
    expect(b).not.toBe(a);                           // set changed → recomputed
    expect(b).toHaveLength(2);
    p.onunload();
  });

  // mountBaseFreshness R8-F4 (in-session): when the primary is ON a mount's source, that mount is self-
  // referentially dormant while the primary rewrites the same local folder → its persisted base goes stale.
  // The CENTRAL drop lives in rebuildMountScopes (reached by EVERY repoint via reconnect — switchToVault, the
  // setup wizard's direct-sets, a redeem — closing the F1 missed-cases + the F2 write-back race the critique
  // found). It drops only the self-ref mount's base and leaves unrelated mounts' bases intact.
  it("mountBaseFreshness: rebuildMountScopes drops the stale base of a mount whose source IS the primary; others untouched (R8-F4)", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    anyp.mountIo = {};                // skip buildMountIo (needs a real adapter)
    anyp.buildMountApi = () => null;  // don't build/poll real source transports in the test
    p.settings.vaultId = "shared-src"; p.settings.vaultOwner = undefined; // primary IS src's source
    const src = { source: { owner: "", vaultId: "shared-src", sourcePath: "" }, mountPoint: "Work/ASI", direction: "sync" };
    const other = { source: { owner: "", vaultId: "other-src", sourcePath: "" }, mountPoint: "Docs", direction: "pull" };
    p.settings.mounts = [src as any, other as any];
    const kSrc = mountKeyOf(src as any), kOther = mountKeyOf(other as any);
    anyp.mountStateStore[kSrc] = { base: { "a.md": { hash: "h", text: "", normHash: "n", size: 1, mtime: 1 } }, version: 3 };
    anyp.mountStateStore[kOther] = { base: { "b.md": { hash: "h2", text: "", normHash: "n2", size: 1, mtime: 1 } }, version: 2 };
    anyp.rebuildMountScopes();        // the central drop — reached by every repoint via reconnect
    expect(anyp.mountStateStore[kSrc]).toBeUndefined();  // self-ref → stale base dropped → reactivation re-first-contacts
    expect(anyp.mountStateStore[kOther]).toBeDefined();  // an unrelated mount is untouched
    p.onunload();
  });

  // mountBaseFreshness R8-F4 (cross-session): booting ALREADY ON a mount's source (switched onto it a prior
  // session, reopened here) must likewise drop that mount's stale persisted base at load.
  it("mountBaseFreshness: loading already on a mount's source drops that mount's stale base (cross-session)", async () => {
    const mount = { source: { owner: "", vaultId: "shared-src", sourcePath: "" }, mountPoint: "Work/ASI", direction: "sync" };
    const key = mountKeyOf(mount as any);
    const { p } = await bootPlugin(true, {
      settings: { vaultId: "shared-src", mounts: [mount] },
      preOnload: (pp) => { (pp as any)._data.mountState = { [key]: { base: { "a.md": { hash: "h", text: "", normHash: "n", size: 1, mtime: 1 } }, version: 5 } }; },
    });
    expect((p as any).mountStateStore[key]).toBeUndefined(); // dropped at load (we're on its source) → clean reactivation later
    p.onunload();
  });

  // mountLiveSubscription: each active mount gets its own live WS to its source vault so a source change syncs
  // promptly (not just on the ~60s poll). The subscription set is idempotent, pokes a mount reconcile on a
  // source change, and closes sockets for mounts that leave the active set. The server already authorizes a
  // shared-source Read subscription, so this is client-only.
  const liveMount = { source: { owner: "alice", vaultId: "shared", sourcePath: "" }, mountPoint: "Work/ASI", direction: "sync" };
  const liveScope = (p: any) => { const key = mountKeyOf(liveMount as any); (p as any).mountScopes = [{ runtime: { key, mount: liveMount }, state: "live", fails: 0 }]; return key; };

  it("mountLiveSubscription: opens a WS per HEALTHY active mount, pokes reconcile on a source change, closes on removal", async () => {
    const { p } = await bootPlugin();                 // connects → engine 'idle' → primaryLinkUp() true
    const anyp = p as any;
    const key = liveScope(p);
    let onChanged: (() => void) | null = null;
    let closed = false;
    const fakeWs: any = { addEventListener() {}, close() { closed = true; } };
    const connectWsCalls: Array<() => void> = [];
    anyp.buildMountApi = () => ({ connectWs: (cb: () => void) => { connectWsCalls.push(cb); onChanged = cb; return fakeWs; } });
    let reconcileMountsCalls = 0;
    anyp.reconcileMounts = async () => { reconcileMountsCalls++; };
    anyp.MOUNT_POKE_COALESCE_MS = 0;                  // fire the coalesced poke on the next tick (no debounce wait)

    anyp.syncMountSubscriptions([liveMount]);
    expect(connectWsCalls.length).toBe(1);            // one WS opened for the healthy active mount
    expect(anyp.mountSockets.get(key)).toBe(fakeWs);

    anyp.syncMountSubscriptions([liveMount]);         // idempotent — already subscribed → no second socket
    expect(connectWsCalls.length).toBe(1);

    onChanged!(); onChanged!(); onChanged!();          // a BURST of source-change notifications…
    await flush();
    expect(reconcileMountsCalls).toBe(1);             // …COALESCED into ONE reconcile pass (bulk-delete confirmation intact)

    anyp.syncMountSubscriptions([]);                  // the mount left the active set (removed/dormant)
    expect(closed).toBe(true);                        // its WS is closed…
    expect(anyp.mountSockets.has(key)).toBe(false);   // …and forgotten (reopens if it returns)
    p.onunload();
  });

  it("mountSourceReadOnly: own→writable, shared-readWrite→writable, shared-read/unknown→read-only (fail closed) (issueMountReadOnlyRailDirectionKeyed)", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    anyp.sourceGrants = new Map([["alice/rw", "readWrite"], ["bob/ro", "read"]]);
    expect(anyp.mountSourceReadOnly({ source: { owner: "", vaultId: "mine" } })).toBe(false);       // own vault → always writable
    expect(anyp.mountSourceReadOnly({ source: { owner: "alice", vaultId: "rw" } })).toBe(false);     // shared, readWrite grant → writable
    expect(anyp.mountSourceReadOnly({ source: { owner: "bob", vaultId: "ro" } })).toBe(true);        // shared, read grant → read-only
    expect(anyp.mountSourceReadOnly({ source: { owner: "carol", vaultId: "x" } })).toBe(true);       // unknown grant → read-only (fail closed)
    p.onunload();
  });

  it("noteDeclined: ONE notice per distinct declined PLUGIN SET — a different file subset of the same plugins doesn't re-log (owner: 'just one')", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    anyp.logs.length = 0;
    const declinedLines = () => (anyp.logs as string[]).filter((l) => /synced to this device/.test(l));
    anyp.noteDeclined([".obsidian/plugins/a/main.js", ".obsidian/plugins/b/main.js"]); // plugins {a,b}
    expect(declinedLines().length).toBe(1);
    expect(declinedLines()[0]).toMatch(/2 community plugins/);
    expect(declinedLines()[0]).not.toMatch(/main\.js/); // a COUNT, not the file/plugin list
    // Same plugin set, DIFFERENT files (what a later pass reports) → NO new log (deduped on the plugin set).
    anyp.noteDeclined([".obsidian/plugins/a/styles.css", ".obsidian/plugins/b/data.json"]);
    expect(declinedLines().length).toBe(1);
    // The set CHANGES (b enabled → only {a}) → one new log.
    anyp.noteDeclined([".obsidian/plugins/a/main.js"]);
    expect(declinedLines().length).toBe(2);
    expect(declinedLines()[1]).toMatch(/1 community plugin\b/);
    p.onunload();
  });

  it("clearHeldPaths subtracts ONLY the applied paths — a held path a reconcile added mid-resolve survives (concurrency critique)", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    const m = new Map<string, string[]>([["primary", ["A", "B"]]]); // B was added by a reconcile while the resolver's task was queued
    anyp.clearHeldPaths(m, "primary", ["A"]);   // the resolver applied only A
    expect(m.get("primary")).toEqual(["B"]);    // B survives (would be WIPED by a blanket delete(scope))
    anyp.clearHeldPaths(m, "primary", ["B"]);   // now B resolved too
    expect(m.has("primary")).toBe(false);       // empty → scope entry removed
    p.onunload();
  });

  it("runMountExclusive serializes overlapping mount work — a held-review resolver can't interleave with an in-flight pass (issueMountHeldResolverSerialization)", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    const order: string[] = [];
    let releaseA!: () => void;
    const aGate = new Promise<void>((r) => { releaseA = r; });
    const slow = async () => { order.push("A-start"); await aGate; order.push("A-end"); };
    const fast = async () => { order.push("B-run"); };
    const pa = anyp.runMountExclusive(slow);
    const pb = anyp.runMountExclusive(fast);
    for (let i = 0; i < 6; i++) await Promise.resolve(); // flush microtasks so A starts + reaches its gate
    expect(order).toEqual(["A-start"]); // A started + gated; B is BLOCKED behind A (no interleave)
    releaseA();
    await Promise.all([pa, pb]);
    expect(order).toEqual(["A-start", "A-end", "B-run"]); // B ran strictly after A finished
    p.onunload();
  });

  it("mountLiveSubscription: mount sockets are periodically RECYCLED so a zombie half-open recovers (issueMountHalfOpenSocketLiveness)", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    const key = liveScope(p);
    const opened: any[] = []; let closed = 0;
    anyp.buildMountApi = () => ({ connectWs: () => { const ws = { addEventListener() {}, close() { closed++; } }; opened.push(ws); return ws; } });
    anyp.reconcileMounts = async () => {};

    anyp.syncMountSubscriptions([liveMount]);   // opens socket #1; seeds the recycle clock (no churn at t0)
    expect(opened.length).toBe(1);
    anyp.syncMountSubscriptions([liveMount]);   // within the interval → no recycle, no new socket
    expect(opened.length).toBe(1);
    anyp.lastMountSocketRecycleAt = Date.now() - anyp.MOUNT_SOCKET_RECYCLE_MS - 1; // a full interval has passed
    anyp.syncMountSubscriptions([liveMount]);   // → recycle: close #1, reopen as #2
    expect(closed).toBe(1);
    expect(opened.length).toBe(2);
    expect(anyp.mountSockets.get(key)).toBe(opened[1]);
    p.onunload();
  });

  it("mountLiveSubscription: removeMount closes the mount's WS immediately (no leak) (5-pass review)", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    const key = liveScope(p);
    p.settings.mounts = [liveMount as any];
    let closed = false;
    anyp.buildMountApi = () => ({ connectWs: () => ({ addEventListener() {}, close() { closed = true; } }) });
    anyp.syncMountSubscriptions([liveMount]);
    expect(anyp.mountSockets.has(key)).toBe(true);
    await p.removeMount(liveMount as any);
    expect(closed).toBe(true);                        // closed on removal, not left dangling until an unrelated pass
    expect(anyp.mountSockets.has(key)).toBe(false);
    p.onunload();
  });

  it("mountLiveSubscription: a dropped mount socket (close/error) reopens on the next subscription sync", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    const key = liveScope(p);
    const listeners: Record<string, Array<() => void>> = {};
    const mkWs = () => ({ addEventListener: (t: string, cb: () => void) => { (listeners[t] ??= []).push(cb); }, close() {}, __fire: (t: string) => (listeners[t] ?? []).forEach((cb) => cb()) });
    let ws: any;
    anyp.buildMountApi = () => ({ connectWs: () => { ws = mkWs(); return ws; } });
    anyp.reconcileMounts = async () => {};

    anyp.syncMountSubscriptions([liveMount]);
    const first = ws;
    expect(anyp.mountSockets.get(key)).toBe(first);
    first.__fire("close");                            // the source WS dropped
    expect(anyp.mountSockets.has(key)).toBe(false);   // forgotten so the next sync reopens it
    anyp.syncMountSubscriptions([liveMount]);         // next poll cycle
    expect(anyp.mountSockets.get(key)).toBe(ws);      // a FRESH socket opened
    expect(ws).not.toBe(first);
    p.onunload();
  });

  // Critique F1/F3/F4: a subscription is gated on the PRIMARY link being up, the scope being HEALTHY, and
  // buildMountApi not throwing — no source WS opened (or held) otherwise.
  it("mountLiveSubscription: no socket when the primary link is DOWN, the scope is UNHEALTHY, or buildMountApi throws", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    const key = liveScope(p);
    let opens = 0;
    anyp.buildMountApi = () => ({ connectWs: () => { opens++; return { addEventListener() {}, close() {} }; } });
    anyp.reconcileMounts = async () => {};

    const realGetState = anyp.engine.getState.bind(anyp.engine); // post-boot: 'idle'
    // F1: primary link down (engine 'disconnected') → no socket even with a healthy scope.
    anyp.engine.getState = () => "disconnected";
    anyp.syncMountSubscriptions([liveMount]);
    expect(opens).toBe(0);
    expect(anyp.mountSockets.size).toBe(0);

    // Bring the link back (idle) but make the scope UNHEALTHY (offline) → still no socket (F3).
    anyp.engine.getState = realGetState;
    anyp.mountScopes = [{ runtime: { key, mount: liveMount }, state: "offline", fails: 1 }];
    anyp.syncMountSubscriptions([liveMount]);
    expect(opens).toBe(0);

    // Healthy scope + link up but buildMountApi THROWS (insecure remote) → caught, no crash, no socket (F4).
    liveScope(p);
    anyp.buildMountApi = () => { throw new Error("insecure remote"); };
    expect(() => anyp.syncMountSubscriptions([liveMount])).not.toThrow();
    expect(anyp.mountSockets.size).toBe(0);
    p.onunload();
  });

  it("a WS poke → a fresh reconcileAll (changes re-queried)", async () => {
    const { p, api } = await bootPlugin();
    const before = api.__calls.changes?.length ?? 0;
    api.__poke();       // simulate a server change notification
    await flush();
    expect((api.__calls.changes?.length ?? 0)).toBeGreaterThan(before);
    p.onunload();
  });

  it("D0019: a server history_floor advance is detected → full reconcile + the per-vault floor persists", async () => {
    const { p, api } = await bootPlugin();
    const changes0 = () => (api.__calls.changes ?? []).filter((c) => c[0] === 0).length;
    // First poke establishes the baseline floor (1) — stored, but NOT a reset (no prior floor).
    api.__setChanges({ version: 5, upserts: [], deletes: [], history_floor: 1 });
    api.__poke(); await flush();
    expect(p.settings.historyFloors?.["/default"]).toBe(1);
    // Now the server's deletion history was reset (floor 1 → 50, e.g. a corrupt-index reindex).
    const before0 = changes0();
    api.__setChanges({ version: 50, upserts: [], deletes: [], history_floor: 50 });
    api.__poke(); await flush();
    // Detected as a reset → routed to the FULL reconcile (which re-queries changes(0)), and the new
    // floor is persisted so it isn't re-flagged next poll.
    expect(changes0()).toBeGreaterThan(before0);
    expect(p.settings.historyFloors?.["/default"]).toBe(50);
    p.onunload();
  });

  it("orchestration: a raw config event syncs an in-scope path via the live pipeline, never the plugin's own folder", async () => {
    // Exercises the imperative raw-event config pipeline end to end (issueOrchestrationUntested):
    // raw event → security filter (scope + self-folder) → debounce/coalesce → engine → reconcilePath.
    const { p, fire, api } = await bootPlugin(true, { settings: { configSync: { enabled: true } } });
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    fire("raw", ".obsidian/app.json");                                  // in-scope core config → should sync
    fire("raw", ".obsidian/plugins/obsidian-selfsync/data.json");       // OUR OWN plugin folder → must be filtered (credentials never leave)
    await wait(700); await flush();                                     // > RAW_DEBOUNCE_MS (600ms)
    const probed = (api.__calls.fileMeta ?? []).map((c) => c[0] as string);
    expect(probed).toContain(".obsidian/app.json");                     // the live pipeline reconciled it
    expect(probed.some((x) => x.includes("obsidian-selfsync"))).toBe(false); // self-folder never synced (SEC)
    p.onunload();
  });

  it("D0021: a vault-gone 404 on the status probe → blocked + isVaultGone (re-create-from-device prompt)", async () => {
    // The synced vault was deleted server-side: the connect health probe (vault-scope status) 404s. The
    // connection FSM classifies it vaultGone → a BLOCKED link (not a tight retry), and the plugin flags
    // vaultGone (read from the LinkState) so settings can offer 'Re-create this vault from this device'.
    const { p } = await bootPlugin(true, { preOnload: (pp) => pp.api_.__failStatus404() });
    expect(p.statusText()).toBe("blocked");
    expect(p.isVaultGone()).toBe(true);
    p.onunload();
  });

  it("a generic reconcile failure drives the engine to a retrying link (transient)", async () => {
    const { p, api } = await bootPlugin();
    api.__failChanges(true);
    api.__poke();       // triggers reconcileAll → changes() throws (a plain error → transient → retrying)
    await flush();
    expect(p.statusText()).toBe("retrying");
    p.onunload();
  });

  it("P2: applying a config-sync change kicks an immediate reconcile (not a ~2-min wait)", async () => {
    // The bug was that a config toggle only persisted, so it looked inert until the next config-scan
    // tick. applyConfigSyncChange() must force a scan NOW: a reconcile (changes()) runs right away.
    const { p, api } = await bootPlugin(true, { settings: { configSync: { enabled: true } } });
    const before = api.__calls.changes?.length ?? 0;
    p.settings.configSync.core = true;      // as flipping a category toggle would
    await p.applyConfigSyncChange();
    await flush();
    expect(api.__calls.changes?.length ?? 0).toBeGreaterThan(before);
    p.onunload();
  });

  it("unload projects the light off", async () => {
    const { p } = await bootPlugin();
    p.onunload();
    expect(p.statusText()).toBe("off");
  });

  it("REFUSES to sync on a BREAKING wire-signature mismatch (blocked, specific reason, never reconciles)", async () => {
    // D0042: the server's wire signature drops an endpoint the client requires → the directional diff finds a
    // BREAKING delta → doConnect throws BEFORE reconciling (no changes() call); the FSM classifies it
    // versionMismatch → a BLOCKED link (awaits an update, not a tight retry) with a SPECIFIC actionable reason.
    const breaking: Signature = JSON.parse(JSON.stringify(EMBEDDED_SIGNATURE));
    breaking.endpoints = breaking.endpoints.filter((e) => e !== "GET /api/v/:vault/status");
    const { p, api } = await bootPlugin(true, {
      preOnload: (tp) => { tp.api_.__setSchema(breaking); tp.api_.__setSchemaHash("sha256:breaking"); },
    });
    expect(p.statusText()).toBe("blocked");
    expect(api.__calls.changes?.length ?? 0).toBe(0); // never touched the vault data
    expect(p.getLastIssue()).toMatch(/incompatible|no longer exposes/i);
    p.onunload();
  });

  it("REFUSES to sync (fail CLOSED) against a server that advertises NO wire signature (too old)", async () => {
    // An older server sends no schemaHash → the client can't confirm compatibility → refuse, don't sync.
    const { p, api } = await bootPlugin(true, { preOnload: (tp) => tp.api_.__setSchemaHash(undefined) });
    expect(p.statusText()).toBe("blocked");
    expect(api.__calls.changes?.length ?? 0).toBe(0);
    expect(p.getLastIssue()).toMatch(/signature|update your server/i);
    p.onunload();
  });

  it("REFUSES when /schema's self-declared hash doesn't match the /status hash (F1 stale-cache skew)", async () => {
    // /status advertises the fresh hash; a cached/stale /schema declares a DIFFERENT hash → the client must
    // not trust (and diff) a signature the server isn't really running → refuse, never a false-compatible.
    const { p, api } = await bootPlugin(true, { preOnload: (tp) => tp.api_.__setSchemaBodyHash("sha256:stale-cached") });
    expect(p.statusText()).toBe("blocked");
    expect(api.__calls.changes?.length ?? 0).toBe(0);
    expect(p.getLastIssue()).toMatch(/verify|mid-upgrade|cache/i);
    p.onunload();
  });

  it("a stored token rejected with 401 on connect → re-logs in ONCE and connects", async () => {
    // Seed a stored token so acquireToken uses it optimistically (no probe); the first status()
    // 401s, so doConnect clears it, re-logins, and the retried status() succeeds → idle.
    const { p, api } = await bootPlugin(true, {
      settings: { authToken: "stale" },
      preOnload: (tp) => tp.api_.__failStatusAuth(1),
    });
    expect(p.loginCount).toBe(1);              // reactively re-logged in exactly once
    expect(api.__calls.status?.length).toBe(2); // failed once, retried once
    expect(p.statusText()).toBe("idle");
    p.onunload();
  });
});

// The modal ACTION bodies were previously exercised only against vi.fn() spies (the DOM tests assert
// "the button calls X(args)"; they never ran X). These drive the REAL main.ts methods over the
// in-memory io + spy api, so the actual promote/remove/switch/adjudicate logic is covered.
// statusLightSelfExplaining (st006 / us008-us010, owner 2026-10-30): "the glyph is [...] always yellow ...
// can we differentiate whether it's accurate or whether it's wrong?" A claim-raised "Syncing…" painted a
// bare label with an empty detail, logged nothing at info, and the pass log called the device's OWN echoed
// saves a "remote change". None of that let the owner, or the investigation, name what held the light.
// Rule (st001/us001): honest or silent, never inaccurate. A yellow light must say WHICH edit holds it.
describe("status light self-explaining — a yellow light names its holder (statusLightSelfExplaining)", () => {
  it("a claim-raised Syncing… detail names the count and the claimed path; a bulk transfer still says N pending", async () => {
    const { p } = await bootPlugin();
    expect(p.statusDisplay("syncing").detail).toBe(""); // nothing claimed, nothing pending: silent is honest
    const f = new TFile(); f.path = "Notes/held.md"; (f as any).stat = { size: 3, mtime: 0 };
    (p as any).onLocalEvent(f);
    const d = p.statusDisplay("syncing");
    expect(d.label).toBe("Syncing…");
    expect(d.detail).toMatch(/^1 unsynced edit/);
    expect(d.detail).toContain("Notes/held.md");
    expect(d.detail).toMatch(/\(\d+s\)/); // and how long it has waited
    // A bulk transfer in flight keeps the established count, because that is the larger fact.
    (p as any).syncPending = 3;
    expect(p.statusDisplay("syncing").detail).toBe("3 pending");
    p.onunload();
  });

  it("a disk-backed claim that outlives the second stale bound is logged ONCE at warn with its path and age, at info level", async () => {
    const { p } = await bootPlugin();
    const log = (p as any).fileLog;
    expect(log).toBeDefined();
    const warns: string[] = [];
    const orig = log.warn.bind(log); log.warn = (m: string) => { warns.push(m); orig(m); };
    (p as any).unsyncedEdits.set(claimKey(p, "Notes/stale.md"), { at: Date.now() - 150_000, onDisk: true, path: "Notes/stale.md" });
    (p as any).renderLight();
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("Notes/stale.md");
    expect(warns[0]).toMatch(/15\ds/);
    (p as any).renderLight();
    (p as any).renderLight();
    expect(warns).toHaveLength(1);                         // once per claim, not once per repaint
    (p as any).notePathSettled("Notes/stale.md");
    (p as any).unsyncedEdits.set(claimKey(p, "Notes/stale.md"), { at: Date.now() - 150_000, onDisk: true, path: "Notes/stale.md" });
    (p as any).renderLight();
    expect(warns).toHaveLength(2);                         // a NEW claim on the same path warns again
    p.onunload();
  });

  // issue008: a claim no pass settles gets one settle try at the first bound, and is named only if it outlives a second.
  it("a standing disk claim is enqueued once at the first bound and warned about only after the second", async () => {
    const { p } = await bootPlugin();
    await flush();
    vi.useFakeTimers({ now: Date.now(), toFake: ["setTimeout", "clearTimeout", "Date"] });
    const w = (globalThis as any).window, real = { set: w.setTimeout, clear: w.clearTimeout };
    w.setTimeout = (f: () => void, ms: number) => globalThis.setTimeout(f, ms);
    w.clearTimeout = (id: any) => globalThis.clearTimeout(id);
    try {
      const a = p as any;
      const paths: string[] = [];
      // Swallow the path events: this is the claim that no pass settles.
      const orig = a.engine.enqueue.bind(a.engine);
      a.engine.enqueue = (e: any) => { if (e.kind === "path") paths.push(e.path); else orig(e); };
      a.engine.getState = () => "idle";
      const warns: string[] = [];
      a.fileLog.warn = (m: string) => { warns.push(m); };
      const standing = () => warns.filter((m) => m.includes("Notes/held.md"));
      a.noteLocalChange("Notes/held.md");
      await vi.advanceTimersByTimeAsync(59_000);
      expect(paths).toEqual([]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(paths).toEqual(["Notes/held.md"]);
      expect(standing()).toEqual([]);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(paths).toEqual(["Notes/held.md"]);   // one try, not one per tick
      expect(standing()).toHaveLength(1);         // and one line
      p.onunload();
    } finally { w.setTimeout = real.set; w.clearTimeout = real.clear; vi.useRealTimers(); }
  });

  it("a settle try clears a claim whose path event was dropped while the link was down", async () => {
    const { p } = await bootPlugin();
    await flush();
    const a = p as any;
    expect(a.engine.getState()).toBe("idle");
    const mk = () => ({ at: Date.now() - 61_000, onDisk: true, path: "Notes/dropped.md" });
    a.unsyncedEdits.set(claimKey(p, "Notes/dropped.md"), mk());
    const state = a.engine.getState;
    a.engine.getState = () => "disconnected";
    a.trySettleStandingClaims();
    expect([...a.unsyncedEdits.values()][0].triedAt).toBeUndefined(); // no try is spent on a down link
    a.engine.getState = state;
    a.trySettleStandingClaims();
    await flush(); await new Promise((r) => setTimeout(r, 50)); await flush();
    expect(a.unsyncedEdits.size).toBe(0);
    p.onunload();
  });

  it("a disk-backed claim arms a stale-check prompt, so an idle window still produces the warn; unload clears it", async () => {
    const { p } = await bootPlugin();
    expect((p as any).staleClaimPrompt).toBeUndefined();
    const f = new TFile(); f.path = "Notes/held.md"; (f as any).stat = { size: 3, mtime: 0 };
    (p as any).onLocalEvent(f);
    expect((p as any).staleClaimPrompt).toBeDefined();
    p.onunload();
    expect((p as any).staleClaimPrompt).toBeUndefined();
  });

  // st008 (owner, 2026-11-04): "selfsync keeps regurgitating the same 11 unsynced items over and over again".
  // Every one of the eleven was a FOLDER (.obsidian/plugins/<id>, .obsidian/themes/<name>). Measured in
  // e2e-obsidian/configclaim.pwspec.ts ARM B on Windows 11 / Obsidian 1.12: listing a synced folder whose
  // stored NTFS last-access time is more than an hour old makes Obsidian emit "raw" with the FOLDER path
  // (eight events for five listings), with no write anywhere. A folder is never a synced item, so the
  // claim it produced could not be settled by any pass, and the config scan re-lists every synced folder
  // every 30 s. The producer must ask what the path IS before recording that it changed.
  it("a raw event for a FOLDER records no claim and enqueues nothing; a raw event for a file still does", async () => {
    const { p, api } = await bootPlugin(true, { settings: { configSync: { enabled: true, core: false, hotkeys: false, appearance: false, snippets: false, community: true, pluginAllow: ["quickadd"] } } });
    (p as any).app.vault.adapter.stat = async (path: string) => path.endsWith(".json") ? { type: "file", size: 3, mtime: 0, ctime: 0 } : { type: "folder", size: 0, mtime: 0, ctime: 0 };
    const enqueued: string[] = [];
    const claimed: string[] = [];
    const engine = (p as any).engine;
    const origEnqueue = engine.enqueue.bind(engine);
    engine.enqueue = (ev: any) => { if (ev.kind === "path") enqueued.push(ev.path); return origEnqueue(ev); };
    const origNote = (p as any).noteLocalChange.bind(p);
    (p as any).noteLocalChange = (path: string, onDisk?: boolean) => { claimed.push(path); return origNote(path, onDisk); };
    (p as any).onRawConfigEvent(".obsidian/plugins/quickadd");
    await new Promise((r) => setTimeout(r, 700)); // past RAW_DEBOUNCE_MS
    await flush();
    expect(claimed).toEqual([]);
    expect(enqueued).toEqual([]);
    expect(p.statusText()).toBe("idle");
    // A FILE under the same folder still flows: claimed, then enqueued (the spy api settles it at once).
    (p as any).onRawConfigEvent(".obsidian/plugins/quickadd/data.json");
    await new Promise((r) => setTimeout(r, 700));
    await flush();
    expect(claimed).toEqual([".obsidian/plugins/quickadd/data.json"]);
    expect(enqueued).toEqual([".obsidian/plugins/quickadd/data.json"]);
    // The settle half (panel 2026-11-04, PEDANT-3 T5): the connected spy api settles the file claim. The light
    // itself may still sit in its SYNCING_MIN_SHOW_MS hold here; the claim map is the fact under test.
    expect((p as any).unsyncedEdits.size).toBe(0);
    void api;
    p.onunload();
  });

  // Panel 2026-11-04 (PEDANT-1 T1/T2/T5, PEDANT-3 T1-T4, PESSIMIST-2): the three degrade branches the
  // rawPathIsFolder comment promises, the unload race, the scope filter order, and a mixed burst.
  const rawSpies = (p: any) => {
    const enqueued: string[] = [];
    const claimed: string[] = [];
    const engine = p.engine;
    const origEnqueue = engine.enqueue.bind(engine);
    engine.enqueue = (ev: any) => { if (ev.kind === "path") enqueued.push(ev.path); return origEnqueue(ev); };
    const origNote = p.noteLocalChange.bind(p);
    p.noteLocalChange = (path: string, onDisk?: boolean) => { claimed.push(path); return origNote(path, onDisk); };
    const traces: string[] = [];
    const log = p.fileLog; const origTrace = log.trace.bind(log); log.trace = (m: string) => { traces.push(m); origTrace(m); };
    return { enqueued, claimed, traces };
  };
  const RAW_CFG = { settings: { configSync: { enabled: true, core: false, hotkeys: false, appearance: false, snippets: false, community: true, pluginAllow: ["quickadd"] } } };
  const FILE = ".obsidian/plugins/quickadd/data.json";

  it("a raw event for an ABSENT path (stat null, a deletion) still flows: claimed and enqueued", async () => {
    const { p } = await bootPlugin(true, RAW_CFG);
    (p as any).app.vault.adapter.stat = async () => null;
    const s = rawSpies(p);
    (p as any).onRawConfigEvent(FILE);
    await new Promise((r) => setTimeout(r, 700)); await flush();
    expect(s.claimed).toEqual([FILE]);
    expect(s.enqueued).toEqual([FILE]);
    p.onunload();
  });

  it("a stat FAULT degrades to the old behaviour (the path flows) and names itself in the trace", async () => {
    const { p } = await bootPlugin(true, RAW_CFG);
    (p as any).app.vault.adapter.stat = async () => { throw new Error("EPERM"); };
    const s = rawSpies(p);
    (p as any).onRawConfigEvent(FILE);
    await new Promise((r) => setTimeout(r, 700)); await flush();
    expect(s.claimed).toEqual([FILE]);
    expect(s.enqueued).toEqual([FILE]);
    expect(s.traces.some((m) => m.includes("stat failed for " + FILE) && m.includes("EPERM"))).toBe(true);
    p.onunload();
  });

  it("an adapter WITHOUT stat still flows the path and names the missing capability once per event", async () => {
    const { p } = await bootPlugin(true, RAW_CFG);
    delete (p as any).app.vault.adapter.stat;
    const s = rawSpies(p);
    (p as any).onRawConfigEvent(FILE);
    await new Promise((r) => setTimeout(r, 700)); await flush();
    expect(s.claimed).toEqual([FILE]);
    expect(s.enqueued).toEqual([FILE]);
    expect(s.traces.filter((m) => m.includes("the adapter has no stat"))).toHaveLength(1);
    p.onunload();
  });

  it("an unload while the stat is in flight buffers nothing, arms no timer and records no claim", async () => {
    const { p } = await bootPlugin(true, RAW_CFG);
    let release!: (v: { type: string }) => void;
    (p as any).app.vault.adapter.stat = () => new Promise<{ type: string }>((r) => { release = r; });
    const s = rawSpies(p);
    (p as any).onRawConfigEvent(FILE);
    await flush();
    p.onunload();
    release({ type: "file" });
    await flush();
    await new Promise((r) => setTimeout(r, 700)); await flush();
    expect((p as any).rawBuffer.size).toBe(0);
    expect((p as any).rawDebounce).toBeUndefined();
    expect(s.claimed).toEqual([]);
    expect(s.enqueued).toEqual([]);
  });

  it("the scope filter runs BEFORE the stat: a path outside the allowlist never reaches the adapter", async () => {
    const { p } = await bootPlugin(true, RAW_CFG);
    const stats: string[] = [];
    (p as any).app.vault.adapter.stat = async (path: string) => { stats.push(path); return { type: "file" }; };
    const s = rawSpies(p);
    (p as any).onRawConfigEvent(".obsidian/plugins/notallowed/data.json");
    (p as any).onRawConfigEvent("Notes/outside.md");
    await new Promise((r) => setTimeout(r, 700)); await flush();
    expect(stats).toEqual([]);
    expect(s.claimed).toEqual([]);
    expect(s.enqueued).toEqual([]);
    p.onunload();
  });

  it("a mixed burst (folder + two files in one tick) keeps only the files and flushes once", async () => {
    const { p } = await bootPlugin(true, RAW_CFG);
    (p as any).app.vault.adapter.stat = async (path: string) => path.endsWith(".json") ? { type: "file" } : { type: "folder" };
    const s = rawSpies(p);
    let flushes = 0;
    const origFlush = (p as any).flushRawConfig.bind(p);
    (p as any).flushRawConfig = () => { flushes++; return origFlush(); };
    (p as any).onRawConfigEvent(".obsidian/plugins/quickadd");
    (p as any).onRawConfigEvent(FILE);
    (p as any).onRawConfigEvent(".obsidian/plugins/quickadd/manifest.json");
    await new Promise((r) => setTimeout(r, 700)); await flush();
    expect([...s.claimed].sort()).toEqual([FILE, ".obsidian/plugins/quickadd/manifest.json"].sort());
    expect([...s.enqueued].sort()).toEqual([FILE, ".obsidian/plugins/quickadd/manifest.json"].sort());
    expect(flushes).toBe(1);
    p.onunload();
  });

  // Panel 2026-11-04 (SE F1, PEDANT-1 F1/T3, PEDANT-3 F2): the mechanism the record got wrong. A folder claim
  // IS settled by a connected per-path pass. What holds a claim past the 60 s stale bound is a path event
  // raised while the engine is NOT connected: syncengine drops it, so nothing settles the claim until the
  // connect's full pass. These two tests make the record executable.
  it("a folder claim raised while CONNECTED is settled by the per-path pass (the old behaviour, documented)", async () => {
    const { p } = await bootPlugin(true, RAW_CFG);
    delete (p as any).app.vault.adapter.stat; // no stat: the pre-fix path, a folder claim is raised
    const s = rawSpies(p);
    const settled: string[] = [];
    const origSettled = (p as any).notePathSettled.bind(p);
    (p as any).notePathSettled = (path: string) => { settled.push(path); return origSettled(path); };
    (p as any).onRawConfigEvent(".obsidian/plugins/quickadd");
    await new Promise((r) => setTimeout(r, 700)); await flush();
    expect(s.claimed).toEqual([".obsidian/plugins/quickadd"]);
    expect(settled).toContain(".obsidian/plugins/quickadd");
    expect((p as any).unsyncedEdits.size).toBe(0);
    p.onunload();
  });

  it("a claim raised while the engine is NOT connected stands (the path event is dropped) until a full pass settles it", async () => {
    const { p } = await bootPlugin(true, RAW_CFG);
    (p as any).app.vault.adapter.stat = async () => ({ type: "file" });
    const s = rawSpies(p);
    // Take the engine off the link the way a failed pass does: the engine drops path events until reconnected.
    (p as any).engine.enqueue({ kind: "disconnect" });
    await flush();
    expect((p as any).engine.getState()).not.toMatch(/idle|reconciling/);
    (p as any).onRawConfigEvent(FILE);
    await new Promise((r) => setTimeout(r, 700)); await flush();
    expect(s.claimed).toEqual([FILE]);
    expect(s.enqueued).toEqual([FILE]);
    expect((p as any).unsyncedEdits.size).toBe(1); // dropped by the engine: nothing settled it
    expect(p.statusText()).not.toBe("idle");
    // The connect's full pass visits every in-scope path and settles everything recorded before it.
    (p as any).engine.enqueue({ kind: "connect" });
    await flush(); await new Promise((r) => setTimeout(r, 200)); await flush();
    expect((p as any).unsyncedEdits.size).toBe(0);
    p.onunload();
  });

  it("the pass log tells this device's OWN echoed saves apart from a change made elsewhere", async () => {
    const { p, api } = await bootPlugin();
    const own = p.deviceId();
    const lines = () => ((p as any).logs as string[]).filter((l) => /v\d+ → v\d+/.test(l));
    const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"; // sha256 of zero bytes, what the spy's getChunk returns
    api.__setChanges({ version: 7, upserts: [{ path: "n.md", hash: empty, size: 0, mtime: 0, version: 7, chunks: [], deviceId: own, deviceName: "ASI Laptop" }], deletes: [] });
    await (p as any).reconcileAllOnce();
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(/own change.*acknowledged.*v0 → v7/);
    expect(lines()[0]).not.toMatch(/remote change/);
    api.__setChanges({ version: 9, upserts: [{ path: "m.md", hash: empty, size: 0, mtime: 0, version: 9, chunks: [], deviceId: "dev-other", deviceName: "Phone" }], deletes: [] });
    await (p as any).reconcileAllOnce();
    expect(lines()).toHaveLength(2);
    expect(lines()[1]).toMatch(/remote change from Phone.*v7 → v9/);
    // No provenance at all (older server): say so, never guess "own".
    api.__setChanges({ version: 11, upserts: [], deletes: [{ path: "m.md", version: 11 }] });
    await (p as any).reconcileAllOnce();
    expect(lines()[2]).toMatch(/remote change \(unknown device\).*v9 → v11/);
    p.onunload();
  });
});

describe("real modal action bodies (not spies): resolveNoteConflict / switchToVault / forkVault / resolveConfigGroup", () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  const dec = (b: Uint8Array) => new TextDecoder().decode(b);

  it("resolveNoteConflict 'mine' promotes the copy onto the original and removes the copy", async () => {
    const { p } = await bootPlugin();
    await p.io_.write("note.md", enc("OLD"));
    await p.io_.write("note (conflict).md", enc("NEW"));
    expect(await p.resolveNoteConflict("note (conflict).md", "note.md", "mine")).toBe(true);
    expect(dec(await p.io_.read("note.md"))).toBe("NEW"); // original now holds this device's content
    await expect(p.io_.read("note (conflict).md")).rejects.toThrow(); // copy removed
    p.onunload();
  });

  it("resolveNoteConflict 'both' keeps BOTH versions as two ordinary notes (the copy renamed out of the conflict scheme) and reports typed steps", async () => {
    const { p } = await bootPlugin();
    await p.io_.write("note.md", enc("THEIRS"));
    await p.io_.write("note (conflict Dev 20260908120000).md", enc("MINE"));
    const steps: string[] = [];
    expect(await p.resolveNoteConflict("note (conflict Dev 20260908120000).md", "note.md", "both", undefined, (st: string) => steps.push(st))).toBe(true);
    expect(dec(await p.io_.read("note.md"))).toBe("THEIRS"); // the original is untouched
    const kept = keptBothName("note.md", new Date());
    expect(dec(await p.io_.read(kept))).toBe("MINE"); // this device's version survives as an ordinary note
    expect(isConflictCopy(kept)).toBe(false); // ...that is NOT a conflict any more
    await expect(p.io_.read("note (conflict Dev 20260908120000).md")).rejects.toThrow(); // copy gone
    expect(steps).toEqual(["keepingBoth", "removingCopy"]);
    p.onunload();
  });

  it("resolveNoteConflict 'theirs' keeps the original untouched and just removes the copy", async () => {
    const { p } = await bootPlugin();
    await p.io_.write("note.md", enc("OLD"));
    await p.io_.write("note (conflict).md", enc("NEW"));
    expect(await p.resolveNoteConflict("note (conflict).md", "note.md", "theirs")).toBe(true);
    expect(dec(await p.io_.read("note.md"))).toBe("OLD"); // original (the other side) kept
    await expect(p.io_.read("note (conflict).md")).rejects.toThrow();
    p.onunload();
  });

  it("resolveNoteConflict 'mine' with a STALE preview REFUSES — never clobbers the newer original", async () => {
    const { p } = await bootPlugin();
    await p.io_.write("note.md", enc("ACTUAL-NEWER")); // original moved on since the modal opened
    await p.io_.write("note (conflict).md", enc("MINE"));
    expect(await p.resolveNoteConflict("note (conflict).md", "note.md", "mine", "STALE-PREVIEW")).toBe(false);
    expect(dec(await p.io_.read("note.md"))).toBe("ACTUAL-NEWER"); // NOT clobbered
    expect(dec(await p.io_.read("note (conflict).md"))).toBe("MINE"); // copy kept for re-review
    p.onunload();
  });

  // ---- stale-preview guard must not FALSE-POSITIVE (issueStalePreviewFalsePositive) ----
  // The guard compared RAW decoded text via readTextOrEmpty, which returns "" on ANY read failure.
  // So a transient lock, and any cosmetic rewrite the modal never showed the user, both read as
  // "that file changed since you opened this" and refused the apply — the reported symptom.

  it("an EOL-only rewrite of the original does NOT block 'mine' (the diff showed no change)", async () => {
    const { p } = await bootPlugin();
    await p.io_.write("note.md", enc("a\r\nb\r\n")); // rewritten CRLF while the modal sat open
    await p.io_.write("note (conflict).md", enc("MINE"));
    // the modal previewed the LF form; content identity is EOL-agnostic, so this must still apply
    expect(await p.resolveNoteConflict("note (conflict).md", "note.md", "mine", "a\nb")).toBe(true);
    expect(dec(await p.io_.read("note.md"))).toBe("MINE");
    p.onunload();
  });

  it("a timestamp-only frontmatter bump under an IGNORED key does NOT block 'mine'", async () => {
    const { p } = await bootPlugin();
    p.settings.ignoreTimestampChanges = true;
    p.settings.ignoredTimestampKeys = ["updated"];
    const previewed = "---\nupdated: 2026-09-07T10:00:00Z\ntitle: t\n---\nbody\n";
    // another plugin re-stamped `updated` between preview and apply — a change the user never saw
    await p.io_.write("note.md", enc("---\nupdated: 2026-09-07T11:22:33Z\ntitle: t\n---\nbody\n"));
    await p.io_.write("note (conflict).md", enc("MINE"));
    expect(await p.resolveNoteConflict("note (conflict).md", "note.md", "mine", previewed)).toBe(true);
    expect(dec(await p.io_.read("note.md"))).toBe("MINE");
    p.onunload();
  });

  it("a REAL body change under an ignored key still blocks 'mine'", async () => {
    const { p } = await bootPlugin();
    p.settings.ignoreTimestampChanges = true;
    p.settings.ignoredTimestampKeys = ["updated"];
    const previewed = "---\nupdated: 2026-09-07T10:00:00Z\n---\nbody\n";
    await p.io_.write("note.md", enc("---\nupdated: 2026-09-07T11:22:33Z\n---\nDIFFERENT BODY\n"));
    await p.io_.write("note (conflict).md", enc("MINE"));
    expect(await p.resolveNoteConflict("note (conflict).md", "note.md", "mine", previewed)).toBe(false);
    expect(dec(await p.io_.read("note.md"))).toContain("DIFFERENT BODY"); // not clobbered
    p.onunload();
  });

  it("a READ FAILURE refuses but is reported as unreadable, not as 'the file changed'", async () => {
    const { p } = await bootPlugin();
    await p.io_.write("note.md", enc("SAME"));
    await p.io_.write("note (conflict).md", enc("MINE"));
    const orig = p.io_.read.bind(p.io_);
    p.io_.read = async (path: string) => {
      if (path === "note.md") throw new Error("EBUSY: file locked");
      return orig(path);
    };
    __notices.length = 0;
    expect(await p.resolveNoteConflict("note (conflict).md", "note.md", "mine", "SAME")).toBe(false);
    const said = __notices.join(" ");
    expect(said).toMatch(/couldn't read/i);
    expect(said).not.toMatch(/changed since/i); // must NOT blame a change that did not happen
    expect(dec(await orig("note (conflict).md"))).toBe("MINE"); // copy kept for re-review
    p.onunload();
  });

  // Sanity FIRST: these fixtures must use the real conflict-copy naming scheme, or every test below
  // derives ZERO conflicts and passes vacuously. (It did, twice, before this guard existed.)
  it("the fixture names really are recognised as conflict copies", () => {
    expect(isConflictCopy("same (conflict deviceA 20260907120000).md")).toBe(true);
    expect(isConflictCopy("img (conflict deviceA 20260907120004).png")).toBe(true);
    expect(isConflictCopy("same (conflict).md")).toBe(false); // the shape the earlier tests used
  });

  // ---- dismissCosmeticConflicts (issueCosmeticConflictsNotSweptOnLoad) ----
  // A note conflict is DERIVED from a conflict-copy FILE on disk, which makes the state impossible to
  // stale — but also means a conflict that has since CONVERGED never clears itself. Nothing
  // re-examined existing copies: not on load, not in reconcile. The only sweep ran when the modal was
  // OPENED, so a false conflict sat in the count until someone looked at it and then vanished, which
  // reads exactly like a stale flag even though it never was. A plugin load now sweeps too.

  it("clears a conflict whose two sides have CONVERGED, and keeps one that genuinely differs", async () => {
    const { p } = await bootPlugin();
    await p.io_.write("same.md", enc("identical\n"));
    await p.io_.write("same (conflict deviceA 20260907120000).md", enc("identical\n"));
    await p.io_.write("diff.md", enc("theirs\n"));
    await p.io_.write("diff (conflict deviceA 20260907120001).md", enc("mine\n"));
    expect(await p.dismissCosmeticConflicts()).toBe(1);
    await expect(p.io_.read("same (conflict deviceA 20260907120000).md")).rejects.toThrow(); // converged copy removed
    expect(dec(await p.io_.read("same.md"))).toBe("identical\n");     // note untouched
    expect(dec(await p.io_.read("diff (conflict deviceA 20260907120001).md"))).toBe("mine\n"); // real conflict KEPT
    p.onunload();
  });

  it("treats an EOL-only and an ignored-timestamp-only difference as converged", async () => {
    const { p } = await bootPlugin();
    p.settings.ignoreTimestampChanges = true;
    p.settings.ignoredTimestampKeys = ["updated"];
    await p.io_.write("eol.md", enc("a\r\nb\r\n"));
    await p.io_.write("eol (conflict deviceA 20260907120002).md", enc("a\nb\n"));
    await p.io_.write("ts.md", enc("---\nupdated: 2026-09-07T10:00:00Z\n---\nbody\n"));
    await p.io_.write("ts (conflict deviceA 20260907120003).md", enc("---\nupdated: 2026-09-07T11:22:33Z\n---\nbody\n"));
    expect(await p.dismissCosmeticConflicts()).toBe(2);
    p.onunload();
  });

  it("REFUSES to auto-resolve when one side has an ignored timestamp line the other lacks", async () => {
    const { p } = await bootPlugin();
    p.settings.ignoreTimestampChanges = true;
    p.settings.ignoredTimestampKeys = ["created", "updated"];
    // Identity DROPS ignored timestamp lines, so these two are "identical" by content identity — but
    // the copy carries a `created:` the note does not. Auto-resolving keeps the note and deletes the
    // copy, which would destroy that line. This is the exact shape of a real reported conflict.
    await p.io_.write("keep.md", enc("---\nicon: package\n---\nbody\n"));
    await p.io_.write("keep (conflict deviceA 20260907130000).md",
      enc("---\nicon: package\ncreated: 2026-04-01T14:54\n---\nbody\n"));
    expect(await p.dismissCosmeticConflicts()).toBe(0); // left for the human, who can now SEE the line
    expect(dec(await p.io_.read("keep (conflict deviceA 20260907130000).md"))).toContain("created:");
    p.onunload();
  });

  it("still auto-resolves when BOTH sides carry the same ignored keys with different values", async () => {
    const { p } = await bootPlugin();
    p.settings.ignoreTimestampChanges = true;
    p.settings.ignoredTimestampKeys = ["updated"];
    await p.io_.write("both.md", enc("---\nupdated: 2026-01-01T00:00\n---\nbody\n"));
    await p.io_.write("both (conflict deviceA 20260907130001).md",
      enc("---\nupdated: 2026-09-07T12:34\n---\nbody\n"));
    expect(await p.dismissCosmeticConflicts()).toBe(1); // nothing is lost — the key exists either way
    p.onunload();
  });

  it("NEVER compares a binary pair as text, and spends ZERO reads finding that out", async () => {
    const { p } = await bootPlugin();
    // two DIFFERENT binaries that would decode equal under a lossy decode (critique F1)
    await p.io_.write("img.png", new Uint8Array([0xff, 0xfe, 0x01]));
    await p.io_.write("img (conflict deviceA 20260907120004).png", new Uint8Array([0xff, 0xfe, 0x02]));
    let reads = 0;
    const realRead = p.io_.read.bind(p.io_);
    p.io_.read = async (path: string) => { reads++; return realRead(path); };
    expect(await p.dismissCosmeticConflicts()).toBe(0); // not dismissed
    expect(reads).toBe(0);                              // extension gate ran BEFORE any IO
    expect(dec(await realRead("img (conflict deviceA 20260907120004).png").then((b: Uint8Array) => b))).toBeDefined();
    p.onunload();
  });

  it("a stale entry mid-sweep is skipped, not allowed to abort the rest", async () => {
    const { p } = await bootPlugin();
    await p.io_.write("gone.md", enc("x\n"));
    await p.io_.write("gone (conflict deviceA 20260907120005).md", enc("x\n"));
    await p.io_.write("ok.md", enc("y\n"));
    await p.io_.write("ok (conflict deviceA 20260907120006).md", enc("y\n"));
    const realRead = p.io_.read.bind(p.io_);
    p.io_.read = async (path: string) => {
      if (path === "gone (conflict deviceA 20260907120005).md") throw new Error("File does not exist");
      return realRead(path);
    };
    expect(await p.dismissCosmeticConflicts()).toBe(1); // the healthy one still cleared
    p.onunload();
  });

  it("switchToVault records the one-time transition (vaultId/owner/readOnly/pendingSwitch) and reconnects", async () => {
    const { p, api } = await bootPlugin();
    const before = api.__calls.status?.length ?? 0;
    await p.switchToVault("other", "download");
    expect(p.settings.vaultId).toBe("other");
    expect(p.settings.vaultOwner).toBeUndefined(); // own vault
    expect(p.settings.vaultReadOnly).toBe(false);
    expect(p.settings.pendingSwitch).toBe("download"); // resolution persisted atomically with the vaultId
    expect(api.__calls.status?.length ?? 0).toBeGreaterThan(before); // reconnected to the new vault
    await p.switchToVault("shared", "merge", "alice", true); // a read-only shared vault
    expect(p.settings.vaultOwner).toBe("alice");
    expect(p.settings.vaultReadOnly).toBe(true);
    p.onunload();
  });

  it("D0047 guard: a FOREIGN base (vault changed without switchTo) forces a safe merge-switch, never a foreign-base reconcile", async () => {
    const { p } = await bootPlugin();
    await p.io_.write("note.md", enc("hi"));
    await p.reconnect(); await flush();                 // full reconcile pushes note.md → base populated; stamps baseVaultKey
    const key0 = "x|/" + p.settings.vaultId;            // server-qualified `host|owner/vault` (host x, own vault) — fix ③
    expect(p.settings.baseVaultKey).toBe(key0);         // the base is stamped with the vault it belongs to
    // Simulate the bug class: some path (e.g. the setup wizard's old behavior) changes the vault WITHOUT
    // going through switchTo — the base is now FOREIGN.
    p.settings.vaultId = "other";
    p.settings.pendingSwitch = undefined;
    await p.reconnect(); await flush();
    expect(p.settings.baseVaultKey).toBe("x|/other");   // guard fired → merge-switch connected → re-stamped
    expect(dec(await p.io_.read("note.md"))).toBe("hi"); // local file NOT silently clobbered by a foreign-base pull
    p.onunload();
  });

  // fix ③ (2026-08-01): the vault-identity key is SERVER-qualified, so repointing at a DIFFERENT server with
  // the SAME vault name is detected (a server-blind `owner/vault` key missed it → silent cross-server
  // overwrite). Two servers trivially both host owner=""/vault="default".
  it("D0047 guard is SERVER-qualified: a different server with the same vault name is a different vault", async () => {
    const { p } = await bootPlugin();
    await p.io_.write("note.md", enc("hi"));
    await p.reconnect(); await flush();
    expect(p.settings.baseVaultKey).toBe("x|/" + p.settings.vaultId); // host x
    p.settings.serverUrl = "http://otherhost";                       // repoint at a DIFFERENT server, SAME vault name
    p.settings.pendingSwitch = undefined;
    await p.reconnect(); await flush();
    expect(p.settings.baseVaultKey).toBe("otherhost|/" + p.settings.vaultId); // guard tripped → merge-switch → re-stamped to the new server
    expect(dec(await p.io_.read("note.md"))).toBe("hi");             // local NOT clobbered by server B's base
    p.onunload();
  });

  // fix ③: an OLD (pre-fix) server-blind key is grandfathered to the CURRENT server, so an upgrade doesn't
  // force a spurious merge for every existing user; it is silently upgraded to the server-qualified format.
  it("D0047 guard grandfathers an old server-blind base key (no spurious merge on upgrade)", async () => {
    const { p } = await bootPlugin();
    await p.io_.write("note.md", enc("hi"));
    await p.reconnect(); await flush();
    p.settings.baseVaultKey = "/" + p.settings.vaultId;              // simulate a pre-fix persisted key (no `|`), same server+vault
    p.settings.pendingSwitch = undefined;
    await p.reconnect(); await flush();
    expect(p.settings.baseVaultKey).toBe("x|/" + p.settings.vaultId); // recognized as the current vault → upgraded in place
    expect(dec(await p.io_.read("note.md"))).toBe("hi");
    p.onunload();
  });

  // fix ② (2026-08-01): a routine token expiry DURING a connected session (the poll/delta path hits the API
  // directly) self-heals with ONE silent re-login instead of stranding the user in a false "sign-in
  // rejected — check your password" block (the inverse of the auth-storm the FSM fixed).
  it("mid-session token expiry on the poll path silently re-logs-in ONCE (no false auth block)", async () => {
    const { p, api } = await bootPlugin(true, { settings: { storePassword: true, password: "p" } });
    const loginsAfterConnect = p.loginCount;
    api.__failChangesAuth(1);                            // the next changes() 401s once, then succeeds
    api.__poke();                                        // a server poke → delta reconcile hits the expired token
    await flush();
    expect(p.loginCount).toBe(loginsAfterConnect + 1);  // re-logged-in exactly once, transparently
    expect(p.statusText()).toBe("idle");                // recovered — NOT blocked in "check your password"
    p.onunload();
  });

  // Critique HIGH (2026-08-02): a persisted AUTHORITATIVE switch (download/upload) that lingered set — its
  // switchTo reconcile killed mid-flight before clearing — must NOT re-run every connect (each re-run
  // re-clobbers local edits). Once the base already belongs to the target vault, the switch has applied;
  // the guard clears it and reconciles normally instead of repeating the lossy overwrite.
  it("a lingering already-applied authoritative switch is cleared, NOT re-run (no re-clobber loop)", async () => {
    const { p } = await bootPlugin();
    await p.io_.write("note.md", enc("hi"));
    await p.reconnect(); await flush();                  // base populated + baseVaultKey stamped to THIS vault
    await p.io_.write("note.md", enc("CHANGED"));         // a local edit made after the switch had applied
    p.settings.pendingSwitch = "download";               // stuck take-remote resolution (a re-run would clobber)
    (p as any).logs.length = 0;                           // isolate this connect's log
    await p.reconnect(); await flush();
    expect(p.settings.pendingSwitch).toBeUndefined();     // the already-applied guard cleared it
    const logs = (p as any).logs as string[];
    expect(logs.some((l) => l.includes("already applied"))).toBe(true);                 // guard path taken…
    expect(logs.some((l) => l.includes("applying vault switch resolution"))).toBe(false); // …switchTo NOT re-run
    expect(dec(await p.io_.read("note.md"))).toBe("CHANGED"); // local edit survived — not re-clobbered
    p.onunload();
  });

  // Mobile field 2026-08-02: a background suspend pauses the backoff reconnect timer, and a `remote` event is
  // dropped while disconnected — so a failed connection didn't re-attempt on resume ("nothing indicates it's
  // rechecking"). onResume now kicks a fresh connect when disconnected.
  it("mobile resume RE-ATTEMPTS a failed connection (not a dropped remote)", async () => {
    const { p, api } = await bootPlugin();
    api.__failChanges(true);                              // the next reconcile fails → engine goes disconnected
    api.__poke(); await flush();
    expect((p as any).engine.getState()).toBe("disconnected");
    const statusBefore = api.__calls.status?.length ?? 0;
    api.__failChanges(false);                             // network/DNS back on the foreground
    (p as any).onResume();                                // app returned to foreground
    await flush();
    expect(api.__calls.status?.length ?? 0).toBeGreaterThan(statusBefore); // a fresh CONNECT was attempted (status re-probed)
    expect((p as any).engine.getState()).not.toBe("disconnected");         // recovered, not left stuck
    p.onunload();
  });

  // F2 (2026-08-02): a user-initiated disconnect resets LinkState, so getLastIssue/isVaultGone (which read
  // the LinkState directly) stop reporting a stale blocked reason after the user has already disconnected.
  it("disconnect resets LinkState — no stale vault-gone prompt after the user disconnects (F2)", async () => {
    const { p, api } = await bootPlugin();
    api.__failStatus404();                              // the status probe 404s → VaultGone → blocked
    await p.reconnect(); await flush();
    expect(p.isVaultGone()).toBe(true);                 // blocked{vaultGone}
    await p.disconnect(); await flush();
    expect(p.isVaultGone()).toBe(false);                // F2: the stale blocked reason is cleared
    expect(p.getLastIssue() ?? "").toBe("");            // and no leaked issue text
    p.onunload();
  });

  // F3 (2026-08-02): a synthetic serverDegraded failure sets a specific 'run reindex' message before
  // throwing; the generic outer catch must NOT overwrite it (it did → the card showed 'Reconnecting…').
  it("a serverDegraded (reindex-needed) message survives the generic catch (F3)", async () => {
    const { p, api } = await bootPlugin();
    api.__setStatusHealth("error");                     // status() not-ready → doConnect throws ServerDegraded synthetic
    await p.reconnect(); await flush();
    expect(p.getLastIssue() ?? "").toMatch(/reindex/i); // the actionable message survived (not clobbered)
    p.onunload();
  });

  // A 503 from /status (server can't open the vault — a schema-downgrade rollback / poisoned lock) surfaces the
  // server's CLEAR plain-text body verbatim, not the generic "Can't reach the server (…). Retrying…" wrapper
  // (the server DID respond) — critique follow-up to issueSchemaRollbackOpaque500.
  it("a 503 from /status surfaces the server's clear body, not the generic 'can't reach' wrapper", async () => {
    const { p, api } = await bootPlugin();
    api.__setStatus503("this server is OLDER than the version that last wrote this vault's data — re-deploy the newer server image. Your data is intact.");
    await p.reconnect(); await flush();
    const issue = p.getLastIssue() ?? "";
    expect(issue).toMatch(/re-deploy the newer server image/); // the server's operator-facing message
    expect(issue).not.toMatch(/Can't reach the server/);        // NOT the generic transient wrapper
    p.onunload();
  });

  it("removePluginFromServer purges ONLY that plugin's server files + drops it from the allowlist/view (explicit, bounded)", async () => {
    const { p, api } = await bootPlugin();
    const meta = (path: string) => ({ path, hash: path, size: 0, version: 1, chunks: [] as string[] });
    api.__setChanges({ version: 1, upserts: [
      meta(".obsidian/plugins/update-time-on-edit/main.js"),
      meta(".obsidian/plugins/update-time-on-edit/manifest.json"),
      meta(".obsidian/plugins/keepme/main.js"),
    ], deletes: [] });
    await p.reconnect(); await flush();                 // a FULL reconcile → onRemotePlugins populates the server-plugin view
    expect(p.getServerPluginIds()).toContain("update-time-on-edit");
    p.settings.configSync.pluginAllow = ["update-time-on-edit", "keepme"];
    const n = await p.removePluginFromServer("update-time-on-edit");
    expect(n).toBe(2);                                  // both of that plugin's files deleted
    const deleted = (api.__calls.deleteFile ?? []).map((a: any[]) => a[0]);
    expect(deleted).toContain(".obsidian/plugins/update-time-on-edit/main.js");
    expect(deleted).toContain(".obsidian/plugins/update-time-on-edit/manifest.json");
    expect(deleted).not.toContain(".obsidian/plugins/keepme/main.js"); // a DIFFERENT plugin is untouched (bounded to the one plugin)
    expect(p.settings.configSync.pluginAllow).toEqual(["keepme"]);     // dropped from THIS device's allowlist
    expect(p.getServerPluginIds()).not.toContain("update-time-on-edit"); // gone from the synced-plugins view
    p.onunload();
  });

  // S3 (2026-08-02): the plugin id is server/peer-influenced; a crafted id must never widen the delete
  // beyond one plugin folder. An invalid id is rejected before any deleteFile call.
  it("removePluginFromServer REJECTS a traversal / malformed plugin id (deletes nothing)", async () => {
    const { p, api } = await bootPlugin();
    api.__setChanges({ version: 1, upserts: [
      { path: ".obsidian/plugins/keepme/main.js", hash: "h", size: 0, version: 1, chunks: [] as string[] },
      { path: ".obsidian/app.json", hash: "h2", size: 0, version: 1, chunks: [] as string[] },
    ], deletes: [] });
    await p.reconnect(); await flush();
    for (const bad of ["..", "../evil", "a/b", "", "."]) {
      expect(await p.removePluginFromServer(bad)).toBe(0);          // rejected, no-op
    }
    expect(api.__calls.deleteFile ?? []).toHaveLength(0);           // NOTHING was deleted
    p.onunload();
  });

  // self-redeem bug: redeeming a share link for a vault YOU OWN stamps vaultOwner with your own username, and
  // the connect-time grant check then reports "revoked" (your own vault is never in /api/shared) and blocks ALL
  // sync. refreshShareGrant must SELF-HEAL: a vaultOwner === my own username is corrected to an owned vault.
  it("self-redeem self-heal: a vaultOwner matching my username (case-insensitive) → own, read-WRITE vault (never 'revoked')", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    p.settings.username = "Alice";           // as-typed (capitalized) — the server stores/returns it lowercased
    p.settings.vaultId = "notes";
    p.settings.vaultOwner = "alice";          // POISONED with the server-lowercased owner; case must NOT defeat the heal (F1)
    p.settings.vaultReadOnly = true;          // a read-only self-redeem also left this stale-true (F2)
    // The self-heal must short-circuit BEFORE HttpTransport.listShared (which would hit the real network and,
    // for an own vault, drive the false "revoked"): it clears vaultOwner + vaultReadOnly and returns cleanly.
    await expect(anyp.refreshShareGrant("tok")).resolves.toBeUndefined();
    expect(p.settings.vaultOwner).toBeUndefined();   // corrected to an OWN vault → syncs normally
    expect(p.settings.vaultReadOnly).toBe(false);    // …and read-WRITE, so pushes to your own vault aren't blocked
    expect(p.isOwnAccount("ALICE")).toBe(true);      // the predicate itself is case-insensitive both ways
    expect(p.isOwnAccount("bob")).toBe(false);
    expect(p.isOwnAccount("")).toBe(false);
  });

  it("refreshVaultPrivacy: own+unshared → private; a readWrite grant/link or a shared-TO-us vault → NOT private (fail-safe)", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    anyp.myVaultShares = async () => [{ vault: p.settings.vaultId, grants: [] }];
    anyp.listShareLinks = async () => [];
    await p.refreshVaultPrivacy();
    expect(anyp.vaultIsPrivate).toBe(true);                          // own + no shares → private → hot-load allowed
    anyp.myVaultShares = async () => [{ vault: p.settings.vaultId, grants: [{ grantee: "bob", perm: "readWrite" }] }];
    await p.refreshVaultPrivacy();
    expect(anyp.vaultIsPrivate).toBe(false);                         // a readWrite grantee CAN push code → NOT private
    anyp.myVaultShares = async () => [{ vault: p.settings.vaultId, grants: [] }];
    anyp.listShareLinks = async () => [{ id: "x", vault: p.settings.vaultId, perm: "readWrite", label: "", expires_at: null, redeemed_by: null }];
    await p.refreshVaultPrivacy();
    expect(anyp.vaultIsPrivate).toBe(false);                         // a readWrite share LINK too
    anyp.listShareLinks = async () => [];
    p.settings.vaultOwner = "alice";                                 // a vault shared TO us
    await p.refreshVaultPrivacy();
    expect(anyp.vaultIsPrivate).toBe(false);
    p.settings.vaultOwner = undefined;
    anyp.myVaultShares = async () => { throw new Error("net"); };    // any error → FAIL-SAFE
    await p.refreshVaultPrivacy();
    expect(anyp.vaultIsPrivate).toBe(false);
    p.onunload();
  });

  it("hot-load: a NEWLY-synced plugin on a private vault activates live; a running-update or a shared vault keeps the restart barrier", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    const enabled: string[] = [];
    (p.app as any).plugins = { plugins: { alreadyRunning: {} }, loadManifests: async () => {}, enablePlugin: async (id: string) => { enabled.push(id); } };
    anyp.myVaultShares = async () => [{ vault: p.settings.vaultId, grants: [] }]; // own + unshared → the fresh re-check derives PRIVATE
    anyp.listShareLinks = async () => [];
    await anyp.applyPluginCodeChange(new Set(["newplugin"]), [".obsidian/plugins/newplugin/main.js"]);
    expect(enabled).toContain("newplugin");                          // private + newly-arrived → hot-loaded, no restart
    enabled.length = 0;
    await anyp.applyPluginCodeChange(new Set(["alreadyRunning"]), [".obsidian/plugins/alreadyRunning/main.js"]);
    expect(enabled).not.toContain("alreadyRunning");                 // an update to a RUNNING plugin → restart, not hot-reload
    enabled.length = 0;
    anyp.myVaultShares = async () => [{ vault: p.settings.vaultId, grants: [{ grantee: "bob", perm: "readWrite" }] }]; // now shared: a rw peer can push code
    await anyp.applyPluginCodeChange(new Set(["fromapeer"]), [".obsidian/plugins/fromapeer/main.js"]);
    expect(enabled).not.toContain("fromapeer");                     // fresh re-check → NOT private → NEVER auto-execute (the RCE barrier)
    p.onunload();
  });

  // SOURCE-DRIVEN CSS notice (D-provenance): synced theme/snippet CSS gets a review warning ONLY when
  // ANOTHER PERSON changed it — decided by the change's author, NOT by whether the vault is shared. Your OWN
  // CSS change is silent, no matter the vault's sharing state.
  it("synced CSS from ANOTHER PERSON warns to review it; your OWN change is silent (source-driven, not vault-privacy)", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    p.settings.username = "will";
    // A PEER (alice) changed the CSS → warn to review, regardless of vault sharing state.
    __notices.length = 0;
    anyp.pendingReload = new Set([".obsidian/snippets/evil.css"]);
    anyp.configProvenance = new Map([[".obsidian/snippets/evil.css", { author: "alice", deviceId: "dev-Z", deviceName: "Alice-PC" }]]);
    await p.flushConfigReload();
    expect(__notices.some((m) => /don't trust|review it/i.test(m))).toBe(true);   // peer CSS → warned
    expect(__notices.some((m) => /alice/i.test(m))).toBe(true);                    // names WHO
    // YOUR OWN change (same account, this device) → completely silent (the whole point).
    __notices.length = 0;
    anyp.pendingReload = new Set([".obsidian/snippets/mine.css"]);
    anyp.configProvenance = new Map([[".obsidian/snippets/mine.css", { author: "will", deviceId: anyp.deviceId() }]]);
    await p.flushConfigReload();
    expect(__notices.length).toBe(0);                                             // own CSS → no notice at all
    p.onunload();
  });

  // SOURCE-DRIVEN DELETION notice (issueDeletionProvenanceUnnotified): a peer removing a synced config file
  // notifies + names WHO; your own removal is silent; a MIXED batch counts ONLY the named source's removals.
  it("a peer's config DELETION notifies + names the source; your own is silent; a mixed batch counts only that source", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    p.settings.username = "will";
    p.settings.configChangeNotify = "user";
    // A peer (alice) removed one snippet → names alice, count 1, restart hint (snippet).
    __notices.length = 0;
    anyp.pendingConfigDelete = new Map([[".obsidian/snippets/x.css", { author: "alice", deviceId: "dev-Z", deviceName: "Alice-PC" }]]);
    p.flushConfigDeletions();
    expect(__notices.some((m) => /alice/i.test(m) && /removed 1 synced config file/.test(m))).toBe(true);
    // MIXED: alice removed one, YOUR OWN device removed another → names alice, counts ONLY alice's (1), never 2.
    __notices.length = 0;
    anyp.pendingConfigDelete = new Map([
      [".obsidian/snippets/x.css", { author: "alice", deviceId: "dev-Z" }],
      [".obsidian/app.json", { author: "will", deviceId: anyp.deviceId() }],
    ]);
    p.flushConfigDeletions();
    expect(__notices.some((m) => /alice/i.test(m) && /removed 1 synced config/.test(m))).toBe(true);
    expect(__notices.some((m) => /removed 2 /.test(m))).toBe(false); // NOT folded into "2" (own device excluded)
    // TWO PEERS in one pass → ONE notice covering BOTH sources (data-safety LOW-1: don't drop the second peer).
    __notices.length = 0;
    anyp.pendingConfigDelete = new Map([
      [".obsidian/snippets/x.css", { author: "alice", deviceId: "dev-Z" }],
      [".obsidian/app.json", { author: "bob", deviceId: "dev-Q" }],
    ]);
    p.flushConfigDeletions();
    expect(__notices.length).toBe(1);
    expect(__notices[0]).toMatch(/2 synced config files removed by/);
    expect(__notices[0]).toMatch(/alice/i); expect(__notices[0]).toMatch(/bob/i); // both named
    // ALL your own → completely silent.
    __notices.length = 0;
    anyp.pendingConfigDelete = new Map([[".obsidian/app.json", { author: "will", deviceId: anyp.deviceId() }]]);
    p.flushConfigDeletions();
    expect(__notices.length).toBe(0);
    p.onunload();
  });

  // fix ① (2026-08-01): the hot-load gate re-derives privacy FRESH at the decision point, so a
  // `vaultIsPrivate` left STALE-true (e.g. from a previous private vault after a switch, or predating an
  // out-of-band grant on the delta path — which never refreshed it) can't auto-execute a now-shared vault's
  // plugin code. Closes the RCE-barrier bypass the security critique found.
  it("hot-load re-checks privacy FRESH — a stale-true vaultIsPrivate does NOT auto-execute a now-shared vault's plugin (RCE gate)", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    const enabled: string[] = [];
    (p.app as any).plugins = { plugins: {}, loadManifests: async () => {}, enablePlugin: async (id: string) => { enabled.push(id); } };
    anyp.vaultIsPrivate = true;                                      // STALE: left over from a previous private vault
    anyp.myVaultShares = async () => [{ vault: p.settings.vaultId, grants: [{ grantee: "bob", perm: "readWrite" }] }]; // vault is NOW shared
    anyp.listShareLinks = async () => [];
    await anyp.applyPluginCodeChange(new Set(["peerplugin"]), [".obsidian/plugins/peerplugin/main.js"]);
    expect(enabled).not.toContain("peerplugin");                    // fresh re-derive vetoes the stale true → restart barrier holds
    expect(anyp.vaultIsPrivate).toBe(false);                        // and the cached field is corrected
    p.onunload();
  });

  it("forkVault creates the new vault then switches to it in UPLOAD mode (owner cleared, editable)", async () => {
    // Loopback serverUrl so the static HttpTransport.createVault passes the cleartext-remote guard.
    const { p } = await bootPlugin(true, { settings: { serverUrl: "http://127.0.0.1:8789" } });
    await p.forkVault("myfork");
    expect(p.settings.vaultId).toBe("myfork");
    expect(p.settings.pendingSwitch).toBe("upload"); // a fork pushes local content into the new vault
    expect(p.settings.vaultOwner).toBeUndefined(); // the fork is yours
    expect(p.settings.vaultReadOnly).toBe(false);
    p.onunload();
  });

  it("resolveConfigGroup adjudicates the given paths and clears ONLY them from the pending set", async () => {
    const { p } = await bootPlugin();
    p.settings.configConflicts = [".obsidian/app.json", ".obsidian/hotkeys.json"];
    await p.io_.write(".obsidian/app.json", enc("{}"));
    await p.resolveConfigGroup([".obsidian/app.json"], "local");
    expect(p.settings.configConflicts).toEqual([".obsidian/hotkeys.json"]); // only the resolved path removed
    p.onunload();
  });
});

// ---- 2026-09-11 architecture panel: composed-vault boundary (CV1, CV2) and the hot-load author gate (ID8) ----
describe("panel CV1: the primary base never keeps entries for a subtree another scope owns", () => {
  it("addMount and removeMount drop the primary's base entries under the mount point (the primary re-first-contacts)", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    anyp.mountIo = {}; anyp.buildMountApi = () => null; anyp.reconcileMounts = async () => {}; anyp.ensureMountFolder = async () => {};
    anyp.base.set("Work/ASI/x.md", { hash: "hx" }); anyp.base.set("Work/ASI/y.md", { hash: "hy" }); anyp.base.set("Other/z.md", { hash: "hz" });
    const m = { source: { owner: "alice", vaultId: "team", sourcePath: "" }, mountPoint: "Work/ASI", direction: "pull" };
    await p.addMount(m as any);
    expect(anyp.base.get("Work/ASI/x.md")).toBeUndefined();   // frozen pre-mount knowledge dropped
    expect(anyp.base.get("Other/z.md")).toBeDefined();         // unrelated paths untouched
    anyp.base.set("Work/ASI/x.md", { hash: "stale-from-somewhere" }); // e.g. a persisted entry that predates the mount
    await p.removeMount(m as any);
    expect(anyp.base.get("Work/ASI/x.md")).toBeUndefined();   // on remove too: the primary must NOT compare the mount's content against a frozen base
    expect(anyp.base.get("Other/z.md")).toBeDefined();
    p.onunload();
  });
});

describe("panel CV2: the mount point FOLLOWS a rename of its folder (the primary never sees the mounted subtree)", () => {
  it("renaming the mount-point folder (or an ancestor) moves the mount; an invalid destination leaves it and notifies", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    anyp.mountIo = {}; anyp.buildMountApi = () => null; anyp.reconcileMounts = async () => {};
    p.settings.mounts = [
      { source: { owner: "alice", vaultId: "team", sourcePath: "" }, mountPoint: "Work/ASI", direction: "pull" } as any,
      { source: { owner: "", vaultId: "refs", sourcePath: "" }, mountPoint: "Docs", direction: "pull" } as any,
    ];
    const folder = new TFolder(); folder.path = "Projects/ASI";
    anyp.onLocalRename(folder, "Work/ASI");
    expect(p.settings.mounts.map((m: any) => m.mountPoint).sort()).toEqual(["Docs", "Projects/ASI"]);
    const parent = new TFolder(); parent.path = "Archive";
    anyp.onLocalRename(parent, "Projects");                     // an ancestor rename carries the mount along
    expect(p.settings.mounts.map((m: any) => m.mountPoint).sort()).toEqual(["Archive/ASI", "Docs"]);
    // an invalid destination (inside .obsidian) is refused: the mount stays where it was
    const bad = new TFolder(); bad.path = ".obsidian/ASI";
    anyp.onLocalRename(bad, "Archive/ASI");
    expect(p.settings.mounts.map((m: any) => m.mountPoint).sort()).toEqual(["Archive/ASI", "Docs"]);
    expect(anyp.getLogText()).toContain("can't follow it");
    p.onunload();
  });
});

describe("panel ID8: hot-load is keyed on WHO WROTE the code, not only on the vault being private now", () => {
  it("a newly-arrived plugin whose recorded committer is a peer keeps the restart barrier even on a private vault", async () => {
    const { p } = await bootPlugin();
    const anyp = p as any;
    const enabled: string[] = [];
    (p.app as any).plugins = { plugins: {}, loadManifests: async () => {}, enablePlugin: async (id: string) => { enabled.push(id); } };
    anyp.myVaultShares = async () => [{ vault: p.settings.vaultId, grants: [] }];
    anyp.listShareLinks = async () => [];
    anyp.serverPluginAuthors = new Map([["peerplug", "bob"], ["mineplug", "u"]]); // committers recorded by the server
    await anyp.applyPluginCodeChange(new Set(["peerplug", "mineplug"]), [".obsidian/plugins/peerplug/main.js", ".obsidian/plugins/mineplug/main.js"]);
    expect(enabled).toContain("mineplug");                       // my own code → live
    expect(enabled).not.toContain("peerplug");                   // a peer's code → restart barrier, private vault or not
    expect(anyp.getLogText() + JSON.stringify(anyp.logs ?? [])).toBeDefined();
    p.onunload();
  });
});
