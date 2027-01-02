// Key rotation (D0125): the re-encryption loop over an in-memory server pair, and the plugin's guards around it.
// The whole flow against the real server binary is test/e2ee-rotate-real.spec.ts.
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { addAncestors, reencryptVault, stagingName, ROTATE_ENDPOINT, type RotateJob } from "../../src/e2ee/rotate";
import { E2eeCodec } from "../../src/e2ee/codec";
import { deriveSubkeys } from "../../src/e2ee/subkeys";
import { createKeyring } from "../../src/e2ee/keyring";
import { setE2eeBuildEnabledForTests } from "../../src/e2ee/build";
import { b64, hex } from "../../src/e2ee/bytes";
import { BaseStore } from "../../src/base";
import { HttpTransport } from "../../src/transport";
import { ConnError, Endpoint } from "../../src/connstate";
import { FileMeta } from "../../src/protocol";
import { chunk } from "../../src/chunker";
import { boot, installHost, until, TestPlugin, enc, dec } from "../cov-main-helpers";
import { __opened, __notices } from "../obsidian-stub";

const codecOf = async (n: number) => E2eeCodec.fromKeys(await deriveSubkeys(new Uint8Array(32).fill(n), new Uint8Array(16).fill(n)));

/** One vault's rows and chunks, with the server's refusal of two names that differ only in case. */
class Mem {
  rows = new Map<string, FileMeta>(); gone: { path: string; version: number }[] = []; chunks = new Map<string, Uint8Array>(); version = 1;
  async put(codec: E2eeCodec, path: string, text: string) {
    const parts = await chunk(enc(text));
    const frames = await Promise.all(parts.map((c) => codec.encodeChunk(c.bytes)));
    const hashes = await Promise.all(frames.map((f) => codec.address(f)));
    hashes.forEach((h, i) => this.chunks.set(h, frames[i]));
    await this.commit({ path, hash: await codec.fileHash(frames), size: enc(text).length, mtime: 7, chunks: hashes, cid: await codec.fileIdentity(path, enc(text)) });
  }
  async text(codec: E2eeCodec, path: string) {
    return dec(Buffer.concat(await Promise.all(this.rows.get(path)!.chunks.map((h) => codec.decodeChunk(this.chunks.get(h)!)))));
  }
  async changes(since: number) { return { version: this.version, upserts: [...this.rows.values()].filter((r) => r.version > since), deletes: this.gone.filter((d) => d.version > since) } as any; }
  async fileMeta(p: string) { return this.rows.get(p) ?? null; }
  async missing(h: string[]) { return h; }
  async getChunk(h: string) { const c = this.chunks.get(h); if (!c) throw new Error("no chunk"); return c; }
  async putChunk(h: string, b: Uint8Array) { this.chunks.set(h, b); }
  async commit(r: any) {
    if ([...this.rows.keys()].some((k) => k !== r.path && k.toLowerCase() === r.path.toLowerCase())) throw new Error("case collision");
    const m = { ...r, version: ++this.version }; this.rows.set(r.path, m); this.gone = this.gone.filter((d) => d.path !== r.path); return m;
  }
  async deleteFile(p: string) { this.rows.delete(p); this.gone.push({ path: p, version: ++this.version }); }
}

