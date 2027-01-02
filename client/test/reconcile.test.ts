import { describe, it, expect } from "vitest";
import { decide, sameIgnoringEol, isConnectionError, reconcileAll, reconcileDelta, reconcileLocalConfig, reconcilePath, switchTo, resolveConfigConflict, ReconcileDeps, bulkDeleteHold, MAX_BASE_TEXT_BYTES, MAX_PULL_RETRIES, decideReconcileMode } from "../src/reconcile";
import { BaseStore, conflictCopyName, originalOfConflictCopy, isConflictCopy, deriveNoteConflicts } from "../src/base";
import { SyncApi, VaultIo, SyncState, ChunkCache, pushFile } from "../src/sync";
import { sha256hex } from "../src/chunker";
import { ChangesResponse, CommitConflictError, CommitRejectedError, CommitRequest, FileMeta } from "../src/protocol";
import { isSafeVaultPath } from "../src/pathsafe";
import { FlipGuard, shapeOf } from "../src/flipguard";
import { PathIdentityError, PathViolation, setPathViolationHandler } from "../src/pathidentity";

const H = (h: string) => ({ hash: h });
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

describe("decide", () => {
  it("local-only new -> push", () => expect(decide(H("a"), null, null)).toBe("push"));
  it("remote-only new -> pull", () => expect(decide(null, null, H("b"))).toBe("pull"));
  it("equal both sides -> in-sync", () => expect(decide(H("x"), H("x"), H("x"))).toBe("in-sync"));
  it("pre-existing divergence, no base -> conflict-copy", () => expect(decide(H("a"), null, H("b"))).toBe("conflict-copy"));
  it("only remote changed -> pull", () => expect(decide(H("a"), H("a"), H("b"))).toBe("pull"));
  it("only local changed -> push", () => expect(decide(H("b"), H("a"), H("a"))).toBe("push"));
  it("both changed -> merge", () => expect(decide(H("b"), H("a"), H("c"))).toBe("merge"));
  it("remote deleted, local unchanged -> delete-local", () => expect(decide(H("a"), H("a"), null)).toBe("delete-local"));
  it("remote deleted, local edited -> edit-wins-keep-local", () => expect(decide(H("b"), H("a"), null)).toBe("edit-wins-keep-local"));
  it("local deleted, remote unchanged -> delete-remote", () => expect(decide(null, H("a"), H("a"))).toBe("delete-remote"));
  it("local deleted, remote edited -> edit-wins-pull", () => expect(decide(null, H("a"), H("b"))).toBe("edit-wins-pull"));
  it("nothing anywhere -> in-sync", () => expect(decide(null, null, null)).toBe("in-sync"));
});

describe("timestamp-ignore + always-on content identity", () => {
  const KEYS = ["created", "updated", "updated-*"];
  const mdeps = (srv: ReturnType<typeof fakeServer>, io: ReturnType<typeof fakeIo>, extra: Partial<ReconcileDeps> = {}) =>
    deps(srv.api, io, { ignorePatterns: KEYS, excludedFolders: [], statOf: () => ({ size: 1, mtime: 0 }), ...extra });

  it("timestamp-only cross-device diff auto-resolves without a conflict copy (adopts remote, no rewrite of values)", async () => {
    const srv = fakeServer(); const io = fakeIo();
    io.m.set("n.md", enc("---\nupdated: 2026-01-01T00:00:00+00:00\n---\nbody\n"));
    await serverPutBytes(srv.api, "n.md", enc("---\nupdated: 2026-09-09T00:00:00+00:00\n---\nbody\n")); // no common base
    await reconcileAll(mdeps(srv, io));
    expect([...io.m.keys()].some((p) => isConflictCopy(p))).toBe(false);
    expect(dec(io.m.get("n.md")!)).toContain("body");
  });

  it("a spurious local timestamp bump on unchanged content is NOT pushed and NOT rewritten (kept as-is)", async () => {
    const srv = fakeServer(); const io = fakeIo();
    const base = "---\nupdated: 2026-01-01T00:00:00+00:00\n---\nbody\n";
    await serverPutBytes(srv.api, "n.md", enc(base));
    const d = mdeps(srv, io);
    await reconcileAll(d); // pull base down; records base (raw + text)
    const vBefore = srv.files.get("n.md")!.version;
    io.m.set("n.md", enc(base.replace("2026-01-01", "2026-05-05"))); // timestamp bump; body identical
    await reconcilePath(d, "n.md");
    expect(srv.files.get("n.md")!.version).toBe(vBefore); // churn suppressed — NOT pushed
    expect(dec(io.m.get("n.md")!)).toContain("2026-05-05"); // kept AS-IS — no destructive revert (tolerates a stamp plugin)
  });

  it("a CRLF-only local change is NOT pushed — even with the timestamp feature OFF (always-on EOL identity)", async () => {
    const srv = fakeServer(); const io = fakeIo();
    const lf = "# Title\n\nsome body line\n";
    await serverPutBytes(srv.api, "n.md", enc(lf));
    const d = deps(srv.api, io, { ignorePatterns: [], excludedFolders: [], statOf: () => ({ size: 1, mtime: 0 }) }); // feature OFF
    await reconcileAll(d);
    const vBefore = srv.files.get("n.md")!.version;
    io.m.set("n.md", enc(lf.replace(/\n/g, "\r\n"))); // CRLF re-save, no real content change
    await reconcilePath(d, "n.md");
    expect(srv.files.get("n.md")!.version).toBe(vBefore); // EOL-only → not a change → not pushed
  });

  it("a peer deletion is HONORED (not resurrected) when only a local timestamp drifted (Finding C)", async () => {
    const srv = fakeServer(); const io = fakeIo();
    const base = "---\nupdated: 2026-01-01T00:00:00+00:00\n---\nbody\n";
    await serverPutBytes(srv.api, "n.md", enc(base));
    await serverPutBytes(srv.api, "keep.md", enc("keeper\n")); // a second file so deleting one isn't an empty-manifest / mass-delete (which the safety guard would refuse)
    const d = mdeps(srv, io);
    await reconcileAll(d); // sync + base recorded for both
    io.m.set("n.md", enc(base.replace("2026-01-01", "2026-05-05"))); // local timestamp drift
    await srv.api.deleteFile("n.md"); // a peer deletes it (records a real tombstone)
    await reconcileAll(d);
    expect(io.m.has("n.md")).toBe(false); // removed locally, NOT re-pushed (no resurrection)
    expect(srv.files.has("n.md")).toBe(false); // stays deleted on the server
  });

  it("fires onRemoteConfigDelete with the tombstone's provenance for an incoming CONFIG deletion (issueDeletionProvenanceUnnotified)", async () => {
    const srv = fakeServer(); const io = fakeIo();
    const cfg = ".obsidian/snippets/x.css";
    await serverPutBytes(srv.api, cfg, enc("body{}"));
    await serverPutBytes(srv.api, "keep.md", enc("keeper\n")); // a second file so the one delete isn't a mass/empty-manifest delete
    const seen: { p: string; prov: { author?: string; deviceId?: string; deviceName?: string } }[] = [];
    const d = mdeps(srv, io, { onRemoteConfigDelete: (p, prov) => seen.push({ p, prov }) });
    await reconcileAll(d);                     // pull cfg → local + base
    expect(io.m.has(cfg)).toBe(true);
    // A peer deletes it WITH provenance — the real server records author/device on the tombstone (fakeServer
    // bypasses the transport, so the deletion carries camelCase directly, as validateChanges would produce).
    srv.files.delete(cfg);
    srv.deletions.push({ path: cfg, version: 999, author: "alice", deviceId: "dev-Z", deviceName: "Alice-PC" } as never);
    await reconcileAll(d);
    expect(io.m.has(cfg)).toBe(false);         // removed locally (the delete propagated)
    expect(seen).toEqual([{ p: cfg, prov: { author: "alice", deviceId: "dev-Z", deviceName: "Alice-PC" } }]);
  });

  it("does NOT fire onRemoteConfigDelete when the local removal FAILS — no false 'removed' notice (critique)", async () => {
    const srv = fakeServer(); const io = fakeIo();
    const cfg = ".obsidian/snippets/x.css";
    await serverPutBytes(srv.api, cfg, enc("body{}"));
    await serverPutBytes(srv.api, "keep.md", enc("keeper\n"));
    const seen: string[] = [];
    const d = mdeps(srv, io, { onRemoteConfigDelete: (p) => seen.push(p), onFileError: () => {} });
    await reconcileAll(d);
    srv.files.delete(cfg);
    srv.deletions.push({ path: cfg, version: 999, author: "alice" } as never);
    io.remove = async () => { throw new Error("locked"); }; // the removal fails (adapter lock)
    await reconcileAll(d);
    expect(io.m.has(cfg)).toBe(true);          // still present — the remove threw
    expect(seen).toEqual([]);                  // and NO notice fired for a removal that didn't happen
  });

  it("a real body merge is NOT spoiled by a divergent timestamp line — clean merge, no conflict copy (Finding B)", async () => {
    const srv = fakeServer(); const io = fakeIo();
    const base = "---\nupdated: 2026-01-01T00:00:00+00:00\n---\nline1\nline2\n";
    await serverPutBytes(srv.api, "n.md", enc(base));
    const d = mdeps(srv, io);
    await reconcileAll(d); // base recorded (raw + text)
    io.m.set("n.md", enc("---\nupdated: 2026-05-05T00:00:00+00:00\n---\nline1\nline2\n")); // body same, ts bumped
    await serverPutBytes(srv.api, "n.md", enc("---\nupdated: 2026-07-07T00:00:00+00:00\n---\nline1\nline2\nline3\n")); // real body edit + different ts
    await reconcileAll(d);
    expect([...io.m.keys()].some((p) => isConflictCopy(p))).toBe(false); // timestamp line didn't force a conflict
    expect(dec(io.m.get("n.md")!)).toContain("line3"); // remote's body edit merged in
  });

  it("an excluded folder does NOT mask timestamps: a bump there is a real change and is pushed", async () => {
    const srv = fakeServer(); const io = fakeIo();
    const base = "---\nupdated: 2026-01-01T00:00:00+00:00\n---\nbody\n";
    await serverPutBytes(srv.api, "Gen/n.md", enc(base));
    const d = mdeps(srv, io, { excludedFolders: ["Gen"] });
    await reconcileAll(d);
    const v = srv.files.get("Gen/n.md")!.version;
    io.m.set("Gen/n.md", enc(base.replace("2026-01-01", "2026-05-05")));
    await reconcilePath(d, "Gen/n.md");
    expect(srv.files.get("Gen/n.md")!.version).toBeGreaterThan(v); // masking off here → pushed
  });

  it("a genuine body conflict still produces a conflict copy (no regression)", async () => {
    const srv = fakeServer(); const io = fakeIo();
    io.m.set("n.md", enc("---\nupdated: 2026-01-01T00:00:00+00:00\n---\nLOCAL\n"));
    await serverPutBytes(srv.api, "n.md", enc("---\nupdated: 2026-02-02T00:00:00+00:00\n---\nREMOTE\n"));
    await reconcileAll(mdeps(srv, io));
    expect([...io.m.keys()].some((p) => isConflictCopy(p))).toBe(true);
  });

  it("SelfSync never writes a note: a plain note is pushed byte-for-byte unchanged (no stamping, no frontmatter injected)", async () => {
    const srv = fakeServer(); const io = fakeIo();
    io.m.set("n.md", enc("plain body\n"));
    await reconcileAll(mdeps(srv, io));
    expect(dec(io.m.get("n.md")!)).toBe("plain body\n");
  });

  it("does NOT touch a non-markdown file (.canvas stays byte-identical)", async () => {
    const srv = fakeServer(); const io = fakeIo();
    io.m.set("board.canvas", enc('{"nodes":[]}'));
    await reconcileAll(mdeps(srv, io));
    expect(dec(io.m.get("board.canvas")!)).toBe('{"nodes":[]}');
  });
});

function fakeServer() {
  const chunks = new Map<string, Uint8Array>(); const files = new Map<string, FileMeta>(); let version = 1;
  // Deletion TOMBSTONES, like the real server: deleteFile records one, and changes() returns those
  // past `since`. This is what makes a delete PROPAGATE — a file merely absent from `files` with no
  // tombstone is "this server never had it" (wrong/fresh/restored server), NOT a deletion.
  const deletions: { path: string; version: number }[] = [];
  const api: SyncApi = {
    async changes(since) { return { version, upserts: [...files.values()].filter((f) => f.version > since), deletes: deletions.filter((d) => d.version > since) } as ChangesResponse; },
    async fileMeta(p) { return files.get(p) ?? null; },
    async missing(hs) { return hs.filter((h) => !chunks.has(h)); },
    async getChunk(h) { return chunks.get(h)!; },
    async putChunk(h, b) { chunks.set(h, b); },
    async commit(r: CommitRequest) { const m: FileMeta = { ...r, version: ++version }; files.set(r.path, m); return m; },
    async deleteFile(p, expectedVersion) {
      const cur = files.get(p);
      // CAS, like the real server (issueDeleteNoCasLostUpdate): a versioned delete based on a STALE
      // version 409s (CommitConflictError) instead of clobbering the newer commit; an authoritative
      // delete (no expectedVersion) always wins.
      if (expectedVersion !== undefined && cur && cur.version !== expectedVersion) throw new CommitConflictError(`delete conflict on '${p}' (server advanced)`);
      if (files.delete(p)) deletions.push({ path: p, version: ++version });
    },
  };
  return { api, chunks, files, deletions };
}
function fakeIo(seed: Record<string, string> = {}) {
  const m = new Map<string, Uint8Array>(Object.entries(seed).map(([k, v]) => [k, enc(v)]));
  const io: VaultIo & { m: Map<string, Uint8Array> } = {
    m,
    async list() { const r = new Map<string, { mtime: number; size: number }>(); for (const k of m.keys()) r.set(k, { mtime: 0, size: m.get(k)!.length }); return r; },
    async read(p) { const b = m.get(p); if (!b) throw new Error("ENOENT"); return b; },
    async write(p, b) { m.set(p, b); },
    async remove(p) { m.delete(p); },
    // Streamed writer: accumulate appended chunks, commit to the map on close.
    async appendWrite(p) {
      let buf = new Uint8Array(0);
      return {
        append: async (b: Uint8Array) => { const n = new Uint8Array(buf.length + b.length); n.set(buf); n.set(b, buf.length); buf = n; },
        close: async () => { m.set(p, buf); },
        abort: async () => {},
      };
    },
  };
  return io;
}
function deps(api: SyncApi, io: VaultIo, extra: Partial<ReconcileDeps> = {}): ReconcileDeps {
  return { api, io, base: new BaseStore(), cache: new Map() as ChunkCache, state: { version: 0 }, device: "Dev", ...extra };
}
async function serverPut(api: SyncApi, path: string, text: string) {
  await pushFile({ api, io: fakeIo({ [path]: text }), state: { version: 0 }, cache: new Map() as ChunkCache }, path);
}
async function serverPutBytes(api: SyncApi, path: string, bytes: Uint8Array) {
  const io = fakeIo(); io.m.set(path, bytes);
  await pushFile({ api, io, state: { version: 0 }, cache: new Map() as ChunkCache }, path);
}
// A VaultIo that applies the production path guard (mirrors ObsidianVaultIo, R24): read/exists/write/
// remove refuse a traversing/absolute server-supplied path so it can never touch the "filesystem".
function guardedIo(seed: Record<string, string> = {}) {
  const io = fakeIo(seed);
  const raw = { read: io.read.bind(io), write: io.write.bind(io), remove: io.remove.bind(io) };
  io.read = async (p) => { if (!isSafeVaultPath(p)) throw new Error("unsafe path refused"); return raw.read(p); };
  io.exists = async (p) => (isSafeVaultPath(p) ? io.m.has(p) : false);
  io.write = async (p, b) => { if (!isSafeVaultPath(p)) throw new Error("unsafe path refused"); return raw.write(p, b); };
  io.remove = async (p) => { if (!isSafeVaultPath(p)) throw new Error("unsafe path refused"); return raw.remove(p); };
  return io;
}

// issueScanSkipMtimePreservedBlindspot — PIN the accepted residual so it cannot silently widen.
// The (size,mtime) scan-skip does not re-read a file whose stat matches the base stamp. That is a
// deliberate O(changed files) tradeoff, and it has ONE hole: an out-of-band writer that preserves BOTH
// size and mtime (rsync -a / cp -p restoring a same-length version, a backup restore) is not noticed
// until something bumps mtime. Two things must stay true forever: (1) the hole is exactly the stat gate
// — a changed stat is caught; (2) a scan-hit can NEVER reach the destructive delete-local, because the
// skip is gated on the remote being PRESENT and delete-local only exists when the remote is ABSENT.
describe("scan-skip boundary: the accepted residual is pinned, and it can never delete", () => {
  // reconcileAll takes a file's (size,mtime) from io.list() — the adapter's own stat, exactly as in
  // production — NOT from deps.statOf (that is reconcilePath's single-file source). So the stat is
  // driven here by overriding list(): size follows content length, mtime is controllable.
  const seed = async () => {
    const srv = fakeServer(); const io = fakeIo();
    let mtime = 1000;
    const rawList = io.list.bind(io);
    io.list = async () => { const r = await rawList(); for (const [k, v] of r) r.set(k, { ...v, mtime }); return r; };
    await serverPutBytes(srv.api, "n.md", enc("body-alpha\n")); // 11 bytes
    const d = deps(srv.api, io, { ignorePatterns: [], excludedFolders: [] });
    await reconcileAll(d); // pulls the note, records base
    await reconcileAll(d); // a confirming pass: reads, finds content == base, and only THEN stamps (size,mtime)
    return { srv, io, d, setStat: (s: { size: number; mtime: number }) => { mtime = s.mtime; } };
  };

  it("a same-size AND same-mtime out-of-band body change is SKIPPED (the residual, stated exactly)", async () => {
    const { srv, io, d } = await seed();
    const vBefore = srv.files.get("n.md")!.version;
    io.m.set("n.md", enc("body-omega\n")); // same length, different content, stat unchanged
    await reconcileAll(d);
    expect(srv.files.get("n.md")!.version).toBe(vBefore); // not pushed — this IS the accepted blindspot
  });

  it("the hole is exactly the stat gate: once mtime moves, the same change is pushed", async () => {
    const { srv, io, d, setStat } = await seed();
    const vBefore = srv.files.get("n.md")!.version;
    io.m.set("n.md", enc("body-omega\n"));
    setStat({ size: 11, mtime: 1001 });
    await reconcileAll(d);
    expect(srv.files.get("n.md")!.version).toBeGreaterThan(vBefore); // caught the moment stat differs
  });

  it("a scan-hit can NEVER become delete-local: remote deleted + stale-stat local EDIT keeps the edit", async () => {
    // The dangerous case. If the skip were allowed with the remote ABSENT, localHash would be ASSUMED
    // equal to base, decide() would say delete-local, and the user's edit would be destroyed. The
    // rmeta-present gate forces a real read instead, the hash differs, and edit-wins-keep-local holds.
    const { srv, io, d } = await seed();
    io.m.set("n.md", enc("body-omega\n")); // same-size, same-mtime local edit
    await srv.api.deleteFile("n.md", srv.files.get("n.md")!.version); // peer deleted it
    await reconcileAll(d);
    expect(io.m.has("n.md")).toBe(true);
    expect(dec(io.m.get("n.md")!)).toBe("body-omega\n"); // the edit survives
  });

  it("control: remote deleted + local genuinely UNCHANGED does delete locally (the honest deletion)", async () => {
    const { srv, io, d } = await seed();
    await srv.api.deleteFile("n.md", srv.files.get("n.md")!.version);
    await reconcileAll(d);
    expect(io.m.has("n.md")).toBe(false); // remote deletion honoured, because the content really is base
  });
});

