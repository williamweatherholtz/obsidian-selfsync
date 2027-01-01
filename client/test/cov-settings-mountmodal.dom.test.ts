// @vitest-environment happy-dom
// The add-mount modal, driven through its real controls.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { MountEditModal } from "../src/mountsettings";
import { resetStub, press, choose, keepOptionValues, notices } from "./cov-settings-helpers";
import { makeApp, rowByName, buttonByText, typeInto, flush } from "./ui-dom-harness";

beforeEach(resetStub);

function host(over: any = {}) {
  return {
    settings: { vaultId: "main" } as any,
    currentVaults: vi.fn(async () => ["main", "other"]),
    listSharedVaults: vi.fn(async () => [{ owner: "bo", vault: "ro", perm: "read" as const }, { owner: "bo", vault: "rw", perm: "readWrite" as const }]),
    sourceFolders: vi.fn(async (s: { vaultId: string }) => (s.vaultId === "other" ? ["Projects", "Projects/A"] : [])),
    addMount: vi.fn(async (_m: any) => {}),
    ...over,
  };
}

async function open(h = host()) {
  const done = vi.fn();
  const m: any = new MountEditModal(makeApp(), h as any, done);
  keepOptionValues(m.contentEl);
  await m.onOpen();
  await flush();
  const c = m.contentEl;
  const source = () => rowByName(c, "Source vault").querySelector("select");
  const direction = () => rowByName(c, "Direction").querySelector("select");
  const sub = (v: string) => typeInto(rowByName(c, "Source subfolder").querySelector("input"), v);
  const local = (v: string) => typeInto(rowByName(c, "Local folder").querySelector("input"), v);
  const add = () => buttonByText(c, "Add mount");
  const folders = () => [...c.querySelectorAll("datalist option")].map((o: any) => o.getAttribute("value"));
  return { m, c, h, done, source, direction, sub, local, add, folders };
}

describe("MountEditModal", () => {
  it("reports a load failure and offers only Close", async () => {
    const t = await open(host({ currentVaults: vi.fn(async () => { throw new Error("down"); }) }));
    expect(t.c.textContent).toContain("Couldn't load your vaults");
    expect(t.add()).toBeUndefined();
    await press(t.c, "Close");
    expect(t.m.closed).toBe(true);
  });

  it("says so when there is nothing to mount, treating unset settings as the empty primary", async () => {
    const t = await open(host({ settings: {}, currentVaults: vi.fn(async () => []), listSharedVaults: vi.fn(async () => []) }));
    expect(t.c.textContent).toContain("No other vaults are available to mount");
    await press(t.c, "Close");
    expect(t.m.closed).toBe(true);
  });

  it("excludes a shared primary by owner, and labels read-only sources", async () => {
    const t = await open(host({ settings: { vaultOwner: "bo", vaultId: "rw" } }));
    const labels = [...t.source().options].map((o: any) => o.textContent);
    expect(labels).toEqual(["main", "other", "bo/ro (read-only)"]);
  });

  it("starts disabled, enables on a valid folder, and notes an empty subfolder", async () => {
    const t = await open();
    expect(t.add().disabled).toBe(true);
    expect(t.c.textContent).toContain("Enter a local folder");
    expect(t.folders()).toEqual(["Projects", "Projects/A"]);
    t.local("Work/ASI");
    expect(t.add().disabled).toBe(false);
    expect(t.c.textContent).not.toContain("No notes under");
    t.sub("Missing");
    expect(t.c.textContent).toContain("No notes under “Missing”");
    t.sub("Projects");
    expect(t.c.textContent).not.toContain("No notes under");
    t.sub("Missing");
    t.local("");
    expect(t.c.textContent).not.toContain("No notes under"); // the error takes precedence over the note
  });

  it("memoizes the folder listing per source and survives a listing failure", async () => {
    const h = host({ sourceFolders: vi.fn(async (s: { vaultId: string }) => { if (s.vaultId === "rw") throw new Error("x"); return ["F-" + s.vaultId]; }) });
    const t = await open(h);
    expect(t.folders()).toEqual(["F-other"]);
    choose(t.source(), "2"); await flush(); // bo/rw: fails
    expect(t.folders()).toEqual([]);
    choose(t.source(), "0"); await flush(); // cached
    expect(t.folders()).toEqual(["F-other"]);
    expect(h.sourceFolders).toHaveBeenCalledTimes(2);
  });

  it("offers Sync only on a writable source and drops back to Pull on a read-only one", async () => {
    const t = await open();
    expect([...t.direction().options].map((o: any) => o.value)).toEqual(["pull", "sync"]);
    choose(t.direction(), "sync");
    expect(t.c.textContent).toContain("will be written to other and seen by anyone");
    expect(t.c.textContent).toContain("changes flow both ways");
    choose(t.direction(), "pull");
    expect(t.c.textContent).not.toContain("will be written to");
    choose(t.direction(), "sync");
    choose(t.source(), "1"); await flush(); // bo/ro
    expect([...t.direction().options].map((o: any) => o.value)).toEqual(["pull"]);
    expect(t.direction().value).toBe("pull");
    expect(t.c.textContent).toContain("only Pull is available");
  });

  it("saves the sanitized draft once on a double click, then reports done on close", async () => {
    let release!: () => void;
    const h = host({ addMount: vi.fn(() => new Promise<void>((r) => { release = r; })) });
    const t = await open(h);
    t.sub(" Projects/ ");
    t.local("Work/ASI. ");
    choose(t.direction(), "sync");
    const btn = t.add();
    btn.click();
    btn.disabled = false; // even if the disabled state were bypassed, the in-flight guard holds
    btn.click();
    release(); await flush();
    expect(h.addMount.mock.calls).toEqual([[{ source: { owner: "", vaultId: "other", sourcePath: "Projects" }, mountPoint: "Work/ASI", direction: "sync" }]]);
    expect(t.m.closed).toBe(true);
    t.m.onClose();
    expect(t.done).toHaveBeenCalledTimes(1);
    expect(t.c.textContent).toBe("");
  });

  it("reports a failed add in a notice, stays open and lets the user retry", async () => {
    const h = host({ addMount: vi.fn(async () => {}).mockRejectedValueOnce(new Error("disk full")) });
    const t = await open(h);
    t.local("Work");
    t.add().click(); await flush();
    expect(notices).toEqual(["SelfSync: couldn't add the mount — disk full"]);
    expect([t.m.closed, t.add().disabled]).toEqual([false, false]);
    t.add().click(); await flush();
    expect(h.addMount).toHaveBeenCalledTimes(2);
    expect(t.m.closed).toBe(true);
  });

  it("never saves an invalid draft even if the button is forced on", async () => {
    const t = await open(host({ settings: { vaultId: "main", mounts: [{ source: { owner: "", vaultId: "x", sourcePath: "" }, mountPoint: "Taken", direction: "pull" }] } }));
    t.local("Taken");
    expect(t.add().disabled).toBe(true);
    t.add().disabled = false;
    t.add().click(); await flush();
    expect(t.h.addMount).not.toHaveBeenCalled();
    expect(t.m.closed).toBe(false);
  });

  it("Cancel closes without reporting done", async () => {
    const t = await open();
    await press(t.c, "Cancel");
    expect(t.m.closed).toBe(true);
    t.m.onClose();
    expect(t.done).not.toHaveBeenCalled();
  });
});
