// Config/plugin sync operations, account operations, status projection and connection lifecycle of the
// real plugin over the in-memory server.
import { describe, it, expect, vi } from "vitest";
import { Platform } from "obsidian";
import { HttpTransport } from "../src/transport";
import { ConnError, Endpoint, RecoveryKind } from "../src/connstate";
import { encodeShareLink } from "../src/sharelink";
import { __notices, __opened } from "./obsidian-stub";
import { boot, installHost, flush, until, enc, dec, BootOpts } from "./cov-main-helpers";

installHost();

const COMMUNITY = { configSync: { enabled: true, community: true, pluginAllow: ["p1"] } };
const P = ".obsidian/plugins/p1/";

async function bootPlugins(o: BootOpts = {}) {
  const b = await boot({ ...o, settings: { ...COMMUNITY, ...(o.settings ?? {}) } });
  b.app.vault.adapter.writeBinary = async (p: string, buf: ArrayBuffer) => { b.io.files.set(p, new Uint8Array(buf)); };
  return b;
}

describe("manual plugin push, pull, preview and removal", () => {
  it("pushes local files and deletes server-only ones, then pulls them back", async () => {
    const { p, srv, io } = await bootPlugins();
    await srv.put(P + "old.js", "server only");
    await io.write(P + "main.js", enc("mine"));
    await io.write(P + "manifest.json", enc('{"name":"Nice Plugin"}'));
    p.getPluginDisplayName("p1");
    await flush();
    __notices.length = 0;
    expect(await p.pushPlugin("p1")).toBe(3);
    expect(srv.text(P + "main.js")).toBe("mine");
    expect(srv.deleted).toContain(P + "old.js");
    expect(__notices.join()).toContain("pushed Nice Plugin — 3 files to the server");
    await srv.put(P + "main.js", "theirs");
    io.files.delete(P + "manifest.json"); srv.del(P + "manifest.json");
    __notices.length = 0;
    expect(await p.pullPlugin("p1")).toBe(1);
    expect(dec(io.files.get(P + "main.js")!)).toBe("theirs");
    expect(__notices.join()).toContain("pulled Nice Plugin — 1 file from the server");
    expect(__notices.join()).toContain("close and reopen");
  });

  it("refuses when read-only, on a bad id, or for SelfSync itself; reports a partial failure", async () => {
    const { p, io, api } = await bootPlugins();
    __notices.length = 0;
    expect(await p.pushPlugin("../x")).toBe(0);
    expect(await p.pushPlugin("obsidian-selfsync")).toBe(0);
    p.settings.vaultReadOnly = true;
    expect(await p.pushPlugin("p1")).toBe(0);
    expect(__notices).toHaveLength(3);
    p.settings.vaultReadOnly = false;
    await io.write(P + "a.js", enc("a"));
    api.commit = async () => { throw new Error("disk full"); };
    expect(await p.pushPlugin("p1")).toBe(0);
    expect(__notices.at(-1)).toContain("push of p1 stopped after 0/1 file(s): disk full");
    api.fileMeta = async () => { throw "raw"; };
    expect(await p.pullPlugin("p1")).toBe(0);
    expect(__notices.at(-1)).toContain("pull of p1 stopped after 0/1 file(s): raw");
    expect(await p.pluginPushPullPreview("obsidian-selfsync", "push")).toBeNull();
  });

  it("previews what each direction will do and diffs text on demand", async () => {
    const { p, srv, io } = await bootPlugins();
    await io.write(P + "same.js", enc("same"));
    await srv.put(P + "same.js", "same");
    await io.write(P + "diff.js", enc("local\n"));
    await srv.put(P + "diff.js", "other\n", { author: "bob", deviceName: "laptop" });
    await io.write(P + "size.js", enc("a longer local body"));
    await srv.put(P + "size.js", "short");
    await io.write(P + "localonly.js", enc("L"));
    await srv.put(P + "serveronly.js", "S");
    await io.write(P + "bin.js", new Uint8Array([0xff, 0xfe, 1]));
    await srv.put(P + "bin.js", "txt");
    await io.write(P + "huge.js", new Uint8Array(600 * 1024));
    for (const dir of ["push", "pull"] as const) {
      const v = (await p.pluginPushPullPreview("p1", dir))!;
      const paths = v.changes.map((c) => c.path);
      expect(paths).toContain(P + "diff.js");
      expect(paths.find((x) => x === P + "same.js" && v.changes.find((c) => c.path === x)!.op !== "unchanged")).toBeUndefined();
      expect(v.changes.find((c) => c.path === P + "diff.js")).toMatchObject({ author: "bob", deviceName: "laptop" });
      expect(v.fromLabel === "the server").toBe(dir === "pull");
      const d = await v.loadDiff(P + "diff.js");
      expect(Array.isArray(d)).toBe(true);
      expect(await v.loadDiff(P + "bin.js")).toBe("binary");
      expect(await v.loadDiff(P + "huge.js")).toBe("too-large");
      expect(Array.isArray(await v.loadDiff(P + "localonly.js"))).toBe(true);
      expect(Array.isArray(await v.loadDiff(P + "serveronly.js"))).toBe(true);
    }
  });

  it("an unreadable local file previews as absent on push and present on pull", async () => {
    const { p, srv, io } = await bootPlugins();
    await io.write(P + "x.js", enc("1234"));
    await srv.put(P + "x.js", "abcd");
    io.read = async () => { throw new Error("locked"); };
    const push = (await p.pluginPushPullPreview("p1", "push"))!.changes[0];
    const pull = (await p.pluginPushPullPreview("p1", "pull"))!.changes[0];
    expect([push.op, pull.op]).toEqual(["delete", "overwrite"]);
  });

  it("reports a plugin clean only when the local folder matches the recorded base", async () => {
    const { p, any, io, app } = await bootPlugins();
    expect(await p.pluginSyncClean("obsidian-selfsync")).toBe(true);
    await io.write(P + "a.js", enc("a"));
    any.base.set(P + "a.js", { hash: "h", size: 1, mtime: 1 });
    expect(await p.pluginSyncClean("p1")).toBe(true);
    await io.write(P + "b.js", enc("b"));
    expect(await p.pluginSyncClean("p1")).toBe(false);
    p.settings.configConflicts = [P + "a.js"];
    expect(await p.pluginSyncClean("p1")).toBe(false);
    p.settings.configConflicts = [];
    app.vault.adapter.list = async () => { throw new Error("no"); };
    expect(await p.pluginSyncClean("p1")).toBe(false);
  });

  it("removes only that plugin from the server", async () => {
    const { p, srv } = await bootPlugins({ settings: { configSync: { enabled: true, community: true, pluginAllow: ["p1", "p2"], pluginDir: { p1: "upload" } } } });
    await srv.put(P + "a.js", "a");
    await srv.put(".obsidian/plugins/p2/a.js", "a");
    expect(await p.removePluginFromServer("p1")).toBe(1);
    expect(p.settings.configSync.pluginAllow).toEqual(["p2"]);
    expect(p.settings.configSync.pluginDir).toEqual({});
    delete p.settings.configSync.pluginDir;
    expect(await p.removePluginFromServer("p2")).toBe(1);
    __notices.length = 0;
    expect(await p.removePluginFromServer("..")).toBe(0);
    expect(__notices[0]).toContain("not a valid plugin id");
  });
});