describe("D0041: bulkDeleteHold — user-configurable INCOMING bulk-delete confirmation", () => {
  it("off ⇒ never holds (incoming deletions apply immediately)", () => {
    expect(bulkDeleteHold("off", 10, 999, 1000)).toBe(false);
    expect(bulkDeleteHold(undefined, 10, 999, 1000)).toBe(false); // unset ⇒ off
  });
  it("count ⇒ holds only when the batch EXCEEDS the file threshold", () => {
    expect(bulkDeleteHold("count", 10, 10, 1000)).toBe(false); // exactly 10 → not > 10
    expect(bulkDeleteHold("count", 10, 11, 1000)).toBe(true);  // 11 > 10 → hold
    expect(bulkDeleteHold("count", 10, 3, 5)).toBe(false);     // a small refactor (3 files) is never held at the default
  });
  it("percent ⇒ holds when the batch exceeds N% of the accepted base", () => {
    expect(bulkDeleteHold("percent", 50, 5, 10)).toBe(false);  // exactly 50% → not > 50
    expect(bulkDeleteHold("percent", 50, 6, 10)).toBe(true);   // 60% > 50 → hold
    expect(bulkDeleteHold("percent", 50, 5, 0)).toBe(false);   // no base → never
  });
  it("zero deletes never holds; but an invalid threshold on an ACTIVE gate fails CLOSED (holds) — R11-F4", () => {
    expect(bulkDeleteHold("count", 10, 0, 1000)).toBe(false); // no deletions → nothing to hold
    expect(bulkDeleteHold("off", 0, 5, 1000)).toBe(false);    // off always applies, even with a bad number
    expect(bulkDeleteHold("count", 0, 5, 1000)).toBe(true);   // active gate + broken threshold → hold (safe bias)
    expect(bulkDeleteHold("count", NaN, 5, 1000)).toBe(true);
    expect(bulkDeleteHold("percent", -1, 5, 1000)).toBe(true);
  });
});

describe("decideReconcileMode (crit R+1, D2): the scan-mode selection is a pure total function", () => {
  const m = (o: Partial<{ forceConfigScan: boolean; forceFullScan: boolean; reset: boolean; noChange: boolean }>) =>
    decideReconcileMode({ forceConfigScan: false, forceFullScan: false, reset: false, noChange: false, ...o });
  it("noop ONLY when idle (nothing changed) and no scan is due", () => {
    expect(m({ noChange: true })).toBe("noop");
    expect(m({ noChange: true, forceConfigScan: true })).toBe("delta+config"); // a due config scan runs even when idle
    expect(m({ noChange: true, forceFullScan: true })).toBe("full");
    expect(m({ noChange: true, reset: true })).toBe("full");
  });
  it("full wins on a full-scan cadence or a history reset (over a concurrent config scan)", () => {
    expect(m({ forceFullScan: true, forceConfigScan: true })).toBe("full");
    expect(m({ reset: true, forceConfigScan: true })).toBe("full");
  });
  it("delta+config for a due config scan (no full/reset); plain delta for remote changes otherwise", () => {
    expect(m({ forceConfigScan: true })).toBe("delta+config");
    expect(m({ noChange: false })).toBe("delta");            // a real delta, nothing else due
    expect(m({ noChange: false, forceConfigScan: true })).toBe("delta+config");
  });
});

describe("D0041: OUTGOING delete-remote is exact (no bulk guard) — the per-file re-probe is the only protection", () => {
  it("propagates the deletions exactly when each path is DEFINITIVELY absent (the accepted outgoing-exact tradeoff)", async () => {
    const { api, files } = fakeServer();
    const seed: Record<string, string> = {};
    for (let i = 0; i < 10; i++) seed[`n${i}.md`] = `content ${i}`;
    const io = fakeIo(seed); // no io.exists → probePresence reads; a genuine ENOENT reads as null → "absent"
    const d = deps(api, io);
    await reconcileAll(d); expect(files.size).toBe(10); // pushed + base recorded
    // Every local file is definitively gone. D0041 removed the outgoing BULK guard — your deletes propagate
    // EXACTLY (no interruption). (A backup/rollback for the de-hydration edge is out of scope by decision.)
    io.m.clear();
    await reconcileAll(d);
    expect(files.size).toBe(0); // deletions propagated exactly
  });
  it("still KEEPS a file the per-file probe reports PRESENT even though it's missing from the listing (issueFalseAbsenceDelete, retained)", async () => {
    const { api, files } = fakeServer();
    const io = fakeIo({ "keep.md": "content" });
    io.exists = async (p) => p === "keep.md"; // the probe says it's really there…
    const d = deps(api, io);
    await reconcileAll(d); expect(files.size).toBe(1);
    io.m.delete("keep.md"); // …but it drops out of the LISTING (a placeholder / enumeration glitch)
    await reconcileAll(d);
    expect(files.size).toBe(1); // NOT deleted — the per-file re-probe confirmed presence
  });

  it("still lets a normal single-file delete-remote through (a genuine user deletion, below the ratio)", async () => {
    const { api, files } = fakeServer();
    const seed: Record<string, string> = {};
    for (let i = 0; i < 10; i++) seed[`n${i}.md`] = `content ${i}`;
    const io = fakeIo(seed);
    const d = deps(api, io);
    await reconcileAll(d);                      // push 10, base recorded
    expect(files.size).toBe(10);
    io.m.delete("n3.md");                       // user deletes ONE file locally (1/10 = 10% < ratio)
    await reconcileAll(d);
    expect(files.has("n3.md")).toBe(false);     // the single delete-remote propagates (not guarded)
    expect(files.size).toBe(9);
  });
});

describe("delete-remote CAS (issueDeleteNoCasLostUpdate): a stale delete cannot clobber a newer commit", () => {
  it("passes the based-on remote version to deleteFile as the CAS precondition", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, "a.md", "one");
    const meta = await api.fileMeta("a.md");
    const io = fakeIo();                                    // local ABSENT (user deleted a.md)
    const base = new BaseStore(); base.set("a.md", { hash: meta!.hash }); // base in-sync with remote
    let sent: number | undefined = -1;
    const spy: SyncApi = { ...api, async deleteFile(p, ev) { sent = ev; return api.deleteFile(p, ev); } };
    await reconcileAll(deps(spy, io, { base }));            // local absent + base==remote → delete-remote
    expect(sent).toBe(meta!.version);                      // the CAS base = the remote version we saw
    expect(files.has("a.md")).toBe(false);                 // no race → CAS matches → the delete propagates
  });

  it("a stale delete 409s and the peer's concurrent edit is resurrected (edit-wins-pull), never lost", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, "a.md", "one");
    const m0 = await api.fileMeta("a.md");
    const io = fakeIo();                                    // local deleted a.md
    const base = new BaseStore(); base.set("a.md", { hash: m0!.hash });
    // Race the delete: the first attempt finds a peer has just committed a NEW edit → CAS mismatch → 409.
    let raced = false;
    const racing: SyncApi = { ...api, async deleteFile(p, ev) {
      if (!raced) { raced = true; await serverPutBytes(api, "a.md", enc("peer-edit")); } // concurrent commit advances the server
      return api.deleteFile(p, ev);                         // ev (stale) != current → the faithful mock 409s
    }};
    await reconcileAll(deps(racing, io, { base }));         // the per-file conflict is isolated; the pass does not throw
    expect(files.has("a.md")).toBe(true);                  // NOT deleted — the peer's edit survived on the server
    // Next pass (no race): remote(peer-edit) != base(one) → decide = edit-wins-pull → resurrect locally.
    await reconcileAll(deps(api, io, { base }));
    expect(dec(io.m.get("a.md")!)).toBe("peer-edit");      // the edit is restored locally; nothing was lost
  });
});

describe("R24: a compromised server cannot exfiltrate an out-of-vault file via a traversing tombstone", () => {
  it("a traversing tombstone path is never read or pushed; a real file still syncs", async () => {
    const { api, chunks, files } = fakeServer();
    // The "vault" also contains an out-of-vault secret addressable by a traversing key (simulating the
    // adapter escaping base via `..`), plus a legitimate note.
    const io = guardedIo({ "../../../.ssh/id_rsa": "SUPER SECRET KEY", "note.md": "real note" });
    let readSecret = false;
    const origRead = io.read.bind(io);
    io.read = async (p) => { const b = await origRead(p); if (p.includes("..")) readSecret = true; return b; };
    // A malicious server pushes a tombstone for the traversing path (would resolve to push→exfil if unguarded).
    const delta: ChangesResponse = { version: 5, upserts: [], deletes: [{ path: "../../../.ssh/id_rsa", version: 5 }] };
    await reconcileDelta(deps(api, io), delta);
    // The guarded read blocks the escape → the file reads as absent → decide()=in-sync → a SILENT SAFE
    // no-op: the secret is never read, never chunked, never uploaded. (Unguarded, decide()=push here.)
    expect(readSecret).toBe(false);
    expect(files.has("../../../.ssh/id_rsa")).toBe(false);
    for (const b of chunks.values()) expect(dec(b)).not.toContain("SUPER SECRET");
    // A subsequent normal push of a real note still works (guard doesn't break legit paths).
    await pushFile({ api, io, state: { version: 0 }, cache: new Map() as ChunkCache }, "note.md");
    expect(files.has("note.md")).toBe(true);
  });
});

