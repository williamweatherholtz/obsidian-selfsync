// @vitest-environment happy-dom
// SwitchVaultModal branches: loading/error states, create/join/fork/leave/shared flows.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("../src/confirm", () => ({ confirmModal: vi.fn() }));
import { SwitchVaultModal } from "../src/vaultswitch";
import { confirmModal } from "../src/confirm";
import { setE2eeBuildEnabledForTests } from "../src/e2ee/build";
import { RedeemShareLinkModal } from "../src/accountui";
import { resetStub, opened, notices, press, choose } from "./cov-settings-helpers";
import { makeApp, fakePlugin, buttonByText, rowByName, typeInto, flush } from "./ui-dom-harness";

const cm = vi.mocked(confirmModal);
beforeEach(() => { resetStub(); cm.mockReset(); cm.mockResolvedValue(true); });
afterEach(() => setE2eeBuildEnabledForTests(undefined));

async function open(over: any = {}) {
  const plugin: any = fakePlugin({
    currentVaults: vi.fn(async () => ["notes", "other"]),
    hasLocalData: vi.fn(async () => false),
    forkVault: vi.fn(async () => {}),
    leaveSharedVault: vi.fn(async () => {}),
    settingsRefresh: vi.fn(),
    ...over,
  });
  const m: any = new SwitchVaultModal(makeApp(), plugin);
  m.onOpen();
  await flush();
  const c = m.contentEl;
  const newName = () => rowByName(c, "Or create a new vault").querySelector("input");
  const forkName = () => rowByName(c, "Fork this vault").querySelector("input");
  return { m, c, plugin, newName, forkName };
}
const shared = (perm: any) => ({ listSharedVaults: vi.fn(async () => [{ owner: "bo", vault: "team", perm }]) });

describe("SwitchVaultModal loading", () => {
  it("shows a loading line until the vaults arrive", () => {
    const m: any = new SwitchVaultModal(makeApp(), fakePlugin({ currentVaults: () => new Promise(() => {}) }) as any);
    m.onOpen();
    expect(m.contentEl.textContent).toBe("Loading vaults…");
    m.onClose();
    expect(m.contentEl.textContent).toBe("");
  });

  it("offers full setup when the server is unreachable", async () => {
    const t = await open({ currentVaults: vi.fn(async () => { throw new Error("x"); }) });
    expect(t.c.textContent).toContain("Couldn't reach the server");
    await press(t.c, "Open full setup");
    expect(t.m.closed).toBe(true);
    expect(t.plugin.openSetup).toHaveBeenCalled();
  });

  it("preselects the first vault when none is configured; a failed shared list is just omitted", async () => {
    const t = await open({ settings: { vaultId: "" }, listSharedVaults: vi.fn(async () => { throw new Error("x"); }) });
    expect(t.c.querySelector("select").value).toBe("notes");
    expect(t.c.textContent).not.toContain("Shared with you");
  });

  it("with no vaults at all, asks for a name before switching", async () => {
    const t = await open({ settings: { vaultId: "" }, currentVaults: vi.fn(async () => []) });
    expect(t.c.textContent).toContain("No remote vaults yet");
    await press(t.c, "Switch");
    expect(notices).toContain("SelfSync: pick or name a vault");
    expect(t.plugin.switchToVault).not.toHaveBeenCalled();
  });

  it("explains an unsupported E2EE build", async () => {
    setE2eeBuildEnabledForTests(false);
    const t = await open();
    expect(rowByName(t.c, "Encrypt the new vault").textContent).toContain("does not support");
  });

  it("opens the share-link redeemer", async () => {
    const t = await open();
    await press(t.c, "Redeem a share link");
    expect(t.m.closed).toBe(true);
    expect(opened.at(-1)).toBeInstanceOf(RedeemShareLinkModal);
  });

  it("labels shared vaults by permission", async () => {
    expect((await open(shared("read"))).c.textContent).toContain("owned by bo · read-only");
    expect((await open(shared("readWrite"))).c.textContent).toContain("owned by bo · read-write");
  });
});

