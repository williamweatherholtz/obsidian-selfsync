// @vitest-environment happy-dom
// The Resolve-conflicts modal on its failure and edge routes: unreadable conflicts, oversize files,
// refused or failed resolutions, and the wait for the upload to settle.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { NoteConflictModal } from "../src/noteconflict";
import { fakePlugin, buttonByText, flush } from "./ui-dom-harness";
import { __notices } from "./obsidian-stub";

const pair = { copy: "note (conflict).md", original: "note.md" };
const seed = (over: any = {}, conflicts = [pair]) => fakePlugin({ settings: { noteConflicts: [...conflicts] }, ...over });
const open = async (plugin: any) => {
  const m = new NoteConflictModal(plugin.app, plugin);
  m.onOpen();
  await flush();
  return m;
};
const text = (m: NoteConflictModal) => (m as any).contentEl.textContent as string;
const button = (m: NoteConflictModal, label: string) => buttonByText((m as any).contentEl, label);

beforeEach(() => { __notices.length = 0; });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("loading", () => {
  it.each([
    [new Error("index broken"), "Couldn't load conflicts: index broken"],
    ["raw failure", "Couldn't load conflicts: raw failure"],
  ])("shows why the list could not be read (%s)", async (thrown, message) => {
    const m = await open(seed({ listNoteConflicts: () => { throw thrown; } }));
    expect(text(m)).toContain(message);
    button(m, "Close").click();
    expect((m as any).closed).toBe(true);
  });

  it("redraws after the background sweep clears conflicts", async () => {
    const plugin = seed();
    plugin.dismissCosmeticConflicts = vi.fn(async () => { plugin.settings.noteConflicts = []; return 1; });
    const m = await open(plugin);
    expect(text(m)).toContain("No conflicts to resolve");
  });

  it("keeps the rendered conflict when the sweep fails", async () => {
    const m = await open(seed({ dismissCosmeticConflicts: async () => { throw new Error("sweep"); } }));
    expect(button(m, "Keep both")).toBeTruthy();
  });
});

describe("files that cannot be diffed", () => {
  it("shows size and date for a file too large to diff, without reading it", async () => {
    const plugin = seed(
      { fileStat: vi.fn((p: string) => (p === pair.original ? { size: 5 * 1048576, mtime: 86_400_000 } : null)) },
      [pair, { copy: "b (conflict).md", original: "b.md" }],
    );
    const m = await open(plugin);
    expect(text(m)).toContain("2 files to resolve");
    expect(text(m)).toContain("too large to diff (5.0 MB)");
    expect(text(m)).toContain("other device's version: 5.0 MB, modified");
    expect(text(m)).toContain("this device's version: size unknown");
    expect(plugin.readTextOrEmpty).not.toHaveBeenCalled();
  });

  it("treats a binary with no stats as a binary of unknown size and still offers the choice", async () => {
    const plugin = seed({ fileStat: () => null }, [{ copy: "a (conflict).mp4", original: "a.mp4" }]);
    const m = await open(plugin);
    expect(text(m)).toContain("1 file to resolve");
    expect(text(m)).toContain("a binary file");
    button(m, "Keep − other device's").click();
    await flush();
    expect(plugin.resolveNoteConflict).toHaveBeenCalledWith("a (conflict).mp4", "a.mp4", "theirs", undefined, expect.any(Function));
  });
});

describe("the diff", () => {
  const sides = (theirs: string, mine: string) =>
    ({ readTextOrEmpty: async (p: string) => (p === pair.original ? theirs : mine) });

  it("counts the conflicts and says how many diff lines were cut off", async () => {
    const theirs = Array.from({ length: 450 }, (_, i) => `line ${i}`).join("\n");
    const m = await open(seed(sides(theirs, "other"), [pair, { copy: "b (conflict).md", original: "b.md" }]));
    expect(text(m)).toContain("2 files to resolve");
    expect(text(m)).toContain("… (51 more lines)");
  });

  it("copies context lines verbatim and reveals invisible characters on changed ones", async () => {
    const written: string[] = [];
    vi.stubGlobal("navigator", { clipboard: { writeText: async (s: string) => { written.push(s); } } });
    const m = await open(seed(sides("same\t\nold\t", "same\t\nnew")));
    button(m, "Copy both versions").click();
    await flush();
    expect(written[0]).toContain("  same\t\n- old→\n+ new");
    expect(__notices).toEqual(["SelfSync: conflict copied — both versions and the diff"]);
  });
});

