// @vitest-environment happy-dom
// Settings tab: status card, connection card, config sync, conflicts, and event-driven refresh.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("../src/confirm", () => ({ confirmModal: vi.fn(), promptModal: vi.fn() }));
vi.mock("../src/pushpreviewmodal", () => ({ pushPreviewModal: vi.fn(async () => true) }));
import { SelfSyncSettingTab } from "../src/settings";
import { confirmModal } from "../src/confirm";
import { FailureKind } from "../src/connstate";
import { SwitchVaultModal } from "../src/vaultswitch";
import { ChangePasswordModal, ShareManageModal } from "../src/accountui";
import { DeviceLinkModal } from "../src/devicelink";
import { ConfigDirectionModal } from "../src/configdir";
import { resetStub, opened, notices, openLast, press, choose } from "./cov-settings-helpers";
import { fakePlugin, buttonByText, rowByName, toggleByName, flipToggle, flush } from "./ui-dom-harness";

const cm = vi.mocked(confirmModal);
beforeEach(() => { resetStub(); cm.mockReset(); cm.mockResolvedValue(true); });
afterEach(() => { vi.useRealTimers(); });

function render(over: any = {}) {
  const p: any = fakePlugin(over);
  const tab: any = new SelfSyncSettingTab(p.app, p);
  tab.display();
  return { p, tab, c: tab.containerEl as HTMLElement, text: () => tab.containerEl.textContent as string };
}
const dot = (c: HTMLElement) => c.querySelector(".selfsync-dot")!.getAttribute("style");

describe("status card", () => {
  it.each(["serverUrl", "username", "vaultId"])("an install without %s shows only setup and redeem", async (k) => {
    const openRedeem = vi.fn();
    const t = render({ settings: { [k]: "" }, openRedeem });
    expect(t.text()).toContain("Not set up");
    expect(t.text()).not.toContain("Connection");
    buttonByText(t.c, "Set up SelfSync").click();
    buttonByText(t.c, "Redeem a share link").click();
    expect(t.p.openSetup).toHaveBeenCalled();
    expect(openRedeem).toHaveBeenCalled();
  });

  it.each([
    [0, "Last synced —"],
    [Date.now() - 1000, "Last synced just now"],
    [Date.now() - 5 * 60000, "Last synced 5m ago"],
  ])("renders the age of the last sync (%#)", (lastSyncedAt, expected) => {
    expect(render({ settings: { lastSyncedAt } }).text()).toContain(expected);
  });

  it("renders a clock time for an old sync", () => {
    const at = Date.now() - 3 * 3600_000;
    expect(render({ settings: { lastSyncedAt: at } }).text()).toContain(`Last synced ${new Date(at).toLocaleTimeString()}`);
  });

  it("shows detail and the issue only when not idle", () => {
    const down = render({ statusText: () => "offline", getLastIssue: () => "server unreachable", statusDisplay: () => ({ label: "Offline", detail: "3 pending" }) });
    expect(down.text()).toContain("Offline 3 pending");
    expect(down.text()).toContain("· server unreachable");
    expect(render({ getLastIssue: () => "stale issue" }).text()).not.toContain("stale issue");
  });

  it.each([
    ["error", "a mount failed (r)"],
    ["review", "a mount needs review (r)"],
  ])("names a %s mount problem", (health, text) => {
    expect(render({ mountStatusSummary: () => ({ health, reason: "r" }) }).text()).toContain(text);
  });

  it("repaints only the status row on a status tick", () => {
    let phase = "idle";
    const t = render({ statusText: () => phase });
    expect(t.text()).toContain("Fully synced");
    const connection = t.c.querySelector(".selfsync-section-connection")!.firstChild;
    const before = dot(t.c);
    phase = "retrying";
    t.p.statusListener();
    expect(t.text()).toContain("Not connected");
    expect(buttonByText(t.c, "Reconnect")).toBeTruthy();
    expect(t.c.querySelectorAll(".selfsync-status-hero").length).toBe(1);
    expect(t.c.querySelector(".selfsync-section-connection")!.firstChild).toBe(connection);
    expect(dot(t.c)).toBe(before); // the dot follows lightPhase, not the label phase
  });

  const blocked = (reason: any, over: any = {}, settings: any = {}) =>
    render({ statusText: () => "blocked", blockReason: () => reason, settings, ...over });

  it.each(["retrying", "blocked", "lockedOut"])("offers Reconnect while %s", (phase) => {
    const t = render({ statusText: () => phase });
    buttonByText(t.c, "Reconnect").click();
    expect(t.p.reconnect).toHaveBeenCalled();
  });

  it("offers Join when enrolment is required", () => {
    const t = blocked(FailureKind.E2eeJoinRequired);
    buttonByText(t.c, "Join").click();
    expect(t.p.openJoinFromCard).toHaveBeenCalled();
  });

  it("offers no action for a link mismatch", () => {
    const t = blocked(FailureKind.E2eeLinkMismatch);
    expect(t.text()).toContain("ask the owner for a current link");
    expect(buttonByText(t.c, "Join")).toBeUndefined();
  });

  it("offers Re-enrol, with the owner hint only for a grantee", () => {
    const own = blocked(FailureKind.E2eeKeyringChanged);
    expect(own.text()).not.toContain("or ask the owner");
    buttonByText(own.c, "Re-enrol").click();
    expect(own.p.reenrol).toHaveBeenCalled();
    expect(blocked(FailureKind.E2eeKeyringChanged, {}, { vaultOwner: "bo" }).text()).toContain("or ask the owner");
  });

  it("gives an owner both keyring-missing exits and a grantee neither", async () => {
    const t = blocked(FailureKind.E2eeKeyringMissing);
    buttonByText(t.c, "Re-create encrypted").click();
    expect(t.p.recreateVault).toHaveBeenCalledWith(true);
    const hero = t.c.querySelector(".selfsync-status-hero")!;
    ([...hero.querySelectorAll("button")].find((b) => b.textContent === "Delete on server") as HTMLButtonElement).click();
    await flush();
    expect(t.p.deleteVaultOnServer).toHaveBeenCalled();
    const g = blocked(FailureKind.E2eeKeyringMissing, {}, { vaultOwner: "bo" });
    expect(g.text()).toContain("· ask the owner");
    expect(buttonByText(g.c, "Re-create encrypted")).toBeUndefined();
  });

  it("offers re-creating a vanished vault", () => {
    const t = blocked(null, { isVaultGone: () => true });
    buttonByText(t.c, "Re-create vault from this device").click();
    expect(t.p.recreateVault).toHaveBeenCalledWith();
  });
});