describe("reconcileAll", () => {
  it("uploads local-only and downloads remote-only", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, "remote.md", "from server");
    const io = fakeIo({ "local.md": "from client" });
    await reconcileAll(deps(api, io));
    expect(files.has("local.md")).toBe(true);
    expect(dec((io as any).m.get("remote.md"))).toBe("from server");
  });

  it("is idempotent — a second reconcile re-downloads nothing (the resumable-sync basis)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "a.md", "A"); await serverPut(api, "b.md", "B");
    const io = fakeIo({});
    const d = deps(api, io, { base: new BaseStore() });
    await reconcileAll(d);                                  // first pass: pulls both files
    let writes = 0; const orig = (io as any).write.bind(io);
    (io as any).write = async (p: string, b: Uint8Array) => { writes++; return orig(p, b); };
    await reconcileAll(d);                                  // second pass: everything already in-sync
    expect(writes).toBe(0);                                 // nothing re-fetched — an interrupted sync would resume, not restart
    expect(dec((io as any).m.get("a.md")!)).toBe("A");
  });

  it("pre-existing divergence, no base -> conflict-copy keeps BOTH (never clobbers)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "note.md", "SERVER version");
    const io = fakeIo({ "note.md": "LOCAL version" });
    await reconcileAll(deps(api, io));
    const m = (io as any).m as Map<string, Uint8Array>;
    expect(dec(m.get("note.md")!)).toBe("SERVER version");
    const copies = [...m.keys()].filter((k) => k.includes("(conflict"));
    expect(copies.length).toBe(1);
    expect(dec(m.get(copies[0])!)).toBe("LOCAL version");
  });

  it("NO-BASE BINARY divergence (read-write): keeps BOTH as a conflict copy — never lossy-collapsed (critique F1)", async () => {
    const { api } = fakeServer();
    const remote = new Uint8Array([0x41, 0x80]); // invalid-UTF-8 bytes that a lossy TextDecoder maps
    const local = new Uint8Array([0x41, 0x81]);  // to the SAME "A�" string — must NOT be treated equal
    await serverPutBytes(api, "img.png", remote);
    const io = fakeIo(); io.m.set("img.png", local);
    const conf: string[] = [];
    await reconcileAll(deps(api, io, { onConflict: (p) => conf.push(p) }));
    const m = io.m;
    expect([...m.get("img.png")!]).toEqual([...remote]); // remote canonical at the path
    const copies = [...m.keys()].filter((k) => k.includes("(conflict"));
    expect(copies.length).toBe(1);
    expect([...m.get(copies[0])!]).toEqual([...local]);  // local PRESERVED (no silent clobber)
    expect(conf.length).toBe(1);
  });

  it("reports the community-plugin ids present on the server (so a fresh vault can adopt them)", async () => {
    const { api } = fakeServer();
    await serverPut(api, ".obsidian/plugins/dataview/main.js", "x");
    await serverPut(api, ".obsidian/plugins/dataview/manifest.json", "{}");
    await serverPut(api, ".obsidian/plugins/templater/main.js", "y");
    await serverPut(api, "note.md", "hi"); // a note is not a plugin
    const io = fakeIo({});
    const seen: { id: string; author?: string }[][] = [];
    await reconcileAll(deps(api, io, { onRemotePlugins: (plugins: { id: string; author?: string }[]) => seen.push(plugins) }));
    expect(seen.flat().map((p) => p.id).sort()).toEqual(["dataview", "templater"]); // distinct plugin ids, notes excluded
  });

  it("does NOT count a remote file this device DECLINES as pending — reports it as declined instead", async () => {
    const { api } = fakeServer();
    await serverPut(api, "note.md", "hi");                            // accepted (a note)
    await serverPut(api, ".obsidian/plugins/dataview/main.js", "x");  // declined (config off on this device)
    const io = fakeIo({});
    const pend: number[] = []; const declined: string[][] = [];
    await reconcileAll(deps(api, io, {
      accepts: (p) => !p.startsWith(".obsidian/"),                    // notes only — decline config
      onProgress: (n: number) => pend.push(n),
      onDeclined: (ps: string[]) => declined.push(ps),
    }));
    expect(Math.max(...pend)).toBe(1);                                // only note.md is pending, NOT the plugin file
    expect(declined.flat()).toContain(".obsidian/plugins/dataview/main.js"); // surfaced as declined
    expect(io.m.has("note.md")).toBe(true);                           // the accepted note pulled
    expect(io.m.has(".obsidian/plugins/dataview/main.js")).toBe(false); // the declined file did NOT pull
  });

  it("a CONNECTION failure (DNS) ABORTS the pass — one error, not one-per-file", async () => {
    const { api } = fakeServer();
    for (let i = 0; i < 20; i++) await serverPut(api, `n${i}.md`, `v${i}`); // 20 remote files to pull
    const io = fakeIo({});
    // every pull fails with the host-resolution error mobile reports when it resumes before DNS is ready
    const down: SyncApi = { ...api, async getChunk() { throw new Error('Request Failed. UnknownHostException Unable to resolve host "notes2.example": No address associated with hostname'); } };
    const errs: string[] = [];
    await expect(reconcileAll(deps(down, io, { onFileError: (p) => errs.push(p) }))).rejects.toThrow(/UnknownHost/i);
    expect(errs).toEqual([]); // NO per-file noise — the whole pass aborted on the connection error
  });

  it("a single-file error is still ISOLATED (a connection abort must not swallow real per-file failures)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "ok.md", "fine");
    await serverPut(api, "bad.md", "boom");
    const io = fakeIo({});
    const origWrite = io.write.bind(io);
    (io as any).write = async (p: string, b: Uint8Array) => { if (p === "bad.md") throw new Error("disk full"); return origWrite(p, b); };
    const errs: string[] = [];
    await reconcileAll(deps(api, io, { onFileError: (p) => errs.push(p) })); // must NOT throw
    expect(errs).toEqual(["bad.md"]);                 // the one bad file is isolated…
    expect(dec((io as any).m.get("ok.md")!)).toBe("fine"); // …and the others sync
  });

  it("isConnectionError classifies host/connection failures but NOT per-file content/read errors", () => {
    expect(isConnectionError(new Error('UnknownHostException Unable to resolve host "x": No address associated with hostname'))).toBe(true);
    expect(isConnectionError(new Error("getaddrinfo ENOTFOUND notes2.example"))).toBe(true);
    expect(isConnectionError(new Error("connect ECONNREFUSED 10.0.0.1:8080"))).toBe(true);
    expect(isConnectionError(new Error("net::ERR_INTERNET_DISCONNECTED"))).toBe(true);
    expect(isConnectionError(new Error("disk full"))).toBe(false);
    expect(isConnectionError(new Error("ENOENT"))).toBe(false); // NOT ENOTFOUND
    expect(isConnectionError(new Error("chunk a1b2c3 failed content verification"))).toBe(false);
    expect(isConnectionError(new Error("unsafe path refused"))).toBe(false);
  });

  it("config scan fast-path: an unchanged config file (matching size+mtime) is NOT re-read/hashed", async () => {
    const { api } = fakeServer();
    const io = fakeIo({ ".obsidian/app.json": "{}" });
    let reads = 0; const origRead = io.read.bind(io);
    (io as any).read = async (p: string) => { reads++; return origRead(p); };
    const base = new BaseStore();
    const bytes = enc("{}");
    base.set(".obsidian/app.json", { hash: await sha256hex(bytes) });
    base.stampStat(".obsidian/app.json", bytes.length, 0); // fakeIo.list reports mtime 0, size = length → matches
    await reconcileLocalConfig(deps(api, io, { base }));
    expect(reads).toBe(0); // skipped by the (size,mtime) fast-path — no read, no SHA-256
  });

  it("config scan still DETECTS a new local config file and pushes it (no stale stat to skip it)", async () => {
    const { api, files } = fakeServer();
    const io = fakeIo({ ".obsidian/app.json": "new-config" });
    await reconcileLocalConfig(deps(api, io, { base: new BaseStore() })); // empty base → not skipped → push
    expect(files.has(".obsidian/app.json")).toBe(true);
  });

  it("config scan stamps an unchanged-but-unstamped file so the NEXT scan skips it", async () => {
    const { api } = fakeServer();
    const io = fakeIo({ ".obsidian/app.json": "{}" });
    const base = new BaseStore();
    base.set(".obsidian/app.json", { hash: await sha256hex(enc("{}")) }); // hash matches, but NO stat stamp yet
    await reconcileLocalConfig(deps(api, io, { base }));       // pass 1: reads+hashes, confirms equal, stamps
    let reads = 0; const origRead = io.read.bind(io);
    (io as any).read = async (p: string) => { reads++; return origRead(p); };
    await reconcileLocalConfig(deps(api, io, { base }));       // pass 2: stat now matches → skipped
    expect(reads).toBe(0);
  });

  it("sameIgnoringEol: line-ending + trailing-newline differences are cosmetic; real edits are not", () => {
    expect(sameIgnoringEol(enc("a\r\nb\r\n"), enc("a\nb"))).toBe(true);  // CRLF vs LF, no trailing NL
    expect(sameIgnoringEol(enc("a\nb\n\n"), enc("a\nb"))).toBe(true);    // extra trailing blank lines
    expect(sameIgnoringEol(enc("a\nb"), enc("a\nB"))).toBe(false);       // a real content edit
    expect(sameIgnoringEol(enc("a\nb"), enc("a\nb\nc"))).toBe(false);    // an added line
  });

  it("reconcileAll reports PENDING work (not files examined) and drives to 0", async () => {
    const { api } = fakeServer();
    await serverPut(api, "a.md", "A"); await serverPut(api, "b.md", "B"); // 2 remote-new → pull
    const io = fakeIo({ "c.md": "C" });                                    // 1 local-new → push
    const seen: number[] = [];
    await reconcileAll(deps(api, io, { onProgress: (pending: number) => seen.push(pending) }));
    expect(seen[0]).toBe(3);                    // 3 files actually need transfer
    expect(seen[seen.length - 1]).toBe(0);      // drives to 0
  });

  it("reconcileAll counts only files that NEED work — an already-in-sync vault reports 0 pending", async () => {
    const { api } = fakeServer();
    await serverPut(api, "n.md", "hello");
    const io = fakeIo({ "n.md": "hello" });
    const base = new BaseStore(); base.set("n.md", { hash: await sha256hex(enc("hello")) });
    const seen: number[] = [];
    await reconcileAll(deps(api, io, { base, onProgress: (pending: number) => seen.push(pending) }));
    expect(Math.max(...seen)).toBe(0); // nothing to do → never any pending, total (1 file) is irrelevant
  });

  it("no-base divergence that is ONLY line endings -> converge on remote, NO conflict copy (issueFalseEolConflict)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "note.md", "line1\r\nline2\r\n");  // server copy: Windows CRLF
    const io = fakeIo({ "note.md": "line1\nline2" });        // local copy: LF, no trailing newline — same text
    await reconcileAll(deps(api, io));
    const m = (io as any).m as Map<string, Uint8Array>;
    expect([...m.keys()].filter((k) => k.includes("(conflict")).length).toBe(0); // NOT flagged as a conflict
    expect(dec(m.get("note.md")!)).toBe("line1\r\nline2\r\n");                    // converged on the remote bytes
  });

  it("both-changed mergeable -> three-way merge (auto-merge)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "n.md", "l1\nl2\nl3\n");
    const io = fakeIo({ "n.md": "l1\nl2\nl3\n" });
    const base = new BaseStore();
    base.set("n.md", { hash: await sha256hex(enc("l1\nl2\nl3\n")), text: "l1\nl2\nl3\n" });
    const d = deps(api, io, { base });
    (io as any).m.set("n.md", enc("L1\nl2\nl3\n"));   // local edits line 1
    await serverPut(api, "n.md", "l1\nl2\nL3\n");       // remote edits line 3
    await reconcileAll(d);
    const merged = dec((io as any).m.get("n.md"));
    expect(merged).toContain("L1"); expect(merged).toContain("L3");
  });

  it("delete-vs-edit -> edit wins (content preserved)", async () => {
    const { api, files } = fakeServer();
    // base: both have v1; local edits, remote deletes.
    await serverPut(api, "d.md", "v1");
    const io = fakeIo({ "d.md": "v1-EDITED" });
    const base = new BaseStore();
    base.set("d.md", { hash: await sha256hex(enc("v1")), text: "v1" });
    files.delete("d.md"); // remote deleted it
    await reconcileAll(deps(api, io, { base }));
    // edit wins: local content kept AND re-pushed to the server
    expect(dec((io as any).m.get("d.md"))).toBe("v1-EDITED");
    expect(files.has("d.md")).toBe(true);
  });

  it("RESTORES (never deletes) a local file the empty server has no tombstone for", async () => {
    // Empty/fresh/restored server (or the WRONG server after a vault switch): the file is absent
    // but there's NO deletion tombstone, so it is NOT a real delete. The safe action is to restore
    // it to the server, never to destroy local data. (Durable fix for the vault-switch data loss.)
    const { api, files } = fakeServer(); // empty server, no tombstones
    const io = fakeIo({ "keep.md": "important" });
    const base = new BaseStore();
    base.set("keep.md", { hash: await sha256hex(enc("important")) });
    await reconcileAll(deps(api, io, { base }));
    expect((io as any).m.has("keep.md")).toBe(true);   // NOT deleted
    expect(files.has("keep.md")).toBe(true);           // RESTORED to the server
    expect(base.get("keep.md")).toBeDefined();
  });

  it("onKeptAbsent (D0019) fires for a kept absent-without-tombstone file, not for a real tombstone", async () => {
    // A reset pass reports every local file KEPT because it was absent from the server with no
    // tombstone (the restore branch) so main can batch them into one review notice; a genuinely
    // tombstoned delete must NOT be reported (it's a real deletion, not an ambiguous keep).
    const { api } = fakeServer();
    await serverPut(api, "stay.md", "s");   // stays on the server → remote non-empty (empty-remote guard off)
    await serverPut(api, "tomb.md", "t");   // will be tombstoned
    const io = fakeIo({ "keep.md": "important", "tomb.md": "t", "stay.md": "s" });
    const base = new BaseStore();
    base.set("keep.md", { hash: await sha256hex(enc("important")) }); // synced before, now absent w/o tombstone
    base.set("tomb.md", { hash: await sha256hex(enc("t")) });
    base.set("stay.md", { hash: await sha256hex(enc("s")) });
    await api.deleteFile("tomb.md");         // a REAL deletion → tombstone
    const kept: string[] = [];
    await reconcileAll(deps(api, io, { base, onKeptAbsent: (p) => kept.push(p) }));
    expect(kept).toEqual(["keep.md"]);                  // only the absent-without-tombstone file
    expect((io as any).m.has("keep.md")).toBe(true);    // kept (restored)
    expect((io as any).m.has("tomb.md")).toBe(false);   // real tombstone still deletes
    expect((io as any).m.has("stay.md")).toBe(true);    // in-sync, untouched
  });

  it("skips a file larger than the sync limit (no push, path untouched)", async () => {
    const { api, files } = fakeServer();
    const io = fakeIo({ "big.md": "x".repeat(100), "ok.md": "small" });
    const skipped: string[] = [];
    await reconcileAll(deps(api, io, { maxSyncBytes: 10, onSkip: (p) => skipped.push(p) }));
    expect(skipped).toContain("big.md");
    expect(files.has("big.md")).toBe(false); // over-limit file not pushed
    expect(files.has("ok.md")).toBe(true);   // small file still syncs
  });

  // The status light needs to know a LOCAL edit is in flight. reconcilePath is the single-file event
  // route and reported nothing, so effectivePhase collapsed `syncing` (0 pending) to `idle` and the
  // indicator stayed green through every save — typing produced no feedback at all (owner report
  // 2026-09-15). onPathWork brackets the real transfer only: a no-op pass must stay silent, or the
  // light would blip on every unchanged re-save and re-earn the flicker the pending gate exists to kill.
  it("reconcilePath REPORTS work around a real push (true then false)", async () => {
    const { api } = fakeServer();
    const io = fakeIo({ "n.md": "hello" });
    const seen: boolean[] = [];
    await reconcilePath(deps(api, io, { onPathWork: (b) => seen.push(b) }), "n.md", 5);
    expect(seen).toEqual([true, false]);
  });

  it("reconcilePath reports work around a real PULL too", async () => {
    const srv = fakeServer();
    await serverPut(srv.api, "r.md", "remote only");
    const seen: boolean[] = [];
    await reconcilePath(deps(srv.api, fakeIo(), { onPathWork: (b) => seen.push(b) }), "r.md");
    expect(seen).toEqual([true, false]);
  });

  it("reconcilePath stays SILENT when there is nothing to transfer (no light blip on an unchanged save)", async () => {
    const srv = fakeServer();
    const io = fakeIo({ "n.md": "same" });
    const d = deps(srv.api, io, { statOf: () => ({ size: 4, mtime: 0 }) });
    await reconcilePath(d, "n.md", 4);            // first pass pushes it
    const seen: boolean[] = [];
    (d as any).onPathWork = (b: boolean) => seen.push(b);
    await reconcilePath(d, "n.md", 4);            // identical content → in-sync
    expect(seen).toEqual([]);
  });

  it("reconcilePath clears the work flag even when the transfer THROWS (no stuck yellow light)", async () => {
    const srv = fakeServer();
    const io = fakeIo({ "n.md": "hello" });
    srv.api.commit = async () => { throw new Error("server down"); };
    const seen: boolean[] = [];
    await expect(reconcilePath(deps(srv.api, io, { onPathWork: (b) => seen.push(b) }), "n.md", 5)).rejects.toThrow();
    expect(seen).toEqual([true, false]);
  });

  // CRITIQUE F1/F3 (2026-09-15): finalize() is not the last gate. A push held by rejectedPushes or by the
  // SR-47 flip guard, a caseRenamed removeLocal, and an indeterminate deleteRemote re-probe all refuse
  // INSIDE the switch. Those holds are STICKY — they re-fire on every touch — so signalling at the seam
  // made the light claim a permanent "Syncing…" for a file that will never sync.
  it("reconcilePath reports NOTHING for a push the flip guard holds (never yellow for a file that won't sync)", async () => {
    const srv = fakeServer();
    const io = fakeIo({ "loop.md": "A" });
    const seen: boolean[] = [];
    const d = deps(srv.api, io, { pushFlipHold: () => true, onFlipHeld: () => {}, onPathWork: (b) => seen.push(b) });
    await reconcilePath(d, "loop.md", 1);
    expect(srv.files.has("loop.md")).toBe(false); // nothing transferred…
    expect(seen).toEqual([]);                      // …so nothing was reported
  });

  it("reconcilePath reports NOTHING for a push the server already refused (rejectedPushes hold)", async () => {
    const srv = fakeServer();
    const io = fakeIo({ "n.md": "hello" });
    const d = deps(srv.api, io, { rejectedPushes: new Map(), onPushHeld: () => {} });
    await reconcilePath(d, "n.md", 5);              // first pass pushes and records the base
    const localHash = d.base.get("n.md")!.hash;
    d.rejectedPushes!.set("n.md", localHash);       // pretend the server refused exactly this content
    io.m.set("n.md", new TextEncoder().encode("hello v2")); // a real local change, so decide() yields push
    const seen: boolean[] = [];
    (d as any).onPathWork = (b: boolean) => seen.push(b);
    const { sha256hex } = await import("../src/chunker");
    d.rejectedPushes!.set("n.md", await sha256hex(new TextEncoder().encode("hello v2")));
    await reconcilePath(d, "n.md", 8);
    expect(seen).toEqual([]);                       // held by the memo → no transfer, no report
  });

  // CRITIQUE F2: community-plugins.json is handled by its own union-merge route, which returns BEFORE
  // finalize — it downloads, writes locally and usually pushes, so enabling a plugin synced under a
  // steady green light.
  it("reconcilePath reports work for the union-merged enabled-plugin list (its own route, before finalize)", async () => {
    const CP = ".obsidian/community-plugins.json";
    const { api } = fakeServer();
    const io = guardedIo({ [CP]: JSON.stringify(["a", "b"], null, 2) });
    const d = deps(api, io, { accepts: () => true });
    await reconcilePath(d, CP);                                        // seed the server + base
    await serverPut(api, CP, JSON.stringify(["a"], null, 2));          // a peer disables 'b' → union-merge path
    const seen: boolean[] = [];
    (d as any).onPathWork = (b: boolean) => seen.push(b);
    await reconcilePath(d, CP);
    expect(seen).toEqual([true, false]);
  });

  it("reconcilePath (event path) gates a large local file — no push", async () => {
    const { api, files } = fakeServer();
    const io = fakeIo({ "big.md": "x".repeat(100) });
    const skipped: string[] = [];
    await reconcilePath(deps(api, io, { maxSyncBytes: 10, onSkip: (p) => skipped.push(p) }), "big.md", 100);
    expect(skipped).toContain("big.md");
    expect(files.has("big.md")).toBe(false);
  });

  it("reconcilePath refreshes the size gate from the LIVE stat, not the stale queued hint (CB-F1)", async () => {
    // The queued size can be stale in the WRONG direction: event coalescing keeps the LARGER of two
    // queued sizes, so after a grow-then-shrink the small file inherits the large hint. Fail-first: the
    // old code trusted the passed size (100 > max 10) and SKIPPED, stranding the file until the full scan.
    const { api, files } = fakeServer();
    const io = fakeIo({ "note.md": "small" }); // actually 5 bytes on disk now
    const skipped: string[] = [];
    await reconcilePath(deps(api, io, {
      maxSyncBytes: 10,
      localSizeOf: (p) => (io as any).m.get(p)?.length ?? 0, // live O(1) size = 5
      onSkip: (p) => skipped.push(p),
    }), "note.md", 100); // stale-large queued hint
    expect(skipped).not.toContain("note.md"); // live size (5) <= max (10) → NOT gated
    expect(files.has("note.md")).toBe(true);   // it actually synced
  });

  it("reconcilePath (event path): RESTORES a file the empty server has no tombstone for", async () => {
    const { api, files } = fakeServer(); // empty (lost index → /meta 404 for everything)
    const io = fakeIo({ "keep.md": "data" });
    const base = new BaseStore();
    base.set("keep.md", { hash: await sha256hex(enc("data")) });
    await reconcilePath(deps(api, io, { base }), "keep.md", 4);
    expect((io as any).m.has("keep.md")).toBe(true); // NOT deleted by a stray event
    expect(files.has("keep.md")).toBe(true);          // restored to the server
  });

  it("delete-local PROPAGATES a real server tombstone (deleted on the peer)", async () => {
    // The correct trigger for delete-local: a genuine deletion the server TOMBSTONED — not mere
    // absence. Distinguishing the two is the whole point (absence = wrong/fresh server → restore).
    const { api } = fakeServer();
    await serverPut(api, "gone.md", "x");
    await serverPut(api, "other.md", "still here");
    const io = fakeIo({ "gone.md": "x", "other.md": "still here" });
    const base = new BaseStore();
    base.set("gone.md", { hash: await sha256hex(enc("x")) });
    base.set("other.md", { hash: await sha256hex(enc("still here")) });
    await api.deleteFile("gone.md"); // a REAL deletion → records a tombstone
    await reconcileAll(deps(api, io, { base }));
    expect((io as any).m.has("gone.md")).toBe(false);  // tombstoned deletion propagates
    expect((io as any).m.has("other.md")).toBe(true);  // untouched
  });

  it("DATA-LOSS REGRESSION: two reconciles against a wrong/empty server never delete local files", async () => {
    // The exact vault-switch failure: a client with a populated base points at a DIFFERENT/empty
    // server. Pass 1 kept the files (empty-remote guard) but our own pushes made the remote
    // non-empty, so pass 2's ratio guard no longer fired and silently deleted them. With tombstone-
    // gated delete-local, NEITHER pass deletes — both restore. Guards absence across passes.
    const { api } = fakeServer(); // fresh server, no tombstones for our files
    const io = fakeIo({ "Welcome.md": "hi", "test file.md": "notes" });
    const base = new BaseStore();
    base.set("Welcome.md", { hash: await sha256hex(enc("hi")) });
    base.set("test file.md", { hash: await sha256hex(enc("notes")) });
    const d = deps(api, io, { base });
    await reconcileAll(d); // pass 1
    await reconcileAll(d); // pass 2 — the pass that used to delete
    expect((io as any).m.has("Welcome.md")).toBe(true);
    expect((io as any).m.has("test file.md")).toBe(true);
  });
});

describe("switchTo (one-time vault switch resolution)", () => {
  it("download: target wins — pulls target, drops local-only files, resets stale base", async () => {
    const { api } = fakeServer();
    await serverPut(api, "a.md", "SERVER a");
    await serverPut(api, "b.md", "SERVER b");
    const io = fakeIo({ "a.md": "LOCAL a", "c.md": "LOCAL only" });
    const base = new BaseStore();
    base.set("stale.md", { hash: "deadbeef" }); // leftover from the OLD vault
    await switchTo(deps(api, io, { base }), "download");
    const m = (io as any).m as Map<string, Uint8Array>;
    expect(dec(m.get("a.md")!)).toBe("SERVER a"); // target overwrites local divergence
    expect(dec(m.get("b.md")!)).toBe("SERVER b"); // target-only pulled
    expect(m.has("c.md")).toBe(false);             // local-only discarded
    expect(base.get("stale.md")).toBeUndefined();  // old ancestor reset
    expect(base.get("a.md")).toBeDefined();        // rebuilt for the target
  });

  it("upload: local wins — pushes local, drops target-only files", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, "y.md", "SERVER y");
    await serverPut(api, "z.md", "SERVER z only");
    const io = fakeIo({ "x.md": "LOCAL x", "y.md": "LOCAL y" });
    await switchTo(deps(api, io), "upload");
    expect(files.has("x.md")).toBe(true);  // local-only pushed
    expect(files.has("z.md")).toBe(false); // target-only removed
    // Confirm the server now mirrors local by pulling into a fresh vault.
    const io2 = fakeIo({});
    await reconcileAll(deps(api, io2));
    const m2 = (io2 as any).m as Map<string, Uint8Array>;
    expect(dec(m2.get("y.md")!)).toBe("LOCAL y"); // target's y overwritten by local
    expect(dec(m2.get("x.md")!)).toBe("LOCAL x");
    expect(m2.has("z.md")).toBe(false);
  });

  it("merge: union — pushes local-only, pulls target-only, conflict-copies divergence (nothing lost)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "r.md", "remote only");
    await serverPut(api, "d.md", "SERVER d");
    const io = fakeIo({ "l.md": "local only", "d.md": "LOCAL d" });
    await switchTo(deps(api, io), "merge");
    const m = (io as any).m as Map<string, Uint8Array>;
    expect(dec(m.get("r.md")!)).toBe("remote only"); // target-only pulled
    expect(m.has("l.md")).toBe(true);                 // local-only kept
    expect(dec(m.get("d.md")!)).toBe("SERVER d");      // remote canonical on divergence
    const copies = [...m.keys()].filter((k) => k.includes("(conflict"));
    expect(copies.length).toBe(1);                     // divergence preserved as a copy
    expect(dec(m.get(copies[0])!)).toBe("LOCAL d");
  });

  it("download into an EMPTY local vault (the auto case) just fetches the target", async () => {
    const { api } = fakeServer();
    await serverPut(api, "n1.md", "one");
    await serverPut(api, "n2.md", "two");
    const io = fakeIo({}); // empty — nothing to lose
    await switchTo(deps(api, io), "download");
    const m = (io as any).m as Map<string, Uint8Array>;
    expect(dec(m.get("n1.md")!)).toBe("one");
    expect(dec(m.get("n2.md")!)).toBe("two");
  });

  // Field 2026-08-02: an 'upload' switch during a DNS outage logged a flood of per-file
  // "UnknownHostException … skipped it" and then settled to a FALSE "Synced (polling)". A whole-server
  // outage hits every file identically — the switch must ABORT (→ engine offline+backoff, "Reconnecting…"),
  // exactly as reconcileAll's loop does, not skip every file into a completed-looking pass.
  it("upload ABORTS on a whole-server outage (DNS) — no per-file skip flood, no false 'synced'", async () => {
    const { api } = fakeServer();
    const io = fakeIo({ "x.md": "LOCAL x", "y.md": "LOCAL y" });
    const errs: string[] = [];
    const down: SyncApi = { ...api, async commit() { throw new Error('Request Failed. UnknownHostException Unable to resolve host "notes2.example": No address associated with hostname'); } };
    await expect(switchTo(deps(down, io, { onFileError: (p) => errs.push(p) }), "upload")).rejects.toThrow(/UnknownHost/i);
    expect(errs).toEqual([]); // aborted on the first connection error — NOT one skip per file
  });
  it("download ABORTS on a whole-server outage (DNS) — no per-file skip flood", async () => {
    const { api } = fakeServer();
    await serverPut(api, "a.md", "SERVER a");
    await serverPut(api, "b.md", "SERVER b");
    const io = fakeIo({});
    const errs: string[] = [];
    const down: SyncApi = { ...api, async getChunk() { throw new Error('getaddrinfo ENOTFOUND notes2.example'); } };
    await expect(switchTo(deps(down, io, { onFileError: (p) => errs.push(p) }), "download")).rejects.toThrow(/ENOTFOUND/i);
    expect(errs).toEqual([]);
  });

  // Field 2026-08-02: a switch reported NO progress, so a long/large upload sat on a bare
  // "Connecting…"/"Syncing…" with no count and looked HUNG. Both switch directions now report onProgress
  // (full count up front, decrementing to 0) — which also escalates the status to "Syncing… N pending".
  it("upload reports progress (full count → 0) so it shows Syncing… N pending, not a hung Connecting", async () => {
    const { api } = fakeServer();
    const io = fakeIo({ "x.md": "LOCAL x", "y.md": "LOCAL y", "z.md": "LOCAL z" });
    const progress: number[] = [];
    await switchTo(deps(api, io, { onProgress: (n) => progress.push(n) }), "upload");
    expect(progress[0]).toBe(3);                          // reported the full count up front
    expect(progress[progress.length - 1]).toBe(0);        // decremented to 0 when done
  });
  it("download reports progress (full count → 0)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "a.md", "A"); await serverPut(api, "b.md", "B");
    const io = fakeIo({});
    const progress: number[] = [];
    await switchTo(deps(api, io, { onProgress: (n) => progress.push(n) }), "download");
    expect(progress[0]).toBe(2);
    expect(progress[progress.length - 1]).toBe(0);
  });

  // FOUND by an STPA-UCA hunt (2026-08-02), not the field: the upload switch's remote-drop trusted the single
  // io.list() snapshot with NO re-probe (unlike reconcileOne's delete-remote), so a file transiently omitted
  // by a fallible list() (un-hydrated cloud placeholder / dir-enum hiccup / lock) was tombstoned FLEET-WIDE —
  // issueFalseAbsenceDelete on the one delete path that didn't guard it.
  it("upload switch does NOT tombstone a remote file that io.list() FALSELY omits (probePresence guard)", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, "keep.md", "on the server AND on local disk");
    const io = fakeIo({ "x.md": "local only", "keep.md": "still on disk" });
    const realList = io.list.bind(io);
    io.list = async () => { const r = await realList(); r.delete("keep.md"); return r; }; // list() transiently under-reports keep.md
    await switchTo(deps(api, io), "upload");
    expect(files.has("keep.md")).toBe(true); // NOT tombstoned — probePresence (read) re-confirmed it present
    expect(files.has("x.md")).toBe(true);    // the genuinely-local-only file is still pushed
  });
});

