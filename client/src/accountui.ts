import { App, Modal, Notice, Setting } from "obsidian";
import type SelfSyncPlugin from "./main";
import { copyText } from "./clipboard";
import type { SharePerm, ShareLinkInfo, VaultShares } from "./transport";

// Self-service password change (R14 sec#2). Verifies the current password server-side, sets the new
// one, and — critically — revokes every OTHER session, so a user whose credential/token leaked can
// self-remediate without an admin. This device gets a fresh token and stays signed in.
export class ChangePasswordModal extends Modal {
  private current = "";
  private next = "";
  private confirm = "";
  private busy = false;

  constructor(app: App, private plugin: SelfSyncPlugin) { super(app); }

  onOpen() { this.titleEl.setText("Change password"); this.render(); }
  onClose() { this.contentEl.empty(); }

  private render() {
    const c = this.contentEl; c.empty();
    c.createEl("p", { text: "Changing your password signs out every other device. This one stays signed in — other devices will need the NEW password to sign back in." })
      .setAttribute("style", "font-size:13px;margin-bottom:10px;");
    const pw = (s: Setting, set: (v: string) => void) =>
      s.addText((t) => { t.inputEl.type = "password"; t.onChange((v) => set(v)); });
    pw(new Setting(c).setName("Current password"), (v) => (this.current = v));
    pw(new Setting(c).setName("New password"), (v) => (this.next = v));
    pw(new Setting(c).setName("Confirm new password"), (v) => (this.confirm = v));
    new Setting(c)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) => b.setButtonText("Change password").setCta().onClick(() => void this.submit()));
  }

  private async submit() {
    if (this.busy) return;
    if (!this.current || !this.next) { new Notice("SelfSync: fill in both password fields"); return; }
    if (this.next !== this.confirm) { new Notice("SelfSync: the new passwords don't match"); return; }
    this.busy = true;
    try {
      await this.plugin.changePassword(this.current, this.next);
      new Notice("SelfSync: password changed — other devices were signed out");
      this.close();
    } catch (e: any) {
      new Notice(`SelfSync: ${e?.message ?? e}`);
    } finally {
      this.busy = false;
    }
  }
}

export const REMOVED_KEEPS_KEY_TEXT = "This vault is encrypted. Someone you remove loses access to the server but keeps the vault key. Change the key to lock them out of anything written afterwards.";

// Owner-scoped share management (R14 sec#4): grant/revoke access to the vaults you OWN. Reachable
// now that the endpoints are served on the public surface (was admin-web-page-only, unreachable in
// the recommended split deployment).
export class ShareManageModal extends Modal {
  private vaults: VaultShares[] = [];
  private links: ShareLinkInfo[] = [];
  private loading = true;
  private error = "";

  constructor(app: App, private plugin: SelfSyncPlugin) { super(app); }

  onOpen() { this.titleEl.setText("Share this vault"); this.render(); void this.load(); }
  onClose() { this.contentEl.empty(); }

  private async load() {
    try {
      this.vaults = await this.plugin.myVaultShares();
      this.links = await this.plugin.listShareLinks();
      this.error = "";
    } catch (e: any) { this.error = e?.message ?? String(e); }
    this.loading = false;
    this.render();
  }