describe("SwitchVaultModal switching", () => {
  it("switches to the picked vault, downloading when nothing is local", async () => {
    const t = await open();
    choose(t.c.querySelector("select"), "other");
    await press(t.c, "Switch");
    expect(t.plugin.switchToVault).toHaveBeenCalledWith("other", "download", "", false);
    expect(notices).toContain("SelfSync: now syncing 'other'");
  });

  it("creates a sanitized new vault with the Encrypt choice and continues", async () => {
    const t = await open();
    const input = t.newName();
    typeInto(input, "My-Vault");
    const name = input.value;
    expect(name).not.toBe("My-Vault");
    typeInto(input, name); // already sanitized: left alone
    const enc = rowByName(t.c, "Encrypt the new vault").querySelector("input");
    enc.checked = true; enc.dispatchEvent(new Event("change"));
    await press(t.c, "Switch");
    expect(t.plugin.createVaultFlow.mock.calls[0].slice(0, 2)).toEqual([name, true]);
    expect(t.plugin.switchToVault).toHaveBeenCalledWith(name, "download", "", false);
  });

  it("refuses an invalid new name", async () => {
    const t = await open();
    typeInto(t.newName(), "x".repeat(80));
    t.m.newName = "..";
    await press(t.c, "Switch");
    expect(notices[0]).toContain("vault name");
    expect(t.plugin.createVaultFlow).not.toHaveBeenCalled();
  });

  it("stays open silently when creation is cancelled", async () => {
    const t = await open({ createVaultFlow: vi.fn(async () => { throw new Error("cancelled"); }) });
    typeInto(t.newName(), "fresh");
    await press(t.c, "Switch");
    expect(notices).toEqual([]);
    expect(t.m.closed).toBe(false);
  });

  it("reports a creation failure", async () => {
    const t = await open({ createVaultFlow: vi.fn(async () => { throw new Error("quota"); }) });
    typeInto(t.newName(), "fresh");
    await press(t.c, "Switch");
    expect(notices).toEqual(["SelfSync: quota"]);
  });

  it("reports a non-Error creation failure as thrown", async () => {
    const t = await open({ createVaultFlow: vi.fn(async () => { throw "bare"; }) });
    typeInto(t.newName(), "fresh");
    await press(t.c, "Switch");
    expect(notices).toEqual(["SelfSync: bare"]);
  });

  it("closes without switching when the join flow takes over", async () => {
    const t = await open({ createVaultFlow: vi.fn(async () => {}) });
    typeInto(t.newName(), "fresh");
    await press(t.c, "Switch");
    expect(t.m.closed).toBe(true);
    expect(t.plugin.switchToVault).not.toHaveBeenCalled();
  });

  it("prompts how to combine when local data exists, and Cancel closes", async () => {
    const t = await open({ hasLocalData: vi.fn(async () => true) });
    await press(t.c, "Switch");
    expect(t.c.textContent).toContain("Merge — keep everything");
    await press(t.c, "Cancel");
    expect(t.m.closed).toBe(true);
    expect(t.plugin.switchToVault).not.toHaveBeenCalled();
  });

  it.each([
    ["Merge", "merge", "merging with"],
    ["Download", "download", "fetching"],
    ["Upload", "upload", "uploading to"],
  ])("%s announces its verb and reports a failure", async (label, mode, verb) => {
    const t = await open({ hasLocalData: vi.fn(async () => true), switchToVault: vi.fn(async () => { throw new Error("boom"); }) });
    await press(t.c, "Switch");
    await press(t.c, label);
    expect(notices).toEqual([`SelfSync: switching to 'notes' (${verb})…`, "SelfSync: boom"]);
    expect(t.plugin.switchToVault).toHaveBeenCalledWith("notes", mode, "", false);
    if (mode === "upload") expect(cm.mock.calls[0][1]).toMatchObject({ title: "Upload — overwrite the target?", confirmText: "Upload" });
  });

  it("reports a failing local-data check", async () => {
    const t = await open({ hasLocalData: vi.fn(async () => { throw new Error("disk"); }) });
    await press(t.c, "Switch");
    expect(notices).toEqual(["SelfSync: disk"]);
  });

  it("reports a bare rejection from the local-data check", async () => {
    const t = await open({ hasLocalData: vi.fn(async () => { throw "odd"; }) });
    await press(t.c, "Switch");
    expect(notices).toEqual(["SelfSync: odd"]);
  });
});

