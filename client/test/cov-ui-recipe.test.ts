// @vitest-environment happy-dom
// Behaviour tests for the composition-recipe import dialog (src/recipeui.ts).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
// The codec is real unless a test sets `parseThrows`, which makes parsing reject with a non-Error value.
const hooks = vi.hoisted(() => ({ parseThrows: undefined as unknown }));
vi.mock("../src/composition-recipe", async (orig) => {
  const real = await orig<typeof import("../src/composition-recipe")>();
  return { ...real, parseCompositionRecipe: (s: string) => { if (hooks.parseThrows !== undefined) throw hooks.parseThrows; return real.parseCompositionRecipe(s); } };
});
import { RecipeImportModal, type RecipeImportHost } from "../src/recipeui";
import { encodeCompositionRecipe } from "../src/composition-recipe";
import type { Mount } from "../src/mounts";
import { makeApp, buttonByText, typeInto, rows, flipToggle } from "./ui-dom-harness";
import { bridgeObsidian, __notices, text, settle } from "./cov-ui-helpers";

bridgeObsidian();
beforeEach(() => { __notices.length = 0; hooks.parseThrows = undefined; });
afterEach(() => vi.restoreAllMocks());

const SERVER = "https://sync.example";
const mnt = (owner: string, vaultId: string, mountPoint: string, direction: "pull" | "sync" = "pull", sourcePath = ""): Mount =>
  ({ source: { owner, vaultId, sourcePath }, mountPoint, direction });
const recipe = (mounts: Mount[], server = SERVER) => encodeCompositionRecipe(mounts, server, "carol");

type Settings = RecipeImportHost["settings"];
function host(settings: Partial<Settings> = {}, grants: [string, string, string][] = [["carol", "team", "readWrite"]]) {
  return {
    settings: { username: "alice", serverUrl: SERVER, vaultId: "notes", vaultOwner: "", mounts: [] as Mount[], ...settings },
    listSharedVaults: vi.fn(async () => grants.map(([owner, vault, perm]) => ({ owner, vault, perm: perm as any }))),
    addMount: vi.fn(async (_m: Mount) => {}),
  };
}
async function open(h: ReturnType<typeof host>, initial?: string) {
  const onDone = vi.fn();
  const m = new RecipeImportModal(makeApp(), h as any, onDone, initial);
  await m.onOpen();
  return { m: m as any, onDone };
}
const importButton = (m: any): HTMLButtonElement =>
  [...m.contentEl.querySelectorAll("button")].find((b: any) => /^Import [0-9]/.test(b.textContent)) as HTMLButtonElement;
const row = (m: any, name: string): any => rows(m.contentEl).find((r) => r.querySelector(".setting-item-name")?.textContent === name);
const dropdown = (m: any, name: string) => row(m, name).querySelector("select") as HTMLSelectElement;
const choose = (sel: HTMLSelectElement, v: string) => { sel.value = v; sel.dispatchEvent(new Event("change")); };
const folder = (m: any, name: string) => row(m, name).querySelector('input[type="text"]') as HTMLInputElement;