describe("resolving", () => {
  it("ignores a second tap while the first is still in flight", async () => {
    let finish!: (ok: boolean) => void;
    const resolveNoteConflict = vi.fn(() => new Promise<boolean>((r) => { finish = r; }));
    const m = await open(seed({ resolveNoteConflict }));
    const both = button(m, "Keep both");
    both.click();
    both.disabled = false; // even a tap that gets past the disabled attribute
    both.click();
    expect(resolveNoteConflict).toHaveBeenCalledTimes(1);
    finish(false);
    await flush();
  });

  it("refuses while the engine is busy and says why", async () => {
    const plugin = seed();
    const m = await open(plugin);
    const both = button(m, "Keep both");
    plugin.busy = { busy: true, label: "Analyzing files…", reason: "SelfSync is connecting" };
    both.click();
    await flush();
    expect(plugin.resolveNoteConflict).not.toHaveBeenCalled();
    expect(__notices).toEqual(["SelfSync: SelfSync is connecting — try again when it finishes"]);
  });

  it("re-renders for review when the other side changed since the preview", async () => {
    const plugin = seed({ resolveNoteConflict: vi.fn(async () => false) });
    const m = await open(plugin);
    const reads = plugin.readTextOrEmpty.mock.calls.length;
    button(m, "Keep + this device's").click();
    await flush();
    expect(plugin.readTextOrEmpty.mock.calls.length).toBeGreaterThan(reads);
    expect(button(m, "Keep + this device's").disabled).toBe(false);
  });

  it.each([
    [new Error("disk full"), "SelfSync: disk full"],
    ["denied", "SelfSync: denied"],
  ])("reports a failed resolution (%s) and leaves the conflict to retry", async (thrown, notice) => {
    const m = await open(seed({ resolveNoteConflict: async () => { throw thrown; } }));
    button(m, "Keep both").click();
    await flush();
    expect(__notices).toEqual([notice]);
    expect(button(m, "Keep both")).toBeTruthy();
  });

  it("does not redraw into a modal that was closed during the resolution", async () => {
    let finish!: (ok: boolean) => void;
    const m = await open(seed({ resolveNoteConflict: () => new Promise<boolean>((r) => { finish = r; }) }));
    button(m, "Keep both").click();
    m.onClose();
    finish(false);
    await flush();
    expect(text(m)).toBe("");
  });

  it("waits for a busy engine to settle before reporting success", async () => {
    vi.useFakeTimers();
    const plugin = seed();
    plugin.resolveNoteConflict = vi.fn(async () => { plugin.busy = { busy: true, label: "", reason: "" }; return true; });
    const m = await open(plugin);
    const both = button(m, "Keep both");
    both.click();
    await vi.advanceTimersByTimeAsync(2000);
    expect(both.textContent).toBe("Updating the server…");
    expect(__notices).toEqual([]);
    plugin.busy = { busy: false, label: "", reason: "" };
    plugin.fireBusy();
    await flush();
    expect(__notices).toEqual(["SelfSync: resolved note.md"]);
    expect(plugin._busyListeners.size).toBe(1); // only the redrawn modal's gate is still subscribed
  });

  it("gives up waiting on an engine that stays busy after the cap", async () => {
    vi.useFakeTimers();
    const plugin = seed();
    plugin.resolveNoteConflict = vi.fn(async () => { plugin.busy = { busy: true, label: "wait", reason: "r" }; return true; });
    const m = await open(plugin);
    button(m, "Keep both").click();
    await vi.advanceTimersByTimeAsync(7900);
    expect(__notices).toEqual([]);
    await vi.advanceTimersByTimeAsync(300);
    expect(__notices).toEqual(["SelfSync: resolved note.md"]);
  });
});

describe("open both to merge", () => {
  it.each([
    [new Error("no editor"), "SelfSync: no editor"],
    ["nope", "SelfSync: nope"],
  ])("reports a failure to open (%s) and still closes", async (thrown, notice) => {
    const m = await open(seed({ resolveNoteConflict: async () => { throw thrown; } }));
    button(m, "Open both to merge").click();
    await flush();
    expect(__notices).toEqual([notice]);
    expect((m as any).closed).toBe(true);
  });

  it("opens the pair only once on a double tap", async () => {
    const resolveNoteConflict = vi.fn(async () => true);
    const m = await open(seed({ resolveNoteConflict }));
    const merge = button(m, "Open both to merge");
    merge.click();
    merge.click();
    await flush();
    expect(resolveNoteConflict).toHaveBeenCalledTimes(1);
  });
});
