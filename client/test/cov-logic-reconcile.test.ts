import { describe, it, expect } from "vitest";
import {
  reconcileAll, reconcileDelta, reconcileLocalConfig, reconcilePath, switchTo, resolveConfigConflict,
  applyHeldDeletions, keepHeldDeletions, applyHeldPushes, keepHeldPushes, isTransferEffect, isConnectionError,
  ReconcileDeps, STREAM_MIN_BYTES, MAX_PULL_RETRIES,
} from "../src/reconcile";
import { BaseStore, isConflictCopy } from "../src/base";
import { SyncApi, VaultIo, ChunkCache, pushFile } from "../src/sync";
import { sha256hex } from "../src/chunker";
import { identityKey, setPathViolationHandler } from "../src/pathidentity";
import { ChangesResponse, CommitConflictError, CommitRejectedError, CommitRequest, FileMeta } from "../src/protocol";

// Behaviour tests for the failure and edge routes of reconcile.ts: racing edits, held pushes, switch
// failures and the enabled-plugin union. Every test drives the real engine over in-memory fakes.

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const CFG = ".obsidian/app.json";
const PLUGINS = ".obsidian/community-plugins.json";

function fakeServer() {
  const chunks = new Map<string, Uint8Array>();
  const files = new Map<string, FileMeta>();
  const deletions: { path: string; version: number }[] = [];
  let version = 1;
  const api: SyncApi = {
    async changes(since) { return { version, upserts: [...files.values()].filter((f) => f.version > since), deletes: deletions.filter((d) => d.version > since) } as ChangesResponse; },
    async fileMeta(p) { return files.get(p) ?? null; },
    async missing(hs) { return hs.filter((h) => !chunks.has(h)); },
    async getChunk(h) { return chunks.get(h)!; },
    async putChunk(h, b) { chunks.set(h, b); },
    async commit(r: CommitRequest) { const m: FileMeta = { ...r, version: ++version }; files.set(r.path, m); return m; },
    async deleteFile(p) { if (files.delete(p)) deletions.push({ path: p, version: ++version }); },
  };
  return { api, chunks, files, deletions };
}
type Io = VaultIo & { m: Map<string, Uint8Array> };
function fakeIo(seed: Record<string, string> = {}, stream = true): Io {
  const m = new Map<string, Uint8Array>(Object.entries(seed).map(([k, v]) => [k, enc(v)]));
  const io: Io = {
    m,
    async list() { return new Map([...m].map(([k, v]) => [k, { mtime: 0, size: v.length }])); },
    async read(p) { const b = m.get(p); if (!b) throw new Error("ENOENT"); return b; },
    async write(p, b) { m.set(p, b); },
    async remove(p) { m.delete(p); },
  };
  if (stream) {
    io.appendWrite = async (p) => {
      let buf: Uint8Array | null = null;
      return {
        append: async (b) => { buf = b.slice(); }, // the large fixtures are a single chunk
        close: async () => { m.set(p, buf ?? new Uint8Array(0)); },
        abort: async () => {},
      };
    };
  }
  return io;
}
function deps(api: SyncApi, io: VaultIo, extra: Partial<ReconcileDeps> = {}): ReconcileDeps {
  return { api, io, base: new BaseStore(), cache: new Map() as ChunkCache, state: { version: 0 }, device: "Dev", ...extra };
}
async function serverPut(api: SyncApi, path: string, text: string) {
  await pushFile({ api, io: fakeIo({ [path]: text }), state: { version: 0 }, cache: new Map() as ChunkCache }, path);
}
const copies = (io: Io) => [...io.m.keys()].filter((p) => isConflictCopy(p));
const text = (io: Io, p: string) => dec(io.m.get(p)!);
// Rewrite `path` locally the first time the engine downloads a chunk: a save racing the transfer.
function editDuringFetch(srv: ReturnType<typeof fakeServer>, io: Io, path: string, body: string | null) {
  const raw = srv.api.getChunk.bind(srv.api);
  let done = false;
  srv.api.getChunk = async (h) => {
    if (!done) { done = true; if (body === null) io.m.delete(path); else io.m.set(path, enc(body)); }
    return raw(h);
  };
}
// A single-chunk remote file big enough to take the streamed path.
async function putLarge(srv: ReturnType<typeof fakeServer>, path: string) {
  const bytes = new Uint8Array(STREAM_MIN_BYTES);
  const h = await sha256hex(bytes);
  srv.chunks.set(h, bytes);
  await srv.api.commit({ path, hash: h, size: bytes.length, mtime: 0, chunks: [h] });
  return h;
}

