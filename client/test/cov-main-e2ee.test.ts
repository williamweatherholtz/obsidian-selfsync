// Encrypted-vault custody through the real plugin: the connect decision table, create/join/re-create flows
// and the dialogs they open. The server's answers are faked at the transport; keyrings are real.
import { describe, it, expect, vi, beforeAll } from "vitest";
import SelfSyncPlugin from "../src/main";
import { HttpTransport } from "../src/transport";
import { ConnError, Endpoint, FailureKind } from "../src/connstate";
import { createKeyring } from "../src/e2ee/keyring";
import { setE2eeBuildEnabledForTests } from "../src/e2ee/build";
import { b64, hex } from "../src/e2ee/bytes";
import { __notices, __opened } from "./obsidian-stub";
import { boot, installHost, flush, until, TestPlugin } from "./cov-main-helpers";
import { afterEach } from "vitest";

installHost();
afterEach(() => setE2eeBuildEnabledForTests(undefined));

const PW = "correct horse battery staple!";
let ring: { text: string; vid: string; vk: string };
beforeAll(async () => {
  const k = await createKeyring(PW, { kdf: { m_kib: 8192, t: 1, p: 1 } });
  ring = { text: JSON.stringify(k.keyring), vid: k.keyring.vault_id, vk: hex(k.vk) };
});
const pinFor = (key = "x|/default") => ({ e2ee: { [key]: { e2eeVaultId: ring.vid, vk: ring.vk } } });
const withKeyring = (answer: () => { found: true; text: string } | { found: false }) => (p: TestPlugin) => {
  (p.api_ as any).keyring = async () => answer();
  (p.api_ as any).setEncrypted = vi.fn();
};
const lastModal = <T = any>() => __opened[__opened.length - 1] as unknown as T;
const modalName = () => (__opened[__opened.length - 1] as any)?.constructor.name;

