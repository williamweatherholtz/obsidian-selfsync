// @vitest-environment happy-dom
// Behaviour tests for the E2EE dialogs, the push/pull preview, the confirm/prompt modals and the config
// conflict modal.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EncryptionPasswordModal, JoinVaultModal, RecreateVaultModal, CreateConflictModal } from "../src/e2eeui";
import { PushPreviewModal, pushPreviewModal } from "../src/pushpreviewmodal";
import { confirmModal, promptModal } from "../src/confirm";
import { ConfigConflictModal } from "../src/configconflict";
import type { PluginPushPreview, FileChangeView, DiffLine } from "../src/pushpreview";
import { setE2eeBuildEnabledForTests } from "../src/e2ee/build";
import { UNSUPPORTED_BUILD_TEXT } from "../src/e2ee/flows";
import { fakePlugin, makeApp, buttonByText, textByName, typeInto, toggleByName, rowByName } from "./ui-dom-harness";
import { bridgeObsidian, __notices, __opened, lastModal, text, title, settle, mount, key, deferred } from "./cov-ui-helpers";

bridgeObsidian();
beforeEach(() => { __notices.length = 0; __opened.length = 0; setE2eeBuildEnabledForTests(true); });
afterEach(() => { setE2eeBuildEnabledForTests(undefined); document.body.innerHTML = ""; });

const GOOD = "correct horse battery staple";
const click = async (m: any, label: string) => { const b = buttonByText(m.contentEl, label); expect(b).toBeTruthy(); b.click(); await settle(); };