describe("connection card", () => {
  it("shows a shared read-only encrypted vault without owner actions", () => {
    const t = render({ settings: { vaultOwner: "bo", vaultReadOnly: true }, e2eePin: () => ({ e2eeVaultId: "i", vk: "k" }) });
    expect(t.text()).toContain("bo/notes · read-only · end-to-end encrypted");
    expect(buttonByText(t.c, "Share")).toBeUndefined();
    expect(rowByName(t.c, "Delete this vault on the server")).toBeUndefined();
  });

  it("shows a writable share without the read-only tag", () => {
    const t = render({ settings: { vaultOwner: "bo" } });
    expect(rowByName(t.c, "Vault").querySelector(".setting-item-description").textContent).toBe("bo/notes");
  });

  it("opens the account, share, switch, setup and device-link dialogs", () => {
    const t = render();
    buttonByText(t.c, "Change password").click();
    expect(opened.at(-1)).toBeInstanceOf(ChangePasswordModal);
    buttonByText(t.c, "Share").click();
    expect(opened.at(-1)).toBeInstanceOf(ShareManageModal);
    buttonByText(t.c, "Switch").click();
    expect(opened.at(-1)).toBeInstanceOf(SwitchVaultModal);
    buttonByText(t.c, "Create link").click();
    expect(opened.at(-1)).toBeInstanceOf(DeviceLinkModal);
    buttonByText(t.c, "Setup").click();
    expect(t.p.openSetup).toHaveBeenCalled();
  });

  it("disconnects and re-renders", async () => {
    const t = render();
    t.p.settings.username = "";
    buttonByText(t.c, "Disconnect").click();
    await flush();
    expect(t.p.disconnect).toHaveBeenCalled();
    expect(t.text()).toContain("Not set up");
  });

  it("signs out only after confirmation", async () => {
    cm.mockResolvedValueOnce(false);
    const t = render();
    buttonByText(t.c, "Sign out").click(); await flush();
    expect(t.p.signOut).not.toHaveBeenCalled();
    buttonByText(t.c, "Sign out").click(); await flush();
    expect(t.p.signOut).toHaveBeenCalled();
  });

  const del = async (t: any) => { rowByName(t.c, "Delete this vault on the server").querySelector("button").click(); await flush(); };

  it("does not delete when declined", async () => {
    cm.mockResolvedValue(false);
    const t = render(); await del(t);
    expect(t.p.deleteVaultOnServer).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });

  it("announces a completed delete", async () => {
    const t = render(); await del(t);
    expect(notices[0]).toContain("deleted 'notes' on the server");
  });

  it.each([[new Error("forbidden"), "forbidden"], ["raw", "raw"]])("reports a failed delete (%s)", async (err, text) => {
    const t = render({ deleteVaultOnServer: vi.fn(async () => { throw err; }) }); await del(t);
    expect(notices).toEqual([`SelfSync: ${text}`]);
  });
});