describe("streamed reassembly of large downloads (B9 Part B)", () => {
  const big = "x".repeat(9 * 1024 * 1024); // >= STREAM_MIN_BYTES (8 MiB)

  it("streams a large remote file to disk on pull", async () => {
    const { api } = fakeServer();
    await serverPut(api, "big.bin", big);
    const io = fakeIo({});
    await reconcileAll(deps(api, io));
    expect(dec((io as any).m.get("big.bin")!)).toBe(big);
  });

  it("R16 HIGH: a streamed download whose reassembly ≠ the declared hash is REJECTED, not laundered", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, "big.bin", big);
    // Corrupt server MANIFEST: the declared file hash no longer matches its (valid, content-addressed)
    // chunks — the size-preserving case the per-chunk + total-size checks can't catch.
    files.get("big.bin")!.hash = "0".repeat(64);
    const io = fakeIo({});
    const base = new BaseStore();
    const errs: string[] = [];
    await reconcileAll(deps(api, io, { base, onFileError: (p) => errs.push(p) }));
    expect(errs).toContain("big.bin");                 // integrity failure surfaced + isolated
    expect((io as any).m.has("big.bin")).toBe(false);   // corrupt download REMOVED, not left on disk
    expect(base.get("big.bin")).toBeUndefined();        // NOT laundered into base → never re-pushed as authoritative
  });

  it("a large download bypasses the size gate when streaming; without streaming it's skipped", async () => {
    // WITH streaming (appendWrite present) + a low gate → streamed, not skipped
    {
      const { api } = fakeServer();
      await serverPut(api, "big.bin", big);
      const io = fakeIo({});
      const skipped: string[] = [];
      await reconcileAll(deps(api, io, { maxSyncBytes: 1024 * 1024, onSkip: (p) => skipped.push(p) }));
      expect(skipped).not.toContain("big.bin");
      expect(dec((io as any).m.get("big.bin")!)).toBe(big);
    }
    // WITHOUT streaming (no appendWrite) → skipped (buffered path stays gated)
    {
      const { api } = fakeServer();
      await serverPut(api, "big.bin", big);
      const io = fakeIo({});
      delete (io as any).appendWrite;
      const skipped: string[] = [];
      await reconcileAll(deps(api, io, { maxSyncBytes: 1024 * 1024, onSkip: (p) => skipped.push(p) }));
      expect(skipped).toContain("big.bin");
      expect((io as any).m.has("big.bin")).toBe(false);
    }
  });
});

describe("streamed pull racing-edit safety (issueStreamedPullMidEditLoss)", () => {
  const remote = "R".repeat(9 * 1024 * 1024); // >= STREAM_MIN_BYTES → the streamed pull path
  // An io whose streamed writer injects a local edit DURING the stream (first append), simulating a save
  // that lands mid-download. Optionally throws from close() AFTER the rename applied (a post-rename failure).
  function injectingIo(seed: Record<string, string>, target: string, racing: string, closeThrowsAfterRename = false) {
    const io = fakeIo(seed);
    const orig = io.appendWrite!.bind(io);
    (io as any).appendWrite = async (p: string) => {
      const h = await orig(p);
      let injected = false;
      return {
        append: async (b: Uint8Array) => { if (!injected && p === target) { io.m.set(p, enc(racing)); injected = true; } await h.append(b); },
        close: closeThrowsAfterRename && p === target
          ? async () => { await h.close(); throw new Error("post-rename fsync boom"); } // rename applied, THEN a failure
          : h.close,
        abort: h.abort,
      };
    };
    return io;
  }

  it("preserves a mid-stream local edit as a conflict copy — the large-file loss window is closed (fail-first)", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, "big.md", remote);
    const io = injectingIo({ "big.md": "orig" }, "big.md", "my unsaved edit");
    const base = new BaseStore(); base.set("big.md", { hash: await sha256hex(enc("orig")) }); // local==base → decide=pull, expectLocalHash=hash(orig)
    const conf: string[] = [];
    await reconcileAll(deps(api, io, { base, onConflict: (p) => conf.push(p) }));
    const copies = [...io.m.keys()].filter((k) => k.includes("(conflict"));
    expect(copies.length).toBe(1);                                  // the racing edit was preserved…
    expect(dec(io.m.get(copies[0])!)).toBe("my unsaved edit");      // …as a conflict copy of the CURRENT (racing) bytes
    expect(dec(io.m.get("big.md")!)).toBe(remote);                  // remote applied to the path
    expect(base.get("big.md")!.hash).toBe(files.get("big.md")!.hash); // base = remote hash (NOT re-read)
    expect(conf).toContain("big.md");                              // onConflict fired for the original
  });

  it("makes NO spurious copy when there is no racing edit (every-pass seam re-read is false-positive-safe)", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, "big.md", remote);
    const io = fakeIo({ "big.md": "orig" }); // no injection → the file is unchanged at the seam
    const base = new BaseStore(); base.set("big.md", { hash: await sha256hex(enc("orig")) });
    await reconcileAll(deps(api, io, { base }));
    expect([...io.m.keys()].filter((k) => k.includes("(conflict")).length).toBe(0);
    expect(dec(io.m.get("big.md")!)).toBe(remote);
    expect(base.get("big.md")!.hash).toBe(files.get("big.md")!.hash);
  });

  it("a >8 MiB CONFIG file edited mid-stream ABORTS (adjudicate) — never overwrites the local edit, no note-style copy", async () => {
    const cfg = ".obsidian/big.json";
    const { api } = fakeServer();
    await serverPut(api, cfg, remote);
    const io = injectingIo({ [cfg]: "orig-config" }, cfg, "my config edit");
    const base = new BaseStore(); base.set(cfg, { hash: await sha256hex(enc("orig-config")) });
    const confConflicts: string[] = [];
    await reconcileAll(deps(api, io, { base, onConfigConflict: (p) => confConflicts.push(p) }));
    expect(dec(io.m.get(cfg)!)).toBe("my config edit");            // local config edit NOT overwritten
    expect([...io.m.keys()].filter((k) => k.includes("(conflict")).length).toBe(0); // config uses adjudication, not copies
    expect(confConflicts).toContain(cfg);                          // adjudication fired
    expect(base.get(cfg)!.hash).toBe(await sha256hex(enc("orig-config"))); // base unchanged (remote NOT adopted)
  });

  it("a close() failure AFTER the rename does NOT delete the sole surviving racing edit (critic fix)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "big.md", remote);
    const io = injectingIo({ "big.md": "orig" }, "big.md", "my unsaved edit", /*closeThrowsAfterRename*/ true);
    const base = new BaseStore(); base.set("big.md", { hash: await sha256hex(enc("orig")) });
    const errs: string[] = [];
    await reconcileAll(deps(api, io, { base, onFileError: (p) => errs.push(p) }));
    // The pull FAILED post-rename, but the racing edit must SURVIVE — deleting the copy would lose the sole
    // remaining copy of the user's edit (`path` is already the remote at that point). Fail-first without the fix.
    const copies = [...io.m.keys()].filter((k) => k.includes("(conflict"));
    expect(copies.length).toBe(1);
    expect(dec(io.m.get(copies[0])!)).toBe("my unsaved edit"); // the edit is preserved, not orphan-deleted
    expect(errs).toContain("big.md");                          // the failure surfaced (isolated per-file)
  });
});

describe("persisted scan-skip hint (issueScanSkipHintNotPersisted)", () => {
  // A base as it comes back from disk AFTER a reload: built by round-tripping toJSON (the data.json shape),
  // so it carries the now-persisted (size,mtime) stamps. fakeIo.list reports { mtime: 0, size: length }.
  async function reloadedBase(path: string, content: string): Promise<BaseStore> {
    const prior = new BaseStore();
    prior.set(path, { hash: await sha256hex(enc(content)) });
    prior.stampStat(path, enc(content).length, 0); // matches fakeIo.list's (size=length, mtime=0)
    return new BaseStore(JSON.parse(JSON.stringify(prior.toJSON())));
  }

  it("T2/T5: an unchanged file skips the read AND does nothing (no re-hash, no write/remove) after a reload", async () => {
    const { api } = fakeServer();
    await serverPut(api, "n.md", "hello");                 // remote == base → in-sync
    const io = fakeIo({ "n.md": "hello" });
    let reads = 0, writes = 0, removes = 0;
    const or = io.read.bind(io), ow = io.write.bind(io), orm = io.remove.bind(io);
    (io as any).read = async (p: string) => { reads++; return or(p); };
    (io as any).write = async (p: string, b: Uint8Array) => { writes++; return ow(p, b); };
    (io as any).remove = async (p: string) => { removes++; return orm(p); };
    const base = await reloadedBase("n.md", "hello");
    await reconcileAll(deps(api, io, { base }));
    expect(reads).toBe(0);   // the PERSISTED stamp let the reload skip the read+SHA-256 (the whole point)
    expect(writes).toBe(0);  // scan-hit + remote==base → in-sync → noop (null localBytes never dereffed)
    expect(removes).toBe(0);
    expect(dec(io.m.get("n.md")!)).toBe("hello");
  });

  it("T3: a STALE stamp (mtime differs) does NOT mask a changed file — it is re-read + reconciled", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, "n.md", "old");                   // remote == base
    const io = fakeIo({ "n.md": "changed!!" });            // local edited while off (9 bytes, not "old")
    let reads = 0; const or = io.read.bind(io);
    (io as any).read = async (p: string) => { reads++; return or(p); };
    const prior = new BaseStore();
    prior.set("n.md", { hash: await sha256hex(enc("old")) });
    prior.stampStat("n.md", 3, 999);                       // stale: size 3, mtime 999 ≠ local (9, 0)
    const base = new BaseStore(JSON.parse(JSON.stringify(prior.toJSON())));
    await reconcileAll(deps(api, io, { base }));
    expect(reads).toBeGreaterThan(0);                      // mismatch → NOT skipped → the edit is seen…
    expect(files.get("n.md")!.hash).toBe(await sha256hex(enc("changed!!"))); // …and pushed
  });

  it("T4 (safety): a LYING stamp colliding with a remote change makes a CONFLICT COPY, never a silent overwrite", async () => {
    const { api } = fakeServer();
    await serverPut(api, "n.md", "z".repeat(20));          // remote diverged from base
    const io = fakeIo({ "n.md": "x".repeat(13) });         // on-disk content (13 bytes) — an out-of-band edit…
    const prior = new BaseStore();
    prior.set("n.md", { hash: await sha256hex(enc("y".repeat(13))) }); // …whose base.hash is DIFFERENT content…
    prior.stampStat("n.md", 13, 0);                        // …but (size,mtime) COINCIDE → the stamp "lies" (scan-hit)
    const base = new BaseStore(JSON.parse(JSON.stringify(prior.toJSON())));
    const conf: string[] = [];
    await reconcileAll(deps(api, io, { base, onConflict: (p) => conf.push(p) }));
    const copies = [...io.m.keys()].filter((k) => k.includes("(conflict"));
    expect(copies.length).toBe(1);                         // the un-hashed local edit was PRESERVED…
    expect(dec(io.m.get(copies[0])!)).toBe("x".repeat(13)); // …as a conflict copy (applyPull re-reads live)…
    expect(conf).toContain("n.md");                        // …never silently clobbered by the remote pull
  });

  it("T6: a persisted stamp for an ABSENT local file does NOT mask the deletion (delete-remote still fires)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "n.md", "hello");                 // present on the server (== base)
    const io = fakeIo({});                                 // …but GONE locally
    let deletes = 0; const od = api.deleteFile.bind(api);
    (api as any).deleteFile = async (p: string, ev?: number) => { deletes++; return od(p, ev); };
    const base = await reloadedBase("n.md", "hello");      // base still has n.md + its stamp
    await reconcileAll(deps(api, io, { base }));
    expect(deletes).toBeGreaterThan(0); // absence detected + propagated — scan-hit requires locallyPresent, so the stamp can't mask a gone file
  });
});

describe("reconcile sub-phase reporting (connect legibility, L-5)", () => {
  it("fires onStage in order: fetching changes → scanning local files → reconciling N", async () => {
    const { api } = fakeServer();
    await serverPut(api, "a.md", "one");
    await serverPut(api, "b.md", "two");
    const io = fakeIo({ "a.md": "one", "c.md": "local" }); // 2 local files → count surfaces in the 3rd stage
    const stages: string[] = [];
    await reconcileAll(deps(api, io, { onStage: (s) => stages.push(s) }));
    expect(stages[0]).toBe("fetching changes from the server"); // BEFORE the changes() manifest fetch (the slow first hop)
    expect(stages[1]).toBe("scanning local files");             // BEFORE io.list()
    // AFTER the list + classification, keyed on the examined-set size (paths = local ∪ remote ∪ base).
    // "checking … for changes" (not "reconciling") — it examines, transferring only what changed.
    expect(stages[2]).toMatch(/^checking \d+ files for changes$/);
  });
  it("is a no-op when onStage is not wired (poll/remote reconciles don't report stages)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "a.md", "one");
    const io = fakeIo({ "a.md": "one" });
    await expect(reconcileAll(deps(api, io))).resolves.toBeDefined(); // no onStage → no throw, normal pass
  });
});

describe("read-only shared vault (never mutates the server)", () => {
  it("does not upload a local-only file (skips the push)", async () => {
    const { api, files } = fakeServer();
    const io = fakeIo({ "local.md": "mine" });
    const ro: string[] = [];
    await reconcileAll(deps(api, io, { readOnly: true, onReadOnly: (p) => ro.push(p) }));
    expect(files.has("local.md")).toBe(false); // not uploaded to the owner's vault
    expect(ro).toContain("local.md");
  });

  it("still pulls the owner's files", async () => {
    const { api } = fakeServer();
    await serverPut(api, "shared.md", "from owner");
    const io = fakeIo({});
    await reconcileAll(deps(api, io, { readOnly: true }));
    expect(dec((io as any).m.get("shared.md")!)).toBe("from owner");
  });

  it("does not delete on the owner's vault (skips delete-remote)", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, "keep.md", "owner file"); // exists on server + base, not locally
    const io = fakeIo({});
    const base = new BaseStore();
    base.set("keep.md", { hash: await sha256hex(enc("owner file")) });
    // locally absent + base present + remote present-unchanged => decide = delete-remote; read-only must skip it
    await reconcileAll(deps(api, io, { base, readOnly: true }));
    expect(files.has("keep.md")).toBe(true); // NOT deleted on the server
  });

  it("on divergence: owner's version is canonical, local kept as a LOCAL copy, nothing pushed", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, "n.md", "OWNER edit");
    const io = fakeIo({ "n.md": "MY edit" });
    const base = new BaseStore();
    base.set("n.md", { hash: await sha256hex(enc("v1")), text: "v1" }); // both sides changed from base
    const ro: string[] = [], conflicts: string[] = [];
    await reconcileAll(deps(api, io, { base, readOnly: true, onReadOnly: (p) => ro.push(p), onConflict: (p) => conflicts.push(p) }));
    const m = (io as any).m as Map<string, Uint8Array>;
    expect(dec(m.get("n.md")!)).toBe("OWNER edit");         // owner canonical at the path
    const copies = [...m.keys()].filter((k) => k.includes("(conflict"));
    expect(copies.length).toBe(1);
    expect(dec(m.get(copies[0])!)).toBe("MY edit");          // local edit kept locally
    expect([...files.keys()].some((k) => k.includes("(conflict"))).toBe(false); // NOT pushed
    // A resolved conflict (the edit IS preserved + the source restored), so it surfaces via onConflict — NOT
    // onReadOnly, which is reserved for a genuinely un-kept edit the keep-flow could copy (critique F1).
    expect(conflicts).toContain("n.md");
    expect(ro).not.toContain("n.md");
  });

  it("NO-BASE divergence: adopts the owner's version WITHOUT a conflict copy (field: read-only PNGs spuriously copied)", async () => {
    const { api, files } = fakeServer();
    const remote = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0a, 0x01]);
    const local = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0a, 0x02]); // different bytes, no common base
    await serverPutBytes(api, "assets/img.png", remote);
    const io = fakeIo(); io.m.set("assets/img.png", local);
    const conf: string[] = []; const ro: string[] = [];
    await reconcileAll(deps(api, io, { readOnly: true, onConflict: (p) => conf.push(p), onReadOnly: (p) => ro.push(p) }));
    const m = io.m;
    expect([...m.get("assets/img.png")!]).toEqual([...remote]); // owner canonical, adopted byte-for-byte
    expect([...m.keys()].filter((k) => k.includes("(conflict"))).toEqual([]); // NO litter copy on a read-only share
    expect(conf).toEqual([]); // not flagged as a conflict
    expect(ro).toEqual([]);   // not reported as "won't sync"
    expect([...files.keys()].some((k) => k.includes("(conflict"))).toBe(false);
  });

  it("an EXISTING conflict copy on a read-only share is NOT reported as 'won't sync' (noise suppression)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "keep.md", "owner");
    // a leftover conflict copy sits locally (local-only new file); on read-only it can't push
    const io = fakeIo({ "keep.md": "owner", "keep (conflict Pixel 9 20260712193013-09ba63).md": "old local" });
    const ro: string[] = [];
    await reconcileAll(deps(api, io, { readOnly: true, onReadOnly: (p) => ro.push(p) }));
    expect(ro).toEqual([]); // the conflict-copy file is deliberately local — not a failed sync (the primary stays quiet)
  });

  it("panel CV7: the same conflict copy IS reported through onReadOnlyCopy, so a mount's keeper flow can offer it", async () => {
    const { api } = fakeServer();
    await serverPut(api, "keep.md", "owner");
    const io = fakeIo({ "keep.md": "owner", "keep (conflict Pixel 9 20260712193013-09ba63).md": "old local" });
    const ro: string[] = []; const copies: string[] = [];
    await reconcileAll(deps(api, io, { readOnly: true, onReadOnly: (p) => ro.push(p), onReadOnlyCopy: (p) => copies.push(p) }));
    expect(ro).toEqual([]);
    expect(copies).toEqual(["keep (conflict Pixel 9 20260712193013-09ba63).md"]);
  });
});

