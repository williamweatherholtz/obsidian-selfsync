import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { HttpTransport } from "../src/transport";
import { CommitConflictError } from "../src/protocol";

const { req } = vi.hoisted(() => ({ req: vi.fn() }));
vi.mock("obsidian", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requestUrl: req,
}));

type Res = { status: number; json?: unknown; text?: string; headers?: Record<string, string> };
const respond = (r: Res) => req.mockResolvedValue({ json: {}, arrayBuffer: new ArrayBuffer(0), ...r });
const sent = () => req.mock.calls[0][0] as { url: string; method: string; body?: string; headers?: Record<string, string> };
const HTTPS = "https://ok.example";
const t = (owner = "", device = "", name = "") => new HttpTransport(HTTPS, "tok", "my vault", owner, device, name);
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a rejection"); }, (e) => e);

beforeEach(() => req.mockReset());
afterEach(() => vi.unstubAllGlobals());

describe("passwords never cross cleartext http", () => {
  it.each([
    ["register", () => HttpTransport.register("http://remote.example", "u", "p")],
    ["redeemRegister", () => HttpTransport.redeemRegister("http://remote.example", "l", "u", "p")],
  ])("%s refuses before sending", async (_n, call) => {
    await expect(call()).rejects.toThrow("new password over an unencrypted");
    expect(req).not.toHaveBeenCalled();
  });

  it("register posts an empty invite by default over https", async () => {
    respond({ status: 200 });
    await HttpTransport.register(HTTPS, "u", "p");
    expect(JSON.parse(sent().body!)).toEqual({ username: "u", password: "p", invite: "" });
  });
});

describe("error classification inputs", () => {
  it.each([
    [{ "retry-after": "30" }, 30],
    [{ "Retry-After": "12" }, 12],
    [{ "retry-after": "soon" }, undefined],
    [{ "retry-after": "-5" }, undefined],
    [undefined, undefined],
  ])("429 with headers %o waits %s seconds", async (headers, secs) => {
    respond({ status: 429, headers });
    const e = await failure(t().changes(0));
    expect(e.info.retryAfterSecs).toBe(secs);
    expect(e.message).toBe("changes: HTTP 429");
  });

  it("replaces an oversized error page with the status and truncates the hint", async () => {
    respond({ status: 502, text: "x".repeat(400) });
    const e = await failure(t().changes(0));
    expect(e.message).toBe("changes: HTTP 502");
    expect(e.info.bodyHint).toHaveLength(300);
  });

  it("copes with a response that has no text at all", async () => {
    req.mockResolvedValue({ status: 500, text: undefined });
    const e = await failure(t().changes(0));
    expect(e.message).toBe("changes: HTTP 500");
    expect(e.info.bodyHint).toBeUndefined();
  });
});

describe("keyring lookup", () => {
  it.each([
    ["own vault", "", `${HTTPS}/api/v/n%20v/keyring`],
    ["shared vault", "o w", `${HTTPS}/api/u/o%20w/n%20v/keyring`],
  ])("by name, %s", async (_n, owner, url) => {
    respond({ status: 200, text: "{\"k\":1}" });
    expect(await HttpTransport.keyringOf(HTTPS, "tok", "n v", owner)).toEqual({ found: true, text: "{\"k\":1}" });
    expect(sent().url).toBe(url);
  });

  it("404 means no keyring and other answers fail", async () => {
    respond({ status: 404 });
    expect(await HttpTransport.keyringOf(HTTPS, "tok", "v")).toEqual({ found: false });
    expect(await t().keyring()).toEqual({ found: false });
    respond({ status: 401, text: "unauthorized" });
    expect((await failure(HttpTransport.keyringOf(HTTPS, "tok", "v"))).info.status).toBe(401);
    expect((await failure(t().keyring())).message).toBe("unauthorized");
  });

  it("yields empty text for a bodiless 200", async () => {
    req.mockResolvedValue({ status: 200 });
    expect(await HttpTransport.keyringOf(HTTPS, "tok", "v")).toEqual({ found: true, text: "" });
    expect(await t().keyring()).toEqual({ found: true, text: "" });
  });
});