describe("connect: the keyring decision table", () => {
  it("an unpinned device meeting an encrypted vault is blocked and prompted to join exactly once", async () => {
    __opened.length = 0;
    const { p, any } = await boot({ preOnload: withKeyring(() => ({ found: true, text: ring.text })) });
    expect(p.blockReason()).toBe(FailureKind.E2eeJoinRequired);
    expect(p.getLastIssue()).toBeTruthy();
    expect(__opened.filter((m) => m.constructor.name === "JoinVaultModal")).toHaveLength(1);
    await p.reconnect(); await flush();
    expect(__opened.filter((m) => m.constructor.name === "JoinVaultModal")).toHaveLength(1);
    // the card's Join action re-uses the open modal, and opens a new one after it closes
    p.openJoinFromCard();
    expect(__opened).toHaveLength(1);
    lastModal().onClose();
    p.settings.vaultOwner = "bob";
    p.openJoinFromCard();
    expect(__opened).toHaveLength(2);
    expect(lastModal().opts.vaultLabel).toBe("bob/default");
    any.joinModal = undefined;
  });

  it("the join prompt's work enrols the device and the vault connects encrypted", async () => {
    __opened.length = 0;
    const { p, api } = await boot({ preOnload: withKeyring(() => ({ found: true, text: ring.text })) });
    await lastModal().work(PW, () => {});
    await until(() => p.statusText() === "idle" && p.blockReason() === null);
    expect(p.e2eePin()).toEqual({ e2eeVaultId: ring.vid, vk: ring.vk });
    expect(p.contentCodec().encrypted).toBe(true);
    expect((api as any).setEncrypted).toHaveBeenLastCalledWith(true, ring.vid);
    expect(p.getLogText()).toContain("joined the encrypted vault on this device");
    expect(p.addDeviceLink()).toContain("e2ee=1");
    await p.reconnect(); await flush();
    expect(p.contentCodec().encrypted).toBe(true);
    expect(p.blockReason()).toBeNull();
  });

  it("a pinned device whose server lost the key record never falls back to plaintext", async () => {
    const { p, srv } = await boot({ settings: pinFor(), seed: { "a.md": "secret" }, preOnload: withKeyring(() => ({ found: false })) });
    expect(p.blockReason()).toBe(FailureKind.E2eeKeyringMissing);
    expect(p.getLastIssue()).toContain("plaintext vault under its name");
    expect(srv.committed).toEqual([]);
    expect(p.contentCodec().encrypted).toBe(false);
    // a manual plugin gesture must not start while blocked
    __notices.length = 0;
    expect(await p.pushPlugin("x")).toBe(0);
    expect(await p.pluginPushPullPreview("x", "push")).toBeNull();
    expect(await p.removePluginFromServer("x")).toBe(0);
    expect(__notices.every((n) => n.includes("connect first"))).toBe(true);
  });

  it.each([
    ["a different vault id", () => JSON.stringify({ ...JSON.parse(ring.text), vault_id: b64(new Uint8Array(16).fill(7)) }), "now uses a different key"],
    ["a record that does not parse", () => "not json", "does not parse"],
  ])("a pinned device blocks when the server's record has %s", async (_n, text, reason) => {
    const { p } = await boot({ settings: pinFor(), preOnload: withKeyring(() => ({ found: true, text: text() })) });
    expect(p.blockReason()).toBe(FailureKind.E2eeKeyringChanged);
    expect(p.getLastIssue()).toContain(reason);
  });

  it("a build without encryption support names the surface that needs it", async () => {
    setE2eeBuildEnabledForTests(false);
    const missing = await boot({ settings: pinFor(), preOnload: withKeyring(() => ({ found: false })) });
    expect(missing.p.blockReason()).toBe(FailureKind.E2eeUnsupportedBuild);
    expect(missing.p.getLastIssue()).toContain("The encrypted re-create needs encryption support");
    const changed = await boot({ settings: pinFor(), preOnload: withKeyring(() => ({ found: true, text: "junk" })) });
    expect(changed.p.getLastIssue()).toContain("Re-enrol needs encryption support");
    const unpinned = await boot({ preOnload: withKeyring(() => ({ found: true, text: ring.text })) });
    expect(unpinned.p.blockReason()).toBe(FailureKind.E2eeUnsupportedBuild);
    expect(unpinned.p.getLastIssue()).toContain("update the plugin");
    __notices.length = 0;
    (unpinned.any as any).openJoinPrompt(ring.text);
    unpinned.p.reenrol();
    expect(__notices).toHaveLength(2);
    await expect(unpinned.p.createEncryptedVault("n", PW)).rejects.toThrow(/does not support|not support/i);
    await expect(unpinned.p.joinEncryptedVault(ring.text, PW)).rejects.toThrow(/support/i);
    await expect(unpinned.p.createVaultFlow("fresh", true, async () => {})).rejects.toThrow(/support/i);
  });

  it("an unsupported build told 403 by the downgrade guard reports the build, not a retry", async () => {
    setE2eeBuildEnabledForTests(false);
    const { p } = await boot({
      preOnload: (pl) => {
        withKeyring(() => ({ found: true, text: ring.text }))(pl);
        (pl.api_ as any).status = async () => { throw new ConnError("forbidden", { status: 403, endpoint: Endpoint.VaultStatus, wasLogin: false }); };
      },
    });
    expect(p.blockReason()).toBe(FailureKind.E2eeUnsupportedBuild);
  });

  it("a 503 from the keyring probe after a re-login surfaces the server's own message", async () => {
    let calls = 0;
    const { p, any } = await boot({
      settings: { storePassword: true },
      preOnload: (pl) => {
        (pl.api_ as any).keyring = async () => {
          if (++calls === 1) throw new ConnError("unauthorized", { status: 401, endpoint: Endpoint.Keyring, wasLogin: false });
          throw new ConnError("sidecar is gone", { status: 503, endpoint: Endpoint.Keyring, wasLogin: false });
        };
      },
    });
    expect(p.getLogText()).toContain("token rejected — re-logging in");
    expect(any.lastIssue).toBe("sidecar is gone");
  });

  it("an operator-level abort that names encryption is shown with its detail", async () => {
    const { any } = await boot({
      preOnload: (pl) => { (pl.api_ as any).status = async () => ({ status: "error", detail: "keyring rebuild aborted", version: 0, schemaHash: "sha256:cov" }); },
    });
    expect(any.lastIssue).toContain("keyring rebuild aborted");
    const other = await boot({
      preOnload: (pl) => { (pl.api_ as any).status = async () => ({ status: "error", detail: "", version: 0, schemaHash: "sha256:cov" }); },
    });
    expect(other.any.lastIssue).toContain("reindex");
  });

  it("refuses when the server's signature cannot be fetched", async () => {
    const { p } = await boot({ preOnload: (pl) => { (pl.api_ as any).schema = async () => { throw new Error("boom"); }; } });
    expect(p.blockReason()).toBe(FailureKind.VersionMismatch);
    expect(p.getLastIssue()).toBeTruthy();
  });
});