describe("EncryptionPasswordModal", () => {
  function open(work: any, onCancel = vi.fn()) {
    const m = mount(new EncryptionPasswordModal(makeApp(), "login", work, { title: "Set it", intro: "Intro text", onCancel }));
    m.open();
    typeInto(textByName(m.contentEl, "Encryption password"), GOOD);
    typeInto(textByName(m.contentEl, "Confirm encryption password"), GOOD);
    return { m, onCancel };
  }

  it("uses the caller's title and intro, focuses the first field and shows progress", async () => {
    const d = deferred();
    let report!: (f: number) => void;
    const work = vi.fn((_p: string, progress: (f: number) => void) => { report = progress; return d.promise; });
    const { m, onCancel } = open(work);
    await settle();
    expect(title(m)).toBe("Set it");
    expect(text(m)).toContain("Intro text");
    expect(document.activeElement).toBe(textByName(m.contentEl, "Encryption password"));
    await click(m, "Encrypt and continue");
    expect(text(m)).toContain("Deriving the key… (this takes a few seconds)");
    report(0.426);
    expect(text(m)).toContain("Deriving the key… 43%");
    await click(m, "Encrypt and continue");
    expect(work).toHaveBeenCalledTimes(1);
    d.resolve(); await settle();
    expect(m.closed).toBe(true);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("dismissed mid-derivation, a later success does not report a cancel", async () => {
    const d = deferred();
    const { m, onCancel } = open(() => d.promise);
    await click(m, "Encrypt and continue");
    m.close();
    expect(onCancel).not.toHaveBeenCalled();
    d.resolve(); await settle();
    expect(onCancel).not.toHaveBeenCalled();
    expect(__notices).toHaveLength(0);
  });

  it.each([
    [new Error("out of memory"), "out of memory"],
    ["worker died", "worker died"],
  ])("dismissed mid-derivation, a failure (%s) is raised as a notice and settles the caller", async (thrown, shown) => {
    const d = deferred();
    const { m, onCancel } = open(() => d.promise);
    await click(m, "Encrypt and continue");
    m.close();
    d.reject(thrown); await settle();
    expect(__notices).toEqual([`SelfSync: ${shown}`]);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

describe("JoinVaultModal", () => {
  function open(work: any, opts: any = {}) {
    const m = mount(new JoinVaultModal(makeApp(), work, opts));
    m.open();
    return { m, input: textByName(m.contentEl, "Encryption password") as HTMLInputElement };
  }

  it("uses default or caller text and focuses the password field", async () => {
    const a = open(async () => {});
    expect(title(a.m)).toBe("Join an encrypted vault");
    expect(text(a.m)).toContain("This vault is end-to-end encrypted");
    await settle();
    expect(document.activeElement).toBe(a.input);
    const b = open(async () => {}, { title: "Re-enrol", intro: "Key changed." });
    expect(title(b.m)).toBe("Re-enrol");
    expect(text(b.m)).toContain("Key changed.");
    await click(b.m, "Cancel");
    expect(b.m.closed).toBe(true);
    expect(b.m.contentEl.childElementCount).toBe(0);
  });

  it("submits on Enter only, once at a time, with progress", async () => {
    const d = deferred();
    let report!: (f: number) => void;
    const work = vi.fn((_p: string, progress: (f: number) => void) => { report = progress; return d.promise; });
    const { m, input } = open(work);
    typeInto(input, "pw");
    key(input, "a");
    expect(work).not.toHaveBeenCalled();
    expect(key(input, "Enter").defaultPrevented).toBe(true);
    key(input, "Enter");
    await settle();
    expect(work).toHaveBeenCalledTimes(1);
    report(0.5);
    expect(text(m)).toContain("Checking the password… 50%");
    d.resolve(); await settle();
    expect(m.closed).toBe(true);
  });

  it.each([
    [new Error("HTTP 503"), "HTTP 503"],
    ["offline", "offline"],
  ])("shows a non-keyring failure (%s) inline", async (thrown, shown) => {
    const { m, input } = open(async () => { throw thrown; });
    typeInto(input, "pw");
    await click(m, "Join");
    expect(text(m)).toContain(shown);
    expect(m.closed).toBe(false);
  });
});

describe("RecreateVaultModal", () => {
  it.each([
    [true, true, "Locked on"],
    [false, true, "There is no recovery"],
    [false, false, UNSUPPORTED_BUILD_TEXT],
  ])("pinned=%s build=%s describes the Encrypt option and answers undefined on Cancel", (pinned, build, desc) => {
    setE2eeBuildEnabledForTests(build);
    const answer = vi.fn();
    const m = new RecreateVaultModal(makeApp(), "notes", pinned, answer) as any;
    m.open();
    expect(rowByName(m.contentEl, "Encrypt the vault").textContent).toContain(desc);
    expect(toggleByName(m.contentEl, "Encrypt the vault").checked).toBe(pinned);
    buttonByText(m.contentEl, "Cancel").click();
    expect(answer.mock.calls).toEqual([[undefined]]);
  });
});

describe("CreateConflictModal", () => {
  const open = (decision: any, actions: any) => { const m = new CreateConflictModal(makeApp(), "notes", decision, actions) as any; m.open(); return m; };

  it.each([
    [new Error("delete refused"), "delete refused"],
    ["boom", "boom"],
  ])("reports a failed delete-and-retry (%s)", async (thrown, shown) => {
    const onCancel = vi.fn();
    const m = open({ kind: "delete" }, { join: vi.fn(), deleteThenRetry: async () => { throw thrown; }, onCancel });
    await click(m, "Delete it on the server and create encrypted");
    expect(__notices).toEqual([`SelfSync: ${shown}`]);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("Cancel on the delete offer deletes nothing and reports the cancel; upgradeServer closes", async () => {
    const onCancel = vi.fn(), deleteThenRetry = vi.fn(async () => {});
    const m = open({ kind: "delete" }, { join: vi.fn(), deleteThenRetry, onCancel });
    await click(m, "Cancel");
    expect(deleteThenRetry).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledTimes(1);
    const u = open({ kind: "upgradeServer", minVersion: "9.9.9" }, { join: vi.fn(), deleteThenRetry });
    await click(u, "Close");
    expect(u.closed).toBe(true);
  });
});

function preview(over: Partial<PluginPushPreview> = {}): PluginPushPreview {
  return {
    direction: "push", name: "Dataview", fromLabel: "here", toLabel: "there",
    changes: [{ path: ".obsidian/plugins/dataview/data.json", op: "overwrite" }],
    loadDiff: async () => [],
    ...over,
  };
}
function openPreview(over: Partial<PluginPushPreview> = {}) {
  const done = vi.fn();
  const m = new PushPreviewModal(makeApp(), preview(over), done) as any;
  m.open();
  return { m, done };
}
const toggle = (m: any) => m.contentEl.querySelector("a") as HTMLAnchorElement;
const box = (m: any) => m.contentEl.querySelector("pre") as HTMLElement;

describe("PushPreviewModal", () => {
  it("a pull is titled and confirmed as Pull", () => {
    const { m, done } = openPreview({ direction: "pull" });
    expect(title(m)).toBe("Pull Dataview?");
    buttonByText(m.contentEl, "Pull").click();
    expect(done.mock.calls).toEqual([[true]]);
  });

  it.each<[FileChangeView["op"], string]>([
    ["create", "1 file change — 1 added."],
    ["delete", "1 file change — 1 removed."],
    ["overwrite", "1 file change — 1 overwritten."],
  ])("summarises a lone %s without the other counts", (op, summary) => {
    const { m } = openPreview({ changes: [{ path: "a.json", op }] });
    expect(text(m)).toContain(summary);
  });

  it("in sync: no file list and a disabled confirm", () => {
    const { m } = openPreview({ changes: [] });
    expect(text(m)).toContain("Already in sync");
    expect(buttonByText(m.contentEl, "Push").disabled).toBe(true);
    expect(toggle(m)).toBeNull();
  });

  it("shows provenance from whatever is known, and full paths outside a plugin folder", () => {
    const { m } = openPreview({ changes: [
      { path: "styles/a.css", op: "overwrite", mtime: 1000000000000 },
      { path: "b.json", op: "delete", author: "will" },
    ] });
    expect(text(m)).toContain("styles/a.css");
    const prov = [...m.contentEl.querySelectorAll("div")].map((d: any) => d.textContent).filter((t: string) => t.startsWith("on server:"));
    expect(prov).toHaveLength(2);
    const when = new Date(1000000000000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    expect(prov[0]).toBe(`on server: ${when}`); // time only: nobody is recorded as the writer
    expect(prov[1]).toBe("on server: will");
  });

  it("toggles the diff open and shut, loading it once", async () => {
    const lines: DiffLine[] = [{ type: "same", text: "ctx" } as any, { type: "add", text: "new" }, { type: "del", text: "old" }];
    const loadDiff = vi.fn(async () => lines);
    const { m } = openPreview({ loadDiff });
    toggle(m).click(); await settle();
    expect([...box(m).children].map((c) => c.textContent)).toEqual(["  ctx", "+ new", "- old"]);
    expect(box(m).children[0].getAttribute("style")).toContain("--text-muted");
    expect(toggle(m).textContent).toBe("Hide diff");
    toggle(m).click(); await settle();
    expect(box(m).style.display).toBe("none");
    expect(toggle(m).textContent).toBe("Show diff");
    toggle(m).click(); await settle();
    expect(box(m).style.display).toBe("block");
    expect(loadDiff).toHaveBeenCalledTimes(1);
  });

  it.each<[string, () => Promise<any>, string]>([
    ["binary", async () => "binary", "(binary file — no text diff)"],
    ["too large", async () => "too-large", "(too large to show a diff)"],
    ["empty", async () => [], "(no line-level changes)"],
    ["an Error", async () => { throw new Error("gone"); }, "(couldn't load the diff: gone)"],
    ["a bare rejection", async () => { throw "nope"; }, "(couldn't load the diff: nope)"],
  ])("explains a diff that is %s", async (_k, loadDiff, shown) => {
    const { m } = openPreview({ loadDiff });
    toggle(m).click(); await settle();
    expect(box(m).textContent).toBe(shown);
  });

  it("the helper resolves true on confirm and false on dismissal", async () => {
    const yes = pushPreviewModal(makeApp(), preview());
    buttonByText(lastModal().contentEl, "Push").click();
    expect(await yes).toBe(true);
    const no = pushPreviewModal(makeApp(), preview());
    lastModal().close();
    expect(await no).toBe(false);
  });
});

describe("confirmModal and promptModal", () => {
  it("confirm resolves true only from its button", async () => {
    const p = confirmModal(makeApp(), { title: "T", body: "B", confirmText: "Wipe", warn: true });
    buttonByText(lastModal().contentEl, "Wipe").click();
    expect(await p).toBe(true);
    const q = confirmModal(makeApp(), { title: "T", body: "B" });
    buttonByText(lastModal().contentEl, "Cancel").click();
    expect(await q).toBe(false);
  });

  it("prompt returns the trimmed text from OK, with empty defaults", async () => {
    const p = promptModal(makeApp(), { title: "Name", body: "Which?" });
    const m = lastModal();
    const input = m.contentEl.querySelector("input") as HTMLInputElement;
    expect([input.value, input.placeholder, title(m)]).toEqual(["", "", "Name"]);
    typeInto(input, "  hello ");
    buttonByText(m.contentEl, "OK").click();
    expect(await p).toBe("hello");
  });

  it("prompt takes initial text, placeholder and label; Enter submits but other keys do not", async () => {
    const p = promptModal(makeApp(), { title: "T", body: "B", initial: "seed ", placeholder: "ph", confirmText: "Save" });
    const m = lastModal();
    const input = m.contentEl.querySelector("input") as HTMLInputElement;
    expect([input.value, input.placeholder]).toEqual(["seed ", "ph"]);
    expect(buttonByText(m.contentEl, "Save")).toBeTruthy();
    key(input, "x");
    expect(m.closed).toBe(false);
    key(input, "Enter");
    expect(await p).toBe("seed");
    expect(m.closed).toBe(true);
  });

  it("prompt resolves null when cancelled", async () => {
    const p = promptModal(makeApp(), { title: "T", body: "B", initial: "x" });
    buttonByText(lastModal().contentEl, "Cancel").click();
    expect(await p).toBeNull();
  });
});

describe("ConfigConflictModal", () => {
  const PATH = ".obsidian/app.json";
  async function open(over: any = {}) {
    const plugin = fakePlugin({ settings: { configConflicts: [PATH] }, ...over });
    const m = new ConfigConflictModal(plugin.app, plugin as any) as any;
    m.open();
    await settle();
    return { m, plugin };
  }

  it.each([
    [{ local: true, remote: false }, "On this device, not on the server's version."],
    [{ local: false, remote: true }, "On the server's version, not on this device."],
    [{ local: true, remote: true }, "Differs across your devices."],
  ])("says which side has the file (%o)", async (sides, desc) => {
    const { m } = await open({ configConflictSides: async () => sides });
    expect(text(m)).toContain(desc);
  });

  it("all clear offers Close", async () => {
    const { m } = await open({ getConfigConflicts: () => [] });
    await click(m, "Close");
    expect(m.closed).toBe(true);
  });

  it("refuses to resolve if a pass started after the buttons were drawn", async () => {
    const { m, plugin } = await open();
    plugin.busy = { busy: true, label: "Analyzing files…", reason: "Sync running" };
    await click(m, "Use this device's");
    expect(__notices).toEqual(["SelfSync: Sync running — try again when it finishes"]);
    expect(plugin.resolveConfigGroup).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, "SelfSync: resolved "],
    [new Error("write failed"), "SelfSync: write failed"],
    ["vault read-only", "SelfSync: vault read-only"],
  ])("reports the outcome of resolving (%s) and re-renders", async (thrown, shown) => {
    const resolveConfigGroup = vi.fn(async () => { if (thrown) throw thrown; });
    const { m } = await open({ resolveConfigGroup });
    await click(m, "Use the server's version");
    expect(resolveConfigGroup).toHaveBeenCalledWith([PATH], "remote");
    expect(__notices[0].startsWith(shown)).toBe(true);
    expect(buttonByText(m.contentEl, "Use the server's version")).toBeTruthy();
  });
});