describe("SwitchVaultModal shared vaults", () => {
  it("downloads a read-only share and says so", async () => {
    const t = await open(shared("read"));
    await press(t.c, "Use");
    expect(t.plugin.switchToVault).toHaveBeenCalledWith("team", "download", "bo", true);
    expect(notices).toContain("SelfSync: now syncing 'bo/team' (read-only)");
  });

  it("treats an unknown permission as read-only and hides Upload", async () => {
    const t = await open({ ...shared(undefined), hasLocalData: vi.fn(async () => true) });
    await press(t.c, "Use");
    expect(buttonByText(t.c, "Upload")).toBeUndefined();
    expect(buttonByText(t.c, "Merge")).toBeTruthy();
  });

  it("offers Upload on a read-write share", async () => {
    const t = await open({ ...shared("readWrite"), hasLocalData: vi.fn(async () => true) });
    await press(t.c, "Use");
    expect(buttonByText(t.c, "Upload")).toBeTruthy();
  });

  it.each([[new Error("nope"), "nope"], ["raw", "raw"]])("reports a failed local-data check (%s)", async (err, text) => {
    const t = await open({ ...shared("read"), hasLocalData: vi.fn(async () => { throw err; }) });
    await press(t.c, "Use");
    expect(notices).toEqual([`SelfSync: ${text}`]);
  });

  it("leaves a share after confirming and refreshes settings", async () => {
    const t = await open(shared("read"));
    await press(t.c, "Leave");
    expect(t.plugin.leaveSharedVault).toHaveBeenCalledWith("bo", "team");
    expect(t.m.closed).toBe(true);
    expect(t.plugin.settingsRefresh).toHaveBeenCalledWith("all", "vault cleared or switched");
  });

  it("keeps the share when leaving is declined", async () => {
    cm.mockResolvedValue(false);
    const t = await open(shared("read"));
    await press(t.c, "Leave");
    expect(t.plugin.leaveSharedVault).not.toHaveBeenCalled();
    expect(t.m.closed).toBe(false);
  });

  it.each([[new Error("denied"), "denied"], ["raw", "raw"]])("reports a failed leave (%s)", async (err, text) => {
    const t = await open({ ...shared("read"), leaveSharedVault: vi.fn(async () => { throw err; }), settingsRefresh: undefined });
    await press(t.c, "Leave");
    expect(notices).toEqual([`SelfSync: ${text}`]);
    expect(t.m.closed).toBe(false);
  });
});

describe("SwitchVaultModal fork", () => {
  it("refuses an empty name", async () => {
    const t = await open();
    await press(t.c, "Fork");
    expect(notices[0]).toContain("vault name");
    expect(t.plugin.forkVault).not.toHaveBeenCalled();
  });

  it("forks into a new name and refreshes settings", async () => {
    const t = await open();
    const input = t.forkName();
    typeInto(input, "Copy-Of");
    const name = input.value;
    typeInto(input, name);
    await press(t.c, "Fork");
    expect(cm).not.toHaveBeenCalled();
    expect(t.plugin.forkVault).toHaveBeenCalledWith(name);
    expect(notices).toContain(`SelfSync: now syncing your fork '${name}' (yours to edit)`);
    expect(t.plugin.settingsRefresh).toHaveBeenCalledWith("all", "vault switched");
  });

  it("asks before overwriting an existing vault and honours a no", async () => {
    cm.mockResolvedValue(false);
    const t = await open();
    typeInto(t.forkName(), "other");
    await press(t.c, "Fork");
    expect(t.plugin.forkVault).not.toHaveBeenCalled();
    expect(t.m.closed).toBe(false);
    cm.mockResolvedValue(true);
    await press(t.c, "Fork");
    expect(t.plugin.forkVault).toHaveBeenCalledWith("other");
  });

  it.each([[new Error("full"), "full"], ["raw", "raw"]])("reports a failed fork (%s)", async (err, text) => {
    const t = await open({ forkVault: vi.fn(async () => { throw err; }), settingsRefresh: undefined });
    typeInto(t.forkName(), "copy");
    await press(t.c, "Fork");
    expect(notices.at(-1)).toBe(`SelfSync: ${text}`);
  });
});