describe("isTransferEffect", () => {
  it.each(["push", "pull", "restore", "removeLocal", "deleteRemote", "mergeOrConflict"] as const)("%s moves data", (k) => {
    expect(isTransferEffect(k)).toBe(true);
  });
  it.each(["noop", "setBaseInSync", "clearBase", "reportReadOnly", "reportReadOnlyCopy", "reportGuard", "reportPushGuard", "keptAbsentReadOnly"] as const)("%s is bookkeeping only", (k) => {
    expect(isTransferEffect(k)).toBe(false);
  });
});

describe("isConnectionError", () => {
  it("classifies a thrown non-Error value by its text", () => {
    expect(isConnectionError("net::ERR_NAME_NOT_RESOLVED")).toBe(true);
    expect(isConnectionError("disk full")).toBe(false);
  });
});

describe("racing local edits during a pull", () => {
  it("removes the orphaned conflict copy when the write that follows it fails", async () => {
    const srv = fakeServer(); const io = fakeIo();
    await serverPut(srv.api, "n.md", "v1\n");
    const errors: string[] = [];
    const d = deps(srv.api, io, { onFileError: (p) => errors.push(p) });
    await reconcileAll(d);
    await serverPut(srv.api, "n.md", "v2 from server\n");
    d.cache.clear();
    editDuringFetch(srv, io, "n.md", "raced local edit\n");
    const write = io.write.bind(io);
    io.write = async (p, b) => { if (p === "n.md") throw new Error("disk full"); await write(p, b); };
    await reconcileAll(d);
    expect(errors).toEqual(["n.md"]);
    expect(text(io, "n.md")).toBe("raced local edit\n"); // the only copy of the edit is untouched
    expect(copies(io)).toEqual([]); // the redundant duplicate was cleaned up
  });

  it("leaves a config file rewritten mid-pull for adjudication instead of overwriting it", async () => {
    const srv = fakeServer(); const io = fakeIo();
    await serverPut(srv.api, CFG, "{\"a\":1}");
    const conflicts: string[] = [];
    const d = deps(srv.api, io, { onConfigConflict: (p) => conflicts.push(p) });
    await reconcileAll(d);
    await serverPut(srv.api, CFG, "{\"a\":2}");
    editDuringFetch(srv, io, CFG, "{\"a\":99}");
    await reconcileAll(d);
    expect(text(io, CFG)).toBe("{\"a\":99}");
    expect(conflicts).toEqual([CFG]);
    expect(copies(io)).toEqual([]); // config never gets a note-style copy
  });

  it("preserves a file created at an expected-absent path while it was downloading", async () => {
    const srv = fakeServer(); const io = fakeIo();
    await serverPut(srv.api, "new.md", "from server\n");
    const d = deps(srv.api, io);
    editDuringFetch(srv, io, "new.md", "typed locally\n");
    await reconcileAll(d);
    expect(text(io, "new.md")).toBe("from server\n");
    expect(copies(io)).toHaveLength(1);
    expect(text(io, copies(io)[0])).toBe("typed locally\n");
  });

  it("merges from the decision-time bytes when the local file vanishes during the fetch", async () => {
    const srv = fakeServer(); const io = fakeIo();
    await serverPut(srv.api, "n.md", "one\ntwo\nthree\n");
    const d = deps(srv.api, io);
    await reconcileAll(d);
    io.m.set("n.md", enc("ONE\ntwo\nthree\n"));
    await serverPut(srv.api, "n.md", "one\ntwo\nTHREE\n");
    d.cache.clear();
    editDuringFetch(srv, io, "n.md", null);
    await reconcileAll(d);
    expect(text(io, "n.md")).toBe("ONE\ntwo\nTHREE\n");
  });
});