describe("plugin selection, display names and the autopilot", () => {
  it("records each plugin's first-contact direction", async () => {
    const { p } = await bootPlugins();
    const dir = () => p.settings.configSync.pluginDir!;
    await p.setPluginSync("a", true);
    await p.setPluginSync("b", true, "upload");
    await p.setConfigSurface("community", true, "upload");
    await p.setPluginSync("c", true);
    expect([dir().a, dir().b, dir().c]).toEqual(["download", "upload", "upload"]);
    p.settings.vaultReadOnly = true;
    await p.setPluginSync("d", true, "upload");
    p.markPendingConfigDir("community", "upload");
    expect(p.communityConfigDir()).toBe("download");
    expect(dir().d).toBe("download");
    await p.setPluginSync("a", false);
    expect(p.settings.configSync.pluginAllow).not.toContain("a");
    await p.setConfigSurface("community", false);
    expect(p.communityConfigDir()).toBeUndefined();
  });

  it("reads a display name from disk once and keeps the folder id when there is none", async () => {
    const { p, io } = await bootPlugins();
    await io.write(P + "manifest.json", enc('{"name":"Nice"}'));
    await io.write(".obsidian/plugins/p2/manifest.json", enc('{"name":5}'));
    const refresh = vi.fn(); p.settingsRefresh = refresh;
    expect(p.getPluginDisplayName("p1")).toBeUndefined();
    p.getPluginDisplayName("p2"); p.getPluginDisplayName("p3");
    await flush();
    expect(p.getPluginDisplayName("p1")).toBe("Nice");
    expect(p.getPluginDisplayName("p2")).toBeUndefined();
    expect(p.getPluginDisplayName("p3")).toBeUndefined();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("adopts your own new plugins, holds another person's for approval, and installs all on request", async () => {
    const { p, any, app } = await bootPlugins({ settings: { autoSyncNewPlugins: true } });
    vi.spyOn(HttpTransport, "myVaults").mockResolvedValue([]);
    vi.spyOn(HttpTransport, "listShareLinks").mockResolvedValue([]);
    app.plugins = { manifests: { local1: {}, "obsidian-selfsync": {} } };
    any.setServerPlugins([{ id: "mine", author: "U" }, { id: "peer", author: "bob" }, { id: "anon" }, { id: "obsidian-selfsync" }, { id: "" }]);
    expect(p.getServerPluginIds().sort()).toEqual(["anon", "mine", "peer"]);
    __notices.length = 0;
    await p.runPluginAutopilot();
    const allow = p.settings.configSync.pluginAllow;
    expect(allow).toEqual(expect.arrayContaining(["local1", "mine", "anon"]));
    expect(allow).not.toContain("peer");
    expect(p.settings.configSync.pluginDir).toMatchObject({ local1: "upload", mine: "download" });
    expect(p.getPendingPeerPlugins()).toEqual([{ id: "peer", author: "bob" }]);
    await p.runPluginAutopilot();
    expect(__notices.filter((n) => n.includes("approve it"))).toHaveLength(1);
    await p.installAllServerPlugins();
    expect(p.settings.configSync.pluginAllow).toContain("peer");
  });

  it("does not run with community sync off, and uploads nothing new on a read-only vault", async () => {
    const { p, any, app } = await bootPlugins({ settings: { autoSyncNewPlugins: true, vaultReadOnly: true } });
    app.plugins = { manifests: { local1: {} } };
    p.settings.configSync.community = false;
    await p.runPluginAutopilot();
    expect(p.settings.configSync.pluginAllow).not.toContain("local1");
    p.settings.configSync.community = true;
    await p.runPluginAutopilot();
    expect(p.settings.configSync.pluginDir!.local1).toBe("download");
    any.autopilotBusy = true;
    app.plugins = { manifests: { local2: {} } };
    await p.runPluginAutopilot();
    expect(p.settings.configSync.pluginAllow).not.toContain("local2");
  });
});

describe("config divergences and incoming config notices", () => {
  it("queues a divergence once, auto-resolves a chosen direction, and clears it when resolved", async () => {
    const { p, any, srv, io } = await bootPlugins();
    __notices.length = 0;
    any.recordConfigConflict(".obsidian/app.json", "diverged");
    any.recordConfigConflict(".obsidian/app.json", "diverged");
    expect(p.getConfigConflicts()).toEqual([".obsidian/app.json"]);
    expect(__notices).toHaveLength(1);
    any.clearConfigConflict("unknown");
    any.clearConfigConflict(".obsidian/app.json");
    expect(p.getConfigConflicts()).toEqual([]);
    await srv.put(P + "data.json", "server");
    await io.write(P + "data.json", enc("local"));
    p.settings.configSync.pluginDir = { p1: "upload" };
    any.recordConfigConflict(P + "data.json", "conflict-copy");
    await until(() => srv.text(P + "data.json") === "local");
    expect(p.getLogText()).toContain("kept this device's");
    expect(p.getConfigConflicts()).toEqual([]);
    p.settings.vaultReadOnly = true;
    await srv.put(P + "data.json", "server2");
    any.recordConfigConflict(P + "data.json", "conflict-copy");
    await flush();
    await until(() => dec(io.files.get(P + "data.json")!) === "server2");
    expect(p.getLogText()).toContain("adopted the synced copy");
    p.settings.configConflicts = [".obsidian/x.json", ".obsidian/y.json"];
    await p.resolveConfigGroup([".obsidian/x.json"], "local");
    expect(p.getConfigConflicts()).toEqual([".obsidian/y.json"]);
  });

  it("says which side holds a conflicting file", async () => {
    const { p, srv, io, api } = await bootPlugins();
    await srv.put(".obsidian/a.json", "x");
    expect(await p.configConflictSides(".obsidian/a.json")).toEqual({ local: false, remote: true });
    await io.write(".obsidian/b.json", enc("y"));
    api.fileMeta = async () => { throw new Error("down"); };
    expect(await p.configConflictSides(".obsidian/b.json")).toEqual({ local: true, remote: false });
  });

  it("reports declined and foreign server files once per distinct set", async () => {
    const { p, any } = await bootPlugins();
    const count = (s: string) => p.getLogText().split(s).length - 1;
    any.noteDeclined([".stversions/a", ".stversions/b"]);
    any.noteDeclined([".stversions/a", ".stversions/b"]);
    expect(count("from another sync tool")).toBe(1);
    any.noteDeclined([".stversions/a", ".obsidian/plugins/q/main.js", ".obsidian/plugins/r/main.js", ".obsidian/app.json", ".obsidian/hotkeys.json"]);
    expect(count("2 community plugins and 2 config files on the server aren't synced")).toBe(1);
    any.noteDeclined([".obsidian/plugins/q/main.js"]);
    expect(count("1 community plugin on the server isn't synced to this device — enable it")).toBe(1);
    any.noteDeclined([".obsidian/app.json"]);
    expect(count("1 config file on the server isn't")).toBe(1);
  });

  it("names who changed CSS, core settings or plugin code, and stays quiet for your own change", async () => {
    const { p, any, app } = await bootPlugins({ settings: { configChangeNotify: "userDevice" } });
    const other = { author: "bob", deviceId: "d2", deviceName: "bobs" };
    const me = { author: "u", deviceId: p.deviceId() };
    const flushWith = async (path: string, prov: any) => { __notices.length = 0; p.onConfigWritten(path); p.recordIncomingConfig(path, prov); await p.flushConfigReload(); };
    await flushWith(".obsidian/snippets/a.css", other);
    expect(__notices.join()).toContain("CSS");
    await flushWith(".obsidian/app.json", other);
    expect(__notices.join()).toContain("changed synced core settings");
    await flushWith(".obsidian/app.json", me);
    expect(__notices).toEqual([]);
    expect(p.getLogText()).toContain("applied synced core settings");
    await flushWith(".obsidian/graph.json", me);
    expect(p.getLogText()).toContain("applied synced config (1 file(s))");
    await flushWith(P + "main.js", other);
    expect(__notices.join()).toContain("community-plugin CODE — p1");
    await flushWith(P + "main.js", me);
    expect(p.getLogText()).toContain("synced plugin code updated (p1)");
    app.plugins = { plugins: {}, manifests: {} };
    vi.spyOn(HttpTransport, "myVaults").mockResolvedValue([]);
    vi.spyOn(HttpTransport, "listShareLinks").mockResolvedValue([]);
    any.serverPluginAuthors.set("p1", "u");
    app.plugins.loadManifests = async () => {};
    app.plugins.enablePlugin = async () => {};
    await flushWith(P + "main.js", other);
    expect(__notices.join()).toContain("no restart needed");
    await flushWith(P + "main.js", me);
    expect(p.getLogText()).toContain("activated 1 synced plugin(s)");
    app.plugins.enablePlugin = async () => { throw new Error("bad plugin"); };
    await flushWith(P + "main.js", me);
    expect(p.getLogText()).toContain("hot-load of 'p1' failed (bad plugin)");
    app.plugins.enablePlugin = async () => { throw "odd"; };
    await flushWith(P + "main.js", me);
    expect(p.getLogText()).toContain("(odd)");
    app.plugins.loadManifests = async () => { throw new Error("x"); };
    await flushWith(P + "main.js", other);
    expect(__notices.join()).toContain("CODE");
  });

  it("summarises removals by source, with a restart hint for plugins and themes", async () => {
    const { p } = await bootPlugins({ settings: { configChangeNotify: "userDevice" } });
    const bob = { author: "bob", deviceId: "d2" }, carl = { author: "carl", deviceId: "d3" };
    __notices.length = 0;
    p.flushConfigDeletions();
    p.recordIncomingConfigDelete(".obsidian/app.json", bob);
    p.flushConfigDeletions();
    expect(__notices[0]).toMatch(/removed 1 synced config file\.$/);
    p.recordIncomingConfigDelete(P + "a.js", bob);
    p.recordIncomingConfigDelete(".obsidian/themes/t.css", carl);
    p.flushConfigDeletions();
    expect(__notices[1]).toContain("2 synced config files removed by");
    expect(__notices[1]).toContain("restart Obsidian");
    p.recordIncomingConfigDelete(".obsidian/app.json", { author: "u", deviceId: p.deviceId() });
    p.flushConfigDeletions();
    expect(__notices).toHaveLength(2);
    expect(p.getLogText()).toContain("applied 1 synced config deletion(s)");
  });
});

describe("account operations over an expiring session", () => {
  it("re-logs in once on a 401 and passes other failures through", async () => {
    const { p } = await boot({ settings: { storePassword: true } });
    const list = vi.spyOn(HttpTransport, "listVaults");
    list.mockRejectedValueOnce(new ConnError("unauthorized", { status: 401, endpoint: Endpoint.Other, wasLogin: false })).mockResolvedValueOnce(["a"]);
    expect(await p.currentVaults()).toEqual(["a"]);
    list.mockRejectedValueOnce(new Error("HTTP 401")).mockResolvedValueOnce(["b"]);
    expect(await p.currentVaults()).toEqual(["b"]);
    list.mockRejectedValueOnce("HTTP 500");
    await expect(p.currentVaults()).rejects.toBe("HTTP 500");
    p.setAuthToken("");
    p.settings.password = "";
    p.settings.authToken = undefined;
    await expect(p.currentVaults()).rejects.toThrow(/session expired/);
    expect(__opened.length).toBeGreaterThan(0);
  });

  it("changes the password and keeps it only when the device stores passwords", async () => {
    const { p } = await boot();
    vi.spyOn(HttpTransport, "changePassword").mockResolvedValue("fresh");
    await p.changePassword("p", "next");
    expect(p.settings.authToken).toBe("fresh");
    expect(p.settings.password).not.toBe("next");
    p.settings.storePassword = true;
    await p.changePassword("next", "again");
    expect(p.settings.password).toBe("again");
  });

  it("only treats an own, unshared vault as private", async () => {
    const { p, any } = await boot();
    const mine = vi.spyOn(HttpTransport, "myVaults").mockResolvedValue([]);
    const links = vi.spyOn(HttpTransport, "listShareLinks").mockResolvedValue([]);
    const priv = async () => { await p.refreshVaultPrivacy(); return any.vaultIsPrivate; };
    expect(await priv()).toBe(true);
    mine.mockResolvedValue([{ vault: "default", grants: [{ perm: "readWrite" }] } as any]);
    expect(await priv()).toBe(false);
    mine.mockResolvedValue([{ vault: "default", grants: [{ perm: "read" }] } as any]);
    links.mockResolvedValue([{ vault: "default", perm: "readWrite" } as any]);
    expect(await priv()).toBe(false);
    links.mockRejectedValue(new Error("x"));
    expect(await priv()).toBe(false);
    p.settings.vaultOwner = "bob";
    expect(await priv()).toBe(false);
  });

  it("creates share links, revokes access, and leaves a shared vault", async () => {
    const { p } = await boot({ settings: { serverUrl: "https://x" } });
    vi.spyOn(HttpTransport, "myVaults").mockResolvedValue([]);
    vi.spyOn(HttpTransport, "listShareLinks").mockResolvedValue([]);
    vi.spyOn(HttpTransport, "createShareLink").mockResolvedValue("tok");
    const revoke = vi.spyOn(HttpTransport, "revokeShareLink").mockResolvedValue(undefined);
    const del = vi.spyOn(HttpTransport, "shareDelete").mockResolvedValue(undefined);
    vi.spyOn(HttpTransport, "listShared").mockResolvedValue([]);
    vi.spyOn(HttpTransport, "leaveShare").mockResolvedValue(undefined);
    expect(await p.createShareLink("v", "read")).toContain("tok");
    expect(await p.createShareLink("v", "read")).not.toContain("e2ee");
    (p.settings.e2ee ??= {})["x|/v"] = { e2eeVaultId: "AAAAAAAAAAAAAAAAAAAAAA==", vk: "0".repeat(64) };
    expect(await p.createShareLink("v", "read")).toContain("e2ee=1");
    expect(await p.listShareLinks()).toEqual([]);
    expect(await p.listSharedVaults()).toEqual([]);
    expect(await p.myVaultShares()).toEqual([]);
    await p.revokeShareLink("id");
    await p.unshareVault("v", "g");
    expect(revoke).toHaveBeenCalled(); expect(del).toHaveBeenCalled();
    await p.leaveSharedVault("bob", "other");
    expect(p.settings.vaultId).toBe("default");
    p.settings.vaultOwner = "bob";
    await p.leaveSharedVault("bob", "default");
    expect(p.settings.vaultId).toBe("");
    await p.signOut();
    expect(p.settings.password).toBe("");
  });

  it("follows the server's grant for a shared vault: permission changes and revocation", async () => {
    const grants = vi.spyOn(HttpTransport, "listShared").mockResolvedValue([{ owner: "bob", vault: "default", perm: "read" } as any]);
    const { p, any } = await boot({ settings: { vaultOwner: "bob" } });
    expect(p.settings.vaultReadOnly).toBe(true);
    expect(p.getLogText()).toContain("is now read-only");
    expect(p.statusDisplay("idle").label).toBe("Synced (read-only)");
    grants.mockResolvedValue([{ owner: "bob", vault: "default", perm: "readWrite" } as any]);
    await p.reconnect(); await flush();
    expect(p.getLogText()).toContain("is now read-write");
    grants.mockResolvedValue([]);
    __notices.length = 0;
    await p.reconnect(); await flush();
    await p.reconnect(); await flush();
    expect(p.getLogText()).toContain("removed your access");
    expect(__notices.filter((n) => n.includes("removed your access"))).toHaveLength(1);
  });

  it("keeps the 'owner removed your access' reason on the status card after a revocation", async () => {
    const grants = vi.spyOn(HttpTransport, "listShared").mockResolvedValue([{ owner: "bob", vault: "default", perm: "read" } as any]);
    const { p } = await boot({ settings: { vaultOwner: "bob" } });
    grants.mockResolvedValue([]);
    await p.reconnect(); await flush();
    expect(p.getLastIssue()).toContain("The owner removed your access to bob/default");
  });

  it("redeems a share link: wrong server opens setup; own vault, shared vault and errors are told apart", async () => {
    const { p } = await boot({ settings: { serverUrl: "https://x" } });
    const redeem = vi.spyOn(HttpTransport, "redeemShareLink").mockResolvedValue({ owner: "u", vault: "v", perm: "read" } as any);
    const link = encodeShareLink({ server: "https://x", token: "t" });
    __notices.length = 0; __opened.length = 0;
    await p.startRedeem("nonsense");
    expect(__notices).toHaveLength(1);
    await p.startRedeem(encodeShareLink({ server: "https://elsewhere", token: "t" }));
    expect(__opened.at(-1)!.constructor.name).toBe("SetupWizardModal");
    await expect(p.redeemShareLink(encodeShareLink({ server: "https://elsewhere", token: "t" }))).rejects.toThrow();
    await p.startRedeem(link);
    expect(__notices.at(-1)).toContain("is your own vault");
    redeem.mockResolvedValue({ owner: "bob", vault: "v", perm: "read" } as any);
    await p.startRedeem(link);
    expect(__notices.at(-1)).toContain("bob/v (read-only)");
    redeem.mockResolvedValue({ owner: "bob", vault: "v", perm: "readWrite" } as any);
    await p.startRedeem(link);
    expect(__notices.at(-1)).toContain("read-write");
    redeem.mockRejectedValue(new Error("expired"));
    await p.startRedeem(link);
    expect(__notices.at(-1)).toContain("expired");
    redeem.mockRejectedValue("raw");
    await p.startRedeem(link);
    expect(__notices.at(-1)).toContain("raw");
  });
});

describe("status projection", () => {
  it("names every phase", async () => {
    const { p, any } = await boot();
    expect(p.statusDisplay("retrying").label).toBe("Reconnecting…");
    expect(p.statusDisplay("off").label).toBe("Not connected");
    expect(p.statusDisplay("connecting")).toEqual({ label: "Connecting…", detail: "" });
    expect(p.statusDisplay("idle").label).toBe("Synced (polling)");
    any.applyTransport("dial"); any.applyTransport("opened");
    expect(p.statusDisplay("idle").label).toBe("Fully synced");
    any.syncPending = 2;
    expect(p.syncProgressText()).toBe("2 pending");
    any.syncPending = 0;
    expect(p.syncProgressText()).toBe("");
    for (let i = 0; i < 5; i++) any.unsyncedEdits.set(`k${i}`, { at: Date.now() - i * 1000, onDisk: true, path: i ? `n${i}.md` : undefined });
    expect(p.statusDisplay("syncing").detail).toMatch(/^5 unsynced edits: .*…$/);
    any.unsyncedEdits.clear();
    expect(p.statusDisplay("syncing").detail).toBe("");
    any.unsyncedEdits.set("only", { at: Date.now(), onDisk: true });
    expect(p.statusDisplay("syncing").detail).toMatch(/^1 unsynced edit: only/);
  });

  it("reports busy state with the reason, and unsubscribes listeners", async () => {
    const { p, any } = await boot();
    expect(p.busyState().busy).toBe(false);
    const seen: number[] = [];
    const off = p.onBusyChange(() => seen.push(1));
    p.onBusyChange(() => { throw new Error("listener fault"); });
    const phase = vi.spyOn(any.engine, "phase").mockReturnValue("connecting");
    expect(p.busyState().reason).toBe("SelfSync is connecting");
    any.connectStage = "signing in";
    expect(p.busyState().reason).toBe("SelfSync is connecting — signing in");
    phase.mockReturnValue("syncing");
    expect(p.busyState().reason).toContain("checking your files");
    any.localWork = 1;
    expect(p.busyState().reason).toContain("latest edit");
    any.syncPending = 3;
    expect(p.busyState().reason).toContain("3 pending");
    any.renderLight();
    expect(seen.length).toBeGreaterThan(0);
    off();
    const n = seen.length;
    any.renderLight();
    expect(seen.length).toBe(n);
  });

  it.each([
    ["isIosApp", { isIosApp: true, isPhone: true }, "iPhone"],
    ["iPad", { isIosApp: true }, "iPad"],
    ["Android", { isAndroidApp: true }, "Android"],
    ["Mac", { isMacOS: true }, "Mac"],
    ["Windows", {}, "Windows"],
    ["Linux", { isWin: false, isLinux: true }, "Linux"],
  ])("names an unnamed device after its platform (%s)", async (_n, flags, expected) => {
    const { p } = await boot();
    vi.stubGlobal("navigator", { userAgent: "" });
    Object.assign(Platform, flags);
    expect(p.autoDeviceName()).toBe(expected);
  });

  it("prefers the UA-CH model, then the UA string, then the platform string", async () => {
    vi.stubGlobal("navigator", { userAgent: "", userAgentData: { getHighEntropyValues: async () => ({ model: "Pixel 9" }) } });
    const a = await boot();
    await flush();
    expect(a.p.autoDeviceName()).toBe("Pixel 9");
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Linux; Android 14; Nokia 3310)", userAgentData: { getHighEntropyValues: async () => { throw new Error("no"); } } });
    const b = await boot();
    expect(b.p.autoDeviceName()).toContain("Nokia");
    Platform.isWin = false;
    vi.stubGlobal("navigator", { userAgent: "", userAgentData: { getHighEntropyValues: async () => ({}) } });
    const c = await boot();
    expect(c.p.autoDeviceName()).toBe("device");
    vi.stubGlobal("navigator", { platform: "SunOS" });
    expect(c.p.autoDeviceName()).not.toBe("");
  });

  it("mints a device id without crypto.randomUUID", async () => {
    vi.stubGlobal("crypto", { getRandomValues: (b: Uint8Array) => b.fill(255), subtle: globalThis.crypto.subtle });
    const a = await boot();
    expect(a.p.deviceId()).toMatch(/^ffffffff-ffff-4fff-bfff-ffffffffffff$/);
    vi.stubGlobal("crypto", { subtle: globalThis.crypto?.subtle });
    const b = await boot();
    expect(b.p.deviceId()).toMatch(/^dev-/);
    vi.stubGlobal("crypto", { randomUUID: () => { throw new Error("no"); } });
    b.p.settings.deviceId = undefined;
    expect(b.p.deviceId()).toMatch(/^dev-/);
  });

  it("applies the per-platform size cap and reports a skip per policy", async () => {
    const { p, any } = await boot({ settings: { maxSyncMB: 500, sizeSkipNotice: "once" } });
    expect(any.maxSyncBytes()).toBe(500 * 1048576);
    p.settings.maxSyncMB = -1;
    expect(any.maxSyncBytes()).toBe(200 * 1048576);
    Platform.isMobile = true;
    expect(any.maxSyncBytes()).toBe(100 * 1048576);
    any.io.appendWrite = async () => {};
    p.settings.sizeSkipNotice = undefined as any;
    __notices.length = 0;
    any.deps().onSkip("big", 300 * 1048576);
    expect(__notices).toEqual([]);
    expect(p.getLogText()).toContain("100 MB sync limit (raise it in settings)");
  });
});

describe("connection lifecycle", () => {
  it("handles the realtime socket opening, failing, going stale and closing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { p, any, api } = await boot();
      const ws = api.sockets.at(-1)!;
      ws.fire("open");
      expect(p.realtimeConnected).toBe(true);
      ws.fire("message");
      ws.fire("error");
      expect(p.realtimeConnected).toBe(false);
      expect(p.getLogText()).toContain("polling fallback active");
      await p.reconnect(); await flush();
      const next = api.sockets.at(-1)!;
      expect(next).not.toBe(ws);
      ws.fire("open"); ws.fire("error"); ws.fire("close"); // superseded: ignored
      expect(ws.closed).toBe(true);
      next.fire("open");
      let tickFn: () => void = () => {};
      const real = (window as any).setInterval;
      (window as any).setInterval = (cb: () => void, ms: number) => { tickFn = cb; return real(cb, ms); };
      any.startWsLiveness(next);
      (window as any).setInterval = real;
      tickFn(); // fresh: nothing happens
      expect(p.realtimeConnected).toBe(true);
      vi.setSystemTime(Date.now() + 10 * 60 * 1000);
      tickFn();
      expect(p.getLogText()).toContain("treating as half-open");
    } finally { vi.useRealTimers(); }
  });

  it("falls back to polling without a socket, and re-dial then reports failure", async () => {
    const { p, any } = await boot({ preOnload: (pl) => { pl.api_.connectWs = () => null; } });
    expect(p.getLogText()).toContain("ws not available — polling fallback active");
    await expect(any.doRews()).rejects.toThrow("ws could not be opened");
    any.api = undefined;
    expect(any.spinUpWs()).toBeNull();
    await expect(any.reconcileAllOnce()).rejects.toThrow("not connected");
    await expect(any.reconcileAllBody()).rejects.toThrow("not connected");
  });

  it("a close after opening re-dials later; before opening it reconnects", async () => {
    const { any, api, p } = await boot();
    const ws = api.sockets.at(-1)!;
    const timers: Array<() => void> = [];
    const real = (window as any).setTimeout;
    ws.fire("open");
    (window as any).setTimeout = (cb: () => void) => { timers.push(cb); return 0; };
    ws.fire("close");
    (window as any).setTimeout = real;
    const before = api.sockets.length;
    timers.forEach((t) => t());
    await flush();
    expect(api.sockets.length).toBeGreaterThan(before);
    const sockets = api.sockets.length;
    api.sockets.at(-1)!.fire("close");
    await flush();
    expect(api.sockets.length).toBeGreaterThan(sockets);
    p.onunload();
    expect(any.spinUpWs()).toBeNull();
  });

  it("arms the recovery its class calls for, once", async () => {
    const { p, any } = await boot();
    const delays: number[] = [];
    const arm = (rec: any) => {
      any.reconnectTimer = undefined;
      const real = (window as any).setTimeout;
      (window as any).setTimeout = (_: unknown, ms: number) => { delays.push(ms); return 99; };
      any.scheduleRecovery(rec);
      any.scheduleRecovery(rec); // already armed
      (window as any).setTimeout = real;
    };
    arm({ kind: RecoveryKind.Backoff });
    arm({ kind: RecoveryKind.After, secs: 120 });
    arm({ kind: RecoveryKind.Slow, secs: 30 });
    arm({ kind: RecoveryKind.AwaitUser, reprobeSecs: 5 });
    any.reconnectTimer = undefined;
    expect(delays).toHaveLength(4);
    expect(delays[0]).toBeGreaterThanOrEqual(1500);
    expect(delays.slice(1)).toEqual([120_000, 30_000, 60_000]);
    expect(p.getLogText()).toContain("locked out — retrying in 2m");
  });

  it("releases a held light and reconnects on resume", async () => {
    const { p, any, api } = await boot({ settings: { configSync: { enabled: true } } });
    const before = api.sockets.length;
    any.notePathWork(true); any.engine.beginReconcile(); any.notePathWork(false);
    any.onResume();
    await flush();
    expect(api.sockets.length).toBe(before);
    p.onunload();
    any.onResume();
    expect(api.sockets.length).toBe(before);
  });

  it("scans config after a UI event and coalesces bursts", async () => {
    const { p, any, fire } = await boot({ settings: { configSync: { enabled: true, core: true } } });
    any.lastConfigScanAt = Date.now();
    fire("css-change"); fire("layout-change");
    await new Promise((r) => setTimeout(r, 15));
    expect(any.configScanTimer).toBeUndefined();
    any.lastConfigEventScanAt = 0;
    fire("css-change");
    await until(() => any.configScanTimer === undefined);
    expect(p.statusText()).toBe("idle");
  });

  it("logs a push the server refused once, and a history reset with the kept files", async () => {
    const { p, any, srv } = await boot({ seed: { "a.md": "x" } });
    srv.historyFloor = 5;
    any.noteHistory(1, 5, []);
    any.noteHistory(1, 9, Array.from({ length: 60 }, (_, i) => `k${i}`));
    expect(p.getLogText()).toContain("…(+10 more)");
    any.noteHistory(0, 9, ["a"]);
    expect(__notices.at(-1)).toContain("deletion history was reset");
    expect(any.historyResetDetected(0, undefined)).toBe(false);
  });
});