describe("reencryptVault", () => {
  let from: E2eeCodec, to: E2eeCodec;
  beforeAll(async () => { from = await codecOf(1); to = await codecOf(2); });
  const job = (src: Mem, dst: Mem, swap: RotateJob["swap"] = async () => true, extra: Partial<RotateJob> = {}): RotateJob => ({ src, dst, from, to, swap, retryDelayMs: 0, ...extra });

  it("carries every file to the new key, readable only with it, and maps the old identities to the new", async () => {
    const src = new Mem(), dst = new Mem(), big = "0123456789abcdef".repeat(20_000), seen: number[][] = [];
    await src.put(from, "a.md", "hello"); await src.put(from, "big.txt", big); await src.put(from, "empty.md", "");
    const { files, ids } = await reencryptVault(job(src, dst, undefined, { onProgress: (d, t) => seen.push([d, t]) }));
    expect(src.rows.get("big.txt")!.chunks.length, "more than one window of chunks").toBeGreaterThan(4);
    for (const [p, t] of [["a.md", "hello"], ["big.txt", big], ["empty.md", ""]]) {
      expect(await dst.text(to, p) === t, p).toBe(true);
      const row = dst.rows.get(p)!;
      expect(row).toMatchObject({ size: t.length, mtime: 7, cid: await to.fileIdentity(p, enc(t)) });
      expect(row.hash, "the server checks this against the chunks it holds").toBe(await to.fileHash(row.chunks.map((h) => dst.chunks.get(h)!)));
      expect(ids.get(src.rows.get(p)!.cid!)).toBe(dst.rows.get(p)!.cid);
    }
    expect(files).toBe(3);
    await expect(dst.text(from, "a.md")).rejects.toThrow();
    expect(seen[0]).toEqual([0, 3]); expect(seen.at(-1)).toEqual([3, 3]);
  });

  it("copies what changed during the copy: an edit, a delete, a new file and a case-only rename", async () => {
    const src = new Mem(), dst = new Mem(), asked: number[] = [];
    for (const p of ["edit.md", "gone.md", "Case.md", "still.md"]) await src.put(from, p, `v1 ${p}`);
    const before = [...src.rows.values()].map((r) => r.cid!);
    const { files, ids } = await reencryptVault(job(src, dst, async (v) => {
      asked.push(v);
      if (asked.length > 1) return v === src.version;
      await src.put(from, "edit.md", "v2"); await src.put(from, "new.md", "n"); await src.deleteFile("gone.md");
      await src.deleteFile("Case.md"); await src.put(from, "case.md", "renamed");
      return false;
    }));
    expect(asked).toHaveLength(2);
    expect([...dst.rows.keys()].sort()).toEqual([...src.rows.keys()].sort());
    expect(files).toBe(4);
    for (const cid of [...before, ...[...src.rows.values()].map((r) => r.cid!)]) expect(ids.has(cid), "superseded and deleted versions too: another device's change must still find its ancestor").toBe(true);
    expect(await dst.text(to, "edit.md")).toBe("v2");
  });

  it("retries a file with its current row, and skips one that was deleted meanwhile", async () => {
    const src = new Mem(), dst = new Mem();
    await src.put(from, "moved.md", "old"); await src.put(from, "vanished.md", "x");
    const list = src.changes.bind(src);
    src.changes = async (s) => { // the rows are read, then both files change before their chunks are
      const r = await list(s); src.changes = list; src.chunks.clear();
      await src.put(from, "moved.md", "new"); await src.deleteFile("vanished.md");
      return r;
    };
    const { files } = await reencryptVault(job(src, dst, async (v) => v === src.version));
    expect(files).toBe(1);
    expect(await dst.text(to, "moved.md")).toBe("new");
    expect(dst.rows.has("vanished.md")).toBe(false);
  });

  it("refuses a tampered row or chunk instead of signing it with the new key", async () => {
    for (const spoil of [
      (s: Mem) => { s.rows.get("a.md")!.cid = s.rows.get("b.md")!.cid; },
      (s: Mem) => { s.rows.get("a.md")!.size = 99; },
      (s: Mem) => { s.chunks.set(s.rows.get("a.md")!.chunks[0], new Uint8Array(80)); },
    ]) {
      const src = new Mem(), dst = new Mem(), swap = vi.fn(async () => true);
      await src.put(from, "a.md", "aaa"); await src.put(from, "b.md", "bbb"); spoil(src);
      await expect(reencryptVault(job(src, dst, swap))).rejects.toThrow(/integrity check|content verification/);
      expect(swap).not.toHaveBeenCalled();
      expect(dst.rows.has("a.md")).toBe(false);
    }
  });

  it("gives up on a vault that never settles", async () => {
    const src = new Mem(), swap = vi.fn(async () => false); await src.put(from, "a.md", "a");
    await expect(reencryptVault(job(src, new Mem(), swap))).rejects.toThrow(/kept changing/);
    expect(swap).toHaveBeenCalledTimes(10);
  });

  it("tries a failing file three times, then stops without asking for the swap", async () => {
    const src = new Mem(), swap = vi.fn(async () => true); await src.put(from, "a.md", "a");
    const get = vi.spyOn(src, "getChunk").mockRejectedValue(new Error("offline"));
    await expect(reencryptVault(job(src, new Mem(), swap))).rejects.toThrow("offline");
    expect(get).toHaveBeenCalledTimes(3); expect(swap).not.toHaveBeenCalled();
  });

  it("the copy has one fixed, reserved name per vault", () => {
    expect(ROTATE_ENDPOINT, "as the server lists it").toBe("POST /api/v/:vault/rotate");
    expect(stagingName("notes")).toBe(stagingName("notes"));
    expect(stagingName("notes")).not.toBe(stagingName("other"));
    expect(stagingName("x".repeat(64))).toMatch(/^\.rotate-[0-9a-f]{16}$/);
  });
});

