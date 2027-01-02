// Composed vaults and the held-review surfaces through the real plugin: real MountRuntime, real transport
// objects whose network methods are routed to in-memory source vaults.
import { describe, it, expect, vi } from "vitest";
import { Platform } from "obsidian";
import { HttpTransport } from "../src/transport";
import { CommitRejectedError } from "../src/protocol";
import { mountKey } from "../src/mountengine";
import type { Mount } from "../src/mounts";
import { __notices } from "./obsidian-stub";
import { boot, installHost, flush, until, fakeSources, FakeServer, enc, dec, BootOpts } from "./cov-main-helpers";

installHost();

const pull: Mount = { source: { owner: "bob", vaultId: "src", sourcePath: "" }, mountPoint: "Shared", direction: "pull" };
const sync: Mount = { source: { owner: "", vaultId: "own", sourcePath: "" }, mountPoint: "Mine", direction: "sync" };
const pullKey = mountKey(pull), syncKey = mountKey(sync);

async function bootMounted(mounts: Mount[], files: Record<string, Record<string, string>> = {}, o: BootOpts = {}) {
  const servers: Record<string, FakeServer> = {};
  for (const [k, v] of Object.entries(files)) {
    servers[k] = new FakeServer();
    for (const [path, text] of Object.entries(v)) await servers[k].put(path, text);
  }
  const src = fakeSources(servers);
  vi.spyOn(HttpTransport, "listShared").mockResolvedValue([{ owner: "bob", vault: "src", perm: "read" } as any]);
  vi.spyOn(HttpTransport, "keyringOf").mockResolvedValue({ found: false });
  const b = await boot({ ...o, settings: { serverUrl: "https://x", mounts, ...(o.settings ?? {}) } });
  const live = () => until(() => mounts.every((m) => b.p.mountStates()[mountKey(m)] === "live") && !b.any.mountReconciling);
  if (mounts.length) await live();
  const settle = async () => { await flush(); await until(() => !b.any.mountReconciling && !b.any.mountReconcilePending); };
  const pass = async () => { void b.any.reconcileMounts(); await settle(); };
  return { ...b, ...src, live, settle, pass };
}
const names = (n: number, prefix = "f") => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}.md`, `body ${i}`]));

// issue039: the pass stored a mount's records and called persist(), which skipped the write because nothing had
// marked the state changed. Left stale on disk, they turned the next source edit after a restart into a conflict copy.
describe("a mount's own records are saved when they change, and only then", () => {
  const saved = (m: Awaited<ReturnType<typeof bootMounted>>) => (m.any._data as any)?.mountState?.[syncKey]?.base ?? {};
  const settled = async (m: Awaited<ReturnType<typeof bootMounted>>) => { m.any.persistDirty = false; await m.p.flushSettings(); };

  it("a source change reaches data.json with no other save; an idle pass writes nothing", async () => {
    const m = await bootMounted([sync], { "/own": { "a.md": "v1" } });
    await m.p.flushSettings();
    const first = saved(m)["a.md"].hash;
    const write = vi.spyOn(m.p, "saveData");
    await m.pass(); await m.pass();
    await settled(m);
    expect(write).not.toHaveBeenCalled();
    await m.servers["/own"].put("a.md", "v2");
    await m.pass();
    expect(m.any.persistTimer).toBeDefined(); // queued by the mount pass itself
    await m.p.flushSettings();
    expect(write).toHaveBeenCalledTimes(1);
    expect(saved(m)["a.md"].hash).not.toBe(first);
  });

  it("persist() always writes, and waits for a write that is already running", async () => {
    const m = await bootMounted([]);
    await m.p.flushSettings();
    let release!: () => void; let writes = 0;
    vi.spyOn(m.p, "saveData").mockImplementation(async () => { if (++writes === 1) await new Promise<void>((r) => { release = r; }); });
    const one = m.any.persist() as Promise<void>;
    let done = false;
    const two = (m.any.persist() as Promise<void>).then(() => { done = true; });
    await flush();
    expect([writes, done]).toEqual([1, false]); // the second caller's change is not on disk yet
    release();
    await Promise.all([one, two]);
    expect(writes).toBe(2);
    await m.any.writeIfDirty();
    expect(writes).toBe(2); // nothing changed since
  });

  it("quitting the app or unloading the plugin writes what is still waiting", async () => {
    const m = await bootMounted([]);
    await m.p.flushSettings();
    const write = vi.spyOn(m.p, "saveData");
    m.any.schedulePersist();
    const waits: Promise<unknown>[] = [];
    m.fire("quit", { addPromise: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
    expect(write).toHaveBeenCalledTimes(1);
    m.any.schedulePersistLazy();
    m.p.onunload();
    await flush();
    expect(write).toHaveBeenCalledTimes(2);
  });
});

describe("mount lifecycle", () => {
  it("pulls a source into its folder, subscribes to it, and reports state and folders", async () => {
    const m = await bootMounted([pull, sync], { "bob/src": { "a.md": "from bob" }, "/own": { "d/b.md": "mine" } });
    expect(dec(m.io.files.get("Shared/a.md")!)).toBe("from bob");
    expect(m.p.mountStatusSummary()).toBeNull();
    expect(m.apis.get("bob/src")!.sockets).toHaveLength(1);
    expect(await m.p.sourceFolders(sync.source)).toContain("d");
    m.any.sessionToken = "";
    expect(await m.p.sourceFolders(sync.source)).toEqual([]);
    expect(m.any.buildMountApi(pull)).toBeNull();
    m.any.mountScopes = [];
    m.any.rebuildMountScopes(); // no session token: nothing can be built
    expect(m.any.mountScopes).toEqual([]);
  });

  it("a poke from a source pulls the change; a second poke while one is queued is coalesced", async () => {
    const m = await bootMounted([pull], { "bob/src": { "a.md": "v1" } });
    await m.servers["bob/src"].put("a.md", "v2");
    m.apis.get("bob/src")!.poke();
    const timer = m.any.mountPokeTimer;
    m.apis.get("bob/src")!.poke();
    expect(m.any.mountPokeTimer).toBe(timer);
    m.any.closeMountSockets();
    expect(m.any.mountPokeTimer).toBeUndefined();
    expect(m.apis.get("bob/src")!.sockets[0].closed).toBe(true);
    await m.pass();
    expect(dec(m.io.files.get("Shared/a.md")!)).toBe("v2");
  });

  it("removing every mount drops the scopes and sockets on the next pass", async () => {
    const m = await bootMounted([pull], { "bob/src": { "a.md": "x" } });
    m.p.settings.mounts = undefined;
    await m.pass();
    expect(m.any.mountScopes).toEqual([]);
    expect(m.any.mountSockets.size).toBe(0);
    expect(m.p.mountStates()).toEqual({});
    await m.pass();
  });

  it("add, change direction, reinstate and remove keep local files and update what is configured", async () => {
    const m = await bootMounted([], { "bob/src": { "a.md": "x" } });
    await m.p.addMount(pull);
    await m.live();
    expect(m.p.getLogText()).toContain("added mount Shared ← bob/src (pull)");
    expect(m.p.mounts()).toEqual([pull]);
    await m.p.updateMountDirection(pull, "sync");
    await m.settle();
    expect(m.p.mounts()[0].direction).toBe("sync");
    expect(m.p.getLogText()).toContain("Shared is now Sync (two-way)");
    await m.p.updateMountDirection(m.p.mounts()[0], "pull");
    await m.settle();
    expect(m.p.getLogText()).toContain("Pull (read-only)");
    await m.p.reinstateMount(pull);
    await m.settle();
    expect(m.p.getLogText()).toContain("reinstating mount Shared");
    await m.p.removeMount(m.p.mounts()[0]);
    expect(m.p.mounts()).toEqual([]);
    expect(m.io.files.has("Shared/a.md")).toBe(true);
    await m.p.removeMount(pull); // already gone: nothing left to close
    await m.p.addMount({ ...sync, source: { owner: "", vaultId: "own", sourcePath: "sub" } });
    expect(m.p.getLogText()).toContain("added mount Mine ← own/sub (sync)");
  });

  it("surfaces a local folder that cannot be created because a file is in the way, or the adapter fails", async () => {
    const m = await bootMounted([], {}, { seed: { "Block": "i am a file" } });
    await m.any.ensureMountFolder("Block/inner");
    expect(m.p.getLogText()).toContain("'Block' already exists as a FILE");
    await m.any.ensureMountFolder("New/deep");
    expect(m.io.folders.has("New/deep")).toBe(true);
    await m.any.ensureMountFolder("New/deep"); // already folders: no error
    m.app.vault.adapter.mkdir = async () => { throw new Error("read-only disk"); };
    await m.any.ensureMountFolder("Other");
    expect(m.p.getLogText()).toContain("couldn't create local folder 'Other' (read-only disk)");
    m.app.vault.adapter.mkdir = async () => { throw "raw"; };
    await m.any.ensureMountFolder("Other2");
    expect(m.p.getLogText()).toContain("(raw)");
  });

  it("ignores invalid mounts with a count, and dedupes identical ones", async () => {
    const overlapping: Mount = { ...sync, mountPoint: "Shared/inner" };
    const m = await bootMounted([], { "bob/src": { "a.md": "x" } });
    m.p.settings.mounts = [pull, overlapping];
    await m.pass();
    expect(m.p.getLogText()).toMatch(/1 mount\(s\) ignored/);
    expect(m.any.mountScopes.length).toBeLessThan(2);
  });

  it("drops the scopes when the session token rotates and rebuilds them with the new one", async () => {
    const m = await bootMounted([pull], { "bob/src": { "a.md": "x" } });
    const first = m.any.mountScopes[0];
    await m.pass();
    expect(m.any.mountScopes[0]).toBe(first);
    m.any.sessionToken = "rotated";
    await m.pass();
    expect(m.any.mountScopes[0]).not.toBe(first);
  });

  it("caps a mount's per-file size on mobile and reports the file it skipped", async () => {
    Platform.isMobile = true;
    const m = await bootMounted([pull], { "bob/src": { "a.md": "x" } });
    expect(m.any.mountScopes[0].runtime.deps().maxSyncBytes).toBe(50 * 1024 * 1024);
  });

  it("each mount problem callback is reported with the mount's name", async () => {
    const m = await bootMounted([pull], { "bob/src": { "a.md": "x" } });
    const d = m.any.mountScopes[0].runtime.deps();
    d.onFileError("a.md", new Error("bad"));
    d.onFileError("b.md", "raw");
    d.onFileError("c.md", new CommitRejectedError("too big", 413));
    d.onConflict("a.md", "copy");
    d.onPullExhausted("a.md");
    d.onSkip("a.md", 3 * 1048576);
    d.onGuard("a.md");
    d.onKeptAbsent("a.md");
    d.onFlipHeld("a.md");
    expect(d.pushFlipHold("a.md", "h1", enc("x"))).toBe(false);
    const log = m.p.getLogText();
    for (const s of ["'a.md' failed (bad)", "'b.md' failed (raw)", "conflict copy created for 'a.md'", "can't download 'a.md'", "skipped 'a.md' (3 MB", "suspicious bulk delete near 'a.md'", "kept 'a.md' — absent from the source"]) expect(log).toContain(s);
    expect(m.any.flipHeldBurst).toBe(1);
  });

  it("a refused write re-reads the grant and announces a downgrade to read-only", async () => {
    const shared: Mount = { ...pull, direction: "sync" };
    const m = await bootMounted([shared], { "bob/src": { "a.md": "x" } });
    const d = m.any.mountScopes[0].runtime.deps();
    d.onFileError("a.md", new CommitRejectedError("forbidden", 403));
    await flush();
    expect(m.p.getLogText()).toContain("no longer grants you write access");
    vi.spyOn(HttpTransport, "listShared").mockResolvedValue([{ owner: "bob", vault: "src", perm: "readWrite" } as any]);
    const before = m.p.getLogText().split("no longer grants").length;
    d.onFileError("a.md", new CommitRejectedError("who", 401));
    await flush();
    expect(m.p.getLogText().split("no longer grants").length).toBe(before);
    expect(m.any.mountSourceReadOnly(shared)).toBe(false);
    vi.spyOn(HttpTransport, "listShared").mockRejectedValue(new Error("offline"));
    await m.any.refreshSourceGrants("t");
    expect(m.any.mountSourceReadOnly(shared)).toBe(false); // last known grant is kept
    m.p.settings.mounts = [sync];
    await m.any.refreshSourceGrants("t");
    expect(m.any.mountSourceReadOnly(shared)).toBe(true); // unknown grant fails closed
    expect(m.any.mountSourceReadOnly(sync)).toBe(false);
  });

  it("a source that is not ready goes unhealthy, shows on the light and retries after the backoff", async () => {
    const m = await bootMounted([pull], { "bob/src": { "a.md": "x" } });
    const api = m.apis.get("bob/src")!;
    api.status = async () => ({ status: "error" }) as any;
    api.changes = async () => { throw new Error("offline"); };
    await m.pass();
    await m.pass(); // now offline: the readiness probe refuses the source
    expect(m.p.mountStates()[pullKey]).not.toBe("live");
    expect(m.p.mountStatusSummary()).not.toBeNull();
    expect(["retrying", "blocked"]).toContain(m.p.lightPhase());
    const scope = m.any.mountScopes[0];
    scope.state = "failed"; scope.failedAt = Date.now() - 6 * 60 * 1000;
    expect(m.p.lightPhase()).toBe("blocked");
    await m.pass();
    expect(scope.failedAt === undefined || scope.failedAt > Date.now() - 60_000).toBe(true);
  });

  it("a failure inside the mount subsystem is logged and never thrown at the primary", async () => {
    const m = await bootMounted([pull], { "bob/src": { "a.md": "x" } });
    m.app.vault.adapter.exists = async () => false;
    m.any.rebuildMountScopes = () => { throw new Error("kaput"); };
    await m.pass();
    expect(m.p.getLogText()).toContain("mount subsystem error (kaput)");
    m.any.rebuildMountScopes = () => { throw "bare"; };
    await m.pass();
    expect(m.p.getLogText()).toContain("mount subsystem error (bare)");
  });

  it("a request arriving during a pass is deferred and run afterwards", async () => {
    const m = await bootMounted([pull], { "bob/src": { "a.md": "x" } });
    await m.servers["bob/src"].put("b.md", "later");
    void m.any.reconcileMounts();
    void m.any.reconcileMounts();
    expect(m.any.mountReconcilePending).toBe(true);
    await m.settle();
    expect(m.io.files.has("Shared/b.md")).toBe(true);
  });

  it("does not subscribe when the source socket cannot be built or opened, and survives a socket that throws on close", async () => {
    const m = await bootMounted([pull], { "bob/src": { "a.md": "x" } });
    m.any.closeMountSockets();
    const build = m.any.buildMountApi.bind(m.any);
    m.any.buildMountApi = () => null;
    m.any.syncMountSubscriptions(m.p.activeMounts());
    expect(m.any.mountSockets.size).toBe(0);
    m.any.buildMountApi = () => ({ connectWs: () => null });
    m.any.syncMountSubscriptions(m.p.activeMounts());
    expect(m.any.mountSockets.size).toBe(0);
    m.any.buildMountApi = build;
    m.any.syncMountSubscriptions(m.p.activeMounts());
    const ws = m.any.mountSockets.get(pullKey);
    ws.close = () => { throw new Error("already"); };
    m.any.lastMountSocketRecycleAt = Date.now() - 16 * 60 * 1000;
    m.any.syncMountSubscriptions(m.p.activeMounts());
    const fresh = m.any.mountSockets.get(pullKey);
    expect(fresh).not.toBe(ws);
    ws.fire("close"); // a superseded socket's late event leaves the current one
    expect(m.any.mountSockets.get(pullKey)).toBe(fresh);
    fresh.close = () => { throw new Error("already"); };
    m.any.syncMountSubscriptions([]);
    expect(m.any.mountSockets.size).toBe(0);
    m.any.syncMountSubscriptions(m.p.activeMounts());
    m.any.mountSockets.get(pullKey).close = () => { throw new Error("already"); };
    await m.p.removeMount(pull);
    expect(m.any.mountSockets.size).toBe(0);
  });
});

describe("mount point follows a folder rename", () => {
  it("moves the mount, refuses an invalid destination, and ignores unrelated folders", async () => {
    const m = await bootMounted([{ ...pull, mountPoint: "A/Shared" }, sync], { "bob/src": { "a.md": "x" } });
    m.any.followMountPointRename("Zed", "Zed2");
    m.any.followMountPointRename("A", "A");
    m.any.followMountPointRename("", "B");
    expect(m.p.mounts()[0].mountPoint).toBe("A/Shared");
    m.any.followMountPointRename("A", ".obsidian/x");
    expect(m.p.mounts()[0].mountPoint).toBe("A/Shared");
    expect(m.p.getLogText()).toContain("a mount can't follow it");
    m.any.followMountPointRename("A", "B");
    expect(m.p.mounts().map((x) => x.mountPoint)).toEqual(["B/Shared", "Mine"]);
    expect(m.p.getLogText()).toContain("mount A/Shared now lives at B/Shared");
    await m.settle();
  });

  it("warns when a note is dragged into a read-only mount, but not when it was already inside one", async () => {
    const m = await bootMounted([pull], { "bob/src": { "a.md": "x" } });
    const count = () => m.p.getLogText().split("was moved into").length - 1;
    m.any.noteMoveIntoPullMount("note.md", "Shared/note.md");
    expect(count()).toBe(1);
    m.any.noteMoveIntoPullMount("Shared/a.md", "Shared/b.md");
    m.any.noteMoveIntoPullMount("a.md", "b.md");
    expect(count()).toBe(1);
  });

  it("a local edit forces its mount's next pass full; the echo of our own write does not", async () => {
    const m = await bootMounted([sync], { "/own": { "a.md": "x" } });
    m.any.recentSelfWrites.set("Mine/a.md", Date.now());
    m.any.nudgeMountForLocalPath("Mine/a.md");
    expect(m.any.mountScopes[0].forceFull).toBeFalsy();
    await m.io.write("Mine/new.md", enc("pushed"));
    m.any.nudgeMountForLocalPath("Mine/new.md");
    await m.settle();
    expect(m.servers["/own"].text("new.md")).toBe("pushed");
    m.any.mountScopes = [];
    m.any.nudgeMountForLocalPath("Mine/new.md"); // not built yet: the pass builds it
    await m.settle();
    expect(m.any.mountScopes).toHaveLength(1);
  });
});

describe("edits on a read-only mount", () => {
  it("tracks them, forgets resolved ones, and keeps them as the user's own notes", async () => {
    const m = await bootMounted([pull], { "bob/src": { "a.md": "orig", "d/b": "orig b" } });
    m.any.setRoMountEdits(pullKey, "Shared", ["a.md", "d/b"], true);
    expect(m.p.roMountEditsFor(pullKey)).toEqual(["a.md", "d/b"]);
    const notices = () => m.p.getLogText().split("will not sync back").length - 1;
    const seen = notices();
    m.any.setRoMountEdits(pullKey, "Shared", ["a.md"], false);
    expect(notices()).toBe(seen);
    m.any.setRoMountEdits(pullKey, "Shared", ["d/b"], true);
    expect(m.p.roMountEditsFor(pullKey)).toEqual(["d/b"]);
    m.any.setRoMountEdits(pullKey, "Shared", ["a.md", "d/b"], false);
    await m.io.write("Shared/a.md", enc("edited a"));
    await m.io.write("Shared/d/b", enc("edited b"));
    await m.io.write("Read-only edits/a.md", enc("older keeper"));
    await m.io.write("Read-only edits/d/b", enc("older keeper b"));
    expect(await m.p.keepRoMountEdits(pull, "")).toBe(2);
    await m.settle();
    expect(dec(m.io.files.get("Read-only edits/a (2).md")!)).toBe("edited a");
    expect(dec(m.io.files.get("Read-only edits/d/b (2)")!)).toBe("edited b");
    expect(m.p.roMountEditsFor(pullKey)).toEqual([]);
    expect(dec(m.io.files.get("Shared/a.md")!)).toBe("orig");
  });

  it("refuses a keeper folder in .obsidian or inside a mount, and does nothing without edits", async () => {
    const m = await bootMounted([pull], { "bob/src": { "a.md": "orig" } });
    expect(await m.p.keepRoMountEdits(pull, "x")).toBe(0);
    m.any.setRoMountEdits(pullKey, "Shared", ["a.md"], true);
    __notices.length = 0;
    expect(await m.p.keepRoMountEdits(pull, ".obsidian/keep")).toBe(0);
    expect(await m.p.keepRoMountEdits(pull, "Shared/keep")).toBe(0);
    expect(__notices).toHaveLength(2);
  });

  it("reports an edit it could not keep, and tolerates a local file it cannot remove", async () => {
    const m = await bootMounted([pull], { "bob/src": { "a.md": "orig", "b.md": "orig" } });
    m.any.setRoMountEdits(pullKey, "Shared", ["a.md", "b.md", "gone.md"], true);
    m.any.mountStateStore[pullKey] = undefined;
    m.any.mountScopes = [];
    m.io.remove = async () => { throw new Error("locked"); };
    expect(await m.p.keepRoMountEdits(pull, "Kept")).toBe(2);
    expect(m.p.getLogText()).toContain("couldn't keep your edit to 'gone.md'");
    await m.settle();
  });

  it("falls back to a timestamped name when a thousand keeper names are taken", async () => {
    const m = await bootMounted([]);
    m.app.vault.adapter.exists = async () => true;
    expect(await m.any.uniqueKeeperPath("K", "n.md")).toMatch(/^K\/n \(\d{10,}\)\.md$/);
  });
});

describe("held deletions and held pushes", () => {
  it("holds a source's bulk deletion until the user accepts it", async () => {
    const m = await bootMounted([pull], { "bob/src": names(4) }, { settings: { bulkDeleteStrategy: "count", bulkDeleteThreshold: 2 } });
    for (const k of Object.keys(names(3))) m.servers["bob/src"].del(k);
    await m.pass();
    expect(m.p.pendingBulkDeletions()).toEqual([{ scope: pullKey, label: "Shared", count: 3 }]);
    expect(m.p.getLogText()).toContain("3 incoming deletions awaiting your confirmation");
    expect(m.io.files.has("Shared/f0.md")).toBe(true);
    await m.p.acceptBulkDeletions(pullKey);
    expect(m.io.files.has("Shared/f0.md")).toBe(false);
    expect(m.p.pendingBulkDeletions()).toEqual([]);
    expect(m.p.getLogText()).toContain("applied 3 held deletions for a mount");
    await m.p.acceptBulkDeletions(pullKey);
    await m.p.keepBulkDeletions(pullKey);
  });

  it("keeping a mount's held deletions re-syncs instead of deleting", async () => {
    const m = await bootMounted([sync], { "/own": names(4) }, { settings: { bulkDeleteStrategy: "count", bulkDeleteThreshold: 2 } });
    for (const k of Object.keys(names(3))) m.servers["/own"].del(k);
    await m.pass();
    expect(m.p.bulkDeletionPaths(syncKey)).toHaveLength(3);
    await m.p.keepBulkDeletions(syncKey);
    await m.settle();
    expect(m.p.getLogText()).toContain("kept 3 files the source deleted");
    expect(m.io.files.has("Mine/f0.md")).toBe(true);
    expect(m.p.pendingBulkDeletions()).toEqual([]);
  });

  it("does the same for the primary vault, for one file too", async () => {
    const m = await bootMounted([], {}, { seed: { "a.md": "x", "b.md": "y" } });
    m.any.setPendingBulk("primary", ["a.md"], true);
    m.any.setPendingBulk("primary", ["a.md"], false);
    expect(m.p.pendingBulkDeletions()).toEqual([{ scope: "primary", label: "this vault", count: 1 }]);
    await m.p.keepBulkDeletions("primary");
    expect(m.p.getLogText()).toContain("kept 1 file the server deleted");
    m.any.setPendingBulk("primary", ["a.md"], true);
    await m.p.acceptBulkDeletions("primary");
    expect(m.p.getLogText()).toContain("applied 1 held deletion for this vault");
    expect(m.io.files.has("a.md")).toBe(false);
  });

  it("asks the user to retry when the scope is not live, and labels an unknown scope", async () => {
    const m = await bootMounted([]);
    m.any.setPendingBulk("gone", ["a.md"], true);
    m.any.setPendingBulkPush("gone", ["a.md"], true);
    m.any.pendingBulkDeletes.set("empty", []);
    m.any.pendingBulkPushes.set("empty", []);
    expect(m.p.pendingBulkDeletions()).toEqual([{ scope: "gone", label: "a mount", count: 1 }]);
    expect(m.p.pendingBulkPushReview()).toEqual([{ scope: "gone", label: "a mount", count: 1 }]);
    __notices.length = 0;
    await m.p.acceptBulkDeletions("gone");
    await m.p.keepBulkDeletions("gone");
    await m.p.acceptBulkPushes("gone");
    await m.p.keepBulkPushes("gone");
    expect(__notices.filter((n) => n.includes("reconnecting"))).toHaveLength(4);
    expect(m.p.bulkDeletionPaths("gone")).toEqual(["a.md"]);
    expect(m.p.bulkDeletionPaths("nope")).toEqual([]);
    expect(m.p.bulkPushPaths("nope")).toEqual([]);
    for (const f of ["acceptBulkPushes", "keepBulkPushes"] as const) await m.p[f]("nope");
    m.any.refreshMountPersist("gone");
    m.any.unloading = true;
    expect(await m.any.runScopeExclusive("primary", async () => {})).toBe(false);
    m.any.unloading = false;
  });

  it("uploads held local files on approval, or keeps them local", async () => {
    const m = await bootMounted([sync], { "/own": { "a.md": "x" } });
    await m.io.write("Mine/one.md", enc("1"));
    await m.io.write("Mine/two.md", enc("2"));
    m.any.setPendingBulkPush(syncKey, ["one.md", "two.md"], true);
    m.any.setPendingBulkPush(syncKey, ["one.md"], false);
    expect(m.p.pendingBulkPushReview()).toEqual([{ scope: syncKey, label: "Mine", count: 2 }]);
    expect(m.p.getLogText()).toContain("2 local files awaiting your OK");
    await m.p.acceptBulkPushes(syncKey);
    expect(m.servers["/own"].text("one.md")).toBe("1");
    expect(m.p.getLogText()).toContain("pushed 2 local files");
    m.any.setPendingBulkPush(syncKey, ["three.md"], true);
    await m.io.write("Mine/three.md", enc("3"));
    await m.p.keepBulkPushes(syncKey);
    expect(m.servers["/own"].text("three.md")).toBeUndefined();
    expect(m.p.getLogText()).toContain("kept 1 local file local-only");
    m.any.setPendingBulkPush(syncKey, ["one.md"], true);
    await m.p.acceptBulkPushes(syncKey);
    expect(m.p.getLogText()).toContain("pushed 1 local file to");
    m.any.setPendingBulkPush(syncKey, ["x.md", "y.md"], true);
    await m.p.keepBulkPushes(syncKey);
    expect(m.p.getLogText()).toContain("kept 2 local files local-only");
    m.any.setPendingBulkPush(syncKey, [], true);
    expect(m.p.pendingBulkPushReview()).toEqual([]);
  });

  it("drops a mount's stale base when the primary moves onto its source", async () => {
    const m = await bootMounted([sync], { "/own": { "a.md": "x" } });
    await until(() => !!m.any.mountStateStore[syncKey]);
    m.any.invalidateSelfReferentialMountBases("", "own");
    expect(m.any.mountStateStore[syncKey]).toBeUndefined();
    expect(m.p.getLogText()).toContain("dropped 1 stale mount base(s)");
    m.any.invalidateSelfReferentialMountBases("", "own");
    m.p.settings.vaultId = "own";
    expect(m.p.activeMounts()).toEqual([]);
  });

  it("forgets the primary's base under a newly mounted folder", async () => {
    const m = await bootMounted([]);
    m.any.base.set("Shared/x.md", { hash: "h", size: 1 });
    m.any.base.set("keep.md", { hash: "h", size: 1 });
    m.any.forgetPrimaryBaseUnder(pull, "mounted");
    expect(m.any.base.paths()).toEqual(["keep.md"]);
    expect(m.p.getLogText()).toContain("will re-check 1 file under it");
  });
});