describe("config sync", () => {
  const off = { enabled: false, core: true, hotkeys: true, appearance: true, snippets: true, community: false, pluginAllow: [] };
  const master = (t: any) => toggleByName(t.c, "Sync settings, themes, or plugins");

  it("hides the surfaces while off", () => {
    const t = render({ settings: { configSync: { ...off } } });
    expect(rowByName(t.c, "Hotkeys")).toBeUndefined();
  });

  it("enabling a read-only vault starts every surface off", async () => {
    const t = render({ settings: { configSync: { ...off, community: true }, vaultOwner: "bo", vaultReadOnly: true } });
    flipToggle(master(t)); await flush();
    expect(t.p.settings.configSync).toMatchObject({ enabled: true, core: false, hotkeys: false, appearance: false, snippets: false, community: false });
    expect(opened).toEqual([]);
    expect(t.text()).toContain("Read-only vault: settings are adopted from the owner");
    expect(toggleByName(t.c, "Hotkeys").checked).toBe(false);
  });

  it("enabling with no surface selected skips the direction question", async () => {
    const t = render({ settings: { configSync: { ...off, core: false, hotkeys: false, appearance: false, snippets: false } } });
    flipToggle(master(t)); await flush();
    expect(opened).toEqual([]);
    expect(t.p.applyConfigSyncChange).toHaveBeenCalled();
    expect(t.text()).toContain("SelfSync's own login is never synced.");
  });

  it("asks one direction for the default surfaces and records it", async () => {
    const t = render({ settings: { configSync: { ...off } } });
    flipToggle(master(t));
    expect(opened[0]).toBeInstanceOf(ConfigDirectionModal);
    const m = await openLast();
    await press(m.contentEl, "Use this device's");
    m.onClose();
    expect(t.p.markPendingConfigDir.mock.calls).toEqual([["core", "upload"], ["hotkeys", "upload"], ["appearance", "upload"], ["snippets", "upload"]]);
    expect(t.p.settings.configSync.enabled).toBe(true);
    expect(rowByName(t.c, "Hotkeys")).toBeTruthy();
  });

  it("cancelling the direction question leaves sync off", async () => {
    const t = render({ settings: { configSync: { ...off } } });
    flipToggle(master(t));
    const m = await openLast();
    await press(m.contentEl, "Cancel");
    m.onClose();
    expect(t.p.settings.configSync.enabled).toBe(false);
    expect(master(t).checked).toBe(false);
  });

  it("turns a surface off, and on only after a direction is chosen", async () => {
    const t = render();
    flipToggle(toggleByName(t.c, "Hotkeys")); await flush();
    expect(t.p.settings.configSync.hotkeys).toBe(false);
    expect(toggleByName(t.c, "Hotkeys").checked).toBe(false);

    flipToggle(toggleByName(t.c, "Hotkeys"));
    let m = await openLast();
    await press(m.contentEl, "Cancel"); m.onClose();
    expect(t.p.settings.configSync.hotkeys).toBe(false);
    expect(toggleByName(t.c, "Hotkeys").checked).toBe(false);

    flipToggle(toggleByName(t.c, "Hotkeys"));
    m = await openLast();
    await press(m.contentEl, "Use the server's version"); m.onClose();
    await flush();
    expect(t.p.setConfigSurface).toHaveBeenLastCalledWith("hotkeys", true, "download");
    expect(toggleByName(t.c, "Hotkeys").checked).toBe(true);
  });

  it("stores the change-notification audience", async () => {
    const t = render();
    const sel = () => rowByName(t.c, "Tell me when settings change").querySelector("select");
    choose(sel(), "userDevice"); await flush();
    expect(t.p.settings.configChangeNotify).toBe("userDevice");
    choose(sel(), "user"); await flush();
    expect(t.p.settings.configChangeNotify).toBe("user");
    expect(t.p.saveSettings).toHaveBeenCalledTimes(2);
  });
});

