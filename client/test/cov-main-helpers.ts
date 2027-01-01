// Shared harness for the cov-main-*.test.ts suites: the real plugin over an in-memory vault, an
// in-memory sync server and an in-memory Obsidian host. Local extensions of the shared stub live here.
import { beforeEach, afterEach, vi } from "vitest";
import SelfSyncPlugin, { ApiClient } from "../src/main";
import type { VaultIo } from "../src/sync";
import { CLIENT_API_VERSION, FileMeta } from "../src/protocol";
import { EMBEDDED_SIGNATURE } from "../src/wiresignature";
import { sha256hex } from "../src/chunker";
import { HttpTransport } from "../src/transport";
import { TFile, TFolder, Platform } from "obsidian";

export const enc = (s: string) => new TextEncoder().encode(s);
export const dec = (b: Uint8Array) => new TextDecoder().decode(b);
export const tick = () => new Promise((r) => setTimeout(r, 0));
export const flush = async (n = 8) => { for (let i = 0; i < n; i++) await tick(); };
export const until = async (cond: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("until: condition never held"); await new Promise((r) => setTimeout(r, 2)); }
};

// An in-memory sync server vault implementing the client's SyncApi surface.
export class FakeServer {
  files = new Map<string, FileMeta>();
  chunks = new Map<string, Uint8Array>();
  tombstones: string[] = [];
  version = 0;
  historyFloor: number | undefined;
  deleted: string[] = [];
  committed: string[] = [];
  async put(path: string, text: string, extra: Partial<FileMeta> = {}) {
    const b = enc(text); const h = await sha256hex(b);
    this.chunks.set(h, b);
    this.files.set(path, { path, hash: h, size: b.length, mtime: 1, chunks: [h], version: ++this.version, ...extra } as FileMeta);
    this.tombstones = this.tombstones.filter((p) => p !== path);
  }
  del(path: string) { this.files.delete(path); this.tombstones.push(path); this.version++; }
  text(path: string): string | undefined {
    const f = this.files.get(path); if (!f) return undefined;
    return f.chunks.map((c) => dec(this.chunks.get(c)!)).join("");
  }
  changes(since: number) {
    return {
      version: this.version,
      history_floor: this.historyFloor,
      upserts: [...this.files.values()].filter((f) => f.version > since),
      deletes: since >= this.version ? [] : this.tombstones.map((path) => ({ path, version: this.version })),
    } as any;
  }
  api(): ApiClient & { sockets: FakeSocket[]; poke: () => void } {
    const srv = this; const sockets: FakeSocket[] = []; let cb: () => void = () => {};
    return {
      sockets,
      poke: () => cb(),
      async status() { return { status: "ready", detail: "", version: srv.version, apiVersion: CLIENT_API_VERSION, schemaHash: "sha256:cov" }; },
      async schema() { return { hash: "sha256:cov", signature: EMBEDDED_SIGNATURE }; },
      async changes(since: number) { return srv.changes(since); },
      async fileMeta(p: string) { return srv.files.get(p) ?? null; },
      async missing(h: string[]) { return h.filter((x) => !srv.chunks.has(x)); },
      async getChunk(h: string) { return srv.chunks.get(h)!; },
      async putChunk(h: string, b: Uint8Array) { srv.chunks.set(h, b); },
      async commit(r: any) {
        const meta = { ...r, version: ++srv.version } as FileMeta;
        srv.files.set(r.path, meta); srv.committed.push(r.path); return meta;
      },
      async deleteFile(p: string) { srv.deleted.push(p); srv.del(p); },
      connectWs(onChanged: () => void) { cb = onChanged; const s = new FakeSocket(); sockets.push(s); return s as unknown as WebSocket; },
    } as any;
  }
}

export class FakeSocket {
  listeners: Record<string, Function[]> = {};
  closed = false;
  addEventListener(t: string, f: Function) { (this.listeners[t] ??= []).push(f); }
  close() { this.closed = true; }
  fire(t: string) { for (const f of this.listeners[t] ?? []) f(); }
}

export type MemIo = VaultIo & { files: Map<string, Uint8Array>; folders: Set<string> };
export function memIo(seed: Record<string, string> = {}): MemIo {
  const files = new Map<string, Uint8Array>();
  const folders = new Set<string>();
  for (const [k, v] of Object.entries(seed)) files.set(k, enc(v));
  return {
    files, folders,
    async list() { return new Map([...files].map(([k, b]) => [k, { mtime: 1, size: b.length }])); },
    async read(p: string) { const b = files.get(p); if (!b) throw new Error("ENOENT " + p); return b; },
    async write(p: string, b: Uint8Array) { files.set(p, b.slice()); },
    async remove(p: string) { files.delete(p); },
    async exists(p: string) { return files.has(p) || folders.has(p) || [...files.keys()].some((k) => k.startsWith(p + "/")); },
  };
}

export class TestPlugin extends SelfSyncPlugin {
  server = new FakeServer();
  api_ = this.server.api();
  io_: MemIo = memIo();
  logins = 0;
  loginFails = false;
  protected buildIo(): VaultIo { return this.io_; }
  protected buildMountIo(): VaultIo { return this.io_; }
  protected buildApi(_token: string): ApiClient { return this.api_; }
  protected loginRemote() { this.logins++; return this.loginFails ? Promise.reject(new Error("login refused")) : Promise.resolve(`token-${this.logins}`); }
}