it("every merge ancestor that can be identified moves to the new key; the rest is kept, matching nothing", async () => {
  const from = await codecOf(1), to = await codecOf(2);
  const id = (c: E2eeCodec, p: string, t: string) => c.fileIdentity(p, enc(t));
  const b = new BaseStore({
    "copied.md": { hash: await id(from, "copied.md", "c"), text: "c", size: 1, mtime: 2 },
    "behind.md": { hash: await id(from, "behind.md", "old text"), text: "old text" },
    "behind.bin": { hash: await id(from, "behind.bin", "local") },
    "edited.bin": { hash: await id(from, "edited.bin", "was") },
    "gone.bin": { hash: await id(from, "gone.bin", "was") },
  });
  const ids = new Map([[b.get("copied.md")!.hash, "new-id"]]), kept = ["edited.bin", "gone.bin"].map((p) => b.get(p)!.hash);
  await addAncestors(ids, b, from, to, async (p) => { if (p === "gone.bin") throw new Error("ENOENT"); return enc(p === "edited.bin" ? "is" : "local"); });
  b.rekey(ids);
  expect(b.get("copied.md")).toEqual({ hash: "new-id", text: "c", size: 1, mtime: 2 });
  expect(b.get("behind.md")!.hash).toBe(await id(to, "behind.md", "old text"));
  expect(b.get("behind.bin")!.hash).toBe(await id(to, "behind.bin", "local"));
  expect(["edited.bin", "gone.bin"].map((p) => b.get(p)!.hash)).toEqual(kept);
});

