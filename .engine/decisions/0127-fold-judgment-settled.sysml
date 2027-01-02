// D0127 (status: the `status` field below is the truth) — The later pass stands on server file-name folding
// Recorded via `keel record decision` (D0105 RMWX axis; issue054). Acceptance is a separate explicit
// human gate (method=confirmation, D0106): flip status + add the d0127Accept event on sign-off.
package Decision0127 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    part d0127 : Decision {
        :>> id = "e030f2c3-23ef-4a2f-a39f-b71094946594";
        :>> title = "The later pass stands on server file-name folding";
        :>> createdAt = "2027-01-02";
        :>> createdBy = "ai";
        :>> status = DecisionStatus::accepted;
        :>> context = "serverFoldNormalisationDoD carries two verdicts from different AI actors: fail on 2026-09-29, which reads NOT STARTED, and pass on 2026-11-11 at abb070b after the work was built. keel lists the pair as a contention, which only a human may settle.";
        :>> decision = "The pass recorded on 2026-11-11 is the standing verdict. The earlier fail stays on record as a true statement about its own date.";
        :>> rationale = "The two verdicts judge different states of the code, before and after the fix, so they do not disagree about the same thing. Deleting the fail to clear the list would falsify history.";
        :>> consequences = "keel 0.6.2 computes contentions from the verdicts alone and does not read a Decision, so its list keeps showing this pair. This Decision is the answer to it.";
    }

    // acceptance event (D0121 review-queue sign-off; D0066/D0106 — human-judged, not fabricated)
    verification d0127Accept : Test { :>> id = "bcb2663a-e7ab-4d67-8c16-b73d0aa580db"; :>> method = VerificationMethod::confirmation; :>> procedureText = "recorded from chat - their words, verbatim: “Accept all. Let's pay off this debt, and I'm fine with things as they are now” WARN: read-back - the quoted words do not name d0127 (D0201 B); recorded as given (D0423)."; }
    part d0127AcceptR1 : TestResult { :>> id = "93bae74b-da36-4e51-8d5d-a6515fd42e4a"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "de1f878"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "wweatherholtz"; :>> createdBy = "ai"; }
}