describe("config scan (reconcileLocalConfig)", () => {
  it("skips a config path this device does not accept", async () => {
    const srv = fakeServer(); const io = fakeIo({ [CFG]: "{}" });
    await reconcileLocalConfig(deps(srv.api, io, { accepts: () => false }));
    expect(srv.files.size).toBe(0);
  });

  it("reports an unreadable never-synced config file without stamping a base for it", async () => {
    const srv = fakeServer(); const io = fakeIo({ [CFG]: "{}" });
    io.read = async () => { throw new Error("locked"); };
    const d = deps(srv.api, io);
    await reconcileLocalConfig(d);
    expect(d.base.get(CFG)).toBeUndefined();
    expect(srv.files.size).toBe(0);
  });

  it("aborts on a connection failure rather than logging it against the file", async () => {
    const srv = fakeServer(); const io = fakeIo({ [CFG]: "{}" });
    srv.api.fileMeta = async () => { throw new Error("connect ECONNREFUSED"); };
    const errors: string[] = [];
    await expect(reconcileLocalConfig(deps(srv.api, io, { onFileError: (p) => errors.push(p) }))).rejects.toThrow("ECONNREFUSED");
    expect(errors).toEqual([]);
  });
});

describe("same-file spellings", () => {
  it("adopts the server spelling for every re-cased local file in one pass", async () => {
    const srv = fakeServer();
    await serverPut(srv.api, "a.md", "A\n");
    await serverPut(srv.api, "b.md", "B\n");
    const io = fakeIo({ "A.md": "A\n", "B.md": "B\n" });
    const aliased: [string, string][] = [];
    const d = deps(srv.api, io, { caseInsensitivePaths: true, onPathAliased: (from, to) => aliased.push([from, to]) });
    await reconcileAll(d);
    expect(aliased).toEqual([["A.md", "a.md"], ["B.md", "b.md"]]);
    expect([...srv.files.keys()].sort()).toEqual(["a.md", "b.md"]); // no second spelling pushed
  });

  it("keeps a previously held identity held on a delta pass and transfers neither spelling", async () => {
    const srv = fakeServer(); const io = fakeIo();
    await serverPut(srv.api, "N.md", "upper\n");
    await serverPut(srv.api, "n.md", "lower\n");
    const held = new Set<string>();
    const d = deps(srv.api, io, { caseInsensitivePaths: true, ambiguousPaths: held });
    const previous = setPathViolationHandler(() => {});
    try {
      await reconcileDelta(d, await srv.api.changes(0));
      expect(held.size).toBe(1);
      await reconcileDelta(d, await srv.api.changes(0));
      expect(held.size).toBe(1);
      expect(io.m.size).toBe(0);
    } finally { setPathViolationHandler(previous); }
  });

  it("settles both the reported and canonical spelling when a held path gets an event", async () => {
    const srv = fakeServer(); const io = fakeIo();
    const base = new BaseStore(); base.set("n.md", { hash: "x" });
    const settled: string[] = [];
    const d = deps(srv.api, io, {
      base, caseInsensitivePaths: true,
      ambiguousPaths: new Set([identityKey("n.md", { caseInsensitive: true, normInsensitive: false })]),
      onPathSettled: (p) => settled.push(p),
    });
    await reconcilePath(d, "N.md");
    expect(settled).toEqual(["n.md", "N.md"]);
  });

  it("does not offer a local file this device excludes as a declined server file", async () => {
    const srv = fakeServer(); const io = fakeIo({ "private.md": "mine\n" });
    const declined: string[][] = [];
    await reconcileAll(deps(srv.api, io, { accepts: () => false, onDeclined: (p) => declined.push(p) }));
    expect(declined).toEqual([]);
    expect(srv.files.size).toBe(0);
  });
});

