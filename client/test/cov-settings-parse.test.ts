// Branch tests for the pure surfaces: parseSettings (the persistence boundary) and the mount label helpers.
import { describe, it, expect } from "vitest";
import { parseSettings, DEFAULT_SETTINGS } from "../src/settings";
import { mountRowLabel, mountStateLabel, sourceOptions, foldersWithContent, sourcePathNote, validateMountDraft } from "../src/mountsettings";

const ID = "AAAAAAAAAAAAAAAAAAAAAA==";
const VK = "ab".repeat(32);

describe("parseSettings hardening", () => {
  it.each([null, undefined, 7, "junk"])("treats a non-object (%s) as an empty file", (raw) => {
    const s = parseSettings(raw);
    expect(s.vaultId).toBe("default");
    expect(s.serverUrl).toBe("");
    expect(s.configSync).toEqual({ ...DEFAULT_CONFIG_SYNC_COPY(), pluginAllow: [], pluginDir: {} });
    expect(s.configSync).not.toBe(DEFAULT_SETTINGS.configSync);
  });

  it("keeps only well-formed E2EE pins", () => {
    const s = parseSettings({ e2ee: {
      "/ok": { e2eeVaultId: ID, vk: VK },
      "/badId": { e2eeVaultId: "short", vk: VK },
      "/idNotString": { e2eeVaultId: 5, vk: VK },
      "/badVk": { e2eeVaultId: ID, vk: "zz" },
      "/vkNotString": { e2eeVaultId: ID, vk: 5 },
      "/empty": null,
    } });
    expect(s.e2ee).toEqual({ "/ok": { e2eeVaultId: ID, vk: VK } });
  });

  it("drops the pin map entirely when nothing survives or it is not an object", () => {
    expect(parseSettings({ e2ee: { a: {} } }).e2ee).toBeUndefined();
    expect(parseSettings({ e2ee: "nope" }).e2ee).toBeUndefined();
  });

  it("leaves a non-string username untouched and canonicalizes a string one", () => {
    expect(parseSettings({ username: 42 }).username).toBe(42);
    expect(parseSettings({ username: "  AlIce " }).username).toBe("alice");
  });

  it("keeps only known bulk-delete strategies and positive thresholds", () => {
    expect(parseSettings({ bulkDeleteStrategy: "off" }).bulkDeleteStrategy).toBe("off");
    expect(parseSettings({ bulkDeleteStrategy: "percent" }).bulkDeleteStrategy).toBe("percent");
    expect(parseSettings({ bulkDeleteStrategy: "all" }).bulkDeleteStrategy).toBe("count");
    expect(parseSettings({ bulkDeleteThreshold: 25.9 }).bulkDeleteThreshold).toBe(25);
    expect(parseSettings({ bulkDeleteThreshold: -3 }).bulkDeleteThreshold).toBe(10);
    expect(parseSettings({ bulkDeleteThreshold: "x" }).bulkDeleteThreshold).toBe(10);
  });

  it("defaults the provenance, opt-in and foreign-artefact flags", () => {
    const a = parseSettings({ deviceId: "", configChangeNotify: "bogus", autoSyncNewPlugins: "yes", skipForeignArtefacts: false });
    expect([a.deviceId, a.configChangeNotify, a.autoSyncNewPlugins, a.skipForeignArtefacts]).toEqual([undefined, "user", false, false]);
    const b = parseSettings({ deviceId: "d-1", configChangeNotify: "userDevice", autoSyncNewPlugins: true });
    expect([b.deviceId, b.configChangeNotify, b.autoSyncNewPlugins, b.skipForeignArtefacts]).toEqual(["d-1", "userDevice", true, true]);
    expect(parseSettings({ deviceId: 12 }).deviceId).toBeUndefined();
  });

  it("copies nested collections and dedups the autopilot list", () => {
    const pluginAllow = ["a"], pluginDir = { a: "upload" }, configConflicts = ["x"], excludedFolders = ["F"];
    const s = parseSettings({ configSync: { pluginAllow, pluginDir }, configConflicts, excludedFolders, autopilotSeen: ["p", "p", 3] });
    expect(s.autopilotSeen).toEqual(["p"]);
    expect(s.configSync.pluginAllow).toEqual(["a"]);
    expect(s.configSync.pluginAllow).not.toBe(pluginAllow);
    expect(s.configSync.pluginDir).not.toBe(pluginDir);
    expect(s.configConflicts).not.toBe(configConflicts);
    expect(s.excludedFolders).not.toBe(excludedFolders);
    const bad = parseSettings({ configConflicts: "x", excludedFolders: {}, autopilotSeen: "p" });
    expect([bad.configConflicts, bad.excludedFolders, bad.autopilotSeen]).toEqual([[], [], undefined]);
  });

  it("keeps valid mounts and drops an all-invalid list", () => {
    const m = { source: { owner: "", vaultId: "a", sourcePath: "" }, mountPoint: "M", direction: "pull" };
    expect(parseSettings({ mounts: [m] }).mounts).toEqual([m]);
    expect(parseSettings({ mounts: [{}] }).mounts).toBeUndefined();
  });

  it("migrates legacy timestamp key names and removes the retired fields", () => {
    const s = parseSettings({ timestampCreatedKey: "made", timestampUpdatedKey: "touched", embeddedTimestamps: true, ignoredTimestampKeys: [] });
    expect(s.ignoredTimestampKeys.slice(0, 2)).toEqual(["made", "touched"]);
    expect(s.ignoreTimestampChanges).toBe(true);
    expect(s).not.toHaveProperty("timestampCreatedKey");
    expect(s).not.toHaveProperty("embeddedTimestamps");
    const explicit = parseSettings({ ignoreTimestampChanges: false, ignoredTimestampKeys: ["only"] });
    expect([explicit.ignoreTimestampChanges, explicit.ignoredTimestampKeys]).toEqual([false, ["only"]]);
  });
});

