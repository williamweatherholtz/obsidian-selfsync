// @vitest-environment happy-dom
// Behaviour tests for the guided setup wizard (src/setupwizard.ts): redeem mode, link pasting, reachability,
// login/register, forced password change, vault adoption and the finish paths.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The link parsers are real unless a test sets `parserThrows`, which makes them reject with a non-Error value.
const hooks = vi.hoisted(() => ({ parserThrows: undefined as unknown }));
vi.mock("../src/invitelink", async (orig) => {
  const real = await orig<typeof import("../src/invitelink")>();
  return { ...real, parseInviteLink: (s: string) => { if (hooks.parserThrows !== undefined) throw hooks.parserThrows; return real.parseInviteLink(s); } };
});
vi.mock("../src/connstr", async (orig) => {
  const real = await orig<typeof import("../src/connstr")>();
  return { ...real, parseSetupLink: (s: string) => { if (hooks.parserThrows !== undefined) throw hooks.parserThrows; return real.parseSetupLink(s); } };
});

import { SetupWizardModal } from "../src/setupwizard";
import { EncryptionPasswordModal } from "../src/e2eeui";
import { HttpTransport } from "../src/transport";
import { encodeShareLink } from "../src/sharelink";
import { encodeSetupLink } from "../src/connstr";
import { setE2eeBuildEnabledForTests } from "../src/e2ee/build";
import { UNSUPPORTED_BUILD_TEXT } from "../src/e2ee/flows";
import { fakePlugin, buttonByText, textByName, typeInto, inputByPlaceholder, rowByName, toggleByName, flipToggle } from "./ui-dom-harness";
import { bridgeObsidian, __notices, __opened, lastModal, text, title, settle, mount, key } from "./cov-ui-helpers";

bridgeObsidian();

const VID = "EBESExQVFhcYGRobHB0eHw==";
const SERVER = "https://sync.example";
const OTHER = "https://other.example";
const GOOD = "correct horse battery staple";
const shareLink = (over: { e2ee?: boolean; vid?: string } = {}) => encodeShareLink({ server: OTHER, token: "lt", ...over });

beforeEach(() => { __notices.length = 0; __opened.length = 0; hooks.parserThrows = undefined; setE2eeBuildEnabledForTests(true); });
afterEach(() => { vi.restoreAllMocks(); setE2eeBuildEnabledForTests(undefined); document.body.innerHTML = ""; });

function plug(settings: Record<string, unknown> = {}, over: Record<string, unknown> = {}) {
  return fakePlugin({ settings, isOwnAccount: (o: string) => o.toLowerCase() === "alice", ...over });
}
function wizard(plugin = plug(), opts: { shareLink?: string } = {}) {
  const m = mount(new SetupWizardModal(plugin.app, plugin as any, opts));
  m.onOpen();
  return { m, plugin };
}
const noticed = (s: string) => __notices.some((n) => n.includes(s));
function fill(m: any, user = "bob", pw = "pw123456") {
  typeInto(textByName(m.contentEl, "Username"), user);
  typeInto(textByName(m.contentEl, "Password"), pw);
}
const click = async (m: any, label: string) => { const b = buttonByText(m.contentEl, label); expect(b).toBeTruthy(); b.click(); await settle(); };
const select = (m: any, row: string): HTMLSelectElement => rowByName(m.contentEl, row).querySelector("select");
const choose = (sel: HTMLSelectElement, v: string) => { sel.value = v; sel.dispatchEvent(new Event("change")); };
const value = (m: any, row: string): string => (textByName(m.contentEl, row) as HTMLInputElement).value;
const newVaultBox = (m: any): HTMLInputElement => inputByPlaceholder(m.contentEl, "e.g. notes");
const linkBox = (m: any): HTMLInputElement => inputByPlaceholder(m.contentEl, "selfsync…://…");
function stubServer(vaults: string[] = ["notes", "work"]) {
  return {
    login: vi.spyOn(HttpTransport, "login").mockResolvedValue({ token: "tok", mustChange: false }),
    register: vi.spyOn(HttpTransport, "register").mockResolvedValue(undefined),
    list: vi.spyOn(HttpTransport, "listVaults").mockResolvedValue(vaults),
    create: vi.spyOn(HttpTransport, "createVault").mockResolvedValue(undefined),
  };
}
async function loggedIn(plugin = plug(), vaults: string[] = ["notes", "work"]) {
  const spies = stubServer(vaults);
  const w = wizard(plugin);
  fill(w.m, "alice");
  await click(w.m, "Log in");
  return { ...w, ...spies };
}
async function paste(m: any, link: string) {
  await click(m, "Paste a link");
  typeInto(linkBox(m), link);
  await click(m, "Use link");
}

