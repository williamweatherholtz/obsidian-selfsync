import { describe, it, expect, beforeAll, vi } from "vitest";
import { copyText } from "../src/clipboard";
import { createKeyring, parseKeyring, unsafeCreateKeyringWithFixedEntropy, type Keyring } from "../src/e2ee/keyring";
import { diffSignature, isNonGatingEndpoint, validateSignature, validateSchemaResponse, type Signature } from "../src/wiresignature";
import { configFileLabel, pluginIdOf, shouldSync, shouldNotifyConfigChange, changeSourceLabel, type ConfigSyncSelection } from "../src/configsync";
import { FileLog, FILE_LOG_MAX_BYTES, type LogAdapter } from "../src/filelog";
import { encodeSetupLink, parseSetupLink } from "../src/connstr";
import { encodeShareLink, parseShareLink } from "../src/sharelink";
import { parseInviteLink } from "../src/invitelink";
import { mountHealth, mountTransition } from "../src/mountfsm";
import { validateStatus, validateChanges } from "../src/protocol";
import { light } from "../src/syncstate";
import { stampsConverged } from "../src/pushpreview";
import { matchFolders, isExcluded } from "../src/excludedFolders";
import { isSafeVaultPath } from "../src/pathsafe";
import { Sha256 } from "../src/streamhash";
import { linkPhase, RecoveryKind, LinkKind } from "../src/connstate";
import { fromHex, u32le, equalBytes } from "../src/e2ee/bytes";
import { BaseStore } from "../src/base";

describe("keyring parsing rejects each damaged field as corrupt", () => {
  let good: Keyring;
  beforeAll(async () => { good = (await createKeyring("pw", { kdf: { m_kib: 64, t: 1, p: 1 } })).keyring; });

  it.each<[string, (k: any) => unknown, RegExp]>([
    ["a JSON array", () => "[]", /not an object/],
    ["a non-string vault id", (k) => ({ ...k, vault_id: 5 }), /vault_id is not a string/],
    ["no kdf", (k) => ({ ...k, kdf: null }), /kdf missing/],
    ["an empty algorithm", (k) => ({ ...k, kdf: { ...k.kdf, alg: "" } }), /kdf\.alg/],
    ["a textual cost", (k) => ({ ...k, kdf: { ...k.kdf, t: "3" } }), /kdf\.t is not a number/],
    ["a short check", (k) => ({ ...k, check: "ab" }), /check is not 64 hex/],
    ["a non-hex check", (k) => ({ ...k, check: "z".repeat(64) }), /check is not hex/],
    ["no wrap", (k) => ({ ...k, wrap: [] }), /wrap missing/],
    ["another cipher", (k) => ({ ...k, wrap: { ...k.wrap, alg: "A128CBC" } }), /wrap\.alg A128CBC/],
  ])("%s", (_name, damage, message) => {
    expect(() => parseKeyring(damage(good))).toThrow(message);
    expect(() => parseKeyring(damage(good))).toThrow(/^corrupt keyring/);
  });

  it("refuses to create a keyring from wrong-sized entropy", async () => {
    const e = { vaultId: new Uint8Array(16), vk: new Uint8Array(31), salt: new Uint8Array(16), nonce: new Uint8Array(12) };
    await expect(unsafeCreateKeyringWithFixedEntropy("pw", e)).rejects.toThrow("entropy lengths");
  });
});

describe("wire signature", () => {
  const sig = (over: Partial<Signature> = {}): Signature => ({ version: 1, api_version: 2, endpoints: [], types: {}, ...over });

  it("names the older side from the protocol epoch", () => {
    expect(diffSignature(sig(), sig({ api_version: 3 }))[0].older).toBe("plugin");
    expect(diffSignature(sig(), sig({ api_version: 1 }))[0].older).toBe("server");
  });

  it("applies the response rule to a type it does not know", () => {
    const e = sig({ types: { Mystery: [{ name: "a", type: "string", required: true }] } });
    const deltas = diffSignature(e, sig({ types: { Mystery: [] } }));
    expect(deltas.map((d) => [d.older, d.breaking])).toEqual([["server", true]]);
  });

  it("does not gate on a malformed endpoint entry that names no path", () => {
    expect(isNonGatingEndpoint("GET")).toBe(false);
  });

  it("rejects malformed signature shapes", () => {
    expect(() => validateSignature({ version: 1, api_version: 1, endpoints: [], types: 3 })).toThrow("types not an object");
    expect(() => validateSignature({ version: 1, api_version: 1, endpoints: [], types: { T: {} } })).toThrow("T fields not an array");
    expect(() => validateSchemaResponse(null)).toThrow("not an object");
  });
});