describe("resolving held batches", () => {
  it("applying held deletions removes what it can, reports the rest and keeps their base", async () => {
    const io = fakeIo({ "a.md": "a", "b.md": "b" });
    const errors: string[] = []; let changed = 0;
    const d = deps(fakeServer().api, io, { onFileError: (p) => errors.push(p), onBaseChanged: () => changed++ });
    d.base.set("a.md", { hash: "1" }); d.base.set("b.md", { hash: "2" });
    const remove = io.remove.bind(io);
    io.remove = async (p) => { if (p === "b.md") throw new Error("locked"); await remove(p); };
    await applyHeldDeletions(d, ["a.md", "b.md"]);
    expect([...io.m.keys()]).toEqual(["b.md"]);
    expect(d.base.get("a.md")).toBeUndefined();
    expect(d.base.get("b.md")).toEqual({ hash: "2" });
    expect(errors).toEqual(["b.md"]);
    expect(changed).toBe(1);
  });

  it("an empty batch does not dirty the base", async () => {
    let changed = 0;
    const d = deps(fakeServer().api, fakeIo(), { onBaseChanged: () => changed++ });
    await applyHeldDeletions(d, []);
    keepHeldDeletions(d, []);
    await applyHeldPushes(d, []);
    await keepHeldPushes(d, []);
    expect(changed).toBe(0);
  });

  it("keeping held deletions forgets the ancestor so the files count as new again", () => {
    let changed = 0;
    const d = deps(fakeServer().api, fakeIo(), { onBaseChanged: () => changed++ });
    d.base.set("a.md", { hash: "1" });
    keepHeldDeletions(d, ["a.md"]);
    expect(d.base.get("a.md")).toBeUndefined();
    expect(changed).toBe(1);
  });

  it("pushing held files uploads the readable ones and reports the missing one", async () => {
    const srv = fakeServer(); const io = fakeIo({ "a.md": "a\n" });
    const errors: string[] = [];
    const d = deps(srv.api, io, { onFileError: (p) => errors.push(p) });
    await applyHeldPushes(d, ["gone.md", "a.md"]);
    expect([...srv.files.keys()]).toEqual(["a.md"]);
    expect(errors).toEqual(["gone.md"]);
    expect(d.base.get("a.md")?.text).toBe("a\n");
  });

  it("keeping held files local records no base for one that vanished meanwhile", async () => {
    const io = fakeIo({ "a.md": "a\n" });
    const d = deps(fakeServer().api, io);
    await keepHeldPushes(d, ["gone.md", "a.md"]);
    expect(d.base.get("gone.md")).toBeUndefined();
    expect(d.base.get("a.md")?.text).toBe("a\n");
  });

  it("stamps no base when the tombstone screen is offline", async () => {
    const srv = fakeServer();
    srv.api.changes = async () => { throw new Error("fetch failed"); };
    const d = deps(srv.api, fakeIo({ "a.md": "a\n" }));
    await keepHeldPushes(d, ["a.md"]);
    expect(d.base.get("a.md")).toBeUndefined();
  });
});