describe("redeem mode from a share link", () => {
  it("takes the server from the link, names the expected vault id and hides the vault step", () => {
    const { m, plugin } = wizard(plug(), { shareLink: shareLink({ e2ee: true, vid: VID }) });
    expect(title(m)).toBe("Get access to a shared vault");
    expect(text(m)).toContain(`shared a vault with you on ${OTHER}`);
    expect(plugin.setExpectedVaultId).toHaveBeenCalledWith(VID);
    expect(buttonByText(m.contentEl, "Log in & get access")).toBeTruthy();
    expect(rowByName(m.contentEl, "Vault")).toBeFalsy();
    expect(buttonByText(m.contentEl, "Start syncing")).toBeFalsy();
  });

  it("an unreadable share link keeps the configured server and expects no vault id", () => {
    const { m, plugin } = wizard(plug(), { shareLink: "garbage" });
    expect(value(m, "Server URL")).toBe(SERVER);
    expect(plugin.setExpectedVaultId).not.toHaveBeenCalled();
  });

  it("a device with no stored settings starts with empty fields and focuses the server first", async () => {
    const { m } = wizard(plug({ serverUrl: undefined, username: undefined, vaultId: undefined }));
    await settle();
    expect(value(m, "Server URL")).toBe("");
    expect(value(m, "Username")).toBe("");
    expect(document.activeElement).toBe(textByName(m.contentEl, "Server URL"));
  });

  it("focuses the username when only the server is known", async () => {
    const { m } = wizard(plug({ username: "" }));
    await settle();
    expect(document.activeElement).toBe(textByName(m.contentEl, "Username"));
  });

  it("creating an account off a share link persists the session (password kept only when asked) and reconnects", async () => {
    const redeemRegister = vi.spyOn(HttpTransport, "redeemRegister").mockResolvedValue({ token: "new-tok", owner: "carol", vault: "team", perm: "read" });
    const { m, plugin } = wizard(plug({ storePassword: true }), { shareLink: shareLink() });
    choose(select(m, "Mode"), "register");
    // Any re-render (here: Test) relabels the submit button for the chosen mode.
    vi.spyOn(HttpTransport, "testConnection").mockResolvedValue(true);
    vi.spyOn(HttpTransport, "fetchBanner").mockResolvedValue("");
    await click(m, "Test");
    fill(m, "Bob");
    await click(m, "Create account & get access");
    expect(redeemRegister).toHaveBeenCalledWith(OTHER, "lt", "bob", "pw123456");
    expect(plugin.settings).toMatchObject({ serverUrl: OTHER, username: "bob", authToken: "new-tok", password: "pw123456", vaultId: "team", vaultOwner: "carol", vaultReadOnly: true });
    expect(noticed("access granted — now syncing carol/team (read-only)")).toBe(true);
    expect(m.closed).toBe(true);
    expect(plugin.reconnect).toHaveBeenCalled();
  });

  it("logging in redeems the link; with local notes a read-write share is merged, not adopted blind", async () => {
    stubServer();
    const plugin = plug({}, {
      hasLocalData: vi.fn(async () => true),
      redeemShareLink: vi.fn(async () => ({ owner: "carol", vault: "team", perm: "readWrite" })),
    });
    const { m } = wizard(plugin, { shareLink: shareLink() });
    fill(m);
    await click(m, "Log in & get access");
    expect(plugin.settings.password).toBe("");
    expect(plugin.switchToVault).toHaveBeenCalledWith("team", "merge", "carol", false);
    expect(noticed("(read-write)")).toBe(true);
  });

  it("redeeming your own vault adopts it as owned and read-write", async () => {
    stubServer();
    const { m, plugin } = wizard(plug({}, { redeemShareLink: vi.fn(async () => ({ owner: "Alice", vault: "mine", perm: "read" })) }), { shareLink: shareLink() });
    fill(m);
    await click(m, "Log in & get access");
    expect(plugin.settings.vaultId).toBe("mine");
    expect(plugin.settings.vaultOwner).toBeUndefined();
    expect(plugin.settings.vaultReadOnly).toBe(false);
    expect(noticed('now syncing your vault "mine"')).toBe(true);
  });

  it.each([
    ["an Error", new Error("link already used"), "link already used"],
    ["a bare value", "link expired", "link expired"],
  ])("a redeem rejected with %s is reported and the wizard stays open", async (_k, thrown, shown) => {
    stubServer();
    const { m } = wizard(plug({}, { redeemShareLink: vi.fn(async () => { throw thrown; }) }), { shareLink: shareLink() });
    fill(m);
    await click(m, "Log in & get access");
    expect(__notices).toContain(`SelfSync: ${shown}`);
    expect(m.closed).toBe(false);
    expect(buttonByText(m.contentEl, "Log in & get access")).toBeTruthy();
  });
});

