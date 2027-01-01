// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Platform } from "obsidian";
import { KdfCostModal, osLabel } from "../src/kdfcostui";
import { buttonByText } from "./ui-dom-harness";
import { bridgeObsidian, __notices, text, title, settle, deferred } from "./cov-ui-helpers";

bridgeObsidian();
beforeEach(() => { __notices.length = 0; });
afterEach(() => { vi.unstubAllGlobals(); });
const RESULT = { cost: { m_kib: 32768, t: 3, p: 1 }, runs: [4.8, 4.7, 4.9], median: 4.8 };

describe("Measure encryption password cost (issue018)", () => {
  it("counts the runs, then shows the median and copies the report", async () => {
    const d = deferred<any>();
    let onRun!: (n: number) => void;
    const m = new KdfCostModal({} as any, ((cb: any) => { onRun = cb; return d.promise; }) as any) as any;
    m.open();
    expect(title(m)).toBe("Encryption password cost");
    expect(text(m)).toContain("run 1 of 3");
    onRun(1); expect(text(m)).toContain("run 2 of 3");
    onRun(3); expect(text(m)).toContain("run 2 of 3");
    d.resolve(RESULT); await settle();
    expect(text(m)).toContain("about 4.80 seconds");
    const writeText = vi.fn(async (_t: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    buttonByText(m.contentEl, "Copy").click(); await settle();
    expect(writeText.mock.calls[0][0]).toContain("--indicator e2eePhoneKdfWallTime --value 4.80");
    expect(__notices.at(-1)).toContain("measurement copied");
    writeText.mockRejectedValueOnce(new Error("denied"));
    buttonByText(m.contentEl, "Copy").click(); await settle();
    expect(__notices.at(-1)).toContain("copy failed");
    buttonByText(m.contentEl, "Close").click();
    expect(m.contentEl.childElementCount).toBe(0);
  });

  it("closing mid-run leaves the closed modal empty, on success and on failure", async () => {
    for (const end of ["resolve", "reject"] as const) {
      const d = deferred<any>();
      const m = new KdfCostModal({} as any, (() => d.promise) as any) as any;
      m.open(); m.close();
      if (end === "resolve") d.resolve(RESULT); else d.reject(new Error("late"));
      await settle();
      expect(m.contentEl.childElementCount).toBe(0);
    }
  });

  it.each([[new Error("out of memory"), "out of memory"], ["odd", "odd"]])("shows a failure (%s)", async (thrown, shown) => {
    const m = new KdfCostModal({} as any, (async () => { throw thrown; }) as any) as any;
    m.open(); await settle();
    expect(text(m)).toBe(`The measurement failed: ${shown}`);
  });

  it("names the OS", () => {
    const P = Platform as any;
    const keys = ["isIosApp", "isAndroidApp", "isMacOS", "isWin"];
    const saved = keys.map((k) => P[k]);
    const only = (on: string) => { for (const k of keys) P[k] = k === on; return osLabel(); };
    try {
      expect(["isIosApp", "isAndroidApp", "isMacOS", "isWin", ""].map(only)).toEqual(["ios", "android", "macos", "windows", "linux"]);
    } finally { keys.forEach((k, i) => { P[k] = saved[i]; }); }
  });
});