describe("links that name an encrypted vault", () => {
  it("blocks when the server holds no record, or another vault's, for the vault the link named", async () => {
    let answer: { found: true; text: string } | { found: false } = { found: false };
    const { p } = await boot({ preOnload: withKeyring(() => answer) });
    p.setExpectedVaultId(ring.vid);
    await p.reconnect(); await flush();
    expect(p.blockReason()).toBe(FailureKind.E2eeLinkMismatch);
    expect(p.getLastIssue()).toContain("holds no key record");
    p.setExpectedVaultId("AAAAAAAAAAAAAAAAAAAAAA==", "", "default");
    answer = { found: true, text: ring.text };
    await p.reconnect(); await flush();
    expect(p.getLastIssue()).toContain("different encrypted vault");
    answer = { found: true, text: "garbage" };
    await p.reconnect(); await flush();
    expect(p.blockReason()).toBe(FailureKind.E2eeLinkMismatch);
    await expect(p.joinEncryptedVault(ring.text, PW, undefined, "nope")).rejects.toThrow(/different encrypted vault/);
    await expect(p.joinEncryptedVault("garbage", PW, undefined, ring.vid)).rejects.toThrow(/different encrypted vault/);
  });

  it("an expectation keyed to another vault is ignored, and a repoint binds or drops it", async () => {
    const { p, any } = await boot({ preOnload: withKeyring(() => ({ found: false })) });
    p.setExpectedVaultId(ring.vid, "bob", "other");
    await p.reconnect(); await flush();
    expect(p.blockReason()).toBeNull();
    p.setExpectedVaultId(ring.vid);
    p.bindExpectedVid("bob", "v");
    expect(any.e2eeExpected.key).toBe("x|bob/v");
    p.bindExpectedVid("bob", "v");
    expect(any.e2eeExpected.vid).toBe(ring.vid);
    p.bindExpectedVid("", "else");
    expect(any.e2eeExpected).toBeUndefined();
    p.bindExpectedVid("", "else");
    p.setExpectedVaultId(undefined);
    expect(any.e2eeExpected).toBeUndefined();
  });
});

describe("re-enrol", () => {
  it("without a cached record reconnects; with one it prompts once and replaces the pin", async () => {
    __opened.length = 0;
    const { p, any } = await boot({ settings: pinFor() });
    p.reenrol();
    p.openJoinFromCard();
    await flush();
    expect(__opened).toHaveLength(0);
    any.e2eeServerKeyring = ring.text;
    p.reenrol();
    p.reenrol();
    expect(__opened).toHaveLength(1);
    await lastModal().work(PW, () => {});
    expect(p.getLogText()).toContain("re-enrolled this device");
  });
});

