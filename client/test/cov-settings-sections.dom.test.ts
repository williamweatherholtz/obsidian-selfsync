// @vitest-environment happy-dom
// Settings tab: composed vaults, Advanced, timestamp changes and the plugin checklist.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("../src/confirm", () => ({ confirmModal: vi.fn(), promptModal: vi.fn() }));
vi.mock("../src/pushpreviewmodal", () => ({ pushPreviewModal: vi.fn() }));
import { Platform } from "obsidian";
import { SelfSyncSettingTab } from "../src/settings";
import { confirmModal, promptModal } from "../src/confirm";
import { pushPreviewModal } from "../src/pushpreviewmodal";
import { MountEditModal } from "../src/mountsettings";
import { RecipeImportModal } from "../src/recipeui";
import { DEFAULT_IGNORED_TIMESTAMP_KEYS } from "../src/frontmatter";
import { resetStub, opened, notices, choose } from "./cov-settings-helpers";
import { fakePlugin, makeApp, buttonByText, rowByName, toggleByName, flipToggle, inputByPlaceholder, typeInto, flush } from "./ui-dom-harness";

const cm = vi.mocked(confirmModal);
const prompt = vi.mocked(promptModal);
const preview = vi.mocked(pushPreviewModal);
let clip: { writeText: ReturnType<typeof vi.fn> } | undefined;
beforeEach(() => {
  resetStub(); cm.mockReset(); cm.mockResolvedValue(true); prompt.mockReset(); preview.mockReset(); preview.mockResolvedValue(true);
  clip = { writeText: vi.fn(async () => {}) };
  Object.defineProperty(navigator, "clipboard", { configurable: true, get: () => clip });
});
afterEach(() => { Platform.isMobile = false; });

function render(over: any = {}, prep?: (p: any) => void) {
  const p: any = fakePlugin(over);
  prep?.(p);
  const tab: any = new SelfSyncSettingTab(p.app, p);
  tab.display();
  return { p, tab, c: tab.containerEl as HTMLElement, text: () => tab.containerEl.textContent as string };
}
const control = (t: any, row: string, sel: string) => rowByName(t.c, row).querySelector(sel);
const heading = (t: any, title: string) =>
  [...t.c.querySelectorAll(".setting-group-heading")].find((h: any) => h.textContent.startsWith(title)) as HTMLElement;
const listOf = (t: any, title: string) => heading(t, title).parentElement!.querySelector(".setting-group-list") as HTMLElement;
const aria = (root: any, label: string) => root.querySelector(`[aria-label="${label}"]`) as HTMLButtonElement | null;

describe("collapsible sections", () => {
  it("toggles by chevron or heading and remembers the state across renders", () => {
    const t = render();
    const chevron = () => heading(t, "Advanced").querySelector("button")!;
    expect(listOf(t, "Advanced").style.display).toBe("none");
    chevron().click();
    expect(listOf(t, "Advanced").style.display).toBe("");
    expect(chevron().getAttribute("data-icon")).toBe("chevron-down");
    t.tab.display();
    expect(listOf(t, "Advanced").style.display).toBe("");
    heading(t, "Advanced").click();
    expect(listOf(t, "Advanced").style.display).toBe("none");
    for (const title of ["Timestamp changes", "Composed vaults"]) {
      heading(t, title).click();
      t.tab.display();
      expect(listOf(t, title).style.display).toBe("");
    }
  });
});

const mount = (over: any = {}) => ({ source: { owner: "", vaultId: "asi", sourcePath: "" }, mountPoint: "M", direction: "pull", ...over });
const keyOf = (m: any) => JSON.stringify([m.source.owner, m.source.vaultId, m.source.sourcePath, m.mountPoint]);
const mounts = (list: any[], over: any = {}, settings: any = {}) =>
  render({ settings: { mounts: list, ...settings }, mountStates: () => Object.fromEntries(list.map((m) => [keyOf(m), "live"])), ...over });

