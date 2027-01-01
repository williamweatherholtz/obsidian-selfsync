import { App, Modal, Notice, Setting } from "obsidian";
import { HttpTransport, type SharePerm } from "./transport";
import { parseSetupLink } from "./connstr";
import { e2eeBuildEnabled } from "./e2ee/build";
import { UNSUPPORTED_BUILD_TEXT } from "./e2ee/flows";
import { EncryptionPasswordModal } from "./e2eeui";
import { isShareLink, parseShareLink } from "./sharelink";
import { isInviteLink, parseInviteLink } from "./invitelink";
import { WizardState, canLogIn, canFinish, isValidVaultName, sanitizeVaultName, wizardCredentials } from "./wizardsteps";
import type SelfSyncPlugin from "./main";

// Guided first-run setup, all in ONE pane: Server → Account → Vault, revealed progressively.
// "Test" checks reachability (green ✓); "Log in" authenticates and loads the vault list; "Start
// syncing" finishes. A pasted setup link prefills server + username. No multi-step nav / welcome
// chooser — everything is visible on the single pane.
export class SetupWizardModal extends Modal {
  private token = "";
  private serverMsg = ""; // Test-connection result, persisted across re-renders
  private s: WizardState;
  // When set (opened from a share link), the wizard is in REDEEM mode: the server is fixed by the link
  // and the goal is to sign in + redeem it, not pick/create a vault. See finishRedeem().
  private pendingShareLink = "";
  private sessionServer?: string; // the server the current sign-in was made against

  constructor(app: App, private plugin: SelfSyncPlugin, opts: { shareLink?: string } = {}) {
    super(app);
    const st = plugin.settings;
    this.pendingShareLink = opts.shareLink ?? "";
    // A share link fixes the server (that's the whole point — you don't need to be set up first).
    let linkServer = "";
    if (this.pendingShareLink) {
      try {
        const link = parseShareLink(this.pendingShareLink);
        linkServer = link.server;
        // D0106: an e2ee=1 share link names the vault id the connect must see (startRedeem already blocked a define-off build).
        if (link.e2ee) plugin.setExpectedVaultId(link.vid);
      } catch { /* handled on submit */ }
    }
    this.s = {
      server: linkServer || (st.serverUrl ?? ""), serverOk: false, mode: "login",
      username: st.username ?? "", password: "", loggedIn: false,
      vaults: [], chosenVault: st.vaultId ?? "", newVault: "",
    };
  }

  onOpen() { this.render(); }

  // A sign-in belongs to one server. Once the URL differs (typed, or from a pasted link) it is dropped,
  // so the old server's token is never sent to the new one.
  private dropStaleSession(): boolean {
    if (!this.s.loggedIn || this.sessionServer === undefined || this.s.server === this.sessionServer) return false;
    this.s.loggedIn = false; this.s.vaults = []; this.s.password = ""; this.token = "";
    return true;
  }
  onClose() { this.contentEl.empty(); }