  private render() {
    const c = this.contentEl; c.empty();
    if (this.loading) { c.createEl("p", { text: "Loading…" }); return; }
    if (this.error) { c.createEl("p", { text: `Couldn't load sharing: ${this.error}` }); return; }

    // Share only the vault this device is currently syncing — no vault picker, no per-vault labels.
    // You can only share a vault you OWN; a vault shared with you (vaultOwner set) can't be re-shared.
    const current = this.plugin.settings.vaultId;
    const v = this.vaults.find((x) => x.vault === current);
    if (!v) {
      c.createEl("p", { text: this.plugin.settings.vaultOwner
        ? `The vault you're syncing (${current}) is owned by ${this.plugin.settings.vaultOwner}, so you can't re-share it.`
        : `The vault you're syncing (${current}) isn't on the server yet — sync once, then share it.` });
      new Setting(c).addButton((b) => b.setButtonText("Done").onClick(() => this.close()));
      return;
    }

    c.createEl("p", { text: "Share this vault by sending a single-use link. Whoever you send it to redeems it once to gain access — they can create an account or sign in right from the link. Read-only can pull but never push." })
      .setAttribute("style", "font-size:13px;margin-bottom:10px;");

    // Who this vault is shared with (redeemed grants), each revocable. D0037: access is GRANTED by a
    // redeemed link, not by typing a username — so there is no add-by-username row anymore.
    if (v.grants.length === 0) {
      c.createEl("div", { text: "Not shared with anyone yet.", cls: "setting-item-description" });
    }
    // D0108, D0125: removing a person stops the server from serving them, and only a new key locks them out. Shown with
    // no grants left too: right after removing the last person is when it matters.
    if (this.plugin.e2eePin()) {
      new Setting(c).setName("Encryption key").setDesc(REMOVED_KEEPS_KEY_TEXT)
        .addButton((b) => b.setButtonText("Change key").onClick(() => { this.close(); this.plugin.openRotateKey(); }));
    }
    for (const gr of v.grants) {
      new Setting(c).setName(gr.grantee).setDesc(gr.perm === "readWrite" ? "read-write" : "read-only")
        .addButton((b) => b.setButtonText("Remove").setWarning().onClick(() => void this.revoke(v.vault, gr.grantee)));
    }
    // Share via a single-use LINK — the canonical way to grant access (D0037). Copies the link to send.
    let linkPerm: SharePerm = "readWrite";
    new Setting(c).setName("Share via link").setDesc("Single-use — the recipient redeems it once (creating an account or signing in) to gain access.")
      .addDropdown((dd) => { dd.addOption("readWrite", "read-write"); dd.addOption("read", "read-only"); dd.setValue(linkPerm).onChange((val) => { linkPerm = val as SharePerm; }); })
      .addButton((b) => b.setButtonText("Create link").setCta().onClick(() => void this.makeLink(v.vault, linkPerm)));

    // Pending (unredeemed) links for THIS vault, with revoke. Redeemed ones already appear as grants above.
    const pending = this.links.filter((l) => l.redeemed_by === null && l.vault === current);
    if (pending.length) {
      new Setting(c).setName("Pending share links").setHeading();
      for (const l of pending) {
        new Setting(c).setName(`${l.perm === "readWrite" ? "read-write" : "read-only"}${l.label ? ` (${l.label})` : ""}`)
          .setDesc("Not yet redeemed.")
          .addButton((b) => b.setButtonText("Revoke").setWarning().onClick(() => void this.revokeLink(l.id)));
      }
    }
    new Setting(c).addButton((b) => b.setButtonText("Done").onClick(() => this.close()));
  }

  private async revoke(vault: string, grantee: string) {
    try {
      await this.plugin.unshareVault(vault, grantee);
      new Notice(`SelfSync: stopped sharing '${vault}' with ${grantee}`);
      await this.load();
    } catch (e: any) {
      new Notice(`SelfSync: ${e?.message ?? e}`);
    }
  }

  private async makeLink(vault: string, perm: SharePerm) {
    try {
      const link = await this.plugin.createShareLink(vault, perm);
      new Notice((await copyText(link))
        ? `SelfSync: single-use share link for '${vault}' copied — send it to the person you're sharing with.`
        : `SelfSync: share link for '${vault}' was created but not copied — revoke it under Pending share links and try again.`, 8000);
      await this.load(); // show it under Pending
    } catch (e: any) { new Notice(`SelfSync: ${e?.message ?? e}`); }
  }

  private async revokeLink(id: string) {
    try { await this.plugin.revokeShareLink(id); new Notice("SelfSync: share link revoked."); await this.load(); }
    catch (e: any) { new Notice(`SelfSync: ${e?.message ?? e}`); }
  }
}

// Redeem a share-link someone sent you: paste it, redeem (binds a grant to your account), then offer
// to switch to sync the shared vault. Any account can use this (it's how you RECEIVE a share).
export class RedeemShareLinkModal extends Modal {
  private link = "";
  private busy = false;
  constructor(app: App, private plugin: SelfSyncPlugin, prefill = "") { super(app); this.link = prefill.trim(); }
  onOpen() { this.titleEl.setText("Redeem a share link"); this.render(); }
  onClose() { this.contentEl.empty(); }

  private render() {
    const c = this.contentEl; c.empty();
    c.createEl("p", { text: "Paste a selfsync-share:// link someone sent you to gain access to their vault. It works once." })
      .setAttribute("style", "font-size:13px;margin-bottom:10px;");
    new Setting(c).setName("Share link").addText((t) => t.setValue(this.link).setPlaceholder("selfsync-share://…").onChange((v) => { this.link = v.trim(); }));
    new Setting(c)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) => b.setButtonText("Redeem").setCta().onClick(() => void this.submit()));
  }

  private async submit() {
    if (this.busy) return;
    if (!this.link) { new Notice("SelfSync: paste a share link first"); return; }
    this.busy = true;
    // startRedeem decides: redeem now if already signed in to the link's server, else open the guided
    // setup-and-redeem wizard. Either way the user is walked through what's needed.
    const link = this.link;
    this.close();
    try { await this.plugin.startRedeem(link); }
    finally { this.busy = false; }
  }
}
