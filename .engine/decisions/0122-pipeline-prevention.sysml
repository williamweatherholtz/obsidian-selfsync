// D0122 (status: the `status` field below is the truth) — Check before pushing to main and propose only dependency updates that should pass
// Recorded via `keel record decision` (D0105 RMWX axis; issue054). Acceptance is a separate explicit
// human gate (method=confirmation, D0106): flip status + add the d0122Accept event on sign-off.
package Decision0122 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    // #ProspectiveChange (D0070) - this Decision governs a process/schema change; the co-committed
    // change rides the process-change guard's hard lock.
    #ProspectiveChange part d0122 : Decision {
        :>> id = "23d9ffc8-0520-4b64-b39a-cf3f8825e5fb";
        :>> title = "Check before pushing to main and propose only dependency updates that should pass";
        :>> createdAt = "2027-01-01";
        :>> createdBy = "ai";
        :>> status = DecisionStatus::accepted;
        :>> context = "The owner said on 2027-01-01 that internal pipeline errors need to be prevented, that third party failures are uncontrollable, and to just do best practices.";
        :>> decision = "Add a pre-push hook that runs the CI checks and requires a version bump with shipped changes, serialise release runs, name the runner image, and limit Dependabot to grouped minor and patch updates with majors and the Rust toolchain upgraded by hand.";
        :>> rationale = "A check before the push stops a failure where a check after it only reports it. An update that needs code changes cannot pass CI as proposed.";
        :>> consequences = "A push that changes code takes several minutes. Majors and toolchain upgrades are no longer proposed, so they need a deliberate periodic review. The hook can be bypassed and does not cover merges made on GitHub.";
    }

    // acceptance event (D0121 review-queue sign-off; D0066/D0106 — human-judged, not fabricated)
    verification d0122Accept : Test { :>> id = "a46d6da4-b3fb-4c11-9d1f-31abd483bade"; :>> method = VerificationMethod::confirmation; :>> procedureText = "recorded from chat - their words, verbatim: “Accept. I just want everything fixed going forward, as possible” WARN: read-back - the quoted words do not name d0122 (D0201 B); recorded as given (D0423)."; }
    part d0122AcceptR1 : TestResult { :>> id = "19190579-5fff-40c3-8b68-adbffd46b9cf"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "0ede16d"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "wweatherholtz"; :>> createdBy = "ai"; }
}
