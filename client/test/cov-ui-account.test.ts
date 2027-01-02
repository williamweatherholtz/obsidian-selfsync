// @vitest-environment happy-dom
// Behaviour tests for the account dialogs (src/accountui.ts): password change, share management, redeem.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { ChangePasswordModal, ShareManageModal, RedeemShareLinkModal, REMOVED_KEEPS_KEY_TEXT } from "../src/accountui";
import { fakePlugin, buttonByText, textByName, typeInto, rowByName, rows } from "./ui-dom-harness";
import { bridgeObsidian, __notices, text, title, settle, deferred } from "./cov-ui-helpers";

bridgeObsidian();
beforeEach(() => { __notices.length = 0; });

const click = async (m: any, label: string) => { const b = buttonByText(m.contentEl, label); expect(b).toBeTruthy(); b.click(); await settle(); };

describe("ChangePasswordModal", () => {
  function open(over: any = {}) {
    const plugin = fakePlugin(over);
    const m = new ChangePasswordModal(plugin.app, plugin as any) as any;
    m.open();
    const fill = (cur: string, next: string, conf = next) => {
      typeInto(textByName(m.contentEl, "Current password"), cur);
      typeInto(textByName(m.contentEl, "New password"), next);
      typeInto(textByName(m.contentEl, "Confirm new password"), conf);
    };
    return { m, plugin, fill };
  }

  it.each([["", "newpass12"], ["oldpass12", ""]])("asks for both fields (current=%s new=%s)", async (cur, next) => {
    const { m, plugin, fill } = open();
    fill(cur, next);
    await click(m, "Change password");
    expect(__notices).toContain("SelfSync: fill in both password fields");
    expect(plugin.changePassword).not.toHaveBeenCalled();
  });

  it("ignores a second submit while the first is in flight, then closes and clears", async () => {
    const d = deferred();
    const changePassword = vi.fn(() => d.promise);
    const { m, fill } = open({ changePassword });
    fill("a1234567", "b1234567");
    await click(m, "Change password");
    await click(m, "Change password");
    expect(changePassword).toHaveBeenCalledTimes(1);
    d.resolve(); await settle();
    expect(__notices).toContain("SelfSync: password changed — other devices were signed out");
    expect(m.closed).toBe(true);
    expect(m.contentEl.childElementCount).toBe(0);
  });

  it.each([
    [new Error("wrong current password"), "wrong current password"],
    ["rate limited", "rate limited"],
  ])("reports a failure (%s), stays open and allows a retry", async (thrown, shown) => {
    const changePassword = vi.fn(async () => { throw thrown; });
    const { m, fill } = open({ changePassword });
    fill("a1234567", "b1234567");
    await click(m, "Change password");
    expect(__notices).toContain(`SelfSync: ${shown}`);
    expect(m.closed).toBe(false);
    await click(m, "Change password");
    expect(changePassword).toHaveBeenCalledTimes(2);
  });

  it("Cancel closes without changing anything", async () => {
    const { m, plugin } = open();
    await click(m, "Cancel");
    expect(m.closed).toBe(true);
    expect(plugin.changePassword).not.toHaveBeenCalled();
  });
});