describe("config sync: additive + adjudicated (never auto-delete, never resurrect)", () => {
  // Use app.json as the GENERIC opaque-config fixture — community-plugins.json now has special
  // union-merge semantics (tested separately), so it no longer adjudicates on divergence.
  const CP = ".obsidian/app.json";
  const PLG = ".obsidian/plugins/foo/main.js";

  it("accepts=false → a filtered config path is skipped entirely (no write, no base, no delete)", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, PLG, "plugin code"); // server has it
    const io = fakeIo({});                     // local doesn't
    const base = new BaseStore();
    const conflicts: string[] = [];
    await reconcileAll(deps(api, io, { base, accepts: (p) => !p.startsWith(".obsidian/plugins/"), onConfigConflict: (p) => conflicts.push(p) }));
    expect((io as any).m.has(PLG)).toBe(false); // not pulled
    expect(files.has(PLG)).toBe(true);          // not deleted on the server
    expect(base.get(PLG)).toBeUndefined();      // NO phantom base recorded
    expect(conflicts).toEqual([]);              // just ignored, not even a conflict
  });

  it("does NOT manufacture a delete-remote from a filtered path w/ a phantom base (the reported data-loss bug)", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, PLG, "plugin code");
    const io = fakeIo({});
    const base = new BaseStore();
    base.set(PLG, { hash: await sha256hex(enc("plugin code")) }); // phantom base from an earlier dropped write
    await reconcileAll(deps(api, io, { base, accepts: (p) => !p.startsWith(".obsidian/plugins/") }));
    expect(files.has(PLG)).toBe(true); // server keeps the plugin — no phantom deletion
  });

  it("additive: an accepted config file present only on the server is pulled (defer to data)", async () => {
    const { api } = fakeServer();
    await serverPut(api, CP, `["foo"]`);
    const io = fakeIo({});
    await reconcileAll(deps(api, io, { accepts: () => true }));
    expect(dec((io as any).m.get(CP)!)).toBe(`["foo"]`);
  });

  it("removal (local gone, remote==base) → PROPAGATES: server file deleted (auto-remove, D0013)", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, CP, `["foo"]`);          // remote still has it
    const io = fakeIo({});                          // genuinely removed locally
    const base = new BaseStore();
    base.set(CP, { hash: await sha256hex(enc(`["foo"]`)) }); // we HELD it (evidenced removal)
    const conflicts: string[] = [];
    await reconcileAll(deps(api, io, { base, accepts: () => true, onConfigConflict: (p) => conflicts.push(p) }));
    expect(conflicts).toEqual([]);                 // a genuine removal is NOT adjudicated — it propagates
    expect(files.has(CP)).toBe(false);             // server file removed (auto-remove everywhere)
  });

  it("removal (server TOMBSTONED it, local==base) → PROPAGATES: local file deleted (auto-remove, D0013)", async () => {
    const { api } = fakeServer();
    await serverPut(api, CP, `["foo"]`);
    await serverPut(api, "other.md", "keeps the manifest non-empty");
    const io = fakeIo({ [CP]: `["foo"]`, "other.md": "keeps the manifest non-empty" });
    const base = new BaseStore();
    base.set(CP, { hash: await sha256hex(enc(`["foo"]`)) });
    base.set("other.md", { hash: await sha256hex(enc("keeps the manifest non-empty")) });
    await api.deleteFile(CP); // a REAL config removal on another device → server records a tombstone
    const conflicts: string[] = [];
    await reconcileAll(deps(api, io, { base, accepts: () => true, onConfigConflict: (p) => conflicts.push(p) }));
    expect(conflicts).toEqual([]);                 // a genuine (tombstoned) removal propagates, not adjudicated
    expect((io as any).m.has(CP)).toBe(false);     // local file removed (the server's removal applied)
  });

  it("divergence (both differ, no common base) → adjudicate, NO crash, NO garbage conflict copy", async () => {
    const { api, files } = fakeServer();            // the exact reported log case
    await serverPut(api, CP, `["foo","server"]`);
    const io = fakeIo({ [CP]: `["foo","local"]` });
    const conflicts: string[] = [];
    await reconcileAll(deps(api, io, { accepts: () => true, onConfigConflict: (p) => conflicts.push(p) }));
    expect(conflicts).toContain(CP);
    const copies = [...(io as any).m.keys()].filter((k: string) => k.includes("(conflict"));
    expect(copies.length).toBe(0);                              // no garbage conflict-copy file
    expect(dec((io as any).m.get(CP)!)).toBe(`["foo","local"]`); // local kept as-is
    expect([...files.keys()].some((k) => k.includes("(conflict"))).toBe(false); // nothing pushed
  });

  it("resolveConfigConflict('local') on divergence pushes the local copy canonical", async () => {
    const { api } = fakeServer();
    await serverPut(api, CP, `["server"]`);
    const io = fakeIo({ [CP]: `["local"]` });
    await resolveConfigConflict(deps(api, io, { accepts: () => true }), CP, "local");
    const io2 = fakeIo({});
    await reconcileAll(deps(api, io2, { accepts: () => true }));
    expect(dec((io2 as any).m.get(CP)!)).toBe(`["local"]`); // server now holds local's version
  });

  it("resolveConfigConflict('remote') on divergence pulls the server copy", async () => {
    const { api } = fakeServer();
    await serverPut(api, CP, `["server"]`);
    const io = fakeIo({ [CP]: `["local"]` });
    await resolveConfigConflict(deps(api, io, { accepts: () => true }), CP, "remote");
    expect(dec((io as any).m.get(CP)!)).toBe(`["server"]`);
  });

  it("resolveConfigConflict('local') when removed locally propagates the removal to the server", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, CP, `["foo"]`);
    const io = fakeIo({}); // removed here
    await resolveConfigConflict(deps(api, io, { accepts: () => true }), CP, "local");
    expect(files.has(CP)).toBe(false); // user chose the removal → server drops it
  });

  it("resolveConfigConflict('remote') when removed locally restores it (user-chosen)", async () => {
    const { api } = fakeServer();
    await serverPut(api, CP, `["foo"]`);
    const io = fakeIo({});
    await resolveConfigConflict(deps(api, io, { accepts: () => true }), CP, "remote");
    expect(dec((io as any).m.get(CP)!)).toBe(`["foo"]`);
  });

  it("per-file isolation: one file's write error does not abort the whole reconcile", async () => {
    const { api } = fakeServer();
    await serverPut(api, "good.md", "ok");
    await serverPut(api, "bad.md", "boom");
    const io = fakeIo({});
    const origWrite = (io as any).write.bind(io);
    (io as any).write = async (p: string, b: Uint8Array) => { if (p === "bad.md") throw new Error("disk full"); return origWrite(p, b); };
    const errs: string[] = [];
    await reconcileAll(deps(api, io, { onFileError: (p) => errs.push(p) }));
    expect(errs).toContain("bad.md");
    expect(dec((io as any).m.get("good.md")!)).toBe("ok"); // the other file still synced
  });
});

// R13: the frequent tick runs a CONFIG-ONLY re-hash (cheap) instead of a whole-vault reconcile.
// It must push local config edits/removals (which fire no reliable vault event) WITHOUT touching notes.
describe("reconcileLocalConfig (config-only scan, R13)", () => {
  const CP = ".obsidian/app.json";

  it("pushes a LOCAL config edit and leaves NOTES untouched", async () => {
    const { api } = fakeServer();
    await serverPut(api, CP, "OLD");
    await serverPut(api, "note.md", "NOTE");
    const io = fakeIo({ [CP]: "NEW-LOCAL", "note.md": "NOTE-CHANGED-LOCALLY" });
    const base = new BaseStore();
    base.set(CP, { hash: await sha256hex(enc("OLD")), text: "OLD" });
    base.set("note.md", { hash: await sha256hex(enc("NOTE")), text: "NOTE" });
    await reconcileLocalConfig(deps(api, io, { base, accepts: () => true }));
    const after = await api.changes(0);
    const cfg = after.upserts.find((m) => m.path === CP)!;
    const note = after.upserts.find((m) => m.path === "note.md")!;
    expect(cfg.hash).toBe(await sha256hex(enc("NEW-LOCAL"))); // config edit pushed
    expect(note.hash).toBe(await sha256hex(enc("NOTE")));      // a locally-changed NOTE is NOT touched by the config-only scan
  });

  it("propagates a LOCAL config removal (base present, file gone)", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, CP, "cfg");
    const io = fakeIo({}); // config file removed locally (no vault event on mobile)
    const base = new BaseStore();
    base.set(CP, { hash: await sha256hex(enc("cfg")), text: "cfg" }); // we HELD it → evidenced removal
    await reconcileLocalConfig(deps(api, io, { base, accepts: () => true }));
    expect(files.has(CP)).toBe(false); // auto-remove propagated to the server
  });

  it("is a NO-OP when config is unchanged vs base (no spurious push)", async () => {
    const { api } = fakeServer();
    await serverPut(api, CP, "same");
    const before = (await api.changes(0)).version;
    const io = fakeIo({ [CP]: "same" });
    const base = new BaseStore();
    base.set(CP, { hash: await sha256hex(enc("same")), text: "same" });
    await reconcileLocalConfig(deps(api, io, { base, accepts: () => true }));
    expect((await api.changes(0)).version).toBe(before); // nothing committed
  });
});

describe("critique fixes — data integrity + correctness", () => {
  const CP = ".obsidian/app.json"; // generic opaque-config fixture (community-plugins.json is union-merged now)

  it("CO-1: both-absent clears the stale base, so recreating with identical content is pushed, not deleted", async () => {
    const { api, files } = fakeServer();
    const io = fakeIo({});                                   // file absent locally
    const base = new BaseStore();
    base.set("x.md", { hash: await sha256hex(enc("v1")) });  // base has it; neither side does
    const d = deps(api, io, { base });
    await reconcileAll(d);                                    // both absent + base present → in-sync + CLEAR base
    expect(base.get("x.md")).toBeUndefined();                // stale base cleared
    (io as any).m.set("x.md", enc("v1"));                    // recreate locally with the SAME bytes base held
    await reconcileAll(d);                                    // local present, base absent, remote absent → push
    expect(files.has("x.md")).toBe(true);                    // pushed, NOT deleted
    expect((io as any).m.has("x.md")).toBe(true);
  });

  it("DI-1: a partial-shrink server that dropped files WITHOUT tombstones — restore, never delete", async () => {
    // Restore-from-backup / reindex-over-incomplete-dir advertises some files, silently drops others,
    // and has NO tombstones for the dropped ones. Every dropped file is restored, not deleted.
    const { api, files } = fakeServer();
    const seed: Record<string, string> = {}; for (let i = 0; i < 8; i++) seed[`n${i}.md`] = `c${i}`;
    const io = fakeIo(seed);
    const base = new BaseStore(); for (let i = 0; i < 8; i++) base.set(`n${i}.md`, { hash: await sha256hex(enc(`c${i}`)) });
    for (let i = 0; i < 3; i++) await serverPut(api, `n${i}.md`, `c${i}`); // only 3 of 8 advertised (5 dropped, no tombstones)
    await reconcileAll(deps(api, io, { base }));
    for (let i = 3; i < 8; i++) {
      expect((io as any).m.has(`n${i}.md`)).toBe(true); // the 5 dropped NOT deleted
      expect(files.has(`n${i}.md`)).toBe(true);          // restored to the server
    }
  });

  it("deletes exactly the files the server TOMBSTONED (a real small delete propagates)", async () => {
    const { api } = fakeServer();
    const seed: Record<string, string> = {}; for (let i = 0; i < 8; i++) seed[`n${i}.md`] = `c${i}`;
    const io = fakeIo(seed);
    const base = new BaseStore(); for (let i = 0; i < 8; i++) base.set(`n${i}.md`, { hash: await sha256hex(enc(`c${i}`)) });
    for (let i = 0; i < 8; i++) await serverPut(api, `n${i}.md`, `c${i}`); // all 8 synced
    await api.deleteFile("n6.md"); await api.deleteFile("n7.md");           // 2 REAL deletions → tombstones
    await reconcileAll(deps(api, io, { base }));
    expect((io as any).m.has("n6.md")).toBe(false); // tombstoned delete propagates
    expect((io as any).m.has("n7.md")).toBe(false);
    for (let i = 0; i < 6; i++) expect((io as any).m.has(`n${i}.md`)).toBe(true); // the rest untouched
  });

  it("DI-2: rejects a downloaded file whose reassembled bytes don't match the claimed hash", async () => {
    const { api, chunks, files } = fakeServer();
    await serverPut(api, "n.md", "good content");
    for (const h of files.get("n.md")!.chunks) chunks.set(h, enc("CORRUPTED")); // rot the stored blob
    const io = fakeIo({});
    const errs: string[] = [];
    await reconcileAll(deps(api, io, { onFileError: (p) => errs.push(p) }));
    expect((io as any).m.has("n.md")).toBe(false); // corrupt bytes NOT written
    expect(errs).toContain("n.md");                 // surfaced as a per-file error
  });

  it("CO-3: config edit-vs-delete is adjudicated, not silently resurrected", async () => {
    const { api } = fakeServer();
    await serverPut(api, CP, `["edited-remotely"]`);          // remote EDITED
    const io = fakeIo({});                                    // locally REMOVED
    const base = new BaseStore();
    base.set(CP, { hash: await sha256hex(enc(`["original"]`)) }); // both diverged from this base
    const conflicts: string[] = [];
    await reconcileAll(deps(api, io, { base, accepts: () => true, onConfigConflict: (p) => conflicts.push(p) }));
    expect(conflicts).toContain(CP);               // edit-wins-pull on config → adjudicate
    expect((io as any).m.has(CP)).toBe(false);     // NOT resurrected locally
  });

  it("PROTO-1: pushFile does NOT advance the poll cursor (concurrent remote commits aren't skipped)", async () => {
    const { api } = fakeServer();
    const io = fakeIo({ "a.md": "hi" });
    const state = { version: 5 };
    await pushFile({ api, io, state, cache: new Map() as ChunkCache }, "a.md"); // commits, bumps the SERVER version
    expect(state.version).toBe(5); // our poll cursor must stay put, so changes(5) still returns any remote commit
  });

  it("PROTO-2: a corrupt blob on the MERGE path is rejected, not merged over the local file", async () => {
    const { api, chunks, files } = fakeServer();
    await serverPut(api, "n.md", "REMOTE");
    const io = fakeIo({ "n.md": "LOCAL" });
    const base = new BaseStore();
    base.set("n.md", { hash: await sha256hex(enc("BASE")), text: "BASE" }); // both diverged from base → merge/conflict-copy
    for (const h of files.get("n.md")!.chunks) chunks.set(h, enc("CORRUPT")); // rot the remote blob
    const errs: string[] = [];
    await reconcileAll(deps(api, io, { base, onFileError: (p) => errs.push(p) }));
    expect(dec((io as any).m.get("n.md")!)).toBe("LOCAL"); // local NOT overwritten with corrupt bytes
    expect(errs).toContain("n.md");
  });
});

describe("originalOfConflictCopy — derive the pending-conflict set from filenames", () => {
  it("round-trips conflictCopyName back to the original path (with dir + ext + tag)", () => {
    const copy = conflictCopyName("notes/foo.md", "MyLaptop", new Date(Date.UTC(2026, 6, 8, 13, 15, 0)), "abc123");
    expect(copy).toBe("notes/foo (conflict MyLaptop 20260708131500-abc123).md");
    expect(originalOfConflictCopy(copy)).toBe("notes/foo.md");
  });
  it("recovers the original even when the device name has spaces and there's no tag", () => {
    const copy = conflictCopyName("a b.md", "My Phone 12", new Date(Date.UTC(2026, 0, 1, 0, 0, 0)), "");
    expect(originalOfConflictCopy(copy)).toBe("a b.md");
  });
  it("returns null for ordinary files, including a user file that merely mentions '(conflict …)'", () => {
    expect(originalOfConflictCopy("notes/foo.md")).toBeNull();
    expect(originalOfConflictCopy("a (conflict about war).md")).toBeNull(); // no 14-digit timestamp
    expect(isConflictCopy("plain.md")).toBe(false);
  });
});

describe("deriveNoteConflicts — the SINGLE source of truth (D-conflict-model): conflicts ARE vault files", () => {
  it("derives conflicts from the vault file list; ignores ordinary files AND look-alike user files", () => {
    const copy = conflictCopyName("notes/foo.md", "Phone", new Date(Date.UTC(2026, 6, 8, 13, 15, 0)), "abc123");
    const paths = ["notes/foo.md", copy, "a (conflict about war).md", "readme.md"];
    const derived = deriveNoteConflicts(paths);
    expect(derived).toEqual([{ copy, original: "notes/foo.md" }]); // only the real owned copy
  });
  it("empty vault → no conflicts (and a resolved copy simply drops out on the next derivation)", () => {
    expect(deriveNoteConflicts([])).toEqual([]);
    const copy = conflictCopyName("n.md", "Dev", new Date(Date.UTC(2026, 0, 1, 0, 0, 0)), "aa11bb");
    expect(deriveNoteConflicts([copy]).length).toBe(1);        // present → listed
    expect(deriveNoteConflicts(["n.md"]).length).toBe(0);      // copy gone → not a conflict, no stale entry
  });
});

describe("C1: a present-but-unreadable file is never propagated as a deletion", () => {
  it("a transient local read error on a synced file does NOT delete it on the server", async () => {
    const { api } = fakeServer();
    await serverPut(api, "n.md", "hello");                 // server has it, unchanged (R === B)
    const io = fakeIo({ "n.md": "hello" });                // and it's present locally (list() sees it)
    const base = new BaseStore();
    base.set("n.md", { hash: await sha256hex(enc("hello")), text: "hello" }); // previously synced
    // Simulate an antivirus/cloud-placeholder read failure while list() still reports the file present.
    const badIo = { ...io, read: async (p: string) => { if (p === "n.md") throw new Error("EBUSY"); return io.read(p); } };
    const errs: string[] = [];
    await reconcileAll(deps(api, badIo as any, { base, onFileError: (p) => errs.push(p) }));
    // Must be SKIPPED, not deleted: the server still has the file (no phantom delete-remote to peers).
    expect((await api.changes(0)).upserts.some((m) => m.path === "n.md")).toBe(true);
    expect(errs).toContain("n.md");
  });
});

describe("conflict handling: merge where clean, else conflict copy + device name", () => {
  it("cleanly-mergeable concurrent edits are auto-merged (no copy)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "n.md", "l1\nl2\nl3\n");
    const io = fakeIo({ "n.md": "l1\nl2\nl3\n" });
    const base = new BaseStore();
    base.set("n.md", { hash: await sha256hex(enc("l1\nl2\nl3\n")), text: "l1\nl2\nl3\n" });
    (io as any).m.set("n.md", enc("L1\nl2\nl3\n"));   // local edits line 1
    await serverPut(api, "n.md", "l1\nl2\nL3\n");       // remote edits line 3 (non-overlapping)
    await reconcileAll(deps(api, io, { base }));
    const merged = dec((io as any).m.get("n.md")!);
    expect(merged).toContain("L1"); expect(merged).toContain("L3"); // both edits merged
    expect([...(io as any).m.keys()].some((k: string) => k.includes("(conflict"))).toBe(false); // no copy
  });

  it("overlapping edits that can't merge cleanly fall back to a conflict copy", async () => {
    const { api } = fakeServer();
    await serverPut(api, "n.md", "l1\nl2\nl3\n");
    const io = fakeIo({ "n.md": "l1\nl2\nl3\n" });
    const base = new BaseStore();
    base.set("n.md", { hash: await sha256hex(enc("l1\nl2\nl3\n")), text: "l1\nl2\nl3\n" });
    (io as any).m.set("n.md", enc("l1\nLOCAL\nl3\n"));  // local edits line 2
    await serverPut(api, "n.md", "l1\nREMOTE\nl3\n");     // remote edits the SAME line 2 (overlap)
    await reconcileAll(deps(api, io, { base }));
    const m = (io as any).m as Map<string, Uint8Array>;
    expect(dec(m.get("n.md")!)).toBe("l1\nREMOTE\nl3\n"); // remote canonical when merge can't be clean
    const copies = [...m.keys()].filter((k) => k.includes("(conflict"));
    expect(copies.length).toBe(1);
    expect(dec(m.get(copies[0])!)).toBe("l1\nLOCAL\nl3\n"); // local kept as a copy
  });

  it("the device name flows into the conflict-copy filename", async () => {
    const { api } = fakeServer();
    await serverPut(api, "note.md", "SERVER");
    const io = fakeIo({ "note.md": "LOCAL" }); // no base -> conflict-copy
    await reconcileAll(deps(api, io, { device: "MyLaptop" }));
    const copy = [...(io as any).m.keys()].find((k: string) => k.includes("(conflict"));
    expect(copy).toContain("MyLaptop");
  });
});