describe("the plugin's key change", () => {
  installHost();
  afterEach(() => { setE2eeBuildEnabledForTests(undefined); vi.restoreAllMocks(); });
  const PW = "correct horse battery staple!", NEW = "another fine long password";
  let ring: { text: string; vid: string; vk: string };
  beforeAll(async () => {
    const k = await createKeyring(PW, { kdf: { m_kib: 8192, t: 1, p: 1 } });
    ring = { text: JSON.stringify(k.keyring), vid: k.keyring.vault_id, vk: hex(k.vk) };
  });
  const conn = (status: number, m = `HTTP ${status}`) => new ConnError(m, { status, wasLogin: false, endpoint: Endpoint.Other });
  const other = () => JSON.stringify({ ...JSON.parse(ring.text), vault_id: b64(new Uint8Array(16).fill(9)) });
  async function setup(o: { pinned?: boolean; settings?: Record<string, unknown>; endpoints?: string[] | null } = {}) {
    const { p, any } = await boot({
      settings: { serverUrl: "https://x", ...(o.pinned === false ? {} : { e2ee: { "x|/default": { e2eeVaultId: ring.vid, vk: ring.vk } } }), ...(o.settings ?? {}) },
      preOnload: (q: TestPlugin) => { (q.api_ as any).keyring = async () => ({ found: o.pinned !== false, text: ring.text }); (q.api_ as any).setEncrypted = vi.fn(); },
    });
    const s = { now: ring.text, staged: "" };
    vi.spyOn(HttpTransport, "freshSignatureEndpoints").mockResolvedValue(o.endpoints === undefined ? [ROTATE_ENDPOINT] : o.endpoints);
    vi.spyOn(HttpTransport, "keyringOf").mockImplementation(async () => ({ found: true, text: s.now }));
    const create = vi.spyOn(HttpTransport, "createVault").mockImplementation(async (_u, _t, _n, k) => { s.staged = k!; });
    const del = vi.spyOn(HttpTransport, "deleteOwnVault").mockRejectedValueOnce(conn(404)).mockResolvedValue();
    const rotate = vi.spyOn(HttpTransport, "rotateKey").mockImplementation(async () => { s.now = s.staged; });
    vi.spyOn(HttpTransport.prototype, "changes").mockImplementation(async () => ({ version: 5, upserts: [], deletes: [] }) as any);
    return { p, any, s, create, del, rotate };
  }

  it("swaps, pins the new key and keeps syncing under it", async () => {
    const { p, s, rotate, del } = await setup();
    const phases = new Set<string | undefined>();
    await p.rotateVaultKey(NEW, (_f, doing) => phases.add(doing));
    expect(rotate).toHaveBeenCalledWith("https://x", expect.any(String), "default", stagingName("default"), ring.vid, 5);
    expect(p.e2eePin()!.e2eeVaultId).toBe(JSON.parse(s.staged).vault_id);
    expect(p.e2eePin()!.vk).not.toBe(ring.vk);
    expect(del, "only the leftover check: a finished copy is the vault now").toHaveBeenCalledTimes(1);
    expect(phases).toEqual(new Set(["Checking the password…", undefined, "Encrypting your files again…"]));
    expect(__notices.join()).toContain("the encryption key was changed");
  });

  it("a pass the swap cuts off does not delay the reconnect under the new key", async () => {
    const { p, any, s, rotate } = await setup();
    await until(() => p.statusText() === "idle");
    const api = p.api_ as any; let held = ring.vid;
    api.setEncrypted = (_on: boolean, id?: string) => { held = id ?? held; };
    api.keyring = async () => ({ found: true, text: s.now });
    const list = api.changes.bind(api);
    rotate.mockImplementation(async () => {
      s.now = s.staged;
      api.changes = async (since: number) => {
        await new Promise((r) => setTimeout(r, 30));
        if (held !== JSON.parse(s.now).vault_id) throw conn(503, "this vault's encryption key was changed");
        return list(since);
      };
      any.engine.enqueue({ kind: "remote" }); // what the closing socket triggers
    });
    await p.rotateVaultKey(NEW);
    await until(() => p.statusText() === "idle" && p.blockReason() === null, 1500);
    expect(any.reconnectTimer, "no retry left waiting").toBeUndefined();
  });

  it("takes a lost answer as done when the server already holds the new key", async () => {
    const { p, s, rotate } = await setup();
    rotate.mockImplementation(async () => { s.now = s.staged; throw new Error("request timed out"); });
    await p.rotateVaultKey(NEW);
    expect(p.e2eePin()!.e2eeVaultId).toBe(JSON.parse(s.staged).vault_id);
  });

  it("asks again after a 409", async () => {
    const { p, s, rotate } = await setup();
    rotate.mockRejectedValueOnce(conn(409)).mockImplementation(async () => { s.now = s.staged; });
    await p.rotateVaultKey(NEW);
    expect(rotate).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a server failure", (s: any) => { void s; throw conn(500, "disk full"); }, /disk full/],
    ["another device's key change", (s: any) => { s.now = other(); throw conn(409); }, /another device at the same time/],
    ["a keyring that vanished", (s: any) => { s.now = "junk"; throw conn(409); }, /another device at the same time/],
  ])("%s keeps the old key and removes the copy", async (_n, act, message) => {
    const { p, s, rotate, del } = await setup();
    rotate.mockImplementation(async () => act(s));
    await expect(p.rotateVaultKey(NEW)).rejects.toThrow(message);
    expect(p.e2eePin()).toEqual({ e2eeVaultId: ring.vid, vk: ring.vk });
    expect(del).toHaveBeenCalledTimes(2);
    expect(del.mock.calls.every((c) => c[2] === stagingName("default")), "never the vault itself").toBe(true);
  });

  it("says so when the unfinished copy cannot be removed", async () => {
    const { p, rotate, del } = await setup();
    rotate.mockRejectedValue(conn(500, "disk full"));
    del.mockReset().mockResolvedValueOnce().mockRejectedValueOnce("offline");
    await expect(p.rotateVaultKey(NEW)).rejects.toThrow(/disk full/);
    expect(p.getLogText()).toContain("could not remove the unfinished copy (offline)");
  });

  it("refuses before touching the server: old server, same password, stale device, no pin, a collaborator, an old build, twice", async () => {
    const no = async (t: Awaited<ReturnType<typeof setup>>, pw: string, m: RegExp) => { await expect(t.p.rotateVaultKey(pw)).rejects.toThrow(m); expect(t.create).not.toHaveBeenCalled(); };
    for (const endpoints of [null, ["GET /health"]]) await no(await setup({ endpoints }), NEW, /Update the server/);
    await no(await setup(), PW, /current encryption password/);
    const stale = await setup(); stale.s.now = other(); await no(stale, NEW, /already changed on another device/);
    const broken = await setup(); broken.s.now = JSON.stringify({ ...JSON.parse(ring.text), kdf: { ...JSON.parse(ring.text).kdf, m_kib: 1e9 } });
    await no(broken, NEW, /unsupported KDF/);
    const blocked = await setup(); blocked.del.mockReset().mockRejectedValue(conn(500, "locked")); await no(blocked, NEW, /locked/);
    await no(await setup({ pinned: false }), NEW, /Only the owner/);
    await no(await setup({ settings: { vaultOwner: "bob", e2ee: { "x|bob/default": { e2eeVaultId: ring.vid, vk: ring.vk } } } }), NEW, /Only the owner/);
    const busy = await setup(); busy.any.rotating = true; await no(busy, NEW, /already being changed/);
    const off = await setup(); setE2eeBuildEnabledForTests(false); await no(off, NEW, /does not support/);
    __opened.length = 0; off.p.openRotateKey(); expect(__opened).toHaveLength(0);
  });

  it("the dialog asks for a new password and runs the change", async () => {
    const { p } = await setup();
    const run = vi.spyOn(p, "rotateVaultKey").mockResolvedValue();
    __opened.length = 0; p.openRotateKey();
    const m = __opened[0] as any;
    expect(m.opts).toMatchObject({ title: "Change the encryption key", action: "Change key" });
    await m.work(NEW, () => {});
    expect(run).toHaveBeenCalledWith(NEW, expect.any(Function));
  });

  it("a device that switched vaults meanwhile only updates the pin", async () => {
    const { p, s, any, rotate } = await setup();
    rotate.mockImplementation(async () => { s.now = s.staged; p.settings.vaultId = "elsewhere"; });
    const re = vi.spyOn(p, "reconnect"); const key = any.settings.baseVaultKey;
    await p.rotateVaultKey(NEW);
    expect(p.e2eePinFor("", "default")!.e2eeVaultId).toBe(JSON.parse(s.staged).vault_id);
    expect(re).not.toHaveBeenCalled(); expect(any.settings.baseVaultKey).toBe(key);
  });
});
