// Key rotation (D0125) end to end: the REAL plugin over HTTP against the REAL server binary. Alice owns an encrypted
// vault shared with bob and carol. She removes carol and changes the key while bob is still editing. Nothing is lost,
// bob's old key is refused until he enters the new password, and carol, who kept everything she ever had, cannot read
// what is written afterwards.
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import SelfSyncPlugin from "../src/main";
import { reconcileAll } from "../src/reconcile";
import { createKeyring, openKeyring } from "../src/e2ee/keyring";
import { deriveSubkeys } from "../src/e2ee/subkeys";
import { E2eeCodec } from "../src/e2ee/codec";
import { hex } from "../src/e2ee/bytes";
import { FailureKind } from "../src/connstate";
import { startServer, serverBin, NodeTransport, dec, RunningServer } from "./e2e-helpers";
import { E2eeNodeTransport, mkE2eeClient, edep } from "./e2ee-real-helpers";
import { boot, installHost, until, enc } from "./cov-main-helpers";

const hook = vi.hoisted(() => ({ beforeRotate: undefined as undefined | (() => Promise<void>) }));
vi.mock("obsidian", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  requestUrl: async (p: any) => { // Obsidian's transport, carried by fetch
    if (/\/rotate$/.test(p.url) && hook.beforeRotate) { const f = hook.beforeRotate; hook.beforeRotate = undefined; await f(); }
    const r = await fetch(p.url, { method: p.method, body: p.body, headers: { ...p.headers, ...(p.contentType ? { "content-type": p.contentType } : {}) } });
    const buf = await r.arrayBuffer(); const text = new TextDecoder().decode(buf);
    return { status: r.status, text, arrayBuffer: buf, headers: {}, get json() { return JSON.parse(text); } };
  },
}));

const OLD = "correct horse battery staple!", NEW = "a brand new long password";
const open = async (pw: string, text: string) => { const o = await openKeyring(pw, text); return E2eeCodec.fromKeys(await deriveSubkeys(o.vk, o.vaultId)); };