describe("commit CAS (optimistic concurrency)", () => {
  it("a reconcile push sends the current remote version as the CAS expected_version", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, "n.md", "v1");
    const rmeta = files.get("n.md")!;
    const hv1 = await sha256hex(enc("v1"));
    const base = new BaseStore(); base.set("n.md", { hash: hv1 }); // last-synced == remote (B===R)
    const io = fakeIo({ "n.md": "v2" });                           // locally edited → decide 'push'
    let sent: CommitRequest | undefined;
    const spy: SyncApi = { ...api, async commit(r) { sent = r; return api.commit(r); } };
    await reconcileAll(deps(spy, io, { base }));
    expect(sent?.expectedVersion).toBe(rmeta.version); // CAS base = the remote version we saw
  });

  it("a 409 CommitConflictError on push is isolated — local kept, base NOT advanced (next reconcile merges)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "n.md", "v1");
    const hv1 = await sha256hex(enc("v1"));
    const base = new BaseStore(); base.set("n.md", { hash: hv1 });
    const io = fakeIo({ "n.md": "v2" });
    const conflicting: SyncApi = { ...api, async commit() { throw new CommitConflictError("server advanced"); } };
    const errors: string[] = [];
    await reconcileAll(deps(conflicting, io, { base, onFileError: (p) => errors.push(p) }));
    expect(errors).toContain("n.md");                  // conflict isolated per-file, never fatal
    expect(dec((io as any).m.get("n.md"))).toBe("v2");  // local edit preserved, not clobbered
    expect(base.get("n.md")?.hash).toBe(hv1);           // base unchanged → next pass sees divergence → merge
  });

  it("Round-6 CONC: a CAS conflict on the SINGLE-PATH event reconcile is isolated (no throw → engine won't flap offline)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "n.md", "v1");
    const hv1 = await sha256hex(enc("v1"));
    const base = new BaseStore(); base.set("n.md", { hash: hv1 }); // base==remote → local edit decides 'push'
    const io = fakeIo({ "n.md": "v2" });
    const conflicting: SyncApi = { ...api, async commit() { throw new CommitConflictError("advanced"); } };
    const errors: string[] = [];
    // Must RESOLVE (not reject): a throw here becomes failToOffline in the engine — an offline flap
    // on a routine concurrent edit. It isolates the conflict instead and converges next pass.
    await expect(reconcilePath(deps(conflicting, io, { base, onFileError: (p) => errors.push(p) }), "n.md", 2)).resolves.toBeUndefined();
    expect(errors).toContain("n.md");
    expect(dec((io as any).m.get("n.md"))).toBe("v2"); // local edit preserved
    expect(base.get("n.md")?.hash).toBe(hv1);          // base unchanged → merges next pass
  });

  it("Round-6 CONC: a non-conflict error on the single-path reconcile STILL propagates (engine goes offline)", async () => {
    const { api } = fakeServer();
    const io = fakeIo({ "n.md": "v2" });
    const broken: SyncApi = { ...api, async fileMeta() { throw new Error("network down"); } };
    // A genuine connectivity error must NOT be swallowed — the engine should go offline + reconnect.
    await expect(reconcilePath(deps(broken, io), "n.md", 2)).rejects.toThrow("network down");
  });
});

describe("reconcileDelta (RS-3 incremental remote reconcile)", () => {
  it("reconciles ONLY the delta's paths — a full-vault change is left untouched", async () => {
    const { api, files } = fakeServer();
    await serverPut(api, "changed.md", "from server");
    const delta = await api.changes(0);                    // upserts:[changed.md], deletes:[]
    const io = fakeIo({ "untouched.md": "local-only, not in the delta" });
    await reconcileDelta(deps(api, io), delta);
    expect(dec((io as any).m.get("changed.md"))).toBe("from server"); // the delta path pulled
    expect(files.has("untouched.md")).toBe(false);          // NOT pushed — it wasn't in the delta
  });

  it("applies a delta tombstone (real positive-evidence deletion)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "gone.md", "v1");
    const io = fakeIo({ "gone.md": "v1" });
    const base = new BaseStore(); base.set("gone.md", { hash: await sha256hex(enc("v1")) });
    const d = deps(api, io, { base });
    await api.deleteFile("gone.md");                        // server records a tombstone
    const delta = await api.changes(0);                     // upserts:[], deletes:[gone.md]
    await reconcileDelta(d, delta);
    expect((io as any).m.has("gone.md")).toBe(false);       // deleted locally on the tombstone
  });

  it("D0041: HOLDS an incoming tombstone delta that exceeds the user's threshold (keeps the files for confirmation)", async () => {
    const { api } = fakeServer();
    const seed: Record<string, string> = {}; for (let i = 0; i < 10; i++) seed[`f${i}.md`] = "x";
    const io = fakeIo(seed);
    const base = new BaseStore();
    const hx = await sha256hex(enc("x"));
    for (let i = 0; i < 10; i++) base.set(`f${i}.md`, { hash: hx });
    // A delta that tombstones 8 of 10 base files at once. With the user policy "hold > 5 files", the batch is
    // HELD for confirmation, not applied.
    const delta = { version: 100, upserts: [], deletes: Array.from({ length: 8 }, (_, i) => ({ path: `f${i}.md`, version: 90 + i })) };
    const guarded: string[] = [];
    await reconcileDelta(deps(api, io, { base, bulkDeleteStrategy: "count", bulkDeleteThreshold: 5, onGuard: (p) => guarded.push(p) }), delta as any);
    for (let i = 0; i < 8; i++) expect((io as any).m.has(`f${i}.md`)).toBe(true); // kept (held), not deleted
    expect(guarded.length).toBe(8); // all 8 surfaced for review
  });
  it("D0041: APPLIES an incoming tombstone delta BELOW the threshold immediately (no confirmation)", async () => {
    const { api } = fakeServer();
    const seed: Record<string, string> = {}; for (let i = 0; i < 10; i++) seed[`f${i}.md`] = "x";
    const io = fakeIo(seed);
    const base = new BaseStore();
    const hx = await sha256hex(enc("x"));
    for (let i = 0; i < 10; i++) base.set(`f${i}.md`, { hash: hx });
    const delta = { version: 100, upserts: [], deletes: Array.from({ length: 3 }, (_, i) => ({ path: `f${i}.md`, version: 90 + i })) };
    const guarded: string[] = [];
    await reconcileDelta(deps(api, io, { base, bulkDeleteStrategy: "count", bulkDeleteThreshold: 5, onGuard: (p) => guarded.push(p) }), delta as any);
    for (let i = 0; i < 3; i++) expect((io as any).m.has(`f${i}.md`)).toBe(false); // 3 <= 5 → applied immediately
    expect(guarded.length).toBe(0);
  });
});

describe("RS-4 base-text cap", () => {
  it("keeps merge-ancestor text for a small file but hash-only for a large one", async () => {
    const { api } = fakeServer();
    const small = "small note";
    const large = "x".repeat(MAX_BASE_TEXT_BYTES + 10); // just over the 1 MiB cap
    const io = fakeIo({ "small.md": small, "large.md": large });
    const base = new BaseStore();
    await reconcileAll(deps(api, io, { base }));
    expect(base.get("small.md")?.text).toBe(small);       // small text kept (3-way merge works)
    expect(base.get("large.md")?.text).toBeUndefined();    // over the cap -> hash-only base
    expect(base.get("large.md")?.hash).toBeTruthy();       // still tracked (conflict-copies on divergence)
  });
});

// R14 perf (Finding 2): a whole-vault reconcile must NOT re-read + re-hash a file whose (size,mtime)
// are unchanged since it was last confirmed in-sync — the scan-skip cache.
describe("R14 perf: scan-skip cache", () => {
  it("a second whole-vault pass does NOT re-read an unchanged file", async () => {
    const { api } = fakeServer();
    await serverPut(api, "a.md", "content A");
    const io = fakeIo({ "a.md": "content A" });
    const base = new BaseStore();
    const d = deps(api, io, { base });
    await reconcileAll(d); // first pass: reads + hashes + stamps (size,mtime) into base
    let reads = 0;
    const orig = (io as any).read.bind(io);
    (io as any).read = async (p: string) => { reads++; return orig(p); };
    await reconcileAll(d); // second pass: (size,mtime) unchanged → scan-skip, no read
    expect(reads).toBe(0);
  });

  it("R15 DI#1: a scan-hit never delete-locals on an ASSUMED hash (masked edit + server tombstone keeps the file)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "n.md", "AAA");
    await api.deleteFile("n.md");                 // server TOMBSTONES it → rmeta now absent for n.md
    const io = fakeIo({ "n.md": "BBB" });          // locally EDITED to same-LENGTH content (size+mtime match the stamp)
    const base = new BaseStore();
    base.set("n.md", { hash: await sha256hex(enc("AAA")), size: 3, mtime: 0 }); // stamped as in-sync at "AAA"
    await reconcileAll(deps(api, io, { base }));
    // scan-skip is gated on rmeta PRESENT, so a tombstoned path is READ (not assumed) → local != base
    // → edit-wins-keep-local preserves + re-pushes it. It must NOT be silently delete-local'd.
    expect(dec(await io.read("n.md"))).toBe("BBB");
  });

  it("a CHANGED file (different size) is still re-read and re-synced", async () => {
    const { api } = fakeServer();
    await serverPut(api, "a.md", "v1");
    const io = fakeIo({ "a.md": "v1" });
    const base = new BaseStore();
    const d = deps(api, io, { base });
    await reconcileAll(d);
    await io.write("a.md", enc("v2-longer")); // size + mtime differ from the stamped hint
    let reads = 0;
    const orig = (io as any).read.bind(io);
    (io as any).read = async (p: string) => { reads++; return orig(p); };
    await reconcileAll(d);
    expect(reads).toBeGreaterThan(0);                          // cache MISS → re-read
    expect((await api.changes(0)).upserts.find((m) => m.path === "a.md")!.hash)
      .toBe(await sha256hex(enc("v2-longer")));                 // and the change was pushed
  });
});

// R14: the incremental delta/config-scan paths must not silently strand a transiently-failed file
// (below the cursor → not retried until the 15-min full scan) or flap the whole engine offline.
describe("R14 sync-correctness fixes", () => {
  it("sync#1: a failed remote pull holds the delta cursor below its version so it's retried", async () => {
    const { api } = fakeServer();
    await serverPut(api, "a.md", "A"); // server version 2
    await serverPut(api, "b.md", "B"); // server version 3
    const io = fakeIo({});
    const origWrite = (io as any).write.bind(io);
    (io as any).write = async (p: string, b: Uint8Array) => { if (p === "a.md") throw new Error("disk full"); return origWrite(p, b); };
    const state = { version: 1 };
    const delta = await api.changes(1); // upserts a.md(v2)+b.md(v3), delta.version=3
    const errs: string[] = [];
    await reconcileDelta(deps(api, io, { state, accepts: () => true, onFileError: (p) => errs.push(p) }), delta);
    expect(errs).toContain("a.md");
    expect(state.version).toBe(1);         // held below a.md's failed version (2), NOT advanced to 3
    expect((io as any).m.has("b.md")).toBe(true); // the healthy sibling still applied (isolation)
  });

  it("sync#1: a clean delta still advances the cursor fully (no regression)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "a.md", "A");
    await serverPut(api, "b.md", "B");
    const io = fakeIo({});
    const state = { version: 1 };
    const delta = await api.changes(1);
    await reconcileDelta(deps(api, io, { state, accepts: () => true }), delta);
    expect(state.version).toBe(delta.version); // no failures → cursor advances to the server version
  });

  it("R18: a permanently-failing pull stops pinning the cursor after MAX_PULL_RETRIES + fires onPullExhausted", async () => {
    const { api } = fakeServer();
    await serverPut(api, "keep.md", "anchor");
    const io = fakeIo({});
    const state = { version: 0 };
    const budget = new Map<string, { version: number; count: number }>();
    const exhausted: string[] = [];
    const d = deps(api, io, { state, retryBudget: budget, onPullExhausted: (p) => exhausted.push(p), onFileError: () => {} });
    await reconcileAll(d); // keep.md syncs; cursor advances to the server version
    // Add a file whose download will ALWAYS fail (simulate a corrupt server copy).
    await serverPut(api, "bad.md", "payload");
    const badV = (await api.changes(0)).upserts.find((m) => m.path === "bad.md")!.version;
    (api as any).getChunk = async () => { throw new Error("corrupt chunk fetch"); };
    // Poll repeatedly. Under budget the cursor is HELD below bad.md; once exhausted it advances past.
    for (let i = 0; i < MAX_PULL_RETRIES; i++) {
      await reconcileDelta(d, await api.changes(state.version));
    }
    expect(exhausted).toContain("bad.md");                 // gave up after MAX_PULL_RETRIES failures
    expect((io as any).m.has("bad.md")).toBe(false);        // never applied (corrupt)
    expect(state.version).toBeGreaterThanOrEqual(badV);     // cursor advanced PAST it (no longer re-downloaded every poll)
  });

  it("R20: switchTo(upload) does NOT restore old base for a failed push (local preserved, never silently overwritten)", async () => {
    const { api } = fakeServer();
    await serverPut(api, "shared.md", "TARGET"); // the target vault already holds shared.md, different content
    await serverPut(api, "keep.md", "k");
    const io = fakeIo({ "shared.md": "LOCAL-WINS", "keep.md": "k" });
    const base = new BaseStore();
    base.set("shared.md", { hash: await sha256hex(enc("OLD")) }); // stale OLD-vault base
    const realCommit = api.commit.bind(api);
    (api as any).commit = async (req: any) => { if (req.path === "shared.md") throw new Error("push failed"); return realCommit(req); };
    const errs: string[] = [];
    await switchTo(deps(api, io, { base, onFileError: (p) => errs.push(p) }), "upload");
    expect(errs).toContain("shared.md");
    // Base must NOT be restored to the old-vault entry — leaving it null makes the retry conflict-COPY
    // (preserving LOCAL), never decide()=pull that would silently overwrite local with the target's copy.
    expect(base.get("shared.md")).toBeUndefined();
  });

  it("sync#2: reconcileLocalConfig isolates a per-file error instead of flapping the engine offline", async () => {
    const { api } = fakeServer();
    await serverPut(api, ".obsidian/app.json", "cfg");
    const io = fakeIo({ ".obsidian/app.json": "local-edit" });
    const base = new BaseStore();
    base.set(".obsidian/app.json", { hash: await sha256hex(enc("cfg")), text: "cfg" });
    (api as any).fileMeta = async () => { throw new Error("HTTP 500"); }; // transient error reconciling this file
    const errs: string[] = [];
    // Pre-fix this threw out of reconcileLocalConfig → doReconcileAll → engine offline. Now isolated.
    await reconcileLocalConfig(deps(api, io, { base, accepts: () => true, onFileError: (p) => errs.push(p) }));
    expect(errs).toContain(".obsidian/app.json");
  });
});

describe("crit-round: the delta reconcile path guards a present-but-unreadable file (C1 no longer inert)", () => {
  it("a delta TOMBSTONE for a present-but-unreadable file does NOT clear base or delete it (no resurrection)", async () => {
    const { api } = fakeServer();
    const io = fakeIo({ "x.md": "hello" });
    io.exists = async (p) => io.m.has(p);                 // vault reports the file PRESENT
    const realRead = io.read.bind(io);
    io.read = async (p) => { if (p === "x.md") throw new Error("EBUSY (AV lock / unhydrated placeholder)"); return realRead(p); };
    const d = deps(api, io);
    d.base.set("x.md", { hash: await sha256hex(enc("hello")), size: 5, mtime: 0 });
    const errs: string[] = []; d.onFileError = (p) => errs.push(p);
    await reconcileDelta(d, { version: 5, upserts: [], deletes: [{ path: "x.md", version: 5 }] } as ChangesResponse);
    expect(io.m.has("x.md")).toBe(true);                  // file NOT removed
    expect(d.base.get("x.md")).toBeTruthy();              // base NOT cleared → won't re-push (resurrect) next pass
    expect(errs).toContain("x.md");                       // isolated as a per-file skip, retried next poll
  });

  it("a delta upsert whose hash equals base (R===B) for an unreadable file does NOT delete it server-side", async () => {
    const { api, files } = fakeServer();
    const hx = await sha256hex(enc("hello"));
    let deleted = false;
    const realDelete = api.deleteFile.bind(api);
    (api as any).deleteFile = async (p: string) => { deleted = true; return realDelete(p); };
    const io = fakeIo({ "x.md": "hello" });
    io.exists = async (p) => io.m.has(p);
    io.read = async () => { throw new Error("EBUSY"); };
    const d = deps(api, io);
    d.base.set("x.md", { hash: hx, size: 5, mtime: 0 });
    // remote reports x.md unchanged (hash === base) — the R===B delta that used to yield delete-remote.
    await reconcileDelta(d, { version: 5, upserts: [{ path: "x.md", hash: hx, size: 5, mtime: 0, chunks: [], version: 5 } as any], deletes: [] } as ChangesResponse);
    expect(deleted).toBe(false);                          // never propagated a phantom deletion
    expect(d.base.get("x.md")).toBeTruthy();
  });
});

describe("crit-round: the delete-local restore is CAS-guarded (no lost update)", () => {
  it("restoring an absent-without-tombstone file commits with expectedVersion 0", async () => {
    const { api } = fakeServer();
    const io = fakeIo({ "x.md": "restore me" });
    const d = deps(api, io);
    d.base.set("x.md", { hash: await sha256hex(enc("restore me")), size: 10, mtime: 0 });
    let seenExpected: number | undefined = -1;
    const realCommit = api.commit.bind(api);
    (api as any).commit = async (r: CommitRequest) => { seenExpected = r.expectedVersion; return realCommit(r); };
    // Full reconcile: local present, base present, remote ABSENT, no tombstone → delete-local → restore.
    await reconcileAll(d);
    expect(seenExpected).toBe(0);                          // "expected absent" → a concurrent create 409s instead of clobbering
  });
});

describe("crit-round: a 'download' vault switch cannot mass-delete local files against a partial manifest", () => {
  it("refuses to remove local-only files when the target manifest is suspiciously incomplete", async () => {
    const { api } = fakeServer();
    const seed: Record<string, string> = {};
    for (let i = 0; i < 10; i++) seed[`n${i}.md`] = `c${i}`;
    const io = fakeIo(seed);
    await serverPut(api, "n0.md", "c0");                  // target has only 1 of the 10 local files
    const d = deps(api, io);
    const guarded: string[] = []; d.onGuard = (p) => guarded.push(p);
    await switchTo(d, "download");
    for (let i = 1; i < 10; i++) expect(io.m.has(`n${i}.md`)).toBe(true); // local-only notes preserved
    expect(guarded.length).toBeGreaterThan(0);            // the mass-delete was guarded, not silently applied
  });

  it("still mirrors a genuine (mostly-overlapping) target — normal download deletes the few real extras", async () => {
    const { api } = fakeServer();
    const seed: Record<string, string> = {};
    for (let i = 0; i < 10; i++) seed[`n${i}.md`] = `c${i}`;
    const io = fakeIo(seed);
    for (let i = 0; i < 9; i++) await serverPut(api, `n${i}.md`, `c${i}`); // target has 9/10 — only n9 is a local extra
    const d = deps(api, io);
    await switchTo(d, "download");
    expect(io.m.has("n9.md")).toBe(false);                // the single genuine extra IS removed (ratio not tripped)
    expect(io.m.has("n0.md")).toBe(true);
  });
});