describe("composed vaults", () => {
  it("fetches grants once when a shared mount first appears after a render without one", async () => {
    const listSharedVaults = vi.fn(async () => [{ owner: "bo", vault: "v", perm: "readWrite" }]);
    const t = mounts([mount()], { listSharedVaults });
    await flush();
    expect(listSharedVaults).not.toHaveBeenCalled();
    const shared = mount({ mountPoint: "S", source: { owner: "bo", vaultId: "v", sourcePath: "" } });
    t.p.settings.mounts = [shared];
    t.p.activeMounts = () => [shared];
    t.tab.display(); await flush();
    expect(aria(t.c, "Switch to Sync (two-way)")).toBeTruthy();
    t.tab.display(); await flush();
    expect(listSharedVaults).toHaveBeenCalledTimes(1);
  });
  it("does not claim a recipe was copied when there is no clipboard", async () => {
    clip = undefined;
    const t = mounts([mount()]);
    buttonByText(t.c, "Copy recipe").click(); await flush();
    expect(notices).toEqual(["SelfSync: couldn't copy the composition recipe to the clipboard"]);
  });

  it("opens the add and import dialogs, which re-render when done", () => {
    const t = mounts([]);
    buttonByText(t.c, "Add a mount").click();
    expect(opened.at(-1)).toBeInstanceOf(MountEditModal);
    t.p.settings.mounts = [mount()];
    opened.at(-1).onDone();
    expect(t.text()).toContain("asi (whole vault)");
    buttonByText(t.c, "Import recipe").click();
    expect(opened.at(-1)).toBeInstanceOf(RecipeImportModal);
    t.p.settings.mounts = [];
    opened.at(-1).onDone();
    expect(t.text()).toContain("No mounts yet");
  });

  it("names the primary-vault reason for an inactive mount", () => {
    const t = mounts([mount({ source: { owner: "", vaultId: "notes", sourcePath: "" } }), mount({ mountPoint: "N" })], { activeMounts: () => [] }, { vaultOwner: undefined });
    expect(t.text()).toContain("inactive — its source is your current primary vault");
    expect(t.text()).toContain("2 of 2 mounts inactive");
  });

  it("shows waiting vs not-started for a detached mount", () => {
    expect(mounts([mount()], { mountStates: () => ({}) }).text()).toContain("waiting to connect");
    expect(mounts([mount()], { mountStates: () => ({}), realtimeConnected: true }).text()).toContain("Not started");
  });

  it("switching pull to sync needs confirmation", async () => {
    cm.mockResolvedValueOnce(false);
    const t = mounts([mount()]);
    aria(t.c, "Switch to Sync (two-way)")!.click(); await flush();
    expect(t.p.updateMountDirection).not.toHaveBeenCalled();
    aria(t.c, "Switch to Sync (two-way)")!.click(); await flush();
    expect(t.p.updateMountDirection).toHaveBeenCalledWith(t.p.settings.mounts[0], "sync");
  });

  it("switching sync to pull is immediate", async () => {
    const t = mounts([mount({ direction: "sync" })]);
    expect(t.text()).toContain("Sync · two-way");
    expect(aria(t.c, "Switch to Pull (read-only)")!.getAttribute("data-icon")).toBe("lock");
    aria(t.c, "Switch to Pull (read-only)")!.click(); await flush();
    expect(cm).not.toHaveBeenCalled();
    expect(t.p.updateMountDirection).toHaveBeenCalledWith(t.p.settings.mounts[0], "pull");
  });

  it.each([
    ["remove", "removeMount", "live"],
    ["reinstate", "reinstateMount", "localGone"],
  ])("%s acts only when confirmed", async (what, method, state) => {
    cm.mockResolvedValueOnce(false);
    const m = mount();
    const t = mounts([m], { mountStates: () => ({ [keyOf(m)]: state }) });
    const btn = () => (what === "reinstate" ? buttonByText(t.c, "Reinstate") : aria(t.c, "Remove this mount"));
    btn().click(); await flush();
    expect(t.p[method]).not.toHaveBeenCalled();
    btn().click(); await flush();
    expect(t.p[method]).toHaveBeenCalledWith(t.p.settings.mounts[0]);
  });

  it.each([
    [null, 0, []],
    ["", 1, ["SelfSync: kept 1 edit and restored the source."]],
    ["Mine", 2, ["SelfSync: kept 2 edits and restored the source."]],
  ])("keeping read-only edits into %s", async (folder, n, expected) => {
    prompt.mockResolvedValue(folder as any);
    const t = mounts([mount()], { roMountEditsFor: () => ["a.md"], keepRoMountEdits: vi.fn(async () => n) });
    expect(t.text()).toContain("1 read-only edit in M won't sync back");
    buttonByText(t.c, "Keep my edits in a folder").click(); await flush();
    expect(notices).toEqual(expected);
    if (folder !== null) expect(t.p.keepRoMountEdits).toHaveBeenCalledWith(t.p.settings.mounts[0], folder || "Read-only edits");
    else expect(t.p.keepRoMountEdits).not.toHaveBeenCalled();
  });

  it.each([[new Error("offline"), "offline"], ["raw", "raw"]])("keeps shared sources fixed when grants cannot load (%s)", async (err, text) => {
    const t = mounts([mount({ source: { owner: "bo", vaultId: "v", sourcePath: "" } })], { listSharedVaults: vi.fn(async () => { throw err; }) });
    await flush();
    expect(aria(t.c, "Switch to Sync (two-way)")).toBeNull();
    expect(t.p.fileLog.warn).toHaveBeenCalledWith(`loadSharedWritable failed: ${text}`);
  });

  it("does not re-render when no shared source is writable, and works without a log", async () => {
    const t = mounts([mount({ source: { owner: "bo", vaultId: "v", sourcePath: "" } })], { fileLog: undefined });
    const row = t.c.querySelector(".selfsync-section-mounts")!.firstChild;
    await flush();
    expect(t.c.querySelector(".selfsync-section-mounts")!.firstChild).toBe(row);
  });

  const copy = async (t: any) => { buttonByText(t.c, "Copy recipe").click(); await flush(); };

  it("copies an own-only recipe without asking, noting skipped mounts", async () => {
    const a = mount(), b = mount({ mountPoint: "N" });
    const t = mounts([a, b], { activeMounts: () => [a] });
    await copy(t);
    expect(cm).not.toHaveBeenCalled();
    expect(clip!.writeText).toHaveBeenCalledTimes(1);
    expect(notices[0]).toContain("1 inactive mount(s) not included");
  });

  it("asks before embedding other people's vault names", async () => {
    cm.mockResolvedValueOnce(false);
    const t = mounts([mount({ source: { owner: "bo", vaultId: "v", sourcePath: "S" } }), mount({ mountPoint: "N", source: { owner: "cy", vaultId: "w", sourcePath: "" } })]);
    await copy(t);
    expect(clip!.writeText).not.toHaveBeenCalled();
    expect(cm.mock.calls[0][1].body).toContain("• bo/v/S\n• cy/w");
    await copy(t);
    expect(clip!.writeText).toHaveBeenCalled();
    expect(notices[0]).not.toContain("inactive");
  });

  it("reports a clipboard refusal", async () => {
    clip!.writeText.mockRejectedValue(new Error("denied"));
    const t = mounts([mount()]);
    await copy(t);
    expect(notices).toEqual(["SelfSync: couldn't copy the composition recipe to the clipboard"]);
  });

  it("offers a recipe for active mounts even if the settings list is absent", async () => {
    const t = render({ activeMounts: () => [mount()] });
    await copy(t);
    expect(notices[0]).toContain("composition recipe copied");
    expect(notices[0]).not.toContain("inactive");
  });
});