  // Re-rendered on button actions (Test / Log in / Sign out); text fields update state via onChange
  // and are re-seeded from state, so their values survive a re-render. After each render we place
  // focus on the field the user should fill next and wire Enter to advance — so keyboard flow is
  // top-to-bottom and a re-render never strands focus (which read as tab order being "all over").
  private render() {
    this.dropStaleSession();
    const c = this.contentEl; c.empty();
    const redeeming = Boolean(this.pendingShareLink);
    this.titleEl.setText(redeeming ? "Get access to a shared vault" : "Set up SelfSync");
    let serverInput: HTMLInputElement | undefined;
    let usernameInput: HTMLInputElement | undefined;
    let passwordInput: HTMLInputElement | undefined;
    let newVaultInput: HTMLInputElement | undefined;
    const onEnter = (el: HTMLInputElement | undefined, fn: () => void) =>
      el?.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); fn(); } });

    if (redeeming) {
      c.createEl("p", { text: `Someone shared a vault with you on ${this.s.server}. Sign in to your account on that server to get access — you don't need to be set up first.` })
        .setAttribute("style", "font-size:13px;margin-bottom:10px;");
    } else {
      new Setting(c).setName("Have a link?").setDesc("Prefill from a setup, account-creation, or vault share link.")
        .addButton((b) => b.setButtonText("Paste a link").onClick(() => this.promptSetupLink()));
    }

    // ── Server ──
    new Setting(c).setName("Server").setHeading();
    new Setting(c).setName("Server URL")
      .addText((t) => { serverInput = t.inputEl; t.setPlaceholder("https://sync.example.com").setValue(this.s.server)
        .onChange((v) => { this.s.server = v.trim(); this.s.serverOk = false; this.serverMsg = ""; }); })
      .addButton((b) => b.setButtonText(this.s.serverOk ? "Reachable ✓" : "Test").onClick(() => void this.doTest()));
    onEnter(serverInput, () => { if (this.s.server) void this.doTest(); });
    if (this.serverMsg) {
      c.createEl("p", { text: this.serverMsg })
        // white-space:pre-wrap so the login/consent banner's line breaks (\n\n) actually render —
        // without it the "Reachable ✓" tick and the banner text collapse onto one run-on line.
        .setAttribute("style", `white-space:pre-wrap;${this.s.serverOk ? "font-size:12px;color:var(--color-green);margin:0 0 8px;" : "font-size:12px;opacity:0.85;margin:0 0 8px;"}`);
    }

    // ── Account ── (collapses to a "Signed in" line once authenticated)
    new Setting(c).setName("Account").setHeading();
    if (this.s.loggedIn) {
      new Setting(c).setName("Signed in").setDesc(`${this.s.username} ✓`)
        .addButton((b) => b.setButtonText("Sign out").onClick(() => {
          this.s.loggedIn = false; this.s.vaults = []; this.s.password = ""; this.render();
        }));
    } else {
      // D0037: opened from an account-creation link — tell the user their account will be created here
      // (register mode is preselected) and that it works on a closed server.
      if (this.s.invite) {
        c.createEl("p", { text: "You're using an account-creation link — create your account below. It works even if sign-ups are otherwise closed." })
          .setAttribute("style", "font-size:13px;color:var(--color-green);margin:2px 0 8px;");
      }
      new Setting(c).setName("Mode")
        .addDropdown((dd) => dd.addOption("login", "Log in").addOption("register", "Create account")
          .setValue(this.s.mode).onChange((v) => { this.s.mode = v as "login" | "register"; this.render(); }));
      new Setting(c).setName("Username").addText((t) => { usernameInput = t.inputEl; t.setValue(this.s.username).onChange((v) => { this.s.username = v.trim().toLowerCase(); if (t.inputEl.value !== this.s.username) t.inputEl.value = this.s.username; }); }); // lowercase + echo back: the server canonicalizes usernames (issueUsernameNotCanonicalized)
      new Setting(c).setName("Password").addText((t) => { passwordInput = t.inputEl; t.inputEl.type = "password"; t.setValue(this.s.password).onChange((v) => { this.s.password = v; }); });
      new Setting(c).addButton((b) => b.setButtonText(
        redeeming ? (this.s.mode === "login" ? "Log in & get access" : "Create account & get access")
                  : (this.s.mode === "login" ? "Log in" : "Create & log in")).setCta()
        .onClick(() => void this.doLogin()));
      onEnter(usernameInput, () => passwordInput?.focus());
      onEnter(passwordInput, () => { if (canLogIn(this.s)) void this.doLogin(); });
    }

    // ── Vault ── (needs a login to list what exists). SKIPPED in redeem mode: the vault comes from
    // the share link, added automatically after sign-in (finishRedeem).
    if (!redeeming) {
      new Setting(c).setName("Vault").setHeading();
      if (!this.s.loggedIn) {
        new Setting(c).setDesc("Log in to choose or create a vault.");
      } else {
        if (this.s.vaults.length) {
          new Setting(c).setName("Sync this vault to")
            .addDropdown((dd) => { for (const v of this.s.vaults) dd.addOption(v, v); dd.setValue(this.s.chosenVault).onChange((v) => { this.s.chosenVault = v; this.s.newVault = ""; }); });
        } else {
          new Setting(c).setDesc("No remote vaults yet — create one below.");
        }
        new Setting(c).setName("Or create a new vault")
          .addText((t) => { newVaultInput = t.inputEl; t.setPlaceholder("e.g. notes").setValue(this.s.newVault).onChange((v) => { const n = sanitizeVaultName(v); this.s.newVault = n; if (newVaultInput && newVaultInput.value !== n) newVaultInput.value = n; }); });
        onEnter(newVaultInput, () => { if (canFinish(this.s)) void this.finish(); });
        // E2EE (spec section 4.8): the Encrypt option on the create path only. Off on a build without the entries,
        // with the reason. An existing vault's state is decided by the server's key record at connect, not here.
        new Setting(c).setName("Encrypt the new vault")
          .setDesc(e2eeBuildEnabled()
            ? "End-to-end encrypt its content with a separate encryption password. The server never sees the notes. There is no recovery if the password is lost."
            : UNSUPPORTED_BUILD_TEXT)
          .addToggle((t) => { t.setValue(Boolean(this.s.encrypt)).setDisabled(!e2eeBuildEnabled()).onChange((v) => { this.s.encrypt = v; }); });
      }

      // ── Finish ──
      new Setting(c).addButton((b) => b.setButtonText("Start syncing").setCta().onClick(() => void this.finish()));
    }

    // Focus the next field to fill: the first blank of server → username → password before login,
    // then the create-vault box after. Deferred a tick so it wins over the modal's default focus.
    const target = !this.s.loggedIn
      ? (!this.s.server ? serverInput : (!this.s.username ? usernameInput : passwordInput))
      : newVaultInput;
    if (target) window.setTimeout(() => target.focus(), 0);
  }

  private promptSetupLink() {
    const c = this.contentEl; c.empty();
    this.titleEl.setText("Paste a link");
    let text = "";
    new Setting(c).setName("Link").setDesc("A setup link (selfsync://), an account-creation link (selfsync-invite://), or a vault share link (selfsync-share://).")
      .addText((t) => t.setPlaceholder("selfsync…://…").onChange((v) => { text = v; }));
    new Setting(c)
      .addButton((b) => b.setButtonText("Back").onClick(() => this.render()))
      .addButton((b) => b.setButtonText("Use link").setCta().onClick(() => {
        // A vault SHARE link (selfsync-share://redeem?…) is a different thing from a device SETUP link
        // (selfsync://connect?…). Pasting one here switches the wizard into REDEEM mode: prefill the
        // server from the link and guide the user through sign-in, then redeem automatically. No need
        // to be set up first — the link IS the onboarding.
        if (isShareLink(text)) {
          try {
            const link = parseShareLink(text);
            if (link.e2ee && !e2eeBuildEnabled()) { new Notice(`SelfSync: ${UNSUPPORTED_BUILD_TEXT}`, 9000); return; }
            this.pendingShareLink = text;
            this.s.server = link.server;
            if (link.e2ee) this.plugin.setExpectedVaultId(link.vid);
            this.s.serverOk = false; this.serverMsg = "";
            // Sign out: the session and password belong to the previous server, never to the link's.
            this.s.loggedIn = false; this.s.vaults = []; this.s.password = "";
            this.render();
          } catch (e: any) { new Notice(`SelfSync: ${e?.message ?? e}`); }
          return;
        }
        // D0037: an account-creation (invite) link — prefill the server + the invite token and put the
        // wizard in "create account" mode, so registering works even on a CLOSED server. Unlike a share
        // link this attaches no vault: the user just makes their account, then picks/creates a vault.
        if (isInviteLink(text)) {
          try {
            const link = parseInviteLink(text);
            this.s.server = link.server; this.s.invite = link.token; this.s.mode = "register";
            this.s.serverOk = false; this.serverMsg = "";
            this.render();
          } catch (e: any) { new Notice(`SelfSync: ${e?.message ?? e}`); }
          return;
        }
        try {
          const link = parseSetupLink(text);
          // D0106 / spec section 4.9: an e2ee=1 setup link on a build without the entries stops here, before sign-in.
          if (link.e2ee && !e2eeBuildEnabled()) { new Notice(`SelfSync: ${UNSUPPORTED_BUILD_TEXT}`, 9000); return; }
          this.s.e2eeVid = link.e2ee ? link.vid : undefined; this.s.e2eeLinkVault = link.e2ee ? link.vault : undefined;
          this.s.server = link.server; this.s.username = (link.user ?? "").trim().toLowerCase(); this.s.serverOk = false; this.serverMsg = ""; // lowercase (a link may carry an as-typed name from an older client)
          if (link.vault) this.s.chosenVault = link.vault; // pre-select the shared vault (kept if the account has it)
          this.render();
        } catch (e: any) { new Notice(`SelfSync: ${e?.message ?? e}`); }
      }));
  }

  private async doTest() {
    if (!this.s.server) { new Notice("SelfSync: enter a server URL first"); return; }
    this.s.serverOk = await HttpTransport.testConnection(this.s.server);
    if (this.s.serverOk) {
      // AC.3.1.9: surface the server's system-use/consent banner (if any) before the user signs in.
      const banner = await HttpTransport.fetchBanner(this.s.server);
      this.serverMsg = banner ? `Reachable ✓\n\n${banner}` : "Reachable ✓";
    } else {
      this.serverMsg = /\/\/(127\.0\.0\.1|localhost)/.test(this.s.server)
        ? "Couldn't reach that server. Note: on a phone, 127.0.0.1/localhost is the phone itself — use the server's LAN IP or https address."
        : "Couldn't reach that server. Check the URL and that the server is running.";
    }
    this.render();
  }

  private async doLogin() {
    if (!canLogIn(this.s)) { new Notice("SelfSync: enter the server, username, and password"); return; }
    try {
      // D0037 onboarding: creating a NEW account off a share link goes through ONE call that creates
      // the account (authorized by the link itself, so it works even when registration is CLOSED),
      // redeems the share, and returns a session — then we adopt the vault. A plain register on a
      // closed server would 403; this is the link-as-invite path.
      if (this.pendingShareLink && this.s.mode === "register") {
        const { server, token } = parseShareLink(this.pendingShareLink);
        const r = await HttpTransport.redeemRegister(server, token, this.s.username, this.s.password);
        this.token = r.token;
        this.persistSession();
        await this.plugin.saveSettings();
        await this.adoptRedeemed({ owner: r.owner, vault: r.vault, perm: r.perm });
        return;
      }
      // D0037: pass the invite token (from an account-creation link) so register succeeds on a CLOSED
      // server. Empty when there's no invite — ordinary open-registration behavior is unchanged.
      if (this.s.mode === "register") await HttpTransport.register(this.s.server, this.s.username, this.s.password, this.s.invite ?? "");
      const { token, mustChange } = await HttpTransport.login(this.s.server, this.s.username, this.s.password);
      this.token = token;
      // IA.3.5.9: an admin-created/reset account must set a new password before ANY other call (every
      // route 403s until then — the cause of the "vaults: HTTP 403" a fresh account hit). Prompt here.
      if (mustChange) { this.promptMustChange(); return; }
      await this.afterAuthenticated();
    } catch (e: any) {
      new Notice(`SelfSync: ${this.friendlyAuthError(e)}`);
    }
  }

  // Forced first-password-change step (shown when login reports must_change). Sets a new password via
  // /api/password (returns a fresh, un-gated token), then continues exactly as a normal login would.
  private promptMustChange() {
    const c = this.contentEl; c.empty();
    this.titleEl.setText("Set a new password");
    c.createEl("p", { text: "This account was created with a temporary password and must set a new one before it can be used." })
      .setAttribute("style", "font-size:13px;margin-bottom:10px;");
    let np = "", np2 = "";
    let npInput: HTMLInputElement | undefined;
    new Setting(c).setName("New password").addText((t) => { npInput = t.inputEl; t.inputEl.type = "password"; t.onChange((v) => { np = v; }); });
    new Setting(c).setName("Confirm new password").addText((t) => { t.inputEl.type = "password"; t.onChange((v) => { np2 = v; }); });
    new Setting(c)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.render()))
      .addButton((b) => b.setButtonText("Set password & continue").setCta().onClick(() => void this.doMustChange(np, np2)));
    if (npInput) window.setTimeout(() => npInput!.focus(), 0);
  }

  private async doMustChange(np: string, np2: string) {
    if (np.length < 8) { new Notice("SelfSync: the new password must be at least 8 characters"); return; }
    if (np !== np2) { new Notice("SelfSync: the passwords don't match"); return; }
    try {
      // `this.s.password` is the temp password just used to log in; changePassword verifies it and
      // returns a fresh token with the must-change flag cleared.
      this.token = await HttpTransport.changePassword(this.s.server, this.token, this.s.password, np);
      this.s.password = np; // storePassword mode persists the NEW password; token-only clears it later
      await this.afterAuthenticated();
    } catch (e: any) { new Notice(`SelfSync: ${e?.message ?? e}`); }
  }

  // Post-authentication continuation (shared by normal login + forced-change): redeem mode finishes by
  // redeeming; otherwise load the vault list and reveal the vault step.
  private async afterAuthenticated() {
    if (this.pendingShareLink) { await this.finishRedeem(); return; }
    this.s.vaults = await HttpTransport.listVaults(this.s.server, this.token);
    // Keep a vault pre-selected from a setup link if the account actually has it; else default to the first.
    this.s.chosenVault = this.s.vaults.includes(this.s.chosenVault) ? this.s.chosenVault : (this.s.vaults[0] ?? this.s.chosenVault);
    this.s.loggedIn = true;
    this.sessionServer = this.s.server;
    this.s.serverOk = true; this.serverMsg = "Reachable ✓"; // a successful login proves reachability
    this.render();
  }

  // Redeem finish: persist the just-established session, redeem the shared vault, adopt it as this
  // device's sync target, and reconnect. This is the guided path a share link takes on a device that
  // wasn't set up — server came from the link, credentials from the login above.
  // Persist the just-established session so authenticated calls (redeemShareLink) work; token-only at
  // rest by default (the password is kept only in storePassword mode).
  private persistSession() {
    const st = this.plugin.settings;
    st.serverUrl = this.s.server; st.username = (this.s.username ?? "").trim().toLowerCase(); st.authToken = this.token;
    st.password = st.storePassword ? this.s.password : "";
  }

  private async finishRedeem() {
    this.persistSession();
    await this.plugin.saveSettings(); // redeemShareLink authenticates via these persisted creds
    try {
      const ref = await this.plugin.redeemShareLink(this.pendingShareLink);
      await this.adoptRedeemed(ref);
    } catch (e: any) {
      new Notice(`SelfSync: ${e?.message ?? e}`, 9000);
      this.render(); // stay signed in so the user can see the error / retry
    }
  }

  // Adopt an ALREADY-redeemed shared vault as this device's sync target. Shared by finishRedeem (the
  // existing-account login path) and the D0037 redeem-register onboarding path (which redeems as part
  // of account creation). The session must already be persisted (both callers persistSession first).
  private async adoptRedeemed(ref: { owner: string; vault: string; perm: SharePerm }) {
    const st = this.plugin.settings;
    // SELF-REDEEM: a share link for a vault THIS account owns is not a share — it's your OWN vault. The server
    // mints no grant for a self-redeem, and /api/shared never lists your own vaults, so stamping vaultOwner
    // with your own name would make the connect-time grant check falsely report "revoked" and BLOCK all sync.
    // Adopt it as OWNED (vaultOwner empty, read-write) instead.
    const own = this.plugin.isOwnAccount(ref.owner); // CASE-INSENSITIVE (server lowercases usernames; the client persists as-typed)
    const owner = own ? "" : ref.owner;
    const readOnly = own ? false : ref.perm === "read";
    new Notice(own
      ? `SelfSync: now syncing your vault "${ref.vault}" on this device.`
      : `SelfSync: access granted — now syncing ${ref.owner}/${ref.vault} (${ref.perm === "readWrite" ? "read-write" : "read-only"}).`, 9000);
    this.close();
    // V2 (2026-08-02): redeeming a share on a device that already has local notes must NOT silently
    // reconcile them against the shared vault's base (a foreign base) — route through the safe merge-switch
    // (clears the stale base + unions, nothing lost), exactly like the wizard's own vault-change path and
    // the "Switch vault" action. A fresh/empty device adopts directly.
    if (await this.plugin.hasLocalData()) {
      await this.plugin.switchToVault(ref.vault, "merge", owner, readOnly);
    } else {
      st.vaultId = ref.vault; st.vaultOwner = owner || undefined; st.vaultReadOnly = readOnly;
      await this.plugin.saveSettings();
      void this.plugin.reconnect();
    }
  }

  private friendlyAuthError(e: any): string {
    const m = String(e?.message ?? e);
    if (m.includes("401") && this.s.mode === "register") return "This server doesn't allow new accounts. Ask the admin for login details.";
    if (m.includes("401")) return "Wrong username or password.";
    return m;
  }

  private async finish() {
    if (this.dropStaleSession()) { new Notice("SelfSync: the server changed — sign in again"); this.render(); return; }
    if (!this.s.loggedIn) { new Notice("SelfSync: log in first, then choose a vault"); return; }
    try {
      let vault = this.s.chosenVault;
      if (this.s.newVault) {
        const name = sanitizeVaultName(this.s.newVault);
        if (!isValidVaultName(name)) { new Notice("SelfSync: vault name — lowercase letters, numbers, dots, dashes or underscores (max 64)."); return; }
        if (this.s.encrypt) {
          // The encrypted create needs the plugin's session (the post-create check + the pin, D0102): persist it
          // first, then the password modal runs createEncryptedVault. On a 409 the wizard offers NO delete (spec
          // section 6): it names the Switch dialog, whose create carries the decision table.
          if (!e2eeBuildEnabled()) { new Notice(`SelfSync: ${UNSUPPORTED_BUILD_TEXT}`, 9000); return; }
          const st0 = this.plugin.settings;
          const before = { serverUrl: st0.serverUrl, username: st0.username, authToken: st0.authToken, password: st0.password };
          this.persistSession();
          await this.plugin.saveSettings();
          this.s.newVaultCreated = await new Promise<boolean>((resolve) => {
            new EncryptionPasswordModal(this.app, this.s.password, async (pw, progress) => {
              try { await this.plugin.createEncryptedVault(name, pw, progress); }
              catch (e: any) {
                if (/vault exists|HTTP 409/i.test(String(e?.message ?? e))) throw new Error(`A vault named '${name}' already exists. Pick it from the list to join it, or open Switch vault after setup: its create dialog can replace a plaintext vault.`);
                throw e;
              }
              resolve(true);
            }, { onCancel: () => resolve(false) }).open();
          });
          if (!this.s.newVaultCreated) { Object.assign(this.plugin.settings, before); await this.plugin.saveSettings(); return; } // a cancel leaves no half-setup behind
        } else {
          await HttpTransport.createVault(this.s.server, this.token, name);
        }
        vault = name;
      }
      if (!vault) { new Notice("SelfSync: pick or name a vault"); return; }
      // D0106: a setup link named an encrypted vault; the connect's unpinned-200 arm must see this id, and a 404 fails closed.
      this.plugin.setExpectedVaultId(this.s.e2eeVid && vault === this.s.e2eeLinkVault ? this.s.e2eeVid : undefined, "", vault);
      const st = this.plugin.settings;
      // Token-only-at-rest is the default (st.storePassword === false): we already hold a session token,
      // so the plaintext password must NOT be written to data.json. wizardCredentials() decides this
      // (pure + unit-tested). Setting authToken means the connect path uses the token and never runs
      // freshLogin — the only other place that clears the password — so clearing it here is what
      // actually honors the contract.
      const cred = wizardCredentials(this.s, vault, this.token, st.storePassword);
      // A vault CHANGE is any repoint that could put THIS device's base over DIFFERENT remote content: a new
      // vault NAME *or* a new SERVER (the same name on another server is a different vault — fix ③). Route it
      // through the safe merge-switch when local data exists, exactly like the "Switch vault" action; a plain
      // reconfigure (same server + vault) still adopts directly.
      const vaultChanged = !!st.vaultId && (st.vaultId !== cred.vaultId || st.serverUrl !== cred.serverUrl);
      st.serverUrl = cred.serverUrl; st.username = (cred.username ?? "").trim().toLowerCase(); st.password = cred.password;
      st.authToken = cred.authToken;
      // Changing to a DIFFERENT vault must NOT reconcile it against the OLD vault's base (a single global
      // base, cleared only by switchTo) — that can SILENTLY OVERWRITE local files whose new-vault copy
      // differs (decide()'s B===L→pull branch, no conflict-copy). Route a real change WITH local data through
      // the switch flow (merge = the safe union; pendingSwitch → switchTo clears the stale base), exactly
      // like the "Switch vault" action. A fresh setup / same vault / no local data adopts directly (safe).
      if (vaultChanged && await this.plugin.hasLocalData()) {
        await this.plugin.saveSettings(); // persist the creds first (switchToVault sets vaultId + pendingSwitch atomically)
        new Notice(`SelfSync: switching to '${vault}' — merging safely so nothing is lost`);
        this.close();
        await this.plugin.switchToVault(cred.vaultId, "merge");
        return;
      }
      st.vaultId = cred.vaultId;
      await this.plugin.saveSettings();
      new Notice(`SelfSync: now syncing '${vault}'`);
      this.close();
      void this.plugin.reconnect();
    } catch (e: any) { new Notice(`SelfSync: ${e?.message ?? e}`); }
  }
}