// issueFalseAbsenceDelete: a file absent from the LOCAL LISTING is not proof it was deleted. A
// directory that fails to enumerate (io.list swallows a per-dir error) or a cloud-drive placeholder
// (OneDrive Files-On-Demand not hydrated) drops a still-present file from list() — and the batch route
// trusted that listing straight into a delete-remote tombstone (which then delete-locals fleet-wide on
// the next restart: the plugins-vanished-from-the-list incident). delete-remote now requires CONFIRMED
// absence via a direct per-path probe (confirmedAbsent), not the fallible listing.
describe("delete-remote requires CONFIRMED absence, not mere absence-from-the-listing", () => {
  it("does NOT tombstone a file that fails to READ but still EXISTS (unhydrated placeholder / locked dir)", async () => {
    const { api, deletions, files } = fakeServer();
    const io = guardedIo({ ".obsidian/plugins/tasks/main.js": "TASKS", "note.md": "hi" });
    const d = deps(api, io, { accepts: () => true });
    await reconcileAll(d);                                     // in-sync: both pushed to server + base set
    expect(files.has(".obsidian/plugins/tasks/main.js")).toBe(true);
    // Reproduce the real placeholder condition: the dir enumeration drops the file from list() (so the
    // batch route's locallyPresent=false, defeating the C1 read guard which needs locallyPresent), AND a
    // direct read FAILS (a OneDrive Files-On-Demand file that won't hydrate) — but the entry EXISTS.
    const realList = io.list.bind(io);
    io.list = async () => { const m = await realList(); m.delete(".obsidian/plugins/tasks/main.js"); return m; };
    const realRead = io.read.bind(io);
    io.read = async (p: string) => { if (p === ".obsidian/plugins/tasks/main.js") throw new Error("cloud placeholder not hydrated"); return realRead(p); };
    // io.exists stays truthful (guardedIo.exists = io.m.has → still true).
    await reconcileAll(d);                                     // batch pass: absent from list + unreadable → decide=delete-remote
    // The file's ENTRY still exists, so it must NOT be tombstoned or removed server-side.
    expect(deletions.some((x) => x.path === ".obsidian/plugins/tasks/main.js")).toBe(false);
    expect(files.has(".obsidian/plugins/tasks/main.js")).toBe(true);
  });

  it("STILL tombstones a genuinely-deleted file (list omits it AND it's really gone) — real deletes propagate", async () => {
    const { api, deletions } = fakeServer();
    const io = guardedIo({ "note.md": "hi", "keep.md": "k" });
    const d = deps(api, io, { accepts: () => true });
    await reconcileAll(d);
    await io.remove("note.md");                                // a REAL local deletion (gone from disk → exists false)
    await reconcileAll(d);
    expect(deletions.some((x) => x.path === "note.md")).toBe(true); // legit delete still propagates
    expect(deletions.some((x) => x.path === "keep.md")).toBe(false);
  });
});

// issueConfigListDisable: community-plugins.json is a SET of enabled ids, not an opaque blob. Adopting
// a SHORTER synced copy whole would DISABLE a plugin installed+enabled on this device — it must be
// union-merged so a sync can never disable your plugins (enables propagate; disables don't).
describe("community-plugins.json is union-merged — a shorter synced list never disables a local plugin", () => {
  const CP = ".obsidian/community-plugins.json";
  it("a pull of a shorter enabled-list KEEPS the locally-enabled plugin and converges the server", async () => {
    const { api, files } = fakeServer();
    const io = guardedIo({ [CP]: JSON.stringify(["a", "b", "c"], null, 2) });
    const d = deps(api, io, { accepts: () => true });
    await reconcileAll(d);                                     // push local → server + base = [a,b,c]
    await serverPut(api, CP, JSON.stringify(["a", "b"], null, 2)); // another device DISABLES 'c' → server now [a,b]
    const vBefore = files.get(CP)!.version;
    await reconcileAll(d);                                     // remote shorter → decide=pull → union-merge (not overwrite)
    const localNow = JSON.parse(new TextDecoder().decode(io.m.get(CP)!)) as string[];
    expect(localNow).toContain("c");                          // 'c' NOT disabled — the union preserved it
    expect([...localNow].sort()).toEqual(["a", "b", "c"]);
    expect(files.get(CP)!.version).toBeGreaterThan(vBefore);  // the union was pushed → server has 'c' again (converged)
  });

  it("adopts a LONGER synced list (remote ⊇ local) — enables from other devices still propagate", async () => {
    const { api } = fakeServer();
    const io = guardedIo({ [CP]: JSON.stringify(["a"], null, 2) });
    const d = deps(api, io, { accepts: () => true });
    await reconcileAll(d);                                     // base = [a]
    await serverPut(api, CP, JSON.stringify(["a", "b"], null, 2)); // another device ENABLED 'b'
    await reconcileAll(d);
    const localNow = JSON.parse(new TextDecoder().decode(io.m.get(CP)!)) as string[];
    expect([...localNow].sort()).toEqual(["a", "b"]);         // 'b' adopted
  });
});

// Owner report 2026-09-07 ("it's much slower now"): a vault with ~500 files the server refused (commit: HTTP
// 400) re-chunked, re-uploaded and re-refused EVERY one on EVERY pass — a no-op reconcile took minutes and
// starved the UI. A refusal is about the content (bad path / size / hash), so the same content must not be
// re-sent; an edit (new hash) or a plugin reload (fresh memo) tries again.
describe("a server-REJECTED push is held while the file is unchanged (issueRejectedPushRetriedEveryPass)", () => {
  const setup = () => {
    const srv = fakeServer(); const io = fakeIo({ "4 Archive/plans.md": "# plans\n", "ok.md": "fine\n" });
    let attempts = 0; let reject = true;
    const realCommit = srv.api.commit.bind(srv.api);
    srv.api.commit = async (r: CommitRequest) => {
      if (r.path === "4 Archive/plans.md") { attempts++; if (reject) throw new CommitRejectedError("a path differing only in case already exists", 400); }
      return realCommit(r);
    };
    const errors: string[] = []; const held: string[] = [];
    const d = deps(srv.api, io, {
      rejectedPushes: new Map(), onPushHeld: (p) => held.push(p), onFileError: (p, e) => errors.push(`${p}: ${(e as Error).message}`),
    });
    return { srv, io, d, errors, held, attempts: () => attempts, accept: () => { reject = false; } };
  };

  it("first pass: refused once, the server's reason is what the log gets; second pass: HELD, not re-sent", async () => {
    const s = setup();
    await reconcileAll(s.d);
    expect(s.attempts()).toBe(1);
    expect(s.errors).toEqual(["4 Archive/plans.md: a path differing only in case already exists"]);
    expect(s.srv.files.has("ok.md")).toBe(true); // the refusal is isolated — other files still sync
    await reconcileAll(s.d);
    await reconcileAll(s.d);
    expect(s.attempts()).toBe(1); // NOT re-sent
    expect(s.held).toEqual(["4 Archive/plans.md", "4 Archive/plans.md"]);
    expect(s.errors).toHaveLength(1); // and not re-logged as an error either
  });

  it("an EDIT (new content hash) is tried again; a success clears the hold", async () => {
    const s = setup();
    await reconcileAll(s.d);
    s.io.m.set("4 Archive/plans.md", enc("# plans\nmore\n"));
    await reconcileAll(s.d);
    expect(s.attempts()).toBe(2); // new content → retried (and refused again)
    s.accept();
    s.io.m.set("4 Archive/plans.md", enc("# plans\nmore\nfixed\n"));
    await reconcileAll(s.d);
    expect(s.attempts()).toBe(3);
    expect(s.srv.files.has("4 Archive/plans.md")).toBe(true);
    expect(s.d.rejectedPushes!.size).toBe(0); // success clears the memo
  });

  it("a CAS conflict (409) is NOT a rejection — it stays retryable every pass", async () => {
    const srv = fakeServer(); const io = fakeIo({ "n.md": "x\n" });
    let attempts = 0;
    srv.api.commit = async () => { attempts++; throw new CommitConflictError("commit conflict"); };
    const d = deps(srv.api, io, { rejectedPushes: new Map() });
    await reconcileAll(d); await reconcileAll(d);
    expect(attempts).toBe(2);
    expect(d.rejectedPushes!.size).toBe(0);
  });
});

// Owner's vault 2026-09-07 (issueCasePathDivergence): the server's index holds `4 archive/...`, this Windows
// vault lists `4 Archive/...` — ~500 files the client saw as brand-new, pushed, and had refused ('a path
// differing only in case already exists') on every pass, while edits under the local spelling never synced.
// On a case-insensitive filesystem the two spellings are ONE file: the local spelling is aliased to the
// existing server/base key for sync identity, and nothing is renamed anywhere.
describe("case-aware path identity on a case-insensitive filesystem (issueCasePathDivergence)", () => {
  // A fakeIo whose read/write/remove/exists resolve a path by case-insensitive name (Windows/macOS/iOS) while
  // list() reports the stored (re-capitalised) spelling — exactly the shape of the owner's vault.
  const ciIo = (seed: Record<string, string> = {}) => {
    const io = fakeIo(seed);
    const find = (p: string) => { if (io.m.has(p)) return p; const f = p.toLowerCase(); for (const k of io.m.keys()) if (k.toLowerCase() === f) return k; return p; };
    io.read = async (p) => { const b = io.m.get(find(p)); if (!b) throw new Error("ENOENT"); return b; };
    io.write = async (p, b) => { io.m.set(find(p), b); };
    io.remove = async (p) => { io.m.delete(find(p)); };
    (io as VaultIo).exists = async (p: string) => io.m.has(find(p));
    return io;
  };
  const OTHERS = ["a.md", "b.md", "c.md", "d.md"]; // keep the bulk-delete ratio guard out of the picture
  const seeded = async (io: ReturnType<typeof fakeIo>, caseInsensitive: boolean) => {
    // The server + base know "4 archive/plans.md"; the local folder is then re-capitalised to "4 Archive".
    const srv = fakeServer();
    await serverPutBytes(srv.api, "4 archive/plans.md", enc("# plans\n"));
    for (const o of OTHERS) await serverPutBytes(srv.api, o, enc(`${o}\n`));
    const aliased: string[] = []; const errors: string[] = []; let commits = 0;
    const realCommit = srv.api.commit.bind(srv.api);
    srv.api.commit = async (r: CommitRequest) => { commits++; return realCommit(r); };
    const d = deps(srv.api, io, {
      caseInsensitivePaths: caseInsensitive,
      onPathAliased: (p, k) => aliased.push(`${p}->${k}`),
      onFileError: (p, e) => errors.push(`${p}: ${(e as Error).message}`),
    });
    await reconcileAll(d); // first contact: everything pulled down under the server's spelling
    const bytes = io.m.get("4 archive/plans.md")!;
    io.m.delete("4 archive/plans.md"); io.m.set("4 Archive/plans.md", bytes); // the case-only rename
    return { srv, io, d, aliased, errors, commits: () => commits };
  };
  const serverHashOf = (s: { srv: ReturnType<typeof fakeServer> }, k: string) => s.srv.files.get(k)?.hash;

  it("full pass: the re-capitalised local path IS the server's file — nothing pushed, refused or deleted", async () => {
    const s = await seeded(ciIo(), true); const before = s.commits();
    await reconcileAll(s.d);
    expect(s.commits()).toBe(before);
    expect(s.errors).toEqual([]);
    expect(s.aliased).toEqual(["4 Archive/plans.md->4 archive/plans.md"]);
    expect([...s.srv.files.keys()].filter((k) => k.toLowerCase().startsWith("4 archive"))).toEqual(["4 archive/plans.md"]); // one spelling on the server
    expect(s.io.m.has("4 Archive/plans.md")).toBe(true); // the local file is left exactly as the user has it
  });

  it("an EDIT under the local spelling syncs to the EXISTING server key — full pass and event path alike", async () => {
    const s = await seeded(ciIo(), true);
    const v1 = enc("# plans\nedited\n"); s.io.m.set("4 Archive/plans.md", v1);
    await reconcileAll(s.d);
    expect(serverHashOf(s, "4 archive/plans.md")).toBe(await sha256hex(v1));
    const v2 = enc("# plans\nedited twice\n"); s.io.m.set("4 Archive/plans.md", v2);
    await reconcilePath(s.d, "4 Archive/plans.md"); // the vault event names the LOCAL spelling
    expect(serverHashOf(s, "4 archive/plans.md")).toBe(await sha256hex(v2));
    expect(s.srv.files.has("4 Archive/plans.md")).toBe(false); // never a second key
    expect(s.errors).toEqual([]);
  });

  it("the event path is SETTLED under the spelling the event named, not only the canonical one (issue005)", async () => {
    // The plugin keys its unsynced-edit claim by the path the vault event reported. reconcilePath works on the
    // canonical (base) spelling, so settling only that spelling left the claim open and the status light held
    // "Syncing…" over a synced vault until the next whole-vault pass (real Obsidian: statuslatch ARM 3).
    const s = await seeded(ciIo(), true);
    const settled: string[] = [];
    s.d.onPathSettled = (p) => settled.push(p);
    s.io.m.set("4 Archive/plans.md", enc("# plans\nedited\n"));
    await reconcilePath(s.d, "4 Archive/plans.md");
    expect(settled).toContain("4 Archive/plans.md");
    expect(settled).toContain("4 archive/plans.md"); // the canonical spelling still settles as before
  });

  it("a server tombstone for the canonical key removes the locally re-capitalised file", async () => {
    const s = await seeded(ciIo(), true);
    await reconcileAll(s.d); // alias established, base current
    await s.srv.api.deleteFile("4 archive/plans.md");
    await reconcileAll(s.d);
    expect(s.io.m.has("4 Archive/plans.md")).toBe(false);
    expect(s.errors).toEqual([]);
  });

  it("on a case-SENSITIVE filesystem nothing is aliased: the rename propagates as delete + create", async () => {
    const s = await seeded(fakeIo(), false); // plain fakeIo: exact-case map, like Linux/Android
    await reconcileAll(s.d);
    expect(s.aliased).toEqual([]);
    expect(s.srv.files.has("4 Archive/plans.md")).toBe(true);
    expect(s.srv.files.has("4 archive/plans.md")).toBe(false);
  });

  // issue037: a NEW file has no same-file key, so it used to keep the local folder spelling and split the folder.
  const under = (s: { srv: ReturnType<typeof fakeServer> }) => [...s.srv.files.keys()].filter((k) => k.toLowerCase().startsWith("4 archive")).sort();
  for (const [route, sync] of [
    ["full pass", (d: ReconcileDeps, _p: string) => reconcileAll(d).then(() => undefined)],
    ["event path", (d: ReconcileDeps, p: string) => reconcilePath(d, p)],
  ] as const) {
    it(`${route}: a NEW file in the re-capitalised folder is pushed under the server's folder spelling, at any depth`, async () => {
      const s = await seeded(ciIo(), true);
      for (const p of ["4 Archive/new.md", "4 Archive/Sub/Deep.md"]) { s.io.m.set(p, enc(`${p}\n`)); await sync(s.d, p); }
      expect(under(s)).toEqual(["4 archive/Sub/Deep.md", "4 archive/new.md", "4 archive/plans.md"]);
      expect(s.io.m.has("4 Archive/new.md")).toBe(true); // the local spelling is the user's
      const before = s.commits();
      await reconcileAll(s.d); // settled: no echo, no delete, no second key
      expect(s.commits()).toBe(before);
      expect(under(s)).toHaveLength(3);
      expect(s.errors).toEqual([]);
    });
  }

  it("config scan: a NEW config file in a re-capitalised folder takes the base's folder spelling", async () => {
    const io = ciIo(); const srv = fakeServer();
    await serverPutBytes(srv.api, ".obsidian/snippets/a.css", enc("a{}\n"));
    const d = deps(srv.api, io, { caseInsensitivePaths: true });
    await reconcileAll(d);
    io.m.set(".obsidian/Snippets/b.css", enc("b{}\n"));
    await reconcileLocalConfig(d);
    expect([...srv.files.keys()].sort()).toEqual([".obsidian/snippets/a.css", ".obsidian/snippets/b.css"]);
  });

  it("a folder the SERVER renamed wins over the old spelling still in the base", async () => {
    const s = await seeded(ciIo(), true);
    await s.srv.api.deleteFile("4 archive/plans.md", s.srv.files.get("4 archive/plans.md")!.version);
    await serverPutBytes(s.srv.api, "4 ARCHIVE/plans.md", enc("# plans\n"));
    s.io.m.set("4 archive/new.md", enc("new\n"));
    await reconcileAll(s.d);
    expect(under(s)).toEqual(["4 ARCHIVE/new.md", "4 ARCHIVE/plans.md"]);
  });

  it("two folder spellings that are BOTH live on the server are left as they are", async () => {
    const s = await seeded(ciIo(), true);
    await serverPutBytes(s.srv.api, "4 Archive/other.md", enc("other\n"));
    s.io.m.set("4 Archive/new.md", enc("new\n"));
    await reconcileAll(s.d);
    expect(s.srv.files.has("4 Archive/new.md")).toBe(true);
    expect(s.srv.files.has("4 archive/new.md")).toBe(false);
  });

  it("macOS: a NEW file in a folder spelled with a decomposed accent joins the composed folder", async () => {
    const io = ciIo(); const srv = fakeServer();
    const nfc = "Caf\u00e9", nfd = "Cafe\u0301";
    await serverPutBytes(srv.api, `${nfc}/a.md`, enc("a\n"));
    const d = deps(srv.api, io, { caseInsensitivePaths: true, normalizationInsensitivePaths: true });
    await reconcileAll(d);
    const read = io.read.bind(io); // this filesystem also treats both accent forms as one name
    io.read = (p) => read(io.m.has(p) ? p : p.replace(nfc, nfd));
    io.m.set(`${nfd}/b.md`, enc("b\n"));
    await reconcilePath(d, `${nfd}/b.md`);
    expect([...srv.files.keys()].sort()).toEqual([`${nfc}/a.md`, `${nfc}/b.md`]);
  });

  it("on a case-SENSITIVE filesystem a new file keeps its own folder spelling", async () => {
    const s = await seeded(fakeIo(), false);
    s.io.m.set("4 ARCHIVE/new.md", enc("new\n"));
    await reconcileAll(s.d);
    expect(s.srv.files.has("4 ARCHIVE/new.md")).toBe(true);
  });
});

// SR-47 / UCA-52 (issueSyncToolCoexistenceUnguarded): a push whose content keeps RETURNING to an earlier value is
// a two-writer loop (another sync tool / plugin rewriting the file after each sync). The reconciler asks the
// caller's FlipGuard before every push and HOLDS when told to — nothing written anywhere, the path surfaced.
describe("a flip-held push is not sent (SR-47 rewrite-loop breaker)", () => {
  it("pushFlipHold=true holds the push, fires onFlipHeld, changes no base and touches no other file", async () => {
    const srv = fakeServer(); const io = fakeIo({ "loop.md": "A\n", "ok.md": "fine\n" });
    const asked: string[] = []; const held: string[] = [];
    const d = deps(srv.api, io, { pushFlipHold: (p, h) => { asked.push(`${p}:${h.slice(0, 4)}`); return p === "loop.md"; }, onFlipHeld: (p) => held.push(p) });
    await reconcileAll(d);
    expect(srv.files.has("ok.md")).toBe(true);
    expect(srv.files.has("loop.md")).toBe(false);          // held, never sent
    expect(held).toEqual(["loop.md"]);
    expect(d.base.get("loop.md")).toBeUndefined();          // no base recorded for a held push
    expect(asked.filter((a) => a.startsWith("loop.md:"))).toHaveLength(1);
    await reconcileAll(d);                                  // re-asked every pass (the guard decides, not a memo)
    expect(asked.filter((a) => a.startsWith("loop.md:"))).toHaveLength(2);
    expect(held).toEqual(["loop.md", "loop.md"]);
  });
  it("pushFlipHold=false (or absent) pushes as before", async () => {
    const srv = fakeServer(); const io = fakeIo({ "n.md": "x\n" });
    await reconcileAll(deps(srv.api, io, { pushFlipHold: () => false }));
    expect(srv.files.has("n.md")).toBe(true);
    const srv2 = fakeServer(); const io2 = fakeIo({ "n.md": "x\n" });
    await reconcileAll(deps(srv2.api, io2));
    expect(srv2.files.has("n.md")).toBe(true);
  });
});