describe("creating an encrypted vault", () => {
  const server = (answer: (sent: string) => any, extra: { deleteFails?: boolean } = {}) => {
    let sent = "";
    const created = vi.spyOn(HttpTransport, "createVault").mockImplementation(async (_u, _t, _n, k) => { if (k) sent = JSON.parse(k).vault_id; });
    vi.spyOn(HttpTransport, "keyringOf").mockImplementation(async () => answer(sent));
    const deleted = vi.spyOn(HttpTransport, "deleteOwnVault").mockImplementation(async () => { if (extra.deleteFails) throw new Error("denied"); });
    return { created, deleted };
  };

  it("pins only when the server echoes the vault id that was sent", async () => {
    const { p } = await boot();
    server((sent) => ({ found: true, text: JSON.stringify({ ...JSON.parse(ring.text), vault_id: sent }) }));
    await p.createEncryptedVault("sec", PW);
    expect(p.e2eePinFor("", "sec")?.vk).toMatch(/^[0-9a-f]{64}$/);
    expect(p.getLogText()).toContain("created the encrypted vault 'sec'");
    await expect(p.createVaultFlow("sec", false, async () => {})).rejects.toThrow(/Create it encrypted/);
  });

  it("removes the plaintext vault an old server made, or says so when it cannot", async () => {
    const { p } = await boot();
    const s = server(() => ({ found: false }));
    await expect(p.createEncryptedVault("sec", PW)).rejects.toThrow(/which was deleted again/);
    expect(s.deleted).toHaveBeenCalledTimes(1);
    s.deleted.mockRejectedValueOnce(new Error("denied"));
    await expect(p.createEncryptedVault("sec", PW)).rejects.toThrow(/deleting it failed \(denied\)/);
    expect(p.e2eePinFor("", "sec")).toBeUndefined();
  });

  it("fails closed, deleting nothing, on another vault's record", async () => {
    const { p } = await boot();
    const s = server(() => ({ found: true, text: ring.text }));
    await expect(p.createEncryptedVault("sec", PW)).rejects.toThrow(/different vault id/);
    expect(s.deleted).not.toHaveBeenCalled();
    expect(p.e2eePinFor("", "sec")).toBeUndefined();
  });

  it("the create flow runs the password dialog, then onDone; closing it cancels", async () => {
    const { p } = await boot();
    server((sent) => ({ found: true, text: JSON.stringify({ ...JSON.parse(ring.text), vault_id: sent }) }));
    __opened.length = 0;
    const done = vi.fn(async () => {});
    const flow = p.createVaultFlow("sec", true, done);
    await lastModal().work(PW, () => {});
    await flow;
    expect(done).toHaveBeenCalledTimes(1);
    const cancelled = p.createVaultFlow("sec2", true, done);
    lastModal().opts.onCancel();
    await expect(cancelled).rejects.toThrow("cancelled");
    const failing = p.createVaultFlow("sec3", true, done);
    vi.spyOn(HttpTransport, "createVault").mockRejectedValue("boom");
    await expect(lastModal().work(PW, () => {})).rejects.toBe("boom");
    lastModal().opts.onCancel();
    await expect(failing).rejects.toThrow("cancelled");
  });

  const conflictFlow = async (p: TestPlugin, error: unknown, done = vi.fn(async () => {})) => {
    vi.spyOn(HttpTransport, "createVault").mockRejectedValueOnce(error);
    __opened.length = 0;
    const flow = p.createVaultFlow("dup", true, done);
    const pwModal = lastModal();
    await pwModal.work(PW, () => {});
    return { flow, done, conflict: lastModal() };
  };

  it("a 409 on an encrypted name offers join; declining cancels", async () => {
    const { p } = await boot();
    vi.spyOn(HttpTransport, "keyringOf").mockResolvedValue({ found: true, text: ring.text });
    const { flow, conflict } = await conflictFlow(p, new ConnError("exists", { status: 409, endpoint: Endpoint.Other, wasLogin: false }));
    expect(modalName()).toBe("CreateConflictModal");
    expect(conflict.decision.kind).toBe("join");
    conflict.actions.onCancel();
    await expect(flow).rejects.toThrow("cancelled");
  });

  it("a 409 join by name pins that vault and switches to it", async () => {
    const { p } = await boot();
    vi.spyOn(HttpTransport, "keyringOf").mockResolvedValue({ found: true, text: ring.text });
    const { flow, conflict } = await conflictFlow(p, new Error("create: HTTP 409"));
    __opened.length = 0;
    conflict.actions.join();
    await flow;
    await until(() => modalName() === "JoinVaultModal");
    await lastModal().work(PW, () => {});
    expect(p.e2eePinFor("", "dup")?.e2eeVaultId).toBe(ring.vid);
    expect(p.settings.vaultId).toBe("dup");
  });

  it("join by name reports a vault that is not encrypted, or a record it cannot read", async () => {
    const { any } = await boot();
    __notices.length = 0;
    const spy = vi.spyOn(HttpTransport, "keyringOf").mockResolvedValue({ found: false });
    await any.openJoinForName("plain");
    spy.mockRejectedValue(new Error("offline"));
    await any.openJoinForName("plain");
    spy.mockRejectedValue("raw");
    await any.openJoinForName("plain");
    expect(__notices[0]).toContain("not encrypted after all");
    expect(__notices[1]).toContain("could not read the vault's key record — offline");
    expect(__notices[2]).toContain("raw");
  });

  it("a 409 on a plaintext name offers delete-then-retry, which ends in a pinned encrypted vault", async () => {
    const { p } = await boot();
    const s = server((sent) => (sent ? { found: true, text: JSON.stringify({ ...JSON.parse(ring.text), vault_id: sent }) } : { found: false }));
    vi.spyOn(HttpTransport, "freshSignatureEndpoints").mockResolvedValue(["GET /api/v/:vault/keyring"]);
    const { flow, done, conflict } = await conflictFlow(p, new Error("vault exists"));
    expect(conflict.decision.kind).toBe("delete");
    await conflict.actions.deleteThenRetry();
    await flow;
    expect(s.deleted).toHaveBeenCalled();
    expect(done).toHaveBeenCalled();
    expect(p.e2eePinFor("", "dup")).toBeDefined();
  });

  it("a delete-then-retry whose delete fails rejects the flow", async () => {
    const { p } = await boot();
    server(() => ({ found: false }), { deleteFails: true });
    vi.spyOn(HttpTransport, "freshSignatureEndpoints").mockResolvedValue(null);
    const { flow, conflict } = await conflictFlow(p, new Error("vault exists"));
    expect(conflict.decision.kind).toBe("upgradeServer");
    const rejected = expect(flow).rejects.toThrow("denied");
    await expect(conflict.actions.deleteThenRetry()).rejects.toThrow("denied");
    await rejected;
  });

  it("re-creating a vanished vault: cancel does nothing, plaintext repopulates, a failure is reported", async () => {
    const { p } = await boot();
    const create = vi.spyOn(HttpTransport, "createVault").mockResolvedValue(undefined);
    __opened.length = 0;
    const cancelled = p.recreateVault();
    lastModal().resolve(undefined);
    await cancelled;
    expect(create).not.toHaveBeenCalled();
    const plain = p.recreateVault();
    lastModal().resolve(false);
    await plain;
    expect(p.getLogText()).toContain("re-created vault 'default' — repopulating");
    create.mockRejectedValueOnce(new Error("nope"));
    await p.recreateVault(false);
    expect(p.getLogText()).toContain("could not re-create the vault: nope");
    create.mockRejectedValueOnce("stringy");
    await p.recreateVault(false);
    expect(p.getLogText()).toContain("could not re-create the vault: stringy");
    create.mockRejectedValueOnce(new Error("cancelled"));
    const before = p.getLogText().split("could not re-create").length;
    await p.recreateVault(false);
    expect(p.getLogText().split("could not re-create").length).toBe(before);
  });

  it("re-creating encrypted says so in the log", async () => {
    const { p } = await boot();
    server((sent) => ({ found: true, text: JSON.stringify({ ...JSON.parse(ring.text), vault_id: sent }) }));
    __opened.length = 0;
    const run = p.recreateVault(true);
    await lastModal().work(PW, () => {});
    await run;
    expect(p.getLogText()).toContain("re-created vault 'default' (encrypted)");
  });

  it("tells an encrypted mount source apart from a plaintext or unreachable one", async () => {
    const { p } = await boot();
    const spy = vi.spyOn(HttpTransport, "keyringOf").mockResolvedValue({ found: true, text: "k" });
    expect(await p.sourceVaultEncrypted("bob", "v")).toBe(true);
    await expect(p.addMount({ source: { owner: "bob", vaultId: "v", sourcePath: "" }, mountPoint: "M", direction: "pull" })).rejects.toThrow(/'bob\/v' is end-to-end encrypted/);
    await expect(p.addMount({ source: { owner: "", vaultId: "v", sourcePath: "" }, mountPoint: "M", direction: "pull" })).rejects.toThrow(/'v' is end-to-end encrypted/);
    expect(p.mounts()).toEqual([]);
    spy.mockRejectedValue(new ConnError("gone", { status: 503, endpoint: Endpoint.Keyring, wasLogin: false }));
    expect(await p.sourceVaultEncrypted("", "v")).toBe(true);
    spy.mockRejectedValue(new Error("offline"));
    expect(await p.sourceVaultEncrypted("", "v")).toBe(false);
  });

  it("deleting a vault reconnects only when it is this device's own current vault", async () => {
    const { p, api } = await boot();
    const del = vi.spyOn(HttpTransport, "deleteOwnVault").mockResolvedValue(undefined);
    const status = vi.spyOn(api, "status");
    await p.deleteVaultOnServer("other");
    await p.deleteVaultOnServer(undefined, { reconnect: false });
    p.settings.vaultOwner = "bob";
    await p.deleteVaultOnServer();
    await flush();
    expect(status).not.toHaveBeenCalled();
    p.settings.vaultOwner = undefined;
    await p.deleteVaultOnServer();
    await flush();
    expect(status).toHaveBeenCalled();
    expect(del).toHaveBeenCalledTimes(4);
  });
});
