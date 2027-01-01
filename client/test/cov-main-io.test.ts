// The real ObsidianVaultIo (the plugin's only filesystem sink) over an in-memory adapter and a fake Node fs.
import { describe, it, expect } from "vitest";
import * as path from "node:path";
import SelfSyncPlugin from "../src/main";
import { Platform } from "obsidian";
import { boot, installHost, enc, dec, flush } from "./cov-main-helpers";

installHost();

function fakeFs(opts: { shortWrite?: boolean; openDirFails?: boolean; closeThrows?: boolean; rmThrows?: boolean; append?: boolean } = {}) {
  const disk = new Map<string, number[]>();
  const log: string[] = [];
  const fs = {
    ...(opts.append === false ? {} : { appendFileSync: (p: string, d: string) => { disk.set(p, [...(disk.get(p) ?? []), ...enc(d)]); } }),
    promises: {
      mkdir: async (p: string) => { log.push(`mkdir ${p}`); },
      open: async (p: string, flag?: string) => {
        if (opts.openDirFails && !flag) throw new Error("EISDIR");
        if (flag === "w") disk.set(p, []);
        return {
          write: async (b: Uint8Array, off: number, len: number) => {
            if (opts.shortWrite) return { bytesWritten: 0 };
            const n = Math.min(len, 3); disk.get(p)!.push(...b.slice(off, off + n)); return { bytesWritten: n };
          },
          sync: async () => { log.push(`sync ${p}`); },
          close: async () => { log.push(`close ${p}`); if (opts.closeThrows) throw new Error("EBADF"); },
        };
      },
      rename: async (a: string, b: string) => { disk.set(b, disk.get(a)!); disk.delete(a); },
      rm: async (p: string) => { if (opts.rmThrows) throw new Error("gone"); disk.delete(p); },
    },
  };
  const require = (m: string) => (m === "fs" ? fs : path.posix);
  return { fs, disk, log, require };
}

// Boot the plugin, then build the REAL io the production seam would build.
async function realIo(o: Parameters<typeof boot>[0] = {}, node?: ReturnType<typeof fakeFs>, forMount = false) {
  const b = await boot(o);
  if (node) (window as any).require = node.require;
  else delete (window as any).require;
  const proto = SelfSyncPlugin.prototype as any;
  const io = (forMount ? proto.buildMountIo : proto.buildIo).call(b.p);
  return { ...b, vio: io, adapter: b.app.vault.adapter };
}
const withBinary = (a: any, files: Map<string, Uint8Array>) => {
  a.writeBinary = async (p: string, buf: ArrayBuffer) => { files.set(p, new Uint8Array(buf)); };
  a.remove = async (p: string) => { files.delete(p); };
};

describe("vault io: listing", () => {
  it("lists in-scope files with their stamps and hides another sync tool's artefacts, naming the tool", async () => {
    const { vio, p, adapter } = await realIo({ seed: { "a.md": "aa", ".stversions/old.md": "x" } });
    const exists = adapter.exists;
    adapter.exists = async (q: string) => { if (q === ".dropbox") throw new Error("denied"); return q === ".stfolder" || exists(q); };
    const m = await vio.list();
    expect([...m.keys()]).toEqual(["a.md"]);
    expect(m.get("a.md")).toEqual({ mtime: 1, size: 2, ctime: 1 });
    expect(p.foreignToolsDescription()).toMatch(/Syncthing/);
    const seen = p.getLogText().split("other sync tool:").length;
    await vio.list();
    expect(p.getLogText().split("other sync tool:").length).toBe(seen); // unchanged set is not re-logged
    p.settings.skipForeignArtefacts = false;
    expect(p.foreignToolsDescription()).toBe("");
    expect([...(await vio.list()).keys()]).toContain(".stversions/old.md");
  });

  it("walks the config tree when config sync is on, logging the scope once per change and a slow walk", async () => {
    const { vio, p, adapter } = await realIo({
      settings: { configSync: { enabled: true, appearance: true, core: true } },
      seed: { ".obsidian/app.json": "{}", ".obsidian/snippets/s.css": "a{}" },
    });
    const first = await vio.list();
    expect(first.has(".obsidian/app.json")).toBe(true);
    const count = () => p.getLogText().split("config sync on").length - 1;
    const before = count();
    await vio.list();
    expect(count()).toBe(before);
    const list = adapter.list;
    let now = 1_000_000;
    const real = Date.now;
    Date.now = () => (now += 800);
    adapter.list = async (d: string) => { if (d === ".obsidian/snippets") throw new Error("locked"); return list(d); };
    try { await vio.list(); } finally { Date.now = real; }
    expect(p.getLogText()).toContain("couldn't list '.obsidian/snippets' (locked)");
    expect(p.getLogText()).toMatch(/config scan: \d+ folder\(s\) \+ \d+ file\(s\) in/);
    adapter.list = async (d: string) => { if (d === ".obsidian") throw "plain failure"; return list(d); };
    await vio.list();
    expect(p.getLogText()).toContain("(plain failure)");
  });

  it("a mount io is data-only: no config listing, read, probe or write", async () => {
    const { vio, io, adapter } = await realIo({ seed: { "a.md": "aa", ".stversions/old.md": "x", ".obsidian/app.json": "{}" }, settings: { configSync: { enabled: true, core: true } } }, undefined, true);
    withBinary(adapter, io.files);
    expect([...(await vio.list()).keys()]).not.toContain(".stversions/old.md");
    await expect(vio.read(".obsidian/app.json")).rejects.toThrow(/refusing to read a non-data/);
    expect(await vio.exists(".obsidian/app.json")).toBe(false);
    expect(await vio.exists("a.md")).toBe(true);
    expect(dec(await vio.read("a.md"))).toBe("aa");
    await vio.write(".obsidian/app.json", enc("no"));
    expect(dec(io.files.get(".obsidian/app.json")!)).toBe("{}");
  });
});