describe("enabled-plugin list", () => {
  const ids = (io: Io) => JSON.parse(text(io, PLUGINS)) as string[];

  it("unions the two sides on first contact and publishes the union", async () => {
    const srv = fakeServer(); const io = fakeIo({ [PLUGINS]: "[\"mine\"]" });
    await serverPut(srv.api, PLUGINS, "[\"theirs\"]");
    const d = deps(srv.api, io);
    await reconcileAll(d);
    expect(ids(io)).toEqual(["mine", "theirs"]);
    expect(JSON.parse(dec(srv.chunks.get(srv.files.get(PLUGINS)!.chunks[0])!))).toEqual(["mine", "theirs"]);
  });

  it("unions when both sides changed since the last sync", async () => {
    const srv = fakeServer(); const io = fakeIo();
    await serverPut(srv.api, PLUGINS, "[\"a\"]");
    const d = deps(srv.api, io);
    await reconcileAll(d);
    io.m.set(PLUGINS, enc("[\"a\",\"local\"]"));
    await serverPut(srv.api, PLUGINS, "[\"a\",\"remote\"]");
    await reconcileAll(d);
    expect(ids(io)).toEqual(["a", "local", "remote"]);
  });

  it("restores the server list when the local file was deleted but the server edited it", async () => {
    const srv = fakeServer(); const io = fakeIo();
    await serverPut(srv.api, PLUGINS, "[\"a\"]");
    const resolved: string[] = [];
    const d = deps(srv.api, io, { onConfigResolved: (p) => resolved.push(p) });
    await reconcileAll(d);
    io.m.delete(PLUGINS);
    await serverPut(srv.api, PLUGINS, "[\"a\",\"b\"]");
    resolved.length = 0;
    await reconcileAll(d);
    expect(ids(io)).toEqual(["a", "b"]);
    expect(resolved).toEqual([PLUGINS]);
  });

  it("treats an empty local or remote file as an empty list", async () => {
    const srv = fakeServer(); const io = fakeIo({ [PLUGINS]: " " });
    await serverPut(srv.api, PLUGINS, "[\"a\"]");
    await reconcileAll(deps(srv.api, io));
    expect(ids(io)).toEqual(["a"]);

    const srv2 = fakeServer(); const io2 = fakeIo({ [PLUGINS]: "[\"keep\"]" });
    await serverPut(srv2.api, PLUGINS, " ");
    await reconcileAll(deps(srv2.api, io2));
    expect(ids(io2)).toEqual(["keep"]);
  });

  it("on a read-only share keeps the union locally and leaves the server alone", async () => {
    const srv = fakeServer(); const io = fakeIo({ [PLUGINS]: "[\"mine\"]" });
    await serverPut(srv.api, PLUGINS, "[\"theirs\"]");
    const before = srv.files.get(PLUGINS)!.version;
    await reconcileAll(deps(srv.api, io, { readOnly: true }));
    expect(ids(io)).toEqual(["mine", "theirs"]);
    expect(srv.files.get(PLUGINS)!.version).toBe(before);
  });

  it("falls back to adjudication when a side is not a list of ids", async () => {
    const srv = fakeServer(); const io = fakeIo({ [PLUGINS]: "{\"not\":\"a list\"}" });
    await serverPut(srv.api, PLUGINS, "[\"theirs\"]");
    const conflicts: string[] = [];
    await reconcileAll(deps(srv.api, io, { onConfigConflict: (p) => conflicts.push(p) }));
    expect(conflicts).toEqual([PLUGINS]);
    expect(text(io, PLUGINS)).toBe("{\"not\":\"a list\"}");
  });

  it("pushes a purely local change as an ordinary file", async () => {
    const srv = fakeServer(); const io = fakeIo();
    await serverPut(srv.api, PLUGINS, "[\"a\",\"b\"]");
    const d = deps(srv.api, io);
    await reconcileAll(d);
    io.m.set(PLUGINS, enc("[\"a\"]")); // disabled b on this device
    await reconcileAll(d);
    expect(ids(io)).toEqual(["a"]);
    expect(dec(srv.chunks.get(srv.files.get(PLUGINS)!.chunks[0])!)).toBe("[\"a\"]");
  });
});

describe("rewrite-loop hold", () => {
  const diverge = async (localEdit: string, remoteEdit: string, extra: Partial<ReconcileDeps> = {}) => {
    const srv = fakeServer(); const io = fakeIo();
    await serverPut(srv.api, "n.md", "one\ntwo\nthree\n");
    const held: string[] = [];
    const d = deps(srv.api, io, { onFlipHeld: (p) => held.push(p), ...extra });
    await reconcileAll(d);
    d.pushFlipHold = () => true;
    io.m.set("n.md", enc(localEdit));
    await serverPut(srv.api, "n.md", remoteEdit);
    await reconcileAll(d);
    return { srv, io, held, d };
  };

  it("holds a push when only the local side really changed", async () => {
    const { srv, io, held } = await diverge("one\nEDIT\nthree\n", "one\r\ntwo\r\nthree\r\n");
    expect(held).toEqual(["n.md"]);
    expect(text(io, "n.md")).toBe("one\nEDIT\nthree\n");
    expect(dec(srv.chunks.get(srv.files.get("n.md")!.chunks[0])!)).toBe("one\r\ntwo\r\nthree\r\n");
  });

  it("holds the push of a clean merge without writing anything", async () => {
    const { srv, io, held } = await diverge("ONE\ntwo\nthree\n", "one\ntwo\nTHREE\n");
    expect(held).toEqual(["n.md"]);
    expect(text(io, "n.md")).toBe("ONE\ntwo\nthree\n");
    expect(dec(srv.chunks.get(srv.files.get("n.md")!.chunks[0])!)).toBe("one\ntwo\nTHREE\n");
  });

  it("conflict-copies a divergence whose ancestor text was not kept", async () => {
    const srv = fakeServer(); const io = fakeIo({ "n.md": "local\n" });
    await serverPut(srv.api, "n.md", "remote\n");
    const d = deps(srv.api, io);
    d.base.set("n.md", { hash: "hash-only-ancestor" });
    await reconcileAll(d);
    expect(text(io, "n.md")).toBe("remote\n");
    expect(copies(io).map((c) => text(io, c))).toEqual(["local\n"]);
  });
});

