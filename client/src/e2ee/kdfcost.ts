// The wall-time instrument for the encryption password cost (issue018, D0112, D0115). It times the plugin's own
// Argon2id at the shipped default on THIS device. The password is a constant, never user input, and the derived
// key is dropped inside timeOneRun: only durations leave this file.
import { utf8 } from "./bytes";
import { KDF_DEFAULT, deriveKek, type KdfCost } from "./kdf";

const THROWAWAY_PASSWORD = "selfsync kdf cost measurement";
const THROWAWAY_SALT = utf8("selfsync-kdfcost"); // 16 bytes
export const KDF_COST_RUNS = 3;

export interface KdfCostResult { cost: KdfCost; runs: number[]; median: number }

/** The middle value; the mean of the two middle values for an even count. */
export function median(values: number[]): number {
  if (values.length === 0) throw new Error("median of no values");
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

type Derive = typeof deriveKek;

async function timeOneRun(cost: KdfCost, derive: Derive, now: () => number): Promise<number> {
  const t0 = now();
  await derive(THROWAWAY_PASSWORD, { alg: "argon2id", salt: THROWAWAY_SALT, ...cost });
  return (now() - t0) / 1000;
}

/** Three runs at the shipped cost, one after another, in seconds. */
export async function measureKdfCost(onRun: (done: number) => void = () => {}, derive: Derive = deriveKek, now: () => number = () => performance.now()): Promise<KdfCostResult> {
  const runs: number[] = [];
  for (let i = 0; i < KDF_COST_RUNS; i++) {
    runs.push(await timeOneRun(KDF_DEFAULT, derive, now));
    onRun(i + 1);
  }
  return { cost: { ...KDF_DEFAULT }, runs, median: median(runs) };
}

/** What the copy button puts on the clipboard: the device OS, the cost and a line ready to record. */
export function kdfCostReport(r: KdfCostResult, os: string): string {
  const cost = `${r.cost.m_kib / 1024}MiB-t${r.cost.t}-p${r.cost.p}`;
  const runs = r.runs.map((s) => s.toFixed(2)).join(",");
  return [
    `OS: ${os}`,
    `Cost: m=${r.cost.m_kib} KiB, t=${r.cost.t}, p=${r.cost.p}`,
    `Median of ${r.runs.length} runs: ${r.median.toFixed(2)} s (${runs})`,
    `keel record measurement --indicator e2eePhoneKdfWallTime --value ${r.median.toFixed(2)} --source "${os}:obsidian:${cost} runs ${runs}"`,
  ].join("\n");
}
