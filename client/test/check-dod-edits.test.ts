// D0126: a passed DoD cannot be reworded without a new verdict.
import { describe, it, expect } from "vitest";
import { unjudgedEdits } from "../scripts/check-dod-edits.mjs";

const dod = (text: string) => `        verification xDoD : Test { :>> id = "1"; :>> procedureText = "${text}"; }\n`;
const r = (n: number, verdict: string) => `        part xDoDR${n} : TestResult { :>> outcome = VerdictKind::${verdict}; }\n`;

describe("check-dod-edits", () => {
  it("names a passed DoD whose text changed with no new verdict", () => {
    expect(unjudgedEdits(dod("a") + r(1, "pass"), dod("b") + r(1, "pass"))).toEqual(["xDoD"]);
    expect(unjudgedEdits(dod('say \\"a\\" x') + r(1, "pass"), dod('say \\"a\\" y') + r(1, "pass")), "past an escaped quote").toEqual(["xDoD"]);
  });
  it("lets through a new verdict, a DoD that has not passed, a removed one and an untouched one", () => {
    expect(unjudgedEdits(dod("a") + r(1, "pass"), dod("b") + r(1, "pass") + r(2, "pass"))).toEqual([]);
    expect(unjudgedEdits(dod("a") + r(1, "pass") + r(2, "fail"), dod("b") + r(1, "pass") + r(2, "fail"))).toEqual([]);
    expect(unjudgedEdits(dod("a"), dod("b"))).toEqual([]);
    expect(unjudgedEdits(dod("a") + r(1, "pass"), "")).toEqual([]);
    expect(unjudgedEdits(dod("a") + r(1, "pass"), dod("a") + "// RAN: evidence\n" + r(1, "pass"))).toEqual([]);
  });
});