describe("restoring a file the server lost (no tombstone)", () => {
  const lost = async () => {
    const srv = fakeServer(); const io = fakeIo();
    await serverPut(srv.api, "n.md", "kept\n");
    const held: string[] = [];
    const rejected = new Map<string, string>();
    const errors: unknown[] = [];
    const d = deps(srv.api, io, {
      rejectedPushes: rejected, onPushHeld: (p) => held.push(`push:${p}`), onFlipHeld: (p) => held.push(`flip:${p}`),
      onFileError: (_p, e) => errors.push(e),
    });
    await reconcileAll(d);
    srv.files.delete("n.md");
    return { srv, d, held, rejected, errors };
  };

  it("does not re-upload content the server already refused", async () => {
    const { srv, d, held, errors } = await lost();
    let commits = 0;
    srv.api.commit = async () => { commits++; throw new CommitRejectedError("bad path", 400); };
    await reconcileAll(d);
    await reconcileAll(d);
    expect(commits).toBe(1);
    expect(held).toEqual(["push:n.md"]);
    expect(errors).toHaveLength(1);
  });

  it("does not remember a conflict as a refusal, so it is retried", async () => {
    const { srv, d, rejected } = await lost();
    srv.api.commit = async () => { throw new CommitConflictError("raced"); };
    await reconcileAll(d);
    expect(rejected.size).toBe(0);
  });

  it("holds a restore that is part of a rewrite loop", async () => {
    const { srv, d, held } = await lost();
    d.pushFlipHold = () => true;
    await reconcileAll(d);
    expect(held).toEqual(["flip:n.md"]);
    expect(srv.files.has("n.md")).toBe(false);
  });

  it("a cosmetic-only local change without a stat source pushes nothing", async () => {
    const srv = fakeServer(); const io = fakeIo();
    await serverPut(srv.api, "n.md", "a\nb\n");
    const d = deps(srv.api, io);
    await reconcileAll(d);
    const v = srv.files.get("n.md")!.version;
    io.m.set("n.md", enc("a\r\nb\r\n"));
    await reconcilePath(d, "n.md");
    expect(srv.files.get("n.md")!.version).toBe(v);
  });
});

describe("resolveConfigConflict", () => {
  it("adopting a remote removal deletes the local file and its base", async () => {
    const io = fakeIo({ [CFG]: "{}" });
    const d = deps(fakeServer().api, io);
    d.base.set(CFG, { hash: "x" });
    await resolveConfigConflict(d, CFG, "remote");
    expect(io.m.has(CFG)).toBe(false);
    expect(d.base.get(CFG)).toBeUndefined();
  });

  it("streams a large remote winner to disk over the local copy", async () => {
    const srv = fakeServer(); const io = fakeIo({ "big.bin": "old" });
    const h = await putLarge(srv, "big.bin");
    const d = deps(srv.api, io);
    await resolveConfigConflict(d, "big.bin", "remote");
    expect(io.m.get("big.bin")!.length).toBe(STREAM_MIN_BYTES);
    expect(d.base.get("big.bin")).toEqual({ hash: h });
  });
});

