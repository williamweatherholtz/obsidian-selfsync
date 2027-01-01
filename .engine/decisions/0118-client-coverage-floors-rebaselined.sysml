// D0118 (PROPOSED — NOT YET ACCEPTED) — Re-baseline the client coverage floors to coverage-v8 5
// Recorded via `keel record decision` (D0105 RMWX axis; issue054). Acceptance is a separate explicit
// human gate (method=confirmation, D0106): flip status + add the d0118Accept event on sign-off.
package Decision0118 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    part d0118 : Decision {
        :>> id = "4059fe62-7899-4f92-914f-b999aa35d266";
        :>> title = "Re-baseline the client coverage floors to coverage-v8 5";
        :>> createdAt = "2027-01-01";
        :>> createdBy = "ai";
        :>> status = DecisionStatus::rejected;
        :>> context = "Upgrading to vitest 5 changed how coverage is counted. On the original commit the old tool read statements 82.55, branches 87.06, functions 79.34. The same 1152 tests on the upgraded tree read 74.29, 70.05, 70.96 and lines 78.96, over a different denominator: 1798 functions against 1007.";
        :>> decision = "Set the client floors to lines 78, statements 73, functions 70, branches 69, each just under the new measurement.";
        :>> rationale = "The floors guard against erosion, and they only do so on the scale of the tool that measures. Keeping the old numbers would fail every run without any loss of tests. Staying on vitest 3 would contradict the owner's request for currency.";
        :>> consequences = "Coverage numbers before and after this decision are not comparable, including the clientLineCoverage indicator series.";
    }

    // rejection judgment (D0121 review-queue; D0106 — human-judged, not fabricated)
    verification d0118Reject : Test { :>> id = "53813b8d-45a8-4b81-ab3a-5566e3904744"; :>> method = VerificationMethod::confirmation; :>> procedureText = "REJECTED: recorded from chat - their words, verbatim: “Don't lower the floor, accept all others. Proceed” WARN: read-back - the quoted words do not name d0118 (D0201 B); recorded as given (D0423)."; }
    part d0118RejectR1 : TestResult { :>> id = "69df159d-db37-4b04-bfae-81b9763ac271"; :>> outcome = VerdictKind::fail; :>> judgedAgainst = "d1ae7c7"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "wweatherholtz"; :>> createdBy = "ai"; }
}