function DEFAULT_CONFIG_SYNC_COPY() { return JSON.parse(JSON.stringify(DEFAULT_SETTINGS.configSync)); }

describe("mount helpers", () => {
  it.each([
    ["detached", "Not started"], ["mounting", "Connecting…"], ["live", "In sync"], ["syncing", "Syncing…"],
    ["diverged", "Needs review"], ["offline", "Offline — will retry"], ["unmounting", "Removing…"],
    ["localGone", "Local folder deleted — Reinstate or Remove"], ["failed", "Failed — can't reach the source"],
  ] as const)("labels the %s state", (state, label) => {
    expect(mountStateLabel(state)).toBe(label);
  });

  it("labels own/shared and whole/subfolder rows", () => {
    expect(mountRowLabel({ source: { owner: "", vaultId: "v", sourcePath: "" }, mountPoint: "M", direction: "pull" })).toBe("v (whole vault)  →  M");
    expect(mountRowLabel({ source: { owner: "bo", vaultId: "v", sourcePath: "S" }, mountPoint: "M", direction: "pull" })).toBe("bo/v/S  →  M");
  });

  it("offers every vault except the primary, marking read-only shares", () => {
    const opts = sourceOptions(["main", "other"], [
      { owner: "bo", vault: "rw", perm: "readWrite" }, { owner: "bo", vault: "ro", perm: "read" }, { owner: "me", vault: "p", perm: "read" },
    ], { owner: "me", vaultId: "p" });
    expect(opts.map((o) => [o.label, o.canWrite])).toEqual([["main", true], ["other", true], ["bo/rw", true], ["bo/ro", false]]);
    expect(sourceOptions(["main"], [], { owner: "", vaultId: "main" })).toEqual([]);
  });

  it("lists folders with content, skipping root files and the config tree", () => {
    expect(foldersWithContent(["root.md", ".Obsidian/app.json", "a/b/c.md", "a/d.md"])).toEqual(["a", "a/b"]);
  });

  it("notes only a subfolder with no content", () => {
    expect(sourcePathNote("", [])).toBeNull();
    expect(sourcePathNote("projects/", ["Projects"])).toBeNull();
    expect(sourcePathNote("Nope", ["Projects"])).toContain("No notes under “Nope”");
  });

  it("explains why a draft cannot be saved", () => {
    const base = { source: { owner: "", vaultId: "v", sourcePath: "" }, mountPoint: "M", direction: "pull" as const };
    expect(validateMountDraft({ ...base, source: { ...base.source, vaultId: "" } }, [])).toBe("Pick a source vault.");
    expect(validateMountDraft({ ...base, mountPoint: "/" }, [])).toContain("Enter a local folder");
    expect(validateMountDraft(base, [base])).toContain("share the mount point");
    expect(validateMountDraft(base, [])).toBeNull();
  });
});