describe("vault io: path safety and selective writes", () => {
  it("refuses traversing paths on every sink", async () => {
    const { vio } = await realIo();
    await expect(vio.read("../x")).rejects.toThrow(/unsafe/);
    await expect(vio.write("../x", enc("a"))).rejects.toThrow(/unsafe/);
    await expect(vio.remove("/etc/passwd")).rejects.toThrow(/unsafe/);
    expect(await vio.exists("../x")).toBe(false);
  });

  it("creates the parent folder once, writes, and drops an unselected config write with a reason", async () => {
    const { vio, io, adapter, p } = await realIo();
    withBinary(adapter, io.files);
    await vio.write("Dir/Sub/n.md", enc("hello"));
    expect(io.folders.has("Dir/Sub")).toBe(true);
    expect(dec(io.files.get("Dir/Sub/n.md")!)).toBe("hello");
    await vio.write("Dir/Sub/m.md", enc("again"));
    await vio.write("root.md", enc("r"));
    expect(io.files.has("root.md")).toBe(true);
    await vio.write(".obsidian/app.json", enc("{}"));
    expect(io.files.has(".obsidian/app.json")).toBe(false);
    expect(p.getLogText()).toContain("config write skipped — '.obsidian/app.json'");
    await vio.write(".stversions/x.md", enc("x"));
    expect(io.files.has(".stversions/x.md")).toBe(false);
    expect(p.getLogText()).not.toContain("config write skipped — '.stversions");
  });

  it("removes through the trash when the adapter has one, else hard-removes; skips out-of-scope and absent", async () => {
    const { vio, io, adapter } = await realIo({ seed: { "a.md": "a", "b.md": "b", "c.md": "c", ".obsidian/app.json": "{}" } });
    withBinary(adapter, io.files);
    const trashed: string[] = [];
    await vio.remove("a.md");
    expect(io.files.has("a.md")).toBe(false);
    adapter.trashLocal = async (q: string) => { trashed.push(q); io.files.delete(q); };
    await vio.remove("b.md");
    expect(trashed).toEqual(["b.md"]);
    adapter.trashLocal = async () => { throw new Error("no trash"); };
    await vio.remove("c.md");
    expect(io.files.has("c.md")).toBe(false);
    await vio.remove("missing.md");
    await vio.remove(".obsidian/app.json");
    expect(io.files.has(".obsidian/app.json")).toBe(true);
  });
});