describe("Advanced", () => {
  it("applies the editor status and store-password toggles", async () => {
    const t = render({ settings: { password: "pw", storePassword: true } });
    flipToggle(toggleByName(t.c, "Show sync status in the editor"));
    expect(t.p.setEditorStatus).toHaveBeenCalledWith(true);
    flipToggle(toggleByName(t.c, "Store password on this device")); await flush();
    expect([t.p.settings.storePassword, t.p.settings.password]).toEqual([false, ""]);
    t.p.settings.password = "new";
    flipToggle(toggleByName(t.c, "Store password on this device")); await flush();
    expect([t.p.settings.storePassword, t.p.settings.password]).toEqual([true, "new"]);
  });

  it("describes the mobile size cap", () => {
    Platform.isMobile = true;
    expect(render().text()).toContain("limited to 100 MB here");
  });

  it("stores only a positive size and reverts an invalid one on blur", () => {
    const t = render({ settings: { maxSyncMB: 200 } });
    const i = control(t, "Max file size to sync (MB)", "input");
    typeInto(i, "0");
    typeInto(i, "abc");
    expect(t.p.settings.maxSyncMB).toBe(200);
    i.dispatchEvent(new Event("blur"));
    expect([i.value, notices.length]).toEqual(["200", 1]);
    typeInto(i, "300.7");
    i.dispatchEvent(new Event("blur"));
    expect([t.p.settings.maxSyncMB, notices.length]).toEqual([300, 1]);
    typeInto(i, "-1"); i.dispatchEvent(new Event("blur"));
    expect(i.value).toBe("300");
  });

  it("changes the deletion strategy and validates the threshold", async () => {
    const t = render({ settings: { bulkDeleteStrategy: "count", bulkDeleteThreshold: 10 } });
    const sel = () => control(t, "Confirm large incoming deletions", "select");
    const i = control(t, "…more than this many files", "input");
    typeInto(i, "x"); typeInto(i, "0");
    expect(t.p.settings.bulkDeleteThreshold).toBe(10);
    i.dispatchEvent(new Event("blur"));
    expect([i.value, notices.length]).toEqual(["10", 1]);
    typeInto(i, "-2"); i.dispatchEvent(new Event("blur"));
    expect(notices.length).toBe(2);
    typeInto(i, "25"); i.dispatchEvent(new Event("blur"));
    expect([t.p.settings.bulkDeleteThreshold, notices.length]).toEqual([25, 2]);
    choose(sel(), "percent"); await flush();
    expect(rowByName(t.c, "…more than this % of files")).toBeTruthy();
    choose(sel(), "off"); await flush();
    expect(rowByName(t.c, "…more than this % of files")).toBeUndefined();
    choose(sel(), "count"); await flush();
    expect(t.p.settings.bulkDeleteStrategy).toBe("count");
  });

  it("describes detected sync tools and requests a full pass on change", async () => {
    const t = render({ foreignToolsDescription: () => "Syncthing detected" });
    expect(t.text()).toContain("Syncthing detected. Their conflict copies");
    flipToggle(toggleByName(t.c, "Leave other sync tools' files alone")); await flush();
    expect(t.p.settings.skipForeignArtefacts).toBe(true);
    expect(t.p.requestFullReconcile).toHaveBeenCalled();
  });

  it("trims the device name, and stores the log level and size-notice choices", async () => {
    const t = render({ log: vi.fn() });
    typeInto(control(t, "Device name", "input"), "  Laptop ");
    expect(t.p.settings.deviceName).toBe("Laptop");
    expect(control(t, "Tell me when a file is too large to sync", "select").value).toBe("never");
    expect(control(t, "Debug log file", "select").value).toBe("info");
    choose(control(t, "Tell me when a file is too large to sync", "select"), "once");
    choose(control(t, "Debug log file", "select"), "trace");
    await flush();
    expect([t.p.settings.sizeSkipNotice, t.p.settings.logLevel]).toEqual(["once", "trace"]);
    expect(t.p.log).toHaveBeenCalledWith("debug log level set to trace");
    t.tab.display();
    expect(control(t, "Debug log file", "select").value).toBe("trace");
    expect(control(t, "Tell me when a file is too large to sync", "select").value).toBe("once");
  });

  it("opens the sync log and copies debug info with only the host", async () => {
    const t = render({ getLogText: () => "line1" });
    buttonByText(t.c, "Show sync log").click();
    expect(t.p.showLog).toHaveBeenCalled();
    buttonByText(t.c, "Copy debug info").click(); await flush();
    expect(clip!.writeText).toHaveBeenCalledWith("phase: idle\nserver: sync.example\nvault: notes\nconfigSync: on\n--- recent log ---\nline1");
    expect(notices).toEqual(["SelfSync: debug info copied"]);
  });

  it("keeps a raw server string, and reports a refused or absent clipboard", async () => {
    clip!.writeText.mockRejectedValue(new Error("no"));
    const t = render({ settings: { serverUrl: "not a url", configSync: { enabled: false, pluginAllow: [] } } });
    buttonByText(t.c, "Copy debug info").click(); await flush();
    expect(clip!.writeText.mock.calls[0][0]).toContain("server: not a url\nvault: notes\nconfigSync: off");
    expect(notices).toEqual(["SelfSync: copy failed — open the sync log instead"]);
    clip = undefined;
    buttonByText(t.c, "Copy debug info").click(); await flush();
    expect(notices).toEqual(Array(2).fill("SelfSync: copy failed — open the sync log instead"));
  });

  it.each(["refused", "absent"])("reports a digest that could not be copied (clipboard %s)", async (how) => {
    if (how === "absent") clip = undefined; else clip!.writeText.mockRejectedValue(new Error("no"));
    const t = render(); await flush();
    buttonByText(t.c, "Copy digest").click(); await flush();
    expect(notices).toEqual(["SelfSync: couldn't copy the build digest to the clipboard"]);
  });

  it("shows and copies the build digest", async () => {
    const t = render(); await flush();
    expect(t.text()).toContain("main.js sha256 0123456789abcdef…");
    buttonByText(t.c, "Copy digest").click(); await flush();
    expect(clip!.writeText.mock.calls[0][0]).toMatch(/^1\.30\.17 main\.js sha256 [0-9a-f]{64}$/);
    expect(notices).toEqual(["SelfSync: build digest copied"]);
  });

  it("says when the digest is unavailable", async () => {
    const t = render({ buildDigest: vi.fn(async () => null) }); await flush();
    expect(t.text()).toContain("main.js sha256 unavailable");
    buttonByText(t.c, "Copy digest").click(); await flush();
    expect(notices).toEqual(["SelfSync: build digest unavailable on this device"]);
    expect(clip!.writeText).not.toHaveBeenCalled();
  });
});

