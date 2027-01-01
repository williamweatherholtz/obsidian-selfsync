// @vitest-environment happy-dom
// Two defects found while covering the wizard and the log: a sign-in outliving a server change (the old
// server's token would be sent to the new one), and a log that never rotated when appends were synchronous.
import { describe, it, expect, vi, afterEach } from "vitest";
import { SetupWizardModal } from "../src/setupwizard";
import { HttpTransport } from "../src/transport";
import { FileLog, FILE_LOG_MAX_BYTES } from "../src/filelog";
import { fakePlugin, buttonByText, textByName, typeInto } from "./ui-dom-harness";
import { bridgeObsidian, mount, settle } from "./cov-ui-helpers";

bridgeObsidian();

afterEach(() => vi.restoreAllMocks());

describe("a sign-in does not outlive a server change", () => {
  it("never sends the old server's token to a newly typed server", async () => {
    vi.spyOn(HttpTransport, "login").mockResolvedValue({ token: "old-token", mustChange: false });
    vi.spyOn(HttpTransport, "listVaults").mockResolvedValue(["notes"]);
    const create = vi.spyOn(HttpTransport, "createVault").mockResolvedValue(undefined);
    const plugin = fakePlugin({ settings: { serverUrl: "https://old.example", authToken: "" }, isOwnAccount: () => true });
    const m: any = mount(new SetupWizardModal(plugin.app, plugin as any));
    m.onOpen();
    typeInto(textByName(m.contentEl, "Username"), "alice");
    typeInto(textByName(m.contentEl, "Password"), "pw123456");
    buttonByText(m.contentEl, "Log in").click();
    await settle();

    typeInto(textByName(m.contentEl, "Server URL"), "https://new.example");
    buttonByText(m.contentEl, "Start syncing").click();
    await settle();

    expect(plugin.settings.authToken).toBe("");
    expect(plugin.settings.serverUrl).toBe("https://old.example");
    expect(create).not.toHaveBeenCalled();
    expect(buttonByText(m.contentEl, "Log in")).toBeTruthy();
    expect(m.contentEl.textContent).toContain("Log in to choose or create a vault.");
  });
});

describe("a synchronously appended log still rotates", () => {
  it("keeps a line logged while it is rotating", async () => {
    const files = new Map<string, string>([["l", "x".repeat(FILE_LOG_MAX_BYTES)]]);
    let log: FileLog;
    let during = true;
    const fs = {
      append: async (p: string, d: string) => void files.set(p, (files.get(p) ?? "") + d),
      write: async (p: string, d: string) => void files.set(p, d),
      read: async (p: string) => { const v = files.get(p)!; if (during) { during = false; log.info("during"); } return v; },
      exists: async (p: string) => files.has(p),
      stat: async (p: string) => (files.has(p) ? { size: files.get(p)!.length } : null),
      remove: async (p: string) => void files.delete(p),
    };
    log = new FileLog(fs, "l", "info", (t) => void files.set("l", files.get("l")! + t));
    log.info("one");
    await log.flush();
    await log.flush();
    expect(files.get("l")! + files.get("l.1")!).toContain("INF during");
  });

  it("moves a full log to .1", async () => {
    const files = new Map<string, string>([["l", "x".repeat(FILE_LOG_MAX_BYTES)]]);
    const fs = {
      append: async (p: string, d: string) => void files.set(p, (files.get(p) ?? "") + d),
      write: async (p: string, d: string) => void files.set(p, d),
      read: async (p: string) => files.get(p)!,
      exists: async (p: string) => files.has(p),
      stat: async (p: string) => (files.has(p) ? { size: files.get(p)!.length } : null),
      remove: async (p: string) => void files.delete(p),
    };
    const log = new FileLog(fs, "l", "info", (t) => void files.set("l", files.get("l")! + t));
    log.info("one");
    await log.flush();
    expect(files.get("l.1")).toMatch(/INF one\n$/);
    expect(files.get("l")).toBe("");
    log.info("two");
    await log.flush();
    expect(files.get("l")).toMatch(/^\S+ #2 INF two\n$/);
  });
});
