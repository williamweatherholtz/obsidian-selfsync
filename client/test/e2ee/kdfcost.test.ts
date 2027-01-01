import { describe, it, expect } from "vitest";
import { KDF_COST_RUNS, kdfCostReport, measureKdfCost, median } from "../../src/e2ee/kdfcost";
import { KDF_DEFAULT } from "../../src/e2ee/kdf";

describe("KDF cost measurement (issue018)", () => {
  it("median: odd, even, unsorted, single, and refuses an empty list", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([7])).toBe(7);
    const input = [3, 1, 2]; median(input);
    expect(input).toEqual([3, 1, 2]);
    expect(() => median([])).toThrow("median of no values");
  });

  it("runs three derivations at the shipped cost and returns durations only", async () => {
    const calls: any[] = [];
    const clock = [0, 4_800, 10_000, 14_700, 20_000, 24_900];
    const done: number[] = [];
    const r = await measureKdfCost((n) => done.push(n), (async (pw: string, params: any) => { calls.push({ pw, params }); return new Uint8Array([1, 2, 3]); }) as any, () => clock.shift()!);
    expect(calls).toHaveLength(KDF_COST_RUNS);
    for (const c of calls) expect(c.params).toMatchObject({ alg: "argon2id", ...KDF_DEFAULT });
    expect(calls[0].params.salt).toHaveLength(16);
    expect(done).toEqual([1, 2, 3]);
    expect(r).toEqual({ cost: KDF_DEFAULT, runs: [4.8, 4.7, 4.9], median: 4.8 }); // no key material in the result
  });

  it("the report carries the OS, the cost triple and a ready keel line", () => {
    const text = kdfCostReport({ cost: { m_kib: 32768, t: 3, p: 1 }, runs: [4.8, 4.7, 4.9], median: 4.8 }, "android");
    expect(text).toContain("OS: android");
    expect(text).toContain("Cost: m=32768 KiB, t=3, p=1");
    expect(text).toContain('keel record measurement --indicator e2eePhoneKdfWallTime --value 4.80 --source "android:obsidian:32MiB-t3-p1 runs 4.80,4.70,4.90"');
  });

  it("the real Argon2id runs through the same path", async () => {
    const r = await measureKdfCost();
    expect(r.runs).toHaveLength(3);
    expect(r.median).toBeGreaterThan(0);
  }, 60_000);
});