describe("account calls", () => {
  it("sends the keyring record with a new encrypted vault", async () => {
    respond({ status: 200 });
    await HttpTransport.createVault(HTTPS, "tok", "v", "{record}");
    expect(JSON.parse(sent().body!)).toEqual({ name: "v", keyring: "{record}" });
  });

  it("password change surfaces the server's reason", async () => {
    respond({ status: 400, text: "password too short" });
    await expect(HttpTransport.changePassword(HTTPS, "tok", "a", "b")).rejects.toThrow("password too short");
    respond({ status: 500 });
    await expect(HttpTransport.changePassword(HTTPS, "tok", "a", "b")).rejects.toThrow("change password: HTTP 500");
  });

  it("a share link defaults to no label and no expiry, and honours a ttl", async () => {
    respond({ status: 200, json: { token: "abc" } });
    expect(await HttpTransport.createShareLink(HTTPS, "tok", "v", "read")).toBe("abc");
    expect(JSON.parse(sent().body!)).toEqual({ vault: "v", perm: "read", label: "", ttl_secs: null });
    req.mockClear();
    await HttpTransport.createShareLink(HTTPS, "tok", "v", "readWrite", "l", 60);
    expect(JSON.parse(sent().body!).ttl_secs).toBe(60);
  });

  it("the banner is empty when the server gives a non-string or an unparsable page", async () => {
    respond({ status: 200, json: { banner: 5 } });
    expect(await HttpTransport.fetchBanner(HTTPS)).toBe("");
    req.mockResolvedValue({ status: 200, get json(): unknown { throw new Error("html"); } });
    expect(await HttpTransport.fetchBanner(HTTPS)).toBe("");
  });
});

describe("chunk and delete failures", () => {
  it("does not hand back or accept a chunk on a failed request", async () => {
    respond({ status: 404, text: "no such chunk" });
    await expect(t().getChunk("h")).rejects.toThrow("no such chunk");
    await expect(t().putChunk("h", new Uint8Array([1]))).rejects.toThrow("no such chunk");
  });

  it("rejects a missing-chunks answer that is not a list of strings", async () => {
    respond({ status: 200, json: { missing: [1] } });
    await expect(t().missing(["h"])).rejects.toThrow("malformed");
  });

  it("sends the expected version and device provenance on a delete", async () => {
    respond({ status: 200 });
    await t("owner", "d 1", "My PC").deleteFile("a b.md", 7);
    expect(sent().url).toBe(`${HTTPS}/api/u/owner/my%20vault/file?path=a%20b.md&expected_version=7&device_id=d%201&device_name=My%20PC`);
  });

  it("treats an already-deleted file as done", async () => {
    respond({ status: 404 });
    await expect(t().deleteFile("a.md")).resolves.toBeUndefined();
    expect(sent().url).not.toContain("expected_version");
  });

  it("reports a stale delete as a conflict and other failures as errors", async () => {
    respond({ status: 409 });
    await expect(t().deleteFile("a.md", 1)).rejects.toBeInstanceOf(CommitConflictError);
    respond({ status: 500 });
    await expect(t().deleteFile("a.md")).rejects.toThrow("deleteFile: HTTP 500");
  });
});

describe("realtime socket", () => {
  class FakeSocket {
    static last: FakeSocket;
    onmessage: ((ev: { data: string }) => void) | null = null;
    constructor(public url: string, public protocols: string[]) { FakeSocket.last = this; }
  }

  it("notifies only for change frames and survives garbage", () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    let n = 0;
    t("o w").connectWs(() => n++);
    const ws = FakeSocket.last;
    expect(ws.url).toBe("wss://ok.example/api/ws?vault=my%20vault&owner=o%20w");
    expect(ws.protocols).toEqual(["selfsync.v1", "auth.tok"]);
    for (const data of ["{\"type\":\"ping\"}", "not json", "{\"type\":\"changed\"}"]) ws.onmessage!({ data });
    expect(n).toBe(1);
  });

  it("omits the owner for your own vault", () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    t().connectWs(() => {});
    expect(FakeSocket.last.url).not.toContain("owner=");
  });

  it("returns null when a socket cannot be created", () => {
    vi.stubGlobal("WebSocket", class { constructor() { throw new Error("blocked"); } });
    expect(t().connectWs(() => {})).toBeNull();
  });
});