describe("vault io: desktop durability and streamed writes", () => {
  it("offers a streamed writer only on desktop with Node available", async () => {
    const node = fakeFs();
    expect((await realIo({}, node)).vio.appendWrite).toBeTypeOf("function");
    Platform.isDesktop = false;
    expect((await realIo({}, node)).vio.appendWrite).toBeUndefined();
    Platform.isDesktop = true;
    expect((await realIo()).vio.appendWrite).toBeUndefined();
  });

  it("fsyncs the written file and its directory, whether the base path is a method, a field or unknown", async () => {
    const node = fakeFs();
    const { vio, adapter, io } = await realIo({}, node);
    withBinary(adapter, io.files);
    adapter.getBasePath = () => "/vault";
    await vio.write("D/n.md", enc("x"));
    expect(node.log).toContain("sync /vault/D/n.md");
    expect(node.log).toContain("sync /vault/D");
    delete adapter.getBasePath; adapter.basePath = "/field";
    await vio.write("f.md", enc("x"));
    expect(node.log).toContain("sync /field/f.md");
    delete adapter.basePath;
    await vio.write("g.md", enc("x"));
    expect(node.log).toContain("sync g.md");
    (window as any).require = () => { throw new Error("no node"); };
    await vio.write("h.md", enc("x"));
    expect(dec(io.files.get("h.md")!)).toBe("x"); // durability is best-effort only
  });

  it("streams through a temp file across short writes and renames it into place", async () => {
    const node = fakeFs({ openDirFails: true });
    const { vio, adapter } = await realIo({}, node);
    adapter.getBasePath = () => "/vault";
    const h = await vio.appendWrite("big.bin");
    await h.append(enc("0123456789"));
    expect(node.disk.has("/vault/big.bin")).toBe(false);
    await h.close();
    expect(dec(new Uint8Array(node.disk.get("/vault/big.bin")!))).toBe("0123456789");
    delete adapter.getBasePath; adapter.basePath = "/b";
    const h2 = await vio.appendWrite("two.bin"); await h2.append(enc("ab")); await h2.close();
    expect(node.disk.has("/b/two.bin")).toBe(true);
    delete adapter.basePath;
    const h3 = await vio.appendWrite("three.bin"); await h3.abort();
    expect(node.disk.has("three.bin.selfsync-part")).toBe(false);
  });

  it("fails loud on a zero-progress write, and abort survives a handle and temp file that are already gone", async () => {
    const node = fakeFs({ shortWrite: true, closeThrows: true, rmThrows: true });
    const { vio } = await realIo({}, node);
    const h = await vio.appendWrite("big.bin");
    await expect(h.append(enc("abc"))).rejects.toThrow(/short write .*0\/3 bytes/);
    await expect(h.abort()).resolves.toBeUndefined();
  });

  it("refuses to stream an excluded or traversing path", async () => {
    const { vio, p } = await realIo({}, fakeFs());
    await expect(vio.appendWrite(".obsidian/app.json")).rejects.toThrow(/excluded path/);
    p.settings.skipForeignArtefacts = false;
    await expect(vio.appendWrite("../escape.md")).rejects.toThrow(/unsafe\/traversing/);
  });
});

describe("the debug log's synchronous appender", () => {
  const appender = (p: any) => p.syncLogAppender() as ((t: string) => void) | undefined;
  it("exists only on desktop with Node fs and a known base path, and appends to the plugin's log", async () => {
    const { any, app } = await boot();
    delete (window as any).require;
    expect(appender(any)).toBeUndefined();
    const node = fakeFs();
    (window as any).require = node.require;
    expect(appender(any)).toBeUndefined(); // no base path
    app.vault.adapter.basePath = "/v";
    appender(any)!("line\n");
    expect(dec(new Uint8Array(node.disk.get("/v/.obsidian/plugins/obsidian-selfsync/selfsync-debug.log")!))).toBe("line\n");
    delete app.vault.adapter.basePath; app.vault.adapter.getBasePath = () => "/g";
    appender(any)!("l");
    expect(node.disk.has("/g/.obsidian/plugins/obsidian-selfsync/selfsync-debug.log")).toBe(true);
    (window as any).require = fakeFs({ append: false }).require;
    expect(appender(any)).toBeUndefined();
    (window as any).require = () => { throw new Error("x"); };
    expect(appender(any)).toBeUndefined();
    (window as any).require = node.require;
    Platform.isDesktop = false;
    expect(appender(any)).toBeUndefined();
    delete (window as any).require;
  });

  it("derives the log path from the manifest id when the install dir is unknown", async () => {
    const { p } = await boot({ manifest: { dir: undefined, id: "plug" } });
    expect(p.fileLogPath()).toBe(".obsidian/plugins/plug/selfsync-debug.log");
    expect(p.selfFolderId()).toBe("plug");
    expect(await p.buildDigest()).toBeUndefined();
    await flush();
  });

  it("fingerprints the installed main.js, and reports nothing when it is unreadable", async () => {
    const a = await boot({ seed: { ".obsidian/plugins/obsidian-selfsync/main.js": "abc" } });
    expect(await a.p.buildDigest()).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    const b = await boot();
    expect(await b.p.buildDigest()).toBeUndefined();
    const c = await boot({ manifest: { dir: "/" } });
    expect(c.p.selfFolderId()).toBe("obsidian-selfsync");
  });
});