describe("timestamp changes", () => {
  const ts = (extra: any = {}) =>
    render({ settings: { ignoreTimestampChanges: true, ignoredTimestampKeys: ["a"], excludedFolders: [], ...extra }, setExcludedFolders: vi.fn(async () => {}), getAllFolders: () => ["Work", "Notes"] });

  it("hides the lists when off", () => {
    expect(ts({ ignoreTimestampChanges: false }).text()).not.toContain("Ignored date fields");
  });

  it("offers Restore defaults only after drift", async () => {
    const same = ts({ ignoredTimestampKeys: [...DEFAULT_IGNORED_TIMESTAMP_KEYS].reverse().map((k) => k.toUpperCase()) });
    expect(buttonByText(same.c, "Restore defaults")).toBeUndefined();
    const swapped = ts({ ignoredTimestampKeys: DEFAULT_IGNORED_TIMESTAMP_KEYS.map((k, i) => (i ? k : "other")) });
    buttonByText(swapped.c, "Restore defaults").click(); await flush();
    expect(swapped.p.settings.ignoredTimestampKeys).toEqual([...DEFAULT_IGNORED_TIMESTAMP_KEYS]);
    expect(buttonByText(swapped.c, "Restore defaults")).toBeUndefined();
  });

  it("ignores a blank folder", async () => {
    const t = ts();
    typeInto(inputByPlaceholder(t.c, "Folder to exclude"), "   ");
    buttonByText(t.c, "Add folder").click(); await flush();
    expect(t.p.setExcludedFolders).not.toHaveBeenCalled();
  });
});