describe("paste step", () => {
  it("requires sign-in before a recipe can be pasted", async () => {
    const { m, onDone } = await open(host({ username: "" }), recipe([mnt("carol", "team", "Team")]));
    expect(text(m)).toContain("Sign in to your server first");
    expect(m.contentEl.querySelector("textarea")).toBeNull();
    buttonByText(m.contentEl, "Close").click();
    expect(m.closed).toBe(true);
    expect(onDone).not.toHaveBeenCalled();
  });

  it("shows a parse error inline, clears it on retry, and moves to review for a good recipe", async () => {
    const { m } = await open(host());
    const area = m.contentEl.querySelector("textarea") as HTMLTextAreaElement;
    typeInto(area, "hello");
    buttonByText(m.contentEl, "Review recipe").click(); await settle();
    expect(text(m)).toContain("doesn't look like a SelfSync composition recipe");
    typeInto(area, recipe([mnt("carol", "team", "Team")]));
    buttonByText(m.contentEl, "Review recipe").click(); await settle();
    expect(importButton(m).textContent).toBe("Import 1 mount(s)");
  });

  it("shows a non-Error failure of the review as text", async () => {
    const { m } = await open(host());
    hooks.parseThrows = "parser crashed";
    buttonByText(m.contentEl, "Review recipe").click(); await settle();
    expect(text(m)).toContain("parser crashed");
  });

  it("keeps the paste step and shows the error when the configured server URL cannot be read", async () => {
    const { m } = await open(host({ serverUrl: "sync.example" }));
    typeInto(m.contentEl.querySelector("textarea"), recipe([mnt("carol", "team", "Team")]));
    buttonByText(m.contentEl, "Review recipe").click(); await settle();
    expect(m.contentEl.querySelector("textarea")).toBeTruthy();
    expect(text(m)).toContain("Invalid URL");
  });

  it.each([
    ["a bad recipe", {}, "hello", "doesn't look like a SelfSync composition recipe"],
    ["a bad server URL", { serverUrl: "sync.example" }, recipe([mnt("carol", "team", "Team")]), "Invalid URL"],
  ])("opened with a recipe, %s shows the paste step with the error", async (_n, settings, initial, message) => {
    const { m } = await open(host(settings), initial);
    expect(m.contentEl.querySelector("textarea")).toBeTruthy();
    expect(text(m)).toContain(message);
  });

  it("Cancel closes without applying", async () => {
    const { m, onDone } = await open(host());
    buttonByText(m.contentEl, "Cancel").click();
    expect(m.closed).toBe(true);
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe("review step", () => {
  it("explains every skipped entry and lists ready ones first", async () => {
    const h = host({ mounts: [mnt("carol", "team", "Dup")] });
    const { m } = await open(h, recipe([
      mnt("dave", "secret", "Secret"),
      mnt("alice", "notes", "Self"),
      mnt("carol", "team", "Dup"),
      mnt("carol", "team", "Fresh", "pull", "docs"),
    ]));
    const names = rows(m.contentEl).map((r) => r.querySelector(".setting-item-name")?.textContent).filter(Boolean);
    expect(names[0]).toBe("carol/team/docs");
    expect(text(m)).toContain("you don't have access to dave/secret");
    expect(text(m)).toContain("can't be mounted into itself");
    expect(text(m)).toContain("already mounted here");
    expect(row(m, "alice/notes (whole vault)")).toBeTruthy(); // own vault keeps the account name
    expect(row(m, "dave/secret (whole vault)").style.opacity).toBe("0.6");
    expect(importButton(m).textContent).toBe("Import 1 mount(s)");
  });

  it("when grants cannot be fetched it says so and offers nothing", async () => {
    const h = host();
    h.listSharedVaults.mockRejectedValue(new Error("offline"));
    const { m } = await open(h, recipe([mnt("carol", "team", "Team")]));
    expect(text(m)).toContain("you may be offline");
    expect(text(m)).toContain("couldn't verify access to carol/team");
    expect(text(m)).toContain("None of these mounts can be added");
    expect(importButton(m).disabled).toBe(true);
    expect(importButton(m).textContent).toBe("Import 0 mount(s)");
  });

  it("warns when the recipe was made for another server", async () => {
    const { m } = await open(host(), recipe([mnt("carol", "team", "Team")], "https://elsewhere.example"));
    expect(text(m)).toContain("made for https://elsewhere.example, but you're signed in to https://sync.example");
  });

  it("works with a settings object that has no server, vault or mounts yet", async () => {
    const h = host({ serverUrl: undefined, vaultId: undefined, vaultOwner: undefined, mounts: undefined });
    const { m } = await open(h, recipe([mnt("carol", "team", "Team")], "https://elsewhere.example"));
    expect(text(m)).not.toContain("made for");
    expect(importButton(m).disabled).toBe(false);
    importButton(m).click(); await settle();
    expect(h.addMount).toHaveBeenCalledTimes(1);
  });

  it("offers Sync only for a writable source, and warns before uploading into someone else's", async () => {
    const h = host({}, [["carol", "team", "readWrite"], ["dave", "ro", "read"]]);
    const { m } = await open(h, recipe([
      mnt("carol", "team", "Team", "sync"),
      mnt("dave", "ro", "Ro", "sync"),
      mnt("alice", "other", "Mine", "sync"),
    ]));
    const team = dropdown(m, "carol/team (whole vault)");
    expect(team.value).toBe("pull");
    expect([...team.options].map((o) => o.value)).toEqual(["pull", "sync"]);
    expect([...dropdown(m, "dave/ro (whole vault)").options].map((o) => o.value)).toEqual(["pull"]);
    expect(dropdown(m, "alice/other (whole vault)").value).toBe("sync");
    expect(text(m)).not.toContain("⚠ Sync uploads");
    choose(team, "sync");
    expect(text(m)).toContain("⚠ Sync uploads your changes in this folder to carol/team");
    choose(team, "pull");
    expect(text(m)).not.toContain("⚠ Sync uploads");
    choose(team, "sync");
    importButton(m).click(); await settle();
    expect(h.addMount.mock.calls.map(([x]) => [x.mountPoint, x.direction])).toEqual([["Team", "sync"], ["Ro", "pull"], ["Mine", "sync"]]);
  });

  it("blocks import on an empty or colliding folder until fixed or unchecked", async () => {
    const h = host({ mounts: [mnt("carol", "team", "Taken", "pull", "x")] }, [["carol", "team", "read"], ["dave", "ro", "read"]]);
    const { m } = await open(h, recipe([mnt("carol", "team", "A"), mnt("dave", "ro", "B")]));
    const a = "carol/team (whole vault)", b = "dave/ro (whole vault)";
    typeInto(folder(m, a), "  ");
    expect(text(m)).toContain("Enter a local folder.");
    expect(importButton(m).disabled).toBe(true);
    typeInto(folder(m, a), "B");
    expect(text(m)).toContain('two mounts share the mount point "B"');
    typeInto(folder(m, a), "Taken/sub");
    expect(text(m)).toContain("nested inside");
    expect(importButton(m).disabled).toBe(true);
    flipToggle(row(m, a).querySelector('input[type="checkbox"]'));
    expect(text(m)).not.toContain("nested inside");
    expect(importButton(m).textContent).toBe("Import 1 mount(s)");
    expect(importButton(m).disabled).toBe(false);
    flipToggle(row(m, b).querySelector('input[type="checkbox"]'));
    expect(importButton(m).disabled).toBe(true);
    // Even a forced click with nothing selected adds nothing.
    importButton(m).disabled = false;
    importButton(m).click(); await settle();
    expect(h.addMount).not.toHaveBeenCalled();
    expect(m.closed).toBe(false);
    expect(__notices).toHaveLength(0);
  });

  it("Cancel on the review closes without adding", async () => {
    const h = host();
    const { m, onDone } = await open(h, recipe([mnt("carol", "team", "Team")]));
    buttonByText(m.contentEl, "Cancel").click();
    expect(m.closed).toBe(true);
    expect(h.addMount).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe("applying", () => {
  it("reports successes, closes and notifies the opener once", async () => {
    const { m, onDone } = await open(host(), recipe([mnt("carol", "team", "Team")]));
    importButton(m).click(); await settle();
    expect(__notices).toContain("SelfSync: added 1 mount(s) from the recipe");
    expect(m.closed).toBe(true);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("stays open with the button re-enabled when every add fails, then succeeds on retry", async () => {
    const h = host({}, [["carol", "team", "read"], ["dave", "ro", "read"]]);
    h.addMount.mockRejectedValueOnce(new Error("disk full")).mockRejectedValueOnce("locked");
    const { m, onDone } = await open(h, recipe([mnt("carol", "team", "A"), mnt("dave", "ro", "B")]));
    importButton(m).click(); await settle();
    expect(__notices).toEqual([
      "SelfSync: couldn't add A — disk full",
      "SelfSync: couldn't add B — locked",
      "SelfSync: no mounts were added",
    ]);
    expect(m.closed).toBe(false);
    expect(importButton(m).disabled).toBe(false);
    importButton(m).click(); await settle();
    expect(m.closed).toBe(true);
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});
