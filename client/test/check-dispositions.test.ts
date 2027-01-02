// issueUnattestedDispositionClosesFinding (D0126): an edge that closes a finding needs a person's recorded verdict.
import { describe, it, expect } from "vitest";
import { checkDispositions } from "../scripts/check-dispositions.mjs";

const actors = `part william : Person { :>> name = "William"; } part ai : Actor { :>> name = "AI"; :>> kind = ActorKind::ai; }`;
const result = (n: number, outcome: string, by: string) => `part acceptR${n} : TestResult { :>> outcome = VerdictKind::${outcome}; :>> judgedBy = "${by}"; }`;
const edge = "#Dispositions dependency from accept to issueX;";
const faults = (...lines: string[]) => checkDispositions([actors, ...lines].join("\n")).faults;

describe("check-dispositions", () => {
  it("refuses an edge nobody judged, one judged by an AI, and one whose latest verdict failed", () => {
    expect(faults(edge)).toEqual([expect.stringContaining("nobody has judged it")]);
    expect(faults(edge, `// ${result(1, "pass", "william")}`), "a commented result is no result").toHaveLength(1);
    expect(faults(edge, result(1, "pass", "william").replace("acceptR1", "acceptOtherR1"))).toHaveLength(1);
    expect(faults(edge, result(1, "pass", "ai"))).toEqual([expect.stringContaining("ai's, not a person's")]);
    expect(faults(edge, result(1, "pass", "nobodyRegistered")), "an unregistered name is not a person").toHaveLength(1);
    expect(faults(edge, result(1, "pass", "william").replace(/ :>> judgedBy[^;]*;/, ""))).toEqual([expect.stringContaining("nobody's, not a person's")]);
    expect(faults(edge, result(1, "pass", "william"), result(2, "pass", "ai")), "the latest judge decides").toHaveLength(1);
    expect(faults(edge, result(1, "proposed", "william"))).toEqual([expect.stringContaining("not a pass")]);
    expect(faults(edge, result(10, "fail", "william"), result(9, "pass", "william"))).toEqual([expect.stringContaining("not a pass")]);
  });
  it("reads the model whatever its spacing", () => {
    const loose = (by: string) => [`part  william  :  Person { }`, "#Dispositions  dependency\n  from  accept\n  to  issueX;",
      `part  acceptR1  :  TestResult { :>> outcome  =  VerdictKind::pass; :>> judgedBy  =  "${by}"; }`].join("\n");
    expect(checkDispositions(loose("william"))).toEqual({ edges: 1, faults: [] });
    expect(checkDispositions(loose("ai")).faults).toHaveLength(1);
  });
  it("accepts a person's pass, and a disposition that is not linked yet", () => {
    expect(checkDispositions([actors, edge, result(1, "pass", "william")].join("\n"))).toEqual({ edges: 1, faults: [] });
    expect(faults(`// ${edge}`)).toEqual([]);
  });
});