describe("plugin checklist", () => {
  const cs = (over: any = {}) => ({ enabled: true, core: true, hotkeys: true, appearance: true, snippets: true, community: true, pluginAllow: [] as string[], ...over });
  const manifests = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { id, name: id.toUpperCase() }]));
  function plugins(o: { installed?: string[]; server?: string[]; allow?: string[]; settings?: any; over?: any } = {}) {
    return render({
      settings: { configSync: cs({ pluginAllow: o.allow ?? [] }), ...o.settings },
      getServerPluginIds: vi.fn(() => o.server ?? []),
      getPluginDisplayName: () => undefined,
      ...o.over,
    }, (p) => { p.app.plugins.manifests = manifests(...(o.installed ?? [])); });
  }

  it("says it is still checking when nothing is known", () => {
    expect(plugins({ installed: ["obsidian-selfsync"] }).text()).toContain("Checking the server for plugins…");
  });

  it("copes with an app that exposes no plugin registry", () => {
    const t = render({ settings: { configSync: cs() }, app: { ...makeApp(), plugins: undefined } });
    expect(t.text()).toContain("Checking the server for plugins…");
  });

  it("describes each row and reminds about a restart", () => {
    const t = plugins({ installed: ["here", "both"], server: ["both", "cloud", "obsidian-selfsync"], allow: ["cloud", "both"] });
    const desc = (n: string) => rowByName(t.c, n).querySelector(".setting-item-description").textContent;
    expect(desc("HERE")).toBe("here only — uploads to the server on next sync");
    expect(desc("cloud")).toBe("downloads from the sync (not installed here yet)");
    expect(desc("BOTH")).toBe("");
    expect(t.text()).toContain("1 plugin not active yet");
    expect(t.text()).toContain("2 of 3 synced.");
    expect(t.text()).toContain("Greyed Push/Pull = already in sync.");
    expect(rowByName(t.c, "obsidian-selfsync")).toBeUndefined();
  });

  it("pluralizes the restart reminder", () => {
    expect(plugins({ server: ["x", "y"], allow: ["x", "y"] }).text()).toContain("2 plugins not active yet");
  });

  it("offers install-all for available plugins", async () => {
    const installAll = vi.fn(async () => {});
    const t = plugins({ server: ["cloud"], over: { installAllServerPlugins: installAll, getPluginDisplayName: () => "Cloudy" } });
    expect(t.text()).toContain("1 available from the sync (not adopted here)");
    expect(t.text()).toContain("Available from the sync (not adopted)");
    expect(rowByName(t.c, "Cloudy").textContent).toContain("installs here on next sync");
    buttonByText(t.c, "Install all from the sync").click(); await flush();
    expect(installAll).toHaveBeenCalled();
  });

  it("flags peer plugins as awaiting approval", () => {
    const t = plugins({ server: ["peer"], over: { getPendingPeerPlugins: () => [{ id: "peer", author: "bo" }] } });
    expect(t.text()).toContain("Awaiting your approval");
    expect(t.text()).toContain("added by bo — approve");
  });

  it("runs the autopilot when on and after switching it on", async () => {
    const t = plugins({ installed: ["a"], settings: { autoSyncNewPlugins: false } });
    flipToggle(toggleByName(t.c, "Auto-sync new plugins")); await flush();
    expect(t.p.settings.autoSyncNewPlugins).toBe(true);
    expect(toggleByName(t.c, "Auto-sync new plugins").checked).toBe(true);
    expect(t.p.runPluginAutopilot).toHaveBeenCalled();
    t.p.runPluginAutopilot.mockClear();
    flipToggle(toggleByName(t.c, "Auto-sync new plugins")); await flush();
    expect(t.p.runPluginAutopilot).not.toHaveBeenCalled();
  });

  it("ticking a row adopts the plugin", async () => {
    const t = plugins({ installed: ["a"] });
    flipToggle(toggleByName(t.c, "A")); await flush();
    expect(t.p.settings.configSync.pluginAllow).toEqual(["a"]);
    expect(toggleByName(t.c, "A").checked).toBe(true);
  });

  it("a read-only vault is download-only with no push/pull", () => {
    const t = plugins({ installed: ["a"], allow: ["a"], settings: { vaultOwner: "bo", vaultReadOnly: true } });
    expect(t.text()).toContain("download only (read-only vault)");
    expect(t.text()).not.toContain("Greyed Push/Pull");
    expect(aria(t.c, "Push this device's copy to the server")).toBeNull();
  });

  const one = (over: any = {}) => plugins({ installed: ["a"], allow: ["a"], over });
  const push = (t: any) => (aria(t.c, "Push this device's copy to the server") ?? aria(t.c, "Already in sync — nothing to push"))!;
  const pull = (t: any) => (aria(t.c, "Pull the server's copy to this device") ?? aria(t.c, "Already in sync — nothing to pull"))!;

  it("pushes or pulls after the preview is accepted", async () => {
    const t = one(); await flush();
    push(t).click(); await flush();
    expect(t.p.pushPlugin).toHaveBeenCalledWith("a");
    pull(t).click(); await flush();
    expect(t.p.pullPlugin).toHaveBeenCalledWith("a");
  });

  it("does nothing when the preview is unavailable or declined", async () => {
    const t = one({ pluginPushPullPreview: vi.fn(async () => null) }); await flush();
    push(t).click(); await flush();
    expect(preview).not.toHaveBeenCalled();
    t.p.pluginPushPullPreview.mockResolvedValue({ direction: "push" });
    preview.mockResolvedValue(false);
    push(t).click(); await flush();
    expect(preview).toHaveBeenCalled();
    expect(t.p.pushPlugin).not.toHaveBeenCalled();
  });

  it("greys a converged plugin, makes it inert, and reuses the answer on re-render", async () => {
    const t = one({ pluginSyncClean: vi.fn(async () => true) }); await flush();
    const check = () => {
      expect(push(t).getAttribute("aria-label")).toBe("Already in sync — nothing to push");
      expect(pull(t).getAttribute("aria-label")).toBe("Already in sync — nothing to pull");
      expect([push(t).style.pointerEvents, pull(t).style.pointerEvents]).toEqual(["none", "none"]);
    };
    check();
    push(t).click(); await flush();
    expect(t.p.pluginPushPullPreview).not.toHaveBeenCalled();
    t.tab.display();
    check(); // applied synchronously from the cache
    expect(t.p.pluginSyncClean).toHaveBeenCalledTimes(1);
  });

  it("a re-render attaches to the walk already running", async () => {
    let finish!: (v: boolean) => void;
    const t = one({ pluginSyncClean: vi.fn(() => new Promise<boolean>((r) => { finish = r; })) });
    await flush();
    t.tab.display();
    finish(true); await flush();
    expect(t.p.pluginSyncClean).toHaveBeenCalledTimes(1);
    expect(push(t).style.pointerEvents).toBe("none");
  });

  it("a failed walk leaves the buttons live and does not block the next one", async () => {
    const clean = vi.fn(async (id: string) => { if (id === "a") throw new Error("fs"); return true; });
    const t = plugins({ installed: ["a", "b"], allow: ["a", "b"], over: { pluginSyncClean: clean } });
    t.tab.display(); // attaches to the in-flight (failing) walk
    await flush();
    const row = (n: string) => rowByName(t.c, n);
    expect(aria(row("A"), "Push this device's copy to the server")!.style.pointerEvents).toBe("");
    expect(aria(row("B"), "Already in sync — nothing to push")!.style.pointerEvents).toBe("none");
  });

  it("a long list starts collapsed without walking, and walks once expanded", async () => {
    const ids = Array.from({ length: 9 }, (_, i) => "p" + i);
    const t = plugins({ installed: ids, allow: ids }); await flush();
    expect(listOf(t, "9 synced").style.display).toBe("none");
    expect(t.p.pluginSyncClean).not.toHaveBeenCalled();
    heading(t, "9 synced").click(); await flush();
    expect(listOf(t, "9 synced").style.display).toBe("");
    await flush(); await flush();
    expect(t.p.pluginSyncClean).toHaveBeenCalledTimes(9);
    heading(t, "9 synced").click(); await flush();
    expect(listOf(t, "9 synced").style.display).toBe("none");
  });
});