describe("conflicts card", () => {
  it("is absent with nothing pending", () => {
    expect(render().text()).not.toContain("Conflicts");
  });

  it.each([[1, "1 file needs review"], [2, "2 files need review"]])("counts %i note conflicts and opens them", (n, label) => {
    const t = render({ listNoteConflicts: () => Array(n).fill({ copy: "c", original: "o" }) });
    expect(t.text()).toContain(label);
    rowByName(t.c, label).querySelector("button").click();
    expect(t.p.openNoteConflicts).toHaveBeenCalled();
  });

  it("pluralizes two config differences", () => {
    const t = render({ settings: { configConflicts: [".obsidian/app.json", ".obsidian/hotkeys.json"] } });
    expect(rowByName(t.c, "2 config differences")).toBeTruthy();
  });

  it("opens config differences, and disables Resolve while busy", () => {
    const t = render({ settings: { configConflicts: [".obsidian/app.json"] } });
    const btn = () => rowByName(t.c, "1 config difference").querySelector("button");
    btn().click();
    expect(t.p.openConfigConflicts).toHaveBeenCalled();
    t.p.busy = { busy: true, label: "Analyzing files…", reason: "why" };
    t.p.fireBusy();
    expect([btn().disabled, btn().textContent, btn().title]).toEqual([true, "Analyzing files…", "why"]);
    t.tab.display(); // a re-render replaces the gate rather than stacking another
    expect(t.p._busyListeners.size).toBe(1);
    t.tab.hide();
    expect(t.p._busyListeners.size).toBe(0);
  });

  const dels = (count: number) => ({ pendingBulkDeletions: () => [{ scope: "s", label: "L", count }] });
  const pushes = (count: number) => ({ pendingBulkPushReview: () => [{ scope: "s", label: "L", count }] });

  it.each([[1, "1 incoming deletion in L", "Delete 1 file?"], [3, "3 incoming deletions in L", "Delete 3 files?"]])(
    "applies %i held deletions only when confirmed", async (n, row, title) => {
      cm.mockResolvedValueOnce(false);
      const t = render(dels(n));
      expect(rowByName(t.c, row)).toBeTruthy();
      buttonByText(t.c, "Delete them").click(); await flush();
      expect(t.p.acceptBulkDeletions).not.toHaveBeenCalled();
      buttonByText(t.c, "Delete them").click(); await flush();
      expect(cm.mock.calls[1][1].title).toBe(title);
      expect(t.p.acceptBulkDeletions).toHaveBeenCalledWith("s");
    });

  it.each([[1, "1 local file to add to L", "Add 1 file to L?"], [4, "4 local files to add to L", "Add 4 files to L?"]])(
    "pushes %i held files only when confirmed", async (n, row, title) => {
      cm.mockResolvedValueOnce(false);
      const t = render(pushes(n));
      expect(rowByName(t.c, row)).toBeTruthy();
      buttonByText(t.c, "Push them").click(); await flush();
      expect(t.p.acceptBulkPushes).not.toHaveBeenCalled();
      buttonByText(t.c, "Push them").click(); await flush();
      expect(cm.mock.calls[1][1].title).toBe(title);
      expect(t.p.acceptBulkPushes).toHaveBeenCalledWith("s");
    });

  it("describes one flip-held file in the singular and releases it", async () => {
    let held = ["a.md"];
    const t = render({ heldFlipPaths: () => held, releaseFlipHeld: vi.fn(() => { held = []; }) });
    expect(t.text()).toContain("1 file keeps changing back and forth");
    expect(t.text()).toContain("rewrites this file");
    expect(t.text()).toContain("stop the loop: a.md. Editing");
    buttonByText(t.c, "Upload current versions anyway").click(); await flush();
    expect(t.text()).not.toContain("changing back and forth");
  });

  it("truncates a long flip-held list", () => {
    const t = render({ heldFlipPaths: () => ["a", "b", "c", "d"] });
    expect(t.text()).toContain("4 files keep changing back and forth");
    expect(t.text()).toContain("a, b, c, …");
    expect(t.text()).toContain("rewrites these files");
  });
});

