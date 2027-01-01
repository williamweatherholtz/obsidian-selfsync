import { describe, it, expect } from "vitest";
import {
  Mount, claimsLocal, mountRelFromLocal, mountRelFromSource, localFromMountRel, sourceFromMountRel,
  parseMounts, validateMounts, validMounts,
} from "../src/mounts";
import { parseCompositionRecipe, recipeMountsFrom } from "../src/composition-recipe";

const mount = (mountPoint: string, sourcePath = ""): Mount => ({
  source: { owner: "", vaultId: "v", sourcePath }, mountPoint, direction: "pull",
});

describe("mount path math at the edges", () => {
  it("a mount with no folder claims and translates nothing", () => {
    expect(claimsLocal(mount(""), "a/b.md")).toBe(false);
    expect(mountRelFromLocal(mount(""), "a/b.md")).toBeNull();
  });
  it("a whole-source mount covers every source path", () => {
    expect(mountRelFromSource(mount("M"), "x/y.md")).toBe("x/y.md");
    expect(mountRelFromSource(mount("M", "S"), "T/y.md")).toBeNull();
  });
  it("joins empty sides without stray slashes", () => {
    expect(localFromMountRel(mount("M"), "")).toBe("M");
    expect(localFromMountRel(mount(""), "a.md")).toBe("a.md");
    expect(sourceFromMountRel(mount("M", "S"), "")).toBe("S");
    expect(sourceFromMountRel(mount("M"), "a.md")).toBe("a.md");
  });
});

describe("parsing persisted mounts", () => {
  it("drops entries without a source vault or mount folder and defaults bad field types", () => {
    expect(parseMounts([
      null, 7,
      { mountPoint: "A" },
      { source: "nope", mountPoint: "A" },
      { source: { vaultId: "v" }, mountPoint: 5 },
      { source: { vaultId: 3 }, mountPoint: "A" },
      { source: { vaultId: "v", owner: 9, sourcePath: 9 }, mountPoint: "Ok", direction: "both" },
    ])).toEqual([{ source: { owner: "", vaultId: "v", sourcePath: "" }, mountPoint: "Ok", direction: "pull" }]);
    expect(parseMounts("x")).toEqual([]);
  });
});

describe("mount set rules", () => {
  it("does not compare a rootless mount with the others", () => {
    const errs = validateMounts([mount(""), mount("A")]);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain("vault root");
  });
  it("keeps only the usable mounts", () => {
    const good = mount("A");
    expect(validMounts([mount(""), mount(".Obsidian/x"), mount("B", ".obsidian"), good, mount("a/sub")])).toEqual([good]);
  });
});

describe("composition recipe parsing", () => {
  it("rejects a recipe with no query", () => {
    expect(() => parseCompositionRecipe("selfsync-recipe://import")).toThrow("malformed");
  });
  it("accepts a recipe without a server", () => {
    const m = JSON.stringify([{ owner: "a", vaultId: "v", mountPoint: "M" }]);
    const r = parseCompositionRecipe(`selfsync-recipe://import?mounts=${encodeURIComponent(m)}`);
    expect(r.server).toBe("");
    expect(r.mounts).toEqual([{ source: { owner: "a", vaultId: "v", sourcePath: "" }, mountPoint: "M", direction: "pull" }]);
  });
  it("drops entries whose required fields have the wrong type", () => {
    expect(recipeMountsFrom([
      null, "x",
      { owner: 1, vaultId: "v", mountPoint: "M" },
      { owner: "a", vaultId: 2, mountPoint: "M" },
      { owner: "a", vaultId: "v", mountPoint: 3 },
    ])).toEqual([]);
    expect(recipeMountsFrom({})).toEqual([]);
  });
});
