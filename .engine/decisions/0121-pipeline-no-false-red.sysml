// D0121 (status: the `status` field below is the truth) — Remove false failures from the CI and release workflows
// Recorded via `keel record decision` (D0105 RMWX axis; issue054). Acceptance is a separate explicit
// human gate (method=confirmation, D0106): flip status + add the d0121Accept event on sign-off.
package Decision0121 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    // #ProspectiveChange (D0070) - this Decision governs a process/schema change; the co-committed
    // change rides the process-change guard's hard lock.
    #ProspectiveChange part d0121 : Decision {
        :>> id = "c4fd3bcd-14cb-4f67-935f-f9701f691899";
        :>> title = "Remove false failures from the CI and release workflows";
        :>> createdAt = "2027-01-01";
        :>> createdBy = "ai";
        :>> status = DecisionStatus::accepted;
        :>> context = "The owner asked on 2027-01-01 to double-check all CI and actions and said the target is no failures. The audit found a release workflow that fails on a rerun, a daily check that counts test commits, and an audit tool compiled at run time.";
        :>> decision = "The release workflow checks for a published release before the tag, the currency check excludes tests, perf and test configs, and cargo-audit is installed as a prebuilt binary.";
        :>> rationale = "Each failure was possible with nothing wrong in the product. The tag protection still applies whenever a release would be created, and the currency check still fails on unreleased product changes.";
        :>> consequences = "Advisories published upstream and unreleased product commits still turn a run red, as intended.";
    }

    // acceptance event (D0121 review-queue sign-off; D0066/D0106 — human-judged, not fabricated)
    verification d0121Accept : Test { :>> id = "8320a15b-be00-4f63-a902-0c3ff43f9619"; :>> method = VerificationMethod::confirmation; :>> procedureText = "recorded from chat - their words, verbatim: “Accept. I just want everything fixed going forward, as possible” WARN: read-back - the quoted words do not name d0121 (D0201 B); recorded as given (D0423)."; }
    part d0121AcceptR1 : TestResult { :>> id = "95ca8ac3-2d99-4607-a620-28296ab3ff15"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "0ede16d"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "wweatherholtz"; :>> createdBy = "ai"; }
}