describe.skipIf(!existsSync(serverBin))("key rotation against the real server", () => {
  installHost();
  let server: RunningServer; const roots: string[] = [];
  const root = (t: string) => { const r = mkdtempSync(path.join(os.tmpdir(), `nls-rot-${t}-`)); roots.push(r); return r; };
  beforeAll(async () => { server = await startServer(); }, 30_000);
  afterAll(async () => { await server?.stop(); for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); });

  it("locks the removed collaborator out, loses nothing, and lets the others back in with the new password", async () => {
    const base = server.base;
    const admin = await NodeTransport.login(base, "admin", "admin");
    const tok: Record<string, string> = {};
    for (const u of ["alice", "bob", "carol"]) { await NodeTransport.createUser(base, admin, u, "vaultpw12"); tok[u] = await NodeTransport.login(base, u, "vaultpw12"); }
    const made = await createKeyring(OLD, { kdf: { m_kib: 64, t: 1, p: 1 } });
    const ring = JSON.stringify(made.keyring), vid = made.keyring.vault_id, oldCodec = await open(OLD, ring);
    await E2eeNodeTransport.createVault(base, tok.alice, "notes", ring);
    for (const u of ["bob", "carol"]) await NodeTransport.redeemShareLink(base, tok[u], await NodeTransport.createShareLink(base, tok.alice, "notes", "readWrite"));
    const peer = (u: string, codec: E2eeCodec, key: string, dir = root(u)) => mkE2eeClient(dir, new E2eeNodeTransport(base, tok[u], "notes", "alice", true, key), codec, u);

    // Alice runs the real plugin; bob and carol are enrolled and in sync.
    const host = new URL(base).host;
    const big = "0123456789abcdef".repeat(20_000);
    const { p, io } = await boot({
      seed: { "plan.md": "line one\nline two\nline three\n", "big.txt": big, "drop.md": "bob deletes this\n" },
      settings: { serverUrl: base, username: "alice", password: "vaultpw12", vaultId: "notes", e2ee: { [`${host}|/notes`]: { e2eeVaultId: vid, vk: hex(made.vk) } } },
      preOnload: (q: any) => {
        const real = Object.getPrototypeOf(Object.getPrototypeOf(q)).buildApi as (t: string) => any;
        expect(real).toBe((SelfSyncPlugin.prototype as any).buildApi);
        q.buildApi = (t: string) => Object.assign(real.call(q, t), { connectWs: () => null });
        q.loginRemote = async () => tok.alice;
      },
    });
    await until(() => p.statusText() === "idle" && p.blockReason() === null, 15_000);
    const bobRoot = root("bob");
    const bob = peer("bob", oldCodec, vid, bobRoot), carol = peer("carol", oldCodec, vid);
    await fs.writeFile(path.join(bob.root, "only-bob.bin"), Buffer.from([0, 255, 1, 254]));
    await reconcileAll(edep(bob)); await reconcileAll(edep(carol));
    expect(dec(await carol.io.read("plan.md"))).toContain("line two");

    // Remove carol, then change the key. Bob commits an edit after the copy was taken, before the swap.
    await fetch(`${base}/api/admin/shares`, { method: "DELETE", headers: { authorization: `Bearer ${tok.alice}`, "content-type": "application/json" }, body: JSON.stringify({ vault: "notes", grantee: "carol" }) });
    const pending = await NodeTransport.createShareLink(base, tok.alice, "notes", "read");
    hook.beforeRotate = async () => { await fs.writeFile(path.join(bob.root, "plan.md"), "line one\nline two\nline three (bob, mid-change)\n"); await fs.rm(path.join(bob.root, "drop.md")); await reconcileAll(edep(bob)); };
    await p.rotateVaultKey(NEW);
    await until(() => p.statusText() === "idle" && p.blockReason() === null, 15_000);

    // The server holds the new key only, and no copy of anything under the old one.
    const now = (await E2eeNodeTransport.keyring(base, tok.alice, "notes")).text;
    expect(JSON.parse(now).vault_id).not.toBe(vid);
    await expect(openKeyring(OLD, now)).rejects.toThrow(/wrong password/);
    expect(readdirSync(path.join(server.dataDir, "alice")).filter((n) => n.startsWith("."))).toEqual([]);
    await expect(NodeTransport.redeemShareLink(base, tok.carol, pending), "an unused link is revoked").rejects.toThrow();

    // Alice syncs on under the new key and has bob's late edit.
    expect(p.contentCodec().tag).toBe((await open(NEW, now)).tag);
    await until(() => dec(io.files.get("plan.md")!).includes("(bob, mid-change)"), 15_000);
    expect([...io.files.keys()].filter((f) => f.includes("conflict"))).toEqual([]);
    await until(() => !io.files.has("drop.md"), 15_000);

    // Bob's device still holds the old key: refused, whatever it tries, and told why.
    await fs.writeFile(path.join(bob.root, "late.md"), "written under the old key");
    await expect(reconcileAll(edep(bob))).rejects.toThrow(/503/);
    await expect(bob.api.putChunk("0".repeat(64), new Uint8Array(4))).rejects.toThrow(/encryption key was changed/);
    // With the new password he is back, and his unsent note arrives.
    const again = peer("bob", await open(NEW, now), JSON.parse(now).vault_id, bobRoot);
    await reconcileAll(edep(again));
    expect(dec(await again.io.read("plan.md"))).toBe("line one\nline two\nline three (bob, mid-change)\n");
    const row = (await again.api.changes(0)).upserts.find((u) => u.path === "late.md")!;
    expect(row).toBeTruthy();

    // Carol has no access. Even holding the stored bytes, her key opens nothing written since.
    await expect(reconcileAll(edep(carol))).rejects.toThrow();
    const stored = await again.api.getChunk(row.chunks[0]);
    expect(dec(await again.codec!.decodeChunk(stored))).toBe("written under the old key");
    await expect(oldCodec.decodeChunk(stored)).rejects.toThrow();

    // A fresh device gets every file, byte for byte.
    const fresh = peer("bob", await open(NEW, now), JSON.parse(now).vault_id, root("fresh"));
    await reconcileAll(edep(fresh));
    expect([...(await fresh.io.list()).keys()].sort()).toEqual(["big.txt", "late.md", "only-bob.bin", "plan.md"]);
    expect(dec(await fresh.io.read("big.txt")) === big).toBe(true);
    expect([...(await fresh.io.read("only-bob.bin"))]).toEqual([0, 255, 1, 254]);
  }, 90_000);

  it("another of the owner's devices, connected with the old key, is stopped with the key-changed card and re-enrols", async () => {
    const base = server.base, tok = await NodeTransport.login(base, "admin", "admin");
    const made = await createKeyring(OLD, { kdf: { m_kib: 64, t: 1, p: 1 } }), ring = JSON.stringify(made.keyring);
    await E2eeNodeTransport.createVault(base, tok, "two", ring);
    const device = async (seed: Record<string, string>) => (await boot({
      seed, settings: { serverUrl: base, username: "admin", password: "admin", vaultId: "two", e2ee: { [`${new URL(base).host}|/two`]: { e2eeVaultId: made.keyring.vault_id, vk: hex(made.vk) } } },
      preOnload: (q: any) => {
        const real = (SelfSyncPlugin.prototype as any).buildApi as (t: string) => any;
        q.buildApi = (t: string) => Object.assign(real.call(q, t), { connectWs: () => null });
        q.loginRemote = async () => tok;
      },
    }));
    const a = await device({ "n.md": "one\n" });
    await until(() => a.p.statusText() === "idle" && a.p.blockReason() === null, 15_000);
    const b = await device({});
    await until(() => b.io.files.has("n.md"), 15_000);
    await a.p.rotateVaultKey(NEW);
    b.io.files.set("offline.md", enc("written on b\n"));
    await b.p.reconnect();
    await until(() => b.p.blockReason() === FailureKind.E2eeKeyringChanged, 15_000);
    expect(b.p.getLastIssue()).toContain("encryption key was changed");
    const text = (await E2eeNodeTransport.keyring(base, tok, "two")).text;
    await expect(b.p.joinEncryptedVault(text, OLD, undefined, undefined, true)).rejects.toThrow(/wrong password/);
    await b.p.joinEncryptedVault(text, NEW, undefined, undefined, true);
    await until(() => b.p.statusText() === "idle" && b.p.blockReason() === null, 15_000);
    await a.p.reconnect();
    await until(() => a.io.files.has("offline.md"), 15_000);
    expect([...b.io.files.keys()].filter((f) => f.includes("conflict"))).toEqual([]);
  }, 60_000);
});