describe("keyboard flow", () => {
  it("Enter on the server field tests it; other keys and an empty server do nothing", async () => {
    const probe = vi.spyOn(HttpTransport, "testConnection").mockResolvedValue(true);
    vi.spyOn(HttpTransport, "fetchBanner").mockResolvedValue("");
    const { m } = wizard();
    const server = textByName(m.contentEl, "Server URL") as HTMLInputElement;
    key(server, "a");
    typeInto(server, "");
    key(server, "Enter");
    await settle();
    expect(probe).not.toHaveBeenCalled();
    typeInto(server, SERVER);
    expect(key(server, "Enter").defaultPrevented).toBe(true);
    await settle();
    expect(buttonByText(m.contentEl, "Reachable ✓")).toBeTruthy();
    expect([...m.contentEl.querySelectorAll("p")].map((p: any) => p.textContent)).toContain("Reachable ✓");
  });

  it("Enter moves from username to password, and on a complete form logs in", async () => {
    const s = stubServer();
    const { m } = wizard(plug({ username: "" }));
    const user = textByName(m.contentEl, "Username") as HTMLInputElement;
    const pw = textByName(m.contentEl, "Password") as HTMLInputElement;
    key(user, "Enter");
    expect(document.activeElement).toBe(pw);
    key(pw, "Enter");
    await settle();
    expect(s.login).not.toHaveBeenCalled();
    typeInto(user, "  Alice ");
    expect(user.value).toBe("alice");
    typeInto(pw, "pw123456");
    key(pw, "Enter");
    await settle();
    expect(s.login).toHaveBeenCalledWith(SERVER, "alice", "pw123456");
    expect(rowByName(m.contentEl, "Signed in").textContent).toContain("alice ✓");
  });

  it("Enter in the new-vault box finishes only when a vault is chosen or named", async () => {
    const { m, plugin, create } = await loggedIn(plug({ vaultId: "" }), []);
    expect(text(m)).toContain("No remote vaults yet");
    const box = newVaultBox(m);
    expect(document.activeElement).toBe(box);
    key(box, "Enter");
    await settle();
    expect(plugin.reconnect).not.toHaveBeenCalled();
    typeInto(box, "Fresh");
    expect(box.value).toBe("fresh");
    key(box, "Enter");
    await settle();
    expect(create).toHaveBeenCalledWith(SERVER, "tok", "fresh");
    expect(plugin.settings.vaultId).toBe("fresh");
    expect(plugin.reconnect).toHaveBeenCalled();
  });
});