describe("switchTo failures and limits", () => {
  it("refuses an upload switch on a read-only share and deletes nothing", async () => {
    const srv = fakeServer(); await serverPut(srv.api, "r.md", "r\n");
    const d = deps(srv.api, fakeIo({ "l.md": "l\n" }), { readOnly: true });
    await expect(switchTo(d, "upload")).rejects.toThrow("read-only");
    expect([...srv.files.keys()]).toEqual(["r.md"]);
  });

  it("download ignores remote files this device does not accept", async () => {
    const srv = fakeServer(); await serverPut(srv.api, "yes.md", "y\n"); await serverPut(srv.api, "no.md", "n\n");
    const io = fakeIo();
    await switchTo(deps(srv.api, io, { accepts: (p) => p !== "no.md" }), "download");
    expect([...io.m.keys()]).toEqual(["yes.md"]);
  });

  it("download skips a large file it cannot stream", async () => {
    const srv = fakeServer(); await putLarge(srv, "big.bin");
    const io = fakeIo({}, false);
    const skipped: [string, number][] = [];
    await switchTo(deps(srv.api, io, { maxSyncBytes: 10, onSkip: (p, n) => skipped.push([p, n]) }), "download");
    expect(skipped).toEqual([["big.bin", STREAM_MIN_BYTES]]);
    expect(io.m.size).toBe(0);
  });

  it("download aborts the whole switch when the server is unreachable", async () => {
    const srv = fakeServer(); await serverPut(srv.api, "a.md", "a\n");
    srv.api.getChunk = async () => { throw new Error("getaddrinfo ENOTFOUND host"); };
    const errors: string[] = [];
    const d = deps(srv.api, fakeIo({ "local.md": "l\n" }), { onFileError: (p) => errors.push(p) });
    await expect(switchTo(d, "download")).rejects.toThrow("ENOTFOUND");
    expect(errors).toEqual([]);
  });

  it("download restores the old base for a failed file and holds the cursor below it", async () => {
    const srv = fakeServer(); await serverPut(srv.api, "a.md", "a\n");
    srv.api.getChunk = async () => { throw new Error("corrupt"); };
    const d = deps(srv.api, fakeIo({ "a.md": "old\n" }), { onFileError: () => {} });
    d.base.set("a.md", { hash: "previous" });
    await switchTo(d, "download");
    expect(d.base.get("a.md")).toEqual({ hash: "previous" });
    expect(d.state.version).toBe(srv.files.get("a.md")!.version - 1);
  });

  it("download gives up holding the cursor once the retry budget is spent", async () => {
    const srv = fakeServer(); await serverPut(srv.api, "a.md", "a\n");
    srv.api.getChunk = async () => { throw new Error("corrupt"); };
    const version = srv.files.get("a.md")!.version;
    const exhausted: string[] = [];
    // switchTo clears the budget first, so the spent count is installed once the manifest is fetched.
    const budget = new Map<string, { version: number; count: number }>();
    const changes = srv.api.changes.bind(srv.api);
    srv.api.changes = async (s) => { budget.set("a.md", { version, count: MAX_PULL_RETRIES - 1 }); return changes(s); };
    const d = deps(srv.api, fakeIo(), { retryBudget: budget, onPullExhausted: (p) => exhausted.push(p), onFileError: () => {} });
    await switchTo(d, "download");
    expect(exhausted).toEqual(["a.md"]);
    expect(d.state.version).toBe(version);
  });

  it("download keeps an oversize local file the target lacks", async () => {
    const srv = fakeServer(); await serverPut(srv.api, "a.md", "a\n");
    const io = fakeIo({ "huge.md": "0123456789012345", "a.md": "a\n" });
    const skipped: string[] = [];
    await switchTo(deps(srv.api, io, { maxSyncBytes: 10, onSkip: (p) => skipped.push(p) }), "download");
    expect(skipped).toEqual(["huge.md"]);
    expect(io.m.has("huge.md")).toBe(true);
  });

  it("upload leaves excluded and oversize local files off the server", async () => {
    const srv = fakeServer();
    const io = fakeIo({ "ok.md": "ok", "private.md": "no", "huge.md": "0123456789012345" });
    const skipped: string[] = [];
    await switchTo(deps(srv.api, io, { maxSyncBytes: 10, accepts: (p) => p !== "private.md", onSkip: (p) => skipped.push(p) }), "upload");
    expect([...srv.files.keys()]).toEqual(["ok.md"]);
    expect(skipped).toEqual(["huge.md"]);
  });

  it("upload reports a server-side delete failure against that file", async () => {
    const srv = fakeServer(); await serverPut(srv.api, "gone.md", "g\n");
    srv.api.deleteFile = async () => { throw new Error("HTTP 500"); };
    const errors: string[] = [];
    await switchTo(deps(srv.api, fakeIo(), { onFileError: (p) => errors.push(p) }), "upload");
    expect(errors).toEqual(["gone.md"]);
    expect(srv.files.has("gone.md")).toBe(true);
  });

  it("upload aborts when the server drops during the delete phase", async () => {
    const srv = fakeServer(); await serverPut(srv.api, "gone.md", "g\n");
    srv.api.deleteFile = async () => { throw new Error("socket: ECONNRESET"); };
    await expect(switchTo(deps(srv.api, fakeIo()), "upload")).rejects.toThrow("ECONNRESET");
  });
});