describe("config sync labels and provenance", () => {
  const sel: ConfigSyncSelection = { enabled: true, core: true, hotkeys: true, appearance: true, snippets: true, community: true, pluginAllow: [""] };

  it("labels a snippet and a plugin path", () => {
    expect(configFileLabel(".obsidian/snippets/x.css")).toBe("CSS snippet: x.css");
    expect(pluginIdOf(".obsidian/plugins/")).toBeNull();
  });
  it("never syncs a plugin folder with an empty name, even if listed", () => {
    expect(shouldSync(".obsidian/plugins//data.json", sel, "selfsync")).toBe(false);
  });
  it("matches the account case-insensitively and treats a signed-out user as someone else", () => {
    const self = { user: undefined as unknown as string, deviceId: "d" };
    expect(shouldNotifyConfigChange({ author: "bob" }, self, "user")).toBe(true);
    expect(changeSourceLabel({ author: "bob" }, self)).toBe("bob");
  });
});

describe("file log", () => {
  const memFs = (withRead: boolean) => {
    const files = new Map<string, string>();
    const fs: LogAdapter & { read?: (p: string) => Promise<string> } = {
      async append(p, d) { files.set(p, (files.get(p) ?? "") + d); },
      async write(p, d) { files.set(p, d); },
      async exists(p) { return files.has(p); },
      async stat(p) { const v = files.get(p); return v === undefined ? null : { size: v.length }; },
      async remove(p) { files.delete(p); },
    };
    if (withRead) fs.read = async () => { throw new Error("unreadable"); };
    return { fs, files };
  };

  it("can be switched off and back on", async () => {
    const { fs, files } = memFs(false);
    const log = new FileLog(fs, "l", "trace");
    log.setEnabled(false);
    log.error("dropped");
    expect(log.isEnabled()).toBe(false);
    log.setEnabled(true);
    log.debug("too detailed");
    log.line("kept");
    await log.flush();
    expect(log.getLevel()).toBe("info");
    expect(files.get("l")).toMatch(/^\S+ #1 INF kept\n$/);
  });

  it("uses the synchronous appender, falling back to the adapter when it throws", async () => {
    const { fs, files } = memFs(false);
    const direct: string[] = [];
    new FileLog(fs, "l", "info", (t) => direct.push(t)).warn("now");
    expect(direct[0]).toContain("WRN now");
    expect(files.has("l")).toBe(false);
    const log = new FileLog(fs, "l", "info", () => { throw new Error("no node fs"); });
    log.info("via adapter");
    await log.flush();
    expect(files.get("l")).toContain("via adapter");
  });

  it.each([false, true])("keeps both generations when rotation cannot read the log, and rotates once it can (reader present: %s)", async (withRead) => {
    const { fs, files } = memFs(withRead);
    const full = "x".repeat(FILE_LOG_MAX_BYTES);
    files.set("l", full);
    files.set("l.1", "older");
    const log = new FileLog(fs, "l", "info");
    log.info("fresh");
    await log.flush();
    expect(files.get("l.1")).toBe("older");
    expect(files.get("l")!.startsWith(full)).toBe(true);
    expect(files.get("l")).toMatch(/INF fresh\n$/);
    fs.read = async (p: string) => files.get(p)!;
    log.info("later");
    await log.flush();
    expect(files.get("l.1")).toMatch(/INF fresh\n$/);
    expect(files.get("l")).toMatch(/^\S+ #2 INF later\n$/);
  });

  it("does not truncate the log when writing the previous generation fails", async () => {
    const { fs, files } = memFs(false);
    fs.read = async (p: string) => files.get(p)!;
    const write = fs.write;
    fs.write = async (p, d) => { if (p === "l.1") throw new Error("full disk"); await write(p, d); };
    files.set("l", "x".repeat(FILE_LOG_MAX_BYTES));
    files.set("l.1", "older");
    const log = new FileLog(fs, "l", "info");
    log.info("fresh");
    await log.flush();
    expect(files.get("l.1")).toBe("older");
    expect(files.get("l")!.length).toBeGreaterThan(FILE_LOG_MAX_BYTES);
    expect(files.get("l")).toMatch(/INF fresh\n$/);
  });
});

describe("pasted links", () => {
  const S = "https://s.example";

  it("a setup link needs a username to encode and a query to parse", () => {
    expect(() => encodeSetupLink({ server: S, user: "" })).toThrow("username required");
    expect(() => parseSetupLink("selfsync://connect")).toThrow("missing server or username");
  });
  it("carries the vault id only for an encrypted vault", () => {
    const enc = { server: S, user: "u", e2ee: true, vid: "v1" };
    expect(parseSetupLink(encodeSetupLink(enc))).toEqual(enc);
    expect(parseSetupLink(encodeSetupLink({ server: S, user: "u", e2ee: true }))).toEqual({ server: S, user: "u", e2ee: true });
    const share = { server: S, token: "t", e2ee: true, vid: "v1" };
    expect(parseShareLink(encodeShareLink(share))).toEqual(share);
    expect(encodeShareLink({ server: S, token: "t", e2ee: true })).not.toContain("vid=");
  });
  it("rejects share and invite links with no query", () => {
    expect(() => parseShareLink("selfsync-share://redeem")).toThrow("missing server or token");
    expect(() => parseInviteLink("selfsync-invite://register")).toThrow("missing server or token");
  });
});

describe("state projections", () => {
  it("a mounted folder ignores an event that has no rule, and localGone needs attention", () => {
    expect(mountTransition("detached", "syncStart")).toBe("detached");
    expect(mountHealth("localGone")).toBe("diverged");
    expect(mountHealth("unmounting")).toBe("busy");
  });
  it("a locked-out light shows the given reason or a default", () => {
    expect(light("lockedOut", "wait 5m").tip).toBe("wait 5m");
    expect(light("lockedOut").tip).toBe("Too many attempts — retrying");
  });
  it("a timed retry reports at least one minute of lockout", () => {
    const r = linkPhase({ kind: LinkKind.Retrying, attempt: 1, recovery: { kind: RecoveryKind.After, secs: 5 } as never });
    expect(r).toEqual({ phase: "lockedOut", detail: "Too many attempts — retrying in 1m" });
  });
});

describe("untrusted server responses", () => {
  it("rejects non-objects and ignores a non-string schema hash", () => {
    expect(() => validateStatus(null)).toThrow("StatusResponse not an object");
    expect(() => validateChanges("x")).toThrow("ChangesResponse not an object");
    expect(validateStatus({ status: "ready", version: 1, schema_hash: 5 }).schemaHash).toBeUndefined();
    expect(validateStatus({ status: "ready", version: 1, schema_hash: "h" }).schemaHash).toBe("h");
  });
});

describe("small guards", () => {
  it("push/pull is not converged when a synced file is missing and another took its place", () => {
    expect(stampsConverged([{ path: "a", size: 1, mtime: 1 }], new Map([["b", { size: 1, mtime: 1 }]]))).toBe(false);
  });
  it("an empty folder search lists everything, and a blank exclusion excludes nothing", () => {
    expect(matchFolders(" ", ["b", "a"])).toEqual(["b", "a"]);
    expect(isExcluded("a/n.md", [" "])).toBe(false);
  });
  it("refuses a drive-letter path from the server", () => {
    expect(isSafeVaultPath("C:/Windows/x")).toBe(false);
  });
  it("a finalized hasher cannot be reused", () => {
    const h = new Sha256();
    h.update(new Uint8Array([1]));
    h.hexDigest();
    expect(() => h.update(new Uint8Array([2]))).toThrow("finalized");
    expect(() => h.hexDigest()).toThrow("called twice");
  });
  it("byte helpers reject bad input", () => {
    expect(() => fromHex("AB")).toThrow("not lowercase hex");
    expect(() => u32le(-1)).toThrow("out of range");
    expect(equalBytes(new Uint8Array(1), new Uint8Array(2))).toBe(false);
  });
  it("stamping an unknown path creates no base entry", () => {
    const b = new BaseStore();
    b.stampStat("nope", 1, 2);
    expect(b.get("nope")).toBeUndefined();
  });
});

describe("copyText", () => {
  it("is true only when the text reached the clipboard", async () => {
    const written: string[] = [];
    vi.stubGlobal("navigator", { clipboard: { writeText: async (t: string) => { written.push(t); } } });
    expect(await copyText("a")).toBe(true);
    expect(written).toEqual(["a"]);
    vi.stubGlobal("navigator", { clipboard: { writeText: async () => { throw new Error("denied"); } } });
    expect(await copyText("a")).toBe(false);
    vi.stubGlobal("navigator", {});
    expect(await copyText("a")).toBe(false);
    vi.unstubAllGlobals();
  });
});