describe("ShareManageModal", () => {
  async function open(over: any = {}) {
    const plugin = fakePlugin(over);
    const m = new ShareManageModal(plugin.app, plugin as any) as any;
    m.open();
    await settle();
    return { m, plugin };
  }
  const grants = [{ grantee: "bob", perm: "readWrite" }, { grantee: "cat", perm: "read" }];
  const link = (id: string, perm: string, label = "", redeemed_by: string | null = null, vault = "notes") =>
    ({ id, perm, label, redeemed_by, vault });
  const shared = (over: any = {}) => ({
    myVaultShares: vi.fn(async () => [{ vault: "notes", grants }]),
    listShareLinks: vi.fn(async () => [link("l1", "readWrite", "phone"), link("l2", "read"), link("used", "read", "", "bob"), link("else", "read", "", null, "work")]),
    ...over,
  });

  it("shows Loading until the shares arrive", async () => {
    const d = deferred<any[]>();
    const plugin = fakePlugin({ myVaultShares: () => d.promise });
    const m = new ShareManageModal(plugin.app, plugin as any) as any;
    m.open();
    expect(title(m)).toBe("Share this vault");
    expect(text(m)).toBe("Loading…");
    d.resolve([]); await settle();
    expect(text(m)).not.toContain("Loading");
    m.close();
    expect(m.contentEl.childElementCount).toBe(0);
  });

  it.each([
    [new Error("HTTP 500"), "HTTP 500"],
    ["no route to host", "no route to host"],
  ])("reports a load failure (%s)", async (thrown, shown) => {
    const { m } = await open({ myVaultShares: vi.fn(async () => { throw thrown; }) });
    expect(text(m)).toBe(`Couldn't load sharing: ${shown}`);
  });

  it("an encrypted vault says beside Remove that a removed person keeps the key, and offers the key change; a plain one does not (issue015, D0125)", async () => {
    const pin = { e2eePin: () => ({ e2eeVaultId: "id", vk: "00" }) };
    expect(text((await open(shared(pin))).m)).toContain(REMOVED_KEEPS_KEY_TEXT);
    expect(text((await open(shared({ e2eePin: () => undefined }))).m)).not.toContain(REMOVED_KEEPS_KEY_TEXT);
    // right after the last person is removed is when it matters most
    const openRotateKey = vi.fn();
    const { m } = await open({ ...pin, openRotateKey, myVaultShares: vi.fn(async () => [{ vault: "notes", grants: [] }]) });
    expect(text(m)).toContain(REMOVED_KEEPS_KEY_TEXT);
    [...m.contentEl.querySelectorAll("button")].find((b: any) => b.textContent === "Change key")!.click();
    expect(openRotateKey).toHaveBeenCalledTimes(1);
  });

  it("explains that a vault shared with you cannot be re-shared", async () => {
    const { m } = await open({ settings: { vaultOwner: "carol" } });
    expect(text(m)).toContain("owned by carol, so you can't re-share it");
    await click(m, "Done");
    expect(m.closed).toBe(true);
  });

  it("asks you to sync first when the vault is not on the server", async () => {
    const { m } = await open();
    expect(text(m)).toContain("isn't on the server yet");
    expect(buttonByText(m.contentEl, "Create link")).toBeFalsy();
  });

  it("lists grants with their permission and only this vault's unredeemed links", async () => {
    const { m } = await open(shared());
    expect(rowByName(m.contentEl, "bob").textContent).toContain("read-write");
    expect(rowByName(m.contentEl, "cat").textContent).toContain("read-only");
    expect(text(m)).not.toContain("Not shared with anyone yet");
    expect(rowByName(m.contentEl, "read-write (phone)")).toBeTruthy();
    expect(rowByName(m.contentEl, "read-only")).toBeTruthy();
    expect(rows(m.contentEl).filter((r) => r.textContent.includes("Not yet redeemed"))).toHaveLength(2);
    await click(m, "Done");
    expect(m.closed).toBe(true);
  });

  it("Remove revokes that grantee and reloads", async () => {
    const unshareVault = vi.fn(async () => {});
    const api = shared({ unshareVault });
    const { m } = await open(api);
    rowByName(m.contentEl, "cat").querySelector("button").click(); await settle();
    expect(unshareVault).toHaveBeenCalledWith("notes", "cat");
    expect(__notices).toContain("SelfSync: stopped sharing 'notes' with cat");
    expect(api.myVaultShares).toHaveBeenCalledTimes(2);
  });

  it("Revoke removes a pending link and reloads", async () => {
    const revokeShareLink = vi.fn(async () => {});
    const api = shared({ revokeShareLink });
    const { m } = await open(api);
    rowByName(m.contentEl, "read-only").querySelector("button").click(); await settle();
    expect(revokeShareLink).toHaveBeenCalledWith("l2");
    expect(__notices).toContain("SelfSync: share link revoked.");
    expect(api.listShareLinks).toHaveBeenCalledTimes(2);
  });

  it("Create link uses the chosen permission and copies the link", async () => {
    const writeText = vi.fn(async (_s: string) => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const createShareLink = vi.fn(async () => "selfsync-share://x");
    const { m } = await open(shared({ createShareLink }));
    const sel = m.contentEl.querySelector("select") as HTMLSelectElement;
    sel.value = "read";
    sel.dispatchEvent(new Event("change"));
    await click(m, "Create link");
    expect(createShareLink).toHaveBeenCalledWith("notes", "read");
    expect(writeText).toHaveBeenCalledWith("selfsync-share://x");
    expect(__notices.some((n) => n.includes("copied"))).toBe(true);
  });

  it.each(["refused", "absent"])("says the link was created but not copied (clipboard %s), and still reloads Pending", async (how) => {
    const writeText = vi.fn(async () => { throw new Error("denied"); });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: how === "absent" ? undefined : { writeText } });
    const api = shared({ createShareLink: vi.fn(async () => "selfsync-share://x") });
    const { m } = await open(api);
    await click(m, "Create link");
    expect(__notices).toEqual(["SelfSync: share link for 'notes' was created but not copied — revoke it under Pending share links and try again."]);
    expect(api.listShareLinks).toHaveBeenCalledTimes(2);
  });

  for (const [thrown, shown] of [[new Error("forbidden"), "forbidden"], ["timed out", "timed out"]] as const) {
    it(`reports '${shown}' from remove, create and revoke`, async () => {
      const fail = vi.fn(async () => { throw thrown; });
      const { m } = await open(shared({ unshareVault: fail, createShareLink: fail, revokeShareLink: fail }));
      rowByName(m.contentEl, "bob").querySelector("button").click(); await settle();
      await click(m, "Create link");
      rowByName(m.contentEl, "read-only").querySelector("button").click(); await settle();
      expect(__notices).toEqual([`SelfSync: ${shown}`, `SelfSync: ${shown}`, `SelfSync: ${shown}`]);
    });
  }
});

describe("RedeemShareLinkModal", () => {
  it("trims a prefilled link and ignores a second submit while redeeming", async () => {
    const d = deferred();
    const startRedeem = vi.fn(() => d.promise);
    const plugin = fakePlugin({ startRedeem });
    const m = new RedeemShareLinkModal(plugin.app, plugin as any, "  selfsync-share://abc  ") as any;
    m.open();
    expect((textByName(m.contentEl, "Share link") as HTMLInputElement).value).toBe("selfsync-share://abc");
    const button = buttonByText(m.contentEl, "Redeem") as HTMLButtonElement;
    button.click(); button.click(); await settle();
    expect(startRedeem).toHaveBeenCalledTimes(1);
    expect(startRedeem).toHaveBeenCalledWith("selfsync-share://abc");
    expect(m.closed).toBe(true);
    d.resolve(); await settle();
  });

  it("Cancel closes without redeeming, and an empty link is refused", async () => {
    const plugin = fakePlugin();
    const m = new RedeemShareLinkModal(plugin.app, plugin as any) as any;
    m.open();
    await click(m, "Redeem");
    expect(__notices).toContain("SelfSync: paste a share link first");
    await click(m, "Cancel");
    expect(m.closed).toBe(true);
    expect(plugin.startRedeem).not.toHaveBeenCalled();
  });
});