describe("scoped refresh", () => {
  it("coalesces a burst into one render of each affected section", () => {
    vi.useFakeTimers();
    let conflicts: any[] = [];
    const list = vi.fn(() => conflicts);
    const t = render({ listNoteConflicts: list });
    const connection = t.c.querySelector(".selfsync-section-connection")!.firstChild;
    list.mockClear();
    conflicts = [{ copy: "c", original: "o" }];
    t.p.settingsRefresh("conflicts", "a");
    t.p.settingsRefresh("conflicts", "b");
    t.p.settingsRefresh("status", "not a mounted section");
    expect(t.text()).not.toContain("Concurrent edits");
    vi.advanceTimersByTime(150);
    expect(list).toHaveBeenCalledTimes(1);
    expect(t.text()).toContain("1 file needs review");
    expect(t.c.querySelector(".selfsync-section-connection")!.firstChild).toBe(connection);
  });

  it("rebuilds the whole tab for 'all'", () => {
    vi.useFakeTimers();
    const t = render();
    t.p.settings.username = "";
    t.p.settingsRefresh("all", "signed out");
    vi.advanceTimersByTime(150);
    expect(t.text()).toContain("Not set up");
  });

  it("hide cancels a pending refresh, flushes settings and unhooks listeners", () => {
    vi.useFakeTimers();
    const t = render();
    const refresh = t.p.settingsRefresh;
    t.p.settings.username = "";
    refresh("all", "x");
    t.tab.hide();
    vi.advanceTimersByTime(1000);
    expect(t.text()).not.toContain("Not set up");
    expect(t.p.flushSettings).toHaveBeenCalled();
    expect([t.p.statusListener, t.p.settingsRefresh]).toEqual([undefined, undefined]);
    t.tab.hide(); // idempotent with nothing pending
  });

  it("renders and refreshes without a file log", () => {
    vi.useFakeTimers();
    const t = render({ fileLog: undefined });
    t.p.settings.vaultId = "renamed";
    t.p.settingsRefresh("connection", "x");
    vi.advanceTimersByTime(200);
    expect(rowByName(t.c, "Vault").textContent).toContain("renamed");
  });

  it("logs the post-render markers", async () => {
    vi.useFakeTimers();
    const t = render();
    await vi.advanceTimersByTimeAsync(100);
    const lines = t.p.fileLog.info.mock.calls.map((c: any[]) => c[0]);
    expect(lines).toEqual(expect.arrayContaining(["post-render: microtask ran", "post-render: timer ran", "post-render: frame painted"]));
  });

  it("keeps the scroll position of the scrolling ancestor across a rebuild", () => {
    const t = render();
    const outer = document.createElement("div"), scroller = document.createElement("div"), tall = document.createElement("div");
    document.body.appendChild(outer); outer.appendChild(scroller); scroller.appendChild(tall); tall.appendChild(t.c);
    const size = (el: HTMLElement) => { Object.defineProperty(el, "scrollHeight", { value: 900 }); Object.defineProperty(el, "clientHeight", { value: 100 }); };
    size(scroller); size(tall); // `tall` overflows but does not scroll
    scroller.style.overflowY = "scroll";
    const empty = (t.c as any).empty;
    (t.c as any).empty = () => { scroller.scrollTop = 0; return empty(); }; // a real browser clamps on empty
    scroller.scrollTop = 250;
    t.tab.display();
    expect(scroller.scrollTop).toBe(250);
    scroller.style.overflowY = "auto";
    t.tab.display();
    expect(scroller.scrollTop).toBe(250);
    outer.remove();
  });
});