describe("reachability test", () => {
  it("shows the server's consent banner under the tick", async () => {
    vi.spyOn(HttpTransport, "testConnection").mockResolvedValue(true);
    vi.spyOn(HttpTransport, "fetchBanner").mockResolvedValue("Authorised use only");
    const { m } = wizard();
    await click(m, "Test");
    expect(text(m)).toContain("Authorised use only");
    expect(text(m)).toContain("Reachable ✓");
  });

  it.each([
    ["http://127.0.0.1:8080", "the phone itself"],
    ["https://nowhere.example", "Check the URL"],
  ])("explains why %s could not be reached", async (url, hint) => {
    vi.spyOn(HttpTransport, "testConnection").mockResolvedValue(false);
    const { m } = wizard();
    typeInto(textByName(m.contentEl, "Server URL"), url);
    await click(m, "Test");
    expect(text(m)).toContain(hint);
    expect(buttonByText(m.contentEl, "Test")).toBeTruthy();
  });

  it("asks for a URL when none is entered", async () => {
    const probe = vi.spyOn(HttpTransport, "testConnection");
    const { m } = wizard(plug({ serverUrl: "" }));
    await click(m, "Test");
    expect(noticed("enter a server URL first")).toBe(true);
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("login and account creation", () => {
  it("refuses an incomplete form", async () => {
    const s = stubServer();
    const { m } = wizard();
    await click(m, "Log in");
    expect(noticed("enter the server, username, and password")).toBe(true);
    expect(s.login).not.toHaveBeenCalled();
  });

  it("creates an account with no invite token, then signs in", async () => {
    const s = stubServer();
    const { m } = wizard();
    choose(select(m, "Mode"), "register");
    fill(m);
    await click(m, "Create & log in");
    expect(s.register).toHaveBeenCalledWith(SERVER, "bob", "pw123456", "");
    expect(rowByName(m.contentEl, "Signed in")).toBeTruthy();
  });

  it.each([
    ["login", new Error("HTTP 401"), "Wrong username or password."],
    ["register", new Error("HTTP 401"), "This server doesn't allow new accounts"],
    ["login", "socket hang up", "socket hang up"],
  ])("in %s mode turns %s into a readable message", async (mode, thrown, shown) => {
    const s = stubServer();
    s.login.mockRejectedValue(thrown);
    s.register.mockRejectedValue(thrown);
    const { m } = wizard();
    choose(select(m, "Mode"), mode);
    fill(m);
    await click(m, mode === "register" ? "Create & log in" : "Log in");
    expect(noticed(shown)).toBe(true);
    expect(rowByName(m.contentEl, "Signed in")).toBeFalsy();
  });

  it("keeps a previously configured vault when the account has it, else takes the first", async () => {
    const a = await loggedIn(plug({ vaultId: "work" }));
    expect(select(a.m, "Sync this vault to").value).toBe("work");
    vi.restoreAllMocks();
    const b = await loggedIn(plug({ vaultId: "gone" }));
    expect(select(b.m, "Sync this vault to").value).toBe("notes");
  });

  it("Sign out returns to the login form with the password cleared", async () => {
    const { m } = await loggedIn();
    await click(m, "Sign out");
    expect(value(m, "Password")).toBe("");
    expect(text(m)).toContain("Log in to choose or create a vault.");
  });

  it("closing the wizard clears its content", () => {
    const { m } = wizard();
    m.onClose();
    expect(m.contentEl.childElementCount).toBe(0);
  });
});

describe("forced password change", () => {
  async function prompted(change: () => Promise<string>) {
    const s = stubServer();
    s.login.mockResolvedValue({ token: "temp", mustChange: true });
    const changePw = vi.spyOn(HttpTransport, "changePassword").mockImplementation(change);
    const w = wizard();
    fill(w.m);
    await click(w.m, "Log in");
    expect(title(w.m)).toBe("Set a new password");
    expect(document.activeElement).toBe(textByName(w.m.contentEl, "New password"));
    return { ...w, ...s, changePw };
  }
  const enter = async (m: any, a: string, b: string) => {
    typeInto(textByName(m.contentEl, "New password"), a);
    typeInto(textByName(m.contentEl, "Confirm new password"), b);
    await click(m, "Set password & continue");
  };

  it("rejects a short or mismatched password without calling the server", async () => {
    const { m, changePw } = await prompted(async () => "fresh");
    await enter(m, "short", "short");
    expect(noticed("at least 8 characters")).toBe(true);
    await enter(m, "longenough1", "longenough2");
    expect(noticed("don't match")).toBe(true);
    expect(changePw).not.toHaveBeenCalled();
  });

  it.each([
    [new Error("password reused"), "password reused"],
    ["server said no", "server said no"],
  ])("reports a rejected change (%s) and stays on the step", async (thrown, shown) => {
    const { m, list } = await prompted(async () => { throw thrown; });
    await enter(m, "longenough1", "longenough1");
    expect(__notices).toContain(`SelfSync: ${shown}`);
    expect(title(m)).toBe("Set a new password");
    expect(list).not.toHaveBeenCalled();
  });

  it("Cancel returns to the main pane", async () => {
    const { m } = await prompted(async () => "fresh");
    await click(m, "Cancel");
    expect(title(m)).toBe("Set up SelfSync");
  });
});

describe("pasting a link", () => {
  it("Back returns to the main pane unchanged", async () => {
    const { m } = wizard();
    await click(m, "Paste a link");
    await click(m, "Back");
    expect(title(m)).toBe("Set up SelfSync");
  });

  it("a plaintext share link switches to redeem mode without expecting a vault id", async () => {
    const { m, plugin } = wizard();
    await paste(m, shareLink());
    expect(title(m)).toBe("Get access to a shared vault");
    expect(text(m)).toContain(OTHER);
    expect(plugin.setExpectedVaultId).not.toHaveBeenCalled();
  });

  it("an encrypted share link is refused on a build without encryption, and expects its id otherwise", async () => {
    setE2eeBuildEnabledForTests(false);
    const { m, plugin } = wizard();
    await paste(m, shareLink({ e2ee: true, vid: VID }));
    expect(noticed(UNSUPPORTED_BUILD_TEXT)).toBe(true);
    expect(title(m)).toBe("Paste a link");
    setE2eeBuildEnabledForTests(true);
    await click(m, "Use link");
    expect(title(m)).toBe("Get access to a shared vault");
    expect(plugin.setExpectedVaultId).toHaveBeenCalledWith(VID);
  });

  it("reports a malformed share link and a non-Error failure while applying one", async () => {
    const { m } = wizard(plug({}, { setExpectedVaultId: vi.fn(() => { throw "pin store locked"; }) }));
    await paste(m, "selfsync-share://redeem?server=https://x.example");
    expect(noticed("missing server or token")).toBe(true);
    typeInto(linkBox(m), shareLink({ e2ee: true, vid: VID }));
    await click(m, "Use link");
    expect(__notices).toContain("SelfSync: pin store locked");
  });

  it("an invite link preselects account creation and explains it", async () => {
    const { m } = wizard();
    await paste(m, `selfsync-invite://register?server=${OTHER}&token=inv`);
    expect(text(m)).toContain("account-creation link");
    expect(buttonByText(m.contentEl, "Create & log in")).toBeTruthy();
    expect(value(m, "Server URL")).toBe(OTHER);
  });

  it("reports bad invite and setup links and stays on the paste screen", async () => {
    const { m } = wizard();
    await paste(m, "selfsync-invite://register?token=only");
    expect(noticed("Invite link is missing")).toBe(true);
    typeInto(linkBox(m), "nonsense");
    await click(m, "Use link");
    expect(noticed("Not a SelfSync setup link")).toBe(true);
    hooks.parserThrows = "parser exploded";
    await click(m, "Use link");
    typeInto(linkBox(m), `selfsync-invite://register?server=${OTHER}&token=t`);
    await click(m, "Use link");
    expect(__notices.filter((n) => n === "SelfSync: parser exploded")).toHaveLength(2);
    expect(title(m)).toBe("Paste a link");
  });

  it("a setup link without a vault prefills server and user and keeps the chosen vault", async () => {
    const { m, plugin } = wizard();
    await paste(m, encodeSetupLink({ server: OTHER, user: "Dana" }));
    expect(value(m, "Server URL")).toBe(OTHER);
    expect(value(m, "Username")).toBe("dana");
    stubServer(["a", "notes"]);
    typeInto(textByName(m.contentEl, "Password"), "pw123456");
    await click(m, "Log in");
    expect(select(m, "Sync this vault to").value).toBe("notes");
    expect(plugin.settings.serverUrl).toBe(SERVER);
  });

  it("pasting a share link after signing in signs out of the old server and offers the redeem login", async () => {
    const { m, login } = await loggedIn();
    await paste(m, shareLink());
    expect(title(m)).toBe("Get access to a shared vault");
    expect(rowByName(m.contentEl, "Vault")).toBeFalsy();
    expect(buttonByText(m.contentEl, "Sign out")).toBeFalsy();
    expect(buttonByText(m.contentEl, "Log in & get access")).toBeTruthy();
    // The old server's password must not be offered to the link's server.
    expect(value(m, "Password")).toBe("");
    await click(m, "Log in & get access");
    expect(login).toHaveBeenCalledTimes(1);
  });

  it("the submit label follows the Mode dropdown, keeping what was typed", () => {
    const { m } = wizard();
    fill(m);
    choose(select(m, "Mode"), "register");
    expect(buttonByText(m.contentEl, "Create & log in")).toBeTruthy();
    expect([select(m, "Mode").value, value(m, "Username"), value(m, "Password")]).toEqual(["register", "bob", "pw123456"]);
    choose(select(m, "Mode"), "login");
    expect(buttonByText(m.contentEl, "Log in")).toBeTruthy();
    expect(buttonByText(m.contentEl, "Create & log in")).toBeFalsy();
  });
});

describe("finishing", () => {
  it("an existing vault picked from the list is adopted directly on the same server", async () => {
    const { m, plugin, create } = await loggedIn(plug({ vaultId: "notes" }));
    await click(m, "Start syncing");
    expect(create).not.toHaveBeenCalled();
    expect(plugin.switchToVault).not.toHaveBeenCalled();
    expect(plugin.settings.vaultId).toBe("notes");
    expect(noticed("now syncing 'notes'")).toBe(true);
    expect(m.closed).toBe(true);
  });

  it("choosing a different vault with local notes goes through the merge switch", async () => {
    const plugin = plug({ vaultId: "notes" }, { hasLocalData: vi.fn(async () => true) });
    const { m } = await loggedIn(plugin);
    typeInto(newVaultBox(m), "typed");
    choose(select(m, "Sync this vault to"), "work");
    await click(m, "Start syncing");
    expect(plugin.switchToVault).toHaveBeenCalledWith("work", "merge");
    expect(noticed("switching to 'work'")).toBe(true);
    expect(plugin.reconnect).not.toHaveBeenCalled();
  });

  it("the same vault name on another server counts as a change", async () => {
    const plugin = plug({ vaultId: "notes", serverUrl: OTHER }, { hasLocalData: vi.fn(async () => true) });
    stubServer();
    const { m } = wizard(plugin);
    typeInto(textByName(m.contentEl, "Server URL"), SERVER);
    fill(m, "alice");
    await click(m, "Log in");
    await click(m, "Start syncing");
    expect(plugin.switchToVault).toHaveBeenCalledWith("notes", "merge");
  });

  it("asks for a vault when none is picked or named", async () => {
    const { m, plugin } = await loggedIn(plug({ vaultId: "" }), []);
    await click(m, "Start syncing");
    expect(noticed("pick or name a vault")).toBe(true);
    expect(plugin.reconnect).not.toHaveBeenCalled();
  });

  it("rejects an illegal new vault name", async () => {
    const { m, create } = await loggedIn();
    typeInto(newVaultBox(m), "has space");
    await click(m, "Start syncing");
    expect(noticed("vault name — lowercase")).toBe(true);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    [new Error("quota exceeded"), "quota exceeded"],
    ["disk full", "disk full"],
  ])("reports a failed vault creation (%s) and stays open", async (thrown, shown) => {
    const { m, create } = await loggedIn();
    create.mockRejectedValue(thrown);
    typeInto(newVaultBox(m), "extra");
    await click(m, "Start syncing");
    expect(__notices).toContain(`SelfSync: ${shown}`);
    expect(m.closed).toBe(false);
  });

  it("the expected vault id applies only to the vault the setup link named", async () => {
    stubServer();
    const link = encodeSetupLink({ server: SERVER, user: "alice", vault: "work", e2ee: true, vid: VID });
    const a = wizard(plug({ vaultId: "" }));
    await paste(a.m, link);
    fill(a.m, "alice");
    await click(a.m, "Log in");
    await click(a.m, "Start syncing");
    expect(a.plugin.setExpectedVaultId).toHaveBeenLastCalledWith(VID, "", "work");

    const b = wizard(plug({ vaultId: "" }));
    await paste(b.m, link);
    fill(b.m, "alice");
    await click(b.m, "Log in");
    choose(select(b.m, "Sync this vault to"), "notes");
    await click(b.m, "Start syncing");
    expect(b.plugin.setExpectedVaultId).toHaveBeenLastCalledWith(undefined, "", "notes");
  });
});

describe("finishing with a new encrypted vault", () => {
  async function encryptedCreate(over: Record<string, unknown> = {}) {
    const w = await loggedIn(plug({ vaultId: "" }, over));
    typeInto(newVaultBox(w.m), "sealed");
    flipToggle(toggleByName(w.m.contentEl, "Encrypt the new vault"));
    return w;
  }
  async function submitPassword() {
    const pm = lastModal();
    expect(pm).toBeInstanceOf(EncryptionPasswordModal);
    typeInto(textByName(pm.contentEl, "Encryption password"), GOOD);
    typeInto(textByName(pm.contentEl, "Confirm encryption password"), GOOD);
    await click(pm, "Encrypt and continue");
    return pm;
  }

  it("creates through the password dialog and then syncs the new vault", async () => {
    const createEncryptedVault = vi.fn(async () => {});
    const { m, plugin, create } = await encryptedCreate({ createEncryptedVault });
    await click(m, "Start syncing");
    await submitPassword();
    expect(createEncryptedVault).toHaveBeenCalledWith("sealed", GOOD, expect.any(Function));
    expect(create).not.toHaveBeenCalled();
    expect(plugin.settings.vaultId).toBe("sealed");
    expect(plugin.reconnect).toHaveBeenCalled();
  });

  it.each([
    [new Error("argon2 out of memory"), "argon2 out of memory"],
    ["network gone", "network gone"],
  ])("shows another create failure (%s) unchanged, and cancelling restores the session", async (thrown, shown) => {
    const { m, plugin } = await encryptedCreate({ createEncryptedVault: vi.fn(async () => { throw thrown; }) });
    plugin.settings.authToken = "previous";
    await click(m, "Start syncing");
    const pm = await submitPassword();
    expect(text(pm)).toContain(shown);
    expect(text(pm)).not.toContain("already exists");
    await click(pm, "Cancel");
    expect(plugin.settings.authToken).toBe("previous");
    expect(plugin.settings.vaultId).toBe("");
    expect(plugin.reconnect).not.toHaveBeenCalled();
  });

  it("is refused on a build without encryption", async () => {
    const createEncryptedVault = vi.fn(async () => {});
    const { m, create } = await encryptedCreate({ createEncryptedVault });
    setE2eeBuildEnabledForTests(false);
    await click(m, "Start syncing");
    expect(noticed(UNSUPPORTED_BUILD_TEXT)).toBe(true);
    expect(__opened).toHaveLength(0);
    expect(create).not.toHaveBeenCalled();
  });
});