// End-to-end shape of the Syncthing loop (S-39): after EVERY push, "another tool" on this device rewrites the
// file back to the version it had before — so the reconciler sees a fresh local change each pass and, without
// the guard, would push forever. With a real FlipGuard wired in, the pushes stop at the limit while the file
// itself is left exactly as the other tool wants it, and a genuine edit resumes syncing.
describe("Syncthing-style rewrite loop is broken by the FlipGuard (S-39, SR-47)", () => {
  it("pushes stop at the flip limit; a real edit resumes them", async () => {
    const srv = fakeServer(); const io = fakeIo({ "loop.md": "A\n" });
    const guard = new FlipGuard(3, 10 * 60_000);
    let now = 0; const held: string[] = [];
    const d = deps(srv.api, io, { pushFlipHold: (p, h) => guard.record(p, h, now).hold, onFlipHeld: (p) => held.push(p) });
    const realCommit = srv.api.commit.bind(srv.api); let pushes = 0;
    srv.api.commit = async (r: CommitRequest) => { if (r.path === "loop.md") pushes++; return realCommit(r); };
    // the other tool: whatever we just pushed, it flips the file to the OTHER of two contents
    // Different SIZES on purpose: the fake io reports mtime 0 for everything, so an equal-size flip would be
    // masked by the size+mtime scan-skip hint (a harness artefact, not the behaviour under test).
    const otherTool = () => { const cur = new TextDecoder().decode(io.m.get("loop.md")!); io.m.set("loop.md", enc(cur === "A\n" ? "BBB\n" : "A\n")); };
    for (let i = 0; i < 12; i++) { now += 1000; await reconcileAll(d); otherTool(); }
    expect(pushes).toBeLessThanOrEqual(5);     // A, B, A(flip1), B(flip2), A(flip3 → held from here)
    expect(pushes).toBeGreaterThanOrEqual(4);
    expect(held.length).toBeGreaterThan(0);
    expect(guard.held(now)).toEqual(["loop.md"]);
    // a genuinely NEW edit (neither A nor B) releases the hold and syncs
    io.m.set("loop.md", enc("C — a real edit\n")); now += 1000;
    const before = pushes;
    await reconcileAll(d);
    expect(pushes).toBe(before + 1);
    expect(srv.files.get("loop.md")!.hash).toBe(await sha256hex(enc("C — a real edit\n")));
    expect(guard.held(now)).toEqual([]);
  });
});

// ---- 2026-09-11 architecture panel: identity + host coexistence findings, each pinned as a permanent guard ----

// A VaultIo over a CASE-FOLDING filesystem (Windows / macOS / iOS): two spellings that differ only in case are ONE
// on-disk file. Keys keep the spelling they were first written with; lookups fold.
function foldingIo(seed: Record<string, string> = {}) {
  const m = new Map<string, Uint8Array>(Object.entries(seed).map(([k, v]) => [k, enc(v)]));
  const keyOf = (p: string) => [...m.keys()].find((k) => k.toLowerCase() === p.toLowerCase());
  const io: VaultIo & { m: Map<string, Uint8Array> } = {
    m,
    async list() { const r = new Map<string, { mtime: number; size: number }>(); for (const k of m.keys()) r.set(k, { mtime: 0, size: m.get(k)!.length }); return r; },
    async read(p) { const k = keyOf(p); if (!k) throw new Error("ENOENT"); return m.get(k)!; },
    async write(p, b) { const k = keyOf(p) ?? p; m.set(k, b); },
    async remove(p) { const k = keyOf(p); if (k) m.delete(k); },
    async exists(p) { return keyOf(p) !== undefined; },
  };
  return io;
}

describe("panel H1: a case-only rename from a case-SENSITIVE peer must not delete the note on a folding peer", () => {
  it("tombstone `Note.md` + upsert `note.md` in one pass is a base RENAME — the file survives, nothing is tombstoned", async () => {
    const srv = fakeServer();
    await serverPut(srv.api, "Note.md", "hello\n");
    const io = foldingIo({ "Note.md": "hello\n" });
    const d = deps(srv.api, io, { caseInsensitivePaths: true });
    await reconcileAll(d);                                  // in sync under the old spelling
    expect(d.base.get("Note.md")).toBeDefined();
    // the case-sensitive peer renames: the server now holds a tombstone for the old key and the new key
    const v = srv.files.get("Note.md")!.version;
    await srv.api.deleteFile("Note.md", v);
    await serverPut(srv.api, "note.md", "hello\n");
    let deletes = 0; const realDelete = srv.api.deleteFile.bind(srv.api);
    srv.api.deleteFile = async (p: string, ver: number) => { deletes++; return realDelete(p, ver); };
    await reconcileAll(d);
    expect(io.m.size).toBe(1);                              // the one on-disk file is still there
    expect(new TextDecoder().decode([...io.m.values()][0])).toBe("hello\n");
    expect(d.base.get("Note.md")).toBeUndefined();          // old key dropped…
    expect(d.base.get("note.md")).toBeDefined();            // …new key adopted
    expect(deletes).toBe(0);                                // and nothing was tombstoned back to the server
    expect(srv.files.has("note.md")).toBe(true);
  });
  it("on a case-SENSITIVE filesystem the same pair is an ordinary delete + create (two distinct files)", async () => {
    const srv = fakeServer();
    await serverPut(srv.api, "Note.md", "hello\n");
    const io = fakeIo({ "Note.md": "hello\n" });
    const d = deps(srv.api, io); // caseInsensitivePaths off
    await reconcileAll(d);
    await srv.api.deleteFile("Note.md", srv.files.get("Note.md")!.version);
    await serverPut(srv.api, "note.md", "hello\n");
    await reconcileAll(d);
    expect(io.m.has("Note.md")).toBe(false);
    expect(io.m.has("note.md")).toBe(true);
  });
});

describe("panel H2: an unloaded instance's in-flight pass stops between items (SR-44)", () => {
  it("alive() turning false mid-pass leaves the remaining items untouched", async () => {
    const srv = fakeServer();
    for (let i = 0; i < 12; i++) await serverPut(srv.api, `n${String(i).padStart(2, "0")}.md`, `v${i}\n`);
    const io = fakeIo({});
    let alive = true; let pulled = 0; let tripped = false;
    const d = deps(srv.api, io, { alive: () => alive, onProgress: () => { if (!tripped && ++pulled >= 3) { alive = false; tripped = true; } } }); // unload ONCE, mid-pass
    await reconcileAll(d);
    expect(io.m.size).toBeLessThan(12);                     // the pass stopped early
    expect(io.m.size).toBeGreaterThan(0);
    alive = true;
    await reconcileAll(d);
    expect(io.m.size).toBe(12);                             // a live instance finishes the job
  });
});

describe("panel ID1: a stamp-only local + a remote edit is a plain pull, not a phantom conflict copy", () => {
  it("cosmetic local change (trailing newline) stamped in-sync, then the remote moves → pulled, no copy", async () => {
    const srv = fakeServer();
    const io = fakeIo({ "n.md": "alpha\n" });
    const conflicts: string[] = [];
    const d = deps(srv.api, io, { onConflict: (p) => conflicts.push(p) });
    await reconcileAll(d);                                  // pushed
    io.m.set("n.md", enc("alpha"));                          // a cosmetic re-save (no trailing newline) — identity-equal
    await reconcileAll(d);                                  // push→in-sync override; scan-skip hint stamped
    expect(srv.files.get("n.md")!.hash).toBe(await sha256hex(enc("alpha\n"))); // nothing pushed
    await serverPut(srv.api, "n.md", "alpha\nbeta\n");       // a real edit elsewhere
    await reconcileAll(d);
    expect(new TextDecoder().decode(io.m.get("n.md")!)).toBe("alpha\nbeta\n"); // pulled
    expect(conflicts).toEqual([]);                           // and NO conflict copy of the stamp-only local
    expect([...io.m.keys()].filter((k) => k.includes("(conflict"))).toEqual([]);
  });
});

describe("panel ID2: identity is TWO-sided — a 'merge' where one side moved only cosmetically is a pull or a push", () => {
  it("local NFD re-save + remote real edit on the same line → the remote edit is pulled, no conflict copy", async () => {
    const srv = fakeServer();
    const io = fakeIo({ "c.md": "café\n" });                 // NFC on both sides at first
    const conflicts: string[] = [];
    const d = deps(srv.api, io, { onConflict: (p) => conflicts.push(p) });
    await reconcileAll(d);
    io.m.set("c.md", enc("café\n"));                        // macOS-style NFD re-save: same text to a human
    await serverPut(srv.api, "c.md", "café!\n");             // a genuine remote edit on the SAME line
    await reconcileAll(d);
    expect(conflicts).toEqual([]);
    expect(new TextDecoder().decode(io.m.get("c.md")!)).toBe("café!\n");
  });
  it("remote NFD re-save + local real edit on the same line → our edit is pushed, no conflict copy", async () => {
    const srv = fakeServer();
    const io = fakeIo({ "c.md": "café\n" });
    const conflicts: string[] = [];
    const d = deps(srv.api, io, { onConflict: (p) => conflicts.push(p) });
    await reconcileAll(d);
    await serverPut(srv.api, "c.md", "café\n");             // the peer's editor re-saved in NFD
    io.m.set("c.md", enc("café!\n"));                        // we really edited the line
    await reconcileAll(d);
    expect(conflicts).toEqual([]);
    expect(srv.files.get("c.md")!.hash).toBe(await sha256hex(enc("café!\n")));
  });
});

describe("panel ID4: adopting the remote never drops a masked timestamp line present on one side only", () => {
  it("local has `created:` (an ignored timestamp key), remote lacks it → NOT silently adopted", async () => {
    const srv = fakeServer();
    await serverPut(srv.api, "t.md", "---\ntitle: x\n---\nbody\n");
    const io = fakeIo({ "t.md": "---\ntitle: x\ncreated: 2024-01-01\n---\nbody\n" });
    const d = deps(srv.api, io, { ignorePatterns: ["created"] });
    await reconcileAll(d);                                  // first contact: identity-equal under masking…
    const local = new TextDecoder().decode(io.m.get("t.md")!);
    const survivedSomewhere = local.includes("created: 2024-01-01") || [...io.m.keys()].some((k) => k.includes("(conflict")) || (await (async () => { const f = srv.files.get("t.md"); return !!f && f.hash === await sha256hex(enc("---\ntitle: x\ncreated: 2024-01-01\n---\nbody\n")); })());
    expect(survivedSomewhere).toBe(true);                    // …but the line is preserved: pushed, kept, or copied — never dropped
  });
});

// monotonicRewriteDetection: a timestamp stamper rewrites `last-modified` after EVERY sync — a never-seen hash each round,
// so the exact-return breaker never fired. With the content's shape passed beside the hash, the rounds are held.
describe("a monotonic stamper loop is broken by the shape-aware FlipGuard (panel ID3 residual)", () => {
  it("pushes stop at the flip limit even though every round has a new hash", async () => {
    const srv = fakeServer();
    const stamp = (i: number) => `---\nlast-modified: 2026-09-12T10:${String(i).padStart(2, "0")}:00Z\n---\nbody\n`;
    const io = fakeIo({ "s.md": stamp(0) });
    const guard = new FlipGuard(3, 10 * 60_000);
    let now = 0; let pushes = 0;
    // every round has the SAME size, so give the listing a moving mtime — else the size+mtime scan-skip hint (a harness
    // artefact: fakeIo reports mtime 0) would hide the stamper's rewrite from the reconciler entirely
    const ioLive: VaultIo = { ...io, list: async () => new Map([...(await io.list())].map(([k, v]) => [k, { ...v, mtime: now }])) };
    const d = deps(srv.api, ioLive, { pushFlipHold: (p, h, bytes) => guard.record(p, h, now, bytes ? shapeOf(new TextDecoder().decode(bytes)) : undefined).hold });
    const realCommit = srv.api.commit.bind(srv.api);
    srv.api.commit = async (r: CommitRequest) => { if (r.path === "s.md") pushes++; return realCommit(r); };
    for (let i = 1; i <= 10; i++) { now += 1000; await reconcileAll(d); io.m.set("s.md", enc(stamp(i))); } // the stamper re-stamps after each pass
    expect(pushes).toBeLessThanOrEqual(4);   // first push + up to 3 shape-returns, then held
    expect(guard.held(now)).toEqual(["s.md"]);
  });
});

// ---- Path identity (st004, 2026-09-29): an ambiguity is reported LOUD and the risky write is refused ----

describe("path identity: two spellings of one file are reported and held, never silently resolved", () => {
  const collect = () => { const got: PathViolation[] = []; setPathViolationHandler((v) => got.push(v)); return got; };
  const restore = () => setPathViolationHandler(null);
  // The fake server accepts both spellings (the real one refuses a CASE collision, but not an NFC/NFD pair, and an
  // older server refused neither) - which is exactly the state this device must not guess its way through.
  const twoSpellings = async () => {
    const srv = fakeServer();
    await serverPut(srv.api, "Note.md", "upper\n");
    await serverPut(srv.api, "note.md", "lower\n");
    await serverPut(srv.api, "ok.md", "fine\n");
    const io = foldingIo({});
    const held = new Set<string>();
    const progress: number[] = [];
    const d = deps(srv.api, io, { caseInsensitivePaths: true, ambiguousPaths: held, onProgress: (n) => progress.push(n) });
    return { srv, io, d, held, progress };
  };

  it("a full pass reports the pair once, writes neither spelling, keeps it out of pending, and syncs everything else", async () => {
    const got = collect();
    try {
      const s = await twoSpellings();
      await reconcileAll(s.d);
      expect(got).toHaveLength(1);
      expect(got[0].kind).toBe("duplicate-identity");
      expect(got[0].site).toBe("reconcileAll");
      expect([...got[0].paths].sort()).toEqual(["Note.md", "note.md"]);
      expect([...s.io.m.keys()]).toEqual(["ok.md"]);   // the unrelated file synced; the ambiguous one was not guessed
      expect(s.held.size).toBe(1);
      expect(s.progress[0]).toBe(1);                   // pending counted ok.md only: no phantom count that never drains
    } finally { restore(); }
  });

  it("with NO handler installed the violation THROWS - a test or unconfigured caller fails at the site", async () => {
    const s = await twoSpellings();
    await expect(reconcileAll(s.d)).rejects.toBeInstanceOf(PathIdentityError);
  });

  it("the event path refuses a held file before any network call, and settles both spellings", async () => {
    collect();
    try {
      const s = await twoSpellings();
      await reconcileAll(s.d);
      let metaCalls = 0; const real = s.srv.api.fileMeta.bind(s.srv.api);
      s.srv.api.fileMeta = async (p: string) => { metaCalls++; return real(p); };
      const settled: string[] = []; s.d.onPathSettled = (p) => settled.push(p);
      s.io.m.set("NOTE.md", enc("typed here\n"));
      await reconcilePath(s.d, "NOTE.md");
      expect(metaCalls).toBe(0);
      expect(settled).toContain("NOTE.md");
      expect(s.srv.files.get("Note.md")!.hash).toBe(await sha256hex(enc("upper\n"))); // neither server record touched
      expect(s.srv.files.get("note.md")!.hash).toBe(await sha256hex(enc("lower\n")));
    } finally { restore(); }
  });

  it("the hold is rebuilt by the next full pass: once one spelling is gone the file syncs again", async () => {
    collect();
    try {
      const s = await twoSpellings();
      await reconcileAll(s.d);
      await s.srv.api.deleteFile("note.md");
      await reconcileAll(s.d);
      expect(s.held.size).toBe(0);
      expect(dec([...s.io.m.entries()].find(([k]) => k.toLowerCase() === "note.md")![1])).toBe("upper\n");
    } finally { restore(); }
  });

  it("a delta pass holds a pair it can see, and does not clear an existing hold", async () => {
    const got = collect();
    try {
      const srv = fakeServer();
      await serverPut(srv.api, "Note.md", "upper\n");
      await serverPut(srv.api, "note.md", "lower\n");
      const io = foldingIo({});
      const held = new Set<string>(["stale-hold-id"]);
      const d = deps(srv.api, io, { caseInsensitivePaths: true, ambiguousPaths: held });
      await reconcileDelta(d, await srv.api.changes(0));
      expect(got.map((v) => v.site)).toEqual(["reconcileDelta"]);
      expect(io.m.size).toBe(0);
      expect(held.has("stale-hold-id")).toBe(true);
      expect(held.size).toBe(2);
    } finally { restore(); }
  });

  it("a local listing that names both spellings of one file is reported, not merged", async () => {
    const got = collect();
    try {
      const srv = fakeServer();
      await serverPut(srv.api, "a.md", "x\n");
      const io = fakeIo({ "a.md": "x\n", "A.md": "x\n" }); // an adapter that lies about a folding filesystem
      await reconcileAll(deps(srv.api, io, { caseInsensitivePaths: true }));
      const v = got.find((x) => x.kind === "listing-two-spellings");
      expect(v?.paths).toEqual(["A.md", "a.md"]);
    } finally { restore(); }
  });
});

describe("path identity: NFC and NFD spellings are one file on macOS/iOS only", () => {
  const NFC = "Café.md".normalize("NFC"), NFD = "Café.md".normalize("NFD");
  // A normalization-insensitive, case-insensitive io (APFS): lookups fold both ways, keys keep their first spelling.
  const apfsIo = (seed: Record<string, string>) => {
    const m = new Map<string, Uint8Array>(Object.entries(seed).map(([k, v]) => [k, enc(v)]));
    const fold = (p: string) => p.normalize("NFC").toLowerCase();
    const keyOf = (p: string) => [...m.keys()].find((k) => fold(k) === fold(p));
    const io: VaultIo & { m: Map<string, Uint8Array> } = {
      m,
      async list() { const r = new Map<string, { mtime: number; size: number }>(); for (const k of m.keys()) r.set(k, { mtime: 0, size: m.get(k)!.length }); return r; },
      async read(p) { const k = keyOf(p); if (!k) throw new Error("ENOENT"); return m.get(k)!; },
      async write(p, b) { m.set(keyOf(p) ?? p, b); },
      async remove(p) { const k = keyOf(p); if (k) m.delete(k); },
      async exists(p) { return keyOf(p) !== undefined; },
    };
    return io;
  };

  it("on macOS rules an NFD event for an NFC-synced note syncs to the EXISTING key and settles both spellings", async () => {
    expect(NFC).not.toBe(NFD);
    const srv = fakeServer();
    await serverPut(srv.api, NFC, "v1\n");
    const io = apfsIo({ [NFC]: "v1\n" });
    const d = deps(srv.api, io, { caseInsensitivePaths: true, normalizationInsensitivePaths: true });
    await reconcileAll(d);
    const settled: string[] = []; d.onPathSettled = (p) => settled.push(p);
    io.m.set(NFC, enc("v2\n"));
    await reconcilePath(d, NFD);
    expect(srv.files.get(NFC)!.hash).toBe(await sha256hex(enc("v2\n")));
    expect(srv.files.has(NFD)).toBe(false);          // never a second key for one file
    expect(settled).toEqual(expect.arrayContaining([NFC, NFD]));
  });

  it("on Windows rules the NFD spelling is a DIFFERENT file and is not aliased onto the NFC one", async () => {
    const srv = fakeServer();
    await serverPut(srv.api, NFC, "v1\n");
    const io = fakeIo({ [NFC]: "v1\n", [NFD]: "other\n" }); // NTFS stores both forms as distinct names
    const aliased: string[] = [];
    const d = deps(srv.api, io, { caseInsensitivePaths: true, normalizationInsensitivePaths: false, onPathAliased: (p, k) => aliased.push(`${p}->${k}`) });
    await reconcileAll(d);
    expect(aliased).toEqual([]);
    expect(srv.files.has(NFD)).toBe(true);           // pushed as its own file
  });
});