export function makeApp(io: () => MemIo) {
  const events: Record<string, Function[]> = {};
  const adapterFiles = () => io().files;
  const app: any = {
    vault: {
      on: (name: string, cb: Function) => { (events[name] ??= []).push(cb); return {}; },
      getAbstractFileByPath: (p: string) => {
        const b = adapterFiles().get(p); if (!b) return null;
        const f = new TFile(); f.path = p; f.stat = { size: b.length, mtime: 1, ctime: 1 }; return f;
      },
      getFiles: () => [...adapterFiles().keys()].map((p) => { const f = new TFile(); f.path = p; f.stat = { size: adapterFiles().get(p)!.length, mtime: 1, ctime: 1 }; return f; }),
      getAllLoadedFiles: () => { const d = new TFolder(); d.path = "Dir"; const f = new TFile(); f.path = "a.md"; const root = new TFolder(); root.path = ""; return [root, d, f]; },
      adapter: {
        async exists(p: string) { return adapterFiles().has(p) || io().folders.has(p) || [...adapterFiles().keys()].some((k) => k.startsWith(p + "/")); },
        async mkdir(p: string) { io().folders.add(p); },
        async stat(p: string) { if (adapterFiles().has(p)) return { type: "file", size: adapterFiles().get(p)!.length, mtime: 1 }; return io().folders.has(p) ? { type: "folder" } : null; },
        async list(dir: string) {
          const files: string[] = [], folders = new Set<string>();
          for (const k of adapterFiles().keys()) if (k.startsWith(dir + "/")) {
            const rest = k.slice(dir.length + 1);
            if (rest.includes("/")) folders.add(`${dir}/${rest.split("/")[0]}`); else files.push(k);
          }
          return { files, folders: [...folders] };
        },
        async read(p: string) { const b = adapterFiles().get(p); if (!b) throw new Error("ENOENT"); return dec(b); },
        async readBinary(p: string) { const b = adapterFiles().get(p); if (!b) throw new Error("ENOENT"); return b.slice().buffer; },
        async append(p: string, s: string) { adapterFiles().set(p, enc(dec(adapterFiles().get(p) ?? new Uint8Array()) + s)); },
        async write(p: string, s: string) { adapterFiles().set(p, enc(s)); },
      },
    },
    workspace: {
      onLayoutReady: (cb: Function) => cb(),
      on: (name: string, cb: Function) => { (events[name] ??= []).push(cb); return {}; },
      getActiveViewOfType: () => null,
      openLinkText: vi.fn(async () => {}),
      trigger: () => {},
    },
  };
  const fire = (name: string, ...args: any[]) => (events[name] ?? []).forEach((cb) => cb(...args));
  return { app, fire };
}

export const SETTINGS = { serverUrl: "http://x", username: "u", password: "p", vaultId: "default" };

export interface BootOpts {
  configured?: boolean;
  settings?: Record<string, unknown>;
  data?: Record<string, unknown>;
  seed?: Record<string, string>;
  manifest?: Record<string, unknown>;
  preOnload?: (p: TestPlugin, app: any) => void;
}
const booted: TestPlugin[] = [];
export async function boot(o: BootOpts = {}) {
  let p!: TestPlugin;
  const { app, fire } = makeApp(() => p.io_);
  p = new TestPlugin(app, { id: "obsidian-selfsync", version: "0.0.0", dir: ".obsidian/plugins/obsidian-selfsync", ...(o.manifest ?? {}) } as any);
  for (const [k, v] of Object.entries(o.seed ?? {})) p.io_.files.set(k, enc(v));
  (p as any)._data = (o.configured ?? true) ? { settings: { ...SETTINGS, ...(o.settings ?? {}) }, ...(o.data ?? {}) } : (o.data ?? {});
  o.preOnload?.(p, app);
  await p.onload();
  booted.push(p);
  await flush();
  return { p, app, fire, srv: p.server, api: p.api_, io: p.io_, any: p as any };
}

/** Route every HttpTransport instance call (mount sources) to a per-vault FakeServer. */
export function fakeSources(servers: Record<string, FakeServer>) {
  const apis = new Map<string, ReturnType<FakeServer["api"]>>();
  const of = (t: any) => {
    const key = `${t.owner}/${t.vault}`;
    if (!apis.has(key)) apis.set(key, (servers[key] ??= new FakeServer()).api());
    return apis.get(key)!;
  };
  const methods = ["status", "schema", "changes", "fileMeta", "missing", "getChunk", "putChunk", "commit", "deleteFile", "connectWs"] as const;
  for (const m of methods) vi.spyOn(HttpTransport.prototype as any, m).mockImplementation(function (this: any, ...a: any[]) { return (of(this) as any)[m](...a); });
  return { servers, apis };
}

const platformDefaults = { ...Platform };

/** Call once per suite file: window timers (tracked, force-cleared) and per-test restores. */
export function installHost(win: Record<string, unknown> = {}) {
  const live = new Set<any>();
  let previous: any;
  beforeEach(() => {
    previous = (globalThis as any).window;
    const timers = {
      setTimeout: (cb: any, ms?: number) => { const id = setTimeout(() => { live.delete(id); cb(); }, ms); live.add(id); return id; },
      clearTimeout: (id: any) => { live.delete(id); clearTimeout(id); },
      setInterval: (cb: any, ms?: number) => { const id = setInterval(cb, ms); live.add(id); return id; },
      clearInterval: (id: any) => { live.delete(id); clearInterval(id); },
    };
    if (typeof document === "undefined") (globalThis as any).window = { ...timers, ...win };
    else Object.assign(window, win);
  });
  afterEach(async () => {
    for (const p of booted.splice(0)) if (!(p as any).unloading) p.onunload();
    await flush(2);
    for (const id of live) { clearTimeout(id); clearInterval(id); }
    live.clear();
    Object.assign(Platform, platformDefaults);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (typeof document === "undefined") (globalThis as any).window = previous;
  });
}
